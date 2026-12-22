import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  evaluateColdStartCredentialReadFailure,
  evaluateExplicitLoginVaultRecovery,
  isUndecryptableCredentialError,
  probeSafeStorageRoundTrip,
  readAtomicSafeRecord,
  UndecryptableCredentialError,
} from '../authSafeStorageHealth';
import { atomicWriteFileSync } from '../utils/atomicWriteFile';

function makeKeyedCrypto(keyPrefix: string) {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.from(`${keyPrefix}:${plainText}`, 'utf8'),
    decryptString: (cipher: Buffer) => {
      const decoded = cipher.toString('utf8');
      if (!decoded.startsWith(`${keyPrefix}:`)) {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      }
      return decoded.slice(keyPrefix.length + 1);
    },
  };
}

describe('authSafeStorageHealth', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('probeSafeStorageRoundTrip', () => {
    it('succeeds when encryptString and decryptString round-trip the probe in memory', () => {
      expect(probeSafeStorageRoundTrip(makeKeyedCrypto('k1'))).toEqual({ ok: true });
    });

    it('reports unavailable without invoking encryptString when backend is unavailable', () => {
      const encryptString = vi.fn();
      const decryptString = vi.fn();
      expect(
        probeSafeStorageRoundTrip({
          isEncryptionAvailable: () => false,
          encryptString,
          decryptString,
        }),
      ).toEqual({ ok: false, reason: 'unavailable' });
      expect(encryptString).not.toHaveBeenCalled();
      expect(decryptString).not.toHaveBeenCalled();
    });

    it('reports round-trip-failed when isEncryptionAvailable is true but encryptString throws (macOS keychain denied)', () => {
      const err = new Error('Error while encrypting the text provided to safeStorage.encryptString.');
      const result = probeSafeStorageRoundTrip({
        isEncryptionAvailable: () => true,
        encryptString: () => {
          throw err;
        },
        decryptString: () => '',
      });
      expect(result).toEqual({ ok: false, reason: 'round-trip-failed', error: err });
    });

    it('reports round-trip-failed when decrypted text does not match probe plaintext', () => {
      const result = probeSafeStorageRoundTrip({
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(text, 'utf8'),
        decryptString: () => 'corrupted-output',
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('round-trip-failed');
    });
  });

  describe('readAtomicSafeRecord', () => {
    it('reads primary .enc, falls back to .enc.bak on ENOENT, and reports absent when neither exists', () => {
      const crypto = makeKeyedCrypto('k1');
      const files = new Map<string, string>();
      const read = (recoverFromBackup = false) =>
        readAtomicSafeRecord({
          recoverFromBackup,
          isEncryptionAvailable: crypto.isEncryptionAvailable,
          readFileUtf8: (fp) => {
            const v = files.get(fp);
            if (v === undefined) {
              const err = new Error('ENOENT') as NodeJS.ErrnoException;
              err.code = 'ENOENT';
              throw err;
            }
            return v;
          },
          decryptBase64: (b64) => crypto.decryptString(Buffer.from(b64, 'base64')),
          filepath: '/virtual/cindy_auth_accounts_v1.enc',
        });

      expect(read()).toEqual({ status: 'absent' });

      files.set(
        '/virtual/cindy_auth_accounts_v1.enc.bak',
        crypto.encryptString('{"version":1,"bak":true}').toString('base64'),
      );
      expect(read()).toEqual({ status: 'ok', value: '{"version":1,"bak":true}' });

      files.set(
        '/virtual/cindy_auth_accounts_v1.enc',
        crypto.encryptString('{"version":1,"main":true}').toString('base64'),
      );
      expect(read()).toEqual({ status: 'ok', value: '{"version":1,"main":true}' });
      files.set('/virtual/cindy_auth_accounts_v1.enc', 'broken');
      expect(read().status).toBe('decrypt-failed');
      expect(read(true)).toEqual({
        status: 'ok',
        value: '{"version":1,"bak":true}',
        recoveredFromBackup: true,
      });
    });

    it('separates backend-unavailable, fs io-error, and decrypt-failed with exact ciphertext', () => {
      expect(
        readAtomicSafeRecord({
          isEncryptionAvailable: () => false,
          readFileUtf8: () => {
            throw new Error('should not read');
          },
          decryptBase64: () => '',
          filepath: '/virtual/cindy_auth_accounts_v1.enc',
        }),
      ).toEqual({ status: 'backend-unavailable' });

      const ioErr = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      expect(
        readAtomicSafeRecord({
          isEncryptionAvailable: () => true,
          readFileUtf8: () => {
            throw ioErr;
          },
          decryptBase64: () => '',
          filepath: '/virtual/cindy_auth_accounts_v1.enc',
        }),
      ).toEqual({ status: 'io-error', error: ioErr });

      const oldCrypto = makeKeyedCrypto('old-key');
      const newCrypto = makeKeyedCrypto('new-key');
      const oldCiphertext = oldCrypto.encryptString('{"version":1}').toString('base64');
      const result = readAtomicSafeRecord({
        isEncryptionAvailable: newCrypto.isEncryptionAvailable,
        readFileUtf8: () => oldCiphertext,
        decryptBase64: (b64) => newCrypto.decryptString(Buffer.from(b64, 'base64')),
        filepath: '/virtual/cindy_auth_accounts_v1.enc',
      });
      expect(result.status).toBe('decrypt-failed');
      if (result.status === 'decrypt-failed') {
        expect(result.ciphertext).toBe(oldCiphertext);
      }
    });
  });

  describe('evaluateExplicitLoginVaultRecovery', () => {
    it('allows replacement only for decrypt-failed when the live backend probe passes', () => {
      const decision = evaluateExplicitLoginVaultRecovery(
        { status: 'decrypt-failed', ciphertext: 'OLD_CIPHER', error: new Error('decrypt') },
        () => ({ ok: true }),
      );
      expect(decision).toEqual({
        recover: true,
        stage: 'decrypt-mismatch',
        probeOk: true,
        previousCiphertext: 'OLD_CIPHER',
      });
    });

    it('refuses replacement when decrypt-failed is actually a broken backend (probe fails)', () => {
      const probeErr = new Error('keychain denied');
      const decision = evaluateExplicitLoginVaultRecovery(
        { status: 'decrypt-failed', ciphertext: 'OLD_CIPHER', error: new Error('decrypt') },
        () => ({ ok: false, reason: 'round-trip-failed', error: probeErr }),
      );
      expect(decision).toEqual({
        recover: false,
        stage: 'backend',
        probeOk: false,
        error: probeErr,
      });
    });

    it('refuses replacement without probing on io-error or backend-unavailable', () => {
      const probe = vi.fn(() => ({ ok: true as const }));
      expect(
        evaluateExplicitLoginVaultRecovery(
          { status: 'io-error', error: Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) },
          probe,
        ),
      ).toEqual({ recover: false, stage: 'io' });
      expect(
        evaluateExplicitLoginVaultRecovery({ status: 'backend-unavailable' }, probe),
      ).toEqual({ recover: false, stage: 'backend', probeOk: false });
      expect(probe).not.toHaveBeenCalled();
    });

    it('replaces an undecryptable legacy vault file cleanly and supports exact ciphertext rollback', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-vault-recovery-'));
      tempDirs.push(dir);
      const filepath = path.join(dir, 'cindy_auth_accounts_v1.enc');
      const oldCrypto = makeKeyedCrypto('old-keychain-key');
      const currentCrypto = makeKeyedCrypto('new-keychain-key');

      const oldCiphertext = oldCrypto.encryptString('{"version":1,"old":true}').toString('base64');
      atomicWriteFileSync(filepath, oldCiphertext);
      fs.writeFileSync(`${filepath}.bak`, oldCiphertext, 'utf8');

      const readBefore = readAtomicSafeRecord({
        isEncryptionAvailable: currentCrypto.isEncryptionAvailable,
        readFileUtf8: (fp) => fs.readFileSync(fp, 'utf8'),
        decryptBase64: (b64) => currentCrypto.decryptString(Buffer.from(b64, 'base64')),
        filepath,
      });
      expect(readBefore.status).toBe('decrypt-failed');
      if (readBefore.status !== 'decrypt-failed') throw new Error('expected decrypt-failed');

      const decision = evaluateExplicitLoginVaultRecovery(readBefore, () =>
        probeSafeStorageRoundTrip(currentCrypto),
      );
      expect(decision.recover).toBe(true);
      if (!decision.recover) throw new Error('expected recover');

      const nextPayload = JSON.stringify({ version: 1, activeAccountKey: '["cn","u1"]' });
      atomicWriteFileSync(filepath, currentCrypto.encryptString(nextPayload).toString('base64'));
      expect(fs.existsSync(`${filepath}.bak`)).toBe(false);

      const readAfter = readAtomicSafeRecord({
        isEncryptionAvailable: currentCrypto.isEncryptionAvailable,
        readFileUtf8: (fp) => fs.readFileSync(fp, 'utf8'),
        decryptBase64: (b64) => currentCrypto.decryptString(Buffer.from(b64, 'base64')),
        filepath,
      });
      expect(readAfter).toEqual({ status: 'ok', value: nextPayload });

      atomicWriteFileSync(filepath, decision.previousCiphertext);
      expect(fs.readFileSync(filepath, 'utf8')).toBe(oldCiphertext);
    });
  });

  describe('evaluateColdStartCredentialReadFailure', () => {
    it('abandons cold-start recovery only when primary and backup fail to decrypt and the live probe passes', () => {
      const decryptErr = new Error('decrypt failed');
      const probe = vi.fn(() => ({ ok: true as const }));
      expect(
        evaluateColdStartCredentialReadFailure(
          [{ status: 'decrypt-failed', ciphertext: 'OLD', error: decryptErr }, { status: 'absent' }],
          probe,
        ),
      ).toEqual({
        action: 'abandon-recovery',
        stage: 'decrypt-mismatch',
        probeOk: true,
        error: decryptErr,
      });
      expect(probe).toHaveBeenCalledOnce();
    });

    it('treats decrypt-failed with a failing backend probe as backend-unavailable', () => {
      const probeErr = new Error('keychain locked');
      expect(
        evaluateColdStartCredentialReadFailure(
          [{ status: 'decrypt-failed', ciphertext: 'OLD', error: new Error('decrypt') }],
          () => ({ ok: false, reason: 'round-trip-failed', error: probeErr }),
        ),
      ).toEqual({
        action: 'backend-unavailable',
        stage: 'backend',
        probeOk: false,
        error: probeErr,
      });
    });

    it('preserves retry or backend-unavailable semantics without probing on io-error, backend-unavailable, or valid decryption', () => {
      const probe = vi.fn(() => ({ ok: true as const }));
      const ioErr = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });

      expect(
        evaluateColdStartCredentialReadFailure(
          [
            { status: 'decrypt-failed', ciphertext: 'OLD', error: new Error('decrypt') },
            { status: 'io-error', error: ioErr },
          ],
          probe,
        ),
      ).toEqual({ action: 'retry', stage: 'io' });

      expect(
        evaluateColdStartCredentialReadFailure(
          [{ status: 'backend-unavailable' }, { status: 'absent' }],
          probe,
        ),
      ).toEqual({ action: 'backend-unavailable', stage: 'backend', probeOk: false });

      expect(
        evaluateColdStartCredentialReadFailure(
          [{ status: 'ok', value: 'corrupt-json' }, { status: 'absent' }],
          probe,
        ),
      ).toEqual({ action: 'retry', stage: 'transient' });

      expect(probe).not.toHaveBeenCalled();
    });

    it('recognizes UndecryptableCredentialError distinctly from ordinary errors', () => {
      const err = new UndecryptableCredentialError();
      expect(err.code).toBe('CREDENTIAL_STORE_UNDECRYPTABLE');
      expect(isUndecryptableCredentialError(err)).toBe(true);
      expect(isUndecryptableCredentialError(new Error('CREDENTIAL_STORE_UNAVAILABLE'))).toBe(false);
    });
  });
});
