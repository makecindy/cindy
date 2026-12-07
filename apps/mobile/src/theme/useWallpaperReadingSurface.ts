import { useMemo } from 'react';
import { useTheme } from '@/theme';
import { wallpaperReadingSurface, type WallpaperChoice } from './wallpaper';

/** Custom foreground content can sit over artwork on either platform. */
export function useWallpaperReadingSurface(choice?: WallpaperChoice) {
  const { colors, mode } = useTheme();
  const selected = choice?.selected ?? 'none';
  const appearance = choice?.appearance;
  return useMemo(() => wallpaperReadingSurface(selected, colors.surface, mode, appearance),
    [selected, colors.surface, mode, appearance]);
}
