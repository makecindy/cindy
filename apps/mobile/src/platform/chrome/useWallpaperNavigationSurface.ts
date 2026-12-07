import { Platform } from 'react-native';
import type { WallpaperChoice } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';

export function useWallpaperNavigationSurface(choice?: WallpaperChoice) {
  return useWallpaperReadingSurface(Platform.OS === 'android' ? choice : undefined);
}
