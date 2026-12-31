export const RELAY_CERT_VERSION = 1;
export const RELAY_FRAME_MAX_SKEW_MS = 10 * 60 * 1000;

const CERT_CONTEXT = 'cindy-relay-cert/1';
const FRAME_CONTEXT = 'cindy-relay-frame/2';
const PAIR_CONTEXT = 'cindy-relay-pair/1';
const KEY_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const BOOT_PATTERN = /^[A-Za-z0-9_-]{16,32}$/;
const MAX_ID_LENGTH = 256;
export const RELAY_AUTH_CHANNEL = 'device-link:relay-auth';

export function relayAuthHandshake(frame: RelaySignableFrame): 'request' | 'response' | null {
  if (frame.kind !== 'push' || !isShortId(frame.id) || !frame.payload || typeof frame.payload !== 'object') return null;
  const payload = frame.payload as Record<string, unknown>;
  if (payload.channel !== RELAY_AUTH_CHANNEL || Object.keys(payload).length !== 2 ||
    !payload.payload || typeof payload.payload !== 'object' || Array.isArray(payload.payload)) return null;
  const body = payload.payload as Record<string, unknown>;
  return Object.keys(body).length === 1 && (body.type === 'request' || body.type === 'response') ? body.type : null;
}

export interface RelayAuthCrypto {
  sha256(data: Uint8Array): Uint8Array;
  hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array;
  ed25519PublicKey(seed: Uint8Array): Uint8Array;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  ed25519VerifyFrame?: RelayAuthCrypto['ed25519Verify'];
  randomBytes(size: number): Uint8Array;
  utf8?(text: string): Uint8Array;
}

export type RelayDeviceRole = 'owner' | 'member';

export interface RelayDeviceCert {
  v: typeof RELAY_CERT_VERSION;
  relayId: string;
  deviceId: string;
  publicKey: string;
  role: RelayDeviceRole;
  issuedAt: number;
  signature: string;
}

export interface RelayFrameAuth {
  t: number;
  b: string;
  r: string;
  c: number;
  s: string;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ALPHABET_CODES = Uint8Array.from(ALPHABET, (ch) => ch.charCodeAt(0));
const ALPHABET_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) ALPHABET_INDEX[ALPHABET.charCodeAt(i)] = i;
const SHARED_TEXT_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const BASE64_CHUNK_BYTES = 12_288;

export function encodeBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const parts: string[] = [];
  const codes: number[] = [];
  for (let start = 0; start < len; start += BASE64_CHUNK_BYTES) {
    const end = Math.min(len, start + BASE64_CHUNK_BYTES);
    codes.length = 0;
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const hasB = i + 1 < end;
      const hasC = i + 2 < end;
      const b = hasB ? bytes[i + 1] : 0;
      const c = hasC ? bytes[i + 2] : 0;
      codes.push(
        ALPHABET_CODES[a >> 2],
        ALPHABET_CODES[((a & 3) << 4) | (b >> 4)],
      );
      if (hasB) codes.push(ALPHABET_CODES[((b & 15) << 2) | (c >> 6)]);
      if (hasC) codes.push(ALPHABET_CODES[c & 63]);
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.length === 1 ? parts[0] : parts.join('');
}

export function decodeBase64Url(value: string): Uint8Array | null {
  if (value.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((value.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let index = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const digit = code < 128 ? ALPHABET_INDEX[code] : -1;
    if (digit < 0) return null;
    acc = (acc << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (acc >> bits) & 0xff;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) return null;
  return out;
}

export function utf8Bytes(text: string): Uint8Array {
  if (SHARED_TEXT_ENCODER) return SHARED_TEXT_ENCODER.encode(text);
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return Uint8Array.from(out);
}

function encodeText(crypto: RelayAuthCrypto, text: string): Uint8Array {
  return crypto.utf8 ? crypto.utf8(text) : utf8Bytes(text);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function isShortId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

export interface RelaySigningKey {
  seed: string;
  publicKey: string;
}

export function createRelaySigningKey(crypto: RelayAuthCrypto): RelaySigningKey {
  const seed = crypto.randomBytes(32);
  return { seed: encodeBase64Url(seed), publicKey: encodeBase64Url(crypto.ed25519PublicKey(seed)) };
}

export function relayPublicKeyOf(crypto: RelayAuthCrypto, seed: string): string | null {
  const bytes = KEY_32_PATTERN.test(seed) ? decodeBase64Url(seed) : null;
  return bytes ? encodeBase64Url(crypto.ed25519PublicKey(bytes)) : null;
}

export function isRelayPublicKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_32_PATTERN.test(value) && decodeBase64Url(value) !== null;
}

export function createRelayPairSecret(crypto: RelayAuthCrypto): string {
  return encodeBase64Url(crypto.randomBytes(32));
}

export function computeRelayPairProof(
  crypto: RelayAuthCrypto,
  pairSecret: string,
  input: { relayId: string; deviceId: string; publicKey: string },
): string {
  const key = decodeBase64Url(pairSecret);
  if (!key || key.length !== 32) throw new Error('invalid pairing secret');
  const message = JSON.stringify([PAIR_CONTEXT, input.relayId, input.deviceId, input.publicKey]);
  return encodeBase64Url(crypto.hmacSha256(key, encodeText(crypto, message)));
}

export function verifyRelayPairProof(
  crypto: RelayAuthCrypto,
  pairSecret: string,
  input: { relayId: string; deviceId: string; publicKey: string; proof: unknown },
): boolean {
  if (typeof input.proof !== 'string') return false;
  const actual = decodeBase64Url(input.proof);
  if (!actual) return false;
  let expected: Uint8Array;
  try {
    expected = decodeBase64Url(computeRelayPairProof(crypto, pairSecret, input))!;
  } catch {
    return false;
  }
  return constantTimeEqual(actual, expected);
}

function certMessage(crypto: RelayAuthCrypto, cert: Omit<RelayDeviceCert, 'signature' | 'v'>): Uint8Array {
  return encodeText(
    crypto,
    JSON.stringify([CERT_CONTEXT, cert.relayId, cert.deviceId, cert.publicKey, cert.role, cert.issuedAt]),
  );
}

export function issueRelayDeviceCert(
  crypto: RelayAuthCrypto,
  ownerSeed: string,
  input: { relayId: string; deviceId: string; publicKey: string; role: RelayDeviceRole; issuedAt: number },
): RelayDeviceCert {
  const seed = decodeBase64Url(ownerSeed);
  if (!seed || seed.length !== 32) throw new Error('invalid owner key');
  if (!isShortId(input.relayId) || !isShortId(input.deviceId) || !isRelayPublicKey(input.publicKey)) {
    throw new Error('invalid certificate fields');
  }
  const body = {
    relayId: input.relayId,
    deviceId: input.deviceId,
    publicKey: input.publicKey,
    role: input.role,
    issuedAt: input.issuedAt,
  };
  return {
    v: RELAY_CERT_VERSION,
    ...body,
    signature: encodeBase64Url(crypto.ed25519Sign(seed, certMessage(crypto, body))),
  };
}

export function parseRelayDeviceCert(value: unknown): RelayDeviceCert | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    v.v !== RELAY_CERT_VERSION ||
    !isShortId(v.relayId) ||
    !isShortId(v.deviceId) ||
    !isRelayPublicKey(v.publicKey) ||
    (v.role !== 'owner' && v.role !== 'member') ||
    typeof v.issuedAt !== 'number' ||
    !Number.isSafeInteger(v.issuedAt) ||
    typeof v.signature !== 'string' ||
    !SIGNATURE_PATTERN.test(v.signature)
  ) {
    return null;
  }
  return {
    v: RELAY_CERT_VERSION,
    relayId: v.relayId,
    deviceId: v.deviceId,
    publicKey: v.publicKey,
    role: v.role,
    issuedAt: v.issuedAt,
    signature: v.signature,
  };
}

export function verifyRelayDeviceCert(
  crypto: RelayAuthCrypto,
  ownerPublicKey: string,
  relayId: string,
  value: unknown,
): RelayDeviceCert | null {
  const cert = parseRelayDeviceCert(value);
  if (!cert || cert.relayId !== relayId) return null;
  const owner = decodeBase64Url(ownerPublicKey);
  const signature = decodeBase64Url(cert.signature);
  if (!owner || owner.length !== 32 || !signature) return null;
  try {
    return crypto.ed25519Verify(owner, certMessage(crypto, cert), signature) ? cert : null;
  } catch {
    return null;
  }
}

export interface RelaySignableFrame {
  kind: string;
  id?: string;
  src?: string;
  dst?: string;
  payload?: unknown;
}

export type RelayFrameVerdict =
  | 'ok'
  | 'unsigned'
  | 'malformed'
  | 'wrong-target'
  | 'wrong-session'
  | 'unknown-signer'
  | 'stale'
  | 'replayed'
  | 'bad-signature';

interface BootWindow {
  lastCounter: number;
  lastSentAt: number;
}

export interface RelayFrameAuthenticatorOptions {
  crypto: RelayAuthCrypto;
  relayId: string;
  deviceId: string;
  seed: string;
  ownerPublicKey: string;
  now?: () => number;
  onUnknownSigner?: (deviceId: string) => void;
}

export class RelayFrameAuthenticator {
  readonly relayId: string;
  readonly deviceId: string;
  readonly ownerPublicKey: string;
  private readonly crypto: RelayAuthCrypto;
  private readonly seed: Uint8Array;
  private readonly now: () => number;
  private readonly onUnknownSigner?: (deviceId: string) => void;
  private readonly bootId: string;
  private counter = 0;
  private signers = new Map<string, { publicKey: Uint8Array; cert: RelayDeviceCert }>();
  private readonly windows = new Map<string, Map<string, BootWindow>>();
  private readonly peerBoots = new Map<string, { boot: string; ready: boolean }>();
  private verifiedSinceSweep = 0;

  constructor(options: RelayFrameAuthenticatorOptions) {
    const seed = decodeBase64Url(options.seed);
    if (!seed || seed.length !== 32) throw new Error('invalid signing key');
    if (!isRelayPublicKey(options.ownerPublicKey)) throw new Error('invalid owner public key');
    this.crypto = options.crypto;
    this.relayId = options.relayId;
    this.deviceId = options.deviceId;
    this.ownerPublicKey = options.ownerPublicKey;
    this.seed = seed;
    this.now = options.now ?? Date.now;
    this.onUnknownSigner = options.onUnknownSigner;
    this.bootId = encodeBase64Url(options.crypto.randomBytes(12));
  }

  setCertificates(certs: readonly unknown[]): { accepted: number; rejected: number } {
    const next = new Map<string, { publicKey: Uint8Array; cert: RelayDeviceCert }>();
    let rejected = 0;
    for (const raw of certs) {
      const cert = verifyRelayDeviceCert(this.crypto, this.ownerPublicKey, this.relayId, raw);
      const previous = cert ? this.signers.get(cert.deviceId) : undefined;
      const publicKey = cert && (previous?.cert.publicKey === cert.publicKey
        ? previous.publicKey
        : decodeBase64Url(cert.publicKey));
      if (!cert || !publicKey) {
        rejected++;
        continue;
      }
      next.set(cert.deviceId, { publicKey, cert });
    }
    for (const [deviceId, previous] of this.signers) {
      if (next.get(deviceId)?.cert.publicKey !== previous.cert.publicKey) this.peerBoots.delete(deviceId);
    }
    this.signers = next;
    return { accepted: next.size, rejected };
  }

  hasSigner(deviceId: string): boolean {
    return this.signers.has(deviceId);
  }

  peerChallenge(deviceId: string): 'ready' | 'needed' | 'unknown' {
    if (!this.signers.has(deviceId)) return 'unknown';
    return this.peerBoots.get(deviceId)?.ready ? 'ready' : 'needed';
  }

  sign(frame: RelaySignableFrame): RelayFrameAuth {
    const t = this.now();
    const c = ++this.counter;
    const r = relayAuthHandshake(frame) === 'request' ? '' : this.peerBoots.get(frame.dst ?? '')?.boot ?? '';
    const digest = this.digest(frame, this.deviceId, frame.dst ?? '', t, this.bootId, r, c);
    return { t, b: this.bootId, r, c, s: encodeBase64Url(this.crypto.ed25519Sign(this.seed, digest)) };
  }

  verify(frame: Readonly<Record<string, unknown>>): RelayFrameVerdict {
    const src = frame.src;
    const kind = frame.kind;
    const id = frame.id;
    if (!isShortId(src) || typeof kind !== 'string' || (id !== undefined && typeof id !== 'string')) return 'malformed';
    if (frame.sharedTask !== undefined || frame.providerShare !== undefined || frame.deviceShare !== undefined) return 'unsigned';
    const auth = frame.auth as Partial<RelayFrameAuth> | undefined;
    if (!auth || typeof auth !== 'object') return 'unsigned';
    if (
      typeof auth.t !== 'number' ||
      !Number.isSafeInteger(auth.t) ||
      typeof auth.b !== 'string' ||
      !BOOT_PATTERN.test(auth.b) ||
      typeof auth.r !== 'string' ||
      (auth.r !== '' && !BOOT_PATTERN.test(auth.r)) ||
      typeof auth.c !== 'number' ||
      !Number.isSafeInteger(auth.c) ||
      auth.c <= 0 ||
      typeof auth.s !== 'string' ||
      !SIGNATURE_PATTERN.test(auth.s)
    ) {
      return 'malformed';
    }
    if (frame.dst !== this.deviceId) return 'wrong-target';
    const signer = this.signers.get(src);
    if (!signer) {
      this.onUnknownSigner?.(src);
      return 'unknown-signer';
    }
    const now = this.now();
    if (Math.abs(now - auth.t) > RELAY_FRAME_MAX_SKEW_MS) return 'stale';
    const boots = this.windows.get(src);
    const window = boots?.get(auth.b);
    if (window && auth.c <= window.lastCounter) return 'replayed';
    const signature = decodeBase64Url(auth.s);
    if (!signature) return 'malformed';
    let valid = false;
    try {
      const verify = this.crypto.ed25519VerifyFrame ?? this.crypto.ed25519Verify;
      valid = verify.call(
        this.crypto,
        signer.publicKey,
        this.digest({ kind, id, payload: frame.payload }, src, this.deviceId, auth.t, auth.b, auth.r, auth.c),
        signature,
      );
    } catch {
      valid = false;
    }
    if (!valid) return 'bad-signature';
    const handshake = relayAuthHandshake({ kind, id: typeof id === 'string' ? id : undefined, payload: frame.payload });
    if (handshake !== 'request' && auth.r !== this.bootId) {
      this.peerBoots.delete(src);
      return 'wrong-session';
    }
    const previous = this.peerBoots.get(src);
    this.peerBoots.set(src, { boot: auth.b, ready: handshake !== 'request' || (previous?.boot === auth.b && previous.ready) });
    const perSource = boots ?? new Map<string, BootWindow>();
    perSource.set(auth.b, { lastCounter: auth.c, lastSentAt: Math.max(window?.lastSentAt ?? 0, auth.t) });
    this.windows.set(src, perSource);
    if (++this.verifiedSinceSweep >= 1000) this.sweep(now);
    return 'ok';
  }

  private sweep(now: number): void {
    this.verifiedSinceSweep = 0;
    for (const [src, boots] of this.windows) {
      for (const [boot, window] of boots) {
        if (now - window.lastSentAt > 2 * RELAY_FRAME_MAX_SKEW_MS) boots.delete(boot);
      }
      if (boots.size === 0) this.windows.delete(src);
    }
  }

  private digest(frame: RelaySignableFrame, src: string, dst: string, t: number, b: string, r: string, c: number): Uint8Array {
    const header = JSON.stringify([FRAME_CONTEXT, this.relayId, src, dst, frame.kind, frame.id ?? null, t, b, r, c]);
    const body = frame.payload === undefined ? '' : JSON.stringify(frame.payload);
    return this.crypto.sha256(encodeText(this.crypto, `${header}\n${body}`));
  }
}
