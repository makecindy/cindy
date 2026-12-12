import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import { modelGroupSourceKey, type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupTraceEntry } from '../../../../shared/modelGroups';
import type { SubscriptionAccountView } from '../../../../shared/subscriptionAccounts';
import { candidateStatus, quotaResetText, wholeSourceStatus } from '../sourceAvailability';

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

const goneProvider = (modelIds: string[]): ProviderView => ({
  id: 'demo-gateway',
  name: '演示网关',
  source: 'builtin',
  agents: ['pi'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { pi: {} },
  models: { pi: modelIds.map((id) => ({ id, name: id, efforts: [] })) },
}) as unknown as ProviderView;

const GONE_ROUTE = { id: 'route-1', name: '演示路由', strategy: 'order', candidates: [] } as unknown as ModelGroupRoute;

const goneCandidate = (model: string): ModelGroupCandidate => ({
  agentKind: 'pi',
  providerId: 'demo-gateway',
  model,
});

const goneOptions = (models: string[]) => [{
  key: '\u0000demo-gateway',
  providerId: 'demo-gateway',
  label: '演示网关 · Pi',
  provider: goneProvider(models),
  usable: true,
}] as unknown as SourceOption[];

describe('model group candidate availability after its model leaves the provider', () => {
  it('explains a source whose referenced model is gone from the provider catalog', () => {
    expect(candidateStatus(GONE_ROUTE, goneCandidate('deepseek/deepseek-flash'), goneOptions(['gpt-5.6-terra']), new Map(), t, true))
      .toBe('modelGroups.settings.notConnected');
  });

  it('stays silent while that model is still listed', () => {
    expect(candidateStatus(GONE_ROUTE, goneCandidate('deepseek/deepseek-flash'), goneOptions(['deepseek/deepseek-flash']), new Map(), t, true))
      .toBeUndefined();
  });

  it('does not claim a reason before the provider catalog has loaded', () => {
    expect(candidateStatus(GONE_ROUTE, goneCandidate('deepseek/deepseek-flash'), goneOptions([]), new Map(), t, false))
      .toBeUndefined();
  });

  it('does not claim a reason when the loaded catalog lists no models for that agent', () => {
    expect(candidateStatus(GONE_ROUTE, goneCandidate('deepseek/deepseek-flash'), goneOptions([]), new Map(), t, true))
      .toBeUndefined();
  });
});
