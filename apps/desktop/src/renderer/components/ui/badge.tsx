import * as React from 'react';

import { cn } from '@/lib/utils';

export type BadgeTone = 'neutral' | 'outline' | 'accent' | 'plan';
export type BadgeSize = 'xs' | 'sm' | 'md';

const SIZE_CLASS: Record<BadgeSize, string> = {
  xs: 'gap-0.5 px-2 text-10 leading-[1.4]',
  sm: 'gap-1 px-2 text-11 leading-[1.45]',
  md: 'gap-1 px-2 text-12 leading-[1.5]',
};

const PADDING_Y_CLASS: Record<BadgeSize, { filled: string; outline: string }> = {
  xs: { filled: 'py-px', outline: 'py-0' },
  sm: { filled: 'py-px', outline: 'py-0' },
  md: { filled: 'py-0.5', outline: 'py-px' },
};

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
  outline: 'border border-[var(--border-default)] text-[var(--text-secondary)]',
  accent: 'bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]',
  plan: 'bg-[var(--plan-bubble-badge-bg)] text-[var(--plan-bubble-badge-text)]',
};

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  size?: BadgeSize;
  mono?: boolean;
  icon?: React.ReactNode;
}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { tone = 'neutral', size = 'sm', mono = false, icon, className, children, ...props },
  ref,
) {
  return (
    <span
      ref={ref}
      className={cn(
        'inline-flex shrink-0 select-none items-center whitespace-nowrap rounded-full font-medium',
        SIZE_CLASS[size],
        PADDING_Y_CLASS[size][tone === 'outline' ? 'outline' : 'filled'],
        TONE_CLASS[tone],
        mono && 'font-mono',
        className,
      )}
      {...props}
    >
      {icon ? (
        <span aria-hidden className="inline-flex shrink-0">
          {icon}
        </span>
      ) : null}
      {children}
    </span>
  );
});

export type CountBadgeTone = 'neutral' | 'unread';

const COUNT_TONE_CLASS: Record<CountBadgeTone, string> = {
  neutral: 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
  unread: 'bg-[var(--bot-unread-bg)] text-[var(--bot-unread-fg)]',
};

export interface CountBadgeProps {
  count: number;
  max?: number;
  tone?: CountBadgeTone;
  label?: string;
  className?: string;
}

export function CountBadge({ count, max = 99, tone = 'neutral', label, className }: CountBadgeProps) {
  if (count <= 0) return null;
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      title={label}
      className={cn(
        'flex h-4 min-w-4 shrink-0 select-none items-center justify-center rounded-full px-1 text-10 font-medium tabular-nums leading-none',
        COUNT_TONE_CLASS[tone],
        className,
      )}
    >
      <span aria-hidden={label ? true : undefined}>{count > max ? `${max}+` : String(count)}</span>
    </span>
  );
}
