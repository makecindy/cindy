import { describe, expect, it, vi } from "vitest";
import {
  CHUNK_PROBE_MAX_PARTS,
  CHUNK_WINDOW_MAX,
  SNAPSHOT_RETENTION_MS,
  buildChunkProbeRequest,
  buildPeerAttachmentRef,
  chunkAt,
  chunkCount,
  chunkProbePart,
  chunkTransferCapsFields,
  classifyTransferFailure,
  classifyTransferError,
  createAdaptiveWindow,
  isSnapshotRetentionExpired,
  isRawNetworkTransferError,
  parseChunkJournal,
  parseChunkProbeReply,
  parseChunkProbeRequest,
  parseChunkTransferCaps,
  probePeerChunks,
  resumableChunkBytes,
  reusableChunkReceipts,
  runChunkWindow,
  snapshotRetainedUntil,
  type ChunkJournal,
  type ChunkReceipt,
} from "../index.js";

const sha = (n: number) => n.toString(16).padStart(64, "0");
const ticket = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const receipt = (index: number, chunkBytes: number, total: number): ChunkReceipt => {
  const slice = chunkAt(total, chunkBytes, index);
  return {
    ...slice,
    sha256: sha(index + 1),
    ref: buildPeerAttachmentRef({ ticket: ticket(index), size: slice.size, sha256: sha(index + 1) }),
  };
};

describe("chunk transfer capability negotiation", () => {
  it("treats a receiver without the optional fields as the legacy serial flow", () => {
    expect(parseChunkTransferCaps({ version: 1, attachments: true, taskAttachmentMaxBytes: 1 })).toEqual({
      partProbe: false,
      maxParallelParts: 1,
    });
    expect(parseChunkTransferCaps(null)).toEqual({ partProbe: false, maxParallelParts: 1 });
  });

  it("reads the advertised fields and clamps the window to the protocol maximum", () => {
    expect(parseChunkTransferCaps({ ...chunkTransferCapsFields(), maxParallelParts: 64 })).toEqual({
      partProbe: true,
      maxParallelParts: CHUNK_WINDOW_MAX,
    });
    expect(parseChunkTransferCaps({ ...chunkTransferCapsFields(3) })).toEqual({ partProbe: true, maxParallelParts: 3 });
  });

  it("ignores fields from an unknown chunk protocol version", () => {
    expect(parseChunkTransferCaps({ chunkTransfer: 2, partProbe: true, maxParallelParts: 4 })).toEqual({
      partProbe: false,
      maxParallelParts: 1,
    });
  });
});

describe("chunk journal", () => {
  const total = 10 * 1024 + 7;
  const chunkBytes = 1024;
  const journal = (receipts: ChunkReceipt[]): ChunkJournal => ({
    version: 1,
    source: { size: total, mtimeMs: 42 },
    chunkBytes,
    receipts,
  });

  it("sizes resumable chunks so one lost chunk of a 1 GiB file stays under 5%", () => {
    const gib = 1024 ** 3;
    const chunk = resumableChunkBytes(gib, 72 * 1024 ** 2);
    expect(chunk).toBe(26 * 1024 ** 2);
    expect(chunk / gib).toBeLessThan(0.05);
    expect(resumableChunkBytes(10 * 1024 ** 2, 72 * 1024 ** 2)).toBe(4 * 1024 ** 2);
    expect(resumableChunkBytes(64 * gib, 72 * 1024 ** 2)).toBe(32 * 1024 ** 2);
    expect(resumableChunkBytes(gib, 1024)).toBe(1024);
  });

  it("plans the last chunk short", () => {
    expect(chunkCount(total, chunkBytes)).toBe(11);
    expect(chunkAt(total, chunkBytes, 10)).toEqual({ index: 10, offset: 10 * 1024, size: 7 });
  });

  it("round-trips and keeps receipts that still describe the unchanged source", () => {
    const parsed = parseChunkJournal(JSON.stringify(journal([receipt(0, chunkBytes, total), receipt(10, chunkBytes, total)])));
    expect(reusableChunkReceipts(parsed, { size: total, mtimeMs: 42 }, chunkBytes).map((r) => r.index)).toEqual([0, 10]);
  });

  it("drops every receipt when the source file or chunk size changed", () => {
    const parsed = parseChunkJournal(JSON.stringify(journal([receipt(0, chunkBytes, total)])));
    expect(reusableChunkReceipts(parsed, { size: total, mtimeMs: 43 }, chunkBytes)).toEqual([]);
    expect(reusableChunkReceipts(parsed, { size: total + 1, mtimeMs: 42 }, chunkBytes)).toEqual([]);
    expect(reusableChunkReceipts(parsed, { size: total, mtimeMs: 42 }, chunkBytes * 2)).toEqual([]);
  });

  it("rejects corrupt journals and receipts whose slice does not match the plan", () => {
    expect(parseChunkJournal("{")).toBeNull();
    expect(parseChunkJournal(JSON.stringify({ ...journal([]), version: 9 }))).toBeNull();
    const shifted = { ...receipt(1, chunkBytes, total), offset: 3 };
    const parsed = parseChunkJournal(JSON.stringify(journal([shifted, receipt(1, chunkBytes, total)])));
    expect(reusableChunkReceipts(parsed, { size: total, mtimeMs: 42 }, chunkBytes).map((r) => r.offset)).toEqual([1024]);
  });
});

describe("chunk probe", () => {
  it("only accepts tickets the sender asked about", () => {
    const asked = [0, 1].map((n) => chunkProbePart(receipt(n, 1024, 4096))!);
    expect(parseChunkProbeReply({ present: [ticket(1), ticket(9), 5] }, asked)).toEqual(new Set([ticket(1)]));
    expect(parseChunkProbeReply({}, asked)).toEqual(new Set());
  });

  it("validates the request on the receiver", () => {
    const parts = [chunkProbePart(receipt(0, 1024, 4096))!];
    expect(parseChunkProbeRequest(buildChunkProbeRequest(parts))).toEqual(parts);
    expect(() => parseChunkProbeRequest({ op: "probe", parts: [{ ticket: "../x", sha256: sha(1), size: 1 }] })).toThrow(
      "INVALID_PEER_ATTACHMENT",
    );
    expect(() => buildChunkProbeRequest(new Array(CHUNK_PROBE_MAX_PARTS + 1).fill(parts[0]))).toThrow();
  });

  it("asks over one stream connection in batches and always closes it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const parts = Array.from({ length: CHUNK_PROBE_MAX_PARTS + 3 }, (_, n) => ({ ticket: ticket(n), sha256: sha(n + 1), size: 1 }));
    const connection = ticket(9999);
    const present = await probePeerChunks(async (request) => {
      calls.push(request);
      if (request.action === "stream-open") return { ok: true, result: { connection } };
      if (request.action === "close") return { ok: true, result: null };
      const inner = JSON.parse(request.payload as string).args[0].request as { parts: Array<{ ticket: string }> };
      return { ok: true, result: JSON.stringify({ ok: true, result: { present: inner.parts.filter((_, i) => i % 2 === 0).map((p) => p.ticket) } }) };
    }, parts);
    expect(calls.map((c) => c.action)).toEqual(["stream-open", "stream-rpc", "stream-rpc", "close"]);
    expect(present.size).toBe(Math.ceil(CHUNK_PROBE_MAX_PARTS / 2) + 2);
  });

  it("reports nothing present when an older receiver rejects the probe op", async () => {
    const connection = ticket(1);
    const present = await probePeerChunks(async (request) => {
      if (request.action === "stream-open") return { ok: true, result: { connection } };
      if (request.action === "close") return { ok: true, result: null };
      return { ok: true, result: JSON.stringify({ ok: false, code: "INVALID_PEER_ATTACHMENT" }) };
    }, [{ ticket: ticket(2), sha256: sha(1), size: 1 }]);
    expect(present.size).toBe(0);
  });

  it("settles a stalled probe on abort and still closes the stream lease", async () => {
    const controller = new AbortController();
    const connection = ticket(77);
    const calls: Array<{ action: unknown; options?: { signal?: AbortSignal; close?: boolean } }> = [];
    let releaseRpc!: (value: { ok: boolean; result?: unknown }) => void;
    const rpc = new Promise<{ ok: boolean; result?: unknown }>((resolve) => { releaseRpc = resolve; });
    let releaseClose!: (value: { ok: boolean; result?: unknown }) => void;
    const close = new Promise<{ ok: boolean; result?: unknown }>((resolve) => { releaseClose = resolve; });
    const result = probePeerChunks((request, options) => {
      calls.push({ action: request.action, options });
      if (request.action === "stream-open") return Promise.resolve({ ok: true, result: { connection } });
      if (request.action === "close") return close;
      return rpc;
    }, [chunkProbePart(receipt(0, 1024, 4096))!], controller.signal);
    await vi.waitFor(() => expect(calls.map((c) => c.action)).toEqual(["stream-open", "stream-rpc"]));
    expect(calls[1].options?.signal).toBe(controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.map((c) => c.action)).toEqual(["stream-open", "stream-rpc", "close"]);
    expect(calls[2].options).toEqual({ close: true });
    releaseClose({ ok: true, result: null });
    releaseRpc({ ok: true, result: JSON.stringify({ ok: true, result: { present: [] } }) });
  });

  it("closes a stream lease that opens after the probe was cancelled", async () => {
    const controller = new AbortController();
    const connection = ticket(88);
    const calls: unknown[] = [];
    let releaseOpen!: (value: { ok: boolean; result?: unknown }) => void;
    const open = new Promise<{ ok: boolean; result?: unknown }>((resolve) => { releaseOpen = resolve; });
    const result = probePeerChunks((request) => {
      calls.push(request.action);
      if (request.action === "stream-open") return open;
      if (request.action === "close") return Promise.resolve({ ok: true, result: null });
      return Promise.resolve({ ok: true, result: JSON.stringify({ ok: true, result: { present: [] } }) });
    }, [chunkProbePart(receipt(0, 1024, 4096))!], controller.signal);
    await vi.waitFor(() => expect(calls).toEqual(["stream-open"]));
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    releaseOpen({ ok: true, result: { connection } });
    await vi.waitFor(() => expect(calls).toEqual(["stream-open", "close"]));
  });
});

describe("adaptive window", () => {
  it("never exceeds the memory budget or the protocol maximum", () => {
    const tight = createAdaptiveWindow({ chunkBytes: 4 << 20, memoryBudgetBytes: 9 << 20 });
    expect(tight.limit).toBe(2);
    for (let i = 0; i < 20; i++) tight.record(100);
    expect(tight.current()).toBe(2);
    const roomy = createAdaptiveWindow({ chunkBytes: 4 << 20, memoryBudgetBytes: 1 << 30 });
    for (let i = 0; i < 20; i++) roomy.record(100);
    expect(roomy.current()).toBe(CHUNK_WINDOW_MAX);
  });

  it("backs off when latency inflates and halves on failure", () => {
    const window = createAdaptiveWindow({ chunkBytes: 1, memoryBudgetBytes: 100, initial: 4 });
    window.record(100);
    window.record(1000);
    expect(window.current()).toBe(3);
    window.fail();
    expect(window.current()).toBe(1);
    window.fail();
    expect(window.current()).toBe(1);
  });
});

describe("windowed chunk runner", () => {
  it("keeps at most the window in flight regardless of chunk count", async () => {
    const items = Array.from({ length: 256 }, (_, i) => i);
    let active = 0;
    let peak = 0;
    const result = await runChunkWindow(items, () => 3, async () => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
    });
    expect(peak).toBe(3);
    expect(result.peakInFlight).toBe(3);
  });

  it("stops launching after a failure and surfaces the first error", async () => {
    const started: number[] = [];
    await expect(runChunkWindow([0, 1, 2, 3, 4, 5], () => 2, async (i) => {
      started.push(i);
      await Promise.resolve();
      if (i === 1) throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(started.length).toBeLessThanOrEqual(3);
  });

  it("drains in-flight workers before rejecting when the cancellation check throws", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pendingSettled = false;
    let rejected = false;
    let checks = 0;
    const run = runChunkWindow([0, 1, 2, 3], () => 3, async (i) => {
      if (i !== 1) return;
      await gate;
      pendingSettled = true;
    }, () => {
      checks++;
      if (checks === 3) throw new Error("MIGRATION_CANCELLED");
    });
    const outcome = run.then(
      () => new Error("expected rejection"),
      (error: unknown) => { rejected = true; return error as Error; },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const rejectedBeforeRelease = rejected;
    const settledBeforeRelease = pendingSettled;
    release();
    expect(rejectedBeforeRelease).toBe(false);
    expect(settledBeforeRelease).toBe(false);
    expect((await outcome).message).toBe("MIGRATION_CANCELLED");
    expect(pendingSettled).toBe(true);
  });
});

describe("snapshot retention", () => {
  it("keeps snapshots for 24 hours only after network failures", () => {
    expect(classifyTransferFailure("MIGRATION_DISCONNECTED")).toBe("network");
    expect(classifyTransferFailure("MIGRATION_CANCELLED")).toBe("cancelled");
    expect(classifyTransferFailure("MIGRATION_WORKSPACE_CHANGED")).toBe("source-changed");
    expect(classifyTransferFailure("MIGRATION_NO_SPACE")).toBe("fatal");
    expect(classifyTransferError(new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }))).toBe("network");
    expect(classifyTransferError(Object.assign(new Error("OSS 上传失败（ETIMEDOUT）"), {
      name: "OssPutNetworkUnavailableError",
    }))).toBe("network");
    expect(classifyTransferError(new Error("MIGRATION_CANCELLED"))).toBe("cancelled");
    expect(classifyTransferError(new Error("MIGRATION_NO_SPACE"))).toBe("fatal");
    expect(isRawNetworkTransferError(new Error("MIGRATION_NO_SPACE"))).toBe(false);
    expect(snapshotRetainedUntil("network", 1000)).toBe(1000 + SNAPSHOT_RETENTION_MS);
    expect(snapshotRetainedUntil("cancelled", 1000)).toBeUndefined();
    expect(snapshotRetainedUntil("source-changed", 1000)).toBeUndefined();
    expect(isSnapshotRetentionExpired(1000 + SNAPSHOT_RETENTION_MS, 1000 + SNAPSHOT_RETENTION_MS - 1)).toBe(false);
    expect(isSnapshotRetentionExpired(1000 + SNAPSHOT_RETENTION_MS, 1000 + SNAPSHOT_RETENTION_MS)).toBe(true);
    expect(isSnapshotRetentionExpired(undefined, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});
