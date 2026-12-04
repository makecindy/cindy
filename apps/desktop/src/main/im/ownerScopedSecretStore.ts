import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IMHost, IMSecretReadResult } from '@cindy/im';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const SAFE_SECRET_NAME = /^[A-Za-z0-9_-]+$/;
const SECRET_REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface ImSecretStorePorts {
  userDataDir(): string;
  ownerStorageKey(): string | null;
  isAvailable(): boolean;
  encrypt(value: string): string;
  decrypt(encoded: string): string;
  claimLegacy?(name: string, target: string): void;
  legacyAbsent?(name: string): boolean;
}

interface SecretFile {
  version: 2;
  revision: string;
  encrypted: string;
}

function readSecretFile(contents: string): { encrypted: string; versioned: boolean } {
  // Pre-versioned files contain only base64 ciphertext.
  if (!contents.startsWith('{')) return { encrypted: contents, versioned: false };
  const value = JSON.parse(contents) as Partial<SecretFile> | null;
  if (value?.version !== 2 || typeof value.revision !== 'string' || !SECRET_REVISION.test(value.revision)
    || typeof value.encrypted !== 'string' || !value.encrypted) throw new Error('IM_SECRET_FILE_INVALID');
  return { encrypted: value.encrypted, versioned: true };
}

function unlinkIfPresent(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function removeSecretFiles(target: string): void {
  unlinkIfPresent(`${target}.bak`);
  unlinkIfPresent(target);
}

/** The Desktop and Node backend keep the same owner-scoped records and revision format. */
export function createOwnerScopedImSecretStore(ports: ImSecretStorePorts) {
  function scopedSecretPath(name: string): string | null {
    if (!SAFE_SECRET_NAME.test(name)) return null;
    const ownerKey = ports.ownerStorageKey();
    return ownerKey ? path.join(ports.userDataDir(), 'safe-storage', `im_owner_${ownerKey}_${name}.enc`) : null;
  }

  function prepareSecretPath(name: string): string | null {
    const target = scopedSecretPath(name);
    if (target) ports.claimLegacy?.(name, target);
    return target;
  }

  function readResult(name: string): IMSecretReadResult {
    try {
      if (!ports.isAvailable()) return { kind: 'error' };
      const target = prepareSecretPath(name);
      if (!target) return { kind: 'error' };
      const contents = readAtomicFileSync(target);
      return contents === null ? { kind: 'missing' }
        : { kind: 'value', value: ports.decrypt(readSecretFile(contents).encrypted) };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
  }

  const secrets: IMHost['secrets'] = {
    isAvailable: () => ports.isAvailable() && scopedSecretPath('probe') !== null,
    write(name, plaintext) {
      try {
        if (!ports.isAvailable()) return false;
        const target = prepareSecretPath(name);
        if (!target) return false;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const contents: SecretFile = { version: 2, revision: randomUUID(), encrypted: ports.encrypt(plaintext) };
        atomicWriteFileSync(target, JSON.stringify(contents));
        return true;
      } catch {
        return false;
      }
    },
    read(name) {
      const result = readResult(name);
      return result.kind === 'value' ? result.value : null;
    },
    readResult,
    remove(name) {
      try {
        const target = prepareSecretPath(name);
        if (target) removeSecretFiles(target);
      } catch {
        // Legacy callers request best-effort removal.
      }
    },
    removeConfirmed(name) {
      try {
        const target = prepareSecretPath(name);
        if (!target || ports.legacyAbsent?.(name) === false) return false;
        removeSecretFiles(target);
        return true;
      } catch {
        return false;
      }
    },
  };

  return {
    secrets,
    scopedSecretPath,
    /** A legacy record keeps its existing outbox identity until its next write. */
    revision(name: string): string {
      const target = scopedSecretPath(name);
      if (!target) throw new Error('IM_ACCOUNT_SCOPE_UNAVAILABLE');
      const contents = readAtomicFileSync(target);
      if (contents === null) return 'missing';
      if (!readSecretFile(contents).versioned) {
        const stat = fs.statSync(target, { bigint: true });
        return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      }
      return `sha256:${createHash('sha256').update(contents).digest('hex')}`;
    },
    removeStrict(name: string): void {
      const target = prepareSecretPath(name);
      if (!target) throw new Error('IM owner is unavailable');
      unlinkIfPresent(target);
    },
  };
}
