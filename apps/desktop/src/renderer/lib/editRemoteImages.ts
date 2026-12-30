import { isScopedPeer } from '@cindy/device-link';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createLogger } from '@/lib/logger';
import {
  probeImageSource,
  rewindImageName,
  type RewindDraftImage,
} from '@/lib/rewindDraftAttachments';
import { extractIpcError } from '@/utils/ipcError';
import { isRemoteMediaUrl, rewriteToRemoteMedia } from '../../shared/remoteMediaUrl';

const log = createLogger('EditRemoteImages');

const BATCH_TIMEOUT_MS = 60_000;
const LOCAL_PROBE_TIMEOUT_MS = 3_000;
const LOCAL_PROBE_CONCURRENCY = 4;

class BatchTimeoutError extends Error {}

type UrlImage = Extract<RewindDraftImage, { url: string }>;

function isManagedImage(image: RewindDraftImage): image is UrlImage {
  return 'url' in image && /^(?:xdt-image|cindy-media):\/\//.test(image.url);
}

function editableSourceUrl(image: UrlImage): string | undefined {
  return image.annotationStrokes?.length ? image.annotationSourceUrl : undefined;
}

export function findEditImageDevice(
  sessionId: string,
  images: readonly RewindDraftImage[] | undefined,
): string | undefined {
  if (!images?.some(isManagedImage)) return undefined;
  const deviceId = getStickySessionDeviceId(sessionId);
  return deviceId && !isScopedPeer(deviceId) ? deviceId : undefined;
}

export async function bringEditImagesHere(input: {
  images: readonly RewindDraftImage[];
  deviceId: string;
  sessionId: string;
  isCurrent: () => boolean;
}): Promise<{ images: readonly RewindDraftImage[]; fetched: boolean }> {
  const { images, deviceId, sessionId, isCurrent } = input;
  const deadline = Date.now() + BATCH_TIMEOUT_MS;

  const withinBatch = async <T>(start: () => Promise<T>): Promise<T> => {
    if (!isCurrent()) throw new Error('edit is no longer current');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new BatchTimeoutError();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        start(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BatchTimeoutError()), remaining);
        }),
      ]);
      if (!isCurrent()) throw new Error('edit is no longer current');
      return value;
    } finally {
      clearTimeout(timer);
    }
  };

  const managed = images.filter(isManagedImage);
  const unchecked = [
    ...new Set(managed.flatMap((image) => [image.url, editableSourceUrl(image) ?? image.url])),
  ].filter((url) => !isRemoteMediaUrl(url));
  const missing = new Set<string>();
  const copies = new Map<string, { url: string; mimeType: string }>();

  const checkNext = async (): Promise<void> => {
    for (let url = unchecked.shift(); url !== undefined; url = unchecked.shift()) {
      const candidate = url;
      const here = await withinBatch(() =>
        probeImageSource(candidate, LOCAL_PROBE_TIMEOUT_MS, false),
      );
      if (!here) missing.add(candidate);
    }
  };

  const copyHere = async (url: string): Promise<{ url: string; mimeType: string }> => {
    const existing = copies.get(url);
    if (existing) return existing;
    const remoteUrl = rewriteToRemoteMedia(url, deviceId);
    if (!isRemoteMediaUrl(remoteUrl)) throw new Error('image has no remote address');
    const copy = await withinBatch(() =>
      window.electronAPI.cacheMediaForSession({ url: remoteUrl, sessionId }),
    );
    copies.set(url, copy);
    return copy;
  };

  try {
    await Promise.all(Array.from({ length: LOCAL_PROBE_CONCURRENCY }, checkNext));

    const ready: RewindDraftImage[] = [];
    for (const [index, image] of images.entries()) {
      if (!isManagedImage(image) || !missing.has(editableSourceUrl(image) ?? image.url)) {
        ready.push(image);
        continue;
      }
      const flattened = editableSourceUrl(image) !== undefined;
      const copy = missing.has(image.url) ? await copyHere(image.url) : image;
      const next: UrlImage = {
        ...image,
        url: copy.url,
        mimeType: copy.mimeType,
        originalName: rewindImageName(image, index),
        ...(flattened ? { baseAnnotated: true } : {}),
      };
      delete next.annotationSourceUrl;
      delete next.annotationStrokes;
      ready.push(next);
    }
    return { images: ready, fetched: copies.size > 0 };
  } catch (error) {
    if (isCurrent()) {
      log.warn('bringing images of an edited message here failed', {
        reason: error instanceof BatchTimeoutError ? 'timeout' : (extractIpcError(error)?.code ?? 'unknown'),
        missing: missing.size,
        copied: copies.size,
      });
    }
    throw error;
  }
}
