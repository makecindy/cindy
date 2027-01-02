import { removePinnedMediaPath } from './cindy-media/stagedAttachmentCore.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  attachmentExtension,
  isDangerousAttachmentName,
} from '../shared/attachmentSafety';

export type ImageCacheLifecycle = 'draft' | 'committed';

export interface ImageCacheMeta {
  version: 1;
  sessionId: string;
  filename: string;
  originalName?: string;
  lifecycle: ImageCacheLifecycle;
  createdAt: number;
  updatedAt: number;
}

export interface SweepDraftImagesResult {
  scanned: number;
  removed: number;
  removedDanglingMeta: number;
  skippedReferenced: number;
  skippedFresh: number;
  skippedMissingMeta: number;
  errors: number;
}

export async function readImageCacheOriginalName(absPath: string, sessionId: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const metadataPath = `${absPath}.xdt-meta.json`;
    const before = await fs.lstat(metadataPath, { bigint: true });
    if (!before.isFile() || before.size > 16384n) return null;
    handle = await fs.open(metadataPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || before.ino !== current.ino || before.dev !== current.dev || current.size > 16384n) return null;
    const bytes = Buffer.alloc(Number(current.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) return null;
    const meta = JSON.parse(bytes.toString('utf8'));
    if (meta?.version !== 1 || meta.sessionId !== sessionId || meta.filename !== path.basename(absPath)) return null;
    const name = meta.originalName;
    return typeof name === 'string' && name.length > 0 && name.length <= 255 &&
      name !== '.' && name !== '..' && !/[\/\\\0]/.test(name) ? name : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function legacyImageCacheRoot(profileDir: string): string {
  return path.join(profileDir, 'cc-agent', 'images');
}

export function createImageCacheStore(getUserDataDir: () => string) {
const SCHEME = 'xdt-image';
const META_SUFFIX = '.xdt-meta.json';

const RESERVED_HOSTS: Record<string, () => string> = {
  'feishu-media-images': () =>
    path.join(getUserDataDir(), 'cc-agent', 'feishu-media', 'images'),
  'feishu-media-files': () =>
    path.join(getUserDataDir(), 'cc-agent', 'feishu-media', 'files'),
  'lizi-art-media-images': () =>
    path.join(getUserDataDir(), 'cc-agent', 'lizi-art-media', 'images'),
  'lizi-confluence-attachments': () =>
    path.join(getUserDataDir(), 'cc-agent', 'lizi-confluence', 'attachments'),
  'lizi-jira-attachments': () =>
    path.join(getUserDataDir(), 'cc-agent', 'lizi-jira', 'attachments'),
};

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

const SAFE_ATTACHMENT_EXT_RE = /^\.[a-z0-9][a-z0-9+_-]{0,23}$/;

function getCacheRoot(): string {
  return legacyImageCacheRoot(getUserDataDir());
}

function getSessionDir(sessionId: string): string {
  return path.join(getCacheRoot(), sessionId);
}

function assertSafeSessionId(sessionId: string): void {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('image-cache: sessionId required');
  }
  if (
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.includes('..') ||
    sessionId.includes('\0') ||
    sessionId.includes(':')
  ) {
    throw new Error('image-cache: invalid sessionId');
  }
}

function assertSafeCacheFilename(filename: string): void {
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('image-cache: filename required');
  }
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes('\0') ||
    filename.includes(':')
  ) {
    throw new Error('image-cache: invalid filename');
  }
}

function inferExt(originalName?: string, mimeType?: string): string {
  if (originalName && isDangerousAttachmentName(originalName)) return '.bin';
  if (mimeType && EXT_BY_MIME[mimeType]) return EXT_BY_MIME[mimeType];
  if (originalName) {
    const candidate = attachmentExtension(originalName);
    if (
      candidate &&
      SAFE_ATTACHMENT_EXT_RE.test(candidate) &&
      !isDangerousAttachmentName(originalName)
    ) {
      return candidate;
    }
  }
  return '.bin';
}

function buildFilename(ext: string): string {
  return `${randomUUID()}-${Date.now()}${ext}`;
}

function buildUrl(sessionId: string, filename: string): string {
  return `${SCHEME}://${sessionId}/${filename}`;
}

function metaPathFor(absPath: string): string {
  return `${absPath}${META_SUFFIX}`;
}

function isMetaFilename(filename: string): boolean {
  return filename.endsWith(META_SUFFIX);
}

function parseSessionImageUrl(url: string): { sessionId: string; filename: string } | null {
  if (typeof url !== 'string' || !url.startsWith(`${SCHEME}://`) || url.includes('?') || url.includes('#')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    return null;
  }

  let host: string;
  let filename: string;
  try {
    host = decodeURIComponent(parsed.hostname);
    if (RESERVED_HOSTS[host]) return null;
    const pathnameRaw = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
    filename = decodeURIComponent(pathnameRaw);
  } catch {
    return null;
  }
  if (isMetaFilename(filename)) return null;

  try {
    assertSafeSessionId(host);
    assertSafeCacheFilename(filename);
  } catch {
    return null;
  }

  return { sessionId: host, filename };
}

function keyFor(sessionId: string, filename: string): string {
  return `${sessionId}\0${filename}`;
}

function absPathForSessionImage(sessionId: string, filename: string): string {
  return path.join(getSessionDir(sessionId), filename);
}

function buildMeta(params: {
  sessionId: string;
  filename: string;
  originalName?: string;
  lifecycle: ImageCacheLifecycle;
  now: number;
  existing?: ImageCacheMeta | null;
}): ImageCacheMeta {
  return {
    version: 1,
    sessionId: params.sessionId,
    filename: params.filename,
    originalName: params.originalName ?? params.existing?.originalName,
    lifecycle: params.lifecycle,
    createdAt: params.existing?.createdAt ?? params.now,
    updatedAt: params.now,
  };
}

function isImageCacheMeta(value: unknown): value is ImageCacheMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Partial<ImageCacheMeta>;
  return (
    meta.version === 1 &&
    typeof meta.sessionId === 'string' &&
    typeof meta.filename === 'string' &&
    (meta.lifecycle === 'draft' || meta.lifecycle === 'committed') &&
    typeof meta.createdAt === 'number' &&
    Number.isFinite(meta.createdAt) &&
    typeof meta.updatedAt === 'number' &&
    Number.isFinite(meta.updatedAt)
  );
}

async function readMeta(absPath: string): Promise<ImageCacheMeta | null> {
  try {
    const raw = await fs.readFile(metaPathFor(absPath), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return isImageCacheMeta(parsed) ? parsed : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    return null;
  }
}

async function writeMeta(absPath: string, meta: ImageCacheMeta): Promise<void> {
  await fs.writeFile(metaPathFor(absPath), `${JSON.stringify(meta)}\n`, 'utf8');
}

async function writeImageMeta(params: {
  absPath: string;
  sessionId: string;
  filename: string;
  originalName?: string;
  lifecycle: ImageCacheLifecycle;
}): Promise<void> {
  const now = Date.now();
  const existing = await readMeta(params.absPath);
  await writeMeta(params.absPath, buildMeta({ ...params, now, existing }));
}

async function copyFromPath(params: {
  sessionId: string;
  sourcePath: string;
  originalName: string;
  lifecycle?: ImageCacheLifecycle;
}): Promise<{ url: string; filename: string }> {
  const { sessionId, sourcePath, originalName, lifecycle = 'committed' } = params;
  assertSafeSessionId(sessionId);
  if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
    throw new Error('image-cache: sourcePath required');
  }
  const sessionDir = getSessionDir(sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  const ext = inferExt(originalName);
  const filename = buildFilename(ext);
  const dest = path.join(sessionDir, filename);
  await fs.copyFile(sourcePath, dest);
  await writeImageMeta({ absPath: dest, sessionId, filename, lifecycle, originalName });
  return { url: buildUrl(sessionId, filename), filename };
}

async function writeBuffer(params: {
  sessionId: string;
  buffer: Uint8Array;
  mimeType: string;
  suggestedName?: string;
  lifecycle?: ImageCacheLifecycle;
}): Promise<{ url: string; filename: string }> {
  const { sessionId, buffer, mimeType, suggestedName, lifecycle = 'committed' } = params;
  assertSafeSessionId(sessionId);
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('image-cache: empty buffer');
  }
  const sessionDir = getSessionDir(sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  const ext = inferExt(suggestedName, mimeType);
  const filename = buildFilename(ext);
  const dest = path.join(sessionDir, filename);
  await fs.writeFile(dest, Buffer.from(buffer));
  await writeImageMeta({ absPath: dest, sessionId, filename, lifecycle, originalName: suggestedName });
  return { url: buildUrl(sessionId, filename), filename };
}

async function writeBufferStable(params: {
  sessionId: string;
  buffer: Uint8Array;
  mimeType: string;
  filename: string;
  lifecycle?: ImageCacheLifecycle;
}): Promise<{ url: string; filename: string }> {
  const { sessionId, buffer, mimeType, filename, lifecycle = 'committed' } = params;
  assertSafeSessionId(sessionId);
  assertSafeCacheFilename(filename);
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('image-cache: empty buffer');
  }
  const ext = path.extname(filename).toLowerCase();
  if (!MIME_BY_EXT[ext] || MIME_BY_EXT[ext] !== mimeType) {
    throw new Error('image-cache: filename extension does not match mimeType');
  }
  const sessionDir = getSessionDir(sessionId);
  await fs.mkdir(sessionDir, { recursive: true });
  const dest = path.join(sessionDir, filename);
  try {
    await fs.writeFile(dest, Buffer.from(buffer), { flag: 'wx' });
  } catch (err) {
    if (!err || typeof err !== 'object' || (err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err;
    }
  }
  await writeImageMeta({ absPath: dest, sessionId, filename, lifecycle });
  return { url: buildUrl(sessionId, filename), filename };
}

function isReservedImageUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.startsWith(`${SCHEME}://`)) return false;
  try {
    return Object.hasOwn(RESERVED_HOSTS, decodeURIComponent(new URL(url).hostname));
  } catch {
    return false;
  }
}

function toSessionImageCacheKey(url: string): string | null {
  const parsed = parseSessionImageUrl(url);
  return parsed ? keyFor(parsed.sessionId, parsed.filename) : null;
}

function collectSessionImageUrls(value: unknown): string[] {
  const urls = new Set<string>();
  const visit = (item: unknown): void => {
    if (typeof item === 'string') {
      const matches = item.match(/\bxdt-image:\/\/[^\s"'<>()[\]{}]+/g);
      if (matches) {
        for (const match of matches) {
          if (toSessionImageCacheKey(match)) urls.add(match);
        }
      }
      const trimmed = item.trim();
      if (
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']'))
      ) {
        try {
          visit(JSON.parse(trimmed) as unknown);
        } catch {
        }
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (item && typeof item === 'object') {
      for (const child of Object.values(item as Record<string, unknown>)) {
        visit(child);
      }
    }
  };
  visit(value);
  return [...urls];
}

async function markFilesCommitted(urls: Iterable<string>): Promise<{
  marked: number;
  skipped: number;
  errors: number;
}> {
  let marked = 0;
  let skipped = 0;
  let errors = 0;
  const seen = new Set<string>();

  for (const url of urls) {
    const parsed = parseSessionImageUrl(url);
    if (!parsed) {
      skipped += 1;
      continue;
    }
    const key = keyFor(parsed.sessionId, parsed.filename);
    if (seen.has(key)) continue;
    seen.add(key);

    try {
      const absPath = absPathForSessionImage(parsed.sessionId, parsed.filename);
      await fs.access(absPath);
      await writeImageMeta({
        absPath,
        sessionId: parsed.sessionId,
        filename: parsed.filename,
        lifecycle: 'committed',
      });
      marked += 1;
    } catch {
      errors += 1;
    }
  }

  return { marked, skipped, errors };
}

async function sweepDraftImages(params: {
  referencedUrls?: Iterable<string>;
  createdBeforeMs: number;
}): Promise<SweepDraftImagesResult> {
  const result: SweepDraftImagesResult = {
    scanned: 0,
    removed: 0,
    removedDanglingMeta: 0,
    skippedReferenced: 0,
    skippedFresh: 0,
    skippedMissingMeta: 0,
    errors: 0,
  };
  const referencedKeys = new Set<string>();
  for (const url of params.referencedUrls ?? []) {
    const key = toSessionImageCacheKey(url);
    if (key) referencedKeys.add(key);
  }

  let sessionDirs: Array<import('node:fs').Dirent>;
  try {
    sessionDirs = await fs.readdir(getCacheRoot(), { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return result;
    throw err;
  }

  for (const sessionDir of sessionDirs) {
    if (!sessionDir.isDirectory()) continue;
    const sessionId = sessionDir.name;
    try {
      assertSafeSessionId(sessionId);
    } catch {
      continue;
    }

    const dir = getSessionDir(sessionId);
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      result.errors += 1;
      continue;
    }

    const fileNames = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (isMetaFilename(entry.name)) {
        const imageName = entry.name.slice(0, -META_SUFFIX.length);
        if (!fileNames.has(imageName)) {
          try {
            await fs.rm(path.join(dir, entry.name), { force: true });
            result.removedDanglingMeta += 1;
          } catch {
            result.errors += 1;
          }
        }
        continue;
      }

      result.scanned += 1;
      const filename = entry.name;
      const absPath = path.join(dir, filename);
      const meta = await readMeta(absPath);
      if (!meta) {
        result.skippedMissingMeta += 1;
        continue;
      }
      if (meta.lifecycle !== 'draft') continue;

      if (referencedKeys.has(keyFor(sessionId, filename))) {
        result.skippedReferenced += 1;
        continue;
      }

      const createdAt = Number.isFinite(meta.createdAt) ? meta.createdAt : 0;
      if (createdAt >= params.createdBeforeMs) {
        result.skippedFresh += 1;
        continue;
      }

      try {
        await fs.rm(absPath, { force: true });
        await fs.rm(metaPathFor(absPath), { force: true });
        result.removed += 1;
      } catch {
        result.errors += 1;
      }
    }
  }

  return result;
}

function resolveSafeInternal(url: string): { absPath: string; mimeType: string; rootDir: string } {
  if (typeof url !== 'string' || !url.startsWith(`${SCHEME}://`)) {
    throw new Error('xdt-image: invalid url');
  }
  if (url.includes('?') || url.includes('#')) {
    throw new Error('xdt-image: malformed url');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('xdt-image: malformed url');
  }
  if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    throw new Error('xdt-image: malformed url');
  }
  let host: string;
  let filename: string;
  try {
    host = decodeURIComponent(parsed.hostname);
    const pathnameRaw = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
    filename = decodeURIComponent(pathnameRaw);
  } catch {
    throw new Error('xdt-image: malformed url');
  }

  if (
    !host ||
    !filename ||
    host.includes('..') ||
    host.includes('\0') ||
    filename.includes('..') ||
    filename.includes('\0') ||
    filename.includes('/') ||
    filename.includes('\\') ||
    isMetaFilename(filename)
  ) {
    throw new Error('xdt-image: path out of bounds');
  }

  const reservedDirFn = RESERVED_HOSTS[host];
  if (reservedDirFn) {
    const baseDir = path.resolve(reservedDirFn());
    const absPath = path.resolve(baseDir, filename);
    if (!absPath.startsWith(baseDir + path.sep)) {
      throw new Error('xdt-image: path out of bounds');
    }
    const ext = path.extname(filename).toLowerCase();
    const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    return { absPath, mimeType, rootDir: baseDir };
  }

  const sessionId = host;
  try {
    assertSafeSessionId(sessionId);
  } catch {
    throw new Error('xdt-image: path out of bounds');
  }

  const cacheRoot = path.resolve(getCacheRoot());
  const absPath = path.resolve(getSessionDir(sessionId), filename);
  if (!absPath.startsWith(cacheRoot + path.sep)) {
    throw new Error('xdt-image: path out of bounds');
  }

  const ext = path.extname(filename).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  return { absPath, mimeType, rootDir: cacheRoot };
}

function resolveSafe(url: string): { absPath: string; mimeType: string } {
  const { absPath, mimeType } = resolveSafeInternal(url);
  return { absPath, mimeType };
}

function resolveRootForUrl(url: string): string {
  return resolveSafeInternal(url).rootDir;
}

function resolveSessionImageLenient(input: string): { absPath: string; mimeType: string } {
  let strictErr: unknown;
  try {
    return resolveSafe(input);
  } catch (err) {
    strictErr = err;
  }
  if (typeof input !== 'string' || input.includes('\0')) throw strictErr;

  const cacheRoot = path.resolve(getCacheRoot());
  const mimeFor = (name: string): string =>
    MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

  if (path.isAbsolute(input)) {
    const absPath = path.resolve(input);
    const rel = path.relative(cacheRoot, absPath);
    const parts = rel === '' ? [] : rel.split(path.sep);
    if (
      !rel.startsWith('..') &&
      !path.isAbsolute(rel) &&
      parts.length === 2 &&
      parts[0] !== '' &&
      parts[1] !== '' &&
      !parts[1].endsWith(META_SUFFIX)
    ) {
      return { absPath, mimeType: mimeFor(absPath) };
    }
    throw strictErr;
  }

  const droppedSession = input.match(/^xdt-image:\/\/([^/\\?#]+\.[A-Za-z0-9]+)$/);
  if (droppedSession) {
    const filename = droppedSession[1];
    let sessionDirs: string[] = [];
    try {
      sessionDirs = readdirSync(cacheRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
    }
    for (const dir of sessionDirs) {
      const candidate = path.join(cacheRoot, dir, filename);
      if (existsSync(candidate)) {
        return { absPath: candidate, mimeType: mimeFor(filename) };
      }
    }
  }

  throw strictErr;
}

async function readFile(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const { absPath, mimeType } = resolveSafe(url);
  const buffer = await fs.readFile(absPath);
  return { buffer, mimeType };
}

async function readAsBase64(url: string): Promise<{ base64: string; mimeType: string }> {
  const { absPath, mimeType } = resolveSafe(url);
  const buffer = await fs.readFile(absPath);
  return { base64: buffer.toString('base64'), mimeType };
}

async function removeFile(url: string, assertWritable: () => void = () => {}): Promise<void> {
  let absPath: string;
  try {
    absPath = resolveSafe(url).absPath;
  } catch {
    return;
  }
  const profile = getUserDataDir();
  await removePinnedMediaPath(profile, absPath, false, assertWritable);
  await removePinnedMediaPath(profile, `${absPath}.contents`, true, assertWritable);
  await removePinnedMediaPath(profile, metaPathFor(absPath), false, assertWritable);
}

async function removeSession(sessionId: string, assertWritable: () => void = () => {}): Promise<void> {
  assertSafeSessionId(sessionId);
  try {
    await removePinnedMediaPath(getUserDataDir(), getSessionDir(sessionId), true, assertWritable);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

return { parseSessionImageUrl, getCacheRoot, getSessionDir, copyFromPath, writeBuffer, writeBufferStable, isReservedImageUrl, toSessionImageCacheKey, collectSessionImageUrls, markFilesCommitted, sweepDraftImages, resolveSafe, resolveRootForUrl, resolveSessionImageLenient, readFile, readAsBase64, removeFile, removeSession };
}
