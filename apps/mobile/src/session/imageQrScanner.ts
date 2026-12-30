import { Alert, Linking, Platform, ToastAndroid } from 'react-native';
import {
  selectFirstValidImageQrCode,
  type ImageQrResolution,
} from '@cindy/maker-shared/image-qr-code';

const QR_CACHE_LIMIT = 128;
const MAX_QR_CACHE_KEY_LENGTH = 64 * 1024;
const TEMP_SCAN_DIR = 'image-qr-scan';

interface CachedQrEntry {
  value: ImageQrResolution | null;
}

type NativeExpoCameraScanner = {
  scanFromURLAsync: (
    url: string,
    barcodeTypes: string[],
  ) => Promise<ReadonlyArray<{ data?: unknown; raw?: unknown }>>;
};

const qrScanCache = new Map<string, CachedQrEntry>();
let tempFileCounter = 0;
let testDepsOverride: MobileImageQrScanDeps | null = null;

export function clearImageQrScanCache(): void {
  qrScanCache.clear();
}

export function setMobileImageQrTestDeps(deps: MobileImageQrScanDeps | null): void {
  testDepsOverride = deps;
}

function resolveNativeExpoCameraScanner(): NativeExpoCameraScanner | null {
  try {
    const core = require('expo-modules-core') as typeof import('expo-modules-core');
    const mod = core.requireOptionalNativeModule<Partial<NativeExpoCameraScanner>>('ExpoCamera');
    return typeof mod?.scanFromURLAsync === 'function' ? (mod as NativeExpoCameraScanner) : null;
  } catch {
    return null;
  }
}

export function isMobileImageQrScanAvailableSync(): boolean {
  if (testDepsOverride?.supported) {
    const result = testDepsOverride.supported();
    return typeof result === 'boolean' ? result : true;
  }
  if (testDepsOverride?.scanUrl) return true;
  return resolveNativeExpoCameraScanner() !== null;
}

function isScannableImageQrUri(value: string | null | undefined): value is string {
  return !!value && (isDirectlyScannableUrl(value) || value.startsWith('data:image/'));
}

function buildQrScanCacheKey(
  scope: string | number | undefined,
  kind: 'disk' | 'uri',
  source: string | undefined,
): string | null {
  if (!source || source.length > MAX_QR_CACHE_KEY_LENGTH) return null;
  const key = `${scope ?? ''}\0${kind}\0${source}`;
  return key.length <= MAX_QR_CACHE_KEY_LENGTH ? key : null;
}

function readCachedQrScan(key: string | null): ImageQrResolution | null | undefined {
  if (!key) return undefined;
  const hit = qrScanCache.get(key);
  if (!hit) return undefined;
  rememberQrScan(key, hit.value);
  return hit.value;
}

export function peekCachedMobileImageQr(input: ScanMobileImageQrInput): ImageQrResolution | null | undefined {
  if (input.diskCacheKey) {
    return readCachedQrScan(buildQrScanCacheKey(input.accountScope, 'disk', input.diskCacheKey));
  }
  const uri = input.candidates.find(isScannableImageQrUri);
  return readCachedQrScan(buildQrScanCacheKey(input.accountScope, 'uri', uri)) ?? undefined;
}

function rememberQrScan(key: string, value: ImageQrResolution | null): void {
  if (qrScanCache.has(key)) qrScanCache.delete(key);
  qrScanCache.set(key, { value });
  while (qrScanCache.size > QR_CACHE_LIMIT) {
    const oldest = qrScanCache.keys().next().value;
    if (oldest === undefined) break;
    qrScanCache.delete(oldest);
  }
}

function parseBase64DataImageUri(uri: string): { ext: string; base64: string } | null {
  const match = /^data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(uri);
  if (!match) return null;
  const rawSubtype = match[1].toLowerCase();
  const ext =
    rawSubtype === 'jpeg'
      ? 'jpg'
      : rawSubtype === 'svg+xml'
        ? 'svg'
        : rawSubtype.replace(/[^a-z0-9]/g, '') || 'png';
  const base64 = match[2].replace(/\s+/g, '');
  return base64.length > 0 ? { ext, base64 } : null;
}

function isDirectlyScannableUrl(uri: string): boolean {
  return uri.startsWith('file://') || uri.startsWith('http://') || uri.startsWith('https://');
}

async function defaultGetDiskCachePath(cacheKey: string): Promise<string | null> {
  try {
    const { Image } = await import('expo-image');
    const path = await Promise.resolve(Image.getCachePathAsync?.(cacheKey));
    if (!path) return null;
    return path.startsWith('file://') ? path : `file://${path}`;
  } catch {
    return null;
  }
}

async function defaultStageDataUri(
  dataUri: string,
): Promise<{ uri: string; cleanup: () => Promise<void> } | null> {
  const parsed = parseBase64DataImageUri(dataUri);
  if (!parsed || parsed.ext === 'svg') return null;
  let fileUri: string | null = null;
  const cleanup = async () => {
    if (!fileUri) return;
    const target = fileUri;
    fileUri = null;
    try {
      const FileSystem = await import('expo-file-system/legacy');
      await FileSystem.deleteAsync(target, { idempotent: true });
    } catch {
      return;
    }
  };
  try {
    const { Directory, File, Paths } = await import('expo-file-system');
    const directory = new Directory(Paths.cache, TEMP_SCAN_DIR);
    directory.create({ intermediates: true, idempotent: true });
    tempFileCounter = (tempFileCounter + 1) % 1_000_000;
    const file = new File(directory, `qr-${Date.now().toString(36)}-${tempFileCounter}.${parsed.ext}`);
    fileUri = file.uri;
    const FileSystem = await import('expo-file-system/legacy');
    await FileSystem.writeAsStringAsync(file.uri, parsed.base64, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return { uri: file.uri, cleanup };
  } catch {
    await cleanup();
    return null;
  }
}

export function mobileImageQrPayloads(results: readonly { data?: unknown; raw?: unknown }[]): string[] {
  return results.map((entry) => typeof entry?.raw === 'string' && entry.raw.trim() ? entry.raw : entry?.data)
    .filter((value): value is string => typeof value === 'string');
}

async function defaultScanUrl(url: string): Promise<readonly string[]> {
  const nativeScanner = resolveNativeExpoCameraScanner();
  const results = nativeScanner
    ? await nativeScanner.scanFromURLAsync(url, ['qr'])
    : await (await import('expo-camera')).scanFromURLAsync(url, ['qr']);
  return Array.isArray(results) ? mobileImageQrPayloads(results) : [];
}

function defaultIsSupported(): boolean {
  return resolveNativeExpoCameraScanner() !== null;
}

export interface MobileImageQrScanDeps {
  supported?: () => boolean | Promise<boolean>;
  scanUrl?: (url: string) => Promise<readonly string[]>;
  getDiskCachePath?: (key: string) => Promise<string | null>;
  stageDataUri?: (dataUri: string) => Promise<{ uri: string; cleanup: () => Promise<void> } | null>;
}

export interface ScanMobileImageQrInput {
  candidates: readonly (string | null | undefined)[];
  cacheIdentity?: string;
  diskCacheKey?: string;
  accountScope?: string | number;
  signal?: AbortSignal;
  resolveOriginal?: (signal?: AbortSignal) => Promise<string | null | undefined>;
}

async function scanSingleCandidateUri(
  rawUri: string,
  diskCacheKey: string | undefined,
  signal: AbortSignal | undefined,
  deps: Required<MobileImageQrScanDeps>,
): Promise<{ resolution: ImageQrResolution | null; attempted: boolean }> {
  if (signal?.aborted) return { resolution: null, attempted: false };
  if (rawUri.startsWith('data:image/')) {
    const staged = await deps.stageDataUri(rawUri);
    if (!staged) return { resolution: null, attempted: false };
    try {
      if (signal?.aborted) return { resolution: null, attempted: false };
      const payloads = await deps.scanUrl(staged.uri);
      return {
        resolution: selectFirstValidImageQrCode(payloads, 'mobile'),
        attempted: true,
      };
    } catch {
      return { resolution: null, attempted: false };
    } finally {
      await staged.cleanup();
    }
  }
  if (!isDirectlyScannableUrl(rawUri)) {
    return { resolution: null, attempted: false };
  }
  let targetUri = rawUri;
  if (rawUri.startsWith('http://') || rawUri.startsWith('https://')) {
    const cached = await deps.getDiskCachePath(diskCacheKey ?? rawUri);
    if (cached) targetUri = cached;
  }
  if (signal?.aborted) return { resolution: null, attempted: false };
  try {
    const payloads = await deps.scanUrl(targetUri);
    return {
      resolution: selectFirstValidImageQrCode(payloads, 'mobile'),
      attempted: true,
    };
  } catch {
    if (targetUri !== rawUri && !signal?.aborted) {
      try {
        const payloads = await deps.scanUrl(rawUri);
        return {
          resolution: selectFirstValidImageQrCode(payloads, 'mobile'),
          attempted: true,
        };
      } catch {
        return { resolution: null, attempted: false };
      }
    }
    return { resolution: null, attempted: false };
  }
}

export async function scanMobileImageQr(
  input: ScanMobileImageQrInput,
  customDeps?: MobileImageQrScanDeps,
): Promise<ImageQrResolution | null> {
  return (await scanMobileImageQrResult(input, customDeps)).resolution;
}

export async function scanMobileImageQrResult(
  input: ScanMobileImageQrInput,
  customDeps?: MobileImageQrScanDeps,
): Promise<{ resolution: ImageQrResolution | null; attempted: boolean }> {
  const unavailable = { resolution: null, attempted: false };
  const activeDeps = customDeps ?? testDepsOverride;
  const deps: Required<MobileImageQrScanDeps> = {
    supported: activeDeps?.supported ?? defaultIsSupported,
    scanUrl: activeDeps?.scanUrl ?? defaultScanUrl,
    getDiskCachePath: activeDeps?.getDiskCachePath ?? defaultGetDiskCachePath,
    stageDataUri: activeDeps?.stageDataUri ?? defaultStageDataUri,
  };
  if (input.signal?.aborted || !(await deps.supported())) return unavailable;
  const diskKey = buildQrScanCacheKey(input.accountScope, 'disk', input.diskCacheKey);
  const cached = readCachedQrScan(diskKey);
  if (cached !== undefined) return { resolution: cached, attempted: true };
  const candidates = new Set(input.candidates.filter(isScannableImageQrUri));
  const attempts = new Map<string, boolean>();
  const scanUri = async (uri: string, diskCacheKey?: string) => {
    const key = diskCacheKey ? null : buildQrScanCacheKey(input.accountScope, 'uri', uri);
    const hit = readCachedQrScan(key);
    if (hit !== undefined) return { resolution: hit, attempted: true };
    const result = await scanSingleCandidateUri(uri, diskCacheKey, input.signal, deps);
    if (key && result.attempted && !input.signal?.aborted) rememberQrScan(key, result.resolution);
    return result;
  };
  const finish = (resolution: ImageQrResolution | null) => {
    if (input.signal?.aborted) return unavailable;
    if (diskKey && [...attempts.values()].every(Boolean)) rememberQrScan(diskKey, resolution);
    return { resolution, attempted: true };
  };
  try {
    for (const uri of candidates) {
      if (input.signal?.aborted) return unavailable;
      const { resolution, attempted } = await scanUri(uri, input.diskCacheKey);
      attempts.set(uri, attempted);
      if (resolution) return finish(resolution);
    }
    if (input.signal?.aborted) return unavailable;
    if (input.resolveOriginal) {
      const original = await input.resolveOriginal(input.signal);
      if (!isScannableImageQrUri(original) || input.signal?.aborted) return unavailable;
      if (attempts.has(original)) return attempts.get(original) ? finish(null) : unavailable;
      const { resolution, attempted } = await scanUri(original);
      return attempted ? finish(resolution) : unavailable;
    }
    return attempts.size && [...attempts.values()].every(Boolean) ? finish(null) : unavailable;
  } catch {
    return unavailable;
  }
}

export async function openMobileImageQrLink(qr: ImageQrResolution): Promise<boolean> {
  if (!qr.openLink || typeof Linking?.openURL !== 'function') return false;
  try {
    await Linking.openURL(qr.openLink.url);
    return true;
  } catch {
    return false;
  }
}

export async function copyMobileImageQrText(qr: ImageQrResolution): Promise<boolean> {
  try {
    const Clipboard = await import('expo-clipboard');
    await Clipboard.setStringAsync(qr.text);
    return true;
  } catch {
    return false;
  }
}

export function performMobileImageQrOpen(
  qr: ImageQrResolution,
  t: (key: string, options?: Record<string, unknown>) => string,
): void {
  void openMobileImageQrLink(qr).then((ok) => {
    if (!ok) Alert.alert(t('interaction.inputHandoff.qr.openFailed'));
  });
}

export function performMobileImageQrCopy(
  qr: ImageQrResolution,
  t: (key: string, options?: Record<string, unknown>) => string,
): void {
  void copyMobileImageQrText(qr).then((ok) => {
    if (ok) {
      if (Platform.OS === 'android' && typeof ToastAndroid?.show === 'function') {
        ToastAndroid.show(t('interaction.inputHandoff.qr.copied'), ToastAndroid.SHORT);
      }
    } else {
      Alert.alert(t('interaction.inputHandoff.qr.copyFailed'));
    }
  });
}

export function formatMobileImageQrOpenLabel(
  qr: ImageQrResolution,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (!qr.openLink) return null;
  return t(
    qr.openLink.web ? 'interaction.inputHandoff.qr.open' : 'interaction.inputHandoff.qr.openApp',
    { site: qr.openLink.site },
  );
}

export function formatMobileImageQrCopyLabel(
  qr: ImageQrResolution,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  return t(
    qr.copyKind === 'link'
      ? 'interaction.inputHandoff.qr.copyLink'
      : 'interaction.inputHandoff.qr.copyText',
  );
}
