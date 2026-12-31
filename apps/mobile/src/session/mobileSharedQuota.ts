import {
  hasResolvedPluginWindowModels,
  labelHasModelScope,
  pluginWindowScopeAppliesToModel,
  scopedLabelAppliesToModel,
} from '@cindy/maker-shared/mixed-balance';
import type { PluginQuotaModelRef } from '@cindy/maker-shared/plugin-engine-quota';
import {
  quotaWindowGroupKey,
  type QuotaPoolMemberInput,
  type QuotaPoolWindow,
} from '@cindy/maker-shared/quota-pool-math';
import { isProviderShareAgentDeviceId } from './providerShareAgentDevice';

export interface SharedQuotaAccount { windows: QuotaPoolWindow[]; plan?: string }
export type SharedQuotaAccounts = ReadonlyMap<string, readonly SharedQuotaAccount[]>;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseWindow(raw: unknown): QuotaPoolWindow[] {
  const value = record(raw);
  if (!value) return [];
  const { kind, label, remainingPercent, resetsAt, windowMinutes, models } = value;
  if (kind !== 'session' && kind !== 'week' && kind !== 'scoped') return [];
  if (typeof remainingPercent !== 'number' || !Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100) return [];
  if (resetsAt !== null && (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt))) return [];
  if (models !== undefined && (!Array.isArray(models) || models.length > 200
    || !models.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256))) return [];
  return [{
    kind, remainingPercent, resetsAtMs: resetsAt,
    windowMinutes: typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0
      ? windowMinutes : kind === 'session' ? 300 : 10_080,
    label: typeof label === 'string' ? label.slice(0, 128) : null,
    ...(models ? { models } : {}),
  }];
}

export function collectSharedQuotaAccounts(raw: unknown, into = new Map<string, SharedQuotaAccount[]>()) {
  const sources = record(record(raw)?.sharedQuotaAccounts);
  if (!sources) return into;
  for (const [deviceId, accounts] of Object.entries(sources)) {
    if (!isProviderShareAgentDeviceId(deviceId) || !Array.isArray(accounts) || accounts.length > 512) continue;
    const rows = accounts.map((rawAccount): SharedQuotaAccount => {
      const account = record(rawAccount);
      const tier = account?.capacityTier;
      return {
        windows: account?.state === 'ready' && Array.isArray(account.windows)
          ? account.windows.slice(0, 32).flatMap(parseWindow) : [],
        ...(typeof tier === 'string' && /^[a-z0-9-]{1,32}$/.test(tier) ? { plan: tier } : {}),
      };
    });
    into.set(deviceId, rows);
  }
  return into;
}

export function sharedQuotaMembers(
  accounts: readonly SharedQuotaAccount[], deviceId: string, providerId: string, name: string,
  model: PluginQuotaModelRef | null, nowMs: number, onRefreshAt?: (atMs: number) => void,
): QuotaPoolMemberInput[] {
  return accounts.flatMap(({ windows: all, plan }, index): QuotaPoolMemberInput[] => {
    const resolved = hasResolvedPluginWindowModels(all);
    const hasAccountLimit = all.some((window) => window.kind !== 'scoped' && !window.models);
    const windows = all.filter((window) => {
      if (window.resetsAtMs !== null && window.resetsAtMs <= nowMs) return false;
      if (window.models) {
        return model ? pluginWindowScopeAppliesToModel(window, model, resolved)
          : window.models.length > 0 || (!resolved && labelHasModelScope(window.label));
      }
      if (!model) return window.kind !== 'scoped' || !hasAccountLimit;
      return (window.kind !== 'scoped' && !labelHasModelScope(window.label)) || scopedLabelAppliesToModel(window.label, model);
    });
    if (windows.length === 0) return [];
    for (const window of windows) if (window.resetsAtMs !== null) onRefreshAt?.(window.resetsAtMs);
    const groups = [...new Set(windows.map(quotaWindowGroupKey).filter(Boolean))].sort();
    const key = JSON.stringify([deviceId, providerId, index, groups]);
    return [{
      id: key, dedupeKey: key, family: providerId, plan: plan ?? null, name,
      windows: model ? windows.map((window) => ({ ...window, groupKey: '' })) : windows,
      multiPoolAggregation: model ? 'tightest' : 'highest',
    }];
  });
}
