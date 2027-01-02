import { memberContextMenuHandlers } from './BotGroupMemberContextMenu';
import { BotGroupProcess, resolveOpenableBotGroupProcessOrigin } from './BotGroupProcess';
import { ArrowUpRight, Bot, FileText } from 'lucide-react';
import { UNSAFE_NavigationContext } from 'react-router-dom';
import { useDelayedFlag } from '@/features/cc-agent/workdir-browse/hooks/useDelayedFlag';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { useBotProfiles } from './botStore';
import { useCompanionCloud } from './companionCloudStore';
import { canMentionBotGroupMember, groupShareSpeaker } from '@cindy/maker-shared/botGroupPresentation';
import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { countPasteLines, isLongPasteText } from '@/components/new-chat/longPasteText';
import type { BotGroupAuthorKind, BotGroupChatMode, BotGroupExecutionFailureView } from '@cindy/maker-shared/botGroupChat';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import {
  memo,
  useContext,
  useMemo,
  useEffect,
  useState,
  useLayoutEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, CircleAlert, CornerDownRight, Lock, RefreshCcw } from 'lucide-react';
import { BotGroupCapabilityNotice } from './BotGroupCapabilityNotice';
import { BotGroupViewSessionContext } from './botGroupViewSessionContext';
import { BotGroupMessageEditBox } from './BotGroupMessageEditBox';
import { BotGroupThreadPreview, BotGroupThreadShareQuote, BotGroupTopicCardFooter, botGroupThreadShareLabel } from './BotGroupThreadViews';
import type { BotGroupInlineEditProps } from './useBotGroupMessageEdit';
import { toast } from '@/lib/toast';
import { discardFailedBotGroupSend, editBotGroupSend, retryBotGroupSend, type BotGroupOutboxEntry } from './botGroupOutbox';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import { formatBotTimelineClock, formatBotTimelineDate, formatBotTimelineInlineTime } from '@cindy/maker-shared/botTimeline';
import { GroupPluginCard, useGroupPluginPreview } from './GroupPluginShare';
import { MarkdownRenderer, type MarkdownInlineAttachmentInfo } from '@/components/chat/MarkdownRenderer';
import { ChatBubble, CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
import { SessionQuickSendProvider } from '@/components/chat/SessionQuickSendContext';
import { ShareMessageCheckbox } from '@/components/chat/ShareMessageCheckbox';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  SHARE_CONTINUED_ATTR,
  SHARE_EXCLUDE_ATTR,
  SHARE_IDENTITY_ATTR,
  SHARE_MESSAGE_ATTR,
  SHARE_SESSION_ATTR,
  SHARE_SPEAKER_ATTR,
  SHARE_STRIP_CLASS_ATTR,
} from '@/lib/shareConversationImage';
import { ChatReadReceipt } from './ChatMessageReaders';
import { cn } from '@/lib/utils';
import type {
  BotGroupAttachment,
  BotGroupMention,
  BotGroupMemberView,
  BotGroupPlanStepView,
  BotGroupPlanView,
  BotGroupQuoteDisplay,
  BotGroupQuoteView,
} from '../../../shared/botGroupChat';
import {
  botGroupSelectionQuoteDisplayText,
  isBotGroupCapabilityNoticeCode,
  isBotGroupRuntimeFailureCode,
  parseBotGroupSelectionQuotes,
  stripBotGroupAttachmentLinks,
} from '../../../shared/botGroupChat';
import { GroupMaskMessageAvatar } from './GroupMaskControls';
import { CHAT_MESSAGE_ACTIVE_THREAD_CLASS, CHAT_MESSAGE_LOCATE_TRANSITION_CLASS } from '@/components/chat/chatChrome';
import { useGroupMask, maskIdentity, useReadVisibleMention } from './groupMaskPresentation';
import { BotAvatar } from './BotAvatar';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { BotGroupMentionCard, botGroupMentionMember } from './BotGroupMentionCard';
import {
  BOT_GROUP_BOT_BROADCAST_LABELS,
  BOT_GROUP_HUMAN_BROADCAST_LABELS,
  botGroupMentionTone,
  matchesBotGroupMentionLabel,
  splitBotGroupMentionSegments,
} from './botGroupMentions';
import { BOT_GROUP_JOIN_SUMMARY_NAMES, botGroupNoticeKey } from './botGroupPresentation';
import {
  BotGroupHandoffFiles,
  BotGroupOrganizerTag,
  BotGroupPlanCard,
  BotGroupPlanEndDivider,
  type BotGroupPlanCardAction,
} from './BotGroupPlan';
import { BotGroupMessageAttachments, useBotGroupInlineAttachments } from './BotGroupMessageAttachments';
import { BotGroupQuoteBlock, BotGroupSelectionQuoteBlock } from './BotGroupQuote';
import { BotGroupInlineFailureNote, BotGroupRuntimeFailureNotice } from './BotGroupRuntimeFailureNotice';
import { BotGroupMessageTasks, BotGroupTaskCard } from './BotGroupTaskCard';
import type { BotGroupTimelineMessage } from './BotGroupTimelineModel';
import { type ChatReactionReads, useChatReactions } from './useChatReactions';
import { ChatMessageHoverActions, ChatMessageReactions } from './ChatServerControls';

const MENTION_CARD_OPEN_MS = 250;
const NO_MENTIONS: BotGroupMention = { all: false, botIds: [] };
const MENTION_CARD_CLOSE_MS = 150;

const READ_TAIL_WIDTH = 22;
const READ_TAIL_INLINE = new Set('SPAN A STRONG B EM I CODE DEL S SUB SUP MARK SMALL ABBR KBD BR TIME WBR'.split(' '));
const READ_TAIL_BLOCK = new Set('P DIV SECTION ARTICLE BLOCKQUOTE UL OL LI H1 H2 H3 H4 H5 H6 HEADER FOOTER MAIN ASIDE FIGURE FIGCAPTION DL DT DD'.split(' '));
const READ_TAIL_BLOCKED = new Set(['PRE', 'TABLE', 'IMG', 'SVG', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'HR', 'BUTTON', 'INPUT', 'TEXTAREA']);
const hasContent = (el: Element) => el.textContent?.trim() !== '' || el.querySelector('img,svg,video,audio,canvas') !== null;

function placeReadTail(root: HTMLElement): boolean {
  root.querySelectorAll('[data-read-tail]').forEach(node => node.remove());
  let block: Element = root;
  for (let depth = 0; depth < 16; depth++) {
    const children = [...block.children].filter(child => !child.hasAttribute('data-read-tail') && hasContent(child));
    const last = children.at(-1);
    if (!last) break;
    const tag = last.tagName.toUpperCase();
    if (READ_TAIL_BLOCKED.has(tag)) return false;
    if (READ_TAIL_INLINE.has(tag) || (!READ_TAIL_BLOCK.has(tag) && getComputedStyle(last).display.startsWith('inline'))) break;
    block = last;
  }
  if (block !== root && !hasContent(block)) return false;
  const tail = document.createElement('span');
  tail.setAttribute('data-read-tail', '');
  tail.setAttribute('data-share-exclude', '');
  tail.setAttribute('aria-hidden', 'true');
  tail.style.cssText = `display:inline-block;width:${READ_TAIL_WIDTH}px;height:1px;`;
  block.appendChild(tail);
  return true;
}

function ReadTailRow() {
  return <div aria-hidden {...{ [SHARE_EXCLUDE_ATTR]: '' }} className="h-5 shrink-0" />;
}

function BotGroupMessageText({ pluginCard, pluginShares, authorName, content: source, mentionLabels, members, mentions, serverBacked, authorKind, messageKey, sidebarSessionId, onRichSend, sharing, self, selfActorId, readTail = false, readableLinks = false, resolveInlineAttachment, onOpenInlineAttachment }: {
  pluginCard?: import('@cindy/maker-shared/botGroupChat').BotGroupPluginCard;
  messageKey?: string;
  sidebarSessionId?: string;
  readableLinks?: boolean;
  onRichSend?: (text: string) => Promise<boolean>;
  readTail?: boolean;
  sharing: boolean;
  self: boolean;
  pluginShares?: boolean;
  selfActorId?: string;
  authorKind?: BotGroupAuthorKind; authorName: string; content: string; mentionLabels: readonly string[]; members: readonly BotGroupMemberView[];
  mentions: BotGroupMention;
  serverBacked: boolean;
  resolveInlineAttachment?: (attachmentId: string) => MarkdownInlineAttachmentInfo | null;
  onOpenInlineAttachment?: (attachmentId: string, trigger: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  const [textPreview, setTextPreview] = useState(false);
  const { quotes, body } = useMemo(() => authorKind === 'user'
    ? parseBotGroupSelectionQuotes(source) : { quotes: [], body: source }, [authorKind, source]);
  const preview = useGroupPluginPreview(body, !!pluginShares && (authorKind === 'user' || authorKind === 'bot') && !sharing, pluginCard);
  const content = preview?.caption ?? body;
  const folded = !sharing && authorKind !== 'bot' && isLongPasteText(content);
  const sender = useMemo(() => onRichSend ? { send: onRichSend } : null, [onRichSend]);
  const ref = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<HTMLElement | null>(null);
  const [card, setCard] = useState<{ member: BotGroupMemberView; anchor: { left: number; top: number; width: number; height: number } } | null>(null);
  const hasMentions = !folded && content.includes('@');
  const groupMentionSegments = useMemo(() => {
    if (!hasMentions) return undefined;
    const [allLabel = '', allBotsLabel = ''] = mentionLabels;
    const allLabels = [allLabel, ...BOT_GROUP_HUMAN_BROADCAST_LABELS];
    const allBotsLabels = [allBotsLabel, ...BOT_GROUP_BOT_BROADCAST_LABELS];
    const labels = mentions.all ? [...mentionLabels, ...allLabels] : mentionLabels;
    const selfMember = self ? undefined : members.find(member => member.isSelf === true)
      ?? members.find(member => selfActorId !== undefined && (member.actorId === selfActorId || member.botId === selfActorId));
    return (text: string) => splitBotGroupMentionSegments(text, labels).map(segment => {
      if (!segment.mention) return segment;
      const member = mentions.allBots && matchesBotGroupMentionLabel(segment.text, allBotsLabels)
        ? undefined : botGroupMentionMember(segment.text, members, mentions, allLabel, serverBacked);
      return {
        ...segment,
        memberId: member?.botId,
        tone: botGroupMentionTone(segment.text, mentions, allLabels, allBotsLabels, member?.botId, selfMember?.botId),
      };
    });
  }, [hasMentions, mentionLabels, members, mentions, self, selfActorId, serverBacked]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const [tailRow, setTailRow] = useState(false);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !readTail) { setTailRow(false); return; }
    let applying = false;
    const apply = () => { applying = true; setTailRow(!placeReadTail(root)); observer?.takeRecords(); applying = false; };
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => { if (!applying) apply(); });
    observer?.observe(root, { childList: true, subtree: true, characterData: true });
    apply();
    return () => { observer?.disconnect(); root.querySelectorAll('[data-read-tail]').forEach(node => node.remove()); };
  }, [content, readTail, folded]);

  const schedule = (next: () => void, ms: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { timerRef.current = null; next(); }, ms);
  };
  const keepOpen = () => { if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = null; };
  const scheduleClose = () => { pendingRef.current = null; schedule(() => setCard(null), MENTION_CARD_CLOSE_MS); };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const root = ref.current;
    if (!root || !(event.target instanceof Element) || !root.contains(event.target)) return;
    const hit = event.target.closest<HTMLElement>('[data-bot-group-mention-member]');
    if (!hit) { if (pendingRef.current || card) scheduleClose(); return; }
    if (pendingRef.current === hit) return;
    const member = members.find(candidate => candidate.botId === hit.dataset.botGroupMentionMember);
    if (!member) return;
    pendingRef.current = hit;
    schedule(() => {
      if (!root.contains(hit)) return;
      const box = hit.getBoundingClientRect();
      const origin = root.getBoundingClientRect();
      setCard({ member, anchor: { left: box.left - origin.left, top: box.top - origin.top, width: box.width, height: box.height } });
    }, card ? 0 : MENTION_CARD_OPEN_MS);
  };
  return (
    <div ref={ref} className="relative min-w-0 break-words [&_[data-bot-group-mention-member]]:cursor-pointer" onPointerMove={onPointerMove}
      onPointerLeave={() => { if (pendingRef.current || card) scheduleClose(); }}>
      {quotes.map((quote, index) => <BotGroupSelectionQuoteBlock key={index} quote={quote} sharing={sharing} />)}
      {content ? <SessionQuickSendProvider value={authorKind === 'bot' ? sender : null}>
        <div data-selection-quote-body={folded ? undefined : ''} data-selection-quote-author={folded || !authorName ? undefined : authorName}>
        {folded ? <InlineReferenceChip icon={<FileText aria-hidden />} label={t('newChat.pastedText.chipLabel', { lines: countPasteLines(content) })}
          onClick={() => setTextPreview(true)} /> : <MarkdownRenderer workingDir="" content={content} currentSessionId={sidebarSessionId} allowPrivilegedLinks={false} readableBareLinks={readableLinks}
          resolveInlineAttachment={resolveInlineAttachment} onOpenInlineAttachment={onOpenInlineAttachment}
          groupMentionSegments={groupMentionSegments} preserveGroupMessageLines={authorKind === 'user'} renderRichAnswers={authorKind === 'bot'} streamFadeKey={messageKey} />}
        </div>
      </SessionQuickSendProvider> : null}
      {preview && <GroupPluginCard {...preview} />}
      {textPreview && <ToolPayloadLightbox payload={{ kind: 'text', title: t('newChat.pastedText.previewTitle'), text: content }}
        onClose={() => setTextPreview(false)} />}
      {readTail && tailRow ? <ReadTailRow /> : null}
      <BotGroupMentionCard member={card?.member ?? null} anchor={card?.anchor ?? null}
        onPointerEnter={keepOpen} onPointerLeave={scheduleClose} />
    </div>
  );
}

export function BotGroupNameTag({ children, title, 'data-testid': testId }: { children: ReactNode; title?: string; 'data-testid'?: string }) {
  return (
    <Badge title={title} data-testid={testId} className="max-w-[12rem] truncate">
      {children}
    </Badge>
  );
}

export function BotGroupDateDivider({ timestamp, locale, timelineDay }: { timestamp: number; locale: string; timelineDay: number }) {
  return (
    <div data-testid="bot-group-date-divider" className="mt-6 flex select-none justify-center first:mt-0">
      <span className="text-12 leading-[1.667] text-[var(--text-tertiary)]">
        {formatBotTimelineDate(timestamp, locale, timelineDay)}
      </span>
    </div>
  );
}

export function BotGroupUnreadDivider({ ref, thread = false }: { ref?: Ref<HTMLDivElement>; thread?: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      ref={ref}
      data-testid={thread ? 'bot-group-thread-new-replies' : 'bot-group-new-messages'}
      data-selection-quote-scope=""
      className="mt-4 flex select-none items-center gap-3 first:mt-0"
      role="separator"
      aria-label={t('bots.chat.newMessagesBoundary')}
    >
      {!thread && <div className="h-px flex-1 bg-[var(--bot-unread-bg)] opacity-30" />}
      <span className="shrink-0 text-11 font-medium tracking-[0.08em] text-[var(--bot-unread-bg)]">
        {t('bots.chat.newMessagesBoundary')}
      </span>
      <div className="h-px flex-1 bg-[var(--bot-unread-bg)] opacity-30" />
    </div>
  );
}

export interface BotGroupTimelineItemProps {
  pluginShares?: boolean;
  firstRow?: boolean;
  presentation?: 'bubble' | 'thread';
  topicMode?: boolean;
  initialTopicExpanded?: boolean;
  pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates;
  message: BotGroupTimelineMessage;
  continued: boolean;
  inlineDate?: boolean;
  timelineDay?: number;
  authorName: string;
  avatar?: { name: string; avatar: string | null; avatarUrl?: string | null; avatarColor: string | null };
  ownerOf?: string;
  department?: string;
  departmentPath?: string;
  external?: boolean;
  stepNumber?: number;
  members: readonly BotGroupMemberView[];
  mentionLabels: readonly string[];
  selfActorId?: string;
  locale: string;
  shareScope: string;
  sidebarSessionId?: string;
  sharing: boolean;
  ownBubble?: boolean;
  showActions?: boolean;
  reactionGroupId?: string;
  attachmentGroupId?: string;
  mentionReadGroupId?: string;
  mentionReadThreadRootId?: string;
  readersEnabled?: boolean;
  readReceiptMessageId?: string;
  readReceiptRead?: boolean;
  reactionRevision?: string;
  reactionReads?: ChatReactionReads;
  quoteDisplay?: BotGroupQuoteDisplay;
  onLocateQuote?: (quote: BotGroupQuoteView) => void;
  onQuote?: (messageId: string) => void;
  onEdit?: (messageId: string) => void;
  edit?: BotGroupInlineEditProps;
  onOpenThread?: (messageId: string, focusMessageId?: string) => void;
  menuActions?: Parameters<typeof ChatMessageHoverActions>[0]['menuActions'];
  footer?: ReactNode;
  runtimeFailures?: readonly BotGroupExecutionFailureView[];
  onChanged: (messageId: string) => void;
  threadActive?: boolean;
  focusable?: boolean;
  entering?: boolean;
  canContinue?: boolean;
  continuing?: boolean;
  onContinue?: () => void;
  plan?: BotGroupPlanView;
  planActionable?: boolean;
  planReassignable?: boolean;
  planPending?: BotGroupPlanCardAction | null;
  planRunningSince?: number | null;
  planDoneAt?: ReadonlyMap<number, number>;
  onPlanAction?: (action: 'start' | 'dismiss', planId: string) => void;
  readOnly?: boolean;
  onRichSend?: (text: string, message: BotGroupTimelineMessage) => Promise<boolean>;
  onEditStep?: (planId: string, step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string) => void;
  onPlanAutoContinue?: (planId: string, on: boolean) => void;
  joinedNames?: readonly string[];
  assistantEnabled?: boolean;
  onMentionMember?: (memberId: string) => void;
  onMemberContextMenu?: (member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => void;
}

const TOPIC_CARD_COLLAPSE_THRESHOLD_PX = 280;
const TOPIC_CARD_COLLAPSED_HEIGHT_PX = 260;

function TopicCardBody({ children, initiallyExpanded = false }: { children: ReactNode; initiallyExpanded?: boolean }) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(initiallyExpanded);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const measure = () => {
      setOverflows(el.scrollHeight > TOPIC_CARD_COLLAPSE_THRESHOLD_PX);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const collapsed = overflows && !expanded;
  return (
    <div className="relative min-w-0">
      <div
        ref={contentRef}
        data-group-topic-expanded={expanded || undefined}
        className={cn('min-w-0', collapsed && 'folded-body-fade-bottom overflow-hidden')}
        style={collapsed ? { maxHeight: `${TOPIC_CARD_COLLAPSED_HEIGHT_PX}px` } : undefined}
      >
        {children}
      </div>
      {collapsed ? (
        <div className="mt-2.5 flex justify-center">
          <button
            type="button"
            data-testid="bot-group-topic-expand"
            onClick={() => setExpanded(true)}
            className="inline-flex h-7 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {t('bots.groupChat.topicCard.expand')}
          </button>
        </div>
      ) : overflows ? (
        <div className="mt-2.5 flex justify-center">
          <button
            type="button"
            data-testid="bot-group-topic-collapse"
            onClick={() => setExpanded(false)}
            className="inline-flex h-7 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {t('bots.groupChat.topicCard.collapse')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Row({ message, threadActive = false, focusable, entering, block, children, firstRow = true, thread = false, topicCard = false }: {
  firstRow?: boolean;
  thread?: boolean;
  topicCard?: boolean;
  message: BotGroupTimelineMessage; threadActive?: boolean; focusable?: boolean; entering?: boolean;
  block: 'author' | 'continued' | 'system';
  children: ReactNode;
}) {
  return (
    <div
      data-bot-group-message-id={message.id}
      data-thread-active={threadActive ? 'true' : undefined}
      tabIndex={focusable ? -1 : undefined}
      className={cn(
        'relative isolate rounded-xl outline-none', firstRow && 'first:mt-0',
        CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
        topicCard ? 'mt-5' : block === 'continued' ? (thread ? 'mt-1' : 'mt-0.5') : block === 'author' ? (thread ? 'mt-4' : 'mt-3.5') : 'mt-3',
        entering && 'animate-fade-in motion-reduce:animate-none',
        !topicCard && threadActive && CHAT_MESSAGE_ACTIVE_THREAD_CLASS,
      )}
    >
      <div data-group-locate-highlight {...{ [SHARE_EXCLUDE_ATTR]: '' }} hidden aria-hidden className="chat-message-locate-overlay pointer-events-none absolute -inset-x-2 -z-10 rounded-xl" />
      {children}
    </div>
  );
}

function SystemLine({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex select-none items-center gap-3 text-12 leading-[1.667] text-[var(--text-tertiary)]">
      <span aria-hidden className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
      {children}
      <span aria-hidden className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
    </div>
  );
}

function BotGroupMemberJoinedNotice({ names }: { names: readonly string[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const separator = t('bots.groupChat.memberSeparator');
  const fullText = t('bots.groupChat.notice.memberJoinedList', { names: names.join(separator) });
  if (names.length <= BOT_GROUP_JOIN_SUMMARY_NAMES) {
    return (
      <p className="select-none text-center text-12 leading-[1.667] text-[var(--text-tertiary)]">
        {fullText}
      </p>
    );
  }
  const summaryText = t('bots.groupChat.notice.memberJoinedSummary', {
    names: names.slice(0, BOT_GROUP_JOIN_SUMMARY_NAMES).join(separator),
    others: names.length - BOT_GROUP_JOIN_SUMMARY_NAMES,
  });
  return (
    <div className="flex justify-center">
      <button
        type="button"
        aria-expanded={expanded}
        data-testid="bot-group-joined-summary"
        onClick={() => setExpanded((open) => !open)}
        className="max-w-[85%] cursor-pointer select-none rounded-lg px-2 py-0.5 text-center text-12 leading-[1.667] text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span>{expanded ? fullText : summaryText}</span>
        <ChevronDown
          aria-hidden
          className={cn(
            'ml-1 inline-block h-3 w-3 align-[-2px] transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none',
            expanded && 'rotate-180',
          )}
        />
      </button>
    </div>
  );
}

const NARROW_BUBBLE_LAYOUT_MAX_PX = 480;
const NARROW_SIDE_TOOLBAR_GAP_PX = 6;
const NARROW_CORNER_INSET_PX = 8;
const NARROW_FALLBACK_TOOLBAR_WIDTH_PX = 108;

function measureToolbarSingleRowWidth(toolbar: HTMLElement): number {
  const buttons = [...toolbar.querySelectorAll<HTMLElement>('button')]
    .filter((button) => getComputedStyle(button).display !== 'none');
  if (!buttons.length) return toolbar.offsetWidth || NARROW_FALLBACK_TOOLBAR_WIDTH_PX;
  let width = 6;
  buttons.forEach((button, index) => {
    width += button.offsetWidth || 24;
    if (index > 0) width += 2;
  });
  return Math.max(width, toolbar.scrollWidth);
}

function syncNarrowToolbarPlacement(article: HTMLElement) {
  const layout = article.classList.contains('chat-bubble-layout')
    ? article
    : article.querySelector<HTMLElement>('.chat-bubble-layout');
  const toolbar = article.querySelector<HTMLElement>('.chat-bubble-toolbar');
  if (!layout || !toolbar) return;
  const layoutRect = layout.getBoundingClientRect();
  const layoutStyle = getComputedStyle(layout);
  const layoutContentWidth = layoutRect.width
    - parseFloat(layoutStyle.paddingLeft) - parseFloat(layoutStyle.paddingRight)
    - parseFloat(layoutStyle.borderLeftWidth) - parseFloat(layoutStyle.borderRightWidth);
  if (layoutContentWidth > NARROW_BUBBLE_LAYOUT_MAX_PX) {
    delete layout.dataset.narrowToolbar;
    return;
  }
  const bubble = article.querySelector<HTMLElement>('[data-testid="bot-group-bubble"], [data-testid="bot-group-self-bubble"], figure');
  const toolbarWidth = measureToolbarSingleRowWidth(toolbar);
  if (bubble) {
    const bubbleRect = bubble.getBoundingClientRect();
    const isSelf = article.classList.contains('chat-bubble-layout');
    const room = isSelf
      ? bubbleRect.left - layoutRect.left
      : layoutRect.right - bubbleRect.right;
    if (room >= toolbarWidth + NARROW_SIDE_TOOLBAR_GAP_PX) {
      layout.dataset.narrowToolbar = 'side';
      return;
    }
    if (!layout.querySelector(':scope > .chat-bubble-author')) {
      layout.dataset.narrowToolbar = bubbleRect.width >= toolbarWidth + NARROW_CORNER_INSET_PX
        ? 'corner'
        : 'corner-row';
      return;
    }
  }
  layout.dataset.narrowToolbar = layout.querySelector(':scope > .chat-bubble-author') ? 'author' : 'corner';
}

export function refreshGroupToolbarPlacements(content: HTMLElement) {
  for (const layout of content.querySelectorAll<HTMLElement>('.chat-bubble-layout[data-narrow-toolbar]')) {
    delete layout.dataset.narrowToolbar;
  }
  const openToolbar = '.chat-bubble-toolbar[data-open], .chat-bubble-toolbar [aria-haspopup="menu"][aria-expanded="true"]';
  const active = `[data-bot-group-message-id] > article:is(:hover, :focus-within, :has(${openToolbar}))`;
  for (const article of content.querySelectorAll<HTMLElement>(active)) syncNarrowToolbarPlacement(article);
}

export function botGroupTaskOwned(authorBotId: string | null, members: readonly BotGroupMemberView[]): boolean {
  const author = authorBotId ? members.find((member) => member.botId === authorBotId) : undefined;
  return author !== undefined && author.isOwned !== false;
}

export function hasBotGroupReadMark(message: BotGroupTimelineMessage): boolean {
  const self = message.authorKind === 'user' && message.isSelf !== false;
  const shareable = message.kind === 'message' && !message.pending;
  const hasText = message.content.trim().length > 0;
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  return self && message.readByOthers !== undefined && shareable && !message.outbox && !message.deleted && (hasText || hasAttachments) && !message.threadShare;
}

function BotGroupTimelineItemImpl(props: BotGroupTimelineItemProps) {
  const mask = useGroupMask();
  const { t } = useTranslation();
  const navigation = useContext(UNSAFE_NavigationContext);
  const viewSession = useContext(BotGroupViewSessionContext);
  const cloud = useCompanionCloud();
  const profiles = useBotProfiles();
  const { message, authorName, members, mentionLabels, locale, shareScope, sharing, onRichSend } = props;
  const sendRich = useMemo(
    () => (!props.readOnly && !sharing && onRichSend ? (text: string) => onRichSend(text, message) : undefined),
    [message, onRichSend, props.readOnly, sharing],
  );
  const attachmentGroupId = props.attachmentGroupId ?? props.reactionGroupId;
  const retryAttachment = useMemo(
    () => attachmentGroupId
      ? (attachment: BotGroupAttachment) => {
          void window.electronAPI?.maker?.chatServer?.manage?.({
            groupId: attachmentGroupId,
            action: { type: 'retryAttachment', mediaId: attachment.id, name: attachment.name },
          });
        }
      : undefined,
    [attachmentGroupId],
  );
  const inlineAttachmentItems = message.threadShare ? message.threadShare.attachments : (message.attachments ?? []);
  const inlineAttachments = useBotGroupInlineAttachments({
    attachments: inlineAttachmentItems,
    onRetryAttachment: retryAttachment,
  });
  const mentionTarget = useRef<HTMLDivElement>(null);
  useReadVisibleMention(message.kind === 'message' && !message.pending && !message.deleted ? props.mentionReadGroupId : undefined,
    props.mentionReadThreadRootId, message.id, mentionTarget);
  const controls = useChatReactions(props.reactionGroupId, message, props.onChanged, props.reactionReads);
  const attribution = message.maskAttribution ? { self: maskIdentity(message.maskAttribution.self), companion: maskIdentity(message.maskAttribution.companion) }
    : mask?.attributions[message.id];
  const thread = props.presentation === 'thread';
  const topicCard = props.topicMode === true && !thread && message.kind === 'message' && !message.threadShare;
  const continued = topicCard ? false : props.continued && !attribution;
  const rowProps = { message, firstRow: props.firstRow, thread, topicCard, threadActive: props.threadActive, focusable: props.focusable, entering: props.entering };

  if (message.kind === 'round-end') {
    return (
      <Row {...rowProps} block="system">
        <SystemLine>
          <span>{t('bots.groupChat.timeline.roundEnded')}</span>
          {props.canContinue && props.onContinue ? (
            <Button variant="secondary" tone="quiet" size="sm" compact type="button" loading={props.continuing} onClick={props.onContinue}>
              {t('bots.groupChat.timeline.continue')}
            </Button>
          ) : null}
        </SystemLine>
      </Row>
    );
  }
  if (message.kind === 'plan-end') {
    return (
      <Row {...rowProps} block="system">
        <BotGroupPlanEndDivider stepCount={props.plan ? props.plan.steps.length : null} />
      </Row>
    );
  }
  if (message.kind === 'plan' && !props.plan) {
    return <Row {...rowProps} block="system">
      <SystemLine><span>{t('bots.groupChat.plan.missing')}</span></SystemLine>
    </Row>;
  }
  if (message.kind === 'notice' || message.authorKind === 'system') {
    const name = message.authorName.trim() || authorName;
    if (isBotGroupCapabilityNoticeCode(message.capabilityNoticeCode)) return <Row {...rowProps} block="system">
      <BotGroupCapabilityNotice name={name} code={message.capabilityNoticeCode} />
    </Row>;
    if (isBotGroupRuntimeFailureCode(message.runtimeFailureCode)) {
      return (
        <Row {...rowProps} block="system">
          <BotGroupRuntimeFailureNotice
            name={name}
            member={members.find(candidate => candidate.botId === message.authorBotId)}
            code={message.runtimeFailureCode}
            reason={message.runtimeFailureReason}
            diagnostic={message.runtimeFailureDiagnostic}
          />
        </Row>
      );
    }
    if (message.chatModeChange) {
      return (
        <Row {...rowProps} block="system">
          <BotGroupChatModeDivider
            chatMode={message.chatModeChange.chatMode}
            actorName={message.chatModeChange.actorName}
          />
        </Row>
      );
    }
    if (message.noticeCode === 'member-joined' && props.joinedNames && props.joinedNames.length >= 2) {
      return (
        <Row {...rowProps} block="system">
          <BotGroupMemberJoinedNotice names={props.joinedNames} />
        </Row>
      );
    }
    const key = botGroupNoticeKey(message.noticeCode, message.planId !== null);
    return (
      <Row {...rowProps} block="system">
        <p className="select-none text-center text-12 leading-[1.667] text-[var(--text-tertiary)]">{key ? t(key, { name }) : message.content}</p>
      </Row>
    );
  }

  const sending = message.pending && !message.sendConfirmed;
  const shareable = message.kind === 'message' && !message.pending;
  const shareAttrs = shareable ? { [SHARE_SESSION_ATTR]: shareScope, [SHARE_MESSAGE_ATTR]: message.id } : {};
  const hasText = message.content.trim().length > 0;
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  const self = message.authorKind === 'user' && message.isSelf !== false;
  const ownBubble = self && props.ownBubble !== false;
  const hasReadMark = hasBotGroupReadMark(message);
  const readReceiptMessageId = props.readReceiptMessageId ?? (hasReadMark ? message.id : undefined);
  const readReceiptRead = props.readReceiptMessageId !== undefined ? props.readReceiptRead : (hasReadMark ? message.readByOthers : undefined);
  const readMark = readReceiptMessageId !== undefined && readReceiptRead !== undefined ? (
    <ChatReadReceipt groupId={props.reactionGroupId} messageId={readReceiptMessageId} read={readReceiptRead} members={members}
      interactive={props.readersEnabled === true && !sharing} placement={thread || topicCard ? 'inline' : 'bubble-corner'} />
  ) : null;
  const reactions = !message.pending ? <ChatMessageReactions groupId={props.reactionGroupId} message={message} members={members} reactionRevision={props.reactionRevision} align={self && !thread && !topicCard ? 'right' : 'left'} inline={thread || topicCard} controls={controls} /> : null;
  const quote = props.quoteDisplay ? (
    <BotGroupQuoteBlock
      display={props.quoteDisplay}
      onLocate={props.onLocateQuote && message.quote ? () => props.onLocateQuote!(message.quote!) : undefined}
      align={!thread && !topicCard && self && (message.threadShare || (!hasText && !hasAttachments)) ? 'right' : 'left'}
    />
  ) : null;
  const share = message.threadShare;
  const inlineEdit = !thread && !topicCard && self && !share ? props.edit : undefined;
  const isPlanCard = message.kind === 'plan';
  const hasTaskEntries = !share && ((message.liveTasks?.length ?? 0) > 0 || Boolean(message.liveTask) || (message.process?.startedTasks?.length ?? 0) > 0);
  const threadInBubble = !thread && !topicCard && !isPlanCard && (
    self
      ? !share && !inlineEdit && (hasText || hasAttachments || hasTaskEntries)
      : true
  );
  const threadPreview = !topicCard && !message.pending && props.onOpenThread && (message.replyCount ?? 0) > 0 ? (
    <BotGroupThreadPreview
      message={message}
      members={members}
      active={props.threadActive}
      variant={threadInBubble ? 'in-bubble' : 'default'}
      tone={self ? 'user' : 'assistant'}
      onOpen={() => props.onOpenThread!(message.id)}
    />
  ) : null;
  const inlineFailure = !message.pending && !message.deleted && props.runtimeFailures?.length ? (
    <BotGroupInlineFailureNote members={members} failures={props.runtimeFailures} align={self && !thread && !topicCard ? 'end' : 'start'} />
  ) : null;
  const outerThreadPreview = threadInBubble ? null : threadPreview;
  const threadOrFailureRow = outerThreadPreview && inlineFailure ? (
    <div
      data-testid="bot-group-thread-failure-row"
      className={cn(
        'flex max-w-full flex-wrap items-center gap-x-3 gap-y-1',
        self && !thread ? 'w-full justify-between' : 'justify-start',
      )}
    >
      {outerThreadPreview}
      {inlineFailure}
    </div>
  ) : (outerThreadPreview ?? inlineFailure);
  const shareBody = share ? <>
    <p className="flex select-none items-center gap-1 text-12 text-[var(--text-tertiary)]">
      <CornerDownRight size={12} aria-hidden />{sending ? t('bots.groupChat.timeline.sending') : botGroupThreadShareLabel(share, t)}</p>
    <BotGroupThreadShareQuote corner={self && !thread ? reactions : undefined} share={share} members={members} inset={!self && !thread} richScope={props.reactionGroupId ?? shareScope} sidebarSessionId={props.sidebarSessionId}
      pluginShares={props.pluginShares && !sharing}
      resolveInlineAttachment={inlineAttachments.resolveInlineAttachment}
      onOpenInlineAttachment={inlineAttachments.openInlineAttachment}
      attachments={<BotGroupMessageAttachments attachments={share.attachments} align="start" onRetryAttachment={retryAttachment} />}
      onOpenThread={!message.pending && props.onOpenThread ? () => props.onOpenThread!(share.threadRootId, share.messageId) : undefined} />
  </> : null;
  const showEdited = Boolean(message.edited && !message.deleted && !message.outbox && !message.pending && !share);
  const processAuthorMember = message.authorBotId ? members.find(member => member.botId === message.authorBotId) : undefined;
  const processOrigin = message.process
    && message.process.groupId === props.reactionGroupId
    && !message.pending
    && !message.deleted
    && !share
    ? resolveOpenableBotGroupProcessOrigin(message.process, processAuthorMember, cloud, profiles)
    : null;
  const openOriginalSessionAction = processOrigin && navigation?.navigator && message.process
    ? {
        key: 'open-original-session',
        label: t('bots.groupChat.timeline.openOriginalSession'),
        icon: <ArrowUpRight size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" />,
        onSelect: () => {
          const ref = message.process;
          if (!ref) return;
          if (viewSession) {
            viewSession(ref.sessionId, processOrigin?.deviceId ?? 'local', ref.clientId ?? undefined);
            return;
          }
          if (processOrigin.deviceId) remoteProjectsStore.pinSessionOrigin(processOrigin.deviceId, ref.sessionId);
          void resolveSessionRoute(ref.sessionId, undefined, processOrigin.deviceId ? { remote: true } : { messageClientId: ref.clientId }).then((route) => {
            const jumpState = ref.clientId
              ? {
                  searchJump: {
                    kind: 'conversation-search' as const,
                    sessionId: ref.sessionId,
                    messageId: ref.clientId,
                    messageIdKind: 'clientId' as const,
                    messageClientId: ref.clientId,
                  },
                }
              : undefined;
            navigation.navigator.push(route, jumpState);
          });
        },
      }
    : undefined;
  const mergedMenuActions = [
    ...(openOriginalSessionAction ? [openOriginalSessionAction] : []),
    ...(props.menuActions ?? []),
  ];
  const actions = message.kind === 'message' && props.showActions !== false ? (
    <div className={cn('contents', message.pending && 'invisible')} inert={message.pending || undefined} aria-hidden={message.pending || undefined}>
      <ChatMessageHoverActions
        pluginUi={props.pluginUi}
        groupId={props.reactionGroupId}
        shareScope={shareScope}
        message={message}
        members={members}
        align={self && !thread && !topicCard ? 'right' : 'left'}
        toolbarPlacement={thread || topicCard ? 'overlay' : 'side'}
        onQuote={props.onQuote ? () => props.onQuote!(message.id) : undefined}
        onEdit={!topicCard && props.onEdit ? () => props.onEdit!(message.id) : undefined}
        onReply={props.onOpenThread ? () => props.onOpenThread!(message.id) : undefined}
        controls={controls}
        copyText={stripBotGroupAttachmentLinks((share ? share.authorKind : message.authorKind) === 'user'
          ? botGroupSelectionQuoteDisplayText(share ? (share.status === 'available' ? share.content : '') : message.content)
          : share ? (share.status === 'available' ? share.content : '') : message.content)}
        replyCountShown={Boolean(threadPreview || topicCard)}
        menuActions={mergedMenuActions.length ? mergedMenuActions : undefined}
      />
    </div>
  ) : null;

  const timed = Number.isFinite(message.createdAt) && message.createdAt > 0;
  const clock = timed ? formatBotTimelineClock(message.createdAt, locale) : '';
  const headerTime = timed
    ? (props.inlineDate ? formatBotTimelineInlineTime(message.createdAt, locale, props.timelineDay) : clock)
    : '';
  const dateTime = timed ? new Date(message.createdAt).toISOString() : undefined;
  const selfMember = self ? members.find(member => member.isSelf === true) : undefined;
  const resolvedAuthorName = authorName
    || (selfMember ? (selfMember.nickname?.trim() || selfMember.displayName?.trim() || selfMember.name) : '')
    || message.authorName
    || (self ? t('bots.dmThread.you') : '');
  const resolvedAvatar = props.avatar ?? (selfMember
    ? { name: resolvedAuthorName || selfMember.name, avatar: selfMember.avatar ?? null, avatarUrl: selfMember.avatarUrl, avatarColor: selfMember.avatarColor ?? null }
    : { name: resolvedAuthorName, avatar: null, avatarColor: null });
  const speakerKey = attribution
    ? `${self ? 'self:' : ''}mask:${attribution.self.id}:${attribution.companion.id}`
    : self
      ? `self:${message.authorBotId || resolvedAuthorName}`
      : `${message.authorKind}:${message.authorBotId || resolvedAuthorName}`;
  const shareSpeakerAttr = shareable ? {
    [SHARE_SPEAKER_ATTR]: speakerKey,
    [SHARE_CONTINUED_ATTR]: continued ? '' : undefined,
  } : {};

  const exportAuthor = sharing && shareable
    ? groupShareSpeaker(message, selfMember ?? members.find(member => member.botId === message.authorBotId), attribution?.self)
    : null;
  const exportHeader = exportAuthor && (
    <span {...{ [SHARE_IDENTITY_ATTR]: 'show' }} style={{ display: 'none' }}
      className="flex max-w-full select-none items-center gap-1 text-13 font-medium leading-[1.54] text-[var(--text-primary)]">
      {exportAuthor.isBuddy && <Bot size={14} role="img" aria-label={t('bots.groupChat.server.settings.teammateTag')}
        className="shrink-0 text-[var(--text-secondary)]" />}
      <span className="min-w-0 truncate">{exportAuthor.name}</span>
    </span>
  );

  const taskEntries = hasTaskEntries ? (
    <BotGroupMessageTasks
      liveTasks={message.liveTasks?.length ? message.liveTasks : message.liveTask ? [message.liveTask] : undefined}
      process={message.process}
      groupId={props.reactionGroupId}
      inset={!thread}
    />
  ) : null;

  if (message.kind === 'message' && self && !thread && !topicCard) {
    const showTextReadTail = hasReadMark && !hasAttachments && !hasTaskEntries && !showEdited;
    const showAttachmentReadTail = hasReadMark && hasAttachments && !hasTaskEntries && !showEdited;
    const selfContentBody = (
      <>
        {quote}
        {message.title ? <p className="text-15 font-semibold leading-[1.4] text-[var(--text-primary)] [overflow-wrap:anywhere]">{message.title}</p> : null}
        {hasText ? <BotGroupMessageText pluginCard={message.pluginCard} pluginShares={props.pluginShares} self={self} selfActorId={props.selfActorId} authorKind={message.authorKind} authorName={message.authorName} content={message.content} mentionLabels={mentionLabels} members={members} mentions={message.mentions ?? NO_MENTIONS} serverBacked={Boolean(props.reactionGroupId)} sharing={sharing} sidebarSessionId={props.sidebarSessionId} readTail={showTextReadTail} resolveInlineAttachment={inlineAttachments.resolveInlineAttachment} onOpenInlineAttachment={inlineAttachments.openInlineAttachment} /> : null}
        <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" readTail={showAttachmentReadTail} onRetryAttachment={retryAttachment} />
        {taskEntries}
        {showEdited ? (
          <div className={cn('flex items-center justify-end', hasReadMark && '-mt-1 h-6 pr-4')}>
            <span data-testid="bot-group-edited-mark" className="select-none text-11 leading-none text-[var(--text-tertiary)]">
              {t('bots.groupChat.server.edit.edited')}
            </span>
          </div>
        ) : hasReadMark && hasTaskEntries ? <ReadTailRow /> : null}
        {readMark}
      </>
    );
    return (
      <Row {...rowProps} block={continued ? 'continued' : 'author'}>
        {props.inlineDate && timed ? (
          <div className={cn('mb-1 flex justify-end', attribution && 'pr-10')}>
            <time
              dateTime={dateTime}
              data-group-locate-part="" data-testid="bot-group-self-inline-time"
              className="select-none whitespace-nowrap text-11 leading-[1.455] tabular-nums text-[var(--text-tertiary)]"
            >
              {headerTime}
            </time>
          </div>
        ) : null}
        <article
          {...shareAttrs}
          {...shareSpeakerAttr}
          {...(sharing ? { [SHARE_STRIP_CLASS_ATTR]: attribution ? 'ml-10 pr-10' : 'ml-10' } : {})}
          data-testid={message.outbox ? "bot-group-outbox" : undefined}
          data-status={message.outbox?.status}
          aria-busy={sending && !message.outboxBlocked && message.outbox?.status !== 'failed' ? true : undefined}
          onPointerEnter={actions ? (event) => syncNarrowToolbarPlacement(event.currentTarget) : undefined}
          onFocusCapture={actions ? (event) => syncNarrowToolbarPlacement(event.currentTarget) : undefined}
          className={cn('group/message chat-bubble-layout relative flex min-w-0 items-start justify-end gap-2.5 rounded-lg py-0.5', sharing && 'ml-10', attribution && 'pr-10')}
        >
          {sharing && shareable ? <ShareMessageCheckbox clientId={message.id} /> : null}
          <div className={cn(
            'flex min-w-0 flex-col items-end gap-1.5 transition-opacity',
            inlineEdit
              ? 'w-full max-w-[720px]'
              : share
                ? 'chat-bubble-column max-w-[min(560px,calc(100%-var(--chat-bubble-gutter,120px)))]'
                : CHAT_BUBBLE_COLUMN_CLASS,
            sending && !message.outboxBlocked && message.outbox?.status !== 'failed' && 'opacity-60',
          )}>
            {exportHeader}
            <div data-reaction-anchor="" className={cn("chat-bubble-stack relative flex min-w-0 max-w-full flex-col items-end gap-1.5", (outerThreadPreview || inlineEdit) && "self-stretch", message.outbox && 'transition-opacity', message.outboxBlocked && 'opacity-60')}>
              {share ? <div data-group-locate-part="" className="chat-bubble-anchor relative flex w-full min-w-0 max-w-full flex-col items-end gap-1.5">{quote}{shareBody}{actions}</div> : null}
              {inlineEdit ? (
                <div className="flex w-full min-w-0 max-w-full flex-col">
                  <BotGroupMessageEditBox
                    edit={inlineEdit}
                    quote={quote}
                    ownBubble={ownBubble}
                    attachments={hasAttachments ? <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} /> : undefined}
                  />
                </div>
              ) : null}
              {!share && !inlineEdit && (hasText || hasAttachments || taskEntries) ? (
                <div className={cn("flex min-w-0 max-w-full flex-col", outerThreadPreview ? "w-full" : "w-fit")}>
                  <div className="chat-bubble-anchor relative min-w-0 max-w-full">
                    <div className="relative min-w-0 max-w-full">
                      <ChatBubble ref={mentionTarget} data-group-locate-part="" speaker="user" own={ownBubble}
                        data-testid="bot-group-self-bubble"
                        className={cn('flex flex-col', threadInBubble && threadPreview ? 'gap-0' : 'gap-2')}
                      >
                        {threadInBubble && threadPreview ? (
                          <>
                            <div className="bot-group-bubble-body relative flex flex-col gap-2">
                              {selfContentBody}
                            </div>
                            {threadPreview}
                          </>
                        ) : selfContentBody}
                      </ChatBubble>
                      {reactions}
                    </div>
                    {actions}
                  </div>
                </div>
              ) : null}
              {!share && !inlineEdit && !hasText && !hasAttachments && !taskEntries ? <div className="chat-bubble-anchor relative"><div className="relative">{quote}{reactions}</div>{actions}</div> : null}
            </div>
            {threadOrFailureRow}
            {props.footer}
            {message.outbox ? <BotGroupOutboxStatus entry={message.outbox} blocked={message.outboxBlocked} readOnly={props.readOnly} /> : null}
            {sending && !message.outbox && !share ? <span className="sr-only">{t('bots.groupChat.timeline.sending')}</span> : null}
          </div>
          {sharing && shareable ? (
            <>
              <div
                {...{ [SHARE_IDENTITY_ATTR]: 'show' }}
                style={{ display: 'none' }}
                className="flex w-7 shrink-0 justify-start"
              >
                <BotAvatar bot={attribution?.self ?? resolvedAvatar} size="sm" />
              </div>
              <span
                aria-hidden
                {...{ [SHARE_IDENTITY_ATTR]: 'spacer' }}
                style={{ display: 'none' }}
                className="w-7 shrink-0"
              />
            </>
          ) : null}
          {attribution ? <div {...{ [SHARE_EXCLUDE_ATTR]: '' }} className="absolute right-0 top-0 w-8"><GroupMaskMessageAvatar messageId={message.id} attribution={attribution} /></div> : null}
        </article>
        {inlineAttachments.previewNode}
      </Row>
    );
  }

  if (message.kind === 'plan' && props.plan?.kind === 'talk') {
    return (
      <Row {...rowProps} block="author">
        <div className="chat-bubble-layout flex min-w-0 gap-2.5">
          <span aria-hidden className="w-7 shrink-0" />
          <div data-testid="bot-group-arrangement" className={cn('w-full min-w-0', CHAT_BUBBLE_COLUMN_CLASS)}>
            {props.inlineDate && timed ? (
              <time dateTime={dateTime} className="mb-1 block select-none whitespace-nowrap text-11 leading-[1.455] tabular-nums text-[var(--text-tertiary)]">
                {headerTime}
              </time>
            ) : null}
            <div className="w-full min-w-0 max-w-full">
              <BotGroupPlanCard
                plan={props.plan}
                members={members}
                actionable={false}
                readOnly={props.readOnly}
                reassignable={(props.planReassignable ?? false) && props.plan.canManage !== false}
                pending={props.planPending ?? null}
                runningSince={props.planRunningSince ?? null}
                doneAt={props.planDoneAt}
                locale={locale}
                onStart={() => undefined}
                onDismiss={() => undefined}
                onEditStep={(step, action, botId) => { if (message.planId) props.onEditStep?.(message.planId, step, action, botId); }}
              />
            </div>
          </div>
        </div>
      </Row>
    );
  }
  const authorMemberId = isPlanCard ? props.plan?.organizerBotId : message.authorBotId;
  const authorMember = authorMemberId ? members.find(member => member.botId === authorMemberId) : undefined;
  const canMentionAuthor = !sharing && Boolean(props.onMentionMember) && canMentionBotGroupMember(authorMember, {
    assistantEnabled: props.assistantEnabled,
    readOnly: props.readOnly,
  });
  const menu = memberContextMenuHandlers(authorMember, sharing ? undefined : props.onMemberContextMenu);
  const mentionAuthor = canMentionAuthor && authorMember ? () => props.onMentionMember!(authorMember.botId) : undefined;
  const keepComposerFocus = mentionAuthor ? (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button === 0) event.preventDefault();
  } : undefined;
  const authorActionLabel = t(mentionAuthor ? 'bots.groupChat.mention.memberAction' : 'bots.list.moreActions', { name: resolvedAuthorName });
  const authorAvatarNode = attribution ? <>
    <span {...{ [SHARE_EXCLUDE_ATTR]: '' }} className="contents">
      <GroupMaskMessageAvatar
        messageId={message.id}
        attribution={attribution}
        ariaHasPopup={menu ? 'menu' : undefined}
        onMouseDown={keepComposerFocus}
        onClick={mentionAuthor ?? menu?.openAtTrigger}
        onContextMenu={menu?.onContextMenu}
        onKeyDown={menu?.onKeyDown}
      />
    </span>
    {exportAuthor && <span {...{ [SHARE_IDENTITY_ATTR]: 'show' }} style={{ display: 'none' }} className="inline-flex">
      <BotAvatar bot={attribution.self} size="sm" />
    </span>}
  </> : mentionAuthor || menu ? (
    <button
      type="button"
      data-testid={mentionAuthor ? 'bot-group-author-avatar-mention' : undefined}
      aria-label={authorActionLabel}
      aria-haspopup={menu ? 'menu' : undefined}
      onMouseDown={keepComposerFocus}
      onClick={mentionAuthor ?? menu?.openAtTrigger}
      onContextMenu={menu?.onContextMenu}
      onKeyDown={menu?.onKeyDown}
      className="inline-flex shrink-0 cursor-pointer rounded-full outline-none transition-opacity duration-[var(--motion-fast)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <BotAvatar bot={resolvedAvatar} size="sm" />
    </button>
  ) : <BotAvatar bot={resolvedAvatar} size="sm" />;
  const authorHeaderContent = (
    <>
      {mentionAuthor || menu ? (
        <button
          type="button"
          data-testid={mentionAuthor ? 'bot-group-author-name-mention' : undefined}
          aria-label={authorActionLabel}
          aria-haspopup={menu ? 'menu' : undefined}
          title={resolvedAuthorName}
          onMouseDown={keepComposerFocus}
          onClick={mentionAuthor ?? menu?.openAtTrigger}
          onContextMenu={menu?.onContextMenu}
          onKeyDown={menu?.onKeyDown}
          className="min-w-0 cursor-pointer truncate rounded-lg text-left text-13 font-medium leading-[1.54] text-[var(--text-primary)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {resolvedAuthorName}
        </button>
      ) : (
        <span
          title={resolvedAuthorName}
          className="min-w-0 truncate text-13 font-medium leading-5 text-[var(--text-primary)]"
        >
          {resolvedAuthorName}
        </span>
      )}
      {topicCard && self ? <BotGroupNameTag data-testid="bot-group-topic-self-tag">{t('bots.groupChat.mask.catchup.me')}</BotGroupNameTag> : null}
      {props.external ? <BotGroupExternalBadge /> : null}
      {props.department ? <BotGroupNameTag title={props.departmentPath ?? props.department}>{props.department}</BotGroupNameTag> : null}
      {isPlanCard ? <BotGroupOrganizerTag /> : null}
      {props.stepNumber ? <BotGroupNameTag>{t('bots.groupChat.timeline.stepTag', { count: props.stepNumber })}</BotGroupNameTag> : null}
      {props.ownerOf ? <BotGroupNameTag>{t('bots.groupChat.ownerOf', { name: props.ownerOf })}</BotGroupNameTag> : null}
      {timed ? (
        <time dateTime={dateTime} className="shrink-0 whitespace-nowrap text-11 tabular-nums text-[var(--text-tertiary)]">
          {headerTime}
        </time>
      ) : null}
      {showEdited ? (
        <span data-testid="bot-group-edited-mark" className="shrink-0 select-none text-11 leading-[1.455] text-[var(--text-tertiary)]">
          {t('bots.groupChat.server.edit.edited')}
        </span>
      ) : null}
      {message.locked && !message.deleted ? (
        <span
          data-testid="bot-group-topic-locked-badge"
          className="inline-flex max-w-full shrink-0 items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 leading-none text-[var(--text-secondary)]"
        >
          <Lock size={10} strokeWidth={2.2} aria-hidden />
          <span className="[overflow-wrap:anywhere]">{t('bots.groupChat.topicCard.lockedBadge')}</span>
        </span>
      ) : null}
      {(thread || topicCard) && self ? readMark : null}
    </>
  );
  if (topicCard) {
    return (
      <Row {...rowProps} block="author">
        <article
          {...shareAttrs}
          {...shareSpeakerAttr}
          {...(sharing ? { [SHARE_STRIP_CLASS_ATTR]: 'ml-8' } : {})}
          data-testid={message.outbox ? 'bot-group-outbox' : undefined}
          data-status={message.outbox?.status}
          aria-busy={sending && !message.outboxBlocked && message.outbox?.status !== 'failed' ? true : undefined}
          className={cn('group/message relative flex min-w-0 items-start gap-2.5 rounded-lg py-0.5', sharing && 'ml-8')}
        >
          {sharing && shareable ? <ShareMessageCheckbox clientId={message.id} /> : null}
          <div data-group-locate-part="" className="flex w-7 shrink-0 justify-end pt-0.5">
            {authorAvatarNode}
          </div>
          <div className={cn('flex min-w-0 flex-1 flex-col items-start gap-1.5', sending && message.outbox?.status !== 'failed' && 'transition-opacity', sending && !message.outboxBlocked && message.outbox?.status !== 'failed' && 'opacity-60')}>
            <span data-group-locate-part="" {...(exportHeader ? { [SHARE_EXCLUDE_ATTR]: '' } : {})} className={cn('flex min-w-0 max-w-full flex-wrap select-none items-center gap-1.5', message.outbox && 'transition-opacity', message.outboxBlocked && 'opacity-60')}>
              {authorHeaderContent}
            </span>
            {exportHeader}
            <div data-reaction-anchor="" className={cn('relative w-full min-w-0', message.outbox && 'transition-opacity', message.outboxBlocked && 'opacity-60')}>
              {actions}
              <div
                data-testid="bot-group-topic-card"
                data-group-locate-part=""
                ref={mentionTarget}
                data-thread-active={props.threadActive ? 'true' : undefined}
                className={cn(
                  'w-full min-w-0 overflow-hidden rounded-xl border transition-[background-color,border-color,box-shadow] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
                  props.threadActive
                    ? 'border-[color-mix(in_srgb,var(--focus-ring)_52%,var(--border-default))] bg-[color-mix(in_srgb,var(--surface-elevated)_93%,var(--focus-ring))] ring-1 ring-[color-mix(in_srgb,var(--focus-ring)_18%,transparent)]'
                    : 'border-[var(--border-default)] bg-[var(--surface-elevated)]',
                )}
              >
                <div className="flex min-w-0 flex-col gap-2 px-4 pt-3.5 pb-3.5 sm:px-5 sm:pt-4 sm:pb-4">
                  {message.process && message.process.groupId === props.reactionGroupId ? (
                    <BotGroupProcess process={message.process} member={members.find(member => member.botId === message.authorBotId)} />
                  ) : null}
                  {message.title ? (
                    <h3
                      data-testid="bot-group-topic-title"
                      className="text-16 font-semibold leading-[1.4] text-[var(--text-primary)] [overflow-wrap:anywhere]"
                    >
                      {message.title}
                    </h3>
                  ) : null}
                  <TopicCardBody initiallyExpanded={props.initialTopicExpanded}>
                    <div className="flex min-w-0 flex-col gap-2">
                      {quote}
                      {hasText ? (
                        <div className="min-w-0">
                          <BotGroupMessageText
                            pluginCard={message.pluginCard}
                            pluginShares={props.pluginShares}
                            self={self} selfActorId={props.selfActorId}
                            sharing={sharing}
                            sidebarSessionId={props.sidebarSessionId}
                            authorKind={message.authorKind}
                            authorName={message.authorName}
                            readableLinks={!self}
                            messageKey={`group:${props.reactionGroupId ?? shareScope}:${message.id}`}
                            onRichSend={sendRich}
                            content={message.content}
                            mentionLabels={mentionLabels}
                            members={members}
                            mentions={message.mentions ?? NO_MENTIONS}
                            serverBacked={Boolean(props.reactionGroupId)}
                            resolveInlineAttachment={inlineAttachments.resolveInlineAttachment}
                            onOpenInlineAttachment={inlineAttachments.openInlineAttachment}
                          />
                        </div>
                      ) : null}
                      {message.task ? (
                        <BotGroupTaskCard task={message.task} owned={botGroupTaskOwned(message.authorBotId, members)} botId={message.authorBotId} />
                      ) : null}
                      <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} />
                      <BotGroupHandoffFiles files={message.files ?? []} workDir={props.plan?.workDir ?? null} />
                    </div>
                  </TopicCardBody>
                  {taskEntries}
                </div>
                {controls.reactions.length > 0 ? (
                  <div className="px-4 pb-3 sm:px-5">
                    {reactions}
                  </div>
                ) : null}
                {inlineFailure ? <div className="px-4 pb-2 sm:px-5">{inlineFailure}</div> : null}
                {!message.pending && props.onOpenThread ? (
                  <BotGroupTopicCardFooter
                    message={message}
                    members={members}
                    active={props.threadActive}
                    onOpen={() => props.onOpenThread!(message.id)}
                  />
                ) : null}
              </div>
            </div>
            {props.footer}
            {message.outbox ? <BotGroupOutboxStatus entry={message.outbox} blocked={message.outboxBlocked} readOnly={props.readOnly} align="start" /> : null}
            {sending && !message.outbox ? <span className="sr-only">{t('bots.groupChat.timeline.sending')}</span> : null}
          </div>
        </article>
        {inlineAttachments.previewNode}
      </Row>
    );
  }
  const inlineThreadEdit = thread && self && !share ? props.edit : undefined;
  return (
    <Row {...rowProps} block={continued ? 'continued' : 'author'}>
      <article
        {...shareAttrs}
        {...shareSpeakerAttr}
        {...(sharing ? { [SHARE_STRIP_CLASS_ATTR]: 'ml-8' } : {})}
        data-reaction-anchor={thread ? '' : undefined}
        data-testid={thread && message.outbox ? 'bot-group-outbox' : undefined}
        data-status={thread ? message.outbox?.status : undefined}
        aria-busy={thread && sending && !message.outboxBlocked && message.outbox?.status !== 'failed' ? true : undefined}
        onPointerEnter={!thread && actions ? (event) => syncNarrowToolbarPlacement(event.currentTarget) : undefined}
        onFocusCapture={!thread && actions ? (event) => syncNarrowToolbarPlacement(event.currentTarget) : undefined}
        className={cn('group/message relative flex min-w-0 items-start gap-2.5 rounded-lg py-0.5', sharing && 'ml-8')}
      >
        {sharing && shareable ? <ShareMessageCheckbox clientId={message.id} /> : null}
        <div data-group-locate-part={continued ? undefined : ""} className="flex w-7 shrink-0 justify-end">
          {continued ? (
            <>
              <time
                dateTime={dateTime}
                {...{ [SHARE_IDENTITY_ATTR]: 'continued-only' }}
                className="select-none pt-0.5 text-11 leading-5 tabular-nums text-[var(--text-tertiary)] opacity-0 group-hover/message:opacity-100"
              >
                {clock}
              </time>
              {sharing && shareable ? (
                <span {...{ [SHARE_IDENTITY_ATTR]: 'show' }} style={{ display: 'none' }} className="inline-flex">
                  {authorAvatarNode}
                </span>
              ) : null}
            </>
          ) : (
            authorAvatarNode
          )}
        </div>
        <div className={cn('chat-bubble-layout relative flex min-w-0 flex-1 flex-col items-start gap-1', thread && sending && message.outbox?.status !== 'failed' && 'opacity-60 transition-opacity')}>
          {!continued && <span data-group-locate-part="" {...(exportHeader ? { [SHARE_EXCLUDE_ATTR]: '' } : {})} className={cn('flex min-w-0 max-w-full select-none gap-1.5', thread ? 'chat-thread-author items-center' : 'chat-bubble-author items-baseline')}>
            {authorHeaderContent}
          </span>}
          {exportHeader}
          <div className={cn('chat-bubble-stack relative flex min-w-0 flex-col',
            thread ? 'w-full' : CHAT_BUBBLE_COLUMN_CLASS,
            !thread && message.authorKind === 'bot' && hasRichAnswer(share?.content ?? message.content) && 'w-full')}>
            {message.process && message.process.groupId === props.reactionGroupId ? <BotGroupProcess process={message.process}
              member={members.find(member => member.botId === message.authorBotId)} /> : null}
            {inlineThreadEdit ? (
              <BotGroupMessageEditBox
                edit={inlineThreadEdit}
                quote={quote}
                attachments={hasAttachments ? <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} /> : undefined}
              />
            ) : (
              <div
                data-reaction-anchor={thread ? undefined : ''}
                className={cn(
                  'chat-bubble-anchor relative min-w-0 max-w-full',
                  thread || isPlanCard || Boolean(share) || (message.authorKind === 'bot' && hasRichAnswer(share?.content ?? message.content))
                    ? 'w-full'
                    : 'w-fit',
                )}
              >
                <ChatBubble ref={mentionTarget} data-group-locate-part="" bare={thread} data-thread-bare={thread ? '' : undefined} data-testid={self ? 'bot-group-self-bubble' : 'bot-group-bubble'} className="flex flex-col gap-2">
                {isPlanCard ? (
                  <div>
                    <BotGroupPlanCard
                      plan={props.plan}
                      members={members}
                      actionable={props.planActionable ?? false}
                      reassignable={props.planReassignable ?? false}
                      inset={!thread}
                      pending={props.planPending ?? null}
                      runningSince={props.planRunningSince ?? null}
                      doneAt={props.planDoneAt}
                      locale={locale}
                      onStart={() => { if (message.planId) props.onPlanAction?.('start', message.planId); }}
                      onDismiss={() => { if (message.planId) props.onPlanAction?.('dismiss', message.planId); }}
                      onEditStep={(step, action, botId) => { if (message.planId) props.onEditStep?.(message.planId, step, action, botId); }}
                      onAutoContinueChange={props.onPlanAutoContinue && message.planId
                        ? (on) => props.onPlanAutoContinue?.(message.planId!, on) : undefined}
                    />
                  </div>
                ) : (
                  <>
                    {quote}
                    {shareBody}
                    {!share && message.title ? <p className="text-15 font-semibold leading-[1.4] text-[var(--text-primary)] [overflow-wrap:anywhere]">{message.title}</p> : null}
                    {!share && hasText ? (
                      <div className="min-w-0">
                        <BotGroupMessageText pluginCard={message.pluginCard} pluginShares={props.pluginShares} self={self} selfActorId={props.selfActorId} sharing={sharing} sidebarSessionId={props.sidebarSessionId} authorKind={message.authorKind} authorName={message.authorName} readableLinks={!self} messageKey={`group:${props.reactionGroupId ?? shareScope}:${message.id}`}
                          onRichSend={sendRich} content={message.content} mentionLabels={mentionLabels} members={members} mentions={message.mentions ?? NO_MENTIONS} serverBacked={Boolean(props.reactionGroupId)}
                          resolveInlineAttachment={inlineAttachments.resolveInlineAttachment} onOpenInlineAttachment={inlineAttachments.openInlineAttachment} />
                      </div>
                    ) : null}
                    {!share && message.task ? (
                      <BotGroupTaskCard task={message.task} owned={botGroupTaskOwned(message.authorBotId, members)}
                        botId={message.authorBotId} inset={!thread} />
                    ) : null}
                    {!share && <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} />}
                    <BotGroupHandoffFiles files={message.files ?? []} workDir={props.plan?.workDir ?? null} />
                    {taskEntries}
                    {continued && showEdited ? (
                      <span data-testid="bot-group-edited-mark" className="select-none text-11 leading-[1.455] text-[var(--text-tertiary)]">
                        {t('bots.groupChat.server.edit.edited')}
                      </span>
                    ) : null}
                  </>
                )}
                {!thread ? reactions : null}
                {threadInBubble && threadPreview}
                </ChatBubble>
                {!thread ? actions : null}
              </div>
            )}
            {thread && !inlineThreadEdit ? reactions : null}
          </div>
          {threadOrFailureRow}
          {props.footer}
          {thread && message.outbox ? <BotGroupOutboxStatus entry={message.outbox} blocked={message.outboxBlocked} readOnly={props.readOnly} align="start" /> : null}
          {thread && sending && !message.outbox && !share ? <span className="sr-only">{t('bots.groupChat.timeline.sending')}</span> : null}
          {thread && !inlineThreadEdit ? actions : null}
        </div>
      </article>
      {inlineAttachments.previewNode}
    </Row>
  );
}

export const BotGroupTimelineItem = memo(BotGroupTimelineItemImpl);

export function BotGroupChatModeDivider({
  chatMode,
  actorName,
}: {
  chatMode: BotGroupChatMode;
  actorName?: string | null;
}) {
  const { t } = useTranslation();
  const label = actorName
    ? t(chatMode === 'topic' ? 'bots.groupChat.timeline.chatModeSwitchedToTopicBy' : 'bots.groupChat.timeline.chatModeSwitchedToStandardBy', { name: actorName })
    : t(chatMode === 'topic' ? 'bots.groupChat.timeline.chatModeSwitchedToTopic' : 'bots.groupChat.timeline.chatModeSwitchedToStandard');
  return (
    <div
      role="separator"
      data-testid="bot-group-chat-mode-divider"
      data-chat-mode={chatMode}
      className="my-3 flex select-none items-center gap-3 text-12 leading-[1.5] text-[var(--text-tertiary)]"
    >
      <span aria-hidden className="h-px flex-1 bg-[var(--border-default)]" />
      <span className="min-w-0 px-1 text-center [overflow-wrap:anywhere]">{label}</span>
      <span aria-hidden className="h-px flex-1 bg-[var(--border-default)]" />
    </div>
  );
}

function BotGroupOutboxStatus({ entry, blocked, readOnly, align = 'end' }: { entry: BotGroupOutboxEntry; blocked?: boolean; readOnly?: boolean; align?: 'start' | 'end' }) {
  const { t } = useTranslation();
  const confirmation = useOptionalConfirmDialog();
  const sending = entry.status === 'sending';
  const announce = useDelayedFlag(sending, 600);
  const delayed = useDelayedFlag(sending && !blocked, 30_000);
  const [editing, setEditing] = useState(false);
  const showHint = blocked || delayed;
  return (
    <>
      {sending && announce ? (
        <p role="status" className={showHint ? cn('max-w-full select-none text-12 leading-[1.33]',
          blocked ? 'text-[var(--text-secondary-mid)]' : 'text-[var(--text-primary)]', align === 'end' && 'text-right') : 'sr-only'}>
          <span className={showHint ? 'sr-only' : undefined}>{t('bots.groupChat.outbox.sending')}</span>
          {showHint ? <span>{blocked ? t('bots.groupChat.outbox.waitingForFailed') : t('bots.groupChat.outbox.awaitingConfirmation')}</span> : null}
        </p>
      ) : null}
      {entry.status === 'failed' ? (
        <div role="alert" className={cn('flex flex-wrap items-center gap-2', align === 'start' ? 'justify-start' : 'justify-end')}>
          <span className="flex select-none items-center gap-1 text-12 leading-[1.33] text-[var(--text-danger)]">
            <CircleAlert size={13} aria-hidden className="shrink-0" />
            {entry.errorKey === 'newChat.remoteOutbox.deliveryUnconfirmed'
              ? t('newChat.remoteOutbox.deliveryUnconfirmed') : t('bots.groupChat.outbox.failed')}
          </span>
          <Button
            variant="secondary"
            size="sm"
            compact
            type="button"
            disabled={readOnly || editing}
            onClick={async () => {
              setEditing(true);
              try {
                if (!await editBotGroupSend(entry.input.groupId, entry.input.clientId)) toast.warning(t('bots.groupChat.outbox.editBlocked'));
              } catch { toast.error(t('bots.groupChat.composer.sendFailed')); }
              finally { setEditing(false); }
            }}
          >
            {t('bots.groupChat.outbox.edit')}
          </Button>
          {entry.retryable !== false ? (
            <Button variant="secondary" size="sm" compact type="button" disabled={readOnly || editing} onClick={() => retryBotGroupSend(entry.input.groupId, entry.input.clientId)}>
              <RefreshCcw size={13} />
              {t('bots.retry')}
            </Button>
          ) : null}
          {entry.entryRevision !== undefined && confirmation ? (
            <Button
              variant="secondary" size="sm" compact type="button" disabled={readOnly || editing}
              onClick={async () => {
                const owner = getDataOwnerGeneration();
                setEditing(true);
                try {
                  if (await confirmation.confirm({
                    title: t('newChat.remoteOutbox.deleteConfirmTitle'),
                    confirmText: t('newChat.remoteOutbox.delete'),
                    cancelText: t('newChat.remoteOutbox.cancel'),
                    confirmVariant: 'destructive',
                  })) await discardFailedBotGroupSend(entry, owner);
                } catch { toast.error(t('newChat.remoteOutbox.other')); }
                finally { setEditing(false); }
              }}
            >
              {t('newChat.remoteOutbox.delete')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
