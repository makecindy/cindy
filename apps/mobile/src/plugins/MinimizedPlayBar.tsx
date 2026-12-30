import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Gamepad2, X } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme } from '@/theme';

export function MinimizedPlayBar({ title, disabled, onResume, onClose, style }: {
  title: string;
  disabled: boolean;
  onResume(): void;
  onClose(): void;
  style?: StyleProp<ViewStyle>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return <View style={[styles.bar, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }, style]}
    testID="session.minimizedPlay">
    <Pressable accessibilityRole="button" accessibilityLabel={t('plugins.resumePlay', { title })}
      accessibilityState={{ disabled }} disabled={disabled} onPress={onResume}
      style={({ pressed }) => [styles.resume, (pressed || disabled) && styles.dimmed]}>
      <Gamepad2 size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
      <Text numberOfLines={1} style={[styles.label, { color: colors.textPrimary }]}>{t('plugins.resumePlay', { title })}</Text>
    </Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={t('plugins.endPlay')} onPress={onClose}
      style={({ pressed }) => [styles.close, pressed && styles.dimmed]}>
      <X size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
    </Pressable>
  </View>;
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', minHeight: 44, marginBottom: spacing.xs,
    borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth },
  resume: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44, minWidth: 0,
    paddingLeft: spacing.md },
  label: { flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  dimmed: { opacity: 0.6 },
});
