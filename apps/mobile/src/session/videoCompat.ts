import type { FilePeerVideoCompat } from '@cindy/device-link';

export function isWebmPathOrUrl(pathOrUrl: string | null | undefined): boolean {
  if (!pathOrUrl) return false;
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return false;
  if (/\.webm(?:$|[?#])/i.test(trimmed)) return true;
  const match = /[?&]path=([^&#]+)/i.exec(trimmed);
  if (!match) return false;
  try {
    return /\.webm$/i.test(decodeURIComponent(match[1]));
  } catch {
    return /\.webm$/i.test(match[1]);
  }
}

export function videoCompatForPlatform(
  pathOrUrl: string | null | undefined,
  platform: string,
): FilePeerVideoCompat | undefined {
  return platform === 'ios' && isWebmPathOrUrl(pathOrUrl) ? 'mp4' : undefined;
}

export function isIosUnplayableWebm(
  pathOrUrl: string | null | undefined,
  mimeType: string | null | undefined,
  platform: string,
): boolean {
  if (platform !== 'ios') return false;
  const normalizedMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (normalizedMime === 'video/webm') return true;
  if (normalizedMime && normalizedMime !== 'application/octet-stream') return false;
  return isWebmPathOrUrl(pathOrUrl);
}
