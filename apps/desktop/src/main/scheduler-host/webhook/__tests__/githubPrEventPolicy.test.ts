import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { refreshGithubPrEvents } from '../../../git-context/githubPrEvents';
import { PrFollowWatch, type PrFollowWatchDeps } from '../../../git-context/prFollowWatch';
import { PrStatusService, type PrRemoteState } from '../../../git-context/prStatusService';
import { GithubPrEventWatch, type GithubPrSignal } from '../githubPrEventWatchCore';

const url = 'https://github.com/acme/app/pull/1';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

async function follow(draft: boolean) {
  let failed = 0;
  const runNow = vi.fn<PrFollowWatchDeps['runNow']>(async () => null);
  const follows = new PrFollowWatch({
    listActive: async () => [{ id: 'follow', status: 'active', recurring: true, createdAt: 0, prTrigger: { url, change: 'any' } }] as never,
    inflight: () => 0, autoRunAllowed: () => true, hasCapacity: () => true, runNow,
  });
  const service = new PrStatusService({
    readToken: async () => ({ ok: true, token: 'fixture' }),
    fetchPr: async () => ({
      state: 'open', draft, merged_at: null, head_sha: 'head',
      checks: { total: 1, failed, passed: 0, pending: 1 - failed, skipped: 0 },
    }) as unknown as PrRemoteState,
    onObserved: (query, result) => { follows.observe(query, result); },
  });
  let emit!: (signal: GithubPrSignal) => void;
  const watch = new GithubPrEventWatch({
    source: (_url, onSignal) => { emit = onSignal; return () => undefined; },
    notify: (urls, isCurrent, refresh) => refreshGithubPrEvents(service, follows, urls, isCurrent, refresh),
    onNotified: () => undefined,
    onNotifyFailed: (error) => { throw error; },
  });
  watch.sync([url], () => false);
  await vi.advanceTimersByTimeAsync(30_000);
  emit('attached');
  await vi.advanceTimersByTimeAsync(120_000);
  runNow.mockClear();
  return {
    runNow,
    failChecks: () => { failed = 1; },
    send: async (signal: GithubPrSignal) => { emit(signal); await vi.advanceTimersByTimeAsync(5_000); },
  };
}

it('keeps draft check results silent but still delivers a comment on the draft', async () => {
  const { runNow, failChecks, send } = await follow(true);
  failChecks();
  await send('status');
  expect(runNow).not.toHaveBeenCalled();
  await send('activity');
  expect(runNow).toHaveBeenCalledOnce();
});

it('wakes a ready PR for failed checks, not for a check event without a result change', async () => {
  const { runNow, failChecks, send } = await follow(false);
  await send('status');
  expect(runNow).not.toHaveBeenCalled();
  failChecks();
  await send('status');
  expect(runNow).toHaveBeenCalledOnce();
});
