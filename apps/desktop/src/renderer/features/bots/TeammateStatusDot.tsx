import type { ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { cn } from '@/lib/utils';
import { CountBadge } from '@/components/ui/badge';
import { TEAMMATE_AVATAR, type TeammateStatus } from '@cindy/maker-shared/teammate-status';

const COLOR: Record<Exclude<TeammateStatus, 'idle'>, string> = {
  awaiting: 'var(--card-status-awaiting)',
  error: 'var(--card-status-error)',
  running: 'var(--warning-accent)',
  done: 'var(--card-status-done)',
  unread: 'var(--card-status-done)',
};

export function TeammateStatusDot({ status, mentioned = false, inline = false, group = false }: {
  status: TeammateStatus; mentioned?: boolean; inline?: boolean; group?: boolean;
}) {
  const { t } = useTranslation();
  if (status === 'idle') return null;
  const label = [t(`bots.avatarStatus.${status}`), ...(mentioned ? [t('bots.groupChat.server.thread.hintMentioned')] : [])].join(' · ');
  const size = inline ? 16 : TEAMMATE_AVATAR.dot + 2 * TEAMMATE_AVATAR.border;
  const coreSize = inline ? 8 : TEAMMATE_AVATAR.dot;
  const mentionHighlight = group && mentioned && status !== 'awaiting' && status !== 'error';
  const neutralGroupUnread = group && !mentioned && status === 'unread';
  const backgroundColor = mentionHighlight
    ? 'var(--bot-unread-bg)'
    : neutralGroupUnread
      ? 'var(--text-secondary)'
      : COLOR[status];
  return <span role="img" aria-label={label} title={label} data-teammate-status={status} data-teammate-mention={mentioned || undefined}
    className={cn('inline-flex shrink-0 items-center justify-center rounded-full',
      !inline && 'absolute -bottom-px -right-px bg-sidebar')}
    style={{ width: size, height: size }}>
    <span aria-hidden className={cn('rounded-full', status === 'running' && !mentionHighlight && 'session-status-breathing')}
      style={{ width: coreSize, height: coreSize, backgroundColor }} />
  </span>;
}

export function TeammateRowStatus({ status, groupUnread, mentioned = false, inline = false }: {
  status: TeammateStatus; groupUnread?: number; mentioned?: boolean; inline?: boolean;
}) {
  const { t } = useTranslation();
  if (status === 'idle' || (status === 'running' && !groupUnread)) return null;
  if (groupUnread !== undefined) {
    if (status === 'awaiting') {
      return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
        <TeammateStatusDot status="awaiting" group mentioned={mentioned} inline />
      </span>;
    }
    const blueCount = groupUnread > 0 && mentioned;
    if (blueCount || (status !== 'done' && groupUnread > 0)) {
      return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
        <span data-teammate-unread-count data-teammate-mention={blueCount || undefined}>
          <CountBadge count={groupUnread} label={[t('sidebar.teammateUnreadCount', { count: groupUnread }), ...(blueCount ? [t('bots.groupChat.server.thread.hintMentioned')] : [])].join(' · ')}
            tone={blueCount ? 'unread' : 'neutral'} />
        </span>
      </span>;
    }
    if (status === 'done') {
      return <span data-teammate-row-status className={cn('pointer-events-none flex h-4 items-center justify-end', !inline && 'absolute right-2.5')}>
        <TeammateStatusDot status="done" group inline />
      </span>;
    }
    return null;
  }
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
      className="pointer-events-auto inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {neutral
        ? <ArrowUpRight size={14} aria-hidden className="text-[var(--sidebar-list-muted)]" />
        : <TeammateRowStatus status={status} inline />}
    </button>
  );
}
