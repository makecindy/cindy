export type MediaScheme =
  | 'xdt-image'
  | 'xdt-video'
  | 'xdt-model'
  | 'xdt-file'
  | 'xdt-audio'
  | 'cindy-media';

export const MEDIA_SCHEMES: readonly MediaScheme[] = [
  'xdt-image',
  'xdt-video',
  'xdt-model',
  'xdt-file',
  'xdt-audio',
  'cindy-media',
];

const URL_PATTERN = new RegExp(
  `\\b(?:${MEDIA_SCHEMES.join('|')}):\\/\\/[^\\s"'<>()\\[\\]{}\\\\]+`,
  'g',
);

export interface CollectedMediaUrl {
  scheme: MediaScheme;
  url: string;
}

export function collectMediaUrls(content: string): CollectedMediaUrl[] {
  const seen = new Set<string>();
  const out: CollectedMediaUrl[] = [];
  for (const match of content.match(URL_PATTERN) ?? []) {
    if (seen.has(match)) continue;
    seen.add(match);
    const scheme = match.slice(0, match.indexOf(':')) as MediaScheme;
    out.push({ scheme, url: match });
  }
  return out;
}

export function parseImageUrl(url: string): { host: string; filename: string } | null {
  const parsed = tryParseUrl(url);
  if (!parsed || parsed.protocol !== 'xdt-image:') return null;
  try {
    const host = decodeURIComponent(parsed.hostname);
    const filename = decodeURIComponent(
      parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname,
    );
    if (!host || !filename) return null;
    return { host, filename };
  } catch {
    return null;
  }
}

export function extractLoosePath(url: string): string | null {
  const parsed = tryParseUrl(url);
  if (!parsed) return null;
  if (parsed.protocol !== 'xdt-file:' && parsed.protocol !== 'xdt-audio:') return null;
  const raw = parsed.searchParams.get('path');
  return raw ? raw : null;
}

export function buildLooseUrl(scheme: 'xdt-file' | 'xdt-audio', absPath: string): string {
  const encoded = encodeURIComponent(absPath).replace(
    /[()!'*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${scheme}://local/?path=${encoded}`;
}

export interface MediaRewriteRules {
  imageSessionId?: { from: string; to: string };
  urlMap?: ReadonlyMap<string, string>;
}

export function rewriteMediaUrls(content: string, rules: MediaRewriteRules): string {
  let result = content;
  if (rules.urlMap && rules.urlMap.size > 0) {
    const map = rules.urlMap;
    result = result.replace(URL_PATTERN, (match) => map.get(match) ?? match);
  }
  if (rules.imageSessionId && rules.imageSessionId.from !== rules.imageSessionId.to) {
    result = result
      .split(`xdt-image://${rules.imageSessionId.from}/`)
      .join(`xdt-image://${rules.imageSessionId.to}/`);
  }
  return result;
}

function tryParseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}
