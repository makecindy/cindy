import { quotaLevelFromRemaining, strongerQuotaLevel, type QuotaLevel } from './quotaLevel';

export interface PluginEngineUsageWindowInput {
  label: string;
  remainingPercent: number;
  resetsAt?: number;
  windowMinutes?: number;
  models?: readonly string[];
}

export interface PluginEngineUsageBalanceInput {
  currency: string;
  amount: string;
}

export interface PluginEngineUsageInput {
  updatedAt: number;
  windows?: readonly PluginEngineUsageWindowInput[];
  balances?: readonly PluginEngineUsageBalanceInput[];
}

export interface PluginEngineQuotaGroup {
  id: string;
  rawName: string | null;
  shortLabel: string | null;
  primary: PluginEngineUsageWindowInput;
  remainingPercent: number;
  level: QuotaLevel;
  windows: PluginEngineUsageWindowInput[];
}

export interface PluginEngineQuotaBalance {
  currency: string;
  amount: string;
  numericAmount: number;
}

export interface PluginEngineUsagePresentation {
  groups: PluginEngineQuotaGroup[];
  primaryGroup: PluginEngineQuotaGroup | null;
  isMultiGroup: boolean;
  level: QuotaLevel;
  balances: PluginEngineQuotaBalance[];
}

export function splitPluginUsageWindowLabel(label: string): { group: string | null; period: string } {
  const sep = label.indexOf(' · ');
  if (sep > 0) {
    const group = label.slice(0, sep).trim();
    const period = label.slice(sep + 3).trim();
    if (group && period) return { group, period };
  }
  return { group: null, period: label.trim() };
}

export function compactPluginUsageGroupLabel(rawGroup: string): string {
  const words: string[] = [];
  let start = -1;
  for (let index = 0; index <= rawGroup.length; index += 1) {
    const ch = index < rawGroup.length ? rawGroup[index]! : ' ';
    if (ch.trim() !== '') {
      if (start === -1) start = index;
    } else if (start !== -1) {
      words.push(rawGroup.slice(start, index));
      start = -1;
    }
  }
  if (words.length === 0) return '';
  if (words.length > 1) {
    const tail = words[words.length - 1]!.toLowerCase();
    if (tail === 'model' || tail === 'models') {
      words.pop();
    }
  }
  return words
    .map((word, index) =>
      index > 0 && index < words.length - 1 && word.toLowerCase() === 'and' ? '&' : word,
    )
    .join(' ');
}

function groupIdentityOf(window: PluginEngineUsageWindowInput): { id: string; rawName: string | null } {
  const { group } = splitPluginUsageWindowLabel(window.label);
  if (group !== null) {
    return { id: `label:${group.toLowerCase()}`, rawName: group };
  }
  if (window.models && window.models.length > 0) {
    const sorted = [...window.models].sort();
    return { id: `models:${sorted.join('\0')}`, rawName: window.label.trim() || null };
  }
  return { id: 'default', rawName: null };
}

function isBetterPrimary(
  candidate: PluginEngineUsageWindowInput,
  current: PluginEngineUsageWindowInput,
): boolean {
  if (candidate.remainingPercent !== current.remainingPercent) {
    return candidate.remainingPercent < current.remainingPercent;
  }
  const candidateHasReset = typeof candidate.resetsAt === 'number' && candidate.resetsAt > 0;
  const currentHasReset = typeof current.resetsAt === 'number' && current.resetsAt > 0;
  if (candidateHasReset !== currentHasReset) return candidateHasReset;
  if (!candidateHasReset || !currentHasReset) return false;
  if (candidate.remainingPercent <= 0) {
    return candidate.resetsAt! > current.resetsAt!;
  }
  return candidate.resetsAt! < current.resetsAt!;
}

function pickPrimaryWindow(windows: readonly PluginEngineUsageWindowInput[]): PluginEngineUsageWindowInput {
  let best = windows[0]!;
  for (let index = 1; index < windows.length; index += 1) {
    const candidate = windows[index]!;
    if (isBetterPrimary(candidate, best)) best = candidate;
  }
  return best;
}

export function buildPluginEngineUsagePresentation(
  usage: PluginEngineUsageInput | null | undefined,
  nowMs: number,
): PluginEngineUsagePresentation {
  if (!usage) {
    return { groups: [], primaryGroup: null, isMultiGroup: false, level: 'normal', balances: [] };
  }

  const balances: PluginEngineQuotaBalance[] = [];
  for (const row of usage.balances ?? []) {
    const numericAmount = Number(row.amount);
    if (typeof row.currency === 'string' && Number.isFinite(numericAmount)) {
      balances.push({ currency: row.currency, amount: row.amount, numericAmount });
    }
  }

  const allGroupIds = new Set<string>();
  const liveByGroup = new Map<string, { rawName: string | null; windows: PluginEngineUsageWindowInput[] }>();

  for (const row of usage.windows ?? []) {
    if (!Number.isFinite(row.remainingPercent)) continue;
    const identity = groupIdentityOf(row);
    allGroupIds.add(identity.id);
    if (typeof row.resetsAt === 'number' && row.resetsAt <= nowMs) continue;
    let bucket = liveByGroup.get(identity.id);
    if (!bucket) {
      bucket = { rawName: identity.rawName, windows: [] };
      liveByGroup.set(identity.id, bucket);
    }
    bucket.windows.push(row);
  }

  const groups: PluginEngineQuotaGroup[] = [];
  for (const [id, bucket] of liveByGroup) {
    const primary = pickPrimaryWindow(bucket.windows);
    const clamped = Math.max(0, Math.min(100, primary.remainingPercent));
    groups.push({
      id,
      rawName: bucket.rawName,
      shortLabel: bucket.rawName ? compactPluginUsageGroupLabel(bucket.rawName) : null,
      primary,
      remainingPercent: Math.round(clamped),
      level: quotaLevelFromRemaining(clamped),
      windows: bucket.windows,
    });
  }

  let primaryGroup: PluginEngineQuotaGroup | null = null;
  for (const group of groups) {
    if (!primaryGroup || isBetterPrimary(group.primary, primaryGroup.primary)) {
      primaryGroup = group;
    }
  }

  const level: QuotaLevel = groups.length > 0
    ? strongerQuotaLevel(...groups.map((group) => group.level))
    : balances[0] && balances[0].numericAmount <= 0
      ? 'crit'
      : 'normal';

  return {
    groups,
    primaryGroup,
    isMultiGroup: allGroupIds.size > 1,
    level,
    balances,
  };
}

const GENERIC_GROUP_WORDS = new Set([
  'model',
  'models',
  'and',
  'or',
  'other',
  'others',
  'all',
  'the',
  'for',
  'pool',
  'quota',
  'usage',
  'limit',
  'limits',
]);

function tokenizeLower(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function groupFamilyTokens(group: PluginEngineQuotaGroup): string[] {
  const source = group.shortLabel ?? group.rawName ?? '';
  return tokenizeLower(source).filter((token) => token.length >= 2 && !GENERIC_GROUP_WORDS.has(token));
}

function isCatchAllOtherGroup(group: PluginEngineQuotaGroup): boolean {
  const tokens = tokenizeLower(group.shortLabel ?? group.rawName ?? '');
  return tokens.includes('other') || tokens.includes('others');
}

function explicitModelScope(window: PluginEngineUsageWindowInput): string[] | null {
  if (!window.models || window.models.length === 0) return null;
  const normalized = window.models
    .map((candidate) => candidate.trim().toLowerCase())
    .filter(Boolean);
  return normalized.length > 0 ? normalized : null;
}

function groupWithWindows(
  group: PluginEngineQuotaGroup,
  windows: PluginEngineUsageWindowInput[],
): PluginEngineQuotaGroup {
  if (windows.length === group.windows.length) return group;
  const primary = pickPrimaryWindow(windows);
  const clamped = Math.max(0, Math.min(100, primary.remainingPercent));
  return {
    ...group,
    primary,
    remainingPercent: Math.round(clamped),
    level: quotaLevelFromRemaining(clamped),
    windows,
  };
}

export function matchPluginEngineQuotaGroup(
  presentation: PluginEngineUsagePresentation | null | undefined,
  model: { id: string; name?: string | null },
): PluginEngineQuotaGroup | null {
  if (!presentation || presentation.groups.length === 0) return null;

  const modelIdLower = model.id.trim().toLowerCase();
  const explicitMatches: PluginEngineQuotaGroup[] = [];
  const unscopedGroups: PluginEngineQuotaGroup[] = [];

  for (const group of presentation.groups) {
    const matchedScoped: PluginEngineUsageWindowInput[] = [];
    const unscoped: PluginEngineUsageWindowInput[] = [];
    for (const window of group.windows) {
      const scope = explicitModelScope(window);
      if (scope === null) {
        unscoped.push(window);
      } else if (modelIdLower && scope.includes(modelIdLower)) {
        matchedScoped.push(window);
      }
    }
    if (matchedScoped.length > 0) {
      explicitMatches.push(groupWithWindows(group, [...matchedScoped, ...unscoped]));
    } else if (unscoped.length > 0) {
      unscopedGroups.push(groupWithWindows(group, unscoped));
    }
  }

  if (explicitMatches.length === 1) return explicitMatches[0]!;
  if (explicitMatches.length > 1) {
    let best = explicitMatches[0]!;
    for (let index = 1; index < explicitMatches.length; index += 1) {
      const candidate = explicitMatches[index]!;
      if (isBetterPrimary(candidate.primary, best.primary)) best = candidate;
    }
    return groupWithWindows(
      best,
      explicitMatches.flatMap((group) => group.windows),
    );
  }

  if (unscopedGroups.length === 0) return null;
  if (!presentation.isMultiGroup) return unscopedGroups[0] ?? null;

  const modelTokens = new Set([
    ...tokenizeLower(model.id),
    ...(model.name ? tokenizeLower(model.name) : []),
  ]);
  if (modelTokens.size > 0) {
    const familyMatches = unscopedGroups.filter((group) =>
      groupFamilyTokens(group).some((token) => modelTokens.has(token)),
    );
    if (familyMatches.length === 1) return familyMatches[0]!;
    if (familyMatches.length > 1) return null;
  }

  const catchAll = unscopedGroups.filter(
    (group) => group.id === 'default' || isCatchAllOtherGroup(group),
  );
  return catchAll.length === 1 ? catchAll[0]! : null;
}

export function pluginEngineUsageClockKey(
  usage: PluginEngineUsageInput | null | undefined,
  nowMs: number,
  formatReset: (resetsAtMs: number, nowMs: number, windowMinutes?: number | null) => string | null,
): string {
  if (!usage?.windows?.length) return '';
  return usage.windows
    .filter((row) => Number.isFinite(row.remainingPercent) && (!row.resetsAt || row.resetsAt > nowMs))
    .map((row) => [
      row.label,
      Math.round(row.remainingPercent),
      row.resetsAt ? formatReset(row.resetsAt, nowMs, row.windowMinutes ?? null) : null,
    ].join(':'))
    .join('|');
}
