type NativeByteCounter = (text: string) => number;

const CHUNK_CHARS = 8192;
export const LOOP_COUNT_MAX_CHARS = 128;
const MAX_JSON_BYTES_PER_CHAR = 6;
const EXTRA_ESCAPE_BYTES: ReadonlyArray<readonly [string, number]> = [
  ['\n', 4], ['\t', 4], ['\r', 4], ['\b', 4], ['\f', 4], ['\u2028', 3], ['\u2029', 3],
];

let cachedEncoderType: typeof TextEncoder | undefined;
let cachedCounter: NativeByteCounter | null = null;

function createNativeCounter(Encoder: typeof TextEncoder | undefined): NativeByteCounter | null {
  if (typeof Encoder?.prototype?.encodeInto !== 'function') return null;
  const encoder = new Encoder();
  const scratch = new Uint8Array(CHUNK_CHARS * MAX_JSON_BYTES_PER_CHAR + 2);
  return text => encoder.encodeInto(text, scratch).written;
}

function currentCounter(): NativeByteCounter | null {
  const Encoder = globalThis.TextEncoder;
  if (Encoder !== cachedEncoderType) {
    cachedCounter = createNativeCounter(Encoder);
    cachedEncoderType = Encoder;
  }
  return cachedCounter;
}

function sumChunks(value: string, limit: number, measure: NativeByteCounter): number {
  let bytes = 0;
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + CHUNK_CHARS, value.length);
    if (end < value.length && (value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end -= 1;
    bytes += measure(value.slice(start, end));
    if (bytes > limit) break;
    start = end;
  }
  return bytes;
}

function countOccurrences(text: string, char: string): number {
  let count = 0;
  for (let at = text.indexOf(char); at >= 0; at = text.indexOf(char, at + 1)) count += 1;
  return count;
}

export function utf8ByteLength(value: string): number {
  const native = value.length > LOOP_COUNT_MAX_CHARS ? currentCounter() : null;
  if (native) return sumChunks(value, Infinity, native);
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i)!;
    if (code > 0xffff) i += 1;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export function nativeEscapedJsonBytes(value: string, limit: number): number | null {
  const native = currentCounter();
  if (!native) return null;
  return 2 + sumChunks(value, limit - 2, chunk => {
    const json = JSON.stringify(chunk);
    let bytes = native(json) - 2;
    for (const [char, extra] of EXTRA_ESCAPE_BYTES) bytes += extra * countOccurrences(chunk, char);
    return bytes;
  });
}
