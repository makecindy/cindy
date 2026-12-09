import { z } from "zod";
import { authRegionSchema, type AuthRegion } from "./types.js";

export const QR_LOGIN_QUERY_PARAM = "cindy_login";
export const QR_LOGIN_PATH = "/app/login";

const QR_LOGIN_HOST_ALIASES: Record<string, string> = {
  "cindy.com.cn": "cindy.cn",
  "www.cindy.com.cn": "cindy.cn",
  "www.cindy.cn": "cindy.cn",
  "www.cindy.app": "cindy.app",
};

const ALLOWED_QR_LOGIN_PROTOCOLS = new Set([
  "https:",
  "http:",
  "cindy:",
  "cindycn:",
  "cindydev:",
]);

export function resolveQrLoginBaseUrl(websiteUrl: string): string {
  const url = new URL(QR_LOGIN_PATH, websiteUrl);
  const canonicalHost = QR_LOGIN_HOST_ALIASES[url.hostname.toLowerCase()];
  if (canonicalHost) url.hostname = canonicalHost;
  return url.toString();
}

export interface QrLoginPayload {
  kind: "handoff";
  region: AuthRegion;
  id: string;
  scanToken: string;
  deviceName?: string;
  platform?: string;
}

const wireSchema = z.object({
  v: z.literal(1),
  k: z.literal("h"),
  r: authRegionSchema,
  i: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  t: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/),
  n: z.string().max(64).optional(),
  p: z.string().max(16).optional(),
});

const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63),
      );
    }
  }
  return bytes;
}

function utf8Text(bytes: number[]): string {
  let out = "";
  for (let index = 0; index < bytes.length; ) {
    const byte = bytes[index++]!;
    let code: number;
    if (byte < 0x80) code = byte;
    else if (byte >= 0xf0) {
      code = ((byte & 7) << 18) | ((bytes[index++]! & 63) << 12) | ((bytes[index++]! & 63) << 6) | (bytes[index++]! & 63);
    } else if (byte >= 0xe0) {
      code = ((byte & 15) << 12) | ((bytes[index++]! & 63) << 6) | (bytes[index++]! & 63);
    } else code = ((byte & 31) << 6) | (bytes[index++]! & 63);
    out += String.fromCodePoint(code);
  }
  return out;
}

function toBase64Url(bytes: number[]): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    out += BASE64URL[a >> 2];
    out += BASE64URL[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += BASE64URL[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += BASE64URL[c & 63];
  }
  return out;
}

function fromBase64Url(text: string): number[] | null {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = BASE64URL.indexOf(char);
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

export function encodeQrLoginUrl(baseUrl: string, payload: QrLoginPayload): string {
  const wire = {
    v: 1 as const,
    k: "h" as const,
    r: payload.region,
    i: payload.id,
    t: payload.scanToken,
    ...(payload.deviceName ? { n: payload.deviceName.slice(0, 64) } : {}),
    ...(payload.platform ? { p: payload.platform.slice(0, 16) } : {}),
  };
  const url = new URL(baseUrl);
  url.searchParams.set(QR_LOGIN_QUERY_PARAM, toBase64Url(utf8Bytes(JSON.stringify(wire))));
  return url.toString();
}

export function decodeQrLoginUrl(text: string): QrLoginPayload | null {
  let encoded: string | null;
  try {
    const url = new URL(text.trim());
    if (!ALLOWED_QR_LOGIN_PROTOCOLS.has(url.protocol)) return null;
    encoded = url.searchParams.get(QR_LOGIN_QUERY_PARAM);
  } catch {
    return null;
  }
  if (!encoded || encoded.length > 2048) return null;
  const bytes = fromBase64Url(encoded);
  if (!bytes) return null;
  let parsed: z.infer<typeof wireSchema>;
  try {
    const result = wireSchema.safeParse(JSON.parse(utf8Text(bytes)));
    if (!result.success) return null;
    parsed = result.data;
  } catch {
    return null;
  }
  return {
    kind: "handoff",
    region: parsed.r,
    id: parsed.i,
    scanToken: parsed.t,
    ...(parsed.n ? { deviceName: parsed.n } : {}),
    ...(parsed.p ? { platform: parsed.p } : {}),
  };
}
