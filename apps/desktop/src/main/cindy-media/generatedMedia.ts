import fs from 'node:fs/promises';
import path from 'node:path';

import * as blobStore from './blobStore.desktop';
import { ingestMedia } from './ingest';
import type { LedgerDb } from './ledger';
import { generatedImageBytes, type GeneratedImageSource } from './generatedImageBytes';

export interface SavedBlobImage {
  fileId: string;
  filename: string;
  originalPath: string;
  xdtImageUrl: string;
  bytes: number;
}

export interface SavedBlobVideo {
  fileId: string;
  filename: string;
  originalPath: string;
  xdtVideoUrl: string;
  bytes: number;
  mime: string;
}

async function assertOnDisk(absPath: string, ref: string): Promise<void> {
  try {
    await fs.access(absPath);
  } catch {
    throw new Error(`art: referenced image missing on disk: ${ref}`);
  }
}

export function createBlobImageStorage(
  opts: {
    resolveLegacyImageRef: (ref: string) => { absPath: string };
  },
  db?: LedgerDb,
): {
  saveImage(b64: string, mime?: string): Promise<SavedBlobImage>;
  resolveImageRef(ref: string): Promise<string>;
} {
  async function saveImage(b64: string, mime?: string): Promise<SavedBlobImage> {
    if (typeof b64 !== 'string' || b64.length === 0) {
      throw new Error('art: empty base64 payload');
    }
    if (!mime) {
      throw new Error('art: storage mime is required');
    }
    const buffer = Buffer.from(b64, 'base64');
    if (buffer.byteLength === 0) {
      throw new Error('art: base64 decoded to empty buffer');
    }
    const written = await ingestMedia({ buffer, mimeType: mime, refs: [] }, db);
    const originalPath = blobStore.resolveSafe(written.url).absPath;
    return {
      fileId: written.hash,
      filename: `${written.hash}${written.ext}`,
      originalPath,
      xdtImageUrl: written.url,
      bytes: written.bytes,
    };
  }

  async function resolveImageRef(ref: string): Promise<string> {
    if (typeof ref !== 'string' || ref.length === 0) {
      throw new Error('art: empty image reference');
    }
    if (ref.startsWith('cindy-media://')) {
      const { absPath } = blobStore.resolveSafe(ref);
      await assertOnDisk(absPath, ref);
      return absPath;
    }
    if (ref.startsWith('xdt-image://')) {
      const { absPath } = opts.resolveLegacyImageRef(ref);
      await assertOnDisk(absPath, ref);
      return absPath;
    }
    if (path.isAbsolute(ref)) {
      try {
        await fs.access(ref);
      } catch {
        throw new Error(`art: file not found: ${ref}`);
      }
      return ref;
    }
    throw new Error(`art: unsupported image reference: ${ref}`);
  }

  return { saveImage, resolveImageRef };
}

export function normalizeGeneratedVideoMime(raw: string): string {
  const m = raw.split(';')[0].trim().toLowerCase();
  if (m.startsWith('video/') && blobStore.supportedMime(m)) return m;
  return 'video/mp4';
}

export function createBlobVideoStorage(db?: LedgerDb): {
  saveVideo(buffer: Buffer, mime: string): Promise<SavedBlobVideo>;
} {
  async function saveVideo(buffer: Buffer, mime: string): Promise<SavedBlobVideo> {
    if (!buffer || buffer.byteLength === 0) {
      throw new Error('art: empty video buffer');
    }
    if (!mime) {
      throw new Error('art: storage mime is required');
    }
    const written = await ingestMedia(
      { buffer, mimeType: normalizeGeneratedVideoMime(mime), refs: [] },
      db,
    );
    const originalPath = blobStore.resolveSafe(written.url).absPath;
    return {
      fileId: written.hash,
      filename: `${written.hash}${written.ext}`,
      originalPath,
      xdtVideoUrl: written.url,
      bytes: written.bytes,
      mime: written.mimeType,
    };
  }
  return { saveVideo };
}

export {
  MAX_GENERATED_IMAGE_BYTES,
  generatedImageBytes,
  readGeneratedImageFile,
  type GeneratedImageSource,
} from './generatedImageBytes';

export function safeGeneratedImageFilename(raw: string): string {
  try {
    const parsed =
      raw.startsWith('xdt-image://') || raw.startsWith('cindy-media://')
        ? new URL(raw).pathname
        : raw;
    const base = path.basename(decodeURIComponent(parsed));
    if (base && path.extname(base)) return base;
  } catch {
  }
  return 'generated-image.png';
}

export async function materializeGeneratedImage(
  data: GeneratedImageSource,
  deps: {
    verifyManagedUrl: (url: string) => Promise<void>;
    ingestFromPath: (params: { sourcePath: string; originalName?: string }) => Promise<{ url: string; filename: string }>;
    ingestBuffer: (params: { buffer: Uint8Array; mimeType: string }) => Promise<{ url: string; filename: string }>;
  },
): Promise<{ url: string; filename: string } | null> {
  const bytes = generatedImageBytes(data);
  if (bytes) return deps.ingestBuffer(bytes);
  if (data.pathOrigin === 'remote-agent') throw new Error('REMOTE_SOURCE_REQUIRED');
  if (data.url?.startsWith('xdt-image://') || data.url?.startsWith('cindy-media://')) {
    try {
      await deps.verifyManagedUrl(data.url);
    } catch (error) {
      if (!data.path) throw error;
      return deps.ingestFromPath({ sourcePath: data.path, originalName: safeGeneratedImageFilename(data.path) });
    }
    return { url: data.url, filename: safeGeneratedImageFilename(data.url) };
  }
  if (data.path) {
    return deps.ingestFromPath({
      sourcePath: data.path,
      originalName: safeGeneratedImageFilename(data.path),
    });
  }
  return null;
}
