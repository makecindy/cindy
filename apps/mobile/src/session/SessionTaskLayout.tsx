import { SessionDrawerNavigationContext } from './SessionDrawerNavigationContext';
import { drawerConversationTarget, taskListEntryParams } from './taskListNavigationPolicy';
import { forwardNavigationLock } from '@/utils/navigationLock';
import type { Href } from 'expo-router';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { remoteResourceCacheRevision, subscribeRemoteResourceCache } from '@/device-link/remoteResourceCache';
import { Alert, Keyboard, Platform, StyleSheet, View } from 'react-native';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import { useAdaptiveWindow, useAdaptiveWindowDimensions } from '@/platform/AdaptiveWindowContext';
import { useSessionHeaderHeight } from './useSessionHeaderHeight';
import { PluginSessionPage } from './PluginSessionPage';
import { CindyMakeSessionGate } from './CindyMakeSessionGate';
import { SessionTaskDrawerProvider } from './SessionTaskDrawer';
import { buildWideSessionNavLayout } from './wideSessionNav';
import { sharedStatusRowTrailingReserve } from '@/platform/windowGeometry';
import { useSessionPaneLayout, useSessionSidebarWidthPreference } from './ResidentHomeList';
import { remoteSessionStore, useRemoteSessionDetail, useRemoteSessionLinkTarget } from './remoteSessionStore';
import { SessionListDrawer } from './SessionListDrawer';
import { switchDrawerSessionInPlace, taskListSessionTarget, type SessionRouteParamsNavigation } from './sessionDrawerNavigation';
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
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { useConfirmedCreationCancellation } from './useConfirmedCreationCancellation';

export interface SessionTaskChrome {
  beforeSessionSwitchRef: RefObject<(() => void) | null>;
  deferSendNavigationRef: RefObject<((leave: () => void) => boolean) | null>;
  newSessionActionRef: RefObject<(() => void) | null>;
  prepareSessionRemovalAdvance: (
    target: SessionRemovalIdentity,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null;
}

export function SessionTaskLayout({ children }: {
  children(chrome: SessionTaskChrome): ReactNode;
}) {
  const params = useLocalSearchParams<{ sessionId: string; deviceId?: string; deviceIdSource?: string; deviceName?: string; resourceHistorySessionId?: string; resourceKind?: string; resourceId?: string; focusClientId?: string; taskListEntry?: string }>();
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const sessionId = readRouteParam(params.sessionId) ?? '';
  const linkedDeviceId = readRouteParam(params.deviceId);
  const listedSession = useRemoteSessionLinkTarget(sessionId);
  const explicitlyLinked = useRemoteSessionDetail(linkedDeviceId ?? '', sessionId);
  const pageLink = explicitlyLinked?.source === 'plugin-page' || listedSession?.source === 'plugin-page';
  const deviceId = ((pageLink ? linkedDeviceId : undefined) ?? resolveSessionLinkDeviceId({
    listedDeviceId: listedSession?.canonicalDeviceId ?? listedSession?.deviceLinkDeviceId,
    listedPhysicalDeviceId: listedSession?.deviceLinkDeviceId,
    linkedDeviceId,
    deviceIdSource: readRouteParam(params.deviceIdSource),
    resourceKind: readRouteParam(params.resourceKind),
    companionHomeDeviceId: remoteSessionStore.getCompanionHomeDeviceId?.(
      sessionId,
      readRouteParam(params.resourceKind) === 'bot' ? readRouteParam(params.resourceId) : undefined,
    ),
    currentDeviceId: remoteSessionStore.getSessionDeviceId(sessionId),
  })) ?? '';
  const session = useRemoteSessionDetail(deviceId, sessionId);
  const navigation = useNavigation<SessionRouteParamsNavigation>();
  const router = useRouter();
  const legacyHistory = readRouteParam(params.resourceHistorySessionId) === sessionId && !!sessionId;
  useEffect(() => {
    if (legacyHistory && deviceId) switchDrawerSessionInPlace(navigation, {
      sessionId, deviceId, deviceName: knownMobileDeviceName(
        deviceId,
        readRouteParam(params.deviceName),
        remoteSessionStore.getDeviceDirectory?.()?.devices ?? remoteSessionStore.getDeviceIdentity?.() ?? [],
      ) ?? '',
      focusClientId: readRouteParam(params.focusClientId) ?? undefined,
      ...taskListEntryParams(params),
    }, false);
  }, [legacyHistory, deviceId, sessionId, navigation, params.deviceName, params.focusClientId, params.taskListEntry]);
  const paneLayout = useSessionPaneLayout();
  const adaptiveWindow = useAdaptiveWindow();
  const dimensions = useAdaptiveWindowDimensions();
  const nativeHeaderHeight = useSessionHeaderHeight(JSON.stringify([
    dimensions.width, dimensions.height, dimensions.fontScale,
    adaptiveWindow.insets.top, adaptiveWindow.insets.bottom, adaptiveWindow.insets.left, adaptiveWindow.insets.right, adaptiveWindow.barEdge,
  ]));
  const focused = useIsFocused();
  const sidebarWidthPreference = useSessionSidebarWidthPreference();
  const floatingWidth = buildWideSessionNavLayout({ windowWidth: adaptiveWindow.width,
    preferredWidth: sidebarWidthPreference.width, trailingReserve: sharedStatusRowTrailingReserve(adaptiveWindow, nativeHeaderHeight) }).drawerWidth;
  const shareDrawer = Platform.OS === 'ios' && (paneLayout.persistent || floatingWidth > 0);
  const { t } = useTranslation();
  const beforeSessionSwitchRef = useRef<(() => void) | null>(null);
  const deferSendNavigationRef = useRef<((leave: () => void) => boolean) | null>(null);
  const newSessionActionRef = useRef<(() => void) | null>(null);
  const goBack = useGuardedBack();
  const persistentRef = useRef(paneLayout.persistent);
  persistentRef.current = paneLayout.persistent;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  useConfirmedCreationCancellation(sessionId, deviceId, () => focusedRef.current, () => {
    if (!deferSendNavigationRef.current?.(goBack)) goBack();
  });
  const currentSessionIdentityRef = useRef<SessionRemovalIdentity>({
    sessionId,
    deviceId: deviceId || null,
    source: session?.source ?? null,
  });
  currentSessionIdentityRef.current = {
    sessionId,
    deviceId: deviceId || null,
    source: session?.source ?? null,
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
    goBackGuarded(router);
  }, [router]);
  sessionRemovalBridgeRef.current.prepareAdvance = useCallback((target, options) =>
    prepareSessionRemovalAdvance(target, { onNoNext: dismissRemovedSidebarTask, ...options }),
  [dismissRemovedSidebarTask, prepareSessionRemovalAdvance]);
  const runSidebarNavigation = useCallback((action: () => void) => {
    if (!deferSendNavigationRef.current?.(action)) action();
  }, []);
  const switchConversation = useCallback((href: Href) => {
    const target = drawerConversationTarget(href);
    if (!target) return false;
    if (target.deviceId === deviceId && target.sessionId === sessionId
      && (target.resourceId ?? null) === readRouteParam(params.resourceId)
      && !target.focusClientId && !target.companionSettings) return true;
    const performSwitch = () => {
      beforeSessionSwitchRef.current?.();
      switchDrawerSessionInPlace(navigation, target);
    };
    if (!deferSendNavigationRef.current?.(performSwitch)) performSwitch();
    return true;
  }, [navigation, deviceId, sessionId, params.resourceId]);
  const committedIdentity = useRef(JSON.stringify([deviceId, sessionId]));
  useEffect(() => {
    const identity = JSON.stringify([deviceId, sessionId]);
    if (identity === committedIdentity.current) return;
    committedIdentity.current = identity;
    forwardNavigationLock.reset();
  }, [deviceId, sessionId]);

  const selectSession = useCallback((item: RemoteSessionListItem) => {
    const target = item.session as RemoteSession;
    const focusClientId = 'searchFocusClientId' in item
      ? (item as { searchFocusClientId?: string }).searchFocusClientId : undefined;
    if (target.id === sessionId && (target.source !== 'plugin-page' || target.deviceLinkDeviceId === deviceId)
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
  }, [deviceId, navigation, sessionId, t]);
  if (legacyHistory && deviceId) return null;
  return <SessionDrawerNavigationContext.Provider value={switchConversation}><View style={styles.root}>
    <SessionTaskDrawerProvider enabled={shareDrawer} focused={focused}
      windowHeight={adaptiveWindow.height} topInset={adaptiveWindow.insets.top} floatingWidth={floatingWidth}
      column={
        <SessionListDrawer
          currentSessionId={sessionId}
          newSessionActionRef={newSessionActionRef}
          sessionRemovalBridgeRef={sessionRemovalBridgeRef}
          newSessionInSystemBar={Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none'}
          onClose={ignoreClose}
          onSelectSession={selectSession}
          runNavigation={runSidebarNavigation}
          persistent={paneLayout.persistent}
          open={paneLayout.persistent}
          width={paneLayout.sidebarWidth}
        />
      }>
      <SideChatTaskBoundary key={JSON.stringify([deviceId, sessionId])} deviceId={deviceId}
        sessionId={sessionId} enabled={session?.source === 'side-chat'}
        isRemovalDeferred={isLocalRemovalPending}>
        <CindyMakeSessionGate sessionId={sessionId} deviceId={deviceId || undefined} ownsSessionSubscription
          renderPage={readRouteParam(params.focusClientId) ? undefined : (page, sourceDevice) =>
            <PluginSessionPage key={JSON.stringify([sourceDevice, page.id])} session={page} deviceId={sourceDevice}
              prepareSessionRemovalAdvance={prepareSessionRemovalAdvance} />}>
          {children({ beforeSessionSwitchRef, deferSendNavigationRef, newSessionActionRef, prepareSessionRemovalAdvance })}
        </CindyMakeSessionGate>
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
