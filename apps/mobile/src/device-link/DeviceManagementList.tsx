import { deviceDisplayName } from './deviceName';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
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
import { useTaskRowSwipeWidth } from '@/session/useTaskRowSwipeWidth';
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

type SwipeTranslation = Parameters<
  NonNullable<React.ComponentProps<typeof ClassicSwipeable>['renderLeftActions']>
>[1];
type ReadableSwipeTranslation = SwipeTranslation & { __getValue?(): unknown };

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
  const onWillOpen = useCallback((ref: ClassicSwipeableMethods | null) => {
    if (openRow.current !== ref) openRow.current?.close();
    openRow.current = ref;
  }, []);
  const onClose = useCallback((ref: ClassicSwipeableMethods | null) => {
    if (openRow.current === ref) openRow.current = null;
  }, []);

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
              onClose={onClose}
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
              onClose={onClose}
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

function DeviceRow({ row, name, onClose, onWillOpen, ...props }: DeviceManagementListProps & {
  row: DeviceManagementListProps['rows'][number];
  name: string;
  onClose(ref: ClassicSwipeableMethods | null): void;
  onWillOpen(ref: ClassicSwipeableMethods | null): void;
}) {
  const ref = useRef<ClassicSwipeableMethods | null>(null);
  const translationRef = useRef<ReadableSwipeTranslation | null>(null);
  const { fullSwipeThreshold, onRowLayout } = useTaskRowSwipeWidth();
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

  useEffect(() => {
    const instance = ref.current;
    return () => onClose(instance);
  }, [onClose]);

  const triggerAction = (action: (target: DeviceView) => void) => {
    ref.current?.close();
    onClose(ref.current);
    action(row.device);
  };

  const trailing = updating ? (
    <View style={styles.statusTrailing} testID={`deviceManagement.updatingBadge.${device.deviceId}`}>
      <ActivityIndicator color={colors.textSecondary} size="small" />
      <Text numberOfLines={1} style={styles.updatingText}>
        {t('devices.management.peerUpdate.updatingShort')}
      </Text>
    </View>
  ) : updateTarget ? (
    <Pressable
      accessibilityLabel={t('devices.management.peerUpdate.listBadgeA11y', { name, version: updateTarget.targetVersion })}
      accessibilityRole="button"
      disabled={busy}
      onPress={() => onRequestPeerUpdate ? onRequestPeerUpdate(updateTarget) : onOpen(device)}
      style={({ pressed }) => [styles.trailingAction, pressed && mobileInteractionStyles.pressed]}
      testID={`deviceManagement.updateBadge.${device.deviceId}`}
    >
      <View style={styles.actionPill}>
        <ArrowUpCircle color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
        <Text numberOfLines={1} style={styles.versionPillText}>{updateTarget.targetVersion}</Text>
      </View>
    </Pressable>
  ) : showWolAction ? (
    wolPhase !== 'idle' ? (
      <View style={styles.statusTrailing} testID={`deviceManagement.wolWake.${device.deviceId}`}>
        <ActivityIndicator color={colors.textSecondary} size="small" />
        <Text numberOfLines={1} style={styles.updatingText}>
          {wolPhase === 'waking'
            ? t('devices.management.wol.wakingShort')
            : t('devices.management.wol.waitingShort')}
        </Text>
      </View>
    ) : (
      <Pressable
        accessibilityLabel={t('devices.management.wol.wakeA11y', { name })}
        accessibilityRole="button"
        disabled={busy}
        onPress={() => {
          if (wolTarget) {
            onRequestWolWake?.(device, wolTarget.proxyDeviceIds);
          }
        }}
        style={({ pressed }) => [styles.trailingAction, pressed && mobileInteractionStyles.pressed]}
        testID={`deviceManagement.wolWake.${device.deviceId}`}
      >
        <View style={styles.actionPill}>
          <Power color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          <Text numberOfLines={1} style={styles.actionPillText}>
            {t('devices.management.wol.wakeButton')}
          </Text>
        </View>
      </Pressable>
    )
  ) : null;

  return (
    <ClassicSwipeable
      ref={ref}
      containerStyle={styles.swipeContainer}
      renderLeftActions={(_progress, translation) => {
        translationRef.current = translation as ReadableSwipeTranslation;
        return (
          <SwipeActionButton
            busy={busy}
            deviceId={row.device.deviceId}
            onPress={() => triggerAction(onRename)}
            remove={false}
          />
        );
      }}
      renderRightActions={(_progress, translation) => {
        translationRef.current = translation as ReadableSwipeTranslation;
        return (
          <SwipeActionButton
            busy={busy}
            deviceId={row.device.deviceId}
            onPress={() => triggerAction(onDelete)}
            remove
          />
        );
      }}
      overshootLeft={!busy}
      overshootRight={!busy}
      onSwipeableClose={() => onClose(ref.current)}
      onSwipeableWillOpen={(direction) => {
        onWillOpen(ref.current);
        if (busy) return;
        const releaseTranslation = translationRef.current?.__getValue?.();
        if (typeof releaseTranslation !== 'number' || !Number.isFinite(releaseTranslation)) return;
        if (direction === 'left' && releaseTranslation >= fullSwipeThreshold) {
          triggerAction(onRename);
          return;
        }
        if (direction === 'right' && -releaseTranslation >= fullSwipeThreshold) {
          triggerAction(onDelete);
        }
      }}
    >
      <View onLayout={onRowLayout} style={styles.row}>
        <View style={styles.rowMain}>
          <Pressable
            accessibilityLabel={info.label}
            accessibilityRole="button"
            onPress={() => onOpen(device)}
            style={({ pressed }) => [styles.openButton, pressed && mobileInteractionStyles.pressed]}
            testID={`deviceManagement.open.${device.deviceId}`}
          >
            <DeviceConnectionCard info={info} showChevron={!trailing} />
          </Pressable>
          {trailing}
        </View>
        {showWolUpgradeHint ? (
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
  swipeContainer: { backgroundColor: colors.surfaceChip },
  row: { backgroundColor: colors.surfaceElevated },
  rowMain: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 56,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  openButton: {
    flex: 1,
    minWidth: 0,
  },
  trailingAction: {
    alignItems: 'center',
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
  },
  statusTrailing: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    minHeight: 44,
  },
  actionPill: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  actionPillText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  versionPillText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  updatingText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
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
