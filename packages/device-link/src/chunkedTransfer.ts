import { FILE_PEER_CHANNEL } from "./filePeer.js";
import { parsePeerAttachmentRef } from "./peerAttachment.js";

export const CHUNK_TRANSFER_VERSION = 1;
export const CHUNK_PROBE_MAX_PARTS = 512;
export const CHUNK_WINDOW_MIN = 1;
export const CHUNK_WINDOW_MAX = 4;
export const CHUNK_WINDOW_INITIAL = 2;
export const SNAPSHOT_RETENTION_MS = 24 * 60 * 60_000;
export const RESUMABLE_CHUNK_MIN_BYTES = 4 * 1024 ** 2;
export const RESUMABLE_CHUNK_MAX_BYTES = 32 * 1024 ** 2;
export const RESUMABLE_CHUNK_SHARE = 40;

export interface ChunkTransferCaps {
  partProbe: boolean;
  maxParallelParts: number;
}

export interface ChunkTransferCapsFields {
  chunkTransfer: typeof CHUNK_TRANSFER_VERSION;
  partProbe: true;
  maxParallelParts: number;
}

export function chunkTransferCapsFields(maxParallelParts = CHUNK_WINDOW_MAX): ChunkTransferCapsFields {
  return {
    chunkTransfer: CHUNK_TRANSFER_VERSION,
    partProbe: true,
    maxParallelParts: clampWindow(maxParallelParts, CHUNK_WINDOW_MAX),
  };
}

export function parseChunkTransferCaps(value: unknown): ChunkTransferCaps {
  const caps = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (caps.chunkTransfer !== CHUNK_TRANSFER_VERSION) return { partProbe: false, maxParallelParts: 1 };
  const parallel = caps.maxParallelParts;
  return {
    partProbe: caps.partProbe === true,
    maxParallelParts: Number.isSafeInteger(parallel) ? clampWindow(parallel as number, CHUNK_WINDOW_MAX) : 1,
  };
}

function clampWindow(value: number, max: number): number {
  return Math.max(CHUNK_WINDOW_MIN, Math.min(max, Math.floor(value)));
}

export interface ChunkSlice {
  index: number;
  offset: number;
  size: number;
}

export function chunkCount(total: number, chunkBytes: number): number {
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(chunkBytes) || chunkBytes < 1)
    throw new Error("CHUNK_PLAN_INVALID");
  return Math.ceil(total / chunkBytes);
}

export function chunkAt(total: number, chunkBytes: number, index: number): ChunkSlice {
  const count = chunkCount(total, chunkBytes);
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) throw new Error("CHUNK_PLAN_INVALID");
  const offset = index * chunkBytes;
  return { index, offset, size: Math.min(chunkBytes, total - offset) };
}

export function resumableChunkBytes(total: number, limit: number): number {
  const share = Math.ceil(Math.max(0, total) / RESUMABLE_CHUNK_SHARE / 1024 ** 2) * 1024 ** 2;
  const preferred = Math.min(RESUMABLE_CHUNK_MAX_BYTES, Math.max(RESUMABLE_CHUNK_MIN_BYTES, share));
  return Math.max(1, Math.floor(Math.min(limit, preferred)));
}

export interface ChunkReceipt {
  index: number;
  offset: number;
  size: number;
  sha256: string;
  ref: string;
}

export interface ChunkSourceIdentity {
  size: number;
  mtimeMs: number;
}

export interface ChunkJournal {
  version: typeof CHUNK_TRANSFER_VERSION;
  source: ChunkSourceIdentity;
  chunkBytes: number;
  receipts: ChunkReceipt[];
}

const SHA256 = /^[a-f0-9]{64}$/;

function isReceipt(value: unknown): value is ChunkReceipt {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return Number.isSafeInteger(r.index) && (r.index as number) >= 0
    && Number.isSafeInteger(r.offset) && (r.offset as number) >= 0
    && Number.isSafeInteger(r.size) && (r.size as number) > 0
    && typeof r.sha256 === "string" && SHA256.test(r.sha256)
    && typeof r.ref === "string" && r.ref.length > 0 && r.ref.length <= 16384;
}

export function parseChunkJournal(raw: string | null | undefined): ChunkJournal | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const j = value as Record<string, unknown>;
  const source = j.source as Record<string, unknown> | undefined;
  if (
    j.version !== CHUNK_TRANSFER_VERSION
    || !source || !Number.isSafeInteger(source.size) || typeof source.mtimeMs !== "number"
    || !Number.isSafeInteger(j.chunkBytes) || (j.chunkBytes as number) < 1
    || !Array.isArray(j.receipts) || !j.receipts.every(isReceipt)
  ) return null;
  return {
    version: CHUNK_TRANSFER_VERSION,
    source: { size: source.size as number, mtimeMs: source.mtimeMs },
    chunkBytes: j.chunkBytes as number,
    receipts: j.receipts as ChunkReceipt[],
  };
}

export function reusableChunkReceipts(
  journal: ChunkJournal | null,
  source: ChunkSourceIdentity,
  chunkBytes: number,
): ChunkReceipt[] {
  if (
    !journal
    || journal.source.size !== source.size
    || journal.source.mtimeMs !== source.mtimeMs
    || journal.chunkBytes !== chunkBytes
  ) return [];
  const seen = new Set<number>();
  const out: ChunkReceipt[] = [];
  const count = chunkCount(source.size, chunkBytes);
  for (const receipt of journal.receipts) {
    if (receipt.index >= count || seen.has(receipt.index)) continue;
    const slice = chunkAt(source.size, chunkBytes, receipt.index);
    if (slice.offset !== receipt.offset || slice.size !== receipt.size) continue;
    seen.add(receipt.index);
    out.push(receipt);
  }
  return out;
}

export interface ChunkProbePart {
  ticket: string;
  sha256: string;
  size: number;
}

export function chunkProbePart(receipt: Pick<ChunkReceipt, "ref" | "sha256" | "size">): ChunkProbePart | null {
  const parsed = parsePeerAttachmentRef(receipt.ref);
  if (!parsed || parsed.sha256 !== receipt.sha256 || parsed.size !== receipt.size) return null;
  return { ticket: parsed.ticket, sha256: parsed.sha256, size: parsed.size };
}

export function buildChunkProbeRequest(parts: ChunkProbePart[]): { op: "probe"; parts: ChunkProbePart[] } {
  if (parts.length > CHUNK_PROBE_MAX_PARTS) throw new Error("CHUNK_PROBE_TOO_LARGE");
  return { op: "probe", parts: parts.map(({ ticket, sha256, size }) => ({ ticket, sha256, size })) };
}

const TICKET = /^[a-f0-9-]{36}$/;

export function parseChunkProbeRequest(request: Record<string, unknown>): ChunkProbePart[] {
  const parts = request.parts;
  if (request.op !== "probe" || !Array.isArray(parts) || parts.length > CHUNK_PROBE_MAX_PARTS)
    throw new Error("INVALID_PEER_ATTACHMENT");
  return parts.map((value) => {
    const p = value as Record<string, unknown> | null;
    if (
      !p || typeof p.ticket !== "string" || !TICKET.test(p.ticket)
      || typeof p.sha256 !== "string" || !SHA256.test(p.sha256)
      || !Number.isSafeInteger(p.size) || (p.size as number) <= 0
    ) throw new Error("INVALID_PEER_ATTACHMENT");
    return { ticket: p.ticket, sha256: p.sha256, size: p.size as number };
  });
}

export function parseChunkProbeReply(value: unknown, asked: ChunkProbePart[]): Set<string> {
  const present = (value as { present?: unknown } | null)?.present;
  const allowed = new Set(asked.map((part) => part.ticket));
  const out = new Set<string>();
  if (!Array.isArray(present)) return out;
  for (const ticket of present) if (typeof ticket === "string" && allowed.has(ticket)) out.add(ticket);
  return out;
}

export interface ChunkProbeInvokeOptions {
  signal?: AbortSignal;
  close?: boolean;
}

export type ChunkProbeInvoke = (
  request: Record<string, unknown>,
  options?: ChunkProbeInvokeOptions,
) => Promise<{ ok: boolean; result?: unknown }>;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("FILE_PEER_CANCELLED");
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      reject(abortReason(signal));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        if (settled) {
          onLate?.(value);
          return;
        }
        settled = true;
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function closeProbeLease(invoke: ChunkProbeInvoke, connection: string, signal?: AbortSignal): Promise<void> {
  const closing = invoke({ action: "close", connection }, { close: true }).then(
    () => undefined,
    () => undefined,
  );
  if (!signal || signal.aborted) {
    void closing;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      resolve();
    };
    signal.addEventListener("abort", finish, { once: true });
    void closing.then(finish);
  });
}

export async function probePeerChunks(
  invoke: ChunkProbeInvoke,
  parts: ChunkProbePart[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  const present = new Set<string>();
  if (!parts.length) return present;
  signal?.throwIfAborted();
  const opened = await abortable(
    invoke({ action: "stream-open", purpose: "task-copy" }, { signal }),
    signal,
    (late) => {
      const lateConnection = late.ok
        ? (late.result as { connection?: unknown } | null)?.connection
        : undefined;
      if (typeof lateConnection === "string" && TICKET.test(lateConnection))
        void closeProbeLease(invoke, lateConnection);
    },
  );
  const connection = opened.ok ? (opened.result as { connection?: unknown } | null)?.connection : undefined;
  if (typeof connection !== "string" || !TICKET.test(connection)) return present;
  try {
    for (let start = 0; start < parts.length; start += CHUNK_PROBE_MAX_PARTS) {
      signal?.throwIfAborted();
      const batch = parts.slice(start, start + CHUNK_PROBE_MAX_PARTS);
      const reply = await abortable(
        invoke({
          action: "stream-rpc",
          connection,
          payload: JSON.stringify({
            channel: FILE_PEER_CHANNEL,
            args: [{ action: "attachment", connection, request: buildChunkProbeRequest(batch) }],
          }),
        }, { signal }),
        signal,
      );
      if (!reply.ok || typeof reply.result !== "string") return present;
      let inner: { ok?: unknown; result?: unknown };
      try {
        inner = JSON.parse(reply.result) as { ok?: unknown; result?: unknown };
      } catch {
        return present;
      }
      if (inner?.ok !== true) return present;
      for (const ticket of parseChunkProbeReply(inner.result, batch)) present.add(ticket);
    }
    return present;
  } finally {
    await closeProbeLease(invoke, connection, signal);
  }
}

export interface AdaptiveWindowOptions {
  chunkBytes: number;
  memoryBudgetBytes: number;
  max?: number;
  initial?: number;
}

export interface AdaptiveWindow {
  readonly limit: number;
  current(): number;
  record(latencyMs: number): void;
  fail(): void;
}

export function createAdaptiveWindow(options: AdaptiveWindowOptions): AdaptiveWindow {
  const byMemory = Math.floor(options.memoryBudgetBytes / Math.max(1, options.chunkBytes));
  const limit = Math.max(CHUNK_WINDOW_MIN, Math.min(options.max ?? CHUNK_WINDOW_MAX, CHUNK_WINDOW_MAX, byMemory));
  let size = Math.max(CHUNK_WINDOW_MIN, Math.min(limit, options.initial ?? CHUNK_WINDOW_INITIAL));
  let best = Infinity;
  return {
    limit,
    current: () => size,
    record(latencyMs: number) {
      if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
      best = Math.min(best, Math.max(1, latencyMs));
      if (latencyMs <= best * 1.5) size = Math.min(limit, size + 1);
      else if (latencyMs > best * 3) size = Math.max(CHUNK_WINDOW_MIN, size - 1);
    },
    fail() {
      size = Math.max(CHUNK_WINDOW_MIN, Math.floor(size / 2));
    },
  };
}

export async function runChunkWindow<T>(
  items: readonly T[],
  window: () => number,
  worker: (item: T) => Promise<void>,
  check: () => void = () => {},
): Promise<{ peakInFlight: number }> {
  let next = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let failure: { error: unknown } | null = null;
  const running = new Set<Promise<void>>();
  while (next < items.length || running.size) {
    while (!failure && next < items.length && inFlight < Math.max(CHUNK_WINDOW_MIN, window())) {
      try {
        check();
      } catch (error) {
        failure ??= { error };
        break;
      }
      const item = items[next++];
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const task: Promise<void> = worker(item).then(
        () => undefined,
        (error: unknown) => { failure ??= { error }; },
      ).finally(() => {
        inFlight--;
        running.delete(task);
      });
      running.add(task);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  if (failure) throw (failure as { error: unknown }).error;
  return { peakInFlight };
}

export type TransferFailureKind = "network" | "cancelled" | "source-changed" | "fatal";

const NETWORK_CODES = new Set([
  "MIGRATION_DISCONNECTED",
  "MIGRATION_TRANSFER_FAILED",
  "MIGRATION_TIMEOUT",
  "MIGRATION_HOST_NOT_READY",
  "MIGRATION_TARGET_NOT_READY",
  "FILE_PEER_UNAVAILABLE",
  "FILE_PEER_CLOSED",
  "FILE_PEER_REPLY",
  "FILE_PEER_UPLOAD",
  "FILE_PEER_ATTACHMENT_UNAVAILABLE",
]);

const RAW_NETWORK_ERROR_NAMES = new Set(["OssPutNetworkUnavailableError", "TimeoutError"]);
const RAW_NETWORK_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_INTERNET_DISCONNECTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const RAW_NETWORK_ERROR_MESSAGE = /\bfetch failed\b|network is unreachable|socket hang up/i;

function rawNetworkFailure(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const value = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof value.name === "string" && RAW_NETWORK_ERROR_NAMES.has(value.name)) return true;
  if (typeof value.code === "string" && RAW_NETWORK_ERROR_CODES.has(value.code)) return true;
  if (typeof value.message === "string" && RAW_NETWORK_ERROR_MESSAGE.test(value.message)) return true;
  if (rawNetworkFailure(value.cause, depth + 1)) return true;
  return Array.isArray(value.errors) && value.errors.some((entry) => rawNetworkFailure(entry, depth + 1));
}

export function isRawNetworkTransferError(error: unknown): boolean {
  return rawNetworkFailure(error);
}

function transferErrorCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== "object" || depth > 4) return undefined;
  const value = error as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (typeof value.message === "string") {
    const code = /\b(?:MIGRATION|FILE_PEER)_[A-Z_]+\b/.exec(value.message)?.[0];
    if (code) return code;
  }
  if (typeof value.code === "string" && /^(?:MIGRATION|FILE_PEER)_[A-Z_]+$/.test(value.code)) return value.code;
  const nested = transferErrorCode(value.cause, depth + 1);
  if (nested) return nested;
  if (!Array.isArray(value.errors)) return undefined;
  for (const entry of value.errors) {
    const code = transferErrorCode(entry, depth + 1);
    if (code) return code;
  }
  return undefined;
}

export function classifyTransferFailure(code: string | undefined): TransferFailureKind {
  if (!code) return "fatal";
  if (code === "MIGRATION_CANCELLED" || code === "FILE_PEER_CANCELLED") return "cancelled";
  if (code === "MIGRATION_WORKSPACE_CHANGED" || code === "MIGRATION_SOURCE_CHANGED") return "source-changed";
  return NETWORK_CODES.has(code) ? "network" : "fatal";
}

export function classifyTransferError(error: unknown): TransferFailureKind {
  const byCode = classifyTransferFailure(transferErrorCode(error));
  if (byCode !== "fatal") return byCode;
  return isRawNetworkTransferError(error) ? "network" : "fatal";
}

export function snapshotRetainedUntil(kind: TransferFailureKind, failedAt: number): number | undefined {
  return kind === "network" ? failedAt + SNAPSHOT_RETENTION_MS : undefined;
}

export function isSnapshotRetentionExpired(retainedUntil: number | undefined, now: number): boolean {
  return retainedUntil !== undefined && now >= retainedUntil;
}
