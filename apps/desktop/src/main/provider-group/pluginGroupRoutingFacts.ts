import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  pluginWindowScopeAppliesToModel,
  scopedLabelAppliesToModel,
} from '@cindy/maker-shared/mixed-balance';
import { parseGhostHarnessUsage, routableHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import { PLUGIN_ENGINES_INVOKE, PLUGIN_ENGINE_DEFAULT_MODEL, isPluginEngineModelDisabled, type PluginEngineView } from '../../shared/pluginEngines.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL, type SubscriptionPoolView } from '../../shared/subscriptionAccounts.js';
import { parseRemoteSubscriptionPool } from '../../shared/remoteSubscriptionPool.js';
import { coolingScope } from './cooling.js';
import { quotaWindowsScheduleState, PROVIDER_GROUP_USAGE_MAX_AGE_MS } from './usage.js';

export interface PluginGroupAccountFacts {
  eligible: boolean;
  providerId?: string;
  models?: ReadonlySet<string>;
  cooldown?: Readonly<Record<string, number>>;
  usage?: GhostHarnessUsage;
}

export type PluginGroupQuotaFacts = readonly PluginGroupAccountFacts[] | null;

export function pluginGroupOffersModel(engine: PluginEngineView, model: string): boolean {
  if (isPluginEngineModelDisabled(model, engine.disabledModels?.map(item => item.id))) return false;
  return model === PLUGIN_ENGINE_DEFAULT_MODEL ? engine.defaultModelAllowed !== false
    : engine.models.some(item => item.id === model);
}

export function pluginGroupQuotaFromPool(pool: SubscriptionPoolView): PluginGroupQuotaFacts {
  return pool.accounts.map(account => ({
    eligible: !account.paused && (account.status === 'ready' || account.status === 'limited') && !account.authIssue,
    providerId: pool.providerId,
    cooldown: account.coolingScopes,
    usage: parseGhostHarnessUsage(account.usage?.plugin),
  }));
}

export async function readRemotePluginGroupQuota(
  invoke: (channel: string, args: unknown[]) => Promise<{ ok: true; result: unknown } | { ok: false }>,
  engine: PluginEngineView,
  now: number,
): Promise<PluginGroupQuotaFacts> {
  if (engine.accounts?.methods.length) {
    const result = await invoke(SUBSCRIPTION_ACCOUNTS_CHANNEL, [{ action: 'read', providerId: engine.providerId }]);
    return result.ok ? pluginGroupQuotaFromPool(parseRemoteSubscriptionPool(result.result, engine.providerId, now)) : null;
  }
  if (!engine.reportsUsage) return null;
  const result = await invoke(PLUGIN_ENGINES_INVOKE.USAGE, [engine.key]);
  return result.ok ? [{ eligible: true, providerId: engine.providerId, usage: parseGhostHarnessUsage(result.result) }] : null;
}

function pluginGroupWindowsForModel(
  windows: NonNullable<GhostHarnessUsage['windows']>,
  model: string | null | undefined,
  providerId: string | undefined,
): NonNullable<GhostHarnessUsage['windows']> {
  const concrete = typeof model === 'string' ? model.trim() : '';
  const labelModel = concrete && concrete !== PLUGIN_ENGINE_DEFAULT_MODEL && concrete !== 'unknown' ? { id: concrete } : null;
  const scoped = providerId && isAntigravityProviderId(providerId) && labelModel
    && windows.some(window => labelHasModelScope(window.label) && scopedLabelAppliesToModel(window.label, labelModel))
    ? windows.filter(window => window.models
      || !labelHasModelScope(window.label) || scopedLabelAppliesToModel(window.label, labelModel))
    : windows;
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(scoped);
  return scoped.filter(window => !window.models
    || (!!model && pluginWindowScopeAppliesToModel(window, { id: model }, hasResolvedModelScopes)));
}

export function pluginGroupUsageState(facts: PluginGroupQuotaFacts | undefined, model: string | null | undefined, now: number) {
  const unknown = { ...quotaWindowsScheduleState([], now), available: true };
  if (!facts) return unknown;
  const ready = facts.filter(account => account.eligible && (!model || model === PLUGIN_ENGINE_DEFAULT_MODEL
    || !account.models || account.models.has(model)));
  if (!ready.length) return { ...unknown, available: false };
  const states = ready.map(account => {
    const usage = routableHarnessUsage(account.usage);
    const allWindows = usage?.windows ?? [];
    const live = usage && usage.updatedAt >= now - PROVIDER_GROUP_USAGE_MAX_AGE_MS
      ? pluginGroupWindowsForModel(allWindows, model, account.providerId)
        .filter(window => window.resetsAt === undefined || window.resetsAt > now) : [];
    const full = live.filter(window => window.remainingPercent <= 0);
    const timed = live.flatMap(window => window.windowMinutes ? [{
      usedPercent: 100 - window.remainingPercent, resetAtMs: window.resetsAt ?? null, windowMs: window.windowMinutes * 60_000,
    }] : []);
    const cooldown = Math.max(account.cooldown?.[''] ?? 0, model ? account.cooldown?.['model:' + model] ?? 0 : 0,
      model ? account.cooldown?.[coolingScope(model)] ?? 0 : 0);
    const reset = full.length && full.every(window => window.resetsAt !== undefined)
      ? Math.max(...full.map(window => window.resetsAt!)) : null;
    return {
      ...quotaWindowsScheduleState(timed, now),
      limited: full.length > 0 || cooldown > now,
      resetAtMs: full.length && reset === null ? null : Math.max(reset ?? 0, cooldown > now ? cooldown : 0) || null,
      available: true,
    };
  });
  const usable = states.filter(state => !state.limited);
  if (usable.length) return usable.sort((a, b) => (b.urgency ?? -1) - (a.urgency ?? -1))[0]!;
  const resets = states.flatMap(state => state.resetAtMs === null ? [] : [state.resetAtMs]);
  return { ...states[0]!, resetAtMs: resets.length ? Math.min(...resets) : null };
}
