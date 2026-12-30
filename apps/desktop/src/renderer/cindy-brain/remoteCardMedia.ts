import { readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { REMOTE_MEDIA_RETRY_BASE_MS, REMOTE_MEDIA_RETRY_MAX } from '../hooks/useRemoteMediaErrorRetry';
import { isRemoteMediaUrl, rewriteToRemoteMedia, toRemoteMediaPreviewUrl } from '../../shared/remoteMediaUrl';

const CARD_MEDIA_RE = /(\s(?:src|data-ghost-audio)="|url\((?:"|&quot;)?)(cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+)/g;

export function withRemoteCardMedia(html: string, deviceId: string): string {
  if (readMailCard(html)) return html;
  return html.replace(CARD_MEDIA_RE, (_match, prefix: string, url: string) =>
    prefix + toRemoteMediaPreviewUrl(rewriteToRemoteMedia(url, deviceId)));
}

export function retryRemoteCardImage(img: HTMLImageElement): void {
  const src = img.getAttribute('src');
  if (!src || !isRemoteMediaUrl(src)) return;
  let retries = 0;
  const retry = () => {
    if (retries >= REMOTE_MEDIA_RETRY_MAX) return;
    setTimeout(() => {
      if (img.isConnected && img.getAttribute('src') === src) img.setAttribute('src', src);
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retries);
    retries += 1;
  };
  img.addEventListener('error', retry);
  if (img.complete && img.naturalWidth === 0) retry();
}
