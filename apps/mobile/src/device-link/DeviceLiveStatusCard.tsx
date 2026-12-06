import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import {
  ArrowUpCircle,
  CheckCircle2,
  Cpu,
  HardDrive,
  MemoryStick,
  RefreshCw,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import {
  MainWindowActionButton,
  MainWindowOptionButton,
  StatusDot,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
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
import {
  clampPercent,
  diskUsageStats,
  formatRunningTasksLabel,
  isHighLoadPercent,
  memoryUsageStats,
} from './machineStatusPresentation';
import type { MachineStatusEntry } from './machineStatusStore';
import type { PeerUpdateEntry } from './peerAppUpdateStore';

const REFRESH_HIT_SLOP = { top: 10, bottom: 10, left: 10, right: 10 };

/**
 * Bento-style live telemetry dashboard for an online controllable desktop computer.
 * Integrates hardware identity (CPU model, total RAM, total disk) directly with live load
 * so the device detail page never duplicates CPU/Memory specs in a second static table.
 */
export function DeviceLiveStatusSection({
  cpuModel,
  entry,
  refreshing,
  onRefresh,
  showHeader = true,
}: {
  cpuModel?: string | null;
  entry: MachineStatusEntry | undefined;
  refreshing: boolean;
  onRefresh(): void;
  /** iOS 原生分组列表自己画分组标题与刷新按钮时传 false。 */
  showHeader?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const canRefresh = entry?.kind !== 'update-required';

  const header = showHeader ? (
    <View style={styles.sectionHeader}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>
        {t('devices.management.liveStatus.sectionTitle')}
      </Text>
      {canRefresh ? (
        <Pressable
          accessibilityLabel={t('devices.management.liveStatus.refreshA11y')}
          accessibilityRole="button"
          accessibilityState={{ disabled: refreshing }}
          disabled={refreshing}
          hitSlop={REFRESH_HIT_SLOP}
          onPress={onRefresh}
          style={({ pressed }) => [styles.refreshPill, pressed && mobileInteractionStyles.pressed]}
          testID="deviceInformation.liveStatus.refresh"
        >
          {refreshing ? (
            <ActivityIndicator color={colors.textSecondary} size="small" />
          ) : (
            <RefreshCw
              color={colors.textSecondary}
              size={iconSize.xs}
              strokeWidth={iconStroke.regular}
            />
          )}
          <Text style={styles.refreshLabel}>
            {t('devices.management.liveStatus.refreshShort')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  ) : null;

  if (!entry || entry.kind === 'loading') {
    return (
      <View style={styles.section} testID="deviceInformation.liveStatus.section">
        {header}
        <View style={styles.stateCard} testID="deviceInformation.liveStatus.loading">
          <ActivityIndicator color={colors.textSecondary} size="small" />
          <Text style={styles.stateMessage}>
            {t('devices.management.liveStatus.loading')}
          </Text>
        </View>
      </View>
    );
  }

  if (entry.kind === 'update-required') {
    return (
      <View style={styles.section} testID="deviceInformation.liveStatus.section">
        {header}
        <View style={styles.stateCard} testID="deviceInformation.liveStatus.updateRequired">
          <Text style={styles.stateMessage}>
            {t('devices.management.liveStatus.updateRequired')}
          </Text>
        </View>
      </View>
    );
  }

  if (entry.kind === 'unavailable') {
    return (
      <View style={styles.section} testID="deviceInformation.liveStatus.section">
        {header}
        <View style={styles.unavailableCard} testID="deviceInformation.liveStatus.unavailable">
          <Text style={[styles.stateMessage, styles.flexOne]}>
            {t('devices.management.liveStatus.unavailable')}
          </Text>
          <MainWindowOptionButton
            label={t('devices.management.retry')}
            onPress={onRefresh}
            testID="deviceInformation.liveStatus.retry"
          />
        </View>
      </View>
    );
  }

  const { status } = entry;
  const cpuPercent = status.cpu.busyPercent === null ? null : clampPercent(status.cpu.busyPercent);
  const cpuHighLoad = isHighLoadPercent(cpuPercent);
  const cpuMetaParts: string[] = [
    t('devices.management.liveStatus.coresMeta', { cores: status.cpu.logicalCores }),
  ];
  if (status.cpu.loadAverage1m !== null) {
    cpuMetaParts.push(
      t('devices.management.liveStatus.loadMeta', {
        load: status.cpu.loadAverage1m.toFixed(1),
      }),
    );
  }

  const memory = memoryUsageStats(status.memory);
  const memHighLoad = isHighLoadPercent(memory.usedPercent);
  const disk = diskUsageStats(status.disk);
  const diskHighLoad = isHighLoadPercent(disk?.usedPercent ?? null);

  const tasksLabel = formatRunningTasksLabel(status.runningTasks, t);
  const isBusy = (status.runningTasks ?? 0) > 0;

  return (
    <View style={styles.section} testID="deviceInformation.liveStatus.section">
      {header}
      <View style={styles.bentoGrid} testID="deviceInformation.liveStatus.metrics">
        {/* Top Full-Width CPU Instrument Card */}
        <View style={styles.cpuCard} testID="deviceInformation.liveStatus.cpu">
          <View style={styles.cpuHeader}>
            <View style={styles.cpuIdentity}>
              <View style={styles.eyebrowRow}>
                <Cpu
                  color={colors.textTertiary}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.regular}
                />
                <Text style={styles.metricEyebrow}>
                  {t('devices.management.liveStatus.cpuLabel')}
                </Text>
              </View>
              {cpuModel ? (
                <Text numberOfLines={1} style={styles.hardwareSublabel}>
                  {cpuModel}
                </Text>
              ) : null}
            </View>
            <Text style={styles.cpuReading}>
              {cpuPercent !== null ? `${cpuPercent}%` : '—'}
            </Text>
          </View>
          {cpuPercent !== null ? (
            <View style={styles.meterTrackLg} accessible={false}>
              <View
                style={[
                  styles.meterFill,
                  {
                    width: `${cpuPercent}%`,
                    backgroundColor: cpuHighLoad ? colors.statusAccent : colors.textPrimary,
                  },
                ]}
              />
            </View>
          ) : null}
          <View style={styles.cpuFooter}>
            <Text numberOfLines={1} style={styles.cardCaption}>
              {cpuMetaParts.join(' · ')}
            </Text>
            {tasksLabel ? (
              <View style={styles.tasksPill} testID="deviceInformation.liveStatus.summary">
                <StatusDot tone={isBusy ? 'busy' : 'ready'} />
                <Text numberOfLines={1} style={styles.tasksPillText}>
                  {tasksLabel}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {/* Bottom 2-Column Side-by-Side Memory & Disk Cards */}
        <View style={styles.bentoRow}>
          <View style={styles.halfCard} testID="deviceInformation.liveStatus.memory">
            <View style={styles.eyebrowRow}>
              <MemoryStick
                color={colors.textTertiary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
              <Text style={styles.metricEyebrow}>
                {t('devices.management.liveStatus.memoryLabel')}
              </Text>
            </View>
            <View style={styles.metricHeroLine}>
              <Text numberOfLines={1} style={styles.halfReading}>
                {memory.availableLabel ?? memory.totalLabel}
              </Text>
              {memory.availableLabel ? (
                <Text numberOfLines={1} style={styles.metricUnit}>
                  {t('devices.management.liveStatus.availableShort')}
                </Text>
              ) : null}
            </View>
            {memory.usedPercent !== null ? (
              <View style={styles.meterTrackSm} accessible={false}>
                <View
                  style={[
                    styles.meterFill,
                    {
                      width: `${memory.usedPercent}%`,
                      backgroundColor: memHighLoad ? colors.statusAccent : colors.textPrimary,
                    },
                  ]}
                />
              </View>
            ) : null}
            <Text numberOfLines={1} style={styles.cardCaption}>
              {memory.usedPercent !== null
                ? t('devices.management.liveStatus.totalAndUsed', {
                    total: memory.totalLabel,
                    percent: memory.usedPercent,
                  })
                : t('devices.management.liveStatus.totalOnly', {
                    total: memory.totalLabel,
                  })}
            </Text>
          </View>

          <View style={styles.halfCard} testID="deviceInformation.liveStatus.disk">
            <View style={styles.eyebrowRow}>
              <HardDrive
                color={colors.textTertiary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
              <Text style={styles.metricEyebrow}>
                {t('devices.management.liveStatus.diskLabel')}
              </Text>
            </View>
            <View style={styles.metricHeroLine}>
              <Text numberOfLines={1} style={styles.halfReading}>
                {disk?.availableLabel ?? '—'}
              </Text>
              {disk?.availableLabel ? (
                <Text numberOfLines={1} style={styles.metricUnit}>
                  {t('devices.management.liveStatus.freeShort')}
                </Text>
              ) : null}
            </View>
            {disk?.usedPercent !== null && disk?.usedPercent !== undefined ? (
              <View style={styles.meterTrackSm} accessible={false}>
                <View
                  style={[
                    styles.meterFill,
                    {
                      width: `${disk.usedPercent}%`,
                      backgroundColor: diskHighLoad ? colors.statusAccent : colors.textPrimary,
                    },
                  ]}
                />
              </View>
            ) : null}
            <Text numberOfLines={1} style={styles.cardCaption}>
              {disk
                ? t('devices.management.liveStatus.totalAndUsed', {
                    total: disk.totalLabel,
                    percent: disk.usedPercent ?? 0,
                  })
                : t('devices.management.unknown')}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}

/**
 * High-signal remote update banner: renders ONLY when an update is actually available
 * or in progress (downloading / relaunching). Up-to-date status lives quietly inside the
 * unified Cindy Version row below so there is zero version duplication or visual noise.
 */
export function DevicePeerUpdateBanner({
  entry,
  feedbackMessage,
  onRequestUpdate,
}: {
  entry: PeerUpdateEntry | undefined;
  feedbackMessage: string | null;
  onRequestUpdate(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  if (!entry || (entry.kind !== 'available' && entry.kind !== 'updating')) {
    return feedbackMessage ? (
      <Text
        accessibilityLiveRegion="polite"
        style={styles.standaloneFeedback}
        testID="deviceInformation.peerUpdate.feedback"
      >
        {feedbackMessage}
      </Text>
    ) : null;
  }

  if (entry.kind === 'available') {
    return (
      <View style={styles.updateBannerWrap} testID="deviceInformation.peerUpdate.section">
        <View style={styles.updateBannerCard} testID="deviceInformation.peerUpdate.available">
          <View style={styles.updateBannerLead}>
            <View style={styles.updateIconTile}>
              <ArrowUpCircle
                color={colors.statusReady}
                size={iconSize.action}
                strokeWidth={iconStroke.regular}
              />
            </View>
            <View style={styles.updateCopy}>
              <Text numberOfLines={1} style={styles.updateTitle}>
                {t('devices.management.peerUpdate.availableTitle', { version: entry.targetVersion })}
              </Text>
              <Text numberOfLines={1} style={styles.updateSubtitle}>
                {`${entry.currentVersion} → ${entry.targetVersion}`}
              </Text>
            </View>
          </View>
          <MainWindowActionButton
            action={{
              accessibilityLabel: t('devices.management.peerUpdate.actionA11y', { version: entry.targetVersion }),
              label: t('devices.management.peerUpdate.action'),
              onPress: onRequestUpdate,
              testID: 'deviceInformation.peerUpdate.action',
              tone: 'primary',
            }}
            density="compact"
          />
        </View>
        {entry.busy ? (
          <Text style={styles.bannerFootnote}>
            {t('devices.management.peerUpdate.confirm.busyWarning')}
          </Text>
        ) : null}
        {feedbackMessage ? (
          <Text
            accessibilityLiveRegion="polite"
            style={styles.bannerFootnote}
            testID="deviceInformation.peerUpdate.feedback"
          >
            {feedbackMessage}
          </Text>
        ) : null}
      </View>
    );
  }

  const title = t(
    entry.phase === 'relaunching'
      ? 'devices.management.peerUpdate.relaunching'
      : 'devices.management.peerUpdate.downloading',
    { version: entry.targetVersion },
  );

  return (
    <View style={styles.updateBannerWrap} testID="deviceInformation.peerUpdate.section">
      <View style={styles.updateBannerCard} testID="deviceInformation.peerUpdate.updating">
        <View style={styles.updateBannerLead}>
          <View style={styles.updateIconTile}>
            <ActivityIndicator color={colors.textSecondary} size="small" />
          </View>
          <View style={styles.updateCopy}>
            <Text numberOfLines={1} style={styles.updateTitle}>
              {title}
            </Text>
            <Text numberOfLines={1} style={styles.updateSubtitle}>
              {`${entry.currentVersion} → ${entry.targetVersion}`}
            </Text>
          </View>
        </View>
      </View>
      <Text style={styles.bannerFootnote}>
        {t('devices.management.peerUpdate.updatingFooter')}
      </Text>
      {feedbackMessage ? (
        <Text
          accessibilityLiveRegion="polite"
          style={styles.bannerFootnote}
          testID="deviceInformation.peerUpdate.feedback"
        >
          {feedbackMessage}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Unified Cindy version row inside System & Version: merges static appVersion with
 * live up-to-date / checking / retry state so version is shown in one single place.
 */
export function DeviceAppVersionRow({
  appVersion,
  entry,
  eligible,
  onCheckAgain,
  onRequestUpdate,
}: {
  appVersion: string;
  entry: PeerUpdateEntry | undefined;
  eligible: boolean;
  onCheckAgain(): void;
  onRequestUpdate(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const canTapRecheck = eligible && (entry?.kind === 'up-to-date' || entry?.kind === 'unavailable');
  const canTapUpdate = eligible && entry?.kind === 'available';

  const statusContent = !eligible || !entry || entry.kind === 'unsupported' ? (
    <Text numberOfLines={1} style={styles.specValue}>
      {appVersion}
    </Text>
  ) : entry.kind === 'checking' ? (
    <View style={styles.versionStatusRight}>
      <ActivityIndicator color={colors.textTertiary} size="small" />
      <Text numberOfLines={1} style={styles.specValue}>
        {appVersion}
      </Text>
    </View>
  ) : entry.kind === 'up-to-date' ? (
    <View style={styles.versionStatusRight} testID="deviceInformation.peerUpdate.upToDate">
      <CheckCircle2
        color={colors.statusReady}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
      <Text numberOfLines={1} style={styles.specValue}>
        {`${entry.currentVersion} · ${t('devices.management.peerUpdate.upToDate')}`}
      </Text>
    </View>
  ) : entry.kind === 'available' ? (
    <View style={styles.versionStatusRight}>
      <ArrowUpCircle
        color={colors.statusReady}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
      <Text numberOfLines={1} style={styles.specValuePrimary}>
        {`${entry.currentVersion} → ${entry.targetVersion}`}
      </Text>
    </View>
  ) : entry.kind === 'updating' ? (
    <View style={styles.versionStatusRight}>
      <ActivityIndicator color={colors.textSecondary} size="small" />
      <Text numberOfLines={1} style={styles.specValue}>
        {t('devices.management.peerUpdate.updatingShort')}
      </Text>
    </View>
  ) : (
    <View style={styles.versionStatusRight} testID="deviceInformation.peerUpdate.unavailable">
      <Text numberOfLines={1} style={styles.specValue}>
        {`${appVersion} · ${t('devices.management.retry')}`}
      </Text>
    </View>
  );

  if (canTapRecheck || canTapUpdate) {
    return (
      <Pressable
        accessibilityLabel={
          canTapUpdate && entry?.kind === 'available'
            ? t('devices.management.peerUpdate.actionA11y', { version: entry.targetVersion })
            : t('devices.management.peerUpdate.recheckA11y')
        }
        accessibilityRole="button"
        onPress={canTapUpdate ? onRequestUpdate : onCheckAgain}
        style={({ pressed }) => [styles.specRow, pressed && mobileInteractionStyles.pressed]}
        testID="deviceInformation.field.appVersion"
      >
        <Text style={styles.specLabel}>{t('devices.management.fields.appVersion')}</Text>
        {statusContent}
      </Pressable>
    );
  }

  return (
    <View style={styles.specRow} testID="deviceInformation.field.appVersion">
      <Text style={styles.specLabel}>{t('devices.management.fields.appVersion')}</Text>
      {statusContent}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    flexOne: { flex: 1 },
    section: { gap: spacing.sm },
    sectionHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: spacing.xl,
      paddingHorizontal: spacing.xs,
    },
    sectionTitle: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
    },
    refreshPill: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    refreshLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    stateCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 56,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    unavailableCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 56,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    stateMessage: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    bentoGrid: {
      gap: spacing.md,
    },
    cpuCard: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.md,
      padding: spacing.lg,
    },
    cpuHeader: {
      alignItems: 'flex-start',
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
    },
    cpuIdentity: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    eyebrowRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    metricEyebrow: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
    },
    hardwareSublabel: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    cpuReading: {
      color: colors.textPrimary,
      flexShrink: 0,
      fontSize: typeScale.headline,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.headline,
    },
    meterTrackLg: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 6,
      overflow: 'hidden',
      width: '100%',
    },
    meterTrackSm: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 5,
      overflow: 'hidden',
      width: '100%',
    },
    meterFill: {
      borderRadius: radius.pill,
      height: '100%',
    },
    cpuFooter: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
    },
    tasksPill: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      flexShrink: 0,
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    tasksPillText: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    bentoRow: {
      flexDirection: 'row',
      gap: spacing.md,
    },
    halfCard: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flex: 1,
      gap: spacing.sm,
      minWidth: 0,
      padding: spacing.lg,
    },
    metricHeroLine: {
      alignItems: 'baseline',
      flexDirection: 'row',
      flexWrap: 'nowrap',
      gap: spacing.xs,
    },
    halfReading: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.title,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.title,
    },
    metricUnit: {
      color: colors.textTertiary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    cardCaption: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    updateBannerWrap: {
      gap: spacing.xs,
    },
    updateBannerCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      padding: spacing.lg,
    },
    updateBannerLead: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.md,
      minWidth: 0,
    },
    updateIconTile: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.control,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    updateCopy: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    updateTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    updateSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    bannerFootnote: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.xs,
    },
    standaloneFeedback: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.xs,
    },
    specRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 52,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    specLabel: {
      color: colors.textPrimary,
      flexShrink: 0,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    specValue: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.bodySmall,
      textAlign: 'right',
    },
    specValuePrimary: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
      textAlign: 'right',
    },
    versionStatusRight: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.xs,
      justifyContent: 'flex-end',
      minWidth: 0,
    },
  });
