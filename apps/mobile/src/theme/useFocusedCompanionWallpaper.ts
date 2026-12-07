import { useCallback, useContext } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { CompanionWallpaperActionsContext, supportsCompanionWallpaper } from './wallpaper';

/**
 * Activate a buddy's independent wallpaper while this navigation screen is focused.
 * Stack-safe: each focused registration owns a unique token so leaving an older
 * screen never clears a newly focused buddy screen.
 */
export function useFocusedCompanionWallpaper(companionKey: string | null): void {
  const { pushActiveCompanion, removeActiveCompanion } = useContext(CompanionWallpaperActionsContext);
  useFocusEffect(
    useCallback(() => {
      if (!companionKey || !supportsCompanionWallpaper(Platform.OS)) return undefined;
      const token = Symbol(companionKey);
      pushActiveCompanion(token, companionKey);
      return () => {
        removeActiveCompanion(token);
      };
    }, [companionKey, pushActiveCompanion, removeActiveCompanion]),
  );
}
