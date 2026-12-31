import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const system = vi.hoisted(() => ({
  app: { isPackaged: true },
  probe: vi.fn<() => Promise<'locked' | 'unlocked' | 'unavailable'>>(),
  cached: vi.fn(async () => 'locked'),
}));
vi.mock('electron', () => ({ app: system.app, powerMonitor: undefined }));
vi.mock('../remote-desktop/inputHost.js', () => ({
  probeDesktopLockState: system.probe, readDesktopLockState: system.cached,
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { installScreenLockedBroadcast, SCREEN_LOCK_RECHECK_MS } from '../screenLockedBroadcast';

const CHANNEL = 'window:screen-locked';
let power: EventEmitter;
const { probe } = system;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { ...platform, value });
const opened: EventEmitter[] = [];

function openWindow(send = vi.fn()) {
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send });
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents });
  installScreenLockedBroadcast(win as unknown as BrowserWindow, { powerMonitorSource: power });
  opened.push(win);
  return { win, webContents, send };
}
const states = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map(([channel, value]) => {
  expect(channel).toBe(CHANNEL);
  return value;
});
const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.dynamicImportSettled();
};

beforeEach(() => {
  vi.useFakeTimers();
  power = new EventEmitter();
  probe.mockReset().mockResolvedValue('locked');
  system.app.isPackaged = true;
  setPlatform('darwin');
});
afterEach(() => {
  for (const win of opened.splice(0)) win.emit('closed');
  expect(vi.getTimerCount()).toBe(0);
  Object.defineProperty(process, 'platform', platform);
  vi.useRealTimers();
});

describe('screen locked broadcast', () => {
  it('tells every window about real lock changes only, and replays the state after a load', () => {
    const first = openWindow();
    const second = openWindow(vi.fn(() => { throw new Error('gone'); }));
    const third = openWindow();
    power.emit('suspend');
    power.emit('resume');
    power.emit('lock-screen');
    power.emit('lock-screen');
    power.emit('resume');
    third.webContents.emit('did-finish-load');
    power.emit('unlock-screen');
    third.webContents.emit('did-finish-load');
    expect(states(first.send)).toEqual([true, false]);
    expect(second.send).toHaveBeenCalledTimes(2);
    expect(states(third.send)).toEqual([true, true, false, false]);
  });

  it('keeps pausing while the system still reports a lock and recovers from a lost unlock', async () => {
    const { send } = openWindow();
    power.emit('lock-screen');
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(states(send)).toEqual([true]);
    probe.mockResolvedValue('unlocked');
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true, false]);
    await pass(SCREEN_LOCK_RECHECK_MS * 3);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['darwin', 'unlocked'], ['darwin', 'unavailable'], ['win32', 'unlocked'], ['win32', 'unavailable'],
  ] as const)('on %s keeps the pause only while the uncached session check says locked, not %s', async (name, answer) => {
    setPlatform(name);
    const { send } = openWindow();
    power.emit('lock-screen');
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true]);
    probe.mockResolvedValue(answer);
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true, false]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(system.cached).not.toHaveBeenCalled();
  });

  it('resumes when the check fails', async () => {
    const { send } = openWindow();
    power.emit('lock-screen');
    probe.mockRejectedValue(new Error('timeout'));
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true, false]);
  });

  it.each([['a development build', false, 'darwin'], ['Linux', true, 'linux']] as const)(
    'resumes on %s without starting a check', async (_name, packaged, name) => {
      system.app.isPackaged = packaged;
      setPlatform(name);
      const { send } = openWindow();
      power.emit('lock-screen');
      await pass(SCREEN_LOCK_RECHECK_MS);
      expect(states(send)).toEqual([true, false]);
      expect(probe).not.toHaveBeenCalled();
    });

  it('checks again when a window gets focus while an older check is still running', async () => {
    const { win, send } = openWindow();
    power.emit('lock-screen');
    let answer!: (state: 'locked') => void;
    probe.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await pass(SCREEN_LOCK_RECHECK_MS);
    win.emit('focus');
    win.emit('focus');
    probe.mockResolvedValue('unlocked');
    answer('locked');
    await pass(0);
    await pass(0);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(states(send)).toEqual([true, false]);
  });

  it('checks right away when a window gets focus, one check at a time', async () => {
    const { win, send } = openWindow();
    win.emit('focus');
    expect(probe).not.toHaveBeenCalled();
    power.emit('lock-screen');
    probe.mockResolvedValue('unlocked');
    win.emit('focus');
    win.emit('focus');
    await pass(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(states(send)).toEqual([true, false]);
  });

  it.each([
    ['after an unlock', true],
    ['when the unlock in between was lost', false],
  ])('ignores an answer from before a newer lock %s', async (_name, unlockSeen) => {
    const { win, send } = openWindow();
    power.emit('lock-screen');
    let answer!: (state: 'unlocked') => void;
    probe.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    win.emit('focus');
    await pass(0);
    if (unlockSeen) power.emit('unlock-screen');
    power.emit('lock-screen');
    answer('unlocked');
    await pass(0);
    expect(states(send).at(-1)).toBe(true);
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('starts over unlocked after the last window closed during a lock', async () => {
    const first = openWindow();
    const second = openWindow();
    power.emit('lock-screen');
    let answer!: (state: 'unlocked') => void;
    probe.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    second.win.emit('focus');
    await pass(0);
    first.win.emit('closed');
    expect(power.listenerCount('lock-screen')).toBe(1);
    second.win.emit('closed');
    expect(power.listenerCount('lock-screen')).toBe(0);
    expect(power.listenerCount('unlock-screen')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const reopened = openWindow();
    reopened.webContents.emit('did-finish-load');
    expect(states(reopened.send)).toEqual([false]);
    power.emit('lock-screen');
    answer('unlocked');
    await pass(0);
    expect(states(reopened.send)).toEqual([false, true]);
    expect(power.listenerCount('lock-screen')).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });
});
