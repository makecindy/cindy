import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GithubPrEventWatch, type GithubPrSignal } from '../githubPrEventWatchCore';

const pr = (n: number) => `https://github.com/Acme/App/pull/${n}`;

type Notify = (...args: unknown[]) => Promise<void>;

function setup(notify = vi.fn<Notify>(async () => {})) {
  const emit = new Map<string, (signal: GithubPrSignal) => void>();
  const stopSource = vi.fn();
  const source = vi.fn((url: string, onSignal: (signal: GithubPrSignal) => void) => {
    emit.set(url, onSignal);
    return () => stopSource(url);
  });
  const onNotifyFailed = vi.fn();
  const covered = new Set<string>();
  const core = new GithubPrEventWatch({ source, notify, onNotified: () => undefined, onNotifyFailed });
  const watch = { sync: (urls: string[]) => core.sync(urls, (url) => covered.has(url)), stop: () => core.stop() };
  return { watch, covered, source, stopSource, notify, onNotifyFailed, send: (url: string, signal: GithubPrSignal) => emit.get(url)!(signal) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('shares one listener per PR and never starts one for a PR that is covered in time', async () => {
  const { watch, source } = setup();
  watch.sync([pr(1), pr(1).toLowerCase(), pr(2)]);
  await vi.advanceTimersByTimeAsync(10_000);
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(source.mock.calls.map(([url]) => url.toLowerCase())).toEqual([pr(1).toLowerCase()]);
});

it('keeps at most ten listeners and gives a freed slot to a waiting PR', async () => {
  const { watch, source, stopSource } = setup();
  const urls = Array.from({ length: 11 }, (_, i) => pr(i + 1));
  watch.sync(urls);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(source).toHaveBeenCalledTimes(10);
  watch.sync(urls.slice(1));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(stopSource).toHaveBeenCalledExactlyOnceWith(pr(1));
  expect(source).toHaveBeenLastCalledWith(pr(11), expect.any(Function));
});

it('merges a burst into one refresh and keeps the review and state hints', async () => {
  const { watch, notify, send } = setup();
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  for (const signal of ['attached', 'activity', 'review', 'state'] as const) send(pr(1), signal);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(notify).toHaveBeenCalledExactlyOnceWith([pr(1)], expect.any(Function), {
    reason: 'event', notify: [pr(1)], reviews: [pr(1)], closed: [pr(1)],
  });
});

it('reconciles after attaching without claiming that something happened', async () => {
  const { watch, notify, send } = setup();
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  send(pr(1), 'attached');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(notify).toHaveBeenCalledExactlyOnceWith([pr(1)], expect.any(Function), { reason: 'reconnect', notify: [pr(1)] });
});

it('runs one trailing refresh for events that arrive during a refresh', async () => {
  let finish!: () => void;
  const notify = vi.fn<Notify>(async () => {});
  notify.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const { watch, send } = setup(notify);
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  send(pr(1), 'activity');
  await vi.advanceTimersByTimeAsync(1_000);
  send(pr(1), 'activity');
  send(pr(1), 'review');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(notify).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls[1]![2]).toMatchObject({ reviews: [pr(1)] });
});

it('keeps a deferred retry valid while other PRs change, and invalidates it once the PR is dropped', async () => {
  const { watch, notify, send, stopSource } = setup();
  watch.sync([pr(1), pr(2)]);
  await vi.advanceTimersByTimeAsync(30_000);
  send(pr(1), 'activity');
  await vi.advanceTimersByTimeAsync(1_000);
  const isCurrent = notify.mock.calls[0]![1] as () => boolean;
  watch.sync([pr(3), pr(1)]);
  expect(isCurrent()).toBe(true);
  send(pr(1), 'activity');
  watch.sync([pr(3)]);
  expect(isCurrent()).toBe(false);
  expect(stopSource).toHaveBeenCalledWith(pr(1));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(notify).toHaveBeenCalledTimes(1);
});

it('keeps refreshing after failed refreshes', async () => {
  const notify = vi.fn<Notify>(async () => {});
  notify.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  const { watch, onNotifyFailed, send } = setup(notify);
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  for (let i = 0; i < 3; i += 1) {
    send(pr(1), 'activity');
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(notify).toHaveBeenCalledTimes(3);
  expect(onNotifyFailed).toHaveBeenCalledTimes(2);
});

it('stops everything and ignores later syncs', async () => {
  const { watch, source, stopSource } = setup();
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  watch.stop();
  watch.sync([pr(2)]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(stopSource).toHaveBeenCalledExactlyOnceWith(pr(1));
  expect(source).toHaveBeenCalledOnce();
});

it('keeps a deferred retry valid when the GitHub App takes over a PR that is still followed', async () => {
  const { watch, covered, notify, send, stopSource } = setup();
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  send(pr(1), 'activity');
  await vi.advanceTimersByTimeAsync(1_000);
  const isCurrent = notify.mock.calls[0]![1] as () => boolean;
  covered.add(pr(1));
  watch.sync([pr(1)]);
  expect(stopSource).toHaveBeenCalledOnce();
  expect(isCurrent()).toBe(true);
  watch.stop();
  expect(isCurrent()).toBe(false);
});

it.each([
  { signals: ['status'], refresh: { reason: 'event', notify: [] } },
  { signals: ['attached', 'status'], refresh: { reason: 'reconnect', notify: [pr(1)] } },
  { signals: ['status', 'activity'], refresh: { reason: 'event', notify: [pr(1)] } },
] as const)('turns $signals into the matching refresh', async ({ signals, refresh }) => {
  const { watch, notify, send } = setup();
  watch.sync([pr(1)]);
  await vi.advanceTimersByTimeAsync(30_000);
  for (const signal of signals) send(pr(1), signal);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(notify).toHaveBeenCalledExactlyOnceWith([pr(1)], expect.any(Function), refresh);
});
