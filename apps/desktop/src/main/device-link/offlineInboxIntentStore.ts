import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getSystemErrorMap } from 'node:util';
import {
  MAX_OFFLINE_INBOX_INTENTS,
  normalizeOfflineInboxIntent,
  normalizeOfflineInboxIntents,
  offlineInboxIntentKey,
  type OfflineInboxIntent,
} from '@cindy/maker-shared/offline-inbox-intent';
import { ownerScopedUserDataPath } from '../appSessionState';
import { createLogger, maskPath } from '../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate';

const log = createLogger('device-link:offline-inbox');
const STORE_FILENAME = 'offline-inbox-intents.json';
const MAX_STORE_BYTES = 256 * 1024;
const MAX_CORRUPT_BACKUPS = 3;
const MAX_TRACKED_FAILURE_PATHS = 64;
const CORRUPT_BACKUP_COLLISION_CODE = 'CORRUPT_BACKUP_NAME_COLLISION';
const FILE_ERROR_CODES = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENAMETOOLONG',
  'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);
const BUSINESS_ERROR_CODES = new Set(['ATOMIC_BACKUP_UNRECOVERABLE', CORRUPT_BACKUP_COLLISION_CODE]);
let corruptBackupSerial = 0;

class CorruptBackupCollisionError extends Error {
  readonly code = CORRUPT_BACKUP_COLLISION_CODE;

  constructor() {
    super('offline inbox corrupt backup name collision');
    this.name = 'CorruptBackupCollisionError';
  }
}

function diagnosticCodeFor(error: unknown): string {
  const errnoError = error as NodeJS.ErrnoException | null;
  const code = errnoError?.code;
  if (typeof code === 'string') {
    if (BUSINESS_ERROR_CODES.has(code) || FILE_ERROR_CODES.has(code)) return code;
    return 'UNKNOWN';
  }
  const systemCode = getSystemErrorMap().get(errnoError?.errno ?? 0)?.[0];
  return systemCode && FILE_ERROR_CODES.has(systemCode) ? systemCode : 'UNKNOWN';
}

function markFailurePath(paths: Set<string>, filePath: string): boolean {
  if (paths.has(filePath)) return false;
  paths.add(filePath);
  if (paths.size > MAX_TRACKED_FAILURE_PATHS) {
    const oldest = paths.values().next().value;
    if (oldest !== undefined) paths.delete(oldest);
  }
  return true;
}

interface StoredOfflineInboxIntents {
  schemaVersion: 1;
  intents: OfflineInboxIntent[];
}

type StoreRead =
  | { kind: 'ok'; intents: OfflineInboxIntent[]; bytes: number }
  | { kind: 'corrupt' }
  | { kind: 'failed' };

export interface OfflineInboxIntentStore {
  list(): Promise<OfflineInboxIntent[]>;
  upsert(raw: unknown): Promise<OfflineInboxIntent[]>;
  remove(deviceId: string, sessionId: string): Promise<OfflineInboxIntent[]>;
  clearDevice(deviceId: string): Promise<OfflineInboxIntent[]>;
  clearAll(): Promise<void>;
}

export function createOfflineInboxIntentStore(
  resolveFilePath: () => string,
): OfflineInboxIntentStore {
  let chain: Promise<unknown> = Promise.resolve();
  const failedReadPaths = new Set<string>();
  const failedBackupPaths = new Set<string>();
  const failedWritePaths = new Set<string>();
  const failedPrunePaths = new Set<string>();
  const failedScanPaths = new Set<string>();
  const failedClearScanPaths = new Set<string>();
  const failedClearDeletePaths = new Set<string>();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  }

  function readStoreSync(filePath: string, lenient: boolean): StoreRead {
    let raw: string | null;
    try {
      raw = readAtomicFileSync(filePath);
    } catch (error) {
      if (lenient) return { kind: 'ok', intents: [], bytes: 0 };
      if (markFailurePath(failedReadPaths, filePath)) {
        log.warn(`offline inbox intent read failed code=${diagnosticCodeFor(error)} stage=read`);
      }
      return { kind: 'failed' };
    }
    if (failedReadPaths.delete(filePath)) log.info('offline inbox intent read recovered');
    if (!raw) return { kind: 'ok', intents: [], bytes: 0 };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('corrupt offline inbox store');
      }
      const intents = (parsed as { intents?: unknown }).intents;
      if (!Array.isArray(intents)) throw new Error('corrupt offline inbox store');
      return { kind: 'ok', intents: normalizeOfflineInboxIntents(intents), bytes: Buffer.byteLength(raw, 'utf8') };
    } catch {
      return lenient ? { kind: 'ok', intents: [], bytes: 0 } : { kind: 'corrupt' };
    }
  }

  function throwPersistError(): never {
    throwIpcError('INTERNAL', 'Failed to persist offline inbox intents');
  }

  function corruptBackupPrefix(filePath: string): string {
    return `${path.basename(filePath)}.corrupt-`;
  }

  function listCorruptBackups(filePath: string): string[] | null {
    const dir = path.dirname(filePath);
    const prefix = corruptBackupPrefix(filePath);
    try {
      const backups = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort();
      if (failedScanPaths.delete(dir)) log.info('offline inbox intent backup scan recovered');
      return backups;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        if (markFailurePath(failedScanPaths, dir)) {
          log.warn(`offline inbox intent backup scan failed code=${diagnosticCodeFor(error)} path=${maskPath(dir)}`);
        }
      }
      return null;
    }
  }

  function pruneCorruptBackups(filePath: string): void {
    const backups = listCorruptBackups(filePath);
    if (!backups) return;
    let failure: { target: string; error: unknown } | null = null;
    for (const target of backups.slice(0, Math.max(0, backups.length - MAX_CORRUPT_BACKUPS))) {
      try {
        fs.rmSync(target, { force: true });
      } catch (error) {
        failure ??= { target, error };
      }
    }
    if (!failure) {
      if (failedPrunePaths.delete(filePath)) log.info('offline inbox intent backup cleanup recovered');
    } else if (markFailurePath(failedPrunePaths, filePath)) {
      log.warn(`offline inbox intent backup cleanup failed code=${diagnosticCodeFor(failure.error)} path=${maskPath(failure.target)}`);
    }
  }

  function backupCorruptFile(filePath: string): void {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const backupPath = `${filePath}.corrupt-${Date.now()}-${String(++corruptBackupSerial).padStart(6, '0')}-${crypto.randomBytes(4).toString('hex')}.bak`;
      try {
        fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
        pruneCorruptBackups(filePath);
        if (failedBackupPaths.delete(filePath)) log.info('offline inbox intent corrupt backup recovered');
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
        try {
          fs.rmSync(backupPath, { force: true });
        } catch (cleanupError) {
          void cleanupError;
        }
        throw error;
      }
    }
    throw new CorruptBackupCollisionError();
  }

  function writeAllSync(filePath: string, intents: OfflineInboxIntent[], previousBytes?: number): OfflineInboxIntent[] {
    const normalized = normalizeOfflineInboxIntents(intents);
    const payload: StoredOfflineInboxIntents = {
      schemaVersion: 1,
      intents: normalized,
    };
    const serialized = JSON.stringify(payload);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_STORE_BYTES && !(previousBytes !== undefined && serializedBytes < previousBytes)) {
      throwIpcError('INVALID_PARAMS', 'Offline inbox intent store exceeds size budget');
    }
    try {
      atomicWriteFileSync(filePath, serialized);
    } catch (error) {
      if (markFailurePath(failedWritePaths, filePath)) {
        log.warn(`offline inbox intent write failed code=${diagnosticCodeFor(error)} path=${describeErrorChain(maskPath(filePath))}`);
      }
      throwIpcError('INTERNAL', 'Failed to persist offline inbox intents');
    }
    if (failedWritePaths.delete(filePath)) log.info('offline inbox intent write recovered');
    return normalized;
  }

  return {
    list(): Promise<OfflineInboxIntent[]> {
      return enqueue(async () => {
        const read = readStoreSync(resolveFilePath(), true);
        return read.kind === 'ok' ? read.intents : [];
      });
    },

    async upsert(raw: unknown): Promise<OfflineInboxIntent[]> {
      const intent = normalizeOfflineInboxIntent(raw);
      if (!intent) {
        throwIpcError('INVALID_PARAMS', 'Invalid offline inbox intent');
      }
      return enqueue(async () => {
        const filePath = resolveFilePath();
        const read = readStoreSync(filePath, false);
        if (read.kind === 'failed') throwPersistError();
        if (read.kind === 'corrupt') {
          try {
            backupCorruptFile(filePath);
          } catch (error) {
            if (markFailurePath(failedBackupPaths, filePath)) {
              log.warn(`offline inbox intent corrupt backup failed code=${diagnosticCodeFor(error)} stage=backup`);
            }
            throwPersistError();
          }
        }
        const current = read.kind === 'ok' ? read.intents : [];
        const key = offlineInboxIntentKey(intent.deviceId, intent.sessionId);
        const filtered = current.filter(
          (item) => offlineInboxIntentKey(item.deviceId, item.sessionId) !== key,
        );
        if (filtered.length >= MAX_OFFLINE_INBOX_INTENTS) {
          throwIpcError('INVALID_PARAMS', 'Offline inbox intent queue is full');
        }
        return writeAllSync(filePath, [intent, ...filtered]);
      });
    },

    async remove(deviceId: string, sessionId: string): Promise<OfflineInboxIntent[]> {
      const trimmedDevice = deviceId.trim();
      const trimmedSession = sessionId.trim();
      if (!trimmedDevice || !trimmedSession) {
        throwIpcError('INVALID_PARAMS', 'deviceId and sessionId are required');
      }
      return enqueue(async () => {
        const filePath = resolveFilePath();
        const read = readStoreSync(filePath, false);
        if (read.kind === 'failed') throwPersistError();
        if (read.kind === 'corrupt') return [];
        const current = read.intents;
        const key = offlineInboxIntentKey(trimmedDevice, trimmedSession);
        const next = current.filter(
          (item) => offlineInboxIntentKey(item.deviceId, item.sessionId) !== key,
        );
        if (next.length === current.length) return current;
        return writeAllSync(filePath, next, read.bytes);
      });
    },

    async clearDevice(deviceId: string): Promise<OfflineInboxIntent[]> {
      const trimmedDevice = deviceId.trim();
      if (!trimmedDevice) {
        throwIpcError('INVALID_PARAMS', 'deviceId is required');
      }
      return enqueue(async () => {
        const filePath = resolveFilePath();
        const read = readStoreSync(filePath, false);
        if (read.kind === 'failed') throwPersistError();
        if (read.kind === 'corrupt') return [];
        const current = read.intents;
        const next = current.filter((item) => item.deviceId !== trimmedDevice);
        if (next.length === current.length) return current;
        return writeAllSync(filePath, next, read.bytes);
      });
    },

    clearAll(): Promise<void> {
      return enqueue(async () => {
        const filePath = resolveFilePath();
        const prefix = corruptBackupPrefix(filePath);
        const dir = path.dirname(filePath);
        const targets = [filePath, `${filePath}.bak`];
        let scanSucceeded = false;
        try {
          for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.startsWith(prefix)) {
              targets.push(path.join(dir, entry.name));
            }
          }
          scanSucceeded = true;
          if (failedClearScanPaths.delete(dir)) log.info('offline inbox intent cleanup scan recovered');
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' && markFailurePath(failedClearScanPaths, dir)) {
            log.warn(`offline inbox intent cleanup scan failed code=${diagnosticCodeFor(error)} path=${maskPath(dir)}`);
          }
        }
        let deleteFailed = false;
        await Promise.all(targets.map(async (target) => {
          try {
            await fsp.rm(target, { force: true });
          } catch (error) {
            deleteFailed = true;
            if (markFailurePath(failedClearDeletePaths, filePath)) {
              log.warn(`offline inbox intent cleanup failed code=${diagnosticCodeFor(error)} path=${maskPath(target)}`);
            }
          }
        }));
        if (scanSucceeded && !deleteFailed && failedClearDeletePaths.delete(filePath)) {
          log.info('offline inbox intent cleanup recovered');
        }
      });
    },
  };
}

let singleton: OfflineInboxIntentStore | null = null;

export function getOfflineInboxIntentStore(): OfflineInboxIntentStore {
  singleton ??= createOfflineInboxIntentStore(() =>
    path.join(ownerScopedUserDataPath('device-link-offline-inbox'), STORE_FILENAME),
  );
  return singleton;
}
