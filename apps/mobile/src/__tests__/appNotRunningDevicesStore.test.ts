import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { APP_NOT_RUNNING_CONFIRM_MS } from '@cindy/maker-shared/app-not-running-devices';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appNotRunningDevicesStore, unwrapAppReply } from '../device-link/appNotRunningDevicesStore';

const CLOSED = 'CINDY_UPSTREAM_DISCONNECTED';
const reply = (error: Error, channel = 'maker:machine:status') =>
  expect(() => unwrapAppReply('mac', channel, () => { throw error; })).toThrow(error);
const wait = () => vi.advanceTimersByTime(APP_NOT_RUNNING_CONFIRM_MS);
const marked = () => [...appNotRunningDevicesStore.getSnapshot()];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  appNotRunningDevicesStore.clearAll();
  vi.useRealTimers();
});

it('does not mark a computer for an app closed on the computer it forwards to', () => {
  for (let i = 0; i < 3; i += 1) {
    reply(new Error(`[REMOTE_AGENT_UNAVAILABLE] ${CLOSED}`));
    wait();
  }
  expect(marked()).toEqual([]);
});

it.each(['CINDY_APP_UPGRADING', '[NOT_FOUND] session'])('starts over and clears the mark when the computer answers %s', (answer) => {
  reply(new Error(CLOSED));
  wait();
  reply(new Error(answer));
  reply(new Error(CLOSED));
  expect(marked()).toEqual([]);
  wait();
  reply(new Error(CLOSED));
  expect(marked()).toEqual(['mac']);
  reply(new Error(answer));
  expect(marked()).toEqual([]);
});

it('keeps the mark for answers the background service gives on its own', () => {
  reply(new Error(CLOSED));
  wait();
  reply(new Error(CLOSED));
  reply(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed'));
  reply(new Error('DESKTOP_BUSY'), REMOTE_DESKTOP_CHANNEL);
  expect(marked()).toEqual(['mac']);
});
