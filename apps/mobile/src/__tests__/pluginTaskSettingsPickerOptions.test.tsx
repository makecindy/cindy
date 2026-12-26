// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  picker: null as any,
  pluginEngines: [] as any[],
  remotePluginEngines: [] as any[],
  refreshLocal: vi.fn(),
  refreshRemote: vi.fn(),
  invoke: vi.fn(),
  pluginCalls: [] as { actionId: string; input: Record<string, unknown> }[],
  preferences: null as any,
  nextRevision: "r2",
  providers: [{ id: "local", name: "Local", connected: true, models: {} }],
  modelGroups: {
    routes: [{ id: "g1", name: "Workhorse", strategy: "priority", candidates: [{ agentKind: "codex", providerId: "local", model: "gpt-6" }] }],
    sourceRoutes: [],
    expandedRoutes: [],
  },
  maker: {
    getCapabilities: vi.fn(async () => ({ hasFastMode: false, availableModels: [], effortLevels: [], permissionModes: [], planModeSupported: false })),
    listPluginEngines: vi.fn(async (): Promise<any[]> => []),
    listModelGroups: vi.fn(async (): Promise<any> => null),
  },
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active" },
  Platform: { OS: "ios" },
  Pressable: ({ onPress, disabled, children }: any) =>
    createElement("button", { onClick: onPress, disabled }, children),
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  View: "div",
}));
vi.mock("react-i18next", () => {
  const translation = { t: (key: string) => key };
  return { useTranslation: () => translation };
});
vi.mock("lucide-react-native", () => ({ ChevronRight: () => null }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => createElement("span", null, children),
}));
vi.mock("@/theme", () => ({
  fontWeight: {},
  lineHeight: {},
  radius: {},
  spacing: {},
  typeScale: {},
  iconSize: {},
  iconStroke: {},
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("@/auth/authOwnerGeneration", () => ({
  getMobileAuthOwner: () => ({ accountKey: "owner", accountId: "owner", generation: 1 }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => undefined,
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ invoke: h.invoke, connectionEpoch: 1 }),
}));
vi.mock("@/device-link/useDeviceLinkActions", () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: () => {} }),
}));
vi.mock("@/device-link/useDeviceProviders", () => ({
  useDeviceProviders: () => ({ ready: true, providers: h.providers, loading: false }),
}));
vi.mock("@/device-link/useMobileMakerTransport", () => ({
  useMobileMakerTransport: () => h.maker,
}));
vi.mock("@/session/useRemoteAgentCatalogs", () => ({
  useRemoteAgentCatalogs: () => [],
}));
vi.mock("@/session/permissionPresentation", () => ({
  permissionPresentation: (mode: string) => ({ label: mode }),
}));
vi.mock("@/session/pluginEngines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/session/pluginEngines")>();
  return {
    ...actual,
    usePluginEngines: () => ({ engines: h.pluginEngines, refresh: h.refreshLocal }),
    useControlledRemotePluginEngines: () => ({ engines: h.remotePluginEngines, settled: true, refresh: h.refreshRemote }),
  };
});
vi.mock("@/session/ModelPickerSheet", () => ({
  ModelPickerSheet: (p: any) => {
    h.picker = p;
    return null;
  },
}));
vi.mock("@/plugins/pluginClient", () => ({
  invokePlugin: async (_invoke: unknown, _deviceId: string, _pluginId: string, actionId: string, input: Record<string, unknown> = {}) => {
    h.pluginCalls.push({ actionId, input });
    if (actionId === "task-settings:set") h.preferences = { ...h.preferences, revision: h.nextRevision };
    return h.preferences;
  },
}));
import { PluginTaskSettings } from "@/plugins/PluginTaskSettings";
import { resetHostModelGroupsCacheForTests } from "@/session/hostModelGroups";
import { resetAgentCapabilitiesCache } from "@/session/agentCapabilitiesCache";

const engine = (key: string, deviceId?: string) => ({
  key,
  providerId: `acp-plugin:${key}`,
  name: key,
  ...(deviceId ? { deviceId, deviceName: "Studio" } : {}),
  availability: { state: "available" },
  models: [{ id: "acp-m1", displayName: "ACP M1", efforts: ["low", "high"] }],
  permissionModes: [{ id: "ask", displayName: "Ask" }],
  defaultPermissionMode: "ask",
});
let root: Root;
let host: HTMLDivElement;
const settle = async () => {
  for (let turn = 0; turn < 6; turn += 1) {
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  }
};
const renderSettings = async () => {
  await act(async () => {
    root.render(createElement(PluginTaskSettings, { deviceId: "host", pluginId: "p1", holder: { name: "Demo", deviceId: "host", deviceName: "Host", pluginId: "p1" } }));
  });
  await settle();
};
const pressTaskModel = async () => {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent?.startsWith("plugins.taskModel"));
  await act(async () => button?.click());
  await settle();
};
const setCalls = () => h.pluginCalls.filter((call) => call.actionId === "task-settings:set");

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  resetAgentCapabilitiesCache();
  resetHostModelGroupsCacheForTests();
  h.picker = null;
  h.pluginCalls = [];
  h.nextRevision = "r2";
  h.pluginEngines = [engine("demo:acp")];
  h.remotePluginEngines = [engine("shared:acp", "studio")];
  h.preferences = {
    revision: "r1",
    config: { agentKind: "codex", providerId: "local", model: "gpt-6", effort: "high", fastMode: false, permissionMode: "ask" },
    permissionModes: [{ id: "ask", displayName: "Ask" }],
    defaultPermissionMode: "ask",
    remoteRoutes: true,
  };
  h.maker.getCapabilities.mockClear();
  h.maker.listModelGroups.mockReset().mockImplementation(async () => h.modelGroups);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("keeps the plugin engine options, model groups and agents references until an input changes, and saves with the latest revision", async () => {
  await renderSettings();
  await pressTaskModel();
  expect(h.picker.visible).toBe(true);
  const unified = h.picker.unified;
  expect(unified.pluginEngines.engines).toHaveLength(2);
  expect(unified.modelGroups.rows).toHaveLength(1);

  await renderSettings();

  expect(h.picker.unified.pluginEngines).toBe(unified.pluginEngines);
  expect(h.picker.unified.modelGroups).toBe(unified.modelGroups);
  expect(h.picker.unified.agents).toBe(unified.agents);

  await act(async () => { await unified.fallbackOption.onSelect(); });
  expect(setCalls().at(-1)?.input).toMatchObject({ expectedRevision: "r1", model: null });
  expect(h.picker.visible).toBe(false);
  await pressTaskModel();
  expect(h.picker.unified.pluginEngines).toBe(unified.pluginEngines);

  let accepted: boolean | undefined;
  await act(async () => { accepted = await unified.pluginEngines.onSelect({ providerId: "acp-plugin:demo:acp", modelId: "acp-m1" }); });
  expect(accepted).toBe(true);
  expect(setCalls().at(-1)?.input).toMatchObject({
    expectedRevision: "r2",
    model: { agentKind: "acp", model: "acp-m1", providerId: "acp-plugin:demo:acp", agentDeviceId: null, fastMode: false },
  });
  expect(h.picker.visible).toBe(false);

  h.pluginEngines = [...h.pluginEngines, engine("peer:acp")];
  await renderSettings();
  expect(h.picker.unified.pluginEngines).not.toBe(unified.pluginEngines);
  expect(h.picker.unified.pluginEngines.engines).toHaveLength(3);
  expect(h.picker.unified.pluginEngines.onOpen).toBe(unified.pluginEngines.onOpen);
});
