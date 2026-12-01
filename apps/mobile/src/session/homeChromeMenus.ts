import { parsePluginSessionSource, type PluginSessionFilter, type PluginSessionSource } from "@cindy/maker-shared/mcp-apps";
import { ListChecks } from "lucide-react-native";
import type {
  ChromeActionMenuItem,
  NativePullDownAction,
} from "@/platform/chrome";
import type {
  HomeListSortBy,
  HomeStatusFilter,
} from "@/session/homeListPriority";
import type { HomeProjectOrder } from "@/session/homeProjectOrder";
import { canBrowseMobileHomeDevice, type MobileHomeDeviceFilterItem } from "@/session/mobileHome";
import {
  activeContentFilterCount,
  DEFAULT_HOME_FILTERS,
  HOME_DIALOGUE_FILTER_KEY,
  HOME_LAST_ACTIVITY_FILTERS,
  HOME_TASK_INFO_FIELDS,
  HOME_VENDOR_FILTERS,
  toggleProjectFilter,
  toggleTaskInfoField,
  type HomeLastActivityFilter,
  type HomeListViewMode,
  type HomeProjectFilter,
  type HomeTeammateFilter,
  type HomeTaskInfoField,
  type HomeVendorFilter,
} from "@/session/homeDisplaySettings";
import { serializeRemoteResourceTargets, type RemoteHomeCollection } from "@/device-link/remoteResources";

export type { HomeListSortBy, HomeProjectOrder, HomeStatusFilter };

function markedLabel(label: string, on: boolean): string {
  return on ? `✓ ${label}` : label;
}

export function buildHomeScopeMenuItems(
  filters: readonly MobileHomeDeviceFilterItem[],
  allConversationsLabel: string,
): ChromeActionMenuItem[] {
  const allFilter = filters.find((item) => item.deviceId === null) ?? null;
  const deviceFilters = filters.filter(
    (item) => item.deviceId !== null && canBrowseMobileHomeDevice(item),
  );
  const items: ChromeActionMenuItem[] = [];
  if (allFilter) {
    items.push({
      key: allFilter.id,
      label: markedLabel(allConversationsLabel, allFilter.selected),
    });
  }
  for (const item of deviceFilters) {
    items.push({
      key: item.id,
      label: markedLabel(item.label, item.selected),
    });
  }
  return items;
}

function checkable(
  id: string,
  title: string,
  on: boolean,
  keepPresented = false,
): NativePullDownAction {
  return {
    id,
    title,
    state: on ? "on" : "off",
    ...(keepPresented ? { keepPresented: true } : {}),
  };
}

export const HOME_SCOPE_COLLECTION_PREFIX = "scope.collection:";

/**
 * Collections the home scope menus offer. Teammates are the section at the top of the home, as on
 * desktop, so their collection is never a scope to switch to.
 */
export function homeScopeCollections<T extends { id: string }>(collections: readonly T[], teammateCollectionId: string): T[] {
  return collections.filter((collection) => collection.id !== teammateCollectionId);
}

export function openHomeRemoteCollection(
  collection: RemoteHomeCollection,
  push: (href: { pathname: string; params: Record<string, string> }) => void,
) {
  push({
    pathname: "/resources/[collectionId]",
    params: {
      collectionId: collection.id,
      title: collection.title,
      targets: serializeRemoteResourceTargets(collection.targets),
    },
  });
}

export function parseHomeScopePullDownAction(
  id: string,
): { kind: "select"; filterId: string } | { kind: "collection"; collectionId: string } {
  if (id.startsWith(HOME_SCOPE_COLLECTION_PREFIX)) {
    return { kind: "collection", collectionId: id.slice(HOME_SCOPE_COLLECTION_PREFIX.length) };
  }
  return { kind: "select", filterId: id };
}

export function buildHomeScopePullDownActions(
  filters: readonly MobileHomeDeviceFilterItem[],
  allConversationsLabel: string,
  collections: readonly { id: string; title: string }[] = [],
): NativePullDownAction[] {
  const allFilter = filters.find((item) => item.deviceId === null) ?? null;
  const deviceFilters = filters.filter(
    (item) => item.deviceId !== null && canBrowseMobileHomeDevice(item),
  );
  const items: NativePullDownAction[] = [];
  if (allFilter) {
    items.push(
      checkable(allFilter.id, allConversationsLabel, allFilter.selected),
    );
  }
  for (const collection of collections) {
    items.push({
      id: `${HOME_SCOPE_COLLECTION_PREFIX}${collection.id}`,
      title: collection.title,
    });
  }
  for (const item of deviceFilters) {
    if (!item.deviceId) continue;
    items.push(checkable(item.id, item.label, item.selected));
  }
  return items;
}

/* ============================== 显示菜单 ============================== */

/**
 * 显示菜单与桌面侧栏 SidebarFilterPopover 同结构:一级是「设置项 + 当前值」行,具体选项
 * 在子菜单里;三段依次是 分组 / 任务排序 / 项目排序,任务状态 / 筛选,显示 / 任务信息 / 伙伴。
 * 当前值放在一级行的 subtitle:Cindy 自绘菜单(安卓 / 旧 iOS 包)显示在标题下方;系统
 * UIMenu 的子菜单不显示 subtitle,选中项在子菜单内打勾。
 */
export interface HomeDisplayMenuState {
  groupByProject: boolean;
  groupDevice?: boolean;
  hasDeviceGroups?: boolean;
  groupDialogue: boolean;
  groupAutomation?: boolean;
  sortBy: HomeListSortBy;
  projectOrder: HomeProjectOrder;
  statusFilter: HomeStatusFilter;
  projectFilter: HomeProjectFilter;
  teammateFilter?: HomeTeammateFilter;
  pluginFilter?: PluginSessionFilter;
  vendorFilter: HomeVendorFilter;
  lastActivityFilter: HomeLastActivityFilter;
  hideAutomations?: boolean;
  taskListMode?: 'tasks' | 'inbox';
  viewMode: HomeListViewMode;
  taskInfoFields: readonly HomeTaskInfoField[];
  showCollapsedTeammateAvatars?: boolean;
}

export type HomeDisplayPatch = Partial<Omit<HomeDisplayMenuState, "taskInfoFields">> & {
  taskInfoFields?: HomeTaskInfoField[];
};

export interface HomeDisplayMenuProject {
  key: string;
  title: string;
  /** 多台电脑时用于区分同名项目(设备名)。 */
  subtitle?: string;
  count: number;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

const MENU = "devices.list.menu";
const SORT_OPTIONS: readonly HomeListSortBy[] = ["priority", "recency", "created"];
const PROJECT_ORDER_OPTIONS: readonly HomeProjectOrder[] = ["activity", "custom"];
const STATUS_OPTIONS: readonly HomeStatusFilter[] = ["active", "archived", "all"];
const VIEW_OPTIONS: readonly HomeListViewMode[] = ["text", "list"];
const PROJECT_FILTER_PREFIX = "filter.project:";

function section(id: string, subactions: NativePullDownAction[]): NativePullDownAction {
  return { displayInline: true, id, subactions, title: "" };
}

function submenu(
  id: string,
  title: string,
  value: string,
  image: string,
  subactions: NativePullDownAction[],
): NativePullDownAction {
  return { id, image, subactions, subtitle: value, title };
}

/**
 * 项目行只给明确选中的打勾,「全部」时只勾「所有项目」。系统菜单点保持展开的复选项会就地翻转
 * 勾选;若「全部」时每行都打勾,点一项(语义是只看它)反而会显示成取消它。
 */
function projectExplicitlySelected(filter: HomeProjectFilter, key: string): boolean {
  return filter !== "all" && filter.includes(key);
}

function sortLabelKey(sortBy: HomeListSortBy): string {
  return `${MENU}.sortBy.${sortBy}`;
}

export function homeTaskInfoSummary(
  fields: readonly HomeTaskInfoField[],
  t: Translate,
): string {
  return fields.length > 0
    ? fields.map((field) => t(`${MENU}.taskInfo.${field}`)).join(t(`${MENU}.summarySeparator`))
    : t(`${MENU}.summaryNone`);
}

export function buildHomeDisplayPullDownActions(input: {
  state: HomeDisplayMenuState;
  /** 项目筛选的候选:完整项目集,不受最近活跃等筛选收窄。 */
  projects: readonly HomeDisplayMenuProject[];
  teammates?: readonly { key: string; title: string; subtitle?: string }[];
  plugins?: readonly PluginSessionSource[];
  dialogueCount: number;
  t: Translate;
}): NativePullDownAction[] {
  const { state, t } = input;
  const inboxMode = state.taskListMode === 'inbox';
  const groupSummary = [
    state.hasDeviceGroups && state.groupDevice ? t(`${MENU}.groupDevice`) : null,
    state.groupByProject ? t(`${MENU}.groupProject`) : null,
    state.groupDialogue ? t(`${MENU}.groupDialogue`) : null,
    state.groupAutomation ? t(`${MENU}.groupAutomation`) : null,
  ].filter(Boolean).join(t(`${MENU}.summarySeparator`)) || t(`${MENU}.summaryNone`);
  const filterCount = activeContentFilterCount({
    hideAutomations: state.hideAutomations,
    projects: state.projectFilter,
    teammates: state.teammateFilter,
    plugins: state.pluginFilter,
    vendor: state.vendorFilter,
    lastActivity: state.lastActivityFilter,
  });
  const projectValue = state.projectFilter === "all"
    ? t(`${MENU}.filterAll`)
    : t(`${MENU}.filterSelectedProjects`, { count: state.projectFilter.length });

  const pluginFilter = state.pluginFilter ?? "all";
  const selectedPlugins = Array.isArray(pluginFilter) ? pluginFilter : [];
  const plugins = [...new Map([...selectedPlugins, ...(input.plugins ?? [])].map(source => [source.instanceId, source])).values()];
  const organize: NativePullDownAction[] = [
    submenu("group", t(`${MENU}.groupHeading`), groupSummary, "list.bullet.indent", [
      // 「按项目分组」会增删下方「项目排序」整个子菜单,菜单结构变了 iOS 只能整份替换、
      // 打开中的菜单会退回根层,所以它选完收起;只改勾选 / 副标题 / 禁用的项才保持展开。
      checkable("group.project", t(`${MENU}.groupProject`), state.groupByProject),
      ...(state.hasDeviceGroups ? [checkable("group.device", t(`${MENU}.groupDevice`), !!state.groupDevice, true)] : []),
      checkable("group.dialogue", t(`${MENU}.groupDialogue`), state.groupDialogue, true),
      checkable("group.automation", t(`${MENU}.groupAutomation`), state.groupAutomation === true, true),
    ]),
    submenu("sort", t(`${MENU}.sortHeading`), t(sortLabelKey(state.sortBy)), "arrow.up.arrow.down",
      SORT_OPTIONS.map((sortBy) => ({
        ...checkable(`sort.${sortBy}`, t(sortLabelKey(sortBy)), state.sortBy === sortBy),
        ...(sortBy === "priority" ? { subtitle: t(`${MENU}.sortByPriorityTip`) } : {}),
      }))),
  ];
  if (state.groupByProject) {
    organize.push(submenu(
      "projectOrder",
      t(`${MENU}.projectOrderHeading`),
      t(`${MENU}.projectOrder.${state.projectOrder}`),
      "list.number",
      PROJECT_ORDER_OPTIONS.map((order) => ({
        ...checkable(`projectOrder.${order}`, t(`${MENU}.projectOrder.${order}`), state.projectOrder === order),
        ...(order === "custom" ? { subtitle: t(`${MENU}.projectOrderManualTip`) } : {}),
      })),
    ));
  }

  const projectRows: NativePullDownAction[] = [
    {
      ...checkable(`${PROJECT_FILTER_PREFIX}${HOME_DIALOGUE_FILTER_KEY}`, t(`${MENU}.dialogueFolder`),
        projectExplicitlySelected(state.projectFilter, HOME_DIALOGUE_FILTER_KEY), true),
      subtitle: String(input.dialogueCount),
    },
    ...input.projects.map((project) => ({
      ...checkable(`${PROJECT_FILTER_PREFIX}${project.key}`, project.title,
        projectExplicitlySelected(state.projectFilter, project.key), true),
      subtitle: [project.subtitle, String(project.count)].filter(Boolean).join(" · "),
    })),
  ];
  const filter = submenu(
    "filter",
    t(`${MENU}.filterHeading`),
    filterCount > 0 ? t(`${MENU}.filterSummaryActive`, { count: filterCount }) : t(`${MENU}.summaryNone`),
    "line.3.horizontal.decrease.circle",
    [
      submenu("filter.projects", t(`${MENU}.filterProjectsHeading`), projectValue, "folder", [
        section("filter.projects.allGroup", [
          // 「所有项目」是重置动作:选完收起菜单。
          checkable("filter.projects.all", t(`${MENU}.filterAllProjects`), state.projectFilter === "all"),
        ]),
        section("filter.projects.list", projectRows),
      ]),
      submenu("filter.teammates", t(`${MENU}.filterTeammatesHeading`),
        !state.teammateFilter || state.teammateFilter === "all" ? t(`${MENU}.filterAnySource`)
          : state.teammateFilter === "none" ? t(`${MENU}.filterHideAllTeammates`)
          : t(`${MENU}.filterSelectedTeammates`, { count: state.teammateFilter.length }), "person.2", [
        checkable("filter.teammates.all", t(`${MENU}.filterAnySource`), !state.teammateFilter || state.teammateFilter === "all"),
        checkable("filter.teammates.none", t(`${MENU}.filterHideAllTeammates`), state.teammateFilter === "none"),
        ...(input.teammates ?? []).map(teammate => ({
          ...checkable(`filter.teammate:${teammate.key}`, teammate.title,
            Array.isArray(state.teammateFilter) && state.teammateFilter.includes(teammate.key), true),
          ...(teammate.subtitle ? { subtitle: teammate.subtitle } : {}),
        })),
      ]),
      ...((plugins.length || pluginFilter !== "all") ? [submenu("filter.plugins", t("mcpApps.sessionSource"),
        Array.isArray(pluginFilter) ? selectedPlugins.map(source => source.name).join(" · ") : t(`mcpApps.sessionSource_${pluginFilter}`),
        "puzzlepiece.extension", [
          ...(["all", "ordinary", "plugins"] as const).map(kind =>
            checkable(`filter.plugins.${kind}`, t(`mcpApps.sessionSource_${kind}`), pluginFilter === kind)),
          ...plugins.map(source => checkable(`filter.plugin:${JSON.stringify(source)}`, source.name,
            selectedPlugins.some(item => item.instanceId === source.instanceId), true)),
        ])] : []),
      submenu("filter.vendor", t(`${MENU}.filterVendorHeading`), t(`${MENU}.filterVendor.${state.vendorFilter}`), "cpu",
        HOME_VENDOR_FILTERS.map((vendor) =>
          checkable(`filter.vendor.${vendor}`, t(`${MENU}.filterVendor.${vendor}`), state.vendorFilter === vendor))),
      submenu("filter.lastActivity", t(`${MENU}.filterLastActivityHeading`),
        t(`${MENU}.filterLastActivity.${state.lastActivityFilter}`), "calendar",
        HOME_LAST_ACTIVITY_FILTERS.map((range) =>
          checkable(`filter.lastActivity.${range}`, t(`${MENU}.filterLastActivity.${range}`),
            state.lastActivityFilter === range))),
      checkable("filter.hideAutomations", t(`${MENU}.filterHideAutomations`), state.hideAutomations === true, true),
      section("filter.resetGroup", [{
        disabled: filterCount === 0,
        id: "filter.reset",
        image: "arrow.counterclockwise",
        title: t(`${MENU}.filterReset`),
      }]),
    ],
  );

  const nextMode = state.taskListMode === 'inbox' ? 'tasks' : 'inbox';
  return [
    section("mode", [{
      id: `taskListMode.${nextMode}`,
      title: t(nextMode === 'inbox' ? `${MENU}.taskListMode.enterInbox` : `${MENU}.taskListMode.leaveInbox`),
      image: "checklist",
      icon: ListChecks,
    }]),
    ...(inboxMode ? [] : [section("organize", organize)]),
    section("narrow", inboxMode ? [filter] : [
      {
        ...submenu("status", t(`${MENU}.statusHeading`), t(`${MENU}.status.${state.statusFilter}`), "checklist",
          STATUS_OPTIONS.map((status) => ({
            ...checkable(`status.${status}`, t(`${MENU}.status.${status}`), state.statusFilter === status),
            filterReminder: state.statusFilter === "archived" && status === "archived",
          }))),
        filterReminder: state.statusFilter === "archived",
      },
      filter,
    ]),
    section("appearance", [
      submenu("view", t(`${MENU}.displayHeading`), t(`${MENU}.view.${state.viewMode}`),
        state.viewMode === "text" ? "text.justify.left" : "list.bullet.rectangle.portrait",
        VIEW_OPTIONS.map((mode) =>
          checkable(`view.${mode}`, t(`${MENU}.view.${mode}`), state.viewMode === mode))),
      submenu("taskInfo", t(`${MENU}.taskInfoHeading`), homeTaskInfoSummary(state.taskInfoFields, t), "info.circle",
        HOME_TASK_INFO_FIELDS.map((field) =>
          checkable(`taskInfo.${field}`, t(`${MENU}.taskInfo.${field}`), state.taskInfoFields.includes(field), true))),
      submenu("teammates", t("devices.companions.title"), "", "person.2", [
        checkable("teammates.showCollapsedAvatars", t(`${MENU}.showCollapsedTeammateAvatars`), state.showCollapsedTeammateAvatars !== false),
      ]),
    ]),
  ];
}

/** 菜单动作 → 偏好补丁;未知 id 返回 null(调用方忽略)。 */
export function homeDisplayActionPatch(
  id: string,
  state: HomeDisplayMenuState,
): HomeDisplayPatch | null {
  if (id === "teammates.showCollapsedAvatars") return { showCollapsedTeammateAvatars: !(state.showCollapsedTeammateAvatars ?? true) };
  if (id === "group.device") return { groupDevice: !state.groupDevice };
  if (id === "group.project") return { groupByProject: !state.groupByProject };
  if (id === "group.dialogue") return { groupDialogue: !state.groupDialogue };
  if (id === "group.automation") return { groupAutomation: !state.groupAutomation };
  if (id === "filter.hideAutomations") return { hideAutomations: !state.hideAutomations };
  if (id === "filter.reset") return {
    ...DEFAULT_HOME_FILTERS,
    ...(state.pluginFilter ? { pluginFilter: "all" } : {}),
    hideAutomations: false,
  };
  if (id === "filter.plugins.all") return { pluginFilter: "all" };
  if (id === "filter.plugins.ordinary") return { pluginFilter: "ordinary" };
  if (id === "filter.plugins.plugins") return { pluginFilter: "plugins" };
  if (id.startsWith("filter.plugin:")) {
    let source: PluginSessionSource | undefined;
    try { source = parsePluginSessionSource(JSON.parse(id.slice("filter.plugin:".length))); } catch { return null; }
    if (!source) return null;
    const current = Array.isArray(state.pluginFilter) ? state.pluginFilter : [];
    const next = current.some(item => item.instanceId === source.instanceId)
      ? current.filter(item => item.instanceId !== source.instanceId) : [...current, source];
    return { pluginFilter: next.length ? next : "all" };
  }
  if (id === "filter.teammates.none") return { teammateFilter: "none" };
  if (id === "filter.teammates.all") return { teammateFilter: "all" };
  if (id.startsWith("filter.teammate:")) {
    const key = id.slice("filter.teammate:".length);
    return key ? { teammateFilter: toggleProjectFilter(state.teammateFilter === "none" ? "all" : state.teammateFilter ?? "all", key) } : null;
  }
  if (id === "filter.projects.all") return { projectFilter: "all" };
  if (id.startsWith(PROJECT_FILTER_PREFIX)) {
    const key = id.slice(PROJECT_FILTER_PREFIX.length);
    return key ? { projectFilter: toggleProjectFilter(state.projectFilter, key) } : null;
  }
  const [head, value] = splitActionId(id);
  switch (head) {
    case "sort":
      return SORT_OPTIONS.includes(value as HomeListSortBy) ? { sortBy: value as HomeListSortBy } : null;
    case "projectOrder":
      return PROJECT_ORDER_OPTIONS.includes(value as HomeProjectOrder)
        ? { projectOrder: value as HomeProjectOrder }
        : null;
    case "status":
      return STATUS_OPTIONS.includes(value as HomeStatusFilter) ? { statusFilter: value as HomeStatusFilter } : null;
    case "filter.vendor":
      return HOME_VENDOR_FILTERS.includes(value as HomeVendorFilter)
        ? { vendorFilter: value as HomeVendorFilter }
        : null;
    case "filter.lastActivity":
      return HOME_LAST_ACTIVITY_FILTERS.includes(value as HomeLastActivityFilter)
        ? { lastActivityFilter: value as HomeLastActivityFilter }
        : null;
    case "taskListMode":
      return value === 'tasks' || value === 'inbox' ? { taskListMode: value } : null;
    case "view":
      return VIEW_OPTIONS.includes(value as HomeListViewMode) ? { viewMode: value as HomeListViewMode } : null;
    case "taskInfo":
      return HOME_TASK_INFO_FIELDS.includes(value as HomeTaskInfoField)
        ? { taskInfoFields: toggleTaskInfoField(state.taskInfoFields, value as HomeTaskInfoField) }
        : null;
    default:
      return null;
  }
}

function splitActionId(id: string): [string, string] {
  const index = id.lastIndexOf(".");
  return index < 0 ? [id, ""] : [id.slice(0, index), id.slice(index + 1)];
}
