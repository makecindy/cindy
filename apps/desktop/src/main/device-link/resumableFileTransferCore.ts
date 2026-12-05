/**
 * Shared Desktop + Node Host resumable chunked file transfer engine (zero Electron imports).
 *
 * Enforces:
 * - Same-account peer ownership per transferId (caller dispatch also blocks shared-task and
 *   provider-share guests).
 * - Strict workdir / safe-inbox directory containment with `realpath` + segment `lstat`
 *   symlink checks and `O_NOFOLLOW` opens.
 * - Full-file SHA-256 verification before atomic commit out of the managed staging dir.
 * - Non-overwriting default conflict policy (`rename`) via atomic `link` / `O_EXCL`.
 * - Automatic expiry GC and immediate cleanup on cancel.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  CLIPBOARD_MAX_FILES,
  RESUMABLE_FILE_CHUNK_BYTES,
  RESUMABLE_FILE_MAX_ACTIVE_PER_PEER,
  RESUMABLE_FILE_MAX_BYTES,
  RESUMABLE_FILE_TTL_MS,
  createFileReadQueue,
  createResumableTransferControl,
  defaultResumableFileTransferCaps,
  extractFileTransferErrorCode,
  isValidSha256Hex,
  isValidTransferId,
  normalizeSafeRelativeSubPath,
  parseResumableFileTransferRequest,
  runResumableDownload,
  runResumableUpload,
  sanitizeTransferFileName,
  type FileConflictPolicy,
  type RemoteClipboardFileEntry,
  type ResumableChunkReadResult,
  type ResumableChunkWriteResult,
  type ResumableFileTransferErrorCode,
  type ResumableFileTransferRequest,
  type ResumableFinalizeResult,
  type ResumableInvoke,
  type ResumableTransferDirection,
  type ResumableTransferProgress,
  type ResumableTransferSnapshot,
  type ResumableTransferSource,
  type ResumableTransferState,
  type ResumableTransferTarget,
} from '@cindy/device-link';

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const CLIPBOARD_TOKEN_TTL_MS = 15 * 60_000;
const COMPLETED_RETENTION_MS = 15 * 60_000;
const FREE_SPACE_HEADROOM_BYTES = 128 * 1024 * 1024;
const MAX_RENAME_ATTEMPTS = 9999;

interface StagedUploadMeta {
  transferId: string;
  peer: string;
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
  chunkSize: number;
  receivedBytes: number;
  target: ResumableTransferTarget;
  conflictPolicy: FileConflictPolicy;
  state: ResumableTransferState;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  savedPath?: string;
  errorCode?: ResumableFileTransferErrorCode;
}

interface ActiveDownloadEntry {
  transferId: string;
  peer: string;
  ownerScope: ResumableTransferOwnerScope;
  absPath: string;
  fileName: string;
  size: number;
  sha256: string;
  mimeType?: string;
  chunkSize: number;
  ino: bigint;
  dev: bigint;
  mtimeMs: number;
  state: ResumableTransferState;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  handle: FileHandle | null;
}

interface ClipboardFileGrant {
  token: string;
  peer: string;
  lease: string;
  ownerScope: ResumableTransferOwnerScope;
  absPath: string;
  fileName: string;
  size: number;
  mimeType?: string;
  ino: bigint;
  dev: bigint;
  mtimeMs: number;
  expiresAt: number;
}

export interface ResumableTransferOwnerScope {
  /** Optional stable key identifying the current data owner / account boundary. */
  ownerKey?: string;
  /** Managed staging directory for `.part` and `.meta.json` files. */
  stagingRoot: string;
  /** Safe user downloads/receive directory for `inbox` and `clipboard` targets. */
  receiveRoot: string;
  /** Returns false after account switch / logout. */
  current(): boolean;
}

export type TransferWorkdirAccessMode = 'read' | 'write';

export interface AuthorizedTransferRoot {
  path: string;
  access: TransferWorkdirAccessMode;
}

export interface ResumableFileTransferHostDeps {
  captureOwner(): ResumableTransferOwnerScope;
  /**
   * Authoritative check that `workdir` is a permitted local task/project directory on this host
   * for the requested access mode (`'read'` for downloads, `'write'` for uploads).
   * Must throw or return `{ ok: false }` for unregistered, remote-device, or read-only-on-write directories.
   */
  validateWorkdir(
    workdir: string,
    mode: TransferWorkdirAccessMode,
  ): Promise<{ ok: true; canonicalDir?: string } | { ok: false; message?: string }>;
  /** Optional MIME type guesser by filename. */
  mimeOf?(fileName: string): string | undefined;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional staging TTL override for deterministic tests. */
  ttlMs?: number;
  /** Optional free-space safety check override (for tests). */
  checkFreeSpace?(dir: string, requiredBytes: number): Promise<boolean>;
  /** Returns true when a staging `.part` file is actively tracked by the local download manager. */
  isPartPathInUse?(partPath: string): boolean;
}

/** True iff `candidate` is `root` itself or strictly inside `root` (normalized, platform-safe). */
export function isPathInsideRoot(realRoot: string, realCandidate: string): boolean {
  const rel = path.relative(realRoot, realCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Validates that a remote `workdir` request both exists as a local directory AND resolves
 * inside at least one authoritative registered local root that grants the requested access
 * mode (`'read'` or `'write'`). Fails closed when no matching root grants the required access.
 */
export async function validateAuthorizedTransferWorkdir(
  requestedWorkdir: string,
  mode: TransferWorkdirAccessMode,
  deps: {
    probeDirectory: (dir: string) => Promise<{ allowed: boolean; reason?: string }>;
    listAuthorizedRoots: () =>
      | Promise<readonly (string | AuthorizedTransferRoot)[]>
      | readonly (string | AuthorizedTransferRoot)[];
  },
): Promise<{ ok: true; canonicalDir: string } | { ok: false; message: string }> {
  const trimmed = typeof requestedWorkdir === 'string' ? requestedWorkdir.trim() : '';
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { ok: false, message: 'FILE_TRANSFER_DENIED' };
  }
  const probe = await deps.probeDirectory(trimmed);
  if (!probe.allowed) {
    return { ok: false, message: probe.reason ?? 'FILE_TRANSFER_DENIED' };
  }
  let realRequested: string;
  try {
    const stat = await fs.stat(trimmed, { bigint: true });
    if (!stat.isDirectory()) return { ok: false, message: 'FILE_TRANSFER_DENIED' };
    realRequested = await fs.realpath(trimmed);
  } catch {
    return { ok: false, message: 'FILE_TRANSFER_DENIED' };
  }
  let rawRoots: readonly (string | AuthorizedTransferRoot)[];
  try {
    rawRoots = await deps.listAuthorizedRoots();
  } catch {
    return { ok: false, message: 'FILE_TRANSFER_DENIED' };
  }
  const seen = new Set<string>();
  for (const rawEntry of rawRoots) {
    const rawRoot = typeof rawEntry === 'string' ? rawEntry : rawEntry?.path;
    const access: TransferWorkdirAccessMode =
      typeof rawEntry === 'string' ? 'write' : rawEntry?.access === 'write' ? 'write' : 'read';
    if (mode === 'write' && access !== 'write') continue;
    if (typeof rawRoot !== 'string') continue;
    const candidate = rawRoot.trim();
    if (!candidate || !path.isAbsolute(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    let realRoot: string;
    try {
      realRoot = await fs.realpath(candidate);
    } catch {
      continue;
    }
    if (isPathInsideRoot(realRoot, realRequested)) {
      return { ok: true, canonicalDir: realRequested };
    }
  }
  return { ok: false, message: 'FILE_TRANSFER_DENIED' };
}

/** Compute streaming SHA-256 of a local regular file without following symlinks. */
export async function computeFileSha256(absPath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  const handle = await fs.open(absPath, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
    for await (const chunk of handle.createReadStream({ highWaterMark: 256 * 1024 })) {
      hash.update(chunk);
    }
    return { sha256: hash.digest('hex'), size: Number(stat.size) };
  } finally {
    await handle.close().catch(() => {});
  }
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Resolves a destination directory strictly inside `baseDir`, creating safe relative
 * subdirectories if needed and rejecting any symlink along the chain.
 */
export async function resolveSafeDestinationDir(
  baseDir: string,
  relDir?: string,
  createBase = false,
): Promise<string> {
  if (createBase) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o755 });
  }
  const baseLstat = await fs.lstat(baseDir, { bigint: true }).catch(() => null);
  if (!baseLstat) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
  if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) {
    throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
  }
  const realBase = await fs.realpath(baseDir);

  if (!relDir) return realBase;
  const normalized = normalizeSafeRelativeSubPath(relDir);
  if (!normalized) throw new Error('FILE_TRANSFER_PATH_ESCAPE');

  let current = realBase;
  for (const segment of normalized.split('/')) {
    const next = path.join(current, segment);
    const stat = await fs.lstat(next, { bigint: true }).catch(() => null);
    if (stat) {
      if (stat.isSymbolicLink()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
      if (!stat.isDirectory()) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
    } else {
      await fs.mkdir(next, { mode: 0o755 });
    }
    const realNext = await fs.realpath(next);
    if (!isPathInsideRoot(realBase, realNext)) {
      throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
    }
    current = realNext;
  }
  return current;
}

/**
 * Resolves a readable source file strictly inside `baseDir`, rejecting any symlink in the
 * parent chain or on the target file itself.
 */
export async function resolveSafeSourceFile(
  baseDir: string,
  relPath: string,
): Promise<string> {
  const normalized = normalizeSafeRelativeSubPath(relPath);
  if (!normalized) throw new Error('FILE_TRANSFER_PATH_ESCAPE');

  const baseLstat = await fs.lstat(baseDir, { bigint: true }).catch(() => null);
  if (!baseLstat) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
  if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) {
    throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
  }
  const realBase = await fs.realpath(baseDir);

  const segments = normalized.split('/');
  let current = realBase;
  for (let i = 0; i < segments.length; i++) {
    const next = path.join(current, segments[i]!);
    const stat = await fs.lstat(next, { bigint: true }).catch(() => null);
    if (!stat) throw new Error('FILE_TRANSFER_NOT_FOUND');
    if (stat.isSymbolicLink()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
    if (i < segments.length - 1) {
      if (!stat.isDirectory()) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
    } else if (!stat.isFile()) {
      throw new Error('FILE_TRANSFER_INVALID');
    }
    const realNext = await fs.realpath(next);
    if (!isPathInsideRoot(realBase, realNext)) {
      throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
    }
    current = realNext;
  }
  return current;
}

function splitFileNameParts(fileName: string): { stem: string; ext: string } {
  const ext = path.extname(fileName);
  if (!ext || ext === fileName) return { stem: fileName, ext: '' };
  return { stem: fileName.slice(0, -ext.length), ext };
}

function numberedFileName(fileName: string, attempt: number): string {
  if (attempt === 0) return fileName;
  const { stem, ext } = splitFileNameParts(fileName);
  return `${stem} (${attempt})${ext}`;
}

export interface AtomicCommitFsOverrides {
  /** Test seam to simulate cross-volume `EXDEV` or hardlink unavailability. */
  linkFile?: (existingPath: string, newPath: string) => Promise<void>;
  /** Test seam to simulate source-open failures. */
  openRead?: (filePath: string, flags: number) => Promise<FileHandle>;
  /** Test seam invoked on each chunk written during cross-volume staging (can throw to simulate mid-copy interruption). */
  onCrossVolumeWriteChunk?: (writtenSoFar: number, chunk: Buffer) => Promise<void> | void;
}

/**
 * Atomically commits `partPath` into `destDir` under `fileName` honoring `conflictPolicy`.
 * Never follows a symlink at the destination path and never silently overwrites when
 * `conflictPolicy` is `'rename'` or `'reject'`.
 *
 * Cross-volume safety: when `fs.link(partPath, ...)` returns `EXDEV` (or unsupported),
 * bytes are first copied into a hidden temporary file inside `destDir`, verified against
 * `expectedSize` and `expectedSha256`, and only then published atomically without ever
 * exposing a truncated final file or leaving stale destination files on failure.
 */
export interface AtomicCommitPublishGate {
  /** Called synchronously immediately before an irreversible `link`/`rename` publish. */
  enterPublish(): void;
  /** Called synchronously if that publish attempt fails so cancellation reopens for fallback/failure. */
  rollbackPublish(): void;
}

export async function atomicCommitStagedFile(
  partPath: string,
  destDir: string,
  fileName: string,
  conflictPolicy: FileConflictPolicy,
  expectedSha256: string,
  expectedSize: number,
  fsOverrides?: AtomicCommitFsOverrides,
  assertAuthorized?: () => void,
  publishGate?: AtomicCommitPublishGate,
): Promise<{ savedPath: string; finalName: string }> {
  const safeName = sanitizeTransferFileName(fileName);
  if (!safeName) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
  assertAuthorized?.();

  const linkFile = fsOverrides?.linkFile ?? ((src: string, dst: string) => fs.link(src, dst));
  const openRead = fsOverrides?.openRead ?? ((p: string, flags: number) => fs.open(p, flags));

  let stagedDestTempPath: string | null = null;

  const ensureStagedDestTemp = async (): Promise<string> => {
    if (stagedDestTempPath) return stagedDestTempPath;

    assertAuthorized?.();
    // Open and verify the source file BEFORE creating any temp file in `destDir`.
    const srcHandle = await openRead(partPath, constants.O_RDONLY | O_NOFOLLOW);
    let dstHandle: FileHandle | null = null;
    const tempPath = path.join(destDir, `.cindy-commit-${randomUUID()}.tmp`);
    try {
      const srcStat = await srcHandle.stat({ bigint: true });
      if (!srcStat.isFile()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
      assertAuthorized?.();

      dstHandle = await fs.open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
        0o644,
      );
      const hash = createHash('sha256');
      let written = 0;
      const buf = Buffer.allocUnsafe(256 * 1024);
      while (true) {
        assertAuthorized?.();
        const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        const slice = buf.subarray(0, bytesRead);
        hash.update(slice);
        let pos = 0;
        while (pos < bytesRead) {
          const res = await dstHandle.write(slice, pos, bytesRead - pos);
          pos += res.bytesWritten;
        }
        written += bytesRead;
        await fsOverrides?.onCrossVolumeWriteChunk?.(written, slice);
      }
      if (written !== expectedSize || hash.digest('hex') !== expectedSha256) {
        throw new Error('FILE_TRANSFER_INTEGRITY');
      }
      await dstHandle.sync().catch(() => {});
      await dstHandle.close();
      dstHandle = null;
      assertAuthorized?.();
      stagedDestTempPath = tempPath;
      return tempPath;
    } catch (error) {
      await dstHandle?.close().catch(() => {});
      dstHandle = null;
      await fs.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      await srcHandle.close().catch(() => {});
      await dstHandle?.close().catch(() => {});
    }
  };

  const tryExclusivePlace = async (candidatePath: string): Promise<'placed' | 'exists'> => {
    const existing = await fs.lstat(candidatePath, { bigint: true }).catch(() => null);
    if (existing) {
      if (existing.isSymbolicLink()) {
        if (conflictPolicy === 'overwrite') throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
        return 'exists';
      }
      return 'exists';
    }
    // Fast path: atomic hardlink on same filesystem (fails with EEXIST if racing).
    if (!stagedDestTempPath) {
      assertAuthorized?.();
      publishGate?.enterPublish();
      try {
        await linkFile(partPath, candidatePath);
        return 'placed';
      } catch (error) {
        publishGate?.rollbackPublish();
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') return 'exists';
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') {
          throw error;
        }
      }
    }

    // Cross-volume fallback: stage and verify into a hidden temp file on destDir's volume first,
    // then publish atomically and exclusively via `link` without overwriting any existing file.
    // Never fall back to overwriting `rename` under `'rename'` or `'reject'` policies.
    const verifiedTemp = await ensureStagedDestTemp();
    assertAuthorized?.();
    publishGate?.enterPublish();
    try {
      await linkFile(verifiedTemp, candidatePath);
      return 'placed';
    } catch (error) {
      publishGate?.rollbackPublish();
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') return 'exists';
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
        throw new Error(
          'FILE_TRANSFER_UNAVAILABLE: destination volume does not support atomic non-overwriting publish',
        );
      }
      throw error;
    }
  };

  try {
    if (conflictPolicy === 'overwrite') {
      const candidatePath = path.join(destDir, safeName);
      const existing = await fs.lstat(candidatePath, { bigint: true }).catch(() => null);
      if (existing?.isSymbolicLink()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
      if (existing?.isDirectory()) throw new Error('FILE_TRANSFER_EXISTS');
      const tempPath = path.join(destDir, `.cindy-commit-${randomUUID()}.tmp`);
      let publishSource: string | null = null;
      try {
        assertAuthorized?.();
        try {
          await linkFile(partPath, tempPath);
          publishSource = tempPath;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS') {
            throw error;
          }
          publishSource = await ensureStagedDestTemp();
        }
        // Re-check destination is still not a symlink and authorization is still current before atomic rename.
        const beforeRename = await fs.lstat(candidatePath, { bigint: true }).catch(() => null);
        if (beforeRename?.isSymbolicLink()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
        assertAuthorized?.();
        publishGate?.enterPublish();
        try {
          await fs.rename(publishSource, candidatePath);
        } catch (error) {
          publishGate?.rollbackPublish();
          throw error;
        }
        if (publishSource === stagedDestTempPath) stagedDestTempPath = null;
        return { savedPath: candidatePath, finalName: safeName };
      } catch (error) {
        if (publishSource && publishSource !== stagedDestTempPath) {
          await fs.rm(publishSource, { force: true }).catch(() => {});
        }
        throw error;
      }
    }

    if (conflictPolicy === 'reject') {
      const candidatePath = path.join(destDir, safeName);
      const placed = await tryExclusivePlace(candidatePath);
      if (placed === 'exists') throw new Error('FILE_TRANSFER_EXISTS');
      return { savedPath: candidatePath, finalName: safeName };
    }

    // Default policy: `'rename'` — never silently overwrite existing files.
    for (let attempt = 0; attempt <= MAX_RENAME_ATTEMPTS; attempt++) {
      const candidateName = numberedFileName(safeName, attempt);
      const candidatePath = path.join(destDir, candidateName);
      const placed = await tryExclusivePlace(candidatePath);
      if (placed === 'placed') {
        return { savedPath: candidatePath, finalName: candidateName };
      }
    }
    throw new Error('FILE_TRANSFER_EXISTS');
  } finally {
    if (stagedDestTempPath) {
      const leftover = stagedDestTempPath;
      stagedDestTempPath = null;
      await fs.rm(leftover, { force: true }).catch(() => {});
    }
  }
}

async function defaultCheckFreeSpace(dir: string, requiredBytes: number): Promise<boolean> {
  try {
    const space = await fs.statfs(dir);
    return Number(space.bavail) * Number(space.bsize) >= requiredBytes + FREE_SPACE_HEADROOM_BYTES;
  } catch {
    // If the platform/filesystem does not support statfs, rely on OS ENOSPC handling.
    return true;
  }
}

export function createResumableFileTransferHost(deps: ResumableFileTransferHostDeps) {
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? RESUMABLE_FILE_TTL_MS;
  const checkFreeSpace = deps.checkFreeSpace ?? defaultCheckFreeSpace;
  const queue = createFileReadQueue();

  const downloads = new Map<string, ActiveDownloadEntry>();
  const clipboardGrants = new Map<string, ClipboardFileGrant>();

  const metaFilePath = (root: string, id: string) => path.join(root, `${id}.meta.json`);
  const partFilePath = (root: string, id: string) => path.join(root, `${id}.part`);

  async function writeMetaAtomic(
    root: string,
    meta: StagedUploadMeta,
    assertAuthorized?: () => void,
  ): Promise<void> {
    assertAuthorized?.();
    const target = metaFilePath(root, meta.transferId);
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
      assertAuthorized?.();
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function readMeta(root: string, id: string): Promise<StagedUploadMeta | null> {
    try {
      const raw = await fs.readFile(metaFilePath(root, id), 'utf8');
      const parsed = JSON.parse(raw) as StagedUploadMeta;
      if (!parsed || !isValidTransferId(parsed.transferId)) return null;
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return null;
    }
  }

  async function removeUploadArtifacts(root: string, id: string): Promise<void> {
    await fs.rm(partFilePath(root, id), { force: true }).catch(() => {});
    await fs.rm(metaFilePath(root, id), { force: true }).catch(() => {});
  }

  /**
   * `.meta.json`'s `receivedBytes` is the authoritative committed upper bound.
   * Any trailing bytes in `.part` beyond `meta.receivedBytes` are uncommitted (e.g., from a
   * failed rollback truncate or a process crash between append and `writeMetaAtomic`).
   * Never expose or hash uncommitted tail bytes; trim them inside the per-transfer queue
   * when mutating.
   */
  async function reconcileCommittedPartSize(
    partPath: string,
    meta: StagedUploadMeta,
    trimTail: boolean,
    assertAuthorized?: () => void,
  ): Promise<number | null> {
    const stat = await fs.lstat(partPath, { bigint: true }).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
    const partSize = Number(stat.size);
    const committed = Math.min(partSize, meta.receivedBytes, meta.size);
    if (trimTail && partSize > committed) {
      assertAuthorized?.();
      const handle = await fs.open(partPath, constants.O_RDWR | O_NOFOLLOW);
      try {
        assertAuthorized?.();
        await handle.truncate(committed);
      } finally {
        await handle.close().catch(() => {});
      }
    }
    return committed;
  }

  async function closeDownloadEntry(id: string): Promise<void> {
    const entry = downloads.get(id);
    if (!entry) return;
    downloads.delete(id);
    await entry.handle?.close().catch(() => {});
    entry.handle = null;
  }

  async function sweepExpired(root: string): Promise<void> {
    const t = now();
    for (const [id, entry] of [...downloads]) {
      if (entry.expiresAt <= t || !entry.ownerScope.current()) {
        await closeDownloadEntry(id);
      }
    }
    for (const [token, grant] of [...clipboardGrants]) {
      if (grant.expiresAt <= t || !grant.ownerScope.current()) {
        clipboardGrants.delete(token);
      }
    }
    const names = await fs.readdir(root).catch(() => [] as string[]);
    const knownMetaIds = new Set<string>();
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue;
      const id = name.slice(0, -'.meta.json'.length);
      if (!isValidTransferId(id)) continue;
      knownMetaIds.add(id);
      const meta = await readMeta(root, id);
      if (!meta) {
        await removeUploadArtifacts(root, id);
        continue;
      }
      const cutoff =
        meta.state === 'completed' || meta.state === 'cancelled' || meta.state === 'failed'
          ? Math.min(meta.expiresAt, meta.updatedAt + COMPLETED_RETENTION_MS)
          : meta.expiresAt;
      if (cutoff <= t) {
        await removeUploadArtifacts(root, id);
      }
    }
    // Remove orphaned upload (`<uuid>.part`) and local download (`dl-<uuid>.part`) partials
    // older than TTL, while preserving any `.part` actively tracked by the local manager.
    for (const name of names) {
      if (!name.endsWith('.part')) continue;
      const base = name.slice(0, -'.part'.length);
      const isUploadPart = isValidTransferId(base) && !knownMetaIds.has(base);
      const isDownloadPart = base.startsWith('dl-') && isValidTransferId(base.slice(3));
      if (!isUploadPart && !isDownloadPart) continue;
      const fullPath = path.join(root, name);
      if (deps.isPartPathInUse?.(fullPath)) continue;
      const stat = await fs.lstat(fullPath, { bigint: true }).catch(() => null);
      if (stat && t - Number(stat.mtimeMs) > ttlMs) {
        await fs.rm(fullPath, { force: true }).catch(() => {});
      }
    }
  }

  function toUploadSnapshot(meta: StagedUploadMeta): ResumableTransferSnapshot {
    return {
      transferId: meta.transferId,
      direction: 'upload',
      fileName: meta.fileName,
      size: meta.size,
      sha256: meta.sha256,
      ...(meta.mimeType ? { mimeType: meta.mimeType } : {}),
      chunkSize: meta.chunkSize,
      receivedBytes: meta.receivedBytes,
      state: meta.state,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      expiresAt: meta.expiresAt,
      ...(meta.savedPath ? { savedPath: meta.savedPath } : {}),
      ...(meta.errorCode ? { errorCode: meta.errorCode } : {}),
    };
  }

  function toDownloadSnapshot(entry: ActiveDownloadEntry): ResumableTransferSnapshot {
    return {
      transferId: entry.transferId,
      direction: 'download',
      fileName: entry.fileName,
      size: entry.size,
      sha256: entry.sha256,
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
      chunkSize: entry.chunkSize,
      receivedBytes: 0,
      state: entry.state,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      expiresAt: entry.expiresAt,
    };
  }

  async function resolveTargetDir(
    target: ResumableTransferTarget,
    scope: ResumableTransferOwnerScope,
  ): Promise<string> {
    if (target.kind === 'inbox' || target.kind === 'clipboard') {
      return resolveSafeDestinationDir(scope.receiveRoot, undefined, true);
    }
    const validation = await deps.validateWorkdir(target.workdir, 'write');
    if (!validation.ok) throw new Error('FILE_TRANSFER_DENIED');
    const baseDir = validation.canonicalDir ?? target.workdir;
    return resolveSafeDestinationDir(baseDir, target.relDir, false);
  }

  async function handle(
    peer: string,
    rawRequest: unknown,
    assertAccess?: () => void,
  ): Promise<unknown> {
    const request: ResumableFileTransferRequest = parseResumableFileTransferRequest(rawRequest);
    const scope = deps.captureOwner();
    const check = () => {
      if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
      assertAccess?.();
    };
    check();

    if (request.action === 'caps') {
      return defaultResumableFileTransferCaps();
    }

    const root = scope.stagingRoot;
    await fs.mkdir(root, { recursive: true, mode: 0o700 });

    if (request.action === 'status' && !request.transferId) {
      await sweepExpired(root);
      const transfers: ResumableTransferSnapshot[] = [];
      for (const entry of downloads.values()) {
        if (entry.peer === peer) transfers.push(toDownloadSnapshot(entry));
      }
      const names = await fs.readdir(root).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith('.meta.json')) continue;
        const id = name.slice(0, -'.meta.json'.length);
        if (!isValidTransferId(id)) continue;
        const meta = await readMeta(root, id);
        if (meta && meta.peer === peer) {
          transfers.push(toUploadSnapshot(meta));
        }
      }
      transfers.sort((a, b) => b.updatedAt - a.updatedAt);
      return { transfers: transfers.slice(0, 64) };
    }

    if (request.action === 'init') {
      const requestedId = request.transferId;
      const transferId = requestedId ?? randomUUID();

      if (request.direction === 'upload') {
        // Lock order is strictly `${root}:tx:${transferId}` -> `${root}:admission` so
        // upload and download inits sharing a transferId are mutually exclusive without deadlocks.
        return queue(`${root}:tx:${transferId}`, async () => {
          check();
          await sweepExpired(root);

          if (requestedId) {
            const existingDownload = downloads.get(requestedId);
            if (existingDownload) {
              if (!existingDownload.ownerScope.current() || existingDownload.expiresAt <= now()) {
                await closeDownloadEntry(requestedId);
              } else {
                throw new Error(
                  existingDownload.peer !== peer ? 'FILE_TRANSFER_DENIED' : 'FILE_TRANSFER_INVALID',
                );
              }
            }
          }

          return queue(`${root}:admission`, async () => {
            check();
            await sweepExpired(root);
            // Validate target boundary up front before allocating any staging file.
            await resolveTargetDir(request.target, scope);

            // If caller passed an existing transferId, attempt idempotent resume verification.
            if (requestedId) {
              const existing = await readMeta(root, requestedId);
              if (existing) {
                if (existing.peer !== peer) throw new Error('FILE_TRANSFER_DENIED');
                if (
                  existing.sha256 !== request.sha256 ||
                  existing.size !== request.size ||
                  existing.fileName !== request.fileName
                ) {
                  throw new Error('FILE_TRANSFER_INVALID');
                }
                if (existing.expiresAt <= now()) {
                  await removeUploadArtifacts(root, existing.transferId);
                  throw new Error('FILE_TRANSFER_EXPIRED');
                }
                if (existing.state !== 'completed') {
                  check();
                  const committed = await reconcileCommittedPartSize(
                    partFilePath(root, existing.transferId),
                    existing,
                    true,
                    check,
                  );
                  check();
                  if (committed !== null) {
                    existing.receivedBytes = committed;
                  }
                } else {
                  check();
                }
                existing.updatedAt = now();
                existing.expiresAt = now() + ttlMs;
                if (existing.state === 'paused') existing.state = 'active';
                await writeMetaAtomic(root, existing, check);
                return toUploadSnapshot(existing);
              }
            }

            // Count active transfers and remaining bytes for disk-space protection.
            const names = await fs.readdir(root).catch(() => [] as string[]);
            let peerActiveCount = 0;
            let pendingBytes = 0;
            for (const name of names) {
              if (!name.endsWith('.meta.json')) continue;
              const id = name.slice(0, -'.meta.json'.length);
              if (!isValidTransferId(id)) continue;
              const meta = await readMeta(root, id);
              if (!meta) continue;
              if (meta.state === 'active' || meta.state === 'pending' || meta.state === 'paused') {
                pendingBytes += Math.max(0, meta.size - meta.receivedBytes);
                if (meta.peer === peer) peerActiveCount++;
              }
            }
            if (peerActiveCount >= RESUMABLE_FILE_MAX_ACTIVE_PER_PEER) {
              throw new Error('FILE_TRANSFER_STORAGE');
            }
            const hasSpace = await checkFreeSpace(root, pendingBytes + request.size * 2);
            if (!hasSpace) throw new Error('FILE_TRANSFER_STORAGE');
            check();

            const t = now();
            const meta: StagedUploadMeta = {
              transferId,
              peer,
              fileName: request.fileName,
              size: request.size,
              sha256: request.sha256,
              ...(request.mimeType ? { mimeType: request.mimeType } : {}),
              chunkSize: request.chunkSize ?? RESUMABLE_FILE_CHUNK_BYTES,
              receivedBytes: 0,
              target: request.target,
              conflictPolicy: request.conflictPolicy ?? 'rename',
              state: 'active',
              createdAt: t,
              updatedAt: t,
              expiresAt: t + ttlMs,
            };
            await fs.writeFile(partFilePath(root, transferId), '', { flag: 'wx', mode: 0o600 });
            try {
              await writeMetaAtomic(root, meta, check);
            } catch (error) {
              await fs.rm(partFilePath(root, transferId), { force: true }).catch(() => {});
              throw error;
            }
            return toUploadSnapshot(meta);
          });
        });
      }

      // Download init — serialized on the same `${root}:tx:${transferId}` key as upload init.
      return queue(`${root}:tx:${transferId}`, async () => {
        check();
        await sweepExpired(root);

        if (requestedId) {
          const existingDownload = downloads.get(requestedId);
          if (existingDownload) {
            if (!existingDownload.ownerScope.current() || existingDownload.expiresAt <= now()) {
              await closeDownloadEntry(requestedId);
            } else if (existingDownload.peer !== peer) {
              throw new Error('FILE_TRANSFER_DENIED');
            }
          }
          const existingUpload = await readMeta(root, requestedId);
          if (existingUpload) {
            throw new Error(
              existingUpload.peer !== peer ? 'FILE_TRANSFER_DENIED' : 'FILE_TRANSFER_INVALID',
            );
          }
        }

        let absPath: string;
        let fileName: string;
        let mimeType: string | undefined;
        let clipboardGrant: ClipboardFileGrant | null = null;

        if (request.source.kind === 'clipboard') {
          const grant = clipboardGrants.get(request.source.token);
          if (!grant || grant.peer !== peer || !grant.ownerScope.current()) {
            throw new Error('FILE_TRANSFER_DENIED');
          }
          if (grant.expiresAt <= now()) {
            clipboardGrants.delete(request.source.token);
            throw new Error('FILE_TRANSFER_EXPIRED');
          }
          clipboardGrant = grant;
          absPath = grant.absPath;
          fileName = grant.fileName;
          mimeType = grant.mimeType;
        } else {
          const validation = await deps.validateWorkdir(request.source.workdir, 'read');
          if (!validation.ok) throw new Error('FILE_TRANSFER_DENIED');
          const baseDir = validation.canonicalDir ?? request.source.workdir;
          absPath = await resolveSafeSourceFile(baseDir, request.source.relPath);
          const sanitized = sanitizeTransferFileName(path.basename(absPath));
          if (!sanitized) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
          fileName = sanitized;
          mimeType = deps.mimeOf?.(fileName);
        }

        const handle = await fs.open(absPath, constants.O_RDONLY | O_NOFOLLOW);
        try {
          const stat = await handle.stat({ bigint: true });
          if (!stat.isFile()) throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
          const size = Number(stat.size);
          if (size > RESUMABLE_FILE_MAX_BYTES) throw new Error('FILE_TRANSFER_TOO_LARGE');

          // Verify opened file identity still matches the clipboard grant (anti-swap/TOCTOU).
          if (
            clipboardGrant &&
            (stat.ino !== clipboardGrant.ino ||
              stat.dev !== clipboardGrant.dev ||
              size !== clipboardGrant.size ||
              Math.trunc(Number(stat.mtimeMs)) !== clipboardGrant.mtimeMs)
          ) {
            clipboardGrants.delete(clipboardGrant.token);
            throw new Error('FILE_TRANSFER_SOURCE_CHANGED');
          }

          // If caller supplied an existing transferId owned by this peer, reuse it when
          // identical or reject on mismatch — never overwrite or leak its open file handle.
          if (requestedId) {
            const existing = downloads.get(requestedId);
            if (existing) {
              const sameSource =
                existing.absPath === absPath &&
                existing.ino === stat.ino &&
                existing.dev === stat.dev &&
                existing.size === size &&
                existing.mtimeMs === Math.trunc(Number(stat.mtimeMs));
              if (!sameSource) {
                throw new Error('FILE_TRANSFER_INVALID');
              }
              existing.updatedAt = now();
              existing.expiresAt = now() + ttlMs;
              await handle.close().catch(() => {});
              return toDownloadSnapshot(existing);
            }
          }

          // Compute full SHA-256 upfront so downloader can verify integrity before commit.
          const hash = createHash('sha256');
          const buf = Buffer.allocUnsafe(256 * 1024);
          let pos = 0;
          while (pos < size) {
            check();
            const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
            if (bytesRead === 0) break;
            hash.update(buf.subarray(0, bytesRead));
            pos += bytesRead;
          }
          const afterStat = await handle.stat({ bigint: true });
          if (
            afterStat.ino !== stat.ino ||
            afterStat.dev !== stat.dev ||
            afterStat.size !== stat.size ||
            Math.trunc(Number(afterStat.mtimeMs)) !== Math.trunc(Number(stat.mtimeMs))
          ) {
            throw new Error('FILE_TRANSFER_SOURCE_CHANGED');
          }

          const t = now();
          check();
          const entry: ActiveDownloadEntry = {
            transferId,
            peer,
            ownerScope: scope,
            absPath,
            fileName,
            size,
            sha256: hash.digest('hex'),
            ...(mimeType ? { mimeType } : {}),
            chunkSize: request.chunkSize ?? RESUMABLE_FILE_CHUNK_BYTES,
            ino: stat.ino,
            dev: stat.dev,
            mtimeMs: Math.trunc(Number(stat.mtimeMs)),
            state: 'active',
            createdAt: t,
            updatedAt: t,
            expiresAt: t + ttlMs,
            handle,
          };
          downloads.set(transferId, entry);
          return toDownloadSnapshot(entry);
        } catch (error) {
          await handle.close().catch(() => {});
          throw error;
        }
      });
    }

    const transferId = request.transferId!;
    return queue(`${root}:tx:${transferId}`, async () => {
      check();

      // Check active downloads first.
      const download = downloads.get(transferId);
      if (download) {
        if (download.peer !== peer || !download.ownerScope.current()) {
          if (!download.ownerScope.current()) await closeDownloadEntry(transferId);
          throw new Error('FILE_TRANSFER_DENIED');
        }
        if (download.expiresAt <= now()) {
          await closeDownloadEntry(transferId);
          throw new Error('FILE_TRANSFER_EXPIRED');
        }
        if (request.action === 'status' || request.action === 'resume') {
          download.updatedAt = now();
          download.expiresAt = now() + ttlMs;
          return toDownloadSnapshot(download);
        }
        if (request.action === 'cancel') {
          await closeDownloadEntry(transferId);
          return { transferId, state: 'cancelled' as const };
        }
        if (request.action === 'finalize') {
          const snapshot = toDownloadSnapshot(download);
          await closeDownloadEntry(transferId);
          return {
            transferId,
            state: 'completed' as const,
            fileName: snapshot.fileName,
            size: snapshot.size,
            sha256: snapshot.sha256,
          } satisfies ResumableFinalizeResult;
        }
        if (request.action === 'chunk') {
          if (request.length === undefined) throw new Error('FILE_TRANSFER_INVALID');
          if (!download.handle) throw new Error('FILE_TRANSFER_EXPIRED');
          const curStat = await download.handle.stat({ bigint: true });
          if (
            curStat.ino !== download.ino ||
            curStat.dev !== download.dev ||
            Number(curStat.size) !== download.size ||
            Math.trunc(Number(curStat.mtimeMs)) !== download.mtimeMs
          ) {
            await closeDownloadEntry(transferId);
            throw new Error('FILE_TRANSFER_SOURCE_CHANGED');
          }
          if (request.offset > download.size) {
            throw new Error('FILE_TRANSFER_OFFSET_MISMATCH');
          }
          const toRead = Math.min(request.length, download.size - request.offset);
          const buf = Buffer.allocUnsafe(toRead);
          let totalRead = 0;
          while (totalRead < toRead) {
            check();
            const { bytesRead } = await download.handle.read(
              buf,
              totalRead,
              toRead - totalRead,
              request.offset + totalRead,
            );
            if (bytesRead === 0) break;
            totalRead += bytesRead;
          }
          check();
          const slice = buf.subarray(0, totalRead);
          download.updatedAt = now();
          download.expiresAt = now() + ttlMs;
          const result: ResumableChunkReadResult = {
            transferId,
            offset: request.offset,
            data: slice.toString('base64'),
            chunkSha256: sha256Buffer(slice),
            eof: request.offset + totalRead >= download.size,
            totalSize: download.size,
          };
          return result;
        }
      }

      // Otherwise handle staged upload.
      const meta = await readMeta(root, transferId);
      if (!meta) throw new Error('FILE_TRANSFER_NOT_FOUND');
      if (meta.peer !== peer) throw new Error('FILE_TRANSFER_DENIED');
      if (meta.state !== 'completed' && meta.expiresAt <= now()) {
        await removeUploadArtifacts(root, transferId);
        throw new Error('FILE_TRANSFER_EXPIRED');
      }

      const partPath = partFilePath(root, transferId);

      if (request.action === 'status') {
        if (meta.state !== 'completed') {
          const committed = await reconcileCommittedPartSize(partPath, meta, false);
          if (committed !== null) {
            meta.receivedBytes = committed;
          }
        }
        return toUploadSnapshot(meta);
      }

      if (request.action === 'resume') {
        if (meta.state === 'cancelled') throw new Error('FILE_TRANSFER_CANCELLED');
        if (meta.state !== 'completed') {
          const committed = await reconcileCommittedPartSize(partPath, meta, true, check);
          check();
          if (committed === null) {
            await removeUploadArtifacts(root, transferId);
            throw new Error('FILE_TRANSFER_NOT_FOUND');
          }
          meta.receivedBytes = committed;
          meta.state = 'active';
          meta.updatedAt = now();
          meta.expiresAt = now() + ttlMs;
          await writeMetaAtomic(root, meta, check);
        }
        return toUploadSnapshot(meta);
      }

      if (request.action === 'cancel') {
        await removeUploadArtifacts(root, transferId);
        return { transferId, state: 'cancelled' as const };
      }

      if (request.action === 'chunk') {
        if (request.data === undefined) throw new Error('FILE_TRANSFER_INVALID');
        if (meta.state === 'completed') {
          return {
            transferId,
            receivedBytes: meta.size,
            state: 'completed',
          } satisfies ResumableChunkWriteResult;
        }
        const bytes = Buffer.from(request.data, 'base64');
        if (!bytes.length || bytes.length > meta.chunkSize) {
          throw new Error('FILE_TRANSFER_INVALID');
        }
        if (request.chunkSha256 && sha256Buffer(bytes) !== request.chunkSha256) {
          throw new Error('FILE_TRANSFER_INTEGRITY');
        }
        if (request.offset + bytes.length > meta.size) {
          throw new Error('FILE_TRANSFER_INVALID');
        }

        const handle = await fs.open(partPath, constants.O_RDWR | O_NOFOLLOW);
        let rollbackSize: number | null = null;
        try {
          const stat = await handle.stat({ bigint: true });
          const rawSize = Number(stat.size);
          const currentSize = Math.min(rawSize, meta.receivedBytes, meta.size);
          if (rawSize > currentSize) {
            check();
            await handle.truncate(currentSize);
          }
          // Idempotent replay check: if the same range was already persisted with identical bytes,
          // acknowledge without corrupting the file (handles dropped ACKs during disconnects).
          if (request.offset < currentSize && request.offset + bytes.length <= currentSize) {
            const existing = Buffer.allocUnsafe(bytes.length);
            let readPos = 0;
            while (readPos < bytes.length) {
              check();
              const { bytesRead } = await handle.read(
                existing,
                readPos,
                bytes.length - readPos,
                request.offset + readPos,
              );
              if (bytesRead === 0) break;
              readPos += bytesRead;
            }
            check();
            if (readPos === bytes.length && existing.equals(bytes)) {
              meta.receivedBytes = currentSize;
              meta.updatedAt = now();
              meta.expiresAt = now() + ttlMs;
              await writeMetaAtomic(root, meta, check);
              return {
                transferId,
                receivedBytes: currentSize,
                state: 'active',
              } satisfies ResumableChunkWriteResult;
            }
            throw new Error('FILE_TRANSFER_OFFSET_MISMATCH');
          }
          if (request.offset !== currentSize) {
            throw new Error('FILE_TRANSFER_OFFSET_MISMATCH');
          }
          check();
          rollbackSize = currentSize;
          let written = 0;
          while (written < bytes.length) {
            check();
            const res = await handle.write(
              bytes,
              written,
              bytes.length - written,
              request.offset + written,
            );
            written += res.bytesWritten;
          }
          meta.receivedBytes = currentSize + written;
          meta.state = 'active';
          meta.updatedAt = now();
          meta.expiresAt = now() + ttlMs;
          check();
          await writeMetaAtomic(root, meta, check);
          rollbackSize = null;
          return {
            transferId,
            receivedBytes: meta.receivedBytes,
            state: 'active',
          } satisfies ResumableChunkWriteResult;
        } catch (error) {
          if (rollbackSize !== null) {
            await handle.truncate(rollbackSize).catch(() => {});
          }
          throw error;
        } finally {
          await handle.close().catch(() => {});
        }
      }

      if (request.action === 'finalize') {
        if (meta.state === 'completed') {
          return {
            transferId,
            state: 'completed',
            fileName: meta.fileName,
            size: meta.size,
            sha256: meta.sha256,
            savedPath: meta.savedPath,
          } satisfies ResumableFinalizeResult;
        }
        if (request.sha256 && request.sha256 !== meta.sha256) {
          await removeUploadArtifacts(root, transferId);
          throw new Error('FILE_TRANSFER_INTEGRITY');
        }
        const committed = await reconcileCommittedPartSize(partPath, meta, true, check);
        check();
        if (committed === null || committed !== meta.size) {
          throw new Error('FILE_TRANSFER_INTEGRITY');
        }
        const verified = await computeFileSha256(partPath);
        check();
        if (verified.size !== meta.size || verified.sha256 !== meta.sha256) {
          await removeUploadArtifacts(root, transferId);
          throw new Error('FILE_TRANSFER_INTEGRITY');
        }
        // Re-validate target directory right before commit to prevent TOCTOU symlink swaps.
        const destDir = await resolveTargetDir(meta.target, scope);
        check();
        const { savedPath, finalName } = await atomicCommitStagedFile(
          partPath,
          destDir,
          meta.fileName,
          meta.conflictPolicy,
          meta.sha256,
          meta.size,
          undefined,
          check,
        );
        await fs.rm(partPath, { force: true }).catch(() => {});
        meta.state = 'completed';
        meta.receivedBytes = meta.size;
        meta.fileName = finalName;
        meta.savedPath = savedPath;
        meta.updatedAt = now();
        meta.expiresAt = now() + COMPLETED_RETENTION_MS;
        await writeMetaAtomic(root, meta);
        return {
          transferId,
          state: 'completed',
          fileName: finalName,
          size: meta.size,
          sha256: meta.sha256,
          savedPath,
        } satisfies ResumableFinalizeResult;
      }

      throw new Error('FILE_TRANSFER_INVALID');
    });
  }

  /**
   * Registers host-local files copied onto the clipboard as opaque, controller- and lease-bound
   * handoff tokens. Never exposes host absolute paths in the returned descriptors.
   */
  async function registerClipboardFiles(
    peer: string,
    lease: string,
    filePaths: readonly string[],
  ): Promise<RemoteClipboardFileEntry[]> {
    const scope = deps.captureOwner();
    if (!scope.current()) return [];
    const entries: RemoteClipboardFileEntry[] = [];
    const expiresAt = now() + CLIPBOARD_TOKEN_TTL_MS;
    for (const rawPath of filePaths) {
      if (entries.length >= CLIPBOARD_MAX_FILES) break;
      const trimmed = rawPath.trim();
      if (!trimmed) continue;
      let absPath: string;
      try {
        const lstat = await fs.lstat(trimmed, { bigint: true });
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        absPath = await fs.realpath(trimmed);
      } catch {
        continue;
      }
      const stat = await fs.stat(absPath, { bigint: true }).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      const size = Number(stat.size);
      if (size > RESUMABLE_FILE_MAX_BYTES) continue;
      const fileName = sanitizeTransferFileName(path.basename(absPath));
      if (!fileName) continue;
      const token = randomUUID();
      const mimeType = deps.mimeOf?.(fileName);
      clipboardGrants.set(token, {
        token,
        peer,
        lease,
        ownerScope: scope,
        absPath,
        fileName,
        size,
        mimeType,
        ino: stat.ino,
        dev: stat.dev,
        mtimeMs: Math.trunc(Number(stat.mtimeMs)),
        expiresAt,
      });
      entries.push({
        token,
        name: fileName,
        size,
        ...(mimeType ? { mimeType } : {}),
      });
    }
    return entries;
  }

  function revokeClipboardLease(lease: string): void {
    for (const [token, grant] of [...clipboardGrants]) {
      if (grant.lease === lease) clipboardGrants.delete(token);
    }
  }

  async function revokePeer(peer: string): Promise<void> {
    for (const [token, grant] of [...clipboardGrants]) {
      if (grant.peer === peer) clipboardGrants.delete(token);
    }
    for (const [id, entry] of [...downloads]) {
      if (entry.peer === peer) await closeDownloadEntry(id);
    }
  }

  async function dispose(): Promise<void> {
    clipboardGrants.clear();
    for (const id of [...downloads.keys()]) {
      await closeDownloadEntry(id);
    }
  }

  return {
    handle,
    registerClipboardFiles,
    revokeClipboardLease,
    revokePeer,
    sweepExpired: () => sweepExpired(deps.captureOwner().stagingRoot),
    dispose,
  };
}

// ── Controller-side Transfer Manager ────────────────────────────────────────

export interface ManagedTransferRecord {
  id: string;
  remoteTransferId?: string;
  peerDeviceId: string;
  direction: ResumableTransferDirection;
  fileName: string;
  size: number;
  sha256: string;
  transferredBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  state: ResumableTransferState;
  savedPath?: string;
  errorCode?: ResumableFileTransferErrorCode;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ResumableFileTransferManagerDeps {
  captureOwner(): ResumableTransferOwnerScope;
  invokePeer(
    peerDeviceId: string,
    request: ResumableFileTransferRequest,
    options?: { preSend?: () => void },
  ): Promise<unknown>;
  /**
   * Optional per-peer explicit-close epoch (e.g. Desktop `getRemoteLinkCloseEpoch`).
   * Bound per transfer run and rechecked before every send so closing a peer link during
   * local chunk I/O never reopens it, while ordinary network drops keep the same epoch
   * and resume automatically.
   */
  getCloseEpoch?(peerDeviceId: string): number;
  mimeOf?(fileName: string): string | undefined;
  now?: () => number;
}

interface InternalManagedTransfer {
  record: ManagedTransferRecord;
  ownerScope: ResumableTransferOwnerScope;
  control: ReturnType<typeof createResumableTransferControl>;
  promise: Promise<ManagedTransferRecord>;
  localPartPath?: string;
  commitLocked?: boolean;
  resumeFn?: () => Promise<ManagedTransferRecord>;
  cleanupFn?: () => Promise<void>;
}

/**
 * Controller-side manager tracking outgoing (`sendFile`) and incoming (`receiveFile`)
 * resumable transfers for UI surfaces and `cindy_helper` tools.
 */
export function createResumableFileTransferManager(deps: ResumableFileTransferManagerDeps) {
  const now = deps.now ?? Date.now;
  const transfers = new Map<string, InternalManagedTransfer>();
  const listeners = new Set<(records: ManagedTransferRecord[]) => void>();

  const isItemOwnerCurrent = (
    item: InternalManagedTransfer,
    currentScope?: ResumableTransferOwnerScope,
  ): boolean => {
    if (!item.ownerScope.current()) return false;
    if (
      currentScope?.ownerKey !== undefined &&
      item.ownerScope.ownerKey !== undefined &&
      currentScope.ownerKey !== item.ownerScope.ownerKey
    ) {
      return false;
    }
    return true;
  };

  const emit = () => {
    const list = snapshotRaw();
    for (const listener of listeners) {
      try {
        listener(list);
      } catch {
        /* observer only */
      }
    }
  };

  const snapshotRaw = (): ManagedTransferRecord[] =>
    [...transfers.values()]
      .map((item) => ({ ...item.record }))
      .sort((a, b) => b.createdAt - a.createdAt);

  const pruneStaleOwners = (notifyIfPruned = true): boolean => {
    const currentScope = deps.captureOwner();
    let pruned = false;
    for (const [id, item] of [...transfers]) {
      if (isItemOwnerCurrent(item, currentScope)) continue;
      pruned = true;
      transfers.delete(id);
      item.resumeFn = undefined;
      item.control.cancel();
      if (item.localPartPath) {
        const stalePart = item.localPartPath;
        item.localPartPath = undefined;
        void fs.rm(stalePart, { force: true }).catch(() => {});
      }
    }
    if (pruned && notifyIfPruned) emit();
    return pruned;
  };

  const snapshot = (): ManagedTransferRecord[] => {
    pruneStaleOwners(false);
    return snapshotRaw();
  };

  const applyProgress = (
    item: InternalManagedTransfer,
    progress: ResumableTransferProgress,
  ) => {
    if (!isItemOwnerCurrent(item)) {
      pruneStaleOwners(true);
      return;
    }
    if (!transfers.has(item.record.id)) return;
    item.record.remoteTransferId = progress.transferId;
    item.record.transferredBytes = progress.transferredBytes;
    item.record.size = progress.totalBytes;
    item.record.speedBps = progress.speedBps;
    item.record.etaSeconds = progress.etaSeconds;
    item.record.state = progress.state;
    item.record.updatedAt = now();
    emit();
  };

  async function sendFile(params: {
    peerDeviceId: string;
    localFilePath: string;
    target: ResumableTransferTarget;
    conflictPolicy?: FileConflictPolicy;
    chunkSize?: number;
    existingTransferId?: string;
  }): Promise<ManagedTransferRecord> {
    pruneStaleOwners(true);
    const scope = deps.captureOwner();
    if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
    const initialCloseEpoch = deps.getCloseEpoch?.(params.peerDeviceId);

    const lstat = await fs.lstat(params.localFilePath, { bigint: true });
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('FILE_TRANSFER_SYMLINK_REJECTED');
    }
    const absPath = await fs.realpath(params.localFilePath);
    const fileName = sanitizeTransferFileName(path.basename(absPath));
    if (!fileName) throw new Error('FILE_TRANSFER_PATH_ESCAPE');
    const { sha256, size } = await computeFileSha256(absPath);
    if (size > RESUMABLE_FILE_MAX_BYTES) throw new Error('FILE_TRANSFER_TOO_LARGE');
    if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
    if (
      initialCloseEpoch !== undefined &&
      deps.getCloseEpoch &&
      deps.getCloseEpoch(params.peerDeviceId) !== initialCloseEpoch
    ) {
      throw new Error('FILE_TRANSFER_CANCELLED');
    }

    const id = randomUUID();
    const control = createResumableTransferControl();
    const t = now();
    const record: ManagedTransferRecord = {
      id,
      remoteTransferId: params.existingTransferId,
      peerDeviceId: params.peerDeviceId,
      direction: 'upload',
      fileName,
      size,
      sha256,
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      state: 'pending',
      createdAt: t,
      updatedAt: t,
    };

    const run = async (
      remoteId: string | undefined,
      activeControl: ReturnType<typeof createResumableTransferControl>,
      runCloseEpoch: number | undefined,
    ): Promise<ManagedTransferRecord> => {
      const assertRunLinkCurrent = () => {
        if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
        if (
          runCloseEpoch !== undefined &&
          deps.getCloseEpoch &&
          deps.getCloseEpoch(params.peerDeviceId) !== runCloseEpoch
        ) {
          throw new Error('FILE_TRANSFER_CANCELLED');
        }
      };
      let handle: FileHandle | null = null;
      try {
        assertRunLinkCurrent();
        handle = await fs.open(absPath, constants.O_RDONLY | O_NOFOLLOW);
        const activeHandle = handle;
        const invoke: ResumableInvoke = async <T = unknown>(req: ResumableFileTransferRequest) => {
          assertRunLinkCurrent();
          return (await deps.invokePeer(params.peerDeviceId, req, {
            preSend: assertRunLinkCurrent,
          })) as T;
        };
        const result = await runResumableUpload({
          fileName,
          size,
          sha256,
          mimeType: deps.mimeOf?.(fileName),
          target: params.target,
          conflictPolicy: params.conflictPolicy ?? 'rename',
          transferId: remoteId,
          chunkSize: params.chunkSize,
          now,
          control: activeControl,
          invoke,
          readChunk: async (offset, length) => {
            assertRunLinkCurrent();
            const buf = Buffer.allocUnsafe(length);
            let totalRead = 0;
            while (totalRead < length) {
              const { bytesRead } = await activeHandle.read(
                buf,
                totalRead,
                length - totalRead,
                offset + totalRead,
              );
              if (bytesRead === 0) break;
              totalRead += bytesRead;
            }
            assertRunLinkCurrent();
            const slice = buf.subarray(0, totalRead);
            return {
              data: slice.toString('base64'),
              chunkSha256: sha256Buffer(slice),
            };
          },
          onProgress: (progress) => applyProgress(item, progress),
        });
        if (!scope.current() || !transfers.has(id)) {
          pruneStaleOwners(true);
          throw new Error('FILE_TRANSFER_DENIED');
        }
        item.record.remoteTransferId = result.transferId;
        item.record.state = 'completed';
        item.record.transferredBytes = result.size;
        item.record.savedPath = result.savedPath;
        item.record.fileName = result.fileName;
        item.record.errorCode = undefined;
        item.record.errorMessage = undefined;
        item.record.updatedAt = now();
        emit();
        return { ...item.record };
      } catch (error) {
        if (!scope.current() || !transfers.has(id)) {
          pruneStaleOwners(true);
          throw error;
        }
        const code = extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
        item.record.state = activeControl.isCancelled ? 'cancelled' : 'failed';
        item.record.errorCode = code;
        item.record.errorMessage = error instanceof Error ? error.message : String(error);
        item.record.updatedAt = now();
        emit();
        throw error;
      } finally {
        await handle?.close().catch(() => {});
      }
    };

    const item: InternalManagedTransfer = {
      record,
      ownerScope: scope,
      control,
      promise: Promise.resolve(record),
    };
    let cleanedUp = false;
    item.cleanupFn = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const remoteTransferId = item.record.remoteTransferId;
      if (remoteTransferId && scope.current()) {
        await deps
          .invokePeer(params.peerDeviceId, { action: 'cancel', transferId: remoteTransferId })
          .catch(() => {});
      }
    };
    item.resumeFn = () => {
      if (!isItemOwnerCurrent(item, deps.captureOwner())) {
        pruneStaleOwners(true);
        return Promise.reject(new Error('FILE_TRANSFER_DENIED'));
      }
      const nextControl = createResumableTransferControl();
      const nextCloseEpoch = deps.getCloseEpoch?.(params.peerDeviceId);
      item.control = nextControl;
      item.record.state = 'active';
      item.record.errorCode = undefined;
      item.record.errorMessage = undefined;
      item.record.updatedAt = now();
      emit();
      const nextPromise = run(item.record.remoteTransferId, nextControl, nextCloseEpoch);
      item.promise = nextPromise;
      return nextPromise;
    };
    transfers.set(id, item);
    emit();
    const promise = run(params.existingTransferId, control, initialCloseEpoch);
    item.promise = promise;
    return promise;
  }

  async function receiveFile(params: {
    peerDeviceId: string;
    source: ResumableTransferSource;
    /** Local destination directory (must be validated by caller or defaults to owner's safe receiveRoot). */
    localDestDir?: string;
    conflictPolicy?: FileConflictPolicy;
    chunkSize?: number;
  }): Promise<ManagedTransferRecord> {
    pruneStaleOwners(true);
    const scope = deps.captureOwner();
    if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
    const initialCloseEpoch = deps.getCloseEpoch?.(params.peerDeviceId);
    const destDir = await resolveSafeDestinationDir(
      params.localDestDir ?? scope.receiveRoot,
      undefined,
      !params.localDestDir,
    );
    await fs.mkdir(scope.stagingRoot, { recursive: true, mode: 0o700 });
    if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
    if (
      initialCloseEpoch !== undefined &&
      deps.getCloseEpoch &&
      deps.getCloseEpoch(params.peerDeviceId) !== initialCloseEpoch
    ) {
      throw new Error('FILE_TRANSFER_CANCELLED');
    }

    const id = randomUUID();
    const localPartPath = path.join(scope.stagingRoot, `dl-${id}.part`);
    const control = createResumableTransferControl();
    const t = now();
    const record: ManagedTransferRecord = {
      id,
      peerDeviceId: params.peerDeviceId,
      direction: 'download',
      fileName: '',
      size: 0,
      sha256: '',
      transferredBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      state: 'pending',
      createdAt: t,
      updatedAt: t,
    };

    const item: InternalManagedTransfer = {
      record,
      ownerScope: scope,
      control,
      promise: Promise.resolve(record),
      localPartPath,
    };
    let cleanedUp = false;
    item.cleanupFn = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const remoteTransferId = item.record.remoteTransferId;
      if (remoteTransferId && scope.current()) {
        await deps
          .invokePeer(params.peerDeviceId, { action: 'cancel', transferId: remoteTransferId })
          .catch(() => {});
      }
      await fs.rm(localPartPath, { force: true }).catch(() => {});
    };
    transfers.set(id, item);
    emit();

    const run = async (
      remoteId: string | undefined,
      activeControl: ReturnType<typeof createResumableTransferControl>,
      runCloseEpoch: number | undefined,
    ): Promise<ManagedTransferRecord> => {
      item.commitLocked = false;
      const assertRunLinkCurrent = () => {
        if (!scope.current()) throw new Error('FILE_TRANSFER_DENIED');
        if (
          runCloseEpoch !== undefined &&
          deps.getCloseEpoch &&
          deps.getCloseEpoch(params.peerDeviceId) !== runCloseEpoch
        ) {
          throw new Error('FILE_TRANSFER_CANCELLED');
        }
      };
      try {
        assertRunLinkCurrent();
        const existingStat = await fs.lstat(localPartPath, { bigint: true }).catch(() => null);
        let initialOffset = 0;
        if (existingStat && !existingStat.isSymbolicLink() && existingStat.isFile()) {
          initialOffset = Number(existingStat.size);
        } else {
          await fs.writeFile(localPartPath, '', { flag: 'wx', mode: 0o600 });
        }
        const invoke: ResumableInvoke = async <T = unknown>(req: ResumableFileTransferRequest) => {
          assertRunLinkCurrent();
          return (await deps.invokePeer(params.peerDeviceId, req, {
            preSend: assertRunLinkCurrent,
          })) as T;
        };
        const result = await runResumableDownload({
          source: params.source,
          transferId: remoteId,
          initialOffset,
          chunkSize: params.chunkSize,
          now,
          control: activeControl,
          invoke,
          writeChunk: async (offset, dataBase64, chunkSha256, meta) => {
            assertRunLinkCurrent();
            if (!item.record.fileName) {
              item.record.fileName = meta.fileName;
              item.record.size = meta.size;
              item.record.sha256 = meta.sha256;
            }
            const bytes = Buffer.from(dataBase64, 'base64');
            if (chunkSha256 && sha256Buffer(bytes) !== chunkSha256) {
              throw new Error('FILE_TRANSFER_INTEGRITY');
            }
            const handle = await fs.open(localPartPath, constants.O_RDWR | O_NOFOLLOW);
            try {
              let written = 0;
              while (written < bytes.length) {
                const res = await handle.write(
                  bytes,
                  written,
                  bytes.length - written,
                  offset + written,
                );
                written += res.bytesWritten;
              }
            } finally {
              await handle.close().catch(() => {});
            }
            assertRunLinkCurrent();
          },
          commitDownload: async (meta) => {
            const assertDownloadCommitAllowed = () => {
              if (activeControl.isCancelled) throw new Error('FILE_TRANSFER_CANCELLED');
              assertRunLinkCurrent();
            };
            assertDownloadCommitAllowed();
            const verified = await computeFileSha256(localPartPath);
            assertDownloadCommitAllowed();
            if (verified.size !== meta.size || verified.sha256 !== meta.sha256) {
              await fs.rm(localPartPath, { force: true }).catch(() => {});
              throw new Error('FILE_TRANSFER_INTEGRITY');
            }
            const { savedPath, finalName } = await atomicCommitStagedFile(
              localPartPath,
              destDir,
              meta.fileName,
              params.conflictPolicy ?? 'rename',
              meta.sha256,
              meta.size,
              undefined,
              assertDownloadCommitAllowed,
              {
                enterPublish: () => {
                  item.commitLocked = true;
                },
                rollbackPublish: () => {
                  item.commitLocked = false;
                },
              },
            );
            await fs.rm(localPartPath, { force: true }).catch(() => {});
            item.record.fileName = finalName;
            item.record.savedPath = savedPath;
            return { savedPath };
          },
          discardLocalPartial: async () => {
            await fs.rm(localPartPath, { force: true }).catch(() => {});
          },
          onProgress: (progress) => applyProgress(item, progress),
        });
        if (!scope.current() || !transfers.has(id)) {
          pruneStaleOwners(true);
          throw new Error('FILE_TRANSFER_DENIED');
        }
        item.record.remoteTransferId = result.transferId;
        item.record.state = 'completed';
        item.record.transferredBytes = result.size;
        item.record.savedPath = result.savedPath;
        item.record.errorCode = undefined;
        item.record.errorMessage = undefined;
        item.record.updatedAt = now();
        emit();
        return { ...item.record };
      } catch (error) {
        if (!scope.current() || !transfers.has(id)) {
          pruneStaleOwners(true);
          throw error;
        }
        const code = extractFileTransferErrorCode(error) ?? 'FILE_TRANSFER_UNAVAILABLE';
        item.record.state = activeControl.isCancelled ? 'cancelled' : 'failed';
        item.record.errorCode = code;
        item.record.errorMessage = error instanceof Error ? error.message : String(error);
        item.record.updatedAt = now();
        emit();
        throw error;
      }
    };

    item.resumeFn = () => {
      if (!isItemOwnerCurrent(item, deps.captureOwner())) {
        pruneStaleOwners(true);
        return Promise.reject(new Error('FILE_TRANSFER_DENIED'));
      }
      const nextControl = createResumableTransferControl();
      const nextCloseEpoch = deps.getCloseEpoch?.(params.peerDeviceId);
      item.control = nextControl;
      item.record.state = 'active';
      item.record.errorCode = undefined;
      item.record.errorMessage = undefined;
      item.record.updatedAt = now();
      emit();
      const nextPromise = run(item.record.remoteTransferId, nextControl, nextCloseEpoch);
      item.promise = nextPromise;
      return nextPromise;
    };

    const promise = run(undefined, control, initialCloseEpoch);
    item.promise = promise;
    return promise;
  }

  function pause(id: string): boolean {
    pruneStaleOwners(true);
    const item = transfers.get(id);
    if (!item || item.record.state !== 'active') return false;
    item.control.pause();
    item.record.state = 'paused';
    item.record.updatedAt = now();
    emit();
    return true;
  }

  function resume(id: string): boolean {
    pruneStaleOwners(true);
    const item = transfers.get(id);
    if (!item || !isItemOwnerCurrent(item, deps.captureOwner())) return false;
    if (item.control.isPaused) {
      item.control.resume();
      item.record.state = 'active';
      item.record.updatedAt = now();
      emit();
      return true;
    }
    if (item.record.state === 'failed' && item.resumeFn) {
      void item.resumeFn().catch(() => {});
      return true;
    }
    return false;
  }

  function cancel(id: string): boolean {
    pruneStaleOwners(true);
    const item = transfers.get(id);
    if (!item) return false;
    if (
      item.commitLocked ||
      item.record.state === 'completed' ||
      item.record.state === 'cancelled'
    ) {
      return false;
    }
    const wasStopped = item.record.state === 'failed';
    item.resumeFn = undefined;
    item.control.cancel();
    item.record.state = 'cancelled';
    item.record.updatedAt = now();
    emit();
    if (wasStopped) {
      void item.cleanupFn?.().catch(() => {});
    }
    return true;
  }

  function clearFinished(peerDeviceId?: string): void {
    pruneStaleOwners(false);
    for (const [id, item] of [...transfers]) {
      if (peerDeviceId && item.record.peerDeviceId !== peerDeviceId) continue;
      if (
        item.record.state === 'completed' ||
        item.record.state === 'failed' ||
        item.record.state === 'cancelled'
      ) {
        if (item.record.state !== 'completed') {
          void item.cleanupFn?.().catch(() => {});
        }
        item.resumeFn = undefined;
        transfers.delete(id);
      }
    }
    emit();
  }

  function hasActivePartPath(partPath: string): boolean {
    pruneStaleOwners(false);
    for (const item of transfers.values()) {
      if (
        item.localPartPath === partPath &&
        item.record.state !== 'completed' &&
        item.record.state !== 'cancelled'
      ) {
        return true;
      }
    }
    return false;
  }

  async function resetForAccountChange(): Promise<void> {
    const stale = [...transfers.values()];
    transfers.clear();
    for (const item of stale) {
      item.resumeFn = undefined;
      item.control.cancel();
      if (item.localPartPath) {
        const stalePart = item.localPartPath;
        item.localPartPath = undefined;
        await fs.rm(stalePart, { force: true }).catch(() => {});
      }
    }
    emit();
  }

  function subscribe(listener: (records: ManagedTransferRecord[]) => void): () => void {
    listeners.add(listener);
    listener(snapshot());
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    sendFile,
    receiveFile,
    pause,
    resume,
    cancel,
    list: snapshot,
    get: (id: string) => {
      pruneStaleOwners(false);
      const item = transfers.get(id);
      return item ? { ...item.record } : null;
    },
    clearFinished,
    hasActivePartPath,
    resetForAccountChange,
    subscribe,
  };
}
