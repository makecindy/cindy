import type {
  ModelGroupAppliedException,
  ModelGroupAgentKind,
  ModelGroupResolvedRoute,
  ModelGroupResolveResult,
  ModelGroupRouteNote,
  ModelGroupTraceEntry,
} from './modelGroups.js';

export function modelGroupHarnessLabel(agentKind: ModelGroupAgentKind): string | undefined {
  switch (agentKind) {
    case 'cc': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'pi': return 'Pi';
    case 'acp': return undefined;
  }
}

export type ModelGroupTranslate = (key: string, values?: Record<string, unknown>) => string;

export type ModelGroupLocationName = (agentDeviceId: string) => string;

export type ModelGroupRouteNoteBody = ModelGroupRouteNote;

function formatReset(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
}

export function modelGroupWhyText(
  entry: Pick<ModelGroupTraceEntry, 'why' | 'quota' | 'limitedUntilMs' | 'reservePercent' | 'coolingUntilMs' | 'cooldownRemainingSeconds' | 'cooldownKind' | 'cooldownScope'> & { sourceName?: string },
  t: ModelGroupTranslate,
  locale: string,
  picked?: Pick<ModelGroupTraceEntry, 'why' | 'quota'> | null,
): string {
  const left = entry.quota ? Math.max(0, Math.round(100 - entry.quota.usedPercent)) : null;
  const reset = entry.quota?.resetAtMs ? formatReset(entry.quota.resetAtMs, locale) : null;
  if (entry.why === 'cooldown') {
    const details = [entry.cooldownKind ? t(`modelGroups.cooldownKind.${entry.cooldownKind}`) : '', entry.cooldownScope ? t(`modelGroups.cooldownScope.${entry.cooldownScope}`) : ''].filter(Boolean).join(' · ');
    const remaining = entry.cooldownRemainingSeconds;
    const timing = typeof remaining === 'number' && Number.isFinite(remaining) && remaining >= 0
      ? t('modelGroups.why.cooldownUntil', { seconds: remaining })
      : t('modelGroups.settings.temporarilyUnavailable');
    return [details, timing].filter(Boolean).join(' · ');
  }
  if (entry.why === 'belowReserve') {
    return typeof entry.reservePercent === 'number' && entry.reservePercent > 0
      ? t('modelGroups.why.belowReservePercent', { percent: entry.reservePercent })
      : t('modelGroups.why.belowReserve');
  }
  if (entry.why === 'expiring') {
    return left !== null && reset
      ? t('modelGroups.why.expiringQuota', { left, reset })
      : t('modelGroups.why.expiring');
  }
  if (entry.why === 'usageHabit') {
    return left !== null
      ? t('modelGroups.why.usageHabitQuota', { left })
      : t('modelGroups.why.usageHabit');
  }
  if (entry.why === 'autoBalance') {
    return left !== null
      ? t('modelGroups.why.autoBalanceQuota', { left })
      : t('modelGroups.why.autoBalance');
  }
  if (entry.why === 'limited' || entry.why === 'soonest') {
    return entry.limitedUntilMs
      ? t(`modelGroups.why.${entry.why}Until`, { reset: formatReset(entry.limitedUntilMs, locale) })
      : t(`modelGroups.why.${entry.why}`);
  }
  if (entry.why === 'creditsFallback') {
    return entry.sourceName
      ? t('modelGroups.why.creditsFallbackSource', { source: entry.sourceName })
      : t('modelGroups.why.creditsFallback');
  }
  if (entry.why === 'headroom' && left !== null) return t('modelGroups.why.headroomQuota', { left });
  if (entry.why === 'standby' && left !== null && reset) {
    const resetsLaterThanPicked = !picked
      || (picked.why === 'expiring'
        && typeof picked.quota?.resetAtMs === 'number'
        && typeof entry.quota?.resetAtMs === 'number'
        && entry.quota.resetAtMs > picked.quota.resetAtMs);
    return resetsLaterThanPicked
      ? t('modelGroups.why.standbyQuota', { left, reset })
      : t('modelGroups.why.standbyQuotaNeutral', { left, reset });
  }
  return t(`modelGroups.why.${entry.why}`);
}

export function modelGroupExceptionText(exceptions: readonly ModelGroupAppliedException[] | undefined, t: ModelGroupTranslate): string {
  return (exceptions ?? []).map((item) => (item.type === 'hours'
    ? t('modelGroups.why.exceptionHours', { name: item.viaRouteName ?? '' })
    : t(`modelGroups.why.${item.type === 'image' ? 'exceptionImage' : 'exceptionImageFallback'}`))).join(t('modelGroups.why.separator'));
}

export function modelGroupSourceLabel(
  entry: { sourceName: string; agentDeviceId?: string | null },
  locationName: ModelGroupLocationName,
  t: ModelGroupTranslate,
): string {
  if (!entry.agentDeviceId) return entry.sourceName;
  const device = locationName(entry.agentDeviceId);
  if (device.startsWith(`${entry.sourceName} · `)) return device;
  return t('newChat.modelSelector.unified.railRemoteProvider', { provider: entry.sourceName, device });
}

export function modelGroupSwitchOfferModelLabel(
  offer: { modelName: string; sourceName: string; agentDeviceId?: string | null },
  locationName: ModelGroupLocationName,
  t: ModelGroupTranslate,
): string {
  return `${offer.modelName} · ${modelGroupSourceLabel(offer, locationName, t)}`;
}

export function modelGroupSkippedSourcesText(
  trace: readonly ModelGroupTraceEntry[] | undefined,
  t: ModelGroupTranslate,
  locale: string,
  locationName: ModelGroupLocationName,
): string {
  return (trace ?? []).filter((entry) => entry.state === 'skipped').map((entry) => t('modelGroups.picker.skippedSource', {
    source: entry.why === 'cooldown' ? entry.modelName : modelGroupSwitchOfferModelLabel(entry, locationName, t),
    reason: modelGroupWhyText(entry, t, locale),
  })).join(t('modelGroups.why.separator'));
}

export function buildModelGroupRouteNote(
  result: ModelGroupResolveResult | null,
  keptModelName: string,
  t: ModelGroupTranslate,
  locale: string,
  locationName: ModelGroupLocationName,
  harnessName?: (route: Pick<ModelGroupResolvedRoute, 'agentKind' | 'providerId'>) => string | undefined,
): ModelGroupRouteNoteBody | null {
  if (!result || result.outcome === 'missing') return null;
  if (result.outcome !== 'routed') {
    return { pluginName: result.groupName, outcome: 'kept', modelName: keptModelName, why: 'unavailable-route', source: 'model-group' };
  }
  return {
    pluginName: result.groupName,
    outcome: 'routed',
    modelName: [
      result.modelName,
      modelGroupSourceLabel({ sourceName: result.sourceName, agentDeviceId: result.route.agentDeviceId }, locationName, t),
      harnessName?.(result.route) ?? modelGroupHarnessLabel(result.route.agentKind),
    ].filter(Boolean).join(' · '),
    ...(result.route.effort ? { effort: result.route.effort } : {}),
    reason: [
      modelGroupExceptionText(result.exceptions, t),
      modelGroupSkippedSourcesText(result.trace.filter(entry => entry.why === 'cooldown'), t, locale, locationName),
      modelGroupWhyText({
        why: result.why, quota: result.quota, sourceName: result.sourceName,
        limitedUntilMs: result.trace.find((entry) => entry.state === 'picked')?.limitedUntilMs,
      }, t, locale),
    ].filter(Boolean).join(t('modelGroups.why.separator')),
    source: 'model-group',
  };
}
