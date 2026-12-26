import { buildPluginEngineUsagePresentation, matchPluginEngineQuotaGroup, type PluginEngineQuotaGroup } from './pluginEngineUsage';
import { quotaLevelFromRemaining, strongerQuotaLevel, type QuotaLevel } from './quotaLevel';

export interface PluginQuotaWindow {
  label: string;
  remainingPercent: number;
  resetsAt?: number;
  windowMinutes?: number;
  models?: readonly string[];
}

export interface PluginQuotaBalance {
  currency: string;
  amount: string;
}

export interface PluginQuotaSnapshot {
  updatedAt: number;
  windows?: readonly PluginQuotaWindow[];
  balances?: readonly PluginQuotaBalance[];
}

export interface PluginQuotaModelRef {
  id?: string | null;
  displayName?: string | null;
  group?: string | null;
}

export interface ParsedPluginQuotaWindowLabel {
  groupName: string | null;
  periodText: string | null;
  inferredMinutes: number | null;
}

export interface SelectedPluginQuotaWindows {
  windows: PluginQuotaWindow[];
  matchedModel: boolean;
  singleGroup: boolean;
  groupName: string | null;
}

export interface PluginEngineQuotaOverview {
  primary: PluginQuotaWindow | null;
  primaryWindowMinutes: number | null;
  shortWindow: PluginQuotaWindow | null;
  limited: boolean;
  exhaustedWindow: PluginQuotaWindow | null;
  recoveryResetsAt: number | null;
  shortLow: boolean;
  liveWindows: PluginQuotaWindow[];
  expiredWindows: PluginQuotaWindow[];
}

export const PLUGIN_FIVE_HOUR_WINDOW_MINUTES = 5 * 60;
export const PLUGIN_WEEKLY_WINDOW_MINUTES = 7 * 24 * 60;

const SHORT_WINDOW_MAX_MINUTES = 6 * 60;
const WEEKLY_WINDOW_MIN_MINUTES = 6 * 24 * 60;
const WEEKLY_WINDOW_MAX_MINUTES = 8 * 24 * 60;
const MAX_WINDOW_MINUTES = 527_040;

const NAMED_PERIOD_MINUTES: Readonly<Record<string, number>> = {
  hour: 60,
  hourly: 60,
  每小时: 60,
  每小時: 60,
  day: 1440,
  daily: 1440,
  日限: 1440,
  每日: 1440,
  今日: 1440,
  week: PLUGIN_WEEKLY_WINDOW_MINUTES,
  weekly: PLUGIN_WEEKLY_WINDOW_MINUTES,
  周限: PLUGIN_WEEKLY_WINDOW_MINUTES,
  本周: PLUGIN_WEEKLY_WINDOW_MINUTES,
  每周: PLUGIN_WEEKLY_WINDOW_MINUTES,
  週限: PLUGIN_WEEKLY_WINDOW_MINUTES,
  本週: PLUGIN_WEEKLY_WINDOW_MINUTES,
  每週: PLUGIN_WEEKLY_WINDOW_MINUTES,
  month: 30 * 1440,
  monthly: 30 * 1440,
  月限: 30 * 1440,
  本月: 30 * 1440,
  每月: 30 * 1440,
};

const PERIOD_UNIT_MINUTES: Readonly<Record<string, number>> = {
  m: 1,
  min: 1,
  mins: 1,
  minute: 1,
  minutes: 1,
  分: 1,
  分钟: 1,
  分鐘: 1,
  h: 60,
  hr: 60,
  hrs: 60,
  hour: 60,
  hours: 60,
  时: 60,
  小时: 60,
  時: 60,
  小時: 60,
  d: 1440,
  day: 1440,
  days: 1440,
  天: 1440,
  日: 1440,
  w: PLUGIN_WEEKLY_WINDOW_MINUTES,
  wk: PLUGIN_WEEKLY_WINDOW_MINUTES,
  week: PLUGIN_WEEKLY_WINDOW_MINUTES,
  weeks: PLUGIN_WEEKLY_WINDOW_MINUTES,
  周: PLUGIN_WEEKLY_WINDOW_MINUTES,
  週: PLUGIN_WEEKLY_WINDOW_MINUTES,
};

const GENERIC_GROUP_TOKENS = new Set([
  'model',
  'models',
  'and',
  'or',
  'the',
  'for',
  'of',
  'with',
  'via',
  'in',
  'on',
  'all',
  'other',
  'others',
  'default',
  'quota',
  'limit',
  'limits',
  'usage',
  'window',
  'remaining',
  'tier',
  'plan',
  'group',
  'pro',
  'flash',
  'mini',
  'nano',
  'lite',
  'fast',
  'max',
  'ultra',
  'oss',
  'preview',
  'latest',
  'beta',
  'alpha',
  'thinking',
  'reasoning',
  'chat',
  'code',
  'coding',
]);

export function clampPluginQuotaPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

export function formatPluginQuotaPercent(value: number): string {
  const clamped = clampPluginQuotaPercent(value);
  if (clamped < 100 && clamped >= 99.5) {
    return `${(Math.floor(clamped * 10) / 10).toFixed(1)}%`;
  }
  if (Math.abs(clamped - Math.round(clamped)) < 0.05) return `${Math.round(clamped)}%`;
  return `${clamped.toFixed(1).replace(/\.0$/, '')}%`;
}

function parsePeriodMinutes(text: string): number | null {
  const key = text.trim().toLowerCase();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_PERIOD_MINUTES, key)) {
    return NAMED_PERIOD_MINUTES[key]!;
  }
  const match = /^(\d{1,6})\s*([a-z\u4e00-\u9fff]+)$/.exec(key);
  if (!match) return null;
  const unit = PERIOD_UNIT_MINUTES[match[2]!];
  if (!unit) return null;
  const minutes = unit * Number(match[1]);
  return minutes >= 1 && minutes <= MAX_WINDOW_MINUTES ? minutes : null;
}

export function parsePluginQuotaWindowLabel(label: string): ParsedPluginQuotaWindowLabel {
  const trimmed = label.trim();
  if (!trimmed) return { groupName: null, periodText: null, inferredMinutes: null };

  const directMinutes = parsePeriodMinutes(trimmed);
  if (directMinutes !== null) {
    return { groupName: null, periodText: trimmed, inferredMinutes: directMinutes };
  }

  const separatorIndex = trimmed.lastIndexOf(' · ');
  if (separatorIndex > 0) {
    const prefix = trimmed.slice(0, separatorIndex).trim();
    const suffix = trimmed.slice(separatorIndex + 3).trim();
    const suffixMinutes = parsePeriodMinutes(suffix);
    if (prefix && suffix && suffixMinutes !== null) {
      return {
        groupName: prefix,
        periodText: suffix,
        inferredMinutes: suffixMinutes,
      };
    }
  }

  return { groupName: null, periodText: null, inferredMinutes: null };
}

export function effectivePluginWindowMinutes(window: Pick<PluginQuotaWindow, 'label' | 'windowMinutes'>): number | null {
  if (typeof window.windowMinutes === 'number' && Number.isFinite(window.windowMinutes) && window.windowMinutes > 0) {
    return window.windowMinutes;
  }
  return parsePluginQuotaWindowLabel(window.label).inferredMinutes;
}

function isLiveWindow(window: PluginQuotaWindow, nowMs: number): boolean {
  return window.resetsAt === undefined || !Number.isFinite(window.resetsAt) || window.resetsAt > nowMs;
}

function compareByDurationAscending(a: PluginQuotaWindow, b: PluginQuotaWindow): number {
  const minA = effectivePluginWindowMinutes(a);
  const minB = effectivePluginWindowMinutes(b);
  if (minA !== null && minB !== null && minA !== minB) return minA - minB;
  if (minA !== null && minB === null) return -1;
  if (minA === null && minB !== null) return 1;
  const resetA = typeof a.resetsAt === 'number' && Number.isFinite(a.resetsAt) ? a.resetsAt : null;
  const resetB = typeof b.resetsAt === 'number' && Number.isFinite(b.resetsAt) ? b.resetsAt : null;
  if (resetA !== null && resetB !== null && resetA !== resetB) return resetA - resetB;
  return 0;
}

function sortByDurationAscending(windows: readonly PluginQuotaWindow[]): PluginQuotaWindow[] {
  return windows
    .map((window, index) => ({ window, index }))
    .sort((left, right) => compareByDurationAscending(left.window, right.window) || left.index - right.index)
    .map((entry) => entry.window);
}

function extractMatchingTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const parts = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const part of parts) {
    if (part.length < 2) continue;
    if (/^\d+$/.test(part)) continue;
    if (GENERIC_GROUP_TOKENS.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

function matchGroupNameForModel(
  groupNames: readonly string[],
  model: PluginQuotaModelRef | null | undefined,
): string | null {
  if (!model) return null;
  const modelId = model.id?.trim() ?? '';
  const displayName = model.displayName?.trim() ?? '';
  const modelGroup = model.group?.trim() ?? '';
  if (!displayName && (!modelId || modelId === 'default') && !modelGroup) return null;

  if (modelGroup) {
    const exact = groupNames.find((name) => name.toLowerCase() === modelGroup.toLowerCase());
    if (exact) return exact;
  }

  const modelTokens = extractMatchingTokens(`${displayName} ${modelId === 'default' ? '' : modelId} ${modelGroup}`);
  if (modelTokens.size === 0) return null;

  let bestName: string | null = null;
  let bestScore = 0;
  let tie = false;
  for (const groupName of groupNames) {
    const groupTokens = extractMatchingTokens(groupName);
    let score = 0;
    for (const token of groupTokens) {
      if (modelTokens.has(token)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestName = groupName;
      tie = false;
    } else if (score > 0 && score === bestScore) {
      tie = true;
    }
  }
  return bestScore > 0 && !tie ? bestName : null;
}

function validWindows(windows: readonly PluginQuotaWindow[] | null | undefined): PluginQuotaWindow[] {
  return (windows ?? []).filter(
    (row) => typeof row.remainingPercent === 'number' && Number.isFinite(row.remainingPercent),
  );
}

export function selectPluginWindowsForModel(
  rawWindows: readonly PluginQuotaWindow[] | null | undefined,
  model: PluginQuotaModelRef | null | undefined,
  nowMs: number,
  options?: {
    strictModelMatch?: boolean;
    includeExpired?: boolean;
    knownMultiPool?: boolean;
  },
): SelectedPluginQuotaWindows {
  const all = validWindows(rawWindows);
  if (all.length === 0) {
    return { windows: [], matchedModel: false, singleGroup: true, groupName: null };
  }
  const filterExpired = (rows: readonly PluginQuotaWindow[]): PluginQuotaWindow[] =>
    options?.includeExpired === false ? rows.filter((row) => isLiveWindow(row, nowMs)) : [...rows];

  const pickTightest = (rows: readonly PluginQuotaWindow[]) => {
    const live = rows.filter((row) => isLiveWindow(row, nowMs));
    return (live.length > 0 ? live : rows).reduce<PluginQuotaWindow | undefined>(
      (lowest, row) => (!lowest || row.remainingPercent < lowest.remainingPercent ? row : lowest),
      undefined,
    );
  };

  const modelId = model?.id?.trim() ?? '';
  const hasExplicitModelScopes = all.some((row) => Array.isArray(row.models) && row.models.length > 0);
  if (hasExplicitModelScopes) {
    const shared = all.filter((row) => !Array.isArray(row.models));
    const scoped = modelId && modelId !== 'default'
      ? all.filter((row) => Array.isArray(row.models) && row.models.includes(modelId))
      : [];
    if (scoped.length > 0) {
      const combined = sortByDurationAscending(filterExpired([...shared, ...scoped]));
      const groupNames = new Set(
        scoped.map((row) => parsePluginQuotaWindowLabel(row.label).groupName).filter(Boolean),
      );
      return {
        windows: combined,
        matchedModel: true,
        singleGroup: false,
        groupName: groupNames.size === 1 ? [...groupNames][0]! : null,
      };
    }
    if (shared.length > 0) {
      return {
        windows: sortByDurationAscending(filterExpired(shared)),
        matchedModel: false,
        singleGroup: false,
        groupName: null,
      };
    }
    if (options?.strictModelMatch || (modelId && modelId !== 'default')) {
      return { windows: [], matchedModel: false, singleGroup: false, groupName: null };
    }
  }

  const hasEmptyModelScopes = !hasExplicitModelScopes
    && all.some((row) => Array.isArray(row.models) && row.models.length === 0);
  const byGroup = new Map<string, PluginQuotaWindow[]>();
  const ungrouped: PluginQuotaWindow[] = [];
  const unnamed: PluginQuotaWindow[] = [];
  for (const row of all) {
    if (hasExplicitModelScopes && Array.isArray(row.models) && row.models.length === 0) {
      continue;
    }
    if (hasEmptyModelScopes && !Array.isArray(row.models)) {
      ungrouped.push(row);
      continue;
    }
    const group = parsePluginQuotaWindowLabel(row.label).groupName;
    if (group) {
      const bucket = byGroup.get(group);
      if (bucket) bucket.push(row);
      else byGroup.set(group, [row]);
    } else if (hasExplicitModelScopes) {
      unnamed.push(row);
    } else if (!Array.isArray(row.models)) {
      ungrouped.push(row);
    }
  }

  const groupNames = [...byGroup.keys()];
  if (hasExplicitModelScopes) {
    const rows = all.filter((row) => row.models?.length);
    const tightest = pickTightest(rows)!;
    const matched = matchGroupNameForModel(groupNames, model);
    const named = matched ?? parsePluginQuotaWindowLabel(tightest.label).groupName;
    // Compare against the original scope so a shared limit cannot join disjoint pools.
    const scope = new Set(named ? byGroup.get(named)?.flatMap((row) => row.models ?? []) : tightest.models);
    const overlaps = (row: PluginQuotaWindow) => row.models?.some((id) => scope.has(id));
    const names = named ? [named] : groupNames.filter((name) => byGroup.get(name)?.some(overlaps));
    const selected = [...unnamed.filter(overlaps), ...names.flatMap((name) => byGroup.get(name) ?? [])];
    const singleGroup = !options?.knownMultiPool && names.length <= 1 && selected.length === rows.length;
    return {
      windows: sortByDurationAscending(filterExpired(singleGroup ? rows : selected)),
      matchedModel: !singleGroup && !!matched,
      singleGroup,
      groupName: names.length === 1 ? names[0]! : null,
    };
  }

  if (groupNames.length === 0) {
    if (hasEmptyModelScopes && ungrouped.length === 0) {
      return { windows: [], matchedModel: false, singleGroup: false, groupName: null };
    }
    return {
      windows: sortByDurationAscending(filterExpired(ungrouped)),
      matchedModel: false,
      singleGroup: true,
      groupName: null,
    };
  }
  const poolRows = hasEmptyModelScopes ? [...ungrouped, ...[...byGroup.values()].flat()] : all;
  if (groupNames.length === 1 && !options?.knownMultiPool && !hasEmptyModelScopes) {
    return {
      windows: sortByDurationAscending(filterExpired(poolRows)),
      matchedModel: false,
      singleGroup: true,
      groupName: groupNames[0] ?? null,
    };
  }

  const matchedGroup = matchGroupNameForModel(groupNames, model);
  if (matchedGroup) {
    return {
      windows: sortByDurationAscending(filterExpired([...ungrouped, ...(byGroup.get(matchedGroup) ?? [])])),
      matchedModel: true,
      singleGroup: false,
      groupName: matchedGroup,
    };
  }

  if (options?.strictModelMatch) {
    return {
      windows: ungrouped.length > 0 ? sortByDurationAscending(filterExpired(ungrouped)) : [],
      matchedModel: false,
      singleGroup: false,
      groupName: null,
    };
  }

  const tightest = pickTightest(poolRows);
  const tightestGroup = tightest && parsePluginQuotaWindowLabel(tightest.label).groupName;
  if (tightestGroup && byGroup.has(tightestGroup)) {
    return {
      windows: sortByDurationAscending(filterExpired([...ungrouped, ...(byGroup.get(tightestGroup) ?? [])])),
      matchedModel: false,
      singleGroup: false,
      groupName: tightestGroup,
    };
  }
  return {
    windows: sortByDurationAscending(filterExpired(poolRows)),
    matchedModel: false,
    singleGroup: false,
    groupName: null,
  };
}

export function orderPluginUsageCardWindows(
  rawWindows: readonly PluginQuotaWindow[] | null | undefined,
  model?: PluginQuotaModelRef | null,
): PluginQuotaWindow[] {
  const all = validWindows(rawWindows);
  if (all.length <= 1) return all;

  const modelId = model?.id?.trim() ?? '';
  const groups: Array<{ key: string; rows: PluginQuotaWindow[]; priority: number }> = [];
  const groupIndex = new Map<string, number>();

  for (const row of all) {
    const parsed = parsePluginQuotaWindowLabel(row.label);
    const key = parsed.groupName ?? '';
    let idx = groupIndex.get(key);
    if (idx === undefined) {
      idx = groups.length;
      groupIndex.set(key, idx);
      groups.push({ key, rows: [], priority: 1 });
    }
    groups[idx]!.rows.push(row);
  }

  const matchedGroupName = matchGroupNameForModel(
    groups.map((group) => group.key).filter(Boolean),
    model,
  );

  for (const group of groups) {
    const explicitHit = Boolean(
      modelId && modelId !== 'default' && group.rows.some((row) => row.models?.includes(modelId)),
    );
    const nameHit = Boolean(matchedGroupName && group.key === matchedGroupName);
    if (explicitHit || nameHit || group.key === '') {
      group.priority = 0;
    }
  }

  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => a.group.priority - b.group.priority || a.index - b.index)
    .flatMap(({ group }) => sortByDurationAscending(group.rows));
}

function isWeeklyWindow(window: Pick<PluginQuotaWindow, 'label' | 'windowMinutes'>): boolean {
  const minutes = effectivePluginWindowMinutes(window);
  return minutes !== null && minutes >= WEEKLY_WINDOW_MIN_MINUTES && minutes <= WEEKLY_WINDOW_MAX_MINUTES;
}

function isShortWindow(window: Pick<PluginQuotaWindow, 'label' | 'windowMinutes'>): boolean {
  const minutes = effectivePluginWindowMinutes(window);
  return minutes !== null && minutes <= SHORT_WINDOW_MAX_MINUTES;
}

export function pluginQuotaWindowKind(
  window: Pick<PluginQuotaWindow, 'label' | 'windowMinutes'>,
): 'week' | 'session' | 'other' {
  if (isWeeklyWindow(window)) return 'week';
  if (isShortWindow(window)) return 'session';
  return 'other';
}

function pickTightestWindow(windows: readonly PluginQuotaWindow[]): PluginQuotaWindow | null {
  return windows.reduce<PluginQuotaWindow | null>((lowest, row) => {
    if (!lowest) return row;
    if (row.remainingPercent !== lowest.remainingPercent) {
      return row.remainingPercent < lowest.remainingPercent ? row : lowest;
    }
    const resetRow = row.resetsAt ?? Number.POSITIVE_INFINITY;
    const resetLowest = lowest.resetsAt ?? Number.POSITIVE_INFINITY;
    return resetRow < resetLowest ? row : lowest;
  }, null);
}

export function pickPluginEngineWeeklyQuota(
  usage: PluginQuotaSnapshot | null | undefined,
  nowMs: number,
): PluginEngineQuotaOverview {
  const ordered = orderPluginUsageCardWindows(usage?.windows);
  const liveWindows: PluginQuotaWindow[] = [];
  const expiredWindows: PluginQuotaWindow[] = [];
  for (const row of ordered) {
    if (isLiveWindow(row, nowMs)) liveWindows.push(row);
    else expiredWindows.push(row);
  }
  return summarizePluginQuotaWindows(liveWindows, expiredWindows);
}

function summarizePluginQuotaWindows(
  liveWindows: PluginQuotaWindow[],
  expiredWindows: PluginQuotaWindow[],
  applicableWindows: readonly PluginQuotaWindow[] = liveWindows,
): PluginEngineQuotaOverview {
  const weeklyLive = liveWindows.filter(isWeeklyWindow);
  const primary = pickTightestWindow(weeklyLive.length > 0 ? weeklyLive : liveWindows);
  const shortWindow = pickTightestWindow(liveWindows.filter(isShortWindow));
  const exhausted = applicableWindows.filter((row) => row.remainingPercent <= 0);
  const limited = exhausted.length > 0;
  const validResetMs = (value: number | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
  const exhaustedWindow = exhausted.reduce<PluginQuotaWindow | null>((latest, row) => {
    if (!latest) return row;
    return validResetMs(row.resetsAt) >= validResetMs(latest.resetsAt) ? row : latest;
  }, null);
  const recoveryResetsAt =
    limited && exhausted.every((row) => typeof row.resetsAt === 'number' && Number.isFinite(row.resetsAt) && row.resetsAt > 0)
      ? Math.max(...exhausted.map((row) => row.resetsAt!))
      : null;
  const shortLow = !limited && shortWindow !== null && shortWindow.remainingPercent <= 10;

  return {
    primary,
    primaryWindowMinutes: primary ? effectivePluginWindowMinutes(primary) : null,
    shortWindow,
    limited,
    exhaustedWindow,
    recoveryResetsAt,
    shortLow,
    liveWindows,
    expiredWindows,
  };
}

export function pickPluginModelPickerWindow(
  usage: PluginQuotaSnapshot | null | undefined,
  model: PluginQuotaModelRef | null | undefined,
  nowMs: number,
  options?: { prefer?: 'tightest' | 'weekly'; includeExpired?: boolean; knownMultiPool?: boolean },
): {
  primary: PluginQuotaWindow | null;
  windows: PluginQuotaWindow[];
} {
  if (!usage?.windows?.length) return { primary: null, windows: [] };
  const selected = selectPluginWindowsForModel(usage.windows, model, nowMs, {
    strictModelMatch: true,
    includeExpired: options?.includeExpired ?? false,
    ...(options?.knownMultiPool ? { knownMultiPool: true } : {}),
  });
  if (selected.windows.length === 0) return { primary: null, windows: [] };

  const live = selected.windows.filter((row) => isLiveWindow(row, nowMs));
  const pool = live.length > 0 ? live : selected.windows;

  if (options?.prefer === 'weekly') {
    const weekly = pool.filter(isWeeklyWindow);
    const chosen = pickTightestWindow(weekly.length > 0 ? weekly : pool);
    return { primary: chosen, windows: selected.windows };
  }

  const tightest = pool.reduce<PluginQuotaWindow | null>((best, row) => {
    if (!best) return row;
    return row.remainingPercent <= best.remainingPercent ? row : best;
  }, null);
  return { primary: tightest, windows: selected.windows };
}

export interface PluginEngineQuotaPool {
  id: string;
  label: string;
  rawName: string | null;
  overview: PluginEngineQuotaOverview;
  remaining: number;
  level: QuotaLevel;
}

function summarizePluginEngineQuotaPool(
  group: PluginEngineQuotaGroup,
  applicableWindows?: readonly PluginQuotaWindow[],
): PluginEngineQuotaPool | null {
  const overview = summarizePluginQuotaWindows(orderPluginUsageCardWindows(group.windows), [], applicableWindows);
  if (!overview.primary) return null;
  const remaining = Math.round(clampPluginQuotaPercent(overview.primary.remainingPercent));
  const level: QuotaLevel = overview.limited || remaining <= 0
    ? 'normal'
    : strongerQuotaLevel(quotaLevelFromRemaining(remaining), overview.shortLow ? 'warn' : 'normal');
  return {
    id: group.id,
    label: group.shortLabel || group.rawName || overview.primary.label,
    rawName: group.rawName,
    overview,
    remaining,
    level,
  };
}

export function pickPluginEngineQuotaPools(
  usage: PluginQuotaSnapshot | null | undefined,
  nowMs: number,
): PluginEngineQuotaPool[] | null {
  if (!usage) return null;
  const presentation = buildPluginEngineUsagePresentation(usage, nowMs);
  if (!presentation.isMultiGroup || presentation.groups.length === 0) return null;
  const pools: PluginEngineQuotaPool[] = [];
  for (const group of presentation.groups) {
    const pool = summarizePluginEngineQuotaPool(group);
    if (pool) pools.push(pool);
  }
  return pools.length > 0 ? pools : null;
}

export function matchPluginEngineQuotaPool(
  usage: PluginQuotaSnapshot | null | undefined,
  pools: readonly PluginEngineQuotaPool[] | null | undefined,
  model: PluginQuotaModelRef | null | undefined,
  nowMs: number,
): PluginEngineQuotaPool | null {
  if (!usage || !pools?.length || !model?.id) return null;
  const scoped = usage.windows?.some((window) => Array.isArray(window.models))
    ? selectPluginWindowsForModel(usage.windows, model, nowMs, { strictModelMatch: true, includeExpired: false }).windows
    : null;
  const presentation = buildPluginEngineUsagePresentation(scoped ? { ...usage, windows: scoped } : usage, nowMs);
  const group = matchPluginEngineQuotaGroup(presentation, {
    id: model.id,
    name: model.displayName ?? null,
  });
  if (!group) return null;
  const pool = pools.find((candidate) => candidate.id === group.id);
  if (!pool) return null;
  const windows = pool.overview.liveWindows.filter((window) => group.windows.includes(window));
  const legacyShared = !scoped && group.id !== 'default'
    ? presentation.groups.find((candidate) => candidate.id === 'default')
    : null;
  const applicable = scoped ?? (legacyShared ? [...windows, ...legacyShared.windows] : windows);
  return windows.length === pool.overview.liveWindows.length && applicable.length === windows.length
    ? pool
    : summarizePluginEngineQuotaPool({ ...group, windows }, applicable);
}

export function pickActivePluginEngineQuotaPool(
  usage: PluginQuotaSnapshot | null | undefined,
  pools: readonly PluginEngineQuotaPool[] | null | undefined,
  models: readonly PluginQuotaModelRef[] | null | undefined,
  activeModelId: string | null | undefined,
  nowMs: number,
): PluginEngineQuotaPool | null {
  if (!pools?.length) return null;
  if (activeModelId && activeModelId.trim() !== 'default') {
    const activeRow = models?.length ? models.find((candidate) => candidate.id === activeModelId) : { id: activeModelId };
    if (activeRow) return matchPluginEngineQuotaPool(usage, pools, activeRow, nowMs);
  }
  const firstConcrete = models?.find((model) => {
    const id = model.id?.trim();
    return id && id !== 'default';
  });
  return firstConcrete ? matchPluginEngineQuotaPool(usage, pools, firstConcrete, nowMs) : pools[0] ?? null;
}
