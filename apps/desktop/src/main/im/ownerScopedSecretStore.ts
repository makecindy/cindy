import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IMHost, IMSecretReadResult } from '@cindy/im';
import { atomicWriteFileSync, readAtomicFileSync, renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';

const SAFE_SECRET_NAME = /^[A-Za-z0-9_-]+$/;
const TELEGRAM_KEYS = ['telegram-bot-token', 'telegram-owner-user-id', 'telegram-bot-offline'] as const;
type TelegramKey = typeof TELEGRAM_KEYS[number];
type TelegramBinding = Record<TelegramKey, string | null>;
const isTelegramKey = (name: string): name is TelegramKey => TELEGRAM_KEYS.some(key => key === name);
const SECRET_REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface ImSecretStorePorts {
  userDataDir(): string;
  ownerStorageKey(): string | null;
  isAvailable(): boolean;
  encrypt(value: string): string;
  decrypt(encoded: string): string;
  claimLegacy?(name: string, target: string): void;
  legacyAbsent?(name: string): boolean;
  readOnlyRecovery?: boolean;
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

  // This record commits the token, recipient and offline flag together. The
  // per-key format is still readable for profiles without a committed record.
  function readTelegramBinding(file: string): { raw: string; values: TelegramBinding } | null {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw new Error('IM_BINDING_FILE_INVALID');
    const raw = fs.readFileSync(file, 'utf8');
    const scope: unknown = JSON.parse(raw);
    if (!scope || typeof scope !== 'object' || !('version' in scope) || scope.version !== 1
      || !('values' in scope) || !scope.values || typeof scope.values !== 'object'
      || !TELEGRAM_KEYS.every(key => {
        const value = (scope.values as Partial<TelegramBinding>)[key];
        return value === null || (typeof value === 'string' && value.length > 0);
      })) throw new Error('IM_BINDING_FILE_INVALID');
    return { raw, values: scope.values as TelegramBinding };
  }

  function bindingPath() {
    return scopedSecretPath('telegram-bot-binding');
  }

  function commitTelegramBinding(file: string, previous: string | null, data: string): void {
    const check = () => {
      if (bindingPath() !== file || (readTelegramBinding(file)?.raw ?? null) !== previous)
        throw new Error('IM_BINDING_CHANGED');
    };
    check();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = stageExclusiveFileSync(file, data, 0o600);
    try {
      check();
      renameSyncWithRetry(temp, file, true);
    } finally {
      try { unlinkIfPresent(temp); } catch { /* Cleanup cannot change the commit result. */ }
    }
  }

  function replaceTelegramKey(name: string, ciphertext: string | null): boolean {
    const file = isTelegramKey(name) ? bindingPath() : null;
    if (!file || !isTelegramKey(name)) return false;
    const prior = readTelegramBinding(file);
    if (!prior) return false;
    if (prior.values[name] !== ciphertext) {
      const values = { ...prior.values, [name]: ciphertext };
      commitTelegramBinding(file, prior.raw, JSON.stringify({ version: 1, values }));
    }
    return true;
  }

  function readResult(name: string): IMSecretReadResult {
    try {
      if (!ports.isAvailable()) return { kind: 'error' };
      const physical = isTelegramKey(name) ? bindingPath() : null;
      if (physical && isTelegramKey(name)) {
        const stored = readTelegramBinding(physical);
        if (stored) {
          const ciphertext = stored.values[name];
          return ciphertext === null ? { kind: 'missing' }
            : { kind: 'value', value: ports.decrypt(ciphertext) };
        }
      }
      const target = prepareSecretPath(name);
      if (!target) return { kind: 'error' };
      const contents = readAtomicFileSync(target, { repair: !ports.readOnlyRecovery });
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
        const encrypted = ports.encrypt(plaintext);
        if (replaceTelegramKey(name, encrypted)) return true;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const contents: SecretFile = { version: 2, revision: randomUUID(), encrypted };
        atomicWriteFileSync(target, JSON.stringify(contents));
        return true;
      } catch {
        return false;
      }
    },
    prepareTelegramBinding(token, ownerUserId) {
      try {
        const target = bindingPath();
        if (!target || !ports.isAvailable()) return null;
        const previous = readTelegramBinding(target)?.raw ?? null;
        const values: TelegramBinding = {
          'telegram-bot-token': ports.encrypt(token),
          'telegram-owner-user-id': ports.encrypt(ownerUserId),
          'telegram-bot-offline': null,
        };
        const data = JSON.stringify({ version: 1, values });
        return () => {
          try {
            if (!ports.isAvailable()) return false;
            commitTelegramBinding(target, previous, data);
            return true;
          } catch { return false; }
        };
      } catch { return null; }
    },
    read(name) {
      const result = readResult(name);
      return result.kind === 'value' ? result.value : null;
    },
    readResult,
    remove(name) {
      try {
        const target = prepareSecretPath(name);
        if (target) {
          removeSecretFiles(target);
          replaceTelegramKey(name, null);
        }
      } catch {
        // Legacy callers request best-effort removal.
      }
    },
    removeConfirmed(name) {
      try {
        const target = prepareSecretPath(name);
        if (!target || ports.legacyAbsent?.(name) === false) return false;
        removeSecretFiles(target);
        replaceTelegramKey(name, null);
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
      const physical = isTelegramKey(name) ? bindingPath() : null;
      if (physical && isTelegramKey(name)) {
        const stored = readTelegramBinding(physical);
        if (stored) {
          const ciphertext = stored.values[name];
          return ciphertext === null ? 'missing' : `sha256:${createHash('sha256').update(ciphertext).digest('hex')}`;
        }
      }
      const contents = readAtomicFileSync(target, { repair: !ports.readOnlyRecovery });
      if (contents === null) return 'missing';
      if (!readSecretFile(contents).versioned) {
        const stat = ports.readOnlyRecovery
          ? fs.statSync(target, { bigint: true, throwIfNoEntry: false })
            ?? fs.statSync(`${target}.bak`, { bigint: true })
          : fs.statSync(target, { bigint: true });
        return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
      }
      return `sha256:${createHash('sha256').update(contents).digest('hex')}`;
    },
    removeStrict(name: string): void {
      const target = prepareSecretPath(name);
      if (!target) throw new Error('IM owner is unavailable');
      unlinkIfPresent(target);
      replaceTelegramKey(name, null);
    },
  };
}
