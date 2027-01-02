import { ListChecks } from "lucide-react-native";
import { parsePluginSessionSource, type PluginSessionFilter, type PluginSessionSource } from "@cindy/maker-shared/mcp-apps";
import type {
  ChromeActionMenuItem,
  NativePullDownAction,
} from "@/platform/chrome";
import type {
  HomeListSortBy,
  HomeStatusFilter,
} from "@/session/homeListPriority";
import type { HomeFooterHintPreferences } from "@/session/homeFooterHints";
import type { HomeProjectOrder } from "@/session/homeProjectOrder";
import { canBrowseMobileHomeDevice, type MobileHomeDeviceFilterItem } from "@/session/mobileHome";
import {
  activeNarrowFilterCount,
  BUILTIN_HOME_HARNESS_KEYS,
  HOME_DIALOGUE_FILTER_KEY,
  HOME_IDENTITY_FIELDS,
  HOME_LAST_ACTIVITY_FILTERS,
  HOME_META_INFO_FIELDS,
  HOME_TASK_INFO_FIELDS,
  isPluginHarnessKey,
  PLUGIN_HARNESS_AGENT_KIND,
  toggleProjectFilter,
  toggleTaskInfoField,
  toggleVendorFilter,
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
  subtitle?: string,
): NativePullDownAction {
  return {
    id,
    title,
    state: on ? "on" : "off",
    ...(keepPresented ? { keepPresented: true } : {}),
    ...(subtitle ? { subtitle } : {}),
  };
}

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

export interface HomeDisplayMenuState extends HomeFooterHintPreferences {
  groupByProject: boolean;
  groupDevice?: boolean;
  hasDeviceGroups?: boolean;
  groupDialogue: boolean;
  groupAutomation?: boolean;
  groupIm?: boolean;
  sortBy: HomeListSortBy;
  projectOrder: HomeProjectOrder;
  statusFilter: HomeStatusFilter;
  projectFilter: HomeProjectFilter;
  teammateFilter?: HomeTeammateFilter;
  pluginFilter?: PluginSessionFilter;
  vendorFilter: HomeVendorFilter;
  lastActivityFilter: HomeLastActivityFilter;
  hideAutomations?: boolean;
  hideIm?: boolean;
  hideTaskCreated?: boolean;
  hideGroupChat?: boolean;
  taskListMode?: 'tasks' | 'inbox';
  viewMode: HomeListViewMode;
  taskInfoFields: readonly HomeTaskInfoField[];
}

export type HomeDisplayPatch = Partial<Omit<HomeDisplayMenuState, "taskInfoFields" | keyof HomeFooterHintPreferences>> & {
  taskInfoFields?: HomeTaskInfoField[];
};

export interface HomeDisplayMenuProject {
  key: string;
  title: string;
  subtitle?: string;
  count: number;
}

export interface HomeDisplayMenuPluginHarness {
  key: string;
  title: string;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

const MENU = "devices.list.menu";
const SORT_OPTIONS: readonly HomeListSortBy[] = ["priority", "recency", "created"];
const PROJECT_ORDER_OPTIONS: readonly HomeProjectOrder[] = ["activity", "custom"];
const STATUS_OPTIONS: readonly HomeStatusFilter[] = ["active", "archived", "all"];
const VIEW_OPTIONS: readonly HomeListViewMode[] = ["text", "list"];
const PROJECT_FILTER_PREFIX = "filter.project:";
const VENDOR_FILTER_PREFIX = "filter.vendor:";

function section(
  id: string,
  subactions: NativePullDownAction[],
  title = "",
): NativePullDownAction {
  return { displayInline: true, id, subactions, title };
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

function projectExplicitlySelected(filter: HomeProjectFilter, key: string): boolean {
  return filter !== "all" && filter.includes(key);
}

function vendorExplicitlySelected(filter: HomeVendorFilter, key: string): boolean {
  return filter !== "all" && filter.includes(key);
}

function sortLabelKey(sortBy: HomeListSortBy): string {
  return `${MENU}.sortBy.${sortBy}`;
}

export function buildHomeDisplayPullDownActions(input: {
  state: HomeDisplayMenuState;
  projects: readonly HomeDisplayMenuProject[];
  teammates?: readonly { key: string; title: string; subtitle?: string }[];
  plugins?: readonly PluginSessionSource[];
  pluginHarnesses?: readonly HomeDisplayMenuPluginHarness[];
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
    state.groupIm ? t(`${MENU}.groupIm`) : null,
  ].filter(Boolean).join(t(`${MENU}.summarySeparator`)) || t(`${MENU}.summaryNone`);
  const narrowFilterCount = activeNarrowFilterCount({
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

  const knownPluginHarnesses = input.pluginHarnesses ?? [];
  const knownPluginKeySet = new Set(knownPluginHarnesses.map((item) => item.key));
  const orphanSelectedPlugins: HomeDisplayMenuPluginHarness[] = Array.isArray(state.vendorFilter)
    ? state.vendorFilter
        .filter((key) => isPluginHarnessKey(key) && !knownPluginKeySet.has(key))
        .map((key) => ({ key, title: t(`${MENU}.filterVendor.acp`) }))
    : [];
  const allPluginHarnesses = [...knownPluginHarnesses, ...orphanSelectedPlugins];

  const builtinHarnessKeys: readonly string[] = BUILTIN_HOME_HARNESS_KEYS;
  const vendorValue = state.vendorFilter === "all"
    ? t(`${MENU}.filterVendor.all`)
    : state.vendorFilter.length === 1
      ? builtinHarnessKeys.includes(state.vendorFilter[0]) || state.vendorFilter[0] === PLUGIN_HARNESS_AGENT_KIND
        ? t(`${MENU}.filterVendor.${state.vendorFilter[0]}`)
        : allPluginHarnesses.find((item) => item.key === state.vendorFilter[0])?.title
          ?? t(`${MENU}.filterSelectedHarnesses`, { count: 1 })
      : t(`${MENU}.filterSelectedHarnesses`, { count: state.vendorFilter.length });

  const sortSections: NativePullDownAction[] = [
    section(
      "sort.task",
      SORT_OPTIONS.map((sortBy) =>
        checkable(
          `sort.${sortBy}`,
          t(sortLabelKey(sortBy)),
          state.sortBy === sortBy,
          false,
          t(`${MENU}.sortByHint.${sortBy}`),
        )),
      t(`${MENU}.sortHeading`),
    ),
  ];
  if (state.groupByProject) {
    sortSections.push(section(
      "sort.project",
      PROJECT_ORDER_OPTIONS.map((order) =>
        checkable(
          `projectOrder.${order}`,
          t(`${MENU}.projectOrder.${order}`),
          state.projectOrder === order,
          false,
          order === "custom" ? t(`${MENU}.projectOrderHint.custom`) : undefined,
        )),
      t(`${MENU}.projectOrderHeading`),
    ));
  }

  const organize: NativePullDownAction[] = [
    submenu("group", t(`${MENU}.groupHeading`), groupSummary, "list.bullet.indent", [
      ...(state.hasDeviceGroups
        ? [checkable("group.device", t(`${MENU}.groupDevice`), !!state.groupDevice, true, t(`${MENU}.groupHint.device`))]
        : []),
      checkable("group.project", t(`${MENU}.groupProject`), state.groupByProject),
      checkable("group.dialogue", t(`${MENU}.groupDialogue`), state.groupDialogue, true, t(`${MENU}.groupHint.dialogue`)),
      checkable("group.automation", t(`${MENU}.groupAutomation`), state.groupAutomation === true, true, t(`${MENU}.groupHint.automation`)),
      checkable("group.im", t(`${MENU}.groupIm`), state.groupIm === true, true, t(`${MENU}.groupHint.im`)),
    ]),
    submenu("sort", t(`${MENU}.sortByHeading`), t(sortLabelKey(state.sortBy)), "arrow.up.arrow.down", sortSections),
  ];

  const projectRows: NativePullDownAction[] = [
    checkable(
      `${PROJECT_FILTER_PREFIX}${HOME_DIALOGUE_FILTER_KEY}`,
      t(`${MENU}.dialogueFolder`),
      projectExplicitlySelected(state.projectFilter, HOME_DIALOGUE_FILTER_KEY),
      true,
      String(input.dialogueCount),
    ),
    ...input.projects.map((project) =>
      checkable(
        `${PROJECT_FILTER_PREFIX}${project.key}`,
        project.title,
        projectExplicitlySelected(state.projectFilter, project.key),
        true,
        [project.subtitle, String(project.count)].filter(Boolean).join(" · "),
      )),
  ];

  const teammateRows = (input.teammates ?? []).map((teammate) =>
    checkable(
      `filter.teammate:${teammate.key}`,
      teammate.title,
      Array.isArray(state.teammateFilter) && state.teammateFilter.includes(teammate.key),
      true,
      teammate.subtitle,
    ));

  const vendorSections: NativePullDownAction[] = [
    section("filter.vendor.allGroup", [
      checkable("filter.vendor.all", t(`${MENU}.filterVendor.all`), state.vendorFilter === "all"),
    ]),
    section(
      "filter.vendor.builtin",
      BUILTIN_HOME_HARNESS_KEYS.map((key) =>
        checkable(
          `${VENDOR_FILTER_PREFIX}${key}`,
          t(`${MENU}.filterVendor.${key}`),
          vendorExplicitlySelected(state.vendorFilter, key),
          true,
        )),
    ),
    ...(allPluginHarnesses.length > 0
      ? [section(
          "filter.vendor.plugins",
          allPluginHarnesses.map((harness) =>
            checkable(
              `${VENDOR_FILTER_PREFIX}${harness.key}`,
              harness.title,
              vendorExplicitlySelected(state.vendorFilter, harness.key),
              knownPluginKeySet.has(harness.key),
            )),
          t(`${MENU}.filterVendorPluginHeading`),
        )]
      : []),
  ];

  const teammateValue = state.teammateFilter === "none"
    ? t(`${MENU}.summaryNone`)
    : Array.isArray(state.teammateFilter) && state.teammateFilter.length > 0
      ? t(`${MENU}.filterSelectedTeammates`, { count: state.teammateFilter.length })
      : t(`${MENU}.filterAnySource`);

  const filter = submenu(
    "filter",
    t(`${MENU}.filterHeading`),
    narrowFilterCount > 0 ? t(`${MENU}.filterSummaryActive`, { count: narrowFilterCount }) : t(`${MENU}.summaryNone`),
    "line.3.horizontal.decrease.circle",
    [
      submenu("filter.projects", t(`${MENU}.filterProjectsHeading`), projectValue, "folder", [
        section("filter.projects.allGroup", [
          checkable("filter.projects.all", t(`${MENU}.filterAllProjects`), state.projectFilter === "all"),
        ]),
        section("filter.projects.list", projectRows),
      ]),
      submenu("filter.teammates", t(`${MENU}.filterTeammatesHeading`), teammateValue, "person.2", [
        section("filter.teammates.allGroup", [
          checkable("filter.teammates.all", t(`${MENU}.filterAnySource`), state.teammateFilter === "all"),
        ]),
        ...(teammateRows.length > 0 ? [section("filter.teammates.list", teammateRows)] : []),
      ]),
      ...((plugins.length || pluginFilter !== "all") ? [submenu("filter.plugins", t("mcpApps.sessionSource"),
        Array.isArray(pluginFilter) ? selectedPlugins.map(source => source.name).join(" · ") : t(`mcpApps.sessionSource_${pluginFilter}`),
        "puzzlepiece.extension", [
          ...(["all", "ordinary", "plugins"] as const).map(kind =>
            checkable(`filter.plugins.${kind}`, t(`mcpApps.sessionSource_${kind}`), pluginFilter === kind)),
          ...plugins.map(source => checkable(`filter.plugin:${JSON.stringify(source)}`, source.name,
            selectedPlugins.some(item => item.instanceId === source.instanceId), true)),
        ])] : []),
      submenu("filter.vendor", t(`${MENU}.filterVendorHeading`), vendorValue, "cpu", vendorSections),
      submenu(
        "filter.lastActivity",
        t(`${MENU}.filterLastActivityHeading`),
        t(`${MENU}.filterLastActivity.${state.lastActivityFilter}`),
        "calendar",
        HOME_LAST_ACTIVITY_FILTERS.map((range) =>
          checkable(
            `filter.lastActivity.${range}`,
            t(`${MENU}.filterLastActivity.${range}`),
            state.lastActivityFilter === range,
          )),
      ),
      section("filter.resetGroup", [{
        disabled: narrowFilterCount === 0,
        id: "filter.reset",
        image: "arrow.counterclockwise",
        title: t(`${MENU}.filterReset`),
      }]),
    ],
  );

  const offersInboxClearedHint = inboxMode && state.inboxClearedHintHidden !== undefined;
  const hideSummary = [
    state.hideAutomations ? t(`${MENU}.hideOptions.automations`) : null,
    state.hideIm ? t(`${MENU}.hideOptions.im`) : null,
    state.hideTaskCreated ? t(`${MENU}.hideOptions.taskCreated`) : null,
    state.teammateFilter === "none" ? t(`${MENU}.hideOptions.teammates`) : null,
    state.hideGroupChat ? t(`${MENU}.hideOptions.groupChat`) : null,
    state.taskSuggestionFooterDismissed ? t(`${MENU}.hideOptions.taskSuggestions`) : null,
    offersInboxClearedHint && state.inboxClearedHintHidden ? t(`${MENU}.hideOptions.inboxClearedHint`) : null,
  ].filter(Boolean).join(t(`${MENU}.summarySeparator`)) || t(`${MENU}.summaryNone`);

  const hide = submenu(
    "hide",
    t(`${MENU}.hideHeading`),
    hideSummary,
    "eye.slash",
    [
      checkable("hide.automations", t(`${MENU}.hideOptions.automations`), state.hideAutomations === true, true),
      checkable("hide.im", t(`${MENU}.hideOptions.im`), state.hideIm === true, true),
      checkable("hide.taskCreated", t(`${MENU}.hideOptions.taskCreated`), state.hideTaskCreated === true, true),
      checkable("hide.teammates", t(`${MENU}.hideOptions.teammates`), state.teammateFilter === "none", true),
      checkable("hide.groupChat", t(`${MENU}.hideOptions.groupChat`), state.hideGroupChat === true, true),
      ...(state.taskSuggestionFooterDismissed === undefined ? [] : [
        checkable("hide.taskSuggestions", t(`${MENU}.hideOptions.taskSuggestions`), state.taskSuggestionFooterDismissed, true),
      ]),
      ...(offersInboxClearedHint ? [
        checkable("hide.inboxClearedHint", t(`${MENU}.hideOptions.inboxClearedHint`), state.inboxClearedHintHidden === true, true),
      ] : []),
    ],
  );

  const orderedMetaFields = state.taskInfoFields.filter((field) =>
    (HOME_META_INFO_FIELDS as readonly string[]).includes(field));
  const metaOrderHint = (field: HomeTaskInfoField): string | undefined => {
    const position = orderedMetaFields.indexOf(field);
    return orderedMetaFields.length > 1 && position >= 0 ? String(position + 1) : undefined;
  };

  const nextMode = inboxMode ? "tasks" : "inbox";
  return [
    section("mode", [{
      id: `taskListMode.${nextMode}`,
      title: t(nextMode === "inbox" ? `${MENU}.taskListMode.enterInbox` : `${MENU}.taskListMode.leaveInbox`),
      image: "checklist",
      icon: ListChecks,
    }]),
    ...(inboxMode ? [] : [section("organize", organize)]),
    section("narrow", inboxMode ? [filter, hide] : [
      submenu(
        "status",
        t(`${MENU}.statusHeading`),
        t(`${MENU}.status.${state.statusFilter}`),
        "checklist",
        STATUS_OPTIONS.map((status) =>
          checkable(`status.${status}`, t(`${MENU}.status.${status}`), state.statusFilter === status)),
      ),
      filter,
      hide,
    ]),
    section("appearance", [
      submenu(
        "view",
        t(`${MENU}.displayHeading`),
        t(`${MENU}.view.${state.viewMode}`),
        state.viewMode === "text" ? "text.justify.left" : "list.bullet.rectangle.portrait",
        VIEW_OPTIONS.map((mode) =>
          checkable(`view.${mode}`, t(`${MENU}.view.${mode}`), state.viewMode === mode)),
      ),
      submenu(
        "taskInfo",
        t(`${MENU}.taskInfoHeading`),
        HOME_TASK_INFO_FIELDS
          .filter((field) => state.taskInfoFields.includes(field))
          .map((field) => t(`${MENU}.taskInfo.${field}`))
          .join(t(`${MENU}.summarySeparator`)) || t(`${MENU}.summaryNone`),
        "info.circle",
        [
        section(
          "taskInfo.identity",
          HOME_IDENTITY_FIELDS.map((field) =>
            checkable(`taskInfo.${field}`, t(`${MENU}.taskInfo.${field}`), state.taskInfoFields.includes(field), true)),
          t(`${MENU}.taskInfoSection.identity`),
        ),
        section(
          "taskInfo.meta",
          HOME_META_INFO_FIELDS.map((field) =>
            checkable(
              `taskInfo.${field}`,
              t(`${MENU}.taskInfo.${field}`),
              state.taskInfoFields.includes(field),
              true,
              metaOrderHint(field),
            )),
          t(`${MENU}.taskInfoSection.meta`),
        ),
      ]),
    ]),
  ];
}

export function homeFooterHintActionPatch(
  id: string,
  state: HomeDisplayMenuState,
): HomeFooterHintPreferences | null {
  if (id === "hide.taskSuggestions" && state.taskSuggestionFooterDismissed !== undefined) {
    return { taskSuggestionFooterDismissed: !state.taskSuggestionFooterDismissed };
  }
  if (id === "hide.inboxClearedHint" && state.taskListMode === "inbox" && state.inboxClearedHintHidden !== undefined) {
    return { inboxClearedHintHidden: !state.inboxClearedHintHidden };
  }
  return null;
}

export function homeDisplayActionPatch(
  id: string,
  state: HomeDisplayMenuState,
): HomeDisplayPatch | null {
  if (id === "group.device") return { groupDevice: !state.groupDevice };
  if (id === "group.project") return { groupByProject: !state.groupByProject };
  if (id === "group.dialogue") return { groupDialogue: !state.groupDialogue };
  if (id === "group.automation") return { groupAutomation: !state.groupAutomation };
  if (id === "group.im") return { groupIm: !state.groupIm };
  if (id === "hide.automations") return { hideAutomations: !state.hideAutomations };
  if (id === "hide.im") return { hideIm: !state.hideIm };
  if (id === "hide.taskCreated") return { hideTaskCreated: !state.hideTaskCreated };
  if (id === "hide.groupChat") return { hideGroupChat: !state.hideGroupChat };
  if (id === "hide.teammates") return { teammateFilter: state.teammateFilter === "none" ? "all" : "none" };
  if (id === "filter.reset") return {
    projectFilter: "all",
    ...(Array.isArray(state.teammateFilter) ? { teammateFilter: "all" } : {}),
    ...(state.pluginFilter && state.pluginFilter !== "all" ? { pluginFilter: "all" } : {}),
    vendorFilter: "all",
    lastActivityFilter: "all",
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
  if (id === "filter.vendor.all") return { vendorFilter: "all" };
  if (id.startsWith(VENDOR_FILTER_PREFIX)) {
    const key = id.slice(VENDOR_FILTER_PREFIX.length);
    return key ? { vendorFilter: toggleVendorFilter(state.vendorFilter, key) } : null;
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
