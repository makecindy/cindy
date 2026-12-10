import { cn } from '@/lib/utils';
import type { AttentionKind } from '@/lib/sessionAttentionStore';

export type DotTone = AttentionKind | 'info';

const TONE_BG: Record<DotTone, string> = {
  done: 'bg-[var(--card-status-done)]',
  awaiting: 'bg-[var(--card-status-awaiting)]',
  error: 'bg-[var(--card-status-error)]',
  info: 'bg-[var(--status-info)]',
};

export interface AttentionDotProps {
  size?: number;
  tone?: DotTone;
  className?: string;
}

export function AttentionDot({ size = 6, tone = 'done', className }: AttentionDotProps) {
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn(
        'shrink-0 rounded-full',
        TONE_BG[tone],
        className,
      )}
    />
  );
}
