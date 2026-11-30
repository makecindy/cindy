import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Stack } from 'expo-router';
import { useIsFocused } from 'expo-router/react-navigation';
import { AppState, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useSharedTaskAccess } from '@/device-link/useSharedTaskAccess';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useTheme } from '@/theme';
import { McpAppCard } from './McpAppCard';
import { remoteSessionStore } from './remoteSessionStore';
import { SessionEntryStatus } from './SessionEntryRecovery';
import type { RemoteSession } from './types';

export function PluginSessionPage({ session, deviceId }: { session: RemoteSession; deviceId: string }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const focused = useIsFocused();
  const push = useGuardedPush();
  const managePlugin = useCallback(() => push('/plugins'), [push]);
  const [ready, setReady] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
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
    if (!focused || !foreground || !online) return;
    const owner = `plugin-session:${session.id}`;
    const topic = `session:${session.id}`;
    void subscribe(owner, deviceId, [topic]).catch(() => undefined);
    return () => { void unsubscribe(owner, deviceId, [topic]).catch(() => undefined); };
  }, [connectionEpoch, deviceId, focused, foreground, online, session.id, subscribe, unsubscribe]);
  useEffect(() => {
    if (!focused || !foreground || !online || !ready || shared || attention?.attention !== true) return;
    const owner = getMobileAuthOwner();
    let current = true;
    const timer = setTimeout(() => {
      void withTransientRemoteRetry(() => {
        if (!current || !isMobileAuthOwnerCurrent(owner) || AppState.currentState !== 'active' ||
            remoteSessionStore.getSessionLiveActivity(session.id, deviceId) !== attention)
          throw new Error('RECEIPT_SUPERSEDED');
        return maker.clearSessionAttention(session.id, 'passive');
      }).catch(() => undefined);
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [attention, connectionEpoch, deviceId, focused, foreground, maker, online, ready, session.id, shared]);

  return <View style={[styles.page, { backgroundColor: colors.surface }]}>
    <Stack.Screen options={{ headerShown: true, title: session.title }} />
    {online
      ? <McpAppCard pageSession key={connectionEpoch} active={focused && foreground} onPageReady={setReady}
          onManagePlugin={shared ? undefined : managePlugin}
          title={session.pluginSession?.name ?? session.title} sessionId={session.id} deviceId={deviceId} clientId="session-page" />
      : <SessionEntryStatus title={session.title} copy={t('mcpApps.sessionOffline')} />}
  </View>;
}
const styles = StyleSheet.create({ page: { flex: 1 } });
