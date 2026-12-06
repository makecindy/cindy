import { memberContextMenuHandlers } from './BotGroupMemberContextMenu';
import { BotGroupProcess } from './BotGroupProcess';
import { Bot, FileText } from 'lucide-react';
import { canMentionBotGroupMember, groupShareSpeaker } from '@cindy/maker-shared/botGroupPresentation';
import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { countPasteLines, isLongPasteText } from '@/components/new-chat/longPasteText';
/**
 * 群聊时间线的一行（主时间线与话题面板共用），与伙伴私聊同一套气泡：
 *
 * - 自己的消息靠右，沿用用户气泡；其他人（伙伴与别的人）靠左：28px 头像 + 名字（text-13）+
 *   时刻（text-11），下面是一个卡片底、细边框的气泡。引用、任务卡、分工表、附件与贴回的话题
 *   回复都收在气泡里。同一作者五分钟内的连续消息合并：后续行不再带头像和名字，时刻只在悬停
 *   时出现在左侧槽位。
 * - 气泡按内容收窄，基础上限 720px；群聊主栏按可用空间扩展并调整操作栏，自己贴回的话题保持 560px。
 * - 表情回应贴在气泡外上角；消息操作栏（引用回复、话题、表情、更多）悬停时出现在气泡外侧，键盘
 *   聚焦与触屏时常显；话题入口是气泡下方一行。
 * - @ 点名在所有消息里都高亮：正文仍交给 MarkdownRenderer，高亮走 CSS Custom Highlight
 *   （不改 Markdown 的 DOM，也就不会和 React 抢节点）。
 * - 话题面板（`presentation="thread"`）去掉原消息及各方回复外层气泡：所有作者统一走左侧 28px 头像行
 *   + 全宽正文，已读标记行内随作者时间戳展示，表情回应排在正文下方，操作栏悬停浮在行右上角（触屏回落流内）。
 * - 轮次结束、分工结束与系统提示是居中的一行小字。
 *
 * 行用 `memo` 包住：父组件只在这条消息（或它的引用、安排快照、高亮状态）真的变了时才会
 * 让它重绘；回调一律是父组件的稳定引用，按消息 id 调用。
 */
import type { BotGroupAuthorKind } from '@cindy/maker-shared/botGroupChat';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import {
  memo,
  useId,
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
import { ChevronDown, ChevronUp, CircleAlert, CornerDownRight, RefreshCcw } from 'lucide-react';
import { BotGroupCapabilityNotice } from './BotGroupCapabilityNotice';
import { BotGroupThreadPreview, BotGroupThreadShareQuote, botGroupThreadShareLabel } from './BotGroupThreadViews';
import { toast } from '@/lib/toast';
import { editBotGroupSend, retryBotGroupSend, type BotGroupOutboxEntry } from './botGroupOutbox';

import { formatBotTimelineClock, formatBotTimelineDate, formatBotTimelineInlineTime } from '@cindy/maker-shared/botTimeline';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { ChatBubble, CHAT_BUBBLE_COLUMN_CLASS } from '@/components/chat/ChatBubble';
import { SessionQuickSendProvider } from '@/components/chat/SessionQuickSendContext';
import { ShareMessageCheckbox } from '@/components/chat/ShareMessageCheckbox';
import { CHAT_MESSAGE_LOCATE_TRANSITION_CLASS, CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS } from '@/components/chat/chatChrome';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import { isBotGroupCapabilityNoticeCode, isBotGroupRuntimeFailureCode } from '../../../shared/botGroupChat';
import { GroupMaskMessageAvatar } from './GroupMaskControls';
import { useGroupMask, maskIdentity } from './groupMaskPresentation';
import { BotAvatar } from './BotAvatar';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { BotGroupMentionCard, botGroupMentionMember } from './BotGroupMentionCard';
import { splitBotGroupMentionSegments } from './botGroupMentions';
import { BOT_GROUP_JOIN_SUMMARY_NAMES, botGroupNoticeKey } from './botGroupPresentation';
import {
  BotGroupHandoffFiles,
  BotGroupOrganizerTag,
  BotGroupPlanCard,
  BotGroupPlanEndDivider,
  type BotGroupPlanCardAction,
} from './BotGroupPlan';
import { BotGroupMessageAttachments } from './BotGroupMessageAttachments';
import { BotGroupQuoteBlock } from './BotGroupQuote';
import { BotGroupRuntimeFailureNotice } from './BotGroupRuntimeFailureNotice';
import { BotGroupLiveTaskCard, BotGroupTaskCard } from './BotGroupTaskCard';
import type { BotGroupTimelineMessage } from './BotGroupTimelineModel';
import { type ChatReactionReads, useChatReactions } from './useChatReactions';
import { ChatMessageHoverActions, ChatMessageReactions } from './ChatServerControls';

// ---- @ mention highlight ----------------------------------------------------------------

const MENTION_HIGHLIGHT = 'bot-group-mention';
const mentionRanges = new Map<object, Range[]>();
let highlightSyncQueued = false;
let highlightStyleInstalled = false;

type HighlightRegistry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
function highlightApi(): { registry: HighlightRegistry; Highlight: new (...ranges: Range[]) => unknown } | null {
  const registry = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
  const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return registry && typeof Highlight === 'function' ? { registry, Highlight } : null;
}

function installHighlightStyle(): void {
  if (highlightStyleInstalled || typeof document === 'undefined') return;
  highlightStyleInstalled = true;
  // One rule, rewritten in place: an earlier copy (a reload of this module) must not keep painting.
  const [existing, ...stale] = document.head.querySelectorAll<HTMLStyleElement>('style[data-bot-group-mention]');
  stale.forEach((copy) => copy.remove());
  const style = existing ?? document.createElement('style');
  style.dataset.botGroupMention = '';
  // Mentions read as the theme's link color with no fill; hovering one shows who it names.
  style.textContent = `::highlight(${MENTION_HIGHLIGHT}) { color: var(--msg-link); background-color: transparent; }`;
  if (!style.isConnected) document.head.append(style);
}

function syncMentionHighlight(): void {
  if (highlightSyncQueued) return;
  highlightSyncQueued = true;
  queueMicrotask(() => {
    highlightSyncQueued = false;
    const api = highlightApi();
    if (!api) return;
    const ranges = [...mentionRanges.values()].flat();
    if (ranges.length === 0) api.registry.delete(MENTION_HIGHLIGHT);
    else api.registry.set(MENTION_HIGHLIGHT, new api.Highlight(...ranges));
  });
}

function collectMentionRanges(root: HTMLElement, labels: readonly string[]): Range[] {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!node.data.includes('@') || node.parentElement?.closest('pre, code')) continue;
    let offset = 0;
    for (const segment of splitBotGroupMentionSegments(node.data, labels)) {
      if (segment.mention) {
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + segment.text.length);
        ranges.push(range);
      }
      offset += segment.text.length;
    }
  }
  return ranges;
}

const MENTION_CARD_OPEN_MS = 250;
const NO_MENTIONS: BotGroupMention = { all: false, botIds: [] };
const MENTION_CARD_CLOSE_MS = 150;
/** Sent human group messages show this many lines before offering the full text. */
const BOT_GROUP_MESSAGE_VISIBLE_LINES = 10;

/**
 * Message text as Markdown, with `@名字` of known members in the link color. Resting the pointer on a
 * mention shows that member's card; mentions are text ranges, so the hit test reads their boxes.
 */
/** Room the read check takes at the end of the last line (its 24px button reaches 16px into the text area). */
const READ_TAIL_WIDTH = 22;
const READ_TAIL_INLINE = new Set('SPAN A STRONG B EM I CODE DEL S SUB SUP MARK SMALL ABBR KBD BR TIME WBR'.split(' '));
const READ_TAIL_BLOCK = new Set('P DIV SECTION ARTICLE BLOCKQUOTE UL OL LI H1 H2 H3 H4 H5 H6 HEADER FOOTER MAIN ASIDE FIGURE FIGCAPTION DL DT DD'.split(' '));
const READ_TAIL_BLOCKED = new Set(['PRE', 'TABLE', 'IMG', 'SVG', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'HR', 'BUTTON', 'INPUT', 'TEXTAREA']);
const hasContent = (el: Element) => el.textContent?.trim() !== '' || el.querySelector('img,svg,video,audio,canvas') !== null;

/**
 * Reserves room for the read check at the end of the last line, the way chat bubbles do: an empty inline
 * block closes the last text block, so the check shares that line when it has room, and otherwise the
 * line wraps and the bubble grows by one row. A message that ends in a code block, table or picture has
 * no such line: returns false and the caller adds a row of its own. Excluded from the shared image.
 */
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

/** A row of its own for the read check, when the message does not end in a line of text. */
function ReadTailRow() {
  return <div aria-hidden {...{ [SHARE_EXCLUDE_ATTR]: '' }} className="h-5 shrink-0" />;
}

function BotGroupMessageText({ content, mentionLabels, members, mentions, serverBacked, authorKind, messageKey, onRichSend, sharing, readTail = false, readableLinks = false, clampLongText = false }: {
  messageKey?: string;
  /** Others' messages show bare URLs as short labels; my own keep the text as typed (bot-group-chat.md). */
  readableLinks?: boolean;
  onRichSend?: (text: string) => Promise<boolean>;
  /** Reserve room for the read check at the end of the last line. */
  readTail?: boolean;
  /** Group timelines keep a sent human message inline: ten lines, then an expand control. */
  clampLongText?: boolean;
  sharing: boolean;
  authorKind?: BotGroupAuthorKind; content: string; mentionLabels: readonly string[]; members: readonly BotGroupMemberView[];
  /** Who the message mentioned; decides whose card a highlighted name opens. */
  mentions: BotGroupMention;
  serverBacked: boolean;
}) {
  const { t } = useTranslation();
  const [textPreview, setTextPreview] = useState(false);
  const [longTextExpanded, setLongTextExpanded] = useState(false);
  const bodyId = useId();
  // A folded paste belongs to the sender's composer. Only the private topic root still
  // reads it here; group messages always show their body (bot-group-chat.md).
  const folded = !clampLongText && !sharing && authorKind !== 'bot' && isLongPasteText(content);
  const eligible = clampLongText && !sharing && authorKind !== 'bot';
  const newlineCount = useMemo(
    () => (eligible ? countPasteLines(content) : 0),
    [eligible, content],
  );
  // 换行符少不代表放得下：一段没有换行的长粘贴在气泡里会折成几十行。
  // 折叠后量一次真实溢出，把这类「一行超长」也纳入折叠；一旦溢出过就保持可折叠，
  // 否则展开后（没有高度上限）量不出溢出，按钮会自己消失、收不回去。
  const [overflows, setOverflows] = useState(false);
  const collapsible = eligible && (newlineCount > BOT_GROUP_MESSAGE_VISIBLE_LINES || overflows);
  // capped：只是把高度夹住，用来量「换行符少但实际很长」的段落；clamped：真的在折叠态。
  // 两者分开，data-collapsed 才不会对每条人类消息都写 true。
  const capped = eligible && !longTextExpanded;
  const clamped = collapsible && !longTextExpanded;
  const sender = useMemo(() => onRichSend ? { send: onRichSend } : null, [onRichSend]);
  const ref = useRef<HTMLDivElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<Range | null>(null);
  const [card, setCard] = useState<{ member: BotGroupMemberView; anchor: { left: number; top: number; width: number; height: number } } | null>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !eligible) { setOverflows(false); return; }
    // 只在被高度上限裁着的时候量：此时 scrollHeight 才是整段内容的真实高度。
    if (!capped) return;
    const measure = () => {
      // jsdom 没有布局（clientHeight 恒为 0），保持 false，退回换行符计数。
      if (!root.clientHeight) return;
      if (root.scrollHeight > root.clientHeight + 1) setOverflows(true);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [eligible, capped, content]);
  const labelsKey = mentionLabels.join('\u0000');
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !content.includes('@')) { rangesRef.current = []; return; }
    const api = highlightApi();
    if (api) installHighlightStyle();
    const owner = {};
    const refresh = () => {
      rangesRef.current = collectMentionRanges(root, mentionLabels);
      if (!api) return;
      mentionRanges.set(owner, rangesRef.current);
      syncMentionHighlight();
    };
    refresh();
    // Markdown may finish later (code highlighting, lazy blocks); follow its DOM.
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(refresh);
    observer?.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer?.disconnect();
      rangesRef.current = [];
      if (!api) return;
      mentionRanges.delete(owner);
      syncMentionHighlight();
    };
    // labelsKey stands in for the label array.
  }, [content, labelsKey, folded]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const [tailRow, setTailRow] = useState(false);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !readTail) { setTailRow(false); return; }
    let applying = false;
    const apply = () => { applying = true; setTailRow(!placeReadTail(root)); observer?.takeRecords(); applying = false; };
    // Markdown may finish later or re-render its last block: keep the tail at the very end.
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => { if (!applying) apply(); });
    observer?.observe(root, { childList: true, subtree: true, characterData: true });
    apply();
    return () => { observer?.disconnect(); root.querySelectorAll('[data-read-tail]').forEach(node => node.remove()); };
  }, [content, readTail, folded, clamped]);

  const schedule = (next: () => void, ms: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { timerRef.current = null; next(); }, ms);
  };
  const keepOpen = () => { if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = null; };
  const scheduleClose = () => { pendingRef.current = null; schedule(() => setCard(null), MENTION_CARD_CLOSE_MS); };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const root = ref.current;
    if (!root || rangesRef.current.length === 0) return;
    const { clientX: x, clientY: y } = event;
    const hit = rangesRef.current.find((range) => typeof range.getClientRects === 'function' && [...range.getClientRects()].some((box) =>
      x >= box.left && x <= box.right && y >= box.top && y <= box.bottom));
    // mentionLabels[0] is the broadcast label (BotGroupChatView).
    const member = hit ? botGroupMentionMember(hit.toString(), members, mentions, mentionLabels[0] ?? '', serverBacked) : undefined;
    root.style.cursor = member ? 'pointer' : '';
    if (!hit || !member) { if (pendingRef.current || card) scheduleClose(); return; }
    if (pendingRef.current === hit) return;
    pendingRef.current = hit;
    schedule(() => {
      const box = hit.getBoundingClientRect();
      const origin = root.getBoundingClientRect();
      setCard({ member, anchor: { left: box.left - origin.left, top: box.top - origin.top, width: box.width, height: box.height } });
    }, card ? 0 : MENTION_CARD_OPEN_MS);
  };
  return (
    <div className="relative min-w-0 break-words" onPointerMove={onPointerMove}
      onPointerLeave={() => { if (ref.current) ref.current.style.cursor = ''; scheduleClose(); }}>
      <div ref={ref} id={bodyId} data-bot-group-message-body="" data-collapsed={clamped ? 'true' : undefined}
        className={cn('min-w-0',
          eligible && 'whitespace-pre-wrap',
          capped && 'max-h-[10lh] overflow-hidden')}>
        <SessionQuickSendProvider value={authorKind === 'bot' ? sender : null}>
          {folded ? <InlineReferenceChip icon={<FileText aria-hidden />} label={t('newChat.pastedText.chipLabel', { lines: countPasteLines(content) })}
            onClick={() => setTextPreview(true)} /> : <MarkdownRenderer workingDir="" content={content} allowPrivilegedLinks={false} readableBareLinks={readableLinks}
            preserveGroupMessageLines={authorKind === 'user'} renderRichAnswers={authorKind === 'bot'} streamFadeKey={messageKey} />}
        </SessionQuickSendProvider>
      </div>
      {collapsible ? (
        <button
          type="button"
          aria-expanded={longTextExpanded}
          aria-controls={bodyId}
          onClick={() => setLongTextExpanded((expanded) => !expanded)}
          className={cn(
            'mt-2 inline-flex select-none items-center gap-1 rounded-full px-1 py-0.5',
            'text-12 font-medium leading-[1.667]',
            'text-[var(--text-secondary)] transition-colors',
            'hover:text-[var(--text-primary)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
          )}
        >
          {longTextExpanded
            ? t('chat.userMessage.collapseLongMessage')
            : t('bots.groupChat.timeline.expandFullMessage', {
                expand: t('chat.userMessage.expandLongMessage'),
                unit: t('chat.rewind.dialog.linesSuffix'),
                lines: newlineCount,
              })}
          {longTextExpanded ? <ChevronUp size={13} className="shrink-0" aria-hidden /> : <ChevronDown size={13} className="shrink-0" aria-hidden />}
        </button>
      ) : null}
      {textPreview && <ToolPayloadLightbox payload={{ kind: 'text', title: t('newChat.pastedText.previewTitle'), text: content }}
        onClose={() => setTextPreview(false)} />}
      {readTail && tailRow ? <ReadTailRow /> : null}
      <BotGroupMentionCard member={card?.member ?? null} anchor={card?.anchor ?? null}
        onPointerEnter={keepOpen} onPointerLeave={scheduleClose} />
    </div>
  );
}

// ---- Pieces ----------------------------------------------------------------------------

/** Quiet pill after an author name (负责人, 第 k 步, 带了某某, 部门). */
export function BotGroupNameTag({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <Badge title={title} className="max-w-[12rem] truncate">
      {children}
    </Badge>
  );
}

/** One quiet centered line per local day, in the flow like the private chat's time stamps. */
export function BotGroupDateDivider({ timestamp, locale, timelineDay }: { timestamp: number; locale: string; timelineDay: number }) {
  return (
    <div data-testid="bot-group-date-divider" className="mt-6 flex select-none justify-center first:mt-0">
      <span className="text-11 leading-4 text-[var(--text-tertiary)]">
        {formatBotTimelineDate(timestamp, locale, timelineDay)}
      </span>
    </div>
  );
}

/** Unread boundary on the group main timeline, matching the 1:1 companion chat's NEW divider. */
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

// ---- The row ---------------------------------------------------------------------------

export interface BotGroupTimelineItemProps {
  firstRow?: boolean;
  /** `thread` renders a full-width, bubble-free discussion row inside the right-side 话题 panel. */
  presentation?: 'bubble' | 'thread';
  pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates;
  message: BotGroupTimelineMessage;
  /** Same author as the row above within five minutes: no avatar or name. */
  continued: boolean;
  /** Fold compact date + clock into this row's timestamp instead of a centered date divider. */
  inlineDate?: boolean;
  timelineDay?: number;
  /** Author name as this reader sees it (`伙伴名 (所属用户昵称)` where it applies). */
  authorName: string;
  /** Avatar identity of the author (the organizer on a 安排卡). */
  avatar?: { name: string; avatar: string | null; avatarUrl?: string | null; avatarColor: string | null };
  /** Bots a human author brought into the group: 「带了某某」. */
  ownerOf?: string;
  /** Same-organization colleague leaf department (strictly same-org viewers only). */
  department?: string;
  /** Full department path tooltip (strictly same-org viewers only). */
  departmentPath?: string;
  /** True only for enterprise viewers looking at an external human member. */
  external?: boolean;
  /** 「第 k 步」 on a step hand-off. */
  stepNumber?: number;
  members: readonly BotGroupMemberView[];
  mentionLabels: readonly string[];
  locale: string;
  shareScope: string;
  sharing: boolean;
  /** Group timelines show a long human message inline; private topic roots keep the paste chip. */
  clampLongText?: boolean;
  /** Context-only roots have no action owner; do not offer sharing or mutations. */
  showActions?: boolean;
  /** Server group id: reactions and the toolbar's reaction picker. */
  reactionGroupId?: string;
  /** Server conversation id for attachment retry (covers both groups and direct chats). */
  attachmentGroupId?: string;
  /** The group's server lists who has read a message (`supportsMessageReaders`). */
  readersEnabled?: boolean;
  /** The message's reaction version (`messageReactionRevision`): who reacted is re-read when it moves. */
  reactionRevision?: string;
  reactionReads?: ChatReactionReads;
  quoteDisplay?: BotGroupQuoteDisplay;
  onLocateQuote?: (quote: BotGroupQuoteView) => void;
  onQuote?: (messageId: string) => void;
  onOpenThread?: (messageId: string, focusMessageId?: string) => void;
  menuActions?: Parameters<typeof ChatMessageHoverActions>[0]['menuActions'];
  footer?: ReactNode;
  /** This client changed the message (a reaction): the timeline refreshes its copy. */
  onChanged: (messageId: string) => void;
  highlighted?: boolean;
  /** Focusable only as a jump target, so a click elsewhere keeps its usual focus. */
  focusable?: boolean;
  /** Arrived while the reader was watching: fade in (opacity only). */
  entering?: boolean;
  // Round and plan pieces; the Thread panel leaves them out.
  canContinue?: boolean;
  continuing?: boolean;
  onContinue?: () => void;
  plan?: BotGroupPlanView;
  planActionable?: boolean;
  planReassignable?: boolean;
  planPending?: BotGroupPlanCardAction | null;
  /** Live start of the plan's running step (its Session's turn), for the elapsed time. */
  planRunningSince?: number | null;
  /** Finish time of each done step (1-based), read off its hand-off message. */
  planDoneAt?: ReadonlyMap<number, number>;
  onPlanAction?: (action: 'start' | 'dismiss', planId: string) => void;
  readOnly?: boolean;
  /** Explicit component submissions use this room or thread, independently of composer drafts. */
  onRichSend?: (text: string) => Promise<boolean>;
  onEditStep?: (planId: string, step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string) => void;
  /** Present on the open 分工 card for whoever may press 继续 (§7.4). */
  onPlanAutoContinue?: (planId: string, on: boolean) => void;
  /** Deduplicated names when consecutive `member-joined` system notices are collapsed onto this row. */
  joinedNames?: readonly string[];
  /** Whether the group's own Cindy is enabled (decides if its avatar/name can be directly @-mentioned). */
  assistantEnabled?: boolean;
  /** Left-click avatar/name inserts `@member ` into the active composer. */
  onMentionMember?: (memberId: string) => void;
  /** Right-click (or ContextMenu / Shift+F10) on avatar/name opens the shared member context menu. */
  onMemberContextMenu?: (member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => void;
}

function Row({ message, highlighted, focusable, entering, block, children, firstRow = true, thread = false }: {
  firstRow?: boolean;
  thread?: boolean;
  message: BotGroupTimelineMessage; highlighted?: boolean; focusable?: boolean; entering?: boolean;
  /** Space above: a new author block, a merged line, or a compact system line. */
  block: 'author' | 'continued' | 'system';
  children: ReactNode;
}) {
  return (
    <div
      data-bot-group-message-id={message.id}
      tabIndex={focusable ? -1 : undefined}
      className={cn(
        'rounded-lg outline-none', firstRow && 'first:mt-0',
        CHAT_MESSAGE_LOCATE_TRANSITION_CLASS,
        block === 'continued' ? (thread ? 'mt-1' : 'mt-0.5') : block === 'author' ? (thread ? 'mt-4' : 'mt-3.5') : 'mt-3',
        entering && 'animate-fade-in motion-reduce:animate-none',
        highlighted && CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS,
      )}
    >
      {children}
    </div>
  );
}

function SystemLine({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex select-none items-center gap-3 text-12 text-[var(--text-tertiary)]">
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

/** A task card is live only for a member of this group whose teammate is mine; unknown authors are snapshots. */
export function botGroupTaskOwned(authorBotId: string | null, members: readonly BotGroupMemberView[]): boolean {
  const author = authorBotId ? members.find((member) => member.botId === authorBotId) : undefined;
  return author !== undefined && author.isOwned !== false;
}

function BotGroupTimelineItemImpl(props: BotGroupTimelineItemProps) {
  const mask = useGroupMask();
  const { t } = useTranslation();
  const { message, authorName, members, mentionLabels, locale, shareScope, sharing } = props;
  const controls = useChatReactions(props.reactionGroupId, message, props.onChanged, props.reactionReads);
  const attribution = message.maskAttribution ? { self: maskIdentity(message.maskAttribution.self), companion: maskIdentity(message.maskAttribution.companion) }
    : mask?.attributions[message.id];
  const thread = props.presentation === 'thread';
  const continued = props.continued && !attribution;
  const rowProps = { message, firstRow: props.firstRow, thread, highlighted: props.highlighted, focusable: props.focusable, entering: props.entering };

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
  // The full timeline read supplies plans alongside their messages. A missing detail
  // here has no known organizer or kind: retain the fallback without inventing authorship.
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
            code={message.runtimeFailureCode}
            reason={message.runtimeFailureReason}
            diagnostic={message.runtimeFailureDiagnostic}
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
        <p className="select-none text-center text-12 leading-5 text-[var(--text-tertiary)]">{key ? t(key, { name }) : message.content}</p>
      </Row>
    );
  }

  const sending = message.pending && !message.sendConfirmed;
  const shareable = message.kind === 'message' && !message.pending;
  const shareAttrs = shareable ? { [SHARE_SESSION_ATTR]: shareScope, [SHARE_MESSAGE_ATTR]: message.id } : {};
  const hasText = message.content.trim().length > 0;
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  const self = message.authorKind === 'user' && message.isSelf !== false;
  // One check once sent, two once another member has read it; not while sending or after a failed send.
  // It sits inside the bubble at the bottom right, at the end of the last line when there is room (the
  // text reserves that space, see `placeReadTail`). In a server group it opens who has read the message.
  const hasReadMark = self && message.readByOthers !== undefined && shareable && !message.outbox && !message.deleted && (hasText || hasAttachments) && !message.threadShare;
  const readMark = hasReadMark ? (
    <ChatReadReceipt groupId={props.reactionGroupId} messageId={message.id} read={message.readByOthers!} members={members}
      interactive={props.readersEnabled === true && !sharing} placement={thread ? 'inline' : 'bubble-corner'} />
  ) : null;
  const reactions = !message.pending ? <ChatMessageReactions groupId={props.reactionGroupId} message={message} members={members} reactionRevision={props.reactionRevision} align={self && !thread ? 'right' : 'left'} inline={thread} controls={controls} /> : null;
  const quote = props.quoteDisplay ? (
    <BotGroupQuoteBlock
      display={props.quoteDisplay}
      onLocate={props.onLocateQuote && message.quote ? () => props.onLocateQuote!(message.quote!) : undefined}
      // In a bubble the quote leads the text; without one it lines up with the message's side.
      align={!thread && self && (message.threadShare || (!hasText && !hasAttachments)) ? 'right' : 'left'}
    />
  ) : null;
  const attachmentGroupId = props.attachmentGroupId ?? props.reactionGroupId;
  const retryAttachment = attachmentGroupId
    ? (attachment: BotGroupAttachment) => {
        void window.electronAPI?.maker?.chatServer?.manage?.({
          groupId: attachmentGroupId,
          action: { type: 'retryAttachment', mediaId: attachment.id, name: attachment.name },
        });
      }
    : undefined;
  const share = message.threadShare;
  const threadPreview = !message.pending && props.onOpenThread && (message.replyCount ?? 0) > 0 ? (
    <BotGroupThreadPreview message={message} members={members}
      onOpen={() => props.onOpenThread!(message.id)} />
  ) : null;
  const shareBody = share ? <>
    <p className="flex select-none items-center gap-1 text-12 text-[var(--text-tertiary)]">
      <CornerDownRight size={12} aria-hidden />{sending ? t('bots.groupChat.timeline.sending') : botGroupThreadShareLabel(share, t)}</p>
    <BotGroupThreadShareQuote corner={self && !thread ? reactions : undefined} share={share} members={members} inset={!self && !thread} richScope={props.reactionGroupId ?? shareScope}
      attachments={<BotGroupMessageAttachments attachments={share.attachments} align="start" onRetryAttachment={retryAttachment} />}
      onOpenThread={!message.pending && props.onOpenThread ? () => props.onOpenThread!(share.threadRootId, share.messageId) : undefined} />
  </> : null;
  // Keep every action slot while awaiting the server id; inert prevents premature interaction.
  const actions = message.kind === 'message' && props.showActions !== false ? (
    <div className={cn('contents', message.pending && 'invisible')} inert={message.pending || undefined} aria-hidden={message.pending || undefined}>
      <ChatMessageHoverActions
        pluginUi={props.pluginUi}
        groupId={props.reactionGroupId}
        shareScope={shareScope}
        message={message}
        members={members}
        align={self && !thread ? 'right' : 'left'}
        toolbarPlacement={thread ? 'overlay' : 'side'}
        onQuote={props.onQuote ? () => props.onQuote!(message.id) : undefined}
        onReply={props.onOpenThread ? () => props.onOpenThread!(message.id) : undefined}
        controls={controls}
        copyText={share ? share.status === 'available' ? share.content : '' : undefined}
        replyCountShown={Boolean(threadPreview)}
        menuActions={props.menuActions}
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

  if (message.kind === 'message' && self && !thread) {
    return (
      <Row {...rowProps} block={continued ? 'continued' : 'author'}>
        {props.inlineDate && timed ? (
          <div className={cn('mb-1 flex justify-end', attribution && 'pr-10')}>
            <time
              dateTime={dateTime}
              data-testid="bot-group-self-inline-time"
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
          aria-busy={sending && message.outbox?.status !== 'failed' ? true : undefined}
          className={cn('group/message chat-bubble-layout relative flex min-w-0 items-start justify-end gap-2.5 rounded-lg py-0.5', sharing && 'ml-10', attribution && 'pr-10')}
        >
          {sharing && shareable ? <ShareMessageCheckbox clientId={message.id} /> : null}
          <div className={cn('flex min-w-0 flex-col items-end gap-1.5 transition-opacity', share ? 'chat-bubble-column max-w-[min(560px,calc(100%-var(--chat-bubble-gutter,120px)))]' : CHAT_BUBBLE_COLUMN_CLASS, sending && message.outbox?.status !== 'failed' && 'opacity-60')}>
            {exportHeader}
            <div data-reaction-anchor="" className={cn("relative flex min-w-0 max-w-full flex-col items-end gap-1.5", threadPreview && "self-stretch")}>
              {share ? <div className="relative flex w-full min-w-0 max-w-full flex-col items-end gap-1.5">{quote}{shareBody}{actions}</div> : null}
              {/* A short root and its wider thread entry share the column width and both edges. */}
              {!share && (hasText || hasAttachments) ? (
                <div className={cn("flex min-w-0 max-w-full flex-col", threadPreview ? "w-full" : "w-fit")}>
                  <div className="relative min-w-0 max-w-full">
                    <ChatBubble speaker="user"
                      data-testid="bot-group-self-bubble"
                      className="flex flex-col gap-2"
                    >
                      {quote}
                      {hasText ? <BotGroupMessageText authorKind={message.authorKind} content={message.content} mentionLabels={mentionLabels} members={members} mentions={message.mentions ?? NO_MENTIONS} serverBacked={Boolean(props.reactionGroupId)} sharing={sharing} clampLongText={props.clampLongText} readTail={hasReadMark && !hasAttachments} /> : null}
                      <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} />
                      {hasReadMark && hasAttachments ? <ReadTailRow /> : null}
                      {readMark}
                    </ChatBubble>
                    {actions}
                  </div>
                </div>
              ) : null}
              {!share && !hasText && !hasAttachments ? <div className="relative">{quote}{actions}</div> : null}
              {!share && reactions}
            </div>
            {threadPreview}
            {props.footer}
            {message.outbox ? <BotGroupOutboxStatus entry={message.outbox} readOnly={props.readOnly} /> : null}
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
      </Row>
    );
  }

  // A server queue stands on its own under the request: the turns it lines up, never folded
  // into someone's reply (bot-group-chat.md §7).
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
                // Only the creator, an owner or an admin may change who speaks next.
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
  // A legacy plan is signed by its human creator; present the organizer without changing authorship.
  const isPlanCard = message.kind === 'plan';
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
          title={thread ? resolvedAuthorName : undefined}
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
          title={thread ? resolvedAuthorName : undefined}
          className="min-w-0 truncate text-13 font-medium leading-5 text-[var(--text-primary)]"
        >
          {resolvedAuthorName}
        </span>
      )}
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
      {thread && self ? readMark : null}
    </>
  );
  return (
    <Row {...rowProps} block={continued ? 'continued' : 'author'}>
      <article
        {...shareAttrs}
        {...shareSpeakerAttr}
        {...(sharing ? { [SHARE_STRIP_CLASS_ATTR]: 'ml-8' } : {})}
        data-reaction-anchor={thread ? '' : undefined}
        data-testid={thread && message.outbox ? 'bot-group-outbox' : undefined}
        data-status={thread ? message.outbox?.status : undefined}
        aria-busy={thread && sending && message.outbox?.status !== 'failed' ? true : undefined}
        className={cn('group/message relative flex min-w-0 items-start gap-2.5 rounded-lg py-0.5', sharing && 'ml-8')}
      >
        {sharing && shareable ? <ShareMessageCheckbox clientId={message.id} /> : null}
        <div className="flex w-7 shrink-0 justify-end">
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
        <div className={cn('chat-bubble-layout flex min-w-0 flex-1 flex-col items-start gap-1', thread && sending && message.outbox?.status !== 'failed' && 'opacity-60 transition-opacity')}>
          {!continued && <span {...(exportHeader ? { [SHARE_EXCLUDE_ATTR]: '' } : {})} className={cn('flex min-w-0 max-w-full select-none gap-1.5', thread ? 'chat-thread-author items-center' : 'items-baseline')}>
            {authorHeaderContent}
          </span>}
          {exportHeader}
          <div className={cn('relative flex min-w-0 flex-col',
            thread ? 'w-full' : CHAT_BUBBLE_COLUMN_CLASS,
            !thread && message.authorKind === 'bot' && hasRichAnswer(share?.content ?? message.content) && 'w-full')}>
            {message.process && message.process.groupId === props.reactionGroupId ? <BotGroupProcess process={message.process}
              member={members.find(member => member.botId === message.authorBotId)} /> : null}
            <ChatBubble bare={thread} data-reaction-anchor={thread ? undefined : ''} data-thread-bare={thread ? '' : undefined} data-testid={self ? 'bot-group-self-bubble' : 'bot-group-bubble'} className="flex flex-col gap-2">
              {isPlanCard ? (
                <div>
                  <BotGroupPlanCard
                    plan={props.plan}
                    members={members}
                    actionable={props.planActionable ?? false}
                    reassignable={props.planReassignable ?? false}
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
                  {!share && hasText ? (
                    <div className="min-w-0">
                      <BotGroupMessageText sharing={sharing} authorKind={message.authorKind} readableLinks={!self} clampLongText={props.clampLongText} messageKey={`group:${props.reactionGroupId ?? shareScope}:${message.id}`}
                        onRichSend={!props.readOnly && !sharing ? props.onRichSend : undefined} content={message.content} mentionLabels={mentionLabels} members={members} mentions={message.mentions ?? NO_MENTIONS} serverBacked={Boolean(props.reactionGroupId)} />
                    </div>
                  ) : null}
                  {/* A task this teammate started from the group, under what it said about it; mine is live
                      where it runs, another owner's is a snapshot. An author no longer in the group is unknown:
                      its task may run on another computer, so it stays a snapshot rather than a lookup here. */}
                  {!share && message.task ? (
                    <BotGroupTaskCard task={message.task} owned={botGroupTaskOwned(message.authorBotId, members)}
                      botId={message.authorBotId} />
                  ) : null}
                  {!share && message.liveTask ? <BotGroupLiveTaskCard task={message.liveTask} /> : null}
                  {!share && <BotGroupMessageAttachments attachments={message.attachments ?? []} align="start" onRetryAttachment={retryAttachment} />}
                  <BotGroupHandoffFiles files={message.files ?? []} workDir={props.plan?.workDir ?? null} />
                </>
              )}
              {!thread ? actions : null}
              {!thread ? reactions : null}
            </ChatBubble>
            {thread ? reactions : null}
            {thread && continued && self && readMark ? <div className="mt-0.5 flex items-center">{readMark}</div> : null}
          </div>
          {threadPreview}
          {props.footer}
          {thread && message.outbox ? <BotGroupOutboxStatus entry={message.outbox} readOnly={props.readOnly} align="start" /> : null}
          {thread && sending && !message.outbox && !share ? <span className="sr-only">{t('bots.groupChat.timeline.sending')}</span> : null}
          {thread ? actions : null}
        </div>
      </article>
    </Row>
  );
}

export const BotGroupTimelineItem = memo(BotGroupTimelineItemImpl);

/** Queue feedback shares the same message row, so receipts do not remount its content. */
function BotGroupOutboxStatus({ entry, readOnly, align = 'end' }: { entry: BotGroupOutboxEntry; readOnly?: boolean; align?: 'start' | 'end' }) {
  const { t } = useTranslation();
  const sending = entry.status === 'sending';
  const [slow, setSlow] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!sending) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 600);
    return () => window.clearTimeout(timer);
  }, [sending]);
  return (
    <>
      {sending && slow ? (
        // Pending opacity already conveys sending. Keep the delayed announcement
        // out of layout so a receipt cannot add/remove a line under the bubble.
        <p role="status" className="sr-only">
          {t('bots.groupChat.outbox.sending')}
        </p>
      ) : null}
      {entry.status === 'failed' ? (
        <div role="alert" className={cn('flex flex-wrap items-center gap-2', align === 'start' ? 'justify-start' : 'justify-end')}>
          <span className="flex select-none items-center gap-1 text-12 leading-[1.33] text-[var(--text-danger)]">
            <CircleAlert size={13} aria-hidden className="shrink-0" />
            {t('bots.groupChat.outbox.failed')}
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
        </div>
      ) : null}
    </>
  );
}
