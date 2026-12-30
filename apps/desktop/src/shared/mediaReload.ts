import {
  isRemoteMediaUrl,
  nextRemoteMediaManualRetryToken,
  toRemoteMediaManualRetryUrl,
} from './remoteMediaUrl';

const MEDIA_RELOAD_MARK_RE = /#reload-\d+$/;

let nextReloadSeq = 0;

export function stripMediaReloadMark(url: string): string {
  return url.replace(MEDIA_RELOAD_MARK_RE, '');
}

export function markMediaReload(url: string): string {
  nextReloadSeq += 1;
  return `${stripMediaReloadMark(url)}#reload-${nextReloadSeq}`;
}

export function freshMediaUrl(url: string): string {
  return isRemoteMediaUrl(url)
    ? toRemoteMediaManualRetryUrl(url, nextRemoteMediaManualRetryToken())
    : markMediaReload(url);
}
