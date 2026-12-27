import { eddsa } from '@noble/curves/abstract/edwards';
import { ed25519 } from '@noble/curves/ed25519';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import { bytesToHex } from '@noble/hashes/utils';
import { getRandomBytes } from 'expo-crypto';
import type { RelayAuthCrypto } from '@cindy/device-link';
import { timedStallWork } from '@/debug/stallWork';

const verifiedSignatures = new Map<string, true>();
const VERIFIED_SIGNATURES_LIMIT = 512;
const relayFrameVerifiers = new WeakMap<Uint8Array, typeof ed25519.verify>();
function signatureKey(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): string {
  const all = new Uint8Array(publicKey.length + signature.length + message.length);
  all.set(publicKey); all.set(signature, publicKey.length); all.set(message, publicKey.length + signature.length);
  return bytesToHex(sha256(all));
}
function remember(key: string): void {
  if (verifiedSignatures.size >= VERIFIED_SIGNATURES_LIMIT) verifiedSignatures.delete(verifiedSignatures.keys().next().value!);
  verifiedSignatures.set(key, true);
}
export function rememberVerifiedSignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const key = signatureKey(publicKey, message, signature);
  verifiedSignatures.delete(key);
  remember(key);
  return true;
}

export const mobileRelayAuthCrypto = {
  sha256: (data) => sha256(data),
  hmacSha256: (key, data) => hmac(sha256, key, data),
  ed25519PublicKey: (seed) => ed25519.getPublicKey(seed),
  ed25519Sign: timedStallWork('cryptoMs', (seed: Uint8Array, message: Uint8Array) => ed25519.sign(message, seed)),
  ed25519Verify: timedStallWork('cryptoMs', (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => {
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    const key = signatureKey(publicKey, message, signature);
    if (verifiedSignatures.delete(key)) { verifiedSignatures.set(key, true); return true; }
    try {
      const valid = ed25519.verify(signature, message, publicKey, { zip215: false });
      if (valid) remember(key);
      return valid;
    } catch {
      return false;
    }
  }),
  ed25519VerifyFrame: timedStallWork('cryptoMs', (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => {
    try {
      let verify = relayFrameVerifiers.get(publicKey);
      if (!verify) {
        const signer = ed25519.Point.fromBytes(publicKey, false).precompute(3);
        const signerHex = bytesToHex(publicKey);
        class CachedSignerPoint extends ed25519.Point {
          static override fromBytes(bytes: Uint8Array, zip215?: boolean) {
            if (zip215 === false && bytesToHex(bytes) === signerHex) return signer;
            return super.fromBytes(bytes, zip215);
          }
        }
        verify = eddsa(CachedSignerPoint, sha512).verify;
        relayFrameVerifiers.set(publicKey, verify);
      }
      return verify(signature, message, publicKey, { zip215: false });
    } catch {
      return false;
    }
  }),
  randomBytes: (size) => getRandomBytes(size),
} satisfies RelayAuthCrypto;
