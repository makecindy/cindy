import { cn } from '@/lib/utils';
import type { ScheduleStatus } from '@cindy/maker-scheduler';
import { useTranslation } from 'react-i18next';

export type ChipVariant = ScheduleStatus | 'running';

interface Props {
  variant: ChipVariant;
  className?: string;
}

export function ScheduleStatusChip({ variant, className }: Props) {
  const { t } = useTranslation();
  const label = t(`scheduler.presentation.status.${variant}`);
  const isFilled = variant === 'active' || variant === 'running';
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-11 font-medium',
        'leading-none whitespace-nowrap',
        isFilled
          ? 'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]'
          : variant === 'paused'
            ? 'border border-[var(--cmd-palette-border)] bg-transparent text-[var(--cmd-palette-item-meta)]'
            : 'border border-[var(--cmd-palette-border)] bg-transparent text-[var(--settings-section-desc)]',
        className,
      )}
      aria-label={t('scheduler.runs.statusAria', { status: label })}
    >
      {variant === 'running' && (
        <span
          className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--msg-assistant-text)]"
          aria-hidden
        />
      )}
      {label}
    </span>
  );
}
