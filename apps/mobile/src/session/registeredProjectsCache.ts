import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { coldStartRelayKey } from './mobileColdStartCache';
import type { RegisteredProjectRow } from './newSession';
import type { RemoteRecentWorkdirRow } from './remoteRecentWorkdirs';
import { utf8ByteLength } from './utf8ByteLength';
import { workspacePathsEqual } from './workspaceSelection';

const STORAGE_PREFIX = 'xdt.mobileRegisteredProjects.v1.';
const MAX_DEVICES = 32;
const MAX_ROWS_PER_DEVICE = 128;
const MAX_BYTES = 256 * 1024;
const WRITE_DELAY_MS = 400;
const FRESH_MS = 7 * 24 * 60 * 60_000;

export interface RegisteredProjectsStoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface CachedRegisteredProjectsSnapshot {
  stale: boolean;
  rows: RegisteredProjectRow[];
  allRows: RemoteRecentWorkdirRow[];
}

export interface RegisteredProjectsCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

interface StoredDeviceEntry {
  allRows: RemoteRecentWorkdirRow[];
  updatedAt: number;
}

interface ActiveScope {
  accountKey: string;
  relayKey: string;
  ownerGeneration: number;
  relayGeneration: number;
  storageKey: string;
  byDevice: Map<string, StoredDeviceEntry>;
  hydrated: boolean;
  hydrating: boolean;
  dirty: boolean;
  writeQueued: boolean;
  readFailed: boolean;
}

const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function storageKeyFor(accountKey: string, relayKey: string): string {
  return `${STORAGE_PREFIX}${digest(accountKey)}.${digest(relayKey)}`;
}

function accountPrefixFor(accountKey: string): string {
  return `${STORAGE_PREFIX}${digest(accountKey)}.`;
}

function sanitizeRows(raw: unknown): RemoteRecentWorkdirRow[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteRecentWorkdirRow[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const path = typeof item.path === 'string' ? item.path.trim() : '';
    const lastUsedAt = typeof item.lastUsedAt === 'string' ? item.lastUsedAt.trim() : '';
    if (!path || path.length > 1024 || !lastUsedAt || lastUsedAt.length > 64) continue;
    const exists = typeof item.exists === 'boolean' ? item.exists : undefined;
    out.push(exists === undefined ? { path, lastUsedAt } : { path, lastUsedAt, exists });
    if (out.length >= MAX_ROWS_PER_DEVICE) break;
  }
  return out;
}

function toSnapshot(allRows: RemoteRecentWorkdirRow[], stale: boolean): CachedRegisteredProjectsSnapshot {
  const rows: RegisteredProjectRow[] = [];
  for (const row of allRows) {
    if (row.exists === false) continue;
    rows.push({ path: row.path, lastUsedAt: row.lastUsedAt });
  }
  return {
    stale,
    rows,
    allRows: stale
      ? allRows.map(({ path, lastUsedAt, exists }) => (
        exists === false ? { path, lastUsedAt, exists: false } : { path, lastUsedAt }
      ))
      : [...allRows],
  };
}

let storage: RegisteredProjectsStoragePort | null = null;
let activeScope: ActiveScope | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let version = 0;
const listeners = new Set<() => void>();

function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function cancelWriteTimer(): void {
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
}

function currentRelayKey(): string {
  return coldStartRelayKey(getActiveSelfHostedRelay());
}

function isScopeMatchingRuntime(scope: ActiveScope): boolean {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return false;
  return (
    scope.accountKey === owner.accountKey
    && scope.ownerGeneration === owner.generation
    && scope.relayKey === currentRelayKey()
    && scope.relayGeneration === getSelfHostedRelayRouteGeneration()
  );
}

function ensureActiveScope(): ActiveScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) {
    if (activeScope) {
      cancelWriteTimer();
      activeScope = null;
    }
    return null;
  }
  const relayKey = currentRelayKey();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  if (
    activeScope
    && activeScope.accountKey === owner.accountKey
    && activeScope.ownerGeneration === owner.generation
    && activeScope.relayKey === relayKey
    && activeScope.relayGeneration === relayGeneration
  ) {
    return activeScope;
  }
  cancelWriteTimer();
  activeScope = {
    accountKey: owner.accountKey,
    relayKey,
    ownerGeneration: owner.generation,
    relayGeneration,
    storageKey: storageKeyFor(owner.accountKey, relayKey),
    byDevice: new Map(),
    hydrated: false,
    hydrating: false,
    dirty: false,
    writeQueued: false,
    readFailed: false,
  };
  return activeScope;
}

function trimDevices(byDevice: Map<string, StoredDeviceEntry>): void {
  if (byDevice.size <= MAX_DEVICES) return;
  const sorted = [...byDevice.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  byDevice.clear();
  for (const [id, entry] of sorted.slice(0, MAX_DEVICES)) {
    byDevice.set(id, entry);
  }
}

function serializeScope(scope: ActiveScope): string | null {
  const entries = [...scope.byDevice.entries()]
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_DEVICES);
  while (entries.length > 0) {
    const payload = JSON.stringify({
      version: 1,
      devices: Object.fromEntries(entries),
    });
    if (utf8ByteLength(payload) <= MAX_BYTES) return payload;
    entries.pop();
  }
  return JSON.stringify({ version: 1, devices: {} });
}

async function persistScope(scope: ActiveScope): Promise<void> {
  if (!storage || scope !== activeScope || !scope.dirty) return;
  if (!isScopeMatchingRuntime(scope)) return;
  if (scope.readFailed && scope.byDevice.size === 0) return;
  scope.dirty = false;
  scope.writeQueued = false;
  const serialized = serializeScope(scope);
  if (!serialized) return;
  try {
    await storage.setItem(scope.storageKey, serialized);
  } catch {
  }
}

function scheduleWrite(scope: ActiveScope): void {
  scope.dirty = true;
  if (!storage || scope.writeQueued) return;
  scope.writeQueued = true;
  cancelWriteTimer();
  writeTimer = setTimeout(() => {
    writeTimer = null;
    void persistScope(scope);
  }, WRITE_DELAY_MS);
}

export function installRegisteredProjectsStorage(port: RegisteredProjectsStoragePort | null): void {
  storage = port;
}

export async function activateRegisteredProjectsScope(
  accountKey: string,
  relayKey: string,
): Promise<void> {
  cancelWriteTimer();
  const normalizedAccount = accountKey.trim();
  const normalizedRelay = relayKey.trim();
  if (!normalizedAccount || !normalizedRelay) {
    activeScope = null;
    emit();
    return;
  }
  const owner = getMobileAuthOwner();
  if (owner.switching || owner.accountKey !== normalizedAccount) {
    activeScope = null;
    emit();
    return;
  }
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const key = storageKeyFor(normalizedAccount, normalizedRelay);
  if (
    activeScope
    && activeScope.storageKey === key
    && activeScope.ownerGeneration === owner.generation
    && activeScope.relayGeneration === relayGeneration
    && (activeScope.hydrated || activeScope.hydrating)
  ) {
    return;
  }
  const scope: ActiveScope = {
    accountKey: normalizedAccount,
    relayKey: normalizedRelay,
    ownerGeneration: owner.generation,
    relayGeneration,
    storageKey: key,
    byDevice: new Map(),
    hydrated: false,
    hydrating: true,
    dirty: false,
    writeQueued: false,
    readFailed: false,
  };
  activeScope = scope;
  emit();
  if (!storage) {
    scope.hydrating = false;
    scope.hydrated = true;
    return;
  }
  try {
    const raw = await storage.getItem(key);
    if (activeScope !== scope || !isScopeMatchingRuntime(scope)) return;
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && parsed.version === 1 && isRecord(parsed.devices)) {
        const now = Date.now();
        for (const [deviceId, entryRaw] of Object.entries(parsed.devices)) {
          if (!deviceId.trim() || !isRecord(entryRaw)) continue;
          const updatedAt = typeof entryRaw.updatedAt === 'number' && Number.isFinite(entryRaw.updatedAt)
            ? entryRaw.updatedAt
            : 0;
          if (updatedAt <= 0 || updatedAt > now) continue;
          if (scope.byDevice.has(deviceId)) continue;
          scope.byDevice.set(deviceId, {
            allRows: sanitizeRows(entryRaw.allRows),
            updatedAt,
          });
        }
        trimDevices(scope.byDevice);
      }
    }
  } catch {
    scope.readFailed = true;
  } finally {
    if (activeScope === scope) {
      scope.hydrating = false;
      scope.hydrated = true;
      emit();
    }
  }
}

export async function flushRegisteredProjectsCache(): Promise<void> {
  cancelWriteTimer();
  const scope = activeScope;
  if (!scope || !scope.dirty) return;
  await persistScope(scope);
}

export function clearRegisteredProjectsCache(): void {
  cancelWriteTimer();
  activeScope = null;
  emit();
}

export async function clearRegisteredProjectsAccount(accountKey: string): Promise<void> {
  const normalized = accountKey.trim();
  if (activeScope?.accountKey === normalized) {
    clearRegisteredProjectsCache();
  }
  if (!storage || !normalized) return;
  const prefix = accountPrefixFor(normalized);
  try {
    const keys = await storage.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => storage!.removeItem(key).catch(() => undefined)),
    );
  } catch {
  }
}

export async function clearPersistedRegisteredProjectsCache(): Promise<void> {
  clearRegisteredProjectsCache();
  if (!storage) return;
  try {
    const keys = await storage.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(STORAGE_PREFIX))
        .map((key) => storage!.removeItem(key).catch(() => undefined)),
    );
  } catch {
  }
}

export function captureRegisteredProjectsScope(): RegisteredProjectsCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: currentRelayKey(),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

export function isRegisteredProjectsScopeCurrent(
  scope: RegisteredProjectsCacheScope | null,
): scope is RegisteredProjectsCacheScope {
  if (!scope) return false;
  if (!isMobileAuthOwnerCurrent(scope.owner)) return false;
  return (
    currentRelayKey() === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

export function getCachedRegisteredProjects(
  deviceId: string | null | undefined,
  now = Date.now(),
): CachedRegisteredProjectsSnapshot | null {
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!normalizedDevice) return null;
  const scope = ensureActiveScope();
  if (!scope) return null;
  const entry = scope.byDevice.get(normalizedDevice);
  if (!entry) return null;
  return toSnapshot(entry.allRows, now - entry.updatedAt > FRESH_MS);
}

export function putCachedRegisteredProjects(
  captured: RegisteredProjectsCacheScope | null,
  deviceId: string | null | undefined,
  allRows: RemoteRecentWorkdirRow[],
  now = Date.now(),
): void {
  if (!isRegisteredProjectsScopeCurrent(captured)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!normalizedDevice) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const sanitized = sanitizeRows(allRows);
  scope.byDevice.set(normalizedDevice, {
    allRows: sanitized,
    updatedAt: now,
  });
  trimDevices(scope.byDevice);
  scheduleWrite(scope);
  emit();
}

export function removeCachedRegisteredProjectRow(
  deviceId: string | null | undefined,
  path: string,
): void {
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!normalizedDevice || !path.trim()) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const existing = scope.byDevice.get(normalizedDevice);
  if (!existing) return;
  const filtered = existing.allRows.filter((row) => !workspacePathsEqual(row.path, path));
  if (filtered.length === existing.allRows.length) return;
  scope.byDevice.set(normalizedDevice, {
    allRows: filtered,
    updatedAt: existing.updatedAt,
  });
  scheduleWrite(scope);
  emit();
}

export function deleteCachedRegisteredProjectsDevice(
  deviceId: string | null | undefined,
): void {
  const normalizedDevice = deviceId?.trim() ?? '';
  if (!normalizedDevice) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  if (!scope.byDevice.delete(normalizedDevice)) return;
  scheduleWrite(scope);
  emit();
}

export function subscribeRegisteredProjectsCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRegisteredProjectsCacheVersion(): number {
  return version;
}

export function resetRegisteredProjectsCacheForTests(): void {
  cancelWriteTimer();
  activeScope = null;
  storage = null;
  version = 0;
  listeners.clear();
}

subscribeMobileAuthOwner(() => {
  clearRegisteredProjectsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearRegisteredProjectsCache();
});

registerBackgroundCacheFlusher('registered-projects', flushRegisteredProjectsCache);
