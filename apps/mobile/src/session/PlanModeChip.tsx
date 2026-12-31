import { ListTodo, X } from 'lucide-react-native';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { Text } from '@/components/AppText';
import { MOBILE_COMPOSER_CONTROL_SIZE } from '@/session/composerVoiceButtonAnchor';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export interface PlanModeChipProps {
  onExit: () => void;
  disabled?: boolean;
  testID?: string;
  icon?: ReactNode;
  label?: string;
  exitAccessibilityLabel?: string;
  onPress?: () => void;
}

export function PlanModeChip({ onExit, disabled, testID, icon, label, exitAccessibilityLabel, onPress }: PlanModeChipProps) {
  const styles = useThemedStyles(makeChipStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const body = (
    <>
      {icon ?? <ListTodo color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
      <Text style={styles.label}>{label ?? t('interaction.planMode.label')}</Text>
    </>
  );
  const exit = (
    <Pressable
      accessibilityLabel={exitAccessibilityLabel ?? t('interaction.planMode.exit')}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={{ top: 3, bottom: 3, left: 8, right: 8 }}
      onPress={onExit}
      style={({ pressed }) => [styles.close, pressed && styles.pressed]}
      testID={testID ? `${testID}.exit` : undefined}
    >
      <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.bold} />
    </Pressable>
  );
  if (!onPress) {
    return (
      <View style={styles.chip} testID={testID}>
        {body}
        {exit}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={disabled}
      hitSlop={{ top: 5, bottom: 5, left: 4, right: 0 }}
      onPress={onPress}
      style={styles.hitArea}
      testID={testID ? `${testID}.open` : undefined}
    >
      {({ pressed }) => (
        <View style={[styles.chip, pressed && styles.pressed]} testID={testID}>
          <View style={styles.body}>{body}</View>
          {exit}
        </View>
      )}
    </Pressable>
  );
}

function makeChipStyles(colors: ThemeColors) {
  return {
    chip: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row' as const,
      gap: spacing.xs,
      height: 28,
      paddingLeft: spacing.md,
      paddingRight: spacing.sm,
    },
    hitArea: {
      height: MOBILE_COMPOSER_CONTROL_SIZE,
      justifyContent: 'center' as const,
    },
    body: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.xs,
    },
    label: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    close: {
      alignItems: 'center' as const,
      height: 28,
      justifyContent: 'center' as const,
      marginHorizontal: -7,
      width: 28,
    },
    pressed: {
      opacity: 0.6,
    },
  };
}
