export const MAX_MEDIA_DOWNLOAD_SOURCES = 64;

export interface MediaDownloadSources {
  hosts: string[];
}

const DNS_NAME = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const LOCAL_SUFFIX = /\.(?:local|localhost|internal|lan|arpa)$/;

export function normalizeMediaDownloadSource(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 4096 || /\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text.includes('://') ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  return DNS_NAME.test(host) && !LOCAL_SUFFIX.test(host) ? host : null;
}
