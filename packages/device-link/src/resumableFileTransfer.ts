/**
 * Cross-device bidirectional resumable chunked file transfer protocol (`device-link:file-transfer:v1`).
 *
 * Design invariants:
 * - Same-account devices only (Desktop <-> Desktop, Mobile <-> Desktop).
 *   Shared-task guests and provider-share invitees are ALWAYS rejected by host dispatch.
 * - No arbitrary remote paths: destinations are restricted to a validated task `workdir`
 *   (plus optional safe relative subdirectory) or the receiver's managed safe `inbox`/`clipboard`
 *   directory. Sources are restricted to a validated task `workdir` entry or an opaque
 *   single-use/lease-bound clipboard handoff token issued to the same controller.
 * - Chunks are bounded to stay well under `MAX_FRAME_BYTES` (2 MiB) so official relays,
 *   self-hosted relays, and Agent-Net sessions all forward them transparently with zero
 *   relay protocol changes.
 * - Integrity is verified via full-file SHA-256 (and optional per-chunk SHA-256) before
 *   atomic commit out of the managed staging directory.
 * - Conflict policy defaults to `rename` (never silently overwrites existing files).
 */

export const RESUMABLE_FILE_TRANSFER_CHANNEL = 'device-link:file-transfer:v1';
export const RESUMABLE_FILE_TRANSFER_VERSION = 1;

/** Default raw chunk size (256 KiB -> ~342 KiB base64, well inside 2 MiB relay frames). */
export const RESUMABLE_FILE_CHUNK_BYTES = 256 * 1024;
export const RESUMABLE_FILE_MIN_CHUNK_BYTES = 16 * 1024;
export const RESUMABLE_FILE_MAX_CHUNK_BYTES = 512 * 1024;

/** Upper protocol bound per file (10 GiB); hosts also enforce live free-disk checks. */
export const RESUMABLE_FILE_MAX_BYTES = 10 * 1024 * 1024 * 1024;

/** Backpressure bounds shared by Desktop and Mobile senders/receivers. */
export const RESUMABLE_FILE_IN_FLIGHT_MAX_CHUNKS = 4;
export const RESUMABLE_FILE_IN_FLIGHT_MAX_BYTES = 2 * 1024 * 1024;

/** Staged partial files expire and are garbage-collected after 24 hours of inactivity. */
export const RESUMABLE_FILE_TTL_MS = 24 * 60 * 60_000;

/** Per-invoke RPC ceiling for allowlist timeout map (covers finalize SHA-256 verification). */
export const RESUMABLE_FILE_TRANSFER_TIMEOUT_MS = 120_000;

/** Maximum simultaneous staged transfers tracked per peer. */
export const RESUMABLE_FILE_MAX_ACTIVE_PER_PEER = 32;

export type ResumableTransferDirection = 'upload' | 'download';

export type FileConflictPolicy = 'rename' | 'reject' | 'overwrite';

export type ResumableTransferState =
  | 'pending'
  | 'active'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ResumableTransferTarget =
  | { kind: 'workdir'; workdir: string; relDir?: string }
  | { kind: 'inbox' }
  | { kind: 'clipboard' };

export type ResumableTransferSource =
  | { kind: 'workdir'; workdir: string; relPath: string }
  | { kind: 'clipboard'; token: string };

export type ResumableFileTransferRequest =
  | { action: 'caps' }
  | {
      action: 'init';
      direction: 'upload';
      transferId?: string;
      fileName: string;
      size: number;
      sha256: string;
      chunkSize?: number;
      mimeType?: string;
      target: ResumableTransferTarget;
      conflictPolicy?: FileConflictPolicy;
    }
  | {
      action: 'init';
      direction: 'download';
      transferId?: string;
      chunkSize?: number;
      source: ResumableTransferSource;
    }
  | {
      action: 'chunk';
      transferId: string;
      offset: number;
      /** Present for upload writes (base64-encoded raw bytes). */
      data?: string;
      /** Present for download reads (requested byte length). */
      length?: number;
      /** Optional hex SHA-256 of raw chunk bytes for per-chunk verification. */
      chunkSha256?: string;
    }
  | { action: 'resume'; transferId: string }
  | { action: 'finalize'; transferId: string; sha256?: string }
  | { action: 'cancel'; transferId: string }
  | { action: 'status'; transferId?: string };

export interface ResumableFileTransferCaps {
  version: number;
  maxBytes: number;
  minChunkBytes: number;
  maxChunkBytes: number;
  defaultChunkBytes: number;
  conflictPolicies: readonly FileConflictPolicy[];
  directions: readonly ResumableTransferDirection[];
  clipboardHandoff: boolean;
}

export interface ResumableTransferSnapshot {
  transferId: string;
  direction: ResumableTransferDirection;
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
  chunkSize: number;
  receivedBytes: number;
  state: ResumableTransferState;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  savedPath?: string;
  errorCode?: ResumableFileTransferErrorCode;
}

export interface ResumableChunkWriteResult {
  transferId: string;
  receivedBytes: number;
  state: ResumableTransferState;
}

export interface ResumableChunkReadResult {
  transferId: string;
  offset: number;
  data: string;
  chunkSha256: string;
  eof: boolean;
  totalSize: number;
}

export interface ResumableFinalizeResult {
  transferId: string;
  state: 'completed';
  fileName: string;
  size: number;
  sha256: string;
  savedPath?: string;
}

export type ResumableFileTransferErrorCode =
  | 'FILE_TRANSFER_INVALID'
  | 'FILE_TRANSFER_DENIED'
  | 'FILE_TRANSFER_NOT_FOUND'
  | 'FILE_TRANSFER_EXPIRED'
  | 'FILE_TRANSFER_PATH_ESCAPE'
  | 'FILE_TRANSFER_SYMLINK_REJECTED'
  | 'FILE_TRANSFER_EXISTS'
  | 'FILE_TRANSFER_OFFSET_MISMATCH'
  | 'FILE_TRANSFER_INTEGRITY'
  | 'FILE_TRANSFER_STORAGE'
  | 'FILE_TRANSFER_TOO_LARGE'
  | 'FILE_TRANSFER_SOURCE_CHANGED'
  | 'FILE_TRANSFER_UNAVAILABLE'
  | 'FILE_TRANSFER_CANCELLED'
  | 'FILE_TRANSFER_STALLED';

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_PATH_STRING = 4096;
const MAX_FILENAME_UTF8_BYTES = 255;

export function isValidTransferId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

/**
 * Validates and normalizes a single basename (no directories, no traversal, no NUL/control
 * characters, no Windows reserved device names). Returns null if invalid.
 */
export function sanitizeTransferFileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Windows strips trailing dots/spaces silently; reject before trimming to avoid collision bypasses.
  if (/[. ]$/.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return null;
  if (/[/\\]/.test(trimmed)) return null;
  // Reject NUL, ASCII control characters, and Windows forbidden filename chars.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f<>:"|?*]/.test(trimmed)) return null;
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) return null;
  if (new TextEncoder().encode(trimmed).byteLength > MAX_FILENAME_UTF8_BYTES) return null;
  return trimmed;
}

/**
 * Validates a relative path (using `/` separators) that must stay strictly inside a root
 * directory. Rejects absolute paths, drive letters, backslashes, NUL bytes, empty segments,
 * `.` and `..`.
 */
export function normalizeSafeRelativeSubPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MAX_PATH_STRING) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(value)) return null;
  if (value.startsWith('/') || value.endsWith('/') || /^[a-zA-Z]:/.test(value)) return null;
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
  }
  return segments.join('/');
}

/** Clamp negotiated chunk size to safe protocol bounds. */
export function clampResumableChunkSize(requested: unknown): number {
  if (requested === undefined) return RESUMABLE_FILE_CHUNK_BYTES;
  if (
    typeof requested !== 'number' ||
    !Number.isSafeInteger(requested) ||
    requested < RESUMABLE_FILE_MIN_CHUNK_BYTES ||
    requested > RESUMABLE_FILE_MAX_CHUNK_BYTES
  ) {
    throw new Error('FILE_TRANSFER_INVALID');
  }
  return requested;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('FILE_TRANSFER_INVALID');
  }
  return value as Record<string, unknown>;
}

function parseTarget(raw: unknown): ResumableTransferTarget {
  const v = asRecord(raw);
  if (v.kind === 'inbox' || v.kind === 'clipboard') {
    return { kind: v.kind };
  }
  if (v.kind === 'workdir') {
    if (
      typeof v.workdir !== 'string' ||
      !v.workdir.trim() ||
      v.workdir.length > MAX_PATH_STRING ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(v.workdir)
    ) {
      throw new Error('FILE_TRANSFER_INVALID');
    }
    if (v.relDir !== undefined && v.relDir !== '') {
      const normalized = normalizeSafeRelativeSubPath(v.relDir);
      if (!normalized) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
      return { kind: 'workdir', workdir: v.workdir, relDir: normalized };
    }
    return { kind: 'workdir', workdir: v.workdir };
  }
  throw new Error('FILE_TRANSFER_INVALID');
}

function parseSource(raw: unknown): ResumableTransferSource {
  const v = asRecord(raw);
  if (v.kind === 'clipboard') {
    if (!isValidTransferId(v.token)) throw new Error('FILE_TRANSFER_INVALID');
    return { kind: 'clipboard', token: v.token };
  }
  if (v.kind === 'workdir') {
    if (
      typeof v.workdir !== 'string' ||
      !v.workdir.trim() ||
      v.workdir.length > MAX_PATH_STRING ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(v.workdir)
    ) {
      throw new Error('FILE_TRANSFER_INVALID');
    }
    const relPath = normalizeSafeRelativeSubPath(v.relPath);
    if (!relPath) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
    return { kind: 'workdir', workdir: v.workdir, relPath };
  }
  throw new Error('FILE_TRANSFER_INVALID');
}

function parseConflictPolicy(value: unknown): FileConflictPolicy {
  if (value === undefined) return 'rename';
  if (value === 'rename' || value === 'reject' || value === 'overwrite') return value;
  throw new Error('FILE_TRANSFER_INVALID');
}

const MAX_CHUNK_BASE64_CHARS = Math.ceil(RESUMABLE_FILE_MAX_CHUNK_BYTES / 3) * 4;

export function parseResumableFileTransferRequest(raw: unknown): ResumableFileTransferRequest {
  const v = asRecord(raw);
  switch (v.action) {
    case 'caps':
      return { action: 'caps' };

    case 'init': {
      const chunkSize = clampResumableChunkSize(v.chunkSize);
      const transferId = v.transferId === undefined ? undefined : v.transferId;
      if (transferId !== undefined && !isValidTransferId(transferId)) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      if (v.direction === 'upload') {
        const fileName = sanitizeTransferFileName(v.fileName);
        if (!fileName) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
        if (
          typeof v.size !== 'number' ||
          !Number.isSafeInteger(v.size) ||
          v.size < 0
        ) {
          throw new Error('FILE_TRANSFER_INVALID');
        }
        if (v.size > RESUMABLE_FILE_MAX_BYTES) {
          throw new Error('FILE_TRANSFER_TOO_LARGE');
        }
        if (!isValidSha256Hex(v.sha256)) {
          throw new Error('FILE_TRANSFER_INVALID');
        }
        if (
          v.mimeType !== undefined &&
          (typeof v.mimeType !== 'string' || v.mimeType.length > 128 || !MIME_RE.test(v.mimeType))
        ) {
          throw new Error('FILE_TRANSFER_INVALID');
        }
        return {
          action: 'init',
          direction: 'upload',
          ...(transferId ? { transferId } : {}),
          fileName,
          size: v.size,
          sha256: v.sha256,
          chunkSize,
          ...(typeof v.mimeType === 'string' ? { mimeType: v.mimeType } : {}),
          target: parseTarget(v.target),
          conflictPolicy: parseConflictPolicy(v.conflictPolicy),
        };
      }
      if (v.direction === 'download') {
        return {
          action: 'init',
          direction: 'download',
          ...(transferId ? { transferId } : {}),
          chunkSize,
          source: parseSource(v.source),
        };
      }
      throw new Error('FILE_TRANSFER_INVALID');
    }

    case 'chunk': {
      if (!isValidTransferId(v.transferId)) throw new Error('FILE_TRANSFER_INVALID');
      if (
        typeof v.offset !== 'number' ||
        !Number.isSafeInteger(v.offset) ||
        v.offset < 0 ||
        v.offset > RESUMABLE_FILE_MAX_BYTES
      ) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      const hasData = v.data !== undefined;
      const hasLength = v.length !== undefined;
      if (hasData === hasLength) throw new Error('FILE_TRANSFER_INVALID');
      if (v.chunkSha256 !== undefined && !isValidSha256Hex(v.chunkSha256)) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      if (hasData) {
        if (
          typeof v.data !== 'string' ||
          v.data.length === 0 ||
          v.data.length > MAX_CHUNK_BASE64_CHARS ||
          v.data.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(v.data)
        ) {
          throw new Error('FILE_TRANSFER_INVALID');
        }
        return {
          action: 'chunk',
          transferId: v.transferId,
          offset: v.offset,
          data: v.data,
          ...(typeof v.chunkSha256 === 'string' ? { chunkSha256: v.chunkSha256 } : {}),
        };
      }
      if (
        typeof v.length !== 'number' ||
        !Number.isSafeInteger(v.length) ||
        v.length < 1 ||
        v.length > RESUMABLE_FILE_MAX_CHUNK_BYTES
      ) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      return {
        action: 'chunk',
        transferId: v.transferId,
        offset: v.offset,
        length: v.length,
      };
    }

    case 'resume':
    case 'cancel': {
      if (!isValidTransferId(v.transferId)) throw new Error('FILE_TRANSFER_INVALID');
      return { action: v.action, transferId: v.transferId };
    }

    case 'finalize': {
      if (!isValidTransferId(v.transferId)) throw new Error('FILE_TRANSFER_INVALID');
      if (v.sha256 !== undefined && !isValidSha256Hex(v.sha256)) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      return {
        action: 'finalize',
        transferId: v.transferId,
        ...(typeof v.sha256 === 'string' ? { sha256: v.sha256 } : {}),
      };
    }

    case 'status': {
      if (v.transferId !== undefined && !isValidTransferId(v.transferId)) {
        throw new Error('FILE_TRANSFER_INVALID');
      }
      return {
        action: 'status',
        ...(typeof v.transferId === 'string' ? { transferId: v.transferId } : {}),
      };
    }

    default:
      throw new Error('FILE_TRANSFER_INVALID');
  }
}

/**
 * Identifies chunk data payloads on the resumable transfer channel so host dispatch
 * keeps them out of duplicate-request caches and routes them on the background lane.
 */
export function isResumableFileTransferChunk(payload: {
  channel?: unknown;
  args?: unknown;
}): boolean {
  const request = Array.isArray(payload.args)
    ? (payload.args[0] as { action?: unknown } | undefined)
    : undefined;
  return payload.channel === RESUMABLE_FILE_TRANSFER_CHANNEL && request?.action === 'chunk';
}

/** Extract a stable `FILE_TRANSFER_*` error code from any thrown error. */
export function extractFileTransferErrorCode(
  error: unknown,
): ResumableFileTransferErrorCode | null {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const match = /\b(FILE_TRANSFER_[A-Z_]+)\b/.exec(message);
  return match ? (match[1] as ResumableFileTransferErrorCode) : null;
}

/** Default capabilities advertised by a peer supporting `device-link:file-transfer:v1`. */
export function defaultResumableFileTransferCaps(): ResumableFileTransferCaps {
  return {
    version: RESUMABLE_FILE_TRANSFER_VERSION,
    maxBytes: RESUMABLE_FILE_MAX_BYTES,
    minChunkBytes: RESUMABLE_FILE_MIN_CHUNK_BYTES,
    maxChunkBytes: RESUMABLE_FILE_MAX_CHUNK_BYTES,
    defaultChunkBytes: RESUMABLE_FILE_CHUNK_BYTES,
    conflictPolicies: ['rename', 'reject', 'overwrite'],
    directions: ['upload', 'download'],
    clipboardHandoff: true,
  };
}
