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
import { AtomicBackupUnrecoverableError, atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate';

const log = createLogger('device-link:offline-inbox');
const STORE_FILENAME = 'offline-inbox-intents.json';
const MAX_STORE_BYTES = 256 * 1024;
const MAX_CORRUPT_BACKUPS = 3;
let corruptBackupSerial = 0;

interface StoredOfflineInboxIntents {
  schemaVersion: 1;
  intents: OfflineInboxIntent[];
}

type StoreRead =
  | { kind: 'ok'; intents: OfflineInboxIntent[] }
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
  let failedWritePath: string | undefined;

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task);
    chain = next.catch(() => undefined);
    return next;
  }

  function readStoreSync(filePath: string, lenient: boolean): StoreRead {
    let raw: string | null;
    try {
      raw = readAtomicFileSync(filePath);
    } catch {
      return lenient ? { kind: 'ok', intents: [] } : { kind: 'failed' };
    }
    if (!raw) return { kind: 'ok', intents: [] };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('corrupt offline inbox store');
      }
      const intents = (parsed as { intents?: unknown }).intents;
      if (!Array.isArray(intents)) throw new Error('corrupt offline inbox store');
      return { kind: 'ok', intents: normalizeOfflineInboxIntents(intents) };
    } catch {
      return lenient ? { kind: 'ok', intents: [] } : { kind: 'corrupt' };
    }
  }

  function throwPersistError(): never {
    throwIpcError('INTERNAL', 'Failed to persist offline inbox intents');
  }

  function corruptBackupPrefix(filePath: string): string {
    return `${path.basename(filePath)}.corrupt-`;
  }

  function listCorruptBackups(filePath: string): string[] {
    const dir = path.dirname(filePath);
    const prefix = corruptBackupPrefix(filePath);
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
        .map((entry) => path.join(dir, entry.name))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.warn(`offline inbox intent backup scan failed path=${maskPath(dir)}`);
      }
      return [];
    }
  }

  function pruneCorruptBackups(filePath: string): void {
    const backups = listCorruptBackups(filePath);
    for (const target of backups.slice(0, Math.max(0, backups.length - MAX_CORRUPT_BACKUPS))) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        log.warn(`offline inbox intent backup cleanup failed path=${maskPath(target)}`);
      }
    }
  }

  function backupCorruptFile(filePath: string): void {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const backupPath = `${filePath}.corrupt-${Date.now()}-${String(++corruptBackupSerial).padStart(6, '0')}-${crypto.randomBytes(4).toString('hex')}.bak`;
      try {
        fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
        pruneCorruptBackups(filePath);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
        try {
          fs.rmSync(backupPath, { force: true });
        } catch {
        }
        throw error;
      }
    }
    throw new Error('offline inbox corrupt backup collision');
  }

  function writeAllSync(filePath: string, intents: OfflineInboxIntent[]): OfflineInboxIntent[] {
    const normalized = normalizeOfflineInboxIntents(intents);
    const payload: StoredOfflineInboxIntents = {
      schemaVersion: 1,
      intents: normalized,
    };
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_STORE_BYTES) {
      throwIpcError('INVALID_PARAMS', 'Offline inbox intent store exceeds size budget');
    }
    try {
      atomicWriteFileSync(filePath, serialized);
    } catch (error) {
      if (failedWritePath !== filePath) {
        failedWritePath = filePath;
        const errno = (error as NodeJS.ErrnoException | null)?.errno;
        const code = error instanceof AtomicBackupUnrecoverableError
          ? error.code
          : getSystemErrorMap().get(errno ?? 0)?.[0] ?? 'UNKNOWN';
        log.warn(`offline inbox intent write failed code=${code} path=${describeErrorChain(maskPath(filePath))}`);
      }
      throwIpcError('INTERNAL', 'Failed to persist offline inbox intents');
    }
    if (failedWritePath === filePath) log.info('offline inbox intent write recovered');
    failedWritePath = undefined;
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
          } catch {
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
        return writeAllSync(filePath, next);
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
        return writeAllSync(filePath, next);
      });
    },

    clearAll(): Promise<void> {
      return enqueue(async () => {
        const filePath = resolveFilePath();
        const prefix = corruptBackupPrefix(filePath);
        const dir = path.dirname(filePath);
        const targets = [filePath, `${filePath}.bak`];
        try {
          for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
            if (entry.isFile() && entry.name.startsWith(prefix)) {
              targets.push(path.join(dir, entry.name));
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            log.warn(`offline inbox intent cleanup scan failed path=${maskPath(dir)}`);
          }
        }
        await Promise.all(targets.map(async (target) => {
          try {
            await fsp.rm(target, { force: true });
          } catch {
            log.warn(`offline inbox intent cleanup failed path=${maskPath(target)}`);
          }
        }));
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
