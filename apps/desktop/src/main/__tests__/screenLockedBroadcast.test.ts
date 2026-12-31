import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('electron', () => ({ app: { isPackaged: false }, powerMonitor: undefined }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { installScreenLockedBroadcast, SCREEN_LOCK_RECHECK_MS } from '../screenLockedBroadcast';

const CHANNEL = 'window:screen-locked';
let power: EventEmitter;
let readStillLocked: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
const opened: EventEmitter[] = [];

function openWindow(send = vi.fn()) {
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send });
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents });
  installScreenLockedBroadcast(win as unknown as BrowserWindow, { powerMonitorSource: power, readStillLocked });
  opened.push(win);
  return { win, webContents, send };
}
const states = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map(([channel, value]) => {
  expect(channel).toBe(CHANNEL);
  return value;
});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  power = new EventEmitter();
  readStillLocked = vi.fn(async () => true);
});
afterEach(() => {
  for (const win of opened.splice(0)) win.emit('closed');
  expect(vi.getTimerCount()).toBe(0);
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
    expect(readStillLocked).toHaveBeenCalledTimes(1);
    expect(states(send)).toEqual([true]);
    readStillLocked.mockResolvedValue(false);
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true, false]);
    await pass(SCREEN_LOCK_RECHECK_MS * 3);
    expect(readStillLocked).toHaveBeenCalledTimes(2);
  });

  it('resumes when the lock state cannot be read', async () => {
    const { send } = openWindow();
    power.emit('lock-screen');
    readStillLocked.mockRejectedValue(new Error('timeout'));
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(states(send)).toEqual([true, false]);
  });

  it('checks right away when a window gets focus, one check at a time', async () => {
    const { win, send } = openWindow();
    win.emit('focus');
    expect(readStillLocked).not.toHaveBeenCalled();
    power.emit('lock-screen');
    readStillLocked.mockResolvedValue(false);
    win.emit('focus');
    win.emit('focus');
    await pass(0);
    expect(readStillLocked).toHaveBeenCalledTimes(1);
    expect(states(send)).toEqual([true, false]);
  });

  it.each([
    ['after an unlock', true],
    ['when the unlock in between was lost', false],
  ])('ignores an answer from before a newer lock %s', async (_name, unlockSeen) => {
    const { win, send } = openWindow();
    power.emit('lock-screen');
    let answer!: (stillLocked: boolean) => void;
    readStillLocked.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    win.emit('focus');
    if (unlockSeen) power.emit('unlock-screen');
    power.emit('lock-screen');
    answer(false);
    await pass(0);
    expect(states(send).at(-1)).toBe(true);
    await pass(SCREEN_LOCK_RECHECK_MS);
    expect(readStillLocked).toHaveBeenCalledTimes(2);
  });

  it('starts over unlocked after the last window closed during a lock', async () => {
    const first = openWindow();
    const second = openWindow();
    power.emit('lock-screen');
    let answer!: (stillLocked: boolean) => void;
    readStillLocked.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    second.win.emit('focus');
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
    answer(false);
    await pass(0);
    expect(states(reopened.send)).toEqual([false, true]);
    expect(power.listenerCount('lock-screen')).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });
});
