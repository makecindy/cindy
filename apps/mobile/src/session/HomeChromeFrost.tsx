import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurBackdrop } from '@/session/BlurBackdrop';
import { useTheme } from '@/theme';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useWallpaper, type WallpaperScope } from '@/theme/wallpaper';

export function HomeChromeFrost({
  children,
  disabled = false,
  visible,
  scope,
}: {
  children: ReactNode;
  disabled?: boolean;
  visible: boolean;
  scope: WallpaperScope;
}) {
  const { colors } = useTheme();
  const wallpaper = useWallpaper(scope);
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const restingSurface = wallpaper.selected === 'none' ? { backgroundColor: colors.surface } : readingSurface;

  if (disabled) return children;

  return (
    <View>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        {visible ? (
          <BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />
        ) : restingSurface ? (
          <View style={[StyleSheet.absoluteFill, restingSurface]} />
        ) : null}
      </View>
      <View style={styles.body}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    zIndex: 1,
  },
});
