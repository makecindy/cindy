import fs from 'node:fs';
import path from 'node:path';
import { MAX_FRAME_BYTES, MAX_TRANSPORT_MESSAGE_BYTES } from '@cindy/device-link';
import { posixDrivePathToWin32 } from '../shared/pathText.js';
import { getSystemPathBlocklistWithRealpaths, isPathAllowedAgainst } from './filePathPolicy.js';

export const TEXT_PREVIEW_LIMIT_MB = 10;
export const TEXT_PREVIEW_MAX_BYTES = TEXT_PREVIEW_LIMIT_MB * 1024 * 1024;
export const TEXT_PREVIEW_INLINE_TRANSPORT_BUDGET_BYTES = MAX_TRANSPORT_MESSAGE_BYTES - 64 * 1024;
/**
 * Conservative single-frame JSON budget for launchers that cannot serve out-of-band file transfers
 * (Node Host). Aligns with `DEVICE_READ_MAX_JSON_BYTES` (1.8 MiB < 2 MiB MAX_FRAME_BYTES) so even
 * legacy non-reliable controllers receive structured `oversize` instead of `PAYLOAD_TOO_LARGE`.
 */
export const TEXT_PREVIEW_SINGLE_FRAME_BUDGET_BYTES = Math.min(
  1_800_000,
  MAX_FRAME_BYTES - 256 * 1024,
);
export const TEXT_PREVIEW_INLINE_LIMIT_MB = Math.max(
  1,
  Math.floor(MAX_FRAME_BYTES / (1024 * 1024)),
);

export interface TextFilePreviewParams {
  filePath: string;
  allowFileTransfer?: boolean;
}

export interface TextFilePreviewResult {
  success: boolean;
  error?: string;
  /** 'oversize' = file > limitMb; renderer should switch to Oversize body. */
  reason?: 'oversize' | 'not_found' | 'forbidden' | 'read_failed';
  data?: string;
  transferRequired?: boolean;
  size: number;
  /** Preview cap in MB — surfaced so renderer can render dynamic copy
   * ("exceeding the {limitMb} MB preview limit") without hard-coding. */
  limitMb?: number;
}

export interface ReadTextFilePreviewOptions {
  /** Override path allowlist check (defaults to system path blocklist + realpath variants). */
  isPathAllowed?: (filePath: string) => boolean;
  /**
   * Whether this launcher can serve out-of-band file transfers (e.g. `device-link:media:fetch`).
   * Defaults to `true` (Desktop). Set `false` on Node Host so files exceeding the inline
   * Device Link transport budget return structured `reason: 'oversize'` instead of advertising
   * `transferRequired: true` to an unimplemented transfer endpoint.
   */
  canServeFileTransfer?: boolean;
}

/** Keep envelope/codec metadata outside the body budget; count UTF-8 JSON, not characters. */
export function textFilePreviewResult(bytes: Buffer, allowFileTransfer: boolean): TextFilePreviewResult {
  const metadata = { size: bytes.byteLength, limitMb: TEXT_PREVIEW_LIMIT_MB };
  if (bytes.byteLength > TEXT_PREVIEW_MAX_BYTES)
    return { success: false, reason: 'oversize' as const, ...metadata };
  const result = { success: true, data: bytes.toString('utf8'), ...metadata };
  if (
    allowFileTransfer &&
    Buffer.byteLength(JSON.stringify(result), 'utf8') > TEXT_PREVIEW_INLINE_TRANSPORT_BUDGET_BYTES
  )
    return { success: true, transferRequired: true, ...metadata };
  return result;
}

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Read at most `maxBytes + 1` bytes from an already-opened regular-file handle so a
 * growing file cannot cause unbounded memory allocation.
 */
async function readBoundedHandle(fh: fs.promises.FileHandle, maxBytes: number): Promise<Buffer> {
  const readLimit = maxBytes + 1;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (totalBytes < readLimit) {
    const toRead = Math.min(READ_CHUNK_BYTES, readLimit - totalBytes);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

/**
 * Shared `text-file:read-preview` handler body used by both Desktop main and Node Host.
 * Enforces absolute paths, system-directory blocklist (including symlink realpath targets),
 * regular-file-only checks (non-blocking open + fd re-stat to guard against FIFOs/TOCTOU),
 * bounded fd reads, and transport-budget handling.
 */
export async function readTextFilePreview(
  params: unknown,
  options: ReadTextFilePreviewOptions = {},
): Promise<TextFilePreviewResult> {
  const canTransfer = options.canServeFileTransfer !== false;
  const limitMb = canTransfer ? TEXT_PREVIEW_LIMIT_MB : TEXT_PREVIEW_INLINE_LIMIT_MB;
  const maxBytes = canTransfer ? TEXT_PREVIEW_MAX_BYTES : TEXT_PREVIEW_SINGLE_FRAME_BUDGET_BYTES;

  try {
    const rawFilePath =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as { filePath?: unknown }).filePath
        : undefined;
    const allowFileTransfer =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as { allowFileTransfer?: unknown }).allowFileTransfer === true
        : false;
    // SDK on Windows emits POSIX-style file_path (`/e/AIWork/...`); convert
    // to native Win32 (`E:\AIWork\...`) before any path checks or fs calls.
    // No-op on Mac/Linux.
    const filePath =
      typeof rawFilePath === 'string' && process.platform === 'win32' && rawFilePath
        ? posixDrivePathToWin32(rawFilePath)
        : rawFilePath;
    const checkAllowed =
      options.isPathAllowed ??
      ((candidate: string) => isPathAllowedAgainst(candidate, getSystemPathBlocklistWithRealpaths()));

    if (typeof filePath !== 'string' || !filePath || !path.isAbsolute(filePath)) {
      return {
        success: false,
        error: 'Path must be absolute',
        reason: 'forbidden',
        size: 0,
        limitMb,
      };
    }
    if (!checkAllowed(filePath)) {
      return {
        success: false,
        error: '不允许访问该路径',
        reason: 'forbidden',
        size: 0,
        limitMb,
      };
    }

    let stat: fs.Stats;
    let realPath: string;
    try {
      stat = await fs.promises.stat(filePath);
      realPath = await fs.promises.realpath(filePath);
    } catch {
      return {
        success: false,
        error: 'File not found',
        reason: 'not_found',
        size: 0,
        limitMb,
      };
    }
    // Re-check resolved realpath against the realpath-expanded system blocklist so a
    // symlink inside a user directory cannot read `/etc/passwd` (or `/private/etc/passwd`).
    if (!checkAllowed(realPath) || !isPathAllowedAgainst(realPath, getSystemPathBlocklistWithRealpaths())) {
      return {
        success: false,
        error: '不允许访问该路径',
        reason: 'forbidden',
        size: 0,
        limitMb,
      };
    }
    // Reject non-regular files (directories, FIFOs, sockets, devices) before opening so a
    // writerless FIFO cannot block the read path or stall Host shutdown.
    if (!stat.isFile()) {
      return {
        success: false,
        error: 'Path is not a regular file',
        reason: 'read_failed',
        size: 0,
        limitMb,
      };
    }

    if (stat.size > maxBytes) {
      // Don't open/read the body — renderer will switch to Oversize view based
      // on `reason: 'oversize'` and use `size` for the dynamic copy.
      return { success: false, reason: 'oversize', size: stat.size, limitMb };
    }

    // Open with O_NONBLOCK on POSIX so a TOCTOU swap to a FIFO returns immediately
    // rather than blocking inside open(2), then re-verify fdStat.isFile() & size.
    const openFlags =
      fs.constants.O_RDONLY |
      (process.platform !== 'win32' && typeof fs.constants.O_NONBLOCK === 'number'
        ? fs.constants.O_NONBLOCK
        : 0);
    const fh = await fs.promises.open(realPath, openFlags);
    let data: Buffer;
    try {
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) {
        return {
          success: false,
          error: 'Path is not a regular file',
          reason: 'read_failed',
          size: 0,
          limitMb,
        };
      }
      if (fdStat.size > maxBytes) {
        return { success: false, reason: 'oversize', size: fdStat.size, limitMb };
      }
      data = await readBoundedHandle(fh, maxBytes);
    } finally {
      await fh.close().catch(() => undefined);
    }

    if (!canTransfer) {
      if (data.byteLength > maxBytes) {
        return { success: false, reason: 'oversize', size: data.byteLength, limitMb };
      }
      const inlineResult: TextFilePreviewResult = {
        success: true,
        data: data.toString('utf8'),
        size: data.byteLength,
        limitMb,
      };
      if (Buffer.byteLength(JSON.stringify(inlineResult), 'utf8') > TEXT_PREVIEW_SINGLE_FRAME_BUDGET_BYTES) {
        return { success: false, reason: 'oversize', size: data.byteLength, limitMb };
      }
      return inlineResult;
    }

    return textFilePreviewResult(data, allowFileTransfer);
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      reason: 'read_failed',
      size: 0,
      limitMb,
    };
  }
}
