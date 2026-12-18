import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeStoredCrashDiagnostics,
  clearStoredCrashDiagnostics,
  parseLaunchJsCrashRecords,
  parseNativeCrashRecords,
  persistLaunchWindowJsCrash,
  readStoredCrashDiagnostics,
  setCrashDiagnosticsTestOverrides,
  type LaunchCrashStorageAdapter,
} from "./nativeCrashDiagnostics";

function memoryLaunchStorage(): LaunchCrashStorageAdapter & { value: string | null } {
  const state: { value: string | null } = { value: null };
  return {
    get value() {
      return state.value;
    },
    set value(next: string | null) {
      state.value = next;
    },
    readSync() {
      return state.value;
    },
    async readAsync() {
      return state.value;
    },
    writeSync(next: string) {
      state.value = next;
    },
    remove() {
      state.value = null;
    },
  };
}

describe("native crash diagnostics parsing and storage", () => {
  afterEach(() => {
    setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage: null });
  });

  beforeEach(() => {
    setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage: null });
  });

  it("parses valid native crash records, drops invalid or expired ones, and redacts trace secrets", () => {
    const now = 1_750_000_000_000;
    const raw = JSON.stringify([
      {
        id: "exit:1:4201",
        source: "exit_info",
        timestampMs: now - 5_000,
        pid: 4201,
        reason: "native_crash",
        status: 11,
        foreground: true,
        pssBucket: "256m-512m",
        exceptionClass: "java.lang.IllegalStateException",
        threadName: "mqt_js_#",
        detailTrace:
          "Authorization: Bearer secret-123\nframe at https://private.example/chat?t=1\nlibhermes.so SIGSEGV",
        autoReported: false,
      },
      {
        id: "exit:1:4201",
        source: "exit_info",
        timestampMs: now - 4_000,
        pid: 4201,
        reason: "anr",
        status: 0,
        foreground: true,
        autoReported: false,
      },
      {
        id: "exit:expired:1",
        source: "exit_info",
        timestampMs: now - 8 * 86_400_000,
        pid: 100,
        reason: "low_memory",
        status: 9,
        foreground: false,
        autoReported: false,
      },
      {
        id: "exit:bad-reason:2",
        source: "exit_info",
        timestampMs: now - 1_000,
        pid: 101,
        reason: "user_requested",
        status: 0,
        foreground: false,
        autoReported: false,
      },
      {
        id: "java:bad-class:3",
        source: "uncaught_java",
        timestampMs: now - 2_000,
        pid: 102,
        reason: "java_crash",
        status: 0,
        foreground: true,
        exceptionClass: "java.lang.Error: secret message",
        autoReported: false,
      },
    ]);

    const parsed = parseNativeCrashRecords(raw, now);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      id: "exit:1:4201",
      source: "exit_info",
      reason: "native_crash",
      status: 11,
      foreground: true,
      pssBucket: "256m-512m",
      exceptionClass: "java.lang.IllegalStateException",
      threadName: "mqt_js_#",
      autoReported: false,
    });
    expect(parsed[0]!.detailTrace).toContain("[redacted credential header]");
    expect(parsed[0]!.detailTrace).toContain("libhermes.so SIGSEGV");
    expect(parsed[0]!.detailTrace).not.toContain("secret-123");
    expect(parsed[0]!.detailTrace).not.toContain("private.example/chat");
    expect(parsed[1]!.id).toBe("java:bad-class:3");
    expect(parsed[1]!.exceptionClass).toBeUndefined();
  });

  it("persists, deduplicates, acknowledges, and clears launch-window JS crashes and native crashes", async () => {
    const now = 1_750_000_000_000;
    const launchStorage = memoryLaunchStorage();
    const ackMock = vi.fn(async () => true);
    const clearMock = vi.fn(async () => true);
    const nativePayload = JSON.stringify([
      {
        id: "exit:100:55",
        source: "exit_info",
        timestampMs: now - 3_000,
        pid: 55,
        reason: "anr",
        status: 0,
        foreground: true,
        pssBucket: "512m-1g",
        detailTrace: "main thread blocked",
        autoReported: false,
      },
    ]);

    setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({
        readCrashRecords: async () => nativePayload,
        acknowledgeAutoReported: ackMock,
        clearStoredCrashes: clearMock,
      }),
      launchStorage,
    });

    persistLaunchWindowJsCrash(
      "uncaught",
      { name: "TypeError", line1: 1, column1: 400 },
      now - 1_000,
    );
    persistLaunchWindowJsCrash(
      "uncaught",
      { name: "TypeError", line1: 1, column1: 400 },
      now - 500,
    );

    const snapshot = await readStoredCrashDiagnostics(now);
    expect(snapshot.nativeCrashes).toHaveLength(1);
    expect(snapshot.launchJsCrashes).toHaveLength(1);
    expect(snapshot.launchJsCrashes[0]).toMatchObject({
      kind: "uncaught",
      name: "TypeError",
      line1: 1,
      column1: 400,
      autoReported: false,
    });

    await acknowledgeStoredCrashDiagnostics(
      {
        nativeIds: [snapshot.nativeCrashes[0]!.id],
        jsIds: [snapshot.launchJsCrashes[0]!.id],
      },
      now,
    );
    expect(ackMock).toHaveBeenCalledExactlyOnceWith(["exit:100:55"]);
    const updatedJs = parseLaunchJsCrashRecords(launchStorage.value ?? "[]", now);
    expect(updatedJs[0]!.autoReported).toBe(true);

    await clearStoredCrashDiagnostics();
    expect(clearMock).toHaveBeenCalledTimes(1);
    expect(launchStorage.value).toBeNull();
  });

  it("degrades smoothly when the native crash module is unavailable or fails", async () => {
    const launchStorage = memoryLaunchStorage();
    setCrashDiagnosticsTestOverrides({
      nativeModule: () => null,
      launchStorage,
    });
    expect(await readStoredCrashDiagnostics()).toEqual({
      nativeCrashes: [],
      launchJsCrashes: [],
    });

    setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({
        readCrashRecords: async () => {
          throw new Error("native failure");
        },
      }),
      launchStorage,
    });
    expect(await readStoredCrashDiagnostics()).toEqual({
      nativeCrashes: [],
      launchJsCrashes: [],
    });
  });
});
