vi.mock('@/session/useRemoteAgentCatalogs', () => ({ useRemoteAgentCatalogs: () => h.remoteCatalogs }));
// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  catalog: { providers: [] as any[], ready: true, modelVisibilityOverrides: {} as Record<string, boolean> },
  remoteCatalogs: [] as any[],
  pluginEngines: [] as any[],
  remotePluginEngines: [] as any[],
  refreshLocal: vi.fn(),
  refreshRemote: vi.fn(),
  device: vi.fn(),
  change: vi.fn(),
  picker: null as any,
  listModelGroups: null as null | (() => Promise<unknown>),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (v: unknown) => v },
  View: "div",
  Pressable: ({
    onPress,
    accessibilityRole,
    accessibilityLabel,
    style,
    ...p
  }: any) =>
    createElement("button", {
      ...p,
      onClick: onPress,
      "aria-label": accessibilityLabel,
    }),
  Switch: () => null,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("lucide-react-native", () =>
  Object.fromEntries(
    ["ChevronRight", "ChevronDown", "ChevronUp", "MinusCircle", "Plus", "ArrowUp"].map((key) => [
      key,
      () => null,
    ]),
  ),
);
vi.mock("@/theme", () => ({
  iconSize: {},
  spacing: {},
  typeScale: {},
  lineHeight: {},
  useTheme: () => ({ colors: {} }),
}));
vi.mock("@/components/AppText", () => ({ Text: "span" }));
vi.mock("@/platform/chrome/NativeSwitch", () => ({ NativeSwitch: () => null }));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ invoke: vi.fn(), connectionEpoch: 1 }),
}));
vi.mock("@/device-link/useDeviceProviders", () => ({
  useDeviceProviders: (id: string) => {
    h.device(id);
    return h.catalog;
  },
}));
vi.mock("@/device-link/useMobileMakerTransport", () => ({
  useMobileMakerTransport: () => (h.listModelGroups ? { listModelGroups: h.listModelGroups } : {}),
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ user: { id: "owner" } }),
}));
vi.mock("@/session/ModelPickerSheet", () => ({
  ModelPickerSheet: (p: any) => {
    h.picker = p;
    return null;
  },
}));
vi.mock("@/session/pluginEngines", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/session/pluginEngines")>();
  return {
    ...actual,
    usePluginEngines: () => ({ engines: h.pluginEngines, loading: false, refresh: h.refreshLocal }),
    useControlledRemotePluginEngines: () => ({ engines: h.remotePluginEngines, settled: true, refresh: h.refreshRemote }),
  };
});
import {
  CompanionModelChain,
  CompanionModelPicker,
  type CompanionModelRoute,
} from "@/session/CompanionModelChain";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const route = {
  harness: "codex" as const,
  model: "gpt-6",
  providerId: "openai:second",
  effort: "high",
  fastMode: true,
};
const provider = (id: string, identity: string) => ({
  id,
  name: "OpenAI",
  openAiAccount: { source: "oauth", identity },
  agents: ["codex"],
  models: {
    codex: [
      { id: "gpt-6", name: "GPT-6", contextWindow: 200000, efforts: ["high"] },
    ],
  },
  connected: true,
  routing: { codex: {} },
});
let root: Root;
let node: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  node = document.createElement("div");
  root = createRoot(node);
  h.catalog = {
    providers: [
      provider("openai", "first@example.com"),
      provider("openai:second", "second@example.com"),
    ],
    ready: true,
    modelVisibilityOverrides: {},
  };
  h.remoteCatalogs = [];
  h.pluginEngines = [];
  h.remotePluginEngines = [];
});
afterEach(() => {
  act(() => root.unmount());
});
async function render(device = "remote-mac", routes: CompanionModelRoute[] = [route]) {
  await act(async () =>
    root.render(
      createElement(CompanionModelChain, {
        deviceId: device,
        values: { modelChain: JSON.stringify(routes), followsDefault: false },
        onChange: h.change,
        onPick: () => {},
        disabled: false,
      }),
    ),
  );
}
it("shows the selected remote account and catalog model name without changing its route", async () => {
  await render();
  expect(h.device).toHaveBeenCalledWith("remote-mac");
  expect(node.textContent).toContain("OpenAI · second@example.com");
  expect(node.textContent).toContain("GPT-6");
  expect(node.textContent).not.toContain("first@example.com");
  expect(node.textContent).not.toContain("openai:second");
  expect(h.change).not.toHaveBeenCalled();
});
it("shows only the primary of a chain an older computer saved with backups", async () => {
  await render("remote-mac", [{ ...route, providerId: "openai" }, route]);
  expect(node.textContent).not.toContain("second@example.com");
  expect(node.textContent).not.toContain("devices.companionProfile.addModel");
  expect(node.querySelectorAll('[role="button"], button')).toHaveLength(1);
  expect(h.change).not.toHaveBeenCalled();
});
it("does not expose the previous device account while the new catalog is loading", async () => {
  await render();
  h.catalog = { ...h.catalog, ready: false };
  await render("other-mac");
  expect(node.textContent).not.toContain("second@example.com");
  expect(h.change).not.toHaveBeenCalled();
});
it("preserves a missing explicit source instead of naming another account with the same model", async () => {
  h.catalog.providers = [provider("openai", "first@example.com")];
  await render();
  expect(node.textContent).not.toContain("first@example.com");
  expect(h.change).not.toHaveBeenCalled();
});
it("uses the remote computer's modelVisibilityOverrides for a remote companion route", async () => {
  h.catalog.modelVisibilityOverrides = { "codex:openai:gpt-6": false };
  h.remoteCatalogs = [{
    deviceId: "studio-mac",
    name: "Studio Mac",
    status: "ready",
    providers: [provider("openai", "remote@example.com")],
    modelVisibilityOverrides: { "codex:openai:gpt-6": true },
  }];
  await render("host-mac", [{ ...route, providerId: null, agentDeviceId: "studio-mac" }]);
  expect(node.textContent).toContain("OpenAI · remote@example.com");
  expect(node.textContent).toContain("Studio Mac");
});
it("passes the full account, engine, effort and fast route back from the unified picker", async () => {
  const select = vi.fn(() => true);
  await act(async () =>
    root.render(
      createElement(CompanionModelPicker, {
        visible: true,
        deviceId: "remote-mac",
        onClose() {},
        onClosed() {},
        onSelect: select,
      }),
    ),
  );
  await h.picker.unified.onSelect({
    agent: "codex",
    modelId: "gpt-6",
    providerId: "openai:second",
    effort: "high",
    fast: true,
  });
  expect(select).toHaveBeenCalledWith({ ...route, agentDeviceId: null });
});

it('keeps the selected shared location in the complete route', async () => {
  const select = vi.fn(() => true);
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true, deviceId: 'remote-mac', onClose() {}, onClosed() {}, onSelect: select,
  })));
  await h.picker.unified.onSelect({ agent: 'codex', modelId: 'gpt-6', providerId: 'openai:second', effort: 'high', fast: true }, { deviceId: 'share:one' });
  expect(select).toHaveBeenCalledWith({ ...route, agentDeviceId: 'share:one' });
});

const hostGroup = { id: 'night', name: 'Night', strategy: 'order' as const, sources: 2,
  fallback: { harness: 'pi' as const, model: 'glm', providerId: 'xd' } };
it('shows a group entry by its group and lets the picker choose the host\'s groups', async () => {
  await act(async () => root.render(createElement(CompanionModelChain, {
    deviceId: 'remote-mac', values: { modelChain: JSON.stringify([{ ...route, modelGroup: 'night' }]), followsDefault: false },
    onChange: h.change, onPick: () => {}, disabled: false, modelGroups: [hostGroup],
  })));
  expect(node.textContent).toContain('Night');
  expect(node.textContent).toContain('models.modelGroups.sourceCount');
  expect(node.textContent).not.toContain('GPT-6');

  const select = vi.fn(() => true);
  const picker = (current?: typeof route) => act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true, deviceId: 'remote-mac', onClose() {}, onClosed() {}, onSelect: select, modelGroups: [hostGroup],
    ...(current ? { route: current } : {}),
  })));
  await picker({ ...route, modelGroup: 'night' } as typeof route);
  expect(h.picker.unified.modelGroups.rows).toEqual([expect.objectContaining({ id: 'night', title: 'Night', selected: true })]);
  await picker(route);
  h.picker.unified.modelGroups.onSelect('night');
  expect(select).toHaveBeenLastCalledWith({ ...route, modelGroup: 'night' });
  await picker();
  h.picker.unified.modelGroups.onSelect('night');
  expect(select).toHaveBeenLastCalledWith({ harness: 'pi', model: 'glm', providerId: 'xd', effort: '', fastMode: false, modelGroup: 'night' });
  await h.picker.unified.onSelect({ agent: 'codex', modelId: 'gpt-6', providerId: 'openai:second', effort: 'high', fast: true });
  expect(select).toHaveBeenLastCalledWith({ ...route, agentDeviceId: null });
});

it('renders plugin engine companion routes and selects plugin engines from the mobile picker', async () => {
  h.pluginEngines = [{
    key: 'dsh-acp:dsh',
    providerId: 'acp-plugin:dsh-acp:dsh',
    ghostId: 'dsh-acp',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['high'] }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  }];
  const acpRoute = {
    harness: 'acp',
    model: 'deepseek-v4',
    providerId: 'acp-plugin:dsh-acp:dsh',
    effort: 'high',
    fastMode: false,
  };
  await render('remote-mac', [acpRoute as any]);
  expect(node.textContent).toContain('DeepSeek V4');
  expect(node.textContent).toContain('DeepSeek Harness');

  const select = vi.fn(() => true);
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true,
    deviceId: 'remote-mac',
    route: acpRoute as any,
    onClose() {},
    onClosed() {},
    onSelect: select,
  })));
  expect(h.picker.unified.pluginEngines.active).toEqual({
    providerId: 'acp-plugin:dsh-acp:dsh',
    modelId: 'deepseek-v4',
    effort: 'high',
  });
  h.picker.unified.pluginEngines.onSelect({
    providerId: 'acp-plugin:dsh-acp:dsh',
    modelId: 'default',
  });
  expect(select).toHaveBeenCalledWith({
    agentDeviceId: null,
    harness: 'acp',
    model: 'default',
    providerId: 'acp-plugin:dsh-acp:dsh',
    effort: '',
    fastMode: false,
  });
});

it('renders and selects remote/shared plugin engine companion routes', async () => {
  h.remotePluginEngines = [{
    key: 'dsh-acp:dsh',
    providerId: 'acp-plugin:dsh-acp:dsh',
    ghostId: 'dsh-acp',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    deviceId: 'share:s1',
    deviceName: 'Alice Share',
    availability: { state: 'available' },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['high'] }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  }];
  const remoteAcpRoute = {
    harness: 'acp',
    model: 'deepseek-v4',
    providerId: 'acp-plugin:dsh-acp:dsh',
    agentDeviceId: 'share:s1',
    effort: 'high',
    fastMode: false,
  };
  await render('remote-mac', [remoteAcpRoute as any]);
  expect(node.textContent).toContain('DeepSeek V4');
  expect(node.textContent).toContain('DeepSeek Harness');
  expect(node.textContent).toContain('Alice Share');

  const select = vi.fn(() => true);
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true,
    deviceId: 'remote-mac',
    route: remoteAcpRoute as any,
    onClose() {},
    onClosed() {},
    onSelect: select,
  })));
  expect(h.picker.unified.pluginEngines.active).toEqual({
    providerId: 'acp-plugin:dsh-acp:dsh',
    deviceId: 'share:s1',
    modelId: 'deepseek-v4',
    effort: 'high',
  });
  h.picker.unified.pluginEngines.onSelect({
    providerId: 'acp-plugin:dsh-acp:dsh',
    deviceId: 'share:s1',
    modelId: 'deepseek-v4',
    effort: 'high',
  });
  expect(select).toHaveBeenCalledWith({
    agentDeviceId: 'share:s1',
    harness: 'acp',
    model: 'deepseek-v4',
    providerId: 'acp-plugin:dsh-acp:dsh',
    effort: 'high',
    fastMode: false,
  });

  const firstOnOpen = h.picker.unified.pluginEngines.onOpen;
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true,
    deviceId: 'remote-mac',
    route: remoteAcpRoute as any,
    modelGroups: [{
      id: 'smart',
      name: 'Smart Route',
      sources: 2,
      strategy: 'order',
      effort: 'high',
      fallback: { harness: 'codex', model: 'gpt-6', providerId: 'openai' },
    }],
    onClose() {},
    onClosed() {},
    onSelect: select,
  })));
  expect(h.picker.unified.pluginEngines.onOpen).toBe(firstOnOpen);

  select.mockClear();
  h.picker.unified.modelGroups.onSelect('smart');
  expect(select).toHaveBeenCalledWith({
    harness: 'codex',
    model: 'gpt-6',
    providerId: 'openai',
    effort: 'high',
    fastMode: false,
    modelGroup: 'smart',
  });
});

it('refreshes only local plugin engines when the picker opens', async () => {
  h.pluginEngines = [{
    key: 'dsh:dsh',
    providerId: 'acp-plugin:dsh:dsh',
    ghostId: 'dsh',
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    availability: { state: 'available' },
    models: [{ id: 'deepseek-v4', displayName: 'DeepSeek V4' }],
  }];
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true,
    deviceId: 'remote-mac',
    onClose() {},
    onClosed() {},
    onSelect: vi.fn(() => true),
  })));
  h.refreshLocal.mockClear();
  h.refreshRemote.mockClear();
  await act(async () => h.picker.unified.pluginEngines.onOpen());
  expect(h.refreshLocal).toHaveBeenCalledTimes(1);
  expect(h.refreshRemote).not.toHaveBeenCalled();
});

it('passes sourceRoutesPayload and attaches expanded source route in CompanionModelPicker and CompanionModelChain', async () => {
  const { setMobileAuthOwner, __testing: authOwnerTesting } = await import('@/auth/authOwnerGeneration');
  const { resetHostModelGroupsCacheForTests } = await import('@/session/hostModelGroups');
  setMobileAuthOwner('companion-sroute-owner');
  resetHostModelGroupsCacheForTests();
  h.listModelGroups = vi.fn(async () => ({
    routes: [],
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', sources: [{ providerId: 'openai:second' }] }],
    expandedRoutes: [{
      id: 'auto:openai:gpt-6',
      name: 'GPT-6',
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [{ agentKind: 'codex', providerId: 'openai:second', model: 'gpt-6' }],
    }],
  }));
  try {
    const select = vi.fn(() => true);
    await act(async () => root.render(createElement(CompanionModelPicker, {
      visible: true,
      deviceId: 'remote-mac',
      onClose() {},
      onClosed() {},
      onSelect: select,
    })));
    await act(async () => {});
    expect(h.picker.unified.modelGroups?.sourceRoutesPayload?.sourceRoutes).toHaveLength(1);
    await h.picker.unified.onSelect({
      agent: 'codex',
      modelId: 'gpt-6',
      providerId: 'openai:second',
      effort: 'high',
      fast: true,
    });
    h.picker.unified.modelGroups.onAttach('auto:openai:gpt-6');
    expect(select).toHaveBeenLastCalledWith({
      ...route,
      agentDeviceId: null,
      modelGroup: 'auto:openai:gpt-6',
    });

    await render('remote-mac', [{ ...route, modelGroup: 'auto:openai:gpt-6' } as any]);
    await act(async () => {});
    expect(node.textContent).toContain('GPT-6');
    expect(node.textContent).toContain('OpenAI');
  } finally {
    h.listModelGroups = null;
    resetHostModelGroupsCacheForTests();
    authOwnerTesting.reset();
  }
});

it('exposes follow-default fallbackOption and catalogDeviceLabel in CompanionModelPicker', async () => {
  const onFollowDefault = vi.fn(() => true);
  await act(async () => root.render(createElement(CompanionModelPicker, {
    visible: true,
    deviceId: 'remote-mac',
    deviceName: 'Studio Mac',
    route,
    followsDefault: true,
    defaultModelLabel: 'Sonnet 4.6',
    onFollowDefault,
    onClose() {},
    onClosed() {},
    onSelect: () => true,
  })));
  expect(h.picker.unified.catalogDeviceLabel).toBe('Studio Mac');
  expect(h.picker.unified.fallbackOption?.selected).toBe(true);
  expect(h.picker.unified.fallbackOption?.title).toBe('models.unified.followDefault');
  expect(h.picker.unified.fallbackOption?.subtitle).toBe('models.unified.currentlyUsing');
  await h.picker.unified.fallbackOption.onSelect();
  expect(onFollowDefault).toHaveBeenCalledOnce();
});

it('keeps CompanionModelPicker enabled when host catalog is unready but follow-default or remote catalogs exist', async () => {
  const prevCatalog = h.catalog;
  h.catalog = { providers: [], ready: false, modelVisibilityOverrides: {} };
  try {
    await act(async () => root.render(createElement(CompanionModelPicker, {
      visible: true,
      deviceId: 'remote-mac',
      deviceName: 'Studio Mac',
      route,
      followsDefault: false,
      onFollowDefault: () => true,
      onClose() {},
      onClosed() {},
      onSelect: () => true,
    })));
    expect(h.picker.disabled).toBe(false);
  } finally {
    h.catalog = prevCatalog;
  }
});
