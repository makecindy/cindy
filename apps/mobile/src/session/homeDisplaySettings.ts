import type { PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import type { RemoteSessionListItem } from './sessionList';
import { formatRemoteMoney, resolveSessionTotalMoney } from './remoteMoney';

export const BUILTIN_HOME_HARNESS_KEYS = ['cc', 'codex', 'pi'] as const;
export type BuiltinHomeHarnessKey = (typeof BUILTIN_HOME_HARNESS_KEYS)[number];
export const PLUGIN_HARNESS_AGENT_KIND = 'acp' as const;
export const PLUGIN_HARNESS_PROVIDER_PREFIX = 'acp-plugin:' as const;
export type HomeVendorFilter = 'all' | readonly string[];
export type HomeLastActivityFilter = '1d' | '3d' | '7d' | '30d' | 'all';
export type HomeProjectFilter = 'all' | readonly string[];
export type HomeTeammateFilter = HomeProjectFilter | 'none';
export interface HomeFilterSelection {
  projectFilter: HomeProjectFilter;
  teammateFilter: HomeTeammateFilter;
  pluginFilter?: PluginSessionFilter;
  vendorFilter: HomeVendorFilter;
  lastActivityFilter: HomeLastActivityFilter;
  hideAutomations?: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
}
export const DEFAULT_HOME_FILTERS: HomeFilterSelection = {
  projectFilter: 'all', teammateFilter: 'all', vendorFilter: 'all', lastActivityFilter: 'all',
};

export type HomeListViewMode = 'text' | 'list';
export type HomePinnedView = HomeListViewMode | 'card';
export type HomePinnedSort = 'manual' | 'activity';
export const HOME_IDENTITY_FIELDS = [
  'project',
  'projectName',
  'harness',
  'automation',
  'teammate',
  'remote',
] as const;
export const HOME_META_INFO_FIELDS = ['time', 'pr', 'tokens', 'cost'] as const;
export type HomeTaskInfoField = (typeof HOME_IDENTITY_FIELDS)[number] | (typeof HOME_META_INFO_FIELDS)[number];

export interface HomeModeDisplayPreferences extends HomeFilterSelection {
  viewMode: HomeListViewMode;
  taskInfoFields: readonly HomeTaskInfoField[];
}

export const HOME_DIALOGUE_FILTER_KEY = 'dialogue';

export const HOME_LAST_ACTIVITY_FILTERS: readonly HomeLastActivityFilter[] = ['1d', '3d', '7d', '30d', 'all'];
export const HOME_TASK_INFO_FIELDS: readonly HomeTaskInfoField[] = [...HOME_IDENTITY_FIELDS, ...HOME_META_INFO_FIELDS];
export const DEFAULT_HOME_TASK_INFO_FIELDS: readonly HomeTaskInfoField[] = ['time', 'project'];
export const LEGACY_V2_DEFAULT_HOME_TASK_INFO_SET: ReadonlySet<string> = new Set([
  'time',
  'harness',
  'project',
  'teammate',
]);

export const LAST_ACTIVITY_DAYS: Record<Exclude<HomeLastActivityFilter, 'all'>, number> = {
  '1d': 1,
  '3d': 3,
  '7d': 7,
  '30d': 30,
};
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface HomeContentFilters {
  hideAutomations?: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  projects: HomeProjectFilter;
  teammates?: HomeTeammateFilter;
  plugins?: PluginSessionFilter;
  teammateKey?: (item: RemoteSessionListItem) => string | undefined;
  isGroupAssistantSession?: (item: RemoteSessionListItem) => boolean;
  isGroupChatDerivedSession?: (item: RemoteSessionListItem) => boolean;
  wasWaitingBeforeOffline?: (sessionId: string) => boolean;
  vendor: HomeVendorFilter;
  lastActivity: HomeLastActivityFilter;
}

export function isPluginHarnessKey(key: string): boolean {
  return key === PLUGIN_HARNESS_AGENT_KIND
    || (key.startsWith(PLUGIN_HARNESS_PROVIDER_PREFIX) && key.length > PLUGIN_HARNESS_PROVIDER_PREFIX.length);
}

function isValidHomeHarnessKey(key: string): boolean {
  return (BUILTIN_HOME_HARNESS_KEYS as readonly string[]).includes(key) || isPluginHarnessKey(key);
}

export function sessionHarnessKey(session: {
  source?: unknown;
  agentKind?: unknown;
  providerId?: unknown;
}): string {
  if (session.source === 'plugin-page') return '';
  const kind = session.agentKind;
  if (kind === 'codex' || kind === 'pi') return kind;
  if (kind === PLUGIN_HARNESS_AGENT_KIND) {
    const providerId = typeof session.providerId === 'string' ? session.providerId.trim() : '';
    return providerId.startsWith(PLUGIN_HARNESS_PROVIDER_PREFIX) && providerId.length > PLUGIN_HARNESS_PROVIDER_PREFIX.length
      ? providerId
      : PLUGIN_HARNESS_AGENT_KIND;
  }
  return 'cc';
}

export function matchesVendorFilter(
  session: { source?: unknown; agentKind?: unknown; providerId?: unknown },
  vendor: HomeVendorFilter,
): boolean {
  if (vendor === 'all' || vendor.length === 0) return true;
  const key = sessionHarnessKey(session);
  if (!key) return false;
  return vendor.includes(key)
    || (vendor.includes(PLUGIN_HARNESS_AGENT_KIND) && isPluginHarnessKey(key))
    || (key === PLUGIN_HARNESS_AGENT_KIND && vendor.some(isPluginHarnessKey));
}

export function isTaskCreatedSession(session: unknown): boolean {
  return Boolean(session && typeof session === 'object' && (session as { createdBySession?: unknown }).createdBySession);
}

export function normalizeVendorFilter(value: unknown): HomeVendorFilter {
  if (value === 'all') return 'all';
  if (typeof value === 'string') {
    const key = value.trim();
    return isValidHomeHarnessKey(key) ? [key] : 'all';
  }
  if (Array.isArray(value)) {
    const keys = uniqueStrings(value).filter(isValidHomeHarnessKey);
    return keys.length > 0 ? keys : 'all';
  }
  return 'all';
}

export function serializeVendorFilter(value: HomeVendorFilter): string | string[] | undefined {
  if (value === 'all' || value.length === 0) return undefined;
  if (value.length === 1 && (BUILTIN_HOME_HARNESS_KEYS as readonly string[]).includes(value[0])) {
    return value[0];
  }
  return [...value];
}

export function toggleVendorFilter(prev: HomeVendorFilter, key: string): HomeVendorFilter {
  if (prev === 'all') return [key];
  if (prev.includes(key)) {
    const next = prev.filter((item) => item !== key);
    return next.length > 0 ? next : 'all';
  }
  return [...prev, key];
}

export function normalizeLastActivityFilter(value: unknown): HomeLastActivityFilter {
  return HOME_LAST_ACTIVITY_FILTERS.includes(value as HomeLastActivityFilter)
    ? value as HomeLastActivityFilter
    : 'all';
}

export function normalizeProjectFilter(value: unknown): HomeProjectFilter {
  if (!Array.isArray(value)) return 'all';
  const keys = uniqueStrings(value);
  return keys.length > 0 ? keys : 'all';
}

export function normalizeViewMode(value: unknown): HomeListViewMode {
  return value === 'text' ? 'text' : 'list';
}

export function normalizeTaskInfoFields(value: unknown): HomeTaskInfoField[] {
  if (!Array.isArray(value)) return [...DEFAULT_HOME_TASK_INFO_FIELDS];
  return uniqueStrings(value).filter((field): field is HomeTaskInfoField =>
    HOME_TASK_INFO_FIELDS.includes(field as HomeTaskInfoField));
}

export function toggleTaskInfoField(
  prev: readonly HomeTaskInfoField[],
  field: HomeTaskInfoField,
): HomeTaskInfoField[] {
  return prev.includes(field) ? prev.filter((item) => item !== field) : [...prev, field];
}

export function toggleProjectFilter(prev: HomeProjectFilter, key: string): HomeProjectFilter {
  if (prev === 'all') return [key];
  if (prev.includes(key)) {
    const next = prev.filter((item) => item !== key);
    return next.length > 0 ? next : 'all';
  }
  return [...prev, key];
}

export function projectFilterIncludes(filter: HomeProjectFilter, key: string): boolean {
  return filter === 'all' || filter.includes(key);
}

export function activeNarrowFilterCount(filters: HomeContentFilters): number {
  return (filters.projects !== 'all' ? 1 : 0)
    + (Array.isArray(filters.teammates) && filters.teammates.length > 0 ? 1 : 0)
    + (filters.plugins && filters.plugins !== 'all' ? 1 : 0)
    + (filters.vendor !== 'all' && filters.vendor.length > 0 ? 1 : 0)
    + (filters.lastActivity !== 'all' ? 1 : 0);
}

export function activeHideCount(
  filters: Pick<HomeContentFilters, 'hideAutomations' | 'hideIm' | 'hideTaskCreated' | 'hideGroupChat' | 'teammates'>,
): number {
  return (filters.hideAutomations ? 1 : 0)
    + (filters.hideIm ? 1 : 0)
    + (filters.hideTaskCreated ? 1 : 0)
    + (filters.hideGroupChat ? 1 : 0)
    + (filters.teammates === 'none' ? 1 : 0);
}

export function activeContentFilterCount(filters: HomeContentFilters): number {
  return activeNarrowFilterCount(filters) + activeHideCount(filters);
}


function uniqueStrings(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export type HomeSessionInfoPiece =
  | { key: 'time' }
  | { key: 'pr' }
  | { key: 'tokens' | 'cost'; text: string };

export function buildHomeSessionInfoPieces(
  session: {
    totalTokenUsage?: unknown;
    totalMoney?: unknown;
    totalCostUsd?: unknown;
  },
  fields: readonly HomeTaskInfoField[],
): HomeSessionInfoPiece[] {
  const pieces: HomeSessionInfoPiece[] = [];
  for (const field of fields) {
    if (field === 'time' || field === 'pr') {
      pieces.push({ key: field });
    } else if (field === 'tokens') {
      const tokens = session.totalTokenUsage;
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) {
        pieces.push({ key: 'tokens', text: formatCompactTokens(tokens) });
      }
    } else if (field === 'cost') {
      const money = resolveSessionTotalMoney(session);
      if (money) pieces.push({ key: 'cost', text: formatRemoteMoney(money) });
    }
  }
  return pieces;
}
