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
   * Per-scope hash-chained prune tokens (newest 64 pruned scopes on this surviving record).
   * Advancing only the stripped scope's token (`H(prev : opPruneToken)`) prevents an independent
   * handle pruning scope X from invalidating another handle's valid deferred `attach_scope(Y)`,
   * while preventing cross-handle collisions and stale replay restoration.
   */
  scopePruneTokens?: Record<string, string>;
  /**
   * Hash-chained overflow floor folded whenever an older entry is evicted past the 64-entry cap
   * of `scopePruneTokens`. Keeps per-record state O(1) while ensuring evicted historical scopes
   * still fail closed on stale replays.
   */
  scopePruneOverflowToken?: string;
}

interface WolDeletedDevicePruneState {
  scopePruneTokens?: Record<string, string>;
  scopePruneOverflowToken?: string;
}

interface WolRegistryFileData {
  version: 1;
  accounts: Record<string, Record<string, WolStoredDeviceRecord>>;
  /**
   * Per-account, per-device prune tokens retained after a device record is deleted (when its last
   * scope is pruned or explicitly removed). Carries zero NIC/MAC/IP data and is inherited back
   * onto any subsequent re-registration so stale first-time RPCs from the pruned scope cannot
   * resurrect deleted records or overwrite newer re-registrations.
   */
  deletedDevices?: Record<string, Record<string, WolDeletedDevicePruneState>>;
  /**
   * Per-account hash-chained overflow floor folded whenever an entry is evicted past the 128-entry
   * cap of `deletedDevices[scopeKey]`. Ensures a stale first-time RPC whose target's deletion
   * record was evicted still fails closed (`stale`) instead of reverting to an empty prune token.
   */
  deletedDevicesOverflowTokens?: Record<string, string>;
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

export interface WolDeviceScopeVersion {
  /** Whether disk or warm cache could be inspected cleanly at capture time. */
  readable: boolean;
  /** `recordVersionFingerprint(record)` at capture time, or `null` if the record was absent. */
  registrationId: string | null;
  /** Whether `directoryScope` was already present on the record at capture time (always true when unscoped). */
  scopePresent: boolean;
  /** Directory scope for which `scopePruneToken` and `scopeUnverified` were captured (even for partial snapshots). */
  directoryScope?: string;
  /** Effective prune token for `directoryScope` at capture time (`''` if never pruned / absent). */
  scopePruneToken: string;
  /** Whether `directoryScope` was already marked unverified on the record at capture time. */
  scopeUnverified: boolean;
}

export interface WolRegistryUpsertResult extends WolRegistryPersistResult {
  outcome: 'created' | 'updated' | 'unchanged' | 'preserved' | 'stale' | 'read_failed' | 'write_failed' | 'invalid';
  /** True only when `rawInterfaces` is confirmed on disk (created, updated, or already identical). */
  interfacesPersisted: boolean;
  /** Surviving/created record's `registrationId` fingerprint when persisted or unchanged. */
  registrationId?: string;
}

const REGISTRY_FILE_NAME = 'device-link-wol-registry.json';
const MAX_DEVICES_PER_ACCOUNT = 128;
const MAX_DIRECTORY_SCOPES_PER_DEVICE = 16;
const MAX_SCOPE_PRUNE_TOKENS_PER_DEVICE = 64;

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
      const { scopePruneTokens, scopePruneOverflowToken } = normalizeScopePruneState(
        rec.scopePruneTokens,
        rec.scopePruneOverflowToken,
      );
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
        ...(scopePruneTokens ? { scopePruneTokens } : {}),
        ...(scopePruneOverflowToken ? { scopePruneOverflowToken } : {}),
        ...(registrationId ? { registrationId } : {}),
      };
      count += 1;
    }
    if (count > 0) {
      accounts[scopeKey] = devices;
    }
  }
  const rawOverflowMap: Record<string, string> = {};
  if (
    root.deletedDevicesOverflowTokens
    && typeof root.deletedDevicesOverflowTokens === 'object'
    && !Array.isArray(root.deletedDevicesOverflowTokens)
  ) {
    for (const [scopeKey, value] of Object.entries(root.deletedDevicesOverflowTokens as Record<string, unknown>)) {
      if (!scopeKey || typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 128) continue;
      rawOverflowMap[scopeKey] = trimmed;
    }
  }
  const deletedDevicesMap: Record<string, Record<string, WolDeletedDevicePruneState>> = {};
  if (root.deletedDevices && typeof root.deletedDevices === 'object' && !Array.isArray(root.deletedDevices)) {
    for (const [scopeKey, rawBucket] of Object.entries(root.deletedDevices as Record<string, unknown>)) {
      if (!scopeKey || !rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) {
        continue;
      }
      const entries: Array<[string, WolDeletedDevicePruneState]> = [];
      for (const [deviceId, rawState] of Object.entries(rawBucket as Record<string, unknown>)) {
        const normalizedId = deviceId.trim();
        if (!normalizedId || normalizedId.length > 256 || !rawState || typeof rawState !== 'object') {
          continue;
        }
        const st = rawState as Record<string, unknown>;
        const { scopePruneTokens, scopePruneOverflowToken } = normalizeScopePruneState(
          st.scopePruneTokens,
          st.scopePruneOverflowToken,
        );
        if (!scopePruneTokens && !scopePruneOverflowToken) continue;
        entries.push([
          normalizedId,
          {
            ...(scopePruneTokens ? { scopePruneTokens } : {}),
            ...(scopePruneOverflowToken ? { scopePruneOverflowToken } : {}),
          },
        ]);
      }
      if (entries.length > 0) {
        if (entries.length > MAX_DEVICES_PER_ACCOUNT) {
          const excess = entries.length - MAX_DEVICES_PER_ACCOUNT;
          let accOverflow = rawOverflowMap[scopeKey] ?? '';
          for (let i = 0; i < excess; i += 1) {
            accOverflow = foldDeletedDeviceIntoAccountOverflow(accOverflow, entries[i]![0], entries[i]![1]);
          }
          if (accOverflow) {
            rawOverflowMap[scopeKey] = accOverflow;
          }
        }
        const trimmed = entries.slice(-MAX_DEVICES_PER_ACCOUNT);
        const bucket: Record<string, WolDeletedDevicePruneState> = {};
        for (const [id, state] of trimmed) {
          bucket[id] = state;
        }
        deletedDevicesMap[scopeKey] = bucket;
      }
    }
  }
  // Enforce the exact same newest-128 per-account live device cap on read as on write, preserving
  // any evicted record's prune/revocation tokens in `deletedDevices` (and folding on overflow).
  for (const [scopeKey, bucket] of Object.entries(accounts)) {
    enforceAccountDeviceCap(bucket, deletedDevicesMap, rawOverflowMap, scopeKey);
  }
  return {
    version: 1,
    accounts,
    ...(Object.keys(deletedDevicesMap).length > 0 ? { deletedDevices: deletedDevicesMap } : {}),
    ...(Object.keys(rawOverflowMap).length > 0 ? { deletedDevicesOverflowTokens: rawOverflowMap } : {}),
  };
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

function advanceScopePruneToken(previousToken: string, opPruneToken: string): string {
  return createHash('sha256')
    .update(`${previousToken}:${opPruneToken}`)
    .digest('hex')
    .slice(0, 32);
}

function getEffectiveScopePruneToken(
  pruneTokens: Record<string, string> | undefined,
  overflowToken: string | undefined,
  directoryScope: string,
): string {
  return pruneTokens?.[directoryScope] ?? overflowToken ?? '';
}

function recordScopePruneToken(
  pruneTokens: Record<string, string>,
  overflowToken: string,
  directoryScope: string,
  opPruneToken: string,
): string {
  const prev = getEffectiveScopePruneToken(pruneTokens, overflowToken, directoryScope);
  const next = advanceScopePruneToken(prev, opPruneToken);
  // Move `directoryScope` to the newest (tail) slot before enforcing the 64-entry cap.
  delete pruneTokens[directoryScope];
  pruneTokens[directoryScope] = next;
  let nextOverflow = overflowToken;
  const keys = Object.keys(pruneTokens);
  if (keys.length > MAX_SCOPE_PRUNE_TOKENS_PER_DEVICE) {
    const excess = keys.length - MAX_SCOPE_PRUNE_TOKENS_PER_DEVICE;
    for (let i = 0; i < excess; i += 1) {
      const evictedKey = keys[i]!;
      const evictedVal = pruneTokens[evictedKey]!;
      delete pruneTokens[evictedKey];
      nextOverflow = advanceScopePruneToken(nextOverflow, evictedVal);
    }
  }
  return nextOverflow;
}

function normalizeScopePruneState(
  rawTokens: unknown,
  rawOverflow: unknown,
): { scopePruneTokens?: Record<string, string>; scopePruneOverflowToken?: string } {
  let overflowToken =
    typeof rawOverflow === 'string' && rawOverflow.trim().length > 0 && rawOverflow.trim().length <= 128
      ? rawOverflow.trim()
      : '';
  const entries: Array<[string, string]> = [];
  if (rawTokens && typeof rawTokens === 'object' && !Array.isArray(rawTokens)) {
    for (const [scope, value] of Object.entries(rawTokens as Record<string, unknown>)) {
      const normalizedScope = normalizeDirectoryScope(scope);
      if (!normalizedScope) continue;
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 128) continue;
      entries.push([normalizedScope, trimmed]);
    }
  }
  const tokens: Record<string, string> = {};
  if (entries.length > MAX_SCOPE_PRUNE_TOKENS_PER_DEVICE) {
    const excess = entries.length - MAX_SCOPE_PRUNE_TOKENS_PER_DEVICE;
    for (let i = 0; i < excess; i += 1) {
      overflowToken = advanceScopePruneToken(overflowToken, entries[i]![1]);
    }
    for (let i = excess; i < entries.length; i += 1) {
      tokens[entries[i]![0]] = entries[i]![1];
    }
  } else {
    for (const [scope, token] of entries) {
      tokens[scope] = token;
    }
  }
  return {
    ...(Object.keys(tokens).length > 0 ? { scopePruneTokens: tokens } : {}),
    ...(overflowToken ? { scopePruneOverflowToken: overflowToken } : {}),
  };
}

function hashWolDeletedDeviceKey(deviceId: string): string {
  return createHash('sha256').update(deviceId.trim()).digest('hex').slice(0, 24);
}

function foldDeletedDeviceIntoAccountOverflow(
  previousOverflow: string,
  deviceKey: string,
  state: WolDeletedDevicePruneState,
): string {
  const tokenSummary = state.scopePruneTokens
    ? Object.entries(state.scopePruneTokens).map(([s, t]) => `${s}=${t}`).join(',')
    : '';
  return advanceScopePruneToken(
    previousOverflow,
    `${deviceKey}|${state.scopePruneOverflowToken ?? ''}|${tokenSummary}`,
  );
}

function saveDeletedDevicePruneState(
  deletedDevices: Record<string, Record<string, WolDeletedDevicePruneState>>,
  deletedDevicesOverflowTokens: Record<string, string>,
  scopeKey: string,
  deviceId: string,
  state: WolDeletedDevicePruneState,
): void {
  if (!state.scopePruneTokens && !state.scopePruneOverflowToken) return;
  const deviceKey = hashWolDeletedDeviceKey(deviceId);
  const bucket = deletedDevices[scopeKey] ?? (deletedDevices[scopeKey] = {});
  delete bucket[deviceKey];
  bucket[deviceKey] = state;
  const keys = Object.keys(bucket);
  if (keys.length > MAX_DEVICES_PER_ACCOUNT) {
    const excess = keys.length - MAX_DEVICES_PER_ACCOUNT;
    let accOverflow = deletedDevicesOverflowTokens[scopeKey] ?? '';
    for (let i = 0; i < excess; i += 1) {
      const evictedKey = keys[i]!;
      const evictedState = bucket[evictedKey]!;
      delete bucket[evictedKey];
      accOverflow = foldDeletedDeviceIntoAccountOverflow(accOverflow, evictedKey, evictedState);
    }
    if (accOverflow) {
      deletedDevicesOverflowTokens[scopeKey] = accOverflow;
    }
  }
}

function enforceAccountDeviceCap(
  bucket: Record<string, WolStoredDeviceRecord>,
  deletedDevices: Record<string, Record<string, WolDeletedDevicePruneState>>,
  deletedDevicesOverflowTokens: Record<string, string>,
  scopeKey: string,
): void {
  const keys = Object.keys(bucket);
  if (keys.length <= MAX_DEVICES_PER_ACCOUNT) return;
  const excess = keys.length - MAX_DEVICES_PER_ACCOUNT;
  for (let i = 0; i < excess; i += 1) {
    const evictedId = keys[i]!;
    const evictedRec = bucket[evictedId]!;
    delete bucket[evictedId];
    if (evictedRec.scopePruneTokens || evictedRec.scopePruneOverflowToken) {
      saveDeletedDevicePruneState(deletedDevices, deletedDevicesOverflowTokens, scopeKey, evictedId, {
        ...(evictedRec.scopePruneTokens ? { scopePruneTokens: { ...evictedRec.scopePruneTokens } } : {}),
        ...(evictedRec.scopePruneOverflowToken ? { scopePruneOverflowToken: evictedRec.scopePruneOverflowToken } : {}),
      });
    }
  }
}

interface SharedPendingRevocation {
  /**
   * Single canonical hash-chained token advanced on every unpersisted explicit revocation of
   * `(resolvedPath, scopeKey, deviceId)` across ALL handles in this process. Applying this single
   * canonical token identically on read, version capture, write validation, and flush takeover
   * guarantees order-independent equivalence regardless of which handle flushes to disk.
   */
  canonicalToken: string;
  owners: Map<symbol, (scopeKey: string, deviceId: string) => void>;
}

interface PathPendingRevocationSnapshot {
  scopeKey: string;
  deviceId: string;
  canonicalToken: string;
  owners: Array<[symbol, (scopeKey: string, deviceId: string) => void]>;
}

// Process-wide canonical overlay of unpersisted `remove_device` revocations keyed by resolved
// registry file path -> `scopeKey` -> `deviceId` -> `SharedPendingRevocation`.
const pendingRevocationsByPath = new Map<
  string,
  Map<string, Map<string, SharedPendingRevocation>>
>();

function registerPathPendingRevocation(
  resolvedPath: string,
  scopeKey: string,
  deviceId: string,
  ownerToken: symbol,
  pruneToken: string,
  onConsumed: (scopeKey: string, deviceId: string) => void,
): void {
  let byScope = pendingRevocationsByPath.get(resolvedPath);
  if (!byScope) {
    byScope = new Map();
    pendingRevocationsByPath.set(resolvedPath, byScope);
  }
  let byDevice = byScope.get(scopeKey);
  if (!byDevice) {
    byDevice = new Map();
    byScope.set(scopeKey, byDevice);
  }
  const existing = byDevice.get(deviceId);
  if (existing) {
    existing.canonicalToken = advanceScopePruneToken(existing.canonicalToken, pruneToken);
    existing.owners.set(ownerToken, onConsumed);
  } else {
    const owners = new Map<symbol, (scopeKey: string, deviceId: string) => void>();
    owners.set(ownerToken, onConsumed);
    byDevice.set(deviceId, {
      canonicalToken: advanceScopePruneToken('', pruneToken),
      owners,
    });
  }
}

function hasPathPendingRevocationForDevice(
  resolvedPath: string,
  scopeKey: string,
  deviceId: string,
): boolean {
  return pendingRevocationsByPath.get(resolvedPath)?.get(scopeKey)?.has(deviceId) === true;
}

function hasAnyPathPendingRevocations(resolvedPath: string): boolean {
  const byScope = pendingRevocationsByPath.get(resolvedPath);
  if (!byScope || byScope.size === 0) return false;
  for (const byDevice of byScope.values()) {
    if (byDevice.size > 0) return true;
  }
  return false;
}

function detachOwnerFromPathRevocations(ownerToken: symbol): void {
  for (const [resolvedPath, byScope] of pendingRevocationsByPath) {
    for (const [scopeKey, byDevice] of byScope) {
      for (const [deviceId, entry] of byDevice) {
        entry.owners.delete(ownerToken);
        if (entry.owners.size === 0) {
          byDevice.delete(deviceId);
        }
      }
      if (byDevice.size === 0) {
        byScope.delete(scopeKey);
      }
    }
    if (byScope.size === 0) {
      pendingRevocationsByPath.delete(resolvedPath);
    }
  }
}

function snapshotPathPendingRevocations(resolvedPath: string): PathPendingRevocationSnapshot[] {
  const byScope = pendingRevocationsByPath.get(resolvedPath);
  if (!byScope || byScope.size === 0) return [];
  const out: PathPendingRevocationSnapshot[] = [];
  for (const [scopeKey, byDevice] of byScope) {
    for (const [deviceId, entry] of byDevice) {
      out.push({
        scopeKey,
        deviceId,
        canonicalToken: entry.canonicalToken,
        owners: Array.from(entry.owners.entries()),
      });
    }
  }
  return out;
}

function consumePathPendingRevocations(
  resolvedPath: string,
  snapshot: readonly PathPendingRevocationSnapshot[],
): void {
  if (snapshot.length === 0) return;
  const byScope = pendingRevocationsByPath.get(resolvedPath);
  for (const item of snapshot) {
    const byDevice = byScope?.get(item.scopeKey);
    const current = byDevice?.get(item.deviceId);
    if (current && byDevice && byScope && current.canonicalToken === item.canonicalToken) {
      byDevice.delete(item.deviceId);
      if (byDevice.size === 0) {
        byScope.delete(item.scopeKey);
        if (byScope.size === 0) {
          pendingRevocationsByPath.delete(resolvedPath);
        }
      }
    }
    for (const [, onConsumed] of item.owners) {
      onConsumed(item.scopeKey, item.deviceId);
    }
  }
}

function clearAccountPathPendingRevocations(resolvedPath: string, scopeKey: string): void {
  const byScope = pendingRevocationsByPath.get(resolvedPath);
  const byDevice = byScope?.get(scopeKey);
  if (!byScope || !byDevice) return;
  const entries = Array.from(byDevice.entries());
  byScope.delete(scopeKey);
  if (byScope.size === 0) {
    pendingRevocationsByPath.delete(resolvedPath);
  }
  for (const [deviceId, entry] of entries) {
    for (const onConsumed of entry.owners.values()) {
      onConsumed(scopeKey, deviceId);
    }
  }
}

function applyPathPendingRevocations(
  data: WolRegistryFileData,
  snapshot: readonly PathPendingRevocationSnapshot[],
): WolRegistryFileData {
  if (snapshot.length === 0) return data;

  const accounts: Record<string, Record<string, WolStoredDeviceRecord>> = {};
  for (const [scopeKey, bucket] of Object.entries(data.accounts)) {
    accounts[scopeKey] = { ...bucket };
  }
  const deletedDevices: Record<string, Record<string, WolDeletedDevicePruneState>> = {};
  if (data.deletedDevices) {
    for (const [scopeKey, bucket] of Object.entries(data.deletedDevices)) {
      const cloned: Record<string, WolDeletedDevicePruneState> = {};
      for (const [id, st] of Object.entries(bucket)) {
        cloned[id] = {
          ...(st.scopePruneTokens ? { scopePruneTokens: { ...st.scopePruneTokens } } : {}),
          ...(st.scopePruneOverflowToken ? { scopePruneOverflowToken: st.scopePruneOverflowToken } : {}),
        };
      }
      deletedDevices[scopeKey] = cloned;
    }
  }
  const deletedDevicesOverflowTokens: Record<string, string> = data.deletedDevicesOverflowTokens
    ? { ...data.deletedDevicesOverflowTokens }
    : {};

  for (const { scopeKey, deviceId, canonicalToken } of snapshot) {
    const bucket = accounts[scopeKey];
    const removed = bucket?.[deviceId];
    const priorDeleted = deletedDevices[scopeKey]?.[hashWolDeletedDeviceKey(deviceId)];
    const priorOverflow = removed
      ? (removed.scopePruneOverflowToken ?? '')
      : (priorDeleted ? (priorDeleted.scopePruneOverflowToken ?? '') : (deletedDevicesOverflowTokens[scopeKey] ?? ''));
    const priorTokens = removed
      ? (removed.scopePruneTokens ?? {})
      : (priorDeleted?.scopePruneTokens ?? {});
    const nextOverflow = advanceScopePruneToken(priorOverflow, canonicalToken);
    const nextTokens: Record<string, string> = {};
    for (const [s, t] of Object.entries(priorTokens)) {
      nextTokens[s] = advanceScopePruneToken(t, canonicalToken);
    }
    saveDeletedDevicePruneState(deletedDevices, deletedDevicesOverflowTokens, scopeKey, deviceId, {
      ...(Object.keys(nextTokens).length > 0 ? { scopePruneTokens: nextTokens } : {}),
      scopePruneOverflowToken: nextOverflow,
    });
    if (bucket) {
      delete bucket[deviceId];
      if (Object.keys(bucket).length === 0) {
        delete accounts[scopeKey];
      }
    }
  }
  return {
    version: 1,
    accounts,
    ...(Object.keys(deletedDevices).length > 0 ? { deletedDevices } : {}),
    ...(Object.keys(deletedDevicesOverflowTokens).length > 0 ? { deletedDevicesOverflowTokens } : {}),
  };
}

export function createWolRegistryStore(ports: WolRegistryStorePorts) {
  const handleToken = Symbol('wolRegistryStoreHandle');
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
    | { kind: 'remove_device'; pruneToken: string; scopeKey: string; deviceId: string }
    | {
      kind: 'attach_scope';
      opId: number;
      scopeToken: string;
      scopeKey: string;
      deviceId: string;
      directoryScope: string;
      expectedFingerprint?: string;
      expectedPruneToken?: string;
    }
    | {
      kind: 'adopt_untagged_targets';
      opId: number;
      scopeToken: string;
      scopeKey: string;
      directoryScope: string;
      targets: readonly AdoptUntaggedTarget[];
    }
    | {
      kind: 'prune_scope_targets';
      pruneToken: string;
      scopeKey: string;
      directoryScope: string;
      targets: readonly PruneScopeTarget[];
    }
    | {
      kind: 'reconcile_scope';
      opId: number;
      scopeToken: string;
      pruneToken: string;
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

  function resolvedFilePath(): string {
    return path.resolve(filePath());
  }

  function statSignature(stat: fs.Stats): string {
    return `${stat.mtimeMs}:${stat.size}:${stat.ctimeMs}:${stat.ino}`;
  }

  function clearPendingMutations(): void {
    pendingOps.length = 0;
    pendingPersist = false;
    lastPersistErrorCode = null;
    detachOwnerFromPathRevocations(handleToken);
  }

  function onPathRevocationConsumed(scopeKey: string, deviceId: string): void {
    let writeIdx = 0;
    for (let i = 0; i < pendingOps.length; i += 1) {
      const op = pendingOps[i]!;
      if (op.kind === 'remove_device' && op.scopeKey === scopeKey && op.deviceId === deviceId) {
        continue;
      }
      pendingOps[writeIdx++] = op;
    }
    pendingOps.length = writeIdx;
    if (pendingOps.length === 0) {
      pendingPersist = false;
      lastPersistErrorCode = null;
    }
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
      if (prev.kind === 'remove_device' && op.kind === 'remove_device' && prev.deviceId === op.deviceId) {
        // Chain consecutive unpersisted explicit revocations so any version captured between the
        // first and second revocation is invalidated both in the shared overlay and once flushed.
        prev.pruneToken = advanceScopePruneToken(prev.pruneToken, op.pruneToken);
        return;
      }
      if (
        prev.kind === 'attach_scope'
        && op.kind === 'attach_scope'
        && prev.deviceId === op.deviceId
        && prev.directoryScope === op.directoryScope
        && prev.expectedFingerprint === op.expectedFingerprint
        && prev.expectedPruneToken === op.expectedPruneToken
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
    pruneTokens: Record<string, string>;
    pruneOverflowToken: string;
  }

  function replayPendingOpsWithOrigins(
    data: WolRegistryFileData,
    options?: { enforceScopeCap?: boolean; diskFileSignature?: string },
  ): {
    accounts: Record<string, Record<string, ReplayedDeviceRecord>>;
    deletedDevices: Record<string, Record<string, WolDeletedDevicePruneState>>;
    deletedDevicesOverflowTokens: Record<string, string>;
  } {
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
          pruneTokens: rec.scopePruneTokens ? { ...rec.scopePruneTokens } : {},
          pruneOverflowToken: rec.scopePruneOverflowToken ?? '',
        };
      }
      accounts[scopeKey] = clonedBucket;
    }
    const deletedDevices: Record<string, Record<string, WolDeletedDevicePruneState>> = {};
    if (data.deletedDevices) {
      for (const [scopeKey, bucket] of Object.entries(data.deletedDevices)) {
        const clonedDeleted: Record<string, WolDeletedDevicePruneState> = {};
        for (const [id, state] of Object.entries(bucket)) {
          clonedDeleted[id] = {
            ...(state.scopePruneTokens ? { scopePruneTokens: { ...state.scopePruneTokens } } : {}),
            ...(state.scopePruneOverflowToken ? { scopePruneOverflowToken: state.scopePruneOverflowToken } : {}),
          };
        }
        if (Object.keys(clonedDeleted).length > 0) {
          deletedDevices[scopeKey] = clonedDeleted;
        }
      }
    }
    const deletedDevicesOverflowTokens: Record<string, string> = data.deletedDevicesOverflowTokens
      ? { ...data.deletedDevicesOverflowTokens }
      : {};

    for (const op of pendingOps) {
      if (op.kind === 'clear_account') {
        delete accounts[op.scopeKey];
        delete deletedDevices[op.scopeKey];
        delete deletedDevicesOverflowTokens[op.scopeKey];
        continue;
      }
      if (op.kind === 'remove_device') {
        const bucket = accounts[op.scopeKey];
        const removed = bucket?.[op.deviceId];
        // When the shared path overlay tracks this device's canonical revocation token, preserve
        // any pre-existing live prune state onto `deletedDevices` (without advancing yet) so
        // `applyPathPendingRevocations` advances ONCE with the exact same canonical token for
        // every handle regardless of flush order.
        if (hasPathPendingRevocationForDevice(resolvedFilePath(), op.scopeKey, op.deviceId)) {
          if (removed && (Object.keys(removed.pruneTokens).length > 0 || removed.pruneOverflowToken)) {
            saveDeletedDevicePruneState(deletedDevices, deletedDevicesOverflowTokens, op.scopeKey, op.deviceId, {
              ...(Object.keys(removed.pruneTokens).length > 0 ? { scopePruneTokens: { ...removed.pruneTokens } } : {}),
              ...(removed.pruneOverflowToken ? { scopePruneOverflowToken: removed.pruneOverflowToken } : {}),
            });
          }
        } else {
          const priorDeleted = deletedDevices[op.scopeKey]?.[hashWolDeletedDeviceKey(op.deviceId)];
          const priorOverflow = removed
            ? removed.pruneOverflowToken
            : (priorDeleted ? (priorDeleted.scopePruneOverflowToken ?? '') : (deletedDevicesOverflowTokens[op.scopeKey] ?? ''));
          const priorTokens = removed
            ? removed.pruneTokens
            : (priorDeleted?.scopePruneTokens ?? {});
          const nextOverflow = advanceScopePruneToken(priorOverflow, op.pruneToken);
          const nextTokens: Record<string, string> = {};
          for (const [scope, tok] of Object.entries(priorTokens)) {
            nextTokens[scope] = advanceScopePruneToken(tok, op.pruneToken);
          }
          saveDeletedDevicePruneState(deletedDevices, deletedDevicesOverflowTokens, op.scopeKey, op.deviceId, {
            ...(Object.keys(nextTokens).length > 0 ? { scopePruneTokens: nextTokens } : {}),
            scopePruneOverflowToken: nextOverflow,
          });
        }
        if (bucket) {
          delete bucket[op.deviceId];
          if (Object.keys(bucket).length === 0) {
            delete accounts[op.scopeKey];
          }
        }
        continue;
      }
      const bucket = accounts[op.scopeKey];
      if (!bucket) continue;
      if (op.kind === 'attach_scope') {
        const entry = bucket[op.deviceId];
        if (!entry) continue;
        // Require exact `registrationId` match and observed prune token presence before attaching.
        if (
          op.expectedFingerprint === undefined
          || op.expectedPruneToken === undefined
          || recordVersionFingerprint(entry.record) !== op.expectedFingerprint
        ) {
          continue;
        }
        const explicitScopePruneToken = entry.pruneTokens[op.directoryScope];
        if (explicitScopePruneToken !== undefined) {
          // Proven prune history exists for this exact `directoryScope`: reject stale mismatch.
          if (explicitScopePruneToken !== op.expectedPruneToken) {
            continue;
          }
          if (!entry.scopes.some((s) => s.scope === op.directoryScope)) {
            entry.scopes.push({ scope: op.directoryScope, origin: op.opId, token: op.scopeToken });
          }
          continue;
        }
        if (entry.pruneOverflowToken === op.expectedPruneToken) {
          // Neither this scope nor the overflow floor changed since our read: attach as verified.
          if (!entry.scopes.some((s) => s.scope === op.directoryScope)) {
            entry.scopes.push({ scope: op.directoryScope, origin: op.opId, token: op.scopeToken });
          }
          continue;
        }
        // Overflow-only ambiguity (>64 historical scopes pruned & evicted while this attach waited):
        // preserve `op.directoryScope` as `unverified: true` so it is never silently dropped if
        // other scopes exit, while wakeability stays suspended until same-scope re-confirmation.
        if (!entry.scopes.some((s) => s.scope === op.directoryScope)) {
          entry.scopes.push({
            scope: op.directoryScope,
            origin: op.opId,
            token: op.scopeToken,
            unverified: true,
          });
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
          const removedDiskOrigin = isDiskOrigin(removed.origin);
          if (removedDiskOrigin) {
            entry.pruneOverflowToken = recordScopePruneToken(
              entry.pruneTokens,
              entry.pruneOverflowToken,
              op.directoryScope,
              op.pruneToken,
            );
          }
          if (entry.scopes.length === 0 && target.deleteIfLastScope) {
            delete bucket[target.deviceId];
            if (removedDiskOrigin || Object.keys(entry.pruneTokens).length > 0 || entry.pruneOverflowToken) {
              saveDeletedDevicePruneState(
                deletedDevices,
                deletedDevicesOverflowTokens,
                op.scopeKey,
                target.deviceId,
                {
                  ...(Object.keys(entry.pruneTokens).length > 0 ? { scopePruneTokens: { ...entry.pruneTokens } } : {}),
                  ...(entry.pruneOverflowToken ? { scopePruneOverflowToken: entry.pruneOverflowToken } : {}),
                },
              );
            }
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
        if (strippedDiskScope) {
          entry.pruneOverflowToken = recordScopePruneToken(
            entry.pruneTokens,
            entry.pruneOverflowToken,
            op.directoryScope,
            op.pruneToken,
          );
        }
        if (entry.scopes.length === 0 && strippedVerified) {
          delete bucket[id];
          if (strippedDiskScope || Object.keys(entry.pruneTokens).length > 0 || entry.pruneOverflowToken) {
            saveDeletedDevicePruneState(deletedDevices, deletedDevicesOverflowTokens, op.scopeKey, id, {
              ...(Object.keys(entry.pruneTokens).length > 0 ? { scopePruneTokens: { ...entry.pruneTokens } } : {}),
              ...(entry.pruneOverflowToken ? { scopePruneOverflowToken: entry.pruneOverflowToken } : {}),
            });
          }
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
    return { accounts, deletedDevices, deletedDevicesOverflowTokens };
  }

  function applyPendingOps(
    data: WolRegistryFileData,
    options?: { enforceScopeCap?: boolean; diskFileSignature?: string },
  ): WolRegistryFileData {
    if (pendingOps.length === 0) {
      return data;
    }
    const {
      accounts: replayed,
      deletedDevices,
      deletedDevicesOverflowTokens,
    } = replayPendingOpsWithOrigins(data, options);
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
        const nextPruneTokens = Object.keys(entry.pruneTokens).length > 0
          ? { ...entry.pruneTokens }
          : undefined;
        materialized[id] = {
          deviceId: entry.record.deviceId,
          interfaces: entry.record.interfaces,
          updatedAt: entry.record.updatedAt,
          ...(nextScopes ? { directoryScopes: nextScopes } : {}),
          ...(nextScopeVersions ? { scopeVersions: nextScopeVersions } : {}),
          ...(nextUnverifiedScopes ? { unverifiedDirectoryScopes: nextUnverifiedScopes } : {}),
          ...(nextPruneTokens ? { scopePruneTokens: nextPruneTokens } : {}),
          ...(entry.pruneOverflowToken ? { scopePruneOverflowToken: entry.pruneOverflowToken } : {}),
          ...(entry.record.registrationId ? { registrationId: entry.record.registrationId } : {}),
        };
      }
      accounts[scopeKey] = materialized;
    }
    return {
      version: 1,
      accounts,
      ...(Object.keys(deletedDevices).length > 0 ? { deletedDevices } : {}),
      ...(Object.keys(deletedDevicesOverflowTokens).length > 0 ? { deletedDevicesOverflowTokens } : {}),
    };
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

  function writeWithPathRevocations(
    baseData: WolRegistryFileData,
    options?: { diskFileSignature?: string },
  ): WolRegistryPersistResult {
    const targetResolvedPath = resolvedFilePath();
    const snapshot = snapshotPathPendingRevocations(targetResolvedPath);
    const merged = applyPathPendingRevocations(applyPendingOps(baseData, options), snapshot);
    const persist = writeData(merged);
    if (persist.persisted && snapshot.length > 0) {
      consumePathPendingRevocations(targetResolvedPath, snapshot);
    }
    return persist;
  }

  function captureDeviceScopeVersion(
    rawAccountScope: string,
    deviceId: string,
    rawDirectoryScope?: string,
  ): WolDeviceScopeVersion {
    const scope = rawAccountScope.trim();
    const id = deviceId.trim();
    const directoryScope = normalizeDirectoryScope(rawDirectoryScope);
    if (!scope || !id) {
      return {
        readable: false,
        registrationId: null,
        scopePresent: false,
        ...(directoryScope ? { directoryScope } : {}),
        scopePruneToken: '',
        scopeUnverified: false,
      };
    }
    const scopeKey = hashWolAccountScope(scope);
    const loaded = loadDiskState();
    let effective: WolRegistryFileData;
    if (loaded.status === 'read_failed') {
      if (cachedData === null) {
        return {
          readable: false,
          registrationId: null,
          scopePresent: false,
          ...(directoryScope ? { directoryScope } : {}),
          scopePruneToken: '',
          scopeUnverified: false,
        };
      }
      effective = applyPendingOps(cachedData, { enforceScopeCap: false });
    } else {
      effective = applyPendingOps(loaded.data, {
        enforceScopeCap: false,
        diskFileSignature: loaded.fileSignature,
      });
    }
    effective = applyPathPendingRevocations(effective, snapshotPathPendingRevocations(resolvedFilePath()));
    const rec = effective.accounts[scopeKey]?.[id];
    const deletedState = effective.deletedDevices?.[scopeKey]?.[hashWolDeletedDeviceKey(id)];
    const pruneSource = rec ?? deletedState;
    const accountOverflow = effective.deletedDevicesOverflowTokens?.[scopeKey] ?? '';
    const effectiveOverflow = pruneSource
      ? (pruneSource.scopePruneOverflowToken ?? '')
      : accountOverflow;
    const effectivePruneToken = directoryScope
      ? getEffectiveScopePruneToken(pruneSource?.scopePruneTokens, effectiveOverflow, directoryScope)
      : effectiveOverflow;
    if (!rec) {
      return {
        readable: true,
        registrationId: null,
        scopePresent: false,
        ...(directoryScope ? { directoryScope } : {}),
        scopePruneToken: effectivePruneToken,
        scopeUnverified: false,
      };
    }
    return {
      readable: true,
      registrationId: recordVersionFingerprint(rec),
      scopePresent: directoryScope ? rec.directoryScopes?.includes(directoryScope) === true : true,
      ...(directoryScope ? { directoryScope } : {}),
      scopePruneToken: effectivePruneToken,
      scopeUnverified: Boolean(directoryScope && rec.unverifiedDirectoryScopes?.includes(directoryScope)),
    };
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
       * `directoryScope` if confirmed and not yet present); never resurrect a record deleted on disk.
       */
      preserveExistingInterfaces?: boolean;
      /**
       * Cross-handle version snapshot captured when the caller started the profile RPC.
       * Rejects the write/attachment if another handle deleted, re-registered, pruned, or
       * isolated `directoryScope` on this device before the reply arrived.
       */
      expectedScopeVersion?: WolDeviceScopeVersion;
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
    const expectedScopeVersion = options?.expectedScopeVersion;

    const scopeKey = hashWolAccountScope(scope);
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Never overwrite an unreadable registry file or assume the record is absent on a transient
      // read error; when preserving a newer record with a confirmed directory scope, queue the
      // scope attachment so disk recovery attaches it without overwriting newer interfaces.
      if (preserveExisting && directoryScope) {
        const cachedRec = cachedData
          ? applyPendingOps(cachedData, { enforceScopeCap: false }).accounts[scopeKey]?.[id]
          : undefined;
        if (expectedScopeVersion) {
          if (expectedScopeVersion.readable) {
            const expectedFingerprint =
              expectedScopeVersion.registrationId
              ?? (cachedRec ? recordVersionFingerprint(cachedRec) : undefined);
            if (expectedFingerprint !== undefined) {
              enqueuePendingOp({
                kind: 'attach_scope',
                opId: nextPendingOpId++,
                scopeToken: randomUUID(),
                scopeKey,
                deviceId: id,
                directoryScope,
                expectedFingerprint,
                expectedPruneToken: expectedScopeVersion.scopePruneToken,
              });
              pendingPersist = true;
            }
          }
        } else {
          enqueuePendingOp({
            kind: 'attach_scope',
            opId: nextPendingOpId++,
            scopeToken: randomUUID(),
            scopeKey,
            deviceId: id,
            directoryScope,
            ...(cachedRec ? { expectedFingerprint: recordVersionFingerprint(cachedRec) } : {}),
            ...(cachedRec
              ? {
                expectedPruneToken: getEffectiveScopePruneToken(
                  cachedRec.scopePruneTokens,
                  cachedRec.scopePruneOverflowToken,
                  directoryScope,
                ),
              }
              : {}),
          });
          pendingPersist = true;
        }
      }
      lastPersistErrorCode = loaded.errorCode;
      return {
        outcome: 'read_failed',
        persisted: false,
        interfacesPersisted: false,
        errorCode: loaded.errorCode,
      };
    }

    const targetResolvedPath = resolvedFilePath();
    const pathRevocationSnapshot = snapshotPathPendingRevocations(targetResolvedPath);
    const uncappedData = applyPathPendingRevocations(
      applyPendingOps(loaded.data, {
        enforceScopeCap: false,
        diskFileSignature: loaded.fileSignature,
      }),
      pathRevocationSnapshot,
    );
    const deletedDeviceKey = hashWolDeletedDeviceKey(id);
    const uncappedExisting = uncappedData.accounts[scopeKey]?.[id];
    const uncappedDeletedState = uncappedData.deletedDevices?.[scopeKey]?.[deletedDeviceKey];
    const uncappedAccountOverflow = uncappedData.deletedDevicesOverflowTokens?.[scopeKey] ?? '';

    // Cross-handle version guard: reject stale replies started before another handle deleted,
    // re-registered, pruned, or isolated `checkScope` on this device — including partial-directory
    // replies (`directoryScope === undefined` while `expectedScopeVersion.directoryScope` is set),
    // first-time RPCs where another handle created & deleted the device under the same scope,
    // evicted deletion history (account overflow), and absent-device explicit revocations.
    if (expectedScopeVersion) {
      const checkScope = directoryScope ?? normalizeDirectoryScope(expectedScopeVersion.directoryScope);
      if (!expectedScopeVersion.readable) {
        if (preserveExisting || uncappedExisting || uncappedDeletedState || uncappedAccountOverflow) {
          return { outcome: 'stale', persisted: true, interfacesPersisted: false };
        }
      } else if (
        expectedScopeVersion.registrationId !== null
        && (preserveExisting || expectedScopeVersion.scopePresent)
      ) {
        if (!uncappedExisting || recordVersionFingerprint(uncappedExisting) !== expectedScopeVersion.registrationId) {
          return { outcome: 'stale', persisted: true, interfacesPersisted: false };
        }
      }
      const pruneSource = uncappedExisting ?? uncappedDeletedState;
      const effectiveOverflow = pruneSource
        ? (pruneSource.scopePruneOverflowToken ?? '')
        : uncappedAccountOverflow;
      const currentPruneToken = checkScope
        ? getEffectiveScopePruneToken(pruneSource?.scopePruneTokens, effectiveOverflow, checkScope)
        : effectiveOverflow;
      if (currentPruneToken !== expectedScopeVersion.scopePruneToken) {
        return { outcome: 'stale', persisted: true, interfacesPersisted: false };
      }
      if (checkScope && uncappedExisting) {
        const currentlyUnverified = uncappedExisting.unverifiedDirectoryScopes?.includes(checkScope) === true;
        if (!expectedScopeVersion.scopeUnverified && currentlyUnverified) {
          return { outcome: 'stale', persisted: true, interfacesPersisted: false };
        }
      }
    }

    if (preserveExisting) {
      if (!uncappedExisting) {
        // Never resurrect a record deleted on disk unless an explicit cross-scope caller confirmed
        // no same-scope registration existed (e.g. another directory created and later deleted its
        // own record while this directory's independent RPC was in flight).
        if (!expectedScopeVersion || expectedScopeVersion.registrationId !== null) {
          return { outcome: 'stale', persisted: true, interfacesPersisted: false };
        }
      } else {
        if (!directoryScope || uncappedExisting.directoryScopes?.includes(directoryScope)) {
          if (!pendingPersist && pathRevocationSnapshot.length === 0) {
            return { outcome: 'preserved', persisted: true, interfacesPersisted: false };
          }
          const res = writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature });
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
          expectedPruneToken: getEffectiveScopePruneToken(
            uncappedExisting.scopePruneTokens,
            uncappedExisting.scopePruneOverflowToken,
            directoryScope,
          ),
        });
        const res = writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature });
        return {
          outcome: 'preserved',
          persisted: res.persisted,
          interfacesPersisted: false,
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        };
      }
    }

    const data = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      pathRevocationSnapshot,
    );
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
    // or shared pending revocation needs to be persisted.
    if (
      !pendingPersist
      && pathRevocationSnapshot.length === 0
      && existing
      && directoryScopesEqual(existing.directoryScopes, nextDirectoryScopes)
      && directoryScopesEqual(existing.unverifiedDirectoryScopes, nextUnverifiedDirectoryScopes)
      && interfacesEqual(existing.interfaces, interfaces)
      && updatedAt - existing.updatedAt < 300_000
    ) {
      return {
        outcome: 'unchanged',
        persisted: true,
        interfacesPersisted: true,
        registrationId: recordVersionFingerprint(existing),
      };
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
    const inheritedPruneSource = existing ?? data.deletedDevices?.[scopeKey]?.[deletedDeviceKey];
    const nextScopePruneTokens = inheritedPruneSource?.scopePruneTokens
      ? { ...inheritedPruneSource.scopePruneTokens }
      : undefined;
    const nextScopePruneOverflowToken = inheritedPruneSource
      ? inheritedPruneSource.scopePruneOverflowToken
      : data.deletedDevicesOverflowTokens?.[scopeKey];
    const nextRecord: WolStoredDeviceRecord = {
      deviceId: id,
      interfaces,
      updatedAt,
      ...(nextDirectoryScopes ? { directoryScopes: nextDirectoryScopes } : {}),
      ...(nextScopeVersions ? { scopeVersions: nextScopeVersions } : {}),
      ...(nextUnverifiedDirectoryScopes ? { unverifiedDirectoryScopes: nextUnverifiedDirectoryScopes } : {}),
      ...(nextScopePruneTokens ? { scopePruneTokens: nextScopePruneTokens } : {}),
      ...(nextScopePruneOverflowToken ? { scopePruneOverflowToken: nextScopePruneOverflowToken } : {}),
      ...(nextRegistrationId ? { registrationId: nextRegistrationId } : {}),
    };
    const nextBucket: Record<string, WolStoredDeviceRecord> = { ...bucket };
    // Move `id` to the newest (tail) slot before enforcing the 128-device cap so a fresh
    // registration/re-registration is never truncated away on re-read.
    delete nextBucket[id];
    nextBucket[id] = nextRecord;
    const nextDeletedDevicesMap: Record<string, Record<string, WolDeletedDevicePruneState>> = {};
    if (data.deletedDevices) {
      for (const [k, b] of Object.entries(data.deletedDevices)) {
        nextDeletedDevicesMap[k] = { ...b };
      }
    }
    if (nextDeletedDevicesMap[scopeKey]?.[deletedDeviceKey]) {
      delete nextDeletedDevicesMap[scopeKey]![deletedDeviceKey];
      if (Object.keys(nextDeletedDevicesMap[scopeKey]!).length === 0) {
        delete nextDeletedDevicesMap[scopeKey];
      }
    }
    const nextDeletedOverflowMap: Record<string, string> = data.deletedDevicesOverflowTokens
      ? { ...data.deletedDevicesOverflowTokens }
      : {};
    enforceAccountDeviceCap(nextBucket, nextDeletedDevicesMap, nextDeletedOverflowMap, scopeKey);
    const res = writeData({
      version: 1,
      accounts: {
        ...data.accounts,
        [scopeKey]: nextBucket,
      },
      ...(Object.keys(nextDeletedDevicesMap).length > 0 ? { deletedDevices: nextDeletedDevicesMap } : {}),
      ...(Object.keys(nextDeletedOverflowMap).length > 0
        ? { deletedDevicesOverflowTokens: nextDeletedOverflowMap }
        : {}),
    });
    if (!res.persisted) {
      return {
        outcome: 'write_failed',
        persisted: false,
        interfacesPersisted: false,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    }
    if (pathRevocationSnapshot.length > 0) {
      consumePathPendingRevocations(targetResolvedPath, pathRevocationSnapshot);
    }
    return {
      outcome: existing ? 'updated' : 'created',
      persisted: true,
      interfacesPersisted: true,
      registrationId: recordVersionFingerprint(nextRecord),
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
    const data = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      snapshotPathPendingRevocations(resolvedFilePath()),
    );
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
    const data = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      snapshotPathPendingRevocations(resolvedFilePath()),
    );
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
    const targetResolvedPath = resolvedFilePath();
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Block this device immediately across all handles in this process and queue persistence
      // until disk can be read cleanly and merged without clobbering unrelated accounts.
      const removePruneToken = randomUUID();
      enqueuePendingOp({ kind: 'remove_device', pruneToken: removePruneToken, scopeKey, deviceId: id });
      registerPathPendingRevocation(
        targetResolvedPath,
        scopeKey,
        id,
        handleToken,
        removePruneToken,
        onPathRevocationConsumed,
      );
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { removed: true, persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      const wasTombstoned = hasPendingRemove(scopeKey, id);
      // Persist an explicit hashed revocation token even when no record exists on disk yet so a
      // sibling handle's in-flight first-time profile reply started before revocation is rejected.
      const removePruneToken = randomUUID();
      enqueuePendingOp({ kind: 'remove_device', pruneToken: removePruneToken, scopeKey, deviceId: id });
      registerPathPendingRevocation(
        targetResolvedPath,
        scopeKey,
        id,
        handleToken,
        removePruneToken,
        onPathRevocationConsumed,
      );
      const snapshot = snapshotPathPendingRevocations(targetResolvedPath);
      const merged = applyPathPendingRevocations(applyPendingOps(loaded.data), snapshot);
      const persist = writeData(merged);
      if (persist.persisted) {
        consumePathPendingRevocations(targetResolvedPath, snapshot);
      }
      return {
        removed: wasTombstoned,
        persisted: persist.persisted,
        ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
      };
    }
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const bucket = data.accounts[scopeKey];
    const alreadyTombstoned = hasPendingRemove(scopeKey, id);
    const existed = Boolean(bucket && id in bucket);
    // Always persist a cross-handle revocation token (even when `id` has not landed on disk yet)
    // and block the device immediately across all handles in this process BEFORE touching disk.
    const removePruneToken = randomUUID();
    enqueuePendingOp({ kind: 'remove_device', pruneToken: removePruneToken, scopeKey, deviceId: id });
    registerPathPendingRevocation(
      targetResolvedPath,
      scopeKey,
      id,
      handleToken,
      removePruneToken,
      onPathRevocationConsumed,
    );
    const snapshot = snapshotPathPendingRevocations(targetResolvedPath);
    const merged = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      snapshot,
    );
    const persist = writeData(merged);
    if (persist.persisted) {
      consumePathPendingRevocations(targetResolvedPath, snapshot);
    }
    return {
      removed: existed || alreadyTombstoned,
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
        pruneToken: randomUUID(),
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
      const targetResolvedPath = resolvedFilePath();
      const snapshot = snapshotPathPendingRevocations(targetResolvedPath);
      if (snapshot.length > 0 || pendingOps.some((op) => op.kind === 'remove_device')) {
        const persist = writeData(applyPathPendingRevocations(applyPendingOps(loaded.data), snapshot));
        if (persist.persisted) {
          consumePathPendingRevocations(targetResolvedPath, snapshot);
        }
        return {
          removedIds: [],
          persisted: persist.persisted,
          ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
        };
      }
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
    const bucket = uncapped.accounts[scopeKey];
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
      if (!pendingPersist && !hasAnyPathPendingRevocations(resolvedFilePath())) {
        return { removedIds, prunedScopeIds, persisted: true };
      }
      const persist = writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature });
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
        pruneToken: randomUUID(),
        scopeKey,
        directoryScope,
        targets: pruneTargets,
      });
    }
    const persist = writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature });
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
        const cachedRec = cachedData
          ? applyPendingOps(cachedData, { enforceScopeCap: false }).accounts[scopeKey]?.[id]
          : undefined;
        enqueuePendingOp({
          kind: 'attach_scope',
          opId: nextPendingOpId++,
          scopeToken: randomUUID(),
          scopeKey,
          deviceId: id,
          directoryScope,
          ...(cachedRec ? { expectedFingerprint: recordVersionFingerprint(cachedRec) } : {}),
          ...(cachedRec
            ? {
              expectedPruneToken: getEffectiveScopePruneToken(
                cachedRec.scopePruneTokens,
                cachedRec.scopePruneOverflowToken,
                directoryScope,
              ),
            }
            : {}),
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
      return !pendingPersist && !hasAnyPathPendingRevocations(resolvedFilePath())
        ? false
        : writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature }).persisted;
    }
    enqueuePendingOp({
      kind: 'attach_scope',
      opId: nextPendingOpId++,
      scopeToken: randomUUID(),
      scopeKey,
      deviceId: id,
      directoryScope,
      expectedFingerprint: recordVersionFingerprint(uncappedExisting),
      expectedPruneToken: getEffectiveScopePruneToken(
        uncappedExisting.scopePruneTokens,
        uncappedExisting.scopePruneOverflowToken,
        directoryScope,
      ),
    });
    return writeWithPathRevocations(loaded.data, { diskFileSignature: loaded.fileSignature }).persisted;
  }

  function clearAccount(rawAccountScope: string): WolRegistryClearResult {
    const scope = rawAccountScope.trim();
    if (!scope) return { cleared: false, persisted: true };
    const scopeKey = hashWolAccountScope(scope);
    const targetResolvedPath = resolvedFilePath();
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      enqueuePendingOp({ kind: 'clear_account', scopeKey });
      pendingPersist = true;
      lastPersistErrorCode = loaded.errorCode;
      return { cleared: true, persisted: false, errorCode: loaded.errorCode };
    }
    const otherAccountRevocations = snapshotPathPendingRevocations(targetResolvedPath).filter(
      (item) => item.scopeKey !== scopeKey,
    );
    if (loaded.status === 'missing') {
      const wasCleared = hasPendingClear(scopeKey);
      if (otherAccountRevocations.length > 0 || pendingOps.some((op) => op.kind === 'remove_device' && op.scopeKey !== scopeKey)) {
        enqueuePendingOp({ kind: 'clear_account', scopeKey });
        const persist = writeData(applyPathPendingRevocations(applyPendingOps(loaded.data), otherAccountRevocations));
        if (persist.persisted) {
          clearAccountPathPendingRevocations(targetResolvedPath, scopeKey);
          consumePathPendingRevocations(targetResolvedPath, otherAccountRevocations);
        }
        return {
          cleared: wasCleared,
          persisted: persist.persisted,
          ...(persist.errorCode ? { errorCode: persist.errorCode } : {}),
        };
      }
      clearPendingMutations();
      clearAccountPathPendingRevocations(targetResolvedPath, scopeKey);
      return { cleared: wasCleared, persisted: true };
    }
    const data = applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature });
    const alreadyCleared = hasPendingClear(scopeKey);
    const existed =
      scopeKey in data.accounts
      || Boolean(data.deletedDevices && scopeKey in data.deletedDevices)
      || Boolean(data.deletedDevicesOverflowTokens && scopeKey in data.deletedDevicesOverflowTokens);
    if (!existed && !alreadyCleared) {
      clearAccountPathPendingRevocations(targetResolvedPath, scopeKey);
      return { cleared: false, persisted: true };
    }
    enqueuePendingOp({ kind: 'clear_account', scopeKey });
    const merged = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      otherAccountRevocations,
    );
    const persistedClear = writeData(merged);
    if (persistedClear.persisted) {
      clearAccountPathPendingRevocations(targetResolvedPath, scopeKey);
      consumePathPendingRevocations(targetResolvedPath, otherAccountRevocations);
    }
    return {
      cleared: true,
      persisted: persistedClear.persisted,
      ...(persistedClear.errorCode ? { errorCode: persistedClear.errorCode } : {}),
    };
  }

  function flushPendingChanges(): WolRegistryPersistResult {
    const targetResolvedPath = resolvedFilePath();
    const snapshot = snapshotPathPendingRevocations(targetResolvedPath);
    if (!pendingPersist && snapshot.length === 0) return { persisted: true };
    const loaded = loadDiskState();
    if (loaded.status === 'read_failed') {
      // Never write an empty fallback over an unreadable registry file.
      lastPersistErrorCode = loaded.errorCode;
      return { persisted: false, errorCode: loaded.errorCode };
    }
    if (loaded.status === 'missing') {
      if (snapshot.length > 0 || pendingOps.some((op) => op.kind === 'remove_device')) {
        const merged = applyPathPendingRevocations(applyPendingOps(loaded.data), snapshot);
        const persist = writeData(merged);
        if (persist.persisted) {
          consumePathPendingRevocations(targetResolvedPath, snapshot);
        }
        return persist;
      }
      clearPendingMutations();
      return { persisted: true };
    }
    const merged = applyPathPendingRevocations(
      applyPendingOps(loaded.data, { diskFileSignature: loaded.fileSignature }),
      snapshot,
    );
    const persist = writeData(merged);
    if (persist.persisted) {
      consumePathPendingRevocations(targetResolvedPath, snapshot);
    }
    return persist;
  }

  function hasPendingPersistenceFailure(): boolean {
    return pendingPersist || hasAnyPathPendingRevocations(resolvedFilePath());
  }

  function getLastPersistenceErrorCode(): string | null {
    return lastPersistErrorCode;
  }

  return {
    captureDeviceScopeVersion,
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
