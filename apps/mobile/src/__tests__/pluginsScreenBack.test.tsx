// @vitest-environment jsdom
import { element, fixture, marketItem, marketPage, marketWire, root, row, settle } from "./pluginsScreenHarness";
import { act, createElement, type Ref } from "react";
import { BackHandler } from "react-native";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import PluginsScreen from "@/plugins/PluginsScreen";
import * as detailView from "@/plugins/PluginDetailView";
import * as page from "@/plugins/PluginPage";
import * as readme from "@/plugins/PluginReadmePage";
import { goBackGuarded } from "@/utils/backGuard";

vi.mock("@/session/useMobileKeyboardState", () => ({ useMobileKeyboardState: () => ({ visible: false }) }));
vi.mock("@/plugins/PluginPermissionCard", () => ({ PluginPermissionCard: () => null }));

vi.mock("@/plugins/PluginNativeIntent", () => ({ PluginNativeIntent: () => null }));
vi.mock("@/plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("@/plugins/PluginModelPicker", () => ({ PluginModelPicker: () => null }));
vi.mock("react-native-webview", async () => {
  const { useImperativeHandle } = await import("react");
  return {
    default: ({ ref, ...props }: { ref: Ref<{ postMessage(message: string): void }> }) => {
      fixture.props.set("webview", props);
      useImperativeHandle(ref, () => ({ postMessage: (message) => {
        if (JSON.parse(message).type === "back") pageBack();
      } }));
      return <div data-testid="panel" />;
    },
  };
});

const pageBack = vi.fn();
const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>();
const byId = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const render = async (width: number) => {
  fixture.width = width;
  await act(async () => root.render(createElement(PluginsScreen)));
};
const systemBack = () => {
  let handled = false;
  act(() => {
    handled = [...listeners].reverse().some((listener) => listener({ type: "hardwareBackPress", timeStamp: 1 }));
  });
  return handled;
};

beforeEach(async () => {
  onTestFinished(() => { vi.restoreAllMocks(); });
  fixture.platform = "android";
  fixture.blocks = [{ id: "capabilities", data: { readme: true } }];
  vi.mocked(goBackGuarded).mockClear();
  pageBack.mockClear();
  listeners.clear();
  vi.spyOn(BackHandler, "addEventListener").mockImplementation((event, listener) => {
    if (event === "hardwareBackPress") listeners.add(listener);
    return { remove: () => { listeners.delete(listener); } };
  });
  const actual = await vi.importActual<typeof detailView>("@/plugins/PluginDetailView");
  vi.spyOn(detailView, "PluginDetailView").mockImplementation(actual.PluginDetailView);
  vi.spyOn(readme, "PluginReadmePage").mockImplementation(() => <div data-testid="readme" />);
});

async function openReadme(width: number) {
  await render(width);
  await act(async () => fixture.props.get("pressable.plugins.detailsFor").onPress());
  await act(async () => byId("plugins.readme")!.click());
  expect(byId("readme")).not.toBeNull();
}

it("returns from README to the selected plugin after widening, then lets the stack handle Back", async () => {
  await openReadme(620);
  await render(900);
  expect(systemBack()).toBe(true);
  expect(byId("readme")).toBeNull();
  expect(byId("plugins.detail")).not.toBeNull();
  expect(systemBack()).toBe(false);
  expect(goBackGuarded).not.toHaveBeenCalled();
  act(() => fixture.props.get("header").onBack());
  expect(goBackGuarded).toHaveBeenCalledOnce();
});

async function openPanel() {
  const plugin = row();
  plugin.item.actions.push({ id: "open:panel", label: "Panel" });
  fixture.read.mockResolvedValue({ ...plugin.item, blocks: fixture.blocks });
  let next = 0;
  fixture.invoke.mockImplementation(async (_link, _device, _id, action) =>
    action === "open:panel" ? { pageId: "page-" + ++next, surface: "panel", files: [] } : undefined);
  const actual = await vi.importActual<typeof page>("@/plugins/PluginPage");
  vi.spyOn(page, "PluginPage").mockImplementation(actual.PluginPage);
  await render(900);
  await act(async () => fixture.props.get("pressable.plugins.detailsFor").onPress());
  await act(async () => byId("plugins.openPlugin")!.click());
  expect(byId("panel")).not.toBeNull();
}

function navigation(pageId: string, canGoBack: boolean) {
  const data = JSON.stringify({ type: "navigation", pageId, canGoBack });
  act(() => fixture.props.get("webview").onMessage({ nativeEvent: { data } }));
}

it("leaves the tablet panel mounted and consults its current back registration only below details", async () => {
  await openPanel();
  const panel = byId("panel");
  navigation("page-1", true);
  await act(async () => fixture.props.get("header").right.props.onPress());
  await act(async () => byId("plugins.readme")!.click());
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).not.toBeNull();
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).toBeNull();
  expect(byId("panel")).toBe(panel);
  expect(pageBack).not.toHaveBeenCalled();
  expect(systemBack()).toBe(true);
  expect(pageBack).toHaveBeenCalledOnce();
  navigation("page-1", false);
  expect(systemBack()).toBe(false);
  expect(goBackGuarded).not.toHaveBeenCalled();
});

it("drops the previous document's nested Back on reopen before a new navigation message", async () => {
  await openPanel();
  navigation("page-1", true);
  act(() => fixture.props.get("webview").onError());
  const reopen = [...element.querySelectorAll("button")].find((button) => button.textContent === "plugins.reopen");
  await act(async () => reopen!.click());
  navigation("page-1", true);
  act(() => fixture.props.get("header").onBack());
  expect(goBackGuarded).toHaveBeenCalledOnce();
  expect(systemBack()).toBe(false);
  expect(pageBack).not.toHaveBeenCalled();
  navigation("page-2", true);
  expect(systemBack()).toBe(true);
  expect(pageBack).toHaveBeenCalledOnce();
});

it("does not steal Back from a newer drawer during reflow or an unfocused route", async () => {
  await openReadme(900);
  const drawer = BackHandler.addEventListener("hardwareBackPress", () => true);
  await render(620);
  expect(systemBack()).toBe(true);
  expect(byId("readme")).not.toBeNull();
  drawer.remove();
  fixture.focused = false;
  await render(900);
  expect(systemBack()).toBe(false);
  fixture.focused = true;
  await render(900);
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).not.toBeNull();
});

it("lets the tablet computer sheet dismiss without also closing README", async () => {
  await openReadme(768);
  const picker = [...element.querySelectorAll("button")].find((button) => button.textContent === "plugins.allComputers");
  await act(async () => picker!.click());
  expect(byId("plugins.computer.all")).not.toBeNull();
  await act(async () => fixture.props.get("sheet:plugins.computerPicker").onRequestClose());
  expect(byId("plugins.computer.all")).toBeNull();
  expect(byId("readme")).not.toBeNull();
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).not.toBeNull();
});

it("only consumes Back for a market detail when it replaces the compact directory", async () => {
  const item = marketItem("demo", "Demo");
  marketWire(({ actionId, input }) => {
    if (actionId === "management:market-detail") return { ...item, manifest: { schemaVersion: 3, id: "demo", name: "Demo", version: "1" } };
    if (input?.read === "capabilities") return { catalogPaging: true };
    return marketPage([item]);
  });
  await render(768);
  await act(async () => fixture.props.get("segment").onChange("market"));
  await settle();
  await act(async () => byId(`plugins.market.row.${item.pluginId}`)!.click());
  expect(byId("plugins.market.detail")).not.toBeNull();
  expect(systemBack()).toBe(false);
  await render(767);
  expect(systemBack()).toBe(true);
  expect(byId("plugins.market.detail")).toBeNull();
  expect(byId("plugins.market")).not.toBeNull();
  expect(systemBack()).toBe(false);
});

it("preserves compact Back from README to details to the list before yielding", async () => {
  await openReadme(390);
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).not.toBeNull();
  expect(systemBack()).toBe(true);
  expect(byId("plugins.detail")).toBeNull();
  expect(element.textContent).toContain("Demo");
  expect(systemBack()).toBe(false);
  expect(goBackGuarded).not.toHaveBeenCalled();
});

it("keeps the wide iOS header in charge of its detail", async () => {
  fixture.platform = "ios";
  await render(900);
  await act(async () => fixture.props.get("directory").onDetail(row()));
  await act(async () => byId("plugins.readme")!.click());
  expect(systemBack()).toBe(false);
  expect(byId("readme")).not.toBeNull();
  act(() => fixture.props.get("header").onBack());
  expect(byId("plugins.detail")).not.toBeNull();
});
