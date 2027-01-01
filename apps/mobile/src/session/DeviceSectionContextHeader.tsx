import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { DeviceView } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { MobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import { devicePlatform, type DeviceConnectionReading } from '@/device-link/deviceManagementConnection';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, radius, spacing, textStyles } from '@/theme/tokens';

export interface DeviceSectionContextHeaderProps {
  deviceId: string;
  deviceName: string;
  device?: DeviceView | null;
  online: boolean;
  slow?: boolean;
  appNotRunning?: boolean;
  connection?: DeviceConnectionReading;
  compact?: boolean;
}

export function DeviceSectionContextHeader({
  deviceId,
  deviceName,
  device,
  online,
  slow = false,
  appNotRunning = false,
  connection,
  compact = false,
}: DeviceSectionContextHeaderProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  const platformKind = devicePlatform(deviceId, device?.platform ?? null);
  const platformLabel = t(`devices.management.platform.${platformKind}`);
  const modelLabel = device?.deviceInfo?.modelLabel?.trim() || null;
  const osVersion = device?.deviceInfo?.osVersion?.trim() || null;
  const hardwareLine = [modelLabel || platformLabel, osVersion].filter(Boolean).join(' · ');

  const statusText = !online
    ? t('devices.presentation.deviceList.status.offline')
    : slow ? t('deviceLink.slow.title')
      : appNotRunning ? t('devices.presentation.deviceList.status.appNotRunning') : t('devices.glance.online');
  const pathKey = online ? (connection?.path ?? 'pending') : 'offline';
  const pathLabel = online && !slow ? t(`devices.management.connection.${pathKey}`) : null;
  let transportLabel = online && connection?.transport
    ? t(`devices.management.transport.${connection.transport}`)
    : null;
  if (online && pathKey === 'relay' && transportLabel) {
    transportLabel = connection?.transport === 'webrtc'
      ? t('devices.management.transport.turn')
      : t('devices.management.transport.peerRelay', { transport: transportLabel });
  }
  const measured = online ? connection?.rttMs : undefined;
  const rtt = measured != null && Number.isFinite(measured) && measured >= 0 ? Math.round(measured) : null;
  const latencyLabel = rtt !== null
    ? t('devices.management.signal.rtt', { value: rtt === 0 && measured ? '<1' : rtt })
    : null;
  const connectionLine = [statusText, pathLabel, transportLabel, latencyLabel].filter(Boolean).join(' · ');

  return (
    <View
      style={[styles.container, compact && styles.containerCompact]}
      testID={`home.deviceOptionsHeader.${deviceId}`}
    >
      <View style={styles.tile}>
        <MobileDeviceIcon
          deviceId={deviceId}
          platform={device?.platform ?? null}
          modelLabel={modelLabel}
          osVersion={osVersion}
          name={deviceName}
          app={device?.app ?? null}
          size={iconSize.xl}
          color={online ? colors.textPrimary : colors.textTertiary}
        />
      </View>
      <View style={styles.body}>
        <Text numberOfLines={1} style={styles.hardwareText}>
          {hardwareLine}
        </Text>
        <View style={styles.connectionRow}>
          <View
            style={[
              styles.statusDot,
              { backgroundColor: online && !slow ? colors.statusReady : colors.statusUnavailable },
            ]}
          />
          <Text numberOfLines={1} style={styles.connectionText}>
            {connectionLine}
          </Text>
        </View>
      </View>
    </View>
  );
}

const TILE_SIZE = iconSize.hero;

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  containerCompact: {
    paddingHorizontal: 0,
  },
  tile: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.container,
    height: TILE_SIZE,
    justifyContent: 'center',
    width: TILE_SIZE,
  },
  body: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  hardwareText: {
    ...textStyles.bodySmall,
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  connectionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  statusDot: {
    borderRadius: radius.pill,
    flexShrink: 0,
    height: 6,
    width: 6,
  },
  connectionText: {
    ...textStyles.caption,
    color: colors.textSecondary,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
  },
});
