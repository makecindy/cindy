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
  /**
   * Member directory scopes that have observed this device (e.g. `'official'`, `'relay:<hash>'`).
   * Omitted for legacy on-disk records or transport-subset (`encryptedOnly`) syncs whose owning
   * member directory is unknown; directory-absence pruning only removes scopes covered by the
   * pruning directory (preserving records from other relays and unknown-source legacy records),
   * while explicit revocations (`removeDevice` / `clearAccount`) always delete regardless of scope.
   */
  directoryScopes?: string[];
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
  /** Device IDs whose `directoryScope` tag was stripped (including `removedIds` and multi-scope records). */
  prunedScopeIds?: string[];
}

export interface WolRegistryClearResult extends WolRegistryPersistResult {
  cleared: boolean;
}

export interface WolRegistryUpsertResult extends WolRegistryPersistResult {
  outcome: 'created' | 'updated' | 'unchanged' | 'preserved' | 'read_failed' | 'write_failed' | 'invalid';
  /** True only when `rawInterfaces` is confirmed on disk (created, updated, or already identical). */
  interfacesPersisted: boolean;
}

const REGISTRY_FILE_NAME = 'device-link-wol-registry.json';
const MAX_DEVICES_PER_ACCOUNT = 128;
const MAX_DIRECTORY_SCOPES_PER_DEVICE = 16;

export const WOL_OFFICIAL_DIRECTORY_SCOPE = 'official';

export function hashWolAccountScope(rawScope: string): string {
  return createHash('sha256').update(rawScope.trim()).digest('hex').slice(0, 24);
}

export function buildWolRelayDirectoryScope(rawRelayKey: string): string {
  return `relay:${hashWolAccountScope(rawRelayKey)}`;
}

function normalizeDirectoryScope(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  return trimmed;
}

function normalizeDirectoryScopes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeDirectoryScope(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_DIRECTORY_SCOPES_PER_DEVICE) break;
  }
  return out.length > 0 ? out : undefined;
}

function directoryScopesEqual(a?: readonly string[], b?: readonly string[]): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    if (a![i] !== b![i]) return false;
  }
  return true;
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
      const directoryScopes = normalizeDirectoryScopes(rec.directoryScopes);
      devices[normalizedId] = {
        deviceId: normalizedId,
        interfaces,
        updatedAt,
        ...(directoryScopes ? { directoryScopes } : {}),
      };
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
  // Per-account, per-directoryScope allowlists so directory-absence pruning only removes
  // records covered by that specific member directory (preserving other relays & unknown-source
  // legacy records) even across consecutive disk read/write failures.
  const pendingScopedPruneAllowlistsByAccount = new Map<string, Map<string, Set<string>>>();
  // Per-account, per-directoryScope confirmed untagged members whose existing untagged records
  // should adopt `directoryScope` (applied BEFORE pruning in `applyTombstones` so a subsequent
  // removal in the same directory still cleanly deletes the record without claiming records
  // already owned by another relay).
  const pendingScopedAdoptUntaggedByAccount = new Map<string, Map<string, Set<string>>>();
  const pendingScopedAttachByAccount = new Map<string, Map<string, Set<string>>>();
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
      pendingScopedPruneAllowlistsByAccount.clear();
      pendingScopedAdoptUntaggedByAccount.clear();
      pendingScopedAttachByAccount.clear();
      clearedScopes.clear();
      pendingPersist = false;
      lastPersistErrorCode = null;
    }
  }

  function clearPendingMutations(): void {
    tombstonedByScope.clear();
    pendingScopedPruneAllowlistsByAccount.clear();
    pendingScopedAdoptUntaggedByAccount.clear();
    pendingScopedAttachByAccount.clear();
    clearedScopes.clear();
    pendingPersist = false;
    lastPersistErrorCode = null;
  }

  function recordScopedTagMembers(
    targetMap: Map<string, Map<string, Set<string>>>,
    accountScopeKey: string,
    directoryScope: string,
    memberIds: Iterable<string>,
  ): void {
    let byDirectory = targetMap.get(accountScopeKey);
    if (!byDirectory) {
      byDirectory = new Map<string, Set<string>>();
      targetMap.set(accountScopeKey, byDirectory);
    }
    let set = byDirectory.get(directoryScope);
    if (!set) {
      set = new Set<string>();
      byDirectory.set(directoryScope, set);
    }
    for (const id of memberIds) {
      set.add(id);
    }
  }

  function recordScopedPruneAllowlist(
    accountScopeKey: string,
    directoryScope: string,
    registeredDeviceIds: ReadonlySet<string>,
  ): void {
    let byDirectory = pendingScopedPruneAllowlistsByAccount.get(accountScopeKey);
    if (!byDirectory) {
      byDirectory = new Map<string, Set<string>>();
      pendingScopedPruneAllowlistsByAccount.set(accountScopeKey, byDirectory);
    }
    const existingAllowlist = byDirectory.get(directoryScope);
    if (existingAllowlist) {
      // Accumulate unpersisted removals across consecutive directory refreshes for the SAME
      // directory scope during read/write failure by intersecting surviving allowlists so a
      // device removed and later re-registered never resurrects its stale pre-removal profile.
      const intersected = new Set<string>();
      for (const id of existingAllowlist) {
        if (registeredDeviceIds.has(id)) {
          intersected.add(id);
        }
      }
      byDirectory.set(directoryScope, intersected);
    } else {
      byDirectory.set(directoryScope, new Set(registeredDeviceIds));
    }
    const pendingAdopt = pendingScopedAdoptUntaggedByAccount.get(accountScopeKey)?.get(directoryScope);
    if (pendingAdopt) {
      for (const id of [...pendingAdopt]) {
        if (!registeredDeviceIds.has(id)) pendingAdopt.delete(id);
      }
    }
    const pendingAttach = pendingScopedAttachByAccount.get(accountScopeKey)?.get(directoryScope);
    if (pendingAttach) {
      for (const id of [...pendingAttach]) {
        if (!registeredDeviceIds.has(id)) pendingAttach.delete(id);
      }
    }
  }

  function applyTombstones(data: WolRegistryFileData): WolRegistryFileData {
    if (
      clearedScopes.size === 0
      && tombstonedByScope.size === 0
      && pendingScopedPruneAllowlistsByAccount.size === 0
      && pendingScopedAdoptUntaggedByAccount.size === 0
      && pendingScopedAttachByAccount.size === 0
    ) {
      return data;
    }
    const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
      if (clearedScopes.has(scopeKey)) continue;
      const tombstoned = tombstonedByScope.get(scopeKey);
      const scopedAllowlists = pendingScopedPruneAllowlistsByAccount.get(scopeKey);
      const scopedAdoptUntagged = pendingScopedAdoptUntaggedByAccount.get(scopeKey);
      const scopedAttach = pendingScopedAttachByAccount.get(scopeKey);
      if (
        (!tombstoned || tombstoned.size === 0)
        && (!scopedAllowlists || scopedAllowlists.size === 0)
        && (!scopedAdoptUntagged || scopedAdoptUntagged.size === 0)
        && (!scopedAttach || scopedAttach.size === 0)
      ) {
        accounts[scopeKey] = bucket;
        continue;
      }
      const filtered: Record<string, WolStoredDeviceRecord> = {};
      for (const [id, rec] of Object.entries(bucket)) {
        if (tombstoned?.has(id)) continue;
        let nextScopes: string[] | undefined = rec.directoryScopes ? [...rec.directoryScopes] : undefined;
        let scopesMutated = false;
        // Adopt untagged records FIRST (never claiming records already owned by another relay)
        // so a subsequent removal in the same directory scope cleanly prunes the record below.
        if ((!nextScopes || nextScopes.length === 0) && scopedAdoptUntagged && scopedAdoptUntagged.size > 0) {
          for (const [dirScope, memberIds] of scopedAdoptUntagged.entries()) {
            if (!memberIds.has(id)) continue;
            if (!nextScopes) {
              nextScopes = [dirScope];
              scopesMutated = true;
            } else if (!nextScopes.includes(dirScope)) {
              nextScopes = [...nextScopes, dirScope].slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
              scopesMutated = true;
            }
          }
        }
        if (scopedAttach && scopedAttach.size > 0) {
          for (const [dirScope, memberIds] of scopedAttach.entries()) {
            if (!memberIds.has(id)) continue;
            if (!nextScopes) {
              nextScopes = [dirScope];
              scopesMutated = true;
            } else if (!nextScopes.includes(dirScope)) {
              nextScopes = [...nextScopes, dirScope].slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
              scopesMutated = true;
            }
          }
        }
        if (scopedAllowlists && scopedAllowlists.size > 0 && nextScopes && nextScopes.length > 0) {
          const survivingScopes = nextScopes.filter((dirScope) => {
            const allowlist = scopedAllowlists.get(dirScope);
            return !allowlist || allowlist.has(id);
          });
          if (survivingScopes.length === 0) continue;
          if (survivingScopes.length < nextScopes.length) {
            nextScopes = survivingScopes;
            scopesMutated = true;
          }
        }
        filtered[id] = scopesMutated && nextScopes ? { ...rec, directoryScopes: nextScopes } : rec;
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

  function upsertDeviceProfile(
    rawAccountScope: string,
    deviceId: string,
    rawInterfaces: readonly WolInterfaceTarget[],
    updatedAt = now(),
    options?: {
      directoryScope?: string;
      /**
       * When true, keep an existing valid record's interfaces/updatedAt untouched (only attaching
       * `directoryScope` if confirmed and not yet present), while creating a new record only when
       * this single disk read confirms no valid record currently exists.
       */
      preserveExistingInterfaces?: boolean;
    },
  ): WolRegistryUpsertResult {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    if (!scope || !id || id.length > 256) {
      return { outcome: 'invalid', persisted: false, interfacesPersisted: false };
    }
    const interfaces = normalizeInterfaces(rawInterfaces);
    if (interfaces.length === 0) {
      return { outcome: 'invalid', persisted: false, interfacesPersisted: false };
    }
    const directoryScope = normalizeDirectoryScope(options?.directoryScope);
    const preserveExisting = options?.preserveExistingInterfaces === true;

    const scopeKey = hashWolAccountScope(scope);
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Never overwrite an unreadable registry file or assume the record is absent on a transient
      // read error; when preserving a newer record with a confirmed directory scope, queue the
      // scope attachment so disk recovery attaches it without overwriting newer interfaces.
      if (preserveExisting && directoryScope) {
        recordScopedTagMembers(pendingScopedAttachByAccount, scopeKey, directoryScope, [id]);
        pendingPersist = true;
      }
      lastPersistErrorCode = loaded.errorCode;
      return {
        outcome: 'read_failed',
        persisted: false,
        interfacesPersisted: false,
        errorCode: loaded.errorCode,
      };
    }
    const data = applyTombstones(loaded.data);
    const bucket = data.accounts[scopeKey] ?? {};
    const existing = bucket[id];
    let nextDirectoryScopes: string[] | undefined = existing?.directoryScopes
      ? [...existing.directoryScopes]
      : undefined;
    if (directoryScope) {
      if (!nextDirectoryScopes) {
        nextDirectoryScopes = [directoryScope];
      } else if (!nextDirectoryScopes.includes(directoryScope)) {
        nextDirectoryScopes = [...nextDirectoryScopes, directoryScope].slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
      }
    }

    if (preserveExisting && existing) {
      if (directoryScopesEqual(existing.directoryScopes, nextDirectoryScopes)) {
        if (!pendingPersist) {
          return { outcome: 'preserved', persisted: true, interfacesPersisted: false };
        }
        const res = writeData(data);
        return {
          outcome: 'preserved',
          persisted: res.persisted,
          interfacesPersisted: false,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        };
      }
      const nextBucket: Record<string, WolStoredDeviceRecord> = {
        ...bucket,
        [id]: {
          ...existing,
          ...(nextDirectoryScopes ? { directoryScopes: nextDirectoryScopes } : {}),
        },
      };
      const res = writeData({
        version: 1,
        accounts: {
          ...data.accounts,
          [scopeKey]: nextBucket,
        },
      });
      if (!res.persisted && directoryScope) {
        recordScopedTagMembers(pendingScopedAttachByAccount, scopeKey, directoryScope, [id]);
      }
      return {
        outcome: 'preserved',
        persisted: res.persisted,
        interfacesPersisted: false,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    }

    // Avoid redundant disk writes when interfaces and covering directory scopes are identical
    // and recently saved (< 5 min), unless a previous persistence failure left pending tombstones.
    if (
      !pendingPersist
      && existing
      && directoryScopesEqual(existing.directoryScopes, nextDirectoryScopes)
      && interfacesEqual(existing.interfaces, interfaces)
      && updatedAt - existing.updatedAt < 300_000
    ) {
      return { outcome: 'unchanged', persisted: true, interfacesPersisted: true };
    }

    const nextBucket: Record<string, WolStoredDeviceRecord> = {
      ...bucket,
      [id]: {
        deviceId: id,
        interfaces,
        updatedAt,
        ...(nextDirectoryScopes ? { directoryScopes: nextDirectoryScopes } : {}),
      },
    };
    const res = writeData({
      version: 1,
      accounts: {
        ...data.accounts,
        [scopeKey]: nextBucket,
      },
    });
    if (!res.persisted) {
      return {
        outcome: 'write_failed',
        persisted: false,
        interfacesPersisted: false,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    }
    return {
      outcome: existing ? 'updated' : 'created',
      persisted: true,
      interfacesPersisted: true,
    };
  }

  function upsertDevice(
    rawAccountScope: string,
    deviceId: string,
    rawInterfaces: readonly WolInterfaceTarget[],
    updatedAt = now(),
    options?: { directoryScope?: string },
  ): boolean {
    const res = upsertDeviceProfile(rawAccountScope, deviceId, rawInterfaces, updatedAt, options);
    return res.persisted && (res.outcome === 'created' || res.outcome === 'updated');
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
      ...(record.directoryScopes ? { directoryScopes: [...record.directoryScopes] } : {}),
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
      ...(record.directoryScopes ? { directoryScopes: [...record.directoryScopes] } : {}),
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
    rawDirectoryScope: string = WOL_OFFICIAL_DIRECTORY_SCOPE,
    options?: { tagRegisteredMembers?: boolean },
  ): WolRegistryPruneResult {
    const scope = rawAccountScope.trim();
    const directoryScope = normalizeDirectoryScope(rawDirectoryScope);
    if (!scope || !directoryScope) return { removedIds: [], persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const tagMembers = options?.tagRegisteredMembers === true;
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      if (tagMembers && registeredDeviceIds.size > 0) {
        recordScopedTagMembers(pendingScopedAdoptUntaggedByAccount, scopeKey, directoryScope, registeredDeviceIds);
      }
      recordScopedPruneAllowlist(scopeKey, directoryScope, registeredDeviceIds);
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
    const prunedScopeIds: string[] = [];
    const newlyTaggedIds: string[] = [];
    for (const [id, rec] of Object.entries(bucket)) {
      if (registeredDeviceIds.has(id)) {
        if (tagMembers && (!rec.directoryScopes || rec.directoryScopes.length === 0)) {
          newlyTaggedIds.push(id);
        }
        continue;
      }
      // Preserve records outside this directory's coverage scope as well as legacy / unknown-source
      // records (`directoryScopes === undefined`); explicit revocations use `removeDevice`.
      if (!rec.directoryScopes || !rec.directoryScopes.includes(directoryScope)) continue;
      prunedScopeIds.push(id);
      if (rec.directoryScopes.length === 1) {
        removedIds.push(id);
      }
    }
    if (prunedScopeIds.length === 0 && newlyTaggedIds.length === 0) {
      if (!pendingPersist) return { removedIds: [], prunedScopeIds: [], persisted: true };
      const persist = writeData(data);
      return {
        removedIds: [],
        prunedScopeIds: [],
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    if (newlyTaggedIds.length > 0) {
      recordScopedTagMembers(pendingScopedAdoptUntaggedByAccount, scopeKey, directoryScope, newlyTaggedIds);
    }
    if (prunedScopeIds.length > 0) {
      recordScopedPruneAllowlist(scopeKey, directoryScope, registeredDeviceIds);
    }
    const merged = applyTombstones(loaded.data);
    const persist = writeData(merged);
    return {
      removedIds,
      prunedScopeIds,
      persisted: persist.persisted,
      ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
    };
  }

  function attachDirectoryScope(
    rawAccountScope: string,
    deviceId: string,
    rawDirectoryScope: string,
  ): boolean {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    const directoryScope = normalizeDirectoryScope(rawDirectoryScope);
    if (!scope || !id || !directoryScope) return false;
    const scopeKey = hashWolAccountScope(scope);
    const loaded = loadDiskState();
    if (loaded.status !== 'loaded') {
      if (loaded.status === 'read_failed') {
        recordScopedTagMembers(pendingScopedAttachByAccount, scopeKey, directoryScope, [id]);
        pendingPersist = true;
        lastPersistErrorCode = loaded.errorCode;
      }
      return false;
    }
    const data = applyTombstones(loaded.data);
    const existing = data.accounts[scopeKey]?.[id];
    if (!existing) return false;
    if (existing.directoryScopes?.includes(directoryScope)) {
      return !pendingPersist ? false : writeData(data).persisted;
    }
    recordScopedTagMembers(pendingScopedAttachByAccount, scopeKey, directoryScope, [id]);
    const merged = applyTombstones(loaded.data);
    return writeData(merged).persisted;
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
    upsertDeviceProfile,
    getDevice,
    listAccountDevices,
    removeDevice,
    pruneUnregisteredDevices,
    attachDirectoryScope,
    clearAccount,
    flushPendingChanges,
    hasPendingPersistenceFailure,
    getLastPersistenceErrorCode,
  };
}

export type WolRegistryStore = ReturnType<typeof createWolRegistryStore>;
