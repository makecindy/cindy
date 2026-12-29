import { isDeepStrictEqual } from 'node:util';
import { BYOK_CREDENTIALS_PATH, BYOK_PROVIDERS_PATHS, isByokImageMode, parseByokProvidersResponse, type ProviderView } from '@cindy/model-providers';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { setManagedProviders } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { beginProviderRouteMutation } from '../../../desktop/src/main/maker-host/provider-route.js';
import { byokCacheKey, createByokCache, parseByokCache, type ByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import { setByokCredentialReader, setByokEndpointReader, setByokManagedProviderReader } from '../../../desktop/src/main/model-access/byokCredentials.js';
import { buildByokPricing, setByokPricing } from '../../../desktop/src/main/model-access/byokPricing.js';
import { BYOK_ERROR_CODES, byokCodexHostState, byokCredentialRevisionState, byokDispatchState, invalidateByokRequestDeltaGateways, projectByokProviders } from '../../../desktop/src/main/model-access/byokProvider.js';
import type { ByokConnection, ByokDirectoryProvider, ByokOwner } from '../../../desktop/src/main/model-access/byokSync.js';
import { cindyAutoModelIdsChanged } from '../../../desktop/src/main/model-access/modelsSyncRefresh.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';
import type { HostByokMediaDirectory } from './byok-projection.js';
import { createHostByokCoordinator, type HostByokProfileMode, type HostByokSnapshotSource } from './byokSyncCore.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import type { HostCodexCustomProviderHostChange } from './provider-admin.js';

const log = createLogger('host-byok-runtime');
const BYOK_CACHE_KEY_RE = /^byok_cache_[a-f0-9]{64}$/;
const BYOK_CACHE_TTL_MS = 86_400_000;
const BYOK_READ_REFRESH_INTERVAL_MS = 60_000;

function readExpiredCacheProviderIds(owner: ByokOwner, raw: string): string[] {
  if (!owner.cacheScope) return [];
  const saved = JSON.parse(raw) as Record<string, unknown>;
  if (saved?.scope !== owner.cacheScope || saved?.organizationId !== owner.organizationId) return [];
  const capabilities =
    Array.isArray(saved.capabilities) && saved.capabilities.every((item): item is string => typeof item === 'string')
      ? saved.capabilities
      : [];
  const catalog = parseByokProvidersResponse(saved.catalog, capabilities, true);
  if (!catalog.ok || catalog.value.organizationId !== owner.organizationId) return [];
  return catalog.value.providers.map((provider) => provider.id);
}

export interface HostByokCredentialStore extends HostByokSnapshotSource {
  read(key: string): string | null;
  write(key: string, value: string, assertCommit?: () => void): void;
}

export interface HostByokRuntimeOptions {
  ownerId: string;
  credentials: HostByokCredentialStore;
  profileMode: HostByokProfileMode;
  serverApi: <T>(path: string, options: ApiFetchOptions & { authAdmission?: () => boolean }) => Promise<T>;
  modelAccessApiBaseUrl: () => string | null | undefined;
  isProfileHeld?: () => boolean;
  profileHoldReason?: () => ProfileHold | null;
  profileHoldGeneration?: () => number;
  assertWritable?: () => void;
  beforeDispatch?: () => (() => void) | undefined;
  onStatusChange?: (status: ByokStatus) => void;
  onReadyCredentialsChanged?: () => void;
  onCatalogChanged?: () => void;
  onPricingChanged?: () => void;
  onCodexRoutesChanged?: () => void;
  onCindyAutoModelsChanged?: () => void;
  now?: () => number;
}

export interface HostByokSurface {
  readonly identity: object;
  setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number): unknown;
  getStatus(): Promise<ByokStatus>;
  getDisplayProviders(onUnavailable?: () => void): Promise<ProviderView[]>;
  readMedia(): Promise<HostByokMediaDirectory | null>;
  peekMedia(): HostByokMediaDirectory | null;
  refreshMedia(): Promise<void>;
  sync(signal?: AbortSignal): Promise<boolean | void>;
}

let activeBinder: symbol | null = null;

export function createHostByokCodexRefresher(ports: {
  getCodexHostChange: () => HostCodexCustomProviderHostChange | null;
  assertWritable: () => void;
  isCurrent?: () => boolean;
}): () => void {
  let queued = false;
  let running = false;
  return () => {
    queued = true;
    if (running) return;
    running = true;
    void (async () => {
      try {
        while (queued) {
          queued = false;
          if (ports.isCurrent && !ports.isCurrent()) break;
          const hostChange = ports.getCodexHostChange();
          if (!hostChange) continue;
          let prepared: Awaited<ReturnType<HostCodexCustomProviderHostChange['prepare']>> | null = null;
          try {
            prepared = await hostChange.prepare(ports.assertWritable);
            await prepared.finalize();
          } catch {
            try { prepared?.cancel(); } catch {}
            log.warn('Codex Host refresh after enterprise provider change failed');
          }
        }
      } finally {
        running = false;
      }
    })();
  };
}

export function createHostByokRuntime(options: HostByokRuntimeOptions) {
  const now = options.now ?? Date.now;
  const isExclusive = options.profileMode === 'exclusive';
  const storagePrefix = ownerStoragePrefix(options.ownerId);
  const binder = Symbol('host-byok-runtime');
  const heldReason = (): ProfileHold | null =>
    options.profileHoldReason?.() ?? (options.isProfileHeld?.() ? 'Profile is currently held for desktop' : null);
  const isHeld = () => heldReason() !== null;
  const holdGeneration = () => options.profileHoldGeneration?.() ?? 0;

  let closed = false;
  let ownerIdentity: object = {};
  let activeOwnerParams: { userId: string; realm: string; orgId: string; generation: number } | null = null;
  let lastOwnerKey: string | null = null;
  let deferredSync = false;
  let lastSyncAttemptAt: number | null = null;
  let activeSyncToken: symbol | null = null;
  let inNotification = false;
  let inOwnerReset = false;
  let suppressCacheLoad = false;
  let loadedFromCache = false;
  let installed: readonly ByokConnection[] = [];
  let installedDirectory: readonly ByokDirectoryProvider[] = [];
  let expiredProviderIds: ReadonlySet<string> = new Set();
  let cachedExpiresAt: number | null = null;
  let pendingCacheExpiresAt: number | null = null;
  let cacheExpired = false;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const isCacheExpired = () => cacheExpired || (cachedExpiresAt !== null && now() > cachedExpiresAt);

  const clearExpiryTimer = () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = null;
  };

  const scheduleExpiryTimer = () => {
    clearExpiryTimer();
    if (!isExclusive || closed || cachedExpiresAt === null) return;
    const delayMs = Math.max(0, cachedExpiresAt - now()) + 1;
    if (delayMs > 2_147_483_647) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (!expireCachedIfNeeded(true)) scheduleExpiryTimer();
    }, delayMs);
    expiryTimer.unref?.();
  };

  const applyReplacement = (
    owner: ByokOwner | null,
    connections: readonly ByokConnection[],
    directory: readonly ByokDirectoryProvider[] = connections.map((entry) => entry.provider),
    _live = false,
    paused: ReadonlySet<string> = new Set(),
  ) => {
    const fromCache = loadedFromCache;
    loadedFromCache = false;
    const networkSync = !closed && !inOwnerReset && !fromCache && owner !== null;
    const clearing = closed || !owner || (directory.length === 0 && connections.length === 0);
    const nextConnections = clearing ? [] : connections;
    const nextDirectory = clearing ? [] : directory;
    cachedExpiresAt = clearing ? null : fromCache ? pendingCacheExpiresAt : now() + BYOK_CACHE_TTL_MS;
    pendingCacheExpiresAt = null;
    if (networkSync || (!clearing && fromCache)) {
      cacheExpired = false;
      expiredProviderIds = new Set();
    }
    scheduleExpiryTimer();

    if (isDeepStrictEqual(installed, nextConnections) && isDeepStrictEqual(installedDirectory, nextDirectory)) return;

    const cindyAutoChanged = cindyAutoModelIdsChanged(
      installedDirectory.flatMap((provider) => provider.models),
      nextDirectory.flatMap((provider) => provider.models),
    );
    const previousDispatchById = new Map(byokDispatchState(installedDirectory, installed).map((state) => [state.providerId, state]));
    const nextDispatchById = new Map(byokDispatchState(nextDirectory, nextConnections).map((state) => [state.providerId, state]));
    const previousCodexState = byokCodexHostState(installedDirectory, installed);
    const nextProviders = projectByokProviders(nextDirectory, nextConnections, paused);
    const nextPricing = buildByokPricing(nextDirectory);

    const changedIds = [...new Set([...previousDispatchById.keys(), ...nextDispatchById.keys()])].filter(
      (id) => !isDeepStrictEqual(previousDispatchById.get(id), nextDispatchById.get(id)),
    );
    const gates = changedIds.map(beginProviderRouteMutation);
    if (activeBinder === binder) invalidateByokRequestDeltaGateways(previousDispatchById, changedIds);
    const previous = installed;

    try {
      installed = structuredClone(nextConnections);
      installedDirectory = structuredClone(nextDirectory);
      if (activeBinder === binder) {
        setByokPricing(nextPricing);
        setManagedProviders(nextProviders);
      }
      for (const [index, gate] of gates.entries()) {
        const id = changedIds[index]!;
        if (!isDeepStrictEqual(byokCredentialRevisionState(previousDispatchById.get(id)), byokCredentialRevisionState(nextDispatchById.get(id)))) {
          gate.commit();
        }
      }
    } catch (error) {
      if (nextDirectory.length === 0 && nextConnections.length === 0) {
        installed = [];
        installedDirectory = [];
        if (activeBinder === binder) setByokPricing({});
        for (const gate of gates) gate.commit();
        log.warn('cleared enterprise credentials despite a catalog notification failure');
      } else {
        installed = previous.filter((entry) => nextConnections.some((candidate) => isDeepStrictEqual(entry, candidate)));
        installedDirectory = structuredClone(nextDirectory);
        if (activeBinder === binder) setByokPricing(nextPricing);
        for (const gate of gates) gate.commit();
        if (activeBinder === binder) setManagedProviders(projectByokProviders(nextDirectory, installed, paused));
        throw error;
      }
    } finally {
      for (const gate of gates) gate();
      if (!closed && !isDeepStrictEqual(previousCodexState, byokCodexHostState(installedDirectory, installed))) {
        const wasInNotification = inNotification;
        inNotification = true;
        try { options.onCodexRoutesChanged?.(); } catch { log.warn('Codex Host refresh notification failed'); }
        finally { inNotification = wasInNotification; }
      }
    }

    if (closed) return;
    const wasInNotification = inNotification;
    inNotification = true;
    try {
      try { options.onCatalogChanged?.(); } catch { log.warn('enterprise catalog change notification failed'); }
      try { options.onPricingChanged?.(); } catch { log.warn('enterprise reference price notification failed'); }
      if (cindyAutoChanged) {
        try { options.onCindyAutoModelsChanged?.(); } catch { log.warn('Cindy Auto refresh notification failed'); }
      }
    } finally {
      inNotification = wasInNotification;
    }
  };

  const expireCachedIfNeeded = (resyncOnTransition = false): boolean => {
    if (!isCacheExpired()) return false;
    if (cacheExpired && installed.length === 0 && installedDirectory.length === 0) return true;
    const priorIds = new Set([...expiredProviderIds, ...installedDirectory.map((provider) => provider.id)]);
    cacheExpired = true;
    expiredProviderIds = priorIds;
    cachedExpiresAt = null;
    lastSyncAttemptAt = null;
    activeSyncToken = null;
    clearExpiryTimer();
    const ownerSnapshot = activeOwnerParams;
    inOwnerReset = true;
    suppressCacheLoad = true;
    try {
      coordinator.setOwner(null, null, null, 0);
      if (ownerSnapshot) {
        coordinator.setOwner(ownerSnapshot.userId, ownerSnapshot.realm, ownerSnapshot.orgId, ownerSnapshot.generation);
      }
    } finally {
      suppressCacheLoad = false;
      inOwnerReset = false;
    }
    if (resyncOnTransition && !closed && activeOwnerParams) {
      if (isHeld()) deferredSync = true;
      else syncBackground(0);
    }
    return true;
  };

  const cache: ByokCache | undefined = isExclusive
    ? (() => {
        const read = (key: string) => (closed || !BYOK_CACHE_KEY_RE.test(key) ? null : options.credentials.read(storagePrefix + key));
        const base = createByokCache({
          read,
          write(key, value) {
            if (closed || isHeld() || !activeOwnerParams || !BYOK_CACHE_KEY_RE.test(key)) return false;
            const startIdentity = coordinator.identity;
            const startGeneration = holdGeneration();
            const outerCheck = options.beforeDispatch?.();
            const assertCommit = () => {
              if (closed || coordinator.identity !== startIdentity) throw new Error('BYOK_OWNER_CHANGED');
              const hold = heldReason();
              if (hold !== null || holdGeneration() !== startGeneration) throw holdError(hold ?? 'Profile write authority changed');
              outerCheck?.();
              options.assertWritable?.();
            };
            assertCommit();
            options.credentials.write(storagePrefix + key, value, assertCommit);
            return true;
          },
        }, now);
        return {
          ...base,
          load(owner) {
            pendingCacheExpiresAt = null;
            loadedFromCache = false;
            if (closed || suppressCacheLoad || !owner.cacheScope) return null;
            try {
              const raw = read(byokCacheKey(owner));
              if (!raw) return null;
              const saved = parseByokCache(owner, raw, now);
              if (!saved) {
                const expiredIds = readExpiredCacheProviderIds(owner, raw);
                if (expiredIds.length > 0) expiredProviderIds = new Set([...expiredProviderIds, ...expiredIds]);
                return null;
              }
              pendingCacheExpiresAt = saved.expiresAt;
              loadedFromCache = true;
              return { catalog: saved.catalog, connections: saved.connections, capabilities: saved.capabilities };
            } catch {
              return null;
            }
          },
        };
      })()
    : undefined;

  if (isExclusive) {
    activeBinder = binder;
    setByokCredentialReader((providerId, agent) => {
      if (closed || isCacheExpired()) return null;
      const connection = installed.find((entry) => entry.provider.id === providerId);
      if (!connection) return null;
      if (agent === 'media') {
        return !connection.provider.upstreamAccess && connection.provider.mediaModels?.length ? connection.credential.apiKey : null;
      }
      if (agent === 'image') {
        return connection.provider.models.some((model) => isByokImageMode(model.mode)) ? connection.credential.apiKey : null;
      }
      if (agent !== 'pi' && agent !== 'codex' && agent !== 'claude-code') return null;
      return connection.provider.models.some((model) => model.agents?.includes(agent)) ? connection.credential.apiKey : null;
    });
    setByokEndpointReader((providerId) =>
      closed || isCacheExpired() ? null : installed.find((entry) => entry.provider.id === providerId)?.credential.endpoint ?? null);
    setByokManagedProviderReader((providerId) => {
      if (closed) return false;
      return installedDirectory.some((provider) => provider.id === providerId) || expiredProviderIds.has(providerId);
    });
  }

  const coordinator = createHostByokCoordinator({
    ownerId: options.ownerId,
    store: options.credentials,
    profileMode: options.profileMode,
    isProfileHeld: options.isProfileHeld,
    profileHoldReason: options.profileHoldReason,
    profileHoldGeneration: options.profileHoldGeneration,
    onStatusChange: options.onStatusChange,
    onReadyCredentialsChanged: () => {
      try { options.onReadyCredentialsChanged?.(); }
      catch { log.warn('enterprise credential readiness notification failed'); }
    },
    now,
    executor: isExclusive
      ? {
          cache,
          fetch: async (requestPath, requestOptions) => {
            const baseUrl = options.modelAccessApiBaseUrl()?.trim();
            if (!baseUrl) throw new Error('Model access endpoint is unavailable');
            const logLabel = (BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)
              ? '/api/model-access/byok/providers'
              : requestPath === BYOK_CREDENTIALS_PATH
                ? '/api/model-access/byok/credentials'
                : '/api/model-access/byok';
            const startedAt = now();
            const startIdentity = coordinator.identity;
            const startHoldGeneration = holdGeneration();
            const outerBeforeDispatch = options.beforeDispatch?.();
            const beforeDispatch = () => {
              if (closed || coordinator.identity !== startIdentity) throw new Error('BYOK_OWNER_CHANGED');
              const hold = heldReason();
              if (hold !== null || holdGeneration() !== startHoldGeneration) throw holdError(hold ?? 'Profile write authority changed');
              outerBeforeDispatch?.();
            };
            const response = await options.serverApi(requestPath, {
              ...requestOptions,
              baseUrl,
              redactErrorDetails: true,
              logLabel,
              allowedRedactedErrorCodes: BYOK_ERROR_CODES,
              timeoutMs: 20_000,
              beforeDispatch,
              authAdmission: () => { beforeDispatch(); return true; },
            });
            log.debug('host.byok.sync.request_succeeded', { path: logLabel, elapsedMs: now() - startedAt });
            return response;
          },
          replace: (owner, connections, directory, live, _authoritative, paused) => {
            applyReplacement(owner, connections, directory, live, paused);
          },
        }
      : null,
  });

  function runTrackedSync(signal: AbortSignal | undefined, ownToken: symbol | null): Promise<boolean> {
    const startIdentity = coordinator.identity;
    const startHoldGen = holdGeneration();
    const previousAttemptAt = lastSyncAttemptAt;
    const currentTime = now();
    lastSyncAttemptAt = currentTime;
    if (ownToken) activeSyncToken = ownToken;
    return coordinator.sync(signal, 0).then(
      (result) => {
        if (!closed && coordinator.identity === startIdentity && !isHeld() && holdGeneration() === startHoldGen) {
          lastSyncAttemptAt = now();
        }
        return result;
      },
      (error) => {
        if (
          !closed &&
          coordinator.identity === startIdentity &&
          (isHeld() || holdGeneration() !== startHoldGen) &&
          lastSyncAttemptAt === currentTime
        ) {
          lastSyncAttemptAt = previousAttemptAt;
        }
        throw error;
      },
    ).finally(() => {
      if (ownToken && activeSyncToken === ownToken) activeSyncToken = null;
    });
  }

  function syncBackground(minimumIntervalMs = 0): void {
    if (!isExclusive || closed || !activeOwnerParams || inNotification) return;
    if (isHeld()) {
      deferredSync = true;
      return;
    }
    expireCachedIfNeeded(false);
    if (activeSyncToken !== null) return;
    const currentTime = now();
    if (
      minimumIntervalMs > 0 &&
      lastSyncAttemptAt !== null &&
      currentTime >= lastSyncAttemptAt &&
      currentTime - lastSyncAttemptAt < minimumIntervalMs
    ) {
      return;
    }
    deferredSync = false;
    void runTrackedSync(undefined, Symbol('byok-sync')).catch(() => undefined);
  }

  return {
    get identity() { return isExclusive ? ownerIdentity : coordinator.identity; },
    get profileMode() { return options.profileMode; },
    hasReadyCredentials: () => isExclusive && !closed && !isCacheExpired() && coordinator.hasReadyCredentials(),
    setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number): boolean {
      if (closed) return false;
      const cacheScope = userId && realm && orgId ? JSON.stringify([userId, realm, orgId]) : null;
      const nextKey = cacheScope ? JSON.stringify([generation, cacheScope]) : null;
      const changed = nextKey !== lastOwnerKey;
      lastOwnerKey = nextKey;
      activeOwnerParams = userId && realm && orgId ? { userId, realm, orgId, generation } : null;
      if (changed) {
        ownerIdentity = {};
        cacheExpired = false;
        expiredProviderIds = new Set();
        lastSyncAttemptAt = null;
        activeSyncToken = null;
        clearExpiryTimer();
      }
      if (!activeOwnerParams) deferredSync = false;
      inOwnerReset = true;
      try {
        coordinator.setOwner(userId, realm, orgId, generation);
      } finally {
        inOwnerReset = false;
      }
      return changed;
    },
    async getStatus(): Promise<ByokStatus> {
      if (isExclusive) {
        const expired = expireCachedIfNeeded(true);
        syncBackground(BYOK_READ_REFRESH_INTERVAL_MS);
        if (expired) return { state: 'failed', providers: [] };
      }
      return coordinator.getStatus();
    },
    async getDisplayProviders(onUnavailable?: () => void): Promise<ProviderView[]> {
      if (isExclusive) {
        const expired = expireCachedIfNeeded(true);
        syncBackground(BYOK_READ_REFRESH_INTERVAL_MS);
        if (expired) return [];
      }
      return coordinator.getDisplayProviders(onUnavailable);
    },
    peekMedia: (): HostByokMediaDirectory | null => (closed || (isExclusive && expireCachedIfNeeded(true)) ? null : coordinator.readMedia()),
    readMedia: async (): Promise<HostByokMediaDirectory | null> => (closed || (isExclusive && expireCachedIfNeeded(true)) ? null : coordinator.awaitMedia()),
    refreshMedia: async (): Promise<void> => {
      if (closed) return;
      if (isExclusive) expireCachedIfNeeded(false);
      await coordinator.refreshMedia();
    },
    async sync(signal?: AbortSignal): Promise<boolean> {
      if (closed) return coordinator.sync(signal);
      if (isHeld()) {
        if (isExclusive && activeOwnerParams) deferredSync = true;
        return coordinator.sync(signal);
      }
      if (isExclusive) expireCachedIfNeeded(false);
      deferredSync = false;
      if (!isExclusive || !activeOwnerParams) return coordinator.sync(signal);
      return runTrackedSync(signal, activeSyncToken === null ? Symbol('byok-sync') : null);
    },
    syncBackground,
    cancel: () => {
      activeSyncToken = null;
      coordinator.cancel();
    },
    notifyWriteAuthorityLost() {
      activeSyncToken = null;
      if (isExclusive && activeOwnerParams) deferredSync = true;
      coordinator.notifyWriteAuthorityLost();
    },
    resumeAfterProfileHold() {
      if (!isExclusive || closed || isHeld() || !activeOwnerParams) return;
      if (deferredSync || isCacheExpired()) syncBackground(0);
    },
    close() {
      if (closed) return;
      closed = true;
      ownerIdentity = {};
      activeOwnerParams = null;
      lastOwnerKey = null;
      deferredSync = false;
      lastSyncAttemptAt = null;
      activeSyncToken = null;
      cachedExpiresAt = null;
      pendingCacheExpiresAt = null;
      cacheExpired = false;
      expiredProviderIds = new Set();
      clearExpiryTimer();
      inOwnerReset = true;
      try {
        coordinator.close();
        applyReplacement(null, [], [], false);
      } finally {
        inOwnerReset = false;
      }
      if (activeBinder === binder) {
        activeBinder = null;
        setByokCredentialReader(() => null);
        setByokEndpointReader(() => null);
        setByokManagedProviderReader(() => false);
        setManagedProviders([]);
        setByokPricing({});
      }
    },
  };
}

export type HostByokRuntime = ReturnType<typeof createHostByokRuntime>;
