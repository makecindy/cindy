import type { TFunction } from 'i18next';
import { modelGroupCandidateBaseKey, modelGroupCandidateKey, modelGroupSourceKey,
  type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupSource, type ModelGroupTraceEntry } from '../../../shared/modelGroups';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import { accountUsageLimitFromWindows, claudeAccountUsageLimit } from '../../../shared/accountUsageLimit';
import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

export type RouteTraces = ReadonlyMap<string, readonly ModelGroupTraceEntry[]>;
// null = known usable, undefined = no reliable observation.
type Availability = string | null | undefined;

function quotaResetText(resetAt: number, t: TFunction) {
  const time = new Date(resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return t('modelGroups.settings.quotaResetTime', { time });
}

export function wholeSourceStatus(options: readonly SourceOption[], source: ModelGroupSource, t: TFunction, localProvidersLoaded: boolean, agent?: ModelGroupCandidate['agentKind']): Availability {
  const key = modelGroupSourceKey(source);
  const option = options.find(item => item.key === key);
  const parent = source.accountId ? options.find(item => item.key === modelGroupSourceKey({ ...source, accountId: undefined })) : option;
  if (option?.retained || parent?.retained) return undefined;
  const pool = parent?.pool;
  const account = source.accountId ? pool?.accounts.find(item => item.id === source.accountId)
    : pool?.accounts.length === 1 ? pool.accounts[0] : undefined;
  // A local catalog or pool can confirm removal. An unread pool or remote device cannot.
  if (!source.agentDeviceId && (
    (source.accountId && pool && !account) ||
    (!option && !parent && localProvidersLoaded && !pluginEngineKeyFromProviderId(source.providerId))
  )) return t('modelGroups.settings.notConnected');
  if (account?.paused || option?.provider?.suspended || option?.pluginEngine?.suspended) return t('settings.remoteControl.v2.providers.status.paused');
  // Imported keys also occur as standalone connection rows. Their existing pool view
  // carries the last checks, scoped by harness. A partial hold cannot disable a whole source.
  const keyAccount = account?.apiKey ?? (!source.agentDeviceId && !source.accountId
    ? options.flatMap(item => item.pool?.accounts ?? []).find(item => item.apiKey?.connectionId === source.providerId)?.apiKey : undefined);
  const checks = keyAccount?.checks;
  const scoped = checks?.filter(check => check.agent === agent);
  const relevant = scoped?.length ? scoped : checks;
  if (relevant?.some(check => check.blocked || check.result?.code === 'RATE_LIMITED')) {
    if (!relevant.every(check => check.blocked || check.result?.code === 'RATE_LIMITED')) return undefined;
    if (relevant.every(check => check.result?.code === 'QUOTA_EXCEEDED')) return t('modelGroups.settings.billingRecovery');
    if (relevant.every(check => check.result?.code === 'AUTH_INVALID')) return t('modelGroups.settings.invalidKey');
    if (relevant.every(check => check.result?.code === 'RATE_LIMITED')) return t('modelGroups.settings.rateLimited');
    return t('modelGroups.settings.temporarilyUnavailable');
  }
  if (account?.status === 'signed-out') return t('modelGroups.settings.notConnected');
  if (account?.status === 'unavailable') return t('modelGroups.settings.temporarilyUnavailable');
  if (!agent && account?.status === 'limited' && !account.apiKey) {
    if (parent?.provider?.connected === false) return t('modelGroups.settings.notConnected');
    const kind = pool?.kind ?? parent?.provider?.subscriptionAccountPool ?? pool?.providerId;
    if (kind === 'openai' || account.usage?.codex) {
      // Smart routing gets account windows from codexSource, which projects only
      // the generic bucket, even when there is a named bucket for this model.
      const now = Date.now();
      const bucket = matchCodexBucketForModel(account.usage?.codex?.buckets, undefined, now);
      const windows = [bucket?.primary, bucket?.secondary].flatMap(window =>
        window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
          ? [{ usedPercent: window.usedPercent, resetsAtSec: window.resetsAt }] : []);
      const limit = accountUsageLimitFromWindows(windows, now);
      if (!limit.limited) return undefined;
      return limit.resetAtMs === null ? t('modelGroups.settings.temporarilyUnavailable') : quotaResetText(limit.resetAtMs, t);
    }
    if (kind === 'anthropic' || account.usage?.claude) {
      const reset = claudeAccountUsageLimit(account.usage?.claude ?? null)?.resetAtMs;
      return reset ? quotaResetText(reset, t) : t('modelGroups.settings.temporarilyUnavailable');
    }
    return undefined;
  }
  if (!option || (!option.provider && !option.pluginEngine && !option.usable)) return undefined;
  if (!option.usable) return option.provider?.connected === false
    ? t('modelGroups.settings.notConnected') : t('modelGroups.settings.temporarilyUnavailable');
  return null;
}

export function candidateStatus(route: ModelGroupRoute, candidate: ModelGroupCandidate, options: readonly SourceOption[], traces: RouteTraces, t: TFunction, localProvidersLoaded: boolean): Availability {
  const whole = wholeSourceStatus(options, candidate, t, localProvidersLoaded, candidate.agentKind);
  if (whole) return whole;
  const key = modelGroupCandidateKey(candidate);
  const entries = traces.get(route.id)?.filter(entry => candidate.accountId ? modelGroupCandidateKey(entry) === key
    : modelGroupCandidateBaseKey(modelGroupCandidateKey(entry)) === key);
  // Off entries carry no model health observation and may belong to a different reference.
  if (!entries?.length || entries.some(entry => entry.why === 'off')) return undefined;
  const now = Date.now();
  const reasons = entries.map(entry => {
    if (entry.limitedUntilMs != null && entry.limitedUntilMs > now) {
      return quotaResetText(entry.limitedUntilMs, t);
    }
    if (entry.limitedUntilMs != null && entry.limitedUntilMs <= now) return undefined;
    if (entry.agentDeviceId && whole === undefined && entry.why === 'unavailable') return undefined;
    if ('limitedUntilMs' in entry || entry.why === 'limited' || entry.why === 'unavailable') return t('modelGroups.settings.temporarilyUnavailable');
    return undefined;
  });
  if (reasons.includes(undefined)) return undefined;
  return reasons.every(reason => reason === reasons[0]) ? reasons[0] : t('modelGroups.settings.temporarilyUnavailable');
}
