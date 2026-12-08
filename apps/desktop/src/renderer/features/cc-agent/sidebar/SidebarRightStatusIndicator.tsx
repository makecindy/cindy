import { useTranslation } from 'react-i18next';
import { CircleDashed } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { SidebarRightStatusKind } from './sidebarRightStatus';

export function SidebarRightStatusIndicator({
  kind,
  isActive,
  className,
}: {
  kind: Exclude<SidebarRightStatusKind, 'time'>;
  isActive: boolean;
  className?: string;
}) {
  const { t } = useTranslation();

  if (kind === 'running') {
    return (
      <Spinner
        data-sidebar-right-status={kind}
        role="img"
        size={12}
        strokeWidth={2}
        className={cn(
          'size-4',
          isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
          className,
        )}
        aria-label={t('ccAgent.sidebar.status.running', 'Running')}
        title={t('ccAgent.sidebar.status.running', 'Running')}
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
        role="img"
        className={cn('inline-flex size-4 items-center justify-center', className)}
        aria-label={queuedLabel}
        title={queuedLabel}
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

  return (
    <span
      data-sidebar-right-status={kind}
      role="img"
      className={cn('inline-flex size-4 items-center justify-center', className)}
      aria-label={label}
      title={label}
    >
      <span className="size-2 rounded-full" style={{ backgroundColor: color }} aria-hidden />
    </span>
  );
}
