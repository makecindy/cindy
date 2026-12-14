import type { ComponentPropsWithRef } from 'react';
import { Pressable, type StyleProp, type ViewStyle } from 'react-native';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';

export function HomeReadingRow({ rowStyle, style, ...props }: ComponentPropsWithRef<typeof Pressable> & {
  rowStyle: StyleProp<ViewStyle>;
}) {
  const surface = useWallpaperReadingSurface(useWallpaper());
  return <Pressable {...props} style={state => [
    rowStyle, surface, typeof style === 'function' ? style(state) : style,
  ]} />;
}
