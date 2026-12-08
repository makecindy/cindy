import { cn } from '@/lib/utils';

export interface CindyCatPawMarkProps {
  size?: number;
  className?: string;
}

/**
 * Minimalist static cat paw-print mark used in compact task-list badges
 * (e.g. BotFollowMark / BotTaskOwnerChip) for live black-cat companions so
 * ordinary task lists stay calm and never mount live WebGL2 cat heads.
 */
export function CindyCatPawMark({ size = 14, className }: CindyCatPawMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      data-testid="cindy-cat-paw-mark"
      className={cn('block shrink-0 select-none', className)}
    >
      {/* Four rounded cat toe beans */}
      <ellipse cx="5.4" cy="10.4" rx="2.1" ry="2.8" transform="rotate(-18 5.4 10.4)" />
      <ellipse cx="9.6" cy="6.6" rx="2.15" ry="2.95" transform="rotate(-6 9.6 6.6)" />
      <ellipse cx="14.4" cy="6.6" rx="2.15" ry="2.95" transform="rotate(6 14.4 6.6)" />
      <ellipse cx="18.6" cy="10.4" rx="2.1" ry="2.8" transform="rotate(18 18.6 10.4)" />
      {/* Plump scalloped main paw pad */}
      <path d="M12 11.4c-2.6 0-5.4 2.15-5.75 4.75-.25 1.9 1.05 3.45 2.9 3.45 1.15 0 2-.55 2.85-.55s1.7.55 2.85.55c1.85 0 3.15-1.55 2.9-3.45-.35-2.6-3.15-4.75-5.75-4.75Z" />
    </svg>
  );
}
