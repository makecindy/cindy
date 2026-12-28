import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Waypoints, X } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import type { AgentNetUpgradePromptMode } from './agentNetUpgradePrompt';

export interface AgentNetUpgradeBannerProps {
  mode: Exclude<AgentNetUpgradePromptMode, 'hidden'>;
  variant: 'card' | 'bar';
  deviceName: string;
  canOpenSettings: boolean;
  onOpenSettings?: () => Promise<void>;
  onDismiss?: () => void;
  testIDPrefix?: string;
}

const BAR_ACTION_HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 } as const;
const DISMISS_HIT_SLOP = { top: 4, bottom: 4, left: 4, right: 4 } as const;

export function AgentNetUpgradeBanner({
  mode,
  variant,
  deviceName,
  canOpenSettings,
  onOpenSettings,
  onDismiss,
  testIDPrefix = 'agentNetUpgrade',
}: AgentNetUpgradeBannerProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [opening, setOpening] = useState(false);
  const [result, setResult] = useState<'opened' | 'failed' | null>(null);
  const latestRequest = useRef(0);
  const hasOpenAction = Boolean(canOpenSettings && onOpenSettings);

  useEffect(() => {
    setResult(null);
    setOpening(false);
  }, [deviceName, mode]);

  const handleOpen = useCallback(async () => {
    if (!onOpenSettings || opening) return;
    const request = ++latestRequest.current;
    setOpening(true);
    setResult(null);
    let outcome: 'opened' | 'failed';
    try {
      await onOpenSettings();
      outcome = 'opened';
    } catch {
      outcome = 'failed';
    }
    if (request !== latestRequest.current) return;
    setResult(outcome);
    setOpening(false);
  }, [onOpenSettings, opening]);

  const feedback = mode === 'enable' && result === 'failed'
    ? t('devices.management.agentNetUpgrade.openFailed')
    : result === 'opened' && hasOpenAction
      ? t('devices.management.agentNetUpgrade.openedOnComputer', { name: deviceName })
      : null;
  const title = mode === 'enable'
    ? t('devices.management.agentNetUpgrade.enableTitle')
    : t('devices.management.agentNetUpgrade.updateTitle');
  const description = mode === 'enable'
    ? t(
        hasOpenAction
          ? 'devices.management.agentNetUpgrade.enableDescription'
          : 'devices.management.agentNetUpgrade.enableManualDescription',
        { name: deviceName },
      )
    : t('devices.management.agentNetUpgrade.updateDescription', { name: deviceName });

  if (variant === 'bar') {
    return (
      <View
        accessibilityRole="summary"
        style={styles.barWrap}
        testID={`${testIDPrefix}.bar`}
      >
        <View style={styles.barLead}>
          <Waypoints color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <View style={styles.barCopy}>
            <Text numberOfLines={2} style={styles.barText}>
              {feedback ?? description}
            </Text>
          </View>
        </View>
        <View style={styles.barActions}>
          {hasOpenAction ? (
            <Pressable
              accessibilityRole="button"
              disabled={opening}
              hitSlop={BAR_ACTION_HIT_SLOP}
              onPress={() => void handleOpen()}
              style={({ pressed }) => [styles.barActionButton, pressed && styles.pressed]}
              testID={`${testIDPrefix}.openSettings`}
            >
              <Text style={styles.barActionText}>
                {opening
                  ? t('devices.management.agentNetUpgrade.opening')
                  : t('devices.management.agentNetUpgrade.openSettingsShort')}
              </Text>
            </Pressable>
          ) : null}
          {onDismiss ? (
            <Pressable
              accessibilityLabel={t('devices.management.agentNetUpgrade.dismiss')}
              accessibilityRole="button"
              hitSlop={DISMISS_HIT_SLOP}
              onPress={onDismiss}
              style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
              testID={`${testIDPrefix}.dismiss`}
            >
              <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={styles.cardWrap} testID={`${testIDPrefix}.card`}>
      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <View style={styles.iconTile}>
            <Waypoints color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </View>
          <View style={styles.cardCopy}>
            <Text style={styles.cardTitle}>{title}</Text>
            <Text style={styles.cardDescription}>{description}</Text>
          </View>
        </View>
        {hasOpenAction ? (
          <Pressable
            accessibilityRole="button"
            disabled={opening}
            onPress={() => void handleOpen()}
            style={({ pressed }) => [styles.cardActionButton, pressed && styles.pressed]}
            testID={`${testIDPrefix}.openSettings`}
          >
            <Text style={styles.cardActionText}>
              {opening
                ? t('devices.management.agentNetUpgrade.opening')
                : t('devices.management.agentNetUpgrade.openSettings')}
            </Text>
          </Pressable>
        ) : null}
        {feedback ? (
          <Text
            accessibilityLiveRegion="polite"
            style={styles.feedbackText}
            testID={`${testIDPrefix}.feedback`}
          >
            {feedback}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    pressed: {
      opacity: 0.72,
    },
    cardWrap: {
      marginBottom: spacing.md,
    },
    card: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: radius.container,
      padding: spacing.lg,
      gap: spacing.md,
    },
    cardHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.md,
    },
    iconTile: {
      width: 36,
      height: 36,
      borderRadius: radius.control,
      backgroundColor: colors.surfaceChip,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cardCopy: {
      flex: 1,
      gap: spacing.xs,
    },
    cardTitle: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    cardDescription: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    cardActionButton: {
      alignSelf: 'flex-start',
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    cardActionText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
      color: colors.ctaText,
    },
    feedbackText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    barWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.container,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: 1,
    },
    barLead: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    barCopy: {
      flex: 1,
    },
    barText: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    barActions: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    barActionButton: {
      minWidth: 44,
      minHeight: 28,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    barActionText: {
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      color: colors.textPrimary,
    },
    dismissButton: {
      width: 36,
      height: 36,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radius.pill,
    },
  });
}
