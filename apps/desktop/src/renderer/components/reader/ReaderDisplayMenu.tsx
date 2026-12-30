import { useId } from 'react';
import { ALargeSmall, Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_READER_DISPLAY,
  READER_FONT_SCALES,
  READER_LINE_SPACINGS,
  READER_PALETTES,
  isDefaultReaderDisplay,
  stepReaderFontScale,
} from '@cindy/maker-shared/reader-display';

import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { RestoreDefaultButton } from '@/components/ui/reset-buttons';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { useReaderDisplay } from '@/hooks/useReaderDisplay';
import { cn } from '@/lib/utils';

import './reader-display.css';

export function ReaderDisplayMenu({ className }: { className?: string }) {
  const { t, i18n } = useTranslation();
  const { display, update } = useReaderDisplay();
  const paletteLabelId = useId();
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(display.fontScale);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Tip text={t('readerDisplay.title')}>
          <button
            type="button"
            aria-label={t('readerDisplay.title')}
            data-testid="reader-display-trigger"
            className={cn(
              'inline-flex shrink-0 items-center justify-center rounded-full text-[var(--text-primary)]',
              'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              className ?? 'h-7 w-7',
            )}
          >
            <ALargeSmall className="h-4 w-4" />
          </button>
        </Tip>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={8}
        aria-label={t('readerDisplay.title')}
        className="flex w-[300px] flex-col gap-4 text-13"
        onEscapeKeyDown={(event) => event.stopPropagation()}
      >
        <div className="flex h-7 items-center justify-between">
          <span className="font-medium text-[var(--text-primary)]">{t('readerDisplay.title')}</span>
          {isDefaultReaderDisplay(display) ? null : (
            <RestoreDefaultButton onClick={() => update(DEFAULT_READER_DISPLAY)} />
          )}
        </div>
        <div className="flex items-center justify-between gap-3">
          <span className="text-[var(--text-secondary)]">{t('readerDisplay.fontSize')}</span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              aria-label={t('readerDisplay.smaller')}
              disabled={display.fontScale === READER_FONT_SCALES[0]}
              onClick={() => update({ fontScale: stepReaderFontScale(display.fontScale, -1) })}
            >
              <Minus size={14} aria-hidden />
            </Button>
            <output aria-live="polite" className="w-12 text-center tabular-nums text-[var(--text-primary)]">
              {percent}
            </output>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              aria-label={t('readerDisplay.larger')}
              disabled={display.fontScale === READER_FONT_SCALES[READER_FONT_SCALES.length - 1]}
              onClick={() => update({ fontScale: stepReaderFontScale(display.fontScale, 1) })}
            >
              <Plus size={14} aria-hidden />
            </Button>
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <span className="text-[var(--text-secondary)]">{t('readerDisplay.lineSpacing')}</span>
          <SegmentedControl
            fullWidth
            density="sm"
            value={display.lineSpacing}
            onValueChange={(lineSpacing) => update({ lineSpacing })}
            aria-label={t('readerDisplay.lineSpacing')}
            optionClassName="px-1"
            options={READER_LINE_SPACINGS.map((value) => ({
              value,
              label: t(`readerDisplay.spacing.${value}`),
            }))}
          />
        </div>
        <div className="flex flex-col gap-2">
          <span id={paletteLabelId} className="text-[var(--text-secondary)]">
            {t('readerDisplay.background')}
          </span>
          <div role="group" aria-labelledby={paletteLabelId} className="grid grid-cols-5 gap-1">
            {READER_PALETTES.map((palette) => {
              const selected = palette === display.palette;
              return (
                <button
                  key={palette}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => update({ palette })}
                  className="flex min-w-0 flex-col items-center gap-1 rounded-lg py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span
                    aria-hidden
                    data-reader-palette={palette === 'theme' ? undefined : palette}
                    className={cn(
                      'reader-swatch flex h-8 w-8 items-center justify-center rounded-full border text-14 font-medium',
                      selected
                        ? 'border-[var(--focus-ring)] ring-1 ring-[var(--focus-ring)]'
                        : 'border-[var(--reader-host-border)]',
                    )}
                  >
                    A
                  </span>
                  <span
                    className={cn(
                      'w-full truncate text-center text-11',
                      selected ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
                    )}
                  >
                    {t(`readerDisplay.palette.${palette}`)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
