import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, opendir, realpath, rename, rmdir } from 'node:fs/promises';
import * as path from 'node:path';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import type { GhostLibraryErrorReason } from '../../shared/ghost.js';
import { durableOwnerScopeKey } from './ghostOwnerScope.js';
import { relocateLibraryMetaOwner, syncDirectory } from './libraryBinding.js';

import {
  LibraryVault,
  DEFAULT_LIBRARY_LIMITS,
  LIBRARY_VAULT_LAYOUT,
  type LibraryVaultDeps,
} from './libraryVault.js';
import { captureWin32RetryAnchors } from '../utils/renameWithTransientRetry.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

export type LibraryStagingErrorCode =
  | 'PATH_INVALID'
  | 'TOO_LARGE'
  | 'STAGING_QUOTA'
  | 'STAGING_BUSY'
  | 'DISK_FULL'
  | 'STREAM_INVALID'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'OWNER_CHANGED'
  | 'ACK_MISMATCH'
  | 'LIBRARY_UNAVAILABLE'
  | 'INTERNAL';

export type LibraryStagingFailure = {
  ok: false;
  errorCode: LibraryStagingErrorCode;
  message: string;
  retryable?: boolean;
  reason?: GhostLibraryErrorReason;
};
export type LibraryStagingSuccess<T> = { ok: true } & T;
export type LibraryStagingResult<T> = LibraryStagingSuccess<T> | LibraryStagingFailure;

export interface LibraryStagingLimits {
  maxTaskBytes: number;
  maxTotalBytes: number;
  maxConcurrentWrites: number;
  maxChunkBytes: number;
  reserveBytes: number;
  streamIdleTimeoutMs: number;
  maxRecoveryMetadataBytes: number;
  defaultListLimit: number;
  maxListLimit: number;
}

export const DEFAULT_LIBRARY_STAGING_LIMITS: LibraryStagingLimits = {
  maxTaskBytes: 8 * 1024 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxConcurrentWrites: 4,
  maxChunkBytes: 16 * 1024 * 1024,
  reserveBytes: 1024 * 1024 * 1024,
  streamIdleTimeoutMs: DEFAULT_LIBRARY_LIMITS.streamIdleTimeoutMs,
  maxRecoveryMetadataBytes: 64 * 1024,
  defaultListLimit: 100,
  maxListLimit: 500,
};

export const GHOST_LIBRARY_STAGING_OPS = [
  'staging.begin',
  'staging.chunk',
  'staging.commit',
  'staging.list',
  'staging.read',
  'staging.release',
  'staging.abort',
] as const;
export type GhostLibraryStagingOp = (typeof GHOST_LIBRARY_STAGING_OPS)[number];

export interface LibraryStagingReceipt {
  stagingId: string;
  taskId: string;
  sourceRevision: string;
  sha256: string;
  bytes: number;
  mime: string;
  durable: true;
}

export interface LibraryStagingListItem extends LibraryStagingReceipt {
  recovery: Record<string, unknown>;
}

export type LibraryStagingAck =
  | {
    ok: true;
    path: string;
    sha256: string;
    bytes: number;
    libraryIdentity: string;
    libraryGeneration: number;
  }
  | LibraryStagingFailure;

export interface LibraryStagingDeps {
  rootDir: string;
  ownerScopeKey: string;
  ghostId: string;
  captureOwnerScope(): string | null;
  createVault?(deps: LibraryVaultDeps): LibraryVault;
  getDiskFreeBytes?(root: string): Promise<number | null>;
  log?: LibraryVaultDeps['log'];
  limits?: Partial<LibraryStagingLimits>;
  now?(): number;
}

const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_ID_MAX = 128;
const MIME_MAX = 256;

const fail = (
  errorCode: LibraryStagingErrorCode,
  message: string,
  extra?: { retryable?: boolean; reason?: GhostLibraryErrorReason },
): LibraryStagingFailure => ({
  ok: false,
  errorCode,
  message,
  ...(extra?.retryable !== undefined ? { retryable: extra.retryable } : {}),
  ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
});

export function isGhostLibraryStagingOp(op: string): op is GhostLibraryStagingOp {
  return (GHOST_LIBRARY_STAGING_OPS as readonly string[]).includes(op);
}

function vaultFail(r: {
  errorCode: string;
  message: string;
  retryable?: boolean;
  reason?: GhostLibraryErrorReason;
}): LibraryStagingFailure {
  const code = r.errorCode as LibraryStagingErrorCode;
  const allowed: LibraryStagingErrorCode[] = [
    'PATH_INVALID', 'TOO_LARGE', 'DISK_FULL', 'STREAM_INVALID', 'NOT_FOUND',
    'ALREADY_EXISTS', 'LIBRARY_UNAVAILABLE', 'INTERNAL',
  ];
  return fail(allowed.includes(code) ? code : 'INTERNAL', r.message, {
    retryable: r.retryable,
    reason: r.reason,
  });
}

function parseBoundedString(value: unknown, field: string, max: number): string | LibraryStagingFailure {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    return fail('PATH_INVALID', `${field} 必须是 1..${max} 字符`);
  }
  return value;
}

function parseSha256(value: unknown): string | LibraryStagingFailure {
  if (typeof value !== 'string' || !HEX64.test(value)) return fail('PATH_INVALID', 'sha256 必须是 64 位小写十六进制');
  return value;
}

function parseStagingId(value: unknown): string | LibraryStagingFailure {
  if (typeof value !== 'string' || !UUID.test(value)) return fail('PATH_INVALID', 'stagingId 必须是 UUID');
  return value;
}

function parseRecovery(value: unknown, maxBytes: number): LibraryStagingResult<{ recovery: Record<string, unknown> }> {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail('PATH_INVALID', 'recovery 必须是 JSON 对象');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return fail('PATH_INVALID', 'recovery 不是合法 JSON');
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    return fail('TOO_LARGE', `recovery 超上限(${maxBytes} 字节)`);
  }
  return { ok: true, recovery: JSON.parse(serialized) as Record<string, unknown> };
}

function decodeStrictBase64(content: unknown, maxBytes: number): Buffer | LibraryStagingFailure {
  if (typeof content !== 'string') return fail('PATH_INVALID', 'content 必须是 base64 字符串');
  const compact = content.replace(/[\r\n]/g, '');
  if (compact.length === 0) return Buffer.alloc(0);
  const maxChars = Math.floor((maxBytes * 4) / 3) + 8;
  if (compact.length > maxChars) return fail('TOO_LARGE', `单块超上限(${maxBytes} 字节)`);
  if (compact.length % 4 !== 0) return fail('PATH_INVALID', 'content 不是合法 base64');
  if (!isStrictBase64Chars(compact)) return fail('PATH_INVALID', 'content 不是合法 base64');
  const decoded = Buffer.from(compact, 'base64');
  if (decoded.toString('base64') !== compact) return fail('PATH_INVALID', 'content 不是合法 base64');
  if (decoded.byteLength > maxBytes) return fail('TOO_LARGE', `单块超上限(${maxBytes} 字节)`);
  return decoded;
}

function taskKey(taskId: string, sourceRevision: string): string {
  return `${taskId}\0${sourceRevision}`;
}

function sameRecovery(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function blobPath(id: string): string {
  return `tasks/${id}/blob.bin`;
}
function intentPath(id: string): string {
  return `tasks/${id}/intent.json`;
}
function manifestPath(id: string): string {
  return `tasks/${id}/manifest.json`;
}
function tombstonePath(id: string): string {
  return `tasks/${id}/tombstone.json`;
}

interface UploadRecord {
  stagingId: string;
  streamId: string;
  taskId: string;
  sourceRevision: string;
  totalBytes: number;
  sha256Declared: string;
  mime: string;
  recovery: Record<string, unknown>;
  nextSeq: number;
  lastChunk: Buffer | null;
  lastAt: number;
  written: number;
  commitPending: boolean;
}

interface DurableRecord {
  stagingId: string;
  taskId: string;
  sourceRevision: string;
  sha256: string;
  bytes: number;
  mime: string;
  recovery: Record<string, unknown>;
}

interface TaskIdentity {
  stagingId: string;
  ghostId: string;
  ownerScopeKey: string;
  taskId: string;
  sourceRevision: string;
  sha256: string;
  bytes: number;
  mime: string;
  recovery: Record<string, unknown>;
}

interface DurableManifest extends TaskIdentity {
  version: 1;
  durable: true;
}

interface IntentMarker extends TaskIdentity {
  version: 1;
  intent: true;
}

function receiptOf(record: DurableRecord): LibraryStagingReceipt {
  return {
    stagingId: record.stagingId,
    taskId: record.taskId,
    sourceRevision: record.sourceRevision,
    sha256: record.sha256,
    bytes: record.bytes,
    mime: record.mime,
    durable: true,
  };
}

function sameDurableOwner(persisted: unknown, live: string): boolean {
  return typeof persisted === 'string' && durableOwnerScopeKey(persisted) === durableOwnerScopeKey(live);
}

function parseTaskIdentity(
  parsed: Record<string, unknown>,
  stagingId: string,
  ghostId: string,
  ownerScopeKey: string,
  kind: 'manifest' | 'intent',
): TaskIdentity | LibraryStagingFailure {
  const label = kind === 'manifest' ? 'staging manifest' : 'staging intent';
  if (
    parsed.stagingId !== stagingId
    || parsed.ghostId !== ghostId
    || !sameDurableOwner(parsed.ownerScopeKey, ownerScopeKey)
    || typeof parsed.taskId !== 'string' || parsed.taskId.length === 0 || parsed.taskId.length > TASK_ID_MAX
    || typeof parsed.sourceRevision !== 'string' || parsed.sourceRevision.length === 0 || parsed.sourceRevision.length > TASK_ID_MAX
    || typeof parsed.sha256 !== 'string' || !HEX64.test(parsed.sha256)
    || typeof parsed.bytes !== 'number' || !Number.isInteger(parsed.bytes) || parsed.bytes < 0
    || typeof parsed.mime !== 'string' || parsed.mime.length === 0 || parsed.mime.length > MIME_MAX
    || typeof parsed.recovery !== 'object' || parsed.recovery === null || Array.isArray(parsed.recovery)
  ) {
    return fail('LIBRARY_UNAVAILABLE', `${label} 字段非法`);
  }
  return {
    stagingId,
    ghostId,
    ownerScopeKey,
    taskId: parsed.taskId,
    sourceRevision: parsed.sourceRevision,
    sha256: parsed.sha256,
    bytes: parsed.bytes,
    mime: parsed.mime,
    recovery: parsed.recovery as Record<string, unknown>,
  };
}

function parseJsonObject(raw: string, label: string): { ok: true; value: Record<string, unknown> } | LibraryStagingFailure {
  if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) return fail('LIBRARY_UNAVAILABLE', `${label} 过大`);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail('LIBRARY_UNAVAILABLE', `${label} 不可读`);
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return fail('LIBRARY_UNAVAILABLE', `${label} 不可读`);
  }
}

function parseManifest(
  raw: string,
  stagingId: string,
  ghostId: string,
  ownerScopeKey: string,
): DurableManifest | LibraryStagingFailure {
  const parsed = parseJsonObject(raw, 'staging manifest');
  if (!parsed.ok) return parsed;
  if (parsed.value.version !== 1 || parsed.value.durable !== true || parsed.value.intent === true) {
    return fail('LIBRARY_UNAVAILABLE', 'staging manifest 字段非法');
  }
  const identity = parseTaskIdentity(parsed.value, stagingId, ghostId, ownerScopeKey, 'manifest');
  if ('errorCode' in identity) return identity;
  return { ...identity, version: 1, durable: true };
}

function parseIntent(
  raw: string,
  stagingId: string,
  ghostId: string,
  ownerScopeKey: string,
): IntentMarker | LibraryStagingFailure {
  const parsed = parseJsonObject(raw, 'staging intent');
  if (!parsed.ok) return parsed;
  if (parsed.value.version !== 1 || parsed.value.intent !== true || parsed.value.durable === true) {
    return fail('LIBRARY_UNAVAILABLE', 'staging intent 字段非法');
  }
  const identity = parseTaskIdentity(parsed.value, stagingId, ghostId, ownerScopeKey, 'intent');
  if ('errorCode' in identity) return identity;
  return { ...identity, version: 1, intent: true };
}

function identityMatches(actual: TaskIdentity, expected: TaskIdentity): boolean {
  return actual.stagingId === expected.stagingId
    && actual.ghostId === expected.ghostId
    && actual.ownerScopeKey === expected.ownerScopeKey
    && actual.taskId === expected.taskId
    && actual.sourceRevision === expected.sourceRevision
    && actual.sha256 === expected.sha256
    && actual.bytes === expected.bytes
    && actual.mime === expected.mime
    && sameRecovery(actual.recovery, expected.recovery);
}

function stagingRelocationRecords(stagingId: string) {
  return [[manifestPath(stagingId), parseManifest], [intentPath(stagingId), parseIntent]] as const;
}

export function stagingRelocationEntryKind(parts: readonly string[]) {
  const [top, id] = parts;
  if (parts.length === 0) return 'directory';
  if (top === LIBRARY_VAULT_LAYOUT.metadata) {
    if (parts.length === 1) return 'directory';
    if (parts.length !== 2) return undefined;
    if (id === LIBRARY_VAULT_LAYOUT.backups) return 'directory';
    if (id === LIBRARY_VAULT_LAYOUT.tmp) return 'tmp';
    if (id === LIBRARY_VAULT_LAYOUT.meta || id === LIBRARY_VAULT_LAYOUT.usage) return 'file';
  }
  if (top !== 'tasks') return undefined;
  if (parts.length === 1) return 'directory';
  if (!id || !UUID.test(id)) return undefined;
  if (parts.length === 2) return 'directory';
  if (parts.length === 3 && [blobPath(id), tombstonePath(id), ...stagingRelocationRecords(id).map(([file]) => file)]
    .includes(parts.join('/'))) return 'file';
  return undefined;
}

function parseStagingRelocationRecord(raw: string, parse: typeof parseManifest | typeof parseIntent,
  stagingId: string, fromId: string, toId: string, ownerScopeKey: string) {
  const parsed = parseJsonObject(raw, 'staging relocation');
  if (!parsed.ok) throw new Error(parsed.message);
  const owner = parsed.value.ghostId;
  if (owner !== fromId && owner !== toId) throw new Error('staging task belongs to a different plugin');
  const task = parse(raw, stagingId, owner, ownerScopeKey);
  if ('errorCode' in task) throw new Error(task.message);
  return { owner, value: parsed.value };
}

export interface LibraryStagingTmpPlan {
  path: string;
  identity: BigIntStats;
  streams: { name: string; identity: BigIntStats }[];
}

function sameStagingEntry(actual: BigIntStats, expected: BigIntStats) {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeNs === expected.birthtimeNs;
}

export async function assertLibraryStagingRelocatable(
  root: string, fromId: string, toId: string, ownerScopeKey: string, assertCurrent: () => void,
): Promise<LibraryStagingTmpPlan | null> {
  const rootStat = await lstat(root, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error('staging relocation root is not a directory');
  const canonicalRoot = await realpath(root);
  const statIfPresent = (entry: string) => lstat(entry, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const assertUnchanged = async (directory: string, expected: typeof rootStat) => {
    const actual = await lstat(directory, { bigint: true });
    if (!actual.isDirectory() || !sameStagingEntry(actual, expected) ||
      actual.mtimeNs !== expected.mtimeNs || actual.ctimeNs !== expected.ctimeNs) {
      throw new Error('staging relocation directory changed');
    }
    assertCurrent();
  };
  const metadata = path.join(root, '.cindy-library');
  const metadataStat = await statIfPresent(metadata);
  let tmpPlan: LibraryStagingTmpPlan | null = null;
  assertCurrent();
  if (metadataStat) {
    if (!metadataStat.isDirectory()) throw new Error('staging metadata path is not a directory');
    const tmp = path.join(metadata, 'tmp');
    const tmpStat = await statIfPresent(tmp);
    assertCurrent();
    if (tmpStat) {
      if (!tmpStat.isDirectory()) throw new Error('staging temporary path is not a directory');
      tmpPlan = { path: tmp, identity: tmpStat, streams: [] };
      for await (const entry of await opendir(tmp)) {
        assertCurrent();
        if (!entry.name.toLowerCase().endsWith('.stream')) throw new Error('staging temporary entry is unproven');
        const streamStat = await lstat(path.join(tmp, entry.name), { bigint: true });
        assertCurrent();
        if (!streamStat.isFile() || streamStat.nlink !== 1n || streamStat.dev !== tmpStat.dev || streamStat.size !== 0n) {
          throw new Error('staging upload stream owner scope is unproven');
        }
        tmpPlan.streams.push({ name: entry.name, identity: streamStat });
      }
      await assertUnchanged(tmp, tmpStat);
    }
    await assertUnchanged(metadata, metadataStat);
  }
  const tasks = path.join(root, 'tasks');
  const tasksStat = await statIfPresent(tasks);
  assertCurrent();
  if (!tasksStat) {
    await assertUnchanged(root, rootStat);
    return tmpPlan;
  }
  if (!tasksStat.isDirectory()) throw new Error('staging tasks path is not a directory');
  for await (const entry of await opendir(tasks)) {
    assertCurrent();
    if (!UUID.test(entry.name)) throw new Error('staging task owner scope is unproven');
    if (!entry.isDirectory()) throw new Error('staging task path is not a directory');
    const taskDir = path.join(tasks, entry.name);
    const taskStat = await lstat(taskDir, { bigint: true });
    if (!taskStat.isDirectory()) throw new Error('staging task path is not a directory');
    let hasScopeEvidence = false;
    for (const [file, parse] of stagingRelocationRecords(entry.name)) {
      const raw = await readBoundedFileNoFollow(path.join(root, file), 256 * 1024, {
        containWithin: canonicalRoot, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      assertCurrent();
      if (raw === undefined) continue;
      if (!raw) throw new Error('staging relocation record could not be verified');
      parseStagingRelocationRecord(raw.toString('utf8'), parse, entry.name, fromId, toId, ownerScopeKey);
      hasScopeEvidence = true;
    }
    if (!hasScopeEvidence) {
      const task = await opendir(taskDir);
      try {
        if (await task.read()) throw new Error('staging task owner scope is unproven');
        assertCurrent();
      } finally { await task.close(); }
    }
    await assertUnchanged(taskDir, taskStat);
  }
  await assertUnchanged(tasks, tasksStat);
  await assertUnchanged(root, rootStat);
  return tmpPlan;
}

export async function detachLibraryStagingTmp(plan: LibraryStagingTmpPlan, quarantine: string | null,
  assertCurrent: () => void): Promise<void> {
  const assertTmp = async () => {
    const named = await lstat(plan.path, { bigint: true });
    if (!named.isDirectory() || !sameStagingEntry(named, plan.identity)) {
      throw new Error('staging temporary directory changed');
    }
    assertCurrent();
  };
  for (const stream of plan.streams) {
    if (!quarantine) throw new Error('staging stream quarantine is unavailable');
    await assertTmp();
    const file = path.join(plan.path, stream.name);
    const named = await lstat(file, { bigint: true });
    if (!named.isFile() || named.nlink !== 1n || !sameStagingEntry(named, stream.identity)) {
      throw new Error('staging temporary stream changed');
    }
    assertCurrent();
    await rename(file, path.join(quarantine, randomUUID() + '.stream'));
  }
  if (quarantine && plan.streams.length) {
    await syncDirectory(quarantine);
    await syncDirectory(plan.path);
  }
  await assertTmp();
  await rmdir(plan.path);
  await syncDirectory(path.dirname(plan.path));
}

export async function relocateLibraryStagingOwner(
  root: string, fromId: string, toId: string, ownerScopeKey: string, assertCurrent: () => void,
): Promise<void> {
  assertCurrent();
  const stat = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  assertCurrent();
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error('staging relocation root is not a directory');
  await relocateLibraryMetaOwner(root, fromId, toId, assertCurrent);
  assertCurrent();
  const vault = new LibraryVault({ rootDir: () => root, ghostId: toId });
  try {
    const opened = await vault.open();
    assertCurrent();
    if (!opened.ok) throw new Error(opened.message);
    let cursor: string | null = null;
    do {
      const page = await vault.list({ path: 'tasks', cursor, strict: true });
      assertCurrent();
      if (!page.ok) {
        if (page.errorCode === 'NOT_FOUND' && cursor === null) break;
        throw new Error(page.message);
      }
      for (const entry of page.entries) {
        const stagingId = entry.path.slice('tasks/'.length);
        if (entry.kind !== 'dir' || !UUID.test(stagingId)) continue;
        for (const [file, parse] of stagingRelocationRecords(stagingId)) {
          const raw = await vault.read({ path: file, encoding: 'utf8' });
          assertCurrent();
          if (!raw.ok) {
            if (raw.errorCode === 'NOT_FOUND') continue;
            throw new Error(raw.message);
          }
          const { owner, value } = parseStagingRelocationRecord(raw.content, parse, stagingId, fromId, toId, ownerScopeKey);
          if (owner === toId) continue;
          const written = await vault.write({ path: file, content: JSON.stringify({ ...value, ghostId: toId }) });
          assertCurrent();
          if (!written.ok) throw new Error(written.message);
        }
      }
      cursor = page.hasMore ? page.nextCursor : null;
    } while (cursor !== null);
  } finally {
    await vault.invalidate();
  }
}

export class LibraryStagingStore {
  private readonly limits: LibraryStagingLimits;
  private readonly ownerScopeKey: string;
  private readonly ghostId: string;
  private readonly now: () => number;
  private readonly vault: LibraryVault;
  private readonly uploads = new Map<string, UploadRecord>();
  private readonly byTask = new Map<string, string>();
  private durables = new Map<string, DurableRecord>();
  private durableBytes = 0;
  private orphanBlobBytes = 0;
  private closedTmpBytes = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private opened = false;
  private journalReady = false;
  private closedTmpStale = false;

  constructor(private readonly deps: LibraryStagingDeps) {
    this.limits = { ...DEFAULT_LIBRARY_STAGING_LIMITS, ...(deps.limits ?? {}) };
    this.ownerScopeKey = deps.ownerScopeKey;
    this.ghostId = deps.ghostId;
    this.now = deps.now ?? Date.now;
    const capturedRoot = deps.rootDir;
    const createVault = deps.createVault ?? ((vaultDeps: LibraryVaultDeps) => new LibraryVault(vaultDeps));
    this.vault = createVault({
      rootDir: () => capturedRoot,
      ghostId: deps.ghostId,
      getDiskFreeBytes: deps.getDiskFreeBytes,
      log: deps.log,
      limits: {
        writeMaxBytes: this.limits.maxChunkBytes,
        readMaxBytes: this.limits.maxChunkBytes,
        streamMaxTotalBytes: this.limits.maxTaskBytes,
        diskReserveBytes: this.limits.reserveBytes,
        softLimitBytes: this.limits.maxTotalBytes,
      },
      onStreamClosed: (streamId) => {
        for (const [id, upload] of this.uploads) {
          if (upload.streamId !== streamId || upload.commitPending) continue;
          this.uploads.delete(id);
          this.byTask.delete(taskKey(upload.taskId, upload.sourceRevision));
          this.closedTmpStale = true;
        }
      },
    });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private requireOwner(): LibraryStagingFailure | null {
    const live = this.deps.captureOwnerScope();
    if (live === null || live !== this.ownerScopeKey) {
      return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
    }
    return null;
  }

  private async ensureOpen(): Promise<LibraryStagingFailure | null> {
    const opened = await this.vault.open();
    if (!opened.ok) return vaultFail(opened);
    if (opened.state === 'unavailable') {
      return fail('LIBRARY_UNAVAILABLE', `staging 不可用(${opened.reason ?? 'io'})`);
    }
    this.opened = true;
    return null;
  }

  private async listAll(rel: string): Promise<LibraryStagingResult<{ entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number }> }>> {
    const entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number }> = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await this.vault.list({
        path: rel,
        recursive: false,
        cursor,
        limit: DEFAULT_LIBRARY_LIMITS.listPageSize,
        strict: true,
      });
      if (!page.ok) {
        if (page.errorCode === 'NOT_FOUND' && entries.length === 0) {
          return { ok: true, entries: [] };
        }
        return vaultFail(page);
      }
      entries.push(...page.entries.map((item) => ({ path: item.path, kind: item.kind, bytes: item.bytes })));
      if (!page.hasMore || page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return { ok: true, entries };
  }

  private async loadJournal(): Promise<LibraryStagingFailure | null> {
    if (this.journalReady) return null;
    const openFail = await this.ensureOpen();
    if (openFail) return openFail;
    const residue = await this.vault.tmpResidueBytes();
    if (!residue.ok) return vaultFail(residue);
    const listed = await this.listAll('tasks');
    if (!listed.ok) return listed;
    const next = new Map<string, DurableRecord>();
    let durableBytes = 0;
    let orphanBlobBytes = 0;
    for (const entry of listed.entries) {
      if (entry.kind !== 'dir' || !UUID.test(entry.path.slice('tasks/'.length))) continue;
      const stagingId = entry.path.slice('tasks/'.length);
      const inner = await this.listAll(entry.path);
      if (!inner.ok) return inner;
      const names = new Set(inner.entries.map((item) => item.path.split('/').pop()));
      if (names.has('tombstone.json')) {
        const marker = await this.readTombstone(stagingId);
        if (!marker.ok) return marker;
        const cleaned = (await this.finishReleaseUnlocked(stagingId)).failure;
        if (cleaned) {
          return cleaned;
        }
        continue;
      }
      if (names.has('manifest.json')) {
        const recovered = await this.recoverDurableFromDisk(stagingId, names.has('intent.json'));
        if (!recovered.ok) return recovered;
        next.set(stagingId, recovered.record);
        durableBytes += recovered.record.bytes;
        continue;
      }
      if (names.has('intent.json') && names.has('blob.bin')) {
        const recovered = await this.recoverDurableFromIntent(stagingId);
        if (!recovered.ok) return recovered;
        next.set(stagingId, recovered.record);
        durableBytes += recovered.record.bytes;
        continue;
      }
      const blob = inner.entries.find((item) => item.path.endsWith('/blob.bin') && item.kind === 'file');
      if (blob) orphanBlobBytes += blob.bytes;
    }
    this.durables = next;
    this.durableBytes = durableBytes;
    this.orphanBlobBytes = orphanBlobBytes;
    this.closedTmpBytes = residue.bytes;
    for (const record of next.values()) {
      this.byTask.set(taskKey(record.taskId, record.sourceRevision), record.stagingId);
    }
    for (const upload of this.uploads.values()) {
      this.byTask.set(taskKey(upload.taskId, upload.sourceRevision), upload.stagingId);
    }
    this.journalReady = true;
    return null;
  }

  private trackedUploadBytes(): number {
    let total = 0;
    for (const upload of this.uploads.values()) total += upload.totalBytes;
    return total;
  }

  private quotaBytes(): number {
    return this.durableBytes
      + this.orphanBlobBytes
      + this.closedTmpBytes
      + this.trackedUploadBytes();
  }

  private async sweepIdleUploadsUnlocked(): Promise<void> {
    const cutoff = this.now() - this.limits.streamIdleTimeoutMs;
    for (const upload of [...this.uploads.values()]) {
      if (upload.commitPending || upload.lastAt >= cutoff) continue;
      await this.vault.writeAbort({ streamId: upload.streamId }).catch(() => {});
      this.uploads.delete(upload.stagingId);
      this.byTask.delete(taskKey(upload.taskId, upload.sourceRevision));
      await this.vault.delete({ path: intentPath(upload.stagingId) }).catch(() => {});
      this.closedTmpStale = true;
    }
  }

  private unwrittenReservationBytes(): number {
    let total = 0;
    for (const upload of this.uploads.values()) {
      if (upload.commitPending) continue;
      total += Math.max(0, upload.totalBytes - upload.written);
    }
    return total;
  }

  private async checkDiskReserveUnlocked(extraBytes: number): Promise<LibraryStagingFailure | null> {
    if (!this.deps.getDiskFreeBytes) return null;
    let free: number | null = null;
    try {
      free = await this.deps.getDiskFreeBytes(this.deps.rootDir);
    } catch {
      return null;
    }
    if (free !== null && free - this.unwrittenReservationBytes() - extraBytes < this.limits.reserveBytes) {
      return fail('DISK_FULL', `磁盘剩余空间低于保留水位(${this.limits.reserveBytes} 字节);请清理磁盘或确认归档后释放`);
    }
    return null;
  }

  private async requireReady(): Promise<LibraryStagingFailure | null> {
    const denied = this.requireOwner();
    if (denied) return denied;
    const loaded = await this.loadJournal();
    if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
    if (loaded) return loaded;
    if (this.closedTmpStale) {
      const residue = await this.refreshClosedTmp();
      if (residue) return residue;
      this.closedTmpStale = false;
    }
    return null;
  }

  private async refreshClosedTmp(): Promise<LibraryStagingFailure | null> {
    const residue = await this.vault.tmpResidueBytes();
    if (!residue.ok) return vaultFail(residue);
    this.closedTmpBytes = residue.bytes;
    return null;
  }

  private async fsyncDurablePath(stagingId: string): Promise<LibraryStagingFailure | null> {
    for (const rel of [`tasks/${stagingId}`, 'tasks', ''] as const) {
      const synced = await this.vault.fsyncDir(rel);
      if (!synced.ok) return vaultFail(synced);
      if (process.platform !== 'win32' && synced.fsynced !== true) {
        return fail('INTERNAL', '目录 fsync 失败');
      }
    }
    const ancestors = await this.vault.fsyncCreatedAncestors();
    if (!ancestors.ok) return vaultFail(ancestors);
    if (process.platform !== 'win32' && ancestors.fsynced !== true) {
      return fail('INTERNAL', '根目录项 fsync 失败');
    }
    return null;
  }

  private async readTombstone(stagingId: string): Promise<LibraryStagingResult<{ stagingId: string }>> {
    const raw = await this.vault.read({ path: tombstonePath(stagingId), encoding: 'utf8' });
    if (!raw.ok) {
      return raw.errorCode === 'NOT_FOUND'
        ? fail('NOT_FOUND', 'stagingId 无效')
        : fail('LIBRARY_UNAVAILABLE', 'staging tombstone 不可读');
    }
    let parsed: { version?: unknown; stagingId?: unknown; released?: unknown };
    try {
      parsed = JSON.parse(raw.content) as { version?: unknown; stagingId?: unknown; released?: unknown };
    } catch {
      return fail('LIBRARY_UNAVAILABLE', 'staging tombstone 不可读');
    }
    if (parsed.version !== 1 || parsed.stagingId !== stagingId || parsed.released !== true) {
      return fail('LIBRARY_UNAVAILABLE', 'staging tombstone 字段非法');
    }
    return { ok: true, stagingId };
  }

  private findByTask(taskId: string, sourceRevision: string): DurableRecord | UploadRecord | undefined {
    const id = this.byTask.get(taskKey(taskId, sourceRevision));
    if (!id) return undefined;
    return this.durables.get(id) ?? this.uploads.get(id);
  }

  private durableFromIdentity(identity: TaskIdentity): DurableRecord {
    return {
      stagingId: identity.stagingId,
      taskId: identity.taskId,
      sourceRevision: identity.sourceRevision,
      sha256: identity.sha256,
      bytes: identity.bytes,
      mime: identity.mime,
      recovery: identity.recovery,
    };
  }

  private expectedIdentity(upload: UploadRecord, hashed: { sha256: string; bytes: number }): TaskIdentity {
    return {
      stagingId: upload.stagingId,
      ghostId: this.ghostId,
      ownerScopeKey: this.ownerScopeKey,
      taskId: upload.taskId,
      sourceRevision: upload.sourceRevision,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
      mime: upload.mime,
      recovery: upload.recovery,
    };
  }

  private async hashMatchesIdentity(identity: TaskIdentity): Promise<LibraryStagingResult<{ record: DurableRecord }>> {
    const hashed = await this.vault.hashFile(blobPath(identity.stagingId));
    if (!hashed.ok) return fail('LIBRARY_UNAVAILABLE', 'staging 原件缺失或不可读');
    if (hashed.sha256 !== identity.sha256 || hashed.bytes !== identity.bytes) {
      return fail('LIBRARY_UNAVAILABLE', 'staging 原件与声明身份不一致');
    }
    return { ok: true, record: this.durableFromIdentity(identity) };
  }

  private async recoverDurableFromDisk(
    stagingId: string,
    hasIntent: boolean,
  ): Promise<LibraryStagingResult<{ record: DurableRecord }>> {
    const raw = await this.vault.read({ path: manifestPath(stagingId), encoding: 'utf8' });
    if (!raw.ok) return fail('LIBRARY_UNAVAILABLE', 'staging manifest 不可读');
    const parsed = parseManifest(raw.content, stagingId, this.ghostId, this.ownerScopeKey);
    if ('errorCode' in parsed) return parsed;
    if (hasIntent) {
      const intentRaw = await this.vault.read({ path: intentPath(stagingId), encoding: 'utf8' });
      if (!intentRaw.ok) return fail('LIBRARY_UNAVAILABLE', 'staging intent 不可读');
      const intent = parseIntent(intentRaw.content, stagingId, this.ghostId, this.ownerScopeKey);
      if ('errorCode' in intent) return intent;
      if (!identityMatches(parsed, intent)) {
        return fail('LIBRARY_UNAVAILABLE', 'staging intent 与 manifest 冲突');
      }
    }
    return this.hashMatchesIdentity(parsed);
  }

  private async recoverDurableFromIntent(stagingId: string): Promise<LibraryStagingResult<{ record: DurableRecord }>> {
    const raw = await this.vault.read({ path: intentPath(stagingId), encoding: 'utf8' });
    if (!raw.ok) return fail('LIBRARY_UNAVAILABLE', 'staging intent 不可读');
    const intent = parseIntent(raw.content, stagingId, this.ghostId, this.ownerScopeKey);
    if ('errorCode' in intent) return intent;
    const matched = await this.hashMatchesIdentity(intent);
    if (!matched.ok) return matched;
    const promoted = await this.writeManifestUnlocked(intent);
    if (promoted) return promoted;
    return { ok: true, record: matched.record };
  }

  private async writeIntentUnlocked(identity: TaskIdentity): Promise<LibraryStagingFailure | null> {
    const marker: IntentMarker = { ...identity, version: 1, intent: true };
    const written = await this.vault.write({
      path: intentPath(identity.stagingId),
      content: JSON.stringify(marker),
      ifNotExists: true,
    });
    if (!written.ok && written.errorCode !== 'ALREADY_EXISTS') return vaultFail(written);
    if (!written.ok) {
      const raw = await this.vault.read({ path: intentPath(identity.stagingId), encoding: 'utf8' });
      if (!raw.ok) return fail('LIBRARY_UNAVAILABLE', 'staging intent 不可读');
      const existing = parseIntent(raw.content, identity.stagingId, this.ghostId, this.ownerScopeKey);
      if ('errorCode' in existing) return existing;
      if (!identityMatches(existing, identity)) {
        return fail('ALREADY_EXISTS', 'staging intent 与当前任务身份冲突');
      }
    }
    const synced = await this.fsyncDurablePath(identity.stagingId);
    if (synced) {
      const deleted = await this.vault.delete({ path: intentPath(identity.stagingId) });
      if (!deleted.ok && deleted.errorCode !== 'NOT_FOUND') return vaultFail(deleted);
      return synced;
    }
    return null;
  }

  private async writeManifestUnlocked(identity: TaskIdentity): Promise<LibraryStagingFailure | null> {
    const manifest: DurableManifest = { ...identity, version: 1, durable: true };
    const written = await this.vault.write({
      path: manifestPath(identity.stagingId),
      content: JSON.stringify(manifest),
      ifNotExists: true,
    });
    if (!written.ok && written.errorCode !== 'ALREADY_EXISTS') return vaultFail(written);
    let created = written.ok;
    if (!written.ok) {
      const adopted = await this.adoptExistingManifest(identity);
      if (adopted.error) return adopted.error;
      created = false;
    }
    const journalSync = await this.fsyncDurablePath(identity.stagingId);
    if (journalSync) {
      if (created) {
        const deleted = await this.vault.delete({ path: manifestPath(identity.stagingId) });
        if (!deleted.ok && deleted.errorCode !== 'NOT_FOUND') return vaultFail(deleted);
      }
      return journalSync;
    }
    return null;
  }

  private async adoptExistingManifest(
    expected: TaskIdentity,
  ): Promise<{ error: LibraryStagingFailure | null }> {
    const raw = await this.vault.read({ path: manifestPath(expected.stagingId), encoding: 'utf8' });
    if (!raw.ok) return { error: fail('LIBRARY_UNAVAILABLE', 'staging manifest 不可读') };
    const parsed = parseManifest(raw.content, expected.stagingId, this.ghostId, this.ownerScopeKey);
    if ('errorCode' in parsed) return { error: parsed };
    if (!identityMatches(parsed, expected)) {
      return { error: fail('ALREADY_EXISTS', '已有 manifest 与当前任务身份冲突') };
    }
    return { error: null };
  }

  private captureTaskChain(stagingId: string): Promise<() => Promise<boolean>> {
    return captureWin32RetryAnchors([
      this.deps.rootDir,
      path.join(this.deps.rootDir, 'tasks'),
      path.join(this.deps.rootDir, 'tasks', stagingId),
    ]);
  }

  private async finishReleaseUnlocked(
    stagingId: string,
    confirmLibrary?: () => Promise<LibraryStagingFailure | null>,
    anchoredChain?: () => Promise<boolean>,
  ): Promise<{ failure: LibraryStagingFailure | null; libraryUnconfirmed: boolean }> {
    const isTaskChainCurrent = anchoredChain ?? await this.captureTaskChain(stagingId);
    if (!(await isTaskChainCurrent())) {
      return { failure: fail('LIBRARY_UNAVAILABLE', 'staging 目录在等待期间已变更，已停止清理'), libraryUnconfirmed: false };
    }
    const confirmState: { failure: LibraryStagingFailure | null } = { failure: null };
    const blob = await this.vault.delete({
      path: blobPath(stagingId),
      ...(confirmLibrary
        ? {
          assertCurrent: async () => {
            try {
              confirmState.failure = await confirmLibrary();
            } catch {
              confirmState.failure = fail('ACK_MISMATCH', 'Library 正本无法确认,原件已保留');
            }
            return confirmState.failure === null;
          },
        }
        : {}),
    });
    if (confirmState.failure && !blob.ok) return { failure: confirmState.failure, libraryUnconfirmed: true };
    return {
      failure: await this.finishReleaseMetadataUnlocked(stagingId, blob, isTaskChainCurrent),
      libraryUnconfirmed: false,
    };
  }

  private async finishReleaseMetadataUnlocked(
    stagingId: string,
    blob: Awaited<ReturnType<LibraryVault['delete']>>,
    isTaskChainCurrent: () => Promise<boolean>,
  ): Promise<LibraryStagingFailure | null> {
    if (!blob.ok && blob.errorCode !== 'NOT_FOUND') return vaultFail(blob);
    const chainChanged = () => fail('LIBRARY_UNAVAILABLE', 'staging 目录在等待期间已变更，已停止清理');
    if (!(await isTaskChainCurrent())) return chainChanged();
    const manifest = await this.vault.delete({ path: manifestPath(stagingId) });
    if (!manifest.ok && manifest.errorCode !== 'NOT_FOUND') return vaultFail(manifest);
    if (!(await isTaskChainCurrent())) return chainChanged();
    const intent = await this.vault.delete({ path: intentPath(stagingId) });
    if (!intent.ok && intent.errorCode !== 'NOT_FOUND') return vaultFail(intent);
    if (!(await isTaskChainCurrent())) return chainChanged();
    await this.vault.delete({ path: tombstonePath(stagingId) }).catch(() => {});
    return null;
  }

  async begin(req: {
    ghostId: string;
    taskId: unknown;
    sourceRevision: unknown;
    totalBytes: unknown;
    sha256: unknown;
    mime: unknown;
    recovery: unknown;
  }): Promise<LibraryStagingResult<{ stagingId: string }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const taskId = parseBoundedString(req.taskId, 'taskId', TASK_ID_MAX);
      if (typeof taskId !== 'string') return taskId;
      const sourceRevision = parseBoundedString(req.sourceRevision, 'sourceRevision', TASK_ID_MAX);
      if (typeof sourceRevision !== 'string') return sourceRevision;
      const mime = parseBoundedString(req.mime, 'mime', MIME_MAX);
      if (typeof mime !== 'string') return mime;
      const sha256 = parseSha256(req.sha256);
      if (typeof sha256 !== 'string') return sha256;
      if (typeof req.totalBytes !== 'number' || !Number.isInteger(req.totalBytes) || req.totalBytes < 0) {
        return fail('PATH_INVALID', 'totalBytes 必须是非负整数');
      }
      if (req.totalBytes > this.limits.maxTaskBytes) {
        return fail('TOO_LARGE', `分块流总大小超上限(${this.limits.maxTaskBytes} 字节)`);
      }
      const parsedRecovery = parseRecovery(req.recovery, this.limits.maxRecoveryMetadataBytes);
      if (!parsedRecovery.ok) return parsedRecovery;
      const existing = this.findByTask(taskId, sourceRevision);
      if (existing) {
        const same = 'durable' in existing === false
          && 'streamId' in existing
          && existing.mime === mime
          && existing.totalBytes === req.totalBytes
          && existing.sha256Declared === sha256
          && sameRecovery(existing.recovery, parsedRecovery.recovery);
        const sameDurable = this.durables.get((existing as DurableRecord).stagingId)
          && (existing as DurableRecord).mime === mime
          && (existing as DurableRecord).bytes === req.totalBytes
          && (existing as DurableRecord).sha256 === sha256
          && sameRecovery((existing as DurableRecord).recovery, parsedRecovery.recovery);
        if (same || sameDurable) {
          if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
          return { ok: true as const, stagingId: existing.stagingId };
        }
        return fail('ALREADY_EXISTS', '同一 task/revision 已有不同元数据的原件');
      }
      await this.sweepIdleUploadsUnlocked();
      if (this.closedTmpStale) {
        const residue = await this.refreshClosedTmp();
        if (residue) return residue;
        this.closedTmpStale = false;
      }
      if (this.uploads.size >= this.limits.maxConcurrentWrites) {
        return fail('STAGING_BUSY', '并发上传已达上限,请稍后重试');
      }
      if (this.quotaBytes() + req.totalBytes > this.limits.maxTotalBytes) {
        return fail('STAGING_QUOTA', 'staging 总容量不足,请在确认归档后释放再试');
      }
      const disk = await this.checkDiskReserveUnlocked(req.totalBytes);
      if (disk) return disk;
      const stagingId = randomUUID();
      const identity: TaskIdentity = {
        stagingId,
        ghostId: this.ghostId,
        ownerScopeKey: this.ownerScopeKey,
        taskId,
        sourceRevision,
        sha256,
        bytes: req.totalBytes,
        mime,
        recovery: parsedRecovery.recovery,
      };
      const intentFail = await this.writeIntentUnlocked(identity);
      if (intentFail) return intentFail;
      if (this.requireOwner()) {
        await this.vault.delete({ path: intentPath(stagingId) }).catch(() => {});
        return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      }
      const begin = await this.vault.writeBegin({
        path: blobPath(stagingId),
        totalBytes: req.totalBytes,
        sha256,
      });
      if (this.requireOwner()) {
        if (begin.ok) await this.vault.writeAbort({ streamId: begin.streamId }).catch(() => {});
        return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      }
      if (!begin.ok) {
        await this.vault.delete({ path: intentPath(stagingId) }).catch(() => {});
        return vaultFail(begin);
      }
      this.uploads.set(stagingId, {
        stagingId,
        streamId: begin.streamId,
        taskId,
        sourceRevision,
        totalBytes: req.totalBytes,
        sha256Declared: sha256,
        mime,
        recovery: parsedRecovery.recovery,
        nextSeq: 1,
        lastChunk: null,
        lastAt: this.now(),
        written: 0,
        commitPending: false,
      });
      this.byTask.set(taskKey(taskId, sourceRevision), stagingId);
      return { ok: true as const, stagingId };
    });
  }

  async chunk(req: {
    ghostId: string;
    stagingId: unknown;
    seq: unknown;
    content: unknown;
    encoding?: unknown;
  }): Promise<LibraryStagingResult<{ accepted: number }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const stagingId = parseStagingId(req.stagingId);
      if (typeof stagingId !== 'string') return stagingId;
      if (req.encoding !== undefined && req.encoding !== 'base64') {
        return fail('PATH_INVALID', 'encoding 只支持 "base64"');
      }
      const upload = this.uploads.get(stagingId);
      if (!upload) {
        if (this.durables.has(stagingId)) return fail('STREAM_INVALID', '已提交的原件不能再写分块');
        return fail('NOT_FOUND', 'stagingId 无效');
      }
      if (typeof req.seq !== 'number' || !Number.isInteger(req.seq) || req.seq < 1) {
        return fail('STREAM_INVALID', 'seq 必须从 1 起连续');
      }
      const decoded = decodeStrictBase64(req.content, this.limits.maxChunkBytes);
      if (!Buffer.isBuffer(decoded)) return decoded;
      if (req.seq === upload.nextSeq - 1 && upload.lastChunk && upload.lastChunk.equals(decoded)) {
        if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
        return { ok: true as const, accepted: decoded.byteLength };
      }
      const chunk = await this.vault.writeChunk({
        streamId: upload.streamId,
        seq: req.seq,
        content: decoded.toString('base64'),
        encoding: 'base64',
      });
      if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      if (!chunk.ok) return vaultFail(chunk);
      upload.nextSeq = req.seq + 1;
      upload.lastChunk = decoded;
      upload.lastAt = this.now();
      upload.written += decoded.byteLength;
      return { ok: true as const, accepted: chunk.accepted };
    });
  }

  async commit(req: { ghostId: string; stagingId: unknown }): Promise<LibraryStagingResult<LibraryStagingReceipt>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const stagingId = parseStagingId(req.stagingId);
      if (typeof stagingId !== 'string') return stagingId;
      const durable = this.durables.get(stagingId);
      if (durable) {
        if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
        return { ok: true as const, ...receiptOf(durable) };
      }
      const upload = this.uploads.get(stagingId);
      if (!upload) return fail('NOT_FOUND', 'stagingId 无效');
      if (!upload.commitPending) {
        upload.commitPending = true;
        const committed = await this.vault.writeCommit({ streamId: upload.streamId });
        if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
        if (!committed.ok) {
          if (committed.retryable === true) {
            upload.commitPending = false;
            upload.lastAt = this.now();
            return vaultFail(committed);
          }
          await this.vault.writeAbort({ streamId: upload.streamId }).catch(() => {});
          this.uploads.delete(stagingId);
          this.byTask.delete(taskKey(upload.taskId, upload.sourceRevision));
          const residue = await this.refreshClosedTmp();
          const leftover = await this.vault.stat({ path: blobPath(stagingId) });
          if (leftover.ok && leftover.kind === 'file') this.orphanBlobBytes += leftover.bytes;
          if (residue) return residue;
          return vaultFail(committed);
        }
      }
      const hashed = await this.vault.hashFile(blobPath(stagingId));
      if (!hashed.ok || hashed.sha256 !== upload.sha256Declared || hashed.bytes !== upload.totalBytes) {
        return fail('STREAM_INVALID', 'sha256 校验失败(声明值与实际字节不一致)');
      }
      const blobSync = await this.fsyncDurablePath(stagingId);
      if (blobSync) return blobSync;
      const identity = this.expectedIdentity(upload, hashed);
      const written = await this.writeManifestUnlocked(identity);
      if (written) return written;
      const record = this.durableFromIdentity(identity);
      this.uploads.delete(stagingId);
      this.durables.set(stagingId, record);
      this.durableBytes += hashed.bytes;
      if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      return { ok: true as const, ...receiptOf(record) };
    });
  }

  async list(req: {
    ghostId: string;
    cursor?: unknown;
    limit?: unknown;
  }): Promise<LibraryStagingResult<{ items: LibraryStagingListItem[]; hasMore: boolean; nextCursor: string | null }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const limit = req.limit === undefined
        ? this.limits.defaultListLimit
        : (typeof req.limit === 'number' && Number.isInteger(req.limit) && req.limit >= 1 && req.limit <= this.limits.maxListLimit
          ? req.limit
          : null);
      if (limit === null) return fail('PATH_INVALID', `limit 必须是 1..${this.limits.maxListLimit}`);
      if (req.cursor !== undefined && (typeof req.cursor !== 'string' || req.cursor.length === 0)) {
        return fail('PATH_INVALID', 'cursor 必须是非空字符串');
      }
      const committed = [...this.durables.values()].sort((a, b) => a.stagingId.localeCompare(b.stagingId));
      let start = 0;
      if (typeof req.cursor === 'string') {
        const cursor = req.cursor;
        start = committed.findIndex((record) => record.stagingId > cursor);
        if (start < 0) start = committed.length;
      }
      const slice = committed.slice(start, start + limit);
      const hasMore = start + slice.length < committed.length;
      if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      return {
        ok: true as const,
        items: slice.map((record) => ({ ...receiptOf(record), recovery: record.recovery })),
        hasMore,
        nextCursor: hasMore ? slice[slice.length - 1]!.stagingId : null,
      };
    });
  }

  async read(req: {
    ghostId: string;
    stagingId: unknown;
    offset?: unknown;
    length?: unknown;
  }): Promise<LibraryStagingResult<{ stagingId: string; content: string; encoding: 'base64'; bytes: number; sha256: string }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const stagingId = parseStagingId(req.stagingId);
      if (typeof stagingId !== 'string') return stagingId;
      if (!this.durables.has(stagingId)) return fail('NOT_FOUND', 'stagingId 无效');
      const offset = req.offset === undefined ? 0 : req.offset;
      const length = req.length === undefined ? this.limits.maxChunkBytes : req.length;
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        return fail('PATH_INVALID', 'offset 必须是非负整数');
      }
      if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) {
        return fail('PATH_INVALID', 'length 必须是非负整数');
      }
      if (length > this.limits.maxChunkBytes) {
        return fail('TOO_LARGE', `读取长度超上限(${this.limits.maxChunkBytes} 字节)`);
      }
      const read = await this.vault.read({
        path: blobPath(stagingId),
        encoding: 'base64',
        offset,
        length,
      });
      if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      if (!read.ok) return vaultFail(read);
      return {
        ok: true as const,
        stagingId,
        content: read.content,
        encoding: 'base64' as const,
        bytes: read.bytes,
        sha256: read.sha256,
      };
    });
  }

  async abort(req: { ghostId: string; stagingId: unknown }): Promise<LibraryStagingResult<{ aborted: boolean }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const stagingId = parseStagingId(req.stagingId);
      if (typeof stagingId !== 'string') return stagingId;
      const upload = this.uploads.get(stagingId);
      if (!upload) {
        if (this.durables.has(stagingId)) return fail('STREAM_INVALID', '已提交的原件不能 abort');
        return { ok: true as const, aborted: false };
      }
      if (upload.commitPending) {
        return fail('STREAM_INVALID', '已提交的原件不能 abort');
      }
      const aborted = await this.vault.writeAbort({ streamId: upload.streamId });
      this.uploads.delete(stagingId);
      this.byTask.delete(taskKey(upload.taskId, upload.sourceRevision));
      const intentDeleted = await this.vault.delete({ path: intentPath(stagingId) });
      if (!intentDeleted.ok && intentDeleted.errorCode !== 'NOT_FOUND') return vaultFail(intentDeleted);
      const residue = await this.refreshClosedTmp();
      if (this.requireOwner()) return fail('OWNER_CHANGED', '账号已切换,staging 操作已取消');
      if (!aborted.ok) return vaultFail(aborted);
      if (residue) return residue;
      return { ok: true as const, aborted: aborted.aborted };
    });
  }

  async disposeStrict(): Promise<void> {
    await this.runSerialized(async () => {
      await this.vault.invalidateStrict();
      this.uploads.clear();
      this.byTask.clear();
    });
  }

  async dispose(): Promise<void> {
    await this.runSerialized(async () => {
      for (const upload of [...this.uploads.values()]) {
        await this.vault.writeAbort({ streamId: upload.streamId }).catch(() => {});
      }
      this.uploads.clear();
      this.byTask.clear();
      await this.vault.invalidate().catch(() => {});
    });
  }

  async release(req: {
    ghostId: string;
    stagingId: unknown;
    ack: LibraryStagingAck;
    confirmLibrary?: () => LibraryStagingFailure | null | Promise<LibraryStagingFailure | null>;
  }): Promise<LibraryStagingResult<{ stagingId: string; released: boolean }>> {
    return this.runSerialized(async () => {
      const ready = await this.requireReady();
      if (ready) return ready;
      if (req.ghostId !== this.ghostId) return fail('PATH_INVALID', 'ghostId 与当前 staging 根不一致');
      const stagingId = parseStagingId(req.stagingId);
      if (typeof stagingId !== 'string') return stagingId;
      if (req.ack.ok !== true) return req.ack;
      const confirm = async (): Promise<LibraryStagingFailure | null> => {
        const owner = this.requireOwner();
        if (owner) return owner;
        return (await req.confirmLibrary?.()) ?? null;
      };
      let isTaskChainCurrent: (() => Promise<boolean>) | undefined;
      const rollbackTombstone = async (): Promise<LibraryStagingFailure | null> => {
        if (isTaskChainCurrent && !(await isTaskChainCurrent())) {
          return fail('LIBRARY_UNAVAILABLE', 'staging 目录在等待期间已变更，已停止清理');
        }
        const deleted = await this.vault.delete({ path: tombstonePath(stagingId) });
        if (!deleted.ok && deleted.errorCode !== 'NOT_FOUND') return vaultFail(deleted);
        return null;
      };
      const record = this.durables.get(stagingId);
      if (!record) {
        const blocked = await confirm();
        if (blocked) return blocked;
        const tomb = await this.readTombstone(stagingId);
        const blockedAfter = await confirm();
        if (blockedAfter) return blockedAfter;
        if (!tomb.ok) {
          return tomb.errorCode === 'NOT_FOUND'
            ? { ok: true as const, stagingId, released: false }
            : tomb;
        }
        const cleaned = await this.finishReleaseUnlocked(stagingId);
        if (cleaned.failure) return cleaned.failure;
        return { ok: true as const, stagingId, released: false };
      }
      if (req.ack.sha256 !== record.sha256 || req.ack.bytes !== record.bytes) {
        return fail('ACK_MISMATCH', 'Library ACK 与 staging 原件不一致,原件已保留');
      }
      const blocked = await confirm();
      if (blocked) return blocked;
      isTaskChainCurrent = await this.captureTaskChain(stagingId);
      const stone = await this.vault.write({
        path: tombstonePath(stagingId),
        content: JSON.stringify({ version: 1, stagingId, released: true }),
        ifNotExists: true,
      });
      const blockedAfterWrite = await confirm();
      if (blockedAfterWrite) {
        return await rollbackTombstone() ?? blockedAfterWrite;
      }
      if (!stone.ok && stone.errorCode !== 'ALREADY_EXISTS') return vaultFail(stone);
      const markerSync = await this.fsyncDurablePath(stagingId);
      if (markerSync) {
        return await rollbackTombstone() ?? markerSync;
      }
      const blockedAfterSync = await confirm();
      if (blockedAfterSync) {
        return await rollbackTombstone() ?? blockedAfterSync;
      }
      const cleaned = await this.finishReleaseUnlocked(stagingId, confirm, isTaskChainCurrent);
      if (cleaned.libraryUnconfirmed && cleaned.failure) {
        return await rollbackTombstone() ?? cleaned.failure;
      }
      if (cleaned.failure) return cleaned.failure;
      this.durables.delete(stagingId);
      this.byTask.delete(taskKey(record.taskId, record.sourceRevision));
      this.durableBytes = Math.max(0, this.durableBytes - record.bytes);
      return { ok: true as const, stagingId, released: true };
    });
  }
}
