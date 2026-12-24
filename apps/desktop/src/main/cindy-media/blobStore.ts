import { removePinnedMediaPath } from './stagedAttachmentCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, lstatSync, realpathSync, type Stats } from 'node:fs';
import path from 'node:path';
import fs from 'node:fs/promises';
import { assertSameMediaDirectory } from './mediaDirectory.js';
import { isAudioOnlyWebm } from '@cindy/maker-shared/webm-audio';
export type BlobScope = 'blobs' | 'client-wallpaper' | 'org-splash';

export interface WrittenBlob {
  hash: string;
  ext: string;
  mimeType: string;
  bytes: number;
  url: string;
  deduplicated: boolean;
}

export type BlobSource =
  | { buffer: Uint8Array; filePath?: never }
  | { filePath: string; buffer?: never };

export interface BlobFileEntry {
  hash: string;
  ext: string;
  bytes: number;
  mtimeMs: number;
  hardlinked?: true;
  absPath: string;
}

export interface BlobDirListing {
  entries: BlobFileEntry[];
  strayPaths: string[];
  tmpFiles: string[];
}
export interface BlobStorePaths {
  pinnedMaintenance?: boolean;
  getUserDataDir(): string;
}

const SCHEME = 'cindy-media';

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.glb': 'model/gltf-binary',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'model/gltf-binary': '.glb',
};

export function blobUrl(hash: string, ext: string, scope: BlobScope = 'blobs'): string {
  return `${SCHEME}://${scope}/${hash}${ext}`;
}

export function extForMime(mimeType: string): string | null {
  return EXT_BY_MIME[mimeType] ?? null;
}

export function supportedMime(mimeType: string): boolean {
  return Boolean(EXT_BY_MIME[mimeType]);
}

export function mimeForExt(ext: string): string | null {
  return MIME_BY_EXT[ext] ?? null;
}

export function createBlobStore(ports: BlobStorePaths) {
  const { getUserDataDir } = ports;

  const HOST_BLOBS = 'blobs';
  const destLocks = new Map<string, Promise<unknown>>();

  const HASH_RE = /^[0-9a-f]{64}$/;

  function getBlobsRoot(scope: BlobScope = 'blobs'): string {
    if (scope !== 'blobs' && scope !== 'client-wallpaper' && scope !== 'org-splash') {
      throw new Error('cindy-media: invalid scope');
    }
    return path.join(getUserDataDir(), 'cindy-media', scope);
  }

  async function writeBlob(params: BlobSource & {
    mimeType: string;
    assertStillValid?: () => void;
    scope?: BlobScope;
  }): Promise<WrittenBlob> {
    const { mimeType } = params;
    const ext = EXT_BY_MIME[mimeType];
    if (!ext) throw new Error(`cindy-media: unsupported mime type: ${mimeType}`);
    const source = params.filePath !== undefined ? await fs.open(params.filePath, noFollowReadFlags()) : undefined;
    try {
      const hasher = createHash('sha256');
      let bytes = 0;
      if (source) {
        if (!(await source.stat()).isFile()) throw new Error('cindy-media: source is not a regular file');
        for await (const chunk of source.createReadStream({ autoClose: false, emitClose: false })) {
          params.assertStillValid?.();
          hasher.update(chunk);
          bytes += chunk.byteLength;
        }
      } else if (params.buffer) {
        hasher.update(params.buffer);
        bytes = params.buffer.byteLength;
      }
      if (bytes === 0) throw new Error('cindy-media: empty buffer');
      const hash = hasher.digest('hex');
      const { dir, dest } = await prepareBlobDestination(hash, ext, params.scope, params.assertStillValid);

      return await withDestLock(dest, async () => {
        let deduplicated = false;
        const tmpPath = path.join(dir, `.tmp-${hash}-${process.pid}-${randomUUID()}`);
        params.assertStillValid?.();
        try {
          if (source || params.assertStillValid) {
            const output = await fs.open(tmpPath, 'wx', 0o600);
            try {
              const chunks = source ? source.createReadStream({ start: 0, autoClose: false, emitClose: false }) : [params.buffer!];
              for await (const chunk of chunks) {
                params.assertStillValid?.();
                await output.writeFile(chunk);
              }
            } finally {
              await output.close();
            }
          } else {
            await fs.writeFile(tmpPath, params.buffer!, { flag: 'wx' });
          }
          params.assertStillValid?.();
          try {
            await fs.link(tmpPath, dest);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === 'EEXIST') {
              deduplicated = await reconcileExistingBlob(tmpPath, dest, hash, bytes, params.assertStillValid);
            } else {
              const destExists = await fs.lstat(dest).then(
                () => true,
                (accessErr: NodeJS.ErrnoException) => {
                  if (accessErr.code === 'ENOENT') return false;
                  throw accessErr;
                },
              );
              if (destExists) {
                deduplicated = await reconcileExistingBlob(tmpPath, dest, hash, bytes, params.assertStillValid);
              } else {
                await publishByRename(tmpPath, dest, hash, bytes, params.assertStillValid);
              }
            }
          }

          let finalState = await inspectExistingBlob(dest, hash, bytes);
          if (finalState.kind !== 'ok') {
            finalState = await rereadOnce(dest, hash, bytes);
          }
          if (finalState.kind !== 'ok') {
            throw finalState.kind === 'invalid'
              ? existingBlobError(finalState)
              : new Error('cindy-media: blob destination did not match input hash');
          }
          await assertBlobPathContained(dest, params.scope);
          return {
            hash,
            ext,
            mimeType,
            bytes,
            url: blobUrl(hash, ext, params.scope),
            deduplicated,
          };
        } finally {
          await fs.rm(tmpPath, { force: true }).catch(() => {});
        }
      });
    } finally {
      await source?.close();
    }
  }

  async function withDestLock<T>(dest: string, fn: () => Promise<T>): Promise<T> {
    const previous = destLocks.get(dest) ?? Promise.resolve();
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    const next = previous.then(() => done, () => done);
    destLocks.set(dest, next);
    try {
      await previous.catch(() => undefined);
      return await fn();
    } finally {
      release();
      if (destLocks.get(dest) === next) destLocks.delete(dest);
    }
  }

  type ExistingBlob =
    | { kind: 'ok' }
    | { kind: 'missing' }
    | { kind: 'corrupt' }
    | { kind: 'invalid'; reason: 'symlink' | 'directory' | 'non-regular' | 'replaced' };

  function isZeroDev(value: number | bigint): boolean {
    return typeof value === 'bigint' ? value === 0n : value === 0;
  }

  function sameFileIdentity(
    left: { dev: number | bigint; ino: number | bigint },
    right: { dev: number | bigint; ino: number | bigint },
    platform = process.platform,
  ): boolean {
    if (left.ino !== right.ino) return false;
    if (left.dev === right.dev) return true;
    return platform === 'win32' && (isZeroDev(left.dev) || isZeroDev(right.dev));
  }

  async function lstatRegularDir(absPath: string): Promise<Stats> {
    const st = await fs.lstat(absPath);
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error('cindy-media: blob ancestor is a symlink'), { code: 'ELOOP' });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error('cindy-media: blob ancestor is not a directory'), { code: 'ENOTDIR' });
    }
    return st;
  }

  async function ensureContainedDir(absPath: string, parent: string): Promise<Stats> {
    const st = await lstatRegularDir(absPath);
    const resolvedParent = path.resolve(parent);
    const resolvedChild = path.resolve(absPath);
    const relative = path.relative(resolvedParent, resolvedChild);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('cindy-media: blob path out of bounds');
    }
    return st;
  }

  async function ensureChildDir(parent: string, name: string, assertStillValid?: () => void): Promise<string> {
    const child = path.join(parent, name);
    try {
      await ensureContainedDir(child, parent);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      assertStillValid?.();
      try { await fs.mkdir(child, { recursive: false }); }
      catch (mkdirErr) { if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') throw mkdirErr; }
      await ensureContainedDir(child, parent);
    }
    return child;
  }

  async function prepareBlobDestination(hash: string, ext: string, scope: BlobScope = 'blobs', assertStillValid?: () => void): Promise<{ dir: string; dest: string }> {
    getBlobsRoot(scope);
    const userData = await resolveUserDataRoot();
    const mediaRoot = await ensureChildDir(userData, 'cindy-media', assertStillValid);
    const root = await ensureChildDir(mediaRoot, scope, assertStillValid);
    const dir = await ensureChildDir(root, hash.slice(0, 2), assertStillValid);
    const dest = path.join(dir, `${hash}${ext}`);
    if (!path.resolve(dest).startsWith(root + path.sep)) {
      throw new Error('cindy-media: blob path out of bounds');
    }
    return { dir, dest };
  }

  async function resolveUserDataRoot(): Promise<string> {
    const root = await fs.realpath(getUserDataDir());
    await lstatRegularDir(root);
    return root;
  }

  async function assertBlobPathContained(absPath: string, scope: BlobScope = 'blobs'): Promise<string> {
    const logicalRoot = path.resolve(getBlobsRoot(scope));
    const userData = await resolveUserDataRoot();
    const root = path.join(userData, 'cindy-media', scope);
    const candidate = path.resolve(absPath);
    const resolved = candidate.startsWith(logicalRoot + path.sep)
      ? path.resolve(root, path.relative(logicalRoot, candidate))
      : candidate;
    if (!resolved.startsWith(root + path.sep)) {
      throw new Error('cindy-media: blob path out of bounds');
    }
    const destStat = await fs.lstat(resolved);
    if (destStat.isSymbolicLink()) throw Object.assign(new Error('cindy-media: blob destination is a symlink'), { code: 'ELOOP' });
    let current = resolved;
    while (current !== userData) {
      const parent = path.dirname(current);
      if (parent === current) break;
      await lstatRegularDir(parent);
      current = parent;
    }
    return resolved;
  }

  function noFollowReadFlags(): number {
    return fsConstants.O_RDONLY | (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0));
  }

  async function inspectExistingBlob(
    absPath: string,
    expectedHash: string,
    expectedSize: number,
  ): Promise<ExistingBlob> {
    let pathStat: Stats;
    try {
      pathStat = await fs.lstat(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      throw err;
    }
    if (pathStat.isSymbolicLink()) return { kind: 'invalid', reason: 'symlink' };
    if (pathStat.isDirectory()) return { kind: 'invalid', reason: 'directory' };
    if (!pathStat.isFile()) return { kind: 'invalid', reason: 'non-regular' };
    if (pathStat.size !== expectedSize) return { kind: 'corrupt' };

    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(absPath, noFollowReadFlags());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return { kind: 'missing' };
      if (code === 'ELOOP') return { kind: 'invalid', reason: 'symlink' };
      throw err;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.isSymbolicLink() || !sameFileIdentity(pathStat, opened)) {
        return { kind: 'invalid', reason: 'replaced' };
      }
      if (opened.size !== expectedSize) return { kind: 'corrupt' };

      const hasher = createHash('sha256');
      const stream = handle.createReadStream({ autoClose: false, emitClose: false });
      for await (const chunk of stream) hasher.update(chunk);
      const digest = hasher.digest('hex');

      const afterHandle = await handle.stat();
      let afterPath: Stats;
      try {
        afterPath = await fs.lstat(absPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'invalid', reason: 'replaced' };
        throw err;
      }
      if (
        !sameFileIdentity(opened, afterHandle) ||
        !sameFileIdentity(opened, afterPath) ||
        afterPath.isSymbolicLink() ||
        !afterPath.isFile() ||
        afterHandle.size !== expectedSize ||
        afterPath.size !== expectedSize
      ) {
        return { kind: 'invalid', reason: 'replaced' };
      }
      return digest === expectedHash ? { kind: 'ok' } : { kind: 'corrupt' };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function rereadOnce(
    dest: string,
    expectedHash: string,
    expectedSize: number,
  ): Promise<ExistingBlob> {
    return inspectExistingBlob(dest, expectedHash, expectedSize);
  }

  async function reconcileExistingBlob(
    tmpPath: string,
    dest: string,
    expectedHash: string,
    expectedSize: number,
    assertStillValid?: () => void,
  ): Promise<boolean> {
    const existing = await inspectExistingBlob(dest, expectedHash, expectedSize);
    if (existing.kind === 'ok') return true;
    if (existing.kind === 'missing' || existing.kind === 'corrupt') {
      await publishByRename(tmpPath, dest, expectedHash, expectedSize, assertStillValid);
      return false;
    }
    const again = await rereadOnce(dest, expectedHash, expectedSize);
    if (again.kind === 'ok') return true;
    throw existingBlobError(again.kind === 'invalid' ? again : existing);
  }

  function existingBlobError(state: ExistingBlob): Error {
    if (state.kind === 'invalid' && state.reason === 'symlink') {
      return Object.assign(new Error('cindy-media: blob destination is a symlink'), { code: 'ELOOP' });
    }
    if (state.kind === 'invalid' && state.reason === 'directory') {
      return Object.assign(new Error('cindy-media: blob destination is a directory'), { code: 'EISDIR' });
    }
    return Object.assign(new Error('cindy-media: blob destination is not a regular file'), {
      code: 'EINVAL',
    });
  }

  async function publishByRename(
    tmpPath: string,
    dest: string,
    expectedHash: string,
    expectedSize: number,
    assertStillValid?: () => void,
  ): Promise<void> {
    let destStat: Stats | null;
    try {
      destStat = await fs.lstat(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      destStat = null;
    }
    if (destStat && (destStat.isSymbolicLink() || destStat.isDirectory() || !destStat.isFile())) {
      const again = await inspectExistingBlob(dest, expectedHash, expectedSize);
      if (again.kind === 'ok') return;
      throw existingBlobError(again.kind === 'invalid' ? again : { kind: 'invalid', reason: 'replaced' });
    }

    assertStillValid?.();
    try {
      await fs.rename(tmpPath, dest);
    } catch (err) {
      const again = await inspectExistingBlob(dest, expectedHash, expectedSize);
      if (again.kind === 'ok') return;
      throw err;
    }

    const published = await inspectExistingBlob(dest, expectedHash, expectedSize);
    if (published.kind === 'ok') return;
    const once = await inspectExistingBlob(dest, expectedHash, expectedSize);
    if (once.kind === 'ok') return;
    throw new Error('cindy-media: blob destination changed during publish');
  }

  function resolveSafe(url: string): { absPath: string; mimeType: string; hash: string } {
    const parsed = parseBlobUrl(url);
    if (!parsed) {
      throw new Error('cindy-media: invalid url');
    }
    return resolveHashRef(parsed.hash, parsed.ext);
  }

  function resolveHashRef(hash: string, ext: string, scope: BlobScope = 'blobs'): {
    absPath: string;
    mimeType: string;
    hash: string;
  } {
    if (!HASH_RE.test(hash)) {
      throw new Error('cindy-media: invalid hash');
    }
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new Error('cindy-media: unsupported ext');
    }
    const root = path.resolve(getBlobsRoot(scope));
    const absPath = path.resolve(root, hash.slice(0, 2), `${hash}${ext}`);
    if (!absPath.startsWith(root + path.sep)) {
      throw new Error('cindy-media: path out of bounds');
    }
    return { absPath, mimeType, hash };
  }

  function parseBlobUrl(url: string): { hash: string; ext: string } | null {
    if (typeof url !== 'string' || !url.startsWith(`${SCHEME}://`)) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (
      parsed.hostname !== HOST_BLOBS ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.search ||
      parsed.hash ||
      url.includes('?') ||
      url.includes('#')
    ) {
      return null;
    }
    const pathname = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
    const dotIdx = pathname.lastIndexOf('.');
    if (dotIdx <= 0) return null;
    const hash = pathname.slice(0, dotIdx);
    const ext = pathname.slice(dotIdx).toLowerCase();
    if (!HASH_RE.test(hash) || !MIME_BY_EXT[ext]) return null;
    if (url !== blobUrl(hash, ext)) return null;
    return { hash, ext };
  }

  async function readFile(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const { absPath, mimeType } = resolveSafe(url);
    const buffer = await fs.readFile(absPath);
    return { buffer, mimeType: mimeType === 'video/webm' && isAudioOnlyWebm(buffer) ? 'audio/webm' : mimeType };
  }

  function parseClientWallpaperUrl(url: string): { hash: string; ext: string } | null {
    const match = new RegExp('^cindy-media://client-wallpaper/([0-9a-f]{64})([.]webp|[.]mp4)$').exec(url);
    return match ? { hash: match[1], ext: match[2] } : null;
  }

  async function readClientWallpaperFile(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const parsed = parseClientWallpaperUrl(url);
    if (!parsed) throw new Error('cindy-media: invalid client wallpaper url');
    const { absPath, mimeType } = resolveHashRef(parsed.hash, parsed.ext, 'client-wallpaper');
    const verifiedPath = await assertBlobPathContained(absPath, 'client-wallpaper');
    return { buffer: await fs.readFile(verifiedPath), mimeType };
  }

  async function openClientWallpaperVideo(url: string) {
    const parsed = parseClientWallpaperUrl(url);
    if (parsed?.ext !== '.mp4') throw new Error('cindy-media: invalid client wallpaper video url');
    const { absPath, mimeType } = resolveHashRef(parsed.hash, parsed.ext, 'client-wallpaper');
    return openVerifiedBlobFile(absPath, mimeType, 'client-wallpaper');
  }

  const ORG_SPLASH_MAX_READ_BYTES = 8 * 1024 * 1024;

  function parseOrgSplashUrl(url: string): { hash: string; ext: string } | null {
    const match = /^cindy-media:\/\/org-splash\/([0-9a-f]{64})(\.png|\.jpg|\.webp)$/.exec(url);
    return match ? { hash: match[1], ext: match[2] } : null;
  }

  async function readOrgSplashFile(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const parsed = parseOrgSplashUrl(url);
    if (!parsed) throw new Error('cindy-media: invalid org splash url');
    const { absPath, mimeType } = resolveHashRef(parsed.hash, parsed.ext, 'org-splash');
    const { file, totalSize } = await openVerifiedBlobFile(absPath, mimeType, 'org-splash');
    try {
      if (totalSize > ORG_SPLASH_MAX_READ_BYTES) {
        throw new Error('cindy-media: org splash file exceeds size limit');
      }
      const buffer = await file.readFile();
      return { buffer, mimeType };
    } finally {
      await file.close().catch(() => {});
    }
  }

  function hasContainedBlobSync(hash: string, ext: string, scope: BlobScope = 'blobs'): boolean {
    try {
      const { absPath } = resolveHashRef(hash, ext, scope);
      const logicalRoot = path.resolve(getBlobsRoot(scope));
      const physicalUserData = realpathSync(getUserDataDir());
      const rootStat = lstatSync(physicalUserData);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      const physicalRoot = path.join(physicalUserData, 'cindy-media', scope);
      const candidate = path.resolve(absPath);
      const resolved = candidate.startsWith(logicalRoot + path.sep)
        ? path.resolve(physicalRoot, path.relative(logicalRoot, candidate))
        : candidate;
      if (!resolved.startsWith(physicalRoot + path.sep)) return false;
      const destStat = lstatSync(resolved);
      if (destStat.isSymbolicLink() || !destStat.isFile()) return false;
      let current = resolved;
      while (current !== physicalUserData) {
        const parent = path.dirname(current);
        if (parent === current) break;
        const parentStat = lstatSync(parent);
        if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return false;
        current = parent;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function openBlobFile(url: string) {
    const { absPath, mimeType } = resolveSafe(url);
    return openVerifiedBlobFile(absPath, mimeType, 'blobs');
  }

  async function openVerifiedBlobFile(absPath: string, mimeType: string, scope: BlobScope) {
    absPath = await assertBlobPathContained(absPath, scope);
    const before = await fs.lstat(absPath, { bigint: true });
    if (before.isSymbolicLink()) {
      throw Object.assign(new Error('cindy-media: media is a symlink'), { code: 'ELOOP' });
    }
    if (!before.isFile()) throw new Error('cindy-media: media is not a regular file');
    let file: Awaited<ReturnType<typeof fs.open>>;
    try {
      file = await fs.open(absPath, noFollowReadFlags() | (fsConstants.O_NONBLOCK ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw Object.assign(new Error('cindy-media: media is a symlink'), { code: 'ELOOP' });
      }
      throw error;
    }
    try {
      const stat = await file.stat({ bigint: true });
      await assertBlobPathContained(absPath, scope);
      const after = await fs.lstat(absPath, { bigint: true });
      if (
        !stat.isFile() ||
        after.isSymbolicLink() ||
        !after.isFile() ||
        !sameFileIdentity(before, stat) ||
        !sameFileIdentity(after, stat)
      ) {
        throw new Error('cindy-media: media changed while opening');
      }
      const totalSize = Number(stat.size);
      if (mimeType === 'video/webm') {
        const header = Buffer.alloc(Math.min(64 * 1024, totalSize));
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (isAudioOnlyWebm(header.subarray(0, bytesRead), { allowPartialSegment: bytesRead < totalSize })) {
          return { file, totalSize, mimeType: 'audio/webm' };
        }
      }
      return { file, totalSize, mimeType };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  const BUCKET_RE = /^[0-9a-f]{2}$/;

  async function listBlobFiles(scope: BlobScope = 'blobs'): Promise<BlobDirListing> {
    const root = getBlobsRoot(scope);
    const listing: BlobDirListing = { entries: [], strayPaths: [], tmpFiles: [] };
    const directories = new Map<string, Awaited<ReturnType<typeof captureDirectory>>>();
    const mediaRoot = path.dirname(root);
    let buckets: string[];
    try {
      directories.set(mediaRoot, await captureDirectory(mediaRoot));
      directories.set(root, await captureDirectory(root));
      buckets = await fs.readdir(root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && !directories.has(root)) return listing;
      throw err;
    }
    for (const bucket of buckets) {
      const bucketDir = path.join(root, bucket);
      if (!BUCKET_RE.test(bucket)) {
        listing.strayPaths.push(bucketDir);
        continue;
      }
      let names: string[];
      try {
        directories.set(bucketDir, await captureDirectory(bucketDir));
        names = await fs.readdir(bucketDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') listing.strayPaths.push(bucketDir);
        continue;
      }
      for (const name of names) {
        const abs = path.join(bucketDir, name);
        if (name.startsWith('.tmp-')) {
          const stat = await fs.lstat(abs, { bigint: true }).catch(() => null);
          if (stat?.isFile()) listing.tmpFiles.push(abs);
          continue;
        }
        const dotIdx = name.lastIndexOf('.');
        const hash = dotIdx > 0 ? name.slice(0, dotIdx) : '';
        const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '';
        if (!HASH_RE.test(hash) || !MIME_BY_EXT[ext] || !hash.startsWith(bucket)) {
          listing.strayPaths.push(abs);
          continue;
        }
        try {
          const verifiedPath = scope !== 'blobs' ? await assertBlobPathContained(abs, scope) : abs;
          const st = await fs.lstat(verifiedPath, { bigint: true });
          if (!st.isFile()) {
            listing.strayPaths.push(abs);
            continue;
          }
          listing.entries.push({
            hash, ext, bytes: Number(st.size), mtimeMs: Number(st.mtimeNs) / 1e6, absPath: abs,
            ...(st.nlink > 1n && { hardlinked: true }),
          });
        } catch {
        }
      }
    }
    for (const [directory, before] of directories) {
      assertSameMediaDirectory(before, await fs.lstat(directory, { bigint: true }).catch(() => null));
    }
    return listing;
  }

  async function captureDirectory(directory: string) {
    const stat = await fs.lstat(directory, { bigint: true });
    if (!stat.isDirectory()) {
      throw Object.assign(new Error('Media path is not a regular directory'),
        { code: stat.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR' });
    }
    return stat;
  }

  async function deleteBlobFile(hash: string, ext: string, scope: BlobScope = 'blobs', assertStillValid?: () => void): Promise<void> {
    let { absPath } = resolveHashRef(hash, ext, scope);
    if (scope !== 'blobs') {
      try { absPath = await assertBlobPathContained(absPath, scope); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    }
    if (ports.pinnedMaintenance) {
      await removePinnedMediaPath(getUserDataDir(), absPath, false, assertStillValid ?? (() => {}));
    } else {
      assertStillValid?.();
      await fs.rm(absPath, { force: true });
    }
  }

  async function listStaleTmpFiles(maxAgeMs: number, scope: BlobScope = 'blobs'): Promise<string[]> {
    const { tmpFiles } = await listBlobFiles(scope);
    const cutoff = Date.now() - maxAgeMs;
    const stale: string[] = [];
    for (const abs of tmpFiles) {
      try {
        const st = await fs.stat(abs);
        if (st.mtimeMs < cutoff) stale.push(abs);
      } catch {
      }
    }
    return stale;
  }

  async function cleanupTmpFiles(maxAgeMs: number, scope: BlobScope = 'blobs', assertStillValid?: () => void) {
    let removed = 0;
    let skipped = 0;
    let freedBytes = 0;
    for (const abs of await listStaleTmpFiles(maxAgeMs, scope)) {
      try {
        const verifiedPath = scope !== 'blobs' ? await assertBlobPathContained(abs, scope) : abs;
        let stat;
        if (ports.pinnedMaintenance) {
          stat = await removePinnedMediaPath(getUserDataDir(), verifiedPath, false, assertStillValid ?? (() => {}));
          if (!stat) { skipped++; continue; }
        } else {
          stat = await fs.lstat(verifiedPath, { bigint: true });
          assertStillValid?.();
          await fs.unlink(verifiedPath);
        }
        removed++;
        if (stat.isFile() && stat.nlink === 1n) freedBytes += Number(stat.size);
      } catch {
        skipped++;
      }
    }
    return { removed, skipped, freedBytes };
  }
  return { getBlobsRoot, blobUrl, extForMime, supportedMime, mimeForExt, writeBlob, resolveSafe, resolveHashRef, parseBlobUrl, readFile, parseClientWallpaperUrl, readClientWallpaperFile, openClientWallpaperVideo, parseOrgSplashUrl, readOrgSplashFile, hasContainedBlobSync, openBlobFile, listBlobFiles, deleteBlobFile, listStaleTmpFiles, cleanupTmpFiles };
}
