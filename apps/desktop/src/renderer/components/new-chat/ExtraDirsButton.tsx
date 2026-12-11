import type { ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { MorphPopover } from '@/components/ui/morph-popover';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import type { CollabDraft } from '@/state/newMakerDraft';

export type CollabWorkerKind = CollabDraft['worker'];

export interface CollaborationMenuConfig {
  enabled: boolean;
  worker: CollabWorkerKind;
  onChange: (next: { enabled: boolean; worker: CollabWorkerKind }) => void;
  onOpenDetails?: () => void;
  onOpenTeamProgress?: () => void;
  onDisabledActivate?: () => void;
  disabled?: boolean;
  disabledReason?: string;
}

export interface ExtraDirsButtonProps {
  confirmedChoice?: boolean;
  extraDirsCount: number;
  hasReferenceDirs: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  panel: ReactNode;
  maxContentHeight?: number;
  disabled?: boolean;
  dense?: boolean;
  visualVariant?: 'default' | 'create-agent';
}

export function ExtraDirsButton({
  confirmedChoice,
  extraDirsCount,
  hasReferenceDirs,
  open,
  onOpenChange,
  panel,
  maxContentHeight = 400,
  disabled,
  dense = false,
  visualVariant = 'default',
}: ExtraDirsButtonProps) {
  const { t } = useTranslation();
  const count = extraDirsCount;
  const isCreateAgentVariant = visualVariant === 'create-agent';

  return (
    <MorphPopover
      open={open}
      onOpenChange={onOpenChange}
      panelWidth={480}
      maxContentHeight={maxContentHeight}
      panelClassName="p-0"
      panelAriaLabel={t('extraDirs.menuAria')}
      wrapperClassName={cn(
        'max-w-full shrink',
        count > 0 && hasReferenceDirs ? 'min-w-[36px]' : 'min-w-[30px]',
      )}
      trigger={
        <Tip
          text={count === 0 ? t('extraDirs.tooltipEmpty') : t('extraDirs.tooltipCount', { count })}
          side="top"
        >
          <button
            type="button"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onOpenChange(!open)}
            aria-expanded={open}
            data-composer-mark={count > 0 && hasReferenceDirs ? 'frame' : 'circle'}
            data-composer-choice={confirmedChoice ? '' : undefined}
            data-composer-suggestion-trigger
            className={cn(
              'flex h-[30px] shrink-0 items-center rounded-full border border-transparent',
              'bg-transparent text-[var(--composer-pill-icon)] transition-colors',
              'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
              'disabled:cursor-not-allowed disabled:opacity-50',
              open &&
                'border-[var(--border-default)] bg-[var(--composer-pill-bg)]',
              count > 0 && hasReferenceDirs
                ? 'min-w-[36px] max-w-full shrink justify-center gap-1 overflow-hidden px-2.5'
                : 'w-[30px] justify-center p-0',
            )}
            aria-label={t('extraDirs.menuAria')}
          >
            <span
              data-theme-icon="composer-plus"
              className="inline-flex shrink-0 items-center justify-center"
            >
              <Plus size={isCreateAgentVariant ? 11 : dense ? 14 : 14} className="shrink-0" />
            </span>
            {count > 0 && hasReferenceDirs && (
              <span
                className={cn(
                  'min-w-0 truncate font-normal tabular-nums',
                  dense ? 'text-12' : 'text-13',
                )}
              >
                ×{count}
              </span>
            )}
          </button>
        </Tip>
      }
    >
      {panel}
    </MorphPopover>
  );
}
