import { describe, expect, it } from 'vitest';

import { UsageTracker } from './usage-tracker';

describe('UsageTracker context after compaction', () => {
  it('retains the display value but rejects late pre-compact segments until a fresh main request', () => {
    const tracker = new UsageTracker();
    tracker.upsertApiCallUsage('before', { inputTokens: 100, outputTokens: 1, cacheReadTokens: 300 });
    tracker.setContextTokensAfterCompact(0);
    tracker.upsertApiCallUsage('before', { inputTokens: 110, outputTokens: 2 });
    tracker.upsertApiCallUsage('child', { inputTokens: 200, outputTokens: 1 }, { updateContext: false });
    expect(tracker.snapshot().contextTokens).toBe(400);
    expect(tracker.contextPredatesCompact).toBe(true);

    tracker.upsertApiCallUsage('after', { inputTokens: 400, outputTokens: 1 });
    expect(tracker.contextPredatesCompact).toBe(false);
    expect(tracker.snapshot().contextTokens).toBe(400);
  });

  it('ignores compact totals and empty results but accepts the next result-only prompt', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 400, outputTokens: 1 });
    tracker.setContextTokensAfterCompact(0);
    tracker.endTurn({ inputTokens: 900, outputTokens: 10, replaceLastApi: false });
    tracker.endTurn({ inputTokens: 0, outputTokens: 0 });
    expect(tracker.contextPredatesCompact).toBe(true);
    expect(tracker.snapshot().contextTokens).toBe(400);

    tracker.endTurn({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 110 });
    expect(tracker.contextPredatesCompact).toBe(false);
    expect(tracker.snapshot().contextTokens).toBe(120);
  });
});

describe('UsageTracker.getTurnUsage', () => {
  it('completes context cache buckets without changing request metering or the known prompt input', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 277, outputTokens: 1, cacheCreateTokens: 100 });
    const metering = tracker.getRequestMetering();
    const snapshot = tracker.endTurn({
      inputTokens: 999999, outputTokens: 10, cacheReadTokens: 800000, cacheCreateTokens: 200,
      replaceLastApi: false,
      lastApiCacheCompletion: { inputTokens: 277, cacheReadTokens: 497792, cacheCreateTokens: 100 },
    });
    expect(snapshot.contextTokens).toBe(498169);
    expect(snapshot.tokenUsage).toBe(1000009);
    expect(tracker.getRequestMetering()).toEqual(metering);
  });

  it('accumulates across multiple API calls within a turn', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheCreateTokens: 0 });
    tracker.ingestApiCallUsage({ inputTokens: 20, outputTokens: 30, cacheReadTokens: 500, cacheCreateTokens: 0 });

    expect(tracker.getTurnUsage()).toEqual({ input: 120, output: 80, cacheRead: 1500, cacheCreate: 0 });
  });

  it('returns a copy — mutating the result does not affect the tracker', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 });

    const snap = tracker.getTurnUsage();
    snap.input = 9999;
    expect(tracker.getTurnUsage().input).toBe(10);
  });

  it('value captured before endTurn survives the reset; bucket is zeroed after', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 200, cacheCreateTokens: 0 });

    const captured = tracker.getTurnUsage();
    tracker.endTurn({ inputTokens: 999_999, outputTokens: 0 });

    expect(captured).toEqual({ input: 100, output: 50, cacheRead: 200, cacheCreate: 0 });
    expect(tracker.getTurnUsage()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
  });

  it('beginTurn clears any stale bucket from an aborted turn', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 42, outputTokens: 7, cacheReadTokens: 0, cacheCreateTokens: 0 });

    tracker.beginTurn();
    expect(tracker.getTurnUsage()).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
  });

  it('preserves request boundaries for request-scoped pricing', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({
      inputTokens: 40_000,
      outputTokens: 500,
      cacheReadTokens: 10_000,
      cacheCreateTokens: 0,
      reasoningTokens: 100,
    });
    tracker.ingestApiCallUsage({
      inputTokens: 45_000,
      outputTokens: 700,
      cacheReadTokens: 5_000,
      cacheCreateTokens: 0,
      reasoningTokens: 200,
    });

    const segments = tracker.getTurnUsageSegments();
    expect(segments).toEqual([
      {
        inputTokens: 40_000,
        outputTokens: 500,
        cacheReadTokens: 10_000,
        cacheCreateTokens: 0,
        reasoningTokens: 100,
      },
      {
        inputTokens: 45_000,
        outputTokens: 700,
        cacheReadTokens: 5_000,
        cacheCreateTokens: 0,
        reasoningTokens: 200,
      },
    ]);

    segments[0]!.inputTokens = 999_999;
    expect(tracker.getTurnUsageSegments()[0]?.inputTokens).toBe(40_000);
  });

  it('merges split frames for one request without double-counting repeated input/cache', () => {
    const tracker = new UsageTracker();
    tracker.upsertApiCallUsage('request-1', {
      inputTokens: 100,
      outputTokens: 0,
      cacheReadTokens: 900,
      cacheCreateTokens: 50,
      complete: false,
    });
    tracker.upsertApiCallUsage('request-1', {
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 900,
      cacheCreateTokens: 50,
      complete: true,
    });

    expect(tracker.getTurnUsage()).toEqual({
      input: 100,
      output: 25,
      cacheRead: 900,
      cacheCreate: 50,
    });
    expect(tracker.getTurnUsageSegments()).toEqual([
      {
        id: 'request-1',
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 900,
        cacheCreateTokens: 50,
        reasoningTokens: 0,
        costUsd: 0,
        complete: true,
      },
    ]);
  });

  it('keeps the request model and price variant captured by the first frame', () => {
    const tracker = new UsageTracker();
    tracker.upsertApiCallUsage('request-1', {
      model: 'claude-opus-4-8',
      priceVariant: 'priority',
      inputTokens: 100,
      outputTokens: 0,
    });
    tracker.upsertApiCallUsage('request-1', {
      model: 'claude-sonnet-4-8',
      priceVariant: 'standard',
      inputTokens: 100,
      outputTokens: 25,
    });

    expect(tracker.getTurnUsageSegments()[0]).toMatchObject({
      model: 'claude-opus-4-8',
      priceVariant: 'priority',
      inputTokens: 100,
      outputTokens: 25,
    });
  });

  it('settles an interrupted stream once and keeps the newest main request as context', () => {
    const tracker = new UsageTracker();
    const estimate = { model: 'model', inputTokens: 500, outputTokens: 0 };
    const final = { model: 'model', inputTokens: 5, cacheReadTokens: 30, outputTokens: 10 };
    tracker.upsertApiCallUsage('older', estimate, { streamPrompt: 'provisional' });
    tracker.upsertApiCallUsage('current', { ...estimate, inputTokens: 80 }, { streamPrompt: 'provisional' });
    tracker.upsertApiCallUsage('older', final, { streamPrompt: 'final' });
    tracker.upsertApiCallUsage('child', estimate, { updateContext: false, streamPrompt: 'provisional' });
    tracker.upsertApiCallUsage('child', final, { updateContext: false, streamPrompt: 'final' });
    expect(tracker.snapshot().contextTokens).toBe(80);
    expect(tracker.getRequestMetering().models[0]).toMatchObject({ inputTokens: 10, cacheReadTokens: 60, outputTokens: 20 });
    tracker.beginTurn();
    tracker.endTurn();
    expect(tracker.getRequestMetering().models[0]).toMatchObject({ inputTokens: 90, cacheReadTokens: 60, outputTokens: 20 });
  });

  it('clears request segments at both beginTurn and endTurn boundaries', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 10, outputTokens: 1 });
    tracker.beginTurn();
    expect(tracker.getTurnUsageSegments()).toEqual([]);

    tracker.ingestApiCallUsage({ inputTokens: 20, outputTokens: 2 });
    const captured = tracker.getTurnUsageSegments();
    tracker.endTurn({ inputTokens: 20, outputTokens: 2 });
    expect(captured).toEqual([
      { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0 },
    ]);
    expect(tracker.getTurnUsageSegments()).toEqual([]);
  });

  it('adds result-only cache tokens to cache stats without double counting prior usage', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 10, outputTokens: 0 });

    tracker.ingestTurnAggregateCacheStats({
      inputTokens: 10,
      cacheReadTokens: 90,
      cacheCreateTokens: 5,
    });

    const stats = tracker.getCacheStats();
    expect(stats.turn).toMatchObject({
      read: 90,
      create: 5,
      uncachedInput: 10,
      apiCalls: 1,
    });
    expect(stats.turn.hitRate).toBeCloseTo(90 / 105);
    expect(stats.session).toMatchObject({
      read: 90,
      create: 5,
      uncachedInput: 10,
      apiCalls: 1,
    });
  });
});

describe('UsageTracker.markContextOverflow', () => {
  it('locks contextTokens to the window when below it (fresh tracker after restart)', () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    expect(tracker.snapshot().contextTokens).toBe(0);

    tracker.markContextOverflow();
    expect(tracker.snapshot()).toMatchObject({ contextTokens: 272_000, contextWindow: 272_000 });
  });

  it('locks contextTokens to the window when a previous successful turn left a lower value', () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    tracker.ingestApiCallUsage({ inputTokens: 1_000, outputTokens: 10, cacheReadTokens: 199_000 });
    expect(tracker.snapshot().contextTokens).toBe(200_000);

    tracker.markContextOverflow();
    expect(tracker.snapshot().contextTokens).toBe(272_000);
  });

  it('keeps the real reading when it already meets/exceeds the window', () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    tracker.ingestApiCallUsage({ inputTokens: 280_000, outputTokens: 10 });

    tracker.markContextOverflow();
    expect(tracker.snapshot().contextTokens).toBe(280_000);
  });

  it('is a no-op when the window is unknown ("无估算" principle)', () => {
    const tracker = new UsageTracker();
    tracker.ingestApiCallUsage({ inputTokens: 5_000, outputTokens: 10 });

    tracker.markContextOverflow();
    expect(tracker.snapshot()).toMatchObject({ contextTokens: 5_000, contextWindow: 0 });
  });

  it('survives endTurn without replaceLastApi (the failed-turn zero delta must not wipe it)', () => {
    const tracker = new UsageTracker();
    tracker.setContextWindow(272_000);
    tracker.markContextOverflow();

    const snap = tracker.endTurn({ inputTokens: 0, outputTokens: 0, replaceLastApi: false });
    expect(snap.contextTokens).toBe(272_000);
    expect(tracker.snapshot().contextTokens).toBe(272_000);
  });
});

it('retains per-model metering across turn boundaries without recounting split frames', () => {
  const tracker = new UsageTracker();
  tracker.upsertApiCallUsage('one', { model: 'astra', inputTokens: 10, outputTokens: 0 });
  tracker.upsertApiCallUsage('one', { model: 'astra', inputTokens: 10, outputTokens: 4 });
  const first = tracker.getRequestMetering();
  tracker.endTurn();
  tracker.beginTurn();
  tracker.ingestApiCallUsage({ model: 'sol', inputTokens: 3, outputTokens: 2 });
  const next = tracker.getRequestMetering();
  expect(next.epoch).toBe(first.epoch);
  expect(next.models).toMatchObject([
    { model: 'astra', inputTokens: 10, outputTokens: 4 },
    { model: 'sol', inputTokens: 3, outputTokens: 2 },
  ]);
});

it('preserves initial requestedAt across incremental upsertApiCallUsage updates', () => {
  const tracker = new UsageTracker();
  const dispatchedAt = Date.parse('2026-12-22T11:59:59+08:00');
  const finishedAt = Date.parse('2026-12-22T12:00:05+08:00');
  tracker.upsertApiCallUsage('req-1', {
    model: 'deepseek-v4-pro',
    inputTokens: 100_000,
    outputTokens: 0,
    requestedAt: dispatchedAt,
  });
  tracker.upsertApiCallUsage('req-1', {
    model: 'deepseek-v4-pro',
    inputTokens: 100_000,
    outputTokens: 500,
    requestedAt: finishedAt,
    complete: true,
  });
  expect(tracker.getTurnUsageSegments()[0]).toMatchObject({
    id: 'req-1',
    requestedAt: dispatchedAt,
    outputTokens: 500,
    complete: true,
  });
});

it('does not mark context measured when prompt tokens are all zero', () => {
  const fromDelta = new UsageTracker();
  fromDelta.upsertApiCallUsage('req-1', {
    model: 'deepseek-v4-flash-promo',
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    complete: true,
  }, { streamPrompt: 'final' });
  expect(fromDelta.hasMeasuredContext).toBe(false);
  expect(fromDelta.snapshot().contextTokens).toBe(0);

  const fromEndTurn = new UsageTracker();
  fromEndTurn.endTurn({
    inputTokens: 0,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
  });
  expect(fromEndTurn.hasMeasuredContext).toBe(false);
  expect(fromEndTurn.snapshot().contextTokens).toBe(0);

  const fromCacheCompletion = new UsageTracker();
  fromCacheCompletion.endTurn({
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    lastApiCacheCompletion: { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
  });
  expect(fromCacheCompletion.hasMeasuredContext).toBe(false);
  expect(fromCacheCompletion.snapshot().contextTokens).toBe(0);

  fromEndTurn.endTurn({
    inputTokens: 10,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
  });
  expect(fromEndTurn.hasMeasuredContext).toBe(true);
});

it('keeps a measured context across later all-zero prompt snapshots and stop results', () => {
  const tracker = new UsageTracker();
  tracker.setContextWindow(1_048_576);
  tracker.upsertApiCallUsage('req-1', {
    model: 'claude-opus-4-6',
    inputTokens: 320_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    complete: false,
  }, { streamPrompt: 'provisional' });
  tracker.upsertApiCallUsage('req-1', {
    model: 'claude-opus-4-6',
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    complete: true,
  }, { streamPrompt: 'final' });
  expect(tracker.snapshot().contextTokens).toBe(320_000);
  expect(tracker.hasMeasuredContext).toBe(true);

  const stopped = tracker.endTurn({
    inputTokens: 0,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    replaceLastApi: true,
  });
  expect(stopped.contextTokens).toBe(320_000);
  expect(tracker.snapshot().contextTokens).toBe(320_000);
});

it('keeps a measured context across zero cache completion and later zero-prompt turns', () => {
  const tracker = new UsageTracker();
  tracker.setContextWindow(1_048_576);
  tracker.endTurn({
    inputTokens: 320_000,
    outputTokens: 12,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    replaceLastApi: true,
  });
  expect(tracker.snapshot().contextTokens).toBe(320_000);

  const cacheCompletion = tracker.endTurn({
    inputTokens: 10,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    replaceLastApi: false,
    lastApiCacheCompletion: { inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
  });
  expect(cacheCompletion.contextTokens).toBe(320_000);

  tracker.upsertApiCallUsage('next', {
    model: 'claude-opus-4-6',
    inputTokens: 0,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    complete: true,
  }, { streamPrompt: 'final' });
  expect(tracker.snapshot().contextTokens).toBe(320_000);
});

it('updates context to a smaller positive reading after compaction', () => {
  const compacted = new UsageTracker();
  compacted.setContextWindow(1_048_576);
  compacted.upsertApiCallUsage('before', { inputTokens: 320_000, outputTokens: 1 });
  compacted.setContextTokensAfterCompact(120_000);
  expect(compacted.snapshot().contextTokens).toBe(120_000);
  compacted.upsertApiCallUsage('after', { inputTokens: 80_000, outputTokens: 1 });
  expect(compacted.snapshot().contextTokens).toBe(80_000);
  expect(compacted.hasMeasuredContext).toBe(true);

  const pending = new UsageTracker();
  pending.setContextWindow(1_048_576);
  pending.upsertApiCallUsage('before', { inputTokens: 320_000, outputTokens: 1 });
  pending.setContextTokensAfterCompact(0);
  pending.endTurn({ inputTokens: 100_000, outputTokens: 2, cacheReadTokens: 0, cacheCreateTokens: 0 });
  expect(pending.snapshot().contextTokens).toBe(100_000);
  expect(pending.hasMeasuredContext).toBe(true);
});
