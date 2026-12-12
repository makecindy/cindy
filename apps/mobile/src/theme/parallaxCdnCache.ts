import {
  parseParallaxWallpaperScene,
  type ParallaxCameraSpec,
  type ParallaxLayerMotion,
} from '@cindy/maker-shared/parallax-wallpaper';
import { ENDPOINT_MANIFEST_BASE_URL } from '@/config/env';
import parallaxManifest from './wallpaperParallaxManifest.json';
import type { MobileParallaxSceneAsset, SceneId } from './wallpaper';

interface ManifestLayer {
  sha256: string;
  bytes: number;
  z: number;
  blur?: number;
  opacity?: number;
  motion?: ParallaxLayerMotion;
}

interface ManifestSceneEntry {
  width: number;
  height: number;
  focus: number;
  focalLength: number;
  baseZoom: number;
  camera: ParallaxCameraSpec;
  bytes: number;
  layers: readonly ManifestLayer[];
}

const MANIFEST = parallaxManifest as Record<string, ManifestSceneEntry>;
const resolvedCache = new Map<string, MobileParallaxSceneAsset>();
const inFlight = new Map<string, Promise<MobileParallaxSceneAsset | null>>();

function uint8ToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    output += alphabet[(triple >> 18) & 63];
    output += alphabet[(triple >> 12) & 63];
    output += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : '=';
    output += i + 2 < bytes.length ? alphabet[triple & 63] : '=';
  }
  return output;
}

function bytesToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function hasBuiltinMobileParallax(id: SceneId): boolean {
  return Object.hasOwn(MANIFEST, id) && MANIFEST[id]!.layers.length > 0;
}

export function getCachedMobileParallaxScene(id: SceneId): MobileParallaxSceneAsset | null {
  return resolvedCache.get(id) ?? null;
}

async function ensureLayerFile(
  FileSystem: typeof import('expo-file-system/legacy'),
  Crypto: typeof import('expo-crypto'),
  dir: string,
  cdnBase: string,
  layer: ManifestLayer,
): Promise<string> {
  const target = `${dir}${layer.sha256}.webp`;
  const existing = await FileSystem.getInfoAsync(target).catch(() => null);
  if (existing?.exists && !existing.isDirectory && existing.size === layer.bytes) {
    return target;
  }

  const url = `${cdnBase.replace(/\/+$/, '')}/wallpapers/${layer.sha256}.webp`;
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new Error('Invalid wallpaper CDN');
  }
  const response = await fetch(parsedUrl.href, { redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength !== layer.bytes) throw new Error('Size mismatch');
  const bytes = new Uint8Array(arrayBuffer);
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  if (bytesToHex(digest) !== layer.sha256) throw new Error('Checksum mismatch');

  const partial = `${target}.part`;
  try {
    await FileSystem.writeAsStringAsync(partial, uint8ToBase64(bytes), {
      encoding: FileSystem.EncodingType.Base64,
    });
    await FileSystem.deleteAsync(target, { idempotent: true });
    await FileSystem.moveAsync({ from: partial, to: target });
    return target;
  } catch (error) {
    await FileSystem.deleteAsync(partial, { idempotent: true }).catch(() => undefined);
    throw error;
  }
}

export function ensureMobileParallaxScene(
  id: SceneId,
  options?: { cdnBaseUrl?: string },
): Promise<MobileParallaxSceneAsset | null> {
  if (!hasBuiltinMobileParallax(id)) return Promise.resolve(null);
  const cached = resolvedCache.get(id);
  if (cached) return Promise.resolve(cached);
  const running = inFlight.get(id);
  if (running) return running;

  const entry = MANIFEST[id]!;
  const task = (async (): Promise<MobileParallaxSceneAsset | null> => {
    const cdnBase = (options?.cdnBaseUrl ?? ENDPOINT_MANIFEST_BASE_URL ?? '').trim();
    if (!/^https:\/\//i.test(cdnBase)) return null;
    try {
      const [FileSystem, Crypto] = await Promise.all([
        import('expo-file-system/legacy'),
        import('expo-crypto'),
      ]);
      const dir = FileSystem.documentDirectory
        ? `${FileSystem.documentDirectory}wallpapers/parallax-cdn/`
        : null;
      if (!dir) return null;
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      const uris: string[] = [];
      for (const layer of entry.layers) {
        uris.push(await ensureLayerFile(FileSystem, Crypto, dir, cdnBase, layer));
      }
      const parsed = parseParallaxWallpaperScene(
        {
          version: 1,
          width: entry.width,
          height: entry.height,
          focus: entry.focus,
          focalLength: entry.focalLength,
          baseZoom: entry.baseZoom,
          camera: entry.camera,
          layers: entry.layers.map((layer, index) => ({
            file: `L${index + 1}.webp`,
            z: layer.z,
            ...(layer.blur !== undefined ? { blur: layer.blur } : {}),
            ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
            ...(layer.motion ? { motion: layer.motion } : {}),
          })),
        },
        { fileMode: 'relative' },
      );
      if (!parsed) return null;
      const asset: MobileParallaxSceneAsset = {
        scene: parsed,
        layers: entry.layers.map((layer, index) => ({
          source: { uri: uris[index]! },
          z: layer.z,
          ...(layer.blur !== undefined ? { blur: layer.blur } : {}),
          ...(layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
        })),
      };
      resolvedCache.set(id, asset);
      return asset;
    } catch {
      return null;
    }
  })().finally(() => {
    inFlight.delete(id);
  });

  inFlight.set(id, task);
  return task;
}

export const __testing = {
  reset: () => {
    resolvedCache.clear();
    inFlight.clear();
  },
};
