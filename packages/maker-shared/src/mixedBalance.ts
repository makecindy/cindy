import { matchCodexBucketForModel, type BucketSnapshotLike } from './codexUsageBuckets';
import { effectivePluginWindowMinutes, parsePluginQuotaWindowLabel, selectPluginWindowsForModel, type PluginQuotaModelRef, type PluginQuotaWindow } from './pluginEngineQuota';
import { isShortQuotaWindow, isSinglePluginQuotaPool, quotaWindowGroupKey, selectBestQuotaWindowPool, type MultiPoolAggregation } from './quotaPoolMath';
import {
  QUOTA_EXPIRING_MIN_UNUSED_PERCENT,
  QUOTA_RESET_CRIT_MS,
  QUOTA_RESET_MIN_WINDOW_MS,
  QUOTA_RESET_WARN_MS,
  resetTimeLevel,
  type QuotaLevel,
} from './quotaLevel';
import { claudeModelFamily, matchScopedWindowForModel, scopedWindowBelongsToFamily, type ClaudeScopedUsageWindow } from './subscriptionUsage';

const percent = (value: number): number => Math.round(Math.max(0, Math.min(100, value)));
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function tightestRemainingPercent(remaining: readonly (number | null | undefined)[]): number | null {
  const values = remaining.filter(finite);
  return values.length > 0 ? percent(Math.min(...values)) : null;
}

export function averageRemainingPercent(members: readonly (number | null | undefined)[]): number | null {
  const values = members.filter(finite);
  return values.length > 0 ? percent(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
}

interface ClaudeWindowLike { utilization?: number | null; resetsAt?: number | null }
interface ClaudeScopedWindowLike extends ClaudeWindowLike {
  modelDisplayName?: string | null;
  modelId?: string | null;
}
export interface BalanceAccountUsage {
  claude?: {
    fiveHour?: ClaudeWindowLike | null;
    sevenDay?: ClaudeWindowLike | null;
    scoped?: readonly (ClaudeScopedWindowLike | null | undefined)[] | null;
  } | null;
  codex?: {
    buckets: Record<string, BucketSnapshotLike>;
  } | null;
  plugin?: { windows?: readonly PluginQuotaWindow[] | null } | null;
}

function matchClaudeScopedForModel(
  scoped: readonly (ClaudeScopedWindowLike | null | undefined)[] | null | undefined,
  model: PluginQuotaModelRef,
): ClaudeScopedWindowLike | null {
  if (!Array.isArray(scoped) || scoped.length === 0) return null;
  const normalized: ClaudeScopedUsageWindow[] = [];
  for (const window of scoped) {
    if (!window || !finite(window.utilization)) continue;
    const displayName = typeof window.modelDisplayName === 'string' ? window.modelDisplayName.trim() : '';
    const modelId = typeof window.modelId === 'string' ? window.modelId.trim() : null;
    if (!displayName && !modelId) continue;
    normalized.push({
      utilization: window.utilization,
      resetsAt: window.resetsAt ?? null,
      modelDisplayName: displayName,
      modelId,
    });
  }
  if (normalized.length === 0) return null;
  return matchScopedWindowForModel(normalized, model.id)
    ?? (model.displayName ? matchScopedWindowForModel(normalized, model.displayName) : null);
}

function claudeScopedWindows(
  claude: BalanceAccountUsage['claude'], model?: PluginQuotaModelRef | null,
): readonly (ClaudeScopedWindowLike | null | undefined)[] {
  if (!model) return Array.isArray(claude?.scoped) ? claude.scoped : [];
  const matched = matchClaudeScopedForModel(claude?.scoped, model);
  return matched ? [matched] : [];
}

const codexModelIdOf = (model: PluginQuotaModelRef | null | undefined): string | undefined =>
  model?.id ? model.id.replace(/^chatgpt\//, '') : undefined;

const BRAND_GROUP_TOKENS = new Set([
  'claude', 'gpt', 'codex', 'gemini', 'deepseek', 'qwen', 'glm', 'kimi', 'minimax', 'llama', 'mimo', 'step', 'grok',
]);
const BRAND_GROUP_FILLER_TOKENS = new Set([
  'model', 'models', 'week', 'weekly', '7d', '5h', 'session', 'quota', 'limit', 'and', 'or',
]);

function brandGroupTokensOf(label: string): string[] | null {
  const tokens = (parsePluginQuotaWindowLabel(label).groupName ?? label)
    .toLowerCase()
    .split(/[\s&/,·•|:+()-]+/)
    .filter((token) => token.length > 0 && !BRAND_GROUP_FILLER_TOKENS.has(token));
  if (tokens.length === 0) return null;
  return tokens.every((token) => BRAND_GROUP_TOKENS.has(token)) ? tokens : null;
}

const normalizeMatchText = (value: string): string => value.toLowerCase().replace(/[-_\s]+/g, ' ').trim();

export function labelHasModelScope(label: string | null | undefined): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  return claudeModelFamily(trimmed) !== null || brandGroupTokensOf(trimmed) !== null;
}

export function scopedLabelAppliesToModel(
  label: string | null | undefined,
  model: PluginQuotaModelRef,
): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  const modelFamily = claudeModelFamily(model.id) ?? claudeModelFamily(model.displayName);
  const labelFamily = claudeModelFamily(trimmed);
  if (labelFamily) {
    return modelFamily === labelFamily;
  }
  const brandTokens = brandGroupTokensOf(trimmed);
  if (brandTokens) {
    const haystack = `${model.id ?? ''} ${model.displayName ?? ''}`.toLowerCase();
    return brandTokens.some((token) => (token === 'claude' && modelFamily !== null) || haystack.includes(token));
  }
  if (modelFamily) {
    return scopedWindowBelongsToFamily(
      { utilization: 0, modelId: null, modelDisplayName: trimmed },
      modelFamily,
    );
  }
  const needle = normalizeMatchText(trimmed);
  return Boolean(
    (model.displayName && normalizeMatchText(model.displayName).includes(needle))
    || (model.id && normalizeMatchText(model.id).includes(needle)),
  );
}

export function hasResolvedPluginWindowModels(
  windows: readonly { models?: readonly string[] | null }[] | null | undefined,
): boolean {
  return (windows ?? []).some((window) => Array.isArray(window.models) && window.models.length > 0);
}

export function pluginWindowScopeAppliesToModel(
  window: { label?: string | null; models?: readonly string[] | null },
  model: PluginQuotaModelRef,
  hasResolvedModelScopes: boolean,
): boolean {
  if (!Array.isArray(window.models)) return true;
  if (hasResolvedModelScopes || window.models.length > 0) {
    return Boolean(model.id && window.models.includes(model.id));
  }
  return labelHasModelScope(window.label) && scopedLabelAppliesToModel(window.label, model);
}

const SHORT_WINDOW_MAX_MINUTES = 6 * 60;

function cycleOrBlockedShortRemaining(
  longValues: readonly (number | null | undefined)[],
  shortValues: readonly (number | null | undefined)[],
): number | null {
  const liveLong = longValues.filter(finite);
  const liveShort = shortValues.filter(finite);
  if (liveLong.length === 0) return liveShort.length > 0 ? percent(Math.min(...liveShort)) : null;
  const cycle = percent(Math.min(...liveLong));
  if (liveShort.length > 0 && Math.min(...liveShort) <= 0 && cycle > 0) return 0;
  return cycle;
}

export function windowsRemainingPercent(
  windows: readonly {
    remainingPercent: number;
    resetsAt?: number | null;
    resetsAtMs?: number | null;
    windowMinutes?: number | null;
    kind?: string | null;
    label?: string | null;
    groupKey?: string | null;
    models?: readonly string[] | null;
  }[],
  aggregation: MultiPoolAggregation = 'highest',
): number | null {
  const live = windows
    .filter((window) => finite(window.remainingPercent))
    .map((window) => ({
      ...window,
      resetsAtMs: window.resetsAtMs ?? window.resetsAt ?? null,
    }));
  const singlePool = isSinglePluginQuotaPool(live);
  const selected = selectBestQuotaWindowPool(
    live,
    (window) => isShortQuotaWindow({ kind: window.kind, windowMinutes: window.windowMinutes ?? 0 }),
    (window) => window.groupKey ?? (singlePool ? '' : quotaWindowGroupKey(window)),
    aggregation,
  );
  return selected ? percent(selected.usableNowPercent) : null;
}

export interface PluginWindowMatchOptions {
  strictModelMatch?: boolean;
  knownMultiPool?: boolean;
}

export function accountRemainingPercent(
  usage: BalanceAccountUsage | null | undefined, nowMs: number, model?: PluginQuotaModelRef | null,
  options?: PluginWindowMatchOptions,
): number | null {
  const reported = usage?.plugin?.windows;
  const plugin = (model && reported?.length
    ? selectPluginWindowsForModel(reported, model, nowMs, {
        strictModelMatch: options?.strictModelMatch ?? false,
        includeExpired: false,
        ...(options?.knownMultiPool ? { knownMultiPool: true } : {}),
      }).windows
    : reported
  )?.filter((window) => finite(window.remainingPercent) && (window.resetsAt === undefined || window.resetsAt > nowMs));
  if (plugin?.length) {
    const rawKeyOf = (window: PluginQuotaWindow): string => {
      const modelsKey = window.models?.length ? [...new Set(window.models.map((id) => id.trim().toLowerCase()).filter(Boolean))].sort().join(',') : '';
      return modelsKey || (parsePluginQuotaWindowLabel(window.label).groupName?.toLowerCase() ?? '') || quotaWindowGroupKey({ label: window.label });
    };
    const nonEmptyKeys = new Set(plugin.map(rawKeyOf).filter(Boolean));
    const singlePool = Boolean(model) || nonEmptyKeys.size <= 1;
    const candidates = plugin.map((window) => ({
      ...window,
      resetsAtMs: window.resetsAt ?? null,
    }));
    const selected = selectBestQuotaWindowPool(
      candidates,
      (item) => {
        const mins = effectivePluginWindowMinutes(item);
        return mins !== null && mins > 0 && mins <= SHORT_WINDOW_MAX_MINUTES;
      },
      (window) => (singlePool ? '' : rawKeyOf(window)),
    );
    return selected ? percent(selected.usableNowPercent) : null;
  }
  const live = (used: number | null | undefined, resetsAt: number | null | undefined): number | null =>
    (finite(used) && !(resetsAt != null && resetsAt * 1000 <= nowMs) ? 100 - used : null);
  if (usage?.claude) {
    const claude = usage.claude;
    const longs = [claude.sevenDay, ...claudeScopedWindows(claude, model)]
      .map((window) => (window ? live(window.utilization, window.resetsAt) : null));
    const shorts = [claude.fiveHour ? live(claude.fiveHour.utilization, claude.fiveHour.resetsAt) : null];
    return cycleOrBlockedShortRemaining(longs, shorts);
  }
  if (!usage?.codex) return null;
  const bucket = matchCodexBucketForModel(usage.codex.buckets, codexModelIdOf(model), nowMs);
  const longs: (number | null)[] = [];
  const shorts: (number | null)[] = [];
  for (const window of [bucket?.primary, bucket?.secondary]) {
    if (!window) continue;
    const value = live(window.usedPercent, window.resetsAt);
    if (value === null) continue;
    const mins = window.windowMinutes;
    if (typeof mins === 'number' && Number.isFinite(mins) && mins > 0 && mins <= SHORT_WINDOW_MAX_MINUTES) shorts.push(value);
    else longs.push(value);
  }
  return cycleOrBlockedShortRemaining(longs, shorts);
}

export interface AccountResetSoon {
  level: Exclude<QuotaLevel, 'normal'>;
  remaining: number;
  resetsAt: number;
}

export function accountResetSoon(
  usage: BalanceAccountUsage | null | undefined, nowMs: number, model?: PluginQuotaModelRef | null,
  onRefreshAt?: (atMs: number) => void,
  options?: PluginWindowMatchOptions,
): AccountResetSoon | null {
  const codex = usage?.codex ? matchCodexBucketForModel(usage.codex.buckets, codexModelIdOf(model), nowMs) : null;
  const claude = usage?.claude;
  const pluginWindows = usage?.plugin?.windows?.length
    ? (model
        ? selectPluginWindowsForModel(usage.plugin.windows, model, nowMs, {
            strictModelMatch: options?.strictModelMatch ?? false,
            includeExpired: false,
            ...(options?.knownMultiPool ? { knownMultiPool: true } : {}),
          }).windows
        : usage.plugin.windows)
    : [];
  const windows: { usedPercent: number | null | undefined; resetsAtMs: number | null | undefined; minutes: number | null | undefined }[] = [
    ...[claude?.sevenDay, ...claudeScopedWindows(claude, model)].flatMap((window) => (window
      ? [{ usedPercent: window.utilization, resetsAtMs: (window.resetsAt ?? 0) * 1000, minutes: 10_080 }] : [])),
    ...[codex?.primary, codex?.secondary].flatMap((window) => (window
      ? [{ usedPercent: window.usedPercent, resetsAtMs: (window.resetsAt ?? 0) * 1000, minutes: window.windowMinutes }] : [])),
    ...pluginWindows.map((window) => ({
      usedPercent: 100 - window.remainingPercent, resetsAtMs: window.resetsAt, minutes: effectivePluginWindowMinutes(window),
    })),
  ];
  let found: AccountResetSoon | null = null;
  for (const window of windows) {
    if (!finite(window.usedPercent)) continue;
    if (!finite(window.resetsAtMs) || !window.minutes) continue;
    const leftMs = window.resetsAtMs - nowMs;
    const windowMs = window.minutes * 60_000;
    if (leftMs <= 0 || windowMs <= QUOTA_RESET_MIN_WINDOW_MS) continue;
    const paceAt = window.resetsAtMs - windowMs * (1 - Math.max(0, window.usedPercent) / (100 - QUOTA_EXPIRING_MIN_UNUSED_PERCENT));
    const warnAt = Math.ceil(Math.max(window.resetsAtMs - QUOTA_RESET_WARN_MS, paceAt));
    if (warnAt >= window.resetsAtMs) continue;
    if (nowMs < warnAt) {
      onRefreshAt?.(warnAt);
      continue;
    }
    const critAt = window.resetsAtMs - QUOTA_RESET_CRIT_MS;
    if (nowMs < critAt) onRefreshAt?.(critAt);
    const level = resetTimeLevel(leftMs, true);
    const resetsAt = window.resetsAtMs / 1000;
    if (level === 'normal' || (found && found.resetsAt <= resetsAt)) continue;
    found = { level, remaining: percent(100 - window.usedPercent), resetsAt };
  }
  return found;
}

export interface ExpiringQuota extends AccountResetSoon {
  key: string;
  poolKey?: string;
  name: string;
}

export function earliestExpiringPerAccount<T extends { key: string; resetsAt: number }>(items: readonly T[]): T[] {
  const byAccount = new Map<string, T>();
  for (const item of items) {
    const current = byAccount.get(item.key);
    if (!current || item.resetsAt < current.resetsAt) byAccount.set(item.key, item);
  }
  return [...byAccount.values()];
}

export const EXPIRING_ROWS = 3;

export function sortExpiring<T extends { resetsAt: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.resetsAt - b.resetsAt);
}

export function expiringLeft(items: readonly { remaining: number }[]): number | null {
  if (items.length === 0) return null;
  return Math.round(items.reduce((sum, item) => sum + item.remaining, 0) / items.length);
}
