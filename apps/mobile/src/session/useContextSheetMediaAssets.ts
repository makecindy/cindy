import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, Platform } from 'react-native';
import * as MediaLibrary from 'expo-media-library/legacy';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { i18n } from '@/i18n';
import { runMobileImageWork } from './mobileImageWorkQueue';
import {
  MOBILE_IMAGE_PREPROCESS_MAX_BYTES,
  planMobileImageLongEdgeResize,
} from '@/session/mobileImagePreprocess';
import { canBrowsePhotoLibraryDirectly } from '@/session/photoLibraryPolicy';

export interface ContextSheetMediaAsset {
  id: string;
  filename: string;
  uri: string;
  width?: number;
  height?: number;
}

export type ContextSheetMediaKind = 'recent' | 'screenshots';

export type ContextSheetMediaStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'denied'
  | 'unavailable';

export interface UseContextSheetMediaAssetsResult {
  status: ContextSheetMediaStatus;
  assets: ContextSheetMediaAsset[];
  requestPermission: () => void;
}

const assetsCache = new Map<ContextSheetMediaKind, ContextSheetMediaAsset[]>();

const DEFAULT_FIRST: Record<ContextSheetMediaKind, number> = { recent: 24, screenshots: 60 };

async function fetchAssets(kind: ContextSheetMediaKind, first: number): Promise<ContextSheetMediaAsset[] | null> {
  const page = await MediaLibrary.getAssetsAsync({
    first,
    mediaType: [MediaLibrary.MediaType.photo],
    sortBy: [[MediaLibrary.SortBy.creationTime, false]],
    ...(kind === 'screenshots'
      ? { mediaSubtypes: ['screenshot' as MediaLibrary.MediaSubtype] }
      : {}),
  });
  return page.assets.map((asset) => ({
    id: asset.id,
    filename: asset.filename,
    uri: asset.uri,
    width: asset.width,
    height: asset.height,
  }));
}

export async function prefetchContextSheetMediaAssets(kind: ContextSheetMediaKind = 'recent'): Promise<void> {
  if (!canBrowsePhotoLibraryDirectly(Platform.OS) || assetsCache.has(kind)) return;
  try {
    const permission = await MediaLibrary.getPermissionsAsync(false, ['photo']);
    if (!permission.granted) return;
    if (Platform.OS === 'ios' && permission.accessPrivileges === 'limited') return;
    const assets = await fetchAssets(kind, DEFAULT_FIRST[kind]);
    if (assets) assetsCache.set(kind, assets);
  } catch {
  }
}

export function useContextSheetMediaAssets(input: {
  enabled: boolean;
  kind: ContextSheetMediaKind;
  first?: number;
}): UseContextSheetMediaAssetsResult {
  const cached = assetsCache.get(input.kind);
  const [status, setStatus] = useState<ContextSheetMediaStatus>(cached ? 'ready' : 'idle');
  const [assets, setAssets] = useState<ContextSheetMediaAsset[]>(cached ?? []);
  const [libraryReadable, setLibraryReadable] = useState(false);
  const loadSeqRef = useRef(0);
  const first = input.first ?? DEFAULT_FIRST[input.kind];

  const load = useCallback(async (requestIfNeeded: boolean) => {
    const seq = ++loadSeqRef.current;
    if (!canBrowsePhotoLibraryDirectly(Platform.OS)) {
      setStatus('unavailable');
      return;
    }
    try {
      let permission = await MediaLibrary.getPermissionsAsync(false, ['photo']);
      if (!permission.granted && permission.canAskAgain && requestIfNeeded) {
        permission = await MediaLibrary.requestPermissionsAsync(false, ['photo']);
      }
      if (seq !== loadSeqRef.current) return;
      setLibraryReadable(permission.granted);
      if (!permission.granted) {
        setStatus('denied');
        return;
      }
      setStatus((current) => (current === 'ready' ? current : 'loading'));
      const next = await fetchAssets(input.kind, first);
      if (seq !== loadSeqRef.current) return;
      const normalized = next ?? [];
      assetsCache.set(input.kind, normalized);
      setAssets(normalized);
      setStatus('ready');
    } catch {
      if (seq !== loadSeqRef.current) return;
      setStatus((current) => (current === 'ready' && assetsCache.has(input.kind) ? current : 'unavailable'));
    }
  }, [first, input.kind]);

  useEffect(() => {
    if (!input.enabled) return;
    void load(true);
  }, [input.enabled, load]);

  useEffect(() => {
    if (!input.enabled || !libraryReadable) return;
    let active = true;
    let refreshing = false;
    let changedWhileRefreshing = false;
    const refresh = async () => {
      if (refreshing) {
        changedWhileRefreshing = true;
        return;
      }
      refreshing = true;
      do {
        changedWhileRefreshing = false;
        await load(false);
      } while (active && changedWhileRefreshing);
      refreshing = false;
    };
    const subscription = MediaLibrary.addListener(() => void refresh());
    return () => {
      active = false;
      subscription.remove();
    };
  }, [input.enabled, libraryReadable, load]);

  const requestPermission = useCallback(() => {
    void (async () => {
      try {
        const permission = await MediaLibrary.getPermissionsAsync(false, ['photo']);
        if (!permission.granted && !permission.canAskAgain) {
          await Linking.openSettings();
          return;
        }
      } catch {
      }
      void load(true);
    })();
  }, [load]);

  return { assets, requestPermission, status };
}

const HEIC_EXT_PATTERN = /\.(heic|heif)$/i;
const HEIC_JPEG_COMPRESS = 0.9;

const ASSET_INFO_TIMEOUT_MS = 60_000;
const ANDROID_ASSET_INFO_FALLBACK_ERROR_CODE = 'ERR_UNABLE_TO_LOAD';

function isAndroidAssetInfoFallbackError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === ANDROID_ASSET_INFO_FALLBACK_ERROR_CODE;
}

async function getAssetInfoWithTimeout(assetId: string): Promise<MediaLibrary.AssetInfo> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const info = MediaLibrary.getAssetInfoAsync(assetId);
  info.catch(() => undefined);
  try {
    return await Promise.race([
      info,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(i18n.t('interaction.contextSheet.icloudTimeout'))), ASSET_INFO_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function statLocalFileSize(uri: string): Promise<number | null> {
  try {
    const { getInfoAsync } = await import('expo-file-system/legacy');
    const info = await getInfoAsync(uri);
    return info.exists && typeof info.size === 'number' && Number.isFinite(info.size) && info.size > 0
      ? info.size
      : null;
  } catch {
    return null;
  }
}

export async function resolveContextSheetMediaAssetForUpload(
  asset: ContextSheetMediaAsset,
  signal?: AbortSignal,
): Promise<{ uri: string; filename: string; width?: number; height?: number; size?: number | null; optimized?: boolean }> {
  let info: MediaLibrary.AssetInfo | undefined;
  try {
    info = await getAssetInfoWithTimeout(asset.id);
  } catch (error) {
    if (Platform.OS !== 'android' || !isAndroidAssetInfoFallbackError(error)) throw error;
  }
  const localUri = info?.localUri?.trim();
  if (!localUri && Platform.OS === 'ios') {
    throw new Error(i18n.t('interaction.contextSheet.photoNotReadable'));
  }
  const uri = localUri || asset.uri;
  const width = typeof info?.width === 'number' ? info.width : asset.width;
  const height = typeof info?.height === 'number' ? info.height : asset.height;
  if (!HEIC_EXT_PATTERN.test(asset.filename) && !HEIC_EXT_PATTERN.test(uri)) {
    return { filename: asset.filename, uri, width, height };
  }
  const size = await statLocalFileSize(uri);
  if (size == null || size > MOBILE_IMAGE_PREPROCESS_MAX_BYTES) {
    return { filename: asset.filename, uri, width, height, size };
  }
  const saved = await runMobileImageWork(uri, signal, async () => {
    const context = ImageManipulator.manipulate(uri);
    try {
      const resize = planMobileImageLongEdgeResize(width, height);
      if (resize) context.resize(resize);
      const image = await context.renderAsync();
      try {
        return await image.saveAsync({ compress: HEIC_JPEG_COMPRESS, format: SaveFormat.JPEG });
      } finally {
        image.release();
      }
    } finally {
      context.release();
    }
  });
  const filename = HEIC_EXT_PATTERN.test(asset.filename)
    ? asset.filename.replace(HEIC_EXT_PATTERN, '.jpg')
    : `${asset.filename}.jpg`;
  return { filename, uri: saved.uri, width: saved.width, height: saved.height, optimized: true };
}
