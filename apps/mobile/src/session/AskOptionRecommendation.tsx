import { StyleSheet, View, type TextProps } from 'react-native';
import { Sparkles } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

const makeAskOptionRecommendationStyles = (colors: ThemeColors) => StyleSheet.create({
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  title: { flex: 1, minWidth: 0 },
  badge: {
    backgroundColor: colors.surfaceChip,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    gap: 3,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  badgeText: { color: colors.textSecondary, fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium },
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
  const { t } = useTranslation();
  if (!recommended) return <Text selectable={selectable} style={style}>{displayLabel}</Text>;
  return (
    <View style={styles.titleRow}>
      <Text selectable={selectable} style={[style, styles.title]}>{displayLabel}</Text>
      <View style={styles.badge} accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Sparkles color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
        <Text style={styles.badgeText}>{t('interaction.panel.recommended')}</Text>
      </View>
    </View>
  );
}
