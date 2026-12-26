import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { SecretStorageIo } from './providerSecretStore.js';
import { migrateGhostSecretAliases } from './ghostSecretAliasMigration.js';
import { ghostSecretStorageKey, ghostSecretHintStorageKey, deriveGhostSecretTail,
  GHOST_SECRET_PREFIX, GHOST_SECRET_HINT_PREFIX } from '../../shared/providerSecrets.js';

export interface GhostSecretSnapshot {
  revision: string;
  decrypt(): string;
}

export interface GhostSecretStorageIo extends SecretStorageIo {
  readStrict(key: string): string | null;
  saved(key: string): boolean;
  snapshot?(key: string): GhostSecretSnapshot | null;
}

const BOUND_TAIL_PREFIX = 'ghost_hint__bound__';

export function readGhostSecretSnapshot(file: string, decrypt: (ciphertext: string) => string): GhostSecretSnapshot | null {
  try {
    const ciphertext = fs.readFileSync(file, 'utf8');
    return { revision: createHash('sha256').update(ciphertext).digest('hex'), decrypt: () => decrypt(ciphertext) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function createGhostSecretStore(io: GhostSecretStorageIo, log: {
  warn(details: Record<string, unknown>, message: string): void;
}) {
function migrateInstalledGhostSecretAliases(target: Parameters<typeof migrateGhostSecretAliases>[0]): boolean {
  return migrateGhostSecretAliases(target, { ...io, read: io.readStrict });
}

function readGhostSecret(instanceKey: string, secretKey: string): string | null {
  try {
    return io.read(ghostSecretStorageKey(instanceKey, secretKey));
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey, err: err instanceof Error ? err.message : String(err) },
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

function invalidateGhostSecretTail(instanceKey: string, secretKey: string): boolean {
  let invalidated = true;
  for (const key of [
    ghostSecretHintStorageKey(instanceKey, secretKey),
    'ghost_hint__local__' + instanceKey + '_' + secretKey,
  ]) {
    try {
      if (!io.remove(key).success) invalidated = false;
    } catch {
      invalidated = false;
    }
  }
  if (!invalidated) {
    log.warn({ ghostId: instanceKey, secretKey, reason: 'invalidate failed' }, 'invalidate ghost secret tail failed');
  }
  return invalidated;
}

function retireUnconfirmedTail(io: SecretStorageIo, hintKey: string): void {
  let removed = false;
  try { removed = io.remove(hintKey).success; } catch { removed = false; }
  if (!removed) io.write(hintKey, '');
}

function publishPlainTail(io: SecretStorageIo, instanceKey: string, secretKey: string, value: string): string | null {
  const hintKey = ghostSecretHintStorageKey(instanceKey, secretKey);
  const tail = deriveGhostSecretTail(value);
  let written = false;
  let confirmed = false;
  try {
    if (tail) {
      written = io.write(hintKey, tail);
      confirmed = io.read(ghostSecretStorageKey(instanceKey, secretKey)) === value;
    }
  } finally { if (!written || !confirmed) retireUnconfirmedTail(io, hintKey); }
  return confirmed ? tail : null;
}

function readBoundTail(
  io: SecretStorageIo, snapshot: NonNullable<GhostSecretStorageIo['snapshot']>, instanceKey: string, secretKey: string,
): string | null {
  const valueKey = ghostSecretStorageKey(instanceKey, secretKey);
  const recordKey = BOUND_TAIL_PREFIX + instanceKey + '_' + secretKey;
  const current = snapshot(valueKey);
  if (!current) return null;
  const binding = `${current.revision}|`;
  let record: string | null = null;
  try { record = io.read(recordKey); } catch {
    log.warn({ ghostId: instanceKey, secretKey, reason: 'record unreadable' }, 'read ghost secret tail failed');
  }
  if (record?.startsWith(binding)) return record.slice(binding.length);
  const tail = deriveGhostSecretTail(current.decrypt());
  if (!tail) return null;
  let written = false;
  try { written = io.write(recordKey, binding + tail); } catch { written = false; }
  if (!written) {
    log.warn({ ghostId: instanceKey, secretKey, reason: 'write failed' }, 'store ghost secret tail failed');
  }
  if (snapshot(valueKey)?.revision === current.revision) return tail;
  io.remove(recordKey);
  return null;
}

function storeGhostSecret(
  instanceKey: string, secretKey: string, value: string, options?: { strict?: boolean },
): boolean {
  try {
    if (!invalidateGhostSecretTail(instanceKey, secretKey) && options?.strict) return false;
    const ok = io.write(ghostSecretStorageKey(instanceKey, secretKey), value);
    if (ok && io.snapshot) {
      if (options?.strict) readGhostSecretTail(instanceKey, secretKey);
    } else if (ok) {
      try {
        publishPlainTail(io, instanceKey, secretKey, value);
      } catch {
        log.warn(
          { ghostId: instanceKey, secretKey, reason: 'write threw' },
          'store ghost secret tail failed',
        );
      }
    }
    return ok;
  } catch {
    log.warn(
      { ghostId: instanceKey, secretKey, reason: 'write threw' },
      'store ghost secret failed',
    );
    return false;
  }
}

function readGhostSecretTailFromIo(
  io: SecretStorageIo & Pick<GhostSecretStorageIo, 'snapshot'>, instanceKey: string,
  secretKey: string,
): string | null {
  try {
    if (io.snapshot) return readBoundTail(io, io.snapshot, instanceKey, secretKey);
    const hintKey = ghostSecretHintStorageKey(instanceKey, secretKey);
    const existing = io.read(hintKey);
    if (existing) return existing;
    const value = io.read(ghostSecretStorageKey(instanceKey, secretKey));
    if (value === null) return null;
    return publishPlainTail(io, instanceKey, secretKey, value);
  } catch {
    log.warn(
      { ghostId: instanceKey, secretKey, reason: 'read threw' },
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
    BOUND_TAIL_PREFIX + instanceKey + '_' + secretKey,
  ];
  if (options?.strict) {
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
    for (const key of keys) io.remove(key);
  } catch (err) {
    log.warn(
      { ghostId: instanceKey, secretKey, err: err instanceof Error ? err.message : String(err) },
      'remove ghost secret failed',
    );
  }
}

function removeGhostSecrets(instanceKey: string, options?: { requireRemoved: true }): void {
  const prefixes = [
    `${GHOST_SECRET_PREFIX}${instanceKey}_`,
    `${GHOST_SECRET_HINT_PREFIX}${instanceKey}_`,
    `ghost_hint__local__${instanceKey}_`,
    `${BOUND_TAIL_PREFIX}${instanceKey}_`,
  ];
  try {
    for (const key of io.list()) {
      if (!prefixes.some((prefix) => key.startsWith(prefix))) continue;
      const result = io.remove(key);
      if (options?.requireRemoved && !result.success) throw new Error('Plugin credential removal failed');
    }
  } catch (err) {
    if (options?.requireRemoved) throw err;
    log.warn(
      { ghostId: instanceKey, err: err instanceof Error ? err.message : String(err) },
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
  const pairs = ghostSecretRelocationPrefixes(fromGhostId, toGhostId);
  const moves: Array<{ from: string; to: string; value: string; destinationExisted: boolean }> = [];
  const boundTails: string[] = [];
  for (const key of storage.list()) {
    if (key.startsWith(`${BOUND_TAIL_PREFIX}${fromGhostId}_`)) {
      boundTails.push(key);
      continue;
    }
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
  for (const key of boundTails) {
    try { storage.remove(key); } catch {
      log.warn({ ghostId: fromGhostId, reason: 'remove threw' }, 'remove relocated ghost secret tail failed');
    }
  }
  return rollback;
}

  return { migrateInstalledGhostSecretAliases, readGhostSecret, readGhostSecretStrict, ghostSecretSaved, storeGhostSecret, readGhostSecretTailFromIo, readGhostSecretTail, removeGhostSecret, removeGhostSecrets, listGhostAccountReferenceKeys, assertGhostSecretsCanRelocate, migrateGhostSecrets };
}
