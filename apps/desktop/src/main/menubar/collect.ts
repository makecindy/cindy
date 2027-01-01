import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { claudeAccountUsageLimit } from '../../shared/accountUsageLimit.js';
import { currentCopilotUsage } from '../../shared/copilotUsage.js';
import { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';
import { isDisplayOnlyQuota } from './snapshot.js';
import { confirmedClaudeUsageObservation, confirmedClaudeWindowObservation, confirmedCodexBucketObservation } from '../subscription-accounts/usageView.js';
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { currentMimoTokenPlanSnapshot } from '../../shared/mimoTokenPlanUsage.js';
import { currentStepFunPlanBuckets } from '../../shared/stepFunPlanUsage.js';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, PROVIDER_QUOTA_REF, type ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from '@cindy/maker-shared/subscription-usage';
import { codexAccountDisplayKey } from '../maker-host/codex-auth-identity.js';
import { kimiUsageWindowMinutes } from '../../shared/kimiCodingUsage.js';
import { opencodeGoUsageWindowMinutes } from '../../shared/opencodeGoUsage.js';

import { parseGhostHarnessUsage, routableHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { GENERIC_BUCKET_KEYS, isCodexBucketStale, matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import type {
  ClaudeSubscriptionUsageSnapshot,
  ClaudeUsageWindow,
  XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';
import { isXaiWeeklyUsageCurrent } from '@cindy/maker-shared/subscription-usage';
import { isSessionActivityRunning, type SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { capacityPlanLabel, type SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';

import type { MenubarColor, MenubarUsageScope, MenubarUsageScopeData } from '../../shared/menubarQuota.js';
import { sessionProviderSource } from '../../shared/sessionProviderSource.js';
import { isPluginEngineKind, pluginEngineKeyFromProviderId, pluginEngineProviderId, type PluginEngineView } from '../../shared/pluginEngines.js';
import { providerUsageReaderSource, routingPlanReaders } from '../../shared/providerQuotaSource.js';
import { isSubscriptionProvider, isUnusedDefaultAccount, type SubscriptionAccountUsage, type SubscriptionPoolView } from '../../shared/subscriptionAccounts.js';
import { isGeneratedSubscriptionProviderName, pluginEngineContainerName } from '../../shared/subscriptionProviderName.js';
import { pluginQuotaWindowKind, type PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import { hasResolvedPluginWindowModels } from '@cindy/maker-shared/mixed-balance';
import { usageEngineKey } from '../../shared/usagePluginEngine.js';
import { formatModelShort, usageModelIdentity } from '../../shared/usageModelLabel.js';
import type { CodexAccountUsagePayload, CodexUsageBucket, RateLimitSnapshot, RateLimitWindow } from '../usageBroadcaster.js';
import type { UsageHistoryPayload } from '../usage/usageHistory.js';
import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { usageModelResolver } from '../usage/usageModelCatalog.js';
import { ANTIGRAVITY_LOGO, familyLogo, logoForKind, MENUBAR_CINDY_LOGO, monogramLogo, providerLogo } from './logos.js';
import { menubarRouteInputs, type MenubarRouteInput } from './routing.js';
import {
  topModels,
  type MenubarBalanceInput,
  type CodexCreditReading,
  type MenubarCodexBucketInput,
  type MenubarHarness,
  type MenubarPaygInput,
  type MenubarQuotaPeriod,
  type MenubarResetCredits,
  type MenubarSourceInput,
  type MenubarSubscriptionInput,
  type MenubarTaskInput,
  type MenubarUsageInput,
  type MenubarModelSeries,
  type MenubarModelUsageInput,
  type MenubarUsageScopeInput,
  type MenubarUsageSliceInput,
  type MenubarWalletPools,
  type MenubarWindowInput,
  type QuotaRoutingPoolAccount,
  type QuotaRoutingPoolSummary,
  type QuotaRoutingSnapshot,
} from './snapshot.js';

export const MENUBAR_USAGE_DAYS = 90;
export const MENUBAR_BALANCE_SOURCE_ID = 'cindy';
const WEEK_MINUTES = 10_080;
const FIVE_HOUR_MINUTES = 300;
const MAX_TASK_ROWS = 30;
const HARNESSES: readonly MenubarHarness[] = ['claude-code', 'codex', 'pi'];

export interface MenubarBalanceReading {
  available: number;
  fullAmount: number | null;
  burnPerDay: number | null;
  observedAtMs: number | null;
  currency: 'USD' | 'CNY';
  quota: MenubarQuotaPeriod | null;
  pools?: MenubarWalletPools | null;
  promoExpiry?: { amount: number; expiresAtMs: number } | null;
}

export interface MenubarSessionRow {
  title: string | null;
  model: string | null;
  agentKind: string | null;
  source?: string | null;
  providerId?: string | null;
}

export interface MenubarCollectDeps {
  now?: () => number;
  nowMs: number;
  listProviders(): Promise<ProviderView[]>;
  readSubscriptionPool?(providerId: string): Promise<SubscriptionPoolView | null>;
  readQianfanPersonal?(providerId: string): Promise<ProviderAccountUsageResult>;
  readBailianPersonal?(providerId: string, agent: AgentKind): Promise<ProviderAccountUsageResult>;
  readBailianCoding?(providerId: string): Promise<ProviderAccountUsageResult>;
  readKimi?(providerId: string, agent: AgentKind): Promise<ProviderAccountUsageResult>;
  readPlanUsage?(providerId: string, agent: AgentKind): Promise<ProviderAccountUsageResult>;
  readOpenCodeGo?(providerId: string, agent: AgentKind): Promise<ProviderAccountUsageResult>;
  readZhipu?(providerId: string, agent: AgentKind): Promise<ProviderAccountUsageResult>;
  readCodex(providerId: string): Promise<CodexAccountUsagePayload | RateLimitSnapshot | null>;
  readClaude(providerId: string): Promise<ClaudeSubscriptionUsageSnapshot | null>;
  readXai(providerId: string): Promise<XaiSubscriptionUsageSnapshot | null>;
  readCodexResets?(providerId: string): Promise<MenubarResetCredits | null>;
  listPluginEngines?(): Promise<readonly PluginEngineView[]> | readonly PluginEngineView[];
  readPluginEnginePool?(providerId: string): Promise<SubscriptionPoolView>;
  readLocalPluginAccountQuotaModels?(engineKey: string, accountId: string, nowMs: number): readonly string[];
  readSubscriptionCapacity?(source: MenubarSubscriptionInput, nowMs: number): readonly SubscriptionCapacityEstimate[];
  readPluginEngineUsage?(key: string, providerId: string): Promise<GhostHarnessUsage | null>;
  readRemoteSubscriptions?(): Promise<MenubarSubscriptionInput[]>;
  readRoutes?(): Promise<ModelGroupsConfig | null> | ModelGroupsConfig | null;
  readRemoteRoutingPools?(): Promise<QuotaRoutingPoolSummary[]> | QuotaRoutingPoolSummary[];
  readBalance(): Promise<MenubarBalanceReading | null>;
  readUsage(scope: MenubarUsageScope): Promise<UsageHistoryPayload | null>;
  activities(): readonly SessionActivitySnapshot[];
  sessionRow(sessionId: string): Promise<MenubarSessionRow | null>;
  selfDeviceName: string;
  onError?(scope: string, error: unknown): void;
}

export interface MenubarCollected {
  localSubscriptions: MenubarSubscriptionInput[];
  sources: MenubarSourceInput[];
  routes?: MenubarRouteInput[];
  tasks: MenubarTaskInput[];
  usage: MenubarUsageInput;
  updatedAtMs: number | null;
  routing?: QuotaRoutingSnapshot;
  staleProviderIds?: string[];
}

export async function collectMenubarInputs(deps: MenubarCollectDeps): Promise<MenubarCollected> {
  const safe = async <T>(scope: string, read: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read();
    } catch (error) {
      deps.onError?.(scope, error);
      return fallback;
    }
  };

  const [providers, pluginEngines, routeConfig, balance, localUsage, allUsage, remote, remotePools] = await Promise.all([
    safe('providers', () => deps.listProviders(), [] as ProviderView[]),
    safe('plugin-engines', async () => (await deps.listPluginEngines?.()) ?? [], [] as readonly PluginEngineView[]),
    safe('routes', async () => (await deps.readRoutes?.()) ?? null, null as ModelGroupsConfig | null),
    safe('balance', () => deps.readBalance(), null),
    safe('usage:local', () => deps.readUsage('local'), null),
    safe('usage:all', () => deps.readUsage('all'), null),
    safe('remote', async () => (await deps.readRemoteSubscriptions?.()) ?? [], [] as MenubarSubscriptionInput[]),
    safe('remote-pools', async () => (await deps.readRemoteRoutingPools?.()) ?? [], [] as QuotaRoutingPoolSummary[]),
  ]);

  const modelNames = modelDisplayNames(providers, pluginEngines);
  const sources: MenubarSourceInput[] = [];
  const localPools: QuotaRoutingPoolSummary[] = [];
  const staleProviderIds = new Set<string>();
  const localPlanReadings: MenubarSubscriptionInput[] = [];
  const planReaders = [
    ['stepfun-plan', deps.readPlanUsage, stepFunPlanSource],
    ['mimo-token-plan', deps.readPlanUsage, mimoTokenPlanSource],
    ['copilot', deps.readPlanUsage, copilotSource],
    ['kimi', deps.readKimi, kimiSource],
    ['opencode-go', deps.readOpenCodeGo, opencodeGoSource],
    ['zhipu', deps.readZhipu, zhipuSource],
    ['command-code', deps.readPlanUsage, commandCodeSource],
  ] as const;
  if (balance) sources.push(balanceSource(balance));
  const subscriptionReads = providers.map(async (provider): Promise<MenubarSourceInput | MenubarSourceInput[] | null> => {
    if (!provider.connected || provider.suspended || provider.removed) return null;
    if (provider.subscriptionPoolAlias && deps.readSubscriptionPool) return null;
    if ((isSubscriptionProvider(provider.id) || provider.subscriptionPool || provider.subscriptionAccountPool) && deps.readSubscriptionPool) {
      const providerId = provider.id;
      const pool = await safe<SubscriptionPoolView | null | false>(`pool:${providerId}`, () => deps.readSubscriptionPool!(providerId), false);
      if (pool === false) {
        const source = (provider.subscriptionAccountPool ?? provider.subscriptionPool ?? provider.id) === 'openai'
          ? codexSource(provider, null, deps.nowMs) : claudeSource(provider, null, deps.nowMs);
        return { ...source, account: null, accountKeys: [], pooled: true };
      }
      if (pool?.configured) {
        localPools.push({ providerId: provider.id, accounts: subscriptionPoolRoutingAccounts(provider, pool, deps.nowMs) });
        const accounts = subscriptionPoolSources(provider, pool, deps.nowMs);
        const defaultAccount = accounts.find((source) => source.id === provider.id && source.windows.length > 0);
        if (provider.id === 'openai' && defaultAccount) {
          defaultAccount.resetCredits = await safe(`codex-resets:${provider.id}`, async () => (await deps.readCodexResets?.(provider.id)) ?? null, null);
        }
        return accounts;
      }
    }
    const plans = await Promise.all(planReaders.flatMap(([family, read, project]) =>
      PROVIDER_ACCOUNT_USAGE_AGENTS.filter(agent => routingPlanReaders[family](provider, agent))
        .map(async agent => {
          const result = await safe([family, provider.id, agent].join(':'), async () => await read?.(provider.id, agent) ?? null, null);
          const source: MenubarSubscriptionInput = { ...project(provider, result, deps.nowMs), routingAgent: agent,
            [PROVIDER_QUOTA_REF]: result?.[PROVIDER_QUOTA_REF] };
          if (result?.status === 'ready' && (result.stale || quotaExpired(result.snapshot, deps.nowMs))) {
            source.quotaReadStatus = 'stale';
          }
          const copilot = family === 'copilot' && result?.status === 'ready' && !result.stale && result.snapshot.kind === 'copilot-quota'
            ? currentCopilotUsage(result.snapshot, deps.nowMs) : null;
          localPlanReadings.push(copilot?.state === 'shared' && copilot.hasQuota === false
            ? { ...source, windows: [{ kind: 'period', label: 'plan_cycle', usedPercent: 100, resetsAtMs: copilot.resetsAt, windowMinutes: 0 }] }
            : source);
          return source;
        }),
    ));
    const displayedPlan = plans.find(source => source.windows.length > 0) ?? plans[0];
    const canReadQianfan = deps.readQianfanPersonal && provider.source === 'user' && provider.auth.method === 'apiKey'
      && Object.values(provider.routing).some(isQianfanPersonalUsageRoute);
    const optionalQuota = (
      result: ProviderAccountUsageResult | null,
      project: (provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number) => MenubarSubscriptionInput | null,
    ) => {
      const source = project(provider, result, deps.nowMs);
      if (!source && result?.status === 'ready' && (result.stale || quotaExpired(result.snapshot, deps.nowMs))) {
        staleProviderIds.add(provider.id);
      }
      return source;
    };
    const qianfan = canReadQianfan
      ? optionalQuota(await safe(`qianfan-personal:${provider.id}`, () => deps.readQianfanPersonal!(provider.id), null), qianfanPersonalSource)
      : null;
    const withQianfan = (source: MenubarSubscriptionInput | null) =>
      source && qianfan ? [source, qianfan] : source ?? qianfan;
    if (displayedPlan?.family === 'stepfun-plan') return withQianfan(displayedPlan);
    if (deps.readBailianCoding && provider.source === 'user' && provider.auth.method === 'apiKey'
      && isDedicatedBailianCodingUsageConnection(Object.values(provider.routing))) {
      const result = await safe(`bailian-coding:${provider.id}`, () => deps.readBailianCoding!(provider.id), null);
      const source = optionalQuota(result, bailianCodingSource);
      if (source) return withQianfan(source);
    }
    const bailianPersonalAgent = deps.readBailianPersonal && provider.source === 'user' && provider.auth.method === 'apiKey'
      ? PROVIDER_ACCOUNT_USAGE_AGENTS.find(agent => isBailianPersonalUsageRoute(provider.routing?.[agent]))
      : undefined;
    if (bailianPersonalAgent) {
      const result = await safe(`bailian-personal:${provider.id}`, () => deps.readBailianPersonal!(provider.id, bailianPersonalAgent), null);
      return withQianfan(optionalQuota(result, bailianPersonalSource) ?? displayedPlan ?? null);
    }
    if (displayedPlan || qianfan) return withQianfan(displayedPlan ?? null);
    const kind = providerUsageReaderSource(provider);
    if (!kind && needsCodexReconnect(provider)) return codexSource(provider, null, deps.nowMs);
    if (kind === 'codex') {
      const [payload, resets] = await Promise.all([
        safe(`codex:${provider.id}`, () => deps.readCodex(provider.id), null),
        safe(`codex-resets:${provider.id}`, async () => (await deps.readCodexResets?.(provider.id)) ?? null, null),
      ]);
      return { ...codexSource(provider, payload, deps.nowMs), resetCredits: resets };
    }
    if (kind === 'claude') {
      const snapshot = await safe(`claude:${provider.id}`, () => deps.readClaude(provider.id), null);
      return claudeSource(provider, snapshot, deps.nowMs);
    }
    if (kind === 'xai') {
      const snapshot = await safe(`xai:${provider.id}`, () => deps.readXai(provider.id), null);
      return xaiSource(provider, snapshot, deps.nowMs);
    }
    return paygSource(provider);
  });
  const pluginEngineReads = pluginEngines.map(async (engine) => {
    if (engine.suspended || engine.availability.state === 'unavailable' || !engine.reportsUsage) return { engine, pool: null, sources: [] as MenubarSubscriptionInput[] };
    if (engine.accounts?.methods.length) {
      const pool = await safe(`plugin-pool:${engine.key}`, async () => deps.readPluginEnginePool?.(engine.providerId), null);
      return { engine, pool, sources: null };
    }
    const usage = await safe(`plugin:${engine.key}`, async () => deps.readPluginEngineUsage?.(engine.key, engine.providerId), null);
    return { engine, pool: null, sources: usage ? [pluginEngineSource(engine, usage, deps.nowMs)] : [] };
  });
  const pluginReads = await Promise.all(pluginEngineReads);
  const familyActive = new Map<string, number>();
  for (const read of pluginReads) {
    if (!read.pool) continue;
    const key = read.engine.accountProviderOf ?? read.engine.key;
    familyActive.set(key, (familyActive.get(key) ?? 0) + signedInPluginAccounts(read.pool));
  }
  const pluginSources = pluginReads.flatMap(read => {
    if (!read.pool) return read.sources ?? [];
    const base = read.engine.accountProviderOf
      ? pluginEngines.find(view => view.key === read.engine.accountProviderOf)
      : undefined;
    const family = familyActive.get(read.engine.accountProviderOf ?? read.engine.key) ?? 0;
    const engineKey = read.engine.accountProviderOf ?? read.engine.key;
    const named = pluginEngineQuotaView(read.engine, base, family);
    const baseBrand = base
      ? (base.declaredName ?? base.name).trim() || undefined
      : !read.engine.accountProviderOf
        ? (read.engine.declaredName ?? read.engine.name).trim() || undefined
        : undefined;
    localPools.push({
      providerId: read.engine.providerId,
      accounts: pluginEnginePoolRoutingAccounts(named, read.pool, deps.nowMs),
    });
    return pluginEnginePoolSources(
      named, read.pool, deps.nowMs, 'local',
      accountId => deps.readLocalPluginAccountQuotaModels?.(engineKey, accountId, deps.nowMs) ?? [],
      baseBrand,
      staleProviderIds,
    );
  });
  for (const source of [...(await Promise.all(subscriptionReads)).flat(), ...pluginSources]) {
    if (source) sources.push(source);
  }

  const today = (allUsage ?? localUsage)?.todayKey ?? localDayKey(deps.nowMs);
  const days = dayKeysEndingAt(today, MENUBAR_USAGE_DAYS);
  const resolveEngine = usageEngineResolver(pluginEngines, usageModelResolver());
  const usage: MenubarUsageInput = {
    days,
    scopes: {
      local: usageScope(localUsage, days, [{ name: deps.selfDeviceName, isSelf: true, syncedAtMs: null }], modelNames, resolveEngine),
      all: usageScope(allUsage ?? localUsage, days, devicesOf(allUsage, deps.selfDeviceName), modelNames, resolveEngine),
    },
  };

  const enginesById = new Map(pluginEngines.map(engine => [engine.providerId, engine]));
  const tasks = (await collectTasks(deps, localUsage, today, safe)).map(task => {
    const engine = task.harness === 'acp' && task.providerId ? enginesById.get(task.providerId) : undefined;
    return engine ? { ...task, engineName: engine.name,
      ...(isAntigravityEngine(engine) ? { logoSvg: ANTIGRAVITY_LOGO } : {}) } : task;
  });
  const consuming = consumingSourceIds(tasks, providers, pluginEngines);
  const collectedAt = deps.now?.() ?? deps.nowMs;
  const currentRemote = remote.map(source => source.family === 'zhipu'
    ? currentZhipuQuota(source, collectedAt) : source);
  for (const source of sources) {
    if (source.kind === 'subscription' && (source.family === 'zhipu' || source.family === 'mimo-token-plan')) {
      Object.assign(source, currentZhipuQuota(source, collectedAt));
    }
    if (consuming.has(source.id) && !(source.kind === 'subscription' && (source.pooled || isDisplayOnlyQuota(source.family)))) source.consuming = true;
  }
  const localSubscriptions = sources.filter((source): source is MenubarSubscriptionInput => source.kind === 'subscription');
  const routingSubscriptions: MenubarSubscriptionInput[] = [
    ...localSubscriptions.filter(source => !source.routingAgent && !isDisplayOnlyQuota(source.family)),
    ...localPlanReadings.map(source => (source.family === 'zhipu' || source.family === 'mimo-token-plan') ? currentZhipuQuota(source, collectedAt) : source),
    ...currentRemote.filter((source) => source.lastSeenAtMs == null),
  ];
  const distinct = distinctLocalSubscriptions(sources);
  if (deps.readSubscriptionCapacity) {
    for (const source of distinct) {
      if (
        source.kind === 'subscription' &&
        !source.pooled &&
        !source.device &&
        !source.shared &&
        !source.capacity?.length &&
        source.windows.length > 0
      ) {
        const capacity = deps.readSubscriptionCapacity(source, collectedAt);
        if (capacity.length > 0) source.capacity = capacity;
      }
    }
  }
  sources.splice(0, sources.length, ...distinct, ...distinctRemoteSubscriptions(distinct, currentRemote));

  let updatedAtMs: number | null = null;
  for (const source of sources) {
    const at = source.kind === 'subscription' ? source.updatedAtMs : source.kind === 'balance' ? source.observedAtMs : null;
    if (at !== null && (updatedAtMs === null || at > updatedAtMs)) updatedAtMs = at;
  }

  const routes = routeConfig
    ? menubarRouteInputs(routeConfig, {
        providers,
        pluginEngines,
        sources: [...sources, ...currentRemote],
        modelName: (id) => modelNames.get(usageModelIdentity(id)) ?? null,
      })
    : [];
  return {
    sources,
    localSubscriptions,
    ...(staleProviderIds.size ? { staleProviderIds: [...staleProviderIds] } : {}),
    ...(routes.length > 0 ? { routes } : {}),
    tasks,
    usage,
    updatedAtMs,
    routing: {
      subscriptions: routingSubscriptions,
      pools: [...localPools, ...remotePools],
    },
  };
}

function quotaExpired(snapshot: Extract<ProviderAccountUsageResult, { status: 'ready' }>['snapshot'], nowMs: number) {
  if ('windows' in snapshot) {
    return snapshot.windows.length > 0 && snapshot.windows.every(window => window.resetsAt !== null && window.resetsAt <= nowMs);
  }
  if ('resetsAt' in snapshot) return snapshot.resetsAt !== null && snapshot.resetsAt <= nowMs;
  if (snapshot.kind === 'qianfan-personal-quota') return snapshot.expiresAt <= nowMs;
  if (snapshot.kind === 'stepfun-plan-quota') return snapshot.buckets.length > 0 && !currentStepFunPlanBuckets(snapshot, nowMs).length;
  return false;
}

export function emptyMenubarInputs(nowMs: number, selfDeviceName: string): MenubarCollected {
  const days = dayKeysEndingAt(localDayKey(nowMs), MENUBAR_USAGE_DAYS);
  const self = [{ name: selfDeviceName, isSelf: true, syncedAtMs: null }];
  return {
    sources: [],
    localSubscriptions: [],
    tasks: [],
    usage: { days, scopes: { local: emptyScope(days, self), all: emptyScope(days, self) } },
    updatedAtMs: null,
  };
}

function balanceSource(balance: MenubarBalanceReading): MenubarBalanceInput {
  return {
    kind: 'balance',
    id: MENUBAR_BALANCE_SOURCE_ID,
    logoSvg: MENUBAR_CINDY_LOGO,
    available: balance.available,
    fullAmount: balance.fullAmount,
    burnPerDay: balance.burnPerDay,
    observedAtMs: balance.observedAtMs,
    currency: balance.currency,
    quota: balance.quota,
    pools: balance.pools ?? null,
    promoExpiry: balance.promoExpiry ?? null,
  };
}

const SAME_RESET_TOLERANCE_MS = 2 * 60_000;
const SAME_USAGE_TOLERANCE = 3;

function keyKind(key: string): string {
  return key.split(':', 2).join(':');
}

function sameWindows(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  const limits = (source: MenubarSubscriptionInput) => source.windows.filter((window) => window.kind !== 'scoped');
  const left = limits(a);
  const right = limits(b);
  if (left.length === 0 || left.length !== right.length) return false;
  return left.every((window) =>
    right.some(
      (other) =>
        other.kind === window.kind &&
        window.resetsAtMs !== null &&
        other.resetsAtMs !== null &&
        Math.abs(other.resetsAtMs - window.resetsAtMs) <= SAME_RESET_TOLERANCE_MS &&
        Math.abs(other.usedPercent - window.usedPercent) <= SAME_USAGE_TOLERANCE,
    ),
  );
}

export function sameSubscriptionAccount(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  if (a.family !== b.family) return false;
  const left = a.accountKeys ?? [];
  const right = b.accountKeys ?? [];
  const valuesByKind = new Map<string, Set<string>>();
  for (const key of right) {
    const kind = keyKind(key);
    valuesByKind.set(kind, (valuesByKind.get(kind) ?? new Set()).add(key));
  }
  if (left.some((key) => valuesByKind.has(keyKind(key)) && !valuesByKind.get(keyKind(key))!.has(key))) return false;
  if (a.family === 'codex' && (a.pooled || b.pooled) &&
      !left.some(key => (key.startsWith('codex:id:') || key.startsWith('codex:verified:')) && right.includes(key))) return false;
  if (left.some((key) => right.includes(key))) return true;
  if (a.pooled || b.pooled) return false;
  return sameWindows(a, b);
}

function distinctLocalSubscriptions(sources: MenubarSourceInput[]): MenubarSourceInput[] {
  const kept: MenubarSourceInput[] = [];
  for (const source of sources) {
    const duplicate = source.kind === 'subscription' && kept.find((other): other is MenubarSubscriptionInput =>
      other.kind === 'subscription' && !!source.accountKeys?.some(key => other.accountKeys?.includes(key)) &&
      sameSubscriptionAccount(source, other));
    if (!duplicate) kept.push(source);
    else {
      if (source.consuming) duplicate.consuming = true;
      if (source.providerId === duplicate.providerId) {
        if (!duplicate.label && source.label) duplicate.label = source.label;
        if (!duplicate.providerName && source.providerName) duplicate.providerName = source.providerName;
      }
    }
  }
  return kept;
}

export function distinctRemoteSubscriptions(
  listed: readonly MenubarSourceInput[],
  remote: readonly MenubarSubscriptionInput[],
): MenubarSubscriptionInput[] {
  const kept: MenubarSubscriptionInput[] = listed.filter(
    (source): source is MenubarSubscriptionInput => source.kind === 'subscription',
  );
  const added: MenubarSubscriptionInput[] = [];
  const ordered = [...remote]
    .filter((source) => source.windows.length > 0 || (source.balances?.length ?? 0) > 0)
    .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
  const displayedConnections = new Set<string>();
  for (const source of ordered) {
    const id = source.routingAgent && source.device ? ['remote', source.device.id, source.providerId].join(':') : source.id;
    if (displayedConnections.has(id)) continue;
    displayedConnections.add(id);
    if (kept.some((other) => sameSubscriptionAccount(source, other))) continue;
    const card = id === source.id ? source : { ...source, id };
    kept.push(card);
    added.push(card);
  }
  return added;
}

function identityKeys(family: string, provider: ProviderView, ...ids: [string, unknown][]): string[] {
  const keys: string[] = [];
  for (const [kind, value] of ids) {
    if (typeof value === 'string' && value.trim()) keys.push(`${family}:${kind}:${value.trim()}`);
  }
  const identity = accountIdentity(provider);
  if (identity) keys.push(`${family}:identity:${identity.toLowerCase()}`);
  if (family === 'codex') {
    const workspace = ids.find(([kind]) => kind === 'id')?.[1];
    const verified = provider.openAiAccount?.accountKey
      ?? (identity && typeof workspace === 'string' ? codexAccountDisplayKey(identity, workspace) : undefined);
    if (verified) keys.push(`codex:verified:${verified}`);
  }
  return keys;
}

function accountIdentity(provider: ProviderView): string | null {
  const identity = provider.openAiAccount?.identity ?? provider.subscriptionAccount?.identity ?? null;
  return identity && identity.trim() ? identity.trim() : null;
}

function isGeneratedUserSubscriptionName(name: string, identities: readonly string[]): boolean {
  return isGeneratedSubscriptionProviderName(name, identities);
}

function customSubscriptionProviderName(
  provider: ProviderView,
  poolIdentities: readonly string[] = [],
): string | null {
  const name = provider.name?.trim();
  if (!name) return null;
  if (provider.customName === true && provider.id !== 'xd') return name;
  if (provider.source === 'builtin') return null;
  if (provider.source === 'user') {
    if (name === provider.id) return null;
    const ownIdentity = accountIdentity(provider);
    const identities = ownIdentity ? [ownIdentity, ...poolIdentities] : poolIdentities;
    if (isGeneratedUserSubscriptionName(name, identities)) return null;
    return name;
  }
  return null;
}

function liveResetMs(resetsAtSeconds: number | null | undefined, nowMs: number): number | null | undefined {
  if (typeof resetsAtSeconds !== 'number' || !Number.isFinite(resetsAtSeconds) || resetsAtSeconds <= 0) return null;
  const ms = resetsAtSeconds * 1000;
  return ms <= nowMs ? undefined : ms;
}

function windowFromCodex(window: RateLimitWindow | null | undefined, nowMs: number): MenubarWindowInput | null {
  if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return null;
  const resetsAtMs = liveResetMs(window.resetsAt, nowMs);
  if (resetsAtMs === undefined) return null;
  const minutes = typeof window.windowMinutes === 'number' && window.windowMinutes > 0 ? window.windowMinutes : WEEK_MINUTES;
  return {
    kind: minutes >= WEEK_MINUTES ? 'week' : 'session',
    usedPercent: clampPercent(window.usedPercent),
    resetsAtMs,
    windowMinutes: minutes,
  };
}

function codexWindows(bucket: CodexUsageBucket | null, nowMs: number, observedAtMs: number | null): MenubarWindowInput[] {
  return [bucket?.primary, bucket?.secondary]
    .flatMap(reading => {
      const window = windowFromCodex(reading, nowMs);
      if (!window) return [];
      if (reading?.observedAtMs === undefined) return [{ ...window, observedAtMs }];
      return [{ ...window, observedAtMs: reading.observedAtMs, observationUnconfirmed: reading.observedAtMs === null }];
    })
    .sort((a, b) => a.windowMinutes - b.windowMinutes);
}

export function codexCreditReading(credits: RateLimitSnapshot['credits']): CodexCreditReading | undefined {
  if (!credits || typeof credits.unlimited !== 'boolean' || typeof credits.hasCredits !== 'boolean') return undefined;
  if (credits.unlimited) return { remaining: null, unlimited: true };
  if (!credits.hasCredits) return { remaining: 0, unlimited: false };
  const raw: unknown = credits.balance;
  const balance = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(balance) ? { remaining: balance, unlimited: false } : undefined;
}

function codexQuotaProjection(
  full: CodexAccountUsagePayload | null,
  nowMs: number,
  modelId?: string,
  poolReadAt?: number | null,
) {
  const bucketObservation = (at: number | null | undefined) => poolReadAt === undefined
    ? at ?? null : confirmedCodexBucketObservation(at, poolReadAt);
  const appBuckets =
    full?.appServerBuckets && Object.keys(full.appServerBuckets).length > 0
      ? full.appServerBuckets
      : full && (full.primary || full.secondary) && full.source !== 'openai-web'
        ? { [full.limitId ?? 'codex']: full }
        : null;
  const own = matchCodexBucketForModel(appBuckets, modelId, nowMs);
  const bucket = own ?? full?.webSnapshot ?? null;
  const windows = codexWindows(bucket, nowMs, bucketObservation(bucket?.updatedAt));
  const live = Object.entries(appBuckets ?? {}).filter(([, item]) => !isCodexBucketStale(item, nowMs));
  const codexBuckets = live.some(([, item]) => item !== own)
    ? Object.fromEntries(live.map(([id, item]): [string, MenubarCodexBucketInput] => [id, {
        limitName: item.limitName ?? null,
        ...(item === own ? {} : { windows: codexWindows(item, nowMs, bucketObservation(item.updatedAt)), updatedAtMs: item.updatedAt ?? null }),
      }]))
    : null;
  const creditsSource = bucket?.credits ? bucket : full;
  const credits = codexCreditReading(creditsSource?.credits);
  const updatedAtMs = bucket?.updatedAt ?? full?.updatedAt ?? null;
  const { observedAtMs: creditObservation = poolReadAt } = creditsSource?.credits ?? {};
  const quotaObservedAtMs = credits
    ? (creditObservation === undefined ? creditsSource?.updatedAt ?? null : creditObservation)
    : bucketObservation(updatedAtMs);
  const hasScopedWindows = Object.entries(codexBuckets ?? {}).some(([key, item]) =>
    !GENERIC_BUCKET_KEYS.has(key) && !!item.windows?.length);
  const onlyExpired = !windows.length && !hasScopedWindows && !credits
    && [bucket, ...Object.values(appBuckets ?? {})].some(candidate =>
      [candidate?.primary, candidate?.secondary].some(window =>
        Number.isFinite(window?.usedPercent) && liveResetMs(window?.resetsAt, nowMs) === undefined));
  const stale = onlyExpired || (!!credits && creditObservation === null);
  return { bucket, windows, codexBuckets, credits, updatedAtMs, quotaObservedAtMs, stale };
}

export function codexSource(
  provider: ProviderView,
  payload: CodexAccountUsagePayload | RateLimitSnapshot | null,
  nowMs: number,
  modelId?: string,
  poolReadAt?: number | null,
): MenubarSubscriptionInput {
  const full = payload as CodexAccountUsagePayload | null;
  const { bucket, windows, codexBuckets, credits, updatedAtMs, quotaObservedAtMs, stale } =
    codexQuotaProjection(full, nowMs, modelId, poolReadAt);
  const customName = customSubscriptionProviderName(provider);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'codex',
    logoSvg: familyLogo('codex'),
    brand: 'Codex',
    ...(customName ? { label: customName, providerName: customName } : {}),
    account: accountIdentity(provider),
    plan: formatCodexPlanLabel(bucket?.planType ?? full?.planType),
    windows,
    ...(codexBuckets ? { codexBuckets } : {}),
    ...(stale ? { quotaReadStatus: 'stale' as const } : {}),
    credits: credits?.remaining ?? null,
    creditsUnlimited: credits?.unlimited === true,
    quotaObservedAtMs,
    prepaidUsd: null,
    updatedAtMs,
    accountKeys: identityKeys('codex', provider, ['id', (full as { accountId?: unknown } | null)?.accountId]),
  };
}

function normalizeCoolingScopes(raw: Record<string, number> | undefined, nowMs: number): Record<string, number> | undefined {
  if (!raw) return undefined;
  const active: Record<string, number> = {};
  let count = 0;
  for (const [scope, until] of Object.entries(raw)) {
    if (typeof until === 'number' && Number.isFinite(until) && until > nowMs) {
      active[scope] = until;
      count += 1;
    }
  }
  return count > 0 ? active : undefined;
}

export function subscriptionAccountUsageWindows(
  kind: 'anthropic' | 'openai',
  usage: SubscriptionAccountUsage | null | undefined,
  nowMs: number,
  modelId?: string,
): MenubarWindowInput[] {
  if (!usage) return [];
  if (kind === 'openai') {
    const payload = codexPoolPayload(usage.codex);
    const appBuckets = payload?.appServerBuckets && Object.keys(payload.appServerBuckets).length > 0
      ? payload.appServerBuckets
      : null;
    const bucket = matchCodexBucketForModel(appBuckets, modelId, nowMs) ?? null;
    return [bucket?.primary, bucket?.secondary]
      .map((window) => windowFromCodex(window, nowMs))
      .filter((window): window is MenubarWindowInput => window !== null)
      .sort((a, b) => a.windowMinutes - b.windowMinutes);
  }
  const snapshot = usage.claude ?? null;
  const rejected = snapshot?.rateLimitStatus === 'rejected' ? snapshot.representativeClaim : null;
  return claudeUsageWindows(snapshot, nowMs, { rejected });
}

function claudeUsageWindows(
  snapshot: ClaudeSubscriptionUsageSnapshot | null, nowMs: number, routing?: { rejected?: string | null },
): MenubarWindowInput[] {
  const rejected = routing?.rejected;
  const windows: MenubarWindowInput[] = [];
  const add = (kind: MenubarWindowInput['kind'], minutes: number, window: ClaudeUsageWindow,
    label?: string, modelId?: string | null) => {
    const exhausted = (kind === 'session' && rejected === 'five_hour') || (kind === 'week' && rejected === 'seven_day');
    const utilization = exhausted ? 100 : window.utilization;
    if (!Number.isFinite(utilization)) return;
    const resetsAtMs = liveResetMs(window.resetsAt, nowMs);
    if (resetsAtMs === undefined) return;
    const observedAtMs = confirmedClaudeWindowObservation(snapshot, window);
    windows.push({ kind, label: label ?? null, ...(modelId ? { claudeScopeId: modelId } : {}),
      ...(!routing ? { observedAtMs, observationUnconfirmed: observedAtMs === null } : {}),
      usedPercent: clampPercent(utilization), resetsAtMs, windowMinutes: minutes });
  };
  if (snapshot?.fiveHour) add('session', FIVE_HOUR_MINUTES, snapshot.fiveHour);
  if (snapshot?.sevenDay) add('week', WEEK_MINUTES, snapshot.sevenDay);
  for (const scoped of snapshot?.scoped ?? []) {
    add('scoped', WEEK_MINUTES, scoped, scoped.modelDisplayName, scoped.modelId);
  }
  return windows;
}

export function subscriptionPoolRoutingAccounts(
  provider: ProviderView,
  pool: SubscriptionPoolView,
  nowMs: number,
): QuotaRoutingPoolAccount[] {
  if (pool.providerId !== provider.id) throw new Error('Subscription pool provider mismatch');
  const kind = (pool.kind ?? provider.subscriptionAccountPool ?? provider.subscriptionPool ?? provider.id) === 'openai'
    ? 'openai' as const : 'anthropic' as const;
  return pool.accounts
    .filter((account) => !isUnusedDefaultAccount(account))
    .map((account) => {
      const signedIn = !account.paused && (account.status === 'ready' || account.status === 'limited');
      const canRead = signedIn && !account.apiKey;
      const codex = canRead && kind === 'openai' ? codexQuotaProjection(codexPoolPayload(account.usage?.codex), nowMs) : null;
      const windows = codex?.windows ?? (canRead
        ? subscriptionAccountUsageWindows(kind, account.usage, nowMs)
        : []);
      const coolingScopes = signedIn ? normalizeCoolingScopes(account.coolingScopes, nowMs) : undefined;
      const claude = canRead && kind === 'anthropic' ? account.usage?.claude ?? null : null;
      const limit = claudeAccountUsageLimit(claude, undefined, nowMs);
      const updatedAtMs = codex?.updatedAtMs ?? claude?.updatedAt;
      return {
        id: account.id,
        paused: account.paused,
        status: account.status,
        windows,
        ...(codex?.codexBuckets ? { codexBuckets: codex.codexBuckets } : {}),
        ...(codex?.credits ? { codexCredits: codex.credits } : {}),
        ...(updatedAtMs != null ? { updatedAtMs } : {}),
        ...(limit?.limited ? { limitResetAtMs: limit.resetAtMs } : {}),
        ...(coolingScopes ? { coolingScopes } : {}),
        ...(account.apiKey ? { payAsYouGo: true } : {}),
      };
    });
}

export function subscriptionPoolSources(provider: ProviderView, pool: SubscriptionPoolView, nowMs: number): MenubarSubscriptionInput[] {
  if (pool.providerId !== provider.id) throw new Error('Subscription pool provider mismatch');
  const poolIdentities = pool.accounts
    .map(account => account.identity?.trim())
    .filter((value): value is string => !!value);
  const providerName = customSubscriptionProviderName(provider, poolIdentities);
  const active = pool.accounts.filter(account => !account.paused && !isUnusedDefaultAccount(account));
  return active.map(account => {
    const signedIn = account.status === 'ready' || account.status === 'limited';
    const usage = signedIn ? account.usage : undefined;
    const view = { ...provider, customName: undefined, openAiAccount: undefined, subscriptionAccount: undefined };
    const { label: _inheritedLabel, providerName: _inheritedProviderName, ...source } =
      (pool.kind ?? provider.subscriptionAccountPool ?? provider.subscriptionPool ?? provider.id) === 'openai'
        ? codexSource(view, codexPoolPayload(usage?.codex, account.usageUpdatedAt), nowMs, undefined, account.usageUpdatedAt ?? null)
        : claudeSource(view, usage?.claude ?? null, nowMs);
    const identity = account.identity?.trim() || null;
    const label = account.label?.trim() || (active.length === 1 ? providerName : null) || null;
    return {
      ...source,
      localPoolAccountId: account.id,
      id: account.id === 'default' ? provider.id : `${provider.id}:account:${account.id}`,
      account: identity,
      ...(label ? { label } : {}),
      ...(providerName ? { providerName } : {}),
      plan: (source.family === 'claude'
        ? formatClaudeSubscriptionPlanLabel(account.plan, account.planTier, account.planDisplayName)
        : formatCodexPlanLabel(account.planType ?? account.plan)) ?? source.plan,
      capacityPlan: capacityPlanLabel(source.family, account) ?? source.capacityPlan,
      accountKeys: [...(source.accountKeys ?? []), ...(account.accountKey ? [`${source.family}:verified:${account.accountKey}`] : []), ...(identity ? [`${source.family}:identity:${identity.toLowerCase()}`] : [])],
      pooled: true,
      consuming: account.running > 0,
      ...(signedIn && account.capacity?.length ? { capacity: account.capacity } : {}),
      resetCredits: null,
    };
  });
}

export function codexPoolPayload(usage: SubscriptionAccountUsage['codex'], usageUpdatedAt?: number): CodexAccountUsagePayload | null {
  if (!usage) return null;
  const window = (value: NonNullable<SubscriptionAccountUsage['codex']>['buckets'][string]['primary']): RateLimitWindow | null =>
    value && typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent)
      ? { ...value, usedPercent: value.usedPercent } : null;
  return {
    planType: usage.planType,
    appServerBuckets: Object.fromEntries(Object.entries(usage.buckets).map(([id, bucket]) => [id, {
      ...bucket, primary: window(bucket.primary), secondary: window(bucket.secondary),
    }])),
    credits: usage.credits,
    updatedAt: usageUpdatedAt,
  };
}

export function claudeSource(
  provider: ProviderView,
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  nowMs: number,
): MenubarSubscriptionInput {
  const limit = claudeAccountUsageLimit(snapshot, undefined, nowMs);
  const windows = claudeUsageWindows(snapshot, nowMs);
  const observedAt = confirmedClaudeUsageObservation(snapshot);
  const stale = !windows.length && [snapshot?.fiveHour, snapshot?.sevenDay, ...(snapshot?.scoped ?? [])].some(window =>
      Number.isFinite(window?.utilization) && liveResetMs(window?.resetsAt, nowMs) === undefined);
  const customName = customSubscriptionProviderName(provider);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'claude',
    logoSvg: familyLogo('claude'),
    brand: 'Claude',
    ...(customName ? { label: customName, providerName: customName } : {}),
    account: provider.id === 'anthropic' ? null : accountIdentity(provider),
    plan: formatClaudeSubscriptionPlanLabel(snapshot?.subscriptionType, snapshot?.planTier, snapshot?.planDisplayName),
    capacityPlan: capacityPlanLabel('claude', { plan: snapshot?.subscriptionType, planTier: snapshot?.planTier, planDisplayName: snapshot?.planDisplayName }),
    windows,
    ...(limit?.limited ? { limitResetAtMs: limit.resetAtMs } : {}),
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    ...(stale ? { quotaReadStatus: 'stale' as const } : {}),
    quotaObservedAtMs: observedAt,
    updatedAtMs: snapshot?.updatedAt ?? null,
    accountKeys: identityKeys('claude', provider, ['fp', snapshot?.accountFingerprint]),
  };
}

export function xaiSource(
  provider: ProviderView,
  snapshot: XaiSubscriptionUsageSnapshot | null,
  nowMs: number,
): MenubarSubscriptionInput {
  const current = snapshot && isXaiWeeklyUsageCurrent(snapshot, nowMs) ? snapshot : null;
  const windows: MenubarWindowInput[] = [];
  if (current && typeof current.creditUsagePercent === 'number') {
    const resetsAtMs = liveResetMs(current.resetsAt, nowMs);
    if (resetsAtMs !== undefined) {
      windows.push({ kind: 'week', usedPercent: clampPercent(current.creditUsagePercent), resetsAtMs, windowMinutes: WEEK_MINUTES });
    }
  }
  const prepaid = snapshot?.prepaidBalance;
  const prepaidUsd = typeof prepaid === 'number' && Number.isFinite(prepaid) ? prepaid : null;
  const expired = !current && Number.isFinite(snapshot?.creditUsagePercent)
    && (liveResetMs(snapshot?.resetsAt, nowMs) === undefined
      || (Number.isFinite(snapshot?.updatedAt) && (snapshot?.updatedAt ?? 0) > 0));
  const customName = customSubscriptionProviderName(provider);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'grok',
    logoSvg: familyLogo('grok'),
    brand: 'Grok',
    ...(customName ? { label: customName, providerName: customName } : {}),
    account: provider.id === 'xai' ? null : accountIdentity(provider),
    plan: snapshot?.planLabel?.trim() || null,
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd,
    ...(expired && prepaidUsd === null ? { quotaReadStatus: 'stale' as const } : {}),
    updatedAtMs: snapshot?.updatedAt ?? null,
    accountKeys: identityKeys('xai', provider, ['fp', snapshot?.accountFingerprint]),
  };
}

function needsCodexReconnect(provider: ProviderView): boolean {
  return (
    provider.openAiAccount?.reconnectRequired === true &&
    provider.auth.method === 'oauth' &&
    (provider.id === 'openai' || provider.auth.native === 'codex')
  );
}

export function paygSource(provider: ProviderView): MenubarPaygInput | null {
  if (provider.auth.method === 'none' || provider.auth.method === 'managed') return null;
  if (provider.access?.kind === 'managed' || provider.id === 'xd') return null;
  return {
    kind: 'payg',
    id: provider.id,
    providerId: provider.id,
    logoSvg: providerLogo(provider.id, provider.name, provider.routing as never, provider.logoKind),
    name: provider.name,
    billing: provider.access?.kind === 'subscription' ? 'subscription' : 'api',
  };
}

export function consumingSourceIds(
  tasks: readonly MenubarTaskInput[],
  providers: readonly ProviderView[],
  pluginEngines: readonly Pick<PluginEngineView, 'providerId'>[] = [],
): Set<string> {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task.running) continue;
    const sourceId = sessionProviderSource({
      providerId: task.providerId, model: task.routeModel, agentKind: task.routeAgentKind,
    }, providers, pluginEngines);
    if (!sourceId) continue;
    if (isPluginEngineKind(task.routeAgentKind)) {
      ids.add(sourceId);
      continue;
    }
    const provider = providers.find((candidate) => candidate.id === sourceId);
    if (!provider) {
      if (pluginEngines.some((engine) => engine.providerId === sourceId)) ids.add(sourceId);
      continue;
    }
    const managed = provider.auth.method === 'managed' || provider.access?.kind === 'managed' || provider.id === 'xd';
    ids.add(managed ? MENUBAR_BALANCE_SOURCE_ID : provider.id);
  }
  return ids;
}

function pluginQuotaModelRefs(engine: Pick<PluginEngineView, 'models'>, modelIds: readonly string[]): PluginQuotaModelRef[] {
  const catalog = new Map([...engine.models].map(model => [model.id, model]));
  return [...new Set(modelIds)].map(id => {
    const model = catalog.get(id);
    return { id, displayName: model?.displayName ?? null, group: model?.group ?? null };
  });
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function localDayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dayKeysEndingAt(todayKey: string, count: number): string[] {
  const [year, month, day] = todayKey.split('-').map(Number);
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(year, month - 1, day - offset, 12);
    keys.push(`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
  }
  return keys;
}

function harnessOf(kind: string | null | undefined): MenubarHarness {
  if (kind === 'acp') return kind;
  return HARNESSES.includes(kind as MenubarHarness) ? (kind as MenubarHarness) : 'claude-code';
}

function emptyScope(days: readonly string[], devices: MenubarUsageScopeInput['devices']): MenubarUsageScopeInput {
  return {
    daily: days.map(() => ({ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] })),
    models: { '7': [], '30': [], '90': [] },
    devices,
  };
}

export function modelDisplayNames(
  providers: readonly ProviderView[],
  pluginEngines: readonly PluginEngineView[] = [],
): Map<string, string> {
  const names = new Map<string, string>();
  const keep = (id: string, rawName: string | undefined) => {
    const key = usageModelIdentity(id);
    const name = rawName?.trim();
    const current = names.get(key);
    if (name && usageModelIdentity(name) !== key && (!current || name.length < current.length)) names.set(key, name);
  };
  for (const provider of providers) {
    for (const models of Object.values(provider.models ?? {})) {
      for (const model of models ?? []) keep(model.id, model.name);
    }
  }
  for (const engine of pluginEngines) {
    for (const model of engine.models ?? []) keep(model.id, model.displayName);
  }
  return names;
}

export function usageScope(
  payload: UsageHistoryPayload | null,
  days: readonly string[],
  devices: MenubarUsageScopeInput['devices'],
  modelNames: ReadonlyMap<string, string> = new Map(),
  resolveEngine: UsageEngineResolver = usageEngineResolver([]),
): MenubarUsageScopeInput {
  const label = (row: UsageHistoryPayload['modelDaily'][number]) =>
    row.modelLabel ?? modelNames.get(usageModelIdentity(row.model)) ?? formatModelShort(row.model);
  const scope = emptyScope(days, devices);
  scope.currency = payload?.totals?.today?.currency;
  scope.breakdowns = usageBreakdowns([], days.length);
  if (!payload) return scope;
  const month = new Set(days.slice(-30));
  const monthAmounts = { recorded: 0, estimated: 0 };
  for (const row of payload.days ?? []) {
    if (month.has(row.day)) monthAmounts.recorded += finite(row.money.amount);
  }
  scope.monthAmounts = monthAmounts;
  const indexOfDay = new Map(days.map((day, index) => [day, index]));
  const entries: UsageChartEntry[] = [];
  const listed: Array<{ index: number; row: MenubarModelUsageInput }> = [];
  for (const row of payload.modelDaily) {
    const index = indexOfDay.get(row.day);
    if (index === undefined) continue;
    if (month.has(row.day)) monthAmounts.estimated += finite(row.subscriptionEstimateMoney?.amount);
    const daily = scope.daily[index];
    const tokens = finite(row.tokens);
    const modelKey = usageModelIdentity(row.model);
    if (row.agentKind === 'auxiliary') {
      daily.tokens[3] = (daily.tokens[3] ?? 0) + tokens;
      entries.push({ index, modelKey, name: label(row), engineId: AUXILIARY_SLICE, tokens });
      continue;
    }
    const harness = harnessOf(row.agentKind);
    const money = finite(row.money?.amount);
    const engine = harness === 'acp' ? resolveEngine(row) : undefined;
    if (harness === 'acp') {
      if (row.acpHasEstimate) daily.acpEstimate = (daily.acpEstimate ?? 0) + money;
      if (row.acpMissingPrice || !row.acpHasEstimate) daily.acpMissingPrice = true;
      daily.tokens[3] ??= 0;
      daily.tokens[4] = (daily.tokens[4] ?? 0) + tokens;
    } else {
      const slot = HARNESSES.indexOf(harness);
      daily.money[slot] += money;
      daily.tokens[slot] += tokens;
      daily.paid += finite(row.apiMoney?.amount);
    }
    entries.push({ index, modelKey, name: label(row), engineId: engine ? engineSliceId(engine.id) : harness, engineName: engine?.name, tokens });
    listed.push({ index, row: { name: label(row), harness, modelKey, engineName: row.engineName, providerId: row.providerId, money, tokens } });
  }
  nameUsageEngines(entries);
  scope.breakdowns = usageBreakdowns(entries, days.length);
  const windows: Array<keyof MenubarUsageScopeData['models']> = ['7', '30', '90'];
  for (const window of windows) {
    const first = days.length - Number(window);
    scope.models[window] = topModels(listed.filter((entry) => entry.index >= first).map(({ row }) => row));
  }
  scope.modelSeries = modelSeries(payload, indexOfDay, days.length, label);
  return scope;
}

const CHART_MODELS = 5;
const MODEL_COLORS: readonly MenubarColor[] = ['model1', 'model2', 'model3', 'model4', 'model5'];
const PLUGIN_ENGINE_COLORS: readonly MenubarColor[] = ['acp', 'model5', 'model2', 'model4'];
const BUILT_IN_ENGINES: ReadonlyArray<{ id: MenubarHarness; color: MenubarColor }> = [
  { id: 'codex', color: 'codex' }, { id: 'claude-code', color: 'claude' }, { id: 'pi', color: 'pi' },
];
const OTHER_SLICE = 'other';
const OTHER_COLOR: MenubarColor = 'ink2';
const AUXILIARY_SLICE = 'auxiliary';
const AUXILIARY_COLOR: MenubarColor = 'ink3';
const MORE_PLUGIN_ENGINES_COLOR: MenubarColor = 'fill2';
const GENERIC_PLUGIN_ENGINE = 'acp';

interface UsageChartEntry {
  index: number;
  modelKey: string;
  name: string;
  engineId: string;
  engineName?: string;
  tokens: number;
}

const modelSliceId = (modelKey: string) => `model:${modelKey}`;
const engineSliceId = (engineId: string) => engineId === GENERIC_PLUGIN_ENGINE ? GENERIC_PLUGIN_ENGINE : `engine:${engineId}`;

function nameUsageEngines(entries: UsageChartEntry[]): void {
  const names = new Map<string, string>();
  for (const entry of entries) {
    if (entry.engineName && !names.has(entry.engineId)) names.set(entry.engineId, entry.engineName);
  }
  for (const entry of entries) {
    if (!entry.engineId.startsWith('engine:')) continue;
    const name = names.get(entry.engineId);
    if (name) entry.engineName = name;
    else entry.engineId = GENERIC_PLUGIN_ENGINE;
  }
}

function baseEngineProviderId(providerId: string): string {
  const key = pluginEngineKeyFromProviderId(providerId.replace(/^(acp-plugin:[^@]+)~[a-z0-9]{8}(?=@)/, '$1'));
  if (!key) return providerId;
  const suffix = key.indexOf('~', key.lastIndexOf(':'));
  return pluginEngineProviderId(suffix > 0 ? key.slice(0, suffix) : key);
}

export type UsageEngineResolver = (row: { model: string; providerId?: string; engineName?: string }) => { id: string; name?: string };

export function usageEngineResolver(
  engines: readonly Pick<PluginEngineView, 'key' | 'providerId' | 'name' | 'models' | 'disabledModels' | 'accountProviderOf'>[],
  resolveModel: (raw: string) => { model: string } = (raw) => ({ model: usageModelIdentity(raw) }),
): UsageEngineResolver {
  const byKey = new Map(engines.map((engine) => [engine.key, engine]));
  const base = (engine: (typeof engines)[number]) => (engine.accountProviderOf && byKey.get(engine.accountProviderOf)) || engine;
  const byProvider = new Map(engines.map((engine) => [engine.providerId, base(engine)]));
  const byName = new Map<string, Set<(typeof engines)[number]>>();
  const byModel = new Map<string, Set<(typeof engines)[number]>>();
  for (const engine of engines) {
    const named = byName.get(engine.name) ?? new Set();
    named.add(base(engine));
    byName.set(engine.name, named);
    for (const model of [...engine.models, ...(engine.disabledModels ?? [])]) {
      for (const key of new Set([usageModelIdentity(model.id), usageModelIdentity(resolveModel(model.id).model)])) {
        const offering = byModel.get(key) ?? new Set();
        offering.add(base(engine));
        byModel.set(key, offering);
      }
    }
  }
  return (row) => {
    if (row.providerId) {
      const id = baseEngineProviderId(row.providerId);
      const installed = byProvider.get(row.providerId) ?? byProvider.get(id);
      if (installed) return { id: installed.providerId, name: installed.name };
      return { id, ...(row.engineName ? { name: row.engineName } : {}) };
    }
    if (row.engineName) {
      const named = byName.get(row.engineName);
      if (named?.size === 1) {
        const [engine] = named;
        return { id: engine.providerId, name: engine.name };
      }
      return named ? { id: GENERIC_PLUGIN_ENGINE } : { id: `name:${row.engineName}`, name: row.engineName };
    }
    const offering = byModel.get(usageModelIdentity(row.model));
    if (offering?.size === 1) {
      const [engine] = offering;
      return { id: engine.providerId, name: engine.name };
    }
    return { id: GENERIC_PLUGIN_ENGINE };
  };
}

function usageBreakdowns(entries: readonly UsageChartEntry[], dayCount: number): NonNullable<MenubarUsageScopeInput['breakdowns']> {
  const engineTotals = new Map<string, { name?: string; tokens: number }>();
  for (const entry of entries) {
    if (entry.engineId === AUXILIARY_SLICE || BUILT_IN_ENGINES.some((engine) => engine.id === entry.engineId)) continue;
    const total = engineTotals.get(entry.engineId) ?? { tokens: 0 };
    total.tokens += entry.tokens;
    total.name ??= entry.engineName;
    engineTotals.set(entry.engineId, total);
  }
  const pluginEngines = [...engineTotals.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]))
    .map(([id, total], rank): MenubarUsageSliceInput => ({
      id, ...(total.name ? { name: total.name } : {}), color: PLUGIN_ENGINE_COLORS[rank] ?? MORE_PLUGIN_ENGINES_COLOR,
    }));
  const split = (slices: MenubarUsageSliceInput[], first: number, length: number, column: (entry: UsageChartEntry) => number) => {
    const tokens = Array.from({ length }, () => new Array<number>(slices.length).fill(0));
    for (const entry of entries) {
      if (entry.index < first || entry.tokens <= 0) continue;
      const at = column(entry);
      if (at >= 0) tokens[entry.index - first][at] += entry.tokens;
    }
    return { slices, tokens };
  };
  const result = { models: {}, engines: {} } as NonNullable<MenubarUsageScopeInput['breakdowns']>;
  for (const window of ['7', '30', '90'] as const) {
    const length = Math.min(Number(window), dayCount);
    const first = dayCount - length;
    const models = new Map<string, { name: string; tokens: number }>();
    const engines = new Map<string, number>();
    for (const entry of entries) {
      if (entry.index < first || entry.tokens <= 0) continue;
      engines.set(entry.engineId, (engines.get(entry.engineId) ?? 0) + entry.tokens);
      if (entry.engineId === AUXILIARY_SLICE) continue;
      const model = models.get(entry.modelKey) ?? { name: entry.name, tokens: 0 };
      model.tokens += entry.tokens;
      models.set(entry.modelKey, model);
    }
    const auxiliary = (engines.get(AUXILIARY_SLICE) ?? 0) > 0 ? [{ id: AUXILIARY_SLICE, color: AUXILIARY_COLOR }] : [];
    const ranked = [...models.entries()].sort((a, b) => b[1].tokens - a[1].tokens || a[0].localeCompare(b[0]));
    const top = ranked.slice(0, CHART_MODELS);
    const modelSlices: MenubarUsageSliceInput[] = top.map(([key, model], rank) => ({ id: modelSliceId(key), name: model.name, color: MODEL_COLORS[rank] }));
    if (ranked.length > top.length) modelSlices.push({ id: OTHER_SLICE, color: OTHER_COLOR });
    modelSlices.push(...auxiliary);
    const modelColumn = new Map(top.map(([key], rank) => [key, rank]));
    result.models[window] = split(modelSlices, first, length, (entry) =>
      entry.engineId === AUXILIARY_SLICE ? modelSlices.length - 1 : modelColumn.get(entry.modelKey) ?? top.length);
    const engineSlices: MenubarUsageSliceInput[] = [
      ...BUILT_IN_ENGINES,
      ...pluginEngines.filter((engine) => (engines.get(engine.id) ?? 0) > 0),
      ...auxiliary,
    ];
    const engineColumn = new Map(engineSlices.map((slice, at) => [slice.id, at]));
    result.engines[window] = split(engineSlices, first, length, (entry) => engineColumn.get(entry.engineId) ?? -1);
  }
  return result;
}

const SERIES_MODELS = 5;
const SERIES_DAYS = 30;
const MAX_OTHER_MODEL_TOTALS = 100;

function modelSeries(
  payload: UsageHistoryPayload,
  indexOfDay: Map<string, number>,
  dayCount: number,
  label: (row: UsageHistoryPayload['modelDaily'][number]) => string,
): MenubarModelSeries {
  type Entry = { harness: MenubarHarness | 'auxiliary'; money: number[]; tokens: number[]; recent: number };
  const byModel = new Map<string, Entry & { name: string }>();
  for (const row of payload.modelDaily) {
    const index = indexOfDay.get(row.day);
    if (index === undefined) continue;
    const name = label(row);
    const key = usageModelIdentity(row.model);
    const entry = byModel.get(key)
      ?? { name, harness: row.agentKind === 'auxiliary' ? 'auxiliary' : harnessOf(row.agentKind), money: new Array<number>(dayCount).fill(0), tokens: new Array<number>(dayCount).fill(0), recent: 0 };
    const tokens = finite(row.tokens);
    entry.money[index] += finite(row.money?.amount);
    entry.tokens[index] += tokens;
    if (dayCount - 1 - index < SERIES_DAYS) entry.recent += tokens;
    byModel.set(key, entry);
  }
  const ranked = [...byModel.entries()].filter(([, entry]) => entry.recent > 0).sort((a, b) => b[1].recent - a[1].recent);
  const top = ranked.slice(0, SERIES_MODELS).map(([, entry]) => entry);
  const rest = ranked.slice(SERIES_MODELS).map(([, entry]) => entry);
  const split = (pick: (entry: Entry) => number[]) => Array.from({ length: dayCount }, (_, day) => [
    ...top.map((entry) => pick(entry)[day]),
    rest.reduce((sum, entry) => sum + pick(entry)[day], 0),
  ]);
  return {
    models: top.map(({ name, harness }) => ({ name, harness })),
    otherModelTokens: rest.slice(0, MAX_OTHER_MODEL_TOTALS).map(({ name, recent }) => ({ name, tokens: recent })),
    daily: split((entry) => entry.money),
    tokens: split((entry) => entry.tokens),
  };
}

function devicesOf(payload: UsageHistoryPayload | null, selfName: string): MenubarUsageScopeInput['devices'] {
  const devices = payload?.devices ?? [];
  if (devices.length === 0) return [{ name: selfName, isSelf: true, syncedAtMs: null }];
  return devices.map((device) => ({
    name: device.isSelf ? selfName || device.name : device.name,
    isSelf: device.isSelf,
    syncedAtMs: device.syncedAt,
  }));
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

type Safe = <T>(scope: string, read: () => Promise<T>, fallback: T) => Promise<T>;

async function collectTasks(
  deps: MenubarCollectDeps,
  usage: UsageHistoryPayload | null,
  today: string,
  safe: Safe,
): Promise<MenubarTaskInput[]> {
  const tokensBySession = new Map<string, number>();
  const conversationTokensBySession = new Map<string, number>();
  for (const row of usage?.taskDaily ?? []) {
    if (row.day !== today) continue;
    const [device, ...rest] = row.taskKey.split(':');
    if (device !== 'local') continue;
    const sessionId = rest.join(':');
    tokensBySession.set(sessionId, (tokensBySession.get(sessionId) ?? 0) + finite(row.tokens));
    conversationTokensBySession.set(sessionId, (conversationTokensBySession.get(sessionId) ?? 0)
      + Math.max(0, finite(row.tokens) - finite(row.auxiliaryTokens)));
  }
  const meta = new Map((usage?.tasks ?? []).filter((task) => task.deviceId === 'local').map((task) => [task.sessionId, task]));
  const rates = new Map<string, { money: number; tokens: number; harness: MenubarHarness }>();
  const acpRates = new Map<string, { money: number; tokens: number; harness: MenubarHarness }>();
  for (const row of usage?.modelDaily ?? []) {
    if (row.agentKind === 'auxiliary') continue;
    if (row.day !== today) continue;
    const model = usageModelIdentity(row.model);
    if (row.agentKind === 'acp') {
      if (!row.acpHasEstimate || row.acpMissingPrice) continue;
      const acpKey = JSON.stringify([usageEngineKey('acp', row.providerId), model]);
      const acpRate = acpRates.get(acpKey) ?? { money: 0, tokens: 0, harness: 'acp' };
      acpRate.money += finite(row.money?.amount);
      acpRate.tokens += finite(row.tokens);
      acpRates.set(acpKey, acpRate);
      continue;
    }
    const rate = rates.get(model) ?? { money: 0, tokens: 0, harness: harnessOf(row.agentKind) };
    rate.money += finite(row.money?.amount);
    rate.tokens += finite(row.tokens);
    rates.set(model, rate);
  }
  const resolveModel = usageModelResolver();

  const activities = new Map(deps.activities().map((activity) => [activity.sessionId, activity]));
  const ids = new Set(tokensBySession.keys());
  for (const [sessionId, activity] of activities) {
    if (isSessionActivityRunning(activity)) ids.add(sessionId);
  }
  const ranked = [...ids]
    .filter((sessionId) => CINDY_MAKE_ENABLED || !isCindyMakeSource(meta.get(sessionId)?.source))
    .sort((a, b) => {
      const runningA = activities.get(a) && isSessionActivityRunning(activities.get(a)!) ? 1 : 0;
      const runningB = activities.get(b) && isSessionActivityRunning(activities.get(b)!) ? 1 : 0;
      return runningB - runningA || (tokensBySession.get(b) ?? 0) - (tokensBySession.get(a) ?? 0);
    });

  const rows: MenubarTaskInput[] = [];
  for (let offset = 0; offset < ranked.length && rows.length < MAX_TASK_ROWS; offset += MAX_TASK_ROWS) {
    const batch = await Promise.all(
      ranked.slice(offset, offset + MAX_TASK_ROWS).map(async (sessionId): Promise<MenubarTaskInput | null> => {
        const row = await safe(`session:${sessionId}`, () => deps.sessionRow(sessionId), null);
        if (!CINDY_MAKE_ENABLED && isCindyMakeSource(row?.source)) return null;
        const info = meta.get(sessionId);
        const activity = activities.get(sessionId);
        const model = info?.model || row?.model || '';
        const title = row?.title?.trim() || info?.title?.trim() || '';
        if (!title && !model) return null;
        const tokens = tokensBySession.get(sessionId) ?? 0;
        const providerId = row?.providerId ?? info?.providerId ?? null;
        const identity = resolveModel(model);
        const nonAcpRate = rates.get(identity.model);
        const acpRate = acpRates.get(JSON.stringify([usageEngineKey('acp', providerId ?? undefined), identity.model]));
        const inferredAgent = row?.agentKind ?? (providerId?.startsWith('acp-plugin:') ? 'acp' : undefined);
        const harness = harnessOf(inferredAgent ?? nonAcpRate?.harness ?? acpRate?.harness);
        const rate = harness === 'acp' ? acpRate : nonAcpRate;
        const running = activity ? isSessionActivityRunning(activity) : false;
        return {
          sessionId,
          title,
          harness,
          model: info?.modelLabel ?? identity.modelLabel ?? (model ? formatModelShort(model) : ''),
          tokensToday: tokens,
          valueToday: rate && rate.tokens > 0 ? ((conversationTokensBySession.get(sessionId) ?? 0) * rate.money) / rate.tokens : 0,
          contextPercent: info && info.contextWindow > 0 ? clampPercent((info.contextTokens / info.contextWindow) * 100) : null,
          running,
          startedAtMs: running ? (activity?.startedAtMs ?? null) : null,
          lastActiveAtMs: activity?.lastActivityAtMs ?? info?.lastActiveAt ?? deps.nowMs,
          providerId: row?.providerId ?? null,
          routeModel: model || null,
          routeAgentKind: row?.agentKind ?? null,
        };
      }),
    );
    rows.push(...batch.filter((row): row is MenubarTaskInput => row !== null));
  }
  return rows.slice(0, MAX_TASK_ROWS);
}

export function kimiSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const snapshot = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'kimi-coding-quota' ? result.snapshot : null;
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'kimi',
    logoSvg: providerLogo(provider.id, provider.name, provider.routing, provider.logoKind), brand: provider.name || 'Kimi Code', account: null, plan: null,
    windows: snapshot?.windows.filter(w => w.resetsAt === null || w.resetsAt > nowMs).map(w => ({
      kind: w.id === 'limit_5h' ? 'session' : w.id === 'limit_7d' ? 'week' : 'period',
      label: w.id, usedPercent: w.usedPercent, resetsAtMs: w.resetsAt,
      windowMinutes: kimiUsageWindowMinutes(w.id) ?? 0,
    })) ?? [],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: snapshot?.fetchedAt ?? null,
  };
}

export function opencodeGoSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const snapshot = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'opencode-go-quota' ? result.snapshot : null;
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'opencode-go',
    logoSvg: familyLogo('opencode-go'), brand: provider.name || 'OpenCode Go', account: null, plan: null,
    windows: snapshot?.windows.filter(w => w.resetsAt === null || w.resetsAt > nowMs).map(w => ({
      kind: w.id === 'rolling' ? 'session' : w.id === 'weekly' ? 'week' : 'period',
      label: w.id, usedPercent: w.usedPercent, resetsAtMs: w.resetsAt,
      windowMinutes: opencodeGoUsageWindowMinutes(w.id) ?? 0,
    })) ?? [],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: snapshot?.fetchedAt ?? null,
  };
}

function currentZhipuQuota(source: MenubarSubscriptionInput, now: number): MenubarSubscriptionInput {
  const windows = source.windows.filter(window => window.resetsAtMs === null || window.resetsAtMs > now);
  return { ...source, windows, updatedAtMs: windows.length ? source.updatedAtMs : null,
    ...(!windows.length && source.windows.length ? { quotaReadStatus: 'stale' as const } : {}) };
}

export function zhipuSource(provider: ProviderView, result: ProviderAccountUsageResult | null): MenubarSubscriptionInput {
  const snapshot = result?.status === 'ready' && !result.stale
    && result.snapshot.kind === 'zhipu-coding-plan-quota' && !result.snapshot.noPlan ? result.snapshot : null;
  const windows: MenubarWindowInput[] = [];
  if (snapshot?.fiveHour) {
    windows.push({
      kind: 'session', usedPercent: snapshot.fiveHour.usedPercent,
      resetsAtMs: snapshot.fiveHour.resetsAt, windowMinutes: FIVE_HOUR_MINUTES,
    });
  }
  if (snapshot?.weekly) {
    windows.push({
      kind: 'week', usedPercent: snapshot.weekly.usedPercent,
      resetsAtMs: snapshot.weekly.resetsAt, windowMinutes: WEEK_MINUTES,
    });
  }
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'zhipu',
    logoSvg: providerLogo(provider.id, provider.name, provider.routing, provider.logoKind), brand: provider.name || 'GLM Coding Plan',
    account: null, plan: snapshot?.level?.toUpperCase() || null,
    windows, credits: null, creditsUnlimited: false, prepaidUsd: null,
    updatedAtMs: windows.length > 0 ? snapshot?.fetchedAt ?? null : null,
  };
}

function pluginBrand(
  declared: string | undefined,
  fallback: string,
  identities: readonly (string | undefined | null)[] = [],
): string {
  const raw = declared?.trim() ?? '';
  if (raw) {
    const base = pluginEngineContainerName({ name: raw }, identities);
    if (base && (base !== raw || !base.includes('@'))) return base;
  }
  return fallback.includes('@') ? '' : fallback;
}

function signedInPluginAccounts(pool: SubscriptionPoolView): number {
  return pool.accounts.filter(account =>
    !account.paused && (account.status === 'ready' || account.status === 'limited')).length;
}

function pluginEngineQuotaView(
  engine: PluginEngineView, base: PluginEngineView | undefined, familyActive: number,
): PluginEngineView {
  if (!base || engine.declaredName) return engine;
  return {
    ...engine,
    name: familyActive !== 1 && base.declaredName && base.name.includes('@') ? base.declaredName : base.name,
    ...(familyActive === 1 && base.declaredName ? { declaredName: base.declaredName } : {}),
  };
}
export function pluginEnginePoolRoutingAccounts(
  engine: PluginEngineView,
  pool: SubscriptionPoolView,
  nowMs: number,
  scopeKey = 'local',
): QuotaRoutingPoolAccount[] {
  if (pool.providerId !== engine.providerId) return [];
  return pool.accounts.map((account) => {
    const signedIn = !account.paused && (account.status === 'ready' || account.status === 'limited');
    const usage = signedIn ? routableHarnessUsage(parseGhostHarnessUsage(account.usage?.plugin)) : null;
    const source = usage ? pluginEngineSource(engine, usage, nowMs, scopeKey) : null;
    const coolingScopes = signedIn ? normalizeCoolingScopes(account.coolingScopes, nowMs) : undefined;
    return {
      id: account.id,
      paused: account.paused,
      status: account.status,
      windows: source?.windows ?? [],
      ...(source?.balances?.length ? { balances: source.balances } : {}),
      ...(coolingScopes ? { coolingScopes } : {}),
    };
  });
}

export function pluginEnginePoolSources(
  engine: PluginEngineView, pool: SubscriptionPoolView, nowMs: number, scopeKey = 'local',
  readLocalModels?: (accountId: string) => readonly string[],
  baseBrand?: string,
  staleProviderIds?: Set<string>,
): MenubarSubscriptionInput[] {
  if (pool.providerId !== engine.providerId) return [];
  const baseKey = engine.accountProviderOf ?? engine.key;
  const baseId = pluginEngineProviderId(baseKey);
  const active = pool.accounts.filter(account =>
    !account.paused && (account.status === 'ready' || account.status === 'limited'));
  const customEngineName = engine.declaredName ? engine.name.trim() : '';
  const anchoredBrand = baseBrand?.trim() || (!engine.accountProviderOf ? engine.declaredName?.trim() : '') || '';
  const poolIdentities = pool.accounts.flatMap(account => [
    typeof account.signedInIdentity === 'string' ? account.signedInIdentity : null,
    typeof account.identity === 'string' ? account.identity : null,
  ]);
  return pool.accounts.flatMap(account => {
    if (account.paused || (account.status !== 'ready' && account.status !== 'limited')) return [];
    const usage = parseGhostHarnessUsage(account.usage?.plugin);
    if (!usage) return [];
    const source = pluginEngineSource(engine, usage, nowMs, scopeKey);
    if (!source.windows.length && !source.balances?.length) {
      if (source.quotaReadStatus === 'stale') staleProviderIds?.add(engine.providerId);
      return [];
    }
    const accountLabel = typeof account.label === 'string' ? account.label.trim() : '';
    const label = accountLabel || (active.length === 1 ? customEngineName : '');
    const identities = [
      typeof account.signedInIdentity === 'string' ? account.signedInIdentity : null,
      typeof account.identity === 'string' ? account.identity : null,
      ...poolIdentities,
    ];
    const brand = customEngineName.includes('@')
      ? (anchoredBrand || pluginBrand(engine.declaredName, source.brand, identities))
      : source.brand;
    const focusModels = readLocalModels?.(account.id);
    return [{
      ...source,
      localPoolAccountId: account.id,
      id: account.id === 'default' ? baseId : `${baseId}:account:${account.id}`,
      brand,
      account: typeof account.identity === 'string' ? account.identity.trim() || null : null,
      ...(customEngineName ? { providerName: customEngineName } : {}),
      ...(label ? { label } : {}),
      plan: typeof account.plan === 'string' ? account.plan : null,
      accountKeys: [`plugin:account:${scopeKey}:${baseKey}:${account.id}`],
      pooled: true,
      consuming: account.running > 0,
      ...(account.capacity?.length ? { capacity: account.capacity } : {}),
      ...(focusModels?.length ? { focusModels: pluginQuotaModelRefs(engine, focusModels) } : {}),
    }];
  });
}

export function pluginEngineUsageWindows(
  usage: GhostHarnessUsage | null | undefined,
  nowMs: number,
  options?: { includeExpired?: boolean },
): MenubarWindowInput[] {
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(usage?.windows);
  return (usage?.windows ?? [])
    .filter((row) => !hasResolvedModelScopes || row.models?.length !== 0)
    .filter((row) => row.resetsAt === undefined || row.resetsAt > nowMs || (options?.includeExpired && Number.isFinite(row.resetsAt)))
    .map((row) => {
      const classified = pluginQuotaWindowKind(row);
      return {
        kind: classified === 'other' ? 'custom' : classified,
        label: row.label,
        displayLabel: row.label,
        ...(row.models !== undefined ? { models: row.models } : {}),
        usedPercent: clampPercent(100 - row.remainingPercent),
        resetsAtMs: row.resetsAt ?? null,
        windowMinutes: row.windowMinutes ?? 0,
      };
    });
}

export function pluginEngineSource(
  engine: Pick<PluginEngineView, 'key' | 'providerId' | 'name'> & Partial<Pick<PluginEngineView, 'ghostId'>>,
  usage: GhostHarnessUsage | null,
  nowMs: number,
  scopeKey = 'local',
): MenubarSubscriptionInput {
  const windows = pluginEngineUsageWindows(usage, nowMs);
  const balances = (usage?.balances ?? []).flatMap((row) => {
    const amount = Number(row.amount);
    return Number.isFinite(amount) ? [{ currency: row.currency, amount }] : [];
  });
  return {
    kind: 'subscription',
    id: engine.providerId,
    providerId: engine.providerId,
    family: 'plugin',
    logoSvg: isAntigravityEngine(engine)
      ? logoForKind('google', engine.name) : monogramLogo(engine.name),
    brand: engine.name,
    account: null,
    plan: null,
    windows,
    ...(usage?.windowsTruncated ? { windowsTruncated: true as const } : {}),
    ...(balances.length > 0 ? { balances } : {}),
    ...(!windows.length && !balances.length && usage?.windows?.length ? { quotaReadStatus: 'stale' as const } : {}),
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: windows.length > 0 || balances.length > 0 ? usage?.updatedAt ?? null : null,
    accountKeys: [`plugin:engine:${scopeKey}:${engine.key}`],
  };
}

function qianfanPersonalSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput | null {
  if (result?.status !== 'ready' || result.stale || result.snapshot.kind !== 'qianfan-personal-quota') return null;
  const quota = result.snapshot;
  if (quota.expiresAt <= nowMs) return null;
  const mixed = Object.values(provider.routing).some(route => route && !route.disabled && !isQianfanPersonalUsageRoute(route));
  return {
    kind: 'subscription', id: mixed ? `qianfan-personal:${provider.id}` : provider.id, providerId: provider.id, family: 'qianfan-personal',
    logoSvg: familyLogo('qianfan-personal'), brand: 'Baidu Qianfan Token Plan', account: null, plan: null,
    windows: [{ kind: 'period', label: 'plan_cycle', usedPercent: 100 * (quota.used / quota.total),
      resetsAtMs: null, expiresAtMs: quota.expiresAt, windowMinutes: 0,
      allowance: { remaining: quota.total - quota.used, total: quota.total, unit: quota.unit } }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: quota.fetchedAt,
  };
}

export function bailianPersonalSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput | null {
  if (result?.status !== 'ready' || result.stale || result.snapshot.kind !== 'bailian-personal-quota') return null;
  const quota = result.snapshot;
  if (quota.resetsAt !== null && quota.resetsAt <= nowMs) return null;
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'bailian-personal',
    logoSvg: familyLogo('bailian-personal'), brand: 'Bailian Token Plan', label: provider.name, account: null, plan: null,
    windows: [{ kind: 'period', label: 'monthly', usedPercent: quota.usedPercent, resetsAtMs: quota.resetsAt, windowMinutes: 0 }],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: quota.fetchedAt,
  };
}

function bailianCodingSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput | null {
  if (result?.status !== 'ready' || result.stale || result.snapshot.kind !== 'bailian-coding-quota') return null;
  const quota = result.snapshot;
  const windows: MenubarSubscriptionInput['windows'] = quota.windows
    .filter(window => window.resetsAt === null || window.resetsAt > nowMs)
    .map(window => ({
      kind: window.id === 'per5Hour' ? 'session' : window.id === 'perWeek' ? 'week' : 'period',
      label: window.id === 'perBillMonth' ? 'monthly' : undefined,
      usedPercent: 100 * (1 - window.remaining / window.total),
      resetsAtMs: window.resetsAt,
      windowMinutes: window.id === 'per5Hour' ? 300 : window.id === 'perWeek' ? 10080 : 0,
    }));
  return windows.length ? {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'bailian-coding',
    logoSvg: providerLogo('aliyun-bailian-coding', provider.name), brand: 'Bailian Coding Plan', account: null, plan: quota.level,
    windows, credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: quota.fetchedAt,
  } : null;
}

function commandCodeSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const snapshot = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'command-code-quota' ? result.snapshot : null;
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'command-code',
    logoSvg: providerLogo(provider.id, provider.name, provider.routing, provider.logoKind), brand: provider.name, account: null, plan: snapshot?.planId ?? null,
    windows: snapshot?.windows.filter(w => w.resetsAt === null || w.resetsAt > nowMs).map(w => ({
      kind: w.id === 'fiveHour' ? 'session' : w.id === 'weekly' ? 'week' : 'period',
      label: w.id, usedPercent: w.usedPercent, resetsAtMs: w.resetsAt,
      windowMinutes: w.id === 'fiveHour' ? FIVE_HOUR_MINUTES : w.id === 'weekly' ? WEEK_MINUTES : 30 * 24 * 60,
    })) ?? [],
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: snapshot?.fetchedAt ?? null,
  };
}

export function stepFunPlanSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const snapshot = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'stepfun-plan-quota' ? result.snapshot : null;
  const buckets = currentStepFunPlanBuckets(snapshot, nowMs);
  const occurrences = new Map<string, number>();
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'stepfun-plan',
    logoSvg: familyLogo('stepfun-plan'), brand: provider.name || 'Step Plan', account: null, plan: null,
    windows: buckets.map((bucket): MenubarWindowInput => {
      const remaining = Number(bucket.remaining);
      const total = Number(bucket.total);
      const allowance = Number.isSafeInteger(remaining) && Number.isSafeInteger(total)
        ? { unit: 'credits' as const, remaining, total } : undefined;
      const span = JSON.stringify([bucket.total, bucket.resetsAt, bucket.expiresAt]);
      const occurrence = occurrences.get(span) ?? 0;
      occurrences.set(span, occurrence + 1);
      return {
        kind: 'custom', label: 'Step Plan', usedPercent: bucket.usedPercent,
        resetsAtMs: bucket.resetsAt, expiresAtMs: bucket.expiresAt, windowMinutes: 0,
        bucketRef: `${span}:${occurrence}`,
        ...(allowance ? { allowance } : {}),
      };
    }),
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: snapshot?.fetchedAt ?? null,
  };
}

export function copilotSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const raw = result?.status === 'ready' && result.snapshot.kind === 'copilot-quota' ? result.snapshot : null;
  const active = currentCopilotUsage(result?.status === 'ready' && !result.stale ? raw : null, nowMs);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'copilot',
    logoSvg: providerLogo('github-copilot', 'GitHub Copilot', provider.routing),
    brand: provider.name || 'GitHub Copilot',
    account: null,
    plan: raw?.plan.replace(/[_-]/g, ' ') ?? null,
    ...(active ? { quotaFacts: {
      ...(active.state === 'unlimited' ? { unlimited: true, unlimitedResetsAtMs: active.resetsAt } : {}),
      ...(active.unit && active.remaining !== null ? { balances: [{
        currency: active.unit, remaining: active.remaining,
        total: active.used === null ? null : active.used + active.remaining, resetsAt: active.resetsAt,
      }] } : {}),
    } } : {}),
    windows: active?.percentRemaining == null ? [] : [{
      kind: 'period',
      label: 'plan_cycle',
      usedPercent: 100 - active.percentRemaining,
      resetsAtMs: active.resetsAt,
      windowMinutes: 0,
    }],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: raw?.fetchedAt ?? null,
  };
}

export function mimoTokenPlanSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const raw = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'mimo-token-plan-quota' ? result.snapshot : null;
  const active = currentMimoTokenPlanSnapshot(raw, nowMs);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'mimo-token-plan',
    logoSvg: providerLogo(provider.id, provider.name, provider.routing, provider.logoKind),
    brand: provider.name || 'MiMo Token Plan',
    account: null,
    plan: active?.planCode ? active.planCode.toUpperCase() : null,
    ...(active ? { quotaFacts: {
      ...(active.periodStartAt !== null && active.resetsAt !== null && active.resetsAt > active.periodStartAt
        ? { windowMinutes: (active.resetsAt - active.periodStartAt) / 60000 } : {}),
      balances: [{ currency: 'credits', remaining: active.remainingCredits, total: active.totalCredits, resetsAt: active.resetsAt }],
    } } : {}),
    windows: active
      ? [{
          kind: 'period',
          label: 'plan_cycle',
          usedPercent: active.usedPercent,
          resetsAtMs: active.resetsAt,
          windowMinutes: 0,
        }]
      : [],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: active?.fetchedAt ?? null,
  };
}
