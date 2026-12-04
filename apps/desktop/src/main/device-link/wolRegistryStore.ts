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
  // Chronological log of unpersisted mutations (account clears, explicit device revocations,
  // confirmed directory scope attachments, and per-scope membership adopt/prune reconciliations).
  // Replaying in exact arrival order guarantees that recovery after consecutive disk read/write
  // failures reproduces the exact same state as healthy-disk execution (e.g. a later offline
  // directory row cannot resurrect a record whose last scope was already pruned, and an
  // invalidated pending scope attachment never evicts unrelated scopes against the 16-scope cap).
  type PendingRegistryOp =
    | { kind: 'clear_account'; scopeKey: string }
    | { kind: 'remove_device'; scopeKey: string; deviceId: string }
    | { kind: 'attach_scope'; scopeKey: string; deviceId: string; directoryScope: string }
    | { kind: 'adopt_untagged_targets'; scopeKey: string; directoryScope: string; deviceIds: readonly string[] }
    | { kind: 'prune_scope_targets'; scopeKey: string; directoryScope: string; deviceIds: readonly string[] }
    | {
      kind: 'reconcile_scope';
      scopeKey: string;
      directoryScope: string;
      registeredIds: ReadonlySet<string>;
      tagRegisteredMembers: boolean;
    };

  const pendingOps: PendingRegistryOp[] = [];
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

  function clearPendingMutations(): void {
    pendingOps.length = 0;
    pendingPersist = false;
    lastPersistErrorCode = null;
  }

  function syncPathCache(targetPath: string): void {
    if (cachedPath !== targetPath) {
      cachedPath = targetPath;
      cachedFileSignature = null;
      cachedData = null;
      clearPendingMutations();
    }
  }

  function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    if (a.size !== b.size) return false;
    for (const item of a) {
      if (!b.has(item)) return false;
    }
    return true;
  }

  function enqueuePendingOp(op: PendingRegistryOp): void {
    const prev = pendingOps[pendingOps.length - 1];
    if (prev && prev.kind === op.kind && prev.scopeKey === op.scopeKey) {
      if (op.kind === 'clear_account') return;
      if (prev.kind === 'remove_device' && op.kind === 'remove_device' && prev.deviceId === op.deviceId) return;
      if (
        prev.kind === 'attach_scope'
        && op.kind === 'attach_scope'
        && prev.deviceId === op.deviceId
        && prev.directoryScope === op.directoryScope
      ) {
        return;
      }
      if (
        (prev.kind === 'adopt_untagged_targets' && op.kind === 'adopt_untagged_targets'
          || prev.kind === 'prune_scope_targets' && op.kind === 'prune_scope_targets')
        && prev.directoryScope === op.directoryScope
        && directoryScopesEqual(prev.deviceIds, op.deviceIds)
      ) {
        return;
      }
      if (
        prev.kind === 'reconcile_scope'
        && op.kind === 'reconcile_scope'
        && prev.directoryScope === op.directoryScope
        && prev.tagRegisteredMembers === op.tagRegisteredMembers
        && setsEqual(prev.registeredIds, op.registeredIds)
      ) {
        return;
      }
    }
    pendingOps.push(op);
  }

  function hasPendingRemove(scopeKey: string, deviceId: string): boolean {
    return pendingOps.some(
      (op) => op.kind === 'remove_device' && op.scopeKey === scopeKey && op.deviceId === deviceId,
    );
  }

  function hasPendingClear(scopeKey: string): boolean {
    return pendingOps.some((op) => op.kind === 'clear_account' && op.scopeKey === scopeKey);
  }

  function applyPendingOps(
    data: WolRegistryFileData,
    options?: { enforceScopeCap?: boolean },
  ): WolRegistryFileData {
    if (pendingOps.length === 0) {
      return data;
    }
    const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
      const clonedBucket: Record<string, WolStoredDeviceRecord> = {};
      for (const [id, rec] of Object.entries(bucket)) {
        clonedBucket[id] = {
          ...rec,
          ...(rec.directoryScopes ? { directoryScopes: [...rec.directoryScopes] } : {}),
        };
      }
      accounts[scopeKey] = clonedBucket;
    }

    for (const op of pendingOps) {
      if (op.kind === 'clear_account') {
        delete accounts[op.scopeKey];
        continue;
      }
      const bucket = accounts[op.scopeKey];
      if (!bucket) continue;
      if (op.kind === 'remove_device') {
        delete bucket[op.deviceId];
        if (Object.keys(bucket).length === 0) {
          delete accounts[op.scopeKey];
        }
        continue;
      }
      if (op.kind === 'attach_scope') {
        const rec = bucket[op.deviceId];
        if (!rec) continue;
        // Defer applying `MAX_DIRECTORY_SCOPES_PER_DEVICE` until after all queued ops finish
        // replaying so an attachment later pruned before recovery never evicts older valid scopes.
        if (!rec.directoryScopes) {
          rec.directoryScopes = [op.directoryScope];
        } else if (!rec.directoryScopes.includes(op.directoryScope)) {
          rec.directoryScopes.push(op.directoryScope);
        }
        continue;
      }
      if (op.kind === 'adopt_untagged_targets') {
        // Explicit targets computed from a clean disk read whose write later failed: only adopt
        // records that STILL exist and remain untagged at recovery time so concurrent writes from
        // another handle (e.g. a newly saved device or a device already tagged under another relay)
        // are never overwritten or deleted.
        for (const id of op.deviceIds) {
          const rec = bucket[id];
          if (!rec || (rec.directoryScopes && rec.directoryScopes.length > 0)) continue;
          rec.directoryScopes = [op.directoryScope];
        }
        continue;
      }
      if (op.kind === 'prune_scope_targets') {
        // Explicit prune targets computed from a clean disk read whose write later failed: only
        // strip `op.directoryScope` from targets that still carry it, leaving newly added devices
        // written by another handle completely untouched.
        for (const id of op.deviceIds) {
          const rec = bucket[id];
          if (!rec || !rec.directoryScopes || !rec.directoryScopes.includes(op.directoryScope)) continue;
          const surviving = rec.directoryScopes.filter((s) => s !== op.directoryScope);
          if (surviving.length === 0) {
            delete bucket[id];
          } else {
            rec.directoryScopes = surviving;
          }
        }
        if (Object.keys(bucket).length === 0) {
          delete accounts[op.scopeKey];
        }
        continue;
      }
      // `reconcile_scope` (queued only when disk could not be read): adopt confirmed untagged records and prune absent records owned by
      // `op.directoryScope` in chronological order; once a record's last scope is removed it is
      // deleted immediately so subsequent offline directory listings cannot resurrect it.
      for (const [id, rec] of Object.entries(bucket)) {
        if (op.registeredIds.has(id)) {
          if (op.tagRegisteredMembers && (!rec.directoryScopes || rec.directoryScopes.length === 0)) {
            rec.directoryScopes = [op.directoryScope];
          }
          continue;
        }
        if (!rec.directoryScopes || !rec.directoryScopes.includes(op.directoryScope)) continue;
        const surviving = rec.directoryScopes.filter((s) => s !== op.directoryScope);
        if (surviving.length === 0) {
          delete bucket[id];
        } else {
          rec.directoryScopes = surviving;
        }
      }
      if (Object.keys(bucket).length === 0) {
        delete accounts[op.scopeKey];
      }
    }

    // Enforce the per-device scope cap ONCE after all queued attachments and prunes settle
    // (skipped when inspecting uncapped state to compute new adopt/prune targets before flushing).
    if (options?.enforceScopeCap !== false) {
      for (const bucket of Object.values(accounts)) {
        for (const rec of Object.values(bucket)) {
          if (rec.directoryScopes && rec.directoryScopes.length > MAX_DIRECTORY_SCOPES_PER_DEVICE) {
            rec.directoryScopes = rec.directoryScopes.slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
          }
        }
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
        enqueuePendingOp({ kind: 'attach_scope', scopeKey, deviceId: id, directoryScope });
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
    if (preserveExisting) {
      const uncappedExisting = applyPendingOps(loaded.data, { enforceScopeCap: false }).accounts[scopeKey]?.[id];
      if (uncappedExisting) {
        if (!directoryScope || uncappedExisting.directoryScopes?.includes(directoryScope)) {
          if (!pendingPersist) {
            return { outcome: 'preserved', persisted: true, interfacesPersisted: false };
          }
          const res = writeData(applyPendingOps(loaded.data));
          return {
            outcome: 'preserved',
            persisted: res.persisted,
            interfacesPersisted: false,
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          };
        }
        enqueuePendingOp({ kind: 'attach_scope', scopeKey, deviceId: id, directoryScope });
        const merged = applyPendingOps(loaded.data);
        const res = writeData(merged);
        return {
          outcome: 'preserved',
          persisted: res.persisted,
          interfacesPersisted: false,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        };
      }
    }

    const data = applyPendingOps(loaded.data);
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
    const data = applyPendingOps(loaded.data);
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
    const data = applyPendingOps(loaded.data);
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
      enqueuePendingOp({ kind: 'remove_device', scopeKey, deviceId: id });
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removed: true, persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      const wasTombstoned = hasPendingRemove(scopeKey, id);
      clearPendingMutations();
      return { removed: wasTombstoned, persisted: true };
    }
    const data = applyPendingOps(loaded.data);
    const bucket = data.accounts[scopeKey];
    const alreadyTombstoned = hasPendingRemove(scopeKey, id);
    const existed = Boolean(bucket && id in bucket);
    if (!existed && !alreadyTombstoned) {
      return { removed: false, persisted: true };
    }
    // Block this device immediately in-process BEFORE touching disk so write/rename failures
    // can never allow subsequent probes or wakes in this process to read the revoked record.
    enqueuePendingOp({ kind: 'remove_device', scopeKey, deviceId: id });
    const merged = applyPendingOps(loaded.data);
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
      enqueuePendingOp({
        kind: 'reconcile_scope',
        scopeKey,
        directoryScope,
        registeredIds: new Set(registeredDeviceIds),
        tagRegisteredMembers: tagMembers,
      });
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removedIds: [], persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      clearPendingMutations();
      return { removedIds: [], persisted: true };
    }
    // Inspect the uncapped pending-op replay when computing this round's adopt/prune targets so
    // an older scope temporarily pushed past the 16-scope cap by an unpersisted `attach_scope` is
    // still seen and pruned; the 16-scope cap is enforced only when persisting `merged`.
    const uncappedData = applyPendingOps(loaded.data, { enforceScopeCap: false });
    const bucket = uncappedData.accounts[scopeKey];
    const removedIds: string[] = [];
    const prunedScopeIds: string[] = [];
    const newlyTaggedIds: string[] = [];
    if (bucket) {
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
    }

    // Cancel stale queued `attach_scope` / `adopt_untagged_targets` ops for THIS account &
    // `directoryScope` on devices omitted from this complete directory ONLY when the underlying
    // on-disk record (`loaded.data`) is already gone (e.g. deleted by another handle before later
    // re-registration) or already carries other scopes without `directoryScope`. Keep queued
    // `attach_scope` / `adopt_untagged_targets` when an untagged record STILL exists on disk so
    // repeated omissions by the same directory during continuous `renameSync EIO` never drop the
    // prerequisite tag needed for pending `prune_scope_targets` to delete the untagged disk record.
    let cancelledAnyPendingOp = false;
    if (pendingOps.length > 0) {
      const diskBucket = loaded.data.accounts[scopeKey];
      const remainingOps: PendingRegistryOp[] = [];
      for (const op of pendingOps) {
        if (
          op.kind === 'attach_scope'
          && op.scopeKey === scopeKey
          && op.directoryScope === directoryScope
          && !registeredDeviceIds.has(op.deviceId)
        ) {
          const diskRec = diskBucket?.[op.deviceId];
          const diskIsUntagged =
            Boolean(diskRec) && (!diskRec!.directoryScopes || diskRec!.directoryScopes.length === 0);
          const diskHasScope = diskRec?.directoryScopes?.includes(directoryScope) === true;
          if (!diskIsUntagged && !diskHasScope) {
            cancelledAnyPendingOp = true;
            continue;
          }
        }
        if (
          op.kind === 'adopt_untagged_targets'
          && op.scopeKey === scopeKey
          && op.directoryScope === directoryScope
        ) {
          const filteredIds = op.deviceIds.filter((id) => {
            if (registeredDeviceIds.has(id)) return true;
            const diskRec = diskBucket?.[id];
            return Boolean(diskRec) && (!diskRec!.directoryScopes || diskRec!.directoryScopes.length === 0);
          });
          if (filteredIds.length !== op.deviceIds.length) {
            cancelledAnyPendingOp = true;
            if (filteredIds.length === 0) continue;
            remainingOps.push({ ...op, deviceIds: filteredIds });
            continue;
          }
        }
        remainingOps.push(op);
      }
      if (cancelledAnyPendingOp) {
        pendingOps.length = 0;
        pendingOps.push(...remainingOps);
      }
    }

    let pruneTargetsToEnqueue = prunedScopeIds;
    if (cancelledAnyPendingOp && prunedScopeIds.length > 0) {
      const afterCancelBucket = applyPendingOps(loaded.data, { enforceScopeCap: false }).accounts[scopeKey];
      pruneTargetsToEnqueue = prunedScopeIds.filter(
        (id) => afterCancelBucket?.[id]?.directoryScopes?.includes(directoryScope) === true,
      );
    }

    if (pruneTargetsToEnqueue.length === 0 && newlyTaggedIds.length === 0) {
      if (pendingOps.length === 0) {
        clearPendingMutations();
        return { removedIds, prunedScopeIds, persisted: true };
      }
      if (!pendingPersist) return { removedIds, prunedScopeIds, persisted: true };
      const persist = writeData(applyPendingOps(loaded.data));
      return {
        removedIds,
        prunedScopeIds,
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    if (newlyTaggedIds.length > 0) {
      enqueuePendingOp({
        kind: 'adopt_untagged_targets',
        scopeKey,
        directoryScope,
        deviceIds: newlyTaggedIds,
      });
    }
    if (pruneTargetsToEnqueue.length > 0) {
      enqueuePendingOp({
        kind: 'prune_scope_targets',
        scopeKey,
        directoryScope,
        deviceIds: pruneTargetsToEnqueue,
      });
    }
    const merged = applyPendingOps(loaded.data);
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
        enqueuePendingOp({ kind: 'attach_scope', scopeKey, deviceId: id, directoryScope });
        pendingPersist = true;
        lastPersistErrorCode = loaded.errorCode;
      }
      return false;
    }
    const uncappedExisting = applyPendingOps(loaded.data, { enforceScopeCap: false }).accounts[scopeKey]?.[id];
    if (!uncappedExisting) return false;
    if (uncappedExisting.directoryScopes?.includes(directoryScope)) {
      return !pendingPersist ? false : writeData(applyPendingOps(loaded.data)).persisted;
    }
    enqueuePendingOp({ kind: 'attach_scope', scopeKey, deviceId: id, directoryScope });
    const merged = applyPendingOps(loaded.data);
    return writeData(merged).persisted;
  }

  function clearAccount(rawAccountScope: string): WolRegistryClearResult {
    const scope = rawAccountScope.trim();
    if (!scope) return { cleared: false, persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      enqueuePendingOp({ kind: 'clear_account', scopeKey });
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { cleared: true, persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      const wasCleared = hasPendingClear(scopeKey);
      clearPendingMutations();
      return { cleared: wasCleared, persisted: true };
    }
    const data = applyPendingOps(loaded.data);
    const alreadyCleared = hasPendingClear(scopeKey);
    const existed = scopeKey in data.accounts;
    if (!existed && !alreadyCleared) return { cleared: false, persisted: true };
    enqueuePendingOp({ kind: 'clear_account', scopeKey });
    const merged = applyPendingOps(loaded.data);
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
    const merged = applyPendingOps(loaded.data);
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
