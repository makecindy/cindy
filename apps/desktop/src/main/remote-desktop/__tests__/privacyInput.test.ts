import { EventEmitter } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import {
  formatLinuxX11MaskWindowArgs,
  readLinuxX11PrivacyInputSupport,
  resolveLinuxX11PrivacyInputScript,
  watchAwayGuardInput,
  watchPrivacyInput,
} from '../privacyInput';
import { isSystemLockShortcutHeld } from '../systemLockShortcut';

vi.mock('../inputHost', () => ({ resolveDesktopInputBinary: vi.fn() }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, closeSync: vi.fn(fs.closeSync) };
});
const platform = process.platform;
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { value: platform });
});
function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: { resume() {} },
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), writableLength: 0 }),
    kill: vi.fn(),
  });
  const local = vi.fn();
  const failed = vi.fn();
  const runtime = {
    resolveBinary: async () => '/helper',
    spawn: () => child as unknown as ChildProcessWithoutNullStreams,
  };
  const line = (text: string) => child.stdout.emit('data', Buffer.from(text));
  return { child, local, failed, runtime, line };
}

it('requires a fresh Windows acknowledgement for the exact local handle set and monitors it', async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('ready\n');
  const monitor = await starting;
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(0x12345678n);
  expect(await monitor.verifyCoverage!([])).toBe(false);
  expect(await monitor.verifyCoverage!([Buffer.alloc(4)])).toBe(false);
  expect(await monitor.verifyCoverage!([handle, handle])).toBe(false);
  expect(f.child.stdin.write).not.toHaveBeenCalled();
  const verified = monitor.verifyCoverage!([handle, Buffer.from([7, 0, 0, 0])]);
  expect(f.child.stdin.write).toHaveBeenLastCalledWith(`cover ${process.pid} 305419896,7\n`);
  f.line('cov');
  f.line('ered\n');
  expect(await verified).toBe(true);
  await vi.advanceTimersByTimeAsync(2100);
  f.line('guarded\n');
  await vi.advanceTimersByTimeAsync(2100);
  expect(f.failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.failed).toHaveBeenCalledOnce();
  f.child.emit('exit');
  f.child.emit('close');
  expect(f.failed).toHaveBeenCalledOnce();
});

it.each(['exit', 'timeout', 'old', 'incomplete', 'duplicate', 'lost'] as const)(
  'does not confirm Windows coverage on %s', async (reason) => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const f = fixture();
    const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
    await Promise.resolve();
    f.line('ready\n');
    const monitor = await starting;
    const checked = monitor.verifyCoverage!([Buffer.from([1, 0, 0, 0])]);
    const result = checked.catch(() => false);
    if (reason === 'old') f.line('ready\n');
    if (reason === 'exit') f.child.emit('exit');
    if (reason === 'incomplete') f.line('cover');
    if (reason === 'duplicate') f.line('covered\ncovered\n');
    if (reason === 'lost') {
      f.line('covered\n');
      f.child.emit('exit');
    }
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toBe(false);
    expect(f.failed).toHaveBeenCalledOnce();
    if (reason === 'timeout') await expect(checked).rejects.toThrow('DESKTOP_PRIVACY_TIMEOUT');
    f.child.emit('close');
  },
);

it('requires native acknowledgement and parses split status words without exposing event data', async () => {
  const f = fixture();
  const pointer = vi.fn();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime, pointer);
  await Promise.resolve();
  f.line('rea');
  f.line('dy\n');
  const monitor = await starting;
  f.line('pointer\n');
  expect(pointer).toHaveBeenCalledOnce();
  expect(f.local).not.toHaveBeenCalled();
  f.line('local-in');
  f.line('put\n');
  expect(f.local).toHaveBeenCalledExactlyOnceWith();
  let confirmed = false;
  const confirming = monitor.confirm().then(() => {
    confirmed = true;
  });
  await Promise.resolve();
  expect(confirmed).toBe(false);
  expect(f.child.stdin.write).toHaveBeenLastCalledWith('confirm\n');
  f.line('confirmed\n');
  await confirming;
  const resuming = monitor.resume();
  f.line('ready\n');
  await resuming;
  monitor.stop();
  f.child.emit('exit');
  f.line('local-input\n');
  expect(f.local).toHaveBeenCalledOnce();
  expect(f.failed).not.toHaveBeenCalled();
});

it.each(['exit', 'timeout', 'oversized'])(
  'fails closed on %s during confirmation',
  async (mode) => {
    vi.useFakeTimers();
    const f = fixture();
    const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
    await Promise.resolve();
    f.line('ready\n');
    const monitor = await starting;
    const checking = expect(monitor.confirm()).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    if (mode === 'exit') f.child.emit('exit');
    else if (mode === 'oversized') f.line('a'.repeat(1025));
    else await vi.advanceTimersByTimeAsync(5000);
    await checking;
    expect(f.failed).toHaveBeenCalledOnce();
    expect(f.child.stdin.end).toHaveBeenCalledOnce();
    monitor.stop();
  },
);

it('waits for actual process close after EOF or fallback kill, including repeated stop', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('ready\n');
  const monitor = await starting;
  let closed = false;
  const stopping = monitor.stop();
  expect(monitor.stop()).toBe(stopping);
  void stopping.then(() => {
    closed = true;
  });
  expect(f.child.stdin.end).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.child.kill).toHaveBeenCalledOnce();
  expect(closed).toBe(false);
  f.child.emit('exit');
  await Promise.resolve();
  expect(closed).toBe(false);
  f.child.emit('close');
  await stopping;
  expect(closed).toBe(true);
  expect(f.failed).not.toHaveBeenCalled();
});

it.each([
  ['lock', 'locked', true, undefined],
  ['lock', 'lock-failed timeout', false, 'timeout'],
  ['lock', 'lock-failed', false, 'unknown'],
  ['lock', 'error', false, 'unconfirmed'],
  ['release', 'released', false, undefined],
] as const)('away guard %s reports %s as locked=%s', async (command, reply, locked, failure) => {
  const f = fixture();
  Object.assign(f.child.stdin, { writable: true });
  const ended = vi.fn();
  const starting = watchAwayGuardInput(ended, undefined, f.runtime);
  await Promise.resolve();
  f.line(process.platform === 'win32' ? 'away-ready\n' : 'ready\n');
  const monitor = await starting;
  const finishing = command === 'lock' ? monitor.lock() : monitor.stop().then(() => false);
  expect(f.child.stdin.write).toHaveBeenLastCalledWith(`${command}\n`);
  f.line(`${reply}\n`);
  if (!locked) f.child.emit('close');
  await expect(finishing).resolves.toBe(locked);
  if (failure) expect(ended).toHaveBeenCalledExactlyOnceWith(locked, failure);
  else expect(ended).toHaveBeenCalledExactlyOnceWith(locked);
  await monitor.stop();
  f.child.emit('close');
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(ended).toHaveBeenCalledOnce();
});

it.each(['ready', 'away-ready'])('Windows away startup requires its own acknowledgement: %s', async (word) => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const f = fixture();
  Object.assign(f.child.stdin, { writable: true });
  f.child.kill.mockImplementation(() => { f.child.emit('close'); });
  const starting = watchAwayGuardInput(vi.fn(), undefined, f.runtime);
  const rejected = word === 'ready'
    ? expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE') : undefined;
  await Promise.resolve();
  f.line(`${word}\n`);
  if (rejected) {
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(f.child.kill).toHaveBeenCalledOnce();
  } else {
    const monitor = await starting;
    const stopping = monitor.stop();
    f.child.emit('close');
    await stopping;
    expect(f.child.kill).not.toHaveBeenCalled();
  }
});

it('keeps Windows away helper alive when lock confirmation times out', async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const f = fixture();
  const starting = watchAwayGuardInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('away-ready\n');
  const monitor = await starting;
  const locking = monitor.lock();
  await vi.advanceTimersByTimeAsync(8000);
  expect(await locking).toBe(false);
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(f.local).not.toHaveBeenCalled();
  f.line('locked\n');
  expect(f.local).toHaveBeenCalledWith(true);
  f.child.emit('close');
});
it.each(['locked', 'lock-failed', 'lock-failed timeout', 'released', ''])(
  'does not publish an away guard that reports %s during startup',
  async (reply) => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const f = fixture();
    const ended = vi.fn();
    const starting = watchAwayGuardInput(ended, undefined, f.runtime);
    const rejected = expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
    await Promise.resolve();
    f.line(`ready\n${reply}\n`);
    if (reply) await Promise.resolve();
    f.child.emit('close');
    await rejected;
    expect(ended).not.toHaveBeenCalled();
  },
);

it('accepts a macOS watchdog lock after a stall and stops pinging without restarting the tap', async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const f = fixture();
  Object.assign(f.child.stdin, { writable: true });
  const ended = vi.fn();
  const reason = vi.fn();
  const starting = watchAwayGuardInput(ended, reason, f.runtime);
  await Promise.resolve();
  f.line('ready\n');
  const monitor = await starting;
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.stdin.write).toHaveBeenCalledTimes(2);
  expect(f.child.stdin.write).toHaveBeenLastCalledWith('ping\n');
  f.line('reason main-timeout\n');
  expect(reason).toHaveBeenCalledWith('main-timeout');
  expect(ended).not.toHaveBeenCalled();
  f.line('locked\n');
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.child.stdin.write).toHaveBeenCalledTimes(2);
  await monitor.stop();
  f.child.emit('close');
  await Promise.resolve();
  expect(ended).toHaveBeenCalledExactlyOnceWith(true);
  expect(isSystemLockShortcutHeld()).toBe(false);
});

it('keeps the macOS permission denial when the away helper closes before ready', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const f = fixture();
  const starting = watchAwayGuardInput(f.local, undefined, f.runtime);
  await Promise.resolve();
  f.line('permission\n');
  f.child.emit('close');
  await expect(starting).rejects.toThrow('DESKTOP_ACCESSIBILITY_REQUIRED');
});

it('resolves the Linux X11 privacy input script and probes XInput2 readiness fail-closed', async () => {
  expect(
    resolveLinuxX11PrivacyInputScript({ isPackaged: false, appPath: '/app' }),
  ).toBe(path.join('/app', 'native', 'remote-desktop', 'linux-x11-privacy-input.py'));
  expect(
    resolveLinuxX11PrivacyInputScript({ isPackaged: true, resourcesPath: '/opt/cindy/resources' }),
  ).toBe(path.join('/opt/cindy/resources', 'tools', 'remote-desktop', 'linux-x11-privacy-input.py'));

  const prevDisplay = process.env.DISPLAY;
  const prevWayland = process.env.WAYLAND_DISPLAY;
  const prevSession = process.env.XDG_SESSION_TYPE;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.DISPLAY = ':0';
    process.env.XDG_SESSION_TYPE = 'wayland';
    process.env.WAYLAND_DISPLAY = 'wayland-0';
    const probe = vi.fn(async () => 'ready\n');
    await expect(readLinuxX11PrivacyInputSupport(probe)).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();

    process.env.XDG_SESSION_TYPE = 'x11';
    delete process.env.WAYLAND_DISPLAY;
    probe.mockResolvedValueOnce('error\n');
    await expect(readLinuxX11PrivacyInputSupport(probe)).resolves.toBe(false);
    probe.mockResolvedValueOnce('ready\n');
    await expect(readLinuxX11PrivacyInputSupport(probe)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    if (prevDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = prevDisplay;
    if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = prevWayland;
    if (prevSession === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = prevSession;
  }
});

it('formats validated 32-bit X11 mask window IDs for the privacy helper and ignores invalid IDs', () => {
  expect(formatLinuxX11MaskWindowArgs([])).toEqual([]);
  expect(formatLinuxX11MaskWindowArgs([0, -1, 1.5, 0x1_0000_0000])).toEqual([]);
  expect(formatLinuxX11MaskWindowArgs([41943041, 41943050, 41943041])).toEqual([
    '--mask-windows',
    '41943041,41943050',
  ]);
});

it.each([false, true])('closes the macOS lock signal writer after spawn, failure=%s', async (fail) => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const f = fixture();
  const closeWriter = vi.mocked(closeSync).mockClear();
  const writeFd = openSync(devNull, 'w');
  const watchLock = vi.fn(() => true);
  const spawn = vi.fn(() => {
    if (fail) throw new Error('spawn failure');
    return f.runtime.spawn();
  });
  const starting = watchAwayGuardInput(vi.fn(), undefined, {
    ...f.runtime,
    openSignal: () => ({ writeFd, watchLock }),
    spawn,
  });
  const outcome = starting.then(monitor => ({ monitor }), error => ({ error }));
  await Promise.resolve();
  expect(spawn).toHaveBeenCalledWith('/helper', writeFd);
  expect(closeWriter).toHaveBeenCalledExactlyOnceWith(writeFd);
  expect(closeWriter).toHaveReturnedTimes(1);
  expect(isSystemLockShortcutHeld()).toBe(!fail);
  if (fail) {
    expect(await outcome).toEqual({ error: new Error('spawn failure') });
  } else {
    f.line('ready\n');
    const monitor = await starting;
    expect(monitor.watchLock).toBe(watchLock);
    f.child.emit('close');
  }
  expect(isSystemLockShortcutHeld()).toBe(false);
});

it('releases the macOS system lock shortcut while the away guard helper is alive', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const f = fixture();
  expect(isSystemLockShortcutHeld()).toBe(false);
  const starting = watchAwayGuardInput(vi.fn(), undefined, f.runtime);
  await Promise.resolve();
  expect(isSystemLockShortcutHeld()).toBe(true);
  f.line('ready\n');
  await starting;
  expect(isSystemLockShortcutHeld()).toBe(true);
  f.child.emit('close');
  expect(isSystemLockShortcutHeld()).toBe(false);

  const failing = fixture();
  const badStart = watchAwayGuardInput(vi.fn(), undefined, failing.runtime);
  await Promise.resolve();
  expect(isSystemLockShortcutHeld()).toBe(true);
  failing.line('permission\n');
  failing.child.emit('close');
  await expect(badStart).rejects.toThrow('DESKTOP_ACCESSIBILITY_REQUIRED');
  expect(isSystemLockShortcutHeld()).toBe(false);
});

it('rejects privacy input startup with DESKTOP_ACCESSIBILITY_REQUIRED on permission without invoking failed', async () => {
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('permission\n');
  f.child.emit('exit');
  await expect(starting).rejects.toThrow('DESKTOP_ACCESSIBILITY_REQUIRED');
  expect(f.failed).not.toHaveBeenCalled();
  expect(f.child.stdin.end).toHaveBeenCalledOnce();
});

it('keeps DESKTOP_ACCESSIBILITY_REQUIRED when exit fires before stdout delivers permission during startup', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.child.emit('exit', 2, null);
  f.line('permission\n');
  f.child.emit('close', 2, null);
  await expect(starting).rejects.toThrow('DESKTOP_ACCESSIBILITY_REQUIRED');
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(f.failed).not.toHaveBeenCalled();
});

it('rejects privacy input startup when helper exits without permission before close completes', async () => {
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.child.emit('exit', 2, null);
  f.child.emit('close', 2, null);
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.failed).not.toHaveBeenCalled();
});

it('does not return a privacy input monitor if helper exits right after sending ready', async () => {
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('ready\n');
  f.child.emit('exit', 0, null);
  await expect(starting).rejects.toThrow('DESKTOP_PRIVACY_UNAVAILABLE');
  expect(f.failed).not.toHaveBeenCalled();
});

it('keeps Windows coverage heartbeat alive through confirm and resume', async () => {
  vi.useFakeTimers();
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const f = fixture();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime);
  await Promise.resolve();
  f.line('ready\n');
  const monitor = await starting;

  const verified = monitor.verifyCoverage!([Buffer.from([7, 0, 0, 0])]);
  f.line('covered\n');
  expect(await verified).toBe(true);

  const confirming = monitor.confirm();
  expect(f.child.stdin.write).toHaveBeenLastCalledWith('confirm\n');
  f.line('confirmed\n');
  await confirming;

  await vi.advanceTimersByTimeAsync(1100);
  expect(f.child.stdin.write).toHaveBeenLastCalledWith('ping\n');
  f.line('guarded\n');
  await vi.advanceTimersByTimeAsync(2100);
  f.line('guarded\n');
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.failed).not.toHaveBeenCalled();

  const resuming = monitor.resume();
  expect(f.child.stdin.write).toHaveBeenLastCalledWith('resume\n');
  f.line('ready\n');
  await resuming;
  expect(f.failed).not.toHaveBeenCalled();
  monitor.stop();
});
