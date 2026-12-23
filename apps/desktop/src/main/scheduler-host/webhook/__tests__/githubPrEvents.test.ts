import { EventEmitter } from 'node:events';
import type { Schedule, Scheduler } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ source: vi.fn<(url: string, onSignal: unknown) => () => void>(() => () => undefined) }));
vi.mock('../../../git-context/ghCliTokenSource.js', () => ({ ghAccountEnv: () => ({}) }));
vi.mock('../../../git-context/ghInstall.desktop.js', () => ({ currentGhBinary: vi.fn() }));
vi.mock('../ghEventSourceCore.js', () => ({ createGhEventSource: () => mocks.source }));

import { startGithubPrEvents } from '../githubPrEvents.desktop';

const url = 'https://github.com/acme/app/pull/1';
const follow = (id: string, status: Schedule['status'] = 'active') =>
  ({ id, status, recurring: true, prTrigger: { url, change: 'any' } }) as Schedule;

class FakeScheduler extends EventEmitter {
  schedules: Schedule[] = [];
  async list() { return this.schedules; }
}

let stop: (() => void) | undefined;
function start(schedules: Schedule[], covered = { value: false }, scheduler = new FakeScheduler(), logger = {}) {
  scheduler.schedules = schedules;
  stop = startGithubPrEvents({
    scheduler: scheduler as unknown as Scheduler, logger, coveredByApp: () => covered.value, notify: async () => {},
  });
  return { scheduler, covered };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.clearAllMocks(); });

it('restores followed PRs on start and shares one listener between tasks', async () => {
  start([follow('a'), follow('b')]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.source).toHaveBeenCalledExactlyOnceWith(url, expect.any(Function));
});

it('leaves PRs to a healthy GitHub App and takes over when it stops delivering', async () => {
  const { covered } = start([follow('a')], { value: true });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(mocks.source).not.toHaveBeenCalled();
  covered.value = false;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.source).toHaveBeenCalledOnce();
});

it('picks up a newly followed PR and closes its listener when the follow is paused', async () => {
  const close = vi.fn();
  mocks.source.mockReturnValueOnce(close);
  const { scheduler } = start([]);
  scheduler.schedules = [follow('a')];
  scheduler.emit('changed');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(mocks.source).toHaveBeenCalledOnce();
  scheduler.schedules = [follow('a', 'paused')];
  scheduler.emit('changed');
  await vi.advanceTimersByTimeAsync(0);
  expect(close).toHaveBeenCalledOnce();
});

it('ignores a schedule read that was overtaken by a pause', async () => {
  const { scheduler } = start([]);
  await vi.advanceTimersByTimeAsync(0);
  let finish!: (schedules: Schedule[]) => void;
  vi.spyOn(scheduler, 'list').mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  scheduler.emit('changed');
  scheduler.schedules = [follow('a', 'paused')];
  scheduler.emit('changed');
  finish([follow('a')]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.source).not.toHaveBeenCalled();
});

it('retries a failed schedule read and logs only a code, once, plus the recovery', async () => {
  const close = vi.fn();
  mocks.source.mockReturnValueOnce(close);
  const logger = { warn: vi.fn(), info: vi.fn() };
  const { scheduler } = start([follow('a')], undefined, undefined, logger);
  await vi.advanceTimersByTimeAsync(30_000);
  const list = vi.spyOn(scheduler, 'list');
  list.mockRejectedValueOnce(new Error('/private/path')).mockRejectedValueOnce(new Error('/private/path'));
  scheduler.schedules = [];
  scheduler.emit('changed');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(close).toHaveBeenCalledOnce();
  expect(logger.warn.mock.calls).toEqual([[expect.any(String), { stage: 'schedule-read', code: 'UNEXPECTED' }]]);
  expect(logger.info).toHaveBeenCalledOnce();
});
