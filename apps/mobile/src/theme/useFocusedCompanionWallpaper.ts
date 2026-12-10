import { useCallback, useContext } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { CompanionWallpaperActionsContext, supportsCompanionWallpaper } from './wallpaper';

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
