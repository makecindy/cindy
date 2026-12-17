import type { ReactNode } from 'react';

const STAR_PATH =
  'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962'
  + 'L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0'
  + 'L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964'
  + 'L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z';

const STAR_LINE = 0.6;

const round = (value: number) => Math.round(value * 1000) / 1000;

export function RouteSourceMark({ markSize = 16, compact = false, className, children }: {
  markSize?: number;
  compact?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const anchor = Math.max(compact ? 7 : 8, Math.round(markSize * 0.56));
  const size = anchor + 1;
  const unit = 24 / size;
  return (
    <span aria-hidden data-route-source-mark className={className ? `relative inline-flex shrink-0 ${className}` : 'relative inline-flex shrink-0'}>
      {children}
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        className="pointer-events-none absolute"
        style={{ right: -Math.round(anchor * 0.65), top: -(Math.round(anchor * 0.45) + 1) }}
      >
        <path d={STAR_PATH} strokeWidth={round(STAR_LINE * unit)} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}
