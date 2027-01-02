import type { ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { ChevronUp, Sparkles } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { BlurBackdrop, FLOATING_CHROME_BLUR_INTENSITY } from '@/session/BlurBackdrop';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export function ComposerActivityPill({ label, live = false, tabularNums = false, onPress, accessibilityHint, children }: {
  label: string;
  live?: boolean;
  tabularNums?: boolean;
  onPress?: () => void;
  accessibilityHint?: string;
  children?: ReactNode;
}) {
  const styles = useThemedStyles(makeComposerActivityPillStyles);
  const { colors } = useTheme();
  const body = (
    <>
      <BlurBackdrop intensity={FLOATING_CHROME_BLUR_INTENSITY} overlayColor={composerActivityPillOverlayColor(colors)} style={styles.composerActivityPillBackdrop} />
      <Sparkles color={colors.statusAccent} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      <Text
        accessibilityLiveRegion={live ? 'polite' : 'none'}
        numberOfLines={1}
        style={tabularNums ? [styles.composerActivityStatusText, styles.tabularNums] : styles.composerActivityStatusText}
      >
        {label}
      </Text>
      {children}
      {onPress ? <ChevronUp color={colors.statusAccent} size={iconSize.sm} strokeWidth={iconStroke.regular} /> : null}
    </>
  );
  if (!onPress) {
    return (
      <View pointerEvents="none" style={[styles.composerActivityPill, styles.composerActivityPrimary]}>
        {body}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityRole="button"
      hitSlop={PILL_HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => [styles.composerActivityPill, styles.composerActivityPrimary, styles.composerActivityPillPressable, pressed && styles.composerActivityPillPressed]}
      testID="session.composerActivityPill"
    >
      {body}
    </Pressable>
  );
}

const PILL_HIT_SLOP = { top: 9, bottom: 9, left: 8, right: 8 } as const;

export function composerActivityPillOverlayColor(colors: ThemeColors): string {
  return Platform.OS === 'ios' ? 'transparent' : colors.surfaceTranslucent;
}

export const makeComposerActivityPillStyles = (colors: ThemeColors) => StyleSheet.create({
  composerActivityStatus: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: 44,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xs,
  },
  composerActivityPrimary: {
    alignItems: 'center',
    flexShrink: 1,
    flexDirection: 'row',
    gap: 6,
    marginRight: spacing.sm,
    minWidth: 0,
  },
  composerActivityPill: {
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  composerActivityPillPressable: { alignSelf: 'flex-start' },
  composerActivityPillPressed: { opacity: 0.7 },
  composerActivityPillBackdrop: {
    borderRadius: radius.pill,
    overflow: 'hidden',
  },
  composerActivityStatusText: {
    color: colors.statusAccent,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  tabularNums: { fontVariant: ['tabular-nums'] },
  composerActivityProgressText: {
    flexShrink: 0,
  },
});
