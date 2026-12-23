import { useCallback } from 'react';
import { Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { canBrowsePhotoLibraryDirectly } from './photoLibraryPolicy';
import { prefetchContextSheetMediaAssets } from './useContextSheetMediaAssets';

export function useRecentPhotosPrefetch(): void {
  useFocusEffect(useCallback(() => {
    if (!canBrowsePhotoLibraryDirectly(Platform.OS)) return;
    let active = getEffectiveAppState() === 'active';
    if (active) void prefetchContextSheetMediaAssets('recent');
    const subscription = subscribeAppForegroundState((state) => {
      const wasActive = active;
      active = state === 'active';
      if (active && !wasActive) void prefetchContextSheetMediaAssets('recent');
    });
    return () => subscription.remove();
  }, []));
}
