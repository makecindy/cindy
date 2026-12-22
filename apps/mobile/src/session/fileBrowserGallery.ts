import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { i18n } from '@/i18n';
import { buildMediaPayload } from '@/session/messagePayload';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import {
  isResolvedRemoteMediaFresh,
  resolveMobileRemoteMedia,
  type MobileRemoteMediaResolverDeps,
  type MobileResolvedRemoteMedia,
  type ResolveRemoteMediaFn,
} from '@/session/remoteMedia';
import type { FileBrowserGridItem } from '@/session/fileBrowserGrid';

export interface RemoteMediaSshContext {
  sessionId: string;
  remoteHostId: string;
  workdir: string;
}

export function effectiveRemoteMediaSshContext(
  ssh: RemoteMediaSshContext | null | undefined,
): RemoteMediaSshContext | null {
  if (!ssh) return null;
  const sessionId = ssh.sessionId.trim();
  const remoteHostId = ssh.remoteHostId.trim();
  const workdir = ssh.workdir.trim();
  if (!sessionId || !remoteHostId || !workdir) return null;
  return { sessionId, remoteHostId, workdir };
}

function sshContextQuery(ssh: RemoteMediaSshContext | null | undefined): string {
  const eff = effectiveRemoteMediaSshContext(ssh);
  if (!eff) return '';
  return `&sessionId=${encodeURIComponent(eff.sessionId)}`
    + `&remoteHostId=${encodeURIComponent(eff.remoteHostId)}`
    + `&workdir=${encodeURIComponent(eff.workdir)}`;
}

export interface RemoteMediaFetchConstraints {
  baseDir?: string;
  maxBytes?: number;
}

function constraintsQuery(c: RemoteMediaFetchConstraints | null | undefined): string {
  if (!c) return '';
  let q = '';
  const baseDir = c.baseDir?.trim();
  if (baseDir) q += `&baseDir=${encodeURIComponent(baseDir)}`;
  if (Number.isFinite(c.maxBytes) && (c.maxBytes as number) > 0) {
    q += `&maxBytes=${Math.floor(c.maxBytes as number)}`;
  }
  return q;
}

export function remoteFileMediaUrl(
  absPath: string,
  versionMs?: number,
  ssh?: RemoteMediaSshContext | null,
  constraints?: RemoteMediaFetchConstraints | null,
): string {
  const base = `xdt-file://open?path=${encodeURIComponent(absPath)}`;
  const withSsh = `${base}${sshContextQuery(ssh)}${constraintsQuery(constraints)}`;
  return versionMs ? `${withSsh}&v=${versionMs}` : withSsh;
}

export function buildFileBrowserGalleryImages(
  items: readonly FileBrowserGridItem[],
  absolutePathOf: (relPath: string) => string,
): MobileMessageGalleryImage[] {
  const images: MobileMessageGalleryImage[] = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const kind = item.thumb === 'image' ? 'image' : attachmentPreviewKind(item.name);
    if (kind !== 'image' && kind !== 'video') continue;
    const url = remoteFileMediaUrl(absolutePathOf(item.relPath), item.mtimeMs);
    const payload = buildMediaPayload(
      { kind, url, title: item.name, previewable: false },
      item.name,
    );
    if (payload.kind !== 'media') continue;
    images.push({ key: item.key, title: item.name, url, payload, subtitle: item.metaLabel || undefined });
  }
  return images;
}

export function createFileBrowserMediaResolver(deps: MobileRemoteMediaResolverDeps): ResolveRemoteMediaFn {
  const cache = new Map<string, MobileResolvedRemoteMedia>();
  return async (media, opts) => {
    const key = JSON.stringify([media.url, media.kind, media.videoCompat]);
    const cached = cache.get(key);
    if (cached && !opts?.forceRefresh && isResolvedRemoteMediaFresh(cached)) return cached;
    if (opts?.cachedOnly) throw new Error(i18n.t('files.gallery.cacheMiss'));
    const resolved = await resolveMobileRemoteMedia(media, deps, {
      ...(opts?.forceRefresh ? { skipCache: true } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(media.videoCompat ? { videoCompat: media.videoCompat } : {}),
    });
    cache.set(key, resolved);
    return resolved;
  };
}
