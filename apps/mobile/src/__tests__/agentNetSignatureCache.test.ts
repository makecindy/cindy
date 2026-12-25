import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));

import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';

afterEach(() => { vi.restoreAllMocks(); });

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { publicKey: raw, sign: (message: Uint8Array) => new Uint8Array(sign(null, message, privateKey)) };
}

it('verifies the same signature once and still rejects altered messages, other keys and failures', () => {
  const verify = vi.spyOn(ed25519, 'verify');
  const signer = keyPair(), other = keyPair();
  const message = new TextEncoder().encode('cindy-agent-net certificate ' + randomBytes(8).toString('hex'));
  const signature = signer.sign(message);

  expect(mobileRelayAuthCrypto.ed25519Verify(signer.publicKey, message, signature)).toBe(true);
  expect(mobileRelayAuthCrypto.ed25519Verify(signer.publicKey, message, signature)).toBe(true);
  expect(verify).toHaveBeenCalledTimes(1);

  const altered = message.slice(); altered[altered.length - 1] ^= 1;
  expect(mobileRelayAuthCrypto.ed25519Verify(signer.publicKey, altered, signature)).toBe(false);
  expect(mobileRelayAuthCrypto.ed25519Verify(signer.publicKey, altered, signature)).toBe(false);
  expect(mobileRelayAuthCrypto.ed25519Verify(other.publicKey, message, signature)).toBe(false);
  expect(mobileRelayAuthCrypto.ed25519Verify(other.publicKey, message, signature)).toBe(false);
  expect(verify).toHaveBeenCalledTimes(5);
});
