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
const DISCORD_TOKEN = 'discord-bot-token';
const DISCORD_OWNER = 'discord-owner-user-id';
const DISCORD_KEY = /^(.*)discord-(?:bot-token|owner-user-id)$/;
// The old reader can hash the v2 envelope. This non-base64 marker cannot
// decrypt to a usable token, so a downgraded app starts unbound.
const DISCORD_LEGACY_TOKEN_MARKER = '!';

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

  function commitBinding(file: string, data: string, check: () => void): void {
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

  function commitTelegramBinding(file: string, previous: string | null, data: string): void {
    commitBinding(file, data, () => {
      if (bindingPath() !== file || (readTelegramBinding(file)?.raw ?? null) !== previous)
        throw new Error('IM_BINDING_CHANGED');
    });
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

  // The old writer replaces this same file on rebind, so upgrading again
  // reads that legacy pair after the combined ciphertext has been replaced.
  function discordRecord(name: string) {
    const match = DISCORD_KEY.exec(name);
    const target = match && scopedSecretPath(match[1] + DISCORD_TOKEN);
    if (!target) return null;
    const raw = readAtomicFileSync(target, { repair: false });
    if (!raw?.startsWith('{')) return null;
    const envelope: (Partial<SecretFile> & { discordBinding?: unknown }) | null = JSON.parse(raw);
    if (!envelope || !Object.hasOwn(envelope, 'discordBinding')) return null;
    const { encrypted: legacyToken } = readSecretFile(raw);
    if (legacyToken !== DISCORD_LEGACY_TOKEN_MARKER || typeof envelope.discordBinding !== 'string'
      || !envelope.discordBinding) throw new Error('IM_BINDING_FILE_INVALID');
    const value: { token?: unknown; ownerUserId?: unknown } | null = JSON.parse(ports.decrypt(envelope.discordBinding));
    if (typeof value?.token !== 'string' || !value.token || typeof value.ownerUserId !== 'string')
      throw new Error('IM_BINDING_FILE_INVALID');
    return { target, raw, token: value.token, ownerUserId: value.ownerUserId };
  }

  function readLegacySecret(name: string): string | null {
    const target = prepareSecretPath(name);
    if (!target) throw new Error('IM_ACCOUNT_SCOPE_UNAVAILABLE');
    const contents = readAtomicFileSync(target, { repair: !ports.readOnlyRecovery });
    return contents === null ? null : ports.decrypt(readSecretFile(contents).encrypted);
  }

  function removeKey(name: string, target: string): void {
    if (name.endsWith(DISCORD_OWNER)) {
      const binding = discordRecord(name);
      if (binding) removeSecretFiles(binding.target);
    }
    removeSecretFiles(target);
    replaceTelegramKey(name, null);
  }

  function readResult(name: string): IMSecretReadResult {
    try {
      if (!ports.isAvailable()) return { kind: 'error' };
      const discord = discordRecord(name);
      if (discord) return { kind: 'value', value: name.endsWith(DISCORD_TOKEN) ? discord.token : discord.ownerUserId };
      const physical = isTelegramKey(name) ? bindingPath() : null;
      if (physical && isTelegramKey(name)) {
        const stored = readTelegramBinding(physical);
        if (stored) {
          const ciphertext = stored.values[name];
          return ciphertext === null ? { kind: 'missing' }
            : { kind: 'value', value: ports.decrypt(ciphertext) };
        }
      }
      const value = readLegacySecret(name);
      return value === null ? { kind: 'missing' } : { kind: 'value', value };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
    }
  }

  const secrets: IMHost['secrets'] = {
    isAvailable: () => ports.isAvailable() && scopedSecretPath('probe') !== null,
    write(name, plaintext) {
      try {
        if (!ports.isAvailable()) return false;
        if (discordRecord(name)) return false;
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
    readDiscordBinding(prefix) {
      try {
        if (ports.isAvailable()) {
          const record = discordRecord(prefix + DISCORD_TOKEN);
          return record ? { token: record.token, ownerUserId: record.ownerUserId }
            : { token: readLegacySecret(prefix + DISCORD_TOKEN), ownerUserId: readLegacySecret(prefix + DISCORD_OWNER) };
        }
      } catch { /* An unreadable pair cannot authorize a connection. */ }
      return { token: null, ownerUserId: null };
    },
    prepareDiscordBinding(prefix, token, ownerUserId) {
      try {
        const name = prefix + DISCORD_TOKEN;
        const target = scopedSecretPath(name);
        if (!target || !ports.isAvailable() || !token) return null;
        const previous = readAtomicFileSync(target, { repair: false });
        const discordBinding = ports.encrypt(JSON.stringify({ token, ownerUserId }));
        const data = JSON.stringify({
          version: 2, revision: randomUUID(), encrypted: DISCORD_LEGACY_TOKEN_MARKER, discordBinding,
        });
        return assertCommit => {
          try {
            commitBinding(target, data, () => {
              if (!ports.isAvailable() || scopedSecretPath(name) !== target
                || readAtomicFileSync(target, { repair: false }) !== previous) throw new Error('IM_BINDING_CHANGED');
              assertCommit?.();
            });
            return true;
          } catch {
            assertCommit?.();
            return false;
          }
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
        if (target) removeKey(name, target);
      } catch {
        // Legacy callers request best-effort removal.
      }
    },
    removeConfirmed(name) {
      try {
        const target = prepareSecretPath(name);
        if (!target || ports.legacyAbsent?.(name) === false) return false;
        removeKey(name, target);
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
      const discord = discordRecord(name);
      if (discord) return `sha256:${createHash('sha256').update(discord.raw).digest('hex')}`;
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
