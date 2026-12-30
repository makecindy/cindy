import { modelGroupWhyText } from '../../../shared/modelGroupRouteNoteText';
import i18next, { type TFunction } from 'i18next';
import { isAntigravityEngine, isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { modelGroupCandidateBaseKey, modelGroupCandidateKey, modelGroupSourceKey,
  type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupSource, type ModelGroupTraceEntry } from '../../../shared/modelGroups';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import type { PluginWindowMatchOptions } from '@cindy/maker-shared/mixed-balance';
import {
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import {
  isShortQuotaWindow,
  quotaWindowGroupKey,
  selectBestQuotaWindowPool,
  type QuotaPoolWindow,
} from '@cindy/maker-shared/quota-pool-math';
import { accountUsageLimitFromExhaustedResets, accountUsageLimitFromWindows, claudeAccountUsageLimit } from '../../../shared/accountUsageLimit';
import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
  resolveHostRoutedPluginProviderModel,
} from '../../../shared/pluginEngines';
import { creditsBackupOf, singleRemoteCreditsAccount, type CreditsBackup } from './creditsBackup';
import { isSameAccountRemoteOpenAiSubscription } from '../../../shared/providerQuotaSource';
import { isUnusedDefaultAccount, type SubscriptionAccountView } from '../../../shared/subscriptionAccounts';
import { computeSettingsAccountsPool } from '@/components/settings/SubscriptionCapacityStrip';

export type RouteTraces = ReadonlyMap<string, readonly ModelGroupTraceEntry[]>;
type Availability = string | null | undefined;

const DAY_MS = 86_400_000;

function startOfDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function quotaResetText(resetAt: number, t: TFunction, now = Date.now(), locale = i18next.resolvedLanguage ?? i18next.language) {
  const days = Math.round((startOfDay(resetAt) - startOfDay(now)) / DAY_MS);
  const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
  if (days <= 0) return t('modelGroups.settings.quotaResetTime', { time: new Intl.DateTimeFormat(locale, clock).format(resetAt) });
  const day = days < 7 ? { weekday: 'short' } as const : { month: 'short', day: 'numeric' } as const;
  return t('modelGroups.settings.quotaResetOn', { time: new Intl.DateTimeFormat(locale, { ...day, ...clock }).format(resetAt) });
}

export function isQuotaResetReason(reason: string | false | null | undefined, t: TFunction): reason is string {
  if (!reason) return false;
  const placeholder = 'QUOTA_RESET_TIME';
  return (['modelGroups.settings.quotaResetTime', 'modelGroups.settings.quotaResetOn'] as const).some(key => {
    const template = t(key, { time: placeholder });
    const [prefix = '', suffix] = template.split(placeholder);
    if (suffix === undefined) return reason === template;
    return !!(prefix || suffix) && reason.startsWith(prefix) && reason.endsWith(suffix)
      && reason.length > prefix.length + suffix.length;
  });
}

export function sourceQuotaForDisplay<T extends { left: number | null; credits: CreditsBackup | null }>(
  quota: T | null, reason: string | false | null | undefined, t: TFunction,
): T | null {
  if (quota?.left !== 0 || !isQuotaResetReason(reason, t)) return quota;
  return quota.credits ? { ...quota, left: null } : null;
}

function pluginWindowGroupKey(window: PluginQuotaWindow): string {
  const modelsKey = window.models?.length
    ? [...new Set(window.models.map((id) => id.trim().toLowerCase()).filter(Boolean))].sort().join(',')
    : '';
  return modelsKey
    || (parsePluginQuotaWindowLabel(window.label).groupName?.toLowerCase() ?? '')
    || quotaWindowGroupKey({ label: window.label });
}

function exhaustedPoolsState<T extends { remainingPercent: number; resetsAtMs?: number | null }>(
  windows: readonly T[],
  isShort: (window: T) => boolean,
  keyOf: (window: T) => string,
  nowMs: number,
): { exhausted: boolean; resetAtMs: number | null } {
  const selected = selectBestQuotaWindowPool(windows, isShort, keyOf, 'highest');
  if (!selected || selected.usableNowPercent > 0) return { exhausted: false, resetAtMs: null };
  let earliest: number | null = null;
  for (const pool of selected.allPools) {
    const exhausted = pool.windows.filter((window) => window.remainingPercent <= 0);
    if (exhausted.length === 0) return { exhausted: false, resetAtMs: null };
    const reset = accountUsageLimitFromExhaustedResets(
      exhausted.map((window) => window.resetsAtMs ?? null),
      nowMs,
    ).resetAtMs;
    if (reset !== null && (earliest === null || reset < earliest)) earliest = reset;
  }
  return { exhausted: true, resetAtMs: earliest };
}

function sharePoolGroupKey(window: QuotaPoolWindow): string {
  if (window.groupKey != null) return window.groupKey;
  const derived = quotaWindowGroupKey(window);
  if (derived) return derived;
  if (window.kind === 'scoped') return window.label?.trim().toLowerCase() ?? '';
  return '';
}

export function quotaWindowsExhaustedState(
  windows: readonly QuotaPoolWindow[],
  nowMs = Date.now(),
): { exhausted: boolean; resetAtMs: number | null } {
  const live = windows.filter((window) => typeof window.remainingPercent === 'number'
    && Number.isFinite(window.remainingPercent)
    && (window.resetsAtMs == null || window.resetsAtMs > nowMs));
  if (live.length === 0) return { exhausted: false, resetAtMs: null };
  const isShort = (window: QuotaPoolWindow) => isShortQuotaWindow({ kind: window.kind, windowMinutes: window.windowMinutes ?? 0 });
  if (live.every((window) => window.groupKey === '')) {
    return exhaustedPoolsState(live, isShort, () => '', nowMs);
  }
  const general = live.filter((window) => window.kind !== 'scoped' && !sharePoolGroupKey(window));
  const effective = general.length > 0 && live.some((window) => window.kind === 'scoped')
    ? general
    : live;
  const singlePool = new Set(effective.map(sharePoolGroupKey).filter(Boolean)).size <= 1;
  return exhaustedPoolsState(
    effective,
    isShort,
    (window) => (singlePool ? '' : sharePoolGroupKey(window)),
    nowMs,
  );
}

export function quotaWindowsExhaustedResetMs(
  windows: readonly QuotaPoolWindow[],
  nowMs = Date.now(),
): number | null {
  return quotaWindowsExhaustedState(windows, nowMs).resetAtMs;
}

export function quotaWindowsExhaustedReason(
  windows: readonly QuotaPoolWindow[],
  t: TFunction,
  nowMs = Date.now(),
  locale?: string,
): string | undefined {
  const resetAtMs = quotaWindowsExhaustedResetMs(windows, nowMs);
  return resetAtMs === null ? undefined : quotaResetText(resetAtMs, t, nowMs, locale);
}

export interface AccountQuotaUnavailableOptions {
  nowMs?: number;
  locale?: string;
  models?: readonly PluginQuotaModelRef[];
  fallbackModels?: readonly PluginQuotaModelRef[];
  matchOptions?: PluginWindowMatchOptions;
  allowLocalCredits?: boolean;
}

export interface SourceAvailabilityContext {
  models?: readonly PluginQuotaModelRef[];
  resolveAccount?: (account: SubscriptionAccountView) => SubscriptionAccountView;
}

export function accountQuotaExhaustedResetMs(
  account: Pick<SubscriptionAccountView, 'apiKey' | 'paused' | 'status' | 'usage'> | undefined,
  options: Omit<AccountQuotaUnavailableOptions, 'locale'> = {},
): number | null {
  if (!account || account.apiKey) return null;
  if (options.allowLocalCredits && creditsBackupOf(account) !== null) return null;
  const now = options.nowMs ?? Date.now();
  const normalizedModels = options.models?.map(normalizedQuotaModel).filter((model): model is PluginQuotaModelRef => Boolean(model));
  const models = normalizedModels?.length ? normalizedModels : undefined;
  const normalizedFallbacks = options.fallbackModels?.map(normalizedQuotaModel).filter((model): model is PluginQuotaModelRef => Boolean(model));
  if (account.usage?.plugin?.windows?.length && !account.usage.plugin.windowsTruncated) {
    const reported = account.usage.plugin.windows;
    const isShort = (window: PluginQuotaWindow) => isShortQuotaWindow({ windowMinutes: effectivePluginWindowMinutes(window) ?? 0 });
    const toLive = (windows: readonly PluginQuotaWindow[]) => windows
      .filter((window) => typeof window.remainingPercent === 'number'
        && Number.isFinite(window.remainingPercent)
        && (window.resetsAt === undefined || window.resetsAt > now))
      .map((window) => ({ ...window, resetsAtMs: window.resetsAt ?? null }));

    if (models) {
      const evaluate = (list: readonly PluginQuotaModelRef[]) => {
        const perModel = list.map((model) => toLive(selectPluginWindowsForModel(reported, model, now, {
          strictModelMatch: options.matchOptions?.strictModelMatch ?? true,
          includeExpired: false,
          ...(options.matchOptions?.knownMultiPool ? { knownMultiPool: true } : {}),
        }).windows));
        const anyMatched = perModel.some((live) => live.length > 0);
        if (!anyMatched || perModel.some((live) => live.length === 0)) {
          return { anyMatched, resetAtMs: null as number | null };
        }
        let earliest: number | null = null;
        for (const live of perModel) {
          const state = exhaustedPoolsState(live, isShort, () => '', now);
          if (!state.exhausted) return { anyMatched: true, resetAtMs: null as number | null };
          if (state.resetAtMs !== null && (earliest === null || state.resetAtMs < earliest)) earliest = state.resetAtMs;
        }
        return { anyMatched: true, resetAtMs: earliest };
      };
      const primary = evaluate(models);
      if (primary.anyMatched || !normalizedFallbacks?.length) return primary.resetAtMs;
      return evaluate(normalizedFallbacks).resetAtMs;
    }

    const accountWide = reported.filter((window) => !Array.isArray(window.models)
      && (!options.matchOptions?.knownMultiPool || !parsePluginQuotaWindowLabel(window.label).groupName));
    const live = toLive(accountWide);
    if (live.length === 0) return null;
    const singlePool = new Set(live.map(pluginWindowGroupKey).filter(Boolean)).size <= 1;
    return exhaustedPoolsState(
      live,
      isShort,
      (window) => (singlePool ? '' : pluginWindowGroupKey(window)),
      now,
    ).resetAtMs;
  }
  if (account.status !== 'limited') return null;
  if (account.usage?.codex) {
    const buckets = account.usage.codex.buckets;
    const ids = models ? models.map((model) => model.id?.replace(/^chatgpt\//, '')) : [undefined];
    let earliest: number | null = null;
    for (const modelId of ids) {
      const bucket = matchCodexBucketForModel(buckets, modelId, now);
      const windows = [bucket?.primary, bucket?.secondary].flatMap((window) =>
        window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
          ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
      const limit = accountUsageLimitFromWindows(windows, now);
      if (!limit.limited) return null;
      if (limit.resetAtMs !== null && (earliest === null || limit.resetAtMs < earliest)) earliest = limit.resetAtMs;
    }
    return earliest;
  }
  if (account.usage?.claude) {
    const ids = models ? models.map((model) => model.id ?? model.displayName ?? null) : [undefined];
    let earliest: number | null = null;
    for (const modelId of ids) {
      const limit = claudeAccountUsageLimit(account.usage.claude, modelId, now);
      if (!limit?.limited) return null;
      if (limit.resetAtMs !== null && (earliest === null || limit.resetAtMs < earliest)) earliest = limit.resetAtMs;
    }
    return earliest;
  }
  return null;
}

export function accountQuotaUnavailableReason(
  account: Pick<SubscriptionAccountView, 'apiKey' | 'paused' | 'status' | 'usage'> | undefined,
  t: TFunction,
  options: AccountQuotaUnavailableOptions = {},
): string | undefined {
  if (!account || account.apiKey) return undefined;
  if (account.status === 'signed-out') return t('modelGroups.settings.notConnected');
  const resetAtMs = accountQuotaExhaustedResetMs(account, options);
  return resetAtMs === null ? undefined : quotaResetText(resetAtMs, t, options.nowMs, options.locale);
}

function effectiveSourceForAvailability(source: ModelGroupSource): ModelGroupSource {
  if (source.agentDeviceId) return source;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(source.providerId);
  return hostProviderId ? { ...source, providerId: hostProviderId } : source;
}

function pluginEngineOptionOf(options: readonly SourceOption[], source: ModelGroupSource): SourceOption | undefined {
  if (source.agentDeviceId) return undefined;
  const key = pluginEngineKeyFromProviderId(source.providerId);
  if (!key) return undefined;
  return options.find((item) => item.key === modelGroupSourceKey({ providerId: pluginEngineProviderId(key) }));
}

function poolAccountOf(options: readonly SourceOption[], source: ModelGroupSource) {
  const effective = effectiveSourceForAvailability(source);
  const key = modelGroupSourceKey(effective);
  const option = options.find(item => item.key === key);
  const parent = effective.accountId ? options.find(item => item.key === modelGroupSourceKey({ ...effective, accountId: undefined })) : option;
  const pool = parent?.pool ?? parent?.remotePool;
  const account = effective.accountId ? pool?.accounts.find(item => item.id === effective.accountId)
    : pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
  return { option, parent, pool, account };
}

function runsOnLocalCredits(options: readonly SourceOption[], source: ModelGroupSource): boolean {
  return !source.agentDeviceId && !!creditsBackupOf(poolAccountOf(options, source).account);
}

export function sourceUsesPoolCredits(options: readonly SourceOption[], source: ModelGroupSource): boolean {
  if (source.agentDeviceId || source.accountId) return false;
  const accounts = poolAccountOf(options, source).pool?.accounts;
  return !!accounts && accounts.length > 1 && accounts.some(account => creditsBackupOf(account) !== null);
}

export function codexSourceQuota(
  account: SubscriptionAccountView | undefined, model?: string | null, now = Date.now(),
): { credits: CreditsBackup | null; left: number | null; exhausted: boolean } | null {
  const credits = creditsBackupOf(account);
  const bucket = matchCodexBucketForModel(account?.usage?.codex?.buckets, model ?? undefined, now);
  const windows = [bucket?.primary, bucket?.secondary].flatMap(window =>
    window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
      ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
  const left = windows.length === 0 ? null : Math.round(Math.min(...windows.map(window =>
    window.resetsAtSec != null && window.resetsAtSec * 1000 <= now
      ? 100 : Math.max(0, Math.min(100, 100 - window.usedPercent)))));
  if (left === null && !credits) return null;
  const exhausted = accountUsageLimitFromWindows(windows, now).limited
    || (windows.length === 0 && account?.status === 'limited');
  return { credits, left, exhausted };
}

export function sourceQuotaStatus(
  options: readonly SourceOption[], source: ModelGroupSource, model?: string,
): { credits: CreditsBackup | null; left: number | null; blocked: boolean; usingCredits: boolean } | null {
  const { option, account } = poolAccountOf(options, source);
  const remote = !!source.agentDeviceId;
  if (remote && (source.accountId || !option || !isSameAccountRemoteOpenAiSubscription(source.agentDeviceId, option.provider))) return null;
  const quotaAccount = remote
    ? singleRemoteCreditsAccount(option?.provider, option?.remotePool?.configured ? option.remotePool : undefined)
    : account;
  const status = codexSourceQuota(quotaAccount, model);
  if (!status || (remote && status.left === null)) return null;
  const credits = remote && (quotaAccount?.status !== 'ready' && quotaAccount?.status !== 'limited') ? null : status.credits;
  return {
    credits,
    left: status.left,
    blocked: !!credits && source.allowCredits !== true && status.exhausted,
    usingCredits: !!credits && source.allowCredits === true && status.exhausted,
  };
}

export function isEffectiveSubscriptionAccount(account: SubscriptionAccountView): boolean {
  return !account.paused && !account.apiKey && !isUnusedDefaultAccount(account)
    && account.status !== 'signed-out' && account.status !== 'unavailable';
}

export function sourceDisplayQuotaStatus(options: readonly SourceOption[], source: ModelGroupSource): ReturnType<typeof sourceQuotaStatus> {
  const { option } = poolAccountOf(options, source);
  if (!source.agentDeviceId || source.accountId || !option || option.retained) return sourceQuotaStatus(options, source);
  const accounts = option.remoteGroup
    ? option.remoteGroupAccounts
    : isSameAccountRemoteOpenAiSubscription(source.agentDeviceId, option.provider) ? option.remotePool?.accounts : undefined;
  if (!accounts || (!option.remoteGroup && accounts.length < 2)) return sourceQuotaStatus(options, source);
  const now = Date.now();
  const active = accounts.filter(isEffectiveSubscriptionAccount);
  const computed = computeSettingsAccountsPool(active, 'openai', now);
  let left = computed?.usableNowPercent ?? null;
  if (left === null && option.remoteGroup) {
    const single = active.find(account => codexSourceQuota(account, undefined, now)?.left != null);
    left = codexSourceQuota(single, undefined, now)?.left ?? null;
  }
  return left === null ? null : { left: Math.round(left), credits: null, blocked: false, usingCredits: false };
}

function isAntigravityOption(
  source: Pick<ModelGroupSource, 'providerId'>,
  option?: SourceOption,
  parent?: SourceOption,
): boolean {
  if (isAntigravityProviderId(source.providerId, option?.label ?? parent?.label)) return true;
  const engine = option?.pluginEngine ?? parent?.pluginEngine;
  return engine ? isAntigravityEngine(engine) : false;
}

function normalizedQuotaModel(model?: PluginQuotaModelRef | null): PluginQuotaModelRef | undefined {
  if (!model) return undefined;
  const id = model.id?.trim() ?? '';
  if (id && id !== 'default') return { ...model, id };
  return !id && model.displayName?.trim() ? model : undefined;
}

export function wholeSourceStatus(
  options: readonly SourceOption[],
  source: ModelGroupSource,
  t: TFunction,
  localProvidersLoaded: boolean,
  agent?: ModelGroupCandidate['agentKind'],
  context?: SourceAvailabilityContext,
): Availability {
  const hostProviderId = !source.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(source.providerId) : null;
  if (hostProviderId) {
    const pluginOption = pluginEngineOptionOf(options, source);
    if (pluginOption?.pluginEngine?.suspended) return t('settings.remoteControl.v2.providers.status.paused');
    if (pluginOption?.pluginEngine?.availability.state === 'unavailable') return t('modelGroups.settings.notConnected');
  }
  const effectiveSource = effectiveSourceForAvailability(source);
  const { option, parent, pool, account } = poolAccountOf(options, source);
  if (option?.retained || parent?.retained) return undefined;
  if (!source.agentDeviceId && (
    (source.accountId && pool && !account) ||
    (!option && !parent && localProvidersLoaded && (!pluginEngineKeyFromProviderId(source.providerId) || !!hostProviderId))
  )) return t('modelGroups.settings.notConnected');
  if (account?.paused || option?.provider?.suspended || option?.pluginEngine?.suspended) return t('settings.remoteControl.v2.providers.status.paused');
  const keyAccount = account?.apiKey ?? (!source.agentDeviceId && !source.accountId
    ? options.flatMap(item => item.pool?.accounts ?? []).find(item => item.apiKey?.connectionId === effectiveSource.providerId)?.apiKey : undefined);
  const checks = keyAccount?.checks;
  const scoped = checks?.filter(check => check.agent === agent);
  const poolChecks = scoped?.length ? scoped : checks;
  const holds = poolChecks?.map(check => check.blocked ? check.result?.code : undefined)
    ?? option?.keyChecks?.map(check => check.hold);
  if (holds?.length && holds.every(code => code === 'QUOTA_EXCEEDED' || code === 'AUTH_INVALID')) {
    if (holds.every(code => code === 'QUOTA_EXCEEDED')) return t('modelGroups.settings.billingRecovery');
    if (holds.every(code => code === 'AUTH_INVALID')) return t('modelGroups.settings.invalidKey');
    return t('modelGroups.settings.temporarilyUnavailable');
  }
  if (account?.status === 'signed-out' || (option?.provider ?? parent?.provider)?.connected === false) {
    return t('modelGroups.settings.notConnected');
  }
  const remoteCreditsAllowed = source.agentDeviceId && source.allowCredits
    && sourceQuotaStatus(options, source, context?.models?.[0]?.id ?? undefined)?.credits;
  if (account && !account.apiKey && !runsOnLocalCredits(options, source) && !remoteCreditsAllowed) {
    const knownMultiPool = isAntigravityOption(effectiveSource, option, parent);
    const matchOptions: PluginWindowMatchOptions | undefined = knownMultiPool
      ? { strictModelMatch: true, knownMultiPool: true }
      : undefined;
    const exhausted = accountQuotaUnavailableReason(context?.resolveAccount?.(account) ?? account, t, {
      allowLocalCredits: !source.agentDeviceId,
      models: context?.models,
      matchOptions,
    });
    if (exhausted) return exhausted;
  }
  return option?.usable ? null : undefined;
}

function candidateModelUnavailable(candidate: ModelGroupCandidate, options: readonly SourceOption[]): boolean {
  if (candidate.agentKind === 'acp') {
    const hostProviderId = !candidate.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(candidate.providerId) : null;
    if (hostProviderId) {
      const pluginEngine = pluginEngineOptionOf(options, candidate)?.pluginEngine;
      const hostProvider = options.find((item) => item.key === modelGroupSourceKey({ providerId: hostProviderId }))?.provider;
      if (!pluginEngine || !hostProvider) return false;
      return !resolveHostRoutedPluginProviderModel(pluginEngine, hostProvider, candidate.model);
    }
    const option = options.find((item) => item.key === modelGroupSourceKey(candidate));
    const engine = option?.pluginEngine;
    if (!engine || engine.models.length === 0 || candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL) return false;
    return !engine.models.some(model => model.id === candidate.model);
  }
  const option = options.find((item) => item.key === modelGroupSourceKey(candidate));
  if (!option) return false;
  const agent = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
  const models = option.provider?.models?.[agent];
  if (!models?.length) return false;
  return !models.some(model => model.id === candidate.model);
}

export function candidateStatus(
  route: ModelGroupRoute,
  candidate: ModelGroupCandidate,
  options: readonly SourceOption[],
  traces: RouteTraces,
  t: TFunction,
  localProvidersLoaded: boolean,
  context?: SourceAvailabilityContext,
): Availability {
  const whole = wholeSourceStatus(options, candidate, t, localProvidersLoaded, candidate.agentKind, {
    ...context,
    models: [{ id: candidate.model }],
  });
  if (whole) return whole;
  if (!candidate.agentDeviceId && localProvidersLoaded && candidateModelUnavailable(candidate, options)) {
    return t('modelGroups.settings.notConnected');
  }
  const key = modelGroupCandidateKey(candidate);
  const entries = traces.get(route.id)?.filter(entry => candidate.accountId ? modelGroupCandidateKey(entry) === key
    : modelGroupCandidateBaseKey(modelGroupCandidateKey(entry)) === key);
  if (!entries?.length || entries.some(entry => entry.why === 'off')) return undefined;
  const now = Date.now();
  const reasons = entries.map(entry => {
    if (entry.why === 'cooldown' && typeof entry.coolingUntilMs === 'number' && entry.coolingUntilMs > now) {
      return modelGroupWhyText(entry, t, 'en');
    }
    if (runsOnLocalCredits(options, entry)) return undefined;
    if (candidate.agentDeviceId && candidate.allowCredits
      && sourceQuotaStatus(options, candidate, candidate.model)?.credits) return undefined;
    const window = entry.quota;
    const limited = entry.why === 'limited' || (entry.state === 'picked' && 'limitedUntilMs' in entry);
    if (limited && window && window.usedPercent >= 100 && window.resetAtMs != null && window.resetAtMs > now) {
      return quotaResetText(window.resetAtMs, t);
    }
    return undefined;
  });
  if (reasons.includes(undefined)) return undefined;
  return reasons.every(reason => reason === reasons[0]) ? reasons[0] : t('modelGroups.settings.temporarilyUnavailable');
}
