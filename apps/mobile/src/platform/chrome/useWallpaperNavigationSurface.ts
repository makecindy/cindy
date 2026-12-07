import { Platform } from 'react-native';
import { useTheme } from '@/theme';
import { wallpaperReadingSurface, type WallpaperChoice } from '@/theme/wallpaper';

export function useWallpaperNavigationSurface(choice?: WallpaperChoice) {
  const { colors, mode } = useTheme();
  return Platform.OS === 'android' && choice
    ? wallpaperReadingSurface(choice.selected, colors.surface, mode, choice.appearance)
    : undefined;
}
