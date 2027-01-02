import { sniffMediaMime } from './sniffMediaMime.js';

export const SVG_MIME = 'image/svg+xml';

const PROBE_BYTES = 4096;
export const DECLARED_SVG_PROBE_BYTES = 64 * 1024;
const NO_SCRIPTS_OR_NETWORK = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const SKIPPED = [['<?', '?>'], ['<!--', '-->'], ['<!', '>']] as const;
const PLAIN_ROOT = /^<svg[\s/>]/;
const DECLARED_ROOT = /^<(?:[\p{ID_Start}_][\p{ID_Continue}.-]*:)?svg[\s/>]/u;

function doctypeEnd(text: string): number {
  let subsetDepth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '<' && (text.startsWith('<!--', i) || text.startsWith('<?', i))) {
      const close = text.startsWith('<!--', i) ? '-->' : '?>';
      const end = text.indexOf(close, i + 2);
      if (end < 0) return -1;
      i = end + close.length - 1;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[') subsetDepth += 1;
    else if (ch === ']') subsetDepth = Math.max(0, subsetDepth - 1);
    else if (ch === '>' && subsetDepth === 0) return i + 1;
  }
  return -1;
}

function utf16BomEncoding(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.byteLength < 2) return null;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    if (bytes.byteLength >= 4 && bytes[2] === 0x00 && bytes[3] === 0x00) return null;
    return 'utf-16le';
  }
  return null;
}

function decodeProbe(bytes: Uint8Array, declared: boolean): string {
  const probe = bytes.subarray(0, declared ? DECLARED_SVG_PROBE_BYTES : PROBE_BYTES);
  const encoding = declared ? utf16BomEncoding(probe) : null;
  return new TextDecoder(encoding ?? 'utf-8').decode(probe);
}

function startsWithSvgRoot(bytes: Uint8Array, declared = false): boolean {
  let text = decodeProbe(bytes, declared).trimStart();
  for (let skipped = SKIPPED.find(([open]) => text.startsWith(open)); skipped;) {
    const balancedDoctype = declared && /^<!doctype/i.test(text);
    const end = balancedDoctype ? doctypeEnd(text) : text.indexOf(skipped[1], skipped[0].length);
    if (end < 0) return false;
    text = text.slice(balancedDoctype ? end : end + skipped[1].length).trimStart();
    skipped = SKIPPED.find(([open]) => text.startsWith(open));
  }
  return (declared ? DECLARED_ROOT : PLAIN_ROOT).test(text);
}

export function isSvg(bytes: Uint8Array, declaredMime = ''): boolean {
  if (startsWithSvgRoot(bytes)) return true;
  if (declaredMime !== SVG_MIME) return false;
  const sniffed = sniffMediaMime(bytes);
  if (sniffed !== null && !(utf16BomEncoding(bytes) === 'utf-16le' && sniffed === 'audio/mpeg')) {
    return false;
  }
  return startsWithSvgRoot(bytes, true);
}

export function restrictSvg(response: Response): Response {
  if (response.headers.get('Content-Type') === SVG_MIME) {
    response.headers.set('Content-Security-Policy', NO_SCRIPTS_OR_NETWORK);
  }
  return response;
}
