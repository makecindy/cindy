// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import scheduleUnsupportedReceipts from "../../../host/src/test-support/schedule-unsupported-receipts.json";
import zhCnPlugins from "@/i18n/locales/zh-CN/plugins.json";

const h = vi.hoisted(() => ({
  providers: [] as any[],
  catalogs: [] as any[],
  pluginEngines: [] as any[],
  remotePluginEngines: [] as any[],
  refreshLocal: vi.fn(),
  refreshRemote: vi.fn(),
  invoke: vi.fn(async () => ({ id: "schedule-1" })),
  picker: null as any,
  sheet: null as any,
  capabilities: { supportsScheduleAgentDeviceSelection: true } as any,
  getCapabilities: vi.fn(async (_agentKind?: string) => h.capabilities),
  ownerCurrent: true,
  translate: (key: string): string => key,
  alert: vi.fn(),
  inputs: {} as Record<string, any>,
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: h.alert },
  AppState: { currentState: "active" },
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 402, height: 874 }),
  ScrollView: "div",
  StyleSheet: { create: (v: unknown) => v },
  View: "div",
  Switch: ({ value, onValueChange }: any) => createElement("input", {
    type: "checkbox", checked: value, onChange: (e: any) => onValueChange(e.target.checked),
  }),
  Pressable: ({ onPress, disabled, children }: any) =>
    createElement("button", { onClick: onPress, disabled }, children),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: h.translate }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 62, bottom: 34, left: 0, right: 0 }),
}));
vi.mock("@/theme", () => ({
  fontWeight: {},
  lineHeight: {},
  radius: {},
  spacing: {},
  typeScale: {},
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => new Proxy({}, { get: () => ({}) }),
}));
vi.mock("@/components/AppText", () => ({
  Text: "span",
  TextInput: (p: any) => {
    h.inputs[p.accessibilityLabel] = p;
    return null;
  },
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ connectionEpoch: 1, invoke: h.invoke }),
}));
vi.mock("@/device-link/useDeviceProviders", () => ({
  useDeviceProviders: () => ({ providers: h.providers, ready: true }),
}));
const maker = { getCapabilities: (agentKind: string) => h.getCapabilities(agentKind) };
vi.mock("@/device-link/useMobileMakerTransport", () => ({
  useMobileMakerTransport: () => maker,
}));
vi.mock("@/auth/authOwnerGeneration", () => ({
  getMobileAuthOwner: () => ({ accountKey: "owner", accountId: "owner", generation: 1 }),
  isMobileAuthOwnerCurrent: () => h.ownerCurrent,
  subscribeMobileAuthOwner: () => () => undefined,
  subscribeMobileAuthOwnerSafe: () => () => {},
}));
vi.mock("@/session/useRemoteAgentCatalogs", () => ({
  useRemoteAgentCatalogs: () => h.catalogs,
}));
vi.mock("@/session/pluginEngines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/session/pluginEngines")>();
  return {
    ...actual,
    usePluginEngines: () => ({ engines: h.pluginEngines, refresh: h.refreshLocal }),
    useControlledRemotePluginEngines: () => ({ engines: h.remotePluginEngines, settled: true, refresh: h.refreshRemote }),
  };
});
vi.mock("@/session/SheetModal", () => ({ SheetModal: (p: any) => {
  h.sheet = p;
  return p.children;
} }));
vi.mock("@/session/ModelPickerSheet", () => ({
  ModelPickerSheet: (p: any) => {
    h.picker = p;
    return null;
  },
}));
import { PluginScheduleDraft } from "@/plugins/PluginScheduleDraft";
import { resetAgentCapabilitiesCache } from "@/session/agentCapabilitiesCache";

const intent = {
  id: "i1",
  pluginId: "p1",
  ghostName: "Plugin",
  kind: "schedule",
  name: "Daily",
  prompt: "Run",
  intervalMs: 3600000,
} as const;
const configuration = {
  agent: "codex",
  providerId: "remote-provider",
  modelId: "remote-model",
  effort: "high",
  fast: false,
};
const dailyIntent = { ...intent, intervalMs: undefined };
const checkIntent = { ...intent, preRunPlugin: { pluginId: "p1", onFailure: "allow" } } as const;
type DraftIntent = typeof intent | typeof dailyIntent | (typeof intent & { preRunPlugin: { pluginId: string; onFailure: 'allow' } });
let root: Root;
let host: HTMLDivElement;
const renderDraft = async (draftIntent: DraftIntent = intent, onClose: () => void = () => {}) => {
  await act(async () => {
    root.render(
      createElement(PluginScheduleDraft, {
        intent: draftIntent,
        deviceId: "host",
        onClose,
      }),
    );
  });
};
const clickButton = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  await act(async () => button?.click());
};
const typeInto = async (label: string, value: string) => {
  await act(async () => h.inputs[label].onChangeText(value));
};
const pressBack = async () => {
  await act(async () => h.sheet.onRequestClose());
};
const pickModel = async () => {
  await act(async () => {
    await h.picker.unified.onSelect(configuration, { deviceId: null });
  });
};
const clickCheck = async () => {
  await act(async () => (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
};
const alertButtons = () =>
  h.alert.mock.calls[h.alert.mock.calls.length - 1]?.[2] as Array<{ style?: string; onPress?: () => void }>;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  resetAgentCapabilitiesCache();
  h.providers = [{ id: "local", models: {} }];
  h.pluginEngines = [];
  h.remotePluginEngines = [];
  h.capabilities = { supportsScheduleAgentDeviceSelection: true };
  h.getCapabilities.mockReset();
  h.getCapabilities.mockImplementation(async () => h.capabilities);
  h.ownerCurrent = true;
  h.translate = (key) => key;
  h.catalogs = [
    {
      deviceId: "studio",
      name: "Studio",
      status: "ready",
      providers: [
        {
          id: "remote-provider",
          models: { codex: [{ id: "remote-model", name: "Remote Model" }] },
        },
      ],
    },
  ];
  h.invoke.mockClear();
  h.alert.mockClear();
  h.inputs = {};
  h.picker = null;
  h.sheet = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("lists remote catalogs and creates the schedule with the selected location", async () => {
  await renderDraft();
  expect(h.picker.unified.remote.catalogs).toBe(h.catalogs);
  expect(h.picker.unified.remote.hostDeviceId).toBe("host");
  await act(async () => {
    await h.picker.unified.onSelect(configuration, { deviceId: "studio" });
  });
  expect(h.picker.unified.remote.selectedDeviceId).toBe("studio");
  expect(host.textContent).toContain("Remote Model · Studio");
  await clickButton("plugins.saveConfiguration");
  const [, channel, [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(channel).toBe("maker:schedule:create");
  expect(input).toMatchObject({
    modelAgentDeviceId: "studio",
    modelAgentKind: "codex",
    model: "remote-model",
    providerId: "remote-provider",
    notify: { desktop: true, feishu: false },
  });
});

it.each([true, false])("uses the cloud notification default and fences a refused save (same owner: %s)", async sameOwner => {
  h.capabilities = { supportsScheduleDesktopNotification: false };
  h.invoke.mockImplementationOnce(async () => {
    h.ownerCurrent = sameOwner;
    throw new Error("[INVALID_PARAMS] The chosen folder does not exist");
  });
  await renderDraft();
  await act(async () => h.picker.unified.onSelect(configuration, { deviceId: null }));
  await clickButton("plugins.saveConfiguration");
  const [, , [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(input.notify).toMatchObject({ desktop: false, feishu: false });
  const refusal = "The chosen folder does not exist";
  const unconfirmed = "plugins.automationUnconfirmed";
  expect(host.textContent).toContain(sameOwner ? refusal : unconfirmed);
  expect(host.textContent).not.toContain(sameOwner ? unconfirmed : refusal);
});

it.each([
  ['desktop-notifications', 'automationDesktopNotificationUnsupported'],
  ['agent-location', 'automationRemoteAgentLocationUnsupported'],
  ['bound-model-selection', 'automationBoundModelSelectionUnsupported'],
] as const)('renders a definite Host %s refusal in the controller language', async (reason, translationKey) => {
  h.capabilities = { supportsScheduleDesktopNotification: false };
  const expected = zhCnPlugins[translationKey];
  h.translate = (key) => key === 'plugins.' + translationKey ? expected : key;
  h.invoke.mockRejectedValueOnce(new Error(scheduleUnsupportedReceipts[reason]));
  await renderDraft();
  await act(async () => h.picker.unified.onSelect(configuration, { deviceId: null }));
  await clickButton('plugins.saveConfiguration');
  expect(host.textContent).toContain(expected);
  expect(host.textContent).not.toContain('plugins.automationUnconfirmed');
  await clickButton('plugins.saveConfiguration');
  expect(h.invoke).toHaveBeenCalledTimes(2);
});

it.each([
  ["empty reason", "[INVALID_PARAMS]  "],
  ["other prefix", "[OTHER] The chosen folder does not exist"],
  ["long empty reason", `[INVALID_PARAMS]${"\t".repeat(250_000)}`],
] as const)("keeps an unconfirmed plugin draft for %s", async (_case, diagnostic) => {
  h.capabilities = { supportsScheduleDesktopNotification: false };
  h.invoke.mockRejectedValueOnce(new Error(diagnostic));
  await renderDraft();
  await act(async () => h.picker.unified.onSelect(configuration, { deviceId: null }));
  await clickButton("plugins.saveConfiguration");
  expect(host.textContent).toContain("plugins.automationUnconfirmed");
  expect(host.textContent).not.toContain("The chosen folder does not exist");
});

it("waits for each native modal to close before opening the next and keeps the draft", async () => {
  await renderDraft({ ...intent, preRunPlugin: { pluginId: 'p1', onFailure: 'allow' } });
  const check = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
  await act(async () => check.click());
  await clickButton('plugins.taskModel');
  expect(h.sheet.visible).toBe(false);
  expect(h.picker.visible).toBe(false);
  await act(async () => h.sheet.onClosed());
  expect(h.picker.visible).toBe(true);
  await act(async () => h.picker.unified.onSelect(configuration, { deviceId: 'studio' }));
  expect(h.picker.visible).toBe(false);
  expect(h.sheet.visible).toBe(false);
  await act(async () => h.picker.onClosed());
  expect(h.sheet.visible).toBe(true);
  expect(check.checked).toBe(false);
  await clickButton('plugins.saveConfiguration');
  const [, , [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(input.model).toBe('remote-model');
  expect(input.preRunPlugin).toBeUndefined();
});

it.each([true, false])('saves the visible pre-run check choice (%s) on the original computer', async enabled => {
  await renderDraft({ ...intent, preRunPlugin: { pluginId: 'p1', onFailure: 'allow' } });
  await act(async () => h.picker.unified.onSelect(configuration, { deviceId: 'studio' }));
  const check = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
  expect(check.checked).toBe(true);
  if (!enabled) await act(async () => check.click());
  await clickButton('plugins.saveConfiguration');
  const [deviceId, channel, [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(deviceId).toBe('host');
  expect(channel).toBe('maker:schedule:create');
  expect(input.preRunPlugin).toEqual(enabled ? { pluginId: 'p1', onFailure: 'allow' } : undefined);
});

it("clears the location when a local row is selected afterwards", async () => {
  await renderDraft();
  await act(async () => {
    await h.picker.unified.onSelect(configuration, { deviceId: "studio" });
  });
  await act(async () => {
    await h.picker.unified.onSelect(
      { ...configuration, providerId: "local", modelId: "local-model" },
      { deviceId: null },
    );
  });
  expect(h.picker.unified.remote.selectedDeviceId).toBeNull();
});

it("does not list remote rows for a computer without schedule location support", async () => {
  h.capabilities = { supportsScheduleAgentDeviceSelection: false };
  await renderDraft();
  expect(h.picker.unified.remote).toBeUndefined();
});

it("lists remote rows when the computer only has remote or shared providers", async () => {
  h.providers = [];
  await renderDraft();
  expect(h.picker.unified.remote.catalogs).toBe(h.catalogs);
});

it.each([
  { label: "Codex-only", registered: "codex", expectedCalls: ["claude-code", "codex"], deviceId: "host-codex-only" },
  { label: "Pi-only", registered: "pi", expectedCalls: ["claude-code", "codex", "pi"], deviceId: "host-pi-only" },
] as const)("falls back to $registered on a $label host for remote catalogs and notification support", async ({ registered, expectedCalls, deviceId }) => {
  h.getCapabilities.mockImplementation(async (agentKind?: string) => {
    if (agentKind !== registered) {
      throw new Error(`Agent '${agentKind}' is not registered`);
    }
    return {
      supportsScheduleAgentDeviceSelection: true,
      supportsScheduleDesktopNotification: false,
    };
  });
  await act(async () => {
    root.render(createElement(PluginScheduleDraft, { intent, deviceId, onClose: () => {} }));
  });
  expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(expectedCalls);
  expect(h.picker.unified.remote?.hostDeviceId).toBe(deviceId);
  await act(async () => {
    await h.picker.unified.onSelect(configuration, { deviceId: "studio" });
  });
  await clickButton("plugins.saveConfiguration");
  const [, channel, [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(channel).toBe("maker:schedule:create");
  expect(input).toMatchObject({
    modelAgentDeviceId: "studio",
    modelAgentKind: "codex",
    notify: { desktop: false, feishu: false },
  });
});

it("does not fall back to other engines when capability loading fails for a non-unregistered error", async () => {
  vi.useFakeTimers();
  h.getCapabilities.mockRejectedValue(
    Object.assign(new Error("[DEVICE_OFFLINE] offline"), { code: "DEVICE_OFFLINE" }),
  );
  try {
    await act(async () => {
      root.render(createElement(PluginScheduleDraft, { intent, deviceId: "host-offline", onClose: () => {} }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(h.getCapabilities.mock.calls.every(([kind]) => kind === "claude-code")).toBe(true);
    expect(h.picker.unified.remote).toBeUndefined();
    await pickModel();
    await clickButton("plugins.saveConfiguration");
    expect(h.invoke).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("disables remote catalogs and allows saving after all three builtin engines are unregistered", async () => {
  h.getCapabilities.mockImplementation(async (agentKind?: string) => {
    throw new Error(`Agent '${agentKind}' is not registered`);
  });
  await act(async () => {
    root.render(createElement(PluginScheduleDraft, { intent, deviceId: "host-none", onClose: () => {} }));
  });
  expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(["claude-code", "codex", "pi"]);
  expect(h.picker.unified.remote).toBeUndefined();
  await pickModel();
  await clickButton("plugins.saveConfiguration");
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it("selects local and remote plugin engines and submits acp schedule inputs", async () => {
  h.pluginEngines = [{
    key: "dsh:dsh",
    providerId: "acp-plugin:dsh:dsh",
    ghostId: "dsh",
    harnessId: "dsh",
    name: "DeepSeek Harness",
    availability: { state: "available" },
    models: [{ id: "deepseek-v4", displayName: "DeepSeek V4", efforts: ["high"] }],
    permissionModes: [{ id: "default", displayName: "Default" }],
    defaultPermissionMode: "default",
  }];
  h.remotePluginEngines = [{
    ...h.pluginEngines[0],
    deviceId: "studio",
    deviceName: "Studio",
  }];
  const draftIntent = { ...intent, preRunPlugin: { pluginId: "p1", onFailure: "allow" } } as const;
  await renderDraft(draftIntent);
  expect(h.picker.unified.pluginEngines.engines).toHaveLength(2);
  const firstOnOpen = h.picker.unified.pluginEngines.onOpen;
  await renderDraft(draftIntent);
  expect(h.picker.unified.pluginEngines.onOpen).toBe(firstOnOpen);
  await clickButton("plugins.taskModel");
  await act(async () => h.sheet.onClosed());
  expect(h.picker.visible).toBe(true);
  await act(async () => {
    await h.picker.unified.pluginEngines.onSelect({
      providerId: "acp-plugin:dsh:dsh",
      deviceId: "studio",
      modelId: "deepseek-v4",
      effort: "high",
    });
  });
  expect(h.picker.visible).toBe(false);
  expect(h.sheet.visible).toBe(false);
  await act(async () => h.picker.onClosed());
  expect(h.sheet.visible).toBe(true);
  expect(host.textContent).toContain("DeepSeek Harness · DeepSeek V4 · Studio");
  await clickButton("plugins.saveConfiguration");
  const [deviceId, channel, [input]] = h.invoke.mock.calls[0] as unknown as [string, string, [any]];
  expect(deviceId).toBe("host");
  expect(channel).toBe("maker:schedule:create");
  expect(input).toMatchObject({
    agentKind: "acp",
    modelAgentKind: "acp",
    modelAgentDeviceId: "studio",
    providerId: "acp-plugin:dsh:dsh",
    model: "deepseek-v4",
    effort: "high",
    fastMode: false,
    preRunPlugin: draftIntent.preRunPlugin,
  });
});

it("keeps the plugin engine options and agents references across re-renders until a source list changes", async () => {
  const pluginEngine = {
    key: "dsh:dsh",
    providerId: "acp-plugin:dsh:dsh",
    ghostId: "dsh",
    harnessId: "dsh",
    name: "DeepSeek Harness",
    availability: { state: "available" },
    models: [{ id: "deepseek-v4", displayName: "DeepSeek V4", efforts: ["high"] }],
    permissionModes: [{ id: "default", displayName: "Default" }],
    defaultPermissionMode: "default",
  };
  h.pluginEngines = [pluginEngine];
  h.remotePluginEngines = [{ ...pluginEngine, deviceId: "studio", deviceName: "Studio" }];
  await renderDraft();
  const options = h.picker.unified.pluginEngines;
  const agents = h.picker.unified.agents;
  expect(options.engines).toHaveLength(2);
  await renderDraft();
  expect(h.picker.unified.pluginEngines).toBe(options);
  expect(h.picker.unified.agents).toBe(agents);
  h.ownerCurrent = false;
  await renderDraft();
  expect(h.picker.unified.pluginEngines).toBe(options);
  await expect(h.picker.unified.pluginEngines.onSelect({
    providerId: "acp-plugin:dsh:dsh",
    deviceId: "studio",
    modelId: "deepseek-v4",
    effort: "high",
  })).rejects.toThrow("PLUGIN_DRAFT_CLOSED");
  h.ownerCurrent = true;
  h.remotePluginEngines = [];
  await renderDraft();
  expect(h.picker.unified.pluginEngines).not.toBe(options);
  expect(h.picker.unified.pluginEngines.engines).toHaveLength(1);
  expect(h.picker.unified.pluginEngines.onSelect).toBe(options.onSelect);
  expect(h.picker.unified.pluginEngines.onOpen).toBe(options.onOpen);
});

it("refreshes only local plugin engines when the picker opens", async () => {
  h.pluginEngines = [{
    key: "dsh:dsh",
    providerId: "acp-plugin:dsh:dsh",
    ghostId: "dsh",
    harnessId: "dsh",
    name: "DeepSeek Harness",
    availability: { state: "available" },
    models: [{ id: "deepseek-v4", displayName: "DeepSeek V4" }],
  }];
  await renderDraft();
  h.refreshLocal.mockClear();
  h.refreshRemote.mockClear();
  await act(async () => h.picker.unified.pluginEngines.onOpen());
  expect(h.refreshLocal).toHaveBeenCalledTimes(1);
  expect(h.refreshRemote).not.toHaveBeenCalled();
});

it("waits for picker onClosed before reopening the draft sheet after selecting a model group", async () => {
  const { resetHostModelGroupsCacheForTests } = await import("@/session/hostModelGroups");
  resetHostModelGroupsCacheForTests();
  const originalList = (maker as any).listModelGroups;
  const originalResolve = (maker as any).resolveModelGroup;
  (maker as any).listModelGroups = async () => ({
    routes: [{
      id: "g1",
      name: "Workhorse",
      strategy: "priority",
      candidates: [{ agentKind: "codex", providerId: "local", model: "gpt-6" }],
    }],
    sourceRoutes: [],
    expandedRoutes: [],
  });
  (maker as any).resolveModelGroup = async () => ({
    outcome: "routed",
    groupName: "Workhorse",
    modelName: "GPT-6",
    route: { agentKind: "codex", providerId: "local", model: "gpt-6", effort: "high", fastMode: false },
  });
  try {
    await renderDraft();
    await clickButton("plugins.taskModel");
    await act(async () => h.sheet.onClosed());
    await act(async () => {});
    expect(h.picker.visible).toBe(true);
    await act(async () => {
      await h.picker.unified.modelGroups.onSelect("g1");
    });
    expect(h.picker.visible).toBe(false);
    expect(h.sheet.visible).toBe(false);
    await act(async () => h.picker.onClosed());
    expect(h.sheet.visible).toBe(true);
  } finally {
    (maker as any).listModelGroups = originalList;
    (maker as any).resolveModelGroup = originalResolve;
    resetHostModelGroupsCacheForTests();
  }
});

it("closes an untouched plugin schedule draft on Android back without asking", async () => {
  const onClose = vi.fn();
  await renderDraft(intent, onClose);
  await pressBack();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(h.alert).not.toHaveBeenCalled();
});

it("asks before Android back discards a typed plugin schedule draft and closes only on discard", async () => {
  const onClose = vi.fn();
  const prompt = "Summarize yesterday's commits and post the digest";
  await renderDraft(intent, onClose);
  await typeInto("plugins.automationPrompt", prompt);
  await pressBack();
  expect(onClose).not.toHaveBeenCalled();
  expect(h.alert).toHaveBeenCalledTimes(1);
  expect(h.alert.mock.calls[0]?.slice(0, 2)).toEqual([
    "automations.form.unsavedTitle",
    "automations.form.unsavedBody",
  ]);
  const [keepEditing, discard] = alertButtons();
  expect(keepEditing?.style).toBe("cancel");
  expect(discard?.style).toBe("destructive");
  await act(async () => keepEditing?.onPress?.());
  expect(onClose).not.toHaveBeenCalled();
  await pressBack();
  expect(h.alert).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  expect(h.inputs["plugins.automationPrompt"].value).toBe(prompt);
  await act(async () => alertButtons()[1]?.onPress?.());
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("keeps the explicit Cancel button closing a typed plugin schedule draft without asking", async () => {
  const onClose = vi.fn();
  await renderDraft(intent, onClose);
  await typeInto("plugins.automationPrompt", "Run twice");
  await clickButton("plugins.cancel");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(h.alert).not.toHaveBeenCalled();
});

it("closes on Android back without asking once the plugin schedule draft matches the plugin page again", async () => {
  const onClose = vi.fn();
  await renderDraft(intent, onClose);
  await typeInto("plugins.automationPrompt", "Run twice");
  await typeInto("plugins.automationPrompt", intent.prompt);
  await pressBack();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(h.alert).not.toHaveBeenCalled();
});

it.each([
  ["name", intent, async () => typeInto("plugins.automationName", "Renamed")],
  ["prompt", intent, async () => typeInto("plugins.automationPrompt", "Run twice")],
  ["model", intent, pickModel],
  ["frequency", intent, async () => clickButton("plugins.frequency_daily")],
  ["time", dailyIntent, async () => typeInto("plugins.automationTime", "08:30")],
  ["interval", intent, async () => typeInto("plugins.automationInterval", "45")],
  ["timezone", intent, async () => typeInto("plugins.automationTimezone", "Europe/Paris")],
  ["pre-run check", checkIntent, clickCheck],
] as const)("asks before Android back discards a plugin schedule draft with a changed %s", async (_field, draftIntent, edit) => {
  const onClose = vi.fn();
  await renderDraft(draftIntent, onClose);
  await edit();
  await pressBack();
  expect(onClose).not.toHaveBeenCalled();
  expect(h.alert).toHaveBeenCalledTimes(1);
});

it.each([
  ["re-selecting the frequency", async () => clickButton("plugins.frequency_interval")],
  ["switching the frequency away and back", async () => {
    await clickButton("plugins.frequency_daily");
    await clickButton("plugins.frequency_interval");
  }],
] as const)("closes on Android back without asking after %s leaves the plugin schedule draft as it started", async (_interaction, edit) => {
  const onClose = vi.fn();
  await renderDraft(intent, onClose);
  await edit();
  await pressBack();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(h.alert).not.toHaveBeenCalled();
});

it("closes on Android back without asking once the plugin schedule draft has been sent", async () => {
  const onClose = vi.fn();
  h.invoke.mockRejectedValueOnce(new Error("boom"));
  await renderDraft(intent, onClose);
  await pickModel();
  await clickButton("plugins.saveConfiguration");
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("plugins.automationUnconfirmed");
  await pressBack();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(h.alert).not.toHaveBeenCalled();
});
