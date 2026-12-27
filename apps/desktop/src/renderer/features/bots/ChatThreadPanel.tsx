import { activeBotGroupSlowmodeSeconds, canStopBotGroupSpeaker } from '@cindy/maker-shared/botGroupChat';
import { botGroupRichAnswerMentions, canMentionBotGroupMember, chatGroupOwnedCompanionLabels, interleaveBotGroupWork, type BotGroupMentionContextInput } from '@cindy/maker-shared/botGroupPresentation';
import { useSplitPaneFocus } from '../cc-agent/splitPaneFocus';
import { acknowledgeVisibleGroupTaskResults } from './botGroupTaskResultRead';
import { BotGroupProgressStrip, BotGroupSpeakerInteraction, botGroupAutoOpenSpeaker, type BotGroupLiveSpeaker } from './BotGroupLiveStatus';
import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { useProcessDisclosureScroll } from './useProcessDisclosureScroll';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Bell, BellRing, CornerDownRight, Lock, MessageSquareShare, MoreHorizontal, Pencil, Trash2, Unlock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useGroupMask, useGroupMentionHistory } from './groupMaskPresentation';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Tip } from '@/components/ui/tooltip';
import { RenameTopicDialog } from './RenameTopicDialog';
import { useAttachments } from '@/hooks/useAttachments';
import { useGroupAttachmentDrop } from '@/hooks/useGroupAttachmentDrop';
import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import { shareSelectionStore, useShareSelectionActive } from '@/components/chat/shareSelectionStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { BotGroupAttachment, BotGroupDetail, BotGroupExecutionFailureView, BotGroupMemberView, BotGroupMessageView, BotGroupQuoteDisplay, BotGroupQuoteView, ChatServerApi } from '../../../shared/botGroupChat';
import { discardThreadRecoveries, forgetThreadRecovery, readThreadRecovery, writeThreadRecovery } from '@/lib/threadReplyRecovery';
import { recoverThreadReply, rememberThreadReply } from './botGroupThreadReplies';
import { useBotGroupQuoteDraft } from './useBotGroupQuoteDraft';
import { BotGroupSelectionQuoteButton } from './BotGroupSelectionQuoteButton';
import { botGroupQuoteFromMessage, isBotGroupMessageQuotable, isBotGroupMessageEditable, patchBotGroupMessageAttachments, resolveBotGroupQuote } from '../../../shared/botGroupChat';
import { useBotGroupMessageEdit } from './useBotGroupMessageEdit';
import { botGroupAttachmentPreview, botGroupAttachmentScope, botGroupThreadDraftKey, refreshPendingBotGroupAttachments } from './botGroupAttachments';
import { applyOptimisticBotGroupThreadRead, refreshBotGroups } from './botGroupStore';
import { canMentionAllInBotGroup, groupOwnBotGroupMessageFailures, mergeBotGroupMessages } from './botGroupPresentation';
import { BotGroupComposer, type BotGroupComposerHandle, type BotGroupOutgoingMessage, type BotGroupSendOutcome } from './BotGroupComposer';
import { BotGroupMemberContextMenu, type BotGroupMemberContextMenuState } from './BotGroupMemberContextMenu';
import { focusBotGroupComposer } from './botGroupTextInput';
import { BotGroupTimelineItem, BotGroupUnreadDivider, hasBotGroupReadMark } from './BotGroupTimelineItem';
import { BOT_GROUP_BOT_BROADCAST_LABELS } from './BotGroupMentionCard';
import {
  botGroupMemberDisplayName,
  botGroupOwnedBotNames,
  layoutBotGroupTimeline,
  matchBotGroupPendingSends,
  pendingBotGroupMessage,
  pendingBotGroupMessageId,
  stabilizeById,
  type BotGroupPendingSend,
  type BotGroupTimelineMessage,
} from './BotGroupTimelineModel';
import { ChatReactionReads } from './useChatReactions';
import { chatErrorKey, threadAccessLost } from './chatError';
import { messageReactionRevision } from './ChatServerControls';
import { ThreadPanel, ThreadPanelRoot } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';
import { ThreadMessageWindow } from './ThreadMessageWindow';
import { locateGroupMessage } from './groupMessageLocate';
import { Checkbox } from '@/components/ui/checkbox';
const key = (name: string) => `bots.groupChat.server.${name}`;
const api = () => window.electronAPI.maker.chatServer;
const richReplyAttempts = { owner: getDataOwnerGeneration().dataOwnerId, ids: new Map<string, string>() };
function richReplyClientId(key: string, scope: string): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (richReplyAttempts.owner !== owner) { richReplyAttempts.owner = owner; richReplyAttempts.ids.clear(); }
  const saved = readThreadRecovery(scope);
  const persisted = saved && typeof saved === 'object' && 'attempt' in saved && saved.attempt === key
    && 'clientId' in saved && typeof saved.clientId === 'string' ? saved.clientId : undefined;
  const clientId = richReplyAttempts.ids.get(key) ?? persisted ?? crypto.randomUUID();
  writeThreadRecovery(scope, { clientId, attempt: key });
  richReplyAttempts.ids.delete(key);
  richReplyAttempts.ids.set(key, clientId);
  if (richReplyAttempts.ids.size > 256) richReplyAttempts.ids.delete(richReplyAttempts.ids.keys().next().value!);
  return clientId;
}
const STICK_TO_BOTTOM_PX = 48;
const FOCUS_PAGE_LIMIT = 5;

interface ThreadWindow {
  revision: string; root: BotGroupMessageView; replies: BotGroupMessageView[];
  executionFailures: BotGroupExecutionFailureView[]; hasMore: boolean; pageBefore?: number;
}
const threadWindows = new Map<string, ThreadWindow>();
let windowsOwner = getDataOwnerGeneration();
function windows() {
  if (!isDataOwnerGenerationCurrent(windowsOwner)) { threadWindows.clear(); windowsOwner = getDataOwnerGeneration(); }
  return threadWindows;
}

export type BotGroupSharedReplies = ReadonlyMap<string, { messageId: string; bySelf: boolean }>;

const unpostedStore = { owner: getDataOwnerGeneration().dataOwnerId, replies: new Map<string, ReadonlySet<string>>(), listeners: new Set<() => void>() };
const NONE_UNPOSTED: ReadonlySet<string> = new Set();
function unpostedReplies() {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (unpostedStore.owner !== owner) { unpostedStore.owner = owner; unpostedStore.replies.clear(); }
  return unpostedStore.replies;
}
function updateUnposted(key: string, update: (previous: ReadonlySet<string>) => ReadonlySet<string>) {
  const queue = unpostedReplies();
  const next = update(queue.get(key) ?? NONE_UNPOSTED);
  if (next.size) queue.set(key, next); else queue.delete(key);
  for (const listener of unpostedStore.listeners) listener();
}
function useUnposted(key: string): ReadonlySet<string> {
  return useSyncExternalStore(
    useCallback(listener => { unpostedStore.listeners.add(listener); return () => { unpostedStore.listeners.delete(listener); }; }, []),
    () => unpostedReplies().get(key) ?? NONE_UNPOSTED);
}

interface FollowSave {
  saving: boolean;
  wanted: boolean | null;
  intent?: boolean;
  saved: boolean | undefined;
  writes: number;
  panel?: { show: (following: boolean | undefined) => void; fail: (message: string) => void; reread: () => void };
}
const followSaveStore = { owner: getDataOwnerGeneration().dataOwnerId, saves: new Map<string, FollowSave>() };
function followSave(key: string): FollowSave {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (followSaveStore.owner !== owner) { followSaveStore.owner = owner; followSaveStore.saves.clear(); }
  let save = followSaveStore.saves.get(key);
  if (!save) { save = { saving: false, wanted: null, saved: undefined, writes: 0 }; followSaveStore.saves.set(key, save); }
  return save;
}
async function runFollowSave(key: string, groupId: string, rootId: string, save: FollowSave, failureText: (code?: string) => string) {
  if (save.saving) return;
  save.saving = true;
  save.writes += 1;
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  const ownerCurrent = () => getDataOwnerGeneration().dataOwnerId === ownerId;
  let uncertain = false;
  try {
    while (save.wanted !== null && (uncertain || save.wanted !== save.saved)) {
      const wanted: boolean = save.wanted;
      save.wanted = null;
      let failure: string | null = null;
      try {
        const result = await api().followThread({ groupId, rootId, following: wanted });
        if (result.ok) { save.saved = result.following; uncertain = false; }
        else failure = failureText(result.errorCode);
      } catch { failure = failureText(); }
      if (failure) uncertain = true;
      if (!ownerCurrent()) return;
      if (save.wanted !== null) continue;
      save.panel?.show(save.saved);
      if (failure) save.panel?.fail(failure);
    }
  } finally {
    save.saving = false;
    save.wanted = null;
    save.writes += 1;
    if (uncertain && ownerCurrent()) save.panel?.reread();
    if (!save.panel && followSaveStore.saves.get(key) === save) followSaveStore.saves.delete(key);
  }
}

export function animateThreadPanel(panel: HTMLElement, direction: 'open' | 'close'): Animation | null {
  const style = getComputedStyle(panel);
  const token = style.getPropertyValue('--motion-base').trim();
  const duration = parseFloat(token) * (token.endsWith('ms') ? 1 : 1000);
  if (!panel.animate || !Number.isFinite(duration) || duration <= 0) return null;
  const from = direction === 'open' ? 'translateX(100%)' : style.transform || 'none';
  const to = direction === 'open' ? 'translateX(0)' : 'translateX(100%)';
  return panel.animate([{ transform: from }, { transform: to }], {
    duration, easing: style.getPropertyValue('--motion-ease-move').trim() || 'linear', fill: 'forwards',
  });
}

const THREAD_SKELETON_DELAY_MS = 150;
const THREAD_REVEAL_MS = 180;
const THREAD_SKELETON_ROWS = [
  ['w-[78%]', 'w-[52%]'],
  ['w-[64%]'],
  ['w-[84%]', 'w-[42%]'],
] as const;

function ThreadMessageSkeletonRow({ lines, firstRow = false }: { lines: readonly string[]; firstRow?: boolean }) {
  return (
    <div aria-hidden className={cn('flex min-w-0 items-start gap-2.5 py-0.5', !firstRow && 'mt-4')}>
      <div className="mt-0.5 h-7 w-7 shrink-0 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          <div className="h-3.5 w-20 rounded-lg bg-[var(--surface-chip)] motion-safe:animate-pulse" />
          <div className="h-3 w-10 rounded-lg bg-[var(--surface-chip)] opacity-70 motion-safe:animate-pulse" />
        </div>
        <div className="flex w-full flex-col gap-1.5">
          {lines.map((width, index) => (
            <div key={index} className={cn('h-3.5 rounded-lg bg-[var(--surface-chip)] motion-safe:animate-pulse', width)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function ThreadRepliesSkeleton({ count, label }: { count: number; label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} data-testid="bot-group-thread-skeleton" className="flex min-w-0 flex-col">
      {Array.from({ length: count }, (_, index) => (
        <ThreadMessageSkeletonRow key={index} lines={THREAD_SKELETON_ROWS[index % THREAD_SKELETON_ROWS.length]!} />
      ))}
    </div>
  );
}

export function ChatThreadPanel({ group, rootId, timelineDay, speakers = [], onStop, stopping = false, quoteSources = group.messages, focus: externalFocus, sharedReplies, onPostPending, onRevealShare, onDeleteMessage, onToggleLockTopic, onRenameTopic, onViewSession, onOpenBotChat, canOpenBotChat, onBack, onClose, resize, embedded = false, visible = true, sidebarSessionId, onRootResolved }: {
  speakers?: BotGroupLiveSpeaker[];
  onStop?: (scope?: 'all') => void;
  stopping?: boolean;
  group: BotGroupDetail; rootId: string; quoteSources?: readonly BotGroupMessageView[];
  timelineDay?: number;
  focus?: { messageId: string; nonce: number; personalMention?: boolean } | null;
  sharedReplies?: BotGroupSharedReplies;
  onPostPending?: (source: BotGroupMessageView) => (messageId: string | null) => void;
  onRevealShare?: (messageId: string) => boolean;
  onDeleteMessage?: (messageId: string) => Promise<void> | void;
  onToggleLockTopic?: (message: BotGroupMessageView) => Promise<void> | void;
  onRenameTopic?: (message: BotGroupMessageView, title: string) => Promise<boolean> | boolean;
  onViewSession?: (sessionId: string, deviceId?: string) => void;
  onOpenBotChat?: (member: BotGroupMemberView) => void;
  canOpenBotChat?: (member: BotGroupMemberView | null | undefined) => boolean;
  onBack?: () => void;
  onClose: () => void;
  resize?: ThreadPanelResize;
  embedded?: boolean;
  visible?: boolean;
  sidebarSessionId?: string;
  onRootResolved?: (root: BotGroupMessageView) => void;
}) {
  const { t, i18n } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates();
  const locale = i18n.language;
  const shareScope = `bot-group:${group.id}:thread:${rootId}`;
  const mask = useGroupMask(group.id);
  const mentionHistory = useGroupMentionHistory(group.id);
  const [quoteFocus, setQuoteFocus] = useState<{ messageId: string; nonce: number; externalNonce?: number }>();
  const focus: typeof externalFocus = quoteFocus && quoteFocus.externalNonce === externalFocus?.nonce ? quoteFocus : externalFocus;
  const locatedFocus = useMemo(() => focus && (focus.personalMention || mentionHistory?.unreadMentions.some(entry => entry.messageId === focus.messageId && entry.threadRootId === rootId))
    ? { ...focus, personalMention: true } : focus, [focus, mentionHistory?.unreadMentions, rootId]);
  const paneFocused = useSplitPaneFocus();
  const sharing = useShareSelectionActive(shareScope);
  const topicMode = group.chatMode === 'topic';
  const readOnly = Boolean(group.archived || group.dissolvedAt);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const mentionPositionLocked = useRef(false);
  useEffect(() => { mentionPositionLocked.current = false; }, [rootId]);
  const processScroll = useProcessDisclosureScroll(scrollRef, contentRef, stickToBottomRef, STICK_TO_BOTTOM_PX);
  const resumeFollow = useCallback(() => {
    mentionPositionLocked.current = false;
    processScroll.resumeFollow();
  }, [processScroll.resumeFollow]);
  const panelRef = useRef<HTMLElement>(null);
  const composerRef = useRef<BotGroupComposerHandle>(null);

  const [memberContextMenu, setMemberContextMenu] = useState<BotGroupMemberContextMenuState | null>(null);
  const closeMemberContextMenu = useCallback(() => setMemberContextMenu(null), []);
  const onMentionMember = useCallback((memberId: string) => {
    composerRef.current?.mentionMember(memberId);
  }, []);
  const onMemberContextMenu = useCallback((member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => {
    setMemberContextMenu({ member, x, y, origin });
  }, []);
  const [focusComposerOnMount] = useState(() => !locatedFocus?.personalMention);
  useEffect(() => {
    if (focusComposerOnMount) focusBotGroupComposer(panelRef.current);
  }, [focusComposerOnMount]);
  useEffect(() => {
    shareSelectionStore.exitIfNotSession(shareScope);
    return () => { if (shareSelectionStore.isActive(shareScope)) shareSelectionStore.exit(); };
  }, [shareScope]);
  const windowKey = `${group.id}:${rootId}`;
  const windowOwner = useRef(getDataOwnerGeneration());
  const [initial] = useState(() => {
    const cached = windows().get(windowKey);
    if (cached && cached.revision === group.historyRevision) return cached;
    windows().delete(windowKey);
    return undefined;
  });
  const revisionRef = useRef(initial?.revision);
  const historyEpochRef = useRef(0);
  const latestReadRef = useRef(0);
  const [hasRead, setHasRead] = useState(false);
  const hasReadRef = useRef(false);
  const [cacheHydrated, setCacheHydrated] = useState(false);
  const cacheHydratedRef = useRef(false);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const [followFloating, setFollowFloating] = useState(false);
  const startedEmptyRef = useRef((initial?.replies.length ?? 0) === 0);
  const revealTimerRef = useRef<number | undefined>(undefined);
  const inlineFollow = embedded && !onBack;
  const followDividerRef = useRef<HTMLElement | null>(null);
  const followObserverRef = useRef<IntersectionObserver | null>(null);
  const syncFollowFloating = useCallback(() => {
    if (!inlineFollow) { setFollowFloating(false); return; }
    const scroller = scrollRef.current;
    if (!scroller || scroller.scrollTop <= 0) { setFollowFloating(false); return; }
    if (typeof IntersectionObserver !== 'undefined') {
      if (followDividerRef.current?.isConnected && scroller.contains(followDividerRef.current)) return;
      const divider = scroller.querySelector<HTMLElement>('[data-thread-replies]');
      if (divider && divider !== followDividerRef.current) {
        followObserverRef.current?.disconnect();
        followDividerRef.current = divider;
        const observer = new IntersectionObserver(entries => {
          const entry = entries[0];
          if (!entry) return;
          const hidden = !entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0) + 4;
          setFollowFloating(previous => (previous === hidden ? previous : hidden));
        }, { root: scroller, rootMargin: '-4px 0px 0px 0px', threshold: 0 });
        observer.observe(divider);
        followObserverRef.current = observer;
      } else if (!divider) {
        followObserverRef.current?.disconnect();
        followObserverRef.current = null;
        followDividerRef.current = null;
        setFollowFloating(true);
      }
      return;
    }
    const divider = scroller.querySelector<HTMLElement>('[data-thread-replies]');
    const hidden = divider
      ? divider.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top + 4
      : true;
    setFollowFloating(previous => (previous === hidden ? previous : hidden));
  }, [inlineFollow]);
  useEffect(() => () => {
    followObserverRef.current?.disconnect();
    followObserverRef.current = null;
    followDividerRef.current = null;
  }, [group.id, rootId, inlineFollow]);
  const [root, setRoot] = useState<BotGroupMessageView | null>(
    () => initial?.root ?? quoteSources.find(message => message.id === rootId) ?? group.messages.find(message => message.id === rootId) ?? null,
  );
  const [executionFailures, setExecutionFailures] = useState<BotGroupExecutionFailureView[]>(initial?.executionFailures ?? []);
  const [replies, setReplies] = useState<BotGroupMessageView[]>(initial?.replies ?? []);
  const [{ hasMore, pageBefore }, setPaging] = useState({ hasMore: initial?.hasMore ?? false, pageBefore: initial?.pageBefore });
  const [errorCode, setErrorCode] = useState('');
  const error = errorCode ? t(chatErrorKey(errorCode)) : '';
  const [alsoSend, setAlsoSend] = useState(false);
  const unpostedKey = `${group.id}:${rootId}`;
  const unposted = useUnposted(unpostedKey);
  const setUnposted = (update: (previous: ReadonlySet<string>) => ReadonlySet<string>) => updateUnposted(unpostedKey, update);
  const [posting, setPosting] = useState<ReadonlySet<string>>(new Set());
  const postingRef = useRef(new Set<string>());
  const [posted, setPosted] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [pendingSends, setPendingSends] = useState<BotGroupPendingSend[]>([]);
  const repliesRef = useRef(replies);
  repliesRef.current = replies;
  const aliveRef = useRef(true);
  const subscribedRef = useRef(false);
  const [reactionReads] = useState(() => new ChatReactionReads());
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);
  const queuedSourcesRef = useRef(new Set<string>());
  const changedRepliesRef = useRef(new Set<string>());
  const attachmentSeqRef = useRef(0);
  const bufferedAttachmentsRef = useRef(new Map<string, { attachment: BotGroupAttachment; seq: number }>());
  const applyBufferedAttachments = useCallback((messages: BotGroupMessageView[], sinceSeq: number): BotGroupMessageView[] => {
    if (bufferedAttachmentsRef.current.size === 0 || messages.length === 0) return messages;
    const recent = new Map<string, BotGroupAttachment>();
    for (const [id, entry] of bufferedAttachmentsRef.current) {
      if (entry.seq > sinceSeq) recent.set(id, entry.attachment);
    }
    return recent.size > 0 ? patchBotGroupMessageAttachments(messages, recent) : messages;
  }, []);

  const latestFloorRef = useRef(Number.POSITIVE_INFINITY);
  const latestCeilingRef = useRef(Number.NEGATIVE_INFINITY);
  const [readBefore, setReadBefore] = useState<number | null>(null);
  const readBeforeRef = useRef<number | null>(null);
  const [following, setFollowing] = useState<boolean | undefined>(undefined);
  const followKey = `${group.id}:${rootId}`;
  useEffect(() => {
    if (!isDataOwnerGenerationCurrent(windowOwner.current)) return;
    if (!root || !revisionRef.current) { windows().delete(windowKey); return; }
    const cache = windows();
    cache.delete(windowKey);
    cache.set(windowKey, { revision: revisionRef.current, root, replies: replies.slice(-500), executionFailures,
      hasMore: hasMore || replies.length > 500, pageBefore: replies.length > 500 ? replies.at(-500)?.sequence : pageBefore });
    if (cache.size > 20) cache.delete(cache.keys().next().value!);
  }, [windowKey, root, replies, executionFailures, hasMore, pageBefore]);

  const clearHistory = useCallback((wholeRoom = true, lostAccess = false) => {
    if (lostAccess) discardThreadRecoveries(wholeRoom ? botGroupAttachmentScope(group.id) : botGroupThreadDraftKey(group.id, rootId));
    historyEpochRef.current++;
    hasReadRef.current = false;
    setHasRead(false);
    cacheHydratedRef.current = false;
    setCacheHydrated(false);
    queuedSourcesRef.current.clear();
    changedRepliesRef.current.clear();
    bufferedAttachmentsRef.current.clear();
    for (const key of windows().keys())
      if (key === windowKey || (wholeRoom && key.startsWith(`${group.id}:`))) windows().delete(key);
    repliesRef.current = [];
    setReplies([]); setRoot(null); setExecutionFailures([]); setPaging({ hasMore: false, pageBefore: undefined });
    readBeforeRef.current = null; setReadBefore(null); setFollowing(undefined);
    latestFloorRef.current = Number.POSITIVE_INFINITY;
    latestCeilingRef.current = Number.NEGATIVE_INFINITY;
  }, [group.id, rootId, windowKey]);

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const groupRef = useRef(group);
  groupRef.current = group;
  const read = useCallback(async (before?: number, rereadOnly = false, onAccepted?: () => void) => {
    if (!visibleRef.current || !aliveRef.current) return;
    const owner = getDataOwnerGeneration();
    const epoch = historyEpochRef.current;
    const latestRead = latestReadRef.current;
    const current = () => aliveRef.current && isDataOwnerGenerationCurrent(owner) && epoch === historyEpochRef.current;
    const shown = repliesRef.current;
    const extraSources = before ? [] : [...queuedSourcesRef.current];
    if (!before) queuedSourcesRef.current.clear();
    const changedReplies = before ? [] : [...changedRepliesRef.current];
    if (!before) changedRepliesRef.current.clear();
    const anchorId = before ? shown[0]?.id : undefined;
    const anchored = (replies: BotGroupMessageView[]) => !anchorId || replies.some(reply => reply.id === anchorId);
    try {
      const markRead = !before && visibleRef.current && stickToBottomRef.current
        && document.visibilityState === 'visible' && document.hasFocus();
      const save = followSave(followKey);
      const followWrites = save.writes;
      const readAttachmentSeq = attachmentSeqRef.current;
      const settlePage = reactionReads.beginRead();
      const result = await api().thread({ groupId: group.id, rootId, before,
        sourceMessageIds: [...new Set([...shown.map(message => message.id), ...extraSources])], markRead });
      if (!current()) return;
      if (!result.ok) {
        if (threadAccessLost(result.errorCode)) clearHistory(result.errorCode !== 'MESSAGE_NOT_FOUND', true);
        setErrorCode(result.errorCode); return;
      }
      if (markRead && result.readBefore !== undefined) {
        const newest = result.replies.reduce((sequence, reply) => Math.max(sequence, reply.sequence), 0);
        const currentGroup = groupRef.current;
        const latestUnread = currentGroup.threads?.find(thread => thread.rootId === rootId)?.unread.latest;
        if (newest > result.readBefore && (latestUnread ?? 0) <= newest) {
          applyOptimisticBotGroupThreadRead?.(group.id, rootId);
        }
      }
      const nextRoot = applyBufferedAttachments([result.root], readAttachmentSeq)[0]!;
      const nextReplies = applyBufferedAttachments(result.replies, readAttachmentSeq);
      const nextMessageUpdates = result.messageUpdates
        ? applyBufferedAttachments(result.messageUpdates, readAttachmentSeq)
        : undefined;
      const reset = !!result.historyRevision && !!revisionRef.current && result.historyRevision !== revisionRef.current;
      if (reset) {
        clearHistory();
        revisionRef.current = result.historyRevision;
        if (before) { refreshRef.current(); return; }
      } else if (result.historyRevision) revisionRef.current = result.historyRevision;
      const stalePage = !!before && latestRead !== latestReadRef.current;
      if (!before) latestReadRef.current++;
      if (!before && followWrites === save.writes && !save.saving) {
        save.saved = result.following;
        setFollowing(result.following);
      }
      if (readBeforeRef.current === null && result.readBefore !== undefined) {
        readBeforeRef.current = result.readBefore;
        setReadBefore(result.readBefore);
      }
      if (!stalePage) {
        settlePage([nextRoot]);
        setRoot(previous => (previous && JSON.stringify(previous) === JSON.stringify(nextRoot) ? previous : nextRoot));
      }
      setErrorCode('');
      hasReadRef.current = true;
      setHasRead(true);
      const floor = result.pageOldestSequence ?? nextReplies.reduce((min, reply) => Math.min(min, reply.sequence), Infinity);
      const previousCeiling = shown.reduce((max, reply) => Math.max(max, reply.sequence), latestCeilingRef.current);
      const gap = !before && result.hasMore && Number.isFinite(floor)
        && Number.isFinite(previousCeiling) && floor > previousCeiling + 1;
      if (!reset && !anchored(repliesRef.current)) return;
      if (!stalePage) {
        settlePage(nextReplies);
        if (nextMessageUpdates) settlePage(nextMessageUpdates);
      }
      const addedSources = new Set(stalePage
        ? nextReplies.filter(reply => !repliesRef.current.some(shown => shown.id === reply.id)).map(reply => reply.id) : []);
      if (!stalePage) setExecutionFailures(result.executionFailures ?? []);
      else if (addedSources.size) setExecutionFailures(previous => [
        ...previous.filter(failure => !addedSources.has(failure.sourceMessageId)),
        ...(result.executionFailures ?? []).filter(failure => addedSources.has(failure.sourceMessageId)),
      ]);
      onAccepted?.();
      const replaceCache = cacheHydratedRef.current && !before && latestRead === 0 && !initial;
      if (replaceCache) cacheHydratedRef.current = false;
      setReplies(previous => {
        if (reset || gap) return nextReplies;
        if (!anchored(previous)) return previous;
        if (replaceCache) {
          const earlier = Number.isFinite(floor) ? previous.filter(message => message.sequence < floor) : [];
          return stabilizeById(previous, mergeBotGroupMessages(earlier, nextReplies));
        }
        const incoming = stalePage ? nextReplies.filter(reply => !previous.some(old => old.id === reply.id))
          : mergeBotGroupMessages(nextReplies, nextMessageUpdates ?? []);
        return stabilizeById(previous, mergeBotGroupMessages(previous, incoming));
      });
      if (!rereadOnly) {
        const previousLatestFloor = latestFloorRef.current;
        setPaging(previous => {
          if (before && previous.pageBefore !== undefined && previous.pageBefore < before) return previous;
          if (!before && !gap && !reset) {
            if (floor > (previous.pageBefore ?? previousLatestFloor)) return previous;
          }
          const nextBefore = Number.isFinite(floor) ? floor : undefined;
          const hasMore = result.hasMore && (!before || (nextBefore !== undefined && nextBefore < before));
          return { hasMore, pageBefore: nextBefore };
        });
      }
      if (!before) {
        latestFloorRef.current = floor;
        latestCeilingRef.current = result.pageNewestSequence
          ?? nextReplies.reduce((max, reply) => Math.max(max, reply.sequence), -Infinity);
      }
      if (addedSources.size) {
        for (const id of addedSources) queuedSourcesRef.current.add(id);
        refreshRef.current();
      }
      if (!before && !gap && !reset) {
        const refreshedIds = new Set([...nextReplies, ...(nextMessageUpdates ?? [])].map(reply => reply.id));
        for (const reply of shown) {
          if (!changedReplies.includes(reply.id) || refreshedIds.has(reply.id)) continue;
          if (!current()) return;
          await readRef.current(reply.sequence + 1, true);
        }
      }
      if (!before && !gap && !reset && nextReplies.length > 0) {
        const settleAttachments = reactionReads.beginRead();
        const received = new Set<BotGroupMessageView>();
        const refreshed = await refreshPendingBotGroupAttachments(shown, floor, async page => {
          if (!visibleRef.current || !current()) return null;
          const earlierSeq = attachmentSeqRef.current;
          const earlier = await api().thread({ groupId: group.id, rootId, before: page });
          if (!current()) return null;
          if (!earlier.ok) {
            if (threadAccessLost(earlier.errorCode)) {
              clearHistory(earlier.errorCode !== 'MESSAGE_NOT_FOUND', true); setErrorCode(earlier.errorCode);
            }
            return null;
          }
          if (earlier.historyRevision && earlier.historyRevision !== revisionRef.current) {
            clearHistory(); revisionRef.current = earlier.historyRevision; refreshRef.current(); return null;
          }
          const patched = applyBufferedAttachments(earlier.replies, earlierSeq);
          for (const message of patched) received.add(message);
          return patched;
        });
        if (refreshed && current()) {
          settleAttachments(refreshed.filter(message => message.sequence < floor && received.has(message)));
          const fresh = new Map(refreshed.map(message => [message.sequence, message]));
          setReplies(previous => previous.map(message => message.sequence < floor ? fresh.get(message.sequence) ?? message : message));
        }
      }
    } catch { if (current()) setErrorCode('REQUEST_FAILED'); }
  }, [group.id, rootId, clearHistory, reactionReads, applyBufferedAttachments]);
  const readRef = useRef(read);
  readRef.current = read;
  const refresh = useCallback(() => {
    if (!subscribedRef.current || !visibleRef.current) return;
    if (inFlightRef.current) { queuedRef.current = true; return; }
    inFlightRef.current = true;
    void read().finally(() => {
      inFlightRef.current = false;
      if (queuedRef.current && aliveRef.current) {
        queuedRef.current = false;
        refresh();
      }
    });
  }, [read]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const groupRevisionRef = useRef(group.historyRevision);
  useEffect(() => {
    const previous = groupRevisionRef.current;
    groupRevisionRef.current = group.historyRevision;
    if (group.historyRevision && previous !== group.historyRevision && revisionRef.current !== group.historyRevision) {
      clearHistory(); revisionRef.current = group.historyRevision; refreshRef.current();
    }
  }, [group.historyRevision, clearHistory]);
  const toggleFollowing = useCallback(() => {
    if (following === undefined) return;
    const save = followSave(followKey);
    save.wanted = !following;
    save.intent = save.wanted;
    setFollowing(save.wanted);
    void runFollowSave(followKey, group.id, rootId, save, code => t(code ? chatErrorKey(code) : key('requestFailed')));
  }, [following, followKey, group.id, rootId, t]);
  useEffect(() => {
    const save = followSave(followKey);
    const panel = { show: setFollowing, fail: (message: string) => toast.error(message), reread: () => refreshRef.current() };
    save.panel = panel;
    if (save.saving && save.intent !== undefined) setFollowing(save.intent);
    return () => {
      if (save.panel !== panel) return;
      save.panel = undefined;
      if (!save.saving && followSaveStore.saves.get(followKey) === save) followSaveStore.saves.delete(followKey);
    };
  }, [followKey]);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      bufferedAttachmentsRef.current.clear();
    };
  }, [group.id, rootId]);
  useEffect(() => {
    if (!visible) return;
    subscribedRef.current = true;
    const acknowledgeVisible = () => {
      if (visibleRef.current && document.visibilityState === 'visible' && document.hasFocus() && stickToBottomRef.current)
        refreshRef.current();
    };
    window.addEventListener('focus', acknowledgeVisible);
    document.addEventListener('visibilitychange', acknowledgeVisible);
    const stop = window.electronAPI.maker.onBotGroupChanged((event, stamp) => {
      if (!visibleRef.current || !isDataOwnerPushCurrent(stamp) || event.groupId !== group.id) return;
      if (event.change === 'attachments') {
        if (event.attachments?.length) {
          const updates = new Map<string, BotGroupAttachment>();
          for (const item of event.attachments) {
            updates.set(item.id, item);
            bufferedAttachmentsRef.current.delete(item.id);
            bufferedAttachmentsRef.current.set(item.id, { attachment: item, seq: ++attachmentSeqRef.current });
            if (bufferedAttachmentsRef.current.size > 256) {
              bufferedAttachmentsRef.current.delete(bufferedAttachmentsRef.current.keys().next().value!);
            }
          }
          setRoot((previous) => (previous ? patchBotGroupMessageAttachments([previous], updates)[0]! : previous));
          setReplies((previous) => patchBotGroupMessageAttachments(previous, updates));
        }
        return;
      }
      if (event.change === 'messages' && event.messages?.length
        && !event.messages.some(item => item.id === rootId || item.threadRootId === rootId)) {
        return;
      }
      refreshRef.current();
    });
    const readCached = api().cachedThread;
    if (readCached && !initial && !hasReadRef.current && repliesRef.current.length === 0 && groupRef.current.historyRevision) {
      const owner = getDataOwnerGeneration();
      const epoch = historyEpochRef.current;
      const save = followSave(followKey);
      const followWrites = save.writes;
      const readAttachmentSeq = attachmentSeqRef.current;
      void readCached({ groupId: group.id, rootId, sourceMessageIds: [] }).then(result => {
        if (!result.ok || !aliveRef.current || !isDataOwnerGenerationCurrent(owner)
          || epoch !== historyEpochRef.current || latestReadRef.current > 0) return;
        const nextRoot = applyBufferedAttachments([result.root], readAttachmentSeq)[0]!;
        const nextReplies = applyBufferedAttachments(result.replies, readAttachmentSeq);
        if (result.historyRevision && !revisionRef.current) revisionRef.current = result.historyRevision;
        if (followWrites === save.writes && !save.saving && result.following !== undefined) {
          save.saved = result.following;
          setFollowing(result.following);
        }
        setRoot(previous => (previous && JSON.stringify(previous) === JSON.stringify(nextRoot) ? previous : nextRoot));
        setExecutionFailures(result.executionFailures ?? []);
        setReplies(previous => stabilizeById(previous, nextReplies));
        const floor = result.pageOldestSequence ?? nextReplies.reduce((min, reply) => Math.min(min, reply.sequence), Infinity);
        const nextBefore = Number.isFinite(floor) ? floor : undefined;
        setPaging({ hasMore: result.hasMore, pageBefore: nextBefore });
        latestFloorRef.current = floor;
        latestCeilingRef.current = result.pageNewestSequence
          ?? nextReplies.reduce((max, reply) => Math.max(max, reply.sequence), -Infinity);
        cacheHydratedRef.current = true;
        setCacheHydrated(true);
      }).catch(() => undefined);
    }
    refreshRef.current();
    return () => {
      subscribedRef.current = false;
      queuedRef.current = false;
      stop();
      window.removeEventListener('focus', acknowledgeVisible);
      document.removeEventListener('visibilitychange', acknowledgeVisible);
    };
  }, [group.id, rootId, visible, followKey, initial, applyBufferedAttachments]);

  const membersKey = useMemo(() => JSON.stringify(group.members), [group.members]);
  const stableMembersRef = useRef<{ key: string; value: BotGroupMemberView[] } | null>(null);
  if (!stableMembersRef.current || stableMembersRef.current.key !== membersKey) {
    stableMembersRef.current = { key: membersKey, value: group.members };
  }
  const members = stableMembersRef.current.value;
  const mentionLabels = useMemo(
    () => [t('bots.groupChat.mention.all'), t('bots.groupChat.mention.allBots'), ...BOT_GROUP_BOT_BROADCAST_LABELS, ...members.flatMap((member) => [member.name, botGroupMemberDisplayName(member), member.nickname || member.displayName || member.name, ...chatGroupOwnedCompanionLabels(member)])],
    [members, t],
  );
  const memberById = useMemo(() => new Map(members.map((member) => [member.botId, member])), [members]);
  const avatarById = useMemo(() => new Map(members.map((member) => [member.botId, {
    name: botGroupMemberDisplayName(member),
    avatar: member.avatar ?? null,
    avatarUrl: member.avatarUrl,
    avatarColor: member.avatarColor ?? null,
  }])), [members]);
  const separator = t('bots.groupChat.memberSeparator');

  const realReplies = replies;
  const selfActorId = useMemo(
    () => members.find(member => member.isSelf === true)?.actorId ?? members.find(member => member.isSelf === true)?.botId,
    [members],
  );
  const failuresBySource = useMemo(
    () => groupOwnBotGroupMessageFailures(root ? [root, ...realReplies] : realReplies, executionFailures, members, selfActorId),
    [root, realReplies, executionFailures, members, selfActorId],
  );
  const acknowledgeTaskResults = useCallback(() => {
    const element = scrollRef.current;
    if (!visible || !hasRead || sharing || !element || !stickToBottomRef.current
      || !isDataOwnerGenerationCurrent(windowOwner.current)
      || document.visibilityState !== 'visible' || !document.hasFocus()
      || element.scrollHeight - element.scrollTop - element.clientHeight >= STICK_TO_BOTTOM_PX) return;
    acknowledgeVisibleGroupTaskResults(group, root ? [root, ...realReplies] : realReplies, element);
  }, [group, root, realReplies, visible, hasRead, sharing]);
  useEffect(() => {
    const frame = requestAnimationFrame(acknowledgeTaskResults);
    window.addEventListener('focus', acknowledgeTaskResults);
    document.addEventListener('visibilitychange', acknowledgeTaskResults);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', acknowledgeTaskResults);
      document.removeEventListener('visibilitychange', acknowledgeTaskResults);
    };
  }, [acknowledgeTaskResults]);
  const adoptedKeysRef = useRef(new Map<string, string>());
  const pendingMatches = useMemo(() => matchBotGroupPendingSends(pendingSends, realReplies, adoptedKeysRef.current), [pendingSends, realReplies]);
  for (const [clientId, messageId] of pendingMatches) adoptedKeysRef.current.set(messageId, pendingBotGroupMessageId(clientId));
  useEffect(() => {
    if (pendingMatches.size === 0) return;
    setPendingSends((previous) => previous.filter((send) => !pendingMatches.has(send.clientId)));
  }, [pendingMatches]);
  const replyRows = useMemo<BotGroupTimelineMessage[]>(
    () => [...realReplies, ...pendingSends.filter((send) => !pendingMatches.has(send.clientId)).map(pendingBotGroupMessage)],
    [realReplies, pendingSends, pendingMatches],
  );
  const rootRows = useMemo(() => (root ? [root] : []), [root]);
  const layout = useMemo(
    () => layoutBotGroupTimeline(replyRows, { allowDateDividers: false, initialDayTimestamp: root?.createdAt ?? null, now: timelineDay }),
    [replyRows, root?.createdAt, timelineDay],
  );
  const lastRealSequenceRef = useRef(0);
  lastRealSequenceRef.current = realReplies[realReplies.length - 1]?.sequence ?? 0;

  const onChanged = useCallback((messageId: string) => {
    const reply = repliesRef.current.find(candidate => candidate.id === messageId);
    if (reply && reply.sequence < latestFloorRef.current) changedRepliesRef.current.add(messageId);
    refreshRef.current();
  }, []);
  const onSendStart = useCallback((message: BotGroupOutgoingMessage) => {
    resumeFollow();
    setPendingSends((previous) => [
      ...previous.filter((send) => send.clientId !== message.clientId),
      { ...message, createdAt: Date.now(), afterSequence: lastRealSequenceRef.current },
    ]);
  }, [resumeFollow]);
  const onSendSettled = useCallback((clientId: string, outcome: BotGroupSendOutcome) => {
    setPendingSends((previous) => outcome.ok
      ? previous.map((send) => (send.clientId === clientId ? { ...send, messageId: outcome.messageId } : send))
      : previous.filter((send) => send.clientId !== clientId));
  }, []);
  const focusSearch = useRef<{ nonce: number; epoch: number; pages: number } | null>(null);
  useEffect(() => {
    if (!visible || !focus || !root) return;
    const epoch = historyEpochRef.current;
    if (focusSearch.current?.nonce !== focus.nonce || focusSearch.current.epoch !== epoch) {
      focusSearch.current = { nonce: focus.nonce, epoch, pages: 0 };
    }
    const search = focusSearch.current;
    if (search.pages < 0) return;
    if (root.id === focus.messageId || replies.some(reply => reply.id === focus.messageId)) return;
    if (error || !hasRead) return;
    const before = pageBefore ?? replies[0]?.sequence;
    if (!hasMore || (!focus.personalMention && search.pages >= FOCUS_PAGE_LIMIT)
      || before === undefined || !Number.isFinite(before) || before <= 0) {
      search.pages = -1;
      toast.info(t(key('thread.replyNotFound')));
      return;
    }
    void readRef.current(before, false, () => { if (search.pages >= 0) search.pages += 1; });
  }, [visible, focus, replies, hasMore, pageBefore, root, error, hasRead, t]);
  const onLocated = useCallback((messageId: string, target: HTMLElement) => {
    stickToBottomRef.current = false;
    const personalMention = focus?.personalMention || mentionHistory?.unreadMentions.some(entry => entry.messageId === messageId && entry.threadRootId === rootId);
    mentionPositionLocked.current = Boolean(personalMention);
    if (!scrollRef.current || !locateGroupMessage(scrollRef.current, target, {
      align: personalMention ? 'nearest' : 'center', isFollowing: () => stickToBottomRef.current,
    })) {
      mentionPositionLocked.current = false;
      return false;
    }
    if (!personalMention && repliesRef.current.at(-1)?.id === messageId) {
      const { scrollHeight, scrollTop, clientHeight } = scrollRef.current;
      stickToBottomRef.current = scrollHeight - scrollTop - clientHeight < STICK_TO_BOTTOM_PX;
    }
    return true;
  }, [focus?.personalMention, mentionHistory, rootId]);

  async function postToMain(messageId: string, fromComposer: boolean, acceptedSource?: BotGroupMessageView) {
    if (readOnly || postingRef.current.has(messageId)) return false;
    postingRef.current.add(messageId); setPosting(new Set(postingRef.current));
    const owner = getDataOwnerGeneration();
    const source = acceptedSource ?? repliesRef.current.find(message => message.id === messageId);
    const settlePending = source ? onPostPending?.({ ...source, threadRootId: rootId }) : undefined;
    let receipt: string | null = null;
    const failed = (code?: string) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (code === 'SHARE_UNAVAILABLE') {
        setUnposted(previous => { const next = new Set(previous); next.delete(messageId); return next; });
        toast.error(t(chatErrorKey(code)));
      } else if (fromComposer) setUnposted(previous => new Set(previous).add(messageId));
      else toast.error(t(code ? chatErrorKey(code) : key('requestFailed')));
    };
    try {
      const result = await api().shareToMain({ groupId: group.id, messageId });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (!result.ok) { failed(result.errorCode); return false; }
      receipt = result.messageId;
      setPosted(previous => new Map(previous).set(messageId, result.messageId));
      setUnposted(previous => { const next = new Set(previous); next.delete(messageId); return next; });
      if (result.alreadyShared && !fromComposer) toast.info(t(key('thread.alreadyPosted')));
      refreshBotGroups();
      return true;
    } catch { failed(); return false; }
    finally { settlePending?.(receipt); postingRef.current.delete(messageId); setPosting(new Set(postingRef.current)); }
  }
  async function retryUnposted() {
    const owner = getDataOwnerGeneration();
    for (const messageId of unposted) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      await postToMain(messageId, true);
    }
  }
  const sharedState = (messageId: string) => {
    const known = sharedReplies?.get(messageId);
    if (known?.bySelf) return { bySelf: true, shareId: known.messageId };
    if (posted.has(messageId)) return { bySelf: true, shareId: posted.get(messageId) ?? null };
    return known ? { bySelf: false, shareId: known.messageId } : null;
  };
  const revealShare = (shareId: string) => {
    if (!onRevealShare?.(shareId)) toast.info(t(key('thread.shareNotLoaded')));
  };
  const attachmentScope = botGroupThreadDraftKey(group.id, rootId);
  const attachmentState = useAttachments(attachmentScope);
  const recoveredScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!hasRead || !root || recoveredScope.current === attachmentScope) return;
    if (root.deleted) { discardThreadRecoveries(attachmentScope); return; }
    if (readOnly || root.locked) return;
    recoveredScope.current = attachmentScope;
    const recovered = recoverThreadReply(attachmentScope, members);
    if (!recovered) return;
    attachmentState.restoreFiles(recovered.files);
    if (!topicMode) setAlsoSend(recovered.alsoSend);
  }, [hasRead, readOnly, root, attachmentScope, members, attachmentState.restoreFiles, topicMode]);
  const canDropAttachments = visible && !sharing && !readOnly && Boolean(root && !root.deleted && !root.locked);
  const {
    dragOver,
    dropHandlers,
    dropRejections,
    dismissDropRejection,
  } = useGroupAttachmentDrop({
    scopeKey: attachmentScope,
    enabled: canDropAttachments,
    attachmentsCount: attachmentState.attachments.length,
    getAttachmentsCount: attachmentState.getAttachmentsCount,
    addFiles: attachmentState.addFiles,
  });
  const { quoteDraft, setQuoteDraft, acceptQuote } = useBotGroupQuoteDraft(attachmentScope);
  const sendReply = async (input: Omit<Parameters<ChatServerApi['reply']>[0], 'groupId' | 'rootId'>) => {
    const owner = getDataOwnerGeneration();
    const toMain = !topicMode && alsoSend;
    rememberThreadReply(attachmentScope, input.clientId, quoteDraft, toMain);
    const result = await api().reply({ groupId: group.id, rootId, ...input });
    if (result.ok && isDataOwnerGenerationCurrent(owner)) {
      setAlsoSend(false);
      if (toMain) void postToMain(result.messageId, true, { ...pendingBotGroupMessage({
        clientId: input.clientId, text: input.text, mentions: input.mentions,
        attachments: (input.attachments ?? []).map(file => botGroupAttachmentPreview({ ...file, ext: file.ext ?? '', size: file.size ?? 0 })), quote: null,
        createdAt: Date.now(), afterSequence: lastRealSequenceRef.current }), id: result.messageId, threadRootId: rootId });
    }
    return result;
  };
  const onSent = useCallback(() => { refreshRef.current(); refreshBotGroups(); }, []);
  const threadMessages = useMemo(
    () => (root ? [root, ...realReplies] : realReplies),
    [root, realReplies],
  );
  const mentionContext = useMemo<BotGroupMentionContextInput>(() => ({
    mode: 'thread',
    messages: threadMessages,
    rootMessage: root ?? null,
    quoteMessageId: quoteDraft?.messageId ?? null,
    quoteAuthorName: quoteDraft?.authorName ?? null,
    activeSpeakerIds: speakers.map(speaker => speaker.member.botId),
  }), [threadMessages, root, quoteDraft?.authorName, quoteDraft?.messageId, speakers]);
  const {
    editingMessageId,
    startEdit: startEditThreadMessage,
    editSession,
  } = useBotGroupMessageEdit({
    groupId: group.id,
    scopeKey: JSON.stringify([group.id, rootId]),
    messages: threadMessages,
    enabled: !threadAccessLost(errorCode),
    readOnly,
    sharing,
    speakers: group.round?.speakers,
    assistantDeviceWaits: group.assistantDeviceWaits,
    hasOpenPlan: Boolean(
      (group.openPlan && ['proposed', 'running', 'waiting'].includes(group.openPlan.status))
      || group.plans?.some(plan => ['proposed', 'running', 'waiting'].includes(plan.status)),
    ),
    onSaved: onSent,
  });
  const canSendRichAnswer = !readOnly && !sharing && !root?.locked;
  const sendRichAnswer = useCallback(async (text: string, sourceMessage: Pick<BotGroupMessageView, 'id' | 'authorKind' | 'authorBotId'>) => {
    if (!canSendRichAnswer) return false;
    const owner = getDataOwnerGeneration();
    const attemptKey = JSON.stringify([group.id, rootId, sourceMessage.id, text]);
    const scope = `${attachmentScope}:card:${sourceMessage.id}`;
    let clientId: string;
    try { clientId = richReplyClientId(attemptKey, scope); } catch { return false; }
    const input = { text, clientId,
      mentions: botGroupRichAnswerMentions({ assistantEnabled: group.assistantEnabled, authorKind: sourceMessage.authorKind, authorBotId: sourceMessage.authorBotId, members }) };
    onSendStart({ ...input, attachments: [], quote: null });
    try {
      const result = await api().reply({ groupId: group.id, rootId, ...input, skipRootAuthorInference: true });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      onSendSettled(input.clientId, result.ok ? { ok: true, messageId: result.messageId } : { ok: false });
      if (result.ok) {
        forgetThreadRecovery(scope, input.clientId);
        richReplyAttempts.ids.delete(attemptKey);
        onSent();
      }
      return result.ok;
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) onSendSettled(input.clientId, { ok: false });
      return false;
    }
  }, [canSendRichAnswer, attachmentScope, group.assistantEnabled, group.id, members, onSendSettled, onSendStart, onSent, rootId]);
  const quoteSourceMap = useMemo(
    () => new Map(quoteSources.map((message) => [message.id, message])),
    [quoteSources],
  );
  const threadMessageMap = useMemo(
    () => new Map(threadMessages.map((message) => [message.id, message])),
    [threadMessages],
  );
  const threadMessageMapRef = useRef(threadMessageMap);
  threadMessageMapRef.current = threadMessageMap;
  const onEditMessage = useCallback((messageId: string) => {
    const message = threadMessageMapRef.current.get(messageId);
    if (message) startEditThreadMessage(message);
  }, [startEditThreadMessage]);
  const onQuoteMessage = useCallback((messageId: string) => {
    const message = threadMessageMapRef.current.get(messageId);
    if (!message) return;
    setQuoteDraft(botGroupQuoteFromMessage(message));
    composerRef.current?.mentionReplyAuthor(message.authorBotId);
  }, [setQuoteDraft]);
  const onLocateQuoteMessage = useCallback((quote: BotGroupQuoteView) => {
    setQuoteFocus(previous => ({
      messageId: quote.messageId, nonce: (previous?.nonce ?? 0) - 1, externalNonce: externalFocus?.nonce,
    }));
  }, [externalFocus?.nonce]);
  const quoteDisplayCache = useRef(new Map<string, { key: string; display: BotGroupQuoteDisplay }>());
  const quoteDisplays = useMemo(() => {
    const next = new Map<string, { key: string; display: BotGroupQuoteDisplay }>();
    const record = (message: BotGroupTimelineMessage, isRootMessage: boolean) => {
      if (!message.quote) return;
      const display = isRootMessage
        ? resolveBotGroupQuote(message.quote, quoteSourceMap)
        : resolveBotGroupQuote(message.quote, threadMessageMap, rootId);
      const key = JSON.stringify(display);
      const cached = quoteDisplayCache.current.get(message.id);
      next.set(message.id, cached && cached.key === key ? cached : { key, display });
    };
    for (const message of rootRows) record(message, true);
    for (const message of replyRows) record(message, false);
    quoteDisplayCache.current = next;
    return next;
  }, [quoteSourceMap, replyRows, rootId, rootRows, threadMessageMap]);

  const { pinToBottom } = processScroll;
  const lastKey = replyRows[replyRows.length - 1]?.id ?? '';
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottomRef.current) pinToBottom(element);
    syncFollowFloating();
  }, [lastKey, replyRows.length, root, pinToBottom, syncFollowFloating]);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) pinToBottom(scroller);
      syncFollowFloating();
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [pinToBottom, syncFollowFloating]);

  const renderRow = (
    message: BotGroupTimelineMessage,
    continued: boolean,
    inlineDate = false,
    isRoot = false,
    readReceipt?: { messageId: string; read: boolean },
  ) => {
    const isSelf = message.authorKind === 'user' && message.isSelf !== false;
    const member = (message.authorBotId ? memberById.get(message.authorBotId) : undefined)
      ?? (isSelf ? members.find(candidate => candidate.isSelf === true) : undefined);
    const authorName = (member && !member.assistant && message.authorKind !== 'system' ? botGroupMemberDisplayName(member) : '')
      || message.authorName
      || member?.name
      || (isSelf ? t('bots.dmThread.you') : '');
    const isOtherHuman = message.authorKind === 'user' && message.isSelf === false;
    const owned = isOtherHuman ? botGroupOwnedBotNames(member, members).join(separator) : '';
    const shared = message.id !== root?.id && !message.pending ? sharedState(message.id) : null;
    const onReveal = shared?.shareId ? () => revealShare(shared.shareId!) : undefined;
    const postAction = topicMode || readOnly || message.pending || message.id === root?.id || message.deleted || message.kind !== 'message' ? undefined
      : shared?.bySelf ? onReveal && { key: 'reveal-in-main', label: t(key('thread.viewInMain')), icon: <CornerDownRight size={14} strokeWidth={2} className="shrink-0" />, onSelect: onReveal }
      : { key: 'post-to-main', label: t(key('thread.postToMain')), disabled: posting.has(message.id), icon: <MessageSquareShare size={14} strokeWidth={2} className="shrink-0" />, onSelect: () => void postToMain(message.id, false) };
    const editable = !readOnly && isBotGroupMessageEditable(message);
    const renameAction = isRoot && !readOnly && !message.pending && !message.deleted && message.canRenameTopic && onRenameTopic
      ? { key: 'rename-topic', label: t('bots.groupChat.timeline.renameTopic'), icon: <Pencil size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" />, onSelect: () => setRenameDialogOpen(true) }
      : undefined;
    const deleteAction = !readOnly && !message.pending && !message.deleted && message.canDelete && onDeleteMessage
      ? { key: 'delete-message', label: t('bots.groupChat.timeline.deleteMessage'), icon: <Trash2 size={14} strokeWidth={2} className="shrink-0 text-[var(--error-fg)]" />, onSelect: () => void onDeleteMessage(message.id) }
      : undefined;
    const rowMenuActions = [renameAction, postAction, deleteAction].filter((item): item is NonNullable<typeof item> => Boolean(item));
    return (
      <BotGroupTimelineItem
        mentionReadGroupId={!editingMessageId && paneFocused && visible && hasRead && !sharing && isDataOwnerGenerationCurrent(windowOwner.current) ? group.id : undefined}
        mentionReadThreadRootId={isRoot ? undefined : rootId}
        firstRow={isRoot}
        presentation="thread"
        pluginUi={pluginUi}
        message={message}
        continued={continued}
        inlineDate={inlineDate}
        timelineDay={inlineDate ? timelineDay : undefined}
        authorName={authorName}
        avatar={member ? avatarById.get(member.botId) : undefined}
        ownerOf={owned || undefined}
        department={isOtherHuman ? member?.department ?? undefined : undefined}
        departmentPath={isOtherHuman ? member?.departmentPath ?? undefined : undefined}
        external={isOtherHuman && member?.external === true ? true : undefined}
        members={members}
        mentionLabels={mentionLabels}
        selfActorId={group.selfActorId}
        locale={locale}
        shareScope={shareScope}
        sidebarSessionId={sidebarSessionId}
        sharing={sharing}
        readOnly={readOnly}
        onEdit={editable ? onEditMessage : undefined}
        edit={editingMessageId === message.id ? editSession ?? undefined : undefined}
        onRichSend={canSendRichAnswer ? sendRichAnswer : undefined}
        reactionGroupId={group.id}
        readersEnabled={group.supportsMessageReaders === true}
        readReceiptMessageId={readReceipt?.messageId}
        readReceiptRead={readReceipt?.read}
        reactionReads={reactionReads}
        reactionRevision={messageReactionRevision(group, message.id)}
        onQuote={!sharing && !readOnly && !root?.deleted && !root?.locked && !message.pending && isBotGroupMessageQuotable(message, rootId) ? onQuoteMessage : undefined}
        quoteDisplay={quoteDisplays.get(message.id)?.display}
        onLocateQuote={!isRoot ? onLocateQuoteMessage : undefined}
        onChanged={onChanged}
        assistantEnabled={group.assistantEnabled}
        onMentionMember={!sharing ? onMentionMember : undefined}
        onMemberContextMenu={!sharing ? onMemberContextMenu : undefined}
        menuActions={rowMenuActions.length ? rowMenuActions : undefined}
        runtimeFailures={failuresBySource.get(message.id)}
        footer={shared ? <button type="button" onClick={onReveal} disabled={!onReveal}
          className="-ml-1.5 inline-flex min-h-6 select-none items-center gap-1 self-start rounded-full px-1.5 text-12 text-[var(--text-tertiary)] outline-none transition-colors duration-[var(--motion-fast)] enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          <CornerDownRight size={12} aria-hidden />{t(key(shared.bySelf ? 'thread.postedBySelf' : 'thread.postedToMain'))}
        </button> : null}
      />
    );
  };
  const replyCount = Math.max(root?.replyCount ?? 0, realReplies.filter(reply => reply.kind === 'message').length);
  const firstNewIndex = readBefore === null ? -1 : replyRows.findIndex(message => message.sequence > readBefore && !message.isSelf && !message.deleted && message.authorKind !== 'system');
  const firstNewId = firstNewIndex > 0 ? replyRows[firstNewIndex]!.id : null;
  const navigateTimeline = (navigate: () => void) => {
    const wasFollowing = stickToBottomRef.current;
    navigate();
    if (!wasFollowing && stickToBottomRef.current) refreshRef.current();
    acknowledgeTaskResults();
  };

  const onRootResolvedRef = useRef(onRootResolved);
  onRootResolvedRef.current = onRootResolved;
  useEffect(() => {
    if (root) onRootResolvedRef.current?.(root);
  }, [root]);

  const liveEntries = useMemo(
    () => interleaveBotGroupWork(replyRows, sharing ? [] : speakers),
    [replyRows, sharing, speakers],
  );
  const awaitingReplies = visible && !hasRead && !cacheHydrated && !error && liveEntries.length === 0
    && (root === null || (root.replyCount ?? 1) > 0);
  useEffect(() => {
    if (!awaitingReplies) {
      setShowSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), THREAD_SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [awaitingReplies]);
  useLayoutEffect(() => {
    if (!startedEmptyRef.current || liveEntries.length === 0) return;
    startedEmptyRef.current = false;
    const node = contentRef.current;
    if (!node) return;
    node.dataset.repliesRevealing = 'true';
    window.clearTimeout(revealTimerRef.current);
    revealTimerRef.current = window.setTimeout(() => {
      delete node.dataset.repliesRevealing;
    }, THREAD_REVEAL_MS);
  }, [liveEntries.length]);
  useEffect(() => () => {
    window.clearTimeout(revealTimerRef.current);
  }, []);
  const isEntryContinued = useCallback((index: number): boolean => {
    const entry = liveEntries[index];
    if (!entry || entry.kind !== 'message') return false;
    const hasMask = Boolean(entry.value.maskAttribution || mask?.attributions[entry.value.id]);
    return !hasMask
      && liveEntries[index - 1]?.kind !== 'work'
      && firstNewId !== entry.value.id
      && (layout.get(entry.value.id)?.continued ?? false);
  }, [firstNewId, layout, liveEntries, mask?.attributions]);
  const mergedReadReceipts = useMemo(() => {
    const receipts = new Map<string, { messageId: string; read: boolean }>();
    for (let i = 0; i < liveEntries.length; i++) {
      const entry = liveEntries[i]!;
      if (entry.kind !== 'message' || isEntryContinued(i)) continue;
      let latest: BotGroupTimelineMessage | null = hasBotGroupReadMark(entry.value) ? entry.value : null;
      for (let j = i + 1; j < liveEntries.length && isEntryContinued(j); j++) {
        const next = liveEntries[j]!;
        if (next.kind === 'message' && hasBotGroupReadMark(next.value)) latest = next.value;
      }
      if (latest) receipts.set(entry.value.id, { messageId: latest.id, read: latest.readByOthers! });
    }
    return receipts;
  }, [isEntryContinued, liveEntries]);
  const executionSpeakers = useMemo(
    () => liveEntries.flatMap(entry => entry.kind === 'work' && entry.value.activity !== 'planning' ? [entry.value] : []),
    [liveEntries],
  );
  const windowItems = useMemo(() => [
    { key: 'root', messageId: root?.id, keepMounted: Boolean(root?.id && editingMessageId === root.id) },
    ...(hasMore ? [{ key: 'earlier' }] : []),
    ...liveEntries.map(entry => entry.kind === 'work'
      ? { key: `work:${entry.value.executionId ?? entry.value.member.botId}`, keepMounted: true }
      : {
          key: adoptedKeysRef.current.get(entry.value.id) ?? entry.value.id,
          messageId: entry.value.id,
          keepMounted: editingMessageId === entry.value.id,
        }),
  ], [editingMessageId, hasMore, liveEntries, root?.id]);
  const canStopMine = executionSpeakers.some(speaker => canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId })) && group.round.canStop !== false;
  const autoOpenSpeaker = botGroupAutoOpenSpeaker(executionSpeakers);
  const stopSpeaker = [...executionSpeakers].reverse().find(speaker => group && canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId }));
  const selfMember = members.find(member => member.isSelf === true);
  const replySlowmodeSeconds = activeBotGroupSlowmodeSeconds({
    supportsSlowmode: group.supportsSlowmode,
    chatMode: group.chatMode,
    threadRootId: rootId,
    slowmodeSeconds: group.slowmodeSeconds,
    topicPostSlowmodeSeconds: group.topicPostSlowmodeSeconds,
    viewerRole: selfMember?.role ?? null,
    viewerActorKind: selfMember?.actorKind ?? null,
  });
  const replySelfLastSentAt = useMemo(() => {
    let latest = 0;
    for (const reply of realReplies) {
      if (!reply.deleted && reply.isSelf && reply.kind === 'message' && reply.createdAt > latest) {
        latest = reply.createdAt;
      }
    }
    return latest || null;
  }, [realReplies]);
  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const canToggleLock = Boolean(root && !root.deleted && root.canLock && onToggleLockTopic && !readOnly);
  const canRenameTopic = Boolean(root && !root.deleted && root.canRenameTopic && onRenameTopic && !readOnly);
  const handleConfirmRenameTopic = useCallback(async (nextTitle: string) => {
    if (!root || !onRenameTopic) return false;
    const ok = await onRenameTopic(root, nextTitle);
    if (ok) {
      setRoot(previous => (previous && previous.id === root.id ? { ...previous, title: nextTitle } : previous));
    }
    return ok;
  }, [onRenameTopic, root]);
  const renderLockControl = (compact: boolean) => {
    if (!canToggleLock || !root) return undefined;
    return (
      <Tip text={t(root.locked ? 'bots.groupChat.timeline.unlockTopic' : 'bots.groupChat.timeline.lockTopic')}>
        <Button
          variant="secondary"
          tone="quiet"
          size={compact ? 'xs' : 'sm'}
          data-testid="bot-group-thread-lock-toggle"
          className={cn(
            compact ? 'gap-1 px-1.5 text-12 font-normal' : 'gap-1.5 px-2.5',
            'text-[var(--text-secondary)]',
          )}
          onClick={() => void onToggleLockTopic!(root)}
        >
          {root.locked ? <Unlock size={compact ? 13 : 14} aria-hidden /> : <Lock size={compact ? 13 : 14} aria-hidden />}
          {t(root.locked ? 'bots.groupChat.timeline.unlockTopic' : 'bots.groupChat.timeline.lockTopic')}
        </Button>
      </Tip>
    );
  };
  const renderMoreControl = (compact: boolean) => {
    if (!canRenameTopic || !root) return undefined;
    return (
      <DropdownMenu>
        <Tip text={t('bots.groupChat.timeline.topicMoreActions')}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="secondary"
              tone="quiet"
              size={compact ? 'xs' : 'sm'}
              aria-label={t('bots.groupChat.timeline.topicMoreActions')}
              data-testid="bot-group-thread-more-menu"
              className={cn(
                compact ? 'w-6 px-0' : 'w-7 px-0',
                'text-[var(--text-secondary)]',
              )}
            >
              <MoreHorizontal size={compact ? 14 : 15} aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem
            data-testid="bot-group-thread-rename-item"
            onSelect={() => setRenameDialogOpen(true)}
          >
            <Pencil size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
            <span>{t('bots.groupChat.timeline.renameTopic')}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };
  const renderFollowControl = (placement: 'header' | 'inline' | 'floating') => {
    if (following === undefined) return undefined;
    const compact = placement !== 'header';
    return (
      <Tip text={t(key(following ? 'thread.unfollowTip' : 'thread.followTip'))}>
        <Button
          variant="secondary"
          tone={placement === 'floating' ? 'default' : 'quiet'}
          size={compact ? 'xs' : 'sm'}
          aria-pressed={following}
          data-thread-follow=""
          data-thread-follow-floating={placement === 'floating' ? '' : undefined}
          className={cn(
            placement === 'inline'
              ? '-mr-1.5 gap-1 px-1.5 text-12 font-normal'
              : placement === 'floating'
                ? 'pointer-events-auto gap-1.5 rounded-full px-2.5 text-12 font-normal'
                : 'gap-1.5 px-2.5',
            following ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
          )}
          onClick={() => void toggleFollowing()}
        >
          {following ? <BellRing size={compact ? 13 : 14} aria-hidden /> : <Bell size={compact ? 13 : 14} aria-hidden />}
          {t(key(following ? 'thread.following' : 'thread.follow'))}
        </Button>
      </Tip>
    );
  };
  const renderThreadActions = (placement: 'header' | 'inline') => {
    const compact = placement === 'inline';
    const lockControl = renderLockControl(compact);
    const followControl = renderFollowControl(placement);
    const moreControl = renderMoreControl(compact);
    const controls = [lockControl, followControl, moreControl].filter(Boolean);
    if (controls.length === 0) return undefined;
    if (controls.length === 1) return controls[0];
    return <div className="flex items-center gap-1">{lockControl}{followControl}{moreControl}</div>;
  };
  return <ThreadPanel inlineActions={false} embedded={embedded} {...dropHandlers} panelRef={panelRef} resize={resize} onClose={onClose}
    title={root?.title || undefined}
    leading={onBack ? (
      <Tip text={t(key('thread.backToList'))}>
        <Button variant="secondary" tone="quiet" size="md"
          className="-ml-2 w-8 rounded-none px-0 [&::before]:rounded-full"
          aria-label={t(key('thread.backToList'))} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
        </Button>
      </Tip>
    ) : undefined}
    actions={inlineFollow ? undefined : renderThreadActions('header')}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          {inlineFollow && followFloating && following !== undefined ? (
            <div className="pointer-events-none absolute right-4 top-2.5 z-raised flex justify-end">
              {renderFollowControl('floating')}
            </div>
          ) : null}
          {!sharing && !readOnly && root && !root.deleted && !root.locked ? (
            <BotGroupSelectionQuoteButton draftKey={attachmentScope} containerRef={scrollRef} />
          ) : null}
          <div ref={scrollRef} data-group-mention-viewport="" onCopy={copyChatSelection}
            className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3"
            onClickCapture={processScroll.onClickCapture}
            onWheel={event => { mentionPositionLocked.current = false; navigateTimeline(() => processScroll.onWheel(event)); }}
            onKeyDown={event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key) && !(event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) { mentionPositionLocked.current = false; } navigateTimeline(() => processScroll.onKeyDown(event)); }}
            onPointerDown={event => { mentionPositionLocked.current = false; processScroll.onPointerDown(event); }}
            onPointerUp={processScroll.onPointerUp}
            onPointerCancel={processScroll.onPointerUp}
            onScroll={event => {
              navigateTimeline(() => {
                const following = processScroll.onScroll(event);
                stickToBottomRef.current = !mentionPositionLocked.current && following;
              });
              syncFollowFloating();
            }}>
          <div ref={contentRef} className="flex min-w-0 flex-col">
            <ThreadMessageWindow items={windowItems} scrollRef={scrollRef} following={stickToBottomRef} sharing={sharing} viewportVisible={visible} focus={locatedFocus} onLocated={onLocated}
              renderItem={itemIndex => {
                if (itemIndex === 0) return <ThreadPanelRoot replyCount={replyCount} testId="bot-group-thread-replies" action={inlineFollow ? renderThreadActions('inline') : undefined}>
                  {rootRows.length > 0
                    ? rootRows.map(message => <Fragment key={message.id}>{renderRow(message, false, true, true)}</Fragment>)
                    : showSkeleton && awaitingReplies ? <ThreadMessageSkeletonRow lines={THREAD_SKELETON_ROWS[0]} firstRow /> : null}
                </ThreadPanelRoot>;
                if (hasMore && itemIndex === 1) return <div className="mt-2"><Button variant="secondary" size="sm" onClick={() => void read(pageBefore ?? replies[0]?.sequence)}>{t('bots.groupChat.timeline.loadEarlier')}</Button></div>;
                const index = itemIndex - 1 - Number(hasMore);
                const entry = liveEntries[index]!;
              if (entry.kind === 'work') {
                const speaker = entry.value;
                return <Fragment key={`work:${speaker.executionId ?? speaker.member.botId}`}>
                  <BotGroupProgressStrip step={null} speakers={[speaker]} onStop={onStop} stopping={stopping}
                    onViewSession={onViewSession}
                    autoExpand={speaker === autoOpenSpeaker}
                    stopAffectsSpeaker={item => canStopBotGroupSpeaker(group, { ...item, botId: item.member.botId })}
                    canStop={canStopMine} showStop={speaker === stopSpeaker}
                    assistantEnabled={group.assistantEnabled}
                    readOnly={readOnly}
                    onMentionMember={!sharing ? onMentionMember : undefined}
                    onMemberContextMenu={!sharing ? onMemberContextMenu : undefined}
                    stopPending={stopping || executionSpeakers.filter(item => canStopBotGroupSpeaker(group, { ...item, botId: item.member.botId })).every(item => item.stopping || item.executionStatus === 'stopping')} />
                  <BotGroupSpeakerInteraction speaker={speaker} />
                </Fragment>;
              }
              const message = entry.value;
              return <Fragment key={adoptedKeysRef.current.get(message.id) ?? message.id}>
                {message.id === firstNewId ? (
                  <BotGroupUnreadDivider thread />
                ) : null}
                {renderRow(
                  message,
                  isEntryContinued(index),
                  layout.get(message.id)?.inlineDate ?? false,
                  false,
                  mergedReadReceipts.get(message.id),
                )}
              </Fragment>;
              }} />
            {showSkeleton && awaitingReplies ? (
              <ThreadRepliesSkeleton count={Math.min(Math.max(root?.replyCount ?? 2, 1), 3)} label={t('ccAgent.common.loading')} />
            ) : null}
            </div>
          </div>
        </div>
        {sharing ? (
          <div className="shrink-0 pb-5">
            <ShareSelectionBar sessionId={shareScope} barWidth="100%"
              getContentWidth={() => {
                const article = contentRef.current?.querySelector('article');
                return article?.parentElement?.getBoundingClientRect().width ?? article?.getBoundingClientRect().width ?? 400;
              }} />
          </div>
        ) : <>
          {error && (
            <ErrorNotice
              role="alert"
              className="mx-4 mt-3"
              message={error}
              actions={
                <Button variant="secondary" size="sm" compact onClick={() => refreshRef.current()}>
                  {t('commonUi.retry')}
                </Button>
              }
            />
          )}
          {unposted.size > 0 && (
            <ErrorNotice
              role="alert"
              className="mx-4 mt-3 mb-2"
              message={t(key('thread.alsoSendFailed'), { count: unposted.size })}
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  compact
                  disabled={readOnly}
                  loading={[...unposted].some(id => posting.has(id))}
                  onClick={() => void retryUnposted()}
                >
                  {t(key('thread.retryPost'))}
                </Button>
              }
            />
          )}
          {root?.deleted ? (
            <p role="status" className="border-t border-[var(--border-default)] px-4 py-3 text-center text-13 text-[var(--text-tertiary)]">
              {t('bots.groupChat.errors.topicRootDeleted')}
            </p>
          ) : root?.locked ? (
            <div
              role="status"
              data-testid="bot-group-thread-locked-notice"
              className="flex items-center justify-center gap-3 border-t border-[var(--border-default)] px-4 py-3 text-13 text-[var(--text-secondary)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Lock size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                <span>{t('bots.groupChat.errors.topicLocked')}</span>
              </span>
              {canToggleLock && root ? (
                <Button variant="secondary" size="sm" compact type="button" onClick={() => void onToggleLockTopic!(root)}>
                  {t('bots.groupChat.timeline.unlockTopic')}
                </Button>
              ) : null}
            </div>
          ) : (
            <BotGroupComposer ref={composerRef} assistantEnabled={group.assistantEnabled} allowMentionAll={canMentionAllInBotGroup(group)} allowMentionAllBots={group.supportsMentionAudiences === true && group.allowMentionAllBots === true}
              mode="thread"
              mentionContext={mentionContext}
              groupId={group.id}
              draftKey={attachmentScope}
              attachmentScope={attachmentScope}
              attachments={attachmentState}
              dragOver={dragOver}
              extraRejections={dropRejections}
              onDismissExtraRejection={dismissDropRejection}
              members={members}
              running={false}
              disabled={readOnly}
              slowmodeSeconds={replySlowmodeSeconds}
              slowmodeScope="message"
              slowmodeSelfLastSentAt={replySelfLastSentAt}
              footerStart={topicMode ? undefined : sending => (
                <label className={cn('inline-flex min-h-7 min-w-0 select-none items-center gap-2 text-13 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)]',
                  sending || readOnly ? 'opacity-50' : 'cursor-pointer hover:text-[var(--text-primary)]')}>
                  <Checkbox checked={alsoSend} disabled={sending || readOnly} onChange={event => {
                    setAlsoSend(event.currentTarget.checked);
                  }} />
                  <span className="min-w-0 truncate" title={t(key('thread.alsoSend'))}>{t(key('thread.alsoSend'))}</span>
                </label>
              )}
              quote={quoteDraft ? { view: quoteDraft, display: resolveBotGroupQuote(quoteDraft, threadMessages, rootId) } : null}
              onQuoteChange={setQuoteDraft}
              onQuoteAccepted={acceptQuote}
              sendReply={sendReply}
              onSendStart={onSendStart}
              onSendSettled={onSendSettled}
              onSent={onSent}
            />
          )}
        </>}
        {dragOver ? (
          <div
            aria-hidden
            data-testid="bot-group-thread-drop-overlay"
            className="pointer-events-none absolute inset-0 z-float"
            style={{
              backgroundColor: 'var(--drop-overlay-bg)',
              border: '2px dashed var(--drop-overlay-border)',
            }}
          />
        ) : null}
        <BotGroupMemberContextMenu
          state={memberContextMenu}
          canMention={canMentionBotGroupMember(memberContextMenu?.member, {
            assistantEnabled: group.assistantEnabled,
            readOnly,
          })}
          canOpenDirectChat={Boolean(onOpenBotChat && canOpenBotChat?.(memberContextMenu?.member))}
          onClose={closeMemberContextMenu}
          onMention={member => onMentionMember(member.botId)}
          onFocusComposer={() => composerRef.current?.focus()}
          onOpenDirectChat={onOpenBotChat}
        />
        <RenameTopicDialog
          open={renameDialogOpen && canRenameTopic}
          initialTitle={root?.title}
          onOpenChange={setRenameDialogOpen}
          onConfirm={handleConfirmRenameTopic}
        />
  </ThreadPanel>;
}
