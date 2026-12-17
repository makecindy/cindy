export const RELAUNCH_ACTIVITY_CATEGORIES = [
  'companion',
  'conversation',
  'background-command',
  'scheduled-task',
  'generation',
  'subtask',
] as const;

export type RelaunchActivityCategory = (typeof RELAUNCH_ACTIVITY_CATEGORIES)[number];

const REASON_CATEGORY: Record<string, RelaunchActivityCategory> = {
  'background-bash': 'background-command',
  'scheduler-run-running': 'scheduled-task',
  'cindy-slot-async-job': 'generation',
  'pi-subagent': 'subtask',
  'claude-background-activity': 'subtask',
};

export interface RelaunchCompanionFact {
  name: string | null;
}

export interface RelaunchTurnFacts {
  companions: readonly RelaunchCompanionFact[];
  conversation: boolean;
}

export interface RelaunchActivitySummary {
  categories: RelaunchActivityCategory[];
  companionNames: string[];
}

const MAX_COMPANION_NAME_LENGTH = 40;
const MAX_LISTED_COMPANION_NAMES = 3;
const COMPANION_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._'’-]{0,39}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function safeCompanionDisplayName(
  raw: unknown,
  visibility?: { status?: string | null; hiddenAt?: number | null },
): string | null {
  if (visibility?.hiddenAt != null) return null;
  if (visibility?.status === 'archived' || visibility?.status === 'deleting') return null;
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_COMPANION_NAME_LENGTH) return null;
  if (name.includes('..') || UUID_PATTERN.test(name)) return null;
  if (!COMPANION_NAME_PATTERN.test(name)) return null;
  return name;
}

export function summarizeRelaunchActivity(
  reasons: readonly string[],
  turns: RelaunchTurnFacts | null,
): RelaunchActivitySummary {
  const found = new Set<RelaunchActivityCategory>();
  let incomplete = false;
  let companionNames: string[] = [];

  for (const reason of reasons) {
    if (reason === 'session-in-turn') {
      if (!turns || (turns.companions.length === 0 && !turns.conversation)) {
        incomplete = true;
        continue;
      }
      if (turns.companions.length > 0) found.add('companion');
      if (turns.conversation) found.add('conversation');
      const unnamed = turns.companions.length > MAX_LISTED_COMPANION_NAMES
        || turns.companions.some((companion) => safeCompanionDisplayName(companion.name) == null);
      companionNames = unnamed
        ? []
        : turns.companions.flatMap((companion) => {
          const safe = safeCompanionDisplayName(companion.name);
          return safe ? [safe] : [];
        });
      continue;
    }
    const category = REASON_CATEGORY[reason];
    if (!category) {
      incomplete = true;
      continue;
    }
    found.add(category);
  }

  if (incomplete || found.size === 0) return { categories: [], companionNames: [] };
  return {
    categories: RELAUNCH_ACTIVITY_CATEGORIES.filter((category) => found.has(category)),
    companionNames,
  };
}

export interface RelaunchTurnRow {
  id: string;
  source: string | null;
  displayName: string | null;
  botStatus: string | null;
  hiddenAt: number | null;
  linkRole?: string | null;
}

export function classifyRelaunchTurnRows(
  requestedIds: readonly string[],
  rows: readonly RelaunchTurnRow[],
): RelaunchTurnFacts | null {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of requestedIds) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) return { companions: [], conversation: false };
  if (ids.length > 32) return null;

  const byId = new Map<string, RelaunchTurnRow[]>();
  for (const row of rows) {
    const list = byId.get(row.id);
    if (list) list.push(row);
    else byId.set(row.id, [row]);
  }
  if (ids.some((id) => !byId.has(id))) return null;

  const named: RelaunchCompanionFact[] = [];
  const usedNames = new Set<string>();
  let unnamedCompanion = false;
  let conversation = false;
  for (const id of ids) {
    const group = byId.get(id) ?? [];
    const source = group.find((row) => row.source)?.source ?? null;
    const bot = group.find((row) =>
      row.displayName != null || row.botStatus != null || row.hiddenAt != null);
    const role = group.find((row) => row.linkRole != null)?.linkRole ?? null;
    const isCompanion = role !== 'delegation' && (
      source === 'bot' || role === 'canonical' || role === 'history' || role === 'group' || role === 'channel'
    );
    if (!source && !isCompanion) return null;
    if (isCompanion) {
      const name = safeCompanionDisplayName(bot?.displayName, {
        status: bot?.botStatus,
        hiddenAt: bot?.hiddenAt,
      });
      if (!name) {
        unnamedCompanion = true;
        continue;
      }
      if (!usedNames.has(name)) {
        usedNames.add(name);
        named.push({ name });
      }
      continue;
    }
    conversation = true;
  }
  if (unnamedCompanion || named.length > MAX_LISTED_COMPANION_NAMES) {
    return { companions: [{ name: null }], conversation };
  }
  return { companions: named, conversation };
}

const CATEGORY_KEYS: Record<RelaunchActivityCategory, string> = {
  companion: 'update.banner.activity.companion',
  conversation: 'update.banner.activity.conversation',
  'background-command': 'update.banner.activity.backgroundCommand',
  'scheduled-task': 'update.banner.activity.scheduledTask',
  generation: 'update.banner.activity.generation',
  subtask: 'update.banner.activity.subtask',
};

function joinLocalized(
  parts: readonly string[],
  translate: (key: string) => string,
  keys: { joiner: string; pair: string; last: string },
): string {
  if (parts.length <= 1) return parts[0] ?? '';
  if (parts.length === 2) return parts[0] + translate(keys.pair) + parts[1];
  return parts.slice(0, -1).join(translate(keys.joiner)) + translate(keys.last) + parts[parts.length - 1];
}

const RESUMABLE_ACTIVITY_CATEGORIES = new Set<RelaunchActivityCategory>([
  'companion',
  'conversation',
]);

export function hasNonResumableRelaunchActivity(summary: RelaunchActivitySummary | null): boolean {
  if (!summary || summary.categories.length === 0) return true;
  return summary.categories.some((category) => !RESUMABLE_ACTIVITY_CATEGORIES.has(category));
}

function formatCategoryList(
  categories: readonly RelaunchActivityCategory[],
  companionNames: readonly string[],
  translate: (key: string, vars?: Record<string, string>) => string,
): string {
  const parts = categories.map((category) => {
    if (category !== 'companion' || companionNames.length === 0
      || companionNames.length > MAX_LISTED_COMPANION_NAMES) {
      return translate(CATEGORY_KEYS[category]);
    }
    const names = joinLocalized(companionNames, (key) => translate(key), {
      joiner: 'update.banner.activityNameJoiner',
      pair: 'update.banner.activityNameJoinerPair',
      last: 'update.banner.activityNameJoinerLast',
    });
    const key = companionNames.length === 1
      ? 'update.banner.activity.companionOne'
      : 'update.banner.activity.companionOther';
    return translate(key, { names });
  });
  return joinLocalized(parts, (key) => translate(key), {
    joiner: 'update.banner.activityJoiner',
    pair: 'update.banner.activityJoinerPair',
    last: 'update.banner.activityJoinerLast',
  });
}

export function formatRelaunchActivityHint(
  translate: (key: string, vars?: Record<string, string>) => string,
  summary: RelaunchActivitySummary | null,
): string | null {
  if (!summary || summary.categories.length === 0) return null;
  const resumableCategories = summary.categories.filter((category) =>
    RESUMABLE_ACTIVITY_CATEGORIES.has(category));
  const nonResumableCategories = summary.categories.filter((category) =>
    !RESUMABLE_ACTIVITY_CATEGORIES.has(category));
  if (resumableCategories.length > 0 && nonResumableCategories.length > 0) {
    return translate('update.banner.confirmBusyMixed', {
      resumable: formatCategoryList(resumableCategories, summary.companionNames, translate),
      nonResumable: formatCategoryList(nonResumableCategories, summary.companionNames, translate),
    });
  }
  if (resumableCategories.length > 0) {
    return translate('update.banner.confirmBusyResumable', {
      activities: formatCategoryList(resumableCategories, summary.companionNames, translate),
    });
  }
  return translate('update.banner.confirmBusyActivities', {
    activities: formatCategoryList(nonResumableCategories, summary.companionNames, translate),
  });
}

export function normalizeRelaunchActivitySummary(value: unknown): {
  busy: boolean;
  categories: RelaunchActivityCategory[];
  companionNames: string[];
} | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as { busy?: unknown; categories?: unknown; companionNames?: unknown };
  if (typeof record.busy !== 'boolean') return null;
  const categories = RELAUNCH_ACTIVITY_CATEGORIES.filter((category) =>
    Array.isArray(record.categories) && record.categories.includes(category));
  const rawNames = Array.isArray(record.companionNames) ? record.companionNames : [];
  const companionNames: string[] = [];
  for (const name of rawNames) {
    const safe = safeCompanionDisplayName(name);
    if (!safe) return { busy: record.busy, categories, companionNames: [] };
    if (!companionNames.includes(safe)) companionNames.push(safe);
  }
  if (!categories.includes('companion') || companionNames.length > MAX_LISTED_COMPANION_NAMES) {
    return { busy: record.busy, categories, companionNames: [] };
  }
  return { busy: record.busy, categories, companionNames };
}
