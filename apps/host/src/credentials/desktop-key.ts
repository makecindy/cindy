import { createSecretKey } from 'node:crypto';
import path from 'node:path';
import { decryptOsCryptBytes, encryptOsCryptPayload, MAC_OS_CRYPT_PREFIX } from './oscrypt.mjs';

type Codec = ReturnType<typeof macCodec>;
let active: { profile: string; codec: Codec } | undefined;

function unavailable() {
  return Object.assign(new Error('CREDENTIAL_STORE_UNAVAILABLE'), { code: 'CREDENTIAL_STORE_UNAVAILABLE' });
}

export function macCodec(bytes: Buffer) {
  const key = createSecretKey(bytes);
  const encrypt = (value: string) => value ? encryptOsCryptPayload(value, key, MAC_OS_CRYPT_PREFIX) : '';
  const decrypt = (value: string) => {
    if (!value) return '';
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decryptOsCryptBytes(value, key, MAC_OS_CRYPT_PREFIX)); }
    catch { throw unavailable(); }
  };
  return {
    encrypt, decrypt,
    encryptSnapshot: async (value: string) => encrypt(value),
    decryptSnapshot: async (value: string) => decrypt(value),
  };
}

export function adoptDesktopCredentialKey(profile: string, key: Buffer) {
  if (active) throw new Error('Desktop credential key was already received');
  active = { profile: path.resolve(profile), codec: macCodec(key) };
  key.fill(0);
}

export function desktopKeyCodec(profile: string): Codec | undefined {
  if (!active) return undefined;
  if (path.resolve(profile) !== active.profile) throw unavailable();
  return active.codec;
}
