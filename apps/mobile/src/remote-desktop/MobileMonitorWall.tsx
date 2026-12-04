/**
 * MobileMonitorWall —— 移动端多机低帧率省流「监工缩略墙」（100% 纯 JS/TS，零冷更）。
 *
 * 复用 @cindy/device-link 的 RemoteDesktopThumbnailWallController：
 *  - 仅在页面前台聚焦且用户停留在监工墙视图时按 8s 低频、<=4 并发拉取；
 *  - 切回列表、离开页面、App 退后台或切换账号立刻停止并清空内存快照；
 *  - 点击在线设备卡直接进入该电脑的远程桌面，并显示待处理代输入/确认角标与旧宿主升级提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  AppState,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpCircle,
  Bell,
  EyeOff,
  Lock,
  Monitor,
  MonitorOff,
  ShieldAlert,
} from 'lucide-react-native';
import {
  REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
  REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
  RemoteDesktopThumbnailWallController,
  type DeviceView,
  type MonitorWallCardEntry,
} from '@cindy/device-link';
import type { DeviceListItem } from '@cindy/maker-shared/device-list';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { MainWindowEmptyState } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { deviceDisplayName } from '@/device-link/deviceName';
import { isDesktopDevicePlatform } from '@/device-link/machineStatusPresentation';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export interface MobileMonitorWallProps {
  rows: readonly DeviceListItem<DeviceView>[];
  /** True only when the devices screen is focused AND the monitor-wall view is active. */
  active: boolean;
  onOpenDesktop: (deviceId: string, deviceName: string) => void;
  onRefreshList?: () => Promise<void>;
}

function useAppForeground(): boolean {
  const [foreground, setForeground] = useState(() => AppState.currentState !== 'background');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setForeground(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  return foreground;
}

function CardStatusOverlay({
  entry,
  online,
}: {
  entry: MonitorWallCardEntry | undefined;
  online: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  if (!online) {
    return (
      <View style={styles.placeholder}>
        <MonitorOff color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderText}>{t('remoteDesktop.monitorWall.status.offline')}</Text>
      </View>
    );
  }

  const status = entry?.status ?? 'loading';
  if (status === 'loading' || status === 'idle') {
    return (
      <View style={styles.placeholder}>
        <ActivityIndicator color={colors.textSecondary} size="small" />
        <Text style={styles.placeholderText}>{t('remoteDesktop.monitorWall.status.loading')}</Text>
      </View>
    );
  }

  if (status === 'locked') {
    return (
      <View style={styles.placeholder}>
        <Lock color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderTitle}>{t('remoteDesktop.monitorWall.status.locked')}</Text>
      </View>
    );
  }

  if (status === 'privacy-covered') {
    return (
      <View style={styles.placeholder}>
        <EyeOff color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderTitle}>
          {t('remoteDesktop.monitorWall.status.privacyCovered')}
        </Text>
      </View>
    );
  }

  if (status === 'sensitive-handoff') {
    return (
      <View style={styles.placeholder}>
        <Lock color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderTitle}>
          {t('remoteDesktop.aiBar.captureBlockedSensitive')}
        </Text>
      </View>
    );
  }

  if (status === 'disabled') {
    return (
      <View style={styles.placeholder}>
        <MonitorOff color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderText}>{t('remoteDesktop.monitorWall.status.disabled')}</Text>
      </View>
    );
  }

  if (status === 'permission-required') {
    return (
      <View style={styles.placeholder}>
        <ShieldAlert color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderTitle}>
          {t('remoteDesktop.monitorWall.status.permissionRequired')}
        </Text>
      </View>
    );
  }

  if (status === 'upgrade-required') {
    return (
      <View style={styles.placeholder}>
        <ArrowUpCircle color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.placeholderTitle}>
          {t('remoteDesktop.monitorWall.status.upgradeRequired')}
        </Text>
        <Text numberOfLines={2} style={styles.placeholderHint}>
          {t('remoteDesktop.monitorWall.status.upgradeRequiredHint')}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.placeholder}>
      <Monitor color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
      <Text style={styles.placeholderText}>{t('remoteDesktop.monitorWall.status.unavailable')}</Text>
    </View>
  );
}

export function MobileMonitorWall({
  rows,
  active,
  onOpenDesktop,
  onRefreshList,
}: MobileMonitorWallProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const auth = useAuth();
  const link = useDeviceLink();
  const foreground = useAppForeground();
  const [refreshing, setRefreshing] = useState(false);

  const accountKey =
    auth.isAuthenticated && auth.user?.id
      ? `${auth.user.id}:${auth.accountGeneration}`
      : null;

  const desktopRows = useMemo(
    () => rows.filter((row) => isDesktopDevicePlatform(row.device.platform)),
    [rows],
  );
  const allDevices = useMemo(() => rows.map((row) => row.device), [rows]);
  const onlineDesktopIds = useMemo(
    () => desktopRows.filter((row) => row.canOpen && row.device.online).map((row) => row.device.deviceId),
    [desktopRows],
  );
  const onlineKey = onlineDesktopIds.join('\u0000');

  const invokeRef = useRef(link.invoke);
  invokeRef.current = link.invoke;

  const controllerRef = useRef<RemoteDesktopThumbnailWallController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new RemoteDesktopThumbnailWallController({
      invoke: (deviceId, channel, args) => invokeRef.current(deviceId, channel, args),
      intervalMs: REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
      maxConcurrency: REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  const effectiveVisible = active && foreground && link.status === 'online' && Boolean(accountKey);
  useEffect(() => {
    controller.setContext({
      visible: effectiveVisible,
      accountKey,
      deviceIds: onlineDesktopIds,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, effectiveVisible, accountKey, onlineKey, link.connectionEpoch]);

  const snapshots = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([
      onRefreshList ? onRefreshList().catch(() => undefined) : Promise.resolve(),
      controller.refreshNow(),
    ]).finally(() => setRefreshing(false));
  }, [controller, onRefreshList]);

  if (desktopRows.length === 0) {
    return (
      <MainWindowEmptyState
        title={t('remoteDesktop.monitorWall.emptyTitle')}
        copy={t('remoteDesktop.monitorWall.emptyDescription')}
        style={styles.empty}
      />
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          colors={[colors.textSecondary]}
          onRefresh={onRefresh}
          progressBackgroundColor={colors.surfaceElevated}
          refreshing={refreshing}
          tintColor={colors.textSecondary}
        />
      }
      style={styles.scroll}
      testID="monitorWall.list"
    >
      <Text style={styles.subtitle}>
        {t('remoteDesktop.monitorWall.subtitle', {
          online: onlineDesktopIds.length,
          total: desktopRows.length,
        })}
      </Text>
      <View style={styles.grid}>
        {desktopRows.map((row) => {
          const device = row.device;
          const title = deviceDisplayName(device.deviceId, device.name, allDevices);
          const entry = snapshots[device.deviceId];
          const pendingHandoff = (entry?.attention?.pendingHandoffCount ?? 0) > 0;
          const pendingInteraction = (entry?.attention?.pendingInteractionCount ?? 0) > 0;
          const hasAttention = pendingHandoff || pendingInteraction;
          const canEnter = row.canOpen && device.online && entry?.status !== 'disabled';

          return (
            <Pressable
              key={device.deviceId}
              accessibilityRole="button"
              accessibilityLabel={title}
              accessibilityState={{ disabled: !canEnter }}
              disabled={!canEnter}
              onPress={() => onOpenDesktop(device.deviceId, title)}
              style={({ pressed }) => [
                styles.card,
                !canEnter && styles.cardDisabled,
                pressed && canEnter && mobileInteractionStyles.pressed,
              ]}
              testID={`monitorWall.card.${device.deviceId}`}
            >
              <View style={styles.previewBox}>
                {device.online && entry?.status === 'ok' && entry.image ? (
                  <Image
                    source={{
                      uri: `data:image/${entry.image.format};base64,${entry.image.dataBase64}`,
                    }}
                    resizeMode="contain"
                    style={styles.previewImage}
                    testID={`monitorWall.image.${device.deviceId}`}
                  />
                ) : (
                  <CardStatusOverlay entry={entry} online={device.online && row.canOpen} />
                )}
                {hasAttention ? (
                  <View
                    style={styles.attentionBadge}
                    testID={`monitorWall.attention.${device.deviceId}`}
                  >
                    <Bell color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                    <Text numberOfLines={1} style={styles.attentionBadgeText}>
                      {pendingHandoff
                        ? t('remoteDesktop.monitorWall.badge.pendingHandoff')
                        : t('remoteDesktop.monitorWall.badge.pendingApproval')}
                    </Text>
                  </View>
                ) : null}
              </View>
              <View style={styles.cardFooter}>
                <Text numberOfLines={1} style={styles.cardTitle}>
                  {title}
                </Text>
                <Text numberOfLines={1} style={styles.cardMeta}>
                  {device.online && row.canOpen
                    ? canEnter
                      ? t('remoteDesktop.monitorWall.openDesktop')
                      : t('remoteDesktop.monitorWall.status.disabled')
                    : t('remoteDesktop.monitorWall.status.offline')}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </ScrollView>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    scroll: { flex: 1 },
    content: {
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.xl,
      gap: spacing.md,
    },
    empty: {
      margin: spacing.lg,
      padding: spacing.lg,
    },
    subtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    grid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.md,
    },
    card: {
      width: '100%',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    cardDisabled: {
      opacity: 0.78,
    },
    previewBox: {
      aspectRatio: 16 / 9,
      width: '100%',
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
      position: 'relative',
    },
    previewImage: {
      width: '100%',
      height: '100%',
    },
    placeholder: {
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
    },
    placeholderTitle: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    placeholderText: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    placeholderHint: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    attentionBadge: {
      position: 'absolute',
      top: spacing.sm,
      right: spacing.sm,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      backgroundColor: colors.statusAwaiting,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    attentionBadgeText: {
      color: colors.ctaText,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    cardFooter: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    cardTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
      flex: 1,
    },
    cardMeta: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
  });
