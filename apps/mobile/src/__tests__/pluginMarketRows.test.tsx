// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ renders: new Map<string, number>() }));

vi.mock("react-native", async () => {
  const React = await import("react");
  const view = ({ children, testID }: any) =>
    React.createElement("div", { "data-testid": testID }, children);
  return {
    ActivityIndicator: view,
    Pressable: (p: any) =>
      React.createElement(
        "button",
        { onClick: p.onPress, disabled: p.disabled, "data-testid": p.testID },
        p.children,
      ),
    StyleSheet: { create: (s: any) => s },
    View: view,
    useWindowDimensions: () => ({ width: 390, height: 800 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("lucide-react-native", () => ({ ChevronDown: () => null }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => createElement("span", null, children),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (factory: any) => factory(tokens.lightColors),
  };
});
vi.mock("@/session/SheetModal", () => ({
  SheetModal: (p: any) => (p.visible === false ? null : p.children),
}));
vi.mock("@/session/SheetSurface", () => ({ SheetSurface: (p: any) => p.children }));
vi.mock("@/session/NewTaskSelectionRow", () => ({ NewTaskSelectionRow: () => null }));
vi.mock("@/plugins/PluginNotice", () => ({
  PluginNotice: (p: any) => createElement("div", { "data-testid": p.testID }, p.title),
}));
vi.mock("@/plugins/PluginMarketCategoryTags", () => ({ PluginMarketCategoryTags: () => null }));
vi.mock("@/plugins/PluginMarketIcon", () => ({
  PluginMarketIcon: (p: any) => {
    probe.renders.set(p.item.pluginId, (probe.renders.get(p.item.pluginId) ?? 0) + 1);
    return createElement("span", { "data-testid": "icon." + p.item.pluginId });
  },
}));

import { PluginMarketSection } from "@/plugins/PluginMarketSection";
import type { PluginMarketModel } from "@/plugins/usePluginMarket";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const marketItem = (ghostId: string, name: string) => ({
  pluginId: `market/${ghostId}`, ghostId, namespace: null, name, description: "Demo description", author: "Cindy", publisherKind: "official",
  scope: "public", organizationId: null, defaultInstall: false, releaseId: `${ghostId}@1`, version: "1", publishedAt: "",
  icon: null, installState: "not-installed", enabled: null, sourceType: "server", sourceMarketName: null,
});
const itemA = marketItem("alpha", "Alpha");
const itemB = marketItem("beta", "Beta");
const itemC = marketItem("gamma", "Gamma");
const items = [itemA, itemB, itemC];
const states = new Map<string, { kind: string }>();
const install = vi.fn();
const openDetail = vi.fn();
const checkResult = vi.fn();
const marketModel = () => ({
  target: { deviceId: "mac", deviceName: "Mac" },
  targets: [{ deviceId: "mac", deviceName: "Mac" }],
  selectDevice: vi.fn(),
  filters: [{ value: "official" }],
  filter: "official",
  setFilter: vi.fn(),
  installBusy: false,
  status: "ready",
  searching: false,
  total: 3,
  showCategories: false,
  notices: { stale: false, unavailable: false, organizationKey: undefined, unavailableCustomSources: [] },
  items,
  rowState: (item: { pluginId: string }) => states.get(item.pluginId) ?? { kind: "idle" },
  online: true,
  canInstall: true,
  install,
  openDetail,
  checkResult,
  hasMore: false,
  loadingMore: false,
  refreshing: false,
  loadMore: vi.fn(),
  refresh: vi.fn(),
} as unknown as PluginMarketModel);

describe("PluginMarketSection market rows", () => {
  let root: Root | null = null;
  let element: HTMLDivElement;
  const renderMarket = async (market: PluginMarketModel) => {
    await act(async () =>
      root!.render(createElement(PluginMarketSection, { market, onConnectComputer: () => undefined })));
  };
  beforeEach(async () => {
    probe.renders.clear();
    states.clear();
    install.mockClear();
    openDetail.mockClear();
    checkResult.mockClear();
    element = document.createElement("div");
    root = createRoot(element);
    await renderMarket(marketModel());
  });
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
  });
  const control = (testID: string) => {
    const button = element.querySelector(`[data-testid="${testID}"]`) as HTMLButtonElement;
    expect(button).toBeDefined();
    return button;
  };

  it("re-renders only the row whose state changed when the market object updates", async () => {
    expect([...probe.renders.values()]).toEqual([1, 1, 1]);
    for (const id of [itemA.pluginId, itemB.pluginId, itemC.pluginId]) probe.renders.set(id, 0);
    states.set(itemB.pluginId, { kind: "installing" });
    await renderMarket({ ...marketModel(), install: vi.fn(), openDetail: vi.fn(), checkResult: vi.fn() });
    expect([...probe.renders.values()]).toEqual([0, 1, 0]);
  });

  it("still dispatches row press and install through the market callbacks", async () => {
    await act(async () => control("plugins.market.row.market/beta").click());
    expect(openDetail).toHaveBeenCalledTimes(1);
    expect(openDetail).toHaveBeenCalledWith(itemB);
    states.set(itemC.pluginId, { kind: "unknown" });
    await renderMarket(marketModel());
    await act(async () => control("plugins.market.install.market/gamma").click());
    expect(checkResult).toHaveBeenCalledTimes(1);
    expect(checkResult).toHaveBeenCalledWith(itemC);
    states.set(itemC.pluginId, { kind: "idle" });
    await renderMarket(marketModel());
    await act(async () => control("plugins.market.install.market/gamma").click());
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(itemC);
  });
});
