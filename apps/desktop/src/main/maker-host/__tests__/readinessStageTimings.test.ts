import { describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';

import { discoverAccountProviderModels } from '../account-provider-model-refresh.js';
import { createProviderModelRefreshCoordinator } from '../provider-model-auto-refresh.js';
import { refreshBuiltinProviderModels } from '../provider-model-refresh.js';
import { createReadinessStageTimings } from '../readiness-stage-timings.js';

function clock() {
  let at = 0;
  const waiting: Array<{ due: number; wake: () => void }> = [];
  return {
    now: () => at,
    after: (ms: number) => new Promise<void>((wake) => waiting.push({ due: at + ms, wake })),
    async runToEnd() {
      for (;;) {
        for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
        waiting.sort((left, right) => left.due - right.due);
        const next = waiting.shift();
        if (!next) return;
        at = next.due;
        next.wake();
      }
    },
  };
}

const connected = (id: string) => ({ id, connected: true, source: 'builtin' }) as unknown as ProviderView;

describe('readiness stage timings', () => {
  it('attributes discovery time to each provider, Codex phase and media refresh', async () => {
    const time = clock();
    const log = { debug: vi.fn(), warn: vi.fn() };
    const timings = createReadinessStageTimings(time.now);
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => {
        await time.after(100);
        return ['xd', 'openai', 'xai', 'anthropic'].map(connected);
      },
      refreshProvider: (providerId, observe) => refreshBuiltinProviderModels(providerId, {
        refreshXd: () => time.after(1_000),
        refreshAnthropic: async () => { await time.after(500); return true; },
        refreshOpenAi: async (observePhases) => {
          const observePhase = observePhases?.();
          await observePhase?.('codex-host-start', () => time.after(6_000));
          await observePhase?.('codex-model-list', () => time.after(1_000));
          return true;
        },
        refreshOpenAiMedia: async () => { await time.after(300); return false; },
        refreshXai: async () => { await time.after(50); return false; },
        refreshXaiMedia: async () => true,
      }, observe),
      now: time.now,
      log,
    });

    const discovery = timings.observe('model-discovery', () => discoverAccountProviderModels({
      loadXaiLkg: async () => false,
      refreshProviderModels: (trigger, ids) =>
        coordinator.requestAutoRefresh(trigger, ids, undefined, timings.observe),
      log,
    }));
    await time.runToEnd();
    await discovery;

    const byStart = (left: { atMs: number; stage: string }, right: { atMs: number; stage: string }) =>
      left.atMs - right.atMs || left.stage.localeCompare(right.stage);
    expect(timings.snapshot().sort(byStart)).toEqual([
      { stage: 'model-discovery', atMs: 0, ms: 7_400, state: 'returned' },
      { stage: 'list-providers', atMs: 0, ms: 100, state: 'returned' },
      { stage: 'list-providers', atMs: 0, ms: 100, state: 'returned' },
      { stage: 'provider-xd', atMs: 100, ms: 1_000, state: 'returned', origin: 'started' },
      { stage: 'provider-openai', atMs: 100, ms: 7_300, state: 'returned', origin: 'started' },
      { stage: 'provider-xai', atMs: 100, ms: 50, state: 'threw', origin: 'started' },
      { stage: 'provider-anthropic', atMs: 100, ms: 500, state: 'returned', origin: 'started' },
      { stage: 'openai-chat-models', atMs: 100, ms: 7_000, state: 'returned', outcome: 'applied' },
      { stage: 'codex-host-start', parent: 'openai-chat-models', refresh: 1, atMs: 100, ms: 6_000, state: 'returned' },
      { stage: 'codex-model-list', parent: 'openai-chat-models', refresh: 1, atMs: 6_100, ms: 1_000, state: 'returned' },
      { stage: 'openai-media-models', atMs: 7_100, ms: 300, state: 'returned', outcome: 'not-applied' },
      { stage: 'xai-chat-models', atMs: 100, ms: 50, state: 'returned', outcome: 'not-applied' },
    ].sort(byStart));
  });

  it.each([
    { earlier: null, origin: 'started', ms: 400, runs: 1 },
    { earlier: 'startup', origin: 'joined', ms: 400, runs: 1 },
    { earlier: 'foreground', origin: 'queued-behind-earlier', ms: 800, runs: 2 },
  ] as const)('keeps the $origin origin whether the refresh succeeds or fails', async ({ earlier, origin, ms, runs }) => {
    for (const failure of [null, new Error('upstream timeout')]) {
      const time = clock();
      const warn = vi.fn();
      const refreshProvider = vi.fn(async () => {
        await time.after(400);
        if (failure) throw failure;
      });
      const coordinator = createProviderModelRefreshCoordinator({
        listProviders: async () => [connected('xd')],
        refreshProvider,
        now: () => time.now() + 1,
        log: { debug: vi.fn(), warn },
      });
      const first = earlier ? coordinator.requestAutoRefresh(earlier, ['xd']) : undefined;
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      const timings = createReadinessStageTimings(time.now);
      const second = coordinator.requestAutoRefresh('startup', ['xd'], undefined, timings.observe);
      await time.runToEnd();
      await Promise.all([first, second]);

      expect(refreshProvider).toHaveBeenCalledTimes(runs);
      expect(timings.snapshot().at(-1)).toEqual({
        stage: 'provider-xd', atMs: 0, ms, origin, state: failure ? 'threw' : 'returned',
      });
      if (failure) {
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ providerId: 'xd', trigger: 'startup', error: failure.message }),
        );
      } else expect(warn).not.toHaveBeenCalled();
    }
  });

  it('marks a refresh held back by cooldown as skipped', async () => {
    const coordinator = createProviderModelRefreshCoordinator({
      listProviders: async () => [connected('xd')],
      refreshProvider: async () => undefined,
      now: () => 1,
      log: { debug: vi.fn(), warn: vi.fn() },
    });
    await coordinator.requestAutoRefresh('foreground', ['xd']);
    const timings = createReadinessStageTimings(() => 0);
    await coordinator.requestAutoRefresh('foreground', ['xd'], undefined, timings.observe);
    expect(timings.snapshot().at(-1)).toMatchObject({ stage: 'provider-xd', ms: 0, origin: 'skipped' });
  });

  it('reports unfinished work as running and passes failures through unchanged', async () => {
    const time = clock();
    const timings = createReadinessStageTimings(time.now);
    const failure = new Error('private detail');
    await expect(timings.observe('codex-prepare', async () => { throw failure; })).rejects.toBe(failure);
    void timings.observe('codex-model-backfill', () => new Promise<void>(() => {}));
    const elapsed = time.after(250);
    await time.runToEnd();
    await elapsed;

    expect(timings.snapshot()).toEqual([
      { stage: 'codex-prepare', atMs: 0, ms: 0, state: 'threw' },
      { stage: 'codex-model-backfill', atMs: 0, ms: 250, state: 'running' },
    ]);
    expect(JSON.stringify(timings.snapshot())).not.toContain('private detail');
  });
});
