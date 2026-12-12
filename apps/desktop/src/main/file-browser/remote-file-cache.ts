import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, renameSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import { activeOwnerScopeKey } from '../appSessionState.js';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../cindy-media/profileCachePaths.js';
import { createLogger } from '../logger.js';

const log = createLogger('file-browser/remote-cache');

const CACHE_DIR_NAME = 'remote-file-cache';
const MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024;

function versionedCachePath(source: string, version: string): string {
  if (!/^[a-f0-9]{64}$/.test(source) || !/^[a-f0-9]{64}$/.test(version))
    throw new Error('INVALID_CACHE_IDENTITY');
  return path.join(cacheDir(), `peer-${source}-${version}.bin`);
}

export async function readVersionedRemoteFile(source: string, version: string, size: number): Promise<string | null> {
  const file = versionedCachePath(source, version);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size !== size) return null;
  const now = new Date();
  await fs.utimes(file, now, now).catch(() => undefined);
  return file;
}

export async function removeVersionedRemoteFile(source: string, version: string): Promise<void> {
  await fs.rm(versionedCachePath(source, version), { force: true });
}

export async function writeVersionedRemoteFile(
  source: string, version: string, from: string | Buffer, size: number, assertCurrent: () => void,
): Promise<void> {
  if (size > MAX_CACHE_BYTES) return;
  const destination = versionedCachePath(source, version);
  assertCurrent();
  await fs.mkdir(cacheDir(), { recursive: true });
  await evictLru(undefined, MAX_CACHE_BYTES - size);
  assertCurrent();
  const temporary = path.join(cacheDir(), `${randomUUID()}.part`);
  try {
    if (typeof from === 'string') await fs.copyFile(from, temporary, constants.COPYFILE_FICLONE);
    else await fs.writeFile(temporary, from, { flag: 'wx', mode: 0o600 });
    if ((await fs.stat(temporary)).size !== size) return;
    await fs.chmod(temporary, 0o600);
    assertCurrent();
    renameSync(temporary, destination);
    const names = await fs.readdir(cacheDir());
    for (const name of names) {
      if (name.startsWith(`peer-${source}-`) && name !== path.basename(destination))
        await fs.rm(path.join(cacheDir(), name), { force: true }).catch(() => undefined);
    }
    await evictLru(destination);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export interface RemoteFileIdentity {
  scope?: string;
  transport: 'ssh' | 'device' | 'device-ssh';
  endpointId: string;
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
}

export type FetchProgressFn = (
  received: number,
  total: number,
  phase?: 'upload' | 'download',
) => void;

export function deviceSshCachePathIdentity(
  deviceId: string,
  ssh: { remoteHostId: string; sessionId: string; workdir: string },
  absPath: string,
  baseDir = '',
): Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath'> {
  return {
    transport: 'device-ssh',
    endpointId: JSON.stringify([deviceId, ssh.remoteHostId, ssh.sessionId, ssh.workdir]),
    workdir: baseDir,
    relPath: absPath,
  };
}

export type FetchExecutor = (
  destPath: string,
  onProgress: FetchProgressFn,
  signal?: AbortSignal,
) => Promise<void>;

function cacheDir(): string {
  return path.join(app.getPath('userData'), CACHE_DIR_NAME);
}

export function getRemoteFileCacheRoot(): string {
  return cacheDir();
}

function chatAttachmentOwnerCacheDir(ownerId: string): string {
  return chatAttachmentOwnerCacheRoot(app.getPath('userData'), ownerId);
}

export function getChatAttachmentOwnerCacheRoot(ownerId: string): string {
  return chatAttachmentOwnerCacheDir(ownerId);
}

export function getChatAttachmentCacheRoot(): string {
  return chatAttachmentCacheRoot(app.getPath('userData'));
}

function normalizePathForComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function cleanupOwnedUnpersistedStagedChatAttachments(params: {
  ownerId: string;
  filePaths: readonly string[];
  canRemove?: () => boolean;
}): Promise<void> {
  const ownerDir = normalizePathForComparison(chatAttachmentOwnerCacheDir(params.ownerId));
  await Promise.all(
    params.filePaths.map(async (filePath) => {
      if (
        typeof filePath !== 'string' ||
        !path.isAbsolute(filePath) ||
        path.extname(filePath).toLowerCase() !== '.bin' ||
        normalizePathForComparison(path.dirname(filePath)) !== ownerDir
      ) {
        return;
      }
      try {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile() && !stat.isSymbolicLink()) return;
        if (params.canRemove && !params.canRemove()) return;
        await fs.unlink(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT') {
          log.warn('owned staged chat attachment cleanup failed', {
            filePath,
            error: String(err),
          });
        }
      }
    }),
  );
}

function prefixHashFor(
  id: Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath' | 'scope'>,
): string {
  return createHash('sha256')
    .update(
      [id.scope ?? activeOwnerScopeKey(), id.transport, id.endpointId, id.workdir, id.relPath].join(
        '\n',
      ),
    )
    .digest('hex')
    .slice(0, 20);
}

function sanitizeBaseName(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
}

function shortenKeepExt(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, 'utf8') <= maxBytes) return name;
  const truncate = (text: string, budget: number) => {
    let result = '';
    for (const character of text) {
      const bytes = Buffer.byteLength(character, 'utf8');
      if (bytes > budget) break;
      result += character;
      budget -= bytes;
    }
    return result;
  };
  const ext = path.extname(name);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && extBytes <= 16) {
    return truncate(name.slice(0, -ext.length), maxBytes - extBytes) + ext;
  }
  return truncate(name, maxBytes);
}

function cachePathFor(id: RemoteFileIdentity): string {
  const base = shortenKeepExt(sanitizeBaseName(path.basename(id.relPath)) || 'file', 80);
  const version = createHash('sha256')
    .update(JSON.stringify([id.size, id.mtimeMs]))
    .digest('hex')
    .slice(0, 20);
  return path.join(cacheDir(), `${prefixHashFor(id)}-v2-${version}-${base}`);
}

function assertCacheOwner(scope: string): void {
  if (scope !== activeOwnerScopeKey()) throw new Error('FILE_PEER_CANCELLED');
}

export async function findStaleCached(
  id: Pick<RemoteFileIdentity, 'transport' | 'endpointId' | 'workdir' | 'relPath'>,
): Promise<string | null> {
  const scope = activeOwnerScopeKey();
  const prefix = `${prefixHashFor({ ...id, scope })}-`;
  let names: string[];
  try {
    names = await fs.readdir(cacheDir());
  } catch {
    assertCacheOwner(scope);
    return null;
  }
  let best: { p: string; mtimeMs: number } | null = null;
  for (const n of names) {
    if (!n.startsWith(prefix) || n.endsWith('.part')) continue;
    try {
      const full = path.join(cacheDir(), n);
      const st = await fs.stat(full);
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs))
        best = { p: full, mtimeMs: st.mtimeMs };
    } catch {
    }
  }
  assertCacheOwner(scope);
  return best?.p ?? null;
}

export function isInsideCacheDir(p: string): boolean {
  return path.resolve(p).startsWith(cacheDir() + path.sep);
}

export async function putCachedContent(id: RemoteFileIdentity, content: string): Promise<void> {
  const scope = id.scope ?? activeOwnerScopeKey();
  const dest = cachePathFor({ ...id, scope });
  const tmp = `${dest}.${randomUUID()}.part`;
  try {
    assertCacheOwner(scope);
    try {
      const st = await fs.stat(dest);
      if (st.size > 0) return;
    } catch {
    }
    assertCacheOwner(scope);
    await fs.mkdir(cacheDir(), { recursive: true });
    assertCacheOwner(scope);
    await fs.writeFile(tmp, content, 'utf8');
    assertCacheOwner(scope);
    await fs.rename(tmp, dest);
    if (scope !== activeOwnerScopeKey()) await fs.rm(dest, { force: true });
  } catch (err) {
    log.debug('cache write-through failed', { relPath: id.relPath, error: String(err) });
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

type InflightRead = {
  promise: Promise<string>;
  controller: AbortController;
  consumers: Map<symbol, FetchProgressFn>;
  lastProgress?: Parameters<FetchProgressFn>;
};
const inflight = new Map<string, InflightRead>();

export async function fetchRemoteFileToCache(
  id: RemoteFileIdentity,
  executor: FetchExecutor,
  onProgress: FetchProgressFn,
  signal?: AbortSignal,
  options: { revalidate?: boolean } = {},
): Promise<string> {
  const scope = id.scope ?? activeOwnerScopeKey();
  assertCacheOwner(scope);
  if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  id = { ...id, scope };
  const dest = cachePathFor(id);
  const consumerProgress: FetchProgressFn = (...args) => {
    if (signal?.aborted) return;
    try {
      onProgress(...args);
    } catch {
      log.debug('cache progress consumer unavailable');
    }
  };
  const pendingFill = inflight.get(dest);
  if (!options.revalidate && (!pendingFill || pendingFill.controller.signal.aborted)) {
    const st = await fs.stat(dest).catch(() => null);
    assertCacheOwner(scope);
    if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
    if (st?.isFile() && st.size === id.size) {
      const now = new Date();
      await fs.utimes(dest, now, now).catch(() => undefined);
      assertCacheOwner(scope);
      if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      consumerProgress(id.size, id.size);
      assertCacheOwner(scope);
      if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      return dest;
    }
  }
  const existing = inflight.get(dest);
  if (existing && !existing.controller.signal.aborted) {
    const consumer = Symbol('remote-file-consumer');
    existing.consumers.set(consumer, consumerProgress);
    try {
      if (signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      if (existing.lastProgress) consumerProgress(...existing.lastProgress);
      const result = await raceWithAbort(existing.promise, signal);
      assertCacheOwner(scope);
      return result;
    } catch (error) {
      assertCacheOwner(scope);
      throw error;
    } finally {
      releaseInflightConsumer(existing, consumer);
    }
  }

  const controller = new AbortController();
  const assertActive = () => {
    assertCacheOwner(scope);
    if (controller.signal.aborted) throw new Error('FILE_PEER_CANCELLED');
  };
  const report: FetchProgressFn = (...args) => {
    assertCacheOwner(scope);
    if (controller.signal.aborted) return;
    owner.lastProgress = args;
    for (const progress of owner.consumers.values()) {
      assertCacheOwner(scope);
      if (controller.signal.aborted) return;
      progress(...args);
    }
  };
  const firstConsumer = Symbol('remote-file-consumer');
  const run = (async () => {
    assertActive();
    await fs.mkdir(cacheDir(), { recursive: true });
    const tmp = path.join(cacheDir(), `${randomUUID()}.part`);
    try {
      assertActive();
      await executor(tmp, report, controller.signal);
      assertActive();
      const got = await fs.stat(tmp);
      assertActive();
      if (got.size !== id.size) {
        throw new Error(`fetched size mismatch: got ${got.size}, expect ${id.size}`);
      }
      assertActive();
      renameSync(tmp, dest);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
    assertCacheOwner(scope);
    void evictLru(dest).catch((err) => log.warn('cache cleanup failed', { error: String(err) }));
    return dest;
  })();

  const owner: InflightRead = {
    promise: run,
    controller,
    consumers: new Map([[firstConsumer, consumerProgress]]),
  };
  inflight.set(dest, owner);
  void run.then(
    () => {
      if (inflight.get(dest) === owner) inflight.delete(dest);
    },
    () => {
      if (inflight.get(dest) === owner) inflight.delete(dest);
    },
  );
  try {
    const result = await raceWithAbort(run, signal);
    assertCacheOwner(scope);
    return result;
  } catch (error) {
    assertCacheOwner(scope);
    throw error;
  } finally {
    releaseInflightConsumer(owner, firstConsumer);
  }
}

function releaseInflightConsumer(owner: InflightRead, consumer: symbol): void {
  owner.consumers.delete(consumer);
  if (owner.consumers.size === 0 && !owner.controller.signal.aborted) owner.controller.abort();
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('FILE_PEER_CANCELLED'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('FILE_PEER_CANCELLED'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function stageLocalFileToCache(params: {
  ownerId: string;
  suggestedName: string;
  expectedSize: bigint;
  copyTo(targetPath: string): Promise<void>;
}): Promise<string> {
  const ownerDir = chatAttachmentOwnerCacheDir(params.ownerId);
  await fs.mkdir(ownerDir, { recursive: true });
  const base = shortenKeepExt(
    sanitizeBaseName(path.basename(params.suggestedName)) || 'attachment',
    80,
  );
  const dest = path.join(ownerDir, `${randomUUID()}-${base}.bin`);
  const tmp = `${dest}.part`;
  try {
    await params.copyTo(tmp);
    const got = await fs.stat(tmp, { bigint: true });
    if (!got.isFile() || got.size !== params.expectedSize) {
      throw new Error(
        `staged size mismatch: got ${got.size.toString()}, expect ${params.expectedSize.toString()}`,
      );
    }
    await fs.rename(tmp, dest);
    return dest;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function evictLru(protectPath?: string, limitBytes = MAX_CACHE_BYTES): Promise<void> {
  const dir = cacheDir();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const files: Array<{ p: string; size: number; mtimeMs: number }> = [];
  let total = 0;
  for (const n of names) {
    if (n.endsWith('.part')) continue;
    const full = path.join(dir, n);
    try {
      const st = await fs.stat(full);
      if (!st.isFile()) continue;
      total += st.size;
      if (protectPath && full === protectPath) continue;
      files.push({ p: full, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
    }
  }
  if (total <= limitBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (total <= limitBytes) break;
    try {
      await fs.rm(f.p, { force: true });
      total -= f.size;
      log.info('cache evicted', { file: path.basename(f.p), size: f.size });
    } catch {
    }
  }
}

export async function sweepCacheOnStartup(): Promise<void> {
  const names = await fs.readdir(cacheDir()).catch(() => [] as string[]);
  for (const n of names) {
    if (n.endsWith('.part')) {
      await fs.rm(path.join(cacheDir(), n), { force: true }).catch(() => undefined);
    }
  }
  await evictLru().catch(() => undefined);
}

export const __cacheTesting = { cachePathFor, evictLru };
