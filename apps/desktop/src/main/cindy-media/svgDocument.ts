import { sniffMediaMime } from './sniffMediaMime.js';

export const SVG_MIME = 'image/svg+xml';

const PROBE_BYTES = 4096;
export const DECLARED_SVG_PROBE_BYTES = 64 * 1024;
const NO_SCRIPTS_OR_NETWORK = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const SKIPPED = [['<?', '?>'], ['<!--', '-->'], ['<!', '>']] as const;
const PLAIN_ROOT = /^<svg[\s/>]/;
const DECLARED_ROOT = /^<(?:[A-Za-z_][\w.-]*:)?svg[\s/>]/;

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

function startsWithSvgRoot(bytes: Uint8Array, declared = false): boolean {
  let text = new TextDecoder().decode(bytes.subarray(0, declared ? DECLARED_SVG_PROBE_BYTES : PROBE_BYTES)).trimStart();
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
  return startsWithSvgRoot(bytes) || (declaredMime === SVG_MIME && sniffMediaMime(bytes) === null && startsWithSvgRoot(bytes, true));
}

export function restrictSvg(response: Response): Response {
  if (response.headers.get('Content-Type') === SVG_MIME) {
    response.headers.set('Content-Security-Policy', NO_SCRIPTS_OR_NETWORK);
  }
  return response;
}
