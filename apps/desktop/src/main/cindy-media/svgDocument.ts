import { sniffMediaMime } from './sniffMediaMime.js';

export const SVG_MIME = 'image/svg+xml';

const PROBE_BYTES = 4096;
const NO_SCRIPTS_OR_NETWORK = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const SKIPPED = [['<?', '?>'], ['<!--', '-->'], ['<!', '>']] as const;

function startsWithSvgRoot(bytes: Uint8Array): boolean {
  let text = new TextDecoder().decode(bytes.subarray(0, PROBE_BYTES)).trimStart();
  for (let skipped = SKIPPED.find(([open]) => text.startsWith(open)); skipped;) {
    const end = text.indexOf(skipped[1], skipped[0].length);
    if (end < 0) return false;
    text = text.slice(end + skipped[1].length).trimStart();
    skipped = SKIPPED.find(([open]) => text.startsWith(open));
  }
  return /^<svg[\s/>]/.test(text);
}

export function isSvg(bytes: Uint8Array, declaredMime = ''): boolean {
  return startsWithSvgRoot(bytes) || (declaredMime === SVG_MIME && sniffMediaMime(bytes) === null);
}

export function restrictSvg(response: Response): Response {
  if (response.headers.get('Content-Type') === SVG_MIME) {
    response.headers.set('Content-Security-Policy', NO_SCRIPTS_OR_NETWORK);
  }
  return response;
}
