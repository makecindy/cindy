import { randomUUID } from 'node:crypto';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLooseBase64Chars } from '@cindy/maker-shared';
import { replaceFile } from '../utils/replaceFile.js';
import {
  captureWin32RetryAnchors,
  isRetryableFsError,
  isWin32TransientFsError,
  renameWithTransientRetry,
  TransientRetryAbortedError,
  TransientRetrySourceChangedError,
  withWin32TransientRetry,
} from '../utils/renameWithTransientRetry.js';

import { isSafeGhostRelativePath, type GhostLibraryErrorReason } from '../../shared/ghost.js';
import {
  initCustomLibraryTree,
  openExistingCustomLibrary,
  type CustomTreeInitResult,
} from './libraryDirFd.js';
import {
  isVolumeRootDirectory,
  samePersistedDirectoryAuthorization,
} from '../restartStableIdentityCore.js';

export type LibraryErrorCode =
  | 'LIBRARY_UNAVAILABLE'
  | 'LIBRARY_READONLY'
  | 'DISK_FULL'
  | 'PATH_INVALID'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'TOO_LARGE'
  | 'STREAM_INVALID'
  | 'INTERNAL';

export type LibraryFailure = {
  ok: false;
  errorCode: LibraryErrorCode;
  message: string;
  retryable?: boolean;
  reason?: GhostLibraryErrorReason;
  rootUnavailable?: true;
};
export type LibrarySuccess<T> = { ok: true } & T;
export type LibraryResult<T> = LibrarySuccess<T> | LibraryFailure;
export type LibraryAssertCurrent = () => void | boolean | Promise<void | boolean>;

interface LibraryTargetBoundary {
  relPath: string;
  target: string;
  usageTarget: string;
}

export interface LibraryOverviewSnapshot {
  meta: Readonly<LibraryMeta> | null;
  usage: { usedBytes: number; fileCount: number; dirty: boolean } | null;
  state: LibraryState;
  reason: string | null;
}

export interface LibraryLimits {
  writeMaxBytes: number;
  readMaxBytes: number;
  pathMaxChars: number;
  pathMaxSegments: number;
  listPageSize: number;
  streamMaxTotalBytes: number;
  streamIdleTimeoutMs: number;
  diskReserveBytes: number;
  softLimitBytes: number;
  tmpMaxAgeMs: number;
  usageScanFuse: number;
}

export const DEFAULT_LIBRARY_LIMITS: LibraryLimits = {
  writeMaxBytes: 16 * 1024 * 1024,
  readMaxBytes: 16 * 1024 * 1024,
  pathMaxChars: 512,
  pathMaxSegments: 32,
  listPageSize: 500,
  streamMaxTotalBytes: 8 * 1024 * 1024 * 1024,
  streamIdleTimeoutMs: 5 * 60 * 1000,
  diskReserveBytes: 1024 * 1024 * 1024,
  softLimitBytes: 8 * 1024 * 1024 * 1024,
  tmpMaxAgeMs: 24 * 60 * 60 * 1000,
  usageScanFuse: 50_000,
};

export type LibraryState = 'ready' | 'readonly' | 'unavailable';

export interface LibraryMeta {
  version: 1;
  ghostId: string;
  createdAt: number;
  orphaned?: { at: number; name: string };
}

export type LibraryOrphanStateRecord =
  | { version: 1; ghostId: string; metaCreatedAt: number; state: 'orphaned'; at: number; name: string }
  | { version: 1; ghostId: string; metaCreatedAt: number; state: 'cleared'; at: number };

interface UsageLedger {
  files: number;
  bytes: number;
  updatedAt: number;
  mutations: number;
}

type UsageCheckpoint = UsageLedger & { checkpoint?: 'clean' | 'dirty' };

export interface LibraryFileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  isFile(): boolean;
}

export interface LibraryReadHandle {
  stat: () => Promise<LibraryFileIdentity>;
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
}

export interface LibraryVaultDeps {
  onStreamClosed?(streamId: string): void;
  rootDir(): string;
  ghostId?: string;
  limits?: Partial<LibraryLimits>;
  getDiskFreeBytes?(root: string): Promise<number | null>;
  locationKind?: 'default' | 'custom';
  customParentGrant?: {
    realPathAtGrant: string;
    identity: { dev: number; ino: number; exact?: [string, string]; birthtimeNs?: string } | null;
  };
  allowCustomInit?: boolean;  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  now?(): number;
  assertCurrent?: LibraryAssertCurrent;
  lstatForRead?(absPath: string): Promise<LibraryFileIdentity | null>;
  openForRead?(absPath: string, flags: number): Promise<LibraryReadHandle>;
  initCustomTree?(req: {
    parentFd: number;
    ghostId: string;
    metaJson: string;
  }): Promise<CustomTreeInitResult>;
  openExistingCustom?(req: {
    parentFd: number;
    ghostId: string;
  }): Promise<import('./libraryDirFd.js').CustomExistingResult>;
}

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const META_DIR = '.cindy-library';
const META_FILE = 'meta.json';
const USAGE_FILE = 'usage.json';
const BACKUPS_DIR = 'backups';
const USAGE_BATCH_SIZE = 32;

export async function readLibraryUsageSnapshot(root: string): Promise<UsageCheckpoint | null> {
  const filename = path.join(root, META_DIR, USAGE_FILE);
  let entry: fs.BigIntStats;
  try {
    entry = await fs.promises.lstat(filename, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (!entry.isFile() || entry.size > 4096n) return null;
  const handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const held = await handle.stat({ bigint: true });
    if (!held.isFile() || held.dev !== entry.dev || held.ino !== entry.ino || held.size > 4096n) {
      throw new Error('Library usage entry changed');
    }
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (BigInt(bytesRead) !== held.size) throw new Error('Library usage entry changed');
    try {
      const raw = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as UsageCheckpoint;
      if (!raw || !Number.isSafeInteger(raw.files) || raw.files < 0 || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0) return null;
      const ledger = {
        files: raw.files, bytes: raw.bytes,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
        mutations: Number.isSafeInteger(raw.mutations) && raw.mutations >= 0 ? raw.mutations : 0,
      };
      if (!Object.hasOwn(raw, 'checkpoint')) return ledger;
      return { ...ledger, checkpoint: raw.checkpoint === 'clean' ? 'clean' : 'dirty' };
    } catch {
      return null;
    }
  } finally {
    await handle.close();
  }
}

export function libraryOrphanStateFile(metaDir: string, ghostId: string, metaCreatedAt: number): string {
  const generation = crypto.createHash('sha256').update(`${ghostId}\0${metaCreatedAt}`).digest('hex').slice(0, 24);
  return path.join(metaDir, `orphan-${generation}.json`);
}

function parseLibraryOrphanState(raw: unknown): LibraryOrphanStateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || typeof record.ghostId !== 'string'
    || typeof record.metaCreatedAt !== 'number' || typeof record.at !== 'number') {
    return null;
  }
  if (record.state === 'orphaned') {
    if (typeof record.name !== 'string') return null;
    return {
      version: 1,
      ghostId: record.ghostId,
      metaCreatedAt: record.metaCreatedAt,
      state: 'orphaned',
      at: record.at,
      name: record.name,
    };
  }
  if (record.state === 'cleared') {
    return {
      version: 1,
      ghostId: record.ghostId,
      metaCreatedAt: record.metaCreatedAt,
      state: 'cleared',
      at: record.at,
    };
  }
  return null;
}

function legacyLibraryOrphaned(value: unknown): LibraryMeta['orphaned'] {
  if (value === undefined) return undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    return {
      at: typeof record.at === 'number' ? record.at : 0,
      name: typeof record.name === 'string' ? record.name : '',
    };
  }
  return { at: 0, name: '' };
}

const ORPHAN_MARKER_MAX_BYTES = 64 * 1024;
const LIBRARY_META_MAX_BYTES = 64 * 1024;

export interface BoundedSettingsReadOptions {
  noFollowFlag?: number | null;
}

type BoundedSettingsReadOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'missing' }
  | { kind: 'rejected'; reason: string; error: unknown };

function sameSettingsInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  if (a.dev === 0n || a.ino === 0n || b.dev === 0n || b.ino === 0n) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

function settingsEntryRejected(detail: string): Error {
  return Object.assign(new Error(`Library settings entry rejected: ${detail}`), {
    code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE',
  });
}

async function readBoundedSettingsFileOutcome(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions,
): Promise<BoundedSettingsReadOutcome> {
  const noFollow = options.noFollowFlag !== undefined
    ? options.noFollowFlag
    : (fs.constants.O_NOFOLLOW ?? null);
  const flags = fs.constants.O_RDONLY | (noFollow ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  if (noFollow === null) {
    let entry: fs.BigIntStats;
    try {
      entry = await fs.promises.lstat(file, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'rejected', reason: 'lstat-failed', error: err };
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      return { kind: 'rejected', reason: 'entry-not-regular', error: settingsEntryRejected('entry is not a regular file') };
    }
  }

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') return { kind: 'rejected', reason: 'open-failed', error: err };
    if (noFollow !== null) return { kind: 'missing' };
    try {
      await fs.promises.lstat(file, { bigint: true });
    } catch (lstatErr) {
      if ((lstatErr as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'rejected', reason: 'lstat-failed', error: lstatErr };
    }
    return {
      kind: 'rejected',
      reason: 'entry-present-without-target',
      error: settingsEntryRejected('entry exists but could not be opened'),
    };
  }

  try {
    const held = await handle.stat({ bigint: true });
    if (!held.isFile()) return { kind: 'rejected', reason: 'not-regular', error: settingsEntryRejected('not a regular file') };
    if (held.size > BigInt(limit)) return { kind: 'rejected', reason: 'too-large', error: settingsEntryRejected('too large') };
    if (noFollow === null) {
      let entry: fs.BigIntStats;
      try {
        entry = await fs.promises.lstat(file, { bigint: true });
      } catch (err) {
        return { kind: 'rejected', reason: 'lstat-failed', error: err };
      }
      if (entry.isSymbolicLink() || !entry.isFile()) {
        return { kind: 'rejected', reason: 'entry-not-regular', error: settingsEntryRejected('entry is not a regular file') };
      }
      if (!sameSettingsInode(entry, held)) {
        return { kind: 'rejected', reason: 'entry-changed', error: settingsEntryRejected('entry changed while opening') };
      }
    }
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) return { kind: 'rejected', reason: 'too-large', error: settingsEntryRejected('too large') };
    }
    return { kind: 'ok', text: buffer.toString('utf8', 0, total) };
  } catch (err) {
    return { kind: 'rejected', reason: 'read-failed', error: err };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function readBoundedSettingsFile(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions = {},
): Promise<string | null> {
  const outcome = await readBoundedSettingsFileOutcome(file, limit, options);
  return outcome.kind === 'ok' ? outcome.text : null;
}

function parseLibraryMeta(raw: string): LibraryMeta | null {
  try {
    const value = JSON.parse(raw) as LibraryMeta;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1
      || typeof value.ghostId !== 'string' || typeof value.createdAt !== 'number') {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

async function readLibraryOrphanState(
  metaDir: string,
  ghostId: string,
  metaCreatedAt: number,
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryOrphanStateRecord | null> {
  const raw = await readBoundedSettingsFile(
    libraryOrphanStateFile(metaDir, ghostId, metaCreatedAt),
    ORPHAN_MARKER_MAX_BYTES,
    options,
  );
  if (raw === null) return null;
  try {
    const record = parseLibraryOrphanState(JSON.parse(raw));
    return record && record.ghostId === ghostId && record.metaCreatedAt === metaCreatedAt ? record : null;
  } catch {
    return null;
  }
}

export async function readEffectiveLibraryOrphaned(
  metaDir: string,
  meta: { ghostId: string; createdAt: number; orphaned?: unknown },
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryMeta['orphaned']> {
  const record = await readLibraryOrphanState(metaDir, meta.ghostId, meta.createdAt, options);
  if (record) return record.state === 'orphaned' ? { at: record.at, name: record.name } : undefined;
  return legacyLibraryOrphaned(meta.orphaned);
}


function orphanStateUnavailable(detail: string): Error {
  return Object.assign(new Error(`Library orphan state unavailable: ${detail}`), {
    code: 'LIBRARY_ORPHAN_STATE_UNAVAILABLE',
  });
}

export async function readBoundedSettingsFileStrict(
  file: string,
  limit: number,
  options: BoundedSettingsReadOptions = {},
): Promise<{ kind: 'ok'; text: string } | { kind: 'missing' }> {
  const outcome = await readBoundedSettingsFileOutcome(file, limit, options);
  if (outcome.kind === 'ok' || outcome.kind === 'missing') return outcome;
  throw outcome.error;
}

export async function readEffectiveLibraryOrphanedStrict(
  metaDir: string,
  meta: { ghostId: string; createdAt: number; orphaned?: unknown },
  options: BoundedSettingsReadOptions = {},
): Promise<LibraryMeta['orphaned']> {
  const read = await readBoundedSettingsFileStrict(
    libraryOrphanStateFile(metaDir, meta.ghostId, meta.createdAt),
    ORPHAN_MARKER_MAX_BYTES,
    options,
  );
  if (read.kind === 'missing') return legacyLibraryOrphaned(meta.orphaned);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw orphanStateUnavailable('malformed json');
  }
  const record = parseLibraryOrphanState(parsed);
  if (!record) throw orphanStateUnavailable('malformed record');
  if (record.ghostId !== meta.ghostId || record.metaCreatedAt !== meta.createdAt) {
    throw orphanStateUnavailable('generation mismatch');
  }
  return record.state === 'orphaned' ? { at: record.at, name: record.name } : undefined;
}

const OVERVIEW_COLD_RETRY_DELAYS_MS = [50, 100, 200] as const;

export async function readLibraryOverviewCold(
  root: string,
  expectedGhostId: string,
): Promise<{
  state: LibraryState;
  reason: string | null;
  orphaned: boolean;
  usedBytes: number;
  fileCount: number;
}> {
  let usedBytes = 0;
  let fileCount = 0;
  let orphaned = false;
  let state: LibraryState = 'ready';
  let reason: string | null = null;
  try {
    const metaPath = path.join(root, META_DIR, META_FILE);
    const rawMeta = await withWin32TransientRetry(
      () => fs.promises.readFile(metaPath, 'utf8'),
      {
        assertCurrent: () => true,
        anchorPaths: [metaPath, ...toRetryAnchorChain(root, metaPath)],
        delaysMs: OVERVIEW_COLD_RETRY_DELAYS_MS,
      },
    );
    const meta = JSON.parse(rawMeta) as {
      orphaned?: unknown;
      ghostId?: unknown;
      createdAt?: unknown;
    };
    if (meta?.ghostId !== expectedGhostId || typeof meta.createdAt !== 'number') {
      throw new Error('Library owner mismatch');
    }
    const effective = await readEffectiveLibraryOrphaned(
      path.join(root, META_DIR),
      { ghostId: meta.ghostId, createdAt: meta.createdAt, orphaned: meta.orphaned },
    );
    orphaned = effective !== undefined;
    try {
      const usage = await readLibraryUsageSnapshot(root);
      usedBytes = usage?.bytes ?? 0;
      fileCount = usage?.files ?? 0;
      if (usage?.checkpoint === 'dirty') reason = 'usage-checkpoint-dirty';
    } catch {
    }
  } catch (error) {
    if (process.platform === 'win32' && (isWin32TransientFsError(error) || error instanceof TransientRetryAbortedError)) {
      state = 'readonly';
      reason = 'temporarily-unavailable';
    } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || fs.existsSync(root)) {
      state = 'unavailable';
      reason = 'corrupt';
    }
  }
  return { state, reason, orphaned, usedBytes, fileCount };
}
const TMP_DIR = 'tmp';

export const LIBRARY_VAULT_LAYOUT = {
  metadata: META_DIR, meta: META_FILE, usage: USAGE_FILE, tmp: TMP_DIR, backups: BACKUPS_DIR,
} as const;

export function isLibraryPublishTempName(name: string): boolean {
  return /^\.cindy-library-publish-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/.test(name);
}

export function validateLibraryRelPath(p: unknown, limits: LibraryLimits = DEFAULT_LIBRARY_LIMITS): string | null {
  if (typeof p !== 'string' || p.length === 0) return 'path 必填(相对路径,如 "canvases/c1/assets/x.png")';
  if (p.length > limits.pathMaxChars) return `path 超长(上限 ${limits.pathMaxChars} 字符)`;
  if (!isSafeGhostRelativePath(p)) {
    return 'path 必须是安全相对路径:正斜杠分段、无 "."/".."、每段以字母/数字/下划线开头(点开头目录是宿主命名空间,刻意不可写)';
  }
  const segments = p.split('/');
  if (segments.length > limits.pathMaxSegments) {
    return `path 层级过深(上限 ${limits.pathMaxSegments} 段)`;
  }
  for (const seg of segments) {
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return `path 含 Windows 保留设备名段:${seg}`;
    }
    if (seg.endsWith('.')) {
      return `path 段不允许以点结尾(Windows 会静默剥掉尾点):${seg}`;
    }
  }
  return null;
}

function foldCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInsideDir(base: string, target: string): boolean {
  const b = foldCase(path.resolve(base));
  const t = foldCase(path.resolve(target));
  return t === b || t.startsWith(b + path.sep);
}

async function captureWin32DirChainSnapshot(dirs: readonly string[]): Promise<() => Promise<boolean>> {
  if (process.platform !== 'win32' || dirs.length === 0) return async () => true;
  const readIdentity = async (dir: string): Promise<string | null | undefined> => {
    try {
      const st = await fs.promises.lstat(dir, { bigint: true });
      const own = `${st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : 'o'}:${st.dev}:${st.ino}`;
      if (!st.isSymbolicLink()) return own;
      const target = await fs.promises.stat(dir, { bigint: true });
      return `${own}>${target.isDirectory() ? 'd' : 'o'}:${target.dev}:${target.ino}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
    }
  };
  const snapshot = new Map<string, string | null>();
  for (const dir of dirs) {
    const identity = await readIdentity(dir);
    if (identity === undefined) return async () => false;
    snapshot.set(dir, identity);
  }
  return async () => {
    for (const [dir, expected] of snapshot) {
      if ((await readIdentity(dir)) !== expected) return false;
    }
    return true;
  };
}

function toRetryAnchorChain(root: string, ...absPaths: string[]): string[] {
  const rootKey = foldCase(path.resolve(root));
  const chain = new Set<string>();
  for (const absPath of absPaths) {
    let dir = path.dirname(path.resolve(absPath));
    while (isInsideDir(root, dir)) {
      chain.add(dir);
      if (foldCase(dir) === rootKey) break;
      dir = path.dirname(dir);
    }
  }
  chain.add(path.resolve(root));
  return [...chain];
}

async function resolvePathThroughAncestor(realBase: string, target: string): Promise<string | null> {
  let probe = target;
  for (;;) {
    const parent = path.dirname(probe);
    try {
      const real = await fs.promises.realpath(parent);
      return isInsideDir(realBase, real) ? path.join(real, path.relative(parent, target)) : null;
    } catch (err) {
      if (parent === probe) return null;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      try {
        if ((await fs.promises.lstat(parent)).isSymbolicLink()) return null;
      } catch (statError) {
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') return null;
      }
      probe = parent;
    }
  }
}

function decodeContent(
  content: unknown,
  encoding: unknown,
  maxBytes: number,
): { bytes: Buffer } | { errorCode: LibraryErrorCode; message: string } {
  if (typeof content !== 'string') return { errorCode: 'PATH_INVALID', message: '需要 content(字符串)' };
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') {
    return { errorCode: 'PATH_INVALID', message: 'encoding 只支持 "utf8" / "base64"' };
  }
  const overLimit = `内容超限(上限 ${maxBytes} 字节);大文件请走 writeBegin/Chunk/Commit 分块流`;
  let bytes: Buffer;
  if (encoding === 'base64') {
    if (content.length > (maxBytes * 4) / 3 + 8) return { errorCode: 'TOO_LARGE', message: overLimit };
    if (!isLooseBase64Chars(content, { allowEmpty: true, allowLineBreaks: true })) {
      return { errorCode: 'PATH_INVALID', message: 'content 不是合法 base64' };
    }
    bytes = Buffer.from(content, 'base64');
  } else {
    if (content.length > maxBytes) return { errorCode: 'TOO_LARGE', message: overLimit };
    bytes = Buffer.from(content, 'utf8');
  }
  if (bytes.byteLength > maxBytes) return { errorCode: 'TOO_LARGE', message: overLimit };
  return { bytes };
}

function fsFailure(err: unknown, fallback: LibraryErrorCode, message: string): LibraryFailure {
  if (err instanceof TransientRetrySourceChangedError) {
    return { ok: false, errorCode: 'INTERNAL', message: '源文件在等待期间已变更，操作已中止' };
  }
  if (err instanceof TransientRetryAbortedError) {
    return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: 'Library 实例已作废或目录已变更，操作已中止' };
  }
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  if (code === 'ENOENT') return { ok: false, errorCode: 'NOT_FOUND', message: '文件或目录不存在' };
  if (code === 'EEXIST' || code === 'ENOTEMPTY') {
    return { ok: false, errorCode: 'ALREADY_EXISTS', message: '目标已存在' };
  }
  return isRetryableFsError(err)
    ? { ok: false, errorCode: fallback, message, retryable: true }
    : { ok: false, errorCode: fallback, message };
}

const fail = (
  errorCode: LibraryErrorCode,
  message: string,
  extra?: { retryable?: boolean; reason?: GhostLibraryErrorReason },
): LibraryFailure => ({
  ok: false,
  errorCode,
  message,
  ...(extra?.retryable !== undefined ? { retryable: extra.retryable } : {}),
  ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
});

function isSameLibraryFileObject(expected: LibraryFileIdentity, actual: LibraryFileIdentity): boolean {
  return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

function toLibraryFileIdentity(st: { dev: bigint; ino: bigint; size: bigint; isFile(): boolean }): LibraryFileIdentity {
  return { dev: st.dev, ino: st.ino, size: st.size, isFile: () => st.isFile() };
}

type DatabaseFileIdentity = { exists: false } | { exists: true; isFile: boolean; dev: bigint; ino: bigint };

async function readDatabaseFileIdentity(databasePath: string): Promise<DatabaseFileIdentity> {
  try {
    const st = await fs.promises.lstat(databasePath, { bigint: true });
    return { exists: true, isFile: st.isFile(), dev: st.dev, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
    throw err;
  }
}

function isSameDatabaseFile(before: DatabaseFileIdentity, after: DatabaseFileIdentity): boolean {
  if (!before.exists || !after.exists) return before.exists === after.exists;
  if (before.isFile !== after.isFile) return false;
  return before.ino === 0n || (before.dev === after.dev && before.ino === after.ino);
}

type StagedIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint };

function toStagedIdentity(st: fs.BigIntStats): StagedIdentity {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs };
}

function matchesStagedIdentity(st: fs.BigIntStats | null, expected: StagedIdentity | undefined): boolean {
  return expected !== undefined && st !== null && st.isFile()
    && st.size === expected.size && st.mtimeNs === expected.mtimeNs
    && (expected.ino === 0n || (st.dev === expected.dev && st.ino === expected.ino));
}

interface ActiveStream {
  streamId: string;
  relPath: string;
  tmpAbs: string;
  totalBytes: number;
  sha256Declared: string | null;
  hash: crypto.Hash;
  digestHex?: string;
  stagedIdentity?: StagedIdentity;
  isChainCurrent: () => Promise<boolean>;
  written: number;
  nextSeq: number;
  ifNotExists: boolean;
  lastAt: number;
}

export class LibraryVault {
  private readonly limits: LibraryLimits;
  private readonly now: () => number;

  private opened = false;
  private invalidating = false;
  private invalidated = false;
  private createdAncestorDirs: string[] = [];
  private state: LibraryState = 'ready';
  private unavailableReason: string | null = null;
  private readonlyReason: string | null = null;
  private usageTripped = false;
  private usageScanIncomplete = false;
  private usage: UsageLedger = { files: 0, bytes: 0, updatedAt: 0, mutations: 0 };
  private usageDirectory: { dev: bigint; ino: bigint } | null = null;
  private verifiedCustomParent: { dev: bigint; ino: bigint; birthtimeNs: bigint } | null = null;
  private usageNeedsRescan = false;
  private readonly sqliteUsage = new Map<string, { target: string; size: number | null }>();
  private sqliteUsageIgnoreCase: boolean | undefined;
  private usageDirtyOnDisk = false;
  private usageChanged = false;
  private usagePrepareFailed = false;
  private meta: LibraryMeta | null = null;
  private readonly streams = new Map<string, ActiveStream>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: LibraryVaultDeps) {
    this.limits = { ...DEFAULT_LIBRARY_LIMITS, ...(deps.limits ?? {}) };
    this.now = deps.now ?? (() => Date.now());
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private get root(): string {
    return this.deps.rootDir();
  }
  private get metaDir(): string {
    return path.join(this.root, META_DIR);
  }
  private get metaFile(): string {
    return path.join(this.metaDir, META_FILE);
  }
  private get usageFile(): string {
    return path.join(this.metaDir, USAGE_FILE);
  }
  private get tmpDir(): string {
    return path.join(this.metaDir, TMP_DIR);
  }

  private tmpFailure(err: unknown, message: string): LibraryFailure {
    return fsFailure(err, 'INTERNAL', message);
  }

  private async mkdirRecordingCreated(absDir: string): Promise<string[]> {
    const target = path.resolve(absDir);
    const created: string[] = [];
    let cursor = target;
    const missing: string[] = [];
    for (;;) {
      try {
        const st = await fs.promises.lstat(cursor);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw Object.assign(new Error('mkdir target is not a directory'), { code: 'ENOTDIR' });
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        missing.push(cursor);
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    for (const dir of missing.reverse()) {
      await fs.promises.mkdir(dir);
      created.push(dir);
    }
    return created;
  }

  private async fsyncAbsDir(absDir: string): Promise<LibraryResult<{ fsynced: boolean }>> {
    const st = await this.lstatTarget(absDir);
    if (!st) return fail('NOT_FOUND', '目录不存在');
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return fail('PATH_INVALID', 'fsyncDir 目标必须是普通目录');
    }
    if (process.platform === 'win32') {
      return { ok: true as const, fsynced: false };
    }
    try {
      const fh = await fs.promises.open(absDir, 'r');
      try {
        await fh.sync();
      } finally {
        await fh.close();
      }
      return { ok: true as const, fsynced: true };
    } catch (err) {
      return this.tmpFailure(err, '目录 fsync 失败');
    }
  }

  async fsyncCreatedAncestors(): Promise<LibraryResult<{ fsynced: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    if (this.createdAncestorDirs.length === 0) {
      return { ok: true as const, fsynced: true };
    }
    let anyUnsynced = false;
    const parents = new Set<string>();
    for (const created of this.createdAncestorDirs) {
      parents.add(path.dirname(created));
    }
    for (const parent of parents) {
      const synced = await this.fsyncAbsDir(parent);
      if (!synced.ok) return synced;
      if (synced.fsynced !== true) anyUnsynced = true;
    }
    if (process.platform !== 'win32' && !anyUnsynced) this.createdAncestorDirs = [];
    return { ok: true as const, fsynced: !anyUnsynced };
  }
  private customRootUnavailable(
    reason: 'disk-missing' | 'binding-moved' = 'disk-missing',
  ): LibrarySuccess<{ state: LibraryState; reason: string | null; usedBytes: number; fileCount: number }> {
    this.state = 'unavailable';
    this.unavailableReason = reason;
    this.opened = true;
    return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
  }

  private async inspectCustomParent(): Promise<ReturnType<LibraryVault['customRootUnavailable']> | null> {
    const parent = path.dirname(this.root);
    const grant = this.deps.customParentGrant;
    try {
      const st = await fs.promises.lstat(parent, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) return this.customRootUnavailable('disk-missing');
      let real: string;
      try {
        real = await fs.promises.realpath(parent);
      } catch {
        return this.customRootUnavailable('disk-missing');
      }
      if (grant && real !== grant.realPathAtGrant) return this.customRootUnavailable('binding-moved');
      const stAfter = await fs.promises.lstat(parent, { bigint: true });
      if (stAfter.isSymbolicLink() || !stAfter.isDirectory()) return this.customRootUnavailable('disk-missing');
      if (
        this.verifiedCustomParent
        && (stAfter.dev !== this.verifiedCustomParent.dev
          || stAfter.ino !== this.verifiedCustomParent.ino
          || stAfter.birthtimeNs !== this.verifiedCustomParent.birthtimeNs)
      ) {
        return this.customRootUnavailable('binding-moved');
      }
      if (grant?.identity && grant.identity.ino !== 0) {
        const parentOfReal = path.dirname(real);
        let grandParentStat: fs.BigIntStats | null = null;
        if (parentOfReal !== real) {
          try {
            const candidate = await fs.promises.lstat(parentOfReal, { bigint: true });
            if (!candidate.isSymbolicLink() && candidate.isDirectory()) grandParentStat = candidate;
          } catch {
            grandParentStat = null;
          }
        }
        const matched = samePersistedDirectoryAuthorization(
          {
            dev: stAfter.dev,
            ino: stAfter.ino,
            birthtimeNs: stAfter.birthtimeNs,
            isVolumeRoot: isVolumeRootDirectory(real, stAfter, grandParentStat),
          },
          {
            dev: grant.identity.exact ? grant.identity.exact[0] : grant.identity.dev,
            ino: grant.identity.exact ? grant.identity.exact[1] : grant.identity.ino,
            ...(grant.identity.birthtimeNs !== undefined ? { birthtimeNs: grant.identity.birthtimeNs } : {}),
          },
        );
        if (!matched) {
          return this.customRootUnavailable('binding-moved');
        }
      }
      this.verifiedCustomParent = { dev: stAfter.dev, ino: stAfter.ino, birthtimeNs: stAfter.birthtimeNs };
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
      throw err;
    }
  }

  private async assertHeldCustomParent(held: {
    dev: bigint;
    ino: bigint;
    birthtimeNs?: bigint;
  }): Promise<ReturnType<LibraryVault['customRootUnavailable']> | null> {
    const parent = path.dirname(this.root);
    try {
      const st = await fs.promises.lstat(parent, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) return this.customRootUnavailable('disk-missing');
      if (
        held.ino !== 0n
        && (st.dev !== held.dev
          || st.ino !== held.ino
          || (held.birthtimeNs !== undefined && st.birthtimeNs !== held.birthtimeNs))
      ) {
        return this.customRootUnavailable('binding-moved');
      }
      return this.inspectCustomParent();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
      throw err;
    }
  }

  async open(): Promise<LibraryResult<{ state: LibraryState; reason: string | null; usedBytes: number; fileCount: number }>> {
    return this.runSerialized(async () => {
      if (this.invalidated) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废(owner 切换/宿主收口);请重新 open');
      }
      let customUsage: UsageLedger | null = null;
      let customUsageDirectory: { dev: bigint; ino: bigint } | null = null;
      try {
        if ((this.deps.locationKind ?? 'default') === 'custom') {
          const before = await this.inspectCustomParent();
          if (before) return before;
          let parentHandle: fs.promises.FileHandle | null = null;
          try {
            const parent = path.dirname(this.root);
            const dirSeg = path.basename(this.root);
            const metaGhost = this.deps.ghostId || dirSeg;
            const metaJson = JSON.stringify({
              version: 1,
              ghostId: metaGhost,
              createdAt: this.now(),
            });
            let openFlags = fs.constants.O_RDONLY;
            if (fs.constants.O_DIRECTORY) openFlags |= fs.constants.O_DIRECTORY;
            if (fs.constants.O_NOFOLLOW) openFlags |= fs.constants.O_NOFOLLOW;
            try {
              parentHandle = await fs.promises.open(parent, openFlags);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.customRootUnavailable('disk-missing');
              throw err;
            }
            const held = await parentHandle.stat({ bigint: true });
            if (!held.isDirectory()) return this.customRootUnavailable('disk-missing');
            const heldId = { dev: held.dev, ino: held.ino, birthtimeNs: held.birthtimeNs };
            const heldBefore = await this.assertHeldCustomParent(heldId);
            if (heldBefore) return heldBefore;
            customUsageDirectory = await this.inspectUsageDirectory();
            const existing = await (this.deps.openExistingCustom ?? openExistingCustomLibrary)({
              parentFd: parentHandle.fd,
              ghostId: dirSeg,
            });
            if (existing.ok) {
              if (this.deps.ghostId && existing.meta.ghostId !== this.deps.ghostId) {
                return this.customRootUnavailable('binding-moved');
              }
              this.meta = existing.meta;
              if (existing.usage) customUsage = existing.usage;
            } else if (existing.code === 'MISSING') {
              if (this.meta || this.deps.allowCustomInit === false) {
                return this.customRootUnavailable('disk-missing');
              }              const tree = await (this.deps.initCustomTree ?? initCustomLibraryTree)({
                parentFd: parentHandle.fd,
                ghostId: dirSeg,
                metaJson,
              });
              if (!tree.ok) {
                this.state = 'unavailable';
                this.unavailableReason = 'permission';
                this.opened = true;
                return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
              }
              if (tree.createdMeta) {
                const parsed = JSON.parse(metaJson) as LibraryMeta;
                if (
                  typeof parsed === 'object' && parsed !== null && parsed.version === 1 &&
                  typeof parsed.ghostId === 'string' && typeof parsed.createdAt === 'number'
                ) {
                  this.meta = parsed;
                }
              }
            } else {
              this.state = 'unavailable';
              this.unavailableReason = existing.code === 'CORRUPT' ? 'corrupt' : 'permission';
              this.opened = true;
              return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
            }
            const afterTree = await this.assertHeldCustomParent(heldId);
            if (afterTree) return afterTree;
            if (existing.ok && (!customUsageDirectory || !(await this.isUsageDirectoryCurrent(customUsageDirectory)))) {
              return this.customRootUnavailable('binding-moved');
            }
          } finally {
            if (parentHandle) {
              try {
                await parentHandle.close();
              } catch {
              }
            }
          }
        } else {
          this.createdAncestorDirs = await this.mkdirRecordingCreated(this.root);
          await fs.promises.mkdir(this.tmpDir, { recursive: true });
          await fs.promises.mkdir(path.join(this.metaDir, BACKUPS_DIR), { recursive: true });
        }
      } catch (err) {
        if ((this.deps.locationKind ?? 'default') === 'custom' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          return this.customRootUnavailable();
        }
        this.state = 'unavailable';
        this.unavailableReason = 'permission';
        this.deps.log?.warn('library open: cannot create root', { error: err instanceof Error ? err.message : String(err) });
        return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
      }
      const customOpen = (this.deps.locationKind ?? 'default') === 'custom';

      if (!this.meta) {
      try {
        const raw = await fs.promises.readFile(this.metaFile, 'utf8');
        const parsed = JSON.parse(raw) as LibraryMeta;
        if (
          typeof parsed !== 'object' || parsed === null || parsed.version !== 1 ||
          typeof parsed.ghostId !== 'string' || typeof parsed.createdAt !== 'number'
          || (this.deps.ghostId !== undefined && parsed.ghostId !== this.deps.ghostId)
        ) {
          throw new Error('malformed meta');
        }
        this.meta = parsed;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          if (customOpen) {
            this.opened = true;
            this.state = 'unavailable';
            this.unavailableReason = 'permission';
            return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
          }
          this.meta = { version: 1, ghostId: this.deps.ghostId ?? '', createdAt: this.now() };
          const w = await this.writeMetaUnlocked();
          if (w) return w;
        } else {
          this.opened = true;
          this.state = 'unavailable';
          this.unavailableReason = 'corrupt';
          this.deps.log?.warn('library open: meta unreadable; refusing to rebuild', {});
          return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
        }
      }
      }

      if (!customOpen) await this.sweepStaleTmp();

      if (this.meta) {
        const orphaned = await readEffectiveLibraryOrphaned(this.metaDir, this.meta);
        this.meta = {
          version: this.meta.version,
          ghostId: this.meta.ghostId,
          createdAt: this.meta.createdAt,
          ...(orphaned ? { orphaned } : {}),
        };
      }

      try {
        const currentUsageDirectory = customUsageDirectory ?? await this.inspectUsageDirectory();
        if (!currentUsageDirectory || !(await this.isUsageDirectoryCurrent(currentUsageDirectory))) {
          if (customOpen) return this.customRootUnavailable();
          throw new Error('Library metadata directory unavailable');
        }
        if (!this.opened || this.state === 'unavailable' || !(await this.isUsageDirectoryCurrent())) {
          this.usageDirectory = currentUsageDirectory;
          const ledger = await readLibraryUsageSnapshot(this.root).catch(() => null);
          if (!(await this.isUsageDirectoryCurrent())) return this.customRootUnavailable('binding-moved');
          if (customUsage && ledger && (customUsage.files !== ledger.files || customUsage.bytes !== ledger.bytes
            || customUsage.updatedAt !== ledger.updatedAt || customUsage.mutations !== ledger.mutations)) {
            return this.customRootUnavailable('binding-moved');
          }
          this.usage = ledger ?? { files: 0, bytes: 0, updatedAt: 0, mutations: 0 };
          this.usageDirtyOnDisk = ledger?.checkpoint === 'dirty'
            || (!ledger && !(await this.lstatTarget(this.usageFile)));
          this.usageChanged = !ledger || ledger.checkpoint === 'dirty';
          this.usagePrepareFailed = false;
          this.usageTripped = false;
          this.usageScanIncomplete = false;
          if (!ledger || ledger.checkpoint === 'dirty') await this.rescanUsageUnlocked();
        } else if (this.usageTripped || this.usageScanIncomplete) {
          await this.rescanUsageUnlocked();
        }
      } catch {
        this.state = 'unavailable';
        this.unavailableReason = 'io';
        return { ok: true as const, state: this.state, reason: this.unavailableReason, usedBytes: 0, fileCount: 0 };
      }
      this.opened = true;
      if (this.state === 'unavailable') {
        this.state = 'ready';
        this.unavailableReason = null;
      }
      return { ok: true as const, state: this.effectiveState(), reason: this.effectiveReason(), usedBytes: this.usage.bytes, fileCount: this.usage.files };
    });
  }

  private effectiveState(): LibraryState {
    if (this.state === 'unavailable') return 'unavailable';
    if (this.readonlyReason !== null || this.usageTripped || this.usageScanIncomplete || this.usagePrepareFailed) return 'readonly';
    return 'ready';
  }

  private effectiveReason(): string | null {
    if (this.unavailableReason !== null || this.readonlyReason !== null) return this.unavailableReason ?? this.readonlyReason;
    if (this.usageTripped) return 'usage-scan-limit';
    if (this.usageScanIncomplete) return 'usage-scan-incomplete';
    return this.usagePrepareFailed ? 'usage-checkpoint-io' : null;
  }

  async status(): Promise<LibraryResult<{
    state: LibraryState;
    reason: string | null;
    usedBytes: number;
    fileCount: number;
    diskFreeBytes: number | null;
    softLimitBytes: number;
    softLimitExceeded: boolean;
    location: 'default' | 'custom';
  }>> {
    if (!this.opened) {
      const o = await this.open();
      if (!o.ok) return o;
    }
    if (this.effectiveState() !== 'unavailable') {
      const failure = await this.probeRoot();
      if (failure) return failure;
    }
    let diskFree: number | null = null;
    if (this.deps.getDiskFreeBytes) {
      try {
        diskFree = await this.deps.getDiskFreeBytes(this.root);
      } catch {
        diskFree = null;
      }
    }
    return {
      ok: true as const,
      state: this.effectiveState(),
      reason: this.effectiveReason(),
      usedBytes: this.usage.bytes,
      fileCount: this.usage.files,
      diskFreeBytes: diskFree,
      softLimitBytes: this.limits.softLimitBytes,
      softLimitExceeded: this.usage.bytes > this.limits.softLimitBytes,
      location: this.deps.locationKind ?? 'default',
    };
  }

  private requireWritable(checkUsage = true): LibraryFailure | null {
    if (this.state === 'unavailable') {
      return fail('LIBRARY_UNAVAILABLE', `Library 不可用(${this.unavailableReason ?? 'io'});不会当作空库处理`);
    }
    if (this.readonlyReason !== null) {
      return fail('LIBRARY_READONLY', `Library 只读(${this.readonlyReason})`);
    }
    if (checkUsage && this.usageTripped) {
      return fail('LIBRARY_UNAVAILABLE', 'Library 结构过大,无法核算占用;请清理后重试');
    }
    if (checkUsage && this.usageScanIncomplete) {
      return fail('LIBRARY_UNAVAILABLE', 'Library 部分条目无法读取,暂时无法核算占用');
    }
    return null;
  }

  private async checkDiskReserve(extraBytes: number): Promise<LibraryFailure | null> {
    if (!this.deps.getDiskFreeBytes) return null;
    let free: number | null = null;
    try {
      free = await this.deps.getDiskFreeBytes(this.root);
    } catch {
      return null;
    }
    if (free !== null && free - extraBytes < this.limits.diskReserveBytes) {
      return fail('DISK_FULL', `磁盘剩余空间低于保留水位(${this.limits.diskReserveBytes} 字节);请清理磁盘或迁移 Library`);
    }
    return null;
  }

  private async resolveLibraryRoot(): Promise<string | LibraryFailure> {
    try {
      if (!(await fs.promises.lstat(this.root, { bigint: true })).isDirectory()) {
        return this.rootUnavailable('Library 根目录不是普通目录');
      }
      return await fs.promises.realpath(this.root);
    } catch {
      return this.rootUnavailable();
    }
  }

  async probeRoot(requireOpenedIdentity = false): Promise<LibraryFailure | null> {
    const root = await this.resolveLibraryRoot();
    if (typeof root !== 'string') return root;
    try {
      await fs.promises.access(root, fs.constants.R_OK | fs.constants.X_OK);
      if (requireOpenedIdentity && !(await this.isUsageDirectoryCurrent())) {
        return this.rootUnavailable('Library 根目录身份已变更');
      }
      return null;
    } catch {
      return this.rootUnavailable();
    }
  }

  private rootUnavailable(message = 'Library 根目录不可访问'): LibraryFailure {
    return { ...fail('LIBRARY_UNAVAILABLE', message), rootUnavailable: true };
  }

  invalidateRootAvailability(): void {
    this.state = 'unavailable';
    this.unavailableReason ??= 'io';
  }

  private async resolveTarget(relPath: string): Promise<{ target: string; realBase: string; usageTarget: string } | LibraryFailure> {
    const base = this.root;
    const realBase = await this.resolveLibraryRoot();
    if (typeof realBase !== 'string') return realBase;
    const target = path.join(base, ...relPath.split('/'));
    if (!isInsideDir(base, target)) return fail('PATH_INVALID', 'path 越界');
    const realTarget = await resolvePathThroughAncestor(realBase, target);
    if (!realTarget) {
      return fail('PATH_INVALID', 'path 越界(中间目录含指向根外的符号链接)');
    }
    return { target, realBase, usageTarget: path.join(base, path.relative(realBase, realTarget)) };
  }

  private async lstatTarget(target: string): Promise<fs.Stats | null> {
    try {
      return await fs.promises.lstat(target);
    } catch {
      return null;
    }
  }

  private async lstatTargetBigInt(target: string): Promise<fs.BigIntStats | null> {
    try {
      return await fs.promises.lstat(target, { bigint: true });
    } catch {
      return null;
    }
  }

  private async lstatIdentityForRead(target: string): Promise<LibraryFileIdentity | null> {
    if (this.deps.lstatForRead) return this.deps.lstatForRead(target);
    try {
      return toLibraryFileIdentity(await fs.promises.lstat(target, { bigint: true }));
    } catch {
      return null;
    }
  }

  private async openReadHandle(target: string, flags: number): Promise<LibraryReadHandle> {
    if (this.deps.openForRead) return this.deps.openForRead(target, flags);
    const fh = await fs.promises.open(target, flags);
    return {
      stat: async () => toLibraryFileIdentity(await fh.stat({ bigint: true })),
      read: (buffer, offset, length, position) => fh.read(buffer, offset, length, position),
      close: () => fh.close(),
    };
  }

  private async isTargetBoundaryCurrent(boundary: LibraryTargetBoundary): Promise<boolean> {
    const current = await this.resolveTarget(boundary.relPath);
    return 'target' in current
      && current.target === boundary.target
      && current.usageTarget === boundary.usageTarget;
  }

  private createMutationCurrentGuard(opts?: {
    allowInvalidating?: boolean;
    extra?: LibraryAssertCurrent;
    boundaries?: readonly LibraryTargetBoundary[];
  }): { assertCurrent: () => Promise<boolean>; wasAborted: () => boolean } {
    let aborted = false;
    return {
      wasAborted: () => aborted,
      assertCurrent: async () => {
        if (!opts?.allowInvalidating && (this.invalidating || this.invalidated)) {
          aborted = true;
          return false;
        }
        if (this.usageDirectory !== null && !(await this.isUsageDirectoryCurrent())) {
          aborted = true;
          return false;
        }
        for (const boundary of opts?.boundaries ?? []) {
          if (!(await this.isTargetBoundaryCurrent(boundary))) {
            aborted = true;
            return false;
          }
        }
        if (!opts?.allowInvalidating && this.deps.assertCurrent) {
          try {
            if ((await this.deps.assertCurrent()) === false) {
              aborted = true;
              return false;
            }
          } catch (err) {
            aborted = true;
            throw err;
          }
        }
        if (opts?.extra) {
          try {
            if ((await opts.extra()) === false) {
              aborted = true;
              return false;
            }
          } catch (err) {
            aborted = true;
            throw err;
          }
        }
        return true;
      },
    };
  }

  private async atomicWrite(
    target: string,
    bytes: Buffer,
    opts: {
      ifNotExists?: boolean;
      sync?: boolean;
      createParent?: boolean;
      trackUsage?: boolean;
      assertCurrent?: LibraryAssertCurrent;
      allowInvalidating?: boolean;
      boundary?: LibraryTargetBoundary;
    } = {},
  ): Promise<LibraryResult<{ dev: bigint; ino: bigint }>> {
    const tmp = path.join(this.tmpDir, `${randomUUID()}.tmp`);
    let openedStat: fs.BigIntStats | null = null;
    let fh: fs.promises.FileHandle | null = null;
    let renameVerified = false;
    const guard = this.createMutationCurrentGuard({
      allowInvalidating: opts.allowInvalidating,
      extra: opts.assertCurrent,
      boundaries: opts.boundary ? [opts.boundary] : undefined,
    });
    let isTmpChainCurrent: () => Promise<boolean> = async () => true;
    const unlinkOwnTmp = async (): Promise<void> => {
      if (!(await isTmpChainCurrent())) {
        this.deps.log?.warn('library atomicWrite tmp cleanup skipped: tmp directory chain replaced');
        return;
      }
      await fs.promises.unlink(tmp).catch(() => {});
    };
    try {
      isTmpChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmp));
      if (opts.createParent !== false) await fs.promises.mkdir(path.dirname(target), { recursive: true });
      fh = await fs.promises.open(tmp, 'wx', 0o600);
      await fh.writeFile(bytes);
      if (opts.sync !== false) await fh.sync();
      openedStat = await fh.stat({ bigint: true });
      await fh.close();
      fh = null;
      if (opts.ifNotExists) {
        try {
          await withWin32TransientRetry(() => fs.promises.link(tmp, target), {
            assertCurrent: guard.assertCurrent,
            sourcePath: tmp,
            anchorPaths: toRetryAnchorChain(this.root, tmp, target),
          });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            return fail('ALREADY_EXISTS', '目标已存在(ifNotExists)');
          }
          throw err;
        }
        await unlinkOwnTmp();
      } else {
        await renameWithTransientRetry(tmp, target, {
          assertCurrent: guard.assertCurrent,
          anchorPaths: toRetryAnchorChain(this.root, tmp, target),
        });
      }
      const after = await this.lstatTargetBigInt(target);
      if (!after || !after.isFile() || after.dev !== openedStat.dev || after.ino !== openedStat.ino) {
        if (opts.trackUsage) this.usageNeedsRescan = true;
        return fail('INTERNAL', '写入就位校验失败(目标 identity 不一致)');
      }
      renameVerified = !opts.ifNotExists;
      return { ok: true as const, dev: after.dev, ino: after.ino };
    } catch (err) {
      if (guard.wasAborted()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，写入已中止');
      }
      return this.tmpFailure(err, '写入失败(主机 IO 错误)');
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (!renameVerified) await unlinkOwnTmp();
    }
  }

  private async writeJsonAtomic(absFile: string, value: unknown): Promise<LibraryResult<{ dev: bigint; ino: bigint }>> {
    return this.atomicWrite(absFile, Buffer.from(JSON.stringify(value, null, 2), 'utf8'));
  }

  private async writeMetaUnlocked(): Promise<LibraryFailure | null> {
    if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
    const w = await this.writeJsonAtomic(this.metaFile, this.meta);
    return w.ok ? null : w;
  }

  private async inspectUsageDirectory(): Promise<{ dev: bigint; ino: bigint } | null> {
    const root = await this.lstatTarget(this.root);
    if (!root?.isDirectory()) return null;
    const directory = await this.lstatTargetBigInt(this.metaDir);
    return directory?.isDirectory() ? { dev: directory.dev, ino: directory.ino } : null;
  }

  private async isUsageDirectoryCurrent(expected = this.usageDirectory): Promise<boolean> {
    const directory = await this.inspectUsageDirectory();
    return directory !== null && expected !== null
      && directory.dev === expected.dev && directory.ino === expected.ino;
  }

  private async persistUsageUnlocked(
    checkpoint: 'clean' | 'dirty',
    durable: boolean,
    opts?: { assertCurrent?: LibraryAssertCurrent; allowInvalidating?: boolean },
  ): Promise<'ok' | 'io-retryable' | 'io-failed' | 'aborted'> {
    try {
      if (!opts?.allowInvalidating && (this.invalidating || this.invalidated)) return 'aborted';
      if (!(await this.isUsageDirectoryCurrent())) return 'aborted';
      const ledger = {
        files: this.usage.files, bytes: this.usage.bytes, mutations: this.usage.mutations,
        updatedAt: this.now(), checkpoint,
      };
      const result = await this.atomicWrite(this.usageFile, Buffer.from(JSON.stringify(ledger), 'utf8'), {
        sync: durable,
        createParent: false,
        assertCurrent: opts?.assertCurrent,
        allowInvalidating: opts?.allowInvalidating,
      });
      if (!result.ok) {
        if (result.errorCode === 'LIBRARY_UNAVAILABLE') return 'aborted';
        return result.retryable === true ? 'io-retryable' : 'io-failed';
      }
      if (!(await this.isUsageDirectoryCurrent())) return 'aborted';
      return !durable || (await this.fsyncAbsDir(this.metaDir)).ok ? 'ok' : 'io-failed';
    } catch {
      return 'io-failed';
    }
  }

  private async prepareUsageMutationUnlocked(
    assertCurrent?: LibraryAssertCurrent,
    boundaries: readonly LibraryTargetBoundary[] = [],
    anchorTargets: readonly string[] = [],
  ): Promise<LibraryFailure | null> {
    this.usageChanged = true;
    if (!this.usageDirtyOnDisk) {
      const isTargetChainCurrent = await captureWin32DirChainSnapshot(
        toRetryAnchorChain(this.root, ...boundaries.map((boundary) => boundary.target), ...anchorTargets),
      );
      const persisted = await this.persistUsageUnlocked('dirty', true, { assertCurrent });
      if (persisted === 'aborted') {
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，写入已中止');
      }
      if (persisted === 'io-retryable') {
        this.usagePrepareFailed = true;
        return fail('LIBRARY_UNAVAILABLE', '无法保存 Library 用量恢复状态，暂不允许写入', {
          retryable: true,
          reason: 'usage-checkpoint-io',
        });
      }
      if (persisted !== 'ok') {
        this.usagePrepareFailed = true;
        return fail('LIBRARY_UNAVAILABLE', '无法保存 Library 用量恢复状态，暂不允许写入');
      }
      this.usageDirtyOnDisk = true;
      if (!(await isTargetChainCurrent())) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
      }
      for (const boundary of boundaries) {
        if (!(await this.isTargetBoundaryCurrent(boundary))) {
          return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
        }
      }
    }
    this.usagePrepareFailed = false;
    return null;
  }

  private async recordUsageMutationUnlocked(assertCurrent?: LibraryAssertCurrent): Promise<void> {
    this.usage.mutations += 1;
    if (this.usage.mutations % USAGE_BATCH_SIZE === 0 && !this.usageNeedsRescan && this.sqliteUsage.size === 0) {
      if ((await this.persistUsageUnlocked('dirty', false, { assertCurrent })) !== 'ok') {
        this.deps.log?.warn('library usage persist failed', {});
      }
    }
  }

  private async fileUsageSize(target: string): Promise<number | null> {
    try {
      const entry = await fs.promises.lstat(target);
      return entry.isFile() ? entry.size : null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
  }

  private async detectUsageCaseAliasing(): Promise<boolean> {
    if (process.platform === 'win32') return true;
    try {
      const alternate = await fs.promises.lstat(path.join(this.root, META_DIR.toUpperCase()), { bigint: true });
      return alternate.isDirectory() && alternate.ino !== 0n
        && alternate.dev === this.usageDirectory?.dev && alternate.ino === this.usageDirectory.ino;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  private usagePathKey(target: string): string {
    return this.sqliteUsageIgnoreCase ? target.toLowerCase() : foldCase(target);
  }

  private accountFileUsageChange(target: string, priorSize: number | null, nextSize: number | null): void {
    const tracked = this.sqliteUsage.get(this.usagePathKey(target));
    const before = tracked ? tracked.size : priorSize;
    this.usage.bytes = Math.max(0, this.usage.bytes + (nextSize ?? 0) - (before ?? 0));
    this.usage.files = Math.max(0, this.usage.files + Number(nextSize !== null) - Number(before !== null));
    if (tracked) tracked.size = nextSize;
  }

  private async settleSqliteUsageUnlocked(): Promise<void> {
    for (const { target } of this.sqliteUsage.values()) {
      const resolved = await this.resolveTarget(path.relative(this.root, target).split(path.sep).join('/'));
      if (!('target' in resolved)) throw new Error('SQLite usage path unavailable');
      this.accountFileUsageChange(target, null, await this.fileUsageSize(resolved.target));
    }
  }

  private async sweepStaleTmp(): Promise<void> {
    const cutoff = this.now() - this.limits.tmpMaxAgeMs;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(this.tmpDir, entry.name);
      try {
        const st = await fs.promises.stat(full);
        if (st.mtimeMs < cutoff) await fs.promises.unlink(full);
      } catch {
      }
    }
  }

  private async scanUsageUnlocked(): Promise<{ files: number; bytes: number; tripped: boolean; incomplete: boolean }> {
    let files = 0;
    let bytes = 0;
    let visited = 0;
    const trackedSizes = new Map<string, number>();
    const stack: string[] = [this.root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (dir !== this.root && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (dir !== this.root) return { files: 0, bytes: 0, tripped: false, incomplete: true };
        throw err;
      }
      for (const entry of entries) {
        if (isLibraryPublishTempName(entry.name)) continue;
        if (dir === this.root && entry.name === META_DIR) continue;
        if (++visited > this.limits.usageScanFuse) return { files: 0, bytes: 0, tripped: true, incomplete: false };
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          try {
            const size = (await fs.promises.stat(full)).size;
            bytes += size;
            if (this.sqliteUsage.size > 0) {
              const key = this.usagePathKey(full);
              if (this.sqliteUsage.has(key)) trackedSizes.set(key, size);
            }
            files += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { files: 0, bytes: 0, tripped: false, incomplete: true };
          }
        }
      }
    }
    for (const [key, tracked] of this.sqliteUsage) tracked.size = trackedSizes.get(key) ?? null;
    return { files, bytes, tripped: false, incomplete: false };
  }

  async read(req: { path: unknown; encoding?: unknown; offset?: unknown; length?: unknown }): Promise<LibraryResult<{ path: string; content: string; encoding: 'utf8' | 'base64'; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(req.path, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const relPath = req.path as string;
    if (req.encoding !== undefined && req.encoding !== 'utf8' && req.encoding !== 'base64') {
      return fail('PATH_INVALID', 'encoding 只支持 "utf8" / "base64"');
    }
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    const expected = await this.lstatIdentityForRead(resolved.target);
    if (!expected) return fail('NOT_FOUND', `文件不存在:${relPath}`);
    if (!expected.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle: LibraryReadHandle | null = null;
    try {
      handle = await this.openReadHandle(resolved.target, flags);
      const opened = await handle.stat();
      if (!opened.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
      if (!isSameLibraryFileObject(expected, opened)) {
        return fail('INTERNAL', '读取身份校验失败(目标 identity 不一致)');
      }
      const size = Number(opened.size);
      const offset = typeof req.offset === 'number' && Number.isInteger(req.offset) && req.offset >= 0 ? req.offset : 0;
      if (offset > size) return fail('PATH_INVALID', `offset 超出文件大小(${size})`);
      let length = size - offset;
      if (typeof req.length === 'number' && Number.isInteger(req.length) && req.length >= 0) {
        length = Math.min(length, req.length);
      }
      if (length > this.limits.readMaxBytes) {
        return fail('TOO_LARGE', `读取长度超上限(${length} > ${this.limits.readMaxBytes});请用 offset/length 分段读`);
      }
      const buf = Buffer.alloc(length);
      const { bytesRead } = length === 0 ? { bytesRead: 0 } : await handle.read(buf, 0, length, offset);
      const out = buf.subarray(0, bytesRead);
      const encoding = req.encoding === 'base64' ? ('base64' as const) : ('utf8' as const);
      return {
        ok: true as const,
        path: relPath,
        content: out.toString(encoding),
        encoding,
        bytes: bytesRead,
        sha256: crypto.createHash('sha256').update(out).digest('hex'),
      };
    } catch (err) {
      return this.tmpFailure(err, '读取失败(主机 IO 错误)');
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async write(req: { path: unknown; content: unknown; encoding?: unknown; ifNotExists?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const decoded = decodeContent(req.content, req.encoding, this.limits.writeMaxBytes);
      if (!('bytes' in decoded)) return fail(decoded.errorCode, decoded.message);
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (st) {
        if (st.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝穿透写入');
        if (st.isDirectory()) return fail('PATH_INVALID', `目标是目录:${relPath}`);
      }
      const disk = await this.checkDiskReserve(decoded.bytes.byteLength);
      if (disk) return disk;
      const boundary = { relPath, target: resolved.target, usageTarget: resolved.usageTarget };
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [boundary]);
      if (checkpoint) return checkpoint;
      const w = await this.atomicWrite(resolved.target, decoded.bytes, {
        ifNotExists: req.ifNotExists === true,
        trackUsage: true,
        assertCurrent: req.assertCurrent,
        boundary,
      });
      if (!w.ok) return w;
      this.accountFileUsageChange(resolved.usageTarget, st?.isFile() ? st.size : null, decoded.bytes.byteLength);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return {
        ok: true as const,
        path: relPath,
        bytes: decoded.bytes.byteLength,
        sha256: crypto.createHash('sha256').update(decoded.bytes).digest('hex'),
      };
    });
  }

  async writeBegin(req: { path: unknown; totalBytes: unknown; sha256?: unknown }): Promise<LibraryResult<{ streamId: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      if (typeof req.totalBytes !== 'number' || !Number.isInteger(req.totalBytes) || req.totalBytes < 0) {
        return fail('PATH_INVALID', 'totalBytes 必须是非负整数');
      }
      if (req.totalBytes > this.limits.streamMaxTotalBytes) {
        return fail('TOO_LARGE', `分块流总大小超上限(${this.limits.streamMaxTotalBytes} 字节)`);
      }
      if (req.sha256 !== undefined && (typeof req.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(req.sha256))) {
        return fail('PATH_INVALID', 'sha256 必须是 64 位小写十六进制');
      }
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (st) {
        if (st.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝穿透写入');
        if (st.isDirectory()) return fail('PATH_INVALID', `目标是目录:${relPath}`);
      }
      const disk = await this.checkDiskReserve(req.totalBytes);
      if (disk) return disk;
      await this.sweepIdleStreamsUnlocked();
      const streamId = randomUUID();
      const tmpAbs = path.join(this.tmpDir, `${streamId}.stream`);
      let stagedIdentity: StagedIdentity | null;
      const isChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmpAbs));
      try {
        const fh = await fs.promises.open(tmpAbs, 'wx', 0o600);
        let handleSt: fs.BigIntStats;
        try {
          handleSt = await fh.stat({ bigint: true });
        } finally {
          await fh.close();
        }
        stagedIdentity = await this.captureStagedIdentityUnlocked(tmpAbs, handleSt, 0n);
      } catch (err) {
        await fs.promises.unlink(tmpAbs).catch(() => {});
        return this.tmpFailure(err, '分块流创建失败(主机 IO 错误)');
      }
      if (!stagedIdentity) {
        await fs.promises.unlink(tmpAbs).catch(() => {});
        return fail('INTERNAL', '分块流暂存文件创建后已变更');
      }
      this.streams.set(streamId, {
        streamId,
        relPath,
        tmpAbs,
        totalBytes: req.totalBytes,
        sha256Declared: (req.sha256 as string | undefined) ?? null,
        hash: crypto.createHash('sha256'),
        written: 0,
        nextSeq: 1,
        ifNotExists: false,
        lastAt: this.now(),
        stagedIdentity,
        isChainCurrent,
      });
      return { ok: true as const, streamId };
    });
  }

  async writeChunk(req: { streamId: unknown; seq: unknown; content: unknown; encoding?: unknown }): Promise<LibraryResult<{ accepted: number }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
      if (!stream) return fail('STREAM_INVALID', 'streamId 无效或已结束');
      if (stream.digestHex !== undefined) {
        return fail('STREAM_INVALID', '流已进入提交阶段，不能继续追加分块');
      }
      if (typeof req.seq !== 'number' || !Number.isInteger(req.seq) || req.seq !== stream.nextSeq) {
        return fail('STREAM_INVALID', `seq 必须从 1 起连续(期望 ${stream.nextSeq})`);
      }
      const decoded = decodeContent(req.content, req.encoding, this.limits.writeMaxBytes);
      if (!('bytes' in decoded)) return fail(decoded.errorCode, decoded.message);
      if (stream.written + decoded.bytes.byteLength > stream.totalBytes) {
        return fail('STREAM_INVALID', `累计字节数将超出声明的 totalBytes(${stream.totalBytes})`);
      }
      let nextIdentity: StagedIdentity | null = null;
      let stagedChanged = false;
      try {
        const fh = await fs.promises.open(stream.tmpAbs, 'a');
        let handleSt: fs.BigIntStats | null = null;
        try {
          if (!matchesStagedIdentity(await fh.stat({ bigint: true }), stream.stagedIdentity)) {
            stagedChanged = true;
          } else {
            await fh.writeFile(decoded.bytes);
            handleSt = await fh.stat({ bigint: true });
          }
        } finally {
          await fh.close();
        }
        if (handleSt) {
          nextIdentity = await this.captureStagedIdentityUnlocked(
            stream.tmpAbs,
            handleSt,
            BigInt(stream.written + decoded.bytes.byteLength),
          );
          if (!nextIdentity) stagedChanged = true;
        }
      } catch (err) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return (await this.probeRoot(true)) ?? this.tmpFailure(err, '分块写入失败(主机 IO 错误)');
      }
      if (stagedChanged || !nextIdentity) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return (await this.probeRoot(true)) ?? fail('INTERNAL', '暂存文件在分块之间已变更，分块流已中止');
      }
      stream.stagedIdentity = nextIdentity;
      stream.hash.update(decoded.bytes);
      stream.written += decoded.bytes.byteLength;
      stream.nextSeq += 1;
      stream.lastAt = this.now();
      return { ok: true as const, accepted: decoded.bytes.byteLength };
    });
  }

  async importStream(req: {
    path: string;
    source: AsyncIterable<Uint8Array>;
    totalBytes?: number;
    assertCurrent(): void;
    onProgress?(bytes: number, total?: number): void;
  }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    req.assertCurrent();
    const opened = await this.writeBegin({ path: req.path, totalBytes: req.totalBytes ?? 0 });
    if (!opened.ok) return opened;
    try {
      req.assertCurrent();
      const stream = this.streams.get(opened.streamId);
      if (!stream) return fail('STREAM_INVALID', '文件导入已取消');
      for await (const incoming of req.source) {
        req.assertCurrent();
        for (let offset = 0; offset < incoming.byteLength; offset += this.limits.writeMaxBytes) {
          const bytes = incoming.subarray(offset, offset + this.limits.writeMaxBytes);
          if (stream.written + bytes.byteLength > this.limits.streamMaxTotalBytes) {
            return fail('TOO_LARGE', `文件超出 ${this.limits.streamMaxTotalBytes} 字节上限`);
          }
          const disk = await this.checkDiskReserve(bytes.byteLength);
          req.assertCurrent();
          if (disk) return disk;
          if (req.totalBytes === undefined) stream.totalBytes = stream.written + bytes.byteLength;
          const written = await this.writeChunk({
            streamId: stream.streamId, seq: stream.nextSeq,
            content: Buffer.from(bytes).toString('base64'), encoding: 'base64',
          });
          req.assertCurrent();
          if (!written.ok) return written;
          req.onProgress?.(stream.written, req.totalBytes);
        }
      }
      req.assertCurrent();
      return await this.writeCommit({ streamId: stream.streamId, assertCurrent: req.assertCurrent });
    } finally {
      await this.writeAbort({ streamId: opened.streamId });
    }
  }

  async writeCommit(req: { streamId: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
      if (!stream) return fail('STREAM_INVALID', 'streamId 无效或已结束');
      if (stream.written !== stream.totalBytes) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('STREAM_INVALID', `字节数不完整(已收 ${stream.written} / 声明 ${stream.totalBytes})`);
      }
      const preResolved = await this.resolveTarget(stream.relPath);
      if (!('target' in preResolved)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return preResolved;
      }
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [
        { relPath: stream.relPath, target: preResolved.target, usageTarget: preResolved.usageTarget },
      ]);
      if (checkpoint) {
        if (checkpoint.retryable === true) {
          stream.lastAt = this.now();
          return checkpoint;
        }
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return checkpoint;
      }
      if (!(await stream.isChainCurrent())) {
        await this.abortStreamUnlocked(stream.streamId, { keepFile: true }).catch(() => {});
        this.deps.log?.warn('library writeCommit aborted: stream directory chain replaced');
        return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
      }
      if (!matchesStagedIdentity(await this.lstatTargetBigInt(stream.tmpAbs), stream.stagedIdentity)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('INTERNAL', '暂存文件在等待期间已变更，分块提交已中止');
      }
      const sha256 = stream.digestHex ?? stream.hash.digest('hex');
      stream.digestHex = sha256;
      if (stream.sha256Declared !== null && sha256 !== stream.sha256Declared) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('STREAM_INVALID', 'sha256 校验失败(声明值与实际字节不一致)');
      }
      let syncedStaged = false;
      try {
        const fh = await fs.promises.open(stream.tmpAbs, 'r+');
        try {
          syncedStaged = matchesStagedIdentity(await fh.stat({ bigint: true }), stream.stagedIdentity);
          if (syncedStaged) await fh.sync();
        } finally {
          await fh.close();
        }
      } catch (err) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
      }
      if (!syncedStaged) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return fail('INTERNAL', '暂存文件在等待期间已变更，分块提交已中止');
      }
      const resolved = await this.resolveTarget(stream.relPath);
      if (!('target' in resolved)) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
        return resolved;
      }
      const prior = await this.lstatTarget(resolved.target);
      const publishing = path.join(path.dirname(resolved.target), `.cindy-library-publish-${randomUUID()}.tmp`);
      const guard = this.createMutationCurrentGuard({
        extra: req.assertCurrent,
        boundaries: [{ relPath: stream.relPath, target: resolved.target, usageTarget: resolved.usageTarget }],
      });
      let published = false;
      let movedToPublishing = false;
      let publishingIdentity: LibraryFileIdentity | null = null;
      let publishingChanged = false;
      const isPublishingIdentityCurrent = async (): Promise<boolean> => {
        const current = await this.lstatTargetBigInt(publishing);
        const ok = publishingIdentity !== null && current !== null && current.isFile()
          && current.size === BigInt(stream.totalBytes)
          && (publishingIdentity.ino === 0n
            || isSameLibraryFileObject(publishingIdentity, toLibraryFileIdentity(current)));
        if (!ok) publishingChanged = true;
        return ok;
      };
      let isPublishChainCurrent: () => Promise<boolean> = async () => true;
      const abortStreamAfterRetry = async (): Promise<void> => {
        if (await isPublishChainCurrent()) {
          await this.abortStreamUnlocked(stream.streamId).catch(() => {});
          return;
        }
        await this.abortStreamUnlocked(stream.streamId, { keepFile: true });
        this.deps.log?.warn('library writeCommit stream abort cleanup skipped: directory chain replaced');
      };
      try {
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        await fs.promises.mkdir(path.dirname(resolved.target), { recursive: true });
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        isPublishChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, stream.tmpAbs, publishing));
        await renameWithTransientRetry(stream.tmpAbs, publishing, {
          assertCurrent: guard.assertCurrent,
          anchorPaths: toRetryAnchorChain(this.root, stream.tmpAbs, publishing),
        });
        movedToPublishing = true;
        const stagedSt = await this.lstatTargetBigInt(publishing);
        if (stagedSt === null || !matchesStagedIdentity(stagedSt, stream.stagedIdentity)) {
          publishingChanged = true;
          throw new TransientRetryAbortedError();
        }
        publishingIdentity = toLibraryFileIdentity(stagedSt);
        if (!(await guard.assertCurrent())) throw new TransientRetryAbortedError();
        if (!(await isPublishingIdentityCurrent())) throw new TransientRetryAbortedError();
        await withWin32TransientRetry(() => replaceFile(publishing, resolved.target), {
          assertCurrent: async () => (await guard.assertCurrent()) && (await isPublishingIdentityCurrent()),
          sourcePath: publishing,
          anchorPaths: toRetryAnchorChain(this.root, publishing, resolved.target),
        });
        published = true;
      } catch (err) {
        if (guard.wasAborted()) {
          await abortStreamAfterRetry();
          return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
        }
        if (publishingChanged || err instanceof TransientRetrySourceChangedError) {
          await abortStreamAfterRetry();
          return fail('INTERNAL', '待发布文件在等待期间已变更，分块提交已中止');
        }
        if (isRetryableFsError(err)) {
          let bytesPreserved = !movedToPublishing;
          if (movedToPublishing) {
            let current = false;
            try {
              current = await guard.assertCurrent();
            } catch {
              current = false;
            }
            if (!current) {
              await abortStreamAfterRetry();
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
            }
            if (!(await isPublishChainCurrent()) || !(await stream.isChainCurrent())) {
              await abortStreamAfterRetry();
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，分块提交已中止');
            }
            if (!(await isPublishingIdentityCurrent())) {
              await abortStreamAfterRetry();
              return fail('INTERNAL', '待发布文件在等待期间已变更，分块提交已中止');
            }
            try {
              await fs.promises.rename(publishing, stream.tmpAbs);
              movedToPublishing = false;
              bytesPreserved = true;
            } catch (restoreErr) {
              this.deps.log?.warn('library writeCommit restore staged stream failed', {
                error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
              });
            }
          }
          if (bytesPreserved) {
            const staged = await this.lstatTarget(stream.tmpAbs);
            if (staged?.isFile() && staged.size === stream.totalBytes) {
              stream.lastAt = this.now();
              return this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
            }
          }
        }
        await abortStreamAfterRetry();
        const failure = this.tmpFailure(err, '分块提交失败(主机 IO 错误)');
        return fail(failure.errorCode, failure.message, failure.reason ? { reason: failure.reason } : undefined);
      } finally {
        if (movedToPublishing && !(await isPublishChainCurrent())) {
          if (published) this.usageNeedsRescan = true;
          this.deps.log?.warn('library writeCommit publish temp cleanup skipped: directory chain replaced');
        } else if (movedToPublishing) {
          await fs.promises.rm(publishing, { force: true }).catch((err) => {
            if (published) this.usageNeedsRescan = true;
            this.deps.log?.warn('library writeCommit publish temp cleanup failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
      const after = await this.lstatTargetBigInt(resolved.target);
      if (!after || !after.isFile()) {
        this.usageNeedsRescan = true;
        return fail('INTERNAL', '分块提交就位校验失败');
      }
      if (!matchesStagedIdentity(after, stream.stagedIdentity)) {
        this.usageNeedsRescan = true;
        await abortStreamAfterRetry();
        return fail('INTERNAL', '分块提交就位后内容与暂存文件不符，不回执摘要');
      }
      this.streams.delete(stream.streamId);
      this.deps.onStreamClosed?.(stream.streamId);
      this.accountFileUsageChange(resolved.usageTarget, prior?.isFile() ? prior.size : null, stream.totalBytes);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return { ok: true as const, path: stream.relPath, bytes: stream.totalBytes, sha256 };
    });
  }

  pendingStreamReservationBytes(): number {
    let total = 0;
    for (const stream of this.streams.values()) total += stream.totalBytes;
    return total;
  }

  async tmpResidueBytes(): Promise<LibraryResult<{ bytes: number }>> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true as const, bytes: 0 };
      }
      return this.tmpFailure(err, 'staging 残片目录不可读');
    }
    const activeTmp = new Set(Array.from(this.streams.values()).map((stream) => stream.tmpAbs));
    let bytes = 0;
    for (const entry of entries) {
      const full = path.join(this.tmpDir, entry.name);
      if (activeTmp.has(full)) continue;
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(full);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        return this.tmpFailure(err, 'staging 残片不可读');
      }
      if (st.isSymbolicLink()) {
        return fail('LIBRARY_UNAVAILABLE', 'staging 残片含符号链接');
      }
      if (st.isFile()) bytes += st.size;
    }
    return { ok: true as const, bytes };
  }

  async fsyncDir(relPath: unknown = ''): Promise<LibraryResult<{ fsynced: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const rel = relPath === '' || relPath === undefined || relPath === null ? '' : String(relPath);
    let target: string;
    if (rel === '') {
      try {
        target = await fs.promises.realpath(this.root);
      } catch {
        return this.rootUnavailable();
      }
    } else {
      const reason = validateLibraryRelPath(rel, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const resolved = await this.resolveTarget(rel);
      if (!('target' in resolved)) return resolved;
      target = resolved.target;
    }
    return this.fsyncAbsDir(target);
  }

  async writeAbort(req: { streamId: unknown }): Promise<LibraryResult<{ aborted: boolean }>> {
    const stream = typeof req.streamId === 'string' ? this.streams.get(req.streamId) : undefined;
    if (!stream) return { ok: true as const, aborted: false };
    return this.runSerialized(async () => {
      await this.abortStreamUnlocked(stream.streamId).catch(() => {});
      return { ok: true as const, aborted: true };
    });
  }

  private async captureStagedIdentityUnlocked(
    tmpAbs: string,
    handleSt: fs.BigIntStats,
    expectedSize: bigint,
  ): Promise<StagedIdentity | null> {
    const st = await this.lstatTargetBigInt(tmpAbs);
    if (st === null || !st.isFile() || st.size !== expectedSize) return null;
    if (handleSt.ino !== 0n && (st.dev !== handleSt.dev || st.ino !== handleSt.ino)) return null;
    return toStagedIdentity(st);
  }

  private async abortStreamUnlocked(streamId: string, opts?: { keepFile?: boolean }): Promise<void> {
    const stream = this.streams.get(streamId);
    if (!stream) return;
    this.streams.delete(streamId);
    this.deps.onStreamClosed?.(streamId);
    if (opts?.keepFile) return;
    if (!(await stream.isChainCurrent())) {
      this.deps.log?.warn('library stream abort cleanup skipped: directory chain replaced');
      return;
    }
    await fs.promises.unlink(stream.tmpAbs).catch(() => {});
  }

  private async sweepIdleStreamsUnlocked(): Promise<void> {
    const cutoff = this.now() - this.limits.streamIdleTimeoutMs;
    for (const stream of Array.from(this.streams.values())) {
      if (stream.lastAt < cutoff) await this.abortStreamUnlocked(stream.streamId).catch(() => {});
    }
  }

  async stat(req: { path: unknown }): Promise<LibraryResult<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(req.path, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const relPath = req.path as string;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    const st = await this.lstatTarget(resolved.target);
    if (!st) return fail('NOT_FOUND', `不存在:${relPath}`);
    if (st.isFile()) {
      return { ok: true as const, path: relPath, kind: 'file', bytes: st.size, mtime: Math.round(st.mtimeMs) };
    }
    if (st.isDirectory()) {
      return { ok: true as const, path: relPath, kind: 'dir', bytes: 0, mtime: Math.round(st.mtimeMs) };
    }
    return fail('PATH_INVALID', `不是普通文件或目录:${relPath}`);
  }

  async mkdir(req: { path: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; existed: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const prior = await this.lstatTarget(resolved.target);
      if (prior) {
        if (!prior.isDirectory()) return fail('ALREADY_EXISTS', `目标已存在且不是目录:${relPath}`);
        return { ok: true as const, path: relPath, existed: true };
      }
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, [
        { relPath, target: resolved.target, usageTarget: resolved.usageTarget },
      ]);
      if (checkpoint) return checkpoint;
      try {
        await fs.promises.mkdir(resolved.target, { recursive: true });
      } catch (err) {
        return this.tmpFailure(err, '创建目录失败(主机 IO 错误)');
      }
      return { ok: true as const, path: relPath, existed: false };
    });
  }

  async list(req: { path?: unknown; recursive?: unknown; cursor?: unknown; limit?: unknown; strict?: unknown }): Promise<LibraryResult<{ entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }>; hasMore: boolean; nextCursor: string | null }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const sub = req.path === undefined || req.path === '' ? '' : String(req.path);
    if (sub !== '') {
      const reason = validateLibraryRelPath(sub, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
    }
    const base = this.root;
    const listRoot = sub === '' ? base : path.join(base, ...sub.split('/'));
    if (!isInsideDir(base, listRoot)) return fail('PATH_INVALID', 'path 越界');
    const recursive = req.recursive === true;
    const strict = req.strict === true;
    const limit = Math.min(
      typeof req.limit === 'number' && Number.isInteger(req.limit) && req.limit > 0 ? req.limit : this.limits.listPageSize,
      this.limits.listPageSize,
    );
    let afterPath: string | null = null;
    if (req.cursor !== undefined && req.cursor !== null) {
      if (typeof req.cursor !== 'string' || req.cursor.length === 0 || !/^[A-Za-z0-9+/=_-]+$/.test(req.cursor)) {
        return fail('PATH_INVALID', 'cursor 非法');
      }
      try {
        const decoded = Buffer.from(req.cursor, 'base64').toString('utf8');
        if (!isSafeGhostRelativePath(decoded)) return fail('PATH_INVALID', 'cursor 非法');
        afterPath = decoded;
      } catch {
        return fail('PATH_INVALID', 'cursor 非法');
      }
    }
    const entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }> = [];
    let hasMore = false;
    const push = (rel: string, kind: 'file' | 'dir', bytes: number, mtime: number): boolean => {
      if (afterPath !== null && rel <= afterPath) return true;
      if (entries.length >= limit) {
        hasMore = true;
        return false;
      }
      entries.push({ path: rel, kind, bytes, mtime });
      return true;
    };
    try {
      if (!recursive) {
        const dirents = await fs.promises.readdir(listRoot, { withFileTypes: true });
        const names = dirents.map((d) => d.name).filter((n) => !isLibraryPublishTempName(n) && !(listRoot === base && n === META_DIR)).sort();
        for (const name of names) {
          const full = path.join(listRoot, name);
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(full);
          } catch (err) {
            if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
              return this.tmpFailure(err, '目录条目不可读');
            }
            continue;
          }
          const rel = path.relative(base, full).split(path.sep).join('/');
          if (st.isSymbolicLink()) {
            if (strict) return fail('LIBRARY_UNAVAILABLE', '目录含符号链接');
            continue;
          }
          if (st.isFile()) {
            if (!push(rel, 'file', st.size, Math.round(st.mtimeMs))) break;
          } else if (st.isDirectory()) {
            if (!push(rel, 'dir', 0, Math.round(st.mtimeMs))) break;
          }
        }
      } else {
        const all: Array<{ rel: string; abs: string; isDir: boolean }> = [];
        const stack: string[] = [listRoot];
        while (stack.length > 0) {
          const dir = stack.pop()!;
          let dirents: fs.Dirent[];
          try {
            dirents = await fs.promises.readdir(dir, { withFileTypes: true });
          } catch {
            if (dir === listRoot) {
              if (dir === base) return this.rootUnavailable();
              const root = await this.resolveLibraryRoot();
              if (typeof root !== 'string') return root;
            }
            continue;
          }
          for (const entry of dirents) {
            if (isLibraryPublishTempName(entry.name)) continue;
            if (dir === base && entry.name === META_DIR) continue;
            const full = path.join(dir, entry.name);
            const rel = path.relative(base, full).split(path.sep).join('/');
            if (entry.isDirectory()) {
              all.push({ rel, abs: full, isDir: true });
              stack.push(full);
            } else if (entry.isFile()) {
              all.push({ rel, abs: full, isDir: false });
            }
          }
        }
        all.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
        for (const item of all) {
          if (afterPath !== null && item.rel <= afterPath) continue;
          if (entries.length >= limit) {
            hasMore = true;
            break;
          }
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(item.abs);
          } catch {
            continue;
          }
          if (item.isDir) entries.push({ path: item.rel, kind: 'dir', bytes: 0, mtime: Math.round(st.mtimeMs) });
          else entries.push({ path: item.rel, kind: 'file', bytes: st.size, mtime: Math.round(st.mtimeMs) });
        }
      }
    } catch (err) {
      if (listRoot === base) return this.rootUnavailable();
      const root = await this.resolveLibraryRoot();
      if (typeof root !== 'string') return root;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true as const, entries: [], hasMore: false, nextCursor: null };
      }
      return this.tmpFailure(err, '列目录失败(主机 IO 错误)');
    }
    const nextCursor = hasMore && entries.length > 0
      ? Buffer.from(entries[entries.length - 1].path, 'utf8').toString('base64')
      : null;
    return { ok: true as const, entries, hasMore, nextCursor };
  }

  async delete(req: { path: unknown; recursive?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ path: string; existed: boolean }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      const reason = validateLibraryRelPath(req.path, this.limits);
      if (reason) return fail('PATH_INVALID', reason);
      const relPath = req.path as string;
      const resolved = await this.resolveTarget(relPath);
      if (!('target' in resolved)) return resolved;
      const st = await this.lstatTarget(resolved.target);
      if (!st) return { ok: true as const, path: relPath, existed: false };
      let stId: fs.BigIntStats;
      try {
        stId = await fs.promises.lstat(resolved.target, { bigint: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: true as const, path: relPath, existed: false };
        }
        return this.tmpFailure(err, '删除失败(读取目标身份时主机 IO 错误)');
      }
      const expectedTarget = toLibraryFileIdentity(stId);
      const isTargetIdentityCurrent = async (): Promise<boolean> => {
        const current = await this.lstatTargetBigInt(resolved.target);
        return current !== null
          && current.isDirectory() === stId.isDirectory()
          && current.isSymbolicLink() === stId.isSymbolicLink()
          && (stId.ino === 0n || isSameLibraryFileObject(expectedTarget, toLibraryFileIdentity(current)));
      };
      const boundaries = [{ relPath, target: resolved.target, usageTarget: resolved.usageTarget }];
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, boundaries);
      if (checkpoint) return checkpoint;
      if (!(await isTargetIdentityCurrent())) {
        return fail('INTERNAL', '目标在等待期间已变更，删除已中止');
      }
      const baseGuard = this.createMutationCurrentGuard({ extra: req.assertCurrent, boundaries });
      let targetChanged = false;
      const guard = {
        wasAborted: () => baseGuard.wasAborted() || targetChanged,
        assertCurrent: async (): Promise<boolean> => {
          if (!(await baseGuard.assertCurrent())) return false;
          if (!(await isTargetIdentityCurrent())) {
            targetChanged = true;
            return false;
          }
          return true;
        },
      };
      let removedBytes = 0;
      let removedFiles = 0;
      if (st.isDirectory()) {
        if (req.recursive === true) {
          const usage = await this.scanDirUsage(resolved.usageTarget);
          try {
            await withWin32TransientRetry(
              () => fs.promises.rm(resolved.target, { recursive: true, force: false }),
              { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
            );
          } catch (err) {
            const remaining = await this.scanDirUsage(resolved.usageTarget);
            this.usage.bytes = Math.max(0, this.usage.bytes - usage.bytes + remaining.bytes);
            this.usage.files = Math.max(0, this.usage.files - usage.files + remaining.files);
            if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
            if (guard.wasAborted()) {
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
            }
            return this.tmpFailure(err, '删除目录失败(主机 IO 错误)');
          }
          removedBytes = usage.bytes;
          removedFiles = usage.files;
          for (const [key, { target }] of this.sqliteUsage) {
            if (isInsideDir(this.usagePathKey(resolved.usageTarget), key)) this.accountFileUsageChange(target, null, null);
          }
        } else {
          try {
            await withWin32TransientRetry(
              () => fs.promises.rmdir(resolved.target),
              { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
            );
          } catch (err) {
            if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
            if (guard.wasAborted()) {
              return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
            }
            if ((err as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
              return fail('ALREADY_EXISTS', '目录非空;需要 recursive:true 才能递归删除');
            }
            return this.tmpFailure(err, '删除目录失败(主机 IO 错误)');
          }
        }
      } else if (st.isFile() || st.isSymbolicLink()) {
        try {
          await withWin32TransientRetry(
            () => fs.promises.unlink(resolved.target),
            { assertCurrent: guard.assertCurrent, anchorPaths: toRetryAnchorChain(this.root, resolved.target) },
          );
        } catch (err) {
          if (targetChanged) return fail('INTERNAL', '目标在重试期间已变更，删除已中止');
          if (guard.wasAborted()) {
            return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，删除已中止');
          }
          return this.tmpFailure(err, '删除文件失败(主机 IO 错误)');
        }
        this.accountFileUsageChange(resolved.usageTarget, st.isFile() ? st.size : null, null);
        let dir = path.dirname(resolved.target);
        while (isInsideDir(this.root, dir) && foldCase(dir) !== foldCase(path.resolve(this.root))) {
          try {
            await fs.promises.rmdir(dir);
          } catch {
            break;
          }
          dir = path.dirname(dir);
        }
      } else {
        return fail('PATH_INVALID', `不是可删除对象:${relPath}`);
      }
      this.usage.bytes = Math.max(0, this.usage.bytes - removedBytes);
      this.usage.files = Math.max(0, this.usage.files - removedFiles);
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      return { ok: true as const, path: relPath, existed: true };
    });
  }

  private async scanDirUsage(dir: string): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.usageNeedsRescan = true;
        continue;
      }
      for (const entry of entries) {
        if (isLibraryPublishTempName(entry.name)) continue;
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && !this.sqliteUsage.has(this.usagePathKey(full))) {
          try {
            bytes += (await fs.promises.stat(full)).size;
            files += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.usageNeedsRescan = true;
          }
        }
      }
    }
    return { files, bytes };
  }

  async rename(req: { from: unknown; to: unknown; overwrite?: unknown; assertCurrent?: LibraryAssertCurrent }): Promise<LibraryResult<{ from: string; to: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    return this.runSerialized(async () => {
      const gate = this.requireWritable();
      if (gate) return gate;
      for (const p of [req.from, req.to]) {
        const reason = validateLibraryRelPath(p, this.limits);
        if (reason) return fail('PATH_INVALID', reason);
      }
      const from = req.from as string;
      const to = req.to as string;
      if (from === to) return { ok: true as const, from, to };
      const src = await this.resolveTarget(from);
      if (!('target' in src)) return src;
      const dst = await this.resolveTarget(to);
      if (!('target' in dst)) return dst;
      const st = await this.lstatTargetBigInt(src.target);
      if (!st) return fail('NOT_FOUND', `源不存在:${from}`);
      if (!st.isFile()) return fail('PATH_INVALID', `只能重命名文件(目录请逐文件处理):${from}`);
      const prior = await this.lstatTarget(dst.target);
      if (prior) {
        if (prior.isSymbolicLink()) return fail('PATH_INVALID', '目标是符号链接,拒绝覆盖');
        if (prior.isDirectory()) return fail('PATH_INVALID', `目标是目录:${to}`);
        if (req.overwrite !== true) return fail('ALREADY_EXISTS', `目标已存在:${to}(需 overwrite:true 才覆盖)`);
      }
      const disk = await this.checkDiskReserve(0);
      if (disk) return disk;
      const boundaries = [
        { relPath: from, target: src.target, usageTarget: src.usageTarget },
        { relPath: to, target: dst.target, usageTarget: dst.usageTarget },
      ];
      const checkpoint = await this.prepareUsageMutationUnlocked(req.assertCurrent, boundaries);
      if (checkpoint) return checkpoint;
      const guard = this.createMutationCurrentGuard({ extra: req.assertCurrent, boundaries });
      const expectedSrc = toLibraryFileIdentity(st);
      const identity = { dev: st.dev, ino: st.ino };
      let linked = false;
      let sourceChanged = false;
      const isSourceIdentityCurrent = async (): Promise<boolean> => {
        const currentSrc = await this.lstatTargetBigInt(src.target);
        return currentSrc !== null && currentSrc.isFile()
          && isSameLibraryFileObject(expectedSrc, toLibraryFileIdentity(currentSrc));
      };
      const assertSourceIdentityCurrent = async (): Promise<boolean> => {
        if (!(await guard.assertCurrent())) return false;
        if (!(await isSourceIdentityCurrent())) {
          sourceChanged = true;
          return false;
        }
        return true;
      };
      const sourceStillValid = expectedSrc.ino === 0n
        ? (await this.lstatTargetBigInt(src.target))?.isFile() === true
        : await isSourceIdentityCurrent();
      if (!sourceStillValid) {
        return fail('INTERNAL', '源文件在等待期间已变更，重命名已中止');
      }
      try {
        await fs.promises.mkdir(path.dirname(dst.target), { recursive: true });
        const moveAnchors = toRetryAnchorChain(this.root, src.target, dst.target);
        if (req.overwrite === true) {
          await renameWithTransientRetry(src.target, dst.target, {
            assertCurrent: async () => {
              if (!(await assertSourceIdentityCurrent())) return false;
              const currentDst = await this.lstatTarget(dst.target);
              if (currentDst && (currentDst.isSymbolicLink() || currentDst.isDirectory())) {
                sourceChanged = true;
                return false;
              }
              return true;
            },
            anchorPaths: moveAnchors,
          });
        } else {
          await withWin32TransientRetry(() => fs.promises.link(src.target, dst.target), {
            assertCurrent: assertSourceIdentityCurrent,
            sourcePath: src.target,
            anchorPaths: moveAnchors,
          });
          linked = true;
          await withWin32TransientRetry(() => fs.promises.unlink(src.target), {
            assertCurrent: async () => {
              if (!(await assertSourceIdentityCurrent())) return false;
              const currentDst = await this.lstatTargetBigInt(dst.target);
              if (!currentDst || !currentDst.isFile()
                || !isSameLibraryFileObject(expectedSrc, toLibraryFileIdentity(currentDst))) {
                sourceChanged = true;
                return false;
              }
              return true;
            },
            sourcePath: src.target,
            anchorPaths: moveAnchors,
          });
        }
      } catch (err) {
        if (linked) this.usageNeedsRescan = true;
        if (guard.wasAborted()) {
          return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废或目录已变更，重命名已中止');
        }
        if (sourceChanged) {
          return fail('INTERNAL', '源文件或目标在重试期间已变更，重命名已中止');
        }
        const failure = this.tmpFailure(err, '重命名失败(主机 IO 错误)');
        if (linked) {
          return fail(failure.errorCode, failure.message, failure.reason ? { reason: failure.reason } : undefined);
        }
        return failure;
      }
      const after = await this.lstatTargetBigInt(dst.target);
      if (!after || !after.isFile() || after.dev !== identity.dev || after.ino !== identity.ino) {
        this.usageNeedsRescan = true;
        return fail('INTERNAL', '重命名就位校验失败(identity 不一致)');
      }
      const fileBytes = Number(st.size);
      this.accountFileUsageChange(src.usageTarget, fileBytes, null);
      this.accountFileUsageChange(dst.usageTarget, prior?.isFile() ? prior.size : null, fileBytes);
      const isPruneChainCurrent = await captureWin32DirChainSnapshot(toRetryAnchorChain(this.root, src.target));
      await this.recordUsageMutationUnlocked(req.assertCurrent);
      if (!(await isPruneChainCurrent()) || !(await this.isTargetBoundaryCurrent(boundaries[0]))) {
        return { ok: true as const, from, to };
      }
      let dir = path.dirname(src.target);
      while (isInsideDir(this.root, dir) && foldCase(dir) !== foldCase(path.resolve(this.root))) {
        try {
          await fs.promises.rmdir(dir);
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
      return { ok: true as const, from, to };
    });
  }

  private async assertOrphanStateCurrent(): Promise<void> {
    if (this.invalidating || this.invalidated) {
      throw Object.assign(new Error('Library 实例已作废'), { code: 'LIBRARY_ABORTED' });
    }
    if ((await this.deps.assertCurrent?.()) === false || this.invalidating || this.invalidated) {
      throw Object.assign(new Error('Library 准入已撤销'), { code: 'LIBRARY_ABORTED' });
    }
  }

  async markOrphaned(displayName: string): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
      try {
        return await this.writeOrphanStateUnlocked(
          this.meta, { state: 'orphaned', name: displayName }, () => this.assertOrphanStateCurrent(),
        );
      } catch (err) {
        return this.tmpFailure(err, 'Library orphaned 标记写入失败');
      }
    });
  }

  async markExistingOrphaned(
    displayName: string,
    opts?: { assertCurrent?: LibraryAssertCurrent },
  ): Promise<LibraryFailure | null> {
    let admissionAborted = false;
    let admissionError: unknown = null;
    const checkCurrent = async (): Promise<void> => {
      try {
        await this.assertOrphanStateCurrent();
        if (opts?.assertCurrent) {
          if ((await opts.assertCurrent()) === false) {
            throw Object.assign(new Error('Library 准入已撤销'), { code: 'LIBRARY_ABORTED' });
          }
        }
      } catch (err) {
        admissionAborted = true;
        admissionError = err;
        throw err;
      }
    };

    const readExistingMeta = async (): Promise<
      | { kind: 'missing' }
      | { kind: 'failure'; failure: LibraryFailure }
      | { kind: 'ok'; meta: LibraryMeta }
    > => {
      let pathStat: fs.BigIntStats;
      try {
        pathStat = await fs.promises.lstat(this.metaFile, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
        return { kind: 'failure', failure: this.tmpFailure(err, 'Library meta 不可读') };
      }
      await checkCurrent();
      if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 不是普通文件') };
      }
      const raw = await readBoundedSettingsFile(this.metaFile, LIBRARY_META_MAX_BYTES);
      await checkCurrent();
      if (raw === null) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 不可读或损坏，拒绝覆盖') };
      }
      const value = parseLibraryMeta(raw);
      if (
        !value ||
        (this.deps.ghostId !== undefined && value.ghostId !== this.deps.ghostId)
      ) {
        return { kind: 'failure', failure: fail('LIBRARY_UNAVAILABLE', 'Library meta 损坏，拒绝覆盖') };
      }
      return { kind: 'ok', meta: value };
    };

    await checkCurrent();
    return this.runSerialized(async () => {
      await checkCurrent();

      let rootStat: fs.BigIntStats;
      try {
        rootStat = await fs.promises.lstat(this.root, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return this.tmpFailure(err, 'Library 根目录不可读');
      }
      await checkCurrent();
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 根目录不是普通目录');
      }

      let metaDirStat: fs.BigIntStats;
      try {
        metaDirStat = await fs.promises.lstat(this.metaDir, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return this.tmpFailure(err, 'Library 元数据目录不可读');
      }
      await checkCurrent();
      if (metaDirStat.isSymbolicLink() || !metaDirStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 元数据目录不是普通目录');
      }

      const read = await readExistingMeta();
      if (read.kind === 'missing') return null;
      if (read.kind === 'failure') return read.failure;

      let tmpStat: fs.BigIntStats | null = null;
      try {
        tmpStat = await fs.promises.lstat(this.tmpDir, { bigint: true });
      } catch (err) {
        await checkCurrent();
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          return this.tmpFailure(err, 'Library tmp 目录不可读');
        }
      }
      await checkCurrent();
      if (!tmpStat) {
        try {
          await fs.promises.mkdir(this.tmpDir);
        } catch (err) {
          await checkCurrent();
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            return this.tmpFailure(err, 'Library tmp 目录创建失败');
          }
        }
        await checkCurrent();
      } else if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) {
        return fail('LIBRARY_UNAVAILABLE', 'Library tmp 目录不是普通目录');
      }

      try {
        return await this.writeOrphanStateUnlocked(read.meta, { state: 'orphaned', name: displayName }, checkCurrent);
      } catch (err) {
        if (admissionAborted) throw admissionError;
        await checkCurrent();
        return this.tmpFailure(err, 'Library orphaned 标记写入失败');
      }
    });
  }

  private async writeOrphanStateUnlocked(
    meta: LibraryMeta,
    payload: { state: 'orphaned'; name: string } | { state: 'cleared' },
    checkCurrent: () => Promise<void>,
  ): Promise<LibraryFailure | null> {
    const at = this.now();
    const stateFile = libraryOrphanStateFile(this.metaDir, meta.ghostId, meta.createdAt);
    const record: LibraryOrphanStateRecord = payload.state === 'orphaned'
      ? { version: 1, ghostId: meta.ghostId, metaCreatedAt: meta.createdAt, state: 'orphaned', at, name: payload.name }
      : { version: 1, ghostId: meta.ghostId, metaCreatedAt: meta.createdAt, state: 'cleared', at };
    const tmp = path.join(this.tmpDir, `${randomUUID()}.tmp`);
    let fh: fs.promises.FileHandle | null = null;
    let createdTmp = false;
    let renameVerified = false;
    let isTmpChainCurrent: () => Promise<boolean> = async () => true;
    const unlinkOwnTmp = async (): Promise<void> => {
      if (!createdTmp) return;
      if (!(await isTmpChainCurrent())) return;
      await fs.promises.unlink(tmp).catch(() => {});
    };
    try {
      isTmpChainCurrent = await captureWin32RetryAnchors(toRetryAnchorChain(this.root, tmp));
      await checkCurrent();
      fh = await fs.promises.open(tmp, 'wx', 0o600);
      createdTmp = true;
      await checkCurrent();
      await fh.writeFile(Buffer.from(JSON.stringify(record, null, 2), 'utf8'));
      await checkCurrent();
      await fh.sync();
      const openedStat = await fh.stat({ bigint: true });
      await fh.close();
      fh = null;
      await checkCurrent();
      await withWin32TransientRetry(async () => {
        await checkCurrent();
        await fs.promises.rename(tmp, stateFile);
      }, {
        assertCurrent: async () => {
          await checkCurrent();
          return true;
        },
        sourcePath: tmp,
        anchorPaths: toRetryAnchorChain(this.root, tmp, stateFile),
      });
      const after = await this.lstatTargetBigInt(stateFile);
      if (!after || !after.isFile() || after.dev !== openedStat.dev || after.ino !== openedStat.ino) {
        return fail('INTERNAL', '写入就位校验失败(orphan state identity 不一致)');
      }
      renameVerified = true;
      this.meta = payload.state === 'orphaned'
        ? { version: meta.version, ghostId: meta.ghostId, createdAt: meta.createdAt, orphaned: { at, name: payload.name } }
        : { version: meta.version, ghostId: meta.ghostId, createdAt: meta.createdAt };
      return null;
    } finally {
      if (fh) await fh.close().catch(() => {});
      if (!renameVerified) await unlinkOwnTmp();
    }
  }

  async clearOrphaned(): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      if (!this.meta) return fail('INTERNAL', 'meta 未初始化');
      const meta = this.meta;
      try {
        await this.assertOrphanStateCurrent();
        const read = await readBoundedSettingsFileStrict(this.metaFile, LIBRARY_META_MAX_BYTES);
        await this.assertOrphanStateCurrent();
        const disk = read.kind === 'ok' ? parseLibraryMeta(read.text) : null;
        if (read.kind === 'ok' && !disk) return fail('LIBRARY_UNAVAILABLE', 'Library meta 损坏，无法清除孤立标记');
        if (!disk || disk.ghostId !== meta.ghostId || disk.createdAt !== meta.createdAt) {
          this.meta = { version: meta.version, ghostId: meta.ghostId, createdAt: meta.createdAt };
          return null;
        }
        return await this.writeOrphanStateUnlocked(meta, { state: 'cleared' }, () => this.assertOrphanStateCurrent());
      } catch (err) {
        return this.tmpFailure(err, 'Library orphaned 标记清理失败');
      }
    });
  }

  getMeta(): Readonly<LibraryMeta> | null {
    return this.meta;
  }

  getRootDir(): string {
    return this.root;
  }

  async hashFile(relPath: string): Promise<LibraryResult<{ path: string; bytes: number; sha256: string }>> {
    if (!this.opened) return fail('LIBRARY_UNAVAILABLE', 'Library 未打开(先调用 open)');
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return fail('PATH_INVALID', reason);
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) return resolved;
    const expected = await this.lstatIdentityForRead(resolved.target);
    if (!expected) return fail('NOT_FOUND', `文件不存在:${relPath}`);
    if (!expected.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle: LibraryReadHandle | null = null;
    try {
      handle = await this.openReadHandle(resolved.target, flags);
      const opened = await handle.stat();
      if (!opened.isFile()) return fail('PATH_INVALID', `不是文件:${relPath}`);
      if (!isSameLibraryFileObject(expected, opened)) {
        return fail('INTERNAL', '读取身份校验失败(目标 identity 不一致)');
      }
      const size = Number(opened.size);
      const hash = crypto.createHash('sha256');
      const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
      let pos = 0;
      while (pos < size) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      if (pos !== size) return fail('INTERNAL', '读取不完整');
      return { ok: true as const, path: relPath, bytes: size, sha256: hash.digest('hex') };
    } catch (err) {
      return this.tmpFailure(err, '读取失败(主机 IO 错误)');
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async resolveExistingFile(relPath: string, observeFailure?: (failure: LibraryFailure) => void): Promise<string | null> {
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return null;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) {
      observeFailure?.(resolved);
      return null;
    }
    const st = await this.lstatTarget(resolved.target);
    if (!st || !st.isFile()) return null;
    return resolved.target;
  }

  async resolveDbTarget(relPath: string, observeFailure?: (failure: LibraryFailure) => void): Promise<string | null> {
    const reason = validateLibraryRelPath(relPath, this.limits);
    if (reason) return null;
    const resolved = await this.resolveTarget(relPath);
    if (!('target' in resolved)) {
      observeFailure?.(resolved);
      return null;
    }
    const st = await this.lstatTarget(resolved.target);
    if (st && !st.isFile() && !st.isSymbolicLink()) return null;
    if (!st?.isSymbolicLink()) return resolved.usageTarget;
    const real = await fs.promises.realpath(resolved.target).catch(() => null);
    if (!real || !isInsideDir(resolved.realBase, real)) return null;
    return path.join(this.root, path.relative(resolved.realBase, real));
  }

  setReadonly(reason: string): void {
    this.readonlyReason = reason;
  }

  clearReadonly(): void {
    this.readonlyReason = null;
  }

  getLiveUsageSnapshot(): { usedBytes: number; fileCount: number } | null {
    if (!this.opened || this.effectiveState() !== 'ready' || this.usageNeedsRescan || this.sqliteUsage.size > 0) return null;
    return { usedBytes: this.usage.bytes, fileCount: this.usage.files };
  }

  async readOverviewSnapshot(): Promise<LibraryOverviewSnapshot | null> {
    return this.runSerialized(async () => {
      if (!this.opened || this.invalidated) return null;
      const state = this.effectiveState();
      const reason = this.effectiveReason();
      if (state === 'unavailable') {
        return { meta: this.meta ? { ...this.meta } : null, usage: null, state, reason };
      }
      const live = this.getLiveUsageSnapshot();
      let usage: LibraryOverviewSnapshot['usage'] = live ? { ...live, dirty: false } : null;
      if (!usage) {
        try {
          const snap = await readLibraryUsageSnapshot(this.root);
          if (snap) {
            usage = { usedBytes: snap.bytes, fileCount: snap.files, dirty: snap.checkpoint === 'dirty' };
          }
        } catch {
          usage = null;
        }
      }
      return { meta: this.meta ? { ...this.meta } : null, usage, state, reason };
    });
  }

  async prepareExternalMutation(
    databasePath: string,
    assertCurrent?: LibraryAssertCurrent,
    relPath?: string,
  ): Promise<LibraryFailure | null> {
    return this.runSerialized(async () => {
      const gate = this.requireWritable(false);
      if (gate) return gate;
      const pending: { key: string; target: string; size: number | null }[] = [];
      try {
        this.sqliteUsageIgnoreCase ??= await this.detectUsageCaseAliasing();
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          const target = databasePath + suffix;
          const key = this.usagePathKey(target);
          if (!this.sqliteUsage.has(key)) {
            pending.push({ key, target, size: await this.fileUsageSize(target) });
          }
        }
      } catch (err) {
        return this.tmpFailure(err, '无法读取 SQLite 用量基线');
      }
      const wasDirtyOnDisk = this.usageDirtyOnDisk;
      let databaseBefore: DatabaseFileIdentity;
      try {
        databaseBefore = await readDatabaseFileIdentity(databasePath);
      } catch (err) {
        return this.tmpFailure(err, '无法读取 SQLite 数据库文件身份');
      }
      const anchorTargets = relPath === undefined ? [databasePath] : [databasePath, path.join(this.root, relPath)];
      const checkpoint = await this.prepareUsageMutationUnlocked(assertCurrent, [], anchorTargets);
      if (checkpoint) return checkpoint;
      if (!wasDirtyOnDisk && relPath !== undefined && (await this.resolveDbTarget(relPath)) !== databasePath) {
        return fail('LIBRARY_UNAVAILABLE', 'Library 目录已变更，写入已中止');
      }
      if (!wasDirtyOnDisk) {
        let databaseAfter: DatabaseFileIdentity;
        try {
          databaseAfter = await readDatabaseFileIdentity(databasePath);
        } catch (err) {
          return this.tmpFailure(err, '无法读取 SQLite 数据库文件身份');
        }
        if (!isSameDatabaseFile(databaseBefore, databaseAfter)) {
          return fail('INTERNAL', 'SQLite 数据库文件在等待期间已变更，已中止');
        }
      }
      for (const { key, target, size } of pending) this.sqliteUsage.set(key, { target, size });
      return null;
    });
  }

  private async rescanUsageUnlocked() {
    const scanned = await this.scanUsageUnlocked();
    this.usageTripped = scanned.tripped;
    this.usageScanIncomplete = scanned.incomplete;
    if (!scanned.tripped && !scanned.incomplete) {
      this.usage = { files: scanned.files, bytes: scanned.bytes, updatedAt: this.now(), mutations: 0 };
    }
    return scanned;
  }

  async reconcileUsage(): Promise<LibraryResult<{ files: number; bytes: number; tripped: boolean }>> {
    return this.runSerialized(async () => {
      if (this.invalidated) return fail('LIBRARY_UNAVAILABLE', 'Library 实例已作废');
      try {
        const scanned = await this.rescanUsageUnlocked();
        if (scanned.incomplete) return fail('LIBRARY_UNAVAILABLE', 'Library 用量扫描不完整');
        if (!scanned.tripped) {
          const checkpoint = await this.prepareUsageMutationUnlocked();
          if (checkpoint) return checkpoint;
          if ((await this.persistUsageUnlocked('dirty', false)) !== 'ok') this.deps.log?.warn('library usage persist failed', {});
        }
        return { ok: true as const, files: scanned.files, bytes: scanned.bytes, tripped: scanned.tripped };
      } catch (err) {
        return this.tmpFailure(err, 'Library 用量扫描失败');
      }
    });
  }

  async invalidateStrict(): Promise<void> {
    this.invalidating = true;
    await this.runSerialized(async () => {
      for (const stream of this.streams.values()) {
        if (!await stream.isChainCurrent()) throw new Error('Library upload directory changed');
        const stat = fs.lstatSync(stream.tmpAbs, { bigint: true, throwIfNoEntry: false });
        if (stat) {
          if (!stat.ino || !matchesStagedIdentity(stat, stream.stagedIdentity)) throw new Error('Library upload changed');
          await fs.promises.unlink(stream.tmpAbs);
        }
        this.streams.delete(stream.streamId);
        this.deps.onStreamClosed?.(stream.streamId);
      }
    });
    await this.invalidate();
  }

  async invalidate(checkpointAllowed = true): Promise<void> {
    this.invalidating = true;
    await this.runSerialized(async () => {
      if (this.invalidated) return;
      this.invalidated = true;
      this.verifiedCustomParent = null;
      const canCheckpoint = checkpointAllowed && this.opened && this.state !== 'unavailable' && this.usageChanged
        && !this.usageTripped && !this.usageScanIncomplete;
      this.state = 'unavailable';
      this.unavailableReason = 'io';
      for (const stream of Array.from(this.streams.values())) {
        await this.abortStreamUnlocked(stream.streamId).catch(() => {});
      }
      if (!canCheckpoint) return;
      try {
        if (!(await this.isUsageDirectoryCurrent())) return;
        if (this.usageNeedsRescan) await this.rescanUsageUnlocked();
        else await this.settleSqliteUsageUnlocked();
        if (
          !this.usageTripped
          && !this.usageScanIncomplete
          && (await this.persistUsageUnlocked('clean', true, { allowInvalidating: true })) !== 'ok'
        ) {
          this.deps.log?.warn('library usage checkpoint at close failed', {});
        }
      } catch {
        this.deps.log?.warn('library usage reconcile at close failed', {});
      }
    });
  }
}

export async function statfsFreeBytes(root: string): Promise<number | null> {
  const statfs = (fs.promises as unknown as { statfs?: (p: string) => Promise<{ bsize: number; bavail: number }> }).statfs;
  if (typeof statfs !== 'function') return null;
  try {
    const st = await statfs(root);
    return st.bsize * st.bavail;
  } catch {
    return null;
  }
}
