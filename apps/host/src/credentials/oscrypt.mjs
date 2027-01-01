import crypto from 'node:crypto';

export const OSCryptPrefix = 'v11';
export const MAC_OS_CRYPT_PREFIX = 'v10';

const PREFIX_LENGTH = 3;
const IV = Buffer.alloc(16, ' ');
const SALT = 'saltysalt';

export function deriveLinuxOsCryptKey(secret) {
  return crypto.pbkdf2Sync(secret, SALT, 1, 16, 'sha1');
}

export function decryptOsCryptBytes(base64Payload, key, prefix) {
  const blob = Buffer.from(base64Payload.trim(), 'base64');
  if (blob.subarray(0, PREFIX_LENGTH).toString('latin1') !== prefix) {
    throw new Error('unsupported safeStorage payload prefix');
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, IV);
  return Buffer.concat([decipher.update(blob.subarray(PREFIX_LENGTH)), decipher.final()]);
}

export function decryptOsCryptPayload(base64Payload, key) {
  return decryptOsCryptBytes(base64Payload, key, OSCryptPrefix).toString('utf8');
}

export function encryptOsCryptPayload(plaintext, key, prefix = OSCryptPrefix) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, IV);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from(prefix, 'latin1'), body]).toString('base64');
}
