import { spawn } from 'node:child_process';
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
import {
  beginAppSessionBoundary,
  commitActiveAppSession,
  getActiveAppSession,
} from '../../appSessionState.js';
import { createInboundDispatch } from '../../device-link/dispatch';
import { createExternalSettingsPoller } from '../../device-link/externalSettingsSync';
import { createRemoteControlAccess } from '../../device-link/remoteControlAccessCore';
import { createDeviceLinkSettingsStore } from '../../device-link/settings-store';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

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

    const moved = await backend.routeWindow({ pid: 4321, windowId: '202' });
    expect(moved.moved).toBe(true);
    expect(movedWindowId).toBe(202);
    expect(seenMoveCmds).toEqual([{ pid: 4321, windowId: 202 }]);

    await expect(backend.routeWindow({ pid: 4321, windowId: 'cg:999' })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
    });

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
              return;
            }
            if (cmd.pid === 222) {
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

    await expect(backend.routeWindow({ pid: 111 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_UNAVAILABLE',
    });

    emitOutRef.emit?.({ ok: true, moved: true, reqId: moveRequests[0]!.reqId });

    await expect(backend.routeWindow({ pid: 222 })).rejects.toMatchObject({
      errorCode: 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
    });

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
      exists: async (target) => existingPaths.has(target),
      mkdtemp: async () => '/tmp/cindy-xvfb-loser',
      writeFile: async () => undefined,
      rm: async (target) => {
        removedB.push(target);
      },
      spawnProcess: () => loserProc,
      verifyXvfbSocketOwner: async ({ pid, socketPath, lockPath }) => {
        loserPolls += 1;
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
        sock.end(Buffer.from([0, 0, 11, 0, 0, 0, 0, 0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    try {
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
      expect(receivedBytes).toBe(0);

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
        if (verifyCalls === 2) {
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

    const created = await service.create({ width: 1280, height: 800 });
    expect(created.created).toBe(true);
    expect(created.status.active).toBe(true);
    expect(created.status.capabilities.routeBrowser).toBe(false);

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

    const createPromise = service.handleRequest({ op: 'create' });
    await createStarted.promise;

    const queuedRoute = service.handleRequest(
      { op: 'route-window', target: 'window', pid: 4242 },
      { assertAuthorized },
    );
    const queuedDestroy = service.handleRequest({ op: 'destroy' }, { assertAuthorized });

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

  it('re-checks authorization inside HelperRpcClient send queue before stdin.write for both window and browser routing on macOS and Hyprland', async () => {
    const displays = [
      { id: 1, label: 'Built-in', bounds: { x: 0, y: 0, width: 1512, height: 982 }, size: { width: 1512, height: 982 }, scaleFactor: 2 },
    ];
    let macHelper!: ReturnType<typeof createFakeHelper>;
    const macBackend = new MacOsAiVirtualDisplayBackend({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: () => path.join('resources'),
      access: async () => undefined,
      exec: async () => ({ stdout: JSON.stringify({ available: true }), stderr: '' }),
      spawnHelper: () => {
        macHelper = createFakeHelper((line, emitOut) => {
          const msg = JSON.parse(line) as { op: string; reqId: number };
          if (msg.op === 'create') {
            displays.push({ id: 91, label: 'Cindy AI Canvas', bounds: { x: 1512, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }, scaleFactor: 1 });
            emitOut({ ok: true, reqId: msg.reqId, id: 91, x: 1512, y: 0, width: 1920, height: 1080, scaleFactor: 1 });
          } else {
            emitOut({ ok: true, reqId: msg.reqId, focusPreserved: true });
          }
        });
        return macHelper.proc;
      },
      getAllDisplays: () => displays,
      sleep: async () => undefined,
      now: () => 1_700_000_000_000,
    });
    const macService = new AiVirtualDisplayService(macBackend, {
      routeBrowserToDisplay: (display, launchEnv, assertAuth) =>
        routeManagedBrowserToVirtualDisplay(
          display,
          launchEnv,
          macBackend,
          {
            getManagedBrowserIdentity: () => ({
              cdpPort: 18800,
              cdpHttpUrl: 'http://127.0.0.1:18800',
              managedUserDataDir: path.join('profile-dir'),
              useRealProfile: false,
            }),
            readProfileOwnerPid: () => 4321,
            verifyManagedChromePid: () => true,
          },
          assertAuth,
        ),
    });

    await macService.create({ width: 1920, height: 1080 });
    macHelper.writes.length = 0;

    let macWindowChecks = 0;
    let macWindowAuthorized = true;
    const assertMacWindow = () => {
      if (!macWindowAuthorized) {
        throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked before write');
      }
      macWindowChecks += 1;
      if (macWindowChecks === 4) {
        queueMicrotask(() => {
          macWindowAuthorized = false;
        });
      }
    };
    const macWindowRes = await macService.handleRequest(
      { op: 'route-window', target: 'window', pid: 4321 },
      { assertAuthorized: assertMacWindow },
    );
    expect(macWindowRes).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(macHelper.writes.some((w) => w.includes('move-window'))).toBe(false);

    let macBrowserChecks = 0;
    let macBrowserAuthorized = true;
    const assertMacBrowser = () => {
      if (!macBrowserAuthorized) {
        throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked before browser write');
      }
      macBrowserChecks += 1;
      if (macBrowserChecks === 7) {
        queueMicrotask(() => {
          macBrowserAuthorized = false;
        });
      }
    };
    const macBrowserRes = await macService.handleRequest(
      { op: 'route-window', target: 'browser' },
      { assertAuthorized: assertMacBrowser },
    );
    expect(macBrowserRes).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(macHelper.writes.some((w) => w.includes('move-window'))).toBe(false);
    await macService.destroy();

    let hyprHelper!: ReturnType<typeof createFakeHelper>;
    const hyprBackend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-1' },
      isPackaged: true,
      resourcesPath: () => path.join('resources'),
      findExecutable: async (name) => (name === 'hyprctl' || name === 'python3' ? path.join('bin', name) : null),
      isReadable: async () => true,
      spawnProcess: () => {
        hyprHelper = createFakeHelper((line, emitOut) => {
          const msg = JSON.parse(line) as { op: string; reqId: number };
          if (msg.op === 'create') {
            emitOut({ ok: true, reqId: msg.reqId, id: 'hyprland:HEADLESS-9', x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1 });
          } else {
            emitOut({ ok: true, reqId: msg.reqId, focusPreserved: true });
          }
        });
        return hyprHelper.proc;
      },
      now: () => 1_700_000_000_000,
    });
    const hyprService = new AiVirtualDisplayService(hyprBackend);
    await hyprService.create({ width: 1920, height: 1080 });
    hyprHelper.writes.length = 0;

    let hyprChecks = 0;
    let hyprAuthorized = true;
    const assertHypr = () => {
      if (!hyprAuthorized) {
        throw new AiVirtualDisplayError('VIRTUAL_DISPLAY_PERMISSION_REQUIRED', 'Revoked before hyprland write');
      }
      hyprChecks += 1;
      if (hyprChecks === 4) {
        queueMicrotask(() => {
          hyprAuthorized = false;
        });
      }
    };
    const hyprRes = await hyprService.handleRequest(
      { op: 'route-window', target: 'window', pid: 4321 },
      { assertAuthorized: assertHypr },
    );
    expect(hyprRes).toMatchObject({
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
    });
    expect(hyprHelper.writes.some((w) => w.includes('move-window'))).toBe(false);
    await hyprService.destroy();
  });

  it('aborts and cleans up Xvfb, Hyprland, and macOS display creation when authorization is revoked mid-startup', async () => {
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
    expect(nativeRouteWindow).toHaveBeenCalledExactlyOnceWith({ pid: 8002 }, undefined);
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
      out.writeUInt16BE(256, off); off += 2;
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
            const body = Buffer.alloc(36);
            body[20] = 1;
            body[21] = 0;
            body.writeUInt32LE(0x100, 32);
            const head = Buffer.alloc(8);
            head[0] = 1;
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
            const reply = Buffer.alloc(32);
            reply[0] = 1;
            reply.writeUInt32LE(420, 8);
            conn.write(reply);
          } else if (opcode === 15) {
            const parent = req.readUInt32LE(4);
            const kids = parent === 0x100 ? windowsOnDisplay.map((w) => w.id) : [];
            const reply = Buffer.alloc(32 + kids.length * 4);
            reply[0] = 1;
            reply.writeUInt32LE(kids.length, 4);
            reply.writeUInt16LE(kids.length, 16);
            kids.forEach((id, idx) => reply.writeUInt32LE(id, 32 + idx * 4));
            conn.write(reply);
          } else if (opcode === 3) {
            const win = req.readUInt32LE(4);
            const entry = windowsOnDisplay.find((w) => w.id === win);
            const reply = Buffer.alloc(44);
            reply[0] = 1;
            reply.writeUInt32LE(3, 4);
            reply[26] = entry?.mapState ?? 0;
            conn.write(reply);
          } else if (opcode === 20) {
            const win = req.readUInt32LE(4);
            const entry = windowsOnDisplay.find((w) => w.id === win);
            if (!entry) {
              const reply = Buffer.alloc(32);
              reply[0] = 1;
              conn.write(reply);
            } else {
              const reply = Buffer.alloc(36);
              reply[0] = 1;
              reply[1] = 32;
              reply.writeUInt32LE(1, 4);
              reply.writeUInt32LE(6, 8);
              reply.writeUInt32LE(1, 16);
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

      windowsOnDisplay = [];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

      windowsOnDisplay = [{ id: 0x201, mapState: 0, pid: 8002 }];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

      windowsOnDisplay = [{ id: 0x202, mapState: 2, pid: 9999 }];
      expect(
        (await routeManagedBrowserToVirtualDisplay(xvfbDisplay, launchEnv, {}, baseRoutingDeps)).moved,
      ).toBe(false);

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

  it('rejects queued route-window and destroy requests across receiver session boundary and owner scope changes without advancing access generations', async () => {
    const originalSession = getActiveAppSession();
    try {
      commitActiveAppSession('cloud', 'receiver-owner-a', true);
      const h = createHarness();

      const boundaryHold = h.holdNextCreate();
      const firstCreatePromise = h.service.create({ width: 1280, height: 800 });
      await boundaryHold.entered;

      const queuedDuringBoundaryRoute = h.handleRemote('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 5101,
      });
      const queuedDuringBoundaryDestroy = h.handleRemote('peer-a', { op: 'destroy' });

      const releasePendingBoundary = beginAppSessionBoundary();
      try {
        const arrivedDuringBoundary = await h.handleRemote('peer-a', { op: 'status' });
        expect(arrivedDuringBoundary).toMatchObject({
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
        });

        boundaryHold.release();
        const [firstCreated, boundaryRoute, boundaryDestroy] = await Promise.all([
          firstCreatePromise,
          queuedDuringBoundaryRoute,
          queuedDuringBoundaryDestroy,
        ]);
        expect(firstCreated.created).toBe(true);
        expect(boundaryRoute).toMatchObject({
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
        });
        expect(boundaryDestroy).toMatchObject({
          ok: false,
          errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
        });
        expect(h.routeWindowSpy).not.toHaveBeenCalled();
        expect(h.destroySpy).not.toHaveBeenCalled();
      } finally {
        releasePendingBoundary();
      }

      const probeHold = h.holdNextProbe();
      const inFlightBrowserRoute = h.service.routeWindow({ target: 'browser' });
      await probeHold.entered;

      const queuedAcrossOwnerRoute = h.handleRemote('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 5102,
      });
      const queuedAcrossOwnerDestroy = h.handleRemote('peer-a', { op: 'destroy' });

      const releaseSwitchBoundary = beginAppSessionBoundary();
      try {
        commitActiveAppSession('cloud', 'receiver-owner-b', true);
      } finally {
        releaseSwitchBoundary();
      }

      probeHold.release();
      const [browserRouted, switchedRoute, switchedDestroy] = await Promise.all([
        inFlightBrowserRoute,
        queuedAcrossOwnerRoute,
        queuedAcrossOwnerDestroy,
      ]);
      expect(browserRouted.moved).toBe(true);
      expect(switchedRoute).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(switchedDestroy).toMatchObject({
        ok: false,
        errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      });
      expect(h.routeWindowSpy).not.toHaveBeenCalled();
      expect(h.destroySpy).not.toHaveBeenCalled();

      const freshUnderOwnerB = await h.handleRemote('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 5103,
      });
      expect(freshUnderOwnerB).toMatchObject({
        ok: true,
        op: 'route-window',
        result: { moved: true, displayId: 'vd-1' },
      });
      expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
        {
          pid: 5103,
          windowId: undefined,
          title: undefined,
        },
        expect.any(Function),
      );
    } finally {
      commitActiveAppSession(
        originalSession.mode,
        originalSession.mode === 'cloud' ? originalSession.dataOwnerId : undefined,
        true,
      );
    }
  });

  it('rejects queued route-window and destroy requests after remote control is disabled and re-enabled, while allowing fresh requests', async () => {
    const h = createHarness();
    const createHold = h.holdNextCreate();

    const createPromise = h.service.create({ width: 1280, height: 800 });
    await createHold.entered;

    const staleRoutePromise = h.handleRemote('peer-a', {
      op: 'route-window',
      target: 'window',
      pid: 4242,
    });
    const staleDestroyPromise = h.handleRemote('peer-a', { op: 'destroy' });

    h.settings.remoteControlEnabled = false;
    h.access.syncRemoteControlAccessGeneration();
    h.settings.remoteControlEnabled = true;
    h.access.syncRemoteControlAccessGeneration();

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
    expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
      {
        pid: 4243,
        windowId: undefined,
        title: undefined,
      },
      expect.any(Function),
    );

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
    expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
      {
        pid: 6161,
        windowId: undefined,
        title: undefined,
      },
      expect.any(Function),
    );
    expect(h.destroySpy).not.toHaveBeenCalled();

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
    expect(h.routeWindowSpy).toHaveBeenLastCalledWith(
      {
        pid: 5152,
        windowId: undefined,
        title: undefined,
      },
      expect.any(Function),
    );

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

  it('fences queued requests across two independent instances after remote control is disabled and re-enabled externally', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-cross-global-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
      expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
        {
          pid: 7002,
          windowId: undefined,
          title: undefined,
        },
        expect.any(Function),
      );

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
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
      expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
        {
          pid: 9001,
          windowId: undefined,
          title: undefined,
        },
        expect.any(Function),
      );
      expect(h.destroySpy).not.toHaveBeenCalled();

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
      expect(h.routeWindowSpy).toHaveBeenLastCalledWith(
        {
          pid: 8002,
          windowId: undefined,
          title: undefined,
        },
        expect.any(Function),
      );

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

  it('preserves a newly restored link on owner poll after global external off->on while dropping stale links and fencing old work', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-link-global-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

        await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', false);
        await storeExternal.writeDeviceLinkSetting('remoteControlEnabled', true);

        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-new', id: 'open-new-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-new', 'open-new-1', expect.any(Object));
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).toContain('peer-new');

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

        const freshWork = await dispatch.runInvoke('peer-new', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 1002 }],
        });
        expect(freshWork).toMatchObject({
          ok: true,
          result: { ok: true, op: 'route-window', result: { moved: true, displayId: 'vd-1' } },
        });
        expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
          {
            pid: 1002,
            windowId: undefined,
            title: undefined,
          },
          expect.any(Function),
        );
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
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-a',
          'peer-c',
        ]);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a' && id !== 'peer-c'),
        );

        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-2', payload: {} });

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
        expect(h.routeWindowSpy).toHaveBeenCalledExactlyOnceWith(
          {
            pid: 2002,
            windowId: undefined,
            title: undefined,
          },
          expect.any(Function),
        );

        const freshPeerAWork = await dispatch.runInvoke('peer-a', {
          channel: AI_VIRTUAL_DISPLAY_CHANNEL,
          args: [{ op: 'route-window', target: 'window', pid: 2003 }],
        });
        expect(freshPeerAWork).toMatchObject({
          ok: true,
          result: { ok: true, op: 'route-window', result: { moved: true, displayId: 'vd-1' } },
        });
        expect(h.routeWindowSpy).toHaveBeenLastCalledWith(
          {
            pid: 2003,
            windowId: undefined,
            title: undefined,
          },
          expect.any(Function),
        );
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('allocates strictly monotonic versions and fences pre-compaction grants after small-capacity eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
        maxControllerRevocationVersions: 2,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
      expect(h.routeWindowSpy).toHaveBeenCalledTimes(1);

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
      expect(h.routeWindowSpy).toHaveBeenLastCalledWith(
        {
          pid: 3004,
          windowId: undefined,
          title: undefined,
        },
        expect.any(Function),
      );
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('purges pre-revocation offline backlog on reconnect after ordinary disconnect + cross-instance revoke->restore while preserving the new link on later poll', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-offline-reconnect-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-1', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-a', 'open-a-1', expect.any(Object));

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

        dispatch.handleControllerOffline('peer-a');
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).not.toContain('peer-a');

        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 'sess-pre-revoke',
          event: { type: 'text', text: 'pre-revoke-secret' },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a'),
        );

        client.sendInvokeResult.mockClear();
        client.sendPush.mockClear();

        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-a', id: 'open-a-2', payload: {} });
        expect(sendLinkAccept).toHaveBeenCalledWith('peer-a', 'open-a-2', expect.any(Object));
        expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(0);
        expect(dispatch.__testing.queuedPushesFor('peer-a')).toEqual([]);
        expect(client.sendInvokeResult).not.toHaveBeenCalled();
        expect(client.sendPush).not.toHaveBeenCalled();

        poller.poll();
        expect(closeLink).not.toHaveBeenCalledWith('peer-a', expect.anything(), expect.anything());
        expect(dispatch.getActiveControllers().map((c) => c.deviceId)).toContain('peer-a');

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

  it('fences queued virtual-display requests even after in-memory device generation table eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-mem-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

      const staleQueuedPromise = handleRemoteHolder('peer-a', {
        op: 'route-window',
        target: 'window',
        pid: 4001,
      });

      for (let i = 0; i < 6; i++) {
        accessHolder.deviceAccessGeneration(`idle-${i}`);
      }
      accessHolder.bumpDeviceAccessGeneration('other-1');
      accessHolder.bumpDeviceAccessGeneration('other-2');
      accessHolder.bumpDeviceAccessGeneration('other-3');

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

  it('retires unacknowledged inbound reliable-transport pending replies on reconnect after cross-instance revoke->restore', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-reliable-retire-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

        relay.dropHostInvokeResults = true;
        const preRevokeInvoke = ctrlClient.invoke(
          'host',
          { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
          150,
        );
        await expect(preRevokeInvoke).rejects.toThrow();
        expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

        dispatch.handleControllerOffline('ctrl');
        relay.sockets.get('ctrl')?.close();

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'ctrl']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'ctrl'),
        );

        relay.deliveredToCtrl.length = 0;
        relay.dropHostInvokeResults = false;
        await vi.waitFor(() => expect(ctrlClient.getStatus()).toBe('online'));
        await ctrlClient.openLink('host', linkOpenPayload);
        expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBe(0);

        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        const replayedInvokeResults = relay.deliveredToCtrl.filter(
          (env) => env.kind === 'invoke-result',
        );
        expect(replayedInvokeResults).toEqual([]);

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

  it('drops stale outbox entries on both direct and async-Bot background retry after external revoke->restore', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-outbox-retry-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

  it('preserves post-restore offline backlog across delayed owner poll in restore->reconnect->disconnect->poll->reconnect flow', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-post-restore-offline-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-a']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-a'),
        );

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

        dispatch.handleControllerOffline('peer-a');
        dispatch.pushToTopicSubscribers('maker:event', {
          sessionId: 'sess-post-restore',
          event: { type: 'text', text: 'post-restore-event' },
        });
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

        poller.poll();
        expect(closeLink).not.toHaveBeenCalledWith('peer-a', expect.anything(), expect.anything());
        expect(dispatch.__testing.remoteInvokeResultOutboxSize()).toBe(1);
        expect(dispatch.__testing.queuedPushesFor('peer-a').length).toBeGreaterThan(0);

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

  it.each(['invoke', 'subscribe'] as const)(
    'retires stale reliable pending frames through routeSessionPeers when %s observes restore before link-open',
    async (firstArrival) => {
      const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), `ai-vd-first-${firstArrival}-`));
      try {
        const storeHolder = createDeviceLinkSettingsStore({
          getUserDataDir: () => sharedDir,
          withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
        });
        const storeExternal = createDeviceLinkSettingsStore({
          getUserDataDir: () => sharedDir,
          withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

          relay.dropHostInvokeResults = true;
          await expect(
            ctrlClient.invoke('host', { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] }, 150),
          ).rejects.toThrow();
          expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);
          expect(relay.droppedHostInvokeResultIds.length).toBeGreaterThan(0);
          const preRevokeRequestId = relay.droppedHostInvokeResultIds[0]!;

          dispatch.handleControllerOffline('ctrl');
          relay.sockets.get('ctrl')?.close();
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'ctrl']);
          await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
            ids.filter((id) => id !== 'ctrl'),
          );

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

  it('drops cached reply in sendAuthorizedInvokeResultSafe when post-auth admission retires stale retained state and returns null', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-cached-bot-auth-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
        client.emitFrame({ v: 1, kind: 'link-open', src: 'peer-cache', id: 'open-1', payload: {} });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-cache',
          id: 'req-cached',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await vi.waitFor(() => expect(client.sendInvokeResult).toHaveBeenCalledTimes(1));

        dispatch.handleControllerOffline('peer-cache');
        const epochBefore = dispatch.remoteInvokeEpoch('peer-cache');
        client.sendInvokeResult.mockClear();

        gateAuth = true;
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-cache',
          id: 'req-cached',
          payload: { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] },
        });
        await authEnteredPromise;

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

  it('drops pre-revocation async and cached ok:false business errors while returning explicit denials to new requests', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-async-error-fence-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

        dispatch.handleControllerOffline('peer-err');
        client.sendInvokeResult.mockClear();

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
        fsSync.writeFileSync(settingsPath, bumpedSettingsJson, 'utf8');
        const future = new Date(Date.now() + 5_000);
        fsSync.utimesSync(settingsPath, future, future);

        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(dispatch.remoteInvokeEpoch('peer-err')).not.toBe(epochBeforeCached);
        expect(client.sendInvokeResult).not.toHaveBeenCalled();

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
    const offCtrlFrame = ctrlDlClient.onFrame((env) => {
      if (env.kind === 'link-open' && env.src && env.id) {
        ctrlDlClient.sendLinkAccept(env.src, env.id, { appVersion: '1.0.0', allowlistHash: 'test' });
      }
    });

    hostClient.start();
    ctrlDlClient.start();
    try {
      await vi.waitFor(() => {
        expect(hostClient.getStatus()).toBe('online');
        expect(ctrlDlClient.getStatus()).toBe('online');
      });

      await hostClient.openLink('ctrl', linkOpenPayload);
      await ctrlDlClient.openLink('host', linkOpenPayload);
      relay.dropHostInvokeResults = true;
      await expect(
        ctrlDlClient.invoke('host', { channel: AI_VIRTUAL_DISPLAY_CHANNEL, args: [{ op: 'status' }] }, 150),
      ).rejects.toThrow();
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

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

      await ctrlSessionLinks.openLink('host', linkOpenPayload);
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(true);

      hostClient.closeLink('ctrl', 'transport-timeout', 'inbound');
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(false);
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBeGreaterThan(0);

      await ctrlSessionLinks.openLink('host', linkOpenPayload);
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(true);
      hostClient.closeLink('ctrl', 'revoked', 'inbound');
      expect(hostSessionLinks.ownsInbound('ctrl')).toBe(false);
      expect(hostRawClient.getReliableSendQueueDepth('ctrl')).toBe(0);
    } finally {
      offFrame();
      offCtrlFrame();
      hostClient.stop();
      ctrlDlClient.stop();
      ctrlSessionLinks.stop();
    }
  });

  it('fences an unlinked in-flight invoke with its own admitted revocation versions even after controllerRetainedStateVersion eviction', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-inflight-evict-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [...ids, 'peer-unlinked']);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-unlinked'),
        );

        releaseSlow();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          client.sendInvokeResult.mock.calls.filter(([dst]) => dst === 'peer-unlinked'),
        ).toEqual([]);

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

  it('delivers explicit ACCESS_REVOKED to coalesced listing waiters on persistent revocation and drops them after revoke->restore under Bot lookup', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-coalesced-waiter-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

  it('delivers valid in-flight reply and preserves dedup reuse across version-map eviction when authorization stays valid at version > 0, while dropping on actual revocation', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-valid-vs-revoked-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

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

  it('preserves valid slow invoke and dedup reuse when version-map eviction purges coexisting remembered topics, while dropping after real revocation', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-evict-with-subs-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      await storeHolder.writeDeviceLinkSetting('remoteControlEnabled', true);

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
        expect(dispatch.__testing.queuedPushesFor('peer-sub-evict')).toEqual([]);
        expect(dispatch.remoteInvokeEpoch('peer-sub-evict')).toBe(epochBeforeEvict);
        expect(
          client.sendInvokeResult.mock.calls.find(([dst]) => dst === 'peer-sub-evict')?.[2],
        ).toMatchObject({ ok: true, result: { ok: true, op: 'status', run: 1 } });
        expect(executions).toBe(1);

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

  it('preserves valid post-restore execution invoke and attribution across delayed per-device poll and unversioned purge, while tearing down real revocations', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vd-delayed-poll-exec-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeExternal = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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
        poller.refreshBaseline();

        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-poll-exec',
        ]);
        await storeExternal.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-poll-exec'),
        );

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

        evictRetainedVersionMap('evict-poll-a');
        client.closeLink.mockClear();
        client.sendInvokeResult.mockClear();
        poller.poll();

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

  it('excludes already-retired pre-revocation in-flight invokes when classifying a restored controller while still dropping their late replies', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-vd-retired-inflight-'));
    try {
      const storeHolder = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
      });
      const storeWriter = createDeviceLinkSettingsStore({
        getUserDataDir: () => sharedDir,
        withAvailabilityPolicyMutation: (_providerId, work) => work(),
        preserveUnreadable: false,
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

      let releasePreRevoke!: () => void;
      const preRevokeGate = new Promise<void>((resolve) => {
        releasePreRevoke = resolve;
      });
      let markPreRevokeEntered!: () => void;
      const preRevokeEntered = new Promise<void>((resolve) => {
        markPreRevokeEntered = resolve;
      });
      const { client, dispatch, poller, unwire } = createHolderDispatchAndPoller(
        storeHolder,
        accessHolder,
        handleRemoteHolder,
        {
          dispatchLocalInvoke: async (channel, args) => {
            if (channel === 'maker:send' && args[0] === 'pre-revoke-session') {
              markPreRevokeEntered();
              await preRevokeGate;
              return { ok: true, sessionId: 'pre-revoke-session' };
            }
            if (channel === 'maker:send') {
              return { ok: true, sessionId: args[0] };
            }
            return handleRemoteHolder(channel, args);
          },
        },
      );

      try {
        poller.refreshBaseline();
        client.emitFrame({
          v: 1,
          kind: 'link-open',
          src: 'peer-restored-inflight',
          id: 'open-1',
          payload: { controllerName: 'RestoredPeer', capabilities: ['background-link-v1'] },
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-restored-inflight',
          id: 'req-pre-revoke',
          payload: { channel: 'maker:send', args: ['pre-revoke-session'] },
        });
        await preRevokeEntered;

        await storeWriter.updateDeviceLinkSetting('revokedControllers', (ids) => [
          ...ids,
          'peer-restored-inflight',
        ]);
        poller.poll();
        expect(client.closeLink).toHaveBeenCalledWith('peer-restored-inflight', 'revoked', 'inbound');
        expect(dispatch.getTrackedControllerIds()).not.toContain('peer-restored-inflight');

        await storeWriter.updateDeviceLinkSetting('revokedControllers', (ids) =>
          ids.filter((id) => id !== 'peer-restored-inflight'),
        );
        poller.poll();
        client.closeLink.mockClear();
        client.sendInvokeResult.mockClear();

        client.emitFrame({
          v: 1,
          kind: 'link-open',
          src: 'peer-restored-inflight',
          id: 'open-2',
          payload: { controllerName: 'RestoredPeer', capabilities: ['background-link-v1'] },
        });
        client.emitFrame({
          v: 1,
          kind: 'invoke',
          src: 'peer-restored-inflight',
          id: 'req-post-restore',
          payload: { channel: 'maker:send', args: ['post-restore-session'] },
        });

        await vi.waitFor(() => {
          expect(client.sendInvokeResult).toHaveBeenCalledWith(
            'peer-restored-inflight',
            'req-post-restore',
            { ok: true, result: { ok: true, sessionId: 'post-restore-session' } },
          );
        });
        expect(client.closeLink).not.toHaveBeenCalled();

        client.sendInvokeResult.mockClear();
        releasePreRevoke();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(client.sendInvokeResult).not.toHaveBeenCalled();
        expect(client.closeLink).not.toHaveBeenCalled();
      } finally {
        unwire();
      }
    } finally {
      await fs.rm(sharedDir, { recursive: true, force: true });
    }
  });

  it('arms Xvfb parent-death guardian on create and disarms only after destroy finishes cleanup', async () => {
    const events: string[] = [];
    const child = Object.assign(new EventEmitter(), {
      pid: 424242,
      stdin: { write: vi.fn(), end: vi.fn() },
      stdout: new EventEmitter(),
      stderr: Object.assign(new EventEmitter(), { resume: vi.fn() }),
      kill: vi.fn(() => {
        events.push('kill-child');
        queueMicrotask(() => child.emit('exit', 0, 'SIGTERM'));
        return true;
      }),
    });
    const disarm = vi.fn(() => {
      events.push('disarm-guardian');
    });
    const spawnXvfbGuardian = vi.fn(async () => {
      events.push('arm-guardian');
      return { disarm };
    });

    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async (target) => path.basename(target) === 'X99' && events.includes('arm-guardian'),
      mkdtemp: async () => '/tmp/cindy-xvfb-guardian-unit',
      writeFile: async () => undefined,
      rm: async () => {
        events.push('rm-auth-dir');
      },
      spawnProcess: () => child as never,
      spawnXvfbGuardian,
      verifyXvfbSocketOwner: async () => true,
      sleep: async () => undefined,
    });

    const info = await backend.create(
      { width: 1280, height: 800, label: 'AI Canvas' },
      vi.fn(),
    );
    expect(info.backend).toBe('linux-xvfb');
    expect(spawnXvfbGuardian).toHaveBeenCalledWith(
      expect.objectContaining({
        pid: 424242,
        authDir: '/tmp/cindy-xvfb-guardian-unit',
      }),
    );
    expect(disarm).not.toHaveBeenCalled();

    await backend.destroy();
    expect(disarm).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['arm-guardian', 'kill-child', 'rm-auth-dir', 'disarm-guardian']);
  });

  it('cleans up owned X11 lock and socket before disarming guardian when destroy falls back to SIGKILL and skips foreign lock owners', async () => {
    const events: string[] = [];
    const signals: string[] = [];
    const socketDir = path.join(os.tmpdir(), 'cindy-test-sockets');
    const lockDir = path.join(os.tmpdir(), 'cindy-test-locks');
    const authDirOwned = path.join(os.tmpdir(), 'cindy-xvfb-sigkill-unit');
    const authDirForeign = path.join(os.tmpdir(), 'cindy-xvfb-foreign-unit');
    const lock99 = path.join(lockDir, '.X99-lock');
    const socket99 = path.join(socketDir, 'X99');
    const lock100 = path.join(lockDir, '.X100-lock');
    const socket100 = path.join(socketDir, 'X100');
    const child = Object.assign(new EventEmitter(), {
      pid: 515151,
      stdin: { end: vi.fn(), on: vi.fn() },
      stdout: new EventEmitter(),
      stderr: { resume: vi.fn() },
      kill: vi.fn((signal?: NodeJS.Signals) => {
        signals.push(String(signal ?? ''));
        if (signal === 'SIGKILL') {
          events.push('sigkill-child');
          queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
        }
        return true;
      }),
    });
    const disarm = vi.fn(() => {
      events.push('disarm-guardian');
    });
    const lockContents = new Map<string, string>([
      [lock99, '    515151\n'],
      [lock100, '    999999\n'],
    ]);

    const backend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async (target) => target === socket99 && events.includes('arm-guardian'),
      mkdtemp: async () => authDirOwned,
      readFile: async (target) => {
        const value = lockContents.get(target);
        if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return value;
      },
      writeFile: async () => undefined,
      rm: async (target) => {
        events.push(`rm:${target}`);
      },
      spawnProcess: () => child as never,
      spawnXvfbGuardian: async () => {
        events.push('arm-guardian');
        return { disarm };
      },
      verifyXvfbSocketOwner: async () => true,
      sleep: async () => undefined,
      x11SocketDir: socketDir,
      x11LockDir: lockDir,
    });

    await backend.create({ width: 1280, height: 800, label: 'AI Canvas' }, vi.fn());
    await backend.destroy();

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(events).toEqual([
      'arm-guardian',
      'sigkill-child',
      `rm:${lock99}`,
      `rm:${socket99}`,
      `rm:${authDirOwned}`,
      'disarm-guardian',
    ]);

    const foreignEvents: string[] = [];
    const foreignChild = Object.assign(new EventEmitter(), {
      pid: 626262,
      stdin: { end: vi.fn(), on: vi.fn() },
      stdout: new EventEmitter(),
      stderr: { resume: vi.fn() },
      kill: vi.fn(() => {
        foreignEvents.push('kill-child');
        queueMicrotask(() => foreignChild.emit('exit', null, 'SIGTERM'));
        return true;
      }),
    });
    const foreignBackend = new LinuxAiVirtualDisplayBackend({
      platform: 'linux',
      env: {},
      findExecutable: async (name) => (name === 'Xvfb' ? '/usr/bin/Xvfb' : null),
      exists: async (target) => target === socket100 && foreignEvents.includes('arm-guardian'),
      mkdtemp: async () => authDirForeign,
      readFile: async (target) => {
        const value = lockContents.get(target);
        if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return value;
      },
      writeFile: async () => undefined,
      rm: async (target) => {
        foreignEvents.push(`rm:${target}`);
      },
      spawnProcess: () => foreignChild as never,
      spawnXvfbGuardian: async () => {
        foreignEvents.push('arm-guardian');
        return { disarm: () => foreignEvents.push('disarm-guardian') };
      },
      verifyXvfbSocketOwner: async () => true,
      sleep: async () => undefined,
      x11SocketDir: socketDir,
      x11LockDir: lockDir,
    });
    const allocateDisplaySpy = vi
      .spyOn(foreignBackend as unknown as { allocateFreeX11DisplayNumber: () => Promise<number> }, 'allocateFreeX11DisplayNumber')
      .mockResolvedValue(100);

    await foreignBackend.create({ width: 1280, height: 800, label: 'AI Canvas' }, vi.fn());
    allocateDisplaySpy.mockRestore();
    await foreignBackend.destroy();

    expect(foreignEvents).toEqual([
      'arm-guardian',
      'kill-child',
      'rm:/tmp/cindy-xvfb-foreign-unit',
      'disarm-guardian',
    ]);
  });

  it('cleans up Xvfb child, display socket/lock, and authDir when Linux host process dies with SIGKILL', async () => {
    if (process.platform !== 'linux') return;

    const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-xvfb-sigkill-'));
    const socketDir = path.join(sandboxDir, 'sockets');
    const lockDir = path.join(sandboxDir, 'locks');
    const fakeXvfbPath = path.join(sandboxDir, 'fake-xvfb.sh');
    const hostScriptPath = path.join(sandboxDir, 'host-runner.mjs');
    const backendUrl = new URL('../linuxBackend.ts', import.meta.url).href;
    let xvfbPid = 0;
    let authDir = '';

    try {
      await fs.mkdir(socketDir, { recursive: true });
      await fs.mkdir(lockDir, { recursive: true });
      await fs.writeFile(
        fakeXvfbPath,
        [
          '#!/bin/sh',
          'display_num="${1#:}"',
          'socket_path="$CINDY_TEST_SOCKET_DIR/X$display_num"',
          'lock_path="$CINDY_TEST_LOCK_DIR/.X$display_num-lock"',
          'printf "%10d\\n" "$$" > "$lock_path"',
          ': > "$socket_path"',
          'trap \'rm -f -- "$socket_path" "$lock_path"; exit 0\' TERM INT',
          'while :; do sleep 1; done',
        ].join('\n'),
        { mode: 0o755 },
      );
      await fs.writeFile(
        hostScriptPath,
        [
          "import { register } from 'node:module';",
          "register('data:text/javascript,' + encodeURIComponent(",
          "  \"export async function resolve(specifier, context, nextResolve) { if (specifier === 'electron') return { url: 'data:text/javascript,export const app = { isPackaged: false, getAppPath: () => process.cwd() };', shortCircuit: true }; return nextResolve(specifier, context); }\"",
          '));',
          `const { LinuxAiVirtualDisplayBackend } = await import(${JSON.stringify(backendUrl)});`,
          'const backend = new LinuxAiVirtualDisplayBackend({',
          "  platform: 'linux',",
          '  env: process.env,',
          "  findExecutable: async (name) => (name === 'Xvfb' ? process.env.CINDY_TEST_FAKE_XVFB : null),",
          '  verifyXvfbSocketOwner: async () => true,',
          '  x11SocketDir: process.env.CINDY_TEST_SOCKET_DIR,',
          '  x11LockDir: process.env.CINDY_TEST_LOCK_DIR,',
          '});',
          "const info = await backend.create({ width: 1280, height: 800, label: 'AI Canvas' }, () => {});",
          'const launchEnv = backend.getLaunchDisplayEnv();',
          'const num = info.x11Display.slice(1);',
          'process.stdout.write(JSON.stringify({',
          '  xvfbPid: launchEnv.serverPid,',
          '  authDir: launchEnv.XAUTHORITY.replace(/\\/Xauthority$/, ""),',
          '  socketPath: `${process.env.CINDY_TEST_SOCKET_DIR}/X${num}`,',
          '  lockPath: `${process.env.CINDY_TEST_LOCK_DIR}/.X${num}-lock`,',
          '}) + "\\n");',
          'process.stdin.resume();',
        ].join('\n'),
        { mode: 0o644 },
      );

      const hostProc = spawn(process.execPath, ['--import', 'tsx', hostScriptPath], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CINDY_TEST_FAKE_XVFB: fakeXvfbPath,
          CINDY_TEST_SOCKET_DIR: socketDir,
          CINDY_TEST_LOCK_DIR: lockDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuf = '';
      let stderrBuf = '';
      let earlyExit: string | null = null;
      hostProc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      hostProc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
      });
      hostProc.once('exit', (code, signal) => {
        earlyExit = `${code}/${signal}`;
      });

      await vi.waitFor(
        () => {
          if (earlyExit && !stdoutBuf.includes('\n')) {
            throw new Error(`Host fixture exited early (${earlyExit}). stderr=${stderrBuf}`);
          }
          expect(stdoutBuf).toContain('\n');
        },
        { timeout: 10_000, interval: 25 },
      );
      const readyLine = stdoutBuf.slice(0, stdoutBuf.indexOf('\n'));

      const payload = JSON.parse(readyLine) as {
        xvfbPid: number;
        authDir: string;
        socketPath: string;
        lockPath: string;
      };
      xvfbPid = payload.xvfbPid;
      authDir = payload.authDir;

      expect(() => process.kill(xvfbPid, 0)).not.toThrow();
      expect(fsSync.existsSync(payload.authDir)).toBe(true);
      expect(fsSync.existsSync(payload.socketPath)).toBe(true);
      expect(fsSync.existsSync(payload.lockPath)).toBe(true);

      const hostExit = new Promise<void>((resolve) => hostProc.once('exit', () => resolve()));
      hostProc.kill('SIGKILL');
      await hostExit;

      await vi.waitFor(
        () => {
          let alive = true;
          try {
            process.kill(xvfbPid, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          }
          expect(alive).toBe(false);
          expect(fsSync.existsSync(payload.authDir)).toBe(false);
          expect(fsSync.existsSync(payload.socketPath)).toBe(false);
          expect(fsSync.existsSync(payload.lockPath)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
    } finally {
      if (xvfbPid > 0) {
        try {
          process.kill(xvfbPid, 'SIGKILL');
        } catch {
        }
      }
      if (authDir) {
        await fs.rm(authDir, { recursive: true, force: true }).catch(() => undefined);
      }
      await fs.rm(sandboxDir, { recursive: true, force: true });
    }
  });
});

expect(new AiVirtualDisplayError('VIRTUAL_DISPLAY_UNAVAILABLE', 'x').errorCode).toBe(
  'VIRTUAL_DISPLAY_UNAVAILABLE',
);
