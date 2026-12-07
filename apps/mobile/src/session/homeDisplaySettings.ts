import type { PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import type { RemoteSessionListItem } from './sessionList';
import { formatRemoteMoney, resolveSessionTotalMoney } from './remoteMoney';

/**
 * 首页「显示」菜单里与桌面侧栏对齐的设置(筛选 / 隐藏 / 显示 / 任务信息)。
 * 语义逐项照搬桌面 SidebarFilterPopover:
 *   - 筛选包含项目 / 伙伴 / Harness(多选 + 插件 Harness) / 最近活跃,不动任务状态与隐藏;
 *   - 隐藏包含自动化任务 / 由其他任务创建的任务 / 伙伴的任务;
 *   - 显示 = 文字(单行)/ 列表(带预览行);
 *   - 任务信息分任务标识与右侧信息,右侧信息行内渲染顺序 = 勾选先后。
 */
export const BUILTIN_HOME_HARNESS_KEYS = ['cc', 'codex', 'pi'] as const;
export type BuiltinHomeHarnessKey = (typeof BUILTIN_HOME_HARNESS_KEYS)[number];
export const PLUGIN_HARNESS_AGENT_KIND = 'acp' as const;
export const PLUGIN_HARNESS_PROVIDER_PREFIX = 'acp-plugin:' as const;
/** 'all' = 不筛选;数组 = 勾选的 Harness 键(内置 cc/codex/pi、通用 acp 或插件 providerId)。 */
export type HomeVendorFilter = 'all' | readonly string[];
export type HomeLastActivityFilter = '1d' | '3d' | '7d' | '30d' | 'all';
/** 'all' = 不筛选;数组 = 只看这些项目(含对话占位键)。 */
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
/**
 * 与桌面任务信息同序,但不含 worktree:产品规则(sidebar-redesign-plan §3.4)限定 worktree
 * 标识仅本机 Desktop 显示——它依赖本地登记与存活探测,SSH / device-link / Mobile 不显示。
 * 旧版本存下的 'worktree' 由 normalizeTaskInfoFields 丢弃。
 */
export type HomeTaskInfoField = (typeof HOME_IDENTITY_FIELDS)[number] | (typeof HOME_META_INFO_FIELDS)[number];

export interface HomeModeDisplayPreferences extends HomeFilterSelection {
  viewMode: HomeListViewMode;
  taskInfoFields: readonly HomeTaskInfoField[];
}

/** 项目筛选里「对话」的占位键;与真实项目 key 不会撞(项目 key 带设备 / 路径前缀)。 */
export const HOME_DIALOGUE_FILTER_KEY = 'dialogue';

export const HOME_LAST_ACTIVITY_FILTERS: readonly HomeLastActivityFilter[] = ['1d', '3d', '7d', '30d', 'all'];
/** 本表顺序 = 菜单里复选项的排列顺序(固定),与桌面一致。 */
export const HOME_TASK_INFO_FIELDS: readonly HomeTaskInfoField[] = [...HOME_IDENTITY_FIELDS, ...HOME_META_INFO_FIELDS];
/** v3 精简默认:仅勾选左锚点项目图标与最近活动时间,其余标识按需开启(与桌面 #15103 拉齐)。 */
export const DEFAULT_HOME_TASK_INFO_FIELDS: readonly HomeTaskInfoField[] = ['time', 'project'];
/** v2 旧默认集合:用于平滑迁移未手动定制过的老用户,显式改过的选择保持原样。 */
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
  projects: HomeProjectFilter;
  teammates?: HomeTeammateFilter;
  plugins?: PluginSessionFilter;
  teammateKey?: (item: RemoteSessionListItem) => string | undefined;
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

/** 任务所属 Harness 的筛选键:插件页面无 Harness(返回空串),插件引擎按 providerId 区分,其余按 agentKind。 */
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

/** 兼容旧版单值字符串('cc'|'codex'|'pi'|'acp')与新版多选数组。 */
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

/** 单选内置 Harness 时沿用旧单值格式以兼容旧版;其余存数组,'all' 删除字段。 */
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

/** 缺省(从未设置)给默认;显式存过空数组 = 用户全不选,保留。 */
export function normalizeTaskInfoFields(value: unknown): HomeTaskInfoField[] {
  if (!Array.isArray(value)) return [...DEFAULT_HOME_TASK_INFO_FIELDS];
  return uniqueStrings(value).filter((field): field is HomeTaskInfoField =>
    HOME_TASK_INFO_FIELDS.includes(field as HomeTaskInfoField));
}

/** 勾选追加到末尾、取消原位删除:数组顺序即行内渲染顺序。 */
export function toggleTaskInfoField(
  prev: readonly HomeTaskInfoField[],
  field: HomeTaskInfoField,
): HomeTaskInfoField[] {
  return prev.includes(field) ? prev.filter((item) => item !== field) : [...prev, field];
}

/** 与桌面 nextProjectsAfterToggle 同语义:从「全部」点一项 = 只看这一项;取消最后一项回到「全部」。 */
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

/** 「筛选」一级行计数:只数「只看哪些」的维度,不含隐藏项(自动化 / 由其他任务创建 / 伙伴任务)。 */
export function activeNarrowFilterCount(filters: HomeContentFilters): number {
  return (filters.projects !== 'all' ? 1 : 0)
    + (Array.isArray(filters.teammates) && filters.teammates.length > 0 ? 1 : 0)
    + (filters.plugins && filters.plugins !== 'all' ? 1 : 0)
    + (filters.vendor !== 'all' && filters.vendor.length > 0 ? 1 : 0)
    + (filters.lastActivity !== 'all' ? 1 : 0);
}

/** 「隐藏」一级行生效项数:自动化任务 / IM 任务 / 由其他任务创建的任务 / 伙伴的任务(teammates === 'none')。 */
export function activeHideCount(
  filters: Pick<HomeContentFilters, 'hideAutomations' | 'hideIm' | 'hideTaskCreated' | 'teammates'>,
): number {
  return (filters.hideAutomations ? 1 : 0)
    + (filters.hideIm ? 1 : 0)
    + (filters.hideTaskCreated ? 1 : 0)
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

/**
 * 按勾选顺序拼出任务行右侧的信息片段;无数据的项(Token 为 0、无费用)
 * 不占位。'pr' 只是占位,PR 号与状态由行内单独查询后替换,查不到时调用方跳过。
 */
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
