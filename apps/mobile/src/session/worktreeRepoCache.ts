import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { MobileWorktreeDetectCwdResult } from '@/device-link/mobileMakerTransport';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import type { MobileBranchSyncStatus } from './useMobileBranchSync';
import type { MobileCheckoutStatus } from './useMobileCheckout';

export interface WorktreeRepoCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

export interface CachedWorktreeBranches {
  branches: string[];
  remoteDefaultBranch?: string;
  remoteBranches?: string[];
  fetchedAt: number;
}

interface CachedEntry<T> {
  value: T;
  fetchedAt: number;
  deviceId: string;
  repoKey: string;
}

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 10 * 60 * 1000;

const detectCwdCache = new Map<string, CachedEntry<MobileWorktreeDetectCwdResult>>();
const branchListCache = new Map<string, CachedEntry<CachedWorktreeBranches>>();
const branchSyncStatusCache = new Map<string, CachedEntry<MobileBranchSyncStatus>>();
const checkoutStatusCache = new Map<string, CachedEntry<MobileCheckoutStatus>>();

let lastObservedOwnerKey = '';
let lastObservedOwnerGeneration = -1;
let lastObservedRelayKey = '';
let lastObservedRelayGeneration = -1;

function normalizePathKey(value: string): string {
  return value.trim().replace(/[\\/]+$/, '');
}

function currentRelayKey(): string {
  return coldStartRelayKey(getActiveSelfHostedRelay());
}

function ensureScopeFresh(): void {
  const owner = getMobileAuthOwner();
  const relayKey = currentRelayKey();
  const relayGen = getSelfHostedRelayRouteGeneration();
  if (
    owner.accountKey !== lastObservedOwnerKey
    || owner.generation !== lastObservedOwnerGeneration
    || relayKey !== lastObservedRelayKey
    || relayGen !== lastObservedRelayGeneration
  ) {
    clearWorktreeRepoCache();
    lastObservedOwnerKey = owner.accountKey;
    lastObservedOwnerGeneration = owner.generation;
    lastObservedRelayKey = relayKey;
    lastObservedRelayGeneration = relayGen;
  }
}

export function clearWorktreeRepoCache(): void {
  detectCwdCache.clear();
  branchListCache.clear();
  branchSyncStatusCache.clear();
  checkoutStatusCache.clear();
}

export function captureWorktreeRepoCacheScope(): WorktreeRepoCacheScope | null {
  ensureScopeFresh();
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: currentRelayKey(),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

export function isWorktreeRepoCacheScopeCurrent(
  scope: WorktreeRepoCacheScope | null,
): scope is WorktreeRepoCacheScope {
  if (!scope) return false;
  if (!isMobileAuthOwnerCurrent(scope.owner)) return false;
  return (
    currentRelayKey() === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function scopePrefix(scope: WorktreeRepoCacheScope): string {
  return `${scope.owner.accountKey}\u0000${scope.owner.generation}\u0000${scope.relayKey}\u0000${scope.relayGeneration}`;
}

function setBounded<T>(
  map: Map<string, CachedEntry<T>>,
  key: string,
  entry: CachedEntry<T>,
): void {
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

function readFresh<T>(
  map: Map<string, CachedEntry<T>>,
  key: string,
  now = Date.now(),
): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (now - entry.fetchedAt > CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

export function getCachedWorktreeDetectCwd(
  deviceId: string | null | undefined,
  cwd: string | null | undefined,
  now = Date.now(),
): MobileWorktreeDetectCwdResult | null {
  const scope = captureWorktreeRepoCacheScope();
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedCwd = cwd ? normalizePathKey(cwd) : '';
  if (!scope || !normalizedDevice || !normalizedCwd) return null;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedCwd}`;
  return readFresh(detectCwdCache, key, now);
}

export function putCachedWorktreeDetectCwd(
  scope: WorktreeRepoCacheScope | null,
  deviceId: string | null | undefined,
  cwd: string | null | undefined,
  result: MobileWorktreeDetectCwdResult,
  now = Date.now(),
): void {
  if (!isWorktreeRepoCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedCwd = cwd ? normalizePathKey(cwd) : '';
  if (!normalizedDevice || !normalizedCwd) return;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedCwd}`;
  setBounded(detectCwdCache, key, {
    value: { ...result },
    fetchedAt: now,
    deviceId: normalizedDevice,
    repoKey: normalizedCwd,
  });
}

export function getCachedWorktreeBranches(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  now = Date.now(),
): CachedWorktreeBranches | null {
  const scope = captureWorktreeRepoCacheScope();
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  if (!scope || !normalizedDevice || !normalizedRepo) return null;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}`;
  return readFresh(branchListCache, key, now);
}

export function putCachedWorktreeBranches(
  scope: WorktreeRepoCacheScope | null,
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  data: {
    branches: string[];
    remoteDefaultBranch?: string;
    remoteBranches?: string[];
  },
  now = Date.now(),
): void {
  if (!isWorktreeRepoCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  if (!normalizedDevice || !normalizedRepo) return;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}`;
  setBounded(branchListCache, key, {
    value: {
      branches: [...data.branches],
      remoteDefaultBranch: data.remoteDefaultBranch,
      remoteBranches: data.remoteBranches ? [...data.remoteBranches] : undefined,
      fetchedAt: now,
    },
    fetchedAt: now,
    deviceId: normalizedDevice,
    repoKey: normalizedRepo,
  });
}

export function getCachedBranchSyncStatus(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  branch: string | null | undefined,
  now = Date.now(),
): MobileBranchSyncStatus | null {
  const scope = captureWorktreeRepoCacheScope();
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  const normalizedBranch = branch?.trim() ?? '';
  if (!scope || !normalizedDevice || !normalizedRepo || !normalizedBranch) return null;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}\u0000${normalizedBranch}`;
  return readFresh(branchSyncStatusCache, key, now);
}

export function putCachedBranchSyncStatus(
  scope: WorktreeRepoCacheScope | null,
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  branch: string | null | undefined,
  status: MobileBranchSyncStatus,
  now = Date.now(),
): void {
  if (!isWorktreeRepoCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  const normalizedBranch = branch?.trim() ?? '';
  if (!normalizedDevice || !normalizedRepo || !normalizedBranch) return;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}\u0000${normalizedBranch}`;
  setBounded(branchSyncStatusCache, key, {
    value: { ...status },
    fetchedAt: now,
    deviceId: normalizedDevice,
    repoKey: normalizedRepo,
  });
}

export function getCachedCheckoutStatus(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  now = Date.now(),
): MobileCheckoutStatus | null {
  const scope = captureWorktreeRepoCacheScope();
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  if (!scope || !normalizedDevice || !normalizedRepo) return null;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}`;
  return readFresh(checkoutStatusCache, key, now);
}

export function putCachedCheckoutStatus(
  scope: WorktreeRepoCacheScope | null,
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
  status: MobileCheckoutStatus,
  now = Date.now(),
): void {
  if (!isWorktreeRepoCacheScopeCurrent(scope)) return;
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  if (!normalizedDevice || !normalizedRepo) return;
  const key = `${scopePrefix(scope)}\u0000${normalizedDevice}\u0000${normalizedRepo}`;
  setBounded(checkoutStatusCache, key, {
    value: {
      ...status,
      files: [...status.files],
      sessions: [...status.sessions],
      occupied: [...status.occupied],
      stashes: [...status.stashes],
    },
    fetchedAt: now,
    deviceId: normalizedDevice,
    repoKey: normalizedRepo,
  });
}

export function invalidateWorktreeRepoCache(
  deviceId: string | null | undefined,
  baseRepo: string | null | undefined,
): void {
  const normalizedDevice = deviceId?.trim() ?? '';
  const normalizedRepo = baseRepo ? normalizePathKey(baseRepo) : '';
  if (!normalizedDevice || !normalizedRepo) return;
  for (const [key, entry] of branchListCache.entries()) {
    if (entry.deviceId === normalizedDevice && entry.repoKey === normalizedRepo) {
      branchListCache.delete(key);
    }
  }
  for (const [key, entry] of branchSyncStatusCache.entries()) {
    if (entry.deviceId === normalizedDevice && entry.repoKey === normalizedRepo) {
      branchSyncStatusCache.delete(key);
    }
  }
  for (const [key, entry] of checkoutStatusCache.entries()) {
    if (entry.deviceId === normalizedDevice && entry.repoKey === normalizedRepo) {
      checkoutStatusCache.delete(key);
    }
  }
}

subscribeMobileAuthOwner(() => {
  clearWorktreeRepoCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearWorktreeRepoCache();
});
