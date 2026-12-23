import { EventEmitter } from 'node:events';
import type { Schedule, Scheduler } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  supported: true, upToDate: false, expose: vi.fn(),
  install: vi.fn<(input: { signal: AbortSignal; artifact: { version: string } }) => Promise<string>>(async () => '/managed/gh-2.108'),
  source: vi.fn<(url: string, onSignal: unknown) => () => void>(() => () => undefined),
  binary: undefined as undefined | (() => Promise<string>),
}));
vi.mock('../../../downloader/transport.desktop.js', () => ({}));
vi.mock('../../../git-context/ghArtifact.js', () => ({
  GH_VERSION: '2.108.0',
  ghArtifact: () => mocks.supported ? { id: 'gh', version: '2.108.0' } : undefined,
}));
vi.mock('../../../git-context/ghBinary.js', () => ({
  managedGhRoot: () => '/managed', resolveGhBinary: async () => '/existing/gh', exposeManagedGhOnPath: mocks.expose,
}));
vi.mock('../../../git-context/githubSetup.js', () => ({ checkGhBinary: vi.fn(), isGhUpToDate: async () => mocks.upToDate }));
vi.mock('../../../git-context/ghCliTokenSource.js', () => ({ ghAccountEnv: () => ({}) }));
vi.mock('../../../managed-tools/installer.js', () => ({ installTool: mocks.install }));
vi.mock('../ghEventSourceCore.js', () => ({
  createGhEventSource: (deps: { binary(): Promise<string> }) => { mocks.binary = deps.binary; return mocks.source; },
}));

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

beforeEach(() => { vi.useFakeTimers(); mocks.supported = true; mocks.upToDate = false; });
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

it('reuses a recent gh, otherwise downloads the current one once and aborts that on stop', async () => {
  start([]);
  mocks.upToDate = true;
  expect(await mocks.binary!()).toBe('/existing/gh');
  expect(mocks.install).not.toHaveBeenCalled();
  mocks.upToDate = false;
  let finish!: (binary: string) => void;
  mocks.install.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
  const both = Promise.all([mocks.binary!(), mocks.binary!()]);
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.install).toHaveBeenCalledOnce();
  const { signal, artifact } = mocks.install.mock.calls[0]![0];
  expect(artifact.version).toBe('2.108.0');
  stop!();
  expect(signal.aborted).toBe(true);
  finish('/managed/gh-2.108');
  expect(await both).toEqual(['/managed/gh-2.108', '/managed/gh-2.108']);
  expect(mocks.expose).toHaveBeenCalledExactlyOnceWith('/managed', '/managed/gh-2.108');
});

it('does nothing on platforms without an event release', async () => {
  mocks.supported = false;
  const { scheduler } = start([follow('a')]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(mocks.source).not.toHaveBeenCalled();
  expect(scheduler.listenerCount('changed')).toBe(0);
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
