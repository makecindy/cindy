import { normalizeScheduleList } from '@cindy/maker-shared/schedule-model';
import type { RemoteSchedule, RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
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
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { utf8ByteLength } from '@/session/utf8ByteLength';
import type { AutomationHostTarget } from './automationsModel';

export interface DeviceAutomationsState {
  schedules: RemoteSchedule[];
  loading: boolean;
  loadedOnce: boolean;
  error: string | null;
}

export interface AutomationDetailState {
  schedule: RemoteSchedule | null;
  loading: boolean;
  error: string | null;
}

export interface AutomationRunsState {
  runs: RemoteScheduleRun[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  limit: number;
  hasMore: boolean;
}

export interface AutomationsMemoryCache {
  ownerAccountKey: string;
  ownerGeneration: number;
  relayKey: string;
  relayGeneration: number;
  targets: AutomationHostTarget[];
  byDevice: Record<string, DeviceAutomationsState>;
}

export interface AutomationsDetailAndRunsCache {
  ownerAccountKey: string;
  ownerGeneration: number;
  relayKey: string;
  relayGeneration: number;
  details: Record<string, AutomationDetailState>;
  runs: Record<string, AutomationRunsState>;
}

export interface AutomationsCacheStoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

const AUTOMATIONS_STORAGE_PREFIX = 'xdt.mobileAutomations.v1.';
const AUTOMATIONS_MAX_BYTES = 256 * 1024;
const AUTOMATIONS_TTL_MS = 24 * 60 * 60_000;
const AUTOMATIONS_WRITE_DELAY_MS = 400;

const digestKey = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function automationsStorageKey(accountKey: string, relayKey: string): string {
  return `${AUTOMATIONS_STORAGE_PREFIX}${digestKey(accountKey)}.${digestKey(relayKey)}`;
}

function automationsAccountPrefix(accountKey: string): string {
  return `${AUTOMATIONS_STORAGE_PREFIX}${digestKey(accountKey)}.`;
}

let automationsStorage: AutomationsCacheStoragePort | null = null;
let automationsMemoryCache: AutomationsMemoryCache | null = null;
let automationsDetailRunsCache: AutomationsDetailAndRunsCache | null = null;
let automationsScopeWriteSeq = 0;
let automationsHydratingKey: string | null = null;
let automationsWriteTimer: ReturnType<typeof setTimeout> | null = null;
let automationsDirty = false;
let pendingRemovalScope: {
  ownerAccountKey: string;
  ownerGeneration: number;
  relayKey: string;
  relayGeneration: number;
} | null = null;
let automationsVersion = 0;
const automationsCacheListeners = new Set<() => void>();

function emitAutomationsCache(): void {
  automationsVersion += 1;
  for (const listener of automationsCacheListeners) listener();
}

export function subscribeAutomationsCache(listener: () => void): () => void {
  automationsCacheListeners.add(listener);
  return () => {
    automationsCacheListeners.delete(listener);
  };
}

export function getAutomationsCacheVersion(): number {
  return automationsVersion;
}

function cancelAutomationsWriteTimer(): void {
  if (automationsWriteTimer !== null) {
    clearTimeout(automationsWriteTimer);
    automationsWriteTimer = null;
  }
}

function serializeAutomationsCache(cache: AutomationsMemoryCache): string | null {
  const byDevice: Record<string, { schedules: RemoteSchedule[] }> = {};
  for (const [deviceId, entry] of Object.entries(cache.byDevice)) {
    if (!entry.loadedOnce) continue;
    byDevice[deviceId] = { schedules: entry.schedules };
  }
  const targets = cache.targets.map((target) => ({
    deviceId: target.deviceId,
    deviceName: target.deviceName,
    online: target.online,
  }));
  const payload = JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    targets,
    byDevice,
  });
  if (utf8ByteLength(payload) <= AUTOMATIONS_MAX_BYTES) return payload;
  const trimmedDeviceIds = Object.keys(byDevice);
  while (trimmedDeviceIds.length > 0) {
    const dropped = trimmedDeviceIds.pop()!;
    delete byDevice[dropped];
    const next = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      targets,
      byDevice,
    });
    if (utf8ByteLength(next) <= AUTOMATIONS_MAX_BYTES) return next;
  }
  return null;
}

async function persistAutomationsCacheNow(): Promise<void> {
  if (!automationsStorage || !automationsDirty) return;
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) {
    automationsDirty = false;
    pendingRemovalScope = null;
    return;
  }
  const cache = automationsMemoryCache;
  if (!cache) {
    const removal = pendingRemovalScope;
    automationsDirty = false;
    pendingRemovalScope = null;
    if (
      removal
      && owner.accountKey === removal.ownerAccountKey
      && owner.generation === removal.ownerGeneration
      && coldStartRelayKey(getActiveSelfHostedRelay()) === removal.relayKey
      && getSelfHostedRelayRouteGeneration() === removal.relayGeneration
    ) {
      await automationsStorage
        .removeItem(automationsStorageKey(removal.ownerAccountKey, removal.relayKey))
        .catch(() => undefined);
    }
    return;
  }
  if (
    owner.accountKey !== cache.ownerAccountKey
    || owner.generation !== cache.ownerGeneration
    || coldStartRelayKey(getActiveSelfHostedRelay()) !== cache.relayKey
    || getSelfHostedRelayRouteGeneration() !== cache.relayGeneration
  ) {
    automationsDirty = false;
    pendingRemovalScope = null;
    return;
  }
  automationsDirty = false;
  pendingRemovalScope = null;
  const serialized = serializeAutomationsCache(cache);
  const key = automationsStorageKey(cache.ownerAccountKey, cache.relayKey);
  try {
    if (serialized) await automationsStorage.setItem(key, serialized);
    else await automationsStorage.removeItem(key);
  } catch {
  }
}

function scheduleAutomationsPersist(): void {
  automationsDirty = true;
  if (!automationsStorage) return;
  if (automationsWriteTimer !== null) return;
  automationsWriteTimer = setTimeout(() => {
    automationsWriteTimer = null;
    void persistAutomationsCacheNow();
  }, AUTOMATIONS_WRITE_DELAY_MS);
}

export function installAutomationsCacheStorage(port: AutomationsCacheStoragePort | null): void {
  automationsStorage = port;
}

export async function flushAutomationsCache(): Promise<void> {
  cancelAutomationsWriteTimer();
  await persistAutomationsCacheNow();
}

export async function activateAutomationsCacheScope(
  accountKey: string,
  relayKey: string,
): Promise<void> {
  const normalizedAccount = accountKey.trim();
  const normalizedRelay = relayKey.trim();
  if (!normalizedAccount || !normalizedRelay) {
    cancelAutomationsWriteTimer();
    automationsDirty = false;
    pendingRemovalScope = null;
    automationsScopeWriteSeq += 1;
    automationsMemoryCache = null;
    automationsDetailRunsCache = null;
    emitAutomationsCache();
    return;
  }
  const owner = getMobileAuthOwner();
  if (owner.switching) {
    cancelAutomationsWriteTimer();
    automationsDirty = false;
    pendingRemovalScope = null;
    automationsScopeWriteSeq += 1;
    automationsMemoryCache = null;
    automationsDetailRunsCache = null;
    emitAutomationsCache();
    return;
  }
  if (
    owner.accountKey !== normalizedAccount
    || coldStartRelayKey(getActiveSelfHostedRelay()) !== normalizedRelay
  ) {
    return;
  }
  const relayGen = getSelfHostedRelayRouteGeneration();
  if (
    automationsMemoryCache
    && automationsMemoryCache.ownerAccountKey === normalizedAccount
    && automationsMemoryCache.ownerGeneration === owner.generation
    && automationsMemoryCache.relayKey === normalizedRelay
    && automationsMemoryCache.relayGeneration === relayGen
  ) {
    return;
  }
  cancelAutomationsWriteTimer();
  automationsDirty = false;
  pendingRemovalScope = null;
  const activationWriteSeq = ++automationsScopeWriteSeq;
  const hadMemory = automationsMemoryCache !== null || automationsDetailRunsCache !== null;
  automationsMemoryCache = null;
  automationsDetailRunsCache = null;
  if (!automationsStorage) {
    emitAutomationsCache();
    return;
  }
  if (hadMemory) {
    emitAutomationsCache();
  }
  const key = automationsStorageKey(normalizedAccount, normalizedRelay);
  automationsHydratingKey = key;
  try {
    const raw = await automationsStorage.getItem(key);
    if (!raw) return;
    if (
      automationsScopeWriteSeq !== activationWriteSeq
      || !isMobileAuthOwnerCurrent(owner)
      || coldStartRelayKey(getActiveSelfHostedRelay()) !== normalizedRelay
      || getSelfHostedRelayRouteGeneration() !== relayGen
    ) {
      return;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.version !== 1) return;
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? parsed.updatedAt
      : 0;
    if (!updatedAt || Date.now() - updatedAt > AUTOMATIONS_TTL_MS) {
      void automationsStorage.removeItem(key).catch(() => undefined);
      return;
    }
    const rawTargets = Array.isArray(parsed.targets) ? parsed.targets : [];
    const targets: AutomationHostTarget[] = [];
    for (const item of rawTargets) {
      if (!isPlainRecord(item)) continue;
      const deviceId = typeof item.deviceId === 'string' ? item.deviceId.trim() : '';
      const deviceName = typeof item.deviceName === 'string' ? item.deviceName : '';
      if (!deviceId) continue;
      targets.push({ deviceId, deviceName, online: Boolean(item.online) });
    }
    const byDevice: Record<string, DeviceAutomationsState> = {};
    if (isPlainRecord(parsed.byDevice)) {
      for (const [deviceId, entry] of Object.entries(parsed.byDevice)) {
        if (!deviceId.trim() || !isPlainRecord(entry)) continue;
        byDevice[deviceId] = {
          schedules: normalizeScheduleList(entry.schedules),
          loading: false,
          loadedOnce: true,
          error: null,
        };
      }
    }
    if (targets.length === 0 && Object.keys(byDevice).length === 0) return;
    if (automationsMemoryCache) return;
    automationsMemoryCache = {
      ownerAccountKey: normalizedAccount,
      ownerGeneration: owner.generation,
      relayKey: normalizedRelay,
      relayGeneration: relayGen,
      targets,
      byDevice,
    };
    emitAutomationsCache();
  } catch {
  } finally {
    if (automationsHydratingKey === key && automationsScopeWriteSeq === activationWriteSeq) {
      automationsHydratingKey = null;
    }
  }
}

export async function clearAutomationsCacheAccount(accountKey: string): Promise<void> {
  const normalized = accountKey.trim();
  if (
    automationsMemoryCache?.ownerAccountKey === normalized
    || automationsDetailRunsCache?.ownerAccountKey === normalized
  ) {
    clearAutomationsMemoryCache();
  }
  if (!automationsStorage || !normalized) return;
  const prefix = automationsAccountPrefix(normalized);
  try {
    const keys = await automationsStorage.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => automationsStorage!.removeItem(key).catch(() => undefined)),
    );
  } catch {
  }
}

export async function clearPersistedAutomationsCache(): Promise<void> {
  clearAutomationsMemoryCache();
  if (!automationsStorage) return;
  try {
    const keys = await automationsStorage.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(AUTOMATIONS_STORAGE_PREFIX))
        .map((key) => automationsStorage!.removeItem(key).catch(() => undefined)),
    );
  } catch {
  }
}

export function clearAutomationsMemoryCache(): void {
  cancelAutomationsWriteTimer();
  automationsDirty = false;
  pendingRemovalScope = null;
  automationsScopeWriteSeq += 1;
  automationsHydratingKey = null;
  automationsMemoryCache = null;
  automationsDetailRunsCache = null;
  emitAutomationsCache();
}

export function readAutomationsMemoryCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
): AutomationsMemoryCache | null {
  if (
    !automationsMemoryCache ||
    automationsMemoryCache.ownerAccountKey !== owner.accountKey ||
    automationsMemoryCache.ownerGeneration !== owner.generation ||
    automationsMemoryCache.relayKey !== relayKey ||
    automationsMemoryCache.relayGeneration !== relayGeneration
  ) {
    return null;
  }
  return automationsMemoryCache;
}

export function syncAutomationsMemoryCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
  targets: AutomationHostTarget[],
  byDevice: Record<string, DeviceAutomationsState>,
): void {
  if (owner.switching || !owner.accountKey.trim()) return;
  if (
    !isMobileAuthOwnerCurrent(owner)
    || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKey
    || getSelfHostedRelayRouteGeneration() !== relayGeneration
  ) {
    return;
  }
  automationsScopeWriteSeq += 1;
  if (targets.length === 0 && Object.keys(byDevice).length === 0) {
    const storageKey = automationsStorageKey(owner.accountKey, relayKey);
    const hasMemoryForScope = Boolean(
      automationsMemoryCache
      && automationsMemoryCache.ownerAccountKey === owner.accountKey
      && automationsMemoryCache.ownerGeneration === owner.generation
      && automationsMemoryCache.relayKey === relayKey
      && automationsMemoryCache.relayGeneration === relayGeneration,
    );
    if (hasMemoryForScope || automationsHydratingKey === storageKey) {
      automationsMemoryCache = null;
      automationsHydratingKey = null;
      pendingRemovalScope = {
        ownerAccountKey: owner.accountKey,
        ownerGeneration: owner.generation,
        relayKey,
        relayGeneration,
      };
      scheduleAutomationsPersist();
    }
    return;
  }
  pendingRemovalScope = null;
  automationsMemoryCache = {
    ownerAccountKey: owner.accountKey,
    ownerGeneration: owner.generation,
    relayKey,
    relayGeneration,
    targets,
    byDevice,
  };
  scheduleAutomationsPersist();
}

export function readDetailRunsCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
): AutomationsDetailAndRunsCache | null {
  if (
    !automationsDetailRunsCache ||
    automationsDetailRunsCache.ownerAccountKey !== owner.accountKey ||
    automationsDetailRunsCache.ownerGeneration !== owner.generation ||
    automationsDetailRunsCache.relayKey !== relayKey ||
    automationsDetailRunsCache.relayGeneration !== relayGeneration
  ) {
    return null;
  }
  return automationsDetailRunsCache;
}

export function writeDetailRunsCache(
  owner: MobileAuthOwnerGeneration,
  relayKey: string,
  relayGeneration: number,
  patch: {
    details?: Record<string, AutomationDetailState>;
    runs?: Record<string, AutomationRunsState>;
  },
): void {
  if (owner.switching || !owner.accountKey.trim()) return;
  if (
    !isMobileAuthOwnerCurrent(owner)
    || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKey
    || getSelfHostedRelayRouteGeneration() !== relayGeneration
  ) {
    return;
  }
  const existing = readDetailRunsCache(owner, relayKey, relayGeneration);
  const sanitizeDetails = (records: Record<string, AutomationDetailState>) => {
    const out: Record<string, AutomationDetailState> = {};
    for (const [k, v] of Object.entries(records)) {
      if (v.schedule) out[k] = { schedule: v.schedule, loading: false, error: null };
    }
    return out;
  };
  const sanitizeRuns = (records: Record<string, AutomationRunsState>) => {
    const out: Record<string, AutomationRunsState> = {};
    for (const [k, v] of Object.entries(records)) {
      if (!v.error && !v.loading) {
        out[k] = {
          runs: v.runs,
          loading: false,
          loadingMore: false,
          error: null,
          limit: v.limit,
          hasMore: v.hasMore,
        };
      }
    }
    return out;
  };
  automationsDetailRunsCache = {
    ownerAccountKey: owner.accountKey,
    ownerGeneration: owner.generation,
    relayKey,
    relayGeneration,
    details: patch.details ? sanitizeDetails(patch.details) : (existing?.details ?? {}),
    runs: patch.runs ? sanitizeRuns(patch.runs) : (existing?.runs ?? {}),
  };
}

export function deleteDetailRunsCacheKey(
  key: string,
  scope?: {
    owner: MobileAuthOwnerGeneration;
    relayKey: string;
    relayGeneration: number;
  },
): void {
  if (!automationsDetailRunsCache) return;
  if (scope) {
    if (
      !isMobileAuthOwnerCurrent(scope.owner)
      || coldStartRelayKey(getActiveSelfHostedRelay()) !== scope.relayKey
      || getSelfHostedRelayRouteGeneration() !== scope.relayGeneration
      || automationsDetailRunsCache.ownerAccountKey !== scope.owner.accountKey
      || automationsDetailRunsCache.ownerGeneration !== scope.owner.generation
      || automationsDetailRunsCache.relayKey !== scope.relayKey
      || automationsDetailRunsCache.relayGeneration !== scope.relayGeneration
    ) {
      return;
    }
  }
  delete automationsDetailRunsCache.details[key];
  delete automationsDetailRunsCache.runs[key];
}

subscribeMobileAuthOwner(() => {
  clearAutomationsMemoryCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearAutomationsMemoryCache();
});

registerBackgroundCacheFlusher('automations', flushAutomationsCache);
