import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeStoredCrashDiagnostics,
  clearStoredCrashDiagnostics,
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

  it("keeps every caller frame of a nested update loop across a relaunch", async () => {
    const launchStorage = memoryLaunchStorage();
    setCrashDiagnosticsTestOverrides({ nativeModule: null, launchStorage });
    persistLaunchWindowJsCrash("render", {
      name: "Error", component: "group-reading", reason: "react_error_185",
      line1: 13494, column1: 97, line16: 978500, column16: 19, line17: 1, column17: 1,
    }, 1_750_000_000_000);
    const [record] = (await readStoredCrashDiagnostics(1_750_000_001_000)).launchJsCrashes;
    expect(record).toMatchObject({ component: "group-reading", line1: 13494, line16: 978500, column16: 19 });
    expect(record).not.toHaveProperty("line17");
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

    const extended = parseNativeCrashRecords(
      JSON.stringify([
        {
          id: "exit:2:4202",
          source: "exit_info",
          timestampMs: now - 2_000,
          pid: 4202,
          reason: "low_memory",
          status: 9,
          foreground: false,
          processClass: "webview",
          autoReported: true,
          tracePendingReport: true,
        },
        {
          id: "exit:3:4203",
          source: "exit_info",
          timestampMs: now - 1_000,
          pid: 4203,
          reason: "anr",
          status: 0,
          foreground: true,
          processClass: "main",
          autoReported: false,
        },
      ]),
      now,
    );
    expect(extended[0]).toMatchObject({ processClass: "webview", tracePendingReport: true });
    expect(extended[1]?.processClass).toBeUndefined();
    expect(extended[1]?.tracePendingReport).toBeUndefined();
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
    for (const kind of ["inherit", "tap", "pool", "kotlin", "expo", "image", "art", "cindy"]) {
      const detailed = `${work.replace("thr=net", `thr=${kind}`)}|top=75/25`;
      expect(parse({ work: detailed }).work).toBe(detailed);
    }
    expect(parse({ work: `${work}|top=u/u` }).work).toBe(`${work}|top=u/u`);
    expect(parse({ work: `${work}|top=99/25` }).work).toBeUndefined();
    expect(parse({ work: `${work}|top=u/25` }).work).toBeUndefined();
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

  it("keeps every launch JS acknowledgement when two acknowledgements overlap", async () => {
    const now = 1_750_000_000_000;
    const launchStorage = memoryLaunchStorage();
    const gate = Promise.resolve();
    launchStorage.readAsync = async () => {
      const snapshot = launchStorage.value;
      await gate;
      await gate;
      return snapshot;
    };
    setCrashDiagnosticsTestOverrides({ nativeModule: () => null, launchStorage });
    persistLaunchWindowJsCrash("render", { name: "TypeError", line1: 1, column1: 10 }, now - 10_000);
    persistLaunchWindowJsCrash("uncaught", { name: "RangeError", line1: 2, column1: 20 }, now - 5_000);
    const { launchJsCrashes } = await readStoredCrashDiagnostics(now);
    expect(launchJsCrashes).toHaveLength(2);
    const [first, second] = launchJsCrashes;
    await Promise.all([
      acknowledgeStoredCrashDiagnostics({ jsIds: [first!.id] }, now),
      acknowledgeStoredCrashDiagnostics({ jsIds: [second!.id] }, now),
    ]);
    const stored = parseLaunchJsCrashRecords(launchStorage.value ?? "[]", now);
    expect(stored).toHaveLength(2);
    expect(stored.every((item) => item.autoReported)).toBe(true);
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

  it("distinguishes an empty native history from a failed read without losing JS crashes", async () => {
    const launchStorage = memoryLaunchStorage();
    setCrashDiagnosticsTestOverrides({
      nativeModule: () => ({ readCrashRecords: async () => "[]" }),
      launchStorage,
    });
    expect(await readStoredCrashDiagnostics()).toEqual({
      nativeCrashes: [],
      launchJsCrashes: [],
    });

    persistLaunchWindowJsCrash("uncaught", { name: "TypeError" });
    for (const nativeModule of [
      null,
      { readCrashRecords: async () => { throw new Error("native failure"); } },
      { readCrashRecords: async () => "[" },
      { readCrashRecords: async () => "{}" },
    ]) {
      setCrashDiagnosticsTestOverrides({ nativeModule: () => nativeModule, launchStorage });
      expect(await readStoredCrashDiagnostics()).toEqual({
        nativeCrashes: [],
        nativeReadFailed: true,
        launchJsCrashes: [expect.objectContaining({ name: "TypeError" })],
      });
    }
  });
});
