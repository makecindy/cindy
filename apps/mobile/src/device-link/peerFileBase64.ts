export const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_DECODE_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_DECODE_INDEX[BASE64_ALPHABET.charCodeAt(i)] = i;
}

export function decodePeerAttachmentChunkBase64(base64: string): Uint8Array | null {
  const len = base64.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 !== 0) return null;
  let pad = 0;
  if (base64.charCodeAt(len - 1) === 61) {
    pad = 1;
    if (base64.charCodeAt(len - 2) === 61) pad = 2;
  }
  const out = new Uint8Array((len >> 2) * 3 - pad);
  let outIndex = 0;
  const limit = pad > 0 ? len - 4 : len;
  for (let i = 0; i < limit; i += 4) {
    const c0 = base64.charCodeAt(i);
    const c1 = base64.charCodeAt(i + 1);
    const c2 = base64.charCodeAt(i + 2);
    const c3 = base64.charCodeAt(i + 3);
    const d0 = c0 < 128 ? BASE64_DECODE_INDEX[c0] : -1;
    const d1 = c1 < 128 ? BASE64_DECODE_INDEX[c1] : -1;
    const d2 = c2 < 128 ? BASE64_DECODE_INDEX[c2] : -1;
    const d3 = c3 < 128 ? BASE64_DECODE_INDEX[c3] : -1;
    if ((d0 | d1 | d2 | d3) < 0) return null;
    const triple = (d0 << 18) | (d1 << 12) | (d2 << 6) | d3;
    out[outIndex++] = (triple >> 16) & 0xff;
    out[outIndex++] = (triple >> 8) & 0xff;
    out[outIndex++] = triple & 0xff;
  }
  if (pad > 0) {
    const c0 = base64.charCodeAt(limit);
    const c1 = base64.charCodeAt(limit + 1);
    const d0 = c0 < 128 ? BASE64_DECODE_INDEX[c0] : -1;
    const d1 = c1 < 128 ? BASE64_DECODE_INDEX[c1] : -1;
    if ((d0 | d1) < 0) return null;
    if (pad === 2) {
      out[outIndex++] = (d0 << 2) | (d1 >> 4);
    } else {
      const c2 = base64.charCodeAt(limit + 2);
      const d2 = c2 < 128 ? BASE64_DECODE_INDEX[c2] : -1;
      if (d2 < 0) return null;
      const triple = (d0 << 12) | (d1 << 6) | d2;
      out[outIndex++] = (triple >> 10) & 0xff;
      out[outIndex++] = (triple >> 2) & 0xff;
    }
  }
  return out;
}
