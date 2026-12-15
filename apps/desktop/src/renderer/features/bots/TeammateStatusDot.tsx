import type { ReactNode } from 'react';
import { ArrowUpRight, BellOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { cn } from '@/lib/utils';
import { CountBadge } from '@/components/ui/badge';
import { TEAMMATE_AVATAR, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { ChatGroupNotificationMode } from '../../../shared/botGroupChat';

const COLOR: Record<Exclude<TeammateStatus, 'idle'>, string> = {
  awaiting: 'var(--card-status-awaiting)',
  error: 'var(--card-status-error)',
  running: 'var(--warning-accent)',
  done: 'var(--card-status-done)',
  unread: 'var(--card-status-done)',
};

export function TeammateStatusDot({
  status,
  mentioned = false,
  inline = false,
  group = false,
}: {
  status: TeammateStatus;
  mentioned?: boolean;
  inline?: boolean;
  group?: boolean;
}) {
  const { t } = useTranslation();
  if (status === 'idle') return null;
  if (group && !mentioned && status === 'unread') return null;
  const label = [
    t(`bots.avatarStatus.${status}`),
    ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
  ].join(' · ');
  const size = inline ? 16 : TEAMMATE_AVATAR.dot + 2 * TEAMMATE_AVATAR.border;
  const coreSize = inline ? 8 : TEAMMATE_AVATAR.dot;
  const mentionHighlight = group && mentioned && status !== 'awaiting' && status !== 'error';
  const backgroundColor = mentionHighlight ? 'var(--bot-unread-bg)' : COLOR[status];
  return <span role="img" aria-label={label} title={label} data-teammate-status={status} data-teammate-mention={mentioned || undefined}
    className={cn('inline-flex shrink-0 items-center justify-center rounded-full',
      !inline && 'absolute -bottom-px -right-px bg-sidebar')}
    style={{ width: size, height: size }}>
    <span aria-hidden className={cn('rounded-full', status === 'running' && !mentionHighlight && 'session-status-breathing')}
      style={{ width: coreSize, height: coreSize, backgroundColor }} />
  </span>;
}

export function TeammateRowStatus({
  status,
  groupUnread,
  mentioned = false,
  notificationMode,
  inline = false,
}: {
  status: TeammateStatus;
  groupUnread?: number;
  mentioned?: boolean;
  notificationMode?: ChatGroupNotificationMode;
  inline?: boolean;
}) {
  const { t } = useTranslation();
  if (groupUnread !== undefined) {
    const mode = notificationMode ?? 'all';
    const renderMutedIcon = (labelKey: 'none' | 'mentions') => {
      const mutedLabel = t(`bots.groupChat.server.settings.notifications.${labelKey}`);
      return (
        <span
          data-teammate-row-status
          data-teammate-muted={labelKey}
          role="img"
          aria-label={mutedLabel}
          title={mutedLabel}
          className={cn(
            'pointer-events-none flex h-4 items-center justify-end text-[var(--text-tertiary)]',
            !inline && 'absolute right-2.5',
          )}
        >
          <BellOff size={12} aria-hidden />
        </span>
      );
    };

    if (mode === 'none') {
      return renderMutedIcon('none');
    }

    const blueCount = groupUnread > 0 && mentioned;
    if (blueCount) {
      return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
        <span data-teammate-unread-count data-teammate-mention>
          <CountBadge
            count={groupUnread}
            label={[
              t('sidebar.teammateUnreadCount', { count: groupUnread }),
              t('bots.groupChat.server.thread.hintMentioned'),
            ].join(' · ')}
            tone="unread"
          />
        </span>
      </span>;
    }

    if (mode === 'mentions') {
      return renderMutedIcon('mentions');
    }

    if (groupUnread > 0) {
      return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
        <span data-teammate-unread-count>
          <CountBadge
            count={groupUnread}
            label={t('sidebar.teammateUnreadCount', { count: groupUnread })}
            tone="neutral"
          />
        </span>
      </span>;
    }
    return null;
  }

  if (status === 'idle' || status === 'running') return null;
  return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
    <TeammateStatusDot status={status} mentioned={mentioned} inline />
  </span>;
}

export function TeammateRunningPreview({ children }: { children: ReactNode }) {
  return <span data-teammate-running-preview className="flex min-w-0 flex-1 items-center gap-1 text-12 leading-4 text-[var(--status-bar-accent)]">
    <span aria-hidden className="session-status-breathing inline-flex shrink-0"><RunningSparkle size={11} /></span>
    <span className="min-w-0 flex-1 truncate">{children}</span>
  </span>;
}

export function TeammateTaskStatusAction({ status, title, neutral = false, onOpen }: {
  status: 'awaiting' | 'error' | 'done'; title: string; neutral?: boolean; onOpen: () => void;
}) {
  const { t } = useTranslation();
  const label = [t(`bots.avatarStatus.${status}`), title].filter(Boolean).join(' · ');
  return (
    <button type="button" aria-label={label} title={label} onClick={onOpen}
      className="pointer-events-auto inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {neutral
        ? <ArrowUpRight size={14} aria-hidden className="text-[var(--sidebar-list-muted)]" />
        : <TeammateRowStatus status={status} inline />}
    </button>
  );
}
