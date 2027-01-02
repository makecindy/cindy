import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { createReservedMediaResolver, RESERVED_VIDEO_MIME_BY_EXT, reservedVideoHosts } from './reservedMediaUrlCore.js';

const SCHEME = 'xdt-video';

const RESERVED_HOSTS = reservedVideoHosts(() => resolveBusinessUserDataDir(app.getPath('userData')));

const MIME_BY_EXT = RESERVED_VIDEO_MIME_BY_EXT;

const resolveReserved = createReservedMediaResolver(SCHEME, RESERVED_HOSTS, MIME_BY_EXT);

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
  return resolveReserved(url);
}

export async function openVideoFile(url: string) {
  const { absPath, mimeType } = resolveSafe(url);
  const file = await fsp.open(absPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw Object.assign(new Error('Not a video file'), { code: 'ENOENT' });
    return { file, totalSize: stat.size, mimeType };
  } catch (error) {
    await file.close();
    throw error;
  }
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
