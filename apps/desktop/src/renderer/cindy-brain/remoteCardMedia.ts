import { readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { REMOTE_MEDIA_RETRY_BASE_MS, REMOTE_MEDIA_RETRY_MAX } from '../hooks/useRemoteMediaErrorRetry';
import { markMediaReload } from '../../shared/mediaReload';
import { isRemoteMediaUrl, rewriteToRemoteMedia, toRemoteMediaPreviewUrl } from '../../shared/remoteMediaUrl';

const MEDIA_URL = 'cindy-media:\\/\\/blobs\\/[0-9a-f]{64}\\.[a-z0-9]+';
const MEDIA_ATTR_RE = new RegExp(`^(?:src|data-ghost-audio)="(${MEDIA_URL})"$`);
const CSS_URL_RE = new RegExp(`(url\\((?:"|&quot;|')?)(${MEDIA_URL})`, 'g');
const TAG_RE = /<[a-z][^\s/>]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const ATTR_RE = /\s[^\s"'<>/=]+(?:="[^"]*"|='[^']*')?/g;
const STYLE_BLOCK_RE = /(<style\b[^>]*>)([^]*?)(<\/style>)/gi;

function toRemote(url: string, deviceId: string): string {
  return toRemoteMediaPreviewUrl(rewriteToRemoteMedia(url, deviceId));
}

function rewriteCss(css: string, deviceId: string): string {
  return css.replace(CSS_URL_RE, (_m, prefix: string, url: string) => prefix + toRemote(url, deviceId));
}

export function withRemoteCardMedia(html: string, deviceId: string): string {
  if (readMailCard(html)) return html;
  return html
    .replace(STYLE_BLOCK_RE, (_m, open: string, css: string, close: string) => open + rewriteCss(css, deviceId) + close)
    .replace(TAG_RE, tag => tag.replace(ATTR_RE, attr => {
      const media = MEDIA_ATTR_RE.exec(attr.trimStart());
      if (media) return attr.replace(media[1], toRemote(media[1], deviceId));
      const style = /^style="([^"]*)"$/.exec(attr.trimStart());
      return style ? attr.replace(style[1], rewriteCss(style[1], deviceId)) : attr;
    }));
}

export function retryRemoteCardImage(img: HTMLImageElement): void {
  const src = img.getAttribute('src');
  if (!src || !isRemoteMediaUrl(src)) return;
  let retries = 0;
  let current = src;
  const retry = () => {
    if (retries >= REMOTE_MEDIA_RETRY_MAX) return;
    setTimeout(() => {
      if (!img.isConnected || img.getAttribute('src') !== current) return;
      current = markMediaReload(src);
      img.setAttribute('src', current);
    }, REMOTE_MEDIA_RETRY_BASE_MS * 2 ** retries);
    retries += 1;
  };
  img.addEventListener('error', retry);
  if (img.complete && img.naturalWidth === 0) retry();
}
