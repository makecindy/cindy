import { deviceDisplayName } from './deviceName';
import { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpCircle,
  ChevronDown,
  ChevronUp,
  Pencil,
  Power,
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
import { DeviceConnectionCard, deviceConnectionCardInfo } from './DeviceConnectionCard';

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
            <DeviceRow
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
            <DeviceRow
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

function DeviceRow({ row, name, onWillOpen, ...props }: DeviceManagementListProps & {
  row: DeviceManagementListProps['rows'][number];
  name: string;
  onWillOpen(ref: ClassicSwipeableMethods | null): void;
}) {
  const ref = useRef<ClassicSwipeableMethods | null>(null);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const { busy, onOpen, onRename, onDelete, onRequestPeerUpdate, wolTargets, onRequestWolWake } = props;
  const { device } = row;
  const info = deviceConnectionCardInfo(t, row, name, props);
  const { updateTarget, updating } = info;
  const wolTarget = !device.online ? wolTargets?.get(device.deviceId) : undefined;
  const wolPhase = wolTarget?.phase ?? 'idle';
  const showWolAction = Boolean(wolTarget?.canWake) || wolPhase !== 'idle';
  const showWolUpgradeHint = !showWolAction && Boolean(wolTarget?.proxyUpdateRequired);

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
      <View style={styles.row}>
        <Pressable
          accessibilityLabel={info.label}
          accessibilityRole="button"
          onPress={() => onOpen(device)}
          style={({ pressed }) => pressed && mobileInteractionStyles.pressed}
          testID={`deviceManagement.open.${device.deviceId}`}
        >
          <DeviceConnectionCard info={info} />
        </Pressable>
        {updateTarget ? (
          <Pressable
            accessibilityLabel={t('devices.management.peerUpdate.listBadgeA11y', { name, version: updateTarget.targetVersion })}
            accessibilityRole="button"
            disabled={busy}
            onPress={() => onRequestPeerUpdate ? onRequestPeerUpdate(updateTarget) : onOpen(device)}
            style={({ pressed }) => [styles.updateAction, pressed && mobileInteractionStyles.pressed]}
            testID={`deviceManagement.updateBadge.${device.deviceId}`}
          >
            <View style={styles.updatePill}>
              <ArrowUpCircle color={colors.statusReady} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              <Text numberOfLines={1} style={styles.updatePillText}>{updateTarget.targetVersion}</Text>
            </View>
          </Pressable>
        ) : updating ? (
          <View style={styles.updateAction} testID={`deviceManagement.updatingBadge.${device.deviceId}`}>
            <View style={styles.updatePill}>
              <ActivityIndicator color={colors.textSecondary} size="small" />
              <Text numberOfLines={1} style={styles.updatingPillText}>{t('devices.management.peerUpdate.updatingShort')}</Text>
            </View>
          </View>
        ) : showWolAction ? (
          <Pressable
            accessibilityLabel={t('devices.management.wol.wakeA11y', { name })}
            accessibilityRole="button"
            disabled={busy || wolPhase !== 'idle'}
            onPress={() => {
              if (wolTarget && wolPhase === 'idle') {
                onRequestWolWake?.(device, wolTarget.proxyDeviceIds);
              }
            }}
            style={({ pressed }) => [styles.updateAction, pressed && mobileInteractionStyles.pressed]}
            testID={`deviceManagement.wolWake.${device.deviceId}`}
          >
            <View style={styles.updatePill}>
              {wolPhase === 'idle' ? (
                <Power color={colors.statusReady} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              ) : (
                <ActivityIndicator color={colors.textSecondary} size="small" />
              )}
              <Text numberOfLines={1} style={wolPhase === 'idle' ? styles.updatePillText : styles.updatingPillText}>
                {wolPhase === 'waking'
                  ? t('devices.management.wol.wakingShort')
                  : wolPhase === 'waiting'
                    ? t('devices.management.wol.waitingShort')
                    : t('devices.management.wol.wakeButton')}
              </Text>
            </View>
          </Pressable>
        ) : showWolUpgradeHint ? (
          <View style={styles.wolHintRow} testID={`deviceManagement.wolUpgradeHint.${device.deviceId}`}>
            <Text style={styles.wolHintText}>{t('devices.management.wol.feedback.proxyUpdateRequired')}</Text>
          </View>
        ) : null}
      </View>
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
  row: { backgroundColor: colors.surfaceElevated },
  updateAction: { alignSelf: 'flex-end', justifyContent: 'center', minHeight: 44, marginHorizontal: spacing.lg },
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
  wolHintRow: {
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  wolHintText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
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
