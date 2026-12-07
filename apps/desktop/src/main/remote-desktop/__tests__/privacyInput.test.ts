import { EventEmitter } from 'node:events';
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

vi.mock('../inputHost', () => ({ resolveDesktopInputBinary: vi.fn() }));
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

it('requires native acknowledgement and parses split status words without exposing event data', async () => {
  const f = fixture();
  const pointer = vi.fn();
  const starting = watchPrivacyInput(f.local, f.failed, f.runtime, pointer);
  await Promise.resolve();
  f.line('rea');
  f.line('dy\n');
  const monitor = await starting;
  // 2026-11-14: pointer movement wakes the privacy screen's notice. Unknown words end
  // the privacy screen, so this word must be understood, and it never counts as input.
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

// Away guard (Settings → Keep working while away): Main may remove the masks only
// after the helper itself confirmed the OS lock; a release never claims a lock.
// The fixed lock-failed word reaches Main's log so a failed lock can be diagnosed
// (2026-11-14: the away cover reported failures with no cause); Windows sends none.
// A helper asked to lock that exits without confirming it failed that lock: since
// 2026-12-05 a helper gone without a lock request is restarted instead, so the two must
// not look alike (a restarted helper would otherwise race the held cover's verification).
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
  // A confirmed lock is reported at once: the helper is already exiting by itself, and
  // Main must not wait for (or kill) it before removing masks.
  if (!locked) f.child.emit('close');
  await expect(finishing).resolves.toBe(locked);
  if (failure) expect(ended).toHaveBeenCalledExactlyOnceWith(locked, failure);
  else expect(ended).toHaveBeenCalledExactlyOnceWith(locked);
  await monitor.stop();
  f.child.emit('close');
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(ended).toHaveBeenCalledOnce();
});

// New Windows mode must not accept the ordinary ready emitted by old helpers.
// Unit: production startup parser + fake stdio/timers, no native process.
// Standalone vitest duration: 1.28 s on 2026-11-11.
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

// Greptile r4534014236: a failed lock must keep the native physical-input fence.
// Real monitor lock entry, fake stdio/timers; previous timeout killed the helper.
// tier: unit; standalone duration: 0.925 s on 2026-11-11.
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
// A stalled Main can receive startup and termination in one pipe delivery.
// The service has not assigned its awaited monitor yet: notifying it here can
// access that binding before initialization, or publish an already-dead shield.
// Unit regression through the real watcher; existing tests awaited ready first.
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
    // Let startup observe the terminal status before close can mark it finished.
    // The empty reply separately covers ready and close arriving together.
    if (reply) await Promise.resolve();
    f.child.emit('close');
    await rejected;
    expect(ended).not.toHaveBeenCalled();
  },
);

// macOS 27.3 regression: the helper identifies a missing grant before exiting.
// Unit, real watcher with fake stdio: the settings UI needs that specific reason.
it('keeps the macOS permission denial when the away helper closes before ready', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const f = fixture();
  const starting = watchAwayGuardInput(f.local, undefined, f.runtime);
  await Promise.resolve();
  f.line('permission\n');
  f.child.emit('close');
  await expect(starting).rejects.toThrow('DESKTOP_ACCESSIBILITY_REQUIRED');
});

// Production entry: resolveLinuxX11PrivacyInputScript & readLinuxX11PrivacyInputSupport in privacyInput.ts.
// Basis: Linux X11 privacy screen uses XInput2 slave-device isolation via linux-x11-privacy-input.py
// (packaged under resources/tools/remote-desktop) and must fail closed on Wayland or probe failure.
// Gap: privacyInput.ts previously had no Linux X11 script resolver or XInput2 support probe.
// Minimal failing input: Linux X11 env ({ DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' }) calling probe/resolver.
// Tier: unit (< 100ms, injected exec probe, zero process spawn).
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
    // Failed probe must not poison subsequent retries.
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

// Production entry: formatLinuxX11MaskWindowArgs in privacyInput.ts.
// Basis: X11 popups/override-redirect windows map above the privacy mask unless
// linux-x11-privacy-input.py receives the validated mask XIDs to re-raise via SubstructureNotify.
// Gap: privacyInput.ts previously forwarded no mask XIDs to the X11 helper.
// Minimal failing input: [41943041, 41943050] -> ['--mask-windows', '41943041,41943050'].
// Tier: unit.
it('formats validated 32-bit X11 mask window IDs for the privacy helper and ignores invalid IDs', () => {
  expect(formatLinuxX11MaskWindowArgs([])).toEqual([]);
  expect(formatLinuxX11MaskWindowArgs([0, -1, 1.5, 0x1_0000_0000])).toEqual([]);
  expect(formatLinuxX11MaskWindowArgs([41943041, 41943050, 41943041])).toEqual([
    '--mask-windows',
    '41943041,41943050',
  ]);
});
