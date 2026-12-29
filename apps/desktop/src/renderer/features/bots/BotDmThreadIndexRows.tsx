import { useTranslation } from 'react-i18next';

import { MessageRelativeTimeText } from '@/components/chat/MessageRelativeTimeText';
import { cn } from '@/lib/utils';
import { useHiddenMarks } from '@/components/sidebar/localUnread';
import { remainingMessages } from './sidebarUnread';
import { formatBotUnreadBadge } from './botListDisplay';
import type { BotSessionProjection } from './botStore';

export type IndexedTopic = Pick<BotSessionProjection, 'title' | 'updatedAt' | 'unreadMessageIds' | 'unreadCount' | 'lastMessagePreview' | 'lastMessageAt'>
  & { sessionId: string };

const topicTime = (topic: IndexedTopic) => topic.lastMessageAt ?? topic.updatedAt;

export function BotDmThreadIndexRows<T extends IndexedTopic>({ topics, openingSessionId, onOpen }: {
  topics: readonly T[];
  openingSessionId?: string | null;
  onOpen: (topic: T) => void;
}) {
  const { t } = useTranslation();
  const hidden = useHiddenMarks();
  const ordered = [...topics].sort((a, b) =>
    Number((b.unreadCount ?? 0) > 0) - Number((a.unreadCount ?? 0) > 0) || topicTime(b) - topicTime(a));
  return ordered.map((topic) => {
    const time = topicTime(topic);
    const unread = remainingMessages('topic', topic.sessionId, topic.unreadCount ?? 0, topic.unreadMessageIds, hidden);
    return (
      <button key={topic.sessionId} type="button" data-topic-session={topic.sessionId} onClick={() => onOpen(topic)}
        aria-busy={topic.sessionId === openingSessionId || undefined}
        className="block w-full rounded-lg px-2.5 py-2 text-left hover:bg-[var(--surface-hover)] aria-busy:bg-[var(--surface-hover)]">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn('min-w-0 flex-1 truncate text-13 leading-[1.54] text-[var(--text-primary)]', unread > 0 && 'font-medium')}>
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
          <span className="mt-0.5 block truncate text-12 leading-[1.333] text-[var(--text-secondary)]">{topic.lastMessagePreview}</span>
        ) : null}
      </button>
    );
  });
}
