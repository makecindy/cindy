import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentNetSessionLinks,
  SessionPeer,
  agentNetSessionLane,
  routeSessionPeers,
  type SessionLane,
} from '@cindy/agent-net';
import {
  AI_VIRTUAL_DISPLAY_CHANNEL,
  DL_SUBSCRIBE_CHANNEL,
  DeviceLinkClient,
  PROTOCOL_VERSION,
  RoutedDeviceLinkClient,
  isSharedTaskPeer,
  providerShareGuestPeer,
  sharedTaskGuestPeer,
  type Envelope,
  type WsLike,
} from '@cindy/device-link';
import {
  AiVirtualDisplayError,
  AiVirtualDisplayService,
  LinuxAiVirtualDisplayBackend,
  MacOsAiVirtualDisplayBackend,
  WindowsAiVirtualDisplayBackend,
  createAiVirtualDisplayRemoteHandler,
  encodeXauthorityRecords,
  hasViewableX11WindowForPid,
  isX11SocketOwnedByPid,
  parseProcEnviron,
  parseXauthorityCookie,
  resolveManagedBrowserPid,
  routeManagedBrowserToVirtualDisplay,
  type AiVirtualDisplayBackend,
  type LinuxHelperProcess,
  type MacOsHelperProcess,
} from '../index';
import { createInboundDispatch } from '../../device-link/dispatch';
import { createExternalSettingsPoller } from '../../device-link/externalSettingsSync';
import { createRemoteControlAccess } from '../../device-link/remoteControlAccessCore';
import { createDeviceLinkSettingsStore } from '../../device-link/settings-store';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

/**
 * Deterministic in-memory child process stub for macOS / Linux native helper tests.
 * No real child processes or wall-clock sleeps are used.
 */
function createFakeHelper(
  onLine?: (line: string, emitOut: (obj: unknown) => void) => void,
  pid = 43210,
) {
  const proc = new EventEmitter() as EventEmitter & MacOsHelperProcess & LinuxHelperProcess;
  proc.pid = pid;
  const stdout = new EventEmitter() as EventEmitter & NodeJS.ReadableStream;
  const stdin = new EventEmitter() as EventEmitter & NodeJS.WritableStream;
  const writes: string[] = [];
  const emitOut = (obj: unknown) => {
    stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`));
  };
  (stdin as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    writes.push(chunk);
    for (const line of chunk.split('\n').filter(Boolean)) {
      onLine?.(line, emitOut);
    }
    return true;
  };
  (stdin as unknown as { end: () => void }).end = () => {
    queueMicrotask(() => proc.emit('exit', 0));
  };
  proc.stdin = stdin as unknown as MacOsHelperProcess['stdin'];
  proc.stdout = stdout as unknown as MacOsHelperProcess['stdout'];
  proc.stderr = { resume: vi.fn() };
  proc.kill = vi.fn(() => {
    queueMicrotask(() => proc.emit('exit', 0));
    return true;
  });
  return { proc, writes, emitOut };
}

/**
 * Protects persistent AI virtual display backends (macOS CoreGraphics, Linux Hyprland/Xvfb,
 * Windows unsupported stub), single-flight lifecycle serialization, non-focus-stealing window
 * routing, and same-account device-link dispatch isolation against shared-task guests.
 */
describe('MacOsAiVirtualDisplayBackend', () => {
  it('creates an independent extended display, moves a window without stealing focus, and destroys cleanly', async () => {
    const displays = [
      { id: 1, label: 'Built-in Retina Display', bounds: { x: 0, y: 0, width: 1512, height: 982 }, size: { width: 1512, height: 982 }, scaleFactor: 2 },
    ];
    let helper!: ReturnType<typeof createFakeHelper>;
    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: false,
      appPath: () => path.join('app-root'),
      userDataPath: () => path.join('user-data'),
      readFile: async () => Buffer.from('// helper source'),
      access: async () => undefined,
      mkdir: async () => undefined,
      rename: async () => undefined,
      exec: async (_file, args) => {
        if (args[0] === '--probe') return { stdout: '{"available":true}\n', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      spawnHelper: () => {
        helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; width?: number; height?: number; pid?: number };
          if (cmd.op === 'create') {
            displays.push({
              id: 77,
              label: 'Cindy AI Canvas',
              bounds: { x: 1512, y: 0, width: cmd.width!, height: cmd.height! },
              size: { width: cmd.width!, height: cmd.height! },
              scaleFactor: 1,
            });
            emit({ ok: true, id: 77, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1 });
          } else if (cmd.op === 'move-window') {
            if (cmd.pid === 999) {
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED' });
            } else {
              emit({ ok: true, moved: true, focusPreserved: true });
            }
          }
        });
        return helper.proc;
      },
      getAllDisplays: () => displays,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
    });

    const probe = await backend.probe();
    expect(probe).toMatchObject({
      supported: true,
      platform: 'darwin',
      backend: 'macos-cg-virtual-display',
      capabilities: { create: true, routeWindow: true, routeBrowser: true, remoteDesktopView: true, nonFocusStealing: true },
    });

    const onExit = vi.fn();
    const created = await backend.create({ width: 1920, height: 1080, label: 'Cindy AI Canvas' }, onExit);
    expect(created).toEqual({
      displayId: '77',
      label: 'Cindy AI Canvas',
      backend: 'macos-cg-virtual-display',
      geometry: { x: 1512, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
      createdAt: 1_700_000_000_000,
      remoteDesktopDisplayId: '77',
    });
    expect(JSON.parse(helper.writes[0])).toEqual({
      op: 'create',
      width: 1920,
      height: 1080,
      label: 'Cindy AI Canvas',
      reqId: 1,
    });

    const moved = await backend.routeWindow({ pid: 4242, title: 'Chrome' });
    expect(moved).toEqual({ moved: true, target: 'window', displayId: '77', focusPreserved: true });

    await expect(backend.routeWindow({ pid: 999 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });

    await backend.destroy();
    expect(backend.getActiveDisplay()).toBeNull();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('fails closed when CoreGraphics SPI probe reports unavailable', async () => {
    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => path.join('resources'),
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":false}\n', stderr: '' }),
    });
    const probe = await backend.probe();
    expect(probe.supported).toBe(false);
    expect(probe.unsupportedCode).toBe('VIRTUAL_DISPLAY_UNAVAILABLE');
  });

  it('matches exact numeric CGWindowID for same-PID multi-window apps and rejects non-numeric windowId on macOS', async () => {
    const displays = [
      { id: 1, label: 'Built-in Retina Display', bounds: { x: 0, y: 0, width: 1512, height: 982 }, size: { width: 1512, height: 982 }, scaleFactor: 2 },
    ];
    const seenMoveCmds: Array<{ pid?: number; windowId?: number }> = [];
    const samePidWindows = [
      { pid: 4321, windowId: 101 },
      { pid: 4321, windowId: 202 },
    ];
    let movedWindowId: number | null = null;
    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => path.join('resources'),
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":true}\n', stderr: '' }),
      spawnHelper: () =>
        createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; width?: number; height?: number; pid?: number; windowId?: number };
          if (cmd.op === 'create') {
            displays.push({
              id: 88,
              label: 'Cindy AI Canvas',
              bounds: { x: 1512, y: 0, width: cmd.width!, height: cmd.height! },
              size: { width: cmd.width!, height: cmd.height! },
              scaleFactor: 1,
            });
            emit({ ok: true, id: 88, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1 });
          } else if (cmd.op === 'move-window') {
            seenMoveCmds.push({ pid: cmd.pid, windowId: cmd.windowId });
            const hit = samePidWindows.find(
              (w) => w.pid === cmd.pid && (cmd.windowId ? w.windowId === cmd.windowId : true),
            );
            if (!hit) {
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND' });
            } else {
              movedWindowId = hit.windowId;
              emit({ ok: true, moved: true, focusPreserved: true });
            }
          }
        }).proc,
      getAllDisplays: () => displays,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
    });

    await backend.create({ width: 1920, height: 1080, label: 'Cindy AI Canvas' }, vi.fn());

    // Exact numeric CGWindowID selects window 202 rather than window 101 of the same PID.
    const moved = await backend.routeWindow({ pid: 4321, windowId: '202' });
    expect(moved.moved).toBe(true);
    expect(movedWindowId).toBe(202);
    expect(seenMoveCmds).toEqual([{ pid: 4321, windowId: 202 }]);

    // Missing CGWindowID fails closed instead of falling back to window 101.
    await expect(backend.routeWindow({ pid: 4321, windowId: 'cg:999' })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
    });

    // Non-numeric windowId (e.g. Hyprland hex address) is rejected before invoking the helper.
    await expect(backend.routeWindow({ pid: 4321, windowId: '0x222' })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_INVALID_PARAMS',
    });
    expect(seenMoveCmds).toHaveLength(2);

    await backend.destroy();
  });

  it('correlates helper replies by reqId so a late reply from a timed-out command cannot settle the next command', async () => {
    const displays: Array<{
      id: number;
      label: string;
      bounds: { x: number; y: number; width: number; height: number };
      size: { width: number; height: number };
      scaleFactor: number;
    }> = [];
    const emitOutRef: { emit?: (obj: unknown) => void } = {};
    const moveRequests: Array<{ pid?: number; reqId?: number }> = [];

    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => '/Applications/Cindy.app/Contents/Resources',
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":true}\n', stderr: '' }),
      helperReplyTimeoutMs: 30,
      spawnHelper: () => {
        const helper = createFakeHelper((line, emit) => {
          emitOutRef.emit = emit;
          const cmd = JSON.parse(line) as { op: string; reqId?: number; width?: number; height?: number; pid?: number };
          if (cmd.op === 'create') {
            displays.push({
              id: 77,
              label: 'Cindy AI Canvas',
              bounds: { x: 1512, y: 0, width: cmd.width!, height: cmd.height! },
              size: { width: cmd.width!, height: cmd.height! },
              scaleFactor: 1,
            });
            emit({ ok: true, id: 77, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1, reqId: cmd.reqId });
          } else if (cmd.op === 'move-window') {
            moveRequests.push({ pid: cmd.pid, reqId: cmd.reqId });
            if (cmd.pid === 111) {
              // Hold reply so request A times out.
              return;
            }
            if (cmd.pid === 222) {
              // Emit late reply for timed-out request A AND an untagged line before B's real failure.
              emit({ ok: true, moved: true, focusPreserved: true, reqId: moveRequests[0]!.reqId });
              emit({ ok: true, moved: true, focusPreserved: true });
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND', reqId: cmd.reqId });
              return;
            }
            emit({ ok: true, moved: true, focusPreserved: true, reqId: cmd.reqId });
          }
        });
        return helper.proc;
      },
      getAllDisplays: () => displays,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
    });

    await backend.create({ width: 1920, height: 1080, label: 'Cindy AI Canvas' }, vi.fn());

    // Request A times out.
    await expect(backend.routeWindow({ pid: 111 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
    });

    // An orphan late reply arriving between commands is drained silently.
    emitOutRef.emit?.({ ok: true, moved: true, reqId: moveRequests[0]!.reqId });

    // Request B must receive its own WINDOW_NOT_FOUND reply, never A's late { moved: true }.
    await expect(backend.routeWindow({ pid: 222 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
    });

    // Request C continues to work cleanly on the same helper process.
    expect(await backend.routeWindow({ pid: 333 })).toMatchObject({ moved: true, displayId: '77' });

    await backend.destroy();
  });

  it('fails closed on SCREEN_LOCKED during create and routeWindow without leaving an active display', async () => {
    let lockCreate = true;
    let lockRoute = true;
    const displays: Array<{ id: number; bounds: { x: number; y: number; width: number; height: number }; size: { width: number; height: number }; scaleFactor: number }> = [];

    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => '/Applications/Cindy.app/Contents/Resources',
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":true,"sessionReady":false,"reason":"SCREEN_LOCKED"}\n', stderr: '' }),
      spawnHelper: () => {
        const helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line);
          if (cmd.op === 'create') {
            if (lockCreate) {
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_UNAVAILABLE', reason: 'SCREEN_LOCKED', reqId: cmd.reqId });
              return;
            }
            displays.push({
              id: 88,
              bounds: { x: 1512, y: 0, width: cmd.width, height: cmd.height },
              size: { width: cmd.width, height: cmd.height },
              scaleFactor: 1,
            });
            emit({ ok: true, id: 88, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1, reqId: cmd.reqId });
          } else if (cmd.op === 'move-window') {
            if (lockRoute) {
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_UNAVAILABLE', reason: 'SCREEN_LOCKED', reqId: cmd.reqId });
              return;
            }
            emit({ ok: true, moved: true, focusPreserved: true, reqId: cmd.reqId });
          }
        });
        return helper.proc;
      },
      getAllDisplays: () => displays,
      now: () => 1_700_000_000_000,
      sleep: async () => undefined,
    });

    await expect(
      backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, vi.fn()),
    ).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
      message: expect.stringContaining('screen is locked'),
    });
    expect(backend.getActiveDisplay()).toBeNull();

    // Once unlocked, create succeeds and subsequent screen lock during routeWindow fails closed.
    lockCreate = false;
    const created = await backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, vi.fn());
    expect(created.displayId).toBe('88');

    await expect(backend.routeWindow({ pid: 4567 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
      message: expect.stringContaining('screen is locked'),
    });

    lockRoute = false;
    expect(await backend.routeWindow({ pid: 4567 })).toMatchObject({ moved: true, displayId: '88' });
    await backend.destroy();
  });

  it('escalates to SIGKILL in destroy() if the macOS helper ignores stdin EOF and SIGTERM', async () => {
    vi.useFakeTimers();
    try {
      const signals: Array<NodeJS.Signals | undefined> = [];
      const displays: Array<{ id: number; bounds: { x: number; y: number; width: number; height: number }; size: { width: number; height: number }; scaleFactor: number }> = [];
      const backend = new MacOsAiVirtualDisplayBackend({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: () => '/Applications/Cindy.app/Contents/Resources',
        access: async () => undefined,
        exec: async () => ({ stdout: '{"available":true}\n', stderr: '' }),
        spawnHelper: () => {
          const helper = createFakeHelper((line, emit) => {
            const cmd = JSON.parse(line);
            if (cmd.op === 'create') {
              displays.push({
                id: 91,
                bounds: { x: 1512, y: 0, width: cmd.width, height: cmd.height },
                size: { width: cmd.width, height: cmd.height },
                scaleFactor: 1,
              });
              emit({ ok: true, id: 91, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1, reqId: cmd.reqId });
            }
          });
          // Simulate a wedged helper that ignores both stdin EOF and SIGTERM.
          vi.spyOn(helper.proc.stdin, 'end').mockImplementation(() => helper.proc.stdin);
          helper.proc.kill = vi.fn((signal?: NodeJS.Signals) => {
            signals.push(signal);
            return true;
          });
          return helper.proc;
        },
        getAllDisplays: () => displays,
        now: () => 1_700_000_000_000,
        sleep: async () => undefined,
      });

      await backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, vi.fn());
      const destroyPromise = backend.destroy();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(signals).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(1_500);
      await destroyPromise;
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never publishes a dead macOS display if the helper exits during the final Electron settle wait', async () => {
    const displays: Array<{ id: number; bounds: { x: number; y: number; width: number; height: number }; size: { width: number; height: number }; scaleFactor: number }> = [];
    let helperProc: (EventEmitter & MacOsHelperProcess) | null = null;
    const onUnexpectedExit = vi.fn();

    const backend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => '/Applications/Cindy.app/Contents/Resources',
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":true}\n', stderr: '' }),
      spawnHelper: () => {
        const helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line);
          if (cmd.op === 'create') {
            emit({ ok: true, id: 92, x: 1512, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1, reqId: cmd.reqId });
          }
        });
        helperProc = helper.proc;
        return helper.proc;
      },
      getAllDisplays: () => displays,
      sleep: async () => {
        // Simulate Electron enumerating the display right as the helper exits during the final sleep.
        displays.push({
          id: 92,
          bounds: { x: 1512, y: 0, width: 1280, height: 800 },
          size: { width: 1280, height: 800 },
          scaleFactor: 1,
        });
        helperProc?.emit('exit', 1);
      },
      now: () => 1_700_000_000_000,
    });

    await expect(
      backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, onUnexpectedExit),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    expect(backend.getActiveDisplay()).toBeNull();
  });
});

describe('LinuxAiVirtualDisplayBackend', () => {
  it('allocates a free Xvfb display with direct binary Xauthority (never passing cookie in argv) and cleans up on destroy', async () => {
    const occupied = new Set<string>([
      path.join('/tmp/.X11-unix', 'X99'),
    ]);
    let spawnedArgs: string[] = [];
    const removed: string[] = [];
    const writtenFiles: Array<{ target: string; data: string | Buffer; mode: number }> = [];
    const cookieHex = 'deadbeef0123456789abcdef01234567';

    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      // Note: xauth is NOT installed; Node writes the 0o600 binary Xauthority directly.
      // python3 is installed for SO_PEERCRED verification of X11 socket peer identity.
      findExecutable: async (name) => (name === 'Xvfb' || name === 'python3' ? name : null),
      exists: async (target) => occupied.has(target),
      mkdtemp: async () => path.join('/tmp', 'cindy-xvfb-test'),
      writeFile: async (target, data, mode) => {
        writtenFiles.push({ target, data, mode });
        occupied.add(target);
      },
      rm: async (target) => {
        removed.push(target);
      },
      spawnProcess: (_file, args) => {
        spawnedArgs = args;
        occupied.add(path.join('/tmp/.X11-unix', 'X100'));
        return createFakeHelper(undefined, 43210).proc;
      },
      verifyXvfbSocketOwner: async ({ pid, socketPath, lockPath }) =>
        pid === 43210 &&
        socketPath === path.join('/tmp/.X11-unix', 'X100') &&
        lockPath === path.join('/tmp', '.X100-lock'),
      randomHex: () => cookieHex,
      hostname: () => 'cindy-linux-host',
      now: () => 1_700_000_000_100,
      sleep: async () => undefined,
      x11SocketDir: '/tmp/.X11-unix',
      x11LockDir: '/tmp',
    });

    const probe = await backend.probe();
    expect(probe).toMatchObject({
      supported: true,
      platform: 'linux',
      backend: 'linux-xvfb',
      capabilities: { create: true, routeBrowser: true, routeWindow: false, nonFocusStealing: true },
    });

    const created = await backend.create({ width: 1600, height: 900, label: 'Headless AI' }, vi.fn());
    expect(created).toEqual({
      displayId: 'xvfb::100',
      label: 'Headless AI',
      backend: 'linux-xvfb',
      geometry: { x: 0, y: 0, width: 1600, height: 900, scaleFactor: 1 },
      createdAt: 1_700_000_000_100,
      x11Display: ':100',
    });
    expect(spawnedArgs).toContain(':100');
    expect(spawnedArgs).toContain('-nolisten');
    expect(spawnedArgs).toContain('tcp');
    expect(spawnedArgs).toContain('-auth');
    expect(spawnedArgs.join(' ')).not.toContain(cookieHex);
    expect(writtenFiles).toHaveLength(1);
    expect(writtenFiles[0]!.mode).toBe(0o600);
    expect(Buffer.isBuffer(writtenFiles[0]!.data)).toBe(true);
    expect(parseXauthorityCookie(writtenFiles[0]!.data as Buffer, '100')).toEqual(
      Buffer.from(cookieHex, 'hex'),
    );
    const launchEnv = backend.getLaunchDisplayEnv();
    expect(launchEnv).toMatchObject({
      DISPLAY: ':100',
      XAUTHORITY: path.join('/tmp', 'cindy-xvfb-test', 'Xauthority'),
      serverPid: 43210,
    });
    expect(typeof launchEnv?.verify).toBe('function');
    expect(await launchEnv!.verify!()).toBe(true);

    await expect(backend.routeWindow({ pid: 123 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_ROUTE_FAILED',
    });

    await backend.destroy();
    expect(backend.getActiveDisplay()).toBeNull();
    expect(backend.getLaunchDisplayEnv()).toBeNull();
    expect(removed).toEqual([path.join('/tmp', 'cindy-xvfb-test')]);
  });

  it('encodes standard libXau binary Xauthority records and rejects invalid inputs', () => {
    const cookie = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const encoded = encodeXauthorityRecords('101', cookie, 'workstation');
    expect(parseXauthorityCookie(encoded, '101')).toEqual(cookie);
    expect(parseXauthorityCookie(encoded, '99')).toBeNull();
    expect(() => encodeXauthorityRecords(':101', cookie, 'workstation')).toThrow();
    expect(() => encodeXauthorityRecords('101', Buffer.alloc(8), 'workstation')).toThrow();
  });

  it('supports Hyprland headless output with silent window routing', async () => {
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-123' },
      isPackaged: false,
      appPath: () => path.join('app'),
      findExecutable: async (name) =>
        name === 'hyprctl' ? '/usr/bin/hyprctl' : name === 'python3' ? '/usr/bin/python3' : null,
      isReadable: async () => true,
      spawnProcess: () =>
        createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; width?: number; height?: number };
          if (cmd.op === 'create') {
            emit({
              ok: true,
              id: 'hyprland:CindyAI-abcdef012345',
              name: 'CindyAI-abcdef012345',
              x: 2560,
              y: 0,
              width: cmd.width,
              height: cmd.height,
              scaleFactor: 1,
            });
          } else if (cmd.op === 'move-window') {
            emit({ ok: true, moved: true, focusPreserved: true });
          }
        }).proc,
      now: () => 1_700_000_000_200,
    });

    expect((await backend.probe()).backend).toBe('linux-hyprland-headless');
    const created = await backend.create({ width: 1920, height: 1080, label: 'Cindy AI Canvas' }, vi.fn());
    expect(created.remoteDesktopDisplayId).toBe('hyprland:CindyAI-abcdef012345');
    const moved = await backend.routeWindow({ windowId: '0x1a2b3c' });
    expect(moved).toEqual({
      moved: true,
      target: 'window',
      displayId: 'hyprland:CindyAI-abcdef012345',
      focusPreserved: true,
    });
    await backend.destroy();
  });

  it('fails closed with VIRTUAL_DISPLAY_DEPENDENCY_MISSING when neither Hyprland nor Xvfb is installed', async () => {
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async () => null,
    });
    const probe = await backend.probe();
    expect(probe.supported).toBe(false);
    expect(probe.unsupportedCode).toBe('VIRTUAL_DISPLAY_DEPENDENCY_MISSING');
    expect(probe.unsupportedReason).toContain('Xvfb');
    await expect(
      backend.create({ width: 1920, height: 1080, label: 'AI' }, vi.fn()),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING' });
  });

  it('correlates Hyprland helper replies by reqId so late replies after timeout cannot settle subsequent commands', async () => {
    const moveRequests: Array<{ pid?: number; reqId?: number }> = [];
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-123' },
      isPackaged: false,
      appPath: () => path.join('app'),
      findExecutable: async (name) =>
        name === 'hyprctl' ? '/usr/bin/hyprctl' : name === 'python3' ? '/usr/bin/python3' : null,
      isReadable: async () => true,
      helperReplyTimeoutMs: 30,
      spawnProcess: () =>
        createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; reqId?: number; width?: number; height?: number; pid?: number };
          if (cmd.op === 'create') {
            emit({
              ok: true,
              id: 'hyprland:CindyAI-abcdef012345',
              name: 'CindyAI-abcdef012345',
              x: 2560,
              y: 0,
              width: cmd.width,
              height: cmd.height,
              scaleFactor: 1,
              reqId: cmd.reqId,
            });
          } else if (cmd.op === 'move-window') {
            moveRequests.push({ pid: cmd.pid, reqId: cmd.reqId });
            if (cmd.pid === 111) {
              return;
            }
            if (cmd.pid === 222) {
              // Emit stale reply for timed-out PID 111 first, then real reply for PID 222.
              emit({ ok: true, moved: true, focusPreserved: true, reqId: moveRequests[0]!.reqId });
              emit({ ok: false, error: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND', reqId: cmd.reqId });
              return;
            }
            emit({ ok: true, moved: true, focusPreserved: true, reqId: cmd.reqId });
          }
        }).proc,
      now: () => 1_700_000_000_200,
    });

    await backend.create({ width: 1920, height: 1080, label: 'Cindy AI Canvas' }, vi.fn());
    await expect(backend.routeWindow({ pid: 111 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
    });
    await expect(backend.routeWindow({ pid: 222 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
    });
    expect(await backend.routeWindow({ pid: 333 })).toMatchObject({ moved: true });
    await backend.destroy();
  });

  it('fails closed and cleans up auth directory when writing Xauthority fails instead of starting Xvfb without -auth', async () => {
    const spawnProcess = vi.fn();
    const removed: string[] = [];
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async () => false,
      mkdtemp: async () => '/tmp/cindy-xvfb-fail',
      writeFile: async () => {
        throw new Error('EACCES: permission denied');
      },
      rm: async (target) => {
        removed.push(target);
      },
      spawnProcess,
      x11SocketDir: '/tmp/.X11-unix',
      x11LockDir: '/tmp',
    });
    await expect(
      backend.create({ width: 1920, height: 1080, label: 'AI' }, vi.fn()),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(removed).toEqual(['/tmp/cindy-xvfb-fail']);
  });

  it('prevents a losing concurrent Xvfb startup from claiming another instance socket', async () => {
    const existingPaths = new Set<string>();
    const socketOwners = new Map<string, number>();
    const removedA: string[] = [];
    const removedB: string[] = [];
    const x99Socket = path.join('/tmp/.X11-unix', 'X99');
    const x99Lock = path.join('/tmp', '.X99-lock');

    const winnerProc = createFakeHelper(undefined, 5001).proc;
    const loserProc = createFakeHelper(undefined, 5002).proc;
    let loserPolls = 0;

    const winner = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async (target) => existingPaths.has(target),
      mkdtemp: async () => '/tmp/cindy-xvfb-winner',
      writeFile: async () => undefined,
      rm: async (target) => {
        removedA.push(target);
      },
      spawnProcess: () => {
        // Winner binds :99 and takes ownership of /tmp/.X11-unix/X99 + /tmp/.X99-lock.
        existingPaths.add(x99Socket);
        existingPaths.add(x99Lock);
        socketOwners.set(x99Socket, 5001);
        return winnerProc;
      },
      verifyXvfbSocketOwner: async ({ pid, socketPath, lockPath }) =>
        socketOwners.get(socketPath) === pid && lockPath === x99Lock,
      randomHex: () => '11111111111111111111111111111111',
      now: () => 1_700_000_000_100,
      sleep: async () => undefined,
      x11SocketDir: '/tmp/.X11-unix',
      x11LockDir: '/tmp',
    });

    const loser = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      // Loser initially observes :99 as free during display allocation, then sees X99 exist
      // (created by winner) during readiness polling while loserProc has not exited yet.
      exists: async (target) => existingPaths.has(target),
      mkdtemp: async () => '/tmp/cindy-xvfb-loser',
      writeFile: async () => undefined,
      rm: async (target) => {
        removedB.push(target);
      },
      spawnProcess: () => loserProc,
      verifyXvfbSocketOwner: async ({ pid, socketPath, lockPath }) => {
        loserPolls += 1;
        // Even after several polls with X99 already present on disk, socket belongs to 5001 != 5002.
        if (loserPolls >= 2) {
          queueMicrotask(() => loserProc.emit('exit', 1));
        }
        return socketOwners.get(socketPath) === pid && lockPath === x99Lock;
      },
      randomHex: () => '22222222222222222222222222222222',
      now: () => 1_700_000_000_101,
      sleep: async () => undefined,
      x11SocketDir: '/tmp/.X11-unix',
      x11LockDir: '/tmp',
    });

    const [winnerRes, loserRes] = await Promise.allSettled([
      winner.create({ width: 1920, height: 1080, label: 'Winner' }, vi.fn()),
      loser.create({ width: 1920, height: 1080, label: 'Loser' }, vi.fn()),
    ]);

    expect(winnerRes.status).toBe('fulfilled');
    if (winnerRes.status === 'fulfilled') {
      expect(winnerRes.value.displayId).toBe('xvfb::99');
    }
    expect(winner.getLaunchDisplayEnv()?.serverPid).toBe(5001);

    // Losing instance must fail closed, never publish :99, and clean up only its own auth dir.
    expect(loserRes.status).toBe('rejected');
    if (loserRes.status === 'rejected') {
      expect(loserRes.reason).toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    }
    expect(loser.getActiveDisplay()).toBeNull();
    expect(loser.getLaunchDisplayEnv()).toBeNull();
    expect(removedB).toEqual(['/tmp/cindy-xvfb-loser']);
    expect(removedA).toEqual([]);

    await winner.destroy();
  });

  it('refuses to connect or transmit Xauthority cookie when expectedServerPid does not own the X11 socket', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-x11-owner-guard-'));
    const authFile = path.join(tmpDir, 'Xauthority');
    const lockFile = path.join(tmpDir, '.X99-lock');
    const cookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    await fs.writeFile(authFile, encodeXauthorityRecords('99', cookie, 'test-host'), { mode: 0o600 });
    await fs.writeFile(lockFile, `${process.pid}\n`, 'utf8');

    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\cindy-x11-owner-guard-${process.pid}-${Date.now()}`
        : path.join(tmpDir, 'X99');
    const onConnection = vi.fn((sock: net.Socket) => sock.destroy());
    const server = net.createServer(onConnection);
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      const probed = await hasViewableX11WindowForPid({
        display: ':99',
        xauthority: authFile,
        pid: 8002,
        expectedServerPid: 5002,
        socketPath,
        verifySocketOwner: async () => false,
      });
      expect(probed).toBe(false);
      // Zero connections -> Xauthority cookie was never transmitted to the foreign socket.
      expect(onConnection).not.toHaveBeenCalled();

      if (process.platform === 'linux') {
        expect(
          await isX11SocketOwnedByPid({ pid: process.pid, socketPath, lockPath: lockFile }),
        ).toBe(true);
        expect(
          await isX11SocketOwnedByPid({ pid: process.pid + 1, socketPath, lockPath: lockFile }),
        ).toBe(false);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies connected peer credentials before writing Xauthority bytes even if ownership flips after pre-check', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-x11-peercred-'));
    const authFile = path.join(tmpDir, 'Xauthority');
    const cookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    await fs.writeFile(authFile, encodeXauthorityRecords('99', cookie, 'test-host'), { mode: 0o600 });

    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\cindy-x11-peercred-${process.pid}-${Date.now()}`
        : path.join(tmpDir, 'X99');
    let receivedBytes = 0;
    const server = net.createServer((sock) => {
      sock.on('data', (chunk) => {
        receivedBytes += chunk.length;
        // Reject X11 auth immediately on positive control so probe terminates cleanly.
        sock.end(Buffer.from([0, 0, 11, 0, 0, 0, 0, 0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
      // Simulate TOCTOU: pre-check succeeded (true), but the connected peer belongs to a different PID.
      const mismatched = await hasViewableX11WindowForPid({
        display: ':99',
        xauthority: authFile,
        pid: 8002,
        expectedServerPid: process.pid + 1,
        socketPath,
        verifySocketOwner: async () => true,
        ...(process.platform !== 'linux' ? { verifyConnectedPeer: async () => false } : {}),
      });
      expect(mismatched).toBe(false);
      // Zero bytes written -> Xauthority cookie was never sent to the foreign peer!
      expect(receivedBytes).toBe(0);

      // Positive control: when connected peer matches expectedServerPid, setup packet IS sent.
      // Also verify SO_PEERCRED resolves python3 from standard system directories even under an empty PATH.
      const originalPath = process.env.PATH;
      process.env.PATH = '';
      try {
        const matched = await hasViewableX11WindowForPid({
          display: ':99',
          xauthority: authFile,
          pid: 8002,
          expectedServerPid: process.pid,
          socketPath,
          verifySocketOwner: async () => true,
          ...(process.platform !== 'linux' ? { verifyConnectedPeer: async () => true } : {}),
        });
        expect(matched).toBe(false);
        expect(receivedBytes).toBeGreaterThan(0);
      } finally {
        process.env.PATH = originalPath;
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('never publishes a dead Xvfb display if the child exits during the final socket-owner verification', async () => {
    let spawnedChild: (EventEmitter & LinuxHelperProcess) | null = null;
    let verifyCalls = 0;
    const socketDir = path.join(os.tmpdir(), `cindy-xvfb-exit-race-${process.pid}`);
    const lockDir = socketDir;

    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? 'Xvfb' : null),
      exists: async (target) => spawnedChild !== null && target === path.join(socketDir, 'X99'),
      mkdtemp: async () => path.join(socketDir, 'auth'),
      writeFile: async () => undefined,
      rm: async () => undefined,
      spawnProcess: () => {
        const helper = createFakeHelper(undefined, 6100);
        spawnedChild = helper.proc;
        return helper.proc;
      },
      verifyXvfbSocketOwner: async () => {
        verifyCalls += 1;
        // First call is inside the readiness loop; second call is the final pre-publish check.
        if (verifyCalls === 2) {
          // Child exits asynchronously DURING the final owner check.
          spawnedChild?.emit('exit', 1);
        }
        return true;
      },
      sleep: async () => undefined,
      x11SocketDir: socketDir,
      x11LockDir: lockDir,
    });

    await expect(
      backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, vi.fn()),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    expect(verifyCalls).toBe(2);
    expect(backend.getActiveDisplay()).toBeNull();
    expect(backend.getLaunchDisplayEnv()).toBeNull();
  });

  it('never publishes a dead Hyprland display if the helper exits before publish', async () => {
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-exit-race' },
      isPackaged: true,
      resourcesPath: () => path.join(os.tmpdir(), 'cindy-resources'),
      isReadable: async () => true,
      findExecutable: async (name) => (name === 'hyprctl' || name === 'python3' ? name : null),
      spawnProcess: () => {
        const helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line);
          if (cmd.op === 'create') {
            emit({ ok: true, id: 'hyprland:HEADLESS-9', x: 1920, y: 0, width: cmd.width, height: cmd.height, scaleFactor: 1, reqId: cmd.reqId });
            // Simulate helper crashing immediately after emitting the create reply.
            helper.proc.emit('exit', 1);
          }
        }, 6200);
        return helper.proc;
      },
    });

    await expect(
      backend.create({ width: 1280, height: 800, label: 'Cindy AI Canvas' }, vi.fn()),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE' });
    expect(backend.getActiveDisplay()).toBeNull();
  });

  it('keeps Xvfb display creation on Xvfb-only Linux hosts without python3 but reports routeBrowser=false with explicit diagnostic', async () => {
    const socketDir = path.join(os.tmpdir(), `cindy-xvfb-no-py-${process.pid}`);
    let spawned = false;
    const occupied = new Set<string>();
    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      // Minimal Linux host: only Xvfb is installed, python3 is absent.
      findExecutable: async (name) => (name === 'Xvfb' ? 'Xvfb' : null),
      exists: async (target) => occupied.has(target) || (spawned && target === path.join(socketDir, 'X99')),
      mkdtemp: async () => path.join(socketDir, 'auth'),
      writeFile: async (target) => {
        occupied.add(target);
      },
      rm: async () => undefined,
      spawnProcess: () => {
        spawned = true;
        return createFakeHelper(undefined, 6300).proc;
      },
      verifyXvfbSocketOwner: async ({ pid }) => pid === 6300,
      sleep: async () => undefined,
      x11SocketDir: socketDir,
      x11LockDir: socketDir,
    });

    const probe = await backend.probe();
    expect(probe).toMatchObject({
      supported: true,
      platform: 'linux',
      backend: 'linux-xvfb',
      capabilities: {
        create: true,
        routeWindow: false,
        routeBrowser: false,
        remoteDesktopView: false,
        nonFocusStealing: true,
      },
    });
    expect(probe.unsupportedReason).toMatch(/python3/i);

    const routeBrowserSpy = vi.fn();
    const service = new AiVirtualDisplayService(backend, {
      routeBrowserToDisplay: routeBrowserSpy,
    });

    // Display creation still succeeds on Xvfb-only hosts.
    const created = await service.create({ width: 1280, height: 800 });
    expect(created.created).toBe(true);
    expect(created.status.active).toBe(true);
    expect(created.status.capabilities.routeBrowser).toBe(false);

    // Browser routing fails closed with VIRTUAL_DISPLAY_DEPENDENCY_MISSING instead of misleading moved=false.
    await expect(service.routeWindow({ target: 'browser' })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
      message: expect.stringMatching(/python3/i),
    });
    expect(routeBrowserSpy).not.toHaveBeenCalled();

    await service.destroy();
  });
});

describe('WindowsAiVirtualDisplayBackend', () => {
  it('explicitly fails closed with VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM', async () => {
    const backend = new WindowsAiVirtualDisplayBackend();
    const probe = await backend.probe();
    expect(probe).toMatchObject({
      supported: false,
      platform: 'win32',
      backend: 'windows-unsupported',
      unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
    });
    await expect(backend.create()).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
    });
  });
});

describe('AiVirtualDisplayService', () => {
  it('serializes concurrent create calls, routes browser, and rejects removed focus-remote-view', async () => {
    let active: ReturnType<LinuxAiVirtualDisplayBackend['getActiveDisplay']> = null;
    let createCalls = 0;
    const gate = Promise.withResolvers<void>();
    const backend = {
      platform: 'darwin' as const,
      probe: async () => ({
        supported: true,
        platform: 'darwin' as const,
        backend: 'macos-cg-virtual-display' as const,
        capabilities: {
          create: true,
          routeWindow: true,
          routeBrowser: true,
          remoteDesktopView: true,
          nonFocusStealing: true,
        },
      }),
      create: async (opts: { width: number; height: number; label: string }) => {
        createCalls += 1;
        await gate.promise;
        active = {
          displayId: '42',
          label: opts.label,
          backend: 'macos-cg-virtual-display',
          geometry: { x: 1920, y: 0, width: opts.width, height: opts.height, scaleFactor: 1 },
          createdAt: 100,
          remoteDesktopDisplayId: '42',
        };
        return active;
      },
      getActiveDisplay: () => active,
      destroy: async () => {
        active = null;
      },
    };
    const routeBrowserToDisplay = vi.fn(async (display) => ({
      moved: true,
      target: 'browser' as const,
      displayId: display.displayId,
      focusPreserved: true,
    }));
    const service = new AiVirtualDisplayService(backend, {
      routeBrowserToDisplay,
    });

    const p1 = service.create({ width: 1920, height: 1080 });
    const p2 = service.create({ width: 1280, height: 720 });
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(createCalls).toBe(1);
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(false);
    expect(service.getBrowserPlacement()?.displayId).toBe('42');

    const routed = await service.handleRequest({ op: 'route-window', target: 'browser' });
    expect(routed).toEqual({
      ok: true,
      op: 'route-window',
      result: { moved: true, target: 'browser', displayId: '42', focusPreserved: true },
    });

    expect(await service.handleRequest({ op: 'focus-remote-view' })).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_INVALID_PARAMS',
    });

    expect(await service.handleRequest({ op: 'invalid' })).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_INVALID_PARAMS',
    });
  });

  it('re-checks authorization inside the serialized queue so a revoked controller cannot run queued mutations', async () => {
    let active: ReturnType<LinuxAiVirtualDisplayBackend['getActiveDisplay']> = null;
    const createStarted = Promise.withResolvers<void>();
    const createGate = Promise.withResolvers<void>();
    const destroySpy = vi.fn(async () => {
      active = null;
    });
    const routeSpy = vi.fn(async () => ({
      moved: true,
      target: 'window' as const,
      displayId: '42',
      focusPreserved: true,
    }));
    const backend = {
      platform: 'darwin' as const,
      probe: async () => ({
        supported: true,
        platform: 'darwin' as const,
        backend: 'macos-cg-virtual-display' as const,
        capabilities: {
          create: true,
          routeWindow: true,
          routeBrowser: true,
          remoteDesktopView: true,
          nonFocusStealing: true,
        },
      }),
      create: async (opts: { width: number; height: number; label: string }) => {
        createStarted.resolve();
        await createGate.promise;
        active = {
          displayId: '42',
          label: opts.label,
          backend: 'macos-cg-virtual-display',
          geometry: { x: 1920, y: 0, width: opts.width, height: opts.height, scaleFactor: 1 },
          createdAt: 100,
        };
        return active;
      },
      getActiveDisplay: () => active,
      routeWindow: routeSpy,
      destroy: destroySpy,
    };

    let authorized = true;
    const assertAuthorized = () => {
      if (!authorized) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
          'Controller revoked',
        );
      }
    };
    const service = new AiVirtualDisplayService(backend);

    // An independent authorized create holds the serialized queue while a remote controller queues mutations.
    const createPromise = service.handleRequest({ op: 'create' });
    await createStarted.promise;

    // Enqueue route-window and destroy while the controller is still authorized.
    const queuedRoute = service.handleRequest(
      { op: 'route-window', target: 'window', pid: 4242 },
      { assertAuthorized },
    );
    const queuedDestroy = service.handleRequest({ op: 'destroy' }, { assertAuthorized });

    // Revoke controller while create is still in flight.
    authorized = false;
    createGate.resolve();

    expect((await createPromise).ok).toBe(true);
    expect(await queuedRoute).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(await queuedDestroy).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(routeSpy).not.toHaveBeenCalled();
    expect(destroySpy).not.toHaveBeenCalled();
  });

  it('aborts and cleans up Xvfb, Hyprland, and macOS display creation when authorization is revoked mid-startup', async () => {
    // 1. Linux Xvfb: suspend during Xauthority write, revoke authorization, release -> 0 subprocesses, auth dir removed, no active display or status broadcast.
    const writeStarted = Promise.withResolvers<void>();
    const writeGate = Promise.withResolvers<void>();
    const xvfbSpawn = vi.fn();
    const removedDirs: string[] = [];
    const xvfbBackend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async () => false,
      mkdtemp: async () => '/tmp/cindy-xvfb-revoked',
      writeFile: async () => {
        writeStarted.resolve();
        await writeGate.promise;
      },
      rm: async (target) => {
        removedDirs.push(target);
      },
      spawnProcess: xvfbSpawn,
      randomHex: () => 'deadbeef0123456789abcdef01234567',
      x11SocketDir: '/tmp/.X11-unix',
      x11LockDir: '/tmp',
    });
    const xvfbService = new AiVirtualDisplayService(xvfbBackend);
    const xvfbOnChanged = vi.fn();
    xvfbService.onChanged(xvfbOnChanged);

    let xvfbAuthorized = true;
    const xvfbCreatePromise = xvfbService.handleRequest(
      { op: 'create' },
      {
        assertAuthorized: () => {
          if (!xvfbAuthorized) {
            throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked during Xauthority write');
          }
        },
      },
    );
    await writeStarted.promise;
    xvfbAuthorized = false;
    writeGate.resolve();

    expect(await xvfbCreatePromise).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(xvfbSpawn).not.toHaveBeenCalled();
    expect(removedDirs).toEqual(['/tmp/cindy-xvfb-revoked']);
    expect(xvfbService.getActiveDisplay()).toBeNull();
    expect(xvfbOnChanged).not.toHaveBeenCalled();

    // 2. Linux Hyprland: revoke while waiting for helper create reply -> helper torn down cleanly, no active display or broadcast.
    const hyprCmdReceived = Promise.withResolvers<void>();
    let emitHyprReply: ((obj: unknown) => void) | undefined;
    let hyprReqId: number | undefined;
    let hyprEndSpy: ReturnType<typeof vi.spyOn> | undefined;
    const hyprBackend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-123' },
      isPackaged: false,
      appPath: () => path.join('app'),
      findExecutable: async (name) =>
        name === 'hyprctl' ? '/usr/bin/hyprctl' : name === 'python3' ? '/usr/bin/python3' : null,
      isReadable: async () => true,
      spawnProcess: () => {
        const helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; reqId?: number };
          if (cmd.op === 'create') {
            emitHyprReply = emit;
            hyprReqId = cmd.reqId;
            hyprCmdReceived.resolve();
          }
        });
        hyprEndSpy = vi.spyOn(helper.proc.stdin, 'end');
        return helper.proc;
      },
    });
    const hyprService = new AiVirtualDisplayService(hyprBackend);
    const hyprOnChanged = vi.fn();
    hyprService.onChanged(hyprOnChanged);

    let hyprAuthorized = true;
    const hyprCreatePromise = hyprService.handleRequest(
      { op: 'create' },
      {
        assertAuthorized: () => {
          if (!hyprAuthorized) {
            throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked during Hyprland create');
          }
        },
      },
    );
    await hyprCmdReceived.promise;
    hyprAuthorized = false;
    emitHyprReply?.({
      ok: true,
      id: 'hyprland:CindyAI-revoked',
      name: 'CindyAI-revoked',
      x: 2560,
      y: 0,
      width: 1920,
      height: 1080,
      scaleFactor: 1,
      reqId: hyprReqId,
    });

    expect(await hyprCreatePromise).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(hyprEndSpy).toHaveBeenCalledTimes(1);
    expect(hyprService.getActiveDisplay()).toBeNull();
    expect(hyprOnChanged).not.toHaveBeenCalled();

    // 3. macOS: revoke while waiting for helper create reply -> helper torn down cleanly, no active display or broadcast.
    const macCmdReceived = Promise.withResolvers<void>();
    let emitMacReply: ((obj: unknown) => void) | undefined;
    let macReqId: number | undefined;
    let macEndSpy: ReturnType<typeof vi.spyOn> | undefined;
    const macBackend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => '/Applications/Cindy.app/Contents/Resources',
      access: async () => undefined,
      exec: async () => ({ stdout: '{"available":true}\n', stderr: '' }),
      spawnHelper: () => {
        const helper = createFakeHelper((line, emit) => {
          const cmd = JSON.parse(line) as { op: string; reqId?: number };
          if (cmd.op === 'create') {
            emitMacReply = emit;
            macReqId = cmd.reqId;
            macCmdReceived.resolve();
          }
        });
        macEndSpy = vi.spyOn(helper.proc.stdin, 'end');
        return helper.proc;
      },
      getAllDisplays: () => [],
      sleep: async () => undefined,
    });
    const macService = new AiVirtualDisplayService(macBackend);
    const macOnChanged = vi.fn();
    macService.onChanged(macOnChanged);

    let macAuthorized = true;
    const macCreatePromise = macService.handleRequest(
      { op: 'create' },
      {
        assertAuthorized: () => {
          if (!macAuthorized) {
            throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked during macOS create');
          }
        },
      },
    );
    await macCmdReceived.promise;
    macAuthorized = false;
    emitMacReply?.({
      ok: true,
      id: 99,
      x: 1512,
      y: 0,
      width: 1920,
      height: 1080,
      scaleFactor: 1,
      reqId: macReqId,
    });

    expect(await macCreatePromise).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(macEndSpy).toHaveBeenCalledTimes(1);
    expect(macService.getActiveDisplay()).toBeNull();
    expect(macOnChanged).not.toHaveBeenCalled();
  });

  it('routes managed browser using verified relocated real-profile port and honest Xvfb env verification', async () => {
    const relocatedIdentity = {
      cdpPort: 18801,
      cdpHttpUrl: 'http://127.0.0.1:18801',
      managedUserDataDir: '/tmp/cindy-browser/browser/Cindy-real/user-data',
      useRealProfile: true,
    };

    // Ignores foreign process on port 18800 and resolves verified PID on relocated port 18801.
    const resolvedPid = await resolveManagedBrowserPid(relocatedIdentity, {
      readProfileOwnerPid: () => null,
      findPortOwners: async (port) => (port === 18801 ? [8001, 8002] : [7000]),
      verifyManagedChromePid: ({ pid, cdpPort }) => pid === 8002 && cdpPort === 18801,
    });
    expect(resolvedPid).toBe(8002);

    const nativeRouteWindow = vi.fn(async ({ pid }) => ({
      moved: true,
      target: 'window' as const,
      displayId: '42',
      focusPreserved: true,
      detail: `pid=${pid}`,
    }));
    const nativeMoved = await routeManagedBrowserToVirtualDisplay(
      {
        displayId: '42',
        label: 'AI',
        backend: 'macos-cg-virtual-display',
        geometry: { x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
        createdAt: 1,
      },
      null,
      { routeWindow: nativeRouteWindow },
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: ({ pid, cdpPort }) => pid === 8002 && cdpPort === 18801,
      },
    );
    expect(nativeRouteWindow).toHaveBeenCalledExactlyOnceWith({ pid: 8002 });
    expect(nativeMoved).toMatchObject({ moved: true, target: 'browser', displayId: '42' });

    const xvfbDisplay = {
      displayId: 'xvfb::99',
      label: 'AI',
      backend: 'linux-xvfb' as const,
      geometry: { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
      createdAt: 1,
      x11Display: ':99',
    };
    const launchEnv = { DISPLAY: ':99', XAUTHORITY: '/tmp/cindy-xvfb-1/Xauthority' };

    // Honest moved: false when no browser is running (and never leaks XAUTHORITY path).
    const notRunning = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => null,
        findPortOwners: async () => [],
      },
    );
    expect(notRunning.moved).toBe(false);
    expect(notRunning.x11Display).toBe(':99');
    expect(notRunning.detail).not.toContain('/tmp/cindy-xvfb-1/Xauthority');

    // Honest moved: false when running browser is on the physical :0 display.
    const wrongDisplay = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () => parseProcEnviron('DISPLAY=:0\0XAUTHORITY=/home/u/.Xauthority\0'),
      },
    );
    expect(wrongDisplay.moved).toBe(false);

    // Env matches, but no verified viewable X11 window -> moved: false.
    const envOnlyXvfb = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () =>
          parseProcEnviron('DISPLAY=:99\0XAUTHORITY=/tmp/cindy-xvfb-1/Xauthority\0'),
        verifyX11WindowOnDisplay: async () => false,
      },
    );
    expect(envOnlyXvfb.moved).toBe(false);

    // Honest moved: true ONLY when DISPLAY, XAUTHORITY, AND a viewable X11 window on :99 are all confirmed.
    const verifiedXvfb = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () =>
          parseProcEnviron('DISPLAY=:99\0XAUTHORITY=/tmp/cindy-xvfb-1/Xauthority\0'),
        verifyX11WindowOnDisplay: async () => true,
      },
    );
    expect(verifiedXvfb.moved).toBe(true);
    expect(verifiedXvfb.x11Display).toBe(':99');

    // Real Linux Chrome 157 clears DISPLAY and XAUTHORITY from main-process /proc/<pid>/environ:
    // must still fail closed (moved: false) before a viewable X11 window exists on :99,
    // and return moved: true once the isolated X11 probe proves viewable window ownership on :99.
    const clearedEnvNoWindow = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () => parseProcEnviron('HOME=/home/user\0PATH=/usr/bin\0'),
        verifyX11WindowOnDisplay: async () => false,
      },
    );
    expect(clearedEnvNoWindow.moved).toBe(false);

    const clearedEnvVerifiedWindow = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      launchEnv,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () => parseProcEnviron('HOME=/home/user\0PATH=/usr/bin\0'),
        verifyX11WindowOnDisplay: async ({ display, xauthority, pid }) =>
          display === ':99' && xauthority === launchEnv.XAUTHORITY && pid === 8002,
      },
    );
    expect(clearedEnvVerifiedWindow.moved).toBe(true);
    expect(clearedEnvVerifiedWindow.x11Display).toBe(':99');

    // Missing launchEnv XAUTHORITY fails closed without attempting an unauthenticated X11 probe.
    const probeSpy = vi.fn(async () => true);
    const missingAuth = await routeManagedBrowserToVirtualDisplay(
      xvfbDisplay,
      null,
      {},
      {
        getManagedBrowserIdentity: () => relocatedIdentity,
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () => ({}),
        verifyX11WindowOnDisplay: probeSpy,
      },
    );
    expect(missingAuth.moved).toBe(false);
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('fails closed when managedUserDataDir is missing and re-checks authorization after async PID lookup', async () => {
    const routeWindowSpy = vi.fn(async () => ({
      moved: true,
      target: 'window' as const,
      displayId: '42',
      focusPreserved: true,
    }));
    const display = {
      displayId: '42',
      label: 'AI',
      backend: 'macos-cg-virtual-display' as const,
      geometry: { x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
      createdAt: 1,
    };

    // Missing managedUserDataDir must fail closed and never accept an unverified port owner.
    expect(
      await resolveManagedBrowserPid(
        {
          cdpPort: 18800,
          cdpHttpUrl: 'http://127.0.0.1:18800',
          useRealProfile: false,
        },
        {
          findPortOwners: async () => [7777],
          verifyManagedChromePid: () => true,
        },
      ),
    ).toBeNull();

    // Port-fallback candidate whose profile ownership cannot be proven (e.g. Darwin flat ps
    // string without matching launch-time owner proof) must fail closed without calling routeWindow.
    const fallbackVerifySpy = vi.fn(() => false);
    await expect(
      routeManagedBrowserToVirtualDisplay(
        display,
        null,
        { routeWindow: routeWindowSpy },
        {
          getManagedBrowserIdentity: () => ({
            cdpPort: 18800,
            cdpHttpUrl: 'http://127.0.0.1:18800',
            managedUserDataDir: '/Users/test/Library/Application Support/Cindy/browser/Cindy/user-data',
            useRealProfile: false,
          }),
          readProfileOwnerPid: () => null,
          findPortOwners: async () => [9001],
          verifyManagedChromePid: fallbackVerifySpy,
        },
      ),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND' });
    expect(fallbackVerifySpy).toHaveBeenCalledWith({
      pid: 9001,
      cdpPort: 18800,
      userDataDir: '/Users/test/Library/Application Support/Cindy/browser/Cindy/user-data',
    });
    expect(routeWindowSpy).not.toHaveBeenCalled();

    await expect(
      routeManagedBrowserToVirtualDisplay(
        display,
        null,
        { routeWindow: routeWindowSpy },
        {
          getManagedBrowserIdentity: () => ({
            cdpPort: 18800,
            cdpHttpUrl: 'http://127.0.0.1:18800',
            useRealProfile: false,
          }),
          findPortOwners: async () => [7777],
        },
      ),
    ).rejects.toMatchObject({ errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND' });
    expect(routeWindowSpy).not.toHaveBeenCalled();

    // Authorization revoked while findPortOwners is awaiting must abort before backend.routeWindow.
    let authorized = true;
    const lookupGate = Promise.withResolvers<number[]>();
    const assertAuthorized = () => {
      if (!authorized) {
        throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked mid-lookup');
      }
    };
    const pending = routeManagedBrowserToVirtualDisplay(
      display,
      null,
      { routeWindow: routeWindowSpy },
      {
        getManagedBrowserIdentity: () => ({
          cdpPort: 18801,
          cdpHttpUrl: 'http://127.0.0.1:18801',
          managedUserDataDir: '/tmp/cindy-browser/browser/Cindy-real/user-data',
          useRealProfile: true,
        }),
        readProfileOwnerPid: () => null,
        findPortOwners: () => lookupGate.promise,
        verifyManagedChromePid: () => true,
      },
      assertAuthorized,
    );
    authorized = false;
    lookupGate.resolve([8002]);
    await expect(pending).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(routeWindowSpy).not.toHaveBeenCalled();
  });

  it('verifies actual viewable X11 window ownership over the Xvfb Unix socket before reporting moved=true', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-x11-probe-'));
    const cookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const writeAuthRecord = (displayNum: string, data: Buffer): Buffer => {
      const addr = Buffer.from('localhost', 'utf8');
      const num = Buffer.from(displayNum, 'utf8');
      const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'utf8');
      const out = Buffer.alloc(2 + 2 + addr.length + 2 + num.length + 2 + name.length + 2 + data.length);
      let off = 0;
      out.writeUInt16BE(256, off); off += 2; // FamilyLocal
      out.writeUInt16BE(addr.length, off); off += 2; addr.copy(out, off); off += addr.length;
      out.writeUInt16BE(num.length, off); off += 2; num.copy(out, off); off += num.length;
      out.writeUInt16BE(name.length, off); off += 2; name.copy(out, off); off += name.length;
      out.writeUInt16BE(data.length, off); off += 2; data.copy(out, off);
      return out;
    };
    const authFile = path.join(tmpDir, 'Xauthority');
    await fs.writeFile(authFile, writeAuthRecord('99', cookie));

    let windowsOnDisplay: Array<{ id: number; mapState: number; pid: number }> = [];
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\cindy-x11-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
        : path.join(tmpDir, 'X99');
    const server = net.createServer((conn) => {
      let buf = Buffer.alloc(0);
      let handshakeDone = false;
      conn.on('data', (chunk) => {
        const piece = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        buf = Buffer.concat([buf, piece]);
        while (true) {
          if (!handshakeDone) {
            if (buf.length < 12) return;
            const nameLen = buf.readUInt16LE(6);
            const dataLen = buf.readUInt16LE(8);
            const pad = (n: number) => (n + 3) & ~3;
            const total = 12 + pad(nameLen) + pad(dataLen);
            if (buf.length < total) return;
            const gotCookie = buf.subarray(12 + pad(nameLen), 12 + pad(nameLen) + dataLen);
            buf = buf.subarray(total);
            handshakeDone = true;
            if (!gotCookie.equals(cookie)) {
              const fail = Buffer.alloc(8);
              fail[0] = 0;
              conn.write(fail);
              return;
            }
            // Minimal X11 Success Setup reply: 8-byte header + 32-byte body + 4-byte root window.
            const body = Buffer.alloc(36);
            body[20] = 1; // numScreens = 1
            body[21] = 0; // numFormats = 0
            body.writeUInt32LE(0x100, 32); // root window = 0x100
            const head = Buffer.alloc(8);
            head[0] = 1; // Success
            head.writeUInt16LE(body.length / 4, 6);
            conn.write(Buffer.concat([head, body]));
            continue;
          }
          if (buf.length < 4) return;
          const reqBytes = buf.readUInt16LE(2) * 4;
          if (buf.length < reqBytes) return;
          const req = buf.subarray(0, reqBytes);
          buf = buf.subarray(reqBytes);
          const opcode = req[0]!;
          if (opcode === 16) {
            // InternAtom(_NET_WM_PID) -> atom 420
            const reply = Buffer.alloc(32);
            reply[0] = 1;
            reply.writeUInt32LE(420, 8);
            conn.write(reply);
          } else if (opcode === 15) {
            // QueryTree
            const parent = req.readUInt32LE(4);
            const kids = parent === 0x100 ? windowsOnDisplay.map((w) => w.id) : [];
            const reply = Buffer.alloc(32 + kids.length * 4);
            reply[0] = 1;
            reply.writeUInt32LE(kids.length, 4);
            reply.writeUInt16LE(kids.length, 16);
            kids.forEach((id, idx) => reply.writeUInt32LE(id, 32 + idx * 4));
            conn.write(reply);
          } else if (opcode === 3) {
            // GetWindowAttributes
            const win = req.readUInt32LE(4);
            const entry = windowsOnDisplay.find((w) => w.id === win);
            const reply = Buffer.alloc(44);
            reply[0] = 1;
            reply.writeUInt32LE(3, 4);
            reply[26] = entry?.mapState ?? 0;
            conn.write(reply);
          } else if (opcode === 20) {
            // GetProperty(_NET_WM_PID)
            const win = req.readUInt32LE(4);
            const entry = windowsOnDisplay.find((w) => w.id === win);
            if (!entry) {
              const reply = Buffer.alloc(32);
              reply[0] = 1;
              conn.write(reply);
            } else {
              const reply = Buffer.alloc(36);
              reply[0] = 1;
              reply[1] = 32; // format = 32
              reply.writeUInt32LE(1, 4); // 1 extra word
              reply.writeUInt32LE(6, 8); // CARDINAL
              reply.writeUInt32LE(1, 16); // valueLen = 1
              reply.writeUInt32LE(entry.pid, 32);
              conn.write(reply);
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const xvfbDisplay = {
        displayId: 'xvfb::99',
        label: 'AI',
        backend: 'linux-xvfb' as const,
        geometry: { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
        createdAt: 1,
        x11Display: ':99',
      };
      const launchEnv = { DISPLAY: ':99', XAUTHORITY: authFile };
      const baseRoutingDeps = {
        getManagedBrowserIdentity: () => ({
          cdpPort: 18801,
          cdpHttpUrl: 'http://127.0.0.1:18801',
          managedUserDataDir: '/tmp/cindy-browser/browser/Cindy-real/user-data',
          useRealProfile: true,
        }),
        readProfileOwnerPid: () => 8002,
        verifyManagedChromePid: () => true,
        readProcessEnv: async () => parseProcEnviron(`DISPLAY=:99\0XAUTHORITY=${authFile}\0`),
        verifyX11WindowOnDisplay: (p: { display: string; xauthority: string; pid: number }) =>
          hasViewableX11WindowForPid({ ...p, socketPath }),
      };

      // 1. Browser process matches env, but has NO window yet -> moved: false.
      windowsOnDisplay = [];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

      // 2. Browser window is unmapped/closed (mapState = 0) -> moved: false.
      windowsOnDisplay = [{ id: 0x201, mapState: 0, pid: 8002 }];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

      // 3. Viewable window belongs to another PID -> moved: false.
      windowsOnDisplay = [{ id: 0x202, mapState: 2, pid: 9999 }];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

      // 4. Viewable window carrying _NET_WM_PID === 8002 -> moved: true.
      windowsOnDisplay = [{ id: 0x203, mapState: 2, pid: 8002 }];
      const confirmed = await routeManagedBrowserToVirtualDisplay(
        xvfbDisplay,
        launchEnv,
        {},
        baseRoutingDeps,
      );
      expect(confirmed.moved).toBe(true);
      expect(confirmed.x11Display).toBe(':99');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects AI_VIRTUAL_DISPLAY_CHANNEL for shared-task guests while allowing same-account controllers', async () => {
    const requestAiVirtualDisplay = vi.fn(async () => ({
      ok: true as const,
      op: 'status' as const,
      status: {
        supported: true,
        platform: 'linux' as const,
        backend: 'linux-xvfb' as const,
        active: false,
        display: null,
        capabilities: {
          create: true,
          routeWindow: false,
          routeBrowser: true,
          remoteDesktopView: false,
          nonFocusStealing: true,
        },
      },
    }));

    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      executeTaskTags: vi.fn(async () => ({ ok: true, tags: [] })) as never,
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestAiVirtualDisplay,
      readDeviceLinkSettings: () => ({
        agentNetEnabled: true,
        agentNetOnlyEncrypted: false,
        remoteDesktopEnabled: false,
        remoteControlEnabled: true,
        keepAwake: false,
        revokedControllers: [],
        disabledControlDeviceIds: [],
        lastKnownDeviceNames: {},
      }),
      noteControllerAccessAllowed: vi.fn(),
      noteControllerAccessDenied: vi.fn(),
      syncRemoteControlAccessGeneration: vi.fn(),
      dispatchLocalInvoke: vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: vi.fn(),
      projectRemoteSessionResult: async (_ch, value) => value,
      projectRemoteBotPush: async (_ch, p) => p,
      hasRemoteBotSessionLookup: () => false,
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: (src) =>
        isSharedTaskPeer(src)
          ? ({
              author: { sessionId: 's1', displayName: 'Guest' },
              isCurrent: () => true,
            } as never)
          : null,
      captureSharedTaskPush: () => null,
      assertSharedTaskInvoke: () => {
        throw new Error('denied');
      },
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({
        ok: false,
        error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Shared task request denied' },
      }),
      MAX_SHARED_TASK_TOPICS: 4,
      refreshSharedTaskPeer: vi.fn(async () => undefined),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: vi.fn(async () => ({
        topics: [],
        verified: new Set<string>(),
        isFresh: () => true,
      })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        register: vi.fn(),
        unregister: vi.fn(),
        tapBroadcast: vi.fn(),
        emit: vi.fn(),
        setListener: vi.fn(),
        isInstalled: () => false,
        installBroadcastTap: vi.fn(),
      } as never,
      RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
      sanitizeBotAuthorizationMetaForRemote: (v) => v,
      projectInteractionDismissedForRemote: (v) => v,
      projectInteractionRequestForRemote: (v) => v,
      remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'denied' }),
    });

    // Shared-task guest and provider-share guest must be rejected and never reach requestAiVirtualDisplay.
    const sharedGuest = sharedTaskGuestPeer('task-1', 'member-1', 'guest-dev-1');
    const guestResult = await dispatch.runInvoke(sharedGuest, {
      channel: AI_VIRTUAL_DISPLAY_CHANNEL,
      args: [{ op: 'status' }],
    });
    expect(guestResult.ok).toBe(false);
    expect(requestAiVirtualDisplay).not.toHaveBeenCalled();

    const shareGuest = providerShareGuestPeer('share-1', 'member-2', 'guest-dev-2');
    const shareGuestResult = await dispatch.runInvoke(shareGuest, {
      channel: AI_VIRTUAL_DISPLAY_CHANNEL,
      args: [{ op: 'status' }],
    });
    expect(shareGuestResult.ok).toBe(false);
    expect(requestAiVirtualDisplay).not.toHaveBeenCalled();

    // Same-account controller succeeds cleanly.
    const ownerResult = await dispatch.runInvoke('same-account-device-1', {
      channel: AI_VIRTUAL_DISPLAY_CHANNEL,
      args: [{ op: 'status' }],
    });
    expect(ownerResult).toMatchObject({ ok: true, result: { ok: true, op: 'status' } });
    expect(requestAiVirtualDisplay).toHaveBeenCalledExactlyOnceWith('same-account-device-1', {
      op: 'status',
    });
  });
});

/**
 * Target-computer entry regression (tier: unit).
 * Protects against stale queued or mid-flight remote virtual-display mutations
 * surviving a remote-control off/on toggle or per-controller revoke/re-authorize
 * cycle while an earlier operation occupies AiVirtualDisplayService's serial queue.
 */
describe('createAiVirtualDisplayRemoteHandler generation fencing', () => {
  function createHarness() {
    const settings = {
      agentNetEnabled: true,
      agentNetOnlyEncrypted: false,
      remoteDesktopEnabled: false,
      remoteControlEnabled: true,
      keepAwake: false,
      revokedControllers: [] as string[],
      disabledControlDeviceIds: [] as string[],
      lastKnownDeviceNames: {} as Record<string, string>,
    };
    const access = createRemoteControlAccess({
      readDeviceLinkSettings: () => settings,
    });

    let activeDisplay: ReturnType<AiVirtualDisplayBackend['getActiveDisplay']> = null;
    let createGate: Promise<void> | null = null;
    let onCreateEntered: (() => void) | null = null;
    let probeGate: Promise<void> | null = null;
    let onProbeEntered: (() => void) | null = null;

    const routeWindowSpy = vi.fn(async () => ({
      target: 'window' as const,
      moved: true,
      focusPreserved: true,
      displayId: 'vd-1',
    }));
    const destroySpy = vi.fn(async () => {
      activeDisplay = null;
    });
    const routeBrowserSpy = vi.fn(async () => ({
      target: 'browser' as const,
      moved: true,
      focusPreserved: true,
      displayId: 'vd-1',
    }));

    const backend: AiVirtualDisplayBackend = {
      platform: 'darwin',
      async probe() {
        onProbeEntered?.();
        if (probeGate) await probeGate;
        return {
          supported: true,
          platform: 'darwin',
          backend: 'macos-cg-virtual-display',
          capabilities: {
            create: true,
            routeWindow: true,
            routeBrowser: true,
            remoteDesktopView: true,
            nonFocusStealing: true,
          },
        };
      },
      async create(options, _onUnexpectedExit, assertAuthorized) {
        onCreateEntered?.();
        if (createGate) await createGate;
        assertAuthorized?.();
        const created = {
          displayId: 'vd-1',
          backend: 'macos-cg-virtual-display' as const,
          label: options.label,
          geometry: {
            x: 1512,
            y: 0,
            width: options.width,
            height: options.height,
            scaleFactor: 1,
          },
          createdAt: 1_700_000_000_000,
        };
        activeDisplay = created;
        return created;
      },
      getActiveDisplay: () => activeDisplay,
      destroy: destroySpy,
      routeWindow: routeWindowSpy,
    };

    const service = new AiVirtualDisplayService(backend, {
      routeBrowserToDisplay: routeBrowserSpy,
    });
    const handleRemote = createAiVirtualDisplayRemoteHandler({
      service,
      readDeviceLinkSettings: () => settings,
      remoteControlAccessGeneration: access.remoteControlAccessGeneration,
      deviceAccessGeneration: access.deviceAccessGeneration,
      isControllerAccessAllowed: access.isControllerAccessAllowed,
      noteControllerAccessDenied: access.noteControllerAccessDenied,
    });

    return {
      settings,
      access,
      service,
      handleRemote,
      routeWindowSpy,
      destroySpy,
      routeBrowserSpy,
      holdNextCreate() {
        let release!: () => void;
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        createGate = new Promise<void>((resolve) => {
          release = () => {
            createGate = null;
            resolve();
          };
        });
        onCreateEntered = () => {
          onCreateEntered = null;
          markEntered();
        };
        return { entered, release };
      },
      holdNextProbe() {
        let release!: () => void;
        let markEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        probeGate = new Promise<void>((resolve) => {
          release = () => {
            probeGate = null;
            resolve();
          };
        });
        onProbeEntered = () => {
          onProbeEntered = null;
          markEntered();
        };
        return { entered, release };
      },
    };
  }

  it('rejects queued route-window and destroy requests after remote control is disabled and re-enabled, while allowing fresh requests', async () => {
    const h = createHarness();
    const createHold = h.holdNextCreate();

    // Hold the serialized queue with an in-flight create.
    const createPromise = h.service.create({ width: 1280, height: 800 });
    await createHold.entered;

    // Enqueue old remote requests under the original authorization.
    const staleRoutePromise = h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'window',
      pid: 4242,
    });
    const staleDestroyPromise = h.handleRemote('peer-a', { op: 'destroy' });

    // Disable remote control, then re-enable it before the queue drains.
    h.settings.remoteControlEnabled = false;
    h.access.syncRemoteControlAccessGeneration();
    h.settings.remoteControlEnabled = true;
    h.access.syncRemoteControlAccessGeneration();

    // Release the queue and verify both stale requests are fenced without touching the backend.
    createHold.release();
    const [created, staleRoute, staleDestroy] = await Promise.all([
      createPromise,
      staleRoutePromise,
      staleDestroyPromise,
    ]);
    expect(created.created).toBe(true);
    expect(staleRoute).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(staleDestroy).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(h.routeWindowSpy).not.toHaveBeenCalled();
    expect(h.destroySpy).not.toHaveBeenCalled();

    // Fresh requests issued under the restored authorization succeed normally.
    const freshRoute = await h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'window',
      pid: 4243,
    });
    expect(freshRoute).toMatchObject({
      ok: true,
      op: 'route-window',
      result: { moved: true, displayId: 'vd-1' },
    });
    expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
      pid: 4243,
      windowId: undefined,
      title: undefined,
    });

    const freshDestroy = await h.handleRemote('peer-a', { op: 'destroy' });
    expect(freshDestroy).toMatchObject({ ok: true, op: 'destroy', destroyed: true });
    expect(h.destroySpy).toHaveBeenCalledTimes(1);
  });

  it('rejects queued requests for a revoked-then-reauthorized peer without affecting neighbors, and allows fresh requests from that peer', async () => {
    const h = createHarness();
    const createHold = h.holdNextCreate();

    const createPromise = h.service.create({ width: 1280, height: 800 });
    await createHold.entered;

    const stalePeerARoutePromise = h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'window',
      pid: 5151,
    });
    const stalePeerADestroyPromise = h.handleRemote('peer-a', { op: 'destroy' });
    const peerBRoutePromise = h.handleRemote('peer-b', {
      op: 'route-window',
      target: 'window',
      pid: 6161,
    });

    // Revoke peer-a and re-authorize it before the queue drains.
    h.settings.revokedControllers = ['peer-a'];
    h.access.bumpDeviceAccessGeneration('peer-a');
    h.settings.revokedControllers = [];

    createHold.release();
    const [created, stalePeerARoute, stalePeerADestroy, peerBRoute] = await Promise.all([
      createPromise,
      stalePeerARoutePromise,
      stalePeerADestroyPromise,
      peerBRoutePromise,
    ]);
    expect(created.created).toBe(true);
    expect(stalePeerARoute).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(stalePeerADestroy).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(peerBRoute).toMatchObject({
      ok: true,
      op: 'route-window',
      result: { moved: true, displayId: 'vd-1' },
    });
    expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
      pid: 6161,
      windowId: undefined,
      title: undefined,
    });
    expect(h.destroySpy).not.toHaveBeenCalled();

    // Fresh requests issued by peer-a after re-authorization execute normally.
    const freshPeerARoute = await h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'window',
      pid: 5152,
    });
    expect(freshPeerARoute).toMatchObject({
      ok: true,
      op: 'route-window',
      result: { moved: true, displayId: 'vd-1' },
    });
    expect(h.routeWindowSpy).toHaveBeenLastCalledWith({
      pid: 5152,
      windowId: undefined,
      title: undefined,
    });

    const freshPeerADestroy = await h.handleRemote('peer-a', { op: 'destroy' });
    expect(freshPeerADestroy).toMatchObject({ ok: true, op: 'destroy', destroyed: true });
    expect(h.destroySpy).toHaveBeenCalledTimes(1);
  });

  it('fences an in-flight route-window(browser) at its post-probe async checkpoint when access is interrupted and restored', async () => {
    const h = createHarness();
    await h.service.create({ width: 1280, height: 800 });

    const probeHold = h.holdNextProbe();
    const staleBrowserRoutePromise = h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'browser',
    });
    await probeHold.entered;

    // Interrupt and restore remote control while probe() is in flight.
    h.settings.remoteControlEnabled = false;
    h.access.syncRemoteControlAccessGeneration();
    h.settings.remoteControlEnabled = true;
    h.access.syncRemoteControlAccessGeneration();

    probeHold.release();
    const staleResult = await staleBrowserRoutePromise;
    expect(staleResult).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(h.routeBrowserSpy).not.toHaveBeenCalled();

    const freshResult = await h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'browser',
    });
    expect(freshResult).toMatchObject({
      ok: true,
      op: 'route-window',
      result: { moved: true, displayId: 'vd-1' },
    });
    expect(h.routeBrowserSpy).toHaveBeenCalledTimes(1);
  });

  /**
   * Cross-instance regression (tier: unit).
   * Uses two independent DeviceLinkSettingsStore + RemoteControlAccess instances sharing the
   * same settings directory on disk, verifying that a passive instance's disable->re-enable or
   * revoke->restore cycle fences queued work in the connection-holding instance without relying
   * on an intermediate snapshot or harming unaffected peers.
   */
  it('fences queued requests across two independent instances after remote control is disabled and re-enabled externally', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-cross-global-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const accessExternal = createRemoteControlAccess({
        readDeviceLinkSettings: storeExternal.readDeviceLinkSettings,
      });

      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      const createHold = h.holdNextCreate();
      const createPromise = h.service.create({ width: 1280, height: 800 });
      await createHold.entered;

      const staleRoutePromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 7001,
      });
      const staleDestroyPromise = handleRemoteHolder('peer-a', { op: 'destroy' });

      // Passive instance disables and immediately re-enables remote control on shared disk;
      // the holder never sees the intermediate `remoteControlEnabled: false` snapshot.
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
      accessExternal.syncRemoteControlAccessGeneration();
      await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);
      accessExternal.syncRemoteControlAccessGeneration();

      createHold.release();
      const [created, staleRoute, staleDestroy] = await Promise.all([
        createPromise,
        staleRoutePromise,
        staleDestroyPromise,
      ]);
      expect(created.created).toBe(true);
      expect(staleRoute).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(staleDestroy).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(h.routeWindowSpy).not.toHaveBeenCalled();
      expect(h.destroySpy).not.toHaveBeenCalled();

      // Fresh requests issued under the restored authorization succeed cleanly.
      const freshRoute = await handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 7002,
      });
      expect(freshRoute).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
      expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
        pid: 7002,
        windowId: undefined,
        title: undefined,
      });

      const freshDestroy = await handleRemoteHolder('peer-a', { op: 'destroy' });
      expect(freshDestroy).toMatchObject({ ok: true, op: 'destroy', destroyed: true });
      expect(h.destroySpy).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('fences queued requests across two independent instances after a peer is revoked and restored externally without affecting neighbors', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-cross-peer-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const accessExternal = createRemoteControlAccess({
        readDeviceLinkSettings: storeExternal.readDeviceLinkSettings,
      });

      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      const createHold = h.holdNextCreate();
      const createPromise = h.service.create({ width: 1280, height: 800 });
      await createHold.entered;

      const stalePeerARoutePromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 8001,
      });
      const stalePeerADestroyPromise = handleRemoteHolder('peer-a', { op: 'destroy' });
      const neighborPeerBRoutePromise = handleRemoteHolder('peer-b', {
        op: 'route-window',
        target: 'window',
        pid: 9001,
      });

      // Passive instance revokes and immediately restores peer-a on shared disk;
      // the holder never sees peer-a in `revokedControllers`.
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
      accessExternal.bumpDeviceAccessGeneration('peer-a');
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-a'),
      );
      accessExternal.noteControllerAccessAllowed('peer-a');

      createHold.release();
      const [created, stalePeerARoute, stalePeerADestroy, neighborPeerBRoute] = await Promise.all([
        createPromise,
        stalePeerARoutePromise,
        stalePeerADestroyPromise,
        neighborPeerBRoutePromise,
      ]);
      expect(created.created).toBe(true);
      expect(stalePeerARoute).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(stalePeerADestroy).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(neighborPeerBRoute).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
      expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
        pid: 9001,
        windowId: undefined,
        title: undefined,
      });
      expect(h.destroySpy).not.toHaveBeenCalled();

      // Fresh requests issued by peer-a after restore succeed cleanly.
      const freshPeerARoute = await handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 8002,
      });
      expect(freshPeerARoute).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
      expect(h.routeWindowSpy).toHaveBeenLastCalledWith({
        pid: 8002,
        windowId: undefined,
        title: undefined,
      });

      const freshPeerADestroy = await handleRemoteHolder('peer-a', { op: 'destroy' });
      expect(freshPeerADestroy).toMatchObject({ ok: true, op: 'destroy', destroyed: true });
      expect(h.destroySpy).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  function createFakePeerLinksClient() {
    let frameListener: ((env: Record<string, unknown>) => void) | null = null;
    const linkGenerations = new Map<string, number>();
    const sendLinkAccept = vi.fn((dst: string) => {
      linkGenerations.set(dst, (linkGenerations.get(dst) ?? 0) + 1);
      return false;
    });
    const closeLink = vi.fn();
    const sendPresence = vi.fn();
    const client = {
      onFrame: (cb: (env: Record<string, unknown>) => void) => {
        frameListener = cb;
        return () => {
          if (frameListener === cb) frameListener = null;
        };
      },
      onInboundPeerReleased: () => () => undefined,
      onPeerSendProgress: () => () => undefined,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: (peer: string) => linkGenerations.get(peer) ?? 0,
      getStatus: () => 'online',
      sendLinkAccept,
      closeLink,
      sendPresence,
      sendInvokeResult: vi.fn(),
      sendPush: vi.fn(),
      isPeerConnected: () => true,
      emitFrame: (env: Record<string, unknown>) => {
        frameListener?.(env);
      },
    };
    return { client, sendLinkAccept, closeLink, sendPresence };
  }

  function createHolderDispatchAndPoller(
    storeHolder: ReturnType<typeof createDeviceLinkSettingsStore>,
    accessHolder: ReturnType<typeof createRemoteControlAccess>,
    handleRemoteHolder: ReturnType<typeof createAiVirtualDisplayRemoteHandler>,
    overrides?: {
      hasRemoteBotSessionLookup?: () => boolean;
      assertRemoteBotInvocationAllowed?: (...args: unknown[]) => Promise<void>;
      dispatchLocalInvoke?: (channel: string, args: unknown[]) => Promise<unknown>;
    },
  ) {
    const fake = createFakePeerLinksClient();
    const dispatch = createInboundDispatch({
      app: { getVersion: () => '1.0.0' },
      executeTaskTags: vi.fn(async () => ({ ok: true, tags: [] })) as never,
      TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
      requestAiVirtualDisplay: handleRemoteHolder,
      readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      noteControllerAccessAllowed: accessHolder.noteControllerAccessAllowed,
      noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      syncRemoteControlAccessGeneration: accessHolder.syncRemoteControlAccessGeneration,
      dispatchLocalInvoke: overrides?.dispatchLocalInvoke ?? vi.fn(async () => undefined),
      assertRemoteBotInvocationAllowed: overrides?.assertRemoteBotInvocationAllowed ?? vi.fn(),
      projectRemoteSessionResult: async (_ch, value) => value,
      projectRemoteBotPush: async (_ch, p) => p,
      hasRemoteBotSessionLookup: overrides?.hasRemoteBotSessionLookup ?? (() => false),
      setRemoteBotSessionLookup: vi.fn(),
      captureSharedTaskPeer: () => null,
      captureSharedTaskPush: () => () => true,
      assertSharedTaskInvoke: () => {
        throw new Error('denied');
      },
      sharedTaskMetadataTopic: () => null,
      sharedTaskAccessFailure: () => ({
        ok: false,
        error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' },
      }),
      MAX_SHARED_TASK_TOPICS: 4,
      refreshSharedTaskPeer: vi.fn(async () => undefined),
      releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
      admitSharedTaskFsWatchTopics: vi.fn(async () => ({
        topics: [],
        verified: new Set<string>(),
        isFresh: () => true,
      })),
      setBroadcastTapListener: vi.fn(),
      broadcastTap: {
        register: vi.fn(),
        unregister: vi.fn(),
        tapBroadcast: vi.fn(),
        emit: vi.fn(),
        setListener: vi.fn(),
        isInstalled: () => false,
        installBroadcastTap: vi.fn(),
        captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'test', ownerStamp: null }),
        isDataOwnerBroadcastScopeCurrent: () => true,
      } as never,
      RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
      sanitizeBotAuthorizationMetaForRemote: (v) => v,
      projectInteractionDismissedForRemote: (v) => v,
      projectInteractionRequestForRemote: (v) => v,
      remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'denied' }),
    });
    const unwire = dispatch.wireInboundDispatch(fake.client as never);
    const poller = createExternalSettingsPoller({
      isOwner: () => true,
      getClient: () => fake.client as never,
      readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      syncRemoteControlAccessGeneration: accessHolder.syncRemoteControlAccessGeneration,
      syncDeviceAccessGeneration: accessHolder.deviceAccessGeneration,
      bumpDeviceAccessGeneration: accessHolder.bumpDeviceAccessGeneration,
      noteControllerAccessAllowed: accessHolder.noteControllerAccessAllowed,
      getTrackedControllerIds: dispatch.getTrackedControllerIds,
      isControllerLinkBeforeRevocation: dispatch.isControllerLinkBeforeRevocation,
      dropAllControllers: dispatch.dropAllControllers,
      dropControllersBeforeRevocation: dispatch.dropControllersBeforeRevocation,
      forgetControllerInvokeState: dispatch.forgetControllerInvokeState,
      handleControllerOffline: dispatch.handleControllerOffline,
      purgeRevokedController: dispatch.purgeRevokedController,
    });
    return { ...fake, dispatch, poller, unwire };
  }

  /**
   * Real link-admission + owner-poll regression (tier: unit).
   * Verifies that a delayed owner poll after an external global off->on toggle drops only
   * pre-revocation links and fences pre-revocation queued work, while preserving a newly
   * admitted link established after restore.
   */
  it('preserves a newly restored link on owner poll after global external off->on while dropping stale links and fencing old work', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-link-global-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });
      const { client, dispatch, poller, closeLink, sendLinkAccept, unwire } =
        createHolderDispatchAndPoller(storeHolder, accessHolder, handleRemoteHolder);

      try {
        poller.refreshBaseline();
        // Admit peer-old before the external global toggle.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-old', id: 'open-old-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-old', 'open-old-1', expect.any(Object));
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).toContain('peer-old');

        const createHold = h.holdNextCreate();
        const createPromise = h.service.create({ width: 1280, height: 800 });
        await createHold.entered;

        const staleOldWorkPromise = dispatch.runInvoke('peer-old', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 1001 }],
        });

        // External instance disables and immediately re-enables remote control.
        await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
        await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);

        // Before the owner poll runs, peer-new connects under the restored authorization.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-new', id: 'open-new-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-new', 'open-new-1', expect.any(Object));
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).toContain('peer-new');

        // Delayed owner poll runs now: must close peer-old, but MUST NOT close peer-new!
        poller.poll();
        expect(closeLink).toHaveBeenCalledWith('peer-old', 'toggle-off', 'inbound');
        expect(closeLink).not.toHaveBeenCalledWith('peer-new', expect.anything(), expect.anything());
        const remainingIds = dispatch.getActiveControllers().map((c) => c.deviceId);
        expect(remainingIds).toContain('peer-new');
        expect(remainingIds).not.toContain('peer-old');

        createHold.release();
        const [created, staleOldWork] = await Promise.all([createPromise, staleOldWorkPromise]);
        expect(created.created).toBe(true);
        expect(staleOldWork).toMatchObject({
          ok: true,
          result: { ok: false, errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED' },
        });
        expect(h.routeWindowSpy).not.toHaveBeenCalled();

        // peer-new continues working over its restored connection without needing another reconnect.
        const freshWork = await dispatch.runInvoke('peer-new', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 1002 }],
        });
        expect(freshWork).toMatchObject({
          ok: true,
          result: { ok: true, op: 'route-window', result: { moved: true, displayId: 'vd-1' } },
        });
        expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
          pid: 1002,
          windowId: undefined,
          title: undefined,
        });
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('preserves a restored peer link and unaffected neighbors on owner poll after per-device external revoke->restore while dropping stale un-reopened links', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-link-peer-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });
      const { client, dispatch, poller, closeLink, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        handleRemoteHolder,
      );

      try {
        poller.refreshBaseline();
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-1', payload: {} });
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-b', id: 'open-b-1', payload: {} });
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-c', id: 'open-c-1', payload: {} });

        const createHold = h.holdNextCreate();
        const createPromise = h.service.create({ width: 1280, height: 800 });
        await createHold.entered;

        const stalePeerAWorkPromise = dispatch.runInvoke('peer-a', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 2001 }],
        });
        const neighborPeerBWorkPromise = dispatch.runInvoke('peer-b', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 2002 }],
        });

        // External instance revokes and immediately restores both peer-a and peer-c (peer-b untouched).
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-a',
          'peer-c',
        ]);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a' && id !== 'peer-c'),
        );

        // Before the owner poll runs, peer-a establishes a fresh restored link; peer-c does NOT.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-2', payload: {} });

        // Owner poll runs: must drop stale peer-c, and MUST keep restored peer-a & neighbor peer-b alive.
        poller.poll();
        expect(closeLink).toHaveBeenCalledWith('peer-c', 'revoked', 'inbound');
        expect(closeLink).not.toHaveBeenCalledWith('peer-a', expect.anything(), expect.anything());
        expect(closeLink).not.toHaveBeenCalledWith('peer-b', expect.anything(), expect.anything());
        const remainingIds = dispatch.getActiveControllers().map((c) => c.deviceId);
        expect(remainingIds).toContain('peer-a');
        expect(remainingIds).toContain('peer-b');
        expect(remainingIds).not.toContain('peer-c');

        createHold.release();
        const [created, stalePeerAWork, neighborPeerBWork] = await Promise.all([
          createPromise,
          stalePeerAWorkPromise,
          neighborPeerBWorkPromise,
        ]);
        expect(created.created).toBe(true);
        expect(stalePeerAWork).toMatchObject({
          ok: true,
          result: { ok: false, errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED' },
        });
        expect(neighborPeerBWork).toMatchObject({
          ok: true,
          result: { ok: true, op: 'route-window', result: { moved: true, displayId: 'vd-1' } },
        });
        expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith({
          pid: 2002,
          windowId: undefined,
          title: undefined,
        });

        // Restored peer-a's fresh request over its newly admitted link succeeds.
        const freshPeerAWork = await dispatch.runInvoke('peer-a', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 2003 }],
        });
        expect(freshPeerAWork).toMatchObject({
          ok: true,
          result: { ok: true, op: 'route-window', result: { moved: true, displayId: 'vd-1' } },
        });
        expect(h.routeWindowSpy).toHaveBeenLastCalledWith({
          pid: 2003,
          windowId: undefined,
          title: undefined,
        });
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Small-capacity history compaction regression (tier: unit).
   * Verifies that evicting per-controller revocation entries advances `controllerRevocationFloor`
   * (conservatively fencing pre-compaction unverifiable grants) and that subsequent revocations
   * of an evicted device receive strictly higher versions from `controllerRevocationSeq`.
   */
  it('allocates strictly monotonic versions and fences pre-compaction grants after small-capacity eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        maxControllerRevocationVersions: 2,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        maxControllerRevocationVersions: 2,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      // Cycle 1: peer-a enqueues work before compaction, then is revoked, restored, and evicted.
      const createHold1 = h.holdNextCreate();
      const createPromise1 = h.service.create({ width: 1280, height: 800 });
      await createHold1.entered;

      const preCompactionPromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 3001,
      });

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-a'),
      );
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-b']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-c']);

      const afterCompaction = storeHolder.readDeviceLinkSettings();
      expect(afterCompaction.controllerRevocationVersions).toEqual({ 'peer-b': 2, 'peer-c': 3 });
      expect(afterCompaction.controllerRevocationFloor).toBe(1);
      expect(afterCompaction.controllerRevocationSeq).toBe(3);

      createHold1.release();
      const [, preCompactionResult] = await Promise.all([createPromise1, preCompactionPromise]);
      expect(preCompactionResult).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(h.routeWindowSpy).not.toHaveBeenCalled();

      // Fresh request after compaction observes the raised floor and succeeds.
      const postCompactionFresh = await handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 3002,
      });
      expect(postCompactionFresh).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });

      // Cycle 2: peer-a (previously evicted!) is revoked again -> receives monotonic seq=4 (never 1).
      await h.service.destroy();
      const createHold2 = h.holdNextCreate();
      const createPromise2 = h.service.create({ width: 1280, height: 800 });
      await createHold2.entered;

      const staleAfterEvictPromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 3003,
      });

      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-a'),
      );

      const afterReRevoke = storeHolder.readDeviceLinkSettings();
      expect(afterReRevoke.controllerRevocationVersions).toEqual({ 'peer-c': 3, 'peer-a': 4 });
      expect(afterReRevoke.controllerRevocationFloor).toBe(2);
      expect(afterReRevoke.controllerRevocationSeq).toBe(4);

      createHold2.release();
      const [, staleAfterEvictResult] = await Promise.all([createPromise2, staleAfterEvictPromise]);
      expect(staleAfterEvictResult).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(h.routeWindowSpy).toHaveBeenCalledTimes(1); // still only pid 3002

      // Fresh request after second restore succeeds cleanly.
      const freshAfterSecondRestore = await handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 3004,
      });
      expect(freshAfterSecondRestore).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
      expect(h.routeWindowSpy).toHaveBeenLastCalledWith({
        pid: 3004,
        windowId: undefined,
        title: undefined,
      });
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Offline reconnect + cross-instance revoke/restore + delayed poll regression (tier: unit).
   * Verifies that retained reconnect backlog (remembered subscriptions, offline push queue,
   * pending invoke result outbox) carries its admitted revocation version across ordinary
   * disconnect, is purged BEFORE admitting/flushing on reconnect after a cross-instance
   * revoke->restore, and the newly restored link stays alive across the subsequent owner poll.
   */
  it('purges pre-revocation offline backlog on reconnect after ordinary disconnect + cross-instance revoke->restore while preserving the new link on later poll', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-offline-reconnect-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });
      const { client, dispatch, poller, closeLink, sendLinkAccept, unwire } =
        createHolderDispatchAndPoller(storeHolder, accessHolder, handleRemoteHolder);

      try {
        poller.refreshBaseline();
        // Legacy peer connects (subscribes to wildcard '*') under version 0.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-a', 'open-a-1', expect.any(Object));

        // Force an invoke result into remoteInvokeResultOutbox (transient send failure).
        client.sendInvokeResult.mockImplementationOnce(() => {
          throw new Error('BACKPRESSURE');
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-a',
          id: 'req-pre-revoke',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => {
          expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
        });

        // Ordinary disconnect: removes acceptedLinkControllers entry, retains backlog.
        dispatch.handleControllerOffline('peer-a');
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).not.toContain('peer-a');

        // Push while offline: lands in offlinePushQueue for peer-a's remembered subscription.
        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 'sess-pre-revoke',
          event: { type: 'text', text: 'pre-revoke-secret' },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

        // Passive instance revokes and immediately restores peer-a before any owner poll runs.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a'),
        );

        client.sendInvokeResult.mockClear();
        client.sendPush.mockClear();

        // Peer reconnects BEFORE poller.poll(): must purge pre-revocation outbox & offline pushes
        // BEFORE accepting/flushing, and never deliver any pre-revocation data.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-2', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-a', 'open-a-2', expect.any(Object));
        expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(0);
        expect(dispatch.__testing.queuedPushesFor('peer-a')).toEqual([]);
        expect(client.sendInvokeResult).not.toHaveBeenCalled();
        expect(client.sendPush).not.toHaveBeenCalled();

        // Subsequent owner poll MUST preserve the newly restored link.
        poller.poll();
        expect(closeLink).not.toHaveBeenCalledWith('peer-a', expect.anything(), expect.anything());
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).toContain('peer-a');

        // Fresh work over the restored link succeeds cleanly.
        const freshStatus = await dispatch.runInvoke('peer-a', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'status' }],
        });
        expect(freshStatus).toMatchObject({ ok: true, result: { ok: true, op: 'status' } });
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * In-memory observation/bump eviction regression (tier: unit).
   * Verifies that filling and evicting remoteControlAccessCore's in-memory per-device table
   * while a virtual-display request is queued NEVER causes a revoked-then-restored device's
   * generation to compare equal on dequeue — for both persisted cross-instance revocations
   * and pure in-memory revocations.
   */
  it('fences queued virtual-display requests even after in-memory device generation table eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-mem-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        deviceGenerationLimit: 2,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      const createHold = h.holdNextCreate();
      const createPromise = h.service.create({ width: 1280, height: 800 });
      await createHold.entered;

      // peer-a enqueues work under generation 0.
      const staleQueuedPromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 4001,
      });

      // Flood both idle reads and explicit local bumps well past deviceGenerationLimit (2).
      for (let i = 0; i < 6; i++) {
        accessHolder.deviceAccessGeneration(`idle-${i}`);
      }
      accessHolder.bumpDeviceAccessGeneration('other-1');
      accessHolder.bumpDeviceAccessGeneration('other-2');
      accessHolder.bumpDeviceAccessGeneration('other-3');

      // Passive instance revokes and immediately restores peer-a on shared disk (persisted version 1).
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-a'),
      );

      createHold.release();
      const [, staleResult] = await Promise.all([createPromise, staleQueuedPromise]);
      expect(staleResult).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(h.routeWindowSpy).not.toHaveBeenCalled();

      // Fresh request after restore succeeds cleanly.
      const freshResult = await handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 4002,
      });
      expect(freshResult).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });

      // Also verify pure in-memory revocation followed by in-memory eviction of peer-a's entry.
      const memSettings = {
        agentNetEnabled: true,
        agentNetOnlyEncrypted: false,
        remoteDesktopEnabled: false,
        remoteControlEnabled: true,
        keepAwake: false,
        revokedControllers: [] as string[],
        disabledControlDeviceIds: [] as string[],
        lastKnownDeviceNames: {} as Record<string, string>,
      };
      const accessMem = createRemoteControlAccess({
        readDeviceLinkSettings: () => memSettings,
        deviceGenerationLimit: 2,
      });
      const hMem = createHarness();
      const handleRemoteMem = createAiVirtualDisplayRemoteHandler({
        service: hMem.service,
        readDeviceLinkSettings: () => memSettings,
        remoteControlAccessGeneration: accessMem.remoteControlAccessGeneration,
        deviceAccessGeneration: accessMem.deviceAccessGeneration,
        isControllerAccessAllowed: accessMem.isControllerAccessAllowed,
        noteControllerAccessDenied: accessMem.noteControllerAccessDenied,
      });

      const createHoldMem = hMem.holdNextCreate();
      const createPromiseMem = hMem.service.create({ width: 1280, height: 800 });
      await createHoldMem.entered;

      const staleMemPromise = handleRemoteMem('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 4003,
      });

      // Bump peer-a locally, then evict peer-a's in-memory entry by bumping 2 other devices.
      accessMem.bumpDeviceAccessGeneration('peer-a');
      accessMem.bumpDeviceAccessGeneration('evict-1');
      accessMem.bumpDeviceAccessGeneration('evict-2');

      createHoldMem.release();
      const [, staleMemResult] = await Promise.all([createPromiseMem, staleMemPromise]);
      expect(staleMemResult).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(hMem.routeWindowSpy).not.toHaveBeenCalled();

      const freshMemResult = await handleRemoteMem('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 4004,
      });
      expect(freshMemResult).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Real reliable-transport pending-frame retirement regression (tier: unit).
   * Uses two real DeviceLinkClient instances over an in-memory WebSocket relay
   * wired to real createInboundDispatch: drops a pre-revocation invoke-result on
   * the wire so it remains unacknowledged in the host's reliable pending queue,
   * then performs a cross-instance revoke->restore and reconnects via openLink.
   * Verifies the pre-revocation reply is NEVER replayed over the restored link
   * while a fresh request succeeds end-to-end.
   */
  it('retires unacknowledged inbound reliable-transport pending replies on reconnect after cross-instance revoke->restore', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-reliable-retire-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      class InMemoryRelay {
        readonly sockets = new Map<string, InMemorySocket>();
        readonly deliveredToCtrl: Envelope[] = [];
        dropHostInvokeResults = false;
        connect(id: string): InMemorySocket {
          const sock = new InMemorySocket(this, id);
          this.sockets.set(id, sock);
          setImmediate(() => {
            if (this.sockets.get(id) === sock) sock.emit('open');
          });
          return sock;
        }
        route(sender: string, envelope: Envelope): void {
          if (envelope.kind === 'hello') {
            setImmediate(() =>
              this.sockets.get(sender)?.push({
                v: PROTOCOL_VERSION,
                kind: 'hello-ack',
                payload: {
                  serverProtocolVersion: PROTOCOL_VERSION,
                  deviceId: sender,
                  userId: 'same-owner',
                },
              }),
            );
            return;
          }
          if (!envelope.dst) return;
          if (
            this.dropHostInvokeResults &&
            sender === 'host' &&
            envelope.dst === 'ctrl' &&
            envelope.kind === 'invoke-result'
          ) {
            return;
          }
          const dest = this.sockets.get(envelope.dst);
          if (!dest) return;
          const delivered: Envelope = { ...envelope, src: sender };
          if (envelope.dst === 'ctrl') this.deliveredToCtrl.push(delivered);
          setImmediate(() => {
            if (this.sockets.get(envelope.dst!) === dest) dest.push(delivered);
          });
        }
      }

      class InMemorySocket implements WsLike {
        readonly bufferedAmount = 0;
        private readonly handlers = new Map<string, Array<(...args: never[]) => void>>();
        constructor(
          private readonly relay: InMemoryRelay,
          private readonly id: string,
        ) {}
        send(data: string): void {
          this.relay.route(this.id, JSON.parse(data) as Envelope);
        }
        on(event: string, cb: (...args: never[]) => void): void {
          this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
        }
        emit(event: string, ...args: unknown[]): void {
          for (const cb of this.handlers.get(event) ?? []) cb(...(args as never[]));
        }
        push(env: Envelope): void {
          this.emit('message', { toString: () => JSON.stringify(env) });
        }
        close(): void {
          if (this.relay.sockets.get(this.id) === this) this.relay.sockets.delete(this.id);
          this.emit('close', 1006, 'disconnect');
        }
      }

      const relay = new InMemoryRelay();
      const quietLogger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const hostRawClient = new RoutedDeviceLinkClient({
        getWsUrl: () => 'ws://memory.invalid/device-link',
        getToken: async () => 't',
        getHello: () => ({
          deviceName: 'host',
          platform: 'linux',
          appVersion: '1.0.0',
          remoteControlEnabled: true,
          busy: false,
        }),
        createWebSocket: () => relay.connect('host'),
        logger: quietLogger,
        timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
      });
      const hostSessionLinks = new AgentNetSessionLinks({
        session: () => null,
        connectionEpoch: () => hostRawClient.getConnectionEpoch(),
        selfDeviceId: () => 'host',
        log: quietLogger,
      });
      const hostClient = routeSessionPeers(hostRawClient, hostSessionLinks, quietLogger);
      const ctrlClient = new DeviceLinkClient({
        getWsUrl: () => 'ws://memory.invalid/device-link',
        getToken: async () => 't',
        getHello: () => ({
          deviceName: 'ctrl',
          platform: 'darwin',
          appVersion: '1.0.0',
          remoteControlEnabled: true,
          busy: false,
        }),
        createWebSocket: () => relay.connect('ctrl'),
        logger: quietLogger,
        timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
      });

      const dispatch = createInboundDispatch({
        app: { getVersion: () => '1.0.0' },
        executeTaskTags: vi.fn(async () => ({ ok: true, tags: [] })) as never,
        TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
        requestAiVirtualDisplay: handleRemoteHolder,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        noteControllerAccessAllowed: accessHolder.noteControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
        syncRemoteControlAccessGeneration: accessHolder.syncRemoteControlAccessGeneration,
        dispatchLocalInvoke: vi.fn(async () => undefined),
        assertRemoteBotInvocationAllowed: vi.fn(),
        projectRemoteSessionResult: async (_ch, value) => value,
        projectRemoteBotPush: async (_ch, p) => p,
        hasRemoteBotSessionLookup: () => false,
        setRemoteBotSessionLookup: vi.fn(),
        captureSharedTaskPeer: () => null,
        captureSharedTaskPush: () => () => true,
        assertSharedTaskInvoke: () => {
          throw new Error('denied');
        },
        sharedTaskMetadataTopic: () => null,
        sharedTaskAccessFailure: () => ({
          ok: false,
          error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' },
        }),
        MAX_SHARED_TASK_TOPICS: 4,
        refreshSharedTaskPeer: vi.fn(async () => undefined),
        releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
        admitSharedTaskFsWatchTopics: vi.fn(async () => ({
          topics: [],
          verified: new Set<string>(),
          isFresh: () => true,
        })),
        setBroadcastTapListener: vi.fn(),
        broadcastTap: {
          register: vi.fn(),
          unregister: vi.fn(),
          tapBroadcast: vi.fn(),
          emit: vi.fn(),
          setListener: vi.fn(),
          isInstalled: () => false,
          installBroadcastTap: vi.fn(),
        } as never,
        RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
        sanitizeBotAuthorizationMetaForRemote: (v) => v,
        projectInteractionDismissedForRemote: (v) => v,
        projectInteractionRequestForRemote: (v) => v,
        remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'denied' }),
      });

      const linkOpenPayload = {
        controllerName: 'ctrl',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '1.0.0',
      };
      const unwire = dispatch.wireInboundDispatch(hostClient);
      hostClient.start();
      ctrlClient.start();
      try {
        await vi.waitFor(() => {
          expect(hostClient.getStatus()).toBe('online');
          expect(ctrlClient.getStatus()).toBe('online');
        });
        await ctrlClient.openLink('host', linkOpenPayload);

        // Drop host->ctrl invoke-result on the wire so the reply stays unacknowledged in
        // hostRawClient's real reliable-transport pending queue behind routeSessionPeers.
        relay.dropHostInvokeResults = true;
        const preRevokeInvoke = ctrlClient.invoke(
          'host',
          { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
          150,
        );
        await expect(preRevokeInvoke).rejects.toThrow();
        expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

        // Ordinary disconnect on controller + host offline notice.
        dispatch.handleControllerOffline('ctrl');
        relay.sockets.get('ctrl')?.close();

        // External instance revokes and immediately restores 'ctrl'.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'ctrl']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'ctrl'),
        );

        // Reconnect ctrl with delivery restored and re-open link through routeSessionPeers.
        relay.deliveredToCtrl.length = 0;
        relay.dropHostInvokeResults = false;
        await vi.waitFor(() => expect(ctrlClient.getStatus()).toBe('online'));
        await ctrlClient.openLink('host', linkOpenPayload);
        expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBe(0);

        // Allow any reliable recovery replay pass to flush: must contain ZERO pre-revocation invoke-result frames.
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        const replayedInvokeResults = relay.deliveredToCtrl.filter(
          (env) => env.kind === 'invoke-result',
        );
        expect(replayedInvokeResults).toEqual([]);

        // Fresh request over the restored real reliable link succeeds cleanly.
        const freshReply = await ctrlClient.invoke('host', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'status' }],
        });
        expect(freshReply).toMatchObject({ ok: true, result: { ok: true, op: 'status' } });
      } finally {
        unwire();
        hostClient.stop();
        ctrlClient.stop();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Background outbox retry fencing regression (tier: unit).
   * Covers both the direct retry branch and the async Bot-authorization retry branch
   * when an external revoke->restore happens before the queued reply is retried.
   */
  it('drops stale outbox entries on both direct and async-Bot background retry after external revoke->restore', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-outbox-retry-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      // 1) Direct retry branch.
      {
        const { client, dispatch, unwire } = createHolderDispatchAndPoller(
          storeHolder,
          accessHolder,
          handleRemoteHolder,
        );
        try {
          client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-direct-1', payload: {} });
          client.sendInvokeResult.mockImplementationOnce(() => {
            throw new Error('BACKPRESSURE');
          });
          client.emitFrame({
            v: 1,
            kind: 'invoke',
            src: 'peer-a',
            id: 'req-direct-stale',
            payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
          });
          await vi.waitFor(() => {
            expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
          });

          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((id) => id !== 'peer-a'),
          );

          client.sendInvokeResult.mockClear();
          dispatch.__testing.flushRemoteInvokeResultOutbox();
          expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(0);
          expect(client.sendInvokeResult).not.toHaveBeenCalled();
        } finally {
          unwire();
        }
      }

      // 2) Async Bot-authorization retry branch.
      {
        let releaseBotAuth!: () => void;
        let markBotAuthEntered!: () => void;
        const botAuthEntered = new Promise<void>((resolve) => {
          markBotAuthEntered = resolve;
        });
        const botAuthGate = new Promise<void>((resolve) => {
          releaseBotAuth = resolve;
        });
        let blockNextBotAuth = false;

        const fake = createFakePeerLinksClient();
        const dispatch = createInboundDispatch({
          app: { getVersion: () => '1.0.0' },
          executeTaskTags: vi.fn(async () => ({ ok: true, tags: [] })) as never,
          TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
          requestAiVirtualDisplay: handleRemoteHolder,
          readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
          noteControllerAccessAllowed: accessHolder.noteControllerAccessAllowed,
          noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
          syncRemoteControlAccessGeneration: accessHolder.syncRemoteControlAccessGeneration,
          dispatchLocalInvoke: vi.fn(async () => undefined),
          assertRemoteBotInvocationAllowed: vi.fn(async () => {
            if (blockNextBotAuth) {
              blockNextBotAuth = false;
              markBotAuthEntered();
              await botAuthGate;
            }
          }),
          projectRemoteSessionResult: async (_ch, value) => value,
          projectRemoteBotPush: async (_ch, p) => p,
          hasRemoteBotSessionLookup: () => true,
          setRemoteBotSessionLookup: vi.fn(),
          captureSharedTaskPeer: () => null,
          captureSharedTaskPush: () => () => true,
          assertSharedTaskInvoke: () => {
            throw new Error('denied');
          },
          sharedTaskMetadataTopic: () => null,
          sharedTaskAccessFailure: () => ({
            ok: false,
            error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' },
          }),
          MAX_SHARED_TASK_TOPICS: 4,
          refreshSharedTaskPeer: vi.fn(async () => undefined),
          releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
          admitSharedTaskFsWatchTopics: vi.fn(async () => ({
            topics: [],
            verified: new Set<string>(),
            isFresh: () => true,
          })),
          setBroadcastTapListener: vi.fn(),
          broadcastTap: {
            register: vi.fn(),
            unregister: vi.fn(),
            tapBroadcast: vi.fn(),
            emit: vi.fn(),
            setListener: vi.fn(),
            isInstalled: () => false,
            installBroadcastTap: vi.fn(),
            captureDataOwnerBroadcastScope: () => 'owner-1',
            isDataOwnerBroadcastScopeCurrent: () => true,
          } as never,
          RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
          sanitizeBotAuthorizationMetaForRemote: (v) => v,
          projectInteractionDismissedForRemote: (v) => v,
          projectInteractionRequestForRemote: (v) => v,
          remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'denied' }),
        });
        const unwire = dispatch.wireInboundDispatch(fake.client as never);
        try {
          fake.client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-bot-1', payload: {} });
          fake.client.sendInvokeResult.mockImplementationOnce(() => {
            throw new Error('BACKPRESSURE');
          });
          fake.client.emitFrame({
            v: 1,
            kind: 'invoke',
            src: 'peer-a',
            id: 'req-bot-stale',
            payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
          });
          await vi.waitFor(() => {
            expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
          });

          fake.client.sendInvokeResult.mockClear();
          blockNextBotAuth = true;
          dispatch.__testing.flushRemoteInvokeResultOutbox();
          await botAuthEntered;

          // While authorizeRemoteBotResult is awaiting, external instance revokes & restores peer-a.
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((id) => id !== 'peer-a'),
          );

          releaseBotAuth();
          await vi.waitFor(() => {
            expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(0);
          });
          expect(fake.client.sendInvokeResult).not.toHaveBeenCalled();
        } finally {
          unwire();
        }
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Restore -> reconnect -> ordinary disconnect -> delayed poll -> reconnect regression (tier: unit).
   * Verifies that a delayed owner poll does NOT purge post-restore retained backlog (outbox results,
   * offline pushes, remembered subscriptions) when the controller disconnected normally after
   * re-admitting under the restored version.
   */
  it('preserves post-restore offline backlog across delayed owner poll in restore->reconnect->disconnect->poll->reconnect flow', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-post-restore-offline-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });
      const { client, dispatch, poller, closeLink, sendLinkAccept, unwire } =
        createHolderDispatchAndPoller(storeHolder, accessHolder, handleRemoteHolder);

      try {
        poller.refreshBaseline();
        // External revoke + restore advances peer-a to version 1 before any poll runs.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a'),
        );

        // 1. Reconnect under restored version 1 and accumulate a post-restore outbox reply.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-restored-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-a', 'open-restored-1', expect.any(Object));
        client.sendInvokeResult.mockImplementationOnce(() => {
          throw new Error('BACKPRESSURE');
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-a',
          id: 'req-post-restore',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => {
          expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
        });

        // 2. Ordinary disconnect BEFORE the first owner poll runs, plus a post-restore offline push.
        dispatch.handleControllerOffline('peer-a');
        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 'sess-post-restore',
          event: { type: 'text', text: 'post-restore-event' },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

        // 3. Delayed owner poll runs: peer-a's retained version is ALREADY 1, so poll MUST NOT purge!
        poller.poll();
        expect(closeLink).not.toHaveBeenCalledWith('peer-a', expect.anything(), expect.anything());
        expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

        // 4. Second reconnect delivers BOTH the post-restore invoke result AND the post-restore push.
        client.sendInvokeResult.mockClear();
        client.sendPush.mockClear();
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-restored-2', payload: {} });
        expect(client.sendInvokeResult).toHaveBeenCalledWith(
          'peer-a',
          'req-post-restore',
          expect.objectContaining({ ok: true }),
        );
        expect(client.sendPush).toHaveBeenCalledWith(
          'peer-a',
          'maker:event',
          expect.objectContaining({ sessionId: 'sess-post-restore' }),
        );
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Reliable-transport retirement when invoke or subscribe observes restore BEFORE link-open
   * through production routeSessionPeers + RoutedDeviceLinkClient wiring (tier: unit).
   * - 生产入口与可观察结果：经真实 routeSessionPeers(RoutedDeviceLinkClient, AgentNetSessionLinks) +
   *   wireInboundDispatch，先由 invoke 或 subscribe 观测到跨进程撤销→恢复时，当场清退底层未确认可靠帧，
   *   不提前写新版本漏清可靠层；随后 link-open 零重放旧结果且新请求正常完成。
   * - Bug／规则依据：PR #15378 review 6188138806 #1/#2。
   * - 现有覆盖缺口：此前仅覆盖 link-open 首个到达恢复，未覆盖 invoke/subscribe 先于 link-open 观测到恢复。
   * - 最小失败输入：丢弃撤权前 invoke-result 使 hostRawClient 可靠发送队列深度 > 0，普通断线并跨进程撤销→恢复，
   *   在 link-open 前先发一条 restored invoke 或 subscribe，再重开 link-open。
   */
  it.each(['invoke', 'subscribe'] as const)(
    'retires stale reliable pending frames through routeSessionPeers when %s observes restore before link-open',
    async (firstArrival) => {
      const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), `ai-vd-first-${firstArrival}-`));
      try {
        const storeHolder = createDeviceLinkSettingsStore({
          getUserDataDir: () => sharedDir,
          withAvailabilityPolicyMutation: (_providerId, work) => work(),
        });
        const storeExternal = createDeviceLinkSettingsStore({
          getUserDataDir: () => sharedDir,
          withAvailabilityPolicyMutation: (_providerId, work) => work(),
        });
        await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

        const accessHolder = createRemoteControlAccess({
          readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        });
        const h = createHarness();
        const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
          service: h.service,
          readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
          remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
          deviceAccessGeneration: accessHolder.deviceAccessGeneration,
          isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
          noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
        });

        class InMemoryRelay {
          readonly sockets = new Map<string, RelaySocket>();
          dropHostInvokeResults = false;
          readonly deliveredToCtrl: Envelope[] = [];
          readonly droppedHostInvokeResultIds: string[] = [];

          connect(id: string): WsLike {
            const socket = new RelaySocket(this, id);
            this.sockets.set(id, socket);
            setImmediate(() => {
              if (this.sockets.get(id) === socket && socket.readyState === 1) socket.emit('open');
            });
            return socket;
          }

          deliver(from: string, raw: string): void {
            const msg = JSON.parse(raw) as Envelope & { kind: string; dst?: string };
            if (msg.kind === 'hello') {
              const ack = JSON.stringify({
                v: PROTOCOL_VERSION,
                kind: 'hello-ack',
                payload: {
                  serverProtocolVersion: PROTOCOL_VERSION,
                  deviceId: from,
                  userId: 'same-owner',
                },
              });
              this.sockets.get(from)?.emit('message', { toString: () => ack });
              return;
            }
            if (msg.kind === 'ping') {
              const pong = JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' });
              this.sockets.get(from)?.emit('message', { toString: () => pong });
              return;
            }
            if (!msg.dst) return;
            const forwarded: Envelope = { ...msg, src: from };
            if (from === 'host' && msg.dst === 'ctrl') {
              if (this.dropHostInvokeResults && forwarded.kind === 'invoke-result') {
                if (forwarded.id) this.droppedHostInvokeResultIds.push(forwarded.id);
                return;
              }
              this.deliveredToCtrl.push(forwarded);
            }
            const target = this.sockets.get(msg.dst);
            if (target && target.readyState === 1) {
              const encoded = JSON.stringify(forwarded);
              setImmediate(() => {
                if (this.sockets.get(msg.dst!) === target && target.readyState === 1) {
                  target.emit('message', { toString: () => encoded });
                }
              });
            }
          }
        }

        class RelaySocket extends EventEmitter implements WsLike {
          readonly bufferedAmount = 0;
          readyState = 1;
          constructor(
            private readonly relay: InMemoryRelay,
            private readonly id: string,
          ) {
            super();
          }
          send(data: string): void {
            if (this.readyState !== 1) throw new Error('socket closed');
            this.relay.deliver(this.id, data);
          }
          close(): void {
            if (this.readyState === 3) return;
            this.readyState = 3;
            if (this.relay.sockets.get(this.id) === this) this.relay.sockets.delete(this.id);
            this.emit('close', 1006, 'disconnect');
          }
        }

        const relay = new InMemoryRelay();
        const quietLogger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const hostRawClient = new RoutedDeviceLinkClient({
          getWsUrl: () => 'ws://memory.invalid/device-link',
          getToken: async () => 't',
          getHello: () => ({
            deviceName: 'host',
            platform: 'linux',
            appVersion: '1.0.0',
            remoteControlEnabled: true,
            busy: false,
          }),
          createWebSocket: () => relay.connect('host'),
          logger: quietLogger,
          timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
        });
        const hostSessionLinks = new AgentNetSessionLinks({
          session: () => null,
          connectionEpoch: () => hostRawClient.getConnectionEpoch(),
          selfDeviceId: () => 'host',
          log: quietLogger,
        });
        const hostClient = routeSessionPeers(hostRawClient, hostSessionLinks, quietLogger);
        const ctrlClient = new DeviceLinkClient({
          getWsUrl: () => 'ws://memory.invalid/device-link',
          getToken: async () => 't',
          getHello: () => ({
            deviceName: 'ctrl',
            platform: 'darwin',
            appVersion: '1.0.0',
            remoteControlEnabled: true,
            busy: false,
          }),
          createWebSocket: () => relay.connect('ctrl'),
          logger: quietLogger,
          timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
        });

        const dispatch = createInboundDispatch({
          app: { getVersion: () => '1.0.0' },
          executeTaskTags: vi.fn(async () => ({ ok: true, tags: [] })) as never,
          TASK_TAG_CHANNEL: 'local-db:task-tags:execute',
          requestAiVirtualDisplay: handleRemoteHolder,
          readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
          noteControllerAccessAllowed: accessHolder.noteControllerAccessAllowed,
          noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
          syncRemoteControlAccessGeneration: accessHolder.syncRemoteControlAccessGeneration,
          dispatchLocalInvoke: vi.fn(async () => undefined),
          assertRemoteBotInvocationAllowed: vi.fn(),
          projectRemoteSessionResult: async (_ch, value) => value,
          projectRemoteBotPush: async (_ch, p) => p,
          hasRemoteBotSessionLookup: () => false,
          setRemoteBotSessionLookup: vi.fn(),
          captureSharedTaskPeer: () => null,
          captureSharedTaskPush: () => () => true,
          assertSharedTaskInvoke: () => {
            throw new Error('denied');
          },
          sharedTaskMetadataTopic: () => null,
          sharedTaskAccessFailure: () => ({
            ok: false,
            error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' },
          }),
          MAX_SHARED_TASK_TOPICS: 4,
          refreshSharedTaskPeer: vi.fn(async () => undefined),
          releaseSharedTaskWatchesOnWorkdirChange: vi.fn(),
          admitSharedTaskFsWatchTopics: vi.fn(async () => ({
            topics: [],
            verified: new Set<string>(),
            isFresh: () => true,
          })),
          setBroadcastTapListener: vi.fn(),
          broadcastTap: {
            register: vi.fn(),
            unregister: vi.fn(),
            tapBroadcast: vi.fn(),
            emit: vi.fn(),
            setListener: vi.fn(),
            isInstalled: () => false,
            installBroadcastTap: vi.fn(),
          } as never,
          RECOVERY_CHECKPOINT_MARKER: '\n\n[CINDY_RECOVERY_CHECKPOINT v1]',
          sanitizeBotAuthorizationMetaForRemote: (v) => v,
          projectInteractionDismissedForRemote: (v) => v,
          projectInteractionRequestForRemote: (v) => v,
          remoteWorkingDirRejectionToIpcError: () => ({ code: 'PERMISSION_DENIED', message: 'denied' }),
        });

        const linkOpenPayload = {
          controllerName: 'ctrl',
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '1.0.0',
        };
        const retireSpy = vi.spyOn(hostRawClient, 'retireInboundPendingFrames');
        const unwire = dispatch.wireInboundDispatch(hostClient);
        hostClient.start();
        ctrlClient.start();
        try {
          await vi.waitFor(() => {
            expect(hostClient.getStatus()).toBe('online');
            expect(ctrlClient.getStatus()).toBe('online');
          });
          await ctrlClient.openLink('host', linkOpenPayload);

          // Drop the pre-revocation invoke-result so it remains pending in hostRawClient.
          relay.dropHostInvokeResults = true;
          await expect(
            ctrlClient.invoke('host', { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] }, 150),
          ).rejects.toThrow();
          expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);
          expect(relay.droppedHostInvokeResultIds.length).toBeGreaterThan(0);
          const preRevokeRequestId = relay.droppedHostInvokeResultIds[0]!;

          // Ordinary disconnect + external revoke->restore.
          dispatch.handleControllerOffline('ctrl');
          relay.sockets.get('ctrl')?.close();
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'ctrl']);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((id) => id !== 'ctrl'),
          );

          // Reconnect transport, then deliver a restored invoke OR subscribe BEFORE link-open.
          relay.deliveredToCtrl.length = 0;
          retireSpy.mockClear();
          relay.dropHostInvokeResults = false;
          await vi.waitFor(() => expect(ctrlClient.getStatus()).toBe('online'));

          const firstFrameId = `restored-first-${firstArrival}`;
          const firstPayload =
            firstArrival === 'invoke'
              ? { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] }
              : { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions'], controllerName: 'ctrl' }] };
          relay.deliver(
            'ctrl',
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'invoke',
              dst: 'host',
              id: firstFrameId,
              payload: firstPayload,
            }),
          );

          // First restored admission MUST both retire the old reliable pending frame through
          // routeSessionPeers AND reply ok:true to the new request before any link-open arrives.
          await vi.waitFor(() => {
            expect(retireSpy).toHaveBeenCalledWith('ctrl');
            expect(retireSpy.mock.results[0]?.value).toBeGreaterThanOrEqual(1);
            expect(
              relay.deliveredToCtrl.some((env) => {
                if (env.kind !== 'invoke-result' || env.id !== firstFrameId) return false;
                const wirePayload = env.payload as { ok?: boolean; data?: string } | undefined;
                if (wirePayload?.ok === true) return true;
                if (typeof wirePayload?.data === 'string') {
                  try {
                    return (JSON.parse(wirePayload.data) as { ok?: boolean }).ok === true;
                  } catch {
                    return false;
                  }
                }
                return false;
              }),
            ).toBe(true);
          });

          // Subsequent link-open must replay ZERO frames for preRevokeRequestId across the entire
          // recovery log (preserve relay.deliveredToCtrl across firstArrival AND link-open).
          await ctrlClient.openLink('host', linkOpenPayload);
          await new Promise<void>((resolve) => setImmediate(resolve));
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(
            relay.deliveredToCtrl.filter(
              (env) => env.kind === 'invoke-result' && env.id === preRevokeRequestId,
            ),
          ).toEqual([]);

          const freshReply = await ctrlClient.invoke('host', {
            channel: AI_VIRTUAL_DISPLAY_CHANNEL,
            args: [{ op: 'status' }],
          });
          expect(freshReply).toMatchObject({ ok: true, result: { ok: true, op: 'status' } });
          expect(
            relay.deliveredToCtrl.filter(
              (env) => env.kind === 'invoke-result' && env.id === preRevokeRequestId,
            ),
          ).toEqual([]);
        } finally {
          unwire();
          hostClient.stop();
          ctrlClient.stop();
        }
      } finally {
        await fs.rm(sharedDir, { recursive: true, force: true });
      }
    },
  );

  /**
   * Async Bot-authorization cached-reply re-check regression (tier: unit).
   * - 生产入口与可观察结果：经真实 wireInboundDispatch 命中去重缓存进入 sendAuthorizedInvokeResultSafe
   *   异步 Bot 鉴权，鉴权挂起期间跨进程撤销→恢复，鉴权返回后准入清理旧离线保留状态、推进 epoch 并返回 null，
   *   调用方必须复验 epoch 并丢弃旧缓存回复，不得发出任何旧结果。
   * - Bug／规则依据：PR #15378 review 6188138806 #2。
   * - 现有覆盖缺口：此前仅覆盖 outbox 后台重试异步 Bot 鉴权，未覆盖去重缓存回复的 sendAuthorizedInvokeResultSafe。
   * - 最小失败输入：完成一次 invoke 写入去重缓存后普通断线，重放同 requestId 在 Bot 鉴权 await 期间外部撤销→恢复，放行鉴权。
   */
  it('drops cached reply in sendAuthorizedInvokeResultSafe when post-auth admission retires stale retained state and returns null', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-cached-bot-auth-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      let gateAuth = false;
      let releaseAuth!: () => void;
      let authEntered!: () => void;
      const authEnteredPromise = new Promise<void>((resolve) => {
        authEntered = resolve;
      });
      const { client, dispatch, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        handleRemoteHolder,
        {
          hasRemoteBotSessionLookup: () => true,
          assertRemoteBotInvocationAllowed: async () => {
            if (!gateAuth) return;
            authEntered();
            await new Promise<void>((resolve) => {
              releaseAuth = resolve;
            });
          },
        },
      );

      try {
        // 1. Complete a pre-revocation invoke so its ok:true reply is stored in completedRemoteInvokeResults.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-cache', id: 'open-1', payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-cache',
          id: 'req-cached',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));

        // 2. Ordinary disconnect so only retained offline state + dedup cache remain (no active link).
        dispatch.handleControllerOffline('peer-cache');
        const epochBefore = dispatch.remoteInvokeEpoch('peer-cache');
        client.sendInvokeResult.mockClear();

        // 3. Replay req-cached -> hits completedRemoteInvokeResults -> suspends in sendAuthorizedInvokeResultSafe.
        gateAuth = true;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-cache',
          id: 'req-cached',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await authEnteredPromise;

        // 4. External revoke->restore while Bot auth is awaiting; release auth so admission sees stale retained state
        //    (clears cache, advances remoteInvokeLinkEpoch, and returns null).
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-cache']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-cache'),
        );
        releaseAuth();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(dispatch.remoteInvokeEpoch('peer-cache')).not.toBe(epochBefore);
        expect(client.sendInvokeResult).not.toHaveBeenCalled();
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Async business-error fencing + cached error drop + explicit new-request denial regression (tier: unit).
   * - 生产入口与可观察结果：经真实 wireInboundDispatch，
   *   1) 慢请求返回业务错误（ok:false）期间若跨实例撤权或撤权→恢复，postAwaitInvokeResultStillAuthorized
   *      复查持久化授权版本与 epoch 并丢弃旧业务错误，不泄漏 handler 错误消息；
   *   2) 去重缓存中的旧失败回包（ok:false）在 sendAuthorizedInvokeResultSafe 异步鉴权微任务期间遇撤权→恢复，
   *      准入清理推进 epoch 且返回 null 时丢弃旧失败回包；
   *   3) 撤权/关闭后到达的新请求经直接准入通道立即收到明确 ACCESS_REVOKED / REMOTE_DISABLED。
   * - Bug／规则依据：PR #15378 review 6188474241。
   * - 现有覆盖缺口：此前仅覆盖 ok:true 回包，ok:false 业务错误在 postAwaitInvokeResultStillAuthorized
   *   与 sendAuthorizedInvokeResultSafe 中被跳过。
   * - 最小失败输入：挂起慢请求使其返回 ok:false 业务错误并跨实例撤权/恢复；缓存失败回包重放在微任务间隙跨实例撤权→恢复；
   *   再向已撤权/已关闭主机发新 invoke 验证仍返回 ACCESS_REVOKED / REMOTE_DISABLED。
   */
  it('drops pre-revocation async and cached ok:false business errors while returning explicit denials to new requests', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-async-error-fence-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });

      let slowHandlerGate: Promise<void> | null = null;
      let slowHandlerEntered: (() => void) | null = null;
      let failMessage: string | null = null;
      const customRemoteHandler = async () => {
        if (slowHandlerGate) {
          slowHandlerEntered?.();
          await slowHandlerGate;
        }
        if (failMessage) throw new Error(failMessage);
        return { ok: true, op: 'status' };
      };

      const { client, dispatch, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        customRemoteHandler as never,
        {
          hasRemoteBotSessionLookup: () => true,
          assertRemoteBotInvocationAllowed: async () => undefined,
        },
      );

      try {
        // 1) Slow invoke returns a business error (ok:false) while external instance revokes & restores.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-err', id: 'open-err-1', payload: {} });
        let releaseSlow!: () => void;
        slowHandlerGate = new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        const slowEnteredPromise = new Promise<void>((resolve) => {
          slowHandlerEntered = resolve;
        });
        failMessage = 'secret-virtual-display-business-error';
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-err',
          id: 'req-slow-err-restore',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await slowEnteredPromise;

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-err']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-err'),
        );
        releaseSlow();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(client.sendInvokeResult).not.toHaveBeenCalled();

        // 2) Cached ok:false business error dropped in sendAuthorizedInvokeResultSafe when external
        //    revoke->restore lands before the async Bot-auth microtask finishes.
        slowHandlerGate = null;
        slowHandlerEntered = null;
        failMessage = 'secret-cached-business-error';
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-err', id: 'open-err-2', payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-err',
          id: 'req-cached-err',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
        expect(client.sendInvokeResult).toHaveBeenCalledWith(
          'peer-err',
          'req-cached-err',
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ message: expect.stringContaining('secret-cached-business-error') }),
          }),
        );

        // Ordinary disconnect -> only retained offline state + failed cached reply remain.
        dispatch.handleControllerOffline('peer-err');
        client.sendInvokeResult.mockClear();

        // Prepare the exact next persisted settings JSON (revoked->restored bumped controllerRevocationVersions)
        // in a separate temp store so we can swap it onto sharedDir synchronously during the microtask boundary.
        const settingsPath = path.join(sharedDir, 'device-link-settings.json');
        const currentJson = JSON.parse(fsSync.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const prevSeq = Number(currentJson.controllerRevocationSeq ?? 0);
        const nextSeq = prevSeq + 1;
        const nextVersions = {
          ...((currentJson.controllerRevocationVersions as Record<string, number> | undefined) ?? {}),
          'peer-err': nextSeq,
        };
        const bumpedSettingsJson = JSON.stringify({
          ...currentJson,
          revokedControllers: [],
          controllerRevocationSeq: nextSeq,
          controllerRevocationVersions: nextVersions,
        });

        const epochBeforeCached = dispatch.remoteInvokeEpoch('peer-err');
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-err',
          id: 'req-cached-err',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        // Synchronously persist the cross-instance revoke->restore before sendAuthorizedInvokeResultSafe's
        // await authorizeRemoteBotResult microtask resumes (also bump mtime so stat cache reloads immediately).
        fsSync.writeFileSync(settingsPath, bumpedSettingsJson, 'utf8');
        const future = new Date(Date.now() + 5_000);
        fsSync.utimesSync(settingsPath, future, future);

        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(dispatch.remoteInvokeEpoch('peer-err')).not.toBe(epochBeforeCached);
        expect(client.sendInvokeResult).not.toHaveBeenCalled();

        // 3) Slow invoke returning business error while peer stays revoked -> handler business error
        //    is replaced by sanitized ACCESS_REVOKED (never leaks 'secret-revoked-in-flight-error'),
        //    and a NEW request from the revoked peer STILL receives explicit ACCESS_REVOKED;
        //    then when globally disabled, a NEW request STILL receives explicit REMOTE_DISABLED.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-err', id: 'open-err-3', payload: {} });
        let releaseSlowRevoked!: () => void;
        slowHandlerGate = new Promise<void>((resolve) => {
          releaseSlowRevoked = resolve;
        });
        const slowRevokedEntered = new Promise<void>((resolve) => {
          slowHandlerEntered = resolve;
        });
        failMessage = 'secret-revoked-in-flight-error';
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-err',
          id: 'req-slow-err-revoked',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await slowRevokedEntered;

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-err']);
        releaseSlowRevoked();
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
        expect(client.sendInvokeResult).toHaveBeenCalledWith(
          'peer-err',
          'req-slow-err-revoked',
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: 'ACCESS_REVOKED' }),
          }),
        );
        expect(JSON.stringify(client.sendInvokeResult.mock.calls[0]?.[2])).not.toContain(
          'secret-revoked-in-flight-error',
        );

        // New request while revoked receives explicit ACCESS_REVOKED.
        client.sendInvokeResult.mockClear();
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-err',
          id: 'req-new-while-revoked',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
        expect(client.sendInvokeResult).toHaveBeenCalledWith(
          'peer-err',
          'req-new-while-revoked',
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: 'ACCESS_REVOKED' }),
          }),
        );

        // New request while globally disabled receives explicit REMOTE_DISABLED.
        client.sendInvokeResult.mockClear();
        await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-other',
          id: 'req-new-while-disabled',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));
        expect(client.sendInvokeResult).toHaveBeenCalledWith(
          'peer-other',
          'req-new-while-disabled',
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: 'REMOTE_DISABLED' }),
          }),
        );
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Agent-Net session-owned inbound closeLink routing regression (tier: unit).
   * - 生产入口与可观察结果：经真实 routeSessionPeers(RoutedDeviceLinkClient, AgentNetSessionLinks) +
   *   真实 SessionPeer 双端，先在 Device Link 留下未确认旧回包，再由 Agent-Net 会话接管入站；
   *   1) closeLink(peer, 'transport-timeout', 'inbound') 保留底层 Device Link 可恢复未确认帧；
   *   2) closeLink(peer, 'revoked', 'inbound') 清退底层 Device Link 未确认旧帧，队列深度归零。
   * - Bug／规则依据：PR #15378 review 6188474241。
   * - 现有覆盖缺口：此前路由回归仅走 session: () => null 的 Device Link 回退分支，未覆盖 Agent-Net 已接管入站时的关闭分支。
   * - 最小失败输入：Device Link 留 1 条未确认 invoke-result 后经 SessionPeer 接管入站，先后执行 transport-timeout 与 revoked 入站关链。
   */
  it('preserves underlying Device Link pending frames on session-owned transport-timeout closeLink and retires them on permanent inbound closeLink', async () => {
    class InMemoryRelay {
      readonly sockets = new Map<string, RelaySocket>();
      dropHostInvokeResults = false;

      connect(id: string): WsLike {
        const socket = new RelaySocket(this, id);
        this.sockets.set(id, socket);
        setImmediate(() => {
          if (this.sockets.get(id) === socket && socket.readyState === 1) socket.emit('open');
        });
        return socket;
      }

      deliver(from: string, raw: string): void {
        const msg = JSON.parse(raw) as Envelope & { kind: string; dst?: string };
        if (msg.kind === 'hello') {
          const ack = JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: from,
              userId: 'same-owner',
            },
          });
          this.sockets.get(from)?.emit('message', { toString: () => ack });
          return;
        }
        if (msg.kind === 'ping') {
          const pong = JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' });
          this.sockets.get(from)?.emit('message', { toString: () => pong });
          return;
        }
        if (!msg.dst) return;
        const forwarded: Envelope = { ...msg, src: from };
        if (from === 'host' && msg.dst === 'ctrl' && this.dropHostInvokeResults && forwarded.kind === 'invoke-result') {
          return;
        }
        const target = this.sockets.get(msg.dst);
        if (target && target.readyState === 1) {
          const encoded = JSON.stringify(forwarded);
          setImmediate(() => {
            if (this.sockets.get(msg.dst!) === target && target.readyState === 1) {
              target.emit('message', { toString: () => encoded });
            }
          });
        }
      }
    }

    class RelaySocket extends EventEmitter implements WsLike {
      readonly bufferedAmount = 0;
      readyState = 1;
      constructor(
        private readonly relay: InMemoryRelay,
        private readonly id: string,
      ) {
        super();
      }
      send(data: string): void {
        if (this.readyState !== 1) throw new Error('socket closed');
        this.relay.deliver(this.id, data);
      }
      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        if (this.relay.sockets.get(this.id) === this) this.relay.sockets.delete(this.id);
        this.emit('close', 1006, 'disconnect');
      }
    }

    const relay = new InMemoryRelay();
    const quietLogger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const hostRawClient = new RoutedDeviceLinkClient({
      getWsUrl: () => 'ws://memory.invalid/device-link',
      getToken: async () => 't',
      getHello: () => ({
        deviceName: 'host',
        platform: 'linux',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => relay.connect('host'),
      logger: quietLogger,
      timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
    });
    const ctrlDlClient = new DeviceLinkClient({
      getWsUrl: () => 'ws://memory.invalid/device-link',
      getToken: async () => 't',
      getHello: () => ({
        deviceName: 'ctrl',
        platform: 'darwin',
        appVersion: '1.0.0',
        remoteControlEnabled: true,
        busy: false,
      }),
      createWebSocket: () => relay.connect('ctrl'),
      logger: quietLogger,
      timing: { reconnectBaseMs: 5, reconnectMaxMs: 20, pingIntervalMs: 60_000, requestTimeoutMs: 2_000 },
    });

    let hostSession: SessionPeer | null = null;
    let ctrlSession: SessionPeer | null = null;
    const hostSessionLinks = new AgentNetSessionLinks({
      session: (id) => (id === 'ctrl' ? hostSession : null),
      connectionEpoch: () => hostRawClient.getConnectionEpoch(),
      selfDeviceId: () => 'host',
      log: quietLogger,
    });
    const ctrlSessionLinks = new AgentNetSessionLinks({
      session: (id) => (id === 'host' ? ctrlSession : null),
      connectionEpoch: () => ctrlDlClient.getConnectionEpoch(),
      selfDeviceId: () => 'ctrl',
      log: quietLogger,
    });
    let toHost: ((lane: SessionLane, data: Uint8Array) => void) | null = null;
    let toCtrl: ((lane: SessionLane, data: Uint8Array) => void) | null = null;
    hostSession = new SessionPeer({
      wire: {
        write: (lane, data) => {
          const copy = data.slice();
          queueMicrotask(() => toCtrl?.(lane, copy));
        },
        get bufferedAmount() {
          return 0;
        },
        onData: (cb) => {
          toHost = cb;
        },
      },
      laneFor: agentNetSessionLane,
      ...hostSessionLinks.handlers('ctrl'),
    });
    ctrlSession = new SessionPeer({
      wire: {
        write: (lane, data) => {
          const copy = data.slice();
          queueMicrotask(() => toHost?.(lane, copy));
        },
        get bufferedAmount() {
          return 0;
        },
        onData: (cb) => {
          toCtrl = cb;
        },
      },
      laneFor: agentNetSessionLane,
      ...ctrlSessionLinks.handlers('host'),
    });

    const hostClient = routeSessionPeers(hostRawClient, hostSessionLinks, quietLogger);
    const linkOpenPayload = {
      controllerName: 'ctrl',
      protocolVersion: PROTOCOL_VERSION,
      appVersion: '1.0.0',
    };
    const offFrame = hostClient.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        hostClient.sendLinkAccept(env.src, env.id, { appVersion: '1.0.0', allowlistHash: 'test' });
      } else if (env.kind === 'invoke' && env.src && env.id) {
        hostClient.sendInvokeResult(env.src, env.id, { ok: true, result: { ok: true, op: 'status' } });
      }
    });

    hostClient.start();
    ctrlDlClient.start();
    try {
      await vi.waitFor(() => {
        expect(hostClient.getStatus()).toBe('online');
        expect(ctrlDlClient.getStatus()).toBe('online');
      });

      // 1. Seed a real unacknowledged invoke-result in hostRawClient's Device Link reliable pending queue.
      await ctrlDlClient.openLink('host', linkOpenPayload);
      relay.dropHostInvokeResults = true;
      await expect(
        ctrlDlClient.invoke('host', { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] }, 150),
      ).rejects.toThrow();
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

      // 2. Agent-Net session takes over inbound ownership for 'ctrl'.
      await ctrlSessionLinks.openLink('host', linkOpenPayload);
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(true);

      // 3. Transient inbound close ('transport-timeout') MUST preserve recoverable Device Link pending frames.
      hostClient.closeLink('ctrl', 'transport-timeout', 'inbound');
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(false);
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

      // 4. Re-establish Agent-Net session inbound ownership, then perform permanent inbound close ('revoked'):
      //    MUST retire underlying Device Link pending frames even though Agent-Net session owned inbound.
      await ctrlSessionLinks.openLink('host', linkOpenPayload);
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(true);
      hostClient.closeLink('ctrl', 'revoked', 'inbound');
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(false);
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBe(0);
    } finally {
      offFrame();
      hostClient.stop();
      ctrlDlClient.stop();
      ctrlSessionLinks.stop();
    }
  });

  /**
   * In-flight own-version fencing across bounded controllerRetainedStateVersion eviction (tier: unit).
   * - 生产入口与可观察结果：无活动链路的普通控制端先发 invoke 进入在途执行，执行期间经真实 4096 次准入
   *   淘汰 controllerRetainedStateVersion 中该控制端记录，同时跨实例撤权→恢复；在途请求完成时按条目
   *   自身保存的准入版本直接复核并丢弃旧结果，随后新授权下的新请求仍可执行并返回 ok:true。
   * - Bug／规则依据：PR #15378 review 6188804640 #1。
   * - 现有覆盖缺口：此前仅测试保留状态版本仍在表内或已有缓存/离线队列时的撤权复核，未覆盖仅有在途请求且
   *   controllerRetainedStateVersion 被有界淘汰后的跨实例撤权→恢复。
   * - 最小失败输入：未 link-open 的控制端发慢 invoke -> 注入 4096 个不同控制端淘汰保留版本表 -> 外部撤权并恢复
   *   -> 放行慢请求验证零发送 -> 发新 invoke 验证成功。
   */
  it('fences an unlinked in-flight invoke with its own admitted revocation versions even after controllerRetainedStateVersion eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-inflight-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });

      let slowGate: Promise<void> | null = null;
      let slowEntered: (() => void) | null = null;
      const customRemoteHandler = async () => {
        if (slowGate) {
          slowEntered?.();
          await slowGate;
        }
        return { ok: true, op: 'status', secret: 'pre-eviction-result' };
      };

      const { client, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        customRemoteHandler as never,
      );

      try {
        // 1. Unlinked ordinary peer sends a slow invoke (no link-open, no subscriptions, no cached/outbox entries).
        let releaseSlow!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        const slowEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-unlinked',
          id: 'req-inflight-evicted',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await slowEnteredPromise;

        // 2. Evict 'peer-unlinked' from the bounded 4096-entry controllerRetainedStateVersion map via real admissions.
        for (let i = 0; i < 4096; i += 1) {
          client.emitFrame({
            v: 1,
            kind: 'invoke',
            src: `evict-peer-${i}`,
            id: `evict-sub-${i}`,
            payload: { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: [] }] },
          });
        }
        client.sendInvokeResult.mockClear();

        // 3. External instance revokes and restores 'peer-unlinked' while the slow invoke is still in flight.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-unlinked']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-unlinked'),
        );

        // 4. Release the slow invoke: MUST be dropped via its own captured admission versions.
        releaseSlow();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-unlinked'),
        ).toEqual([]);

        // 5. Fresh invoke under the restored authorization executes and succeeds normally.
        slowGate = null;
        slowEntered = null;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-unlinked',
          id: 'req-fresh-restored',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() =>
          expect(
            client.sendInvokeResult.mock.calls.some(
              ([dst, id, payload]) =>
                dst === 'peer-unlinked'
                && id === 'req-fresh-restored'
                && (payload as { ok?: boolean })?.ok === true,
            ),
          ).toBe(true),
        );
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Coalesced listing waiter denial vs restore-drop regression under desktop Bot session lookup (tier: unit).
   * - 生产入口与可观察结果：启用 hasRemoteBotSessionLookup() === true，经真实 wireInboundDispatch 发出同参
   *   maker:get-capabilities 主请求与独立 requestId 的合并等待者：
   *   1) 执行期间持续撤权时，主请求与合并等待者均收到明确 ACCESS_REVOKED（不被 sendAuthorizedInvokeResultSafe
   *      二次准入推进 epoch 吞掉，且不泄漏 handler 业务结果）；
   *   2) 执行期间跨实例撤权并恢复时，主请求与合并等待者的旧业务回包均被丢弃。
   * - Bug／规则依据：PR #15378 review 6188804640 #2。
   * - 现有覆盖缺口：此前合并等待者将 postAwaitInvokeResultStillAuthorized 生成的拒绝交给
   *   sendAuthorizedInvokeResultSafe，在启用 Bot 会话查找时二次准入推进 epoch 导致拒绝被吞。
   * - 最小失败输入：同控制端独立 requestId 发出两条 maker:get-capabilities 形成合并等待，分别测试持续撤权与撤权→恢复。
   */
  it('delivers explicit ACCESS_REVOKED to coalesced listing waiters on persistent revocation and drops them after revoke->restore under Bot lookup', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-coalesced-waiter-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      let resolveListing!: (value: unknown) => void;
      let listingEntered!: () => void;
      const armListingGate = () => {
        const entered = new Promise<void>((resolve) => {
          listingEntered = resolve;
        });
        const pending = new Promise<unknown>((resolve) => {
          resolveListing = resolve;
        });
        return { entered, pending };
      };
      let currentListingGate = armListingGate();

      const { client, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        handleRemoteHolder,
        {
          hasRemoteBotSessionLookup: () => true,
          assertRemoteBotInvocationAllowed: async () => undefined,
          dispatchLocalInvoke: async () => {
            listingEntered();
            return await currentListingGate.pending;
          },
        },
      );

      try {
        // 1) Persistent revocation: BOTH leader and coalesced waiter (independent request IDs) receive ACCESS_REVOKED.
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-coal', id: 'open-coal-1', payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-coal',
          id: 'list-leader-rev',
          payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
        });
        await currentListingGate.entered;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-coal',
          id: 'list-waiter-rev',
          payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
        });

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-coal']);
        resolveListing({ availableModels: [{ id: 'secret-model' }] });

        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-coal');
          expect(replies.length).toBe(2);
        });
        const revokedReplies = new Map(
          client.sendInvokeResult.mock.calls
            .filter(([dst]) => dst === 'peer-coal')
            .map(([, id, payload]) => [id, payload]),
        );
        expect(revokedReplies.get('list-leader-rev')).toMatchObject({
          ok: false,
          error: { code: 'ACCESS_REVOKED' },
        });
        expect(revokedReplies.get('list-waiter-rev')).toMatchObject({
          ok: false,
          error: { code: 'ACCESS_REVOKED' },
        });
        expect(JSON.stringify([...revokedReplies.values()])).not.toContain('secret-model');

        // 2) Revoke->restore mid-flight: BOTH leader and coalesced waiter drop pre-revocation business replies.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-coal'),
        );
        client.sendInvokeResult.mockClear();
        currentListingGate = armListingGate();

        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-coal', id: 'open-coal-2', payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-coal',
          id: 'list-leader-restore',
          payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
        });
        await currentListingGate.entered;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-coal',
          id: 'list-waiter-restore',
          payload: { channel: 'maker:get-capabilities', args: ['claude-code'] },
        });

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-coal']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-coal'),
        );
        resolveListing({ availableModels: [{ id: 'stale-pre-restore-model' }] });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-coal'),
        ).toEqual([]);
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Paired eviction-without-revocation vs eviction-with-revocation regression (tier: unit).
   * - 生产入口与可观察结果：经真实 wireInboundDispatch，同账号控制端曾被撤权并恢复（当前撤权版本 > 0），
   *   在无活动链路下开始慢 invoke：
   *   1) 执行期间仅淘汰 controllerRetainedStateVersion（未发生新撤权），完成时必须正常回包，且再次淘汰版本表后
   *      同请求 ID 重试仍命中去重缓存复用原结果（不重复执行 handler）；
   *   2) 对照：执行期间淘汰版本表且实际发生跨实例撤权→恢复，旧回包必须被丢弃。
   * - Bug／规则依据：PR #15378 review 6189125129。
   * - 现有覆盖缺口：此前仅测试淘汰版本表并伴随新撤权时丢弃回包，未测试当前撤权版本 > 0 时仅淘汰版本表不误杀有效调用与去重缓存。
   * - 最小失败输入：先撤权→恢复使 deviceVer = 1，无 link-open 发起慢调用 -> 4096 次准入淘汰版本表 -> 放行并同 ID 重试；
   *   再发起第二条慢调用 -> 4096 次准入淘汰版本表 + 外部撤权→恢复 -> 放行验证丢弃。
   */
  it('delivers valid in-flight reply and preserves dedup reuse across version-map eviction when authorization stays valid at version > 0, while dropping on actual revocation', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-valid-vs-revoked-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      // Advance 'peer-valid' to a non-zero persisted device revocation version (revoke -> restore).
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-valid']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-valid'),
      );

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });

      let executions = 0;
      let slowGate: Promise<void> | null = null;
      let slowEntered: (() => void) | null = null;
      const customRemoteHandler = async () => {
        executions += 1;
        const run = executions;
        if (slowGate) {
          slowEntered?.();
          await slowGate;
        }
        return { ok: true, op: 'status', run };
      };

      const { client, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        customRemoteHandler as never,
      );

      const evictRetainedVersionMap = (prefix: string) => {
        for (let i = 0; i < 4096; i += 1) {
          client.emitFrame({
            v: 1,
            kind: 'link-open',
            src: `${prefix}-${i}`,
            id: `${prefix}-open-${i}`,
            payload: { capabilities: ['background-link-v1'] },
          });
        }
      };

      try {
        // 1) Eviction ONLY (no new revocation while deviceVer === 1): reply MUST be delivered.
        let releaseValid!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseValid = resolve;
        });
        const validEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-valid',
          id: 'req-valid-across-evict',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await validEnteredPromise;

        evictRetainedVersionMap('evict-a');
        client.sendInvokeResult.mockClear();

        releaseValid();
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-valid');
          expect(replies.length).toBe(1);
        });
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-valid')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, op: 'status', run: 1 } });
        expect(executions).toBe(1);

        // 2) Evict version map AGAIN, then retry the same request ID: MUST reuse dedup cache without re-running handler!
        evictRetainedVersionMap('evict-b');
        client.sendInvokeResult.mockClear();
        slowGate = null;
        slowEntered = null;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-valid',
          id: 'req-valid-across-evict',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-valid');
          expect(replies.length).toBe(1);
        });
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-valid')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, op: 'status', run: 1 } });
        expect(executions).toBe(1);

        // 3) Contrast: eviction + ACTUAL cross-instance revoke->restore (deviceVer 1 -> 2) MUST drop the old reply.
        let releaseRevoked!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseRevoked = resolve;
        });
        const revokedEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-valid',
          id: 'req-revoked-across-evict',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await revokedEnteredPromise;

        evictRetainedVersionMap('evict-c');
        client.sendInvokeResult.mockClear();
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-valid']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-valid'),
        );

        releaseRevoked();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-valid'),
        ).toEqual([]);
        expect(executions).toBe(2);
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Coexisting remembered-topics + slow-invoke eviction regression (tier: unit).
   * - 生产入口与可观察结果：经真实 wireInboundDispatch，同账号控制端曾撤权并恢复（deviceVer = 1），
   *   建链订阅后普通断线留下 remembered topics 与离线推送积压，同时发起无活动链路慢 invoke：
   *   1) 仅淘汰 controllerRetainedStateVersion 时，保守清理无版本订阅/离线推送积压，但保留版本仍有效的
   *      在途请求、去重缓存及其 epoch，原请求正常回包且同请求 ID 重试复用缓存（不重复执行 handler）；
   *   2) 对照：淘汰版本表且实际发生跨实例撤权→恢复（deviceVer 1 -> 2）时，旧回包仍被丢弃。
   * - Bug／规则依据：PR #15378 review 6189394304。
   * - 现有覆盖缺口：此前淘汰测试未在同一控制端上同时留存 remembered topics 与慢调用，
   *   unversioned retained state 触发了整套 retireStaleControllerAuthorization 误杀有效回包。
   * - 最小失败输入：deviceVer = 1 下 link-open + subscribe + handleControllerOffline 留存 remembered topics，
   *   发慢调用 -> 4096 次 link-open 淘汰版本表 -> 放行验证回包与同 ID 重试复用；再测真实撤权→恢复验证丢弃。
   */
  it('preserves valid slow invoke and dedup reuse when version-map eviction purges coexisting remembered topics, while dropping after real revocation', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-with-subs-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      // Advance 'peer-sub-evict' to deviceVer = 1 (prior revoke -> restore).
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-sub-evict']);
      await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
        ids.filter((id) => id !== 'peer-sub-evict'),
      );

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });

      let executions = 0;
      let slowGate: Promise<void> | null = null;
      let slowEntered: (() => void) | null = null;
      const customRemoteHandler = async () => {
        executions += 1;
        const run = executions;
        if (slowGate) {
          slowEntered?.();
          await slowGate;
        }
        return { ok: true, op: 'status', run };
      };

      const { client, dispatch, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        customRemoteHandler as never,
      );

      const seedRememberedTopicsAndOfflinePush = () => {
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-sub-evict', id: `open-${Date.now()}`, payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-sub-evict',
          id: `sub-${Math.random()}`,
          payload: { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['sessions', 'session:s1'] }] },
        });
        dispatch.handleControllerOffline('peer-sub-evict');
        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 's1',
          event: { type: 'text', text: 'offline-push' },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-sub-evict').length).toBeGreaterThan(0);
      };

      const evictRetainedVersionMap = (prefix: string) => {
        for (let i = 0; i < 4096; i += 1) {
          client.emitFrame({
            v: 1,
            kind: 'link-open',
            src: `${prefix}-${i}`,
            id: `${prefix}-open-${i}`,
            payload: { capabilities: ['background-link-v1'] },
          });
        }
      };

      try {
        // 1) Coexisting remembered topics + offline push + slow invoke; evict version map ONLY (no new revocation).
        seedRememberedTopicsAndOfflinePush();
        const epochBeforeEvict = dispatch.remoteInvokeEpoch('peer-sub-evict');

        let releaseValid!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseValid = resolve;
        });
        const validEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-sub-evict',
          id: 'req-slow-with-subs',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await validEnteredPromise;

        evictRetainedVersionMap('evict-sub-a');
        client.sendInvokeResult.mockClear();

        releaseValid();
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-sub-evict');
          expect(replies.length).toBe(1);
        });
        // Unversioned offline push / remembered topics were conservatively purged, while the
        // valid slow invoke reply was delivered and remoteInvokeLinkEpoch was NOT bumped.
        expect(dispatch.__testing.queuedPushesFor('peer-sub-evict')).toEqual([]);
        expect(dispatch.remoteInvokeEpoch('peer-sub-evict')).toBe(epochBeforeEvict);
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-sub-evict')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, op: 'status', run: 1 } });
        expect(executions).toBe(1);

        // 2) Re-seed remembered topics + evict version map AGAIN, then retry the same request ID:
        //    MUST purge only unversioned state and reuse cached dedup reply without re-executing handler!
        seedRememberedTopicsAndOfflinePush();
        evictRetainedVersionMap('evict-sub-b');
        client.sendInvokeResult.mockClear();
        slowGate = null;
        slowEntered = null;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-sub-evict',
          id: 'req-slow-with-subs',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-sub-evict');
          expect(replies.length).toBe(1);
        });
        expect(dispatch.__testing.queuedPushesFor('peer-sub-evict')).toEqual([]);
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-sub-evict')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, op: 'status', run: 1 } });
        expect(executions).toBe(1);

        // 3) Contrast: remembered topics + slow invoke + version-map eviction + ACTUAL revocation->restore
        //    (deviceVer 1 -> 2) MUST drop the pre-revocation reply.
        seedRememberedTopicsAndOfflinePush();
        let releaseRevoked!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseRevoked = resolve;
        });
        const revokedEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-sub-evict',
          id: 'req-slow-subs-revoked',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await revokedEnteredPromise;

        evictRetainedVersionMap('evict-sub-c');
        client.sendInvokeResult.mockClear();
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-sub-evict']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-sub-evict'),
        );

        releaseRevoked();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-sub-evict'),
        ).toEqual([]);
        expect(executions).toBe(2);
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  /**
   * Delayed per-device revocation poll + active command execution attribution regression (tier: unit).
   * - 生产入口与可观察结果：经真实 createExternalSettingsPoller + wireInboundDispatch，
   *   1) 本机先在 deviceVer = 0 建基线，外部实例对 'peer-poll-exec' 执行撤权→恢复（deviceVer 0 -> 1）
   *      且本机尚未 poll；该控制端以新授权建链订阅后普通断线留下 remembered topics 与离线推送，再发起
   *      慢速执行类命令（maker:send），随后 4096 次 link-open 淘汰 controllerRetainedStateVersion，
   *      最后才运行迟到的首次 poller.poll()：
   *      - 仅清理无版本 remembered topics 与离线推送队列，不 closeLink、不推进 epoch；
   *      - remoteExecutionTracker 中正在执行的命令归属（getActiveControllers / getUpdateRelaunchControllers
   *        均保持 activity: 'executing'）不被 purgeUnversionedRetainedState 误清；
   *      - 慢执行完成后正常回包，再次触发 handleLinkOpen 的 purgeUnversionedRetainedState 仍保留归属并命中去重缓存；
   *   2) 对照：实际发生下一轮跨实例撤权→恢复（deviceVer 1 -> 2）后，poller.poll() 正常 closeLink、清空
   *      remoteExecutionTracker 归属并丢弃旧执行回包。
   * - Bug／规则依据：PR #15378 review 6189667978 #1 & #2。
   * - 现有覆盖缺口：此前 per-device 外部轮询内联做整套 teardown 未复用 dropControllersBeforeRevocation，
   *   且 purgeUnversionedRetainedState 误调 purgeRevokedController 清除了 remoteExecutionTracker。
   * - 最小失败输入：deviceVer=0 建基线 -> 外部撤权恢复(deviceVer=1) -> remembered topics + 慢 maker:send
   *   -> 4096 次 link-open 淘汰版本表 -> 迟到 poller.poll() 验证不误杀且执行归属仍在；再测真实撤权恢复(1->2)。
   */
  it('preserves valid post-restore execution invoke and attribution across delayed per-device poll and unversioned purge, while tearing down real revocations', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-delayed-poll-exec-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

      const accessHolder = createRemoteControlAccess({
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
      });
      const h = createHarness();
      const handleRemoteHolder = createAiVirtualDisplayRemoteHandler({
        service: h.service,
        readDeviceLinkSettings: storeHolder.readDeviceLinkSettings,
        remoteControlAccessGeneration: accessHolder.remoteControlAccessGeneration,
        deviceAccessGeneration: accessHolder.deviceAccessGeneration,
        isControllerAccessAllowed: accessHolder.isControllerAccessAllowed,
        noteControllerAccessDenied: accessHolder.noteControllerAccessDenied,
      });

      let executions = 0;
      let slowGate: Promise<void> | null = null;
      let slowEntered: (() => void) | null = null;
      const { client, dispatch, poller, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        handleRemoteHolder,
        {
          dispatchLocalInvoke: async (channel, args) => {
            if (channel === 'maker:send') {
              executions += 1;
              const run = executions;
              slowEntered?.();
              if (slowGate) await slowGate;
              return { ok: true, sessionId: args[0], run };
            }
            return handleRemoteHolder(channel, args);
          },
        },
      );

      const seedRememberedTopicsAndOfflinePush = (tag: string) => {
        client.emitFrame({
          v: 1,
          kind: 'link-open',
          src: 'peer-poll-exec',
          id: `open-seed-${tag}`,
          payload: { controllerName: 'ExecPeer', capabilities: ['background-link-v1'] },
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-poll-exec',
          id: `sub-seed-${tag}`,
          payload: {
            channel: DL_SUBSCRIBE_CHANNEL,
            args: [{ topics: ['sessions', 'session:exec-1'] }],
          },
        });
        dispatch.handleControllerOffline('peer-poll-exec');
        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 'exec-1',
          event: { type: 'text', text: `offline-${tag}` },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-poll-exec').length).toBeGreaterThan(0);
      };

      const evictRetainedVersionMap = (prefix: string) => {
        for (let i = 0; i < 4096; i++) {
          client.emitFrame({
            v: 1,
            kind: 'link-open',
            src: `${prefix}-${i}`,
            id: `open-${prefix}-${i}`,
            payload: { capabilities: ['background-link-v1'] },
          });
        }
      };

      try {
        // Baseline local poller at deviceVer = 0 BEFORE the external revoke -> restore occurs.
        poller.refreshBaseline();

        // External instance revokes and restores 'peer-poll-exec' (deviceVer 0 -> 1) before local poll runs.
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-poll-exec',
        ]);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-poll-exec'),
        );

        // Post-restore peer opens link, subscribes, disconnects normally (remembered topics + offline push),
        // then sends a slow execution command (`maker:send`) admitted under deviceVer = 1.
        seedRememberedTopicsAndOfflinePush('first');
        const epochBeforePoll = dispatch.remoteInvokeEpoch('peer-poll-exec');

        let releaseValid!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseValid = resolve;
        });
        const validEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-poll-exec',
          id: 'req-exec-delayed-poll',
          payload: { channel: 'maker:send', args: ['exec-1', { text: 'run task' }] },
        });
        await validEnteredPromise;

        // Verify execution attribution is live in BOTH active banner & update-relaunch blockers.
        expect(dispatch.getActiveControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deviceId: 'peer-poll-exec',
              activity: 'executing',
            }),
          ]),
        );
        expect(dispatch.getUpdateRelaunchControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deviceId: 'peer-poll-exec',
              activity: 'executing',
            }),
          ]),
        );

        // Evict 'peer-poll-exec' from controllerRetainedStateVersion, THEN run the delayed first local poll
        // that sees per-device revocation version bump 0 -> 1.
        evictRetainedVersionMap('evict-poll-a');
        client.closeLink.mockClear();
        client.sendInvokeResult.mockClear();
        poller.poll();

        // Delayed per-device poll must conservatively purge ONLY unversioned retained state:
        // - no closeLink, no epoch bump, unversioned offline push cleared;
        // - active command execution attribution in remoteExecutionTracker preserved!
        expect(
          client.closeLink.mock.calls.filter(([dst]) => dst === 'peer-poll-exec'),
        ).toEqual([]);
        expect(dispatch.__testing.queuedPushesFor('peer-poll-exec')).toEqual([]);
        expect(dispatch.remoteInvokeEpoch('peer-poll-exec')).toBe(epochBeforePoll);
        expect(dispatch.getActiveControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deviceId: 'peer-poll-exec',
              activity: 'executing',
            }),
          ]),
        );
        expect(dispatch.getUpdateRelaunchControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deviceId: 'peer-poll-exec',
              activity: 'executing',
            }),
          ]),
        );

        // Finish the valid execution command -> reply delivered once & attribution stays active in grace window.
        releaseValid();
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(
            ([dst]) => dst === 'peer-poll-exec',
          );
          expect(replies.length).toBe(1);
        });
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-poll-exec')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, sessionId: 'exec-1', run: 1 } });
        expect(executions).toBe(1);
        expect(dispatch.getActiveControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ deviceId: 'peer-poll-exec', activity: 'executing' }),
          ]),
        );

        // Re-seed remembered topics + evict version map AGAIN, then trigger handleLinkOpen's
        // purgeUnversionedRetainedState path + retry the same request ID:
        // attribution must survive handleLinkOpen purge and retry must reuse the dedup cache.
        seedRememberedTopicsAndOfflinePush('second');
        evictRetainedVersionMap('evict-poll-b');
        client.sendInvokeResult.mockClear();
        slowGate = null;
        slowEntered = null;
        client.emitFrame({
          v: 1,
          kind: 'link-open',
          src: 'peer-poll-exec',
          id: 'open-after-evict',
          payload: { controllerName: 'ExecPeer', capabilities: ['background-link-v1'] },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-poll-exec')).toEqual([]);
        expect(dispatch.getActiveControllers()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ deviceId: 'peer-poll-exec', activity: 'executing' }),
          ]),
        );
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-poll-exec',
          id: 'req-exec-delayed-poll',
          payload: { channel: 'maker:send', args: ['exec-1', { text: 'run task' }] },
        });
        await vi.waitFor(() => {
          const replies = client.sendInvokeResult.mock.calls.filter(
            ([dst]) => dst === 'peer-poll-exec',
          );
          expect(replies.length).toBe(1);
        });
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-poll-exec')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, sessionId: 'exec-1', run: 1 } });
        expect(executions).toBe(1);

        // 2) Contrast: an ACTUAL subsequent cross-instance revoke->restore (deviceVer 1 -> 2)
        //    MUST closeLink, clear remoteExecutionTracker attribution, and drop the stale reply.
        let releaseRevoked!: () => void;
        slowGate = new Promise<void>((resolve) => {
          releaseRevoked = resolve;
        });
        const revokedEnteredPromise = new Promise<void>((resolve) => {
          slowEntered = resolve;
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-poll-exec',
          id: 'req-exec-real-revoke',
          payload: { channel: 'maker:send', args: ['exec-1', { text: 'stale task' }] },
        });
        await revokedEnteredPromise;

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-poll-exec',
        ]);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-poll-exec'),
        );
        client.closeLink.mockClear();
        client.sendInvokeResult.mockClear();
        poller.poll();

        expect(client.closeLink).toHaveBeenCalledWith('peer-poll-exec', 'revoked', 'inbound');
        expect(
          dispatch.getActiveControllers().some((c) => c.deviceId === 'peer-poll-exec'),
        ).toBe(false);
        expect(
          dispatch.getUpdateRelaunchControllers().some((c) => c.deviceId === 'peer-poll-exec'),
        ).toBe(false);

        releaseRevoked();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-poll-exec'),
        ).toEqual([]);
        expect(executions).toBe(2);
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });
});

// Keep AiVirtualDisplayError referenced for type/export verification.
expect(new AiVirtualDisplayError('VIRTUAL_DISPLAY_UNAVAILABLE', 'x').errorCode).toBe(
  'VIRTUAL_DISPLAY_UNAVAILABLE',
);
