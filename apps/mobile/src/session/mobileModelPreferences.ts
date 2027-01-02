import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import { useRemoteMobileFavorites } from './useRemoteMobileFavorites';
import type { MobileModelPreferences, MobileModelFavorite } from './unifiedMobileModels';
import type { AgentKind } from '@cindy/model-providers/types';
const agents = new Set(['claude-code', 'codex', 'pi']);
const EMPTY_PREFERENCES: MobileModelPreferences = { favorites: [], engines: {} };
const KEY_PREFIX = 'cindy:mobileModelPicker:v1:';
const MAX_MEMORY_ENTRIES = 64;
const memoryCache = new Map<string, MobileModelPreferences>();
let memoryRevision = 0;
const memoryListeners = new Set<() => void>();
function notifyMemory(): void {
  memoryRevision += 1;
  for (const listener of memoryListeners) listener();
}
function subscribeMemory(listener: () => void): () => void {
  memoryListeners.add(listener);
  return () => { memoryListeners.delete(listener); };
}
const getMemoryRevision = () => memoryRevision;
export function clearMobileModelPreferencesMemory(): void {
  if (memoryCache.size === 0) return;
  memoryCache.clear();
  notifyMemory();
}
subscribeMobileAuthOwner(clearMobileModelPreferencesMemory);
subscribeSelfHostedRelayRoute(clearMobileModelPreferencesMemory);
function putMemoryCache(memKey: string, value: MobileModelPreferences): void {
  memoryCache.delete(memKey);
  memoryCache.set(memKey, value);
  while (memoryCache.size > MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}
function memoryKeyFor(storageKey: string): string | null {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || owner.switching) return null;
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGen = getSelfHostedRelayRouteGeneration();
  return `${owner.accountKey}\u0000${owner.generation}\u0000${relayKey}\u0000${relayGen}\u0000${storageKey}`;
}
export async function hydrateMobileModelPreferences(accountKey: string): Promise<void> {
  if (!accountKey || typeof AsyncStorage.getAllKeys !== 'function') return;
  const owner = getMobileAuthOwner();
  if (owner.accountKey !== accountKey || owner.switching) return;
  const relayGen = getSelfHostedRelayRouteGeneration();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  let keys: readonly string[];
  try {
    keys = await AsyncStorage.getAllKeys();
  } catch {
    return;
  }
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGen) return;
  const prefix = `${KEY_PREFIX}${accountKey}:`;
  const matching = keys.filter((k) => k.startsWith(prefix)).slice(0, MAX_MEMORY_ENTRIES);
  if (matching.length === 0) return;
  const results = await Promise.all(
    matching.map(async (storageKey): Promise<[string, MobileModelPreferences] | null> => {
      try {
        const raw = await AsyncStorage.getItem(storageKey);
        if (raw === null) return null;
        return [storageKey, sanitizeModelPreferences(JSON.parse(raw))];
      } catch {
        return null;
      }
    }),
  );
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGen) return;
  let updated = false;
  for (const item of results) {
    if (!item) continue;
    const [storageKey, value] = item;
    const memKey = `${owner.accountKey}\u0000${owner.generation}\u0000${relayKey}\u0000${relayGen}\u0000${storageKey}`;
    if (!memoryCache.has(memKey)) {
      putMemoryCache(memKey, value);
      updated = true;
    }
  }
  if (updated) notifyMemory();
}
function getAccountKey(): string {
  return getMobileAuthOwner().accountKey;
}
function getAuthOwnerGeneration(): number {
  return getMobileAuthOwner().generation;
}
function scopeMatchesAccount(scope: string, accountId: string): boolean {
  if (!accountId) return false;
  try {
    const parsed = JSON.parse(scope);
    return Array.isArray(parsed) && parsed[0] === accountId;
  } catch {
    return false;
  }
}
async function loadScopedPreferences(
  key: string,
  legacyKey: string,
  canMigrateLegacy: boolean,
): Promise<{ value: MobileModelPreferences; parseError: unknown }> {
  const raw = await AsyncStorage.getItem(key);
  if (raw !== null) {
    try {
      return { value: sanitizeModelPreferences(JSON.parse(raw)), parseError: null };
    } catch (parseError) {
      return { value: { favorites: [], engines: {} }, parseError };
    }
  }
  if (canMigrateLegacy && legacyKey !== key) {
    const legacyRaw = await AsyncStorage.getItem(legacyKey);
    if (legacyRaw !== null) {
      try {
        const migrated = sanitizeModelPreferences(JSON.parse(legacyRaw));
        try {
          await AsyncStorage.setItem(key, JSON.stringify(migrated));
          if (typeof AsyncStorage.removeItem === 'function') {
            await AsyncStorage.removeItem(legacyKey).catch(() => undefined);
          }
        } catch {
        }
        return { value: migrated, parseError: null };
      } catch {
        return { value: { favorites: [], engines: {} }, parseError: null };
      }
    }
  }
  return { value: { favorites: [], engines: {} }, parseError: null };
}
export function sanitizeModelPreferences(value: unknown): MobileModelPreferences {
  const result: MobileModelPreferences = { favorites: [], engines: {} };
  if (!value || typeof value !== 'object') return result;
  const raw = value as Partial<MobileModelPreferences>;
  if (Array.isArray(raw.favorites)) result.favorites = raw.favorites.filter((item): item is MobileModelFavorite =>
    !!item && typeof item.uid === 'string' && !!item.uid && typeof item.providerId === 'string' && !!item.providerId
    && typeof item.modelId === 'string' && !!item.modelId && agents.has(item.agent)
    && typeof item.effort === 'string' && (typeof item.fast === 'boolean' || item.fast === 'ultrafast'));
  if (raw.engines && typeof raw.engines === 'object') for (const [key, agent] of Object.entries(raw.engines)) {
    if (agents.has(agent)) result.engines[key] = agent as AgentKind;
  }
  return result;
}
export function useMobileModelPreferences(scope: string, visible = true, transient = false) {
  const remote = useRemoteMobileFavorites(scope, visible);
  const accountKey = useSyncExternalStore(subscribeMobileAuthOwner, getAccountKey, getAccountKey);
  const ownerGeneration = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getAuthOwnerGeneration,
    getAuthOwnerGeneration,
  );
  const relayGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  useSyncExternalStore(subscribeMemory, getMemoryRevision, getMemoryRevision);
  const accountId = getMobileAuthOwner().accountId;
  const effectiveScope = accountKey ? `${accountKey}:${scope}` : scope;
  const scopeRef = useRef(effectiveScope);
  scopeRef.current = effectiveScope;
  const [state, setState] = useState<{
    scope: string;
    value: MobileModelPreferences;
    hydratedFromDisk: boolean;
  } | null>(null);
  const [localError, setLocalError] = useState<unknown>(null);
  const [draft, setDraft] = useState<{ scope: string; value: MobileModelPreferences } | null>(null);
  const key = `${KEY_PREFIX}${effectiveScope}`;
  const legacyKey = `${KEY_PREFIX}${scope}`;
  const canMigrateLegacy = !!accountKey && scopeMatchesAccount(scope, accountId);
  const memKey = !transient ? memoryKeyFor(key) : null;
  const memHit = memKey ? memoryCache.get(memKey) : undefined;
  useEffect(() => {
    if (transient) {
      setLocalError(null);
      return;
    }
    if (memHit !== undefined) {
      setLocalError(null);
      return;
    }
    let disposed = false;
    const owner = getMobileAuthOwner();
    const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
    setLocalError(null);
    void Promise.resolve()
      .then(() => loadScopedPreferences(key, legacyKey, canMigrateLegacy))
      .then(({ value, parseError }) => {
        if (!disposed) {
          if (
            parseError === null
            && memKey
            && isMobileAuthOwnerCurrent(owner)
            && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
          ) {
            putMemoryCache(memKey, value);
          }
          setLocalError(parseError);
          setState({ scope: effectiveScope, value, hydratedFromDisk: true });
        }
      })
      .catch(err => {
        if (!disposed) {
          setLocalError(err);
          setState({ scope: effectiveScope, value: { favorites: [], engines: {} }, hydratedFromDisk: false });
        }
      });
    return () => { disposed = true; };
  }, [canMigrateLegacy, effectiveScope, key, legacyKey, memHit, memKey, ownerGeneration, relayGeneration, transient]);
  const effectiveState = state?.scope === effectiveScope
    ? state
    : memHit !== undefined
      ? { scope: effectiveScope, value: memHit, hydratedFromDisk: true }
      : null;
  const ready = transient || effectiveState !== null;
  const engines = effectiveState ? effectiveState.value.engines : EMPTY_PREFERENCES.engines;
  const value = useMemo<MobileModelPreferences>(
    () => (transient && draft?.scope === effectiveScope
      ? draft.value
      : { favorites: remote.items, engines }),
    [transient, draft, effectiveScope, remote.items, engines],
  );
  return {
    ready,
    favoritesReady: remote.ready,
    error: localError ?? remote.error,
    storageError: localError,
    value,
    save: async (value: MobileModelPreferences, options?: { removeEngineKey?: string }) => {
      if (transient) {
        if (scopeRef.current === effectiveScope) setDraft({ scope: effectiveScope, value });
        return;
      }
      const owner = getMobileAuthOwner();
      const capturedRelayGeneration = getSelfHostedRelayRouteGeneration();
      await remote.save(value.favorites);
      if (scopeRef.current !== effectiveScope) return;
      const currentState = effectiveState;
      const prevEngines = currentState?.value.engines ?? EMPTY_PREFERENCES.engines;
      const explicitResetUnhydrated = !currentState?.hydratedFromDisk && !!options?.removeEngineKey;
      if (currentState && JSON.stringify(prevEngines) === JSON.stringify(value.engines) && !explicitResetUnhydrated) return;
      let nextEngines: Record<string, AgentKind> = value.engines;
      let preservedFavorites = currentState ? currentState.value.favorites : [];
      if (!currentState?.hydratedFromDisk) {
        try {
          const recovered = await loadScopedPreferences(key, legacyKey, canMigrateLegacy);
          if (scopeRef.current !== effectiveScope) return;
          const mergedEngines: Record<string, AgentKind> = { ...recovered.value.engines };
          for (const [modelKey, agent] of Object.entries(value.engines)) {
            if (prevEngines[modelKey] !== agent) mergedEngines[modelKey] = agent;
          }
          for (const modelKey of Object.keys(prevEngines)) {
            if (!(modelKey in value.engines)) delete mergedEngines[modelKey];
          }
          if (options?.removeEngineKey) delete mergedEngines[options.removeEngineKey];
          nextEngines = mergedEngines;
          preservedFavorites = recovered.value.favorites;
        } catch (err) {
          if (scopeRef.current === effectiveScope) setLocalError(err);
          throw err;
        }
      }
      const stored: MobileModelPreferences = { favorites: preservedFavorites, engines: nextEngines };
      await AsyncStorage.setItem(key, JSON.stringify(stored));
      if (
        scopeRef.current === effectiveScope
        && isMobileAuthOwnerCurrent(owner)
        && getSelfHostedRelayRouteGeneration() === capturedRelayGeneration
      ) {
        if (memKey) {
          putMemoryCache(memKey, stored);
        }
        setLocalError(null);
        setState({ scope: effectiveScope, value: stored, hydratedFromDisk: true });
      }
    },
  };
}
