import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const RELAY_AUTH_SCHEME = 'CindyRelay';

export function createSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function createDeviceCredential(): { credential: string; credentialHash: string } {
  const credential = createSecret();
  return { credential, credentialHash: hashSecret(credential) };
}

export function parseRelayAuthorization(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^CindyRelay ([A-Za-z0-9_-]{16,256})$/.exec(header.trim());
  return match ? match[1] : null;
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function hmacHex(key: string, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]*$/.test(a) || !/^[0-9a-f]*$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export function createVerifyCode(): string {
  return String(randomInt(0, 10_000)).padStart(4, '0');
}
