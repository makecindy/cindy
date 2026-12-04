/**
 * Account-scoped persistent WOL registry store.
 *
 * File: <userData>/device-link-wol-registry.json (mode 0600 on POSIX).
 *
 * Security invariants:
 * - Pure Node implementation (no Electron imports) so Desktop and Node Host share it.
 * - Records are strictly partitioned by hashed account scope so switching accounts never
 *   exposes or reuses another account's device MAC/subnet records.
 * - Every read and write re-validates MAC addresses and private IPv4 CIDR/broadcasts via
 *   `parseWolInterfaceTarget`.
 * - Never logs raw MAC addresses or IP addresses.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseWolInterfaceTarget,
  WOL_MAX_INTERFACES_PER_DEVICE,
  type WolInterfaceTarget,
} from '@cindy/device-link';
import { createLogger } from '../logger.js';

const log = createLogger('device-link:wol');

export interface WolStoredDeviceRecord {
  deviceId: string;
  interfaces: WolInterfaceTarget[];
  updatedAt: number;
}

interface WolRegistryFileData {
  version: 1;
  accounts: Record<string, Record<string, WolStoredDeviceRecord>>;
}

export interface WolRegistryFsOps {
  mkdirSync: typeof fs.mkdirSync;
  statSync: typeof fs.statSync;
  readFileSync: typeof fs.readFileSync;
  writeFileSync: typeof fs.writeFileSync;
  chmodSync: typeof fs.chmodSync;
  renameSync: typeof fs.renameSync;
  unlinkSync: typeof fs.unlinkSync;
}

export interface WolRegistryStorePorts {
  getUserDataDir: () => string;
  now?: () => number;
  fsOps?: Partial<WolRegistryFsOps>;
}

export interface WolRegistryPersistResult {
  persisted: boolean;
  errorCode?: string;
}

export interface WolRegistryRemoveResult extends WolRegistryPersistResult {
  removed: boolean;
}

export interface WolRegistryPruneResult extends WolRegistryPersistResult {
  removedIds: string[];
}

export interface WolRegistryClearResult extends WolRegistryPersistResult {
  cleared: boolean;
}

const REGISTRY_FILE_NAME = 'device-link-wol-registry.json';
const MAX_DEVICES_PER_ACCOUNT = 128;

export function hashWolAccountScope(rawScope: string): string {
  return createHash('sha256').update(rawScope.trim()).digest('hex').slice(0, 24);
}

function normalizeInterfaces(raw: unknown): WolInterfaceTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: WolInterfaceTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseWolInterfaceTarget(item);
    if (!parsed) continue;
    const key = `${parsed.mac}|${parsed.subnetCidr}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= WOL_MAX_INTERFACES_PER_DEVICE) break;
  }
  return out;
}

function normalizeRegistryData(raw: unknown): WolRegistryFileData {
  const empty: WolRegistryFileData = { version: 1, accounts: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const root = raw as Record<string, unknown>;
  if (!root.accounts || typeof root.accounts !== 'object' || Array.isArray(root.accounts)) {
    return empty;
  }
  const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
  for (const [scopeKey, rawDevices] of Object.entries(root.accounts as Record<string, unknown>)) {
    if (!scopeKey || !rawDevices || typeof rawDevices !== 'object' || Array.isArray(rawDevices)) {
      continue;
    }
    const devices: Record<string, WolStoredDeviceRecord> = {};
    let count = 0;
    for (const [deviceId, rawRec] of Object.entries(rawDevices as Record<string, unknown>)) {
      const normalizedId = deviceId.trim();
      if (!normalizedId || normalizedId.length > 256 || !rawRec || typeof rawRec !== 'object') {
        continue;
      }
      const rec = rawRec as Record<string, unknown>;
      const interfaces = normalizeInterfaces(rec.interfaces);
      if (interfaces.length === 0) continue;
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0
          ? rec.updatedAt
          : 0;
      devices[normalizedId] = { deviceId: normalizedId, interfaces, updatedAt };
      count += 1;
      if (count >= MAX_DEVICES_PER_ACCOUNT) break;
    }
    if (count > 0) {
      accounts[scopeKey] = devices;
    }
  }
  return { version: 1, accounts };
}

function interfacesEqual(a: readonly WolInterfaceTarget[], b: readonly WolInterfaceTarget[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]!.mac !== b[i]!.mac
      || a[i]!.subnetCidr !== b[i]!.subnetCidr
      || a[i]!.broadcastAddress !== b[i]!.broadcastAddress
    ) {
      return false;
    }
  }
  return true;
}

export function createWolRegistryStore(ports: WolRegistryStorePorts) {
  const now = ports.now ?? Date.now;
  const fsOps: WolRegistryFsOps = {
    mkdirSync: ports.fsOps?.mkdirSync ?? fs.mkdirSync,
    statSync: ports.fsOps?.statSync ?? fs.statSync,
    readFileSync: ports.fsOps?.readFileSync ?? fs.readFileSync,
    writeFileSync: ports.fsOps?.writeFileSync ?? fs.writeFileSync,
    chmodSync: ports.fsOps?.chmodSync ?? fs.chmodSync,
    renameSync: ports.fsOps?.renameSync ?? fs.renameSync,
    unlinkSync: ports.fsOps?.unlinkSync ?? fs.unlinkSync,
  };
  let cachedPath: string | null = null;
  let cachedMtimeMs = -1;
  let cachedData: WolRegistryFileData | null = null;
  // In-process revocation tombstones guarantee a removed/revoked device or cleared account
  // is immediately blocked for this process even if disk persistence (write/rename) fails.
  const tombstonedByScope = new Map<string, Set<string>>();
  const clearedScopes = new Set<string>();
  let pendingPersist = false;
  let lastPersistErrorCode: string | null = null;

  function filePath(): string {
    return path.join(ports.getUserDataDir(), REGISTRY_FILE_NAME);
  }

  function syncPathCache(targetPath: string): void {
    if (cachedPath !== targetPath) {
      cachedPath = targetPath;
      cachedMtimeMs = -1;
      cachedData = null;
      tombstonedByScope.clear();
      clearedScopes.clear();
      pendingPersist = false;
      lastPersistErrorCode = null;
    }
  }

  function applyTombstones(data: WolRegistryFileData): WolRegistryFileData {
    if (clearedScopes.size === 0 && tombstonedByScope.size === 0) {
      return data;
    }
    const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
      if (clearedScopes.has(scopeKey)) continue;
      const tombstoned = tombstonedByScope.get(scopeKey);
      if (!tombstoned || tombstoned.size === 0) {
        accounts[scopeKey] = bucket;
        continue;
      }
      const filtered: Record<string, WolStoredDeviceRecord> = {};
      for (const [id, rec] of Object.entries(bucket)) {
        if (!tombstoned.has(id)) {
          filtered[id] = rec;
        }
      }
      if (Object.keys(filtered).length > 0) {
        accounts[scopeKey] = filtered;
      }
    }
    return { version: 1, accounts };
  }

  function readData(): WolRegistryFileData {
    const targetPath = filePath();
    syncPathCache(targetPath);
    try {
      const stat = fsOps.statSync(targetPath);
      if (cachedData && stat.mtimeMs === cachedMtimeMs) {
        return applyTombstones(cachedData);
      }
      const raw = fsOps.readFileSync(targetPath, 'utf8');
      const parsed = normalizeRegistryData(JSON.parse(raw));
      cachedMtimeMs = stat.mtimeMs;
      cachedData = parsed;
      return applyTombstones(parsed);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        log.warn('failed to read wol registry, using empty fallback', { code: code ?? 'PARSE_ERROR' });
      }
      cachedMtimeMs = -1;
      cachedData = { version: 1, accounts: {} };
      return applyTombstones(cachedData);
    }
  }

  function writeData(data: WolRegistryFileData): WolRegistryPersistResult {
    const targetPath = filePath();
    syncPathCache(targetPath);
    const dir = path.dirname(targetPath);
    const tmpPath = `${targetPath}.${process.pid}.${now()}.tmp`;
    const serialized = JSON.stringify(data, null, 2);
    try {
      fsOps.mkdirSync(dir, { recursive: true });
      fsOps.writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      try {
        fsOps.chmodSync(tmpPath, 0o600);
      } catch {
        // Windows / restricted filesystems may not support POSIX chmod.
      }
      fsOps.renameSync(tmpPath, targetPath);
      try {
        const stat = fsOps.statSync(targetPath);
        cachedPath = targetPath;
        cachedMtimeMs = stat.mtimeMs;
      } catch {
        cachedMtimeMs = -1;
      }
      cachedData = data;
      tombstonedByScope.clear();
      clearedScopes.clear();
      pendingPersist = false;
      lastPersistErrorCode = null;
      return { persisted: true };
    } catch (error) {
      try {
        fsOps.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      const errorCode = (error as NodeJS.ErrnoException | null)?.code ?? 'WRITE_ERROR';
      pendingPersist = true;
      lastPersistErrorCode = errorCode;
      log.warn('failed to persist wol registry', { code: errorCode });
      return { persisted: false, errorCode };
    }
  }

  function addTombstone(scopeKey: string, deviceId: string): void {
    let set = tombstonedByScope.get(scopeKey);
    if (!set) {
      set = new Set<string>();
      tombstonedByScope.set(scopeKey, set);
    }
    set.add(deviceId);
  }

  function upsertDevice(
    rawAccountScope: string,
    deviceId: string,
    rawInterfaces: readonly WolInterfaceTarget[],
    updatedAt = now(),
  ): boolean {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id || id.length > 256) return false;
    const interfaces = normalizeInterfaces(rawInterfaces);
    if (interfaces.length === 0) return false;

    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey] ?? {};
    const existing = bucket[id];
    // Avoid redundant disk writes when interfaces are identical and recently saved (< 5 min),
    // unless a previous persistence failure left pending tombstones to flush.
    if (
      !pendingPersist
      && existing
      && interfacesEqual(existing.interfaces, interfaces)
      && updatedAt - existing.updatedAt < 300_000
    ) {
      return false;
    }

    const nextBucket: Record<string, WolStoredDeviceRecord> = {
      ...bucket,
      [id]: { deviceId: id, interfaces, updatedAt },
    };
    const res = writeData({
      version: 1,
      accounts: {
        ...data.accounts,
        [scopeKey]: nextBucket,
      },
    });
    return res.persisted;
  }

  function getDevice(rawAccountScope: string, deviceId: string): WolStoredDeviceRecord | null {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id) return null;
    const data = readData();
    const record = data.accounts[hashWolAccountScope(scope)]?.[id];
    if (!record) return null;
    return {
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
    };
  }

  function listAccountDevices(rawAccountScope: string): WolStoredDeviceRecord[] {
    const scope = rawAccountScope.trim();
    if (!scope) return [];
    const data = readData();
    const bucket = data.accounts[hashWolAccountScope(scope)];
    if (!bucket) return [];
    return Object.values(bucket).map((record) => ({
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
    }));
  }

  function removeDevice(rawAccountScope: string, deviceId: string): WolRegistryRemoveResult {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id) return { removed: false, persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey];
    const alreadyTombstoned = tombstonedByScope.get(scopeKey)?.has(id) === true;
    const existed = Boolean(bucket && id in bucket);
    if (!existed && !alreadyTombstoned) {
      return { removed: false, persisted: true };
    }
    // Block this device immediately in-process BEFORE touching disk so write/rename failures
    // can never allow subsequent probes or wakes in this process to read the revoked record.
    addTombstone(scopeKey, id);
    const nextAccounts = { ...data.accounts };
    if (bucket && id in bucket) {
      const nextBucket = { ...bucket };
      delete nextBucket[id];
      if (Object.keys(nextBucket).length > 0) {
        nextAccounts[scopeKey] = nextBucket;
      } else {
        delete nextAccounts[scopeKey];
      }
    }
    const persist = writeData({ version: 1, accounts: nextAccounts });
    return {
      removed: true,
      persisted: persist.persisted,
      ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
    };
  }

  function pruneUnregisteredDevices(
    rawAccountScope: string,
    registeredDeviceIds: ReadonlySet<string>,
  ): WolRegistryPruneResult {
    const scope = rawAccountScope.trim();
    if (!scope) return { removedIds: [], persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const bucket = data.accounts[scopeKey];
    if (!bucket) return { removedIds: [], persisted: true };
    const removedIds: string[] = [];
    const nextBucket: Record<string, WolStoredDeviceRecord> = {};
    for (const [id, record] of Object.entries(bucket)) {
      if (registeredDeviceIds.has(id)) {
        nextBucket[id] = record;
      } else {
        removedIds.push(id);
        addTombstone(scopeKey, id);
      }
    }
    if (removedIds.length === 0) return { removedIds: [], persisted: true };
    const nextAccounts = { ...data.accounts };
    if (Object.keys(nextBucket).length > 0) {
      nextAccounts[scopeKey] = nextBucket;
    } else {
      delete nextAccounts[scopeKey];
    }
    const persist = writeData({ version: 1, accounts: nextAccounts });
    return {
      removedIds,
      persisted: persist.persisted,
      ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
    };
  }

  function clearAccount(rawAccountScope: string): WolRegistryClearResult {
    const scope = rawAccountScope.trim();
    if (!scope) return { cleared: false, persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const data = readData();
    const alreadyCleared = clearedScopes.has(scopeKey);
    const existed = scopeKey in data.accounts;
    if (!existed && !alreadyCleared) return { cleared: false, persisted: true };
    clearedScopes.add(scopeKey);
    const nextAccounts = { ...data.accounts };
    delete nextAccounts[scopeKey];
    const persist = writeData({ version: 1, accounts: nextAccounts });
    return {
      cleared: true,
      persisted: persist.persisted,
      ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
    };
  }

  function flushPendingChanges(): WolRegistryPersistResult {
    if (!pendingPersist) return { persisted: true };
    const data = readData();
    return writeData(data);
  }

  function hasPendingPersistenceFailure(): boolean {
    return pendingPersist;
  }

  function getLastPersistenceErrorCode(): string | null {
    return lastPersistErrorCode;
  }

  return {
    upsertDevice,
    getDevice,
    listAccountDevices,
    removeDevice,
    pruneUnregisteredDevices,
    clearAccount,
    flushPendingChanges,
    hasPendingPersistenceFailure,
    getLastPersistenceErrorCode,
  };
}

export type WolRegistryStore = ReturnType<typeof createWolRegistryStore>;
