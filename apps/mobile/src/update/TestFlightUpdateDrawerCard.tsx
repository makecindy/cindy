import { ChevronRight, Flame, X } from 'lucide-react-native';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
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
import type { TestFlightUpdateTarget } from './testFlightUpdate';
import {
  formatTestFlightTargetVersion,
  shouldShowTestFlightDrawerCard,
  testFlightUpdateStore,
  useTestFlightUpdateState,
} from './testFlightUpdateStore';

export function TestFlightUpdateDrawerCard({
  onOpen,
}: {
  onOpen?: (target: TestFlightUpdateTarget) => void;
}) {
  const state = useTestFlightUpdateState();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  if (!shouldShowTestFlightDrawerCard(state) || !state.available) {
    return null;
  }

  const target = state.available;
  const versionShort = target.formalVersion ?? target.buildNumber;
  const subtitle = state.nativeShellChanged
    ? t('update.testFlight.nativeUpdateSubtitle', { version: versionShort })
    : formatTestFlightTargetVersion(target);
  const openCard = () => onOpen?.(target);

  return (
    <View style={styles.card} testID="home.chromeDrawer.testFlightUpdate">
      <View style={styles.headerRow}>
        <Pressable
          accessibilityLabel={`${t('update.testFlight.drawerTitle')}, ${subtitle}`}
          accessibilityRole="button"
          onPress={openCard}
          style={({ pressed }) => [styles.titlePress, pressed && styles.pressed]}
          testID="home.chromeDrawer.testFlightUpdate.open"
        >
          <Flame
            color={colors.statusAccent}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
          <Text numberOfLines={1} style={styles.title}>
            {t('update.testFlight.drawerTitle')}
          </Text>
        </Pressable>
        <Pressable
          accessibilityLabel={t('update.testFlight.dismiss')}
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => testFlightUpdateStore.dismiss(target.buildNumber)}
          style={({ pressed }) => [styles.dismissButton, pressed && styles.pressed]}
          testID="home.chromeDrawer.testFlightUpdate.dismiss"
        >
          <X
            color={colors.textTertiary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </Pressable>
      </View>
      <Pressable
        accessibilityLabel={`${t('update.testFlight.viewAction')}, ${subtitle}`}
        accessibilityRole="button"
        onPress={openCard}
        style={({ pressed }) => [styles.metaRow, pressed && styles.pressed]}
        testID="home.chromeDrawer.testFlightUpdate.action"
      >
        <Text numberOfLines={1} style={styles.subtitle}>
          {subtitle}
        </Text>
        <View style={styles.actionRow}>
          <Text numberOfLines={1} style={styles.actionText}>
            {t('update.testFlight.viewAction')}
          </Text>
          <ChevronRight
            color={colors.textSecondary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </View>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderColor: colors.borderTranslucent,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
    },
    headerRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    titlePress: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.xs,
      minWidth: 0,
    },
    title: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
      minWidth: 0,
    },
    dismissButton: {
      alignItems: 'center',
      borderRadius: radius.pill,
      height: 24,
      justifyContent: 'center',
      width: 24,
    },
    metaRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
    },
    subtitle: {
      color: colors.textSecondary,
      flex: 1,
      fontSize: typeScale.caption,
      fontVariant: ['tabular-nums'],
      lineHeight: lineHeight.caption,
      minWidth: 0,
    },
    actionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 0,
      gap: 2,
    },
    actionText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    pressed: mobileInteractionStyles.pressed,
  });
