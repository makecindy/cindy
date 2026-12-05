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
  connection?: DeviceConnectionReading;
  /** iOS 原生分组已自带内边距时收紧自身留白(同 SessionContextHeader 的 compact)。 */
  compact?: boolean;
}

/**
 * 移动端设备分组菜单顶部上下文头（承接桌面端悬停设备信息卡）：
 * 展示设备自身图标、在线态、型号/系统版本及实时链路与延迟。
 * 与任务身份卡同一外形:左侧图块 + 右侧两行;自身不加底色,由所在面板的分组承载。
 */
export function DeviceSectionContextHeader({
  deviceId,
  deviceName,
  device,
  online,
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

  const statusText = online
    ? t('devices.glance.online')
    : t('devices.presentation.deviceList.status.offline');
  const pathKey = online ? (connection?.path ?? 'pending') : 'offline';
  const pathLabel = online ? t(`devices.management.connection.${pathKey}`) : null;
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
        {/* 在线灯与状态文字同行:不依赖所在面板的底色去描边。 */}
        <View style={styles.connectionRow}>
          <View
            style={[
              styles.statusDot,
              { backgroundColor: online ? colors.statusReady : colors.statusUnavailable },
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
    // 安卓面板的标题和操作行都用 spacing.sm 的左右内边距:图块左缘与它们对齐。
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  containerCompact: {
    // 原生分组自带左右内边距:图块左缘与下方操作行的图标左缘对齐。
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
