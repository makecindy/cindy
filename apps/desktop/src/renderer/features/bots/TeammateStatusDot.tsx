import type { ReactNode } from 'react';
import { BellOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { cn } from '@/lib/utils';
import { CountBadge } from '@/components/ui/badge';
import {
  TEAMMATE_AVATAR,
  formatTeammateUnreadBadgeCount,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';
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
  unreadCount,
  mutedUnread = false,
}: {
  status: TeammateStatus;
  mentioned?: boolean;
  inline?: boolean;
  group?: boolean;
  unreadCount?: number;
  mutedUnread?: boolean;
}) {
  const { t } = useTranslation();
  const formattedCount = !inline && group && unreadCount !== undefined
    ? formatTeammateUnreadBadgeCount(unreadCount)
    : null;
  const urgentStatus = status === 'awaiting' || status === 'error';

  if (!inline && group && !urgentStatus && formattedCount) {
    const countLabel = [
      t('sidebar.teammateUnreadMessageCount', { count: unreadCount }),
      ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
    ].join(' · ');
    const isOverflow = formattedCount.length >= 3;
    const hasTrailingPlus = formattedCount.endsWith('+');
    const countDigits = hasTrailingPlus ? formattedCount.slice(0, -1) : formattedCount;
    return (
      <span
        role="img"
        aria-label={countLabel}
        title={countLabel}
        data-teammate-status={status === 'idle' ? 'unread' : status}
        data-teammate-unread-count
        data-teammate-mention={mentioned || undefined}
        className={cn(
          'teammate-unread-pill pointer-events-none shrink-0',
          formattedCount.length === 1 && 'teammate-unread-pill-single',
          isOverflow && 'teammate-unread-pill-overflow',
          mentioned && 'teammate-unread-pill-mention',
        )}
      >
        <span aria-hidden>
          {countDigits}
          {hasTrailingPlus ? <span className="teammate-unread-pill-plus">+</span> : null}
        </span>
      </span>
    );
  }

  if (!inline && group && !urgentStatus && mutedUnread) {
    const mutedLabel = t('bots.groupChat.server.settings.notifications.mentions');
    return (
      <span
        role="img"
        aria-label={mutedLabel}
        title={mutedLabel}
        data-teammate-status="unread"
        data-teammate-muted-unread
        className="teammate-muted-unread-dot pointer-events-none shrink-0"
      />
    );
  }

  if (status === 'idle') return null;
  const label = [
    t(`bots.avatarStatus.${status}`),
    ...(group && unreadCount && unreadCount > 0 ? [t('sidebar.teammateUnreadMessageCount', { count: unreadCount })] : []),
    ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : []),
  ].join(' · ');
  const size = inline ? 16 : TEAMMATE_AVATAR.dot + 2 * TEAMMATE_AVATAR.border;
  const coreSize = inline ? 8 : TEAMMATE_AVATAR.dot;
  const mentionHighlight = group && mentioned && !urgentStatus;
  const groupUnreadDot = group && !mentioned && status === 'unread';
  const backgroundColor = mentionHighlight
    ? 'var(--bot-unread-bg)'
    : groupUnreadDot
      ? 'var(--bot-avatar-unread-pill-bg)'
      : COLOR[status];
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
  unreadCount = 0,
  groupUnread,
  mentioned = false,
  notificationMode,
  inline = false,
}: {
  status: TeammateStatus;
  unreadCount?: number;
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
              t('sidebar.teammateUnreadMessageCount', { count: groupUnread }),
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
            label={t('sidebar.teammateUnreadMessageCount', { count: groupUnread })}
            tone="neutral"
          />
        </span>
      </span>;
    }
    return null;
  }

  const showDot = status === 'awaiting' || status === 'error' || (unreadCount <= 0 && (status === 'done' || status === 'unread'));
  if (!showDot && unreadCount <= 0) return null;
  return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end gap-1', !inline && 'absolute right-2.5')}>
    {showDot ? <TeammateStatusDot status={status} mentioned={mentioned} inline /> : null}
    {unreadCount > 0 ? <span data-teammate-unread-count>
      <CountBadge count={unreadCount} label={t('sidebar.teammateUnreadMessageCount', { count: unreadCount })} tone="neutral" />
    </span> : null}
  </span>;
}

export function TeammateRunningPreview({ children }: { children: ReactNode }) {
  return <span data-teammate-running-preview className="flex min-w-0 flex-1 items-center gap-1 text-12 leading-4 text-[var(--status-bar-accent)]">
    <span aria-hidden className="session-status-breathing inline-flex shrink-0"><RunningSparkle size={11} /></span>
    <span className="min-w-0 flex-1 truncate">{children}</span>
  </span>;
}
