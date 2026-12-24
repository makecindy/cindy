import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeStoredCrashDiagnostics,
  clearStoredCrashDiagnostics,
  coalesceNativeCrashRecords,
  createExpoLaunchCrashStorage,
  parseLaunchJsCrashRecords,
  parseNativeCrashRecords,
  persistLaunchWindowJsCrash,
  readStoredCrashDiagnostics,
  setCrashDiagnosticsTestOverrides,
  supportsCrashScene,
  updateCrashScene,
  type ExpoFileSystemLike,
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
      "render",
      {
        name: "RangeError",
        component: "session-messages",
        reason: "invalid_time_value",
        source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
        stage: "launch",
        line1: 1,
        column1: 400,
      },
      now - 1_000,
    );
    persistLaunchWindowJsCrash(
      "render",
      { name: "RangeError", line1: 1, column1: 400 },
      now - 750,
    );
    persistLaunchWindowJsCrash(
      "uncaught",
      { name: "RangeError", line1: 1, column1: 400 },
      now - 500,
    );

    const snapshot = await readStoredCrashDiagnostics(now);
    expect(snapshot.nativeCrashes).toHaveLength(1);
    expect(snapshot.launchJsCrashes).toHaveLength(1);
    expect(snapshot.launchJsCrashes[0]).toMatchObject({
      kind: "render",
      name: "RangeError",
      component: "session-messages",
      reason: "invalid_time_value",
      source: "ota:9a73f4be6e2a44a8a749e812c96a6770",
      stage: "launch",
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

  it("keeps 24 unique native exits and validates the scene before use", () => {
    const now = 1_750_000_000_000;
    const rows = Array.from({ length: 30 }, (_, index) => ({
      id: `exit:${now}:${index + 1}`, source: "exit_info", reason: "signaled", status: 9,
      pid: index + 1, timestampMs: now, scene: index ? "active|session|heap=low|age=1s" : "private",
    }));
    const parsed = parseNativeCrashRecords([rows[0], ...rows], now);
    expect(parsed).toHaveLength(24);
    expect(parsed[0]!.scene).toBeUndefined();
    expect(parsed[0]!.foreground).toBeUndefined();
    expect(parsed[1]!.scene).toBe("active|session|heap=low|age=1s");
  });

  it("retains verified identity after a clock rollback and drops malformed evidence independently", () => {
    const now = 1_750_000_000_000;
    const origin = "1.2.3(42)@12345678123412341234123456789abc|start=u|sample=u";
    const scene = "background|session|heap=low|age=u";
    const row = { id: "exit:1:2", source: "exit_info", reason: "anr", timestampMs: now, origin, scene };
    const parse = (extra: Partial<typeof row>) => parseNativeCrashRecords([{ ...row, ...extra }], now)[0]!;
    expect(parse({})).toMatchObject({ origin, scene });
    const invalidScene = parse({ scene: scene.replace("age=u", "age=private") });
    expect(invalidScene.origin).toBe(origin);
    expect(invalidScene.scene).toBeUndefined();
    const invalidOrigin = parse({ origin: origin.replace("sample=u", "sample=/private") });
    expect(invalidOrigin.scene).toBe(scene);
    expect(invalidOrigin.origin).toBeUndefined();
  });

  it("keeps background CPU evidence only for validated excessive resource exits", () => {
    const now = 1_750_000_000_000;
    const work = "cpu=15000/60000|bg=300000|svc=none|link=online|win=u|q=u/u|rc=u|retry=u|io=u|to=u|thr=net|js=100|by=native";
    const resource = "main|cpu=31%|win=300s|bg=601s|limit=25%";
    const row = { id: "exit:1:2", source: "exit_info", reason: "excessive_resource", timestampMs: now, work, resource };
    const parse = (extra: Record<string, unknown>) => parseNativeCrashRecords([{ ...row, ...extra }], now)[0]!;
    expect(parse({})).toMatchObject({ work, resource });
    expect(parse({ resource: "webview|cpu" }).resource).toBe("webview|cpu");
    expect(parse({ resource: "main|Bearer private" }).resource).toBeUndefined();
    expect(parse({ resource: `${resource}\nprivate` }).resource).toBeUndefined();
    expect(parse({ reason: "low_memory" }).resource).toBeUndefined();
    expect(parse({ work: work.replace("thr=net", "thr=private") }).work).toBeUndefined();
    expect(parse({ work: work.replace("|by=native", "") }).work).toBeUndefined();
    expect(parse({ work: work.slice(0, work.indexOf("|thr=")) }).work).toBe(work.slice(0, work.indexOf("|thr=")));
  });

  it("probes the bridge and tolerates old or failing native builds", () => {
    setCrashDiagnosticsTestOverrides({ nativeModule: () => ({ readCrashRecords: async () => "[]" }) });
    expect(supportsCrashScene()).toBe(false);
    expect(() => updateCrashScene("active", "home")).not.toThrow();
    const update = vi.fn(async () => { throw new Error("unavailable"); });
    setCrashDiagnosticsTestOverrides({ nativeModule: () => ({ updateCrashScene: update }) });
    expect(supportsCrashScene()).toBe(true);
    updateCrashScene("active", "home");
    expect(update).toHaveBeenCalledExactlyOnceWith("active", "home", "", "");
  });

  it("keeps launch storage reads read-only, overwrites existing files safely, and supports pre-writeSync builds", async () => {
    const dirs = new Set<string>();
    const files = new Map<string, string>();
    const dirCreateCalls: unknown[] = [];
    const fileCreateCalls: unknown[] = [];
    const joinUri = (parts: unknown[]) =>
      parts
        .map((part) => (typeof part === "string" ? part : (part as { uri: string }).uri))
        .join("/");

    class FakeDirectory {
      uri: string;
      constructor(...parts: unknown[]) {
        this.uri = joinUri(parts);
      }
      get exists() {
        return dirs.has(this.uri);
      }
      create(options?: { intermediates?: boolean; idempotent?: boolean }) {
        dirCreateCalls.push(options);
        if (dirs.has(this.uri) && !options?.idempotent) throw new Error("directory exists");
        dirs.add(this.uri);
      }
    }

    class FakeFile {
      uri: string;
      constructor(...parts: unknown[]) {
        this.uri = joinUri(parts);
      }
      get exists() {
        return files.has(this.uri);
      }
      create(options?: { intermediates?: boolean; overwrite?: boolean }) {
        fileCreateCalls.push(options);
        if (files.has(this.uri) && !options?.overwrite) throw new Error("file exists");
        files.set(this.uri, "");
      }
      textSync() {
        return files.get(this.uri) ?? "";
      }
      async text() {
        return files.get(this.uri) ?? "";
      }
      writeSync(value: string) {
        files.set(this.uri, value);
      }
      delete() {
        files.delete(this.uri);
      }
    }

    const fsMock: ExpoFileSystemLike = {
      Directory: FakeDirectory,
      File: FakeFile,
      Paths: { document: { uri: "file:///documents" } },
    };
    const storage = createExpoLaunchCrashStorage(fsMock)!;
    expect(storage.readSync()).toBeNull();
    expect(await storage.readAsync()).toBeNull();
    storage.remove();
    expect(dirCreateCalls).toHaveLength(0);

    storage.writeSync('[{"first":1}]');
    expect(dirCreateCalls).toEqual([{ intermediates: true, idempotent: true }]);
    expect(fileCreateCalls).toEqual([{ intermediates: true, overwrite: true }]);
    expect(storage.readSync()).toBe('[{"first":1}]');
    expect(await storage.readAsync()).toBe('[{"first":1}]');

    storage.writeSync('[{"second":2}]');
    expect(storage.readSync()).toBe('[{"second":2}]');

    storage.remove();
    expect(storage.readSync()).toBeNull();

    const legacyWrites: string[] = [];
    class LegacyFile {
      uri: string;
      constructor(...parts: unknown[]) {
        this.uri = joinUri(parts);
      }
      get exists() {
        return files.has(this.uri);
      }
      create() {
        files.set(this.uri, "");
      }
      write(value: string) {
        legacyWrites.push(value);
        files.set(this.uri, value);
      }
      textSync() {
        return files.get(this.uri) ?? "";
      }
      delete() {
        files.delete(this.uri);
      }
    }
    const legacyStorage = createExpoLaunchCrashStorage({
      Directory: FakeDirectory,
      File: LegacyFile,
      Paths: { document: { uri: "file:///documents" } },
    })!;
    legacyStorage.writeSync('[{"legacy":true}]');
    expect(legacyWrites).toEqual(['[{"legacy":true}]']);
    expect(legacyStorage.readSync()).toBe('[{"legacy":true}]');
  });

  it("drops unallowlisted launch crash context fields while preserving valid records", () => {
    const now = 1_750_000_000_000;
    const parsed = parseLaunchJsCrashRecords(
      [
        {
          id: "launch-js:1:render:TypeError:1:10",
          timestampMs: now - 1_000,
          kind: "render",
          name: "TypeError",
          stage: "runtime",
          component: "PrivateScreen",
          reason: "secret user message",
          source: "ota:invalid",
          line1: 1,
          column1: 10,
          autoReported: false,
        },
      ],
      now,
    );
    expect(parsed).toEqual([
      {
        id: "launch-js:1:render:TypeError:1:10",
        timestampMs: now - 1_000,
        kind: "render",
        name: "TypeError",
        stage: "runtime",
        line1: 1,
        column1: 10,
        autoReported: false,
      },
    ]);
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

  it("coalesces bare synthetic native tombstone duplicates of the same pid within the merge window without dropping distinct crashes", () => {
    const base = 1_750_000_000_000;
    const frames = "native-fault: tid=10630 signal=5 code=1\n#0 pc 31118f8 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)";
    const coalesced = coalesceNativeCrashRecords([
      {
        id: `exit:${base - 418}:10630`,
        source: "exit_info",
        timestampMs: base - 418,
        pid: 10630,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: frames,
        autoReported: false,
      },
      {
        id: `exit:${base}:10630`,
        source: "exit_info",
        timestampMs: base,
        pid: 10630,
        reason: "native_crash",
        status: 5,
        foreground: true,
        pssBucket: "256m-512m",
        detailTrace: "native-tombstone-signals: SIGTRAP",
        autoReported: true,
      },
      {
        id: `exit:${base - 701}:7521`,
        source: "exit_info",
        timestampMs: base - 701,
        pid: 7521,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: "native-tombstone-signals: SIGSEGV",
        autoReported: true,
      },
      {
        id: `exit:${base}:7521`,
        source: "exit_info",
        timestampMs: base,
        pid: 7521,
        reason: "native_crash",
        status: 0,
        foreground: true,
        pssBucket: "512m-1g",
        autoReported: true,
      },
      {
        id: `exit:${base - 15_001}:10630`,
        source: "exit_info",
        timestampMs: base - 15_001,
        pid: 10630,
        reason: "native_crash",
        status: 0,
        foreground: false,
        autoReported: false,
      },
      {
        id: `exit:${base + 2_001}:10630`,
        source: "exit_info",
        timestampMs: base + 2_001,
        pid: 10630,
        reason: "native_crash",
        status: 0,
        foreground: false,
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:99999`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 99999,
        reason: "native_crash",
        status: 0,
        foreground: false,
        autoReported: false,
      },
      {
        id: `exit:${base - 200}:44444`,
        source: "exit_info",
        timestampMs: base - 200,
        pid: 44444,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: "native-trace: missing",
        autoReported: false,
      },
      {
        id: `exit:${base}:44444`,
        source: "exit_info",
        timestampMs: base,
        pid: 44444,
        reason: "native_crash",
        status: 11,
        foreground: false,
        pssBucket: "128m-256m",
        detailTrace: "native-tombstone-signals: SIGSEGV",
        autoReported: false,
      },
    ]);

    expect(coalesced.records.map((item) => item.id)).toEqual([
      `exit:${base}:10630`,
      `exit:${base}:7521`,
      `exit:${base - 15_001}:10630`,
      `exit:${base + 2_001}:10630`,
      `exit:${base - 300}:99999`,
      `exit:${base}:44444`,
    ]);
    expect(coalesced.records[0]!.detailTrace).toBe(frames);
    expect(coalesced.records[1]!.detailTrace).toBe("native-tombstone-signals: SIGSEGV");
    expect(coalesced.records[5]!.detailTrace).toBe("native-tombstone-signals: SIGSEGV");
    expect(coalesced.alreadyReportedDuplicateIds).toEqual([`exit:${base - 418}:10630`]);
    expect(coalesced.duplicateIdsByRecordId.get(`exit:${base}:44444`)).toEqual([`exit:${base - 200}:44444`]);
  });

  it("never downgrades verified native trace evidence with unallowlisted tokens or header-only fault markers", () => {
    const base = 1_750_000_000_000;
    const shortFrames = "native-fault: tid=500 signal=5 code=1\n#0 pc 100 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)";
    const longFrames = `${shortFrames}\n#1 pc 200 libart.so (BuildId: 298539d9daaea83188522f66332f547a)`;
    const coalesced = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:501`,
        source: "exit_info",
        timestampMs: base,
        pid: 501,
        reason: "native_crash",
        status: 5,
        foreground: true,
        detailTrace: "native-tombstone-signals: SIGTRAP",
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:501`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 501,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: "native-fault: tid=501 signal=5 code=1",
        autoReported: false,
      },
      {
        id: `exit:${base}:502`,
        source: "exit_info",
        timestampMs: base,
        pid: 502,
        reason: "native_crash",
        status: 5,
        foreground: true,
        detailTrace: "native-trace: truncated\nnative-tombstone-libs: libhermes.so",
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:502`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 502,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: "native-tombstone-system: libunallowlisted_vendor.so",
        autoReported: false,
      },
      {
        id: `exit:${base}:503`,
        source: "exit_info",
        timestampMs: base,
        pid: 503,
        reason: "native_crash",
        status: 5,
        foreground: true,
        detailTrace: shortFrames,
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:503`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 503,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: longFrames,
        autoReported: false,
      },
    ]);

    expect(coalesced.records.map((item) => [item.id, item.detailTrace])).toEqual([
      [`exit:${base}:501`, "native-tombstone-signals: SIGTRAP"],
      [`exit:${base}:502`, "native-trace: truncated\nnative-tombstone-libs: libhermes.so"],
      [`exit:${base}:503`, longFrames],
    ]);
  });

  it("keeps bare records standalone when pid reuse, incompatible fault signals, ambiguous primaries, or conflicting twins prevent safe attribution", () => {
    const base = 1_750_000_000_000;
    const trapStack = "native-fault: tid=10630 signal=5 code=1\n#0 pc 100 libmonochrome_64.so (BuildId: d015e4a38cd2eefc8c8d853b2972bb0d599114d1)";
    const segvStack = "native-fault: tid=10630 signal=11 code=1\n#0 pc 200 libhermes.so (BuildId: 112233445566778899aabbccddeeff0011223344)";
    const startOrigin = (startMs: number) => `0.1.81(89)@embedded|start=${startMs}|sample=${startMs + 2_000}`;

    const pidReuse = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:10630`,
        source: "exit_info",
        timestampMs: base,
        pid: 10630,
        reason: "native_crash",
        status: 5,
        foreground: true,
        origin: startOrigin(base - 4_000),
        detailTrace: trapStack,
        autoReported: true,
      },
      {
        id: `exit:${base - 9_000}:10630`,
        source: "exit_info",
        timestampMs: base - 9_000,
        pid: 10630,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: segvStack,
        autoReported: false,
      },
    ]);
    expect(pidReuse.records.map((item) => item.id)).toEqual([
      `exit:${base}:10630`,
      `exit:${base - 9_000}:10630`,
    ]);
    expect(pidReuse.alreadyReportedDuplicateIds).toEqual([]);

    const signalMismatchOnly = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:20001`,
        source: "exit_info",
        timestampMs: base,
        pid: 20001,
        reason: "native_crash",
        status: 5,
        foreground: true,
        autoReported: true,
      },
      {
        id: `exit:${base - 300}:20001`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 20001,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: segvStack,
        autoReported: false,
      },
    ]);
    expect(signalMismatchOnly.records).toHaveLength(2);
    expect(signalMismatchOnly.alreadyReportedDuplicateIds).toEqual([]);

    const ambiguousPrimaries = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:30001`,
        source: "exit_info",
        timestampMs: base,
        pid: 30001,
        reason: "native_crash",
        status: 5,
        foreground: true,
        autoReported: false,
      },
      {
        id: `exit:${base + 4_000}:30001`,
        source: "exit_info",
        timestampMs: base + 4_000,
        pid: 30001,
        reason: "native_crash",
        status: 5,
        foreground: true,
        autoReported: false,
      },
      {
        id: `exit:${base - 400}:30001`,
        source: "exit_info",
        timestampMs: base - 400,
        pid: 30001,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: trapStack,
        autoReported: false,
      },
    ]);
    expect(ambiguousPrimaries.records).toHaveLength(3);

    const longerTrapStack = `${trapStack}\n#1 pc 200 libart.so (BuildId: 298539d9daaea83188522f66332f547a)`;
    const consistentTwinA = {
      id: `exit:${base - 200}:30003`,
      source: "exit_info" as const,
      timestampMs: base - 200,
      pid: 30003,
      reason: "native_crash" as const,
      status: 0,
      foreground: false,
      detailTrace: trapStack,
      autoReported: false,
    };
    const consistentTwinB = {
      id: `exit:${base - 350}:30003`,
      source: "exit_info" as const,
      timestampMs: base - 350,
      pid: 30003,
      reason: "native_crash" as const,
      status: 0,
      foreground: false,
      detailTrace: longerTrapStack,
      autoReported: false,
    };
    const consistentPrimary = {
      id: `exit:${base}:30003`,
      source: "exit_info" as const,
      timestampMs: base,
      pid: 30003,
      reason: "native_crash" as const,
      status: 5,
      foreground: true,
      pssBucket: "256m-512m" as const,
      autoReported: false,
    };
    const forwardOrder = coalesceNativeCrashRecords([consistentTwinA, consistentPrimary, consistentTwinB]);
    const reverseOrder = coalesceNativeCrashRecords([consistentTwinB, consistentTwinA, consistentPrimary]);
    expect(forwardOrder.records).toEqual(reverseOrder.records);
    expect(forwardOrder.records[0]!.detailTrace).toBe(longerTrapStack);
    expect(new Set(forwardOrder.duplicateIdsByRecordId.get(consistentPrimary.id))).toEqual(
      new Set([consistentTwinA.id, consistentTwinB.id]),
    );

    const disambiguatedPrimaries = coalesceNativeCrashRecords([
      {
        id: `exit:${base - 400}:30002`,
        source: "exit_info",
        timestampMs: base - 400,
        pid: 30002,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: segvStack,
        autoReported: false,
      },
      {
        id: `exit:${base}:30002`,
        source: "exit_info",
        timestampMs: base,
        pid: 30002,
        reason: "native_crash",
        status: 5,
        foreground: true,
        origin: startOrigin(base - 2_000),
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:30002`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 30002,
        reason: "native_crash",
        status: 11,
        foreground: true,
        origin: startOrigin(base - 10_000),
        autoReported: false,
      },
    ]);
    expect(disambiguatedPrimaries.records.map((item) => [item.id, item.detailTrace])).toEqual([
      [`exit:${base}:30002`, undefined],
      [`exit:${base - 300}:30002`, segvStack],
    ]);

    const conflictingTwins = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:40001`,
        source: "exit_info",
        timestampMs: base,
        pid: 40001,
        reason: "native_crash",
        status: 0,
        foreground: true,
        pssBucket: "512m-1g",
        autoReported: false,
      },
      {
        id: `exit:${base - 200}:40001`,
        source: "exit_info",
        timestampMs: base - 200,
        pid: 40001,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: trapStack,
        autoReported: false,
      },
      {
        id: `exit:${base - 300}:40001`,
        source: "exit_info",
        timestampMs: base - 300,
        pid: 40001,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: segvStack,
        autoReported: false,
      },
    ]);
    expect(conflictingTwins.records).toHaveLength(3);

    const twinAlreadyReported = coalesceNativeCrashRecords([
      {
        id: `exit:${base}:50001`,
        source: "exit_info",
        timestampMs: base,
        pid: 50001,
        reason: "native_crash",
        status: 5,
        foreground: true,
        pssBucket: "256m-512m",
        autoReported: false,
      },
      {
        id: `exit:${base - 250}:50001`,
        source: "exit_info",
        timestampMs: base - 250,
        pid: 50001,
        reason: "native_crash",
        status: 0,
        foreground: false,
        detailTrace: trapStack,
        autoReported: true,
      },
    ]);
    expect(twinAlreadyReported.records).toHaveLength(1);
    expect(twinAlreadyReported.records[0]).toMatchObject({
      id: `exit:${base}:50001`,
      autoReported: true,
      detailTrace: trapStack,
    });
    expect(twinAlreadyReported.alreadyReportedDuplicateIds).toEqual([`exit:${base}:50001`]);
    expect(twinAlreadyReported.foldedIdsByRecordId.get(`exit:${base}:50001`)).toEqual([`exit:${base - 250}:50001`]);
  });
});
