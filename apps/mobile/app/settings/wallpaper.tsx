import { Redirect, useLocalSearchParams } from 'expo-router';
import { Platform } from 'react-native';
import { WallpaperSettings } from '@/settings/WallpaperSettings';
import { isValidCompanionWallpaperKey, supportsAppWallpaper, supportsCompanionWallpaper } from '@/theme/wallpaper';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export default function WallpaperPage() {
  const params = useLocalSearchParams<{
    companionKey?: string | string[];
    companionName?: string | string[];
  }>();
  const rawKey = firstParam(params.companionKey);
  const companionKey = isValidCompanionWallpaperKey(rawKey) ? rawKey : null;
  const companionName = firstParam(params.companionName).trim() || undefined;
  return supportsAppWallpaper(Platform.OS) && (!companionKey || supportsCompanionWallpaper(Platform.OS))
    ? <WallpaperSettings companionKey={companionKey} companionName={companionName} />
    : <Redirect href={companionKey ? '/' : '/settings'} />;
}
