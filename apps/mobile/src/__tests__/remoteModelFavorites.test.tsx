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
import {
  setMobileAuthOwner,
  __testing as authOwnerTesting,
} from "@/auth/authOwnerGeneration";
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
function Probe({
  account = "user",
  device = "a",
  visible = true,
}: {
  account?: string;
  device?: string;
  visible?: boolean;
}) {
  h.view = useRemoteMobileFavorites(JSON.stringify([account, device]), visible);
  return null;
}
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  authOwnerTesting.reset();
  h.invoke.mockReset().mockResolvedValue([item]);
  h.context.status = "online";
  h.context.recoveringDeviceIds.clear();
  h.statusByDevice.clear();
  h.lastLinkDeviceId = undefined;
  unresponsiveDevicesStore.clearAll();
  __resetRemoteMobileFavoritesCacheForTest();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  authOwnerTesting.reset();
});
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

  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel.endsWith(":apply")) return undefined;
    throw new Error("refresh down");
  });
  await act(async () => {
    await expect(h.view.save([])).rejects.toThrow("refresh down");
  });
  expect(h.view.error).toBeTruthy();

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

  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", ""]) }));
  });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);

  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", "a"]) }));
  });
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith("a", "maker:model-favorites:get", []);
  expect(h.view.ready).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item)]);

  await act(async () => {
    root.render(createElement(ScopeProbe, { scope: JSON.stringify(["user", ""]) }));
  });
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.view.ready).toBe(false);
  expect(h.view.items).toEqual([]);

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

it("resolves save immediately when apply returns a list even while follow-up get hangs", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  await act(async () => root.render(createElement(Probe, {})));
  let getCalls = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) return Promise.resolve([item, second]);
    getCalls += 1;
    return new Promise(() => {});
  });
  let settled = false;
  await act(async () => {
    const savePromise = h.view
      .save([mobileFavorite(item), mobileFavorite(second)])
      .then(() => {
        settled = true;
      });
    await Promise.race([savePromise, Promise.resolve().then(() => Promise.resolve())]);
  });
  expect(settled).toBe(true);
  expect(getCalls).toBe(1);
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
});

it("keeps second save when an earlier background refresh resolves late", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  const third = { ...item, uid: "fav-3", modelId: "model-3" };
  await act(async () => root.render(createElement(Probe, {})));
  const getResolvers: Array<(v: unknown) => void> = [];
  let applyCount = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      applyCount += 1;
      return Promise.resolve(applyCount === 1 ? [item, second] : [item, second, third]);
    }
    return new Promise((resolve) => {
      getResolvers.push(resolve);
    });
  });

  await act(async () => {
    await h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
  expect(getResolvers).toHaveLength(1);

  await act(async () => {
    await h.view.save([mobileFavorite(item), mobileFavorite(second), mobileFavorite(third)]);
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second), mobileFavorite(third)]);
  expect(getResolvers).toHaveLength(2);

  await act(async () => {
    getResolvers[0]!([item, second]);
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second), mobileFavorite(third)]);

  await act(async () => {
    getResolvers[1]!([item, second, third]);
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second), mobileFavorite(third)]);
});

it("ignores late background refresh results after switching device, switching account, or closing picker", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  const otherDeviceItem = { ...item, uid: "fav-b", modelId: "model-b" };
  const otherAccountItem = { ...item, uid: "fav-acct2", modelId: "model-acct2" };
  setMobileAuthOwner("user-1");
  await act(async () => root.render(createElement(Probe, { account: "user-1", device: "a" })));

  let resolveGetAfterSave!: (v: unknown) => void;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) return Promise.resolve([item, second]);
    return new Promise((resolve) => {
      resolveGetAfterSave = resolve;
    });
  });
  await act(async () => {
    await h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  });

  h.invoke.mockResolvedValue([otherDeviceItem]);
  await act(async () => root.render(createElement(Probe, { account: "user-1", device: "b" })));
  await act(async () => resolveGetAfterSave([item]));
  expect(h.view.items).toEqual([mobileFavorite(otherDeviceItem)]);

  let resolveGetBeforeAccountSwitch!: (v: unknown) => void;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) return Promise.resolve([otherDeviceItem, second]);
    return new Promise((resolve) => {
      resolveGetBeforeAccountSwitch = resolve;
    });
  });
  await act(async () => {
    await h.view.save([mobileFavorite(otherDeviceItem), mobileFavorite(second)]);
  });

  h.invoke.mockResolvedValue([otherAccountItem]);
  await act(async () => {
    setMobileAuthOwner("user-2");
    root.render(createElement(Probe, { account: "user-2", device: "b" }));
  });
  await act(async () => resolveGetBeforeAccountSwitch([otherDeviceItem]));
  expect(h.view.items).toEqual([mobileFavorite(otherAccountItem)]);

  let resolveGetBeforeClose!: (v: unknown) => void;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) return Promise.resolve([otherAccountItem, second]);
    return new Promise((resolve) => {
      resolveGetBeforeClose = resolve;
    });
  });
  await act(async () => {
    await h.view.save([mobileFavorite(otherAccountItem), mobileFavorite(second)]);
  });
  await act(async () => root.render(createElement(Probe, { account: "user-2", device: "b", visible: false })));
  await act(async () => resolveGetBeforeClose([otherAccountItem]));

  h.invoke.mockImplementation(() => new Promise(() => {}));
  await act(async () => root.render(createElement(Probe, { account: "user-2", device: "b", visible: true })));
  expect(h.view.items).toEqual([mobileFavorite(otherAccountItem), mobileFavorite(second)]);
});

it("does not trigger follow-up refresh or state write when unmounted while apply is in flight", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  await act(async () => root.render(createElement(Probe, {})));
  let resolveApply!: (v: unknown) => void;
  let getCallsAfterSave = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    getCallsAfterSave += 1;
    return Promise.resolve([item, second]);
  });

  const savePromise = h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  act(() => root.unmount());
  await act(async () => {
    resolveApply([item, second]);
    await expect(savePromise).rejects.toThrow("Device changed");
  });
  expect(getCallsAfterSave).toBe(0);

  root = createRoot(document.createElement("div"));
  h.invoke.mockReset().mockResolvedValue([item]);
  await act(async () => root.render(createElement(Probe, {})));
  let resolveBgGetAfterUnmount!: (v: unknown) => void;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) return Promise.resolve([item, second]);
    return new Promise((resolve) => {
      resolveBgGetAfterUnmount = resolve;
    });
  });
  await act(async () => {
    await h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  });
  act(() => root.unmount());
  await act(async () => resolveBgGetAfterUnmount([item]));

  root = createRoot(document.createElement("div"));
  h.invoke.mockImplementation(() => new Promise(() => {}));
  await act(async () => root.render(createElement(Probe, {})));
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
});

it("swallows background refresh rejection without unhandled rejection and keeps apply failure/legacy host behavior", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  await act(async () => root.render(createElement(Probe, {})));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectBgGet!: (reason?: unknown) => void;
    h.invoke.mockImplementation((_device, channel) => {
      if (channel.endsWith(":apply")) return Promise.resolve([item, second]);
      return new Promise((_resolve, reject) => {
        rejectBgGet = reject;
      });
    });
    await act(async () => {
      await h.view.save([mobileFavorite(item), mobileFavorite(second)]);
    });
    expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
    await act(async () => {
      rejectBgGet(new Error("background get failed"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unhandled).toEqual([]);
    expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);

    let resolveLegacyGet!: (v: unknown) => void;
    h.invoke.mockImplementation((_device, channel) => {
      if (channel.endsWith(":apply")) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        resolveLegacyGet = resolve;
      });
    });
    let legacySettled = false;
    const legacySave = h.view.save([mobileFavorite(item)]).then(() => {
      legacySettled = true;
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(legacySettled).toBe(false);
    await act(async () => {
      resolveLegacyGet([item]);
      await legacySave;
    });
    expect(legacySettled).toBe(true);
    expect(h.view.items).toEqual([mobileFavorite(item)]);

    let resyncGetCalls = 0;
    let resolveResyncGet!: (v: unknown) => void;
    h.invoke.mockImplementation((_device, channel) => {
      if (channel.endsWith(":apply")) return Promise.reject(new Error("apply failed"));
      resyncGetCalls += 1;
      return new Promise((resolve) => {
        resolveResyncGet = resolve;
      });
    });
    await act(async () => {
      await expect(h.view.save([])).rejects.toThrow("apply failed");
    });
    expect(h.view.error).toBeInstanceOf(Error);
    expect(resyncGetCalls).toBe(1);
    await act(async () => {
      resolveResyncGet([item]);
    });
    expect(h.view.error).toBeNull();
    expect(h.view.items).toEqual([mobileFavorite(item)]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

it("unlocks immediately when a favorites-changed push arrives before apply resolves and its get hangs", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  await act(async () => root.render(createElement(Probe, {})));
  let resolveApply!: (v: unknown) => void;
  const getResolvers: Array<(v: unknown) => void> = [];
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    return new Promise((resolve) => {
      getResolvers.push(resolve);
    });
  });

  let settled = false;
  const savePromise = h.view
    .save([mobileFavorite(item), mobileFavorite(second)])
    .then(() => {
      settled = true;
    });

  await act(async () => {
    h.push?.("a");
  });
  expect(getResolvers).toHaveLength(1);

  await act(async () => {
    resolveApply([item, second]);
    await Promise.race([savePromise, Promise.resolve().then(() => Promise.resolve())]);
  });
  expect(settled).toBe(true);
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
  expect(getResolvers).toHaveLength(2);

  await act(async () => {
    getResolvers[0]!([item]);
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);

  const fromOtherDevice = { ...item, uid: "fav-other", modelId: "model-other" };
  await act(async () => {
    getResolvers[1]!([item, second, fromOtherDevice]);
  });
  expect(h.view.items).toEqual([
    mobileFavorite(item),
    mobileFavorite(second),
    mobileFavorite(fromOtherDevice),
  ]);
});

it("ignores a pre-save get resolving late and ignores an earlier concurrent save returning out of order", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  const third = { ...item, uid: "fav-3", modelId: "model-3" };
  await act(async () => root.render(createElement(Probe, {})));

  let resolvePreSaveGet!: (v: unknown) => void;
  h.invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePreSaveGet = resolve;
      }),
  );
  await act(async () => {
    h.push?.("a");
  });

  const applyResolvers: Array<(v: unknown) => void> = [];
  const bgGetResolvers: Array<(v: unknown) => void> = [];
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        applyResolvers.push(resolve);
      });
    }
    return new Promise((resolve) => {
      bgGetResolvers.push(resolve);
    });
  });

  const save1 = h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  const save2 = h.view.save([mobileFavorite(item), mobileFavorite(third)]);
  expect(applyResolvers).toHaveLength(2);

  await act(async () => {
    applyResolvers[1]!([item, third]);
    await save2;
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(third)]);

  await act(async () => {
    resolvePreSaveGet([item]);
    applyResolvers[0]!([item, second]);
    await save1;
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(third)]);
  expect(bgGetResolvers).toHaveLength(1);
});

it("keeps a newer push refresh list when apply returns an older list and background refresh fails", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  const fromOther = { ...item, uid: "fav-other", modelId: "model-other" };
  await act(async () => root.render(createElement(Probe, {})));
  let resolveApply!: (v: unknown) => void;
  let getCount = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    getCount += 1;
    if (getCount === 1) return Promise.resolve([item, second, fromOther]);
    return Promise.reject(new Error("background refresh down"));
  });

  const savePromise = h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  await act(async () => {
    h.push?.("a");
  });
  expect(h.view.items).toEqual([
    mobileFavorite(item),
    mobileFavorite(second),
    mobileFavorite(fromOther),
  ]);

  await act(async () => {
    resolveApply([item, second]);
    await savePromise;
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(h.view.items).toEqual([
    mobileFavorite(item),
    mobileFavorite(second),
    mobileFavorite(fromOther),
  ]);
});

it("does not revive an in-flight save after closing and reopening the picker", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  const newer = { ...item, uid: "fav-newer", modelId: "model-newer" };
  await act(async () => root.render(createElement(Probe, {})));
  let resolveApply!: (v: unknown) => void;
  let getCountAfterReopen = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    getCountAfterReopen += 1;
    if (getCountAfterReopen === 1) return Promise.resolve([item, newer]);
    return Promise.reject(new Error("stale refresh"));
  });

  const savePromise = h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  await act(async () => root.render(createElement(Probe, { visible: false })));
  await act(async () => root.render(createElement(Probe, { visible: true })));
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(newer)]);
  expect(getCountAfterReopen).toBe(1);

  await act(async () => {
    resolveApply([item, second]);
    await savePromise;
  });
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(newer)]);
  expect(getCountAfterReopen).toBe(1);
});

it("does not revive an in-flight save after switching devices a -> b -> a", async () => {
  const newer = { ...item, uid: "fav-newer", modelId: "model-newer" };
  const deviceBItem = { ...item, uid: "fav-b", modelId: "model-b" };
  await act(async () => root.render(createElement(Probe, { device: "a" })));
  let resolveApply!: (v: unknown) => void;
  let getCallsOnA = 0;
  h.invoke.mockImplementation((device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    if (device === "b") return Promise.resolve([deviceBItem]);
    getCallsOnA += 1;
    return Promise.resolve([newer]);
  });

  const savePromise = h.view.save([]);
  await act(async () => root.render(createElement(Probe, { device: "b" })));
  expect(h.view.items).toEqual([mobileFavorite(deviceBItem)]);
  await act(async () => root.render(createElement(Probe, { device: "a" })));
  expect(h.view.items).toEqual([mobileFavorite(newer)]);
  expect(getCallsOnA).toBe(1);

  await act(async () => {
    resolveApply([]);
    await savePromise;
  });
  expect(h.view.items).toEqual([mobileFavorite(newer)]);
  expect(getCallsOnA).toBe(1);
});

it("still refreshes a legacy host after apply even if an earlier push refresh settled mid-flight", async () => {
  const second = { ...item, uid: "fav-2", modelId: "model-2" };
  await act(async () => root.render(createElement(Probe, {})));
  let resolveApply!: (v: unknown) => void;
  let getCount = 0;
  h.invoke.mockImplementation((_device, channel) => {
    if (channel.endsWith(":apply")) {
      return new Promise((resolve) => {
        resolveApply = resolve;
      });
    }
    getCount += 1;
    return Promise.resolve(getCount === 1 ? [item] : [item, second]);
  });

  const savePromise = h.view.save([mobileFavorite(item), mobileFavorite(second)]);
  await act(async () => {
    h.push?.("a");
  });
  expect(getCount).toBe(1);
  expect(h.view.items).toEqual([mobileFavorite(item)]);

  await act(async () => {
    resolveApply(undefined);
    await savePromise;
  });
  expect(getCount).toBe(2);
  expect(h.view.items).toEqual([mobileFavorite(item), mobileFavorite(second)]);
});
