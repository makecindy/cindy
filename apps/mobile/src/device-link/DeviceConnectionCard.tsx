import { StyleSheet, View } from 'react-native';
import type { TFunction } from 'i18next';
import { ArrowUpRight, CircleDashed, Link2, Unplug, Waypoints } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { deviceManagementStatusText } from '@/session/deviceManagementSections';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, radius, spacing, textStyles } from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import { devicePlatform, signalBars, type DeviceConnectionReading } from './deviceManagementConnection';
import { DevicePlatformGlyph } from './DevicePlatformGlyph';

const routeIcons = { direct: ArrowUpRight, relay: Waypoints, deviceLink: Link2, offline: Unplug, pending: CircleDashed };
const grades = ['unavailable', 'slow', 'fair', 'good', 'excellent'] as const;
const heights = [4, 7, 10, 13] as const;

export function deviceConnectionCardInfo(
  t: TFunction, row: DeviceManagementListProps['rows'][number], name: string, observed?: DeviceConnectionReading,
) {
  const reading = row.device.online ? observed : undefined;
  const path: keyof typeof routeIcons = row.device.online ? reading?.path ?? 'pending' : 'offline';
  const platform = devicePlatform(row.device.deviceId, row.device.platform);
  const platformLabel = t('devices.management.platform.' + platform);
  const status = deviceManagementStatusText(row);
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
  const label = [t('devices.management.openDevice', { name }), platformLabel, status, pathLabel, transport,
    bars ? latency : '', quality].filter(Boolean).join(', ');
  return { platform, platformLabel, name, status, path, pathLabel, transport, bars, quality, latency, label } as const;
}

export function DeviceConnectionCard({ info }: { info: ReturnType<typeof deviceConnectionCardInfo> }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const RouteIcon = routeIcons[info.path];
  const meterColor = info.bars >= 3 ? colors.statusReady : colors.warningFg;
  return (
    <View style={styles.card} pointerEvents="none">
      <View style={styles.glyph}>
        <DevicePlatformGlyph platform={info.platform} color={colors.textPrimary} />
      </View>
      <View style={styles.main}>
        <Text numberOfLines={2} style={styles.name}>{info.name}</Text>
        <Text style={styles.meta}>{info.platformLabel} · {info.status}</Text>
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
          {heights.map((height, index) => (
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
