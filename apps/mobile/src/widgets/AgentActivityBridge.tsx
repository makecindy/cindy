import { useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import * as Linking from "expo-linking";
import { useTranslation } from "react-i18next";
import { isScopedPeer } from "@cindy/device-link";
import { taskInboxWakeAt } from "@cindy/maker-shared/live-task-priority";
import { useAuth } from "@/auth/AuthContext";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { readHomeTaskFilterMetadata, subscribeHomeTaskFilterMetadata, type HomeTaskFilterMetadata } from "@/session/homeTaskFilterMetadata";
import { collectOrcaLeadsWithRunningWorkers, createOrcaWorkerRunningReader } from "@/session/orcaLeadRunning";
import { projectOrcaQuestionRows } from "@/session/orcaQuestionRows";
import { remoteSessionStore } from "@/session/remoteSessionStore";
import type { RemoteSession } from "@/session/types";
import { homeNavigationOwner } from "@/session/useHomeMode";
import { forgetForegroundTaskActivity, startForegroundTaskActivity } from "./foregroundTaskActivity";
import {
  createMobileLiveActivityScopeMatcher,
  projectAgentActivity,
} from "./agentActivity";
import { useMobileHomeFilterContext } from "./useMobileHomeFilterContext";
import { createAgentActivitySync } from "./agentActivitySync";
import { loadLiveActivityPreference, useLiveActivityPreference } from "./liveActivityPreference";
import {
  agentActivityNative as native,
  activityAccountScope,
  startActivityPushSync,
  type ActivityRecoveryState,
} from "./agentActivityPush";

const RESUME_SYNC_DELAY_MS = 1_500;

function teammateMainChats(sessions: readonly RemoteSession[], accountId: string) {
  return sessions.filter((session) =>
    session.source === "bot" && session.companion?.role === "canonical" && !!session.companion.id &&
    session.status === "active" && !session.creationPreviewOnly && !session.cacheSeeded && !session.pendingLocalCreation &&
    (!session.userId || session.userId === accountId) && !!session.deviceLinkDeviceId && !isScopedPeer(session.deviceLinkDeviceId),
  );
}

export function AgentActivityBridge() {
  const {
    initialized,
    isAuthenticated,
    user,
    accountGeneration,
    getAccessToken,
    refreshAccessToken,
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
  const isAndroid = Platform.OS === "android";
  const accountId = user?.id;
  const liveActivity = useLiveActivityPreference();
  const liveActivityReady = liveActivity.ready;
  const liveActivityOff = liveActivityReady && !liveActivity.enabled;
  const preferenceOwner = homeNavigationOwner(user ?? null);
  const scope =
    initialized && isAuthenticated && accountId && native?.configureAccount
      ? activityAccountScope(accountId)
      : accountId;
  const {
    preferencesHydrated,
    filterScope,
    filtersActive,
    filterScopeKey,
    projectAliases,
    cloudTeammateIds,
    cindyTeammateIds,
  } = useMobileHomeFilterContext({
    enabled: Boolean(native && initialized && isAuthenticated && accountId),
    accountId,
    preferenceOwner,
    accountGeneration,
  });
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
  const registeredRef = useRef(registered);
  registeredRef.current = registered;
  useEffect(() => {
    if (!native || !initialized) return;
    if (native.configureAccount) {
      const nextScope = isAuthenticated ? (scope ?? null) : null;
      const call = isAndroid
        ? native.configureAccount(
            nextScope,
            isAuthenticated ? (accountId ?? null) : null,
            t("settings.notifications.liveUpdates"),
          )
        : native.configureAccount(nextScope);
      void call.catch(() => {});
      return;
    }
    native.setState(null);
    return () => native?.setState(null);
  }, [initialized, isAuthenticated, accountId, accountGeneration, scope, isAndroid, t]);
  useEffect(() => {
    if (!native?.setPreferenceEnabled || !liveActivityReady) return;
    void native.setPreferenceEnabled(!liveActivityOff).catch(() => {});
  }, [liveActivityReady, liveActivityOff]);
  useEffect(() => {
    if (!native || liveActivityReady) return;
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void loadLiveActivityPreference();
    });
    return () => listener.remove();
  }, [liveActivityReady]);
  useEffect(() => {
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
    const paused = filtersActive || liveActivityOff;
    const sync = startActivityPushSync({
      recovery,
      accountScope: scope,
      paused,
      getAccessToken,
      refreshAccessToken,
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
    let disposed = false;
    const cleanups: Array<() => void> = [];
    if (isAndroid) {
      void Promise.all([
        import("@/notifications/androidPushAvailability"),
        import("@/notifications/chatBackground"),
        import("@/notifications/pushNotifications"),
        import("@/notifications/nativeNotifications"),
      ]).then(([availability, chatBg, pushNotif, nativeNotif]) => {
        if (disposed) return;
        cleanups.push(availability.subscribeAndroidPushAvailability(() => { void sync.sync(); }));
        cleanups.push(chatBg.subscribeChatBackground(() => { void sync.sync(); }));
        cleanups.push(pushNotif.subscribePushPreferences(() => { void sync.sync(); }));
        let lastToken: unknown;
        const tokenSub = nativeNotif.default.addPushTokenListener((deviceToken) => {
          if (deviceToken.data === lastToken) return;
          lastToken = deviceToken.data;
          void sync.sync();
        });
        cleanups.push(() => tokenSub.remove());
      }).catch(() => {});
    }
    return () => {
      disposed = true;
      for (const cleanup of cleanups) cleanup();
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
    if (!isAuthenticated) forgetForegroundTaskActivity();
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
        rootUrl: Linking.createURL("/"),
        ongoingOnly: isAndroid,
        memoryKey: registrationKey,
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
    let catalog: readonly RemoteSession[] | undefined;
    let mainChats: RemoteSession[] = [];
    const refreshChats = () => {
      if (Platform.OS !== "ios" || filterContextRef.current.filtersActive) return false;
      const nextCatalog = remoteSessionStore.getSessions();
      if (catalog === nextCatalog) return false;
      catalog = nextCatalog;
      const next = teammateMainChats(catalog, accountId);
      if (next.length === mainChats.length && next.every((row, index) => row === mainChats[index])) return false;
      mainChats = next;
      return true;
    };
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let snoozeTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSnoozeWake = (
      sessions: ReturnType<typeof remoteSessionStore.getHomeSessions>,
      nowMs: number,
      autoRuns: HomeTaskFilterMetadata["autoRuns"],
    ) => {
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
        earliest = Math.min(earliest, taskInboxWakeAt(session, autoRuns?.(session), nowMs));
      }
      if (!Number.isFinite(earliest)) return;
      snoozeTimer = setTimeout(() => {
        snoozeTimer = undefined;
        controller.sync(true);
      }, Math.min(2_147_483_647, Math.max(50, earliest - nowMs + 50)));
    };
    const controller = createAgentActivitySync((lastSent) => {
      const { status, getConnectionState, getPresenceAvailability, getSubscriptionIdentity } = linkRef.current;
      const {
        filterScope: currentScope, filterScopeKey: scopeKey, filtersActive: narrowed,
        projectAliases: aliases, cloudTeammateIds: cloudIds, cindyTeammateIds: cindyIds,
        translate,
      } = filterContextRef.current;
      const nowMs = Date.now();
      const homeMetadata = readHomeTaskFilterMetadata(accountId);
      const filterInputs = { nowMs, cloudTeammateIds: cloudIds, cindyTeammateIds: cindyIds, homeMetadata };
      const homeSessions = remoteSessionStore.getHomeSessions();
      scheduleSnoozeWake(homeSessions, nowMs, homeMetadata?.autoRuns);
      const deviceOnline = new Map<string, boolean>();
      const isDeviceOnline = (deviceId: string) => {
        const known = deviceOnline.get(deviceId);
        if (known !== undefined) return known;
        const reachable =
          (getConnectionState?.(deviceId).status ?? status) === "online" &&
          getPresenceAvailability(deviceId) !== false &&
          (!getSubscriptionIdentity || getSubscriptionIdentity(deviceId, ["sessions"]) !== null);
        deviceOnline.set(deviceId, reachable);
        return reachable;
      };
      const lastLiveInScope = lastSent?.scopeKey === scopeKey ? lastSent : undefined;
      const isLastLiveRow = (session: RemoteSession) =>
        lastLiveInScope?.row.id === session.id &&
        lastLiveInScope.row.deviceLinkDeviceId === session.deviceLinkDeviceId;
      refreshChats();
      const chats = narrowed || status !== "online" ? [] : mainChats.filter((session) => {
        const { id, deviceLinkDeviceId } = session;
        if (!deviceLinkDeviceId || !isDeviceOnline(deviceLinkDeviceId)) return isLastLiveRow(session);
        const phase = remoteSessionStore.getSessionLiveActivity(id, deviceLinkDeviceId)?.phase;
        return phase === "running" || phase === "needs-interaction" || remoteSessionStore.isSessionRunning(id, deviceLinkDeviceId);
      });
      const sessions = chats.length ? homeSessions.concat(chats) : homeSessions;
      const online = sessions.filter(
        (session) => !!session.deviceLinkDeviceId && isDeviceOnline(session.deviceLinkDeviceId),
      );
      const onlineRows = new Set(online);
      const canReadSignals = (session: RemoteSession) =>
        onlineRows.has(session) && !session.cacheSeeded && !session.pendingLocalCreation;
      const leadsWithRunningWorkers = collectOrcaLeadsWithRunningWorkers(sessions.filter(canReadSignals), createOrcaWorkerRunningReader(remoteSessionStore, () => false));
      const { pendingCounts, visibleWorkers, workerTargets } = projectOrcaQuestionRows(
        sessions,
        remoteSessionStore,
        canReadSignals,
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
          ongoingOnly: isAndroid,
          isRunning: (session) => remoteSessionStore.isSessionRunning(session.id, session.deviceLinkDeviceId),
          hasRunningWorker: (session) => leadsWithRunningWorkers.has(session.id),
          pendingInteractionCount: (session) => pendingCounts.get(session.id) ?? 0,
          visibleWorkerIds: visibleWorkers,
          projectAliases: aliases,
          inboxCompletePreviewIds: remoteSessionStore.getInboxCompletePreviewIds(),
        },
      );
      if (projected) {
        const { row, state } = projected;
        return {
          json: JSON.stringify({ accountId: scope, state }),
          status: state.status,
          identity: {
            scopeKey,
            row: { id: row.id, deviceLinkDeviceId: row.deviceLinkDeviceId },
            workerQuestion: visibleWorkers.has(row.id),
          },
        };
      }
      if (!narrowed || lastLiveInScope) {
        if (!narrowed && status !== "online") return undefined;
        const readCachedVisibleWorkers = () => {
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
        const matchesScope = createMobileLiveActivityScopeMatcher(currentScope, {
          ...filterInputs,
          readActivity: (session) =>
            remoteSessionStore.getSessionLiveActivity(session.id, session.deviceLinkDeviceId),
          pendingInteractionCount: (session) =>
            remoteSessionStore.getPendingInteractions(session.id, session.deviceLinkDeviceId).length,
        });
        if (sessions.some((session) => {
          if (onlineRows.has(session) || (narrowed && !isLastLiveRow(session))) return false;
          if (session.orcaRole === "worker") {
            cachedVisibleWorkers ??= readCachedVisibleWorkers();
          }
          return matchesScope(session, cachedVisibleWorkers);
        })) return undefined;
      }
      return null;
    }, native, () => AppState.currentState === "active" && resumeTimer === undefined,
    readRegistration
      ? async () => (await readRegistration()).isStale === true
      : undefined);
    const unsubscribeCatalog = Platform.OS === "ios" ? remoteSessionStore.subscribeSessionCatalog(() => {
      if (AppState.currentState === "active" && refreshChats()) controller.sync();
    }) : undefined;
    const unsubscribe = remoteSessionStore.subscribeHomeStatus(() => controller.sync());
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
      const resumePending = resumeTimer !== undefined;
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
      if (state === "active") {
        resumeTimer = setTimeout(() => { resumeTimer = undefined; resume(); }, RESUME_SYNC_DELAY_MS);
      } else {
        if (resumePending) controller.flush();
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
      clearTimeout(resumeTimer);
      clearInterval(heartbeat);
      if (snoozeTimer !== undefined) clearTimeout(snoozeTimer);
      unsubscribe();
      unsubscribeCatalog?.();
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
  useEffect(() => refreshLocal.current(true), [
    filterScope, projectAliases, cloudTeammateIds, cindyTeammateIds, t,
  ]);
  return null;
}
