import type { ComponentType } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import {
  AlertCircle,
  CheckCircle2,
  Lock,
  Moon,
  Power,
  RotateCw,
} from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { MainWindowOptionButton, StatusDot } from '@/components/MobilePrimitives';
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

interface IconProps {
  color?: string;
  size?: number;
  strokeWidth?: number;
}

interface PowerActionTileItem {
  key: string;
  shortLabel: string;
  fullLabel: string;
  Icon: ComponentType<IconProps>;
  onPress(): void;
  testID: string;
}

export function DeviceRemoteControlBanner({
  summary,
  busy,
  feedback,
  feedbackTone = 'success',
  onDisconnect,
  embeddedInNativeSection = false,
}: {
  summary: string | null;
  busy: boolean;
  feedback: string | null;
  feedbackTone?: 'success' | 'error';
  onDisconnect(): void;
  embeddedInNativeSection?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  if (!summary && !feedback) return null;

  if (!summary && feedback) {
    return (
      <View style={styles.section}>
        <View
          style={[styles.feedbackCard, embeddedInNativeSection && styles.nativeEmbeddedCard]}
          testID="deviceInformation.control.feedback"
        >
          {feedbackTone === 'error' ? (
            <AlertCircle
              color={colors.destructive}
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
            />
          ) : (
            <CheckCircle2
              color={colors.statusReady}
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
            />
          )}
          <Text numberOfLines={3} style={styles.feedbackCardText}>
            {feedback}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.section}>
      <View style={[styles.controlCard, embeddedInNativeSection && styles.nativeEmbeddedCard]}>
        <View style={styles.controlIdentity} testID="deviceInformation.control.summary">
          <StatusDot tone="busy" />
          <Text numberOfLines={2} style={styles.controlSummaryText}>
            {summary}
          </Text>
        </View>
        <MainWindowOptionButton
          accessibilityLabel={t('devices.management.control.disconnectAll')}
          accessibilityState={{ busy }}
          density="compact"
          disabled={busy}
          label={t('devices.management.control.disconnectShort')}
          onPress={onDisconnect}
          testID="deviceInformation.control.disconnect"
        />
      </View>
      {feedback ? (
        <Text
          accessibilityLiveRegion="polite"
          style={styles.footnote}
          testID="deviceInformation.control.feedback"
        >
          {feedback}
        </Text>
      ) : null}
    </View>
  );
}

export function DevicePowerActionsCard({
  busy,
  disabled = false,
  feedback,
  onLockScreen,
  onSleep,
  onRestart,
  onShutdown,
  wake,
  title,
  showHeader = false,
  embeddedInNativeSection = false,
}: {
  busy: boolean;
  disabled?: boolean;
  feedback: string | null;
  onLockScreen?: (() => void) | null;
  onSleep?: (() => void) | null;
  onRestart?: (() => void) | null;
  onShutdown?: (() => void) | null;
  wake?: {
    waiting: boolean;
    waking: boolean;
    onTrigger(): void;
  } | null;
  title?: string;
  showHeader?: boolean;
  embeddedInNativeSection?: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const actions: PowerActionTileItem[] = [];
  if (onLockScreen) {
    actions.push({
      key: 'lock',
      shortLabel: t('devices.management.control.lockShort'),
      fullLabel: t('devices.management.control.lockButton'),
      Icon: Lock,
      onPress: onLockScreen,
      testID: 'deviceInformation.control.lockScreen',
    });
  }
  if (onSleep) {
    actions.push({
      key: 'sleep',
      shortLabel: t('devices.management.wol.sleepShort'),
      fullLabel: t('devices.management.wol.sleepButton'),
      Icon: Moon,
      onPress: onSleep,
      testID: 'deviceInformation.wol.sleep',
    });
  }
  if (onRestart) {
    actions.push({
      key: 'restart',
      shortLabel: t('devices.management.wol.restartShort'),
      fullLabel: t('devices.management.wol.restartButton'),
      Icon: RotateCw,
      onPress: onRestart,
      testID: 'deviceInformation.wol.restart',
    });
  }
  if (onShutdown) {
    actions.push({
      key: 'shutdown',
      shortLabel: t('devices.management.wol.shutdownShort'),
      fullLabel: t('devices.management.wol.shutdownButton'),
      Icon: Power,
      onPress: onShutdown,
      testID: 'deviceInformation.wol.shutdown',
    });
  }

  if (!wake && actions.length === 0 && !feedback) return null;

  const isDisabled = disabled || busy;

  return (
    <View style={styles.section}>
      {showHeader ? (
        <View style={styles.sectionHeader}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {title ?? t('devices.management.wol.powerSectionTitle')}
          </Text>
        </View>
      ) : null}

      {wake ? (
        wake.waiting || wake.waking ? (
          <View
            style={[styles.singleActionCard, embeddedInNativeSection && styles.nativeEmbeddedCard]}
            testID="deviceInformation.wol.waiting"
          >
            <View style={styles.singleActionIcon}>
              <ActivityIndicator color={colors.textSecondary} size="small" />
            </View>
            <Text numberOfLines={1} style={styles.singleActionLabel}>
              {wake.waking
                ? t('devices.management.wol.wakingShort')
                : t('devices.management.wol.waitingShort')}
            </Text>
          </View>
        ) : (
          <Pressable
            accessibilityLabel={t('devices.management.wol.wakeButton')}
            accessibilityRole="button"
            accessibilityState={{ busy, disabled: isDisabled }}
            disabled={isDisabled}
            onPress={wake.onTrigger}
            style={({ pressed }) => [
              styles.singleActionCard,
              embeddedInNativeSection && styles.nativeEmbeddedCard,
              pressed && mobileInteractionStyles.pressed,
              isDisabled && styles.disabledItem,
            ]}
            testID="deviceInformation.wol.wake"
          >
            <View style={styles.singleActionIcon}>
              <Power
                color={colors.textPrimary}
                size={iconSize.md}
                strokeWidth={iconStroke.thin}
              />
            </View>
            <Text numberOfLines={1} style={styles.singleActionLabel}>
              {t('devices.management.wol.wakeButton')}
            </Text>
          </Pressable>
        )
      ) : null}

      {actions.length === 1 ? (
        (() => {
          const only = actions[0]!;
          const IconComponent = only.Icon;
          return (
            <Pressable
              accessibilityLabel={only.fullLabel}
              accessibilityRole="button"
              accessibilityState={{ busy, disabled: isDisabled }}
              disabled={isDisabled}
              onPress={only.onPress}
              style={({ pressed }) => [
                styles.singleActionCard,
                embeddedInNativeSection && styles.nativeEmbeddedCard,
                pressed && mobileInteractionStyles.pressed,
                isDisabled && styles.disabledItem,
              ]}
              testID={only.testID}
            >
              <View style={styles.singleActionIcon}>
                <IconComponent
                  color={colors.textPrimary}
                  size={iconSize.md}
                  strokeWidth={iconStroke.thin}
                />
              </View>
              <Text numberOfLines={1} style={styles.singleActionLabel}>
                {only.fullLabel}
              </Text>
            </Pressable>
          );
        })()
      ) : actions.length > 1 ? (
        <View style={[styles.segmentedCard, embeddedInNativeSection && styles.nativeEmbeddedCard]}>
          {actions.map(({ key, shortLabel, fullLabel, Icon, onPress, testID }, index) => (
            <View key={key} style={styles.segmentSlot}>
              {index > 0 ? <View style={styles.segmentDivider} accessible={false} /> : null}
              <Pressable
                accessibilityLabel={fullLabel}
                accessibilityRole="button"
                accessibilityState={{ busy, disabled: isDisabled }}
                disabled={isDisabled}
                onPress={onPress}
                style={({ pressed }) => [
                  styles.segmentButton,
                  pressed && mobileInteractionStyles.pressed,
                  isDisabled && styles.disabledItem,
                ]}
                testID={testID}
              >
                <View style={styles.tileIconWrap}>
                  <Icon
                    color={colors.textPrimary}
                    size={iconSize.lg}
                    strokeWidth={iconStroke.thin}
                  />
                </View>
                <Text
                  adjustsFontSizeToFit
                  minimumFontScale={0.82}
                  numberOfLines={1}
                  style={styles.tileLabel}
                >
                  {shortLabel}
                </Text>
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      {feedback ? (
        <Text
          accessibilityLiveRegion="polite"
          style={styles.footnote}
          testID="deviceInformation.power.feedback"
        >
          {feedback}
        </Text>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    section: {
      gap: spacing.sm,
    },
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
    controlCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 52,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    controlIdentity: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.sm,
      minWidth: 0,
    },
    controlSummaryText: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    feedbackCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    feedbackCardText: {
      color: colors.textSecondary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    singleActionCard: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 52,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    singleActionIcon: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.control,
      height: 30,
      justifyContent: 'center',
      width: 30,
    },
    singleActionLabel: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    segmentedCard: {
      alignItems: 'stretch',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      overflow: 'hidden',
    },
    segmentSlot: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
    },
    segmentDivider: {
      backgroundColor: colors.border,
      height: 32,
      width: StyleSheet.hairlineWidth,
    },
    segmentButton: {
      alignItems: 'center',
      flex: 1,
      gap: spacing.xs + 2,
      justifyContent: 'center',
      minHeight: 74,
      paddingHorizontal: spacing.xs,
      paddingVertical: spacing.md,
    },
    tileIconWrap: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.control,
      height: 32,
      justifyContent: 'center',
      width: 32,
    },
    tileLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
      textAlign: 'center',
    },
    footnote: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.xs,
    },
    disabledItem: {
      opacity: 0.5,
    },
    nativeEmbeddedCard: {
      borderRadius: 0,
      borderWidth: 0,
    },
  });
