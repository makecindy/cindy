// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProviderView } from "@cindy/model-providers/registry";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  status: "online",
  statusByDevice: new Map<string, string>(),
  lastLinkDeviceIds: [] as (string | undefined)[],
  connectionEpoch: 1,
  app: "active",
  changed: new Set<(deviceId: string) => void>(),
  listeners: new Set<(state: string) => void>(),
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return h.app;
    },
    addEventListener: (_name: string, listener: (state: string) => void) => {
      h.listeners.add(listener);
      return { remove: () => h.listeners.delete(listener) };
    },
  },
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: (deviceId?: string) => {
    h.lastLinkDeviceIds.push(deviceId);
    return {
      ...h,
      status: (deviceId && h.statusByDevice.get(deviceId)) || h.status,
    };
  },
  subscribeRemoteSubscriptionAccountsChanged: (cb: (device: string) => void) => {
    h.changed.add(cb);
    return () => h.changed.delete(cb);
  },
}));
import { getMobileAuthOwner, setMobileAuthOwner } from "@/auth/authOwnerGeneration";
import type { MobilePluginEngine } from "@/session/pluginEngines";
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => null }));
import type { RemoteSession } from '@/session/types';
import { useSessionMixedBalance } from '@/session/useSessionMixedBalance';
import { mixedBalanceKeyOfSourceRoute, routeQuotaReadingKey } from '@/session/mobileMixedBalance';
import { useMixedBalanceSnapshot, useMobileMixedBalances } from '@/session/useMobileMixedBalances';
import { useMobileModelQuotas } from "@/session/useMobileModelQuotas";
import {
  activateModelQuotaScope,
  getCachedPluginEngineUsage,
  installModelQuotaStorage,
  MODEL_QUOTA_SWR_TTL_MS,
  resetMobileModelQuotaCacheForTests,
} from "@/session/mobileModelQuotaCache";
import {
  mobileWeeklyQuota,
  quotaCountdown,
} from "@/session/mobileModelRowPresentation";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const providers = [
  { id: "openai", connected: true, auth: { method: "oauth", native: "codex" } },
] as ProviderView[];
let root: Root;
let view: ReturnType<typeof useMobileModelQuotas>;
let renders: number;
function Probe({ sources = providers, remoteCatalogs = [], taskId, pluginEngines, visible = true }: {
  sources?: ProviderView[];
  remoteCatalogs?: { deviceId: string; providers: ProviderView[] }[];
  taskId?: string;
  pluginEngines?: MobilePluginEngine[];
  visible?: boolean;
}) {
  view = useMobileModelQuotas('["account","host"]', visible, sources, remoteCatalogs, taskId, pluginEngines);
  renders++;
  return null;
}
const window = (reset: number) => ({
  windowMinutes: 10080,
  usedPercent: 20,
  resetsAt: reset,
});
const reportingEngine = (key: string): MobilePluginEngine => ({
  key,
  providerId: `acp-plugin:${key}`,
  name: key,
  reportsUsage: true,
  availability: { state: "available" },
  models: [],
  permissionModes: [],
  defaultPermissionMode: "ask",
});
const pluginUsage = (remainingPercent: number) => ({
  updatedAt: 1_700_000_000_000,
  windows: [{ label: "Weekly", remainingPercent }],
});
const pluginUsageReads = () =>
  h.invoke.mock.calls.filter(([, channel]) => channel === "maker:get-plugin-engine-usage").length;
const setApp = async (state: string) => {
  await act(async () => {
    h.app = state;
    h.listeners.forEach((fn) => fn(h.app));
  });
};
beforeEach(() => {
  resetMobileModelQuotaCacheForTests();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  h.app = "active";
  h.status = "online";
  h.statusByDevice.clear();
  h.lastLinkDeviceIds = [];
  h.listeners.clear();
  h.changed.clear();
  renders = 0;
  h.invoke
    .mockReset()
    .mockResolvedValue({ providerId: "openai", configured: true, accounts: [{
      identity: "b@example.test", status: "ready", paused: false, running: 0, limit: 4,
      usage: { codex: { buckets: { codex: { secondary: window(4 * 86400) } } } },
    }] });
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  installModelQuotaStorage(undefined);
  vi.useRealTimers();
});
const mount = async (sources = providers) => {
  await act(async () => root.render(createElement(Probe, { sources })));
};
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
type PersistedPluginUsageRow = { usage: { windows: { remainingPercent: number }[] }; expiresAt: number };
const createQuotaStorage = () => {
  const entries = new Map<string, string>();
  const writes: { at: number; rows: PersistedPluginUsageRow[] }[] = [];
  return {
    writes,
    port: {
      getItem: async (key: string) => entries.get(key) ?? null,
      setItem: async (key: string, value: string) => {
        entries.set(key, value);
        writes.push({ at: Date.now(), rows: (JSON.parse(value) as { pluginUsage: PersistedPluginUsageRow[] }).pluginUsage });
      },
      removeItem: async (key: string) => {
        entries.delete(key);
      },
      getAllKeys: async () => [...entries.keys()],
    },
  };
};

it("keeps the same rendered snapshot while a days-long countdown is unchanged", async () => {
  await mount();
  const count = renders;
  const snapshot = view;
  await advance(10000);
  expect(renders).toBe(count);
  expect(view).toBe(snapshot);
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it("does not start quota work when no provider has a subscription", async () => {
  await mount([]);
  const count = renders;
  await advance(60000);
  expect(renders).toBe(count);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("updates and expires a model-specific countdown even while the generic quota stays stable", async () => {
  const generic = { secondary: window(4 * 86400) };
  h.invoke.mockResolvedValue({ providerId: "openai", configured: true, accounts: [{
    identity: "b@example.test", status: "ready", paused: false, running: 0, limit: 4,
    usage: { codex: { buckets: {
      codex: generic, special: { limitName: "special-model", secondary: window(2) },
    } } },
  }] });
  await mount();
  await advance(1000);
  const q = view.quotas.openai;
  const special = mobileWeeklyQuota(q.source, q.raw, view.now, "special-model");
  expect(quotaCountdown(special!.resetsAt!, view.now)).toBe("1s");
  await advance(1000);
  expect(
    mobileWeeklyQuota(q.source, q.raw, view.now, "special-model"),
  ).toBeNull();
  expect(view.quotas.openai.remaining).toBe(80);
});

it("stops clocks and polling while inactive, then refreshes on resume", async () => {
  await mount();
  act(() => {
    h.app = "inactive";
    h.listeners.forEach((fn) => fn(h.app));
  });
  const count = renders;
  await advance(60000);
  expect(renders).toBe(count);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => {
    h.app = "active";
    h.listeners.forEach((fn) => fn(h.app));
  });
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(view.now).toBe(60000);
});

it("keeps candidate identity and quota together and invalidates them on account changes", async () => {
  const account = (identity: string, paused: boolean, used: number) => ({
    identity, status: "ready", paused, running: 0, limit: 4,
    usage: { claude: { sevenDay: { utilization: used } } },
  });
  let accounts = [account("a@example.test", true, 66), account("b@example.test", false, 0)];
  h.invoke.mockImplementation(async () => ({ providerId: "anthropic", configured: true, accounts }));
  await mount([{ id: "anthropic", connected: true, auth: { method: "oauth", native: "claude" } } as ProviderView]);
  expect(view.quotas.anthropic.accountIdentity).toBe("b@example.test");
  expect(view.quotas.anthropic.remaining).toBe(100);
  accounts = accounts.map(a => ({ ...a, paused: true }));
  await act(async () => { h.changed.forEach(cb => cb("host")); });
  expect(view.quotas.anthropic.accountIdentity).toBeNull();
  expect(view.quotas.anthropic.remaining).toBeUndefined();
  h.invoke.mockRejectedValue(new Error("offline"));
  await advance(30000);
  expect(view.quotas.anthropic.accountIdentity).toBeNull();
});

it("keeps a recorded task account while previewing the same provider on another computer independently", async () => {
  const account = (id: string, identity: string, paused = false) => ({ id, identity, paused,
    status: "ready", running: 0, limit: 4, usage: { codex: { buckets: { codex: { secondary: window(86400) } } } } });
  h.invoke.mockImplementation(async (deviceId: string) => ({ providerId: "openai", configured: true,
    ...(deviceId === "host" ? { boundAccountId: "pinned" } : {}),
    accounts: deviceId === "host" ? [account("pinned", "bound@example.test", true), account("new", "candidate@example.test")]
      : [account("remote", "remote@example.test")],
  }));
  await act(async () => root.render(createElement(Probe, { taskId: "existing", remoteCatalogs: [{ deviceId: "other-host", providers }] })));
  expect(view.quotas.openai.accountIdentity).toBe("bound@example.test");
  expect(view.quotaOf("other-host", "openai").accountIdentity).toBe("remote@example.test");
  expect(h.invoke).toHaveBeenCalledWith("host", "maker:subscription-accounts", [{ action: "read", providerId: "openai", taskId: "existing" }]);
  expect(h.invoke).toHaveBeenCalledWith("other-host", "maker:subscription-accounts", [{ action: "read", providerId: "openai" }]);
});

it("does not mistake an old host's missing task binding for permission to use another account", async () => {
  await act(async () => root.render(createElement(Probe, { taskId: "existing" })));
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();
  h.invoke.mockImplementation(async (_device: string, channel: string) => channel === "maker:subscription-accounts"
    ? { providerId: "openai", configured: false, accounts: [] }
    : { account: { planType: "pro" }, rateLimits: { secondary: window(86400) } });
  await act(async () => { for (const listener of h.changed) listener("host"); });
  expect(view.quotas.openai.accountIdentity).toBeUndefined();
  expect(view.quotas.openai.remaining).toBe(80);
});

it('keeps separate pool quotas, excludes paused accounts, and expires each window', async () => {
  const account = (identity: string, used: number, paused = false, accountKey?: string) => ({ identity, accountKey,
    status: 'ready', paused, running: identity === 'busy' ? 4 : 0, limit: 4,
    usage: { codex: { buckets: { codex: { secondary: { ...window(15), usedPercent: used } } } } },
  });
  h.invoke.mockResolvedValue({ providerId: 'openai', configured: true,
    accounts: [account('busy',66,false,'verified-a'),account('ready',20,false,'verified-a'),account('paused',1,true)] });
  await mount();
  expect(view.quotas.openai.remaining).toBeUndefined();
  expect(view.quotas.openai.members?.map(member => [member.accountIdentity, member.remaining])).toEqual([['busy',34],['ready',80]]);
  expect(view.quotas.openai.members?.map(member => member.accountKey)).toEqual(['verified-a','verified-a']);
  await advance(16000);
  expect(view.quotas.openai.members?.map(member => member.remaining)).toEqual([undefined, undefined]);
});

it("retains the last successful quota after a transient pool read failure", async () => {
  await mount();
  h.invoke.mockRejectedValue(new Error("timeout"));
  await advance(30000);
  expect(view.quotas.openai.accountIdentity).toBe("b@example.test");
  expect(view.quotas.openai.remaining).toBe(80);
});

it.each([true, false])("uses legacy quota only for an explicitly absent pool channel (%s)", async (unsupported) => {
  h.invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === "maker:subscription-accounts") throw new Error(unsupported
      ? "[CHANNEL_NOT_ALLOWED] channel 'maker:subscription-accounts' not allowed remotely"
      : "[FORBIDDEN] access denied");
    return { account: { planType: "pro" }, rateLimits: { secondary: window(86400) } };
  });
  await mount();
  expect(view.quotas.openai.remaining).toBe(unsupported ? 80 : undefined);
  expect(h.invoke.mock.calls.some(call => call[1] === "maker:usage:codex-rate-limits")).toBe(unsupported);
});

it("updates the pool summary at the six-hour boundary without a network poll", async () => {
  h.invoke.mockResolvedValue({ providerId: 'openai', configured: true, accounts: [1,2].map(id => ({
    identity: `${id}@example.test`, status: 'ready', paused: false, running: 0, limit: 4,
    usage: { codex: { buckets: { codex: { secondary: window(6 * 3600 + 1) } } } },
  })) });
  await mount();
  await advance(1000);
  await advance(1000);
  expect(view.now).toBe(2000);
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it("reads an independent subscription's account pool, not the default login", async () => {
  h.invoke.mockResolvedValue({ providerId: 'openai-sub-second', kind: 'openai', configured: true, accounts: [{
    identity: 'second@example.test', status: 'ready', paused: false, running: 0, limit: 4,
    usage: { codex: { buckets: { codex: { secondary: window(4 * 86400) } } } },
  }] });
  await mount([{ ...providers[0], id: 'openai-sub-second', subscriptionAccountPool: 'openai' }]);
  expect(h.invoke).toHaveBeenCalledWith('host', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai-sub-second' }]);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(view.quotas['openai-sub-second']).toMatchObject({ accountIdentity: 'second@example.test', remaining: 80 });
});

it("skips synthetic sroute: providers when reading mobile model quotas", async () => {
  await mount([
    {
      ...providers[0],
      id: 'sroute:auto:openai',
      source: 'user',
      auth: { method: 'oauth', native: 'codex' },
      subscriptionPool: 'openai',
    },
  ]);
  expect(h.invoke).not.toHaveBeenCalled();
});

it("reads created subscriptionPool providers from pool only and never falls through to per-provider channels", async () => {
  const createdOpenAi = {
    id: 'openai-sub-pool',
    connected: true,
    auth: { method: 'oauth' },
    subscriptionPool: 'openai',
  } as ProviderView;
  const createdAnthropic = {
    id: 'anthropic-sub-pool',
    connected: true,
    auth: { method: 'oauth' },
    subscriptionPool: 'anthropic',
  } as ProviderView;
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel !== 'maker:subscription-accounts') throw new Error(`unexpected channel ${channel}`);
    const providerId = (args?.[0] as { providerId?: string } | undefined)?.providerId;
    if (providerId === 'openai-sub-pool') {
      return {
        providerId,
        kind: 'openai',
        configured: false,
        accounts: [],
      };
    }
    return {
      providerId,
      kind: 'anthropic',
      configured: true,
      accounts: [{
        identity: 'team-claude@example.test',
        status: 'ready',
        paused: false,
        running: 0,
        limit: 4,
        usage: { claude: { sevenDay: { utilization: 25, resetsAt: 4 * 86400 } } },
      }],
    };
  });
  await mount([createdOpenAi, createdAnthropic]);
  expect(h.invoke).toHaveBeenCalledWith('host', 'maker:subscription-accounts', [
    { action: 'read', providerId: 'openai-sub-pool' },
  ]);
  expect(h.invoke).toHaveBeenCalledWith('host', 'maker:subscription-accounts', [
    { action: 'read', providerId: 'anthropic-sub-pool' },
  ]);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(view.quotas['anthropic-sub-pool']).toMatchObject({
    accountIdentity: 'team-claude@example.test',
    remaining: 75,
  });
  expect(view.quotas['openai-sub-pool']).toBeUndefined();
});

it("reads usage for selectable reporting plugin engines through the shared usage channel", async () => {
  setMobileAuthOwner("plugin-quota-acct");
  const updatedAt = 1_700_000_000_000;
  let remainingPercent = 75;
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel === "maker:get-plugin-engine-usage" && args?.[0] === "dsh:dsh") {
      return { updatedAt, windows: [{ label: "Weekly", remainingPercent, resetsAt: updatedAt + 3_600_000 }] };
    }
    return null;
  });
  const engines: MobilePluginEngine[] = [
    {
      key: "dsh:dsh",
      providerId: "acp-plugin:dsh:dsh",
      name: "DeepSeek Harness",
      reportsUsage: true,
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
    {
      key: "off:cli",
      providerId: "acp-plugin:off:cli",
      name: "Silent CLI",
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
    {
      key: "down:cli",
      providerId: "acp-plugin:down:cli",
      name: "Down CLI",
      reportsUsage: true,
      availability: { state: "unavailable" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
  ];
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: engines }));
  });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.invoke).toHaveBeenCalledWith("host", "maker:get-plugin-engine-usage", ["dsh:dsh"]);
  expect(view.pluginEngineQuotas["acp-plugin:dsh:dsh"]).toMatchObject({
    updatedAt,
    windows: [{ label: "Weekly", remainingPercent: 75 }],
  });
  expect(view.pluginEngineQuotas["acp-plugin:off:cli"]).toBeUndefined();
  expect(view.pluginEngineQuotas["acp-plugin:down:cli"]).toBeUndefined();

  remainingPercent = 40;
  await advance(30_000);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(view.pluginEngineQuotas["acp-plugin:dsh:dsh"]).toMatchObject({ windows: [{ remainingPercent: 40 }] });

  await setApp("background");
  await advance(30_000);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  await advance(60_000);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  await setApp("active");
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(h.invoke).toHaveBeenLastCalledWith("host", "maker:get-plugin-engine-usage", ["dsh:dsh"]);
});

it("reuses a fresh plugin-engine usage entry after a short inactive round trip and keeps polling", async () => {
  setMobileAuthOwner("plugin-bounce-acct");
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(60) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("bounce:dsh")] }));
  });
  expect(pluginUsageReads()).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  await advance(10_000);
  await setApp("inactive");
  expect(vi.getTimerCount()).toBe(0);
  await setApp("active");
  expect(pluginUsageReads()).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  await advance(20_000);
  expect(pluginUsageReads()).toBe(1);
  await advance(10_000);
  expect(pluginUsageReads()).toBe(2);
});

it("renews the cached plugin-engine usage entry on an identical poll without republishing or rewriting storage", async () => {
  setMobileAuthOwner("plugin-same-acct");
  const { writes, port } = createQuotaStorage();
  installModelQuotaStorage(port);
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(50) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("same:dsh")] }));
  });
  const count = renders;
  const snapshot = view;
  expect(getCachedPluginEngineUsage("host", "same:dsh")?.fetchedAt).toBe(0);
  await advance(30_000);
  expect(pluginUsageReads()).toBe(2);
  expect(renders).toBe(count);
  expect(view).toBe(snapshot);
  expect(getCachedPluginEngineUsage("host", "same:dsh")).toMatchObject({
    fetchedAt: 30_000,
    expiresAt: 30_000 + MODEL_QUOTA_SWR_TTL_MS,
  });
  await advance(400);
  expect(writes).toHaveLength(1);
  expect(writes[0]?.at).toBe(400);
});

it("keeps a cached plugin-engine usage entry alive while identical polls revalidate it", async () => {
  setMobileAuthOwner("plugin-renew-acct");
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(50) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("renew:dsh")] }));
  });
  expect(getCachedPluginEngineUsage("host", "renew:dsh")?.usage).toEqual(pluginUsage(50));
  await advance(19 * 60_000);
  expect(pluginUsageReads()).toBe(39);
  await setApp("background");
  expect(vi.getTimerCount()).toBe(0);
  await advance(2 * 60_000);
  expect(pluginUsageReads()).toBe(39);
  expect(getCachedPluginEngineUsage("host", "renew:dsh")?.usage).toEqual(pluginUsage(50));
});

it("rewrites an unchanged plugin-engine usage entry to storage only once its persisted copy nears expiry", async () => {
  setMobileAuthOwner("plugin-persist-acct");
  const { writes, port } = createQuotaStorage();
  installModelQuotaStorage(port);
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(50) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("persist:dsh")] }));
  });
  const polls = 80;
  for (let poll = 0; poll < polls; poll++) await advance(30_000);
  await advance(400);
  expect(pluginUsageReads()).toBe(polls + 1);
  const persisted = writes.map(({ at, rows }) => ({ at, expiresAt: rows[0]!.expiresAt }));
  expect(persisted).toEqual([
    { at: 400, expiresAt: 1_200_000 },
    { at: 630_400, expiresAt: 1_830_000 },
    { at: 1_260_400, expiresAt: 2_460_000 },
    { at: 1_890_400, expiresAt: 3_090_000 },
  ]);
  for (const { at, expiresAt } of persisted) expect(expiresAt).toBeGreaterThan(at);
  expect(writes).toHaveLength(4);
  expect(writes.length * 10).toBeLessThan(polls + 1);
  await act(async () => {
    resetMobileModelQuotaCacheForTests();
    await activateModelQuotaScope(getMobileAuthOwner().accountKey, "official");
  });
  expect(getCachedPluginEngineUsage("host", "persist:dsh")).toMatchObject({
    fromDisk: true,
    expiresAt: 3_090_000,
    usage: { windows: [{ remainingPercent: 50 }] },
  });
});

it("publishes and persists a changed plugin-engine usage value on the poll that returns it", async () => {
  setMobileAuthOwner("plugin-change-acct");
  const { writes, port } = createQuotaStorage();
  installModelQuotaStorage(port);
  let remainingPercent = 50;
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(remainingPercent) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("change:dsh")] }));
  });
  const count = renders;
  const snapshot = view;
  remainingPercent = 20;
  await advance(30_000);
  expect(pluginUsageReads()).toBe(2);
  expect(renders).toBeGreaterThan(count);
  expect(view).not.toBe(snapshot);
  expect(view.pluginEngineQuotas["acp-plugin:change:dsh"]).toMatchObject({ windows: [{ remainingPercent: 20 }] });
  expect(getCachedPluginEngineUsage("host", "change:dsh")?.fetchedAt).toBe(30_000);
  await advance(400);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({
    at: 30_400,
    rows: [{ expiresAt: 30_000 + MODEL_QUOTA_SWR_TTL_MS, usage: { windows: [{ remainingPercent: 20 }] } }],
  });
});

it("does not start a plugin-engine usage read while the previous one is still in flight", async () => {
  setMobileAuthOwner("plugin-slow-acct");
  const usageReplies: Array<(value: unknown) => void> = [];
  h.invoke.mockImplementation((_device, channel) => {
    if (channel !== "maker:get-plugin-engine-usage") return Promise.resolve(null);
    return new Promise((resolve) => {
      usageReplies.push(resolve);
    });
  });
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("slow:dsh")] }));
  });
  expect(usageReplies).toHaveLength(1);
  await act(async () => {
    usageReplies.pop()!(pluginUsage(80));
  });
  expect(view.pluginEngineQuotas["acp-plugin:slow:dsh"]).toMatchObject({ windows: [{ remainingPercent: 80 }] });
  await advance(30_000);
  expect(usageReplies).toHaveLength(1);
  await advance(30_000);
  expect(usageReplies).toHaveLength(1);
  await act(async () => {
    usageReplies.pop()!(pluginUsage(30));
  });
  expect(view.pluginEngineQuotas["acp-plugin:slow:dsh"]).toMatchObject({ windows: [{ remainingPercent: 30 }] });
  await advance(30_000);
  expect(usageReplies).toHaveLength(1);
  await act(async () => {
    for (const reply of usageReplies.splice(0)) reply(pluginUsage(30));
  });
});

it("stops the plugin-engine usage poll and removes its app state listener on unmount", async () => {
  setMobileAuthOwner("plugin-unmount-acct");
  h.invoke.mockImplementation(async (_device, channel) =>
    channel === "maker:get-plugin-engine-usage" ? pluginUsage(70) : null);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [] }));
  });
  const listenersWithoutPoll = h.listeners.size;
  await act(async () => {
    root.render(createElement(Probe, { sources: [], pluginEngines: [reportingEngine("unmount:dsh")] }));
  });
  expect(pluginUsageReads()).toBe(1);
  expect(h.listeners.size).toBe(listenersWithoutPoll + 1);
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => {
    root.unmount();
  });
  expect(h.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  await setApp("active");
  await advance(90_000);
  expect(pluginUsageReads()).toBe(1);
});

it("advances display clock for plugin-only computers and refreshes now on reopen without extra reads", async () => {
  vi.useFakeTimers();
  const baseNow = new Date("2026-11-23T10:00:00.000Z").getTime();
  vi.setSystemTime(baseNow);
  setMobileAuthOwner("plugin-clock-acct");
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel === "maker:get-plugin-engine-usage" && args?.[0] === "clock:dsh") {
      return {
        updatedAt: baseNow,
        windows: [{ label: "Short", remainingPercent: 20, resetsAt: baseNow + 90_000 }],
      };
    }
    return null;
  });
  const engines: MobilePluginEngine[] = [
    {
      key: "clock:dsh",
      providerId: "acp-plugin:clock:dsh",
      name: "Clock Harness",
      reportsUsage: true,
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
  ];
  try {
    await act(async () => {
      root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: engines }));
    });
    expect(view.now).toBe(baseNow);
    expect(h.invoke).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(95_000);
    });
    expect(view.now).toBeGreaterThanOrEqual(baseNow + 90_000);
    expect(h.invoke).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(createElement(Probe, { sources: [], visible: false, pluginEngines: engines }));
    });
    const hiddenAt = view.now;
    await act(async () => {
      vi.advanceTimersByTime(3_600_000);
    });
    expect(view.now).toBe(hiddenAt);

    await act(async () => {
      root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: engines }));
    });
    expect(view.now).toBeGreaterThanOrEqual(hiddenAt + 3_600_000);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a stable empty pluginEngineQuotas reference and does not loop renders when no plugin reports usage", async () => {
  setMobileAuthOwner("no-plugin-acct");
  await act(async () => {
    root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: [] }));
  });
  const firstRef = view.pluginEngineQuotas;
  const countAfterMount = renders;
  vi.advanceTimersByTime(5);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: [] }));
  });
  expect(view.pluginEngineQuotas).toBe(firstRef);
  expect(renders).toBe(countAfterMount + 1);
  await act(async () => {
    vi.advanceTimersByTime(5_000);
  });
  expect(renders).toBe(countAfterMount + 1);
});

it("discovers reportsUsage directly for same-account remote plugin engines while keeping shares disabled", async () => {
  setMobileAuthOwner("remote-plugin-quota-acct");
  const updatedAt = 1_700_000_000_000;
  h.invoke.mockImplementation(async (device, channel, args) => {
    if (device === "studio-quota" && channel === "maker:list-plugin-engines") {
      return [
        {
          key: "dsh:dsh",
          providerId: "acp-plugin:dsh:dsh",
          name: "DeepSeek Harness",
          reportsUsage: true,
          availability: { state: "available" },
          models: [],
          permissionModes: [],
          defaultPermissionMode: "ask",
        },
        {
          key: "silent:cli",
          providerId: "acp-plugin:silent:cli",
          name: "Silent CLI",
          availability: { state: "available" },
          models: [],
          permissionModes: [],
          defaultPermissionMode: "ask",
        },
      ];
    }
    if (device === "studio-quota" && channel === "maker:get-plugin-engine-usage" && args?.[0] === "dsh:dsh") {
      return {
        updatedAt,
        windows: [{ label: "Weekly", remainingPercent: 64, resetsAt: updatedAt + 3_600_000 }],
      };
    }
    return null;
  });
  const remoteEngines: MobilePluginEngine[] = [
    {
      key: "dsh:dsh",
      providerId: "acp-plugin:dsh:dsh",
      deviceId: "studio-quota",
      deviceName: "Studio",
      name: "DeepSeek Harness",
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
    {
      key: "silent:cli",
      providerId: "acp-plugin:silent:cli",
      deviceId: "studio-quota",
      deviceName: "Studio",
      name: "Silent CLI",
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
    {
      key: "dsh:dsh",
      providerId: "acp-plugin:dsh:dsh",
      deviceId: "share:alice-1",
      deviceName: "Alice Share",
      name: "DeepSeek Harness",
      availability: { state: "available" },
      models: [],
      permissionModes: [],
      defaultPermissionMode: "ask",
    },
  ];
  await act(async () => {
    root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: remoteEngines }));
  });
  expect(h.invoke).toHaveBeenCalledWith("studio-quota", "maker:list-plugin-engines", []);
  expect(h.invoke).toHaveBeenCalledWith("studio-quota", "maker:get-plugin-engine-usage", ["dsh:dsh"]);
  expect(h.invoke.mock.calls.some(([device]) => device === "share:alice-1")).toBe(false);
  expect(h.invoke.mock.calls.some(([, channel, args]) => channel === "maker:get-plugin-engine-usage" && args?.[0] === "silent:cli")).toBe(false);
  expect(view.pluginEngineQuotas["studio-quota\nacp-plugin:dsh:dsh"]).toMatchObject({
    updatedAt,
    windows: [{ label: "Weekly", remainingPercent: 64 }],
  });
  expect(view.pluginEngineQuotas["share:alice-1\nacp-plugin:dsh:dsh"]).toBeUndefined();
});

it("passes deviceId to useDeviceLink so retained direct links read quotas while relay is offline and tolerates bad scope", async () => {
  h.status = "offline";
  h.statusByDevice.set("host", "online");
  await mount();
  expect(h.lastLinkDeviceIds).toContain("host");
  expect(h.invoke).toHaveBeenCalledWith(
    "host",
    "maker:subscription-accounts",
    [{ action: "read", providerId: "openai" }],
  );

  function BadScopeProbe() {
    view = useMobileModelQuotas("not-json", true, providers);
    return null;
  }
  await act(async () => {
    root.render(createElement(BadScopeProbe));
  });
  expect(view.poolsReady).toBe(true);
});

it('expires fallback quotas while open and stops local expiry work while hidden', async () => {
  const engine = 'acp-plugin:antigravity:agy';
  const share = 'share:abc';
  const key = routeQuotaReadingKey(share, engine, 'a', 'opus');
  const providerKey = routeQuotaReadingKey(share, engine);
  const otherKey = routeQuotaReadingKey(share, engine, 'b', 'gemini');
  h.invoke.mockResolvedValue({ trace: [
    { agentDeviceId: share, providerId: engine, accountId: 'a', model: 'opus', quota: { usedPercent: 100, resetAtMs: 1_000 } },
    { agentDeviceId: share, providerId: engine, accountId: 'a', model: 'opus', quota: { usedPercent: 40, resetAtMs: 2_000 } },
    { agentDeviceId: share, providerId: engine, accountId: 'b', model: 'gemini', quota: { usedPercent: 10 } },
    { providerId: 'anthropic', model: 'sonnet', quota: { usedPercent: 20, resetAtMs: 3_000 } },
  ] });
  let readings: ReadonlyMap<string, number> = new Map();
  function Fallback({ visible }: { visible: boolean }) {
    readings = useMixedBalanceSnapshot('host', ['route:opus'], visible, (_now, value) => ({ value, nextResetAtMs: null })) ?? new Map();
    return null;
  }
  await act(async () => root.render(createElement(Fallback, { visible: true })));
  expect([readings.get(key), readings.get(providerKey), readings.get(otherKey)]).toEqual([0, 0, 90]);
  await advance(1_000);
  expect([readings.get(key), readings.get(providerKey), readings.get(otherKey)]).toEqual([60, 60, 90]);
  await advance(1_000);
  expect([readings.get(key), readings.get(providerKey), readings.get(otherKey)]).toEqual([undefined, 90, 90]);
  expect(h.invoke).toHaveBeenCalledTimes(1);

  expect(vi.getTimerCount()).toBe(1);
  await act(async () => root.render(createElement(Fallback, { visible: false })));
  expect(readings.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  await advance(30_000);
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it('uses anonymous shared accounts from the host only until their reset, without reading the share directly', async () => {
  const shared = { providerId: 'openai', agentDeviceId: 'share:abc' };
  const payload = {
    groups: [],
    expandedRoutes: [{
      id: 'expanded:gpt', name: 'GPT', parent: { id: 'all', name: 'OpenAI' },
      candidates: [{ ...shared, agentKind: 'codex' as const, model: 'gpt-6' }],
    }],
    sourceRoutes: [{ id: 'all', name: 'OpenAI', sources: [{ providerId: 'openai' }, shared] }],
  };
  h.invoke.mockResolvedValue({
    trace: [{ ...shared, model: 'gpt-6', quota: { usedPercent: 100 } }],
    sharedQuotaAccounts: { [shared.agentDeviceId]: [80, 90].map((remainingPercent) => ({
      state: 'ready', windows: [{ kind: 'week', resetsAt: 1_000, remainingPercent }],
    })) },
  });
  let balance: ReturnType<typeof useSessionMixedBalance>;
  function Picker() {
    balance = useMobileMixedBalances({
      deviceId: 'host', visible: true, payload, localProviderIds: ['openai'], poolsReady: true,
      poolOf: (deviceId) => deviceId ? undefined : { accounts: [{ id: 'local', left: 10 }] },
      memberName: (_, name) => name, candidateName: (candidate) => candidate.model, accountName: String,
    }).get(mixedBalanceKeyOfSourceRoute('all')) ?? null;
    return null;
  }
  await act(async () => root.render(createElement(Picker)));
  expect(balance!).toMatchObject({ left: 60, pool: { measuredMemberCount: 3 } });
  await advance(1_000);
  expect(balance!).toMatchObject({ left: 10, pool: { measuredMemberCount: 1 } });
  expect(h.invoke.mock.calls.map(([device, channel]) => [device, channel])).toEqual([['host', 'model-groups:resolve']]);
});

it.each(['task menu', 'picker'] as const)('updates mixed balance windows in an open %s without new host reads', async (surface) => {
  const share = 'share:abc';
  const routeId = 'auto:anthropic';
  const pool = { providerId: 'anthropic', accounts: [
    { id: 'a', usage: { claude: {
      fiveHour: { utilization: 100, resetsAt: 1 },
      sevenDay: { utilization: 20, resetsAt: 10 },
      scoped: [{ modelId: 'claude-opus', utilization: 10, resetsAt: 2 }],
    } } },
    { id: 'b', usage: { claude: {
      fiveHour: { utilization: 40, resetsAt: 10 },
      sevenDay: { utilization: 40, resetsAt: 86_410 },
    } } },
  ] };
  const payload = {
    groups: [],
    expandedRoutes: [{
      id: 'expanded:opus', name: 'Opus', parent: { id: routeId, name: 'Claude' },
      candidates: [{ agentKind: 'cc' as const, providerId: 'anthropic', agentDeviceId: share, model: 'claude-opus' }],
    }],
    sourceRoutes: [{ id: routeId, name: 'Claude', sources: [
      { providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: share },
    ] }],
  };
  const session = { deviceLinkDeviceId: 'host', providerId: 'anthropic', model: 'claude-opus', agentKind: 'cc' } as RemoteSession;
  h.invoke.mockImplementation(async (_device, channel) => channel === 'maker:subscription-accounts' ? pool : { trace: [
    { providerId: 'anthropic', agentDeviceId: share, quota: { usedPercent: 20, resetAtMs: 3_000 } },
  ] });
  let balance: ReturnType<typeof useSessionMixedBalance>;
  const labels = { remoteProvider: (name: string) => name, account: String };
  const poolOf = (deviceId: string | null) => deviceId ? undefined : pool;
  function Task() {
    balance = useSessionMixedBalance(session, true, labels);
    return null;
  }
  function Picker() {
    balance = useMobileMixedBalances({
      deviceId: 'host', visible: true, payload, localProviderIds: ['anthropic'], poolsReady: true, poolOf,
      memberName: (_, name) => name, candidateName: (candidate) => candidate.model, accountName: String,
    }).get(mixedBalanceKeyOfSourceRoute(routeId)) ?? null;
    return null;
  }
  const isTask = surface === 'task menu';
  await act(async () => root.render(createElement(isTask ? Task : Picker)));
  expect(balance!).toMatchObject({ left: isTask ? 70 : 73, expiring: [{ resetsAt: 2 }] });
  expect(vi.getTimerCount()).toBe(1);
  expect(h.invoke.mock.calls.map(([, channel]) => channel)).toEqual([isTask ? 'maker:subscription-accounts' : 'model-groups:resolve']);
  await advance(1_000);
  expect(balance!).toMatchObject({ left: isTask ? 70 : 73, expiring: [{ resetsAt: 2 }] });
  await advance(1_000);
  expect(balance!).toMatchObject({ left: isTask ? 70 : 73, expiring: [{ resetsAt: 10 }] });
  await advance(1_000);
  expect(balance!.left).toBe(70);
  await advance(7_000);
  expect(balance!.expiring).toEqual([expect.objectContaining({ resetsAt: 86_410, level: 'warn' })]);
  await advance(18 * 3_600_000);
  expect(balance!.expiring).toEqual([expect.objectContaining({ resetsAt: 86_410, level: 'crit' })]);
  h.app = 'background';
  await act(async () => { for (const listener of h.listeners) listener(h.app); });
  expect(vi.getTimerCount()).toBe(0);
  await advance(6 * 3_600_000);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.app = 'active';
  await act(async () => { for (const listener of h.listeners) listener(h.app); });
  expect(balance!).toBeNull();
});

it('merges newly arriving remote catalogs incrementally without clearing existing quotas or head-of-line blocking', async () => {
  const gates = new Map<string, (value: unknown) => void>();
  const poolFor = (identity: string, usedPercent: number) => ({
    providerId: 'openai',
    configured: true,
    accounts: [{
      identity,
      status: 'ready',
      paused: false,
      running: 0,
      limit: 4,
      usage: { codex: { buckets: { codex: { secondary: { ...window(4 * 86400), usedPercent } } } } },
    }],
  });
  h.invoke.mockImplementation((deviceId: string) => {
    if (deviceId === 'host') return Promise.resolve(poolFor('host@example.test', 20));
    return new Promise((resolve) => {
      gates.set(deviceId, resolve);
    });
  });

  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: [] })));
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(view.quotas.openai.remaining).toBe(80);

  const remote1 = { deviceId: 'remote-1', providers };
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: [remote1] })));
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.invoke).toHaveBeenLastCalledWith('remote-1', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]);
  expect(view.quotas.openai.remaining).toBe(80);

  const remote2 = { deviceId: 'remote-2', providers };
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: [remote1, remote2] })));
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(h.invoke).toHaveBeenLastCalledWith('remote-2', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]);

  await act(async () => {
    gates.get('remote-1')!(poolFor('r1@example.test', 35));
    await Promise.resolve();
  });
  expect(view.quotas.openai.remaining).toBe(80);
  expect(view.quotaOf('remote-1', 'openai')?.remaining).toBe(65);
  expect(view.quotaOf('remote-2', 'openai')?.remaining).toBeUndefined();

  await act(async () => {
    gates.get('remote-2')!(poolFor('r2@example.test', 50));
    await Promise.resolve();
  });
  expect(view.quotaOf('remote-2', 'openai')?.remaining).toBe(50);
  expect(view.poolsReady).toBe(true);
});

it('caps cross-device quota RPC concurrency to 4 and short-circuits when hidden', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const pending: (() => void)[] = [];
  h.invoke.mockImplementation(() => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve) => {
      pending.push(() => {
        inFlight -= 1;
        resolve({
          providerId: 'openai',
          configured: true,
          accounts: [{
            identity: 'x@example.test',
            status: 'ready',
            paused: false,
            running: 0,
            limit: 4,
            usage: { codex: { buckets: { codex: { secondary: window(4 * 86400) } } } },
          }],
        });
      });
    });
  });

  const remoteCatalogs = Array.from({ length: 6 }, (_, i) => ({ deviceId: `dev-${i + 1}`, providers }));
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: false })));
  const hiddenSnap1 = view;
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: false })));
  expect(view).toBe(hiddenSnap1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);

  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(h.invoke).toHaveBeenCalledTimes(4);
  expect(maxInFlight).toBe(4);

  await act(async () => {
    pending.shift()!();
    await Promise.resolve();
  });
  expect(h.invoke).toHaveBeenCalledTimes(5);
  expect(maxInFlight).toBe(4);

  while (pending.length > 0) {
    await act(async () => {
      pending.shift()!();
      await Promise.resolve();
    });
  }
  expect(h.invoke).toHaveBeenCalledTimes(7);
  expect(maxInFlight).toBe(4);
});

it('isolates old in-flight requests across connectionEpoch reconnect and quick close-reopen without corrupting new batch concurrency or dedupe', async () => {
  type Deferred = { deviceId: string; resolve: (value: unknown) => void };
  const calls: Deferred[] = [];
  const poolFor = (identity: string, usedPercent: number) => ({
    providerId: 'openai',
    configured: true,
    accounts: [{
      identity,
      status: 'ready',
      paused: false,
      running: 0,
      limit: 4,
      usage: { codex: { buckets: { codex: { secondary: { ...window(4 * 86400), usedPercent } } } } },
    }],
  });
  h.invoke.mockImplementation((deviceId: string) => new Promise((resolve) => {
    calls.push({ deviceId, resolve });
  }));

  const remoteCatalogs = Array.from({ length: 4 }, (_, i) => ({ deviceId: `dev-${i + 1}`, providers }));
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  const batch1 = calls.splice(0, 4);

  h.connectionEpoch = 2;
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  const batch2 = calls.slice();

  await act(async () => {
    for (const req of batch1) req.resolve(poolFor('stale-batch1@example.test', 95));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(4);
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();

  const expanded = [...remoteCatalogs, { deviceId: 'dev-5', providers }];
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: true })));
  expect(calls).toHaveLength(4);

  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: false })));
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: true })));
  expect(calls).toHaveLength(8);
  const batch3 = calls.slice(4);

  await act(async () => {
    for (const req of batch2) req.resolve(poolFor('stale-batch2@example.test', 90));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(8);
  expect(view.quotas.openai.accountIdentity).toBeNull();

  await act(async () => {
    batch3[0].resolve(poolFor('fresh-batch3@example.test', 15));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(9);
  expect(view.quotas.openai.accountIdentity).toBe('fresh-batch3@example.test');
  expect(view.quotas.openai.remaining).toBe(85);
});

it('keeps actual unsettled wire RPC concurrency <= 4 across account-change bursts and spec replacements while isolating late completions', async () => {
  type Deferred = { deviceId: string; settle: (value: unknown) => void };
  const calls: Deferred[] = [];
  let unsettled = 0;
  let maxUnsettled = 0;
  const poolFor = (identity: string, usedPercent: number) => ({
    providerId: 'openai',
    configured: true,
    accounts: [{
      identity,
      status: 'ready',
      paused: false,
      running: 0,
      limit: 4,
      usage: { codex: { buckets: { codex: { secondary: { ...window(4 * 86400), usedPercent } } } } },
    }],
  });
  h.invoke.mockImplementation((deviceId: string) => {
    unsettled += 1;
    maxUnsettled = Math.max(maxUnsettled, unsettled);
    return new Promise((resolve) => {
      calls.push({
        deviceId,
        settle: (value: unknown) => {
          unsettled -= 1;
          resolve(value);
        },
      });
    });
  });

  const hostV1 = [{ id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' }, openAiAccount: { source: 'oauth', identity: 'v1@example.test' } }] as unknown as ProviderView[];
  const hostV2 = [{ id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' }, openAiAccount: { source: 'oauth', identity: 'v2@example.test' } }] as unknown as ProviderView[];
  const hostV3 = [{ id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' }, openAiAccount: { source: 'oauth', identity: 'v3@example.test' } }] as unknown as ProviderView[];
  const remoteCatalogs = Array.from({ length: 4 }, (_, i) => ({ deviceId: `dev-${i + 1}`, providers }));

  await act(async () => root.render(createElement(Probe, { sources: hostV1, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);
  const oldHostCall = calls.find((c) => c.deviceId === 'host')!;

  await act(async () => {
    for (const listener of h.changed) {
      listener('host');
      listener('host');
      listener('host');
    }
    await Promise.resolve();
  });
  expect(calls).toHaveLength(4);
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);

  await act(async () => root.render(createElement(Probe, { sources: hostV2, remoteCatalogs, visible: true })));
  await act(async () => root.render(createElement(Probe, { sources: hostV3, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);

  const dev1Call = calls.find((c) => c.deviceId === 'dev-1')!;
  await act(async () => {
    dev1Call.settle(poolFor('dev1@example.test', 10));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(5);
  expect(calls[4].deviceId).toBe('host');
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);

  await act(async () => {
    oldHostCall.settle(poolFor('stale-v1@example.test', 99));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(6);
  expect(calls[5].deviceId).toBe('dev-4');
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();

  await act(async () => root.render(createElement(Probe, {
    sources: hostV3,
    remoteCatalogs: [...remoteCatalogs, { deviceId: 'dev-5', providers }],
    visible: true,
  })));
  expect(calls).toHaveLength(6);
  expect(maxUnsettled).toBe(4);

  await act(async () => {
    calls[4].settle(poolFor('v3@example.test', 25));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(7);
  expect(calls[6].deviceId).toBe('dev-5');
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);
  expect(view.quotas.openai.accountIdentity).toBe('v3@example.test');
  expect(view.quotas.openai.remaining).toBe(75);
});

it('invalidates removed or replaced provider specs (identity/pool changes) while keeping untouched devices and rejecting late or failed reads', async () => {
  const deferredByCall: Array<{ deviceId: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const poolFor = (identity: string, usedPercent: number) => ({
    providerId: 'openai',
    configured: true,
    accounts: [{
      identity,
      status: 'ready',
      paused: false,
      running: 0,
      limit: 4,
      usage: { codex: { buckets: { codex: { secondary: { ...window(4 * 86400), usedPercent } } } } },
    }],
  });
  let mode: 'immediate' | 'defer' | 'reject-host' = 'immediate';
  h.invoke.mockImplementation((deviceId: string) => {
    if (mode === 'immediate') {
      return Promise.resolve(
        deviceId === 'host'
          ? poolFor('alice@old.test', 20)
          : poolFor(`${deviceId}@v1.test`, 30),
      );
    }
    if (mode === 'reject-host' && deviceId === 'host') {
      return Promise.reject(new Error('host-read-failed'));
    }
    return new Promise((resolve, reject) => {
      deferredByCall.push({ deviceId, resolve, reject });
    });
  });

  const hostAlice = [{ id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' }, openAiAccount: { source: 'oauth', identity: 'alice@old.test' } }] as unknown as ProviderView[];
  const hostBob = [{ id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' }, openAiAccount: { source: 'oauth', identity: 'bob@new.test' } }] as unknown as ProviderView[];
  const remoteOnline = [{ deviceId: 'remote-a', providers }];
  const remoteOffline = [{ deviceId: 'remote-a', providers, offline: true }];

  await act(async () => root.render(createElement(Probe, { sources: hostAlice, remoteCatalogs: remoteOnline })));
  expect(view.quotas.openai.accountIdentity).toBe('alice@old.test');
  expect(view.quotas.openai.remaining).toBe(80);
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBe('remote-a@v1.test');
  expect(view.quotaOf('remote-a', 'openai')?.remaining).toBe(70);
  expect(h.invoke).toHaveBeenCalledTimes(2);

  await act(async () => root.render(createElement(Probe, { sources: hostAlice, remoteCatalogs: remoteOffline })));
  expect(view.quotaOf('remote-a', 'openai')).toBeUndefined();
  expect(view.quotas.openai.accountIdentity).toBe('alice@old.test');

  mode = 'defer';
  await act(async () => root.render(createElement(Probe, { sources: hostAlice, remoteCatalogs: remoteOnline })));
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(deferredByCall).toHaveLength(1);
  expect(deferredByCall[0].deviceId).toBe('remote-a');
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBeNull();
  await act(async () => {
    deferredByCall.shift()!.resolve(poolFor('remote-a@v2.test', 40));
    await Promise.resolve();
  });
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBe('remote-a@v2.test');
  expect(view.quotaOf('remote-a', 'openai')?.remaining).toBe(60);

  await act(async () => {
    for (const listener of h.changed) listener('host');
    await Promise.resolve();
  });
  expect(deferredByCall).toHaveLength(1);
  const lateAliceRead = deferredByCall.shift()!;
  expect(lateAliceRead.deviceId).toBe('host');

  mode = 'reject-host';
  await act(async () => root.render(createElement(Probe, { sources: hostBob, remoteCatalogs: remoteOnline })));
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBe('remote-a@v2.test');
  expect(view.quotaOf('remote-a', 'openai')?.remaining).toBe(60);
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();
  expect(view.balancePoolOf(null, 'openai')).toBeUndefined();

  await act(async () => {
    lateAliceRead.resolve(poolFor('alice@old.test', 10));
    await Promise.resolve();
  });
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();
  expect(view.balancePoolOf(null, 'openai')).toBeUndefined();
});
