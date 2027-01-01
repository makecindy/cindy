import { describe, expect, it, vi } from "vitest";

vi.mock("lucide-react-native", () => ({ ListChecks: () => null }));
import type { NativePullDownAction } from "@/platform/chrome";
import {
  buildHomeDisplayPullDownActions,
  buildHomeScopeMenuItems,
  homeDisplayActionPatch,
  type HomeDisplayMenuState,
} from "@/session/homeChromeMenus";
import type { MobileHomeDeviceFilterItem } from "@/session/mobileHome";

function filter(
  patch: Partial<MobileHomeDeviceFilterItem> &
    Pick<MobileHomeDeviceFilterItem, "id" | "label">,
): MobileHomeDeviceFilterItem {
  return {
    available: true,
    deviceId: null,
    selected: false,
    sessionCount: 0,
    state: "online",
    statusLabel: "",
    waitingCount: 0,
    ...patch,
  };
}

describe("home chrome menus", () => {
  it("keeps cached offline and unknown computers without granting revoked access", () => {
    const filters = ["offline", "unknown", "access_revoked", "remote_disabled"].map((state) =>
      filter({ id: state, label: state, deviceId: state, available: false, state, sessionCount: 2 }));
    expect(buildHomeScopeMenuItems(filters, "All").map((item) => item.key)).toEqual(["offline", "unknown"]);
  });
  it("lists all-conversations and available devices, marking the selected one", () => {
    const items = buildHomeScopeMenuItems(
      [
        filter({ id: "all", label: "全部任务", selected: true }),
        filter({
          id: "mac",
          label: "MacBook",
          deviceId: "d1",
          selected: false,
        }),
        filter({
          id: "offline",
          label: "旧电脑",
          deviceId: "d2",
          available: false,
        }),
      ],
      "全部任务",
    );

    expect(items.map((item) => item.key)).toEqual(["all", "mac"]);
    expect(items[0]?.label).toBe("✓ 全部任务");
    expect(items[1]?.label).toBe("MacBook");
  });

  const displayState: HomeDisplayMenuState = {
    groupByProject: true,
    groupDialogue: false,
    lastActivityFilter: "all",
    projectFilter: "all",
    projectOrder: "activity",
    sortBy: "recency",
    statusFilter: "active",
    taskInfoFields: ["time"],
    vendorFilter: "all",
    viewMode: "list",
  };
  const t = (key: string, options?: Record<string, unknown>) =>
    options?.count === undefined ? key : `${key}:${String(options.count)}`;
  const build = (
    state: Partial<HomeDisplayMenuState> = {},
    extra: {
      teammates?: readonly { key: string; title: string; subtitle?: string }[];
      pluginHarnesses?: readonly { key: string; title: string }[];
    } = {},
  ) =>
    buildHomeDisplayPullDownActions({
      dialogueCount: 4,
      projects: [
        { count: 3, key: "p1", subtitle: "MacBook", title: "cindy" },
        { count: 1, key: "p2", title: "dash" },
      ],
      state: { ...displayState, ...state },
      t,
      ...extra,
    });
  const find = (actions: readonly NativePullDownAction[], id: string): NativePullDownAction | undefined => {
    for (const action of actions) {
      if (action.id === id) return action;
      const nested = action.subactions ? find(action.subactions, id) : undefined;
      if (nested) return nested;
    }
    return undefined;
  };

  it.each([
    ["tasks", "taskListMode.inbox", "devices.list.menu.taskListMode.enterInbox", "inbox"],
    ["inbox", "taskListMode.tasks", "devices.list.menu.taskListMode.leaveInbox", "tasks"],
  ] as const)("renders a single-row mode switch at the top in %s mode", (current, expectedId, expectedTitle, targetMode) => {
    const state = { ...displayState, taskListMode: current };
    const modeSection = build(state)[0]!;
    expect(modeSection).toMatchObject({ id: "mode", displayInline: true });
    expect(modeSection.subactions).toHaveLength(1);
    expect(modeSection.subactions?.[0]).toMatchObject({
      id: expectedId,
      title: expectedTitle,
      image: "checklist",
    });
    expect(modeSection.subactions?.[0]?.keepPresented).toBeUndefined();
    expect(homeDisplayActionPatch(expectedId, state)).toEqual({ taskListMode: targetMode });
  });

  it("separates standalone Hide options from Filter and preserves Hide on filter.reset", () => {
    const inboxState: HomeDisplayMenuState = { ...displayState, taskListMode: "inbox", statusFilter: "archived" };
    const inboxActions = build(inboxState);
    for (const id of ["group", "sort", "status"]) expect(find(inboxActions, id)).toBeUndefined();
    expect(find(inboxActions, "filter.projects")).toBeDefined();
    expect(find(inboxActions, "hide")?.subactions?.map((item) => [item.id, item.state, item.keepPresented])).toEqual([
      ["hide.automations", "off", true],
      ["hide.im", "off", true],
      ["hide.taskCreated", "off", true],
      ["hide.teammates", "off", true],
      ["hide.groupChat", "off", true],
    ]);

    const hiddenAll: HomeDisplayMenuState = {
      ...inboxState,
      ...homeDisplayActionPatch("hide.automations", inboxState),
      ...homeDisplayActionPatch("hide.im", inboxState),
      ...homeDisplayActionPatch("hide.taskCreated", inboxState),
      ...homeDisplayActionPatch("hide.teammates", inboxState),
      ...homeDisplayActionPatch("hide.groupChat", inboxState),
    };
    const hiddenActions = build(hiddenAll);
    expect(find(hiddenActions, "hide")?.subtitle).toBe(
      [
        "devices.list.menu.hideOptions.automations",
        "devices.list.menu.hideOptions.im",
        "devices.list.menu.hideOptions.taskCreated",
        "devices.list.menu.hideOptions.teammates",
        "devices.list.menu.hideOptions.groupChat",
      ].join("devices.list.menu.summarySeparator"),
    );
    expect(find(hiddenActions, "filter")?.subtitle).toBe("devices.list.menu.summaryNone");
    expect(find(hiddenActions, "filter.reset")?.disabled).toBe(true);
    expect(find(hiddenActions, "hide.teammates")?.state).toBe("on");
    expect(find(hiddenActions, "hide.groupChat")?.state).toBe("on");
    expect(find(hiddenActions, "filter.teammates")).toBeDefined();
    expect(homeDisplayActionPatch("filter.reset", {
      ...hiddenAll,
      projectFilter: ["p1"],
      vendorFilter: ["cc"],
      lastActivityFilter: "7d",
    })).toEqual({
      projectFilter: "all",
      vendorFilter: "all",
      lastActivityFilter: "all",
    });
  });

  it("aligns logic with the 2026-11-28 desktop display menu while staying native UIMenu submenus", () => {
    const actions = build({ hasDeviceGroups: true, groupDevice: true, statusFilter: "archived" });
    expect(actions.map((item) => item.id)).toEqual(["mode", "organize", "narrow", "appearance"]);
    expect(actions.every((item) => item.displayInline && !item.preferredElementSize)).toBe(true);
    expect(actions.flatMap((item) => item.subactions?.map((row) => row.id) ?? [])).toEqual([
      "taskListMode.inbox",
      "group",
      "sort",
      "status",
      "filter",
      "hide",
      "view",
      "taskInfo",
    ]);

    expect(find(actions, "group")?.subactions?.map((item) => [item.id, item.subtitle, !!item.keepPresented])).toEqual([
      ["group.device", "devices.list.menu.groupHint.device", true],
      ["group.project", undefined, false],
      ["group.dialogue", "devices.list.menu.groupHint.dialogue", true],
      ["group.automation", "devices.list.menu.groupHint.automation", true],
      ["group.im", "devices.list.menu.groupHint.im", true],
    ]);

    expect(find(actions, "sort")?.title).toBe("devices.list.menu.sortByHeading");
    expect(find(actions, "sort")?.subtitle).toBe("devices.list.menu.sortBy.recency");
    expect(find(actions, "sort")?.subactions?.map((sec) => [sec.id, sec.title, sec.displayInline])).toEqual([
      ["sort.task", "devices.list.menu.sortHeading", true],
      ["sort.project", "devices.list.menu.projectOrderHeading", true],
    ]);
    expect(find(actions, "sort.task")?.subactions?.map((item) => [item.id, item.subtitle])).toEqual([
      ["sort.priority", "devices.list.menu.sortByHint.priority"],
      ["sort.recency", "devices.list.menu.sortByHint.recency"],
      ["sort.created", "devices.list.menu.sortByHint.created"],
    ]);
    expect(find(actions, "sort.project")?.subactions?.map((item) => [item.id, item.subtitle])).toEqual([
      ["projectOrder.activity", undefined],
      ["projectOrder.custom", "devices.list.menu.projectOrderHint.custom"],
    ]);

    const status = find(actions, "status")!;
    expect(status).toMatchObject({
      title: "devices.list.menu.statusHeading",
      subtitle: "devices.list.menu.status.archived",
      image: "checklist",
    });
    expect(status.displayInline).toBeUndefined();
    expect(status.filterReminder).toBeUndefined();
    expect(status.subactions?.map((item) => [item.id, item.state, item.filterReminder])).toEqual([
      ["status.active", "off", undefined],
      ["status.archived", "on", undefined],
      ["status.all", "off", undefined],
    ]);
    expect(find(actions, "view")).toMatchObject({
      title: "devices.list.menu.displayHeading",
      subtitle: "devices.list.menu.view.list",
      image: "list.bullet.rectangle.portrait",
    });
    expect(find(actions, "view")?.displayInline).toBeUndefined();
    expect(find(actions, "filter.lastActivity")).toMatchObject({
      title: "devices.list.menu.filterLastActivityHeading",
      subtitle: "devices.list.menu.filterLastActivity.all",
      image: "calendar",
    });
    expect(find(actions, "filter.lastActivity")?.displayInline).toBeUndefined();

    const numbered = build({ taskInfoFields: ["harness", "cost", "time"] });
    expect(find(numbered, "taskInfo")?.subactions?.map((sec) => [sec.id, sec.title, sec.displayInline])).toEqual([
      ["taskInfo.identity", "devices.list.menu.taskInfoSection.identity", true],
      ["taskInfo.meta", "devices.list.menu.taskInfoSection.meta", true],
    ]);
    expect(find(numbered, "taskInfo.identity")?.subactions?.map((item) => [item.id, item.state, item.subtitle, item.keepPresented])).toEqual([
      ["taskInfo.project", "off", undefined, true],
      ["taskInfo.projectName", "off", undefined, true],
      ["taskInfo.harness", "on", undefined, true],
      ["taskInfo.automation", "off", undefined, true],
      ["taskInfo.teammate", "off", undefined, true],
      ["taskInfo.remote", "off", undefined, true],
    ]);
    expect(find(numbered, "taskInfo.meta")?.subactions?.map((item) => [item.id, item.state, item.subtitle, item.keepPresented])).toEqual([
      ["taskInfo.time", "on", "2", true],
      ["taskInfo.pr", "off", undefined, true],
      ["taskInfo.tokens", "off", undefined, true],
      ["taskInfo.cost", "on", "1", true],
    ]);
    expect(find(actions, "taskInfo.time")?.subtitle).toBeUndefined();
  });

  it("keeps the menu shape stable for every option that keeps the menu presented", () => {
    const shape = (actions: readonly NativePullDownAction[]): unknown =>
      actions.map((action) => [action.id, action.subactions ? shape(action.subactions) : null]);
    const keepPresentedIds = (actions: readonly NativePullDownAction[]): string[] =>
      actions.flatMap((action) => [
        ...(action.keepPresented ? [action.id] : []),
        ...(action.subactions ? keepPresentedIds(action.subactions) : []),
      ]);
    const extra = {
      pluginHarnesses: [{ key: "acp-plugin:demo:e1", title: "Demo Engine" }],
      teammates: [{ key: "cindy", title: "Cindy" }],
    };
    for (const base of [
      { ...displayState, hasDeviceGroups: true },
      { ...displayState, groupByProject: false },
      { ...displayState, projectFilter: ["p1"], vendorFilter: ["cc", "acp-plugin:demo:e1"] },
      { ...displayState, vendorFilter: ["acp-plugin:orphan:e2"] },
    ]) {
      const before = build(base, extra);
      const ids = keepPresentedIds(before);
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        const patch = homeDisplayActionPatch(id, { ...displayState, ...base });
        expect(patch, id).not.toBeNull();
        expect(shape(build({ ...base, ...patch }, extra)), id).toEqual(shape(before));
      }
    }
    expect(find(build(), "group.project")?.keepPresented).toBeFalsy();
  });

  it("hides project sorting section when tasks are not grouped by project", () => {
    expect(find(build({ groupByProject: false }), "sort.project")).toBeUndefined();
    expect(find(build({ groupByProject: false, groupDialogue: false }), "group")?.subtitle)
      .toBe("devices.list.menu.summaryNone");
  });

  it("lists every project plus chats in the project filter with counts", () => {
    const projects = find(build({ projectFilter: ["p2"] }), "filter.projects");
    expect(projects?.subtitle).toBe("devices.list.menu.filterSelectedProjects:1");
    const rows = projects?.subactions?.flatMap((item) => item.subactions ?? []) ?? [];
    expect(rows.map((item) => [item.id, item.state, item.subtitle])).toEqual([
      ["filter.projects.all", "off", undefined],
      ["filter.project:dialogue", "off", "4"],
      ["filter.project:p1", "off", "MacBook · 3"],
      ["filter.project:p2", "on", "1"],
    ]);
    const allRows = find(build(), "filter.projects")?.subactions?.flatMap((item) => item.subactions ?? []) ?? [];
    expect(allRows.map((item) => [item.id, item.state, !!item.keepPresented])).toEqual([
      ["filter.projects.all", "on", false],
      ["filter.project:dialogue", "off", true],
      ["filter.project:p1", "off", true],
      ["filter.project:p2", "off", true],
    ]);
    const active = build({ lastActivityFilter: "7d", projectFilter: ["p2"], vendorFilter: ["codex"] });
    expect(find(active, "filter")?.subtitle).toBe("devices.list.menu.filterSummaryActive:3");
    expect(find(active, "filter.reset")?.disabled).toBe(false);
  });

  it("supports multi-select Harness filtering with dynamic plugin harnesses", () => {
    const pluginHarnesses = [
      { key: "acp-plugin:antigravity:default", title: "Antigravity" },
      { key: "acp-plugin:demo:runner", title: "Demo Runner" },
    ];
    const initial = build({}, { pluginHarnesses });
    expect(find(initial, "filter.vendor")?.subtitle).toBe("devices.list.menu.filterVendor.all");
    expect(find(initial, "filter.vendor.all")).toMatchObject({ state: "on" });
    expect(find(initial, "filter.vendor:cc")).toMatchObject({ state: "off", keepPresented: true });
    expect(find(initial, "filter.vendor.plugins")).toMatchObject({
      displayInline: true,
      title: "devices.list.menu.filterVendorPluginHeading",
    });
    expect(find(initial, "filter.vendor:acp-plugin:antigravity:default")).toMatchObject({
      title: "Antigravity",
      state: "off",
      keepPresented: true,
    });

    let state: HomeDisplayMenuState = { ...displayState };
    state = { ...state, ...homeDisplayActionPatch("filter.vendor:acp-plugin:antigravity:default", state) };
    expect(state.vendorFilter).toEqual(["acp-plugin:antigravity:default"]);
    expect(find(build(state, { pluginHarnesses }), "filter.vendor")?.subtitle).toBe("Antigravity");

    state = { ...state, ...homeDisplayActionPatch("filter.vendor:codex", state) };
    expect(state.vendorFilter).toEqual(["acp-plugin:antigravity:default", "codex"]);
    expect(find(build(state, { pluginHarnesses }), "filter.vendor")?.subtitle).toBe("devices.list.menu.filterSelectedHarnesses:2");
    expect(find(build(state, { pluginHarnesses }), "filter.vendor.all")?.state).toBe("off");
    expect(find(build(state, { pluginHarnesses }), "filter.vendor:codex")?.state).toBe("on");

    state = { ...state, ...homeDisplayActionPatch("filter.vendor.all", state) };
    expect(state.vendorFilter).toBe("all");

    const orphanActions = build({ vendorFilter: ["acp-plugin:removed:eng"] });
    expect(find(orphanActions, "filter.vendor:acp-plugin:removed:eng")).toMatchObject({
      state: "on",
      title: "devices.list.menu.filterVendor.acp",
    });
    expect(find(orphanActions, "filter.vendor:acp-plugin:removed:eng")?.keepPresented).toBeUndefined();
  });

  it("summarizes selected task info fields on the root row and shows summaryNone when empty", () => {
    expect(find(build({ taskInfoFields: ["time", "project"] }), "taskInfo")?.subtitle).toBe(
      ["devices.list.menu.taskInfo.project", "devices.list.menu.taskInfo.time"].join("devices.list.menu.summarySeparator"),
    );
    expect(find(build({ taskInfoFields: ["time", "project", "harness", "cost"] }), "taskInfo")?.subtitle).toBe(
      [
        "devices.list.menu.taskInfo.project",
        "devices.list.menu.taskInfo.harness",
        "devices.list.menu.taskInfo.time",
        "devices.list.menu.taskInfo.cost",
      ].join("devices.list.menu.summarySeparator"),
    );
    expect(find(build({ taskInfoFields: [] }), "taskInfo")?.subtitle).toBe("devices.list.menu.summaryNone");
  });

  it("selects multiple teammates in Filter and hides teammates in Hide", () => {
    const options = [{ key: "cindy", title: "Cindy" }, { key: "filo", title: "Filo" }];
    let state: HomeDisplayMenuState = { ...displayState, teammateFilter: "all" };
    const defaultActions = build(state, { teammates: options });
    expect(find(defaultActions, "hide.teammates")?.state).toBe("off");
    expect(find(defaultActions, "filter.teammates")).toBeDefined();
    for (const key of ["cindy", "filo"]) state = { ...state, ...homeDisplayActionPatch(`filter.teammate:${key}`, state) };
    const actions = build(state, { teammates: options });
    expect(state.teammateFilter).toEqual(["cindy", "filo"]);
    expect(find(actions, "filter.teammates.none")).toBeUndefined();
    expect(find(actions, "filter.teammates.all")?.state).toBe("off");
    expect(find(actions, "filter.teammate:cindy")).toMatchObject({ state: "on", keepPresented: true });
    expect(find(actions, "filter.teammate:filo")?.state).toBe("on");
    state = { ...state, ...homeDisplayActionPatch("filter.teammate:cindy", state) };
    state = { ...state, ...homeDisplayActionPatch("filter.teammate:filo", state) };
    expect(state.teammateFilter).toBe("all");
    state = { ...state, ...homeDisplayActionPatch("hide.teammates", state) };
    expect(state.teammateFilter).toBe("none");
    expect(find(build(state, { teammates: options }), "filter.teammates")?.subtitle)
      .toBe("devices.list.menu.summaryNone");
    expect(homeDisplayActionPatch("hide.teammates", state)).toEqual({ teammateFilter: "all" });
  });

  it("maps menu actions to preference patches", () => {
    expect(homeDisplayActionPatch("group.dialogue", displayState)).toEqual({ groupDialogue: true });
    expect(homeDisplayActionPatch("group.project", displayState)).toEqual({ groupByProject: false });
    expect(homeDisplayActionPatch("sort.created", displayState)).toEqual({ sortBy: "created" });
    expect(homeDisplayActionPatch("projectOrder.custom", displayState)).toEqual({ projectOrder: "custom" });
    expect(homeDisplayActionPatch("status.archived", displayState)).toEqual({ statusFilter: "archived" });
    expect(homeDisplayActionPatch("filter.vendor:pi", displayState)).toEqual({ vendorFilter: ["pi"] });
    expect(homeDisplayActionPatch("filter.vendor:pi", { ...displayState, vendorFilter: ["pi"] })).toEqual({ vendorFilter: "all" });
    expect(homeDisplayActionPatch("filter.vendor.all", { ...displayState, vendorFilter: ["pi"] })).toEqual({ vendorFilter: "all" });
    expect(homeDisplayActionPatch("filter.lastActivity.30d", displayState)).toEqual({ lastActivityFilter: "30d" });
    expect(homeDisplayActionPatch("filter.project:p1", displayState)).toEqual({ projectFilter: ["p1"] });
    expect(homeDisplayActionPatch("filter.project:p1", { ...displayState, projectFilter: ["p1"] }))
      .toEqual({ projectFilter: "all" });
    expect(homeDisplayActionPatch("filter.projects.all", { ...displayState, projectFilter: ["p1"] }))
      .toEqual({ projectFilter: "all" });
    expect(homeDisplayActionPatch("hide.automations", displayState)).toEqual({ hideAutomations: true });
    expect(homeDisplayActionPatch("hide.taskCreated", displayState)).toEqual({ hideTaskCreated: true });
    expect(homeDisplayActionPatch("hide.teammates", { ...displayState, teammateFilter: "none" })).toEqual({ teammateFilter: "all" });
    expect(homeDisplayActionPatch("hide.teammates", { ...displayState, teammateFilter: "all" })).toEqual({ teammateFilter: "none" });
    expect(homeDisplayActionPatch("filter.reset", { ...displayState, teammateFilter: ["cindy"], hideAutomations: true, hideTaskCreated: true })).toEqual({
      lastActivityFilter: "all",
      projectFilter: "all",
      teammateFilter: "all",
      vendorFilter: "all",
    });
    expect(homeDisplayActionPatch("taskListMode.invalid", displayState)).toBeNull();
    expect(homeDisplayActionPatch("view.text", displayState)).toEqual({ viewMode: "text" });
    expect(homeDisplayActionPatch("taskInfo.pr", displayState)).toEqual({ taskInfoFields: ["time", "pr"] });
    expect(homeDisplayActionPatch("taskInfo.time", displayState)).toEqual({ taskInfoFields: [] });
    expect(homeDisplayActionPatch("sort.bogus", displayState)).toBeNull();
    expect(homeDisplayActionPatch("group", displayState)).toBeNull();
    expect(homeDisplayActionPatch("teammates.showCollapsedAvatars", displayState)).toBeNull();
  });
});
