import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import {
  hasAvailableTestFlightUpdate,
  shouldShowTestFlightSettingsDot,
  useTestFlightUpdateState,
} from './testFlightUpdateStore';

export function TestFlightSettingsUpdateDot() {
  const state = useTestFlightUpdateState();
  const { colors } = useTheme();
  const { t } = useTranslation();

  if (!shouldShowTestFlightSettingsDot(state)) {
    return null;
  }

  return (
    <View
      accessibilityLabel={t('update.testFlight.updateAvailableBadge')}
      style={[dotStyles.dot, { backgroundColor: colors.statusAccent }]}
      testID="home.chromeDrawer.settingsUpdateDot"
    />
  );
}

export function TestFlightUpdateBadge() {
  const state = useTestFlightUpdateState();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  if (!hasAvailableTestFlightUpdate(state)) {
    return null;
  }

  return (
    <View style={styles.badge} testID="settings.about.updateBadge">
      <View style={[dotStyles.dot, { backgroundColor: colors.statusAccent }]} />
      <Text numberOfLines={1} style={styles.badgeText}>
        {t('update.testFlight.updateAvailableBadge')}
      </Text>
    </View>
  );
}

const dotStyles = StyleSheet.create({
  dot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
  },
});

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    badge: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      flexShrink: 0,
      gap: spacing.xs,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    badgeText: {
      color: colors.textPrimary,
      fontSize: typeScale.micro,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.micro,
    },
  });
