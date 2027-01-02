import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Linking, Platform } from 'react-native';
import { AssetField, MediaSubtype, MediaType, Query } from 'expo-media-library';
import * as MediaLibrary from 'expo-media-library/legacy';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { i18n } from '@/i18n';
import { subscribeAppForegroundState } from '@/platform/appForegroundState';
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

const NO_ASSETS: ContextSheetMediaAsset[] = [];
const PHOTO_LIBRARY_URI_PREFIX = 'ph://';
const DEFAULT_FIRST: Record<ContextSheetMediaKind, number> = { recent: 24, screenshots: 60 };

const assetsCache = new Map<ContextSheetMediaKind, ContextSheetMediaAsset[]>();
const cacheReadSeq = new Map<ContextSheetMediaKind, number>();
const cacheListeners = new Set<() => void>();
let lastReadSeq = 0;

function subscribeAssetsCache(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => cacheListeners.delete(listener);
}

async function readPhotoPermission() {
  const startedAt = performance.now();
  const permission = await MediaLibrary.getPermissionsAsync(false, ['photo']);
  return { permission, permissionMs: Math.round(performance.now() - startedAt) };
}

async function queryAssets(
  kind: ContextSheetMediaKind,
  first: number,
  permissionMs: number,
): Promise<ContextSheetMediaAsset[]> {
  const startedAt = performance.now();
  const query = new Query()
    .eq(AssetField.MEDIA_TYPE, MediaType.IMAGE)
    .orderBy({ key: AssetField.CREATION_TIME, ascending: false })
    .limit(first);
  if (kind === 'screenshots') query.contains(AssetField.MEDIA_SUBTYPES, MediaSubtype.SCREENSHOT);
  try {
    const found = await query.exeForMetadata();
    mobileDebugLog('info', 'performance', 'photo-library-query', {
      kind,
      count: found.length,
      permissionMs,
      queryMs: Math.round(performance.now() - startedAt),
    });
    return found.map((asset) => ({
      id: asset.id.startsWith(PHOTO_LIBRARY_URI_PREFIX) ? asset.id.slice(PHOTO_LIBRARY_URI_PREFIX.length) : asset.id,
      filename: asset.filename ?? '',
      uri: asset.id,
      width: asset.width ?? undefined,
      height: asset.height ?? undefined,
    }));
  } catch (error) {
    mobileDebugLog('warn', 'performance', 'photo-library-query-failed', { kind }, error);
    throw error;
  }
}

async function refreshAssetsCache(
  kind: ContextSheetMediaKind,
  first: number,
  permissionMs: number,
  seq: number,
  isCurrent?: () => boolean,
): Promise<void> {
  const assets = await queryAssets(kind, first, permissionMs);
  if (isCurrent?.() === false || seq < (cacheReadSeq.get(kind) ?? 0)) return;
  cacheReadSeq.set(kind, seq);
  assetsCache.set(kind, assets);
  for (const listener of [...cacheListeners]) listener();
}

function clearAssetsCache(seq: number): void {
  let cleared = false;
  for (const kind of Object.keys(DEFAULT_FIRST) as ContextSheetMediaKind[]) {
    if ((cacheReadSeq.get(kind) ?? 0) > seq) continue;
    cacheReadSeq.set(kind, seq);
    cleared = assetsCache.delete(kind) || cleared;
  }
  if (cleared) for (const listener of [...cacheListeners]) listener();
}

export async function prefetchContextSheetMediaAssets(kind: ContextSheetMediaKind = 'recent'): Promise<void> {
  if (!canBrowsePhotoLibraryDirectly(Platform.OS)) return;
  try {
    const seq = ++lastReadSeq;
    const { permission, permissionMs } = await readPhotoPermission();
    if (!permission.granted) {
      clearAssetsCache(seq);
      return;
    }
    if (Platform.OS === 'ios' && permission.accessPrivileges === 'limited') return;
    await refreshAssetsCache(kind, DEFAULT_FIRST[kind], permissionMs, seq);
  } catch {
  }
}

export function useContextSheetMediaAssets(input: {
  enabled: boolean;
  kind: ContextSheetMediaKind;
  first?: number;
}): UseContextSheetMediaAssetsResult {
  const cached = useSyncExternalStore(subscribeAssetsCache, () => assetsCache.get(input.kind));
  const [readStatus, setReadStatus] = useState<ContextSheetMediaStatus>(cached ? 'ready' : 'idle');
  const [libraryReadable, setLibraryReadable] = useState(false);
  const loadSeqRef = useRef(0);
  const requestingPermissionRef = useRef(false);
  const first = input.first ?? DEFAULT_FIRST[input.kind];

  const load = useCallback(async (requestIfNeeded: boolean) => {
    const seq = ++loadSeqRef.current;
    if (!canBrowsePhotoLibraryDirectly(Platform.OS)) {
      setReadStatus('unavailable');
      return;
    }
    try {
      let readSeq = ++lastReadSeq;
      const { permission: current, permissionMs } = await readPhotoPermission();
      if (seq !== loadSeqRef.current) return;
      let permission = current;
      if (!permission.granted && permission.canAskAgain && requestIfNeeded) {
        requestingPermissionRef.current = true;
        try {
          permission = await MediaLibrary.requestPermissionsAsync(false, ['photo']);
        } finally {
          requestingPermissionRef.current = false;
        }
        if (seq !== loadSeqRef.current) return;
        readSeq = ++lastReadSeq;
      }
      setLibraryReadable(permission.granted);
      if (!permission.granted) {
        clearAssetsCache(readSeq);
        setReadStatus('denied');
        return;
      }
      setReadStatus((previous) => (previous === 'ready' ? previous : 'loading'));
      await refreshAssetsCache(input.kind, first, permissionMs, readSeq, () => seq === loadSeqRef.current);
      if (seq !== loadSeqRef.current) return;
      setReadStatus('ready');
    } catch {
      if (seq !== loadSeqRef.current) return;
      setReadStatus(assetsCache.has(input.kind) ? 'ready' : 'unavailable');
    }
  }, [first, input.kind]);

  const status = cached === undefined && readStatus === 'ready'
    ? 'denied'
    : cached && (readStatus === 'idle' || readStatus === 'loading' || readStatus === 'unavailable')
      ? 'ready'
      : readStatus;

  const enabledLoadRef = useRef<typeof load | null>(null);
  useEffect(() => {
    if (!input.enabled) return;
    enabledLoadRef.current = load;
    void load(true);
    return () => {
      enabledLoadRef.current = null;
      loadSeqRef.current += 1;
    };
  }, [input.enabled, load]);

  useEffect(() => {
    if (!input.enabled || !libraryReadable) return;
    let active = true;
    let refreshing = false;
    let changedWhileRefreshing = false;
    const refresh = async () => {
      if (!active) return;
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

  useEffect(() => {
    if (!input.enabled || status !== 'denied') return;
    const subscription = subscribeAppForegroundState((state) => {
      if (state === 'active' && !requestingPermissionRef.current) void load(false);
    });
    return () => subscription.remove();
  }, [input.enabled, status, load]);

  const requestPermission = useCallback(() => {
    if (enabledLoadRef.current !== load) return;
    const seq = loadSeqRef.current;
    void (async () => {
      try {
        const permission = await MediaLibrary.getPermissionsAsync(false, ['photo']);
        if (seq !== loadSeqRef.current) return;
        if (!permission.granted && !permission.canAskAgain) {
          await Linking.openSettings();
          return;
        }
      } catch {
      }
      if (seq === loadSeqRef.current) void load(true);
    })();
  }, [load]);

  return { assets: cached ?? NO_ASSETS, requestPermission, status };
}

export async function isContextSheetMediaAssetAvailable(asset: ContextSheetMediaAsset): Promise<boolean> {
  const info = await MediaLibrary.getAssetInfoAsync(asset.id, { shouldDownloadFromNetwork: false });
  return info != null;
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
