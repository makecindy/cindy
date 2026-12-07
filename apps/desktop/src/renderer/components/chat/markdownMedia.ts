import { parseRemoteMediaUrl } from '../../../shared/remoteMediaUrl';

const MANAGED_MEDIA_SCHEME_RE = /^(?:cindy-media|xdt-image|xdt-video|cindy-remote-media):\/\//i;
const VIDEO_EXTENSION_RE = /\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i;

export function isManagedMarkdownMediaUrl(src: string | undefined): src is string {
  if (!src) return false;
  return MANAGED_MEDIA_SCHEME_RE.test(parseRemoteMediaUrl(src)?.origUrl ?? src);
}

function managedVideoTarget(src: string): string | null {
  const target = parseRemoteMediaUrl(src)?.origUrl ?? src;
  return isManagedMarkdownMediaUrl(target) && VIDEO_EXTENSION_RE.test(target) ? target : null;
}

export function isManagedMarkdownVideoUrl(src: string | undefined): src is string {
  return Boolean(src && managedVideoTarget(src));
}

export function markdownMediaFilename(src: string, alt?: string): string {
  const label = alt?.trim();
  if (label) return label;

  const target = parseRemoteMediaUrl(src)?.origUrl ?? src;
  try {
    const pathname = new URL(target).pathname;
    const filename = decodeURIComponent(pathname.split('/').pop() ?? '').trim();
    if (filename) return filename;
  } catch {
  }
  return 'video';
}
