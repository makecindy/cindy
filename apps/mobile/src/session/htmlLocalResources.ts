const RESOURCE_ATTRS_BY_TAG: Readonly<Record<string, readonly string[]>> = {
  img: ['src'],
  script: ['src'],
  link: ['href'],
  source: ['src'],
  video: ['src', 'poster'],
  audio: ['src'],
  image: ['href', 'xlink:href', 'src'],
};

export const HTML_RESOURCE_LIMIT = 32;

export const HTML_RESOURCE_MAX_BYTES = 2 * 1024 * 1024;

export const HTML_RESOURCE_TOTAL_MAX_CHARS = 8 * 1024 * 1024;

const DATA_URI_PREFIX_MAX_CHARS = 64;

export function dataUriCharsForBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return DATA_URI_PREFIX_MAX_CHARS;
  return Math.ceil(bytes / 3) * 4 + DATA_URI_PREFIX_MAX_CHARS;
}

export function bytesForDataUriChars(chars: number): number {
  if (!Number.isFinite(chars)) return 0;
  const payload = Math.floor(chars) - DATA_URI_PREFIX_MAX_CHARS;
  if (payload <= 0) return 0;
  return Math.floor(payload / 4) * 3;
}

const RESOURCE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

export function htmlResourceMimeFor(fsPath: string): string | null {
  const dot = fsPath.lastIndexOf('.');
  if (dot < 0) return null;
  const lastSep = Math.max(fsPath.lastIndexOf('/'), fsPath.lastIndexOf('\\'));
  if (dot < lastSep) return null;
  return RESOURCE_MIME_BY_EXT[fsPath.slice(dot).toLowerCase()] ?? null;
}

const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_ROOT_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/;

export function isWindowsAbsPath(absPath: string): boolean {
  return WIN_ROOT_RE.test(absPath);
}

export function joinRemotePath(baseAbsPath: string, relPath: string): string {
  if (!baseAbsPath) return relPath;
  const win = isWindowsAbsPath(baseAbsPath);
  const sep = win ? '\\' : '/';
  const tail = win ? relPath.replace(/\//g, '\\') : relPath;
  return `${baseAbsPath}${baseAbsPath.endsWith(sep) ? '' : sep}${tail}`;
}

export interface HtmlResourceRef {
  start: number;
  end: number;
  raw: string;
  absPath: string;
  mimeType: string;
  fragment: string;
}

const NAMED_CHAR_REFS: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

export function decodeHtmlCharRefs(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      return String.fromCodePoint(code);
    }
    return NAMED_CHAR_REFS[body] ?? whole;
  });
}

export function resolveHtmlResourcePath(baseDirAbsPath: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !baseDirAbsPath) return null;
  if (trimmed.startsWith('#')) return null;
  if (trimmed.startsWith('//')) return null;
  if (HAS_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith('/')) return null;
  if (WIN_ABS_RE.test(trimmed)) return null;

  const pathOnly = trimmed.split(/[?#]/)[0] ?? '';
  if (!pathOnly) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    decoded = pathOnly;
  }

  const isWin = isWindowsAbsPath(baseDirAbsPath);
  const segments = decoded.split(/[\\/]/);
  const kept: string[] = [];
  for (const seg of segments) {
    if (seg === '..') return null;
    if (seg === '.' || seg === '') continue;
    kept.push(seg);
  }
  if (kept.length === 0) return null;

  const sep = isWin ? '\\' : '/';
  const base = baseDirAbsPath.replace(/[\\/]+$/, '') || (baseDirAbsPath.startsWith('/') ? '' : baseDirAbsPath);
  return `${base}${sep}${kept.join(sep)}`;
}

export function htmlBaseDirOf(htmlAbsPath: string): string {
  const lastSep = Math.max(htmlAbsPath.lastIndexOf('/'), htmlAbsPath.lastIndexOf('\\'));
  if (lastSep < 0) return '';
  if (lastSep === 0) return '/';
  return htmlAbsPath.slice(0, lastSep);
}

const RAW_TEXT_CONTENT_TAGS = ['script', 'style', 'textarea', 'title'] as const;

const TAG_SCAN_SKIP_TAGS = RAW_TEXT_CONTENT_TAGS;
const CSS_SCAN_SKIP_TAGS = RAW_TEXT_CONTENT_TAGS.filter((t) => t !== 'style');

export function findRawTextContentSpans(
  html: string,
  tags: readonly string[] = RAW_TEXT_CONTENT_TAGS,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (tags.length === 0) return spans;
  const openRe = new RegExp(`<(${tags.join('|')})\\b[^<>]*>`, 'gi');
  let open: RegExpExecArray | null;
  while ((open = openRe.exec(html)) !== null) {
    const tag = open[1].toLowerCase();
    const bodyStart = open.index + open[0].length;
    const rest = html.slice(bodyStart);
    const rel = rest.search(new RegExp(`</${tag}(?=[\\s/>])`, 'i'));
    const bodyEnd = rel < 0 ? html.length : bodyStart + rel;
    if (bodyEnd > bodyStart) spans.push({ start: bodyStart, end: bodyEnd });
    openRe.lastIndex = bodyEnd;
  }
  return spans;
}

function isInsideSpans(pos: number, spans: readonly { start: number; end: number }[]): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid];
    if (pos < s.start) hi = mid - 1;
    else if (pos >= s.end) lo = mid + 1;
    else return true;
  }
  return false;
}

function findCssUrlRefs(css: string): Array<{ start: number; end: number; value: string }> {
  const out: Array<{ start: number; end: number; value: string }> = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(css)) !== null) {
    const value = m[1] ?? m[2] ?? m[3] ?? '';
    if (!value) continue;
    const at = m.index + m[0].indexOf(value);
    out.push({ start: at, end: at + value.length, value });
  }
  return out;
}

export function collectHtmlLocalResourceRefs(
  html: string,
  baseDirAbsPath: string,
): HtmlResourceRef[] {
  if (!html || !baseDirAbsPath) return [];
  const refs: HtmlResourceRef[] = [];
  const push = (start: number, end: number, raw: string): void => {
    const decoded = decodeHtmlCharRefs(raw);
    const absPath = resolveHtmlResourcePath(baseDirAbsPath, decoded);
    if (!absPath) return;
    const hashAt = decoded.indexOf('#');
    const fragment = hashAt >= 0 ? decoded.slice(hashAt) : '';
    const mimeType = htmlResourceMimeFor(absPath);
    if (!mimeType) return;
    refs.push({ start, end, raw, absPath, mimeType, fragment });
  };

  const tagScanSkipSpans = findRawTextContentSpans(html, TAG_SCAN_SKIP_TAGS);
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^<>]*)>/g;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(html)) !== null) {
    if (isInsideSpans(tag.index, tagScanSkipSpans)) continue;
    const attrs = RESOURCE_ATTRS_BY_TAG[tag[1].toLowerCase()];
    const attrsText = tag[2];
    const attrsOffset = tag.index + 1 + tag[1].length;
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9:._-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let attr: RegExpExecArray | null;
    while ((attr = attrRe.exec(attrsText)) !== null) {
      const attrName = attr[1].toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      if (!value) continue;
      const valueStartOf = (): number => {
        const q = attr![2] !== undefined || attr![3] !== undefined;
        return attrsOffset + attr!.index + attr![0].length - value.length - (q ? 1 : 0);
      };
      if (attrName === 'style') {
        const styleAttrOffset = valueStartOf();
        for (const hit of findCssUrlRefs(value)) {
          push(styleAttrOffset + hit.start, styleAttrOffset + hit.end, hit.value);
        }
        continue;
      }
      if (!attrs || !attrs.includes(attrName)) continue;
      const valueStart = valueStartOf();
      push(valueStart, valueStart + value.length, value);
    }
  }

  const cssScanSkipSpans = findRawTextContentSpans(html, CSS_SCAN_SKIP_TAGS);
  const styleRe = /<style\b[^<>]*>([\s\S]*?)<\/style\s*>/gi;
  let style: RegExpExecArray | null;
  while ((style = styleRe.exec(html)) !== null) {
    if (isInsideSpans(style.index, cssScanSkipSpans)) continue;
    const body = style[1];
    const bodyOffset = style.index + style[0].indexOf(body, style[0].indexOf('>'));
    for (const hit of findCssUrlRefs(body)) {
      push(bodyOffset + hit.start, bodyOffset + hit.end, hit.value);
    }
  }

  return refs.sort((a, b) => a.start - b.start);
}

export function applyHtmlResourceUrls(
  html: string,
  refs: readonly HtmlResourceRef[],
  urlByAbsPath: ReadonlyMap<string, string>,
): string {
  let out = html;
  for (let i = refs.length - 1; i >= 0; i -= 1) {
    const ref = refs[i];
    const url = urlByAbsPath.get(ref.absPath);
    if (!url) continue;
    out = out.slice(0, ref.start) + url + ref.fragment + out.slice(ref.end);
  }
  return out;
}

export interface HtmlResourceFetchTarget {
  absPath: string;
  mimeType: string;
  refCount: number;
}

export function planHtmlResourceFetches(refs: readonly HtmlResourceRef[]): {
  targets: HtmlResourceFetchTarget[];
  skipped: number;
} {
  const seen = new Map<string, HtmlResourceFetchTarget>();
  const targets: HtmlResourceFetchTarget[] = [];
  let skipped = 0;
  for (const ref of refs) {
    const known = seen.get(ref.absPath);
    if (known) {
      known.refCount += 1;
      continue;
    }
    if (targets.length >= HTML_RESOURCE_LIMIT) {
      seen.set(ref.absPath, { absPath: ref.absPath, mimeType: ref.mimeType, refCount: 1 });
      skipped += 1;
      continue;
    }
    const target: HtmlResourceFetchTarget = {
      absPath: ref.absPath,
      mimeType: ref.mimeType,
      refCount: 1,
    };
    seen.set(ref.absPath, target);
    targets.push(target);
  }
  return { targets, skipped };
}
