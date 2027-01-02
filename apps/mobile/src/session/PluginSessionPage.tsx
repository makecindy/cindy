import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Ellipsis } from 'lucide-react-native';
import { Stack, useFocusEffect } from 'expo-router';
import { stackGestureOptions } from '@/platform/stackScreenOptions';
import { useIsFocused } from 'expo-router/react-navigation';
import { AppState, BackHandler, Platform, StyleSheet } from 'react-native';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useSharedTaskAccess } from '@/device-link/useSharedTaskAccess';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { isWorktreeChannelNotAllowedError } from '@/session/newSessionWorktree';
import {
  clearMobileRemoteAttentionReplay,
  enqueueMobileRemoteAttentionReplay,
  isMobileRemoteAttentionReceiptCurrent,
} from './remoteReadReplay';
import { SimpleStackHeader, simpleScreenSafeAreaEdges, usesNativeStackHeader } from '@/platform/chrome/SimpleStackHeader';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useTaskListNativeBackMatchesHome } from '@/utils/useTaskListBack';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import { McpAppCard } from './McpAppCard';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { RenameSessionModal } from './RenameSessionModal';
import { SessionOptionsPresenter } from './SessionOptionsExpoSheet';
import { useSessionListActions } from './useSessionListActions';
import type {
  SessionRemovalAdvanceHandle,
  SessionRemovalAdvanceOptions,
  SessionRemovalIdentity,
} from './sessionRemovalNavigation';
import { remoteSessionStore } from './remoteSessionStore';
import { SessionEntryStatus } from './SessionEntryRecovery';
import type { RemoteSession } from './types';

export function PluginSessionPage({ session, deviceId, prepareSessionRemovalAdvance, onBack, returnsToTaskList = false }: {
  session: RemoteSession;
  deviceId: string;
  prepareSessionRemovalAdvance?: (
    target: SessionRemovalIdentity,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null;
  onBack?: () => void;
  returnsToTaskList?: boolean;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const focused = useIsFocused();
  const push = useGuardedPush();
  const guardedBack = useGuardedBack('/devices');
  const back = onBack ?? guardedBack;
  const nativeBackMatchesHome = useTaskListNativeBackMatchesHome(returnsToTaskList);
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android' || !returnsToTaskList) return;
    const sub = BackHandler?.addEventListener?.('hardwareBackPress', () => { back(); return true; });
    return () => sub?.remove?.();
  }, [back, returnsToTaskList]));
  const taskActions = useSessionListActions({
    preferredRpcDeviceId: deviceId,
    prepareSessionRemovalAdvance: prepareSessionRemovalAdvance
      ? (target, options) => prepareSessionRemovalAdvance({
          sessionId: target.id,
          deviceId: target.deviceLinkDeviceId ?? deviceId,
          source: target.source,
        }, { ...options, onNoNext: back })
      : undefined,
  });
  const sharingPending = useRef(false);
  const showOptions = () => taskActions.showSessionOptions(session);
  const closeOptions = () => taskActions.setActionSheetSession(null);
  const openSharing = () => { sharingPending.current = true; closeOptions(); };
  const afterOptionsClose = () => {
    taskActions.handleSessionSheetClosed();
    if (!sharingPending.current) return;
    sharingPending.current = false;
    push({ pathname: '/shared-session', params: { sessionId: session.id, deviceId } });
  };
  const managePlugin = useCallback(() => push('/plugins'), [push]);
  const [ready, setReady] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [pageForeground, setPageForeground] = useState(AppState.currentState !== 'background');
  const { status, connectionEpoch, getPresenceAvailability, subscribe, unsubscribe } = useDeviceLink(deviceId);
  const maker = useMobileMakerTransport(deviceId);
  const shared = isSharedTaskPeer(deviceId);
  const online = status === 'online' && (shared || getPresenceAvailability(deviceId) !== false);
  const attention = useSyncExternalStore(remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionLiveActivity(session.id, deviceId));
  useSharedTaskAccess(deviceId, session.id, foreground);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'inactive') return;
      setPageForeground(state !== 'background');
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!focused || !foreground || !online) return;
    const owner = `plugin-session:${session.id}`;
    const topic = `session:${session.id}`;
    void subscribe(owner, deviceId, [topic]).catch(() => undefined);
    return () => { void unsubscribe(owner, deviceId, [topic]).catch(() => undefined); };
  }, [connectionEpoch, deviceId, focused, foreground, online, session.id, subscribe, unsubscribe]);
  const rejectedReceipt = useRef<{ owner: ReturnType<typeof getMobileAuthOwner>; key: string; epoch: number } | null>(null);
  useEffect(() => {
    if (!focused || !foreground || !online || !ready || shared || attention?.attention !== true) return;
    const owner = getMobileAuthOwner();
    const targetSessionId = session.id;
    const targetDeviceId = deviceId;
    const receiptKey = JSON.stringify([targetDeviceId, targetSessionId, connectionEpoch]);
    const rejected = rejectedReceipt.current;
    if (rejected?.key === receiptKey && isMobileAuthOwnerCurrent(rejected.owner)
      && rejected.epoch === (remoteSessionStore.getSessionActivityIncomingEpoch?.(targetSessionId) ?? 0)) return;
    const timer = setTimeout(() => {
      if (!isMobileAuthOwnerCurrent(owner) || AppState.currentState !== 'active') return;
      const optimistic = remoteSessionStore.acknowledgeSessionAttentionOptimistically?.(targetSessionId, 'passive');
      const hasEpochApi = typeof remoteSessionStore.getSessionActivityIncomingEpoch === 'function';
      const incomingEpoch = optimistic?.incomingEpoch;
      const receiptVersion = optimistic?.receiptVersion;
      const activityForToken = optimistic?.previous ?? attention;
      const expectedCompletionToken =
        activityForToken?.phase === 'completed' ? activityForToken.completionToken : undefined;
      const isCurrent = () => {
        const activityUnchanged = hasEpochApi && incomingEpoch !== undefined
          ? isMobileRemoteAttentionReceiptCurrent(targetSessionId, incomingEpoch, receiptVersion)
          : remoteSessionStore.getSessionLiveActivity(targetSessionId, targetDeviceId) === attention;
        return isMobileAuthOwnerCurrent(owner) && activityUnchanged;
      };
      void withTransientRemoteRetry(() => {
        if (!isCurrent()) throw new Error('RECEIPT_SUPERSEDED');
        return expectedCompletionToken
          ? maker.clearSessionAttention(targetSessionId, 'passive', expectedCompletionToken)
          : maker.clearSessionAttention(targetSessionId, 'passive');
      })
        .then(() => {
          if (!isCurrent()) return;
          clearMobileRemoteAttentionReplay(targetDeviceId, targetSessionId, 'passive', incomingEpoch, receiptVersion);
          remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(targetSessionId, incomingEpoch, receiptVersion);
        })
        .catch((err) => {
          if (!isCurrent()) return;
          if (isTransientRemoteError(err) || isDeviceUnresponsiveRemoteError(err)) {
            enqueueMobileRemoteAttentionReplay(
              targetDeviceId,
              targetSessionId,
              'passive',
              incomingEpoch,
              receiptVersion,
              expectedCompletionToken,
            );
            return;
          }
          rejectedReceipt.current = { owner, key: receiptKey, epoch: incomingEpoch ?? 0 };
          if (isWorktreeChannelNotAllowedError(err)) {
            remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(targetSessionId, incomingEpoch, receiptVersion);
          } else if (optimistic?.cleared && incomingEpoch !== undefined) {
            remoteSessionStore.revertOptimisticSessionAttention?.(targetSessionId, incomingEpoch, receiptVersion);
          }
        });
    }, 200);
    return () => { clearTimeout(timer); };
  }, [attention, connectionEpoch, deviceId, focused, foreground, maker, online, ready, session.id, shared]);

  const detailsLabel = t('session.menu.details');
  const nativeHeader = usesNativeStackHeader();
  const optionsVisible = taskActions.actionSheetSession !== null;
  const renameVisible = taskActions.renameSessionTarget !== null;
  return <SafeAreaView edges={simpleScreenSafeAreaEdges()} style={[styles.page, { backgroundColor: colors.surface }]}>
    {returnsToTaskList ? <Stack.Screen options={stackGestureOptions(nativeBackMatchesHome)} /> : null}
    <SimpleStackHeader title={session.title} onBack={back} rightToolbar={nativeHeader ? (
      <Stack.Toolbar placement="right"><Stack.Toolbar.Button icon="ellipsis"
        accessibilityLabel={detailsLabel} onPress={showOptions} /></Stack.Toolbar>
    ) : undefined} right={nativeHeader ? undefined : (
      <HomeHeaderGlassButton accessibilityLabel={detailsLabel} testID="session.pluginPageActions" onPress={showOptions}>
        <Ellipsis color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
      </HomeHeaderGlassButton>
    )} />
    {online
      ? <McpAppCard pageSession key={connectionEpoch} active={focused && pageForeground} onPageReady={setReady}
          onManagePlugin={shared ? undefined : managePlugin}
          title={session.pluginSession?.name ?? session.title} sessionId={session.id} deviceId={deviceId} clientId="session-page" />
      : <SessionEntryStatus title={session.title} copy={t('mcpApps.sessionOffline')} edges={NO_SAFE_AREA_EDGES} onBack={back} />}
    <MountOnFirstOpen open={optionsVisible}>{() => <SessionOptionsPresenter
      session={taskActions.actionSheetSession}
      sharingOnly={shared} onOpenSharing={openSharing}
      onAction={taskActions.handleSessionSheetAction} onClose={closeOptions} onClosed={afterOptionsClose}
      pinnedAt={session.pinnedAt} status={session.status} visible={optionsVisible}
    />}</MountOnFirstOpen>
    <MountOnFirstOpen open={renameVisible}>{() => <RenameSessionModal
      draft={taskActions.renameSessionDraft} onChangeDraft={taskActions.setRenameSessionDraft}
      onCancel={taskActions.closeRenameSession} onConfirm={taskActions.confirmRenameSession}
      saving={false} visible={renameVisible}
    />}</MountOnFirstOpen>
  </SafeAreaView>;
}
const NO_SAFE_AREA_EDGES: readonly Edge[] = [];
const styles = StyleSheet.create({ page: { flex: 1 } });
