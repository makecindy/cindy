export const BINARY_MIN_CHARS = 16 * 1024;
export const MAX_BINARY_SEGMENTS = 4096;
const MARK = '\u0000\u0001b';
const SEGMENT = MARK + '#', ESCAPED = MARK + '=';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const INDEX = new Int16Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index++) INDEX[ALPHABET.charCodeAt(index)] = index;

function isStrictBase64Chars(text: string): boolean {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const end = text.length - padding;
  for (let index = 0; index < end; index++) {
    const code = text.charCodeAt(index);
    if (code >= 128 || INDEX[code] < 0) return false;
  }
  return true;
}

interface NodeBuffer {
  from(value: string, encoding: 'base64'): Uint8Array & { toString(encoding: 'base64'): string };
  from(value: ArrayBufferLike, byteOffset?: number, length?: number): Uint8Array & { toString(encoding: 'base64'): string };
}
export interface Base64Platform { Buffer?: NodeBuffer; atob?: (text: string) => string; btoa?: (text: string) => string }

export function base64Codec(platform: Base64Platform) {
  const { Buffer: NodeBuffer, atob: atobFn, btoa: btoaFn } = platform;
  const canonicalBase64Bytes = (text: string): Uint8Array | null => {
    if (text.length % 4 !== 0) return null;
    if (NodeBuffer && text.length >= BINARY_MIN_CHARS && text.length <= 512 * 1024) {
      const bytes = NodeBuffer.from(text, 'base64');
      if (bytes.toString('base64') !== text) return null;
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    if (!isStrictBase64Chars(text)) return null;
    const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
    if (padding) {
      const last = INDEX[text.charCodeAt(text.length - padding - 1)];
      if ((last & (padding === 2 ? 15 : 3)) !== 0) return null;
    }
    if (NodeBuffer) {
      const bytes = NodeBuffer.from(text, 'base64');
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    const length = text.length / 4 * 3 - padding, out = new Uint8Array(length);
    if (atobFn) {
      const binary = atobFn(text);
      for (let index = 0; index < length; index++) out[index] = binary.charCodeAt(index);
      return out;
    }
    for (let at = 0, offset = 0; at < text.length; at += 4) {
      const value = (INDEX[text.charCodeAt(at)] << 18) | (INDEX[text.charCodeAt(at + 1)] << 12)
        | ((INDEX[text.charCodeAt(at + 2)] & 63) << 6) | (INDEX[text.charCodeAt(at + 3)] & 63);
      out[offset++] = value >> 16;
      if (offset < length) out[offset++] = (value >> 8) & 255;
      if (offset < length) out[offset++] = value & 255;
    }
    return out;
  };
  const base64Of = (bytes: Uint8Array): string => {
    if (NodeBuffer) return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    if (btoaFn) {
      const parts: string[] = [];
      for (let at = 0; at < bytes.length; at += 8192) parts.push(String.fromCharCode.apply(null, bytes.subarray(at, at + 8192) as unknown as number[]));
      return btoaFn(parts.join(''));
    }
    const parts: string[] = [], codes: number[] = [];
    for (let at = 0; at < bytes.length; at += 3) {
      const a = bytes[at], b = bytes[at + 1], c = bytes[at + 2];
      codes.push(ALPHABET.charCodeAt(a >> 2), ALPHABET.charCodeAt(((a & 3) << 4) | ((b ?? 0) >> 4)),
        b === undefined ? 61 : ALPHABET.charCodeAt(((b & 15) << 2) | ((c ?? 0) >> 6)), c === undefined ? 61 : ALPHABET.charCodeAt(c & 63));
      if (codes.length >= 8192) { parts.push(String.fromCharCode(...codes)); codes.length = 0; }
    }
    if (codes.length) parts.push(String.fromCharCode(...codes));
    return parts.join('');
  };
  return { canonicalBase64Bytes, base64Of };
}

const { canonicalBase64Bytes, base64Of } = base64Codec(globalThis as Base64Platform);

function hasBase64Run(text: string): boolean {
  for (let index = 0, run = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 128 && INDEX[code] >= 0) { if (++run >= BINARY_MIN_CHARS) return true; } else run = 0;
  }
  return false;
}

export function extractSegments(message: unknown, json: string): { json: string; segments: Uint8Array[] } {
  if (json.length < BINARY_MIN_CHARS || !hasBase64Run(json)) return { json, segments: [] };
  const segments: Uint8Array[] = [];
  const out = JSON.stringify(message, (_key, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (value.length >= BINARY_MIN_CHARS && segments.length < MAX_BINARY_SEGMENTS) {
      const bytes = canonicalBase64Bytes(value);
      if (bytes) { segments.push(bytes); return SEGMENT + (segments.length - 1); }
    }
    return value.startsWith(MARK) ? ESCAPED + value : value;
  });
  return segments.length ? { json: out, segments } : { json, segments: [] };
}

export function restoreSegments(json: string, segments: readonly Uint8Array[]): unknown {
  return JSON.parse(json, (_key, value: unknown) => {
    if (typeof value !== 'string' || !value.startsWith(MARK)) return value;
    if (value.startsWith(ESCAPED)) return value.slice(ESCAPED.length);
    const index = value.startsWith(SEGMENT) ? Number(value.slice(SEGMENT.length)) : NaN;
    if (!Number.isInteger(index) || index < 0 || index >= segments.length || String(index) !== value.slice(SEGMENT.length)) {
      throw new Error('AGENT_NET_SESSION_FRAME_INVALID');
    }
    return base64Of(segments[index]);
  });
}
