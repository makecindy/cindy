import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ArrowUpRight, Battery, CircleDashed, Link2, Unplug, Waypoints } from 'lucide-react-native';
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

const routeIcons = { direct: ArrowUpRight, relay: Waypoints, deviceLink: Link2, offline: Unplug, pending: CircleDashed };
const grades = ['unavailable', 'slow', 'fair', 'good', 'excellent'] as const;
export const deviceSignalBarHeights = [4, 7, 10, 13] as const;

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
  { connections, liveStatuses, peerUpdates, peerUpdateSubmittingDeviceId }: Pick<DeviceManagementListProps,
    'connections' | 'liveStatuses' | 'peerUpdates' | 'peerUpdateSubmittingDeviceId'>,
) {
  const { device } = row;
  const id = device.deviceId;
  const reading = device.online ? connections?.get(id) : undefined;
  const entry = device.online && row.canOpen ? liveStatuses?.get(id) : undefined;
  const live = entry?.kind === 'ready' ? entry.status : null;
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
  const path: keyof typeof routeIcons = row.device.online ? reading?.path ?? 'pending' : 'offline';
  const platform = devicePlatform(row.device.deviceId, row.device.platform);
  const platformLabel = t('devices.management.platform.' + platform);
  const status = (live && formatDeviceListLiveHeadline(live, t)) ?? deviceManagementStatusText(row);
  const compactStatus = (live && (formatRunningTasksLabel(live.runningTasks, t) ?? formatIdleStatus(live.idleSeconds, t)))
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
  const label = [t('devices.management.openDevice', { name }), platformLabel, status,
    onBattery ? t('devices.management.liveStatus.onBattery') : null, alert, pathLabel, transport,
    bars ? latency : '', quality].filter(Boolean).join(', ');
  return {
    id, platform, platformLabel, name, status, compactSummary, path, pathLabel, transport, bars, quality, latency, label,
    online: device.online, canOpen: row.canOpen, dotToken: deviceManagementDotToken(row, busy),
    alert, onBattery, updateTarget, updating,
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

export function DeviceConnectionCard({ info }: { info: ReturnType<typeof deviceConnectionCardInfo> }) {
  const { colors, colorBlindFriendly } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const RouteIcon = routeIcons[info.path];
  const meterColor = info.bars >= 3 ? colors.statusReady : colors.warningFg;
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
        <Text numberOfLines={2} style={styles.name}>{info.name}</Text>
        <Text style={styles.meta}>{info.platformLabel} · {info.status}</Text>
        {info.onBattery || info.alert ? (
          <View style={styles.route}>
            {info.onBattery ? (
              <View style={styles.power}>
                <Battery size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
                <Text style={styles.meta}>{t('devices.management.liveStatus.onBatteryShort')}</Text>
              </View>
            ) : null}
            {info.alert ? <Text style={styles.alert} testID={`deviceManagement.alert.${info.id}`}>{info.alert}</Text> : null}
          </View>
        ) : null}
        <View style={styles.route}>
          <View style={styles.badge}>
            <RouteIcon size={iconSize.xs} strokeWidth={iconStroke.regular}
              color={info.path === 'direct' ? colors.statusReady : colors.textSecondary} />
            <Text style={styles.badgeText}>{info.pathLabel}</Text>
          </View>
          {info.transport ? <Text style={styles.transport}>{info.transport}</Text> : null}
        </View>
      </View>
      <View style={styles.meter}>
        <View style={styles.bars}>
          {deviceSignalBarHeights.map((height, index) => (
            <View key={height} style={[styles.bar, { height, backgroundColor: index < info.bars ? meterColor : colors.border }]} />
          ))}
        </View>
        <Text style={styles.rtt}>{info.latency}</Text>
        {info.bars > 0 ? <Text style={styles.grade}>{info.quality}</Text> : null}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  card: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  glyph: { alignItems: 'center', justifyContent: 'center', width: 36, height: 36, borderRadius: radius.control, backgroundColor: colors.surfaceChip },
  statusDot: { position: 'absolute', bottom: -2, right: -2, height: 10, width: 10, borderRadius: radius.pill,
    borderWidth: 2, borderColor: colors.surfaceElevated },
  power: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  alert: { ...textStyles.caption, color: colors.statusAccent, fontWeight: fontWeight.medium },
  main: { flex: 1, minWidth: 0, gap: spacing.xs },
  name: { ...textStyles.body, color: colors.textPrimary, fontWeight: fontWeight.medium },
  meta: { ...textStyles.caption, color: colors.textSecondary, fontWeight: fontWeight.regular },
  route: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
  badge: { maxWidth: '100%', alignItems: 'center', flexDirection: 'row', gap: spacing.xs, paddingVertical: 2,
    paddingHorizontal: spacing.sm, borderRadius: radius.pill, backgroundColor: colors.surfaceChip },
  badgeText: { ...textStyles.micro, flexShrink: 1, color: colors.textPrimary, fontWeight: fontWeight.medium },
  transport: { ...textStyles.micro, color: colors.textSecondary, fontWeight: fontWeight.regular },
  meter: { alignItems: 'flex-end', maxWidth: '30%', gap: spacing.xs },
  bars: { alignItems: 'flex-end', flexDirection: 'row', gap: 2, height: 13 },
  bar: { width: 4, borderRadius: radius.pill },
  rtt: { ...textStyles.footnote, fontVariant: ['tabular-nums'], color: colors.textPrimary, fontWeight: fontWeight.medium },
  grade: { ...textStyles.micro, color: colors.textSecondary, fontWeight: fontWeight.regular, textAlign: 'right' },
});
