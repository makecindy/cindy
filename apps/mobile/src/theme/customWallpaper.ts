import * as fs from 'expo-file-system/legacy';
import { randomUUID } from 'expo-crypto';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import type { ImagePickerAsset } from 'expo-image-picker';
import type { VideoThumbnail } from 'expo-video';
import {
  PARALLAX_WALLPAPER_MAX_SCENE_BYTES,
  parseParallaxWallpaperScene,
} from '@cindy/maker-shared/parallax-wallpaper';
import type {
  CustomWallpaper,
  CustomWallpaperFile,
  MobileParallaxSceneAsset,
} from './wallpaper';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function directory(id: string) {
  if (!fs.documentDirectory || !uuid.test(id)) throw new Error('Invalid wallpaper directory');
  return fs.documentDirectory + 'wallpapers/' + id + '/';
}

function resolveFiles(
  file: CustomWallpaperFile,
  parallaxScene: MobileParallaxSceneAsset | null = null,
): CustomWallpaper {
  const dir = directory(file.id);
  return {
    ...file,
    imageUri: dir + 'poster.jpg',
    videoUri: file.video ? dir + 'loop.' + file.video : null,
    ...(parallaxScene ? { parallaxScene } : {}),
  };
}

async function restoreParallaxScene(dir: string): Promise<MobileParallaxSceneAsset | null> {
  const sceneUri = dir + 'scene.json';
  const info = await fs.getInfoAsync(sceneUri);
  if (!info.exists || info.isDirectory || info.size <= 0 || info.size > PARALLAX_WALLPAPER_MAX_SCENE_BYTES) {
    return null;
  }
  let parsed;
  try {
    const text = await fs.readAsStringAsync(sceneUri);
    parsed = parseParallaxWallpaperScene(JSON.parse(text), { fileMode: 'relative' });
  } catch {
    return null;
  }
  if (!parsed) return null;
  const layers = [];
  for (const layer of parsed.layers) {
    const uri = dir + layer.file;
    const layerInfo = await fs.getInfoAsync(uri);
    if (!layerInfo.exists || layerInfo.isDirectory) return null;
    layers.push({
      source: { uri },
      z: layer.z,
      ...(layer.blur !== undefined ? { blur: layer.blur } : {}),
      ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
    });
  }
  return { scene: parsed, layers };
}

export async function restoreCustomWallpaper(value: Partial<CustomWallpaperFile> | null): Promise<CustomWallpaper | null> {
  if (!value || typeof value.id !== 'string' || !uuid.test(value.id)
    || typeof value.width !== 'number' || !(value.width > 0 && value.width <= 3840)
    || typeof value.height !== 'number' || !(value.height > 0 && value.height <= 3840)
    || !(value.video === null || value.video === 'mov' || value.video === 'mp4' || value.video === 'm4v')) return null;
  const parallax = value.parallax === true;
  const dir = directory(value.id);
  const file = resolveFiles({
    id: value.id,
    width: value.width,
    height: value.height,
    video: value.video,
    ...(parallax ? { parallax: true } : {}),
  });
  if (!(await fs.getInfoAsync(file.imageUri)).exists) return null;
  if (file.videoUri && !(await fs.getInfoAsync(file.videoUri)).exists) {
    return { ...file, video: null, videoUri: null };
  }
  if (parallax) {
    const scene = await restoreParallaxScene(dir);
    if (!scene) return { ...file, parallax: false, parallaxScene: null };
    return { ...file, parallax: true, parallaxScene: scene };
  }
  return file;
}

export async function prepareCustomParallaxWallpaper(params: {
  sceneJson: unknown;
  layerUris: readonly string[];
  posterUri?: string;
}): Promise<CustomWallpaper> {
  const parsed = parseParallaxWallpaperScene(params.sceneJson, { fileMode: 'relative' });
  if (!parsed || parsed.layers.length !== params.layerUris.length) {
    throw new Error('INVALID_PARALLAX_SCENE');
  }
  const id = randomUUID();
  const dir = directory(id);
  try {
    await fs.makeDirectoryAsync(dir, { intermediates: true });
    const normalizedLayers = [];
    const layerAssets = [];
    for (let i = 0; i < parsed.layers.length; i++) {
      const sourceUri = params.layerUris[i];
      const info = await fs.getInfoAsync(sourceUri);
      if (!info.exists || info.isDirectory || info.size <= 0) throw new Error('Unreadable parallax layer');
      if (info.size > 20 * 1024 * 1024) throw new Error('WALLPAPER_TOO_LARGE');
      const ext = sourceUri.split('.').pop()?.toLowerCase();
      const safeExt = ext === 'png' || ext === 'jpg' || ext === 'jpeg' ? ext : 'webp';
      const fileName = `L${i + 1}.${safeExt}`;
      const destination = dir + fileName;
      await fs.copyAsync({ from: sourceUri, to: destination });
      normalizedLayers.push({ ...parsed.layers[i], file: fileName });
      layerAssets.push({
        source: { uri: destination },
        z: parsed.layers[i].z,
        ...(parsed.layers[i].blur !== undefined ? { blur: parsed.layers[i].blur } : {}),
        ...(parsed.layers[i].opacity !== undefined ? { opacity: parsed.layers[i].opacity } : {}),
      });
    }
    const poster = dir + 'poster.jpg';
    const size = await savePoster(params.posterUri ?? params.layerUris[0], poster);
    const canonicalScene = {
      ...parsed,
      width: size.width,
      height: size.height,
      layers: normalizedLayers,
    };
    await fs.writeAsStringAsync(dir + 'scene.json', JSON.stringify(canonicalScene));
    return resolveFiles(
      { id, video: null, parallax: true, ...size },
      { scene: canonicalScene, layers: layerAssets },
    );
  } catch (error) {
    await discardCustomWallpaper(id).catch(() => undefined);
    throw error;
  }
}

export function discardCustomWallpaper(id: string) {
  return fs.deleteAsync(directory(id), { idempotent: true });
}

export async function cleanUnusedCustomWallpapers(keep?: string | Iterable<string>) {
  if (!fs.documentDirectory) return;
  const keepIds = typeof keep === 'string' ? new Set([keep]) : keep ? new Set(keep) : new Set<string>();
  const root = fs.documentDirectory + 'wallpapers/';
  if (!(await fs.getInfoAsync(root)).exists) return;
  for (const id of await fs.readDirectoryAsync(root)) {
    if (!keepIds.has(id) && uuid.test(id)) await discardCustomWallpaper(id);
  }
}

async function savePoster(source: string | VideoThumbnail, destination: string) {
  const context = ImageManipulator.manipulate(source, { maxWidth: 3840, maxHeight: 3840 });
  try {
    const image = await context.renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.9 });
      try {
        await fs.moveAsync({ from: saved.uri, to: destination });
        return { width: saved.width, height: saved.height };
      } finally {
        await fs.deleteAsync(saved.uri, { idempotent: true }).catch(() => undefined);
      }
    } finally { image.release(); }
  } finally { context.release(); }
}

async function saveVideoPoster(videoUri: string, destination: string) {
  const { createVideoPlayer } = await import('expo-video');
  const player = createVideoPlayer(null);
  try {
    await player.replaceAsync(videoUri);
    const [frame] = await player.generateThumbnailsAsync([0], { maxWidth: 2560, maxHeight: 2560 });
    if (!frame) throw new Error('Video has no frame');
    try { return await savePoster(frame, destination); }
    finally { frame.release(); }
  } finally { player.release(); }
}

export async function prepareCustomWallpaper(asset: ImagePickerAsset): Promise<CustomWallpaper> {
  const id = randomUUID();
  const dir = directory(id);
  try {
    const video = asset.type === 'video';
    const info = await fs.getInfoAsync(asset.uri);
    if (!info.exists || info.isDirectory || info.size <= 0) throw new Error('Unreadable wallpaper');
    if (info.size > (video ? 100 : 20) * 1024 * 1024) throw new Error('WALLPAPER_TOO_LARGE');
    const ext = asset.uri.split('.').pop()?.toLowerCase();
    const format = video ? (ext === 'mov' || ext === 'm4v' ? ext : 'mp4') : null;
    await fs.makeDirectoryAsync(dir, { intermediates: true });
    const poster = dir + 'poster.jpg';
    let size;
    if (format) {
      const videoUri = dir + 'loop.' + format;
      await fs.copyAsync({ from: asset.uri, to: videoUri });
      size = await saveVideoPoster(videoUri, poster);
    } else {
      size = await savePoster(asset.uri, poster);
    }
    return resolveFiles({ id, video: format, ...size });
  } catch (error) {
    await discardCustomWallpaper(id).catch(() => undefined);
    throw error;
  } finally {
    if (fs.cacheDirectory && asset.uri.startsWith(fs.cacheDirectory + 'ImagePicker/')) {
      await fs.deleteAsync(asset.uri, { idempotent: true }).catch(() => undefined);
    }
  }
}
