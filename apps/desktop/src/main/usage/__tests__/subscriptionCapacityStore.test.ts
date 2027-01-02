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
const accounts = vi.hoisted(() => ({ bindings: new Map<string, string>(), placed: new Map<string, string>() }));
vi.mock('../../subscription-accounts/store.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readAccountBinding: (key: string, kind: string) => {
    const accountId = accounts.bindings.get(`${kind}|${key}`);
    return accountId ? { accountId } : undefined;
  },
}));
vi.mock('../../subscription-accounts/placement.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../subscription-accounts/placement.js')>();
  return {
    ...original,
    accountProviderId: (kind: string, accountId: string) => accounts.placed.get(`${kind}|${accountId}`) ?? kind,
    resolveSubscriptionPoolProvider: (providerId: string | null | undefined) => {
      for (const [key, placedProvider] of accounts.placed) {
        if (providerId !== placedProvider) continue;
        const [kind, ownAccount] = key.split('|');
        return { kind, providerId, ownAccount, created: true };
      }
      return original.resolveSubscriptionPoolProvider(providerId);
    },
  };
});

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner-a',
  getDataOwnerLifetime: () => 0,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (name: string) => path.join(os.tmpdir(), name),
}));

import { SubscriptionCapacityStore } from '../subscriptionCapacityStore.js';
import { pluginCapacityAccountKey, resolveObservedPluginCapacityPool } from '../subscriptionCapacityQuota.js';
import {
  clearXaiAccountCapacity,
  beginLocalCapacityBooking,
  capacityBookingSpan,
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
  observeCodexCapacityQuota,
  settleLocalCapacityTurn,
} from '../subscriptionCapacityRuntime.js';

describe('SubscriptionCapacityStore & runtime extraction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-capacity-store-'));
  });

  afterEach(() => {
    readCodexUsage.mockReset();
    accounts.bindings.clear();
    accounts.placed.clear();
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps an unlabelled v1 account until a known plan changes and persists its new sampling boundary', () => {
    const file = path.join(tmpDir, 'capacity.json');
    const store = new SubscriptionCapacityStore(() => file, 0);
    const accountScopeKey = 'plugin:antigravity:agy:default';
    for (const [poolKey, windowMinutes] of [['weekly', 10_080], ['5h', 300]] as const) {
      store.observeQuota({ accountScopeKey, poolKey, windowMinutes, usedPercent: 40, resetsAtMs: null, atMs: 100 });
    }
    store.resetMemoryCache();
    const old = store.readPoolRecords(accountScopeKey);
    expect(old).toHaveLength(2);
    store.reconcileGooglePlan(accountScopeKey, 'user@example.test', 'pro', 200);
    store.resetMemoryCache();
    expect(store.readPoolRecords(accountScopeKey)).toEqual(old);
    store.reconcileGooglePlan(accountScopeKey, 'USER@example.test', 'pro', 300);
    expect(store.readPoolRecords(accountScopeKey)).toEqual(old);
    store.reconcileGooglePlan(accountScopeKey, 'user@example.test', 'ultra', 400);
    store.resetMemoryCache();
    expect(store.googlePlan(accountScopeKey)?.changedAtMs).toBe(400);
    expect(store.readPoolRecords(accountScopeKey)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('example.test');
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

    const reloaded = new SubscriptionCapacityStore(fileFor, 0);
    const estimate = reloaded.readEstimate('anthropic:default', CAPACITY_WEEKLY_POOL_KEY, {
      remainingPercent: 80,
      nowMs: t0 + 300_000,
    });
    expect(estimate?.status).toBe('ready');
    expect(estimate?.fullUsd).toBeCloseTo(225, 2);
    expect(estimate?.remainingUsd).toBeCloseTo(225 * 0.8, 2);

    activeOwner = 'owner-b';
    expect(reloaded.readEstimate('anthropic:default', CAPACITY_WEEKLY_POOL_KEY)).toBeNull();

    const rawText = fs.readFileSync(path.join(tmpDir, 'owner-a', 'subscription-capacity-samples.json'), 'utf8');
    expect(rawText).not.toContain('email');
    expect(rawText).not.toContain('accessToken');
  });

  it('does not learn plugin capacity from a shortened report', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'plugin-shortened.json'), 0);
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const windows = [{ label: 'Gemini Models · Weekly', remainingPercent: 90, resetsAt: now + 86_400_000, windowMinutes: 10_080 }];
    observePluginEngineCapacityQuota('antigravity:agy', 'shortened', { updatedAt: now, windows, windowsTruncated: true }, now, store);
    expect(resolveObservedPluginCapacityPool('plugin:antigravity:agy:shortened', 'gemini-4-neon', now)).toBeUndefined();
    observePluginEngineCapacityQuota('antigravity:agy', 'shortened', { updatedAt: now, windows }, now, store);
    expect(resolveObservedPluginCapacityPool('plugin:antigravity:agy:shortened', 'gemini-4-neon', now)).toMatchObject({ poolKey: 'weekly' });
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

  it.each([false, true])('resolves observed capacity from the original scope snapshot before expiry (resolved=%s)', resolved => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'scope-expiry.json'), 0);
    const now = Date.UTC(2026, 11, 14, 12);
    const usage = { updatedAt: now, windows: [
      { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt: now - 1, windowMinutes: 300, models: resolved ? ['gemini-4-neon'] : [] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 86_400_000, windowMinutes: 10080, models: [] },
    ] };
    observePluginEngineCapacityQuota('antigravity:agy', 'scope-expiry', usage, now, store);
    const selected = resolveObservedPluginCapacityPool(pluginCapacityAccountKey('antigravity:agy', 'scope-expiry'), 'claude-opus-4-7', now);
    if (resolved) expect(selected).toBeNull();
    else expect(selected).toMatchObject({ poolKey: CAPACITY_WEEKLY_POOL_KEY });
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

  it('rejects cross-pool Antigravity capacity attribution when only a lone non-matching named pool is live', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'lone-claude-agy-pool.json'), 0);
    const now = Date.UTC(2026, 11, 2, 12);
    const claudeWindow = { label: 'Claude Models · Weekly', remainingPercent: 100, resetsAt: now + 7 * 86_400_000 };
    observePluginEngineCapacityQuota('antigravity:agy', 'default', { updatedAt: now, windows: [claudeWindow] }, now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'capacity-agy-gemini', agentKind: 'acp', providerId: pluginEngineProviderId('antigravity:agy'),
      model: 'gemini-flash', billingRoute: 'subscription', atMs: now + 1_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(false);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'capacity-agy-claude', agentKind: 'acp', providerId: pluginEngineProviderId('antigravity:agy'),
      model: 'claude-opus-4-6', billingRoute: 'subscription', atMs: now + 1_500,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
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
    markLocalCapacityTurnInFlight(sessionId, providerId, null, 'pi', false, 1);
    observeXaiCapacityQuota(providerId, usedPercentAt(6, now + 1_000), now + 1_000, store);
    expect(active()?.baselineUsedPercent).toBe(0);
    expect(store.readPoolRecords(xaiCapacityAccountKey(providerId))[0]?.samples).toHaveLength(0);

    settleLocalCapacityTurn(sessionId, 1);
    const finishBooking = beginLocalCapacityBooking(sessionId, true, 1);
    expect(recordSubscriptionCapacityTurn({
      sessionId, agentKind: 'pi', providerId, model: 'grok', billingRoute: 'subscription', atMs: now + 2_000,
      money: { amount: 40, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 240_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    finishBooking?.();
    observeXaiCapacityQuota(providerId, usedPercentAt(8, now + 3_000), now + 3_000, store);
    expect(store.readPoolRecords(xaiCapacityAccountKey(providerId))[0]?.samples)
      .toMatchObject([{ deltaPercent: 8, usd: 40, fullUsd: 500 }]);

    markLocalCapacityTurnInFlight(sessionId, providerId, null, 'pi', false, 2);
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
    markLocalCapacityTurnInFlight('claude-default-session', undefined, 'claude-sonnet-4-6', 'claude-code', false, 1);
    observeClaudeCapacityQuota('default', claudeAt(6), now + 1_000, store);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.baselineUsedPercent).toBe(0);
    clearLocalCapacityTurnInFlight('claude-default-session');
    observeClaudeCapacityQuota('default', claudeAt(7), now + 2_000, store);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.baselineUsedPercent).toBe(7);

    const generic = { limitId: 'codex', secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: resetSec } };
    observeCodexProviderCapacityQuota('openai', generic, now, store);
    markLocalCapacityTurnInFlight('codex-default-session', undefined, 'gpt-5.4', 'codex', false, 1);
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

  it('holds an ended turn on its own account until the turn is recorded', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'settling-turn.json'), 0);
    const now = Date.UTC(2026, 11, 4, 9);
    vi.useFakeTimers({ now });
    const resetSec = Math.floor((now + 5 * 86_400_000) / 1000);
    const claudeAt = (utilization: number) => ({ sevenDay: { utilization, resetsAt: resetSec } });
    const active = (accountId: string) => store.readPoolRecords(`anthropic:${accountId}`)[0];
    accounts.bindings.set('anthropic|task:on-work', 'work');
    accounts.bindings.set('anthropic|task:unrecorded', 'work');
    observeClaudeCapacityQuota('default', claudeAt(10), now, store);
    observeClaudeCapacityQuota('work', claudeAt(20), now, store);

    markLocalCapacityTurnInFlight('on-work', 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    observeClaudeCapacityQuota('default', claudeAt(14), now + 1_000, store);
    expect(active('default')?.active?.baselineUsedPercent).toBe(14);

    settleLocalCapacityTurn('on-work', 1);
    const finishBooking = beginLocalCapacityBooking('on-work', true, 1);
    observeClaudeCapacityQuota('work', claudeAt(26), now + 2_000, store);
    expect(active('work')?.active).toMatchObject({ baselineUsedPercent: 20, segmentTurns: 0 });
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'on-work', agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5',
      billingRoute: 'subscription', atMs: now + 3_000,
      money: { amount: 30, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    finishBooking?.();
    observeClaudeCapacityQuota('work', claudeAt(26), now + 4_000, store);
    expect(active('work')?.samples).toMatchObject([{ deltaPercent: 6, usd: 30, fullUsd: 500 }]);

    markLocalCapacityTurnInFlight('unrecorded', 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    settleLocalCapacityTurn('unrecorded', 1);
    observeClaudeCapacityQuota('work', claudeAt(30), now + 5_000, store);
    expect(active('work')?.active?.baselineUsedPercent).toBe(26);
    vi.setSystemTime(now + 5_000 + 2 * 60_000 + 1);
    observeClaudeCapacityQuota('work', claudeAt(30), now + 5_000 + 2 * 60_000 + 1, store);
    expect(active('work')?.active?.baselineUsedPercent).toBe(30);
  });

  it('settles a reading taken while overlapping Claude turns run with the spend each turn made before it', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'overlapping-turns.json'), 0);
    const now = Date.UTC(2026, 11, 4, 9);
    const at = (seconds: number) => now + seconds * 1_000;
    vi.useFakeTimers({ now });
    const resetSec = Math.floor((now + 5 * 86_400_000) / 1000);
    const claudeAt = (utilization: number, seconds: number) =>
      observeClaudeCapacityQuota('work', { sevenDay: { utilization, resetsAt: resetSec } }, at(seconds), store);
    const pool = () => store.readPoolRecords('anthropic:work')[0];
    const runTurn = (sessionId: string, startSeconds: number) => {
      vi.setSystemTime(at(startSeconds));
      markLocalCapacityTurnInFlight(sessionId, 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    };
    const finishTurn = (sessionId: string, endSeconds: number, usd: number) => {
      vi.setSystemTime(at(endSeconds));
      settleLocalCapacityTurn(sessionId, 1);
      const finishBooking = beginLocalCapacityBooking(sessionId, true, 1);
      recordSubscriptionCapacityTurn({
        sessionId, agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5',
        billingRoute: 'subscription', atMs: at(endSeconds),
        money: { amount: usd, currency: 'USD', kind: 'actual-cost', approximate: false },
        tokens: { inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
      }, store);
      finishBooking?.();
    };
    for (const sessionId of ['first', 'second', 'third']) accounts.bindings.set(`anthropic|task:${sessionId}`, 'work');
    claudeAt(12, 0);

    runTurn('first', 0);
    finishTurn('first', 100, 100);
    runTurn('second', 100);
    runTurn('third', 150);
    vi.setSystemTime(at(200));
    claudeAt(22, 200);
    expect(pool()?.active?.pendingCut).toMatchObject({ baselineUsedPercent: 12, usedPercent: 22, segmentUsd: 100 });

    finishTurn('second', 300, 160);
    vi.setSystemTime(at(320));
    claudeAt(27, 320);
    expect(pool()?.samples).toEqual([]);

    finishTurn('third', 350, 80);
    vi.setSystemTime(at(360));
    claudeAt(29, 360);
    expect(pool()?.samples).toMatchObject([
      { deltaPercent: 10, usd: 200, fullUsd: 2_000, observedAtMs: at(200) },
      { deltaPercent: 7, usd: 140, fullUsd: expect.closeTo(2_000, 6), observedAtMs: at(360) },
    ]);
    expect(pool()?.active).toMatchObject({ baselineUsedPercent: 29, segmentUsd: 0 });
  });

  it('keeps a frozen reading open while a booking outlasts the settle window and drops it after a relaunch', async () => {
    const file = path.join(tmpDir, 'slow-booking.json');
    const store = new SubscriptionCapacityStore(() => file, 0);
    const now = Date.UTC(2026, 11, 4, 9);
    const at = (seconds: number) => now + seconds * 1_000;
    vi.useFakeTimers({ now });
    const sevenDay = (utilization: number) => ({ sevenDay: { utilization, resetsAt: Math.floor((now + 5 * 86_400_000) / 1000) } });
    const pool = () => store.readPoolRecords('anthropic:work')[0];
    for (const sessionId of ['booked', 'slow', 'later']) accounts.bindings.set(`anthropic|task:${sessionId}`, 'work');
    const bookTurn = (sessionId: string, seconds: number, usd: number) => {
      vi.setSystemTime(at(seconds));
      settleLocalCapacityTurn(sessionId, 1);
      const finish = beginLocalCapacityBooking(sessionId, true, 1);
      recordSubscriptionCapacityTurn({
        sessionId, agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5',
        billingRoute: 'subscription', atMs: at(seconds),
        money: { amount: usd, currency: 'USD', kind: 'actual-cost', approximate: false },
        tokens: { inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
      }, store);
      finish?.();
    };
    observeClaudeCapacityQuota('work', sevenDay(12), at(0), store);
    markLocalCapacityTurnInFlight('booked', 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    bookTurn('booked', 100, 100);
    markLocalCapacityTurnInFlight('slow', 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    vi.setSystemTime(at(200));
    observeClaudeCapacityQuota('work', sevenDay(22), at(200), store);
    vi.setSystemTime(at(210));
    markLocalCapacityTurnInFlight('later', 'anthropic', 'claude-opus-5-5', 'claude-code', false, 1);
    bookTurn('later', 240, 40);
    vi.setSystemTime(at(250));
    settleLocalCapacityTurn('slow', 1);
    const finishSlow = beginLocalCapacityBooking('slow', true, 1);
    vi.setSystemTime(at(250 + 3 * 60));
    observeClaudeCapacityQuota('work', sevenDay(23), at(250 + 3 * 60), store);
    expect(pool()?.samples).toEqual([]);
    expect(pool()?.active).toMatchObject({ segmentUsd: 40, pendingCut: { usedPercent: 22, segmentUsd: 100 } });

    store.flush();
    // reset-modules: 模拟应用重启，在途对话表随进程重新开始
    vi.resetModules();
    const relaunched = await import('../subscriptionCapacityRuntime.js');
    const { SubscriptionCapacityStore: RelaunchedStore } = await import('../subscriptionCapacityStore.js');
    const relaunchedStore = new RelaunchedStore(() => file, 0);
    relaunched.observeClaudeCapacityQuota('work', sevenDay(30), at(500), relaunchedStore);
    const [afterRelaunch] = relaunchedStore.readPoolRecords('anthropic:work');
    expect(afterRelaunch?.samples).toEqual([]);
    expect(afterRelaunch?.active).toMatchObject({ baselineUsedPercent: 30, segmentUsd: 0 });
    expect(afterRelaunch?.active?.pendingCut).toBeUndefined();
    finishSlow?.();
  });

  it('saves the discard-only reading that replaces a frozen one when the app relaunches mid-turn at an unchanged reading', () => {
    const fileFor = () => path.join(tmpDir, 'relaunch-discard.json');
    const store = new SubscriptionCapacityStore(fileFor, 0);
    const now = Date.UTC(2026, 11, 4, 9);
    const window = { accountScopeKey: 'anthropic:work', poolKey: CAPACITY_WEEKLY_POOL_KEY, windowMinutes: 10_080, resetsAtMs: now + 5 * 86_400_000, percentPrecision: 'integer' as const };
    store.observeQuota({ ...window, usedPercent: 12, atMs: now, localTurnTrackerId: 'launch-a' });
    store.recordTurn({ ...window, usd: 100, tokens: 200_000, cacheReadTokens: 0, atMs: now + 100_000, spanStartMs: now + 50_000 });
    store.observeQuota({ ...window, usedPercent: 22, atMs: now + 200_000, localTurnTrackerId: 'launch-a', localTurnInFlight: true, localTurnsUnbookedSinceMs: now + 150_000 });
    store.flush();
    expect(new SubscriptionCapacityStore(fileFor).readPoolRecords('anthropic:work')[0]?.active?.pendingCut).toMatchObject({ turnTrackerId: 'launch-a', usedPercent: 22 });

    store.observeQuota({ ...window, usedPercent: 22, atMs: now + 300_000, localTurnTrackerId: 'launch-b', localTurnInFlight: true, localTurnsUnbookedSinceMs: now + 250_000 });
    store.flush();
    const restored = new SubscriptionCapacityStore(fileFor).readPoolRecords('anthropic:work')[0];
    expect(restored?.samples).toEqual([]);
    expect(restored?.active?.pendingCut).toMatchObject({ turnTrackerId: 'launch-b', discard: true, atMs: now + 300_000 });
  });

  it('books a Codex turn to an account placed in another provider while the built-in route is off', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'placed-codex.json'), 0);
    const now = Date.UTC(2026, 11, 4, 12);
    const generic = {
      limitId: 'codex', secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: now / 1000 + 604_800 },
    };
    accounts.placed.set('openai|work', 'openai-sub-0000aaaa');
    accounts.bindings.set('openai|task:codex-work', 'work');
    readCodexUsage.mockImplementation((providerId: string, accountId: string) =>
      providerId === 'openai-sub-0000aaaa' && accountId === 'work' ? { codex: { buckets: { codex: generic } } } : null);
    observeCodexCapacityQuota('work', generic, now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'codex-work', agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5',
      billingRoute: 'subscription', atMs: now + 1_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    expect(store.readPoolRecords('openai:work')[0]?.active?.segmentUsd).toBe(15);
  });

  it.each(['codex', 'claude-code'] as const)('holds the created provider account for a prefixed model on a %s provider route', (agentKind) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'direct-model-provider.json'), 0);
    const now = Date.now();
    const providerId = 'openai-sub-0000aaaa';
    const model = 'chatgpt/gpt-5.5';
    const quota = (usedPercent: number) => ({
      limitId: 'codex', secondary: { usedPercent, windowMinutes: 10_080, resetsAt: now / 1000 + 604_800 },
    });
    accounts.placed.set('openai|work', providerId);
    readCodexUsage.mockImplementation((provider: string, accountId: string) =>
      provider === providerId && accountId === 'work' ? { codex: { buckets: { codex: quota(10) } } } : null);
    observeCodexCapacityQuota('work', quota(10), now, store);
    observeCodexCapacityQuota('default', quota(10), now, store);

    markLocalCapacityTurnInFlight('prefixed-provider', providerId, model, agentKind, agentKind === 'claude-code', 1);
    observeCodexCapacityQuota('work', quota(16), now + 1_000, store);
    observeCodexCapacityQuota('default', quota(16), now + 1_000, store);
    expect(store.readPoolRecords('openai:work')[0]?.active?.baselineUsedPercent).toBe(10);
    expect(store.readPoolRecords('openai:default')[0]?.active?.baselineUsedPercent).toBe(16);
    settleLocalCapacityTurn('prefixed-provider', 1);
    const finishBooking = beginLocalCapacityBooking('prefixed-provider', true, 1);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'prefixed-provider', agentKind, providerId, model, billingRoute: 'subscription', atMs: now + 2_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    finishBooking?.();
    observeCodexCapacityQuota('work', quota(16), now + 3_000, store);
    expect(store.readPoolRecords('openai:work')[0]?.samples).toMatchObject([{ deltaPercent: 6, usd: 15 }]);
  });

  it.each(['receipt before done', 'done before receipt'] as const)('releases the Codex baseline after deduplicated done and receipt settle (%s)', (order) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'codex-receipt-settle.json'), 0);
    const now = Date.now();
    const sessionId = 'codex-early-receipt';
    const quota = (usedPercent: number) => ({
      limitId: 'codex', secondary: { usedPercent, windowMinutes: 10_080, resetsAt: now / 1000 + 604_800 },
    });
    readCodexUsage.mockReturnValue({ codex: { buckets: { codex: quota(10) } } });
    observeCodexCapacityQuota('default', quota(10), now, store);
    markLocalCapacityTurnInFlight(sessionId, 'openai', 'gpt-5.5', 'codex', false, 1);
    const finishReceipt = beginLocalCapacityBooking(sessionId, false, 1);
    const recordReceipt = () => {
      expect(recordSubscriptionCapacityTurn({
        sessionId, agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', billingRoute: 'subscription', atMs: now + 2_000,
        money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
        tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
      }, store)).toBe(true);
      finishReceipt?.();
    };
    if (order === 'receipt before done') recordReceipt();

    settleLocalCapacityTurn(sessionId, 1);
    beginLocalCapacityBooking(sessionId, true, 1)?.();
    if (order === 'done before receipt') {
      observeCodexCapacityQuota('default', quota(16), now + 1_000, store);
      expect(store.readPoolRecords('openai:default')[0]?.active?.baselineUsedPercent).toBe(10);
      recordReceipt();
    }
    observeCodexCapacityQuota('default', quota(16), now + 3_000, store);
    expect(store.readPoolRecords('openai:default')[0]?.samples).toMatchObject([{ deltaPercent: 6, usd: 15 }]);
  });

  it.each([true, false])('splits overlapping Codex receipts at their own boundaries (latest writes first: %s)', (latestFirst) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'receipts.json'), 0);
    const now = Date.UTC(2026, 11, 4, 9);
    vi.useFakeTimers({ now });
    const sessionId = 'codex-overlap';
    const quota = (usedPercent: number) => ({
      limitId: 'codex', secondary: { usedPercent, windowMinutes: 10_080, resetsAt: now / 1000 + 604_800 },
    });
    readCodexUsage.mockReturnValue({ codex: { buckets: { codex: quota(10) } } });
    const receipt = (amount: number, final = false) => {
      const atMs = Date.now();
      const finish = beginLocalCapacityBooking(sessionId, final, 1)!;
      return () => capacityBookingSpan.run(finish.span, () => {
        expect(recordSubscriptionCapacityTurn({
          sessionId, agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', billingRoute: 'subscription', atMs,
          money: { amount, currency: 'USD', kind: 'actual-cost', approximate: false },
          tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
        }, store)).toBe(true);
        finish();
      });
    };
    observeCodexCapacityQuota('default', quota(10), now, store);
    markLocalCapacityTurnInFlight(sessionId, 'openai', 'gpt-5.5', 'codex', false, 1);
    vi.setSystemTime(now + 10_000);
    receipt(10)();
    vi.setSystemTime(now + 20_000);
    observeCodexCapacityQuota('default', quota(20), Date.now(), store);
    vi.setSystemTime(now + 30_000);
    const crossing = receipt(20);
    vi.setSystemTime(now + 30_010);
    settleLocalCapacityTurn(sessionId, 1);
    const later = receipt(10, true);
    for (const write of latestFirst ? [later, crossing] : [crossing, later]) write();
    observeCodexCapacityQuota('default', quota(30), Date.now(), store);
    expect(store.readPoolRecords('openai:default')[0]?.samples).toMatchObject([
      { deltaPercent: 10, usd: 20, fullUsd: 200 },
      { deltaPercent: 10, usd: 20, fullUsd: 200 },
    ]);
  });

  it.each([1, 2])('keeps both turns held until both bookings finish (turn %i finishes first)', (firstGeneration) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'overlapping-bookings.json'), 0);
    const now = Date.UTC(2026, 11, 4, 9);
    const sessionId = 'overlapping-claude-turns';
    const observe = (utilization: number, atMs: number) => observeClaudeCapacityQuota('default', {
      sevenDay: { utilization, resetsAt: now / 1000 + 86_400 },
    }, atMs, store);
    const read = () => store.readPoolRecords('anthropic:default')[0];
    const startBooking = (generation: number) => {
      markLocalCapacityTurnInFlight(sessionId, 'anthropic', 'claude-opus-5-5', 'claude-code', false, generation);
      settleLocalCapacityTurn(sessionId, generation);
      const finish = beginLocalCapacityBooking(sessionId, true, generation);
      return () => {
        expect(recordSubscriptionCapacityTurn({
          sessionId, agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-5-5',
          billingRoute: 'subscription', atMs: now + generation * 1_000,
          money: { amount: generation * 10, currency: 'USD', kind: 'actual-cost', approximate: false },
          tokens: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
        }, store)).toBe(true);
        finish?.();
      };
    };

    observe(10, now);
    const first = startBooking(1);
    const second = startBooking(2);
    (firstGeneration === 1 ? first : second)();
    observe(16, now + 3_000);
    expect(read()?.samples).toEqual([]);
    (firstGeneration === 1 ? second : first)();
    observe(16, now + 4_000);
    expect(read()?.samples).toMatchObject([{ deltaPercent: 6, usd: 30, fullUsd: 500 }]);
  });

  it.each([1, undefined])('keeps the newer and earlier baseline distinct when a late terminal arrives (generation %s)', (terminalGeneration) => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'late-terminal.json'), 0);
    const now = Date.UTC(2026, 11, 4, 9);
    const sessionId = 'late-terminal';
    vi.useFakeTimers({ now });
    const observe = (accountId: string, utilization: number, atMs: number) => observeClaudeCapacityQuota(accountId, {
      sevenDay: { utilization, resetsAt: now / 1000 + 86_400 },
    }, atMs, store);
    const baseline = (accountId: string) => store.readPoolRecords(`anthropic:${accountId}`)[0]?.active?.baselineUsedPercent;
    const start = (generation: number) =>
      markLocalCapacityTurnInFlight(sessionId, 'anthropic', 'claude-opus-5-5', 'claude-code', false, generation);
    observe('default', 10, now);
    observe('work', 10, now);
    start(1);
    settleLocalCapacityTurn(sessionId, 1);
    accounts.bindings.set('anthropic|task:late-terminal', 'work');
    start(2);

    observe('default', 16, now + 1_000);
    expect(baseline('default')).toBe(10);
    settleLocalCapacityTurn(sessionId, terminalGeneration);
    beginLocalCapacityBooking(sessionId, true, terminalGeneration)?.();
    observe('default', 16, now + 2_000);
    observe('work', 16, now + 2_000);
    expect(baseline('default')).toBe(terminalGeneration === 1 ? 16 : 10);
    expect(baseline('work')).toBe(10);

    vi.setSystemTime(now + 2 * 60_000 + 1);
    observe('default', 16, Date.now());
    observe('work', 16, Date.now());
    expect(baseline('default')).toBe(16);
    expect(baseline('work')).toBe(10);
    beginLocalCapacityBooking(sessionId, true, 2)?.();
    observe('work', 16, Date.now() + 1);
    expect(baseline('work')).toBe(16);
  });

  it('does not book an ACP turn to the Claude account of a provider left on its task', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'acp-provider.json'), 0);
    const now = Date.UTC(2026, 11, 4, 12);
    observeClaudeCapacityQuota('default', { sevenDay: { utilization: 10, resetsAt: now / 1000 + 86_400 } }, now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'acp-task', agentKind: 'acp', providerId: 'anthropic', model: 'gemini-3-pro',
      billingRoute: 'subscription', atMs: now + 1_000,
      money: { amount: 15, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(false);
    expect(store.readPoolRecords('anthropic:default')[0]?.active?.segmentUsd).toBe(0);
  });

  it('dates a cached plugin reading by when its source was checked', () => {
    const store = new SubscriptionCapacityStore(() => path.join(tmpDir, 'cached-plugin-reading.json'), 0);
    const now = Date.UTC(2026, 11, 4, 12);
    const window = { label: 'Gemini Models · Weekly', remainingPercent: 60, resetsAt: now + 6 * 86_400_000 };
    const reading = (remainingPercent: number, updatedAt: number) => ({
      updatedAt, windows: [{ ...window, remainingPercent }],
    });
    observePluginEngineCapacityQuota('antigravity:agy', 'default', reading(60, now), now, store);
    expect(recordSubscriptionCapacityTurn({
      sessionId: 'plugin-turn', agentKind: 'acp', providerId: pluginEngineProviderId('antigravity:agy'),
      model: 'gemini-3-pro', billingRoute: 'subscription', atMs: now + 60_000,
      money: { amount: 10, currency: 'USD', kind: 'actual-cost', approximate: false },
      tokens: { inputTokens: 90_000, outputTokens: 10_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
    }, store)).toBe(true);
    observePluginEngineCapacityQuota('antigravity:agy', 'default', reading(54, now + 30_000), now + 90_000, store);
    expect(store.readPoolRecords('plugin:antigravity:agy:default')[0]?.samples).toHaveLength(0);
    observePluginEngineCapacityQuota('antigravity:agy', 'default', reading(50, now + 120_000), now + 120_000, store);
    expect(store.readPoolRecords('plugin:antigravity:agy:default')[0]?.samples)
      .toMatchObject([{ deltaPercent: 10, usd: 10, fullUsd: 100 }]);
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

  it.each(['openai-web', 'codex-app-server'].flatMap(first =>
    ['both', 'first', 'second', 'neither'].map(resetReports => ({ first, resetReports })),
  ))('keeps the $first baseline across restart with resets reported by $resetReports', ({ first, resetReports }) => {
    const file = () => path.join(tmpDir, 'capacity.json');
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 86_400;
    const scope = 'openai:default';
    let store = new SubscriptionCapacityStore(file);
    const observe = (source: string, usedPercent: number, at: number, resetsAt: number | null = reset) => {
      const bucket = { limitId: 'codex', source, secondary: { usedPercent, windowMinutes: 10_080, resetsAt } };
      if (source === 'openai-web') observeCodexProviderCapacityQuota('openai', bucket, at, store);
      else observeCodexCapacityQuota('default', { appServerBuckets: { codex: bucket } }, at, store);
    };
    const baseline = first === 'openai-web' ? 49 : 65;
    const second = first === 'openai-web' ? 'codex-app-server' : 'openai-web';
    const firstReset = ['both', 'first'].includes(resetReports) ? reset : null;
    const secondReset = ['both', 'second'].includes(resetReports) ? reset : null;
    observe(first, baseline, now, firstReset);
    store.recordTurn({ accountScopeKey: scope, poolKey: 'weekly', atMs: now + 1, usd: 10, tokens: 1_000 });
    store.flush();
    store = new SubscriptionCapacityStore(file);
    observe(second, baseline === 49 ? 65 : 49, now + 2, secondReset);
    expect(store.readPoolRecords(scope)[0]).toMatchObject({
      active: { baselineUsedPercent: baseline, segmentUsd: 10 }, samples: [],
    });
    observe(first, baseline + 20, now + 3, firstReset);
    expect(store.readEstimate(scope, 'weekly', { nowMs: now + 3 })).toMatchObject({ status: 'ready', fullUsd: 50 });
    const nextWindow = firstReset ? reset * 1000 + 1 : now + 604_800_000 + 4;
    observe(second, 1, nextWindow, Math.floor(nextWindow / 1000) + 604_800);
    expect(store.readPoolRecords(scope)[0]).toMatchObject({
      active: { baselineUsedPercent: 1, quotaSource: second }, samples: [{ fullUsd: 50 }],
    });
    store.flush();
  });

  it('retains a bound capacity pool after restart and clears it on conflicting or unknown identity', () => {
    const file = () => path.join(tmpDir, 'account.json');
    const scope = 'openai:default';
    let store = new SubscriptionCapacityStore(file);
    const seed = () => store.observeQuota({ accountScopeKey: scope, poolKey: 'weekly',
      usedPercent: 20, resetsAtMs: null, atMs: Date.now(), windowMinutes: 10_080 });
    store.reconcileCodexAccount(scope, 'account-a', null);
    seed();
    store.flush();
    store = new SubscriptionCapacityStore(file);
    store.reconcileCodexAccount(scope, 'account-a', null);
    expect(store.readPoolRecords(scope)).toHaveLength(1);
    store.reconcileCodexAccount(scope, 'account-a', 'account-b');
    expect(store.readPoolRecords(scope)).toEqual([]);
    seed();
    store.reconcileCodexAccount(scope, 'account-b', null);
    expect(store.readPoolRecords(scope)).toEqual([]);
    seed();
    store.reconcileCodexAccount(scope, null, null);
    expect(store.readPoolRecords(scope)).toEqual([]);
    store.flush();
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

  it('drops pending debounced and flushed saves when a canWrite guard becomes false', () => {
    vi.useFakeTimers();
    try {
      const target = path.join(tmpDir, 'guarded-capacity.json');
      const store = new SubscriptionCapacityStore(() => target, 500);
      const now = Date.UTC(2026, 11, 2, 12);
      let writable = true;
      store.observeQuota({
        accountScopeKey: 'plugin:eng:a',
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        usedPercent: 6,
        windowMinutes: 10_080,
        resetsAtMs: now + 604_800_000,
        atMs: now,
      }, () => writable);
      writable = false;
      vi.advanceTimersByTime(600);
      store.flush();
      expect(fs.existsSync(target)).toBe(false);

      writable = true;
      let holdGen = 1;
      const startGen = holdGen;
      store.reconcileGooglePlan('plugin:antigravity:agy:a', 'a@example.com', 'pro', now, () => holdGen === startGen);
      holdGen = 2;
      store.flush();
      expect(fs.existsSync(target)).toBe(false);

      const nextGen = holdGen;
      store.reconcileGooglePlan('plugin:antigravity:agy:a', 'a@example.com', 'ultra', now + 100, () => holdGen === nextGen);
      store.flush();
      expect(fs.existsSync(target)).toBe(true);

      const batchTarget = path.join(tmpDir, 'partial-guarded-capacity.json');
      const batchStore = new SubscriptionCapacityStore(() => batchTarget, 500);
      let firstWritable = true;
      let secondWritable = true;
      batchStore.observeQuota({
        accountScopeKey: 'plugin:eng:a',
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        usedPercent: 10,
        windowMinutes: 10_080,
        resetsAtMs: now + 604_800_000,
        atMs: now,
      }, () => firstWritable);
      batchStore.observeQuota({
        accountScopeKey: 'plugin:eng:default',
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        usedPercent: 20,
        windowMinutes: 10_080,
        resetsAtMs: now + 604_800_000,
        atMs: now,
      }, () => secondWritable);
      secondWritable = false;
      vi.advanceTimersByTime(600);
      const reloaded = new SubscriptionCapacityStore(() => batchTarget, 500);
      expect(reloaded.readPoolRecords('plugin:eng:a')).toHaveLength(1);
      expect(reloaded.readPoolRecords('plugin:eng:default')).toHaveLength(0);
      firstWritable = false;
    } finally {
      vi.useRealTimers();
    }
  });
});
