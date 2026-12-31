import { beforeEach, describe, expect, it, vi } from "vitest";
import { ungzip } from "pako";
const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Set<string>(),
  closed: vi.fn(),
  opened: vi.fn(),
  read: vi.fn(),
}));
vi.mock("expo-file-system", () => {
  const uri = (parts: (string | { uri: string })[]) =>
    parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
  class File {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = uri(parts);
    }
    get name() {
      return this.uri.split("/").at(-1)!;
    }
    get exists() {
      return disk.files.has(this.uri);
    }
    get size() {
      return new TextEncoder().encode(disk.files.get(this.uri) ?? "").length;
    }
    create() {
      if (this.exists) throw new Error("exists");
      disk.files.set(this.uri, "");
    }
    writeSync(value: string | Uint8Array, options?: { append: boolean }) {
      const text =
        typeof value === "string" ? value : new TextDecoder().decode(value);
      disk.files.set(
        this.uri,
        (options?.append ? (disk.files.get(this.uri) ?? "") : "") + text,
      );
    }
    async text() { return disk.files.get(this.uri) ?? ""; }
    delete() {
      disk.files.delete(this.uri);
    }
    open() {
      disk.opened(this.uri);
      const bytes = new TextEncoder().encode(disk.files.get(this.uri)!);
      return {
        offset: 0,
        size: bytes.length,
        close: disk.closed,
        async readBytes(length: number) { return this.readBytesSync(length); },
        readBytesSync(length: number) {
          disk.read(length);
          const chunk = bytes.slice(this.offset, this.offset + length);
          this.offset += chunk.length;
          return chunk;
        },
      };
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = uri(parts);
    }
    get exists() {
      return disk.dirs.has(this.uri);
    }
    create() {
      disk.dirs.add(this.uri);
    }
    list() {
      return [...disk.files.keys()]
        .filter((path) => path.startsWith(this.uri + "/"))
        .map((path) => new File(path));
    }
  }
  return {
    File,
    Directory,
    Paths: { document: "file:///documents", cache: "file:///cache" },
  };
});
import { File } from "expo-file-system";
import { diagnosticHoldId, startHoldToTalkDiagnostics } from "./holdToTalkDiagnostics";
import { setMobileDebugSink } from "./mobileDebugLog";
import { serializeMobileDebugRecord } from "./mobileDebugRecord";
import {
  appendMobileDebugFile,
  clearMobileDebugFiles,
  copyMobileDebugFiles,
  pruneMobileDebugFiles,
  DEBUG_FILE_BYTES,
  compressMobileDebugRange,
  createDiagnosticUploadFile,
  clearInterruptedDiagnosticUploads,
} from "./mobileDebugFiles";

beforeEach(() => {
  disk.files.clear();
  disk.dirs.clear();
  disk.closed.mockClear();
  disk.opened.mockClear();
  disk.read.mockClear();
});
describe("bounded debug files readable from the app container", () => {
  it("preserves native hold interruption sources and timings in the phone archive without a mounted input", async () => {
    const sessionId = "a1b2c3d4-1234-4567-89ab-111122223333";
    const remove = vi.fn();
    const addListener = vi.fn((_name: string, _callback: (event: unknown) => void) => ({ remove }));
    expect(startHoldToTalkDiagnostics(() => ({ addListener }))).toBeUndefined();
    expect(addListener).not.toHaveBeenCalled();
    const stop = startHoldToTalkDiagnostics(() => ({ holdInterruptionDiagnosticsSupported: true, addListener }));
    expect(addListener).toHaveBeenCalledExactlyOnceWith("onHoldInterruption", expect.any(Function));
    const emit = addListener.mock.calls[0]![1];
    const sources = [
      "touchCancelled", "gestureCancelled", "gestureFailed", "windowDetached",
      "windowChanged", "releaseWhileDetached", "appBackground", "audioInterruption",
    ];
    const touch = {
      touchX: 334, touchY: 921, touchTravel: 3, touchRadius: 28, touchCount: 1, windowWidth: 669, windowHeight: 951,
    };
    setMobileDebugSink((level, scope, args) => appendMobileDebugFile(serializeMobileDebugRecord(level, scope, args)));
    try {
      for (const source of sources) {
        emit({
          source, holdId: "A1B2C3D4", nativeElapsedMs: 505, touchElapsedMs: 805,
          tapMode: false, targetInWindow: source !== "windowDetached",
          ...(source === "audioInterruption" ? { audioReason: 0 } : {}),
          ...(source === "touchCancelled" ? { resumed: true, ...touch } : {}),
          sessionId, transcript: "private", unexpected: "private",
        });
      }
      emit({ source: "private", holdId: sessionId, tapMode: "private", nativeElapsedMs: -1, audioReason: NaN, resumed: 1, touchX: -4, touchY: 1.5 });
    } finally {
      stop?.();
      setMobileDebugSink(undefined);
    }
    expect(remove).toHaveBeenCalledOnce();
    const chunks: Uint8Array[] = [];
    await compressMobileDebugRange(0, Date.now(), { onChunk: chunk => { chunks.push(chunk); } });
    const contents = ungzip(Buffer.concat(chunks), { to: "string" });
    const records = contents.trim().split("\n").map(line => JSON.parse(line));
    expect(records).toHaveLength(sources.length + 1);
    sources.forEach((source, index) => {
      expect(records[index]).toEqual({
        at: expect.any(Number), level: "warn", scope: "voice",
        args: ["hold-to-talk native interruption", {
          source, holdId: diagnosticHoldId(sessionId), nativeElapsedMs: 505, touchElapsedMs: 805,
          tapMode: false, targetInWindow: source !== "windowDetached",
          ...(source === "audioInterruption" ? { audioReason: 0 } : {}),
          ...(source === "touchCancelled" ? { resumed: true, ...touch } : {}),
        }],
      });
    });
    expect(records.at(-1).args[1]).toEqual({ source: "unknown" });
    expect(contents).not.toContain(sessionId);
    expect(contents).not.toContain("private");
  });

  it("includes only complete records in the chosen range", async () => {
    const now = Date.now();
    const old = JSON.stringify({ at: now - 100_000, args: ["old"] });
    const selected = JSON.stringify({ at: now - 50_000, args: ["selected"] });
    const future = JSON.stringify({ at: now + 1, args: ["future"] });
    appendMobileDebugFile([old, selected, "incomplete", future, ""].join("\n"));
    const chunks: Uint8Array[] = [];
    const size = await compressMobileDebugRange(now - 60_000, now, { onChunk: chunk => { chunks.push(chunk); } });
    expect(size).toBe(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    expect(ungzip(Buffer.concat(chunks), { to: "string" })).toBe(selected + "\n");
    expect(await compressMobileDebugRange(now - 60_000, now)).toBe(size);
  });
  it("skips earlier rotations and yields between 32 KiB reads without losing boundary records", async () => {
    const now = Date.now();
    const since = now - 60_000;
    const dir = "file:///documents/cindy-debug";
    disk.dirs.add(dir);
    const excluded = `${dir}/mobile-debug-${now - 180_000}-0.ndjson`;
    const boundary = `${dir}/mobile-debug-${now - 120_000}-0.ndjson`;
    const latest = `${dir}/mobile-debug-${now - 30_000}-0.ndjson`;
    disk.files.set(excluded, JSON.stringify({ at: now - 170_000 }) + "\n");
    const line = JSON.stringify({ at: since, args: ["中文😀".repeat(200)] }) + "\n";
    const selected = line.repeat(40);
    disk.files.set(boundary, selected);
    disk.files.set(latest, line + '{"at":');
    const chunks: Uint8Array[] = [];
    vi.useFakeTimers();
    try {
      const pending = compressMobileDebugRange(since, now, { onChunk: bytes => { chunks.push(bytes); } });
      expect(disk.opened.mock.calls).toEqual([[boundary]]);
      expect(disk.read).toHaveBeenCalledOnce();
      await vi.runAllTimersAsync();
      const size = await pending;
      expect(disk.opened.mock.calls).toEqual([[boundary], [latest]]);
      expect(disk.read.mock.calls.every(([length]) => length <= 32 * 1024)).toBe(true);
      expect(size).toBe(chunks.reduce((total, bytes) => total + bytes.length, 0));
      expect(ungzip(Buffer.concat(chunks), { to: "string" })).toBe(selected + line);
    } finally { vi.useRealTimers(); }
  });
  it("stops a cancelled estimate at the next yield and closes the file", async () => {
    const line = JSON.stringify({ at: Date.now(), args: ["logs"] }) + "\n";
    appendMobileDebugFile(line.repeat(3000));
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const pending = compressMobileDebugRange(0, Date.now(), { signal: controller.signal });
      const rejected = expect(pending).rejects.toThrow("cancelled");
      controller.abort();
      await vi.runAllTimersAsync();
      await rejected;
      expect(disk.read).toHaveBeenCalledOnce();
      expect(disk.closed).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("cleans only interrupted diagnostic upload archives from the dedicated cache directory", () => {
    const file = createDiagnosticUploadFile("fd0ce681-a7bb-4d0f-98f4-5e94aa954cc5");
    disk.files.set("file:///cache/cindy-phone-diagnostics/unrelated.txt", "keep");
    expect(file.exists).toBe(true);
    expect(() => createDiagnosticUploadFile("../other")).toThrow();
    clearInterruptedDiagnosticUploads();
    expect(file.exists).toBe(false);
    expect(disk.files.get("file:///cache/cindy-phone-diagnostics/unrelated.txt")).toBe("keep");
  });
  it("does not create storage when pruning a never-enabled journal", () => {
    pruneMobileDebugFiles();
    expect(disk.dirs.size).toBe(0);
    expect(disk.files.size).toBe(0);
  });
  it("appends valid detailed lines and exports all chunks, closing input handles", () => {
    appendMobileDebugFile('{"level":"debug"}\n');
    appendMobileDebugFile('{"level":"error"}\n');
    expect(disk.files.size).toBe(1);
    expect([...disk.files.keys()][0]).toMatch(
      /documents\/cindy-debug\/mobile-debug-.*\.ndjson/,
    );
    const out = new File("file:///cache/export.ndjson");
    copyMobileDebugFiles(out);
    expect(disk.files.get(out.uri)).toBe(
      '{"level":"debug"}\n{"level":"error"}\n',
    );
    expect(disk.closed).toHaveBeenCalledOnce();
  });
  it("rotates at byte boundaries and retains at most eight files", () => {
    for (let i = 0; i < 12; i++)
      appendMobileDebugFile(String(i % 10).repeat(DEBUG_FILE_BYTES));
    expect(disk.files.size).toBe(8);
    expect(
      [...disk.files.values()].every(
        (value) => value.length <= DEBUG_FILE_BYTES,
      ),
    ).toBe(true);
    expect(() => appendMobileDebugFile("中".repeat(DEBUG_FILE_BYTES))).toThrow(
      "too large",
    );
  });
  it("prunes expired files, preserves unrelated files and clears only its owned logs", () => {
    appendMobileDebugFile("recent\n");
    const old = `file:///documents/cindy-debug/mobile-debug-${Date.now() - 8 * 86400_000}-0.ndjson`;
    disk.files.set(old, "expired\n");
    disk.files.set("file:///documents/cindy-debug/unrelated.txt", "keep");
    pruneMobileDebugFiles();
    expect(disk.files.has(old)).toBe(false);
    expect([...disk.files.values()]).toContain("recent\n");
    clearMobileDebugFiles();
    expect([...disk.files.entries()]).toEqual([
      ["file:///documents/cindy-debug/unrelated.txt", "keep"],
    ]);
  });
});
