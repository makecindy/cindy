import { Circle, CircleCheck, Clock } from 'lucide-react';
import type { PartnerTaskStatus } from '@cindy/maker-shared/partner-workspace-tasks';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export type BotTaskVisualStatus = PartnerTaskStatus;

export function botTaskStatusLabelKey(
  status: Exclude<BotTaskVisualStatus, null>,
  unread?: boolean,
): string;
export function botTaskStatusLabelKey(
  status: BotTaskVisualStatus,
  unread?: boolean,
): string | null;
export function botTaskStatusLabelKey(
  status: BotTaskVisualStatus,
  unread = false,
): string | null {
  switch (status) {
    case 'error':
      return 'bots.collab.status.failed';
    case 'awaiting':
      return 'bots.avatarStatus.awaiting';
    case 'running':
      return 'bots.workspace.inProgress';
    case 'pending':
      return unread ? 'bots.glance.unread' : 'bots.workspace.canContinue';
    case 'snoozed':
      return 'ccAgent.sidebar.inbox.snoozed';
    case 'done':
      return 'bots.workspace.done';
    case null:
      return null;
  }
}

export interface BotTaskStatusIconProps {
  status: BotTaskVisualStatus;
  unread?: boolean;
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
