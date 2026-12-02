import { deviceDisplayName } from './deviceName';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpCircle,
  Battery,
  ChevronDown,
  ChevronUp,
  Cloud,
  Laptop,
  Monitor,
  Pencil,
  Server,
  Trash2,
} from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  ClassicSwipeable,
  type ClassicSwipeableMethods,
} from '@/platform/gestureHandler';
import {
  buildDeviceManagementSections,
  DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT,
  deviceManagementDotToken,
  deviceManagementStatusText,
  visibleOfflineDeviceRows,
} from '@/session/deviceManagementSections';
import { SettingsGroup } from '@/session/SettingsGroupRows';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import {
  formatDeviceListHighLoadAlert,
  formatDeviceListLiveHeadline,
  resolveLiveDeviceBusy,
} from './machineStatusPresentation';
import { canProbeMobilePeerUpdate } from './peerAppUpdateStore';

const UPDATE_PILL_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 };

function DeviceGlyph({
  deviceId,
  name,
  platform,
  modelLabel,
  color,
}: {
  deviceId: string;
  name: string;
  platform?: string | null;
  modelLabel?: string | null;
  color: string;
}) {
  if (deviceId.startsWith('cloud-device-')) {
    return <Cloud color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />;
  }
  const p = platform?.toLowerCase() ?? '';
  const hint = `${modelLabel ?? ''} ${name}`.toLowerCase();
  if (p === 'linux') {
    return <Server color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />;
  }
  if (
    p === 'darwin'
    && (hint.includes('macbook') || hint.includes('air') || hint.includes('book'))
    && !hint.includes('studio')
    && !hint.includes('mini')
    && !hint.includes('imac')
  ) {
    return <Laptop color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />;
  }
  return <Monitor color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />;
}

/**
 * 设备管理列表(Android / 非 iOS):
 * - 在线与离线设备均采用统一圆角分组卡片(SettingsGroup),保持与系统设置页一致的克制节奏;
 * - 在线行默认只显示平台图标徽章 + 状态环、设备名、闲忙/任务状态与可更新胶囊,
 *   不堆砌密集进度条;仅在 CPU/内存 ≥ 85% 或磁盘 ≥ 90% 时在状态行末尾浮出异常提示,
 *   完整硬件监控收口在点进后的设备详情页;
 * - 右滑重命名、左滑删除、下拉刷新;列表行不画进入箭头或重命名图标。
 */
export function DeviceManagementList(props: DeviceManagementListProps) {
  const openRow = useRef<ClassicSwipeableMethods | null>(null);
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [offlineExpanded, setOfflineExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const sections = useMemo(() => buildDeviceManagementSections(props.rows), [props.rows]);
  const devices = useMemo(() => props.rows.map((row) => row.device), [props.rows]);
  const offlineRows = visibleOfflineDeviceRows(sections.offline, offlineExpanded);
  const { onRefresh } = props;
  const refresh = useCallback(() => {
    setRefreshing(true);
    void onRefresh().finally(() => setRefreshing(false));
  }, [onRefresh]);
  const onWillOpen = (ref: ClassicSwipeableMethods | null) => {
    if (openRow.current !== ref) openRow.current?.close();
    openRow.current = ref;
  };

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      onScrollBeginDrag={() => openRow.current?.close()}
      refreshControl={(
        <RefreshControl
          colors={[colors.textSecondary]}
          onRefresh={refresh}
          progressBackgroundColor={colors.surfaceElevated}
          refreshing={refreshing}
          tintColor={colors.textSecondary}
        />
      )}
      style={styles.scroll}
      testID="deviceManagement.list"
    >
      {sections.online.length > 0 ? (
        <SettingsGroup
          title={t('devices.management.availableSection')}
          titleAccessory={
            <Text style={styles.sectionCount}>{String(sections.online.length)}</Text>
          }
        >
          {sections.online.map((row) => (
            <OnlineDeviceRow
              key={row.device.deviceId}
              {...props}
              name={deviceDisplayName(row.device.deviceId, row.device.name, devices)}
              onWillOpen={onWillOpen}
              row={row}
            />
          ))}
        </SettingsGroup>
      ) : null}

      {sections.offline.length > 0 ? (
        <SettingsGroup
          title={t('devices.management.offlineSection')}
          titleAccessory={
            <Text style={styles.sectionCount}>{String(sections.offline.length)}</Text>
          }
        >
          {offlineRows.map((row) => (
            <OfflineDeviceRow
              key={row.device.deviceId}
              {...props}
              name={deviceDisplayName(row.device.deviceId, row.device.name, devices)}
              onWillOpen={onWillOpen}
              row={row}
            />
          ))}
          {sections.offline.length > DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: offlineExpanded }}
              key="toggle-offline"
              onPress={() => setOfflineExpanded((value) => !value)}
              style={({ pressed }) => [styles.toggleRow, pressed && mobileInteractionStyles.pressed]}
              testID="deviceManagement.toggleOffline"
            >
              <Text style={styles.toggleLabel}>
                {offlineExpanded
                  ? t('devices.management.showFewerOffline')
                  : t('devices.management.showAllOffline', { count: sections.offline.length })}
              </Text>
              {offlineExpanded ? (
                <ChevronUp color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              ) : (
                <ChevronDown color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              )}
            </Pressable>
          ) : null}
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

function SwipeActionButton({
  remove,
  busy,
  deviceId,
  onPress,
}: {
  remove: boolean;
  busy: boolean;
  deviceId: string;
  onPress(): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const Icon = remove ? Trash2 : Pencil;
  return (
    <Pressable
      accessibilityLabel={t(remove ? 'devices.common.delete' : 'devices.list.menu.renameDevice')}
      accessibilityRole="button"
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        pressed && mobileInteractionStyles.pressed,
        busy && styles.actionDisabled,
      ]}
      testID={`deviceManagement.${remove ? 'delete' : 'rename'}.${deviceId}`}
    >
      <Icon
        color={remove ? colors.destructive : colors.textPrimary}
        size={iconSize.action}
        strokeWidth={iconStroke.regular}
      />
    </Pressable>
  );
}

function OnlineDeviceRow({
  row,
  name,
  busy,
  onOpen,
  onRename,
  onDelete,
  onWillOpen,
  liveStatuses,
  peerUpdates,
  onRequestPeerUpdate,
}: DeviceManagementListProps & {
  row: DeviceManagementListProps['rows'][number];
  name: string;
  onWillOpen(ref: ClassicSwipeableMethods | null): void;
}) {
  const ref = useRef<ClassicSwipeableMethods | null>(null);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();

  // 缓存只对当前在线且可控的行生效:离线、远控关闭或访问已撤销时保留原状态文案,也不给更新入口。
  const liveEligible = row.device.online && row.canOpen;
  const statusEntry = liveEligible ? liveStatuses?.get(row.device.deviceId) : undefined;
  const liveStatus = statusEntry?.kind === 'ready' ? statusEntry.status : null;
  const liveHeadline = liveStatus ? formatDeviceListLiveHeadline(liveStatus, t) : null;
  const highLoadAlert = liveStatus ? formatDeviceListHighLoadAlert(liveStatus, t) : null;
  const isLiveBusy = resolveLiveDeviceBusy(liveStatus, row.state === 'busy');
  const dotColor = colors[deviceManagementDotToken(row, isLiveBusy)];
  // 更新入口与探测用同一资格判断:远控关闭、开发版等不可更新的设备不显示缓存的版本胶囊。
  const updateEntry = canProbeMobilePeerUpdate(row.device, row.canOpen)
    ? peerUpdates?.get(row.device.deviceId)
    : undefined;
  const statusLine = liveHeadline ?? deviceManagementStatusText(row);

  return (
    <ClassicSwipeable
      ref={ref}
      renderLeftActions={() => (
        <SwipeActionButton
          busy={busy}
          deviceId={row.device.deviceId}
          onPress={() => {
            ref.current?.close();
            onRename(row.device);
          }}
          remove={false}
        />
      )}
      renderRightActions={() => (
        <SwipeActionButton
          busy={busy}
          deviceId={row.device.deviceId}
          onPress={() => {
            ref.current?.close();
            onDelete(row.device);
          }}
          remove
        />
      )}
      overshootLeft={false}
      overshootRight={false}
      onSwipeableWillOpen={() => onWillOpen(ref.current)}
    >
      <Pressable
        accessibilityLabel={t('devices.management.openDevice', { name })}
        accessibilityRole="button"
        onPress={() => onOpen(row.device)}
        testID={`deviceManagement.open.${row.device.deviceId}`}
        style={({ pressed }) => [styles.onlineRow, pressed && mobileInteractionStyles.pressed]}
      >
        <View style={styles.glyphTile}>
          <DeviceGlyph
            color={colors.textPrimary}
            deviceId={row.device.deviceId}
            modelLabel={row.device.deviceInfo?.modelLabel}
            name={name}
            platform={row.device.platform}
          />
          <View style={[styles.glyphStatusDot, { backgroundColor: dotColor }]} />
        </View>

        <View style={styles.identity}>
          <Text numberOfLines={1} style={styles.name}>
            {name}
          </Text>
          <View style={styles.statusSubrow}>
            <Text numberOfLines={1} style={styles.statusText}>
              {statusLine}
            </Text>
            {liveStatus?.onBattery === true ? (
              <View style={styles.batteryTag}>
                <Battery
                  color={colors.textTertiary}
                  size={iconSize.xs}
                  strokeWidth={iconStroke.regular}
                />
                <Text numberOfLines={1} style={styles.statusText}>
                  {t('devices.management.liveStatus.onBatteryShort')}
                </Text>
              </View>
            ) : null}
            {highLoadAlert ? (
              <Text
                numberOfLines={1}
                style={styles.alertText}
                testID={`deviceManagement.alert.${row.device.deviceId}`}
              >
                {`· ${highLoadAlert}`}
              </Text>
            ) : null}
          </View>
        </View>

        {updateEntry?.kind === 'available' ? (
          <Pressable
            accessibilityLabel={t('devices.management.peerUpdate.listBadgeA11y', {
              name,
              version: updateEntry.targetVersion,
            })}
            accessibilityRole="button"
            hitSlop={UPDATE_PILL_HIT_SLOP}
            onPress={(event) => {
              event.stopPropagation?.();
              if (onRequestPeerUpdate) {
                onRequestPeerUpdate({
                  deviceId: row.device.deviceId,
                  deviceName: name,
                  currentVersion: updateEntry.currentVersion,
                  targetVersion: updateEntry.targetVersion,
                  busy: updateEntry.busy || isLiveBusy,
                  platform: updateEntry.platform ?? row.device.platform ?? undefined,
                });
              } else {
                onOpen(row.device);
              }
            }}
            style={({ pressed }) => [styles.updatePill, pressed && mobileInteractionStyles.pressed]}
            testID={`deviceManagement.updateBadge.${row.device.deviceId}`}
          >
            <ArrowUpCircle
              color={colors.statusReady}
              size={iconSize.xs}
              strokeWidth={iconStroke.regular}
            />
            <Text numberOfLines={1} style={styles.updatePillText}>
              {updateEntry.targetVersion}
            </Text>
          </Pressable>
        ) : updateEntry?.kind === 'updating' ? (
          <View
            style={styles.updatePill}
            testID={`deviceManagement.updatingBadge.${row.device.deviceId}`}
          >
            <ActivityIndicator color={colors.textSecondary} size="small" />
            <Text numberOfLines={1} style={styles.updatingPillText}>
              {t('devices.management.peerUpdate.updatingShort')}
            </Text>
          </View>
        ) : null}
      </Pressable>
    </ClassicSwipeable>
  );
}

function OfflineDeviceRow({
  row,
  name,
  busy,
  onOpen,
  onRename,
  onDelete,
  onWillOpen,
}: DeviceManagementListProps & {
  row: DeviceManagementListProps['rows'][number];
  name: string;
  onWillOpen(ref: ClassicSwipeableMethods | null): void;
}) {
  const ref = useRef<ClassicSwipeableMethods | null>(null);
  const { colors, colorBlindFriendly } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();

  return (
    <ClassicSwipeable
      ref={ref}
      renderLeftActions={() => (
        <SwipeActionButton
          busy={busy}
          deviceId={row.device.deviceId}
          onPress={() => {
            ref.current?.close();
            onRename(row.device);
          }}
          remove={false}
        />
      )}
      renderRightActions={() => (
        <SwipeActionButton
          busy={busy}
          deviceId={row.device.deviceId}
          onPress={() => {
            ref.current?.close();
            onDelete(row.device);
          }}
          remove
        />
      )}
      overshootLeft={false}
      overshootRight={false}
      onSwipeableWillOpen={() => onWillOpen(ref.current)}
    >
      <Pressable
        accessibilityLabel={t('devices.management.openDevice', { name })}
        accessibilityRole="button"
        onPress={() => onOpen(row.device)}
        testID={`deviceManagement.open.${row.device.deviceId}`}
        style={({ pressed }) => [styles.offlineRow, pressed && mobileInteractionStyles.pressed]}
      >
        <View style={styles.offlineGlyphTile}>
          <DeviceGlyph
            color={colorBlindFriendly ? colors.statusUnavailable : colors.textTertiary}
            deviceId={row.device.deviceId}
            modelLabel={row.device.deviceInfo?.modelLabel}
            name={name}
            platform={row.device.platform}
          />
        </View>
        <View style={styles.identity}>
          <Text numberOfLines={1} style={styles.name}>
            {name}
          </Text>
          <Text numberOfLines={1} style={styles.statusText}>
            {deviceManagementStatusText(row)}
          </Text>
        </View>
      </Pressable>
    </ClassicSwipeable>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  scroll: { flex: 1 },
  content: {
    gap: spacing.xl,
    paddingBottom: spacing.xxl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  sectionCount: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  onlineRow: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 68,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  glyphTile: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.control,
    height: 40,
    justifyContent: 'center',
    width: 40,
  },
  glyphStatusDot: {
    borderColor: colors.surfaceElevated,
    borderRadius: radius.pill,
    borderWidth: 2,
    bottom: -2,
    height: 10,
    position: 'absolute',
    right: -2,
    width: 10,
  },
  identity: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  name: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  statusSubrow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  statusText: {
    color: colors.textTertiary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  batteryTag: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
  },
  alertText: {
    color: colors.statusAccent,
    flexShrink: 0,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  updatePill: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  updatePillText: {
    color: colors.textPrimary,
    fontSize: typeScale.micro,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.micro,
  },
  updatingPillText: {
    color: colors.textSecondary,
    fontSize: typeScale.micro,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.micro,
  },
  offlineRow: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 60,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  offlineGlyphTile: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.control,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  toggleRow: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    flexDirection: 'row',
    gap: spacing.xs,
    justifyContent: 'center',
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  toggleLabel: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.bodySmall,
  },
  action: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 72,
    padding: spacing.lg,
  },
  actionDisabled: { opacity: 0.45 },
});
