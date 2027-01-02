import type { ProviderView } from '@cindy/model-providers';
import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import { modelGroupSourceKey, type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupTraceEntry } from '../../../../shared/modelGroups';
import type { SubscriptionAccountView } from '../../../../shared/subscriptionAccounts';
import {
  accountQuotaExhaustedResetMs,
  accountQuotaUnavailableReason,
  candidateStatus,
  quotaResetText,
  sourceDisplayQuotaStatus,
  sourceQuotaStatus,
  sourceQuotaForDisplay,
  quotaWindowsExhaustedReason,
  wholeSourceStatus,
} from '../sourceAvailability';

const t = ((key: string, values?: Record<string, unknown>) => (values?.time ? `${key}|${String(values.time)}` : key)) as unknown as TFunction;

function spentAccount(credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null, extra: Partial<SubscriptionAccountView> = {}): SubscriptionAccountView {
  const now = Date.now();
  return {
    id: 'sub', directory: '/tmp/sub', status: 'limited', paused: false,
    usage: { codex: {
      buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now,
        primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
        secondary: { usedPercent: 100, windowMinutes: 10_080, resetsAt: Math.floor((now + 3 * 86_400_000) / 1000) } } },
      credits,
    } },
    ...extra,
  } as SubscriptionAccountView;
}

function optionsFor(account: SubscriptionAccountView, agentDeviceId?: string): SourceOption[] {
  return [{
    key: modelGroupSourceKey({ providerId: 'openai', ...(agentDeviceId ? { agentDeviceId } : {}) }),
    providerId: 'openai', ...(agentDeviceId ? { agentDeviceId } : {}), label: 'OpenAI', usable: false,
    pool: { providerId: 'openai', kind: 'openai', configured: true, strategy: 'auto', accounts: [account] },
  } as unknown as SourceOption];
}

const SOURCE = { providerId: 'openai' };
const ROUTE = { id: 'route', name: 'Route', candidates: [] } as unknown as ModelGroupRoute;
const CANDIDATE = { agentKind: 'codex', providerId: 'openai', model: 'gpt' } as const;

function limitedTrace(): Map<string, ModelGroupTraceEntry[]> {
  const resetAtMs = Date.now() + 3 * 86_400_000;
  return new Map([['route', [{
    ...CANDIDATE, accountId: 'sub', modelName: 'gpt', sourceName: 'OpenAI', state: 'skipped', why: 'limited',
    quota: { usedPercent: 100, resetAtMs, windowMs: 604_800_000 },
  } as ModelGroupTraceEntry]]]);
}

describe('local subscription accounts that still have credits', () => {
  it('does not report a spent quota while a credits balance remains', () => {
    const options = optionsFor(spentAccount({ hasCredits: true, unlimited: false, balance: '33,804.31' }));
    expect(wholeSourceStatus(options, SOURCE, t, true)).toBeUndefined();
    expect(candidateStatus(ROUTE, CANDIDATE, options, limitedTrace(), t, true)).toBeUndefined();
  });

  it.each([true, undefined] as const)('shows a local cooldown with credits allowed: %s', allowCredits => {
    const account = spentAccount({ hasCredits: true, unlimited: false, balance: '500' }, { status: 'ready' });
    const bucket = account.usage!.codex!.buckets.codex!;
    bucket.secondary!.usedPercent = 20;
    const candidate = { ...CANDIDATE, allowCredits };
    const trace = new Map([['route', [{ ...candidate, accountId: 'sub', modelName: 'gpt', sourceName: 'OpenAI', state: 'skipped', why: 'cooldown', quota: null, coolingUntilMs: Date.now() + 42_000, cooldownRemainingSeconds: 42 } as ModelGroupTraceEntry]]]);
    expect(candidateStatus(ROUTE, candidate, optionsFor(account), trace, t, true)).toContain('modelGroups.why.cooldown');
  });

  it.each([true, undefined] as const)('shows a remote cooldown with credits allowed: %s', allowCredits => {
    const account = spentAccount({ hasCredits: true, unlimited: false, balance: '500' }, { status: 'ready' });
    account.usage!.codex!.buckets.codex!.secondary!.usedPercent = 20;
    const candidate = { ...CANDIDATE, agentDeviceId: 'studio', allowCredits };
    const [base] = optionsFor(account, 'studio');
    const remote = { ...base!, pool: undefined, remotePool: base!.pool, usable: true, provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' } as SourceOption['provider'] };
    const trace = new Map([['route', [{ ...candidate, accountId: 'sub', modelName: 'gpt', sourceName: 'OpenAI', state: 'skipped', why: 'cooldown', quota: null, coolingUntilMs: Date.now() + 42_000, cooldownRemainingSeconds: 42 } as ModelGroupTraceEntry]]]);
    expect(candidateStatus(ROUTE, candidate, [remote], trace, t, true)).toContain('modelGroups.why.cooldown');
  });

  it('treats unlimited credits as usable', () => {
    const options = optionsFor(spentAccount({ hasCredits: true, unlimited: true, balance: null }));
    expect(wholeSourceStatus(options, SOURCE, t, true)).toBeUndefined();
  });

  it('keeps the spent quota when credits are gone', () => {
    for (const credits of [null, { hasCredits: false, unlimited: false, balance: '0' }, { hasCredits: true, unlimited: false, balance: '0' }]) {
      const options = optionsFor(spentAccount(credits));
      expect(wholeSourceStatus(options, SOURCE, t, true)).toMatch(/^modelGroups\.settings\.quotaReset/);
      expect(candidateStatus(ROUTE, CANDIDATE, options, limitedTrace(), t, true)).toMatch(/^modelGroups\.settings\.quotaReset/);
    }
  });

  it('keeps paused accounts paused even with credits', () => {
    const options = optionsFor(spentAccount({ hasCredits: true, unlimited: false, balance: '500' }, { paused: true }));
    expect(wholeSourceStatus(options, SOURCE, t, true)).toBe('settings.remoteControl.v2.providers.status.paused');
  });

  it('leaves accounts on another computer unchanged', () => {
    const options = optionsFor(spentAccount({ hasCredits: true, unlimited: false, balance: '500' }), 'mac-2');
    expect(wholeSourceStatus(options, { providerId: 'openai', agentDeviceId: 'mac-2' }, t, true)).toMatch(/^modelGroups\.settings\.quotaReset/);
  });
});

describe('sourceQuotaForDisplay', () => {
  const credits = { unlimited: false, balance: 250 };
  const resetReason = quotaResetText(Date.now() + 3600_000, t);
  it('omits only the percentage when the reset reason and credits coexist', () => {
    expect(sourceQuotaForDisplay({ left: 0, credits }, resetReason, t)).toEqual({ left: null, credits });
    expect(sourceQuotaForDisplay({ left: 0, credits: null }, resetReason, t)).toBeNull();
  });

  it('keeps zero when a different reason is shown, and keeps a positive percentage', () => {
    expect(sourceQuotaForDisplay({ left: 0, credits }, undefined, t)).toEqual({ left: 0, credits });
    expect(sourceQuotaForDisplay({ left: 0, credits }, 'paused', t)).toEqual({ left: 0, credits });
    expect(sourceQuotaForDisplay({ left: 2, credits }, resetReason, t)).toEqual({ left: 2, credits });
  });
});

describe('quotaResetText', () => {
  const now = new Date(2026, 11, 9, 9, 0).getTime();

  it('shows only the time when the quota resets today', () => {
    expect(quotaResetText(new Date(2026, 11, 9, 12, 19).getTime(), t, now, 'zh-CN')).toBe('modelGroups.settings.quotaResetTime|12:19');
  });

  it('adds the weekday when the quota resets later this week', () => {
    expect(quotaResetText(new Date(2026, 11, 12, 12, 19).getTime(), t, now, 'zh-CN')).toMatch(/^modelGroups\.settings\.quotaResetOn\|周六\s?12:19$/);
    expect(quotaResetText(new Date(2026, 11, 10, 0, 5).getTime(), t, now, 'en')).toBe('modelGroups.settings.quotaResetOn|Thu 00:05');
  });

  it('shows the date when the quota resets a week or more away', () => {
    const text = quotaResetText(new Date(2026, 11, 16, 12, 19).getTime(), t, now, 'en');
    expect(text).toBe('modelGroups.settings.quotaResetOn|Dec 16, 12:19');
  });
});

describe('quotaWindowsExhaustedReason and accountQuotaUnavailableReason', () => {
  const now = new Date(2026, 11, 9, 9, 0).getTime();
  const in2h = now + 2 * 3_600_000;
  const in5h = now + 5 * 3_600_000;

  it('reports reset time for exhausted share windows and skips partial or unknown-reset windows', () => {
    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: '5h', remainingPercent: 0, resetsAtMs: in2h, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 60, resetsAtMs: in5h, windowMinutes: 10_080 },
    ], t, now, 'en')).toBe('modelGroups.settings.quotaResetTime|11:00');

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: '5h', remainingPercent: 0.4, resetsAtMs: in2h, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 60, resetsAtMs: in5h, windowMinutes: 10_080 },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'week', label: '7d', remainingPercent: 0, resetsAtMs: null, windowMinutes: 10_080 },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: 'Gemini · 5h', remainingPercent: 8, resetsAtMs: in2h, windowMinutes: 300, models: ['gemini-4-neon'] },
      { kind: 'week', label: 'Claude · 7d', remainingPercent: 0, resetsAtMs: in5h, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 0, resetsAtMs: in2h, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
      { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 100, resetsAtMs: in5h, windowMinutes: 300, models: ['gemini-3-flash'] },
      { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 8, resetsAtMs: in5h, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: 'Gemini · 5h', remainingPercent: 0, resetsAtMs: in2h, windowMinutes: 300, models: ['gemini-4-neon'] },
      { kind: 'week', label: 'Claude · 7d', remainingPercent: 0, resetsAtMs: in5h, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
    ], t, now, 'en')).toBe('modelGroups.settings.quotaResetTime|11:00');

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: null, remainingPercent: 90, resetsAtMs: in2h, windowMinutes: 300 },
      { kind: 'week', label: null, remainingPercent: 80, resetsAtMs: in5h, windowMinutes: 10_080 },
      { kind: 'scoped', label: 'Sonnet', remainingPercent: 0, resetsAtMs: in5h, windowMinutes: 10_080 },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: null, remainingPercent: 90, resetsAtMs: in2h, windowMinutes: 300, groupKey: '' },
      { kind: 'week', label: null, remainingPercent: 80, resetsAtMs: in5h, windowMinutes: 10_080, groupKey: '' },
      { kind: 'scoped', label: 'Sonnet', remainingPercent: 0, resetsAtMs: in5h, windowMinutes: 10_080, groupKey: '' },
    ], t, now, 'en')).toBe('modelGroups.settings.quotaResetTime|14:00');

    expect(quotaWindowsExhaustedReason([
      { kind: 'scoped', label: 'Claude', remainingPercent: 40, resetsAtMs: in5h, windowMinutes: 10_080 },
      { kind: 'scoped', label: 'Gemini', remainingPercent: 0, resetsAtMs: in2h, windowMinutes: 300 },
    ], t, now, 'en')).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'scoped', label: 'Claude', remainingPercent: 0, resetsAtMs: in5h, windowMinutes: 10_080 },
      { kind: 'scoped', label: 'Gemini', remainingPercent: 0, resetsAtMs: in2h, windowMinutes: 300 },
    ], t, now, 'en')).toBe('modelGroups.settings.quotaResetTime|11:00');
  });

  it('evaluates plugin engine accounts by model scope and keeps recovered codex accounts active', () => {
    const pluginAccount = {
      id: 'agy-1',
      status: 'ready' as const,
      paused: false,
      directory: 'agy',
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: in2h, windowMinutes: 300, models: ['gemini-4-neon'] },
            { label: 'Claude and GPT · weekly', remainingPercent: 75, resetsAt: in5h, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
          ],
        },
      },
    } as SubscriptionAccountView;

    expect(accountQuotaUnavailableReason(pluginAccount, t, { nowMs: now, locale: 'en' })).toBeUndefined();
    expect(accountQuotaUnavailableReason(pluginAccount, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gemini-4-neon' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBe('modelGroups.settings.quotaResetTime|11:00');
    expect(accountQuotaUnavailableReason(pluginAccount, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'claude-opus-4-6' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBeUndefined();

    const liveNow = Date.now();
    const geminiOnlyExhausted = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: liveNow - 1_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: liveNow + 2 * 3_600_000, windowMinutes: 300, models: ['gemini-4-neon'] },
          ],
        },
      },
    } as SubscriptionAccountView;
    const pluginOptions: SourceOption[] = [{
      key: modelGroupSourceKey({ providerId: 'acp-plugin:antigravity:agy' }),
      providerId: 'acp-plugin:antigravity:agy',
      label: 'Antigravity',
      usable: true,
      pool: { providerId: 'acp-plugin:antigravity:agy', kind: 'plugin', configured: true, strategy: 'auto', accounts: [geminiOnlyExhausted] },
    } as unknown as SourceOption];
    expect(wholeSourceStatus(pluginOptions, { providerId: 'acp-plugin:antigravity:agy' }, t, true)).toBeNull();
    expect(candidateStatus(
      ROUTE,
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'claude-opus-4-6' },
      pluginOptions,
      new Map(),
      t,
      true,
    )).toBeUndefined();
    expect(candidateStatus(
      ROUTE,
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
      pluginOptions,
      new Map(),
      t,
      true,
    )).toMatch(/^modelGroups\.settings\.quotaReset/);

    const bothPoolsExhausted = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: liveNow - 1_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: liveNow + 2 * 3_600_000, windowMinutes: 300, models: ['gemini-4-neon'] },
            { label: 'Claude and GPT · weekly', remainingPercent: 0, resetsAt: liveNow + 5 * 3_600_000, windowMinutes: 10_080, models: ['claude-opus-4-6'] },
          ],
        },
      },
    } as SubscriptionAccountView;
    const bothPoolOptions: SourceOption[] = [{
      key: modelGroupSourceKey({ providerId: 'acp-plugin:antigravity:agy' }),
      providerId: 'acp-plugin:antigravity:agy',
      label: 'Antigravity',
      usable: true,
      pool: { providerId: 'acp-plugin:antigravity:agy', kind: 'plugin', configured: true, strategy: 'auto', accounts: [bothPoolsExhausted] },
    } as unknown as SourceOption];
    expect(candidateStatus(
      ROUTE,
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'claude-opus-4-6' },
      bothPoolOptions,
      new Map(),
      t,
      true,
    )).toBe(quotaResetText(liveNow + 5 * 3_600_000, t));
    expect(candidateStatus(
      ROUTE,
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
      bothPoolOptions,
      new Map(),
      t,
      true,
    )).toBe(quotaResetText(liveNow + 2 * 3_600_000, t));

    const shortened = {
      ...pluginAccount,
      usage: { plugin: { ...bothPoolsExhausted.usage!.plugin!, windowsTruncated: true as const } },
    } as SubscriptionAccountView;
    const models = [{ id: 'gemini-4-neon' }];
    expect(accountQuotaExhaustedResetMs(bothPoolsExhausted, { models, nowMs: liveNow })).toBe(liveNow + 2 * 3_600_000);
    expect(accountQuotaExhaustedResetMs(shortened, { models, nowMs: liveNow })).toBeNull();

    const accountWideExhaustedPlugin = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: liveNow - 1_000,
          windows: [
            { label: '5h', remainingPercent: 0, resetsAt: liveNow + 2 * 3_600_000, windowMinutes: 300 },
          ],
        },
      },
    } as SubscriptionAccountView;
    const accountWideOptions: SourceOption[] = [{
      key: modelGroupSourceKey({ providerId: 'acp-plugin:demo:engine' }),
      providerId: 'acp-plugin:demo:engine',
      label: 'Demo Plugin',
      usable: true,
      pool: { providerId: 'acp-plugin:demo:engine', kind: 'plugin', configured: true, strategy: 'auto', accounts: [accountWideExhaustedPlugin] },
    } as unknown as SourceOption];
    expect(wholeSourceStatus(accountWideOptions, { providerId: 'acp-plugin:demo:engine' }, t, true)).toMatch(/^modelGroups\.settings\.quotaReset/);

    const partialMultiModelPlugin = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: in2h, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          ],
        },
      },
    } as SubscriptionAccountView;
    expect(accountQuotaUnavailableReason(partialMultiModelPlugin, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gemini-3.1-pro-high' }, { id: 'gemini-3-flash' }],
      fallbackModels: [{ id: 'gemini-3.1-pro-high' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBeUndefined();
    expect(accountQuotaUnavailableReason(partialMultiModelPlugin, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gemini-3-flash' }, { id: 'gemini-3.1-pro-high' }],
      fallbackModels: [{ id: 'gemini-3.1-pro-high' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBeUndefined();
    expect(accountQuotaUnavailableReason(partialMultiModelPlugin, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gemini' }],
      fallbackModels: [{ id: 'gemini-3.1-pro-high' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBe('modelGroups.settings.quotaResetTime|11:00');

    const bothExhaustedPlugin = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: in2h, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
            { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: in5h, windowMinutes: 300, models: ['gemini-3-flash'] },
          ],
        },
      },
    } as SubscriptionAccountView;
    expect(accountQuotaUnavailableReason(bothExhaustedPlugin, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gemini-3.1-pro-high' }, { id: 'gemini-3-flash' }],
      matchOptions: { strictModelMatch: true, knownMultiPool: true },
    })).toBe('modelGroups.settings.quotaResetTime|11:00');

    expect(accountQuotaUnavailableReason(pluginAccount, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'default', displayName: 'Default' }],
    })).toBeUndefined();

    const multiGroupLabelPlugin = {
      ...pluginAccount,
      usage: {
        plugin: {
          updatedAt: now - 1_000,
          windows: [
            { label: 'Alpha · 5h', remainingPercent: 0, resetsAt: in2h, windowMinutes: 300 },
            { label: 'Beta · 5h', remainingPercent: 80, resetsAt: in5h, windowMinutes: 300 },
          ],
        },
      },
    } as SubscriptionAccountView;
    expect(accountQuotaUnavailableReason(multiGroupLabelPlugin, t, {
      nowMs: now,
      locale: 'en',
      models: [{ id: 'gamma-1' }],
    })).toBeUndefined();

    expect(quotaWindowsExhaustedReason([
      { kind: 'session', label: null, remainingPercent: 0.4, resetsAtMs: in2h, windowMinutes: 300, groupKey: '' },
    ], t, now, 'en')).toBeUndefined();

    const remoteOptions: SourceOption[] = [{
      key: modelGroupSourceKey({ providerId: 'openai', agentDeviceId: 'mac-2' }),
      providerId: 'openai',
      agentDeviceId: 'mac-2',
      label: 'OpenAI · Mac',
      usable: true,
      remotePool: { providerId: 'openai', kind: 'openai', configured: true, strategy: 'auto', accounts: [spentAccount(null)] },
    } as unknown as SourceOption];
    expect(wholeSourceStatus(remoteOptions, { providerId: 'openai', agentDeviceId: 'mac-2' }, t, true)).toMatch(/^modelGroups\.settings\.quotaReset/);

    expect(accountQuotaUnavailableReason(spentAccount(null, { status: 'ready' }), t, { nowMs: now, locale: 'en' })).toBeUndefined();
  });
});

describe('subscription quota in source rows', () => {
  const credits = { hasCredits: true, unlimited: false, balance: '29000' };

  function accountWithQuota(primaryUsed: number, secondaryUsed: number, balance: typeof credits | null) {
    const account = spentAccount(balance);
    const bucket = account.usage!.codex!.buckets.codex!;
    bucket.primary!.usedPercent = primaryUsed;
    bucket.secondary!.usedPercent = secondaryUsed;
    return account;
  }

  it.each([null, { ...credits, balance: '0' }, credits])('shows the tighter window independently of the balance (%j)', balance => {
    expect(sourceQuotaStatus(optionsFor(accountWithQuota(34, 20, balance)), SOURCE)).toEqual({
      left: 66, credits: balance === credits ? { unlimited: false, balance: 29_000 } : null,
      blocked: false, usingCredits: false,
    });
  });

  it.each([true, undefined] as const)('highlights backup only when the exhausted source can use credits (%s)', allowCredits => {
    expect(sourceQuotaStatus(optionsFor(accountWithQuota(30, 100, credits)), { ...SOURCE, allowCredits })).toEqual({
      left: 0, credits: { unlimited: false, balance: 29_000 }, blocked: !allowCredits, usingCredits: !!allowCredits,
    });
  });

  it.each([
    { device: 'studio', allowCredits: true as const, data: 'ready', visible: true },
    { device: 'studio', allowCredits: undefined, data: 'ready', visible: true },
    { device: 'studio', allowCredits: true as const, data: 'missing', visible: false },
    { device: 'share:demo', allowCredits: true as const, data: 'ready', visible: false },
    { device: 'share:demo', allowCredits: true as const, data: 'missing', visible: false },
  ])('shows credits only with readable quota from the same account ($device, $data, $allowCredits)', ({ device, allowCredits, data, visible }) => {
    const source = { ...SOURCE, agentDeviceId: device, allowCredits };
    const account = accountWithQuota(30, 100, credits);
    if (data === 'missing') account.usage!.codex!.buckets = {};
    const [base] = optionsFor(account, device);
    const remote: SourceOption = {
      ...base!, pool: undefined, remotePool: base!.pool,
      provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' } as SourceOption['provider'],
    };
    expect(sourceQuotaStatus([remote], source)).toEqual(visible
      ? { left: 0, credits: { unlimited: false, balance: 29_000 }, blocked: !allowCredits, usingCredits: !!allowCredits }
      : null);
  });

  it('aggregates distinct measured accounts, ignoring paused accounts and unused defaults', () => {
    const source = { ...SOURCE, agentDeviceId: 'studio', allowCredits: true as const };
    const first = { ...accountWithQuota(20, 20, credits), id: 'first', accountKey: 'openai:first' };
    const second = { ...accountWithQuota(70, 60, credits), id: 'second', accountKey: 'openai:second' };
    const accounts = [
      first, { ...first, id: 'another-device' }, second,
      { ...accountWithQuota(100, 100, credits), id: 'paused', paused: true },
      { ...accountWithQuota(100, 100, credits), id: 'default', status: 'signed-out' as const, running: 0 },
    ];
    const [base] = optionsFor(first, source.agentDeviceId);
    const remote = {
      ...base!, pool: undefined, remotePool: { ...base!.pool!, accounts }, usable: true,
      provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' } as SourceOption['provider'],
    };
    expect(sourceDisplayQuotaStatus([remote], source)).toEqual({ left: 60, credits: null, blocked: false, usingCredits: false });
    expect(sourceQuotaStatus([remote], source)).toBeNull();
    const group = { ...remote, remotePool: undefined, remoteGroup: { strategy: 'expiring' as const, autoSwitch: true, members: [] }, remoteGroupAccounts: accounts };
    expect(sourceDisplayQuotaStatus([group], source)).toEqual({ left: 60, credits: null, blocked: false, usingCredits: false });
    expect(sourceDisplayQuotaStatus([{ ...group, remoteGroupAccounts: [second] }], source)).toEqual({
      left: 30, credits: null, blocked: false, usingCredits: false,
    });
    expect(sourceDisplayQuotaStatus([{ ...group, remoteGroupAccounts: [] }], source)).toBeNull();
  });

  it('preserves single-account credits controls and the configured gate', () => {
    const source = { ...SOURCE, agentDeviceId: 'studio' };
    const [base] = optionsFor(accountWithQuota(30, 100, credits), source.agentDeviceId);
    const remote = {
      ...base!, pool: undefined, remotePool: base!.pool,
      provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' } as SourceOption['provider'],
    };
    expect(sourceDisplayQuotaStatus([remote], source)).toEqual({
      left: 0, credits: { unlimited: false, balance: 29_000 }, blocked: true, usingCredits: false,
    });
    expect(sourceDisplayQuotaStatus([{ ...remote, remotePool: { ...base!.pool!, configured: false } }], source)).toBeNull();
  });

  it.each(['studio', 'share:demo'])('shows the remote zero-balance reading only for the same account (%s)', agentDeviceId => {
    const source = { ...SOURCE, agentDeviceId };
    const [base] = optionsFor(accountWithQuota(86, 98, { ...credits, balance: '0' }), agentDeviceId);
    const remote = {
      ...base!,
      pool: undefined,
      remotePool: base!.pool,
      provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' } as SourceOption['provider'],
    };
    expect(sourceQuotaStatus([remote], source)).toEqual(
      agentDeviceId === 'studio' ? { left: 2, credits: null, blocked: false, usingCredits: false } : null,
    );
  });
});

const provider = (modelIds: string[]): ProviderView => ({
  id: 'demo-gateway',
  name: '演示网关',
  source: 'builtin',
  agents: ['pi'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { pi: {} },
  models: { pi: modelIds.map((id) => ({ id, name: id, efforts: [] })) },
}) as unknown as ProviderView;

const route: ModelGroupRoute = {
  id: 'route-1',
  name: '演示路由',
  strategy: 'order',
  candidates: [],
};

const candidate = (model: string): ModelGroupCandidate => ({
  agentKind: 'pi',
  providerId: 'demo-gateway',
  model,
});

const options = (models: string[]) => [{
  key: '\u0000demo-gateway',
  providerId: 'demo-gateway',
  label: '演示网关 · Pi',
  provider: provider(models),
  usable: true,
}];

describe('model group candidate availability after its model leaves the provider', () => {
  it('explains a source whose referenced model is gone from the provider catalog', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options(['gpt-5.6-terra']), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
  });

  it('stays silent while that model is still listed', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options(['deepseek/deepseek-flash']), new Map(), t, true))
      .toBeUndefined();
  });

  it('does not claim a reason before the provider catalog has loaded', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options([]), new Map(), t, false))
      .toBeUndefined();
  });

  it('does not claim a reason when the loaded catalog lists no models for that agent', () => {
    expect(candidateStatus(route, candidate('deepseek/deepseek-flash'), options([]), new Map(), t, true))
      .toBeUndefined();
  });
});

describe('host-routed ACP candidate availability', () => {
  const hostProviderId = 'custom:opencode-go';
  const pluginKey = '_root__dsh-acp:dsh';
  const pluginProviderId = `acp-plugin:${pluginKey}`;
  const hostRoutedProviderId = `${pluginProviderId}@${hostProviderId}`;
  const hostCandidate: ModelGroupCandidate = {
    agentKind: 'acp',
    providerId: hostRoutedProviderId,
    model: 'deepseek-v4.1-flash',
  };

  function makeOptions(opts: {
    pluginSuspended?: boolean;
    pluginUnavailable?: boolean;
    hostConnected?: boolean;
    hostModels?: string[];
  } = {}): SourceOption[] {
    return [
      {
        key: modelGroupSourceKey({ providerId: pluginProviderId }),
        providerId: pluginProviderId,
        label: 'DeepSeek Harness',
        usable: !opts.pluginSuspended && !opts.pluginUnavailable,
        pluginEngine: {
          key: pluginKey,
          pluginId: '_root__dsh-acp',
          id: 'dsh',
          providerId: pluginProviderId,
          name: 'DeepSeek Harness',
          suspended: opts.pluginSuspended === true,
          availability: { state: opts.pluginUnavailable ? 'unavailable' : 'available' },
          models: [],
          hostModelRouting: { protocols: ['anthropic-messages', 'openai-chat'] },
        },
      } as unknown as SourceOption,
      {
        key: modelGroupSourceKey({ providerId: hostProviderId }),
        providerId: hostProviderId,
        label: 'OpenCode Go',
        usable: opts.hostConnected !== false,
        provider: {
          id: hostProviderId,
          name: 'OpenCode Go',
          source: 'user',
          connected: opts.hostConnected !== false,
          auth: { method: 'apiKey' },
          routing: { 'claude-code': { upstream: 'https://opencode.ai', wireProtocol: 'anthropic-messages' } },
          models: {
            'claude-code': (opts.hostModels ?? ['deepseek-v4.1-flash']).map((id) => ({ id, name: id, efforts: [] })),
            codex: [],
            pi: [],
          },
        } as unknown as ProviderView,
      } as unknown as SourceOption,
    ];
  }

  it('reports healthy when both plugin engine and host provider support the model', () => {
    expect(candidateStatus(route, hostCandidate, makeOptions(), new Map(), t, true)).toBeUndefined();
  });

  it('reports paused or notConnected when plugin engine is suspended or unavailable', () => {
    expect(candidateStatus(route, hostCandidate, makeOptions({ pluginSuspended: true }), new Map(), t, true))
      .toBe('settings.remoteControl.v2.providers.status.paused');
    expect(candidateStatus(route, hostCandidate, makeOptions({ pluginUnavailable: true }), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
  });

  it('reports notConnected when host provider is disconnected or drops the model', () => {
    expect(candidateStatus(route, hostCandidate, makeOptions({ hostConnected: false }), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
    expect(candidateStatus(route, hostCandidate, makeOptions({ hostModels: ['other-model'] }), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
  });
});
