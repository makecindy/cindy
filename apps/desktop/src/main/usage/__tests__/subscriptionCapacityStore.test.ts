/**
 * Tests for SubscriptionCapacityStore (owner-scoped atomic persistence) and
 * subscriptionCapacityRuntime (multi-pool plugin extraction & end-to-end calibration).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
} from '@cindy/maker-shared/subscription-capacity';
import { pluginEngineProviderId } from '../../plugin-engine-accounts/ids.js';

const readCodexUsage = vi.hoisted(() => vi.fn());
vi.mock('../../subscription-accounts/runtime.js', () => ({ readCachedSubscriptionPoolUsage: readCodexUsage }));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-a',
  getDataOwnerLifetime: () => 0,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (name: string) => path.join(os.tmpdir(), name),
}));

import { SubscriptionCapacityStore } from '../subscriptionCapacityStore.js';
import {
  clearXaiAccountCapacity,
  extractCodexCapacityWindows,
  extractPluginCapacityWindows,
  observeCodexProviderCapacityQuota,
  observePluginEngineCapacityQuota,
  observeClaudeCapacityQuota,
  observeXaiCapacityQuota,
  xaiCapacityAccountKey,
  readMenubarCapacityEstimates,
  readPluginEngineCapacityEstimates,
  readSubscriptionCapacityForTarget,
  recordSubscriptionCapacityTurn,
  markLocalCapacityTurnInFlight,
  clearLocalCapacityTurnInFlight,
} from '../subscriptionCapacityRuntime.js';

describe('SubscriptionCapacityStore & runtime extraction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-capacity-store-'));
  });

  afterEach(() => {
    readCodexUsage.mockReset();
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

  it.each([undefined, 'gemini-flash'])('calibrates a single named plugin pool with model scope %j', (modelScope) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'single-plugin-pool.json'), 0);
    const now = Date.UTC(2026, 11, 2, 12);
    const window = { label: 'Gemini Models · Weekly', remainingPercent: 100, resetsAt: now + 7 * 86_400_000,
      ...(modelScope ? { models: [modelScope] } : {}) };
    observePluginEngineCapacityQuota('antigravity:agy', 'default', { updatedAt: now, windows: [window] }, now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'capacity-plugin-session', agentKind: 'acp', providerId: pluginEngineProviderId('antigravity:agy'),
      model: 'gemini-flash', billingRoute: 'subscription', atMs: now + 1_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    const next = { updatedAt: now + 2_000, windows: [{ ...window, remainingPercent: 80 }] };
    observePluginEngineCapacityQuota('antigravity:agy', 'default', next, now + 2_000, store);
    expect(readPluginEngineCapacityEstimates('antigravity:agy', 'default', next, now + 2_000, store))
      .toMatchObject([{ poolKey: CAPACITY_WEEKLY_POOL_KEY, status: 'ready', fullUsd: 75 }]);
  });

  it('does not attribute a second engine or expose a legacy coding-plan pool keyed only by provider', () => {
    const fileFor = () => path.join(tmpDir, 'unverified-provider.json');
    const store = new SubscriptionCapacityStore(fileFor, 0);
    const providerId = 'zhipu-coding';
    const sessionId = 'pi-separate-account';
    const now = Date.UTC(2026, 11, 2, 12);
    const resetsAtMs = now + 5 * 3_600_000;
    const window = { accountScopeKey: 'provider:zhipu-coding', poolKey: CAPACITY_FIVE_HOUR_POOL_KEY, windowMinutes: 300, resetsAtMs };
    store.observeQuota({ ...window, usedPercent: 10, atMs: now });
    store.recordTurn({ ...window, usd: 15, tokens: 100_000, cacheReadTokens: 0, atMs: now + 1_000 });
    store.observeQuota({ ...window, usedPercent: 30, atMs: now + 2_000 });
    store.flush();
    const restarted = new SubscriptionCapacityStore(fileFor);
    expect(restarted.readPoolRecords(window.accountScopeKey)[0]?.samples).toHaveLength(1);

    expect(recordSubscriptionCapacityTurn({
      providerId, sessionId, agentKind: 'pi', model: 'glm', billingRoute: 'provider-api', atMs: now + 3_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, restarted)).toBe(false);
    expect(readSubscriptionCapacityForTarget({ providerId, sessionId }, now + 3_000, restarted)).toEqual([]);
    expect(readMenubarCapacityEstimates({
      kind: 'subscription', id: providerId, providerId, family: 'zhipu', logoSvg: '', brand: 'GLM',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now + 2_000,
      windows: [{ kind: 'session', usedPercent: 30, resetsAtMs, windowMinutes: 300 }],
    }, now + 3_000, restarted)).toEqual([]);
  });

  it('holds a pool baseline while a turn of the same family is still in flight', () => {
    const fileFor = () => path.join(tmpDir, 'in-flight-pools.json');
    const store = new SubscriptionCapacityStore(fileFor, 0);
    const providerId = 'xai';
    const sessionId = 'in-flight-xai-session';
    const now = Date.UTC(2026, 11, 3, 9);
    const resetsAt = now + 4 * 86_400_000;
    const snapshot = { creditUsagePercent: 0, resetsAt: resetsAt / 1000, updatedAt: now };
    const usedPercentAt = (percent: number, atMs: number) => ({ ...snapshot, creditUsagePercent: percent, updatedAt: atMs });
    const active = () => store.readPoolRecords(xaiCapacityAccountKey(providerId))[0]?.active;

    observeXaiCapacityQuota(providerId, snapshot, now, store);
    markLocalCapacityTurnInFlight(sessionId, providerId);
    // The turn's own consumption reaches the quota endpoint before its usage settles.
    observeXaiCapacityQuota(providerId, usedPercentAt(6, now + 1_000), now + 1_000, store);
    expect(active()?.baselineUsedPercent).toBe(0);
    expect(store.readPoolRecords(xaiCapacityAccountKey(providerId))[0]?.samples).toHaveLength(0);

    expect(recordSubscriptionCapacityTurn({
      sessionId, agentKind: 'pi', providerId, model: 'grok', billingRoute: 'subscription', atMs: now + 2_000,
      money: { amount: 40, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 240_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    // A settled turn clears its marker before the usage is recorded; the next reading pairs with it.
    clearLocalCapacityTurnInFlight(sessionId);
    observeXaiCapacityQuota(providerId, usedPercentAt(8, now + 3_000), now + 3_000, store);
    expect(store.readPoolRecords(xaiCapacityAccountKey(providerId))[0]?.samples)
      .toMatchObject([{ deltaPercent: 8, usd: 40, fullUsd: 500 }]);

    // The next turn is running: the rise keeps holding instead of moving the baseline.
    markLocalCapacityTurnInFlight(sessionId, providerId);
    observeXaiCapacityQuota(providerId, usedPercentAt(11, now + 4_000), now + 4_000, store);
    expect(active()?.baselineUsedPercent).toBe(8);

    clearLocalCapacityTurnInFlight(sessionId);
    observeXaiCapacityQuota(providerId, usedPercentAt(12, now + 5_000), now + 5_000, store);
    expect(active()?.baselineUsedPercent).toBe(12);
  });

  it('holds the baseline for default-routed native subscriptions that have no explicit provider', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'default-route-in-flight.json'), 0);
    const now = Date.UTC(2026, 11, 3, 12);
    const resetSec = Math.floor((now + 5 * 86_400_000) / 1000);
    const claudeAt = (utilization: number) => ({ sevenDay: { utilization, resetsAt: resetSec } });

    observeClaudeCapacityQuota('default', claudeAt(0), now, store);
    markLocalCapacityTurnInFlight('claude-default-session', undefined, 'claude-sonnet-4-6', 'claude-code');
    observeClaudeCapacityQuota('default', claudeAt(6), now + 1_000, store);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.baselineUsedPercent).toBe(0);
    clearLocalCapacityTurnInFlight('claude-default-session');
    observeClaudeCapacityQuota('default', claudeAt(7), now + 2_000, store);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.baselineUsedPercent).toBe(7);

    const generic = { limitId: 'codex', secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: resetSec } };
    observeCodexProviderCapacityQuota('openai', generic, now, store);
    markLocalCapacityTurnInFlight('codex-default-session', undefined, 'gpt-5.4', 'codex');
    observeCodexProviderCapacityQuota(
      'openai', { ...generic, secondary: { ...generic.secondary, usedPercent: 16 } }, now + 1_000, store,
    );
    expect(store.readPoolRecords('openai:default')[0]?.active?.baselineUsedPercent).toBe(10);
    clearLocalCapacityTurnInFlight('codex-default-session');
    observeCodexProviderCapacityQuota(
      'openai', { ...generic, secondary: { ...generic.secondary, usedPercent: 17 } }, now + 2_000, store,
    );
    expect(store.readPoolRecords('openai:default')[0]?.active?.baselineUsedPercent).toBe(17);
  });

  it('reads the native Grok estimate and discards it durably when the signed-in account changes', () => {
    const fileFor = () => path.join(tmpDir, 'provider-pools.json');
    const store = new SubscriptionCapacityStore(fileFor, 0);
    const providerId = 'xai';
    const now = Date.UTC(2026, 11, 2, 12);
    const resetsAt = now + 4 * 86_400_000;
    const snapshot = {
      creditUsagePercent: 10, resetsAt: resetsAt / 1000, updatedAt: now,
    };
    observeXaiCapacityQuota(providerId, snapshot, now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'capacity-xai-session', agentKind: 'pi', providerId,
      model: 'grok', billingRoute: 'subscription', atMs: now + 1_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    observeXaiCapacityQuota(providerId, { ...snapshot, creditUsagePercent: 30, updatedAt: now + 2_000 }, now + 2_000, store);
    const restarted = new SubscriptionCapacityStore(fileFor);
    expect(readMenubarCapacityEstimates({
      kind: 'subscription', id: providerId, providerId, family: 'grok', logoSvg: '', brand: 'Grok',
      account: null, plan: null, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now + 2_000,
      windows: [{ kind: 'week', usedPercent: 30, resetsAtMs: resetsAt, windowMinutes: 10_080 }],
    }, now + 2_000, restarted)).toMatchObject([{ poolKey: CAPACITY_WEEKLY_POOL_KEY, status: 'ready', fullUsd: 75 }]);
    expect(readSubscriptionCapacityForTarget({ providerId }, now + 2_000, restarted))
      .toMatchObject([{ poolKey: CAPACITY_WEEKLY_POOL_KEY, status: 'ready', fullUsd: 75 }]);

    clearXaiAccountCapacity(providerId, restarted);
    expect(new SubscriptionCapacityStore(fileFor).readPoolRecords(xaiCapacityAccountKey(providerId))).toEqual([]);
  });

  it('extracts Codex webSnapshot, isolates 5h pools, and blocks BYOK provider-api turns from polluting subscription pools', () => {
    const now = Date.UTC(2026, 11, 2, 15, 0, 0);
    const futureSec = Math.floor((now + 4 * 86_400_000) / 1000);
    const codexWeb = extractCodexCapacityWindows(
      {
        webSnapshot: {
          secondary: { usedPercent: 35, windowMinutes: 10_080, resetsAt: futureSec },
        },
      },
      now,
    );
    expect(codexWeb).toHaveLength(1);
    expect(codexWeb[0]?.poolKey).toBe(CAPACITY_WEEKLY_POOL_KEY);
    expect(codexWeb[0]?.usedPercent).toBe(35);

    const codexFiveHour = extractCodexCapacityWindows({
      primary: { usedPercent: 40, windowMinutes: 300, resetsAt: futureSec },
    }, now);
    expect(codexFiveHour[0]?.poolKey).toBe(CAPACITY_FIVE_HOUR_POOL_KEY);

    const store = new SubscriptionCapacityStore(
      () => path.join(tmpDir, 'byok-isolation.json'),
      0,
    );
    store.observeQuota({
      accountScopeKey: 'anthropic:default',
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      usedPercent: 20,
      resetsAtMs: now + 4 * 86_400_000,
      windowMinutes: 10_080,
      atMs: now,
    });
    const polluted = recordSubscriptionCapacityTurn(
      {
        sessionId: 'sess-byok',
        agentKind: 'claude-code',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        billingRoute: 'provider-api',
        money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
        tokens: { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
        atMs: now + 10_000,
      },
      store,
    );
    expect(polluted).toBe(false);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.segmentUsd).toBe(0);
  });

  it('calibrates Codex from the generic bucket without mixing model-specific turns or quota updates', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'codex-pools.json'), 0);
    const now = Date.UTC(2026, 11, 2, 12);
    const generic = {
      limitId: 'codex', secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: now / 1000 + 604_800 },
    };
    const promo = {
      limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark',
      secondary: { ...generic.secondary, usedPercent: 43 },
    };
    readCodexUsage.mockReturnValue({ codex: { buckets: { codex: generic, [promo.limitId]: promo } } });
    observeCodexProviderCapacityQuota('openai', generic, now, store);
    const signal = {
      sessionId: 'capacity-codex-session', agentKind: 'codex' as const, providerId: 'openai',
      billingRoute: 'subscription' as const,
      money: { amount: 15, currency: 'USD' as const, kind: 'actual-cost' as const, approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    };
    expect(recordSubscriptionCapacityTurn({ ...signal, model: 'gpt-5.3-codex-spark', atMs: now + 100 }, store)).toBe(false);
    expect(recordSubscriptionCapacityTurn({ ...signal, model: 'gpt-5.4', atMs: now + 200 }, store)).toBe(true);
    observeCodexProviderCapacityQuota('openai', promo, now + 300, store);
    observeCodexProviderCapacityQuota('openai', { secondary: promo.secondary }, now + 400, store);
    observeCodexProviderCapacityQuota('openai', { ...promo, appServerBuckets: { [promo.limitId]: promo } }, now + 500, store);
    observeCodexProviderCapacityQuota('openai', { ...generic, secondary: { ...generic.secondary, usedPercent: 30 } }, now + 600, store);
    expect(store.readEstimate('openai:default', CAPACITY_WEEKLY_POOL_KEY, { nowMs: now + 600 }))
      .toMatchObject({ status: 'ready', sampleCount: 1, fullUsd: 75 });
  });
});
