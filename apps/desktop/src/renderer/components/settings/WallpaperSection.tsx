import { WallpaperPlaylistCard } from './WallpaperPlaylistCard';
import { appearanceSettings } from './AppearanceSection.settings-search';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useTranslation } from 'react-i18next';
import { RotateCcw, ImagePlus, Film, Layers } from 'lucide-react';
import { useEffect, useCallback, useId, useRef, useState } from 'react';
import { extractIpcError } from '@/utils/ipcError';
import { downloadPercentLabel } from '@/components/ui/download-meter';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import {
  useWallpaperSettings,
  type WallpaperSettingsContextValue,
} from '@/hooks/useWallpaperSettings';
import {
  getBuiltinWallpaperPreview,
  hasBuiltinParallaxWallpaper,
  isCdnWallpaper,
  isSceneWallpaper,
} from '@/lib/wallpaper';
import {
  APPEARANCE_LIMITS,
  DEFAULT_APPEARANCE_SETTINGS,
  isCustomWallpaperParallax,
  isCustomWallpaperVideo,
  normalizeCustomWallpaperUrl,
  RETIRED_WALLPAPER_IDS,
  SELECTABLE_WALLPAPER_IDS,
  type WallpaperId,
  type WallpaperMotion,
} from '@/../shared/appearanceSettings';
import {
  SETTINGS_HINT,
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';

const FOLLOW_APP_TILE_ID = 'follow-app' as const;
type PickerTileId = typeof FOLLOW_APP_TILE_ID | WallpaperId;

export interface WallpaperFollowAppOption {
  selected: boolean;
  appWallpaperId: WallpaperId;
  appCustomWallpaperUrl?: string;
  label: string;
  hint: string;
  onSelect: () => void;
}

export interface WallpaperPickerCardProps {
  controller: WallpaperSettingsContextValue;
  onImportWallpaper: () => Promise<void>;
  onRemoveWallpaper: () => Promise<void>;
  ariaLabel: string;
  followAppOption?: WallpaperFollowAppOption;
  idPrefix?: string;
  busy?: boolean;
  onBusyChange?: (busy: boolean) => void;
}

export function WallpaperPickerCard({
  controller,
  onImportWallpaper,
  onRemoveWallpaper,
  ariaLabel,
  followAppOption,
  idPrefix = 'wallpaper',
  busy: externalBusy,
  onBusyChange,
}: WallpaperPickerCardProps) {
  const { t } = useTranslation();
  const [internalBusy, setInternalBusy] = useState(false);
  const busy = externalBusy ?? internalBusy;
  const setBusy = useCallback(
    (next: boolean) => {
      setInternalBusy(next);
      onBusyChange?.(next);
    },
    [onBusyChange],
  );
  const [error, setError] = useState('');
  const feedbackId = useId();
  const buttons = useRef(new Map<PickerTileId, HTMLButtonElement>());
  const [focusedTileId, setFocusedTileId] = useState<PickerTileId | null>(null);
  const {
    wallpaperId,
    wallpaperBlur,
    lastBlur,
    visibility,
    wallpaperMotion,
    parallaxIntensity,
    customWallpaperUrl,
    playbackFailed,
    downloadPending,
    downloadFailed,
    downloadProgress,
    downloadRetryReason,
    retryDownload,
    setWallpaper,
    setVisibility,
    previewVisibility,
    setBlur,
    previewBlur,
    setParallaxIntensity,
    previewParallaxIntensity,
    setMotion,
  } = controller;

  const isFollowingApp = Boolean(followAppOption?.selected);
  const playlistActive = controller.singleWallpaperUrlDuringPlaylist !== undefined;
  const pickerUrl = controller.singleWallpaperUrlDuringPlaylist ?? customWallpaperUrl;
  const activeTileId = isFollowingApp ? FOLLOW_APP_TILE_ID : playlistActive ? null : wallpaperId;

  const retiredInUse = !isFollowingApp
    ? RETIRED_WALLPAPER_IDS.find((id) => id === wallpaperId)
    : undefined;
  const baseIds: readonly WallpaperId[] = retiredInUse
    ? [SELECTABLE_WALLPAPER_IDS[0], retiredInUse, ...SELECTABLE_WALLPAPER_IDS.slice(1)]
    : SELECTABLE_WALLPAPER_IDS;
  const pickerIds: readonly PickerTileId[] = followAppOption
    ? [FOLLOW_APP_TILE_ID, ...baseIds]
    : baseIds;

  const cancelBlurPreview = useCallback(() => {
    queueMicrotask(() => previewBlur(null));
  }, [previewBlur]);
  const cancelVisibilityPreview = useCallback(() => {
    queueMicrotask(() => previewVisibility(null));
  }, [previewVisibility]);
  const cancelParallaxIntensityPreview = useCallback(() => {
    queueMicrotask(() => previewParallaxIntensity(null));
  }, [previewParallaxIntensity]);
  useEffect(() => {
    const cancelPreviews = () => {
      cancelBlurPreview();
      cancelVisibilityPreview();
      cancelParallaxIntensityPreview();
    };
    window.addEventListener('blur', cancelPreviews);
    return () => {
      window.removeEventListener('blur', cancelPreviews);
      previewBlur(null);
      previewVisibility(null);
      previewParallaxIntensity(null);
    };
  }, [
    cancelBlurPreview,
    cancelVisibilityPreview,
    cancelParallaxIntensityPreview,
    previewBlur,
    previewVisibility,
    previewParallaxIntensity,
  ]);
  useEffect(() => {
    if (visibility === 0) {
      previewBlur(null);
      previewParallaxIntensity(null);
    }
  }, [visibility, previewBlur, previewParallaxIntensity]);

  const desktopBlurSwitch =
    !isFollowingApp && wallpaperId === 'none' && window.electronAPI?.platform === 'win32';
  const supportsVideo =
    isSceneWallpaper(wallpaperId) ||
    (wallpaperId === 'custom' && isCustomWallpaperVideo(customWallpaperUrl));
  const supportsParallax =
    (wallpaperId !== 'none' &&
      wallpaperId !== 'custom' &&
      hasBuiltinParallaxWallpaper(wallpaperId)) ||
    (wallpaperId === 'custom' && isCustomWallpaperParallax(customWallpaperUrl));
  const motionOptions: ReadonlyArray<{ value: WallpaperMotion; label: string }> = [
    { value: 'static', label: t('settings.appearance.wallpaper.motionStatic') },
    ...(supportsParallax
      ? [{ value: 'parallax' as const, label: t('settings.appearance.wallpaper.motionParallax') }]
      : []),
    ...(supportsVideo
      ? [{ value: 'dynamic' as const, label: t('settings.appearance.wallpaper.motionDynamic') }]
      : []),
  ];
  const activeMotion: WallpaperMotion =
    wallpaperMotion === 'parallax'
      ? supportsParallax
        ? 'parallax'
        : 'static'
      : wallpaperMotion === 'dynamic'
        ? supportsVideo
          ? 'dynamic'
          : supportsParallax
            ? 'parallax'
            : 'static'
        : 'static';
  const parallaxSelected = supportsParallax && activeMotion === 'parallax';
  const customFallbackUrl = normalizeCustomWallpaperUrl(controller.customWallpaperFallbackUrl);
  const appCustomVideo = isCustomWallpaperVideo(followAppOption?.appCustomWallpaperUrl);
  const appCustomParallax = isCustomWallpaperParallax(followAppOption?.appCustomWallpaperUrl);
  const downloading = !isFollowingApp && isCdnWallpaper(wallpaperId) && downloadPending;
  const retryable = !isFollowingApp && isCdnWallpaper(wallpaperId) && downloadFailed && !downloadPending;
  const entryId = focusedTileId ?? (retryable ? wallpaperId : activeTileId) ?? pickerIds[0];
  const progressRatio = Number.isFinite(downloadProgress)
    ? Math.min(1, Math.max(0, downloadProgress))
    : 0;
  const progressPercent = downloadPercentLabel(downloadProgress * 100) ?? 0;

  const chooseWallpaper = async () => {
    setBusy(true);
    setError('');
    try {
      await onImportWallpaper();
    } catch (err) {
      setError(
        t(
          extractIpcError(err)?.code === 'INVALID_PARAMS'
            ? 'settings.appearance.wallpaper.customInvalid'
            : 'settings.appearance.wallpaper.customFailed',
        ),
      );
    } finally {
      setBusy(false);
    }
  };

  const removeWallpaper = async () => {
    setBusy(true);
    setError('');
    try {
      await onRemoveWallpaper();
    } catch {
      setError(t('settings.appearance.wallpaper.customFailed'));
    } finally {
      setBusy(false);
    }
  };

  const visibilityHintId = `${idPrefix}-visibility-hint`;
  const blurHintId = `${idPrefix}-blur-hint`;
  const parallaxIntensityHintId = `${idPrefix}-parallax-intensity-hint`;

  return (
    <SettingsCard>
      <SettingsBlock className="flex flex-col gap-4">
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2"
          role="radiogroup"
          aria-label={ariaLabel}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTileId(null);
          }}
        >
          {pickerIds.map((id, index) => {
            const currentAsset = !isFollowingApp && wallpaperId === id;
            const selected = activeTileId === id;
            const isFollowTile = id === FOLLOW_APP_TILE_ID;
            const label = isFollowTile
              ? followAppOption!.label
              : t('settings.appearance.wallpaper.options.' + id);
            const background = isFollowTile
              ? followAppOption!.appWallpaperId === 'custom' &&
                followAppOption!.appCustomWallpaperUrl &&
                !appCustomVideo &&
                !appCustomParallax
                ? `url("${followAppOption!.appCustomWallpaperUrl}")`
                : getBuiltinWallpaperPreview(followAppOption!.appWallpaperId)
              : id === 'custom' && pickerUrl
                ? isCustomWallpaperParallax(pickerUrl)
                  ? customFallbackUrl
                    ? `url("${customFallbackUrl}")`
                    : undefined
                  : !isCustomWallpaperVideo(pickerUrl)
                    ? `url("${pickerUrl}")`
                    : undefined
                : getBuiltinWallpaperPreview(id);
            return (
              <Tip
                key={id}
                text={
                  currentAsset && retryable
                    ? `${label} · ${t('settings.appearance.wallpaper.downloadFailed')} · ${t('settings.appearance.wallpaper.retryDownload')}`
                    : label
                }
              >
                <button
                  data-setting-id={appearanceSettings.wallpaperTitle.id}
                  ref={(button) => {
                    if (button) buttons.current.set(id, button);
                    else buttons.current.delete(id);
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={label}
                  aria-busy={currentAsset && downloading ? true : undefined}
                  aria-describedby={
                    currentAsset && (downloading || retryable) ? feedbackId : undefined
                  }
                  disabled={busy}
                  tabIndex={!busy && id === entryId ? 0 : -1}
                  onFocus={() => setFocusedTileId(id)}
                  onKeyDown={(event) => {
                    if (busy || event.altKey || event.ctrlKey || event.metaKey) return;
                    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
                    let next: number;
                    switch (event.key) {
                      case 'ArrowRight':
                        next = index + (rtl ? -1 : 1);
                        break;
                      case 'ArrowLeft':
                        next = index + (rtl ? 1 : -1);
                        break;
                      case 'ArrowDown':
                        next = index + 1;
                        break;
                      case 'ArrowUp':
                        next = index - 1;
                        break;
                      case 'Home':
                        next = 0;
                        break;
                      case 'End':
                        next = pickerIds.length - 1;
                        break;
                      default:
                        return;
                    }
                    event.preventDefault();
                    const count = pickerIds.length;
                    const target = pickerIds[(next + count) % count];
                    buttons.current.get(target)?.focus();
                    if (target === FOLLOW_APP_TILE_ID) {
                      if (!isFollowingApp) followAppOption?.onSelect();
                    } else if (
                      target !== activeTileId &&
                      !(target === wallpaperId && retryable) &&
                      (target !== 'custom' || pickerUrl)
                    ) {
                      setWallpaper(target);
                    }
                  }}
                  onClick={() => {
                    if (isFollowTile) followAppOption?.onSelect();
                    else if (currentAsset && retryable) retryDownload();
                    else if (id === 'custom' && !pickerUrl) void chooseWallpaper();
                    else setWallpaper(id);
                  }}
                  className={cn(
                    'flex min-w-0 flex-col gap-1 rounded-xl text-left transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--settings-theme-icon-active)]',
                  )}
                >
                  <span
                    className={cn(
                      'relative aspect-video w-full overflow-hidden rounded-xl border bg-[var(--settings-input-bg)]',
                      selected
                        ? 'border-2 border-[var(--settings-theme-preview-border-active)]'
                        : 'border-[var(--settings-theme-preview-border)]',
                    )}
                    style={{
                      backgroundImage: background,
                      backgroundPosition: 'center',
                      backgroundRepeat: 'no-repeat',
                      backgroundSize: 'cover',
                    }}
                  >
                    {currentAsset && downloading && (
                      <span
                        aria-hidden="true"
                        data-wallpaper-progress="true"
                        className="pointer-events-none absolute inset-x-1.5 bottom-1.5 h-[3px] overflow-hidden rounded-full bg-[var(--surface-chip)]"
                      >
                        <span
                          className="absolute inset-0 origin-left bg-[var(--text-primary)] transition-transform duration-[var(--motion-base)] ease-linear motion-reduce:transition-none"
                          style={{ transform: `scaleX(${progressRatio})` }}
                        />
                      </span>
                    )}
                    {currentAsset && retryable && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 flex items-center justify-center"
                      >
                        <span className="flex size-7 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]">
                          <RotateCcw size={14} />
                        </span>
                      </span>
                    )}
                    {isFollowTile && followAppOption!.appWallpaperId === 'custom' && appCustomVideo ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <Film size={22} aria-hidden="true" />
                      </span>
                    ) : null}
                    {isFollowTile && followAppOption!.appWallpaperId === 'custom' && appCustomParallax ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <Layers size={22} aria-hidden="true" />
                      </span>
                    ) : null}
                    {isFollowTile && followAppOption!.appWallpaperId === 'none' ? (
                      <span className="absolute inset-0 flex items-center justify-center px-1.5 text-center text-12 text-[var(--settings-section-sublabel)]">
                        {followAppOption!.label}
                      </span>
                    ) : null}
                    {id === 'custom' && isCustomWallpaperVideo(pickerUrl) ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <Film size={22} aria-hidden="true" />
                      </span>
                    ) : null}
                    {id === 'custom' && isCustomWallpaperParallax(pickerUrl) && !customFallbackUrl ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <Layers size={22} aria-hidden="true" />
                      </span>
                    ) : null}
                    {id === 'custom' && !pickerUrl ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <ImagePlus size={22} aria-hidden="true" />
                      </span>
                    ) : null}
                    {id === 'none' ? (
                      <span className="absolute inset-0 flex items-center justify-center text-12 text-[var(--settings-section-sublabel)]">
                        {t('settings.appearance.wallpaper.nonePreview')}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={cn(
                      'truncate text-12 font-medium',
                      selected
                        ? 'text-[var(--settings-theme-label-active)]'
                        : 'text-[var(--settings-theme-label)]',
                    )}
                  >
                    {label}
                  </span>
                </button>
              </Tip>
            );
          })}
        </div>

        {downloading && (
          <div
            id={feedbackId}
            role="progressbar"
            aria-label={t('settings.appearance.wallpaper.downloading')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progressPercent}
            aria-valuetext={
              downloadRetryReason ? t(`downloadProgress.retry.${downloadRetryReason}`) : undefined
            }
            className="sr-only"
          >
            {t('settings.appearance.wallpaper.downloading')}
          </div>
        )}
        {retryable && (
          <p id={feedbackId} role="status" className="sr-only">
            {t('settings.appearance.wallpaper.downloadFailed')} ·{' '}
            {t('settings.appearance.wallpaper.retryDownload')}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button
            data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
            variant="secondary"
            type="button"
            disabled={busy}
            onClick={() => void chooseWallpaper()}
          >
            <ImagePlus size={14} aria-hidden="true" />
            {t(
              `settings.appearance.wallpaper.${busy ? 'customBusy' : pickerUrl ? 'customReplace' : 'customChoose'}`,
            )}
          </Button>
          {pickerUrl && (
            <Button
              data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
              variant="secondary"
              tone="danger"
              type="button"
              disabled={busy}
              onClick={() => void removeWallpaper()}
            >
              {t('settings.appearance.wallpaper.customRemove')}
            </Button>
          )}
          <p className="text-12 text-[var(--text-secondary)]">
            {t(appearanceSettings.wallpaperCustomChoose.descriptionKey)}
          </p>
        </div>
        {(error || (!isFollowingApp && wallpaperId === 'custom' && playbackFailed)) && (
          <ErrorNotice
            role="alert"
            message={error || t('settings.appearance.wallpaper.customPlaybackFailed')}
          />
        )}
      </SettingsBlock>

      {isFollowingApp && followAppOption ? (
        <SettingsBlock>
          <p className={SETTINGS_HINT}>{followAppOption.hint}</p>
        </SettingsBlock>
      ) : (
        <>
          {(supportsVideo || supportsParallax) && (
            <SettingsRow
              title={t('settings.appearance.wallpaper.motionLabel')}
              hint={t('settings.appearance.wallpaper.motionHint')}
              trailing={
                <SegmentedControl
                  data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
                  aria-label={t('settings.appearance.wallpaper.motionLabel')}
                  value={activeMotion}
                  onValueChange={setMotion}
                  options={motionOptions}
                />
              }
            />
          )}

          {parallaxSelected && (
            <SettingsBlock className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <span className="shrink-0 text-12 text-[var(--settings-section-sublabel)]">
                  {t('settings.appearance.wallpaper.parallaxIntensityLabel')}
                </span>
                <Slider
                  data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
                  min={APPEARANCE_LIMITS.wallpaperParallaxIntensity.min}
                  max={APPEARANCE_LIMITS.wallpaperParallaxIntensity.max}
                  step={APPEARANCE_LIMITS.wallpaperParallaxIntensity.step}
                  value={[parallaxIntensity]}
                  disabled={visibility === 0}
                  onValueChange={([value]) => {
                    if (typeof value === 'number') previewParallaxIntensity(value);
                  }}
                  onValueCommit={([value]) => {
                    if (typeof value === 'number') setParallaxIntensity(value);
                  }}
                  onPointerCancel={cancelParallaxIntensityPreview}
                  onLostPointerCapture={cancelParallaxIntensityPreview}
                  aria-label={t('settings.appearance.wallpaper.parallaxIntensityLabel')}
                  aria-describedby={parallaxIntensityHintId}
                />
                <span className="w-10 shrink-0 text-right text-12 tabular-nums text-[var(--settings-section-sublabel)]">
                  {Math.round(parallaxIntensity * 100)}%
                </span>
              </div>
              <p id={parallaxIntensityHintId} className={SETTINGS_HINT}>
                {t('settings.appearance.wallpaper.parallaxIntensityHint')}
              </p>
            </SettingsBlock>
          )}

          <SettingsBlock className="flex flex-col gap-3">
            <div className="flex items-center gap-3">
              <span className="shrink-0 text-12 text-[var(--settings-section-sublabel)]">
                {t(
                  wallpaperId === 'none'
                    ? 'settings.appearance.wallpaper.desktopVisibilityLabel'
                    : 'settings.appearance.wallpaper.visibilityLabel',
                )}
              </span>
              <Slider
                data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
                min={APPEARANCE_LIMITS.wallpaperVisibility.min}
                max={APPEARANCE_LIMITS.wallpaperVisibility.max}
                step={APPEARANCE_LIMITS.wallpaperVisibility.step}
                value={[visibility]}
                onValueChange={([value]) => {
                  if (typeof value === 'number') previewVisibility(value);
                }}
                onValueCommit={([value]) => {
                  if (typeof value === 'number') setVisibility(value);
                }}
                onPointerCancel={cancelVisibilityPreview}
                onLostPointerCapture={cancelVisibilityPreview}
                aria-label={t(
                  wallpaperId === 'none'
                    ? 'settings.appearance.wallpaper.desktopVisibilityLabel'
                    : 'settings.appearance.wallpaper.visibilityLabel',
                )}
                aria-describedby={visibilityHintId}
              />
              <span className="w-10 shrink-0 text-right text-12 tabular-nums text-[var(--settings-section-sublabel)]">
                {Math.round(visibility * 100)}%
              </span>
            </div>
            <p id={visibilityHintId} className={SETTINGS_HINT}>
              {t(
                desktopBlurSwitch
                  ? 'settings.appearance.wallpaper.desktopVisibilityHintWindows'
                  : wallpaperId === 'none'
                    ? 'settings.appearance.wallpaper.desktopVisibilityHint'
                    : 'settings.appearance.wallpaper.visibilityHint',
              )}
            </p>
            {!desktopBlurSwitch && (
              <>
                <div className="flex items-center gap-3">
                  <span className="shrink-0 text-12 text-[var(--settings-section-sublabel)]">
                    {t(
                      wallpaperId === 'none'
                        ? 'settings.appearance.wallpaper.desktopBlurLabel'
                        : 'settings.appearance.wallpaper.blurLabel',
                    )}
                  </span>
                  <Slider
                    data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
                    min={APPEARANCE_LIMITS.wallpaperBlur.min}
                    max={APPEARANCE_LIMITS.wallpaperBlur.max}
                    step={APPEARANCE_LIMITS.wallpaperBlur.step}
                    value={[wallpaperBlur ?? 0]}
                    disabled={visibility === 0}
                    onValueChange={([value]) => {
                      if (typeof value === 'number') previewBlur(value);
                    }}
                    onValueCommit={([value]) => {
                      if (typeof value === 'number') setBlur(value);
                    }}
                    onPointerCancel={cancelBlurPreview}
                    onLostPointerCapture={cancelBlurPreview}
                    aria-label={t(
                      wallpaperId === 'none'
                        ? 'settings.appearance.wallpaper.desktopBlurLabel'
                        : 'settings.appearance.wallpaper.blurLabel',
                    )}
                    aria-describedby={blurHintId}
                  />
                  <span className="w-10 shrink-0 text-right text-12 tabular-nums text-[var(--settings-section-sublabel)]">
                    {wallpaperBlur ?? 0}
                  </span>
                </div>
                <p id={blurHintId} className={SETTINGS_HINT}>
                  {t(
                    wallpaperId === 'none'
                      ? 'settings.appearance.wallpaper.desktopBlurHint'
                      : 'settings.appearance.wallpaper.blurHint',
                  )}
                </p>
              </>
            )}
          </SettingsBlock>
          {desktopBlurSwitch && (
            <SettingsRow
              title={t('settings.appearance.wallpaper.desktopBlurLabel')}
              hint={t('settings.appearance.wallpaper.desktopBlurSwitchHint')}
              trailing={
                <Switch
                  data-setting-id={appearanceSettings.wallpaperCustomChoose.id}
                  checked={visibility > 0 && Boolean(wallpaperBlur)}
                  disabled={visibility === 0}
                  onCheckedChange={(checked) => setBlur(checked ? lastBlur : 0)}
                  aria-label={t('settings.appearance.wallpaper.desktopBlurLabel')}
                />
              }
            />
          )}
        </>
      )}
    </SettingsCard>
  );
}

export function WallpaperSection() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const controller = useWallpaperSettings();
  const {
    customizedKeys,
    wallpaperId,
    wallpaperOverlay,
    wallpaperVisibility,
    wallpaperBlur,
    wallpaperMotion,
    wallpaperParallaxIntensity,
    setWallpaper,
    resetWallpaper,
  } = controller;

  const onImportWallpaper = useCallback(async () => {
    const selected = await window.electronAPI.appearanceSettings.importWallpaper();
    if (selected) setWallpaper('custom');
  }, [setWallpaper]);

  const onRemoveWallpaper = useCallback(async () => {
    await window.electronAPI.appearanceSettings.removeWallpaper();
  }, []);

  return (
    <SettingsSection
      id="settings-search-target-appearance-wallpaper"
      aria-label={t(appearanceSettings.wallpaperTitle.titleKey)}
      headingLevel={3}
      title={t(appearanceSettings.wallpaperTitle.titleKey)}
      action={
        <Button
          data-setting-id={appearanceSettings.wallpaperTitle.id}
          variant="secondary"
          size="sm"
          compact
          className="shrink-0"
          type="button"
          onClick={resetWallpaper}
          disabled={
            busy ||
            (controller.singleWallpaperUrlDuringPlaylist === undefined && (customizedKeys
              ? !customizedKeys.some(
                  (key) => key.startsWith('wallpaper') || key === 'desktopVisibility',
                )
              : wallpaperId === DEFAULT_APPEARANCE_SETTINGS.wallpaperId &&
                wallpaperOverlay === DEFAULT_APPEARANCE_SETTINGS.wallpaperOverlay &&
                wallpaperVisibility == null &&
                wallpaperBlur == null &&
                wallpaperMotion === DEFAULT_APPEARANCE_SETTINGS.wallpaperMotion &&
                wallpaperParallaxIntensity == null))
          }
        >
          <RotateCcw size={14} aria-hidden />
          <span>{t('settings.appearance.wallpaper.reset')}</span>
        </Button>
      }
    >
      <div id={appearanceSettings.wallpaperCustomChoose.targetId}>
        <WallpaperPickerCard
          controller={controller}
          onImportWallpaper={onImportWallpaper}
          onRemoveWallpaper={onRemoveWallpaper}
          ariaLabel={t('settings.appearance.wallpaper.aria')}
          busy={busy}
          onBusyChange={setBusy}
        />
      </div>
      <WallpaperPlaylistCard />
    </SettingsSection>
  );
}
