import type { ThemeMode } from '@/theme/tokens';

export function nativeWallpaperHeader(readingSurface: { backgroundColor: string } | undefined, mode: ThemeMode) {
  const material = mode === 'dark' ? 'systemMaterialDark' : 'systemMaterialLight';
  return {
    headerTransparent: true,
    headerStyle: readingSurface ?? { backgroundColor: 'transparent' },
    headerBlurEffect: readingSurface ? material : undefined,
  } as const;
}
