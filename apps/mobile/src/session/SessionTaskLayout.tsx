import { SessionDrawerNavigationContext } from './SessionDrawerNavigationContext';
import { drawerConversationTarget, taskListEntryParams } from './taskListNavigationPolicy';
import { forwardNavigationLock } from '@/utils/navigationLock';
import { usePendingOpenArrival } from './pendingOpen';
import type { Href } from 'expo-router';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getConfirmedCloudCompanionActors, useConfirmedCloudCompanionActors } from '@/chat/confirmedCloudCompanion';
import { useStableReturningCallback } from '@/hooks/useStableCallback';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import {
  peekRemoteResourceSnapshot,
  readRemoteResourceSnapshot,
  remoteResourceCacheRevision,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { resolveCompanionEntrySessionId } from './companionHomeResolution';
import { incomingShareDestination, retargetIncomingShareDestination, useIncomingShareRouteHandoff } from './incomingShare';
import { Alert, Keyboard, Platform, StyleSheet, View } from 'react-native';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { useAdaptiveWindow, useAdaptiveWindowDimensions } from '@/platform/AdaptiveWindowContext';
import { useSessionHeaderHeight } from './useSessionHeaderHeight';
import { PluginSessionPage } from './PluginSessionPage';
import { CindyMakeSessionGate, CompanionHomeEntryResolver } from './CindyMakeSessionGate';
import { SessionTaskDrawerProvider } from './SessionTaskDrawer';
import { buildWideSessionNavLayout } from './wideSessionNav';
import { sharedStatusRowTrailingReserve } from '@/platform/windowGeometry';
import { useSessionPaneLayout, useSessionSidebarWidthPreference } from './ResidentHomeList';
import { remoteSessionStore, useRemoteSessionDetail, useRemoteSessionLinkTarget } from './remoteSessionStore';
import { SessionListDrawer } from './SessionListDrawer';
import { sessionReturnsToTaskList, switchDrawerSessionInPlace, taskListSessionTarget, type SessionRouteParamsNavigation } from './sessionDrawerNavigation';
import {
  isSameSessionRemovalTarget,
  pickNextSessionAfterRemoval,
  sessionRemovalIdentityKey,
  type SessionRemovalAdvanceHandle,
  type SessionRemovalAdvanceOptions,
  type SessionRemovalIdentity,
  type SidebarSessionRemovalBridge,
} from './sessionRemovalNavigation';
import type { RemoteSessionListItem } from './sessionList';
import { SideChatTaskBoundary } from './SideChatTaskBoundary';
import type { RemoteSession } from './types';
import { resolveSessionLinkDeviceId } from './sessionLinks';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { useTaskListBack } from '@/utils/useTaskListBack';
import { useConfirmedCreationCancellation } from './useConfirmedCreationCancellation';

export interface SessionTaskChrome {
  beforeSessionSwitchRef: RefObject<(() => void) | null>;
  deferSendNavigationRef: RefObject<((leave: () => void) => boolean) | null>;
  newSessionActionRef: RefObject<(() => void) | null>;
  prepareSessionRemovalAdvance: (
    target: SessionRemovalIdentity,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null;
  resumeHomeMove?: () => void;
  resolvedDeviceId: string;
  companionSendNeedsConfirmation?: boolean;
  canSubmitCompanionDraft?: () => boolean;
  companionSendHomeBinding?: string;
  companionRecovery?: { botId: string; confirmed: boolean; isCurrent(botId: string, deviceId: string, sessionId: string): boolean };
  confirmedCompanionDraftMove?: { deviceName: string; canContinue(): boolean; continue(): boolean };
  preserveLocalDraftOnRebind: boolean;
  resolvedSessionId?: string;
  shareRouteHandoff: ReturnType<typeof useIncomingShareRouteHandoff>;
}

export function SessionTaskLayout({ children }: {
  children(chrome: SessionTaskChrome): ReactNode;
}) {
  const params = useLocalSearchParams<{
    sessionId: string;
    sessionEntry?: string;
    deviceId?: string;
    deviceIdSource?: string;
    deviceName?: string;
    resourceCollectionId?: string;
    resourceHistorySessionId?: string;
    resourceKind?: string;
    resourceId?: string;
    resourceThreadRootSessionId?: string;
    resourceThreadRootClientId?: string;
    focusClientId?: string;
    taskListEntry?: string;
  }>();
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const sessionId = readRouteParam(params.sessionId) ?? '';
  const currentBotId = readRouteParam(params.resourceKind) === 'bot' ? (readRouteParam(params.resourceId) ?? undefined) : undefined;
  const linkedDeviceId = readRouteParam(params.deviceId);
  const listedSession = useRemoteSessionLinkTarget(sessionId);
  const explicitlyLinked = useRemoteSessionDetail(linkedDeviceId ?? '', sessionId);
  const pageLink = explicitlyLinked?.source === 'plugin-page' || listedSession?.source === 'plugin-page';
  const { user, accountGeneration } = useAuth();
  const { status, connectionEpoch } = useDeviceLinkPeerConnection();
  const confirmedActors = useConfirmedCloudCompanionActors(connectionEpoch);
  const [approvedDraftMove, setApprovedDraftMove] = useState<string | null>(null);
  const { getPresenceAvailability } = useDeviceLinkActions();
  const cachedHome = pageLink
    || readRouteParam(params.resourceThreadRootSessionId)
    || readRouteParam(params.resourceThreadRootClientId)
    || readRouteParam(params.resourceHistorySessionId) === sessionId
    || readRouteParam(params.focusClientId)
    ? null
    : remoteSessionStore.getCompanionHomeTarget?.(
        sessionId, currentBotId, `${user?.id ?? ''}:${accountGeneration}`, { status, connectionEpoch, getPresenceAvailability },
      ) ?? null;
  const deviceId = ((pageLink ? linkedDeviceId : undefined) ?? resolveSessionLinkDeviceId({
    listedDeviceId: listedSession?.canonicalDeviceId ?? listedSession?.deviceLinkDeviceId,
    listedPhysicalDeviceId: listedSession?.deviceLinkDeviceId,
    linkedDeviceId,
    deviceIdSource: readRouteParam(params.deviceIdSource),
    resourceKind: readRouteParam(params.resourceKind),
    canonicalizeDeviceId: remoteSessionStore.resolveCanonicalDeviceId,
    preserveLinkedDevice: Boolean(
      readRouteParam(params.resourceThreadRootSessionId)
      || readRouteParam(params.resourceThreadRootClientId)
      || readRouteParam(params.focusClientId),
    ),
    companionHomeDeviceId: cachedHome?.deviceId,
    currentDeviceId: remoteSessionStore.getSessionDeviceId(sessionId),
  })) ?? '';
  const session = useRemoteSessionDetail(deviceId, sessionId);
  const navigation = useNavigation<SessionRouteParamsNavigation>();
  const router = useRouter();
  const focused = useIsFocused();
  const paneLayout = useSessionPaneLayout();
  usePendingOpenArrival(params, focused, paneLayout.persistent && !paneLayout.sidebarCollapsed && !(Platform.OS === 'ios' && Platform.isPad));
  const legacyHistory = readRouteParam(params.resourceHistorySessionId) === sessionId && !!sessionId;
  const normalizedLegacyHistoryRef = useRef<{ sessionId: string; deviceId: string } | null>(null);
  if (legacyHistory && deviceId) {
    normalizedLegacyHistoryRef.current = { sessionId, deviceId };
  } else if (
    normalizedLegacyHistoryRef.current
    && (normalizedLegacyHistoryRef.current.sessionId !== sessionId
      || (linkedDeviceId && normalizedLegacyHistoryRef.current.deviceId !== linkedDeviceId))
  ) {
    normalizedLegacyHistoryRef.current = null;
  }
  const pinnedLegacyHistory = legacyHistory || Boolean(
    normalizedLegacyHistoryRef.current
    && normalizedLegacyHistoryRef.current.sessionId === sessionId
    && (!linkedDeviceId || normalizedLegacyHistoryRef.current.deviceId === linkedDeviceId),
  );
  const pinnedLegacyHistoryDeviceId = pinnedLegacyHistory
    ? (normalizedLegacyHistoryRef.current?.deviceId || linkedDeviceId || deviceId)
    : '';
  useEffect(() => {
    if (!pinnedLegacyHistory || !sessionId || !pinnedLegacyHistoryDeviceId) return undefined;
    remoteSessionStore.pinLegacyHistorySession?.(sessionId, pinnedLegacyHistoryDeviceId);
    return () => {
      remoteSessionStore.unpinLegacyHistorySession?.(sessionId, pinnedLegacyHistoryDeviceId);
    };
  }, [pinnedLegacyHistory, pinnedLegacyHistoryDeviceId, sessionId]);
  const isCompanionThread = Boolean(
    readRouteParam(params.resourceThreadRootSessionId)
    || readRouteParam(params.resourceThreadRootClientId),
  );
  const routeResourceKind = readRouteParam(params.resourceKind);
  const routeResourceId = readRouteParam(params.resourceId);
  const routeResourceCollectionId = readRouteParam(params.resourceCollectionId);
  const routeDeviceIdSource = readRouteParam(params.deviceIdSource);
  const routeFocusClientId = readRouteParam(params.focusClientId);
  const authOwner = getMobileAuthOwner();
  const canResolveHome = Boolean(sessionId)
    && !authOwner.switching
    && !pageLink
    && !pinnedLegacyHistory
    && !isCompanionThread
    && !routeFocusClientId
    && routeDeviceIdSource !== 'mcp-app'
    && !isSharedTaskPeer(linkedDeviceId);
  useEffect(() => {
    if (!canResolveHome || !authOwner.accountId) return;
    if (peekRemoteResourceSnapshot(authOwner.accountId)) return;
    void readRemoteResourceSnapshot(authOwner.accountId).catch(() => undefined);
  }, [authOwner.accountId, canResolveHome]);
  const companionHomeTarget = canResolveHome ? cachedHome : null;
  const companionLookupScope = companionHomeTarget
    ? JSON.stringify([authOwner.generation, sessionId, companionHomeTarget.deviceId, companionHomeTarget.botId])
    : null;
  const [resolvedCanonical, setResolvedCanonical] = useState<{
    scope: string;
    sessionId: string;
  } | null>(null);
  const entrySessionId = companionHomeTarget
    ? resolveCompanionEntrySessionId({
        sessionId,
        target: companionHomeTarget,
        linkedDeviceId,
        listedSession,
        sessionDeviceId: remoteSessionStore.getSessionDeviceId(sessionId),
        originDeviceName: readRouteParam(params.deviceName),
        canonicalizeDeviceId: remoteSessionStore.resolveCanonicalDeviceId,
        resolvedSessionId: resolvedCanonical?.scope === companionLookupScope ? resolvedCanonical.sessionId : null,
      })
    : sessionId;
  const shareRouteHandoff = useIncomingShareRouteHandoff(
    JSON.stringify([authOwner.generation, linkedDeviceId, sessionId, routeResourceCollectionId, routeResourceKind, routeResourceId]),
    incomingShareDestination(linkedDeviceId ?? '', sessionId),
    incomingShareDestination(linkedDeviceId ?? '', sessionId, {
      collectionId: routeResourceCollectionId ?? '', kind: routeResourceKind ?? '', id: routeResourceId ?? '',
    }),
  );
  const [, resumeHomeMove] = useReducer((revision: number) => revision + 1, 0);
  const committedIdentity = useRef<{
    generation: number;
    deviceId: string;
    sessionId: string;
    key: number;
    handoff: typeof shareRouteHandoff;
    rebound: boolean;
    preserveDraft: boolean;
  } | null>(null);
  const previous = committedIdentity.current;
  const composer = shareRouteHandoff.composer;
  const entryDeviceId = pinnedLegacyHistory ? pinnedLegacyHistoryDeviceId : (companionHomeTarget?.deviceId || deviceId);
  const sameOwner = previous !== null && previous.generation === authOwner.generation;
  const companion = canResolveHome
    && (!!companionHomeTarget || routeResourceKind === 'bot' || listedSession?.source === 'bot');
  const canRebind = companion || (canResolveHome && listedSession?.source === 'desktop');
  const previousTransport = sameOwner && canRebind && previous.deviceId !== entryDeviceId
    ? remoteSessionStore.resolveCanonicalDeviceId?.(
        previous.deviceId,
        companion && linkedDeviceId === previous.deviceId ? readRouteParam(params.deviceName) : undefined,
      ) || previous.deviceId
    : previous?.deviceId;
  const sendHomeBinding = useRef<{ generation: number; sessionId: string; botId: string } | null>(null);
  const linkedPhysicalDevice = linkedDeviceId && (remoteSessionStore.resolveCanonicalDeviceId?.(linkedDeviceId) || linkedDeviceId);
  const marker = listedSession?.source === 'bot' && listedSession.companion?.role === 'canonical' ? listedSession.companion : null;
  const matchesHome = (actors: typeof confirmedActors) => Boolean(status === 'online' && canResolveHome && marker
    && companionHomeTarget?.botId === marker.id && actors.some(actor => actor.kind === 'bot' && !actor.retired
      && actor.externalId === marker.id
      && (remoteSessionStore.resolveCanonicalDeviceId?.(actor.homeDeviceId) || actor.homeDeviceId) === entryDeviceId));
  const confirmedHome = matchesHome(confirmedActors);
  const draftMoveKey = confirmedHome && entrySessionId === sessionId && sameOwner
    && previous.deviceId !== entryDeviceId && composer?.sessionId === sessionId
    ? JSON.stringify([authOwner.generation, connectionEpoch, sessionId, marker!.id, previous.deviceId, entryDeviceId]) : null;
  const draftMoveApproved = !!draftMoveKey && approvedDraftMove === draftMoveKey && !!composer?.canMoveTextDraft();
  const continueDraftMove = useStableReturningCallback((key: string) => {
    if (!draftMoveKey || draftMoveKey !== key || !composer?.canMoveTextDraft()
      || !matchesHome(getConfirmedCloudCompanionActors(connectionEpoch))) return false;
    setApprovedDraftMove(key);
    return true;
  }, () => false);
  const heldTarget = !draftMoveApproved && sameOwner && companion && composer
    && (entryDeviceId !== previousTransport || entrySessionId !== composer.sessionId)
    && composer.hasUnsentWork() ? composer : null;
  const needsCompanionCanonicalLookup = !heldTarget && entrySessionId === null;
  const activeSessionId = heldTarget?.sessionId ?? entrySessionId ?? sessionId;
  const activeDeviceId = heldTarget ? previousTransport || heldTarget.deviceId : entryDeviceId;
  const sameEntry = sameOwner && previous.sessionId === activeSessionId && (previousTransport === activeDeviceId || draftMoveApproved);
  const boundaryKey = sameEntry ? previous.key : (previous?.key ?? 0) + 1;
  const preserveMountedCompanion = Boolean(sameEntry && companion && previous.handoff.composer
    && (previous.rebound || previous.deviceId !== activeDeviceId));
  const preserveLocalDraftOnRebind = Boolean(sameEntry && canRebind
    && (previous.preserveDraft || previous.deviceId !== activeDeviceId || draftMoveApproved)
    && previous.handoff.composer?.hasUnsentWork());
  useLayoutEffect(() => {
    const committed = committedIdentity.current;
    committedIdentity.current = {
      generation: authOwner.generation, deviceId: activeDeviceId, sessionId: activeSessionId,
      key: boundaryKey, handoff: shareRouteHandoff, rebound: preserveMountedCompanion, preserveDraft: preserveLocalDraftOnRebind,
    };
    if (committed && committed.key !== boundaryKey) forwardNavigationLock.reset();
  }, [activeDeviceId, activeSessionId, authOwner.generation, boundaryKey, preserveLocalDraftOnRebind, preserveMountedCompanion, shareRouteHandoff]);
  const activePhysicalDevice = activeDeviceId && (remoteSessionStore.resolveCanonicalDeviceId?.(activeDeviceId) || activeDeviceId);
  const conflictingLink = canResolveHome && marker && !routeResourceKind && linkedPhysicalDevice
    && activePhysicalDevice && linkedPhysicalDevice !== activePhysicalDevice;
  const heldOffHome = heldTarget && marker && entryDeviceId !== activeDeviceId;
  const movedCompanionHome = sameOwner && marker && companionHomeTarget?.botId === marker.id
    && previous.sessionId === activeSessionId && previousTransport !== activeDeviceId;
  const previousBinding = sendHomeBinding.current;
  const retainedBotId = previousBinding?.generation === authOwner.generation && previousBinding.sessionId === sessionId
    ? previousBinding.botId : undefined;
  const boundBotId = canResolveHome && (conflictingLink || heldOffHome || movedCompanionHome) ? marker?.id : retainedBotId;
  const companionSendHomeBinding = canResolveHome ? boundBotId : undefined;
  useLayoutEffect(() => {
    sendHomeBinding.current = boundBotId
      ? { generation: authOwner.generation, sessionId, botId: boundBotId } : null;
  }, [authOwner.generation, sessionId, boundBotId]);
  const companionSendNeedsConfirmation = Boolean(heldOffHome
    || (companionSendHomeBinding && (!confirmedHome || entryDeviceId !== activeDeviceId)));
  const canSubmitCompanionDraft = useStableReturningCallback(() => !heldOffHome
    && (!companionSendHomeBinding || (entryDeviceId === activeDeviceId && matchesHome(getConfirmedCloudCompanionActors(connectionEpoch)))),
  () => false);
  const recoveryBotId = canResolveHome && entrySessionId === activeSessionId && !heldTarget ? marker?.id : undefined;
  const isCurrentRecoveryHome = useStableReturningCallback((botId: string, deviceId: string, sessionId: string) => Boolean(focused && recoveryBotId === botId
    && activeDeviceId === deviceId && activeSessionId === sessionId
    && isMobileAuthOwnerCurrent(authOwner) && entryDeviceId === activeDeviceId
    && matchesHome(getConfirmedCloudCompanionActors(connectionEpoch))), () => false);
  const readyHome = !companionSendNeedsConfirmation && !heldTarget && focused && entrySessionId && activeDeviceId
    ? companionHomeTarget : null;
  const activeSessionDetail = useRemoteSessionDetail(activeDeviceId, activeSessionId);
  const activeSession = activeSessionId === sessionId && activeDeviceId === deviceId ? session : activeSessionDetail;
  const companionTargetDeviceName = companionHomeTarget
    ? (knownMobileDeviceName(
        companionHomeTarget.deviceId,
        companionHomeTarget.deviceName,
        remoteSessionStore.getDeviceDirectory?.()?.devices ?? remoteSessionStore.getDeviceIdentity?.() ?? [],
      ) ?? '')
    : '';
  useLayoutEffect(() => {
    if (!readyHome || !canSubmitCompanionDraft() || (approvedDraftMove && preserveLocalDraftOnRebind)) return;
    const originDevices = [...new Set([
      linkedDeviceId,
      listedSession?.deviceLinkDeviceId,
      listedSession?.canonicalDeviceId,
      deviceId,
    ].filter((value): value is string => Boolean(value)))];
    const resourceCollectionId = routeResourceCollectionId || 'teammates';
    const targetResource = { collectionId: resourceCollectionId, kind: 'bot', id: readyHome.botId };
    const resourceTargetDestination = incomingShareDestination(activeDeviceId, activeSessionId, targetResource);
    const resourceOrigins = originDevices.flatMap((originDeviceId) => {
      const origins = [incomingShareDestination(originDeviceId, sessionId, targetResource)];
      if (routeResourceId && routeResourceId !== readyHome.botId) {
        origins.push(incomingShareDestination(originDeviceId, sessionId, {
          collectionId: resourceCollectionId,
          kind: routeResourceKind || 'bot',
          id: routeResourceId,
        }));
      }
      return origins;
    });
    retargetIncomingShareDestination(resourceOrigins, resourceTargetDestination, shareRouteHandoff.owners.resource);
    const taskTargetDestination = incomingShareDestination(activeDeviceId, activeSessionId);
    const taskOrigins = [...new Set([...originDevices, activeDeviceId])]
      .map((originDeviceId) => incomingShareDestination(originDeviceId, sessionId));
    retargetIncomingShareDestination(taskOrigins, taskTargetDestination, shareRouteHandoff.owners.task);
  }, [
    activeDeviceId,
    activeSessionId,
    readyHome,
    canSubmitCompanionDraft,
    approvedDraftMove,
    preserveLocalDraftOnRebind,
    shareRouteHandoff.owners,
    deviceId,
    linkedDeviceId,
    listedSession?.canonicalDeviceId,
    listedSession?.deviceLinkDeviceId,
    routeResourceCollectionId,
    routeResourceId,
    routeResourceKind,
    sessionId,
  ]);
  useEffect(() => {
    if (!readyHome || !canSubmitCompanionDraft()) return;
    const needsDeviceUpdate = activeDeviceId !== linkedDeviceId;
    const needsSessionUpdate = activeSessionId !== sessionId;
    const needsResourceParams = routeResourceKind !== 'bot'
      || routeResourceId !== readyHome.botId
      || routeResourceCollectionId !== 'teammates';
    if (!needsDeviceUpdate && !needsSessionUpdate && !needsResourceParams) return;
    router.setParams?.({
      deviceId: activeDeviceId,
      ...(companionTargetDeviceName ? { deviceName: companionTargetDeviceName } : {}),
      ...(needsSessionUpdate ? { sessionId: activeSessionId } : {}),
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: readyHome.botId,
    });
  }, [
    activeDeviceId,
    activeSessionId,
    readyHome,
    canSubmitCompanionDraft,
    companionTargetDeviceName,
    linkedDeviceId,
    routeResourceCollectionId,
    routeResourceId,
    routeResourceKind,
    router,
    sessionId,
  ]);
  useEffect(() => {
    if (companionHomeTarget || heldTarget || pinnedLegacyHistory || !focused || !sessionId || linkedDeviceId || !activeDeviceId) return;
    const resolvedDeviceName = knownMobileDeviceName(
      activeDeviceId,
      activeSession?.deviceLinkDeviceName ?? listedSession?.deviceLinkDeviceName ?? readRouteParam(params.deviceName),
      remoteSessionStore.getDeviceDirectory?.()?.devices ?? remoteSessionStore.getDeviceIdentity?.() ?? [],
    );
    router.setParams?.({
      deviceId: activeDeviceId,
      ...(resolvedDeviceName ? { deviceName: resolvedDeviceName } : {}),
    });
  }, [
    activeDeviceId,
    activeSession?.deviceLinkDeviceName,
    companionHomeTarget,
    focused,
    heldTarget,
    linkedDeviceId,
    listedSession?.deviceLinkDeviceName,
    params.deviceName,
    pinnedLegacyHistory,
    router,
    sessionId,
  ]);
  useEffect(() => {
    if (legacyHistory && deviceId) {
      remoteSessionStore.pinLegacyHistorySession?.(sessionId, deviceId);
      switchDrawerSessionInPlace(navigation, {
        sessionId, deviceId, deviceName: knownMobileDeviceName(
          deviceId,
          readRouteParam(params.deviceName),
          remoteSessionStore.getDeviceDirectory?.()?.devices ?? remoteSessionStore.getDeviceIdentity?.() ?? [],
        ) ?? '',
        focusClientId: readRouteParam(params.focusClientId) ?? undefined,
        ...taskListEntryParams(params),
      }, false);
    }
  }, [legacyHistory, deviceId, sessionId, navigation, params.deviceName, params.focusClientId, params.taskListEntry]);
  const adaptiveWindow = useAdaptiveWindow();
  const dimensions = useAdaptiveWindowDimensions();
  const nativeHeaderHeight = useSessionHeaderHeight(JSON.stringify([
    dimensions.width, dimensions.height, dimensions.fontScale,
    adaptiveWindow.insets.top, adaptiveWindow.insets.bottom, adaptiveWindow.insets.left, adaptiveWindow.insets.right, adaptiveWindow.barEdge,
  ]));
  const sidebarWidthPreference = useSessionSidebarWidthPreference();
  const floatingWidth = buildWideSessionNavLayout({ windowWidth: adaptiveWindow.width,
    preferredWidth: sidebarWidthPreference.width, trailingReserve: sharedStatusRowTrailingReserve(adaptiveWindow, nativeHeaderHeight) }).drawerWidth;
  const shareDrawer = Platform.OS === 'ios' && (paneLayout.persistent || floatingWidth > 0);
  const { t } = useTranslation();
  const beforeSessionSwitchRef = useRef<(() => void) | null>(null);
  const deferSendNavigationRef = useRef<((leave: () => void) => boolean) | null>(null);
  const newSessionActionRef = useRef<(() => void) | null>(null);
  const goBackOneLevel = useGuardedBack();
  const backToTaskList = useTaskListBack();
  const returnsToTaskList = sessionReturnsToTaskList(
    params,
    Boolean(companionHomeTarget || routeResourceKind === 'bot'),
    Boolean(readRouteParam(params.resourceThreadRootSessionId)),
  );
  const goBack = returnsToTaskList ? backToTaskList : goBackOneLevel;
  const persistentRef = useRef(paneLayout.persistent);
  persistentRef.current = paneLayout.persistent;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  useConfirmedCreationCancellation(activeSessionId, activeDeviceId, () => focusedRef.current, () => {
    if (!deferSendNavigationRef.current?.(goBack)) goBack();
  });
  const currentSessionIdentityRef = useRef<SessionRemovalIdentity>({
    sessionId: activeSessionId,
    deviceId: activeDeviceId || null,
    source: activeSession?.source ?? null,
  });
  currentSessionIdentityRef.current = {
    sessionId: activeSessionId,
    deviceId: activeDeviceId || null,
    source: activeSession?.source ?? null,
  };
  const sessionRemovalBridgeRef = useRef<SidebarSessionRemovalBridge>({
    readSnapshot: null,
    prepareNextSelection: null,
    prepareAdvance: null,
  });
  const pendingLocalRemovalsRef = useRef(new Map<string, Set<object>>());
  const isLocalRemovalPending = useCallback((ownerDeviceId: string, removedSessionId: string) => {
    const key = sessionRemovalIdentityKey({
      sessionId: removedSessionId,
      deviceId: ownerDeviceId,
      source: 'side-chat',
    });
    return (pendingLocalRemovalsRef.current.get(key)?.size ?? 0) > 0;
  }, []);
  const prepareSessionRemovalAdvance = useCallback((
    target: SessionRemovalIdentity,
    options?: SessionRemovalAdvanceOptions,
  ): SessionRemovalAdvanceHandle | null => {
    if (!persistentRef.current && !options?.returnToParent) return null;
    const isCurrent = () => focusedRef.current && isSameSessionRemovalTarget(currentSessionIdentityRef.current, target);
    if (!isCurrent()) return null;
    const before = options?.returnToParent ? undefined
      : sessionRemovalBridgeRef.current.readSnapshot?.({ includeArchived: options?.includeArchived });
    const targetKey = sessionRemovalIdentityKey(target);
    const token = {};
    let activeTokens = pendingLocalRemovalsRef.current.get(targetKey);
    if (!activeTokens) {
      activeTokens = new Set();
      pendingLocalRemovalsRef.current.set(targetKey, activeTokens);
    }
    activeTokens.add(token);
    let settled = false;
    const releasePendingRemoval = () => {
      const tokens = pendingLocalRemovalsRef.current.get(targetKey);
      if (!tokens) return;
      tokens.delete(token);
      if (tokens.size === 0) pendingLocalRemovalsRef.current.delete(targetKey);
    };
    return {
      cancel: () => {
        if (settled) return;
        settled = true;
        releasePendingRemoval();
      },
      commit: () => {
        if (settled) return false;
        settled = true;
        releasePendingRemoval();
        if (!isCurrent()) return false;
        if (options?.returnToParent) {
          options.returnToParent();
          return true;
        }
        const live = persistentRef.current ? sessionRemovalBridgeRef.current.readSnapshot?.({
          includeArchived: options?.includeArchived,
          excludedTarget: target,
        }) : undefined;
        const nextItem = before && live && pickNextSessionAfterRemoval(before, live, target, {
          ...options,
          canSelect: (item) => taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id)) !== null,
        });
        const preparedItem = nextItem && (sessionRemovalBridgeRef.current.prepareNextSelection?.(nextItem) ?? nextItem);
        const destination = preparedItem && nextItem && (
          taskListSessionTarget(preparedItem, id => remoteSessionStore.getSessionDeviceId(id))
          ?? taskListSessionTarget(nextItem, id => remoteSessionStore.getSessionDeviceId(id))
        );
        if (!destination && !options?.onNoNext) return false;
        const performNavigation = () => {
          if (!isCurrent()) return;
          if (!destination) {
            options?.onNoNext?.();
            return;
          }
          beforeSessionSwitchRef.current?.();
          switchDrawerSessionInPlace(navigation, destination);
        };
        if (!deferSendNavigationRef.current?.(performNavigation)) performNavigation();
        return !!destination;
      },
    };
  }, [navigation]);
  const dismissRemovedSidebarTask = useCallback(() => {
    Keyboard.dismiss();
    goBack();
  }, [goBack]);
  sessionRemovalBridgeRef.current.prepareAdvance = useCallback((target, options) =>
    prepareSessionRemovalAdvance(target, { onNoNext: dismissRemovedSidebarTask, ...options }),
  [dismissRemovedSidebarTask, prepareSessionRemovalAdvance]);
  const runSidebarNavigation = useCallback((action: () => boolean | void) => {
    if (!deferSendNavigationRef.current?.(action)) return action();
  }, []);
  const switchConversation = useCallback((href: Href) => {
    const target = drawerConversationTarget(href);
    if (!target) return false;
    if (target.deviceId === activeDeviceId && target.sessionId === activeSessionId
      && (target.resourceId ?? null) === readRouteParam(params.resourceId)
      && !target.focusClientId && !target.companionSettings) return true;
    const performSwitch = () => {
      beforeSessionSwitchRef.current?.();
      switchDrawerSessionInPlace(navigation, target);
    };
    if (!deferSendNavigationRef.current?.(performSwitch)) performSwitch();
    return true;
  }, [navigation, activeDeviceId, activeSessionId, params.resourceId]);
  const selectSession = useCallback((item: RemoteSessionListItem) => {
    const target = item.session as RemoteSession;
    const focusClientId = 'searchFocusClientId' in item
      ? (item as { searchFocusClientId?: string }).searchFocusClientId : undefined;
    if (target.id === activeSessionId && (target.source !== 'plugin-page' || target.deviceLinkDeviceId === activeDeviceId)
      && !focusClientId && !('searchLocallyCached' in item)) return;
    const destination = taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id));
    if (!destination) {
      Alert.alert(t('devices.list.error.sessionDeviceNotFound'));
      return;
    }
    const performSwitch = () => {
      beforeSessionSwitchRef.current?.();
      switchDrawerSessionInPlace(navigation, destination);
    };
    if (!deferSendNavigationRef.current?.(performSwitch)) performSwitch();
  }, [activeDeviceId, navigation, activeSessionId, t]);
  if (legacyHistory && deviceId) return null;
  return <SessionDrawerNavigationContext.Provider value={switchConversation}><View style={styles.root}>
    <SessionTaskDrawerProvider enabled={shareDrawer} focused={focused}
      windowHeight={adaptiveWindow.height} topInset={adaptiveWindow.insets.top} floatingWidth={floatingWidth}
      column={
        <SessionListDrawer
          currentSessionId={activeSessionId}
          yieldsToBody={!!activeSessionId && activeSession?.source !== 'plugin-page'}
          currentDeviceId={activeDeviceId || undefined}
          currentBotId={companionHomeTarget?.botId ?? currentBotId}
          newSessionActionRef={newSessionActionRef}
          sessionRemovalBridgeRef={sessionRemovalBridgeRef}
          newSessionInSystemBar={Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none'}
          onClose={ignoreClose}
          onSelectSession={selectSession}
          runNavigation={runSidebarNavigation}
          persistent={paneLayout.persistent}
          open={paneLayout.persistent && !paneLayout.sidebarCollapsed}
          width={paneLayout.sidebarWidth}
        />
      }>
      <SideChatTaskBoundary key={boundaryKey} deviceId={activeDeviceId}
        sessionId={activeSessionId} enabled={activeSession?.source === 'side-chat'}
        isRemovalDeferred={isLocalRemovalPending} onBack={goBack}>
        {needsCompanionCanonicalLookup && companionHomeTarget && companionLookupScope ? (
          <CompanionHomeEntryResolver
            key={companionLookupScope}
            deviceId={companionHomeTarget.deviceId}
            deviceName={companionTargetDeviceName}
            botId={companionHomeTarget.botId}
            onBack={goBack}
            sessionEntry={readRouteParam(params.sessionEntry) ?? undefined}
            taskListEntry={readRouteParam(params.taskListEntry) ?? undefined}
            onResolved={(canonicalSessionId) => setResolvedCanonical({
              scope: companionLookupScope,
              sessionId: canonicalSessionId,
            })}
          />
        ) : (
          <CindyMakeSessionGate sessionId={activeSessionId} deviceId={activeDeviceId || undefined} ownsSessionSubscription
            preserveMountedCompanion={preserveMountedCompanion}
            onBack={goBack}
            renderPage={readRouteParam(params.focusClientId) ? undefined : (page, sourceDevice) =>
              <PluginSessionPage key={JSON.stringify([sourceDevice, page.id])} session={page} deviceId={sourceDevice}
                onBack={goBack} returnsToTaskList={returnsToTaskList}
                prepareSessionRemovalAdvance={prepareSessionRemovalAdvance} />}>
            {children({
              resumeHomeMove: heldTarget || preserveLocalDraftOnRebind ? resumeHomeMove : undefined,
              preserveLocalDraftOnRebind,
              resolvedDeviceId: activeDeviceId,
              companionSendNeedsConfirmation,
              canSubmitCompanionDraft,
              companionSendHomeBinding,
              ...(recoveryBotId ? { companionRecovery: {
                botId: recoveryBotId,
                confirmed: confirmedHome && focused && entryDeviceId === activeDeviceId,
                isCurrent: isCurrentRecoveryHome,
              } } : {}),
              ...(heldTarget && draftMoveKey ? { confirmedCompanionDraftMove: {
                deviceName: companionTargetDeviceName || entryDeviceId,
                canContinue: heldTarget.canMoveTextDraft,
                continue: () => continueDraftMove(draftMoveKey),
              } } : {}),
              shareRouteHandoff,
              beforeSessionSwitchRef,
              deferSendNavigationRef,
              newSessionActionRef,
              prepareSessionRemovalAdvance,
              ...(activeSessionId !== sessionId ? { resolvedSessionId: activeSessionId } : {}),
            })}
          </CindyMakeSessionGate>
        )}
      </SideChatTaskBoundary>
    </SessionTaskDrawerProvider>
  </View></SessionDrawerNavigationContext.Provider>;
}

const ignoreClose = () => undefined;
const styles = StyleSheet.create({ root: { flex: 1 } });

function readRouteParam(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return null;
}
