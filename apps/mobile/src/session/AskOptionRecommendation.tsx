import { StyleSheet, View, type TextProps } from 'react-native';
import { Sparkles } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { iconSize, iconStroke, radius, spacing, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export const makeAskOptionRecommendationStyles = (colors: ThemeColors) => StyleSheet.create({
  surface: {
    backgroundColor: `${colors.statusAwaiting}14`,
    borderLeftColor: colors.statusAwaiting,
    borderLeftWidth: 2,
  },
  selected: { backgroundColor: `${colors.statusAwaiting}2e` },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  title: { flex: 1, minWidth: 0 },
  badge: {
    backgroundColor: `${colors.statusAwaiting}26`,
    borderRadius: radius.pill,
    padding: spacing.xs,
  },
});

/** Only the title shares a row with the badge. Descriptions keep the full copy width. */
export function AskOptionTitle({ displayLabel, recommended, style, selectable }: {
  displayLabel: string;
  recommended: boolean;
  style: TextProps['style'];
  selectable?: boolean;
}) {
  const styles = useThemedStyles(makeAskOptionRecommendationStyles);
  const { colors } = useTheme();
  if (!recommended) return <Text selectable={selectable} style={style}>{displayLabel}</Text>;
  return (
    <View style={styles.titleRow}>
      <Text selectable={selectable} style={[style, styles.title]}>{displayLabel}</Text>
      <View style={styles.badge} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Sparkles color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      </View>
    </View>
  );
}
