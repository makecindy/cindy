import { StyleSheet, View } from 'react-native';
import type { TFunction } from 'i18next';
import { ChevronRight } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { deviceManagementDotToken, deviceManagementStatusText } from '@/session/deviceManagementSections';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, radius, spacing, textStyles } from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import { devicePlatform, signalBars, type DeviceConnectionReading } from './deviceManagementConnection';
import {
  formatDeviceListHighLoadAlert,
  formatDeviceListLiveHeadline,
  formatIdleStatus,
  formatRunningTasksLabel,
  resolveLiveDeviceBusy,
} from './machineStatusPresentation';
import { canProbeMobilePeerUpdate, type PeerUpdateConfirmTarget } from './peerAppUpdateStore';
import { MobileDeviceIcon } from './MobileDeviceIcon';

type ConnectionPath = 'direct' | 'relay' | 'deviceLink' | 'offline' | 'pending';
const grades = ['unavailable', 'slow', 'fair', 'good', 'excellent'] as const;

export function formatDeviceConnectionSummary(
  t: TFunction,
  reading: DeviceConnectionReading | undefined,
  online: boolean,
): string | null {
  if (!online) return null;
  const path = reading?.path ?? 'pending';
  const pathLabel = t('devices.management.connection.' + path);
  let transport = reading?.transport ? t('devices.management.transport.' + reading.transport) : '';
  if (path === 'relay' && transport) {
    transport = reading?.transport === 'webrtc' ? t('devices.management.transport.turn')
      : t('devices.management.transport.peerRelay', { transport });
  }
  const measured = reading?.rttMs;
  const rtt = measured != null && Number.isFinite(measured) && measured >= 0 ? Math.round(measured) : null;
  const bars = signalBars(rtt);
  const latency = rtt === null
    ? null
    : t('devices.management.signal.rtt', { value: rtt === 0 && measured ? '<1' : rtt });
  const quality = bars > 0 ? t('devices.management.signal.' + grades[bars]) : null;
  return [pathLabel, transport, latency, quality].filter(Boolean).join(' · ');
}

export function deviceConnectionCardInfo(
  t: TFunction,
  row: DeviceManagementListProps['rows'][number],
  name: string,
  { connections, appNotRunningDeviceIds, liveStatuses, remoteDesktopSessions, peerUpdates, peerUpdateSubmittingDeviceId }: Pick<DeviceManagementListProps,
    'connections' | 'appNotRunningDeviceIds' | 'liveStatuses' | 'remoteDesktopSessions' | 'peerUpdates' | 'peerUpdateSubmittingDeviceId'>,
) {
  const { device } = row;
  const id = device.deviceId;
  const reading = device.online ? connections?.get(id) : undefined;
  const appNotRunningLabel = device.online && row.canOpen && appNotRunningDeviceIds?.has(id)
    ? t('devices.presentation.deviceList.status.appNotRunning') : null;
  const entry = device.online && row.canOpen && !appNotRunningLabel ? liveStatuses?.get(id) : undefined;
  const live = entry?.kind === 'ready' ? entry.status : null;
  const sessionEntry = device.online && row.canOpen ? remoteDesktopSessions?.get(id) : undefined;
  const activeSessionCount = sessionEntry?.kind === 'ready' ? sessionEntry.sessions.length : 0;
  const controlledLabel = activeSessionCount > 1
    ? t('devices.management.control.controlledCount', { count: activeSessionCount })
    : activeSessionCount === 1
      ? t('devices.management.control.beingControlledShort')
      : null;
  const busy = resolveLiveDeviceBusy(live, row.state === 'busy');
  const alert = live ? formatDeviceListHighLoadAlert(live, t) : null;
  const onBattery = live?.onBattery === true;
  const canUpdate = canProbeMobilePeerUpdate(device, row.canOpen);
  const update = canUpdate ? peerUpdates?.get(id) : undefined;
  const updating = canUpdate && (update?.kind === 'updating' || peerUpdateSubmittingDeviceId === id);
  const updateTarget: PeerUpdateConfirmTarget | null = !updating && update?.kind === 'available' ? {
    deviceId: id, deviceName: name, currentVersion: update.currentVersion, targetVersion: update.targetVersion,
    busy: update.busy || busy, platform: update.platform ?? device.platform ?? undefined,
  } : null;
  const path: ConnectionPath = row.device.online ? reading?.path ?? 'pending' : 'offline';
  const platform = devicePlatform(row.device.deviceId, row.device.platform);
  const platformLabel = t('devices.management.platform.' + platform);
  const status = appNotRunningLabel ?? (live && formatDeviceListLiveHeadline(live, t)) ?? deviceManagementStatusText(row);
  const runningTasksLabel = live ? formatRunningTasksLabel(live.runningTasks, t) : null;
  const compactStatus = controlledLabel
    ? [controlledLabel, appNotRunningLabel ?? runningTasksLabel].filter(Boolean).join(' · ')
    : appNotRunningLabel ?? (live && (runningTasksLabel ?? formatIdleStatus(live.idleSeconds, t)))
      ?? deviceManagementStatusText(row);
  const compactSummary = `${platformLabel} · ${compactStatus}`;
  const pathLabel = t('devices.management.connection.' + path);
  let transport = reading?.transport ? t('devices.management.transport.' + reading.transport) : '';
  if (path === 'relay' && transport) {
    transport = reading?.transport === 'webrtc' ? t('devices.management.transport.turn')
      : t('devices.management.transport.peerRelay', { transport });
  }
  const measured = reading?.rttMs;
  const rtt = measured != null && Number.isFinite(measured) && measured >= 0 ? Math.round(measured) : null;
  const bars = signalBars(rtt);
  const quality = t('devices.management.signal.' + grades[bars]);
  const latency = rtt === null ? t('devices.management.signal.rttUnavailable')
    : t('devices.management.signal.rtt', { value: rtt === 0 && measured ? '<1' : rtt });
  const label = [t('devices.management.openDevice', { name }), platformLabel, controlledLabel, status,
    onBattery ? t('devices.management.liveStatus.onBattery') : null, alert, pathLabel, transport,
    bars ? latency : '', quality].filter(Boolean).join(', ');
  return {
    id, platform, platformLabel, name, status, compactSummary, path, pathLabel, transport, bars, quality, latency, label,
    online: device.online, canOpen: row.canOpen, dotToken: deviceManagementDotToken(row, busy),
    alert, onBattery, activeSessionCount, updateTarget, updating,
    devicePlatformRaw: device.platform ?? null,
    modelLabel: device.deviceInfo?.modelLabel ?? null,
    osVersion: device.deviceInfo?.osVersion ?? null,
    app: device.app ?? null,
  } as const;
}

export function deviceConnectionGlyphColor(
  info: ReturnType<typeof deviceConnectionCardInfo>, colors: ThemeColors, colorBlindFriendly: boolean,
) {
  if (!info.online) return colorBlindFriendly ? colors.statusUnavailable : colors.textTertiary;
  return info.canOpen ? colors.textPrimary : colors.textSecondary;
}

export function DeviceConnectionCard({
  info,
  showChevron = false,
}: {
  info: ReturnType<typeof deviceConnectionCardInfo>;
  showChevron?: boolean;
}) {
  const { colors, colorBlindFriendly } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.card} pointerEvents="none">
      <View style={styles.glyph}>
        <MobileDeviceIcon
          deviceId={info.id}
          platform={info.devicePlatformRaw}
          modelLabel={info.modelLabel}
          osVersion={info.osVersion}
          name={info.name}
          app={info.app}
          size={iconSize.xl}
          color={deviceConnectionGlyphColor(info, colors, colorBlindFriendly)}
        />
        {info.online ? <View style={[styles.statusDot, {
          backgroundColor: colors[info.dotToken],
        }]} /> : null}
      </View>
      <View style={styles.main}>
        <Text numberOfLines={1} style={styles.name}>{info.name}</Text>
        <Text numberOfLines={1} style={styles.summary}>{info.compactSummary}</Text>
      </View>
      {showChevron ? (
        <ChevronRight color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, minHeight: 44 },
  glyph: { alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: radius.control, backgroundColor: colors.surfaceChip },
  statusDot: {
    position: 'absolute',
    bottom: -2,
    right: -2,
    height: 10,
    width: 10,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: colors.surfaceElevated,
  },
  main: { flex: 1, minWidth: 0, gap: 2 },
  name: { ...textStyles.body, color: colors.textPrimary, fontWeight: fontWeight.medium },
  summary: { ...textStyles.footnote, color: colors.textSecondary, fontWeight: fontWeight.regular },
});
