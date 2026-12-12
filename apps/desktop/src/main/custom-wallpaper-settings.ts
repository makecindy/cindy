import {
  extractParallaxSceneWebpUrls,
  PARALLAX_WALLPAPER_MAX_SCENE_BYTES,
  parseParallaxWallpaperScene,
} from '@cindy/maker-shared/parallax-wallpaper';
import { referencedPlaylistMedia } from './wallpaper-playlist-store.js';
import { app } from 'electron';
import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {
  isCustomWallpaperParallax,
  normalizeCustomWallpaperUrl,
} from '../shared/appearanceSettings.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { createLogger } from './logger.js';
import manifest from '../shared/wallpaper-video-manifest.json';
import {
  blobUrl,
  hasContainedBlobSync,
  parseClientWallpaperUrl,
  resolveHashRef,
} from './cindy-media/blobStore.desktop.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';
import { parsePluginAppearanceSource, type PluginAppearanceSource } from '../shared/pluginAppearance.js';
import { readReferencedCompanionWallpaperUrls } from './companion-wallpaper-settings.js';

const filePath = () => path.join(app.getPath('userData'), 'custom-wallpaper.json');
let appearanceWallpaperReferences: () => string[] = () => [];
export function configureAppearanceWallpaperReferences(read: () => string[]): void {
  appearanceWallpaperReferences = read;
}

export const customWallpaperStore = createOverrideSettingsFile<{ url: string; fallbackUrl?: string; pluginSource?: PluginAppearanceSource }>({
  filePath,
  defaults: { url: '' },
  normalize: (raw) => {
    const value = raw as { url?: unknown; fallbackUrl?: unknown; pluginSource?: unknown };
    const fallbackUrl = normalizeCustomWallpaperUrl(value?.fallbackUrl);
    const pluginSource = parsePluginAppearanceSource(value?.pluginSource);
    return { url: normalizeCustomWallpaperUrl(value?.url), ...(fallbackUrl ? { fallbackUrl } : {}), ...(pluginSource ? { pluginSource } : {}) };
  },
  log: createLogger('custom-wallpaper-settings'),
  label: 'custom-wallpaper',
  maxBytes: 4096,
  preserveUnreadableFile: true,
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export function readCustomWallpaperUrl(): string {
  customWallpaperStore.invalidateIfChanged();
  return customWallpaperStore.read().url;
}

export function readReferencedClientWallpaperUrls(): string[] {
  let customUrl = '';
  let fallbackUrl = '';
  let exists = true;
  try {
    fs.lstatSync(filePath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    exists = false;
  }
  if (exists) {
    const bytes = readBoundedFileNoFollowSync(filePath(), 4096);
    if (!bytes) throw new Error('Cannot read client wallpaper references');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new Error('Invalid client wallpaper references');
    const url = (raw as { url?: unknown }).url;
    customUrl = normalizeCustomWallpaperUrl(url);
    if (url !== undefined && url !== '' && !customUrl)
      throw new Error('Invalid client wallpaper reference');
    const fallback = (raw as { fallbackUrl?: unknown }).fallbackUrl;
    fallbackUrl = normalizeCustomWallpaperUrl(fallback);
    if (fallback !== undefined && fallback !== '' && !fallbackUrl) throw new Error('Invalid client wallpaper fallback');
  }
  const directUrls = [
    customUrl,
    fallbackUrl,
    ...referencedPlaylistMedia(),
    ...readReferencedCompanionWallpaperUrls(),
    ...appearanceWallpaperReferences(),
    ...Object.values(manifest)
      .filter((item) => item.delivery === 'cdn')
      .flatMap((item) => [
        ...('sha256' in item ? [blobUrl(item.sha256, '.mp4', 'client-wallpaper')] : []),
        ...(item.image ? [blobUrl(item.image.sha256, '.webp', 'client-wallpaper')] : []),
        ...('parallax' in item && item.parallax
          ? (() => {
              const layerUrls = item.parallax.layers.map((layer) =>
                blobUrl(layer.sha256, '.webp', 'client-wallpaper'),
              );
              const parsedScene = parseParallaxWallpaperScene(
                {
                  version: 1,
                  width: item.parallax.width,
                  height: item.parallax.height,
                  focus: item.parallax.focus,
                  focalLength: item.parallax.focalLength,
                  baseZoom: item.parallax.baseZoom,
                  camera: item.parallax.camera,
                  layers: item.parallax.layers.map((layer, index) => ({
                    file: layerUrls[index]!,
                    z: layer.z,
                    ...('blur' in layer && typeof layer.blur === 'number'
                      ? { blur: layer.blur }
                      : {}),
                    ...('opacity' in layer && typeof layer.opacity === 'number'
                      ? { opacity: layer.opacity }
                      : {}),
                    ...('motion' in layer && layer.motion ? { motion: layer.motion } : {}),
                  })),
                },
                { fileMode: 'cindy-media' },
              );
              if (!parsedScene) return layerUrls;
              const sceneHash = createHash('sha256')
                .update(Buffer.from(JSON.stringify(parsedScene), 'utf8'))
                .digest('hex');
              return [...layerUrls, blobUrl(sceneHash, '.json', 'client-wallpaper')];
            })()
          : []),
      ]),
  ].filter(Boolean);
  const expanded = new Set<string>(directUrls);
  for (const url of directUrls) {
    if (!isCustomWallpaperParallax(url)) continue;
    const parsed = parseClientWallpaperUrl(url);
    if (!parsed || !hasContainedBlobSync(parsed.hash, parsed.ext, 'client-wallpaper')) continue;
    const { absPath } = resolveHashRef(parsed.hash, parsed.ext, 'client-wallpaper');
    const bytes = readBoundedFileNoFollowSync(absPath, PARALLAX_WALLPAPER_MAX_SCENE_BYTES);
    if (!bytes) continue;
    try {
      const scene = parseParallaxWallpaperScene(JSON.parse(bytes.toString('utf8')), {
        fileMode: 'cindy-media',
      });
      if (!scene) continue;
      for (const layerUrl of extractParallaxSceneWebpUrls(scene)) expanded.add(layerUrl);
    } catch {
    }
  }
  return [...expanded];
}
