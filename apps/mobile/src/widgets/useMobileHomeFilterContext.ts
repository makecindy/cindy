import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import type { ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { getActiveMobileSessionRealm } from '@/config/env';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  peekCachedCloudHome,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import {
  defaultHomeViewPreferences,
  readHomeViewPreferences,
  subscribeHomeViewPreferences,
  type HomeViewPreferences,
} from '@/session/homeViewPreferenceStore';
import { useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import {
  hasActiveMobileLiveActivityFilters,
  resolveMobileLiveActivityFilterScope,
  type MobileLiveActivityFilterScope,
} from './agentActivity';

export interface MobileHomeFilterContext {
  preferencesHydrated: boolean;
  preferences: HomeViewPreferences;
  filterScope: MobileLiveActivityFilterScope;
  filtersActive: boolean;
  filterScopeKey: string;
  projectAliases: ProjectAliasesByDevice;
  cloudTeammateIds: ReadonlySet<string>;
  cindyTeammateIds: ReadonlySet<string>;
}

export function useMobileHomeFilterContext(input: {
  enabled: boolean;
  accountId: string | undefined;
  preferenceOwner: string;
  accountGeneration: number;
}): MobileHomeFilterContext {
  const { enabled, accountId, preferenceOwner, accountGeneration } = input;
  const routeGeneration = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const [prefState, setPrefState] = useState<{
    owner: string;
    generation: number;
    routeGeneration: number;
    hydrated: boolean;
    preferences: HomeViewPreferences;
  }>(() => ({
    owner: preferenceOwner,
    generation: accountGeneration,
    routeGeneration,
    hydrated: false,
    preferences: defaultHomeViewPreferences(),
  }));

  useEffect(() => {
    if (!enabled || !accountId) {
      setPrefState({
        owner: preferenceOwner,
        generation: accountGeneration,
        routeGeneration,
        hydrated: false,
        preferences: defaultHomeViewPreferences(),
      });
      return;
    }
    const owner = getMobileAuthOwner();
    const deviceOwnerKey = owner.accountId === accountId ? owner.accountKey : '';
    let cancelled = false;
    let requestSeq = 0;
    let retryOnActive = false;
    const apply = (preferences: HomeViewPreferences) => {
      if (cancelled) return;
      retryOnActive = false;
      setPrefState({
        owner: preferenceOwner,
        generation: accountGeneration,
        routeGeneration,
        hydrated: true,
        preferences,
      });
    };
    const load = () => {
      const seq = ++requestSeq;
      retryOnActive = false;
      void readHomeViewPreferences(preferenceOwner, deviceOwnerKey).then(
        (preferences) => {
          if (seq === requestSeq) apply(preferences);
        },
        () => {
          if (cancelled || seq !== requestSeq) return;
          retryOnActive = true;
        },
      );
    };
    load();
    const unsubscribe = subscribeHomeViewPreferences(preferenceOwner, (preferences) => {
      requestSeq++;
      apply(preferences);
    }, deviceOwnerKey);
    const appStateListener = AppState.addEventListener('change', (state) => {
      if (state === 'active' && retryOnActive) load();
    });
    return () => {
      cancelled = true;
      unsubscribe();
      appStateListener.remove();
    };
  }, [enabled, accountId, preferenceOwner, accountGeneration, routeGeneration]);

  const preferencesHydrated =
    prefState.hydrated
    && prefState.owner === preferenceOwner
    && prefState.routeGeneration === routeGeneration
    && prefState.generation === accountGeneration;
  const preferences = preferencesHydrated
    ? prefState.preferences
    : defaultHomeViewPreferences();
  const projectAliases = useRemoteProjectAliases();
  const realm = getActiveMobileSessionRealm();
  const getCloudHome = useCallback(
    () => (accountId ? peekCachedCloudHome(accountId, realm) : undefined),
    [accountId, realm],
  );
  const cloudHome = useSyncExternalStore(
    subscribeRemoteResourceCache,
    getCloudHome,
    getCloudHome,
  );
  const cloudTeammateIds = useMemo(
    () =>
      new Set(
        (cloudHome?.actors ?? [])
          .filter((actor) => actor.kind === 'bot')
          .map((actor) => actor.externalId),
      ),
    [cloudHome],
  );
  const cindyTeammateIds = useMemo(
    () => new Set(cloudHome?.cindyIds ?? []),
    [cloudHome],
  );
  const filterScope = useMemo(
    () => resolveMobileLiveActivityFilterScope(preferences),
    [preferences],
  );
  const filtersActive = hasActiveMobileLiveActivityFilters(filterScope);
  const filterScopeKey = useMemo(() => JSON.stringify(filterScope), [filterScope]);

  return {
    preferencesHydrated,
    preferences,
    filterScope,
    filtersActive,
    filterScopeKey,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
  };
}
