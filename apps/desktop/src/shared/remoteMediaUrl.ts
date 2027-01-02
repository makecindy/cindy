import { withoutLocalMediaUrlKey } from './localMediaUrl';

export const REMOTE_MEDIA_SCHEME = 'cindy-remote-media';
export const REMOTE_MEDIA_HOST = 'm';

export type RemoteMediaOrigin =
  | {
      kind: 'device';
      deviceId: string;
      ssh?: { sessionId: string; remoteHostId: string; workdir: string };
    }
  | { kind: 'ssh'; remoteHostId: string; workdir: string };

export const LOCAL_MEDIA_SCHEMES = [
  'xdt-image://',
  'xdt-video://',
  'xdt-file://',
  'xdt-audio://',
  'cindy-media://',
] as const;

const SSH_PATH_SCHEMES = ['xdt-file://', 'xdt-audio://'] as const;

export function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 =
    typeof btoa !== 'undefined'
      ? btoa(binary)
      : Buffer.from(binary, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): string {
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const binary =
    typeof atob !== 'undefined'
      ? atob(b64)
      : Buffer.from(b64, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeRemoteMediaOriginToken(origin: RemoteMediaOrigin): string {
  if (origin.kind === 'device') return origin.deviceId;
  return JSON.stringify({ k: 'ssh', id: origin.remoteHostId, wd: origin.workdir });
}

export function decodeRemoteMediaOriginToken(token: string): RemoteMediaOrigin | null {
  if (!token) return null;
  if (token.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(token);
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (rec.k === 'ssh' && typeof rec.id === 'string' && rec.id && typeof rec.wd === 'string' && rec.wd) {
          return { kind: 'ssh', remoteHostId: rec.id, workdir: rec.wd };
        }
        if (rec.k === 'dev' && typeof rec.id === 'string' && rec.id) {
          return { kind: 'device', deviceId: rec.id };
        }
        return null;
      }
    } catch {
    }
  }
  return { kind: 'device', deviceId: token };
}

export function isRewritableMediaUrl(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    LOCAL_MEDIA_SCHEMES.some((scheme) => url.startsWith(scheme))
  );
}

export function extractMediaPathQuery(url: string): string | null {
  if (!SSH_PATH_SCHEMES.some((s) => url.startsWith(s))) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const p = parsed.searchParams.get('path');
  if (!p) return null;
  const isAbs = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  return isAbs ? p : null;
}

function isPosixAbsMediaPath(p: string): boolean {
  if (!p.startsWith('/') || p.length <= 1 || p.includes('\0')) return false;
  return !p.split('/').includes('..');
}

export function isSshRewritableMediaUrl(url: unknown, workdir: string): url is string {
  if (typeof url !== 'string' || !workdir) return false;
  const p = extractMediaPathQuery(url);
  return p !== null && isPosixAbsMediaPath(p);
}

function appendDeviceSshContext(
  url: string,
  ssh: { sessionId: string; remoteHostId: string; workdir: string },
): string {
  if (!SSH_PATH_SCHEMES.some((s) => url.startsWith(s))) return url;
  const p = extractMediaPathQuery(url);
  if (!p || !p.startsWith('/')) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set('sessionId', ssh.sessionId);
    parsed.searchParams.set('remoteHostId', ssh.remoteHostId);
    parsed.searchParams.set('workdir', ssh.workdir);
    return parsed.toString();
  } catch {
    return url;
  }
}

export function buildRemoteMediaUrl(origin: RemoteMediaOrigin, origUrl: string): string {
  const token = encodeRemoteMediaOriginToken(origin);
  return `${REMOTE_MEDIA_SCHEME}://${REMOTE_MEDIA_HOST}/${toBase64Url(token)}/${toBase64Url(origUrl)}`;
}

export function isRemoteMediaUrl(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith(`${REMOTE_MEDIA_SCHEME}://`);
}

export function parseRemoteMediaUrl(
  url: string,
): { origin: RemoteMediaOrigin; origUrl: string } | null {
  if (!isRemoteMediaUrl(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.host !== REMOTE_MEDIA_HOST) return null;
  const segs = parsed.pathname.replace(/^\/+/, '').split('/');
  if (segs.length !== 2 || !segs[0] || !segs[1]) return null;
  try {
    const origin = decodeRemoteMediaOriginToken(fromBase64Url(segs[0]));
    const origUrl = fromBase64Url(segs[1]);
    if (!origin || !origUrl) return null;
    return { origin, origUrl };
  } catch {
    return null;
  }
}

export function rewriteToRemoteMediaOrigin(
  localUrl: string,
  origin: RemoteMediaOrigin | undefined,
): string {
  if (!origin) return localUrl;
  if (isRemoteMediaUrl(localUrl)) return localUrl;
  const url = withoutLocalMediaUrlKey(localUrl);
  if (origin.kind === 'device') {
    if (!isRewritableMediaUrl(url)) return url;
    const targetUrl = origin.ssh ? appendDeviceSshContext(url, origin.ssh) : url;
    return buildRemoteMediaUrl(origin, targetUrl);
  }
  if (!isSshRewritableMediaUrl(url, origin.workdir)) return url;
  return buildRemoteMediaUrl(origin, url);
}

export function rewriteToRemoteMedia(url: string, deviceId: string | undefined): string {
  return rewriteToRemoteMediaOrigin(url, deviceId ? { kind: 'device', deviceId } : undefined);
}

export const REMOTE_MEDIA_PREVIEW_QUERY = 'preview';
export const REMOTE_MEDIA_PREVIEW_DEFAULT_WIDTH = 1024;
const REMOTE_MEDIA_PREVIEW_MIN_WIDTH = 128;
const REMOTE_MEDIA_PREVIEW_MAX_WIDTH = 1600;
const PREVIEWABLE_IMAGE_SCHEMES = ['xdt-image://', 'cindy-media://', 'xdt-file://'] as const;
const NON_PREVIEWABLE_MEDIA_EXT_RE =
  /\.(?:mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac|gif|svg|glb|gltf)(?:[?#]|$)/i;

function clampPreviewWidth(maxWidth: number): number {
  return Math.min(
    REMOTE_MEDIA_PREVIEW_MAX_WIDTH,
    Math.max(REMOTE_MEDIA_PREVIEW_MIN_WIDTH, Math.round(maxWidth)),
  );
}

export function parseRemoteMediaPreview(
  url: string,
): { maxWidth: number; format: 'webp' } | undefined {
  if (!isRemoteMediaUrl(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const raw = parsed.searchParams.get(REMOTE_MEDIA_PREVIEW_QUERY);
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const width = Number(raw);
  if (!Number.isSafeInteger(width) || width <= 0) return undefined;
  return { maxWidth: clampPreviewWidth(width), format: 'webp' };
}

export function toRemoteMediaPreviewUrl(
  url: string,
  maxWidth = REMOTE_MEDIA_PREVIEW_DEFAULT_WIDTH,
): string {
  const parsed = parseRemoteMediaUrl(url);
  if (!parsed || parsed.origin.kind !== 'device') return url;
  if (!PREVIEWABLE_IMAGE_SCHEMES.some((scheme) => parsed.origUrl.startsWith(scheme))) {
    return url;
  }
  const pathTarget = extractMediaPathQuery(parsed.origUrl) ?? parsed.origUrl;
  if (NON_PREVIEWABLE_MEDIA_EXT_RE.test(pathTarget)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set(REMOTE_MEDIA_PREVIEW_QUERY, String(clampPreviewWidth(maxWidth)));
    return u.toString();
  } catch {
    return url;
  }
}

export function stripRemoteMediaPreview(url: string): string {
  if (!isRemoteMediaUrl(url)) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has(REMOTE_MEDIA_PREVIEW_QUERY)) return url;
    u.searchParams.delete(REMOTE_MEDIA_PREVIEW_QUERY);
    return u.toString();
  } catch {
    return url;
  }
}

const REMOTE_MEDIA_REQUESTED_QUERY = 'requested';

export function toRequestedRemoteMediaUrl(url: string): string {
  if (!isRemoteMediaUrl(url)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set(REMOTE_MEDIA_REQUESTED_QUERY, '1');
    return u.toString();
  } catch {
    return url;
  }
}

export function isRequestedRemoteMediaUrl(url: string): boolean {
  return isRemoteMediaUrl(url) && URL.canParse(url) && new URL(url).searchParams.has(REMOTE_MEDIA_REQUESTED_QUERY);
}

export const REMOTE_MEDIA_RETRY_QUERY = 'retry';
const REMOTE_MEDIA_RETRY_TOKEN_RE = /^[A-Za-z0-9_-]{1,32}$/;

const manualRetryPrefix =
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10) || 'r';
let nextManualRetrySeq = 0;

export function nextRemoteMediaManualRetryToken(): string {
  nextManualRetrySeq += 1;
  return `${manualRetryPrefix}-${nextManualRetrySeq}`;
}

export function parseRemoteMediaManualRetry(url: string): string | undefined {
  if (!isRemoteMediaUrl(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const raw = parsed.searchParams.get(REMOTE_MEDIA_RETRY_QUERY);
  if (raw === null || !REMOTE_MEDIA_RETRY_TOKEN_RE.test(raw)) return undefined;
  return raw;
}

export function toRemoteMediaManualRetryUrl(url: string, token: string): string {
  if (!isRemoteMediaUrl(url) || !REMOTE_MEDIA_RETRY_TOKEN_RE.test(token)) return url;
  try {
    const u = new URL(url);
    u.searchParams.set(REMOTE_MEDIA_RETRY_QUERY, token);
    return u.toString();
  } catch {
    return url;
  }
}

export function stripRemoteMediaRetry(url: string): string {
  if (!isRemoteMediaUrl(url)) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has(REMOTE_MEDIA_RETRY_QUERY)) return url;
    u.searchParams.delete(REMOTE_MEDIA_RETRY_QUERY);
    return u.toString();
  } catch {
    return url;
  }
}
