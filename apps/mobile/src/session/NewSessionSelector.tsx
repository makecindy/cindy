import type { ReactNode } from 'react';
import { Pressable, StyleSheet, View, type PressableProps } from 'react-native';
import { ChevronsUpDown, Laptop } from 'lucide-react-native';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { Text } from '@/components/AppText';
import { useWallpaperNavigationSurface } from '@/platform/chrome/useWallpaperNavigationSurface';
import { useTheme } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { useWallpaper } from '@/theme/wallpaper';

/** The press target spans the row; only its icon and label get a reading surface. */
export function NewSessionSelector({ label, icon, disclosure = true, ...props }: Omit<PressableProps, 'style' | 'children'> & {
  label: string; icon?: ReactNode; disclosure?: boolean;
}) {
  const { colors } = useTheme();
  const surface = useWallpaperNavigationSurface(useWallpaper());
  return <Pressable {...props} style={styles.row}>
    {({ pressed }) => <View style={[
      styles.contents, surface && styles.backing, surface,
      pressed && (surface ? { backgroundColor: colors.surfaceChip } : mobileInteractionStyles.pressed),
    ]}>
      {icon ?? <Laptop color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />}
      <Text style={[styles.label, { color: colors.textSecondary }]} numberOfLines={1}>{label}</Text>
      {disclosure && <ChevronsUpDown color={colors.borderStrong} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
    </View>}
  </Pressable>;
}

const styles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', minHeight: 42 },
  contents: {
    alignItems: 'center', flexDirection: 'row', flexShrink: 1, gap: spacing.md,
  },
  backing: { borderRadius: radius.control, marginLeft: -spacing.xs, padding: spacing.xs },
  label: {
    flexShrink: 1, fontSize: typeScale.body, fontWeight: fontWeight.regular,
    lineHeight: lineHeight.body, minWidth: 0,
  },
});
