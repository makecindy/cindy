import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app', getPath: () => '/tmp/cindy-test' },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import {
  WaylandVoiceClipboard,
  type WaylandSystemClipboardSnapshot,
} from '../waylandClipboard.js';
import {
  HYPRCTL_EXECUTABLE,
  LinuxHyprlandTextInsertionClient,
  buildHyprlandHelperEnv,
  buildHyprlandPasteKeyBatch,
  CLIPBOARD_SNAPSHOT_UNSUPPORTED_DETAIL,
  executeLinuxHyprlandGuardedPaste,
  isHyprlandVoiceAutoPasteEnvironment,
  parseHyprlandActiveWindow,
  resolveHyprlandPasteShortcut,
} from '../linuxHyprlandTextInsertion.js';

function createFakeInputHelper() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  let stdinEnded = false;
  const origWrite = stdin.write.bind(stdin);
  stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    written.push(Buffer.from(chunk).toString('utf8'));
    return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stdin.write;
  const origEnd = stdin.end.bind(stdin);
  stdin.end = ((...rest: unknown[]) => {
    stdinEnded = true;
    return (origEnd as (...args: unknown[]) => PassThrough)(...rest);
  }) as typeof stdin.end;
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(() => {
      child.exitCode = 0;
    }),
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    raw: child,
    stdout,
    written,
    get stdinEnded() {
      return stdinEnded;
    },
  };
}

describe('linuxHyprlandTextInsertion', () => {
  it('gates Hyprland voice auto-paste strictly to Linux Wayland with HYPRLAND_INSTANCE_SIGNATURE', () => {
    expect(
      isHyprlandVoiceAutoPasteEnvironment('linux', {
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_SESSION_TYPE: 'wayland',
        HYPRLAND_INSTANCE_SIGNATURE: 'abc123',
      }),
    ).toBe(true);
    expect(
      isHyprlandVoiceAutoPasteEnvironment('linux', {
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_SESSION_TYPE: 'wayland',
      }),
    ).toBe(false);
    expect(
      isHyprlandVoiceAutoPasteEnvironment('linux', {
        DISPLAY: ':0',
        XDG_SESSION_TYPE: 'x11',
        HYPRLAND_INSTANCE_SIGNATURE: 'stale',
      }),
    ).toBe(false);
    expect(
      isHyprlandVoiceAutoPasteEnvironment('darwin', {
        WAYLAND_DISPLAY: 'wayland-1',
        HYPRLAND_INSTANCE_SIGNATURE: 'abc123',
      }),
    ).toBe(false);
  });

  it('builds a minimal helper env without PATH or secrets', () => {
    const env = buildHyprlandHelperEnv({
      PATH: '/tmp/evil:/usr/bin',
      OPENAI_API_KEY: 'fake-openai-key-must-not-leak',
      WAYLAND_DISPLAY: 'wayland-1',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'wayland',
      HYPRLAND_INSTANCE_SIGNATURE: 'sig-1',
      HOME: '/home/user',
    });
    expect(env).toEqual({
      WAYLAND_DISPLAY: 'wayland-1',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_SESSION_TYPE: 'wayland',
      HYPRLAND_INSTANCE_SIGNATURE: 'sig-1',
      HOME: '/home/user',
    });
  });

  it('parses hyprctl activewindow JSON and selects Ctrl+Shift+V for terminals', () => {
    expect(parseHyprlandActiveWindow('{}')).toBeNull();
    expect(parseHyprlandActiveWindow('not-json')).toBeNull();
    const win = parseHyprlandActiveWindow(
      JSON.stringify({
        address: '0x55a1b2c3',
        pid: 4242,
        class: 'kitty',
        initialClass: 'kitty',
        at: [100, 200],
        size: [900, 600],
      }),
    );
    expect(win).toEqual({
      address: '0x55a1b2c3',
      pid: 4242,
      windowClass: 'kitty',
      initialClass: 'kitty',
      frame: { x: 100, y: 200, width: 900, height: 600 },
    });
    expect(resolveHyprlandPasteShortcut(['kitty'])).toBe('ctrl+shift+v');
    expect(resolveHyprlandPasteShortcut(['foot'])).toBe('ctrl+shift+v');
    expect(resolveHyprlandPasteShortcut(['com.mitchellh.ghostty'])).toBe('ctrl+shift+v');
    expect(resolveHyprlandPasteShortcut(['firefox'])).toBe('ctrl+v');
    expect(buildHyprlandPasteKeyBatch('ctrl+v')).toEqual([
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'KeyV', down: true },
      { kind: 'key', code: 'KeyV', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ]);
    expect(buildHyprlandPasteKeyBatch('ctrl+shift+v')).toEqual([
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'KeyV', down: true },
      { kind: 'key', code: 'KeyV', down: false },
      { kind: 'key', code: 'ShiftLeft', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ]);
  });

  it('captures active window via fixed /usr/bin/hyprctl and skips self PID', async () => {
    const execHyprctl = vi.fn(async () =>
      JSON.stringify({
        address: '0x1001',
        pid: 9876,
        class: 'code',
        initialClass: 'Code',
        at: [10, 20],
        size: [1200, 800],
      }),
    );
    const client = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      selfPid: 5555,
    });
    const captured = await client.captureTarget({ withFocusedFrame: true });
    expect(execHyprctl).toHaveBeenCalledWith(HYPRCTL_EXECUTABLE, ['activewindow', '-j']);
    expect(captured).toEqual({
      target: {
        processName: 'code',
        bundleId: 'code',
        pid: 9876,
        hyprAddress: '0x1001',
        wmClass: ['code', 'Code'],
      },
      frame: { x: 10, y: 20, width: 1200, height: 800 },
    });

    execHyprctl.mockResolvedValueOnce(
      JSON.stringify({ address: '0x2002', pid: 5555, class: 'cindy' }),
    );
    await expect(client.captureTarget()).resolves.toBeNull();
  });

  it.each([
    { windowClass: 'foot', initialClass: 'foot', captured: 'foot', shortcut: 'ctrl+shift+v' },
    { windowClass: 'org.gnome.Ptyxis', initialClass: 'unknown', captured: 'unknown', shortcut: 'ctrl+shift+v' },
    { windowClass: 'unknown', initialClass: '  PtYxIs  ', captured: 'unknown', shortcut: 'ctrl+shift+v' },
    { windowClass: 'unknown', initialClass: 'unknown', captured: 'org.gnome.Ptyxis', shortcut: 'ctrl+shift+v' },
    { windowClass: 'org.gnome.Ptyxis.Editor', initialClass: 'editor', captured: 'editor', shortcut: 'ctrl+v' },
    { windowClass: 'kwrite', initialClass: 'kwrite', captured: 'kwrite', shortcut: 'ctrl+v' },
  ] as const)('rechecks focus, sends $shortcut for $windowClass / $initialClass and closes stdin', async (testCase) => {
    const { windowClass, initialClass, captured, shortcut } = testCase;
    const fake = createFakeInputHelper();
    const execHyprctl = vi.fn(async () =>
      JSON.stringify({
        address: '0xabcd',
        pid: 7777,
        class: windowClass,
        initialClass,
      }),
    );
    const spawnProcess = vi.fn(() => {
      fake.child.stdin.once('data', () => fake.stdout.write('ok\n'));
      fake.stdout.write('ready\n');
      return fake.child;
    });
    const client = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      resolveInputBinary: async () => '/opt/cindy/cindy-linux-desktop-input',
      spawnProcess,
      selfPid: 5555,
    });

    const result = await client.pasteVerified({
      processName: captured,
      bundleId: captured,
      pid: 7777,
      hyprAddress: '0xabcd',
      wmClass: [captured],
    });

    expect(spawnProcess).toHaveBeenCalledOnce();
    expect(spawnProcess).toHaveBeenCalledWith(
      '/opt/cindy/cindy-linux-desktop-input',
      [],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );

    expect(fake.written).toHaveLength(1);
    expect(execHyprctl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fake.written[0])).toEqual(buildHyprlandPasteKeyBatch(shortcut));

    expect(result).toEqual({
      ok: true,
      outcome: 'command_issued',
      commandIssued: true,
      shortcut,
      currentAddress: '0xabcd',
      currentPid: 7777,
      currentProcessName: windowClass,
    });
    expect(fake.stdinEnded).toBe(true);
  });

  it('aborts without spawning helper when focus changes before paste, and without sending keys if focus changes during ready', async () => {
    const spawnProcess = vi.fn();
    const execHyprctl = vi.fn(async () =>
      JSON.stringify({ address: '0xother', pid: 9999, class: 'firefox' }),
    );
    const client1 = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      resolveInputBinary: async () => '/opt/cindy-linux-desktop-input',
      spawnProcess,
      selfPid: 5555,
    });

    const res1 = await client1.pasteVerified({
      processName: 'code',
      bundleId: 'code',
      pid: 7777,
      hyprAddress: '0xoriginal',
    });
    expect(res1).toMatchObject({ ok: false, outcome: 'target_changed', commandIssued: false });
    expect(spawnProcess).not.toHaveBeenCalled();

    const fake = createFakeInputHelper();
    const execHyprctlRace = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify({ address: '0xoriginal', pid: 7777, class: 'code' }))
      .mockResolvedValueOnce(JSON.stringify({ address: '0xswitched', pid: 8888, class: 'slack' }));
    const spawnRace = vi.fn(() => fake.child);
    const client2 = new LinuxHyprlandTextInsertionClient({
      execHyprctl: execHyprctlRace,
      resolveInputBinary: async () => '/opt/cindy-linux-desktop-input',
      spawnProcess: spawnRace,
      selfPid: 5555,
    });

    const p2 = client2.pasteVerified({
      processName: 'code',
      bundleId: 'code',
      pid: 7777,
      hyprAddress: '0xoriginal',
    });
    await vi.waitFor(() => expect(spawnRace).toHaveBeenCalledOnce());
    fake.stdout.write('ready\n');
    const res2 = await p2;
    expect(res2).toMatchObject({ ok: false, outcome: 'target_changed', commandIssued: false });
    expect(fake.written).toEqual([]);
    expect(fake.stdinEnded).toBe(true);
  });

  it('never sends paste keys or reports success when Electron in-process readback matches but system clipboard still holds OLD-CLIP', async () => {
    let electronInProcess = 'OLD-CLIP';
    const systemClipboard = 'OLD-CLIP';
    const pasteVerified = vi.fn(async () => ({
      ok: true,
      outcome: 'command_issued' as const,
      commandIssued: true,
      shortcut: 'ctrl+v' as const,
      currentProcessName: 'kwrite',
    }));
    const beforePaste = vi.fn(async () => {});
    const scheduleRestore = vi.fn();
    const waylandClipboard = new WaylandVoiceClipboard({
      hasWlPaste: () => true,
      resolveBinary: async () => {
        throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
      },
      spawnWriter: vi.fn(),
      readSnapshot: async () => ({
        formats: ['text/plain;charset=utf-8'],
        content: { text: systemClipboard },
      }),
      readTypes: async () => ['text/plain;charset=utf-8'],
      readMimeBuffer: async () => Buffer.from(systemClipboard, 'utf8'),
      electronWriteText: (value) => {
        electronInProcess = value;
      },
    });
    electronInProcess = 'recognized speech';

    const result = await executeLinuxHyprlandGuardedPaste({
      text: 'recognized speech',
      target: { processName: 'kwrite', bundleId: 'kwrite', hyprAddress: '0x1' },
      client: { pasteVerified },
      clipboard: waylandClipboard,
      beforePaste,
      scheduleSnapshotRestore: scheduleRestore,
    });

    expect(electronInProcess).toBe('recognized speech');
    expect(result.ok).toBe(false);
    expect(pasteVerified).not.toHaveBeenCalled();
    expect(beforePaste).not.toHaveBeenCalled();
    expect(scheduleRestore).not.toHaveBeenCalled();
  });

  it.each(['unsupported_format', 'incomplete_snapshot', 'snapshot_read_failed'])(
    'leaves an unrestorable clipboard (%s) untouched and skips automatic input',
    async (reason) => {
      const clipboardPort = {
        captureSystemSnapshot: vi.fn(async () => ({ kind: 'unsupported' as const, reason })),
        writeAndVerifyText: vi.fn(async () => ({ ok: true as const, verified: true as const, backend: 'data-control' as const })),
        restoreSystemSnapshot: vi.fn(async () => 'restored' as const),
      };
      const pasteVerified = vi.fn();
      const beforePaste = vi.fn(async () => {});
      const scheduleRestore = vi.fn();

      const result = await executeLinuxHyprlandGuardedPaste({
        text: 'dictated text',
        target: { processName: 'kwrite', bundleId: 'kwrite', hyprAddress: '0x1' },
        client: { pasteVerified },
        clipboard: clipboardPort,
        beforePaste,
        scheduleSnapshotRestore: scheduleRestore,
      });

      expect(result).toMatchObject({
        ok: false,
        code: 'unavailable',
        detail: CLIPBOARD_SNAPSHOT_UNSUPPORTED_DETAIL,
      });
      expect(clipboardPort.writeAndVerifyText).not.toHaveBeenCalled();
      expect(clipboardPort.restoreSystemSnapshot).not.toHaveBeenCalled();
      expect(beforePaste).not.toHaveBeenCalled();
      expect(pasteVerified).not.toHaveBeenCalled();
      expect(scheduleRestore).not.toHaveBeenCalled();
    },
  );

  it('verifies system clipboard before hiding overlay and pasting, restores on focus mismatch, and schedules delayed system restore on success', async () => {
    const order: string[] = [];
    const snapshot: WaylandSystemClipboardSnapshot = {
      kind: 'native',
      content: { text: 'OLD-CLIP' },
    };
    const restoreSystemSnapshot = vi.fn(async () => 'restored' as const);
    const scheduleRestore = vi.fn();
    const clipboardPort = {
      captureSystemSnapshot: vi.fn(async () => {
        order.push('capture');
        return snapshot;
      }),
      writeAndVerifyText: vi.fn(async () => {
        order.push('write-verify');
        return { ok: true as const, verified: true as const, backend: 'data-control' as const };
      }),
      restoreSystemSnapshot,
    };

    const failRes = await executeLinuxHyprlandGuardedPaste({
      text: 'dictated text',
      target: { processName: 'code', bundleId: 'code', hyprAddress: '0x1' },
      client: {
        pasteVerified: async () => {
          order.push('paste-fail');
          return {
            ok: false,
            outcome: 'target_changed',
            reason: 'hyprland_target_changed',
            commandIssued: false,
          };
        },
      },
      clipboard: clipboardPort,
      beforePaste: async () => {
        order.push('hide-overlay');
      },
      scheduleSnapshotRestore: scheduleRestore,
    });
    expect(failRes).toMatchObject({ ok: false, code: 'unavailable', detail: 'hyprland_target_changed' });
    expect(order).toEqual(['capture', 'write-verify', 'hide-overlay', 'paste-fail']);
    expect(restoreSystemSnapshot).toHaveBeenCalledWith(snapshot, 'dictated text');
    expect(scheduleRestore).not.toHaveBeenCalled();

    order.length = 0;
    restoreSystemSnapshot.mockClear();
    const okRes = await executeLinuxHyprlandGuardedPaste({
      text: 'dictated text',
      target: { processName: 'code', bundleId: 'code', hyprAddress: '0x1' },
      client: {
        pasteVerified: async () => {
          order.push('paste-ok');
          return {
            ok: true,
            outcome: 'command_issued',
            commandIssued: true,
            shortcut: 'ctrl+v',
            currentProcessName: 'code',
          };
        },
      },
      clipboard: clipboardPort,
      beforePaste: async () => {
        order.push('hide-overlay');
      },
      scheduleSnapshotRestore: scheduleRestore,
    });
    expect(okRes).toMatchObject({ ok: true, currentProcessName: 'code', shortcut: 'ctrl+v' });
    expect(order).toEqual(['capture', 'write-verify', 'hide-overlay', 'paste-ok']);
    expect(scheduleRestore).toHaveBeenCalledWith(snapshot, 'dictated text');
  });

  it('waits briefly for focus to return from Cindy overlay PID after hiding before check #1', async () => {
    const fake = createFakeInputHelper();
    const execHyprctl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify({ address: '0xself', pid: 5555, class: 'cindy', mapped: true, hidden: false }))
      .mockResolvedValueOnce(JSON.stringify({ address: '0xtarget', pid: 7777, class: 'kwrite', mapped: true, hidden: false }))
      .mockResolvedValueOnce(JSON.stringify({ address: '0xtarget', pid: 7777, class: 'kwrite', mapped: true, hidden: false }));
    const spawnProcess = vi.fn(() => fake.child);
    const client = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      resolveInputBinary: async () => '/opt/cindy/cindy-linux-desktop-input',
      spawnProcess,
      selfPid: 5555,
      focusReturnWaitMs: 200,
      focusReturnPollMs: 1,
    });
    const pastePromise = client.pasteVerified({
      processName: 'kwrite',
      bundleId: 'kwrite',
      pid: 7777,
      hyprAddress: '0xtarget',
    });
    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());
    fake.stdout.write('ready\n');
    await vi.waitFor(() => expect(fake.written).toHaveLength(1));
    fake.stdout.write('ok\n');
    const result = await pastePromise;
    expect(result).toMatchObject({ ok: true, outcome: 'command_issued', shortcut: 'ctrl+v' });
    expect(execHyprctl).toHaveBeenCalledTimes(3);
  });

  it('handles Hyprland 0.56 activewindow fields (xwayland, mapped, hidden, hex address casing, 0x0) and desktop gating', () => {
    const xwaylandWin = parseHyprlandActiveWindow(
      JSON.stringify({
        address: '0x55A1B2C3',
        pid: 4242,
        class: 'Code',
        initialClass: 'Code',
        xwayland: true,
        mapped: true,
        hidden: false,
        at: [0, 0],
        size: [1920, 1080],
      }),
    );
    expect(xwaylandWin).toEqual({
      address: '0x55a1b2c3',
      pid: 4242,
      windowClass: 'Code',
      initialClass: 'Code',
      xwayland: true,
      mapped: true,
      hidden: false,
      frame: { x: 0, y: 0, width: 1920, height: 1080 },
    });
    expect(
      parseHyprlandActiveWindow(
        JSON.stringify({ address: '0x0', pid: 10, class: 'kitty', mapped: true, hidden: false }),
      ),
    ).toBeNull();
    expect(
      parseHyprlandActiveWindow(
        JSON.stringify({ address: '0x55a1', pid: 10, class: 'kitty', mapped: false, hidden: false }),
      ),
    ).toBeNull();
    expect(
      parseHyprlandActiveWindow(
        JSON.stringify({ address: '0x55a1', pid: 10, class: 'kitty', mapped: true, hidden: true }),
      ),
    ).toBeNull();

    expect(
      isHyprlandVoiceAutoPasteEnvironment('linux', {
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_SESSION_TYPE: 'wayland',
        XDG_CURRENT_DESKTOP: 'KDE',
        HYPRLAND_INSTANCE_SIGNATURE: 'stale-sig',
      }),
    ).toBe(false);
    expect(
      isHyprlandVoiceAutoPasteEnvironment('linux', {
        WAYLAND_SOCKET: '3',
        XDG_CURRENT_DESKTOP: 'Hyprland:wlroots',
        HYPRLAND_INSTANCE_SIGNATURE: 'live-sig',
      }),
    ).toBe(true);
    expect(
      buildHyprlandHelperEnv({
        WAYLAND_SOCKET: '3',
        HYPRLAND_INSTANCE_SIGNATURE: 'live-sig',
        PATH: '/tmp/bad',
      }),
    ).toEqual({
      WAYLAND_SOCKET: '3',
      HYPRLAND_INSTANCE_SIGNATURE: 'live-sig',
    });
  });

  it('pins focus identity from check #1 even when target is null and rejects PID mismatch on check #2', async () => {
    const fake1 = createFakeInputHelper();
    const execHyprctlNullTarget = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(
        JSON.stringify({ address: '0xaaa1', pid: 1001, class: 'firefox', mapped: true, hidden: false }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ address: '0xbbb2', pid: 2002, class: 'slack', mapped: true, hidden: false }),
      );
    const client1 = new LinuxHyprlandTextInsertionClient({
      execHyprctl: execHyprctlNullTarget,
      resolveInputBinary: async () => '/opt/cindy/cindy-linux-desktop-input',
      spawnProcess: () => fake1.child,
      selfPid: 5555,
    });
    const p1 = client1.pasteVerified(null);
    await vi.waitFor(() => expect(execHyprctlNullTarget).toHaveBeenCalledTimes(1));
    fake1.stdout.write('ready\n');
    const r1 = await p1;
    expect(r1).toMatchObject({ ok: false, outcome: 'target_changed', commandIssued: false });
    expect(fake1.written).toEqual([]);

    const fake2 = createFakeInputHelper();
    const execHyprctlPidDrift = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(
        JSON.stringify({ address: '0xAAAA', pid: 7777, class: 'code', mapped: true, hidden: false }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ address: '0xaaaa', pid: 8888, class: 'code', mapped: true, hidden: false }),
      );
    const client2 = new LinuxHyprlandTextInsertionClient({
      execHyprctl: execHyprctlPidDrift,
      resolveInputBinary: async () => '/opt/cindy/cindy-linux-desktop-input',
      spawnProcess: () => fake2.child,
      selfPid: 5555,
    });
    const p2 = client2.pasteVerified({
      processName: 'code',
      bundleId: 'code',
      pid: 7777,
      hyprAddress: '0xaaaa',
    });
    await vi.waitFor(() => expect(execHyprctlPidDrift).toHaveBeenCalledTimes(1));
    fake2.stdout.write('ready\n');
    const r2 = await p2;
    expect(r2).toMatchObject({ ok: false, outcome: 'target_changed', commandIssued: false });
    expect(fake2.written).toEqual([]);
  });

  it('falls back from /usr/bin/hyprctl to /usr/local/bin/hyprctl only on ENOENT and rolls back clipboard on helper failure', async () => {
    const enoent = Object.assign(new Error('spawn /usr/bin/hyprctl ENOENT'), { code: 'ENOENT' });
    const execHyprctl = vi
      .fn<(executable: string, args: string[]) => Promise<string>>()
      .mockRejectedValueOnce(enoent)
      .mockResolvedValueOnce(
        JSON.stringify({ address: '0x9999', pid: 3333, class: 'kitty', mapped: true, hidden: false }),
      );
    const client = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      selfPid: 5555,
    });
    const captured = await client.captureTarget();
    expect(captured?.target.hyprAddress).toBe('0x9999');
    expect(execHyprctl).toHaveBeenNthCalledWith(1, '/usr/bin/hyprctl', ['activewindow', '-j']);
    expect(execHyprctl).toHaveBeenNthCalledWith(2, '/usr/local/bin/hyprctl', ['activewindow', '-j']);

    const snapshot: WaylandSystemClipboardSnapshot = {
      kind: 'native',
      content: { text: 'original clipboard' },
    };
    const restoreSystemSnapshot = vi.fn(async () => 'restored' as const);
    const failRes = await executeLinuxHyprlandGuardedPaste({
      text: 'new speech',
      target: { processName: 'kitty', bundleId: 'kitty', hyprAddress: '0x9999' },
      client: {
        pasteVerified: async () => ({
          ok: false,
          outcome: 'failed',
          reason: 'cindy-linux-desktop-input timed out waiting for ok',
          commandIssued: false,
        }),
      },
      clipboard: {
        captureSystemSnapshot: async () => snapshot,
        writeAndVerifyText: async () => ({
          ok: true as const,
          verified: true as const,
          backend: 'data-control' as const,
        }),
        restoreSystemSnapshot,
      },
      scheduleSnapshotRestore: vi.fn(),
    });
    expect(failRes).toMatchObject({ ok: false, code: 'failed' });
    expect(restoreSystemSnapshot).toHaveBeenCalledWith(snapshot, 'new speech');
  });
});
