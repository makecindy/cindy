// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobilePluginEngine } from "@/session/pluginEngines";
import type { RemoteAgentCatalog } from "@/session/remoteAgentCatalogs";

const h = vi.hoisted(() => ({
  localEngines: [] as MobilePluginEngine[],
  remoteEngines: [] as MobilePluginEngine[],
  refreshLocal: vi.fn(),
  refreshRemote: vi.fn(),
  connectionEpoch: 1,
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ invoke: vi.fn(), connectionEpoch: h.connectionEpoch }),
}));
vi.mock("@/session/pluginEngines", () => ({
  usePluginEngines: () => ({ engines: h.localEngines, refresh: h.refreshLocal }),
  useControlledRemotePluginEngines: () => ({
    engines: h.remoteEngines,
    settled: true,
    refresh: h.refreshRemote,
  }),
}));
import { usePluginPickerEngines } from "@/plugins/usePluginPickerEngines";

const engine = (key: string) => ({
  key,
  providerId: `acp-plugin:${key}`,
  name: key,
}) as unknown as MobilePluginEngine;
const keysOf = (engines: readonly MobilePluginEngine[]) => engines.map((item) => item.key);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let view: ReturnType<typeof usePluginPickerEngines>;
let renders: number;
function Probe({
  allowRemote = true,
  remoteCatalogs = [],
}: {
  allowRemote?: boolean;
  remoteCatalogs?: RemoteAgentCatalog[];
}) {
  view = usePluginPickerEngines({
    maker: null,
    deviceId: "host",
    pickerOpen: true,
    activePlugin: false,
    activeDeviceId: null,
    allowRemote,
    pushRefreshActive: true,
    remoteCatalogs,
  });
  renders += 1;
  return null;
}
const mount = async (props: { allowRemote?: boolean } = {}) => {
  await act(async () => root.render(createElement(Probe, props)));
};

beforeEach(() => {
  h.localEngines = [engine("local")];
  h.remoteEngines = [engine("remote")];
  h.connectionEpoch = 1;
  renders = 0;
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
});

it("keeps the merged engines reference across re-renders while the source lists are unchanged", async () => {
  await mount();
  const engines = view.engines;
  expect(keysOf(engines)).toEqual(["local", "remote"]);
  expect(view.refresh).toBe(h.refreshLocal);
  await mount();
  expect(renders).toBe(2);
  expect(view.engines).toBe(engines);
  h.connectionEpoch += 1;
  await mount();
  expect(renders).toBe(3);
  expect(view.engines).toBe(engines);
});

it("hands out a new engines reference when a source list changes", async () => {
  await mount();
  const engines = view.engines;
  h.remoteEngines = [engine("remote"), engine("peer")];
  await mount();
  expect(view.engines).not.toBe(engines);
  expect(keysOf(view.engines)).toEqual(["local", "remote", "peer"]);
  const withPeer = view.engines;
  h.localEngines = [];
  await mount();
  expect(view.engines).not.toBe(withPeer);
  expect(keysOf(view.engines)).toEqual(["remote", "peer"]);
});

it("returns the local list itself while remote engines are not allowed", async () => {
  await mount({ allowRemote: false });
  expect(view.engines).toBe(h.localEngines);
  await mount({ allowRemote: false });
  expect(view.engines).toBe(h.localEngines);
  await mount();
  expect(view.engines).not.toBe(h.localEngines);
  expect(keysOf(view.engines)).toEqual(["local", "remote"]);
});
