import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { i18n } from '@/i18n';
import {
  REMOTE_MEDIA_NEVER_EXPIRES,
  isResolvedRemoteMediaFresh,
  resolveMobileRemoteMedia,
  type MobileRemoteMediaResolverDeps,
  type MobileResolvedRemoteMedia,
  type ResolveRemoteMediaFn,
} from '@/session/remoteMedia';
import { retainRemoteFilePreview } from '@/session/remoteMediaDiskCacheExpo';

const MAX_HELD_MEDIA = 16;
const EVICT_AFTER_IDLE_MS = 60_000;

export interface FileBrowserMediaDeps extends MobileRemoteMediaResolverDeps {
  openLink(): Promise<unknown>;
  deleteOssObject(ossKey: string): void;
}

export interface FileBrowserMediaResolver {
  resolve(
    media: Parameters<ResolveRemoteMediaFn>[0],
    opts?: Parameters<ResolveRemoteMediaFn>[1] & { latest?: boolean },
  ): Promise<MobileResolvedRemoteMedia>;
  release(): void;
}

export function createFileBrowserMediaResolver(current: () => FileBrowserMediaDeps): FileBrowserMediaResolver {
  const held = new Map<string, { media: MobileResolvedRemoteMedia; cloudKeys: Set<string>; usedAt: number; release(): void }>();
  const turns = new Map<string, Promise<unknown>>();
  let epoch = 0;
  const drop = (key: string | undefined) => {
    const entry = key === undefined ? undefined : held.get(key);
    if (!entry) return;
    held.delete(key!);
    entry.release();
  };
  const evictIdle = () => {
    const now = Date.now();
    for (const [key, entry] of held) {
      if (held.size <= MAX_HELD_MEDIA) return;
      if (now - entry.usedAt >= EVICT_AFTER_IDLE_MS) drop(key);
    }
  };
  const resolveOnce = async (
    key: string,
    latest: boolean,
    startedEpoch: number,
    media: Parameters<FileBrowserMediaResolver['resolve']>[0],
    opts: Parameters<FileBrowserMediaResolver['resolve']>[1],
  ): Promise<MobileResolvedRemoteMedia> => {
    if (opts?.signal?.aborted) throw new Error('ABORTED');
    const deps = current();
    const hit = held.get(key);
    if (hit && !latest && !opts?.forceRefresh && isResolvedRemoteMediaFresh(hit.media)) {
      held.delete(key);
      hit.usedAt = Date.now();
      held.set(key, hit);
      return hit.media;
    }
    if (opts?.cachedOnly) throw new Error(i18n.t('files.gallery.cacheMiss'));
    const cloudKeys = new Set<string>();
    const deleteCloudCopies = () => {
      for (const ossKey of cloudKeys) deps.deleteOssObject(ossKey);
      cloudKeys.clear();
    };
    try {
      const resolved = await resolveMobileRemoteMedia(media, deps, {
        beforeFetch: deps.openLink,
        onOssKey: (ossKey) => { cloudKeys.add(ossKey); },
        ...(media.kind === 'image' ? { stream: false, discardBackgroundOssKey: deps.deleteOssObject } : {}),
        ...(latest ? { latest: true } : {}),
        ...(opts?.forceRefresh ? { skipCache: true } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(media.videoCompat ? { videoCompat: media.videoCompat } : {}),
      });
      let next = resolved;
      let releaseCopy = () => {};
      if (media.kind === 'image' && resolved.url.startsWith('file://')) {
        const copy = await retainRemoteFilePreview(
          resolved.url, resolved.mimeType, previewSourceName(media.url, 'image'),
        );
        deleteCloudCopies();
        let open = true;
        releaseCopy = () => { open = false; copy.release(); };
        next = { ...resolved, ossKey: '', url: copy.uri, expiresAt: REMOTE_MEDIA_NEVER_EXPIRES, isAvailable: () => open };
      }
      for (const ossKey of cloudKeys) held.get(key)?.cloudKeys.delete(ossKey);
      drop(key);
      held.set(key, { media: next, cloudKeys, usedAt: Date.now(), release: () => { releaseCopy(); deleteCloudCopies(); } });
      if (latest) {
        const displayKey = JSON.stringify([media.url, media.kind, media.videoCompat, false]);
        const displayed = held.get(displayKey);
        if (displayed) {
          held.delete(displayKey);
          displayed.usedAt = Date.now();
          held.set(displayKey, displayed);
        }
      }
      if (startedEpoch !== epoch) drop(key);
      else evictIdle();
      return next;
    } catch (error) {
      deleteCloudCopies();
      throw error;
    }
  };
  return {
    resolve: (media, opts) => {
      const latest = opts?.latest === true;
      const startedEpoch = epoch;
      const key = JSON.stringify([media.url, media.kind, media.videoCompat, latest]);
      const run = (turns.get(key) ?? Promise.resolve()).then(() => resolveOnce(key, latest, startedEpoch, media, opts));
      const next = run.then(() => undefined, () => undefined);
      turns.set(key, next);
      void next.then(() => { if (turns.get(key) === next) turns.delete(key); });
      return run;
    },
    release: () => {
      epoch += 1;
      for (const key of [...held.keys()]) drop(key);
    },
  };
}
