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
import { createHash, randomUUID } from 'node:crypto';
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
  /**
   * Stable per-registration identifier generated on record creation and preserved across in-place
   * profile refreshes (NIC or `updatedAt` updates). Changes only when a device is deleted and
   * later re-registered so pending scoped operations survive normal refreshes while never applying
   * to a brand-new re-registered record.
   */
  registrationId?: string;
  /**
   * Per-scope grant instance tokens keyed by `directoryScope`. Minted whenever a `directoryScope`
   * is newly acquired by a record, preserved across in-place profile refreshes that inherit the
   * scope, and removed when the scope is pruned or evicted. Distinguishes an inherited scope grant
   * from a scope that was removed and later re-acquired on the same `registrationId`.
   */
  scopeVersions?: Record<string, string>;
  /**
   * Directory scopes currently pending re-verification because a `read_failed` omission could not
   * prove whether the on-disk scope grant predated or postdated the omission. Persisted on disk so
   * proxy restarts and sibling handles share the suspension while preserving the record and any
   * independent valid scopes; cleared for a scope once fresh profile data or scope confirmation
   * arrives for that same scope.
   */
  unverifiedDirectoryScopes?: string[];
  /**
   * Monotonic per-scope prune counter incremented whenever a `directoryScope` is stripped from
   * this record while the record survives via another scope. Allows deferred `attach_scope`
   * replays to detect whether another handle pruned `directoryScope` on the same `registrationId`
   * after the attach was queued.
   */
  scopePruneCounts?: Record<string, number>;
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

export function getVerifiedWolDirectoryScopes(record: WolStoredDeviceRecord): string[] | undefined {
  if (!record.directoryScopes || record.directoryScopes.length === 0) {
    return undefined;
  }
  if (!record.unverifiedDirectoryScopes || record.unverifiedDirectoryScopes.length === 0) {
    return [...record.directoryScopes];
  }
  const unverified = new Set(record.unverifiedDirectoryScopes);
  return record.directoryScopes.filter((s) => !unverified.has(s));
}

export function isWolRecordWakeable(record: WolStoredDeviceRecord | null | undefined): boolean {
  if (!record || record.interfaces.length === 0) return false;
  if (!record.directoryScopes || record.directoryScopes.length === 0) return true;
  const verified = getVerifiedWolDirectoryScopes(record);
  return Boolean(verified && verified.length > 0);
}

function normalizeScopeVersions(
  raw: unknown,
  directoryScopes?: readonly string[],
): Record<string, string> | undefined {
  if (!directoryScopes || directoryScopes.length === 0 || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set(directoryScopes);
  const out: Record<string, string> = {};
  let count = 0;
  for (const [scope, value] of Object.entries(raw as Record<string, unknown>)) {
    const normalizedScope = normalizeDirectoryScope(scope);
    if (!normalizedScope || !allowed.has(normalizedScope)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 128) continue;
    out[normalizedScope] = trimmed;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function normalizeUnverifiedDirectoryScopes(
  raw: unknown,
  directoryScopes?: readonly string[],
): string[] | undefined {
  if (!directoryScopes || directoryScopes.length === 0 || !Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set(directoryScopes);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeDirectoryScope(item);
    if (!normalized || !allowed.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeScopePruneCounts(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  let count = 0;
  for (const [scope, value] of Object.entries(raw as Record<string, unknown>)) {
    const normalizedScope = normalizeDirectoryScope(scope);
    if (!normalizedScope) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) continue;
    out[normalizedScope] = value;
    count += 1;
    if (count >= 64) break;
  }
  return count > 0 ? out : undefined;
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
      const scopeVersions = normalizeScopeVersions(rec.scopeVersions, directoryScopes);
      const unverifiedDirectoryScopes = normalizeUnverifiedDirectoryScopes(
        rec.unverifiedDirectoryScopes,
        directoryScopes,
      );
      const scopePruneCounts = normalizeScopePruneCounts(rec.scopePruneCounts);
      const registrationId =
        typeof rec.registrationId === 'string' && rec.registrationId.trim().length > 0 && rec.registrationId.trim().length <= 128
          ? rec.registrationId.trim()
          : undefined;
      devices[normalizedId] = {
        deviceId: normalizedId,
        interfaces,
        updatedAt,
        ...(directoryScopes ? { directoryScopes } : {}),
        ...(scopeVersions ? { scopeVersions } : {}),
        ...(unverifiedDirectoryScopes ? { unverifiedDirectoryScopes } : {}),
        ...(scopePruneCounts ? { scopePruneCounts } : {}),
        ...(registrationId ? { registrationId } : {}),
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
  // Append-only chronological log of unpersisted mutations with per-scope origin provenance
  // (`disk:<scopeToken>` vs. unique monotonic `opId`). Replaying strictly in arrival order (never
  // deleting earlier ops from the middle of the log) guarantees that:
  // - inter-op dependencies (e.g. attach temp -> prune official -> attach survivor -> prune temp)
  //   always preserve the exact healthy-disk outcome;
  // - pruning a scope introduced only by this handle's unpersisted op (`matchOrigin: opId`)
  //   cancels only that pending op and NEVER strips an independent scope written to disk later
  //   by another handle (`disk:<token>`);
  // - pruning a disk-origin scope (`disk:<token>`) strips the exact grant instance observed at
  //   prune time (still pruning scopes inherited across normal in-place refreshes) while NEVER
  //   stripping a scope that another handle removed and later re-acquired on the same
  //   `registrationId` (which mints a new `<token>`);
  // - enforcing the 16-scope cap only after all queued ops settle prevents invalidated pending
  //   attachments from evicting unrelated older scopes.
  type ScopeOrigin = `disk:${string}` | number;
  interface KnownRecordSnapshot {
    registrationId: string;
    scopes: ReadonlySet<string>;
    scopeVersions: Readonly<Record<string, string>>;
  }
  interface AdoptUntaggedTarget {
    deviceId: string;
    expectedFingerprint: string;
  }
  interface PruneScopeTarget {
    deviceId: string;
    matchOrigin: ScopeOrigin;
    deleteIfLastScope: boolean;
    expectedFingerprint?: string;
  }
  type PendingRegistryOp =
    | { kind: 'clear_account'; scopeKey: string }
    | { kind: 'remove_device'; scopeKey: string; deviceId: string }
    | {
      kind: 'attach_scope';
      opId: number;
      scopeToken: string;
      scopeKey: string;
      deviceId: string;
      directoryScope: string;
      expectedFingerprint?: string;
      expectedPruneCount?: number;
      expectedFileSignature?: string | null;
    }
    | {
      kind: 'adopt_untagged_targets';
      opId: number;
      scopeToken: string;
      scopeKey: string;
      directoryScope: string;
      targets: readonly AdoptUntaggedTarget[];
    }
    | { kind: 'prune_scope_targets'; scopeKey: string; directoryScope: string; targets: readonly PruneScopeTarget[] }
    | {
      kind: 'reconcile_scope';
      opId: number;
      scopeToken: string;
      scopeKey: string;
      directoryScope: string;
      registeredIds: ReadonlySet<string>;
      tagRegisteredMembers: boolean;
      /**
       * Pre-failure records observed by this handle before `read_failed`, or `null` if this handle
       * had never read disk cleanly.
       */
      knownRecords: ReadonlyMap<string, KnownRecordSnapshot> | null;
      /**
       * File `statSignature` captured when `statSync` succeeded before `readFileSync` failed, or
       * `null` when `statSync` itself failed.
       */
      observedFileSignature: string | null;
    };

  let nextPendingOpId = 1;
  const pendingOps: PendingRegistryOp[] = [];
  let pendingPersist = false;
  let lastPersistErrorCode: string | null = null;

  function recordVersionFingerprint(rec: WolStoredDeviceRecord): string {
    return rec.registrationId ?? '';
  }

  function diskScopeOrigin(token?: string): `disk:${string}` {
    return `disk:${token ?? ''}`;
  }

  function isDiskOrigin(origin: ScopeOrigin): boolean {
    return typeof origin === 'string';
  }

  function snapshotKnownRecords(scopeKey: string): ReadonlyMap<string, KnownRecordSnapshot> | null {
    if (!cachedData) return null;
    const bucket = cachedData.accounts[scopeKey];
    const map = new Map<string, KnownRecordSnapshot>();
    if (!bucket) return map;
    for (const [id, rec] of Object.entries(bucket)) {
      map.set(id, {
        registrationId: recordVersionFingerprint(rec),
        scopes: new Set(rec.directoryScopes ?? []),
        scopeVersions: rec.scopeVersions ? { ...rec.scopeVersions } : {},
      });
    }
    return map;
  }

  function knownRecordMapsEqual(
    a: ReadonlyMap<string, KnownRecordSnapshot> | null,
    b: ReadonlyMap<string, KnownRecordSnapshot> | null,
  ): boolean {
    if (a === b) return true;
    if (!a || !b || a.size !== b.size) return false;
    for (const [id, snapA] of a) {
      const snapB = b.get(id);
      if (!snapB || snapA.registrationId !== snapB.registrationId) return false;
      if (!setsEqual(snapA.scopes, snapB.scopes)) return false;
      for (const s of snapA.scopes) {
        if (snapA.scopeVersions[s] !== snapB.scopeVersions[s]) return false;
      }
    }
    return true;
  }

  type DiskLoadResult =
    | { status: 'missing'; data: WolRegistryFileData; fileSignature?: undefined }
    | { status: 'loaded'; data: WolRegistryFileData; fileSignature: string }
    | { status: 'read_failed'; errorCode: string; fileSignature?: string };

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
        && prev.expectedFingerprint === op.expectedFingerprint
        && prev.expectedPruneCount === op.expectedPruneCount
        && prev.expectedFileSignature === op.expectedFileSignature
      ) {
        return;
      }
      if (
        prev.kind === 'adopt_untagged_targets'
        && op.kind === 'adopt_untagged_targets'
        && prev.directoryScope === op.directoryScope
        && prev.targets.length === op.targets.length
        && prev.targets.every(
          (t, idx) =>
            t.deviceId === op.targets[idx]!.deviceId
            && t.expectedFingerprint === op.targets[idx]!.expectedFingerprint,
        )
      ) {
        return;
      }
      if (
        prev.kind === 'prune_scope_targets'
        && op.kind === 'prune_scope_targets'
        && prev.directoryScope === op.directoryScope
        && prev.targets.length === op.targets.length
        && prev.targets.every(
          (t, idx) =>
            t.deviceId === op.targets[idx]!.deviceId
            && t.matchOrigin === op.targets[idx]!.matchOrigin
            && t.deleteIfLastScope === op.targets[idx]!.deleteIfLastScope
            && t.expectedFingerprint === op.targets[idx]!.expectedFingerprint,
        )
      ) {
        return;
      }
      if (
        prev.kind === 'reconcile_scope'
        && op.kind === 'reconcile_scope'
        && prev.directoryScope === op.directoryScope
        && prev.tagRegisteredMembers === op.tagRegisteredMembers
        && prev.observedFileSignature === op.observedFileSignature
        && setsEqual(prev.registeredIds, op.registeredIds)
        && knownRecordMapsEqual(prev.knownRecords, op.knownRecords)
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

  interface ReplayedDeviceRecord {
    record: WolStoredDeviceRecord;
    scopes: Array<{ scope: string; origin: ScopeOrigin; token?: string; unverified?: boolean }>;
    pruneCounts: Record<string, number>;
  }

  function replayPendingOpsWithOrigins(
    data: WolRegistryFileData,
    options?: { enforceScopeCap?: boolean; diskFileSignature?: string },
  ): Record<string, Record<string, ReplayedDeviceRecord>> {
    const accounts: Record<string, Record<string, ReplayedDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
      const clonedBucket: Record<string, ReplayedDeviceRecord> = {};
      for (const [id, rec] of Object.entries(bucket)) {
        const unverifiedSet = rec.unverifiedDirectoryScopes
          ? new Set(rec.unverifiedDirectoryScopes)
          : undefined;
        clonedBucket[id] = {
          record: rec,
          scopes: rec.directoryScopes
            ? rec.directoryScopes.map((scope) => {
              const token = rec.scopeVersions?.[scope];
              const unverified = unverifiedSet?.has(scope) === true;
              return {
                scope,
                origin: diskScopeOrigin(token),
                ...(token ? { token } : {}),
                ...(unverified ? { unverified: true } : {}),
              };
            })
            : [],
          pruneCounts: rec.scopePruneCounts ? { ...rec.scopePruneCounts } : {},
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
        const entry = bucket[op.deviceId];
        if (!entry) continue;
        // Skip if another handle replaced the record on disk with a newer registration.
        if (
          op.expectedFingerprint !== undefined
          && recordVersionFingerprint(entry.record) !== op.expectedFingerprint
        ) {
          continue;
        }
        // Only attach `op.directoryScope` as verified when we can prove no newer prune of
        // `op.directoryScope` occurred on this record since enqueue:
        // - disk file signature is unchanged since enqueue (`expectedFileSignature`), OR
        // - we observed this exact `registrationId` AND `scopePruneCounts[directoryScope]` has
        //   not incremented since enqueue.
        const diskUnmodifiedSinceAttach =
          op.expectedFileSignature !== undefined
          && op.expectedFileSignature !== null
          && options?.diskFileSignature !== undefined
          && op.expectedFileSignature === options.diskFileSignature;
        const currentPruneCount = entry.pruneCounts[op.directoryScope] ?? 0;
        const verifiedNoNewerPrune =
          op.expectedFingerprint !== undefined
          && recordVersionFingerprint(entry.record) === op.expectedFingerprint
          && op.expectedPruneCount !== undefined
          && currentPruneCount === op.expectedPruneCount;
        if (!diskUnmodifiedSinceAttach && !verifiedNoNewerPrune) {
          continue;
        }
        // Preserve disk origin AND any `unverified` suspension if `op.directoryScope` is already
        // present: a queued `attach_scope` (such as a superseded `preserveExistingInterfaces`
        // reply queued during `read_failed`) cannot prove it arrived after another handle's
        // omission/isolation. Only a fresh non-superseded `upsertDeviceProfile` for the same scope
        // clears `unverifiedDirectoryScopes`.
        if (!entry.scopes.some((s) => s.scope === op.directoryScope)) {
          entry.scopes.push({ scope: op.directoryScope, origin: op.opId, token: op.scopeToken });
        }
        continue;
      }
      if (op.kind === 'adopt_untagged_targets') {
        for (const target of op.targets) {
          const entry = bucket[target.deviceId];
          if (
            !entry
            || entry.scopes.length > 0
            || recordVersionFingerprint(entry.record) !== target.expectedFingerprint
          ) {
            continue;
          }
          entry.scopes = [{ scope: op.directoryScope, origin: op.opId, token: op.scopeToken }];
        }
        continue;
      }
      if (op.kind === 'prune_scope_targets') {
        for (const target of op.targets) {
          const entry = bucket[target.deviceId];
          if (!entry) continue;
          if (
            target.expectedFingerprint !== undefined
            && recordVersionFingerprint(entry.record) !== target.expectedFingerprint
          ) {
            continue;
          }
          const idx = entry.scopes.findIndex(
            (s) => s.scope === op.directoryScope && s.origin === target.matchOrigin,
          );
          if (idx === -1) continue;
          const removed = entry.scopes[idx]!;
          entry.scopes.splice(idx, 1);
          if (entry.scopes.length === 0 && target.deleteIfLastScope) {
            delete bucket[target.deviceId];
          } else if (isDiskOrigin(removed.origin)) {
            entry.pruneCounts[op.directoryScope] = (entry.pruneCounts[op.directoryScope] ?? 0) + 1;
          }
        }
        if (Object.keys(bucket).length === 0) {
          delete accounts[op.scopeKey];
        }
        continue;
      }
      // `reconcile_scope` (queued only when disk could not be read):
      // 1. Persisted disk pruning happens ONLY when we can prove the scope grant predated the
      //    omission:
      //    - `observedFileSignature === diskFileSignature` (works for both warm-cache and
      //      cold-start `readFileSync` failures when zero writes occurred since the failure), OR
      //    - `knownRecords` matched BOTH `registrationId` AND `scopeVersions[directoryScope]`.
      // 2. For ANY disk-origin scope whose ordering relative to the omission cannot be proven
      //    (cold-start `statSync EIO`, file signature changed, unseen device, OR a changed
      //    `registrationId` / `scopeVersion` that proves only "written after cache" rather than
      //    "written after omission"): preserve the record and all scopes on disk while persisting
      //    `unverified: true` on `op.directoryScope` (`unverifiedDirectoryScopes`). That suspends
      //    wakeability for `op.directoryScope` across proxy restarts and sibling handles until
      //    fresh profile data arrives for `op.directoryScope`, while keeping independent valid
      //    scopes (e.g. `relay:other`) immediately usable.
      // 3. Unpersisted scopes added earlier by this handle during the same outage
      //    (`typeof origin === 'number'`) are always undone if omitted.
      const diskUnmodifiedSinceReadFailure =
        op.observedFileSignature !== null
        && options?.diskFileSignature !== undefined
        && op.observedFileSignature === options.diskFileSignature;
      for (const [id, entry] of Object.entries(bucket)) {
        const known = op.knownRecords?.get(id);
        const verifiedKnown =
          known !== undefined && recordVersionFingerprint(entry.record) === known.registrationId;
        if (op.registeredIds.has(id)) {
          if (
            op.tagRegisteredMembers
            && entry.scopes.length === 0
            && (verifiedKnown || diskUnmodifiedSinceReadFailure)
          ) {
            entry.scopes = [{ scope: op.directoryScope, origin: op.opId, token: op.scopeToken }];
          }
          continue;
        }
        let changed = false;
        let strippedVerified = false;
        let strippedDiskScope = false;
        const nextScopes: Array<{ scope: string; origin: ScopeOrigin; token?: string; unverified?: boolean }> = [];
        for (const s of entry.scopes) {
          if (s.scope !== op.directoryScope) {
            nextScopes.push(s);
            continue;
          }
          if (typeof s.origin === 'number') {
            changed = true;
            if (verifiedKnown || diskUnmodifiedSinceReadFailure) {
              strippedVerified = true;
            }
            continue;
          }
          if (
            diskUnmodifiedSinceReadFailure
            || (
              verifiedKnown
              && known.scopes.has(op.directoryScope)
              && s.origin === diskScopeOrigin(known.scopeVersions[op.directoryScope])
            )
          ) {
            changed = true;
            strippedVerified = true;
            strippedDiskScope = true;
            continue;
          }
          // Order relative to omission cannot be proven: preserve record on disk and persist
          // `unverified: true` on `op.directoryScope` across handles and restarts until refreshed.
          nextScopes.push({ ...s, unverified: true });
          changed = true;
        }
        if (!changed) continue;
        entry.scopes = nextScopes;
        if (entry.scopes.length === 0 && strippedVerified) {
          delete bucket[id];
        } else if (strippedDiskScope) {
          entry.pruneCounts[op.directoryScope] = (entry.pruneCounts[op.directoryScope] ?? 0) + 1;
        }
      }
      if (Object.keys(bucket).length === 0) {
        delete accounts[op.scopeKey];
      }
    }

    if (options?.enforceScopeCap !== false) {
      for (const bucket of Object.values(accounts)) {
        for (const entry of Object.values(bucket)) {
          if (entry.scopes.length > MAX_DIRECTORY_SCOPES_PER_DEVICE) {
            entry.scopes = entry.scopes.slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
          }
        }
      }
    }
    return accounts;
  }

  function applyPendingOps(
    data: WolRegistryFileData,
    options?: { enforceScopeCap?: boolean; diskFileSignature?: string },
  ): WolRegistryFileData {
    if (pendingOps.length === 0) {
      return data;
    }
    const replayed = replayPendingOpsWithOrigins(data, options);
    const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
    for (const [scopeKey, bucket] of Object.entries(replayed)) {
      const materialized: Record<string, WolStoredDeviceRecord> = {};
      for (const [id, entry] of Object.entries(bucket)) {
        const nextScopes = entry.scopes.length > 0 ? entry.scopes.map((s) => s.scope) : undefined;
        let nextScopeVersions: Record<string, string> | undefined;
        let nextUnverifiedScopes: string[] | undefined;
        if (nextScopes) {
          const versions: Record<string, string> = {};
          const unverified: string[] = [];
          let versionCount = 0;
          for (const s of entry.scopes) {
            if (s.token) {
              versions[s.scope] = s.token;
              versionCount += 1;
            }
            if (s.unverified) {
              unverified.push(s.scope);
            }
          }
          if (versionCount > 0) {
            nextScopeVersions = versions;
          }
          if (unverified.length > 0) {
            nextUnverifiedScopes = unverified;
          }
        }
        const nextPruneCounts = Object.keys(entry.pruneCounts).length > 0
          ? { ...entry.pruneCounts }
          : undefined;
        materialized[id] = {
          deviceId: entry.record.deviceId,
          interfaces: entry.record.interfaces,
          updatedAt: entry.record.updatedAt,
          ...(nextScopes ? { directoryScopes: nextScopes } : {}),
          ...(nextScopeVersions ? { scopeVersions: nextScopeVersions } : {}),
          ...(nextUnverifiedScopes ? { unverifiedDirectoryScopes: nextUnverifiedScopes } : {}),
          ...(nextPruneCounts ? { scopePruneCounts: nextPruneCounts } : {}),
          ...(entry.record.registrationId ? { registrationId: entry.record.registrationId } : {}),
        };
      }
      accounts[scopeKey] = materialized;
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
      return { status: 'loaded', data: cachedData, fileSignature: signature };
    }
    try {
      const raw = fsOps.readFileSync(targetPath, 'utf8');
      const parsed = normalizeRegistryData(JSON.parse(raw));
      cachedFileSignature = signature;
      cachedData = parsed;
      return { status: 'loaded', data: parsed, fileSignature: signature };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        cachedFileSignature = null;
        cachedData = null;
        return { status: 'missing', data: { version: 1, accounts: {} } };
      }
      const errorCode = code ?? 'READ_ERROR';
      log.warn('failed to read wol registry', { code: errorCode });
      return { status: 'read_failed', errorCode, fileSignature: signature };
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
        const cachedRec = cachedData?.accounts[scopeKey]?.[id];
        enqueuePendingOp({
          kind: 'attach_scope',
          opId: nextPendingOpId++,
          scopeToken: randomUUID(),
          scopeKey,
          deviceId: id,
          directoryScope,
          ...(cachedRec ? { expectedFingerprint: recordVersionFingerprint(cachedRec) } : {}),
          ...(cachedRec ? { expectedPruneCount: cachedRec.scopePruneCounts?.[directoryScope] ?? 0 } : {}),
          expectedFileSignature: loaded.fileSignature ?? cachedFileSignature,
        });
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
      const uncappedExisting = applyPendingOps(loaded.data, {
        enforceScopeCap: false,
        diskFileSignature: loaded.fileSignature,
      }).accounts[scopeKey]?.[id];
      if (uncappedExisting) {
        if (!directoryScope || uncappedExisting.directoryScopes?.includes(directoryScope)) {
          if (!pendingPersist) {
            return { outcome: 'preserved', persisted: true, interfacesPersisted: false };
          }
          const res = writeData(applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }));
          return {
            outcome: 'preserved',
            persisted: res.persisted,
            interfacesPersisted: false,
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          };
        }
        enqueuePendingOp({
          kind: 'attach_scope',
          opId: nextPendingOpId++,
          scopeToken: randomUUID(),
          scopeKey,
          deviceId: id,
          directoryScope,
          expectedFingerprint: recordVersionFingerprint(uncappedExisting),
          expectedPruneCount: uncappedExisting.scopePruneCounts?.[directoryScope] ?? 0,
          expectedFileSignature: loaded.fileSignature,
        });
        const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
        const res = writeData(merged);
        return {
          outcome: 'preserved',
          persisted: res.persisted,
          interfacesPersisted: false,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        };
      }
    }

    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const bucket = data.accounts[scopeKey] ?? {};
    const existing = bucket[id];
    const existingScopes = existing?.directoryScopes;
    let nextDirectoryScopes: string[] | undefined = existingScopes
      ? [...existingScopes]
      : undefined;
    if (directoryScope) {
      if (!nextDirectoryScopes) {
        nextDirectoryScopes = [directoryScope];
      } else if (!nextDirectoryScopes.includes(directoryScope)) {
        nextDirectoryScopes = [...nextDirectoryScopes, directoryScope].slice(-MAX_DIRECTORY_SCOPES_PER_DEVICE);
      }
    }

    // Carry forward `unverifiedDirectoryScopes` for scopes still present EXCEPT `directoryScope`,
    // which is freshly confirmed by this same-scope profile update.
    let nextUnverifiedDirectoryScopes: string[] | undefined;
    if (existing?.unverifiedDirectoryScopes && nextDirectoryScopes && nextDirectoryScopes.length > 0) {
      const nextScopeSet = new Set(nextDirectoryScopes);
      const remaining = existing.unverifiedDirectoryScopes.filter(
        (s) => nextScopeSet.has(s) && s !== directoryScope,
      );
      if (remaining.length > 0) {
        nextUnverifiedDirectoryScopes = remaining;
      }
    }

    // Avoid redundant disk writes when interfaces, covering directory scopes, and verification
    // status are identical and recently saved (< 5 min), unless a previous persistence failure
    // left pending tombstones.
    if (
      !pendingPersist
      && existing
      && directoryScopesEqual(existing.directoryScopes, nextDirectoryScopes)
      && directoryScopesEqual(existing.unverifiedDirectoryScopes, nextUnverifiedDirectoryScopes)
      && interfacesEqual(existing.interfaces, interfaces)
      && updatedAt - existing.updatedAt < 300_000
    ) {
      return { outcome: 'unchanged', persisted: true, interfacesPersisted: true };
    }

    // Preserve `existing.registrationId` across in-place profile refreshes (NIC or `updatedAt`
    // updates) while minting a fresh registrationId only when creating a brand-new registration.
    const nextRegistrationId = existing ? existing.registrationId : randomUUID();
    // Preserve per-scope tokens for inherited scopes while minting a fresh token ONLY when a scope
    // is newly acquired (including when a previously pruned scope is re-acquired on the same
    // registrationId).
    let nextScopeVersions: Record<string, string> | undefined;
    if (nextDirectoryScopes && nextDirectoryScopes.length > 0) {
      const existingScopeSet = new Set(existingScopes ?? []);
      const versions: Record<string, string> = {};
      let versionCount = 0;
      for (const s of nextDirectoryScopes) {
        if (existingScopeSet.has(s)) {
          const inherited = existing?.scopeVersions?.[s];
          if (inherited) {
            versions[s] = inherited;
            versionCount += 1;
          }
        } else {
          versions[s] = randomUUID();
          versionCount += 1;
        }
      }
      if (versionCount > 0) {
        nextScopeVersions = versions;
      }
    }
    const nextScopePruneCounts = existing?.scopePruneCounts
      ? { ...existing.scopePruneCounts }
      : undefined;
    const nextBucket: Record<string, WolStoredDeviceRecord> = {
      ...bucket,
      [id]: {
        deviceId: id,
        interfaces,
        updatedAt,
        ...(nextDirectoryScopes ? { directoryScopes: nextDirectoryScopes } : {}),
        ...(nextScopeVersions ? { scopeVersions: nextScopeVersions } : {}),
        ...(nextUnverifiedDirectoryScopes ? { unverifiedDirectoryScopes: nextUnverifiedDirectoryScopes } : {}),
        ...(nextScopePruneCounts ? { scopePruneCounts: nextScopePruneCounts } : {}),
        ...(nextRegistrationId ? { registrationId: nextRegistrationId } : {}),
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
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const record = data.accounts[hashWolAccountScope(scope)]?.[id];
    if (!record) return null;
    return {
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
      ...(record.directoryScopes ? { directoryScopes: [...record.directoryScopes] } : {}),
      ...(record.unverifiedDirectoryScopes
        ? { unverifiedDirectoryScopes: [...record.unverifiedDirectoryScopes] }
        : {}),
    };
  }

  function listAccountDevices(rawAccountScope: string): WolStoredDeviceRecord[] {
    const scope = rawAccountScope.trim();
    if (!scope) return [];
    const loaded = loadDiskState();
    if (loaded.status !== 'loaded') return [];
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const bucket = data.accounts[hashWolAccountScope(scope)];
    if (!bucket) return [];
    return Object.values(bucket).map((record) => ({
      deviceId: record.deviceId,
      interfaces: record.interfaces.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
      ...(record.directoryScopes ? { directoryScopes: [...record.directoryScopes] } : {}),
      ...(record.unverifiedDirectoryScopes
        ? { unverifiedDirectoryScopes: [...record.unverifiedDirectoryScopes] }
        : {}),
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
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const bucket = data.accounts[scopeKey];
    const alreadyTombstoned = hasPendingRemove(scopeKey, id);
    const existed = Boolean(bucket && id in bucket);
    if (!existed && !alreadyTombstoned) {
      return { removed: false, persisted: true };
    }
    // Block this device immediately in-process BEFORE touching disk so write/rename failures
    // can never allow subsequent probes or wakes in this process to read the revoked record.
    enqueuePendingOp({ kind: 'remove_device', scopeKey, deviceId: id });
    const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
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
        opId: nextPendingOpId++,
        scopeToken: randomUUID(),
        scopeKey,
        directoryScope,
        registeredIds: new Set(registeredDeviceIds),
        tagRegisteredMembers: tagMembers,
        knownRecords: snapshotKnownRecords(scopeKey),
        observedFileSignature: loaded.fileSignature ?? null,
      });
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removedIds: [], persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      clearPendingMutations();
      return { removedIds: [], persisted: true };
    }
    // Inspect the uncapped origin-tracked replay so (a) scopes temporarily pushed past 16 by an
    // unpersisted attachment are still seen and pruned, and (b) each prune target binds strictly
    // to the exact origin (`disk:<token>` vs. a specific pending `opId`) instead of deleting
    // earlier ops out of the log or accidentally stripping a scope later re-acquired by another
    // handle.
    const uncapped = replayPendingOpsWithOrigins(loaded.data, {
      enforceScopeCap: false,
      diskFileSignature: loaded.fileSignature,
    });
    const bucket = uncapped[scopeKey];
    const removedIds: string[] = [];
    const prunedScopeIds: string[] = [];
    const adoptTargets: AdoptUntaggedTarget[] = [];
    const pruneTargets: PruneScopeTarget[] = [];
    const handledOriginKeys = new Set<string>();
    for (const op of pendingOps) {
      if (op.kind === 'prune_scope_targets' && op.scopeKey === scopeKey && op.directoryScope === directoryScope) {
        for (const t of op.targets) {
          handledOriginKeys.add(`${t.deviceId}\0${String(t.matchOrigin)}`);
        }
      }
    }
    if (bucket) {
      for (const [id, entry] of Object.entries(bucket)) {
        if (registeredDeviceIds.has(id)) {
          if (tagMembers && entry.scopes.length === 0) {
            adoptTargets.push({
              deviceId: id,
              expectedFingerprint: recordVersionFingerprint(entry.record),
            });
          }
          continue;
        }
        // Preserve records outside this directory's coverage scope as well as legacy / unknown-source
        // records (`scopes.length === 0`); explicit revocations use `removeDevice`.
        const matched = entry.scopes.find((s) => s.scope === directoryScope);
        if (!matched) continue;
        prunedScopeIds.push(id);
        if (entry.scopes.length === 1) {
          removedIds.push(id);
        }
        pruneTargets.push({
          deviceId: id,
          matchOrigin: matched.origin,
          deleteIfLastScope: isDiskOrigin(matched.origin) || entry.scopes.length === 1,
          expectedFingerprint: recordVersionFingerprint(entry.record),
        });
        handledOriginKeys.add(`${id}\0${String(matched.origin)}`);
      }
    }

    // For devices currently absent from `bucket` (e.g. deleted by another handle) that still have
    // an earlier unpruned `attach_scope` or `adopt_untagged_targets` op in `pendingOps` for THIS
    // account & `directoryScope`, append an origin-pinned undo target (`deleteIfLastScope: false`)
    // without removing the earlier op from the log. On recovery, that exact pending op is undone
    // without affecting a later independent disk scope or a brand-new untagged record.
    for (const op of pendingOps) {
      if (
        op.kind === 'attach_scope'
        && op.scopeKey === scopeKey
        && op.directoryScope === directoryScope
        && !registeredDeviceIds.has(op.deviceId)
      ) {
        const key = `${op.deviceId}\0${op.opId}`;
        if (!handledOriginKeys.has(key)) {
          pruneTargets.push({
            deviceId: op.deviceId,
            matchOrigin: op.opId,
            deleteIfLastScope: false,
            ...(op.expectedFingerprint !== undefined ? { expectedFingerprint: op.expectedFingerprint } : {}),
          });
          handledOriginKeys.add(key);
        }
      } else if (
        op.kind === 'adopt_untagged_targets'
        && op.scopeKey === scopeKey
        && op.directoryScope === directoryScope
      ) {
        for (const target of op.targets) {
          if (registeredDeviceIds.has(target.deviceId)) continue;
          const key = `${target.deviceId}\0${op.opId}`;
          if (!handledOriginKeys.has(key)) {
            pruneTargets.push({
              deviceId: target.deviceId,
              matchOrigin: op.opId,
              deleteIfLastScope: false,
              expectedFingerprint: target.expectedFingerprint,
            });
            handledOriginKeys.add(key);
          }
        }
      }
    }

    if (pruneTargets.length === 0 && adoptTargets.length === 0) {
      if (!pendingPersist) return { removedIds, prunedScopeIds, persisted: true };
      const persist = writeData(applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }));
      return {
        removedIds,
        prunedScopeIds,
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    if (adoptTargets.length > 0) {
      enqueuePendingOp({
        kind: 'adopt_untagged_targets',
        opId: nextPendingOpId++,
        scopeToken: randomUUID(),
        scopeKey,
        directoryScope,
        targets: adoptTargets,
      });
    }
    if (pruneTargets.length > 0) {
      enqueuePendingOp({
        kind: 'prune_scope_targets',
        scopeKey,
        directoryScope,
        targets: pruneTargets,
      });
    }
    const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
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
        const cachedRec = cachedData?.accounts[scopeKey]?.[id];
        enqueuePendingOp({
          kind: 'attach_scope',
          opId: nextPendingOpId++,
          scopeToken: randomUUID(),
          scopeKey,
          deviceId: id,
          directoryScope,
          ...(cachedRec ? { expectedFingerprint: recordVersionFingerprint(cachedRec) } : {}),
          ...(cachedRec ? { expectedPruneCount: cachedRec.scopePruneCounts?.[directoryScope] ?? 0 } : {}),
          expectedFileSignature: loaded.fileSignature ?? cachedFileSignature,
        });
        pendingPersist = true;
        lastPersistErrorCode = loaded.errorCode;
      }
      return false;
    }
    const uncappedExisting = applyPendingOps(loaded.data, {
      enforceScopeCap: false,
      diskFileSignature: loaded.fileSignature,
    }).accounts[scopeKey]?.[id];
    if (!uncappedExisting) return false;
    if (uncappedExisting.directoryScopes?.includes(directoryScope)) {
      return !pendingPersist
        ? false
        : writeData(applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature })).persisted;
    }
    enqueuePendingOp({
      kind: 'attach_scope',
      opId: nextPendingOpId++,
      scopeToken: randomUUID(),
      scopeKey,
      deviceId: id,
      directoryScope,
      expectedFingerprint: recordVersionFingerprint(uncappedExisting),
      expectedPruneCount: uncappedExisting.scopePruneCounts?.[directoryScope] ?? 0,
      expectedFileSignature: loaded.fileSignature,
    });
    const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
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
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const alreadyCleared = hasPendingClear(scopeKey);
    const existed = scopeKey in data.accounts;
    if (!existed && !alreadyCleared) return { cleared: false, persisted: true };
    enqueuePendingOp({ kind: 'clear_account', scopeKey });
    const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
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
    const merged = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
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
