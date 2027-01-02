import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APP_NOT_RUNNING_CONFIRM_MS } from '../device-link/appNotRunningDevices';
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

it.each([
  new Error('CINDY_APP_UPGRADING'),
  new Error('[NOT_FOUND] session'),
  new DeviceLinkError('VOICE_DICTIONARY_GET_FAILED', 'unreadable'),
  new DeviceLinkError('MEDIA_FETCH_FAILED', 'missing file'),
])('starts over and clears the mark when the app answers %s', (answer) => {
  reply(new Error(CLOSED));
  wait();
  reply(answer);
  reply(new Error(CLOSED));
  expect(marked()).toEqual([]);
  wait();
  reply(new Error(CLOSED));
  expect(marked()).toEqual(['mac']);
  reply(answer);
  expect(marked()).toEqual([]);
});

it('keeps the mark for answers that do not come from the app', () => {
  reply(new Error(CLOSED));
  wait();
  reply(new Error(CLOSED));
  reply(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'not allowed'));
  reply(new Error('DESKTOP_BUSY'), REMOTE_DESKTOP_CHANNEL);
  reply(new Error('GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'), 'git-context:github-read');
  expect(marked()).toEqual(['mac']);
});
