import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { matchCodexBucketEntryForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { hasResolvedPluginWindowModels, labelHasModelScope } from '@cindy/maker-shared/mixed-balance';
import { claudeModelFamily, type ClaudeSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';
import { unifiedModelKeyId, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { routableHarnessUsage } from '@cindy/plugin-protocol';
import { claudeAccountUsageLimit } from '../../shared/accountUsageLimit.js';
import type { ClaudeQuotaClear } from '../../shared/claudeQuotaState.js';
import { isBailianCodingUsageRoute } from '../../shared/bailianCodingUsage.js';
import { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';
import { PROVIDER_QUOTA_REF } from '../../shared/providerAccountUsage.js';
import type { ProviderShareInsights } from '../../shared/providerShareInsights.js';
import { isQianfanPersonalUsageRoute } from '../../shared/qianfanPersonalUsage.js';
import type { SubscriptionAccountUsage } from '../../shared/subscriptionAccounts.js';
import { activePoolCooldowns } from '../provider-group/cooling.js';
import { listPluginEnginePoolSources } from '../plugin-engine-accounts/runtime.js';
import { claudeSource, pluginEngineUsageWindows, codexCreditReading, codexSource, subscriptionAccountUsageWindows, type MenubarBalanceReading } from '../menubar/collect.js';
import { DAILY_SOFT_LIMIT_FACTOR, type CodexCreditReading, type MenubarSourceInput, type MenubarSubscriptionInput, type MenubarWindowInput, type QuotaRoutingPoolSummary } from '../menubar/snapshot.js';
import type { CodexAccountUsagePayload } from '../usageBroadcaster.js';
import type { ClaudeAccountUsageSnapshot } from '../usage/organizationAccountUsageCore.js';
import { catalogRef, type CatalogContext, type Facts, type Source } from './modelCatalog.js';
import { filterAcpQuotaWindowsForModel, scopedWindowApplies } from './resolver.js';

export interface AccountReading {
  id: string;
  state: string;
  usage?: SubscriptionAccountUsage | null;
  windows?: MenubarWindowInput[];
  updated?: number | null;
  balances?: readonly { currency: string; amount: number }[];
  payg?: boolean;
  modelBucket?: string;
  credits?: CodexCreditReading;
  creditsUpdatedAt?: number | null;
  limitResetAtMs?: number | null;
  coolingScopes?: Record<string, number>;
  unlimited?: boolean;
  standalone?: Pick<MenubarSubscriptionInput, 'prepaidUsd' | 'quotaFacts' | 'family' | 'updatedAtMs' | 'routingAgent' | typeof PROVIDER_QUOTA_REF>;
}

export function findLocalCatalogSubscription(source: Source, routing?: readonly MenubarSubscriptionInput[],
  display?: readonly MenubarSourceInput[], provider?: ProviderView): MenubarSubscriptionInput | undefined {
  const route = provider?.routing?.[source.agent as AgentKind];
  const matches = (row: MenubarSourceInput): row is MenubarSubscriptionInput => {
    if (row.kind !== 'subscription' || row.shared || row.device || row.pooled || row.lastSeenAtMs != null
      || row.providerId !== source.provider || (row.routingAgent && row.routingAgent !== source.agent)) return false;
    if (row.family === 'qianfan-personal') return isQianfanPersonalUsageRoute(route);
    if (row.family === 'bailian-personal') return isBailianPersonalUsageRoute(route);
    if (row.family === 'bailian-coding') return isBailianCodingUsageRoute(route);
    return true;
  };
  return routing?.find(matches) ?? display?.find(matches);
}

function catalogCachedWindows(source: Pick<MenubarSubscriptionInput, 'windows' | 'windowsTruncated' | 'codexBuckets' | 'updatedAtMs'>,
  model: string, now: number): Pick<AccountReading, 'windows' | 'updated' | 'modelBucket'> {
  const bucket = matchCodexBucketEntryForModel(source.codexBuckets, model, now);
  const windows = source.codexBuckets && !bucket ? [] : bucket?.[1].windows ?? (source.windowsTruncated ? [] : source.windows);
  return { windows, updated: bucket?.[1].updatedAtMs ?? source.updatedAtMs, modelBucket: bucket?.[0] };
}

export function catalogStandaloneAccount(source: MenubarSubscriptionInput, model: string, now: number): AccountReading {
  const remaining = typeof source.credits === 'number' && Number.isFinite(source.credits) ? source.credits : null;
  return { id: 'default', state: 'catalog', ...catalogCachedWindows(source, model, now), balances: source.balances,
    ...(source.creditsUnlimited || remaining !== null
      ? { credits: { remaining, unlimited: source.creditsUnlimited === true }, creditsUpdatedAt: source.updatedAtMs } : {}),
    unlimited: source.quotaFacts?.unlimited, limitResetAtMs: source.limitResetAtMs, standalone: source };
}

export function catalogPoolAccounts(pool: QuotaRoutingPoolSummary, model: string, now: number): AccountReading[] {
  return pool.accounts.filter(account => !account.routingModelIds || account.routingModelIds.includes(model)).map(account => {
    const usable = !account.paused && (account.status === 'ready' || account.status === 'limited');
    return { id: account.id, state: account.paused ? 'paused' : account.status, payg: account.payAsYouGo,
      ...(usable ? { ...catalogCachedWindows({ ...account, updatedAtMs: account.updatedAtMs ?? null }, model, now),
        credits: account.codexCredits, creditsUpdatedAt: account.updatedAtMs ?? null,
        limitResetAtMs: account.limitResetAtMs, coolingScopes: account.coolingScopes } : { windows: [] }),
      balances: usable ? account.balances : undefined };
  });
}

export function pluginAccounts(s: Source, now: number, pool?: QuotaRoutingPoolSummary): AccountReading[] | null {
  const live = listPluginEnginePoolSources(s.provider, s.model);
  return live?.map(a => {
    const usable = !a.paused && (a.admissible ?? a.usable);
    const usage = usable ? a.usage : null;
    const cached = pool?.accounts.find(item => item.id === a.id && !item.paused);
    return { id: a.id, state: !usable ? 'unavailable' : a.usable ? 'ready' : 'limited',
      coolingScopes: usable ? a.coolingScopes ?? cached?.coolingScopes : undefined,
      updated: usage?.updatedAt, windows: usage ? pluginEngineUsageWindows(routableHarnessUsage(usage), now, { includeExpired: true }) : usable ? cached?.windows : [],
      balances: usage?.balances?.map(b => ({ amount: Number(b.amount), currency: b.currency })) };
  }) ?? null;
}

export interface QuotaCache {
  now: number;
  enterprise?: ClaudeAccountUsageSnapshot | ClaudeQuotaClear | null;
  wallet?: MenubarBalanceReading | null;
  nativeUsage?: {
    claude(): ClaudeSubscriptionUsageSnapshot | null;
    codex(providerId: string): CodexAccountUsagePayload | null;
  };
  accounts(source: Source, view?: ProviderView): AccountReading[] | null;
  remote?(source: Source): AccountReading[] | null;
  subscription?(source: Source, view?: ProviderView): MenubarSubscriptionInput | undefined;
  sharedOut?(provider: string): boolean | undefined;
  received?(device: string, provider: string): { insights: ProviderShareInsights | null; sourceName: string } | null;
}

export function catalogQuota(providers: ProviderView[], cache: QuotaCache): CatalogContext['quota'] {
  const now = cache.now;
  return s => {
    const local = s.device === 'local';
    const shared = s.device.startsWith('share:');
    const view = local ? providers.find(v => v.id === s.provider) : undefined;
    const gateway = view?.id === 'xd' && view.source !== 'user';
    const pools = new Map<string, Facts>();
    const origin = shared ? 'received' : !local ? 'other_device' : view?.source === 'organization'
      || (gateway && cache.enterprise) ? 'enterprise' : 'local';
    const shared_out = local ? cache.sharedOut?.(s.provider) : undefined;
    const result = (billing: string, reason?: string) => ({ origin, shared_out, billing, pools,
      reason: reason ?? (pools.size ? undefined : 'not_cached') });
    const accountRef = (account: string, routingAgent?: AgentKind) =>
      routingAgent ? catalogRef('account', s.device, s.provider, account, routingAgent)
        : catalogRef('account', s.device, s.provider, account);
    const add = (account_ref: string, key: unknown, updated: number | null, facts: Facts) => {
      const reset = facts.reset_at;
      const stale = typeof reset === 'number' && reset <= now || typeof facts.expires_at === 'number' && facts.expires_at <= now;
      const status = stale ? 'expired' : !updated ? 'age_unknown' : now - updated > 300_000 ? 'stale' : 'cached';
      pools.set(catalogRef(account_ref, key), { account_ref, updated_at: updated, status, ...facts,
        ...(stale && facts.account_remaining !== undefined ? { account_remaining: null } : {}),
        ...(stale ? { remaining: null, reason: 'expired' } : {}) });
    };
    const addCooldowns = (account: string, scopes?: Record<string, number>) => {
      if (!scopes) return;
      const model = s.agent === 'acp' ? s.model : s.model.replace(/^chatgpt\//, '');
      for (const { scope, retryAt } of activePoolCooldowns(scopes, model, now)) {
        add(account, ['cooldown', scope], null, { state: 'limited', blocked: true, retry_at: retryAt, reason: 'account_cooldown' });
      }
    };
    if (view && (view.connected === false || view.suspended || view.removed || view.subscriptionPoolAlias))
      return result('unknown', 'unavailable');
    if (gateway) {
      const quota = cache.enterprise;
      if (quota && 'quotaState' in quota) {
        if (quota.quotaState === 'invalidated') return result('enterprise_budget', 'quota_invalidated');
        add(accountRef('enterprise'), 'budget', null, { basis: 'server', unlimited: true });
        return result('enterprise_budget');
      }
      if (quota) {
        add(accountRef('enterprise'), 'budget', quota.fetchedAt, { unit: quota.currency, period: 'month', basis: 'server', limit: quota.maxBudget,
          used: quota.spend, remaining: Math.max(0, quota.maxBudget - quota.spend),
          reset_at: quota.budgetResetAt ? Date.parse(quota.budgetResetAt) : null });
        if (quota.dailyLimitEnabled) add(accountRef('enterprise'), 'daily', quota.fetchedAt, { unit: quota.currency, period: 'day',
          used: quota.todaySpend, suggested_limit: quota.maxBudget / 30 * DAILY_SOFT_LIMIT_FACTOR, limit: null, remaining: null, reason: 'limit_not_reported' });
        return result('enterprise_budget');
      }
      const wallet = cache.wallet;
      if (wallet && !wallet.quota) {
        add(accountRef('personal'), 'wallet', wallet.observedAtMs, { unit: wallet.currency, remaining: wallet.available,
          promo_expires_at: wallet.promoExpiry?.expiresAtMs, reset_at: null });
        return result('personal_wallet');
      }
      return result('cindy_ai', 'balance_unavailable');
    }
    const windows = (account: AccountReading, sourceName = s.sourceName) => {
      const { id, updated = null } = account;
      const plan = account.standalone;
      const confirmedRef = plan?.[PROVIDER_QUOTA_REF];
      const ref = confirmedRef ? catalogRef('quota-account', s.device, confirmedRef) : accountRef(id, plan?.routingAgent);
      const usage = account.usage;
      const claude = usage?.claude;
      const liveLimit = claude ? claudeAccountUsageLimit(claude, s.model, now) : null;
      const reset = liveLimit ? liveLimit.limited ? liveLimit.resetAtMs : undefined : account.limitResetAtMs;
      const blocked = reset === null || (reset !== undefined && reset > now);
      const { state } = account;
      const before = pools.size;
      addCooldowns(ref, account.coolingScopes);
      if (account.payg) {
        add(ref, 'payg', updated, { state, billing: 'metered', reason: 'no_fixed_quota' });
        return;
      }
      const bucket = matchCodexBucketEntryForModel(usage?.codex?.buckets, s.model, now);
      const at = bucket?.[1].updatedAt ?? usage?.claude?.updatedAt ?? updated;
      const rows = usage?.codex || usage?.claude
        ? subscriptionAccountUsageWindows(usage.codex ? 'openai' : 'anthropic', usage, now, s.model)
        : account.windows ?? [];
      if (blocked) {
        const accountLimit = claude && claudeAccountUsageLimit(claude, undefined, now);
        const scope = liveLimit?.limited && (!accountLimit?.limited || accountLimit.resetAtMs !== liveLimit.resetAtMs)
          ? claudeModelFamily(s.model) : null;
        add(ref, scope ? ['account_limit', scope] : 'account_limit', at,
          { state: 'limited', blocked: true, reset_at: reset, reason: 'account_usage_limited' });
      }
      const modelBucket = bucket?.[0] ?? account.modelBucket;
      const legacyAntigravity = shared && s.agent === 'acp' && isAntigravityProviderId(s.provider, sourceName);
      const acpHasResolvedModelScopes = s.agent === 'acp' && hasResolvedPluginWindowModels(rows);
      for (const w of rows) {
        const unresolvedEmptyAcpScope = s.agent === 'acp'
          && !acpHasResolvedModelScopes
          && Array.isArray(w.models)
          && w.models.length === 0;
        if (!Number.isFinite(w.usedPercent) || (w.models && !unresolvedEmptyAcpScope && !w.models.includes(s.model))) continue;
        const scoped = s.agent === 'acp'
          ? (legacyAntigravity || unresolvedEmptyAcpScope) && labelHasModelScope(w.label)
          : w.kind === 'scoped' && Boolean(w.label || w.claudeScopeId);
        if (s.agent === 'acp') {
          if (!filterAcpQuotaWindowsForModel([{ usedPercent: w.usedPercent, resetAtMs: null,
            windowMs: w.windowMinutes * 60_000, label: w.label ?? undefined, models: w.models }],
          { providerId: s.provider, sourceName, model: s.model, modelName: s.label }, now).length) continue;
        } else if (scoped && !scopedWindowApplies(w.label ?? '', s.model, s.label, w.claudeScopeId)) continue;
        const unit = w.allowance?.unit ?? 'percent';
        const key = w.bucketRef === undefined
          ? [modelBucket, w.kind, w.claudeScopeId ?? w.label, w.models, w.windowMinutes, unit, w.resetsAtMs]
          : [plan?.family, w.bucketRef];
        const remaining = w.allowance?.remaining ?? Math.max(0, 100 - w.usedPercent);
        const accountSummary = shared && !w.models && !scoped;
        add(ref, key, at, { state, unit, window: w.kind, minutes: w.windowMinutes || undefined,
          ...(accountSummary ? { remaining: null, account_remaining: remaining, reason: 'model_applicability_unknown' } : { remaining }),
          limit: w.allowance?.total ?? 100,
          reset_at: w.resetsAtMs, expires_at: w.expiresAtMs });
      }
      for (const b of account.balances ?? []) {
        if (Number.isFinite(b.amount)) add(ref, ['balance', b.currency], at, { state, unit: b.currency, remaining: b.amount });
      }
      const credits = account.credits ?? codexCreditReading(usage?.codex?.credits);
      if (credits) {
        const observed = account.creditsUpdatedAt === undefined ? at : account.creditsUpdatedAt;
        if (credits.unlimited) add(ref, 'credits', observed, { state, unit: 'credits', unlimited: true });
        else if (credits.remaining !== null) add(ref, 'credits', observed, { state, unit: 'credits', remaining: credits.remaining });
      }
      if (account.unlimited) add(ref, 'unlimited_plan', at, { state, unlimited: true });
      if (plan) {
        if (plan.prepaidUsd !== null) add(ref, 'prepaid', plan.updatedAtMs, { state, unit: 'USD', remaining: plan.prepaidUsd });
        for (const b of plan.quotaFacts?.balances ?? []) {
          add(ref, [plan.family, b.currency, b.resetsAt], plan.updatedAtMs,
            { state, unit: b.currency, remaining: b.remaining, limit: b.total, reset_at: b.resetsAt });
        }
      }
      if (pools.size === before) add(ref, ['unknown', s.model], at, { state, reason: 'no_applicable_window' });
    };
    if (shared) {
      const received = cache.received?.(s.device, s.provider);
      const info = received?.insights;
      const budget = info?.memberBudget;
      if (budget?.enabled) {
        for (const rule of budget.rules) {
          if (!rule.models.some(model => unifiedModelKeyId(model) === unifiedModelKeyId(s.model))) continue;
          add(accountRef('member'), ['member', rule.id], null, { state: budget.state, unit: 'percent_of_member_tokens',
            limit: rule.limitPercent, used: rule.usedPercent, blocked: rule.blocked,
            window_start: budget.windowStart, window_end: budget.windowEnd, next_window_at: budget.nextWindowAt });
        }
      }
      if (info && !info.capabilities.quota) return result('shared', 'disabled');
      if (!info || info.status.quota !== 'ready' || !info.quota) return result('shared', info?.status.quota ?? 'not_authorized_or_offline');
      info.quota.accounts.forEach((row, index) => {
        if (row.routing && !row.routing.models.includes(s.model)) return;
        const id = String(index);
        if (row.state === 'unlimited') {
          windows({ id, state: row.state, updated: row.updatedAt, unlimited: true, coolingScopes: row.routing?.coolingScopes });
          return;
        }
        if (row.state !== 'ready') {
          add(accountRef(id), 'state', row.updatedAt, { state: row.state });
          return;
        }
        if (row.balance) add(accountRef(id), 'balance', row.updatedAt, { unit: row.balance.currency, remaining: row.balance.remaining,
          limit: row.balance.total, reset_at: row.balance.resetsAt });
        if (row.windows.length || !row.balance) {
          windows({ id, state: row.state, updated: row.updatedAt, coolingScopes: row.routing?.coolingScopes,
            windows: row.windows.map(w => ({
              ...w, usedPercent: 100 - w.remainingPercent, resetsAtMs: w.resetsAt, windowMinutes: w.windowMinutes ?? 0,
            })) }, received?.sourceName ?? s.sourceName);
        } else {
          addCooldowns(accountRef(id), row.routing?.coolingScopes);
        }
      });
      const hasAccountSummary = [...pools.values()].some(pool => pool.account_remaining !== undefined);
      return result('shared', info.quota.partial ? 'partial' : hasAccountSummary ? 'model_applicability_unknown' : undefined);
    }
    const accounts = local ? cache.accounts(s, view) : cache.remote?.(s);
    if (accounts) {
      const selected = s.account ? accounts.filter(a => a.id === s.account) : accounts;
      if (s.account && !selected.length) return result('unknown', 'account_unavailable');
      for (const account of selected) windows(account);
      return result(selected.some(a => a.payg) ? 'metered_possible' : 'subscription');
    }
    if (!local) return result('unknown', 'remote_incomplete');
    if (s.account && s.account !== 'default') return result('unknown', 'account_unavailable');
    let source = cache.subscription?.(s, view);
    if (view?.id === 'anthropic' && !source) source = claudeSource(view, cache.nativeUsage?.claude() ?? null, now);
    if (view?.id === 'openai' && !source) source = codexSource(view, cache.nativeUsage?.codex(view.id) ?? null, now, s.model);
    if (source) {
      windows(catalogStandaloneAccount(source, s.model, now));
      return result('subscription');
    }
    return view?.auth.method === 'apiKey' ? result('metered_possible', 'no_reported_quota') : result('unknown');
  };
}
