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
  HYPRCTL_EXECUTABLE,
  LinuxHyprlandTextInsertionClient,
  buildHyprlandHelperEnv,
  buildHyprlandPasteKeyBatch,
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

/**
 * 依据：项 3 Tier A — Linux Hyprland Wayland 语音自动粘贴需通过固定路径 `/usr/bin/hyprctl activewindow -j`
 * 校验前台窗口身份，并通过仓内 `cindy-linux-desktop-input` 虚拟键盘注入 Ctrl+V / 终端 Ctrl+Shift+V，
 * 同时共用剪贴板快照守卫（焦点变化立即回滚，绝不误贴到切换后的窗口）。
 * 覆盖缺口：此前 Wayland 语音仅有剪贴板兜底（Tier B），没有 Hyprland 自动粘贴链路与单元测试。
 * 最小失败输入：Hyprland 环境下分别模拟正常应用、终端窗口、启动前/就绪后焦点切换及 helper 失败。
 * tier: unit。
 */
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
      OPENAI_API_KEY: 'sk-secret',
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

  it('re-verifies focus before and after helper ready, sends Ctrl+V/Ctrl+Shift+V, and closes stdin cleanly', async () => {
    const fake = createFakeInputHelper();
    const execHyprctl = vi.fn(async () =>
      JSON.stringify({
        address: '0xabcd',
        pid: 7777,
        class: 'foot',
        initialClass: 'foot',
      }),
    );
    const spawnProcess = vi.fn(() => fake.child);
    const client = new LinuxHyprlandTextInsertionClient({
      execHyprctl,
      resolveInputBinary: async () => '/opt/cindy/cindy-linux-desktop-input',
      spawnProcess,
      selfPid: 5555,
    });

    const pastePromise = client.pasteVerified({
      processName: 'foot',
      bundleId: 'foot',
      pid: 7777,
      hyprAddress: '0xabcd',
      wmClass: ['foot'],
    });

    await vi.waitFor(() => expect(spawnProcess).toHaveBeenCalledOnce());
    expect(spawnProcess).toHaveBeenCalledWith(
      '/opt/cindy/cindy-linux-desktop-input',
      [],
      expect.objectContaining({ stdio: ['pipe', 'pipe', 'pipe'] }),
    );

    fake.stdout.write('ready\n');
    await vi.waitFor(() => expect(fake.written).toHaveLength(1));
    expect(execHyprctl).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fake.written[0])).toEqual(buildHyprlandPasteKeyBatch('ctrl+shift+v'));

    fake.stdout.write('ok\n');
    const result = await pastePromise;
    expect(result).toEqual({
      ok: true,
      outcome: 'command_issued',
      commandIssued: true,
      shortcut: 'ctrl+shift+v',
      currentAddress: '0xabcd',
      currentPid: 7777,
      currentProcessName: 'foot',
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

    // Race case: matches before spawn, changes before helper emits ready.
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

  it('restores clipboard synchronously on focus mismatch and schedules delayed restore on success', async () => {
    let clipboardText = 'user prior clipboard';
    const restoreSync = vi.fn((snap: string) => {
      clipboardText = snap;
    });
    const scheduleRestore = vi.fn();

    const failRes = await executeLinuxHyprlandGuardedPaste({
      text: 'dictated text',
      target: { processName: 'code', bundleId: 'code', hyprAddress: '0x1' },
      client: {
        pasteVerified: async () => ({
          ok: false,
          outcome: 'target_changed',
          reason: 'hyprland_target_changed',
          commandIssued: false,
        }),
      },
      clipboard: {
        writeText: (value) => {
          clipboardText = value;
        },
        readText: () => clipboardText,
        clear: () => {
          clipboardText = '';
        },
      },
      captureSnapshot: () => clipboardText,
      restoreSnapshotSync: restoreSync,
      scheduleSnapshotRestore: scheduleRestore,
    });
    expect(failRes).toMatchObject({ ok: false, code: 'unavailable', detail: 'hyprland_target_changed' });
    expect(restoreSync).toHaveBeenCalledWith('user prior clipboard', 'dictated text');
    expect(clipboardText).toBe('user prior clipboard');
    expect(scheduleRestore).not.toHaveBeenCalled();

    const okRes = await executeLinuxHyprlandGuardedPaste({
      text: 'dictated text',
      target: { processName: 'code', bundleId: 'code', hyprAddress: '0x1' },
      client: {
        pasteVerified: async () => ({
          ok: true,
          outcome: 'command_issued',
          commandIssued: true,
          shortcut: 'ctrl+v',
          currentProcessName: 'code',
        }),
      },
      clipboard: {
        writeText: (value) => {
          clipboardText = value;
        },
        readText: () => clipboardText,
        clear: () => {
          clipboardText = '';
        },
      },
      captureSnapshot: () => clipboardText,
      restoreSnapshotSync: restoreSync,
      scheduleSnapshotRestore: scheduleRestore,
    });
    expect(okRes).toMatchObject({ ok: true, currentProcessName: 'code', shortcut: 'ctrl+v' });
    expect(scheduleRestore).toHaveBeenCalledWith('user prior clipboard', 'dictated text');
  });
});
