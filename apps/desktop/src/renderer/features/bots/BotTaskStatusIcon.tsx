/**
 * Unified task status glyph shared across Left Sidebar nested tasks, Right Panel
 * Level-1 Inbox groups, and Right Panel Level-2 task header.
 *
 * Strictly aligned with Cindy's native Inbox semantics:
 * - error    -> red static AttentionDot (--card-status-error)
 * - awaiting -> teal static AttentionDot (--card-status-awaiting)
 * - running  -> neutral gray spinning ring (--text-tertiary, matching main task list & mobile)
 * - pending  -> unread green AttentionDot (--card-status-done) when unread; subtle muted Circle
 *               (--text-tertiary) when read-but-still-in-Inbox Pending (never a green checkmark)
 * - snoozed  -> muted Clock (--text-tertiary)
 * - done     -> green CircleCheck (--card-status-done) — ONLY for settled/archived (已处理) tasks
 */
import { Circle, CircleCheck, Clock } from 'lucide-react';
import type { PartnerTaskStatus } from '@cindy/maker-shared/partner-workspace-tasks';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export type BotTaskVisualStatus = PartnerTaskStatus;

export interface BotTaskStatusIconProps {
  status: BotTaskVisualStatus;
  /** Whether a pending Inbox task still carries an unread completion dot. */
  unread?: boolean;
  /** Icon pixel size for ring / check / circle glyphs. Defaults to 13. */
  size?: number;
  className?: string;
  label?: string;
}

export function BotTaskStatusIcon({
  status,
  unread = false,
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
      ) : status === 'pending' ? (
        unread ? (
          <AttentionDot tone="done" size={dotSize} />
        ) : (
          <Circle
            size={size - 1}
            strokeWidth={1.8}
            className="text-[var(--text-tertiary)]"
            aria-hidden
          />
        )
      ) : status === 'snoozed' ? (
        <Clock
          size={size}
          strokeWidth={1.8}
          className="text-[var(--text-tertiary)]"
          aria-hidden
        />
      ) : (
        <CircleCheck
          size={size}
          strokeWidth={2}
          className="text-[var(--card-status-done)]"
          aria-hidden
        />
      )}
    </span>
  );
}
