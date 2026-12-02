import { useCallback, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SettingsDrawerScope, SettingsSection } from '@/components/ui/settings-rows';
import { WallpaperPickerCard } from '@/components/settings/WallpaperSection';
import {
  useCompanionWallpaperSettings,
  usePreviewCompanionWallpaper,
} from '@/hooks/useWallpaperSettings';

/**
 * Per-buddy wallpaper settings inside the companion drawer.
 * Reuses the app's WallpaperPickerCard (built-in gallery, custom image/MP4,
 * static/dynamic motion, visibility and blur sliders) with a "Follow app" option.
 */
export function BotWallpaperSettings({ companionKey }: { companionKey: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  // Keep this buddy's wallpaper live across the window while editing, even when
  // opened from a group chat. Restores the route's wallpaper on unmount.
  usePreviewCompanionWallpaper(companionKey);
  const controller = useCompanionWallpaperSettings(companionKey);
  const { importWallpaper, removeWallpaper } = controller;

  const onImportWallpaper = useCallback(async () => {
    await importWallpaper();
  }, [importWallpaper]);

  const onRemoveWallpaper = useCallback(async () => {
    await removeWallpaper();
  }, [removeWallpaper]);

  const appWallpaperName = t(`settings.appearance.wallpaper.options.${controller.appWallpaperId}`);

  return (
    <SettingsDrawerScope>
      <div className="pt-2">
        <SettingsSection
          aria-label={t('bots.wallpaper.title')}
          description={t('bots.wallpaper.description')}
          action={
            <Button
              variant="secondary"
              size="sm"
              compact
              className="shrink-0"
              type="button"
              onClick={controller.followApp}
              disabled={busy || controller.isFollowingApp}
            >
              <RotateCcw size={14} aria-hidden />
              <span>{t('settings.appearance.wallpaper.reset')}</span>
            </Button>
          }
        >
          <WallpaperPickerCard
            controller={controller}
            onImportWallpaper={onImportWallpaper}
            onRemoveWallpaper={onRemoveWallpaper}
            ariaLabel={t('bots.wallpaper.aria')}
            idPrefix="bot-wallpaper"
            busy={busy}
            onBusyChange={setBusy}
            followAppOption={{
              selected: controller.isFollowingApp,
              appWallpaperId: controller.appWallpaperId,
              appCustomWallpaperUrl: controller.appCustomWallpaperUrl,
              label: t('bots.wallpaper.followApp'),
              hint: t('bots.wallpaper.followAppHint', { name: appWallpaperName }),
              onSelect: controller.followApp,
            }}
          />
        </SettingsSection>
      </div>
    </SettingsDrawerScope>
  );
}
