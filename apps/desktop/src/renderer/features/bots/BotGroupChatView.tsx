import { HandoffDialog, HandoffProgress, type HandoffSelection } from './GroupHandoff';
import { handoffRows, handoffSource } from './groupHandoffState';
import { acknowledgeVisibleGroupTaskResults } from './botGroupTaskResultRead';
import { botTimelineDayStart } from '@cindy/maker-shared/botTimeline';
import {
  beginBotGroupDetailRead,
  cachedBotGroupDetail,
  forgetBotGroupDetail,
  preloadBotGroupDetail,
} from './botGroupDetailCache';
import { BotGroupRouteDetailContext, newerGroupSummary, withBotGroupMembership } from './botGroupRouteDetail';
import { botOpenRoute } from './botNavigation';
import { MessageViewport, type MessageViewportApi } from '@/components/chat/MessageViewport';
import { BotGroupUnreadWindow, GROUP_READING_PAGE_SIZE, mergeBotGroupReadingFailures, mergeReadingMessages } from '@cindy/maker-shared/bot-group-unread-window';
import { activeBotGroupSlowmodeSeconds, canPostNewBotGroupTopic, canStopBotGroupSpeaker, resolveBotGroupSlowmodeScope, resolveBotGroupTimelineEntryModes } from '@cindy/maker-shared/botGroupChat';
import { chatGroupOwnedCompanionLabels, hasActionableGroupThreads, interleaveBotGroupWork, latestBotGroupMainReadMessage, type BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';
import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';
import { usePluginUiMessageCandidates } from '@/cindy-brain/PluginUiContributions';
import { useProcessDisclosureScroll } from './useProcessDisclosureScroll';
import { RemoveChatFromListButton } from './RemoveChatFromListButton';
import { ChatInviteDialog } from './ChatInviteDialog';
import { chatErrorKey } from './chatError';
import { useThreadPanelResize } from './useThreadPanelResize';
import { cn } from '@/lib/utils';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react';
import { ArrowLeft, CircleAlert, ClipboardList, Lock, MessagesSquare, Pencil, RefreshCcw, Settings2, Trash2, Unlock } from 'lucide-react';
import { RenameTopicDialog } from './RenameTopicDialog';
import { useBotGroupWorkTargets } from './useBotGroupWorkTargets';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { useTranslation } from 'react-i18next';
import { UNSAFE_DataRouterStateContext, useLocation, useNavigate, useNavigationType, useParams } from 'react-router-dom';

import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import { NewMessageIndicator } from '@/components/chat/NewMessageIndicator';
import { JumpToBottomChip } from '@/components/chat/JumpToBottomChip';
import { useJumpToBottomVisibility } from '@/components/chat/useJumpToBottomVisibility';
import { resolveMessageStreamIndicatorBottomOffset } from '@/components/chat/messageStreamIndicatorPosition';
import { shareSelectionStore, useShareSelectionActive } from '@/components/chat/shareSelectionStore';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Spinner } from '@/components/ui/spinner';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useAttachments } from '@/hooks/useAttachments';
import { useGroupAttachmentDrop, type GroupAttachmentDropHandlers } from '@/hooks/useGroupAttachmentDrop';
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '@/hooks/useProportionalWidth';
import { useBotGroupQuoteDraft } from './useBotGroupQuoteDraft';
import { BotGroupSelectionQuoteButton } from './BotGroupSelectionQuoteButton';
import { discardDraftTree } from '@/lib/composerDraftStore';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import type {
  BotGroupAttachment,
  BotGroupMemberView,
  BotGroupDetail,
  BotGroupMessageView,
  BotGroupPlanAction,
  BotGroupPlanStepView,
  BotGroupQuoteDisplay,
  BotGroupQuoteView,
} from '../../../shared/botGroupChat';
import { botGroupQuoteFromMessage, isBotGroupMessageEditable, isBotGroupMessageQuotable, patchBotGroupMessageAttachments, resolveBotGroupQuote } from '../../../shared/botGroupChat';
import { useBotGroupMessageEdit } from './useBotGroupMessageEdit';
import { canMentionAllInBotGroup, type BotGroupMentionContextInput } from './botGroupPresentation';
import { useSplitPaneFocus } from '../cc-agent/splitPaneFocus';
import { BotChatContentActions } from './BotChatContentActions';
import { useRegisterContentHeader } from '../feature-context';
import { BotGroupAvatarStack } from './BotGroupAvatars';
import { botGroupAttachmentScope, refreshPendingBotGroupAttachments } from './botGroupAttachments';
import { BOT_GROUP_BOT_BROADCAST_LABELS } from './BotGroupMentionCard';
import { ComposerPetSlot } from '@/cindy-brain/ComposerPetSlot';
import { BotGroupComposer, type BotGroupComposerHandle, type GroupPetTarget } from './BotGroupComposer';
import { BotGroupAssistantDeviceCard } from './BotGroupAssistantDeviceCard';
import { focusBotGroupComposer } from './botGroupTextInput';
import { BotGroupThreadHint } from './BotGroupThreadHint';
import { findThreadMessageElement } from './BotGroupThreadViews';
import {
  BotGroupHeaderStatusText,
  BotGroupProgressStrip,
  BotGroupSpeakerInteraction,
  BotGroupSpeakingLine,
  botGroupAutoOpenSpeaker,
  botGroupHeaderStatus,
  type BotGroupLiveSpeaker,
} from './BotGroupLiveStatus';
import { ChatReactionReads } from './useChatReactions';
import { messageReactionRevision } from './ChatServerControls';
import { ChatGroupInviteMenu } from './ChatGroupInviteMenu';
import { GroupMentionHistoryButton } from './GroupMentionHistoryButton';
import { ChatThreadListPanel, type ServerThreadListPageCache } from './ChatThreadListPanel';
import { animateThreadPanel, ChatThreadPanel } from './ChatThreadPanel';
import {
  botGroupSidebarSessionId,
  formatGroupThreadTabTitle,
  groupIdFromBotGroupSidebarSessionId,
  hydrateGroupThreadTabState,
  subscribeBotGroupTimelineReveal,
} from './botGroupSidebarSession';
import {
  useRightSidebarCollapsed,
  useRightSidebarVisibleTabId,
  useRightSidebarHost,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import {
  openGroupThreadListTab,
  openGroupThreadTab,
  toggleGroupThreadListTab,
} from '@/features/right-sidebar/lib/openTopicTab';
import { getBucket as getSidebarTabBucket, subscribe as subscribeSidebarTabs } from '@/features/right-sidebar/store';
import {
  BotGroupPlanFollowUpRow,
  type BotGroupFollowUpAction,
  type BotGroupPlanCardAction,
} from './BotGroupPlan';
import { botGroupRichAnswerMentions, canMentionBotGroupMember } from '@cindy/maker-shared/botGroupPresentation';
import { BotGroupMemberContextMenu, type BotGroupMemberContextMenuState } from './BotGroupMemberContextMenu';
import { useBotProfiles } from './botStore';
import { BotGroupChatModeDivider, BotGroupDateDivider, BotGroupTimelineItem, BotGroupUnreadDivider } from './BotGroupTimelineItem';
import { splitBotGroupNoticeLines } from './BotGroupCapabilityNotice';
import { ErrorNotice } from '@/components/ui/error-notice';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import {
  botGroupHandoffStepNumbers,
  botGroupMemberDisplayName,
  botGroupOwnedBotNames,
  layoutBotGroupTimeline,
  mergeBotGroupLatestPage,
  pendingBotGroupMessage,
  pendingBotGroupMessageId,
  runningBotGroupPlanStep,
  stabilizeById,
  type BotGroupLoadedTimeline,
  type BotGroupTimelineMessage,
} from './BotGroupTimelineModel';
import {
  BOT_GROUP_SETTINGS_PARAM,
  botGroupComposerPlanState,
  botGroupNewMessageCount,
  botGroupErrorKey,
  botGroupMemberNames,
  botGroupPlanFollowUp,
  collapseBotGroupMemberJoined,
  collectBotGroupSharedReplies,
  continuableRoundEndId,
  findFirstUnreadBotGroupMessageId,
  hasUnreadBotGroupMessages,
  groupOwnBotGroupMessageFailures,
  mergeBotGroupMessages,
  mergeBotGroupPlans,
  openBotGroupPlan,
  type BotGroupUnreadBoundary,
} from './botGroupPresentation';
import { applyOptimisticBotGroupMainRead, botGroupApi, editBotGroupPlanStep, getBotGroupListSnapshot, refreshBotGroups, runBotGroupPlanAction, setBotGroupAutoContinue, subscribeOptimisticBotGroupThreadRead, syncBotGroupSummaryFromDetail, useBotGroupSummary } from './botGroupStore';
import {
  isRecoverableOnAuthStateChange,
  isSameOwnerAuthenticatedState,
  nonRetryableChatAuthErrorCode,
} from './chatError';
import { preloadBotGroupSettingsDrawer } from './botRoutePreload';
import { botGroupReadKey, getBotLastReadAt, markBotRead } from './botReadState';
import { useGroupMentionHistory, type GroupMaskMention } from './groupMaskPresentation';
import { groupReadingPosition, saveGroupReadingPosition } from './botGroupReadingPosition';
import { locateGroupMessage } from './groupMessageLocate';
import {
  enqueueBotGroupSend, botGroupSendSignature, beginBotGroupTimelineRead, discardBotGroupOutbox, getBotGroupOutboxBlockedIds, getBotGroupOutboxClaims,
  getBotGroupOutboxPreviews, interleaveBotGroupOutbox, mergeBotGroupLocalAttachments,
  noteBotGroupTimeline, projectBotGroupOutbox, useBotGroupOutbox,
} from './botGroupOutbox';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

type GroupViewState =
  | { kind: 'loading' }
  | ({ kind: 'ready'; readToken: number } & BotGroupLoadedTimeline)
  | { kind: 'missing' }
  | { kind: 'error' };

function timelineHasMoreBefore(timeline: BotGroupLoadedTimeline): boolean {
  return timeline.olderBeforeSequence !== undefined || timeline.older.length > 0
    ? timeline.olderHasMore : timeline.group.hasMoreBefore;
}

const PLAN_ACTION_FAILED: Record<BotGroupPlanAction, string> = {
  start: 'bots.groupChat.plan.startFailed',
  dismiss: 'bots.groupChat.plan.dismissFailed',
  continue: 'bots.groupChat.timeline.continuePlanFailed',
  retry: 'bots.groupChat.timeline.retryFailed',
};

type PlanPending = { planId: string; action: BotGroupPlanAction | 'edit' };

const TIMELINE_LOADING_REVEAL_MS = 200;
const QUOTE_LOCATE_MAX_PAGES = 5;
const QUOTE_HIGHLIGHT_MS = 2000;
const STICK_TO_BOTTOM_PX = 48;
const ACKNOWLEDGE_THROTTLE_MS = 150;
const TIMELINE_READ_RECOVERY_MS = 30_000;
const NO_IDS: ReadonlySet<string> = new Set();

function quotedOlderOriginals(
  older: readonly BotGroupMessageView[],
  latest: readonly BotGroupMessageView[],
): BotGroupMessageView[] {
  const latestIds = new Set(latest.map((message) => message.id));
  const olderById = new Map(older.filter((message) => !latestIds.has(message.id)).map((message) => [message.id, message]));
  const ids = new Set([...older, ...latest].flatMap((message) => {
    const target = message.quote?.messageId;
    return target && !latestIds.has(target) && olderById.has(target) ? [target] : [];
  }));
  return [...ids].map((id) => olderById.get(id)!).sort((a, b) => b.sequence - a.sequence);
}

function useStableByKey<T>(value: T, key: string): T {
  const ref = useRef<{ key: string; value: T } | null>(null);
  if (!ref.current || ref.current.key !== key) ref.current = { key, value };
  return ref.current.value;
}

function useStableRows<T extends { id: string }>(rows: T[]): T[] {
  const ref = useRef<T[]>(rows);
  ref.current = stabilizeById(ref.current, rows);
  return ref.current;
}

const TRANSIENT_READ_ERRORS: readonly string[] = ['REQUEST_TIMEOUT', 'SERVICE_ERROR', 'CHAT_UNAVAILABLE', 'HOST_NOT_READY', 'INTERNAL'];

class UnreadPageError extends Error {
  constructor(readonly code: string, readonly group?: BotGroupDetail) {
    super(code);
  }
}

const REFUSED_READ_ERRORS: readonly string[] = ['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'OWNER_CHANGED',
  'AUTH_REQUIRED', 'ACCOUNT_REAUTH_REQUIRED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'];

function isRefusedRead(error: unknown): boolean {
  const code = error instanceof UnreadPageError ? error.code
    : nonRetryableChatAuthErrorCode(error) ?? extractIpcError(error)?.code ?? (error instanceof Error ? error.message : undefined);
  return code !== undefined && REFUSED_READ_ERRORS.includes(code);
}

const HOST_READ_TIMEOUT = /^Error invoking remote method 'maker:bot-group:get': Error: \[CONNECTION_TIMEOUT\](?:\s|$)/;

function isHostReadTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === undefined ? HOST_READ_TIMEOUT.test(error.message) : code === 'CONNECTION_TIMEOUT';
}

const refusedReads = new Map<string, number>();
const refusedReadListeners = new Set<() => void>();
const subscribeRefusedReads = (listener: () => void) => {
  refusedReadListeners.add(listener);
  return () => { refusedReadListeners.delete(listener); };
};
const refusedReadScope = (owner: ReturnType<typeof getDataOwnerGeneration>, groupId: string, direct: boolean, revision: string | undefined) =>
  JSON.stringify([owner.dataOwnerId, groupId, direct, revision ?? null]);
function refuseRead(scope: string) {
  refusedReads.set(scope, beginBotGroupTimelineRead());
  refusedReadListeners.forEach(listener => listener());
}
function confirmRead(scope: string, startedAt: number) {
  const refusedAt = refusedReads.get(scope);
  if (refusedAt === undefined || startedAt <= refusedAt) return;
  refusedReads.delete(scope);
  refusedReadListeners.forEach(listener => listener());
}

export function BotGroupChatView() {
  const { groupId } = useParams();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const location = useLocation();
  const navigate = useNavigate();
  const [createdInvite, setCreatedInvite] = useState<{ groupId: string; owner: ReturnType<typeof getDataOwnerGeneration> } | null>(null);
  const createdGroup = useBotGroupSummary(createdInvite?.groupId ?? null);
  const direct = new URLSearchParams(location.search).get('conversationKind') === 'direct';
  useEffect(() => {
    if (!groupId || direct || location.state?.createdGroupInvite !== groupId) {
      setCreatedInvite(current => current?.groupId !== groupId || direct ? null : current);
      return;
    }
    setCreatedInvite({ groupId, owner: getDataOwnerGeneration() });
    navigate(location.pathname + location.search, { replace: true, state: { ...location.state, createdGroupInvite: null } });
  }, [groupId, direct, location.state, location.pathname, location.search, navigate]);
  return <>
    <BotGroupChatPane key={JSON.stringify([owner.dataOwnerId, owner.generation, direct])} groupId={groupId ?? ''} direct={direct} />
    {createdInvite !== null && createdInvite.groupId === groupId && !direct && isDataOwnerGenerationCurrent(createdInvite.owner)
      ? <ChatInviteDialog key={groupId} groupId={groupId} created members={createdGroup?.members} onClose={() => setCreatedInvite(null)} /> : null}
  </>;
}

type GroupRoute = { groupId: string; direct: boolean };

type GroupPetBinding = GroupPetTarget & { dropHandlers: GroupAttachmentDropHandlers };

function BotGroupChatPane({ groupId, direct }: GroupRoute) {
  const [pet, setPet] = useState<GroupPetBinding | null>(null);
  return <div data-pet-bounds="" className="relative h-full min-w-0 flex-1 overflow-hidden">
    <BotGroupChatContent key={groupId} groupId={groupId} direct={direct} onPetChange={setPet} />
    {pet && <div {...(pet.field && pet.dropHandlers)} className="pointer-events-none absolute inset-0" inert={!pet.field} style={{ opacity: pet.field ? 1 : 0 }}>
      <ComposerPetSlot scope={pet.scope} activity={pet.activity} field={pet.field} anchor={pet.field} />
    </div>}
  </div>;
}

function BotGroupChatContent({ groupId, direct, onPetChange }: GroupRoute & {
  onPetChange: (target: GroupPetBinding | null) => void;
}) {
  const pluginUi = usePluginUiMessageCandidates();
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const shareScope = `bot-group:${groupId}`;
  const focused = useSplitPaneFocus();
  const sharing = useShareSelectionActive(shareScope);
  useEffect(() => {
    if (!focused) return;
    shareSelectionStore.exitIfNotSession(shareScope);
    return () => { if (shareSelectionStore.isActive(shareScope)) shareSelectionStore.exit(); };
  }, [focused, shareScope]);
  const navigate = useNavigate();
  const location = useLocation();
  const paneNavigationType = useNavigationType();
  const navigationType = useContext(UNSAFE_DataRouterStateContext)?.historyAction ?? paneNavigationType;
  const inviteMenuRequest = location.state?.openGroupInviteMenu;
  const canAutoOpenInviteMenu = navigationType === 'PUSH' && inviteMenuRequest?.groupId === groupId;
  const consumeInviteMenuRequest = useCallback(() => {
    if (!canAutoOpenInviteMenu || !inviteMenuRequest.owner || !isDataOwnerGenerationCurrent(inviteMenuRequest.owner)) return false;
    navigate(location.pathname + location.search + (location.hash ?? ''), {
      replace: true,
      state: { ...location.state, openGroupInviteMenu: null },
    });
    return true;
  }, [canAutoOpenInviteMenu, inviteMenuRequest, location.pathname, location.search, location.hash, location.state, navigate]);
  const notificationTarget = useMemo(() => {
    const query = new URLSearchParams(location.search);
    const messageId = query.get('messageId');
    const threadRootId = query.get('threadRootId');
    return messageId && /^[0-9a-f-]{36}$/i.test(messageId)
      && (!threadRootId || /^[0-9a-f-]{36}$/i.test(threadRootId)) ? { messageId, threadRootId } : null;
  }, [location.search]);
  const handledNotification = useRef<string | null>(null);
  const threadFocusNonce = useRef(0);
  const previousNavigationKey = useRef(location.key);
  const [timeline, setState] = useState<GroupViewState>(() => {
    const group = cachedBotGroupDetail(groupId, direct);
    return group ? { kind: 'ready', group, older: [], olderPlans: [], olderHasMore: group.hasMoreBefore, readToken: 0 } : { kind: 'loading' };
  });
  const listed = useBotGroupSummary(timeline.kind === 'missing' || (direct && timeline.kind === 'ready') ? null : groupId);
  const state = useMemo<GroupViewState>(() => {
    if (timeline.kind !== 'ready' || !listed || !newerGroupSummary(listed, timeline.group)) return timeline;
    const group = withBotGroupMembership(timeline.group, listed);
    return { ...timeline, group };
  }, [timeline, listed]);
  const stateRef = useRef(state); stateRef.current = state;
  const [pendingShares, setPendingShares] = useState<Array<{ sourceId: string; row: BotGroupTimelineMessage;
    revision?: string; owner: ReturnType<typeof getDataOwnerGeneration>; receiptId?: string }>>([]);
  const beginPendingShare = useCallback((source: BotGroupMessageView) => {
    const shown = stateRef.current;
    if (shown.kind !== 'ready') return () => {};
    const owner = getDataOwnerGeneration();
    const row: BotGroupTimelineMessage = { ...pendingBotGroupMessage({ clientId: `share:${source.id}`, text: '',
      mentions: { all: false, botIds: [] }, attachments: [], quote: null, createdAt: Date.now(), afterSequence: 0 }),
      threadShare: { messageId: source.id, threadRootId: source.threadRootId!, status: 'available',
        authorKind: source.authorKind, authorBotId: source.authorBotId, authorName: source.authorName,
        sharedByAuthor: source.authorKind === 'user' && source.isSelf !== false, content: source.content, pluginCard: source.pluginCard,
        attachments: source.attachments ?? [], createdAt: source.createdAt, edited: false } };
    setPendingShares(previous => [...previous.filter(item => item.sourceId !== source.id),
      { sourceId: source.id, row, revision: shown.group.historyRevision, owner }]);
    return (receiptId: string | null) => {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setPendingShares(previous => receiptId === null ? previous.filter(item => item.sourceId !== source.id)
        : previous.map(item => item.sourceId === source.id ? { ...item, receiptId, row: { ...item.row, sendConfirmed: true } } : item));
    };
  }, []);

  const [reactionReads] = useState(() => new ChatReactionReads());
  const [reloadVersion, setReloadVersion] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [serverDetailFailed, setServerDetailFailed] = useState(false);
  useEffect(() => { setServerDetailFailed(false); }, [groupId, direct]);
  useEffect(() => subscribeOptimisticBotGroupThreadRead?.((targetGroupId, clearedRootId) => {
    if (targetGroupId !== groupId) return;
    setState(previous => {
      if (previous.kind !== 'ready' || previous.group.id !== groupId) return previous;
      const g = previous.group;
      const hadThread = g.threads?.some(t => t.rootId === clearedRootId && (t.unread.count > 0 || t.unread.mentioned));
      const hadMsg = g.messages.some(m => m.id === clearedRootId && m.threadUnread && (m.threadUnread.count > 0 || m.threadUnread.mentioned));
      if (!hadThread && !hadMsg) return previous;
      return {
        ...previous,
        group: {
          ...g,
          ...(hadThread ? {
            threads: g.threads!.map(t => t.rootId === clearedRootId ? { ...t, unread: { count: 0, mentioned: false } } : t),
          } : {}),
          ...(hadMsg ? {
            messages: g.messages.map(m => m.id === clearedRootId && m.threadUnread ? { ...m, threadUnread: { count: 0, mentioned: false } } : m),
          } : {}),
        },
      };
    });
  }), [groupId]);
  const [continuing, setContinuing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [planPending, setPlanPending] = useState<PlanPending | null>(null);
  const planPendingRef = useRef(false);
  const threadListOpenRef = useRef(false);
  const loadRef = useRef<(additionalSources?: string[], changedIds?: string[]) => void>(() => {});
  const resetHistoryRef = useRef<() => void>(() => {});
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<MessageViewportApi>(null);
  const stickToBottomRef = useRef(true);
  const mentionPositionLocked = useRef(false);
  useEffect(() => { mentionPositionLocked.current = false; }, [groupId]);
  const unreadDividerRef = useRef<HTMLDivElement>(null);
  const entryScroll = useRef<{ settled: boolean; messageId?: string | null }>({ settled: false });
  const jumpingToBottomRef = useRef(false);
  const processScroll = useProcessDisclosureScroll(scrollRef, contentRef, stickToBottomRef, STICK_TO_BOTTOM_PX);
  const { inspecting: inspectingProcessRef, resumeFollow } = processScroll;
  const resumeBottomFollow = useCallback(() => {
    mentionPositionLocked.current = false;
    resumeFollow();
  }, [resumeFollow]);
  const [nearBottom, setNearBottom] = useState(true);
  const [locatingPersonalMention, setLocatingPersonalMention] = useState(false);
  const previousScrollTop = useRef(0);
  const jumpDown = useJumpToBottomVisibility();
  const indicatorBottomOffset = resolveMessageStreamIndicatorBottomOffset({ bottomCenterClearanceOffset: 0 });
  const jumpToBottom = () => {
    if (accessRefused) return;
    entryScroll.current.settled = true;
    const element = scrollRef.current;
    if (!element) return;
    jumpingToBottomRef.current = true;
    resumeBottomFollow();
    setJumpTarget(null);
    quoteLocateGeneration.current += 1;
    setLocatingPersonalMention(false);
    prependAnchorRef.current = null;
    if (start !== null) reading.showLatest();
    else element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  };
  const interruptJumpToBottom = () => {
    mentionPositionLocked.current = false;
    entryScroll.current.settled = true;
    jumpingToBottomRef.current = false;
    const element = scrollRef.current;
    if (element && !inspectingProcessRef.current) stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX;
  };
  const [seenThrough, setSeenThrough] = useState<string | null>(null);
  const readOwner = useRef(getDataOwnerGeneration());
  const entryLocalReadRef = useRef<{ owner: ReturnType<typeof getDataOwnerGeneration>; at: number | null }>({
    owner: getDataOwnerGeneration(),
    at: getBotLastReadAt(botGroupReadKey(groupId)),
  });
  const unreadBoundaryRef = useRef<{
    owner: ReturnType<typeof getDataOwnerGeneration>;
    finalized: boolean;
    boundary: BotGroupUnreadBoundary | null;
  }>({ owner: getDataOwnerGeneration(), finalized: false, boundary: null });
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const attachmentScope = botGroupAttachmentScope(groupId);
  const attachmentState = useAttachments(attachmentScope, attachmentScope);
  const composerRef = useRef<BotGroupComposerHandle>(null);
  const { confirm } = useConfirmDialog();
  const localBots = useBotProfiles();
  const onDeleteMessage = useCallback(async (messageId: string) => {
    const owner = getDataOwnerGeneration();
    const accepted = await confirm({
      title: t('bots.groupChat.timeline.deleteMessageTitle'),
      description: t('bots.groupChat.timeline.deleteMessageHint'),
      confirmText: t('bots.groupChat.timeline.deleteMessage'),
      cancelText: t('bots.cancel'),
      confirmVariant: 'destructive',
    });
    if (!accepted || !isDataOwnerGenerationCurrent(owner)) return;
    try {
      const result = await window.electronAPI.maker.chatServer.manage({
        groupId,
        action: { type: 'deleteMessage', messageId },
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        toast.error(t(result.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.deleteMessageFailed'));
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.deleteMessageFailed'));
    }
  }, [confirm, groupId, t]);
  const onToggleLockTopic = useCallback(async (message: BotGroupMessageView) => {
    const owner = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.maker.chatServer.manage({
        groupId,
        action: { type: 'lockTopic', messageId: message.id, locked: !message.locked },
      });
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        toast.error(t(result.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.lockTopicFailed'));
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.lockTopicFailed'));
    }
  }, [groupId, t]);
  const [renameTarget, setRenameTarget] = useState<BotGroupMessageView | null>(null);
  const onRenameTopic = useCallback(async (message: BotGroupMessageView, title: string): Promise<boolean> => {
    const owner = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.maker.chatServer.manage({
        groupId,
        action: { type: 'renameTopic', messageId: message.id, title },
      });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (!result.ok) {
        toast.error(t(result.errorCode ? chatErrorKey(result.errorCode) : 'bots.groupChat.timeline.renameTopicFailed'));
        return false;
      }
      return true;
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('bots.groupChat.timeline.renameTopicFailed'));
      return false;
    }
  }, [groupId, t]);
  const [memberContextMenu, setMemberContextMenu] = useState<BotGroupMemberContextMenuState | null>(null);
  const closeMemberContextMenu = useCallback(() => setMemberContextMenu(null), []);
  const onMentionMember = useCallback((memberId: string) => {
    composerRef.current?.mentionMember(memberId);
  }, []);
  const onMemberContextMenu = useCallback((member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => {
    setMemberContextMenu({ member, x, y, origin });
  }, []);
  const canOpenMemberDirectChat = useCallback((member: BotGroupMemberView | null | undefined) => {
    if (!member || member.assistant || member.isOwned === false) return false;
    return localBots.some(bot => bot.id === member.botId && bot.status !== 'archived');
  }, [localBots]);
  const openMemberDirectChat = useCallback((member: BotGroupMemberView) => {
    const localBot = localBots.find(bot => bot.id === member.botId);
    if (localBot) {
      const { to, state } = botOpenRoute(localBot);
      if (state) navigate(to, { state });
      else navigate(to);
      return;
    }
    navigate(`/bots/${encodeURIComponent(member.botId)}`);
  }, [localBots, navigate]);
  const { quoteDraft, setQuoteDraft, acceptQuote } = useBotGroupQuoteDraft(attachmentScope);
  const [mentionListOpen, setMentionListOpen] = useState(false);
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const mentionJump = useRef<{ messageId: string; generation: number } | null>(null);
  const [unverifiedOriginals, setUnverifiedOriginals] = useState<ReadonlySet<string>>(NO_IDS);
  const loadingOlderRef = useRef<Promise<void> | null>(null);
  const locatingRef = useRef<symbol | null>(null);
  const quoteLocateGeneration = useRef(0);
  const readingRef = useRef<BotGroupUnreadWindow | null>(null);
  const readingHistoryRevisionRef = useRef<string | undefined>(undefined);
  const attachmentSeqRef = useRef(0);
  const bufferedAttachmentsRef = useRef(new Map<string, { attachment: BotGroupAttachment; seq: number }>());
  const messageUpdateSeqRef = useRef(0);
  const bufferedMessageUpdatesRef = useRef(new Map<string, { message: BotGroupMessageView; seq: number; historyRevision?: string }>());
  const recordBufferedMessageUpdates = useCallback((messages: readonly BotGroupMessageView[], revision: string | undefined) => {
    for (const message of messages) {
      bufferedMessageUpdatesRef.current.delete(message.id);
      bufferedMessageUpdatesRef.current.set(message.id, { message, seq: ++messageUpdateSeqRef.current, historyRevision: revision });
      if (bufferedMessageUpdatesRef.current.size > 256) {
        bufferedMessageUpdatesRef.current.delete(bufferedMessageUpdatesRef.current.keys().next().value!);
      }
    }
  }, []);
  const applyBufferedMessageUpdates = useCallback((messages: BotGroupMessageView[], sinceSeq: number, revision: string | undefined) => {
    if (bufferedMessageUpdatesRef.current.size === 0 || messages.length === 0) return messages;
    const newer = new Map<string, BotGroupMessageView>();
    for (const [id, entry] of bufferedMessageUpdatesRef.current) {
      if (entry.seq > sinceSeq && entry.historyRevision === revision) newer.set(id, entry.message);
    }
    return newer.size > 0 ? patchBotGroupExistingMessages(messages, newer) : messages;
  }, []);
  const applyBufferedAttachments = useCallback((messages: BotGroupMessageView[], sinceSeq: number) => {
    if (bufferedAttachmentsRef.current.size === 0 || messages.length === 0) return messages;
    const newer = new Map<string, BotGroupAttachment>();
    for (const [id, entry] of bufferedAttachmentsRef.current) {
      if (entry.seq > sinceSeq) newer.set(id, entry.attachment);
    }
    return newer.size > 0 ? patchBotGroupMessageAttachments(messages, newer) : messages;
  }, []);
  const applyBufferedAttachmentsToGroup = useCallback((detail: BotGroupDetail, sinceSeq: number): BotGroupDetail => {
    const nextMessages = applyBufferedAttachments(detail.messages, sinceSeq);
    const nextUpdates = detail.messageUpdates
      ? applyBufferedAttachments(detail.messageUpdates, sinceSeq)
      : detail.messageUpdates;
    if (nextMessages === detail.messages && nextUpdates === detail.messageUpdates) return detail;
    return {
      ...detail,
      messages: nextMessages,
      ...(nextUpdates !== undefined ? { messageUpdates: nextUpdates } : {}),
    };
  }, [applyBufferedAttachments]);

  const acceptHistoryPage = useCallback((page: BotGroupDetail, revision: string | undefined) => {
    const current = stateRef.current;
    if (current.kind !== 'ready' || current.group.historyRevision !== revision) return false;
    if (page.historyRevision && page.historyRevision !== revision) {
      resetHistoryRef.current();
      return false;
    }
    return true;
  }, []);

  useEffect(() => {
    let cancelled = false;
    const discardOutbox = () => {
      const shown = stateRef.current;
      discardBotGroupOutbox(groupId);
      if (shown.kind === 'ready' && shown.group.id !== groupId) discardBotGroupOutbox(shown.group.id);
    };
    let version = 0;
    let inFlight = false;
    let deltaVersion = 0;
    let queued: { sources: string[]; changed: string[] } | null = null;
    let hasTimeline = stateRef.current.kind === 'ready';
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let readAfter = 0;
    let haltedAuthCode: string | null = null;
    let authRecoveryEpoch = 0;
    const clearRetry = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    const retryRead = (owner: ReturnType<typeof getDataOwnerGeneration>, sources: string[], changed: string[], deadline?: number) => {
      if (!hasTimeline && !deadline) return;
      readAfter = deadline ?? 0;
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        if (readAfter > Date.now()) { retryRead(owner, sources, changed, readAfter); return; }
        readAfter = 0;
        load(sources, changed);
      }, deadline ? Math.min(2_147_483_647, Math.max(0, deadline - Date.now())) : TIMELINE_READ_RECOVERY_MS);
    };
    const run = async (additionalSources: string[], changedIds: string[]) => {
      clearRetry();
      inFlight = true;
      const current = ++version;
      const readDeltaVersion = deltaVersion;
      const readToken = beginBotGroupTimelineRead();
      const settleReactions = reactionReads.beginRead();
      const owner = getDataOwnerGeneration();
      const requestAuthRecovery = authRecoveryEpoch;
      const settleAuthFailure = (code: string) => {
        clearRetry();
        haltedAuthCode = null;
        if (!isRecoverableOnAuthStateChange(code)) return;
        if (authRecoveryEpoch !== requestAuthRecovery) load(additionalSources, changedIds);
        else haltedAuthCode = code;
      };
      const api = botGroupApi();
      const isCurrent = () => !cancelled && current === version && isDataOwnerGenerationCurrent(owner);
      const isApplicable = () => !cancelled && isDataOwnerGenerationCurrent(owner) && current <= version;
      const displayed = stateRef.current;
      let refused = false;
      let cachedDetail: BotGroupDetail | undefined;
      const refuseDetail = () => {
        if (direct || !isDataOwnerGenerationCurrent(owner)) return;
        refused = true;
        const shown = cancelled ? displayed : stateRef.current;
        const detail = shown.kind === 'ready' ? shown.group : cachedDetail;
        if (detail) refuseRead(refusedReadScope(owner, groupId, direct, detail.historyRevision));
      };
      try {
        if (!api || !groupId) {
          if (isApplicable()) setState({ kind: groupId ? 'error' : 'missing' });
          return;
        }
        const cacheDetail = beginBotGroupDetailRead(owner, groupId, direct);
        const readAttachmentSeq = attachmentSeqRef.current;
        const listedGroup = !direct
          ? getBotGroupListSnapshot().groups.find((item) => item.id === groupId)
          : undefined;
        const knownLocalGroup = listedGroup !== undefined && listedGroup.serverBacked !== true;
        if (!hasTimeline && reloadVersion === 0 && !knownLocalGroup) void preloadBotGroupDetail(groupId, direct).then(cached => {
          if (!cached || hasTimeline || !isCurrent()) return;
          hasTimeline = true;
          const cachedGroup = applyBufferedAttachmentsToGroup(cached, readAttachmentSeq);
          cachedDetail = cachedGroup;
          if (refused) refuseDetail();
          cacheDetail(cachedGroup);
          syncBotGroupSummaryFromDetail(cachedGroup, 'cache');
          setState({ kind: 'ready', group: cachedGroup, older: [], olderPlans: [], olderHasMore: cachedGroup.hasMoreBefore, readToken: 0 });
        }).catch(() => undefined);
        const shown = displayed.kind === 'ready' && displayed.readToken > 0 && displayed.group.id === groupId;
        const readingMessages = (readingRef.current?.getSnapshot().messages ?? [])
          .filter(message => !message.id.startsWith('execution-failure:'));
        const sourceMessageIds = [...new Set([
          ...(shown ? mergeBotGroupMessages(displayed.older, displayed.group.messages).map(message => message.id) : []),
          ...(shown ? readingMessages.map(message => message.id) : []),
          ...additionalSources,
        ])];
        const shownShares = shown ? botGroupShownShares([...displayed.older, ...readingMessages]) : [];
        const supportsServerThreadIndex = shown && displayed.group.supportsGroupThreadIndex === true;
        const includeHistoricalThreads = !direct && threadListOpenRef.current && !supportsServerThreadIndex;
        const result = sourceMessageIds.length || shownShares.length || includeHistoricalThreads
          ? await api.getBotGroup(groupId, {
              ...(direct ? { conversationKind: 'direct' as const } : {}),
              ...(includeHistoricalThreads ? { includeHistoricalThreads: true } : {}),
              ...(sourceMessageIds.length ? { sourceMessageIds } : {}),
              ...(shownShares.length ? { shownShares } : {}),
            })
          : await api.getBotGroup(groupId, direct ? { conversationKind: 'direct' } : undefined);
        if (!result.ok && REFUSED_READ_ERRORS.includes(result.errorCode)) refuseDetail();
        if (!isApplicable()) return;
        if (result.ok && readDeltaVersion !== deltaVersion) return;
        if (result.ok) {
          haltedAuthCode = null;
          hasTimeline = true;
          const nextGroup = applyBufferedAttachmentsToGroup(result.group, readAttachmentSeq);
          cacheDetail(nextGroup);
          syncBotGroupSummaryFromDetail(nextGroup);
          if (nextGroup.metadataRetryAt) retryRead(owner, additionalSources, changedIds, nextGroup.metadataRetryAt);
          readOwner.current = owner;
          settleReactions(nextGroup.messages);
          if (nextGroup.messageUpdates) settleReactions(nextGroup.messageUpdates);
          const shown = stateRef.current;
          setState((previous) => {
            if (previous.kind !== 'ready') {
              return { kind: 'ready', group: nextGroup, older: [], olderPlans: [], olderHasMore: nextGroup.hasMoreBefore, readToken };
            }
            const merged = mergeBotGroupLatestPage(previous, nextGroup);
            merged.older = applyBufferedAttachments(applyBotGroupThreadShareUpdates(merged.older, nextGroup), readAttachmentSeq);
            return { kind: 'ready', ...merged, readToken };
          });
          confirmRead(refusedReadScope(owner, groupId, direct, nextGroup.historyRevision), readToken);
          const refreshedUpdates = new Map<string, BotGroupMessageView>();
          for (const message of nextGroup.messages) refreshedUpdates.set(message.id, message);
          for (const message of nextGroup.messageUpdates ?? []) refreshedUpdates.set(message.id, message);
          if (refreshedUpdates.size > 0) recordBufferedMessageUpdates([...refreshedUpdates.values()], nextGroup.historyRevision);
          if (readingHistoryRevisionRef.current === nextGroup.historyRevision) {
            readingRef.current?.patchMessages(messages => applyBufferedAttachments(
              applyBotGroupThreadShareUpdates(
                refreshedUpdates.size > 0 ? patchBotGroupExistingMessages(messages, refreshedUpdates) : messages,
                nextGroup,
              ),
              readAttachmentSeq,
            ));
          }
          if (shown.kind === 'ready') {
            const quoted = quotedOlderOriginals([...shown.older, ...shown.group.messages], nextGroup.messages);
            const latestIds = new Set(nextGroup.messages.map((message) => message.id));
            const changed = shown.older.filter((message) => changedIds.includes(message.id)
              && !latestIds.has(message.id) && !quoted.some((target) => target.id === message.id));
            const targets = [...quoted, ...changed].sort((a, b) => b.sequence - a.sequence);
            if (targets.length > 0) void recheckOlderCopies(api, targets, nextGroup.historyRevision, isCurrent, settleAuthFailure);
          }
          if (displayed.kind === 'ready' && displayed.group.id === groupId && nextGroup.messages.length > 0) {
            const latestFrom = Math.min(...nextGroup.messages.map((message) => message.sequence));
            const settleAttachments = reactionReads.beginRead();
            const received = new Set<BotGroupMessageView>();
            const refreshed = await refreshPendingBotGroupAttachments(displayed.older, latestFrom, async (before) => {
              const pageSeq = attachmentSeqRef.current;
              const page = await api.getBotGroup(groupId, { ...(direct ? { conversationKind: 'direct' as const } : {}), beforeSequence: before });
              if (!isCurrent()) return null;
              if (!page.ok) {
                if (REFUSED_READ_ERRORS.includes(page.errorCode)) refuseDetail();
                if (isRecoverableOnAuthStateChange(page.errorCode)) settleAuthFailure(page.errorCode);
                return null;
              }
              if (!acceptHistoryPage(page.group, nextGroup.historyRevision)) return null;
              const patched = applyBufferedAttachments(page.group.messages, pageSeq);
              for (const message of patched) received.add(message);
              return patched;
            });
            if (refreshed && isCurrent()) {
              settleAttachments(refreshed.filter(message => received.has(message)));
              const fresh = new Map(refreshed.map((message) => [message.sequence, message]));
              setState((previous) => previous.kind === 'ready' && previous.group.id === groupId
                ? { ...previous, older: previous.older.map((message) => fresh.get(message.sequence) ?? message) }
                : previous);
            }
          }
        } else if (result.errorCode === 'NOT_FOUND' || result.errorCode === 'PERMISSION_DENIED') {
          haltedAuthCode = null;
          forgetBotGroupDetail(groupId);
          version += 1;
          hasTimeline = false;
          bufferedAttachmentsRef.current.clear();
          bufferedMessageUpdatesRef.current.clear();
          discardDraftTree(botGroupAttachmentScope(groupId));
          discardOutbox();
          setState({ kind: 'missing' });
        } else {
          setServerDetailFailed(true);
          setState((previous) => (previous.kind === 'ready' ? previous : { kind: 'error' }));
          if (TRANSIENT_READ_ERRORS.includes(result.errorCode)) {
            haltedAuthCode = null;
            retryRead(owner, additionalSources, changedIds, result.retryAt);
          } else if (isRecoverableOnAuthStateChange(result.errorCode)) {
            settleAuthFailure(result.errorCode);
          } else {
            haltedAuthCode = null;
          }
        }
      } catch (error) {
        if (isRefusedRead(error)) refuseDetail();
        if (isApplicable()) {
          setServerDetailFailed(true);
          setState((previous) => (previous.kind === 'ready' ? previous : { kind: 'error' }));
          const authCode = nonRetryableChatAuthErrorCode(error);
          if (!authCode) {
            haltedAuthCode = null;
            retryRead(owner, additionalSources, changedIds);
          } else {
            settleAuthFailure(authCode);
          }
        }
      } finally {
        inFlight = false;
        if (queued && !haltedAuthCode && !cancelled && isDataOwnerGenerationCurrent(owner)) load();
      }
    };
    const load = (additionalSources: string[] = [], changedIds: string[] = []) => {
      if (inFlight || readAfter > Date.now()) {
        queued = { sources: [...new Set([...(queued?.sources ?? []), ...additionalSources])],
          changed: [...new Set([...(queued?.changed ?? []), ...changedIds])] };
        if (!inFlight && retryTimer === undefined) retryRead(getDataOwnerGeneration(), [], [], readAfter);
        return;
      }
      readAfter = 0;
      const pending = queued;
      queued = null;
      void run([...(pending?.sources ?? []), ...additionalSources], [...(pending?.changed ?? []), ...changedIds]);
    };
    const recheckOlderCopies = async (
      api: NonNullable<ReturnType<typeof botGroupApi>>,
      targets: BotGroupMessageView[],
      historyRevision: string | undefined,
      isCurrent: () => boolean,
      settleAuthFailure: (code: string) => void,
    ) => {
      const owner = getDataOwnerGeneration();
      const refuseRecheck = (code: string | undefined) => {
        if (direct || !isDataOwnerGenerationCurrent(owner)) return;
        refuseRead(refusedReadScope(owner, groupId, direct, historyRevision));
        if (code !== undefined && isRecoverableOnAuthStateChange(code) && isCurrent()) settleAuthFailure(code);
      };
      setUnverifiedOriginals((previous) => new Set([...previous, ...targets.map((target) => target.id)]));
      let remaining = targets;
      for (let page = 0; remaining.length > 0 && page < targets.length; page += 1) {
        let messages: BotGroupMessageView[] | null = null;
        try {
          const pageSeq = attachmentSeqRef.current;
          const settlePage = reactionReads.beginRead();
          const read = await api.getBotGroup(groupId, { ...(direct ? { conversationKind: 'direct' as const } : {}), beforeSequence: remaining[0]!.sequence + 1 });
          if (!read.ok && REFUSED_READ_ERRORS.includes(read.errorCode)) refuseRecheck(read.errorCode);
          messages = read.ok && isCurrent() && acceptHistoryPage(read.group, historyRevision)
            ? applyBufferedAttachments(read.group.messages, pageSeq) : null;
          if (messages) settlePage(messages);
        } catch (error) {
          if (isRefusedRead(error)) refuseRecheck(nonRetryableChatAuthErrorCode(error));
          messages = null;
        }
        if (!isCurrent() || !messages) return;
        const fresh = new Map(messages.map((message) => [message.id, message]));
        const oldest = messages.reduce((min, message) => Math.min(min, message.sequence), Number.POSITIVE_INFINITY);
        const covered = remaining.filter((target) => fresh.has(target.id) || target.sequence >= oldest);
        setState((previous) => previous.kind === 'ready'
          ? { ...previous, older: previous.older.map((message) => fresh.get(message.id) ?? message) }
          : previous);
        setUnverifiedOriginals((previous) => {
          const next = new Set(previous);
          for (const target of covered) if (fresh.has(target.id)) next.delete(target.id);
          return next;
        });
        remaining = remaining.filter((target) => !covered.includes(target));
        if (covered.length === 0) return;
      }
    };
    loadRef.current = (additionalSources, changedIds) => load(additionalSources, changedIds);
    resetHistoryRef.current = () => {
      forgetBotGroupDetail(groupId);
      cancelled = true;
      queued = null;
      clearRetry();
      bufferedAttachmentsRef.current.clear();
      prependAnchorRef.current = null;
      stateRef.current = { kind: 'loading' };
      setState(stateRef.current);
      setReloadVersion(value => value + 1);
    };
    load();
    const unsubscribe =
      botGroupApi()?.onBotGroupChanged?.((payload, ownerStamp) => {
        if (cancelled || !isDataOwnerPushCurrent(ownerStamp) || payload.groupId !== groupId) return;
        if (payload.change === 'deleted' || (payload.change === 'list' && payload.listState?.hidden)) {
          cancelled = true;
          queued = null;
          clearRetry();
          bufferedAttachmentsRef.current.clear();
          bufferedMessageUpdatesRef.current.clear();
          discardDraftTree(botGroupAttachmentScope(groupId));
          discardOutbox();
          setState({ kind: 'missing' });
          if (payload.change === 'list') navigate('/bots');
          return;
        }
        if (payload.change === 'attachments') {
          if (payload.attachments?.length) {
            const updates = new Map<string, BotGroupAttachment>();
            for (const item of payload.attachments) {
              updates.set(item.id, item);
              bufferedAttachmentsRef.current.delete(item.id);
              bufferedAttachmentsRef.current.set(item.id, { attachment: item, seq: ++attachmentSeqRef.current });
              if (bufferedAttachmentsRef.current.size > 256) {
                bufferedAttachmentsRef.current.delete(bufferedAttachmentsRef.current.keys().next().value!);
              }
            }
            setState((previous) => {
              if (previous.kind !== 'ready') return previous;
              const nextMessages = patchBotGroupMessageAttachments(previous.group.messages, updates);
              const nextOlder = patchBotGroupMessageAttachments(previous.older, updates);
              if (nextMessages === previous.group.messages && nextOlder === previous.older) return previous;
              return {
                ...previous,
                group: nextMessages === previous.group.messages
                  ? previous.group
                  : { ...previous.group, messages: nextMessages },
                older: nextOlder,
              };
            });
            readingRef.current?.patchMessages((messages) => patchBotGroupMessageAttachments(messages, updates));
          }
          return;
        }
        const shown = stateRef.current;
        if (payload.messages?.length && payload.historyRevision && shown.kind === 'ready'
          && shown.group.historyRevision === payload.historyRevision) {
          deltaVersion++;
          const incoming = payload.messages.filter(message => !message.threadRootId && message.kind !== 'plan');
          const updates = new Map(incoming.map(message => [message.id, message]));
          if (incoming.length > 0) {
            recordBufferedMessageUpdates(incoming, payload.historyRevision);
            if (readingHistoryRevisionRef.current === payload.historyRevision) {
              readingRef.current?.patchMessages((messages) => patchBotGroupExistingMessages(messages, updates));
            }
          }
          setState(previous => {
            if (previous.kind !== 'ready' || previous.group.historyRevision !== payload.historyRevision) return previous;
            const floor = previous.group.hasMoreBefore
              ? (previous.group.pageOldestSequence ?? previous.group.messages[0]?.sequence)
              : undefined;
            const existingLatestIds = new Set(previous.group.messages.map(message => message.id));
            const latestIncoming = incoming.filter(message =>
              floor === undefined || message.sequence >= floor || existingLatestIds.has(message.id),
            );
            const nextMessages = latestIncoming.length
              ? mergeBotGroupMessages(previous.group.messages, latestIncoming)
              : previous.group.messages;
            const nextOlder = updates.size > 0
              ? patchBotGroupExistingMessages(previous.older, updates)
              : previous.older;
            if (nextMessages === previous.group.messages && nextOlder === previous.older) return previous;
            return {
              ...previous,
              latestPageCeiling: previous.latestPageCeiling ?? previous.group.pageNewestSequence
                ?? previous.group.messages.reduce((max, message) => Math.max(max, message.sequence), Number.NEGATIVE_INFINITY),
              group: nextMessages === previous.group.messages
                ? previous.group
                : { ...previous.group, messages: nextMessages },
              older: nextOlder,
            };
          });
        }
        load();
      }) ?? (() => {});
    const unsubscribeAuth = window.electronAPI?.onAuthStateChange?.((authState) => {
      if (cancelled) return;
      if (!isSameOwnerAuthenticatedState(authState, getDataOwnerGeneration())) return;
      if (isRecoverableOnAuthStateChange(haltedAuthCode)) {
        haltedAuthCode = null;
        authRecoveryEpoch += 1;
        load();
      } else {
        authRecoveryEpoch += 1;
      }
    }) ?? (() => {});
    return () => {
      cancelled = true;
      queued = null;
      clearRetry();
      bufferedAttachmentsRef.current.clear();
      bufferedMessageUpdatesRef.current.clear();
      version += 1;
      loadRef.current = () => {};
      resetHistoryRef.current = () => {};
      unsubscribe();
      unsubscribeAuth();
    };
  }, [groupId, reloadVersion, navigate, acceptHistoryPage, reactionReads, applyBufferedAttachments, applyBufferedAttachmentsToGroup, recordBufferedMessageUpdates]);

  const staleSharesKey = state.kind === 'ready' && staleBotGroupShares(state.older, state.group.threadShareVersion).length
    ? JSON.stringify([state.group.threadShareVersion, staleBotGroupShares(state.older, state.group.threadShareVersion).map(message => message.id)]) : '';
  useEffect(() => {
    if (staleSharesKey) loadRef.current();
  }, [staleSharesKey]);

  const group = state.kind === 'ready' ? state.group : null;
  const confirmed = state.kind === 'ready' && state.readToken > 0;
  const publishDetail = useContext(BotGroupRouteDetailContext);
  useLayoutEffect(() => {
    if (!direct && group) publishDetail?.({ group, confirmed });
    return () => publishDetail?.(null);
  }, [direct, group, confirmed, publishDetail]);
  const headerGroup = group ?? listed;
  const rawMembers = headerGroup?.members;
  const membersKey = useMemo(() => JSON.stringify(rawMembers ?? []), [rawMembers]);
  const members = useStableByKey(rawMembers ?? [], membersKey);
  const memberById = useMemo(() => new Map(members.map((member) => [member.botId, member])), [members]);
  const displayName = useCallback((member: BotGroupMemberView) => botGroupMemberDisplayName(member), []);
  const avatarById = useMemo(() => new Map(members.map((member) => [member.botId, {
    name: botGroupMemberDisplayName(member), avatar: member.avatar ?? null, avatarUrl: member.avatarUrl, avatarColor: member.avatarColor ?? null,
  }])), [members]);
  const allLabel = t('bots.groupChat.mention.all');
  const allBotsLabel = t('bots.groupChat.mention.allBots');
  const mentionLabels = useMemo(
    () => [allLabel, allBotsLabel, ...BOT_GROUP_BOT_BROADCAST_LABELS, ...members.flatMap((member) => [member.name, botGroupMemberDisplayName(member), member.nickname || member.displayName || member.name, ...chatGroupOwnedCompanionLabels(member)])],
    [allLabel, allBotsLabel, members],
  );

  const tailMessages = useMemo(
    () => (state.kind === 'ready' ? mergeBotGroupMessages(state.older, state.group.messages) : []),
    [state],
  );
  const owner = getDataOwnerGeneration();
  const historyRevision = group?.historyRevision;
  const reading = useMemo(() => new BotGroupUnreadWindow(), [groupId, historyRevision, owner]);
  readingRef.current = reading;
  readingHistoryRevisionRef.current = historyRevision;
  const page = useSyncExternalStore(reading.subscribe, reading.getSnapshot);
  const verified = state.kind === 'ready' && state.readToken > 0;
  const tailFloor = state.kind !== 'ready' ? undefined
    : !state.olderHasMore && !state.group.hasMoreBefore ? null
    : state.older.length > 0 ? (state.olderBeforeSequence ?? state.older[0]?.sequence)
    : state.group.pageOldestSequence;
  const savedPosition = useMemo(() => direct || notificationTarget ? undefined : groupReadingPosition(owner, groupId, historyRevision),
    [direct, notificationTarget, owner, groupId, historyRevision]);
  const start = direct || notificationTarget ? null
    : reading.start(group, group?.readSequence, verified, tailFloor, savedPosition?.sequence);
  const separate = start !== null && !reading.reachesTail(tailMessages, tailFloor);
  const refusalScope = refusedReadScope(owner, groupId, direct, historyRevision);
  const accessRefused = useSyncExternalStore(subscribeRefusedReads, () => refusedReads.has(refusalScope));
  const fetchForward = useCallback(async (afterSequence: string) => {
      const startedAt = beginBotGroupTimelineRead();
      const readAttachmentSeq = attachmentSeqRef.current;
      const readMessageSeq = messageUpdateSeqRef.current;
      const result = await botGroupApi()?.getBotGroup(groupId, { afterSequence, limit: GROUP_READING_PAGE_SIZE }).catch((error: unknown) => {
        if (isDataOwnerGenerationCurrent(owner) && isRefusedRead(error)) refuseRead(refusalScope);
        throw error;
      });
      if (result && isDataOwnerGenerationCurrent(owner)) {
        if (!result.ok && REFUSED_READ_ERRORS.includes(result.errorCode)) refuseRead(refusalScope);
        else if (result.ok && result.group.historyRevision === historyRevision) confirmRead(refusalScope, startedAt);
      }
      if (result?.ok && result.group.forwardCursor === undefined) {
        reading.showLatest();
        return { messages: [], plans: [], next: null };
      }
      if (!result?.ok || result.group.forwardCursor === undefined || result.group.historyRevision !== historyRevision
        || !isDataOwnerGenerationCurrent(owner)) {
        throw new UnreadPageError(result?.ok === false ? result.errorCode : 'STALE_HISTORY',
          result?.ok ? result.group : undefined);
      }
      const patched = applyBufferedAttachments(
        applyBufferedMessageUpdates(result.group.messages, readMessageSeq, historyRevision),
        readAttachmentSeq,
      );
      return {
        messages: patched,
        plans: result.group.plans,
        executionFailures: result.group.executionFailures,
        next: result.group.forwardCursor,
      };
  }, [groupId, historyRevision, owner, reading, refusalScope, applyBufferedAttachments, applyBufferedMessageUpdates]);
  const [tailFallback, setTailFallback] = useState<{ reading: BotGroupUnreadWindow; allowed: boolean } | null>(null);
  const reloadedHistoryRef = useRef<string | null>(null);
  const loadForward = useCallback(() => {
    if (start === null) return;
    if (!verified) {
      reading.prefetch(start, fetchForward);
      return;
    }
    void reading.load(start, async (after) => {
      try {
        const next = await fetchForward(after);
        if (readingRef.current === reading) reloadedHistoryRef.current = null;
        return next;
      } catch (error) {
        if (readingRef.current === reading && isDataOwnerGenerationCurrent(owner)) {
          const code = error instanceof UnreadPageError ? error.code : nonRetryableChatAuthErrorCode(error);
          const transient = code !== undefined ? TRANSIENT_READ_ERRORS.includes(code)
            : isHostReadTimeout(error);
          setTailFallback(previous => ({ reading, allowed: isRefusedRead(error)
            || transient && (previous?.reading !== reading || previous.allowed) }));
          if (code === 'NOT_FOUND' || code === 'PERMISSION_DENIED') loadRef.current();
          else if (error instanceof UnreadPageError && error.group && reloadedHistoryRef.current !== groupId) {
            reloadedHistoryRef.current = groupId;
            acceptHistoryPage(error.group, historyRevision);
          }
        }
        throw error;
      }
    });
  }, [groupId, historyRevision, owner, reading, start, verified, fetchForward, acceptHistoryPage]);
  const retryForward = () => {
    reloadedHistoryRef.current = null;
    if (accessRefused && (start === null || !verified || page.loaded && page.next === null)) loadRef.current();
    else loadForward();
  };
  const showTail = separate && page.failed && !page.loaded && tailFallback?.reading === reading && tailFallback.allowed;
  useEffect(() => {
    if (separate && !page.failed && !page.messages.length) loadForward();
  }, [separate, page, loadForward]);
  const realMessages = useMemo(() => accessRefused ? [] : showTail ? tailMessages : separate ? page.messages
    : start !== null ? mergeReadingMessages(page.messages, tailMessages) : tailMessages,
  [accessRefused, showTail, separate, page.messages, start, tailMessages]);
  const selfActorId = useMemo(
    () => members.find(member => member.isSelf === true)?.actorId ?? members.find(member => member.isSelf === true)?.botId,
    [members],
  );
  const failuresBySource = useMemo(() => {
    const combined = mergeBotGroupReadingFailures(
      tailMessages,
      state.kind === 'ready' ? state.group.executionFailures : undefined,
      page.executionFailures,
    );
    return groupOwnBotGroupMessageFailures(realMessages, combined, members, selfActorId);
  }, [state, tailMessages, page.executionFailures, realMessages, members, selfActorId]);
  const sharedReplies = useMemo(() => collectBotGroupSharedReplies(realMessages), [realMessages]);
  const outboxGroupId = group?.id ?? groupId;
  const outbox = useBotGroupOutbox(outboxGroupId);
  useLayoutEffect(() => {
    if (state.kind === 'ready') noteBotGroupTimeline(outboxGroupId, mergeBotGroupMessages(state.older, state.group.messages), state.readToken);
  }, [outboxGroupId, state, outbox]);
  const { pending, localAttachments, replacements } = useMemo(
    () => projectBotGroupOutbox(outbox, realMessages, getBotGroupOutboxClaims(outboxGroupId), getBotGroupOutboxPreviews(outboxGroupId)),
    [outboxGroupId, realMessages, outbox],
  );
  const blockedIds = useMemo(() => outbox.length > 1 ? getBotGroupOutboxBlockedIds(outboxGroupId) : NO_IDS, [outboxGroupId, outbox]);
  const adoptedKeysRef = useRef(new Map<string, string>());
  for (const [messageId, clientId] of replacements) adoptedKeysRef.current.set(messageId, pendingBotGroupMessageId(clientId));
  const pendingShareEntries = useMemo(() => pendingShares.filter(item => {
    if (!isDataOwnerGenerationCurrent(item.owner) || state.kind !== 'ready' || item.revision !== state.group.historyRevision) return false;
    const real = realMessages.find(message => message.id === item.receiptId || (message.isSelf !== false && message.authorKind === 'user'
      && message.threadShare?.status === 'available' && message.threadShare.messageId === item.sourceId));
    if (real) adoptedKeysRef.current.set(real.id, item.row.id);
    return !real;
  }), [pendingShares, realMessages, state]);
  useEffect(() => {
    const active = new Set(pendingShareEntries);
    const retired = new Set(pendingShares.filter(item => !active.has(item)));
    if (retired.size) setPendingShares(previous => previous.filter(item => !retired.has(item)));
  }, [pendingShareEntries, pendingShares]);
  const showLocalRows = !separate && !accessRefused;
  const rows = useStableRows(useMemo<BotGroupTimelineMessage[]>(
    () => [...interleaveBotGroupOutbox(realMessages, showLocalRows ? pending : []).map((row) => {
      if (row.entry) {
        const entry = row.entry;
        return { ...pendingBotGroupMessage({
          clientId: entry.input.clientId, text: entry.input.text, pluginCard: entry.input.pluginCard, mentions: entry.input.mentions,
          attachments: [...entry.attachments], quote: entry.quote ?? null,
          createdAt: entry.createdAt, afterSequence: entry.after,
          messageId: entry.status === 'sent' ? entry.messageId : undefined,
        }), outbox: entry, ...(blockedIds.has(entry.input.clientId) ? { outboxBlocked: true as const } : {}) };
      }
      const local = localAttachments.get(row.message.id);
      return local && row.message.isSelf !== false && !row.message.deleted
        ? { ...row.message, attachments: mergeBotGroupLocalAttachments(row.message.attachments, local) }
        : row.message;
    }), ...(showLocalRows ? pendingShareEntries.map(item => item.row) : [])],
    [realMessages, pending, blockedIds, localAttachments, pendingShareEntries, showLocalRows],
  ));
  const unreadReceipts = pending.flatMap((entry) => entry.status === 'sent' && entry.messageId ? [entry.messageId] : []).join(',');
  useEffect(() => { if (unreadReceipts) loadRef.current(); }, [unreadReceipts]);
  const messageByIdRef = useRef(new Map<string, BotGroupMessageView>());
  messageByIdRef.current = new Map(realMessages.map((message) => [message.id, message]));
  const lastRealSequence = realMessages[realMessages.length - 1]?.sequence ?? 0;
  const enterAfterRef = useRef<number | null>(null);
  if (enterAfterRef.current === null && state.kind === 'ready') enterAfterRef.current = lastRealSequence;

  const quoteSources = useMemo(
    () => (unverifiedOriginals.size > 0 ? realMessages.filter((message) => !unverifiedOriginals.has(message.id)) : realMessages),
    [realMessages, unverifiedOriginals],
  );
  const quoteSourceMap = useMemo(
    () => new Map(quoteSources.map((message) => [message.id, message])),
    [quoteSources],
  );
  const quoteDisplayCache = useRef(new Map<string, { key: string; display: BotGroupQuoteDisplay }>());
  const quoteDisplays = useMemo(() => {
    const next = new Map<string, { key: string; display: BotGroupQuoteDisplay }>();
    for (const message of rows) {
      if (!message.quote) continue;
      const display = resolveBotGroupQuote(message.quote, quoteSourceMap);
      const key = JSON.stringify(display);
      const cached = quoteDisplayCache.current.get(message.id);
      next.set(message.id, cached && cached.key === key ? cached : { key, display });
    }
    quoteDisplayCache.current = next;
    return next;
  }, [rows, quoteSourceMap]);

  const latestIncomingAt = useMemo(() => realMessages.reduce((latest, message) =>
    (message.kind === 'message' || message.kind === 'plan') && (message.authorKind === 'bot' || message.isSelf === false)
      ? Math.max(latest, message.createdAt) : latest, 0), [realMessages]);
  const latestIncomingRef = useRef(latestIncomingAt);
  latestIncomingRef.current = latestIncomingAt;
  const latestSequence = tailMessages.reduce((latest, message) => {
    const position = message.serverSequence ?? String(message.sequence);
    return BigInt(position) > BigInt(latest) ? position : latest;
  }, '0');
  const latestSequenceRef = useRef(latestSequence);
  latestSequenceRef.current = latestSequence;
  useEffect(() => {
    if (state.kind === 'ready') setSeenThrough(previous => previous ?? latestSequence);
  }, [state.kind, latestSequence]);
  const newMessageCount = botGroupNewMessageCount(realMessages, seenThrough);
  const currentReadOwner = getDataOwnerGeneration();
  if (!isDataOwnerGenerationCurrent(entryLocalReadRef.current.owner)) {
    entryLocalReadRef.current = { owner: currentReadOwner, at: getBotLastReadAt(botGroupReadKey(groupId)) };
  }
  if (!isDataOwnerGenerationCurrent(unreadBoundaryRef.current.owner)) {
    unreadBoundaryRef.current = { owner: currentReadOwner, finalized: false, boundary: null };
  }
  const awaitingServerBoundary = !direct && state.kind === 'ready' && !!state.group.serverBacked && state.readToken === 0;
  const waitingForServerRead = awaitingServerBoundary && !serverDetailFailed;
  if (!direct && state.kind === 'ready' && !awaitingServerBoundary && !unreadBoundaryRef.current.finalized) {
    const throughSequence = BigInt(latestSequence);
    const candidate: BotGroupUnreadBoundary | null = state.group.readSequence !== undefined
      ? { kind: 'sequence', sequence: state.group.readSequence, throughSequence }
      : !state.group.serverBacked && entryLocalReadRef.current.at !== null
        ? { kind: 'time', at: entryLocalReadRef.current.at, throughSequence }
        : null;
    if (state.readToken > 0 || hasUnreadBotGroupMessages(realMessages, candidate)) {
      unreadBoundaryRef.current = { owner: currentReadOwner, finalized: true, boundary: candidate };
    }
  }
  const cachedReadSequence = awaitingServerBoundary ? state.group.readSequence : undefined;
  const unreadBoundary = unreadBoundaryRef.current.boundary;
  const canLoadEarlier = start !== null && !showTail
    ? reading.before !== null : state.kind === 'ready' && timelineHasMoreBefore(state);
  const firstSequence = realMessages[0]?.serverSequence ?? realMessages[0]?.sequence;
  const firstUnreadId = useMemo(() => {
    const boundary = cachedReadSequence === undefined ? unreadBoundary
      : { kind: 'sequence' as const, sequence: cachedReadSequence, throughSequence: BigInt(latestSequence) };
    const fromBoundary = !showTail && boundary?.kind === 'sequence' && start === boundary.sequence;
    let earlierRead = fromBoundary && start !== '0';
    if (savedPosition && canLoadEarlier && !fromBoundary && firstSequence !== undefined
      && boundary?.kind === 'sequence' && /^\d+$/.test(boundary.sequence)) {
      const read = BigInt(boundary.sequence);
      const first = BigInt(firstSequence);
      if (first > read + 1n) return null;
      earlierRead = first === read + 1n && read > 0n;
    }
    return findFirstUnreadBotGroupMessageId(rows, boundary, undefined, earlierRead);
  }, [rows, unreadBoundary, cachedReadSequence, latestSequence, start, savedPosition, canLoadEarlier, firstSequence, showTail]);
  const messageNavigationVisible = !sharing && !accessRefused && (separate || !nearBottom && (newMessageCount > 0 || jumpDown.visible));
  const readRequest = useRef<{ groupId: string; messageId: string } | null>(null);
  const readMessages = useRef(realMessages); readMessages.current = realMessages;
  const acknowledge = useCallback(() => {
    if (separate || accessRefused || waitingForServerRead || !isDataOwnerGenerationCurrent(readOwner.current) || !stickToBottomRef.current || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    const element = scrollRef.current;
    if (!element || element.scrollHeight - element.scrollTop - element.clientHeight >= STICK_TO_BOTTOM_PX) return;
    setSeenThrough(latestSequenceRef.current);
    const at = latestIncomingRef.current;
    if (at > 0) markBotRead(botGroupReadKey(groupId), at);
    const current = stateRef.current;
    if (!direct && current.kind === 'ready') {
      acknowledgeVisibleGroupTaskResults(current.group, readMessages.current, element);
    }
    const latest = latestBotGroupMainReadMessage(readMessages.current);
    const previous = readRequest.current;
    if (current.kind === 'ready' && current.group.serverUnread && latest
      && (previous?.groupId !== groupId || previous.messageId !== latest.id)) {
      const next = { groupId, messageId: latest.id };
      readRequest.current = next;
      const optimisticSeq = latest.serverSequence
        ?? (Number.isSafeInteger(latest.sequence) && latest.sequence > 0 ? String(latest.sequence) : undefined);
      const settleOptimistic = optimisticSeq ? applyOptimisticBotGroupMainRead?.(groupId, optimisticSeq) : undefined;
      void window.electronAPI.maker.chatServer.manage({ groupId, action: { type: 'read', messageId: latest.id,
        ...(latest.serverSequence ? { readSeq: latest.serverSequence } : {}), ...(direct ? { conversationKind: 'direct' as const } : {}) } })
        .then(result => {
          settleOptimistic?.(result.ok);
          if (!result.ok && readRequest.current === next) readRequest.current = null;
        })
        .catch(() => {
          settleOptimistic?.(false);
          if (readRequest.current === next) readRequest.current = null;
        });
    }
  }, [groupId, direct, waitingForServerRead, separate, accessRefused]);
  const lastAcknowledgeRef = useRef(0);
  const acknowledgeTimerRef = useRef<number | null>(null);
  const acknowledgeSoon = useCallback(() => {
    const now = Date.now();
    if (now - lastAcknowledgeRef.current >= ACKNOWLEDGE_THROTTLE_MS) {
      lastAcknowledgeRef.current = now;
      acknowledge();
      return;
    }
    if (acknowledgeTimerRef.current !== null) return;
    acknowledgeTimerRef.current = window.setTimeout(() => {
      acknowledgeTimerRef.current = null;
      lastAcknowledgeRef.current = Date.now();
      acknowledge();
    }, ACKNOWLEDGE_THROTTLE_MS);
  }, [acknowledge]);
  useEffect(() => () => { if (acknowledgeTimerRef.current !== null) window.clearTimeout(acknowledgeTimerRef.current); }, []);
  useEffect(() => {
    const frame = requestAnimationFrame(acknowledge);
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('focus', acknowledge); document.removeEventListener('visibilitychange', acknowledge); };
  }, [acknowledge, latestIncomingAt, latestSequence]);

  const plans = useMemo(
    () => (state.kind === 'ready' ? mergeBotGroupPlans([...page.plans, ...state.olderPlans], state.group.plans) : []),
    [state, page.plans],
  );

  const openSettings = useCallback(() => {
    if (direct) return;
    const search = new URLSearchParams(location.search);
    search.set(BOT_GROUP_SETTINGS_PARAM, '1');
    navigate(`${location.pathname}?${search.toString()}`);
  }, [direct, location.pathname, location.search, navigate]);

  const separator = t('bots.groupChat.memberSeparator');
  const rightSidebarHost = useRightSidebarHost();
  const rightSidebarCollapsed = useRightSidebarCollapsed(rightSidebarHost);
  const useNativeSidebar = Boolean(rightSidebarHost && focused && !direct);
  const nativeSidebarSessionId =
    useNativeSidebar &&
    (state.kind === 'ready' || state.kind === 'loading') &&
    headerGroup?.serverBacked
      ? botGroupSidebarSessionId(headerGroup.id)
      : null;
  useLayoutEffect(() => {
    if (!rightSidebarHost || !nativeSidebarSessionId) return;
    rightSidebarHost.setAvailable(true);
    rightSidebarHost.setSessionId(nativeSidebarSessionId);
    rightSidebarHost.setWorkdir('', null, null);
    return () => {
      rightSidebarHost.setAvailable(false);
      rightSidebarHost.setSessionId(null);
      rightSidebarHost.setWorkdir('', null, undefined);
    };
  }, [rightSidebarHost, nativeSidebarSessionId]);
  const nativeSidebarBucket = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        nativeSidebarSessionId
          ? subscribeSidebarTabs((changedId) => {
              if (changedId === nativeSidebarSessionId) listener();
            })
          : () => {},
      [nativeSidebarSessionId],
    ),
    () => (nativeSidebarSessionId ? getSidebarTabBucket(nativeSidebarSessionId) : null),
    () => null,
  );
  const visibleTabId = useRightSidebarVisibleTabId(rightSidebarHost, nativeSidebarSessionId);
  const nativePanelId = rightSidebarCollapsed ? null
    : (visibleTabId === undefined ? nativeSidebarBucket?.activeTabId : visibleTabId) ?? null;
  const nativeActiveTab = nativeSidebarBucket?.tabs.find(tab => tab.id === nativePanelId);
  const nativeOpenThreadRootId =
    nativeActiveTab?.kind === 'group-thread'
      ? hydrateGroupThreadTabState(nativeActiveTab.state).rootId || null
      : null;
  const nativeThreadListActive = nativeActiveTab?.kind === 'group-thread-list';
  const [threadRootId, setThreadRootId] = useState<string | null>(null);
  const threadRootIdRef = useRef(threadRootId);
  threadRootIdRef.current = threadRootId;
  const [threadListOpen, setThreadListOpen] = useState(false);
  threadListOpenRef.current = threadListOpen;
  const [threadListFilter, setThreadListFilter] = useState<BotGroupThreadFilter>('mine');
  const [threadOpenedFromList, setThreadOpenedFromList] = useState(false);
  const threadPanelKey = threadRootId ?? (threadListOpen ? '__list__' : null);
  const effectiveThreadRootId = useNativeSidebar ? nativeOpenThreadRootId : threadRootId;
  const effectiveThreadListOpen = useNativeSidebar ? nativeThreadListActive : threadListOpen;
  const effectiveThreadPanelKey = useNativeSidebar
    ? nativeOpenThreadRootId ?? (nativeThreadListActive ? '__list__' : null)
    : threadPanelKey;
  const [threadFocus, setThreadFocus] = useState<{ messageId: string; nonce: number; personalMention?: boolean } | null>(null);
  const threadOpenerRef = useRef<HTMLElement | null>(null);
  const threadLayoutRef = useRef<HTMLDivElement>(null);
  const threadHeaderRef = useRef<HTMLDivElement>(null);
  const threadCloseAnimationRef = useRef<Animation | null>(null);
  const threadOpenAnimationRef = useRef<Animation | null>(null);
  const cancelThreadOpening = useCallback(() => threadOpenAnimationRef.current?.cancel(), []);
  const threadResize = useThreadPanelResize(threadLayoutRef, threadPanelKey, cancelThreadOpening);
  const threadWasOpenRef = useRef(false);
  useLayoutEffect(() => {
    const opening = !!threadPanelKey && !threadWasOpenRef.current;
    threadWasOpenRef.current = !!threadPanelKey;
    if (!opening) return;
    const panel = threadLayoutRef.current?.querySelector('aside');
    const animation = panel && animateThreadPanel(panel, 'open');
    if (!animation) return;
    threadOpenAnimationRef.current = animation;
    void animation.finished.then(() => animation.cancel(), () => {});
    return () => animation.cancel();
  }, [threadPanelKey, threadResize.width]);
  const closeThread = useCallback(() => {
    if (threadCloseAnimationRef.current) return;
    const panel = threadLayoutRef.current?.querySelector('aside');
    const animation = panel && animateThreadPanel(panel, 'close');
    threadOpenAnimationRef.current?.cancel();
    threadOpenerRef.current?.focus();
    if (!panel || !animation) {
      setThreadRootId(null);
      setThreadListOpen(false);
      setThreadOpenedFromList(false);
      return;
    }
    panel.inert = true;
    threadCloseAnimationRef.current = animation;
    void animation.finished.then(() => {
      if (threadCloseAnimationRef.current !== animation) return;
      threadCloseAnimationRef.current = null;
      setThreadRootId(null);
      setThreadListOpen(false);
      setThreadOpenedFromList(false);
    }, () => {});
  }, []);
  const refuseThreadEntry = useCallback(() => {
    if (accessRefused) toast.info(t('bots.groupChat.quote.unavailable'));
    return accessRefused;
  }, [accessRefused, t]);
  const openThreadList = useCallback((filter?: BotGroupThreadFilter) => {
    if (refuseThreadEntry()) return;
    const nativeGroupId = groupIdFromBotGroupSidebarSessionId(nativeSidebarSessionId);
    if (nativeGroupId) {
      void settleUserSidebarOpen(openGroupThreadListTab({ groupId: nativeGroupId, filter }));
      return;
    }
    if (threadCloseAnimationRef.current) {
      threadCloseAnimationRef.current.cancel();
      threadCloseAnimationRef.current = null;
      const panel = threadLayoutRef.current?.querySelector('aside');
      if (panel) panel.inert = false;
    }
    if (!threadRootIdRef.current && !threadListOpen) {
      threadOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (filter) setThreadListFilter(filter);
    setThreadRootId(null);
    setThreadOpenedFromList(false);
    setThreadListOpen(true);
  }, [nativeSidebarSessionId, refuseThreadEntry, threadListOpen]);
  const toggleThreadList = useCallback(() => {
    const nativeGroupId = groupIdFromBotGroupSidebarSessionId(nativeSidebarSessionId);
    if (nativeGroupId && rightSidebarHost) {
      if (!nativeThreadListActive && refuseThreadEntry()) return;
      void settleUserSidebarOpen(toggleGroupThreadListTab(nativeGroupId, rightSidebarHost.isCollapsed()));
      return;
    }
    if (threadListOpen && !threadRootIdRef.current) closeThread();
    else openThreadList();
  }, [closeThread, nativeSidebarSessionId, nativeThreadListActive, openThreadList, refuseThreadEntry, rightSidebarHost, threadListOpen]);
  const backToThreadList = useCallback(() => {
    if (accessRefused) {
      closeThread();
      return;
    }
    setThreadRootId(null);
    setThreadOpenedFromList(false);
    setThreadListOpen(true);
  }, [accessRefused, closeThread]);
  const threadListPageCacheRef = useRef<Map<string, ServerThreadListPageCache>>(new Map());
  const threadListHydratedGroupRef = useRef<string | null>(null);
  useEffect(() => {
    if (!threadListOpen || !group?.serverBacked || direct || group.supportsGroupThreadIndex) {
      threadListHydratedGroupRef.current = null;
      return;
    }
    if (group.threadsReady || group.threadsSyncing) {
      if (group.threadsReady) threadListHydratedGroupRef.current = null;
      return;
    }
    if (threadListHydratedGroupRef.current === group.id) return;
    threadListHydratedGroupRef.current = group.id;
    loadRef.current();
  }, [direct, group?.id, group?.serverBacked, group?.supportsGroupThreadIndex, group?.threadsReady, group?.threadsSyncing, threadListOpen]);
  useLayoutEffect(() => () => {
    threadCloseAnimationRef.current?.cancel();
    threadCloseAnimationRef.current = null;
  }, [threadPanelKey]);
  const revealMainMessage = useCallback((messageId: string) => {
    const scroller = scrollRef.current;
    const target = findThreadMessageElement(contentRef.current, messageId);
    if (!scroller || !target) return false;
    jumpingToBottomRef.current = false;
    stickToBottomRef.current = false;
    return locateGroupMessage(scroller, target, { align: 'center', isFollowing: () => stickToBottomRef.current || jumpingToBottomRef.current });
  }, []);
  useEffect(() => {
    if (!useNativeSidebar || !groupId) return;
    return subscribeBotGroupTimelineReveal(groupId, (messageId) => {
      if (revealMainMessage(messageId)) return true;
      void actionsRef.current.locateQuoted({ messageId, sequence: null });
      return true;
    });
  }, [groupId, revealMainMessage, useNativeSidebar]);
  useEffect(() => {
    if (!focused || !group?.serverBacked || !threadPanelKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.target !== document.body && !threadLayoutRef.current?.contains(event.target as Node) && !threadHeaderRef.current?.contains(event.target as Node)) return;
      if (document.querySelector('[data-text-lightbox-overlay], [data-mermaid-lightbox-overlay]')) return;
      if (shareSelectionStore.isActive(shareScope) || (threadRootId && shareSelectionStore.isActive(`${shareScope}:thread:${threadRootId}`))) return;
      event.stopPropagation();
      if (threadRootId && threadOpenedFromList) backToThreadList();
      else closeThread();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [focused, group?.serverBacked, threadPanelKey, threadRootId, threadOpenedFromList, backToThreadList, closeThread, shareScope]);
  useEffect(() => {
    if (!focused || !group?.serverBacked || direct) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const mod = /Mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!mod || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 't') return;
      if (document.querySelector('[role="dialog"], [data-text-lightbox-overlay], [data-mermaid-lightbox-overlay]')) return;
      event.preventDefault();
      event.stopPropagation();
      toggleThreadList();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [focused, group?.serverBacked, direct, toggleThreadList]);

  const settingsLabel = t('bots.groupChat.settings.open');
  const mainHeaderSpeakers = headerGroup?.round?.speakers.filter(speaker => speaker.threadRootId === null || (!speaker.sourceMessageId && !speaker.threadRootId));
  const headerStatus = headerGroup ? botGroupHeaderStatus(mainHeaderSpeakers ? { ...headerGroup,
    speakingBotIds: mainHeaderSpeakers.map(speaker => speaker.botId),
    round: { ...headerGroup.round!, speakers: mainHeaderSpeakers },
  } : headerGroup, displayName, t) : null;
  const mentionHistory = useGroupMentionHistory(groupId);
  const showInviteMenu = !!headerGroup?.serverBacked && !direct && !headerGroup.dissolvedAt && !headerGroup.archived;
  const onOpenThread = useCallback((messageId: string, focusMessageId?: string, personalMention = false) => {
    if (refuseThreadEntry()) return;
    if (useNativeSidebar && stateRef.current.kind === 'ready' && stateRef.current.group.serverBacked) {
      const currentGroup = stateRef.current.group;
      const rootMsg =
        currentGroup.messages.find((message) => message.id === messageId) ??
        stateRef.current.older.find((message) => message.id === messageId);
      const summary = currentGroup.threads?.find((thread) => thread.rootId === messageId);
      const title = formatGroupThreadTabTitle({
        root: rootMsg,
        summary,
        members: currentGroup.members,
        t,
      });
      void settleUserSidebarOpen(openGroupThreadTab({
        groupId: currentGroup.id,
        rootId: messageId,
        focusMessageId,
        ...(personalMention ? { focusPersonalMention: true } : {}),
        title,
      }));
      return;
    }
    threadOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (threadCloseAnimationRef.current) {
      threadCloseAnimationRef.current.cancel();
      threadCloseAnimationRef.current = null;
      const panel = threadLayoutRef.current?.querySelector('aside');
      if (panel) panel.inert = false;
      if (messageId === threadRootIdRef.current) {
        focusBotGroupComposer(panel);
      }
    }
    setThreadListOpen(false);
    setThreadOpenedFromList(false);
    setThreadRootId(messageId);
    setThreadFocus(focusMessageId ? { messageId: focusMessageId, nonce: ++threadFocusNonce.current, personalMention } : null);
  }, [t, refuseThreadEntry, useNativeSidebar]);
  const locateMention = useCallback((entry: GroupMaskMention) => {
    const generation = ++quoteLocateGeneration.current;
    setLocatingPersonalMention(false);
    if (mentionJump.current) setJumpTarget(null);
    if (entry.threadRootId) {
      onOpenThread(entry.threadRootId, entry.messageId, true);
    } else {
      setThreadFocus(previous => previous?.personalMention ? null : previous);
      const sequence = Number(entry.sequence);
      void actionsRef.current.locateQuoted(
        { messageId: entry.messageId, sequence: Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null },
        { generation },
      );
    }
  }, [onOpenThread]);
  const threadsLabel = t('bots.groupChat.server.thread.openIndex');
  const hasUnreadThreads = !accessRefused && hasActionableGroupThreads(group?.threads, effectiveThreadRootId);
  const actionsInContent = !direct && window.electronAPI?.platform === 'win32';
  const { header, contentActions } = useMemo(() => {
    if (!headerGroup) return { header: null, contentActions: null };
    const shown = direct ? members.filter(member => !member.isSelf) : members;
    const showMemberNames = direct || window.electronAPI?.platform !== 'win32';
    const names = showMemberNames
      ? botGroupMemberNames(shown.map((member) => ({ name: botGroupMemberDisplayName(member) })), separator)
      : undefined;
    const summary = direct ? names : t('bots.groupChat.memberCount', { count: members.length });
    const actions = (
      <div className="ml-auto flex shrink-0 items-center gap-0.5 text-[hsl(var(--titlebar-icon))]">
        {showInviteMenu &&
          <ChatGroupInviteMenu key={headerGroup.id} group={{
            id: headerGroup.id, members, canInvite: headerGroup.canInvite,
            canInviteBots: headerGroup.canInviteBots, supportsJoinControl: headerGroup.supportsJoinControl,
            joinScope: headerGroup.joinScope, joinVerification: headerGroup.joinVerification,
          }}
            variant="icon" consumeAutoOpen={canAutoOpenInviteMenu ? consumeInviteMenuRequest : undefined} />}
        {(headerGroup.supportsPersonalMentionHistory || mentionHistory) && !direct && (
          <GroupMentionHistoryButton
            key={`mentions-${headerGroup.id}`}
            mentions={mentionHistory?.unreadMentions}
            open={mentionListOpen}
            onOpenChange={setMentionListOpen}
            onLocate={locateMention}
            onMarkAllRead={mentionHistory?.markMentionsRead}
            saving={mentionHistory?.saving}
            retryRead={mentionHistory?.retryRead}
          />
        )}
        {headerGroup.serverBacked && !direct && (
          <ChromeIconButton
            tooltip={threadsLabel}
            data-testid="bot-group-threads-button"
            onClick={toggleThreadList}
            aria-label={threadsLabel}
            aria-pressed={!!effectiveThreadPanelKey}
            className={cn(
              'shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              effectiveThreadPanelKey && '[--button-face-bg:var(--surface-chip)] text-[var(--text-primary)]',
            )}
            style={WINDOW_NO_DRAG_STYLE}
          >
            <MessagesSquare size={15} aria-hidden />
            {hasUnreadThreads && !effectiveThreadListOpen ? (
              <span
                data-testid="bot-group-threads-unread-dot"
                aria-hidden
                className="absolute right-1 top-1 size-1.5 rounded-full bg-[var(--bot-unread-bg)]"
              />
            ) : null}
          </ChromeIconButton>
        )}
        {!direct &&
          <ChromeIconButton
            tooltip={settingsLabel}
            onClick={openSettings}
            onMouseEnter={preloadBotGroupSettingsDrawer}
            onFocus={preloadBotGroupSettingsDrawer}
            aria-label={settingsLabel}
            className="shrink-0 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <Settings2 size={15} aria-hidden />
          </ChromeIconButton>
        }
      </div>
    );
    const header = (
      <div ref={threadHeaderRef} data-testid="bot-group-content-header" className="[container-type:inline-size] flex h-full w-full min-w-0 items-center gap-2 pr-2">
        <button
          type="button"
          onClick={direct ? undefined : openSettings}
          onMouseEnter={direct ? undefined : preloadBotGroupSettingsDrawer}
          onFocus={direct ? undefined : preloadBotGroupSettingsDrawer}
          disabled={direct}
          title={names}
          className="flex min-w-0 items-center gap-2 rounded-xl px-2 py-1 text-left hover:bg-[var(--surface-hover)]"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <BotGroupAvatarStack members={shown} group={direct ? undefined : headerGroup} className="[@container(max-width:239px)]:hidden" />
          <span className="flex min-w-0 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate text-13 font-medium leading-5 text-[var(--text-primary)]">{headerGroup.name}</span>
              {!direct && headerGroup.external === true ? <BotGroupExternalBadge /> : null}
            </span>
            {headerStatus
              ? <BotGroupHeaderStatusText text={headerStatus} className="text-11 leading-4" />
              : <span data-testid="bot-group-header-summary" className="min-w-0 truncate text-11 leading-4 tabular-nums text-[var(--text-tertiary)]">{summary}</span>}
          </span>
        </button>
        {!actionsInContent && actions}
      </div>
    );
    return { header, contentActions: actionsInContent ? actions : null };
  }, [actionsInContent, direct, headerGroup?.name, headerGroup?.avatarUrl, headerGroup?.external, headerGroup?.id, headerGroup?.serverBacked, headerGroup?.canInvite, headerGroup?.canInviteBots, headerGroup?.supportsJoinControl, headerGroup?.joinScope, headerGroup?.joinVerification, headerGroup?.supportsPersonalMentionHistory, showInviteMenu, canAutoOpenInviteMenu, consumeInviteMenuRequest, members, headerStatus, openSettings, separator, settingsLabel, threadsLabel, toggleThreadList, mentionHistory, mentionListOpen, locateMention, effectiveThreadPanelKey, hasUnreadThreads, effectiveThreadListOpen, t]);
  useRegisterContentHeader(header);

  const running = group?.round.status === 'running';
  useLayoutEffect(() => {
    if (state.kind !== 'loading' && (!group || sharing || group.archived || group.dissolvedAt)) onPetChange(null);
  }, [state.kind, group, sharing, onPetChange]);
  const speakingKey = running && group ? group.round.speakers.map((speaker) => (speaker.executionId ?? `${speaker.botId}:${speaker.activity}`)).join(',') : '';
  const lastRowKey = rows[rows.length - 1]?.id ?? '';
  const firstRealSequence = realMessages[0]?.sequence ?? 0;

  useLayoutEffect(() => { viewportRef.current?.connect(); });

  useLayoutEffect(() => {
    const element = scrollRef.current;
    const anchor = prependAnchorRef.current;
    if (!element || !anchor) return;
    prependAnchorRef.current = null;
    element.scrollTop = anchor.top + (element.scrollHeight - anchor.height);
  }, [firstRealSequence]);
  useLayoutEffect(() => () => {
    const current = stateRef.current;
    const element = scrollRef.current;
    if (direct || !element || current.kind !== 'ready' || !entryScroll.current.settled || !isDataOwnerGenerationCurrent(owner)) return;
    saveGroupReadingPosition(owner, current.group, readMessages.current, element, stickToBottomRef.current);
  }, [direct, owner]);

  const entryBoundaryReady = unreadBoundaryRef.current.finalized;
  const resumeId = !entryScroll.current.settled && savedPosition ? savedPosition.messageId : undefined;
  const initialAnchor = resumeId ?? firstUnreadId;
  const { pinToBottom } = processScroll;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || prependAnchorRef.current) return;
    const entry = entryScroll.current;
    if (!entry.settled && !notificationTarget && !direct) {
      const divider = unreadDividerRef.current;
      const target = resumeId && [...(itemsRef.current?.querySelectorAll<HTMLElement>('[data-bot-group-message-id]') ?? [])]
        .find(row => row.dataset.botGroupMessageId === resumeId);
      const anchor = target || (firstUnreadId !== entry.messageId ? divider : null);
      if (anchor) {
        const bounds = anchor.getBoundingClientRect();
        const offset = target && savedPosition && savedPosition.offset > -bounds.height ? savedPosition.offset : 0;
        element.scrollTop += bounds.top - element.getBoundingClientRect().top - offset;
        stickToBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
      } else if (!divider && entry.messageId) {
        stickToBottomRef.current = true;
      }
      entry.messageId = target ? resumeId : firstUnreadId;
      entry.settled = entryBoundaryReady && (!separate || page.loaded);
    }
    if (separate) stickToBottomRef.current = false;
    if (stickToBottomRef.current) pinToBottom(element);
    setNearBottom(element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX);
  }, [lastRowKey, speakingKey, rows.length, firstUnreadId, resumeId, savedPosition, entryBoundaryReady, notificationTarget, direct, separate, page.loaded, start, pinToBottom]);

  const ready = state.kind === 'ready';
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!ready || !scroller || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!separate && stickToBottomRef.current && !prependAnchorRef.current) pinToBottom(scroller);
      setNearBottom(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < STICK_TO_BOTTOM_PX);
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [ready, separate, pinToBottom]);

  const refuseEarlierPage = (readOwner: ReturnType<typeof getDataOwnerGeneration>, revision: string | undefined) => {
    if (!direct && isDataOwnerGenerationCurrent(readOwner)) refuseRead(refusedReadScope(readOwner, groupId, direct, revision));
  };
  const loadReadingHistory = () => reading.loadBefore(async before => {
    const beforeSequence = Number(before);
    const readAttachmentSeq = attachmentSeqRef.current;
    const readMessageSeq = messageUpdateSeqRef.current;
    const result = await botGroupApi()?.getBotGroup(groupId, { beforeSequence, limit: GROUP_READING_PAGE_SIZE }).catch((error: unknown) => {
      if (isRefusedRead(error)) refuseEarlierPage(owner, historyRevision);
      throw error;
    });
    if (result?.ok === false && REFUSED_READ_ERRORS.includes(result.errorCode)) refuseEarlierPage(owner, historyRevision);
    if (!result?.ok || !isDataOwnerGenerationCurrent(owner) || !acceptHistoryPage(result.group, historyRevision)) throw new Error('STALE_HISTORY');
    const { messages, plans, executionFailures, hasMoreBefore, pageOldestSequence } = result.group;
    const oldest = pageOldestSequence ?? messages[0]?.sequence;
    const element = scrollRef.current;
    if (element && !reading.dismissed && messages.length) prependAnchorRef.current = { height: element.scrollHeight, top: element.scrollTop };
    const patched = applyBufferedAttachments(
      applyBufferedMessageUpdates(messages, readMessageSeq, historyRevision),
      readAttachmentSeq,
    );
    return { messages: patched, plans, executionFailures, next: hasMoreBefore && oldest ? String(oldest) : null };
  }).catch(() => toast.error(t('bots.groupChat.timeline.loadEarlierFailed')));

  const loadOlder = async (beforeSequence?: number, rereadOnly = false, isCurrent = () => true): Promise<{ messages: BotGroupMessageView[]; nextBefore: number | null } | null> => {
    const base = stateRef.current;
    if (base.kind !== 'ready' || loadingOlderRef.current) return null;
    const loaded = mergeBotGroupMessages(base.older, base.group.messages);
    const historyBefore = base.olderBeforeSequence !== undefined ? base.olderBeforeSequence
      : base.older.length ? loaded[0]?.sequence : base.group.pageOldestSequence ?? loaded[0]?.sequence;
    const before = beforeSequence ?? historyBefore;
    const anchorId = loaded[0]?.id;
    const api = botGroupApi();
    if (!before || !api) return null;
    const owner = getDataOwnerGeneration();
    const settled = Promise.withResolvers<void>();
    loadingOlderRef.current = settled.promise;
    setLoadingOlder(true);
    try {
      const settlePage = reactionReads.beginRead();
      const sourceMessageIds = loaded.map(message => message.id);
      const readAttachmentSeq = attachmentSeqRef.current;
      const result = await api.getBotGroup(groupId, { ...(direct ? { conversationKind: 'direct' as const } : {}), beforeSequence: before, sourceMessageIds });
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      if (!result.ok) {
        if (REFUSED_READ_ERRORS.includes(result.errorCode)) refuseEarlierPage(owner, base.group.historyRevision);
        if (isCurrent()) toast.error(t('bots.groupChat.timeline.loadEarlierFailed'));
        return null;
      }
      const nextGroup = applyBufferedAttachmentsToGroup(result.group, readAttachmentSeq);
      if (!acceptHistoryPage(nextGroup, base.group.historyRevision)) return null;
      const oldest = nextGroup.pageOldestSequence ?? Math.min(...nextGroup.messages.map(message => message.sequence));
      const nextBefore = nextGroup.hasMoreBefore && oldest && oldest < before ? oldest : null;
      const stillLoaded = (timeline: GroupViewState) => timeline.kind === 'ready'
        && timeline.group.historyRevision === base.group.historyRevision
        && (!anchorId || timeline.group.messages.some(message => message.id === anchorId) || timeline.older.some(message => message.id === anchorId));
      if (!stillLoaded(stateRef.current)) return null;
      const element = scrollRef.current;
      const current = stateRef.current;
      const shownFirst = current.kind === 'ready' ? mergeBotGroupMessages(current.older, current.group.messages)[0]?.sequence : undefined;
      const prepends = nextGroup.messages.some((message) => shownFirst === undefined || message.sequence < shownFirst);
      if (element && prepends) prependAnchorRef.current = { height: element.scrollHeight, top: element.scrollTop };
      const newerRefresh = current.kind === 'ready' && current.group !== base.group;
      if (!newerRefresh) {
        settlePage(nextGroup.messages);
        if (nextGroup.messageUpdates) settlePage(nextGroup.messageUpdates);
      }
      setState((previous) => {
        if (previous.kind !== 'ready' || !stillLoaded(previous)) return previous;
        const executionFailures = previous.group === base.group
          ? nextGroup.executionFailures ?? previous.group.executionFailures
          : previous.group.executionFailures;
        const updates = new Map(previous.group === base.group ? nextGroup.messageUpdates?.map(message => [message.id, message]) : []);
        const applyUpdates = (messages: BotGroupMessageView[]) => updates.size
          ? messages.map(message => updates.get(message.id) ?? message) : messages;
        const older = previous.group === base.group
          ? mergeBotGroupMessages(previous.older, nextGroup.messages)
          : mergeBotGroupMessages(nextGroup.messages, previous.older);
        return {
          ...previous,
          group: { ...previous.group, messages: applyUpdates(previous.group.messages), executionFailures },
          older: applyUpdates(older),
          olderPlans: mergeBotGroupPlans(nextGroup.plans, previous.olderPlans),
          ...(!rereadOnly
            ? { olderHasMore: nextBefore !== null, olderBeforeSequence: nextBefore } : {}),
        };
      });
      if (newerRefresh) loadRef.current(nextGroup.messages.map(message => message.id));
      return { messages: nextGroup.messages, nextBefore };
    } catch (error) {
      if (isRefusedRead(error)) refuseEarlierPage(owner, base.group.historyRevision);
      if (isCurrent()) toast.error(t('bots.groupChat.timeline.loadEarlierFailed'));
      return null;
    } finally {
      loadingOlderRef.current = null;
      setLoadingOlder(false);
      settled.resolve();
    }
  };

  const locateQuoted = async (
    quote: Pick<BotGroupQuoteView, 'messageId' | 'sequence'>,
    personalMention?: { generation: number },
  ): Promise<boolean> => {
    if (accessRefused) {
      toast.info(t('bots.groupChat.quote.unavailable'));
      return false;
    }
    entryScroll.current.settled = true;
    if (!personalMention && locatingRef.current) return false;
    const generation = personalMention?.generation ?? quoteLocateGeneration.current;
    const isCurrent = () => generation === quoteLocateGeneration.current;
    const find = (list: readonly BotGroupMessageView[]) => list.find(message => message.id === quote.messageId && !message.threadRootId);
    const settle = (original: BotGroupMessageView | undefined): boolean => {
      if (!isCurrent()) return false;
      if (original && !original.deleted) {
        mentionJump.current = personalMention ? { messageId: original.id, ...personalMention } : null;
        setJumpTarget(original.id);
        return true;
      }
      toast.info(t(original ? 'bots.groupChat.quote.deleted' : 'bots.groupChat.quote.unavailable'));
      return false;
    };
    let base = stateRef.current;
    if (base.kind !== 'ready') return false;
    if (separate) {
      const original = find(page.messages);
      if (original) return settle(original);
      reading.showLatest();
    }
    const latest = find(base.group.messages);
    if (latest) return settle(latest);
    const request = Symbol();
    locatingRef.current = request;
    if (personalMention) setLocatingPersonalMention(true);
    try {
      while (personalMention && isCurrent() && loadingOlderRef.current) await loadingOlderRef.current;
      if (!isCurrent()) return false;
      base = stateRef.current;
      if (base.kind !== 'ready') return false;
      const nowLoaded = find(base.group.messages);
      if (nowLoaded) return settle(nowLoaded);
      const paged = find(base.older);
      if (paged) {
        const read = await loadOlder(paged.sequence + 1, true, isCurrent);
        if (!read || !isCurrent()) return false;
        const original = find(read.messages);
        if (original) setUnverifiedOriginals((previous) => {
          if (!previous.has(original.id)) return previous;
          const next = new Set(previous);
          next.delete(original.id);
          return next;
        });
        return settle(original);
      }
      let hasMore = timelineHasMoreBefore(base);
      let before: number | undefined;
      for (let page = 0; hasMore && (personalMention || page < QUOTE_LOCATE_MAX_PAGES); page += 1) {
        const read = await loadOlder(before, false, isCurrent);
        if (!read || !isCurrent()) return false;
        const original = find(read.messages);
        if (original) return settle(original);
        hasMore = read.nextBefore !== null && (before === undefined || read.nextBefore < before)
          && (quote.sequence === null || read.nextBefore > quote.sequence);
        before = read.nextBefore ?? undefined;
      }
      return settle(undefined);
    } finally {
      if (locatingRef.current === request) {
        locatingRef.current = null;
        if (personalMention) setLocatingPersonalMention(false);
      }
    }
  };

  useEffect(() => {
    if (!jumpTarget) return;
    const target = [...(contentRef.current?.querySelectorAll<HTMLElement>('[data-bot-group-message-id]') ?? [])]
      .find(element => element.dataset.botGroupMessageId === jumpTarget);
    const scroller = scrollRef.current;
    if (!target || !scroller) return;
    setJumpTarget(null);
    jumpingToBottomRef.current = false;
    stickToBottomRef.current = false;
    const request = mentionJump.current;
    const personalMention = request?.messageId === jumpTarget;
    mentionJump.current = null;
    if (personalMention && request.generation !== quoteLocateGeneration.current) return;
    mentionPositionLocked.current = personalMention;
    if (!locateGroupMessage(scroller, target, {
      align: personalMention ? 'nearest' : 'center', isFollowing: () => stickToBottomRef.current || jumpingToBottomRef.current,
    })) {
      mentionPositionLocked.current = false;
      return;
    }
    if (!personalMention) {
      viewportRef.current?.reconcileViewport(target.closest<HTMLElement>('[data-render-item-key]') ?? undefined);
      target.focus({ preventScroll: true });
    }
    setHighlightId(jumpTarget);
  }, [jumpTarget, rows]);
  useEffect(() => {
    if (!highlightId) return;
    const timer = window.setTimeout(() => setHighlightId(null), QUOTE_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [highlightId]);

  const continueRound = async () => {
    const api = botGroupApi();
    if (!api || continuing) return;
    setContinuing(true);
    resumeBottomFollow();
    try {
      const result = await api.continueBotGroupRound(groupId);
      if (!result.ok) toast.error(t('bots.groupChat.timeline.continueFailed'));
      else loadRef.current();
    } catch {
      toast.error(t('bots.groupChat.timeline.continueFailed'));
    } finally {
      setContinuing(false);
    }
  };

  const stopRound = async (scope?: 'all') => {
    const api = botGroupApi();
    if (!api || stopping) return;
    setStopping(true);
    try {
      const result = await (scope ? api.stopBotGroupRound(groupId, scope) : api.stopBotGroupRound(groupId));
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.composer.stopFailed')));
    } catch {
      toast.error(t('bots.groupChat.composer.stopFailed'));
    } finally {
      setStopping(false);
    }
  };

  const runPlanAction = async (action: BotGroupPlanAction, planId: string) => {
    if (planPendingRef.current) return;
    planPendingRef.current = true;
    setPlanPending({ planId, action });
    resumeBottomFollow();
    try {
      const result = await runBotGroupPlanAction(action, { groupId, planId });
      if (!result) return;
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, PLAN_ACTION_FAILED[action])));
      loadRef.current();
    } catch {
      toast.error(t(PLAN_ACTION_FAILED[action]));
    } finally {
      planPendingRef.current = false;
      setPlanPending(null);
    }
  };

  const editPlanStep = async (
    planId: string,
    step: BotGroupPlanStepView,
    action: 'reassign' | 'remove' | 'skip',
    botId?: string,
  ) => {
    if (planPendingRef.current) return;
    planPendingRef.current = true;
    setPlanPending({ planId, action: 'edit' });
    try {
      const result = await editBotGroupPlanStep({
        groupId,
        planId,
        position: step.position,
        action,
        ...(action === 'skip' ? { executionId: step.executionId } : {}),
        ...(botId ? { botId } : {}),
      });
      if (!result) return;
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.plan.editFailed')));
      loadRef.current();
    } catch {
      toast.error(t('bots.groupChat.plan.editFailed'));
    } finally {
      planPendingRef.current = false;
      setPlanPending(null);
    }
  };

  const setAutoContinue = async (on: boolean) => {
    try {
      const result = await setBotGroupAutoContinue(groupId, on);
      if (!result) return;
      if (!result.ok) toast.error(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.settings.autoContinueSaveFailed')));
      loadRef.current();
    } catch {
      toast.error(t('bots.groupChat.settings.autoContinueSaveFailed'));
    }
  };

  const actionsRef = useRef({ locateQuoted, continueRound, runPlanAction, editPlanStep, setAutoContinue });
  actionsRef.current = { locateQuoted, continueRound, runPlanAction, editPlanStep, setAutoContinue };
  const onLocateQuote = useCallback((quote: BotGroupQuoteView) => void actionsRef.current.locateQuoted(quote), []);
  const onContinue = useCallback(() => void actionsRef.current.continueRound(), []);
  const onPlanAction = useCallback((action: 'start' | 'dismiss', planId: string) => void actionsRef.current.runPlanAction(action, planId), []);
  const onEditStep = useCallback((planId: string, step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string) =>
    void actionsRef.current.editPlanStep(planId, step, action, botId), []);
  const onPlanAutoContinue = useCallback((_planId: string, on: boolean) => void actionsRef.current.setAutoContinue(on), []);
  const onChanged = useCallback((messageId: string) => loadRef.current([], [messageId]), []);
  const onEditSaved = useCallback(() => {
    loadRef.current();
    refreshBotGroups();
  }, []);
  const {
    editingMessageId,
    startEdit: startEditMessage,
    editSession,
  } = useBotGroupMessageEdit({
    groupId: group?.id ?? groupId,
    scopeKey: group?.id ?? groupId,
    messages: realMessages,
    enabled: Boolean(group?.serverBacked && !direct),
    readOnly: Boolean(group?.archived || group?.dissolvedAt),
    sharing,
    speakers: group?.round.speakers,
    assistantDeviceWaits: group?.assistantDeviceWaits,
    hasOpenPlan: Boolean(group && openBotGroupPlan({ openPlan: group.openPlan, plans: group.plans })),
    onSaved: onEditSaved,
  });
  const onEdit = useCallback((messageId: string) => {
    const message = messageByIdRef.current.get(messageId);
    if (!message) return;
    startEditMessage(message);
  }, [startEditMessage]);
  const onQuote = useCallback((messageId: string) => {
    const message = messageByIdRef.current.get(messageId);
    if (!message) return;
    setQuoteDraft(botGroupQuoteFromMessage(message));
    composerRef.current?.mentionReplyAuthor(message.authorBotId);
  }, []);
  const openThreadFromList = useCallback((messageId: string, focusMessageId?: string) => {
    if (refuseThreadEntry()) return;
    setThreadListOpen(false);
    setThreadOpenedFromList(true);
    setThreadRootId(messageId);
    setThreadFocus(focusMessageId ? { messageId: focusMessageId, nonce: ++threadFocusNonce.current } : null);
  }, [refuseThreadEntry]);
  const locateThreadRoot = useCallback((rootId: string) => {
    void actionsRef.current.locateQuoted({ messageId: rootId, sequence: null });
  }, []);
  const onSending = () => {
    if (start !== null) reading.showLatest();
    resumeBottomFollow();
  };
  const sendRichAnswer = useCallback(async (text: string, sourceMessage?: Pick<BotGroupMessageView, 'authorKind' | 'authorBotId'>) => {
    const current = stateRef.current;
    if (current.kind !== 'ready' || current.group.archived || current.group.dissolvedAt
      || !isDataOwnerGenerationCurrent(readOwner.current)) return false;
    const input = { groupId: current.group.id, ...(direct ? { conversationKind: 'direct' as const } : {}),
      text, clientId: crypto.randomUUID(),
      mentions: botGroupRichAnswerMentions({ direct, assistantEnabled: current.group.assistantEnabled, authorKind: sourceMessage?.authorKind, authorBotId: sourceMessage?.authorBotId, members: current.group.members }) };
    await enqueueBotGroupSend({ input, signature: botGroupSendSignature(input, ''), draft: text,
      tracked: [], quote: null, files: [], attachmentScope: botGroupAttachmentScope(current.group.id) });
    resumeBottomFollow();
    return true;
  }, [direct, resumeBottomFollow]);
  const locateNotification = useRef(locateQuoted); locateNotification.current = locateQuoted;
  useEffect(() => {
    if (state.kind !== 'ready' || handledNotification.current === location.key) return;
    const navigated = previousNavigationKey.current !== location.key;
    previousNavigationKey.current = location.key;
    if (!notificationTarget) {
      if (navigated && !location.search) closeThread();
      handledNotification.current = null;
      return;
    }
    if (accessRefused) return;
    handledNotification.current = location.key;
    jumpingToBottomRef.current = false;
    stickToBottomRef.current = false;
    if (notificationTarget.threadRootId) onOpenThread(notificationTarget.threadRootId, notificationTarget.messageId);
    else void locateNotification.current({ messageId: notificationTarget.messageId, sequence: null });
  }, [state.kind, accessRefused, notificationTarget, location.key, location.search, onOpenThread, closeThread]);

  const planById = useMemo(() => new Map(plans.map((plan) => [plan.id, plan])), [plans]);
  const { messages: displayRows, joinedNamesByMessageId } = useMemo(
    () => collapseBotGroupMemberJoined(rows),
    [rows],
  );
  const [timelineDay, setTimelineDay] = useState(botTimelineDayStart);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refreshDay = () => {
      clearTimeout(timer);
      if (document.hidden) return;
      const now = Date.now();
      setTimelineDay(botTimelineDayStart(now));
      timer = setTimeout(refreshDay, botTimelineDayStart(now, 1) - now);
    };
    refreshDay();
    document.addEventListener('visibilitychange', refreshDay);
    window.addEventListener('focus', refreshDay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshDay);
      window.removeEventListener('focus', refreshDay);
    };
  }, []);
  const layout = useMemo(
    () => layoutBotGroupTimeline(displayRows, { unreadBoundaryId: firstUnreadId, now: timelineDay }),
    [displayRows, firstUnreadId, timelineDay],
  );
  const stepNumbers = useMemo(() => botGroupHandoffStepNumbers(realMessages, planById), [realMessages, planById]);
  const doneAtCache = useRef(new Map<string, { key: string; value: ReadonlyMap<number, number> }>());
  const planDoneAt = useMemo(() => {
    const byPlan = new Map<string, Map<number, number>>();
    for (const message of realMessages) {
      const number = stepNumbers.get(message.id);
      if (number === undefined || !message.planId) continue;
      const entry = byPlan.get(message.planId) ?? new Map<number, number>();
      entry.set(number, message.createdAt);
      byPlan.set(message.planId, entry);
    }
    const next = new Map<string, { key: string; value: ReadonlyMap<number, number> }>();
    for (const [planId, value] of byPlan) {
      const key = JSON.stringify([...value]);
      const cached = doneAtCache.current.get(planId);
      next.set(planId, cached && cached.key === key ? cached : { key, value });
    }
    doneAtCache.current = next;
    return next;
  }, [realMessages, stepNumbers]);

  const openPlan = group ? openBotGroupPlan({ openPlan: group.openPlan, plans }) : null;
  const runningStep = runningBotGroupPlanStep(openPlan);
  const workTargets = useBotGroupWorkTargets(group);
  const remoteDevices = useRemoteDevices();
  const allSpeakers = useMemo<BotGroupLiveSpeaker[]>(() => (group?.round.status === 'running'
    ? group.round.speakers.flatMap((speaker) => {
        const member = memberById.get(speaker.botId);
        const runsOn = speaker.executor;
        const deviceName = runsOn && !runsOn.here ? remoteDevices.find(device => device.deviceId === runsOn.deviceId)?.deviceName ?? '' : '';
        const target = (speaker.executionId ? workTargets.get(speaker.executionId) : undefined)
          ?? (runsOn && !runsOn.here && runsOn.sessionId ? { sessionId: runsOn.sessionId, deviceId: runsOn.deviceId, deviceName, botId: speaker.botId } : undefined);
        const displayName = member ? botGroupMemberDisplayName(member) : '';
        return member ? [{ ...speaker, isSelfRequested: speaker.isSelfRequested ?? (!group.serverBacked && !speaker.executionId), member, displayName, sessionId: speaker.sessionId || target?.sessionId || null, target,
          executor: runsOn ? { deviceName, ...(runsOn.here ? { here: true } : {}), ...(runsOn.model ? { model: runsOn.model } : {}) } : undefined }] : [];
      })
    : []), [group, memberById, workTargets, remoteDevices]);
  const speakers = useMemo(
    () => allSpeakers.filter(speaker => speaker.threadRootId === null || (!speaker.sourceMessageId && !speaker.threadRootId)),
    [allSpeakers],
  );
  const stoppableSpeakers = group
    ? allSpeakers.filter(speaker => canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId })) : [];
  const stopAccepted = stoppableSpeakers.length > 0
    && stoppableSpeakers.every(speaker => speaker.stopping || speaker.executionStatus === 'stopping');
  const mentionContext = useMemo<BotGroupMentionContextInput>(() => ({
    mode: 'group',
    messages: group?.messages ?? [],
    quoteMessageId: quoteDraft?.messageId ?? null,
    quoteAuthorName: quoteDraft?.authorName ?? null,
    activeSpeakerIds: speakers.map(speaker => speaker.member.botId),
    topicText: [group?.name, group?.topic].filter(Boolean).join(' '),
  }), [group?.messages, group?.name, group?.topic, quoteDraft?.authorName, quoteDraft?.messageId, speakers]);
  const liveEntries = interleaveBotGroupWork(displayRows.map(row => row.outbox?.messageId
    ? { ...row, serverMessageId: row.outbox.messageId } : row), !separate && !accessRefused && !sharing && !group?.archived && !group?.dissolvedAt ? speakers : []);
  const viewportEntries = liveEntries.map(entry => {
    if (entry.kind === 'work') return { key: `work:${entry.value.executionId ?? `${entry.value.member.botId}:${entry.value.activity}`}`, retain: true };
    const message = entry.value;
    return { key: adoptedKeysRef.current.get(message.id) ?? message.id,
      retain: !!message.pending || !!message.outbox || message.id === firstUnreadId || message.id === resumeId
        || message.id === jumpTarget || message.id === highlightId || message.id === effectiveThreadRootId || (!!message.planId && message.planId === openPlan?.id) };
  });
  const orderedSpeakers = liveEntries.flatMap(entry => entry.kind === 'work' && entry.value.activity !== 'planning' ? [entry.value] : []);
  const autoOpenSpeaker = botGroupAutoOpenSpeaker(speakers);
  const stopSpeaker = [...orderedSpeakers].reverse().find(speaker => group && canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId }));
  const stepSpeaker = runningStep
    ? speakers.find((speaker) => speaker.activity === 'step' && speaker.member.botId === runningStep.step.botId)
    : undefined;
  const stepLive = useAgentIslandActivity(stepSpeaker?.sessionId ?? '');
  const planRunningSince = runningStep ? stepLive?.startedAtMs ?? runningStep.plan.updatedAt : null;

  const topicMode = Boolean(group && !direct && group.chatMode === 'topic');
  const selfViewer = members.find(member => member.isSelf === true);
  const [handoff, setHandoff] = useState<HandoffSelection | null>(null);
  const handoffAttemptRef = useRef<{ signature: string; clientId: string; enqueueOperationId: string } | null>(null);
  const handoffActor = !direct && !topicMode && group?.serverBacked && !group.archived && !group.dissolvedAt
    && !sharing && !separate && !accessRefused && !waitingForServerRead ? group.selfActorId : undefined;
  const handoffs = useMemo(() => handoffActor ? handoffRows(realMessages, handoffActor) : null, [handoffActor, realMessages]);
  const canPostTopic = !topicMode || canPostNewBotGroupTopic({
    chatMode: group?.chatMode,
    topicPostPermission: group?.topicPostPermission,
    viewerRole: selfViewer?.role ?? null,
  });
  const canDropAttachments = state.kind === 'ready'
    && Boolean(group)
    && !sharing
    && !group?.archived
    && !group?.dissolvedAt
    && canPostTopic;
  const {
    dragOver,
    dropHandlers,
    dropRejections,
    dismissDropRejection,
    clearDropRejections,
  } = useGroupAttachmentDrop({
    scopeKey: attachmentScope,
    enabled: canDropAttachments,
    attachmentsCount: attachmentState.attachments.length,
    getAttachmentsCount: attachmentState.getAttachmentsCount,
    addFiles: attachmentState.addFiles,
    clearRejections: attachmentState.clearRejections,
  });

  const bindPet = useCallback((target: GroupPetTarget) => {
    onPetChange({ ...target, dropHandlers });
  }, [onPetChange, dropHandlers]);

  if (state.kind === 'loading') {
    return (
      <main className="flex h-full items-center justify-center bg-[var(--surface)]">
        <BotGroupTimelineLoading />
      </main>
    );
  }
  if (state.kind !== 'ready' || !group) {
    const failed = state.kind === 'error';
    return (
      <main className="flex h-full items-center justify-center bg-[var(--surface)] p-6">
        <section className="w-full max-w-md rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-5 text-center">
          <CircleAlert size={24} className="mx-auto text-[var(--text-danger)]" aria-hidden />
          <h1 className="mt-3 text-16 font-medium text-[var(--text-primary)]">
            {t(failed ? 'bots.groupChat.loadFailedTitle' : 'bots.groupChat.unavailableTitle')}
          </h1>
          <p className="mt-2 text-12 leading-5 text-[var(--text-secondary)]">
            {t(failed ? 'bots.groupChat.loadFailedDescription' : 'bots.groupChat.unavailableDescription')}
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button variant="secondary" size="lg" compact type="button" onClick={() => navigate('/bots')}>
              <ArrowLeft size={14} />
              {t('bots.backToBot')}
            </Button>
            {!failed && groupId && <RemoveChatFromListButton key={groupId} groupId={groupId} onRemoved={() => navigate('/bots')} />}
            {failed ? (
              <Button
                variant="cta"
                size="lg"
                compact
                type="button"
                onClick={() => {
                  setState({ kind: 'loading' });
                  setReloadVersion((value) => value + 1);
                }}
              >
                <RefreshCcw size={14} />
                {t('bots.retry')}
              </Button>
            ) : null}
          </div>
        </section>
      </main>
    );
  }

  const followUp = botGroupPlanFollowUp(openPlan);
  const onlySelfAndAssistant = showInviteMenu && members.some(member => member.isSelf)
    && members.every(member => member.isSelf || member.assistant === true);
  const emptyGroupHintKey = onlySelfAndAssistant
    ? group.assistantEnabled !== false && members.some(member => member.assistant === true)
      ? 'bots.groupChat.timeline.emptyDescriptionWithAssistant'
      : 'bots.groupChat.timeline.emptyDescriptionInvite'
    : 'bots.groupChat.timeline.emptyDescription';
  const continueId = continuableRoundEndId(realMessages, group.round);
  const pendingFor = (planId: string | null) =>
    planId && planPending?.planId === planId ? planPending.action : null;
  const timelineEntryModes = direct
    ? new Map<string, 'standard' | 'topic'>()
    : resolveBotGroupTimelineEntryModes(realMessages, {
        roomChatMode: group.chatMode,
        chatModeChangedSeq: group.chatModeChangedSeq,
      });
  const mainSlowmodeScope = resolveBotGroupSlowmodeScope({ chatMode: direct ? 'standard' : group.chatMode, threadRootId: null });
  const mainSlowmodeSeconds = direct ? 0 : activeBotGroupSlowmodeSeconds({
    supportsSlowmode: group.supportsSlowmode,
    chatMode: group.chatMode,
    threadRootId: null,
    slowmodeSeconds: group.slowmodeSeconds,
    topicPostSlowmodeSeconds: group.topicPostSlowmodeSeconds,
    viewerRole: selfViewer?.role ?? null,
    viewerActorKind: selfViewer?.actorKind ?? null,
  });
  const mainSelfLastSentAt = (() => {
    if (mainSlowmodeSeconds <= 0) return null;
    const expectedEntryMode = mainSlowmodeScope === 'topic_post' ? 'topic' : 'standard';
    let latest = 0;
    for (const message of realMessages) {
      if (message.deleted || !message.isSelf || message.kind !== 'message' || message.threadRootId) continue;
      const mode = timelineEntryModes.get(message.id) ?? (topicMode ? 'topic' : 'standard');
      if (mode !== expectedEntryMode) continue;
      if (message.createdAt > latest) latest = message.createdAt;
    }
    return latest || null;
  })();
  const canQuote = !!group.serverBacked && !topicMode && !group.archived && !group.dissolvedAt;
  const handoffTarget = handoff && handoffs && realMessages.find(message => message.id === handoff.message.id);
  const validHandoff = !!(handoff && handoffTarget && handoffSource(handoffTarget)
    && handoffTarget.content === handoff.message.content && handoffTarget.authorBotId === handoff.message.authorBotId
    && (handoff.action === 'offer' || handoffs?.get(handoffTarget.id)?.actions.includes(handoff.action)));
  const sendHandoff = async (text: string) => {
    if (!validHandoff || !handoffTarget?.authorBotId || !isDataOwnerGenerationCurrent(readOwner.current)
      || stateRef.current.kind !== 'ready' || stateRef.current.group.id !== group.id) throw new Error('HANDOFF_STALE');
    const quote = botGroupQuoteFromMessage(handoffTarget);
    const currentGroup = stateRef.current.group;
    const authorMember = currentGroup.members.find(
      member => member.actorId === handoffTarget.authorBotId || member.botId === handoffTarget.authorBotId,
    );
    const mentionBotIds = canMentionBotGroupMember(authorMember, { direct, assistantEnabled: currentGroup.assistantEnabled })
      && authorMember.actorId !== handoffActor
      && authorMember.botId !== handoffActor
      ? [authorMember.botId] : [];
    const fields = { groupId: group.id, text, quote: { messageId: quote.messageId },
      mentions: { all: false, botIds: mentionBotIds } };
    const signature = botGroupSendSignature({ ...fields, clientId: '' }, '');
    const previous = handoffAttemptRef.current;
    const attempt = previous?.signature === signature
      ? previous
      : { signature, clientId: crypto.randomUUID(), enqueueOperationId: crypto.randomUUID() };
    handoffAttemptRef.current = attempt;
    await enqueueBotGroupSend({ input: { ...fields, clientId: attempt.clientId }, signature, draft: text,
      enqueueOperationId: attempt.enqueueOperationId,
      tracked: [], quote, files: [], attachmentScope: botGroupAttachmentScope(group.id) });
    handoffAttemptRef.current = null;
    onSending();
  };
  const enterAfter = enterAfterRef.current;

  return (
    <div ref={threadLayoutRef} className={cn('flex h-full min-w-0 overflow-hidden', threadResize.isDragging && 'select-none [&_*]:cursor-col-resize')}>
    {handoff && <HandoffDialog selection={handoff} valid={validHandoff} send={sendHandoff} close={() => { handoffAttemptRef.current = null; setHandoff(null); }} />}
    <BotGroupChatMain
      data-pet-bounds=""
      className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--surface)]"
      {...dropHandlers}
    >
      {contentActions && <BotChatContentActions>{contentActions}</BotChatContentActions>}
      {!direct && !sharing && !group.archived && !group.dissolvedAt && canPostTopic ? (
        <BotGroupSelectionQuoteButton draftKey={attachmentScope} containerRef={scrollRef} />
      ) : null}
      <div
        ref={scrollRef}
        data-testid="bot-group-timeline"
        data-group-mention-viewport=""
        data-pet-layout=""
        onPointerDownCapture={event => {
          if (!(event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) setMentionListOpen(false);
        }}
        onCopy={copyChatSelection}
        onClickCapture={event => {
          processScroll.onClickCapture(event);
          if (inspectingProcessRef.current) jumpingToBottomRef.current = false;
        }}
        onWheel={event => {
          if (!(event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) setMentionListOpen(false);
          interruptJumpToBottom();
          if (processScroll.onWheel(event)) acknowledgeSoon();
        }}
        onTouchStart={interruptJumpToBottom}
        onPointerDown={event => {
          interruptJumpToBottom();
          processScroll.onPointerDown(event);
        }}
        onPointerUp={processScroll.onPointerUp}
        onPointerCancel={processScroll.onPointerUp}
        onKeyDown={event => {
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
            interruptJumpToBottom();
            if (!(event.target as HTMLElement).closest('input,textarea,[contenteditable="true"]')) setMentionListOpen(false);
          }
          if (processScroll.onKeyDown(event)) acknowledgeSoon();
        }}
        onScroll={(event) => {
          const element = event.currentTarget;
          const following = processScroll.onScroll(event);
          const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < STICK_TO_BOTTOM_PX;
          if (separate && !page.failed && element.scrollHeight - element.scrollTop - element.clientHeight <= element.clientHeight) loadForward();
          if (atBottom) jumpingToBottomRef.current = false;
          stickToBottomRef.current = !mentionPositionLocked.current && !separate && (jumpingToBottomRef.current || following);
          setNearBottom(atBottom);
          jumpDown.onScroll(element.scrollTop - previousScrollTop.current, atBottom);
          previousScrollTop.current = element.scrollTop;
          if (atBottom) acknowledgeSoon();
        }}
        className="min-h-0 flex-1 overflow-y-auto pb-4 pt-4 [scrollbar-gutter:stable_both-edges]"
      >
        <div ref={contentRef} className="mx-auto flex w-full max-w-[var(--cindy-message-width)] flex-col">
          {separate && page.failed || accessRefused ? <Button onClick={retryForward}>{t('bots.retry')}</Button> : null}
          {!accessRefused && canLoadEarlier ? (
            <div className="mb-2 flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                compact
                type="button"
                loading={loadingOlder || page.loadingBefore}
                onClick={() => start === null || showTail ? void loadOlder() : void loadReadingHistory()}
              >
                {t('bots.groupChat.timeline.loadEarlier')}
              </Button>
            </div>
          ) : null}
          {rows.length === 0 && !running && !separate && !accessRefused ? (
            <div className={cn('pb-12 text-center', onlySelfAndAssistant ? 'pt-32' : 'pt-12')}>
              <p className="text-13 font-medium text-[var(--text-secondary)]">
                {t('bots.groupChat.timeline.emptyTitle')}
              </p>
              <p className="mt-1 text-12 text-[var(--text-tertiary)]">
                {t(emptyGroupHintKey)}
              </p>
            </div>
          ) : null}
          <MessageViewport apiRef={viewportRef} options={{ entries: viewportEntries, scrollRef, itemsRef,
            followRef: stickToBottomRef, initialAnchor: initialAnchor ? adoptedKeysRef.current.get(initialAnchor) ?? initialAnchor : undefined, disabled: sharing, ownerPositionsEntry: true, minimumEntries: 13 }}>
            {viewport => <div ref={itemsRef} className="flex flex-col">{liveEntries.map((entry, timelineIndex, timeline) => {
            const item = viewportEntries[timelineIndex]!;
            if (!viewport.shouldMount(item)) return <div key={item.key} data-render-item-key={item.key}
              data-message-placeholder="" aria-hidden="true" style={{ height: viewport.placeholderHeight(item.key) }} />;
            if (entry.kind === 'work') {
              const speaker = entry.value;
              const step = runningStep && speaker === stepSpeaker ? {
                ...runningStep, member: speaker.member, displayName: speaker.displayName,
              } : null;
              return <div key={item.key} data-render-item-key={item.key} className="flex flex-col">
                {speaker.activity === 'planning' ? <BotGroupSpeakingLine speaker={speaker} assistantEnabled={group.assistantEnabled} readOnly={Boolean(group.archived || group.dissolvedAt)} onMentionMember={!direct && !sharing ? onMentionMember : undefined} onMemberContextMenu={!direct && !sharing ? onMemberContextMenu : undefined} /> : <>
                  <BotGroupProgressStrip step={step} speakers={[speaker]} onStop={scope => void stopRound(scope)}
                    autoExpand={speaker === autoOpenSpeaker}
                    canStop={group.round.canStop !== false && speakers.some(speaker => canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId }))} stopping={stopping}
                    stopAffectsSpeaker={item => canStopBotGroupSpeaker(group, { ...item, botId: item.member.botId })}
                    showStop={speaker === stopSpeaker}
                    assistantEnabled={group.assistantEnabled}
                    readOnly={Boolean(group.archived || group.dissolvedAt)}
                    onMentionMember={!direct && !sharing ? onMentionMember : undefined}
                    onMemberContextMenu={!direct && !sharing ? onMemberContextMenu : undefined}
                    stopPending={stopping || speakers.filter(item => item.activity !== 'planning' && canStopBotGroupSpeaker(group, { ...item, botId: item.member.botId })).every(item => item.stopping || item.executionStatus === 'stopping')} />
                  <BotGroupSpeakerInteraction speaker={speaker} />
                </>}
              </div>;
            }
            const message = entry.value;
            const rowLayout = layout.get(message.id);
            const member = message.authorBotId ? memberById.get(message.authorBotId) : undefined;
            const isPlanCard = message.kind === 'plan';
            const plan = message.planId ? planById.get(message.planId) : undefined;
            const organizer = isPlanCard ? memberById.get(plan?.organizerBotId ?? '') : undefined;
            const identity = isPlanCard ? organizer : member;
            const authorName = isPlanCard
              ? (organizer ? botGroupMemberDisplayName(organizer) : plan?.organizerName ?? '')
              : (member && !member.assistant && message.authorKind !== 'system' ? botGroupMemberDisplayName(member) : '') || message.authorName || member?.name || '';
            const isOtherHuman = !isPlanCard && message.authorKind === 'user' && message.isSelf === false;
            const owned = isOtherHuman ? botGroupOwnedBotNames(member, members).join(separator) : '';
            const isOpenPlanCard = isPlanCard && openPlan !== null && openPlan.id === message.planId;
            const messageEntryMode = direct
              ? 'standard'
              : (timelineEntryModes.get(message.id) ?? (topicMode ? 'topic' : 'standard'));
            let prevMessage: typeof message | undefined;
            for (let index = timelineIndex - 1; index >= 0; index -= 1) {
              const candidate = timeline[index];
              if (candidate?.kind === 'message') { prevMessage = candidate.value; break; }
            }
            const prevEntryMode = prevMessage && !direct
              ? (timelineEntryModes.get(prevMessage.id) ?? (topicMode ? 'topic' : 'standard'))
              : null;
            const syntheticModeBoundary = !direct
              && !message.chatModeChange
              && prevMessage
              && !prevMessage.chatModeChange
              && prevEntryMode !== null
              && prevEntryMode !== messageEntryMode;
            const quotable = canQuote && messageEntryMode !== 'topic' && isBotGroupMessageQuotable(message);
            const editable = canQuote && !direct && isBotGroupMessageEditable(message);
            const handoffRow = quotable ? handoffs?.get(message.id) : undefined;
            const rowMenuActions = !group.archived && !group.dissolvedAt && !message.pending && !message.deleted ? [
              ...(handoffs && quotable && handoffSource(message) ? [{
                key: 'offer-work',
                label: t('bots.groupChat.handoff.action.offer'),
                icon: <ClipboardList size={14} className="shrink-0 text-[var(--text-secondary)]" />,
                onSelect: () => setHandoff({ message, action: 'offer' }),
              }] : []),
              ...(message.canRenameTopic ? [{
                key: 'rename-topic',
                label: t('bots.groupChat.timeline.renameTopic'),
                icon: <Pencil size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" />,
                onSelect: () => setRenameTarget(message),
              }] : []),
              ...(message.canLock ? [{
                key: 'lock-topic',
                label: t(message.locked ? 'bots.groupChat.timeline.unlockTopic' : 'bots.groupChat.timeline.lockTopic'),
                icon: message.locked
                  ? <Unlock size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" />
                  : <Lock size={14} strokeWidth={2} className="shrink-0 text-[var(--text-secondary)]" />,
                onSelect: () => void onToggleLockTopic(message),
              }] : []),
              ...(message.canDelete ? [{
                key: 'delete-message',
                label: t('bots.groupChat.timeline.deleteMessage'),
                icon: <Trash2 size={14} strokeWidth={2} className="shrink-0 text-[var(--error-fg)]" />,
                onSelect: () => void onDeleteMessage(message.id),
              }] : []),
            ] : [];
            return (
              <div key={item.key} data-render-item-key={item.key} className="flex flex-col">
                {rowLayout?.dateDivider != null ? <BotGroupDateDivider timestamp={rowLayout.dateDivider} locale={locale} timelineDay={timelineDay} /> : null}
                {syntheticModeBoundary ? <BotGroupChatModeDivider chatMode={messageEntryMode} /> : null}
                {message.id === firstUnreadId ? <BotGroupUnreadDivider ref={unreadDividerRef} /> : null}
                <BotGroupTimelineItem
                  pluginShares={!direct}
                  mentionReadGroupId={!mentionListOpen && !locatingPersonalMention && !editingMessageId && !new URLSearchParams(location.search).has(BOT_GROUP_SETTINGS_PARAM) && group.serverBacked && !direct && focused && !sharing && !waitingForServerRead
                    && isDataOwnerGenerationCurrent(readOwner.current) ? group.id : undefined}
                  pluginUi={pluginUi}
                  topicMode={messageEntryMode === 'topic'}
                  initialTopicExpanded={savedPosition?.topicExpanded && message.id === savedPosition.messageId}
                  message={message}
                  firstRow={timelineIndex === 0}
                  continued={timeline[timelineIndex - 1]?.kind !== 'work' && message.id !== firstUnreadId && (rowLayout?.continued ?? false)}
                  inlineDate={rowLayout?.inlineDate ?? false}
                  timelineDay={rowLayout?.inlineDate ? timelineDay : undefined}
                  authorName={authorName}
                  avatar={identity ? avatarById.get(identity.botId) : undefined}
                  ownerOf={owned || undefined}
                  department={isOtherHuman ? member?.department ?? undefined : undefined}
                  departmentPath={isOtherHuman ? member?.departmentPath ?? undefined : undefined}
                  external={isOtherHuman && member?.external === true ? true : undefined}
                  stepNumber={stepNumbers.get(message.id)}
                  members={members}
                  mentionLabels={mentionLabels}
                  selfActorId={group.selfActorId}
                  locale={locale}
                  shareScope={shareScope}
                  sidebarSessionId={rightSidebarHost && !direct && group.serverBacked ? botGroupSidebarSessionId(group.id) : undefined}
                  sharing={sharing}
                  reactionGroupId={group.serverBacked && !direct ? group.id : undefined}
                  attachmentGroupId={group.serverBacked ? group.id : undefined}
                  readersEnabled={group.serverBacked && !direct && group.supportsMessageReaders === true}
                  reactionReads={reactionReads}
                  reactionRevision={messageReactionRevision(group, message.id)}
                  readOnly={Boolean(group.archived || group.dissolvedAt)}
                  onRichSend={sendRichAnswer}
                  quoteDisplay={quoteDisplays.get(message.id)?.display}
                  onLocateQuote={onLocateQuote}
                  onQuote={quotable ? onQuote : undefined}
                  onEdit={editable ? onEdit : undefined}
                  edit={editingMessageId === message.id ? editSession ?? undefined : undefined}
                  onOpenThread={group.serverBacked && !direct ? onOpenThread : undefined}
                  onChanged={onChanged}
                  threadActive={group.serverBacked && !direct && !sharing && effectiveThreadRootId === message.id}
                  focusable={jumpTarget === message.id || highlightId === message.id}
                  entering={enterAfter !== null && (message.pending === true || message.sequence > enterAfter)}
                  canContinue={message.id === continueId}
                  continuing={continuing}
                  onContinue={onContinue}
                  plan={plan}
                  planActionable={isOpenPlanCard && openPlan!.status === 'proposed'}
                  planReassignable={isOpenPlanCard && openPlan!.status === 'waiting'}
                  planPending={planCardPending(pendingFor(message.planId))}
                  planRunningSince={isOpenPlanCard ? planRunningSince : null}
                  planDoneAt={message.planId ? planDoneAt.get(message.planId)?.value : undefined}
                  onPlanAction={onPlanAction}
                  onEditStep={onEditStep}
                  onPlanAutoContinue={isOpenPlanCard && plan?.autoContinue !== undefined && !group.archived && !group.dissolvedAt
                    ? onPlanAutoContinue : undefined}
                  joinedNames={joinedNamesByMessageId.get(message.id)}
                  runtimeFailures={failuresBySource.get(message.id)}
                  assistantEnabled={group.assistantEnabled}
                  onMentionMember={!direct && !sharing ? onMentionMember : undefined}
                  onMemberContextMenu={!direct && !sharing ? onMemberContextMenu : undefined}
                  menuActions={rowMenuActions.length ? rowMenuActions : undefined}
                />
                {handoffRow && <HandoffProgress row={handoffRow} select={action => setHandoff({ message, action, title: handoffRow.title })} />}
              </div>
            );
          })}</div>}
          </MessageViewport>
          {openPlan && followUp && (openPlan.canManage ?? true) ? (
            <div className="mt-3">
              <BotGroupPlanFollowUpRow
                talk={openPlan.kind === 'talk'}
                plan={openPlan}
                followUp={followUp}
                members={members}
                pending={followUpPending(pendingFor(openPlan.id))}
                onContinue={() => void runPlanAction('continue', openPlan.id)}
                onRetry={() => void runPlanAction('retry', openPlan.id)}
                onEnd={() => void runPlanAction('dismiss', openPlan.id)}
              />
            </div>
          ) : null}

        </div>
      </div>
      <div data-pet-layout="" className="relative shrink-0">
        <div data-group-bottom-bubbles inert={messageNavigationVisible || accessRefused}
          className={cn('shrink-0', (messageNavigationVisible || accessRefused) && 'invisible')}>
          {(group.threads?.length || mentionHistory) && !sharing && !group.archived ? (
            <div className="relative h-0 shrink-0">
              <div className="pointer-events-none relative mx-auto h-0 w-full max-w-[var(--cindy-message-width)] px-2">
                <BotGroupThreadHint groupId={group.id} key={group.id} threads={group.threads ?? []} openRootId={effectiveThreadRootId}
                  onOpen={(rootId, focusMessageId) => onOpenThread(rootId, focusMessageId)}
                  onOpenList={group.serverBacked && !direct ? openThreadList : undefined}
                  mentions={mentionHistory?.unreadMentions} onLocateMention={locateMention}
                  active={focused} persistMentionHint={topicMode} />
              </div>
            </div>
          ) : null}
        </div>
        {!sharing && <div className="relative h-0">
          <div inert={separate || nearBottom || newMessageCount <= 0}>
            <NewMessageIndicator visible={!separate && !nearBottom && newMessageCount > 0} count={newMessageCount}
              bottomOffset={indicatorBottomOffset} onClick={jumpToBottom} />
          </div>
          <div inert={accessRefused || !separate && (nearBottom || newMessageCount > 0 || !jumpDown.visible)}>
            <JumpToBottomChip visible={!accessRefused && (separate || !nearBottom && newMessageCount === 0 && jumpDown.visible)}
              bottomOffset={indicatorBottomOffset} onClick={jumpToBottom} />
          </div>
        </div>}
        <div data-chat-composer-stack className={sharing ? 'flex justify-center pb-5' : undefined}>
          {sharing ? <ShareSelectionBar sessionId={shareScope} barWidth="var(--cindy-input-width)"
            getContentWidth={() => {
              const article = contentRef.current?.querySelector('article');
              return article?.parentElement?.getBoundingClientRect().width ?? article?.getBoundingClientRect().width ?? 914;
            }} /> : group.archived || group.dissolvedAt ? (
              <div className="px-4 pb-4 pt-2">
                <ErrorNotice
                  role="status"
                  tone="neutral"
                  className="mx-auto w-full max-w-[var(--cindy-input-width)]"
                  message={t(group.dissolvedAt ? 'bots.groupChat.lifecycle.dissolved' : 'bots.groupChat.server.settings.archived')}
                />
              </div>
            ) : <BotGroupComposer ref={composerRef} onPetChange={bindPet} assistantEnabled={group.assistantEnabled} allowMentionAll={canMentionAllInBotGroup(group)} allowMentionAllBots={group.supportsMentionAudiences === true && group.allowMentionAllBots === true}
            mentionContext={mentionContext}
            groupId={group.id}
            conversationKind={direct ? 'direct' : undefined}
            topicMode={topicMode}
            canPostTopic={canPostTopic}
            slowmodeSeconds={mainSlowmodeSeconds}
            slowmodeScope={mainSlowmodeScope}
            slowmodeSelfLastSentAt={mainSelfLastSentAt}
            draftKey={attachmentScope}
            members={group.members}
            stopping={stopping || stopAccepted}
            running={running} canStop={group.round.canStop !== false && (!group.serverBacked || allSpeakers.some(speaker => canStopBotGroupSpeaker(group, { ...speaker, botId: speaker.member.botId })))}
            planState={group.independentReplies ? null : botGroupComposerPlanState(openPlan, group.replyMode)}
            divisionSteps={!!group.singleSpeaker}
            attachments={attachmentState}
            attachmentScope={attachmentScope}
            dragOver={dragOver}
            extraRejections={dropRejections}
            onDismissExtraRejection={dismissDropRejection}
            onClearExtraRejections={clearDropRejections}
            quote={quoteDraft ? { view: quoteDraft, display: resolveBotGroupQuote(quoteDraft, quoteSources) } : null}
            onQuoteChange={setQuoteDraft}
            onQuoteAccepted={acceptQuote}
            onSending={onSending}
            aboveCard={group.assistantDeviceWaits?.length ? <BotGroupAssistantDeviceCard group={group} /> : null}
          />}
        </div>
      </div>
      {group.migrationPending && (() => {
        const notice = splitBotGroupNoticeLines(t('bots.groupChat.migrationPending'));
        return (
          <div className="shrink-0 px-4 pb-3">
            <ErrorNotice
              role="status"
              tone="neutral"
              data-testid="bot-group-migration-pending"
              className="mx-auto w-full max-w-[var(--cindy-input-width)]"
              message={notice.message}
              description={notice.description}
            />
          </div>
        );
      })()}
      {dragOver ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-float"
          style={{
            backgroundColor: 'var(--drop-overlay-bg)',
            border: '2px dashed var(--drop-overlay-border)',
          }}
        />
      ) : null}
      {!direct ? (
        <BotGroupMemberContextMenu
          state={memberContextMenu}
          canMention={canMentionBotGroupMember(memberContextMenu?.member, {
            assistantEnabled: group.assistantEnabled,
            direct,
            readOnly: Boolean(group.archived || group.dissolvedAt),
          })}
          canOpenDirectChat={canOpenMemberDirectChat(memberContextMenu?.member)}
          onClose={closeMemberContextMenu}
          onMention={member => onMentionMember(member.botId)}
          onFocusComposer={() => composerRef.current?.focus()}
          onOpenDirectChat={openMemberDirectChat}
        />
      ) : null}
    </BotGroupChatMain>
    {!useNativeSidebar && group.serverBacked && !direct && threadRootId ? (
      <ChatThreadPanel key={`${group.id}:${threadRootId}`} timelineDay={timelineDay} group={group} rootId={threadRootId} speakers={allSpeakers.filter(speaker => speaker.threadRootId === threadRootId)} onStop={scope => void stopRound(scope)} stopping={stopping} quoteSources={quoteSources}
        focus={threadFocus} sharedReplies={sharedReplies} onPostPending={beginPendingShare} onRevealShare={revealMainMessage} onDeleteMessage={onDeleteMessage} onToggleLockTopic={onToggleLockTopic} onRenameTopic={onRenameTopic}
        onOpenBotChat={openMemberDirectChat} canOpenBotChat={canOpenMemberDirectChat}
        onBack={threadOpenedFromList ? backToThreadList : undefined} onClose={closeThread} resize={threadResize} />
    ) : !useNativeSidebar && group.serverBacked && !direct && threadListOpen ? (
      <ChatThreadListPanel key={`${group.id}:list`} groupId={group.id} threads={group.threads ?? []} members={members}
        selfActorId={group.selfActorId}
        messages={group.messages}
        round={group.round}
        filter={threadListFilter} onFilterChange={setThreadListFilter}
        syncing={group.threadsSyncing === true}
        serverIndexed={group.supportsGroupThreadIndex === true}
        historyRevision={group.historyRevision}
        threadReadSignature={group.threadReadSignature}
        threadMutationSignature={group.threadMutationSignature}
        pageCache={threadListPageCacheRef.current}
        onOpenThread={openThreadFromList} onLocateRoot={locateThreadRoot}
        onRefresh={() => loadRef.current()} onClose={closeThread} resize={threadResize} />
    ) : null}
    <RenameTopicDialog
      open={renameTarget !== null}
      initialTitle={renameTarget?.title}
      onOpenChange={(open) => { if (!open) setRenameTarget(null); }}
      onConfirm={async (nextTitle) => {
        if (!renameTarget) return false;
        return onRenameTopic(renameTarget, nextTitle);
      }}
    />
    </div>
  );
}

function BotGroupChatMain(props: ComponentProps<'main'>) {
  const { containerRef } = useProportionalWidth(STANDARD_CHAT_MESSAGE_WIDTH);
  return <main {...props} ref={containerRef} />;
}

function staleBotGroupShares(older: readonly BotGroupMessageView[], version: number | undefined) {
  return older.filter(message => message.threadShare && version !== undefined && (message.threadShare.version ?? 0) < version);
}

function botGroupShownShares(older: readonly BotGroupMessageView[]) {
  return older.filter(message => message.threadShare).map(message => ({
    id: message.id, messageId: message.threadShare!.messageId, threadRootId: message.threadShare!.threadRootId,
    ...(message.authorBotId ? { sharerId: message.authorBotId } : {}) }));
}

function patchBotGroupExistingMessages(
  messages: BotGroupMessageView[],
  updates: ReadonlyMap<string, BotGroupMessageView>,
): BotGroupMessageView[] {
  if (messages.length === 0 || updates.size === 0) return messages;
  let changed = false;
  const next = messages.map((message) => {
    const replacement = updates.get(message.id);
    if (!replacement || replacement === message) return message;
    changed = true;
    return replacement;
  });
  return changed ? next : messages;
}

function applyBotGroupThreadShareUpdates(older: BotGroupMessageView[], group: Pick<BotGroupDetail, 'threadShareUpdates' | 'threadShareVersion'>) {
  const { threadShareUpdates: updates, threadShareVersion: version } = group;
  if (!updates && version === undefined) return older;
  let changed = false;
  const next = older.map(message => {
    const share = message.threadShare;
    if (!share) return message;
    const update = updates?.[message.id];
    if (update) { changed = true; return { ...message, threadShare: update }; }
    if (version === undefined || (share.version ?? 0) >= version || share.status !== 'available') return message;
    changed = true;
    return { ...message, threadShare: { ...share, status: 'loading' as const, authorName: '', authorBotId: null, content: '', attachments: [], edited: false } };
  });
  return changed ? next : older;
}

function BotGroupTimelineLoading() {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), TIMELINE_LOADING_REVEAL_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  return (
    <Spinner
      size={20}
      data-testid="bot-group-timeline-loading"
      className="text-[var(--text-tertiary)]"
      role="status"
      aria-label={t('ccAgent.common.loading')}
    />
  );
}

function planCardPending(action: PlanPending['action'] | null): BotGroupPlanCardAction | null {
  return action === 'start' || action === 'dismiss' || action === 'edit' ? action : null;
}

function followUpPending(action: PlanPending['action'] | null): BotGroupFollowUpAction | null {
  return action === 'continue' || action === 'retry' || action === 'dismiss' ? action : null;
}
