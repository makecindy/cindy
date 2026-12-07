// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  push: null as null | ((device: string) => void),
  view: null as any,
  lastLinkDeviceId: undefined as string | undefined,
  statusByDevice: new Map<string, string>(),
  context: {
    connectionEpoch: 1,
    status: "online",
    recoveringDeviceIds: new Set<string>(),
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
  },
}));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: (deviceId?: string) => {
    h.lastLinkDeviceId = deviceId;
    return {
      ...h.context,
      status: (deviceId && h.statusByDevice.get(deviceId)) || h.context.status,
      invoke: h.invoke,
    };
  },
  subscribeRemoteFavoritesChanged: (fn: any) => {
    h.push = fn;
    return () => {
      h.push = null;
    };
  },
}));
import { unresponsiveDevicesStore } from "@/device-link/unresponsiveDevicesStore";
import {
  useRemoteMobileFavorites,
  mobileFavorite,
  mobileFavoriteMutation,
  __resetRemoteMobileFavoritesCacheForTest,
} from "@/session/useRemoteMobileFavorites";
const item = {
  uid: "fav-1",
  providerId: "account",
  modelId: "model",
  agent: "cc" as const,
  effort: "high",
};
function Probe({ device = "a" }: { device?: string }) {
  h.view = useRemoteMobileFavorites(JSON.stringify(["user", device]), true);
  return null;
}
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  h.invoke.mockReset().mockResolvedValue([item]);
  h.context.status = "online";
  h.context.recoveringDeviceIds.clear();
  h.statusByDevice.clear();
  h.lastLinkDeviceId = undefined;
  unresponsiveDevicesStore.clearAll();
  __resetRemoteMobileFavoritesCacheForTest();
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));
it.each(['peer', 'unresponsive'])('retains favorites and refreshes after %s recovery without a relay reconnect', async kind => {
  await act(async () => root.render(createElement(Probe, {})));
  h.invoke.mockRejectedValueOnce(new Error('temporarily offline'));
  await act(async () => h.push?.('a'));
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);
  if (kind === 'peer') {
    h.context.recoveringDeviceIds.add('a');
    await act(async () => root.render(createElement(Probe, {})));
  } else {
    await act(async () => unresponsiveDevicesStore.markUnresponsive('a'));
  }
  const calls = h.invoke.mock.calls.length;
  h.invoke.mockResolvedValue([{ ...item, effort: 'low' }]);
  if (kind === 'peer') {
    h.context.recoveringDeviceIds.delete('a');
    await act(async () => root.render(createElement(Probe, {})));
  } else {
    await act(async () => unresponsiveDevicesStore.clearUnresponsive('a'));
  }
  expect(h.invoke).toHaveBeenCalledTimes(calls + 1);
  expect(h.view.items[0].effort).toBe('low');
  expect(h.view.error).toBeNull();
});
// 回归:任务页 / 新建页每次挂载选择器都从空列表开始，等读回来「收藏」才出现。
// 重新挂载时先显示上次读到的收藏，后台读到新的再替换。
it("a freshly mounted picker shows the last favorites while the fresh read is in flight", async () => {
  await act(async () => root.render(createElement(Probe, {})));
  act(() => root.unmount());
  root = createRoot(document.createElement("div"));
  let resolve!: (v: unknown) => void;
  h.invoke.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
  await act(async () => root.render(createElement(Probe, {})));
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);
  await act(async () => resolve([{ ...item, effort: "low" }]));
  expect(h.view.items[0].effort).toBe("low");
});
it("maps engine spelling and treats unchanged field order as no operation", () => {
  const mobile = mobileFavorite(item);
  expect(mobile.agent).toBe("claude-code");
  expect(
    mobileFavoriteMutation(
      [item],
      [
        {
          agent: mobile.agent,
          modelId: mobile.modelId,
          providerId: mobile.providerId,
          effort: "high",
          fast: false,
          uid: "fav-1",
        },
      ],
    ),
  ).toBeNull();
  expect(
    mobileFavoriteMutation([item], [{ ...mobile, fast: true }]),
  ).toMatchObject({
    kind: "update",
    expected: item,
    item: { agent: "cc", fast: true },
  });
  expect(mobileFavoriteMutation([item], [])).toEqual({
    kind: "remove",
    expected: item,
  });
});
// 回归：保存或编辑 ultrafast 收藏时，写入必须带原档位。收成 true 后星标对不上，再点会再加一条。
it("preserves ultrafast when a favorite is saved or edited", () => {
  const stored = { ...item, fast: "ultrafast" as const };
  const mobile = mobileFavorite(stored);
  expect(mobileFavoriteMutation([], [{ ...mobile, uid: "draft" }])).toMatchObject({
    kind: "add",
    item: { agent: "cc", effort: "high", fast: "ultrafast" },
  });
  expect(mobileFavoriteMutation([stored], [{ ...mobile, effort: "low" }])).toMatchObject({
    kind: "update",
    expected: stored,
    item: { agent: "cc", effort: "low", fast: "ultrafast" },
  });
});
it("reads only the controlled computer and reloads on its invalidation", async () => {
  await act(async () => root.render(createElement(Probe, {})));
  expect(h.invoke).toHaveBeenCalledWith("a", "maker:model-favorites:get", []);
  expect(h.view.items).toEqual([mobileFavorite(item)]);
  await act(async () => h.push?.("b"));
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.invoke.mockResolvedValue([]);
  await act(async () => h.push?.("a"));
  expect(h.view.items).toEqual([]);
});
it("discards a late snapshot when the target changes", async () => {
  let resolve!: (v: unknown) => void;
  h.invoke.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  await act(async () => root.render(createElement(Probe, {})));
  h.invoke.mockResolvedValue([{ ...item, providerId: "other" }]);
  await act(async () => root.render(createElement(Probe, { device: "b" })));
  await act(async () => resolve([item]));
  expect(h.view.items[0].providerId).toBe("other");
});
it("writes a single mutation and re-reads after confirmed save", async () => {
  await act(async () => root.render(createElement(Probe, {})));
  h.invoke.mockImplementation(async (_device, channel) =>
    channel.endsWith(":apply") ? [] : [],
  );
  await act(async () => h.view.save([]));
  expect(h.invoke).toHaveBeenCalledWith("a", "maker:model-favorites:apply", [
    { kind: "remove", expected: item },
  ]);
  expect(h.view.items).toEqual([]);
});
it("old hosts do not fall back to local favorites or claim successful saves", async () => {
  h.invoke.mockRejectedValue(new Error("CHANNEL_NOT_ALLOWED"));
  await act(async () => root.render(createElement(Probe, {})));
  expect(h.view.items).toEqual([]);
  expect(h.view.error).toBeTruthy();
  expect(h.view.ready).toBe(false);
  await expect(h.view.save([])).resolves.toBeUndefined();
  await expect(h.view.save([mobileFavorite(item)])).rejects.toThrow(
    "not ready",
  );
});

it("passes deviceId to useDeviceLink so retained direct links work while relay is offline and tolerates malformed scope", async () => {
  h.context.status = "offline";
  h.statusByDevice.set("a", "online");
  await act(async () => root.render(createElement(Probe, { device: "a" })));
  expect(h.lastLinkDeviceId).toBe("a");
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);

  function BadScopeProbe() {
    h.view = useRemoteMobileFavorites("{bad-json", true);
    return null;
  }
  await act(async () => root.render(createElement(BadScopeProbe)));
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);
});

it("commits apply result when follow-up refresh fails, rejects if apply omits snapshot, and clears stale error on binding change", async () => {
  await act(async () => root.render(createElement(Probe, { device: "a" })));
  const updated = { ...item, effort: "low" };
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel.endsWith(":apply")) return [updated];
    throw new Error("transient refresh failure");
  });
  await act(async () => h.view.save([{ ...mobileFavorite(item), effort: "low" }]));
  expect(h.view.items[0].effort).toBe("low");

  // If host apply response does not contain a parseable list and follow-up refresh fails, save must reject.
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel.endsWith(":apply")) return undefined;
    throw new Error("refresh down");
  });
  await act(async () => {
    await expect(h.view.save([])).rejects.toThrow("refresh down");
  });
  expect(h.view.error).toBeTruthy();

  // Switching device/binding immediately clears the previous binding's error.
  h.invoke.mockImplementation(() => new Promise(() => {}));
  await act(async () => {
    root.render(createElement(Probe, { device: "b" }));
  });
  expect(h.view.error).toBeNull();
});

it("keeps hook order stable across empty, valid, and malformed scope transitions on the same mounted component", async () => {
  function ScopeProbe({ scope }: { scope: string }) {
    h.view = useRemoteMobileFavorites(scope, true);
    return null;
  }

  // Empty deviceId: no RPC, not ready.
  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", ""]) }));
  });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);

  // Same mounted component transitions to a valid deviceId: real useUnresponsiveDevices hook order stays stable.
  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", "a"]) }));
  });
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith("a", "maker:model-favorites:get", []);
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);

  // Transition back to empty deviceId: no hook mismatch error, no extra RPC.
  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", ""]) }));
  });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);

  // Transition to malformed scope and back to valid deviceId on the same mount.
  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: "{bad-json" }));
  });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);

  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", "a"]) }));
  });
  expect(h.invoke).toHaveBeenCalledTimes(2);
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);
});
