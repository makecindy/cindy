import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JS_ERROR_FRAME_KEYS } from "./diagnosticEvents";
const storage = vi.hoisted(() => ({ getItem: vi.fn(), setItem: vi.fn() }));
const files = vi.hoisted(() => ({
  write: vi.fn(),
  remove: vi.fn(),
  share: vi.fn(),
  available: vi.fn(),
  append: vi.fn(),
  clear: vi.fn(),
  copy: vi.fn(),
  prune: vi.fn(),
}));
const lifecycle = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("./mobileDebugFiles", () => ({
  appendMobileDebugFile: files.append,
  clearMobileDebugFiles: files.clear,
  clearInterruptedDiagnosticUploads: vi.fn(),
  copyMobileDebugFiles: files.copy,
  pruneMobileDebugFiles: files.prune,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: storage,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    uri = "file:///cache/cindy-diagnostics.json";
    exists = true;
    write = files.write;
    writeSync = files.write;
    delete = files.remove;
  },
  Paths: { cache: "file:///cache" },
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: files.available,
  shareAsync: files.share,
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: lifecycle.listen,
  },
}));
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "1");
  storage.getItem.mockReset().mockResolvedValue(null);
  storage.setItem.mockReset().mockResolvedValue(undefined);
  files.write.mockReset();
  files.append.mockReset();
  files.clear.mockReset();
  files.copy.mockReset();
  files.prune.mockReset();
  lifecycle.listen.mockReset().mockReturnValue({ remove() {} });
  files.remove.mockReset();
  files.share.mockReset().mockResolvedValue(undefined);
  files.available.mockReset().mockResolvedValue(true);
});

function recordedLoopStalls() {
  return files.append.mock.calls.flatMap(([batch]) => batch.trim().split("\n"))
    .filter(Boolean).map(line => JSON.parse(line)).filter(row => row.args[0] === "loop stall");
}

describe("local journal persistence", () => {
  it("attributes a four-second local loop stall without automatic diagnostics", async () => {
    vi.useFakeTimers();
    let monotonic = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const log = await import("./localDiagnostics");
    const { timedStallWork } = await import("./stallWork");
    const addHomeWork = timedStallWork("home_build", (ms: number) => { monotonic += ms; });
    const addNotifyWork = timedStallWork("store_notify", (ms: number) => { monotonic += ms; });
    const stop = log.startLocalDiagnostics();
    const sample = async (idleMs: number) => {
      monotonic += idleMs;
      await vi.advanceTimersByTimeAsync(250);
      await log.flushDiagnostics();
      return recordedLoopStalls();
    };
    try {
      await log.hydrateDiagnostics();
      timedStallWork("home_build", () => {
        monotonic += 1_000;
        addNotifyWork(1_500);
      })();
      addNotifyWork(1_500);
      const stalls = await sample(250);
      expect(stalls).toHaveLength(1);
      expect(stalls[0].args[1]).toMatchObject({ lagMs: 4_000, phase: "store_notify", phaseMs: 3_000 });
      addHomeWork(200);
      await sample(50);
      const empty = await sample(1_250);
      expect(empty).toHaveLength(2);
      expect(empty[1].args[1]).toMatchObject({ lagMs: 1_000 });
      expect(empty[1].args[1]).not.toHaveProperty("phase");
      addHomeWork(400);
      await log.setDiagnosticsEnabled(false);
      expect(vi.getTimerCount()).toBe(0);
      clock.mockClear();
      addHomeWork(4_000);
      expect(clock).not.toHaveBeenCalled();
      await log.setDiagnosticsEnabled(true);
      const restarted = await sample(1_250);
      expect(restarted).toHaveLength(3);
      expect(restarted[2].args[1]).not.toHaveProperty("phase");
    } finally {
      stop();
      clock.mockRestore();
    }
  });

  it.each([false, true])("preserves the automatic stall window with local recording %s", async (recording) => {
    vi.useFakeTimers();
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", recording ? "1" : "0");
    let monotonic = 0;
    let automaticNow = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const log = await import("./localDiagnostics");
    const { timedStallWork } = await import("./stallWork");
    const { startSevereJsStallMonitor } = await import("./jsStallWatchdog");
    const stopLocal = log.startLocalDiagnostics();
    let automaticTick = () => {};
    const report = vi.fn();
    const stopAutomatic = startSevereJsStallMonitor(report, {
      now: () => automaticNow,
      getAppState: () => "active",
      subscribeAppState: () => ({ remove() {} }),
      setInterval: callback => { automaticTick = callback; },
      clearInterval: () => {},
    }, { reportHealth: vi.fn() });
    const advanceWork = (ms: number) => { monotonic += ms; automaticNow += ms; };
    try {
      await log.hydrateDiagnostics();
      timedStallWork("home_build", advanceWork)(200);
      monotonic += 50;
      await vi.advanceTimersByTimeAsync(250);
      timedStallWork("store_notify", advanceWork)(3_900);
      timedStallWork("messageBuildMs", advanceWork)(75);
      timedStallWork("cryptoMs", advanceWork)(25);
      monotonic += 250;
      await vi.advanceTimersByTimeAsync(250);
      await log.flushDiagnostics();
      const stalls = recordedLoopStalls();
      expect(stalls.map(row => row.args[1])).toEqual(recording
        ? [expect.objectContaining({ lagMs: 4_000, phase: "store_notify", phaseMs: 3_900 })]
        : []);
      automaticNow += 1_800;
      await log.setDiagnosticsEnabled(false);
      automaticTick();
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith(5_000, expect.objectContaining({
        home_build: 200, store_notify: 3_900, messageBuildMs: 75, cryptoMs: 25,
      }));
    } finally {
      stopAutomatic();
      stopLocal();
      clock.mockRestore();
    }
  });

  it.each([
    { name: "message versus home", home: 20, frame: 0, message: 4_000, other: 0, phase: "message_build", ms: 4_000 },
    { name: "message only", home: 0, frame: 0, message: 4_000, other: 0, phase: "message_build", ms: 4_000 },
    { name: "synthetic crypto counter only", home: 0, frame: 0, message: 0, other: 4_000, phase: "crypto", ms: 4_000 },
    { name: "existing phase wins ties", home: 500, frame: 500, message: 500, other: 500, phase: "home_build", ms: 500 },
    { name: "frame wins ties with newly eligible keys", home: 0, frame: 500, message: 500, other: 500, phase: "frame_handle", ms: 500 },
    { name: "compare before rounding", home: 500.1, frame: 0, message: 500.4, other: 0, phase: "message_build", ms: 500 },
  ])("selects the longest local stall phase for $name", async ({ home, frame, message, other, phase, ms }) => {
    const { startLocalStallWork, timedStallWork } = await import("./stallWork");
    let now = 0;
    const advance = (elapsed: number) => { now += elapsed; };
    const local = startLocalStallWork(() => now);
    try {
      timedStallWork("home_build", advance)(home);
      timedStallWork("frameHandleMs", advance)(frame);
      timedStallWork("messageBuildMs", advance)(message);
      timedStallWork("cryptoMs", advance)(other);
      expect(local.takePhase(true)).toEqual({ phase, phaseMs: ms });
      expect(local.takePhase(true)).toBeUndefined();
    } finally {
      local.stop();
    }
  });

  it("selects exclusive message work inside a local frame", async () => {
    const { startLocalStallWork, timedStallWork } = await import("./stallWork");
    let now = 0;
    const local = startLocalStallWork(() => now);
    try {
      timedStallWork("frameHandleMs", () => {
        now += 200;
        timedStallWork("messageBuildMs", () => { now += 4_000; })();
      })();
      expect(local.takePhase(true)).toEqual({ phase: "message_build", phaseMs: 4_000 });
    } finally {
      local.stop();
    }
  });

  it("restores an unexpired card deadline and stops at the deadline", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    storage.getItem.mockResolvedValue(JSON.stringify({
      enabled: true, cardOpenedAt: now - 1000, cardRequestId: "card",
      autoCloseAt: now + 2000, events: [],
    }));
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      expect(log.diagnosticsEnabled()).toBe(true);
      expect(log.diagnosticCardOpenedAt("card")).toBe(now - 1000);
      expect(log.diagnosticCardOpenedAt("other")).toBeUndefined();
      const states: Array<{ enabled: boolean; openedAt: number | undefined }> = [];
      const unsubscribe = log.subscribeDiagnosticsRecording(() => states.push({
        enabled: log.diagnosticsEnabled(), openedAt: log.diagnosticCardOpenedAt("card"),
      }));
      await vi.advanceTimersByTimeAsync(2000);
      await log.flushDiagnostics();
      expect(log.diagnosticsEnabled()).toBe(false);
      expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1])).toMatchObject({ enabled: false });
      expect(log.diagnosticCardOpenedAt("card")).toBeUndefined();
      expect(states).toEqual([{ enabled: false, openedAt: undefined }]);
      unsubscribe();
    } finally { stop(); }
  });
  it("does not record when a persisted deadline expired while the app was stopped", async () => {
    storage.getItem.mockResolvedValue(JSON.stringify({
      enabled: true, cardOpenedAt: Date.now() - 86400_000, cardRequestId: "card",
      autoCloseAt: Date.now() - 1, events: [],
    }));
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    expect(log.diagnosticsEnabled()).toBe(false);
    expect(log.diagnosticCardOpenedAt("card")).toBeUndefined();
  });
  it("manual settings remove the card deadline and recording-range origin", async () => {
    vi.useFakeTimers();
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      await log.setDiagnosticsEnabled(false);
      await log.setDiagnosticsEnabled(true, { autoClose: true, requestId: "card" });
      const saved = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
      expect(saved.autoCloseAt - saved.cardOpenedAt).toBe(86400_000);
      await log.setDiagnosticsEnabled(true);
      const manual = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
      expect(manual.autoCloseAt).toBeUndefined();
      expect(log.diagnosticCardOpenedAt("card")).toBeUndefined();
      vi.setSystemTime(saved.autoCloseAt + 1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(log.diagnosticsEnabled()).toBe(true);
    } finally { stop(); }
  });
  it('deduplicates render snapshots while retaining changes, periodic samples and stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const log = await import('./localDiagnostics');
    const metrics = await import('../session/mobileMarkdownRenderMetrics');
    const stop = log.startLocalDiagnostics();
    const snapshots = () => files.append.mock.calls.flatMap(([batch]) => batch.trim().split('\n'))
      .filter(line => line).map(line => JSON.parse(line)).filter(row => row.args?.[0] === 'render metrics');
    try {
      await log.hydrateDiagnostics();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(snapshots()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(snapshots()).toHaveLength(2);
      metrics.recordMobileMessageRenderItem();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(snapshots()).toHaveLength(3);
      lifecycle.listen.mock.calls[0][1]('active');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(snapshots()).toHaveLength(4);
      const now = performance.now();
      const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 10_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(snapshots()).toHaveLength(5);
      expect((await log.diagnosticSnapshot()).some(event => event.event === 'js stall')).toBe(true);
      clock.mockRestore();
    } finally { stop(); }
  });
  it("records both clocks and lifecycle distance for a foreground timer gap", async () => {
    vi.useFakeTimers();
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const log = await import('./localDiagnostics');
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      now += 80_000;
      vi.setSystemTime(Date.now() + 100_000);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await log.diagnosticSnapshot()).find(event => event.event === 'js stall')?.fields)
        .toEqual({ elapsedMs: 78_000, wallElapsedMs: 100_000, lifecycleElapsedMs: 80_000 });
      const change = lifecycle.listen.mock.calls[0][1];
      change('background');
      now += 600_000;
      await vi.advanceTimersByTimeAsync(2_000);
      change('active');
      now += 2_000;
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await log.diagnosticSnapshot()).filter(event => event.event === 'js stall')).toHaveLength(1);
    } finally { stop(); clock.mockRestore(); }
  });
  it.each([false, true])(
    "stops collection throughout a delayed opt-out (save fails: %s)",
    async (fails) => {
      vi.useFakeTimers();
      const log = await import("./localDiagnostics");
      const debug = await import("./mobileDebugLog");
      const stop = log.startLocalDiagnostics();
      await log.hydrateDiagnostics();
      await log.flushDiagnostics();
      const before = await log.diagnosticSnapshot();
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      storage.setItem.mockImplementationOnce(
        () =>
          new Promise<void>((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      const pending = log.setDiagnosticsEnabled(false);
      const outcome = pending.catch(() => {});
      expect(debug.mobileDebugEnabled()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(4000);
      debug.mobileDebugLog("debug", "recovery", "after opt-out");
      log.recordDiagnostic("relay connection error");
      if (fails) reject(new Error("save failed"));
      else resolve();
      await outcome;
      expect(log.diagnosticsEnabled()).toBe(fails);
      await log.flushDiagnostics();
      expect(
        files.append.mock.calls.map(([batch]) => batch).join(""),
      ).not.toContain("after opt-out");
      expect(await log.diagnosticSnapshot()).toEqual(before);
      expect(vi.getTimerCount()).toBe(fails ? 2 : 0);
      stop();
    },
  );
  it("prunes on disabled startup and foreground without recording or starting a probe", async () => {
    vi.useFakeTimers();
    storage.getItem.mockResolvedValue(
      JSON.stringify({ enabled: false, events: [] }),
    );
    files.prune.mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    await log.hydrateDiagnostics();
    await log.flushDiagnostics();
    expect(files.prune).toHaveBeenCalledTimes(1);
    const change = lifecycle.listen.mock.calls[0][1];
    change("background");
    change("active");
    await log.flushDiagnostics();
    expect(files.prune).toHaveBeenCalledTimes(2);
    expect(files.append).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
  it.each([false, true])(
    "keeps the previous preference when saving %s fails",
    async (next) => {
      storage.getItem.mockResolvedValue(
        JSON.stringify({ enabled: !next, events: [] }),
      );
      const log = await import("./localDiagnostics");
      await log.hydrateDiagnostics();
      storage.setItem.mockRejectedValueOnce(new Error("storage unavailable"));
      await expect(log.setDiagnosticsEnabled(next)).rejects.toThrow(
        "storage unavailable",
      );
      expect(log.diagnosticsEnabled()).toBe(!next);
      await log.flushDiagnostics();
      expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1]).enabled).toBe(
        !next,
      );
    },
  );
  it("runs no probe while off and stops it immediately after a durable opt-out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "0");
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    await log.hydrateDiagnostics();
    expect(vi.getTimerCount()).toBe(0);
    await log.setDiagnosticsEnabled(true);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(
      files.append.mock.calls.some(([batch]) =>
        batch.includes("render metrics"),
      ),
    ).toBe(true);
    await log.setDiagnosticsEnabled(false);
    expect(vi.getTimerCount()).toBe(0);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("records native interruptions only during enabled diagnostics and detaches when stopped", async () => {
    vi.useFakeTimers();
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "0");
    const diagnostics = await import("./holdToTalkDiagnostics");
    const subscribe = diagnostics.startHoldToTalkDiagnostics;
    const remove = vi.fn();
    const addListener = vi.fn((_name: string, _callback: (event: unknown) => void) => ({ remove }));
    const spy = vi.spyOn(diagnostics, "startHoldToTalkDiagnostics").mockImplementation(() =>
      subscribe(() => ({ holdInterruptionDiagnosticsSupported: true, addListener })),
    );
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      expect(addListener).not.toHaveBeenCalled();
      await log.setDiagnosticsEnabled(true);
      await log.setDiagnosticsEnabled(true);
      expect(addListener).toHaveBeenCalledOnce();
      const emit = addListener.mock.calls[0]![1];
      emit({ source: "windowChanged", holdId: "1234ABCD" });
      await log.setDiagnosticsEnabled(false);
      expect(remove).toHaveBeenCalledOnce();
      emit({ source: "gestureCancelled" });
      await log.flushDiagnostics();
      const batch = files.append.mock.calls.map(([value]) => value).join("");
      expect(batch).toContain("windowChanged");
      expect(batch).not.toContain("gestureCancelled");
      await log.setDiagnosticsEnabled(true);
      expect(addListener).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      spy.mockRestore();
    }
    expect(remove).toHaveBeenCalledTimes(2);
  });
  it("pauses foreground-only loop sampling while the app is not active", async () => {
    vi.useFakeTimers();
    const log = await import("./localDiagnostics");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      expect(vi.getTimerCount()).toBe(2);
      const change = lifecycle.listen.mock.calls[0][1];
      change("background");
      expect(vi.getTimerCount()).toBe(1);
      change("active");
      expect(vi.getTimerCount()).toBe(2);
    } finally { stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });
  it("persists detailed local errors but exposes only the whitelist to upload", async () => {
    const log = await import("./localDiagnostics");
    const debug = await import("./mobileDebugLog");
    await log.hydrateDiagnostics();
    debug.mobileDebugLog(
      "error",
      "device-link",
      "relay connection error",
      new Error("socket timed out Bearer hidden-secret"),
    );
    debug.mobileDebugLog("debug", "recovery", "snapshot applied", {
      elapsedMs: 456,
      count: 12,
    });
    await log.flushDiagnostics();
    const batch = files.append.mock.calls[0][0];
    expect(batch).toContain("socket timed out");
    expect(batch).toContain("snapshot applied");
    expect(batch).not.toContain("hidden-secret");
    expect(await log.diagnosticSnapshot()).toEqual([
      { at: expect.any(Number), event: "relay connection error", fields: {} },
    ]);
    await log.setDiagnosticsEnabled(false);
    files.append.mockClear();
    debug.mobileDebugLog("debug", "scroll", "disabled event");
    await log.flushDiagnostics();
    expect(files.append).not.toHaveBeenCalled();
  });
  it("bounds detailed buffers while disk is slow and records the overflow", async () => {
    const log = await import("./localDiagnostics");
    const { mobileDebugLog } = await import("./mobileDebugLog");
    await log.hydrateDiagnostics();
    let release!: () => void;
    storage.setItem.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    mobileDebugLog("info", "lifecycle", "app active");
    const first = log.flushDiagnostics();
    await Promise.resolve();
    for (let i = 0; i < 180; i++)
      mobileDebugLog("debug", "recovery", "x".repeat(4000));
    const later = log.flushDiagnostics();
    expect(files.append).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, later]);
    expect(files.append).toHaveBeenCalledTimes(2);
    expect(files.append.mock.calls[1][0].length).toBeLessThan(513 * 1024);
    expect(files.append.mock.calls[1][0]).toContain("debug records lost");
  });
  it("skips rewriting AsyncStorage on debug-file-only flushes when events and override are unchanged", async () => {
    const log = await import("./localDiagnostics");
    const { mobileDebugLog } = await import("./mobileDebugLog");
    await log.hydrateDiagnostics();
    storage.setItem.mockClear();
    files.append.mockClear();
    mobileDebugLog("debug", "performance", "render metrics", { count: 1 });
    await log.flushDiagnostics();
    expect(files.append).toHaveBeenCalledTimes(1);
    expect(storage.setItem).not.toHaveBeenCalled();
    mobileDebugLog("info", "lifecycle", "app active");
    await log.flushDiagnostics();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });
  it("recovers after file failure and reports a gap without blocking the opt-out", async () => {
    const log = await import("./localDiagnostics");
    const { mobileDebugLog } = await import("./mobileDebugLog");
    await log.hydrateDiagnostics();
    mobileDebugLog("debug", "recovery", "failed batch");
    files.append.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(log.setDiagnosticsEnabled(false)).rejects.toThrow("disk full");
    expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1]).enabled).toBe(
      false,
    );
    await log.flushDiagnostics();
    expect(files.append.mock.calls.at(-1)![0]).toContain("debug records lost");
  });
  it("turns recording off without clearing retained logs", async () => {
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    log.recordDiagnostic("app active");
    await log.setDiagnosticsEnabled(false);
    expect(log.diagnosticsEnabled()).toBe(false);
    const saved = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
    expect(saved.enabled).toBe(false);
    expect(saved.events).toHaveLength(1);
  });
  it.each([false, true])(
    "cleans the export cache after sharing (failure=%s)",
    async (fails) => {
      const log = await import("./localDiagnostics");
      await log.hydrateDiagnostics();
      log.recordDiagnostic(
        "relay connection error",
        new Error("private token"),
      );
      if (fails) files.share.mockRejectedValueOnce(new Error("share failed"));
      if (fails)
        await expect(log.exportDiagnostics()).rejects.toThrow("share failed");
      else await log.exportDiagnostics();
      expect(files.remove).toHaveBeenCalledOnce();
      expect(files.copy).toHaveBeenCalledOnce();
      await log.exportDiagnostics();
      expect(files.share).toHaveBeenCalledTimes(2);
    },
  );
  it("is off by default in normal builds", async () => {
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "");
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    expect(log.diagnosticsEnabled()).toBe(false);
  });
  it("prunes expired and future records before persisting and exporting", async () => {
    const now = Date.now();
    storage.getItem.mockResolvedValue(
      JSON.stringify({
        events: [
          { at: now - 8 * 86400_000, event: "app started" },
          { at: now + 86400_000, event: "app started" },
          { at: now, event: "app active" },
        ],
      }),
    );
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    expect(await log.diagnosticSnapshot()).toEqual([
      { at: now, event: "app active", fields: {} },
    ]);
    await log.flushDiagnostics();
    expect(
      JSON.parse(storage.setItem.mock.calls.at(-1)![1]).events,
    ).toHaveLength(1);
  });
  it("does not enable a corrupt opt-out record", async () => {
    storage.getItem.mockResolvedValue('{"enabled":"false"}');
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    expect(log.diagnosticsEnabled()).toBe(false);
  });
  it("does not record before hydration and bounds persisted events", async () => {
    const log = await import("./localDiagnostics");
    log.recordDiagnostic("relay connection error", "private");
    await log.hydrateDiagnostics();
    for (let i = 0; i < 700; i++) log.recordDiagnostic("app active");
    await log.flushDiagnostics();
    const saved = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
    expect(saved.events).toHaveLength(500);
    expect(saved.enabled).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("private");
  });
  it("evicts the oldest records so a full deep-stack journal survives a restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_780_000_000_000);
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "0");
    const frames = Object.fromEntries(JS_ERROR_FRAME_KEYS.map((key) => [key, 999_999]));
    const log = await import("./localDiagnostics");
    await log.setDiagnosticsEnabled(true, { autoClose: true, requestId: "card" });
    const openedAt = Date.now();
    for (let i = 0; i < 500; i++) {
      vi.advanceTimersByTime(1);
      log.recordDiagnostic("js error", { kind: "render", name: "Error", component: "group-latest", reason: "react_error_185", ...frames });
    }
    const newest = Date.now();
    await log.flushDiagnostics();
    const saved: string = storage.setItem.mock.calls.at(-1)![1];
    expect(saved.length).toBeLessThanOrEqual(256_000);
    expect(saved.length).toBeGreaterThan(250_000);

    // reset-modules: relaunch the app from the persisted snapshot
    vi.resetModules();
    storage.getItem.mockResolvedValue(saved);
    const reopened = await import("./localDiagnostics");
    const restored = await reopened.diagnosticSnapshot();
    expect(reopened.diagnosticsEnabled()).toBe(true);
    expect(restored.at(-1)).toMatchObject({ at: newest, fields: { line16: 999_999, column16: 999_999 } });
    expect(restored).toHaveLength(JSON.parse(saved).events.length);
    expect(restored[0]!.at).toBe(newest - restored.length + 1);
    expect(reopened.diagnosticCardOpenedAt("card")).toBe(openedAt);

    await reopened.setDiagnosticsEnabled(false);
    const optedOut: string = storage.setItem.mock.calls.at(-1)![1];
    expect(optedOut.length).toBeLessThanOrEqual(256_000);
    expect(JSON.parse(optedOut)).toMatchObject({ enabled: false, events: restored });
  });
  it("retains an explicit opt-out across launches", async () => {
    storage.getItem.mockResolvedValue(
      JSON.stringify({ enabled: false, events: [] }),
    );
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    log.recordDiagnostic("app started");
    await log.flushDiagnostics();
    expect(log.diagnosticsEnabled()).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
  it("fails closed on an unreadable store", async () => {
    storage.getItem.mockRejectedValue(new Error("unavailable"));
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    expect(log.diagnosticsEnabled()).toBe(false);
  });
  it("orders clear after an older in-flight save", async () => {
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    let release!: () => void;
    storage.setItem.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    log.recordDiagnostic("app started");
    const first = log.flushDiagnostics();
    await Promise.resolve();
    const cleared = log.clearDiagnostics();
    release();
    await Promise.all([first, cleared]);
    expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1]).events).toEqual(
      [],
    );
  });
  it("reports failed writes and retries on the next flush", async () => {
    const log = await import("./localDiagnostics");
    await log.hydrateDiagnostics();
    storage.setItem.mockRejectedValueOnce(new Error("disk full"));
    log.recordDiagnostic("app started");
    await expect(log.flushDiagnostics()).rejects.toThrow("disk full");
    await log.flushDiagnostics();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });
  it("throttles periodic AsyncStorage snapshot writes while continuing 2s debug file appends", async () => {
    vi.useFakeTimers();
    const log = await import("./localDiagnostics");
    const { mobileDebugLog } = await import("./mobileDebugLog");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      await log.flushDiagnostics();
      storage.setItem.mockClear();
      files.append.mockClear();

      for (let i = 0; i < 10; i += 1) {
        mobileDebugLog("error", "device-link", "relay connection error");
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(files.append.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect((await log.diagnosticSnapshot()).filter((event) => event.event === "relay connection error")).toHaveLength(10);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      const saved = JSON.parse(storage.setItem.mock.calls[0]![1]);
      expect(saved.events.filter((event: { event: string }) => event.event === "relay connection error")).toHaveLength(10);
    } finally {
      stop();
    }
  });
  it("flushes throttled AsyncStorage snapshots immediately on backgrounding, preference change, or explicit flush", async () => {
    vi.useFakeTimers();
    const log = await import("./localDiagnostics");
    const { mobileDebugLog } = await import("./mobileDebugLog");
    const stop = log.startLocalDiagnostics();
    try {
      await log.hydrateDiagnostics();
      await log.flushDiagnostics();
      storage.setItem.mockClear();
      files.append.mockClear();

      mobileDebugLog("error", "device-link", "relay connection error");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(files.append).toHaveBeenCalledTimes(1);
      expect(storage.setItem).not.toHaveBeenCalled();

      const change = lifecycle.listen.mock.calls[0]![1];
      change("background");
      await Promise.resolve();
      await Promise.resolve();
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      expect(JSON.parse(storage.setItem.mock.calls[0]![1]).events.some((event: { event: string }) => event.event === "relay connection error")).toBe(true);

      storage.setItem.mockClear();
      mobileDebugLog("error", "device-link", "relay connection error");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(storage.setItem).not.toHaveBeenCalled();

      await log.setDiagnosticsEnabled(false);
      expect(storage.setItem).toHaveBeenCalledTimes(1);
      expect(JSON.parse(storage.setItem.mock.calls[0]![1]).enabled).toBe(false);
    } finally {
      stop();
    }
  });

  it("includes stored native crashes in upload snapshot and export even when debug recording is off, and clears them on clearDiagnostics", async () => {
    vi.stubEnv("EXPO_PUBLIC_CINDY_DIAGNOSTICS", "");
    const native = await import("./nativeCrashDiagnostics");
    const clearNative = vi.fn(async () => true);
    const crashAt = Date.now() - 5_000;
    native.setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({
        readCrashRecords: async () =>
          JSON.stringify([
            {
              id: "exit:1:700",
              source: "exit_info",
              timestampMs: crashAt,
              pid: 700,
              reason: "native_crash",
              status: 11,
              foreground: true,
              pssBucket: "256m-512m",
              detailTrace: "native-tombstone: SIGSEGV, libhermes.so",
              autoReported: false,
            },
          ]),
        clearStoredCrashes: clearNative,
      }),
      launchStorage: null,
    });
    try {
      const log = await import("./localDiagnostics");
      const snapshot = await log.diagnosticSnapshot();
      expect(log.diagnosticsEnabled()).toBe(false);
      expect(snapshot).toEqual([
        {
          at: crashAt,
          event: "native crash",
          fields: {
            exitId: "exit:1:700",
            source: "exit_info",
            reason: "native_crash",
            status: 11,
            foreground: "true",
            sizeBucket: "256m-512m",
            trace: "native-tombstone: SIGSEGV, libhermes.so",
          },
        },
      ]);

      await log.exportDiagnostics();
      expect(files.write).toHaveBeenCalledTimes(1);
      expect(String(files.write.mock.calls[0]![0])).toContain("native-tombstone: SIGSEGV, libhermes.so");

      await log.clearDiagnostics();
      expect(clearNative).toHaveBeenCalledTimes(1);
    } finally {
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage: null });
    }
  });

  it("retains distinct native exits with the same timestamp and reason", async () => {
    const native = await import("./nativeCrashDiagnostics");
    const timestampMs = Date.now() - 5000;
    native.setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({
        readCrashRecords: async () => JSON.stringify([1, 2, 2].map(pid => ({
          id: `exit:${timestampMs}:${pid}`, pid, timestampMs, source: "exit_info", reason: "signaled", status: 9,
        }))),
      }),
    });
    try {
      const log = await import("./localDiagnostics");
      expect((await log.diagnosticSnapshot()).map(item => item.fields.exitId)).toEqual([
        `exit:${timestampMs}:1`, `exit:${timestampMs}:2`,
      ]);
    } finally {
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null });
    }
  });

  it("retains older stored crashes in diagnosticSnapshot even when 500 newer routine events exist", async () => {
    const now = Date.now();
    const crashAt = now - 60_000;
    storage.getItem.mockResolvedValue(
      JSON.stringify({
        enabled: true,
        events: Array.from({ length: 500 }, (_, index) => ({
          at: now - 10_000 + index,
          event: "app active",
          fields: {},
        })),
      }),
    );
    const native = await import("./nativeCrashDiagnostics");
    native.setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({
        readCrashRecords: async () =>
          JSON.stringify([
            {
              id: "exit:old:701",
              source: "exit_info",
              timestampMs: crashAt,
              pid: 701,
              reason: "anr",
              status: 0,
              foreground: true,
              autoReported: false,
            },
          ]),
      }),
      launchStorage: null,
    });
    try {
      const log = await import("./localDiagnostics");
      const snapshot = await log.diagnosticSnapshot();
      expect(snapshot).toHaveLength(500);
      expect(snapshot[0]).toMatchObject({
        at: crashAt,
        event: "native crash",
        fields: { reason: "anr" },
      });
    } finally {
      native.setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage: null });
    }
  });
});
