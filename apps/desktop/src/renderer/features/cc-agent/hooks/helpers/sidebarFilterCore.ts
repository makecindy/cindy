import { parsePluginSessionFilter, type PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import type { ProjectKeyComparisonScope } from '../../../../../shared/projectKeys';
import { sidebarModeKey } from '@/hooks/sidebarModeKey';
import type { TaskListMode } from '@/hooks/useTaskListMode';
import { createLogger } from '@/lib/logger';
import {
  clearClaimedLegacySidebarStorage,
  readClaimedLegacySidebarStorage,
  readSidebarOwnerStorage,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';
import type { DataOwnerPushStamp } from '../../../../../shared/dataOwnerPush';
import {
  PLUGIN_ENGINE_AGENT_KIND,
  PLUGIN_ENGINE_PROVIDER_PREFIX,
} from '../../../../../shared/pluginEngines';
import {
  normalizeSidebarPinnedOrder,
  type SidebarPinnedOrderMutation,
  type SidebarSettingsSnapshot,
} from '../../../../../shared/sidebarSettings';
import { normalizeProjectKey, projectKeyComparisonKey } from '../../lib/projectGrouping';
import { isPinnedProjectEntryId } from '../../lib/pinnedSidebarOrder';
import { isFirstRunOfFreshInstall } from '../../lib/sidebarInstallVintage';

const log = createLogger('SidebarFilterCore');

export const STATUS_KEY = 'cc-agent.sidebar.filter.status';
export const PROJECTS_KEY = 'cc-agent.sidebar.filter.projects';
export const CREATORS_KEY = 'cc-agent.sidebar.filter.creators';
export type FilterCreators = 'all' | 'none' | string[];

export const VENDOR_KEY = 'cc-agent.sidebar.filter.vendor';
export const GROUP_BY_KEY = 'cc-agent.sidebar.filter.groupBy';
export const GROUP_DIALOGUE_KEY = 'cc-agent.sidebar.filter.groupDialogue';
export const GROUP_AUTOMATION_KEY = 'cc-agent.sidebar.filter.groupAutomation';
export const GROUP_IM_KEY = 'cc-agent.sidebar.filter.groupIm';
export const GROUP_PLUGIN_KEY = 'cc-agent.sidebar.filter.groupPlugin';
export const GROUP_DEVICE_KEY = 'cc-agent.sidebar.filter.groupDevice';
export const DEVICE_GROUP_COLLAPSED_KEY = 'cc-agent.sidebar.deviceGroupCollapsed';
export const DIALOGUE_GROUP_COLLAPSED_KEY = 'cc-agent.sidebar.dialogueGroupCollapsed';
export const WORKTREE_GROUP_COLLAPSED_KEY = 'cc-agent.sidebar.worktreeGroupCollapsed';
export const PINNED_SECTION_COLLAPSED_KEY = 'cc-agent.sidebar.pinnedSectionCollapsed';
export const PINNED_SORT_BY_KEY = 'cc-agent.sidebar.pinnedSortBy';
export type PinnedSortBy = 'manual' | 'recency';
export const DIALOGUE_GROUP_ALL_KEY = 'all';
export const LAST_ACTIVITY_KEY = 'cc-agent.sidebar.filter.lastActivity';
export const PLUGIN_SOURCES_KEY = 'cc-agent.sidebar.filter.pluginSources';
export const SORT_BY_KEY = 'cc-agent.sidebar.filter.sortBy';
export const PROJECT_ORDER_KEY = 'cc-agent.sidebar.filter.projectOrder';
export const TASK_INFO_KEY = 'cc-agent.sidebar.filter.taskInfo';
export const MANUAL_PROJECT_ORDER_KEY = 'cc-agent.sidebar.filter.manualProjectOrder';
export const MANUAL_PROJECT_SESSION_ORDER_KEY = 'cc-agent.sidebar.filter.manualProjectSessionOrder';
export const MANUAL_PINNED_ORDER_KEY = 'cc-agent.sidebar.pinnedSessionOrder';

export type FilterStatus = 'active' | 'archived' | 'all';
export const DIALOGUE_FILTER_KEY = 'dialogue';
export type FilterProjects = 'all' | string[];
export type FilterVendor = 'all' | string[];
export const BUILTIN_HARNESS_KEYS = ['cc', 'codex', 'pi'] as const;
export type FilterGroupBy = 'project' | 'worktree' | 'flat';
export type FilterLastActivity = 'all' | '1d' | '3d' | '7d' | '30d';
export type FilterSortBy = 'recency' | 'created' | 'priority' | 'manual';
export type FilterProjectOrder = 'activity' | 'custom';
export type TaskInfoField =
  | 'unmerged'
  | 'time'
  | 'pr'
  | 'worktree'
  | 'tokens'
  | 'cost'
  | 'harness'
  | 'project'
  | 'projectName'
  | 'automation'
  | 'teammate'
  | 'remote';
export type ManualProjectDropPosition = 'before' | 'after';

const STATUS_VALUES: ReadonlySet<string> = new Set<FilterStatus>(['active', 'archived', 'all']);

function safeStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
  }
  return null;
}

const SIDEBAR_CONTENT_FILTER_KEY_FRAGMENTS = [
  PROJECTS_KEY,
  CREATORS_KEY,
  VENDOR_KEY,
  LAST_ACTIVITY_KEY,
  PLUGIN_SOURCES_KEY,
  'cc-agent.sidebar.filter.hideAutomations',
  'cc-agent.sidebar.filter.inbox.hideAutomations',
  'cc-agent.sidebar.filter.hideIm',
  'cc-agent.sidebar.filter.inbox.hideIm',
  'cc-agent.sidebar.filter.hideTaskCreated',
  'cc-agent.sidebar.filter.inbox.hideTaskCreated',
  'cc-agent.sidebar.filter.hideGroupChat',
  'cc-agent.sidebar.filter.inbox.hideGroupChat',
  'cc-agent.sidebar.filter.hideEmptyProjects',
] as const;

let sidebarFilterChangeVersion = 0;
let sidebarFilterStorageBound = false;
const sidebarFilterChangeListeners = new Set<() => void>();

function notifySidebarFilterChange(): void {
  sidebarFilterChangeVersion += 1;
  for (const listener of sidebarFilterChangeListeners) {
    listener();
  }
}

export function subscribeSidebarFilterChanges(listener: () => void): () => void {
  sidebarFilterChangeListeners.add(listener);
  if (!sidebarFilterStorageBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    sidebarFilterStorageBound = true;
    window.addEventListener('storage', (event) => {
      if (
        event.key !== null
        && !SIDEBAR_CONTENT_FILTER_KEY_FRAGMENTS.some((fragment) => event.key!.includes(fragment))
      ) {
        return;
      }
      notifySidebarFilterChange();
    });
  }
  return () => {
    sidebarFilterChangeListeners.delete(listener);
  };
}

export function getSidebarFilterChangeSnapshot(): number {
  return sidebarFilterChangeVersion;
}

export function loadStatus(): FilterStatus {
  const storage = safeStorage();
  if (!storage) return 'active';
  let raw: string | null = null;
  try {
    raw = storage.getItem(STATUS_KEY);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read status:', err);
    return 'active';
  }
  if (raw && STATUS_VALUES.has(raw)) {
    return raw as FilterStatus;
  }
  return 'active';
}

export function loadProjects(ownerId: string | null, mode: TaskListMode = 'tasks'): FilterProjects {
  const raw = readSidebarOwnerStorage(sidebarModeKey(PROJECTS_KEY, mode), ownerId);
  if (raw == null) return 'all';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to parse projects JSON:', err);
    return 'all';
  }
  if (parsed === 'all') return 'all';
  if (Array.isArray(parsed)) {
    const cleaned = normalizeFilterProjectList(parsed);
    if (cleaned.length === 0) return 'all';
    return cleaned;
  }
  return 'all';
}

const CREATORS_STORAGE_VERSION = 3;

function parseCreatorKeys(value: unknown): FilterCreators {
  if (!Array.isArray(value)) return 'all';
  const keys = [...new Set(value.filter((key): key is string => typeof key === 'string' && key.length > 0))];
  return keys.length ? keys : 'all';
}

export function loadCreators(ownerId: string | null, mode: TaskListMode = 'tasks'): FilterCreators {
  const raw = readSidebarOwnerStorage(sidebarModeKey(CREATORS_KEY, mode), ownerId);
  if (!raw) return 'all';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as { version?: unknown; value?: unknown };
      if (record.version === CREATORS_STORAGE_VERSION) {
        if (record.value === 'all' || record.value === 'none') return record.value;
        return parseCreatorKeys(record.value);
      }
      if (record.value === 'all' || record.value === 'none') return 'all';
      return parseCreatorKeys(record.value);
    }
    if (parsed === 'none' || parsed === 'all') return 'all';
    return parseCreatorKeys(parsed);
  } catch { return 'all'; }
}

export function persistCreators(value: FilterCreators, ownerId: string | null, mode: TaskListMode = 'tasks'): void {
  writeSidebarOwnerStorage(
    sidebarModeKey(CREATORS_KEY, mode),
    ownerId,
    JSON.stringify({ version: CREATORS_STORAGE_VERSION, value }),
  );
  notifySidebarFilterChange();
}

export function normalizeTaskCreators(
  selected: FilterCreators,
  options: readonly { filterKey?: string; filterMemberKeys?: readonly string[] }[],
): FilterCreators {
  if (selected === 'all' || selected === 'none') return selected;
  const aliases = new Map(options.flatMap(bot => bot.filterKey
    ? (bot.filterMemberKeys ?? []).map(member => [member, bot.filterKey!] as const) : []));
  const next = [...new Set(selected.map(key => aliases.get(key) ?? key))];
  return next.length === selected.length && next.every((key, i) => key === selected[i]) ? selected : next;
}

export function nextCreatorsAfterToggle(previous: FilterCreators, key: string): FilterCreators {
  if (previous === 'all' || previous === 'none') return [key];
  const next = previous.includes(key) ? previous.filter(value => value !== key) : [...previous, key];
  return next.length ? next : 'all';
}

export function persistStatus(s: FilterStatus): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(STATUS_KEY, s);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist status:', err);
  }
}

export function persistProjects(p: FilterProjects, ownerId: string | null, mode: TaskListMode = 'tasks'): void {
  if (!writeSidebarOwnerStorage(sidebarModeKey(PROJECTS_KEY, mode), ownerId, JSON.stringify(p))) {
    log.warn('[useSidebarFilter] failed to persist projects');
  }
  notifySidebarFilterChange();
}

export function nextProjectsAfterToggle(
  prev: FilterProjects,
  workingDir: string,
  localPlatform: ProjectKeyComparisonScope = 'linux',
): FilterProjects {
  const projectKey = normalizeFilterEntry(workingDir);
  if (!projectKey) return prev;
  if (prev === 'all') {
    return [projectKey];
  }
  const normalizedPrev = normalizeFilterProjectList(prev, localPlatform);
  const idx = findProjectFilterIndex(normalizedPrev, projectKey, localPlatform);
  if (idx >= 0) {
    if (normalizedPrev.length === 1) {
      return 'all';
    }
    return normalizedPrev.slice(0, idx).concat(normalizedPrev.slice(idx + 1));
  }
  return normalizedPrev.concat([projectKey]);
}

export function includeProjectInFilter(
  prev: FilterProjects,
  workingDir: string,
  localPlatform: ProjectKeyComparisonScope = 'linux',
): FilterProjects {
  if (prev === 'all') return prev;
  const projectKey = normalizeFilterEntry(workingDir);
  if (!projectKey) return prev;
  const normalizedPrev = normalizeFilterProjectList(prev, localPlatform);
  if (findProjectFilterIndex(normalizedPrev, projectKey, localPlatform) >= 0) {
    return arraysEqual(normalizedPrev, prev) ? prev : normalizedPrev;
  }
  return normalizedPrev.concat(projectKey);
}

export function projectFilterIncludes(
  projects: ReadonlySet<string>,
  projectKey: string,
  localPlatform: ProjectKeyComparisonScope,
): boolean {
  if (projectKey === DIALOGUE_FILTER_KEY) return projects.has(DIALOGUE_FILTER_KEY);
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  if (comparisonKey == null) return false;
  for (const candidate of projects) {
    if (candidate === DIALOGUE_FILTER_KEY) continue;
    if (projectKeyComparisonKey(candidate, localPlatform) === comparisonKey) return true;
  }
  return false;
}

export function removeProjectsFromFilter(
  prev: FilterProjects,
  projectKeys: ReadonlySet<string>,
  localPlatform: ProjectKeyComparisonScope,
): FilterProjects {
  if (prev === 'all' || projectKeys.size === 0) return prev;
  const hiddenComparisonKeys = new Set(
    normalizeProjectKeyList(Array.from(projectKeys))
      .map((projectKey) => projectKeyComparisonKey(projectKey, localPlatform))
      .filter((projectKey): projectKey is string => projectKey != null),
  );
  if (hiddenComparisonKeys.size === 0) return prev;
  const normalizedPrev = normalizeFilterProjectList(prev, localPlatform);
  const filtered = normalizedPrev.filter((projectKey) => {
    if (projectKey === DIALOGUE_FILTER_KEY) return true;
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    return comparisonKey == null || !hiddenComparisonKeys.has(comparisonKey);
  });
  if (filtered.length === 0) return 'all';
  if (filtered.length === normalizedPrev.length) {
    return arraysEqual(normalizedPrev, prev) ? prev : normalizedPrev;
  }
  return filtered;
}

const BUILTIN_HARNESS_KEY_SET: ReadonlySet<string> = new Set(BUILTIN_HARNESS_KEYS);

function cleanVendorKeys(values: unknown): FilterVendor {
  if (!Array.isArray(values)) return 'all';
  const keys = [
    ...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0)),
  ];
  return keys.length > 0 ? keys : 'all';
}

export function loadVendor(mode: TaskListMode = 'tasks'): FilterVendor {
  const storage = safeStorage();
  if (!storage) return 'all';
  let raw: string | null = null;
  try {
    raw = storage.getItem(sidebarModeKey(VENDOR_KEY, mode));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read vendor:', err);
    return 'all';
  }
  if (!raw || raw === 'all') return 'all';
  if (BUILTIN_HARNESS_KEY_SET.has(raw)) return [raw];
  if (raw === PLUGIN_ENGINE_AGENT_KIND) return [PLUGIN_ENGINE_AGENT_KIND];
  if (!raw.startsWith('[')) return 'all';
  try {
    return cleanVendorKeys(JSON.parse(raw));
  } catch {
    return 'all';
  }
}

export function persistVendor(v: FilterVendor, mode: TaskListMode = 'tasks'): void {
  const storage = safeStorage();
  if (!storage) return;
  const value =
    v === 'all' ? 'all' : v.length === 1 && BUILTIN_HARNESS_KEY_SET.has(v[0]) ? v[0] : JSON.stringify(v);
  try {
    storage.setItem(sidebarModeKey(VENDOR_KEY, mode), value);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist vendor:', err);
  }
}

export function nextVendorAfterToggle(previous: FilterVendor, key: string): FilterVendor {
  if (previous === 'all') return [key];
  const next = previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key];
  return next.length > 0 ? next : 'all';
}

export function isPluginHarnessKey(key: string): boolean {
  return key === PLUGIN_ENGINE_AGENT_KIND || key.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX);
}

export function sessionHarnessKey(session: {
  agentKind?: string | null;
  providerId?: string | null;
}): string {
  const kind = session.agentKind ?? 'cc';
  if (kind !== PLUGIN_ENGINE_AGENT_KIND) return kind;
  return session.providerId?.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)
    ? session.providerId
    : PLUGIN_ENGINE_AGENT_KIND;
}

export function harnessFilterPredicate(
  vendor: FilterVendor,
): ((session: { agentKind?: string | null; providerId?: string | null }) => boolean) | null {
  if (vendor === 'all') return null;
  const selected = new Set(vendor);
  const anyPlugin = vendor.some(isPluginHarnessKey);
  return (session) => {
    const key = sessionHarnessKey(session);
    return selected.has(key)
      || (selected.has(PLUGIN_ENGINE_AGENT_KIND) && isPluginHarnessKey(key))
      || (key === PLUGIN_ENGINE_AGENT_KIND && anyPlugin);
  };
}

const GROUP_BY_VALUES: ReadonlySet<string> = new Set<FilterGroupBy>(['project', 'worktree', 'flat']);

export function loadGroupBy(): FilterGroupBy {
  const storage = safeStorage();
  if (!storage) return 'project';
  let raw: string | null = null;
  try {
    raw = storage.getItem(GROUP_BY_KEY);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupBy:', err);
    return 'project';
  }
  if (raw && GROUP_BY_VALUES.has(raw)) return raw as FilterGroupBy;
  return 'project';
}

export function persistGroupBy(groupBy: FilterGroupBy): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(GROUP_BY_KEY, groupBy);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupBy:', err);
  }
}

export function loadGroupDialogue(): boolean {
  const storage = safeStorage();
  if (!storage) return true;
  try {
    return storage.getItem(GROUP_DIALOGUE_KEY) !== 'false';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupDialogue:', err);
    return true;
  }
}

export function persistGroupDialogue(groupDialogue: boolean): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(GROUP_DIALOGUE_KEY, String(groupDialogue));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupDialogue:', err);
  }
}

export function loadGroupAutomation(): boolean {
  const storage = safeStorage();
  if (!storage) return true;
  try {
    return storage.getItem(GROUP_AUTOMATION_KEY) !== 'false';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupAutomation:', err);
    return true;
  }
}

export function persistGroupAutomation(groupAutomation: boolean): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(GROUP_AUTOMATION_KEY, String(groupAutomation));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupAutomation:', err);
  }
}

export function loadGroupIm(): boolean {
  const storage = safeStorage();
  if (!storage) return true;
  try {
    return storage.getItem(GROUP_IM_KEY) !== 'false';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupIm:', err);
    return true;
  }
}

export function persistGroupIm(groupIm: boolean): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(GROUP_IM_KEY, String(groupIm));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupIm:', err);
  }
}

export function loadGroupPlugin(): boolean {
  try {
    return safeStorage()?.getItem(GROUP_PLUGIN_KEY) !== 'false';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupPlugin:', err);
    return true;
  }
}

export function persistGroupPlugin(groupPlugin: boolean): void {
  try {
    safeStorage()?.setItem(GROUP_PLUGIN_KEY, String(groupPlugin));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupPlugin:', err);
  }
}

export const HIDE_AUTOMATIONS_KEYS: Record<TaskListMode, string> = {
  tasks: 'cc-agent.sidebar.filter.hideAutomations',
  inbox: 'cc-agent.sidebar.filter.inbox.hideAutomations',
};

export function loadHideAutomations(mode: TaskListMode): boolean {
  try { return safeStorage()?.getItem(HIDE_AUTOMATIONS_KEYS[mode]) === 'true'; } catch { return false; }
}

export function persistHideAutomations(hide: boolean, mode: TaskListMode): void {
  try {
    if (hide) safeStorage()?.setItem(HIDE_AUTOMATIONS_KEYS[mode], 'true');
    else safeStorage()?.removeItem(HIDE_AUTOMATIONS_KEYS[mode]);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist inbox automation filter:', err);
  }
}

export const HIDE_IM_KEYS: Record<TaskListMode, string> = {
  tasks: 'cc-agent.sidebar.filter.hideIm',
  inbox: 'cc-agent.sidebar.filter.inbox.hideIm',
};

export function loadHideIm(mode: TaskListMode): boolean {
  try { return safeStorage()?.getItem(HIDE_IM_KEYS[mode]) === 'true'; } catch { return false; }
}

export function persistHideIm(hide: boolean, mode: TaskListMode): void {
  try {
    if (hide) safeStorage()?.setItem(HIDE_IM_KEYS[mode], 'true');
    else safeStorage()?.removeItem(HIDE_IM_KEYS[mode]);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist im hide filter:', err);
  }
}

export const HIDE_TASK_CREATED_KEYS: Record<TaskListMode, string> = {
  tasks: 'cc-agent.sidebar.filter.hideTaskCreated',
  inbox: 'cc-agent.sidebar.filter.inbox.hideTaskCreated',
};

export function loadHideTaskCreated(mode: TaskListMode): boolean {
  try { return safeStorage()?.getItem(HIDE_TASK_CREATED_KEYS[mode]) === 'true'; } catch { return false; }
}

export function persistHideTaskCreated(hide: boolean, mode: TaskListMode): void {
  try {
    if (hide) safeStorage()?.setItem(HIDE_TASK_CREATED_KEYS[mode], 'true');
    else safeStorage()?.removeItem(HIDE_TASK_CREATED_KEYS[mode]);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist task-created filter:', err);
  }
}

export const HIDE_GROUP_CHAT_KEYS: Record<TaskListMode, string> = {
  tasks: 'cc-agent.sidebar.filter.hideGroupChat',
  inbox: 'cc-agent.sidebar.filter.inbox.hideGroupChat',
};

export function loadHideGroupChat(mode: TaskListMode): boolean {
  try { return safeStorage()?.getItem(HIDE_GROUP_CHAT_KEYS[mode]) === 'true'; } catch { return false; }
}

export function persistHideGroupChat(hide: boolean, mode: TaskListMode): void {
  try {
    if (hide) safeStorage()?.setItem(HIDE_GROUP_CHAT_KEYS[mode], 'true');
    else safeStorage()?.removeItem(HIDE_GROUP_CHAT_KEYS[mode]);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist group-chat hide filter:', err);
  }
}

export function pluginSourcesStorageKey(ownerId: string | null, mode: TaskListMode): string {
  return JSON.stringify([PLUGIN_SOURCES_KEY, ownerId, mode]);
}

export function loadPluginSources(ownerId: string | null, mode: TaskListMode): PluginSessionFilter {
  try {
    const raw = safeStorage()?.getItem(pluginSourcesStorageKey(ownerId, mode));
    return parsePluginSessionFilter(JSON.parse(raw ?? 'null'));
  } catch {
    return 'all';
  }
}

export function persistPluginSources(
  ownerId: string | null,
  mode: TaskListMode,
  value: PluginSessionFilter,
): void {
  try {
    safeStorage()?.setItem(pluginSourcesStorageKey(ownerId, mode), JSON.stringify(value));
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist pluginSources:', err);
  }
}

export const HIDE_EMPTY_PROJECTS_KEY = 'cc-agent.sidebar.filter.hideEmptyProjects';

export function loadHideEmptyProjects(mode: TaskListMode = 'tasks'): boolean {
  try { return safeStorage()?.getItem(sidebarModeKey(HIDE_EMPTY_PROJECTS_KEY, mode)) === 'true'; } catch { return false; }
}

export function persistHideEmptyProjects(hide: boolean, mode: TaskListMode = 'tasks'): void {
  const key = sidebarModeKey(HIDE_EMPTY_PROJECTS_KEY, mode);
  try {
    if (hide) safeStorage()?.setItem(key, 'true');
    else safeStorage()?.removeItem(key);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist empty-projects hide filter:', err);
  }
}

export function sidebarNarrowFilterCount(filter: {
  projects: FilterProjects;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
  creators: FilterCreators;
  pluginSources?: import('@cindy/maker-shared/mcp-apps').PluginSessionFilter;
}): number {
  return Number(filter.projects !== 'all')
    + Number(filter.vendor !== 'all')
    + Number((filter.pluginSources ?? 'all') !== 'all')
    + Number(filter.lastActivity !== 'all')
    + Number(Array.isArray(filter.creators) && filter.creators.length > 0);
}

type ProjectRowScope = {
  groupBy?: FilterGroupBy;
  manualPinnedOrder?: readonly string[];
};

export function canHideEmptyProjects(filter: ProjectRowScope, mode: TaskListMode): boolean {
  return mode === 'inbox' || filter.groupBy !== 'flat' || !!filter.manualPinnedOrder?.some(isPinnedProjectEntryId);
}

export function sidebarHideCount(filter: ProjectRowScope & {
  creators?: FilterCreators;
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  hideEmptyProjects?: boolean;
}, mode: TaskListMode = 'tasks'): number {
  return (filter.hideAutomations ? 1 : 0)
    + (filter.hideIm ? 1 : 0)
    + (filter.hideTaskCreated ? 1 : 0)
    + (filter.hideGroupChat ? 1 : 0)
    + (filter.hideEmptyProjects && canHideEmptyProjects(filter, mode) ? 1 : 0)
    + (filter.creators === 'none' ? 1 : 0);
}

export function sidebarContentFilterCount(filter: ProjectRowScope & {
  projects: FilterProjects;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
  creators: FilterCreators;
  hideAutomations: boolean;
  hideIm?: boolean;
  pluginSources?: import('@cindy/maker-shared/mcp-apps').PluginSessionFilter;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  hideEmptyProjects?: boolean;
}, mode: TaskListMode = 'tasks'): number {
  return sidebarNarrowFilterCount(filter) + sidebarHideCount(filter, mode);
}

export function loadGroupDevice(): boolean {
  const storage = safeStorage();
  if (!storage) return true;
  try {
    return storage.getItem(GROUP_DEVICE_KEY) !== 'false';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read groupDevice:', err);
    return true;
  }
}

export function persistGroupDevice(groupDevice: boolean): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(GROUP_DEVICE_KEY, String(groupDevice));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist groupDevice:', err);
  }
}

export function loadDeviceGroupCollapsedKeys(): ReadonlySet<string> {
  const storage = safeStorage();
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(DEVICE_GROUP_COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read deviceGroupCollapsed:', err);
    return new Set();
  }
}

export function persistDeviceGroupCollapsedKeys(keys: ReadonlySet<string>): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(DEVICE_GROUP_COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist deviceGroupCollapsed:', err);
  }
}

export function loadDialogueGroupCollapsedKeys(): ReadonlySet<string> {
  const storage = safeStorage();
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(DIALOGUE_GROUP_COLLAPSED_KEY);
    if (!raw || raw === 'false') return new Set();
    if (raw === 'true') return new Set([DIALOGUE_GROUP_ALL_KEY]);
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read dialogueGroupCollapsed:', err);
    return new Set();
  }
}

export function persistDialogueGroupCollapsedKeys(keys: ReadonlySet<string>): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist dialogueGroupCollapsed:', err);
  }
}

export function loadWorktreeGroupCollapsedKeys(): ReadonlySet<string> {
  const storage = safeStorage();
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(WORKTREE_GROUP_COLLAPSED_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read worktreeGroupCollapsed:', err);
    return new Set();
  }
}

export function persistWorktreeGroupCollapsedKeys(keys: ReadonlySet<string>): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(WORKTREE_GROUP_COLLAPSED_KEY, JSON.stringify([...keys]));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist worktreeGroupCollapsed:', err);
  }
}

export function loadPinnedSectionCollapsed(): boolean {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    return storage.getItem(PINNED_SECTION_COLLAPSED_KEY) === 'true';
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read pinnedSectionCollapsed:', err);
    return false;
  }
}

export function persistPinnedSectionCollapsed(collapsed: boolean): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    if (collapsed) storage.setItem(PINNED_SECTION_COLLAPSED_KEY, 'true');
    else storage.removeItem(PINNED_SECTION_COLLAPSED_KEY);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist pinnedSectionCollapsed:', err);
  }
}

const LAST_ACTIVITY_VALUES: ReadonlySet<string> = new Set<FilterLastActivity>([
  'all',
  '1d',
  '3d',
  '7d',
  '30d',
]);

export function loadLastActivity(mode: TaskListMode = 'tasks'): FilterLastActivity {
  const storage = safeStorage();
  if (!storage) return 'all';
  let raw: string | null = null;
  try {
    raw = storage.getItem(sidebarModeKey(LAST_ACTIVITY_KEY, mode));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read lastActivity:', err);
    return 'all';
  }
  if (raw && LAST_ACTIVITY_VALUES.has(raw)) return raw as FilterLastActivity;
  return 'all';
}

export function persistLastActivity(lastActivity: FilterLastActivity, mode: TaskListMode = 'tasks'): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(sidebarModeKey(LAST_ACTIVITY_KEY, mode), lastActivity);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist lastActivity:', err);
  }
}

const LEGACY_MANUAL_PROJECT_SORT_VALUE = 'manual';
const MANUAL_SESSION_SORT_STORAGE_VALUE = 'manual-order';
const SORT_BY_VALUES: ReadonlySet<string> = new Set<FilterSortBy>([
  'recency',
  'created',
  'priority',
]);
const PROJECT_ORDER_VALUES: ReadonlySet<string> = new Set<FilterProjectOrder>([
  'activity',
  'custom',
]);

export function loadPinnedSortBy(): PinnedSortBy {
  try {
    return safeStorage()?.getItem(PINNED_SORT_BY_KEY) === 'recency' ? 'recency' : 'manual';
  } catch (err) {
    log.warn('failed to read pinned sort preference', err);
    return 'manual';
  }
}

export function persistPinnedSortBy(sortBy: PinnedSortBy): void {
  try {
    const storage = safeStorage();
    if (sortBy === 'manual') storage?.removeItem(PINNED_SORT_BY_KEY);
    else storage?.setItem(PINNED_SORT_BY_KEY, sortBy);
  } catch (err) {
    log.warn('failed to persist pinned sort preference', err);
  }
}

export function loadSortBy(): FilterSortBy {
  const storage = safeStorage();
  if (!storage) return 'recency';
  let raw: string | null = null;
  try {
    raw = storage.getItem(SORT_BY_KEY);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read sortBy:', err);
    return 'recency';
  }
  if (raw === MANUAL_SESSION_SORT_STORAGE_VALUE) return 'manual';
  if (raw && SORT_BY_VALUES.has(raw)) return raw as FilterSortBy;
  return 'recency';
}

export function persistSortBy(sortBy: FilterSortBy): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(
      SORT_BY_KEY,
      sortBy === 'manual' ? MANUAL_SESSION_SORT_STORAGE_VALUE : sortBy,
    );
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist sortBy:', err);
  }
}

export function loadProjectOrder(): FilterProjectOrder {
  const storage = safeStorage();
  if (!storage) return 'activity';
  let raw: string | null = null;
  let legacySort: string | null = null;
  try {
    raw = storage.getItem(PROJECT_ORDER_KEY);
    legacySort = storage.getItem(SORT_BY_KEY);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read projectOrder:', err);
    return 'activity';
  }
  if (raw && PROJECT_ORDER_VALUES.has(raw)) return raw as FilterProjectOrder;
  if (legacySort === LEGACY_MANUAL_PROJECT_SORT_VALUE) return 'custom';
  if (!isFirstRunOfFreshInstall()) return 'activity';
  persistProjectOrder('custom');
  return 'custom';
}

export function persistProjectOrder(projectOrder: FilterProjectOrder): boolean {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    storage.setItem(PROJECT_ORDER_KEY, projectOrder);
    return storage.getItem(PROJECT_ORDER_KEY) === projectOrder;
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist projectOrder:', err);
    return false;
  }
}

export function migrateLegacyManualSort(): void {
  const storage = safeStorage();
  if (!storage) return;
  let raw: string | null = null;
  let existingProjectOrder: string | null = null;
  try {
    raw = storage.getItem(SORT_BY_KEY);
    existingProjectOrder = storage.getItem(PROJECT_ORDER_KEY);
  } catch {
    return;
  }
  if (raw !== LEGACY_MANUAL_PROJECT_SORT_VALUE) return;
  if (existingProjectOrder && PROJECT_ORDER_VALUES.has(existingProjectOrder)) {
    persistSortBy('recency');
    return;
  }
  if (!persistProjectOrder('custom')) return;
  persistSortBy('recency');
}

const ROW_IDENTITY_FIELDS = [
  'project',
  'projectName',
  'harness',
  'automation',
  'teammate',
  'remote',
] as const;
const LEGACY_V2_DEFAULT_SET: ReadonlySet<string> = new Set([
  'time',
  'harness',
  'project',
  'teammate',
]);
const LEGACY_V3_DEFAULT_SET: ReadonlySet<string> = new Set(['time', 'project']);
const TASK_INFO_VALUES: ReadonlySet<string> = new Set<TaskInfoField>([
  'unmerged',
  'time',
  'pr',
  'worktree',
  'tokens',
  'cost',
  ...ROW_IDENTITY_FIELDS,
]);
export const DEFAULT_TASK_INFO_FIELDS: readonly TaskInfoField[] = ['unmerged', 'time'];
const TASK_INFO_VERSION = 5;

function withUnmergedField(fields: readonly TaskInfoField[]): TaskInfoField[] {
  if (fields.length === 0 || fields.includes('unmerged')) return [...fields];
  const position = Math.max(fields.indexOf('time'), 0);
  return [...fields.slice(0, position), 'unmerged', ...fields.slice(position)];
}

function matchesFieldSet(fields: readonly TaskInfoField[], expected: ReadonlySet<string>): boolean {
  return fields.length === expected.size && fields.every((field) => expected.has(field));
}

export function loadTaskInfoFields(mode: TaskListMode = 'tasks'): TaskInfoField[] {
  const storage = safeStorage();
  if (!storage) return [...DEFAULT_TASK_INFO_FIELDS];
  let raw: string | null = null;
  try {
    raw = storage.getItem(sidebarModeKey(TASK_INFO_KEY, mode));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to read taskInfo:', err);
    return [...DEFAULT_TASK_INFO_FIELDS];
  }
  if (raw == null) return [...DEFAULT_TASK_INFO_FIELDS];
  try {
    const parsed = JSON.parse(raw);
    const legacy = Array.isArray(parsed);
    const version = legacy ? 0 : parsed?.version;
    if (![0, 1, 2, 3, 4, TASK_INFO_VERSION].includes(version)) {
      return [...DEFAULT_TASK_INFO_FIELDS];
    }
    const values = legacy ? parsed : parsed.fields;
    if (!Array.isArray(values)) return [...DEFAULT_TASK_INFO_FIELDS];
    const seen = new Set<string>();
    const cleaned: TaskInfoField[] = [];
    for (const value of values) {
      if (typeof value !== 'string' || !TASK_INFO_VALUES.has(value) || seen.has(value)) continue;
      seen.add(value);
      cleaned.push(value as TaskInfoField);
    }
    if (
      (version === 2 && matchesFieldSet(cleaned, LEGACY_V2_DEFAULT_SET)) ||
      (version === 3 && matchesFieldSet(cleaned, LEGACY_V3_DEFAULT_SET))
    ) {
      return [...DEFAULT_TASK_INFO_FIELDS];
    }
    return version === TASK_INFO_VERSION ? cleaned : withUnmergedField(cleaned);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to parse taskInfo JSON:', err);
    return [...DEFAULT_TASK_INFO_FIELDS];
  }
}

export function persistTaskInfoFields(fields: readonly TaskInfoField[], mode: TaskListMode = 'tasks'): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(sidebarModeKey(TASK_INFO_KEY, mode), JSON.stringify({ version: TASK_INFO_VERSION, fields }));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist taskInfo:', err);
  }
}

export function nextTaskInfoAfterToggle(
  prev: readonly TaskInfoField[],
  field: TaskInfoField,
): TaskInfoField[] {
  const idx = prev.indexOf(field);
  if (idx >= 0) return prev.slice(0, idx).concat(prev.slice(idx + 1));
  return prev.concat(field);
}

export function loadManualProjectOrder(ownerId: string | null): string[] {
  const raw = readSidebarOwnerStorage(MANUAL_PROJECT_ORDER_KEY, ownerId);
  if (raw == null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to parse manualProjectOrder JSON:', err);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const value of parsed) {
    const key = typeof value === 'string' ? normalizeProjectKey(value) : null;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    cleaned.push(key);
  }
  return cleaned;
}

export function persistManualProjectOrder(order: readonly string[], ownerId: string | null): void {
  if (!writeSidebarOwnerStorage(MANUAL_PROJECT_ORDER_KEY, ownerId, JSON.stringify(order))) {
    log.warn('[useSidebarFilter] failed to persist manualProjectOrder');
  }
}

export type ManualProjectSessionOrders = Readonly<Record<string, readonly string[]>>;

const MANUAL_PROJECT_SESSION_ORDER_VERSION = 1;

function uniqueSessionKeys(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    cleaned.push(value);
  }
  return cleaned;
}

export function loadManualProjectSessionOrders(ownerId: string | null): Record<string, string[]> {
  const raw = readSidebarOwnerStorage(MANUAL_PROJECT_SESSION_ORDER_KEY, ownerId);
  if (raw == null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn('[useSidebarFilter] failed to parse manualProjectSessionOrder JSON:', err);
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as { version?: unknown; orders?: unknown };
  if (record.version !== MANUAL_PROJECT_SESSION_ORDER_VERSION) return {};
  const orders = record.orders;
  if (!orders || typeof orders !== 'object' || Array.isArray(orders)) return {};
  const cleaned: Record<string, string[]> = {};
  for (const [rawKey, rawOrder] of Object.entries(orders as Record<string, unknown>)) {
    const projectKey = normalizeProjectKey(rawKey);
    if (!projectKey || !Array.isArray(rawOrder)) continue;
    const order = uniqueSessionKeys(rawOrder);
    if (order.length === 0) continue;
    cleaned[projectKey] = order;
  }
  return cleaned;
}

export function persistManualProjectSessionOrders(
  orders: ManualProjectSessionOrders,
  ownerId: string | null,
): void {
  const scoped: Record<string, string[]> = {};
  for (const [projectKey, order] of Object.entries(orders)) {
    const key = normalizeProjectKey(projectKey);
    const cleaned = uniqueSessionKeys(order ?? []);
    if (!key || cleaned.length === 0) continue;
    scoped[key] = cleaned;
  }
  const payload = JSON.stringify({
    version: MANUAL_PROJECT_SESSION_ORDER_VERSION,
    orders: scoped,
  });
  if (!writeSidebarOwnerStorage(MANUAL_PROJECT_SESSION_ORDER_KEY, ownerId, payload)) {
    log.warn('[useSidebarFilter] failed to persist manualProjectSessionOrder');
  }
}

export function filterManualSessionOrder(
  order: readonly string[],
  activeKeys: readonly string[],
): string[] {
  const active = new Set(activeKeys);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const key of order) {
    if (!active.has(key) || seen.has(key)) continue;
    seen.add(key);
    kept.push(key);
  }
  return kept;
}

export function appendMissingSessionKeys(
  order: readonly string[],
  keys: readonly string[],
): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const key of order) {
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export function mergeVisibleManualSessionOrder(
  currentOrder: readonly string[],
  visibleOrder: readonly string[],
): string[] {
  const visible = filterManualSessionOrder(visibleOrder, currentOrder);
  if (visible.length === 0) return [...currentOrder];
  return mergeVisibleReorder(currentOrder, visible);
}

export function retainStoredSessionKeys(
  merged: readonly string[],
  stored: readonly string[],
  groupKeyOf?: (key: string) => string | null,
): string[] {
  const result = [...merged];
  const present = new Set(result);
  let lastHiddenIndex = -1;
  stored.forEach((key, index) => {
    if (present.has(key)) return;
    const groupKey = groupKeyOf?.(key) ?? null;
    if (groupKey) {
      let groupAnchor = -1;
      for (let probe = result.length - 1; probe >= 0; probe -= 1) {
        if ((groupKeyOf?.(result[probe] as string) ?? null) === groupKey) {
          groupAnchor = probe;
          break;
        }
      }
      if (groupAnchor >= 0) {
        const target =
          lastHiddenIndex >= 0 && groupAnchor + 1 <= lastHiddenIndex
            ? lastHiddenIndex + 1
            : groupAnchor + 1;
        result.splice(target, 0, key);
        present.add(key);
        lastHiddenIndex = target;
        return;
      }
    }
    let insertAt = -1;
    for (let probe = index - 1; probe >= 0; probe -= 1) {
      const anchorIndex = result.indexOf(stored[probe] as string);
      if (anchorIndex >= 0) {
        insertAt = anchorIndex + 1;
        break;
      }
    }
    if (insertAt < 0) {
      for (let probe = index + 1; probe < stored.length; probe += 1) {
        const nextIndex = result.indexOf(stored[probe] as string);
        if (nextIndex >= 0) {
          insertAt = nextIndex;
          break;
        }
      }
    }
    if (insertAt < 0) insertAt = result.length;
    if (lastHiddenIndex >= 0 && insertAt <= lastHiddenIndex) insertAt = lastHiddenIndex + 1;
    result.splice(insertAt, 0, key);
    present.add(key);
    lastHiddenIndex = insertAt;
  });
  return result;
}

export function resolveManualSessionOrderEntry(
  orders: Readonly<Record<string, readonly string[]>>,
  projectKey: string,
  scope: ProjectKeyComparisonScope = '',
): { key: string; order: readonly string[] } {
  const identity = projectKeyComparisonKey(projectKey, scope) ?? projectKey;
  for (const [storedKey, order] of Object.entries(orders)) {
    if ((projectKeyComparisonKey(storedKey, scope) ?? storedKey) === identity) {
      return { key: storedKey, order };
    }
  }
  return { key: projectKey, order: [] };
}

export function reconcileManualSessionOrder(
  stored: readonly string[],
  fallbackOrderedKeys: readonly string[],
  groupKeyOf?: (key: string) => string | null,
): string[] {
  const result = filterManualSessionOrder(stored, fallbackOrderedKeys);
  const placed = new Set(result);
  let lastInsertedIndex = -1;
  const place = (index: number, key: string) => {
    const insertAt = lastInsertedIndex >= 0 && index <= lastInsertedIndex ? lastInsertedIndex + 1 : index;
    result.splice(insertAt, 0, key);
    placed.add(key);
    lastInsertedIndex = insertAt;
  };
  fallbackOrderedKeys.forEach((key, index) => {
    if (placed.has(key)) return;
    const groupKey = groupKeyOf?.(key) ?? null;
    if (groupKey) {
      let groupAnchor = -1;
      for (let probe = result.length - 1; probe >= 0; probe -= 1) {
        if ((groupKeyOf?.(result[probe] as string) ?? null) === groupKey) {
          groupAnchor = probe;
          break;
        }
      }
      if (groupAnchor >= 0) {
        place(groupAnchor + 1, key);
        return;
      }
    }
    let insertAt = 0;
    for (let probe = index - 1; probe >= 0; probe -= 1) {
      const neighbourIndex = result.indexOf(fallbackOrderedKeys[probe] as string);
      if (neighbourIndex >= 0) {
        insertAt = neighbourIndex + 1;
        break;
      }
    }
    place(insertAt, key);
  });
  return result;
}

export function normalizeManualProjectOrder(
  prev: readonly string[],
  activeWorkingDirs: readonly string[],
  localPlatform: ProjectKeyComparisonScope = '',
): string[] {
  const activeKeys = normalizeProjectKeyList(activeWorkingDirs, localPlatform);
  const activeIdentities = new Set(
    activeKeys.map((key) => projectKeyComparisonKey(key, localPlatform) ?? key),
  );
  const prevKeys: string[] = [];
  const seen = new Set<string>();
  for (const wd of prev) {
    const key = normalizeProjectKey(wd);
    if (!key) continue;
    const identity = projectKeyComparisonKey(key, localPlatform) ?? key;
    if (!activeIdentities.has(identity) || seen.has(identity)) continue;
    seen.add(identity);
    prevKeys.push(key);
  }
  for (const key of activeKeys) {
    const identity = projectKeyComparisonKey(key, localPlatform) ?? key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    prevKeys.push(key);
  }
  return prevKeys;
}

export function moveManualProjectOrder(
  prev: readonly string[],
  activeWorkingDirs: readonly string[],
  sourceWorkingDir: string,
  targetWorkingDir: string,
  position: ManualProjectDropPosition,
  localPlatform: ProjectKeyComparisonScope = '',
): string[] {
  const normalized = normalizeManualProjectOrder(prev, activeWorkingDirs, localPlatform);
  const sourceKey = normalizeProjectKey(sourceWorkingDir);
  const targetKey = normalizeProjectKey(targetWorkingDir);
  if (!sourceKey || !targetKey) return normalized;
  const sourceIdentity = projectKeyComparisonKey(sourceKey, localPlatform) ?? sourceKey;
  const targetIdentity = projectKeyComparisonKey(targetKey, localPlatform) ?? targetKey;
  if (sourceIdentity === targetIdentity) return normalized;
  const sourceIndex = normalized.findIndex(
    (key) => (projectKeyComparisonKey(key, localPlatform) ?? key) === sourceIdentity,
  );
  const targetIndex = normalized.findIndex(
    (key) => (projectKeyComparisonKey(key, localPlatform) ?? key) === targetIdentity,
  );
  if (sourceIndex < 0 || targetIndex < 0) return normalized;

  const sourceRepresentative = normalized[sourceIndex] as string;
  const withoutSource = normalized.slice();
  withoutSource.splice(sourceIndex, 1);
  const targetIndexAfterRemoval = withoutSource.findIndex(
    (key) => (projectKeyComparisonKey(key, localPlatform) ?? key) === targetIdentity,
  );
  if (targetIndexAfterRemoval < 0) return normalized;
  const insertIndex = position === 'after' ? targetIndexAfterRemoval + 1 : targetIndexAfterRemoval;
  withoutSource.splice(insertIndex, 0, sourceRepresentative);
  return withoutSource;
}

export interface LoadedManualPinnedOrder {
  order: string[];
  needsLegacyMigration: boolean;
}

export function loadManualPinnedOrder(snapshot: SidebarSettingsSnapshot): LoadedManualPinnedOrder {
  if (snapshot.pinnedOrderIsAuthoritative) {
    clearClaimedLegacySidebarStorage(MANUAL_PINNED_ORDER_KEY, snapshot.dataOwnerId);
    return {
      order: Array.from(snapshot.pinnedOrder),
      needsLegacyMigration: false,
    };
  }
  const raw = readClaimedLegacySidebarStorage(MANUAL_PINNED_ORDER_KEY, snapshot.dataOwnerId);
  if (raw === null) {
    return {
      order: Array.from(snapshot.pinnedOrder),
      needsLegacyMigration: false,
    };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        order: Array.from(snapshot.pinnedOrder),
        needsLegacyMigration: false,
      };
    }
    const legacy = normalizeSidebarPinnedOrder(parsed);
    return {
      order: Array.from(legacy),
      needsLegacyMigration: true,
    };
  } catch {
    return {
      order: Array.from(snapshot.pinnedOrder),
      needsLegacyMigration: false,
    };
  }
}

export function persistManualPinnedOrder(
  mutation: SidebarPinnedOrderMutation,
  ownerStamp: DataOwnerPushStamp,
): Promise<string[]> {
  if (typeof window?.electronAPI === 'undefined') return Promise.resolve([]);
  return window.electronAPI.sidebarSettings.mutatePinnedOrder(mutation, ownerStamp);
}

export function finishManualPinnedOrderLegacyMigration(ownerId: string | null): void {
  clearClaimedLegacySidebarStorage(MANUAL_PINNED_ORDER_KEY, ownerId);
}

export function normalizeManualPinnedOrder(
  prev: readonly string[],
  activeEntryIds: readonly string[],
  comparisonKey: (entryId: string) => string = (entryId) => entryId,
): string[] {
  const activeSet = new Set(activeEntryIds.map(comparisonKey));
  const seen = new Set<string>();
  const next: string[] = [];

  for (const id of prev) {
    const identity = comparisonKey(id);
    if (!activeSet.has(identity) || seen.has(identity)) continue;
    seen.add(identity);
    next.push(id);
  }

  for (const id of activeEntryIds) {
    const identity = comparisonKey(id);
    if (seen.has(identity)) continue;
    seen.add(identity);
    next.push(id);
  }

  return next;
}

export function mergeVisibleReorder(
  currentFullOrder: readonly string[],
  visibleNewOrder: readonly string[],
  comparisonKey: (id: string) => string = (id) => id,
): string[] {
  const storedRepresentatives = new Map<string, string>();
  for (const id of currentFullOrder) {
    const identity = comparisonKey(id);
    if (!storedRepresentatives.has(identity)) storedRepresentatives.set(identity, id);
  }
  const visibleSet = new Set(visibleNewOrder.map(comparisonKey));
  const queue = visibleNewOrder.map((id) => storedRepresentatives.get(comparisonKey(id)) ?? id);
  const result: string[] = [];
  for (const id of currentFullOrder) {
    if (visibleSet.has(comparisonKey(id))) {
      result.push(queue.length > 0 ? (queue.shift() as string) : id);
    } else {
      result.push(id);
    }
  }
  for (const id of queue) result.push(id);
  return result;
}

export interface VisibleProjectReorderMove {
  movedId: string;
  oldIndex: number;
  newIndex: number;
}

function resolveCollapsedSingleMove(
  visibleBefore: readonly string[],
  visibleNewOrder: readonly string[],
  comparisonKey: (id: string) => string,
  move?: VisibleProjectReorderMove,
): { movedIdentity: string; targetIdentity: string; position: ManualProjectDropPosition } | null {
  if (
    move &&
    move.oldIndex !== move.newIndex &&
    move.oldIndex >= 0 &&
    move.newIndex >= 0 &&
    move.oldIndex < visibleBefore.length &&
    move.newIndex < visibleNewOrder.length
  ) {
    const movedIdentity = comparisonKey(move.movedId);
    if (
      comparisonKey(visibleBefore[move.oldIndex] as string) === movedIdentity &&
      comparisonKey(visibleNewOrder[move.newIndex] as string) === movedIdentity
    ) {
      if (move.newIndex < move.oldIndex) {
        const nextNeighbor = visibleNewOrder[move.newIndex + 1];
        if (nextNeighbor != null) {
          return {
            movedIdentity,
            targetIdentity: comparisonKey(nextNeighbor),
            position: 'before',
          };
        }
      } else {
        const prevNeighbor = visibleNewOrder[move.newIndex - 1];
        if (prevNeighbor != null) {
          return {
            movedIdentity,
            targetIdentity: comparisonKey(prevNeighbor),
            position: 'after',
          };
        }
      }
    }
  }

  if (visibleBefore.length !== visibleNewOrder.length || visibleBefore.length < 2) return null;
  const beforeIds = visibleBefore.map(comparisonKey);
  const afterIds = visibleNewOrder.map(comparisonKey);
  let firstDiff = -1;
  let lastDiff = -1;
  for (let i = 0; i < beforeIds.length; i += 1) {
    if (beforeIds[i] !== afterIds[i]) {
      if (firstDiff < 0) firstDiff = i;
      lastDiff = i;
    }
  }
  if (firstDiff < 0 || lastDiff <= firstDiff) return null;

  if (afterIds[firstDiff] === beforeIds[lastDiff]) {
    let matchesUpward = true;
    for (let i = firstDiff + 1; i <= lastDiff; i += 1) {
      if (afterIds[i] !== beforeIds[i - 1]) {
        matchesUpward = false;
        break;
      }
    }
    if (matchesUpward) {
      return {
        movedIdentity: afterIds[firstDiff] as string,
        targetIdentity: afterIds[firstDiff + 1] as string,
        position: 'before',
      };
    }
  }

  if (afterIds[lastDiff] === beforeIds[firstDiff]) {
    let matchesDownward = true;
    for (let i = firstDiff; i < lastDiff; i += 1) {
      if (afterIds[i] !== beforeIds[i + 1]) {
        matchesDownward = false;
        break;
      }
    }
    if (matchesDownward) {
      return {
        movedIdentity: afterIds[lastDiff] as string,
        targetIdentity: afterIds[lastDiff - 1] as string,
        position: 'after',
      };
    }
  }

  return null;
}

export function applyVisibleProjectReorder(
  currentFullOrder: readonly string[],
  visibleBefore: readonly string[],
  visibleNewOrder: readonly string[],
  options: {
    collapsedScope?: readonly string[];
    move?: VisibleProjectReorderMove;
    comparisonKey?: (id: string) => string;
  },
): string[] {
  const keyOf = options.comparisonKey ?? ((id: string) => id);
  if (!options.collapsedScope) {
    return mergeVisibleReorder(currentFullOrder, visibleNewOrder, keyOf);
  }
  const scopeIdentities = new Set(options.collapsedScope.map(keyOf));
  const scopedOrder = currentFullOrder.filter((id) => scopeIdentities.has(keyOf(id)));
  const scopedIdentities = new Set(scopedOrder.map(keyOf));
  if (visibleNewOrder.some((id) => !scopedIdentities.has(keyOf(id)))) {
    return mergeVisibleReorder(currentFullOrder, visibleNewOrder, keyOf);
  }
  const resolved = resolveCollapsedSingleMove(visibleBefore, visibleNewOrder, keyOf, options.move);
  if (!resolved || resolved.movedIdentity === resolved.targetIdentity) {
    return mergeVisibleReorder(currentFullOrder, visibleNewOrder, keyOf);
  }
  const sourceIndex = scopedOrder.findIndex((id) => keyOf(id) === resolved.movedIdentity);
  if (sourceIndex < 0) {
    return mergeVisibleReorder(currentFullOrder, visibleNewOrder, keyOf);
  }
  const [sourceRepresentative] = scopedOrder.splice(sourceIndex, 1);
  const targetIndex = scopedOrder.findIndex((id) => keyOf(id) === resolved.targetIdentity);
  if (targetIndex < 0) {
    return mergeVisibleReorder(currentFullOrder, visibleNewOrder, keyOf);
  }
  const insertIndex = resolved.position === 'after' ? targetIndex + 1 : targetIndex;
  scopedOrder.splice(insertIndex, 0, sourceRepresentative as string);
  return mergeVisibleReorder(currentFullOrder, scopedOrder, keyOf);
}

export function buildManualPinnedReorder(
  rankedOrder: readonly string[],
  activeEntryIds: readonly string[],
  visibleNewOrder: readonly string[],
  comparisonKey: (entryId: string) => string = (entryId) => entryId,
): { baseOrder: string[]; order: string[] } {
  const displayOrder = normalizeManualPinnedOrder(rankedOrder, activeEntryIds, comparisonKey);
  const rankedIdentities = new Set(rankedOrder.map(comparisonKey));
  return {
    baseOrder: displayOrder.filter((entryId) => rankedIdentities.has(comparisonKey(entryId))),
    order: mergeVisibleReorder(displayOrder, visibleNewOrder, comparisonKey),
  };
}

export function snapshotManualProjectOrder(
  visualVisibleKeys: readonly string[],
  baselineKeys: readonly string[],
  localPlatform: ProjectKeyComparisonScope = '',
): string[] {
  const fullOrder = normalizeManualProjectOrder([], baselineKeys, localPlatform);
  return mergeVisibleReorder(
    fullOrder,
    visualVisibleKeys,
    (projectKey) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
  );
}

export function gcProjectsAgainstActive(
  prev: FilterProjects,
  activeWorkingDirs: readonly string[],
  localPlatform: ProjectKeyComparisonScope = 'linux',
): FilterProjects {
  if (prev === 'all') return prev;
  const activeComparisonKeys = new Set(
    normalizeProjectKeyList(activeWorkingDirs)
      .map((projectKey) => projectKeyComparisonKey(projectKey, localPlatform))
      .filter((projectKey): projectKey is string => projectKey != null),
  );
  const normalizedPrev = normalizeFilterProjectList(prev, localPlatform);
  const filtered = normalizedPrev.filter((projectKey) => {
    if (projectKey === DIALOGUE_FILTER_KEY) return true;
    const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
    return comparisonKey != null && activeComparisonKeys.has(comparisonKey);
  });
  if (filtered.length === 0) return 'all';
  if (filtered.length === normalizedPrev.length && arraysEqual(normalizedPrev, prev)) return prev;
  if (filtered.length === normalizedPrev.length) return normalizedPrev;
  return filtered;
}

function normalizeFilterEntry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw === DIALOGUE_FILTER_KEY) return DIALOGUE_FILTER_KEY;
  return normalizeProjectKey(raw);
}

function normalizeFilterProjectList(values: readonly unknown[], localPlatform?: ProjectKeyComparisonScope): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = normalizeFilterEntry(value);
    if (!key) continue;
    const identity =
      localPlatform == null ? key : (projectFilterEntryIdentity(key, localPlatform) ?? key);
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(key);
  }
  return out;
}

function normalizeProjectKeyList(values: readonly unknown[], localPlatform: ProjectKeyComparisonScope = ''): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = typeof value === 'string' ? normalizeProjectKey(value) : null;
    if (!key) continue;
    const identity = projectKeyComparisonKey(key, localPlatform) ?? key;
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(key);
  }
  return out;
}

function findProjectFilterIndex(
  projectKeys: readonly string[],
  projectKey: string,
  localPlatform: ProjectKeyComparisonScope,
): number {
  const identity = projectFilterEntryIdentity(projectKey, localPlatform);
  if (identity == null) return -1;
  return projectKeys.findIndex(
    (candidate) => projectFilterEntryIdentity(candidate, localPlatform) === identity,
  );
}

function projectFilterEntryIdentity(projectKey: string, localPlatform: ProjectKeyComparisonScope): string | null {
  if (projectKey === DIALOGUE_FILTER_KEY) return DIALOGUE_FILTER_KEY;
  return projectKeyComparisonKey(projectKey, localPlatform);
}

function arraysEqual(a: readonly string[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}
