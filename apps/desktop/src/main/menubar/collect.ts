import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import { currentCopilotUsage } from '../../shared/copilotUsage.js';
import { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { isDedicatedBailianCodingUsageConnection } from '../../shared/bailianCodingUsage.js';
import { isDisplayOnlyQuota } from './snapshot.js';
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { currentMimoTokenPlanSnapshot } from '../../shared/mimoTokenPlanUsage.js';
import { currentStepFunPlanBuckets } from '../../shared/stepFunPlanUsage.js';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, type ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from '@cindy/maker-shared/subscription-usage';
import { codexAccountDisplayKey } from '../maker-host/codex-auth-identity.js';
import { kimiUsageWindowMinutes } from '../../shared/kimiCodingUsage.js';
import { opencodeGoUsageWindowMinutes } from '../../shared/opencodeGoUsage.js';
/**
 * Turns Cindy's existing usage readers into the menu bar builder's inputs.
 *
 * Every reader is injected so this stays a pure mapping: `service.ts` passes the real
 * cached-first readers (no credential reads happen here) and tests pass fixtures. A reader
 * that fails only drops its own source; the rest of the panel still renders.
 */

import { parseGhostHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import { isCodexBucketStale, matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import type {
  ClaudeSubscriptionUsageSnapshot,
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
import { isGeneratedSubscriptionProviderName } from '../../shared/subscriptionProviderName.js';
import { pluginQuotaWindowKind, type PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import { usageEngineKey } from '../../shared/usagePluginEngine.js';
import { formatModelShort, usageModelIdentity } from '../../shared/usageModelLabel.js';
import type { CodexAccountUsagePayload, RateLimitSnapshot, RateLimitWindow } from '../usageBroadcaster.js';
import type { UsageHistoryPayload } from '../usage/usageHistory.js';
import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { usageModelResolver } from '../usage/usageModelCatalog.js';
import { ANTIGRAVITY_LOGO, familyLogo, logoForKind, MENUBAR_CINDY_LOGO, monogramLogo, providerLogo } from './logos.js';
import { menubarRouteInputs, type MenubarRouteInput } from './routing.js';
import {
  topModels,
  type MenubarBalanceInput,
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
/** Tasks beyond this are summarized as "N more"; the list stays cheap to build. */
const MAX_TASK_ROWS = 30;
const HARNESSES: readonly MenubarHarness[] = ['claude-code', 'codex', 'pi'];

export interface MenubarBalanceReading {
  available: number;
  /** Sum of pool totals when the server reports them all. */
  fullAmount: number | null;
  burnPerDay: number | null;
  observedAtMs: number | null;
  currency: 'USD' | 'CNY';
  /** Set for a period quota (organization or gateway key) rather than a wallet. */
  quota: MenubarQuotaPeriod | null;
  pools?: MenubarWalletPools | null;
  promoExpiry?: { amount: number; expiresAtMs: number } | null;
}

export interface MenubarSessionRow {
  title: string | null;
  model: string | null;
  agentKind: string | null;
  source?: string | null;
  /** Provider the session sends to; marks the source a running task is drawing on. */
  providerId?: string | null;
}

export interface MenubarCollectDeps {
  now?: () => number;
  nowMs: number;
  listProviders(): Promise<ProviderView[]>;
  /** Null means the provider still uses the original single-account reader. */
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
  /** Codex resets left on a local account; absent in tests that do not cover them. */
  readCodexResets?(providerId: string): Promise<MenubarResetCredits | null>;
  /** Installed plugin engines on this computer; absent in tests that do not cover them. */
  listPluginEngines?(): Promise<readonly PluginEngineView[]> | readonly PluginEngineView[];
  readPluginEnginePool?(providerId: string): Promise<SubscriptionPoolView>;
  /** Models of the local execution leases for this exact account, not aggregate token history. */
  readLocalPluginAccountQuotaModels?(engineKey: string, accountId: string, nowMs: number): readonly string[];
  /** Local API-equivalent capacity estimates for a single-account (non-pooled) local source. */
  readSubscriptionCapacity?(source: MenubarSubscriptionInput, nowMs: number): readonly SubscriptionCapacityEstimate[];
  /** Reads one plugin engine's current account usage; null when unreadable or empty. */
  readPluginEngineUsage?(key: string, providerId: string): Promise<GhostHarnessUsage | null>;
  /** Subscriptions on the user's other computers, already read and mapped. */
  readRemoteSubscriptions?(): Promise<MenubarSubscriptionInput[]>;
  /** Effective smart-routing config (merged providers expanded); absent or null keeps the flat view. */
  readRoutes?(): Promise<ModelGroupsConfig | null> | ModelGroupsConfig | null;
  /** Full per-account pool summaries on the user's other computers (routing metadata, not rendered in menubar). */
  readRemoteRoutingPools?(): Promise<QuotaRoutingPoolSummary[]> | QuotaRoutingPoolSummary[];
  /** Null when the account has no Cindy balance (organization accounts, signed out). */
  readBalance(): Promise<MenubarBalanceReading | null>;
  readUsage(scope: MenubarUsageScope): Promise<UsageHistoryPayload | null>;
  activities(): readonly SessionActivitySnapshot[];
  sessionRow(sessionId: string): Promise<MenubarSessionRow | null>;
  /** Display name of this computer for the usage footnote. */
  selfDeviceName: string;
  onError?(scope: string, error: unknown): void;
}

export interface MenubarCollected {
  sources: MenubarSourceInput[];
  /** Merged providers and custom routes for the routing tree; empty when the user has none. */
  routes?: MenubarRouteInput[];
  tasks: MenubarTaskInput[];
  usage: MenubarUsageInput;
  updatedAtMs: number | null;
  /** Pre-deduplication subscription readings and full per-account pool summaries for Smart Routing. */
  routing?: QuotaRoutingSnapshot;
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
  let hasBailianPersonalSource = false;
  const subscriptionReads = providers.map(async (provider): Promise<MenubarSourceInput | MenubarSourceInput[] | null> => {
    if (!provider.connected || provider.suspended || provider.removed) return null;
    // Migrated routes remain addressable for old tasks, but are now displayed by the pool.
    if (provider.subscriptionPoolAlias && deps.readSubscriptionPool) return null;
    if ((isSubscriptionProvider(provider.id) || provider.subscriptionPool || provider.subscriptionAccountPool) && deps.readSubscriptionPool) {
      const providerId = provider.id;
      const pool = await safe<SubscriptionPoolView | null | false>(`pool:${providerId}`, () => deps.readSubscriptionPool!(providerId), false);
      // A failed pool read must not substitute the CLI default's identity or quota.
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
          const source = { ...project(provider, result, deps.nowMs), routingAgent: agent };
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
    const qianfan = canReadQianfan
      ? qianfanPersonalSource(provider, await safe(`qianfan-personal:${provider.id}`, () => deps.readQianfanPersonal!(provider.id), null), deps.nowMs)
      : null;
    const withQianfan = (source: MenubarSubscriptionInput | null) =>
      source && qianfan ? [source, qianfan] : source ?? qianfan;
    if (displayedPlan?.family === 'stepfun-plan') return withQianfan(displayedPlan);
    if (deps.readBailianCoding && provider.source === 'user' && provider.auth.method === 'apiKey'
      && isDedicatedBailianCodingUsageConnection(Object.values(provider.routing))) {
      const result = await safe(`bailian-coding:${provider.id}`, () => deps.readBailianCoding!(provider.id), null);
      const source = bailianCodingSource(provider, result, deps.nowMs);
      if (source) return withQianfan(source);
    }
    const bailianPersonalAgent = deps.readBailianPersonal && provider.source === 'user' && provider.auth.method === 'apiKey'
      ? PROVIDER_ACCOUNT_USAGE_AGENTS.find(agent => isBailianPersonalUsageRoute(provider.routing?.[agent]))
      : undefined;
    if (bailianPersonalAgent) {
      if (hasBailianPersonalSource) return withQianfan(displayedPlan ?? null);
      hasBailianPersonalSource = true;
      const result = await safe('bailian-personal', () => deps.readBailianPersonal!(provider.id, bailianPersonalAgent), null);
      return withQianfan(bailianPersonalSource(provider, result, deps.nowMs) ?? displayedPlan ?? null);
    }
    if (displayedPlan || qianfan) return withQianfan(displayedPlan ?? null);
    const kind = providerUsageReaderSource(provider);
    // A Codex account waiting to be reconnected stays in the list without numbers instead
    // of falling into the hidden pay-as-you-go group.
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
  const pluginEngineReads = pluginEngines.map(async (engine): Promise<MenubarSubscriptionInput[]> => {
    if (engine.suspended || engine.availability.state === 'unavailable' || !engine.reportsUsage) return [];
    if (engine.accounts?.methods.length) {
      const pool = await safe(`plugin-pool:${engine.key}`, async () => deps.readPluginEnginePool?.(engine.providerId), null);
      if (!pool) return [];
      const base = engine.accountProviderOf && pluginEngines.find(view => view.key === engine.accountProviderOf);
      const displayEngine = base ? { ...engine, name: base.name } : engine;
      localPools.push({ providerId: engine.providerId, accounts: pluginEnginePoolRoutingAccounts(displayEngine, pool, deps.nowMs) });
      // A detached provider's generated name can contain its literal login. Only the
      // account field goes through the panel and widget's privacy mask.
      return pluginEnginePoolSources(
        displayEngine,
        pool, deps.nowMs, 'local',
        accountId => deps.readLocalPluginAccountQuotaModels?.(engine.accountProviderOf ?? engine.key, accountId, deps.nowMs) ?? [],
      );
    }
    const usage = await safe(`plugin:${engine.key}`, async () => deps.readPluginEngineUsage?.(engine.key, engine.providerId), null);
    return usage ? [pluginEngineSource(engine, usage, deps.nowMs)] : [];
  });
  for (const source of [...(await Promise.all(subscriptionReads)).flat(), ...(await Promise.all(pluginEngineReads)).flat()]) {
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
    // A GLM or MiMo window may have reset while another provider or task was still loading.
    if (source.kind === 'subscription' && (source.family === 'zhipu' || source.family === 'mimo-token-plan')) {
      Object.assign(source, currentZhipuQuota(source, collectedAt));
    }
    if (consuming.has(source.id) && !(source.kind === 'subscription' && (source.pooled || isDisplayOnlyQuota(source.family)))) source.consuming = true;
  }
  const routingSubscriptions: MenubarSubscriptionInput[] = [
    ...sources.filter((source): source is MenubarSubscriptionInput =>
      source.kind === 'subscription' && !source.routingAgent && !isDisplayOnlyQuota(source.family)),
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
    ? menubarRouteInputs(routeConfig, { providers, pluginEngines, modelName: (id) => modelNames.get(usageModelIdentity(id)) ?? null })
    : [];
  return {
    sources,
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

/** Nothing read: the inputs behind the sign-in gate. */
export function emptyMenubarInputs(nowMs: number, selfDeviceName: string): MenubarCollected {
  const days = dayKeysEndingAt(localDayKey(nowMs), MENUBAR_USAGE_DAYS);
  const self = [{ name: selfDeviceName, isSelf: true, syncedAtMs: null }];
  return {
    sources: [],
    tasks: [],
    usage: { days, scopes: { local: emptyScope(days, self), all: emptyScope(days, self) } },
    updatedAtMs: null,
  };
}

// ── Sources ──────────────────────────────────────────────────────────────────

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

// ── Accounts on other computers ──────────────────────────────────────────────

/** A reset this close (and usage this close) means two readings describe the same window. */
const SAME_RESET_TOLERANCE_MS = 2 * 60_000;
const SAME_USAGE_TOLERANCE = 3;

/** Key kind before the value: "codex:id", "claude:fp", "claude:identity". */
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

/**
 * Whether two readings are one account. The same kind of key with different values rules it out
 * (a ChatGPT workspace id can be shared by two people, their emails cannot); otherwise a shared
 * key decides it; with nothing to compare, identical reset times do, since the service sets a
 * window's reset per account.
 */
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
  // One email can belong to several ChatGPT workspaces. Pool DTOs from older
  // hosts have no workspace ID, so keep those entries separate rather than
  // hiding a quota or assigning one workspace's running marker to another.
  if (a.family === 'codex' && (a.pooled || b.pooled) &&
      !left.some(key => (key.startsWith('codex:id:') || key.startsWith('codex:verified:')) && right.includes(key))) return false;
  if (left.some((key) => right.includes(key))) return true;
  // Pool entries are known distinct accounts; similar windows alone cannot identify them.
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
      // The kept source starts tasks on its own provider; a name chosen for another provider would
      // label that action wrongly, so names only carry over within the same provider.
      if (source.providerId === duplicate.providerId) {
        if (!duplicate.label && source.label) duplicate.label = source.label;
        if (!duplicate.providerName && source.providerName) duplicate.providerName = source.providerName;
      }
    }
  }
  return kept;
}

/**
 * Accounts on other computers that are not already listed. The same account signed in on this
 * computer and on others is one source: this computer's reading wins, then the freshest remote
 * one. Remote accounts without a reading add nothing and are left out.
 */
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
    // Keep the menu bar's connection-level card while routing uses every engine's reading.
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

/**
 * Owner-chosen name for a subscription provider, if the user explicitly renamed it.
 * Built-in and created subscription providers set `customName` when renamed; legacy
 * user OAuth connections store the edited name directly in `provider.name`.
 */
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

/** A window whose reset already passed has unknown usage until the next read. */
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

/** A Codex bucket's live windows, shortest first. */
function codexWindows(bucket: RateLimitSnapshot | null, nowMs: number): MenubarWindowInput[] {
  return [bucket?.primary, bucket?.secondary]
    .map((window) => windowFromCodex(window, nowMs))
    .filter((window): window is MenubarWindowInput => window !== null)
    .sort((a, b) => a.windowMinutes - b.windowMinutes);
}

export function codexSource(
  provider: ProviderView,
  payload: CodexAccountUsagePayload | RateLimitSnapshot | null,
  nowMs: number,
): MenubarSubscriptionInput {
  const full = payload as CodexAccountUsagePayload | null;
  const appBuckets =
    full?.appServerBuckets && Object.keys(full.appServerBuckets).length > 0
      ? full.appServerBuckets
      : full && (full.primary || full.secondary) && full.source !== 'openai-web'
        ? { [full.limitId ?? 'codex']: full }
        : null;
  // Only the account's generic bucket describes the account; model promotions never stand in.
  const own = matchCodexBucketForModel(appBuckets, undefined, nowMs);
  const bucket = own ?? full?.webSnapshot ?? null;
  const windows = codexWindows(bucket, nowMs);
  // A promotion's bucket is kept beside it: a routing row for that model reads its own bucket.
  const live = Object.entries(appBuckets ?? {}).filter(([, item]) => !isCodexBucketStale(item, nowMs));
  const codexBuckets = live.some(([, item]) => item !== own)
    ? Object.fromEntries(live.map(([id, item]): [string, MenubarCodexBucketInput] => [id, {
        limitName: item.limitName ?? null,
        ...(item === own ? {} : { windows: codexWindows(item, nowMs) }),
      }]))
    : null;
  const credits = bucket?.credits ?? full?.credits ?? null;
  const balance = credits?.balance != null ? Number(credits.balance) : NaN;
  const creditAmount = !credits || credits.unlimited
    ? null
    : !credits.hasCredits
      ? 0
      : Number.isFinite(balance) ? balance : null;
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
    credits: creditAmount,
    creditsUnlimited: credits?.unlimited === true,
    prepaidUsd: null,
    updatedAtMs: bucket?.updatedAt ?? full?.updatedAt ?? null,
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

/** Normalizes one subscription account's usage snapshot into live quota windows (shared by menubar and Smart Routing). */
export function subscriptionAccountUsageWindows(
  kind: 'anthropic' | 'openai',
  usage: SubscriptionAccountUsage | null | undefined,
  nowMs: number,
): MenubarWindowInput[] {
  if (!usage) return [];
  if (kind === 'openai') {
    const payload = codexPoolPayload(usage.codex);
    const appBuckets = payload?.appServerBuckets && Object.keys(payload.appServerBuckets).length > 0
      ? payload.appServerBuckets
      : null;
    const bucket = matchCodexBucketForModel(appBuckets, undefined, nowMs) ?? null;
    return [bucket?.primary, bucket?.secondary]
      .map((window) => windowFromCodex(window, nowMs))
      .filter((window): window is MenubarWindowInput => window !== null)
      .sort((a, b) => a.windowMinutes - b.windowMinutes);
  }
  const snapshot = usage.claude ?? null;
  const windows: MenubarWindowInput[] = [];
  const add = (windowKind: MenubarWindowInput['kind'], minutes: number, utilization: unknown, resetsAt: unknown, label?: string) => {
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return;
    const resetsAtMs = liveResetMs(resetsAt as number | null | undefined, nowMs);
    if (resetsAtMs === undefined) return;
    windows.push({ kind: windowKind, label: label ?? null, usedPercent: clampPercent(utilization), resetsAtMs, windowMinutes: minutes });
  };
  const rejected = snapshot?.rateLimitStatus === 'rejected' ? snapshot.representativeClaim : null;
  const fiveHour = snapshot?.fiveHour;
  const sevenDay = snapshot?.sevenDay;
  if (fiveHour) add('session', FIVE_HOUR_MINUTES, rejected === 'five_hour' ? 100 : fiveHour.utilization, fiveHour.resetsAt);
  if (sevenDay) add('week', WEEK_MINUTES, rejected === 'seven_day' ? 100 : sevenDay.utilization, sevenDay.resetsAt);
  for (const scoped of snapshot?.scoped ?? []) {
    add('scoped', WEEK_MINUTES, scoped.utilization, scoped.resetsAt, scoped.modelDisplayName);
  }
  return windows;
}

/** Full per-account routing/health projection for a configured subscription pool (keeps paused, signed-out, unavailable, limited and cooling states). */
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
      const windows = signedIn && !account.apiKey
        ? subscriptionAccountUsageWindows(kind, account.usage, nowMs)
        : [];
      const coolingScopes = signedIn ? normalizeCoolingScopes(account.coolingScopes, nowMs) : undefined;
      return {
        id: account.id,
        paused: account.paused,
        status: account.status,
        windows,
        ...(coolingScopes ? { coolingScopes } : {}),
        ...(account.apiKey ? { payAsYouGo: true } : {}),
      };
    });
}

/** One account owns the entire displayed snapshot. This projection is shared with peer reads. */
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
        ? codexSource(view, codexPoolPayload(usage?.codex), nowMs)
        : claudeSource(view, usage?.claude ?? null, nowMs);
    const identity = account.identity?.trim() || null;
    const label = account.label?.trim() || (active.length === 1 ? providerName : null) || null;
    return {
      ...source,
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

function codexPoolPayload(usage: SubscriptionAccountUsage['codex']): CodexAccountUsagePayload | null {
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
  };
}

export function claudeSource(
  provider: ProviderView,
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  nowMs: number,
): MenubarSubscriptionInput {
  const windows: MenubarWindowInput[] = [];
  const add = (kind: MenubarWindowInput['kind'], minutes: number, utilization: unknown, resetsAt: unknown, label?: string) => {
    if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return;
    const resetsAtMs = liveResetMs(resetsAt as number | null | undefined, nowMs);
    if (resetsAtMs === undefined) return;
    windows.push({ kind, label: label ?? null, usedPercent: clampPercent(utilization), resetsAtMs, windowMinutes: minutes });
  };
  add('session', FIVE_HOUR_MINUTES, snapshot?.fiveHour?.utilization, snapshot?.fiveHour?.resetsAt);
  add('week', WEEK_MINUTES, snapshot?.sevenDay?.utilization, snapshot?.sevenDay?.resetsAt);
  for (const scoped of snapshot?.scoped ?? []) {
    add('scoped', WEEK_MINUTES, scoped.utilization, scoped.resetsAt, scoped.modelDisplayName);
  }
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
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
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
    prepaidUsd: typeof prepaid === 'number' && Number.isFinite(prepaid) ? prepaid : null,
    updatedAtMs: snapshot?.updatedAt ?? null,
    accountKeys: identityKeys('xai', provider, ['fp', snapshot?.accountFingerprint]),
  };
}

/**
 * Connections whose remaining amount Cindy cannot read. Local runtimes (auth "none") and the
 * Cindy gateway (shown as the balance) are not billed this way and stay out.
 */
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
    logoSvg: providerLogo(provider.id, provider.name, provider.routing as never),
    name: provider.name,
    billing: provider.access?.kind === 'subscription' ? 'subscription' : 'api',
  };
}

/**
 * Sources a running task on this computer is drawing on: the subscription or provider it
 * sends to, or the Cindy balance for Cindy-managed providers (the ones `paygSource` hides
 * because they bill the balance). A session without an explicit provider runs on the
 * implicit default route; it is resolved the way the running route is (`actualSourceIdForModel`),
 * so that tube ripples too.
 */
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

// ── Usage ────────────────────────────────────────────────────────────────────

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

/** `count` local calendar days ending at `todayKey`, oldest first. */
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

/** Catalog display names by usage key, so usage reads "GPT-6 Astra" rather than a wire id. */
export function modelDisplayNames(
  providers: readonly ProviderView[],
  pluginEngines: readonly PluginEngineView[] = [],
): Map<string, string> {
  const names = new Map<string, string>();
  const keep = (id: string, rawName: string | undefined) => {
    const key = usageModelIdentity(id);
    const name = rawName?.trim();
    // Providers may brand the same model ("Codex GPT-6.1 Sol"); the plainest name wins.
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
  // History covers 90 days here. Daily spend is independent of model-level estimates.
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
      // Keep the three built-in slots and the existing auxiliary slot stable for older clients.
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

/** Models with their own color in the usage chart; the rest stack as "Other". */
const CHART_MODELS = 5;
const MODEL_COLORS: readonly MenubarColor[] = ['model1', 'model2', 'model3', 'model4', 'model5'];
/** By tokens over the whole history, so an engine keeps its color when the range changes. */
const PLUGIN_ENGINE_COLORS: readonly MenubarColor[] = ['acp', 'model5', 'model2', 'model4'];
const BUILT_IN_ENGINES: ReadonlyArray<{ id: MenubarHarness; color: MenubarColor }> = [
  { id: 'codex', color: 'codex' }, { id: 'claude-code', color: 'claude' }, { id: 'pi', color: 'pi' },
];
const OTHER_SLICE = 'other';
/** Darker than auxiliary requests (`ink3`), which stack right above Other. */
const OTHER_COLOR: MenubarColor = 'ink2';
const AUXILIARY_SLICE = 'auxiliary';
const AUXILIARY_COLOR: MenubarColor = 'ink3';
/** Plugin engines past the four with their own color. */
const MORE_PLUGIN_ENGINES_COLOR: MenubarColor = 'fill2';
/** A plugin engine that neither the row nor this computer's installed engines can name. */
const GENERIC_PLUGIN_ENGINE = 'acp';

interface UsageChartEntry {
  index: number;
  modelKey: string;
  name: string;
  /** A built-in harness, `auxiliary`, or a plugin engine slice id. */
  engineId: string;
  engineName?: string;
  tokens: number;
}

const modelSliceId = (modelKey: string) => `model:${modelKey}`;
const engineSliceId = (engineId: string) => engineId === GENERIC_PLUGIN_ENGINE ? GENERIC_PLUGIN_ENGINE : `engine:${engineId}`;

/**
 * Rows of one engine carry its name only since Cindy started saving it, and rows routed through
 * another computer's model may never have it. They take the name another row of the same engine
 * has; an engine no row can name joins the generic plugin engine, so the legend shows one
 * "plugin engine" rather than one per unnamed id.
 */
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

/** `acp-plugin:<key>~<suffix>` (accounts taken out of the engine) and `acp-plugin:<key>@<host>` run `acp-plugin:<key>`. */
function baseEngineProviderId(providerId: string): string {
  const key = pluginEngineKeyFromProviderId(providerId.replace(/^(acp-plugin:[^@]+)~[a-z0-9]{8}(?=@)/, '$1'));
  if (!key) return providerId;
  const suffix = key.indexOf('~', key.lastIndexOf(':'));
  return pluginEngineProviderId(suffix > 0 ? key.slice(0, suffix) : key);
}

/** Names the engine of a plugin engine usage row. */
export type UsageEngineResolver = (row: { model: string; providerId?: string; engineName?: string }) => { id: string; name?: string };

/**
 * Rows written before Cindy recorded the engine only carry the model id. Those are matched to the
 * one installed engine that offers that model; an engine's account providers count as the engine.
 * `resolveModel` is the usage history's own model resolver, which also drops effort, date and tier
 * suffixes from ids the catalog does not know, so engine models are matched by both ids.
 */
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

/**
 * The usage chart's tabs for each 7/30/90-day window. Models: the five with the most tokens in
 * the window, then everything else, then auxiliary requests. Engines: Codex, Claude Code and Pi
 * always, each plugin engine and auxiliary requests when they used tokens in the window. Both tabs
 * add up to the same total.
 */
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
    // Auxiliary requests are Cindy's own background work, not a model the user chose: one layer, as on the Engines tab.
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

/** Per-model daily value and tokens: the top models by tokens over the last 30 days, the rest summed last. */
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
    const model = usageModelIdentity(row.model);
    const key = row.agentKind === 'acp' ? JSON.stringify([usageEngineKey('acp', row.providerId), model]) : model;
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

// ── Tasks ────────────────────────────────────────────────────────────────────

type Safe = <T>(scope: string, read: () => Promise<T>, fallback: T) => Promise<T>;

/**
 * Today's tasks on this computer: everything with usage today plus anything running now.
 * Value is the task's tokens priced at today's average rate for its model, the same
 * subscription-equivalent basis as the usage chart.
 */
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
    logoSvg: providerLogo(provider.id, provider.name, provider.routing), brand: provider.name || 'Kimi Code', account: null, plan: null,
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
  return { ...source, windows, updatedAtMs: windows.length ? source.updatedAtMs : null };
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
    logoSvg: providerLogo(provider.id, provider.name, provider.routing), brand: provider.name || 'GLM Coding Plan',
    account: null, plan: snapshot?.level?.toUpperCase() || null,
    windows, credits: null, creditsUnlimited: false, prepaidUsd: null,
    updatedAtMs: windows.length > 0 ? snapshot?.fetchedAt ?? null : null,
  };
}

/** Full per-account routing/health projection for a configured plugin-engine account pool. */
export function pluginEnginePoolRoutingAccounts(
  engine: PluginEngineView,
  pool: SubscriptionPoolView,
  nowMs: number,
  scopeKey = 'local',
): QuotaRoutingPoolAccount[] {
  if (pool.providerId !== engine.providerId) return [];
  return pool.accounts.map((account) => {
    const signedIn = !account.paused && (account.status === 'ready' || account.status === 'limited');
    const usage = signedIn ? parseGhostHarnessUsage(account.usage?.plugin) : null;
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

/** Account ids belong to the base engine and survive moves between its providers. */
export function pluginEnginePoolSources(
  engine: PluginEngineView, pool: SubscriptionPoolView, nowMs: number, scopeKey = 'local',
  readLocalModels?: (accountId: string) => readonly string[],
): MenubarSubscriptionInput[] {
  if (pool.providerId !== engine.providerId) return [];
  const baseKey = engine.accountProviderOf ?? engine.key;
  const baseId = pluginEngineProviderId(baseKey);
  return pool.accounts.flatMap(account => {
    if (account.paused || (account.status !== 'ready' && account.status !== 'limited')) return [];
    const usage = parseGhostHarnessUsage(account.usage?.plugin);
    if (!usage) return [];
    const source = pluginEngineSource(engine, usage, nowMs, scopeKey);
    if (!source.windows.length && !source.balances?.length) return [];
    const focusModels = readLocalModels?.(account.id);
    return [{
      ...source,
      id: account.id === 'default' ? baseId : `${baseId}:account:${account.id}`,
      account: typeof account.identity === 'string' ? account.identity.trim() || null : null,
      plan: typeof account.plan === 'string' ? account.plan : null,
      accountKeys: [`plugin:account:${scopeKey}:${baseKey}:${account.id}`],
      pooled: true,
      consuming: account.running > 0,
      ...(account.capacity?.length ? { capacity: account.capacity } : {}),
      ...(focusModels?.length ? { focusModels: pluginQuotaModelRefs(engine, focusModels) } : {}),
    }];
  });
}

/**
 * Maps a plugin engine's on-demand `GhostHarnessUsage` snapshot into a menu bar source.
 * `scopeKey` isolates each machine's engine identity so distinct plugins or computers never
 * collapse into one tube when their percentages or reset times happen to match.
 */
/** Normalizes one plugin engine's usage snapshot into live quota windows (shared by menubar and Smart Routing). */
export function pluginEngineUsageWindows(
  usage: GhostHarnessUsage | null | undefined,
  nowMs: number,
): MenubarWindowInput[] {
  return (usage?.windows ?? [])
    .filter((row) => row.resetsAt === undefined || row.resetsAt > nowMs)
    .map((row) => {
      const classified = pluginQuotaWindowKind(row);
      return {
        // 有界分类:仅 6–8 天算周窗口;其余账号级窗口(未知周期/中间时长/月)保持
        // custom,沿用「无周窗口取最紧」的回落(#14509)。displayLabel 保留插件原始
        // 标签供详情展示,内置 harness 的 label(如 kimi 的 w.id)不受影响。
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
    ...(balances.length > 0 ? { balances } : {}),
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
  // Mixed connections reserve the provider ID for their other quota, even when it is temporarily unreadable.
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
    logoSvg: familyLogo('bailian-personal'), brand: 'Bailian Token Plan', account: null, plan: null,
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
    logoSvg: providerLogo(provider.id, provider.name, provider.routing), brand: provider.name, account: null, plan: snapshot?.planId ?? null,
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
  return {
    kind: 'subscription', id: provider.id, providerId: provider.id, family: 'stepfun-plan',
    logoSvg: familyLogo('stepfun-plan'), brand: provider.name || 'Step Plan', account: null, plan: null,
    windows: currentStepFunPlanBuckets(snapshot, nowMs).map(bucket => ({
      kind: 'custom', label: 'Step Plan', usedPercent: bucket.usedPercent,
      resetsAtMs: bucket.resetsAt, windowMinutes: 0,
      ...(bucket.resetsAt === null ? { expiresAtMs: bucket.expiresAt } : {}),
    })),
    credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: snapshot?.fetchedAt ?? null,
  };
}

export function copilotSource(provider: ProviderView, result: ProviderAccountUsageResult | null, nowMs: number): MenubarSubscriptionInput {
  const raw = result?.status === 'ready' && !result.stale && result.snapshot.kind === 'copilot-quota' ? result.snapshot : null;
  const active = currentCopilotUsage(raw, nowMs);
  return {
    kind: 'subscription',
    id: provider.id,
    providerId: provider.id,
    family: 'copilot',
    logoSvg: providerLogo('github-copilot', 'GitHub Copilot', provider.routing),
    brand: provider.name || 'GitHub Copilot',
    account: null,
    plan: raw?.plan.replace(/[_-]/g, ' ') ?? null,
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
    updatedAtMs: active?.fetchedAt ?? null,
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
    logoSvg: providerLogo(provider.id, provider.name, provider.routing),
    brand: provider.name || 'MiMo Token Plan',
    account: null,
    plan: active?.planCode ? active.planCode.toUpperCase() : null,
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
