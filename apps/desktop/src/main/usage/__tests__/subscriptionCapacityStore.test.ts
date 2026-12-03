/**
 * Tests for SubscriptionCapacityStore (owner-scoped atomic persistence) and
 * subscriptionCapacityRuntime (multi-pool plugin extraction & end-to-end calibration).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
} from '@cindy/maker-shared/subscription-capacity';

vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-a',
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (name: string) => path.join(os.tmpdir(), name),
}));

import { SubscriptionCapacityStore } from '../subscriptionCapacityStore.js';
import {
  extractPluginCapacityWindows,
  observePluginEngineCapacityQuota,
  readPluginEngineCapacityEstimates,
} from '../subscriptionCapacityRuntime.js';

describe('SubscriptionCapacityStore & runtime extraction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-capacity-store-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists samples atomically, isolates by owner file path, and contains no PII fields', () => {
    let activeOwner = 'owner-a';
    const fileFor = () => path.join(tmpDir, activeOwner, 'subscription-capacity-samples.json');
    const store = new SubscriptionCapacityStore(fileFor, 0);
    const notified = vi.fn();
    store.subscribe(notified);

    const t0 = Date.UTC(2026, 11, 2, 8, 0, 0);
    const resetAt = t0 + 5 * 86_400_000;

    store.observeQuota({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: resetAt,
      windowMinutes: 10_080,
      atMs: t0,
    });
    store.recordTurn({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 11,
      tokens: 2_200_000,
      cacheReadTokens: 1_760_000,
      atMs: t0 + 60_000,
    });
    const first = store.observeQuota({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 15,
      resetsAtMs: resetAt,
      windowMinutes: 10_080,
      atMs: t0 + 120_000,
    });
    expect(first.sampleEmitted).toBe(true);
    expect(notified).toHaveBeenCalledTimes(1);

    store.recordTurn({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usd: 11.5,
      tokens: 2_300_000,
      cacheReadTokens: 1_840_000,
      atMs: t0 + 180_000,
    });
    store.observeQuota({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 20,
      resetsAtMs: resetAt,
      windowMinutes: 10_080,
      atMs: t0 + 240_000,
    });

    // Reload from disk in a fresh store instance.
    const reloaded = new SubscriptionCapacityStore(fileFor, 0);
    const estimate = reloaded.readEstimate('anthropic:default', CAPACITY_WEEKLY_POOL_KEY, {
      remainingPercent: 80,
      nowMs: t0 + 300_000,
    });
    expect(estimate?.status).toBe('ready');
    expect(estimate?.fullUsd).toBeCloseTo(227.5, 2);
    expect(estimate?.remainingUsd).toBeCloseTo(227.5 * 0.8, 2);

    // Owner B cannot see Owner A's persisted samples.
    activeOwner = 'owner-b';
    expect(reloaded.readEstimate('anthropic:default', CAPACITY_WEEKLY_POOL_KEY)).toBeNull();

    // Verify stored JSON contains no emails/tokens keys.
    const rawText = fs.readFileSync(path.join(tmpDir, 'owner-a', 'subscription-capacity-samples.json'), 'utf8');
    expect(rawText).not.toContain('email');
    expect(rawText).not.toContain('accessToken');
  });

  it('tracks multi-pool plugin engine accounts (Gemini vs Claude & GPT) independently', () => {
    const store = new SubscriptionCapacityStore(
      () => path.join(tmpDir, 'plugin-pools.json'),
      0,
    );
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const weekReset = now + 4 * 86_400_000;
    const usage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: now + 5 * 3_600_000, windowMinutes: 300 },
        { label: 'Gemini Models · Weekly', remainingPercent: 90, resetsAt: weekReset, windowMinutes: 10_080 },
        { label: 'Claude and GPT Models · 5h', remainingPercent: 80, resetsAt: now + 5 * 3_600_000, windowMinutes: 300 },
        { label: 'Claude and GPT Models · Weekly', remainingPercent: 70, resetsAt: weekReset, windowMinutes: 10_080 },
      ],
    };

    const extracted = extractPluginCapacityWindows(usage, now);
    expect(extracted).toEqual([
      {
        poolKey: capacityGroupPoolKey('Gemini'),
        poolLabel: 'Gemini',
        windowMinutes: 10_080,
        usedPercent: 10,
        resetsAtMs: weekReset,
      },
      {
        poolKey: capacityGroupPoolKey('Claude & GPT'),
        poolLabel: 'Claude & GPT',
        windowMinutes: 10_080,
        usedPercent: 30,
        resetsAtMs: weekReset,
      },
    ]);

    observePluginEngineCapacityQuota('antigravity:agy', 'default', usage, now, store);

    // Spend only on Claude & GPT pool (+20% in one heavy session -> ready!).
    store.recordTurn({
      accountScopeKey: 'plugin:antigravity:agy:default',
      poolKey: capacityGroupPoolKey('Claude & GPT'),
      poolLabel: 'Claude & GPT',
      usd: 18,
      tokens: 3_600_000,
      cacheReadTokens: 2_880_000,
      atMs: now + 60_000,
    });
    const nextUsage = {
      updatedAt: now + 120_000,
      windows: [
        ...usage.windows.slice(0, 3),
        { label: 'Claude and GPT Models · Weekly', remainingPercent: 50, resetsAt: weekReset, windowMinutes: 10_080 },
      ],
    };
    observePluginEngineCapacityQuota('antigravity:agy', 'default', nextUsage, now + 120_000, store);

    const estimates = readPluginEngineCapacityEstimates('antigravity:agy', 'default', nextUsage, now + 120_000, store);
    expect(estimates).toHaveLength(2);
    const gemini = estimates.find((e) => e.poolLabel === 'Gemini');
    const claudeGpt = estimates.find((e) => e.poolLabel === 'Claude & GPT');
    expect(gemini?.status).toBe('warming');
    expect(claudeGpt?.status).toBe('ready');
    expect(claudeGpt?.fullUsd).toBeCloseTo(90, 2);
    expect(claudeGpt?.remainingUsd).toBeCloseTo(45, 2);
  });

  it('never writes to relative paths on disk when ownerScopedUserDataPath is synthetically mocked', () => {
    const relativeDir = `relative-owner-capacity-test-${process.pid}`;
    const store = new SubscriptionCapacityStore(
      () => `${relativeDir}/subscription-capacity-samples.json`,
      0,
    );
    const t0 = Date.UTC(2026, 11, 2, 14, 0, 0);
    store.observeQuota({
      accountScopeKey: 'openai:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 10,
      resetsAtMs: t0 + 86_400_000,
      windowMinutes: 10_080,
      atMs: t0,
    });
    store.flush();
    expect(fs.existsSync(path.resolve(relativeDir))).toBe(false);
    expect(store.readEstimate('openai:default', CAPACITY_WEEKLY_POOL_KEY)?.status).toBe('warming');
  });
});
