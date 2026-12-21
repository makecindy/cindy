import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { fontWeight, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

const HEIGHT = 38;
const HIT_SLOP = { top: 3, bottom: 3 } as const;
const STACKED = { flexBasis: 'auto', width: '100%' } as const;
const StackContext = createContext<{ stacked: boolean; onWrap(): void } | null>(null);

export function CompanionCardButton({ label, onPress, primary = false, destructive = false, busy = false, disabled = false, accessibilityLabel, testID, style }: {
  label: string;
  onPress(): void;
  primary?: boolean;
  destructive?: boolean;
  busy?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const stack = useContext(StackContext);
  const inactive = disabled || busy;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ disabled: inactive, busy: busy || undefined }} disabled={inactive} hitSlop={HIT_SLOP} onPress={onPress}
    style={({ pressed }) => [styles.button, primary ? styles.primary : styles.secondary, pressed && styles.pressed, disabled && styles.disabled, stack?.stacked && STACKED, style]}
    testID={testID}>
    {busy
      ? <ActivityIndicator size="small" color={primary ? colors.ctaText : destructive ? colors.destructive : colors.textSecondary} />
      : <Text onTextLayout={stack && !stack.stacked ? (event) => { if (event.nativeEvent.lines.length > 1) stack.onWrap(); } : undefined}
        style={[styles.label, primary && styles.labelPrimary, !primary && destructive && styles.labelDestructive]}>{label}</Text>}
  </Pressable>;
}

export function CompanionCardActions({ children, style, onStacked }: {
  children: ReactNode; style?: StyleProp<ViewStyle>; onStacked?(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const [stacked, setStacked] = useState(false);
  const stack = useMemo(() => ({ stacked, onWrap: () => { setStacked(true); onStacked?.(); } }), [stacked, onStacked]);
  return <StackContext.Provider value={stack}>
    <View style={[styles.actions, style, stacked && styles.actionsStacked]} testID={stacked ? 'companion.cardActions.stacked' : undefined}>{children}</View>
  </StackContext.Provider>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.md },
  actionsStacked: { width: '100%', flexWrap: 'wrap', gap: spacing.sm },
  button: { flex: 1, minHeight: HEIGHT, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md },
  primary: { backgroundColor: colors.cta },
  secondary: { backgroundColor: colors.surfaceChip },
  pressed: { opacity: 0.72 },
  disabled: { opacity: 0.45 },
  label: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium, textAlign: 'center' },
  labelPrimary: { color: colors.ctaText },
  labelDestructive: { color: colors.destructive },
});
