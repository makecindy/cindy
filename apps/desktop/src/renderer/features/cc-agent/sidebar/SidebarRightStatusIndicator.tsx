import { useTranslation } from 'react-i18next';
import { CircleDashed } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { SidebarRightStatusKind } from './sidebarRightStatus';

export function SidebarRightStatusIndicator({
  kind,
  isActive,
  className,
  decorative = false,
  showLabel = false,
}: {
  kind: Exclude<SidebarRightStatusKind, 'time'>;
  isActive: boolean;
  className?: string;
  decorative?: boolean;
  showLabel?: boolean;
}) {
  const { t } = useTranslation();
  const stateProps = (label: string) =>
    decorative
      ? { 'aria-hidden': true as const }
      : { role: 'img' as const, 'aria-label': label, title: label };

  if (kind === 'running') {
    const runningLabel = t('ccAgent.sidebar.status.running', 'Running');
    return (
      <Spinner
        data-sidebar-right-status={kind}
        {...stateProps(runningLabel)}
        size={12}
        strokeWidth={2}
        className={cn('size-4 text-[var(--status-bar-accent)]', className)}
      />
    );
  }

  if (kind === 'queued' || kind === 'auto-continue') {
    const queuedLabel = kind === 'auto-continue'
      ? t('ccAgent.sidebar.status.autoContinuePending', 'Waiting to continue automatically')
      : t('newChat.pendingQueue.queued', 'Queued');
    return (
      <span
        data-sidebar-right-status={kind}
        {...stateProps(queuedLabel)}
        className={cn('inline-flex size-4 items-center justify-center', className)}
      >
        <CircleDashed
          size={13}
          strokeWidth={1.75}
          aria-hidden
          className={cn(
            isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
          )}
        />
      </span>
    );
  }

  const label =
    kind === 'error'
      ? t('ccAgent.sidebar.status.error', 'Failed — click to view')
      : kind === 'awaiting'
        ? t('ccAgent.sidebar.status.needsAttention', 'Awaiting your input')
        : t('ccAgent.sidebar.status.done', 'Completed — click to view');
  const color =
    kind === 'error'
      ? 'var(--card-status-error)'
      : kind === 'awaiting'
        ? 'var(--card-status-awaiting)'
        : 'var(--card-status-done)';

  if (showLabel && (kind === 'awaiting' || kind === 'error')) {
    return (
      <span
        data-sidebar-right-status={kind}
        data-session-tint={kind}
        {...stateProps(label)}
        className={cn('session-status-label whitespace-nowrap text-xs font-medium', className)}
      >
        {kind === 'error'
          ? t('ccAgent.sidebar.status.errorShort')
          : t('ccAgent.sidebar.status.needsAttentionShort')}
      </span>
    );
  }

  return (
    <span
      data-sidebar-right-status={kind}
      {...stateProps(label)}
      className={cn('inline-flex size-4 items-center justify-center', className)}
    >
      <span className="size-2 rounded-full" style={{ backgroundColor: color }} aria-hidden />
    </span>
  );
}
