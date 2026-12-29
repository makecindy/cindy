import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { isSharedTaskPeer, type Topic } from '@cindy/device-link';
import { taskInboxWakeAt } from '@cindy/maker-shared/live-task-priority';
import type { ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { getActiveMobileSessionRealm, getMobileEndpointForRealm, loadMobileEndpointsForRealm } from '@/config/env';
import { DAY_MS, LAST_ACTIVITY_DAYS } from '@/session/homeDisplaySettings';
import { activityMsFromIso } from '@/session/homeListPriority';
import { readHomeTaskFilterMetadata, subscribeHomeTaskFilterMetadata } from '@/session/homeTaskFilterMetadata';
import { projectOrcaQuestionRows } from '@/session/orcaQuestionRows';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { homeNavigationOwner } from '@/session/useHomeMode';
import {
  createMobileLiveActivityScopeMatcher,
  projectTaskBadgeCounts,
  type MobileLiveActivityFilterScope,
  type TaskBadgeCounts,
} from '@/widgets/agentActivity';
import { useMobileHomeFilterContext } from '@/widgets/useMobileHomeFilterContext';
import Notifications from './nativeNotifications';
import { applyTaskBadge, setTaskBadgeIdentity } from './nativeTaskBadge';
import { createTaskBadgeSync } from './notificationBadge';
import { createServerTaskBadgeSync, parseTaskBadgeSnapshot, readNotificationTaskBadge } from './taskBadgeSync';
import { isPushSupported, readPushEnabled, subscribePushPreferences } from './pushNotifications';

const FOREGROUND_REFRESH_MIN_INTERVAL_MS = 60_000;

interface LocalBadgeDeviceLink {
  status: string;
  getConnectionState?: (deviceId: string) => { status: string };
  getPresenceAvailability: (deviceId: string) => boolean | null;
  getSubscriptionIdentity?: (deviceId: string, topics: readonly Topic[]) => number | null;
}

interface LocalBadgeFilterContext {
  filterScope: MobileLiveActivityFilterScope;
  projectAliases: ProjectAliasesByDevice;
  cloudTeammateIds: ReadonlySet<string>;
  cindyTeammateIds: ReadonlySet<string>;
}

function readFilteredBadgeCounts(
  accountId: string,
  link: LocalBadgeDeviceLink,
  filterContext: LocalBadgeFilterContext,
  nowMs: number,
): TaskBadgeCounts | undefined {
  const { filterScope, projectAliases, cloudTeammateIds, cindyTeammateIds } = filterContext;
  if (filterScope.taskListMode === 'tasks' && filterScope.statusFilter === 'archived') {
    return { waitingCount: 0, unreadCount: 0, runningCount: 0, badgeCount: 0 };
  }
  const selectedId = filterScope.selectedDeviceId;
  const sessions = remoteSessionStore.getHomeSessions();
  const connectionStatus = (deviceId: string) => link.getConnectionState?.(deviceId).status ?? link.status;
  const isReachableOnline = (deviceId: string) =>
    connectionStatus(deviceId) === 'online'
    && link.getPresenceAvailability(deviceId) !== false;
  const isSubscribedOnline = (deviceId: string, topic: Topic = 'sessions') =>
    isReachableOnline(deviceId) && link.getSubscriptionIdentity?.(deviceId, [topic]) != null;

  const deviceIds = new Set<string>();
  if (selectedId !== null) {
    deviceIds.add(selectedId);
    for (const { deviceLinkDeviceId, canonicalDeviceId } of sessions) {
      if (deviceLinkDeviceId && canonicalDeviceId === selectedId && !isSharedTaskPeer(deviceLinkDeviceId)) {
        deviceIds.add(deviceLinkDeviceId);
      }
    }
  } else {
    const directory = remoteSessionStore.getDeviceDirectory();
    if (!directory?.complete) return undefined;
    const registeredIds = new Set(directory.devices.map(device => device.deviceId));
    for (const device of remoteSessionStore.getConversationSearchDeviceModels()) {
      if (device.canOpen && registeredIds.has(device.deviceId)) deviceIds.add(device.deviceId);
    }
  }
  const readyPeers = new Set<string>();
  for (const deviceId of deviceIds) {
    if (link.getPresenceAvailability(deviceId) === false) continue;
    const status = connectionStatus(deviceId);
    if (selectedId === null && (status === 'connecting' || status === 'reconnecting')) return undefined;
    if (status !== 'online') continue;
    const subscription = link.getSubscriptionIdentity?.(deviceId, ['sessions']);
    if (subscription == null) return undefined;
    if (remoteSessionStore.getActiveDeviceSessionListSubscription(deviceId) !== subscription) return undefined;
    if (sessions.some(session => session.deviceLinkDeviceId === deviceId && session.cacheSeeded)) return undefined;
    readyPeers.add(deviceId);
  }
  if (selectedId !== null && readyPeers.size === 0) return undefined;

  const online = sessions.filter(session => {
    const deviceId = session.deviceLinkDeviceId;
    if (!deviceId) return false;
    if (isSharedTaskPeer(deviceId)) {
      return !session.cacheSeeded && !session.pendingLocalCreation && isSubscribedOnline(deviceId, `session:${session.id}`);
    }
    return selectedId === null ? readyPeers.has(deviceId) : isSubscribedOnline(deviceId);
  });
  if (readyPeers.size === 0 && online.length === 0 && link.status !== 'online') return undefined;
  const onlineRows = new Set(online);
  const homeMetadata = readHomeTaskFilterMetadata(accountId);
  const matchesScope = createMobileLiveActivityScopeMatcher(filterScope, {
    nowMs,
    cloudTeammateIds,
    cindyTeammateIds,
    homeMetadata,
    scheduleIndex: homeMetadata?.scheduleIndex,
    readActivity: (session) => remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
    pendingInteractionCount: (session) =>
      remoteSessionStore.getPendingInteractions(session.id, session.deviceLinkDeviceId).length,
  });
  const { pendingCounts, visibleWorkers } = projectOrcaQuestionRows(
    sessions,
    remoteSessionStore,
    (session) => onlineRows.has(session) && !session.cacheSeeded && !session.pendingLocalCreation,
    true,
    (lead) => matchesScope(lead),
  );
  return projectTaskBadgeCounts(
    online,
    (session) => remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
    {
      nowMs,
      scope: filterScope,
      isRunning: (session) => remoteSessionStore.isSessionRunning(session.id, session.deviceLinkDeviceId),
      pendingInteractionCount: (session) => pendingCounts.get(session.id) ?? 0,
      visibleWorkerIds: visibleWorkers,
      projectAliases,
      inboxCompletePreviewIds: remoteSessionStore.getInboxCompletePreviewIds(),
      cloudTeammateIds,
      cindyTeammateIds,
      homeMetadata,
    },
  );
}

export function TaskBadgeBridge() {
  const auth = useAuth();
  const accountId = auth.user?.id;
  const preferenceOwner = homeNavigationOwner(auth.user ?? null);
  const relay = useSelfHostedRelay();
  const link = useDeviceLink();
  const linkRef = useRef(link);
  linkRef.current = link;
  const apiFetch = useRef(auth.apiFetch);
  apiFetch.current = auth.apiFetch;
  const active = isPushSupported() && auth.initialized && auth.isAuthenticated && !!accountId && !relay;

  const {
    preferencesHydrated,
    filterScope,
    filtersActive,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
  } = useMobileHomeFilterContext({
    enabled: active,
    accountId,
    preferenceOwner,
    accountGeneration: auth.accountGeneration,
  });

  const filterContextRef = useRef<LocalBadgeFilterContext>({
    filterScope,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
  });
  filterContextRef.current = {
    filterScope,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
  };

  useEffect(() => {
    if (!active) return;
    return () => {
      void setTaskBadgeIdentity('', '').catch(() => undefined);
    };
  }, [active, accountId, auth.accountGeneration]);

  useEffect(() => {
    if (!active || !accountId || !preferencesHydrated || filtersActive) return;
    const realm = getActiveMobileSessionRealm();
    let disposed = false;
    let enabled = false;
    let unavailable = false;
    let preferenceVersion = 0;
    const abort = new AbortController();
    const current = () => !disposed && enabled && AppState.currentState === 'active'
      && getActiveMobileSessionRealm() === realm;
    const assertCurrent = () => { if (!current()) throw new Error('TASK_BADGE_LIFETIME_ENDED'); };
    const controller = createServerTaskBadgeSync(async () => {
      if (unavailable) return;
      await loadMobileEndpointsForRealm(realm);
      assertCurrent();
      try {
        const data = await apiFetch.current<unknown>('/api/device-link/task-activity', {
          baseUrl: getMobileEndpointForRealm(realm, 'deviceLinkApiBaseUrl'),
          cache: 'no-store', signal: abort.signal, assertCurrent,
        });
        return parseTaskBadgeSnapshot(data, accountId);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403 || status === 404 || status === 405) { unavailable = true; return; }
        throw error;
      }
    }, current, accountId, applyTaskBadge);
    const refreshPreferences = async () => {
      const version = ++preferenceVersion;
      enabled = false;
      const next = await readPushEnabled();
      if (disposed || version !== preferenceVersion) return;
      enabled = next;
      await setTaskBadgeIdentity(next ? `${realm}:${accountId}` : '', next ? accountId : '').catch(() => undefined);
      if (disposed || version !== preferenceVersion) return;
      if (current()) await controller.refresh().catch(() => undefined);
    };
    let lastForegroundRefreshAt = 0;
    let foregroundRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    const clearForegroundRefreshTimer = () => {
      if (foregroundRefreshTimer !== undefined) {
        clearTimeout(foregroundRefreshTimer);
        foregroundRefreshTimer = undefined;
      }
    };
    const requestForegroundRefresh = () => {
      const elapsed = Date.now() - lastForegroundRefreshAt;
      if (elapsed >= FOREGROUND_REFRESH_MIN_INTERVAL_MS) {
        clearForegroundRefreshTimer();
        lastForegroundRefreshAt = Date.now();
        void refreshPreferences();
        return;
      }
      if (foregroundRefreshTimer !== undefined) return;
      foregroundRefreshTimer = setTimeout(() => {
        foregroundRefreshTimer = undefined;
        lastForegroundRefreshAt = Date.now();
        void refreshPreferences();
      }, FOREGROUND_REFRESH_MIN_INTERVAL_MS - elapsed);
    };
    const received = Notifications.addNotificationReceivedListener(notification => {
      const summary = readNotificationTaskBadge(notification, accountId);
      void controller.accept(summary).catch(() => undefined);
    });
    const preferences = subscribePushPreferences(signedOut => {
      if (signedOut) { disposed = true; abort.abort(); controller.dispose(); void setTaskBadgeIdentity('', '').catch(() => undefined); }
      else void refreshPreferences();
    });
    const foreground = AppState.addEventListener('change', state => {
      if (state === 'active') requestForegroundRefresh();
      else clearForegroundRefreshTimer();
    });
    void refreshPreferences();
    return () => {
      disposed = true;
      abort.abort();
      clearForegroundRefreshTimer();
      controller.dispose();
      received.remove();
      preferences();
      foreground.remove();
    };
  }, [active, accountId, auth.accountGeneration, preferencesHydrated, filtersActive]);

  const refreshLocalRef = useRef<(force?: boolean) => void>(() => {});

  useEffect(() => {
    if (!active || !accountId || !preferencesHydrated || !filtersActive) return;
    const realm = getActiveMobileSessionRealm();
    const localScope = `${realm}:${accountId}:local:${randomUUID()}`;
    const localAccountId = `local:${accountId}`;
    let disposed = false;
    let enabled = false;
    let preferenceVersion = 0;
    let localVersion = 0;
    let latestCounts: TaskBadgeCounts | undefined;
    let filterWakeTimer: ReturnType<typeof setTimeout> | undefined;

    const current = () => !disposed && enabled && AppState.currentState === 'active'
      && getActiveMobileSessionRealm() === realm;

    const clearFilterWake = () => {
      if (filterWakeTimer !== undefined) {
        clearTimeout(filterWakeTimer);
        filterWakeTimer = undefined;
      }
    };

    const scheduleFilterWake = (nowMs: number) => {
      clearFilterWake();
      const { taskListMode, statusFilter, filters } = filterContextRef.current.filterScope;
      const inbox = taskListMode === 'inbox';
      const range = filters.lastActivityFilter;
      if ((!inbox && statusFilter === 'archived') || (!inbox && range === 'all')) return;
      const autoRuns = readHomeTaskFilterMetadata(accountId)?.autoRuns;
      let earliest = Number.POSITIVE_INFINITY;
      for (const session of remoteSessionStore.getHomeSessions()) {
        if (session.status !== 'active') continue;
        if (inbox) {
          earliest = Math.min(earliest, taskInboxWakeAt(session, autoRuns?.(session), nowMs));
        }
        if (range !== 'all') {
          const activityAt = activityMsFromIso(getSessionListActivityAt(session) ?? session.createdAt);
          const expiresAt = activityAt + LAST_ACTIVITY_DAYS[range] * DAY_MS + 1;
          if (expiresAt > nowMs) earliest = Math.min(earliest, expiresAt);
        }
      }
      if (!Number.isFinite(earliest)) return;
      filterWakeTimer = setTimeout(() => {
        filterWakeTimer = undefined;
        void controller.sync().catch(() => undefined);
      }, Math.min(2_147_483_647, Math.max(50, earliest - nowMs)));
    };

    const controller = createTaskBadgeSync(
      () => {
        const nowMs = Date.now();
        scheduleFilterWake(nowMs);
        latestCounts = readFilteredBadgeCounts(accountId, linkRef.current, filterContextRef.current, nowMs);
        return latestCounts?.badgeCount;
      },
      current,
      (count) => {
        const counts = latestCounts && latestCounts.badgeCount === count
          ? latestCounts
          : { waitingCount: count, unreadCount: 0, runningCount: 0, badgeCount: count };
        return applyTaskBadge({
          schemaVersion: 1,
          accountId: localAccountId,
          version: String(++localVersion),
          waitingCount: counts.waitingCount,
          unreadCount: counts.unreadCount,
          runningCount: counts.runningCount,
          badgeCount: counts.badgeCount,
          complete: true,
        });
      },
    );

    const refreshPreferences = async () => {
      const version = ++preferenceVersion;
      enabled = false;
      clearFilterWake();
      const next = await readPushEnabled();
      if (disposed || version !== preferenceVersion) return;
      enabled = next;
      await setTaskBadgeIdentity(next ? localScope : '', next ? localAccountId : '').catch(() => undefined);
      if (disposed || version !== preferenceVersion) return;
      if (current()) await controller.sync(true).catch(() => undefined);
    };

    refreshLocalRef.current = (force = false) => {
      if (current()) void controller.sync(force).catch(() => undefined);
    };

    const unsubscribeHome = remoteSessionStore.subscribeHomeStatus(() => {
      if (current()) void controller.sync().catch(() => undefined);
    });
    const unsubscribeFilterMetadata = subscribeHomeTaskFilterMetadata(() => {
      if (current()) void controller.sync().catch(() => undefined);
    });
    const preferences = subscribePushPreferences(signedOut => {
      if (signedOut) {
        disposed = true;
        clearFilterWake();
        controller.dispose();
        void setTaskBadgeIdentity('', '').catch(() => undefined);
      } else {
        void refreshPreferences();
      }
    });
    const foreground = AppState.addEventListener('change', state => {
      if (state === 'active') void refreshPreferences();
      else clearFilterWake();
    });
    void refreshPreferences();

    return () => {
      disposed = true;
      refreshLocalRef.current = () => {};
      clearFilterWake();
      controller.dispose();
      unsubscribeHome();
      unsubscribeFilterMetadata();
      preferences();
      foreground.remove();
    };
  }, [active, accountId, auth.accountGeneration, preferencesHydrated, filtersActive]);

  useEffect(() => {
    refreshLocalRef.current();
  }, [link]);

  useEffect(() => {
    refreshLocalRef.current(true);
  }, [filterScope, projectAliases, cloudTeammateIds, cindyTeammateIds]);

  return null;
}
