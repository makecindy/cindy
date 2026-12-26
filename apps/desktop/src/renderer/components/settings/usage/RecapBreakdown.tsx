import { useState, useRef } from 'react';
import { ListOrdered, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { Story } from './recapStory';

export function RecapBreakdown({
  title,
  story,
  engines,
  period,
  first,
  pause,
  jump,
}: {
  title: string;
  story: Story;
  engines: boolean;
  period?: Story['timeline'][number];
  first: number;
  pause: () => void;
  jump?: (rank: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const current = useRef<HTMLButtonElement>(null);
  const label = t('usageHistory.recap.details');
  const rows = open
    ? period
      ? period.top.map(({ model, tokens, rank }) => ({ name: story.models[model].name, tokens, rank }))
      : (engines ? story.engines : story.models).map((item, i) => ({ ...item, rank: i + 1 }))
    : [];
  const total = period?.tokens ?? rows.reduce((sum, item) => sum + item.tokens, 0);
  const ratio = open && new Intl.NumberFormat(i18n.language, { style: 'percent', maximumFractionDigits: 2 });
  const tokens = open && new Intl.NumberFormat(i18n.language);
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        if (value) pause();
        setOpen(value);
      }}
    >
      <PopoverTrigger asChild>
        <Button data-settings-search-action="Open the list of recap sections" size="sm" tone="quiet" className="h-6 gap-1 px-1.5 text-12">
          <ListOrdered size={14} />
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        collisionPadding={14}
        className="z-modal-popover-nested flex w-[min(380px,90vw)] flex-col p-2"
        style={{ maxHeight: 'min(450px, var(--radix-popover-content-available-height))' }}
        aria-label={title}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') e.stopPropagation();
        }}
        onOpenAutoFocus={(e) => {
          const entry = current.current;
          if (entry) {
            e.preventDefault();
            entry.focus({ preventScroll: true });
            entry.scrollIntoView({ block: 'nearest' });
          }
        }}
      >
        <div className="flex shrink-0 items-center gap-2 px-2 pb-2 pt-1">
          <div className="min-w-0 flex-1">
            <div className="text-13 font-semibold">{title}</div>
            {period && (
              <div className="text-12 tabular-nums text-[var(--text-secondary)]">
                {period.from}
                {period.from !== period.to && ' – ' + period.to}
              </div>
            )}
          </div>
          <Button data-settings-search-action="Close the recap section list"
            tone="quiet"
            className="size-7 p-0"
            onClick={() => setOpen(false)}
            aria-label={t('titleBar.close')}
          >
            <X size={14} />
          </Button>
        </div>
        <ol className="min-h-0 overflow-auto overscroll-contain" tabIndex={jump ? undefined : 0}>
          {!rows.length && <li className="p-3 text-13">{t('usageHistory.recap.empty')}</li>}
          {rows.map(({ name, tokens: amount, rank }, i) => {
            const value = amount / total;
            const summary = (
              <>
                <span className="text-12 tabular-nums text-[var(--text-secondary)]">
                  {String(rank).padStart(2, '0')}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-13 font-medium [overflow-wrap:anywhere]">{name}</div>
                  <div className="text-12 tabular-nums text-[var(--text-secondary)]">
                    {tokens && tokens.format(amount)} tokens
                  </div>
                </div>
                <span className="text-13 tabular-nums font-medium">
                  {ratio && (value < 0.00005 ? '<' + ratio.format(0.0001) : ratio.format(value))}
                </span>
              </>
            );
            const style = 'flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left';
            return (
              <li key={i}>
                {jump ? (
                  <button data-settings-search-action="Jump to the selected recap section"
                    type="button"
                    ref={i === first ? current : undefined}
                    className={
                      style +
                      ' hover:bg-[var(--button-secondary-hover)] focus-visible:bg-[var(--button-secondary-hover)]'
                    }
                    onClick={() => {
                      jump(i);
                      setOpen(false);
                    }}
                  >
                    {summary}
                  </button>
                ) : (
                  <div className={style}>{summary}</div>
                )}
              </li>
            );
          })}
        </ol>
      </PopoverContent>
    </Popover>
  );
}
