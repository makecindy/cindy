/**
 * Unified task status glyph shared across Left Sidebar nested tasks, Right Panel
 * Level-1 task groups, and Right Panel Level-2 task header.
 *
 * Visual language aligned strictly with the approved Orca-distilled partner workspace
 * design and Cindy semantic tokens:
 * - error    -> red static AttentionDot (--card-status-error)
 * - awaiting -> teal static AttentionDot (--card-status-awaiting)
 * - running  -> neutral gray spinning ring (--text-tertiary, matching main task list & mobile)
 * - done     -> green CircleCheck (--card-status-done)
 * - planned  -> muted CircleDashed (--text-tertiary)
 */
import { CircleCheck, CircleDashed } from 'lucide-react';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export type BotTaskVisualStatus = 'error' | 'awaiting' | 'running' | 'planned' | 'done';

export interface BotTaskStatusIconProps {
  status: BotTaskVisualStatus;
  /** Icon pixel size for ring / check / dashed glyphs. Defaults to 13. */
  size?: number;
  className?: string;
  label?: string;
}

export function BotTaskStatusIcon({
  status,
  size = 13,
  className,
  label,
}: BotTaskStatusIconProps) {
  const dotSize = size <= 11 ? 6 : 7;

  return (
    <span
      data-task-status={status}
      title={label}
      aria-label={label}
      role={label ? 'img' : undefined}
      aria-hidden={label ? undefined : true}
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
      style={{ width: size + 2, height: size + 2 }}
    >
      {status === 'error' ? (
        <AttentionDot tone="error" size={dotSize} />
      ) : status === 'awaiting' ? (
        <AttentionDot tone="awaiting" size={dotSize} />
      ) : status === 'running' ? (
        <Spinner size={size} className="text-[var(--text-tertiary)]" aria-hidden />
      ) : status === 'done' ? (
        <CircleCheck
          size={size}
          strokeWidth={2}
          className="text-[var(--card-status-done)]"
          aria-hidden
        />
      ) : (
        <CircleDashed
          size={size}
          strokeWidth={1.8}
          className="text-[var(--text-tertiary)]"
          aria-hidden
        />
      )}
    </span>
  );
}
