import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { pinDirectory, publishPinnedSibling } from '../utils/pinnedDirectory.js';
import { readBoundedFileNoFollowSyncWithStat } from '../utils/readBoundedFile.js';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { libraryOrphanStateFile, readBoundedSettingsFileStrict, readEffectiveLibraryOrphanedStrict } from './libraryVault.js';

import { isArchiveInstanceKey, isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import {
  isVolumeRootDirectory,
  samePersistedDirectoryAuthorization,
  type LiveDirectoryAuthorization,
  type PersistedDirectoryAuthorization,
} from '../restartStableIdentityCore.js';

export function isLibraryOwnerId(value: unknown): value is string {
  return isPluginInstanceKey(value) || isArchiveInstanceKey(value);
}

export interface DirectoryIdentity {
  dev: number;
  ino: number;
  exact?: [string, string];
  birthtimeNs?: string;
}

function diskIdentity({ dev, ino, birthtimeNs }: fs.BigIntStats): DirectoryIdentity {
  const legacy: DirectoryIdentity = {
    dev: Number(dev),
    ino: Number(ino),
    birthtimeNs: birthtimeNs.toString(),
  };
  if (Number.isSafeInteger(legacy.dev) && Number.isSafeInteger(legacy.ino)) return legacy;
  return { ...legacy, exact: [dev.toString(), ino.toString()] };
}

function toPersistedDirectoryAuthorization(saved: DirectoryIdentity): PersistedDirectoryAuthorization {
  return {
    dev: saved.exact ? saved.exact[0] : saved.dev,
    ino: saved.exact ? saved.exact[1] : saved.ino,
    ...(saved.birthtimeNs !== undefined ? { birthtimeNs: saved.birthtimeNs } : {}),
  };
}

export function matchesPersistedLibraryDirectory(
  live: LiveDirectoryAuthorization | null,
  saved: DirectoryIdentity | null,
): boolean {
  if (!live || !saved) return live === saved;
  return samePersistedDirectoryAuthorization(live, toPersistedDirectoryAuthorization(saved));
}

export function sameLiveLibraryDirectory(
  a: LiveDirectoryAuthorization | null,
  b: LiveDirectoryAuthorization | null,
): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

export async function readLiveDirectoryAuthorization(
  dir: string,
  statOverride?: fs.BigIntStats,
): Promise<LiveDirectoryAuthorization | null> {
  let stat: fs.BigIntStats;
  if (statOverride) {
    stat = statOverride;
  } else {
    try {
      stat = await fs.promises.lstat(dir, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) {
    throw new Error('library relocation directory identity unavailable');
  }
  const parentDir = path.dirname(dir);
  let parentStat: fs.BigIntStats | null = null;
  if (parentDir !== dir) {
    try {
      const candidate = await fs.promises.lstat(parentDir, { bigint: true });
      if (!candidate.isSymbolicLink() && candidate.isDirectory()) {
        parentStat = candidate;
      }
    } catch {
      parentStat = null;
    }
  }
  return {
    dev: stat.dev,
    ino: stat.ino,
    birthtimeNs: stat.birthtimeNs,
    isVolumeRoot: isVolumeRootDirectory(dir, stat, parentStat),
  };
}

export interface LibraryBindingRecord {
  root: string;
  realPathAtGrant: string;
  identity: DirectoryIdentity | null;
  grantedAt: number;
  generation: number;
  libraryReady?: boolean;
}

export interface LibraryBindingFileData {
  version: 1;
  bindings: Record<string, LibraryBindingRecord>;
  pendingRelocation?: LibraryBindingRelocation;
}

interface LibraryBindingRelocation {
  version: 1;
  ownerFile: string;
  fromGhostId: string;
  toGhostId: string;
  record: LibraryBindingRecord;
  rootIdentity: DirectoryIdentity;
  libraryIdentity: DirectoryIdentity | null;
}

async function directoryIdentity(root: string): Promise<DirectoryIdentity | null> {
  try {
    const stat = await fs.promises.lstat(root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) {
      throw new Error('library relocation directory identity unavailable');
    }
    return diskIdentity(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function syncDirectory(root: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = await fs.promises.open(root, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function isDirectoryIdentity(value: unknown, allowZeroInode = false): value is DirectoryIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as { dev?: unknown; ino?: unknown; exact?: unknown; birthtimeNs?: unknown };
  if (typeof identity.dev !== 'number' || !Number.isFinite(identity.dev) ||
      typeof identity.ino !== 'number' || !Number.isFinite(identity.ino) ||
      (identity.ino === 0 && !allowZeroInode)) {
    return false;
  }
  if (identity.exact !== undefined) {
    if (!Array.isArray(identity.exact) || identity.exact.length !== 2 ||
        typeof identity.exact[0] !== 'string' || !/^-?\d+$/.test(identity.exact[0]) ||
        typeof identity.exact[1] !== 'string' || !/^-?\d+$/.test(identity.exact[1])) {
      return false;
    }
  }
  if (identity.birthtimeNs !== undefined) {
    if (typeof identity.birthtimeNs !== 'string' || !/^(0|[1-9][0-9]*)$/.test(identity.birthtimeNs)) {
      return false;
    }
  }
  return true;
}

export function isLibraryBindingRecord(value: unknown): value is LibraryBindingRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<LibraryBindingRecord>;
  return typeof record.root === 'string' && path.isAbsolute(record.root) &&
    typeof record.realPathAtGrant === 'string' && path.isAbsolute(record.realPathAtGrant) &&
    (record.identity === null || isDirectoryIdentity(record.identity, true)) &&
    typeof record.grantedAt === 'number' && Number.isFinite(record.grantedAt) &&
    typeof record.generation === 'number' && Number.isInteger(record.generation) && record.generation >= 1 &&
    (record.libraryReady === undefined || typeof record.libraryReady === 'boolean');
}

const LIBRARY_META_MAX_BYTES = 64 * 1024;

async function readLibraryMeta(root: string, noFollowFlag?: number | null): Promise<Record<string, unknown> | null> {
  const file = path.join(root, '.cindy-library', 'meta.json');
  const read = await readBoundedSettingsFileStrict(file, LIBRARY_META_MAX_BYTES, { noFollowFlag });
  if (read.kind === 'missing') {
    if (!fs.existsSync(root)) return null;
    throw Object.assign(new Error('library meta is unavailable'), { code: 'ENOENT' });
  }
  const meta: unknown = JSON.parse(read.text);
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
      (meta as { version?: unknown }).version !== 1 ||
      typeof (meta as { createdAt?: unknown }).createdAt !== 'number' ||
      typeof (meta as { ghostId?: unknown }).ghostId !== 'string') {
    throw new Error('library meta is invalid');
  }
  return meta as Record<string, unknown>;
}

export async function assertLibraryMetaOwner(root: string, ownerId: string, priorOwner?: string): Promise<void> {
  if (!isLibraryOwnerId(ownerId)) throw new Error('library owner id is invalid');
  const meta = await readLibraryMeta(root);
  if (meta && meta.ghostId !== ownerId && meta.ghostId !== priorOwner) throw new Error('library meta belongs to a different plugin');
}

export function libraryFileStamp(stat: fs.BigIntStats, contents: string | Buffer) {
  return [stat.dev, stat.ino, stat.birthtimeNs, createHash('sha256').update(contents).digest('hex')].join(':');
}

export function assertLibraryFileVersion(file: string, stamp: string) {
  const read = readBoundedFileNoFollowSyncWithStat(file, 8 * 1024 * 1024);
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile() || entry.dev !== read?.stat.dev || entry.ino !== read.stat.ino) throw new Error('Library file replaced');
  if (read.stat.nlink !== 1n || !read.stat.ino || libraryFileStamp(read.stat, read.bytes) !== stamp)
    throw new Error('Library file changed before publication');
}

export async function publishLibraryFile(
  file: string, contents: string, assertCurrent: () => void, beforePublish?: () => Promise<void>,
  expected?: string | null, synchronous = false,
): Promise<string> {
  const dir = path.dirname(file);
  const temporary = file + '.' + randomUUID() + '.tmp';
  assertCurrent();
  const pin = process.platform === 'win32' && beforePublish ? undefined : pinDirectory(dir, dir, { allowChildChanges: true });
  const parent = pin ?? { path: dir, stat: fs.lstatSync(dir, { bigint: true }) };
  const pinned = path.join(parent.path, path.basename(temporary));
  let created: fs.BigIntStats | undefined;
  const ours = (name: string) => {
    if (!created || created.ino === 0n) return false;
    const stat = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() && stat.dev === created.dev && stat.ino === created.ino && stat.birthtimeNs === created.birthtimeNs;
  };
  const check = () => {
    assertCurrent();
    const now = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!now?.isDirectory() || now.dev !== parent.stat.dev || now.ino !== parent.stat.ino)
      throw Object.assign(new Error('Library directory replaced'), { code: 'LIBRARY_META_CHANGED' });
    if (!ours(pinned) || fs.lstatSync(pinned, { bigint: true }).nlink !== 1n) throw new Error('library temporary file changed');
  };
  try {
    const handle = await fs.promises.open(temporary, 'wx', 0o600);
    try {
      created = fs.fstatSync(handle.fd, { bigint: true });
      check();
      await handle.writeFile(contents, 'utf8');
      check();
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforePublish?.();
    check();
    const target = path.join(parent.path, path.basename(file));
    if (expected === null) {
      await publishPinnedSibling(pinned, target, created.ino);
      if (ours(pinned)) fs.unlinkSync(pinned);
    } else {
      if (expected !== undefined) assertLibraryFileVersion(target, expected);
      if (synchronous) fs.renameSync(pinned, target);
      else await fs.promises.rename(temporary, file);
    }
    await syncDirectory(parent.path);
    return libraryFileStamp(created, contents);
  } finally {
    try {
      if (ours(pinned)) fs.unlinkSync(pinned);
      else if (ours(temporary)) fs.unlinkSync(temporary);
    } finally { pin?.close(); }
  }
}

function writeLibraryMetadata(
  file: string, value: Record<string, unknown>, assertCurrent: () => void, assertMetaUnchanged: () => Promise<void>,
) {
  return publishLibraryFile(file, JSON.stringify(value), assertCurrent, assertMetaUnchanged);
}

export async function relocateLibraryMetaOwner(
  root: string, fromId: string, toId: string, assertCurrent: () => void = () => {},
  options: { clearOrphaned?: boolean; noFollowFlag?: number | null } = {},
): Promise<boolean> {
  if (!isLibraryOwnerId(fromId) || !isLibraryOwnerId(toId)) {
    throw new Error('library meta relocate ids are invalid');
  }
  const meta = await readLibraryMeta(root, options.noFollowFlag);
  assertCurrent();
  if (!meta) return false;
  const owner = meta.ghostId as string;
  const metaCreatedAt = meta.createdAt as number;
  const clearRequested = options.clearOrphaned === true;
  if (owner !== fromId && owner !== toId) throw new Error('library meta belongs to a different plugin');
  const metaDir = path.join(root, '.cindy-library');
  const assertMetaUnchanged = async (): Promise<void> => {
    assertCurrent();
    const current = await readLibraryMeta(root, options.noFollowFlag);
    if (!isDeepStrictEqual(current, meta)) {
      throw Object.assign(new Error('library meta changed during relocation'), { code: 'LIBRARY_META_CHANGED' });
    }
  };
  const targetState = libraryOrphanStateFile(metaDir, toId, metaCreatedAt);

  if (owner === toId) {
    if (!clearRequested) return false;
    const current = await readEffectiveLibraryOrphanedStrict(metaDir, {
      ghostId: owner, createdAt: metaCreatedAt, orphaned: meta.orphaned,
    }, { noFollowFlag: options.noFollowFlag });
    assertCurrent();
    if (!current) return false;
    await writeLibraryMetadata(targetState, {
      version: 1, ghostId: toId, metaCreatedAt, state: 'cleared', at: Date.now(),
    }, assertCurrent, assertMetaUnchanged);
    return true;
  }

  const effective = clearRequested
    ? undefined
    : await readEffectiveLibraryOrphanedStrict(metaDir, {
      ghostId: owner, createdAt: metaCreatedAt, orphaned: meta.orphaned,
    }, { noFollowFlag: options.noFollowFlag });
  assertCurrent();
  const next: Record<string, unknown> = { ...meta, ghostId: toId };
  if (clearRequested || !effective) delete next.orphaned;
  else next.orphaned = effective;
  await writeLibraryMetadata(targetState, {
    version: 1,
    ghostId: toId,
    metaCreatedAt,
    ...(!clearRequested && effective
      ? { state: 'orphaned', at: effective.at, name: effective.name }
      : { state: 'cleared', at: Date.now() }),
  }, assertCurrent, assertMetaUnchanged);
  await writeLibraryMetadata(path.join(metaDir, 'meta.json'), next, assertCurrent, assertMetaUnchanged);
  return true;
}

export type LibraryLocationResolution =
  | { kind: 'default'; root: string }
  | { kind: 'custom'; root: string; record: LibraryBindingRecord }
  | { kind: 'custom'; root: null; drift: 'binding-moved' | 'disk-missing'; record: LibraryBindingRecord };

export interface LibraryBindingDeps {
  getFile(): string;
  assertCurrent?(): void;
  getManagedRoots(): string[];
  getDefaultRoot(ghostId: string): string;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  now?(): number;
}

export type LocationValidationFailure = {
  ok: false;
  errorCode: 'PATH_INVALID' | 'LIBRARY_UNAVAILABLE' | 'DISK_FULL';
  message: string;
  reason?: LibraryLocationFailureReason;
};

export const LIBRARY_LOCATION_REASON_KEYS = {
  NO_FILE_IDENTITY: 'settings.ghosts.library.noFileIdentity',
} as const;
export type LibraryLocationFailureReason = keyof typeof LIBRARY_LOCATION_REASON_KEYS;

export function toLibraryValidationMessage(
  failure: Pick<LocationValidationFailure, 'message' | 'reason'>,
  translate: (key: string) => string,
): string {
  return failure.reason ? translate(LIBRARY_LOCATION_REASON_KEYS[failure.reason]) : failure.message;
}

export type LocationValidation =
  | { ok: true; libraryRoot: string; warnings: string[] }
  | LocationValidationFailure;

const CLOUD_SYNC_MARKERS = ['mobile documents', 'dropbox', 'onedrive', 'icloud', 'google drive', 'googledrive'];

function foldCasePath(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

const MAX_CANONICAL_SYMLINK_DEPTH = 40;

async function resolveCanonicalPathInternal(targetPath: string, depth: number): Promise<string> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return path.resolve(targetPath);
    }
  }
  const splitPattern = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  let current: string;
  let remainder: string;
  if (path.isAbsolute(targetPath)) {
    const root = path.parse(targetPath).root;
    current = root;
    remainder = targetPath.slice(root.length);
  } else {
    current = process.cwd();
    remainder = targetPath;
  }
  try {
    current = await fs.promises.realpath(current);
  } catch {
  }
  const segments = remainder.split(splitPattern).filter((seg) => seg.length > 0 && seg !== '.');
  let missing = false;
  for (const segment of segments) {
    if (segment === '..') {
      current = path.dirname(current);
      if (missing) {
        try {
          current = await fs.promises.realpath(current);
          missing = false;
        } catch {
        }
      }
      continue;
    }
    const next = path.join(current, segment);
    if (missing) {
      current = next;
      continue;
    }
    try {
      current = await fs.promises.realpath(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' && depth < MAX_CANONICAL_SYMLINK_DEPTH) {
        try {
          const linkTarget = await fs.promises.readlink(next);
          const resolvedLink = path.isAbsolute(linkTarget)
            ? linkTarget
            : `${current}${current.endsWith(path.sep) ? '' : path.sep}${linkTarget}`;
          current = await resolveCanonicalPathInternal(resolvedLink, depth + 1);
          missing = true;
          try {
            current = await fs.promises.realpath(current);
            missing = false;
          } catch {
          }
          continue;
        } catch {
        }
      }
      current = next;
      missing = true;
    }
  }
  return current;
}

export async function resolveCanonicalPath(targetPath: string): Promise<string> {
  return resolveCanonicalPathInternal(targetPath, 0);
}

function isInsideDir(base: string, target: string): boolean {
  const b = foldCasePath(path.resolve(base));
  const t = foldCasePath(path.resolve(target));
  if (t === b) return true;
  const prefix = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(prefix);
}

export async function isLibraryTargetInsideCurrent(
  currentLibraryRoot: string,
  candidate: string,
  ghostId: string,
): Promise<boolean> {
  const libraryRoot = path.join(candidate, ghostId);
  if (isInsideDir(currentLibraryRoot, candidate) || isInsideDir(currentLibraryRoot, libraryRoot)) {
    return true;
  }
  const [realCurrent, realCandidate, canonicalWriteRoot] = await Promise.all([
    resolveCanonicalPath(currentLibraryRoot),
    resolveCanonicalPath(candidate),
    resolveCanonicalPath(libraryRoot),
  ]);
  const realLibraryRoot = await resolveCanonicalPath(path.join(realCandidate, ghostId));
  return (
    isInsideDir(realCurrent, realCandidate) ||
    isInsideDir(realCurrent, path.join(realCandidate, ghostId)) ||
    isInsideDir(realCurrent, realLibraryRoot) ||
    isInsideDir(realCurrent, canonicalWriteRoot)
  );
}

export async function validateLibraryCandidateLocation(req: {
  candidate: string;
  ghostId: string;
  deps: LibraryBindingDeps;
  getDiskFreeBytes?: (root: string) => Promise<number | null>;
  allowInsideManagedRoot?: boolean;
  currentLibraryRoot?: string;
}): Promise<LocationValidation> {
  const { candidate, ghostId, deps } = req;
  if (typeof candidate !== 'string' || candidate.length === 0 || !path.isAbsolute(candidate)) {
    return { ok: false, errorCode: 'PATH_INVALID', message: '目录必须是绝对路径' };
  }
  if (candidate.startsWith('\\\\')) {
    return { ok: false, errorCode: 'PATH_INVALID', message: '不支持网络位置(UNC);请选择本机目录——SQLite 放在网络盘会损坏' };
  }
  const libraryRoot = path.join(candidate, ghostId);
  if (req.allowInsideManagedRoot !== true) {
    const [realCandidate, canonicalWriteRoot] = await Promise.all([
      resolveCanonicalPath(candidate),
      resolveCanonicalPath(libraryRoot),
    ]);
    const realLibraryRoot = await resolveCanonicalPath(path.join(realCandidate, ghostId));
    for (const managed of deps.getManagedRoots()) {
      const realManaged = await resolveCanonicalPath(managed);
      if (
        isInsideDir(realManaged, realCandidate) ||
        isInsideDir(realManaged, realLibraryRoot) ||
        isInsideDir(realManaged, canonicalWriteRoot) ||
        isInsideDir(managed, libraryRoot)
      ) {
        return { ok: false, errorCode: 'PATH_INVALID', message: '所选目录位于 Cindy 管理的数据区内;请选择其它位置' };
      }
    }
  }
  if (req.currentLibraryRoot && (await isLibraryTargetInsideCurrent(req.currentLibraryRoot, candidate, ghostId))) {
    return { ok: false, errorCode: 'PATH_INVALID', message: '目标位置不能是当前作品库目录或其子目录;请选择作品库以外的文件夹' };
  }
  const warnings: string[] = [];
  const foldedLower = candidate.toLowerCase();
  for (const marker of CLOUD_SYNC_MARKERS) {
    if (foldedLower.includes(marker)) {
      warnings.push('所选目录看起来由云同步服务管理(iCloud/OneDrive/Dropbox 等);数据库文件被云同步改写可能导致损坏,建议改用普通本地目录');
      break;
    }
  }
  let probeIno: bigint;
  try {
    deps.assertCurrent?.();
    await fs.promises.mkdir(candidate, { recursive: true });
    const probe = path.join(candidate, `.cindy-probe-${randomUUID()}`);
    deps.assertCurrent?.();
    const fh = await fs.promises.open(probe, 'wx', 0o600);
    try {
      try {
        const st = await fh.stat({ bigint: true });
        probeIno = st.ino;
      } catch (statErr) {
        await fh.close().catch(() => {});
        throw statErr;
      }
      await fh.close();
    } catch (err) {
      await fs.promises.unlink(probe).catch(() => {});
      throw err;
    }
    await fs.promises.unlink(probe);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'LIBRARY_UNAVAILABLE',
      message: `目录不可写(${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (probeIno === 0n) {
    return {
      ok: false,
      errorCode: 'PATH_INVALID',
      reason: 'NO_FILE_IDENTITY',
      message: '该磁盘不提供文件身份信息，作品库无法在这里可靠读写；请选择本机硬盘上的目录（NTFS / APFS）',
    };
  }
  if (req.getDiskFreeBytes) {
    let free: number | null = null;
    try {
      free = await req.getDiskFreeBytes(candidate);
    } catch {
      free = null;
    }
    if (free !== null && free < 256 * 1024 * 1024) {
      return { ok: false, errorCode: 'DISK_FULL', message: '目标磁盘剩余空间不足(至少 256 MiB)' };
    }
  }
  return { ok: true, libraryRoot, warnings };
}

class RelocationNeedsLock extends Error {}

interface BindingFileAccess {
  file: string;
  lockHeld: boolean;
}

export class LibraryBindingStore {
  private static writeChain: Promise<unknown> = Promise.resolve();

  private readonly originals = new WeakMap<LibraryBindingFileData, string | null>();
  private readonly operation = new AsyncLocalStorage<() => void>();

  constructor(private readonly deps: LibraryBindingDeps) {}

  withWriteGuard<T>(guard: () => void, run: () => Promise<T>): Promise<T> {
    const outer = this.operation.getStore();
    return this.operation.run(() => { outer?.(); guard(); }, run);
  }

  assertLocation(file: string, id: string, defaultRoot: string): void {
    if (file !== this.deps.getFile() || defaultRoot !== this.deps.getDefaultRoot(id))
      throw new Error('Library store location changed');
  }

  readSnapshot(): Promise<LibraryBindingFileData> {
    return this.runSerialized(access => this.readData(access, true, true), false);
  }

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private assertOwnerFile(file: string): void {
    this.operation.getStore()?.();
    this.deps.assertCurrent?.();
    if (file !== this.deps.getFile()) throw new Error('library binding owner changed');
  }

  private async runSerialized<T>(fn: (access: BindingFileAccess) => Promise<T>, mutates = true): Promise<T> {
    const file = this.deps.getFile();
    const assertOwner = () => this.assertOwnerFile(file);
    const locked = async (): Promise<T> => {
      assertOwner();
      if (!mutates) {
        try {
          return await fn({ file, lockHeld: false });
        } catch (error) {
          if (!(error instanceof RelocationNeedsLock)) throw error;
        }
        assertOwner();
      }
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      return withCrossProcessLock(`${file}.lock`, {
        label: 'library-binding', waitMs: 12_000, beforeAttempt: assertOwner,
      }, async (lock) => {
        if (!lock.held) throw new Error('library binding file is busy');
        return fn({ file, lockHeld: true });
      });
    };
    const next = LibraryBindingStore.writeChain.then(locked, locked);
    LibraryBindingStore.writeChain = next.catch(() => {});
    return next;
  }

  private async readData({ file, lockHeld }: BindingFileAccess, strict = false, snapshot = false): Promise<LibraryBindingFileData> {
    this.assertOwnerFile(file);
    strict ||= !!this.operation.getStore();
    let data: LibraryBindingFileData;
    let hasRelocation = false;
    const initial = lockHeld ? fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
    if (initial && (!initial.isFile() || !initial.ino || initial.nlink !== 1n)) throw new Error('Invalid binding file');
    let contents: string | undefined;
    try {
      contents = await fs.promises.readFile(file, 'utf8');
      const raw = JSON.parse(contents) as LibraryBindingFileData;
      hasRelocation = typeof raw === 'object' && raw !== null && 'pendingRelocation' in raw;
      if (typeof raw === 'object' && raw !== null && raw.version === 1 &&
          typeof raw.bindings === 'object' && raw.bindings !== null && !Array.isArray(raw.bindings)) {
        data = raw;
      } else {
        throw new Error('malformed');
      }
      if (strict && Object.entries(data.bindings).some(([ghostId, record]) =>
        !isLibraryOwnerId(ghostId) || !isLibraryBindingRecord(record))) {
        throw new Error('library binding record is invalid');
      }
    } catch (err) {
      if (hasRelocation) throw new Error('library relocation journal is invalid');
      if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.deps.log?.warn('library binding file unreadable; falling back to default roots', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      data = { version: 1, bindings: {} };
    }
    this.assertOwnerFile(file);
    if (lockHeld) {
      if (!!initial !== (contents !== undefined)) throw new Error('Binding file changed while reading');
      this.originals.set(data, initial ? libraryFileStamp(initial, contents!) : null);
    }
    if (snapshot) return data;
    if (this.operation.getStore() && data.pendingRelocation !== undefined) throw new Error('Library recovery required');
    if (data.pendingRelocation !== undefined && !lockHeld) throw new RelocationNeedsLock();
    return this.recoverRelocation(data, file);
  }

  private async writeData(data: LibraryBindingFileData, file: string): Promise<void> {
    this.assertOwnerFile(file);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    this.assertOwnerFile(file);
    const expected = this.originals.get(data);
    const stamp = await publishLibraryFile(file, JSON.stringify(data, null, 2), () => this.assertOwnerFile(file),
      undefined, expected, !!this.operation.getStore());
    if (expected !== undefined) this.originals.set(data, stamp);
  }

  private async assertRelocationRoot(
    pending: LibraryBindingRelocation,
    expectedLive?: LiveDirectoryAuthorization | null,
  ): Promise<LiveDirectoryAuthorization> {
    const realRoot = await fs.promises.realpath(pending.record.root);
    const live = await readLiveDirectoryAuthorization(realRoot);
    if (realRoot !== pending.record.realPathAtGrant ||
        !live ||
        !matchesPersistedLibraryDirectory(live, pending.rootIdentity) ||
        (pending.record.identity?.ino && !matchesPersistedLibraryDirectory(live, pending.record.identity)) ||
        (expectedLive !== undefined && !sameLiveLibraryDirectory(live, expectedLive))) {
      throw new Error('library relocation root identity changed');
    }
    return live;
  }

  private async recoverRelocation(data: LibraryBindingFileData, file: string): Promise<LibraryBindingFileData> {
    if (data.pendingRelocation === undefined) return data;
    this.assertOwnerFile(file);
    const pending = data.pendingRelocation;
    if (!pending || pending.version !== 1 || pending.ownerFile !== path.resolve(file) ||
        !isLibraryOwnerId(pending.fromGhostId) || !isLibraryOwnerId(pending.toGhostId) ||
        pending.fromGhostId === pending.toGhostId || !pending.record ||
        typeof pending.record.root !== 'string' || !path.isAbsolute(pending.record.root) ||
        typeof pending.record.realPathAtGrant !== 'string' ||
        !Number.isInteger(pending.record.generation) || pending.record.generation < 1 ||
        !isDirectoryIdentity(pending.rootIdentity) ||
        (pending.libraryIdentity !== null && !isDirectoryIdentity(pending.libraryIdentity))) {
      throw new Error('library relocation journal is invalid');
    }
    const sourceBinding = data.bindings[pending.fromGhostId];
    const targetBinding = data.bindings[pending.toGhostId];
    const beforeCommit = sourceBinding !== undefined && targetBinding === undefined &&
      isDeepStrictEqual(sourceBinding, pending.record);
    const afterCommit = sourceBinding === undefined && targetBinding !== undefined &&
      isDeepStrictEqual(targetBinding, pending.record);
    if (!beforeCommit && !afterCommit) throw new Error('library relocation binding generation changed');
    const verifiedRoot = await this.assertRelocationRoot(pending);
    const fromRoot = path.join(pending.record.realPathAtGrant, pending.fromGhostId);
    const toRoot = path.join(pending.record.realPathAtGrant, pending.toGhostId);
    const sourceLive = await readLiveDirectoryAuthorization(fromRoot);
    const targetLive = await readLiveDirectoryAuthorization(toRoot);
    let expectedTargetLive: LiveDirectoryAuthorization | null = null;
    if (pending.libraryIdentity === null) {
      if (sourceLive !== null || targetLive !== null || pending.record.libraryReady !== false) {
        throw new Error('library relocation directory identity changed');
      }
    } else if (beforeCommit && matchesPersistedLibraryDirectory(sourceLive, pending.libraryIdentity) && targetLive === null) {
      expectedTargetLive = sourceLive;
      this.assertOwnerFile(file);
      await fs.promises.rename(fromRoot, toRoot);
    } else if (sourceLive !== null || !matchesPersistedLibraryDirectory(targetLive, pending.libraryIdentity)) {
      throw new Error('library relocation directory identity changed');
    } else {
      expectedTargetLive = targetLive;
    }
    await syncDirectory(pending.record.realPathAtGrant);
    await this.assertRelocationRoot(pending, verifiedRoot);
    if (!sameLiveLibraryDirectory(await readLiveDirectoryAuthorization(toRoot), expectedTargetLive) ||
        await readLiveDirectoryAuthorization(fromRoot) !== null) {
      throw new Error('library relocation directory identity changed');
    }
    if (beforeCommit) {
      data.bindings[pending.toGhostId] = pending.record;
      delete data.bindings[pending.fromGhostId];
      await this.writeData(data, file);
    }
    delete data.pendingRelocation;
    await this.writeData(data, file);
    return data;
  }

  async setBinding(
    ghostId: string,
    candidate: string,
    getDiskFreeBytes?: (root: string) => Promise<number | null>,
    opts?: {
      allowInsideManagedRoot?: boolean;
      libraryReady?: boolean;
      assertRecord?(record: LibraryBindingRecord | null): void;
    },
  ): Promise<{ ok: true; record: LibraryBindingRecord; warnings: string[] } | LocationValidationFailure> {
    if (!isLibraryOwnerId(ghostId)) {
      return { ok: false, errorCode: 'PATH_INVALID', message: 'ghostId 非法' };
    }
    return this.runSerialized(async (access) => {
      const validation = await validateLibraryCandidateLocation({
        candidate,
        ghostId,
        deps: this.operation.getStore() ? {
          getFile: () => access.file, getManagedRoots: () => this.deps.getManagedRoots(),
          getDefaultRoot: id => this.deps.getDefaultRoot(id), assertCurrent: () => this.assertOwnerFile(access.file),
        } : this.deps,
        getDiskFreeBytes,
        allowInsideManagedRoot: opts?.allowInsideManagedRoot,
      });
      if (!validation.ok) return validation;
      let realRoot: string;
      let identity: DirectoryIdentity | null = null;
      try {
        realRoot = await fs.promises.realpath(candidate);
        const st = await fs.promises.stat(realRoot, { bigint: true });
        identity = diskIdentity(st);
      } catch (err) {
        return {
          ok: false,
          errorCode: 'LIBRARY_UNAVAILABLE',
          message: `无法确认目录身份(${err instanceof Error ? err.message : String(err)})`,
        };
      }
      const data = await this.readData(access, true);
      const prev = data.bindings[ghostId];
      opts?.assertRecord?.(prev ?? null);
      const record: LibraryBindingRecord = {
        root: candidate,
        realPathAtGrant: realRoot,
        identity,
        grantedAt: this.now,
        generation: (prev?.generation ?? 0) + 1,
        libraryReady: opts?.libraryReady === true,
      };
      data.bindings[ghostId] = record;
      await this.writeData(data, access.file);
      this.deps.log?.info('library binding set', { ghostId, generation: record.generation });
      return { ok: true, record, warnings: validation.warnings };
    });
  }

  async removeBinding(ghostId: string, assertRecord?: (record: LibraryBindingRecord | null) => void): Promise<void> {
    await this.runSerialized(async (access) => {
      const data = await this.readData(access, true);
      assertRecord?.(data.bindings[ghostId] ?? null);
      if (!(ghostId in data.bindings)) return;
      delete data.bindings[ghostId];
      await this.writeData(data, access.file);
      this.deps.log?.info('library binding removed', { ghostId });
    });
  }

  getBinding(ghostId: string, opts?: { strict?: boolean }): Promise<LibraryBindingRecord | null> {
    return this.runSerialized(async (access) => (await this.readData(access, opts?.strict)).bindings[ghostId] ?? null, false);
  }

  async assertCanRelocateBinding(fromGhostId: string, toGhostId: string): Promise<void> {
    if (!isLibraryOwnerId(fromGhostId) || !isLibraryOwnerId(toGhostId)) {
      throw new Error('library relocate ids are invalid');
    }
    if (fromGhostId === toGhostId) return;
    await this.runSerialized(async (access) => {
      const data = await this.readData(access, true);
      this.assertRelocationDestination(data, fromGhostId, toGhostId);
    }, false);
  }

  private assertRelocationDestination(data: LibraryBindingFileData, fromGhostId: string, toGhostId: string): void {
    const record = data.bindings[fromGhostId];
    if (!record) return;
    if (data.bindings[toGhostId]) {
      throw new Error(`library binding destination already exists: ${toGhostId}`);
    }
    const toRoot = path.join(record.root, toGhostId);
    if (fs.lstatSync(toRoot, { bigint: true, throwIfNoEntry: false })) {
      throw new Error(`library custom root destination already exists: ${toRoot}`);
    }
  }

  async relocateBinding(fromGhostId: string, toGhostId: string): Promise<void> {
    if (fromGhostId === toGhostId) return;
    if (!isLibraryOwnerId(fromGhostId) || !isLibraryOwnerId(toGhostId)) {
      throw new Error('library relocate ids are invalid');
    }
    await this.runSerialized(async (access) => {
      const { file } = access;
      const data = await this.readData(access, true);
      const record = data.bindings[fromGhostId];
      if (!record) return;
      this.assertRelocationDestination(data, fromGhostId, toGhostId);
      const rootIdentity = await directoryIdentity(record.realPathAtGrant);
      if (!rootIdentity) throw new Error('library relocation root is missing');
      const libraryIdentity = await directoryIdentity(path.join(record.realPathAtGrant, fromGhostId));
      if (libraryIdentity === null && record.libraryReady !== false) {
        throw new Error('library relocation source is missing');
      }
      data.pendingRelocation = {
        version: 1,
        ownerFile: path.resolve(file),
        fromGhostId,
        toGhostId,
        record,
        rootIdentity,
        libraryIdentity,
      };
      await this.assertRelocationRoot(data.pendingRelocation);
      await this.writeData(data, file);
      await this.recoverRelocation(data, file);
    });
  }

  async markLibraryReady(ghostId: string): Promise<void> {
    await this.runSerialized(async (access) => {
      const data = await this.readData(access, true);
      const rec = data.bindings[ghostId];
      if (!rec || rec.libraryReady === true) return;
      data.bindings[ghostId] = { ...rec, libraryReady: true };
      await this.writeData(data, access.file);
    });
  }

  async resolveLibraryRoot(ghostId: string): Promise<LibraryLocationResolution> {
    return this.resolveSnapshotRoot(ghostId, await this.getBinding(ghostId));
  }

  async resolveSnapshotRoot(ghostId: string, record: LibraryBindingRecord | null): Promise<LibraryLocationResolution> {
    if (!record) return { kind: 'default', root: this.deps.getDefaultRoot(ghostId) };
    let realRoot: string;
    let st: fs.BigIntStats;
    try {
      realRoot = await fs.promises.realpath(record.root);
      st = await fs.promises.stat(realRoot, { bigint: true });
    } catch {
      return { kind: 'custom', root: null, drift: 'disk-missing', record };
    }
    if (realRoot !== record.realPathAtGrant) {
      return { kind: 'custom', root: null, drift: 'binding-moved', record };
    }
    if (record.identity !== null && record.identity.ino !== 0) {
      let live: LiveDirectoryAuthorization | null;
      try {
        live = await readLiveDirectoryAuthorization(realRoot, st);
      } catch {
        return { kind: 'custom', root: null, drift: 'binding-moved', record };
      }
      if (!matchesPersistedLibraryDirectory(live, record.identity)) {
        return { kind: 'custom', root: null, drift: 'binding-moved', record };
      }
    }
    return { kind: 'custom', root: path.join(realRoot, ghostId), record };
  }
}
