import { hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import { composerImagePreviewUrl } from '../../shared/composerImagePreview';
import { isRemoteMediaUrl, parseRemoteMediaUrl, toRemoteMediaPreviewUrl } from '../../shared/remoteMediaUrl';
import { videoCoverUrl } from '../../shared/videoCoverUrl';

export function imageThumbnailUrl(src: string): string | undefined {
  const url = isRemoteMediaUrl(src) ? toRemoteMediaPreviewUrl(src) : composerImagePreviewUrl(src);
  return url === src ? undefined : url;
}

export function remoteVideoCoverUrl(src: string): string | undefined {
  const remote = parseRemoteMediaUrl(src);
  return remote?.origin.kind === 'device' && hasVideoCover(remote.origUrl) ? videoCoverUrl(src) : undefined;
}
