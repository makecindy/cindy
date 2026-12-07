import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import * as Linking from "expo-linking";
import { useTranslation } from "react-i18next";
import { taskSnoozeUntil } from "@cindy/maker-shared/live-task-priority";
import { useAuth } from "@/auth/AuthContext";
import { getActiveMobileSessionRealm } from "@/config/env";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import {
  peekCachedCloudHome,
  subscribeRemoteResourceCache,
} from "@/device-link/remoteResourceCache";
import {
  defaultHomeViewPreferences,
  readHomeViewPreferences,
  subscribeHomeViewPreferences,
  type HomeViewPreferences,
} from "@/session/homeViewPreferenceStore";
import { readHomeTaskFilterMetadata, subscribeHomeTaskFilterMetadata } from "@/session/homeTaskFilterMetadata";
import { projectOrcaQuestionRows } from "@/session/orcaQuestionRows";
import { useRemoteProjectAliases } from "@/session/remoteProjectAliases";
import { remoteSessionStore } from "@/session/remoteSessionStore";
import type { RemoteSession } from "@/session/types";
import { homeNavigationOwner } from "@/session/useHomeMode";
import { startForegroundTaskActivity } from "./foregroundTaskActivity";
import {
  createMobileLiveActivityScopeMatcher,
  hasActiveMobileLiveActivityFilters,
  projectAgentActivity,
  resolveMobileLiveActivityFilterScope,
} from "./agentActivity";
import { createAgentActivitySync } from "./agentActivitySync";
import { loadLiveActivityPreference, useLiveActivityPreference } from "./liveActivityPreference";
import {
  agentActivityNative as native,
  activityAccountScope,
  startActivityPushSync,
  type ActivityRecoveryState,
} from "./agentActivityPush";

/** Local mirroring remains the fallback for old services, self-hosted relays, and active Home filters. */
export function AgentActivityBridge() {
  const {
    initialized,
    isAuthenticated,
    user,
    accountGeneration,
    getAccessToken,
  } = useAuth();
  const link = useDeviceLink();
  const linkRef = useRef(link);
  linkRef.current = link;
  const {
    status,
    getConnectionState,
    getPresenceAvailability,
    getSubscriptionIdentity,
    presenceVersion,
  } = link;
  const { t } = useTranslation();
  const accountId = user?.id;
  // Settings > Notifications can turn the task activity off on this phone. Until the
  // saved choice is read nothing starts, so an opt-out never flashes back on launch.
  const liveActivity = useLiveActivityPreference();
  const liveActivityReady = liveActivity.ready;
  const liveActivityOff = liveActivityReady && !liveActivity.enabled;
  const preferenceOwner = homeNavigationOwner(user ?? null);
  const scope =
    initialized && isAuthenticated && accountId && native?.configureAccount
      ? activityAccountScope(accountId)
      : accountId;
  const [prefState, setPrefState] = useState<{
    owner: string;
    generation: number;
    hydrated: boolean;
    preferences: HomeViewPreferences;
  }>(() => ({
    owner: preferenceOwner,
    generation: accountGeneration,
    hydrated: false,
    preferences: defaultHomeViewPreferences(),
  }));
  useEffect(() => {
    if (!native || !initialized || !isAuthenticated || !accountId) {
      setPrefState({
        owner: preferenceOwner,
        generation: accountGeneration,
        hydrated: false,
        preferences: defaultHomeViewPreferences(),
      });
      return;
    }
    let cancelled = false;
    let requestSeq = 0;
    let retryOnActive = false;
    const apply = (preferences: HomeViewPreferences) => {
      if (cancelled) return;
      retryOnActive = false;
      setPrefState({
        owner: preferenceOwner,
        generation: accountGeneration,
        hydrated: true,
        preferences,
      });
    };
    const load = () => {
      const seq = ++requestSeq;
      retryOnActive = false;
      void readHomeViewPreferences(preferenceOwner).then(
        (preferences) => {
          if (seq === requestSeq) apply(preferences);
        },
        () => {
          if (cancelled || seq !== requestSeq) return;
          // A storage failure is not a filter reset. Keep the confirmed scope,
          // or stay unhydrated for this account until a read succeeds.
          retryOnActive = true;
        },
      );
    };
    load();
    const unsubscribe = subscribeHomeViewPreferences(preferenceOwner, (preferences) => {
      // A confirmed save is newer than any startup read still in flight.
      requestSeq++;
      apply(preferences);
    });
    const appStateListener = AppState.addEventListener("change", (state) => {
      if (state === "active" && retryOnActive) load();
    });
    return () => {
      cancelled = true;
      unsubscribe();
      appStateListener.remove();
    };
  }, [initialized, isAuthenticated, accountId, preferenceOwner, accountGeneration]);
  const preferencesHydrated =
    prefState.hydrated &&
    prefState.owner === preferenceOwner &&
    prefState.generation === accountGeneration;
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
          .filter((actor) => actor.kind === "bot")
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
  const filterContextRef = useRef({
    filterScope,
    filterScopeKey,
    filtersActive,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
    translate: t,
  });
  filterContextRef.current = {
    filterScope,
    filterScopeKey,
    filtersActive,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
    translate: t,
  };
  const [registered, setRegistered] = useState<{
    key: string;
    hasActivity: boolean;
  } | null>(null);
  const registrationKey = `${scope}:${accountGeneration}`;
  const recovery = useMemo<ActivityRecoveryState>(() => ({}), [registrationKey]);
  // A reconnect rebuilds the syncer; it must inherit a confirmed server takeover.
  const registeredRef = useRef(registered);
  registeredRef.current = registered;
  useEffect(() => {
    if (!native || !initialized) return;
    if (native.configureAccount) {
      void native
        .configureAccount(isAuthenticated ? (scope ?? null) : null)
        .catch(() => {});
      return;
    }
    // End any previous account's activity before accepting this account's list.
    native.setState(null);
    return () => native?.setState(null);
  }, [initialized, isAuthenticated, accountId, accountGeneration, scope]);
  useEffect(() => {
    if (!native || liveActivityReady) return;
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void loadLiveActivityPreference();
    });
    return () => listener.remove();
  }, [liveActivityReady]);
  useEffect(() => {
    // Also ends an activity the service started before it saw the opt-out.
    if (!native || !initialized || !liveActivityOff) return;
    native.setState(null);
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") native?.setState(null);
    });
    return () => listener.remove();
  }, [initialized, liveActivityOff, scope]);
  useEffect(() => {
    if (
      !native?.configureAccount ||
      !initialized ||
      !isAuthenticated ||
      !scope ||
      !preferencesHydrated ||
      !liveActivityReady
    )
      return;
    // Turned off: pausing sends one DELETE so the service stops starting or updating it.
    const paused = filtersActive || liveActivityOff;
    const sync = startActivityPushSync({
      recovery,
      accountScope: scope,
      paused,
      getAccessToken,
      urlScheme: Linking.createURL("/").split(":")[0],
      labels: {
        attention: t("devices.companions.avatarStatus.awaiting"),
        running: t("devices.companions.avatarStatus.running"),
        completed: t("devices.companions.avatarStatus.done"),
        error: t("devices.companions.avatarStatus.error"),
        stale: t("devices.liveActivity.waitingForUpdate"),
      },
      initiallyRegistered:
        !paused &&
        registeredRef.current?.key === registrationKey &&
        registeredRef.current.hasActivity,
      onRegistered: (hasActivity) =>
        setRegistered((previous) =>
          previous?.key === registrationKey &&
          previous.hasActivity === hasActivity
            ? previous
            : { key: registrationKey, hasActivity },
        ),
    });
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") sync.sync(true);
    });
    return () => {
      listener.remove();
      sync.dispose();
    };
  }, [
    initialized,
    isAuthenticated,
    scope,
    preferencesHydrated,
    filtersActive,
    liveActivityReady,
    liveActivityOff,
    registrationKey,
    recovery,
    getAccessToken,
    t,
    status,
  ]);
  const refreshRoster = useRef<() => void>(() => {});
  useEffect(() => {
    const write = native?.updateForeground?.bind(native);
    if (
      !write ||
      !scope ||
      !isAuthenticated ||
      !preferencesHydrated ||
      !liveActivityReady ||
      liveActivityOff ||
      filtersActive ||
      registered?.key !== registrationKey ||
      !registered.hasActivity ||
      status !== "online"
    )
      return;
    let current: ReturnType<typeof startForegroundTaskActivity> | undefined;
    const resume = () => {
      current?.dispose();
      current = undefined;
      if (AppState.currentState !== "active") return;
      current = startForegroundTaskActivity(linkRef.current, {
        active: () => AppState.currentState === "active" && linkRef.current.status === "online",
        labels: {
          attention: t("devices.companions.avatarStatus.awaiting"),
          running: t("devices.companions.avatarStatus.running"),
          completed: t("devices.companions.avatarStatus.done"),
          error: t("devices.companions.avatarStatus.error"),
        },
        staleDetail: t("devices.liveActivity.waitingForUpdate"),
        url: (deviceId, sessionId) => Linking.createURL(`/sessions/${encodeURIComponent(sessionId)}`, { queryParams: { deviceId } }),
        write: (state, observedAt) => write(scope, state ? JSON.stringify(state) : null, observedAt),
      });
    };
    resume();
    refreshRoster.current = () => {
      const { lastPresenceBatch, lastPresenceSnapshot } = linkRef.current;
      const snapshots = lastPresenceBatch?.length
        ? lastPresenceBatch
        : lastPresenceSnapshot ? [lastPresenceSnapshot] : [];
      if (current && snapshots.some(snapshot => current?.rosterChanged(snapshot))) resume();
    };
    const conflict = native?.addListener?.("foregroundActivityConflict", () => { void current?.recheck(); });
    const listener = AppState.addEventListener("change", resume);
    return () => {
      conflict?.remove();
      listener.remove();
      current?.dispose();
      refreshRoster.current = () => {};
    };
  }, [registered, scope, preferencesHydrated, liveActivityReady, liveActivityOff, filtersActive, registrationKey, status, link.connectionEpoch, link.rosterVersion, isAuthenticated, t]);
  useEffect(() => refreshRoster.current(), [link.lastPresenceBatch, link.lastPresenceSnapshot]);
  const refreshLocal = useRef<(force?: boolean) => void>(() => {});
  const localEnabled = liveActivityReady && !liveActivityOff && (filtersActive || !native?.getPushRegistration ||
    (registered?.key === registrationKey && !registered.hasActivity));
  useEffect(() => {
    if (!native || !initialized || !isAuthenticated || !accountId ||
        !preferencesHydrated || !localEnabled) return;
    const readRegistration = native.getPushRegistration?.bind(native);
    let snoozeTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSnoozeWake = (sessions: ReturnType<typeof remoteSessionStore.getHomeSessions>, nowMs: number) => {
      if (snoozeTimer !== undefined) {
        clearTimeout(snoozeTimer);
        snoozeTimer = undefined;
      }
      if (
        AppState.currentState !== "active" ||
        filterContextRef.current.filterScope.taskListMode !== "inbox"
      )
        return;
      let earliest = Number.POSITIVE_INFINITY;
      for (const session of sessions) {
        if (session.status !== "active") continue;
        const until = taskSnoozeUntil(session);
        if (until > nowMs && until < earliest) earliest = until;
      }
      if (!Number.isFinite(earliest)) return;
      snoozeTimer = setTimeout(() => {
        snoozeTimer = undefined;
        controller.sync(true);
      }, Math.min(2_147_483_647, Math.max(50, earliest - nowMs + 50)));
    };
    const controller = createAgentActivitySync((lastSent) => {
      // DeviceLinkProvider clears this store and its subscription ACKs on account
      // changes. Desktop rows carry userId: '' because their database is scoped
      // to the account already; that compatibility field is not an owner ID.
      const { status, getConnectionState, getPresenceAvailability, getSubscriptionIdentity } = linkRef.current;
      const {
        filterScope: currentScope, filterScopeKey: scopeKey, filtersActive: narrowed,
        projectAliases: aliases, cloudTeammateIds: cloudIds, cindyTeammateIds: cindyIds,
        translate,
      } = filterContextRef.current;
      const nowMs = Date.now();
      const homeMetadata = readHomeTaskFilterMetadata(accountId);
      const filterInputs = { nowMs, cloudTeammateIds: cloudIds, cindyTeammateIds: cindyIds, homeMetadata };
      const sessions = remoteSessionStore.getHomeSessions();
      scheduleSnoozeWake(sessions, nowMs);
      const online = sessions.filter(
        (session) =>
          !!session.deviceLinkDeviceId &&
          (getConnectionState?.(session.deviceLinkDeviceId).status ??
            status) === "online" &&
          getPresenceAvailability(session.deviceLinkDeviceId) !== false &&
          (!getSubscriptionIdentity ||
            getSubscriptionIdentity(session.deviceLinkDeviceId, [
              "sessions",
            ]) !== null),
      );
      const onlineRows = new Set(online);
      // Connection state limits fresh question signals, not Home's Lead/Worker ownership.
      const { pendingCounts, visibleWorkers, workerTargets } = projectOrcaQuestionRows(
        sessions,
        remoteSessionStore,
        (session) => onlineRows.has(session) && !session.cacheSeeded && !session.pendingLocalCreation,
      );
      const projected = projectAgentActivity(
        online,
        (session) =>
          remoteSessionStore.getSessionLiveActivity(
            session.id,
            session.deviceLinkDeviceId,
          ),
        {
          attention: translate("devices.companions.avatarStatus.awaiting"),
          running: translate("devices.companions.avatarStatus.running"),
          completed: translate("devices.companions.avatarStatus.done"),
          error: translate("devices.companions.avatarStatus.error"),
        },
        (session) => {
          const target = workerTargets.get(session.id) ?? session;
          return Linking.createURL(`/sessions/${encodeURIComponent(target.id)}`, {
            queryParams: { deviceId: target.deviceLinkDeviceId! },
          });
        },
        translate("devices.liveActivity.waitingForUpdate"),
        {
          ...filterInputs,
          scope: currentScope,
          isRunning: (session) => remoteSessionStore.isSessionRunning(session.id, session.deviceLinkDeviceId),
          pendingInteractionCount: (session) => pendingCounts.get(session.id) ?? 0,
          visibleWorkerIds: visibleWorkers,
          projectAliases: aliases,
          inboxCompletePreviewIds: remoteSessionStore.getInboxCompletePreviewIds(),
        },
      );
      // Only an online projection can confirm the displayed title and counts
      // for a scope. Cached rows can keep that content stale, never republish it
      // or prove that it belongs to a newly selected scope.
      if (projected) {
        const { row, state } = projected;
        return {
          json: JSON.stringify({ accountId: scope, state }),
          // Keep the displayed Lead's identity, even when a tap opens its Worker.
          identity: {
            scopeKey,
            row: { id: row.id, deviceLinkDeviceId: row.deviceLinkDeviceId },
            workerQuestion: visibleWorkers.has(row.id),
          },
        };
      }
      const lastLiveInScope = lastSent?.scopeKey === scopeKey ? lastSent : undefined;
      if (!narrowed || lastLiveInScope) {
        if (!narrowed && status !== "online") return undefined;
        const isLastLiveRow = (session: RemoteSession) =>
          lastLiveInScope?.row.id === session.id &&
          lastLiveInScope.row.deviceLinkDeviceId === session.deviceLinkDeviceId;
        const readCachedVisibleWorkers = () => {
          // Older hosts supply a question only in live state, which is cleared
          // at disconnect. Reuse the last displayed question only to check its
          // visibility below. A known resolved question or cached lead still wins.
          const rows = lastLiveInScope?.workerQuestion
            ? sessions.map((session) =>
                !onlineRows.has(session) && session.orcaRole === "worker" &&
                session.orcaHasPendingQuestion === undefined && isLastLiveRow(session) &&
                !remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId)
                  ? { ...session, orcaHasPendingQuestion: true }
                  : session,
              )
            : sessions;
          return projectOrcaQuestionRows(rows, remoteSessionStore).visibleWorkers;
        };
        let cachedVisibleWorkers: ReadonlySet<string> | undefined;
        const matchesScope = createMobileLiveActivityScopeMatcher(currentScope, filterInputs);
        if (sessions.some((session) => {
          if (onlineRows.has(session) || (narrowed && !isLastLiveRow(session))) return false;
          if (session.orcaRole === "worker") {
            // Cached signals can only retain content, never publish or renew it.
            cachedVisibleWorkers ??= readCachedVisibleWorkers();
          }
          return matchesScope(session, cachedVisibleWorkers);
        })) return undefined;
      }
      return null;
    }, native, () => AppState.currentState === "active",
    readRegistration
      ? async () => (await readRegistration()).isStale === true
      : undefined);
    const unsubscribe = remoteSessionStore.subscribeHomeStatus(() =>
      controller.sync(),
    );
    const unsubscribeFilterMetadata = subscribeHomeTaskFilterMetadata(() => {
      if (filterContextRef.current.filtersActive) controller.sync();
    });
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const resume = () => {
      clearInterval(heartbeat);
      heartbeat = undefined;
      if (AppState.currentState !== "active") return;
      controller.sync(true);
      heartbeat = setInterval(() => controller.sync(), 60_000);
    };
    refreshLocal.current = (force = false) => controller.sync(force);
    resume();
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") resume();
      else {
        clearInterval(heartbeat);
        heartbeat = undefined;
        if (snoozeTimer !== undefined) {
          clearTimeout(snoozeTimer);
          snoozeTimer = undefined;
        }
      }
    });
    return () => {
      refreshLocal.current = () => {};
      controller.dispose();
      clearInterval(heartbeat);
      if (snoozeTimer !== undefined) clearTimeout(snoozeTimer);
      unsubscribe();
      unsubscribeFilterMetadata();
      listener.remove();
    };
  }, [
    initialized,
    isAuthenticated,
    accountId,
    accountGeneration,
    scope,
    preferencesHydrated,
    localEnabled,
  ]);
  useEffect(() => refreshLocal.current(), [
    status, getConnectionState, getPresenceAvailability, getSubscriptionIdentity, presenceVersion,
  ]);
  // Roster metadata and labels refresh the projection without changing saved scope identity.
  useEffect(() => refreshLocal.current(true), [
    filterScope, projectAliases, cloudTeammateIds, cindyTeammateIds, t,
  ]);
  return null;
}
