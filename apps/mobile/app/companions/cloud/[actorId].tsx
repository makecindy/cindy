import type { ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { useLocalSearchParams } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { CloudCompanionScreen } from '@/session/CloudCompanionScreen';
import { useSessionPaneLayout } from '@/session/ResidentHomeList';
import { SessionListDrawer } from '@/session/SessionListDrawer';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default function CloudCompanionRoute() {
  const params = useLocalSearchParams<{ actorId?: string | string[]; botId?: string | string[]; deviceId?: string | string[];
    deviceName?: string | string[]; title?: string | string[] }>();
  const { accountGeneration } = useAuth();
  const actorId = firstParam(params.actorId);
  const deviceId = firstParam(params.deviceId);
  const botId = firstParam(params.botId);
  const detail = (paneWidth?: number) => <CloudCompanionScreen key={`${accountGeneration}:${actorId}`}
    actorId={actorId} botId={botId} deviceId={deviceId} paneWidth={paneWidth}
    deviceName={knownMobileDeviceName(deviceId, firstParam(params.deviceName)) ?? ''} title={firstParam(params.title)} />;
  return Platform.OS === 'android'
    ? <AndroidCloudCompanionPane deviceId={deviceId} botId={botId} renderDetail={detail} />
    : detail();
}

function AndroidCloudCompanionPane({ botId, deviceId, renderDetail }: {
  botId: string;
  deviceId: string;
  renderDetail(paneWidth?: number): ReactNode;
}) {
  const { persistent, sidebarWidth, detail } = useSessionPaneLayout();
  const { width } = useAdaptiveWindow();
  return <View style={styles.root}>
    {persistent ? <WallpaperBackdrop /> : null}
    <View style={[styles.root, persistent && {
      marginLeft: detail.x,
      marginRight: Math.max(0, width - detail.x - detail.width),
    }]}>
      {renderDetail(persistent ? detail.width : undefined)}
    </View>
    {persistent ? <SessionListDrawer
      currentSessionId=""
      currentDeviceId={deviceId || undefined}
      currentBotId={botId || undefined}
      onClose={noClose}
      runNavigation={navigate}
      persistent
      open
      width={sidebarWidth}
    /> : null}
  </View>;
}

const noClose = () => undefined;
const navigate = (action: () => void) => action();
const styles = StyleSheet.create({ root: { flex: 1 } });
