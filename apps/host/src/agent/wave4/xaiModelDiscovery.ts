import { discardXaiModelsDiskCache, loadXaiModelsFromDiskCache, refreshXaiModelsFromHttp, type XaiModelDiscoveryDeps } from '../../../../desktop/src/main/maker-host/model-discovery/xaiDiscoveryCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getNativeProviderAuthSource } from '../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { setXaiDiscoveredModels, type XaiDiscoveredModel } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { subscriptionAccountKind } from '../../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { createXaiAuthInvalidationHost } from '../../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import type { GrokAccessTokenOptions } from '../../../../desktop/src/main/maker-host/grok-oauth-login.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';

type XaiAuthPorts = Parameters<typeof createXaiAuthInvalidationHost>[0];

export interface HostXaiModelDiscoveryPorts {
  grok: XaiAuthPorts & {
    hasGrokOAuthLogin(providerId?: string): boolean;
    getGrokAccessToken(providerId?: string, options?: GrokAccessTokenOptions): Promise<string>;
  };
  fetchImpl: typeof fetch;
  accountIds(): readonly string[];
  isCurrent(): boolean;
  isHeld?(): boolean;
  apply?(models: readonly XaiDiscoveredModel[], providerId: string): void;
  clear?(providerId: string): void;
  overrides?: Partial<XaiModelDiscoveryDeps>;
}

const log = createLogger('host-xai-model-discovery');

class ProfileHeldInterruption extends Error {}

export function createHostXaiModelDiscovery(ports: HostXaiModelDiscoveryPorts) {
  const invalidation = createXaiAuthInvalidationHost(ports.grok);
  const apply = ports.apply ?? ((models, providerId) => setXaiDiscoveredModels(models, providerId));
  const clear = ports.clear ?? ((providerId: string) => setXaiDiscoveredModels(null, providerId));
  const touched = new Set<string>();
  let closed = false;
  let started = false;
  let holdEpoch = 0;
  const held = () => ports.isHeld?.() === true;

  const guardsByAccount = new Map<string, Set<() => void>>();
  const assertSomeCallerCurrent = (providerId: string) => {
    let failure: unknown;
    for (const guard of guardsByAccount.get(providerId) ?? []) {
      try { guard(); return; } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  };
  const guarded = async <T>(providerId: string, guard: (() => void) | undefined, work: () => Promise<T>): Promise<T> => {
    const epoch = holdEpoch;
    const caller = () => {
      guard?.();
      if (held() || holdEpoch !== epoch) throw new ProfileHeldInterruption('The profile is held by the desktop app');
    };
    caller();
    const guards = guardsByAccount.get(providerId) ?? new Set<() => void>();
    guardsByAccount.set(providerId, guards);
    guards.add(caller);
    try {
      const result = await work();
      caller();
      return result;
    } finally {
      guards.delete(caller);
      if (guards.size === 0) guardsByAccount.delete(providerId);
    }
  };

  const deps = (providerId: string, refresh = true): XaiModelDiscoveryDeps => {
    const built: XaiModelDiscoveryDeps = {
    fetchImpl: ports.fetchImpl,
    getAccessToken: () => ports.grok.getGrokAccessToken(providerId, { trigger: 'background' }),
    peekAccessToken: () => ports.grok.peekGrokAccessToken(providerId),
    hasLogin: () => ports.isCurrent() && !(refresh && held()) && ports.grok.hasGrokOAuthLogin(providerId)
      && (providerId === 'xai' || subscriptionAccountKind(providerId) === 'xai'),
    cacheFilePath: () => ownerScopedUserDataPath('model-discovery', `${providerId}-models.json`),
    applySnapshot: models => {
      if (refresh) assertSomeCallerCurrent(providerId);
      if (!closed && ports.isCurrent()) { touched.add(providerId); apply(models, providerId); }
    },
    invalidateAuth: async failure => (held() ? 'ignored' as const : invalidation.invalidateXaiBridgeAuth(failure, providerId)),
    getConnectionSource: () => providerId !== 'xai' || getNativeProviderAuthSource('xai') === 'explicit-provider-oauth'
      ? 'explicit-provider-oauth' as const : null,
    getScopeKey: () => providerId === 'xai' ? activeOwnerScopeKey() : `${activeOwnerScopeKey()}:${providerId}`,
    log,
    ...ports.overrides,
    };
    return { ...built, getScopeKey: () => (held() ? 'profile-held' : `${built.getScopeKey()}#${holdEpoch}`) };
  };

  const cacheOwed = new Set<string>();
  const discardCache = (providerId: string) => {
    cacheOwed.add(providerId);
    const epoch = holdEpoch;
    return discardXaiModelsDiskCache(deps(providerId, false)).then(() => {
      if (!held() && holdEpoch === epoch) cacheOwed.delete(providerId);
    }).catch(() => undefined);
  };

  const ids = () => ['xai', ...ports.accountIds().filter(id => id !== 'xai')];

  const refreshAccount = async (providerId: string, assertCurrent?: () => void) => {
    started = true;
    if (held()) return false;
    try {
      return await guarded(providerId, assertCurrent, () => refreshXaiModelsFromHttp(deps(providerId))) && !closed;
    } catch (error) {
      if (error instanceof ProfileHeldInterruption) return false;
      throw error;
    }
  };

  return {
    refreshAccount,
    pauseForHold() { holdEpoch += 1; },
    async resume() {
      if (closed || held()) return;
      await Promise.all([...cacheOwed].map(id => (clear(id), discardCache(id))));
      if (closed || held()) return;
      await Promise.all(ids().map(id => refreshAccount(id).catch(() => false)));
    },
    async hydrateFromCache() {
      started = true;
      for (const id of ids()) await loadXaiModelsFromDiskCache(deps(id, false)).catch(() => false);
    },
    async discoverScoped(scope: CredentialsRotationScope): Promise<() => boolean> {
      started = true;
      if (held()) return () => false;
      const applied = await guarded('xai', () => scope.assertBeforeCommit(), () => refreshXaiModelsFromHttp(deps('xai')));
      return () => applied && !closed;
    },
    accountChanged(options: { clear: boolean }) {
      if (closed || !started || held()) return;
      const dropped = options.clear ? (clear('xai'), discardCache('xai')) : Promise.resolve();
      void dropped.then(() => guarded('xai', undefined, () => refreshXaiModelsFromHttp(deps('xai')))).catch(() => false);
    },
    knownAccountIds: () => [...new Set([...ids(), ...touched])].filter(id => id !== 'xai'),
    dropAccount(providerId: string) {
      if (closed || held()) return;
      clear(providerId);
      void discardCache(providerId);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const id of new Set(['xai', ...touched, ...ports.accountIds()])) clear(id);
    },
  };
}

export type HostXaiModelDiscovery = ReturnType<typeof createHostXaiModelDiscovery>;
