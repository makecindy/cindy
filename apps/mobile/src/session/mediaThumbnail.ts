import { isDesktopLocalMediaUrl, type MobileResolvedRemoteMedia } from '@/session/remoteMedia';
import { resolveUserImageTileGeometry } from '@cindy/maker-shared/user-image-strip';

export interface MediaThumbnailSource {
  kind: 'image' | 'video' | 'audio';
  url: string;
  previewable: boolean;
}

export type MediaThumbnailFallbackReason =
  | 'not-image'
  | 'not-desktop-url'
  | 'no-resolver'
  | 'error'
  | 'unsupported-mime';

export type MediaThumbnailPhase =
  | { kind: 'direct' }
  | { kind: 'resolving' }
  | { kind: 'resolved'; uri: string }
  | { kind: 'fallback'; reason: MediaThumbnailFallbackReason };

export type MediaThumbnailResolveState =
  | { status: 'idle' }
  | { status: 'retry'; source: string }
  | { status: 'loading' }
  | { status: 'ready'; media: MobileResolvedRemoteMedia }
  | { status: 'error'; error?: unknown };

export function shouldAutoResolveMediaThumbnail(
  media: MediaThumbnailSource,
  hasResolver: boolean,
): boolean {
  return media.kind === 'image'
    && !media.previewable
    && !!media.url
    && isDesktopLocalMediaUrl(media.url)
    && hasResolver;
}

export interface AttachmentImageIntrinsicSize {
  height: number;
  width: number;
}

export function attachmentImageDisplaySize(
  intrinsic: AttachmentImageIntrinsicSize | null,
  maxWidth: number,
  maxHeight: number,
): { height: number; width: number } {
  if (!intrinsic || !(intrinsic.width > 0) || !(intrinsic.height > 0)) {
    return { height: maxHeight, width: maxWidth };
  }
  const scale = Math.min(maxWidth / intrinsic.width, maxHeight / intrinsic.height, 1);
  return {
    height: Math.max(1, Math.round(intrinsic.height * scale)),
    width: Math.max(1, Math.round(intrinsic.width * scale)),
  };
}

export interface AttachmentTileLayout {
  frame: { height: number; width: number };
  image: { height: number; width: number };
  fit: 'cover' | 'natural';
  contentFit: 'cover' | 'contain';
  contentPosition: 'top' | 'center';
}

export function attachmentTileLayout(
  intrinsic: AttachmentImageIntrinsicSize | null,
  tileHeight: number,
): AttachmentTileLayout {
  const geometry = resolveUserImageTileGeometry(intrinsic, tileHeight);
  return {
    frame: { height: geometry.height, width: geometry.width },
    image: { height: geometry.imageHeight, width: geometry.imageWidth },
    fit: geometry.fit,
    contentFit: geometry.fit === 'cover' ? 'cover' : 'contain',
    contentPosition: geometry.anchor,
  };
}

export function mediaThumbnailPhase(
  media: MediaThumbnailSource,
  state: MediaThumbnailResolveState,
  hasResolver: boolean,
): MediaThumbnailPhase {
  if (media.kind !== 'image') return { kind: 'fallback', reason: 'not-image' };
  if (state.status === 'error') return { kind: 'fallback', reason: 'error' };
  if (media.previewable && media.url) return { kind: 'direct' };
  if (!media.url || !isDesktopLocalMediaUrl(media.url)) {
    return { kind: 'fallback', reason: 'not-desktop-url' };
  }
  if (!hasResolver) return { kind: 'fallback', reason: 'no-resolver' };
  if (state.status === 'ready') {
    if (!state.media.previewable) return { kind: 'fallback', reason: 'unsupported-mime' };
    return { kind: 'resolved', uri: state.media.url };
  }
  return { kind: 'resolving' };
}
