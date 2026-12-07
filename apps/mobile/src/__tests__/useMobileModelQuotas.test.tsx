// @vitest-environment jsdom
// Unit: the real hook must not repaint model lists for unchanged countdowns,
// must expire model-specific buckets, and must suspend work when not active.
// Existing picker tests replace this hook, so they cannot cover its timers.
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
import { setMobileAuthOwner } from "@/auth/authOwnerGeneration";
import type { MobilePluginEngine } from "@/session/pluginEngines";
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => null }));
import type { RemoteSession } from '@/session/types';
import { useSessionMixedBalance } from '@/session/useSessionMixedBalance';
import { mixedBalanceKeyOfSourceRoute, routeQuotaReadingKey } from '@/session/mobileMixedBalance';
import { useMixedBalanceSnapshot, useMobileMixedBalances } from '@/session/useMobileMixedBalances';
import { useMobileModelQuotas } from "@/session/useMobileModelQuotas";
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
beforeEach(() => {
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

// Regression: the menu used account A's identity with account B's pooled quota.
// Real hook, fake transport: paused A + ready B, then pause B while menu stays open.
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
  // Explicitly unconfigured pools still use the legacy single-account reader,
  // even on an older peer with no task binding field (same rule as Desktop).
  h.invoke.mockImplementation(async (_device: string, channel: string) => channel === "maker:subscription-accounts"
    ? { providerId: "openai", configured: false, accounts: [] }
    : { account: { planType: "pro" }, rateLimits: { secondary: window(86400) } });
  await act(async () => { for (const listener of h.changed) listener("host"); });
  expect(view.quotas.openai.accountIdentity).toBeUndefined();
  expect(view.quotas.openai.remaining).toBe(80);
});

// User report: allocation ambiguity/busy capacity must not erase known quota.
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

// PR #9891 review / unit: successful data must survive a transient poll error;
// prior tests only rejected after the pool was already empty.
it("retains the last successful quota after a transient pool read failure", async () => {
  await mount();
  h.invoke.mockRejectedValue(new Error("timeout"));
  await advance(30000);
  expect(view.quotas.openai.accountIdentity).toBe("b@example.test");
  expect(view.quotas.openai.remaining).toBe(80);
});

// Old-host missing channel may degrade, while a permission/transport error may not.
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

// The compact pool header floors hours whereas the old detail countdown rounds up.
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

// Regression (unit): synthetic `sroute:` providers never own a per-provider usage or pool endpoint.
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

// Regression (unit): created subscription pool providers (production shape: oauth without auth.native)
// read their quota from maker:subscription-accounts and never fall through to per-provider usage channels.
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

// Unit: useMobileModelQuotas must read account usage for selectable plugin engines with
// reportsUsage=true and ignore engines that do not report usage or are unavailable.
it("reads usage for selectable reporting plugin engines through the shared usage channel", async () => {
  setMobileAuthOwner("plugin-quota-acct");
  const updatedAt = 1_700_000_000_000;
  h.invoke.mockImplementation(async (_device, channel, args) => {
    if (channel === "maker:get-plugin-engine-usage" && args?.[0] === "dsh:dsh") {
      return { updatedAt, windows: [{ label: "Weekly", remainingPercent: 75, resetsAt: updatedAt + 3_600_000 }] };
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
});

// Regression (#12247 review): on a computer with no built-in subscription sources, plugin engine
// windows must still drive the local display clock while visible and refresh `now` on reopen.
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
    expect(h.invoke).toHaveBeenCalledTimes(1);

    // Hide the picker for an hour: clock stops while hidden, then refreshes immediately on reopen.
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

// Regression (#12247 review P1): when no plugin engines report usage (or while loading),
// useMobilePluginEngineQuotas must return a stable empty reference so the visibility effect
// never triggers a render -> setNow -> render feedback loop.
it("keeps a stable empty pluginEngineQuotas reference and does not loop renders when no plugin reports usage", async () => {
  setMobileAuthOwner("no-plugin-acct");
  await act(async () => {
    root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: [] }));
  });
  const firstRef = view.pluginEngineQuotas;
  const countAfterMount = renders;
  // Advance time across several milliseconds and re-render with equivalent props: reference stays stable.
  vi.advanceTimersByTime(5);
  await act(async () => {
    root.render(createElement(Probe, { sources: [], visible: true, pluginEngines: [] }));
  });
  expect(view.pluginEngineQuotas).toBe(firstRef);
  expect(renders).toBe(countAfterMount + 1);
  // No pending timers or extra effect-driven renders.
  await act(async () => {
    vi.advanceTimersByTime(5_000);
  });
  expect(renders).toBe(countAfterMount + 1);
});

// Regression (#13331 review P2): maker:model-catalog:read strips reportsUsage from all remote
// plugin engines. Same-account remote computers must check their direct plugin-engine catalogue
// once and fetch usage directly when reportsUsage=true; shares must never be queried.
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
  // Remote entries come from maker:model-catalog:read with reportsUsage stripped.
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

// Real shared hook for the picker and the task menu. A covered reading must survive the
// shorter window's reset without another Device Link request or an unrelated UI update.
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

// Regression: the task's readable accounts need to expire even without fallback probes;
// the picker must use both sources' deadlines when a route combines those accounts with a share.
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
  // 2026-12-05 多号池规则：b (60%) 与分享 (80%) 仍可运行，不因单号 a 的 5h=0% 拉低整池；
  // Task 2 个本机号按周限 (80%, 60%) → 70%；Picker 3 个号 (80%, 60%, 80%) → 73%。
  expect(balance!).toMatchObject({ left: isTask ? 70 : 73, expiring: [{ resetsAt: 2 }] });
  expect(vi.getTimerCount()).toBe(1);
  expect(h.invoke.mock.calls.map(([, channel]) => channel)).toEqual([isTask ? 'maker:subscription-accounts' : 'model-groups:resolve']);
  await advance(1_000);
  // 1s 后账号 a 的 5h 过期，周限余量保持稳定 (70% / 73%)。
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

  // Remote device 1 arrives: only remote-1 is queried; host quota stays visible immediately.
  const remote1 = { deviceId: 'remote-1', providers };
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: [remote1] })));
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.invoke).toHaveBeenLastCalledWith('remote-1', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]);
  expect(view.quotas.openai.remaining).toBe(80);

  // Remote device 2 arrives while remote-1 is still pending: neither host nor remote-1 is re-queried.
  const remote2 = { deviceId: 'remote-2', providers };
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: [remote1, remote2] })));
  expect(h.invoke).toHaveBeenCalledTimes(3);
  expect(h.invoke).toHaveBeenLastCalledWith('remote-2', 'maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }]);

  // remote-1 resolves while remote-2 is still hanging: remote-1 renders immediately (no HOL blocking).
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
  // Hidden initially: zero RPCs, zero timers, stable reference across re-renders.
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: false })));
  const hiddenSnap1 = view;
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: false })));
  expect(view).toBe(hiddenSnap1);
  expect(h.invoke).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);

  // Open: 7 total devices (host + 6 remotes), capped at 4 in-flight at once.
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(h.invoke).toHaveBeenCalledTimes(4);
  expect(maxInFlight).toBe(4);

  // Resolving 1 pumps the 5th immediately.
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
  // Batch 1: 5 total devices -> 4 in flight, 1 queued.
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  const batch1 = calls.splice(0, 4);

  // Reconnect (connectionEpoch bumps) while all 4 requests from batch 1 are still pending.
  h.connectionEpoch = 2;
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  const batch2 = calls.slice();

  // Settle all 4 stale batch-1 requests: must NOT write stale state, must NOT decrement batch-2 running,
  // and must NOT launch batch-2's 5th queued device early.
  await act(async () => {
    for (const req of batch1) req.resolve(poolFor('stale-batch1@example.test', 95));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(4);
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();

  // Re-trigger incremental sync with an added 6th device: batch 2 still has 4 active in-flight slots,
  // so neither the 5th nor 6th starts early and none of batch-2's in-flight keys are duplicated.
  const expanded = [...remoteCatalogs, { deviceId: 'dev-5', providers }];
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: true })));
  expect(calls).toHaveLength(4);

  // Quick close -> reopen while batch 2 is still in flight creates a fresh batch 3.
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: false })));
  await act(async () => root.render(createElement(Probe, { sources: providers, remoteCatalogs: expanded, visible: true })));
  expect(calls).toHaveLength(8);
  const batch3 = calls.slice(4);

  // Late batch-2 settlements must not corrupt batch 3's concurrency cap or write stale data.
  await act(async () => {
    for (const req of batch2) req.resolve(poolFor('stale-batch2@example.test', 90));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(8);
  expect(view.quotas.openai.accountIdentity).toBeNull();

  // Completing one batch-3 request pumps exactly one queued item (from 4 -> 5 in batch 3) and updates state.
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

  // Burst of account-change notifications while all 4 wire RPCs are still unsettled:
  // must NOT launch a 5th concurrent RPC and must dedupe repeated notifications in queue.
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

  // Rapid spec replacements on host while all 4 wire RPCs remain unsettled:
  // still <= 4 concurrent wire RPCs, and queued host entry coalesces to latest spec (hostV3).
  await act(async () => root.render(createElement(Probe, { sources: hostV2, remoteCatalogs, visible: true })));
  await act(async () => root.render(createElement(Probe, { sources: hostV3, remoteCatalogs, visible: true })));
  expect(calls).toHaveLength(4);
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);

  // When dev-1 settles first, the freed real wire slot dispatches exactly ONE prioritized
  // replacement for host (hostV3, ahead of queued dev-4) while oldHostCall is still hanging.
  const dev1Call = calls.find((c) => c.deviceId === 'dev-1')!;
  await act(async () => {
    dev1Call.settle(poolFor('dev1@example.test', 10));
    await Promise.resolve();
  });
  expect(calls).toHaveLength(5);
  expect(calls[4].deviceId).toBe('host');
  expect(unsettled).toBe(4);
  expect(maxUnsettled).toBe(4);

  // Now oldHostCall settles late while replacement hostV3 (calls[4]) is still in flight:
  // stale response is discarded, calls[4]'s inFlightByKey is preserved (not duplicated on re-sync),
  // and only oldHostCall's own wire slot is freed to pump queued dev-4.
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

  // Adding another remote while 4 wire RPCs (including replacement hostV3) are still unsettled
  // must NOT duplicate host or exceed cap 4.
  await act(async () => root.render(createElement(Probe, {
    sources: hostV3,
    remoteCatalogs: [...remoteCatalogs, { deviceId: 'dev-5', providers }],
    visible: true,
  })));
  expect(calls).toHaveLength(6);
  expect(maxUnsettled).toBe(4);

  // Settle the replacement hostV3 RPC: state updates cleanly and pumps queued dev-5.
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

  // Initial load: both host (alice) and remote-a resolve.
  await act(async () => root.render(createElement(Probe, { sources: hostAlice, remoteCatalogs: remoteOnline })));
  expect(view.quotas.openai.accountIdentity).toBe('alice@old.test');
  expect(view.quotas.openai.remaining).toBe(80);
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBe('remote-a@v1.test');
  expect(view.quotaOf('remote-a', 'openai')?.remaining).toBe(70);
  expect(h.invoke).toHaveBeenCalledTimes(2);

  // Remove remote-a (offline): remote-a quota disappears immediately, host stays intact.
  await act(async () => root.render(createElement(Probe, { sources: hostAlice, remoteCatalogs: remoteOffline })));
  expect(view.quotaOf('remote-a', 'openai')).toBeUndefined();
  expect(view.quotas.openai.accountIdentity).toBe('alice@old.test');

  // Re-add remote-a: must trigger a fresh fetch (never reuse stale pre-offline value) while host is NOT re-fetched.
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

  // Start a deferred read for hostAlice (simulating in-flight poll) then replace host provider with hostBob whose read fails.
  await act(async () => {
    for (const listener of h.changed) listener('host');
    await Promise.resolve();
  });
  expect(deferredByCall).toHaveLength(1);
  const lateAliceRead = deferredByCall.shift()!;
  expect(lateAliceRead.deviceId).toBe('host');

  mode = 'reject-host';
  await act(async () => root.render(createElement(Probe, { sources: hostBob, remoteCatalogs: remoteOnline })));
  // Untouched remote-a stays intact and is not re-queried.
  expect(view.quotaOf('remote-a', 'openai')?.accountIdentity).toBe('remote-a@v2.test');
  expect(view.quotaOf('remote-a', 'openai')?.remaining).toBe(60);
  // Even though hostBob's read failed, host must NOT keep stale alice identity/quota or pool balance.
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();
  expect(view.balancePoolOf(null, 'openai')).toBeUndefined();

  // Late response from old hostAlice read arrives after hostBob replaced it: must be discarded.
  await act(async () => {
    lateAliceRead.resolve(poolFor('alice@old.test', 10));
    await Promise.resolve();
  });
  expect(view.quotas.openai.accountIdentity).toBeNull();
  expect(view.quotas.openai.remaining).toBeUndefined();
  expect(view.balancePoolOf(null, 'openai')).toBeUndefined();
});
