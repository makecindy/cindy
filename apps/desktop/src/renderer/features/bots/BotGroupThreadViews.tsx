import { useThreadMarks } from './sidebarUnread';
import { useId, type ReactNode } from 'react';
import { ChevronRight, CornerDownRight, Lock, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatBotMessageGroupTime } from '@cindy/maker-shared/botTimeline';
import { MarkdownRenderer, type MarkdownInlineAttachmentInfo } from '@/components/chat/MarkdownRenderer';
import { SessionQuickSendProvider } from '@/components/chat/SessionQuickSendContext';
import { CHAT_BODY_CLASS } from '@/components/chat/chatChrome';
import { MessageRelativeTimeText } from '@/components/chat/MessageRelativeTimeText';
import { formatAbsolute } from '@/hooks/useRelativeTime';
import { SHARE_EXCLUDE_ATTR, SHARE_MESSAGE_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';
import {
  parseBotGroupSelectionQuotes,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupThreadPreviewReply,
  type BotGroupThreadShareView,
} from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { BotGroupSelectionQuoteBlock } from './BotGroupQuote';
import { GroupPluginCard, useGroupPluginPreview, useGroupPluginSummary } from './GroupPluginShare';

const key = (name: string) => `bots.groupChat.server.thread.${name}`;
const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';
const TOPIC_FOOTER_CHIP = 'inline-flex shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-medium text-[var(--text-primary)]';

export function findThreadMessageElement(container: HTMLElement | null, messageId: string) {
  return [...container?.querySelectorAll<HTMLElement>(`[${SHARE_MESSAGE_ATTR}]`) ?? []]
    .find(element => element.getAttribute(SHARE_MESSAGE_ATTR) === messageId)
    ?? [...container?.querySelectorAll<HTMLElement>('[data-bot-group-message-id]') ?? []]
      .find(element => element.dataset.botGroupMessageId === messageId)
    ?? null;
}

function memberFor(members: readonly BotGroupMemberView[], botId: string | null) {
  return botId ? members.find(member => member.botId === botId) : undefined;
}

function ReplySummary({ reply }: { reply: BotGroupThreadPreviewReply }) {
  const { t } = useTranslation();
  const summary = useGroupPluginSummary(reply.text);
  if (summary) return <>{summary}</>;
  const first = reply.attachments[0];
  if (!first) return <span className="italic">{t(key('emptyReply'))}</span>;
  const label = t(key(first.category === 'image' ? 'image' : 'file'));
  return <>{reply.attachments.length > 1 ? t(key('attachmentsSummary'), { label, name: first.name, count: reply.attachments.length }) : `${label} · ${first.name}`}</>;
}

export function BotGroupThreadPreview({ groupId, message, members, onOpen, active = false, variant = 'default', tone = 'assistant' }: {
  groupId?: string;
  message: BotGroupMessageView; members: readonly BotGroupMemberView[]; onOpen: () => void; active?: boolean;
  variant?: 'default' | 'in-bubble';
  tone?: 'assistant' | 'user';
}) {
  const { t, i18n } = useTranslation();
  const linesId = useId();
  const count = message.replyCount ?? 0;
  const replies = message.threadPreview?.replies ?? [];
  const latestAt = replies.at(-1)?.createdAt;
  const unread = useThreadMarks(groupId, message.id, message.threadUnread);
  const lastReplyAt = !unread.count && latestAt !== undefined ? latestAt : undefined;
  const lastReplyIso = lastReplyAt !== undefined ? new Date(lastReplyAt).toISOString() : undefined;
  if (count <= 0) return null;
  const repliers = message.threadPreview?.responders ?? replies.filter((reply, index) =>
    replies.findIndex(other => (other.authorBotId ?? other.authorName) === (reply.authorBotId ?? reply.authorName)) === index).slice(-3);
  const inBubble = variant === 'in-bubble';
  const avatarRing = inBubble
    ? (active
      ? (tone === 'user'
        ? 'ring-[color-mix(in_srgb,var(--msg-user-bg)_92%,var(--focus-ring))]'
        : 'ring-[color-mix(in_srgb,var(--surface-elevated)_92%,var(--focus-ring))]')
      : (tone === 'user' ? 'ring-[var(--msg-user-bg)]' : 'ring-[var(--surface-elevated)]'))
    : (active ? 'ring-[color-mix(in_srgb,var(--surface)_91%,var(--focus-ring))]' : 'ring-[var(--surface)]');
  return (
    <button type="button" data-thread-preview={message.id} data-thread-variant={inBubble ? 'in-bubble' : undefined} data-thread-active={active ? 'true' : undefined} {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      aria-label={t(key('open'), { count })}
      aria-expanded={active ? true : undefined}
      aria-describedby={replies.length ? linesId : undefined}
      title={inBubble && lastReplyIso ? formatAbsolute(lastReplyIso) : undefined}
      onClick={onOpen}
      className={cn(
        'group/thread flex select-none items-center text-left',
        inBubble
          ? cn(
            'bot-group-thread-in-bubble min-h-7 w-fit max-w-full gap-2 self-start rounded-lg text-13 leading-[1.54] transition-colors duration-[var(--motion-fast)]',
            active
              ? 'bg-[color-mix(in_srgb,var(--focus-ring)_12%,transparent)] hover:bg-[color-mix(in_srgb,var(--focus-ring)_16%,transparent)]'
              : 'hover:bg-[var(--surface-hover-soft)]',
          )
          : 'min-h-6 min-w-0 max-w-full flex-wrap self-stretch gap-2 rounded-full text-13 leading-5',
        FOCUS,
      )}>
      {repliers.length ? (
        <span aria-hidden className="flex shrink-0 items-center -space-x-1.5">
          {repliers.map(reply => {
            const member = memberFor(members, reply.authorBotId);
            return <BotAvatar key={reply.id} size="xs" className={cn(
              inBubble ? 'h-[21px] w-[21px] text-11 ring-[1.5px]' : 'h-[18px] w-[18px] text-11 ring-2',
              avatarRing,
            )}
              bot={{ name: reply.authorName, avatar: member?.avatar ?? null, avatarUrl: member?.avatarUrl, avatarColor: member?.avatarColor ?? null }} />;
          })}
        </span>
      ) : (
        <MessageSquare
          size={inBubble ? 14 : 13}
          aria-hidden
          className={cn(
            'shrink-0 text-[var(--text-tertiary)]',
            inBubble && cn('transition-colors duration-[var(--motion-fast)]', active ? 'text-[var(--text-secondary)]' : 'group-hover/thread:text-[var(--text-secondary)]'),
          )}
        />
      )}
      <span className={cn(
        'shrink-0 font-medium',
        inBubble
          ? cn(
            'transition-colors duration-[var(--motion-fast)]',
            active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)] group-hover/thread:text-[var(--text-primary)] group-focus-visible/thread:text-[var(--text-primary)]',
          )
          : 'text-[var(--text-primary)] underline-offset-[3px] group-hover/thread:underline group-focus-visible/thread:underline group-active/thread:underline',
      )}>
        {t('bots.groupChat.server.replyCount', { count })}
      </span>
      {!inBubble && lastReplyAt !== undefined ? (
        <time className="min-w-0 truncate text-12 text-[var(--text-tertiary)]" dateTime={lastReplyIso} title={formatAbsolute(lastReplyIso)}>
          {formatBotMessageGroupTime(lastReplyAt, i18n.language)}
        </time>
      ) : null}
      {inBubble ? (
        <ChevronRight
          size={14}
          strokeWidth={1.9}
          aria-hidden
          className={cn(
            '-ml-1 shrink-0 transition-[color,transform] duration-[var(--motion-fast)]',
            active
              ? 'text-[var(--text-secondary)]'
              : 'text-[var(--text-tertiary)] group-hover/thread:translate-x-0.5 group-hover/thread:text-[var(--text-secondary)] group-focus-visible/thread:text-[var(--text-secondary)]',
          )}
        />
      ) : null}
      {replies.length ? (
        <span id={linesId} className="sr-only">
          {replies.slice(-2).map(reply => <span key={reply.id}>{reply.authorName}: <ReplySummary reply={reply} />. </span>)}
        </span>
      ) : null}
    </button>
  );
}

function TopicReplyLine({ reply, members, language }: {
  reply: BotGroupThreadPreviewReply; members: readonly BotGroupMemberView[]; language: string;
}) {
  const member = memberFor(members, reply.authorBotId);
  const createdAt = new Date(reply.createdAt).toISOString();
  return (
    <span data-topic-reply-preview={reply.id} className="flex w-full min-w-0 items-center gap-1.5 text-13 leading-[1.54]">
      <span aria-hidden className="flex shrink-0">
        <BotAvatar size="xs" className="h-[18px] w-[18px] text-11"
          bot={{ name: reply.authorName, avatar: member?.avatar ?? null, avatarUrl: member?.avatarUrl, avatarColor: member?.avatarColor ?? null }} />
      </span>
      <span className="min-w-0 max-w-[40%] shrink-0 truncate font-semibold text-[var(--text-primary)]">{reply.authorName}</span>
      <span className="sr-only">: </span>
      <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]"><ReplySummary reply={reply} /></span>
      <span className="sr-only">, </span>
      <time className="ml-auto min-w-0 max-w-[30%] shrink-0 truncate pl-1 text-12 tabular-nums text-[var(--text-tertiary)]" dateTime={createdAt} title={formatAbsolute(createdAt)}>
        {formatBotMessageGroupTime(reply.createdAt, language)}
      </time>
      <span className="sr-only">. </span>
    </span>
  );
}

export function BotGroupTopicCardFooter({ groupId, message, members, onOpen, active = false }: {
  groupId?: string;
  message: BotGroupMessageView; members: readonly BotGroupMemberView[]; onOpen: () => void; active?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const linesId = useId();
  const count = message.replyCount ?? 0;
  const replies = message.threadPreview?.replies ?? [];
  const { count: unreadCount, mentioned: unreadMentioned } = useThreadMarks(groupId, message.id, message.threadUnread);
  const latestReplies = count > 0 ? replies.slice(-Math.min(2, count)) : [];

  if (count <= 0) {
    return (
      <button
        type="button"
        data-testid="bot-group-topic-reply-bar"
        data-thread-active={active ? 'true' : undefined}
        {...{ [SHARE_EXCLUDE_ATTR]: '' }}
        aria-label={t('bots.groupChat.topicCard.replyTopic')}
        aria-expanded={active ? true : undefined}
        onClick={onOpen}
        className={cn(
          'group/topic-footer flex w-full min-w-0 select-none items-center justify-between gap-3 border-t px-4 py-2.5 text-left text-12 leading-[1.667] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] sm:px-5',
          active
            ? 'border-[color-mix(in_srgb,var(--focus-ring)_24%,var(--border-default))] bg-[color-mix(in_srgb,var(--focus-ring)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--focus-ring)_12%,transparent)]'
            : 'border-[var(--border-default)] hover:bg-[var(--surface-hover-soft)]',
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {message.locked ? (
            <>
              <Lock size={13} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="text-12 text-[var(--text-tertiary)]">
                {t('bots.groupChat.topicCard.lockedBadge')}
              </span>
            </>
          ) : (
            <>
              <MessageSquare size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)] transition-colors group-hover/topic-footer:text-[var(--text-secondary)]" />
              <span className="text-12 text-[var(--text-secondary)] transition-colors group-hover/topic-footer:text-[var(--text-primary)]">
                {t('bots.groupChat.topicCard.replyTopic')}
              </span>
            </>
          )}
        </span>
      </button>
    );
  }

  return (
    <div className="min-w-0 px-4 pb-3.5 sm:px-5 sm:pb-4" {...{ [SHARE_EXCLUDE_ATTR]: '' }}>
      <button
        type="button"
        data-testid="bot-group-topic-reply-bar"
        data-thread-preview={message.id}
        data-thread-active={active ? 'true' : undefined}
        aria-label={t(key('open'), { count })}
        aria-expanded={active ? true : undefined}
        aria-describedby={latestReplies.length ? linesId : undefined}
        onClick={onOpen}
        className={cn(
          'flex w-full min-w-0 select-none flex-col gap-1.5 rounded-lg px-3 py-2 text-left text-12 leading-[1.667] transition-colors duration-[var(--motion-fast)]',
          active
            ? 'bg-[color-mix(in_srgb,var(--focus-ring)_10%,var(--surface))] hover:bg-[color-mix(in_srgb,var(--focus-ring)_14%,var(--surface))]'
            : 'bg-[var(--surface)] hover:bg-[color-mix(in_srgb,var(--surface-hover)_45%,var(--surface))]',
          FOCUS,
        )}
      >
        <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 font-medium tabular-nums text-[var(--text-primary)]">
            {t('bots.groupChat.server.replyCount', { count })}
          </span>
          {message.locked ? (
            <span data-testid="bot-group-topic-locked" className="inline-flex shrink-0 items-center gap-1 text-[var(--text-tertiary)]">
              <Lock size={12} aria-hidden />
              {t('bots.groupChat.topicCard.lockedBadge')}
            </span>
          ) : null}
          {unreadMentioned ? (
            <span data-testid="bot-group-topic-unread-mention" className={cn(TOPIC_FOOTER_CHIP, 'gap-1')}>
              <span aria-hidden className="size-1.5 rounded-full bg-[var(--bot-unread-bg)]" />
              {t('bots.groupChat.server.thread.mentionedYou')}
            </span>
          ) : null}
          {unreadCount > 0 ? (
            <span data-testid="bot-group-topic-unread-count" className={cn(TOPIC_FOOTER_CHIP, 'tabular-nums')}>
              {t('bots.groupChat.server.thread.newReplies', { count: unreadCount })}
            </span>
          ) : null}
        </span>
        {latestReplies.length ? (
          <span id={linesId} data-testid="bot-group-topic-reply-preview" className="flex w-full min-w-0 flex-col gap-1">
            {latestReplies.map(reply => <TopicReplyLine key={reply.id} reply={reply} members={members} language={i18n.language} />)}
          </span>
        ) : null}
      </button>
    </div>
  );
}

export function botGroupThreadShareLabel(share: BotGroupThreadShareView, t: (key: string, options?: Record<string, unknown>) => string) {
  if (share.status !== 'available') return t(key('sharedReply'));
  return share.sharedByAuthor ? t(key('alsoSent')) : t(key('sharedReplyFrom'), { name: share.authorName });
}

export function BotGroupThreadShareQuote({ share, members, attachments, onOpenThread, inset = false, richScope, sidebarSessionId, corner, resolveInlineAttachment, onOpenInlineAttachment, pluginShares }: {
  pluginShares?: boolean;
  richScope?: string;
  sidebarSessionId?: string;
  corner?: ReactNode;
  share: BotGroupThreadShareView; members: readonly BotGroupMemberView[]; attachments: ReactNode;
  onOpenThread?: () => void;
  inset?: boolean;
  resolveInlineAttachment?: (attachmentId: string) => MarkdownInlineAttachmentInfo | null;
  onOpenInlineAttachment?: (attachmentId: string, trigger: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  const createdAt = share.createdAt ? new Date(share.createdAt).toISOString() : undefined;
  const member = memberFor(members, share.authorBotId);
  const available = share.status === 'available';
  const { quotes, body: source } = share.authorKind === 'user' ? parseBotGroupSelectionQuotes(share.content) : { quotes: [], body: share.content };
  const preview = useGroupPluginPreview(source, !!pluginShares && available && (share.authorKind === 'user' || share.authorKind === 'bot'), share.pluginCard);
  const body = preview?.caption ?? source;
  return (
    <figure className={cn('relative flex w-full min-w-0 flex-col gap-1.5 px-3 py-2.5',
      inset ? 'rounded-lg bg-[var(--surface)]' : 'max-w-[560px] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]')}>
      {corner}
      {available ? (
        <>
          <figcaption className="flex min-w-0 select-none items-center gap-2 text-12 text-[var(--text-tertiary)]">
            {share.sharedByAuthor ? null : <>
              <BotAvatar size="xs" bot={{ name: share.authorName, avatar: member?.avatar ?? null, avatarUrl: member?.avatarUrl, avatarColor: member?.avatarColor ?? null }} />
              <span className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]">{share.authorName}</span>
            </>}
            {createdAt ? <time dateTime={createdAt} title={formatAbsolute(createdAt)} className="shrink-0"><MessageRelativeTimeText createdAt={createdAt} /></time> : null}
            {share.edited ? <span className="shrink-0">{t(key('edited'))}</span> : null}
          </figcaption>
          {share.content.trim() ? (
            <blockquote className={`min-w-0 break-words text-[var(--msg-assistant-text)] ${CHAT_BODY_CLASS}`}>
              {quotes.map((quote, index) => <BotGroupSelectionQuoteBlock key={index} quote={quote} />)}
              {body ? <SessionQuickSendProvider value={null}>
                <div data-selection-quote-body="" data-selection-quote-author={share.authorName || undefined}>
                <MarkdownRenderer workingDir="" content={body} allowPrivilegedLinks={false}
                  currentSessionId={sidebarSessionId}
                  resolveInlineAttachment={resolveInlineAttachment}
                  onOpenInlineAttachment={onOpenInlineAttachment}
                  preserveGroupMessageLines={share.authorKind === 'user'}
                  renderRichAnswers={share.authorKind === 'bot'} streamFadeKey={`group:${richScope}:${share.messageId}`} />
                </div>
              </SessionQuickSendProvider> : null}
              {preview && <GroupPluginCard {...preview} />}
            </blockquote>
          ) : null}
          {attachments}
        </>
      ) : (
        <p role={share.status === 'loading' ? 'status' : undefined} className="text-13 text-[var(--text-tertiary)]">
          {t(key(share.status === 'loading' ? 'loadingSource' : 'sourceUnavailable'))}
        </p>
      )}
      {onOpenThread && available ? <button type="button" onClick={onOpenThread} {...{ [SHARE_EXCLUDE_ATTR]: '' }}
        className={cn('-ml-1.5 inline-flex min-h-6 w-fit select-none items-center gap-1 rounded-full px-1.5 text-12 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]', FOCUS)}>
        <CornerDownRight size={12} aria-hidden />
        {t(key('viewThread'))}
      </button> : null}
    </figure>
  );
}
