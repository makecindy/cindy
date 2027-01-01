import { NETWORK_FILE_KEY_PARAM } from './networkPath';
import { stripWindowsDriveUriSlash } from './pathText';

const LOCAL_MEDIA_URL_RE = /^xdt-(?:file|image|audio|video):\/\/([^?#]*)(?:\?([^#]*))?/;

function parseLocalMediaUrl(url: string): { hostlessPath: string | null; query: URLSearchParams } | null {
  const match = LOCAL_MEDIA_URL_RE.exec(url.replace(/[\t\n\r]/g, ''));
  if (!match) return null;
  const query = new URLSearchParams(match[2] ?? '');
  if (!match[1].startsWith('/') || match[1] === '/') return { hostlessPath: null, query };
  let decoded = match[1];
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
  }
  return { hostlessPath: stripWindowsDriveUriSlash(decoded), query };
}

export function localMediaUrlPaths(url: string): string[] {
  const parsed = parseLocalMediaUrl(url);
  if (!parsed) return [];
  const paths = [parsed.hostlessPath, ...parsed.query.getAll('path')];
  return [...new Set(paths.filter((path): path is string => Boolean(path)))];
}

export function withoutLocalMediaUrlKey(url: string): string {
  return url.replace(/^(xdt-(?:file|image|audio|video):\/\/[^?#]*\?)([^#]*)/, (_, address: string, query: string) =>
    address + query.split('&').filter((part) => !new URLSearchParams(part).has(NETWORK_FILE_KEY_PARAM)).join('&'));
}

export function localMediaUrlOptions(url: string): string {
  const parsed = parseLocalMediaUrl(url);
  if (!parsed) return '';
  const options = [...parsed.query]
    .filter(([name]) => name !== 'path' && name !== NETWORK_FILE_KEY_PARAM)
    .map(([name, value]) => `&${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  return options.join('') + (/#.*$/s.exec(url)?.[0] ?? '');
}
