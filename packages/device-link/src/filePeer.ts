import { RPC_BODY_MAX_BYTES } from "./filePeerRuntime.js";

export const FILE_PEER_CHANNEL = "device-link:file-peer";
export const FILE_PEER_VERSION = 1;
export const FILE_PEER_START_BYTES = 128 * 1024;
export const FILE_PEER_RANGE_BYTES = 1024 * 1024;
export interface FilePeerRange { start: number; end: number; version: string; }
export function parseFilePeerRange(value: unknown): FilePeerRange {
  const r = value as FilePeerRange | null;
  if (!r || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start < 0 ||
    r.end < r.start || r.end >= FILE_PEER_MAX_BYTES || r.end - r.start >= FILE_PEER_RANGE_BYTES ||
    typeof r.version !== 'string' || !/^[a-f0-9]{64}$/.test(r.version)) throw new Error('FILE_PEER_RANGE');
  return { start: r.start, end: r.end, version: r.version };
}
export const FILE_PEER_CHUNK_BYTES = 16 * 1024;
export const FILE_PEER_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const FILE_PEER_MAX_CONNECTIONS = 4;
export const FILE_PEER_IDLE_MS = 5 * 60_000;
export const FILE_PEER_WRITE_BATCH_BYTES = 256 * 1024;

export const FILE_PEER_PREVIEW_MIN_WIDTH = 128;
export const FILE_PEER_PREVIEW_MAX_WIDTH = 1600;
export const FILE_PEER_PREVIEW_DEFAULT_WIDTH = 1024;
export type FilePeerPreviewFormat = "webp";
export type FilePeerVideoCompat = "mp4";
export function parseFilePeerVideoCompat(value: unknown): FilePeerVideoCompat | undefined {
  return value === "mp4" ? "mp4" : undefined;
}
export interface FilePeerPreview {
  maxWidth?: number;
  format?: FilePeerPreviewFormat;
}
export interface NormalizedFilePeerPreview {
  maxWidth: number;
  format: FilePeerPreviewFormat;
}
export function parseFilePeerPreview(value: unknown): NormalizedFilePeerPreview | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  let format: FilePeerPreviewFormat = "webp";
  if (v.format !== undefined) {
    if (v.format !== "webp") return undefined;
    format = v.format;
  }
  let maxWidth = FILE_PEER_PREVIEW_DEFAULT_WIDTH;
  if (v.maxWidth !== undefined) {
    if (typeof v.maxWidth !== "number" || !Number.isFinite(v.maxWidth) || v.maxWidth <= 0) {
      return undefined;
    }
    maxWidth = Math.min(
      FILE_PEER_PREVIEW_MAX_WIDTH,
      Math.max(FILE_PEER_PREVIEW_MIN_WIDTH, Math.round(v.maxWidth)),
    );
  }
  return { maxWidth, format };
}

export type FilePeerRequest =
  | { action: "caps"; purpose?: "task-copy" }
  | { action: "offer"; sdp: string; sessionBound?: boolean; purpose?: "plugin-package" }
  | { action: "open"; connection: string; url: string; range?: FilePeerRange; preview?: NormalizedFilePeerPreview; videoCompat?: FilePeerVideoCompat }
  | { action: "attachment"; connection: string; request: Record<string, unknown> }
  | { action: "close"; connection: string }
  | { action: "stream-open"; sessionBound?: boolean; purpose?: "task-copy" }
  | { action: "stream-rpc"; connection: string; payload: string; body?: string; timeoutMs?: number }
  | { action: "stream-read"; connection: string; ticket: string; offset: number; maxBytes: number };

export function isMediaPlaybackRead(payload: { channel?: unknown; args?: unknown }): boolean {
  if (payload.channel !== "device-link:media:fetch" || !Array.isArray(payload.args)) return false;
  const request = payload.args[0];
  return request?.prepareOnly === true && request.metadataOnly === true && request.playbackRange != null
    && !request.thumbnail && request.fileExport === undefined;
}

export function isFilePeerStreamRead(payload: { channel?: unknown; args?: unknown }): boolean {
  const request = Array.isArray(payload.args) ? payload.args[0] as { action?: unknown } | undefined : undefined;
  return isMediaPlaybackRead(payload) || (payload.channel === FILE_PEER_CHANNEL && request?.action === "stream-read");
}

export function isFilePeerStreamTransfer(payload: { channel?: unknown; args?: unknown }): boolean {
  const request = Array.isArray(payload.args) ? payload.args[0] as { action?: unknown } | undefined : undefined;
  return isMediaPlaybackRead(payload) || (payload.channel === FILE_PEER_CHANNEL && (request?.action === "stream-read" || request?.action === "stream-rpc"));
}

export const FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS = 60 * 60_000;
const STREAM_RPC_MAX_PAYLOAD = 4 * 1024 * 1024;
const STREAM_RPC_MAX_BODY_BASE64 = Math.ceil(RPC_BODY_MAX_BYTES / 3) * 4;

export interface FilePeerFile {
  ticket: string;
  size: number;
  mimeType: string;
  version?: string;
  preview?: boolean;
}

export function parseFilePeerRequest(value: unknown): FilePeerRequest {
  if (!value || typeof value !== "object")
    throw new Error("INVALID_FILE_PEER_REQUEST");
  const v = value as Record<string, unknown>;
  if (v.action === "caps") return { action: "caps", ...(v.purpose === "task-copy" ? { purpose: v.purpose } : {}) };
  if (
    v.action === "offer" &&
    typeof v.sdp === "string" &&
    v.sdp.length > 0 &&
    v.sdp.length <= 128 * 1024
  )
    return { action: "offer", sdp: v.sdp,
      ...(v.sessionBound === true ? { sessionBound: true } : {}),
      ...(v.purpose === "plugin-package" ? { purpose: v.purpose } : {}),
    };
  if (v.action === "stream-open") return { action: "stream-open",
    ...(v.sessionBound === true ? { sessionBound: true } : {}),
    ...(v.purpose === "task-copy" ? { purpose: v.purpose } : {}),
  };
  if (typeof v.connection !== "string" || !/^[a-f0-9-]{36}$/.test(v.connection))
    throw new Error("INVALID_FILE_PEER_REQUEST");
  if (v.action === "stream-rpc" && typeof v.payload === "string" && v.payload.length > 0 && v.payload.length <= STREAM_RPC_MAX_PAYLOAD
    && (v.body === undefined || (typeof v.body === "string" && v.body.length > 0 && v.body.length <= STREAM_RPC_MAX_BODY_BASE64))
    && (v.timeoutMs === undefined || (Number.isSafeInteger(v.timeoutMs) && (v.timeoutMs as number) > 0)))
    return { action: "stream-rpc", connection: v.connection, payload: v.payload,
      ...(v.body !== undefined ? { body: v.body as string } : {}),
      ...(v.timeoutMs !== undefined ? { timeoutMs: Math.min(v.timeoutMs as number, FILE_PEER_STREAM_RPC_MAX_TIMEOUT_MS) } : {}) };
  if (v.action === "stream-read" && typeof v.ticket === "string" && /^[a-f0-9-]{36}$/.test(v.ticket)
    && Number.isSafeInteger(v.offset) && (v.offset as number) >= 0 && (v.offset as number) <= FILE_PEER_MAX_BYTES
    && Number.isSafeInteger(v.maxBytes) && (v.maxBytes as number) >= 1 && (v.maxBytes as number) <= FILE_PEER_WRITE_BATCH_BYTES)
    return { action: "stream-read", connection: v.connection, ticket: v.ticket, offset: v.offset as number, maxBytes: v.maxBytes as number };
  if (v.action === "close")
    return { action: "close", connection: v.connection };
  if (v.action === "attachment" && v.request && typeof v.request === "object" && !Array.isArray(v.request))
    return { action: "attachment", connection: v.connection, request: v.request as Record<string, unknown> };
  if (
    v.action === "open" &&
    typeof v.url === "string" &&
    v.url.length > 0 &&
    v.url.length <= 16 * 1024
  ) {
    const range = v.range !== undefined ? parseFilePeerRange(v.range) : undefined;
    const preview = range === undefined ? parseFilePeerPreview(v.preview) : undefined;
    const videoCompat = parseFilePeerVideoCompat(v.videoCompat);
    return {
      action: "open",
      connection: v.connection,
      url: v.url,
      ...(range !== undefined ? { range } : {}),
      ...(preview !== undefined ? { preview } : {}),
      ...(videoCompat !== undefined ? { videoCompat } : {}),
    };
  }
  throw new Error("INVALID_FILE_PEER_REQUEST");
}

export function parseFilePeerFile(value: unknown): FilePeerFile {
  if (!value || typeof value !== "object")
    throw new Error("INVALID_FILE_PEER_FILE");
  const v = value as FilePeerFile;
  if (
    typeof v.ticket !== "string" ||
    !/^[a-f0-9-]{36}$/.test(v.ticket) ||
    !Number.isSafeInteger(v.size) ||
    v.size < 0 ||
    v.size > FILE_PEER_MAX_BYTES ||
    typeof v.mimeType !== "string" ||
    !/^[\w.+-]+\/[\w.+-]+$/.test(v.mimeType)
  )
    throw new Error("INVALID_FILE_PEER_FILE");
  return {
    ticket: v.ticket,
    size: v.size,
    mimeType: v.mimeType,
    ...(typeof v.version === 'string' && /^[a-f0-9]{64}$/.test(v.version) ? { version: v.version } : {}),
    ...(v.preview === true ? { preview: true } : {}),
  };
}
