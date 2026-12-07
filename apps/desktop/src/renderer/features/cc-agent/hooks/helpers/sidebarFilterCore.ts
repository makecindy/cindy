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
import { isFirstRunOfFreshInstall } from '../../lib/sidebarInstallVintage';

const log = createLogger('SidebarFilterCore');
/**
 * sidebarFilterCore — useSidebarFilter 的纯函数核心（F-PJ-10 V0.5.1）
 * ---------------------------------------------------------------------------
 * 把 hook 中所有可在 node 环境下脱离 React 测试的逻辑抽到这里：
 *   - localStorage 读写 + 校验
 *   - 切换 / GC reducer（输入旧 state + 动作 → 新 state，不改原值）
 *
 * 决策：vitest 配置为 `environment: 'node'`（apps/desktop/vitest.config.ts）且
 * 项目未引入 jsdom / @testing-library/react，因此 hook 单测无法直接 renderHook。
 * 这里把 hook 的"可测部分"集中暴露成纯函数，单测在 node 环境下注入一个轻量
 * 内存 localStorage shim 即可覆盖所有边界（ADR-3 同款"算法纯函数化"做法）。
 */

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
export const PINNED_SECTION_COLLAPSED_KEY = 'cc-agent.sidebar.pinnedSectionCollapsed';
export const PINNED_SORT_BY_KEY = 'cc-agent.sidebar.pinnedSortBy';
export type PinnedSortBy = 'manual' | 'recency';
/** 单一混排列表(未按设备切段)里唯一对话组的折叠状态 key。 */
export const DIALOGUE_GROUP_ALL_KEY = 'all';
export const LAST_ACTIVITY_KEY = 'cc-agent.sidebar.filter.lastActivity';
export const SORT_BY_KEY = 'cc-agent.sidebar.filter.sortBy';
export const PROJECT_ORDER_KEY = 'cc-agent.sidebar.filter.projectOrder';
export const TASK_INFO_KEY = 'cc-agent.sidebar.filter.taskInfo';
export const MANUAL_PROJECT_ORDER_KEY = 'cc-agent.sidebar.filter.manualProjectOrder';
export const MANUAL_PINNED_ORDER_KEY = 'cc-agent.sidebar.pinnedSessionOrder';

export type FilterStatus = 'active' | 'archived' | 'all';
/**
 * 项目筛选里的「对话」哨兵 = 无项目归属的任务。不是真实 projectKey,
 * 不能走路径归一化,也不能被项目 GC 清掉。
 */
export const DIALOGUE_FILTER_KEY = 'dialogue';
/** 'all' 字符串字面量 = 选中"全部"；string[] = 勾选的 projectKey 和/或 DIALOGUE_FILTER_KEY。 */
export type FilterProjects = 'all' | string[];
/**
 * Harness filter；沿用 vendor 存储键，兼容已有筛选偏好。
 * 'all' = 不筛选；string[] = 勾选的 Harness 键（见 sessionHarnessKey）。内置 Harness 的键是
 * 'cc' / 'codex' / 'pi'；插件带来的 Harness 数量不固定，键是任务上的 providerId。
 */
export type FilterVendor = 'all' | string[];
export const BUILTIN_HARNESS_KEYS = ['cc', 'codex', 'pi'] as const;
/**
 * Sidebar 主列表分组方式(侧边栏重设计 D 期)。
 *   - project: 「按项目分组」开——有项目的任务收进项目行(默认)。
 *   - flat:   「按项目分组」关——全部平铺,行尾带项目来源标签。
 * 旧值 'date'(按日期分组)已删除,存量值回退 'project'。
 */
export type FilterGroupBy = 'project' | 'flat';
/** 最近活跃范围筛选。默认 all。 */
export type FilterLastActivity = 'all' | '1d' | '3d' | '7d' | '30d';
/** Sidebar 主列表任务排序。默认 recency(菜单文案「按时间排序」= 最近活动在前)。
 *  created = 创建时间倒序,不随任务活动重排。
 *  priority = 等待处理 > 运行中 > 其余按最近活动。
 *  旧值 'manual' 已从排序里拆出,存量回退 recency,并迁移到 projectOrder=custom。
 *  alphabetic / time(旧「最早优先」)同样回退 recency。 */
export type FilterSortBy = 'recency' | 'created' | 'priority';
/** 按项目分组时的项目行顺序。activity = 跟任务排序走;custom = 拖拽持久序。 */
export type FilterProjectOrder = 'activity' | 'custom';
/**
 * 任务行右侧信息项（复选）。存储数组的顺序 = 用户勾选先后(nextTaskInfoAfterToggle
 * 按序追加),列表行据此渲染(2026-08-12 用户裁决);菜单里选项的排列另有固定顺序。
 */
export type TaskInfoField =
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

/**
 * Safely access localStorage. Some test / SSR environments may not have it
 * available — return null and silently degrade.
 */
function safeStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
    // Some envs throw on access (security errors). Treat as unavailable.
  }
  return null;
}

const SIDEBAR_CONTENT_FILTER_KEY_FRAGMENTS = [
  PROJECTS_KEY,
  CREATORS_KEY,
  VENDOR_KEY,
  LAST_ACTIVITY_KEY,
  'cc-agent.sidebar.filter.hideAutomations',
  'cc-agent.sidebar.filter.inbox.hideAutomations',
  'cc-agent.sidebar.filter.hideIm',
  'cc-agent.sidebar.filter.inbox.hideIm',
  'cc-agent.sidebar.filter.hideTaskCreated',
  'cc-agent.sidebar.filter.inbox.hideTaskCreated',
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

/**
 * Subscribe to same-window and cross-window sidebar content-filter changes
 * (projects, creators, vendor, lastActivity, hideAutomations, hideTaskCreated).
 */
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

/* ============================== load ============================== */

/**
 * 读 localStorage 中的 status；任何异常 / 非法值 → 'active'。
 */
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

/**
 * 读 localStorage 中的 projects；任何异常 / 非法值 → 'all'。
 *
 * 合法 schema：
 *   - JSON.parse 后 === 'all' 字符串
 *   - JSON.parse 后是非空字符串数组（每项均为非空 string）；空数组 → 'all'
 */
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

/** Creator keys contain both the computer and Bot identity, and are scoped to the signed-in owner. */
export function loadCreators(ownerId: string | null, mode: TaskListMode = 'tasks'): FilterCreators {
  const raw = readSidebarOwnerStorage(sidebarModeKey(CREATORS_KEY, mode), ownerId);
  if (!raw) return 'all';
  try {
    const value: unknown = JSON.parse(raw);
    if (value === 'none') return 'none';
    if (!Array.isArray(value)) return 'all';
    const keys = [...new Set(value.filter((key): key is string => typeof key === 'string' && key.length > 0))];
    return keys.length ? keys : 'all';
  } catch { return 'all'; }
}

export function persistCreators(value: FilterCreators, ownerId: string | null, mode: TaskListMode = 'tasks'): void {
  writeSidebarOwnerStorage(sidebarModeKey(CREATORS_KEY, mode), ownerId, JSON.stringify(value));
  notifySidebarFilterChange();
}

/** Canonicalize both per-device and older cloud-companion selections after discovery. */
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

/* ============================== persist ============================== */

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

/* ============================== reducers ============================== */

/**
 * 切换某个 workingDir 的勾选状态，含从 'all' 进入具体多选 + 0 选回退语义。
 *
 * 规则：
 *   - prev === 'all' → 第一次 toggle 后只有该 wd 被勾选 → 返回 [wd]
 *   - prev 是数组 + 已含该 wd → 取消勾选；剩余为空时回退到 'all'
 *   - prev 是数组 + 不含该 wd → 加入该 wd（保持原顺序，新加项追加到末尾）
 *
 * 返回值如果与 prev 引用相同（语义上无变化），调用方可短路不写 storage。
 * 实际上本函数总是返回新对象（除非语义无变化才返回 prev）。
 */
export function nextProjectsAfterToggle(
  prev: FilterProjects,
  workingDir: string,
  localPlatform = 'linux',
): FilterProjects {
  const projectKey = normalizeFilterEntry(workingDir);
  if (!projectKey) return prev;
  if (prev === 'all') {
    return [projectKey];
  }
  // Persisted filters may contain multiple Windows spellings of the same local path from
  // pre-comparison-key versions. Collapse them to one logical identity before toggling so a
  // single click removes the whole selected project rather than one stale spelling at a time.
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

/**
 * Idempotently includes a project in an existing Project filter.
 *
 * `'all'` already includes every project. Array filters append only when the
 * project is missing, unlike the user-facing toggle action.
 */
export function includeProjectInFilter(
  prev: FilterProjects,
  workingDir: string,
  localPlatform = 'linux',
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

/** Match a rendered project against the persisted Project filter identity. */
export function projectFilterIncludes(
  projects: ReadonlySet<string>,
  projectKey: string,
  localPlatform: string,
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

/**
 * Idempotently removes projects from an existing Project filter.
 *
 * This reducer handles main-process hidden-project snapshots. Repeated
 * broadcasts cannot toggle a project back in, and removing the final explicit
 * project falls back to the existing "zero selected means all" behavior.
 */
export function removeProjectsFromFilter(
  prev: FilterProjects,
  projectKeys: ReadonlySet<string>,
  localPlatform: string,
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

/* ============================== vendor load/persist ============================== */

const BUILTIN_HARNESS_KEY_SET: ReadonlySet<string> = new Set(BUILTIN_HARNESS_KEYS);

function cleanVendorKeys(values: unknown): FilterVendor {
  if (!Array.isArray(values)) return 'all';
  const keys = [
    ...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0)),
  ];
  return keys.length > 0 ? keys : 'all';
}

/** 旧版单值（含 main 曾提供的通用 'acp'）；多选或具体插件 Harness 存 JSON 数组。 */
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
  // 合入 #13285 后，已保存的通用「插件引擎」筛选应继续包含每一种插件 Harness。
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
  // 只选一个内置 Harness 时沿用旧格式：旧版本读到的仍是同一个选择，而不是回退成「全部」。
  const value =
    v === 'all' ? 'all' : v.length === 1 && BUILTIN_HARNESS_KEY_SET.has(v[0]) ? v[0] : JSON.stringify(v);
  try {
    storage.setItem(sidebarModeKey(VENDOR_KEY, mode), value);
    notifySidebarFilterChange();
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist vendor:', err);
  }
}

/** 勾选 / 取消一个 Harness；取消到一个不剩时回到「全部」。 */
export function nextVendorAfterToggle(previous: FilterVendor, key: string): FilterVendor {
  if (previous === 'all') return [key];
  const next = previous.includes(key) ? previous.filter((item) => item !== key) : [...previous, key];
  return next.length > 0 ? next : 'all';
}

export function isPluginHarnessKey(key: string): boolean {
  return key === PLUGIN_ENGINE_AGENT_KIND || key.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX);
}

/** 任务所属 Harness 的筛选键：插件 Harness 按 providerId 区分，其余按 agentKind。 */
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

/**
 * null = 不筛选。只知道 agentKind 的场合（登记过但没有任务的项目）没有 providerId，
 * 此时 'acp' 匹配任一已勾选的插件 Harness。
 */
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

/* ============================== groupBy load/persist ============================== */

const GROUP_BY_VALUES: ReadonlySet<string> = new Set<FilterGroupBy>(['project', 'flat']);

/**
 * 读 localStorage 中的 groupBy;任何异常 / 非法值 / 未设置 → 'project'。
 * 「按工作目录分组」是 Cindy 作为工作台的设计基线默认值。
 * 旧值 'date'(按日期分组,D 期删除)不在合法集合内,自动回退 'project'。
 */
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

/* ============================== groupDialogue load/persist ============================== */

/**
 * 「对话归为一组」开关(D 期):true = 无项目任务收进「对话」组;
 * false = 散排在主列表里与项目行混排。
 * **默认 true**(2026-08-12 用户裁决,推翻 D 期定稿的默认关):默认配置是
 * 设备 + 项目 + 对话三层都分组。老用户与新用户同一套分组默认(用户明确要求),
 * 差异只在显示模式(见 useSidebarCardMode)。
 */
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

/* ============================== groupAutomation load/persist ============================== */

/**
 * 「自动化归为一组」开关:true = 自动化运行出来的任务(含项目里的)收进「自动化」组;
 * false = 留在各自项目 / 散排。默认开,与「对话」同一默认、新老用户一致(2026-11-17 用户裁决)。
 */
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

/** 「IM 归为一组」开关：true = 来自 IM 的任务收进「IM」组；默认开启，与自动化/对话同约定。 */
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

/** 默认开启，与其它任务分组使用相同的显示偏好约定。 */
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

/** 「筛选」一级行计数：只数「只看哪些」的维度，不含「隐藏」开关（自动化 / IM / 由其他任务创建 / 伙伴的任务）。 */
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

/** 「隐藏」一级行生效项数：自动化任务 / IM 任务 / 由其他任务创建的任务 / 伙伴的任务（creators === 'none'）。 */
export function sidebarHideCount(filter: {
  creators: FilterCreators;
  hideAutomations: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
}): number {
  return (filter.hideAutomations ? 1 : 0)
    + (filter.hideIm ? 1 : 0)
    + (filter.hideTaskCreated ? 1 : 0)
    + (filter.creators === 'none' ? 1 : 0);
}

export function sidebarContentFilterCount(filter: {
  projects: FilterProjects;
  vendor: FilterVendor;
  lastActivity: FilterLastActivity;
  creators: FilterCreators;
  hideAutomations: boolean;
  hideIm?: boolean;
  pluginSources?: import('@cindy/maker-shared/mcp-apps').PluginSessionFilter;
  hideTaskCreated?: boolean;
}): number {
  return sidebarNarrowFilterCount(filter) + sidebarHideCount(filter);
}

/* ============================== groupDevice load/persist ============================== */

/**
 * 「按设备分组」开关(E 期):默认开(定稿)。有可选远程设备（含断线缓存）时可见/生效；
 * 没有可选远程设备时选项隐藏、效果自然为单段，不改写偏好。
 */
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

/* ==================== device group collapsed load/persist ==================== */

/** 最外层设备段按 'local' / deviceId 记忆折叠，属于本地显示偏好，默认展开。 */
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

/* ==================== dialogue group collapsed load/persist ==================== */

/**
 * 「对话」组行的折叠状态(与项目行折叠同级的分组折叠,默认展开)。
 * 项目折叠是 owner-scoped(useCollapsedProjects);对话组按分组 key 记忆:
 * 单一混排列表只有一个组(DIALOGUE_GROUP_ALL_KEY),按设备分组时每个设备段
 * 各有一个对话组('local' / deviceId),折叠互相独立(2026-08-12 实机反馈:
 * 共用一个 boolean 会点一个全展开)。条目是有限的短字符串、无 GC 需求,
 * 按显示类偏好走本地 localStorage 即可。
 * 兼容旧格式:曾是单个 boolean 字符串,'true' 迁移为 [DIALOGUE_GROUP_ALL_KEY]。
 */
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

/* ==================== pinned section collapsed load/persist ==================== */

/** 置顶段整段收起，与设备段、对话组同属本地显示偏好，默认展开。 */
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

/* ============================== lastActivity load/persist ============================== */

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

/* ============================== sortBy load/persist ============================== */

const SORT_BY_VALUES: ReadonlySet<string> = new Set<FilterSortBy>([
  'recency',
  'created',
  'priority',
]);
const PROJECT_ORDER_VALUES: ReadonlySet<string> = new Set<FilterProjectOrder>([
  'activity',
  'custom',
]);

/** Display preference only: never rewrites the durable mixed pinned order. */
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

/**
 * 读 sortBy。已删除的 'alphabetic' / 'time' / 'manual' 存量值不在合法集合内，
 * 自动回退 'recency'。旧 'manual' 的项目序由 loadProjectOrder / migrateLegacyManualSort 接手。
 */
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
  if (raw && SORT_BY_VALUES.has(raw)) return raw as FilterSortBy;
  return 'recency';
}

export function persistSortBy(sortBy: FilterSortBy): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(SORT_BY_KEY, sortBy);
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
  // 旧「手动排序」是 sortBy 的一档,拆开后对应自定义项目顺序。
  if (legacySort === 'manual') return 'custom';
  // 没存过:默认「手动」(2026-11-28 用户决定),只给全新安装;已经在用的安装沿用「跟随任务」,
  // 升级不改列表的样子(sidebar-redesign-plan.md §3.0)。新装的结论当场落盘——「全新安装的第一次
  // 运行」只成立这一次,不落盘的话下次启动就退回「跟随任务」。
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

/** 把存量 sortBy=manual 写成 recency + projectOrder=custom,只在存储里还是旧值时写一次。 */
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
  if (raw !== 'manual') return;
  // 不变量:没把 projectOrder=custom 落到盘上之前,不得清掉 sortBy=manual。
  // persistProjectOrder 失败会吞异常;若这时仍写 recency,下次启动既不会重试,
  // leftover 映射也丢了,已有手动序会被当成 activity。
  if (existingProjectOrder && PROJECT_ORDER_VALUES.has(existingProjectOrder)) {
    persistSortBy('recency');
    return;
  }
  if (!persistProjectOrder('custom')) return;
  persistSortBy('recency');
}

/* ============================== taskInfo load/persist ============================== */

// Version 4 defaults: only activity time is enabled. The project icon became opt-in because rows
// under the same project all repeated one icon and stopped helping users tell tasks apart.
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
  'time',
  'pr',
  'worktree',
  'tokens',
  'cost',
  ...ROW_IDENTITY_FIELDS,
]);
/** 默认仅显示最近活动时间；项目图标改为可选。任务标签不属于可选信息项，始终跟在标题后显示。 */
export const DEFAULT_TASK_INFO_FIELDS: readonly TaskInfoField[] = ['time'];

function matchesFieldSet(fields: readonly TaskInfoField[], expected: ReadonlySet<string>): boolean {
  return fields.length === expected.size && fields.every((field) => expected.has(field));
}

/**
 * 兼容旧 string[] 与带版本号的字段列表，保留字段及顺序（全不选合法）。
 * 旧版本存下的 'tags' 已不是信息项，按未知值静默丢弃。
 * 未改动过的旧默认组合迁至当前默认：v2（time + harness + project + teammate）与
 * v3（time + project，与顺序无关）；用户显式定制过的选择保持原样。
 * legacy / v1 时代项目图标不是可选项，存量值里没有 'project' 不代表用户选择过它，按当前默认不再补入。
 */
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
    if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4) {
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
    return cleaned;
  } catch (err) {
    log.warn('[useSidebarFilter] failed to parse taskInfo JSON:', err);
    return [...DEFAULT_TASK_INFO_FIELDS];
  }
}

export function persistTaskInfoFields(fields: readonly TaskInfoField[], mode: TaskListMode = 'tasks'): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(sidebarModeKey(TASK_INFO_KEY, mode), JSON.stringify({ version: 4, fields }));
  } catch (err) {
    log.warn('[useSidebarFilter] failed to persist taskInfo:', err);
  }
}

/** 切换某个信息项的勾选状态。空数组合法（全不选）。语义无变化时返回 prev。 */
export function nextTaskInfoAfterToggle(
  prev: readonly TaskInfoField[],
  field: TaskInfoField,
): TaskInfoField[] {
  const idx = prev.indexOf(field);
  if (idx >= 0) return prev.slice(0, idx).concat(prev.slice(idx + 1));
  return prev.concat(field);
}

/* ============================== manual project order load/persist ============================== */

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

export function normalizeManualProjectOrder(
  prev: readonly string[],
  activeWorkingDirs: readonly string[],
  localPlatform: string = '',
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
  localPlatform: string = '',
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

/* ============================== manual pinned sidebar order load/persist ============================== */

/**
 * 数据落在 main 进程 owner namespace，通过 IPC 同步读 / 异步写。
 *
 * 一次性 migration:老版本数据在 renderer 的 localStorage 里；Main 明确报告 scoped
 * 状态尚未初始化时才搬过去。确认落盘后由 Main 的单调 consumed 标记停止读取旧值；
 * unscoped key 继续保留，避免破坏仍在使用它的旧版本实例。
 */
export interface LoadedManualPinnedOrder {
  order: string[];
  needsLegacyMigration: boolean;
}

export function loadManualPinnedOrder(snapshot: SidebarSettingsSnapshot): LoadedManualPinnedOrder {
  if (snapshot.pinnedOrderIsAuthoritative) {
    // Main authority includes an explicit empty snapshot. Its durable consumed
    // bit makes the captured copy unreadable without deleting the compatibility key.
    clearClaimedLegacySidebarStorage(MANUAL_PINNED_ORDER_KEY, snapshot.dataOwnerId);
    return {
      order: Array.from(snapshot.pinnedOrder),
      needsLegacyMigration: false,
    };
  }
  // Claim the unscoped key before attempting migration so another account
  // cannot consume this owner's legacy order while Main is temporarily blocked.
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

/**
 * 归一化置顶手动顺序：剔除已不在 activeEntryIds 集合中的条目（去重），
 * 然后把 activeEntryIds 里没在 prev 出现过的"新置顶"按入参顺序追加在末尾。
 *
 * 注意：本函数只在用户**拖拽**时被调用（手动重排是排序意图唯一明确的来源）。
 * "新置顶要排到首位"由消费 manualPinnedOrder 的 visiblePinned 在排序时处理
 * （未知 rank 视为 -1），不在这里改语义——否则当前 vendor/projects 过滤掉的
 * pinned session 会被错误抬到首位。
 */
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

/**
 * 把"可见子集的新顺序"**原位** merge 回完整顺序(通用:置顶会话 / 项目两条拖拽线共用)。
 * ---------------------------------------------------------------------------
 * 侧边栏被过滤(按机器 / vendor / 项目)时,拖拽只重排**可见**的条目;不可见的条目(其它机器 /
 * 其它 vendor)必须**保持原位**,不能被丢弃、也不该被挪到末尾。做法:遍历当前完整顺序,遇到可见项
 * 的槽位就按 `visibleNewOrder` 依次填入,非可见项原样保留;`visibleNewOrder` 里不在完整顺序中的
 * 新条目(刚 pin 的会话 / 新建的项目,还没进 order)追加到末尾。
 *
 * - `currentFullOrder`:当前**全量**活跃条目的规范顺序(置顶 = normalizeManualPinnedOrder(order, 全量);
 *   项目 = normalizeManualProjectOrder(order, 全量))。
 * - `visibleNewOrder`:本次拖拽落定的可见段新顺序。
 * 未过滤时 visibleNewOrder == 全量 → 结果 == visibleNewOrder(恒等,对现状零影响)。
 */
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
      // 可见项槽位:按新顺序依次填;queue 异常耗尽时保留原 id 不丢。
      result.push(queue.length > 0 ? (queue.shift() as string) : id);
    } else {
      result.push(id); // 不可见置顶项(其它机器 / vendor)原位保留
    }
  }
  // visibleNewOrder 里不在 currentFullOrder 的新置顶 id(刚 pin)→ 追加末尾。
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

/**
 * 合并可见项目列表的拖拽重排到全量手动序。
 * - 未折叠溢出时沿用 mergeVisibleReorder（保持跨机器/筛选隐藏项原槽位）。
 * - 折叠溢出时，在当前设备段和筛选范围的完整项目序（含折叠项）内相邻插入，
 *   再填回该范围原有的槽位；其它设备和被过滤项目不移动。
 */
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

/** Build the same pinned drag request for the expanded sidebar and collapsed rail. */
export function buildManualPinnedReorder(
  rankedOrder: readonly string[],
  activeEntryIds: readonly string[],
  visibleNewOrder: readonly string[],
  comparisonKey: (entryId: string) => string = (entryId) => entryId,
): { baseOrder: string[]; order: string[] } {
  const displayOrder = normalizeManualPinnedOrder(rankedOrder, activeEntryIds, comparisonKey);
  const rankedIdentities = new Set(rankedOrder.map(comparisonKey));
  return {
    // Display-only pins are new entries, not concurrently removed ranks (#6345).
    // Keep ranks outside this status catalogue out of the base so Main retains them.
    baseOrder: displayOrder.filter((entryId) => rankedIdentities.has(comparisonKey(entryId))),
    order: mergeVisibleReorder(displayOrder, visibleNewOrder, comparisonKey),
  };
}

/**
 * 第一次切到手动项目顺序:用切换前的可见视觉序填回全量 baseline 的可见槽位。
 * 隐藏项(其它机器 / 筛选)原位保留,不能把可见子集当成完整序再把其余甩到末尾。
 */
export function snapshotManualProjectOrder(
  visualVisibleKeys: readonly string[],
  baselineKeys: readonly string[],
  localPlatform: string = '',
): string[] {
  const fullOrder = normalizeManualProjectOrder([], baselineKeys, localPlatform);
  return mergeVisibleReorder(
    fullOrder,
    visualVisibleKeys,
    (projectKey) => projectKeyComparisonKey(projectKey, localPlatform) ?? projectKey,
  );
}

/**
 * GC：剔除 prev 中已不在 activeWorkingDirs 集合内的条目。
 *   - prev === 'all' → 直接返回 prev（无变化）
 *   - 全部条目仍在 active 集合内 → 直接返回 prev（无变化）
 *   - 剔除后空 → 回退到 'all'
 */
export function gcProjectsAgainstActive(
  prev: FilterProjects,
  activeWorkingDirs: readonly string[],
  localPlatform = 'linux',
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

function normalizeFilterProjectList(values: readonly unknown[], localPlatform?: string): string[] {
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

function normalizeProjectKeyList(values: readonly unknown[], localPlatform: string = ''): string[] {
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
  localPlatform: string,
): number {
  const identity = projectFilterEntryIdentity(projectKey, localPlatform);
  if (identity == null) return -1;
  return projectKeys.findIndex(
    (candidate) => projectFilterEntryIdentity(candidate, localPlatform) === identity,
  );
}

/** Logical identity used by every single-project filter operation. */
function projectFilterEntryIdentity(projectKey: string, localPlatform: string): string | null {
  if (projectKey === DIALOGUE_FILTER_KEY) return DIALOGUE_FILTER_KEY;
  return projectKeyComparisonKey(projectKey, localPlatform);
}

function arraysEqual(a: readonly string[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}
