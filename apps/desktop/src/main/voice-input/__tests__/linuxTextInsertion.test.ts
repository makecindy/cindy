/**
 * Production entry: LinuxTextInsertionClient, executeLinuxX11GuardedPaste,
 * buildLinuxX11HelperEnv, resolveLinuxPythonBin, normalizeLinuxFocusedFrame,
 * and resolveLinuxTextInsertionHelperPath in main/voice-input/linuxTextInsertion.ts.
 *
 * Basis: Linux X11 global voice input parity — verifies fixed-path python3
 * resolution (no PATH fallback), minimal helper spawn env allowlist, X11 active
 * window/PID/WM_CLASS capture, DIP frame conversion, guarded clipboard paste
 * with synchronous rollback on focus drift / held modifiers / readback mismatch /
 * helper failure, delayed clipboard restore on success, and non-replaying
 * failure handling on paste-verified.
 *
 * Gap: Linux previously used XTest key-by-key typing + AT-SPI2 gating, which
 * broke CJK IMEs, multiline/tab payloads, non-group-1 layouts, and Chromium/Electron
 * apps without AT-SPI2 focus exposure, and forwarded full process.env.
 *
 * Minimal failing input: paste-verified returning target_changed / modifiers_held,
 * clipboard readback mismatch, full process.env containing secrets, or missing
 * /usr/bin/python3 & /bin/python3.
 *
 * Tier: unit (< 100ms, injected transport/clipboard/access, zero Python/X11 spawn).
 */
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { Rectangle } from 'electron';

import {
  LinuxTextInsertionClient,
  PythonLinuxX11HelperTransport,
  buildLinuxX11HelperEnv,
  executeLinuxX11GuardedPaste,
  normalizeLinuxFocusedFrame,
  resolveLinuxPythonBin,
  resolveLinuxTextInsertionHelperPath,
  type LinuxX11HelperTransport,
} from '../linuxTextInsertion.js';

function createFakeTransport(
  handler: (payload: unknown, timeoutMs: number) => Promise<Record<string, unknown>>,
  options?: { aliveAfterError?: boolean },
): LinuxX11HelperTransport & { sendMock: ReturnType<typeof vi.fn>; stopMock: ReturnType<typeof vi.fn> } {
  let alive = true;
  const sendMock = vi.fn(async (payload, timeoutMs) => {
    try {
      return await handler(payload, timeoutMs);
    } catch (error) {
      if (options?.aliveAfterError === false) alive = false;
      throw error;
    }
  });
  const stopMock = vi.fn(() => {
    alive = false;
  });
  return {
    get isAlive() {
      return alive;
    },
    start: vi.fn(async () => {
      alive = true;
    }),
    send: sendMock,
    stop: stopMock,
    sendMock,
    stopMock,
  };
}

describe('resolveLinuxTextInsertionHelperPath', () => {
  it('resolves unpackaged native helper and packaged resource helper paths', () => {
    expect(
      resolveLinuxTextInsertionHelperPath({ isPackaged: false, appPath: '/app' }),
    ).toBe(path.join('/app', 'native', 'voice-input', 'linux-x11-text-insertion.py'));
    expect(
      resolveLinuxTextInsertionHelperPath({ isPackaged: true, resourcesPath: '/opt/cindy/resources' }),
    ).toBe(path.join('/opt/cindy/resources', 'tools', 'voice-input', 'linux-x11-text-insertion.py'));
  });
});

describe('resolveLinuxPythonBin', () => {
  it('picks the first executable fixed system python3 path', async () => {
    const access = vi.fn(async (file: string) => {
      if (file !== '/bin/python3') {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
    });
    await expect(resolveLinuxPythonBin(access)).resolves.toBe('/bin/python3');
    expect(access).toHaveBeenCalledWith('/usr/bin/python3', expect.any(Number));
    expect(access).toHaveBeenCalledWith('/bin/python3', expect.any(Number));
  });

  it('refuses to fall back to PATH lookup when fixed python3 binaries are absent', async () => {
    const access = vi.fn(async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await expect(resolveLinuxPythonBin(access)).rejects.toThrow('system python3 not found');
  });
});

describe('buildLinuxX11HelperEnv', () => {
  it('forwards only X11/locale/session allowlisted variables and strips secrets and PATH', () => {
    const env = buildLinuxX11HelperEnv({
      DISPLAY: ':147',
      XAUTHORITY: '/tmp/.Xauth',
      HOME: '/home/tester',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      LC_CTYPE: 'UTF-8',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'x11',
      WAYLAND_DISPLAY: '',
      PATH: '/tmp/evil:/usr/bin',
      PYTHONPATH: '/tmp/hijack',
      LD_PRELOAD: '/tmp/evil.so',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      OPENAI_API_KEY: 'sk-secret',
    });

    expect(env).toEqual({
      DISPLAY: ':147',
      XAUTHORITY: '/tmp/.Xauth',
      HOME: '/home/tester',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      LC_CTYPE: 'UTF-8',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'x11',
    });
    expect(env).not.toHaveProperty('PATH');
    expect(env).not.toHaveProperty('PYTHONPATH');
    expect(env).not.toHaveProperty('LD_PRELOAD');
    expect(env).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
  });

  it('preserves WAYLAND_DISPLAY when set so the helper Wayland guard still trips', () => {
    const env = buildLinuxX11HelperEnv({
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
    });
    expect(env).toEqual({
      DISPLAY: ':0',
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
    });
  });
});

describe('normalizeLinuxFocusedFrame', () => {
  it('converts X11 physical pixels into DIP and rejects degenerate frames', () => {
    const dip = normalizeLinuxFocusedFrame(
      { x: 1920, y: 200, width: 1600, height: 1000 },
      (rect: Rectangle) => ({
        x: Math.round(rect.x / 2),
        y: Math.round(rect.y / 2),
        width: Math.round(rect.width / 2),
        height: Math.round(rect.height / 2),
      }),
    );
    expect(dip).toEqual({ x: 960, y: 100, width: 800, height: 500 });
    expect(normalizeLinuxFocusedFrame({ x: 0, y: 0, width: 0, height: 500 })).toBeNull();
  });
});

describe('LinuxTextInsertionClient', () => {
  it('captures active X11 target with WM_CLASS and DIP window frame without AT-SPI2', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      target: {
        processName: 'gnome-terminal-server',
        pid: 4321,
        xid: '41943045',
        wmClass: ['gnome-terminal-server', 'Gnome-terminal'],
      },
      frame: { x: 1920, y: 0, width: 1200, height: 900 },
    }));
    const client = new LinuxTextInsertionClient(transport);
    const captured = await client.captureTarget({
      withFocusedFrame: true,
      physicalToDip: (rect) => ({ ...rect, x: rect.x / 2, width: rect.width / 2 }),
    });
    expect(captured).toEqual({
      target: {
        processName: 'gnome-terminal-server',
        bundleId: 'gnome-terminal-server',
        pid: 4321,
        xid: '41943045',
        wmClass: ['gnome-terminal-server', 'Gnome-terminal'],
      },
      frame: { x: 960, y: 0, width: 600, height: 900 },
    });
  });

  it('retries capture after helper exit, but never replays an ambiguous paste-verified', async () => {
    let calls = 0;
    const transport = createFakeTransport(async () => {
      calls += 1;
      if (calls === 1) throw new Error('helper exited');
      return { id: 2, ok: false, reason: 'no_active_window' };
    }, { aliveAfterError: false });

    const client = new LinuxTextInsertionClient(transport);
    await expect(
      client.pasteVerified({ processName: 'gedit', bundleId: 'gedit', pid: 100, xid: '12345' }),
    ).rejects.toThrow('helper exited');
    expect(calls).toBe(1);

    const captured = await client.captureTarget();
    expect(calls).toBe(2);
    expect(captured).toBeNull();
  });

  it('reports command_issued and paste shortcut returned by the X11 helper', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      outcome: 'command_issued',
      reason: 'xtest_paste_ok',
      commandIssued: true,
      shortcut: 'ctrl+shift+v',
      currentXid: '12345',
      currentPid: 100,
      currentProcessName: 'gnome-terminal-server',
    }));
    const client = new LinuxTextInsertionClient(transport);
    const result = await client.pasteVerified({
      processName: 'gnome-terminal-server',
      bundleId: 'gnome-terminal-server',
      pid: 100,
      xid: '12345',
    });
    expect(result).toEqual({
      ok: true,
      outcome: 'command_issued',
      reason: 'xtest_paste_ok',
      commandIssued: true,
      shortcut: 'ctrl+shift+v',
      currentXid: '12345',
      currentPid: 100,
      currentProcessName: 'gnome-terminal-server',
    });
  });

  it('restores focus only when target XID or PID is present', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      currentXid: '12345',
      currentPid: 100,
    }));
    const client = new LinuxTextInsertionClient(transport);
    expect(await client.restoreFocus(null)).toEqual({ ok: false, reason: 'missing_target' });
    expect(transport.sendMock).not.toHaveBeenCalled();

    const restored = await client.restoreFocus({
      processName: 'gedit',
      bundleId: 'gedit',
      pid: 100,
      xid: '12345',
    });
    expect(restored).toEqual({ ok: true, reason: undefined, currentXid: '12345', currentPid: 100 });
  });
});

describe('executeLinuxX11GuardedPaste', () => {
  const target = { processName: 'code', bundleId: 'code', pid: 123, xid: '41943045' };

  it('writes text, verifies readback, pastes via helper, and schedules delayed clipboard restore', async () => {
    let clipboardText = 'SENTINEL_BEFORE_PASTE';
    const restoreSync = vi.fn();
    const scheduleRestore = vi.fn();
    const pasteVerified = vi.fn(async () => ({
      ok: true,
      outcome: 'command_issued' as const,
      reason: 'xtest_paste_ok',
      commandIssued: true,
      shortcut: 'ctrl+v' as const,
      currentProcessName: 'code',
    }));

    const payload = '第一行中文\n\t第二行缩进';
    const result = await executeLinuxX11GuardedPaste({
      text: payload,
      target,
      client: { pasteVerified },
      clipboard: {
        writeText: (value) => { clipboardText = value; },
        readText: () => clipboardText,
        clear: () => { clipboardText = ''; },
      },
      captureSnapshot: () => ({ text: 'SENTINEL_BEFORE_PASTE' }),
      restoreSnapshotSync: restoreSync,
      scheduleSnapshotRestore: scheduleRestore,
    });

    expect(result).toEqual({ ok: true, currentProcessName: 'code', shortcut: 'ctrl+v' });
    expect(pasteVerified).toHaveBeenCalledWith(target);
    expect(restoreSync).not.toHaveBeenCalled();
    expect(scheduleRestore).toHaveBeenCalledWith({ text: 'SENTINEL_BEFORE_PASTE' }, payload);
  });

  it.each([
    {
      label: 'active window drifted before paste',
      outcome: 'target_changed' as const,
      reason: 'active_window_changed',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'physical modifiers held down',
      outcome: 'modifiers_held' as const,
      reason: 'physical_modifiers_held',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'X11 helper internal failure',
      outcome: 'failed' as const,
      reason: 'paste_keycode_unavailable',
      expectedCode: 'failed' as const,
    },
  ])('rolls back clipboard synchronously and aborts when $label', async ({ outcome, reason, expectedCode }) => {
    let clipboardText = 'SENTINEL_ORIGINAL';
    const restoreSync = vi.fn((snapshot: { text: string }, expected: string) => {
      if (clipboardText === expected) clipboardText = snapshot.text;
    });
    const scheduleRestore = vi.fn();

    const result = await executeLinuxX11GuardedPaste({
      text: '你好\n世界',
      target,
      client: {
        pasteVerified: vi.fn(async () => ({
          ok: false,
          outcome,
          reason,
          commandIssued: false,
        })),
      },
      clipboard: {
        writeText: (value) => { clipboardText = value; },
        readText: () => clipboardText,
        clear: () => { clipboardText = ''; },
      },
      captureSnapshot: () => ({ text: 'SENTINEL_ORIGINAL' }),
      restoreSnapshotSync: restoreSync,
      scheduleSnapshotRestore: scheduleRestore,
    });

    expect(result).toMatchObject({ ok: false, code: expectedCode, detail: reason });
    expect(restoreSync).toHaveBeenCalledTimes(1);
    expect(scheduleRestore).not.toHaveBeenCalled();
    expect(clipboardText).toBe('SENTINEL_ORIGINAL');
  });

  it('aborts without issuing paste when clipboard readback does not match', async () => {
    const pasteVerified = vi.fn();
    let cleared = false;
    const result = await executeLinuxX11GuardedPaste({
      text: 'dictated',
      target,
      client: { pasteVerified },
      clipboard: {
        writeText: () => undefined,
        readText: () => 'owned-by-other-app',
        clear: () => { cleared = true; },
      },
      captureSnapshot: () => null,
      restoreSnapshotSync: vi.fn(),
      scheduleSnapshotRestore: vi.fn(),
    });

    expect(result).toMatchObject({ ok: false, code: 'unavailable', detail: 'clipboard_readback_mismatch' });
    expect(pasteVerified).not.toHaveBeenCalled();
    expect(cleared).toBe(false);
  });

  it('fails closed without touching clipboard when target or text is missing', async () => {
    const pasteVerified = vi.fn();
    const writeText = vi.fn();
    const captureSnapshot = vi.fn();

    const missingTarget = await executeLinuxX11GuardedPaste({
      text: 'hello',
      target: null,
      client: { pasteVerified },
      clipboard: { writeText, readText: () => '', clear: vi.fn() },
      captureSnapshot,
      restoreSnapshotSync: vi.fn(),
      scheduleSnapshotRestore: vi.fn(),
    });
    expect(missingTarget).toMatchObject({ ok: false, code: 'unavailable', detail: 'missing_target' });

    const emptyText = await executeLinuxX11GuardedPaste({
      text: '',
      target,
      client: { pasteVerified },
      clipboard: { writeText, readText: () => '', clear: vi.fn() },
      captureSnapshot,
      restoreSnapshotSync: vi.fn(),
      scheduleSnapshotRestore: vi.fn(),
    });
    expect(emptyText).toMatchObject({ ok: false, code: 'failed', detail: 'empty_text' });

    expect(writeText).not.toHaveBeenCalled();
    expect(captureSnapshot).not.toHaveBeenCalled();
    expect(pasteVerified).not.toHaveBeenCalled();
  });
});

describe('PythonLinuxX11HelperTransport teardown', () => {
  function createMockChild() {
    const child = new EventEmitter() as EventEmitter & {
      stdin: { end: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
      stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
      stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
      killed: boolean;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdin = { end: vi.fn(), write: vi.fn() };
    child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
    child.killed = false;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = vi.fn((signal?: NodeJS.Signals) => {
      // Mirrors Node.js ChildProcess.kill(): child.killed flips true as soon as SIGTERM
      // is dispatched, even if the child traps/ignores SIGTERM and has not exited yet.
      child.killed = true;
      void signal;
      return true;
    });
    return child;
  }

  // Production entry: PythonLinuxX11HelperTransport.stop() -> teardownChild().
  // Basis: Node sets child.killed=true immediately on SIGTERM; escalating to SIGKILL after
  // 1500ms must check exitCode===null && signalCode===null so hung helpers are actually killed.
  // Gap: teardownChild previously guarded SIGKILL with !child.killed, making SIGKILL unreachable.
  // Minimal failing input: child ignores SIGTERM (killed=true, exitCode=null, signalCode=null).
  // Tier: unit (< 100ms, fake timers + mock ChildProcess, zero process spawn).
  it('escalates SIGTERM to SIGKILL when the child does not exit within 1500ms', async () => {
    vi.useFakeTimers();
    try {
      const child = createMockChild();
      const transport = new PythonLinuxX11HelperTransport(() => '/fake/helper.py', {
        resolvePythonBin: async () => '/usr/bin/python3',
        spawnProcess: (() => child as unknown as ChildProcessWithoutNullStreams) as never,
      });

      const starting = transport.start();
      await Promise.resolve();
      child.stdout.emit('data', '{"event":"ready"}\n');
      await starting;

      transport.stop();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
      expect(child.killed).toBe(true);

      await vi.advanceTimersByTimeAsync(1500);
      expect(child.kill).toHaveBeenCalledTimes(2);
      expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send SIGKILL when the child exits before the 1500ms grace timer', async () => {
    vi.useFakeTimers();
    try {
      const child = createMockChild();
      const transport = new PythonLinuxX11HelperTransport(() => '/fake/helper.py', {
        resolvePythonBin: async () => '/usr/bin/python3',
        spawnProcess: (() => child as unknown as ChildProcessWithoutNullStreams) as never,
      });

      const starting = transport.start();
      await Promise.resolve();
      child.stdout.emit('data', '{"event":"ready"}\n');
      await starting;

      transport.stop();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');

      child.signalCode = 'SIGTERM';
      child.emit('exit', null, 'SIGTERM');

      await vi.advanceTimersByTimeAsync(1500);
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
