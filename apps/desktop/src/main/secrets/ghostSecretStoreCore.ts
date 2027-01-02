import type { SecretStorageIo } from './providerSecretStore.js';
import { migrateGhostSecretAliases } from './ghostSecretAliasMigration.js';
import { createLegacyPluginAccountRecords } from './legacyPluginAccountRecordCore.js';
import { ghostSecretStorageKey, ghostSecretHintStorageKey, deriveGhostSecretTail,
  GHOST_SECRET_PREFIX, GHOST_SECRET_HINT_PREFIX } from '../../shared/providerSecrets.js';

export interface GhostSecretStorageIo extends SecretStorageIo {
  readStrict(key: string): string | null;
  saved(key: string): boolean;
}

const STORAGE_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'EBUSY', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EDQUOT', 'EROFS',
  'CREDENTIAL_STORE_UNAVAILABLE',
]);

const FIXED_MESSAGE_CODES = new Map([
  ['safeStorage is unavailable', 'CREDENTIAL_STORE_UNAVAILABLE'],
  ['VAULT_WRITE_FAILED', 'VAULT_WRITE_FAILED'],
  ['Plugin OAuth mutation lock is busy or unavailable', 'OAUTH_LOCK_UNAVAILABLE'],
]);

export function credentialErrorCode(error: unknown): string {
  try {
    if (!(error instanceof Error)) return 'UNKNOWN';
    const { code } = error as NodeJS.ErrnoException;
    if (code !== undefined && STORAGE_ERROR_CODES.has(code)) return code;
    return FIXED_MESSAGE_CODES.get(error.message) ?? 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

function secretKeyWithoutIds(secretKey: string): string {
  return secretKey.replace(/-(rt|avatar|token)-.*$/s, '-$1');
}

export function createGhostSecretStore(io: GhostSecretStorageIo, log: {
  warn(details: Record<string, unknown>, message: string): void;
}) {
const { legacyPluginAccountRecord, recordBeforeRemoval } = createLegacyPluginAccountRecords(io, (ghostId, error) => {
  log.warn(
    { ghostId, stage: 'legacy-account-record', code: error === undefined ? 'VAULT_WRITE_FAILED' : credentialErrorCode(error) },
    'record handled legacy plugin account failed',
  );
});

function migrateInstalledGhostSecretAliases(target: Parameters<typeof migrateGhostSecretAliases>[0]): boolean {
  return migrateGhostSecretAliases(target, { ...io, read: io.readStrict });
}

function readGhostSecret(instanceKey: string, secretKey: string): string | null {
  try {
    return io.read(ghostSecretStorageKey(instanceKey, secretKey));
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey: secretKeyWithoutIds(secretKey), stage: 'read', code: credentialErrorCode(err) },
      'read ghost secret failed',
    );
    return null;
  }
}

function readGhostSecretStrict(instanceKey: string, secretKey: string): string | null {
  return io.readStrict(ghostSecretStorageKey(instanceKey, secretKey));
}

function ghostSecretSaved(instanceKey: string, secretKey: string): boolean {
  return io.saved(ghostSecretStorageKey(instanceKey, secretKey));
}

function storeGhostSecret(instanceKey: string, secretKey: string, value: string): boolean {
  try {
    const ok = io.write(ghostSecretStorageKey(instanceKey, secretKey), value);
    if (ok) {
      try {
        const tail = deriveGhostSecretTail(value);
        const hintKey = ghostSecretHintStorageKey(instanceKey, secretKey);
        if (tail) io.write(hintKey, tail);
        else io.remove(hintKey);
      } catch (err) {
        log.warn(
          { ghostId: instanceKey, secretKey: secretKeyWithoutIds(secretKey), stage: 'write-tail', code: credentialErrorCode(err) },
          'store ghost secret tail failed',
        );
      }
    }
    return ok;
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey: secretKeyWithoutIds(secretKey), stage: 'write', code: credentialErrorCode(err) },
      'store ghost secret failed',
    );
    return false;
  }
}

function readGhostSecretTailFromIo(
  io: SecretStorageIo, instanceKey: string,
  secretKey: string,
): string | null {
  try {
    const hintKey = ghostSecretHintStorageKey(instanceKey, secretKey);
    const existing = io.read(hintKey);
    if (existing !== null) return existing;
    const value = io.read(ghostSecretStorageKey(instanceKey, secretKey));
    if (value === null) return null;
    const tail = deriveGhostSecretTail(value);
    if (tail) io.write(hintKey, tail);
    return tail;
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey: secretKeyWithoutIds(secretKey), stage: 'read-tail', code: credentialErrorCode(err) },
      'read ghost secret tail failed',
    );
    return null;
  }
}

function readGhostSecretTail(instanceKey: string, secretKey: string): string | null {
  return readGhostSecretTailFromIo(io, instanceKey, secretKey);
}

function removeGhostSecret(instanceKey: string, secretKey: string, options?: { strict?: boolean }): void {
  const keys = [
    ghostSecretStorageKey(instanceKey, secretKey),
    ghostSecretHintStorageKey(instanceKey, secretKey),
    'ghost_hint__local__' + instanceKey + '_' + secretKey,
  ];
  if (options?.strict) {
    recordBeforeRemoval(instanceKey, secretKey);
    for (const key of keys) {
      let result: { success: boolean };
      try {
        result = io.remove(key);
      } catch {
        log.warn({ ghostId: instanceKey, secretKey, reason: 'remove threw' }, 'remove ghost secret failed');
        throw new Error('Ghost secret removal failed');
      }
      if (!result.success) {
        log.warn({ ghostId: instanceKey, secretKey, reason: 'remove failed' }, 'remove ghost secret failed');
        throw new Error('Ghost secret removal failed');
      }
    }
    return;
  }
  try {
    recordBeforeRemoval(instanceKey, secretKey);
    for (const key of keys) io.remove(key);
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey: secretKeyWithoutIds(secretKey), stage: 'remove', code: credentialErrorCode(err) },
      'remove ghost secret failed',
    );
  }
}

function removeGhostSecrets(instanceKey: string, options?: { requireRemoved: true }): void {
  const prefixes = [
    `${GHOST_SECRET_PREFIX}${instanceKey}_`,
    `${GHOST_SECRET_HINT_PREFIX}${instanceKey}_`,
    `ghost_hint__local__${instanceKey}_`,
  ];
  try {
    recordBeforeRemoval(instanceKey);
    for (const key of io.list()) {
      if (!prefixes.some((prefix) => key.startsWith(prefix))) continue;
      const result = io.remove(key);
      if (options?.requireRemoved && !result.success) throw new Error('Plugin credential removal failed');
    }
  } catch (err) {
    if (options?.requireRemoved) throw err;
    log.warn(
      { ghostId: instanceKey, stage: 'remove-all', code: credentialErrorCode(err) },
      'remove ghost secrets failed',
    );
  }
}

function listGhostAccountReferenceKeys(instanceKeys: readonly string[]): Array<{ instanceKey: string; keys: string[] }> {
  if (!instanceKeys.length) return [];
  const keys = io.list().filter(key => key.startsWith(GHOST_SECRET_PREFIX) &&
    (key.endsWith('-reused-credential') || key.endsWith('-accounts')));
  return instanceKeys.map(instanceKey => {
    const prefix = ghostSecretStorageKey(instanceKey, 'x').slice(0, -1);
    return { instanceKey, keys: keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)) };
  });
}

function ghostSecretRelocationPrefixes(fromGhostId: string, toGhostId: string): Array<[string, string]> {
  return [
    [`${GHOST_SECRET_PREFIX}${fromGhostId}_`, `${GHOST_SECRET_PREFIX}${toGhostId}_`],
    [`${GHOST_SECRET_HINT_PREFIX}${fromGhostId}_`, `${GHOST_SECRET_HINT_PREFIX}${toGhostId}_`],
    [`ghost_hint__local__${fromGhostId}_`, `${GHOST_SECRET_HINT_PREFIX}${toGhostId}_`],
  ];
}

function assertGhostSecretsCanRelocate(fromGhostId: string, toGhostId: string): void {
  if (fromGhostId === toGhostId) return;
  for (const key of io.list()) {
    for (const [sourcePrefix, destinationPrefix] of ghostSecretRelocationPrefixes(fromGhostId, toGhostId)) {
      if (!key.startsWith(sourcePrefix)) continue;
      const destination = `${destinationPrefix}${key.slice(sourcePrefix.length)}`;
      const value = io.read(key);
      if (value === null) throw new Error('relocate source secret is unreadable');
      const existing = io.read(destination);
      if (existing !== null && existing !== value) {
        throw new Error('relocate secret destination already exists');
      }
    }
  }
}

function migrateGhostSecrets(
  fromGhostId: string,
  toGhostId: string,
  storage: SecretStorageIo = io,
): () => void {
  if (fromGhostId === toGhostId) return () => {};
  if (storage === io) recordBeforeRemoval(fromGhostId);
  const pairs = ghostSecretRelocationPrefixes(fromGhostId, toGhostId);
  const moves: Array<{ from: string; to: string; value: string; destinationExisted: boolean }> = [];
  for (const key of storage.list()) {
    for (const [fromPrefix, toPrefix] of pairs) {
      if (!key.startsWith(fromPrefix)) continue;
      const dest = `${toPrefix}${key.slice(fromPrefix.length)}`;
      const value = storage.read(key);
      if (value === null) throw new Error('relocate source secret is unreadable');
      const existing = storage.read(dest);
      if (existing !== null && existing !== value) {
        throw new Error(`relocate secret destination already exists: ${dest}`);
      }
      moves.push({ from: key, to: dest, value, destinationExisted: existing !== null });
      break;
    }
  }
  const attempted: typeof moves = [];
  const rollback = () => {
    let failure: unknown;
    for (const move of [...attempted].reverse()) {
      try {
        const sourceRestored = storage.read(move.from) === move.value || storage.write(move.from, move.value);
        if (!sourceRestored) throw new Error('failed to restore relocated secret: ' + move.from);
        if (!move.destinationExisted && !storage.remove(move.to).success) {
          throw new Error('failed to remove relocated secret: ' + move.to);
        }
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  try {
    for (const move of moves) {
      attempted.push(move);
      if (storage.read(move.to) !== move.value && !storage.write(move.to, move.value)) {
        throw new Error(`failed to write relocated secret: ${move.to}`);
      }
      if (!storage.remove(move.from).success) {
        throw new Error(`failed to remove relocated secret: ${move.from}`);
      }
    }
  } catch (error) {
    try { rollback(); } catch (rollbackError) {
      void rollbackError;
    }
    throw error;
  }
  return rollback;
}

  return { legacyPluginAccountRecord, migrateInstalledGhostSecretAliases, readGhostSecret, readGhostSecretStrict, ghostSecretSaved, storeGhostSecret, readGhostSecretTailFromIo, readGhostSecretTail, removeGhostSecret, removeGhostSecrets, listGhostAccountReferenceKeys, assertGhostSecretsCanRelocate, migrateGhostSecrets };
}
