import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useRemoteMobileFavorites } from './useRemoteMobileFavorites';
import type { MobileModelPreferences, MobileModelFavorite } from './unifiedMobileModels';
import type { AgentKind } from '@cindy/model-providers/types';
const agents = new Set(['claude-code', 'codex', 'pi']);
const EMPTY_PREFERENCES: MobileModelPreferences = { favorites: [], engines: {} };
function getAccountKey(): string {
  return getMobileAuthOwner().accountKey;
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
          // Keep migrated engines in memory; leave legacy key intact for a later retry.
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
/** Favorites and engine choices belong to the controlling account AND remote device.
 * Effort/Fast memories continue through the existing draft/mirror accessors. */
export function useMobileModelPreferences(scope: string, visible = true, transient = false) {
  const remote = useRemoteMobileFavorites(scope, visible);
  const accountKey = useSyncExternalStore(subscribeMobileAuthOwner, getAccountKey, getAccountKey);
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
  const key = `cindy:mobileModelPicker:v1:${effectiveScope}`;
  const legacyKey = `cindy:mobileModelPicker:v1:${scope}`;
  const canMigrateLegacy = !!accountKey && scopeMatchesAccount(scope, accountId);
  useEffect(() => {
    if (transient) {
      setLocalError(null);
      return;
    }
    let disposed = false;
    setLocalError(null);
    void Promise.resolve()
      .then(() => loadScopedPreferences(key, legacyKey, canMigrateLegacy))
      .then(({ value, parseError }) => {
        if (!disposed) {
          setLocalError(parseError);
          setState({ scope: effectiveScope, value, hydratedFromDisk: true });
        }
      })
      .catch(err => {
        if (!disposed) {
          setLocalError(err);
          // Stay interactive on transient read failure without treating empty engines as authoritative disk state.
          setState({ scope: effectiveScope, value: { favorites: [], engines: {} }, hydratedFromDisk: false });
        }
      });
    return () => { disposed = true; };
  }, [canMigrateLegacy, effectiveScope, key, legacyKey, transient]);
  const ready = transient || state?.scope === effectiveScope;
  const engines = state?.scope === effectiveScope ? state.value.engines : EMPTY_PREFERENCES.engines;
  return {
    ready,
    favoritesReady: remote.ready,
    error: localError ?? remote.error,
    storageError: localError,
    value: transient && draft?.scope === effectiveScope
      ? draft.value
      : { favorites: remote.items, engines } as MobileModelPreferences,
    save: async (value: MobileModelPreferences, options?: { removeEngineKey?: string }) => {
      if (transient) {
        if (scopeRef.current === effectiveScope) setDraft({ scope: effectiveScope, value });
        return;
      }
      await remote.save(value.favorites);
      if (scopeRef.current !== effectiveScope) return;
      const currentState = state?.scope === effectiveScope ? state : null;
      const prevEngines = currentState?.value.engines ?? EMPTY_PREFERENCES.engines;
      const explicitResetUnhydrated = !currentState?.hydratedFromDisk && !!options?.removeEngineKey;
      if (currentState && JSON.stringify(prevEngines) === JSON.stringify(value.engines) && !explicitResetUnhydrated) return;
      let nextEngines: Record<string, AgentKind> = value.engines;
      let preservedFavorites = currentState ? currentState.value.favorites : [];
      if (!currentState?.hydratedFromDisk) {
        // Re-read disk before persisting so a transient initial read failure never clobbers unrelated saved engines.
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
      // Preserve the previous local snapshot for recovery; it is no longer the remote truth.
      const stored: MobileModelPreferences = { favorites: preservedFavorites, engines: nextEngines };
      await AsyncStorage.setItem(key, JSON.stringify(stored));
      if (scopeRef.current === effectiveScope) {
        setLocalError(null);
        setState({ scope: effectiveScope, value: stored, hydratedFromDisk: true });
      }
    },
  };
}
