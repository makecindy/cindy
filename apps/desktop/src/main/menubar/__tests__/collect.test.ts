import type { Provider, ProviderView } from '@cindy/model-providers';
import { providerShareHostPeer } from '@cindy/device-link';
import { projectProviderInfo } from '../../cindy-brain/providerInfoSlot';
import { projectProviderAccountUsage } from '../../quota-overview/providerAccountUsage';
import { nextResetDeadlineMs, quotaResetReads } from '../../quota-overview/resetDeadline';
import { buildUsageWidgetSnapshot } from '../../quota-overview/widgetSnapshot';
import { codexAccountDisplayKey } from '../../maker-host/codex-auth-identity';
import {
  readProviderAccountUsage, resetProviderAccountUsageForTest, setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader, setBailianPersonalUsageAdapter, setQianfanPersonalUsageAdapter,
} from '../../maker-host/provider-account-usage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { providerPresetOAuth, remoteProviderDisableKey } from '@cindy/model-providers';
const disabled = vi.hoisted(() => ({ providers: {} as Record<string, boolean> }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({ disabledProviders: disabled.providers }) }));
beforeEach(() => { disabled.providers = {}; });

import {
  kimiSource,
  claudeSource,
  codexSource,
  collectMenubarInputs,
  dayKeysEndingAt,
  distinctRemoteSubscriptions,
  paygSource,
  pluginEnginePoolRoutingAccounts,
  pluginEnginePoolSources,
  pluginEngineSource,
  type MenubarCollectDeps,
  modelDisplayNames,
  mimoTokenPlanSource,
  opencodeGoSource,
  stepFunPlanSource,
  subscriptionPoolSources,
  usageScope,
  xaiSource,
} from '../collect';
import { readRemoteSubscriptions, retainRemoteSubscriptions, REMOTE_RETAIN_MS, type RemoteSeen, type RemoteSubscriptionDeps } from '../remoteSubscriptions';
import { buildMenubarView, topModels, type MenubarSubscriptionInput } from '../snapshot';
import { ANTIGRAVITY_LOGO, logoForKind, MENUBAR_CINDY_LOGO, MENUBAR_HARNESS_LOGOS, monogramLogo, providerLogo } from '../logos';
import { buildMenubarUiStrings, createMenubarTranslate } from '../strings';
import { mainStringKeysUnder, rawMainString } from '../../i18n.desktop';
import { catalogQuota, findLocalCatalogSubscription } from '../../model-groups/catalogQuota.js';
import { describeModelCatalog } from '../../model-groups/modelCatalog.js';
import { DEFAULT_MENUBAR_SETTINGS } from '../../../shared/menubarQuota';
import { parseCopilotUsage } from '../../../shared/copilotUsage';
import { mergeClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import { parseProviderAccountUsage } from '../../../shared/providerAccountQuota';
import { PROVIDER_QUOTA_REF, type ProviderAccountUsageResult, type ZhipuCodingPlanQuotaSnapshot } from '../../../shared/providerAccountUsage';
import type { UsageHistoryPayload, UsageHistoryTask } from '../../usage/usageHistory';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';

const NOW = Date.UTC(2026, 9, 11, 3, 0, 0);
const nowSec = NOW / 1000;

function provider(overrides: Partial<ProviderView> & { id: string }): ProviderView {
  return {
    name: overrides.id,
    connected: true,
    suspended: false,
    removed: false,
    source: 'builtin',
    auth: { method: 'oauth' },
    access: { kind: 'subscription' },
    ...overrides,
  } as unknown as ProviderView;
}

describe('source mapping', () => {
  it.each([
    { resetsAt: null, firstDeadline: NOW + 60_000, widgetReset: null, name: 'no reported reset' },
    { resetsAt: NOW + 90_000, firstDeadline: NOW + 60_000, widgetReset: null, name: 'expiry before reset' },
    { resetsAt: NOW + 30_000, firstDeadline: NOW + 30_000, widgetReset: NOW + 30_000, name: 'reset before expiry' },
  ])('projects Step Plan allowance to the overview, widget and tool with $name', ({ resetsAt, firstDeadline, widgetReset }) => {
    const expiresAt = NOW + 60_000;
    const source = stepFunPlanSource(provider({ id: 'stepfun-plan-cn' }), {
      status: 'ready', stale: false, snapshot: {
        kind: 'stepfun-plan-quota', fetchedAt: NOW, buckets: [
          { total: '100', remaining: '83', usedPercent: 17, resetsAt, expiresAt },
          { total: '100', remaining: '0', usedPercent: 100, resetsAt: null, expiresAt: NOW },
        ],
      },
    }, NOW);
    expect(source.windows).toEqual([{
      kind: 'custom', label: 'Step Plan', usedPercent: 17, resetsAtMs: resetsAt, expiresAtMs: expiresAt, windowMinutes: 0,
      bucketRef: expect.any(String), allowance: { unit: 'credits', remaining: 83, total: 100 },
    }]);
    const infoAt = (now: number) => projectProviderInfo({ providerId: source.providerId }, {
      connected: true, topology: 'local', accessKind: 'subscription', billingMode: 'subscription', source,
    }, new Date(now).toISOString()).quota;
    const poolsAt = (now: number) => [...catalogQuota([provider({ id: source.providerId })], {
      now, accounts: () => null, subscription: () => source,
    })({ provider: source.providerId, device: 'local', agent: 'pi', model: 'step', label: 'Step' }).pools.values()];
    expect.soft(poolsAt(firstDeadline - 1)).toMatchObject([{ status: 'cached', remaining: 83, limit: 100, expires_at: expiresAt }]);
    expect.soft(poolsAt(firstDeadline)).toMatchObject([{ status: 'expired', remaining: null }]);
    expect.soft(infoAt(firstDeadline - 1)).toMatchObject({ status: 'available',
      balances: [{ currency: 'credits', remaining: 83, total: 100, resetsAt }],
    });
    expect.soft(infoAt(firstDeadline)).toEqual({
      status: firstDeadline === expiresAt ? 'unavailable' : 'stale', updatedAt: NOW, windows: [],
    });
    const reading = projectProviderAccountUsage([source], source.providerId, firstDeadline - 1);
    expect(reading).toMatchObject({ status: 'available', accounts: [{ status: 'available',
      windows: [{ usedPercent: 17, resetsAtMs: resetsAt, expiresAtMs: expiresAt, allowance: { unit: 'credits', remaining: 83, total: 100 } }],
      quotaBalances: [{ unit: 'credits', remaining: 83, total: 100, resetsAtMs: resetsAt, expiresAtMs: expiresAt }],
    }] });
    expect(reading).toEqual(parseProviderAccountUsage(reading, source.providerId));
    expect(JSON.stringify(reading)).not.toContain('bucketRef');
    const raw = (key: string) => rawMainString(key, 'en');
    const input: Parameters<typeof buildMenubarView>[0] = {
      sources: [source], tasks: [], updatedAtMs: NOW, usage: { days: [], scopes: { all: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] }, local: { daily: [], models: { '7': [], '30': [], '90': [] }, devices: [] } } }, nowMs: NOW, locale: 'en', moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    };
    const view = buildMenubarView(input);
    if (widgetReset === null) {
      expect(source.windows[0]?.expiresAtMs).toBe(expiresAt);
      expect(view.sources[0]?.when).toMatch(/^Expires /);
      expect(view.details['stepfun-plan-cn']?.facts).toContainEqual(expect.objectContaining({
        label: 'Step Plan', value: view.sources[0]?.when,
      }));
    }
    expect(buildUsageWidgetSnapshot(view, NOW, raw, undefined, 'desktop')?.sources).toEqual([
      expect.objectContaining({ id: 'stepfun-plan-cn', value: '83', resetsAtMs: widgetReset, when: view.sources[0]?.when }),
    ]);
    expect(buildUsageWidgetSnapshot(view, NOW, raw)?.sources).toEqual([
      expect.objectContaining({ id: 'stepfun-plan-cn', value: '83', resetsAtMs: widgetReset, when: widgetReset === null ? '' : view.sources[0]?.when }),
    ]);
    const cachedView = buildMenubarView({ ...input, nowMs: firstDeadline });
    expect(buildUsageWidgetSnapshot(cachedView, firstDeadline, raw, undefined, 'desktop')?.sources).toEqual([]);
    expect(nextResetDeadlineMs([source], NOW)).toBe(firstDeadline);
    const expired = projectProviderAccountUsage([source], source.providerId, firstDeadline);
    expect(expired).toMatchObject({ status: 'stale', accounts: [{ status: 'stale', windows: [] }] });
    expect(expired.accounts[0]?.quotaBalances ?? []).toEqual([]);
  });

  it('reads the generic Codex bucket and its credits', () => {
    const source = codexSource(
      provider({ id: 'codex-a', openAiAccount: { identity: 'a@example.com' } } as never),
      {
        planType: 'pro',
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            primary: { usedPercent: 40, windowMinutes: 10_080, resetsAt: nowSec + 86_400 },
            credits: { hasCredits: true, unlimited: false, balance: '1234.5' },
          },
        },
      } as never,
      NOW,
    );
    expect(source).toMatchObject({
      account: 'a@example.com',
      plan: 'Pro',
      credits: 1234.5,
      windows: [{ kind: 'week', usedPercent: 40, resetsAtMs: (nowSec + 86_400) * 1000 }],
    });
  });

  it('projects a Spark-only Codex window and drops its reading at reset', () => {
    const reset = nowSec + 60;
    const primary = { usedPercent: 23, windowMinutes: 300, resetsAt: reset };
    const codex = provider({ id: 'openai' });
    const payload = { updatedAt: NOW, appServerBuckets: { codex_bengalfox: { limitName: 'GPT-5.3-Codex-Spark', primary } } };
    const source = codexSource(codex, payload, NOW);
    expect(source.windows).toEqual([]);
    const read = (at: number) => projectProviderAccountUsage([source], 'openai', at);
    expect(read(NOW)).toMatchObject({ status: 'available', accounts: [{ updatedAtMs: null, windows: [
      { kind: 'session', label: 'GPT-5.3-Codex-Spark', usedPercent: 23, windowMinutes: 300, resetsAtMs: reset * 1000 },
    ] }] });
    expect(read(reset * 1000)).toMatchObject({ status: 'stale', accounts: [{ status: 'stale', windows: [] }] });
    const later = (reset + 2 * 86_400) * 1000;
    const expired = codexSource(codex, payload, later);
    expect(projectProviderAccountUsage([expired], 'openai', later)).toMatchObject({
      status: 'stale', accounts: [{ status: 'stale', windows: [] }],
    });
  });

  it('projects generic and model-specific Codex quotas once each and keeps the live generic window', () => {
    const reset = nowSec + 3_600;
    const source = codexSource(provider({ id: 'openai' }), { appServerBuckets: {
      codex: { primary: { usedPercent: 81, windowMinutes: 300, resetsAt: reset + 60 } },
      codex_bengalfox: { secondary: { usedPercent: 15, windowMinutes: 10_080, resetsAt: reset } },
    } }, NOW);
    const generic = { kind: 'session', label: null, usedPercent: 81, windowMinutes: 300, resetsAtMs: (reset + 60) * 1000 };
    const spark = { kind: 'week', label: 'codex_bengalfox', usedPercent: 15, windowMinutes: 10_080, resetsAtMs: reset * 1000 };
    expect(projectProviderAccountUsage([source], undefined, NOW).accounts[0].windows).toEqual([generic, spark]);
    expect(projectProviderAccountUsage([source], undefined, reset * 1000).accounts[0].windows).toEqual([generic]);
    const sparkWithExpiredGeneric = codexSource(provider({ id: 'openai' }), { appServerBuckets: {
      codex: { updatedAt: NOW - 600_000, primary: { usedPercent: 81, windowMinutes: 300, resetsAt: nowSec - 1 } },
      codex_bengalfox: { updatedAt: NOW, secondary: { usedPercent: 15, windowMinutes: 10_080, resetsAt: reset } },
    } }, NOW);
    expect(projectProviderAccountUsage([sparkWithExpiredGeneric], 'openai', NOW)).toMatchObject({
      status: 'available', accounts: [{ status: 'available', updatedAtMs: NOW, windows: [spark] }],
    });
  });

  it('evaluates each live Codex window before and after the fresh sibling resets', () => {
    const old = NOW - 600_000;
    const source = codexSource(provider({ id: 'openai' }), { appServerBuckets: {
      codex: { updatedAt: NOW, primary: { usedPercent: 20, windowMinutes: 300, resetsAt: nowSec + 1 } },
      codex_bengalfox: { updatedAt: old, secondary: { usedPercent: 45, windowMinutes: 10_080, resetsAt: nowSec + 600 } },
    } }, NOW);
    expect(projectProviderAccountUsage([source], 'openai', NOW)).toMatchObject({
      status: 'stale', accounts: [{ status: 'stale', updatedAtMs: NOW, windows: [{ usedPercent: 20 }, { usedPercent: 45 }] }],
    });
    expect(projectProviderAccountUsage([source], 'openai', NOW + 1000)).toMatchObject({
      status: 'stale', accounts: [{ status: 'stale', updatedAtMs: old, windows: [{ usedPercent: 45 }] }],
    });
  });

  it.each([
    { windowAt: NOW, creditsAt: NOW - 600_000 },
    { windowAt: NOW - 600_000, creditsAt: NOW },
  ])('keeps mixed-age Codex credits and windows stale with windowAt=$windowAt', ({ windowAt, creditsAt }) => {
    const source = codexSource(provider({ id: 'openai' }), {
      updatedAt: creditsAt,
      credits: { hasCredits: true, unlimited: false, balance: '21' },
      appServerBuckets: { codex: {
        updatedAt: windowAt, primary: { usedPercent: 35, windowMinutes: 300, resetsAt: nowSec + 600 },
      } },
    }, NOW);
    expect(projectProviderAccountUsage([source], 'openai', NOW)).toMatchObject({
      status: 'stale', accounts: [{ status: 'stale', updatedAtMs: NOW, credits: 21, windows: [{ usedPercent: 35 }] }],
    });
  });

  it('distinguishes an expired Grok reading from missing data and preserves a current prepaid balance', () => {
    const grok = provider({ id: 'xai' });
    const reading = { creditUsagePercent: 0, updatedAt: NOW, resetsAt: nowSec };
    const project = (snapshot: Parameters<typeof xaiSource>[1]) =>
      projectProviderAccountUsage([xaiSource(grok, snapshot, NOW)], 'xai', NOW);
    expect(project(reading)).toMatchObject({ status: 'stale', accounts: [{ status: 'stale', windows: [], prepaidUsd: null }] });
    const futureReset = nowSec + 3600;
    expect(project({ ...reading, resetsAt: futureReset, updatedAt: NOW - 31 * 60_000 }).status).toBe('stale');
    expect(project({ ...reading, resetsAt: futureReset, updatedAt: null }).status).toBe('unavailable');
    expect(project({ ...reading, prepaidBalance: 0 })).toMatchObject({
      status: 'available', accounts: [{ status: 'available', windows: [], prepaidUsd: 0 }],
    });
    expect(project({ ...reading, creditUsagePercent: null })).toMatchObject({
      status: 'unavailable', accounts: [{ status: 'unavailable', windows: [], prepaidUsd: null }],
    });
  });

  it('drops a window whose reset already passed', () => {
    const source = codexSource(
      provider({ id: 'openai' }),
      { primary: { usedPercent: 90, windowMinutes: 300, resetsAt: nowSec - 10 } } as never,
      NOW,
    );
    expect(source.windows).toEqual([]);
  });

  it('marks a native account stale only when a measured window expired and no current quota remains', () => {
    const codex = provider({ id: 'openai' });
    const claude = provider({ id: 'anthropic' });
    const expired = { usedPercent: 19, windowMinutes: 300, resetsAt: nowSec - 2 * 86_400 };
    const scoped = { modelDisplayName: 'Sonnet', utilization: 33, resetsAt: nowSec };
    const status = (source: MenubarSubscriptionInput) => projectProviderAccountUsage([source], source.providerId, NOW).accounts[0];
    expect(status(codexSource(codex, { appServerBuckets: { codex: { primary: expired } } } as never, NOW)))
      .toMatchObject({ status: 'stale', windows: [] });
    expect(status(claudeSource(claude, { scoped: [scoped] }, NOW))).toMatchObject({ status: 'stale', windows: [] });
    expect(status(claudeSource(claude, {
      source: 'oauth-endpoint', updatedAt: NOW, scoped: [scoped], sevenDay: { utilization: 0 },
    }, NOW)))
      .toMatchObject({ status: 'available', windows: [{ kind: 'week', usedPercent: 0 }] });
    expect(status(codexSource(codex, { primary: expired, credits: { hasCredits: true, unlimited: false, balance: '7' } } as never, NOW)))
      .toMatchObject({ status: 'available', windows: [], credits: 7 });
    expect(status(codexSource(codex, { primary: { ...expired, usedPercent: NaN } } as never, NOW)).status).toBe('unavailable');
    expect(status(claudeSource(claude, { scoped: [{ ...scoped, utilization: NaN }] }, NOW)).status).toBe('unavailable');
  });

  it('maps Claude session, week and per-model windows', () => {
    const source = claudeSource(
      provider({ id: 'anthropic' }),
      {
        subscriptionType: 'pro', planTier: 'pro', planDisplayName: 'Ultra',
        fiveHour: { utilization: 10, resetsAt: nowSec + 3600 },
        sevenDay: { utilization: 30, resetsAt: nowSec + 86_400 },
        scoped: [{ modelDisplayName: 'Fable', utilization: 50, resetsAt: nowSec + 86_400 }],
      } as never,
      NOW,
    );
    expect(source.account).toBeNull();
    expect(source.plan).toBe('Ultra');
    expect(source.windows.map((w) => [w.kind, w.label ?? null, w.usedPercent])).toEqual([
      ['session', null, 10],
      ['week', null, 30],
      ['scoped', 'Fable', 50],
    ]);
  });

  it('leaves local runtimes and the Cindy gateway out of pay-as-you-go', () => {
    expect(paygSource(provider({ id: 'ollama', auth: { method: 'none' } } as never))).toBeNull();
    expect(paygSource(provider({ id: 'xd', auth: { method: 'apiKey' } } as never))).toBeNull();
    expect(paygSource(provider({ id: 'glm', name: 'GLM', auth: { method: 'apiKey' }, access: { kind: 'api' } } as never))).toMatchObject({
      kind: 'payg',
      billing: 'api',
    });
  });

  it('lists calendar days across a month boundary', () => {
    expect(dayKeysEndingAt('2026-10-02', 3)).toEqual(['2026-09-30', '2026-10-01', '2026-10-02']);
  });
});

describe('collectMenubarInputs', () => {
  function task(sessionId: string, source?: string | null): UsageHistoryTask {
    return {
      taskKey: 'local:' + sessionId,
      deviceId: 'local',
      sessionId,
      title: sessionId,
      model: 'gpt-5.5',
      providerId: null,
      source,
      contextTokens: 0,
      contextWindow: 0,
      lastActiveAt: NOW,
    };
  }

  function usage(tasks: UsageHistoryTask[]): UsageHistoryPayload {
    const money = { amount: 1, currency: 'USD', approximate: false, kind: 'actual-cost' } as const;
    return {
      todayKey: '2026-10-11',
      modelDaily: [{ day: '2026-10-11', agentKind: 'codex', model: 'gpt-5.5', tokens: 1000, money, apiMoney: money, subscriptionEstimateMoney: money }],
      tasks,
      taskDaily: tasks.map((entry, index) => ({ day: '2026-10-11', taskKey: entry.taskKey, tokens: 100 - index })),
    } as UsageHistoryPayload;
  }

  function deps(overrides: Partial<MenubarCollectDeps> = {}): MenubarCollectDeps {
    return {
      nowMs: NOW,
      listProviders: async () => [
        provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' } } as never),
        provider({ id: 'anthropic' }),
      ],
      readCodex: async () => ({ primary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } }) as never,
      readClaude: async () => {
        throw new Error('offline');
      },
      readXai: async () => null,
      readBalance: async () => null,
      readUsage: async () => null,
      activities: () => [],
      sessionRow: async () => null,
      selfDeviceName: 'Mac',
      ...overrides,
    };
  }

  const copilot = provider({ id: 'copilot-test', source: 'user', name: 'private@example.test', auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! }, access: { kind: 'api' },
    routing: { pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' } } });

  async function collectPersonalCopilot(quota: Record<string, unknown>, nowMs = NOW) {
    const snapshot = parseCopilotUsage({
      copilot_plan: 'individual', token_based_billing: false, quota_snapshots: { premium_interactions: quota },
    }, NOW);
    return collectMenubarInputs(deps({ nowMs, listProviders: async () => [copilot], readPlanUsage: async () => ({
      status: 'ready', stale: false, snapshot,
    }) }));
  }

  const copilotReset = NOW + 60_000;

  it.each([28, 0])('preserves a Copilot balance of %i without a reported percentage', async remaining => {
    const { sources } = await collectPersonalCopilot({ unlimited: false, entitlement: 100, quota_remaining: remaining, quota_reset_at: copilotReset / 1000 });
    expect(sources).toContainEqual(expect.objectContaining({ providerId: copilot.id, windows: [], quotaFacts: expect.objectContaining({
      balances: [{ currency: 'premiumRequests', remaining, total: 100, resetsAt: copilotReset }],
    }) }));
    const reading = projectProviderAccountUsage(sources, copilot.id, NOW);
    expect(reading).toMatchObject({ status: 'available', accounts: [{
      status: 'available', windows: [], credits: null, balances: [],
      quotaBalances: [{ unit: 'premiumRequests', remaining, total: 100, resetsAtMs: copilotReset }],
    }] });
    expect(parseProviderAccountUsage(reading, copilot.id)).toEqual(reading);
    expect(JSON.stringify(reading)).not.toContain(copilot.name);
    expect(nextResetDeadlineMs(sources, NOW)).toBe(copilotReset);
    expect(quotaResetReads(sources, copilotReset, copilotReset).providers).toEqual(new Set([copilot.id]));
    const expired = projectProviderAccountUsage(sources, copilot.id, copilotReset);
    expect(expired).toMatchObject({ status: 'stale', accounts: [{ status: 'stale' }] });
    expect(expired.accounts[0]?.quotaBalances ?? []).toEqual([]);
  });

  it('expires cached unlimited Copilot readings exactly at a reported reset', async () => {
    const quota = { unlimited: true, quota_reset_at: copilotReset / 1000 };
    const { sources } = await collectPersonalCopilot(quota);
    const reading = projectProviderAccountUsage(sources, copilot.id, copilotReset - 1);
    expect(reading).toMatchObject({ status: 'available', accounts: [{ status: 'unlimited', windows: [], unlimitedResetsAtMs: copilotReset }] });
    expect(parseProviderAccountUsage(reading, copilot.id)).toEqual(reading);
    expect(nextResetDeadlineMs(sources, NOW)).toBe(copilotReset);
    expect(quotaResetReads(sources, copilotReset, copilotReset).providers).toEqual(new Set([copilot.id]));
    const expired = projectProviderAccountUsage(sources, copilot.id, copilotReset);
    expect(expired).toMatchObject({ status: 'stale', accounts: [{ status: 'stale', windows: [], updatedAtMs: NOW }] });
    const recollected = await collectPersonalCopilot(quota, copilotReset);
    expect(projectProviderAccountUsage(recollected.sources, copilot.id, copilotReset)).toEqual(expired);
  });

  it('keeps an unlimited Copilot reading without a reported reset and schedules no reset', async () => {
    const noReset = await collectPersonalCopilot({ unlimited: true });
    expect(projectProviderAccountUsage(noReset.sources, copilot.id, copilotReset)).toMatchObject({ status: 'available', accounts: [{ status: 'unlimited', windows: [] }] });
    expect(nextResetDeadlineMs(noReset.sources, NOW)).toBeNull();
    expect(quotaResetReads(noReset.sources, NOW, copilotReset).providers.size).toBe(0);
  });

  it('routes around an exhausted shared Copilot pool without displaying a fabricated percentage', async () => {
    const result = await collectMenubarInputs(deps({ listProviders: async () => [copilot], readPlanUsage: async () => ({
      status: 'ready', stale: false, snapshot: { kind: 'copilot-quota', plan: 'business', state: 'shared', hasQuota: false,
        unit: 'credits', used: null, remaining: null, percentRemaining: null, resetsAt: NOW + 60000, fetchedAt: NOW },
    }) }));
    expect(result.routing?.subscriptions).toContainEqual(expect.objectContaining({ providerId: copilot.id, routingAgent: 'pi',
      windows: [expect.objectContaining({ usedPercent: 100 })] }));
    expect(result.sources).toContainEqual(expect.objectContaining({ providerId: copilot.id, windows: [] }));
  });

  const glmQuota: ZhipuCodingPlanQuotaSnapshot = {
    kind: 'zhipu-coding-plan-quota',
    noPlan: false,
    level: null,
    fiveHour: { usedPercent: 20, resetsAt: null },
    weekly: { usedPercent: 35, resetsAt: NOW + 2 * 86_400_000 },
    fetchedAt: NOW,
  };
  const ready = (snapshot = glmQuota, stale = false): ProviderAccountUsageResult =>
    ({ status: 'ready', snapshot, stale });
  const glm = provider({ id: 'glm', auth: { method: 'apiKey' }, routing: {
    pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
  } });

  async function panel(collectDeps: MenubarCollectDeps, locale: 'en' | 'fr' = 'en', collected?: Awaited<ReturnType<typeof collectMenubarInputs>>) {
    const raw = (key: string) => rawMainString(key, locale);
    return buildMenubarView({
      ...(collected ?? await collectMenubarInputs(collectDeps)),
      nowMs: NOW, locale, moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, locale),
      t: createMenubarTranslate(locale, raw),
    });
  }

  it('leads the 30-day card with tokens and shows recorded spend only when actual spend exists', async () => {
    const input = usage([]);
    const money = input.modelDaily[0].money;
    input.days = [
      { day: '2026-09-11', money: { ...money, amount: 90 }, tokens: 0 },
      { day: '2026-10-11', money: { ...money, amount: 4.25 }, tokens: 0 },
    ];
    const estimate = { ...money, amount: 1.40, kind: 'value-estimate' } as const;
    input.modelDaily = [{ ...input.modelDaily[0], money: estimate,
      apiMoney: { ...money, amount: 0 }, subscriptionEstimateMoney: estimate }];
    const view = await panel(deps({ readUsage: async scope =>
      scope === 'local' ? { ...input, days: [] } : input }));
    expect(view.usage.scopes.all.monthSummary).toEqual(['1.0K tokens', 'Recorded spend $4.25']);
    expect(view.usage.scopes.local.monthSummary).toEqual(['1.0K tokens', 'Daily avg 33 tokens']);
  });

  it('charts models per range and names plugin engines, including rows recorded before engines were', async () => {
    const engine = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
      availability: { state: 'available' as const }, models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [], defaultPermissionMode: 'ask' as const,
    };
    const input = usage([]);
    const codex = input.modelDaily[0];
    const row = (overrides: Partial<UsageHistoryPayload['modelDaily'][number]>) => ({ ...codex, ...overrides });
    input.modelDaily = [
      codex,
      row({ agentKind: 'acp', model: 'gemini-4-neon', tokens: 3000 }),
      row({ agentKind: 'acp', model: 'gemini-4-neon', tokens: 500, providerId: engine.providerId, engineName: 'Antigravity' }),
      row({ agentKind: 'acp', model: 'mystery', tokens: 150 }),
      row({ agentKind: 'acp', model: 'mystery', tokens: 50, providerId: 'acp-plugin:gone:engine' }),
      ...['m1', 'm2', 'm3', 'm4'].map((model, i) => row({ agentKind: 'claude-code', model, tokens: 100 - i * 10 })),
      row({ agentKind: 'auxiliary', model: codex.model, tokens: 50 }),
      row({ day: '2026-08-20', model: 'old-heavy', tokens: 99_999 }),
      row({ day: '2026-10-08', agentKind: 'claude-code', model: 'm1', tokens: 7 }),
    ];
    const view = await panel(deps({ listPluginEngines: () => [engine], readUsage: async () => input }));
    const scope = view.usage.scopes.all;
    const { models, engines } = scope.breakdowns!;
    const today = (breakdown: { tokens: number[][] }) => breakdown.tokens.at(-1);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    const auxiliary = rawMainString('usageHistory.auxiliary.label', 'en');
    expect(models['30'].slices.map(slice => slice.color)).toEqual(['model1', 'model2', 'model3', 'model4', 'model5', 'ink2', 'ink3']);
    expect(models['30'].slices[0].id).toBe('model:gemini-4-neon');
    expect(models['30'].slices.slice(-2).map(slice => slice.name)).toEqual([rawMainString('menubar.ui.other', 'en'), auxiliary]);
    expect(today(models['30'])).toEqual([3500, 1000, 200, 100, 90, 150, 50]);
    expect(models['90'].slices[0].id).toBe('model:old-heavy');
    expect(models['30'].slices.map(slice => slice.id)).not.toContain('model:old-heavy');
    expect(engines['30'].slices.map(slice => [slice.name, slice.color])).toEqual([
      ['Codex', 'codex'], ['Claude Code', 'claude'], ['Pi', 'pi'], ['Antigravity', 'acp'],
      [rawMainString('menubar.harness.acp', 'en'), 'model5'], [auxiliary, 'ink3'],
    ]);
    expect(today(engines['30'])).toEqual([1000, 340, 0, 3500, 200, 50]);
    for (const range of ['7', '30', '90'] as const) {
      const days = scope.daily.slice(-Number(range)).map(day => sum(day.tokens));
      expect(models[range].tokens.map(sum)).toEqual(days);
      expect(engines[range].tokens.map(sum)).toEqual(days);
    }
    const m1 = models['7'].slices.findIndex(slice => slice.id === 'model:m1');
    expect(models['7'].tokens.map(day => day[m1])).toEqual([0, 0, 0, 7, 0, 0, 100]);
  });

  it('credits every kind of plugin engine row to the engine that ran it', async () => {
    const view = (key: string, name: string, models: string[], extra: object = {}) => ({
      key, providerId: 'acp-plugin:' + key, ghostId: key.split(':')[0], harnessId: key.split(':')[1], name,
      availability: { state: 'available' as const }, models: models.map(id => ({ id, displayName: id })),
      permissionModes: [], defaultPermissionMode: 'ask' as const, ...extra,
    });
    const agy = view('agy:agy', 'Antigravity', ['zeta-9-pro-high', 'shared-model'], { disabledModels: [{ id: 'zeta-old', displayName: 'Zeta Old' }] });
    const dsh = view('dsh:dsh', 'DSH', ['shared-model']);
    const account = view('agy:agy~aaaaaaaa', 'Antigravity · alpha', ['zeta-account'], { accountProviderOf: 'agy:agy' });
    const input = usage([]);
    const acp = (tokens: number, model: string, providerId?: string, engineName?: string) =>
      ({ ...input.modelDaily[0], agentKind: 'acp' as const, model, tokens, ...(providerId ? { providerId } : {}), ...(engineName ? { engineName } : {}) });
    input.modelDaily = [
      acp(1, 'zeta-9-pro'),
      acp(2, 'shared-model'),
      acp(4, 'zeta-old'),
      acp(8, 'zeta-account'),
      acp(16, 'gpt-x', 'acp-plugin:agy:agy@openai'),
      acp(32, 'zeta-9-pro', 'acp-plugin:agy:agy~bbbbbbbb'),
      acp(64, 'gone-model', 'acp-plugin:gone:x', 'Gone'),
      acp(128, 'old-model', 'acp-plugin:old:z', 'Old Engine'),
      acp(256, 'old-model', 'acp-plugin:old:z'),
      acp(512, 'lost-model', 'acp-plugin:lost:y'),
      acp(1024, 'shared-model', undefined, 'Antigravity'),
      acp(2048, 'gpt-x', 'acp-plugin:agy:agy~aaaaaaaa@openai'),
      acp(4096, 'gpt-x', 'acp-plugin:agy:agy~bbbbbbbb@openai'),
      acp(8192, 'zeta-old', undefined, 'DSH'),
    ];
    const result = await panel(deps({ listPluginEngines: () => [agy, dsh, account], readUsage: async () => input }));
    const engines = result.usage.scopes.all.breakdowns!.engines['30'];
    const today = engines.tokens.at(-1)!;
    const plugin = String(rawMainString('menubar.harness.acp', 'en'));
    expect(engines.slices.slice(3).map((slice, i) => [slice.name, today[i + 3]])).toEqual([
      ['DSH', 8192], ['Antigravity', 7229], [plugin, 514], ['Old Engine', 384], ['Gone', 64],
    ]);
  });

  it('retains only the stale provider status when expired plugin pool rows are hidden from the menu', async () => {
    const engine = {
      key: 'fixture:cli', providerId: 'acp-plugin:fixture:cli', ghostId: 'fixture', harnessId: 'cli',
      name: 'Fixture', reportsUsage: true as const, availability: { state: 'available' as const },
      models: [], permissionModes: [], defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const expired = { id: 'default', identity: 'private@example.test', paused: false, running: 0,
      status: 'ready' as const, limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows: [{ label: '5h', remainingPercent: 70, resetsAt: NOW }] } },
    };
    const read = async (accounts: SubscriptionPoolView['accounts']) => {
      const collected = await collectMenubarInputs(deps({ listProviders: async () => [], listPluginEngines: () => [engine],
        readPluginEnginePool: async () => ({ providerId: engine.providerId, configured: true, strategy: 'rotate', accounts }),
      }));
      return projectProviderAccountUsage(collected.sources, engine.providerId, NOW, false, collected.staleProviderIds);
    };
    expect(await read([expired])).toEqual({ status: 'stale', accounts: [] });
    expect(await read([{ ...expired, paused: true }, { ...expired, id: 'missing', usage: undefined }]))
      .toEqual({ status: 'unavailable', accounts: [] });
    expect(await read([expired, { ...expired, id: 'with-balance', usage: { plugin: {
      ...expired.usage.plugin, balances: [{ currency: 'USD', amount: '2' }],
    } } }])).toMatchObject({ status: 'available', accounts: [{ status: 'available', windows: [], balances: [{ currency: 'USD', amount: 2 }] }] });
  });

  it('projects eligible Antigravity accounts once across panel, widget and remote overview', async () => {
    const engine = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: 'Antigravity', reportsUsage: true as const, availability: { state: 'available' as const },
      models: [], permissionModes: [], defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
      remoteUse: { supported: true, enabled: true },
    };
    const separate = { ...engine, key: engine.key + '~aaaaaaaa', providerId: engine.providerId + '~aaaaaaaa',
      accountProviderOf: engine.key, name: 'Antigravity · bravo@example.test', remoteUse: { supported: false, enabled: false } };
    const account = (id: string, remainingPercent: number) => ({
      id, identity: id + '@example.test', plan: 'Pro', paused: id === 'default', running: 0,
      status: 'ready' as const, limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent, resetsAt: NOW + 86_400_000 }] } },
    });
    const original = account('default', 7);
    const alpha = account('alpha', 61);
    const bravo = account('bravo', 23);
    const pool = (providerId: string, accounts: SubscriptionPoolView['accounts']): SubscriptionPoolView =>
      ({ providerId, configured: true, strategy: 'rotate', accounts });
    let split = false;
    const list = () => split ? [engine, separate] : [engine];
    const collectDeps = deps({
      listProviders: async () => [], listPluginEngines: list,
      readPluginEngineUsage: async key => key === engine.key ? original.usage.plugin : null,
      readPluginEnginePool: async id => pool(id, id === separate.providerId ? [bravo] : split ? [original, alpha] : [original, alpha, bravo]),
    });
    const ids = [alpha, bravo].map(row => engine.providerId + ':account:' + row.id);
    const readWidget = async (hidden: string[] = []) => {
      const raw = (key: string) => rawMainString(key, 'en');
      const view = buildMenubarView({ ...await collectMenubarInputs(collectDeps), nowMs: NOW, locale: 'en', moneySymbol: '$',
        settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy: true, hidden }, harnessLogos: MENUBAR_HARNESS_LOGOS,
        uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'), t: createMenubarTranslate('en', raw) });
      return buildUsageWidgetSnapshot(view, NOW, raw)!.sources;
    };
    for (const moved of [false, true]) {
      split = moved;
      const visible = await readWidget();
      expect(visible.map(row => [row.id, row.value]).sort()).toEqual([[ids[0], '61'], [ids[1], '23']]);
      expect(new Set(visible.map(row => row.name)).size).toBe(2);
      expect(JSON.stringify(visible)).not.toContain('bravo@example.test');
    }
    expect((await readWidget([ids[0]!])).map(row => row.id)).toEqual([ids[1]]);
    const peer = { deviceId: 'peer', name: 'Peer', platform: 'darwin', online: true, remoteControlEnabled: true,
      isSelf: false, controlEnabled: true, appVersion: '9.0.0' };
    const remote = await readRemoteSubscriptions({
      nowMs: NOW, listDevices: async () => ({ devices: [peer, { ...peer, deviceId: providerShareHostPeer('share', 'other') }] as never }),
      invoke: async (deviceId, channel, args) => {
        expect(deviceId).toBe('peer');
        if (channel === 'maker:provider:list') return { ok: true, result: { providers: [] } };
        if (channel === 'maker:list-plugin-engines') return { ok: true, result: list() };
        expect([channel, args]).toEqual(['maker:subscription-accounts', [{ action: 'read', providerId: engine.providerId }]]);
        return { ok: true, result: pool(engine.providerId, [original, alpha]) };
      },
    });
    expect(remote.incomplete).toBe(false);
    expect(remote.sources.map(row => [row.id, row.account])).toEqual([['remote:peer:' + ids[0], alpha.identity]]);
  });

  it('uses a renamed plugin engine name instead of the account email prefix', async () => {
    const engine = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: 'Gemini', declaredName: 'Antigravity', reportsUsage: true as const,
      availability: { state: 'available' as const }, models: [], permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const account = {
      id: 'default', identity: 'prickywy@example.test', plan: 'Pro', paused: false, running: 0,
      status: 'ready' as const, limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent: 70, resetsAt: NOW + 86_400_000 }] } },
    };
    const view = await panel(deps({
      listProviders: async () => [],
      listPluginEngines: async () => [engine],
      readPluginEnginePool: async () => ({ providerId: engine.providerId, configured: true, strategy: 'rotate', accounts: [account] }),
    }));
    expect(view.sources.map(source => source.name)).toEqual(['Gemini']);
    expect(view.headlinePrimary).toContain('Gemini');
    expect(view.manage.map(row => row.title)).toEqual(['Gemini']);
    expect(view.details['acp-plugin:agy:agy']?.facts.find(fact => fact.label === 'Account')?.value).toBe('prickywy@example.test');
  });

  it('keeps a taken-out plugin provider name and does not copy a renamed engine onto split accounts', async () => {
    const base = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: 'Antigravity', reportsUsage: true as const, availability: { state: 'available' as const },
      models: [], permissionModes: [], defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const account = (id: string, identity: string) => ({
      id, identity, plan: 'Pro', paused: false, running: 0, status: 'ready' as const, limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent: 70, resetsAt: NOW + 86_400_000 }] } },
    });
    const pool = (providerId: string, accounts: ReturnType<typeof account>[]) =>
      ({ providerId, configured: true, strategy: 'rotate' as const, accounts });
    const work = {
      ...base, key: base.key + '~work', providerId: base.providerId + '~work', accountProviderOf: base.key,
      name: 'Work', declaredName: 'Antigravity',
    };
    const renamed = await panel(deps({
      listProviders: async () => [],
      listPluginEngines: async () => [base, work],
      readPluginEnginePool: async id => pool(id, id === work.providerId ? [account('work', 'ada@example.test')] : []),
    }));
    expect(renamed.sources.map(source => source.name)).toEqual(['Work']);

    const gemini = { ...base, name: 'Gemini', declaredName: 'Antigravity' };
    const split = {
      ...gemini, key: gemini.key + '~split', providerId: gemini.providerId + '~split', accountProviderOf: gemini.key,
      name: 'Gemini · bra@example.test', declaredName: undefined,
    };
    const divided = await panel(deps({
      listProviders: async () => [],
      listPluginEngines: async () => [gemini, split],
      readPluginEnginePool: async id => pool(id, [account(id === split.providerId ? 'bravo' : 'alpha', id === split.providerId ? 'bra@example.test' : 'ada@example.test')]),
    }));
    expect(divided.sources.map(source => source.name).sort()).toEqual(['Gemini', 'bra']);
  });

  it.each([
    { baseAccount: 'absent', expected: ['w•••k@example.test'] },
    { baseAccount: 'paused', expected: ['w•••k@example.test'] },
    { baseAccount: 'ready', expected: ['b•••a', 'w•••k@example.test'] },
  ])('keeps the renamed engine email out of generated split brands (base account $baseAccount)', async ({ baseAccount, expected }) => {
    const chosen = 'work@example.test';
    const base = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: chosen, declaredName: 'Antigravity', reportsUsage: true as const, availability: { state: 'available' as const },
      models: [], permissionModes: [], defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const split = {
      ...base, key: base.key + '~abcdefgh', providerId: base.providerId + '~abcdefgh', accountProviderOf: base.key,
      name: 'Antigravity · bra@example.test', declaredName: undefined,
    };
    const raw = (key: string) => rawMainString(key, 'en');
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [],
      listPluginEngines: () => [base, split],
      readPluginEnginePool: async id => ({
        providerId: id, configured: true, strategy: 'rotate',
        accounts: id === base.providerId && baseAccount === 'absent' ? [] : [{
          id: id === base.providerId ? 'default' : 'bravo', identity: id === base.providerId ? 'ada@example.test' : 'bra@example.test',
          paused: id === base.providerId && baseAccount === 'paused', running: 0, status: 'ready', limit: 1, weight: 1, directory: '',
          usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent: 70, resetsAt: NOW + 86_400_000 }] } },
        }],
      }),
    }));
    const view = buildMenubarView({
      ...collected,
      nowMs: NOW, locale: 'en', moneySymbol: '$',
      settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy: true },
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    const shown = JSON.stringify({ view, widget: buildUsageWidgetSnapshot(view, NOW, raw) });
    expect(view.sources.map(source => source.name).sort()).toEqual(expected);
    expect(shown).not.toContain(chosen);
  });

  it.each([
    { pluginName: 'Antigravity', login: 'ada@example.test', declaredSuffix: 'ada@example.test', mismatchedLive: null },
    { pluginName: 'Acme · Pro', login: 'ada@example.test', declaredSuffix: 'ada@example.test', mismatchedLive: null },
    { pluginName: 'Acme · Pro', login: 'ada@example.test', declaredSuffix: 'Actual Person', mismatchedLive: 'Actual Person' },
    { pluginName: '@acme/agent', login: 'ada@example.test', declaredSuffix: 'ada@example.test', mismatchedLive: null },
    { pluginName: 'Acme · Team', login: 'Team', declaredSuffix: 'Team', mismatchedLive: null },
  ])('masks an email set as a taken-out plugin provider name ($pluginName, suffix=$declaredSuffix)', async ({
    pluginName, login, declaredSuffix, mismatchedLive,
  }) => {
    const chosen = 'work@example.test';
    const base = {
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy',
      name: pluginName, reportsUsage: true as const, availability: { state: 'available' as const },
      models: [], permissionModes: [], defaultPermissionMode: 'ask' as const,
      accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const work = {
      ...base, key: base.key + '~work', providerId: base.providerId + '~work', accountProviderOf: base.key,
      name: chosen, declaredName: `${pluginName} · ${declaredSuffix}`,
    };
    const workPool: SubscriptionPoolView = {
      providerId: work.providerId, configured: true, strategy: 'rotate',
      accounts: [
        ...(mismatchedLive ? [{
          id: 'first', identity: 'expected@example.test', signedInIdentity: mismatchedLive,
          paused: false, running: 0, status: 'signed-out' as const, limit: 1, weight: 1, directory: '',
        }] : []),
        {
          id: 'work', identity: login, ...(mismatchedLive ? {} : { plan: 'Pro' }), paused: false, running: 0,
          status: 'ready' as const, limit: 1, weight: 1, directory: '',
          usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent: 70, resetsAt: NOW + 86_400_000 }] } },
        },
      ],
    };
    const raw = (key: string) => rawMainString(key, 'en');
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [],
      listPluginEngines: async () => [base, work],
      readPluginEnginePool: async id => id === work.providerId
        ? workPool
        : { providerId: id, configured: true, strategy: 'rotate' as const, accounts: [] },
    }));
    const view = buildMenubarView({
      ...collected,
      nowMs: NOW, locale: 'en', moneySymbol: '$',
      settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy: true },
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    const shown = JSON.stringify({ view, widget: buildUsageWidgetSnapshot(view, NOW, raw) });
    expect(collected.sources.map(source => source.kind === 'subscription' ? source.brand : null)).toEqual([pluginName]);
    expect(pluginEnginePoolSources(work, workPool, NOW).map(source => source.brand)).toEqual([pluginName]);
    expect(pluginEnginePoolSources({ ...base, name: chosen, declaredName: pluginName }, { ...workPool, providerId: base.providerId }, NOW).map(source => source.brand)).toEqual([pluginName]);
    expect(view.sources.map(source => source.name)).toEqual(['w•••k@example.test']);
    expect(view.sources[0]?.accessibilityLabel).toContain(pluginName);
    expect(view.details[view.sources[0]!.id]?.actionLabel).toBe('Start a session with w•••k@example.test');
    if (login.includes('@')) expect(shown).not.toContain(login);
    expect(shown).not.toContain(chosen);
    if (mismatchedLive) expect(shown).not.toContain(mismatchedLive);
  });

  it('keeps a renamed remote Antigravity engine name across panel sources and mobile widget snapshots', async () => {
    const peer = {
      deviceId: 'oregon', name: 'Oregon Desktop', platform: 'linux', online: true,
      remoteControlEnabled: true, isSelf: false, controlEnabled: true, appVersion: '9.0.0',
    };
    const account = (id: string, identity: string) => ({
      id, identity, plan: 'Pro', paused: false, running: 0, status: 'ready' as const, limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows: [{ label: 'Gemini · Weekly', remainingPercent: 100, resetsAt: NOW + 86_400_000 }] } },
    });
    const readRemoteView = async (engineName: string, accounts: ReturnType<typeof account>[], privacy = false) => {
      const engine = {
        key: '_root__cindy-antigravity-acp:agy',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        ghostId: 'cindy-antigravity-acp',
        harnessId: 'agy',
        harnessBrand: 'antigravity' as const,
        name: engineName,
        reportsUsage: true as const,
        availability: { state: 'available' as const },
        models: [],
        permissionModes: [],
        defaultPermissionMode: 'ask' as const,
        accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
        remoteUse: { supported: true, enabled: true },
      };
      const remote = await readRemoteSubscriptions({
        nowMs: NOW,
        listDevices: async () => ({ devices: [peer] as never }),
        invoke: async (_deviceId, channel) => {
          if (channel === 'maker:provider:list') return { ok: true, result: { providers: [] } };
          if (channel === 'maker:list-plugin-engines') return { ok: true, result: [engine] };
          return { ok: true, result: { providerId: engine.providerId, configured: true, strategy: 'rotate', accounts } };
        },
      });
      const raw = (key: string) => rawMainString(key, 'en');
      const collected = await collectMenubarInputs(deps({
        listProviders: async () => [],
        listPluginEngines: async () => [],
        readRemoteSubscriptions: async () => remote.sources,
      }));
      const view = buildMenubarView({
        ...collected,
        nowMs: NOW, locale: 'en', moneySymbol: '$',
        settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy },
        harnessLogos: MENUBAR_HARNESS_LOGOS,
        uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
        t: createMenubarTranslate('en', raw),
      });
      return { remote, view, widget: buildUsageWidgetSnapshot(view, NOW, raw) };
    };

    const renamed = await readRemoteView('Gemini Oregon', [account('default', 'prickywy@example.test')]);
    expect(renamed.remote.sources[0]).toMatchObject({ label: 'Gemini Oregon', providerName: 'Gemini Oregon' });
    expect(renamed.view.sources.map(source => source.name)).toEqual(['Gemini Oregon · Oregon Desktop']);
    expect(renamed.widget?.sources.map(source => source.name)).toEqual(['Gemini Oregon · Oregon Desktop']);

    for (const defaultName of ['Google Gemini', 'Antigravity']) {
      const unrenamed = await readRemoteView(defaultName, [account('default', 'prickywy@example.test')]);
      expect(unrenamed.remote.sources[0]?.label).toBeUndefined();
      expect(unrenamed.view.sources.map(source => source.name)).toEqual(['prickywy · Oregon Desktop']);
      expect(unrenamed.widget?.sources.map(source => source.name)).toEqual(['prickywy · Oregon Desktop']);
    }

    const multi = await readRemoteView('Gemini Oregon', [
      account('alpha', 'alice@example.test'),
      account('bravo', 'bob@example.test'),
    ]);
    expect(multi.view.sources.map(source => source.name).sort()).toEqual([
      'alice · Oregon Desktop',
      'bob · Oregon Desktop',
    ]);
    expect(multi.widget?.sources.map(source => source.name).sort()).toEqual([
      'alice · Oregon Desktop',
      'bob · Oregon Desktop',
    ]);

    const masked = await readRemoteView('work@example.test', [account('default', 'ada@example.test')], true);
    const serialized = JSON.stringify({ view: masked.view, widget: masked.widget });
    expect(masked.remote.sources[0]?.brand).toBe('Google Gemini');
    expect(masked.view.sources.map(source => source.name)).toEqual(['w•••k@example.test · Oregon Desktop']);
    expect(masked.widget?.sources.map(source => source.name)).toEqual(['w•••k@example.test · Oregon Desktop']);
    expect(serialized).not.toContain('work@example.test');
    expect(serialized).not.toContain('ada@example.test');
  });

  it.each([
    { label: 'a missing 5-hour reset', reading: ready(), value: '65', fills: [0.8, 0.65], resets: ['Weekly resets'], plan: '' },
    {
      label: 'a named plan with both resets',
      reading: ready({ ...glmQuota, level: 'pro', fiveHour: { usedPercent: 20, resetsAt: NOW + 3_600_000 } }),
      value: '65', fills: [0.8, 0.65], resets: ['5-hour resets', 'Weekly resets'], plan: 'PRO',
    },
    { label: 'the old plan', reading: ready({ ...glmQuota, weekly: null }), value: '80', fills: [0.8], resets: [], plan: '' },
    { label: 'an expired weekly window', reading: ready({ ...glmQuota, weekly: { usedPercent: 35, resetsAt: NOW } }), value: '80', fills: [0.8], resets: [], plan: '' },
    {
      label: 'two expired windows',
      reading: ready({ ...glmQuota, fiveHour: { usedPercent: 20, resetsAt: NOW }, weekly: { usedPercent: 35, resetsAt: NOW - 1 } }),
      value: '—', fills: [], resets: [], plan: '',
    },
    { label: 'no plan', reading: ready({ ...glmQuota, level: 'pro', noPlan: true }), value: '—', fills: [], resets: [], plan: '' },
    { label: 'stale data', reading: ready({ ...glmQuota, level: 'pro' }, true), value: '—', fills: [], resets: [], plan: '' },
    { label: 'a failed read', reading: { status: 'unavailable', error: 'network' } as const, value: '—', fills: [], resets: [], plan: '' },
  ])('shows the correct GLM amount in the panel for $label', async ({ reading, value, fills, resets, plan }) => {
    const readZhipu = vi.fn(async () => reading);
    const collectDeps = deps({
      listProviders: async () => [
        glm,
        provider({ id: 'glm-payg', auth: { method: 'apiKey' }, routing: { pi: { upstream: 'https://api.z.ai/api/paas/v4' } } } as Partial<ProviderView> & { id: string }),
        provider({ id: 'glm-preview', auth: { method: 'apiKey' }, routing: { pi: { upstream: 'https://api.z.ai/api/anthropic-preview' } } } as Partial<ProviderView> & { id: string }),
      ],
    });
    const view = await panel({ ...collectDeps, readZhipu });
    expect(readZhipu.mock.calls).toEqual([['glm', 'pi']]);
    expect(view.sources.map(source => [source.id, source.value ?? source.valueLabel])).toEqual([['glm', value]]);
    const detail = view.details.glm;
    expect(detail.bigValue).toBe(value);
    expect(detail.plan).toBe(plan);
    expect(detail.legend).toHaveLength(fills.length > 1 ? fills.length : 0);
    expect(detail.rings.map(ring => ring.fraction)).toEqual(fills.length ? fills : [0]);
    expect(detail.facts.filter(fact => fact.label.includes('resets')).map(fact => fact.label).sort()).toEqual(resets);
    expect(view.sources[0]?.resetsAtMs ?? null).toBe(resets.length ? glmQuota.weekly?.resetsAt : null);
  });

  it('falls back to the 5-hour GLM quota if weekly resets during collection', async () => {
    let now = NOW;
    const view = await panel(deps({
      now: () => now,
      listProviders: async () => [glm],
      readZhipu: async () => {
        now = NOW + 1;
        return ready({ ...glmQuota, weekly: { usedPercent: 35, resetsAt: now } });
      },
    }));
    expect(view.sources[0]).toMatchObject({ id: 'glm', value: '80', resetsAtMs: null });
    expect(view.details.glm.facts.map(fact => fact.label)).not.toContain('Weekly resets');
  });

  it('projects active MiMo Token Plan cycle to menubar/widget and drops expired or stale readings', async () => {
    const resetsAt = NOW + 10 * 86_400_000;
    const mimoProvider = provider({
      id: 'xiaomi-mimo-token-plan-cn',
      name: '小米 MiMo Token Plan',
      source: 'user',
      auth: { method: 'apiKey' },
      access: { kind: 'api' },
      routing: { codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' } },
    });
    const snapshot = {
      kind: 'mimo-token-plan-quota' as const,
      planCode: 'pro',
      periodStartAt: NOW - 20 * 86_400_000,
      resetsAt,
      totalCredits: 10_000_000,
      usedCredits: 1_500_000,
      remainingCredits: 8_500_000,
      usedPercent: 15,
      autoRenew: true,
      fetchedAt: NOW,
    };
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [mimoProvider],
      readPlanUsage: async () => ({ status: 'ready', stale: false, agent: 'codex', snapshot }),
    }));
    expect(collected.sources).toHaveLength(1);
    expect(collected.sources[0]).toMatchObject({
      kind: 'subscription',
      family: 'mimo-token-plan',
      plan: 'PRO',
      windows: [{ kind: 'period', label: 'plan_cycle', usedPercent: 15, resetsAtMs: resetsAt }],
    });
    const raw = (key: string) => rawMainString(key, 'en');
    const view = buildMenubarView({
      ...collected,
      nowMs: NOW,
      locale: 'en',
      moneySymbol: '$',
      settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    expect(view.details['xiaomi-mimo-token-plan-cn']?.bigCaption).toContain('Current cycle');
    expect(view.details['xiaomi-mimo-token-plan-cn']?.facts[0]?.label).toContain('Current cycle');
    expect(buildUsageWidgetSnapshot(view, NOW, raw)?.sources).toEqual([
      expect.objectContaining({ id: 'xiaomi-mimo-token-plan-cn', value: '85', resetsAtMs: resetsAt }),
    ]);

    expect(mimoTokenPlanSource(mimoProvider, { status: 'ready', stale: true, snapshot }, NOW).windows).toEqual([]);
    expect(mimoTokenPlanSource(mimoProvider, {
      status: 'ready',
      stale: false,
      snapshot: { ...snapshot, resetsAt: NOW },
    }, NOW).windows).toEqual([]);
  });

  it('drops expired remote GLM windows at each menu bar collection', async () => {
    const peers = await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: ready({
      ...glmQuota, fiveHour: { usedPercent: 20, resetsAt: NOW + 2 }, weekly: { usedPercent: 35, resetsAt: NOW + 1 },
    }) }), [provider({ id: 'glm-peer', agents: ['pi'], models: { pi: [] }, remoteInvocationEnabled: true,
      zhipuCodingPlanUsage: true } as never)], 'unrelated'));
    let now = NOW;
    const cached = deps({ listProviders: async () => [], readRemoteSubscriptions: async () => peers.sources, now: () => now });
    expect((await collectMenubarInputs(cached)).sources).toMatchObject([{ windows: [{ kind: 'session' }, { kind: 'week' }] }]);
    now += 1;
    expect((await collectMenubarInputs(cached)).sources).toMatchObject([{ windows: [{ kind: 'session' }] }]);
    now += 1;
    expect((await collectMenubarInputs(cached)).sources).toEqual([]);
    expect(peers.sources[0]?.windows).toHaveLength(2);
  });

  it('keeps existing providers’ amounts, resets, details and relative order with GLM connected', async () => {
    const reset = NOW + 86_400_000;
    const providers = [
      provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' } }),
      provider({ id: 'anthropic' }),
      provider({ id: 'xai' }),
      provider({ id: 'kimi-coding', auth: { method: 'apiKey' }, routing: {
        pi: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' },
      } }),
      provider({ id: 'opencode-go', auth: { method: 'apiKey' }, routing: {
        pi: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' },
      } }),
    ];
    const collectDeps = deps({
      listProviders: async () => providers,
      readClaude: async () => ({ sevenDay: { utilization: 10, resetsAt: reset / 1000 } }) as never,
      readXai: async () => ({ creditUsagePercent: 15, resetsAt: reset / 1000, updatedAt: NOW }),
      readKimi: async () => ({ status: 'ready', stale: false, snapshot: {
        kind: 'kimi-coding-quota', fetchedAt: NOW, windows: [{ id: 'limit_7d', usedPercent: 20, resetsAt: reset }],
      } }),
      readOpenCodeGo: async () => ({ status: 'ready', stale: false, snapshot: {
        kind: 'opencode-go-quota', fetchedAt: NOW, windows: [{ id: 'weekly', usedPercent: 25, limited: false, resetsAt: reset }],
      } }),
      readZhipu: async () => ready(),
    });
    const before = await panel(collectDeps);
    expect(before.sources).toHaveLength(providers.length);
    expect(Object.fromEntries(before.sources.map(source => [source.id, [source.value, source.resetsAtMs]]))).toEqual({
      openai: ['80', reset], anthropic: ['90', reset], xai: ['85', reset],
      'kimi-coding': ['80', reset], 'opencode-go': ['75', reset],
    });
    const after = await panel({ ...collectDeps, listProviders: async () => [...providers, glm] });
    expect(after.sources.filter(source => source.id !== glm.id)).toEqual(before.sources);
    for (const provider of providers) {
      expect(after.details[provider.id]).toEqual(before.details[provider.id]);
    }
  });

  it.each(['proved', 'separate', 'unknown'] as const)('uses %s quota identity when two engines share a provider connection', async scenario => {
    const reset = NOW + 120_000;
    const route = { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' as const };
    const kimi = provider({ id: 'kimi-coding', auth: { method: 'apiKey' }, models: {},
      routing: { codex: route, pi: route } });
    const runtimeReads = await collectMenubarInputs(deps({
      listProviders: async () => [kimi],
      readKimi: async (_provider, agent) => ({
        status: 'ready', stale: false,
        [PROVIDER_QUOTA_REF]: scenario === 'unknown' ? undefined : scenario === 'proved' ? 'confirmed-source' : agent,
        snapshot: { kind: 'kimi-coding-quota', fetchedAt: agent === 'codex' ? NOW : NOW - 10_000, windows: [
          { id: 'limit_5h', usedPercent: agent === 'codex' ? 23 : 25, resetsAt: reset },
          { id: 'limit_7d', usedPercent: 50, resetsAt: reset },
        ] },
      }),
    }));
    const quota = catalogQuota([kimi], { now: NOW, accounts: () => null,
      subscription: source => findLocalCatalogSubscription(source, runtimeReads.routing?.subscriptions) });
    const result = describeModelCatalog({ overview: { query: 'kimi', offset: 0, scenario: 'all', days: 7 } },
      { ok: true, codex: [{ id: 'kimi', label: 'Kimi', providers: [kimi] }],
        pi: [{ id: 'kimi', label: 'Kimi', providers: [kimi] }] },
      { providers: [kimi], pluginEngines: [], config: { routes: [] }, defaults: {}, activity: {}, quota });
    const pools = Object.values(result.pools as Record<string, { remaining: number; account_ref: string; minutes: number }>);
    const members = Object.values(result.members as Record<string, { pools: string[] }>);
    expect(pools.map(pool => [pool.minutes, pool.remaining])).toEqual(scenario === 'proved'
      ? [[300, 77], [10080, 50]]
      : [[300, 77], [10080, 50], [300, 75], [10080, 50]]);
    expect(new Set(pools.map(pool => pool.account_ref)).size).toBe(scenario === 'proved' ? 1 : 2);
    if (scenario === 'proved') expect(members[0]?.pools).toEqual(members[1]?.pools);
    expect(JSON.stringify(result)).not.toContain('confirmed-source');
  });

  it('matches ACP catalog quota windows by group label when every window has empty models and preserves explicit exclusion when resolved', () => {
    const agyProviderId = 'acp-plugin:antigravity:agy';
    const agyEngine = {
      key: 'antigravity:agy',
      providerId: agyProviderId,
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    const resetsAt = NOW + 3_600_000;
    const unresolvedSub = pluginEngineSource(agyEngine, {
      updatedAt: NOW,
      windows: [
        { label: 'Gemini models · 5h', remainingPercent: 95, resetsAt, windowMinutes: 300, models: [] },
        { label: 'Gemini models · weekly', remainingPercent: 72, resetsAt, windowMinutes: 10_080, models: [] },
        { label: 'Claude and GPT models · weekly', remainingPercent: 18, resetsAt, windowMinutes: 10_080, models: [] },
        { label: 'Unused', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
      ],
    }, NOW);
    const unresolvedQuota = catalogQuota([], {
      now: NOW,
      accounts: () => null,
      subscription: source => findLocalCatalogSubscription(source, [unresolvedSub]),
    });
    const geminiQuota = unresolvedQuota({
      agent: 'acp', device: 'local', provider: agyProviderId, model: 'gemini-4-neon', label: 'Gemini 4 Neon', sourceName: 'Antigravity',
    });
    const claudeQuota = unresolvedQuota({
      agent: 'acp', device: 'local', provider: agyProviderId, model: 'claude-opus-4-7', label: 'Claude Opus 4.7', sourceName: 'Antigravity',
    });
    expect([...geminiQuota.pools.values()].map(pool => pool.remaining)).toEqual([95, 72]);
    expect([...claudeQuota.pools.values()].map(pool => pool.remaining)).toEqual([18]);

    const resolvedSub = pluginEngineSource(agyEngine, {
      updatedAt: NOW,
      windows: [
        { label: 'Gemini models · 5h', remainingPercent: 84, resetsAt, windowMinutes: 300, models: ['gemini-4-neon'] },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [] },
      ],
    }, NOW);
    const resolvedQuota = catalogQuota([], {
      now: NOW,
      accounts: () => null,
      subscription: source => findLocalCatalogSubscription(source, [resolvedSub]),
    });
    const resolvedClaude = resolvedQuota({
      agent: 'acp', device: 'local', provider: agyProviderId, model: 'claude-opus-4-7', label: 'Claude Opus 4.7', sourceName: 'Antigravity',
    });
    expect([...resolvedClaude.pools.values()].map(pool => pool.reason)).toEqual(['no_applicable_window']);
  });

  it('collects separate engine quotas from the same connection, including mixed plan families', async () => {
    const command = provider({ id: 'custom-command', auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: {
        'claude-code': { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.kimi.com/coding/v1', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
      } });
    const readPlanUsage = vi.fn(async (_providerId: string, agent: string): Promise<ProviderAccountUsageResult> => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'command-code-quota', planId: null, monthlyCredits: 20, monthlyCreditsGranted: null, fetchedAt: NOW, windows: [
          { id: 'fiveHour', usedPercent: 100, resetsAt: NOW },
          { id: 'weekly', usedPercent: agent === 'pi' ? 23 : 100, resetsAt: NOW + 60000 },
          { id: 'monthly', usedPercent: 52, resetsAt: null },
        ],
      },
    }));
    const result = await collectMenubarInputs(deps({ listProviders: async () => [command], readPlanUsage }));
    expect(readPlanUsage.mock.calls).toEqual([[command.id, 'claude-code'], [command.id, 'pi']]);
    expect(result.routing?.subscriptions).toContainEqual(expect.objectContaining({
      providerId: command.id, family: 'kimi', routingAgent: 'codex',
    }));
    expect(result.routing?.subscriptions).toContainEqual(expect.objectContaining({
      routingAgent: 'claude-code', windows: expect.arrayContaining([expect.objectContaining({ kind: 'week', usedPercent: 100 })]),
    }));
    expect(result.routing?.subscriptions).toContainEqual(expect.objectContaining({
      providerId: command.id, kind: 'subscription', routingAgent: 'pi', windows: [
        expect.objectContaining({ kind: 'week', usedPercent: 23, resetsAtMs: NOW + 60000 }),
        expect.objectContaining({ kind: 'period', usedPercent: 52, resetsAtMs: null }),
      ],
    }));
  });

  it('projects each separately authorized Bailian monthly quota to the panel and widgets', async () => {
    const route = { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', authStrategy: 'api-key-header' as const };
    const personal = (id: string, catalogPresetId = 'aliyun-bailian-token-plan-cn') =>
      provider({ id, source: 'user', auth: { method: 'apiKey' }, routing: { pi: { ...route, catalogPresetId } } });
    const resetsAt = NOW + 10_000;
    const read = vi.fn(async (providerId: string, _agent: string): Promise<ProviderAccountUsageResult> => {
      if (providerId === 'not-linked') return { status: 'unavailable', error: 'no-credentials' };
      return { status: 'ready', stale: false,
        snapshot: { kind: 'bailian-personal-quota', usedPercent: providerId === 'personal' ? 20 : 65,
          resetsAt: providerId === 'expired' ? NOW : resetsAt, fetchedAt: NOW } };
    });
    const inputs = deps({
      listProviders: async () => [personal('not-linked'), personal('personal'), personal('alias'), personal('expired'), personal('team', 'aliyun-bailian-token-plan-team-cn')],
      readBailianPersonal: read,
      activities: () => [{ sessionId: 'bailian-task', phase: 'running', startedAtMs: NOW - 1000 } as never],
      sessionRow: async () => ({ title: 'Bailian task', model: 'qwen3', agentKind: 'pi', providerId: 'personal' }),
    });
    const collected = await collectMenubarInputs(inputs);
    const view = await panel(inputs, 'en', collected);
    expect(projectProviderAccountUsage(collected.sources, 'expired', NOW, false, collected.staleProviderIds))
      .toEqual({ status: 'stale', accounts: [] });
    expect(projectProviderAccountUsage(collected.sources, 'not-linked', NOW, false, collected.staleProviderIds))
      .toEqual({ status: 'unavailable', accounts: [] });
    expect(read.mock.calls).toEqual([['not-linked', 'pi'], ['personal', 'pi'], ['alias', 'pi'], ['expired', 'pi']]);
    expect(view.sources.find(s => s.id === 'personal')).toMatchObject({ value: '80', resetsAtMs: resetsAt, active: false });
    expect(view.sources.find(s => s.id === 'alias')).toMatchObject({ value: '35', resetsAtMs: resetsAt });
    expect(view.sources.some(s => s.id === 'not-linked')).toBe(false);
    for (const target of ['mobile', 'desktop'] as const) {
      expect(buildUsageWidgetSnapshot(view, NOW, () => null, undefined, target)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'personal', value: '80', resetsAtMs: resetsAt }),
        expect.objectContaining({ id: 'alias', value: '35', resetsAtMs: resetsAt }),
      ]));
    }
  });

  it('projects the current local Qianfan allowance to the overview and desktop widget without a reset', async () => {
    const personal = provider({
      id: 'qianfan-personal', source: 'user', auth: { method: 'apiKey' },
      routing: { codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' } },
    });
    let expiresAt = NOW + 60_000;
    const read = vi.fn(async (): Promise<ProviderAccountUsageResult> => ({
      status: 'ready', stale: false,
      snapshot: { kind: 'qianfan-personal-quota', unit: 'credits', used: 25, total: 100, fetchedAt: NOW, expiresAt },
    }));
    const inputs = deps({ listProviders: async () => [personal], readQianfanPersonal: read });
    const collected = await collectMenubarInputs(inputs);
    const view = await panel(inputs, 'en', collected);
    expect(collected.routing?.subscriptions.some(source => source.id === personal.id)).toBe(false);
    expect(read).toHaveBeenCalledWith(personal.id);
    expect(view.sources.find(source => source.id === personal.id)).toMatchObject({ value: '75', resetsAtMs: null });
    expect(view.details[personal.id]?.facts).toContainEqual(expect.objectContaining({ value: '75 / 100 credits' }));
    expect(buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'desktop')?.sources).toContainEqual(
      expect.objectContaining({ id: personal.id, value: '75', resetsAtMs: null, detail: expect.objectContaining({ bigCaption: '75 / 100 credits' }) }),
    );
    expect(buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'mobile', collected.sources))
      .toMatchObject({ sources: [], updatedAtMs: null });
    const french = await panel(inputs, 'fr');
    expect(french.details[personal.id]).toMatchObject({
      bigCaption: '75 / 100 crédits', facts: expect.arrayContaining([expect.objectContaining({ value: '75 / 100 crédits' })]),
    });
    expiresAt = NOW;
    const expired = await panel(inputs);
    expect(buildUsageWidgetSnapshot(expired, NOW, () => null, undefined, 'desktop')?.sources.some(source => source.id === personal.id)).toBe(false);
  });

  it('preserves other quotas and their freshness on mobile when Qianfan shares the connection', async () => {
    const mimoUpdatedAt = NOW - 30 * 60_000;
    const mixed = provider({ id: 'mixed-qianfan-mimo', source: 'user', auth: { method: 'apiKey' }, routing: {
      codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' },
    } });
    const inputs = deps({
      listProviders: async () => [mixed],
      readQianfanPersonal: async () => ({ status: 'ready', stale: false,
        snapshot: { kind: 'qianfan-personal-quota', unit: 'tokens', used: 50, total: 100, fetchedAt: NOW, expiresAt: NOW + 60_000 } }),
      readPlanUsage: async () => ({ status: 'ready', stale: false,
        snapshot: { kind: 'mimo-token-plan-quota', usedPercent: 20, planCode: 'pro', resetsAt: NOW + 60_000, fetchedAt: mimoUpdatedAt,
          periodStartAt: NOW - 60_000, totalCredits: 100, usedCredits: 20, remainingCredits: 80, autoRenew: false } }),
    });
    const qianfanId = `qianfan-personal:${mixed.id}`;
    const collected = await collectMenubarInputs(inputs);
    const sibling = collected.sources.find(source => source.kind === 'subscription' && source.id === qianfanId);
    if (!sibling || sibling.kind !== 'subscription') throw new Error('missing Qianfan reading');
    collected.sources.push({ ...sibling, id: 'acp:blossom', providerId: 'acp:blossom', family: 'plugin', brand: 'Blossom',
      updatedAtMs: mimoUpdatedAt - 60_000 });
    const view = await panel(inputs, 'en', collected);
    expect(view.sources.map(source => source.id).sort()).toEqual([mixed.id, qianfanId, 'acp:blossom'].sort());
    expect(view.details[qianfanId]?.bigCaption).toBe('50 / 100 tokens');
    const desktop = buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'desktop', collected.sources);
    const mobile = buildUsageWidgetSnapshot(view, NOW, () => null, undefined, 'mobile', collected.sources);
    expect(desktop?.updatedAtMs).toBe(NOW);
    expect(desktop?.sources.map(source => source.id).sort())
      .toEqual([mixed.id, qianfanId, 'acp:blossom'].sort());
    expect(mobile?.updatedAtMs).toBe(mimoUpdatedAt);
    expect(mobile?.sources.map(source => source.id).sort())
      .toEqual([mixed.id, 'acp:blossom'].sort());
    expect(collected.routing?.subscriptions.map(source => source.family)).toEqual(['mimo-token-plan']);
  });

  it('reads Qianfan and Bailian Personal separately through the host dispatcher on a shared connection', async () => {
    const routing: Provider['routing'] = {
      codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', authStrategy: 'api-key-header',
        catalogPresetId: 'aliyun-bailian-token-plan-cn' },
    };
    const mixed: Provider = {
      id: 'mixed-qianfan-bailian', name: 'Mixed', source: 'user', agents: ['codex', 'pi'],
      auth: { method: 'apiKey' }, routing, models: {},
    };
    const qianfan: ProviderAccountUsageResult = { status: 'ready', stale: false,
      snapshot: { kind: 'qianfan-personal-quota', unit: 'credits', used: 25, total: 100, fetchedAt: NOW, expiresAt: NOW + 60_000 } };
    const bailian: ProviderAccountUsageResult = { status: 'ready', stale: false,
      snapshot: { kind: 'bailian-personal-quota', usedPercent: 20, resetsAt: NOW + 50_000, fetchedAt: NOW } };
    const readQianfan = vi.fn(async () => qianfan);
    const readBailian = vi.fn(async (): Promise<ProviderAccountUsageResult> => bailian);
    setAccountUsageOwnerStampReader(() => ({ dataOwnerId: 'quota-test', generation: 1 }));
    setAccountUsageProviderReader(id => id === mixed.id ? mixed : undefined);
    setQianfanPersonalUsageAdapter({ read: readQianfan, connect: readQianfan, disconnect: readQianfan });
    setBailianPersonalUsageAdapter({ read: readBailian, connect: readBailian, disconnect: readBailian });
    try {
      const input = deps({
        listProviders: async () => [provider({ id: mixed.id, source: mixed.source, auth: mixed.auth, routing })],
        readQianfanPersonal: providerId => readProviderAccountUsage({ providerId }),
        readBailianPersonal: (providerId, agent) => readProviderAccountUsage({ providerId, agent }),
      });
      const view = await panel(input);
      expect(readQianfan).toHaveBeenCalledTimes(1);
      expect(readBailian).toHaveBeenCalledTimes(1);
      expect(view.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: mixed.id, value: '80' }),
        expect.objectContaining({ id: `qianfan-personal:${mixed.id}`, value: '75' }),
      ]));
      readBailian.mockResolvedValueOnce({ status: 'unavailable', error: 'no-credentials' });
      expect((await panel(input)).sources).toEqual([
        expect.objectContaining({ id: `qianfan-personal:${mixed.id}`, value: '75' }),
      ]);
      expect((await panel(input)).sources).toEqual(view.sources);
    } finally {
      resetProviderAccountUsageForTest();
    }
  });

  it('shows bound Coding Plan in the panel and widget without putting it in routing or marking it active', async () => {
    const coding = provider({ id: 'bailian-coding', source: 'user', auth: { method: 'apiKey' }, routing: { pi: {
      upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-coding',
    } } });
    const readBailianCoding = vi.fn(async (): Promise<ProviderAccountUsageResult> => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'bailian-coding-quota', level: 'pro', fetchedAt: NOW,
        windows: [{ id: 'perWeek', remaining: 500, total: 1000, resetsAt: NOW + 60_000 }],
      },
    }));
    const input = deps({
      listProviders: async () => [coding],
      readBailianCoding,
      activities: () => [{ sessionId: 'coding-task', phase: 'running', startedAtMs: NOW - 1000 } as never],
      sessionRow: async () => ({ title: 'Coding task', model: 'qwen3', agentKind: 'pi', providerId: coding.id }),
    });
    const view = await panel(input);
    expect(view.sources.find(source => source.id === coding.id)).toMatchObject({ value: '50', active: false });
    expect(buildUsageWidgetSnapshot(view, NOW, () => null)?.sources).toContainEqual(expect.objectContaining({ id: coding.id, value: '50' }));
    const collected = await collectMenubarInputs(input);
    expect(collected.routing?.subscriptions.some(source => source.providerId === coding.id)).not.toBe(true);
  });

  it('includes auxiliary task tokens without charging them at the conversation model rate', async () => {
    const input = usage([task('mixed')]);
    input.taskDaily![0].tokens = 10100;
    input.taskDaily![0].auxiliaryTokens = 10000;
    const collected = await collectMenubarInputs(deps({ readUsage: async () => input }));
    expect(collected.tasks[0].tokensToday).toBe(10100);
    expect(collected.tasks[0].valueToday).toBeCloseTo(0.1);
  });

  it('keeps the other sources when one reader fails', async () => {
    const errors: string[] = [];
    const collected = await collectMenubarInputs(deps({ onError: (scope) => errors.push(scope) }));
    expect(collected.sources.map((s) => s.id)).toEqual(['openai', 'anthropic']);
    expect(errors).toEqual(['claude:anthropic']);
    const claude = collected.sources[1];
    expect(claude.kind === 'subscription' && claude.windows).toEqual([]);
  });

  const pool: SubscriptionPoolView = {
    providerId: 'openai', configured: true, strategy: 'rotate',
    accounts: ['default', 'extra'].map((id, index) => ({
      id, paused: false, limit: 4, weight: 1, directory: `/fixture/${id}`,
      identity: `${id}@example.com`, plan: index ? 'pro' : 'plus', status: 'ready', running: index,
      usage: { codex: { credits: null, buckets: { codex: {
        limitId: 'codex', limitName: null, updatedAt: NOW,
        primary: null, secondary: { usedPercent: index ? 35 : 90, windowMinutes: 10_080, resetsAt: nowSec + 86_400 },
      } } } },
    })),
  };

  it.each(['pool', 'direct'] as const)('preserves Claude quota observation provenance after a partial event (%s)', placement => {
    const claude = provider({ id: 'anthropic' });
    const fullRead = {
      source: 'oauth-endpoint', updatedAt: NOW - 600_000,
      fiveHour: { utilization: 20, resetsAt: nowSec + 30 },
      sevenDay: { utilization: 35, resetsAt: nowSec + 300 },
      scoped: [{ modelDisplayName: 'Sonnet', utilization: 60, resetsAt: nowSec + 600 }],
    };
    const partial = mergeClaudeSubscriptionUsageSnapshot(fullRead, {
      source: 'unified-headers', updatedAt: NOW, fiveHour: { utilization: 45, resetsAt: nowSec + 60 },
    });
    const sources = (snapshot: typeof partial) => placement === 'direct' ? [claudeSource(claude, snapshot, NOW)]
      : subscriptionPoolSources(claude, { ...pool, providerId: claude.id, accounts: [
        { ...pool.accounts[0], usage: { claude: snapshot }, usageUpdatedAt: fullRead.updatedAt },
      ] }, NOW);
    const read = (snapshot: typeof partial, now = NOW) => projectProviderAccountUsage(sources(snapshot), claude.id, now).accounts[0];
    const fresh = { ...fullRead, updatedAt: NOW - 60_000 };
    const retained = mergeClaudeSubscriptionUsageSnapshot(fresh, {
      source: 'unified-headers', updatedAt: NOW, fiveHour: { utilization: 45, resetsAt: nowSec + 30 },
    });
    expect(read(retained)).toMatchObject({ status: 'available', updatedAtMs: fresh.updatedAt,
      windows: [{ usedPercent: 20 }, { usedPercent: 35 }, { usedPercent: 60 }] });
    expect(read(retained, NOW + 120_000)).toMatchObject({ status: 'stale', updatedAtMs: fresh.updatedAt });
    const mixed = mergeClaudeSubscriptionUsageSnapshot(fresh, {
      source: 'unified-headers', updatedAt: NOW, fiveHour: { utilization: 45, resetsAt: nowSec + 10 },
    });
    expect(read(mixed)).toMatchObject({ status: 'stale', updatedAtMs: null });
    expect(read(mixed, NOW + 10_000)).toMatchObject({ status: 'available', updatedAtMs: fresh.updatedAt });
    expect(read({ ...fresh, scoped: [{ ...fresh.scoped[0], updatedAt: NOW - 180_000 }] }))
      .toMatchObject({ status: 'stale', updatedAtMs: fresh.updatedAt });
    expect(sources(partial)[0].updatedAtMs).toBe(NOW);
    expect(read(partial)).toMatchObject({ status: 'stale', updatedAtMs: null,
      windows: [{ usedPercent: 45 }, { usedPercent: 35 }, { usedPercent: 60 }] });
    expect(read(partial, NOW + 600_000)).toMatchObject({ status: 'stale', updatedAtMs: null, windows: [] });
    expect(read({ ...partial, source: undefined })).toMatchObject({ status: 'stale', updatedAtMs: null });
    expect(read(fullRead)).toMatchObject({ status: 'stale', updatedAtMs: fullRead.updatedAt });
    expect(read({ ...fullRead, updatedAt: NOW })).toMatchObject({ status: 'available', updatedAtMs: NOW });
  });

  it.each([NOW - 1000, undefined])('keeps a partially updated Codex bucket stale after a full read at %s', usageUpdatedAt => {
    const usage = { codex: { credits: null, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt: NOW,
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: nowSec + 60 },
      secondary: { usedPercent: 65, windowMinutes: 10_080, resetsAt: nowSec + 3600 },
    } } } };
    const project = (readAt?: number, nowMs = NOW) => projectProviderAccountUsage(subscriptionPoolSources(provider({ id: pool.providerId }), {
      ...pool, accounts: [{ ...pool.accounts[0], usage, usageUpdatedAt: readAt }],
    }, NOW), pool.providerId, nowMs).accounts[0];
    expect(project(usageUpdatedAt)).toMatchObject({ status: 'stale', updatedAtMs: null,
      windows: [{ usedPercent: 10 }, { usedPercent: 65 }] });
    expect(project(NOW)).toMatchObject({ status: 'available', updatedAtMs: NOW });
    expect(project(usageUpdatedAt, NOW + 3_600_000)).toMatchObject({ status: 'stale', updatedAtMs: null, windows: [] });
  });

  it('keeps the last confirmed Codex observation when a partially updated scoped bucket expires', () => {
    const stableBucket = { limitId: 'codex', limitName: null, updatedAt: NOW - 2000, primary: null,
      secondary: { usedPercent: 30, windowMinutes: 10_080, resetsAt: nowSec + 3600 } };
    const usage = { codex: { credits: null, buckets: { codex: stableBucket,
      spark: { ...stableBucket, limitId: 'spark', updatedAt: NOW,
        secondary: { usedPercent: 65, windowMinutes: 10_080, resetsAt: nowSec + 1 } },
    } } };
    const sources = subscriptionPoolSources(provider({ id: pool.providerId }), {
      ...pool, accounts: [{ ...pool.accounts[0], usage, usageUpdatedAt: NOW - 1000 }],
    }, NOW);
    expect(projectProviderAccountUsage(sources, pool.providerId, NOW).accounts[0]).toMatchObject({
      status: 'stale', updatedAtMs: stableBucket.updatedAt, windows: [{ usedPercent: 30 }, { usedPercent: 65 }],
    });
    expect(projectProviderAccountUsage(sources, pool.providerId, NOW + 1000).accounts[0]).toMatchObject({
      status: 'available', updatedAtMs: stableBucket.updatedAt, windows: [{ usedPercent: 30 }],
    });
  });

  it.each([
    { balance: '0', unlimited: false, amount: 0, creditsAt: NOW - 600_000 },
    { balance: '21', unlimited: false, amount: 21, creditsAt: NOW - 600_000 },
    { balance: null, unlimited: true, amount: null, creditsAt: NOW - 600_000 },
    { balance: '0', unlimited: false, amount: 0, creditsAt: undefined },
  ])('retains pooled Codex credits after reset ($balance, unlimited=$unlimited, observed=$creditsAt)', ({ balance, unlimited, amount, creditsAt }) => {
    const account = pool.accounts[1];
    const usage = { codex: {
      credits: { hasCredits: balance !== '0', unlimited, balance },
      buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null,
        secondary: { usedPercent: 45, windowMinutes: 10_080, resetsAt: nowSec + 1 } } },
    } };
    const sources = subscriptionPoolSources(provider({ id: pool.providerId }), {
      ...pool, accounts: [{ ...account, usage, usageUpdatedAt: creditsAt }],
    }, NOW);
    expect(sources[0].updatedAtMs).toBe(NOW);
    const result = projectProviderAccountUsage(sources, pool.providerId, NOW + 1000);
    expect(result.accounts[0]).toMatchObject({ updatedAtMs: creditsAt ?? null, credits: amount, creditsUnlimited: unlimited, windows: [] });
    if (creditsAt !== undefined) expect(result).toMatchObject({ status: 'stale', accounts: [{ status: 'stale' }] });
  });

  it.each(['disabled members', 'removed model', 'removed merged provider'] as const)(
    'keeps an unreadable route row without counting its saved account when it has %s',
    async (state) => {
      const fallback = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5', accountId: 'default' };
      const config: ModelGroupsConfig = {
        sourceRoutes: state === 'removed merged provider' ? [] : [
          { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', sources: [{ providerId: 'openai' }] },
        ],
        routes: [{
          id: 'daily', name: 'Daily', strategy: 'expiring', candidates: [
            { ...fallback, merged: { id: 'auto:openai', model: 'gpt-5.5' } },
            { ...fallback, model: 'gpt-5.5-mini', accountId: 'extra' },
          ],
        }],
      };
      if (state !== 'removed model') config.routes.push({
        id: 'auto:openai:gpt-5.5', name: 'OpenAI', strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-5.5' },
        candidates: [{ ...fallback, off: state === 'disabled members' }],
      });
      const routing = (await panel(deps({
        listProviders: async () => [provider({ id: 'openai', name: 'OpenAI' })],
        readSubscriptionPool: async () => pool,
        readRoutes: () => config,
      }))).routing!;
      const route = routing.nodes['r:daily'];
      expect(route.cell.value).toBe('65');
      expect(route.childIds).toHaveLength(2);
      expect(JSON.parse(JSON.stringify(routing.nodes[route.childIds[0]]))).toMatchObject({
        cell: { logoSvg: expect.stringMatching(/<svg/), value: null, fill: null },
        childIds: [],
      });
    },
  );

  it('shows each pooled account with its own plan, quota and running marker', async () => {
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [provider({ id: 'openai', openAiAccount: { identity: 'wrong@example.com' } } as never)],
      readSubscriptionPool: async () => pool,
      readCodexResets: async () => ({ count: 2, earliestExpiryMs: null }),
    }));
    expect(collected.sources).toMatchObject([
      { id: 'openai', account: 'default@example.com', plan: 'Plus', consuming: false,
        windows: [{ usedPercent: 90 }], resetCredits: { count: 2 } },
      { id: 'openai:account:extra', providerId: 'openai', account: 'extra@example.com', plan: 'Pro', consuming: true,
        windows: [{ usedPercent: 35 }], resetCredits: null },
    ]);
  });

  it('turns the smart-routing config into the merged and custom scopes, without hidden routes or members switched off', async () => {
    const strategy: ModelGroupsConfig['routes'][number]['strategy'] = 'expiring';
    const account = (accountId: string) => ({ agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-5.5', accountId });
    const config: ModelGroupsConfig = {
      sourceRoutes: [
        { id: 'auto:openai', name: 'OpenAI', strategy, auto: true, sources: [
          { providerId: 'openai', accountId: 'default' }, { providerId: 'openai', accountId: 'extra' },
          { providerId: 'openai', accountId: 'benched', off: true },
        ] },
        { id: 'auto:hidden', name: 'Hidden provider', strategy, auto: true, hidden: true, sources: [{ providerId: 'openai' }] },
      ],
      routes: [
        { id: 'daily', name: 'Daily', strategy, candidates: [
          { ...account('default'), merged: { id: 'auto:openai', model: 'gpt-5.5' } },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5-mini', off: true },
        ] },
        { id: 'tucked', name: 'Tucked away', strategy, hidden: true, candidates: [account('default')] },
        { id: 'auto:openai:gpt-5.5', name: 'OpenAI', strategy, parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt-5.5' },
          candidates: [account('default'), account('extra'), { ...account('benched'), off: true }] },
      ],
    };
    const collectDeps = deps({
      listProviders: async () => [provider({ id: 'openai', name: 'OpenAI' })],
      readSubscriptionPool: async () => pool,
      readRoutes: () => config,
    });
    const collected = await collectMenubarInputs(collectDeps);
    expect(collected.routes).toMatchObject([
      { kind: 'merged', id: 'auto:openai', name: 'OpenAI', members: [{ providerId: 'openai', accountId: 'default', name: 'OpenAI' }, { accountId: 'extra' }] },
      { kind: 'custom', id: 'daily', name: 'Daily', sources: [{ name: 'OpenAI', model: { id: 'gpt-5.5' }, members: [{ accountId: 'default' }, { accountId: 'extra' }] }] },
    ]);
    expect(collected.routes).toHaveLength(2);
    const routing = (await panel(collectDeps)).routing!;
    expect(routing.scopes.map((scope) => [scope.id, scope.nodeIds])).toEqual([['merged', ['m:auto:openai']], ['routes', ['r:daily']]]);
    const openai = routing.nodes['m:auto:openai'];
    expect(openai.cell.value).toBe('62');
    expect(openai.childIds.map((id) => routing.nodes[id].cell.value)).toEqual(['10', '65']);
    const row = routing.nodes[routing.nodes['r:daily'].childIds[0]];
    expect(row.cell.value).toBe('62');
    expect(row.childIds.map((id) => routing.nodes[id].cell.value)).toEqual(['10', '65']);
    expect(row.childIds.map((id) => routing.nodes[id].detailId)).toEqual(['openai', 'openai:account:extra']);
    expect((await panel(deps({ readRoutes: () => ({ routes: [] }) }))).routing).toBeUndefined();
    const agyRoute: ModelGroupsConfig = {
      routes: [{ id: 'expert', name: 'Expert', strategy, candidates: [
        { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
      ] }],
    };
    const agyCollected = await collectMenubarInputs(deps({
      listPluginEngines: () => [{
        key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'cindy-antigravity-acp',
        name: 'Antigravity', reportsUsage: true, availability: { state: 'ready' },
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      } as never],
      readRoutes: () => agyRoute,
    }));
    expect(agyCollected.routes).toMatchObject([
      { kind: 'custom', id: 'expert', sources: [{ model: { id: 'gemini-4-neon', name: 'Gemini 4 Neon' } }] },
    ]);

    const remoteAgyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const remoteStudio = { id: 'studio', name: 'Studio' };
    const remoteAgyAccounts: MenubarSubscriptionInput[] = [
      {
        kind: 'subscription',
        id: `remote:studio:${remoteAgyProviderId}`,
        providerId: remoteAgyProviderId,
        family: 'plugin',
        logoSvg: '',
        brand: 'Google Gemini',
        account: 'sub1@huang.co',
        plan: 'Google AI Ultra',
        windows: [{ kind: 'week', label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent: 100, resetsAtMs: NOW + 3 * 86_400_000, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        pooled: true,
        device: remoteStudio,
        accountKeys: [`plugin:account:studio:_root__cindy-antigravity-acp:agy:default`],
      },
      {
        kind: 'subscription',
        id: `remote:studio:${remoteAgyProviderId}:account:sub2`,
        providerId: remoteAgyProviderId,
        family: 'plugin',
        logoSvg: '',
        brand: 'Google Gemini',
        account: 'sub2@huang.co',
        plan: 'Google AI Ultra',
        windows: [{ kind: 'week', label: 'Gemini Models · weekly', displayLabel: 'Gemini Models · weekly', models: ['gemini-4-neon'], usedPercent: 53, resetsAtMs: NOW + 4 * 86_400_000, windowMinutes: 10_080 }],
        credits: null,
        creditsUnlimited: false,
        prepaidUsd: null,
        updatedAtMs: NOW,
        pooled: true,
        device: remoteStudio,
        accountKeys: [`plugin:account:studio:_root__cindy-antigravity-acp:agy:sub2`],
      },
    ];
    const remoteRouteConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Google Gemini',
        strategy,
        sources: [{ providerId: remoteAgyProviderId, agentDeviceId: 'studio' }],
      }],
      routes: [{
        id: 'expert',
        name: 'Expert',
        strategy,
        candidates: [{ agentKind: 'acp', providerId: remoteAgyProviderId, agentDeviceId: 'studio', model: 'gemini-4-neon' }],
      }],
    };
    const remoteCollected = await collectMenubarInputs(deps({
      listProviders: async () => [],
      listPluginEngines: () => [],
      readRemoteSubscriptions: async () => remoteAgyAccounts,
      readRoutes: () => remoteRouteConfig,
    }));
    expect(remoteCollected.routes).toMatchObject([
      { kind: 'merged', id: 'auto:antigravity', members: [{ providerId: remoteAgyProviderId, agentDeviceId: 'studio', name: 'Google Gemini' }] },
      { kind: 'custom', id: 'expert', sources: [{ name: 'Google Gemini', members: [{ providerId: remoteAgyProviderId, agentDeviceId: 'studio', name: 'Google Gemini' }] }] },
    ]);
  });

  it.each(['local', 'remote'])('reads a legacy Codex target pool on %s', async location => {
    const legacy = provider({ id: 'legacy-codex', subscriptionAccountPool: 'openai',
      auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [] } });
    const owned: SubscriptionPoolView = { ...pool, providerId: legacy.id, kind: 'openai',
      accounts: pool.accounts.map((account, index) => ({ ...account, id: `owned-${index}` })) };
    const calls: string[] = [];
    const remote = location === 'remote' ? (await readRemoteSubscriptions(remoteDeps(async (_device, channel) => {
      calls.push(channel);
      return { ok: true, result: owned };
    }, [legacy]))).sources.filter(source => source.providerId === legacy.id) : [];
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => location === 'local' ? [legacy] : [],
      readSubscriptionPool: async id => { expect(id).toBe(legacy.id); return owned; },
      readRemoteSubscriptions: async () => remote,
    }));
    expect(collected.sources).toMatchObject([
      { providerId: legacy.id, family: 'codex', account: 'default@example.com', windows: [{ usedPercent: 90 }] },
      { providerId: legacy.id, family: 'codex', account: 'extra@example.com', windows: [{ usedPercent: 35 }] },
    ]);
    if (location === 'remote') expect(calls).not.toContain('maker:usage:account');
  });

  it('keeps names chosen on the owning computer when its subscriptions are shown elsewhere', async () => {
    const renamed = provider({ id: 'openai-work', source: 'user', name: 'OpenAI · 工作', customName: true,
      subscriptionAccountPool: 'openai', auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [] } } as never);
    const single: SubscriptionPoolView = { ...pool, providerId: renamed.id, kind: 'openai', accounts: [pool.accounts[0]!] };
    const named: SubscriptionPoolView = { ...pool, providerId: 'openai', kind: 'openai',
      accounts: pool.accounts.map((account, index) => index === 1 ? { ...account, label: '主力账号' } : account) };
    const remote = (await readRemoteSubscriptions(remoteDeps(async (_device, _channel, args) => {
      const providerId = (args[0] as { providerId?: string } | undefined)?.providerId;
      return { ok: true, result: providerId === renamed.id ? single : named };
    }, [renamed]))).sources;
    const collected = await collectMenubarInputs(deps({ listProviders: async () => [], readRemoteSubscriptions: async () => remote }));
    const raw = (key: string) => rawMainString(key, 'en');
    const view = buildMenubarView({ ...collected, nowMs: NOW, locale: 'en', moneySymbol: '$',
      settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy: false }, harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'), t: createMenubarTranslate('en', raw) });
    const names = view.sources.map(source => source.name);
    expect(names).toContain('OpenAI · 工作 · Peer');
    expect(names).toContain('主力账号 · Peer');
  });

  it.each(['local', 'remote'])('keeps same-email Codex workspaces separate on %s', async (location) => {
    const workspaces = { ...pool, accounts: pool.accounts.map((account, index) => ({
      ...account, identity: 'same@example.com', plan: index ? 'team' : 'plus',
    })) };
    const remote = location === 'remote'
      ? (await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: workspaces })))).sources : [];
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => location === 'local' ? [provider({ id: 'openai' })] : [],
      readSubscriptionPool: async () => workspaces,
      readRemoteSubscriptions: async () => remote,
    }));
    expect(collected.sources).toHaveLength(2);
    expect(collected.sources).toMatchObject([
      { plan: 'Plus', windows: [{ usedPercent: 90 }], consuming: false },
      { plan: 'Team', windows: [{ usedPercent: 35 }], consuming: location === 'local' },
    ]);
  });

  it('counts a verified pooled subscription once across providers and own computers', async () => {
    const owned = { ...pool, accounts: [{ ...pool.accounts[0], accountKey: 'verified-person-workspace' }] };
    const peer = (await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: owned })))).sources;
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [provider({ id: 'openai' }), provider({ id: 'independent', subscriptionAccountPool: 'openai' })],
      readSubscriptionPool: async id => ({ ...owned, providerId: id, kind: 'openai',
        accounts: owned.accounts.map(account => ({ ...account, running: id === 'independent' ? 1 : 0 })) }),
      readRemoteSubscriptions: async () => peer,
    }));
    expect(collected.sources).toHaveLength(1);
    expect(collected.sources[0]).toMatchObject({ providerId: 'openai', consuming: true, windows: [{ usedPercent: 90 }] });
  });

  it('recognizes the same native login before and after adding an account pool', async () => {
    const identity = 'default@example.com';
    const key = codexAccountDisplayKey(identity, 'workspace')!;
    const owned = { ...pool, accounts: [{ ...pool.accounts[0], accountKey: key }] };
    const peer = (await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: owned })))).sources;
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' }, openAiAccount: { identity, source: 'oauth' } })],
      readCodex: async () => ({ accountId: 'workspace', primary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } }) as never,
      readRemoteSubscriptions: async () => peer,
    }));
    expect(collected.sources).toHaveLength(1);
    expect(collected.sources[0]).toMatchObject({ id: 'openai', account: identity });
  });

  it('labels a deduplicated account action with the provider it actually starts', async () => {
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [
        provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' }, openAiAccount: { identity: 'same@example.com' } } as never),
        provider({ id: 'openai-work', source: 'user', name: '工作连接', customName: true,
          auth: { method: 'oauth', native: 'codex' }, openAiAccount: { identity: 'same@example.com' } } as never),
      ],
      readCodex: async () => ({ accountId: 'workspace', primary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } }) as never,
    }));
    expect(collected.sources.map(source => source.id)).toEqual(['openai']);
    const raw = (key: string) => rawMainString(key, 'en');
    const view = buildMenubarView({ ...collected, nowMs: NOW, locale: 'en', moneySymbol: '$',
      settings: { ...DEFAULT_MENUBAR_SETTINGS, privacy: false }, harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'), t: createMenubarTranslate('en', raw) });
    expect(view.details.openai.action).toEqual({ kind: 'new-task', providerId: 'openai' });
    expect(view.details.openai.actionLabel).not.toContain('工作连接');
  });

  it('deduplicates local accounts while retaining different people in one workspace', async () => {
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => ['openai', 'legacy', 'other'].map((id) => provider({
        id, auth: { method: 'oauth', native: 'codex' },
        openAiAccount: { identity: id === 'other' ? 'other@example.com' : 'same@example.com' },
      } as never)),
      readCodex: async () => ({ accountId: 'workspace', primary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } }) as never,
    }));
    expect(collected.sources.map((source) => source.id)).toEqual(['openai', 'other']);
  });

  it.each(['local', 'remote'])('keeps Claude pool plans and per-model windows attached to their account on %s', async location => {
    const claudePool: SubscriptionPoolView = {
      ...pool, providerId: 'anthropic', accounts: pool.accounts.map((account, index) => ({
        ...account, plan: index ? 'pro' : undefined, planTier: index ? 'pro' : undefined,
        planDisplayName: index ? 'Ultra' : undefined, usage: { claude: {
          updatedAt: NOW, subscriptionType: 'pro',
          fiveHour: { utilization: index ? 25 : 80, resetsAt: nowSec + 3600 },
          sevenDay: { utilization: index ? 35 : 90, resetsAt: nowSec + 86_400 },
          scoped: [{ modelDisplayName: 'Sonnet', utilization: index ? 40 : 95, resetsAt: nowSec + 86_400 }],
        } },
      })),
    };
    const remote = location === 'remote'
      ? (await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: claudePool }), [], 'anthropic'))).sources : [];
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => location === 'local' ? [provider({ id: 'anthropic' })] : [],
      readSubscriptionPool: async () => claudePool,
      readRemoteSubscriptions: async () => remote,
    }));
    const prefix = location === 'remote' ? 'remote:peer:' : '';
    expect(collected.sources).toMatchObject([
      { id: `${prefix}anthropic`, account: 'default@example.com', plan: 'Pro',
        windows: [{ usedPercent: 80 }, { usedPercent: 90 }, { label: 'Sonnet', usedPercent: 95 }] },
      { id: `${prefix}anthropic:account:extra`, account: 'extra@example.com', plan: 'Ultra',
        windows: [{ usedPercent: 25 }, { usedPercent: 35 }, { label: 'Sonnet', usedPercent: 40 }] },
    ]);
  });

  it('does not resurrect a paused pooled account through its migrated provider alias', async () => {
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [provider({ id: 'openai' }), provider({ id: 'legacy', subscriptionPoolAlias: true,
        auth: { method: 'oauth', native: 'codex' }, openAiAccount: { identity: 'extra@example.com' } } as never)],
      readSubscriptionPool: async () => ({ ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: true })) }),
    }));
    expect(collected.sources).toEqual([]);
  });

  it.each(['paused', 'signed-out', 'unavailable', 'failed'] as const)('never borrows default quota when pool is %s', async (state) => {
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [provider({ id: 'openai', openAiAccount: { identity: 'wrong@example.com' } } as never)],
      readSubscriptionPool: async () => {
        if (state === 'failed') throw new Error('offline');
        return { ...pool, accounts: [ { ...pool.accounts[1],
          paused: state === 'paused', status: state === 'paused' ? 'ready' : state,
        } ] };
      },
    }));
    if (state === 'paused') expect(collected.sources).toEqual([]);
    else {
      expect(collected.sources).toHaveLength(1);
      expect(collected.sources[0]).toMatchObject({ windows: [] });
      expect(collected.sources[0]).not.toMatchObject({ account: 'wrong@example.com' });
    }
  });

  function remoteDeps(invoke: RemoteSubscriptionDeps['invoke'], aliases: ProviderView[] = [], providerId = 'openai'): RemoteSubscriptionDeps {
    return { nowMs: NOW, listDevices: async () => ({ devices: [{
      deviceId: 'peer', name: 'Peer', isSelf: false, online: true, remoteControlEnabled: true,
      controlEnabled: true, platform: 'darwin', appVersion: '9.0.0',
    }] as never }), invoke: async (id, channel, args) => channel === 'maker:provider:list'
      ? { ok: true, result: { providers: [provider({ id: providerId, remoteInvocationEnabled: true,
          agents: ['codex'], models: { codex: [] }, openAiAccount: { identity: 'wrong@example.com' } } as never), ...aliases] } }
      : channel === 'maker:list-plugin-engines'
        ? { ok: true, result: [] }
        : invoke(id, channel, args),
    };
  }

  it.each(['kimi', 'opencode-go'] as const)('projects both %s engine quotas for routing and retains only one menu card', async plan => {
    const kimi = plan === 'kimi';
    const offered = provider({
      id: 'peer-plan', remoteInvocationEnabled: true, auth: { method: 'apiKey' },
      agents: ['claude-code', 'pi'], models: { 'claude-code': [], pi: [] },
      [kimi ? 'kimiCodingUsageAgents' : 'opencodeGoUsageAgents']: ['claude-code', 'pi'],
    } as never);
    const reset = NOW + 60000;
    let piFailure: 'TIMEOUT' | 'PERMISSION_DENIED' | undefined;
    const invoke = vi.fn<RemoteSubscriptionDeps['invoke']>(async (_device, _channel, args) => {
      const pi = (args[0] as { agent: string }).agent === 'pi';
      if (pi && piFailure) return { ok: false, error: { code: piFailure, message: 'fixture' } };
      const usedPercent = pi ? 100 : 42;
      return { ok: true, result: { status: 'ready', stale: false, snapshot: kimi ? {
        kind: 'kimi-coding-quota', fetchedAt: NOW, windows: [{ id: 'limit_7d', usedPercent, resetsAt: reset }],
      } : {
        kind: 'opencode-go-quota', fetchedAt: NOW, windows: [{ id: 'weekly', usedPercent, limited: pi, resetsAt: reset }],
      } } };
    });
    const collect = (sources: MenubarSubscriptionInput[]) => collectMenubarInputs(deps({
      listProviders: async () => [], readRemoteSubscriptions: async () => sources,
    }));
    const peer = remoteDeps(invoke, [offered], 'unrelated');
    const first = retainRemoteSubscriptions(new Map(), await readRemoteSubscriptions(peer), NOW);
    expect(invoke.mock.calls.map(([, channel, args]) => [channel, args[0]])).toEqual(
      ['claude-code', 'pi'].map(agent => [kimi ? 'maker:usage:kimi-coding' : 'maker:usage:opencode-go', { providerId: offered.id, agent }]),
    );
    const collected = await collect(first.sources);
    expect(collected.sources).toMatchObject([{ id: 'remote:peer:peer-plan' }]);
    expect(collected.routing?.subscriptions).toMatchObject([
      { providerId: offered.id, device: { id: 'peer' }, routingAgent: 'claude-code', windows: [{ usedPercent: 42 }] },
      { providerId: offered.id, device: { id: 'peer' }, routingAgent: 'pi', windows: [{ usedPercent: 100 }] },
    ]);

    piFailure = 'TIMEOUT';
    const retained = retainRemoteSubscriptions(first.seen, await readRemoteSubscriptions(peer), NOW + 1000);
    expect(retained.sources).toContainEqual(expect.objectContaining({ routingAgent: 'pi', lastSeenAtMs: NOW }));
    expect((await collect(retained.sources)).routing?.subscriptions).toMatchObject([{ routingAgent: 'claude-code' }]);
    piFailure = 'PERMISSION_DENIED';
    const denied = retainRemoteSubscriptions(retained.seen, await readRemoteSubscriptions(peer), NOW + 2000);
    expect(denied.sources).toMatchObject([{ routingAgent: 'claude-code' }]);
  });

  it.each(['kimi', 'opencode-go'] as const)('retains %s cards through stale readings and transient failures until retention expires', async plan => {
    const kimi = plan === 'kimi';
    const offered = provider({
      id: 'peer-plan', remoteInvocationEnabled: true, auth: { method: 'apiKey' },
      agents: ['claude-code', 'pi'], models: { 'claude-code': [], pi: [] },
      [kimi ? 'kimiCodingUsageAgents' : 'opencodeGoUsageAgents']: ['claude-code', 'pi'],
    } as never);
    const reset = NOW + 60000;
    type Mode = 'ready' | 'stale' | 'network' | 'updating' | 'auth' | 'no-credentials' | 'unsupported';
    let mode: Mode = 'ready';
    const readyResult = {
      status: 'ready', stale: false, snapshot: kimi ? {
        kind: 'kimi-coding-quota', fetchedAt: NOW, windows: [{ id: 'limit_7d', usedPercent: 42, resetsAt: reset }],
      } : {
        kind: 'opencode-go-quota', fetchedAt: NOW, windows: [{ id: 'weekly', usedPercent: 42, limited: false, resetsAt: reset }],
      },
    };
    const invoke = vi.fn<RemoteSubscriptionDeps['invoke']>(async () => {
      if (mode === 'ready') return { ok: true, result: readyResult };
      if (mode === 'stale') return { ok: true, result: { ...readyResult, stale: true } };
      if (mode === 'auth' || mode === 'no-credentials' || mode === 'network' || mode === 'updating') {
        return { ok: true, result: { status: 'unavailable', error: mode } };
      }
      return { ok: true, result: { status: 'unsupported' } };
    });
    const peer = remoteDeps(invoke, [offered], 'unrelated');
    const first = retainRemoteSubscriptions(new Map(), await readRemoteSubscriptions(peer), NOW);
    const expectedIds = first.sources.map((source) => source.id).sort();
    expect(expectedIds).toHaveLength(2);
    expect(distinctRemoteSubscriptions([], first.sources).map((source) => source.id)).toEqual(['remote:peer:peer-plan']);

    for (const failure of ['stale', 'network', 'updating'] as const) {
      mode = failure;
      const read = await readRemoteSubscriptions(peer);
      expect(read.incomplete).toBe(true);
      expect([...read.failed].sort()).toEqual(expectedIds);
      const retained = retainRemoteSubscriptions(first.seen, read, NOW + 1000);
      expect(retained.sources.map((source) => source.id).sort()).toEqual(expectedIds);
      expect(retained.sources.every((source) => source.lastSeenAtMs === NOW)).toBe(true);
      expect(distinctRemoteSubscriptions([], retained.sources).map((source) => source.id)).toEqual(['remote:peer:peer-plan']);
      expect(retainRemoteSubscriptions(retained.seen, read, NOW + REMOTE_RETAIN_MS).sources).toEqual([]);
    }

    for (const permanent of ['auth', 'no-credentials', 'unsupported'] as const) {
      mode = permanent;
      const read = await readRemoteSubscriptions(peer);
      expect(read.incomplete).toBe(false);
      expect(read.failed.size).toBe(0);
      expect(retainRemoteSubscriptions(first.seen, read, NOW + 1000).sources).toEqual([]);
    }
  });

  it('reads GLM windows only for an offered same-account connection', async () => {
    const glm = { agents: ['pi'], models: { pi: [] }, auth: { method: 'apiKey' }, remoteInvocationEnabled: true, zhipuCodingPlanUsage: true, zhipuCodingPlanUsageAgents: ['pi'] };
    const read = vi.fn<RemoteSubscriptionDeps['invoke']>(async () => ({ ok: true, result: { status: 'ready', stale: false, snapshot: {
      kind: 'zhipu-coding-plan-quota', level: 'pro', fetchedAt: NOW, noPlan: false,
      fiveHour: { usedPercent: 42, resetsAt: null }, weekly: { usedPercent: 33, resetsAt: NOW + 1000 },
    } } }));
    const deps = remoteDeps(read, [
      provider({ ...glm, id: 'offered' } as never),
      provider({ ...glm, id: 'closed', remoteInvocationEnabled: false } as never),
      provider({ ...glm, id: 'old', zhipuCodingPlanUsage: undefined } as never),
    ], 'unrelated');
    const result = await readRemoteSubscriptions(deps);
    expect(read.mock.calls).toEqual([['peer', 'maker:usage:zhipu-coding-plan', [{ providerId: 'offered' }]]]);
    expect(result.sources).toMatchObject([{ id: 'remote:peer:offered', family: 'zhipu', plan: 'PRO', routingAgent: 'pi',
      windows: [{ kind: 'session', usedPercent: 42 }, { kind: 'week', usedPercent: 33 }],
    }]);
    read.mockResolvedValue({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } });
    expect(await readRemoteSubscriptions(deps)).toMatchObject({ sources: [], incomplete: false });
  });

  it('removes locally stopped remote accounts from live quota and offline retention', async () => {
    const first = await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: pool })));
    expect(first.sources.length).toBeGreaterThan(0);
    const previous = retainRemoteSubscriptions(new Map(), first, NOW).seen;
    disabled.providers[remoteProviderDisableKey('peer', 'openai')] = true;
    const next = await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: pool })));
    expect(next.sources).toEqual([]);
    const offline = { ...next, unreachable: new Set(['peer']) };
    expect(retainRemoteSubscriptions(previous, offline, NOW + 1).sources).toEqual([]);
  });

  it('does not resurrect paused peer accounts through migrated aliases', async () => {
    const calls: unknown[] = [];
    const result = await readRemoteSubscriptions(remoteDeps(async (_id, channel, args) => {
      calls.push([channel, args]);
      return { ok: true, result: { ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: true })) } };
    }, [provider({ id: 'legacy', subscriptionPoolAlias: true, remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [] }, auth: { method: 'oauth', native: 'codex' } } as never)]));
    expect(result.sources).toEqual([]);
    expect(result.failed.size).toBe(0);
    expect(calls).toEqual([['maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]]]);
  });

  it('expands the peer account pool and retains its entries across a temporary read failure', async () => {
    const result = await readRemoteSubscriptions(remoteDeps(async (_id, channel) => {
      expect(channel).toBe('maker:subscription-accounts');
      return { ok: true, result: pool };
    }));
    expect(result.sources).toMatchObject([
      { id: 'remote:peer:openai', account: 'default@example.com', plan: 'Plus', consuming: false, windows: [{ usedPercent: 90 }] },
      { id: 'remote:peer:openai:account:extra', account: 'extra@example.com', plan: 'Pro', consuming: false, windows: [{ usedPercent: 35 }] },
    ]);
    const previous = retainRemoteSubscriptions(new Map(), result, NOW);
    const failed = await readRemoteSubscriptions(remoteDeps(async () => ({ ok: false, error: { code: 'TIMEOUT', message: 'offline' } })));
    expect(failed.sources).toEqual([]);
    expect(retainRemoteSubscriptions(previous.seen, failed, NOW + 1000).sources).toHaveLength(2);
    const removed = await readRemoteSubscriptions(remoteDeps(async () => ({ ok: true, result: { ...pool, accounts: [] } })));
    expect(retainRemoteSubscriptions(previous.seen, removed, NOW + 1000).sources).toEqual([]);
  });

  it.each(['openai', 'anthropic'])('uses a serializable default scope for an older %s peer', async (providerId) => {
    const result = await readRemoteSubscriptions(remoteDeps(async (_id, channel, args) => {
      if (channel === 'maker:subscription-accounts') return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'old peer' } };
      expect(JSON.parse(JSON.stringify(args))).toEqual(providerId === 'openai'
        ? ['codex', 'openai', 'default-subscription-account']
        : ['anthropic', false, 'default-subscription-account']);
      return { ok: true, result: providerId === 'openai'
        ? { primary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } }
        : { sevenDay: { utilization: 20, resetsAt: nowSec + 86_400 } } };
    }, [], providerId));
    expect(result.sources).toMatchObject([{ id: `remote:peer:${providerId}`, windows: [{ usedPercent: 20 }] }]);
  });

  it('rejects a peer pool for the wrong provider without borrowing default quota', async () => {
    const result = await readRemoteSubscriptions(remoteDeps(async (_id, channel) => {
      expect(channel).toBe('maker:subscription-accounts');
      return { ok: true, result: { ...pool, providerId: 'anthropic' } };
    }));
    expect(result.sources).toEqual([]);
    expect(result.failed.has('remote:peer:openai')).toBe(true);
  });

  it('keeps a Codex account that needs reconnecting as a subscription without numbers', async () => {
    let codexReads = 0;
    const collected = await collectMenubarInputs(
      deps({
        listProviders: async () => [
          provider({
            id: 'codex-b',
            auth: { method: 'oauth', native: 'codex' },
            openAiAccount: { identity: 'b@example.com', reconnectRequired: true },
          } as never),
        ],
        readCodex: async () => {
          codexReads += 1;
          return null;
        },
      }),
    );
    expect(collected.sources).toEqual([
      expect.objectContaining({ kind: 'subscription', id: 'codex-b', account: 'b@example.com', windows: [] }),
    ]);
    expect(codexReads).toBe(0);
  });

  it('puts the Cindy balance first and lists running tasks', async () => {
    const collected = await collectMenubarInputs(
      deps({
        readBalance: async () => ({ available: 5, fullAmount: 10, burnPerDay: 1, observedAtMs: NOW, currency: 'USD', quota: null }),
        activities: () => [{ sessionId: 's1', phase: 'running', startedAtMs: NOW - 60_000, lastActivityAtMs: NOW } as never],
        sessionRow: async () => ({ title: 'Fix the chart', model: 'gpt-6-astra', agentKind: 'codex' }),
      }),
    );
    expect(collected.sources[0]).toMatchObject({ kind: 'balance', id: 'cindy', available: 5 });
    expect(collected.tasks).toEqual([
      expect.objectContaining({ sessionId: 's1', title: 'Fix the chart', harness: 'codex', running: true, startedAtMs: NOW - 60_000 }),
    ]);
    expect(collected.usage.days).toHaveLength(90);
  });

  it('uses the catalog mark for a legacy Antigravity task without quota data', async () => {
    const providerId = 'acp-plugin:legacy:cli';
    const view = await panel(deps({
      listProviders: async () => [],
      listPluginEngines: () => [{
        key: 'legacy:cli', providerId, ghostId: 'legacy', harnessId: 'cli', name: 'Antigravity',
        availability: { state: 'available' }, models: [],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
      }],
      activities: () => [{ sessionId: 's1', phase: 'running', startedAtMs: NOW } as never],
      sessionRow: async () => ({ title: 'Legacy task', model: 'gemini', providerId, agentKind: 'acp' }),
    }));
    expect(view.sources).toEqual([]);
    expect(view.tasks).toMatchObject([{ sessionId: 's1', logoSvg: ANTIGRAVITY_LOGO }]);
  });

  it.each(['cindy-make', 'cindy-make-merge'])('hides %s usage tasks without changing accounting totals', async (source) => {
    const input = usage([task('hidden', source), task('ordinary', null)]);
    const collected = await collectMenubarInputs(deps({ readUsage: async () => input }));

    expect(collected.tasks.map((entry) => entry.sessionId)).toEqual(['ordinary']);
    expect(collected.tasks[0].tokensToday).toBe(99);
    expect(collected.usage.scopes.local.daily.at(-1)).toEqual({ money: [0, 1, 0], paid: 1, tokens: [0, 1000, 0] });
    expect(input.taskDaily).toHaveLength(2);
    expect(input.tasks).toHaveLength(2);
  });

  it.each(['cindy-make', 'cindy-make-merge'])('checks live %s sources for legacy usage and running-only tasks', async (source) => {
    const input = usage([task('legacy'), task('ordinary')]);
    const collected = await collectMenubarInputs(deps({
      readUsage: async () => input,
      activities: () => [{ sessionId: 'running-only', phase: 'running', startedAtMs: NOW - 1000 } as never],
      sessionRow: async (sessionId) => ({ title: sessionId, model: 'gpt-5.5', agentKind: 'codex', source: sessionId === 'ordinary' ? null : source }),
    }));

    expect(collected.tasks.map((entry) => entry.sessionId)).toEqual(['ordinary']);
  });

  it('marks the source a running task draws on, and the Cindy balance for managed providers', async () => {
    const collected = await collectMenubarInputs(
      deps({
        listProviders: async () => [
          provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' } } as never),
          provider({ id: 'anthropic' }),
          provider({ id: 'cindy-gateway', auth: { method: 'managed' }, access: { kind: 'managed' } } as never),
        ],
        readBalance: async () => ({ available: 5, fullAmount: 10, burnPerDay: 1, observedAtMs: NOW, currency: 'USD', quota: null }),
        activities: () => [
          { sessionId: 'on-codex', phase: 'running', startedAtMs: NOW - 1000 } as never,
          { sessionId: 'on-cindy', phase: 'running', startedAtMs: NOW - 1000 } as never,
        ],
        sessionRow: async (sessionId) => ({
          title: sessionId,
          model: 'gpt-5.5',
          agentKind: 'codex',
          providerId: sessionId === 'on-codex' ? 'openai' : 'cindy-gateway',
        }),
      }),
    );
    const consuming = collected.sources.filter((source) => source.consuming).map((source) => source.id);
    expect(consuming).toEqual(['cindy', 'openai']);
  });

  it('resolves the implicit default route of a running task to the source it draws on', async () => {
    const codexRoute = { agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'gpt-5.5', mode: 'chat' }] } };
    const collected = await collectMenubarInputs(
      deps({
        listProviders: async () => [
          provider({ id: 'openai', auth: { method: 'oauth', native: 'codex' }, ...codexRoute } as never),
          provider({ id: 'anthropic', agents: ['claude-code'], routing: { 'claude-code': {} }, models: {} } as never),
        ],
        activities: () => [{ sessionId: 'default-route', phase: 'running', startedAtMs: NOW - 1000 } as never],
        sessionRow: async () => ({ title: 'default route', model: 'gpt-5.5', agentKind: 'codex', providerId: null }),
      }),
    );
    expect(collected.sources.filter((source) => source.consuming).map((source) => source.id)).toEqual(['openai']);
  });

  it('leaves every source still when nothing is running', async () => {
    const collected = await collectMenubarInputs(
      deps({
        readUsage: async () => usage([task('done')]),
        sessionRow: async () => ({ title: 'done', model: 'gpt-5.5', agentKind: 'codex', providerId: 'openai' }),
      }),
    );
    expect(collected.sources.some((source) => source.consuming)).toBe(false);
  });

  it('applies the visible task limit after filtering live sources', async () => {
    const hiddenIds = Array.from({ length: 35 }, (_, index) => 'hidden-' + index);
    const ordinaryIds = Array.from({ length: 31 }, (_, index) => 'ordinary-' + index);
    const collected = await collectMenubarInputs(deps({
      activities: () => [...hiddenIds, ...ordinaryIds].map((sessionId) => ({ sessionId, phase: 'running', startedAtMs: NOW - 1000 } as never)),
      sessionRow: async (sessionId) => ({ title: sessionId, model: 'gpt-5.5', agentKind: 'codex', source: sessionId.startsWith('hidden-') ? 'cindy-make' : null }),
    }));

    expect(collected.tasks.map((entry) => entry.sessionId)).toEqual(ordinaryIds.slice(0, 30));
  });

  it('preserves pre-deduplication remote readings and full remote pool health in routing metadata without changing menubar tubes', async () => {
    const resetSec = Math.floor((NOW + 4 * 3_600_000) / 1000);
    const fullClaude = {
      updatedAt: NOW,
      fiveHour: { utilization: 98, resetsAt: resetSec },
      sevenDay: { utilization: 100, resetsAt: resetSec },
      scoped: [],
      rateLimitStatus: 'rejected',
      representativeClaim: 'five_hour',
      accountFingerprint: 'same-claude-fp',
    };
    const remotePool: SubscriptionPoolView = {
      providerId: 'anthropic',
      kind: 'anthropic',
      configured: true,
      strategy: 'expiring',
      accounts: [
        {
          id: 'default',
          paused: false,
          limit: 4,
          weight: 1,
          directory: '/remote/.claude',
          status: 'limited',
          running: 0,
          identity: 'same@example.test',
          accountKey: 'fp-same',
          coolingScopes: JSON.parse(JSON.stringify({
            'claude:fable': NOW + 3_600_000,
            '__proto__': NOW + 3_600_000,
            constructor: NOW + 3_600_000,
            bad: -1,
            'model:huge': 1e20,
            [`model:${'x'.repeat(260)}`]: NOW + 3_600_000,
            ...Object.fromEntries(Array.from({ length: 70 }, (_, idx) => [`model:m-${idx}`, NOW + 3_600_000])),
          })) as Record<string, number>,
          usage: { claude: fullClaude as never },
        },
        {
          id: 'paused-slot',
          paused: true,
          limit: 4,
          weight: 1,
          directory: '/remote/.claude-2',
          status: 'ready',
          running: 0,
          identity: 'paused@example.test',
        },
        {
          id: 'signed-out-slot',
          paused: false,
          limit: 4,
          weight: 1,
          directory: '/remote/.claude-3',
          status: 'signed-out',
          running: 0,
        },
      ],
    };
    const remoteRead = await readRemoteSubscriptions(
      remoteDeps(async () => ({ ok: true, result: remotePool }), [], 'anthropic'),
    );
    expect(remoteRead.pools).toHaveLength(1);
    const firstPoolAccount = remoteRead.pools![0]!.accounts[0]!;
    expect(remoteRead.pools![0]).toMatchObject({
      deviceId: 'peer',
      providerId: 'anthropic',
      accounts: [
        { id: 'default', paused: false, status: 'limited', windows: [
          expect.objectContaining({ kind: 'session', usedPercent: 100, resetsAtMs: resetSec * 1000 }),
          expect.objectContaining({ kind: 'week', usedPercent: 100 }),
        ] },
        { id: 'paused-slot', paused: true, status: 'ready', windows: [] },
        { id: 'signed-out-slot', paused: false, status: 'signed-out', windows: [] },
      ],
    });
    expect(firstPoolAccount.coolingScopes?.['claude:fable']).toBe(NOW + 3_600_000);
    expect(Object.keys(firstPoolAccount.coolingScopes ?? {})).toHaveLength(64);
    expect(Object.prototype.hasOwnProperty.call(firstPoolAccount.coolingScopes, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(firstPoolAccount.coolingScopes, 'constructor')).toBe(false);
    expect(firstPoolAccount.coolingScopes).not.toHaveProperty('bad');
    expect(firstPoolAccount.coolingScopes).not.toHaveProperty('model:huge');

    const customRemotePool: SubscriptionPoolView = {
      providerId: 'custom-sub-pool',
      kind: 'openai',
      configured: true,
      strategy: 'expiring',
      accounts: [{
        id: 'default',
        paused: false,
        limit: 4,
        weight: 1,
        directory: '/remote/.codex',
        status: 'ready',
        running: 0,
      }],
    };
    const customRemoteRead = await readRemoteSubscriptions({
      nowMs: NOW,
      listDevices: async () => ({
        devices: [{
          deviceId: 'peer',
          name: 'Peer',
          platform: 'darwin',
          online: true,
          lastSeenAt: new Date(NOW).toISOString(),
          busy: false,
          isSelf: false,
          remoteControlEnabled: true,
          controlEnabled: true,
          appVersion: '1.0.0',
        }],
      }),
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:provider:list') {
          return {
            ok: true,
            result: {
              providers: [{
                id: 'custom-sub-pool',
                name: 'Custom Sub Pool',
                source: 'user',
                connected: true,
                remoteInvocationEnabled: true,
                subscriptionPool: 'openai',
                agents: ['codex'],
                models: { codex: [{ id: 'gpt-6', name: 'GPT-6' }] },
              }],
            },
          };
        }
        if (channel === 'maker:subscription-accounts') return { ok: true, result: customRemotePool };
        return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
      },
    });
    expect(customRemoteRead.pools).toEqual([{
      deviceId: 'peer',
      providerId: 'custom-sub-pool',
      accounts: [{ id: 'default', paused: false, status: 'ready', windows: [] }],
    }]);

    const localProvider = provider({
      id: 'anthropic',
      name: 'Anthropic',
      subscriptionAccountPool: 'anthropic',
      auth: { method: 'oauth', native: 'claude' },
    });
    const localPool: SubscriptionPoolView = {
      ...remotePool,
      accounts: [remotePool.accounts[0]!],
    };
    const collected = await collectMenubarInputs(deps({
      listProviders: async () => [localProvider],
      readSubscriptionPool: async () => localPool,
      readRemoteSubscriptions: async () => remoteRead.sources,
      readRemoteRoutingPools: async () => remoteRead.pools ?? [],
    }));
    expect(collected.sources.filter(source => source.kind === 'subscription')).toHaveLength(1);
    expect(collected.routing?.subscriptions.some(source => source.device?.id === 'peer' && source.providerId === 'anthropic')).toBe(true);
    expect(collected.routing?.pools.find(pool => pool.deviceId === 'peer' && pool.providerId === 'anthropic')?.accounts).toHaveLength(3);
  });

  it('prices today tasks via normalized model keys and same-engine priced ACP rates without cross-pricing unpriced ACP', async () => {
    const today = '2026-04-17';
    const money = (amount: number, kind: 'actual-cost' | 'value-estimate' = 'value-estimate') =>
      ({ amount, currency: 'CNY', approximate: kind === 'value-estimate', kind }) as const;
    const collected = await collectMenubarInputs(deps({
      readUsage: async () => ({
        todayKey: today,
        totals: { today: money(0, 'actual-cost') },
        modelDaily: [
          {
            day: today, agentKind: 'claude-code', model: 'claude-opus-5-5',
            tokens: 1_000_000, money: money(100), apiMoney: money(0, 'actual-cost'), subscriptionEstimateMoney: money(100),
          },
          {
            day: today, agentKind: 'acp', model: 'gemini-4-hydrogen', providerId: 'acp-plugin:gem-a:cli',
            acpHasEstimate: true, acpMissingPrice: false,
            tokens: 500_000, money: money(25), apiMoney: money(0, 'actual-cost'), subscriptionEstimateMoney: money(25),
          },
          {
            day: today, agentKind: 'acp', model: 'gemini-4-hydrogen', providerId: 'acp-plugin:gem-b:cli',
            acpHasEstimate: false, acpMissingPrice: true,
            tokens: 500_000, money: money(0), apiMoney: money(0, 'actual-cost'), subscriptionEstimateMoney: money(0),
          },
          {
            day: today, agentKind: 'acp', model: 'claude-opus-5-5', providerId: 'acp-plugin:other:cli',
            acpHasEstimate: false, acpMissingPrice: true,
            tokens: 200_000, money: money(0), apiMoney: money(0, 'actual-cost'), subscriptionEstimateMoney: money(0),
          },
        ],
        taskDaily: [
          { day: today, taskKey: 'local:claude-prefixed', tokens: 500_000 },
          { day: today, taskKey: 'local:acp-priced', tokens: 200_000 },
          { day: today, taskKey: 'local:acp-other-engine', tokens: 200_000 },
          { day: today, taskKey: 'local:acp-unpriced', tokens: 200_000 },
          { day: today, taskKey: 'local:acp-missing-row', tokens: 200_000 },
        ],
        tasks: [
          { taskKey: 'local:claude-prefixed', deviceId: 'local', sessionId: 'claude-prefixed', title: 'Claude Prefixed', model: 'anthropic/claude-opus-5-5[1m]', providerId: null, contextTokens: 0, contextWindow: 0, lastActiveAt: NOW },
          { taskKey: 'local:acp-priced', deviceId: 'local', sessionId: 'acp-priced', title: 'ACP Priced', model: 'gemini-4-hydrogen', providerId: 'acp-plugin:gem-a:cli', contextTokens: 0, contextWindow: 0, lastActiveAt: NOW },
          { taskKey: 'local:acp-other-engine', deviceId: 'local', sessionId: 'acp-other-engine', title: 'ACP Other Engine', model: 'gemini-4-hydrogen', providerId: 'acp-plugin:gem-b:cli', contextTokens: 0, contextWindow: 0, lastActiveAt: NOW },
          { taskKey: 'local:acp-unpriced', deviceId: 'local', sessionId: 'acp-unpriced', title: 'ACP Unpriced', model: 'claude-opus-5-5', providerId: 'acp-plugin:other:cli', contextTokens: 0, contextWindow: 0, lastActiveAt: NOW },
          { taskKey: 'local:acp-missing-row', deviceId: 'local', sessionId: 'acp-missing-row', title: 'ACP Missing Row', model: 'claude-opus-5-5', providerId: 'acp-plugin:other:cli', contextTokens: 0, contextWindow: 0, lastActiveAt: NOW },
        ],
      }) as never,
      sessionRow: async (sessionId) => {
        if (sessionId === 'acp-missing-row') return null;
        if (sessionId === 'claude-prefixed') return { title: sessionId, model: 'anthropic/claude-opus-5-5[1m]', agentKind: 'claude-code', providerId: null };
        if (sessionId === 'acp-priced') return { title: sessionId, model: 'gemini-4-hydrogen', agentKind: 'acp', providerId: 'acp-plugin:gem-a:cli' };
        if (sessionId === 'acp-other-engine') return { title: sessionId, model: 'gemini-4-hydrogen', agentKind: 'acp', providerId: 'acp-plugin:gem-b:cli' };
        return { title: sessionId, model: 'claude-opus-5-5', agentKind: 'acp', providerId: 'acp-plugin:other:cli' };
      },
    }));

    const byId = new Map(collected.tasks.map((entry) => [entry.sessionId, entry]));
    expect(byId.get('claude-prefixed')?.valueToday).toBeCloseTo(50);
    expect(byId.get('acp-priced')?.valueToday).toBeCloseTo(10);
    expect(byId.get('acp-other-engine')?.valueToday).toBe(0);
    expect(byId.get('acp-unpriced')?.valueToday).toBe(0);
    expect(byId.get('acp-missing-row')).toMatchObject({ harness: 'acp', valueToday: 0 });
  });
});

describe('distinctRemoteSubscriptions', () => {
  const week = (usedPercent: number, resetsAtMs = NOW + 3 * 86_400_000) =>
    ({ kind: 'week' as const, usedPercent, resetsAtMs, windowMinutes: 10_080 });

  function sub(id: string, extra: Partial<MenubarSubscriptionInput> = {}): MenubarSubscriptionInput {
    return {
      kind: 'subscription', id, providerId: 'anthropic', family: 'claude', logoSvg: '', brand: 'Claude',
      account: null, plan: 'Max', windows: [week(40)], credits: null, creditsUnlimited: false, prepaidUsd: null,
      updatedAtMs: NOW, accountKeys: [], ...extra,
    };
  }
  const remote = (id: string, extra: Partial<MenubarSubscriptionInput> = {}) =>
    sub(`remote:${id}`, { device: { id, name: id }, ...extra });

  it('drops an account this computer already shows, matched by its fingerprint', () => {
    const local = sub('anthropic', { accountKeys: ['claude:fp:abc'], windows: [week(40)] });
    const same = remote('studio', { accountKeys: ['claude:fp:abc'], windows: [week(55)] });
    expect(distinctRemoteSubscriptions([local], [same])).toEqual([]);
  });

  it('keeps a different account even when its numbers happen to match', () => {
    const local = sub('anthropic', { accountKeys: ['claude:fp:abc'] });
    const other = remote('studio', { accountKeys: ['claude:fp:xyz'] });
    expect(distinctRemoteSubscriptions([local], [other])).toEqual([other]);
  });

  it('does not merge two people in one Codex workspace', () => {
    const local = sub('openai', { family: 'codex', accountKeys: ['codex:id:ws-1', 'codex:identity:a@x.com'] });
    const teammate = remote('studio', { family: 'codex', accountKeys: ['codex:id:ws-1', 'codex:identity:b@x.com'] });
    expect(distinctRemoteSubscriptions([local], [teammate])).toEqual([teammate]);
  });

  it('falls back to identical windows when neither side names the account', () => {
    const local = sub('anthropic', { windows: [week(40)] });
    const mirror = remote('studio', { windows: [week(41, NOW + 3 * 86_400_000 + 30_000)] });
    const other = remote('laptop', { windows: [week(70)] });
    expect(distinctRemoteSubscriptions([local], [mirror, other])).toEqual([other]);
  });

  it('lists an account shared by two other computers once, from the fresher reading', () => {
    const older = remote('studio', { accountKeys: ['claude:fp:abc'], updatedAtMs: NOW - 600_000 });
    const newer = remote('laptop', { accountKeys: ['claude:fp:abc'], updatedAtMs: NOW });
    expect(distinctRemoteSubscriptions([], [older, newer])).toEqual([newer]);
  });

  it('leaves out other-computer accounts it could not read', () => {
    expect(distinctRemoteSubscriptions([], [remote('studio', { windows: [] })])).toEqual([]);
  });

  it('keeps an unreachable computer’s accounts with their age until the retention runs out', () => {
    const seenAtMs = NOW - 3 * 3_600_000;
    const session = { kind: 'session' as const, usedPercent: 80, resetsAtMs: NOW - 60_000, windowMinutes: 300 };
    const studio = remote('studio', { windows: [week(40), session] });
    const laptop = remote('laptop');
    const gone = remote('sold');
    const previous = new Map<string, RemoteSeen>(
      [studio, laptop, gone].map((source) => [source.id, { source, seenAtMs }]),
    );
    const read = { sources: [], unreachable: new Set(['studio']), failed: new Set(['remote:laptop']), incomplete: true };

    const { sources, seen } = retainRemoteSubscriptions(previous, read, NOW);
    expect(sources.map((source) => [source.id, source.lastSeenAtMs])).toEqual([
      ['remote:studio', seenAtMs], ['remote:laptop', seenAtMs],
    ]);
    expect(sources[0]!.windows[1]).toMatchObject({ usedPercent: 0, resetsAtMs: null });
    expect(retainRemoteSubscriptions(seen, read, seenAtMs + REMOTE_RETAIN_MS).sources).toEqual([]);

    const fresh = remote('studio', { windows: [week(10)] });
    const back = retainRemoteSubscriptions(seen, { sources: [fresh], unreachable: new Set(), failed: new Set(), incomplete: false }, NOW);
    expect(back.sources).toEqual([fresh]);
  });
});

describe('topModels', () => {
  it('ranks token leaders first while still retaining money-only items', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ name: `paid-${i}`, harness: 'codex' as const, money: 100 - i, tokens: 10 }));
    rows.push({ name: 'free-heavy', harness: 'codex' as const, money: 0, tokens: 1_000_000 });
    const top = topModels(rows);
    expect(top[0].name).toBe('free-heavy');
    expect(top.slice(1, 8).map((row) => row.name)).toEqual(rows.slice(0, 7).map((row) => row.name));
    expect(top.map((row) => row.name)).toContain('paid-7');
  });
});

it('maps Kimi periods and removes expired or stale numbers from the menu bar', () => {
  const account = provider({ id: 'kimi-coding', name: 'Kimi Code' });
  const result = { status: 'ready', stale: false, snapshot: { kind: 'kimi-coding-quota', fetchedAt: NOW, windows: [
    { id: 'limit_5h', usedPercent: 20, resetsAt: NOW + 3600_000 },
    { id: 'limit_7d', usedPercent: 100, resetsAt: NOW - 1 },
    { id: 'limit_month_total', usedPercent: 30, resetsAt: null },
  ] } } as const;
  const source = kimiSource(account, result as never, NOW);
  expect(source).toMatchObject({ family: 'kimi', brand: 'Kimi Code', account: null, plan: null, credits: null });
  expect(source.windows).toMatchObject([{ kind: 'session', usedPercent: 20, windowMinutes: 300 }, { kind: 'period', usedPercent: 30, windowMinutes: 0 }]);
  expect(kimiSource(account, { ...result, stale: true } as never, NOW).windows).toEqual([]);
  expect(kimiSource(account, { status: 'unavailable', error: 'auth' }, NOW).windows).toEqual([]);
});

it('retains distinct local accounts and only the measured quota fields for the selected provider', () => {
  const source = kimiSource(provider({ id: 'test-plan' }), null, NOW);
  const credits = { ...source, id: 'account-a', localPoolAccountId: 'default', account: 'fixture@example.test', accountKeys: ['private-key'],
    credits: 0, prepaidUsd: 0, balances: [{ currency: 'CNY', amount: 8 }], updatedAtMs: NOW };
  const unlimited = { ...source, id: 'account-b', localPoolAccountId: 'fixture@example.test', creditsUnlimited: true };
  const expired = { ...source, id: 'account-c', windows: [{ kind: 'week' as const, usedPercent: 33,
    windowMinutes: 10080, resetsAtMs: NOW }] };
  const sources = [
    credits, unlimited, expired, source, { ...source, device: { id: 'peer', name: 'paired' } },
    { ...source, shared: { label: 'share', note: 'another owner' } }, { ...source, providerId: 'different' },
  ];
  const result = projectProviderAccountUsage(sources, source.providerId, NOW);
  expect(result.accounts).toMatchObject([
    { providerId: source.providerId, accountId: 'default', status: 'available', credits: 0, prepaidUsd: 0, balances: [{ currency: 'CNY', amount: 8 }] },
    { providerId: source.providerId, status: 'unlimited', creditsUnlimited: true, windows: [] },
    { providerId: source.providerId, status: 'stale', windows: [] },
    { providerId: source.providerId, status: 'unavailable', windows: [], credits: null, creditsUnlimited: null, prepaidUsd: null },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/fixture@example|private-key|logoSvg|another owner|accountKeys/);
  expect(projectProviderAccountUsage([credits], undefined, NOW, true).accounts[0].status).toBe('stale');
});

it('maps OpenCode Go rolling, weekly and monthly windows without showing stale numbers', () => {
  const account = provider({ id: 'opencode-go', name: 'OpenCode Go' });
  const result = { status: 'ready', stale: false, snapshot: { kind: 'opencode-go-quota', fetchedAt: NOW, windows: [
    { id: 'rolling', usedPercent: 12, limited: false, resetsAt: NOW + 3600_000 },
    { id: 'weekly', usedPercent: 34, limited: false, resetsAt: NOW + 86_400_000 },
    { id: 'monthly', usedPercent: 100, limited: true, resetsAt: NOW - 1 },
  ] } } as const;
  const source = opencodeGoSource(account, result as never, NOW);
  expect(source).toMatchObject({ family: 'opencode-go', brand: 'OpenCode Go', account: null, plan: null, credits: null });
  expect(source.windows).toMatchObject([
    { kind: 'session', label: 'rolling', usedPercent: 12, windowMinutes: 300 },
    { kind: 'week', label: 'weekly', usedPercent: 34, windowMinutes: 10_080 },
  ]);
  expect(opencodeGoSource(account, { ...result, stale: true } as never, NOW).windows).toEqual([]);
});

it('splits daily value and tokens by the five busiest models and sums the rest', () => {
  const money = (amount: number) => ({ amount, currency: 'USD', approximate: false, kind: 'actual-cost' }) as const;
  const days = dayKeysEndingAt('2026-10-11', 2);
  const row = (day: string, model: string, amount: number) =>
    ({ day, agentKind: 'codex', model, tokens: amount * 1000, money: money(amount), apiMoney: money(0), subscriptionEstimateMoney: money(amount) });
  const payload = { todayKey: '2026-10-11', modelDaily: [
    ...['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((model, i) => row('2026-10-11', model, 60 - i * 10)),
    row('2026-10-10', 'm6', 4),
  ] } as unknown as UsageHistoryPayload;
  const series = usageScope(payload, days, []).modelSeries!;
  expect(series.models.map((m) => m.name)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  expect(series.daily).toEqual([[0, 0, 0, 0, 0, 4], [60, 50, 40, 30, 20, 10]]);
  expect(series.tokens[1]).toEqual([60_000, 50_000, 40_000, 30_000, 20_000, 10_000]);
});

it('ranks a model across plugin providers once and sends only the period totals hidden by the widget', () => {
  const days = dayKeysEndingAt('2026-10-11', 31);
  const row = (model: string, tokens: number, providerId = 'first', day = days[30]) => ({
    day, model, tokens, providerId, agentKind: 'acp', money: { amount: 0 },
  });
  const payload = { modelDaily: [
    row('shared', 35), row('shared', 30, 'second'), row('shared', 10, 'second', days[1]),
    row('a', 70), row('b', 60), row('c', 50), row('d', 40), row('e', 22), row('f', 10),
    row('e', 5, 'second', days[1]), row('f', 100, 'first', days[0]),
  ] } as unknown as UsageHistoryPayload;
  const scope = usageScope(payload, days, []);
  const raw = (key: string) => rawMainString(key, 'en');
  const view = buildMenubarView({
    sources: [], tasks: [], updatedAtMs: NOW, usage: { days, scopes: { all: scope, local: scope } },
    nowMs: NOW, locale: 'en', moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
    t: createMenubarTranslate('en', raw),
  });
  const widget = buildUsageWidgetSnapshot(view, NOW, raw, scope.modelSeries)!.usage;
  expect(widget.models?.map(model => model.name)).toEqual(['shared', 'a', 'b', 'c', 'd']);
  expect(widget.daily.at(-1)?.modelTokens).toEqual([65, 70, 60, 50, 40, 22 + 10]);
  expect(widget.otherModelTokens).toEqual([{ name: 'e', tokens: 27 }, { name: 'f', tokens: 10 }]);
  expect(buildUsageWidgetSnapshot(view, NOW, raw, scope.modelSeries, 'desktop')!.usage.otherModelTokens).toBeUndefined();
});

it('labels usage with catalog display names and folds route variants together', () => {
  const money = (amount: number) => ({ amount, currency: 'USD', approximate: false, kind: 'actual-cost' }) as const;
  const days = dayKeysEndingAt('2026-10-11', 1);
  const row = (agentKind: string, model: string) =>
    ({ day: '2026-10-11', agentKind, model, tokens: 100, money: money(1), apiMoney: money(0), subscriptionEstimateMoney: money(1) });
  const names = modelDisplayNames([
    { models: { codex: [{ id: 'codex/gpt-6-astra', name: 'Codex GPT-6 Astra' }] } },
    { models: { 'claude-code': [{ id: 'claude-opus-5-5[1m]', name: 'Opus 5.5' }], codex: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }] } },
  ] as never);
  const payload = { todayKey: '2026-10-11', modelDaily: [
    row('claude-code', 'claude-opus-5-5'), row('pi', 'anthropic/claude-opus-5-5'), row('codex', 'gpt-6-astra'), row('codex', 'mystery-1'),
  ] } as unknown as UsageHistoryPayload;
  const series = usageScope(payload, days, [], names).modelSeries!;
  expect(series.models.map((m) => m.name)).toEqual(['Opus 5.5', 'GPT-6 Astra', 'mystery-1']);
  expect(series.tokens[0]).toEqual([200, 100, 100, 0]);
});

it('keeps OpenRouter Auto Router separate from Cindy auto in usage labels and series', () => {
  const money = (amount: number) => ({ amount, currency: 'USD', approximate: false, kind: 'actual-cost' }) as const;
  const days = dayKeysEndingAt('2026-10-11', 1);
  const row = (agentKind: string, model: string, tokens: number) =>
    ({ day: '2026-10-11', agentKind, model, tokens, money: money(1), apiMoney: money(0), subscriptionEstimateMoney: money(1) });
  const names = modelDisplayNames([
    { id: 'openrouter', models: { pi: [{ id: 'openrouter/auto', name: 'Auto Router' }, { id: 'auto', name: 'Auto' }] } },
    { id: 'xd', models: { pi: [{ id: 'auto', name: 'Auto' }] } },
  ] as never);
  const payload = { todayKey: '2026-10-11', modelDaily: [
    row('pi', 'openrouter/auto', 60), row('pi', 'auto', 40),
  ] } as unknown as UsageHistoryPayload;
  const series = usageScope(payload, days, [], names).modelSeries!;
  expect(series.models.map((m) => m.name)).toEqual(['Auto Router', 'auto']);
  expect(series.tokens[0]).toEqual([60, 40, 0]);
});

it('includes auxiliary tokens in widget totals without inventing a Claude harness', () => {
  const money = { amount: 0, currency: 'USD', approximate: false, kind: 'actual-cost' } as const;
  const payload = { modelDaily: [{ day: '2026-11-17', agentKind: 'auxiliary', model: 'helper',
    tokens: 1100, money, apiMoney: money, subscriptionEstimateMoney: money }] } as UsageHistoryPayload;
  const scope = usageScope(payload, ['2026-11-17'], []);
  expect(scope.daily[0].tokens).toEqual([0, 0, 0, 1100]);
  expect(scope.daily[0].tokens.reduce((a, b) => a + b, 0)).toBe(1100);
  expect(scope.models['30']).toEqual([]);
  expect(scope.modelSeries?.models).toEqual([{ name: 'helper', harness: 'auxiliary' }]);
  expect(scope.modelSeries?.tokens).toEqual([[1100, 0]]);
});

describe('plugin engine quota collection', () => {
  const engine = (overrides: Record<string, unknown> = {}) => ({
    key: 'dsh:dsh',
    providerId: 'acp-plugin:dsh:dsh',
    ghostId: 'dsh',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' as const },
    reportsUsage: true as const,
    models: [],
    permissionModes: [],
    defaultPermissionMode: 'ask' as const,
    ...overrides,
  });

  it.each([NOW - 1, NOW + 86_400_000])('excludes resolved empty scopes before removing expired plugin windows (reset=%s)', (resetsAt) => {
    const windows = [
      { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt, windowMinutes: 300, models: ['gemini-4-neon'] },
      { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: NOW + 86_400_000, windowMinutes: 10080, models: [] },
      { label: 'Account · weekly', remainingPercent: 40, resetsAt: NOW + 86_400_000, windowMinutes: 10080 },
    ];
    const source = pluginEngineSource(engine(), { updatedAt: NOW, windows }, NOW);
    expect(source.windows.map(window => window.label)).toEqual(resetsAt > NOW
      ? ['Gemini models · 5h', 'Account · weekly']
      : ['Account · weekly']);
    expect(source.windows.at(-1)).toMatchObject({ usedPercent: 60 });
  });

  it('collects local reporting plugin engines (windows and balance-only), drops expired windows, and marks running ACP tasks', async () => {
    const dsh = engine();
    const gemini = engine({ key: 'gem:cli', providerId: 'acp-plugin:gem:cli', ghostId: 'gem', harnessId: 'cli', name: 'Gemini CLI' });
    const silent = engine({ key: 'off:cli', providerId: 'acp-plugin:off:cli', reportsUsage: undefined });
    const suspended = engine({ key: 'sus:cli', providerId: 'acp-plugin:sus:cli', suspended: true as const, availability: { state: 'unavailable' as const } });

    const collected = await collectMenubarInputs({
      nowMs: NOW,
      listProviders: async () => [],
      listPluginEngines: () => [dsh, gemini, silent, suspended],
      readPluginEngineUsage: async (key) => {
        if (key === 'dsh:dsh') {
          return {
            updatedAt: NOW - 10_000,
            windows: [
              { label: 'Weekly', remainingPercent: 72, resetsAt: NOW + 86_400_000 },
              { label: 'Expired', remainingPercent: 0, resetsAt: NOW - 1 },
            ],
            balances: [{ currency: 'CNY', amount: '18.50' }],
          };
        }
        if (key === 'gem:cli') {
          return { updatedAt: NOW - 5_000, balances: [{ currency: 'USD', amount: '9.25' }] };
        }
        return null;
      },
      readCodex: async () => null,
      readClaude: async () => null,
      readXai: async () => null,
      readBalance: async () => null,
      readUsage: async () => null,
      activities: () => [{ sessionId: 'acp-run', phase: 'running' } as never],
      sessionRow: async () => ({ title: 'ACP task', model: 'deepseek-v4', agentKind: 'acp', providerId: dsh.providerId }),
      selfDeviceName: 'Mac',
    });

    const dshSource = collected.sources.find((s) => s.id === dsh.providerId);
    const gemSource = collected.sources.find((s) => s.id === gemini.providerId);
    expect(dshSource).toMatchObject({
      kind: 'subscription',
      family: 'plugin',
      brand: 'DeepSeek Harness',
      consuming: true,
      windows: [{ kind: 'week', label: 'Weekly', usedPercent: 28, resetsAtMs: NOW + 86_400_000 }],
      balances: [{ currency: 'CNY', amount: 18.5 }],
    });
    expect(gemSource).toMatchObject({
      kind: 'subscription',
      family: 'plugin',
      brand: 'Gemini CLI',
      windows: [],
      balances: [{ currency: 'USD', amount: 9.25 }],
    });
    expect(collected.sources.map((s) => s.id)).toEqual([dsh.providerId, gemini.providerId]);
  });

  describe('multi-group plugin account reads the group in use', () => {
    const DAY_MS = 86_400_000;
    const multi = engine({
      key: 'multi:pool', providerId: 'acp-plugin:multi:pool', ghostId: 'multi', harnessId: 'pool', name: 'MultiPool',
      models: [
        { id: 'nova-4-pro', displayName: 'Nova 4 Pro' },
        { id: 'orion-5-5', displayName: 'Orion 5.5' },
      ],
    });
    const windows = [
      { label: 'Nova Models · 5h', remainingPercent: 96, resetsAt: NOW + 4 * 3_600_000, windowMinutes: 300 },
      { label: 'Nova Models · weekly', remainingPercent: 91, resetsAt: NOW + 5 * DAY_MS, windowMinutes: 10_080 },
      { label: 'Orion Models · 5h', remainingPercent: 66, resetsAt: NOW + 2 * 3_600_000, windowMinutes: 300 },
      { label: 'Orion Models · weekly', remainingPercent: 21, resetsAt: NOW + 6 * DAY_MS + 3 * 3_600_000, windowMinutes: 10_080 },
    ];
    const money = { amount: 0, currency: 'USD', approximate: false, kind: 'value-estimate' } as const;
    const acpRow = (day: string, model: string, tokens: number) =>
      ({ day, agentKind: 'acp' as const, model, tokens, money, apiMoney: money, subscriptionEstimateMoney: money });
    const history = (modelDaily: ReturnType<typeof acpRow>[]) =>
      ({ todayKey: '2026-10-11', generatedAt: NOW, estimatesPending: false, days: [], models: [], modelDaily }) as unknown as UsageHistoryPayload;

    const pooledMulti = {
      ...multi, accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] },
    };
    const detached = {
      ...pooledMulti, key: multi.key + '~second', providerId: multi.providerId + '~second', accountProviderOf: multi.key,
    };
    const account = (id: string, running = 0): SubscriptionPoolView['accounts'][number] => ({
      id, running, paused: false, status: 'ready', limit: 1, weight: 1, directory: '',
      usage: { plugin: { updatedAt: NOW, windows } },
    });

    async function view(options: {
      usage?: UsageHistoryPayload;
      allUsage?: UsageHistoryPayload;
      runningModel?: string;
      accountModels?: Record<string, string[]>;
      pools?: Record<string, SubscriptionPoolView['accounts']>;
    }) {
      const raw = (key: string) => rawMainString(key, 'en');
      const collected = await collectMenubarInputs({
        nowMs: NOW,
        listProviders: async () => [],
        listPluginEngines: () => !options.pools ? [multi]
          : options.pools[detached.providerId] ? [pooledMulti, detached] : [pooledMulti],
        readPluginEnginePool: async (providerId) => ({
          providerId, configured: true, strategy: 'rotate', accounts: options.pools?.[providerId] ?? [],
        }),
        readLocalPluginAccountQuotaModels: (_key, accountId) => options.accountModels?.[accountId] ?? [],
        readPluginEngineUsage: async () => ({ updatedAt: NOW, windows }),
        readCodex: async () => null,
        readClaude: async () => null,
        readXai: async () => null,
        readBalance: async () => null,
        readUsage: async (scope) => scope === 'all' && options.allUsage ? options.allUsage : options.usage ?? null,
        activities: () => options.runningModel ? [{ sessionId: 'multi-run', phase: 'running' } as never] : [],
        sessionRow: async (sessionId) => sessionId === 'multi-run' && options.runningModel
          ? { title: 'MultiPool task', model: options.runningModel, agentKind: 'acp', providerId: multi.providerId }
          : null,
        selfDeviceName: 'Mac',
      });
      const built = buildMenubarView({
        ...collected,
        nowMs: NOW, locale: 'en', moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
        harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
        t: createMenubarTranslate('en', raw),
      });
      return { built, widget: buildUsageWidgetSnapshot(built, NOW, () => null)! };
    }

    it.each([
      ['an executor receipt from the local Nova account', {
        usage: history([acpRow('2026-10-11', 'orion-5-5', 9_000)]),
        accountModels: { default: ['nova-4-pro'] },
        pools: { [multi.providerId]: [account('default')] },
      }, '91', NOW + 5 * DAY_MS],
      ['a legacy engine without an account pool keeps its tightest weekly limit', {
        runningModel: 'nova-4-pro',
      }, '21', NOW + 6 * DAY_MS + 3 * 3_600_000],
      ['a running pooled Orion task despite Nova appearing in usage charts', {
        usage: history([acpRow('2026-10-11', 'nova-4-pro', 500)]),
        accountModels: { default: ['orion-5-5'] },
        pools: { [multi.providerId]: [account('default', 1)] },
      }, '21', NOW + 6 * DAY_MS + 3 * 3_600_000],
      ['a matched model cannot hide the limits of an unmatched model', {
        accountModels: { default: ['nova-4-pro', 'unmapped-model'] },
        pools: { [multi.providerId]: [account('default', 2)] },
      }, '21', NOW + 6 * DAY_MS + 3 * 3_600_000],
      ['a finished remote task in the controller ledger is not account evidence', {
        usage: history([acpRow('2026-10-11', 'nova-4-pro', 9_000)]),
        pools: { [multi.providerId]: [account('default')] },
      }, '21', NOW + 6 * DAY_MS + 3 * 3_600_000],
      ['peer usage is not account evidence', {
        allUsage: history([acpRow('2026-10-11', 'nova-4-pro', 9_000)]),
        pools: { [multi.providerId]: [account('default')] },
      }, '21', NOW + 6 * DAY_MS + 3 * 3_600_000],
    ])('%s', async (_name, options, value, resetsAtMs) => {
      const { built, widget } = await view(options);
      expect(built.sources[0]).toMatchObject({ id: multi.providerId, value, valueUnit: '%', resetsAtMs });
      expect(widget.sources[0]).toMatchObject({ id: multi.providerId, value, unit: '%' });
      expect(built.details[multi.providerId].groups?.map(({ label, legend }) =>
        [label, legend.map(item => item.label)],
      )).toEqual([
        ['Nova', ['Weekly 91%', '5-hour 96%']],
        ['Orion', ['Weekly 21%', '5-hour 66%']],
      ]);
    });

    it('keeps the tightest weekly limit on both providers when historical usage has no owner', async () => {
      const { widget } = await view({
        usage: history([acpRow('2026-10-11', 'nova-4-pro', 500)]),
        pools: { [multi.providerId]: [account('default')], [detached.providerId]: [account('second')] },
      });
      expect(Object.fromEntries(widget.sources.map(({ id, value }) => [id, value]))).toEqual({
        [multi.providerId]: '21',
        [multi.providerId + ':account:second']: '21',
      });
    });

    it('follows the current model only on the running account when a provider has two slots', async () => {
      const { widget } = await view({
        accountModels: { second: ['nova-4-pro'] },
        pools: { [multi.providerId]: [account('default'), account('second', 1)] },
      });
      expect(Object.fromEntries(widget.sources.map(({ id, value }) => [id, value]))).toEqual({
        [multi.providerId]: '21',
        [multi.providerId + ':account:second']: '91',
      });
    });
  });

  it.each([
    ['legacy non-pooled without focusModels', false, undefined],
    ['pooled idle without focusModels', true, []],
    ['pooled running a Claude model', true, ['claude-sonnet-5-5']],
  ])('Antigravity defaults tube, widget and detail defaultGroupId to Gemini (%s)', async (_label, pooled, accountModels) => {
    const DAY_MS = 86_400_000;
    const agy = engine({
      key: 'agy:agy', providerId: 'acp-plugin:agy:agy', ghostId: 'agy', harnessId: 'agy', name: 'Antigravity',
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
      ],
      ...(pooled ? { accounts: { methods: [{ id: 'oauth', label: 'Login', kind: 'browser' as const }] } } : {}),
    });
    const windows = [
      { label: 'Gemini Models · 5h', remainingPercent: 98, resetsAt: NOW + 4 * 3_600_000, windowMinutes: 300 },
      { label: 'Gemini Models · weekly', remainingPercent: 95, resetsAt: NOW + 5 * DAY_MS, windowMinutes: 10_080 },
      { label: 'Claude and GPT models · 5h', remainingPercent: 100, windowMinutes: 300 },
      { label: 'Claude and GPT models · weekly', remainingPercent: 20, resetsAt: NOW + DAY_MS + 10 * 3_600_000, windowMinutes: 10_080 },
    ];
    const raw = (key: string) => rawMainString(key, 'en');
    const collected = await collectMenubarInputs({
      nowMs: NOW,
      listProviders: async () => [],
      listPluginEngines: () => [agy],
      readPluginEnginePool: async (providerId) => ({
        providerId, configured: true, strategy: 'rotate',
        accounts: [{
          id: 'default', running: accountModels?.length ? 1 : 0, paused: false, status: 'ready', limit: 1, weight: 1,
          directory: '', plan: 'Google AI Ultra', usage: { plugin: { updatedAt: NOW, windows } },
        }],
      }),
      readLocalPluginAccountQuotaModels: () => accountModels ?? [],
      readPluginEngineUsage: async () => ({ updatedAt: NOW, windows }),
      readCodex: async () => null,
      readClaude: async () => null,
      readXai: async () => null,
      readBalance: async () => null,
      readUsage: async () => null,
      activities: () => [],
      sessionRow: async () => null,
      selfDeviceName: 'Mac',
    });
    const built = buildMenubarView({
      ...collected,
      nowMs: NOW, locale: 'en', moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    const widget = buildUsageWidgetSnapshot(built, NOW, () => null)!;
    expect(built.sources[0]).toMatchObject({ id: agy.providerId, value: '95', valueUnit: '%', resetsAtMs: NOW + 5 * DAY_MS });
    expect(widget.sources[0]).toMatchObject({ id: agy.providerId, value: '95', unit: '%', resetsAtMs: NOW + 5 * DAY_MS });
    expect(built.details[agy.providerId]?.defaultGroupId).toBe('gemini models');
    expect(built.details[agy.providerId]?.groups?.map(({ label, value }) => [label, value])).toEqual([
      ['Gemini', '95%'],
      ['Claude & GPT', '20%'],
    ]);
  });

  it.each([
    ['agy', 'acp-plugin:agy:agy', 'My renamed engine', logoForKind('google', 'Google Gemini')],
    [undefined, 'acp-plugin:_root__agy-plugin:agy', 'My renamed engine', logoForKind('google', 'Google Gemini')],
    [undefined, 'acp-plugin:_ns__local__agy-acp:agy~second', 'My renamed engine', logoForKind('google', 'Google Gemini')],
    [undefined, 'acp-plugin:legacy:cli', 'Antigravity', logoForKind('google', 'Google Gemini')],
    ['other', 'acp-plugin:other:cli', 'Another engine', monogramLogo('Another engine')],
  ])('uses the correct quota card logo for %s / %s', (ghostId, providerId, name, logoSvg) => {
    expect(pluginEngineSource({ key: providerId, providerId, ghostId, name }, null, NOW).logoSvg).toBe(logoSvg);
  });

  it('uses the Google Gemini mark for shared Antigravity plugin subscriptions via providerLogo', () => {
    expect(providerLogo('acp-plugin:_root__cindy-antigravity-acp:antigravity', 'Google Gemini')).toBe(
      logoForKind('google', 'Google Gemini'),
    );
    expect(providerLogo('acp-plugin:legacy:cli', 'Antigravity')).toBe(
      logoForKind('google', 'Google Gemini'),
    );
    expect(providerLogo('byok-custom', 'Custom', undefined, 'mark-claude')).toBe(
      logoForKind('anthropic', 'Anthropic'),
    );
    expect(providerLogo('byok-custom', 'Custom', undefined, 'mark-cindy')).toBe(MENUBAR_CINDY_LOGO);
    expect(logoForKind('openai-spectrum', 'OpenAI')).toBe(logoForKind('openai', 'OpenAI'));
  });

  it('shows a shortened plugin report but keeps its windows out of the routing accounts', () => {
    const engine = { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' } as Parameters<typeof pluginEnginePoolRoutingAccounts>[0];
    const plugin = {
      updatedAt: NOW, windows: [{ label: 'Weekly', remainingPercent: 0, resetsAt: NOW + 3_600_000 }],
      balances: [{ currency: 'USD', amount: '2' }], windowsTruncated: true as const,
    };
    const pool = { providerId: engine.providerId, accounts: [{ id: 'a', paused: false, status: 'ready', usage: { plugin } }] } as unknown as Parameters<typeof pluginEnginePoolRoutingAccounts>[1];
    const source = pluginEngineSource(engine, plugin, NOW);
    expect(source).toMatchObject({ windowsTruncated: true, windows: [{ usedPercent: 100 }] });
    expect(projectProviderAccountUsage([source], engine.providerId, NOW).accounts).toMatchObject([
      { status: 'available', windows: [], balances: [{ currency: 'USD', amount: 2 }] },
    ]);
    const onlyWindows = pluginEngineSource(engine, { updatedAt: NOW, windows: plugin.windows, windowsTruncated: true }, NOW);
    expect(projectProviderAccountUsage([onlyWindows], engine.providerId, NOW)).toMatchObject({
      status: 'unavailable', accounts: [{ status: 'unavailable', windows: [] }],
    });
    expect(pluginEnginePoolRoutingAccounts(engine, pool, NOW)).toMatchObject([{ windows: [], balances: [{ currency: 'USD', amount: 2 }] }]);
  });

  it('#14509: classifies plugin windows by duration and label, preserving windowMinutes', () => {
    const source = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3_600_000, windowMinutes: 300 },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 7 * 24 * 3_600_000, windowMinutes: 10080 },
        { label: 'weekly', remainingPercent: 90, resetsAt: NOW + 7 * 24 * 3_600_000 },
      ] },
      NOW,
    );
    expect(source.windows.map((w) => [w.kind, w.windowMinutes])).toEqual([
      ['session', 300], ['week', 10080], ['week', 0],
    ]);
  });

  it('#14509: windows without duration or period label stay custom for the tightest-window fallback', () => {
    const source = pluginEngineSource(
      { key: 'dsh:dsh', providerId: 'acp-plugin:dsh:dsh', name: 'DeepSeek Harness' },
      { updatedAt: NOW, windows: [
        { label: 'Pro quota', remainingPercent: 75, resetsAt: NOW + 2 * 24 * 3_600_000 },
        { label: 'Daily lane', remainingPercent: 40, resetsAt: NOW + 24 * 3_600_000, windowMinutes: 1440 },
      ] },
      NOW,
    );
    expect(source.windows.map((w) => w.kind)).toEqual(['custom', 'custom']);
  });

  it('#14509: monthly windows are not weekly and keep the tightest-window fallback', () => {
    const source = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Monthly', remainingPercent: 90, resetsAt: NOW + 30 * 24 * 3_600_000, windowMinutes: 43200 },
        { label: 'Daily', remainingPercent: 5, resetsAt: NOW + 24 * 3_600_000, windowMinutes: 1440 },
      ] },
      NOW,
    );
    expect(source.windows.map((w) => w.kind)).toEqual(['custom', 'custom']);
  });

  it('#14509: classified plugin windows keep the original label for display', () => {
    const source = pluginEngineSource(
      { key: 'agy:agy', providerId: 'acp-plugin:agy:agy', name: 'Antigravity' },
      { updatedAt: NOW, windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 40, resetsAt: NOW + 3_600_000 },
        { label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: NOW + 7 * 24 * 3_600_000 },
      ] },
      NOW,
    );
    expect(source.windows.map((w) => [w.kind, w.displayLabel])).toEqual([
      ['session', 'Gemini Models · 5h'], ['week', 'Gemini Models · weekly'],
    ]);
  });

  it('keeps distinct plugin engines separate even with identical window percentages and collects remote offered engines', async () => {
    const localA = pluginEngineSource(
      { key: 'a:eng', providerId: 'acp-plugin:a:eng', name: 'Alpha' },
      { updatedAt: NOW, windows: [{ label: 'Quota', remainingPercent: 100, resetsAt: NOW + 3600_000 }] },
      NOW,
    );
    const remoteB = {
      ...pluginEngineSource(
        { key: 'b:eng', providerId: 'acp-plugin:b:eng', name: 'Beta' },
        { updatedAt: NOW, windows: [{ label: 'Quota', remainingPercent: 100, resetsAt: NOW + 3600_000 }] },
        NOW,
        'desk-2',
      ),
      id: 'remote:desk-2:acp-plugin:b:eng',
      device: { id: 'desk-2', name: 'Office Mac' },
    };
    const remoteBal = {
      ...pluginEngineSource(
        { key: 'c:eng', providerId: 'acp-plugin:c:eng', name: 'Gamma' },
        { updatedAt: NOW, balances: [{ currency: 'USD', amount: '12.00' }] },
        NOW,
        'desk-2',
      ),
      id: 'remote:desk-2:acp-plugin:c:eng',
      device: { id: 'desk-2', name: 'Office Mac' },
    };
    expect(distinctRemoteSubscriptions([localA], [remoteB, remoteBal]).map((s) => s.id)).toEqual([
      'remote:desk-2:acp-plugin:b:eng',
      'remote:desk-2:acp-plugin:c:eng',
    ]);

    const read = await readRemoteSubscriptions({
      nowMs: NOW,
      listDevices: async () => ({
        devices: [{
          deviceId: 'desk-2', name: 'Office Mac', platform: 'darwin', isSelf: false,
          online: true, remoteControlEnabled: true, controlEnabled: true, appVersion: '9.0.0',
        } as never],
      }),
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'maker:provider:list') return { ok: true, result: { providers: [] } };
        if (channel === 'maker:list-plugin-engines') {
          return {
            ok: true,
            result: [
              engine({ remoteUse: { supported: true, enabled: true } }),
              engine({ key: 'closed:eng', providerId: 'acp-plugin:closed:eng', remoteUse: { supported: true, enabled: false } }),
            ],
          };
        }
        if (channel === 'maker:get-plugin-engine-usage' && args[0] === 'dsh:dsh') {
          return { ok: true, result: { updatedAt: NOW, windows: [{ label: 'Pro', remainingPercent: 60, resetsAt: NOW + 7200_000 }] } };
        }
        return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
      },
    } as RemoteSubscriptionDeps);

    expect(read.sources).toHaveLength(1);
    expect(read.sources[0]).toMatchObject({
      id: 'remote:desk-2:acp-plugin:dsh:dsh',
      family: 'plugin',
      brand: 'DeepSeek Harness',
      device: { id: 'desk-2', name: 'Office Mac' },
      windows: [{ kind: 'custom', label: 'Pro', usedPercent: 40 }],
    });

    const previousSeen = new Map([[read.sources[0]!.id, { source: read.sources[0]!, seenAtMs: NOW }]]);
    const transientFail = await readRemoteSubscriptions({
      nowMs: NOW + 60_000,
      listDevices: async () => ({
        devices: [{
          deviceId: 'desk-2', name: 'Office Mac', platform: 'darwin', isSelf: false,
          online: true, remoteControlEnabled: true, controlEnabled: true, appVersion: '9.0.0',
        } as never],
      }),
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:provider:list') return { ok: true, result: { providers: [] } };
        if (channel === 'maker:list-plugin-engines') {
          return { ok: false, error: { code: 'TIMEOUT', message: 'request timed out' } };
        }
        return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
      },
    } as RemoteSubscriptionDeps);

    expect(transientFail.incomplete).toBe(true);
    expect(transientFail.failed.has('remote:desk-2:plugin-engines')).toBe(true);
    const retained = retainRemoteSubscriptions(previousSeen, transientFail, NOW + 60_000);
    expect(retained.sources).toHaveLength(1);
    expect(retained.sources[0]).toMatchObject({
      id: 'remote:desk-2:acp-plugin:dsh:dsh',
      lastSeenAtMs: NOW,
    });

    const unsupported = await readRemoteSubscriptions({
      nowMs: NOW + 120_000,
      listDevices: async () => ({
        devices: [{
          deviceId: 'desk-2', name: 'Office Mac', platform: 'darwin', isSelf: false,
          online: true, remoteControlEnabled: true, controlEnabled: true, appVersion: '9.0.0',
        } as never],
      }),
      invoke: async (_deviceId, channel) => {
        if (channel === 'maker:provider:list') return { ok: true, result: { providers: [] } };
        return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
      },
    } as RemoteSubscriptionDeps);
    expect(unsupported.incomplete).toBe(false);
    expect(retainRemoteSubscriptions(previousSeen, unsupported, NOW + 120_000).sources).toEqual([]);
  });

  it('propagates renamed subscription providers and custom account labels without collapsing multi-account pools', async () => {
    const single = await collectMenubarInputs({
      nowMs: NOW,
      selfDeviceName: 'Mac',
      listProviders: async () => [provider({
        id: 'openai',
        name: '主力 Codex',
        customName: true,
        subscriptionAccountPool: 'openai',
      })],
      readSubscriptionPool: async () => ({
        providerId: 'openai',
        kind: 'openai',
        configured: true,
        strategy: 'expiring',
        accounts: [{
          id: 'default',
          paused: false,
          limit: 4,
          weight: 1,
          directory: '/home/.codex',
          status: 'ready',
          running: 0,
          identity: 'alice@example.test',
          planType: 'pro',
          usage: {
            codex: {
              planType: 'pro',
              credits: null,
              buckets: {
                codex: {
                  limitId: 'codex',
                  limitName: null,
                  updatedAt: NOW,
                  primary: null,
                  secondary: { usedPercent: 22, windowMinutes: 10_080, resetsAt: nowSec + 86_400 },
                },
              },
            },
          },
        }],
      }),
      readCodex: async () => null,
      readClaude: async () => null,
      readXai: async () => null,
      readBalance: async () => null,
      readUsage: async () => null,
      activities: () => [],
      sessionRow: async () => null,
    });
    expect(single.sources).toMatchObject([{
      id: 'openai',
      account: 'alice@example.test',
      label: '主力 Codex',
      providerName: '主力 Codex',
    }]);

    const multi = await collectMenubarInputs({
      nowMs: NOW,
      selfDeviceName: 'Mac',
      listProviders: async () => [provider({
        id: 'openai',
        name: '团队号池',
        customName: true,
        subscriptionAccountPool: 'openai',
      })],
      readSubscriptionPool: async () => ({
        providerId: 'openai',
        kind: 'openai',
        configured: true,
        strategy: 'expiring',
        accounts: [
          {
            id: 'default',
            paused: false,
            limit: 4,
            weight: 1,
            directory: '/home/.codex',
            status: 'ready',
            running: 0,
            label: '主号',
            identity: 'alice@example.test',
            planType: 'pro',
            usage: { codex: { planType: 'pro', credits: null, buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null, secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } } } } },
          },
          {
            id: 'second',
            paused: false,
            limit: 4,
            weight: 1,
            directory: '/home/.codex-2',
            status: 'ready',
            running: 0,
            identity: 'bob@example.test',
            planType: 'pro',
            usage: { codex: { planType: 'pro', credits: null, buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null, secondary: { usedPercent: 50, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } } } } },
          },
        ],
      }),
      readCodex: async () => null,
      readClaude: async () => null,
      readXai: async () => null,
      readBalance: async () => null,
      readUsage: async () => null,
      activities: () => [],
      sessionRow: async () => null,
    });
    const raw = (key: string) => rawMainString(key, 'en');
    const view = buildMenubarView({
      ...multi,
      nowMs: NOW,
      locale: 'en',
      moneySymbol: '$',
      settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), raw, 'en'),
      t: createMenubarTranslate('en', raw),
    });
    expect(view.sources.map(source => source.name)).toEqual(['主号', 'bob']);
    expect(view.details['openai'].title).toBe('主号');
    expect(view.details['openai'].actionLabel).toBe('Start a session with 团队号池');
    expect(view.details['openai:account:second'].title).toBe('团队号池');
    expect(view.details['openai:account:second'].actionLabel).toBe('Start a session with 团队号池');

    const generatedLegacy = codexSource(provider({
      id: 'openai-legacy',
      source: 'user',
      name: 'OpenAI · alice@example.test',
      openAiAccount: { source: 'oauth', identity: 'alice@example.test' },
    }), null, NOW);
    expect(generatedLegacy.label).toBeUndefined();

    const explicitlyRenamedToBrand = codexSource(provider({
      id: 'openai-legacy',
      source: 'user',
      name: 'OpenAI',
      customName: true,
      openAiAccount: { source: 'oauth', identity: 'alice@example.test' },
    }), null, NOW);
    expect(explicitlyRenamedToBrand.label).toBe('OpenAI');

    const rawZh = (key: string) => rawMainString(key, 'zh-CN');
    const renderZhView = async (
      providerItem: ProviderView,
      pool: Awaited<ReturnType<NonNullable<MenubarCollectDeps['readSubscriptionPool']>>>,
    ) => {
      const collected = await collectMenubarInputs({
        nowMs: NOW,
        selfDeviceName: 'Mac',
        listProviders: async () => [providerItem],
        readSubscriptionPool: async () => pool,
        readCodex: async () => null,
        readClaude: async () => null,
        readXai: async () => null,
        readBalance: async () => null,
        readUsage: async () => null,
        activities: () => [],
        sessionRow: async () => null,
      });
      return buildMenubarView({
        ...collected,
        nowMs: NOW,
        locale: 'zh-CN',
        moneySymbol: '¥',
        settings: DEFAULT_MENUBAR_SETTINGS,
        harnessLogos: MENUBAR_HARNESS_LOGOS,
        uiStrings: buildMenubarUiStrings(mainStringKeysUnder('menubar.ui'), rawZh, 'zh-CN'),
        t: createMenubarTranslate('zh-CN', rawZh),
      });
    };

    const legacyWorkProvider = provider({
      id: 'openai-work',
      source: 'user',
      name: 'OpenAI · 工作',
      subscriptionAccountPool: 'openai',
    });
    const makeSinglePool = (label?: string) => ({
      providerId: 'openai-work',
      kind: 'openai' as const,
      configured: true,
      strategy: 'expiring' as const,
      accounts: [{
        id: 'default',
        paused: false,
        limit: 4,
        weight: 1,
        directory: '/home/.codex-work',
        status: 'ready' as const,
        running: 0,
        ...(label ? { label } : {}),
        identity: 'alice@example.test',
        planType: 'pro',
        usage: { codex: { planType: 'pro', credits: null, buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null, secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } } } } },
      }],
    });

    const singleProviderNamed = await renderZhView(legacyWorkProvider, makeSinglePool());
    expect(singleProviderNamed.sources.map(source => source.name)).toEqual(['OpenAI · 工作']);
    expect(singleProviderNamed.headlinePrimary).toContain('OpenAI · 工作');
    expect(singleProviderNamed.manage.map(row => row.title)).toEqual(['OpenAI · 工作']);
    expect(singleProviderNamed.details['openai-work']).toMatchObject({
      title: 'OpenAI · 工作',
      actionLabel: '用 OpenAI · 工作 开新任务',
      action: { kind: 'new-task', providerId: 'openai-work' },
    });

    const singleAccountAliased = await renderZhView(legacyWorkProvider, makeSinglePool('主力账号'));
    expect(singleAccountAliased.sources.map(source => source.name)).toEqual(['主力账号']);
    expect(singleAccountAliased.headlinePrimary).toContain('主力账号');
    expect(singleAccountAliased.manage.map(row => row.title)).toEqual(['主力账号']);
    expect(singleAccountAliased.details['openai-work']).toMatchObject({
      title: '主力账号',
      actionLabel: '用 OpenAI · 工作 开新任务',
      action: { kind: 'new-task', providerId: 'openai-work' },
    });

    const singleRestored = await renderZhView(legacyWorkProvider, makeSinglePool());
    expect(singleRestored.sources.map(source => source.name)).toEqual(['OpenAI · 工作']);
    expect(singleRestored.headlinePrimary).toContain('OpenAI · 工作');
    expect(singleRestored.manage.map(row => row.title)).toEqual(['OpenAI · 工作']);
    expect(singleRestored.details['openai-work'].title).toBe('OpenAI · 工作');

    const legacyPoolView = await renderZhView(
      provider({
        id: 'openai-pool',
        source: 'user',
        name: '工作池',
        subscriptionAccountPool: 'openai',
      }),
      {
        providerId: 'openai-pool',
        kind: 'openai',
        configured: true,
        strategy: 'expiring',
        accounts: [
          {
            id: 'default',
            paused: false,
            limit: 4,
            weight: 1,
            directory: '/home/.codex-1',
            status: 'ready',
            running: 0,
            identity: 'alice@example.test',
            planType: 'pro',
            usage: { codex: { planType: 'pro', credits: null, buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null, secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } } } } },
          },
          {
            id: 'second',
            paused: false,
            limit: 4,
            weight: 1,
            directory: '/home/.codex-2',
            status: 'ready',
            running: 0,
            identity: 'bob@example.test',
            planType: 'pro',
            usage: { codex: { planType: 'pro', credits: null, buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: NOW, primary: null, secondary: { usedPercent: 50, windowMinutes: 10_080, resetsAt: nowSec + 86_400 } } } } },
          },
        ],
      },
    );
    expect(legacyPoolView.sources.map(source => source.name)).toEqual(['alice', 'bob']);
    expect(legacyPoolView.headlinePrimary).toContain('alice');
    expect(legacyPoolView.manage.map(row => row.title)).toEqual(['alice', 'bob']);
    expect(legacyPoolView.details['openai-pool']).toMatchObject({
      actionLabel: '用 工作池 开新任务',
      action: { kind: 'new-task', providerId: 'openai-pool' },
    });
    expect(legacyPoolView.details['openai-pool:account:second']).toMatchObject({
      actionLabel: '用 工作池 开新任务',
      action: { kind: 'new-task', providerId: 'openai-pool' },
    });
  });
});
