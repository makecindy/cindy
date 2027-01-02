import React from 'react';

import { quotaLevelFromUsed, type QuotaLevel } from '@cindy/maker-shared/quota-level';

import { cn } from '@/lib/utils';

export type QuotaSeverity = QuotaLevel;

export interface QuotaBarProps {
  usedPercent: number;
  showRemaining?: boolean;
  cycleRemainingPercent?: number | null;
  reservedPercent?: number | null;
  'aria-valuetext'?: string;
  size?: 'regular' | 'mini';
  severity?: QuotaSeverity;
  ariaLabel?: string;
  'aria-labelledby'?: string;
  className?: string;
}

function clampPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.min(100, Math.max(0, usedPercent));
}

export function quotaSeverity(usedPercent: number): QuotaSeverity {
  return quotaLevelFromUsed(clampPercent(usedPercent));
}

export const QUOTA_TEXT_COLOR_CLASSES: Record<QuotaSeverity, string | undefined> = {
  normal: undefined,
  warn: 'text-[var(--quota-bar-warn)]',
  crit: 'text-[var(--quota-bar-crit)]',
};

export const QUOTA_SPARE_TEXT_CLASS = 'text-[var(--quota-bar-spare)]';

export const QUOTA_FILL_COLOR_CLASSES: Record<QuotaSeverity, string> = {
  normal: 'bg-[var(--quota-bar-fill)]',
  warn: 'bg-[var(--quota-bar-warn)]',
  crit: 'bg-[var(--quota-bar-crit)]',
};

export function QuotaBar({
  usedPercent,
  showRemaining = false,
  cycleRemainingPercent = null,
  reservedPercent = null,
  'aria-valuetext': ariaValueText,
  size = 'regular',
  severity: severityOverride,
  ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  className,
}: QuotaBarProps) {
  const clampedPercent = clampPercent(usedPercent);
  const displayedPercent = showRemaining ? 100 - clampedPercent : clampedPercent;
  const clampedCycle =
    showRemaining && typeof cycleRemainingPercent === 'number' && Number.isFinite(cycleRemainingPercent)
      ? Math.min(100, Math.max(0, cycleRemainingPercent))
      : null;
  const showCycleLayer = clampedCycle !== null && clampedCycle > displayedPercent + 0.5;
  const reserveLine = showRemaining && reservedPercent !== null ? clampPercent(reservedPercent) : 0;
  const severity = severityOverride ?? quotaSeverity(clampedPercent);
  const isMini = size === 'mini';

  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(displayedPercent)}
      aria-valuetext={ariaValueText}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-severity={severity}
      className={cn(
        'relative overflow-hidden rounded-full bg-[var(--quota-bar-track)]',
        isMini ? 'inline-flex h-[5px] w-[32px]' : 'flex h-[7px] w-full',
        className,
      )}
    >
      {showCycleLayer && (
        <div
          data-quota-cycle-layer={Math.round(clampedCycle)}
          aria-hidden="true"
          className={cn(
            'absolute inset-y-0 left-0 rounded-full bg-[var(--quota-bar-fill)] opacity-35 transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
            clampedCycle < 98.5 && 'border-r border-dashed border-[var(--text-secondary)]',
          )}
          style={{
            width: `${clampedCycle}%`,
            backgroundImage:
              'repeating-linear-gradient(-45deg, transparent, transparent 3px, currentColor 3px, currentColor 4px)',
          }}
        />
      )}
      <div
        className={cn(
          'relative h-full rounded-full transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
          displayedPercent > 0 && (isMini ? 'min-w-[4px]' : 'min-w-[7px]'),
          QUOTA_FILL_COLOR_CLASSES[severity],
          reserveLine > 0 && 'opacity-35',
        )}
        style={{ width: `${displayedPercent}%` }}
      />
      {reserveLine > 0 && (
        <>
          {displayedPercent > reserveLine && (
            <div
              aria-hidden="true"
              className={cn('absolute inset-y-0 rounded-r-full', QUOTA_FILL_COLOR_CLASSES[severity])}
              style={{ left: `${reserveLine}%`, width: `${displayedPercent - reserveLine}%` }}
            />
          )}
          <div
            data-quota-reserve-layer={reserveLine}
            aria-hidden="true"
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-[var(--text-primary)]"
            style={{ left: `${reserveLine}%` }}
          />
        </>
      )}
    </div>
  );
}
