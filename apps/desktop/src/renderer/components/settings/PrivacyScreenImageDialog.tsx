/**
 * Privacy screen artwork picker (docs/product-rules/privacy-screen.md). Presets are the
 * application wallpaper assets; the custom option is a user image stored by main.
 * Selection applies immediately, so the only footer action is Done.
 */

import * as Dialog from '@radix-ui/react-dialog';
import { ImagePlus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';

import { Button } from '@/components/ui/button';
import { DownloadMeter } from '@/components/ui/download-meter';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { getBuiltinWallpaperPreview } from '@/lib/wallpaper';
import { useWallpaperAsset } from '@/hooks/useWallpaperAsset';
import { extractIpcError } from '@/utils/ipcError';
import defaultArtwork from '@/assets/splash/illustration.webp';
import {
  type AwayGuardState,
  type PrivacyScreenImage,
} from '../../../shared/awayGuard';
import type { WallpaperId } from '../../../shared/appearanceSettings';
import { initialDownloadProgress } from '../../../shared/downloadProgress';
import { privacyScreenImageOptions } from './AwayFromComputerSection.settings-search';

type Option = 'default' | WallpaperId | 'custom';

export function PrivacyScreenImageDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  state,
  onSelect,
  onImport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Returns keyboard focus to the row button that opened the picker. */
  onCloseAutoFocus?: (event: { preventDefault(): void }) => void;
  state: AwayGuardState;
  onSelect: (image: PrivacyScreenImage) => Promise<void>;
  onImport: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [selecting, setSelecting] = useState(false);
  const [pending, setPending] = useState<WallpaperId | null>(null);
  const [error, setError] = useState('');
  const buttons = useRef(new Map<Option, HTMLButtonElement>());
  const [focused, setFocused] = useState<Option | null>(null);
  const options: Option[] = privacyScreenImageOptions.map((option) => option.value as Option);
  const selected: Option =
    state.image.kind === 'wallpaper' ? state.image.id : state.image.kind;
  const entry = focused ?? selected;
  const working = selecting || pending !== null;
  const asset = useWallpaperAsset(pending ?? 'none', 'image', pending !== null);

  const background = (option: Option) => {
    if (option === 'default') return `url("${defaultArtwork}")`;
    if (option === 'custom')
      return state.customImageUrl ? `url("${state.customImageUrl}")` : undefined;
    return getBuiltinWallpaperPreview(option);
  };
  const label = (option: Option) => {
    const definition = privacyScreenImageOptions.find((candidate) => candidate.value === option);
    return definition ? t(definition.labelKey) : String(option);
  };

  const run = async (action: () => Promise<void>) => {
    if (selecting) return;
    setSelecting(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(
        extractIpcError(failure)?.code === 'INVALID_PARAMS'
          ? t('settings.windowBehavior.awayGuard.image.invalidImage')
          : t('settings.windowBehavior.awayGuard.image.failed'),
      );
    } finally {
      setSelecting(false);
    }
  };
  const pick = (option: Option) => {
    if (working) return;
    if (option === 'custom' && !state.customImageUrl) return void run(onImport);
    if (option !== 'default' && option !== 'custom') {
      asset.reset();
      setError('');
      setPending(option);
      return;
    }
    const image: PrivacyScreenImage =
      option === 'default' ? { kind: 'default' } : { kind: 'custom' };
    void run(() => onSelect(image));
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>, option: Option, index: number) => {
    if (working || event.altKey || event.ctrlKey || event.metaKey) return;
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
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const target = options[(next + options.length) % options.length];
    buttons.current.get(target)?.focus();
    if (target !== option && (target !== 'custom' || state.customImageUrl)) pick(target);
  };

  useEffect(() => {
    if (!pending) return;
    if (asset.failed) {
      setPending(null);
      setError(t('settings.windowBehavior.awayGuard.image.failed'));
      return;
    }
    if (!asset.url) return;
    const id = pending;
    setPending(null);
    void run(() => onSelect({ kind: 'wallpaper', id }));
  }, [asset.failed, asset.url, onSelect, pending, run, t]);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!working) onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onCloseAutoFocus={onCloseAutoFocus}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[min(640px,calc(100vh-32px))] w-[min(600px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 p-4"
          style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <Dialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
                {t('settings.windowBehavior.awayGuard.image.pickerHeading')}
              </Dialog.Title>
              <Dialog.Description className="text-13 leading-[1.5] text-[var(--confirm-desc)]">
                {t('settings.windowBehavior.awayGuard.image.pickerBody')}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <Tip text={t('common.dismiss')}>
                <Button
                  data-settings-search-action="Close the privacy screen image picker"
                  variant="secondary"
                  tone="quiet"
                  size="md"
                  type="button"
                  disabled={working}
                  aria-label={t('common.dismiss')}
                  className="w-8 shrink-0 px-0"
                >
                  <X size={16} aria-hidden />
                </Button>
              </Tip>
            </Dialog.Close>
          </div>
          {error ? <ErrorNotice role="alert" message={error} /> : null}
          <div
            role="radiogroup"
            aria-label={t('settings.windowBehavior.awayGuard.image.pickerHeading')}
            aria-busy={working || undefined}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null);
            }}
            className="grid max-h-[min(52vh,420px)] grid-cols-[repeat(auto-fill,minmax(6rem,1fr))] gap-2 overflow-y-auto pr-1"
          >
            {options.map((option, index) => {
              const active = selected === option;
              const art = background(option);
              return (
                <button
                  key={option}
                  ref={(button) => {
                    if (button) buttons.current.set(option, button);
                    else buttons.current.delete(option);
                  }}
                  type="button"
                  role="radio"
                  data-settings-search-action="Choose this privacy screen image"
                  aria-checked={active}
                  aria-label={label(option)}
                  aria-disabled={working || undefined}
                  tabIndex={option === entry ? 0 : -1}
                  onFocus={() => setFocused(option)}
                  onKeyDown={(event) => move(event, option, index)}
                  onClick={() => pick(option)}
                  className="flex min-w-0 flex-col gap-1 rounded-xl text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--settings-theme-icon-active)]"
                >
                  <span
                    className={cn(
                      'relative aspect-video w-full overflow-hidden rounded-xl border bg-[var(--settings-input-bg)]',
                      active
                        ? 'border-2 border-[var(--settings-theme-preview-border-active)]'
                        : 'border-[var(--settings-theme-preview-border)]',
                    )}
                    style={{
                      backgroundImage: art,
                      backgroundPosition: 'center',
                      backgroundRepeat: 'no-repeat',
                      backgroundSize: 'cover',
                    }}
                  >
                    {option === 'custom' && !state.customImageUrl ? (
                      <span className="absolute inset-0 flex items-center justify-center text-[var(--settings-section-sublabel)]">
                        <ImagePlus size={22} aria-hidden />
                      </span>
                    ) : null}
                  </span>
                  <span className="truncate text-12 text-[var(--settings-section-sublabel)]">
                    {label(option)}
                  </span>
                </button>
              );
            })}
          </div>
          {pending ? (
            <DownloadMeter
              label={t('settings.appearance.wallpaper.downloading')}
              progress={
                asset.download ??
                initialDownloadProgress(asset.loading ? 'downloading' : 'preparing', asset.total)
              }
            />
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              data-settings-search-action="Open the file picker for a custom privacy screen image"
              variant="secondary"
              size="sm"
              type="button"
              disabled={working}
              onClick={() => void run(onImport)}
            >
              <ImagePlus size={14} aria-hidden />
              {t(
                state.customImageUrl
                  ? 'settings.windowBehavior.awayGuard.image.replaceFile'
                  : 'settings.windowBehavior.awayGuard.image.pickFile',
              )}
            </Button>
            <div className="flex items-center gap-3">
              {selecting ? (
                <span className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
                  <Spinner size={14} />
                  {t('settings.windowBehavior.awayGuard.image.preparing')}
                </span>
              ) : null}
              <Button
                data-settings-search-action="Close the privacy screen image picker"
                variant="primary"
                size="lg"
                type="button"
                disabled={working}
                onClick={() => onOpenChange(false)}
              >
                {t('settings.windowBehavior.awayGuard.image.done')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
