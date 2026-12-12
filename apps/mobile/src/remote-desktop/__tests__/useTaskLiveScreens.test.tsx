// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceLinkError } from "@cindy/device-link";
import { createLowPriorityReadGate } from "@/device-link/lowPriorityReadGate";

const link = vi.hoisted(() => ({
  status: "online",
  connectionEpoch: 1,
  invoke: vi.fn(),
}));
const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    currentState: "active" as string,
    listeners,
    emit(next: string) {
      this.currentState = next;
      for (const listener of [...listeners]) listener(next);
    },
    reset() {
      this.currentState = "active";
      listeners.clear();
    },
  };
});
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return {
        remove: () => {
          appState.listeners.delete(listener);
        },
      };
    },
  },
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => link,
}));

import {
  LIVE_SCREEN_ACTIVE_REFRESH_MS,
  LIVE_SCREEN_IDLE_REFRESH_MS,
  resetTaskLiveScreenSupportForTests,
  useTaskLiveScreens,
} from "../useTaskLiveScreens";

const screen = {
  plugin: "_ns__acme__sim",
  pluginName: "Simulator",
  id: "UDID-1",
  name: "iPhone 17",
  platform: "ios",
  state: "running",
  taskIds: ["task-1"],
};

describe("useTaskLiveScreens", () => {
  afterEach(() => {
    vi.useRealTimers();
    link.status = "online";
    link.connectionEpoch = 1;
    link.invoke.mockReset();
    appState.reset();
    resetTaskLiveScreenSupportForTests();
  });

  it.each(["unmount", "background"] as const)(
    "does not send a screen poll queued before %s",
    async (exit) => {
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = true;
      const gate = createLowPriorityReadGate(1);
      let releaseSlot = () => {};
      const occupied = new Promise<void>((resolve) => {
        releaseSlot = resolve;
      });
      void gate.run(null, () => occupied);
      const sentScreens = vi.fn(() => ({ screens: [screen] }));
      link.invoke.mockImplementation(
        async (_device, _channel, [request], options) => {
          if (request.op === "capabilities") {
            expect(options).toMatchObject({ background: true });
            return { version: 1, enabled: true, liveScreens: true };
          }
          return gate.run(null, async () => {
            options?.preSend?.();
            return sentScreens();
          });
        },
      );
      const Probe = () => {
        useTaskLiveScreens("computer", "task-1", true);
        return null;
      };
      const root = createRoot(document.createElement("div"));
      await act(async () => root.render(createElement(Probe)));
      expect(link.invoke.mock.calls.map((call) => call[2][0].op)).toEqual([
        "capabilities",
        "screens",
      ]);
      expect(sentScreens).not.toHaveBeenCalled();

      act(() => {
        if (exit === "unmount") root.unmount();
        else appState.emit("background");
      });
      await act(async () => releaseSlot());
      expect(sentScreens).not.toHaveBeenCalled();

      if (exit === "background") {
        await act(async () => appState.emit("active"));
        expect(sentScreens).toHaveBeenCalledTimes(1);
        act(() => root.unmount());
      }
    },
  );

  it("stops offering simulators once the computer goes offline", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [screen] },
    );
    let shown: unknown[] = [];
    const Probe = () => {
      shown = useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {});
    expect(shown).toHaveLength(1);
    link.status = "offline";
    await act(async () => root.render(createElement(Probe)));
    expect(shown).toEqual([]);
    act(() => root.unmount());
  });

  it("asks a computer for live screen support once per connection across task opens", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: [screen] },
    );
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = ({ task }: { task: string }) => {
      useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);
    link.connectionEpoch = 2;
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(ops().slice(3)).toEqual(["capabilities", "screens"]);
    act(() => root.unmount());
  });

  it("asks again on the next task page after a computer said it has no live screens", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let enabled = false;
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled, liveScreens: true }
        : { screens: [{ ...screen, taskIds: ["task-1", "task-2"] }] },
    );
    let shown: unknown[] = [];
    const Probe = ({ task }: { task: string }) => {
      shown = useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    expect(shown).toEqual([]);
    enabled = true;
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    expect(shown).toHaveLength(1);
    act(() => root.unmount());
  });

  it("keeps the shared answer when a closed task page's read fails late", async () => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let failFirstRead: (error: Error) => void = () => {};
    link.invoke.mockImplementation((_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return Promise.resolve({ version: 1, enabled: true, liveScreens: true });
      }
      if (link.invoke.mock.calls.length === 2) {
        return new Promise((_resolve, reject) => {
          failFirstRead = reject;
        });
      }
      return Promise.resolve({ screens: [screen] });
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = ({ task }: { task: string }) => {
      useTaskLiveScreens("computer", task, true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe, { key: "a", task: "task-1" })));
    await act(async () => root.render(createElement(Probe, { key: "b", task: "task-2" })));
    await act(async () => failFirstRead(new Error("timeout")));
    await act(async () => root.render(createElement(Probe, { key: "c", task: "task-3" })));
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);
    act(() => root.unmount());
  });

  it("backs off exponentially on transient failures without wiping capability cache, and resets on success", async () => {
    vi.useFakeTimers();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const transientErrors = [
      new DeviceLinkError("INVOKE_TIMEOUT", "timed out"),
      new DeviceLinkError("BACKPRESSURE", "queue full"),
      new DeviceLinkError("NOT_CONNECTED", "offline"),
      new DeviceLinkError("LINK_NOT_OPEN", "reconnecting"),
      new Error("network timeout"),
    ];
    let screenAttempt = 0;
    link.invoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return { version: 1, enabled: true, liveScreens: true };
      }
      const err = transientErrors[screenAttempt];
      screenAttempt += 1;
      if (err) throw err;
      return { screens: [screen] };
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    let shown: unknown[] = [];
    const Probe = () => {
      shown = useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    expect(ops()).toEqual(["capabilities", "screens"]);
    expect(shown).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(ops()).toEqual(["capabilities", "screens"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(ops()).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_999);
    });
    expect(ops()).toHaveLength(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(119_999);
    });
    expect(ops()).toHaveLength(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(6);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(119_999);
    });
    expect(ops()).toHaveLength(6);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(7);
    expect(shown).toHaveLength(1);
    expect(ops().filter((op) => op === "capabilities")).toHaveLength(1);

    transientErrors.push(new DeviceLinkError("INVOKE_TIMEOUT", "transient again"));
    screenAttempt = 5;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_ACTIVE_REFRESH_MS);
    });
    expect(ops()).toHaveLength(8);
    expect(shown).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(ops()).toHaveLength(8);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(9);
    expect(shown).toHaveLength(1);
    expect(ops().filter((op) => op === "capabilities")).toHaveLength(1);
    act(() => root.unmount());
  });

  it.each([
    ["CHANNEL_NOT_ALLOWED", () => new DeviceLinkError("CHANNEL_NOT_ALLOWED", "old host")],
    ["REMOTE_DISABLED", () => new DeviceLinkError("REMOTE_DISABLED", "remote disabled")],
    [
      "UNSUPPORTED_CAPABILITY",
      () => Object.assign(new Error("unsupported"), { code: "UNSUPPORTED_CAPABILITY" }),
    ],
    ["ACCESS_REVOKED", () => new DeviceLinkError("ACCESS_REVOKED", "revoked")],
    ["DESKTOP_DISABLED", () => new Error("DESKTOP_DISABLED")],
  ])("evicts cached capability on permanent %s error so next check re-queries capabilities", async (_label, makeError) => {
    vi.useFakeTimers();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let screensCalls = 0;
    link.invoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return { version: 1, enabled: true, liveScreens: true };
      }
      screensCalls += 1;
      if (screensCalls === 1) return { screens: [screen] };
      if (screensCalls === 2) throw makeError();
      return { screens: [screen] };
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = () => {
      useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    expect(ops()).toEqual(["capabilities", "screens"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_ACTIVE_REFRESH_MS);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "capabilities", "screens"]);
    act(() => root.unmount());
  });

  it("pauses polling in background and refreshes immediately with reset backoff on foreground resume", async () => {
    vi.useFakeTimers();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let shouldFail = true;
    link.invoke.mockImplementation(async (_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return { version: 1, enabled: true, liveScreens: true };
      }
      if (shouldFail) throw new DeviceLinkError("INVOKE_TIMEOUT", "weak link");
      return { screens: [screen] };
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    let shown: unknown[] = [];
    const Probe = () => {
      shown = useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);

    await act(async () => appState.emit("background"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(ops()).toHaveLength(4);

    await act(async () => appState.emit("active"));
    expect(ops()).toHaveLength(5);
    shouldFail = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(ops()).toHaveLength(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(6);
    expect(shown).toHaveLength(1);

    await act(async () => appState.emit("inactive"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(ops()).toHaveLength(6);
    act(() => root.unmount());
  });

  it("skips initial poll while backgrounded and handles in-flight RPC across background/foreground transitions", async () => {
    vi.useFakeTimers();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    appState.currentState = "background";
    let resolveCaps: ((value: unknown) => void) | null = null;
    let pendingReject: ((error: Error) => void) | null = null;
    let screensCount = 0;
    link.invoke.mockImplementation((_device, _channel, [request]) => {
      if (request.op === "capabilities") {
        return new Promise((resolve) => {
          resolveCaps = resolve;
        });
      }
      screensCount += 1;
      if (screensCount === 1) {
        return new Promise((_resolve, reject) => {
          pendingReject = reject;
        });
      }
      return Promise.resolve({ screens: [screen] });
    });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    let shown: unknown[] = [];
    const Probe = () => {
      shown = useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ops()).toEqual([]);

    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities"]);
    await act(async () => appState.emit("background"));
    await act(async () => {
      resolveCaps?.({ version: 1, enabled: true, liveScreens: true });
    });
    expect(ops()).toEqual(["capabilities"]);
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities", "screens"]);

    await act(async () => appState.emit("background"));
    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities", "screens"]);

    await act(async () => {
      pendingReject?.(new DeviceLinkError("INVOKE_TIMEOUT", "socket suspended"));
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);
    expect(shown).toHaveLength(1);
    act(() => root.unmount());
  });

  it("refreshes immediately after a pre-background screen request succeeds late", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const oldSnapshot = Promise.withResolvers<{ screens: unknown[] }>();
    link.invoke
      .mockResolvedValueOnce({ version: 1, enabled: true, liveScreens: true })
      .mockReturnValueOnce(oldSnapshot.promise)
      .mockResolvedValue({ screens: [screen] });
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const element = document.createElement("div");
    const root = createRoot(element);
    const Probe = () => useTaskLiveScreens("computer", "task-1", true).map((entry) => entry.id).join(",");
    try {
      await act(async () => root.render(createElement(Probe)));
      expect(ops()).toEqual(["capabilities", "screens"]);
      await act(async () => appState.emit("background"));
      await act(async () => appState.emit("active"));
      expect(ops()).toEqual(["capabilities", "screens"]);
      await act(async () => oldSnapshot.resolve({ screens: [] }));
      expect(ops()).toEqual(["capabilities", "screens", "screens"]);
      expect(element.textContent).toBe(screen.id);
      await act(async () => { await vi.advanceTimersByTimeAsync(LIVE_SCREEN_ACTIVE_REFRESH_MS - 1); });
      expect(link.invoke).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("relaxes steady-state polling to 30s when empty, tightens to 15s when active, and stops timers when unsupported", async () => {
    vi.useFakeTimers();
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    let currentScreens: (typeof screen)[] = [];
    link.invoke.mockImplementation(async (_device, _channel, [request]) =>
      request.op === "capabilities"
        ? { version: 1, enabled: true, liveScreens: true }
        : { screens: currentScreens },
    );
    const ops = () => link.invoke.mock.calls.map((call) => call[2][0].op);
    const Probe = () => {
      useTaskLiveScreens("computer", "task-1", true);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    expect(ops()).toEqual(["capabilities", "screens"]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_IDLE_REFRESH_MS - 1);
    });
    expect(ops()).toHaveLength(2);
    currentScreens = [screen];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_ACTIVE_REFRESH_MS - 1);
    });
    expect(ops()).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(4);
    act(() => root.unmount());

    resetTaskLiveScreenSupportForTests();
    link.invoke.mockReset();
    link.invoke.mockResolvedValue({ version: 1, enabled: false, liveScreens: false });
    const root2 = createRoot(document.createElement("div"));
    await act(async () => root2.render(createElement(Probe)));
    expect(link.invoke).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(link.invoke).toHaveBeenCalledTimes(1);
    act(() => root2.unmount());
  });
});
