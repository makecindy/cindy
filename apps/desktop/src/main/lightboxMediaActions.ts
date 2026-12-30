import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { parseBase64DataUrl } from '@cindy/maker-shared';

import { isDangerousAttachmentName } from '../shared/attachmentSafety';
import { parseRemoteMediaUrl } from '../shared/remoteMediaUrl';

import { isIpcErrorCode } from '../shared/ipc-errors';
import { resolveExistingLocalPathWithPercentFallback } from './percentEncodedPathCore.js';
import { throwIpcError } from './utils/ipcValidate';

export type LightboxMediaSource =
  | { kind: 'image-cache'; url: string }
  | { kind: 'local-file'; absPath: string }
  | { kind: 'http'; url: string }
  | { kind: 'data'; mimeType: string; base64: string }
  | { kind: 'remote-media'; url: string }
  | { kind: 'unsupported' };

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
};

export function classifyLightboxMediaUrl(url: string, forSave = false): LightboxMediaSource {
  if (typeof url !== 'string' || url.length === 0) return { kind: 'unsupported' };
  if (forSave && url.startsWith('xdt-video://')) return { kind: 'image-cache', url };
  if (url.startsWith('xdt-image://')) return { kind: 'image-cache', url };
  if (url.startsWith('cindy-media://')) return { kind: 'image-cache', url };
  if (url.startsWith('xdt-file://')) {
    try {
      const parsed = new URL(url);
      const raw = parsed.searchParams.get('path');
      if (!raw) return { kind: 'unsupported' };
      const isAbsolute = /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/');
      if (!isAbsolute) return { kind: 'unsupported' };
      const resolved = path.resolve(raw);
      const normalizedInput = path.normalize(raw);
      const eq =
        process.platform === 'win32'
          ? resolved.toLowerCase() === normalizedInput.toLowerCase()
          : resolved === normalizedInput;
      if (!eq) return { kind: 'unsupported' };
      if (
        (!forSave && !IMAGE_EXTS.has(path.extname(resolved).toLowerCase())) ||
        (forSave && isDangerousAttachmentName(resolved))) {
        return { kind: 'unsupported' };
      }
      return { kind: 'local-file', absPath: resolved };
    } catch {
      return { kind: 'unsupported' };
    }
  }
  if (url.startsWith('http://') || url.startsWith('https://')) {
    return { kind: 'http', url };
  }
  if (url.startsWith('cindy-remote-media://')) {
    return { kind: 'remote-media', url };
  }
  if (url.startsWith('data:')) {
    const parsed = parseBase64DataUrl(url, /^data:(image\/[a-z0-9+.-]+);base64$/i);
    if (!parsed) return { kind: 'unsupported' };
    return { kind: 'data', mimeType: parsed.header[1].toLowerCase(), base64: parsed.payload };
  }
  return { kind: 'unsupported' };
}

export function mimeTypeForExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? 'image/png';
}

export function extForMimeType(mimeType: string): string {
  return EXT_BY_MIME[mimeType.toLowerCase()] ?? '.png';
}

export function suggestSaveFileName(
  source: LightboxMediaSource,
  resolvedAbsPath: string | null,
  now: number,
): string {
  if ((source.kind === 'image-cache' || source.kind === 'local-file') && resolvedAbsPath) {
    return path.basename(resolvedAbsPath);
  }
  if (source.kind === 'http') {
    try {
      const pathname = new URL(source.url).pathname;
      const base = decodeURIComponent(pathname.split('/').filter(Boolean).pop() ?? '');
      if (base && IMAGE_EXTS.has(path.extname(base).toLowerCase())) return base;
    } catch {
    }
    return `image-${now}.png`;
  }
  if (source.kind === 'data') {
    return `image-${now}${extForMimeType(source.mimeType)}`;
  }
  return `image-${now}.png`;
}

export const REMOTE_IMAGE_MAX_BYTES = 100 * 1024 * 1024;

export function decodeDataImageOrThrow(base64: string): Buffer {
  if ((base64.length * 3) / 4 > REMOTE_IMAGE_MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', '图片过大');
  }
  return Buffer.from(base64, 'base64');
}

export const CACHEABLE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const CACHEABLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function sniffImageMime(buffer: Buffer): string | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 4) === 'GIF8') {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export async function collectStreamWithLimit(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      throw new Error('图片过大,无法下载');
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

export interface LightboxLocalSourceStat {
  dev: bigint;
  ino: bigint;
  isFile(): boolean;
}

export interface LightboxOpenedLocalSource {
  readStat(): Promise<LightboxLocalSourceStat>;
  copyTo(targetPath: string): Promise<void>;
  close(): Promise<void>;
}

function isSameLocalSource(
  expected: LightboxLocalSourceStat,
  actual: LightboxLocalSourceStat,
): boolean {
  return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

export interface LightboxMediaDeps {
  isPathAllowed(absPath: string): boolean;
  realpath(absPath: string): Promise<string>;
  resolveImageCacheUrl(url: string): { absPath: string; mimeType: string };
  cacheImageFromPath(params: {
    sessionId: string;
    sourcePath: string;
    originalName: string;
    lifecycle: 'draft';
  }): Promise<{ url: string; filename: string }>;
  cacheImageFromBuffer(params: {
    sessionId: string;
    buffer: Uint8Array;
    mimeType: string;
    suggestedName?: string;
    lifecycle: 'draft';
  }): Promise<{ url: string; filename: string }>;
  showSaveDialog(opts: {
    defaultPath: string }): Promise<{ canceled: boolean; filePath?: string }>;
  openPath(absPath: string): Promise<string>;
  readFile(absPath: string): Promise<Buffer>;
  fetchRemoteImage(url: string): Promise<{ buffer: Buffer; mimeType?: string }>;
  fetchRemoteMediaImage(url: string): Promise<{ buffer: Buffer; mimeType: string }>;
  saveRemoteMedia(source: { kind: 'http' | 'remote-media'; url: string }, destination: string): Promise<void>;
  getTempDir(): string;
  fileExists(absPath: string): boolean;
  statSize(absPath: string): Promise<number>;
  statSource?(absPath: string): Promise<LightboxLocalSourceStat>;
  openSource?(absPath: string): Promise<LightboxOpenedLocalSource>;
  copyFile(src: string, dest: string): Promise<void>;
  writeFile(dest: string, data: Buffer): Promise<void>;
  getDownloadsDir(): string;
  now(): number;
}

export interface CacheForSessionResult {
  url: string;
  name: string;
  ext: string;
  mimeType: string;
  size: number;
}

export interface LightboxMediaHandlers {
  openWithDefaultApp(params: { url: string }): Promise<void>;
  saveAs(params: { url: string; exactPath?: boolean }): Promise<{ canceled: boolean; savedPath?: string }>;
  cacheForSession(params: {
    url: string;
    sessionId: string }): Promise<CacheForSessionResult>;
  readImageBytes(params: { url: string }): Promise<{ base64: string; mimeType: string }>;
}

function rethrowIfIpcError(err: unknown): void {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    isIpcErrorCode((err as { code?: unknown }).code)
  ) {
    throw err;
  }
}

function resolveLocalSourceOrThrow(
  source: LightboxMediaSource,
  deps: LightboxMediaDeps,
  forSave = false,
  allowPercentFallback = true,
): string {
  let absPath: string;
  if (source.kind === 'image-cache') {
    try {
      absPath = deps.resolveImageCacheUrl(source.url).absPath;
    } catch (err) {
      throwIpcError('INVALID_PARAMS', err instanceof Error ? err.message : String(err));
    }
  } else if (source.kind === 'local-file') {
    absPath = source.absPath;
  } else {
    throwIpcError('INVALID_PARAMS', 'not a local media source');
  }
  const resolved = resolveExistingLocalPathWithPercentFallback(absPath, {
    allowFallback: allowPercentFallback && source.kind === 'local-file',
    isAllowed: deps.isPathAllowed,
    exists: deps.fileExists,
    validateFallback: (candidate) =>
      forSave
        ? !isDangerousAttachmentName(candidate)
        : IMAGE_EXTS.has(path.extname(candidate).toLowerCase()),
  });
  if (!resolved.ok) {
    if (resolved.reason === 'denied') {
      throwIpcError('PERMISSION_DENIED', '不允许访问该路径');
    }
    if (resolved.reason === 'invalid') {
      throwIpcError('INVALID_PARAMS', 'unsupported media source');
    }
    throwIpcError('NOT_FOUND', '文件不存在');
  }
  return resolved.absPath;
}

async function fetchRemoteBytes(
  source: Extract<LightboxMediaSource, { kind: 'http' | 'remote-media' }>,
  deps: Pick<LightboxMediaDeps, 'fetchRemoteImage' | 'fetchRemoteMediaImage'>,
): Promise<{ buffer: Buffer; mimeType?: string }> {
  return source.kind === 'http'
    ? deps.fetchRemoteImage(source.url)
    : deps.fetchRemoteMediaImage(source.url);
}

export async function prepareSessionImageBytes(
  source: Extract<LightboxMediaSource, { kind: 'data' | 'http' | 'remote-media' }>,
  deps: Pick<LightboxMediaDeps, 'fetchRemoteImage' | 'fetchRemoteMediaImage' | 'now'>,
) {
  const bytes =
    source.kind === 'http' || source.kind === 'remote-media'
      ? await fetchRemoteBytes(source, deps)
      : { buffer: decodeDataImageOrThrow(source.base64), mimeType: source.mimeType };
  const mimeType =
    source.kind === 'data'
      ? source.mimeType
      : bytes.mimeType && CACHEABLE_IMAGE_MIMES.has(bytes.mimeType)
        ? bytes.mimeType
        : sniffImageMime(bytes.buffer);
  if (!mimeType || !CACHEABLE_IMAGE_MIMES.has(mimeType)) {
    throwIpcError('INVALID_PARAMS', '该图片格式暂不支持发送到对话');
  }
  const ext = extForMimeType(mimeType);
  const name = suggestSaveFileName(source, null, deps.now());
  return { buffer: bytes.buffer, mimeType, ext, name };
}

export function createLightboxMediaHandlers(deps: LightboxMediaDeps): LightboxMediaHandlers {
  return {
    async openWithDefaultApp(params) {
      const source = classifyLightboxMediaUrl(params?.url ?? '');
      if (source.kind === 'remote-media') {
        try {
          const { buffer, mimeType } = await deps.fetchRemoteMediaImage(source.url);
          const sniffed = sniffImageMime(buffer) ?? mimeType;
          const urlHash = createHash('sha256').update(source.url).digest('hex').slice(0, 16);
          const tmpPath = path.join(
            deps.getTempDir(),
            `xdt-remote-image-${urlHash}${extForMimeType(sniffed)}`,
          );
          await deps.writeFile(tmpPath, buffer);
          const errMsg = await deps.openPath(tmpPath);
          if (errMsg) throwIpcError('INTERNAL', errMsg);
        } catch (err) {
          rethrowIfIpcError(err);
          throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
        }
        return;
      }
      const absPath = resolveLocalSourceOrThrow(source, deps);
      const errMsg = await deps.openPath(absPath);
      if (errMsg) throwIpcError('INTERNAL', errMsg);
    },

    async readImageBytes(params) {
      const source = classifyLightboxMediaUrl(params?.url ?? '');
      if (source.kind === 'local-file') {
        const absPath = resolveLocalSourceOrThrow(source, deps);
        try {
          if ((await deps.statSize(absPath)) > REMOTE_IMAGE_MAX_BYTES) {
            throwIpcError('INVALID_PARAMS', '图片过大');
          }
          const buffer = await deps.readFile(absPath);
          const mime =
            MIME_BY_EXT[path.extname(absPath).toLowerCase()] ?? sniffImageMime(buffer);
          if (!mime) {
            throwIpcError('INVALID_PARAMS', '目标不是可识别的图片');
          }
          return { base64: buffer.toString('base64'), mimeType: mime };
        } catch (err) {
          rethrowIfIpcError(err);
          throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
        }
      }
      if (source.kind !== 'http' && source.kind !== 'remote-media') {
        throwIpcError(
          'INVALID_PARAMS',
          'readImageBytes 仅面向 local-file / http / remote-media 源',
        );
      }
      try {
        const { buffer, mimeType } = await fetchRemoteBytes(source, deps);
        const resolvedMime =
          mimeType && CACHEABLE_IMAGE_MIMES.has(mimeType)
            ? mimeType
            : (sniffImageMime(buffer) ?? mimeType);
        if (!resolvedMime || !resolvedMime.startsWith('image/')) {
          throwIpcError('INVALID_PARAMS', '目标不是可识别的图片');
        }
        return { base64: buffer.toString('base64'), mimeType: resolvedMime };
      } catch (err) {
        rethrowIfIpcError(err);
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
    },

    async saveAs(params) {
      const source = classifyLightboxMediaUrl(params?.url ?? '', true);
      if (source.kind === 'unsupported') {
        throwIpcError('INVALID_PARAMS', 'unsupported media source');
      }

      let localAbsPath: string | null = null;
      let validatedLocalStat: LightboxLocalSourceStat | null = null;
      if (source.kind === 'image-cache' || source.kind === 'local-file') {
        localAbsPath = resolveLocalSourceOrThrow(source, deps, true, params?.exactPath !== true);
        try {
          localAbsPath = await deps.realpath(localAbsPath);
          if (!deps.isPathAllowed(localAbsPath) || isDangerousAttachmentName(localAbsPath))
            throwIpcError('PERMISSION_DENIED', '不允许访问该路径');
          if (deps.statSource) {
            validatedLocalStat = await deps.statSource(localAbsPath);
            if (!validatedLocalStat.isFile()) {
              throwIpcError('NOT_FOUND', '文件不存在');
            }
          }
        } catch (err) {
          rethrowIfIpcError(err);
          throwIpcError('NOT_FOUND', '文件不存在');
        }
      }

      let suggested = suggestSaveFileName(source, localAbsPath, deps.now());
      if (source.kind === 'http' || source.kind === 'remote-media') {
        suggested = `media-${deps.now()}.bin`;
        try {
          const original = source.kind === 'remote-media'
            ? parseRemoteMediaUrl(source.url)?.origUrl
            : source.url;
          if (original) {
            const parsed = new URL(original);
            const originalPath = parsed.searchParams.get('path');
            const base = originalPath
              ? originalPath.split(/[\\/]/).pop() ?? ''
              : decodeURIComponent(parsed.pathname.split('/').pop() ?? '');
            if (base && base !== '.' && base !== '..' && base.length <= 200 &&
                !/[<>:"|?*\\/\x00-\x1f\x7f]/.test(base) && !/[. ]$/.test(base) &&
                !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base) &&
                !isDangerousAttachmentName(base)) suggested = base;
          }
        } catch {
        }
      }

      const { canceled, filePath } = await deps.showSaveDialog({
        defaultPath: path.join(deps.getDownloadsDir(), suggested),
      });
      if (canceled || !filePath) return { canceled: true };

      let openedSource: LightboxOpenedLocalSource | null = null;
      try {
        if (localAbsPath) {
          if (deps.openSource && validatedLocalStat) {
            openedSource = await deps.openSource(localAbsPath);
            const openedStat = await openedSource.readStat();
            if (!openedStat.isFile()) {
              throwIpcError('NOT_FOUND', '文件不存在');
            }
            if (!isSameLocalSource(validatedLocalStat, openedStat)) {
              throwIpcError('PERMISSION_DENIED', '不允许访问该路径');
            }
            let sameAsSource = false;
            if (deps.statSource) {
              const targetStat = await deps.statSource(filePath).catch(() => null);
              if (targetStat && isSameLocalSource(openedStat, targetStat)) {
                sameAsSource = true;
              }
            }
            if (!sameAsSource) {
              const resolvedTarget = await deps.realpath(filePath).catch(() => null);
              if (resolvedTarget && resolvedTarget === localAbsPath) {
                sameAsSource = true;
              }
            }
            if (!sameAsSource) {
              await openedSource.copyTo(filePath);
            }
          } else {
            await deps.copyFile(localAbsPath, filePath);
          }
        } else if (source.kind === 'http' || source.kind === 'remote-media') {
          await deps.saveRemoteMedia(source, filePath);
        } else if (source.kind === 'data') {
          await deps.writeFile(filePath, decodeDataImageOrThrow(source.base64));
        }
      } catch (err) {
        rethrowIfIpcError(err);
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') throwIpcError('NOT_FOUND', '文件不存在');
        if (code === 'ELOOP') throwIpcError('PERMISSION_DENIED', '不允许访问该路径');
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      } finally {
        if (openedSource) await openedSource.close().catch(() => undefined);
      }
      return { canceled: false, savedPath: filePath };
    },

    async cacheForSession(params) {
      const sessionId = params?.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      const source = classifyLightboxMediaUrl(params?.url ?? '');
      if (source.kind === 'unsupported') {
        throwIpcError('INVALID_PARAMS', 'unsupported media source');
      }

      if (source.kind === 'image-cache' || source.kind === 'local-file') {
        const absPath = resolveLocalSourceOrThrow(source, deps);
        const name = path.basename(absPath);
        const ext = path.extname(absPath).toLowerCase();
        if (!CACHEABLE_IMAGE_EXTS.has(ext)) {
          throwIpcError('INVALID_PARAMS', '该图片格式暂不支持发送到对话');
        }
        try {
          const [cached, size] = await Promise.all([
            deps.cacheImageFromPath({
              sessionId,
              sourcePath: absPath,
              originalName: name,
              lifecycle: 'draft',
            }),
            deps.statSize(absPath),
          ]);
          return { url: cached.url, name, ext, mimeType: mimeTypeForExt(ext), size };
        } catch (err) {
          rethrowIfIpcError(err);
          throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
        }
      }

      try {
        const { buffer, mimeType, ext, name } = await prepareSessionImageBytes(source, deps);
        const cached = await deps.cacheImageFromBuffer({
          sessionId,
          buffer,
          mimeType,
          suggestedName: name,
          lifecycle: 'draft',
        });
        return { url: cached.url, name, ext, mimeType, size: buffer.byteLength };
      } catch (err) {
        rethrowIfIpcError(err);
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
    },
  };
}
