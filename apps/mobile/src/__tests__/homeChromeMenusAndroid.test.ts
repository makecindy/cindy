import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("lucide-react-native", () => ({ ListChecks: () => null }));

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  NativeModules: {},
  UIManager: { getViewManagerConfig: () => ({}) },
}));
vi.mock("@react-native-menu/menu", () => ({ MenuView: () => null }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("@/platform/chrome/AnchoredPullDownMenu", () => ({ AnchoredPullDownMenu: () => null }));

import { usesNativePullDownMenu } from "@/platform/chrome/NativePullDownMenu";
import { buildPullDownMenuSections, resolvePullDownSubmenu } from "@/platform/chrome/pullDownMenuModel";
import {
  buildHomeDisplayPullDownActions,
  homeScopeCollections,
  openHomeRemoteCollection,
} from "@/session/homeChromeMenus";

const readSource = (path: string) =>
  readFileSync(resolve(process.cwd(), path), "utf8").replace(/\r\n/g, "\n");

const displayInput = {
  dialogueCount: 2,
  projects: [{ count: 1, key: "p1", title: "cindy" }],
  state: {
    groupByProject: true,
    groupDialogue: false,
    lastActivityFilter: "all" as const,
    projectFilter: "all" as const,
    projectOrder: "custom" as const,
    sortBy: "priority" as const,
    statusFilter: "archived" as const,
    taskInfoFields: ["time" as const],
    vendorFilter: "all" as const,
    viewMode: "list" as const,
  },
  t: (key: string) => key,
};

describe("Android home chrome menus follow the iOS pull-down", () => {
  it("always opens the anchored pull-down on Android", () => {
    expect(usesNativePullDownMenu()).toBe(true);
  });

  it("renders the display menu as the same native setting rows and submenus as iOS", () => {
    const actions = buildHomeDisplayPullDownActions(displayInput);
    const sections = buildPullDownMenuSections(actions);
    expect(sections.map((section) => section.rows.map((row) => row.id))).toEqual([
      ["taskListMode.inbox"],
      ["group", "sort"],
      ["status", "filter", "hide"],
      ["view", "taskInfo"],
    ]);
    const sort = resolvePullDownSubmenu(actions, ["sort"]);
    expect(buildPullDownMenuSections(sort?.subactions ?? []).map((sec) => [
      sec.title,
      sec.rows.map((row) => [row.id, row.state]),
    ])).toEqual([
      ["devices.list.menu.sortHeading", [["sort.priority", "on"], ["sort.recency", "off"], ["sort.created", "off"]]],
      ["devices.list.menu.projectOrderHeading", [["projectOrder.activity", "off"], ["projectOrder.custom", "on"]]],
    ]);
    const filter = resolvePullDownSubmenu(actions, ["filter"]);
    const filterSections = buildPullDownMenuSections(filter?.subactions ?? []);
    expect(filterSections.map((sec) => sec.rows.map((row) => row.id))).toEqual([
      ["filter.showTeammates"],
      ["filter.projects", "filter.vendor", "filter.lastActivity"],
      ["filter.reset"],
    ]);
    expect(filterSections[0]?.rows[0]?.state).toBe("off");
    const showingTeammates = buildHomeDisplayPullDownActions({
      ...displayInput,
      state: { ...displayInput.state, teammateFilter: "all" },
    });
    const enabledFilter = resolvePullDownSubmenu(showingTeammates, ["filter"]);
    const enabledSections = buildPullDownMenuSections(enabledFilter?.subactions ?? []);
    expect(enabledSections[0]?.rows[0]?.state).toBe("on");
    expect(enabledSections[0]?.rows.map((row) => row.id)).toEqual(["filter.showTeammates", "filter.teammates"]);
    const projects = resolvePullDownSubmenu(actions, ["filter", "filter.projects"]);
    expect(buildPullDownMenuSections(projects?.subactions ?? []).map((section) => section.rows.map((row) => row.id)))
      .toEqual([["filter.projects.all"], ["filter.project:dialogue", "filter.project:p1"]]);
  });

  it("wires the Android header to the same device picker as the iOS header", () => {
    const home = readSource("src/session/HomeSurface.tsx");
    const androidHeader = home.slice(
      home.indexOf("{nativeHomeHeader ? null : ("),
      home.indexOf("{searchOpen || !!searchQuery.trim()"),
    );
    expect(androidHeader).toContain("onPress={openDeviceMenu}");
    expect(androidHeader).toContain("actions={stableDisplayActions}");
    const iosHeader = home.slice(home.indexOf("<HomeNativeStackHeader"), home.indexOf("/>", home.indexOf("<HomeNativeStackHeader")));
    expect(iosHeader).toContain("onOpenDeviceMenu={openDeviceMenu}");
    expect(iosHeader).toContain("displayActions={stableDisplayActions}");
    expect(home).toContain("useStableValue(homeDisplayPullDownActions, pullDownActionsEqual)");
    const nativeHeader = readSource("src/platform/chrome/HomeNativeStackHeader.tsx");
    expect(nativeHeader).toContain("export const HomeNativeStackHeader = memo(");
    expect(nativeHeader).toContain('<Stack.Toolbar.Menu');
  });

  it("never offers Teammates as a scope: they are the home's own section", () => {
    const collections = [
      { id: "teammates", title: "Buddies", resourceKind: "bot", targets: [{ deviceId: "mac", deviceName: "Mac" }] },
      { id: "tools", title: "Tools", resourceKind: "tool", targets: [{ deviceId: "mac", deviceName: "Mac" }] },
    ];
    const offered = homeScopeCollections(collections, "teammates");
    expect(offered).toEqual([collections[1]]);
    const push = vi.fn();
    openHomeRemoteCollection(offered[0], push);
    expect(push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: "/resources/[collectionId]",
      params: expect.objectContaining({ collectionId: "tools", targets: JSON.stringify(collections[1].targets) }) }));
  });

  it("routes settings pickers through the pull-down on Android", () => {
    const settings = readSource("app/settings.tsx");
    const appearance = readSource("app/settings/appearance.tsx");
    expect(settings).not.toMatch(/Platform\.OS\s*===\s*['"]ios['"]/);
    expect(appearance).not.toMatch(/Platform\.OS\s*===\s*['"]ios['"]/);
    expect(appearance).toContain("onPress={usesNativePullDownMenu() ? () => undefined : openAppearancePicker}");
    expect(appearance.match(/<NativePullDownMenu/g)).toHaveLength(1);
    expect(settings).toContain("onPress={usesNativePullDownMenu() ? () => undefined : openLanguagePicker}");
    expect(settings).toContain("onPress={usesNativePullDownMenu() ? () => undefined : () => openClassicalPicker('script')}");
    expect(settings).toContain("onPress={usesNativePullDownMenu() ? () => undefined : () => openClassicalPicker('style')}");
    expect(settings.match(/<NativePullDownMenu/g)).toHaveLength(3);
  });
});
