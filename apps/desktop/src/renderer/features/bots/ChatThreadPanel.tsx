import { canStopBotGroupSpeaker } from '@cindy/maker-shared/botGroupChat';
import { canMentionBotGroupMember, chatGroupOwnedCompanionLabels, interleaveBotGroupWork } from '@cindy/maker-shared/botGroupPresentation';
import { acknowledgeVisibleGroupTaskResults } from './botGroupTaskResultRead';
import { BotGroupProgressStrip, BotGroupSpeakerInteraction, botGroupAutoOpenSpeaker, type BotGroupLiveSpeaker } from './BotGroupLiveStatus';
import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { useProcessDisclosureScroll } from './useProcessDisclosureScroll';
/**
 * 话题（Thread）面板：复用 `BotGroupTimelineItem` 的 `presentation="thread"` 无气泡讨论流——原消息与
 * 各方回复均去外层气泡并铺满窄栏宽度、「N 条回复」分隔、回复按作者五分钟合并；有新回复且读者在底部时跟到底。
 *
 * 读取：可见时读一次，可见期间本群推送触发重读；同一时刻只有一个读取在飞，期间的推送合并成一次
 * 补读。回复用群聊同一个输入框的话题模式（BotGroupComposer `mode="thread"`），发出即乐观插入，
 * 服务器的回复到了原地替换；失败撤掉、文字放回，原因写在输入框上方。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Bell, BellRing, CornerDownRight, MessageSquareShare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { flashThreadTarget } from './BotGroupThreadViews';
import { useGroupMask, useReadLocatedMention } from './groupMaskPresentation';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { useAttachments } from '@/hooks/useAttachments';
import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import { shareSelectionStore, useShareSelectionActive } from '@/components/chat/shareSelectionStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { BotGroupAttachment, BotGroupDetail, BotGroupExecutionFailureView, BotGroupMemberView, BotGroupMessageView, ChatServerApi } from '../../../shared/botGroupChat';
import { patchBotGroupMessageAttachments, resolveBotGroupQuote } from '../../../shared/botGroupChat';
import { botGroupAttachmentPreview, botGroupThreadDraftKey, refreshPendingBotGroupAttachments } from './botGroupAttachments';
import { refreshBotGroups } from './botGroupStore';
import { canMentionAllInBotGroup, mergeBotGroupMessages, projectBotGroupExecutionFailures } from './botGroupPresentation';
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
import { chatErrorKey } from './chatError';
import { messageReactionRevision } from './ChatServerControls';
import { ThreadPanel, ThreadPanelRoot } from './ThreadPanel';
import type { ThreadPanelResize } from './useThreadPanelResize';
import { ThreadMessageWindow } from './ThreadMessageWindow';
import { Checkbox } from '@/components/ui/checkbox';
const key = (name: string) => `bots.groupChat.server.${name}`;
const api = () => window.electronAPI.maker.chatServer;
/** Unconfirmed rich replies keep their operation id across panel remounts, isolated by account. */
const richReplyAttempts = { owner: getDataOwnerGeneration().dataOwnerId, ids: new Map<string, string>() };
function richReplyClientId(key: string): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  if (richReplyAttempts.owner !== owner) { richReplyAttempts.owner = owner; richReplyAttempts.ids.clear(); }
  const clientId = richReplyAttempts.ids.get(key) ?? crypto.randomUUID();
  richReplyAttempts.ids.delete(key);
  richReplyAttempts.ids.set(key, clientId);
  if (richReplyAttempts.ids.size > 256) richReplyAttempts.ids.delete(richReplyAttempts.ids.keys().next().value!);
  return clientId;
}
const STICK_TO_BOTTOM_PX = 48;
/** Earlier pages read while looking for a reply opened from the main chat. */
const FOCUS_PAGE_LIMIT = 5;
const threadAccessLost = (code: string) => ['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'NOT_MEMBER', 'NOT_A_MEMBER',
  'CONVERSATION_NOT_FOUND', 'MESSAGE_NOT_FOUND', 'ACTOR_NOT_FOUND', 'ACCOUNT_UNAVAILABLE'].includes(code);

interface ThreadWindow {
  revision: string; root: BotGroupMessageView; replies: BotGroupMessageView[];
  executionFailures: BotGroupExecutionFailureView[]; hasMore: boolean; pageBefore?: number;
}
// Disposable warm views only. Durable messages and coverage remain in main's room projection.
const threadWindows = new Map<string, ThreadWindow>();
let windowsOwner = getDataOwnerGeneration();
function windows() {
  if (!isDataOwnerGenerationCurrent(windowsOwner)) { threadWindows.clear(); windowsOwner = getDataOwnerGeneration(); }
  return threadWindows;
}

/** Shares of this thread's replies that the main chat has loaded. */
export type BotGroupSharedReplies = ReadonlyMap<string, { messageId: string; bySelf: boolean }>;

/**
 * Replies that reached a thread while their main-chat copy did not, per group and thread.
 * Kept outside the panel, and the only copy: a copy may fail after its panel closed, or
 * while the same thread is open again, and either way that panel shows the retry.
 * Server groups keep their IDs across accounts, so the queue belongs to one data owner.
 */
const unpostedStore = { owner: getDataOwnerGeneration().dataOwnerId, replies: new Map<string, ReadonlySet<string>>(), listeners: new Set<() => void>() };
const NONE_UNPOSTED: ReadonlySet<string> = new Set();
function unpostedReplies() {
  // Same-account runtime repairs advance generation without changing this queue's owner.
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

/**
 * Follow saves per group and Thread (bot-group-chat.md §10「关注开关」), kept outside the panel:
 * a save keeps running after its panel closes, and a reopened panel joins it rather than starting a
 * second one, so the server keeps the reader's last click. One data owner's saves never reach another.
 */
interface FollowSave {
  saving: boolean;
  /** The newest click not yet sent, and the newest click at all (shown by a panel that reopens mid-save). */
  wanted: boolean | null;
  intent?: boolean;
  /** What the server confirmed; undefined until read. */
  saved: boolean | undefined;
  /** Bumped when a save starts and ends: a read begun before it ended may carry the old choice. */
  writes: number;
  /** The open panel; a closed one shows nothing. */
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
/** Sends the newest click, one save at a time; only an account change stops it. */
async function runFollowSave(key: string, groupId: string, rootId: string, save: FollowSave, failureText: (code?: string) => string) {
  if (save.saving) return;
  save.saving = true;
  save.writes += 1;
  // Only a change of account stops the queue: a same-account generation repair keeps it.
  const ownerId = getDataOwnerGeneration().dataOwnerId;
  const ownerCurrent = () => getDataOwnerGeneration().dataOwnerId === ownerId;
  // A failed write may still have been saved (a timeout or a dropped connection): until a later
  // write succeeds, the server's value is unknown and the newest click is always sent.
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
      // A newer click is saved next; only the last outcome is shown.
      if (save.wanted !== null) continue;
      save.panel?.show(save.saved);
      if (failure) save.panel?.fail(failure);
    }
  } finally {
    save.saving = false;
    save.wanted = null;
    save.writes += 1;
    // Read what the server kept after a failure: the switch then shows the real choice.
    if (uncertain && ownerCurrent()) save.panel?.reread();
    if (!save.panel && followSaveStore.saves.get(key) === save) followSaveStore.saves.delete(key);
  }
}

// Keep the flex slot at its final width: sliding must not rewrap both timelines on every frame.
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

/**
 * `quoteSources` are the main timeline's verified messages (older pages included), so a
 * 话题 root's quote reads the same as it does in the timeline; without them, the latest page.
 */
export function ChatThreadPanel({ group, rootId, timelineDay, speakers = [], onStop, stopping = false, quoteSources = group.messages, focus, sharedReplies, onPostPending, onRevealShare, onViewSession, onOpenBotChat, canOpenBotChat, onBack, onClose, resize, embedded = false, visible = true, onRootResolved }: {
  speakers?: BotGroupLiveSpeaker[];
  onStop?: (scope?: 'all') => void;
  stopping?: boolean;
  group: BotGroupDetail; rootId: string; quoteSources?: readonly BotGroupMessageView[];
  timelineDay?: number;
  /** A reply to bring into view; a new nonce repeats the jump. */
  focus?: { messageId: string; nonce: number } | null;
  sharedReplies?: BotGroupSharedReplies;
  onPostPending?: (source: BotGroupMessageView) => (messageId: string | null) => void;
  /** Scroll the main chat to a share; false when it is not loaded there. */
  onRevealShare?: (messageId: string) => boolean;
  onViewSession?: (sessionId: string, deviceId?: string) => void;
  /** Optional navigation to an owned teammate's direct chat (main window only). */
  onOpenBotChat?: (member: BotGroupMemberView) => void;
  canOpenBotChat?: (member: BotGroupMemberView | null | undefined) => boolean;
  /** Return to the in-group 话题 index inside the same right-side panel. */
  onBack?: () => void;
  onClose: () => void;
  resize?: ThreadPanelResize;
  embedded?: boolean;
  /** False when hidden; keep the loaded history without refreshing or acknowledging it. */
  visible?: boolean;
  onRootResolved?: (root: BotGroupMessageView) => void;
}) {
  const { t, i18n } = useTranslation();
  const pluginUi = usePluginUiMessageCandidates();
  const locale = i18n.language;
  const shareScope = `bot-group:${group.id}:thread:${rootId}`;
  const mask = useGroupMask(group.id);
  const readLocatedMention = useReadLocatedMention(group.id);
  const sharing = useShareSelectionActive(shareScope);
  const readOnly = Boolean(group.archived || group.dissolvedAt);
  const contentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const processScroll = useProcessDisclosureScroll(scrollRef, contentRef, stickToBottomRef, STICK_TO_BOTTOM_PX);
  const { resumeFollow } = processScroll;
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
  useEffect(() => focusBotGroupComposer(panelRef.current), []);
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
  const [root, setRoot] = useState<BotGroupMessageView | null>(initial?.root ?? null);
  const [executionFailures, setExecutionFailures] = useState<BotGroupExecutionFailureView[]>(initial?.executionFailures ?? []);
  const [replies, setReplies] = useState<BotGroupMessageView[]>(initial?.replies ?? []);
  const [{ hasMore, pageBefore }, setPaging] = useState({ hasMore: initial?.hasMore ?? false, pageBefore: initial?.pageBefore });
  const [error, setError] = useState('');
  // Off by default: a reply stays in the thread unless the user asks for both.
  const [alsoSend, setAlsoSend] = useState(false);
  const unpostedKey = `${group.id}:${rootId}`;
  const unposted = useUnposted(unpostedKey);
  const setUnposted = (update: (previous: ReadonlySet<string>) => ReadonlySet<string>) => updateUnposted(unpostedKey, update);
  const [posting, setPosting] = useState<ReadonlySet<string>>(new Set());
  const postingRef = useRef(new Set<string>());
  /** Shares confirmed in this panel (reply → main-chat message, null when unknown). */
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
  /** Buffers attachment pushes that settle while a thread read is in flight so stale placeholders cannot overwrite them. */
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

  /** Lowest sequence of the last latest-page read; replies below it live only on opened older pages. */
  const latestFloorRef = useRef(Number.POSITIVE_INFINITY);
  const latestCeilingRef = useRef(Number.NEGATIVE_INFINITY);
  /** Where the reader had read up to when the panel opened; fixed for the panel's life. */
  const [readBefore, setReadBefore] = useState<number | null>(null);
  const readBeforeRef = useRef<number | null>(null);
  /** Whether the reader follows this Thread; undefined until known, or when the server keeps no read state. */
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

  const clearHistory = useCallback((wholeRoom = true) => {
    historyEpochRef.current++;
    setHasRead(false);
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
  }, [group.id, windowKey]);

  /**
   * Reads the latest page, or the page before `before`. `rereadOnly` re-reads an opened page for a
   * changed copy: it is not the oldest page, so its `hasMore` says nothing about what is loaded.
   */
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const read = useCallback(async (before?: number, rereadOnly = false, onAccepted?: () => void) => {
    if (!visibleRef.current || !aliveRef.current) return;
    const owner = getDataOwnerGeneration();
    const epoch = historyEpochRef.current;
    const latestRead = latestReadRef.current;
    const current = () => aliveRef.current && isDataOwnerGenerationCurrent(owner) && epoch === historyEpochRef.current;
    const shown = repliesRef.current;
    // A page can land before React commits its rows. Keep those sources explicit
    // so the coalesced refresh also validates their execution state.
    const extraSources = before ? [] : [...queuedSourcesRef.current];
    if (!before) queuedSourcesRef.current.clear();
    const changedReplies = before ? [] : [...changedRepliesRef.current];
    if (!before) changedRepliesRef.current.clear();
    // An older page belongs below the reply it was read from; a latest page that started over
    // meanwhile dropped that reply, and the page would sit under the new one with the gap still in it.
    const anchorId = before ? shown[0]?.id : undefined;
    const anchored = (replies: BotGroupMessageView[]) => !anchorId || replies.some(reply => reply.id === anchorId);
    try {
      // Background updates (including a companion's replies) never consume human unread.
      // Match the main timeline: only a focused, visible reader at the newest reply acknowledges it.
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
        if (threadAccessLost(result.errorCode)) clearHistory(result.errorCode !== 'MESSAGE_NOT_FOUND');
        setError(t(chatErrorKey(result.errorCode))); return;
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
      // A later latest-page refresh owns updates to already visible rows and metadata.
      const stalePage = !!before && latestRead !== latestReadRef.current;
      if (!before) latestReadRef.current++;
      // A read that overlaps a follow save may carry the old choice; the save's own answer wins.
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
      setError('');
      setHasRead(true);
      const floor = result.pageOldestSequence ?? nextReplies.reduce((min, reply) => Math.min(min, reply.sequence), Infinity);
      // A latest page that neither overlaps nor directly adjoins the shown replies may leave a gap:
      // start over from it, as on first load, so 「查看更早」 reads on from right below it.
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
      setReplies(previous => {
        if (reset || gap) return nextReplies;
        if (!anchored(previous)) return previous;
        const incoming = stalePage ? nextReplies.filter(reply => !previous.some(old => old.id === reply.id))
          : mergeBotGroupMessages(nextReplies, nextMessageUpdates ?? []);
        return stabilizeById(previous, mergeBotGroupMessages(previous, incoming));
      });
      if (!rereadOnly) {
        const previousLatestFloor = latestFloorRef.current;
        setPaging(previous => {
          // A late overlapping read must not rewind the loaded history.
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
      // Recheck local reactions after the latest page settles, inside the same
      // coalesced refresh. Otherwise that refresh can invalidate this recheck.
      // A durable projection already returns the changed reply in messageUpdates.
      if (!before && !gap && !reset) {
        const refreshedIds = new Set([...nextReplies, ...(nextMessageUpdates ?? [])].map(reply => reply.id));
        for (const reply of shown) {
          if (!changedReplies.includes(reply.id) || refreshedIds.has(reply.id)) continue;
          if (!current()) return;
          await readRef.current(reply.sequence + 1, true);
        }
      }
      // A refresh reads only the latest page: replies on opened older pages keep the attachments they
      // arrived with, so re-read the pages whose attachments were not here yet.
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
              clearHistory(earlier.errorCode !== 'MESSAGE_NOT_FOUND'); setError(t(chatErrorKey(earlier.errorCode)));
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
    } catch { if (current()) setError(t(key('requestFailed'))); }
  }, [group.id, rootId, t, clearHistory, reactionReads, applyBufferedAttachments]);
  const readRef = useRef(read);
  readRef.current = read;
  /** One refresh in flight; pushes meanwhile collapse into one follow-up read. */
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
  /** Following is the reader's own switch, off by default: replying or being named never turns it on. */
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
    // Reopened while an earlier panel's save still runs: show the reader's last click.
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
      refreshRef.current();
    });
    refreshRef.current();
    return () => {
      subscribedRef.current = false;
      queuedRef.current = false;
      stop();
      window.removeEventListener('focus', acknowledgeVisible);
      document.removeEventListener('visibilitychange', acknowledgeVisible);
    };
  }, [group.id, rootId, visible]);

  const members = group.members;
  const mentionLabels = useMemo(
    () => [t('bots.groupChat.mention.all'), t('bots.groupChat.mention.allBots'), ...BOT_GROUP_BOT_BROADCAST_LABELS, ...members.flatMap((member) => [member.name, botGroupMemberDisplayName(member), member.nickname || member.displayName || member.name, ...chatGroupOwnedCompanionLabels(member)])],
    [members, t],
  );
  const memberById = useMemo(() => new Map(members.map((member) => [member.botId, member])), [members]);
  const separator = t('bots.groupChat.memberSeparator');

  const realReplies = useMemo(() => projectBotGroupExecutionFailures(replies, executionFailures), [replies, executionFailures]);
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
  const rootRows = useMemo(() => projectBotGroupExecutionFailures(root ? [root] : [], executionFailures), [root, executionFailures]);
  const layout = useMemo(
    () => layoutBotGroupTimeline(replyRows, { allowDateDividers: false, initialDayTimestamp: root?.createdAt ?? null, now: timelineDay }),
    [replyRows, root?.createdAt, timelineDay],
  );
  const lastRealSequenceRef = useRef(0);
  lastRealSequenceRef.current = realReplies[realReplies.length - 1]?.sequence ?? 0;

  // The root and the latest page come with every refresh; a reply opened through 「加载更早」 sits
  // below that page, so the page holding it is re-read for its new reaction state.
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
  // A share or sidebar preview opened this thread: find its reply, reading back a few pages if needed.
  const focusSearch = useRef<{ nonce: number; pages: number } | null>(null);
  useEffect(() => {
    if (!visible || !focus || !root) return;
    if (focusSearch.current?.nonce !== focus.nonce) focusSearch.current = { nonce: focus.nonce, pages: 0 };
    const search = focusSearch.current;
    if (search.pages < 0) return;
    // Loaded targets are revealed by the DOM window, even when they are currently unmounted.
    if (root.id === focus.messageId || replies.some(reply => reply.id === focus.messageId)) return;
    // Cached replies can be located while refresh waits or fails. Only a successful
    // read can justify paging further or reporting that the reply is unavailable.
    if (error || !hasRead) return;
    if (!hasMore || search.pages >= FOCUS_PAGE_LIMIT) {
      search.pages = -1;
      toast.info(t(key('thread.replyNotFound')));
      return;
    }
    // A push refresh may overtake this page; then its replies trigger the next attempt, and
    // only a page that was merged counts against the limit.
    void readRef.current(pageBefore ?? replies[0]?.sequence, false, () => { search.pages += 1; });
  }, [visible, focus, replies, hasMore, pageBefore, root, error, hasRead, t]);
  const onLocated = useCallback((messageId: string, target: HTMLElement) => {
    stickToBottomRef.current = false;
    flashThreadTarget(target);
    if (!repliesRef.current.find(reply => reply.id === messageId)?.deleted) readLocatedMention(messageId, target);
  }, [readLocatedMention]);

  /** One server operation per reply and person, so a retry never posts twice. */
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
    // The queue belongs to the account that started the retry; stop once it is switched.
    const owner = getDataOwnerGeneration();
    for (const messageId of unposted) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      await postToMain(messageId, true);
    }
  }
  /** The reader's own share wins over another member's, even when only this panel knows it. */
  const sharedState = (messageId: string) => {
    const known = sharedReplies?.get(messageId);
    if (known?.bySelf) return { bySelf: true, shareId: known.messageId };
    if (posted.has(messageId)) return { bySelf: true, shareId: posted.get(messageId) ?? null };
    return known ? { bySelf: false, shareId: known.messageId } : null;
  };
  /** The share may sit on an older page the main chat has not loaded. */
  const revealShare = (shareId: string) => {
    if (!onRevealShare?.(shareId)) toast.info(t(key('thread.shareNotLoaded')));
  };
  const attachmentScope = botGroupThreadDraftKey(group.id, rootId);
  const attachmentState = useAttachments(attachmentScope);
  const sendReply = async (input: Omit<Parameters<ChatServerApi['reply']>[0], 'groupId' | 'rootId'>) => {
    const owner = getDataOwnerGeneration();
    const toMain = alsoSend;
    const result = await api().reply({ groupId: group.id, rootId, ...input });
    if (result.ok && isDataOwnerGenerationCurrent(owner)) {
      setAlsoSend(false);
      // The topic receipt settles its own send; the optional main-chat copy has its own retry.
      if (toMain) void postToMain(result.messageId, true, { ...pendingBotGroupMessage({
        clientId: input.clientId, text: input.text, mentions: input.mentions,
        attachments: (input.attachments ?? []).map(file => botGroupAttachmentPreview({ ...file, ext: file.ext ?? '', size: file.size ?? 0 })), quote: null,
        createdAt: Date.now(), afterSequence: lastRealSequenceRef.current }), id: result.messageId, threadRootId: rootId });
    }
    return result;
  };
  const onSent = useCallback(() => { refreshRef.current(); refreshBotGroups(); }, []);
  // A component reply belongs to this thread; the composer's “also send” choice and draft stay intact.
  const sendRichAnswer = async (text: string, sourceMessageId: string) => {
    if (readOnly || sharing) return false;
    const owner = getDataOwnerGeneration();
    const attemptKey = JSON.stringify([group.id, rootId, sourceMessageId, text]);
    const input = { text, clientId: richReplyClientId(attemptKey), mentions: { all: false, botIds: [] } };
    onSendStart({ ...input, attachments: [], quote: null });
    try {
      const result = await api().reply({ groupId: group.id, rootId, ...input });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      onSendSettled(input.clientId, result.ok ? { ok: true, messageId: result.messageId } : { ok: false });
      if (result.ok) { richReplyAttempts.ids.delete(attemptKey); onSent(); }
      return result.ok;
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) onSendSettled(input.clientId, { ok: false });
      return false;
    }
  };

  // Follow new replies while the reader is at the bottom, including content that grows later.
  const { pinToBottom } = processScroll;
  const lastKey = replyRows[replyRows.length - 1]?.id ?? '';
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottomRef.current) pinToBottom(element);
  }, [lastKey, replyRows.length, root, pinToBottom]);
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) pinToBottom(scroller);
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [pinToBottom]);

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
    const postAction = readOnly || message.pending || message.id === root?.id || message.deleted || message.kind !== 'message' ? undefined
      : shared?.bySelf ? onReveal && { key: 'reveal-in-main', label: t(key('thread.viewInMain')), icon: <CornerDownRight size={14} strokeWidth={2} className="shrink-0" />, onSelect: onReveal }
      : { key: 'post-to-main', label: t(key('thread.postToMain')), disabled: posting.has(message.id), icon: <MessageSquareShare size={14} strokeWidth={2} className="shrink-0" />, onSelect: () => void postToMain(message.id, false) };
    return (
      <BotGroupTimelineItem
        firstRow={isRoot}
        presentation="thread"
        pluginUi={pluginUi}
        message={message}
        continued={continued}
        inlineDate={inlineDate}
        timelineDay={inlineDate ? timelineDay : undefined}
        authorName={authorName}
        avatar={member ? { name: authorName, avatar: member.avatar ?? null, avatarUrl: member.avatarUrl, avatarColor: member.avatarColor ?? null } : undefined}
        ownerOf={owned || undefined}
        department={isOtherHuman ? member?.department ?? undefined : undefined}
        departmentPath={isOtherHuman ? member?.departmentPath ?? undefined : undefined}
        external={isOtherHuman && member?.external === true ? true : undefined}
        members={members}
        mentionLabels={mentionLabels}
        locale={locale}
        shareScope={shareScope}
        sharing={sharing}
        readOnly={readOnly}
        onRichSend={text => sendRichAnswer(text, message.id)}
        reactionGroupId={group.id}
        readersEnabled={group.supportsMessageReaders === true}
        readReceiptMessageId={readReceipt?.messageId}
        readReceiptRead={readReceipt?.read}
        reactionReads={reactionReads}
        reactionRevision={messageReactionRevision(group, message.id)}
        // A 话题 root may itself be a 引用回复; its original lives in the main timeline.
        quoteDisplay={message.quote ? resolveBotGroupQuote(message.quote, quoteSources) : undefined}
        onChanged={onChanged}
        assistantEnabled={group.assistantEnabled}
        onMentionMember={!sharing ? onMentionMember : undefined}
        onMemberContextMenu={!sharing ? onMemberContextMenu : undefined}
        menuActions={postAction ? [postAction] : undefined}
        footer={shared ? <button type="button" onClick={onReveal} disabled={!onReveal}
          className="-ml-1.5 inline-flex min-h-6 select-none items-center gap-1 self-start rounded-full px-1.5 text-12 text-[var(--text-tertiary)] outline-none transition-colors duration-[var(--motion-fast)] enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          <CornerDownRight size={12} aria-hidden />{t(key(shared.bySelf ? 'thread.postedBySelf' : 'thread.postedToMain'))}
        </button> : null}
      />
    );
  };
  const replyCount = Math.max(root?.replyCount ?? 0, realReplies.filter(reply => reply.kind === 'message').length);
  // The first reply from someone else after where the reader had read; only worth a divider
  // when older replies sit above it.
  const firstNewIndex = readBefore === null ? -1 : replyRows.findIndex(message => message.sequence > readBefore && !message.isSelf && !message.deleted && message.authorKind !== 'system');
  const firstNewId = firstNewIndex > 0 ? replyRows[firstNewIndex]!.id : null;
  const navigateTimeline = (navigate: () => void) => {
    const wasFollowing = stickToBottomRef.current;
    navigate();
    // Wheel/End can resume before a scroll event, or without any displacement.
    // Use the existing coalesced reader once for every return to visible replies.
    if (!wasFollowing && stickToBottomRef.current) refreshRef.current();
    acknowledgeTaskResults();
  };

  const onRootResolvedRef = useRef(onRootResolved);
  onRootResolvedRef.current = onRootResolved;
  useEffect(() => {
    if (root) onRootResolvedRef.current?.(root);
  }, [root]);

  const liveEntries = interleaveBotGroupWork(replyRows, sharing ? [] : speakers);
  // Consecutive same-author replies within 5 minutes merge under one header (masked replies always start a new block).
  // Keep a single inline read receipt in that header, bound to the latest read-marked message in the merged block.
  const isEntryContinued = (index: number): boolean => {
    const entry = liveEntries[index];
    if (!entry || entry.kind !== 'message') return false;
    const hasMask = Boolean(entry.value.maskAttribution || mask?.attributions[entry.value.id]);
    return !hasMask
      && liveEntries[index - 1]?.kind !== 'work'
      && firstNewId !== entry.value.id
      && (layout.get(entry.value.id)?.continued ?? false);
  };
  const mergedReadReceipts = new Map<string, { messageId: string; read: boolean }>();
  for (let i = 0; i < liveEntries.length; i++) {
    const entry = liveEntries[i]!;
    if (entry.kind !== 'message' || isEntryContinued(i)) continue;
    let latest: BotGroupTimelineMessage | null = hasBotGroupReadMark(entry.value) ? entry.value : null;
    for (let j = i + 1; j < liveEntries.length && isEntryContinued(j); j++) {
      const next = liveEntries[j]!;
      if (next.kind === 'message' && hasBotGroupReadMark(next.value)) latest = next.value;
    }
    if (latest) mergedReadReceipts.set(entry.value.id, { messageId: latest.id, read: latest.readByOthers! });
  }
  const executionSpeakers = liveEntries.flatMap(entry => entry.kind === 'work' && entry.value.activity !== 'planning' ? [entry.value] : []);
  const canStopMine = executionSpeakers.some(speaker => canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId })) && group.round.canStop !== false;
  const autoOpenSpeaker = botGroupAutoOpenSpeaker(executionSpeakers);
  const stopSpeaker = [...executionSpeakers].reverse().find(speaker => group && canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId }));
  return <ThreadPanel inlineActions={false} embedded={embedded} panelRef={panelRef} resize={resize} onClose={onClose}
    leading={onBack ? (
      <Tip text={t(key('thread.backToList'))}>
        <Button variant="secondary" tone="quiet" size="md"
          className="-ml-2 w-8 rounded-none px-0 [&::before]:rounded-full"
          aria-label={t(key('thread.backToList'))} onClick={onBack}>
          <ArrowLeft size={16} aria-hidden />
        </Button>
      </Tip>
    ) : undefined}
    actions={following !== undefined ? (
      <Tip text={t(key(following ? 'thread.unfollowTip' : 'thread.followTip'))}>
        <Button variant="secondary" tone="quiet" size="sm" aria-pressed={following} data-thread-follow=""
          className={cn('gap-1.5 px-2.5', following ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}
          onClick={() => void toggleFollowing()}>
          {following ? <BellRing size={14} aria-hidden /> : <Bell size={14} aria-hidden />}
          {t(key(following ? 'thread.following' : 'thread.follow'))}
        </Button>
      </Tip>
    ) : undefined}>
        <div ref={scrollRef} onCopy={copyChatSelection} className="min-h-0 flex-1 overflow-y-auto px-5 pb-4 pt-3"
          onClickCapture={processScroll.onClickCapture}
          onWheel={event => navigateTimeline(() => processScroll.onWheel(event))}
          onKeyDown={event => navigateTimeline(() => processScroll.onKeyDown(event))}
          onPointerDown={processScroll.onPointerDown}
          onPointerUp={processScroll.onPointerUp}
          onPointerCancel={processScroll.onPointerUp}
          onScroll={event => navigateTimeline(() => {
            stickToBottomRef.current = processScroll.onScroll(event);
          })}>
          <div ref={contentRef} className="flex min-w-0 flex-col">
            <ThreadMessageWindow items={[
              { key: 'root', messageId: root?.id },
              ...(hasMore ? [{ key: 'earlier' }] : []),
              ...liveEntries.map(entry => entry.kind === 'work'
                ? { key: `work:${entry.value.executionId ?? entry.value.member.botId}`, keepMounted: true }
                : { key: adoptedKeysRef.current.get(entry.value.id) ?? entry.value.id, messageId: entry.value.id }),
            ]} scrollRef={scrollRef} following={stickToBottomRef} sharing={sharing} focus={focus} onLocated={onLocated}
              renderItem={itemIndex => {
                if (itemIndex === 0) return <ThreadPanelRoot replyCount={replyCount} testId="bot-group-thread-replies">
                  {rootRows.map(message => <Fragment key={message.id}>{renderRow(message, false, true, true)}</Fragment>)}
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
          {error && <div role="alert" className="flex items-center gap-2 px-4 pt-3 text-13 text-[var(--error-fg)]">
            <span className="min-w-0 flex-1">{error}</span>
            <Button variant="secondary" size="sm" compact onClick={() => refreshRef.current()}>{t('commonUi.retry')}</Button>
          </div>}
          {/* Kept apart from read errors: a thread refresh must not hide the retry. */}
          {unposted.size > 0 && <div role="alert" className="mb-2 px-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-13 text-[var(--error-fg)]">
            <span className="min-w-0">{t(key('thread.alsoSendFailed'), { count: unposted.size })}</span>
            <Button variant="secondary" size="sm" compact disabled={readOnly} loading={[...unposted].some(id => posting.has(id))} onClick={() => void retryUnposted()}>
              {t(key('thread.retryPost'))}</Button>
          </div>}
            <BotGroupComposer ref={composerRef} assistantEnabled={group.assistantEnabled} allowMentionAll={canMentionAllInBotGroup(group)} allowMentionAllBots={group.supportsMentionAudiences === true && group.allowMentionAllBots === true}
              mode="thread"
              groupId={group.id}
              draftKey={attachmentScope}
              attachmentScope={attachmentScope}
              attachments={attachmentState}
              members={members}
              running={false}
              disabled={readOnly}
              footerStart={sending => (
                // Applied with the next reply: shared Checkbox in a label row (DESIGN.md §4, B-10).
                <label className={cn('inline-flex min-h-7 min-w-0 select-none items-center gap-2 text-13 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)]',
                  sending || readOnly ? 'opacity-50' : 'cursor-pointer hover:text-[var(--text-primary)]')}>
                  <Checkbox checked={alsoSend} disabled={sending || readOnly} onChange={event => setAlsoSend(event.currentTarget.checked)} />
                  <span className="min-w-0 truncate" title={t(key('thread.alsoSend'))}>{t(key('thread.alsoSend'))}</span>
                </label>
              )}
              sendReply={sendReply}
              onSendStart={onSendStart}
              onSendSettled={onSendSettled}
              onSent={onSent}
            />
        </>}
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
  </ThreadPanel>;
}
