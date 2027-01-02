import { OutboxUploadStatus } from './OutboxUploadStatus';
import { outboxUploadAdoptionKey } from './inFlightUploadAdoption';
import { isWallpaperActive, useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { CHAT_LOAD_MAX_BACKFILL_PAGES, type ResolveChatServerMedia } from '@/chat/chatServerClient';
import { activeBotGroupSlowmodeSeconds, botGroupThreadShareOperationId, canPostNewBotGroupTopic, canStopBotGroupSpeaker, resolveBotGroupTimelineEntryModes, type BotGroupChatMode, type BotGroupSlowmodeScope } from '@cindy/maker-shared/botGroupChat';
import { botGroupRichAnswerMentions, canMentionAllInBotGroup, interleaveBotGroupWork } from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupWorkRow } from './BotGroupWorkArea';
import { ComposerPullThroughScrollView, useComposerPullThroughBridge } from './composerPullThrough';
import { DockKeyboardBottomSpacer } from './ComposerDockKeyboardFollow';
import { LegendList, type LegendListProps, type LegendListRef } from '@legendapp/list/react-native';
import { mobileHistoryTopOffsetAdjustment } from './messageHistoryAnchor';
import { ProcessDisclosureViewport, useProcessDisclosureViewport } from './useProcessDisclosureViewport';
import { useTaskListBack } from '@/utils/useTaskListBack';
import { BotGroupProcess, BotGroupProcessCacheProvider } from './BotGroupProcess';
import { useGroupPersonalMask } from './useGroupPersonalMask';
import { mobileDebugEnabled, mobileDebugLog } from '@/debug/mobileDebugLog';
import { RenderDiagnosticBoundary } from '@/debug/renderErrorBoundary';
import { hasActiveNativeModal, useHasActiveNativeModal } from './nativeModalPresentation';
import { confirmCancelUpload } from './confirmCancelUpload';
import { presentNativeInformationalAlert } from './nativeInformationalAlert';
import { createGroupMentionDismissals, groupMentionRevealDelta, hasReadableGroupMention, GROUP_MENTION_HINT_MS, GROUP_MENTION_READ_MS } from '@cindy/maker-shared/botGroupMentions';
import { GroupMaskAvatar, GroupMaskStatus, GroupMaskSettingsSheet, GroupMaskCatchupSheet } from './GroupMaskControls';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED, type ChatMaskMention } from '@cindy/maker-shared/botGroupChat';
import { deviceDisplayName } from '@/device-link/deviceName';
import { BotGroupTopicImageShare } from './BotGroupTopicImageShare';
import { ShareMessageCheckbox } from './ShareMessageCheckbox';
import { ShareSelectAllButton } from './ShareSelectAllButton';
import { shareSelectionStore, useShareSelectionActive, useShareSelectionRevision } from './shareSelectionStore';
import { peekUnsavedChatReceiptId, pendingChatMessage, type ChatPendingAction } from '@/chat/chatOutbox';
import { useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import type { DurableOutboxRecord } from './durableOutbox';
import { BotGroupUnreadWindow, mergeBotGroupReadingFailures, mergeReadingMessages } from '@cindy/maker-shared/bot-group-unread-window';
import { useSyncExternalStore, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type RefObject } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { showConfirm } from '@/platform/chrome';
import { AtSign, ChevronDown, ChevronRight, ChevronUp, Lock, MessageSquare, MessagesSquare, X } from 'lucide-react-native';
import { NativeChromeBackButton } from '@/platform/chrome/NativeChromeBackButton';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { Stack, useRouter, useNavigation, useFocusEffect } from 'expo-router';
import { HEADER_HIDDEN_OPTIONS, stackGestureOptions } from '@/platform/stackScreenOptions';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useSessionPaneLayout, useSessionSidebarToggleControl } from './ResidentHomeList';
import { PaneLiveWidth, PaneRightAnchor, useSettledPaneEdge } from './sessionPaneMotion';
import { sessionPanesCanSlide } from './NativeResidentHistory';
import { SidebarReadingHold, SidebarReplyLayouts, SidebarRowLayout, useSidebarReadingPosition, type ReadingHold } from './useSidebarReadingPosition';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import {
  BOT_GROUP_REMOTE_COLLECTION_ID,
  isBotGroupRuntimeFailureCode,
  isBotGroupCapabilityNoticeCode,
  resolveBotGroupQuote,
  BOT_GROUP_MEMBER_LINK_REL,
  botGroupMessageSummaryText,
  clipBotGroupSelection,
  type BotGroupSelectionQuote,
  botGroupQuoteFromMessage,
  isBotGroupMessageQuotable,
  type BotGroupQuoteView,
  type BotGroupAttachment,
  type BotGroupExecutionFailureView,
  type BotGroupMemberView,
  type BotGroupQuoteDisplay,
  type BotGroupMessageView,
  type BotGroupPlanAction,
  type BotGroupPlanStepView,
  type BotGroupPlanView,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  BOT_GROUP_JOIN_SUMMARY_NAMES,
  botGroupComposerPlanState,
  botGroupNewMessageCount,
  botGroupMemberNames,
  botGroupNoticeVariant,
  botGroupPlanFollowUp,
  collapseBotGroupMemberJoined,
  continuableRoundEndId,
  findFirstUnreadBotGroupMessageId,
  groupOwnBotGroupMessageFailures,
  hasUnreadBotGroupMessages,
  hasActionableGroupThreads,
  isBotGroupThreadActionable,
  openBotGroupPlan,
  type BotGroupMentionContextInput,
  type BotGroupThreadFilter,
  type BotGroupUnreadBoundary,
} from '@cindy/maker-shared/botGroupPresentation';
import {
  BOT_MESSAGE_TIME_GROUP_MS,
  botTimelineDayStart,
  collectBotGroupTimelineMarks,
  formatBotMessageGroupTime,
  formatBotTimelineClock,
  formatBotTimelineDate,
  formatBotTimelineInlineTime,
  isSameBotTimelineDay,
  type BotTimelineDateLabels,
} from '@cindy/maker-shared/botTimeline';
import { markRemoteResourceRead, peekRemoteResourceReadAt, readRemoteResourceReadAt } from '@/device-link/remoteResourceCache';
import { useIsFocused } from 'expo-router';
import { getSceneAppState, subscribeSceneAppState } from '@/platform/appForegroundState';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { iconStroke, motionDuration, motionEasing, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { fontWeight, iconSize, lineHeight, navigationChrome, radius, spacing, textStyles, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';
import {
  BOT_GROUP_MESSAGE_AVATAR_SIZE,
  BotGroupAvatar,
  BotGroupDuoAvatar,
  useBotGroupIdentities,
} from './BotGroupAvatars';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { HEADER_BLUR_FADE_OUTSIDE } from './edgeBlurMask';
import { CHAT_HEADER_GLYPH_STROKE, CHAT_HEADER_MARK_SIZE, CHAT_HEADER_MIN_HEIGHT, CHAT_HEADER_BLUR_FADE_INSIDE, ChatIdentityHeader } from './ChatIdentityHeader';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import { BotGroupThreadListSheet } from './BotGroupThreadListSheet';
import { SessionHeaderNativeBlur } from './SessionHeaderNativeControls';
import { CompanionEntering, CompanionFadeIn } from './CompanionEntering';
import { localMessageIdentity, localSendStartedAt, noteLocalSend } from './localSendMotion';
import { pendingSendItemKey } from './pendingSendItems';
import { BotGroupInlineFailureNote, BotGroupInlineFailureSheet } from './BotGroupFailureHint';
import { BotGroupRuntimeFailureNotice } from './BotGroupRuntimeFailureNotice';
import { BotGroupComposer, type BotGroupComposerHandle, type BotGroupSendInput } from './BotGroupComposer';
import {
  readBotGroupDraft,
  readBotGroupDraftSync,
  saveBotGroupReplyQuoteDraft,
  subscribeBotGroupDraft,
  type BotGroupDraftScope,
} from './botGroupDraftStore';
import { useMobileKeyboardState } from './useMobileKeyboardState';
import { BotGroupAssistantDeviceCard } from './BotGroupAssistantDeviceCard';
import { BotGroupAuthorAvatar } from './BotGroupAuthorAvatar';
import { BotGroupMessageAttachments } from './BotGroupMessageAttachments';
import { ChatMediaTintColor } from './ChatMediaTint';
import { MessageListVisibilityContext, useMessageListItemVisible, useScrollViewMessageVisibility } from './messageListVisibility';
import { BotGroupMessageTasks, BotGroupTaskCard } from './BotGroupTaskCard';
import { GroupPluginCard } from './GroupPluginShare';
import { useGroupPluginPreview, useGroupPluginSummary } from './useGroupPluginPreview';
import { groupPluginSummary } from '@cindy/maker-shared/botGroupChat';
import { BotGroupMarkdownText, BotGroupUserText } from './BotGroupMessageText';
import { SessionQuickSendProvider } from './SessionQuickSendContext';
import { randomUUID } from 'expo-crypto';
import { MessagePayloadModal } from './MessageRenderer';
import { buildMermaidPayload, type MessagePayload } from './messagePayload';
import { RichContentContext } from './richContentContext';
import { RichContentRuntime } from './richContentRuntime';
import { BotGroupMentionIdentity } from './BotGroupMentionIdentity';
import {
  KNOWN_BOT_GROUP_ALL_BOTS_LABELS,
  KNOWN_BOT_GROUP_ALL_LABELS,
  LEGACY_BOT_GROUP_ALL_BOTS_LABELS,
  botGroupMemberMentionLabels,
  botGroupMentionDisplayName,
  type BotGroupMentionContext,
  type BotGroupMentionPoint,
} from './botGroupMentions';
import { i18n as appI18n } from '@/i18n';
import { DEFAULT_LOCALE, isSupportedLocale, requiredLocalesFor } from '@/i18n/locale';
import { BotGroupQuote } from './BotGroupQuote';
import {
  BOT_GROUP_COMPACT_HIT_SLOP,
  BotGroupDivider,
  BotGroupHandoffFiles,
  BotGroupOrganizerTag,
  BotGroupPlanCard,
  BotGroupPlanEndDivider,
  BotGroupPlanFollowUpRow,
  type BotGroupIdentityLookup,
  type BotGroupPlanCardAction,
} from './BotGroupPlan';
import { BotGroupSettingsSheet } from './BotGroupSettingsSheet';
import { MessageScrollToBottomButton } from './MessageScrollToBottomButton';
import { BotGroupWorkArea } from './BotGroupWorkArea';
import { botGroupActionErrorText } from './botGroupCopy';
import type { ResolveRemoteMediaFn } from './remoteMedia';
import { useBotGroupChat } from './useBotGroupChat';
import { useBotGroupRemoteMedia } from './useBotGroupRemoteMedia';
import { botGroupRoute } from './botGroupNavigation';
import { sessionReturnsToTaskList } from './sessionDrawerNavigation';
import { unpinMobileBotGroup } from './teammatePinStore';
import { homeNavigationOwner } from './useHomeMode';
import { incomingShareGroupDestination } from './incomingShare';
import { BotGroupThreadEntry, BotGroupThreadFollow, BotGroupThreadShare, BotGroupThreadPosted } from './BotGroupThreadViews';
import { RenameTopicModal } from './RenameTopicModal';
import { toggleReaction, useOptimisticReactions } from '@/chat/optimisticReactions';
import { BotGroupEmojiPickerSheet, BotGroupReactionBar, type BotGroupReactor } from './BotGroupReactions';
import {
  BotGroupMessageContextOverlay,
  BotGroupPressableMessage,
  BotGroupSelectTextSheet,
  BotGroupSwipeToReply,
  type BotGroupMessageAnchorRect,
  type BotGroupMessageOverlayTarget,
} from './BotGroupMessageGestures';
import { compactMessageBubble, messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { botGroupErrorCode } from './botGroupRemote';
import { isTransientRemoteError } from '@/device-link/remoteRetry';

const TRANSIENT_UNREAD_READ_ERRORS = new Set(['REQUEST_TIMEOUT', 'SERVICE_ERROR', 'CHAT_UNAVAILABLE', 'HOST_NOT_READY', 'INTERNAL']);

function isTransientUnreadReadError(error: unknown): boolean {
  const code = botGroupErrorCode(error);
  if (code !== null) return TRANSIENT_UNREAD_READ_ERRORS.has(code);
  if (isTransientRemoteError(error)) return true;
  const status = error && typeof error === 'object'
    ? (error as { status?: unknown; statusCode?: unknown }).status ?? (error as { status?: unknown; statusCode?: unknown }).statusCode
    : undefined;
  return status === 408 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600);
}

function isMobileGroupMessageQuotable(message: BotGroupMessageView, rootId?: string): boolean {
  if (isBotGroupMessageQuotable(message, rootId)) return true;
  return !rootId && message.kind === 'message'
    && message.deleted !== true
    && !message.threadRootId
    && message.authorKind !== 'system'
    && message.threadShare?.status === 'available';
}

function mobileGroupQuoteSource(message: BotGroupMessageView): BotGroupMessageView {
  if (message.threadShare?.status !== 'available') return message;
  const share = message.threadShare;
  return {
    ...message,
    authorKind: share.authorKind,
    authorBotId: share.authorBotId,
    authorName: share.sharedByAuthor ? (message.authorName || share.authorName) : share.authorName,
    content: share.content,
    attachments: share.attachments,
  };
}

type MobilePlanAction = BotGroupPlanAction | 'auto-continue';
const PLAN_ACTION_FAILED: Record<MobilePlanAction, string> = {
  start: 'groupChat.plan.startFailed',
  dismiss: 'groupChat.plan.dismissFailed',
  continue: 'groupChat.timeline.continuePlanFailed',
  retry: 'groupChat.timeline.retryFailed',
  'auto-continue': 'groupChat.plan.autoContinueSaveFailed',
};

type PlanPending = { planId: string; action: MobilePlanAction | 'edit' };
const LIST_ANCHOR_VIEW = { minIndexForVisible: 0 };
const LIST_FRAME_STYLE = { flex: 1 } as const;
const LIST_EDGE_STYLE = { gap: spacing.sm } as const;
const GROUP_ENTRY_REVEAL_MAX_MS = 120;
const GROUP_ONLINE_SEND_STATUS_DELAY_MS = 2_000;
const STICK_TO_BOTTOM_PX = 48;
const TAIL_MEASURE_ATTEMPTS = 8;
const THREAD_ENTRY_CONTEXT_PX = 64;
const THREAD_ENTRY_BACKFILL_RETRIES = 2;
const REPLY_AVATAR_GAP = 10;
const COMPACT_BUBBLE_MAX_CHARS = 140;

type BotGroupChatScreenProps = {
  drawerCoveringChat?: boolean;
  deviceId: string; deviceName: string; groupId: string; messageId?: string; notificationResponse?: string; threadRootId?: string; mentionLocate?: boolean;
  sessionEntry?: 'drillDown';
};

export function BotGroupChatScreen(props: BotGroupChatScreenProps) {
  return props.deviceId && props.threadRootId
    ? <UnsupportedRemoteThread {...props} />
    : <BotGroupChatContent {...props} />;
}

const UNSUPPORTED_THREAD_OPTIONS = { headerShown: false, gestureEnabled: false } as const;

function UnsupportedRemoteThread({ deviceId, deviceName, groupId, sessionEntry }: BotGroupChatScreenProps) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const back = useCallback(() => router.replace(botGroupRoute({ deviceId, deviceName }, groupId, sessionEntry)), [router, deviceId, deviceName, groupId, sessionEntry]);
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; });
    return () => subscription.remove();
  }, [back]));
  return <SafeAreaView style={styles.screen}>
    <Stack.Screen options={UNSUPPORTED_THREAD_OPTIONS} />
    <View style={styles.unavailableHeader}>
      <NativeChromeBackButton label={t('shared.back')} onPress={back} testID="botGroup.back" />
    </View>
    <View style={styles.center}>
      <MainWindowEmptyState centered testID="botGroup.thread.unsupported" title={t('groupChat.thread.title')} copy={t('groupChat.thread.remoteUnavailable')}>
        <MainWindowActionButton action={{ label: t('groupChat.thread.backToGroup'), onPress: back, testID: 'botGroup.thread.back' }} />
      </MainWindowEmptyState>
    </View>
  </SafeAreaView>;
}

function BotGroupChatContent({ drawerCoveringChat, deviceId, deviceName, groupId, messageId, notificationResponse, threadRootId, mentionLocate, sessionEntry }: BotGroupChatScreenProps) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const navigation = useNavigation();
  const { user, accountGeneration } = useAuth();
  const host = useMemo<RemoteResourceHostTarget>(() => ({ deviceId, deviceName: deviceDisplayName(deviceId, deviceName) }), [deviceId, deviceName]);
  const chat = useBotGroupChat(host, groupId, threadRootId, notificationResponse);
  const identity = useBotGroupIdentities(deviceId);
  const resolveMedia = useBotGroupRemoteMedia(deviceId);
  const focused = useIsFocused();
  const composerRef = useRef<BotGroupComposerHandle>(null);
  const mentionMember = useCallback((botId: string) => composerRef.current?.mentionMember(botId), []);
  const stopFocused = !!deviceId || focused;
  const stopOwner = useMemo(() => ({ accountGeneration, deviceId, groupId, threadRootId }), [accountGeneration, deviceId, groupId, threadRootId, stopFocused]);
  const stopOwnerRef = useRef<typeof stopOwner | null>(stopOwner); stopOwnerRef.current = stopOwner;
  const stopPendingRef = useRef<{ owner: typeof stopOwner } | null>(null);
  const [stopAttempt, setStopAttempt] = useState<{ owner: typeof stopOwner } | null>(null);
  const stopping = stopAttempt?.owner === stopOwner;
  useEffect(() => {
    stopOwnerRef.current = stopOwner;
    return () => { if (stopOwnerRef.current === stopOwner) stopOwnerRef.current = null; };
  }, [stopOwner]);
  const [settings, setSettings] = useState(false);
  const openGroupSettings = useCallback(() => setSettings(true), []);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [threadListFilter, setThreadListFilter] = useState<BotGroupThreadFilter>('mine');
  const [maskSettings, setMaskSettings] = useState(false), [catchup, setCatchup] = useState<'unread' | 'history' | null>(null);
  const [inlineFailures, setInlineFailures] = useState<readonly BotGroupExecutionFailureView[] | null>(null);
  const afterSettings = useRef<'mask' | 'history' | null>(null), locateAfterCatchup = useRef<ChatMaskMention | null>(null);
  const openThreadAfterIndex = useRef<{ rootId: string; messageId?: string } | null>(null);
  const catchupScope = JSON.stringify([accountGeneration, deviceId, groupId, threadRootId]);
  const catchupOwner = useRef(catchupScope);
  useLayoutEffect(() => {
    if (!focused || catchupOwner.current !== catchupScope) {
      locateAfterCatchup.current = null;
      setCatchup(null);
    }
    catchupOwner.current = catchupScope;
  }, [focused, catchupScope]);

  const draftGroupId = chat.state.kind === 'ready' ? chat.state.group.id : groupId;
  const draftScope = useMemo<BotGroupDraftScope | null>(
    () => (draftGroupId ? { deviceId, groupId: draftGroupId, topicId: threadRootId ?? '' } : null),
    [deviceId, draftGroupId, threadRootId],
  );
  const replyDraftScopeKey = `${accountGeneration}:${deviceId}:${draftGroupId}:${threadRootId ?? ''}`;
  const replyDraftOwnerRef = useRef(getMobileAuthOwner());
  const replyDraftDirtyRef = useRef(false);
  const screenMountedRef = useRef(true);
  const [replyTo, setReplyTo] = useState<BotGroupQuoteView | null>(
    () => readBotGroupDraftSync(draftScope)?.replyTo ?? null,
  );
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;
  const prevReplyDraftScopeKeyRef = useRef(replyDraftScopeKey);
  useLayoutEffect(() => {
    if (prevReplyDraftScopeKeyRef.current === replyDraftScopeKey) return;
    prevReplyDraftScopeKeyRef.current = replyDraftScopeKey;
    replyDraftOwnerRef.current = getMobileAuthOwner();
    replyDraftDirtyRef.current = false;
    const restored = readBotGroupDraftSync(draftScope)?.replyTo ?? null;
    replyToRef.current = restored;
    setReplyTo(restored);
  }, [replyDraftScopeKey, draftScope]);
  useEffect(() => {
    screenMountedRef.current = true;
    return () => { screenMountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!draftScope) return;
    const owner = getMobileAuthOwner();
    replyDraftOwnerRef.current = owner;
    const cached = readBotGroupDraftSync(draftScope);
    if (cached) {
      if (!replyDraftDirtyRef.current && !replyToRef.current && cached.replyTo) {
        replyToRef.current = cached.replyTo;
        setReplyTo(cached.replyTo);
      }
      return;
    }
    let cancelled = false;
    void readBotGroupDraft(draftScope).then((restored) => {
      if (cancelled || replyDraftDirtyRef.current || !isMobileAuthOwnerCurrent(owner)) return;
      if (restored?.replyTo) {
        replyToRef.current = restored.replyTo;
        setReplyTo(restored.replyTo);
      }
    }, () => undefined);
    return () => { cancelled = true; };
  }, [replyDraftScopeKey, draftScope]);
  useEffect(() => {
    if (!draftScope) return;
    const owner = replyDraftOwnerRef.current;
    return subscribeBotGroupDraft(draftScope, (restored) => {
      if (replyToRef.current || !isMobileAuthOwnerCurrent(owner)) return;
      if (restored?.replyTo) {
        replyDraftDirtyRef.current = false;
        replyToRef.current = restored.replyTo;
        setReplyTo(restored.replyTo);
      }
    });
  }, [replyDraftScopeKey, draftScope]);
  const [imageShareBusy, setImageShareBusy] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [threadPagePass, setThreadPagePass] = useState(0);
  const autoPaging = useRef(false);
  const userScrolled = useRef(false);
  const pagingAnchor = useRef<{ id: string; y: number; offset: number; owner: string; ids: Set<string>; sequence: string; heldY: number } | null>(null);
  const mainUnread = useRef<{
    owner: string;
    throughSequence?: bigint;
    boundary?: BotGroupUnreadBoundary | null;
    entryMessageId?: string | null;
    entrySettled?: boolean;
    verifiedThreadReadSeq?: string;
    threadPageCursors?: Set<number>;
    threadPagePending?: boolean;
    threadPageRetries?: number;
    threadEntryFloor?: string;
    threadEntryRevision?: number;
    threadReadDeferred?: boolean;
    awaitingEntryLayout?: boolean;
    threadEntryHeld?: boolean;
  }>({ owner: '' });
  const [savedRead, setSavedRead] = useState<{ visit: typeof mainUnread.current; at: number | null } | null>(null);
  const leaveAfterSettings = useRef(false);
  const [continuing, setContinuing] = useState(false);
  const continuingRef = useRef<object | null>(null);
  const [planPending, setPlanPending] = useState<PlanPending | null>(null);
  const planPendingRef = useRef<object | null>(null);
  const scrollRef = useRef<LegendListRef>(null);
  const readingScrollRef = useRef<LegendListRef>(null);
  const readingModeRef = useRef(false);
  const activeScroll = () => (readingModeRef.current ? readingScrollRef.current : scrollRef.current);
  const floatingHeader = Platform.OS === 'ios';
  const composerPullThrough = useComposerPullThroughBridge();
  const renderGroupScroll = useCallback<NonNullable<LegendListProps<GroupTimelineEntry>['renderScrollComponent']>>(
    props => <ComposerPullThroughScrollView {...props} bridge={composerPullThrough}
      maintainVisibleContentPosition={sessionPanesCanSlide ? LIST_ANCHOR_VIEW : props.maintainVisibleContentPosition} />, [composerPullThrough]);
  const window = useAdaptiveWindow();
  const insets = window.insets;
  const keyboard = useMobileKeyboardState(focused);
  const { persistent: panePersistent, detail: paneDetail } = useSessionPaneLayout();
  const paneRight = paneDetail.x + paneDetail.width;
  const sidebarToggle = useSessionSidebarToggleControl();
  const systemBack = useSystemNavigationBack();
  const nativeHeader = floatingHeader && window.barEdge === 'none' && !panePersistent;
  const nativeHeaderHeight = useHeaderHeight();
  const headerGeometry = `${window.width}:${window.height}:${insets.top}:${nativeHeader ? nativeHeaderHeight : 'in-page'}`;
  const [measuredHeader, setMeasuredHeader] = useState<{ geometry: string; height: number } | null>(null);
  const headerHeight = measuredHeader?.geometry === headerGeometry ? measuredHeader.height
    : nativeHeader ? nativeHeaderHeight : insets.top + CHAT_HEADER_MIN_HEIGHT;
  const headerBlurHeight = systemBack ? headerHeight
    : Math.max(headerHeight, nativeHeader ? nativeHeaderHeight : insets.top + navigationChrome.target);
  const stickToBottom = useRef(!messageId && !threadRootId);
  const jumpingToBottom = useRef(false);
  const [jumpTarget, setJumpTargetState] = useState(messageId ?? '');
  const [jumpPass, setJumpPass] = useState(0);
  const pendingLocateTarget = useRef(messageId ?? '');
  const locateGeneration = useRef(0);
  const mentionDwell = useRef(new Map<string, () => void>());
  const setJumpTarget = useCallback((id: string) => {
    locateGeneration.current++;
    pendingLocateTarget.current = id;
    setJumpTargetState(id);
    if (id) setJumpPass(pass => pass + 1);
  }, []);
  const [highlight, setHighlight] = useState<{ id: string; mention: boolean; nonce: number } | null>(null);
  const highlightNonceRef = useRef(0);
  const highlightId = highlight?.id ?? '';
  const highlightNonce = highlight?.nonce ?? 0;
  const highlightIsMention = highlight?.mention ?? false;
  const locatingMention = useRef(false);
  const mentionPositionLocked = useRef(false);
  const positioningGeneration = useRef(-1);
  const estimatedMentionPosition = useRef<{ generation: number; origin: number; completion?: Promise<void> } | null>(null);
  const personalLocate = useRef<string | null>(mentionLocate ? messageId ?? null : null);
  const jumpAttempts = useRef(0);
  const jumpCursor = useRef<number | undefined>(undefined);
  const positionsFromReading = useRef(false);
  const viewportIntent = useRef(0);
  const tailFrame = useRef<number | null>(null);
  const messagePositions = useRef(new Map<string, number>());
  const messageHeights = useRef(new Map<string, number>());
  const returnAnchor = useRef<{ owner: string; reading: BotGroupUnreadWindow; readingMode: boolean; id: string; offset: number } | null>(null);
  const restoreOffset = useRef<{ reading: BotGroupUnreadWindow; readingMode: boolean; offset: number } | null>(null);
  const pauseReadUntilInteraction = useRef(false);
  const tailConfirmation = useRef(0);
  const latestGroup = useMemo(() => {
    if (chat.state.kind !== 'ready') return null;
    const value = chat.state.group;
    const speakers = value.round.speakers.filter(speaker => speaker.threadRootId === (threadRootId ?? null)
      || (!threadRootId && !speaker.sourceMessageId && !speaker.threadRootId));
    return { ...value, round: { ...value.round, speakers } };
  }, [chat.state, threadRootId]);
  const [foreground, setForeground] = useState(() => getSceneAppState() === 'active');
  const viewportOwner = `${user?.id ?? ''}:${accountGeneration}:${deviceId}:${groupId}:${threadRootId ?? 'main'}`;
  const [diagram, setDiagram] = useState<{ owner: string; messageId: string; sourceMessageId: string; sourceContent: string; payload: MessagePayload } | null>(null);
  const readingVisitScope = `${accountGeneration}:${deviceId}:${groupId}:${threadRootId ?? ''}`;
  const stayAtLatestScopeRef = useRef('');
  const sendStayAtLatestRef = useRef<{ scope: string; revision: string | undefined } | null>(null);
  const sendStayAtLatestInterruptedRef = useRef(0);
  const offlineFallbackScopeRef = useRef('');
  if (chat.verified !== false) {
    if (offlineFallbackScopeRef.current === readingVisitScope) offlineFallbackScopeRef.current = '';
  } else if (!chat.online) {
    offlineFallbackScopeRef.current = readingVisitScope;
  }
  const sendTimelineCovered = Boolean(
    drawerCoveringChat || settings || threadsOpen || maskSettings || catchup || inlineFailures !== null || diagram?.owner === viewportOwner,
  );
  if (!foreground || !focused || getSceneAppState() !== 'active' || sendTimelineCovered || chat.verified === false || !chat.online) {
    sendStayAtLatestRef.current = null;
    sendStayAtLatestInterruptedRef.current++;
  }
  const reading = useMemo(() => {
    const win = new BotGroupUnreadWindow();
    if (stayAtLatestScopeRef.current === readingVisitScope
      || sendStayAtLatestRef.current?.scope === readingVisitScope) win.showLatest();
    return win;
  }, [readingVisitScope, latestGroup?.historyRevision]);
  useEffect(() => {
    const sendStayAtLatest = sendStayAtLatestRef.current;
    if (sendStayAtLatest && (sendStayAtLatest.scope !== readingVisitScope || sendStayAtLatest.revision !== latestGroup?.historyRevision)) {
      sendStayAtLatestRef.current = null;
    }
  }, [readingVisitScope, latestGroup?.historyRevision]);
  const page = useSyncExternalStore(reading.subscribe, reading.getSnapshot);
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const tailFloor = latestGroup?.hasMoreBefore ? latestGroup.pageOldestSequence : (latestGroup ? null : undefined);
  const candidateStart = chat.loadReadingPage && !threadRootId && !messageId && latestGroup?.conversationKind !== 'direct'
    ? reading.start(latestGroup, chat.threadMeta?.readSeq ?? latestGroup?.readSequence, chat.verified !== false, tailFloor) : null;
  const offlineFallbackLatched = chat.verified === false && offlineFallbackScopeRef.current === readingVisitScope;
  const start = offlineFallbackLatched ? null : candidateStart;
  readingModeRef.current = start !== null;
  const separate = start !== null && !reading.reachesTail(latestGroup?.messages ?? [], tailFloor);
  const [tailFallback, setTailFallback] = useState<{ reading: BotGroupUnreadWindow; allowed: boolean } | null>(null);
  const loadForward = useCallback(() => {
    if (start === null || !chat.loadReadingPage) return;
    const fetchPage = chat.loadReadingPage;
    if (chat.verified === false) { reading.prefetch(start, fetchPage); return; }
    void reading.load(start, async after => {
      try {
        return await fetchPage(after);
      } catch (error) {
        if (readingRef.current === reading) {
          const transient = isTransientUnreadReadError(error);
          setTailFallback(previous => ({ reading, allowed: transient && (previous?.reading !== reading || previous.allowed) }));
        }
        throw error;
      }
    });
  }, [reading, start, chat.loadReadingPage, chat.verified]);
  const showTail = separate && page.failed && !page.loaded && tailFallback?.reading === reading && tailFallback.allowed;
  const readingFailedUnloaded = separate && page.failed && !page.loaded;
  useEffect(() => {
    if (separate && !page.failed && !page.messages.length) loadForward();
  }, [separate, page, loadForward]);
  useLayoutEffect(() => {
    if (!latestGroup || start === null) return;
    const updates = new Map<string, BotGroupMessageView>();
    for (const message of latestGroup.messages) updates.set(message.id, message);
    for (const message of latestGroup.messageUpdates ?? []) updates.set(message.id, message);
    if (!updates.size) return;
    const deletedIds = new Set<string>();
    for (const [id, message] of updates) {
      if (message.deleted) deletedIds.add(id);
    }
    reading.patchMessages(messages => {
      let changed = false;
      let dropFailureSequence: number | null = null;
      const next: BotGroupMessageView[] = [];
      for (const message of messages) {
        if (dropFailureSequence !== null && message.id.startsWith('execution-failure:') && message.sequence === dropFailureSequence) {
          changed = true;
          continue;
        }
        dropFailureSequence = null;
        if (deletedIds.has(message.id)) {
          dropFailureSequence = message.sequence;
          const tombstone = updates.get(message.id)!;
          if (latestGroup.chatMode === 'topic' && !tombstone.threadRootId && (tombstone.replyCount ?? 0) > 0) {
            next.push({ ...tombstone, sequence: message.sequence });
            if (!message.deleted || message.replyCount !== tombstone.replyCount) changed = true;
          } else changed = true;
          continue;
        }
        let current = message;
        const replacement = updates.get(message.id);
        if (replacement && !replacement.deleted) {
          const candidate: BotGroupMessageView = {
            ...replacement,
            sequence: message.sequence,
            ...(message.serverSequence && !replacement.serverSequence ? { serverSequence: message.serverSequence } : {}),
            ...(message.threadShare?.status === 'available' && replacement.threadShare?.status === 'loading'
              ? { threadShare: message.threadShare } : {}),
            ...((replacement.entryMode ?? latestGroup.chatMode) !== 'topic' && (replacement.replyCount ?? 0) === (message.replyCount ?? 0)
              && message.threadPreview && !replacement.threadPreview && (replacement.replyCount ?? 0) > 0
              ? { threadPreview: message.threadPreview } : {}),
          };
          if (JSON.stringify(candidate) !== JSON.stringify(current)) {
            current = candidate;
            changed = true;
          }
        }
        if (deletedIds.size && current.threadPreview?.replies.some(reply => deletedIds.has(reply.id))) {
          const replies = current.threadPreview.replies.filter(reply => !deletedIds.has(reply.id));
          current = { ...current, threadPreview: replies.length ? { ...current.threadPreview, replies } : undefined };
          changed = true;
        }
        if (current.quote && deletedIds.has(current.quote.messageId) && !current.quote.originalDeleted) {
          current = { ...current, quote: { ...current.quote, originalDeleted: true } };
          changed = true;
        }
        next.push(current);
      }
      return changed ? next : messages;
    });
  }, [latestGroup, reading, start]);
  const group = useMemo(() => !latestGroup || start === null || showTail ? latestGroup : {
    ...latestGroup, hasMoreBefore: reading.before !== null,
    messages: separate ? page.messages : mergeReadingMessages(page.messages, latestGroup.messages),
    plans: [...new Map([...page.plans, ...latestGroup.plans].map(plan => [plan.id, plan])).values()],
    ...(latestGroup.executionFailures !== undefined || page.executionFailures?.length
      ? { executionFailures: mergeBotGroupReadingFailures(latestGroup.messages, latestGroup.executionFailures, page.executionFailures) }
      : {}),
  }, [latestGroup, page, start, separate, reading, showTail]);
  const mask = useGroupPersonalMask(groupId, deviceId, !!group?.serverBacked && group.conversationKind !== 'direct' && (!deviceId || group.supportsPersonalMask === true), chat.act, group);
  const replyControls = BOT_GROUP_PERSONAL_REPLIES_ENABLED && mask.state ? mask : null;
  const latestPreviewVisibility = useScrollViewMessageVisibility(
    `${accountGeneration}:${deviceId}:${groupId}:${threadRootId ?? ''}:latest`,
    useMemo(() => [
      ...(latestGroup?.messages.flatMap(message => [message.id, personalMentionVisibilityKey(message.id)]) ?? []),
    ], [latestGroup?.messages]),
    focused && foreground, floatingHeader ? headerHeight : 0,
  );
  const readingPreviewVisibility = useScrollViewMessageVisibility(
    `${accountGeneration}:${deviceId}:${groupId}:${threadRootId ?? ''}:reading`,
    useMemo(() => start !== null ? [
      ...(group?.messages.flatMap(message => [message.id, personalMentionVisibilityKey(message.id)]) ?? []),
    ] : [], [start, group?.messages]),
    focused && foreground, floatingHeader ? headerHeight : 0,
  );
  const previewVisibility = start !== null ? readingPreviewVisibility : latestPreviewVisibility;
  const mentionScope = JSON.stringify([user?.id, accountGeneration, deviceId, groupId]);
  const dismissedMentions = useSyncExternalStore(mobileMentionDismissals.subscribe, () => mobileMentionDismissals.get(mentionScope));
  const freshMentions = mask.mentions.filter(mention => !dismissedMentions.has(mention.messageId));
  const mentionBatch = JSON.stringify(freshMentions.map(mention => mention.messageId).sort());
  const hintActive = focused && foreground && !threadRootId;
  const persistMentionHint = group?.chatMode === 'topic' && group.conversationKind !== 'direct';
  const mentionVisit = useRef({ scope: mentionScope, active: false, generation: 0, batch: mentionBatch });
  if (mentionVisit.current.scope === mentionScope) mentionVisit.current.batch = mentionBatch;
  const dismissMentionBatch = () => mobileMentionDismissals.dismiss(mentionScope, JSON.parse(mentionBatch) as string[]);
  useEffect(() => {
    const visit = { scope: mentionScope, active: hintActive, generation: mentionVisit.current.generation + 1, batch: mentionBatch };
    mentionVisit.current = visit;
    if (!hintActive || persistMentionHint) return;
    return () => {
      const leaving = JSON.parse(visit.batch) as string[];
      queueMicrotask(() => {
        if (mentionVisit.current === visit || mentionVisit.current.scope !== visit.scope || !mentionVisit.current.active) {
          mobileMentionDismissals.dismiss(mentionScope, leaving);
        }
      });
    };
  }, [mentionScope, hintActive, persistMentionHint]);
  useEffect(() => {
    if (!hintActive || persistMentionHint || mentionBatch === '[]') return;
    const timer = setTimeout(() => mobileMentionDismissals.dismiss(mentionScope, JSON.parse(mentionBatch) as string[]), GROUP_MENTION_HINT_MS);
    return () => clearTimeout(timer);
  }, [mentionScope, hintActive, persistMentionHint, mentionBatch]);
  const openDiagram = useCallback((source: string, message: BotGroupMessageView) => setDiagram({
    owner: viewportOwner, messageId: message.id, sourceMessageId: message.threadShare?.messageId ?? message.id,
    sourceContent: message.threadShare?.content ?? message.content, payload: buildMermaidPayload(source),
  }), [viewportOwner]);
  const closeDiagram = useCallback(() => setDiagram(null), []);
  const diagramMessage = diagram ? group?.messages.find(message => message.id === diagram.messageId) : undefined;
  const sourceResolved = !!diagramMessage && (!diagramMessage.threadShare || diagramMessage.threadShare.status === 'available');
  const diagramInvalid = !!diagram && (chat.state.kind === 'missing' || !!diagramMessage && (diagramMessage.deleted
    || diagramMessage.threadShare?.status === 'unavailable'
    || (diagramMessage.threadShare?.messageId ?? diagramMessage.id) !== diagram.sourceMessageId
    || sourceResolved && (diagramMessage.threadShare?.content ?? diagramMessage.content) !== diagram.sourceContent));
  const diagramAvailable = sourceResolved && !diagramInvalid;
  useEffect(() => { if (diagramInvalid) closeDiagram(); }, [diagramInvalid, closeDiagram]);
  const richContent = useMemo(() => Platform.OS === 'android' ? new RichContentRuntime() : null, [viewportOwner]);
  useEffect(() => () => richContent?.clear(), [richContent]);
  useEffect(() => {
    if (!focused || !foreground) richContent?.clearPending();
  }, [focused, foreground, richContent]);
  useEffect(closeDiagram, [focused, foreground, viewportOwner, closeDiagram]);
  const [awayFromBottom, setAwayFromBottom] = useState<{ owner: string; value: boolean } | null>(null);
  const isAwayFromBottom = awayFromBottom?.owner === viewportOwner && awayFromBottom.value;
  const updateAwayFromBottom = (value: boolean) => setAwayFromBottom(previous =>
    previous?.owner === viewportOwner && previous.value === value ? previous : { owner: viewportOwner, value });
  useEffect(() => {
    continuingRef.current = null; setContinuing(false);
    planPendingRef.current = null;
    setPlanPending(null);
    return () => { continuingRef.current = null; planPendingRef.current = null; };
  }, [viewportOwner]);
  useFocusEffect(useCallback(() => {
    if (deviceId) return;
    continuingRef.current = null; setContinuing(false);
    planPendingRef.current = null;
    setPlanPending(null);
    return () => { continuingRef.current = null; planPendingRef.current = null; };
  }, [viewportOwner, deviceId]));
  const shareScope = `bot-group:${viewportOwner}`;
  const imageSelectionActive = useShareSelectionActive(shareScope);
  useShareSelectionRevision();
  const selectedImages = imageSelectionActive ? shareSelectionStore.getSelectedIds() : undefined;
  const shareableMessages = group?.messages.filter(message => message.kind === 'message' && !message.deleted
    && (!message.threadShare || message.threadShare.status === 'available')
    && (threadRootId ? message.id === threadRootId || message.threadRootId === threadRootId : !message.threadRootId)) ?? [];
  const shareDeliveries = threadRootId ? chat.pending.filter(row => row.chat?.messageId && row.chat.shareToMain && row.chat.shareToMain.state !== 'sent') : [];
  const selectedMessages = shareableMessages.filter(message => selectedImages?.includes(message.id));
  const shareableIds = shareableMessages.map(message => message.id);
  useEffect(() => () => {
    if (shareSelectionStore.isActive(shareScope)) shareSelectionStore.exit();
  }, [shareScope]);
  useEffect(() => {
    if (!focused && shareSelectionStore.isActive(shareScope)) shareSelectionStore.exit();
  }, [focused, shareScope]);
  useEffect(() => {
    if (!shareSelectionStore.isActive(shareScope)) return;
    const exposed = shareSelectionStore.getSelectedIdsInOrder(shareableIds);
    if (exposed.length !== shareSelectionStore.count()) shareSelectionStore.setSelection(exposed);
  }, [imageSelectionActive, shareScope, shareableIds.join('\0')]);
  const [seen, setSeen] = useState<{ owner: string; sequence: string } | null>(null);
  const latestSequence = latestGroup?.messages.reduce((latest, message) => {
    const position = message.serverSequence ?? String(message.sequence);
    return BigInt(position) > BigInt(latest) ? position : latest;
  }, '0') ?? '0';
  if (mainUnread.current.owner !== viewportOwner) mainUnread.current = { owner: viewportOwner };
  const visit = mainUnread.current;
  if (threadRootId && chat.verified !== false) visit.verifiedThreadReadSeq ??= chat.threadMeta?.readSeq;
  const readBefore = threadRootId ? visit.verifiedThreadReadSeq ?? chat.threadMeta?.readSeq : undefined;
  const direct = group?.conversationKind === 'direct';
  const mainGroupTimeline = !direct && !threadRootId;
  const serverGroup = chat.server || group?.serverBacked;
  const needsLocalRead = mainGroupTimeline && !!deviceId && !serverGroup;
  const localReadAt = savedRead?.visit === visit ? savedRead.at
    : needsLocalRead ? peekRemoteResourceReadAt(user?.id ?? '', deviceId, groupId) : undefined;
  const restoringLocalRead = needsLocalRead && localReadAt === undefined;
  useEffect(() => {
    if (!restoringLocalRead) return;
    let active = true;
    void readRemoteResourceReadAt(user?.id ?? '', deviceId, groupId).then(at => {
      if (active) setSavedRead({ visit, at });
    });
    return () => { active = false; };
  }, [visit, restoringLocalRead, user?.id, deviceId, groupId]);
  const waitingForRead = mainGroupTimeline && (serverGroup && chat.online && chat.verified === false
    || restoringLocalRead);
  if (mainGroupTimeline && group && (visit.boundary === undefined
    || serverGroup && visit.throughSequence === undefined && chat.verified !== false)) {
    if (chat.verified !== false) visit.throughSequence ??= BigInt(latestSequence);
    if (!waitingForRead) {
      const throughSequence = visit.throughSequence ?? BigInt(latestSequence);
      const sequence = chat.threadMeta?.readSeq ?? group.readSequence;
      const candidate: BotGroupUnreadBoundary | null = sequence !== undefined
        ? { kind: 'sequence', sequence, throughSequence }
        : needsLocalRead && localReadAt != null
          ? { kind: 'time', at: localReadAt, throughSequence }
          : null;
      if (chat.verified !== false || hasUnreadBotGroupMessages(group.messages, candidate)) {
        if (visit.boundary === undefined && stickToBottom.current && !reading.dismissed) visit.entrySettled = false;
        visit.boundary = candidate;
      }
    }
  }
  const cachedReadSequence = serverGroup && waitingForRead ? chat.threadMeta?.readSeq ?? group?.readSequence : undefined;
  const unreadBoundary = useMemo(() => cachedReadSequence === undefined ? visit.boundary
    : { kind: 'sequence' as const, sequence: cachedReadSequence, throughSequence: BigInt(latestSequence) },
  [cachedReadSequence, latestSequence, visit.boundary]);
  useEffect(() => {
    if (group) setSeen(previous => previous?.owner === viewportOwner ? previous : { owner: viewportOwner, sequence: latestSequence });
  }, [group, viewportOwner, latestSequence]);
  const newMessageCount = botGroupNewMessageCount(group?.messages ?? [], seen?.owner === viewportOwner ? seen.sequence : null, threadRootId);
  const viewport = useRef({ owner: viewportOwner, group, measuredGroup: null as typeof group,
    contentHeight: 0, viewportHeight: 0, offsetY: 0 });
  const processUserScrolling = useRef(false);
  const processLeading = useRef(0);
  const [processLeadingSpace, setProcessLeadingSpace] = useState<number | null>(null);
  const processViewport = useProcessDisclosureViewport(() => viewport.current, () => {
    setProcessLeadingSpace(previous => previous ?? processLeading.current);
    jumpingToBottom.current = false;
    stickToBottom.current = false;
  }, () => {
    setProcessLeadingSpace(null);
  });
  useEffect(processViewport.resume, [group?.round.status, processViewport.resume]);
  if (viewport.current.owner !== viewportOwner) {
    processViewport.resume();
    viewport.current = { owner: viewportOwner, group, measuredGroup: null, contentHeight: 0, viewportHeight: 0, offsetY: 0 };
    mentionPositionLocked.current = false;
    locatingMention.current = false;
    jumpingToBottom.current = false;
    stickToBottom.current = !messageId && !threadRootId;
    messagePositions.current.clear(); messageHeights.current.clear(); returnAnchor.current = null;
    pagingAnchor.current = null;
  } else if (viewport.current.group !== group) {
    if (!viewport.current.group || !group) {
      viewport.current.contentHeight = 0;
      viewport.current.viewportHeight = 0;
      viewport.current.offsetY = 0;
    }
    viewport.current.group = group;
    viewport.current.measuredGroup = null;
  }
  if (group && mainGroupTimeline && !messageId && !visit.entrySettled && !restoringLocalRead && !showTail) {
    const id = findFirstUnreadBotGroupMessageId(group.messages, unreadBoundary, undefined, start !== null && start !== '0');
    if (id !== visit.entryMessageId) {
      visit.entryMessageId = id;
      visit.awaitingEntryLayout = !!id;
      stickToBottom.current = !id;
      if (id) jumpingToBottom.current = false;
    }
    visit.entrySettled = visit.boundary !== undefined && (!separate || page.loaded);
  }
  let earlierThreadPage: number | undefined;
  const verifyingThreadEntry = !!threadRootId && !messageId && chat.verified === false;
  if (group && threadRootId && !direct && !messageId && !visit.entrySettled) {
    const index = readBefore === undefined ? -1 : firstUnreadThreadReplyIndex(group.messages, threadRootId, readBefore);
    const id = index < 0 ? null : group.messages[index]!.id;
    const floor = String(tailFloor);
    if (id && id === visit.entryMessageId && visit.threadEntryFloor !== undefined && visit.threadEntryFloor !== floor) {
      visit.threadEntryRevision = (visit.threadEntryRevision ?? 0) + 1;
      visit.awaitingEntryLayout = true;
    }
    visit.threadEntryFloor = floor;
    if (id !== visit.entryMessageId) {
      visit.entryMessageId = id;
      visit.awaitingEntryLayout = !!id;
      stickToBottom.current = !id;
      if (id) jumpingToBottom.current = false;
    }
    const earlier = readBefore !== undefined && chat.loadOlder && tailFloor != null && BigInt(tailFloor) > BigInt(readBefore) + BigInt(1)
      && (visit.threadPagePending || visit.threadPageCursors?.has(tailFloor) || (visit.threadPageCursors?.size ?? 0) < CHAT_LOAD_MAX_BACKFILL_PAGES)
      ? tailFloor : undefined;
    visit.threadReadDeferred = verifyingThreadEntry
      || earlier !== undefined && (visit.threadPagePending || !visit.threadPageCursors?.has(earlier));
    if (readBefore !== undefined && chat.verified !== false) {
      earlierThreadPage = earlier;
      if (earlier === undefined) visit.entrySettled = true;
    }
  }
  useEffect(() => {
    if (earlierThreadPage === undefined || !focused || !chat.online || chat.loadingOlder || !chat.loadOlder || visit.entrySettled || visit.threadPagePending) return;
    const cursors = visit.threadPageCursors ??= new Set<number>();
    if (cursors.has(earlierThreadPage)) return;
    const requested = earlierThreadPage;
    cursors.add(requested);
    visit.threadPagePending = true;
    let stale = false;
    void chat.loadOlder({ commit: () => mainUnread.current === visit && !visit.entrySettled, stale: () => { stale = true; } }).then(() => {
      visit.threadPagePending = false;
      if (visit.entrySettled || mainUnread.current !== visit) return;
      if (stale) {
        const retries = visit.threadPageRetries ?? 0;
        if (retries >= THREAD_ENTRY_BACKFILL_RETRIES) {
          visit.entrySettled = true;
          return;
        }
        visit.threadPageRetries = retries + 1;
        cursors.delete(requested);
      }
      setThreadPagePass(pass => pass + 1);
    }, () => { visit.threadPagePending = false; visit.entrySettled = true; });
  }, [earlierThreadPage, focused, chat.online, chat.loadingOlder, chat.loadOlder, visit, threadPagePass]);
  const warmLatestViewport = useRef({
    owner: '',
    measuredGroup: null as typeof latestGroup,
    contentHeight: 0,
    viewportHeight: 0,
    offsetY: 0,
    messagePositions: new Map<string, number>(),
    messageHeights: new Map<string, number>(),
  });
  if (warmLatestViewport.current.owner !== viewportOwner) {
    warmLatestViewport.current = {
      owner: viewportOwner,
      measuredGroup: null,
      contentHeight: 0,
      viewportHeight: 0,
      offsetY: 0,
      messagePositions: new Map<string, number>(),
      messageHeights: new Map<string, number>(),
    };
  }
  if (positionsFromReading.current !== readingModeRef.current) {
    positionsFromReading.current = readingModeRef.current;
    if (readingModeRef.current) {
      warmLatestViewport.current.messagePositions = messagePositions.current;
      warmLatestViewport.current.messageHeights = messageHeights.current;
      messagePositions.current = new Map();
      messageHeights.current = new Map();
    } else {
      messagePositions.current = new Map(warmLatestViewport.current.messagePositions);
      messageHeights.current = new Map(warmLatestViewport.current.messageHeights);
    }
  }
  const warmLatestKey = `${viewportOwner}:${latestGroup?.historyRevision ?? ''}`;
  const [warmLatestOwner, setWarmLatestOwner] = useState<string | null>(null);
  const [dismissedReadingOwner, setDismissedReadingOwner] = useState<string | null>(null);
  const messageLayoutRef = useRef<GroupMessageLayout>(() => {});
  const messageUnmountRef = useRef<(id: string) => void>(() => {});
  const latestMessageLayout = useCallback((id: string, y: number, height: number, contentHeight: number) => {
    latestPreviewVisibility.setLayout(id, { y, height: contentHeight });
    if (readingModeRef.current) {
      warmLatestViewport.current.messagePositions.set(id, y);
      warmLatestViewport.current.messageHeights.set(id, height);
    } else {
      messageLayoutRef.current(id, y, height, contentHeight);
    }
  }, [latestPreviewVisibility]);
  const latestOriginals = useMemo(() => new Map<string, NativeMessageView>(), [viewportOwner]);
  const readingOriginals = useMemo(() => new Map<string, NativeMessageView>(), [viewportOwner]);
  const originalPositionRef = useRef<GroupOriginalLayout>(() => {});
  const latestOriginalLayout = useCallback<GroupOriginalLayout>((id, y, height, node) => {
    latestPreviewVisibility.setLayout(personalMentionVisibilityKey(id), { y, height });
    latestOriginals.set(id, node);
    if (!readingModeRef.current) originalPositionRef.current(id, y, height, node);
  }, [latestPreviewVisibility, latestOriginals]);
  const readingOriginalLayout = useCallback<GroupOriginalLayout>((id, y, height, node) => {
    readingPreviewVisibility.setLayout(personalMentionVisibilityKey(id), { y, height });
    readingOriginals.set(id, node);
    if (readingModeRef.current) originalPositionRef.current(id, y, height, node);
  }, [readingPreviewVisibility, readingOriginals]);
  const latestMessageUnmount = useCallback((id: string) => {
    latestOriginals.delete(id);
    latestPreviewVisibility.setLayout(id, { y: 0, height: 0 });
    latestPreviewVisibility.setLayout(personalMentionVisibilityKey(id), { y: 0, height: 0 });
    if (readingModeRef.current) {
      warmLatestViewport.current.messagePositions.delete(id);
      warmLatestViewport.current.messageHeights.delete(id);
    } else {
      messageUnmountRef.current(id);
    }
  }, [latestPreviewVisibility, latestOriginals]);
  const restoringInPlace = restoreOffset.current?.reading === reading && restoreOffset.current.readingMode === (start !== null);
  const restoreTargetMissing = !!jumpTarget && restoreOffset.current !== null && (start !== null || restoringInPlace)
    && !group?.messages.some(row => row.id === jumpTarget && !row.deleted);
  const showLatestWindow = useCallback(() => {
    if (start === null) return;
    readingModeRef.current = false;
    visit.entrySettled = true;
    visit.awaitingEntryLayout = false;
    visit.entryMessageId = null;
    const warmed = warmLatestViewport.current;
    if (latestGroup && warmed.owner === viewportOwner && warmed.measuredGroup?.messages === latestGroup.messages
      && warmed.viewportHeight > 0 && warmed.contentHeight > 0) {
      if (warmLatestOwner === warmLatestKey) setDismissedReadingOwner(viewportOwner);
      viewport.current = {
        owner: viewportOwner,
        group: latestGroup,
        measuredGroup: latestGroup,
        contentHeight: warmed.contentHeight,
        viewportHeight: warmed.viewportHeight,
        offsetY: warmed.offsetY,
      };
      positionsFromReading.current = false;
      messagePositions.current = new Map(warmed.messagePositions);
      messageHeights.current = new Map(warmed.messageHeights);
      if (warmed.contentHeight - warmed.offsetY - warmed.viewportHeight >= STICK_TO_BOTTOM_PX) {
        scrollRef.current?.scrollToEnd({ animated: false });
      }
    }
    stayAtLatestScopeRef.current = readingVisitScope;
    reading.showLatest();
  }, [start, visit, latestGroup, viewportOwner, reading, warmLatestOwner, warmLatestKey, readingVisitScope]);
  useEffect(() => {
    if (dismissedReadingOwner === null) return;
    if (dismissedReadingOwner !== viewportOwner) { setDismissedReadingOwner(null); return; }
    const timer = setTimeout(() => setDismissedReadingOwner(null), 120);
    return () => clearTimeout(timer);
  }, [dismissedReadingOwner, viewportOwner]);
  const canAcknowledge = useCallback(() => !separate && !waitingForRead && focused && getSceneAppState() === 'active'
    && stickToBottom.current && !pauseReadUntilInteraction.current && !mainUnread.current.threadReadDeferred, [separate, waitingForRead, focused]);
  const acknowledge = useCallback(() => {
    if (!canAcknowledge() || !group) return;
    const measured = viewport.current;
    if (measured.owner !== viewportOwner || measured.measuredGroup !== group
      || measured.viewportHeight <= 0 || measured.contentHeight <= 0
      || measured.contentHeight - measured.offsetY - measured.viewportHeight >= STICK_TO_BOTTOM_PX) return;
    setSeen(previous => previous?.owner === viewportOwner && previous.sequence === latestSequence
      ? previous : { owner: viewportOwner, sequence: latestSequence });
    const incoming = group.messages.filter(message => (!threadRootId || message.threadRootId === threadRootId)
      && (message.kind === 'message' || ((message.threadRootId ?? undefined) === threadRootId && isReadableCapabilityNotice(message)))
      && message.isSelf !== true
      && (message.authorKind === 'bot' || (message.authorKind === 'user' && message.isSelf === false))
    );
    if (chat.server && chat.markRead) { void chat.markRead(incoming.map(message => message.id)); return; }
    const at = incoming.reduce((latest, message) => Math.max(latest, message.createdAt), 0);
    if (at > 0) void markRemoteResourceRead(user?.id ?? '', deviceId, groupId, at);
    if (chat.markRead) void chat.markRead(incoming.map(message => message.id));
  }, [canAcknowledge, group, user?.id, deviceId, groupId, viewportOwner, latestSequence, chat.server, chat.markRead, threadRootId]);
  const confirmTail = useCallback(async () => {
    const generation = ++tailConfirmation.current;
    const pending = () => generation === tailConfirmation.current && !readingModeRef.current && !!group && canAcknowledge()
      && viewport.current.owner === viewportOwner && viewport.current.group === group && viewport.current.measuredGroup !== group;
    for (let attempt = 0; attempt < TAIL_MEASURE_ATTEMPTS && pending(); attempt++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (!pending()) return;
      const distance = await measureGroupTailDistance(activeScroll());
      if (!pending()) return;
      if (distance === null) continue;
      if (distance >= STICK_TO_BOTTOM_PX) return;
      viewport.current.measuredGroup = group;
      acknowledge();
    }
  }, [acknowledge, canAcknowledge, group, viewportOwner]);
  const confirmTailRef = useRef(confirmTail);
  confirmTailRef.current = confirmTail;
  useEffect(() => {
    void confirmTail();
    return () => { tailConfirmation.current++; };
  }, [confirmTail, verifyingThreadEntry, foreground]);
  useEffect(() => {
    const frame = requestAnimationFrame(acknowledge);
    const subscription = subscribeSceneAppState(state => {
      if (state !== 'active') {
        sendStayAtLatestRef.current = null;
        sendStayAtLatestInterruptedRef.current++;
      }
      setForeground(state === 'active');
      if (state === 'active') acknowledge();
    });
    setForeground(getSceneAppState() === 'active');
    return () => { cancelAnimationFrame(frame); subscription.remove(); };
  }, [acknowledge, verifyingThreadEntry]);
  const cachedRow = group ? null : readRemoteCollectionCache(`${user?.id ?? ''}:${accountGeneration}`, BOT_GROUP_REMOTE_COLLECTION_ID)
    .find((row) => row.host.deviceId === deviceId && row.item.ref.id === groupId) ?? null;

  const identityFor = useCallback<BotGroupIdentityLookup>((botId, fallbackName = '') => {
    const member = group?.members.find((candidate) => candidate.botId === botId);
    return identity(botId, fallbackName, member);
  }, [group?.members, identity]);

  const navigationState = navigation.getState();
  const previousRoute = navigationState?.routes[navigationState.index - 1];
  const previousParams = previousRoute?.params as { groupId?: string; deviceId?: string; threadRootId?: string } | undefined;
  const previousIsGroup = !!navigationState && previousRoute?.name === navigationState.routes[navigationState.index]?.name && previousParams?.groupId === groupId && (previousParams.deviceId ?? '') === deviceId && !previousParams.threadRootId;
  const backToTaskList = useTaskListBack();
  const returnsToTaskList = sessionReturnsToTaskList({ sessionEntry }, true, !!threadRootId);
  const leave = useCallback(() => {
    if (!threadRootId) {
      if (returnsToTaskList) backToTaskList();
      else goBackGuarded(router);
      return;
    }
    const route = botGroupRoute(host, groupId, sessionEntry);
    const fallback = { ...route, params: { ...route.params, messageId: threadRootId } };
    if (previousIsGroup) { goBackGuarded(router, fallback); return; }
    router.replace(fallback);
  }, [router, threadRootId, previousIsGroup, host, groupId, backToTaskList, returnsToTaskList, sessionEntry]);
  useFocusEffect(useCallback(() => {
    if (!threadRootId && !returnsToTaskList) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { leave(); return true; });
    return () => subscription.remove();
  }, [leave, returnsToTaskList, threadRootId]));

  const hasGroup = group !== null;
  const hasGroupRef = useRef(hasGroup);
  useEffect(() => {
    hasGroupRef.current = hasGroup;
    if (!hasGroup && leaveAfterSettings.current) { leaveAfterSettings.current = false; leave(); }
  }, [hasGroup, leave]);
  const onGroupDeleted = useCallback(() => {
    if (hasGroupRef.current) { leaveAfterSettings.current = true; setSettings(false); } else leave();
  }, [leave]);

  const confirmedHostOffline = !chat.server && chat.hostOffline === true;
  const offlineKey = chat.server ? 'groupChat.server.offline' : 'devices.resources.hostOffline';
  const report = useCallback((error: unknown, fallbackKey: string) => {
    presentNativeInformationalAlert(confirmedHostOffline ? t(offlineKey) : botGroupActionErrorText(t, error, fallbackKey));
  }, [confirmedHostOffline, offlineKey, t]);
  const locateMessage = useCallback((id: string) => {
    viewportIntent.current++;
    pagingAnchor.current = null;
    sendStayAtLatestRef.current = null;
    sendStayAtLatestInterruptedRef.current++;
    mainUnread.current.entrySettled = true;
    mainUnread.current.awaitingEntryLayout = false;
    mainUnread.current.threadEntryHeld = false;
    jumpingToBottom.current = false; stickToBottom.current = false;
    restoreOffset.current = null;
    returnAnchor.current = null;
    jumpAttempts.current = 0;
    locatingMention.current = personalLocate.current === id;
    mentionPositionLocked.current = locatingMention.current;
    if (locatingMention.current && mobileDebugEnabled()) mobileDebugLog('debug', 'scroll', 'personal mention requested', {
      scroll: activeScroll()?.getState().scroll,
    });
    setJumpTarget(id);
  }, [setJumpTarget]);
  useEffect(() => {
    if (!messageId) return;
    if (mentionLocate) {
      personalLocate.current = messageId;
      locatingMention.current = true;
    }
    locateMessage(messageId);
  }, [messageId, notificationResponse, mentionLocate, locateMessage]);
  useEffect(() => {
    if (restoreTargetMissing) {
      if (restoringInPlace) {
        restoreOffset.current = null;
        setJumpTarget('');
      } else if (page.loaded || page.failed) showLatestWindow();
      return;
    }
    if (jumpTarget && separate && !page.messages.some(row => row.id === jumpTarget)) showLatestWindow();
  }, [jumpTarget, separate, page, restoreTargetMissing, restoringInPlace, setJumpTarget, showLatestWindow]);
  const locatePersonalMention = useCallback((mention: ChatMaskMention) => {
    if ((mention.threadRootId ?? '') !== (threadRootId ?? '')) {
      router.push({ pathname: '/companions/groups/[groupId]', params: { groupId, deviceId, deviceName,
        messageId: mention.messageId, mentionLocate: '1', ...(mention.threadRootId ? { threadRootId: mention.threadRootId } : {}),
        ...(sessionEntry ? { sessionEntry } : {}) } } as never);
      return;
    }
    personalLocate.current = mention.messageId;
    locatingMention.current = true;
    locateMessage(mention.messageId);
  }, [threadRootId, router, groupId, deviceId, deviceName, locateMessage, sessionEntry]);
  const positionAtMessage = useCallback((id: string, y: number, node?: NativeMessageView) => {
    if (pendingLocateTarget.current !== id || positioningGeneration.current === locateGeneration.current) return;
    const isMention = personalLocate.current === id;
    const original = previewVisibility.layoutFor(personalMentionVisibilityKey(id));
    const list = activeScroll();
    if (isMention && (!original || original.height <= 0 || !node || !list || viewport.current.viewportHeight <= 0)) return;
    jumpingToBottom.current = false; stickToBottom.current = false;
    const restoring = restoreOffset.current?.offset ?? null;
    restoreOffset.current = null;
    const generation = locateGeneration.current;
    const top = floatingHeader ? headerHeight : 0;
    const readingMode = readingModeRef.current;
    const owner = viewport.current.owner;
    const active = () => generation === locateGeneration.current && viewport.current.owner === owner && list === activeScroll()
      && readingModeRef.current === readingMode;
    const complete = () => {
      if (!active() || restoring !== null) return;
      setHighlight({ id, mention: isMention, nonce: ++highlightNonceRef.current });
    };
    if (isMention && node && list) {
      positioningGeneration.current = generation;
      locatingMention.current = true;
      mentionPositionLocked.current = true;
      const finish = (revealed: boolean) => {
        if (generation !== locateGeneration.current) return;
        locatingMention.current = false;
        personalLocate.current = null;
        if (revealed && active()) complete();
        else mentionPositionLocked.current = false;
        setJumpTarget('');
      };
      const estimate = estimatedMentionPosition.current?.generation === generation ? estimatedMentionPosition.current : undefined;
      void revealNativeGroupOriginal(list, node, top, estimate, () => previewVisibility.layoutFor(personalMentionVisibilityKey(id)),
        active).then(finish, () => finish(false));
    } else {
      if (!active()) return;
      personalLocate.current = null;
      locatingMention.current = false;
      mentionPositionLocked.current = false;
      void list?.scrollToOffset({ offset: Math.max(0, restoring === null ? y - (top + spacing.md) : y - restoring), animated: false });
      complete();
      setJumpTarget('');
    }
  }, [floatingHeader, headerHeight, previewVisibility, setJumpTarget]);
  useEffect(() => {
    if (!highlight) return;
    const owner = viewport.current.owner;
    const timer = setTimeout(() => {
      setHighlight(null);
      if (highlight.mention && mobileDebugEnabled()) requestAnimationFrame(() => {
        if (viewport.current.owner !== owner) return;
        const list = activeScroll();
        const node = (readingModeRef.current ? readingOriginals : latestOriginals).get(highlight.id);
        if (list && node) void logNativeMentionAfterFlash(list, node, floatingHeader ? headerHeight : 0);
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [highlight, floatingHeader, headerHeight, latestOriginals, readingOriginals]);
  const cancelPendingLocate = useCallback((mentionOnly = false) => {
    mentionPositionLocked.current = false;
    if (mentionOnly ? !locatingMention.current : !pendingLocateTarget.current && !locatingMention.current) return;
    personalLocate.current = null;
    locatingMention.current = false;
    if (!mentionOnly) restoreOffset.current = null;
    setJumpTarget('');
  }, [setJumpTarget]);
  useEffect(() => {
    if (!focused) cancelPendingLocate(true);
  }, [focused, viewportOwner, cancelPendingLocate]);
  useEffect(() => () => { locateGeneration.current++; }, []);
  const timelineCovered = drawerCoveringChat || settings || threadsOpen || maskSettings || !!catchup || inlineFailures !== null || (diagramAvailable && diagram?.owner === viewportOwner);
  const nativeModalActive = useHasActiveNativeModal();
  const locatingPersonalMention = Boolean(jumpTarget && personalLocate.current === jumpTarget);
  const markMentionRead = useRef(mask.markRead);
  markMentionRead.current = mask.markRead;
  useEffect(() => {
    const dwell = mentionDwell.current;
    return () => {
      for (const dispose of dwell.values()) dispose();
      dwell.clear();
    };
  }, [viewportOwner, previewVisibility]);
  useEffect(() => {
    const eligible = focused && foreground && !timelineCovered && !nativeModalActive && !imageSelectionActive && !locatingPersonalMention && !mask.error && group;
    const ids = new Set(eligible && group ? group.messages.filter(message => !message.deleted && message.kind === 'message'
      && (!message.threadRootId ? !threadRootId || message.id === threadRootId : message.threadRootId === threadRootId)).map(message => message.id) : []);
    const unread = new Set(mask.mentions.filter(mention => ids.has(mention.messageId)
      && (mention.threadRootId ?? '') === (mention.messageId === threadRootId ? '' : threadRootId ?? '')).map(mention => mention.messageId));
    for (const [id, dispose] of mentionDwell.current) {
      if (!unread.has(id)) { dispose(); mentionDwell.current.delete(id); }
    }
    for (const id of unread) {
      if (mentionDwell.current.has(id)) continue;
      const key = personalMentionVisibilityKey(id);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let read = false;
      const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
      const visible = () => !hasActiveNativeModal() && getSceneAppState() === 'active' && previewVisibility.isReadable(key);
      const update = () => {
        if (!visible()) { cancel(); return; }
        if (read || timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (!visible()) return;
          read = true;
          markMentionRead.current([id]);
        }, GROUP_MENTION_READ_MS);
      };
      const unsubscribe = previewVisibility.subscribeReadable(key, update);
      mentionDwell.current.set(id, () => { cancel(); unsubscribe(); });
      update();
    }
  }, [focused, foreground, timelineCovered, nativeModalActive, imageSelectionActive, locatingPersonalMention, mask.error, mask.mentions, group, threadRootId, previewVisibility, viewportOwner]);

  const loadForJump = useRef(false);
  useEffect(() => {
    if (jumpTarget && pendingLocateTarget.current === jumpTarget && mask.mentions.some(mention => mention.messageId === jumpTarget) && personalLocate.current !== jumpTarget) {
      personalLocate.current = jumpTarget;
      locatingMention.current = true;
      mentionPositionLocked.current = true;
      setJumpPass(pass => pass + 1);
    }
  }, [jumpTarget, mask.mentions]);
  useEffect(() => {
    if (!jumpTarget || pendingLocateTarget.current !== jumpTarget || !group || loadForJump.current) return;
    if (restoreTargetMissing) return;
    if (group.messages.some(message => message.id === jumpTarget && message.deleted)) {
      if (restoreOffset.current === null) presentNativeInformationalAlert(t('groupChat.quote.deleted'));
      restoreOffset.current = null;
      personalLocate.current = null; locatingMention.current = false; mentionPositionLocked.current = false; setJumpTarget('');
      return;
    }
    const localTarget = jumpTarget.startsWith('local:');
    if (localTarget && !chat.pending.some(row => `local:${row.item.clientId}` === jumpTarget)) {
      setJumpTarget('');
      return;
    }
    if (localTarget || group.messages.some(message => message.id === jumpTarget && !message.deleted)) {
      const y = messagePositions.current.get(jumpTarget);
      const top = floatingHeader ? headerHeight : 0;
      if (personalLocate.current === jumpTarget) {
        const original = previewVisibility.layoutFor(personalMentionVisibilityKey(jumpTarget));
        const node = (readingModeRef.current ? readingOriginals : latestOriginals).get(jumpTarget);
        if (original && node && original.height > 0) {
          positionAtMessage(jumpTarget, original.y, node);
          return;
        }
        const generation = locateGeneration.current;
        const owner = viewport.current.owner;
        const timer = setTimeout(() => {
          if (locateGeneration.current !== generation || viewport.current.owner !== owner
            || positioningGeneration.current === generation || estimatedMentionPosition.current?.generation === generation) return;
          const list = activeScroll();
          if (!list) return;
          const state = list.getState();
          const index = (state.data as readonly GroupTimelineEntry[]).findIndex(entry => entry.kind === 'message' && entry.value.id === jumpTarget);
          if (index < 0 || !Number.isFinite(state.scroll)) return;
          const position = state.positionAtIndex(index);
          const size = state.sizeAtIndex(index);
          if (!(state.scrollLength > top)) return;
          const known = Number.isFinite(position) && size > 0;
          const before = known ? position + size <= state.scroll + top : index < state.start;
          const after = known ? position >= state.scroll + state.scrollLength : index > state.end;
          if (!before && !after) return;
          const estimate: { generation: number; origin: number; completion?: Promise<void> } = { generation, origin: state.scroll };
          estimatedMentionPosition.current = estimate;
          const alignTop = size > state.scrollLength - top ? after : before;
          mobileDebugLog('debug', 'scroll', 'personal mention mount estimate', { scroll: state.scroll, index, position, size, alignTop });
          estimate.completion = list.scrollToItem({ item: state.data[index], animated: false, viewPosition: alignTop ? 0 : 1, viewOffset: alignTop ? top : 0 });
          void estimate.completion?.catch(() => {});
        }, 180);
        return () => clearTimeout(timer);
      } else if (y !== undefined) positionAtMessage(jumpTarget, y);
      else scrollToGroupMessage(activeScroll(), jumpTarget, restoreOffset.current?.offset ?? (top + spacing.md));
      return;
    }
    if (chat.verified === false || chat.loadingOlder) return;
    const cursor = tailFloor ?? latestGroup?.messages[0]?.sequence;
    if (jumpAttempts.current === 0 || (personalLocate.current === jumpTarget && cursor !== undefined
      && (jumpCursor.current === undefined || cursor < jumpCursor.current))) {
      jumpCursor.current = cursor;
      jumpAttempts.current = 0;
    }
    if (!group.hasMoreBefore || !latestGroup?.hasMoreBefore || !chat.loadOlder || jumpAttempts.current >= 5) {
      if (restoreOffset.current === null) presentNativeInformationalAlert(t('groupChat.quote.unavailable'));
      restoreOffset.current = null;
      personalLocate.current = null; locatingMention.current = false; mentionPositionLocked.current = false; setJumpTarget(''); return;
    }
    const generation = locateGeneration.current;
    loadForJump.current = true; jumpAttempts.current++;
    void chat.loadOlder().catch(error => {
      if (locateGeneration.current !== generation) return;
      if (restoreOffset.current === null) report(error, 'groupChat.loadFailedTitle');
      restoreOffset.current = null;
      personalLocate.current = null; locatingMention.current = false; mentionPositionLocked.current = false; setJumpTarget('');
    }).finally(() => { loadForJump.current = false; setJumpPass(pass => pass + 1); });
  }, [jumpTarget, group, latestGroup, tailFloor, restoreTargetMissing, chat.verified, chat.loadingOlder, chat.loadOlder, chat.pending, positionAtMessage, report, t, jumpPass, floatingHeader, headerHeight, viewportOwner, setJumpTarget, previewVisibility, latestOriginals, readingOriginals]);

  const rememberGroupPosition = useCallback((fallbackId: string) => {
    const top = viewport.current.offsetY + (floatingHeader ? headerHeight : 0);
    const visible = [...messagePositions.current].filter(([id, y]) =>
      y + (messageHeights.current.get(id) ?? 0) > top).sort((a, b) => a[1] - b[1])[0];
    returnAnchor.current = { owner: viewportOwner, reading, readingMode: readingModeRef.current, id: visible?.[0] ?? fallbackId,
      offset: visible ? visible[1] - viewport.current.offsetY : (floatingHeader ? headerHeight : 0) + spacing.md };
    jumpingToBottom.current = false; stickToBottom.current = false;
    pauseReadUntilInteraction.current = true;
  }, [floatingHeader, headerHeight, viewportOwner, reading]);
  const openThread = useCallback((message: BotGroupMessageView) => {
    if (deviceId || threadRootId || !chat.server || message.threadRootId) return;
    if (message.deleted && (group?.chatMode !== 'topic' || (message.replyCount ?? 0) <= 0)) return;
    rememberGroupPosition(message.id);
    const route = botGroupRoute(host, groupId, sessionEntry);
    router.push({ ...route, params: { ...route.params, threadRootId: message.id } });
  }, [deviceId, threadRootId, chat.server, group?.chatMode, rememberGroupPosition, host, groupId, router, sessionEntry]);
  const groupMessagesRef = useRef(group?.messages);
  groupMessagesRef.current = group?.messages;
  const openTopic = useCallback((rootId: string, target?: string) => {
    if (deviceId || !chat.server) return;
    const root = groupMessagesRef.current?.find(message => message.id === rootId);
    if (root && !target && !threadRootId) { openThread(root); return; }
    if (!threadRootId) rememberGroupPosition(rootId);
    const route = botGroupRoute(host, groupId, sessionEntry);
    router.push({ ...route, params: { ...route.params, threadRootId: rootId, ...(target ? { messageId: target } : {}) } });
  }, [deviceId, chat.server, threadRootId, openThread, rememberGroupPosition, host, groupId, router, sessionEntry]);
  const revealShare = useCallback((target: string | null) => {
    if (!target) return;
    if (!threadRootId) { locateMessage(target); return; }
    const route = botGroupRoute(host, groupId, sessionEntry);
    router.replace({ ...route, params: { ...route.params, messageId: target } });
  }, [threadRootId, locateMessage, host, groupId, router, sessionEntry]);
  const loadOlderReplies = useCallback(() => {
    if (!chat.loadOlder || autoPaging.current || chat.loadingOlder || !group?.hasMoreBefore) return;
    autoPaging.current = true; setOlderError(false); jumpingToBottom.current = false; stickToBottom.current = false;
    const visible = group.messages.filter(message => message.threadRootId === threadRootId)
      .filter(message => (messagePositions.current.get(message.id) ?? -1) + (messageHeights.current.get(message.id) ?? 0) >= viewport.current.offsetY)
      .sort((a, b) => (messagePositions.current.get(a.id) ?? 0) - (messagePositions.current.get(b.id) ?? 0))[0];
    const anchorY = visible ? messagePositions.current.get(visible.id) ?? 0 : 0;
    pagingAnchor.current = visible ? { id: visible.id, y: anchorY, heldY: anchorY, offset: viewport.current.offsetY, owner: viewportOwner,
      ids: new Set(group.messages.map(message => message.id)), sequence: visible.serverSequence ?? String(visible.sequence) } : null;
    void chat.loadOlder().catch(() => { pagingAnchor.current = null; setOlderError(true); })
      .finally(() => { autoPaging.current = false; });
  }, [chat.loadOlder, chat.loadingOlder, group, threadRootId, viewportOwner]);
  useEffect(() => {
    if (!focused || !returnAnchor.current || threadRootId) return;
    const anchor = returnAnchor.current;
    returnAnchor.current = null;
    if (anchor.owner !== viewportOwner) return;
    jumpingToBottom.current = false; stickToBottom.current = false;
    restoreOffset.current = anchor;
    jumpAttempts.current = 0;
    setJumpTarget(anchor.id);
  }, [focused, viewportOwner, threadRootId, setJumpTarget]);

  const hidePending = useRef(false);
  const hideScope = useRef('');
  const currentHideScope = `${groupId}:${deviceId}:${accountGeneration}`;
  hideScope.current = currentHideScope;
  useEffect(() => () => { hideScope.current = ''; }, []);
  const leftScope = useRef('');
  const focusedRef = useRef(focused); focusedRef.current = focused;
  const leaveCurrentChat = useCallback((captured: string) => {
    if (!focusedRef.current || hideScope.current !== captured || leftScope.current === captured) return;
    leftScope.current = captured;
    leave();
  }, [leave]);
  useEffect(() => {
    if (focused && chat.listHidden) leaveCurrentChat(currentHideScope);
  }, [focused, chat.listHidden, currentHideScope, leaveCurrentChat]);
  const actFromSettings: typeof chat.act = async (action, input) => {
    const captured = currentHideScope;
    const receipt = await chat.act(action, input);
    if (action === 'hide' || action === 'leave' || action === 'dissolve') leaveCurrentChat(captured);
    return receipt;
  };
  const removeFromList = async () => {
    if (hidePending.current) return;
    hidePending.current = true;
    const captured = currentHideScope;
    const pinOwner = homeNavigationOwner(user);
    try {
      if (!await showConfirm({ title: t('groupChat.lifecycle.hideOnAllDevices'), message: t('groupChat.lifecycle.hideNote'),
        cancelLabel: t('devices.common.cancel'), confirmLabel: t('groupChat.lifecycle.hideOnAllDevices'), destructive: true }) || hideScope.current !== captured) return;
      await chat.act('hide');
      if (pinOwner) void unpinMobileBotGroup(pinOwner, groupId);
      leaveCurrentChat(captured);
    } catch (error) { if (hideScope.current === captured) presentNativeInformationalAlert(botGroupActionErrorText(t, error, 'groupChat.lifecycle.failed')); }
    finally { hidePending.current = false; }
  };

  const continueRound = useCallback(async () => {
    if (continuingRef.current) return;
    const pending = {}; continuingRef.current = pending;
    setContinuing(true);
    stickToBottom.current = true;
    try { processViewport.resume(); await chat.act('continue'); } catch (error) {
      if (continuingRef.current === pending) report(error, 'groupChat.timeline.continueFailed');
    } finally { if (continuingRef.current === pending) { continuingRef.current = null; setContinuing(false); } }
  }, [processViewport.resume, chat.act, report]);

  const runPlanAction = useCallback(async (action: MobilePlanAction, planId: string, expectedRevision?: number, autoContinue?: boolean) => {
    if (planPendingRef.current) return;
    if (action === 'auto-continue' && !deviceId) return;
    const pending = {}; planPendingRef.current = pending;
    setPlanPending({ planId, action });
    if (action !== 'auto-continue') {
      processViewport.resume();
      stickToBottom.current = true;
    }
    try { await chat.act(`plan-${action}`, action === 'auto-continue'
      ? { planId, autoContinue, ...(expectedRevision !== undefined ? { expectedPlanRevision: expectedRevision } : {}) }
      : { planId, ...(!deviceId ? { expectedRevision } : {}) }); } catch (error) {
      if (planPendingRef.current === pending) report(error, PLAN_ACTION_FAILED[action]);
    } finally {
      if (planPendingRef.current === pending) { planPendingRef.current = null; setPlanPending(null); }
    }
  }, [processViewport.resume, chat.act, deviceId, report]);

  const editPlanStep = useCallback(async (planId: string, step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string, expectedRevision?: number) => {
    if (planPendingRef.current) return;
    const pending = {}; planPendingRef.current = pending;
    setPlanPending({ planId, action: 'edit' });
    try {
      await chat.act('plan-edit', { planId, position: step.position, action, ...(botId ? { botId } : {}),
        ...(action === 'skip' ? { executionId: step.executionId } : {}), ...(!deviceId ? { expectedRevision } : {}) });
    } catch (error) {
      if (planPendingRef.current === pending) report(error, 'groupChat.plan.editFailed');
    } finally {
      if (planPendingRef.current === pending) { planPendingRef.current = null; setPlanPending(null); }
    }
  }, [chat.act, deviceId, report]);

  const shareToMain = useCallback((id: string) => {
    void chat.shareToMain?.(id).catch(error => report(error, 'groupChat.thread.shareFailed'));
  }, [chat.shareToMain, report]);
  const react = useCallback((messageId: string, emoji: string, present: boolean) => {
    const send = chat.react, groupId = group?.id;
    if (!send || !groupId) return;
    let failure: unknown = null;
    toggleReaction(async input => {
      try { await send(input.messageId, input.emoji, input.present); return { ok: true }; }
      catch (error) { failure = error; return { ok: false, errorCode: 'REQUEST_FAILED' }; }
    }, groupId, messageId, emoji, present, {
      onChanged: () => {},
      onFailed: () => { report(failure, 'groupChat.reaction.failed'); chat.reload(); },
    });
  }, [chat.react, chat.reload, group?.id, report]);
  const shareImage = useCallback((id: string) => {
    Keyboard.dismiss(); shareSelectionStore.enter(shareScope, id);
  }, [shareScope]);
  const pendingAction = useCallback((id: string, action: ChatPendingAction) => {
    const perform = () => {
      void chat.pendingAction?.(id, action).catch(error => report(error, 'groupChat.composer.sendFailed'));
    };
    const row = action === 'cancel' ? chat.pending.find(entry => entry.item.clientId === id) : undefined;
    const caption = row?.chat?.input.text;
    if ((row?.uploads?.length || row?.chat?.input.attachments?.length) && caption?.trim()) {
      confirmCancelUpload(t, caption, () => hideScope.current === currentHideScope && focusedRef.current, perform);
    } else perform();
  }, [chat.pendingAction, chat.pending, currentHideScope, report, t]);
  const updateDraftQuote = useCallback((quote: BotGroupQuoteView | null) => {
    replyDraftDirtyRef.current = true;
    replyToRef.current = quote;
    setReplyTo(quote);
    composerRef.current?.syncReplyQuote?.(quote);
    if (draftScope && isMobileAuthOwnerCurrent(replyDraftOwnerRef.current)) {
      saveBotGroupReplyQuoteDraft(draftScope, quote, { immediate: true });
    }
  }, [draftScope]);
  const reply = useCallback((message: BotGroupMessageView) => {
    const original = mobileGroupQuoteSource(message);
    updateDraftQuote(botGroupQuoteFromMessage(original));
    composerRef.current?.replyToAuthor(original.authorBotId);
  }, [updateDraftQuote]);
  const addSelectionQuote = useCallback((quote: BotGroupSelectionQuote) => composerRef.current?.addSelectionQuote(quote), []);
  originalPositionRef.current = (id, y, height, node) => {
    if (pendingLocateTarget.current === id && height > 0 && personalLocate.current === id) positionAtMessage(id, y, node);
  };
  const messageLayout = useCallback((id: string, y: number, height: number, contentHeight: number) => {
    previewVisibility.setLayout(id, { y, height: contentHeight });
    messagePositions.current.set(id, y); messageHeights.current.set(id, height);
    const anchor = pagingAnchor.current;
    if (anchor && (anchor.owner !== viewportOwner || jumpingToBottom.current || stickToBottom.current)) pagingAnchor.current = null;
    else if (anchor && anchor.id === id && y !== anchor.y && group?.messages.some(message => message.threadRootId === threadRootId && !anchor.ids.has(message.id)
      && BigInt(message.serverSequence ?? String(message.sequence)) < BigInt(anchor.sequence))) {
      pagingAnchor.current = null;
      if (viewport.current.offsetY === anchor.offset || !processUserScrolling.current) {
        activeScroll()?.scrollToOffset({ offset: Math.max(0, viewport.current.offsetY + y - anchor.y), animated: false });
      }
    }
    if (jumpTarget === id && personalLocate.current !== id) positionAtMessage(id, y);
    void confirmTailRef.current();
  }, [previewVisibility, group?.messages, threadRootId, viewportOwner, jumpTarget, positionAtMessage]);
  const messageUnmount = useCallback((id: string) => {
    messagePositions.current.delete(id); messageHeights.current.delete(id);
    previewVisibility.setLayout(id, { y: 0, height: 0 });
    previewVisibility.setLayout(personalMentionVisibilityKey(id), { y: 0, height: 0 });
  }, [previewVisibility]);
  const readingMessageUnmount = useCallback((id: string) => {
    readingOriginals.delete(id);
    readingPreviewVisibility.setLayout(id, { y: 0, height: 0 });
    readingPreviewVisibility.setLayout(personalMentionVisibilityKey(id), { y: 0, height: 0 });
    if (readingModeRef.current) messageUnmountRef.current(id);
  }, [readingOriginals, readingPreviewVisibility]);
  messageLayoutRef.current = messageLayout;
  messageUnmountRef.current = messageUnmount;
  const loadOlderMessages = useCallback(() => {
    sendStayAtLatestRef.current = null;
    sendStayAtLatestInterruptedRef.current++;
    jumpingToBottom.current = false; stickToBottom.current = false;
    const fetchPage = chat.loadReadingPage;
    const request = start !== null && !showTail && fetchPage ? reading.loadBefore(before => fetchPage(before, 'before')) : chat.loadOlder?.();
    void request?.catch(error => report(error, 'groupChat.loadFailedTitle'));
  }, [chat.loadOlder, chat.loadReadingPage, start, reading, report, showTail]);

  const topicMode = !direct && group?.chatMode === 'topic';
  const selfMember = group?.members.find(member => member.isSelf);
  const canPostTopic = canPostNewBotGroupTopic({
    chatMode: group?.chatMode,
    topicPostPermission: group?.topicPostPermission,
    viewerRole: selfMember?.role ?? null,
  });
  const threadRootMessage = threadRootId ? group?.messages.find(message => message.id === threadRootId) : undefined;
  const mentionContext = useMemo<BotGroupMentionContextInput>(() => {
    const activeSpeakerIds = (group?.round.speakers ?? [])
      .filter(speaker => (threadRootId ? speaker.threadRootId === threadRootId : !speaker.threadRootId))
      .map(speaker => speaker.botId);
    return {
      mode: threadRootId ? 'thread' : 'group',
      messages: group?.messages ?? [],
      rootMessage: threadRootMessage ?? null,
      quoteMessageId: replyTo?.messageId ?? null,
      quoteAuthorName: replyTo?.authorName ?? null,
      activeSpeakerIds,
      topicText: threadRootId ? null : [group?.name, group?.topic].filter(Boolean).join(' '),
    };
  }, [group?.messages, group?.name, group?.round.speakers, group?.topic, replyTo?.authorName, replyTo?.messageId, threadRootId, threadRootMessage]);
  const rootDeleted = Boolean(threadRootMessage?.deleted);
  const rootLocked = Boolean(threadRootMessage && !threadRootMessage.deleted && threadRootMessage.locked);
  const topicLockAvailable = chat.server || group?.supportsTopicLockManagement === true;
  const topicRenameAvailable = chat.server || group?.supportsTopicRenameManagement === true;
  const [renameTopicTarget, setRenameTopicTarget] = useState<BotGroupMessageView | null>(null);
  const [renamingTopic, setRenamingTopic] = useState(false);

  const composerSlowmodeScope: BotGroupSlowmodeScope = !threadRootId && topicMode ? 'topic_post' : 'message';
  const composerSlowmodeSeconds = group ? activeBotGroupSlowmodeSeconds({
    supportsSlowmode: group.supportsSlowmode,
    chatMode: group.chatMode,
    threadRootId: threadRootId ?? null,
    slowmodeSeconds: group.slowmodeSeconds,
    topicPostSlowmodeSeconds: group.topicPostSlowmodeSeconds,
    viewerRole: selfMember?.role ?? null,
    viewerActorKind: selfMember?.actorKind ?? 'human',
  }) : 0;
  const composerSlowmodeSelfLastSentAt = useMemo(() => {
    if (!group || composerSlowmodeSeconds <= 0) return null;
    let latest = 0;
    for (const candidate of group.messages) {
      if (candidate.deleted || candidate.kind !== 'message' || candidate.isSelf !== true) continue;
      if (composerSlowmodeScope === 'topic_post' ? Boolean(candidate.threadRootId) : (topicMode && !candidate.threadRootId)) continue;
      if (candidate.createdAt > latest) latest = candidate.createdAt;
    }
    return latest > 0 ? latest : null;
  }, [group, composerSlowmodeScope, composerSlowmodeSeconds, topicMode]);

  const toggleLockTopic = useCallback((message: BotGroupMessageView) => {
    if (!topicLockAvailable || !message.canLock) return;
    void (async () => {
      try {
        await chat.act('lockTopic', { messageId: message.id, locked: !message.locked });
      } catch (error) {
        report(error, 'groupChat.thread.lockTopicFailed');
      }
    })();
  }, [chat, report, topicLockAvailable]);

  const openRenameTopic = useCallback((message: BotGroupMessageView) => {
    if (!topicRenameAvailable || !message.canRenameTopic) return;
    setRenameTopicTarget(message);
  }, [topicRenameAvailable]);

  const confirmRenameTopic = useCallback((nextTitle: string) => {
    const target = renameTopicTarget;
    if (!target || !topicRenameAvailable || renamingTopic) return;
    setRenamingTopic(true);
    void (async () => {
      try {
        await chat.act('renameTopic', { messageId: target.id, title: nextTitle });
        setRenameTopicTarget(null);
      } catch (error) {
        report(error, 'groupChat.thread.renameTopicFailed');
      } finally {
        setRenamingTopic(false);
      }
    })();
  }, [chat, renameTopicTarget, renamingTopic, report, topicRenameAvailable]);

  const deleteMessage = useCallback((message: BotGroupMessageView) => {
    if (!chat.server || !message.canDelete) return;
    const isTopicRoot = topicMode && !message.threadRootId;
    void (async () => {
      const ok = await showConfirm({
        title: t(isTopicRoot ? 'groupChat.thread.deleteTopicTitle' : 'groupChat.thread.deleteMessageTitle'),
        message: t(isTopicRoot ? 'groupChat.thread.deleteTopicMessage' : 'groupChat.thread.deleteMessageBody'),
        cancelLabel: t('devices.common.cancel'),
        confirmLabel: t('groupChat.thread.deleteMessageConfirm'),
        destructive: true,
      });
      if (!ok) return;
      try {
        await chat.act('deleteMessage', { messageId: message.id });
      } catch (error) {
        report(error, 'groupChat.errors.messageDeleteForbidden');
      }
    })();
  }, [chat, report, t, topicMode]);

  const followSentMessageRef = useRef<(beforeVerification: boolean, sendScope: string, canProtectSend: boolean, pinLatestForOfflineSend: boolean) => void>(() => {});
  followSentMessageRef.current = (beforeVerification, sendScope, canProtectSend, pinLatestForOfflineSend) => {
    if (restoreOffset.current !== null) {
      restoreOffset.current = null;
      setJumpTarget('');
    }
    if (separate) showLatestWindow();
    else if (candidateStart !== null || beforeVerification) {
      if (beforeVerification) {
        visit.entrySettled = true;
        visit.awaitingEntryLayout = false;
        visit.entryMessageId = null;
      }
      stayAtLatestScopeRef.current = readingVisitScope;
      reading.showLatest();
    } else if (mainGroupTimeline && chat.server) {
      if (pinLatestForOfflineSend && sendScope === readingVisitScope) stayAtLatestScopeRef.current = readingVisitScope;
      else if (canProtectSend && sendScope === readingVisitScope && foreground && focused && getSceneAppState() === 'active'
        && !timelineCovered && !sendTimelineCovered && chat.online && chat.verified !== false) {
        sendStayAtLatestRef.current = { scope: readingVisitScope, revision: latestGroup?.historyRevision };
      }
    }
    if (beforeVerification) stickToBottom.current = true;
  };
  const settleThreadEntry = useCallback(() => {
    if (!threadRootId) return;
    mainUnread.current.entrySettled = true;
    mainUnread.current.awaitingEntryLayout = false;
    mainUnread.current.threadEntryHeld = false;
    mainUnread.current.threadReadDeferred = false;
  }, [threadRootId]);
  const clearSentReplyQuote = useCallback((quote: BotGroupQuoteView) => {
    if (screenMountedRef.current && replyToRef.current === quote) {
      replyDraftDirtyRef.current = false;
      replyToRef.current = null;
      setReplyTo(null);
      composerRef.current?.syncReplyQuote?.(null);
    }
  }, []);
  const send = async (input: BotGroupSendInput) => {
    settleThreadEntry();
    pauseReadUntilInteraction.current = false;
    processViewport.resume();
    if (!waitingForRead) stickToBottom.current = true;
    const intent = viewportIntent.current;
    const sendProtectEpoch = sendStayAtLatestInterruptedRef.current;
    const pinLatestForOfflineSend = !chat.online || offlineFallbackLatched;
    const sendScope = readingVisitScope;
    const quote = input.quote !== undefined ? input.quote : replyToRef.current;
    try {
      if (rootLocked) throw new Error('TOPIC_LOCKED');
      if (!threadRootId && topicMode && !canPostTopic) throw new Error('TOPIC_POST_FORBIDDEN');
      if (input.mentions.all && group && !canMentionAllInBotGroup(group)) throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
      if (input.mentions.allBots && !group?.supportsMentionAudiences) throw new Error('ALL_BOTS_MENTION_DISABLED');
      noteLocalSend(input.clientId);
      await chat.act('send', {
        text: input.text,
        ...(input.pluginCard ? { pluginCard: input.pluginCard } : {}),
        ...(!threadRootId && input.title ? { title: input.title } : {}),
        mentions: input.mentions,
        clientId: input.clientId,
        ...(quote ? { quote: threadRootId && chat.server ? quote : { messageId: quote.messageId } } : {}),
        ...(threadRootId && !topicMode && input.alsoSendToMain ? { alsoSendToMain: true } : {}),
        ...(input.division ? { division: true } : {}),
        ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
        ...(input.pendingUploads?.length ? { pendingUploads: input.pendingUploads } : {}),
        ...(input.attachmentOrder ? { attachmentOrder: input.attachmentOrder } : {}),
        ...(input.onUploadsCommitted ? { onUploadsCommitted: input.onUploadsCommitted } : {}),
      });
      if (viewportIntent.current === intent) {
        followSentMessageRef.current(
          waitingForRead,
          sendScope,
          sendStayAtLatestInterruptedRef.current === sendProtectEpoch,
          pinLatestForOfflineSend,
        );
      }
      if (quote) clearSentReplyQuote(quote);
      else if (screenMountedRef.current && !replyToRef.current) replyDraftDirtyRef.current = false;
    } catch (error) {
      report(error, 'groupChat.composer.sendFailed');
      throw error;
    }
  };

  const sendRichAnswer = useCallback(async (text: string, sourceMessage?: Pick<BotGroupMessageView, 'authorKind' | 'authorBotId'>) => {
    if (!group || rootLocked || group.archived || group.dissolvedAt || (!chat.online && !chat.canQueue)) return false;
    settleThreadEntry();
    stickToBottom.current = true;
    try {
      const clientId = randomUUID();
      noteLocalSend(clientId);
      await chat.act('send', { text, clientId,
        mentions: botGroupRichAnswerMentions({ direct, assistantEnabled: group.assistantEnabled, authorKind: sourceMessage?.authorKind, authorBotId: sourceMessage?.authorBotId, members: group.members }),
        skipRootAuthorInference: true });
      return true;
    } catch { return false; }
  }, [group?.archived, group?.dissolvedAt, group?.members, group?.assistantEnabled, direct, rootLocked, chat.online, chat.canQueue, chat.act, settleThreadEntry]);

  const stop = async (scope?: 'all') => {
    if (stopOwnerRef.current !== stopOwner || stopPendingRef.current?.owner === stopOwner) return;
    const attempt = { owner: stopOwner };
    stopPendingRef.current = attempt; setStopAttempt(attempt);
    try { await (scope ? chat.act('stop', { scope }) : chat.act('stop')); }
    catch (error) { if (stopOwnerRef.current === stopOwner) report(error, 'groupChat.composer.stopFailed'); }
    finally {
      if (stopPendingRef.current === attempt) stopPendingRef.current = null;
      if (stopOwnerRef.current === stopOwner) setStopAttempt(current => current === attempt ? null : current);
    }
  };

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const distance = contentSize.height - contentOffset.y - layoutMeasurement.height;
    if (separate && !page.failed && distance <= layoutMeasurement.height) loadForward();
    const atTail = !separate && distance <= 1;
    processViewport.scroll(contentOffset.y, viewport.current.offsetY, processUserScrolling.current, atTail);
    previewVisibility.setViewport(contentOffset.y, layoutMeasurement.height);
    Object.assign(viewport.current, { measuredGroup: group, contentHeight: contentSize.height,
      offsetY: contentOffset.y, viewportHeight: layoutMeasurement.height });
    const atBottom = !separate && distance < STICK_TO_BOTTOM_PX;
    if (!atBottom && processUserScrolling.current) {
      sendStayAtLatestRef.current = null;
      sendStayAtLatestInterruptedRef.current++;
    }
    if (atBottom) jumpingToBottom.current = false;
    if (stickToBottom.current) mentionPositionLocked.current = false;
    if ((tailFrame.current === null || processUserScrolling.current) && !visit.awaitingEntryLayout && !locatingMention.current && !mentionPositionLocked.current) stickToBottom.current = !processViewport.inspecting.current && (jumpingToBottom.current || atBottom);
    updateAwayFromBottom(processViewport.inspecting.current || !atBottom);
    if (visit.entrySettled) visit.threadReadDeferred = false;
    acknowledge();
    if (threadRootId && userScrolled.current && !jumpingToBottom.current && !olderError && contentOffset.y < (messageHeights.current.get(threadRootId) ?? 0) + 160) loadOlderReplies();
  };

  const title = group?.name ?? (cachedRow ? resolveRemoteText(cachedRow.item.display.title, i18n.language) : '');
  const isExternalGroup = !direct && !threadRootId
    && (group?.external === true || cachedRow?.item.display.badges?.some(badge => badge.tone === 'external') === true);
  const externalBadge = isExternalGroup ? <BotGroupExternalBadge /> : undefined;
  const externalLabel = isExternalGroup ? t('groupChat.externalBadge') : '';
  const peer = direct ? group.members.find(member => !member.isSelf) : undefined;
  const memberNames = direct ? '' : group
    ? botGroupMemberNames(group.members, t('groupChat.memberSeparator'))
    : cachedRow?.item.display.subtitle ? resolveRemoteText(cachedRow.item.display.subtitle, i18n.language) : '';
  const memberCount = group ? group.members.length
    : cachedRow?.item.links?.filter((link) => link.rel === BOT_GROUP_MEMBER_LINK_REL).length ?? 0;
  const memberLine = direct || memberCount === 0 ? '' : t('groupChat.memberCount', { count: memberCount });
  const headerMembers = group ? group.members.map((member) => identityFor(member.botId, member.name)) : [];

  const canBrowseThreads = !threadRootId && !deviceId && chat.server && !direct && !!group?.serverBacked;
  const actionableThreads = useMemo(
    () => (canBrowseThreads ? (group?.threads ?? []).filter(thread => isBotGroupThreadActionable(thread) && !mask.mentions.some(mention => mention.threadRootId === thread.rootId)) : []),
    [canBrowseThreads, group?.threads, mask.mentions],
  );
  const threadListMessages = useMemo(
    () => threadsOpen && separate && latestGroup ? mergeReadingMessages(page.messages, latestGroup.messages) : group?.messages,
    [threadsOpen, separate, latestGroup, page.messages, group?.messages],
  );
  const hasUnreadThreads = canBrowseThreads && hasActionableGroupThreads(group?.threads);
  const openThreadsIndex = (filter?: BotGroupThreadFilter) => {
    Keyboard.dismiss();
    if (filter) setThreadListFilter(filter);
    setThreadsOpen(true);
    if (!group?.supportsGroupThreadIndex) chat.backfillThreads?.(mask.threadMessages);
  };
  const threadsButton = canBrowseThreads ? (
    <HomeHeaderGlassButton
      testID="botGroup.threadsButton"
      disabled={!group}
      accessibilityLabel={t('groupChat.thread.openIndex')}
      onPress={() => openThreadsIndex()}
    >
      <View style={styles.threadsButtonIcon}>
        <MessagesSquare size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
        {hasUnreadThreads ? <View style={styles.threadsButtonDot} testID="botGroup.threadsUnreadDot" /> : null}
      </View>
    </HomeHeaderGlassButton>
  ) : undefined;
  const mentionsButton = !direct && !threadRootId && group?.serverBacked && (!deviceId || group.supportsPersonalMask === true) ? (
    <HomeHeaderGlassButton testID="botGroup.mentionsButton" accessibilityLabel={t('groupChat.mask.catchup.title')} onPress={() => setCatchup('unread')}>
      <View style={styles.threadsButtonIcon}>
        <AtSign size={iconSize.lg} strokeWidth={CHAT_HEADER_GLYPH_STROKE} color={colors.textPrimary} />
        {mask.mentions.length > 0 && <View style={styles.threadsButtonDot} testID="botGroup.mentionsUnreadDot" />}
      </View>
    </HomeHeaderGlassButton>
  ) : undefined;
  const threadHeaderTitle = threadRootMessage && !threadRootMessage.deleted && threadRootMessage.title
    ? threadRootMessage.title
    : t('groupChat.thread.title');
  const canRenameThreadRoot = Boolean(
    threadRootId
    && threadRootMessage
    && !threadRootMessage.deleted
    && threadRootMessage.canRenameTopic
    && topicRenameAvailable
    && !group?.archived
    && !group?.dissolvedAt,
  );
  const canLockThreadRoot = Boolean(
    threadRootId
    && threadRootMessage
    && !threadRootMessage.deleted
    && threadRootMessage.canLock
    && topicLockAvailable
    && !group?.archived
    && !group?.dissolvedAt,
  );
  const threadFollow = threadRootId && (chat.followThread || canRenameThreadRoot || canLockThreadRoot)
    ? <BotGroupThreadFollow
      nativeHeader={nativeHeader || systemBack}
      following={chat.threadMeta?.following}
      online={chat.online}
      onChange={chat.followThread}
      onError={error => report(error, 'groupChat.thread.followFailed')}
      onRenameTopic={canRenameThreadRoot && threadRootMessage ? () => openRenameTopic(threadRootMessage) : undefined}
      onToggleLockTopic={canLockThreadRoot && threadRootMessage ? () => toggleLockTopic(threadRootMessage) : undefined}
      topicLocked={rootLocked}
    />
    : undefined;
  const header = imageSelectionActive ? <View style={styles.shareHeader}>
    <Stack.Screen options={HEADER_HIDDEN_OPTIONS} />
    <ShareSelectAllButton busy={imageShareBusy} shareableIds={shareableIds} />
  </View> : systemBack ? <>
    <SystemNavigationBack label={t('shared.back')} onPress={leave} sidebarToggle={sidebarToggle} />
    {threadRootId ? threadFollow : direct ? null : <Stack.Toolbar placement="right">
      {canBrowseThreads ? <Stack.Toolbar.Button icon="bubble.left.and.bubble.right" accessibilityLabel={t('groupChat.thread.openIndex')} disabled={!group} onPress={() => openThreadsIndex()} /> : null}
      <Stack.Toolbar.Button icon="ellipsis" accessibilityLabel={t('groupChat.settings.open')} disabled={!group} onPress={() => setSettings(true)} />
    </Stack.Toolbar>}
    <ChatIdentityHeader testIDPrefix="botGroup" showBack={false} mark={null} additionalAccessory={mentionsButton}
      title={threadRootId ? threadHeaderTitle : title} titleBadge={externalBadge} subtitle={threadRootId ? title : memberLine}
      identityLabel={[title, externalLabel, memberLine].filter(Boolean).join(', ')} onBack={leave}
      controlsReady={!!group} onOpenIdentity={direct || threadRootId ? undefined : () => setSettings(true)} />
  </> : <><ChatIdentityHeader testIDPrefix="botGroup" settingsTestID="botGroup.settingsButton" routeOwnsBackdrop nativeHeader={nativeHeader} sidebarToggle={sidebarToggle}
    mark={threadRootId ? null : peer ? <BotGroupAvatar deviceId={deviceId} identity={identityFor(peer.botId, peer.name)} size={CHAT_HEADER_MARK_SIZE} online={chat.online} /> : <BotGroupDuoAvatar deviceId={deviceId} members={headerMembers} online={chat.online} variant="header"
      working={group?.round.status === 'running'} picture={{ name: title, url: group?.avatarUrl ?? null }} />}
    title={threadRootId ? threadHeaderTitle : title}
    titleBadge={externalBadge}
    additionalAccessory={mentionsButton}
    accessory={threadRootId ? (nativeHeader ? undefined : threadFollow) : threadsButton}
    subtitle={!threadRootId && group?.round.status === 'running' ? t('groupChat.list.running') : threadRootId ? title : memberLine}
    identityLabel={[title, externalLabel, memberLine, memberNames].filter(Boolean).join(', ')}
    identityHint={t('groupChat.settings.open')}
    controlsReady={!!group}
    onBack={leave}
    onOpenSettings={direct || threadRootId ? undefined : () => setSettings(true)}
    settingsLabel={t('groupChat.settings.open')} />{nativeHeader ? threadFollow : null}</>;

  const showOffline = useDelayedConnectionNotice(!!group && confirmedHostOffline);
  const offlineNote = showOffline
    ? <Text accessibilityRole="alert" style={styles.offline} testID="botGroup.offlineNote">{t(offlineKey)}</Text> : null;
  const waitingForEntryPosition = mainGroupTimeline && !messageId && !visit.entrySettled && (restoringLocalRead
    || (serverGroup && chat.online && waitingForRead && cachedReadSequence === undefined));
  const isReading = start !== null;
  useEffect(() => {
    if (!separate || !page.loaded || waitingForEntryPosition || !latestGroup || warmLatestOwner === warmLatestKey) return;
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => setWarmLatestOwner(warmLatestKey));
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [separate, page.loaded, waitingForEntryPosition, latestGroup, warmLatestOwner, warmLatestKey]);
  const showWarmLatest = separate && page.loaded && !waitingForEntryPosition && !!latestGroup && warmLatestOwner === warmLatestKey;
  const latestEntryMessageId = isReading || reading.dismissed ? null : visit.entryMessageId;
  const latestOpenAtEnd = isReading || reading.dismissed || (!messageId && !visit.entryMessageId);
  useLayoutEffect(() => () => {
    if (tailFrame.current !== null) cancelAnimationFrame(tailFrame.current);
    tailFrame.current = null;
  }, [viewportOwner, focused, isReading, latestEntryMessageId]);
  const followLatestLayout = () => {
    const state = scrollRef.current?.getState();
    const measuredViewport = viewport.current;
    if (state?.isAtEnd && measuredViewport.viewportHeight > 0 && measuredViewport.contentHeight > 0
      && measuredViewport.contentHeight - measuredViewport.offsetY - measuredViewport.viewportHeight <= 1) {
      return;
    }
    if (Platform.OS !== 'android' || !mainGroupTimeline) {
      jumpingToBottom.current = true;
      scrollRef.current?.scrollToEnd({ animated: false });
      return;
    }
    if (tailFrame.current !== null) return;
    const intent = viewportIntent.current;
    tailFrame.current = requestAnimationFrame(() => {
      tailFrame.current = null;
      if (intent !== viewportIntent.current || readingModeRef.current || processUserScrolling.current
        || !stickToBottom.current || processViewport.inspecting.current || !scrollRef.current) return;
      const currentState = scrollRef.current.getState();
      const currentViewport = viewport.current;
      if (currentState?.isAtEnd && currentViewport.viewportHeight > 0 && currentViewport.contentHeight > 0
        && currentViewport.contentHeight - currentViewport.offsetY - currentViewport.viewportHeight <= 1) {
        return;
      }
      jumpingToBottom.current = true;
      scrollRef.current.scrollToEnd({ animated: false });
    });
  };
  const latestScrollHandlersRef = useRef({
    onScroll: (_event: NativeSyntheticEvent<NativeScrollEvent>) => {},
    onScrollEndDrag: (_event: NativeSyntheticEvent<NativeScrollEvent>) => {},
    onMomentumScrollBegin: () => {},
    onMomentumScrollEnd: (_event: NativeSyntheticEvent<NativeScrollEvent>) => {},
    onScrollBeginDrag: () => {},
    onLoad: () => {},
    onLayout: (_event: { nativeEvent: { layout: { height: number } } }) => {},
    onContentSizeChange: (_width: number, _height: number) => {},
    onLeadingSpace: (_height: number) => {},
  });
  latestScrollHandlersRef.current = {
    onScroll: event => {
      if (readingModeRef.current) {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        latestPreviewVisibility.setViewport(contentOffset.y, layoutMeasurement.height);
        Object.assign(warmLatestViewport.current, {
          measuredGroup: latestGroup, contentHeight: contentSize.height,
          offsetY: contentOffset.y, viewportHeight: layoutMeasurement.height,
        });
        return;
      }
      richContent?.onScroll();
      onScroll(event);
    },
    onScrollEndDrag: event => {
      if (readingModeRef.current) return;
      onScroll(event);
      processUserScrolling.current = false;
    },
    onMomentumScrollBegin: () => {
      if (!readingModeRef.current) processUserScrolling.current = true;
    },
    onMomentumScrollEnd: event => {
      if (readingModeRef.current) return;
      onScroll(event);
      processUserScrolling.current = false;
    },
    onScrollBeginDrag: () => {
      if (readingModeRef.current) return;
      viewportIntent.current++;
      cancelPendingLocate();
      processUserScrolling.current = true;
      jumpingToBottom.current = false;
      stickToBottom.current = !processViewport.inspecting.current && viewport.current.contentHeight - viewport.current.offsetY - viewport.current.viewportHeight < STICK_TO_BOTTOM_PX;
      pauseReadUntilInteraction.current = false;
      userScrolled.current = true;
      visit.awaitingEntryLayout = false;
      visit.entrySettled = true;
      visit.threadEntryHeld = false;
      visit.threadReadDeferred = false;
    },
    onLoad: () => {
      if (readingModeRef.current) {
        const state = scrollRef.current?.getState();
        if (state && !state.isAtEnd) scrollRef.current?.scrollToEnd({ animated: false });
        return;
      }
      if (!visit.awaitingEntryLayout) return;
      visit.awaitingEntryLayout = false;
      visit.threadEntryHeld = !!threadRootId;
      const positioned = scrollRef.current?.getState();
      if (!separate && positioned?.isAtEnd && !processViewport.inspecting.current) {
        stickToBottom.current = true;
        acknowledge();
      }
    },
    onLayout: event => {
      if (readingModeRef.current) {
        warmLatestViewport.current.viewportHeight = event.nativeEvent.layout.height;
        latestPreviewVisibility.setHeight(event.nativeEvent.layout.height);
        return;
      }
      if (pendingLocateTarget.current && viewport.current.viewportHeight !== event.nativeEvent.layout.height) setJumpPass(pass => pass + 1);
      viewport.current.viewportHeight = event.nativeEvent.layout.height;
      previewVisibility.setHeight(event.nativeEvent.layout.height);
      if (!separate && focused && stickToBottom.current && !processUserScrolling.current
        && viewport.current.contentHeight > event.nativeEvent.layout.height) {
        followLatestLayout();
      }
      updateAwayFromBottom(processViewport.inspecting.current || !stickToBottom.current && viewport.current.contentHeight - viewport.current.offsetY - viewport.current.viewportHeight >= STICK_TO_BOTTOM_PX);
      acknowledge();
    },
    onContentSizeChange: (_width, height) => {
      if (readingModeRef.current) {
        warmLatestViewport.current.contentHeight = height;
        warmLatestViewport.current.measuredGroup = latestGroup;
        scrollRef.current?.scrollToEnd({ animated: false });
        return;
      }
      viewport.current.contentHeight = height;
      viewport.current.measuredGroup = group;
      if (!separate && focused && stickToBottom.current && !processUserScrolling.current) {
        followLatestLayout();
      } else if (jumpTarget && pendingLocateTarget.current === jumpTarget && !messagePositions.current.has(jumpTarget)) {
        if (personalLocate.current !== jumpTarget) scrollToGroupMessage(scrollRef.current, jumpTarget);
      }
      updateAwayFromBottom(processViewport.inspecting.current || !stickToBottom.current && height - viewport.current.offsetY - viewport.current.viewportHeight >= STICK_TO_BOTTOM_PX);
      acknowledge();
    },
    onLeadingSpace: value => {
      if (!readingModeRef.current && !processViewport.inspecting.current) processLeading.current = value;
    },
  };
  const holdPagingAnchor = useCallback((offset?: number) => {
    const anchor = pagingAnchor.current;
    const y = anchor && messagePositions.current.get(anchor.id);
    if (!anchor || y == null) return;
    if (offset !== undefined) {
      viewport.current.offsetY = offset;
      anchor.y += y - anchor.heldY;
    }
    anchor.heldY = y;
  }, []);
  const readingHold = useRef<() => ReadingHold>(() => null);
  readingHold.current = () => focused && (stickToBottom.current || !jumpingToBottom.current)
    && !processUserScrolling.current && !processViewport.inspecting.current && !pendingLocateTarget.current && !visit.awaitingEntryLayout
    ? stickToBottom.current || (showTail && viewport.current.contentHeight - viewport.current.offsetY - viewport.current.viewportHeight < STICK_TO_BOTTOM_PX) ? 'end' : 'line' : null;
  const anchorLatestTimeline = isAwayFromBottom || chat.loadingOlder || Boolean(latestEntryMessageId) || Boolean(jumpTarget);
  const latestTimelineScroll = useMemo<GroupTimelineScrollConfig>(() => ({
    reading: { generation: viewportIntent, hold: () => readingModeRef.current ? null : readingHold.current(),
      onRewrap: offset => { if (!readingModeRef.current) holdPagingAnchor(offset); } },
    entryMessageId: latestEntryMessageId,
    openAtEnd: latestOpenAtEnd,
    entryTopInset: (floatingHeader ? headerHeight : 0) + (threadRootId ? THREAD_ENTRY_CONTEXT_PX : 0),
    holdsEntry: id => id === mainUnread.current.entryMessageId && mainUnread.current.threadEntryHeld === true
      && !mainUnread.current.awaitingEntryLayout && !readingModeRef.current,
    listRef: scrollRef,
    renderScrollComponent: renderGroupScroll,
    onMessageUnmount: latestMessageUnmount,
    alignItemsAtEnd: !threadRootId && processLeadingSpace === null,
    onLeadingSpace: value => latestScrollHandlersRef.current.onLeadingSpace(value),
    header: <View style={{ height: processLeadingSpace ?? 0, marginBottom: -spacing.sm }} />,
    footer: <>
      {processViewport.footerHeight > 0 && <View style={{ height: processViewport.footerHeight, marginTop: -spacing.sm }} />}
    </>,
    props: {
      style: styles.flex,
      contentContainerStyle: [styles.timeline, threadRootId && styles.threadTimeline, floatingHeader && { paddingTop: headerHeight + spacing.md }, processLeadingSpace !== null && { justifyContent: 'flex-start' as const }],
      scrollIndicatorInsets: floatingHeader ? { top: headerHeight } : undefined,
      keyboardShouldPersistTaps: 'handled',
      keyboardDismissMode: 'interactive',
      maintainVisibleContentPosition: chat.server && !threadRootId && anchorLatestTimeline ? { data: true, size: true } : false,
      onScroll: event => latestScrollHandlersRef.current.onScroll(event),
      scrollEventThrottle: 64,
      onScrollEndDrag: event => latestScrollHandlersRef.current.onScrollEndDrag(event),
      onMomentumScrollBegin: () => latestScrollHandlersRef.current.onMomentumScrollBegin(),
      onMomentumScrollEnd: event => latestScrollHandlersRef.current.onMomentumScrollEnd(event),
      onScrollBeginDrag: () => latestScrollHandlersRef.current.onScrollBeginDrag(),
      onLoad: () => latestScrollHandlersRef.current.onLoad(),
      onLayout: event => latestScrollHandlersRef.current.onLayout(event),
      onContentSizeChange: (width, height) => latestScrollHandlersRef.current.onContentSizeChange(width, height),
      testID: 'botGroup.timeline',
    },
  }), [latestEntryMessageId, latestOpenAtEnd, floatingHeader, headerHeight, renderGroupScroll, latestMessageUnmount, threadRootId, processLeadingSpace, processViewport.footerHeight, styles.flex, styles.timeline, styles.threadTimeline, chat.server, anchorLatestTimeline]);
  let body;
  if (chat.state.kind === 'loading' && (confirmedHostOffline || (chat.server && !chat.online))) {
    body = <View style={styles.center}>
      <MainWindowEmptyState centered testID="botGroup.offline" title={t('groupChat.loadFailedTitle')} copy={t(offlineKey)}>
        <View style={styles.emptyActions}>
          <MainWindowActionButton action={{ label: t('shared.back'), onPress: leave, testID: 'botGroup.leave' }} />
        </View>
      </MainWindowEmptyState>
    </View>;
  } else if (chat.state.kind === 'loading') {
    body = <View style={styles.center}><ActivityIndicator color={colors.textSecondary} /></View>;
  } else if (chat.state.kind !== 'ready' || !group) {
    const failed = chat.state.kind === 'error';
    const errorCopyKey = !failed ? 'groupChat.unavailableDescription'
      : !chat.server ? 'groupChat.loadFailedDescription'
      : chat.state.kind === 'error' && chat.state.message === 'CHAT_ENDPOINT_UNAVAILABLE' ? 'groupChat.server.endpointUnavailable' : 'groupChat.server.loadFailed';
    body = <View style={styles.center}>
      <MainWindowEmptyState centered testID={failed ? 'botGroup.loadFailed' : 'botGroup.unavailable'}
        title={t(threadRootId ? 'groupChat.thread.unavailableTitle' : failed ? 'groupChat.loadFailedTitle' : 'groupChat.unavailableTitle')}
        copy={t(errorCopyKey)}>
        <View style={styles.emptyActions}>
          <MainWindowActionButton action={{ label: t('shared.back'), onPress: leave, testID: 'botGroup.leave' }} />
          {!failed && !threadRootId ? <MainWindowActionButton action={{ label: t('groupChat.lifecycle.hideOnAllDevices'), onPress: () => void removeFromList(), testID: 'botGroup.hide' }} /> : null}
          {failed ? <MainWindowActionButton action={{ label: t('devices.resources.retry'), tone: 'primary', onPress: chat.reload, testID: 'botGroup.retry' }} /> : null}
        </View>
      </MainWindowEmptyState>
    </View>;
  } else {
    const groupExecutionAvailable = group.supportsGroupExecution !== false;
    const richSender = groupExecutionAvailable && !imageSelectionActive && !rootLocked && !group.archived && !group.dissolvedAt
      && (chat.online || chat.canQueue) ? sendRichAnswer : undefined;
    const postingRestricted = !threadRootId && topicMode && !canPostTopic;
    const composerEditable = !postingRestricted && !rootLocked && groupExecutionAvailable && (chat.online || !!chat.canQueue) && !group.archived && !group.dissolvedAt
      && (!threadRootId || group.messages.some(message => message.id === threadRootId && !message.deleted));
    const onMentionMember = composerEditable && focused && foreground && !direct && !imageSelectionActive ? mentionMember : undefined;
    const onAddSelectionQuote = composerEditable && !direct && !imageSelectionActive ? addSelectionQuote : undefined;
    const readingTimelineScroll: GroupTimelineScrollConfig = {
      entryMessageId: showTail ? null : visit.entryMessageId, openAtEnd: showTail, entryTopInset: floatingHeader ? headerHeight : 0,
      reading: { generation: viewportIntent, hold: () => readingModeRef.current ? readingHold.current() : null,
        onRewrap: offset => { if (readingModeRef.current) holdPagingAnchor(offset); } },
      listRef: readingScrollRef, renderScrollComponent: renderGroupScroll, onMessageUnmount: readingMessageUnmount,
      alignItemsAtEnd: !threadRootId && processLeadingSpace === null,
      onLeadingSpace: value => { if (!processViewport.inspecting.current) processLeading.current = value; },
      header: <View style={{ height: processLeadingSpace ?? 0, marginBottom: -spacing.sm }} />,
      footer: <>
        {processViewport.footerHeight > 0 && <View style={{ height: processViewport.footerHeight, marginTop: -spacing.sm }} />}
      </>,
      props: {
        style: styles.flex,
        contentContainerStyle: [styles.timeline, threadRootId && styles.threadTimeline, floatingHeader && { paddingTop: headerHeight + spacing.md }, processLeadingSpace !== null && { justifyContent: 'flex-start' as const }],
        scrollIndicatorInsets: floatingHeader ? { top: headerHeight } : undefined, keyboardShouldPersistTaps: 'handled',
        keyboardDismissMode: 'interactive',
        maintainVisibleContentPosition: chat.server && !threadRootId ? { data: true, size: true } : false,
        onScroll: event => { richContent?.onScroll(); onScroll(event); }, scrollEventThrottle: 64,
        onScrollEndDrag: event => { onScroll(event); processUserScrolling.current = false; },
        onMomentumScrollBegin: () => { processUserScrolling.current = true; },
        onMomentumScrollEnd: event => { onScroll(event); processUserScrolling.current = false; },
        onScrollBeginDrag: () => {
          viewportIntent.current++;
          cancelPendingLocate();
          processUserScrolling.current = true;
          jumpingToBottom.current = false;
          stickToBottom.current = !processViewport.inspecting.current && viewport.current.contentHeight - viewport.current.offsetY - viewport.current.viewportHeight < STICK_TO_BOTTOM_PX;
          pauseReadUntilInteraction.current = false;
          userScrolled.current = true;
          visit.awaitingEntryLayout = false;
          if (!showTail) visit.entrySettled = true;
        },
        onLoad: () => {
          if (!visit.awaitingEntryLayout) return;
          visit.awaitingEntryLayout = false;
          const positioned = readingScrollRef.current?.getState();
          if (!separate && positioned?.isAtEnd && !processViewport.inspecting.current) {
            stickToBottom.current = true;
            acknowledge();
          }
        },
        onLayout: event => {
          if (pendingLocateTarget.current && viewport.current.viewportHeight !== event.nativeEvent.layout.height) setJumpPass(pass => pass + 1);
          viewport.current.viewportHeight = event.nativeEvent.layout.height;
          previewVisibility.setHeight(event.nativeEvent.layout.height);
          if (!separate && focused && stickToBottom.current && !processUserScrolling.current
            && viewport.current.contentHeight > event.nativeEvent.layout.height) {
            jumpingToBottom.current = true;
            readingScrollRef.current?.scrollToEnd({ animated: false });
          }
          updateAwayFromBottom(processViewport.inspecting.current || !stickToBottom.current && viewport.current.contentHeight - viewport.current.offsetY - viewport.current.viewportHeight >= STICK_TO_BOTTOM_PX);
          acknowledge();
        },
        onContentSizeChange: (_width, height) => {
          viewport.current.contentHeight = height;
          viewport.current.measuredGroup = group;
          if (!separate && focused && stickToBottom.current && !processUserScrolling.current) {
            jumpingToBottom.current = true;
            readingScrollRef.current?.scrollToEnd({ animated: false });
          } else if (jumpTarget && pendingLocateTarget.current === jumpTarget && !messagePositions.current.has(jumpTarget)) {
            if (personalLocate.current !== jumpTarget) scrollToGroupMessage(readingScrollRef.current, jumpTarget);
          }
          updateAwayFromBottom(processViewport.inspecting.current || !stickToBottom.current && height - viewport.current.offsetY - viewport.current.viewportHeight >= STICK_TO_BOTTOM_PX);
          acknowledge();
        },
        testID: 'botGroup.timeline',
      },
    };
    const commonTimelineProps = {
      onChooseComputer: openGroupSettings,
      onOpenDiagram: openDiagram,
      threadRootId,
      onOpenThread: !threadRootId && !deviceId && chat.server && !direct ? openThread : undefined,
      deviceId,
      online: chat.online,
      identityFor,
      onRetrySource: chat.reload,
      onMentionMember,
      onAddSelectionQuote,
      onOpenTopic: !deviceId && chat.server ? openTopic : undefined,
      onRevealShare: revealShare,
      onShare: chat.shareToMain && !topicMode ? shareToMain : undefined,
      onRenameTopic: topicRenameAvailable && !group.archived && !group.dissolvedAt ? openRenameTopic : undefined,
      onToggleLockTopic: topicLockAvailable && !group.archived && !group.dissolvedAt ? toggleLockTopic : undefined,
      onDeleteMessage: chat.server && !group.archived && !group.dissolvedAt ? deleteMessage : undefined,
      onReact: !deviceId && chat.server && !direct ? react : undefined,
      onLoadReactors: chat.reactors,
      selectedImages,
      imageShareBusy,
      onShareImage: !deviceId && chat.server ? shareImage : undefined,
      sharedReplies: chat.threadMeta?.shares,
      readBefore,
      unreadBoundary,
      olderError,
      highlightId,
      highlightNonce,
      retainMentionId: personalLocate.current === jumpTarget ? jumpTarget : highlightIsMention ? highlightId : undefined,
      onLocateMessage: locateMessage,
      pendingBlocker: chat.server ? chat.pendingBlocker : undefined,
      onPendingAction: pendingAction,
      onReply: groupExecutionAvailable && !rootLocked && (threadRootId ? !direct && !rootDeleted : !topicMode) && (chat.server || group.serverBacked) && !group.archived && !group.dissolvedAt ? reply : undefined,
      resolveMedia,
      resolveServerMedia: chat.media,
      continuing,
      planPending,
      onContinue: continueRound,
      onPlanAction: runPlanAction,
      onEditStep: editPlanStep,
      onInspectFailures: setInlineFailures,
      onRichSend: richSender,
    };
    const showLatestPane = !waitingForEntryPosition && (!isReading || showWarmLatest);
    const showReadingPane = isReading || dismissedReadingOwner === viewportOwner;
    body = <KeyboardAvoidingView
      style={styles.flex}
      enabled={Platform.OS === 'android'}
      behavior={Platform.OS === 'android' || Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {floatingHeader ? null : offlineNote}
      {group.dissolvedAt || group.archived ? (
        <View style={styles.statusBannerInset}>
          <ErrorNotice
            tone="neutral"
            message={t(group.dissolvedAt ? 'groupChat.lifecycle.dissolved' : 'groupChat.thread.archived')}
          />
        </View>
      ) : null}
      <View style={[styles.flex, floatingHeader && { minHeight: headerBlurHeight + HEADER_BLUR_FADE_OUTSIDE }]} testID="botGroup.timelineViewport">
      <ProcessDisclosureViewport.Provider value={processViewport.inspect}>
      <ChatMediaTintColor.Provider value={colors.textPrimary}>
        <SessionQuickSendProvider value={richSender ?? null}>
        <BotGroupWorkArea enabled={groupExecutionAvailable && !imageSelectionActive} onMentionMember={onMentionMember} onStop={stop} stopping={stopping} group={group} deviceId={deviceId} online={chat.online} identityFor={identityFor}
          onError={message => { if (message) presentNativeInformationalAlert(message); }}>
        {workRows => <View style={styles.flex}>
          {showLatestPane && latestGroup ? (
            <View
              key="latest-pane"
              style={[styles.flex, isReading ? styles.hiddenPane : null]}
              pointerEvents={isReading ? 'none' : 'auto'}
              accessibilityElementsHidden={isReading}
              importantForAccessibility={isReading ? 'no-hide-descendants' : 'auto'}
            >
              <MessageListVisibilityContext.Provider value={latestPreviewVisibility}>
              <GroupTimelineScrollContext.Provider value={latestTimelineScroll}>
                <RenderDiagnosticBoundary name="group-latest">
                <BotGroupTimeline
                  key={viewportOwner + '/' + (latestEntryMessageId ? 'entry/' + latestEntryMessageId + '/' + (visit.threadEntryRevision ?? 0) : 'latest')}
                  {...commonTimelineProps}
                  group={latestGroup}
                  earlierRead={false}
                  workRows={imageSelectionActive ? undefined : workRows}
                  active={focused && foreground}
                  pending={chat.pending}
                  onMessageLayout={latestMessageLayout}
                  onOriginalLayout={latestOriginalLayout}
                  loadOlder={threadRootId ? loadOlderReplies : chat.loadOlder}
                  loadingOlder={chat.loadingOlder}
                />
                </RenderDiagnosticBoundary>
              </GroupTimelineScrollContext.Provider>
              </MessageListVisibilityContext.Provider>
            </View>
          ) : !isReading && waitingForEntryPosition ? <ActivityIndicator color={colors.textSecondary} /> : null}
          {showReadingPane ? (
            <View
              key="reading-pane"
              style={[styles.overlayPane, !isReading ? styles.hiddenPane : null]}
              pointerEvents={isReading ? 'auto' : 'none'}
              accessibilityElementsHidden={!isReading}
              importantForAccessibility={isReading ? 'auto' : 'no-hide-descendants'}
            >
              <FrozenPane frozen={!isReading}>
                {readingFailedUnloaded ? <MainWindowActionButton action={{ label: t('groupChat.thread.retryOlder'), onPress: loadForward, testID: 'botGroup.unreadRetry' }} /> : null}
                {!readingFailedUnloaded && !showTail && ((separate && !page.loaded) || waitingForEntryPosition) ? <ActivityIndicator color={colors.textSecondary} /> : null}
                {showTail || !(readingFailedUnloaded || (separate && !page.loaded) || waitingForEntryPosition) ? <MessageListVisibilityContext.Provider value={readingPreviewVisibility}>
                  <GroupTimelineScrollContext.Provider value={readingTimelineScroll}>
                    <RenderDiagnosticBoundary name="group-reading">
                    <BotGroupTimeline
                      key={viewportOwner + '/reading/' + (showTail ? 'tail' : visit.entryMessageId ?? '')}
                      {...commonTimelineProps}
                      group={group}
                      earlierRead={!showTail && start !== null && start !== '0'}
                      unreadBoundary={showTail ? null : unreadBoundary}
                      workRows={imageSelectionActive || separate ? undefined : workRows}
                      active={focused && foreground}
                      pending={separate ? undefined : chat.pending}
                      onMessageLayout={messageLayout}
                      onOriginalLayout={readingOriginalLayout}
                      loadOlder={threadRootId ? loadOlderReplies : chat.loadOlder || start !== null ? loadOlderMessages : undefined}
                      loadingOlder={page.loadingBefore || chat.loadingOlder}
                    />
                    </RenderDiagnosticBoundary>
                  </GroupTimelineScrollContext.Provider>
                  </MessageListVisibilityContext.Provider> : null}
              </FrozenPane>
            </View>
          ) : null}
        </View>}
        </BotGroupWorkArea>
        </SessionQuickSendProvider>
      </ChatMediaTintColor.Provider>
      </ProcessDisclosureViewport.Provider>
      {separate && page.failed && page.loaded ? <MainWindowActionButton action={{ label: t('groupChat.thread.retryOlder'), onPress: loadForward }} /> : null}
      {!imageSelectionActive && (separate || isAwayFromBottom || newMessageCount > 0 || freshMentions.length > 0 || actionableThreads.length > 0) ? <PaneLiveWidth
        active={panePersistent} right={paneRight} style={styles.liveFrame} pointerEvents="box-none"><View
        style={styles.newMessages} pointerEvents="box-none" accessibilityLiveRegion="polite">
        {separate || isAwayFromBottom || newMessageCount > 0 ? <MessageScrollToBottomButton
          hasNewMessages={newMessageCount > 0}
          testID={newMessageCount > 0 ? 'botGroup.newMessages' : 'botGroup.jumpToLatest'}
          dotTestID="botGroup.newMessageDot"
          onPress={() => {
            viewportIntent.current++;
            setJumpTarget('');
            personalLocate.current = null; locatingMention.current = false; mentionPositionLocked.current = false;
            restoreOffset.current = null;
            returnAnchor.current = null;
            pagingAnchor.current = null;
            pauseReadUntilInteraction.current = false;
            visit.entrySettled = true;
            visit.awaitingEntryLayout = false;
            visit.threadEntryHeld = false;
            visit.threadReadDeferred = false;
            jumpingToBottom.current = true;
            processViewport.resume();
            stickToBottom.current = true;
            updateAwayFromBottom(false);
            if (separate) showLatestWindow();
            else {
              if (candidateStart !== null || waitingForRead) {
                stayAtLatestScopeRef.current = readingVisitScope;
                reading.showLatest();
              }
              activeScroll()?.scrollToEnd({ animated: true });
            }
          }} /> : null}
        {hintActive && freshMentions.length > 0 ? <View style={styles.mentionHint} testID="botGroup.mentionHint">
          <Pressable style={styles.mentionHintAction} testID="botGroup.mentions" accessibilityRole="button"
            accessibilityLabel={t('groupChat.mask.catchup.title')} onPress={() => locatePersonalMention(freshMentions.at(-1)!)}>
            <AtSign size={iconSize.sm} color={colors.textSecondary} />
            <View style={styles.mentionHintDot} />
            <Text style={styles.mentionHintText} numberOfLines={1}>{t('groupChat.mask.catchup.mentionedYou')} · {freshMentions.length}</Text>
          </Pressable>
          <Pressable style={styles.mentionHintClose} testID="botGroup.mentionsDismiss" accessibilityRole="button"
            accessibilityLabel={t('groupChat.thread.dismiss')} onPress={dismissMentionBatch}>
            <X size={iconSize.sm} color={colors.textSecondary} />
          </Pressable>
        </View> : null}
        {actionableThreads.length > 0 ? <MainWindowActionButton density="compact" style={styles.newMessagesButton} action={{
          label: actionableThreads.some(thread => thread.unread.mentioned)
            ? `@ · ${actionableThreads.length}`
            : t(actionableThreads.length === 1 ? 'groupChat.thread.hintOne' : 'groupChat.thread.hintMany', { count: actionableThreads.length }),
          accessibilityLabel: t('groupChat.thread.openIndex'),
          testID: 'botGroup.threadHint',
          onPress: () => {
            if (actionableThreads.length === 1) {
              const single = actionableThreads[0]!;
              openTopic(single.rootId, single.unread.mentioned ? single.lastMention?.messageId : undefined);
            } else {
              openThreadsIndex('mine');
            }
          },
        }} /> : null}
      </View></PaneLiveWidth> : null}
      </View>
      {!imageSelectionActive && shareDeliveries.length ? <ScrollView style={styles.shareDeliveries} nestedScrollEnabled>
        {shareDeliveries.filter(row => row.chat?.shareToMain?.state === 'failed').length > 1 ? <Text style={styles.threadEmpty}>{t('groupChat.thread.shareFailed_many', { count: shareDeliveries.filter(row => row.chat?.shareToMain?.state === 'failed').length })}</Text> : null}
        {shareDeliveries.map(row => <View key={row.item.clientId} style={styles.sharePending} testID={`botGroup.thread.delivery.${row.item.clientId}`}>
        <Text numberOfLines={2} style={styles.threadEmpty}>{row.item.text}</Text>
        <Text style={styles.threadEmpty}>{t(row.suspended ? 'groupChat.thread.shareStopped' : row.chat!.shareToMain!.state === 'pending' ? 'groupChat.thread.posting' : row.chat!.shareToMain!.state === 'unavailable' ? 'groupChat.thread.sourceUnavailable' : 'groupChat.thread.shareFailed')}</Text>
        {row.chat!.shareToMain!.state === 'failed' && !row.suspended ? <MainWindowActionButton density="compact" action={{ label: t('groupChat.thread.retryShare'), onPress: () => { void chat.pendingAction?.(row.item.clientId, 'retry').catch(error => report(error, 'groupChat.thread.shareFailed')); } }} /> : null}
        {row.chat!.shareToMain!.state === 'unavailable' || row.suspended ? <MainWindowActionButton density="compact" action={{ label: t('groupChat.thread.dismiss'), onPress: () => { void chat.pendingAction?.(row.item.clientId, 'dismiss-share').catch(error => report(error, 'groupChat.thread.shareFailed')); } }} /> : null}
      </View>)}
      </ScrollView> : null}
      {!imageSelectionActive && !(threadRootId && rootLocked) && replyTo ? <View style={styles.replyDraft}>
        <View style={styles.replyDraftBody}><BotGroupQuote surface="inline" display={resolveBotGroupQuote(replyTo, group.messages.map(mobileGroupQuoteSource), threadRootId)} onPress={() => locateMessage(replyTo.messageId)} /></View>
        <Pressable accessibilityRole="button" accessibilityLabel={t('message.quote.remove')}
          onPress={() => updateDraftQuote(null)} style={styles.replyDraftClose} testID="botGroup.cancelReply">
          <View pointerEvents="none" style={styles.replyDraftCloseIcon}>
            <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </View>
        </Pressable>
      </View> : null}
      <BotGroupTopicImageShare key={shareScope} selectionScope={shareScope} messages={selectedMessages} allIds={shareableIds}
        members={group.members} identityFor={identityFor} resolveMedia={chat.media} onBusyChange={setImageShareBusy} />
      {groupExecutionAvailable && !imageSelectionActive && !threadRootId && group.assistantDeviceWaits?.length ? <BotGroupAssistantDeviceCard group={group} online={composerEditable} act={chat.act} /> : null}
      {groupExecutionAvailable ? (threadRootId && rootDeleted ? <Text style={styles.offline} testID="botGroup.topicRootDeleted">{t('groupChat.thread.rootDeletedReadOnly')}</Text>
        : (() => {
          const composerHidden = Boolean(selectedImages || (threadRootId && rootLocked));
          return <>
            {!imageSelectionActive && threadRootId && rootLocked ? <View style={styles.lockedBar} testID="botGroup.topicRootLocked">
              <View style={styles.lockedBarLead}>
                <Lock size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
                <Text style={styles.lockedBarText}>{t('groupChat.errors.topicLocked')}</Text>
              </View>
              {threadRootMessage?.canLock && !group.archived && !group.dissolvedAt ? (
                <MainWindowActionButton
                  density="compact"
                  action={{
                    label: t('groupChat.thread.unlockTopic'),
                    disabled: !chat.online,
                    onPress: () => toggleLockTopic(threadRootMessage),
                    testID: 'botGroup.topicRootLocked.unlock',
                  }}
                />
              ) : null}
            </View> : null}
            <PaneLiveWidth
              active={panePersistent}
              right={paneRight}
              style={composerHidden ? styles.hiddenComposer : styles.composerContainer}
              pointerEvents={composerHidden ? 'none' : 'auto'}
              accessibilityElementsHidden={composerHidden}
              importantForAccessibility={composerHidden ? 'no-hide-descendants' : 'auto'}
              testID="botGroup.composerContainer"
            >
              <BotGroupComposer resolveRemoteMedia={resolveMedia} resolveServerMedia={chat.media} ref={composerRef} screenFocused={focused} groupId={group.id} topicId={threadRootId} assistantEnabled={group.assistantEnabled} conversationKind={direct ? 'direct' : undefined} pullThrough={composerPullThrough} allowMentionAll={canMentionAllInBotGroup(group)} allowMentionAllBots={group.supportsMentionAudiences === true && group.allowMentionAllBots === true} mentionContext={mentionContext} topChromeReserve={floatingHeader ? headerBlurHeight + HEADER_BLUR_FADE_OUTSIDE : headerHeight} key={`${viewportOwner}:composer`} topic={!!threadRootId} topicMode={topicMode && !threadRootId} allowAlsoSend={!topicMode} onParticipate={replyControls?.participate} maskIndicator={replyControls?.state?.settings.companionId ? <GroupMaskStatus mask={mask} deviceId={deviceId} onPress={() => setMaskSettings(true)} /> : undefined} members={group.members} identityFor={identityFor} deviceId={deviceId} online={composerEditable} hidden={composerHidden}
              postingNotice={postingRestricted ? <Text style={styles.offline} testID="botGroup.topicManagersOnly">{t('groupChat.composer.managersOnlyTopicNotice')}</Text> : undefined}
              slowmodeSeconds={composerSlowmodeSeconds}
              slowmodeScope={composerSlowmodeScope}
              slowmodeSelfLastSentAt={composerSlowmodeSelfLastSentAt}
              quoteMessageId={replyTo?.messageId}
              replyQuote={replyTo}
              onClearReplyQuote={clearSentReplyQuote}
              incomingShareDestination={threadRootId ? undefined : incomingShareGroupDestination(deviceId, groupId)}
              placeholder={threadRootId ? t('groupChat.thread.placeholder') : topicMode ? t('groupChat.composer.topicPlaceholder') : undefined}
              stopPending={stopping || group.round.status === 'running' && group.round.speakers.length > 0 && group.round.speakers.every(speaker => speaker.stopping || speaker.executionStatus === 'stopping')}
              canStop={group.round.canStop !== false && (!group.serverBacked || group.supportsOwnedStop === true && (chat.server ? group.round.canStop === true
                : chat.state.kind === 'ready' && chat.state.group.round.speakers.some(speaker => canStopBotGroupSpeaker(group, speaker))))} running={!threadRootId && group.round.status === 'running'} planState={threadRootId || group.independentReplies || chat.server ? null : botGroupComposerPlanState(openBotGroupPlan(group), group.replyMode)}
              pluginCardsSupported={!deviceId || group.supportsPluginCards === true}
              attachmentsSupported={group.supportsAttachments === true} supportsOutboxUploadHandoff={chat.server === true} uploadAttachment={chat.uploadAttachment} onSend={send} onStop={stop} />
            </PaneLiveWidth>
          </>;
        })()) : <Text style={styles.offline} testID="botGroup.executionUnavailable">{t('groupChat.server.cloudReadOnly')}</Text>}
      {Platform.OS === 'ios' ? <DockKeyboardBottomSpacer active={focused} restingBottom={insets.bottom}
        keyboardGap={0} /> : null}
    </KeyboardAvoidingView>;
  }

  const screenInsets = {
    paddingTop: floatingHeader ? 0 : insets.top,
    paddingBottom: (Platform.OS === 'ios' && group) || (Platform.OS === 'android' && keyboard.visible) ? 0 : insets.bottom,
    paddingLeft: panePersistent ? 0 : insets.left,
    paddingRight: panePersistent ? 0 : insets.right,
  };
  return <RichContentContext.Provider value={richContent}><View style={[styles.flex, screenInsets]} testID="botGroup.screen">
    {threadRootId ? <Stack.Screen options={stackGestureOptions(previousIsGroup)} /> : null}
    {nativeHeader || systemBack ? null : <Stack.Screen options={HEADER_HIDDEN_OPTIONS} />}
    {floatingHeader ? <>
      <View style={[styles.flex, group ? null : { paddingTop: headerHeight }]}>{body}</View>
      <PaneLiveWidth active={panePersistent} right={paneRight} style={styles.liveFrame} pointerEvents="box-none">
      {headerBlurHeight > 0 ? <SessionHeaderNativeBlur height={headerBlurHeight} fadeInside={CHAT_HEADER_BLUR_FADE_INSIDE} /> : null}
      <View style={[styles.floatingHeader, {
        left: screenInsets.paddingLeft,
        right: screenInsets.paddingRight,
        paddingTop: nativeHeader && !imageSelectionActive ? nativeHeaderHeight : insets.top,
      }]}
        onLayout={(event) => setMeasuredHeader({ geometry: headerGeometry, height: event.nativeEvent.layout.height })}>
        {header}
        {offlineNote}
      </View>
      </PaneLiveWidth>
    </> : <>
      <PaneLiveWidth active={panePersistent} right={paneRight}>{header}</PaneLiveWidth>
      {body}
    </>}
    {group && !direct ? <BotGroupSettingsSheet readOnly={chat.server} visible={settings} group={chat.state.kind === 'ready' ? chat.state.group : group} host={host} identityFor={identityFor} online={chat.online}
      mask={replyControls ?? undefined} onMask={replyControls ? () => { afterSettings.current = 'mask'; setSettings(false); } : undefined}
      onMentionHistory={group.supportsPersonalMentionHistory ? () => { afterSettings.current = 'history'; setSettings(false); } : undefined}
      act={actFromSettings} onClose={() => setSettings(false)}
      onRefresh={chat.reload}
      onClosed={() => {
        if (afterSettings.current === 'mask') setMaskSettings(true);
        if (focused && afterSettings.current === 'history') setCatchup('history');
        afterSettings.current = null;
        if (leaveAfterSettings.current) { leaveAfterSettings.current = false; leave(); }
      }}
      onDeleted={onGroupDeleted} /> : null}
    {canBrowseThreads ? (
      <BotGroupThreadListSheet
        visible={threadsOpen}
        groupId={group?.id}
        historyRevision={group?.historyRevision}
        threadReadSignature={group?.threadReadSignature}
        threadMutationSignature={group?.threadMutationSignature}
        threads={group?.threads ?? []}
        round={chat.state.kind === 'ready' ? chat.state.group.round : undefined}
        selfActorId={group?.selfActorId}
        messages={threadListMessages}
        filter={threadListFilter}
        onFilterChange={setThreadListFilter}
        syncing={chat.threadsSyncing}
        listThreads={group?.supportsGroupThreadIndex ? chat.listThreads : undefined}
        identityFor={identityFor}
        onSelect={(rootId, focusMessageId) => {
          openThreadAfterIndex.current = { rootId, messageId: focusMessageId };
          setThreadsOpen(false);
        }}
        onClose={() => setThreadsOpen(false)}
        onClosed={() => {
          const target = openThreadAfterIndex.current;
          openThreadAfterIndex.current = null;
          if (target) openTopic(target.rootId, target.messageId);
        }}
      />
    ) : null}
    <GroupMaskSettingsSheet visible={maskSettings && !!replyControls} mask={mask} onClose={() => setMaskSettings(false)} />
    <GroupMaskCatchupSheet key={viewportOwner} history={catchup === 'history'} visible={focused && catchupOwner.current === catchupScope && catchup !== null} mask={mask} onClose={() => setCatchup(null)}
      hasOriginalOnScreen={mention => (mention.threadRootId ?? '') === (threadRootId ?? '')
        && !!group?.messages.some(message => message.id === mention.messageId)}
      onLocate={mention => { locateAfterCatchup.current = mention; setCatchup(null); }} onClosed={() => {
        const mention = locateAfterCatchup.current; locateAfterCatchup.current = null;
        if (!mention || !focused || catchupOwner.current !== catchupScope) return;
        locatePersonalMention(mention);
      }} />
      <BotGroupInlineFailureSheet
        visible={inlineFailures !== null}
        members={group?.members ?? []}
        failures={inlineFailures ?? []}
        onClose={() => setInlineFailures(null)}
      />
      <MessagePayloadModal payload={diagramAvailable && focused && foreground && diagram?.owner === viewportOwner ? diagram.payload : null} onClose={closeDiagram} />
      <RenameTopicModal
        visible={renameTopicTarget !== null}
        initialTitle={renameTopicTarget?.title}
        saving={renamingTopic}
        onCancel={() => { if (!renamingTopic) setRenameTopicTarget(null); }}
        onConfirm={confirmRenameTopic}
      />
  </View></RichContentContext.Provider>;
}

const EMPTY_PENDING: readonly DurableOutboxRecord[] = [];

type GroupTimelineEntry = ReturnType<typeof interleaveBotGroupWork<BotGroupMessageView, BotGroupWorkRow>>[number];

function scrollToGroupMessage(list: LegendListRef | null, id: string, viewOffset?: number): void {
  const item = (list?.getState().data as readonly GroupTimelineEntry[] | undefined)
    ?.find(entry => entry.kind === 'message' && entry.value.id === id);
  if (item) list?.scrollToItem({ item, animated: false, viewOffset });
}

function measureGroupWindow(node: unknown): Promise<{ y: number; height: number } | null> {
  return new Promise(resolve => {
    const target = node as { measureInWindow?: (callback: (x: number, y: number, width: number, height: number) => void) => void } | null;
    if (!target?.measureInWindow) { resolve(null); return; }
    const timeout = setTimeout(() => resolve(null), 400);
    try {
      target.measureInWindow((_x, y, width, height) => {
        clearTimeout(timeout);
        resolve(Number.isFinite(y) && width > 0 && height > 0 ? { y, height } : null);
      });
    } catch { clearTimeout(timeout); resolve(null); }
  });
}

async function measureGroupTailDistance(list: LegendListRef | null): Promise<number | null> {
  const state = list?.getState();
  if (!list || !state?.elementAtIndex || !state.data.length) return null;
  const nodes: unknown[] = [];
  for (let index = Math.max(0, state.start ?? 0); index < state.data.length; index++) {
    const node = state.elementAtIndex(index);
    if (!node) return null;
    nodes.push(node);
  }
  const [view, ...rows] = await Promise.all([list.getNativeScrollRef?.(), ...nodes].map(measureGroupWindow));
  const tail = rows.at(-1);
  if (!view || !tail) return null;
  if (rows.some((row, index) => !row || index > 0 && Math.abs(row.y - rows[index - 1]!.y - rows[index - 1]!.height) > 2)) return null;
  return tail.y + tail.height - view.y - view.height;
}

async function revealNativeGroupOriginal(
  list: LegendListRef, node: NativeMessageView, insetTop: number, estimate: { origin: number; completion?: Promise<void> } | undefined,
  layoutFor: () => { y: number; height: number } | undefined,
  active: () => boolean,
): Promise<boolean> {
  const settle = (scroll: Promise<void>) => Promise.race([scroll, new Promise<void>(resolve => setTimeout(resolve, 600))]);
  if (estimate?.completion) await settle(estimate.completion);
  let moved = 0;
  for (let attempt = 0; attempt < 8 && active(); attempt++) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const [message, view] = await Promise.all([measureGroupWindow(node), measureGroupWindow(list.getNativeScrollRef?.())]);
    if (!active() || !view) return false;
    const state = list.getState();
    const layout = layoutFor();
    const viewport = { top: view.y + insetTop, bottom: view.y + view.height };
    const positioned = layout && { y: view.y + layout.y - state.scroll, height: layout.height };
    if ((estimate || moved > 0) && message && positioned && Math.abs(message.y - positioned.y) > 12) {
      mobileDebugLog('debug', 'scroll', 'personal mention awaiting native position', { scroll: state.scroll, y: message.y, expectedY: positioned.y });
      await new Promise<void>(resolve => setTimeout(resolve, 40));
      continue;
    }
    const measured = message ?? positioned;
    if (!measured) return false;
    const original = { top: measured.y, bottom: measured.y + measured.height };
    const reference = estimate?.origin ?? state.scroll;
    const shift = state.scroll - reference;
    const desired = groupMentionRevealDelta({ top: original.top + shift, bottom: original.bottom + shift }, viewport);
    const delta = desired === null ? null : reference + desired - state.scroll;
    if (delta === null) return false;
    mobileDebugLog('debug', 'scroll', 'personal mention geometry', { attempt, original, viewport, scroll: state.scroll, delta, native: !!message });
    if (Math.abs(delta) <= 1) return !!message;
    const offset = Math.max(0, Math.min(state.scroll + delta, state.contentLength - state.scrollLength));
    if (!Number.isFinite(offset)) return false;
    if (Math.abs(offset - state.scroll) <= 1 || moved >= 3) {
      return !!message && hasReadableGroupMention(
        Math.max(0, Math.min(original.bottom, viewport.bottom) - Math.max(original.top, viewport.top)),
        measured.height, viewport.bottom - viewport.top);
    }
    moved++;
    await settle(list.scrollToOffset({ offset, animated: false }));
  }
  return false;
}

async function logNativeMentionAfterFlash(list: LegendListRef, node: NativeMessageView, insetTop: number) {
  const [message, view] = await Promise.all([measureGroupWindow(node), measureGroupWindow(list.getNativeScrollRef?.())]);
  if (message && view) mobileDebugLog('debug', 'scroll', 'personal mention shadow expired', {
    original: { top: message.y, bottom: message.y + message.height },
    viewport: { top: view.y + insetTop, bottom: view.y + view.height },
    scroll: list.getState().scroll,
  });
}

function isReadableCapabilityNotice(message: BotGroupMessageView) {
  return message.kind === 'notice' && message.authorKind === 'bot' && !message.deleted
    && isBotGroupCapabilityNoticeCode(message.capabilityNoticeCode);
}

function firstUnreadThreadReplyIndex(messages: readonly BotGroupMessageView[], threadRootId: string, readBefore: string) {
  return messages.findIndex(message => message.threadRootId === threadRootId && message.isSelf === false
    && (message.kind === 'message' || isReadableCapabilityNotice(message))
    && BigInt(message.serverSequence ?? String(message.sequence)) > BigInt(readBefore));
}

const FrozenPane = memo(
  function FrozenPane({ children }: { frozen: boolean; children: ReactNode }) { return children; },
  (_prev, next) => next.frozen,
);

type GroupTimelineScrollConfig = {
  entryMessageId?: string | null;
  openAtEnd?: boolean;
  entryTopInset: number;
  holdsEntry?: (id: string) => boolean;
  reading: { generation: RefObject<number>; hold(): ReadingHold; onRewrap(offset?: number): void };
  listRef: RefObject<LegendListRef | null>;
  props: Omit<LegendListProps<GroupTimelineEntry>, 'data' | 'renderItem'>;
  renderScrollComponent: LegendListProps<GroupTimelineEntry>['renderScrollComponent'];
  header: ReactNode;
  footer: ReactNode;
  alignItemsAtEnd: boolean;
  onLeadingSpace: (height: number) => void;
  onMessageUnmount: (id: string) => void;
};
const GroupTimelineScrollContext = createContext<GroupTimelineScrollConfig | null>(null);

const mobileMentionDismissals = createGroupMentionDismissals();
const personalMentionVisibilityKey = (id: string) => `personal-mention:${id}`;

type GroupMessageLayout = (id: string, y: number, height: number, contentHeight: number) => void;
type GroupOriginalLayout = (id: string, y: number, height: number, node: NativeMessageView) => void;

type GroupCellGeometry = {
  listRef: RefObject<LegendListRef | null>;
  top: number;
  layout?: GroupMessageLayout;
  originalLayout?: GroupOriginalLayout;
  unmount?: (id: string) => void;
};
const GroupCellLayout = createContext<GroupCellGeometry | null>(null);
type NativeMessageView = ComponentRef<typeof View>;
const GroupCellOriginal = createContext<((node: NativeMessageView) => void) | null>(null);

function BotGroupTimelineCell({ id, itemKey, bottomSpacing = spacing.xl, children }: { id: string; itemKey: string; bottomSpacing?: number; children: ReactNode }) {
  const geometry = useContext(GroupCellLayout);
  const cellRef = useRef<NativeMessageView>(null);
  const original = useRef<{ y: number; height: number; node: NativeMessageView } | null>(null);
  const height = useRef<number | null>(null);
  const latest = useRef(geometry); latest.current = geometry;
  const report = useCallback(() => {
    const current = latest.current;
    const y = current?.listRef.current?.getState().positionByKey(itemKey);
    if (!current || y === undefined || height.current === null) return;
    const cellTop = y + current.top;
    const contentHeight = Math.max(0, height.current - bottomSpacing);
    current.layout?.(id, cellTop, height.current, contentHeight);
    if (original.current) current.originalLayout?.(id, cellTop + original.current.y, original.current.height, original.current.node);
  }, [id, itemKey, bottomSpacing]);
  const reportOriginal = useCallback((node: NativeMessageView) => {
    const cell = cellRef.current;
    if (!cell) return;
    node.measureLayout(cell, (_x, y, _width, h) => {
      if (cellRef.current !== cell) return;
      original.current = { y, height: h, node };
      report();
    }, () => {});
  }, [report]);
  useLayoutEffect(() => {
    report();
    return geometry?.listRef.current?.getState().listenToPosition(itemKey, report);
  }, [itemKey, geometry, report]);
  useLayoutEffect(() => () => latest.current?.unmount?.(id), [id]);
  return <GroupCellOriginal.Provider value={reportOriginal}><View ref={cellRef} collapsable={false} testID={'botGroup.row.' + id} style={{ paddingBottom: bottomSpacing }} onLayout={event => {
    height.current = event.nativeEvent.layout.height;
    report();
  }}>{children}</View></GroupCellOriginal.Provider>;
}

function GroupMessageLocateHighlight({ messageId, continued, nonce }: { messageId: string; continued: boolean; nonce: number }) {
  const styles = useThemedStyles(makeStyles);
  const { colors, mode } = useTheme();
  const reduceMotion = useReduceMotionEnabled();
  const opacity = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  useEffect(() => {
    if (reduceMotion) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(0);
    const fadeIn = Animated.timing(opacity, { toValue: 1, duration: 200, useNativeDriver: true });
    let fadeOut: Animated.CompositeAnimation | null = null;
    fadeIn.start();
    const holdTimer = setTimeout(() => {
      fadeOut = Animated.timing(opacity, { toValue: 0, duration: 640, useNativeDriver: true });
      fadeOut.start();
    }, 1360);
    return () => {
      clearTimeout(holdTimer);
      fadeIn.stop();
      fadeOut?.stop();
    };
  }, [opacity, reduceMotion, nonce]);
  return (
    <Animated.View
      pointerEvents="none"
      testID={`botGroup.highlight.${messageId}`}
      style={[
        styles.locatedMessageHighlight,
        {
          backgroundColor: `${colors.botUnread}${mode === 'dark' ? '29' : '1C'}`,
          opacity,
        },
        continued && { left: BOT_GROUP_MESSAGE_AVATAR_SIZE + REPLY_AVATAR_GAP - spacing.sm },
      ]}
    />
  );
}

function GroupMessageOriginal({ children, highlighted, highlightNonce = 0, continued = false, style, testID, messageId }: {
  children: ReactNode; highlighted?: boolean; highlightNonce?: number; continued?: boolean; style?: import('react-native').StyleProp<import('react-native').ViewStyle>;
  testID?: string; messageId: string;
}) {
  const register = useContext(GroupCellOriginal);
  const ref = useRef<NativeMessageView>(null);
  const measure = useCallback(() => { if (ref.current) register?.(ref.current); }, [register]);
  useLayoutEffect(measure, [measure]);
  return <View ref={ref} collapsable={false} style={style} testID={testID ?? `botGroup.original.${messageId}`} onLayout={measure}>
    {highlighted && <GroupMessageLocateHighlight messageId={messageId} continued={continued} nonce={highlightNonce} />}
    {children}
  </View>;
}

function groupReplyText(item: unknown): string {
  const row = item as GroupTimelineEntry;
  return row.kind === 'message' ? row.value.content : '';
}

function BotGroupVirtualList({ data, extraData, renderItem, keyExtractor, bottomSpacingFor, header, footer, onMessageLayout, onOriginalLayout, retainMentionId, replyKey }: {
  data: GroupTimelineEntry[];
  replyKey(item: unknown): string | null;
  extraData?: unknown;
  renderItem: NonNullable<LegendListProps<GroupTimelineEntry>['renderItem']>;
  keyExtractor: NonNullable<LegendListProps<GroupTimelineEntry>['keyExtractor']>;
  bottomSpacingFor?: (entry: GroupTimelineEntry, index: number) => number;
  header: ReactNode; footer: ReactNode;
  onMessageLayout?: GroupMessageLayout;
  onOriginalLayout?: GroupOriginalLayout;
  retainMentionId?: string;
}) {
  const scroll = useContext(GroupTimelineScrollContext);
  const localRef = useRef<LegendListRef>(null);
  const listRef = scroll?.listRef ?? localRef;
  const [metrics, setMetrics] = useState({ headerSize: 0, footerSize: 0 });
  const contentStyle = StyleSheet.flatten(scroll?.props.contentContainerStyle) ?? {};
  const paddingTop = Number(contentStyle.paddingTop ?? contentStyle.paddingVertical ?? 0);
  const paddingBottom = Number(contentStyle.paddingBottom ?? contentStyle.paddingVertical ?? 0);
  const [top, setTop] = useState(paddingTop);
  const cellLayout = useMemo(() => ({ listRef, top, layout: onMessageLayout, originalLayout: onOriginalLayout, unmount: scroll?.onMessageUnmount }),
    [listRef, top, onMessageLayout, onOriginalLayout, scroll?.onMessageUnmount]);
  const latestScroll = useRef(scroll); latestScroll.current = scroll;
  const entryKey = useRef<string | null>(null);
  const heldEntryOffset = useRef<number | null>(null);
  const updateGeometry = useCallback(() => {
    const state = listRef.current?.getState();
    const baseTopOffset = metrics.headerSize + paddingTop;
    const offset = state ? mobileHistoryTopOffsetAdjustment(state, {
      baseTopOffset, bottomPadding: paddingBottom, footerSize: metrics.footerSize,
    }) : baseTopOffset;
    setTop(offset);
    const current = latestScroll.current;
    current?.onLeadingSpace(Math.max(0, offset - baseTopOffset));
    if (!state || entryKey.current === null || !current?.entryMessageId || !current.holdsEntry?.(current.entryMessageId)) return;
    const position = state.positionByKey(entryKey.current);
    if (position === undefined) return;
    const target = Math.max(0, Math.min(position + offset - current.entryTopInset, state.contentLength - state.scrollLength));
    if (heldEntryOffset.current !== null && Math.abs(target - heldEntryOffset.current) <= 1) return;
    heldEntryOffset.current = target;
    if (Math.abs(target - state.scroll) > 1) void listRef.current?.scrollToOffset({ offset: target, animated: false });
  }, [listRef, metrics, paddingTop, paddingBottom]);
  useLayoutEffect(() => {
    updateGeometry();
    return listRef.current?.getState().listen('totalSize', updateGeometry);
  }, [listRef, updateGeometry]);
  const paneEdge = useSettledPaneEdge();
  const noGeneration = useRef(0);
  const { restore, settle, release, registry } = useSidebarReadingPosition({
    paneEdge: scroll ? paneEdge : undefined,
    viewportKey: '',
    width: paneEdge ?? 0,
    generation: scroll?.reading.generation ?? noGeneration,
    replyKey,
    replyText: groupReplyText,
    rowKey: keyExtractor,
    read: () => {
      const hold = scroll?.reading.hold() ?? null;
      const state = hold && listRef.current?.getState();
      return state && { hold, state,
        top, topInset: 0, bottomInset: 0,
        shift: (delta, target) => {
          listRef.current?.setVisibleContentAnchorOffset(offset => offset + delta);
          scroll?.reading.onRewrap(target);
        } };
    },
    scroll: (offset, animated) => {
      void listRef.current?.scrollToOffset({ offset, animated });
      scroll?.reading.onRewrap(offset);
    },
  });
  useLayoutEffect(() => () => latestScroll.current?.reading.onRewrap(), [paneEdge]);
  const renderCell = useCallback<NonNullable<LegendListProps<GroupTimelineEntry>['renderItem']>>(info => {
    const bottomSpacing = bottomSpacingFor?.(info.item, info.index) ?? spacing.xl;
    return <><SidebarRowLayout />{info.item.kind === 'work'
      ? <View style={{ paddingBottom: bottomSpacing }}>{renderItem(info)}</View>
      : <BotGroupTimelineCell id={info.item.value.id} itemKey={keyExtractor(info.item, info.index)} bottomSpacing={bottomSpacing}>{renderItem(info)}</BotGroupTimelineCell>}</>;
  }, [bottomSpacingFor, keyExtractor, renderItem]);
  const reduceMotion = useReduceMotionEnabled();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;
  const entryMessageId = scroll?.entryMessageId;
  const entryIndex = useMemo(() => entryMessageId
    ? data.findIndex(item => item.kind === 'message' && item.value.id === entryMessageId) : -1, [data, entryMessageId]);
  entryKey.current = entryIndex < 0 ? null : keyExtractor(data[entryIndex]!, entryIndex);
  const retainIndex = retainMentionId ? data.findIndex(item => item.kind === 'message' && item.value.id === retainMentionId) : -1;
  const shouldGateEntryReveal = data.length > 0 && (Boolean(scroll?.openAtEnd) || entryIndex >= 0);
  const initialRevealDoneRef = useRef(!shouldGateEntryReveal);
  const revealOpacity = useRef(new Animated.Value(shouldGateEntryReveal ? 0 : 1)).current;
  const revealFrameRef = useRef<number | null>(null);
  const revealAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const cancelRevealFrame = useCallback(() => {
    if (revealFrameRef.current !== null) {
      cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
  }, []);
  const commitReveal = useCallback(() => {
    if (initialRevealDoneRef.current) return;
    initialRevealDoneRef.current = true;
    cancelRevealFrame();
    if (reduceMotionRef.current !== false) {
      revealOpacity.setValue(1);
      return;
    }
    const anim = Animated.timing(revealOpacity, {
      toValue: 1,
      duration: motionDuration.instant,
      easing: Easing.bezier(...motionEasing.out),
      useNativeDriver: true,
    });
    revealAnimRef.current = anim;
    anim.start((result) => {
      if (revealAnimRef.current !== anim) return;
      revealAnimRef.current = null;
      if (!result?.finished) revealOpacity.setValue(1);
    });
  }, [cancelRevealFrame, revealOpacity]);
  const scheduleRevealAfterLoad = useCallback(() => {
    if (initialRevealDoneRef.current || revealFrameRef.current !== null) return;
    revealFrameRef.current = requestAnimationFrame(() => {
      revealFrameRef.current = null;
      commitReveal();
    });
  }, [commitReveal]);
  useEffect(() => {
    if (initialRevealDoneRef.current) return;
    if (data.length === 0) {
      commitReveal();
      return;
    }
    const timer = setTimeout(commitReveal, GROUP_ENTRY_REVEAL_MAX_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [commitReveal, data.length]);
  useEffect(() => () => {
    cancelRevealFrame();
    const anim = revealAnimRef.current;
    revealAnimRef.current = null;
    anim?.stop();
  }, [cancelRevealFrame]);
  const listHeader = useMemo(() => <View style={LIST_EDGE_STYLE}>{scroll?.header}{header}</View>, [scroll?.header, header]);
  const listFooter = useMemo(() => <View style={LIST_EDGE_STYLE}>{footer}{scroll?.footer}</View>, [footer, scroll?.footer]);
  const listContentStyle = useMemo(() => [contentStyle, { gap: 0, justifyContent: 'flex-start' as const }], [contentStyle]);
  return <GroupCellLayout.Provider value={cellLayout}><SidebarReplyLayouts.Provider value={registry}>
    <Animated.View style={[LIST_FRAME_STYLE, { opacity: revealOpacity }]}>
      <LegendList {...scroll?.props} ref={listRef}
        initialScrollAtEnd={scroll?.openAtEnd} initialScrollIndex={entryIndex < 0 ? undefined : { index: entryIndex, viewOffset: scroll?.entryTopInset }} data={data} extraData={extraData}
        contentContainerStyle={listContentStyle}
        keyExtractor={keyExtractor} renderItem={renderCell}
        renderScrollComponent={scroll?.renderScrollComponent}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
        onMetricsChange={setMetrics} onItemSizeChanged={restore} onTouchStart={release}
        onLoad={info => { scroll?.props.onLoad?.(info); updateGeometry(); scheduleRevealAfterLoad(); }}
        onLayout={event => { scroll?.props.onLayout?.(event); updateGeometry(); }}
        onContentSizeChange={(width, height) => { scroll?.props.onContentSizeChange?.(width, height); updateGeometry(); }}
        alignItemsAtEnd={scroll?.alignItemsAtEnd} maintainScrollAtEnd={false}
        alwaysRender={retainIndex < 0 ? undefined : { indices: [retainIndex] }}
        estimatedItemSize={180} drawDistance={Platform.OS === 'android' ? 360 : 500} recycleItems={false} />
    </Animated.View>
    <SidebarReadingHold settle={settle} />
  </SidebarReplyLayouts.Provider></GroupCellLayout.Provider>;
}

function BotGroupPendingRow({
  queued,
  online,
  blocker,
  sameThread,
  onLocateMessage,
  onOpenTopic,
  onRevealShare,
  onPendingAction,
}: {
  queued: DurableOutboxRecord;
  online: boolean;
  blocker?: { clientId: string; threadRootId?: string };
  sameThread: boolean;
  onLocateMessage?: (id: string) => void;
  onOpenTopic?: (rootId: string, messageId?: string) => void;
  onRevealShare?: (messageId: string | null) => void;
  onPendingAction?: (id: string, action: ChatPendingAction) => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const tooLarge = queued.state === 'failed' && !queued.enqueueStarted && queued.error === 'ATTACHMENT_TOO_LARGE';
  const missingUploads = queued.state === 'queued' && !queued.enqueueStarted
    ? queued.uploads?.filter(upload => !queued.item.attachmentSlots[upload.slot]).length ?? 0 : 0;
  const localKey = pendingSendItemKey(queued.item.clientId);
  const sentAt = localSendStartedAt(localKey);
  const immediate = missingUploads > 0 || queued.state === 'failed' || Boolean(blocker) || !online || sentAt === null;
  const remaining = immediate || sentAt === null ? 0 : sentAt + GROUP_ONLINE_SEND_STATUS_DELAY_MS - Date.now();
  const waiting = remaining > 0;
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting || sentAt === null) return undefined;
    const timer = setTimeout(() => setRevealedKey(localKey), Math.max(0, sentAt + GROUP_ONLINE_SEND_STATUS_DELAY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [localKey, sentAt, waiting]);
  const shown: boolean | 'revealed' = immediate ? true : revealedKey === localKey ? 'revealed' : !waiting;
  if (!shown) return null;
  const content = <PaneRightAnchor><View style={styles.pendingRow} testID={`botGroup.pending.${queued.item.clientId}`}>
    {queued.chat?.messageId || peekUnsavedChatReceiptId(queued) ? <>
      <Text style={styles.pendingText}>{t('message.queue.sent')}</Text>
      {queued.chat?.messageId && !queued.chat.shareToMain && <MainWindowActionButton density="compact" action={{
        testID: `botGroup.pending.dismiss.${queued.item.clientId}`,
        label: t('message.queue.hideLocalReceipt'),
        onPress: () => onPendingAction?.(queued.item.clientId, 'dismiss-receipt'),
      }} />}
    </> : <>
      {blocker && missingUploads > 0 && queued.item.attachmentSlots.length === 1 && (
        <OutboxUploadStatus uploadKey={outboxUploadAdoptionKey(queued, queued.uploads[0]!.slot)}
          renderActive={label => <Text style={styles.pendingText}>{label}</Text>} />
      )}
      {blocker ? <>
        {!sameThread && <Text style={styles.pendingText}>{t('message.queue.waitingForPrevious')}</Text>}
        <MainWindowActionButton density="compact" action={{
          testID: `botGroup.pending.locate.${queued.item.clientId}`,
          label: t(sameThread ? 'message.queue.waitingForPrevious' : blocker.threadRootId ? 'groupChat.thread.open' : 'groupChat.thread.showInGroup'),
          onPress: () => {
            const target = `local:${blocker.clientId}`;
            if (sameThread) onLocateMessage?.(target);
            else if (blocker.threadRootId) onOpenTopic?.(blocker.threadRootId, target);
            else onRevealShare?.(target);
          },
        }} />
      </> : tooLarge ? <Text style={styles.pendingText}>{t('groupChat.errors.attachmentTooLarge')}</Text>
        : missingUploads > 0 ? <Text style={styles.pendingText}>{!online ? t('message.queue.waitingForNetwork')
          : queued.item.attachmentSlots.length === 1
            ? <OutboxUploadStatus uploadKey={outboxUploadAdoptionKey(queued, queued.uploads[0]!.slot)} />
            : t('message.queue.uploadingAttachments', {
                uploaded: queued.item.attachmentSlots.length - missingUploads, total: queued.item.attachmentSlots.length,
              })}</Text>
        : <Text style={styles.pendingText}>{t(queued.enqueueStarted && queued.state !== 'sending' ? 'message.queue.deliveryUnconfirmed'
          : queued.state === 'failed' ? 'message.queue.notSent' : 'message.queue.queued')}</Text>}
      {queued.state === 'failed' && !queued.suspended && !tooLarge ? <MainWindowActionButton density="compact" action={{ label: t('message.queue.retry'), onPress: () => onPendingAction?.(queued.item.clientId, 'retry') }} /> : null}
      {!queued.enqueueStarted && queued.state !== 'sending' ? <MainWindowActionButton density="compact" action={{ label: t('message.queue.cancelSend'), onPress: () => onPendingAction?.(queued.item.clientId, 'cancel') }} /> : null}
    </>}
  </View></PaneRightAnchor>;
  return shown === 'revealed'
    ? <CompanionFadeIn distance={0} duration={motionDuration.fast} play>{content}</CompanionFadeIn>
    : content;
}

export const BotGroupTimeline = memo(function BotGroupTimeline({
  group, workRows = [], deviceId, online, identityFor, resolveMedia, resolveServerMedia, loadOlder, loadingOlder, continuing, planPending, onContinue, onPlanAction, onEditStep,
  onMessageLayout, onOriginalLayout, onLocateMessage, highlightId, highlightNonce = 0, retainMentionId, onReply, onAddSelectionQuote, onOpenThread, threadRootId, pending = EMPTY_PENDING, pendingBlocker, onPendingAction, onOpenDiagram, onChooseComputer, active = true,
  onOpenTopic, onRevealShare, onShare, onRenameTopic, onToggleLockTopic, onDeleteMessage, onReact, onLoadReactors, sharedReplies, readBefore, unreadBoundary, earlierRead = false, olderError, onRetrySource, onShareImage, selectedImages, imageShareBusy, onMentionMember, onInspectFailures, onRichSend,
}: {
  group: BotGroupRemoteChatData;
  workRows?: BotGroupWorkRow[];
  pending?: readonly DurableOutboxRecord[];
  pendingBlocker?: { clientId: string; threadRootId?: string };
  onPendingAction?: (id: string, action: ChatPendingAction) => void;
  deviceId: string;
  online: boolean;
  identityFor: BotGroupIdentityLookup;
  resolveMedia: ResolveRemoteMediaFn;
  resolveServerMedia?: ResolveChatServerMedia;
  loadOlder?: () => void;
  loadingOlder?: boolean;
  continuing: boolean;
  planPending: PlanPending | null;
  onContinue(): void;
  onPlanAction(action: MobilePlanAction, planId: string, revision?: number, autoContinue?: boolean): void;
  onEditStep(planId: string, step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string, revision?: number): void;
  onMessageLayout?: GroupMessageLayout;
  onOriginalLayout?: GroupOriginalLayout;
  onLocateMessage?: (id: string) => void;
  highlightId?: string;
  highlightNonce?: number;
  retainMentionId?: string;
  onReply?: (message: BotGroupMessageView) => void;
  onAddSelectionQuote?: (quote: BotGroupSelectionQuote) => void;
  onMentionMember?: (botId: string) => void;
  onOpenThread?: (message: BotGroupMessageView) => void;
  onChooseComputer?: () => void;
  onOpenDiagram?: (source: string, message: BotGroupMessageView) => void;
  active?: boolean;
  threadRootId?: string;
  onOpenTopic?: (rootId: string, messageId?: string) => void;
  onRevealShare?: (messageId: string | null) => void;
  onShare?: (messageId: string) => void;
  onRenameTopic?: (message: BotGroupMessageView) => void;
  onToggleLockTopic?: (message: BotGroupMessageView) => void;
  onDeleteMessage?: (message: BotGroupMessageView) => void;
  onReact?: (messageId: string, emoji: string, present: boolean) => void;
  onLoadReactors?: (messageId: string, emoji: string, signal?: AbortSignal) => Promise<BotGroupReactor[]>;
  onRetrySource?: () => void;
  selectedImages?: string[]; imageShareBusy?: boolean; onShareImage?: (messageId: string) => void;
  sharedReplies?: Record<string, { messageId: string; bySelf: boolean }>;
  readBefore?: string;
  unreadBoundary?: BotGroupUnreadBoundary | null;
  earlierRead?: boolean;
  olderError?: boolean;
  onInspectFailures?: (failures: readonly BotGroupExecutionFailureView[]) => void;
  onRichSend?: (text: string, message: BotGroupMessageView) => Promise<boolean>;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const sourceMessages = useMemo(
    () => (group.executionFailures !== undefined
      ? group.messages.filter(message => !message.id.startsWith('execution-failure:'))
      : group.messages),
    [group.executionFailures, group.messages],
  );
  const canonicalIds = useMemo(() => new Set(sourceMessages.map(message => message.id)), [sourceMessages]);
  const rowIdentity = useRef({ groupId: group.id, ids: new Map<string, string>() });
  if (rowIdentity.current.groupId !== group.id) rowIdentity.current = { groupId: group.id, ids: new Map() };
  for (const row of pending) {
    const receiptId = row.chat?.messageId ?? peekUnsavedChatReceiptId(row);
    if (receiptId && (!canonicalIds.has(receiptId) || row.item.clientId !== botGroupThreadShareOperationId(receiptId))) {
      rowIdentity.current.ids.set(receiptId, `local:${row.item.clientId}`);
    }
  }
  const rowKey = useCallback((id: string) => rowIdentity.current.ids.get(id) ?? localMessageIdentity(id) ?? id, []);
  const replyKey = useCallback((item: unknown) => {
    const row = item as GroupTimelineEntry;
    return row.kind === 'message' && row.value.authorKind !== 'user' ? `group:${deviceId}:${group.id}:${row.value.id}` : null;
  }, [deviceId, group.id]);
  const local = useMemo(() => pending.length ? pending.filter(row => {
    const receiptId = row.chat?.messageId ?? peekUnsavedChatReceiptId(row);
    return !receiptId || !canonicalIds.has(receiptId);
  }) : EMPTY_PENDING, [pending, canonicalIds]);
  const pendingById = useMemo(() => new Map(local.map(row => [`local:${row.item.clientId}`, row])), [local]);
  const root = useMemo(() => threadRootId ? sourceMessages.find(message => message.id === threadRootId && !message.deleted) : undefined, [sourceMessages, threadRootId]);
  const messages = useMemo(() => threadRootId
    ? [...(root ? [root] : []), ...sourceMessages.filter(message => message.threadRootId === threadRootId && !message.deleted), ...local.map(pendingChatMessage)]
    : [...sourceMessages, ...local.map(pendingChatMessage)], [sourceMessages, local, root, threadRootId]);
  const selfActorId = useMemo(
    () => group.members.find(member => member.isSelf === true)?.actorId ?? group.members.find(member => member.isSelf === true)?.botId,
    [group.members],
  );
  const selfMemberId = useMemo(() => (group.members.find(member => member.isSelf === true)
    ?? group.members.find(member => group.selfActorId !== undefined && (member.actorId === group.selfActorId || member.botId === group.selfActorId)))?.botId, [group.members, group.selfActorId]);
  const failuresBySource = useMemo(
    () => (group.executionFailures !== undefined
      ? groupOwnBotGroupMessageFailures(messages, group.executionFailures, group.members, selfActorId)
      : new Map<string, BotGroupExecutionFailureView[]>()),
    [group.executionFailures, messages, group.members, selfActorId],
  );
  const quotableMessageMap = useMemo(
    () => new Map(messages.map(message => [message.id, mobileGroupQuoteSource(message)])),
    [messages],
  );
  const { messages: displayMessages, joinedNamesByMessageId } = useMemo(
    () => (threadRootId ? { messages, joinedNamesByMessageId: new Map<string, readonly string[]>() } : collapseBotGroupMemberJoined(messages)),
    [messages, threadRootId],
  );
  const [expandedJoined, setExpandedJoined] = useState<{ groupId: string; ids: ReadonlySet<string> }>(() => ({ groupId: group.id, ids: new Set() }));
  const expandedJoinedIds = expandedJoined.groupId === group.id ? expandedJoined.ids : undefined;
  const toggleJoinedExpanded = useCallback((id: string) => {
    setExpandedJoined(previous => {
      const next = new Set(previous.groupId === group.id ? previous.ids : undefined);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { groupId: group.id, ids: next };
    });
  }, [group.id]);
  const timeline = useMemo(() => interleaveBotGroupWork(displayMessages.map(message => {
    const pendingRow = pendingById.get(message.id);
    const receipt = pendingRow?.chat?.messageId ?? (pendingRow ? peekUnsavedChatReceiptId(pendingRow) : undefined);
    return receipt ? { ...message, serverMessageId: receipt } : message;
  }), workRows), [displayMessages, pendingById, workRows]);
  const timelineEntryModes = useMemo<ReadonlyMap<string, BotGroupChatMode>>(() => {
    if (threadRootId || group.conversationKind === 'direct') return new Map();
    return resolveBotGroupTimelineEntryModes(displayMessages, {
      roomChatMode: group.chatMode,
      chatModeChangedSeq: group.chatModeChangedSeq,
    });
  }, [displayMessages, group.chatMode, group.chatModeChangedSeq, group.conversationKind, threadRootId]);
  const [expandedRoot, setExpandedRoot] = useState(false);
  const planById = useMemo(() => new Map(group.plans.map((plan) => [plan.id, plan])), [group.plans]);
  const openPlan = openBotGroupPlan(group);
  const followUp = botGroupPlanFollowUp(openPlan);
  const continueId = useMemo(() => continuableRoundEndId(displayMessages, group.round), [displayMessages, group.round]);
  const dateLabels = useMemo<BotTimelineDateLabels>(() => ({
    today: t('groupChat.timeline.today'),
    yesterday: t('groupChat.timeline.yesterday'),
  }), [t]);
  const allLabel = t('groupChat.mention.all');
  const allBotsLabel = t('groupChat.mention.allBots');
  const activeLocale = appI18n.resolvedLanguage || appI18n.language;
  const broadcastLabels = useMemo(() => {
    const locales = requiredLocalesFor(isSupportedLocale(activeLocale) ? activeLocale : DEFAULT_LOCALE);
    return {
      all: [
        allLabel,
        ...locales.map(lng => appI18n.t('groupChat.mention.all', { lng })),
        ...KNOWN_BOT_GROUP_ALL_LABELS,
      ],
      bots: [
        ...LEGACY_BOT_GROUP_ALL_BOTS_LABELS,
        allBotsLabel,
        ...locales.map(lng => appI18n.t('groupChat.mention.allBots', { lng })),
        ...KNOWN_BOT_GROUP_ALL_BOTS_LABELS,
      ],
    };
  }, [allLabel, allBotsLabel, activeLocale]);
  const mentionLabels = useMemo(() => [...broadcastLabels.all, ...broadcastLabels.bots, ...group.members.flatMap(botGroupMemberMentionLabels)], [broadcastLabels, group.members]);
  const [mentioned, setMentioned] = useState<{ groupId: string; botId: string; anchor: BotGroupMentionPoint } | null>(null);
  const onMentionPress = useCallback<BotGroupMentionContext['onPress']>((member, anchor) => {
    if (anchor) setMentioned({ groupId: group.id, botId: member.botId, anchor });
  }, [group.id]);
  const mentionedMember = mentioned?.groupId === group.id ? group.members.find(member => member.botId === mentioned.botId) ?? null : null;
  useEffect(() => { if (mentioned && !mentionedMember) setMentioned(null); }, [mentioned, mentionedMember]);

  const router = useRouter();
  const [menuTarget, setMenuTarget] = useState<BotGroupMessageOverlayTarget | null>(null);
  const [emojiSheet, setEmojiSheet] = useState<{ mode: 'pick' | 'details'; messageId: string; initialEmoji?: string } | null>(null);
  const [selectText, setSelectText] = useState<BotGroupSelectionQuote | null>(null);
  const closeSelectText = useCallback(() => setSelectText(null), []);
  const selectedAuthor = selectText?.authorName;
  const addSelectedText = useMemo(() => onAddSelectionQuote && selectedAuthor
    ? (text: string) => onAddSelectionQuote({ authorName: selectedAuthor, text: clipBotGroupSelection(text) })
    : undefined, [onAddSelectionQuote, selectedAuthor]);

  useEffect(() => {
    setMenuTarget(null);
    setEmojiSheet(null);
    setSelectText(null);
  }, [group.id, threadRootId]);

  const readOnlyGroup = !!group.archived || !!group.dissolvedAt;
  const emptyReactable = useMemo(() => ({ id: '', reactions: undefined }), []);
  const menuMessage = menuTarget ? (messages.find(candidate => candidate.id === menuTarget.message.id) ?? menuTarget.message) : emptyReactable;
  const emojiSheetMessage = (emojiSheet ? messages.find(candidate => candidate.id === emojiSheet.messageId) : undefined) ?? emptyReactable;
  const menuReactions = useOptimisticReactions(menuTarget ? group.id : undefined, menuMessage).reactions;
  const emojiSheetReactions = useOptimisticReactions(emojiSheet ? group.id : undefined, emojiSheetMessage).reactions;
  const running = !threadRootId && group.round.status === 'running';
  const memberById = useMemo(() => new Map(group.members.map((member) => [member.botId, member])), [group.members]);
  const pendingFor = (planId: string | null) => planId && planPending?.planId === planId ? planPending.action : null;
  const firstNewId = useMemo(() => {
    if (threadRootId) {
      if (readBefore === undefined) return null;
      const firstNew = firstUnreadThreadReplyIndex(messages, threadRootId, readBefore);
      const firstReply = messages.findIndex(message => message.threadRootId === threadRootId);
      return firstNew >= 0 && firstNew > firstReply ? messages[firstNew]!.id : null;
    }
    return findFirstUnreadBotGroupMessageId(messages, unreadBoundary, undefined, earlierRead);
  }, [messages, readBefore, threadRootId, unreadBoundary, earlierRead]);
  const [timelineDay, setTimelineDay] = useState(botTimelineDayStart);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout>;
    const refreshDay = () => {
      const now = Date.now();
      setTimelineDay(botTimelineDayStart(now));
      timer = setTimeout(refreshDay, botTimelineDayStart(now, 1) - now);
    };
    refreshDay();
    return () => clearTimeout(timer);
  }, [active]);
  const timelineMarks = useMemo(() => collectBotGroupTimelineMarks(
    displayMessages.map((message) => ({
      clientId: message.id,
      createdAt: message.createdAt,
      conversational: message.kind === 'plan' || (message.kind === 'message' && message.authorKind !== 'system'),
    })),
    {
      allowDateDividers: !threadRootId,
      unreadBoundaryId: firstNewId,
      now: timelineDay,
    },
  ), [displayMessages, firstNewId, threadRootId, timelineDay]);
  const sharedRepliesKey = useMemo(() => {
    const keys = sharedReplies ? Object.keys(sharedReplies) : [];
    return keys.length ? JSON.stringify(keys.sort().map(id => [id, sharedReplies![id]?.messageId ?? null, Boolean(sharedReplies![id]?.bySelf)])) : '';
  }, [sharedReplies]);
  const listExtraData = useMemo(() => ({ firstNewId, highlightId, highlightNonce, expandedJoinedIds, expandedRoot, continuing, planPending, online, sharedRepliesKey, timelineDay, pendingBlocker }), [firstNewId, highlightId, highlightNonce, expandedJoinedIds, expandedRoot, continuing, planPending, online, sharedRepliesKey, timelineDay, pendingBlocker]);
  const threadBoundary = <View style={styles.threadBoundary} testID="botGroup.thread.separator">
    <View style={styles.threadMeta}>
      <Text style={styles.threadCaption}>{root?.replyCount !== undefined ? t('groupChat.thread.replyCount', { count: root.replyCount }) : t('groupChat.thread.replies')}</Text>
      <View style={styles.threadLine} />
    </View>
    {loadingOlder ? <ActivityIndicator accessibilityLabel={t('groupChat.thread.loadingOlder')} /> : null}
    {olderError && loadOlder ? <MainWindowActionButton density="compact" action={{ label: t('groupChat.thread.retryOlder'), onPress: loadOlder, testID: 'botGroup.thread.retryOlder' }} /> : null}
    {messages.length === (root ? 1 : 0) ? <Text style={styles.threadEmpty} testID="botGroup.thread.empty">{t('groupChat.thread.empty')}</Text> : null}
  </View>;
  const header = <>
    {threadRootId && !root ? <View testID="botGroup.thread.rootUnavailable">
      <Text style={styles.threadEmpty}>{t('groupChat.thread.rootUnavailable')}</Text>{threadBoundary}
    </View> : null}
    {!threadRootId && group.hasMoreBefore && loadOlder ? <MainWindowActionButton action={{ label: t('groupChat.server.loadOlder'), busy: loadingOlder, onPress: loadOlder, testID: 'botGroup.loadOlder' }} /> : !threadRootId && group.hasMoreBefore ? <Text style={styles.olderNote} testID="botGroup.olderOnComputer">{t('groupChat.timeline.olderOnComputer')}</Text> : null}
    {!threadRootId && messages.length === 0 && !running ? <MainWindowEmptyState centered testID="botGroup.empty"
      title={t('groupChat.timeline.emptyTitle')} copy={t('groupChat.timeline.emptyDescription')} /> : null}
  </>;
  const renderMessage = (entry: Extract<GroupTimelineEntry, { kind: 'message' }>, timelineIndex: number) => {
      const message = entry.value;
      const index = entry.index;
      const isRoot = message.id === threadRootId;
      const longRoot = isRoot && message.content.length > 600;
      const displayMessage = longRoot && !expandedRoot ? { ...message, content: `${message.content.slice(0, 600)}…` } : message;
      const messagePlan = message.planId ? planById.get(message.planId) : undefined;
      const currentStep = messagePlan?.status === 'running' ? messagePlan.steps.find(step => step.position === messagePlan.currentStep && step.status === 'running') : undefined;
      const stepSpeakers = group.round.status === 'running' && currentStep ? group.round.speakers.filter(speaker => speaker.activity === 'step'
        && speaker.botId === currentStep.botId && !speaker.stopping && speaker.executionStatus !== 'queued' && speaker.executionStatus !== 'stopping'
        && (!currentStep.executionId || speaker.executionId === currentStep.executionId)) : [];
      const stepStartedAt = stepSpeakers.length === 1 ? stepSpeakers[0].startedAt : undefined;
      const runningSince = stepStartedAt !== undefined && Number.isFinite(stepStartedAt) && stepStartedAt > 0 ? stepStartedAt : null;
      const queued = pendingById.get(message.id);
      const blocker = queued?.state === 'queued' && !queued.chat?.messageId && queued.item.clientId !== pendingBlocker?.clientId
        ? pendingBlocker : undefined;
      const sameThread = blocker?.threadRootId === threadRootId;
      const timelineMark = timelineMarks.get(message.id);
      const dateDivider = timelineMark?.dateDivider ?? null;
      const inlineDate = timelineMark?.inlineDate ?? false;
      const previous = index > 0 ? displayMessages[index - 1] : undefined;
      const previousHasFooter = !!previous && (
        (previous.replyCount ?? 0) > 0
        || (previous.reactions?.length ?? 0) > 0
        || !!previous.threadShare
      );
      const sameLeftAuthor = !!previous
        && previous.kind === 'message'
        && !previous.planId
        && !message.planId
        && !previous.maskAttribution
        && !message.maskAttribution
        && (
          (message.authorKind === 'bot' && previous.authorKind === 'bot' && previous.authorBotId === message.authorBotId)
          || (
            message.authorKind === 'user' && message.isSelf === false
            && previous.authorKind === 'user' && previous.isSelf === false
            && (previous.authorBotId ?? '') === (message.authorBotId ?? '')
            && previous.authorName === message.authorName
          )
        );
      const withinMergeWindow = !!previous
        && message.createdAt - previous.createdAt >= 0
        && message.createdAt - previous.createdAt < BOT_MESSAGE_TIME_GROUP_MS
        && isSameBotTimelineDay(previous.createdAt, message.createdAt);
      const continued = !previousHasFooter && !message.threadShare && !message.quote
        && timeline[timelineIndex - 1]?.kind !== 'work' && message.id !== firstNewId && previous?.id !== threadRootId
        && dateDivider === null && !inlineDate && message.kind === 'message' && sameLeftAuthor && withinMergeWindow;
      const posted = pending.find(row => row.chat?.messageId === message.id && row.chat.shareToMain?.state === 'sent')?.chat?.shareToMain;
      const shared = posted ? { messageId: posted.messageId ?? null, bySelf: true } : sharedReplies?.[message.id];
      const revealShare = () => onRevealShare?.(shared?.messageId ?? null);
      const ownMessage = message.authorKind === 'user' && message.isSelf !== false
        && (!message.threadShare || message.threadShare.status === 'available' && message.threadShare.sharedByAuthor);
      const repeatsOwnMinute = ownMessage && previous?.kind === 'message' && previous.authorKind === 'user'
        && previous.isSelf !== false && previous.createdAt > 0 && !previousHasFooter
        && !previous.maskAttribution && !message.maskAttribution && !message.threadShare
        && timeline[timelineIndex - 1]?.kind === 'message' && previous.id !== threadRootId
        && Math.floor(previous.createdAt / 60_000) === Math.floor(message.createdAt / 60_000);
      const canActionMessage = !selectedImages && !queued && message.kind === 'message' && !message.deleted;
      const swipeMountable = !selectedImages && !readOnlyGroup && !!onReply
        && message.kind === 'message' && !message.deleted && isMobileGroupMessageQuotable(message, threadRootId);
      const quotable = canActionMessage && swipeMountable;
      const canReact = canActionMessage && !readOnlyGroup && !!onReact && online;
      const fallbackEntryMode: BotGroupChatMode = group.chatMode === 'topic' ? 'topic' : 'standard';
      const messageEntryMode = !threadRootId && group.conversationKind !== 'direct'
        ? (timelineEntryModes.get(message.id) ?? fallbackEntryMode)
        : fallbackEntryMode;
      const topicCardMode = messageEntryMode === 'topic' && !threadRootId && !message.threadRootId && group.conversationKind !== 'direct'
        && message.kind === 'message' && !message.threadShare && !message.chatModeChange;
      const openMessageMenu = (anchorRect?: BotGroupMessageAnchorRect) => {
        if (!canActionMessage) return;
        const authorMember = message.authorBotId ? memberById.get(message.authorBotId) : undefined;
        const processDeviceId = message.process?.deviceId || authorMember?.homeDeviceId || deviceId || '';
        const canOpenOriginalSession = Boolean(
          message.process
          && message.process.groupId === group.id
          && !message.threadShare
          && (authorMember?.isOwned === true || (authorMember?.assistant === true && message.process.deviceId && message.process.deviceId === deviceId))
          && processDeviceId,
        );
        setMenuTarget({
          message,
          align: ownMessage && !topicCardMode ? 'right' : 'left',
          anchorRect,
          canReact,
          readOnly: readOnlyGroup,
          online,
          shared,
          onQuote: quotable ? () => onReply(message) : undefined,
          onThread: onOpenThread && !message.threadRootId ? () => onOpenThread(message) : undefined,
          onOpenOriginalSession: canOpenOriginalSession && message.process
            ? () => {
                router.push({
                  pathname: '/sessions/[sessionId]',
                  params: { sessionId: message.process!.sessionId, deviceId: processDeviceId },
                });
              }
            : undefined,
          onShare: onShare && !isRoot && message.threadRootId ? () => onShare(message.id) : undefined,
          onReveal: revealShare,
          onShareImage: onShareImage && (!message.threadShare || message.threadShare.status === 'available') ? () => onShareImage(message.id) : undefined,
          onRenameTopic: onRenameTopic && message.canRenameTopic ? () => onRenameTopic(message) : undefined,
          onToggleLock: onToggleLockTopic && message.canLock ? () => onToggleLockTopic(message) : undefined,
          onDelete: onDeleteMessage && message.canDelete ? () => onDeleteMessage(message) : undefined,
        });
      };
      const shareRoot = message.threadShare ? messages.find(candidate => candidate.id === message.threadShare?.threadRootId) : undefined;
      const shareTopicExcerpt = shareRoot && !shareRoot.deleted
        ? botGroupMessageSummaryText(shareRoot).replace(/\s+/g, ' ').trim() || undefined
        : undefined;
      const openShareTopic = message.threadShare && onOpenTopic
        ? () => onOpenTopic(message.threadShare!.threadRootId, message.threadShare!.messageId)
        : undefined;
      const key = rowKey(message.id);
      const selectable = selectedImages && !queued && message.kind === 'message' && !message.deleted
        && (!message.threadShare || message.threadShare.status === 'available');
      const previousEntryMode = previous && !threadRootId && group.conversationKind !== 'direct'
        ? (timelineEntryModes.get(previous.id) ?? fallbackEntryMode)
        : null;
      const syntheticModeBoundary: BotGroupChatMode | null = !threadRootId
        && group.conversationKind !== 'direct'
        && message.kind === 'message'
        && !message.chatModeChange
        && previous
        && previous.kind === 'message'
        && !previous.chatModeChange
        && previousEntryMode !== null
        && previousEntryMode !== messageEntryMode
        ? messageEntryMode
        : null;
      const threadEntryNode = !topicCardMode && canActionMessage && onOpenThread && !message.threadRootId && !message.threadShare && (message.replyCount ?? 0) > 0
        ? <BotGroupThreadEntry message={message} identityFor={identityFor} onPress={() => onOpenThread(message)} />
        : null;
      const runtimeFailures = failuresBySource.get(message.id);
      const inlineFailureNode = runtimeFailures?.length && onInspectFailures
        ? <BotGroupInlineFailureNote failures={runtimeFailures} onPress={onInspectFailures} />
        : null;
      const shareThreadHeaderNode = canActionMessage && message.threadShare
        ? <BotGroupThreadEntry message={message} summary={shareRoot ?? message.threadShare}
            topicExcerpt={shareTopicExcerpt}
            identityFor={identityFor} onPress={() => openShareTopic?.()} />
        : null;
      const sharedNoticeNode = canActionMessage && shared
        ? <BotGroupThreadPosted messageId={message.id} shared={shared} onPress={revealShare} />
        : null;
      const messageFooter = (canActionMessage || threadEntryNode || inlineFailureNode || sharedNoticeNode) ? (
        <BotGroupMessageFooterSlot
          groupId={group.id}
          message={message}
          showReactions={canActionMessage}
          ownMessage={topicCardMode ? false : ownMessage}
          canReact={canReact}
          onToggleReaction={(emoji, nextPresent) => onReact?.(message.id, emoji, nextPresent)}
          onInspectReactions={(initialEmoji) => setEmojiSheet({ mode: 'details', messageId: message.id, initialEmoji })}
          threadEntry={threadEntryNode}
          inlineFailure={inlineFailureNode}
          sharedNotice={sharedNoticeNode}
        />
      ) : undefined;
      const itemNode = (
        <BotGroupTimelineItem pluginShares={group.conversationKind !== 'direct'} onChooseComputer={group.assistantComputers && !group.assistantDeviceId ? onChooseComputer : undefined} groupId={group.id} historyRevision={group.historyRevision}
          highlighted={message.id === highlightId}
          highlightNonce={message.id === highlightId ? highlightNonce : 0}
          topicCardMode={topicCardMode}
          onOpenTopicCard={topicCardMode && !selectedImages && !queued && onOpenThread ? () => onOpenThread(message) : undefined}
          footer={messageFooter}
          shareThreadHeader={shareThreadHeaderNode}
          onLongPressMessage={canActionMessage ? openMessageMenu : undefined}
          onRichSend={onRichSend ? text => onRichSend(text, message) : undefined}
          topic={!!threadRootId} isRoot={isRoot} active={active} interactive={!selectedImages && (!longRoot || expandedRoot)} onOpenDiagram={onOpenDiagram ? source => onOpenDiagram(source, message) : undefined} onRetrySource={onRetrySource} message={displayMessage} continued={topicCardMode ? false : continued} inlineDate={inlineDate} repeatsOwnMinute={repeatsOwnMinute} timelineDay={timelineDay} dateLabels={dateLabels} member={message.authorBotId ? memberById.get(message.authorBotId) : undefined}
          onMentionMember={onMentionMember} assistantEnabled={group.assistantEnabled}
          quoteDisplay={message.quote ? resolveBotGroupQuote(message.quote, quotableMessageMap, message.threadRootId) : undefined}
          onLocateQuote={message.quote && onLocateMessage ? () => onLocateMessage(message.quote!.messageId) : undefined}
          members={group.members} deviceId={deviceId} online={online} identityFor={identityFor} mentionLabels={mentionLabels}
          mentionContext={{ members: group.members, mentions: message.mentions, serverBacked: !!group.serverBacked,
            allLabels: broadcastLabels.all, allBotsLabels: broadcastLabels.bots, labels: mentionLabels,
            selfMemberId: message.authorKind === 'user' && message.isSelf !== false ? undefined : selfMemberId,
            onPress: onMentionPress }}
          resolveMedia={resolveMedia} resolveServerMedia={resolveServerMedia}
          canContinue={message.id === continueId} continuing={continuing} onContinue={onContinue}
          planMessages={group.messages} runningSince={runningSince}
          plan={messagePlan}
          planActionable={!group.archived && !group.dissolvedAt && openPlan?.canManage !== false && message.kind === 'plan' && openPlan?.id === message.planId && openPlan.status === 'proposed'}
          planReassignable={!group.archived && !group.dissolvedAt && openPlan?.canManage !== false && openPlan?.kind !== 'talk' && message.kind === 'plan' && openPlan?.id === message.planId && openPlan.status === 'waiting'}
          planPending={pendingFor(message.planId)}
          onPlanAutoContinue={deviceId && !group.archived && !group.dissolvedAt && message.kind === 'plan'
            && openPlan?.id === message.planId && openPlan.kind === 'work' && openPlan.canManage === true
            && openPlan.canSetAutoContinue === true ? on => onPlanAction('auto-continue', openPlan.id, openPlan.revision, on) : undefined}
          onPlanAction={(action) => { if (message.planId) onPlanAction(action, message.planId, planById.get(message.planId)?.revision); }}
          onEditStep={(step, action, botId) => { if (message.planId) onEditStep(message.planId, step, action, botId, planById.get(message.planId)?.revision); }}
          joinedNames={joinedNamesByMessageId.get(message.id)}
          joinedExpanded={expandedJoinedIds?.has(message.id)}
          onToggleJoinedExpanded={joinedNamesByMessageId.has(message.id) ? () => toggleJoinedExpanded(message.id) : undefined} />
      );
      const leadingDividers = <>
        {!threadRootId && dateDivider !== null ? (
          <Text style={styles.time} testID="botGroup.dateDivider">
            {formatBotTimelineDate(dateDivider, i18n.language, timelineDay, dateLabels)}
          </Text>
        ) : null}
        {syntheticModeBoundary ? (
          <BotGroupDivider testID="botGroup.chatModeDivider">
            <Text style={styles.dividerText}>
              {t(syntheticModeBoundary === 'topic' ? 'groupChat.thread.chatModeSwitchedToTopic' : 'groupChat.thread.chatModeSwitchedToStandard')}
            </Text>
          </BotGroupDivider>
        ) : null}
        {message.id === firstNewId && (
          <View style={styles.unreadBoundary} testID="botGroup.newMessagesDivider">
            {!threadRootId && <View style={styles.unreadLine} />}
            <Text style={styles.unreadLabel}>{t('groupChat.newMessagesBoundary')}</Text>
            <View style={styles.unreadLine} />
          </View>
        )}
      </>;
      const selectableContent = <>
        <CompanionEntering id={key} createdAt={message.createdAt} kind={message.authorKind === 'user' ? 'send' : 'reply'}>
          {swipeMountable ? (
            <BotGroupSwipeToReply enabled={quotable} standby={!quotable} onReply={quotable ? () => onReply?.(message) : undefined}>
              {itemNode}
            </BotGroupSwipeToReply>
          ) : itemNode}
        </CompanionEntering>
        {longRoot ? <MainWindowActionButton density="compact" action={{ label: t(expandedRoot ? 'groupChat.thread.collapseRoot' : 'groupChat.thread.expandRoot'), onPress: () => setExpandedRoot(value => !value), testID: 'botGroup.thread.expandRoot' }} /> : null}
      </>;
      return <>
        {leadingDividers}
        {selectable ? <ShareMessageCheckbox clientId={message.id} disabled={imageShareBusy} fill>
          <View style={styles.flex}>{selectableContent}</View>
        </ShareMessageCheckbox> : selectableContent}
        {isRoot ? threadBoundary : null}
        {queued ? (
          <BotGroupPendingRow
            queued={queued}
            online={online}
            blocker={blocker}
            sameThread={sameThread}
            onLocateMessage={onLocateMessage}
            onOpenTopic={onOpenTopic}
            onRevealShare={onRevealShare}
            onPendingAction={onPendingAction}
          />
        ) : null}

      </>;
  };
  const renderEntry = ({ item, index }: { item: GroupTimelineEntry; index: number }) => {
    const message = item.kind === 'message';
    return <View testID={message ? undefined : 'botGroup.work'}
      style={message ? styles.item : undefined}>
      {message ? renderMessage(item, index) : item.value.node}
    </View>;
  };
  const footer = <>
    {!threadRootId && !group.archived && !group.dissolvedAt && openPlan && openPlan.canManage !== false && followUp ? <View style={styles.indented}>
      <BotGroupPlanFollowUpRow plan={openPlan} followUp={followUp} identityFor={identityFor} deviceId={deviceId} online={online}
        pending={pendingFor(openPlan.id)}
        onContinue={() => onPlanAction('continue', openPlan.id, openPlan.revision)}
        onRetry={() => onPlanAction('retry', openPlan.id, openPlan.revision)}
        onEnd={() => onPlanAction('dismiss', openPlan.id, openPlan.revision)} />
    </View> : null}
  </>;
  const isMetaMessage = (candidate: BotGroupMessageView) =>
    candidate.kind === 'notice'
    || candidate.kind === 'round-end'
    || candidate.kind === 'plan-end'
    || (candidate.authorKind === 'system' && candidate.kind !== 'plan');
  const bottomSpacingFor = useCallback((entry: GroupTimelineEntry, timelineIndex: number) => {
    if (entry.kind !== 'message') return spacing.xl;
    if (isMetaMessage(entry.value)) {
      const next = timeline[timelineIndex + 1];
      const nextIsMeta = next?.kind === 'message' && (
        isMetaMessage(next.value) || (!threadRootId && timelineMarks.get(next.value.id)?.dateDivider != null)
      );
      return nextIsMeta ? spacing.md : spacing.xl;
    }
    return spacing.xl;
  }, [timeline, threadRootId, timelineMarks]);
  const timelineKeyExtractor = useCallback(
    (entry: GroupTimelineEntry) => (entry.kind === 'work' ? `work:${entry.value.key}` : rowKey(entry.value.id)),
    [rowKey],
  );
  return <BotGroupProcessCacheProvider active={active} scope={JSON.stringify([deviceId, group.id, threadRootId, group.members.filter(member => member.isOwned).map(member => member.botId)])}>
    <BotGroupVirtualList data={timeline} extraData={listExtraData} keyExtractor={timelineKeyExtractor} renderItem={renderEntry} replyKey={replyKey}
      bottomSpacingFor={bottomSpacingFor} header={header} footer={footer} onMessageLayout={onMessageLayout} onOriginalLayout={onOriginalLayout} retainMentionId={active ? retainMentionId : undefined} />
    <BotGroupMentionIdentity member={mentionedMember} anchor={mentioned?.anchor ?? null} deviceId={deviceId} onClose={() => setMentioned(null)} />
    <BotGroupMessageContextOverlay
      target={menuTarget}
      reactions={menuReactions}
      onReact={(messageId, emoji, nextPresent) => onReact?.(messageId, emoji, nextPresent)}
      onOpenEmojiPicker={(messageId) => setEmojiSheet({ mode: 'pick', messageId })}
      onSelectText={(text, authorName) => setSelectText({ text, authorName })}
      onClose={() => setMenuTarget(null)}
    />
    <BotGroupEmojiPickerSheet
      visible={emojiSheet !== null}
      mode={emojiSheet?.mode ?? 'pick'}
      messageId={emojiSheet?.messageId ?? null}
      reactions={emojiSheetReactions}
      initialEmoji={emojiSheet?.initialEmoji}
      readOnly={readOnlyGroup || !onReact || !online}
      onSelect={(emoji, nextPresent) => {
        if (emojiSheet) onReact?.(emojiSheet.messageId, emoji, nextPresent);
      }}
      onLoadReactors={onLoadReactors}
      onClose={() => setEmojiSheet(null)}
    />
    <BotGroupSelectTextSheet text={selectText?.text ?? null} onClose={closeSelectText} onAddToChat={addSelectedText} />
  </BotGroupProcessCacheProvider>;
});

const MOBILE_TOPIC_CARD_COLLAPSE_THRESHOLD = 240;
const MOBILE_TOPIC_CARD_COLLAPSED_HEIGHT = 220;

function MobileTopicCardBody({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const collapsed = overflows && !expanded;

  return <View style={styles.topicCardBodyWrap}>
    <View
      style={collapsed ? styles.topicCardBodyCollapsed : undefined}
      onLayout={event => {
        if (!overflows && event.nativeEvent.layout.height > MOBILE_TOPIC_CARD_COLLAPSE_THRESHOLD) {
          setOverflows(true);
        }
      }}
    >
      {children}
    </View>
    {collapsed ? <View style={styles.topicCardExpandBar}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setExpanded(true)}
        style={({ pressed }) => [styles.topicCardExpandPill, pressed && styles.topicCardFooterPressed]}
        testID="botGroup.topicCard.expand"
      >
        <Text style={styles.topicCardExpandText}>{t('groupChat.topicCard.expand')}</Text>
      </Pressable>
    </View> : overflows ? <View style={styles.topicCardCollapseRow}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setExpanded(false)}
        style={({ pressed }) => [styles.topicCardExpandPill, pressed && styles.topicCardFooterPressed]}
        testID="botGroup.topicCard.collapse"
      >
        <Text style={styles.topicCardCollapseText}>{t('groupChat.topicCard.collapse')}</Text>
      </Pressable>
    </View> : null}
  </View>;
}

function TopicReplySummary({ text }: { text: string }) {
  return <>{useGroupPluginSummary(text)}</>;
}

const BotGroupTimelineItem = memo(function BotGroupTimelineItem({
  pluginShares,
  groupId, historyRevision, message, footer, shareThreadHeader, onLongPressMessage, highlighted = false, highlightNonce = 0, topic = false, isRoot = false, topicCardMode = false, onOpenTopicCard, onRetrySource, continued = false, inlineDate = false, repeatsOwnMinute, timelineDay, dateLabels, quoteDisplay, onLocateQuote, member, members, deviceId, online, identityFor, mentionLabels, mentionContext, resolveMedia, resolveServerMedia, canContinue, continuing, onContinue,
  plan, planMessages, runningSince, planActionable, planReassignable, planPending, onPlanAction, onEditStep, onPlanAutoContinue, onOpenDiagram, onChooseComputer, onMentionMember, assistantEnabled, interactive = true, active = true,
  joinedNames, joinedExpanded = false, onToggleJoinedExpanded, onRichSend,
}: {
  pluginShares?: boolean;
  onChooseComputer?: () => void;
  assistantEnabled?: boolean;
  groupId: string;
  historyRevision?: string;
  highlighted?: boolean;
  highlightNonce?: number;
  onOpenDiagram?: (source: string) => void;
  onMentionMember?: (botId: string) => void;
  onRichSend?: (text: string) => Promise<boolean>;
  interactive?: boolean;
  active?: boolean;
  message: BotGroupMessageView;
  footer?: ReactNode;
  shareThreadHeader?: ReactNode;
  onLongPressMessage?: (anchorRect?: BotGroupMessageAnchorRect) => void;
  onRetrySource?: () => void;
  topic?: boolean; isRoot?: boolean;
  topicCardMode?: boolean;
  onOpenTopicCard?: () => void;
  continued?: boolean;
  inlineDate?: boolean;
  repeatsOwnMinute: boolean;
  timelineDay: number;
  dateLabels?: BotTimelineDateLabels;
  quoteDisplay?: BotGroupQuoteDisplay;
  onLocateQuote?: () => void;
  member: BotGroupMemberView | undefined;
  members: readonly BotGroupMemberView[];
  deviceId: string;
  online: boolean;
  identityFor: BotGroupIdentityLookup;
  mentionLabels: readonly string[];
  mentionContext: BotGroupMentionContext;
  resolveMedia: ResolveRemoteMediaFn;
  resolveServerMedia?: ResolveChatServerMedia;
  canContinue: boolean;
  continuing: boolean;
  onContinue(): void;
  plan: BotGroupPlanView | undefined;
  planMessages: readonly BotGroupMessageView[];
  runningSince: number | null;
  planActionable: boolean;
  planReassignable: boolean;
  planPending: BotGroupPlanCardAction | null;
  onPlanAction(action: 'start' | 'dismiss'): void;
  onPlanAutoContinue?: (on: boolean) => void;
  onEditStep(step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string): void;
  joinedNames?: readonly string[];
  joinedExpanded?: boolean;
  onToggleJoinedExpanded?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const visible = useMessageListItemVisible(message.id);
  const visibility = useContext(MessageListVisibilityContext);
  const richContentActive = active && (!visibility || visible);
  const styles = useThemedStyles(makeStyles);
  const { colors: userBubbleColors } = useUserBubbleAppearance();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const { colors, mode } = useTheme();
  const [attachmentOpenRequest, setAttachmentOpenRequest] = useState<{ id: string; nonce: number } | null>(null);
  const openInlineAttachment = useCallback((id: string) => {
    setAttachmentOpenRequest(prev => ({ id, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);
  const sourceShareForHooks = message.threadShare?.status === 'available' ? message.threadShare : undefined;
  const authoredShareForHooks = sourceShareForHooks?.sharedByAuthor ? sourceShareForHooks : undefined;
  const pluginSource = authoredShareForHooks ?? message;
  const preview = useGroupPluginPreview(pluginSource.content, !!pluginShares && message.kind === 'message'
    && (pluginSource.authorKind === 'user' || pluginSource.authorKind === 'bot')
    && (!message.threadShare || !!authoredShareForHooks) && !message.deleted, pluginSource.pluginCard, richContentActive, deviceId);
  const pluginCard = preview ? <GroupPluginCard {...preview} deviceId={deviceId} active={richContentActive} interactive={interactive} /> : null;
  const inlineAttachmentIds = useMemo(() => {
    const items = authoredShareForHooks?.attachments ?? message.attachments ?? [];
    return items.length ? new Set(items.map(item => item.id)) : undefined;
  }, [authoredShareForHooks?.attachments, message.attachments]);
  if (message.chatModeChange) {
    const actorName = message.chatModeChange.actorName?.trim() || message.authorName.trim();
    const label = actorName
      ? t(
        message.chatModeChange.chatMode === 'topic' ? 'groupChat.thread.chatModeSwitchedToTopicBy' : 'groupChat.thread.chatModeSwitchedToStandardBy',
        { name: actorName },
      )
      : t(
        message.chatModeChange.chatMode === 'topic' ? 'groupChat.thread.chatModeSwitchedToTopic' : 'groupChat.thread.chatModeSwitchedToStandard',
      );
    return <BotGroupDivider testID="botGroup.chatModeDivider">
      <Text style={styles.dividerText}>{label}</Text>
    </BotGroupDivider>;
  }
  if (topicCardMode && message.deleted) {
    return <Pressable style={styles.topicCardFooter} accessibilityRole="button" onPress={onOpenTopicCard}
      disabled={!onOpenTopicCard} testID="botGroup.topicCard.deleted">
      <Text style={styles.threadCaption}>{t('groupChat.thread.rootDeletedReadOnly')}</Text>
      <ChevronRight size={iconSize.sm} color={colors.textTertiary} />
    </Pressable>;
  }
  if (message.kind === 'round-end') {
    return <BotGroupDivider testID="botGroup.roundEnd">
      <Text style={styles.dividerText}>{t('groupChat.timeline.roundEnded')}</Text>
      {canContinue ? <MainWindowActionButton density="compact" hitSlop={BOT_GROUP_COMPACT_HIT_SLOP}
        action={{ label: t('groupChat.timeline.continue'), busy: continuing, disabled: !online, onPress: onContinue, testID: 'botGroup.continue' }} /> : null}
    </BotGroupDivider>;
  }
  if (message.kind === 'plan-end') return <BotGroupPlanEndDivider stepCount={plan ? plan.steps.length : null} />;
  if (message.kind === 'notice' || (message.authorKind === 'system' && message.kind !== 'plan')) {
    const name = message.authorName.trim() || member?.name || '';
    if (isBotGroupCapabilityNoticeCode(message.capabilityNoticeCode)) {
      const fullText = t(`groupChat.notice.capability.${message.capabilityNoticeCode}`, { name });
      const breakIndex = fullText.indexOf('\n');
      const summary = breakIndex >= 0 ? fullText.slice(0, breakIndex).trim() : fullText;
      const advice = breakIndex >= 0 ? fullText.slice(breakIndex + 1).trim() || undefined : undefined;
      return (
        <ErrorNotice
          tone="warning"
          testID="botGroup.notice"
          message={summary}
          description={advice}
          actions={
            message.canChooseAssistantDevice && onChooseComputer && interactive ? (
              <ErrorNoticeAction
                label={t('groupChat.groupSettings.chooseComputer')}
                onPress={onChooseComputer}
                testID="botGroup.notice.chooseComputer"
              />
            ) : undefined
          }
        />
      );
    }
    if (isBotGroupRuntimeFailureCode(message.runtimeFailureCode)) {
      return (
        <BotGroupRuntimeFailureNotice
          key={message.id}
          member={member}
          code={message.runtimeFailureCode}
          reason={message.runtimeFailureReason}
          diagnostic={message.runtimeFailureDiagnostic}
          name={name}
        />
      );
    }
    if (message.noticeCode === 'member-joined' && joinedNames && joinedNames.length >= 2) {
      const separator = t('groupChat.memberSeparator');
      const fullText = t('groupChat.notice.memberJoinedList', { names: joinedNames.join(separator) });
      if (joinedNames.length <= BOT_GROUP_JOIN_SUMMARY_NAMES) {
        return <Text style={styles.notice} testID="botGroup.notice">{fullText}</Text>;
      }
      const summaryText = t('groupChat.notice.memberJoinedSummary', {
        names: joinedNames.slice(0, BOT_GROUP_JOIN_SUMMARY_NAMES).join(separator),
        others: joinedNames.length - BOT_GROUP_JOIN_SUMMARY_NAMES,
      });
      return <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: joinedExpanded }}
        hitSlop={BOT_GROUP_COMPACT_HIT_SLOP}
        onPress={onToggleJoinedExpanded}
        testID="botGroup.notice.joinedSummary"
        style={({ pressed }) => [styles.joinedNoticeButton, joinedExpanded && styles.joinedNoticeButtonExpanded, pressed && styles.joinedNoticeButtonPressed]}
      >
        <Text style={[styles.notice, styles.joinedNoticeText]} testID="botGroup.notice">{joinedExpanded ? fullText : summaryText}</Text>
        {joinedExpanded
          ? <ChevronUp size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
          : <ChevronDown size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.regular} />}
      </Pressable>;
    }
    const variant = botGroupNoticeVariant(message.noticeCode, message.planId !== null);
    return <Text style={styles.notice} testID="botGroup.notice">{variant ? t(`groupChat.notice.${variant}`, { name }) : message.content}</Text>;
  }
  const sourceShare = message.threadShare?.status === 'available' ? message.threadShare : undefined;
  const authoredShare = sourceShare?.sharedByAuthor ? sourceShare : undefined;
  const contentMentionContext = sourceShare && mentionContext ? { ...mentionContext,
    mentions: sourceShare.mentions ?? { all: false, botIds: [] }, emphasize: false } : mentionContext;
  const content = preview?.caption ?? authoredShare?.content ?? message.content;
  const attachments = authoredShare?.attachments ?? message.attachments ?? [];
  const renderAttachments = (align: 'left' | 'right') => {
    if (!attachments.length) return null;
    return <BotGroupMessageAttachments messageId={authoredShare?.messageId ?? message.id} roomId={groupId} historyRevision={historyRevision} attachments={attachments}
      align={align} onResolveRemoteMedia={resolveMedia} resolveServerMedia={resolveServerMedia} openRequest={attachmentOpenRequest} />;
  };
  const timed = Number.isFinite(message.createdAt) && message.createdAt > 0;
  const headerTime = timed
    ? (inlineDate
      ? formatBotTimelineInlineTime(message.createdAt, i18n.language, timelineDay, dateLabels)
      : formatBotTimelineClock(message.createdAt, i18n.language))
    : '';
  const messageTitle = !message.threadRootId && message.title ? message.title : null;
  const topicCard = topicCardMode && !topic && message.kind === 'message' && !message.threadShare;
  const shareFooter = authoredShare?.edited ? <Text style={styles.threadCaption}>{t('groupChat.thread.edited')}</Text> : null;
  if (!topicCard && (!message.threadShare || authoredShare) && message.kind === 'message' && message.authorKind === 'user' && message.isSelf !== false) {
    const bubble = !!preview || !!messageTitle || !!quoteDisplay || !!shareThreadHeader || content.trim().length > 0 || attachments.length === 0;
    const compact = !preview && !messageTitle && !quoteDisplay && !shareThreadHeader && content.length <= COMPACT_BUBBLE_MAX_CHARS && !content.includes('\n');
    return <PaneRightAnchor><GroupMessageOriginal highlighted={highlighted} highlightNonce={highlightNonce} style={styles.userRow} testID="botGroup.message.user" messageId={message.id}>
      <View style={styles.userColumn}>
        {headerTime && (inlineDate || !repeatsOwnMinute) ? <Text numberOfLines={1} style={styles.messageTime} testID="botGroup.selfInlineTime">{headerTime}</Text> : null}
        <BotGroupPressableMessage
          variant="bubble"
          disabled={!onLongPressMessage}
          onLongPress={onLongPressMessage}
          style={styles.userMessageContent}
          testID={`botGroup.message.press.${message.id}`}
        >
          {renderAttachments('right')}
          {bubble ? <View style={[
            styles.userBubble,
            compact && styles.userBubbleCompact,
            isWallpaperActive(wallpaper, paperAppearance) && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) },
            userBubbleColors && { backgroundColor: userBubbleColors.background, borderColor: userBubbleColors.border },
          ]} testID="botGroup.message.userBubble">
            {quoteDisplay ? <View style={styles.userQuote}>
              <BotGroupQuote surface="compact" display={quoteDisplay} onPress={interactive ? onLocateQuote : undefined} />
            </View> : shareThreadHeader ? <View style={styles.shareThreadHeader}>
              {shareThreadHeader}
            </View> : null}
            {messageTitle ? <Text style={styles.messageTitle} testID="botGroup.message.title">{messageTitle}</Text> : null}
            {content.trim() ? <BotGroupUserText selectable={false} content={content} mentionLabels={mentionLabels} mentionContext={contentMentionContext} /> : null}
            {pluginCard}
          </View> : null}
        </BotGroupPressableMessage>
        {message.maskAttribution ? (
          <BotGroupMessageTasks
            liveTasks={message.liveTasks ?? (message.liveTask ? [message.liveTask] : undefined)}
            process={message.process}
            groupId={groupId}
            hostDeviceId={deviceId || undefined}
          />
        ) : null}
        {shareFooter}{footer}
      </View>
      {message.maskAttribution ? <GroupMaskAvatar {...message.maskAttribution} deviceId={deviceId} /> : null}
    </GroupMessageOriginal></PaneRightAnchor>;
  }
  const planCard = message.kind === 'plan' ? <BotGroupPlanCard plan={plan} fallback={message.content} members={members} identityFor={identityFor} deviceId={deviceId} online={online}
          runningSince={runningSince} doneAt={new Map(plan?.steps.flatMap(step => {
            const message = step.resultMessageId ? planMessages.find(message => message.id === step.resultMessageId && message.planId === plan.id) : undefined;
            return message ? [[step.position, message.createdAt] as const] : [];
          }))}
          actionable={planActionable} reassignable={planReassignable} pending={planPending}
          onStart={() => onPlanAction('start')} onDismiss={() => onPlanAction('dismiss')} onEditStep={onEditStep} onAutoContinueChange={onPlanAutoContinue} /> : null;
  if (message.kind === 'plan' && plan?.kind === 'talk') return <GroupMessageOriginal highlighted={highlighted} highlightNonce={highlightNonce} style={styles.botRow} testID="botGroup.message.plan" messageId={message.id}>
    <View style={styles.avatarSpacer} />
    <View style={styles.botColumn}>
      {inlineDate && headerTime ? <Text numberOfLines={1} style={styles.messageTime}>{headerTime}</Text> : null}
      {planCard}
    </View>
  </GroupMessageOriginal>;
  const isPlanCard = message.kind === 'plan';
  const isOtherHuman = !isPlanCard && message.authorKind === 'user' && message.isSelf === false;
  const organizer = isPlanCard ? members.find(candidate => candidate.botId === plan?.organizerBotId) : undefined;
  const authorDisplayName = isPlanCard
    ? (organizer ? botGroupMentionDisplayName(organizer) : plan?.organizerName || '')
    : (member && !member.assistant && message.authorKind !== 'system' ? botGroupMentionDisplayName(member) : '') || message.authorName || member?.name || '';
  const author = isPlanCard
    ? identityFor(plan?.organizerBotId ?? '', authorDisplayName)
    : identityFor(message.authorBotId ?? '', authorDisplayName);
  const authorAvatar = <BotGroupAuthorAvatar style={styles.avatarSlot} deviceId={deviceId} identity={author} online={online}
    member={isPlanCard ? organizer : member} assistantEnabled={assistantEnabled}
    onMention={!message.deleted && (isPlanCard || message.authorKind === 'bot' || isOtherHuman) ? onMentionMember : undefined}>
    {message.maskAttribution ? <GroupMaskAvatar {...message.maskAttribution} deviceId={deviceId} /> : null}
  </BotGroupAuthorAvatar>;
  if (isPlanCard || message.maskAttribution) continued = false;
  if (isPlanCard) {
    return <GroupMessageOriginal highlighted={highlighted} highlightNonce={highlightNonce} style={[styles.botRow, continued && styles.botRowContinued]} testID="botGroup.message.plan" messageId={message.id}>
      {authorAvatar}
      <View style={styles.botColumn}>
        <View style={[styles.authorRow, topic && styles.topicAuthorRow]}>
          <Text numberOfLines={1} style={styles.authorName}>{authorDisplayName || author.name}</Text>
          {headerTime ? <Text numberOfLines={1} style={styles.messageTime}>{headerTime}</Text> : null}
          {isRoot ? <Text style={styles.threadCaption}>{t('groupChat.thread.root')}</Text> : null}
          {plan?.kind !== 'talk' ? <BotGroupOrganizerTag /> : null}
        </View>
        {message.process && message.process.groupId === groupId ? <BotGroupProcess process={message.process} owned={member?.isOwned === true}
          deviceId={member?.homeDeviceId || deviceId || ''} /> : null}
        {planCard}
      </View>
    </GroupMessageOriginal>;
  }
  if (topicCard) {
    const replyCount = message.replyCount ?? 0;
    const isSelfTopic = message.authorKind === 'user' && message.isSelf !== false;
    const topicUnreadCount = message.threadUnread?.count ?? 0;
    const topicUnreadMentioned = message.threadUnread?.mentioned === true;
    const latestReplies = replyCount > 0 ? (message.threadPreview?.replies.slice(-Math.min(2, replyCount)) ?? []).flatMap(reply => {
      const attachment = reply.attachments[0];
      const summary = groupPluginSummary(reply.text, t('plugins.title')).replace(/\s+/g, ' ').trim()
        || (attachment ? t(attachment.category === 'image' ? 'groupChat.thread.rootKind.image' : 'groupChat.thread.rootKind.file') : '');
      const time = Number.isFinite(reply.createdAt) && reply.createdAt > 0
        ? formatBotMessageGroupTime(reply.createdAt, i18n.language, timelineDay) : '';
      return summary ? [{ id: reply.id, authorBotId: reply.authorBotId, author: reply.authorName.trim(), summary, time }] : [];
    }) : [];
    const replyCountLabel = t('groupChat.thread.replyCount', { count: replyCount });
    return <GroupMessageOriginal highlighted={highlighted} highlightNonce={highlightNonce} style={styles.topicCardRow} testID="botGroup.topicCard" messageId={message.id}>
      {authorAvatar}
      <View style={styles.topicCardColumn}>
        <View style={styles.authorRow}>
          <Text numberOfLines={1} style={styles.authorName}>{authorDisplayName || author.name}</Text>
          {isSelfTopic ? <View style={styles.departmentPill} testID="botGroup.topicCard.selfTag">
            <Text numberOfLines={1} style={styles.departmentText}>{t('groupChat.mask.catchup.me')}</Text>
          </View> : null}
          {isOtherHuman && member?.external === true ? <BotGroupExternalBadge /> : null}
          {isOtherHuman && member?.department ? <View style={styles.departmentPill} testID="botGroup.author.department">
            <Text numberOfLines={1} style={styles.departmentText}>{member.department}</Text>
          </View> : null}
          {headerTime ? <Text numberOfLines={1} style={styles.messageTime}>{headerTime}</Text> : null}
          {message.locked ? <View style={styles.lockedBadge} testID="botGroup.topicCard.lockedBadge">
            <Lock size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
            <Text style={styles.lockedBadgeText}>{t('groupChat.topicCard.lockedBadge')}</Text>
          </View> : null}
        </View>
        <View style={[
          styles.topicCardShell,
          wallpaper !== 'none' && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) },
        ]}>
          <BotGroupPressableMessage
            variant="row"
            disabled={!onLongPressMessage}
            onLongPress={onLongPressMessage}
            style={styles.topicCardContent}
            testID={`botGroup.message.press.${message.id}`}
          >
            {message.process && message.process.groupId === groupId ? <BotGroupProcess process={message.process} owned={member?.isOwned === true}
              deviceId={member?.homeDeviceId || deviceId || ''} /> : null}
            {messageTitle ? <Text style={styles.topicCardTitle} testID="botGroup.message.title">{messageTitle}</Text> : null}
            <MobileTopicCardBody>
              <View style={styles.botMessageContent}>
                {quoteDisplay ? <BotGroupQuote surface="compact" display={quoteDisplay} onPress={interactive ? onLocateQuote : undefined} /> : null}
                {renderAttachments('left')}
                {content.trim() ? <BotGroupMarkdownText selectable={false} onRichSend={onRichSend} messageId={message.id} messageKey={`group:${deviceId}:${groupId}:${message.id}`} richContent active={richContentActive} interactive={interactive} inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={inlineAttachmentIds ? openInlineAttachment : undefined} onOpenDiagram={onOpenDiagram} content={content} authorKind={message.authorKind} mentionContext={contentMentionContext} /> : null}
                {pluginCard}
                {message.task ? <BotGroupTaskCard task={message.task} owned={member !== undefined && member.isOwned !== false}
                  deviceId={member?.homeDeviceId || deviceId || ''} /> : null}
                <BotGroupHandoffFiles files={message.files} />
              </View>
            </MobileTopicCardBody>
            <BotGroupMessageTasks
              liveTasks={message.liveTasks ?? (message.liveTask ? [message.liveTask] : undefined)}
              process={message.process}
              groupId={groupId}
              hostDeviceId={member?.homeDeviceId || deviceId || undefined}
            />
          </BotGroupPressableMessage>
          {footer ? <View style={styles.topicCardReactions}>{footer}</View> : null}
          {onOpenTopicCard && replyCount > 0 ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('groupChat.thread.open')}
            accessibilityValue={{ text: replyCountLabel }}
            accessibilityHint={latestReplies.length > 0 ? latestReplies.map(reply => reply.author ? `${reply.author}: ${reply.summary}` : reply.summary).join(' · ') : undefined}
            onPress={onOpenTopicCard}
            style={({ pressed }) => [styles.topicCardReplyBlock, !footer && styles.topicCardReplyBlockAlone, pressed && styles.topicCardReplyBlockPressed]}
            testID="botGroup.topicCard.replyBar"
          >
            <View style={styles.topicCardReplyHeader} testID="botGroup.topicCard.replyHeader">
              <View style={styles.topicCardFooterLeft}>
                {message.locked
                  ? <Lock size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
                  : <MessageSquare size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />}
                <Text style={styles.topicCardFooterCount} testID="botGroup.topicCard.replyCount">{replyCountLabel}</Text>
                {topicUnreadMentioned ? (
                  <View style={styles.topicCardUnreadPill} testID="botGroup.topicCard.unreadMention">
                    <View style={styles.topicCardUnreadDot} />
                    <Text style={styles.topicCardUnreadText}>{t('groupChat.thread.mentioned')}</Text>
                  </View>
                ) : null}
                {topicUnreadCount > 0 ? (
                  <View style={styles.topicCardUnreadPill} testID="botGroup.topicCard.unreadCount">
                    <Text style={styles.topicCardUnreadText}>{t('groupChat.thread.newReplies', { count: topicUnreadCount })}</Text>
                  </View>
                ) : null}
              </View>
              <ChevronRight style={styles.topicCardReplyChevron} size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
            </View>
            {latestReplies.map(reply => <View key={reply.id} style={styles.topicCardLatestReply} testID="botGroup.topicCard.latestReply">
              <View style={styles.topicCardLatestReplyAvatar} testID="botGroup.topicCard.latestReply.avatar">
                <BotGroupAvatar deviceId={deviceId} online={online} identity={identityFor(reply.authorBotId ?? '', reply.author)} size={iconSize.md} />
              </View>
              {reply.author ? <Text numberOfLines={1} style={styles.topicCardLatestReplyAuthor} testID="botGroup.topicCard.latestReply.author">{reply.author}</Text> : null}
              <Text numberOfLines={1} style={styles.topicCardLatestReplyText} testID="botGroup.topicCard.latestReply.summary"><TopicReplySummary text={reply.summary} /></Text>
              {reply.time ? <Text numberOfLines={1} style={styles.topicCardLatestReplyTime} testID="botGroup.topicCard.latestReply.time">{reply.time}</Text> : null}
            </View>)}
          </Pressable> : onOpenTopicCard ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t(message.locked ? 'groupChat.topicCard.viewTopic' : 'groupChat.topicCard.replyTopic')}
            onPress={onOpenTopicCard}
            style={({ pressed }) => [styles.topicCardReplyBar, pressed && styles.topicCardFooterPressed]}
            testID="botGroup.topicCard.replyBar"
          >
            <View style={styles.topicCardReplyRow}>
              <View style={styles.topicCardFooterLeft}>
                {message.locked
                  ? <Lock size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
                  : <MessageSquare size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />}
                <Text style={styles.topicCardFooterLabel}>{t(message.locked ? 'groupChat.topicCard.viewTopic' : 'groupChat.topicCard.replyTopic')}</Text>
              </View>
            </View>
          </Pressable> : null}
        </View>
      </View>
    </GroupMessageOriginal>;
  }
  return <View style={[styles.botBlock, continued && styles.botRowContinued]} testID="botGroup.message.bot">
    <GroupMessageOriginal highlighted={highlighted} highlightNonce={highlightNonce} continued={continued} style={styles.botRow} messageId={message.id}>
      {continued ? <View style={styles.avatarSpacer} /> : authorAvatar}
      <View style={styles.botColumn}>
        <BotGroupPressableMessage
          variant="row"
          disabled={!onLongPressMessage}
          onLongPress={onLongPressMessage}
          style={styles.botBlock}
          testID={`botGroup.message.press.${message.id}`}
        >
          {continued ? null : <View style={[styles.authorRow, topic && styles.topicAuthorRow]}>
            <Text numberOfLines={1} style={styles.authorName}>{authorDisplayName || author.name}</Text>
            {isOtherHuman && member?.external === true ? <BotGroupExternalBadge /> : null}
            {isOtherHuman && member?.department ? <View style={styles.departmentPill} testID="botGroup.author.department">
              <Text numberOfLines={1} style={styles.departmentText}>{member.department}</Text>
            </View> : null}
            {headerTime ? <Text numberOfLines={1} style={styles.messageTime}>{headerTime}</Text> : null}
            {isRoot ? <Text style={styles.threadCaption}>{t('groupChat.thread.root')}</Text> : null}
            {!message.threadRootId && message.locked ? <View style={styles.lockedBadge} testID="botGroup.topicCard.lockedBadge">
              <Lock size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
              <Text style={styles.lockedBadgeText}>{t('groupChat.topicCard.lockedBadge')}</Text>
            </View> : null}
          </View>}
          {message.process && message.process.groupId === groupId ? <BotGroupProcess process={message.process} owned={member?.isOwned === true}
            deviceId={member?.homeDeviceId || deviceId || ''} /> : null}
          {quoteDisplay ? <BotGroupQuote surface="compact" display={quoteDisplay} onPress={interactive ? onLocateQuote : undefined} /> : null}
          {shareThreadHeader ? <View style={styles.shareThreadHeader}>{shareThreadHeader}</View> : null}
          <View style={styles.botMessageContent}>
            {messageTitle ? <Text style={styles.messageTitle} testID="botGroup.message.title">{messageTitle}</Text> : null}
            {renderAttachments('left')}
            {message.threadShare && !authoredShare ? <BotGroupThreadShare pluginShares={pluginShares} deviceId={deviceId} groupId={groupId} historyRevision={historyRevision} selectable={false} messageId={message.id} messageKey={`group:${deviceId}:${groupId}:${message.threadShare.messageId}`} active={richContentActive} interactive={interactive} onOpenDiagram={onOpenDiagram} onRetry={onRetrySource} share={message.threadShare} mentionContext={contentMentionContext} resolveMedia={resolveMedia} resolveServerMedia={resolveServerMedia} />
              : content.trim() ? <BotGroupMarkdownText readOnly={!!message.threadShare} selectable={false} onRichSend={onRichSend} messageId={message.id} messageKey={`group:${deviceId}:${groupId}:${message.id}`} richContent active={richContentActive} interactive={interactive} inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={inlineAttachmentIds ? openInlineAttachment : undefined} onOpenDiagram={onOpenDiagram} content={content} authorKind={message.authorKind} mentionContext={contentMentionContext} /> : null}
                {pluginCard}
          </View>
          {message.task ? <BotGroupTaskCard task={message.task} owned={member !== undefined && member.isOwned !== false}
            deviceId={member?.homeDeviceId || deviceId || ''} /> : null}
          <BotGroupHandoffFiles files={message.files} />
          <BotGroupMessageTasks
            liveTasks={message.liveTasks ?? (message.liveTask ? [message.liveTask] : undefined)}
            process={message.process}
            groupId={groupId}
            hostDeviceId={member?.homeDeviceId || deviceId || undefined}
          />
          {shareFooter}
        </BotGroupPressableMessage>
      </View>
    </GroupMessageOriginal>
    {footer}
  </View>;
});

const BotGroupMessageFooterSlot = memo(function BotGroupMessageFooterSlot({
  groupId,
  message,
  showReactions,
  ownMessage,
  canReact,
  onToggleReaction,
  onInspectReactions,
  threadEntry,
  inlineFailure,
  sharedNotice,
}: {
  groupId: string;
  message: BotGroupMessageView;
  showReactions: boolean;
  ownMessage: boolean;
  canReact: boolean;
  onToggleReaction(emoji: string, nextPresent: boolean): void;
  onInspectReactions(initialEmoji?: string): void;
  threadEntry: ReactNode;
  inlineFailure?: ReactNode;
  sharedNotice: ReactNode;
}) {
  const styles = useThemedStyles(makeStyles);
  const liveReactions = useOptimisticReactions(showReactions ? groupId : undefined, message).reactions;
  const hasReactions = showReactions && (liveReactions?.length ?? 0) > 0;
  if (!hasReactions && !threadEntry && !inlineFailure && !sharedNotice) return null;
  return (
    <View
      style={[!ownMessage && styles.indented, styles.messageFooter, ownMessage && styles.ownMessageFooter]}
    >
      {hasReactions ? (
        <BotGroupReactionBar
          messageId={message.id}
          reactions={liveReactions}
          align={ownMessage ? 'right' : 'left'}
          canToggle={canReact}
          onToggle={onToggleReaction}
          onInspect={onInspectReactions}
        />
      ) : null}
      {threadEntry || inlineFailure ? (
        <View
          style={[
            styles.threadFailureRow,
            ownMessage && (threadEntry && inlineFailure ? styles.ownThreadFailureRowSplit : styles.ownThreadFailureRow),
          ]}
          testID="botGroup.threadFailureRow"
        >
          {threadEntry}
          {inlineFailure}
        </View>
      ) : null}
      {sharedNotice}
    </View>
  );
});

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.surface },
  flex: { flex: 1 },
  hiddenPane: { opacity: 0 },
  overlayPane: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  composerContainer: { flexShrink: 1 },
  hiddenComposer: { display: 'none' },
  liveFrame: { position: 'absolute', top: 0, bottom: 0, left: 0, width: '100%' },
  newMessages: { position: 'absolute', bottom: spacing.lg - spacing.xs, right: spacing.lg - spacing.xs, padding: spacing.xs, alignItems: 'flex-end', gap: spacing.sm, maxWidth: '90%' },
  newMessagesButton: { backgroundColor: colors.surfaceElevated },
  mentionHint: { flexDirection: 'row', alignItems: 'center', maxWidth: '100%', borderRadius: radius.pill, backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
  mentionHintAction: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingLeft: spacing.md, minHeight: 40, flexShrink: 1 },
  mentionHintText: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, flexShrink: 1 },
  mentionHintDot: { width: 6, height: 6, backgroundColor: colors.botUnread, borderRadius: radius.pill },
  mentionHintClose: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  locatedMessageHighlight: { position: 'absolute', top: -4, bottom: -4, left: -spacing.sm, right: -spacing.sm, borderRadius: radius.container },
  replyDraft: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm,
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, marginHorizontal: spacing.md, marginBottom: spacing.xs,
    paddingLeft: spacing.md, paddingRight: spacing.xs, paddingVertical: spacing.sm },
  replyDraftClose: { alignItems: 'center', justifyContent: 'center', height: 44, width: 44 },
  replyDraftCloseIcon: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill, height: 26, width: 26 },
  replyDraftBody: { flex: 1, minWidth: 0 },
  userQuote: { alignSelf: 'flex-start', maxWidth: '100%' },
  shareThreadHeader: { alignSelf: 'flex-start', maxWidth: '100%', marginBottom: spacing.xs },
  pendingRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: spacing.sm },
  pendingText: { color: colors.textTertiary, fontVariant: ['tabular-nums'], fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  floatingHeader: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  unavailableHeader: { paddingHorizontal: spacing.lg, alignItems: 'flex-start' },
  emptyActions: { flexDirection: 'row', justifyContent: 'center', gap: spacing.sm, marginTop: spacing.lg },
  threadTimeline: { justifyContent: 'flex-start' },
  threadBoundary: { paddingTop: spacing.md, gap: spacing.sm },
  shareHeader: { minHeight: 44, paddingLeft: spacing.sm },
  shareDeliveries: { maxHeight: 160, flexGrow: 0 },
  sharePending: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  threadLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  unreadBoundary: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  unreadLine: { flex: 1, height: 1, backgroundColor: colors.botUnread, opacity: 0.3 },
  unreadLabel: { ...textStyles.unreadDivider, color: colors.botUnread },
  threadMeta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: spacing.sm },
  threadCaption: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  messageTime: { flexShrink: 0, color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, fontVariant: ['tabular-nums'] },
  threadEmpty: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, paddingVertical: spacing.sm },
  messageFooter: { width: '100%', alignItems: 'flex-start' },
  ownMessageFooter: { alignItems: 'flex-end' },
  threadFailureRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-start',
    columnGap: spacing.md,
    rowGap: spacing.xs,
    maxWidth: '100%',
  },
  ownThreadFailureRow: { justifyContent: 'flex-end' },
  ownThreadFailureRowSplit: { width: '100%', justifyContent: 'space-between' },
  timeline: { flexGrow: 1, justifyContent: 'flex-end', gap: spacing.xl, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  item: { gap: spacing.md },
  indented: { paddingLeft: BOT_GROUP_MESSAGE_AVATAR_SIZE + REPLY_AVATAR_GAP },
  offline: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center',
    paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  statusBannerInset: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  olderNote: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
  time: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, fontVariant: ['tabular-nums'], textAlign: 'center' },
  notice: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
  joinedNoticeButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', alignSelf: 'center', gap: spacing.xs, maxWidth: '88%', paddingHorizontal: spacing.sm, paddingVertical: 2 },
  joinedNoticeButtonExpanded: { flexDirection: 'column', gap: 2 },
  joinedNoticeButtonPressed: { opacity: 0.65 },
  joinedNoticeText: { flexShrink: 1 },
  dividerText: { flexShrink: 1, color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
  userRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  userColumn: { flex: 1, minWidth: 0, alignItems: 'flex-end', gap: spacing.xs },
  userMessageContent: { width: '100%', alignItems: 'flex-end', gap: spacing.xs },
  botMessageContent: { gap: spacing.xs },
  messageTitle: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, marginBottom: spacing.xs },
  topicCardRow: { flexDirection: 'row', alignItems: 'flex-start', gap: REPLY_AVATAR_GAP },
  topicCardColumn: { flex: 1, minWidth: 0, gap: spacing.xs },
  topicCardShell: { width: '100%', borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surfaceElevated, overflow: 'hidden' },
  topicCardContent: { paddingHorizontal: spacing.md, paddingTop: spacing.md, paddingBottom: spacing.sm, gap: spacing.xs },
  topicCardTitle: { color: colors.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold },
  topicCardBodyWrap: { position: 'relative' },
  topicCardBodyCollapsed: { maxHeight: MOBILE_TOPIC_CARD_COLLAPSED_HEIGHT, overflow: 'hidden' },
  topicCardExpandBar: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingTop: spacing.lg, paddingBottom: spacing.xs, alignItems: 'center', justifyContent: 'flex-end', backgroundColor: colors.surfaceElevated },
  topicCardCollapseRow: { paddingTop: spacing.sm, alignItems: 'center' },
  topicCardExpandPill: { paddingHorizontal: spacing.lg, minHeight: 28, borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
  topicCardExpandText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  topicCardCollapseText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  topicCardReactions: { paddingHorizontal: spacing.md },
  topicCardFooter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, paddingHorizontal: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  topicCardFooterPressed: { backgroundColor: colors.surfaceChip },
  topicCardReplyBar: { paddingHorizontal: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  topicCardReplyRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44 },
  topicCardReplyBlock: { marginHorizontal: spacing.md, marginBottom: spacing.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 44, gap: spacing.xs + 2, borderRadius: radius.control, backgroundColor: colors.surfaceChip },
  topicCardReplyBlockAlone: { marginTop: spacing.xs },
  topicCardReplyBlockPressed: { opacity: 0.72 },
  topicCardReplyHeader: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: spacing.sm, rowGap: spacing.xs, minHeight: lineHeight.bodySmall },
  topicCardReplyChevron: { marginStart: 'auto' },
  topicCardLatestReply: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2, minWidth: 0 },
  topicCardLatestReplyAvatar: { flexShrink: 0 },
  topicCardLatestReplyAuthor: { flexShrink: 1, maxWidth: '40%', fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textPrimary, fontWeight: fontWeight.semibold },
  topicCardLatestReplyText: { flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  topicCardLatestReplyTime: { flexShrink: 0, maxWidth: '30%', color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  topicCardFooterLeft: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs, flexShrink: 1 },
  topicCardFooterCount: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold, fontVariant: ['tabular-nums'] },
  topicCardFooterLabel: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  lockedBadge: { flexDirection: 'row', alignItems: 'center', gap: 3, borderRadius: radius.pill, paddingHorizontal: spacing.xs + 2, paddingVertical: 1, backgroundColor: colors.surfaceChip },
  lockedBadgeText: { color: colors.textSecondary, fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium },
  lockedBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, backgroundColor: colors.surfaceElevated },
  lockedBarLead: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, flex: 1, minWidth: 0 },
  lockedBarText: { flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  topicCardUnreadPill: { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: radius.pill, paddingHorizontal: spacing.xs + 2, paddingVertical: 1, backgroundColor: colors.surfaceElevated },
  topicCardUnreadDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  topicCardUnreadText: { color: colors.textPrimary, fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
  userBubble: { ...messageBubbleBase, ...userMessageBubble(colors) },
  userBubbleCompact: compactMessageBubble,
  botBlock: { gap: spacing.xs },
  botRow: { flexDirection: 'row', alignItems: 'flex-start', gap: REPLY_AVATAR_GAP },
  botRowContinued: { marginTop: -(spacing.xl - spacing.sm) },
  avatarSlot: { marginTop: 2 },
  avatarSpacer: { width: BOT_GROUP_MESSAGE_AVATAR_SIZE },
  botColumn: { flex: 1, minWidth: 0, gap: spacing.xs },
  topicAuthorRow: { alignItems: 'baseline' },
  authorRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: BOT_GROUP_MESSAGE_AVATAR_SIZE },
  authorName: { flexShrink: 1, color: colors.textTertiary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  departmentPill: { flexShrink: 1, maxWidth: 160, borderRadius: radius.pill, paddingHorizontal: spacing.xs + 2, backgroundColor: colors.surfaceChip },
  departmentText: { color: colors.textSecondary, fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium },
  threadsButtonIcon: { position: 'relative', alignItems: 'center', justifyContent: 'center' },
  threadsButtonDot: { position: 'absolute', top: -1, right: -2, width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.botUnread },
});
