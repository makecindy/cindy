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
    // Offline: the cached entries must not stay on the task page.
    link.status = "offline";
    await act(async () => root.render(createElement(Probe)));
    expect(shown).toEqual([]);
    act(() => root.unmount());
  });

  // Android resume regression (Lycidas 2026-11: remote-desktop:v1 re-asked on every task open
  // and reconnect). Minimal failure: open two tasks on one computer -> two capability calls.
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

  // PR #14247 review: turning remote desktop on keeps the connection, so a shared "no" hid the
  // entry until reconnect. Minimal failure: "no" on task 1, remote desktop on, task 2 offers nothing.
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

  // PR #14247 review: a closed page's late failure dropped the answer the open page relies on.
  // Minimal failure: task 1's screens read fails after switching to task 2 -> task 3 re-asks.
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

  // 测试价值
  // - 生产入口与可观察结果：useTaskLiveScreens 在连续弱网/超时/背压失败下执行指数退避（15s→30s→60s→120s 封顶），
  //   全程保留 liveScreenSupport 缓存不重复发 { op: "capabilities" }，并在恢复成功后立即重置退避。
  // - Bug／规则依据：航班弱网日志 2.8h 内 screens 慢请求 143 次、且旧实现任意 catch 即删缓存导致每 15s 串行发两笔 RPC；
  //   server-channel-review.md 失败退避与累计频次要求。
  // - 现有覆盖缺口：此前单测仅测挂载与切换任务，未覆盖假时钟下的退避步进、瞬态保留缓存与成功后重置。
  // - 最小失败输入：screens 连续抛出 INVOKE_TIMEOUT / BACKPRESSURE / NOT_CONNECTED / PEER_OFFLINE 5 次后恢复成功。
  // - tier：unit（假时钟，无真实等待）。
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
    // Initial attempt: capabilities succeeds and caches, screens fails (#1 -> 15s backoff).
    expect(ops()).toEqual(["capabilities", "screens"]);
    expect(shown).toEqual([]);

    // Failure #1 -> 15s delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(ops()).toEqual(["capabilities", "screens"]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    // Must NOT re-query capabilities on transient failure!
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);

    // Failure #2 -> 30s delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(ops()).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);

    // Failure #3 -> 60s delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_999);
    });
    expect(ops()).toHaveLength(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(5);

    // Failure #4 -> 120s delay (cap).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(119_999);
    });
    expect(ops()).toHaveLength(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(ops()).toHaveLength(6);

    // Failure #5 -> still capped at 120s; attempt #6 succeeds!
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

    // After success, a new failure resets backoff back to 15s (not 120s).
    transientErrors.push(new DeviceLinkError("INVOKE_TIMEOUT", "transient again"));
    screenAttempt = 5; // index 5 is the newly pushed error, index 6 undefined -> succeeds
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

  // 测试价值
  // - 生产入口与可观察结果：useTaskLiveScreens 仅在永久/能力类错误（CHANNEL_NOT_ALLOWED / REMOTE_DISABLED /
  //   UNSUPPORTED_CAPABILITY / ACCESS_REVOKED / DESKTOP_DISABLED）发生时清除 liveScreenSupport 缓存，
  //   使下一次刷新重新探测 { op: "capabilities" }。
  // - Bug／规则依据：保留瞬态缓存的同时，宿主关闭远程桌面、撤权或降级时不能永久复用失效的“支持”结论。
  // - 现有覆盖缺口：此前实现不区分错误类型，全部删除缓存。
  // - 最小失败输入：缓存建立后 screens 分别抛出 5 类永久错误之一，验证下一次重试前重新发起 capabilities。
  // - tier：unit（假时钟，表驱动）。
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

    // Next steady-state poll hits permanent error -> clears capability cache.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_ACTIVE_REFRESH_MS);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);

    // Subsequent retry must re-query capabilities before screens.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "capabilities", "screens"]);
    act(() => root.unmount());
  });

  // 测试价值
  // - 生产入口与可观察结果：useTaskLiveScreens 监听 AppState，应用进入 background / inactive 时立即停表停止轮询
  //   （含后台挂载与在途请求落回后台），切回 active 时立即触发刷新并重置指数退避；离焦或离线时切前台不发起调用。
  // - Bug／规则依据：engineering-conventions.md 不可见停轮询约束 + 航班后台空转轮询缺陷。
  // - 现有覆盖缺口：此前 useTaskLiveScreens 完全未监听 AppState，锁屏或切后台仍每 15s 轮询。
  // - 最小失败输入：AppState 切 background 后快进 10 分钟；或在退避到 60s 后切 background 再回 active。
  // - tier：unit（假时钟，无真实等待）。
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
    // Failure #1 (15s) -> failure #2 (30s) -> failure #3 (60s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens", "screens"]);

    // Background pauses polling completely even across 10 minutes.
    await act(async () => appState.emit("background"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    expect(ops()).toHaveLength(4);

    // Returning to active refreshes immediately (with reset backoff).
    await act(async () => appState.emit("active"));
    expect(ops()).toHaveLength(5);
    // Because backoff was reset on foreground resume, this failure schedules 15s (not 120s).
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

    // Inactive also pauses polling.
    await act(async () => appState.emit("inactive"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(ops()).toHaveLength(6);
    act(() => root.unmount());
  });

  // 测试价值
  // - 生产入口与可观察结果：在后台挂载时不发请求；在途 RPC 于后台落定时不排新定时器；若在途 RPC 跨越
  //   background → active 后失败，落定时立即补发一次而不并发重叠或干等 15s。
  // - Bug／规则依据：iOS 切后台挂起 socket 导致在途 RPC 在回到前台后超时失败，旧实现要么后台续排要么回前台卡 15s。
  // - 现有覆盖缺口：仅测稳态切后台无法覆盖在途请求跨状态边界的竞态。
  // - 最小失败输入：1) currentState='background' 挂载；2) screens 在途时 background→settle 或 background→active→reject。
  // - tier：unit（假时钟 + 显式 Promise gate）。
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
    // Mounted in background -> zero calls even after 60s.
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(ops()).toEqual([]);

    // Become active -> capabilities starts, then app backgrounds before capabilities resolves.
    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities"]);
    await act(async () => appState.emit("background"));
    await act(async () => {
      resolveCaps?.({ version: 1, enabled: true, liveScreens: true });
    });
    // Capability is cached, but screens is NOT sent while backgrounded and no timer is armed.
    expect(ops()).toEqual(["capabilities"]);
    expect(vi.getTimerCount()).toBe(0);

    // Return to active -> reuses cached capability and immediately sends screens #1 (stays in flight).
    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities", "screens"]);

    // Background then resume while screens #1 is still in flight: no concurrent overlap.
    await act(async () => appState.emit("background"));
    await act(async () => appState.emit("active"));
    expect(ops()).toEqual(["capabilities", "screens"]);

    // Once stale in-flight screens #1 rejects after resume, hook retries immediately (without waiting 15s).
    await act(async () => {
      pendingReject?.(new DeviceLinkError("INVOKE_TIMEOUT", "socket suspended"));
    });
    expect(ops()).toEqual(["capabilities", "screens", "screens"]);
    expect(shown).toHaveLength(1);
    act(() => root.unmount());
  });

  // An empty snapshot taken before backgrounding must not delay the resume read
  // by the 30-second idle interval. Use the mounted hook and a deferred reply.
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

  // 测试价值
  // - 生产入口与可观察结果：任务无 live screens 时稳态轮询放宽至 30s，出现 live screens 后切回 15s；
  //   宿主明确声明不支持 liveScreens 时彻底停表，不再每 15s 空转唤醒定时器。
  // - Bug／规则依据：绝大多数普通任务无模拟器，旧实现固定 15s 轮询（且 unsupported 后 finally 仍空转 15s 定时器）。
  // - 现有覆盖缺口：此前无测试验证空闲/活跃自适应周期及 unsupported 停表。
  // - 最小失败输入：screens 先返 []（验证 15s 不发、30s 发），再返 [screen]（验证 15s 发）；unsupported 后快进 5 分钟无新定时器。
  // - tier：unit（假时钟，无真实等待）。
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

    // Empty result -> idle cadence (30s): still no poll at 15s or 29.999s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_SCREEN_IDLE_REFRESH_MS - 1);
    });
    expect(ops()).toHaveLength(2);
    // Simulator appears on the 30s poll -> switches to active 15s cadence.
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

    // Host reporting unsupported stops scheduling timers completely.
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
