import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';

const SCHEME = 'xdt-video';

const RESERVED_HOSTS: Record<string, () => string> = {
  'lizi-art-media-videos': () =>
    path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'cc-agent', 'lizi-art-media', 'videos'),
};

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

const EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

function inferExt(mimeType?: string): string {
  if (mimeType && EXT_BY_MIME[mimeType]) return EXT_BY_MIME[mimeType];
  return '.mp4';
}

export function resolveSafe(url: string): { absPath: string; mimeType: string } {
  if (typeof url !== 'string' || !url.startsWith(`${SCHEME}://`)) {
    throw new Error('xdt-video: invalid url');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('xdt-video: malformed url');
  }
  let host: string;
  let filename: string;
  try {
    host = decodeURIComponent(parsed.hostname);
    const pathnameRaw = parsed.pathname.startsWith('/')
      ? parsed.pathname.slice(1)
      : parsed.pathname;
    filename = decodeURIComponent(pathnameRaw);
  } catch {
    throw new Error('xdt-video: malformed url');
  }

  if (
    !host ||
    !filename ||
    host.includes('..') ||
    host.includes('\0') ||
    filename.includes('..') ||
    filename.includes('\0') ||
    filename.includes('/') ||
    filename.includes('\\')
  ) {
    throw new Error('xdt-video: path out of bounds');
  }

  const reservedDirFn = RESERVED_HOSTS[host];
  if (!reservedDirFn) {
    throw new Error('xdt-video: unknown host');
  }
  const baseDir = path.resolve(reservedDirFn());
  const absPath = path.resolve(baseDir, filename);
  if (!absPath.startsWith(baseDir + path.sep)) {
    throw new Error('xdt-video: path out of bounds');
  }
  const ext = path.extname(filename).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  return { absPath, mimeType };
}

export async function readFile(url: string): Promise<{
  buffer: Buffer;
  mimeType: string;
}> {
  const { absPath, mimeType } = resolveSafe(url);
  const buffer = await fsp.readFile(absPath);
  return { buffer, mimeType };
}

export async function streamFile(url: string): Promise<{
  stream: NodeJS.ReadableStream;
  mimeType: string;
  size: number;
}> {
  const { absPath, mimeType } = resolveSafe(url);
  const stat = await fsp.stat(absPath);
  return { stream: fs.createReadStream(absPath), mimeType, size: stat.size };
}

export function getVideosDir(): string {
  return RESERVED_HOSTS['lizi-art-media-videos']();
}

export async function saveLiziArtVideo(
  buffer: Buffer,
  mimeType?: string,
): Promise<{
  fileId: string;
  filename: string;
  absPath: string;
  xdtVideoUrl: string;
  bytes: number;
}> {
  if (buffer.byteLength === 0) {
    throw new Error('video-cache: empty buffer');
  }
  const dir = getVideosDir();
  await fsp.mkdir(dir, { recursive: true });
  const fileId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const ext = inferExt(mimeType);
  const filename = `${fileId}${ext}`;
  const absPath = path.join(dir, filename);
  await fsp.writeFile(absPath, buffer);
  return {
    fileId,
    filename,
    absPath,
    xdtVideoUrl: `${SCHEME}://lizi-art-media-videos/${filename}`,
    bytes: buffer.byteLength,
  };
}
