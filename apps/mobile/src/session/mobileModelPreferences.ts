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
  const effectiveScope = accountKey ? `${accountKey}:${scope}` : scope;
  const scopeRef = useRef(effectiveScope);
  scopeRef.current = effectiveScope;
  const [state, setState] = useState<{ scope: string; value: MobileModelPreferences } | null>(null);
  const [localError, setLocalError] = useState<unknown>(null);
  const [draft, setDraft] = useState<{ scope: string; value: MobileModelPreferences } | null>(null);
  const key = `cindy:mobileModelPicker:v1:${effectiveScope}`;
  useEffect(() => {
    if (transient) {
      setLocalError(null);
      return;
    }
    let disposed = false;
    setLocalError(null);
    void Promise.resolve()
      .then(() => AsyncStorage.getItem(key))
      .then(raw => {
        const value = sanitizeModelPreferences(raw ? JSON.parse(raw) : null);
        if (!disposed) setState({ scope: effectiveScope, value });
      })
      .catch(err => {
        if (!disposed) {
          setLocalError(err);
          setState({ scope: effectiveScope, value: { favorites: [], engines: {} } });
        }
      });
    return () => { disposed = true; };
  }, [effectiveScope, key, transient]);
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
    save: async (value: MobileModelPreferences) => {
      if (transient) {
        if (scopeRef.current === effectiveScope) setDraft({ scope: effectiveScope, value });
        return;
      }
      await remote.save(value.favorites);
      if (scopeRef.current !== effectiveScope) return;
      if (state?.scope === effectiveScope && JSON.stringify(state.value.engines) === JSON.stringify(value.engines)) return;
      // Preserve the previous local snapshot for recovery; it is no longer the remote truth.
      const stored = { ...value, favorites: state?.scope === effectiveScope ? state.value.favorites : [] };
      await AsyncStorage.setItem(key, JSON.stringify(stored));
      if (scopeRef.current === effectiveScope) {
        setLocalError(null);
        setState({ scope: effectiveScope, value: stored });
      }
    },
  };
}
