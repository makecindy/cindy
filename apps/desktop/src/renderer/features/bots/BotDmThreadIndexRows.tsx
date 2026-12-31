import { useId, useLayoutEffect, useRef } from 'react';
import { Pin } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { compareDmTopics } from '@cindy/maker-shared';

import { MessageRelativeTimeText } from '@/components/chat/MessageRelativeTimeText';
import { cn } from '@/lib/utils';
import { useHiddenMarks } from '@/components/sidebar/localUnread';
import { remainingMessages } from './sidebarUnread';
import { formatBotUnreadBadge } from './botListDisplay';
import type { BotSessionProjection } from './botStore';
import type { DmTopicPinControls } from './BotDmTopicRename';

export type IndexedTopic = Pick<BotSessionProjection, 'title' | 'updatedAt' | 'unreadMessageIds' | 'unreadCount' | 'lastMessagePreview' | 'lastMessageAt'>
  & { sessionId: string };

const topicTime = (topic: IndexedTopic) => topic.lastMessageAt ?? topic.updatedAt;

export function BotDmThreadIndexRows<T extends IndexedTopic>({ topics, pins, pinDisabled, openingSessionId, onOpen, onTogglePin }: {
  topics: readonly T[];
  openingSessionId?: string | null;
  onOpen: (topic: T) => void;
} & Partial<DmTopicPinControls>) {
  const { t } = useTranslation();
  const hidden = useHiddenMarks();
  const listId = useId();
  const toggled = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = toggled.current;
    toggled.current = null;
    if (button && document.activeElement === document.body) button.focus({ preventScroll: true });
  }, [pins, pinDisabled]);
  const ordered = topics
    .map((topic) => ({ topic, pinnedAt: pins?.get(topic.sessionId), unread: (topic.unreadCount ?? 0) > 0, at: topicTime(topic) }))
    .sort(compareDmTopics);
  return ordered.map(({ topic, pinnedAt, at: time }) => {
    const unread = remainingMessages('topic', topic.sessionId, topic.unreadCount ?? 0, topic.unreadMessageIds, hidden);
    const pinned = Boolean(pinnedAt);
    const titleId = `${listId}-${topic.sessionId}`;
    return (
      <div key={topic.sessionId} data-topic-row className="group/topic relative">
        <button type="button" data-topic-session={topic.sessionId} onClick={() => onOpen(topic)}
          aria-busy={topic.sessionId === openingSessionId || undefined}
          className="block w-full rounded-lg px-2.5 py-2 text-left group-hover/topic:bg-[var(--surface-hover)] aria-busy:bg-[var(--surface-hover)]">
          <span className="flex min-w-0 items-center gap-2">
            <span id={titleId} className={cn('min-w-0 flex-1 truncate text-13 leading-[1.54] text-[var(--text-primary)]', unread > 0 && 'font-medium')}>
              {topic.title || t('bots.groupChat.server.topic')}
            </span>
            {unread > 0 ? (
              <span role="img" aria-label={t('sidebar.teammateUnreadMessageCount', { count: unread })} data-topic-unread
                className="flex shrink-0 items-center gap-1 text-11 font-medium tabular-nums text-[var(--text-primary)]">
                <span aria-hidden className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />
                <span aria-hidden>{formatBotUnreadBadge(unread)}</span>
              </span>
            ) : null}
            <span className="shrink-0 whitespace-nowrap text-11 tabular-nums text-[var(--text-tertiary)]">
              <MessageRelativeTimeText createdAt={time === -Infinity ? undefined : new Date(time).toISOString()} />
            </span>
          </span>
          {topic.lastMessagePreview ? (
            <span className={cn('mt-0.5 block truncate text-12 leading-[1.333] text-[var(--text-secondary)]', onTogglePin && 'pr-7')}>
              {topic.lastMessagePreview}
            </span>
          ) : onTogglePin ? <span aria-hidden className="mt-0.5 block h-4" /> : null}
        </button>
        {onTogglePin && (
          <button
            type="button"
            data-topic-pin={topic.sessionId}
            aria-label={t(pinned ? 'ccAgent.sidebar.sessionMenu.unpin' : 'ccAgent.sidebar.sessionMenu.pin')}
            aria-describedby={titleId}
            disabled={pinDisabled}
            onClick={(event) => {
              toggled.current = event.detail === 0 ? event.currentTarget : null;
              onTogglePin(topic.sessionId, !pinned);
            }}
            className={cn(
              'absolute bottom-1 right-[5px] flex size-6 items-center justify-center rounded-full transition-opacity duration-[var(--motion-fast)] enabled:hover:bg-[var(--surface-chip)] enabled:hover:text-[var(--text-primary)] disabled:cursor-default disabled:text-[var(--text-disabled)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] motion-reduce:transition-none',
              pinned
                ? 'text-[var(--text-tertiary)]'
                : 'text-[var(--text-secondary)] opacity-0 group-has-[:focus-visible]/topic:opacity-100 group-hover/topic:opacity-100',
            )}
          >
            <Pin size={13} aria-hidden fill={pinned ? 'currentColor' : 'none'} />
          </button>
        )}
      </div>
    );
  });
}
