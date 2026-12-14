import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  scryptSync,
} from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  XDTSHARE_AAD_LENGTH,
  XDTSHARE_IV_LENGTH,
  XDTSHARE_SALT_LENGTH,
  XDTSHARE_SCRYPT_LOG_N,
  XDTSHARE_SCRYPT_P,
  XDTSHARE_SCRYPT_R,
  XdtshareError,
  decodeXdtshareHeader,
  encodeEncryptedHeader,
  encodePlainHeader,
  looksLikeZip,
} from './xdtshareFormat.pure.js';

const SCRYPT_MAXMEM = 512 * 1024 * 1024;
const KEY_LENGTH = 32;

function deriveKey(password: string, salt: Buffer, logN: number, r: number, p: number): Buffer {
  return scryptSync(Buffer.from(password.normalize('NFC'), 'utf8'), salt, KEY_LENGTH, {
    N: 2 ** logN,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function deriveKeyAsync(
  password: string,
  salt: Buffer,
  logN: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      Buffer.from(password.normalize('NFC'), 'utf8'),
      salt,
      KEY_LENGTH,
      { N: 2 ** logN, r, p, maxmem: SCRYPT_MAXMEM },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

const SEAL_CHUNK_BYTES = 8 * 1024 * 1024;

export function buildPlainFile(zipBytes: Buffer): Buffer {
  return Buffer.concat([encodePlainHeader(), zipBytes]);
}

export async function sealPayload(zipBytes: Buffer, password: string): Promise<Buffer> {
  if (!password) {
    throw new XdtshareError('SHARE_PASSWORD_REQUIRED', 'password must not be empty');
  }
  const salt = randomBytes(XDTSHARE_SALT_LENGTH);
  const iv = randomBytes(XDTSHARE_IV_LENGTH);
  const header = encodeEncryptedHeader({
    logN: XDTSHARE_SCRYPT_LOG_N,
    r: XDTSHARE_SCRYPT_R,
    p: XDTSHARE_SCRYPT_P,
    salt,
    iv,
  });
  const key = await deriveKeyAsync(
    password,
    salt,
    XDTSHARE_SCRYPT_LOG_N,
    XDTSHARE_SCRYPT_R,
    XDTSHARE_SCRYPT_P,
  );
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header.subarray(0, XDTSHARE_AAD_LENGTH));
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < zipBytes.length; offset += SEAL_CHUNK_BYTES) {
    chunks.push(cipher.update(zipBytes.subarray(offset, offset + SEAL_CHUNK_BYTES)));
    await yieldToEventLoop();
  }
  chunks.push(cipher.final());
  cipher.getAuthTag().copy(header, XDTSHARE_AAD_LENGTH);
  return Buffer.concat([header, ...chunks]);
}

export interface OpenPayloadResult {
  zipBytes: Buffer;
  encrypted: boolean;
}

export function openPayload(fileBytes: Buffer, password?: string): OpenPayloadResult {
  const header = decodeXdtshareHeader(fileBytes);
  if (header.cipher === 0) {
    const zipBytes = fileBytes.subarray(header.payloadOffset);
    if (!looksLikeZip(zipBytes)) {
      throw new XdtshareError('SHARE_FILE_INVALID', 'plain payload is not a zip archive');
    }
    return { zipBytes: Buffer.from(zipBytes), encrypted: false };
  }

  if (!password) {
    throw new XdtshareError('SHARE_PASSWORD_REQUIRED', 'file is encrypted, password required');
  }
  let zipBytes: Buffer;
  try {
    const key = deriveKey(password, header.salt, header.logN, header.r, header.p);
    const decipher = createDecipheriv('aes-256-gcm', key, header.iv);
    decipher.setAAD(header.aad);
    decipher.setAuthTag(header.authTag);
    zipBytes = Buffer.concat([
      decipher.update(fileBytes.subarray(header.payloadOffset)),
      decipher.final(),
    ]);
  } catch {
    throw new XdtshareError('SHARE_PASSWORD_WRONG', 'wrong password or corrupted file');
  }
  if (!looksLikeZip(zipBytes)) {
    throw new XdtshareError('SHARE_FILE_INVALID', 'decrypted payload is not a zip archive');
  }
  return { zipBytes, encrypted: true };
}
