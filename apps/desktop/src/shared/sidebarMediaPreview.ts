import { withoutLocalMediaUrlKey } from './localMediaUrl.js';
import { MAX_STATE_JSON_BYTES } from './rightSidebarTabState.js';

export interface SidebarMediaPreview {
  kind: 'image' | 'video' | 'audio' | 'model';
  src: string;
  name: string;
  time?: number;
  poster?: string;
}

export function isSidebarMediaSource(src: string, kind: SidebarMediaPreview['kind']): boolean {
  if (src.length > MAX_STATE_JSON_BYTES || !/^[a-z-]+:\/\//i.test(src)) return false;
  try {
    const url = new URL(src);
    if (url.username || url.password) return false;
    if (['cindy-media:', 'cindy-remote-media:', 'xdt-file:'].includes(url.protocol)) return true;
    return kind !== 'model' && ['http:', 'https:', `xdt-${kind}:`].includes(url.protocol);
  } catch {
    return false;
  }
}

export function parseSidebarMediaPreview(raw: unknown): SidebarMediaPreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, src, name, time, poster } = raw as Partial<SidebarMediaPreview>;
  if (
    (kind !== 'image' && kind !== 'video' && kind !== 'audio' && kind !== 'model') ||
    typeof src !== 'string' || !isSidebarMediaSource(src, kind) ||
    typeof name !== 'string' || name.length > 256 ||
    (time !== undefined && ((kind !== 'video' && kind !== 'audio') || !Number.isFinite(time) || time < 0)) ||
    (poster !== undefined && (kind !== 'model' || typeof poster !== 'string' || !isSidebarMediaSource(poster, 'image')))
  ) return null;
  const preview: SidebarMediaPreview = {
    kind,
    src: withoutLocalMediaUrlKey(src),
    name,
    ...(time === undefined ? {} : { time }),
    ...(poster === undefined ? {} : { poster: withoutLocalMediaUrlKey(poster) }),
  };
  return new TextEncoder().encode(JSON.stringify(preview)).length <= MAX_STATE_JSON_BYTES
    ? preview
    : null;
}
