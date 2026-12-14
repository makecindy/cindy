import { startTransition, useOptimistic, useState } from 'react';
import { defaultWallpaperAppearance, type WallpaperAppearance, type WallpaperContextValue } from '@/theme/wallpaper';

export function useWallpaperAdjustment(controller: Pick<WallpaperContextValue, 'appearance' | 'setAppearance'>, onSaveFailed: () => void) {
  const [draft, setDraft] = useState<Partial<WallpaperAppearance> | null>(null);
  const [pending, previewCommit] = useOptimistic(
    controller.appearance ?? defaultWallpaperAppearance,
    (current, change: Partial<WallpaperAppearance>) => ({ ...current, ...change }),
  );
  function adjust(change: Partial<WallpaperAppearance>) {
    startTransition(async () => {
      previewCommit(change);
      try {
        await controller.setAppearance(change);
      } catch {
        onSaveFailed();
      }
    });
  }
  return { appearance: { ...pending, ...draft }, setDraft, adjust };
}
