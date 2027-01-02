import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import {
  APP_ICONS,
  appIconAlternateName,
  appIconFromAlternateName,
  type AppIcon,
} from '@cindy/maker-shared';
import { republishShortcutCatalog } from '@/shortcuts/native';

interface NativeAppIconState {
  supported: boolean;
  current: string | null;
  available: string[];
  darkArtwork: boolean;
}

interface NativeAppIcon {
  getState(): Promise<NativeAppIconState>;
  setIcon(name: string | null): Promise<void>;
}

export interface AppIconState {
  icons: AppIcon[];
  current: AppIcon;
  darkArtwork: boolean;
}

function nativeAppIcon(): NativeAppIcon | null {
  try {
    return requireOptionalNativeModule<NativeAppIcon>('CindyAppIcon');
  } catch {
    return null;
  }
}

export function resolveAppIconState(native: NativeAppIconState): AppIconState | null {
  if (!native.supported) return null;
  const available = new Set(native.available);
  const icons = APP_ICONS.filter((icon) => {
    const name = appIconAlternateName(icon);
    return name === null || available.has(name);
  });
  if (icons.length < 2) return null;
  const current = appIconFromAlternateName(native.current);
  return {
    icons,
    current: icons.includes(current) ? current : icons[0],
    darkArtwork: native.darkArtwork,
  };
}

export async function readAppIconState(): Promise<AppIconState | null> {
  const native = nativeAppIcon();
  if (!native) return null;
  try {
    return resolveAppIconState(await native.getState());
  } catch {
    return null;
  }
}

export async function applyAppIcon(icon: AppIcon): Promise<void> {
  const native = nativeAppIcon();
  if (!native) throw new Error('App icons are not available in this build');
  await native.setIcon(appIconAlternateName(icon));
  if (Platform.OS === 'android') republishShortcutCatalog();
}
