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
  // Composite file signature prevents stale reads on filesystems with coarse mtime resolution
  // (e.g. Windows NTFS ~15.6ms ticks) when another handle atomically replaces the registry file.
  let cachedFileSignature: string | null = null;
  let cachedData: WolRegistryFileData | null = null;
  // In-process revocation tombstones guarantee a removed/revoked device, pruned unregistered
  // device, or cleared account is immediately blocked for this process even if disk read or
  // persistence (write/rename) temporarily fails.
  const tombstonedByScope = new Map<string, Set<string>>();
  const pendingPruneAllowlistByScope = new Map<string, Set<string>>();
  const clearedScopes = new Set<string>();
  let pendingPersist = false;
  let lastPersistErrorCode: string | null = null;

  type DiskLoadResult =
    | { status: 'missing'; data: WolRegistryFileData }
    | { status: 'loaded'; data: WolRegistryFileData }
    | { status: 'read_failed'; errorCode: string };

  function filePath(): string {
    return path.join(ports.getUserDataDir(), REGISTRY_FILE_NAME);
  }

  function statSignature(stat: fs.Stats): string {
    return `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino}`;
  }

  function syncPathCache(targetPath: string): void {
    if (cachedPath !== targetPath) {
      cachedPath = targetPath;
      cachedFileSignature = null;
      cachedData = null;
      tombstonedByScope.clear();
      pendingPruneAllowlistByScope.clear();
      clearedScopes.clear();
      pendingPersist = false;
      lastPersistErrorCode = null;
    }
  }

  function clearPendingMutations(): void {
    tombstonedByScope.clear();
    pendingPruneAllowlistByScope.clear();
    clearedScopes.clear();
    pendingPersist = false;
    lastPersistErrorCode = null;
  }

  function applyTombstones(data: WolRegistryFileData): WolRegistryFileData {
    if (
      clearedScopes.size === 0
      && tombstonedByScope.size === 0
      && pendingPruneAllowlistByScope.size === 0
    ) {
      return data;
    }
    const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
      if (clearedScopes.has(scopeKey)) continue;
      const tombstoned = tombstonedByScope.get(scopeKey);
      const allowlist = pendingPruneAllowlistByScope.get(scopeKey);
      if ((!tombstoned || tombstoned.size === 0) && !allowlist) {
        accounts[scopeKey] = bucket;
        continue;
      }
      const filtered: Record<string, WolStoredDeviceRecord> = {};
      for (const [id, rec] of Object.entries(bucket)) {
        if (tombstoned?.has(id)) continue;
        if (allowlist && !allowlist.has(id)) continue;
        filtered[id] = rec;
      }
      if (Object.keys(filtered).length > 0) {
        accounts[scopeKey] = filtered;
      }
    }
    return { version: 1, accounts };
  }

  function loadDiskState(): DiskLoadResult {
    const targetPath = filePath();
    syncPathCache(targetPath);
    let stat: fs.Stats;
    try {
      stat = fsOps.statSync(targetPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        cachedFileSignature = null;
        cachedData = null;
        return { status: 'missing', data: { version: 1, accounts: {} } };
      }
      const errorCode = code ?? 'STAT_ERROR';
      log.warn('failed to stat wol registry', { code: errorCode });
      return { status: 'read_failed', errorCode };
    }
    const signature = statSignature(stat);
    if (cachedData && signature === cachedFileSignature) {
      return { status: 'loaded', data: cachedData };
    }
    try {
      const raw = fsOps.readFileSync(targetPath, 'utf8');
      const parsed = normalizeRegistryData(JSON.parse(raw));
      cachedFileSignature = signature;
      cachedData = parsed;
      return { status: 'loaded', data: parsed };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        cachedFileSignature = null;
        cachedData = null;
        return { status: 'missing', data: { version: 1, accounts: {} } };
      }
      const errorCode = code ?? 'READ_ERROR';
      log.warn('failed to read wol registry', { code: errorCode });
      return { status: 'read_failed', errorCode };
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
        cachedFileSignature = statSignature(stat);
      } catch {
        cachedFileSignature = null;
      }
      cachedData = data;
      clearPendingMutations();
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
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Never overwrite an unreadable registry file with a partial write; preserve unrelated accounts.
      lastPersistErrorCode = loaded.errorCode;
      return false;
    }
    const data = applyTombstones(loaded.data);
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
    const loaded = loadDiskState();
    if (loaded.status !== 'loaded') return null;
    const data = applyTombstones(loaded.data);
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
    const loaded = loadDiskState();
    if (loaded.status !== 'loaded') return [];
    const data = applyTombstones(loaded.data);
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
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Block this device immediately in-process and queue persistence until disk can be read
      // cleanly and merged without clobbering unrelated accounts.
      addTombstone(scopeKey, id);
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removed: true, persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      const wasTombstoned = tombstonedByScope.get(scopeKey)?.has(id) === true;
      clearPendingMutations();
      return { removed: wasTombstoned, persisted: true };
    }
    const data = applyTombstones(loaded.data);
    const bucket = data.accounts[scopeKey];
    const alreadyTombstoned = tombstonedByScope.get(scopeKey)?.has(id) === true;
    const existed = Boolean(bucket && id in bucket);
    if (!existed && !alreadyTombstoned) {
      return { removed: false, persisted: true };
    }
    // Block this device immediately in-process BEFORE touching disk so write/rename failures
    // can never allow subsequent probes or wakes in this process to read the revoked record.
    addTombstone(scopeKey, id);
    const merged = applyTombstones(loaded.data);
    const persist = writeData(merged);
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
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      const existingAllowlist = pendingPruneAllowlistByScope.get(scopeKey);
      if (existingAllowlist) {
        // Accumulate unpersisted removals across consecutive directory refreshes during read
        // failure by intersecting surviving allowlists so a device removed and later re-registered
        // never resurrects its stale pre-removal on-disk profile.
        const intersected = new Set<string>();
        for (const id of existingAllowlist) {
          if (registeredDeviceIds.has(id)) {
            intersected.add(id);
          }
        }
        pendingPruneAllowlistByScope.set(scopeKey, intersected);
      } else {
        pendingPruneAllowlistByScope.set(scopeKey, new Set(registeredDeviceIds));
      }
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removedIds: [], persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      clearPendingMutations();
      return { removedIds: [], persisted: true };
    }
    const data = applyTombstones(loaded.data);
    const bucket = data.accounts[scopeKey];
    if (!bucket) {
      if (!pendingPersist) return { removedIds: [], persisted: true };
      const persist = writeData(data);
      return {
        removedIds: [],
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    const removedIds: string[] = [];
    for (const id of Object.keys(bucket)) {
      if (!registeredDeviceIds.has(id)) {
        removedIds.push(id);
        addTombstone(scopeKey, id);
      }
    }
    if (removedIds.length === 0) {
      if (!pendingPersist) return { removedIds: [], persisted: true };
      const persist = writeData(data);
      return {
        removedIds: [],
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    const merged = applyTombstones(loaded.data);
    const persist = writeData(merged);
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
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      clearedScopes.add(scopeKey);
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { cleared: true, persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      const wasCleared = clearedScopes.has(scopeKey);
      clearPendingMutations();
      return { cleared: wasCleared, persisted: true };
    }
    const data = applyTombstones(loaded.data);
    const alreadyCleared = clearedScopes.has(scopeKey);
    const existed = scopeKey in data.accounts;
    if (!existed && !alreadyCleared) return { cleared: false, persisted: true };
    clearedScopes.add(scopeKey);
    const merged = applyTombstones(loaded.data);
    const persist = writeData(merged);
    return {
      cleared: true,
      persisted: persist.persisted,
      ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
    };
  }

  function flushPendingChanges(): WolRegistryPersistResult {
    if (!pendingPersist) return { persisted: true };
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Never write an empty fallback over an unreadable registry file.
      lastPersistErrorCode = loaded.errorCode;
      return { persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      clearPendingMutations();
      return { persisted: true };
    }
    const merged = applyTombstones(loaded.data);
    return writeData(merged);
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
