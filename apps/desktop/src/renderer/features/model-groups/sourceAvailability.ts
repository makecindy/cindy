import i18next, { type TFunction } from 'i18next';
import { modelGroupCandidateBaseKey, modelGroupCandidateKey, modelGroupSourceKey,
  type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupSource, type ModelGroupTraceEntry } from '../../../shared/modelGroups';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { accountUsageLimitFromWindows, claudeAccountUsageLimit } from '../../../shared/accountUsageLimit';
import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import { PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { creditsBackupOf, type CreditsBackup } from './creditsBackup';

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

function poolAccountOf(options: readonly SourceOption[], source: ModelGroupSource) {
  const key = modelGroupSourceKey(source);
  const option = options.find(item => item.key === key);
  const parent = source.accountId ? options.find(item => item.key === modelGroupSourceKey({ ...source, accountId: undefined })) : option;
  const pool = parent?.pool;
  const account = source.accountId ? pool?.accounts.find(item => item.id === source.accountId)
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

export function sourceCreditsStatus(
  options: readonly SourceOption[], source: ModelGroupSource, model?: string,
): { credits: CreditsBackup; left: number | null; blocked: boolean } | null {
  if (source.agentDeviceId) return null;
  const { account } = poolAccountOf(options, source);
  const credits = creditsBackupOf(account);
  if (!credits) return null;
  const now = Date.now();
  const bucket = matchCodexBucketForModel(account?.usage?.codex?.buckets, model, now);
  const windows = [bucket?.primary, bucket?.secondary].flatMap(window =>
    window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
      ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
  const left = windows.length === 0 ? null : Math.round(Math.min(...windows.map(window =>
    window.resetsAtSec != null && window.resetsAtSec * 1000 <= now
      ? 100 : Math.max(0, Math.min(100, 100 - window.usedPercent)))));
  const exhausted = accountUsageLimitFromWindows(windows, now).limited
    || (windows.length === 0 && account?.status === 'limited');
  return { credits, left, blocked: source.allowCredits !== true && exhausted };
}

export function wholeSourceStatus(options: readonly SourceOption[], source: ModelGroupSource, t: TFunction, localProvidersLoaded: boolean, agent?: ModelGroupCandidate['agentKind']): Availability {
  const { option, parent, pool, account } = poolAccountOf(options, source);
  if (option?.retained || parent?.retained) return undefined;
  if (!source.agentDeviceId && (
    (source.accountId && pool && !account) ||
    (!option && !parent && localProvidersLoaded && !pluginEngineKeyFromProviderId(source.providerId))
  )) return t('modelGroups.settings.notConnected');
  if (account?.paused || option?.provider?.suspended || option?.pluginEngine?.suspended) return t('settings.remoteControl.v2.providers.status.paused');
  const keyAccount = account?.apiKey ?? (!source.agentDeviceId && !source.accountId
    ? options.flatMap(item => item.pool?.accounts ?? []).find(item => item.apiKey?.connectionId === source.providerId)?.apiKey : undefined);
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
  if (account?.status === 'limited' && !account.apiKey && !runsOnLocalCredits(options, source)) {
    const kind = pool?.kind ?? parent?.provider?.subscriptionAccountPool ?? pool?.providerId;
    if (kind === 'openai' || account.usage?.codex) {
      const now = Date.now();
      const bucket = matchCodexBucketForModel(account.usage?.codex?.buckets, undefined, now);
      const windows = [bucket?.primary, bucket?.secondary].flatMap(window =>
        window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
          ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
      const limit = accountUsageLimitFromWindows(windows, now);
      if (!limit.limited) return undefined;
      return limit.resetAtMs === null ? undefined : quotaResetText(limit.resetAtMs, t);
    }
    if (kind === 'anthropic' || account.usage?.claude) {
      const reset = claudeAccountUsageLimit(account.usage?.claude ?? null)?.resetAtMs;
      return reset ? quotaResetText(reset, t) : undefined;
    }
    return undefined;
  }
  return option?.usable ? null : undefined;
}

function candidateModelUnavailable(candidate: ModelGroupCandidate, option: SourceOption | undefined): boolean {
  if (!option) return false;
  if (candidate.agentKind === 'acp') {
    const engine = option.pluginEngine;
    if (!engine || engine.models.length === 0 || candidate.model === PLUGIN_ENGINE_DEFAULT_MODEL) return false;
    return !engine.models.some(model => model.id === candidate.model);
  }
  const agent = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
  const models = option.provider?.models?.[agent];
  if (!models?.length) return false;
  return !models.some(model => model.id === candidate.model);
}

export function candidateStatus(route: ModelGroupRoute, candidate: ModelGroupCandidate, options: readonly SourceOption[], traces: RouteTraces, t: TFunction, localProvidersLoaded: boolean): Availability {
  const whole = wholeSourceStatus(options, candidate, t, localProvidersLoaded, candidate.agentKind);
  if (whole) return whole;
  if (!candidate.agentDeviceId && localProvidersLoaded
    && candidateModelUnavailable(candidate, options.find(item => item.key === modelGroupSourceKey(candidate)))) {
    return t('modelGroups.settings.notConnected');
  }
  const key = modelGroupCandidateKey(candidate);
  const entries = traces.get(route.id)?.filter(entry => candidate.accountId ? modelGroupCandidateKey(entry) === key
    : modelGroupCandidateBaseKey(modelGroupCandidateKey(entry)) === key);
  if (!entries?.length || entries.some(entry => entry.why === 'off')) return undefined;
  const now = Date.now();
  const reasons = entries.map(entry => {
    if (runsOnLocalCredits(options, entry)) return undefined;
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
