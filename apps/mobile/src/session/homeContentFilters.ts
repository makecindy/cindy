import { matchesPluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { groupAutomationListItems, isAutomationHiddenSidebarSession, isImSidebarSession } from '@cindy/maker-shared/session-list';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import {
  activeContentFilterCount,
  DAY_MS,
  HOME_DIALOGUE_FILTER_KEY,
  isTaskCreatedSession,
  LAST_ACTIVITY_DAYS,
  matchesVendorFilter,
  projectFilterIncludes,
  type HomeContentFilters,
} from './homeDisplaySettings';
import { activityMsFromIso } from './homeListPriority';
import type { MobileHomePresentation } from './mobileHome';
import {
  createSessionListTranslator,
  localizeRemoteSessionListItem,
  type RemoteSessionListItem,
} from './sessionList';

type HomeTaskFilterRow = Pick<RemoteSessionListItem, 'session' | 'lastActivityAt'> & {
  scheduleInfo?: Pick<NonNullable<RemoteSessionListItem['scheduleInfo']>, 'hasActiveFollowUp' | 'latestRunAt'> | null;
};

/** One row predicate for regular Home rows, shared rows, and the Live Activity. */
export function createHomeTaskContentPredicate(filters: HomeContentFilters, nowMs: number) {
  const cutoff = filters.lastActivity === 'all'
    ? null
    : nowMs - LAST_ACTIVITY_DAYS[filters.lastActivity] * DAY_MS;
  return ({ session, scheduleInfo, lastActivityAt }: HomeTaskFilterRow, teammateKey: () => string | undefined) => {
    if (filters.hideAutomations && isAutomationHiddenSidebarSession(session, scheduleInfo)) return false;
    if (filters.hideIm && isImSidebarSession(session)) return false;
    if (filters.hideTaskCreated && isTaskCreatedSession(session)) return false;
    if (filters.teammates === 'none') {
      if (teammateKey()) return false;
    } else if (filters.teammates && filters.teammates !== 'all'
      && !filters.teammates.includes(teammateKey() ?? '')) return false;
    if (!matchesPluginSessionSource(session, filters.plugins)) return false;
    if (!matchesVendorFilter(session, filters.vendor)) return false;
    return cutoff === null || activityMsFromIso(lastActivityAt) >= cutoff;
  };
}

// 首页「筛选」(项目 / 伙伴 / Harness / 最近活跃)作用到展示模型。与 homeDisplaySettings 分开:
// 自动化组部分命中时要重新折叠并本地化,依赖 i18n;设置本身的纯逻辑不应带上这条依赖。

/**
 * 单条任务行的筛选器:返回筛后的行,整行不保留时返回 null。
 * 自动化组按组内每次运行单独筛选(组代表可能是较旧的运行,不能只看代表),
 * 部分命中时用剩下的运行重新折叠成组,组内只留匹配项、计数随之变化。
 */
export function createHomeContentFilter(
  filters: HomeContentFilters,
  nowMs: number,
): ((item: RemoteSessionListItem) => RemoteSessionListItem | null) | null {
  if (
    !filters.hideAutomations
    && !filters.hideIm
    && !filters.hideTaskCreated
    && (filters.vendor === 'all' || filters.vendor.length === 0)
    && filters.lastActivity === 'all'
    && (!filters.teammates || filters.teammates === 'all')
    && (!filters.plugins || filters.plugins === 'all')
  ) return null;
  const matches = createHomeTaskContentPredicate(filters, nowMs);
  const keep = (item: RemoteSessionListItem) => matches(item, () => filters.teammateKey?.(item));
  let translate: ReturnType<typeof createSessionListTranslator> | null = null;
  return (item) => {
    const group = item.automationGroup;
    if (!group) return keep(item) ? item : null;
    const runs = group.items.filter(keep);
    if (runs.length === group.items.length) return item;
    if (runs.length === 0) return null;
    // 只剩一次运行时退化为普通行(组内成员已本地化)。
    if (runs.length === 1) return runs[0];
    // 与 buildMobileHomePresentation 同一流水线:先折叠再本地化。组内运行同一组键,理应折回一组;
    // 万一不是,保留原组行而不是丢掉其余运行。
    const regroupedRows = groupAutomationListItems(runs, nowMs, true, undefined, mobilePresentationLocalizer);
    const regrouped = regroupedRows.length === 1 ? regroupedRows[0] : undefined;
    if (!regrouped?.automationGroup) return item;
    translate ??= createSessionListTranslator();
    return {
      ...localizeRemoteSessionListItem(regrouped, nowMs, translate),
      automationGroup: { ...regrouped.automationGroup, key: group.key, baseKey: group.baseKey },
    };
  };
}

function filterItems(
  items: readonly RemoteSessionListItem[],
  filter: (item: RemoteSessionListItem) => RemoteSessionListItem | null,
): RemoteSessionListItem[] {
  const next: RemoteSessionListItem[] = [];
  for (const item of items) {
    const kept = filter(item);
    if (kept) next.push(kept);
  }
  return next;
}

/**
 * 按筛选收窄首页展示模型。与桌面侧栏一致(设计文档 §3.3,2026-08-12 用户重申):
 * **筛选一律不作用于置顶区**——置顶是「我要一直看见它」,被筛掉会让人以为置顶丢了。
 * 项目筛选作用于项目组与对话;伙伴 / Harness / 最近活跃作用于项目组与对话里的任务。
 * 筛完为空的项目组整组隐藏。共享任务分组见 filterSharedHomeRows。
 */
export function applyHomeContentFilters(
  home: MobileHomePresentation,
  filters: HomeContentFilters,
  nowMs: number,
): MobileHomePresentation {
  if (activeContentFilterCount(filters) === 0) return home;
  const filter = createHomeContentFilter(filters, nowMs);
  const narrow = (items: readonly RemoteSessionListItem[]) => (filter ? filterItems(items, filter) : [...items]);
  const projects = home.projects.flatMap((project) => {
    if (!projectFilterIncludes(filters.projects, project.key)) return [];
    const sessions = narrow(project.sessions);
    if (sessions.length === 0) return [];
    const unchanged = sessions.length === project.sessions.length
      && sessions.every((item, index) => item === project.sessions[index]);
    // 与初始项目分组同口径:自动化组行按组内运行数计入。
    const sessionCount = sessions.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0);
    return [unchanged ? project : { ...project, sessionCount, sessions }];
  });
  return {
    ...home,
    chats: projectFilterIncludes(filters.projects, HOME_DIALOGUE_FILTER_KEY) ? narrow(home.chats) : [],
    pinned: home.pinned,
    projects,
  };
}

/**
 * 共享任务分组与置顶同口径:受 Harness / 最近活跃筛选,不受项目筛选。
 * 只有账号发现、本机还没有会话数据的行没有可判断的字段,原样保留。
 */
export function filterSharedHomeRows<Row extends { item?: RemoteSessionListItem }>(
  rows: readonly Row[],
  filters: HomeContentFilters,
  nowMs: number,
): readonly Row[] {
  const filter = createHomeContentFilter(filters, nowMs);
  if (!filter) return rows;
  return rows.flatMap((row) => {
    if (!row.item) return Array.isArray(filters.teammates) ? [] : [row];
    const item = filter(row.item);
    if (!item) return [];
    return [item === row.item ? row : { ...row, item }];
  });
}
