import path from 'node:path';
import {
  PARALLAX_WALLPAPER_MAX_SCENE_BYTES,
  parseParallaxWallpaperScene,
  type ParallaxWallpaperScene,
} from '@cindy/maker-shared/parallax-wallpaper';
import { getSharp } from './utils/lazySharp.js';
import { readBoundedFileNoFollow } from './utils/readBoundedFile.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { sniffMediaMime } from './cindy-media/sniffMediaMime.js';

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export type PreparedSingleWallpaper = {
  kind: 'single';
  buffer: Buffer;
  mimeType: 'image/webp' | 'video/mp4';
};

export type PreparedParallaxWallpaper = {
  kind: 'parallax';
  scene: ParallaxWallpaperScene;
  layerBuffers: Buffer[];
  posterBuffer: Buffer;
};

export type PreparedWallpaper = PreparedSingleWallpaper | PreparedParallaxWallpaper;

export type WallpaperIngestFn = (params: {
  buffer: Uint8Array;
  mimeType: 'image/webp' | 'video/mp4' | 'application/json';
}) => Promise<{ url: string }>;

export async function prepareWallpaperImageCore(bytes: Buffer): Promise<Buffer> {
  if (!bytes.length || bytes.length > MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', 'Choose a PNG, JPEG or WebP image up to 20 MB');
  }
  try {
    const image = getSharp()(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (!['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) {
      throw new Error('Unsupported image');
    }
    return await image
      .rotate()
      .resize({ width: 3840, height: 3840, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer();
  } catch {
    throwIpcError('INVALID_PARAMS', 'Choose a valid PNG, JPEG or WebP image up to 40 megapixels');
  }
}

async function prepareParallaxLayerImage(
  bytes: Buffer,
): Promise<{ buffer: Buffer; width: number; height: number }> {
  if (!bytes.length || bytes.length > MAX_BYTES) {
    throwIpcError('INVALID_PARAMS', 'Choose a valid parallax scene with images up to 20 MB');
  }
  try {
    const image = getSharp()(bytes, { limitInputPixels: 40_000_000 });
    const metadata = await image.metadata();
    if (!['png', 'jpeg', 'webp'].includes(metadata.format ?? '')) {
      throw new Error('Unsupported layer image');
    }
    const { data, info } = await image
      .rotate()
      .resize({ width: 3840, height: 3840, fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .webp({ quality: 90, alphaQuality: 95 })
      .toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height };
  } catch {
    throwIpcError('INVALID_PARAMS', 'Choose a valid parallax scene with PNG, JPEG or WebP layers');
  }
}

export async function prepareParallaxWallpaperFile(file: string): Promise<PreparedParallaxWallpaper> {
  const bytes = await readBoundedFileNoFollow(file, PARALLAX_WALLPAPER_MAX_SCENE_BYTES, {
    nonBlocking: true,
  }).catch(() => null);
  if (!bytes) {
    throwIpcError('INVALID_PARAMS', 'Choose a valid parallax scene.json up to 64 KB');
  }
  let parsed: ParallaxWallpaperScene | null = null;
  try {
    parsed = parseParallaxWallpaperScene(JSON.parse(bytes.toString('utf8')), {
      fileMode: 'relative',
    });
  } catch {
    parsed = null;
  }
  if (!parsed) {
    throwIpcError('INVALID_PARAMS', 'Choose a valid parallax scene.json with 1 to 8 layers');
  }
  const sceneDir = path.resolve(path.dirname(file));
  const normalizedLayers: Array<{ buffer: Buffer; width: number; height: number }> = [];
  for (const layer of parsed.layers) {
    const layerPath = path.resolve(sceneDir, layer.file);
    if (!layerPath.startsWith(sceneDir + path.sep)) {
      throwIpcError('INVALID_PARAMS', 'Parallax layer path must stay inside the scene folder');
    }
    const layerBytes = await readBoundedFileNoFollow(layerPath, MAX_BYTES, {
      nonBlocking: true,
    }).catch(() => null);
    if (!layerBytes) {
      throwIpcError('INVALID_PARAMS', 'Unreadable parallax layer image');
    }
    normalizedLayers.push(await prepareParallaxLayerImage(layerBytes));
  }
  const baseWidth = normalizedLayers[0].width;
  const baseHeight = normalizedLayers[0].height;
  const overlays = await Promise.all(
    normalizedLayers.slice(1).map(async (layer) => {
      if (layer.width === baseWidth && layer.height === baseHeight) {
        return { input: layer.buffer, blend: 'over' as const };
      }
      const resized = await getSharp()(layer.buffer)
        .resize(baseWidth, baseHeight, { fit: 'fill' })
        .toBuffer();
      return { input: resized, blend: 'over' as const };
    }),
  );
  const posterBuffer =
    overlays.length > 0
      ? await getSharp()(normalizedLayers[0].buffer)
          .composite(overlays)
          .webp({ quality: 90 })
          .toBuffer()
      : await getSharp()(normalizedLayers[0].buffer).webp({ quality: 90 }).toBuffer();
  return {
    kind: 'parallax',
    scene: {
      ...parsed,
      width: baseWidth,
      height: baseHeight,
    },
    layerBuffers: normalizedLayers.map((layer) => layer.buffer),
    posterBuffer,
  };
}

export async function prepareWallpaperFileCore(file: string): Promise<PreparedWallpaper> {
  if (path.extname(file).toLowerCase() === '.json') {
    return prepareParallaxWallpaperFile(file);
  }
  let bytes: Buffer;
  try {
    const read = await readBoundedFileNoFollow(file, MAX_VIDEO_BYTES, {
      nonBlocking: true,
      maxBytesForPrefix: (prefix) =>
        sniffMediaMime(prefix)?.startsWith('image/') ? MAX_BYTES : MAX_VIDEO_BYTES,
    });
    if (!read) throw new Error('Unreadable wallpaper');
    bytes = read;
  } catch {
    throwIpcError('INVALID_PARAMS', 'Choose a local image up to 20 MB or MP4 video up to 100 MB');
  }
  const isVideo = sniffMediaMime(bytes) === 'video/mp4';
  const buffer = isVideo ? bytes : await prepareWallpaperImageCore(bytes);
  return { kind: 'single', buffer, mimeType: isVideo ? 'video/mp4' : 'image/webp' };
}

export async function ingestPreparedWallpaperCore(
  prepared: PreparedWallpaper,
  ingest: WallpaperIngestFn,
): Promise<{ url: string; fallbackUrl?: string }> {
  if (prepared.kind === 'single') {
    const media = await ingest({
      buffer: prepared.buffer,
      mimeType: prepared.mimeType,
    });
    return { url: media.url };
  }
  const poster = await ingest({
    buffer: prepared.posterBuffer,
    mimeType: 'image/webp',
  });
  const layerUrls: string[] = [];
  for (const buffer of prepared.layerBuffers) {
    const ingested = await ingest({ buffer, mimeType: 'image/webp' });
    layerUrls.push(ingested.url);
  }
  const canonicalScene: ParallaxWallpaperScene = {
    ...prepared.scene,
    poster: poster.url,
    layers: prepared.scene.layers.map((layer, index) => ({
      ...layer,
      file: layerUrls[index],
    })),
  };
  const sceneBlob = await ingest({
    buffer: Buffer.from(JSON.stringify(canonicalScene), 'utf8'),
    mimeType: 'application/json',
  });
  return { url: sceneBlob.url, fallbackUrl: poster.url };
}
