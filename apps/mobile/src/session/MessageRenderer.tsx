import { useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import { parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { SettingsLinkSpan } from './SettingsLinkSpan';
import { groupExternalLinkDisplay, groupExternalLinkText } from './groupExternalLinkDisplay';
import type { ViewInstance } from 'react-native';
import { resolveAttachmentPreviewSource } from './messagePayload';
import {
  PreviewHeader,
  PreviewFooter,
} from "./PreviewChrome";
import { RemoteAttachmentPreview } from "./RemoteAttachmentPreview";
import { pickLiveWorkPreview, projectWorkTimeline, type WorkTimelineNode, segmentTeammateWork, summarizeTeammateWork, teammateWorkSummaryText } from '@cindy/maker-shared/work-activity-projection';
import { TeammateProcess, TeammateWorkSegment, useTeammateElapsedTitle } from './TeammateProcess';
import { ProcessDisclosureViewport, useProcessDisclosureViewport } from './useProcessDisclosureViewport';
import { VideoSitePreview } from './VideoSitePreview';
import { InlineVideoPlayer } from './InlineVideoPlayer';
import { youtubeVideo } from '@cindy/maker-shared/rich-answer';
import { richVisualStyle, splitRichAnswer, richAnswerText, richMediaSource, richMarkdown, richString, type RichNode } from '@cindy/maker-shared/rich-answer';
import { RichAnswer } from './RichAnswer';
import { readFailedImageDelivery, readToolProcessMedia, readToolProcessText } from '@cindy/maker-shared/tool-process-media';
import { formatCollabToolResultText } from '@cindy/maker-shared/tool-use-descriptor';
import { PluginCardActions } from '@/plugins/PluginCardActions';
import { McpAppCard } from './McpAppCard';
import { RichContentContext } from './richContentContext';
import { RichContentRuntime } from './richContentRuntime';
import { MessageListItemViewableContext, MessageListVisibility, MessageListVisibilityContext, useMessageListItemVisible } from './messageListVisibility';
import { LegendListRowContext, useRowStateHook } from './listRowState';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import { AudioAttachmentCard } from './AudioAttachmentCard';
import { CompanionLearningFooter } from './CompanionLearningFooter';
import { CompanionTaskResultCard } from './CompanionTaskResultCard';
import {
  CompanionStartedTasks,
  CompanionTaskLetterOpen,
  CompanionTaskLetterPill,
} from './CompanionTaskLinks';
import { botTaskResultKey, readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import type { ErrorDiagnosisSource } from './errorDiagnosisPrompt';
import { AgentErrorDetails } from './AgentErrorDetails';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { localizeAgentError } from './agentErrorI18n';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { CompanionThreadSummary, type CompanionThreads } from './CompanionThreads';
import { companionTimeGroupRows, companionTurnContinuations } from './companionConversationPresentation';
import { CompanionMessageActions } from './CompanionMessageActions';
import { compactMessageBubble, messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { MarkdownBlockCopyButton } from './MarkdownBlockCopyButton';
import { BotGroupQuote } from './BotGroupQuote';
import { companionReplyQuoteDisplay, companionReplyQuoteFor } from './companionReplyQuote';
import type { ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { useMessageHistoryActive, useMessageHistoryPositioning } from './messageHistoryActivity';
import { usePaneViewport } from '@/platform/AdaptiveWindowContext';
import {
  messageReadingPosition,
  shouldRestoreMobileReadingPosition,
  subscribeMessageReadingPositionHydration,
  type MessageReadingPosition,
} from './messageReadingPosition';
import { PluginInvocationHeader } from './PluginInvocationHeader';
import { PlanStepLight } from './PlanStepLight';
import { companionPluginWorkEntries, type PluginInvocation } from './pluginInvocations';
import { useAuth } from '@/auth/AuthContext';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isScopedPeer } from '@cindy/device-link';
import { subagentActivityLabelKey, type SubagentDetailTarget } from '@/device-link/piSubagentControl';
import { downloadRemoteMediaShareTemp } from './remoteMediaDiskCacheExpo';
import { usePluginResultCard } from './usePluginResultCard';
import { MessageListRevealContext, MessageListKeepKeyboardContext } from './messageListReveal';
import { extractPayloadToolResultMedia, managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { attachmentPreviewKind, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { AuthorizationMessageCard } from './AuthorizationMessageCard';
import { AskUserHistoryCard, type AskUserFollowUpSubmission } from './AskUserHistoryCard';
import {
  findAskQuestionContextTarget,
  type AskQuestionContextMessage,
  type AskUserFollowUpEntry,
} from '@cindy/maker-shared/interaction';
import { collectBotMessageTimeGroups, formatBotMessageGroupTime, type BotTimelineMessage } from '@cindy/maker-shared/botTimeline';
import { VoiceCallHistoryCard } from './VoiceCallHistoryCard';
import { CompanionMessageCard } from '@/session/CompanionMessageCard';
import { CompanionEntering } from '@/session/CompanionEntering';
import { LOCAL_SEND_FRESH_MS, localSendStartedAt } from '@/session/localSendMotion';
import { mobileDebugEnabled, mobileDebugLog } from '@/debug/mobileDebugLog';
import { createScrollDebugSampler } from '@/debug/scrollDebugSampler';
import { errorText, resolvedUrlKind } from '@/debug/fileDiagnostics';
import { createContext, Fragment, lazy, memo, Suspense, useId, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type Dispatch, type ReactElement, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageLoadingImage, MessageImagePlaceholder } from './MessageLoadingImage';
import { ChatMediaTintColor } from './ChatMediaTint';
import {
  ATTACHMENT_INTRINSIC_CACHE_MAX,
  attachmentIntrinsicSizeCache,
} from './attachmentIntrinsicSizeCache';
import { InputHandoffRecordRow } from '@/inputHandoff/InputHandoffRecordRow';
import {
  ArrowLeftRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleStop,
  Copy,
  Ellipsis,
  ExternalLink,
  Ghost,
  ListTodo,
  MessageSquare,
  Monitor,
  RefreshCw,
  Pencil,
  PencilLine,
  Share as ShareIcon,
  Send,
  Smartphone,
  Split,
  Sparkles,
  Timer,
  Trash2,
  Undo2,
  X,
} from 'lucide-react-native';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Easing,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  StatusBar,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
  type LayoutChangeEvent,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import {
  LegendList,
  useRecyclingState,
  type LegendListMetrics,
  type OnViewableItemsChangedInfo,
  type LegendListRef,
} from '@legendapp/list/react-native';
import { HighlightedCodeText } from './HighlightedCodeText';
import { buildComposerTouchLayout } from '@/session/composerTouchLayout';
import { useFoldableExpandedState } from '@/session/expandedBlockMemory';
import { WorkOverviewLine, WorkRhythmBar, WorkStepText, WorkTimelineHeading, WorkTimelineTrack, workStepLayout, workStepStatusKey } from './WorkTimeline';
import { CompactActivityIndicator, ToolActivityRow, toolActivityStyles } from './ToolActivityRow';
import {
  joinChatQuoteTextSegments,
  parseChatQuoteSegments,
  type ChatQuote,
} from '@cindy/maker-shared/chat-quotes';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { QuoteCapsule } from '@/session/QuoteCapsule';
import { MessageListActionButton } from './MessageListActionButton';
import { MessageScrollToBottomButton, SCROLL_TO_BOTTOM_FAB_SIZE } from './MessageScrollToBottomButton';
import { mobileAgentLabelFromUnknown } from '@/session/sessionAgentSwitch';
import {
  NativePullDownMenu,
  showActionMenu,
  usesNativePullDownMenu,
  usesSystemActionMenu,
} from '@/platform/chrome';
import { MessageActionSheet } from '@/session/MessageActionSheet';
import { playHaptic } from '@/platform/haptics';
import { MessageUsageCost } from '@/session/MessageUsageCost';
import { FailedSamplingNotice } from '@/session/FailedSamplingNotice';
import { ModelMismatchNotice } from '@/session/ModelMismatchNotice';
import { NoticeExplainButton } from '@/session/NoticeExplainSheet';
import { resolveMobileErrorExplain } from '@/session/chatErrorExplain';
import { messageCostParts } from '@cindy/maker-shared/usage-cost-details';
import { streamingSpeechText } from '@cindy/maker-shared/speech-text';
import { ReplyReadAloudContext } from '@/voice-call/ReplyReadAloudContext';
import { buildMobileMessageMenu, type MobileMessageMenuActionId } from '@/session/messageActionMenu';
import { isShareableMessage } from '@/session/shareSelectionStore';
import {
  ShareMessageCheckbox,
  MessageBodyText,
} from '@/session/ShareMessageCheckbox';
import { SentInlineAtomBody } from '@/session/SentInlineAtomBody';
import {
  composerDocumentFromSerializedMessage,
  type ComposerDocument,
} from '@/session/composerDocument';
import {
  buildVisibleSentInlineTokens,
  sentInlineTokensDisplayText,
  type SentInlineToken,
} from '@/session/sentMessageAtoms';
import { SelectionQuoteContext } from '@/session/selectionQuote';
import { InlineReferenceChip } from './InlineReferenceChip';
import { CornerDownRight } from 'lucide-react-native';
import { MarkdownSelectableText, MarkdownSelectableSpan } from './MarkdownSelectableText';
import { MarkdownListParagraph } from './MarkdownListParagraph';
// Passive formatting inside a selectable iOS block stays a raw UITextView child without the share-row gesture context.
import { UITextView } from 'react-native-uitextview';
import {
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT,
} from '@/session/MobileComposerInputRow';
import { MAX_FONT_SIZE_MULTIPLIER, Text } from '@/components/AppText';
import { pluginCardPlainText } from '@/plugins/pluginCardText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type {
  NormalizedAttachment,
  NormalizedRemoteMessage,
  NormalizedToolDiff,
  NormalizedToolMedia,
} from '@/session/messageNormalize';
import type {
  MobileToolInputDetail,
  MobileToolInputProjection,
} from '@/session/messageToolPayloadProjection';
import {
  buildAttachmentPayload,
  buildDiffPayload,
  buildFilePayload,
  buildMediaPayload,
  buildMermaidPayload,
  buildTextPayload,
  buildToolResultPayload,
  formatDiffPayloadView,
  payloadMediaKindLabel,
  summarizeMessagePayloadBody,
  summarizeMessagePayloadPreview,
  summarizeMessagePayload,
  type FormattedDiffPayloadLine,
  type MessagePayload,
  type MessagePayloadPreview,
} from '@/session/messagePayload';
import { partitionMessageAttachments, svgAttachmentForDisplay } from '@/session/messageAttachments';
import {
  AUTOMATION_USER_MESSAGE_COLLAPSED_LINES,
  AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  LONG_USER_MESSAGE_COLLAPSED_LINES,
  LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
  mayExceedVisualLineThreshold,
  resolveUserMessageCollapse,
} from '@/session/userMessageCollapse';
import {
  collectMobileMessageGalleryImages,
  galleryImageIndexForPayload,
  isLightboxMediaKind,
  lightboxImagesForPayload,
  collectMobileMessageAttachmentPayloads,
  type MobileMessageGalleryImage,
} from '@/session/messageGallery';
import {
  applySentAttachmentThumbOverlay,
  getSentAttachmentThumbUri,
  useSentAttachmentThumbsVersion,
} from '@/session/sentAttachmentThumbStore';
import type { GetSentMessageImagePreview, SentMessageImagePreview } from '@/session/sentMessageImagePreviews';
import {
  buildMobileMessageCopyText,
  copyMessageText,
  formatMessageAbsoluteTime,
  formatMessageRelativeTime,
  formatMessageTurnCost,
  formatMessageTurnTokens,
  mobileMessageShowsActionBar,
  writeClipboardText,
  type MobileMessageControlActionId,
  type CopyMessageStatus,
} from '@/session/messageActions';
import {
  describeTextPreviewFailure,
  remoteFilePreviewKind,
  textPreviewStatusText,
  type TextFilePreviewState,
} from '@/session/filePreview';
import {
  groupMobileMarkdownSelectableBlocks,
  safeUtf16SliceEnd,
  mobileMarkdownListMarkerText,
  mobileMarkdownTableToTsv,
  mobileMarkdownManagedImagePreviewUrl,
  isMobileMarkdownImageDirectUrl,
  mobileMarkdownImageAltChipText,
  mobileMarkdownImageTitle,
  mobileMarkdownImageUrlForWorkdir,
  mobileMarkdownInlineImageSize,
  cachedMobileMarkdownDocument,
  parseMobileMarkdownIncremental,
  rememberMobileMarkdownDocument,
  parseMobileMarkdownInlines,
  type MobileMarkdownParseResult,
  type MobileMarkdownBlock,
  type MobileMarkdownBlockGroup,
  type MobileMarkdownInline,
  type MobileMarkdownInlineMark,
  type MobileMarkdownTextRunGroupingOptions,
} from '@/session/messageMarkdown';
import { MarkdownBlockContent } from '@/session/MarkdownBlockContent';
import { useMarkdownSessionLinkTitles } from '@/session/useMarkdownSessionLinkTitles';
import {
  isCindyDeepLinkUrl,
  parseProjectDeepLinkUrl,
  parseSessionDeepLinkUrl,
  projectDisplayName,
  type SessionDeepLinkTarget,
} from '@/session/sessionLinks';
import {
  chatPathLabelReadsAsFileReference,
  classifyChatPathLinkTarget,
  classifyInlineCodePathCandidate,
} from '@/session/chatPathCandidate';
import { ChatFilePathContext, MarkdownLinkActivationContext, useMarkdownLinkActivation } from '@/session/chatFilePathContext';
import { messageSenderDisplay } from '@cindy/maker-shared/message-sender';
import { AgentMessageView } from '@/session/AgentMessageView';
import { MailLinkSpan } from '@/session/MailLinkSpan';
import { ChatPathChipSpan } from '@/session/ChatPathChipSpan';
import { useMarkdownSessionLink } from '@/session/useMarkdownSessionLink';
import { TableMessageDocument, TableDocumentListContext, TableDocumentRow, useTableDocumentList } from '@/session/TableMessageDocument';
import { supportsTableMessageDocument } from '@/session/tableMessageHtml';
import {
  useRemoteDeviceIdentity,
} from '@/session/remoteSessionStore';
import {
  parseSourceSessionTarget,
  readMessageDispatchRoute,
  messageDispatchRouteMismatch,
  messageDispatchRouteLabel,
  shouldShowSourceDevice,
  type MessageSourceDevice,
  type MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import {
  automationOriginLabel,
  imSourceHeaderTitle,
  sessionOriginLabel,
  sourceDeviceLabel,
  sourceIdText,
  sourcePluginLabel,
} from '@/session/messageSourceLabels';
import { buildMobileMarkdownTableColumnWidths } from '@/session/messageTableLayout';
import { buildPayloadHeaderLayout, buildPayloadModalSafeArea } from '@/session/payloadHeaderLayout';
import { buildPayloadBodyLayout, type PayloadBodyLayout } from '@/session/payloadBodyLayout';
import {
  buildMessageHierarchyLayout,
  type MessageHierarchyLayout,
} from '@/session/messageHierarchyLayout';
import {
  buildMessageContentLayout,
  nextSettledContentWidth,
  type MessageContentLayout,
} from '@/session/messageContentLayout';
import { buildMobileReadableViewportLayout } from '@/session/responsiveViewportLayout';
import {
  type MobileAgentTaskItem,
  type MobileMessageItem,
  type MobileMessageRenderItem,
  type MobileThinkingItem,
  type MobileTodoCardItem,
  type MobileTodoItem,
  type MobileSubagentGroupItem,
  type MobileToolGroupItem,
  type MobileToolMediaItem,
  type MobileWorkChildItem,
  type MobileWorkGroupItem,
} from '@/session/messageRenderModel';
import {
  OutboxHistoryConfirmationRow,
  PendingSendBubble,
  type PendingSendBubbleActions,
} from '@/session/PendingSendBubble';
import { buildMobileMessageListExtraData } from '@/session/pendingSendItems';
import { dedupeToolMediaByUrl } from '@cindy/maker-shared/message-render';
import { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
import {
  buildAgentTaskCardModel,
  type AgentTaskCardModel,
  type AgentTaskStatus,
} from '@cindy/maker-shared/agent-task';
import {
  buildMessageActionBarPresentation,
  formatToolRowText,
  summarizeMessageBubblePresentation,
  summarizeTodoCardPresentation,
  summarizeToolGroupPresentation,
  summarizeToolRowPresentation,
  summarizeWorkGroupPresentation,
  todoStatusPresentation,
  type MessageActionBarItemId,
  type ToolRowPresentation,
} from '@/session/messagePresentation';
import {
  formatRemoteMediaSize,
  mediaLoadFailureKey,
  isDesktopLocalMediaUrl,
  isDirectPreviewableMediaUrl,
  type MobileResolvedRemoteMedia,
  type ResolveRemoteMediaFn,
} from '@/session/remoteMedia';
import {
  attachmentImageDisplaySize,
  attachmentTileLayout,
  mediaThumbnailPhase,
  shouldAutoResolveMediaThumbnail,
  type AttachmentImageIntrinsicSize,
  type MediaThumbnailResolveState,
} from '@/session/mediaThumbnail';
import { AttachmentImageFrame, AttachmentImageRow } from '@/session/AttachmentImageRow';
import { userImageTileHeight } from '@cindy/maker-shared/user-image-strip';
import { RemoteMediaPlayerWebView } from '@/session/mediaPlayerWebView';
import type {
  MobileMediaPlayerKind,
  MobileMediaPlayerStatus,
} from '@/session/mediaPlayerWebViewHtml';
import { formatAgentSwitchLocationLabel, formatMobileSystemCard, handoffCoverageKey } from '@/session/systemCard';
import { MobileBoundaryNotice } from '@/session/MobileBoundaryNotice';
import { formatModelRecoveryAction, formatModelSourceSwitch } from '@cindy/maker-shared/agent-input-projection';
import {
  getMobileAutoResumePresentation,
  isMobileAutoResumeRowInFlight,
  toggleMobileAutoResumeExpanded,
} from '@/session/autoResumePresentation';
import type { ContinuationInFlightProjectionCapability } from '@/session/types';
import {
  mobileWorkActivityKey,
  mobileWorkFoldCounts,
  mobileWorkFoldRhythm,
  projectMobileWorkActivities,
  projectLiveMobileWorkActivities,
  type MobileProjectedToolActivity,
  sameMobileWorkToolActivity,
} from '@/session/workActivityProjection';
import { logUnhandledRenderItem } from '@/session/assertNever';
import type { OrcaCollabCard as OrcaCollabCardModel } from '@/session/orcaCollab';
import {
  buildMessageLoadEarlierAction,
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMessageWindowUpdate,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  isNearMessageListBottom,
  MOBILE_ANCHOR_VERIFY_TOLERANCE,
  mobileLoadEarlierPrefetchThreshold,
  mobileMessageListKeysSignature,
  mobileMvcpSettleDeadline,
  mobileMessageListTopPadding,
  MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE,
  MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
  type MessageScrollMetrics,
  mobileMessageListBottomPadding,
  resolveMobileNearBottomOnScroll,
  shouldAutoLoadEarlier,
  shouldPreserveMobileHistoryBrowseIntent,
  shouldRepinMobileFollowOnViewportExpand,
  shouldResetTurnTopOverride,
  shouldUnpinMobileFollowOnDrag,
  mobileMessageListNearBottomThreshold,
} from '@/session/messageScroll';
import { createMobileTailFollower, type MobileTailFollower } from '@/session/messageTailFollower';
import {
  captureMobileHistoryAnchor,
  isMobileHistoryAnchorSettled,
  mobileHistoryAnchorCorrectionStatus,
  mobileHistoryPrependUsesAppOwnedAnchor,
  mobileHistoryTopOffsetAdjustment,
  resolveMobileHistoryAnchorOffset,
  type MobileHistoryAnchor,
  type MobileHistoryAnchorPendingCorrection,
  type MobileHistoryAnchorResolveState,
} from '@/session/messageHistoryAnchor';
import {
  mobileMessageHistoryAnchorIdentity,
  mobileMessageHistoryOnlyExpandedFirstWorkGroup,
  mobileMessageHistoryRowKeyByIdentity,
} from '@/session/messageHistoryAnchorIdentity';
import { ImageLightbox, type ImageLightboxAnnotationConfig } from '@/session/ImageLightbox';
import {
  MermaidDiagramWebView,
  writeMermaidExportPngTemp,
  type MermaidDiagramWebViewHandle,
} from '@/session/mermaidWebView';
import { MathFormulaWebView } from '@/session/mathWebView';
import { getMobileMessageWebViewMetrics } from '@/session/mobileMessageWebViewMetrics';
import {
  getMobileMarkdownRenderMetrics,
  recordMobileMarkdownCacheHit,
  recordMobileMarkdownParse,
  recordMobileMessageRenderItem,
} from '@/session/mobileMarkdownRenderMetrics';
import { tokenizeInlineMath } from '@cindy/maker-shared/math-markdown';
import type { RemoteTextFilePreviewResult } from '@/device-link/mobileMakerTransport';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { fontWeight, lineHeight, motionDuration, radius, spacing, typeScale } from '@/theme/tokens';
import { iconSize, iconStroke, monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { createReadingStyles } from '@/theme/useReadingStyles';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { isOwnUserBubble } from './userBubbleOwnership';
import { i18n } from '@/i18n';
import { formatLocalizedDuration } from '@/session/sessionDurationFormat';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
import { mobileToolRowWording } from '@/i18n/toolWording';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { useStableValue } from '@/utils/useStableValue';
import { mapContentEqual, sameArrayIdentity } from '@/utils/valueEquality';
import type { HistoryReadingTail, HistoryWorkLine } from '@cindy/maker-shared/message-window';

// The message list is imported by history renderers that never open this sheet.
const PiSubagentControlSheet = lazy(async () => ({
  default: (await import('./PiSubagentControlSheet')).PiSubagentControlSheet,
}));

const MESSAGE_CONTROL_HIT_SLOP = { bottom: 10, left: 10, right: 10, top: 10 };
const MESSAGE_CONTROL_TOUCH_SIZE = 44;
const MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD = 5;
const MESSAGE_LIST_VIEWABILITY_CONFIG_ID = 'message-heavy-content';

// Heavy Markdown blocks inherit the visibility of their outer list cell. Nested
// work/sub-agent cards should not create a second visibility window of their own.
export const MessageHeavyContentVisibilityContext = createContext(true);
const MarkdownRemoteMediaContext = createContext<ResolveRemoteMediaFn | undefined>(undefined);
/**
 * Teammate progress titles change with every running step. Only the running work row reads
 * them, so they travel by context: putting them in row actions re-rendered every visible row.
 */
const CompanionChatContext = createContext<{ active: boolean; working?: string | null; attention?: string }>({ active: false });

/**
 * Row event handler with a fixed identity. The task page rebuilds most handlers whenever the
 * task summary changes (each activity push); passing those through row actions re-rendered
 * every visible row. Calls reach the latest handler, and presence still follows the prop so
 * menus keep the same entries.
 */
function useLatestHandler<A extends unknown[], R>(
  handler: ((...args: A) => R) | undefined,
): ((...args: A) => R) | undefined {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const stable = useCallback((...args: A) => handlerRef.current?.(...args) as R, []);
  return handler ? stable : undefined;
}

/** 分享模式吸顶 check 与行内 check 共用 44px 触达高度。 */
const SHARE_STICKY_CHECK_HEIGHT = 44;
const STICKY_SHARE_CHECK_THROTTLE_MS = 150;
// LegendList 变高 item 的初始估高(仅影响首帧布局定位,LegendList 挂载后按实测尺寸修正)。
/** Bound the hidden initial correction so live measurement churn cannot blank the list for seconds. */
const MOBILE_INITIAL_REVEAL_MAX_MS = 300;
const WAITING_FOR_ENTRY_BOOKMARK = Symbol('waiting for reading bookmark');
const noReadingPositionHydration = () => false;
/** Maximum time a native imperative scroll may be reported as in-flight. */
const MOBILE_PROGRAMMATIC_SCROLL_SETTLE_MS = 1000;
/** Animated jump-to-latest commands get a little more time to settle. */
const MOBILE_PROGRAMMATIC_ANIMATED_SCROLL_SETTLE_MS = 1400;
/** Cold-open history fill is useful, but bounded so a short/duplicate host page cannot drain history forever. */
const MAX_INITIAL_HISTORY_AUTOFILL_PAGES = 3;
// Keep the initial pool large enough for short message/work-group rows. An
// overestimate forces on-demand container growth during a fast fling, which is
// both a mount spike and a DEV LogBox update in the middle of Fabric commits.
const MOBILE_MESSAGE_ESTIMATED_ITEM_SIZE = 100;
/** Manual prepend anchoring retries layout positions for at most ~3 seconds, even under resize churn. */
const MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES = 180;
const MOBILE_HISTORY_ANCHOR_VERIFY_MAX_MS = 3000;
const MOBILE_HISTORY_ANCHOR_STABLE_FRAMES = 2;
const MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR = mobileHistoryPrependUsesAppOwnedAnchor(
  Platform.OS,
);
const MOBILE_SCROLL_HISTORY_EVALUATION_INTERVAL_MS = 64;
const ANDROID_SELECTABLE_TEXT_RUN_MAX_BLOCKS = 12;
const SELECTABLE_TEXT_RUN_MAX_UTF16_LENGTH = 1800;
const ANDROID_SELECTABLE_TEXT_RUN_MAX_INLINE_FRAGMENTS = 20;
const ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS: MobileMarkdownTextRunGroupingOptions = {
  maxTextRunBlocks: ANDROID_SELECTABLE_TEXT_RUN_MAX_BLOCKS,
  maxTextRunUtf16Length: SELECTABLE_TEXT_RUN_MAX_UTF16_LENGTH,
  maxTextRunInlineFragments: ANDROID_SELECTABLE_TEXT_RUN_MAX_INLINE_FRAGMENTS,
};
// LegendList 预渲距离(px,视口外每侧):约 1 屏,挂载集小 → 滚动 mount 帧压进一帧内(见 listperf 实测)。
const MOBILE_MESSAGE_DRAW_DISTANCE = 800;
const FOLDABLE_HEADER_HIT_SLOP = { bottom: 10, left: 4, right: 4, top: 10 };

function mobileMessageListItemType(item: MobileMessageRenderItem): MobileMessageRenderItem['type'] {
  // A confirmed local send keeps the same logical row as its optimistic bubble.
  // Reusing the message pool preserves the measured height while the item data
  // changes from pending_send to the persisted message.
  return item.type === 'pending_send' ? 'message' : item.type;
}

function resolveMobileMessageHistoryAnchorOffset(
  anchor: MobileHistoryAnchor,
  state: MobileHistoryAnchorResolveState,
  topOffsetAdjustment: number,
): number | null {
  return resolveMobileHistoryAnchorOffset(anchor, {
    ...state,
    topOffsetAdjustment,
    keyByIdentity: state.data
      ? (identityKey) => mobileMessageHistoryRowKeyByIdentity(
        state.data as readonly MobileMessageRenderItem[],
        identityKey,
      )
      : undefined,
  });
}

interface MobileHistoryPrependTransaction {
  anchor: MobileHistoryAnchor | null;
  anchorStable: boolean;
  continueAfterRegroup: boolean;
  generation: number;
  pageCommitted: boolean;
  pendingCorrection: MobileHistoryAnchorPendingCorrection | null;
  promiseSettled: boolean;
  startItems: readonly MobileMessageRenderItem[];
  startProgressKey: string | null;
  userInitiated: boolean;
  userControlledAfterCommit: boolean;
  userControlledDuringRequest: boolean;
  userHandoffPending: boolean;
  verifyDeadlineAt: number;
}
const stylesStatic = StyleSheet.create({
  workActivityIconSlot: {
    alignItems: 'center',
    height: lineHeight.bodySmall,
    justifyContent: 'center',
    width: iconSize.md,
  },
});


function isTextRunContinuationGroup(group: MobileMarkdownBlockGroup): boolean {
  return group.type === 'text_run' && group.textRunContinuation === true;
}

/** Composer-ready user message body with product quotes kept out of raw text. */
export interface MobileMessageDraft {
  document: ComposerDocument;
  text: string;
  quotes: readonly ChatQuote[];
  /** marker 不进入可见输入框；未编辑时用这份原文保证 quote / prose 顺序不变。 */
  orderedBody?: string;
}

export type MobileMessageActionBusyKind = 'fork' | 'rewind' | 'delete';

/** 编辑最后一条用户消息:载入 composer 的正文 + 原消息附件(重发时原样带回)。 */
export interface MobileMessageEditDraft extends MobileMessageDraft {
  attachments: readonly NormalizedAttachment[];
}

/** Desktop BotAvatar `sm` beside teammate replies; exported so the host renders a matching portrait. */
export const COMPANION_AVATAR_SIZE = 28;
const COMPANION_AVATAR_GAP = 10;

/** 伙伴私聊引用回复与「回复对应的消息」（docs/product-rules/cindy-bots-runtime.md）。 */
export interface CompanionQuoteOptions {
  names: { owner: string; companion: string };
  /** 「显示回复对应的消息」本机偏好。 */
  showReplyTargets: boolean;
  /** Put a quote of this message above the composer. */
  onQuote: (quote: ChatReplyQuote) => void;
  /** Scroll to and highlight a message of this chat, loading it first when needed. */
  onLocate: (clientId: string) => void;
}

interface CompanionQuoteActions extends CompanionQuoteOptions {
  /** The message as this chat has it loaded; reads the latest list without re-rendering every row. */
  getMessage: (clientId: string) => NormalizedRemoteMessage | undefined;
  /** Whether `assistantClientId` is the last loaded reply of the turn it answers. */
  isLastReplyFor: (assistantClientId: string) => boolean;
}

interface MessageActions {
  onOpenSubagent?: (provider: SubagentDetailTarget['provider'], runIdOrAlias: string) => void;
  onRetryImageDelivery?: (imageId: string) => Promise<void>;
  companion?: boolean;
  intermediateProcess?: boolean;
  companionQuoteActions?: CompanionQuoteActions;
  companionThreads?: CompanionThreads;
  onCompanionReadThrough?: (at: number) => void;
  onOpenCompanionSettings?: (page: 'memory' | 'capabilities') => void;
  /** Teammate portrait beside its replies (Desktop withAssistantAvatar). */
  companionAvatar?: ReactNode;
  /** Top-level rows continuing the same teammate turn retain only the avatar inset. */
  companionTurnContinuation?: boolean;
  /** First visible message of each five-minute teammate time group → its timestamp. */
  companionTimeGroups?: ReadonlyMap<string, number>;
  companionPluginWork?: ReturnType<typeof companionPluginWorkEntries>;
  /** Device hosting plugin results; independent of a filesystem workdir. */
  remoteDeviceId?: string;
  /** 长按/操作条「复制消息链接」:复制该消息的会话深链(带 ?message= 锚点)。 */
  onCopyMessageLink?: (clientId: string) => void;
  /** Insert this message's anchored link as an atom in the active composer. */
  onAddMessageToComposer?: (clientId: string) => void;
  onSideChatMessage?: (text: string) => void;
  onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
  /**
   * chat-text-quote:选中消息文字 → 系统选择菜单「添加到对话」项的采集回调
   * (会话页写入 chatQuoteStore)。未传时选区采集整体关闭(context 为 null,
   * 只读宿主零开销)。当前仅 iOS 16+ 生效(Android RN Text 无系统菜单扩展点)。
   */
  onQuoteSelection?: (quote: { text: string }) => void;
  onForkMessage?: (clientId: string, draft?: MobileMessageDraft) => void;
  onDeleteMessage?: (clientId: string) => void;
  onLoadEarlier?: () => void | Promise<void>;
  onOpenForkOrigin?: () => void;
  /** 「由任务「X」发送」来源标签点击:跳到同一设备或指定设备上的来源任务与来源对话段。 */
  onOpenOriginSession?: (sessionId: string, focusClientId?: string) => void;
  /** 群聊来源（sourceGroup / groupRequest / groupThread）点击:跳到原群聊及对应消息或话题。 */
  onOpenSourceGroup?: (group: { groupId: string; messageId?: string; threadRootId?: string }) => void;
  /**
   * 本机(这台手机)的 device-link 设备 id:设备来源标签只标「别的设备」发来的消息,
   * 本机发出的不标(shouldShowSourceDevice)。
   */
  viewerDeviceId?: string | null;
  /** 「从手机「X」发送」设备标签点击:打开设备详情;设备已删除时由宿主提示。 */
  onOpenSourceDevice?: (deviceId: string) => void;
  onOpenPayload?: (payload: MessagePayload) => void;
  /**
   * 带点击来源打开:sourceGroupKey 为点开时所在的顶层 render item key,看图器据此
   * 确定「同一条消息」的翻页范围。顶层列表项把 onOpenPayload 包成它(见
   * RenderListItemView),组件内照常调 onOpenPayload。
   */
  onOpenPayloadFromItem?: (payload: MessagePayload, sourceGroupKey: string) => void;
  onLoadToolInput?: (ref: MobileToolInputProjection) => Promise<MobileToolInputDetail>;
  /** 正文里会话深链 chip(xdt-maker://session/…)点击回调,app 内跳转。 */
  onOpenSessionLink?: (url: string) => void;
  onPreviewRewind?: (clientId: string, draft: MobileMessageDraft) => void;
  /** 编辑最后一条用户消息(对齐桌面铅笔入口);未传时不显示。 */
  onEditMessage?: (clientId: string, draft: MobileMessageEditDraft) => void;
  /** 正在 composer 里编辑的消息:它的编辑按钮保持禁用。 */
  editingMessageClientId?: string | null;
  onEnterShareSelection?: (clientId: string) => void;
  onShareableMessageViewChange?: (clientId: string, view: ViewInstance | null) => void;
  shareSelectionActive?: boolean;
  shareSelectionBusy?: boolean;
  /** 待发送气泡(pending_send 项)的展开态与队列操作回调。 */
  pendingSend?: PendingSendBubbleActions;
  getSentImagePreview?: GetSentMessageImagePreview;
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>;
  onReleaseRemoteMedia?: (sourceUrl: string, media: MobileResolvedRemoteMedia) => void;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  onFollowUpAskUser?: (submission: AskUserFollowUpSubmission) => Promise<boolean> | boolean | void;
  askUserFollowUpIndex?: ReadonlyMap<string, AskUserFollowUpEntry>;
  askUserContextMessages?: readonly AskQuestionContextMessage[];
  onJumpToMessage?: (clientId: string) => void;
  busyClientId?: string | null;
  busyAction?: MobileMessageActionBusyKind | null;
  canLoadEarlier?: boolean;
  loadingEarlier?: boolean;
  screenWidth?: number;
  /** 会话是否流式中:驱动工具行 running/done 状态(未 settled 且流式中才显示进行中)。 */
  isSessionStreaming?: boolean;
  /** 当前 maker vendor turn 是否仍在运行；旧端续跑归属兜底只允许使用这条窄信号。 */
  makerTurnRunning?: boolean;
  /** 当前 vendor turn 的自动续跑 owner。 */
  continuationTurnClientId?: string | null;
  /** 只有明确识别为 legacy 的投影才允许使用最后一条输入的兼容判据。 */
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  /** 含自动续跑合成行、排除 steer 的最后一条用户输入。 */
  lastUserInputClientId?: string | null;
  /** 已加载窗口里最后一条用户消息(含 steer):只有它挂编辑入口。 */
  lastUserMessageClientId?: string | null;
  /** 已关闭提示、仍是任务结尾的临时故障:只有这一行历史错误卡显示「重试」。 */
  retryErrorClientId?: string | null;
  onRetryError?: () => void;
  retryErrorBusy?: boolean;
}

/** Optional-Map content equality for useStableValue: both absent, or same keys with equal values. */
function sameMapEntries<V>(
  a: ReadonlyMap<string, V> | undefined,
  b: ReadonlyMap<string, V> | undefined,
  valueEqual: (x: V, y: V) => boolean,
): boolean {
  return a === b || (!!a && !!b && mapContentEqual(a, b, valueEqual));
}

export function MessageRenderer({
  sessionId,
  parentIsPi = false,
  companion = false,
  companionQuote,
  companionThreads,
  conversationHeader,
  companionWorkingLabel,
  companionAttentionLabel,
  onOpenCompanionSettings,
  companionAvatar,
  companionPluginInvocations,
  remoteDeviceId,
  topOverlayHeight,
  focusedItemKey,
  followLatestRequestKey,
  items,
  itemsStructureKey,
  readingTail,
  readingTailFresh = true,
  onCopyMessageLink,
  onAddMessageToComposer,
  onSideChatMessage,
  onDiagnoseError,
  retryErrorClientId,
  onRetryError,
  retryErrorBusy,
  onForkMessage,
  onDeleteMessage,
  onLoadEarlier,
  onLoadToolInput,
  onRetryImageDelivery,
  onOpenForkOrigin,
  onOpenOriginSession,
  onOpenSourceGroup,
  viewerDeviceId,
  onOpenSourceDevice,
  onOpenSessionLink,
  onPreviewRewind,
  onEditMessage,
  editingMessageClientId,
  onEnterShareSelection,
  shareSelectionActive,
  shareSelectionBusy,
  onQuoteSelection,
  pendingSend,
  pendingSendGroupKeys,
  getSentImagePreview,
  onReadTextFilePreview,
  onReleaseRemoteMedia,
  onResolveRemoteMedia,
  onFollowUpAskUser,
  askUserFollowUpIndex,
  askUserContextMessages,
  onJumpToMessage,
  onShareImage,
  imageAnnotation,
  busyClientId,
  busyAction,
  canLoadEarlier,
  emptyTestID,
  emptyMessage,
  bottomOverlayHeight,
  contentBottomInset,
  renderScrollComponent,
  isSessionStreaming,
  makerTurnRunning,
  continuationTurnClientId,
  continuationInFlightProjectionCapability,
  loadingEarlier,
  loadEarlierProgressKey,
  focusedRequestKey,
  queueFooter,
  scrollResetKey,
  isReadingPositionActive,
  onCompanionReadThrough,
  syncingWhileEmpty,
  testID,
  devExposeList,
  devRecycleItems = false,
}: {
  /** Data-owning task identity for the durable Pi Subagent detail and control channels. */
  sessionId?: string;
  parentIsPi?: boolean;
  companion?: boolean;
  /** Companion private chats only; ordinary tasks keep their existing message actions. */
  companionQuote?: CompanionQuoteOptions;
  companionThreads?: CompanionThreads;
  conversationHeader?: ReactNode;
  onOpenCompanionSettings?: (page: 'memory' | 'capabilities') => void;
  companionWorkingLabel?: string | null;
  companionAttentionLabel?: string;
  companionAvatar?: ReactNode;
  companionPluginInvocations?: ReadonlyMap<string, PluginInvocation[]>;
  /** Offscreen preload and disappearing native screens must not replace the user's bookmark. */
  isReadingPositionActive?: () => boolean;
  bottomOverlayHeight?: number;
  /** 列表滚动容器；任务页用它让聊天记录往下拖到输入框顶边时交给输入框（composerPullThrough）。 */
  renderScrollComponent?: (props: ScrollViewProps) => ReactElement<ScrollViewProps>;
  /** Floating composers reserve a stable tail gap while their expanded surface overlays history. */
  contentBottomInset?: number;
  /** 顶部 chrome(绝对定位半透明工具栏)实测高度:内容顶部按此让位,详见 mobileMessageListTopPadding。 */
  topOverlayHeight?: number;
  focusedItemKey?: string | null;
  focusedRequestKey?: number | string | null;
  followLatestRequestKey?: number | string | null;
  items: readonly MobileMessageRenderItem[];
  /** Live outbox, queued and settling rows; an absent source cannot retain its viewer forever. */
  pendingSendGroupKeys?: ReadonlySet<string>;
  /** Stable while streaming only changes row content; structural list derivations key off this. */
  itemsStructureKey?: unknown;
  /** Latest source message or lazy history endpoint, independent of loaded details. */
  readingTail?: HistoryReadingTail;
  /** A cached outline can position the list but cannot consume the entry check. */
  readingTailFresh?: boolean | (() => boolean);
  /** Oldest loaded host cursor; synthetic cards must not mask successful history prepends. */
  loadEarlierProgressKey?: string | null;
  emptyTestID?: string;
  emptyMessage?: string;
  /** 排队消息 inline 区(InlineQueueSection),渲染在最后一条消息之后、随内容滚动。 */
  queueFooter?: ReactNode;
  scrollResetKey?: string;
  /** 空列表且本次打开的首同步未完成:渲染「正在同步」占位(延迟显形防闪)而非「暂无消息」。 */
  syncingWhileEmpty?: boolean;
  testID?: string;
  /** DEV-only A/B override for listperf; regular screens match production and recycle rows. */
  devRecycleItems?: boolean;
  /** 全屏图片查看器的分享回调(由会话屏落地本地文件后唤起系统分享单)。 */
  onShareImage?: (
    media: Extract<MessagePayload, { kind: 'media' }>['media'],
    displayUri: string,
    mimeType?: string,
    /** 取件已知的对象字节数:分享落盘可据此跳过超预算的 LRU 写入。 */
    sizeBytes?: number,
  ) => void | Promise<void>;
  /** 全屏图片查看器的圈点标注配置(画笔 → 发送到对话;由会话屏接线附件管线)。 */
  imageAnnotation?: ImageLightboxAnnotationConfig;
  onEnterShareSelection?: (clientId: string) => void;
  shareSelectionActive?: boolean;
  shareSelectionBusy?: boolean;
  /** DEV-only:把内部列表控制器暴露给性能 harness 驱动自动滚动(临时,profiling/回归测量用)。 */
  devExposeList?: (api: {
    scrollTo: (y: number) => void;
    getMetrics: () => { contentHeight: number; offsetY: number; viewportHeight: number;
    };
    getWebViewMetrics: typeof getMobileMessageWebViewMetrics;
    getMarkdownMetrics: typeof getMobileMarkdownRenderMetrics;
  }) => void;
} & MessageActions) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const historyActive = useMessageHistoryActive();
  const { accountGeneration } = useAuth();
  const bookmarkDeviceId = scrollResetKey ? remoteDeviceId : undefined;
  const historyViewportKey = useMemo(() => JSON.stringify([accountGeneration, bookmarkDeviceId, scrollResetKey]),
    [accountGeneration, bookmarkDeviceId, scrollResetKey]);
  const richContent = useMemo(() => (Platform.OS === 'android' ? new RichContentRuntime() : null),
    [scrollResetKey, remoteDeviceId, accountGeneration]);
  useEffect(() => () => richContent?.clear(), [richContent]);
  // Match LegendList's key: a new list must never inherit old visibility.
  const listRef = useRef<LegendListRef>(null);
  const messageListVisibility = useMemo(() => new MessageListVisibility(
    () => listRef.current?.getNativeScrollRef()?.getBoundingClientRect?.(),
  ), [historyViewportKey]);
  const tableDocuments = useTableDocumentList(richContent);
  const historyPositioning = useMessageHistoryPositioning();
  const historyPositioningRef = useRef(historyPositioning);
  historyPositioningRef.current = historyPositioning;
  const historyActiveRef = useRef(historyActive);
  historyActiveRef.current = historyActive;
  const readingPosition = useMemo(() => scrollResetKey && bookmarkDeviceId
    ? messageReadingPosition(bookmarkDeviceId, scrollResetKey) : null, [bookmarkDeviceId, scrollResetKey, accountGeneration]);
  const bookmarkHydrating = useSyncExternalStore(
    subscribeMessageReadingPositionHydration, readingPosition?.isHydrating ?? noReadingPositionHydration,
    noReadingPositionHydration,
  );
  const readingPositionActiveRef = useRef(isReadingPositionActive);
  readingPositionActiveRef.current = isReadingPositionActive;
  const itemStructureIdentity = itemsStructureKey ?? items;
  const itemsForStructureRef = useRef(items);
  itemsForStructureRef.current = items;
  const readingTailRef = useRef(readingTail);
  readingTailRef.current = readingTail;
  const canUseReadingTail = useCallback(
    () => typeof readingTailFresh === 'function' ? readingTailFresh() : readingTailFresh, [readingTailFresh],
  );
  const shouldRestoreSavedPosition = shouldRestoreMobileReadingPosition(
    readingPosition?.read(), canUseReadingTail() ? readingTailRef.current : undefined,
  );
  // undefined = new activation; null = consumed or yielded to a user action.
  const entryBookmarkRef = useRef<MessageReadingPosition | typeof WAITING_FOR_ENTRY_BOOKMARK | null | undefined>(undefined);
  const firstUserMessageClientId = useMemo(
    () => findFirstUserMessageClientId(itemsForStructureRef.current),
    [itemStructureIdentity],
  );
  const lastUserInputClientId = useMemo(
    () => findLastUserInputClientId(itemsForStructureRef.current),
    [itemStructureIdentity],
  );
  const lastUserMessageClientId = useMemo(
    () => findLastUserMessageClientId(itemsForStructureRef.current),
    [itemStructureIdentity],
  );
  const focusedItemKeyRef = useRef(focusedItemKey);
  focusedItemKeyRef.current = focusedItemKey;
  const listMetricsRef = useRef<LegendListMetrics>({ footerSize: 0, headerSize: 0 });
  const listTopPaddingRef = useRef(0);
  const listBottomPaddingRef = useRef(0);
  const shareableMessageViewsRef = useRef(new Map<string, ViewInstance>());
  const windowDimensions = usePaneViewport();
  const viewportLayout = useMemo(() => buildMobileReadableViewportLayout({
    screenHeight: windowDimensions.height,
    screenWidth: windowDimensions.width,
  }), [windowDimensions.height, windowDimensions.width]);
  const wideContentInset = viewportLayout.wideViewport
    ? Math.max(0, (windowDimensions.width - viewportLayout.contentMaxWidth) / 2)
    : 0;
  const nearBottomRef = useRef(!shouldRestoreSavedPosition);
  const anchoredTurnTopKeyRef = useRef<string | null>(null);
  const explicitBottomOverrideKeyRef = useRef<string | null>(null);
  const replyBaselineContentHeightRef = useRef<{ key: string; height: number } | null>(null);
  // ── 拖动手势追踪(贴底跟随的意图解除用)──
  // 拖动期间(onScrollBeginDrag ~ onScrollEndDrag)相对起点累计上移超过死区
  // → 立即解除跟随(shouldUnpinMobileFollowOnDrag),不看近底距离阈值——
  // 距离阈值(≥228px)在流式期间与程序化贴底滚动竞态,慢速小幅上滑会被反复拽回
  // (桌面版同源 bug 的手机版变体,见 messageScroll.ts)。
  const isDraggingRef = useRef(false);
  const isMomentumScrollingRef = useRef(false);
  const dragStartOffsetYRef = useRef<number | null>(null);
  // Keyboard dismissal can expand the viewport while the native drag is still active. Keep
  // that candidate until endDrag, when the final geometry can be evaluated without the drag
  // ownership guard masking an automatic return to the tail.
  const pendingViewportExpandPreviousHeightRef = useRef(0);
  // 用户是否主动拖动过(区分「冷开初始布局」与「用户上翻」):自动加载更早只在用户真拖过之后才允许,
  // 否则短会话(只加载了少量最新消息但 hasOlderMessages)冷开时会落在 onStartReachedThreshold 内、
  // 未经用户操作就自动拉历史(review P2)。切会话重置。
  const userScrollForOlderRef = useRef(false);
  // Android does not always emit onScrollBeginDrag when a list is already hard-clamped at
  // offset 0. Track raw downward touch displacement as a fallback history-browse intent.
  const historyTouchStartYRef = useRef<number | null>(null);
  const historyTouchTriggeredRef = useRef(false);
  // 冷开时自动补齐短初窗,最多连续拉三页；用户主动浏览后改走既有不限页的近顶预取。
  const initialHistoryAutofillRemainingRef = useRef(MAX_INITIAL_HISTORY_AUTOFILL_PAGES);
  // 上一次自动 load-earlier 触发时的首项 key:相同 = 上次尝试无进展(失败 / 拉回重复页),
  // 不再自动重试,防止对着打不出进展的 host 无限拉取。用户重新拖动 / 切会话时清除。
  const lastAutoLoadEarlierKeyRef = useRef<string | null>(null);
  const lastScrollHistoryEvaluationAtRef = useRef(0);
  const pendingScrollHistoryMetricsRef = useRef<MessageScrollMetrics | null>(null);
  const scrollHistoryEvaluationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptAutoLoadEarlierRef = useRef<(nativeMetrics?: MessageScrollMetrics) => void>(() => {});
  // 正在读「加载更早」拉回来的历史:抑制 handleContentSize 的大块撑高贴底,否则短会话(内容仍近底)
  // load-earlier 的 prepend 撑高会被误当成底部增长 → scrollToEnd 把用户从刚加载的历史拽回最新(review P1)。
  // 用户重新拖动 / 主动跳底 / 切会话时解除。
  const readingOlderRef = useRef(false);
  // 每次补页分配 generation：旧会话 / 旧请求的异步 settle 不得清掉新请求的抑制态。
  const readingOlderRequestGenerationRef = useRef(0);
  // Android data-change anchoring is app-owned; iOS keeps LegendList/RN's atomic native MVCP.
  // The shared transaction also suppresses follow-to-end until the page commit has settled.
  const historyPrependTransactionRef = useRef<MobileHistoryPrependTransaction | null>(null);
  const historyAnchorVerifyFrameRef = useRef<number | null>(null);
  const queuedLoadEarlierRef = useRef(false);
  const queuedLoadEarlierFlushFrameRef = useRef<number | null>(null);
  // On Android, keep native MVCP for ordinary data/size changes but turn it fully off before a
  // history request. LegendList maps either flag to the same RN ScrollView prop, so leaving size on
  // would still race the app-owned correction. iOS never flips this state.
  const [historyPrependNativeMvcpDisabled, setHistoryPrependNativeMvcpDisabled] = useState(false);
  const historyPrependNativeMvcpDisabledRef = useRef(historyPrependNativeMvcpDisabled);
  historyPrependNativeMvcpDisabledRef.current = historyPrependNativeMvcpDisabled;
  const loadingEarlierRef = useRef(loadingEarlier === true);
  loadingEarlierRef.current = loadingEarlier === true;
  // Data/size changes extend a short quiet window. During a manual prepend, the app-owned anchor
  // keeps correcting against the same key until that layout window ends.
  const mvcpSettleAtRef = useRef(0);
  const programmaticScrollGenerationRef = useRef(0);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollInFlightRef = useRef(false);
  const programmaticAnimatedScrollInFlightRef = useRef(false);
  const programmaticScrollSettleAtRef = useRef(0);
  const previousFollowLatestRequestKeyRef = useRef(followLatestRequestKey);
  const previousItemKeysRef = useRef<readonly string[]>([]);
  // LegendList updates getState().scroll optimistically before an imperative native scroll lands.
  // Only native ScrollView scroll/end-drag samples advance this ack source for Android prepend.
  const nativeScrollEventSequenceRef = useRef(0);
  const [sampleScrollDebug] = useState(createScrollDebugSampler);
  const scrollMetricsRef = useRef<MessageScrollMetrics>({
    contentHeight: 0,
    offsetY: 0,
    viewportHeight: 0,
  });
  const tailFollowerRef = useRef<MobileTailFollower | null>(null);
  const inlineEditorCountRef = useRef(0);
  const [processLeadingSpace, setProcessLeadingSpace] = useState<number | null>(null);
  const processViewport = useProcessDisclosureViewport(() => scrollMetricsRef.current, () => {
    // Short lists normally align to the bottom. Freeze that existing leading space while
    // inspecting; otherwise opening a fold removes it a frame at a time and lifts the header.
    const listState = listRef.current?.getState();
    // LegendList removes its last row gap with a negative container margin. In a short
    // bottom-aligned list, flex-end turns that gap into additional leading space.
    const trailingGapSpace = !conversationHeader && listState
      && listState.contentLength <= listState.scrollLength + 1 ? spacing.lg : 0;
    const leading = trailingGapSpace + Math.max(0, getCurrentHistoryTopOffsetAdjustment()
      - listTopPaddingRef.current - listMetricsRef.current.headerSize);
    setProcessLeadingSpace(previous => previous ?? leading);
    nearBottomRef.current = false;
    tailFollowerRef.current?.reset();
    clearProgrammaticScroll();
    userScrollForOlderRef.current = true;
    setIsAwayFromBottom(true);
  }, () => setProcessLeadingSpace(null));
  // 实际定位完成就直接显示；UI 线程只负责 300ms 兜底，不让繁忙 JS 无限延长隐藏。
  // 揭示沿用唯一 tail follower 的位置校验，不再额外等待或对旧消息做淡入。
  const initialAnchorDoneRef = useRef(false);
  const reopeningAnchorRef = useRef<{ anchor: MobileHistoryAnchor; expires: number; corrections: number;
  } | null>(null);
  const reopeningFrameRef = useRef<number | null>(null);
  const initialRevealGenerationRef = useRef(0);
  const initialRevealAnimationRef = useRef<Animated.CompositeAnimation | null>(null);
  const initialRevealProgress = useMemo(
    () => new Animated.Value(0),
    [historyViewportKey],
  );
  const [listRevealed, setListRevealed] = useState(false);
  // Animate a disposable cover, never the retained list. Fabric can restore an
  // old native opacity on a later layout even after JS switched the prop to 1.
  // Removing the cover on reveal makes delayed animation writes harmless.
  const initialRevealCoverOpacity = useMemo(() => initialRevealProgress.interpolate({
    inputRange: [0, 1], outputRange: [1, 0],
  }), [initialRevealProgress]);
  // Data/scroll readiness cannot prove that the native list is visible. Record the
  // JS visibility gate independently, including retained histories on reentry.
  useEffect(() => {
    mobileDebugLog('debug', 'recovery', 'message list visibility gate', {
      hostRef: remoteDeviceId?.slice(0, 8), sessionRef: scrollResetKey?.slice(0, 8),
      revealed: listRevealed, active: historyActive, positioning: historyPositioning,
      initialAnchorDone: initialAnchorDoneRef.current,
      revealAnimationPending: initialRevealAnimationRef.current !== null,
    });
  }, [remoteDeviceId, scrollResetKey, listRevealed, historyActive, historyPositioning]);
  // Re-evaluate the near-start predicate after a prepend request releases its ref-only lock.
  // Without a render tick, a user who remains at the top can stall after one page because the
  // page commit effect ran while readingOlderRef was still true.
  const [loadEarlierEvaluationVersion, setLoadEarlierEvaluationVersion] = useState(0);
  // Main immediately requests another page when a prepend only expands the first collapsed
  // `Worked for` row. The app-owned anchor transaction settles first, then consumes this one-shot.
  const regroupedHistoryContinuationRef = useRef(false);
  // 视口切换的 ref 复位必须在渲染期同步完成,不能只靠下方的 reset effect:
  // effect 在 paint 后异步执行,而重挂的新列表的首批 scroll /
  // onStartReached 回调、以及先于 reset effect 定义的 eligibility effect,都可能带着上个会话的
  // 「上翻意图」与去重记录先跑——冷开短窗口会在无用户操作时误触发自动拉历史(review P2)。
  // setState 类复位(浮标/红点等)不参与该竞态,仍留在下方 effect。
  const visibleCompanionReplyKeysRef = useRef(new Set<string>());
  const prevHistoryViewportKeyRef = useRef(historyViewportKey);
  if (prevHistoryViewportKeyRef.current !== historyViewportKey) {
    prevHistoryViewportKeyRef.current = historyViewportKey;
    processViewport.resume();
    visibleCompanionReplyKeysRef.current.clear();
    listMetricsRef.current = { footerSize: 0, headerSize: 0 };
    nearBottomRef.current = !shouldRestoreSavedPosition;
    anchoredTurnTopKeyRef.current = null;
    explicitBottomOverrideKeyRef.current = null;
    replyBaselineContentHeightRef.current = null;
    isDraggingRef.current = false;
    isMomentumScrollingRef.current = false;
    dragStartOffsetYRef.current = null;
    userScrollForOlderRef.current = false;
    historyTouchStartYRef.current = null;
    historyTouchTriggeredRef.current = false;
    initialHistoryAutofillRemainingRef.current = MAX_INITIAL_HISTORY_AUTOFILL_PAGES;
    lastAutoLoadEarlierKeyRef.current = null;
    lastScrollHistoryEvaluationAtRef.current = 0;
    pendingScrollHistoryMetricsRef.current = null;
    if (scrollHistoryEvaluationTimerRef.current !== null) {
      clearTimeout(scrollHistoryEvaluationTimerRef.current);
      scrollHistoryEvaluationTimerRef.current = null;
    }
    readingOlderRef.current = false;
    readingOlderRequestGenerationRef.current += 1;
    historyPrependTransactionRef.current = null;
    queuedLoadEarlierRef.current = false;
    regroupedHistoryContinuationRef.current = false;
    if (historyPrependNativeMvcpDisabled) setHistoryPrependNativeMvcpDisabled(false);
    if (queuedLoadEarlierFlushFrameRef.current !== null) {
      cancelAnimationFrame(queuedLoadEarlierFlushFrameRef.current);
      queuedLoadEarlierFlushFrameRef.current = null;
    }
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
    mvcpSettleAtRef.current = 0;
    programmaticScrollGenerationRef.current += 1;
    programmaticScrollInFlightRef.current = false;
    programmaticAnimatedScrollInFlightRef.current = false;
    programmaticScrollSettleAtRef.current = 0;
    if (programmaticScrollTimerRef.current !== null) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
    previousItemKeysRef.current = [];
    nativeScrollEventSequenceRef.current = 0;
    scrollMetricsRef.current = { contentHeight: 0, offsetY: 0, viewportHeight: 0 };
    tailFollowerRef.current?.reset();
    tailFollowerRef.current = null;
    initialAnchorDoneRef.current = false;
    entryBookmarkRef.current = undefined;
    reopeningAnchorRef.current = null;
    if (reopeningFrameRef.current !== null) {
      cancelAnimationFrame(reopeningFrameRef.current);
      reopeningFrameRef.current = null;
    }
    initialRevealGenerationRef.current += 1;
    initialRevealAnimationRef.current?.stop();
    initialRevealAnimationRef.current = null;
    setListRevealed(false);
  }
  const lastAppliedFocusKeyRef = useRef<string | null>(null);
  const [hasNewMessages, setHasNewMessagesState] = useState(false);
  const hasNewMessagesRef = useRef(false);
  const setHasNewMessages = useCallback((next: boolean) => {
    if (hasNewMessagesRef.current === next) return;
    hasNewMessagesRef.current = next;
    setHasNewMessagesState(next);
  }, []);
  const [isAwayFromBottom, setIsAwayFromBottomState] = useState(false);
  const isAwayFromBottomRef = useRef(false);
  const setIsAwayFromBottom = useCallback((next: boolean) => {
    if (isAwayFromBottomRef.current === next) return;
    isAwayFromBottomRef.current = next;
    setIsAwayFromBottomState(next);
  }, []);
  const companionReplyTimes = useMemo(() => {
    const times = new Map<string, number>();
    if (companion) for (const item of items) {
      if (item.type !== 'message' || item.message.kind !== 'assistant') continue;
      const stamp = new Date(item.message.createdAt).getTime();
      if (Number.isFinite(stamp)) times.set(item.key, stamp);
    }
    return times;
  }, [companion, items]);
  const acknowledgeCompanionRead = useCallback(() => {
    if (!companion || !onCompanionReadThrough || !listRevealed || !initialAnchorDoneRef.current
      || isSessionStreaming || !historyActiveRef.current || !nearBottomRef.current
      || isReadingPositionActive?.() === false) return;
    const { contentHeight, viewportHeight, offsetY } = scrollMetricsRef.current;
    // Follow intent starts true before native layout; it is not proof of having read the tail.
    if (viewportHeight <= 0 || contentHeight <= 0
      || contentHeight - viewportHeight - offsetY > mobileMessageListNearBottomThreshold(bottomOverlayHeight)) return;
    let at = 0;
    for (const key of visibleCompanionReplyKeysRef.current) at = Math.max(at, companionReplyTimes.get(key) ?? 0);
    if (at > 0) onCompanionReadThrough(at);
  }, [companion, onCompanionReadThrough, listRevealed, isSessionStreaming, isReadingPositionActive, companionReplyTimes, bottomOverlayHeight]);
  const acknowledgeCompanionReadRef = useRef(acknowledgeCompanionRead);
  acknowledgeCompanionReadRef.current = acknowledgeCompanionRead;
  const handleCompanionViewableItems = useCallback(({ viewableItems }: OnViewableItemsChangedInfo<MobileMessageRenderItem>) => {
    visibleCompanionReplyKeysRef.current = new Set(viewableItems.filter((item) => item.isViewable).map((item) => item.key));
    acknowledgeCompanionReadRef.current();
  }, []);
  const handleViewableItemsChanged = useCallback((info: OnViewableItemsChangedInfo<MobileMessageRenderItem>) => {
    messageListVisibility.update(info.viewableItems);
    if (companion) handleCompanionViewableItems(info);
  }, [messageListVisibility, companion, handleCompanionViewableItems]);
  useEffect(() => {
    if (!companion || !onCompanionReadThrough) return;
    const frame = requestAnimationFrame(acknowledgeCompanionRead);
    return () => cancelAnimationFrame(frame);
  }, [acknowledgeCompanionRead, companion, onCompanionReadThrough, isAwayFromBottom]);
  const chatFilePathContext = useContext(ChatFilePathContext);
  const [attachmentPayloads, setAttachmentPayloads] = useState<
    MessagePayload[]
  >([]);
  const [attachmentIndex, setAttachmentIndex] = useState(0);
  const [payload, setPayload] = useState<MessagePayload | null>(null);
  const [subagentDetailTarget, setSubagentDetailTarget] = useState<SubagentDetailTarget | null>(null);
  const [subagentDetailVisible, setSubagentDetailVisible] = useState(false);
  const openSubagent = useCallback((provider: SubagentDetailTarget['provider'], runIdOrAlias: string) => {
    if (!sessionId || !remoteDeviceId || isScopedPeer(remoteDeviceId)) return;
    setSubagentDetailTarget({ provider, deviceId: remoteDeviceId, sessionId, runIdOrAlias });
    setSubagentDetailVisible(true);
  }, [remoteDeviceId, sessionId]);
  useEffect(() => {
    // A retained message list must not carry controls across a task, device, or account switch.
    setSubagentDetailVisible(false);
    setSubagentDetailTarget(null);
  }, [sessionId, remoteDeviceId, accountGeneration]);
  /** 当前 payload 的点击来源(顶层 render item key);看图器按它取同一条消息的图集。 */
  const [payloadSourceGroupKey, setPayloadSourceGroupKey] = useState<string | null>(null);
  const openPayload = useCallback((next: MessagePayload) => {
    setPayloadSourceGroupKey(null);
    setAttachmentPayloads([]);
    setPayload(next);
  }, []);
  const openPayloadFromItem = useCallback((next: MessagePayload, sourceGroupKey: string) => {
    setPayloadSourceGroupKey(sourceGroupKey);
      const item = listDataRef.current.find(
        (item) => item.key === sourceGroupKey,
      );
      const entries = item
        ? collectMobileMessageAttachmentPayloads(
            item,
            chatFilePathContext?.workdir,
            chatFilePathContext?.remoteHostId,
            chatFilePathContext?.sessionId,
          )
        : [];
      const at = entries.findIndex((entry) =>
        entry.kind === "media" && next.kind === "media"
          ? entry.media.url === next.media.url
          : entry.kind === "file" &&
            next.kind === "file" &&
            entry.sourcePath === next.sourcePath,
      );
      setAttachmentPayloads(
        at >= 0 &&
          entries.some(
            (entry) =>
              entry.kind === "file" ||
              (entry.kind === "media" && entry.media.kind === "audio"),
          )
          ? entries
          : [],
      );
      setAttachmentIndex(Math.max(0, at));
      setPayload(next);
  }, [chatFilePathContext]);
  useEffect(() => {
    if (!historyActive) setPayload(null);
  }, [historyActive, payload]);
  // 关闭回调必须引用稳定:内联闭包每次渲染换新,会经 ImageLightbox 透传成
  // LightboxPage 手势 useMemo 的依赖,流式回复期间每 token 重建手势图,
  // 可能打断进行中的捏合/拖动手势(rule 7)。
  const closePayload = useCallback(() => setPayload(null), []);
  const markProgrammaticScroll = useCallback((animated: boolean) => {
    const generation = programmaticScrollGenerationRef.current + 1;
    const settleMs = animated
      ? MOBILE_PROGRAMMATIC_ANIMATED_SCROLL_SETTLE_MS
      : MOBILE_PROGRAMMATIC_SCROLL_SETTLE_MS;
    programmaticScrollGenerationRef.current = generation;
    programmaticScrollInFlightRef.current = true;
    programmaticAnimatedScrollInFlightRef.current = animated;
    programmaticScrollSettleAtRef.current = Date.now() + settleMs;
    if (programmaticScrollTimerRef.current !== null) {
      clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = setTimeout(() => {
      if (programmaticScrollGenerationRef.current !== generation) return;
      programmaticScrollTimerRef.current = null;
      programmaticScrollInFlightRef.current = false;
      programmaticAnimatedScrollInFlightRef.current = false;
      programmaticScrollSettleAtRef.current = 0;
    }, settleMs);
  }, []);

  const clearProgrammaticScroll = useCallback(() => {
    programmaticScrollGenerationRef.current += 1;
    programmaticScrollInFlightRef.current = false;
    programmaticAnimatedScrollInFlightRef.current = false;
    programmaticScrollSettleAtRef.current = 0;
    if (programmaticScrollTimerRef.current !== null) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
  }, []);

  const markMobileMvcpSettle = useCallback(() => {
    mvcpSettleAtRef.current = mobileMvcpSettleDeadline(
      mvcpSettleAtRef.current,
      Date.now(),
    );
  }, []);

  const isUserControllingScroll = useCallback(() =>
      historyTouchStartYRef.current !== null
    || isDraggingRef.current
    || isMomentumScrollingRef.current, []);

  const revealPositionedHistory = useCallback(() => {
    // The fallback handle also gates repeated settle notifications. Stop before
    // setting opacity so the native fallback cannot write a later hidden frame.
    const animation = initialRevealAnimationRef.current;
    if (!initialAnchorDoneRef.current || !animation) return;
    initialRevealAnimationRef.current = null;
    animation.stop();
    initialRevealProgress.setValue(1);
    setListRevealed(true);
  }, [initialRevealProgress]);

  const getTailFollower = useCallback(() => {
    if (!tailFollowerRef.current) {
      tailFollowerRef.current = createMobileTailFollower({
        read: () => {
          const nativeMetrics = scrollMetricsRef.current;
          // A delayed native onScroll from a transiently shorter layout can overwrite
          // scrollMetricsRef.contentHeight after LegendList has already expanded. Cross-check
          // with LegendList's laid-out contentLength so the verifier does not falsely settle.
          const listContentLength = listRef.current?.getState()?.contentLength;
          const metrics = typeof listContentLength === 'number' && Number.isFinite(listContentLength)
            && listContentLength > nativeMetrics.contentHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE
            ? { ...nativeMetrics, contentHeight: listContentLength }
            : nativeMetrics;
          return {
            metrics,
            stickToLatest: nearBottomRef.current && inlineEditorCountRef.current === 0,
            userControllingScroll: isUserControllingScroll(),
            preservingHistory: readingOlderRef.current || !historyPositioningRef.current,
            layoutSettleAt: mvcpSettleAtRef.current,
            animatedScrollUntil: programmaticAnimatedScrollInFlightRef.current
              ? programmaticScrollSettleAtRef.current : 0,
          };
        },
        seekEnd: (animated) => {
          markProgrammaticScroll(animated);
          return listRef.current?.scrollToEnd({ animated });
        },
        correctOffset: (offset) => {
          markProgrammaticScroll(false);
          void listRef.current?.scrollToOffset({ animated: false, offset });
        },
        onMeasurementOscillation: () => console.warn(
          '[message-list] contentSize follow-pin circuit tripped: oscillating item measurements suspected',
        ),
        onSettled: revealPositionedHistory,
      });
    }
    return tailFollowerRef.current;
  }, [isUserControllingScroll, markProgrammaticScroll, revealPositionedHistory]);

  const scrollToEndProgrammatically = useCallback((
    animated: boolean,
    intent: 'follow' | 'explicit' = 'follow',
  ) => {
    // Only an explicit destination supersedes a pending final drag sample.
    if (intent === 'explicit') {
      processViewport.resume();
      reopeningAnchorRef.current = null;
      dragStartOffsetYRef.current = null;
      readingPosition?.write({ anchor: null, atEnd: true });
    }
    getTailFollower().requestEnd(animated, intent === 'explicit');
  }, [getTailFollower, readingPosition, processViewport.resume]);

  const scrollToOffsetProgrammatically = useCallback((offset: number, animated: boolean) => {
    markProgrammaticScroll(animated);
    void listRef.current?.scrollToOffset({ animated, offset });
  }, [markProgrammaticScroll]);

  const scrollToIndexProgrammatically = useCallback((
    index: number,
    viewPosition: number,
    animatedOrOffset: boolean | number = true,
    viewOffset?: number,
  ) => {
    const animated = typeof animatedOrOffset === 'boolean' ? animatedOrOffset : false;
    const resolvedOffset = typeof animatedOrOffset === 'number'
      ? animatedOrOffset
      : viewOffset;
    dragStartOffsetYRef.current = null;
    markProgrammaticScroll(animated);
    return listRef.current?.scrollToIndex({
      animated,
      index,
      viewPosition,
      ...(typeof resolvedOffset === 'number' ? { viewOffset: resolvedOffset } : {}),
    });
  }, [markProgrammaticScroll]);

  const getCurrentHistoryTopOffsetAdjustment = useCallback(() => {
    const listState = listRef.current?.getState();
    if (!listState) return listTopPaddingRef.current + listMetricsRef.current.headerSize;
    return mobileHistoryTopOffsetAdjustment(listState, {
      baseTopOffset: listTopPaddingRef.current + listMetricsRef.current.headerSize,
      bottomPadding: listBottomPaddingRef.current,
      footerSize: listMetricsRef.current.footerSize,
    });
  }, []);

  const captureCurrentHistoryAnchor = useCallback((useNativeViewport = false): MobileHistoryAnchor | null => {
    const listState = listRef.current?.getState();
    const nativeMetrics = scrollMetricsRef.current;
    const canUseNativeViewport = useNativeViewport && nativeMetrics.viewportHeight > 0;
    return listState
      ? captureMobileHistoryAnchor(
        {
          ...listState,
          // A pending LegendList command can move `scroll` and the cached visible range before
          // Android's ScrollView follows. Once a finger owns the viewport, derive the anchor from
          // the last native offset and force the position lookup to ignore that optimistic range.
          ...(canUseNativeViewport
            ? { scroll: nativeMetrics.offsetY, start: -1 }
            : {}),
          topOffsetAdjustment: getCurrentHistoryTopOffsetAdjustment(),
        },
        (item) => (item as MobileMessageRenderItem).key,
        (item) => mobileMessageHistoryAnchorIdentity(item as MobileMessageRenderItem),
      )
      : null;
  }, [getCurrentHistoryTopOffsetAdjustment]);

  // A seek first uses estimated heights. Correct it only when layout supplies
  // real positions; never retry from onScroll (which can create a scroll storm).
  const reconcileReopeningAnchor = useCallback(() => {
    if (!historyPositioningRef.current || !reopeningAnchorRef.current || reopeningFrameRef.current !== null) return;
    reopeningFrameRef.current = requestAnimationFrame(() => {
      reopeningFrameRef.current = null;
      const pending = reopeningAnchorRef.current;
      if (!pending || !historyPositioningRef.current) return;
      if (Date.now() > pending.expires || pending.corrections >= 20) {
        reopeningAnchorRef.current = null;
        return;
      }
      const state = listRef.current?.getState();
      if (!state || state.scrollLength <= 0) return;
      const key = pending.anchor.identityKey
        ? (mobileMessageHistoryRowKeyByIdentity(state.data, pending.anchor.identityKey) ?? pending.anchor.key)
        : pending.anchor.key;
      const index = state.data.findIndex((item) => item.key === key);
      if (index < 0 || !Number.isFinite(state.sizeAtIndex(index))) return;
      const target = resolveMobileMessageHistoryAnchorOffset(pending.anchor, state,
        getCurrentHistoryTopOffsetAdjustment());
      if (target === null || Math.abs(state.scroll - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) return;
      pending.corrections++;
      markProgrammaticScroll(false);
      listRef.current?.scrollToOffset({ offset: target, animated: false });
    });
  }, [getCurrentHistoryTopOffsetAdjustment, markProgrammaticScroll]);

  const finishHistoryPrependTransaction = useCallback((generation: number) => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || transaction.generation !== generation) return;
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
    regroupedHistoryContinuationRef.current = transaction.continueAfterRegroup
      && transaction.userInitiated
      && !transaction.userControlledDuringRequest;
    historyPrependTransactionRef.current = null;
    readingOlderRef.current = false;
    setHistoryPrependNativeMvcpDisabled(false);
    setLoadEarlierEvaluationVersion((version) => version + 1);
    getTailFollower().reconcile();
  }, [getTailFollower]);

  const maybeFinishHistoryPrependTransaction = useCallback((generation: number) => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || transaction.generation !== generation) return;
    if (loadingEarlierRef.current || !transaction.promiseSettled) return;
    // A committed page still needs its anchor correction acknowledged; that case is covered by
    // `anchorStable` below. Only hold the handoff open while the finger or momentum still owns the
    // viewport, otherwise a page that resolves with no coordinate change could never release the
    // transaction and native MVCP would stay off for the rest of the session.
    if (
      transaction.userHandoffPending
      && (
        isDraggingRef.current
        || isMomentumScrollingRef.current
        || historyTouchStartYRef.current !== null
      )
    ) return;
    if (transaction.pageCommitted && !transaction.anchorStable) return;
    finishHistoryPrependTransaction(generation);
  }, [finishHistoryPrependTransaction]);

  // `viewportTakenOver` separates «a finger is on the ScrollView» from «the reader actually moved
  // the viewport». Both must stop imperative corrections, but only the latter may cancel the
  // regroup-only continuation: a bare tap moves nothing, and treating it as a takeover strands the
  // reader at the top when a page merely expanded the collapsed first work group.
  const handoffHistoryPrependToUser = useCallback((viewportTakenOver = true) => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (viewportTakenOver) transaction.userControlledDuringRequest = true;
    if (!MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    transaction.userHandoffPending = true;
    const currentAnchor = captureCurrentHistoryAnchor(true);
    if (currentAnchor) transaction.anchor = currentAnchor;
    if (!transaction.pageCommitted) return;
    transaction.userControlledAfterCommit = true;
    transaction.anchorStable = false;
    // An imperative scroll already handed to native cannot be cancelled reliably. Stop the JS
    // verifier from adding more commands while the finger/momentum owns the viewport, keep MVCP
    // disabled, and reconcile from native metrics after that gesture ends.
    transaction.pendingCorrection = null;
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
  }, [captureCurrentHistoryAnchor]);

  const cancelHistoryPrependTransaction = useCallback(() => {
    readingOlderRequestGenerationRef.current += 1;
    readingOlderRef.current = false;
    historyPrependTransactionRef.current = null;
    queuedLoadEarlierRef.current = false;
    regroupedHistoryContinuationRef.current = false;
    setHistoryPrependNativeMvcpDisabled(false);
    if (queuedLoadEarlierFlushFrameRef.current !== null) {
      cancelAnimationFrame(queuedLoadEarlierFlushFrameRef.current);
      queuedLoadEarlierFlushFrameRef.current = null;
    }
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
  }, []);

  const scheduleHistoryAnchorRestore = useCallback((generation: number) => {
    if (!historyPositioningRef.current || !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    const transaction = historyPrependTransactionRef.current;
    if (
      !transaction
      || transaction.generation !== generation
      || !transaction.pageCommitted
      || transaction.userControlledAfterCommit
    ) return;
    // The running verifier already re-resolves the anchor on every frame. Restarting it for every
    // tail content-size event prevents a live session from ever accumulating two stable frames.
    if (historyAnchorVerifyFrameRef.current !== null) return;
    transaction.anchorStable = false;
    if (transaction.verifyDeadlineAt === 0) {
      transaction.verifyDeadlineAt = Date.now() + MOBILE_HISTORY_ANCHOR_VERIFY_MAX_MS;
    }
    markMobileMvcpSettle();

    const step = (
      attempts: number,
      stableFrames: number,
      previousTargetOffset: number | null,
    ) => {
      const currentTransaction = historyPrependTransactionRef.current;
      if (
        !historyPositioningRef.current
        || !currentTransaction
        || currentTransaction.generation !== generation
        || currentTransaction.userControlledAfterCommit
      ) return;
      const withinDeadline = Date.now() < currentTransaction.verifyDeadlineAt;
      const anchor = currentTransaction.anchor;
      const listState = listRef.current?.getState();
      const targetOffset = anchor && listState
        ? resolveMobileMessageHistoryAnchorOffset(
          anchor,
          listState,
          getCurrentHistoryTopOffsetAdjustment(),
        )
        : null;

      if (targetOffset !== null && listState) {
        // LegendList moves getState().scroll to an imperative target before the native ScrollView
        // receives it. Using that optimistic value here used to self-confirm the correction in two
        // frames, release MVCP, and leave Android briefly rendering the target cell window at the
        // old physical offset. Only native scroll/end-drag metrics prove the viewport actually moved.
        const currentOffset = scrollMetricsRef.current.offsetY;
        const pendingCorrection = currentTransaction.pendingCorrection;
        const correctionStatus = pendingCorrection
          ? mobileHistoryAnchorCorrectionStatus(pendingCorrection, {
              nativeOffset: currentOffset,
              nativeScrollSequence: nativeScrollEventSequenceRef.current,
            }, MOBILE_ANCHOR_VERIFY_TOLERANCE)
          : null;
        const waitingForNativeCorrection = correctionStatus === 'waiting'
          && Math.abs(currentOffset - targetOffset) > MOBILE_ANCHOR_VERIFY_TOLERANCE;
        if (waitingForNativeCorrection) {
          // Keep one command in flight while no later native event has arrived. Once a later event
          // misses, the branch below clears this command and retries the latest resolved target at
          // most once per native event, rather than replacing the command on every animation frame.
          if (withinDeadline && attempts < MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES) {
            historyAnchorVerifyFrameRef.current = requestAnimationFrame(() => {
              historyAnchorVerifyFrameRef.current = null;
              step(attempts + 1, 0, targetOffset);
            });
            return;
          }
        } else {
          if (pendingCorrection) currentTransaction.pendingCorrection = null;
          const settled = isMobileHistoryAnchorSettled(
            currentOffset,
            targetOffset,
            previousTargetOffset,
            MOBILE_ANCHOR_VERIFY_TOLERANCE,
          );
          // Only the anchor row's resolved position matters here. A running session can keep
          // growing below the reader while history is settling; treating every tail size change as
          // anchor instability keeps this verifier alive for the full retry bound and needlessly
          // churns cells/GC. If a layout change above the anchor matters, targetOffset changes and
          // the two-frame stability check resets on its own.
          const nextStableFrames = settled ? stableFrames + 1 : 0;
          if (
            Math.abs(currentOffset - targetOffset) > MOBILE_ANCHOR_VERIFY_TOLERANCE
            && withinDeadline
            && attempts < MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES
          ) {
            currentTransaction.pendingCorrection = {
              requestedAfterNativeScrollSequence: nativeScrollEventSequenceRef.current,
              targetOffset,
            };
            scrollToOffsetProgrammatically(targetOffset, false);
          }
          if (nextStableFrames >= MOBILE_HISTORY_ANCHOR_STABLE_FRAMES) {
            historyAnchorVerifyFrameRef.current = null;
            currentTransaction.anchorStable = true;
            maybeFinishHistoryPrependTransaction(generation);
            return;
          }
          if (withinDeadline && attempts < MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES) {
            historyAnchorVerifyFrameRef.current = requestAnimationFrame(() => {
              historyAnchorVerifyFrameRef.current = null;
              step(attempts + 1, nextStableFrames, targetOffset);
            });
            return;
          }
        }
      } else if (withinDeadline && attempts < MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES) {
        historyAnchorVerifyFrameRef.current = requestAnimationFrame(() => {
          historyAnchorVerifyFrameRef.current = null;
          step(attempts + 1, 0, null);
        });
        return;
      }

      // Do not fire unacknowledged "final" scrolls and immediately re-enable native MVCP. That old
      // fallback raced its still-pending imperative command and amplified the visible bounce. Keep
      // the transaction bounded, warn once, and leave the reader detached from follow-to-latest.
      console.warn('[message-list] history prepend anchor did not settle before the retry bound');
      historyAnchorVerifyFrameRef.current = null;
      currentTransaction.pendingCorrection = null;
      currentTransaction.anchorStable = true;
      maybeFinishHistoryPrependTransaction(generation);
    };

    // useLayoutEffect calls this before paint. Run the first correction synchronously so Android
    // never displays the intermediate coordinate system where the old rows have moved but the
    // ScrollView offset still belongs to the pre-prepend data.
    step(0, 0, null);
  }, [
    getCurrentHistoryTopOffsetAdjustment,
    markMobileMvcpSettle,
    maybeFinishHistoryPrependTransaction,
    scrollToOffsetProgrammatically,
  ]);

  const restoreHistoryAnchorOnce = useCallback((generation: number) => {
    if (!historyPositioningRef.current || !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    const transaction = historyPrependTransactionRef.current;
    if (
      !transaction
      || transaction.generation !== generation
      || transaction.userControlledAfterCommit
    ) return;
    const listState = listRef.current?.getState();
    const targetOffset = transaction.anchor && listState
      ? resolveMobileMessageHistoryAnchorOffset(
        transaction.anchor,
        listState,
        getCurrentHistoryTopOffsetAdjustment(),
      )
      : null;
    if (
      targetOffset !== null
      && Math.abs(scrollMetricsRef.current.offsetY - targetOffset) > MOBILE_ANCHOR_VERIFY_TOLERANCE
    ) {
      scrollToOffsetProgrammatically(targetOffset, false);
    }
  }, [getCurrentHistoryTopOffsetAdjustment, scrollToOffsetProgrammatically]);

  const scheduleHistoryPrependUserHandoffSettle = useCallback(() => {
    if (!historyPositioningRef.current || !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || !transaction.userHandoffPending) return;
    if (historyAnchorVerifyFrameRef.current !== null) return;
    const generation = transaction.generation;
    // onScrollEndDrag can be followed by onMomentumScrollBegin. Defer one frame so momentum gets
    // ownership before deciding whether it is safe to resume imperative anchor verification.
    historyAnchorVerifyFrameRef.current = requestAnimationFrame(() => {
      historyAnchorVerifyFrameRef.current = null;
      const currentTransaction = historyPrependTransactionRef.current;
      if (
        !historyPositioningRef.current
        || !currentTransaction
        || currentTransaction.generation !== generation
        || isDraggingRef.current
        || isMomentumScrollingRef.current
        || historyTouchStartYRef.current !== null
      ) return;

      if (currentTransaction.pageCommitted) {
        currentTransaction.userHandoffPending = false;
        currentTransaction.userControlledAfterCommit = false;
        currentTransaction.pendingCorrection = null;
        currentTransaction.verifyDeadlineAt = 0;
        scheduleHistoryAnchorRestore(generation);
        return;
      }
      if (currentTransaction.promiseSettled && !loadingEarlierRef.current) {
        // A failed, empty, or duplicate page changed no coordinates. Waiting until the gesture
        // ended still guarantees that an older in-flight correction cannot race MVCP re-enable.
        currentTransaction.userHandoffPending = false;
        currentTransaction.userControlledAfterCommit = false;
        currentTransaction.pendingCorrection = null;
        currentTransaction.anchorStable = true;
        maybeFinishHistoryPrependTransaction(generation);
      }
    });
  }, [maybeFinishHistoryPrependTransaction, scheduleHistoryAnchorRestore]);

  // Initial entry, layout, content growth and release events share one tail controller.
  const runStickToLatestVerify = useCallback(() => {
    getTailFollower().reconcile();
  }, [getTailFollower]);

  // DEV-only:把列表控制器 + 滚动 metrics 暴露给性能 harness(临时,profiling/回归测量用)。
  useEffect(() => {
    if (!__DEV__) return;
    devExposeList?.({
      scrollTo: (y: number) => scrollToOffsetProgrammatically(y, false),
      getMetrics: () => scrollMetricsRef.current,
      getWebViewMetrics: getMobileMessageWebViewMetrics,
      getMarkdownMetrics: getMobileMarkdownRenderMetrics,
    });
  }, [devExposeList, scrollToOffsetProgrammatically]);

  // 与 main 保持一致：完整历史从首次挂载起就在同一个 LegendList 中，屏外 cell 交给
  // LegendList 虚拟化/回收。不能用业务尾窗代替完整数据，否则短尾窗未撑满首屏时
  // Android 无法产生有效滚动，运行中任务会重现“上半屏空白且历史不可拖动”。
  const listData = items;
  const companionContinuationKeys = useStableValue(
    useMemo(() => companion ? companionTurnContinuations(items) : new Set<string>(), [companion, items]),
    (previous, next) => previous.size === next.size && [...previous].every(key => next.has(key)),
  );
  const listDataRef = useRef(listData);
  listDataRef.current = listData;
  const prevListLengthRef = useRef(listData.length);
  if (prevListLengthRef.current !== listData.length) {
    if (
      prevListLengthRef.current === 0
      && listData.length > 0
      && !initialAnchorDoneRef.current
      && listRevealed
    ) {
      // 冷进入常先挂空列表再收到首批缓存；必须在同一 render 重新遮住，不能先露顶部。
      setListRevealed(false);
    }
    prevListLengthRef.current = listData.length;
  }
  const itemKeys = useMemo(
    () => listDataRef.current.map((item) => item.key),
    [itemStructureIdentity],
  );
  const itemKeysSignature = useMemo(
    () => mobileMessageListKeysSignature(itemKeys),
    [itemKeys],
  );
  // Use host-cursor progress for both paging and transaction settlement. A history page may
  // expand a folded group or sit after a local synthetic row without changing the first item.
  const firstItemKey = itemKeys[0] ?? null;
  const historyProgressKey = loadEarlierProgressKey ?? firstItemKey;
  // A successful history page changes the oldest host cursor. Restore the captured visible row
  // in a layout effect: LegendList has accepted the new data, but React Native has not painted the
  // shifted absolute positions yet. This is the atomic point missing from Android native MVCP.
  useLayoutEffect(() => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (transaction.startProgressKey !== historyProgressKey) {
      transaction.pageCommitted = true;
      transaction.continueAfterRegroup = transaction.userInitiated
        && mobileMessageHistoryOnlyExpandedFirstWorkGroup(
          transaction.startItems,
          listDataRef.current,
        );
      if (!MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) {
        // iOS keeps LegendList/RN MVCP enabled for the data commit. Do not follow its atomic native
        // correction with an application scroll; only retain the transaction's follow-to-end guard.
        transaction.anchorStable = true;
        maybeFinishHistoryPrependTransaction(transaction.generation);
        return;
      }
      if (transaction.userControlledDuringRequest) {
        // A second gesture can begin while the remote page is in flight. Keep native MVCP disabled
        // and issue no app scroll while the finger/momentum owns the viewport. Gesture-end resumes
        // verification from the latest native-captured anchor and waits for its native ack.
        transaction.userControlledAfterCommit = true;
        transaction.anchorStable = false;
        transaction.pendingCorrection = null;
        // Re-arm the handoff explicitly: the gesture that took over may already have ended, in
        // which case the scheduled settle below is the only path back to anchor verification.
        transaction.userHandoffPending = true;
        scheduleHistoryPrependUserHandoffSettle();
        return;
      }
      scheduleHistoryAnchorRestore(transaction.generation);
      maybeFinishHistoryPrependTransaction(transaction.generation);
      return;
    }
    if (transaction.promiseSettled && !loadingEarlier) {
      // Failed, empty, or duplicate page: the current render has observed Promise settlement with
      // no oldest-cursor progress, so there is no prepend coordinate change to restore.
      transaction.anchorStable = true;
      maybeFinishHistoryPrependTransaction(transaction.generation);
    }
  }, [
    historyProgressKey,
    itemKeysSignature,
    loadEarlierEvaluationVersion,
    loadingEarlier,
    maybeFinishHistoryPrependTransaction,
    scheduleHistoryAnchorRestore,
    scheduleHistoryPrependUserHandoffSettle,
  ]);
  // 只认行身份（追加 / 换行 / 重排）。流式改内容会换 items 引用，但不能续安静窗。
  useEffect(() => {
    markMobileMvcpSettle();
  }, [itemKeysSignature, markMobileMvcpSettle]);
  // 本地缩略兜底映射版本:collect 内部对 cindy-oss-attach:// 附件读全局 store 做 overlay,
  // hydrate / 新注册后 gallery 需要重建,否则点开气泡本地图时 initialUrl 对不上图集条目。
  const sentThumbsVersion = useSentAttachmentThumbsVersion();
  // 图片与视频都进全屏查看器,两者在同一图集里横滑互翻;音频等仍走通用查看器。
  const imageLightboxOpen = historyActive && payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind);
  const galleryImages = useMemo(
    () =>
      imageLightboxOpen
      ? collectMobileMessageGalleryImages(
            payloadSourceGroupKey
              ? listData.filter((item) => item.key === payloadSourceGroupKey)
              : [],
          chatFilePathContext?.workdir,
          chatFilePathContext?.remoteHostId,
          chatFilePathContext?.sessionId,
          getSentImagePreview,
        )
      : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sentThumbsVersion 是 collect 内部读的全局 store 的失效信号
    [
      chatFilePathContext?.remoteHostId,
      chatFilePathContext?.sessionId,
      chatFilePathContext?.workdir,
      getSentImagePreview,
      imageLightboxOpen,
      payloadSourceGroupKey,
      listData,
      sentThumbsVersion,
    ],
  );
  // 只在图片查看器打开时扫描完整历史；关闭态不能让每个流式 token 都递归遍历
  // message / work group / subagent 树。查看器打开期间若语义相同，则继续复用图集引用，
  // 避免取件 effect / FlatList / LightboxPage memo 每帧全部失效。
  const lightboxImagesRef = useRef<readonly MobileMessageGalleryImage[] | null>(null);
  const lightboxImages = useMemo(() => {
    if (!(payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind)) || !galleryImages) {
      lightboxImagesRef.current = null;
      return null;
    }
    const prev = lightboxImagesRef.current;
    const sourceGroupPresent = listData.some((item) => item.key === payloadSourceGroupKey);
    const retainPendingSnapshot = !!payloadSourceGroupKey && pendingSendGroupKeys?.has(payloadSourceGroupKey) === true;
    const next = lightboxImagesForPayload(galleryImages, payload, payloadSourceGroupKey, prev, sourceGroupPresent, retainPendingSnapshot);
    if (prev && prev.length === next.length && prev.every((p, i) => {
      const n = next[i];
      return (
          p.key === n.key
        && p.url === n.url
        && p.payload.media.url === n.payload.media.url
        && p.payload.media.previewable === n.payload.media.previewable
        && p.payload.galleryImageSlot === n.payload.galleryImageSlot
        && p.previewUri === n.previewUri
        );
    })) {
      return prev;
    }
    lightboxImagesRef.current = next;
    return next;
  }, [galleryImages, imageLightboxOpen, listData, payload, payloadSourceGroupKey, pendingSendGroupKeys]);
  const initialLightboxImage = lightboxImages
    ? lightboxImages[galleryImageIndexForPayload(lightboxImages, payload)]
    : undefined;
  const bottomPadding = mobileMessageListBottomPadding(bottomOverlayHeight, contentBottomInset);
  const topPadding = mobileMessageListTopPadding(topOverlayHeight);
  listBottomPaddingRef.current = bottomPadding;
  listTopPaddingRef.current = topPadding;
  // 上一次 topPadding,供顶部 chrome 高度变化时补偿 scroll offset(见下方 effect)。
  const prevTopPaddingRef = useRef(topPadding);
  const floatingBottomOffset = Math.max(
    spacing.lg,
    Math.ceil(bottomOverlayHeight ?? 0) + spacing.md,
  );
  // 浮标圆心与 composer 语音按钮圆心同列(设计要求:与右下角麦克风/输入框保持关系):
  // 从 composer 的真实布局常量推导,不写魔法数;宽屏(内容居中)时补上居中列的外侧留白。
  const scrollToBottomFabRight = useMemo(() => {
    const touchLayout = buildComposerTouchLayout({ screenWidth: windowDimensions.width });
    const micCenterFromRight = touchLayout.composerPaddingHorizontal
      + MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT
      + MOBILE_COMPOSER_CONTROL_SIZE / 2;
    return Math.round(wideContentInset + micCenterFromRight - SCROLL_TO_BOTTOM_FAB_SIZE / 2);
  }, [wideContentInset, windowDimensions.width]);
  const loadEarlierAction = buildMessageLoadEarlierAction({
    hasOlderMessages: canLoadEarlier === true,
    loading: loadingEarlier === true,
    visibleMessageCount: listData.length,
  });
  const handleShareableMessageViewChange = useCallback((clientId: string, view: ViewInstance | null) => {
    if (view) {
      shareableMessageViewsRef.current.set(clientId, view);
    } else {
      shareableMessageViewsRef.current.delete(clientId);
    }
    if (shareSelectionActiveRef.current) scheduleStickyShareCheckRef.current?.(true);
  }, []);
  // `items` is rebuilt on every streaming flush, but these two maps only change when a turn,
  // its plugin calls or its five-minute stamp changes. Keep the previous instance when the
  // entries are equal: both sit in `actions` / `extraData`, so a fresh Map re-renders every row.
  const companionPluginWork = useStableValue(
    useMemo(() => companion ? companionPluginWorkEntries(items, companionPluginInvocations) : undefined, [companion, items, companionPluginInvocations]),
    (previous, next) => sameMapEntries(previous, next, (a, b) =>
      a.sessionId === b.sessionId && a.running === b.running && sameArrayIdentity(a.plugins, b.plugins)),
  );
  // Desktop MessageStream groups the visible teammate conversation (not hidden work) into five-minute stamps.
  // Your own send is grouped by its send time from the moment its bubble appears, and its echo
  // (same key) keeps that time, so a phone/computer clock skew cannot add or move a stamp on
  // confirmation. Outbox rows carry the time across restarts.
  const pendingSentAtRef = useRef(new Map<string, number>());
  const companionTimeGroups = useStableValue(
    useMemo(() => {
      if (!companion) return undefined;
      const groups = collectBotMessageTimeGroups(items.flatMap((item): BotTimelineMessage[] => {
        if (item.type === 'pending_send') {
          const sentAt = item.sentAt ?? localSendStartedAt(item.key);
          if (sentAt === null) return [];
          pendingSentAtRef.current.set(item.key, sentAt);
          return [{ clientId: item.key, createdAt: sentAt }];
        }
        return item.type === 'message' && (item.message.kind === 'user' || item.message.kind === 'assistant' || item.message.companion)
          ? [{ clientId: item.key, createdAt: pendingSentAtRef.current.get(item.key) ?? localSendStartedAt(item.key) ?? item.message.createdAt }] : [];
      }));
      return companionTimeGroupRows(items, groups, companionContinuationKeys);
    }, [companion, items, companionContinuationKeys]),
    (previous, next) => sameMapEntries(previous, next, (a, b) => a === b),
  );
  const quoteItemsRef = useRef(items);
  quoteItemsRef.current = items;
  const showCompanionReplyTargets = !!(companion && companionQuote?.showReplyTargets);
  // The last reply of each turn, as a stable key: rows re-render when a later reply of the same turn
  // arrives (so the earlier one drops its reply target), not on every streaming update.
  const lastCompanionReplyKey = useMemo(() => {
    if (!showCompanionReplyTargets) return '';
    const answered = new Set<string>();
    const lastReplies: string[] = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index];
      if (entry.type !== 'message' || entry.message.kind !== 'assistant') continue;
      const target = readReplyToClientId(entry.message);
      if (!target || answered.has(target)) continue;
      answered.add(target);
      lastReplies.push(messageClientId(entry));
    }
    return lastReplies.join('\n');
  }, [items, showCompanionReplyTargets]);
  const companionQuoteActions = useMemo<CompanionQuoteActions | undefined>(() => {
    if (!companion || !companionQuote) return undefined;
    const lastReplies = new Set(lastCompanionReplyKey ? lastCompanionReplyKey.split('\n') : []);
    return {
    ...companionQuote,
    getMessage: (clientId) => {
      for (const entry of quoteItemsRef.current) {
        if (entry.type === 'message' && messageClientId(entry) === clientId) return entry.message;
      }
      return undefined;
    },
    isLastReplyFor: (assistantClientId) => lastReplies.has(assistantClientId),
    };
  }, [companion, companionQuote, lastCompanionReplyKey]);
  const subagentOpenAction = sessionId && remoteDeviceId && !isScopedPeer(remoteDeviceId)
    ? openSubagent : undefined;
  const stableOpenCompanionSettings = useLatestHandler(onOpenCompanionSettings);
  const stableAddMessageToComposer = useLatestHandler(onAddMessageToComposer);
  const stableSideChatMessage = useLatestHandler(onSideChatMessage);
  const stableDiagnoseError = useLatestHandler(onDiagnoseError);
  const stableRetryError = useLatestHandler(onRetryError);
  const stableCopyMessageLink = useLatestHandler(onCopyMessageLink);
  const stableForkMessage = useLatestHandler(onForkMessage);
  const stableDeleteMessage = useLatestHandler(onDeleteMessage);
  const stableOpenForkOrigin = useLatestHandler(onOpenForkOrigin);
  const stableOpenOriginSession = useLatestHandler(onOpenOriginSession);
  const stableOpenSourceGroup = useLatestHandler(onOpenSourceGroup);
  const stableOpenSourceDevice = useLatestHandler(onOpenSourceDevice);
  const stableOpenSessionLink = useLatestHandler(onOpenSessionLink);
  const stablePreviewRewind = useLatestHandler(onPreviewRewind);
  const stableEditMessage = useLatestHandler(onEditMessage);
  const stableEnterShareSelection = useLatestHandler(onEnterShareSelection);
  const stableLoadToolInput = useLatestHandler(onLoadToolInput);
  const stableRetryImageDelivery = useLatestHandler(onRetryImageDelivery);
  const companionChatContext = useMemo(
    () => ({ active: companion, working: companionWorkingLabel, attention: companionAttentionLabel }),
    [companion, companionAttentionLabel, companionWorkingLabel],
  );
  const actions: MessageActions & { firstUserMessageClientId?: string } = useMemo(() => ({
    onOpenSubagent: subagentOpenAction,
    companion,
    companionQuoteActions,
    companionThreads,
    onOpenCompanionSettings: stableOpenCompanionSettings,
    companionAvatar,
    companionTimeGroups,
    companionPluginWork,
    remoteDeviceId,
    onAddMessageToComposer: stableAddMessageToComposer,
    onSideChatMessage: stableSideChatMessage,
    onDiagnoseError: stableDiagnoseError,
    retryErrorClientId,
    onRetryError: stableRetryError,
    retryErrorBusy,
    onCopyMessageLink: stableCopyMessageLink,
    onForkMessage: stableForkMessage,
    onDeleteMessage: stableDeleteMessage,
    onOpenForkOrigin: stableOpenForkOrigin,
    onOpenOriginSession: stableOpenOriginSession,
    onOpenSourceGroup: stableOpenSourceGroup,
    viewerDeviceId,
    onOpenSourceDevice: stableOpenSourceDevice,
    onOpenSessionLink: stableOpenSessionLink,
    onPreviewRewind: stablePreviewRewind,
    onEditMessage: stableEditMessage,
    editingMessageClientId,
    onEnterShareSelection: stableEnterShareSelection,
    onShareableMessageViewChange: handleShareableMessageViewChange,
    onOpenPayload: openPayload,
    onOpenPayloadFromItem: openPayloadFromItem,
    onLoadToolInput: stableLoadToolInput,
    onRetryImageDelivery: stableRetryImageDelivery,
    onResolveRemoteMedia,
    onFollowUpAskUser,
    askUserFollowUpIndex,
    askUserContextMessages,
    onJumpToMessage,
    // 待发送气泡(pending_send 项)的展开态与队列操作:漏了这一项 actions.pendingSend 就是
    // undefined,渲染分支直接 null —— 气泡整个不画,乐观显示消失。
    pendingSend,
    getSentImagePreview,
    shareSelectionActive,
    shareSelectionBusy,
    busyClientId,
    busyAction,
    firstUserMessageClientId,
    lastUserInputClientId,
    lastUserMessageClientId,
    makerTurnRunning,
    continuationTurnClientId,
    continuationInFlightProjectionCapability,
    isSessionStreaming,
    screenWidth: viewportLayout.contentWidth,
  }), [
    subagentOpenAction,
    companion,
    companionQuoteActions,
    companionThreads,
    stableOpenCompanionSettings,
    companionAvatar,
    companionTimeGroups,
    companionPluginWork,
    remoteDeviceId,
    busyClientId,
    busyAction,
    continuationInFlightProjectionCapability,
    continuationTurnClientId,
    firstUserMessageClientId,
    isSessionStreaming,
    lastUserInputClientId,
    lastUserMessageClientId,
    makerTurnRunning,
    stableCopyMessageLink,
    stableAddMessageToComposer,
    stableSideChatMessage,
    stableDiagnoseError,
    retryErrorClientId,
    stableRetryError,
    retryErrorBusy,
    stableDeleteMessage,
    stableForkMessage,
    stableOpenForkOrigin,
    stableOpenOriginSession,
    stableOpenSourceGroup,
    viewerDeviceId,
    stableOpenSourceDevice,
    stableLoadToolInput,
    stableRetryImageDelivery,
    stableOpenSessionLink,
    stablePreviewRewind,
    stableEditMessage,
    editingMessageClientId,
    stableEnterShareSelection,
    handleShareableMessageViewChange,
    onResolveRemoteMedia,
    onFollowUpAskUser,
    askUserFollowUpIndex,
    askUserContextMessages,
    onJumpToMessage,
    openPayload,
    openPayloadFromItem,
    pendingSend,
    getSentImagePreview,
    shareSelectionActive,
    shareSelectionBusy,
    viewportLayout.contentWidth,
  ]);
  // Native selection menus share the host's action availability. Read-only hosts
  // keep the system menu; side-chat tasks do not recursively offer side chats.
  const selectionQuoteEnabled = !!onQuoteSelection;
  const commitSelectionQuote = useCallback((text: string) => onQuoteSelection?.({ text }), [onQuoteSelection]);
  const selectionQuoteContextValue = useMemo(
    () =>
      selectionQuoteEnabled
      ? { commitQuote: commitSelectionQuote, askInSideChat: stableSideChatMessage }
      : null,
    [stableSideChatMessage, selectionQuoteEnabled, commitSelectionQuote],
  );
  const showJumpToLatest = isAwayFromBottom && !hasNewMessages;
  const focusRunKey = focusedItemKey
    ? `${focusedRequestKey ?? 'default'}:${focusedItemKey}`
    : null;
  const viewabilityConfigRef = useRef({
    id: MESSAGE_LIST_VIEWABILITY_CONFIG_ID,
    itemVisiblePercentThreshold: MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD,
  });
  const shareSelectionActiveRef = useRef(shareSelectionActive);
  shareSelectionActiveRef.current = shareSelectionActive;
  const topOverlayHeightRef = useRef(topOverlayHeight);
  topOverlayHeightRef.current = topOverlayHeight;
  const bottomOverlayHeightRef = useRef(bottomOverlayHeight);
  bottomOverlayHeightRef.current = bottomOverlayHeight;
  const revealWindowRect = useCallback(async (rect: { top: number; bottom: number }) => {
    const list = listRef.current;
    const frame = list ? await measureInWindow(list.getNativeScrollRef()) : null;
    if (!frame || !listRef.current) return;
    const top = frame.y + (topOverlayHeightRef.current ?? 0) + spacing.sm;
    const bottom = frame.y + frame.height - (bottomOverlayHeightRef.current ?? 0) - spacing.sm;
    const delta = rect.bottom > bottom ? Math.min(rect.bottom - bottom, rect.top - top) : rect.top < top ? rect.top - top : 0;
    if (Math.abs(delta) < 1) return;
    scrollToOffsetProgrammatically(Math.max(0, scrollMetricsRef.current.offsetY + delta), true);
  }, [scrollToOffsetProgrammatically]);
  const revealContextValue = useCallback((rect: { top: number; bottom: number }) => { void revealWindowRect(rect); }, [revealWindowRect]);
  const [inlineEditorCount, setInlineEditorCount] = useState(0);
  const keepInlineKeyboard = useCallback(() => {
    inlineEditorCountRef.current++;
    nearBottomRef.current = false;
    tailFollowerRef.current?.reset();
    setIsAwayFromBottom(true);
    setInlineEditorCount(count => count + 1);
    return () => {
      inlineEditorCountRef.current--;
      setInlineEditorCount(count => count - 1);
    };
  }, [setIsAwayFromBottom]);
  const [stickyShareClientId, setStickyShareClientId] = useState<string | null>(null);
  const stickyCheckSeqRef = useRef(0);
  const stickyCheckLastRunAtRef = useRef(0);
  const stickyCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runStickyShareCheck = useCallback(async () => {
    const seq = ++stickyCheckSeqRef.current;
    if (!shareSelectionActiveRef.current) {
      setStickyShareClientId(null);
      return;
    }
    const shareableViews = Array.from(shareableMessageViewsRef.current.entries());
    const list = listRef.current;
    if (!list || shareableViews.length === 0) {
      setStickyShareClientId(null);
      return;
    }
    const [listFrame, candidates] = await Promise.all([
      measureInWindow(list.getNativeScrollRef()),
      Promise.all(shareableViews.map(async ([clientId, view]) => ({
        clientId,
        frame: await measureInWindow(view),
      }))),
    ]);
    if (seq !== stickyCheckSeqRef.current) return;
    if (!listFrame) {
      setStickyShareClientId(null);
      return;
    }
    const dockY = listFrame.y + (topOverlayHeightRef.current ?? 0) + spacing.sm;
    candidates.sort((a, b) => (a.frame?.y ?? Number.POSITIVE_INFINITY)
      - (b.frame?.y ?? Number.POSITIVE_INFINITY));
    const pinned = candidates.find(({ frame }) => frame
      && frame.height > 0
      && frame.y + spacing.sm < dockY
      && frame.y + frame.height > dockY + SHARE_STICKY_CHECK_HEIGHT);
    setStickyShareClientId((prev) => {
      const next = pinned?.clientId ?? null;
      return prev === next ? prev : next;
    });
  }, []);
  const scheduleStickyShareCheck = useCallback((immediate = false) => {
    const now = Date.now();
    const elapsed = now - stickyCheckLastRunAtRef.current;
    if (immediate || elapsed >= STICKY_SHARE_CHECK_THROTTLE_MS) {
      stickyCheckLastRunAtRef.current = now;
      void runStickyShareCheck();
      return;
    }
    if (stickyCheckTimerRef.current) return;
    stickyCheckTimerRef.current = setTimeout(() => {
      stickyCheckTimerRef.current = null;
      stickyCheckLastRunAtRef.current = Date.now();
      void runStickyShareCheck();
    }, STICKY_SHARE_CHECK_THROTTLE_MS - elapsed);
  }, [runStickyShareCheck]);
  const scheduleStickyShareCheckRef = useRef(scheduleStickyShareCheck);
  scheduleStickyShareCheckRef.current = scheduleStickyShareCheck;
  useEffect(() => {
    if (!shareSelectionActive) setStickyShareClientId(null);
    else scheduleStickyShareCheck(true);
  }, [shareSelectionActive, scheduleStickyShareCheck, topOverlayHeight]);
  useEffect(() => () => {
    if (stickyCheckTimerRef.current) clearTimeout(stickyCheckTimerRef.current);
  }, []);
  // 贴底跟随由 handleContentSize 的手动补滚承担(nearBottomRef 是跟随意图的唯一真相);
  // 跳底先命令式 scrollToEnd,随后复用同一轮有界落底校验。
  const scrollToBottom = useCallback((animated = true) => {
    entryBookmarkRef.current = null;
    nearBottomRef.current = true;
    cancelHistoryPrependTransaction();
    userScrollForOlderRef.current = false;
    setIsAwayFromBottom(false);
    setHasNewMessages(false);
    scrollToEndProgrammatically(animated, 'explicit');
  }, [cancelHistoryPrependTransaction, scrollToEndProgrammatically]);

  const handleJumpToBottom = useCallback(() => {
    const currentItems = typeof listDataRef !== 'undefined'
      ? listDataRef.current
      : (typeof listData !== 'undefined' ? listData : []);
    const currentReply = findMobileLatestTurnReply(currentItems);
    explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
    anchoredTurnTopKeyRef.current = null;
    scrollToBottom();
  }, [listData, scrollToBottom]);

  const checkTurnTopAnchor = useCallback((contentHeight: number): 'anchor-reply-top' | 'hold-reply-top' | 'follow-bottom' => {
    if (!nearBottomRef.current && !anchoredTurnTopKeyRef.current) return 'follow-bottom';
    const currentItems = typeof listDataRef !== 'undefined'
      ? listDataRef.current
      : (typeof listData !== 'undefined' ? listData : []);
    const reply = findMobileLatestTurnReply(currentItems);
    if (!reply) return 'follow-bottom';

    if (shouldResetTurnTopOverride(explicitBottomOverrideKeyRef.current, reply.key)) {
      explicitBottomOverrideKeyRef.current = null;
    }

    if (!replyBaselineContentHeightRef.current || replyBaselineContentHeightRef.current.key !== reply.key) {
      replyBaselineContentHeightRef.current = { key: reply.key, height: contentHeight };
    }
    const replyGrowthDeltaPx = Math.max(0, contentHeight - replyBaselineContentHeightRef.current.height);
    const topOverlayInset = typeof topOverlayHeightRef !== 'undefined' && typeof topOverlayHeightRef.current === 'number' && Number.isFinite(topOverlayHeightRef.current)
      ? Math.max(0, topOverlayHeightRef.current)
      : (typeof topOverlayHeight === 'number' && Number.isFinite(topOverlayHeight) ? Math.max(0, topOverlayHeight) : 0);
    const bottomOverlayInset = typeof listBottomPaddingRef !== 'undefined' && typeof listBottomPaddingRef.current === 'number' && Number.isFinite(listBottomPaddingRef.current) && listBottomPaddingRef.current > 0
      ? listBottomPaddingRef.current
      : (typeof bottomOverlayHeightRef !== 'undefined' && typeof bottomOverlayHeightRef.current === 'number' && Number.isFinite(bottomOverlayHeightRef.current)
        ? Math.max(0, bottomOverlayHeightRef.current)
        : (typeof bottomOverlayHeight === 'number' && Number.isFinite(bottomOverlayHeight) ? Math.max(0, bottomOverlayHeight) : 0));
    const isOverflowingViewport = doesMobileReplyOverflowViewport({
      textLength: reply.textLength,
      lineCount: reply.lineCount,
      viewportHeight: scrollMetricsRef.current.viewportHeight,
      contentHeight,
      replyGrowthDeltaPx,
      topInsetPx: topOverlayInset,
      bottomInsetPx: bottomOverlayInset,
    });
    const decision = evaluateMobileTurnTopAnchor({
      replyKey: reply.key,
      replyIndex: reply.index,
      contentHeight,
      viewportHeight: scrollMetricsRef.current.viewportHeight,
      anchoredReplyKey: anchoredTurnTopKeyRef.current,
      explicitBottomOverrideKey: explicitBottomOverrideKeyRef.current,
      isOverflowingViewport,
    });

    if (decision.action === 'anchor-reply-top') {
      anchoredTurnTopKeyRef.current = decision.nextAnchoredReplyKey;
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
      tailFollowerRef.current?.reset();
      if (decision.targetIndex !== null) {
        scrollToIndexProgrammatically(
          decision.targetIndex,
          0,
          topOverlayInset + DEFAULT_TURN_TOP_PADDING_PX,
        );
      }
      return 'anchor-reply-top';
    }
    if (decision.action === 'hold-reply-top') {
      return 'hold-reply-top';
    }
    return 'follow-bottom';
  }, [listData, scrollToIndexProgrammatically, setIsAwayFromBottom]);
  const checkTurnTopAnchorRef = useRef(checkTurnTopAnchor);
  checkTurnTopAnchorRef.current = checkTurnTopAnchor;

  // The send-time follow runs before the local bubble exists, so the bubble would then land through
  // the instant tail correction. Follow once more, animated, the moment it is in the list: the list
  // carries the bubble up while it eases in.
  const followedLocalSendKeysRef = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!historyActive) return;
    const now = Date.now();
    for (let index = listData.length - 1; index >= Math.max(0, listData.length - 3); index--) {
      const item = listData[index];
      if (item.type !== 'pending_send' && item.type !== 'message') continue;
      const sentAt = localSendStartedAt(item.key);
      if (sentAt === null || now - sentAt >= LOCAL_SEND_FRESH_MS) continue;
      if (followedLocalSendKeysRef.current.has(item.key)) return;
      followedLocalSendKeysRef.current.add(item.key);
      explicitBottomOverrideKeyRef.current = null;
      anchoredTurnTopKeyRef.current = null;
      replyBaselineContentHeightRef.current = null;
      scrollToBottom();
      return;
    }
  }, [historyActive, listData, scrollToBottom]);

  // A retained list must not replay requests issued while another task was active.
  const followRequestWasActiveRef = useRef(historyActive);
  // Sending and the jump button share the same explicit follow action.
  useEffect(() => {
    const wasActive = followRequestWasActiveRef.current;
    followRequestWasActiveRef.current = historyActive;
    if (!historyActive || !wasActive) {
      previousFollowLatestRequestKeyRef.current = followLatestRequestKey;
      return;
    }
    if (previousFollowLatestRequestKeyRef.current === followLatestRequestKey) return;
    previousFollowLatestRequestKeyRef.current = followLatestRequestKey;
    if (followLatestRequestKey === null || followLatestRequestKey === undefined) return;
    explicitBottomOverrideKeyRef.current = null;
    anchoredTurnTopKeyRef.current = null;
    replyBaselineContentHeightRef.current = null;
    scrollToBottom();
  }, [historyActive, followLatestRequestKey, scrollToBottom]);

  // 自动加载更早:电平触发判定(shouldAutoLoadEarlier),在所有可能改变判定结果的时机重评估
  // (scroll 事件 / LegendList onStartReached 边沿 / eligibility 变化 effect)。
  // 为什么不能只靠 onStartReached:它是边沿信号——触发过一次后要滚离顶部超过阈值 × 1.3 再回来
  // (或阈值内 data 变化)才会再发;这里的业务 guard(没拖动过 / 正在加载 / 入口未点亮)吞掉一次
  // 边沿后,条件就绪时不会有下一个边沿,用户就停在顶部干等(短加载窗口的会话冷开即中招:
  // 列表底部已落在近顶阈值内,边沿在拖动前就被消费,之后永远滚不出复位区 → 永久哑火)。
  // nearStart / atEnd 读 LegendList getState() 的实时账；app 侧 onScroll 的原生 offsetY
  // 在 prepend 提交期间不代表「距内容顶端的距离」，不可用于判顶。prepend 防跳由上面的
  // key + viewportOffset 事务处理；请求开始前会暂时关闭 Android native MVCP，恢复完成后重开。
  // 冷开只在列表同时位于 start/end(内容未撑满首屏)时有界补页；真实上翻意图继续沿用
  // 不限页的近顶预取。两条路径都受首项进展去重保护,失败/重复页不会循环打 host。
  const beginLoadEarlier = useCallback(() => {
    if (!historyActiveRef.current || !onLoadEarlier) return;
    const generation = readingOlderRequestGenerationRef.current + 1;
    readingOlderRequestGenerationRef.current = generation;
    const listState = listRef.current?.getState();
    const anchor = MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR && listState
      ? captureMobileHistoryAnchor(
        {
          ...listState,
          topOffsetAdjustment: getCurrentHistoryTopOffsetAdjustment(),
        },
        (item) => (item as MobileMessageRenderItem).key,
        (item) => mobileMessageHistoryAnchorIdentity(item as MobileMessageRenderItem),
      )
      : null;
    historyPrependTransactionRef.current = {
      anchor,
      anchorStable: !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR,
      continueAfterRegroup: false,
      generation,
      pageCommitted: false,
      pendingCorrection: null,
      promiseSettled: false,
      startItems: listDataRef.current,
      startProgressKey: historyProgressKey,
      userInitiated: userScrollForOlderRef.current,
      userControlledAfterCommit: false,
      userControlledDuringRequest: false,
      userHandoffPending: false,
      verifyDeadlineAt: 0,
    };
    readingOlderRef.current = true;
    // A short list can be simultaneously atStart and atEnd. Once the user explicitly browses
    // older history, it must no longer be treated as following the latest edge; otherwise the
    // prepend height is mistaken for a tail append and handleContentSize scrolls to the end.
    if (userScrollForOlderRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    const markRequestSettled = () => {
      const transaction = historyPrependTransactionRef.current;
      if (!transaction || transaction.generation !== generation) return;
      transaction.promiseSettled = true;
      // Force one render after Promise settlement. The parent may batch loading=true, the merged
      // page, and loading=false; the layout effect above is the authoritative point where we decide
      // whether a page actually committed before releasing the transaction.
      setLoadEarlierEvaluationVersion((version) => version + 1);
    };
    try {
      const result = onLoadEarlier();
      void Promise.resolve(result).then(
        markRequestSettled,
        markRequestSettled,
      );
    } catch {
      markRequestSettled();
    }
  }, [getCurrentHistoryTopOffsetAdjustment, historyProgressKey, onLoadEarlier]);

  const flushQueuedLoadEarlier = useCallback(() => {
    if (!historyActiveRef.current || !historyPositioningRef.current || !queuedLoadEarlierRef.current) return;
    // Native MVCP can prepend while iOS is scrolling. Only the app-owned Android anchor
    // needs a quiet gesture boundary; delaying both platforms defeats near-start prefetch.
    if (MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR && (
      isDraggingRef.current
      || isMomentumScrollingRef.current
      || historyTouchStartYRef.current !== null
    )) return;
    // Android must not start until a committed render removes RN's native MVCP prop. Otherwise a
    // fast local/relay response can prepend before that prop update lands. iOS keeps native MVCP
    // throughout and can start while the user's gesture is still active.
    if (
      MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
      && !historyPrependNativeMvcpDisabledRef.current
    ) {
      setHistoryPrependNativeMvcpDisabled(true);
      return;
    }
    queuedLoadEarlierRef.current = false;
    beginLoadEarlier();
  }, [beginLoadEarlier]);

  const scheduleQueuedLoadEarlierFlush = useCallback(() => {
    if (queuedLoadEarlierFlushFrameRef.current !== null) return;
    queuedLoadEarlierFlushFrameRef.current = requestAnimationFrame(() => {
      queuedLoadEarlierFlushFrameRef.current = null;
      flushQueuedLoadEarlier();
    });
  }, [flushQueuedLoadEarlier]);

  const requestLoadEarlier = useCallback(() => {
    if (!onLoadEarlier || readingOlderRef.current || queuedLoadEarlierRef.current) return;
    // Queueing itself owns the history-browse lock: a running task may append/resize messages while
    // the current drag or momentum is still settling, and those contentSize events must not follow
    // the latest edge before the history request actually starts.
    queuedLoadEarlierRef.current = true;
    readingOlderRef.current = true;
    if (userScrollForOlderRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    // The first safe frame disables native MVCP. Its committed layout effect below then starts the
    // request, keeping the unanchored interval to a single React commit with no network in flight.
    scheduleQueuedLoadEarlierFlush();
  }, [onLoadEarlier, scheduleQueuedLoadEarlierFlush]);

  useLayoutEffect(() => {
    if (!historyPrependNativeMvcpDisabled) return;
    flushQueuedLoadEarlier();
  }, [flushQueuedLoadEarlier, historyPrependNativeMvcpDisabled]);

  const attemptAutoLoadEarlier = useCallback((nativeMetrics?: MessageScrollMetrics) => {
    if (!historyActiveRef.current || !onLoadEarlier) return;
    if (readingOlderRef.current || queuedLoadEarlierRef.current) return;
    // 热路径前置短路(滚动事件每 16ms 评估一次,getState() 每次新建状态对象):没有用户浏览意图
    // 且冷开预算已耗尽、或当前首项已尝试过时不碰 getState。完整判定仍以
    // shouldAutoLoadEarlier 为唯一真相,这里只做它的子集提前返回。
    const userScrolledForOlder = userScrollForOlderRef.current;
    // Reveal the latest cached page before cold-open autofill starts. Otherwise the initial
    // scroll-to-end verifier waits behind one or more history requests while the whole list is
    // still opacity-hidden, which turns a background prefetch into a multi-second blank screen.
    const initialAutoFillAllowed = listRevealed
      && !userScrolledForOlder
      && initialHistoryAutofillRemainingRef.current > 0;
    const continueAfterRegroup = userScrolledForOlder
      && regroupedHistoryContinuationRef.current;
    if (!userScrolledForOlder && !initialAutoFillAllowed && !continueAfterRegroup) return;
    if (historyProgressKey !== null && lastAutoLoadEarlierKeyRef.current === historyProgressKey) return;
    if (continueAfterRegroup) {
      if (!loadEarlierAction.visible) {
        regroupedHistoryContinuationRef.current = false;
        return;
      }
      // A merged page did make host-cursor progress but added no visible top-level history. Do not
      // reapply the near-start gate after app-owned anchor restoration moved the viewport; main
      // immediately continues from the changed first rendered row in the same situation.
      if (loadEarlierAction.disabled || historyProgressKey === null) return;
      regroupedHistoryContinuationRef.current = false;
      lastAutoLoadEarlierKeyRef.current = historyProgressKey;
      requestLoadEarlier();
      return;
    }
    if (
      nativeMetrics
      && nativeMetrics.offsetY <= MOBILE_ANCHOR_VERIFY_TOLERANCE
      && scrollHistoryEvaluationTimerRef.current !== null
    ) {
      pendingScrollHistoryMetricsRef.current = null;
      clearTimeout(scrollHistoryEvaluationTimerRef.current);
      scrollHistoryEvaluationTimerRef.current = null;
    }
    if (
      nativeMetrics
      && nativeMetrics.offsetY > MOBILE_ANCHOR_VERIFY_TOLERANCE
    ) {
      const now = Date.now();
      if (
        now - lastScrollHistoryEvaluationAtRef.current
        < MOBILE_SCROLL_HISTORY_EVALUATION_INTERVAL_MS
      ) {
        // 保留最后一帧再补一次尾调用：否则快滑恰好停在近顶区时，最后一次判定可能
        // 被节流吞掉，用户必须再拖一下才能继续分页。
        pendingScrollHistoryMetricsRef.current = nativeMetrics;
        if (scrollHistoryEvaluationTimerRef.current === null) {
          const remainingMs = MOBILE_SCROLL_HISTORY_EVALUATION_INTERVAL_MS
            - (now - lastScrollHistoryEvaluationAtRef.current);
          scrollHistoryEvaluationTimerRef.current = setTimeout(() => {
            scrollHistoryEvaluationTimerRef.current = null;
            const pendingMetrics = pendingScrollHistoryMetricsRef.current;
            pendingScrollHistoryMetricsRef.current = null;
            lastScrollHistoryEvaluationAtRef.current = 0;
            attemptAutoLoadEarlierRef.current(pendingMetrics ?? undefined);
          }, remainingMs);
        }
        return;
      }
      pendingScrollHistoryMetricsRef.current = null;
      if (scrollHistoryEvaluationTimerRef.current !== null) {
        clearTimeout(scrollHistoryEvaluationTimerRef.current);
        scrollHistoryEvaluationTimerRef.current = null;
      }
      lastScrollHistoryEvaluationAtRef.current = now;
    }
    const listState = listRef.current?.getState();
    if (!listState) return;
    // LegendList's edge bookkeeping can lag behind the native ScrollView during recycling,
    // initial anchoring, and a no-bounce drag at offset 0. Native metrics are only a positive
    // fallback: they may prove this gesture is at/near the history edge, never disqualify it.
    const nativeAtStart = nativeMetrics !== undefined
      && nativeMetrics.offsetY <= MOBILE_ANCHOR_VERIFY_TOLERANCE;
    const nativeNearStart = nativeMetrics !== undefined
      && nativeMetrics.offsetY <= mobileLoadEarlierPrefetchThreshold(nativeMetrics.viewportHeight);
    const eligible = shouldAutoLoadEarlier({
      actionDisabled: loadEarlierAction.disabled,
      actionVisible: loadEarlierAction.visible,
      atEnd: listState.isAtEnd,
      atStart: listState.isAtStart || nativeAtStart,
      progressKey: historyProgressKey,
      initialAutoFillAllowed,
      lastAttemptedProgressKey: lastAutoLoadEarlierKeyRef.current,
      nearStart: listState.isNearStart || nativeNearStart,
      userScrolledForOlder,
    });
    if (!eligible) return;
    lastAutoLoadEarlierKeyRef.current = historyProgressKey;
    if (initialAutoFillAllowed) initialHistoryAutofillRemainingRef.current -= 1;
    requestLoadEarlier();
  }, [
    historyProgressKey,
    loadEarlierAction.disabled,
    loadEarlierAction.visible,
    listRevealed,
    onLoadEarlier,
    requestLoadEarlier,
  ]);
  attemptAutoLoadEarlierRef.current = attemptAutoLoadEarlier;

  const repinAfterViewportExpand = useCallback(() => {
    const previousViewportHeight = pendingViewportExpandPreviousHeightRef.current;
    pendingViewportExpandPreviousHeightRef.current = 0;
    if (!previousViewportHeight || !historyActiveRef.current || nearBottomRef.current
      || readingOlderRef.current
      || programmaticScrollInFlightRef.current || processViewport.inspecting.current
      || inlineEditorCountRef.current > 0) {
      return;
    }
    const metrics = scrollMetricsRef.current;
    if (shouldRepinMobileFollowOnViewportExpand({
      previousViewportHeight,
      nextViewportHeight: metrics.viewportHeight,
      contentHeight: metrics.contentHeight,
      offsetY: metrics.offsetY,
    })) {
      nearBottomRef.current = true;
      userScrollForOlderRef.current = false;
      setIsAwayFromBottom(false);
      setHasNewMessages(false);
    }
  }, [processViewport.inspecting, setHasNewMessages, setIsAwayFromBottom]);

  // 近底/跟随态迁移 + 「跳到底部」浮标与新消息红点;metrics 也供 DEV harness 读取。
  // 「解除跟随」的主路径是拖动意图(shouldUnpinMobileFollowOnDrag):拖动中相对起点
  // 上移超过死区立即解除(nearBottomRef 翻 false 即关掉 handleContentSize 的贴底补滚)。
  const saveCurrentReadingPosition = useCallback(() => {
    if (!readingPosition || !historyActiveRef.current || !initialAnchorDoneRef.current
      || entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK
      || programmaticScrollInFlightRef.current || readingOlderRef.current || reopeningAnchorRef.current
      || !(readingPositionActiveRef.current?.() ?? true)) return;
    const metrics = scrollMetricsRef.current;
    const atEnd = nearBottomRef.current || (metrics.viewportHeight > 0 && metrics.contentHeight > 0
      && isNearMessageListBottom(metrics, DEFAULT_NEAR_BOTTOM_THRESHOLD));
    const anchor = captureCurrentHistoryAnchor(true);
    if (!anchor) return;
    const tail = !atEnd ? readingTailRef.current : undefined;
    readingPosition.write({ anchor, atEnd, ...(tail ? { readingTail: tail } : {}) });
  }, [captureCurrentHistoryAnchor, readingPosition]);

  const refreshReadingPositionAfterResize = useCallback((previous: typeof scrollMetricsRef.current) => {
    // Content can grow (e.g. an image loads) without moving the native offset.
    // Reclassify the provisional bookmark only if the near-bottom boundary changed.
    if (!nearBottomRef.current && previous.contentHeight > 0 && previous.viewportHeight > 0
      && scrollMetricsRef.current.contentHeight > 0
      && isNearMessageListBottom(previous, DEFAULT_NEAR_BOTTOM_THRESHOLD)
        !== isNearMessageListBottom(scrollMetricsRef.current, DEFAULT_NEAR_BOTTOM_THRESHOLD)) {
      saveCurrentReadingPosition();
    }
  }, [saveCurrentReadingPosition]);

  const takeOverEntryPosition = useCallback(() => {
    entryBookmarkRef.current = null;
    reopeningAnchorRef.current = null;
  }, []);

  // 「恢复跟随」走 resolveMobileNearBottomOnScroll:距离 + 明确向下方向。读历史
  // (readingOlderRef)期间禁止方向性恢复——load-earlier prepend 的 mVCP 补偿会产生
  // 程序化向下增量,短会话里会被误判成「用户滑回底部」。
  const handleScroll = useCallback((
    event: NativeSyntheticEvent<NativeScrollEvent>,
    isFinalDragSample = false,
  ) => {
    messageListVisibility.viewportChanged();
    richContent?.onScroll();
    if (!historyPositioningRef.current) return;
    // Cancellation releases ownership immediately. Only endDrag may still consume its final
    // sample; an ordinary layout/MVCP scroll cannot use the retained origin as user intent.
    const isDragSample = isDraggingRef.current
      || (isFinalDragSample && dragStartOffsetYRef.current !== null);
    nativeScrollEventSequenceRef.current += 1;
    const metrics = {
      contentHeight: event.nativeEvent.contentSize.height,
      offsetY: event.nativeEvent.contentOffset.y,
      viewportHeight: event.nativeEvent.layoutMeasurement.height,
    };
    const previous = scrollMetricsRef.current;
    const previousOffsetY = previous.offsetY;
    const previousViewportHeight = previous.viewportHeight;
    if (isDragSample && !nearBottomRef.current
      && shouldRepinMobileFollowOnViewportExpand({
        previousViewportHeight,
        nextViewportHeight: metrics.viewportHeight,
        contentHeight: metrics.contentHeight,
        offsetY: metrics.offsetY,
      })) {
      pendingViewportExpandPreviousHeightRef.current = previousViewportHeight;
    }
    const resumedProcessFollow = processViewport.scroll(metrics.offsetY, previousOffsetY, isDragSample || isMomentumScrollingRef.current,
      metrics.contentHeight - metrics.offsetY - metrics.viewportHeight <= 1);
    scrollMetricsRef.current = metrics;
    // A native acknowledgment ends reopening, not merely its reveal animation.
    // Otherwise later measurements keep replaying the old bookmark after the
    // viewport is already correct (including after the 300ms reveal fallback).
    const reopening = reopeningAnchorRef.current;
    if (reopening) {
      const state = listRef.current?.getState();
      const target = state ? resolveMobileMessageHistoryAnchorOffset(reopening.anchor,
        state, getCurrentHistoryTopOffsetAdjustment()) : null;
      if (target !== null && Math.abs(metrics.offsetY - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
        reopeningAnchorRef.current = null;
        revealPositionedHistory();
      }
    }
    // Preloads need real geometry, but must not publish bookmarks or trigger user work.
    if (!historyActiveRef.current) return;
    // Controller and accessibility scrolling can move the native list without a drag.
    // Ignore seek/anchor corrections, layout changes and overscroll, which do not imply takeover.
    if (entryBookmarkRef.current && !readingOlderRef.current && !programmaticScrollInFlightRef.current
      && Date.now() >= mvcpSettleAtRef.current
      && metrics.viewportHeight > 0 && metrics.viewportHeight === previousViewportHeight
      && metrics.contentHeight === previous.contentHeight
      && Math.min(metrics.offsetY, previousOffsetY) >= 0
      && Math.max(metrics.offsetY, previousOffsetY) <= metrics.contentHeight - metrics.viewportHeight
      && Math.abs(metrics.offsetY - previousOffsetY) > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      takeOverEntryPosition();
    }
    const debugFlags = Number(isDragSample) | (Number(isMomentumScrollingRef.current) << 1)
      | (Number(readingOlderRef.current) << 2) | (Number(nearBottomRef.current) << 3);
    if (mobileDebugEnabled() && sampleScrollDebug(debugFlags, isFinalDragSample)) mobileDebugLog('debug', 'scroll', 'list scroll', {
      hostRef: remoteDeviceId?.slice(0, 8), sessionRef: scrollResetKey?.slice(0, 8),
      itemCount: itemsForStructureRef.current.length, initialAnchorDone: initialAnchorDoneRef.current,
      reopening: reopeningAnchorRef.current !== null,
      ...metrics, dragging: isDragSample, momentum: isMomentumScrollingRef.current,
      readingOlder: readingOlderRef.current, nearBottom: nearBottomRef.current,
    });
    if (readingOlderRef.current) {
      if (
        isDragSample
        || isMomentumScrollingRef.current
        || historyTouchTriggeredRef.current
      ) {
        handoffHistoryPrependToUser();
        // Loading older messages must not discard the reader's latest position.
        // Only native user movement may replace the bookmark during a prepend;
        // layout-only/MVCP events are still ignored here.
        if (metrics.viewportHeight > 0 && metrics.contentHeight >= metrics.viewportHeight
          && !programmaticScrollInFlightRef.current
          && (readingPositionActiveRef.current?.() ?? true)) {
          const anchor = captureCurrentHistoryAnchor(true);
          const tail = readingTailRef.current;
          if (anchor) readingPosition?.write({ anchor, atEnd: false, ...(tail ? { readingTail: tail } : {}) });
        }
      }
      // Prepend layout can transiently report an empty/short content range. Never feed those
      // metrics into near-bottom resolution: it would flip false→true and the next size event
      // would force the reader to the latest message.
      attemptAutoLoadEarlier(metrics);
      if (shareSelectionActiveRef.current) scheduleStickyShareCheck();
      return;
    }
    const wasNearBottom = nearBottomRef.current;
    const scrollDelta = metrics.offsetY - previousOffsetY;
    const userDraggedUp = shouldUnpinMobileFollowOnDrag({
      dragging: isDragSample,
      dragStartOffsetY: dragStartOffsetYRef.current,
      metrics,
    });
    if (userDraggedUp) {
      if (typeof anchoredTurnTopKeyRef !== 'undefined') {
        anchoredTurnTopKeyRef.current = null;
      }
    }
    if (nearBottomRef.current && userDraggedUp) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    } else {
      const repinnedByViewportExpand = !nearBottomRef.current
        && !isDragSample
        && !isMomentumScrollingRef.current
        && historyTouchStartYRef.current === null
        && !programmaticScrollInFlightRef.current
        && !processViewport.inspecting.current
        && inlineEditorCountRef.current === 0
        && shouldRepinMobileFollowOnViewportExpand({
          previousViewportHeight,
          nextViewportHeight: metrics.viewportHeight,
          contentHeight: metrics.contentHeight,
          offsetY: metrics.offsetY,
        });
      const preserveHistoryBrowseIntent = !repinnedByViewportExpand && shouldPreserveMobileHistoryBrowseIntent({
        // Only preserve an actual unpin. A dead-zone drag also enables pagination, but its
        // final native event must not turn a temporary follow suspension into an unpin.
        historyBrowseIntent: (userScrollForOlderRef.current || processViewport.inspecting.current) && !nearBottomRef.current,
        userControllingScroll: isDragSample
          || isMomentumScrollingRef.current
          || historyTouchStartYRef.current !== null,
      });
      // Dragging (including end-drag's final native metrics) owns the cumulative dead zone.
      // Outside a drag, layout/MVCP corrections cannot prove user intent. Preserve follow;
      // actual momentum retains the existing direction/distance fallback.
      const preserveFollowIntent = nearBottomRef.current && !isMomentumScrollingRef.current;
      const nearBottom = preserveHistoryBrowseIntent || processViewport.inspecting.current || inlineEditorCountRef.current > 0
        ? false
        : repinnedByViewportExpand || resumedProcessFollow || preserveFollowIntent || resolveMobileNearBottomOnScroll({
          wasNearBottom: nearBottomRef.current,
          metrics,
          programmaticScrollInFlight: programmaticScrollInFlightRef.current,
          scrollDelta,
          bottomOverlayHeight,
        });
      nearBottomRef.current = nearBottom;
      // A genuine downward false→true transition (or a viewport expansion that clamps the
      // list back to its end, e.g. dismissing the keyboard) returns to the latest edge.
      if (!wasNearBottom && nearBottom && (scrollDelta > 0 || repinnedByViewportExpand)) {
        userScrollForOlderRef.current = false;
        if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof anchoredTurnTopKeyRef !== 'undefined') {
          const currentItems = typeof listDataRef !== 'undefined'
            ? listDataRef.current
            : (typeof listData !== 'undefined' ? listData : []);
          const currentReply = findMobileLatestTurnReply(currentItems);
          explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
          anchoredTurnTopKeyRef.current = null;
        }
      }
      setIsAwayFromBottom(!nearBottom);
      if (nearBottom) setHasNewMessages(false);
    }
    // Native size anchoring can arrive after a retained history resizes and the
    // tail verifier has already settled. That late scroll may be the last event:
    // no subsequent layout/content-size callback will wake follow again. Use the
    // same bounded controller, never an immediate scroll from onScroll. Its
    // gesture/history guards and pending-seek ownership still take precedence.
    const listContentLength = listRef.current?.getState()?.contentLength;
    const effectiveContentHeight = typeof listContentLength === 'number' && Number.isFinite(listContentLength)
      && listContentLength > metrics.contentHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE
      ? listContentLength : metrics.contentHeight;
    if (nearBottomRef.current && !isDragSample && !isUserControllingScroll()
      && effectiveContentHeight > 0 && metrics.viewportHeight > 0
      && effectiveContentHeight - metrics.viewportHeight - metrics.offsetY > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      runStickToLatestVerify();
    }
    acknowledgeCompanionReadRef.current();
    // 拖动进近顶区时 onStartReached 边沿可能早已被消费(见 attemptAutoLoadEarlier 注释),
    // 滚动事件兜底重评估;前置短路让稳态滚动只付 1~2 次 ref 比较的成本。
    attemptAutoLoadEarlier(metrics);
    // 分享模式:滚动驱动吸顶 check 的几何重判(内部节流,非分享模式直接返回)。
    if (shareSelectionActiveRef.current) scheduleStickyShareCheck();
    saveCurrentReadingPosition();
  }, [
    isUserControllingScroll,
    runStickToLatestVerify,
    captureCurrentHistoryAnchor,
    saveCurrentReadingPosition,
    getCurrentHistoryTopOffsetAdjustment,
    revealPositionedHistory,
    readingPosition,
    takeOverEntryPosition,
    remoteDeviceId,
    scrollResetKey,
    attemptAutoLoadEarlier,
    bottomOverlayHeight,
    handoffHistoryPrependToUser,
    scheduleStickyShareCheck,
    richContent,
    messageListVisibility,
    processViewport.scroll,
    processViewport.inspecting,
  ]);

  const handleHistoryTouchStart = useCallback((event: GestureResponderEvent) => {
    if (!historyPositioningRef.current) return;
    takeOverEntryPosition();
    // Android may omit momentum-end when a new finger stops a fling. The new touch owns the
    // ScrollView now, so the old momentum flag must not keep a queued history request suspended.
    isMomentumScrollingRef.current = false;
    historyTouchStartYRef.current = event.nativeEvent.pageY;
    historyTouchTriggeredRef.current = false;
    clearProgrammaticScroll();
    // Touch-start pauses entry positioning, but does not take over a prepend transaction.
    // maybeTriggerHistoryTouch / onScrollBeginDrag report the real move once it clears the dead zone.
    handoffHistoryPrependToUser(false);
  }, [clearProgrammaticScroll, handoffHistoryPrependToUser, takeOverEntryPosition]);

  const maybeTriggerHistoryTouch = useCallback((pageY: number) => {
    const startY = historyTouchStartYRef.current;
    if (
      startY === null
      || historyTouchTriggeredRef.current
      || pageY - startY < MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE
    ) return;
    historyTouchTriggeredRef.current = true;
    userScrollForOlderRef.current = true;
    lastAutoLoadEarlierKeyRef.current = null;
    handoffHistoryPrependToUser();
    attemptAutoLoadEarlier(scrollMetricsRef.current);
  }, [attemptAutoLoadEarlier, handoffHistoryPrependToUser]);

  const handleHistoryTouchMove = useCallback((event: GestureResponderEvent) => {
    maybeTriggerHistoryTouch(event.nativeEvent.pageY);
  }, [maybeTriggerHistoryTouch]);

  const handleHistoryTouchEnd = useCallback((event: GestureResponderEvent) => {
    // Android may suppress move callbacks when ScrollView is already clamped at offset 0.
    // The completed touch still carries the final coordinate, so apply the same threshold here.
    maybeTriggerHistoryTouch(event.nativeEvent.pageY);
    historyTouchStartYRef.current = null;
    historyTouchTriggeredRef.current = false;
    scheduleHistoryPrependUserHandoffSettle();
    scheduleQueuedLoadEarlierFlush();
    runStickToLatestVerify();
  }, [
    maybeTriggerHistoryTouch,
    runStickToLatestVerify,
    scheduleHistoryPrependUserHandoffSettle,
    scheduleQueuedLoadEarlierFlush,
  ]);

  const handleHistoryTouchCancel = useCallback(() => {
    // An interrupted drag may never emit endDrag. Android's normal native takeover emits
    // touchCancel before beginDrag, so that subsequent beginDrag establishes its own ownership.
    isDraggingRef.current = false;
    historyTouchStartYRef.current = null;
    historyTouchTriggeredRef.current = false;
    scheduleHistoryPrependUserHandoffSettle();
    scheduleQueuedLoadEarlierFlush();
    runStickToLatestVerify();
  }, [runStickToLatestVerify, scheduleHistoryPrependUserHandoffSettle, scheduleQueuedLoadEarlierFlush]);

  // 用户开始拖动 → 标记「上翻意图」,放行自动加载更早(onScrollBeginDrag 仅用户手势触发,
  // 程序化 scrollToEnd 不会触发,故不会误置);同时记录拖动起点 offset,供
  // shouldUnpinMobileFollowOnDrag 判「相对起点累计上移」。
  const handleScrollBeginDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!historyPositioningRef.current) return;
    takeOverEntryPosition();
    richContent?.onScroll();
    const nativeMetrics = {
      contentHeight: event.nativeEvent.contentSize.height,
      offsetY: event.nativeEvent.contentOffset.y,
      viewportHeight: event.nativeEvent.layoutMeasurement.height,
    };
    clearProgrammaticScroll();
    isMomentumScrollingRef.current = false;
    isDraggingRef.current = true;
    dragStartOffsetYRef.current = event.nativeEvent.contentOffset.y;
    pendingViewportExpandPreviousHeightRef.current = 0;
    userScrollForOlderRef.current = true;
    // 新手势 = 允许重新尝试一次自动加载(上次失败 / 无进展的去重记录随手势作废)。
    lastAutoLoadEarlierKeyRef.current = null;
    attemptAutoLoadEarlier(nativeMetrics);
    handoffHistoryPrependToUser();
    // 请求仍在飞或新页仍在做 mVCP 布局时，新的触摸不能提前解除历史锚点保护。
    // 下滑回底的显式按钮/跟随请求会主动清理；普通手势在分页落地后由方向判定恢复。
    // 翻完 refs 立即补一次电平评估:列表已顶死时(Android 无 bounce 尤甚)这次拖动不产生
    // offset 变化,不会有 onScroll / onStartReached,ref 写入也不驱动 effect——没有这一刀,
    // 「失败后停在顶部再拖一下重试」的信号会整体丢失(review P2)。
  }, [attemptAutoLoadEarlier, clearProgrammaticScroll, handoffHistoryPrependToUser, richContent, takeOverEntryPosition]);

  // 原生 endDrag 自带最终位置，不依赖最后一帧 onScroll 的投递顺序。
  // 先结算本次拖动再清理起点，避免把后续 MVCP 布局校正误判成用户上翻。
  const handleScrollEndDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    handleScroll(event, true);
    isDraggingRef.current = false;
    dragStartOffsetYRef.current = null;
    repinAfterViewportExpand();
    // Wait one frame so Android can report whether this drag transitioned into momentum.
    scheduleHistoryPrependUserHandoffSettle();
    scheduleQueuedLoadEarlierFlush();
    runStickToLatestVerify();
  }, [
    handleScroll,
    repinAfterViewportExpand,
    runStickToLatestVerify,
    scheduleHistoryPrependUserHandoffSettle,
    scheduleQueuedLoadEarlierFlush,
  ]);

  const handleMomentumScrollBegin = useCallback(() => {
    if (!historyPositioningRef.current) return;
    isMomentumScrollingRef.current = true;
  }, []);

  const handleMomentumScrollEnd = useCallback((event?: NativeSyntheticEvent<NativeScrollEvent>) => {
    // The final native sample can arrive without a matching onScroll event.
    if (event) handleScroll(event);
    isMomentumScrollingRef.current = false;
    scheduleHistoryPrependUserHandoffSettle();
    scheduleQueuedLoadEarlierFlush();
    runStickToLatestVerify();
  }, [
    handleScroll,
    runStickToLatestVerify,
    scheduleHistoryPrependUserHandoffSettle,
    scheduleQueuedLoadEarlierFlush,
  ]);

  useEffect(() => {
    if (!historyPositioning) {
      tailFollowerRef.current?.reset();
      // Detached native surfaces may never deliver touch/drag/momentum end.
      // Release only transient gesture ownership; keep deliberate history intent.
      isDraggingRef.current = false;
      isMomentumScrollingRef.current = false;
      dragStartOffsetYRef.current = null;
      pendingViewportExpandPreviousHeightRef.current = 0;
      historyTouchStartYRef.current = null;
      historyTouchTriggeredRef.current = false;
      clearProgrammaticScroll();
      if (historyAnchorVerifyFrameRef.current !== null) {
        cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
        historyAnchorVerifyFrameRef.current = null;
      }
      return;
    }
    // Returning substitutes for a native gesture-end that never arrived. Keep
    // the existing transaction owner and resume the same handoff/verification,
    // including a page committed while hidden or a request queued before blur.
    const transaction = historyPrependTransactionRef.current;
    if (transaction?.userHandoffPending) scheduleHistoryPrependUserHandoffSettle();
    else if (transaction?.pageCommitted && !transaction.anchorStable) {
      transaction.verifyDeadlineAt = 0;
      scheduleHistoryAnchorRestore(transaction.generation);
    }
    if (queuedLoadEarlierRef.current) scheduleQueuedLoadEarlierFlush();
    getTailFollower().reconcile();
  }, [historyPositioning, getTailFollower, clearProgrammaticScroll,
    scheduleHistoryPrependUserHandoffSettle, scheduleHistoryAnchorRestore, scheduleQueuedLoadEarlierFlush]);

  const handleStartReached = useCallback(() => {
    attemptAutoLoadEarlier();
  }, [attemptAutoLoadEarlier]);

  // eligibility 变化时重评估:上一页加载结束(disabled 翻 false)、入口点亮(visible 翻 true)、
  // prepend 落地(firstItemKey 变)。覆盖「用户停在顶部等待、无滚动事件」的全部哑火场景;
  // 小页(payload 重试降到 1~5 条)prepend 后仍在近顶区也由此级联补拉,直到填满预取区。
  useEffect(() => {
    attemptAutoLoadEarlier();
  }, [attemptAutoLoadEarlier, loadEarlierEvaluationVersion]);

  const handleListLayout = useCallback((event: LayoutChangeEvent) => {
    messageListVisibility.viewportChanged();
    const viewportHeight = event.nativeEvent.layout.height;
    if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
    const previous = scrollMetricsRef.current;
    scrollMetricsRef.current = { ...previous, viewportHeight };
    if (isDraggingRef.current && !nearBottomRef.current
      && shouldRepinMobileFollowOnViewportExpand({
        previousViewportHeight: previous.viewportHeight,
        nextViewportHeight: viewportHeight,
        contentHeight: previous.contentHeight,
        offsetY: previous.offsetY,
      })) {
      pendingViewportExpandPreviousHeightRef.current = previous.viewportHeight;
    }
    if (
      !nearBottomRef.current
      && !readingOlderRef.current
      && !isUserControllingScroll()
      && !programmaticScrollInFlightRef.current
      && !processViewport.inspecting.current
      && inlineEditorCountRef.current === 0
      && shouldRepinMobileFollowOnViewportExpand({
        previousViewportHeight: previous.viewportHeight,
        nextViewportHeight: viewportHeight,
        contentHeight: previous.contentHeight,
        offsetY: previous.offsetY,
      })
    ) {
      nearBottomRef.current = true;
      userScrollForOlderRef.current = false;
      if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof anchoredTurnTopKeyRef !== 'undefined') {
        const currentItems = typeof listDataRef !== 'undefined'
          ? listDataRef.current
          : (typeof listData !== 'undefined' ? listData : []);
        const currentReply = findMobileLatestTurnReply(currentItems);
        explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
        anchoredTurnTopKeyRef.current = null;
      }
      setIsAwayFromBottom(false);
      setHasNewMessages(false);
    }
    markMobileMvcpSettle();
    if (nearBottomRef.current) runStickToLatestVerify();
    else refreshReadingPositionAfterResize(previous);
    acknowledgeCompanionReadRef.current();
  }, [
    isUserControllingScroll,
    messageListVisibility,
    markMobileMvcpSettle,
    processViewport.inspecting,
    refreshReadingPositionAfterResize,
    runStickToLatestVerify,
    setHasNewMessages,
    setIsAwayFromBottom,
  ]);

  const handleListMetricsChange = useCallback((metrics: LegendListMetrics) => {
    listMetricsRef.current = metrics;
    reconcileReopeningAnchor();
    if (!readingOlderRef.current) return;
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (transaction.pageCommitted) {
      scheduleHistoryAnchorRestore(transaction.generation);
    } else if (
      !isDraggingRef.current
      && !isMomentumScrollingRef.current
      && historyTouchStartYRef.current === null
    ) {
      restoreHistoryAnchorOnce(transaction.generation);
    }
  }, [reconcileReopeningAnchor, restoreHistoryAnchorOnce, scheduleHistoryAnchorRestore]);

  // 记录 contentHeight 供近底判定 fallback + DEV harness 就绪判定;并承担**唯一的贴底跟随**:
  // 内容长高(流式增长、大块一帧撑高、冷开测量结算)时,用户本就贴底(nearBottomRef,与
  // 「跳到底部」浮标同源)则无论这次长多少都跟到底(仿 filo onContentSizeChange → scrollToEnd);
  // 上翻历史时 nearBottomRef=false,不打断。animated:false → 即时跟随、不排队动画。
  // LegendList 内置 maintainScrollAtEnd 已弃用(见 LegendList props 注释),不存在双机制叠加。
  const handleContentSize = useCallback((_width: number, height: number) => {
    messageListVisibility.viewportChanged();
    reconcileReopeningAnchor();
    markMobileMvcpSettle();
    const previous = scrollMetricsRef.current;
    scrollMetricsRef.current = { ...previous, contentHeight: height };
    // readingOlderRef:load-earlier 的 prepend 也会撑高 contentHeight,但那是顶部增长、不该贴底(review P1)。
    if (readingOlderRef.current) {
      const transaction = historyPrependTransactionRef.current;
      if (transaction) {
        if (transaction.pageCommitted) {
          scheduleHistoryAnchorRestore(transaction.generation);
        } else if (
          !isDraggingRef.current
          && !isMomentumScrollingRef.current
          && historyTouchStartYRef.current === null
        ) {
          // Native MVCP is intentionally disabled before the request starts. Keep the current row
          // pinned while an image/Markdown/live row changes height during that network window.
          restoreHistoryAnchorOnce(transaction.generation);
        }
      }
      return;
    }
    refreshReadingPositionAfterResize(previous);
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof checkTurnTopAnchor !== 'undefined' ? checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(height);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    getTailFollower().contentChanged();
    acknowledgeCompanionReadRef.current();
  }, [
    getTailFollower,
    messageListVisibility,
    reconcileReopeningAnchor,
    markMobileMvcpSettle,
    refreshReadingPositionAfterResize,
    restoreHistoryAnchorOnce,
    scheduleHistoryAnchorRestore,
  ]);

  const seekReadingBookmark = useCallback((saved: MessageReadingPosition | undefined) => {
    if (!saved?.anchor || !shouldRestoreMobileReadingPosition(
      saved, canUseReadingTail() ? readingTailRef.current : undefined,
    )) return 'ineligible';
    const anchor = saved.anchor;
    const rows = listDataRef.current;
    const key = anchor.identityKey ? (mobileMessageHistoryRowKeyByIdentity(rows, anchor.identityKey) ?? anchor.key) : anchor.key;
    const index = rows.findIndex((item) => item.key === key);
    if (index < 0) return 'waiting-for-row';
    reopeningAnchorRef.current = { anchor, expires: Date.now() + 1500, corrections: 0 };
    nearBottomRef.current = false;
    setIsAwayFromBottom(true);
    markProgrammaticScroll(false);
    void listRef.current?.scrollToIndex({ animated: false, index, viewPosition: 0, viewOffset: anchor.viewportOffset });
    reconcileReopeningAnchor();
    return 'applied';
  }, [canUseReadingTail, markProgrammaticScroll, reconcileReopeningAnchor]);

  // 首次落底：完整历史已经在列表里。校验到位即显示，native Animated 只作上限兜底。
  // 没有淡入阶段；持续 resize 或复杂 cell 占满 JS 也不能无限延长隐藏。
  useLayoutEffect(() => {
    if (initialAnchorDoneRef.current) return;
    if (!historyPositioning) return;
    if (listData.length === 0) {
      initialRevealProgress.setValue(1);
      setListRevealed(true);
      return;
    }

    initialAnchorDoneRef.current = true;
    const generation = initialRevealGenerationRef.current + 1;
    initialRevealGenerationRef.current = generation;
    initialRevealAnimationRef.current?.stop();
    initialRevealProgress.setValue(0);
    setListRevealed(false);
    const finish = () => {
      if (initialRevealGenerationRef.current === generation) setListRevealed(true);
    };

    const revealAnimation = Animated.timing(initialRevealProgress, {
      duration: MOBILE_INITIAL_REVEAL_MAX_MS,
      easing: Easing.step1,
      toValue: 1,
      useNativeDriver: true,
    });
    initialRevealAnimationRef.current = revealAnimation;
    revealAnimation.start(() => {
      if (initialRevealAnimationRef.current === revealAnimation) {
        initialRevealAnimationRef.current = null;
      }
      // Native cancellation must also release the initial visibility gate. Once
      // this handle is cleared, positioning cannot reveal the list through it,
      // and a retained list will not rerun initial positioning on reentry.
      // finish() fences callbacks from a previous history or an unmounted list.
      finish();
    });

    if (focusedItemKeyRef.current) {
      // Explicit message navigation owns the first position, even if its row is
      // still being fetched. Do not seek the tail and then jump back to history.
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    } else {
      const saved = readingPosition?.read();
      const result = seekReadingBookmark(saved);
      if (result === 'applied') return;
      if (entryBookmarkRef.current === undefined
        && (result === 'waiting-for-row' || (!saved && readingPosition?.isHydrating()))) {
        entryBookmarkRef.current = WAITING_FOR_ENTRY_BOOKMARK;
      }
      nearBottomRef.current = true;
      setIsAwayFromBottom(false);
      scrollToEndProgrammatically(false);
    }
  }, [
    historyPositioning,
    readingPosition,
    seekReadingBookmark,
    initialRevealProgress,
    listData.length,
    historyViewportKey,
    scrollToEndProgrammatically,
  ]);

  // The initial or retained list may already be positioned on cached rows.
  // Consume this activation's bookmark at the first fresh tail, not on the
  // next live update. User gestures and explicit navigation take precedence.
  useLayoutEffect(() => {
    if (!historyActive) {
      if (entryBookmarkRef.current !== WAITING_FOR_ENTRY_BOOKMARK) entryBookmarkRef.current = undefined;
      return;
    }
    if (!historyPositioning || !initialAnchorDoneRef.current) return;
    if (focusedItemKeyRef.current) {
      entryBookmarkRef.current = null;
      return;
    }
    if (entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK) {
      if (bookmarkHydrating) return;
      if (readingPositionActiveRef.current?.() === false) {
        entryBookmarkRef.current = null;
        return;
      }
      const saved = readingPosition?.read();
      if (seekReadingBookmark(saved) === 'waiting-for-row') return;
      entryBookmarkRef.current = saved ?? null;
    }
    if (entryBookmarkRef.current === undefined) entryBookmarkRef.current = readingPosition?.read() ?? null;
    if (!canUseReadingTail()) return;
    const saved = entryBookmarkRef.current;
    entryBookmarkRef.current = null;
    if (!saved || shouldRestoreMobileReadingPosition(saved, readingTailRef.current)) return;
    if (!nearBottomRef.current) scrollToBottom(false);
    else if (!saved.atEnd) readingPosition?.write({ anchor: null, atEnd: true });
  }, [historyActive, historyPositioning, bookmarkHydrating, seekReadingBookmark, canUseReadingTail, readingPosition, listData, readingTail, focusedItemKey, scrollToBottom]);

  const readingVisitRef = useRef<{ bookmark?: MessageReadingPosition; tail?: HistoryReadingTail } | null>(null);
  useLayoutEffect(() => {
    if (!historyActive || !readingPosition) return;
    const visit: NonNullable<typeof readingVisitRef.current> = {};
    readingVisitRef.current = visit;
    return () => {
      readingVisitRef.current = null;
      const saved = readingPosition.read();
      if (saved && saved === visit.bookmark && visit.tail) {
        readingPosition.write({ ...saved, readingTail: visit.tail });
      }
    };
  }, [historyActive, readingPosition]);
  useLayoutEffect(() => {
    const visit = readingVisitRef.current;
    if (!visit || !historyPositioning || !initialAnchorDoneRef.current || listData.length === 0
      || entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK || focusedItemKeyRef.current
      || !canUseReadingTail() || !readingTail) return;
    const bookmark = readingPosition?.read();
    if (!bookmark || bookmark.atEnd) return;
    visit.bookmark = bookmark;
    visit.tail = readingTail;
  });

  // 视口切换：清掉上一条对话的定位与新消息提示。
  useEffect(() => {
    lastAppliedFocusKeyRef.current = null;
    setHasNewMessages(false);
  }, [historyViewportKey]);
  // 卸载时清掉在飞的定时器/rAF(闭包引用 listRef,卸载后触发是无害 no-op,
  // 但不留悬挂句柄)。
  useEffect(() => () => {
    reopeningAnchorRef.current = null;
    anchoredTurnTopKeyRef.current = null;
    explicitBottomOverrideKeyRef.current = null;
    replyBaselineContentHeightRef.current = null;
    if (reopeningFrameRef.current !== null) cancelAnimationFrame(reopeningFrameRef.current);
    initialRevealGenerationRef.current += 1;
    readingOlderRequestGenerationRef.current += 1;
    historyPrependTransactionRef.current = null;
    tailFollowerRef.current?.reset();
    clearProgrammaticScroll();
    if (queuedLoadEarlierFlushFrameRef.current !== null) cancelAnimationFrame(queuedLoadEarlierFlushFrameRef.current);
    if (historyAnchorVerifyFrameRef.current !== null) cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
    if (scrollHistoryEvaluationTimerRef.current !== null) clearTimeout(scrollHistoryEvaluationTimerRef.current);
    initialRevealAnimationRef.current?.stop();
  }, [clearProgrammaticScroll]);

  // 顶部 chrome(如连接横幅)出现/消失 → topPadding 变 → contentContainerStyle.paddingTop 变 →
  // 所有 item 随之上下移。LegendList 的 maintainVisibleContentPosition 只跟 data / item 尺寸变化、
  // 不管容器 padding → 可见消息会跳 padding 差值(迁移前由手搓 scrollToOffset 补偿,一并删了;
  // 此处按差值补回,review P1)。跳过补偿的条件是「近底且非读历史」——此时贴底补滚
  // (handleContentSize)会随后续 contentSize 事件把列表重新拉到底,不重复补;读历史期间
  // 补滚被 readingOlderRef 挡住,即便被判近底(短会话)也必须在这里补,否则 topPadding
  // 变化两边都不处理、可见消息仍跳(review P1 L683)。
  useEffect(() => {
    if (!historyPositioning) return;
    const prev = prevTopPaddingRef.current;
    prevTopPaddingRef.current = topPadding;
    const delta = topPadding - prev;
    if (delta === 0 || (nearBottomRef.current && !readingOlderRef.current)) return;
    // The bookmark resolver already includes current top padding. A relative
    // compensation here would cancel its scrollToIndex using stale native metrics.
    if (reopeningAnchorRef.current) {
      reconcileReopeningAnchor();
      return;
    }
    if (!initialAnchorDoneRef.current || nativeScrollEventSequenceRef.current === 0) return;
    const { offsetY } = scrollMetricsRef.current;
    scrollToOffsetProgrammatically(Math.max(0, offsetY + delta), false);
  }, [historyPositioning, reconcileReopeningAnchor, scrollToOffsetProgrammatically, topPadding]);

  // 深链/搜索:滚到指定消息(LegendList scrollToIndex 自带 offscreen 处理,无需 rAF/失败兜底)。
  useEffect(() => {
    if (!focusedItemKey || !focusRunKey) {
      lastAppliedFocusKeyRef.current = null;
      return;
    }
    if (!historyPositioning) return;
    if (lastAppliedFocusKeyRef.current === focusRunKey) return;
    const index = listData.findIndex((item) => item.key === focusedItemKey);
    if (index < 0) return;
    lastAppliedFocusKeyRef.current = focusRunKey;
    reopeningAnchorRef.current = null;
    // 深链 / 搜索定位是明确的历史浏览意图。定位后落在近顶区时继续自动补页,
    // 不要求用户再拖动一次才能看到目标上方上下文。
    userScrollForOlderRef.current = true;
    lastAutoLoadEarlierKeyRef.current = null;
    nearBottomRef.current = false;
    setIsAwayFromBottom(true);
    const generation = initialRevealGenerationRef.current;
    // Initial navigation lands without an animated trip across unrelated rows.
    // Reveal on the list's positioning completion, not a fixed waiting period.
    void Promise.resolve(scrollToIndexProgrammatically(index, 0.45, listRevealed && !initialRevealAnimationRef.current)).then(() => {
      if (initialRevealGenerationRef.current === generation && lastAppliedFocusKeyRef.current === focusRunKey) {
        revealPositionedHistory();
      }
    }, () => { /* The existing bounded reveal fallback handles a failed native seek. */ });
  }, [
    historyPositioning,
    focusRunKey,
    focusedItemKey,
    listData,
    listRevealed,
    revealPositionedHistory,
    scrollToIndexProgrammatically,
  ]);

  // 新消息红点:滚离底时来新消息(尾部 append)→ 提示。贴底时由 handleContentSize 补滚
  // 自动跟随、不提示。wasNearBottom 只看 nearBottomRef(跟随态唯一真相):以前 || 距离兜底
  // 会在「意图解除后仍停在近底阈值带内」时把状态判回跟随——标志说在跟、补滚却已解除,
  // 红点被吞。ref 由 handleScroll / 意图解除 / 跳转路径维护,冷开与切会话初始为 true,
  // 无需距离兜底。
  useEffect(() => {
    const decision = evaluateMessageWindowUpdate({
      previousKeys: previousItemKeysRef.current,
      nextKeys: itemKeys,
      wasNearBottom: nearBottomRef.current,
    });
    if (decision.preserveVisibleAnchor && userScrollForOlderRef.current) {
      // Belt-and-suspenders for externally initiated prepends: preserve the reader's anchor even
      // when data arrived without passing through requestLoadEarlier in this renderer.
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    if (!focusedItemKey && decision.shouldAutoFollow && decision.autoFollowTarget === 'content-end') {
      if (typeof checkTurnTopAnchor === 'function') {
        const turnTopAction = checkTurnTopAnchor(scrollMetricsRef.current.contentHeight);
        if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
          setHasNewMessages(false);
          previousItemKeysRef.current = itemKeys;
          return;
        }
      }
      setHasNewMessages(false);
      setIsAwayFromBottom(false);
      if (initialAnchorDoneRef.current && historyPositioningRef.current && nearBottomRef.current) {
        runStickToLatestVerify();
      }
    } else if (decision.showNewMessageIndicator) {
      setHasNewMessages(true);
    }
    previousItemKeysRef.current = itemKeys;
  }, [
    checkTurnTopAnchor,
    focusedItemKey,
    itemKeys,
    runStickToLatestVerify,
    setHasNewMessages,
    setIsAwayFromBottom,
  ]);

  const handleLoadEarlierPress = useCallback(() => {
    userScrollForOlderRef.current = true;
    lastAutoLoadEarlierKeyRef.current = null;
    requestLoadEarlier();
  }, [requestLoadEarlier]);

  const renderMessageItem = useCallback(({ item }: { item: MobileMessageRenderItem }) => {
    if (__DEV__ || mobileDebugEnabled()) recordMobileMessageRenderItem();
    return (
      <RenderListItemView
        actions={actions}
        companionTurnContinuation={companionContinuationKeys.has(item.key)}
        focused={item.key === focusedItemKey}
        item={item}
      />
    );
  }, [actions, focusedItemKey, companionContinuationKeys]);
  // pending_send 的展开态不改变 listData；LegendList 会复用现有行，单靠 renderItem
  // 闭包更新不足以保证可见行重绘。把选中项显式纳入 extraData，确保轻点气泡后
  // 「取消 / 编辑 / 插话」操作行立即出现，不依赖滚动触发回收重渲染。
  const messageListExtraData = useMemo(
    () => ({
      ...buildMobileMessageListExtraData(
        pendingSend?.selectedClientId ?? null,
        shareSelectionActive === true,
      ),
      // Resource discovery can complete after history has already populated the list.
      // Update visible cells when a task is identified as a companion chat.
      companion,
      companionPluginWork,
      // Topic capabilities, busy state and reply counts can arrive without new messages.
      companionThreads,
      // Cross-row state a kept row reads through `actions`: which reply is the last for its message,
      // and the five-minute stamps. Both keep their identity until they really change.
      lastCompanionReplyKey,
      companionTimeGroups,
      companionContinuationKeys,
      contentWidth: viewportLayout.contentWidth,
    }),
    [pendingSend?.selectedClientId, shareSelectionActive, companion, companionPluginWork, companionThreads,
      lastCompanionReplyKey, companionTimeGroups, companionContinuationKeys, viewportLayout.contentWidth],
  );
  // Keep production and regular DEV screens on keyed remounts. With Fabric,
  // recycling an Android container across heterogeneous message trees can race
  // native detach/attach batches and try to mount a child that still belongs to
  // the previous row. listperf keeps the DEV-only override for explicit A/Bs.
  const recycleItems = __DEV__ ? devRecycleItems === true : false;
  // 贴底跟随时数据变化不做可见位置锚定：重连补同步会整批替换 / 丢弃尾部行，锚定会把旧的可见行
  // 钉在原屏幕位置，先露出新内容的开头（甚至列表顶部）再被贴底跟随拉回，表现为「跳一下又跳回来」。
  // 不锚定时内容变短由原生滚动范围直接截到新底部，变长由贴底跟随补滚。读历史（离开底部，或
  // 「加载更早」事务进行中——它可能由自动补齐在贴底时发起）仍靠锚定保住正在看的行。
  // readingOlderRef 在事务开始与结束时都会伴随一次重渲染（loadingEarlier / 事务收尾的 state），
  // 这里在渲染期读取它足以让 prepend 那次数据提交带上锚定。
  const anchorVisibleRowsOnDataChange = isAwayFromBottom || readingOlderRef.current;
  const listHeaderElement = useMemo(() => (
    <>
      {processLeadingSpace !== null && processLeadingSpace > 0 && <View style={{ height: processLeadingSpace }} />}
      {conversationHeader}
      {loadEarlierAction.visible ? (
        <MessageListActionButton
          accessibilityLabel={loadEarlierAction.accessibilityLabel}
          disabled={loadEarlierAction.disabled}
          onPress={handleLoadEarlierPress}
          style={styles.loadEarlierButton}
          testID="message.loadEarlierButton"
        >
          <Text style={styles.loadEarlierText}>{loadEarlierAction.label}</Text>
        </MessageListActionButton>
      ) : null}
    </>
  ), [
    conversationHeader,
    handleLoadEarlierPress,
    loadEarlierAction.accessibilityLabel,
    loadEarlierAction.disabled,
    loadEarlierAction.label,
    loadEarlierAction.visible,
    processLeadingSpace,
    styles.loadEarlierButton,
    styles.loadEarlierText,
  ]);
  const listFooterElement = useMemo(() => (
    (queueFooter || processViewport.footerHeight > 0
      ? <>{queueFooter}{processViewport.footerHeight > 0 && <View style={{ height: processViewport.footerHeight }} />}</>
      : null) ?? undefined
  ), [processViewport.footerHeight, queueFooter]);

  return (
    // chat-text-quote:Provider 恒挂载(值可为 null),避免启用态翻转时整棵消息树
    // 因 Provider 增删而重挂;value 稳定(useMemo),不触发订阅方重渲。
    <SelectionQuoteContext.Provider value={selectionQuoteContextValue}>
    <ProcessDisclosureViewport.Provider value={processViewport.inspect}>
    <RichContentContext.Provider value={richContent}>
    <MessageListVisibilityContext.Provider value={messageListVisibility}>
    <TableDocumentListContext.Provider value={tableDocuments.context}>
    <MarkdownRemoteMediaContext.Provider value={onResolveRemoteMedia}>
    <MessageListRevealContext.Provider value={revealContextValue}>
    <MessageListKeepKeyboardContext.Provider value={keepInlineKeyboard}>
    <CompanionChatContext.Provider value={companionChatContext}>
    <ChatMediaTintColor.Provider value={companion ? colors.textPrimary : undefined}>
    <View
      style={styles.messageFrame}
      onTouchStart={handleHistoryTouchStart}
      onTouchMove={handleHistoryTouchMove}
      onTouchEnd={handleHistoryTouchEnd}
      onTouchCancel={handleHistoryTouchCancel}
    >
      <View style={styles.messageList} accessibilityElementsHidden={!listRevealed}
        importantForAccessibility={listRevealed ? 'auto' : 'no-hide-descendants'}>
      <LegendList
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={inlineEditorCount > 0 ? 'none' : Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        // 与 main 一致：每个任务用完整历史重挂；首次命令式落底在 opacity 遮罩下完成。
        key={historyViewportKey}
        data={listData}
        extraData={messageListExtraData}
        getItemType={mobileMessageListItemType}
        onItemSizeChanged={reconcileReopeningAnchor}
        keyExtractor={(item) => item.key}
        renderItem={renderMessageItem}
        recycleItems={recycleItems}
        alwaysRender={tableDocuments.alwaysRender}
        viewabilityConfigCallbackPairs={Platform.OS === 'android' && !companion ? tableDocuments.viewability : undefined}
        estimatedItemSize={MOBILE_MESSAGE_ESTIMATED_ITEM_SIZE}
        drawDistance={MOBILE_MESSAGE_DRAW_DISTANCE}
        // initialScrollAtEnd / initialScrollIndex 的程序化滚动在特定
        // 内容形态下会与布局结算互相触发,形成无限 onScroll 风暴把 JS 线程打满——表现为
        // 冷开会话消息区空白、无 loading、返回键无响应,只能杀 App(2026-07 模拟器逐项
        // 二分实锤,3.3.2 / 3.3.3 均复现)。
        alignItemsAtEnd={!conversationHeader && processLeadingSpace === null}
        maintainScrollAtEnd={false}
        // iOS uses LegendList/RN's atomic data/size anchoring while reading history. Android history
        // prepends temporarily disable the whole prop because RN exposes one native switch: leaving
        // either flag on would race the app-owned key/offset correction there.
        maintainVisibleContentPosition={historyPrependNativeMvcpDisabled
          ? false
          : { data: anchorVisibleRowsOnDataChange, size: true }}
        contentContainerStyle={[
          styles.messages,
          conversationHeader || processLeadingSpace !== null ? styles.messagesWithRoot : undefined,
          { paddingBottom: bottomPadding, paddingTop: topPadding },
          viewportLayout.wideViewport && styles.messagesWide,
          viewportLayout.wideViewport && { maxWidth: viewportLayout.contentMaxWidth },
        ]}
        ListEmptyComponent={syncingWhileEmpty
          ? (
                        <SyncingMessages />
                      ) : (
                        <EmptyMessages testID={emptyTestID} copy={emptyMessage} />
                      )
                    }
        ListHeaderComponent={listHeaderElement}
        ListFooterComponent={listFooterElement}
        onLayout={handleListLayout}
        onMetricsChange={handleListMetricsChange}
        onContentSizeChange={handleContentSize}
        onScroll={handleScroll}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={handleScrollEndDrag}
        onMomentumScrollBegin={handleMomentumScrollBegin}
        onMomentumScrollEnd={handleMomentumScrollEnd}
        onStartReached={handleStartReached}
        onStartReachedThreshold={2}
        scrollEventThrottle={16}
        ref={listRef}
        style={styles.messageList}
        testID={testID ?? 'message.list'}
        viewabilityConfig={viewabilityConfigRef.current}
        onViewableItemsChanged={handleViewableItemsChanged}
        renderScrollComponent={renderScrollComponent}
      />
      {!listRevealed ? <Animated.View pointerEvents="none" accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants" testID="message.entryCover"
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface, opacity: initialRevealCoverOpacity }]} /> : null}
      </View>
      {shareSelectionActive && stickyShareClientId ? (
        // 与分享消息行同构，保持吸顶 check 和行内 check 水平对齐。
        <View
          pointerEvents="box-none"
          style={[styles.stickyShareOverlay, { top: (topOverlayHeight ?? 0) + spacing.sm }]}
          testID="message.shareStickyCheck"
        >
          <View
            pointerEvents="box-none"
            style={[styles.stickyShareControl, { marginLeft: wideContentInset + spacing.lg }]}
          >
            <ShareMessageCheckbox
              clientId={stickyShareClientId}
              disabled={shareSelectionBusy === true}
            />
          </View>
        </View>
      ) : null}
      {inlineEditorCount === 0 && (hasNewMessages || showJumpToLatest) ? (
        <MessageScrollToBottomButton hasNewMessages={hasNewMessages} onPress={handleJumpToBottom}
          style={{ position: 'absolute', bottom: floatingBottomOffset, right: scrollToBottomFabRight }}
          testID={hasNewMessages ? 'message.newMessageButton' : 'message.jumpToLatestButton'}
          dotTestID="message.newMessageDot" />
      ) : null}
      {subagentDetailTarget ? <Suspense fallback={null}><PiSubagentControlSheet
        key={`${accountGeneration}:${subagentDetailTarget.deviceId}:${subagentDetailTarget.sessionId}:${subagentDetailTarget.provider}:${subagentDetailTarget.runIdOrAlias}`}
        renderMessage={(text, id) => <MarkdownBody text={text} markdownImageCacheKey={id}
          layout={buildMessageContentLayout({ screenWidth: windowDimensions.width })} selectable />}
        target={subagentDetailTarget} visible={subagentDetailVisible} parentIsPi={parentIsPi}
        onClose={() => setSubagentDetailVisible(false)}
        onClosed={() => setSubagentDetailTarget(current => current === subagentDetailTarget ? null : current)} /></Suspense> : null}
                <>
                  {imageLightboxOpen && payload?.kind === 'media' && lightboxImages ? (
        // 图片 / 视频走 IM 级全屏查看器(手势缩放/下滑关闭/横滑翻页);其余 payload 走通用查看器。
        <ImageLightbox
          annotation={imageAnnotation}
                      key={
                        attachmentPayloads.length > 1
                          ? attachmentIndex
                          : undefined
                      }
                      images={
                        attachmentPayloads.length > 1
                          ? [
                              {
                                key: String(attachmentIndex),
                                title: payload.title,
                                url: payload.media.url,
                                payload,
                              },
                            ]
                          : lightboxImages}
          initialImageKey={initialLightboxImage?.key ?? payload.galleryImageKey}
          initialUrl={initialLightboxImage?.url ?? payload.media.url}
          onClose={closePayload}
          onReleaseRemoteMedia={onReleaseRemoteMedia}
          onResolveRemoteMedia={onResolveRemoteMedia}
          onShareImage={onShareImage}
        />
      ) : (
        <MessagePayloadModal
          imageAnnotation={imageAnnotation}
          onClose={closePayload}
          onReadTextFilePreview={onReadTextFilePreview}
          onReleaseRemoteMedia={onReleaseRemoteMedia}
          onResolveRemoteMedia={onResolveRemoteMedia}
          onShareImage={onShareImage}
          payload={historyActive ? payload : null}
        />
      )}
                </>
              </View>
    </ChatMediaTintColor.Provider>
    </CompanionChatContext.Provider>
    </MessageListKeepKeyboardContext.Provider>
    </MessageListRevealContext.Provider>
    </MarkdownRemoteMediaContext.Provider>
    </TableDocumentListContext.Provider>
    </MessageListVisibilityContext.Provider>
    </RichContentContext.Provider>
    </ProcessDisclosureViewport.Provider>
    </SelectionQuoteContext.Provider>
  );
}

const RenderItemView = memo(function RenderItemView({
  item,
  groupTimestamp,
  actions,
  focused = false,
}: {
  item: MobileMessageRenderItem | MobileWorkChildItem;
  groupTimestamp?: number;
  actions: MessageActions & { firstUserMessageClientId?: string };
  focused?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  // 「user 行渲染系统卡」形态(silent-stop 自动续跑 agentMeta.autoResume):渲染层
  // 降级为 kind='system' 再进 MessageBubble——presentation 的 isUserAligned 判定是
  // `align==='user' || kind==='user'`,保持 user kind 会右对齐成用户气泡并挂上
  // fork / rewind 等 user 操作行(对齐桌面 MessageStream 提前 return SystemCard 的
  // 语义,review P2)。只是渲染拷贝,normalize 层 kind='user' 的 turn 边界不受影响;
  // useMemo 保引用稳定,不破坏 MessageBubble 的 memo。
  const systemCardUserItem = useMemo(
    () =>
      item.type === 'message'
        && !item.message.orcaCard
        && item.message.kind === 'user'
        && item.message.systemCardType
        ? { ...item, message: { ...item.message, kind: 'system' as const } }
        : null,
    [item],
  );
  // 旧 Hook(落库正文是拼好的 Agent prompt)降级为左对齐系统卡,不挂 fork / rewind /
  // delete 等用户操作;本机 IM 落库的是用户原文(userTextContent),保持 user kind 与普通
  // 用户消息的全部操作,只在 MessageBubble 里换成左对齐的「Cindy · 来自 X」卡片。
  const hookSourceUserItem = useMemo(
    () =>
      item.type === 'message'
        && item.message.kind === 'user'
        && item.message.hookSource
        && !item.message.hookSource.userTextContent
        ? { ...item, message: { ...item.message, kind: 'system' as const, align: 'agent' as const } }
        : null,
    [item],
  );
  let node: ReactNode;
  switch (item.type) {
    case 'message':
      if (item.message.voiceCall) {
        const assistantLabel = actions.companion
          ? actions.companionQuoteActions?.names.companion || undefined
          : 'Cindy';
        node = (
          <VoiceCallHistoryCard
            record={item.message.voiceCall}
            assistantLabel={assistantLabel}
          />
        );
        break;
      }
      node = item.message.authorization
        ? (
        <AuthorizationMessageCard message={item.message} />
      ) : item.message.companion
        ? (
        <CompanionMessageCard message={item.message} deviceId={actions.remoteDeviceId ?? ''}
            renderMarkdown={(text) => (
            <CompanionCardMarkdown messageKey={item.key} text={text} actions={actions} />
          )}
        />
      ) : item.message.agentSender && item.message.orcaCard
        ? (
          <OrcaAgentMessage message={item.message} messageKey={item.key} actions={actions} />
        )
        : item.message.orcaCard
        ? (
          <>
            {item.message.sessionOrigin ? (
              <SessionOriginLabel align="agent" origin={item.message.sessionOrigin} onOpen={actions.onOpenOriginSession} />
            ) : null}
            <OrcaCollabCard card={item.message.orcaCard} screenWidth={actions.screenWidth}
              blockKey={JSON.stringify([actions.remoteDeviceId, item.key])} />
          </>
        )
        : (
        <MessageBubble item={hookSourceUserItem ?? systemCardUserItem ?? item} actions={actions} />
      );
      break;
    case 'thinking':
      node = (
        <ThinkingCard
          item={item}
          screenWidth={actions.screenWidth}
          isSessionStreaming={actions.isSessionStreaming === true}
        />
      );
      break;
    case 'tool_group':
      node = <ToolGroupCard item={item} actions={actions} />;
      break;
    case 'tool_media':
      node = <ToolMediaBlock item={item} actions={actions} />;
      break;
    case 'todo':
      node = (
        <TodoCard
          animated={item.isStreaming === true}
          item={item}
          screenWidth={actions.screenWidth}
        />
      );
      break;
    case 'agent_task':
      node = <AgentTaskCard item={item} actions={actions} screenWidth={actions.screenWidth} />;
      break;
    case 'work_group':
      node = item.teammateJournal ? (
        <TeammateProcessCard item={item} actions={actions} />
      ) : (
        <WorkGroupCard item={item} actions={actions} />
      );
      break;
    case 'subagent_group':
      node = <SubagentCard item={item} actions={actions} />;
      break;
    case 'fork_origin':
      node = <ForkOriginMarker onOpenForkOrigin={actions.onOpenForkOrigin} />;
      break;
    case 'bot_started_tasks':
      node = (
        <CompanionStartedTasks standalone
          tasks={item.tasks}
          hostDeviceId={actions.remoteDeviceId}
          onOpenSession={actions.onOpenOriginSession}
          onOpenSessionLink={actions.onOpenSessionLink}
        />
      );
      break;
    case 'pending_send':
      // 待发送气泡。actions.pendingSend 由会话页恒传;真缺失时**跳过这一项**(不渲染),
      // 而不是渲染一个点不动的气泡 —— 没有回调的气泡无法取消 / 编辑 / 重试,画出来只会
      // 让用户对着死气泡操作。渲染路径无 ErrorBoundary,这里也不抛,免得整列崩掉。
      node = actions.pendingSend
        ? (
          <PendingSendBubble
            actions={actions.pendingSend}
            item={item}
            renderReplyQuote={actions.companionQuoteActions ? (quote) => (
              <View style={styles.companionQuote}>
                <BotGroupQuote display={companionReplyQuoteDisplay(quote,
                  actions.companionQuoteActions!.getMessage(quote.clientId), actions.companionQuoteActions!.names)}
                  onPress={() => actions.companionQuoteActions!.onLocate(quote.clientId)} />
              </View>
            ) : undefined}
            onOpenImage={actions.onOpenPayload}
            screenWidth={actions.screenWidth}
            viewerDeviceId={actions.viewerDeviceId}
            renderImage={(uri, sourceUri, onError, tileHeight) => uri ? (
              <PendingAttachmentImage key={sourceUri ?? uri}
                layout={buildMessageContentLayout({ screenWidth: actions.screenWidth })}
                tileHeight={tileHeight}
                uri={uri}
                sourceUri={sourceUri ?? uri}
                onError={onError}
              />
            ) : (
              <MessageImagePlaceholder style={attachmentTileLayout(null, tileHeight).frame} />
            )}
            renderFile={(name, index) => (
              <FileChip key={`${name}:${index}`} name={name} presentationOnly
                layout={buildMessageContentLayout({ screenWidth: actions.screenWidth })} />
            )}
            renderText={(text, index, longMessage) => (
              // 排队/待发送正文仍是可读内容:待答 ask 卡锁住输入框时,用户要能长按
              // 选中并复制刚排队的话,再粘到自定义答案里。发送锁不能降级为阅读锁。
              // 长正文展开后沿用完成态同款有界保护:普通任务回退可选中的 RN Text,
              // 伙伴用有界文本分组保留部分选字,避免巨型 iOS UITextView 展开后空白。
              // longMessage 由真实气泡按整条正文实测透传,结构化 atom 与普通正文共用,
              // 避免在此按单块 token 再判一次长度(单一状态所有者)。
              <MarkdownBody key={`text:${index}`} text={text} streaming={false}
                selectable pinContentWidth={false}
                allowIosUITextView={!longMessage || actions.companion === true}
                boundTextRuns={longMessage && actions.companion === true}
                layout={buildMessageContentLayout({ screenWidth: actions.screenWidth })} />
            )}
            resolveRemoteMedia={actions.onResolveRemoteMedia}
          />
        )
        : null;
      break;
    default:
      // 穷尽性保证:给 render-item union 加新变体却漏处理 → typecheck 报错(入参 never)。运行时降级为
      // log+skip(node 保持空)而非 throw —— render 路径无 ErrorBoundary,不能让单个未知 item 崩整列。
      logUnhandledRenderItem(item);
      break;
  }
  // Only the first top-level row owns the turn's portrait. Nested details clear
  // companionAvatar, so expanding them cannot repeat it.
  const processAvatar = actions.companion && item.type === 'work_group' && !actions.companionTurnContinuation
    ? actions.companionAvatar : undefined;
  // Cards still share the reply text column without repeating the portrait.
  const alignWithReplies = !!actions.companionAvatar && actions.companion
    && ((item.type === 'message' && !!item.message.companion)
      || item.type === 'bot_started_tasks'
      || (item.type === 'work_group' && actions.companionTurnContinuation));
  const aligned = processAvatar ? (
    <View style={styles.companionAvatarRow} testID="companion.processRow">
      <View style={styles.companionProcessAvatarSlot}>{processAvatar}</View>
      <View style={[styles.companionAvatarContent, styles.companionProcessContent]}>{node}</View>
    </View>
  ) : alignWithReplies ? (
    <View style={styles.companionAvatarInset}>{node}</View>
  ) : (
    node
  );
  // Your own send eases in once, as its local bubble (both chats). Its echo keeps the same key and
  // wrapper, so it neither remounts nor replays. Companion chats also ease in a new message or
  // finished reply (M4 / M5).
  const localSendAt = item.type === 'pending_send' || item.type === 'message'
    ? localSendStartedAt(item.key) : null;
  const entering = localSendAt !== null
    ? (
      <CompanionEntering key={item.key} id={item.key} createdAt={localSendAt} kind="send">{aligned}</CompanionEntering>
    ) : item.type === 'message' && !item.message.systemCardType
    && (item.message.kind === 'assistant' || (actions.companion && item.message.kind === 'user'))
    ? (
      <CompanionEntering
        key={item.key}
        id={item.key}
        createdAt={item.message.createdAt}
        kind={item.message.kind === 'user' && !isCompanionTaskLetterOrigin(item.message) ? 'send' : 'reply'}
      >
        {aligned}
      </CompanionEntering>
    ) : (
      aligned
    );
  return (
    <View style={focused ? styles.focusedItem : undefined} testID={focused ? 'message.focusedItem' : undefined}>
      {groupTimestamp !== undefined ? (
        <CompanionTimeGroupStamp timestamp={groupTimestamp} />
      ) : null}
      {entering}
    </View>
  );
});

const RenderListItemView = memo(function RenderListItemView({
  item,
  actions,
  focused,
  companionTurnContinuation,
}: {
  item: MobileMessageRenderItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
  focused: boolean;
  companionTurnContinuation: boolean;
}) {
  const isViewable = useMessageListItemVisible(item.key);
  const heavyContentVisible = focused || isViewable;
  // 本项(含 work_group / subagent 内层)点开的 payload 都带上顶层 key 作来源:
  // 看图器按它取「同一条消息」的图集,不靠 url 反查(同一 url 会再出现在后面的消息里)。
  const openPayloadFromItem = actions.onOpenPayloadFromItem;
  const itemActions = useMemo(() => ({
    ...actions,
    companionTurnContinuation,
    ...(openPayloadFromItem ? { onOpenPayload: (next: MessagePayload) => openPayloadFromItem(next, item.key) } : {}),
  }), [actions, companionTurnContinuation, item.key, openPayloadFromItem]);
  return (
    <LegendListRowContext.Provider value>
    <MessageListItemViewableContext.Provider value={isViewable}>
    <MessageHeavyContentVisibilityContext.Provider value={heavyContentVisible}>
    <TableDocumentRow rowKey={item.key}>
      <RenderItemView actions={itemActions} focused={focused} item={item} groupTimestamp={actions.companionTimeGroups?.get(item.key)} />
    </TableDocumentRow>
    </MessageHeavyContentVisibilityContext.Provider>
    </MessageListItemViewableContext.Provider>
    </LegendListRowContext.Provider>
  );
});

/**
 * 气泡外的来源标签(任务 / 自动化 / 插件 / 设备共用):有 ID 时长按就地显示 ID(可选中复制),
 * 读屏在提示里直接读出 ID;脱敏后没有 ID 的来源保持静态展示。对齐桌面悬停给出 ID。
 * 标签挂在气泡外——气泡本身不能挂 Pressable(会干扰正文横向滚动手势)。
 */
function SourceLabelWithId({
  accessibilityLabel,
  align,
  icon,
  label,
  idText,
  onPress,
  openHint,
  testID,
}: {
  /** 读屏标签;缺省读 label。 */
  accessibilityLabel?: string;
  align: 'user' | 'agent';
  icon?: ReactNode;
  label: string;
  idText?: string;
  onPress?: () => void;
  openHint?: string;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const [idVisible, setIdVisible] = useRecyclingState(false);
  const hint = [onPress ? openHint : undefined, idText].filter(Boolean).join(' ');
  return (
    <View style={[styles.sourceLabelStack, align === 'user' ? styles.sourceLabelStackUser : null]}>
      <Pressable
        accessibilityHint={hint || undefined}
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityRole={onPress ? 'button' : 'text'}
        disabled={!onPress && !idText}
        hitSlop={8}
        onLongPress={idText ? () => setIdVisible((visible) => !visible) : undefined}
        onPress={onPress}
        style={styles.automationOriginRow}
        testID={testID}
      >
        {icon}
        <Text numberOfLines={1} style={styles.automationOriginText}>{label}</Text>
      </Pressable>
      {idVisible && idText ? (
        <Text selectable style={styles.automationOriginText} testID={`${testID}Id`}>{idText}</Text>
      ) : null}
    </View>
  );
}

function isNavigableSourceGroupId(groupId: string | undefined): boolean {
  const id = groupId?.trim();
  return Boolean(id && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\'));
}

/** 另一个任务经工具发来的消息:气泡上方的来源标签,点按跳来源任务(对齐桌面 AutomationOriginBadge)。 */
function SessionOriginLabel({
  align,
  origin,
  onOpen,
  onOpenGroup,
  sourceMeta,
}: {
  align: 'user' | 'agent';
  origin: NonNullable<NormalizedRemoteMessage['sessionOrigin']>;
  onOpen?: (sessionId: string, focusClientId?: string) => void;
  onOpenGroup?: (group: { groupId: string; messageId?: string; threadRootId?: string }) => void;
  /** 原始 agentMeta:长按 ID 与桌面悬停、排队行同源(伙伴给伙伴 ID + 任务 ID)。 */
  sourceMeta?: unknown;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const groupOrigin = origin.groupRequest ?? origin.groupThread;
  if (groupOrigin) {
    const canOpenGroup = Boolean(onOpenGroup && isNavigableSourceGroupId(groupOrigin.groupId));
    const groupIdLines = [
      t('message.renderer.sourceGroupId', { id: groupOrigin.groupId }),
      t('message.renderer.sourceMemberId', { id: groupOrigin.speakerId }),
    ].join('\n');
    return (
      <SourceLabelWithId
        align={align}
        icon={<MessageSquare color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />}
        idText={groupIdLines}
        label={sessionOriginLabel(origin)}
        onPress={canOpenGroup
          ? () => onOpenGroup!({
              groupId: groupOrigin.groupId,
              ...(groupOrigin.messageId ? { messageId: groupOrigin.messageId } : {}),
              ...(groupOrigin.threadRootId ? { threadRootId: groupOrigin.threadRootId } : {}),
            })
          : undefined}
        openHint={t('message.renderer.groupViewChat')}
        testID="message.sessionOrigin"
      />
    );
  }
  const senderSessionId = origin.senderSessionId;
  const senderMessageClientId = origin.senderMessageClientId;
  return (
    <SourceLabelWithId
      align={align}
      icon={<Send color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />}
      idText={sourceIdText(sourceMeta)
        ?? (senderSessionId ? t('message.renderer.sourceSessionId', { id: senderSessionId }) : undefined)}
      label={sessionOriginLabel(origin)}
      onPress={onOpen && senderSessionId && parseSourceSessionTarget(senderSessionId)
        ? () => {
            if (senderMessageClientId) onOpen(senderSessionId, senderMessageClientId);
            else onOpen(senderSessionId);
          }
        : undefined}
      openHint={t('message.renderer.openSessionOrigin')}
      testID="message.sessionOrigin"
    />
  );
}

/** 自动化注入的消息:气泡上方的来源标签(手机版不跳自动化页);脱敏来源没有 ID,静态展示。 */
function AutomationOriginLabel({
  align,
  origin,
}: {
  align: 'user' | 'agent';
  origin: NonNullable<NormalizedRemoteMessage['automationOrigin']>;
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const label = useMemo(() => automationOriginLabel(origin), [origin, i18nInstance.language]);
  return (
    <SourceLabelWithId
      align={align}
      icon={<Timer color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />}
      idText={origin.scheduleId ? t('message.renderer.sourceAutomationId', { id: origin.scheduleId }) : undefined}
      label={label}
      testID="message.automationOrigin"
    />
  );
}

/**
 * 手机或另一台电脑远程操作主机时发来的消息:气泡外的设备标签(样式同其它来源标签)。
 * 点按打开设备详情;长按就地显示设备 ID。
 */
function SourceDeviceLabel({
  align,
  device,
  onOpen,
}: {
  align: 'user' | 'agent';
  device: MessageSourceDevice;
  onOpen?: (deviceId: string) => void;
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const directory = useRemoteDeviceIdentity();
  const label = useMemo(
    () => sourceDeviceLabel(device, directory),
    // 文案走 i18n.t,语言进依赖。
    [device, directory, i18nInstance.language],
  );
  const Icon = device.platform === 'mobile' ? Smartphone : Monitor;
  return (
    <SourceLabelWithId
      align={align}
      icon={<Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />}
      idText={t('message.renderer.sourceDeviceId', { id: device.deviceId })}
      label={label}
      onPress={onOpen ? () => onOpen(device.deviceId) : undefined}
      openHint={t('message.renderer.openSourceDeviceHint', { id: device.deviceId })}
      testID="message.sourceDevice"
    />
  );
}

/** 插件任务派发的消息:气泡外的来源标签;与气泡内的本轮插件调用头(PluginInvocationHeader)是两回事。 */
function SourcePluginLabel({ align, plugin }: { align: 'user' | 'agent'; plugin: MessageSourcePlugin;
}) {
  const { colors } = useTheme();
  const { i18n: i18nInstance } = useTranslation();
  const label = useMemo(() => sourcePluginLabel(plugin), [plugin, i18nInstance.language]);
  return (
    <SourceLabelWithId
      align={align}
      icon={<Ghost color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />}
      idText={sourceIdText({ sourcePlugin: plugin })}
      label={label}
      testID="message.sourcePlugin"
    />
  );
}

function ForkOriginMarker({ onOpenForkOrigin }: { onOpenForkOrigin?: () => void;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.forkOriginRow} testID="message.forkOrigin">
      <View style={styles.forkOriginLine} />
      <MessageListActionButton
        accessibilityLabel={t('message.renderer.openForkOrigin')}
        onPress={onOpenForkOrigin}
        style={styles.forkOriginButton}
        testID="message.forkOriginButton"
      >
        <Split color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        <Text style={styles.forkOriginText}>{t('message.renderer.viewForkOrigin')}</Text>
      </MessageListActionButton>
      <View style={styles.forkOriginLine} />
    </View>
  );
}

function EmptyMessages({ testID, copy }: { testID?: string; copy?: string }) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <View style={styles.emptyCard} testID={testID ?? 'message.empty'}>
      <Text style={styles.emptyTitle}>{copy ?? t('message.renderer.emptyMessages')}</Text>
    </View>
  );
}

function SyncingMessages() {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View style={styles.emptyCard} testID="message.syncing">
      <ActivityIndicator color={colors.textTertiary} size="small" />
      <Text style={styles.syncingTitle}>{t('message.renderer.syncing')}</Text>
    </View>
  );
}

function MessageBubble({
  item,
  actions,
}: {
  item: MobileMessageItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
}) {
  const { colors: userBubbleColors } = useUserBubbleAppearance();
  const { user: viewer } = useAuth();
  const { selected: wallpaper } = useWallpaper();
  const styles = useMessageReadingStyles();
  const { colors, mode } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const [copyState, setCopyState] = useRecyclingState<CopyMessageStatus | 'idle' | 'copying'>('idle');
  const [actionSheetOpen, setActionSheetOpen] = useRecyclingState(false);
  const historyActive = useMessageHistoryActive();
  useEffect(() => {
    if (!historyActive) setActionSheetOpen(false);
  }, [historyActive, setActionSheetOpen]);
  // chat-text-quote:只解析持久化 quotesEncoded 明确标记的产品引用消息，避免
  // 把用户手写的 Markdown blockquote 误当产品引用。兼容 desktop 的交错
  // marker 块和 mobile 的前置引用。旧 markerless 消息保持 leading-only，
  // 避免把正文里的用户 Markdown blockquote 误当产品引用。手机版逐条渲染紧凑
  // quote chip，正文不泄露内部 marker/source 行；fork / rewind 直接携带完整
  // ComposerDocument，无损恢复 quote、pasted-text 与 Slash。orca 协同消息已走
  // orcaCard 分支,不进本路径。
  const quoteSegments = useMemo(
    () =>
      item.message.kind === 'user'
      && item.message.quotesEncoded === true
      && !item.message.systemCardType
      && item.message.body
      ? parseChatQuoteSegments(item.message.body)
      : [],
    [
      item.message.body,
      item.message.kind,
      item.message.quotesEncoded,
      item.message.systemCardType,
    ],
  );
  const messageQuotes = quoteSegments.flatMap((segment) =>
    segment.kind === 'quote' ? [segment.quote] : []
  );
  const bubbleBody = messageQuotes.length > 0
    ? joinChatQuoteTextSegments(quoteSegments)
    : item.message.errorSummaryKey ? t(item.message.errorSummaryKey) : item.message.body;
  const sentInlineTokens = useMemo(
    () =>
      item.message.kind === 'user'
      ? buildVisibleSentInlineTokens(
          item.message.body,
          quoteSegments.length > 0
            ? quoteSegments
            : item.message.body ? [{ kind: 'text' as const, text: item.message.body }] : [],
          item.message.pastedTextRanges,
          item.message.slashCommandRanges,
        )
      : [],
    [
      item.message.body,
      item.message.kind,
      item.message.pastedTextRanges,
      item.message.slashCommandRanges,
      quoteSegments,
    ],
  );
  const hasSentInlineAtoms = sentInlineTokens.some((token) => token.kind !== 'text');
  const rendersSentInlineBody = hasSentInlineAtoms;
  const displayBubbleBody = hasSentInlineAtoms
    ? sentInlineTokensDisplayText(sentInlineTokens)
    : bubbleBody;
  const draftBody = item.message.draftBody ?? item.message.body;
  const draftText = item.message.draftBody ?? bubbleBody;
  const composerDraftDocument = useMemo(
    () =>
      item.message.kind === 'user'
      ? composerDocumentFromSerializedMessage(draftBody, {
          quotesEncoded: item.message.quotesEncoded,
          agentReferences: item.message.agentReferences,
          pastedTextRanges: item.message.pastedTextRanges,
          slashCommandRanges: item.message.slashCommandRanges,
        })
      : null,
    [
      draftBody,
      item.message.agentReferences,
      item.message.kind,
      item.message.pastedTextRanges,
      item.message.quotesEncoded,
      item.message.slashCommandRanges,
    ],
  );
  const presentation = summarizeMessageBubblePresentation({
    align: item.message.align,
    attachmentCount: item.message.attachments?.length ?? 0,
    body: displayBubbleBody,
    hasSystemCard: !!item.message.systemCardType,
    isStreaming: item.message.isStreaming,
    kind: item.message.kind,
    mediaCount: item.message.media?.length ?? 0,
    secondaryBody: item.message.secondaryBody,
  });
  // IM 来源卡片(本机 IM 保留 user kind 以挂普通用户操作)与桌面一样左对齐。
  const isUser = presentation.isUserAligned && !item.message.hookSource;
  const isStreamingAssistant = item.message.kind === 'assistant' && item.message.isStreaming === true;
  const clientId = messageClientId(item);
  // 关掉结尾提示后，仍是任务结尾的临时故障：这一行历史错误卡显示「重试」。
  const showErrorRetry = item.message.role === 'error'
    && !!actions.onRetryError && !!clientId && clientId === actions.retryErrorClientId;
  const shareableMessage = isShareableMessage(item.message);
  const handleShareableMessageViewChange = useCallback((view: ViewInstance | null) => {
    actions.onShareableMessageViewChange?.(clientId, view);
  }, [actions.onShareableMessageViewChange, clientId]);
  const shareSelectionActive = actions.shareSelectionActive === true
    && shareableMessage;
  const isFirstUserMessage = item.message.kind === 'user' && clientId === actions.firstUserMessageClientId;
  const canUseCompletedActions = !isStreamingAssistant;
  // Copy / side-chat text is only reachable once the row has settled (every consumer below is
  // gated on `canUseCompletedActions` or `showCompletedActionBar`). Skip the rich-answer re-parse
  // while this row streams, and key the settled value on the message object (plus the UI language,
  // which localizes the attachment prefix) so a re-render that did not change the row does not redo it.
  const copyText = useMemo(() => {
    if (isStreamingAssistant) return '';
    const raw = buildMobileMessageCopyText(item.message);
    return item.message.kind === 'assistant' ? richAnswerText(raw) : raw;
  }, [isStreamingAssistant, item.message, i18nInstance.language]);
  // 操作行只挂在每轮收尾正文、且该行确实是一条发言(判据见
  // mobileMessageShowsActionBar):中间句不再逐条带复制/分叉/时间,系统边界卡整行
  // 不挂。分享态只保留与导出图片一致的消息内容,不显示操作图标、时间或费用。
  // 流式回复不显示操作，但保留最终操作行的占位，收尾时不把正在看的正文推走。
  const showCompletedActionBar = !shareSelectionActive && mobileMessageShowsActionBar({
    role: item.message.role,
    hasSystemCard: !!item.message.systemCardType,
    isStreamingAssistant,
    isTurnFinalAssistant: item.message.isTurnFinalAssistant === true,
    kind: item.message.kind,
  });
  const canCopy = showCompletedActionBar && copyText.trim().length > 0;
  const canSelectVisibleText = canUseCompletedActions && copyText.trim().length > 0;
  // Locale-independent (fixed yyyy-MM-dd HH:mm:ss), so the timestamp alone is the key.
  const absoluteTime = useMemo(() => formatMessageAbsoluteTime(item.message.createdAt), [item.message.createdAt]);
  const hasRelativeTime = showCompletedActionBar && !!absoluteTime;
  const costParts = showCompletedActionBar && item.message.kind === 'assistant' && item.message.turnMoney
    ? messageCostParts(item.message.turnMoney, item.message.source.agentMeta?.turnUsageDetails)
    : null;
  const turnCost = costParts
    ? [...costParts.conversation, ...costParts.additional].map(formatMessageTurnCost).join(' + ')
    : '';
  // 金额缺席时退回显示本轮 token(桌面算不出模型报价的轮次):这一格不留空。
  const turnTokens = !turnCost && showCompletedActionBar && item.message.kind === 'assistant'
    ? formatMessageTurnTokens(item.message.turnTotalTokens)
    : '';
  const canFork = !!(
    showCompletedActionBar
    && clientId
    && actions.onForkMessage
    && (item.message.kind === 'assistant' || (item.message.kind === 'user' && !isFirstUserMessage))
  );
  const batchHeadClientId = item.message.sessionOrigin
    ? item.message.source.agentMeta?.queuedBatchHeadClientId : undefined;
  const canRewind = !!(
    showCompletedActionBar
    && clientId
    && actions.onPreviewRewind
    && item.message.kind === 'user'
    && (!isFirstUserMessage || typeof batchHeadClientId === 'string')
  );
  // 对齐桌面 edit-last-message:只在最后一条用户消息开放,首条同样可编辑。
  // 任务运行中不外显、收进「…」菜单(点编辑不中断任务,发送时才中断);停下后回到操作行。
  const canEditMessage = !!(
    showCompletedActionBar
    && clientId
    && actions.onEditMessage
    && item.message.kind === 'user'
    && clientId === actions.lastUserMessageClientId
  );
  const batchEditDisabled = canEditMessage && typeof batchHeadClientId === 'string' && batchHeadClientId !== clientId;
  const editInMenu = canEditMessage && !batchEditDisabled && actions.isSessionStreaming === true;
  const canEdit = canEditMessage && !editInMenu;
  const editing = canEditMessage && !batchEditDisabled && clientId === actions.editingMessageClientId;
  // 对齐桌面:任务运行中也保留删除入口,点了由页面提示等回复结束,不让菜单项时有时无。
  const canDelete = !!(
    showCompletedActionBar
    && clientId
    && actions.onDeleteMessage
    && (item.message.kind === 'user' || item.message.kind === 'assistant')
  );
  const canCopyLink = !!(showCompletedActionBar && clientId && actions.onCopyMessageLink);
  const canAddToChat = !!(showCompletedActionBar && clientId && actions.onAddMessageToComposer);
  const canSideChat = !!(showCompletedActionBar && copyText.trim() && actions.onSideChatMessage);
  const canShare = !!(
    showCompletedActionBar
    && clientId
    && shareableMessage
    && actions.onEnterShareSelection
    && !actions.shareSelectionActive
    && !actions.busyClientId
  );
  const contentLayout = useMemo(() => buildMessageContentLayout({
    screenWidth: actions.screenWidth,
  }), [actions.screenWidth]);
  // 长消息自动收起(对齐桌面 UserMessage 的两档阈值):自动化任务注入的消息
  // (agentMeta.origin → automationOrigin)是模板化调度 prompt,用更紧的阈值
  // 并只留 3 行;手打消息 14 行阈值 / 收起留 10 行。判定以真实排版为准:粗筛
  // 命中的消息在气泡里挂隐藏测量 Text,onTextLayout 实测行数,回调到达前用
  // 纯文本估算兜底(避免先整段渲染再跳变收起)。
  const automationOrigin = item.message.kind === 'user' ? item.message.automationOrigin : undefined;
  const hookSource = item.message.hookSource;
  const collapseThreshold = automationOrigin
    ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD
    : LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD;
  const collapsedLineCount = automationOrigin
    ? AUTOMATION_USER_MESSAGE_COLLAPSED_LINES
    : LONG_USER_MESSAGE_COLLAPSED_LINES;
  // hook 来源消息在 RenderItemView 中会降级为左对齐 system kind，避免暴露
  // 本地 user 消息的 fork / rewind / delete 操作；它仍可能携带至多 20k 文本，
  // 因此必须继续复用长消息的有界测量与折叠保护。
  // 引用 / 粘贴文本 / Slash 等结构化 atom 的 displayBubbleBody 已是紧凑投影，
  // 因此可继续参与同一套长消息判定；真正收起时改用静态结构化 renderer + 整体
  // 高度裁切，既不把完整 payload 摊开，也不会因含 chip 而永久失去长消息保护。
  const collapseMeasureEnabled = (isUser || hookSource !== undefined)
    && (item.message.kind === 'user' || hookSource !== undefined)
    && !item.message.systemCardType
    && !!displayBubbleBody
    && mayExceedVisualLineThreshold(displayBubbleBody, collapseThreshold);
  // 实测行数与被测 body 绑定存储:FlatList 复用组件实例时 body 可能原地变化
  // (服务端同步补丁等),旧实测值若不随内容失效,会在下一次 onTextLayout 到达
  // 前产生"过期行数"的错误收起判定;body 不匹配时视为未测量,回落估算兜底。
  const [measuredBody, setMeasuredBody] = useRecyclingState<{
    body: string;
    lines: number;
  } | null>(null);
  const measuredBodyLines =
    measuredBody && measuredBody.body === displayBubbleBody ? measuredBody.lines : null;
  const [longMessageExpanded, setLongMessageExpanded] = useRecyclingState(false);
  // 折叠判定单向闩锁(绑定 body,FlatList 复用换消息时自动失效):测量 Text
  // 的排版宽度跟随气泡宽度,而气泡宽度又随折叠状态变化(展开态的 markdown
  // 块级内容——公式 WebView / 表格等——会把气泡撑到最大宽)。行数恰好骑在
  // 阈值边界的消息会「收起态测 N 行 → 判展开 → 展开态测 N+1 行 → 判收起」
  // 无限振荡(2026-07 数学公式块实测:14/15 行边界整屏闪动)。闩锁让「该
  // 收起」的判定只进不出:后续宽度变化跌回阈值以下不再自动展开;用户手动
  // 点「展开」走 longMessageExpanded,不受闩锁影响。
  const [collapseLatchBody, setCollapseLatchBody] = useRecyclingState<string | null>(null);
  const collapseLatched = collapseLatchBody === displayBubbleBody;
  const collapseResolved = collapseMeasureEnabled
    && resolveUserMessageCollapse(displayBubbleBody, measuredBodyLines, collapseThreshold);
  useEffect(() => {
    if (collapseResolved && !collapseLatched) setCollapseLatchBody(displayBubbleBody);
  }, [collapseResolved, collapseLatched, displayBubbleBody]);
  const shouldCollapseLongMessage = (collapseMeasureEnabled && collapseLatched) || collapseResolved;
  const longMessageCollapsed = shouldCollapseLongMessage && !longMessageExpanded;
  // label 走 i18n.t,所以语言必须进依赖:否则用户在任务页挂载期间切语言,菜单会一直
  // 停在切换前的语言,直到 capability 变化或组件重挂。
  const readAloud = useContext(ReplyReadAloudContext);
  const readAvailable = Boolean(readAloud);
  const readableText = useMemo(() => readAvailable && item.message.kind === 'assistant' && item.message.turnCompleted
    ? streamingSpeechText(copyText, true) : '', [readAvailable, item.message.kind, item.message.turnCompleted, copyText]);
  const readAction = readAloud && clientId && item.message.kind === 'assistant' && item.message.turnCompleted && !isStreamingAssistant
    && !item.message.systemCardType && !actions.intermediateProcess && readableText
    ? (readAloud.messageId === clientId ? 'stopReadAloud' : 'readAloud') : undefined;
  const messageMenu = useMemo(() => buildMobileMessageMenu({
    readAction, canSideChat,
    canAddToChat,
    canCopyLink,
    canDelete,
    canEditInMenu: editInMenu && !editing,
    canRewind,
  }), [readAction, canSideChat, canAddToChat, canCopyLink, canDelete, editInMenu, editing, canRewind, i18nInstance.language]);
  const actionBar = useMemo(() => buildMessageActionBarPresentation({
    align: isUser ? 'user' : 'agent',
    canCopy,
    canEdit,
    canFork,
    hasMoreActions: messageMenu.length > 0,
    hasTime: hasRelativeTime,
    // 金额与 token 回退占同一格,任一有值就保留该位置。
    hasTurnCost: !!turnCost || !!turnTokens,
    isStreaming: isStreamingAssistant,
  }), [canCopy, canEdit, canFork, hasRelativeTime, isStreamingAssistant, isUser, messageMenu.length, turnCost, turnTokens]);
  const isBotLetter = Boolean(actions.companion && !editing && isCompanionTaskLetterOrigin(item.message));
  const [letterExpanded, setLetterExpanded] = useRecyclingState(false);
  const threadEligible = !actions.intermediateProcess && actions.companion && actions.companionThreads && clientId && !isStreamingAssistant
    && !isBotLetter && !!companionReplyQuoteFor(item.message);
  const hasActions = !actions.intermediateProcess && (actionBar.items.length > 0 || canShare || !!threadEligible);
  const reserveActionSlot = !actions.intermediateProcess && !shareSelectionActive
    && !actions.companion
    && isStreamingAssistant
    && !item.message.systemCardType
    && !hasActions;
  const actionBusy = !!clientId && actions.busyClientId === clientId;
  const forkBusy = actionBusy && actions.busyAction === 'fork';
  const disabled = !!actions.busyClientId;
  // 伙伴与普通任务都保留正文原生长按选字；消息操作由气泡下方按钮承接。
  const companionQuote = actions.companionQuoteActions;
  const bubbleTextSelectable = canSelectVisibleText;
  const replyQuote = companionQuote && item.message.kind === 'user' ? item.message.replyQuote : undefined;
  const replyTargetId = companionQuote?.showReplyTargets && item.message.kind === 'assistant' && clientId
    ? readReplyToClientId(item.message) : null;
  const replyTargetMessage = replyTargetId ? companionQuote?.getMessage(replyTargetId) : undefined;
  const replyTarget = replyTargetId && isOwnerTypedMessage(replyTargetMessage)
    && companionQuote?.isLastReplyFor(clientId)
    ? companionReplyQuoteFor(replyTargetMessage) : null;

  useEffect(() => {
    if (copyState === 'idle' || copyState === 'copying') return;
    const timer = setTimeout(() => setCopyState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [copyState]);

  const copyOwnerRef = useRef(clientId);
  copyOwnerRef.current = clientId;
  const copyMessage = useCallback(() => {
    if (!canCopy || copyState === 'copying') return;
    playHaptic('selection');
    setCopyState('copying');
    const owner = clientId;
    void copyMessageText(copyText).then((status) => {
      if (copyOwnerRef.current === owner) setCopyState(status);
    });
  }, [canCopy, clientId, copyState, copyText, setCopyState]);
  const selectControlAction = useCallback((id: MobileMessageControlActionId) => {
    if (id === 'copy') {
      copyMessage();
      return;
    }
    if (id === 'rewind' && clientId) {
      actions.onPreviewRewind?.(clientId, {
        document: composerDraftDocument ?? composerDocumentFromSerializedMessage(draftBody),
        text: draftText,
        quotes: messageQuotes,
        ...(item.message.quotesEncoded === true ? { orderedBody: draftBody } : {}),
      });
      return;
    }
    if (id === 'edit' && clientId && !batchEditDisabled) {
      actions.onEditMessage?.(clientId, {
        document: composerDraftDocument ?? composerDocumentFromSerializedMessage(draftBody),
        text: draftText,
        quotes: messageQuotes,
        ...(item.message.quotesEncoded === true ? { orderedBody: draftBody } : {}),
        attachments: item.message.attachments ?? [],
      });
      return;
    }
    if (id === 'fork' && clientId) {
      actions.onForkMessage?.(
        clientId,
        item.message.kind === 'user'
          ? {
              document: composerDraftDocument ?? composerDocumentFromSerializedMessage(draftBody),
              text: draftText,
              quotes: messageQuotes,
              ...(item.message.quotesEncoded === true ? { orderedBody: draftBody } : {}),
            }
          : undefined,
      );
      return;
    }
    if (id === 'delete' && clientId) {
      actions.onDeleteMessage?.(clientId);
    }
  }, [
    actions,
    draftText,
    clientId,
    composerDraftDocument,
    copyMessage,
    draftBody,
    item.message.attachments,
    item.message.kind,
    item.message.quotesEncoded,
    messageQuotes,
  ]);
  const selectMenuAction = useCallback((id: MobileMessageMenuActionId) => {
    if (!clientId) return;
    if (id === 'read-aloud') return readAloud?.start(clientId);
    if (id === 'stop-read-aloud') {
      if (readAloud?.messageId === clientId) return readAloud.stop();
      return;
    }
    if (id === 'rewind') return selectControlAction('rewind');
    if (id === 'edit') return selectControlAction('edit');
    if (id === 'delete') return selectControlAction('delete');
    if (id === 'add-to-chat') return actions.onAddMessageToComposer?.(clientId);
    if (id === 'side-chat') return actions.onSideChatMessage?.(copyText);
    actions.onCopyMessageLink?.(clientId);
  }, [actions, clientId, copyText, readAloud, selectControlAction]);
  const openMessageActionMenu = useCallback(() => {
    playHaptic('selection');
    if (usesSystemActionMenu()) {
      const disabled = actionBusy
        ? new Set<MobileMessageMenuActionId>(['edit', 'rewind', 'delete'])
        : null;
      void showActionMenu({
        cancelLabel: t('session.common.cancel'),
        items: messageMenu.map((item) => ({
          destructive: item.destructive,
          disabled: disabled?.has(item.id) === true,
          key: item.id,
          label: item.label,
        })),
        userInterfaceStyle: mode,
      }).then((result) => {
        if (result.kind === 'action') selectMenuAction(result.key);
      });
      return;
    }
    setActionSheetOpen(true);
  }, [actionBusy, messageMenu, mode, selectMenuAction, t]);
  // 时间只展示发送时间；消息锚点复制移入语义明确的 More 菜单。
  const timeText = hasRelativeTime ? (
    <MessageRelativeTimeText
      accessibilityLabel={absoluteTime ? t('message.renderer.sentTime', { time: absoluteTime }) : undefined}
      createdAt={item.message.createdAt}
      key="time"
      style={styles.messageActionMeta}
    />
  ) : null;
  const costText = turnCost ? (
    <MessageUsageCost key="cost" label={turnCost} style={styles.messageActionMeta}
      accessibilityLabel={item.message.turnMoney?.kind === 'value-estimate'
        ? t('message.renderer.turnCostEstimate', { cost: turnCost })
        : t('message.renderer.turnCost', { cost: turnCost })}
      deviceId={actions.remoteDeviceId} sessionId={item.message.source.sessionId}
      clientId={item.message.source.clientId} />
  ) : turnTokens ? (
    <Text
      accessibilityLabel={t('message.renderer.turnTokens', { tokens: turnTokens })}
      key="cost"
      style={styles.messageActionMeta}
      testID="message.turnTokensText"
    >
      {turnTokens}
    </Text>
  ) : null;
  // 附件条对齐桌面版:渲染在气泡外、文字气泡上方(用户消息右对齐,伙伴回信左对齐);
  // 纯图片消息(无正文)不再渲染空气泡背景。
  const attachmentStripNode = item.message.attachments?.length ? (
    <AttachmentStrip
      imageRow={item.message.role === 'user'}
      align={isUser && !isBotLetter ? 'right' : 'left'}
      attachments={item.message.attachments}
      messageKey={item.message.key}
      clientId={item.message.source.clientId ?? item.message.source.id}
      getImagePreview={actions.getSentImagePreview}
      layout={contentLayout}
      onOpen={actions.onOpenPayload}
      onResolveRemoteMedia={actions.onResolveRemoteMedia}
    />
  ) : null;
  const hasBubbleContent = !!(
    hookSource || item.message.systemCardType || displayBubbleBody || item.message.secondaryBody ||
    (item.message.kind === 'ask_user' && item.message.askUserCard) ||
    // A quote or reply target alone still needs the bubble, e.g. an attachment-only reply.
    (companionQuote && (replyQuote || replyTarget))
  );
  const bubbleShown = item.message.role !== 'error'
    && (hasBubbleContent || (!attachmentStripNode && messageQuotes.length === 0));
  const ownBubbleColors = isUser && !item.message.systemCardType && userBubbleColors
    && isOwnUserBubble(item.message, { accountId: viewer?.id, remoteDeviceId: actions.remoteDeviceId })
    ? userBubbleColors : undefined;
  const tableFallbackBackground = ownBubbleColors?.background
    ?? (isUser || hookSource ? colors.surfaceElevated : colors.surface);
  // 气泡是纯 View,不承接任何手势:文本选择走正文原生 Text selectable(长按文字就地选择复制),
  // 气泡上不能挂 Pressable——它会参与触摸协商,干扰正文里表格/代码块横向 ScrollView 的拖动。
  const bubble = (
    <View
      style={[
        styles.bubble,
        presentation.density === 'compact' && styles.bubbleCompact,
        presentation.density === 'rich' && styles.bubbleRich,
        isUser ? styles.userBubble : styles.agentBubble,
        actions.companion && !isUser && !item.message.systemCardType && styles.companionAnswer,
        !isUser && !item.message.systemCardType && wallpaper !== 'none' && { backgroundColor: 'transparent' },
        actions.companionTurnContinuation && !isUser && item.message.kind === 'assistant' && styles.companionContinuedAnswer,
        actions.intermediateProcess && { paddingVertical: 0 },
        hookSource && styles.hookSourceBubble,
        (isUser || hookSource) && wallpaper !== 'none' && !item.message.systemCardType && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode) },
        ownBubbleColors && { backgroundColor: ownBubbleColors.background, borderColor: ownBubbleColors.border },
      ]}
      testID={isUser ? 'message.userBubble' : 'message.agentBubble'}
    >
      {hookSource ? (
        <View style={styles.hookSourceHeader} testID="message.hookSource">
          {hookSource.im === 'telegram'
            ? (
            <Send color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          ) : (
            <MessageSquare color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          )}
          <Text numberOfLines={1} style={styles.hookSourceTitle}>
            {imSourceHeaderTitle(hookSource.im)}
          </Text>
          {hookSource.channelName ? (
            <Text numberOfLines={1} style={styles.hookSourceChannel}>
              {hookSource.channelName}
            </Text>
          ) : null}
        </View>
      ) : null}
      {replyQuote && companionQuote ? (
        <View style={styles.companionQuote}>
          <BotGroupQuote display={companionReplyQuoteDisplay(replyQuote, companionQuote.getMessage(replyQuote.clientId), companionQuote.names)}
            onPress={() => companionQuote.onLocate(replyQuote.clientId)} />
        </View>
      ) : replyTarget && replyTargetId && companionQuote ? (
        <View style={styles.companionQuote} testID="message.replyTarget">
          <BotGroupQuote display={companionReplyQuoteDisplay(replyTarget, replyTargetMessage, companionQuote.names)}
            onPress={() => companionQuote.onLocate(replyTargetId)} />
        </View>
      ) : null}
      {item.message.systemCardType === 'mcp-app' ? (
        <ViewabilityGatedMcpAppCard deviceId={actions.remoteDeviceId} sessionId={item.message.source.sessionId}
          clientId={item.message.source.clientId} title={String(item.message.systemCardData?.title ?? '')}
          plugin={item.message.systemCardData?.plugin} customMcp={item.message.systemCardData?.customMcp} initialHeight={item.message.systemCardData?.initialHeight}
          fallbackText={String(item.message.systemCardData?.fallbackText ?? '')} />
      ) : item.message.systemCardType ? (
        <MobileSystemCard
          autoResumeInFlight={isMobileAutoResumeRowInFlight({
            isContinuationTurnOwner: clientId === actions.continuationTurnClientId,
            makerTurnRunning: actions.makerTurnRunning === true,
            isLastUserInput: clientId === actions.lastUserInputClientId,
            projectionCapability:
              actions.continuationInFlightProjectionCapability ?? 'unknown',
          })}
          data={item.message.systemCardData}
          type={item.message.systemCardType}
        />
      ) : item.message.kind === 'ask_user' && item.message.askUserCard ? (
        <AskUserHistoryCard
          classification={item.message.askUserCard.classification}
          followUpEntry={
            item.message.askUserCard.requestId
              ? actions.askUserFollowUpIndex?.get(item.message.askUserCard.requestId) ?? null
              : null
          }
          onFollowUp={actions.onFollowUpAskUser}
          onJumpToMessage={actions.onJumpToMessage}
          requestId={item.message.askUserCard.requestId}
          sourceContextTarget={
            actions.askUserContextMessages
              ? findAskQuestionContextTarget(actions.askUserContextMessages, {
                  messageClientId: item.message.source.clientId,
                  persistId: item.message.source.id,
                  requestId: item.message.askUserCard.requestId,
                  questions: item.message.askUserCard.classification.items.map((entry) => entry.question),
                  isPending: false,
                })
              : null
          }
        />
      ) : displayBubbleBody ? (
        longMessageCollapsed ? (
          rendersSentInlineBody ? (
            <SentInlineAtomBody
              interactiveAtoms={false}
              maxVisibleLines={collapsedLineCount}
              numberOfLines={collapsedLineCount}
              selectable={bubbleTextSelectable}
              testID="message.collapsedSentInlineAtoms"
              textStyle={styles.messageText}
              tokens={sentInlineTokens}
            />
          ) : (
            // 普通长消息收起态降级为纯文本(对齐桌面:被裁切的富文本节点不该
            // 保留交互),展开后恢复 MarkdownBody。文本选择走与正文同款的
            // MarkdownSelectableText(iOS UITextView 原生支持 numberOfLines)。
            <MarkdownSelectableText
              numberOfLines={collapsedLineCount}
              selectable={bubbleTextSelectable}
              style={styles.messageText}
              testID="message.collapsedBody"
            >
              {displayBubbleBody}
            </MarkdownSelectableText>
          )
        ) : rendersSentInlineBody ? (
          <SentInlineAtomBody
            onOpenPayload={actions.onOpenPayload}
            renderText={(text, index) => (
              <View key={`text:${index}`} style={styles.sentInlineTextChunk}>
                <MarkdownBody
                  androidTableSelection={actions.companion !== true && !shareSelectionActive}
                  tableFallbackBackground={tableFallbackBackground}
                  richStateKey={`${item.message.source.clientId ?? item.message.key}:text:${index}`}
                  codeCopyEnabled={!shareSelectionActive}
                  layout={contentLayout}
                  markdownImageCacheKey={item.message.key}
                  onOpenPayload={actions.onOpenPayload}
                  onOpenSessionLink={actions.onOpenSessionLink}
                  pinContentWidth={!isUser}
                  selectable={bubbleTextSelectable}
                  streaming={false}
                  text={text}
                />
              </View>
            )}
            tokens={sentInlineTokens}
          />
        ) : (
          <MarkdownBody
            androidTableSelection={actions.companion !== true && !shareSelectionActive}
            tableFallbackBackground={tableFallbackBackground}
            codeCopyEnabled={!shareSelectionActive}
            renderRichAnswers={item.message.kind === 'assistant'}
            richStateKey={item.message.source.clientId ?? item.message.key}
            allowIosUITextView={!shouldCollapseLongMessage || actions.companion === true}
            boundTextRuns={shouldCollapseLongMessage && actions.companion === true}
            markdownImageCacheKey={item.message.key}
            layout={contentLayout}
            onOpenPayload={actions.onOpenPayload}
            onOpenSessionLink={actions.onOpenSessionLink}
            pinContentWidth={!isUser}
            selectable={bubbleTextSelectable}
            streaming={isStreamingAssistant}
            text={bubbleBody}
          />
        )
      ) : null}
      {collapseMeasureEnabled ? (
        // 收起判定的测量节点:与正文同宽(left/right = 气泡 padding)同字号的
        // 纯文本,absolute 不占布局、opacity 0 不可见、pointerEvents none 不挡
        // 触摸。这里只需知道行数是否越过阈值,因此最多排到 threshold + 1 行:
        // 不让不可见节点为超长消息完整排版,避免 iOS 产生额外的超高原生
        // 文本布局,Android 也不用承担无意义的完整排版开销。伙伴展开态复用有界
        // 文本分组保留部分选字，普通任务继续使用 RN Text fallback。
        // 无障碍两端都要屏蔽:accessibilityElementsHidden 管 iOS VoiceOver
        // (opacity 0 不会让 VoiceOver 跳过,漏了会把正文重复朗读一遍),
        // importantForAccessibility 管 Android TalkBack。
        <View
          accessibilityElementsHidden
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={styles.collapseMeasureWrap}
        >
          <Text
            numberOfLines={collapseThreshold + 1}
            onTextLayout={(e) => setMeasuredBody({
              body: displayBubbleBody,
              lines: e.nativeEvent.lines.length,
            })}
            style={styles.messageText}
          >
            {displayBubbleBody}
          </Text>
        </View>
      ) : null}
      {shouldCollapseLongMessage ? (
        // 展开/收起入口用 Text onPress(与操作条 timeText 同款):气泡内禁挂
        // Pressable(参与触摸协商,干扰正文横向 ScrollView 手势,见
        // messageSelectionDesktopFirst 契约),Text onPress 只在自身文字区响应。
        <Text
          accessibilityLabel={longMessageExpanded ? t('message.renderer.collapseMessage') : t('message.renderer.expandMessage')}
          accessibilityRole="button"
          onPress={() => setLongMessageExpanded((expanded) => !expanded)}
          style={styles.collapseToggleText}
          suppressHighlighting
          testID="message.collapseToggle"
        >
          {longMessageExpanded ? t('message.renderer.collapse') : t('message.renderer.expand')}
        </Text>
      ) : null}
      {item.message.secondaryBody ? (
        <MarkdownSelectableText selectable={bubbleTextSelectable} style={styles.detailText}>
          {item.message.secondaryBody}
        </MarkdownSelectableText>
      ) : null}
    </View>
  );

  const dispatchRoute = item.message.kind === 'user' ? readMessageDispatchRoute(item.message.source.agentMeta) : undefined;
  const companionActionsNode = hasActions && actions.companion ? (
    <CompanionMessageActions user={isUser && !isBotLetter} copied={copyState === 'copied'} copying={copyState === 'copying'} disabled={disabled}
      onCopy={canCopy ? copyMessage : undefined}
      actions={[
        ...(threadEligible ? [{ id: 'thread', title: t(actions.companionThreads?.threads.has(clientId) ? 'groupChat.thread.open' : 'groupChat.thread.create'), image: 'bubble.left.and.bubble.right', disabled: actions.companionThreads?.busy }] : []),
        ...(canCopy ? [{ id: 'copy', title: copyActionLabel(copyState), image: 'doc.on.doc', disabled: copyState === 'copying' }] : []),
        ...(canShare ? [{ id: 'share', title: t('session.shareImage.shareMessage'), image: 'square.and.arrow.up' }] : []),
        // Desktop's teammate action bar omits fork and per-turn cost/tokens: the Bot owns its one timeline.
        ...messageMenu.map((item) => ({ id: item.id, title: item.label, image: item.image, destructive: item.destructive, disabled: actionBusy })),
        ...(absoluteTime ? [{ id: 'time', title: absoluteTime.slice(0, 16), disabled: true }] : []),
      ]}
      onAction={(id) => {
        // Reply quotes what can be quoted; other rows (errors, system cards) keep inserting their link.
        const quote = id === 'add-to-chat' && companionQuote ? companionReplyQuoteFor(item.message) : null;
        if (id === 'thread') actions.companionThreads?.open(item.message);
        else if (quote) companionQuote?.onQuote(quote);
        else if (id === 'copy') selectControlAction(id);
        else if (id === 'share') actions.onEnterShareSelection?.(clientId);
        else if (messageMenu.some((item) => item.id === id)) selectMenuAction(id as MobileMessageMenuActionId);
      }} />
  ) : null;

  const messageNode = isBotLetter ? (
    <View
      ref={shareableMessage ? handleShareableMessageViewChange : undefined}
      style={[
        styles.messageItem,
        styles.agentMessageItem,
        actions.companionAvatar ? styles.companionAvatarInset : null,
      ]}
      testID="companion.taskLetterRow"
    >
      <CompanionTaskLetterPill
        senderSessionId={item.message.sessionOrigin?.senderSessionId}
        senderTitle={item.message.sessionOrigin?.senderBotName ?? item.message.sessionOrigin?.senderSessionTitle ?? null}
        hostDeviceId={actions.remoteDeviceId}
        preview={letterExpanded ? '' : displayBubbleBody.trimStart().split('\n', 1)[0]!.trimEnd()}
        expanded={letterExpanded}
        onToggle={() => setLetterExpanded((value) => !value)}
      />
      {letterExpanded ? (
        <View style={styles.companionLetterExpanded} testID="companion.taskLetterBody">
          {displayBubbleBody ? (
            <CompanionTaskLetterText text={displayBubbleBody} selectable={bubbleTextSelectable} style={styles.companionLetterBody} />
          ) : null}
          <CompanionTaskLetterOpen
            senderSessionId={item.message.sessionOrigin?.senderSessionId}
            senderMessageClientId={item.message.sessionOrigin?.senderMessageClientId}
            onOpenSession={actions.onOpenOriginSession}
          />
        </View>
      ) : null}
      {attachmentStripNode}
      {letterExpanded ? companionActionsNode : null}
      <MessageActionSheet
        disabledActions={actionBusy ? ['edit', 'rewind', 'delete'] : undefined}
        items={messageMenu}
        onAction={selectMenuAction}
        onClose={() => setActionSheetOpen(false)}
        visible={historyActive && actionSheetOpen}
      />
    </View>
  ) : (
    <View
      ref={shareableMessage ? handleShareableMessageViewChange : undefined}
      style={[
        styles.messageItem,
        isUser ? styles.userMessageItem : styles.agentMessageItem,
      ]}
    >
      {item.message.kind === 'user' && item.message.sharedAuthorName ? (
        // 共享任务成员发的消息:作者名放在气泡上方(对齐桌面 UserMessage),不进气泡;
        // 与其它来源标签一样长按显示成员 ID。
        <SourceLabelWithId
          align={isUser ? 'user' : 'agent'}
          accessibilityLabel={t('message.renderer.sharedAuthor', { name: item.message.sharedAuthorName })}
          idText={item.message.sharedAuthorMemberId
            ? t('message.renderer.sourceMemberId', { id: item.message.sharedAuthorMemberId })
            : undefined}
          label={item.message.sharedAuthorName}
          testID="message.sharedAuthor"
        />
      ) : null}
      {item.message.kind === 'assistant' && item.message.sourceGroup ? (
        <SourceLabelWithId
          align="agent"
          label={item.message.sourceGroup.name
            ? t('message.renderer.groupSentNamed', { name: item.message.sourceGroup.name })
            : t('message.renderer.groupSent')}
          idText={t('message.renderer.sourceGroupId', { id: item.message.sourceGroup.groupId })}
          onPress={actions.onOpenSourceGroup && isNavigableSourceGroupId(item.message.sourceGroup.groupId)
            ? () => actions.onOpenSourceGroup!({
                groupId: item.message.sourceGroup!.groupId,
                ...(item.message.sourceGroup!.messageId ? { messageId: item.message.sourceGroup!.messageId } : {}),
                ...(item.message.sourceGroup!.threadRootId ? { threadRootId: item.message.sourceGroup!.threadRootId } : {}),
              })
            : undefined}
          openHint={t('message.renderer.groupViewChat')}
          testID="message.groupSource"
        />
      ) : null}
      {automationOrigin ? (
        // 自动化任务注入的消息:气泡上方渲来源标签(对齐桌面;手机版暂不做
        // 点击跳转自动化页)。共享任务访客的脱敏来源没有名字与 ID,显示通用文案。
        <AutomationOriginLabel align={isUser ? 'user' : 'agent'} origin={automationOrigin} />
      ) : null}
      {/* 插件优先(与 messageSourceSenderFromMeta 同序):同时带来源任务 origin 时只显示插件。 */}
      {item.message.kind === 'user' && item.message.sessionOrigin && !item.message.sourcePlugin ? (
        <SessionOriginLabel
          align={isUser ? 'user' : 'agent'}
          origin={item.message.sessionOrigin}
          onOpen={actions.onOpenOriginSession}
          onOpenGroup={actions.onOpenSourceGroup}
          sourceMeta={item.message.source.agentMeta}
        />
      ) : null}
      {item.message.kind === 'user' && item.message.sourcePlugin ? (
        <SourcePluginLabel align={isUser ? 'user' : 'agent'} plugin={item.message.sourcePlugin} />
      ) : null}
      {item.message.kind === 'user'
        && shouldShowSourceDevice(item.message.sourceDevice, actions.viewerDeviceId) ? (
        <SourceDeviceLabel
          align={isUser ? 'user' : 'agent'}
          device={item.message.sourceDevice}
          onOpen={actions.onOpenSourceDevice}
        />
      ) : null}
      {attachmentStripNode}
      {dispatchRoute && messageDispatchRouteMismatch(dispatchRoute) && dispatchRoute.selected ? (
        <ErrorNotice message={t('session.screen.modelSwitchPreparation.usingPrevious', {
          actual: messageDispatchRouteLabel(
            dispatchRoute,
            t('models.pluginEngines.genericName'),
            t('models.pluginEngines.defaultModel'),
          ),
          target: messageDispatchRouteLabel(
            dispatchRoute.selected,
            t('models.pluginEngines.genericName'),
            t('models.pluginEngines.defaultModel'),
          ),
        })}>
          {dispatchRoute.switchError ? <AgentErrorDetails message={dispatchRoute.switchError} /> : null}
        </ErrorNotice>
      ) : null}
      {item.message.failedSamplingAttempt ? <FailedSamplingNotice /> : null}
      {item.message.role === 'error' ? (
        <ErrorNotice message={showErrorRetry && item.message.rawError
          ? localizeAgentError(item.message.errorReason, null, item.message.rawError, undefined, undefined, {
              providerId: item.message.errorProviderId,
              retry: true,
            }) ?? displayBubbleBody
          : displayBubbleBody}>
          {item.message.rawError ? (() => {
            const explain = resolveMobileErrorExplain(
              {
                message: item.message.rawError,
                reason: item.message.errorReason,
                providerId: item.message.errorProviderId,
              },
              t,
            );
            return (
              <AgentErrorDetails
                key={item.message.key}
                message={item.message.rawError}
                actions={showErrorRetry ? (
                  <ErrorNoticeAction
                    primary
                    disabled={actions.retryErrorBusy}
                    busy={actions.retryErrorBusy}
                    label={t('session.tail.retry')}
                    onPress={() => actions.onRetryError?.()}
                    testID="message.errorRetry"
                  />
                ) : undefined}
                explainButton={explain ? <NoticeExplainButton content={explain} /> : undefined}
                onDiagnose={actions.onDiagnoseError ? () => actions.onDiagnoseError!({
                  message: displayBubbleBody, details: item.message.rawError!,
                }) : undefined}
              />
            );
          })() : null}
        </ErrorNotice>
      ) : bubbleShown ? (
        bubble
      ) : null}
      {item.message.kind === 'assistant' && item.message.botStartedTasks?.length ? (
        <CompanionStartedTasks
          tasks={item.message.botStartedTasks}
          hostDeviceId={actions.remoteDeviceId}
          onOpenSession={actions.onOpenOriginSession}
          onOpenSessionLink={actions.onOpenSessionLink}
        />
      ) : null}
      {threadEligible && actions.companionThreads ? (
        <View style={styles.companionThreadSummary}>
        <CompanionThreadSummary message={item.message} topics={actions.companionThreads} />
      </View>
      ) : null}
      {actions.companion && item.message.kind === 'assistant' && item.message.body.trim() ? (
        <CompanionLearningFooter receipts={item.message.source.agentMeta?.botLearning}
          onOpenSettings={actions.onOpenCompanionSettings} />
      ) : null}
      {actions.companion && item.message.kind === 'assistant' && item.message.turnCompleted === true
        && item.message.body.trim() ? readBotTaskResults(item.message.source.agentMeta?.botTaskResults).map(
            (meta) => (
          <CompanionTaskResultCard key={botTaskResultKey(meta)} meta={meta} attached
            deviceId={actions.remoteDeviceId ?? ''} parentSessionId={item.message.source.sessionId}
            renderMarkdown={(text) => (
                  <CompanionCardMarkdown messageKey={`${item.key}:${botTaskResultKey(meta)}`} text={text} actions={actions} />
                )} />
        )) : null}
      {item.message.kind === 'assistant' && item.message.modelMismatch ? (
        <ModelMismatchNotice mismatch={item.message.modelMismatch} />
      ) : null}
      {batchEditDisabled && !actions.intermediateProcess ? (
        <Text style={styles.batchEditHint}>{t('message.renderer.editQueuedBatchFollower')}</Text>
      ) : null}
      {item.historyConfirmation && actions.pendingSend ? (
        <OutboxHistoryConfirmationRow clientId={clientId} requested={item.historyConfirmation === 'requested'}
          onConfirm={actions.pendingSend.onRetryOutbox} onRemove={actions.pendingSend.onRemoveOutbox} />
      ) : companionActionsNode ? (
        companionActionsNode
      ) : hasActions || reserveActionSlot ? (
        <View
          style={[
            styles.messageActionBar,
            reserveActionSlot && styles.messageActionSlot,
            actionBar.align === 'right' ? styles.userMessageActionBar : styles.agentMessageActionBar,
          ]}
          testID={hasActions ? 'message.actionBar' : 'message.actionSlot'}
        >
          {hasActions ? actionBar.items.map((id) => {
            if (id === 'time') return timeText;
            if (id === 'cost') return costText;
            if (id === 'more') {
              return (
                <NativePullDownMenu
                  disabled={disabled && !forkBusy}
                  actions={messageMenu.map((item) => ({
                    image: item.image,
                    destructive: item.destructive,
                    disabled: actionBusy && (item.id === 'edit' || item.id === 'rewind' || item.id === 'delete'),
                    id: item.id,
                    title: item.label,
                  }))}
                  key="more"
                  onAction={(actionId) => selectMenuAction(actionId as MobileMessageMenuActionId)}
                >
                  <MessageMoreButton
                    buttonSize={actionBar.buttonSize}
                    // Fork has its own visible busy state. Keep More available
                    // only while that direct action is running; rewind/delete
                    // still block the menu while their requests are in flight.
                    disabled={disabled && !forkBusy}
                    iconSize={actionBar.iconSize}
                    onPress={usesNativePullDownMenu() ? () => undefined : openMessageActionMenu}
                  />
                </NativePullDownMenu>
              );
            }
            if (isMessageControlActionId(id)) {
              return (
                <Fragment key={id}>
                  <MessageControlButton
                    buttonSize={actionBar.buttonSize}
                    busy={id === 'fork' && forkBusy}
                    copyState={copyState}
                    disabled={disabled || actionBusy || (id === 'copy' && copyState === 'copying') || (id === 'edit' && (editing || batchEditDisabled))}
                    id={id}
                    iconSize={actionBar.iconSize}
                    onPress={() => selectControlAction(id)}
                  />
                  {id === 'copy' && canShare ? (
                    <MessageShareButton
                      buttonSize={actionBar.buttonSize}
                      iconSize={actionBar.iconSize}
                      onPress={() => actions.onEnterShareSelection?.(clientId)}
                    />
                  ) : null}
                </Fragment>
              );
            }
            return null;
          }) : null}
          {hasActions && canShare && !actionBar.items.includes('copy') ? (
            <MessageShareButton
              buttonSize={actionBar.buttonSize}
              iconSize={actionBar.iconSize}
              onPress={() => actions.onEnterShareSelection?.(clientId)}
            />
          ) : null}
        </View>
      ) : null}
      <MessageActionSheet
        disabledActions={actionBusy ? ['edit', 'rewind', 'delete'] : undefined}
        items={messageMenu}
        onAction={selectMenuAction}
        onClose={() => setActionSheetOpen(false)}
        visible={historyActive && actionSheetOpen}
      />
    </View>
  );

  // Desktop withAssistantAvatar: a teammate's reply hangs from its portrait (IM shape).
  const companionAvatar = actions.companion && !isUser && item.message.kind === 'assistant'
    && !item.message.systemCardType ? actions.companionAvatar : undefined;
  const rowNode = companionAvatar ? (
    <View style={[styles.companionAvatarRow, actions.companionTurnContinuation && styles.companionContinuedRow]} testID="companion.replyRow">
      <View style={styles.companionAvatarSlot}>
        {actions.companionTurnContinuation ? <View style={styles.companionAvatarPlaceholder} /> : companionAvatar}
      </View>
      <View style={styles.companionAvatarContent}>{messageNode}</View>
    </View>
  ) : (
    messageNode
  );
  if (!shareSelectionActive) return rowNode;
  return (
    <ShareMessageCheckbox
      clientId={clientId}
      disabled={actions.shareSelectionBusy === true}
      fill
    >
      <View style={styles.shareSelectionContent}>
        {rowNode}
      </View>
    </ShareMessageCheckbox>
  );
}

/** Centered five-minute stamp above the first visible message of a teammate time group. */
function CompanionTimeGroupStamp({ timestamp }: { timestamp: number }) {
  const { i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <Text style={styles.companionTimeGroup} testID="companion.timeGroup">
      {formatBotMessageGroupTime(timestamp, i18n.language)}
    </Text>
  );
}

function copyActionLabel(state: CopyMessageStatus | 'idle' | 'copying'): string {
  if (state === 'copying') return i18n.t('message.renderer.copyStateCopying');
  if (state === 'copied') return i18n.t('message.renderer.copyStateCopied');
  if (state === 'failed') return i18n.t('message.renderer.copyStateFailed');
  return i18n.t('message.renderer.copyStateCopy');
}

/**
 * 流式思考的实时时长：界面只显示到秒，active 时每秒刷新一次自 sinceIso 起的耗时；
 * 非 active 或时间戳无效时返回 null(标题回退静态文案)。
 */
function useLiveElapsedMs(active: boolean, sinceIso: string | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  if (!active || !sinceIso) return null;
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return null;
  return Math.max(0, now - since);
}

/** Lightweight shared reasoning markup (`**strong**` and code spans only). */
function ThinkingInlineText({ content }: { content: string }) {
  const styles = useThemedStyles(makeStyles);
  const tokens = useMemo(() => tokenizeThinkingText(content), [content]);
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === 'strong') {
          return (
            <Text key={`strong-${index}`} style={styles.thinkingStrong}>{token.value}</Text>
          );
        }
        if (token.kind === 'code') {
          return (
            <Text key={`code-${index}`} style={styles.thinkingCode}>{token.value}</Text>
          );
        }
        return token.value;
      })}
    </>
  );
}

function ThinkingCard({
  item,
  isSessionStreaming = false,
  screenWidth,
}: {
  item: MobileThinkingItem;
  isSessionStreaming?: boolean;
  screenWidth?: number;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const layout = useMemo(() => buildMessageHierarchyLayout({
    screenWidth,
    summaryCount: 0,
  }), [screenWidth]);
  // 运行中判定要求消息自身仍在流式(isStreaming),避免历史被中断的思考
  // (durationMs 永久缺失)在会话再次流式时误转实时计时。
  const running = !item.redacted
    && item.durationMs === undefined
    && isSessionStreaming
    && item.message.isStreaming === true;
  const elapsedMs = useLiveElapsedMs(running, item.message.createdAt);
  const title = item.redacted
    ? t('message.renderer.thinkingHidden')
    : item.durationMs !== undefined
      ? t('message.renderer.thinkingDone', { duration: formatLocalizedDuration(item.durationMs) })
      : elapsedMs !== null
        ? t('message.renderer.thinkingActive', { elapsed: formatLocalizedDuration(elapsedMs) })
        : t('message.renderer.thinkingProcess');
  return (
    <FoldablePanel
      blockId={item.key}
      title={title}
      layout={layout}
      variant="plain"
    >
      <Rail layout={layout}>
        <Text style={[styles.detailText, styles.italicText]}>
          {item.redacted
            ? (
            t('message.renderer.thinkingEmpty')
          ) : (
            <ThinkingInlineText content={item.message.body || t('message.renderer.thinkingNoContent')} />
          )}
        </Text>
      </Rail>
    </FoldablePanel>
  );
}

function ToolGroupCard({
  item,
  actions,
}: {
  item: MobileToolGroupItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
}) {
  const { colors } = useTheme();
  const { i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const rowOptions = useMemo(
    () => ({
      isSessionStreaming: actions.isSessionStreaming === true,
      wording: mobileToolRowWording,
      localizer: mobilePresentationLocalizer,
    }),
    [actions.isSessionStreaming, i18n.language],
  );
  const presentation = summarizeToolGroupPresentation(item, rowOptions);
  const header = presentation.header;
  const toolRows = useMemo(() => item.tools.map((tool) => ({
    key: tool.key,
    presentation: summarizeToolRowPresentation(tool, rowOptions),
    tool,
  })), [item.tools, rowOptions]);
  const layout = useMemo(() => buildMessageHierarchyLayout({
    screenWidth: actions.screenWidth,
    summaryCount: header.summaryCount,
  }), [actions.screenWidth, header.summaryCount]);
  const contentLayout = useMemo(() => buildMessageContentLayout({
    screenWidth: actions.screenWidth,
  }), [actions.screenWidth]);
  return (
    <FoldablePanel
      blockId={item.key}
      chevronPosition={header.chevronPosition}
      chevronSize={header.chevronSize}
      title={header.title}
      subtitle={header.subtitle ?? undefined}
      leadingIcon={presentation.hasRunning
        ? (
          <CompactActivityIndicator color={colors.textTertiary} size={header.iconSize} />
        ) : (
          <Bot color={colors.textTertiary} size={header.iconSize} strokeWidth={iconStroke.regular} />
        )
      }
      layout={layout}
      testID="message.toolGroupToggle"
      variant={header.variant}
    >
      <Rail layout={layout}>
        <View style={styles.workActivityStack}>
          {toolRows.map(({ key, presentation: row, tool }) => (
            <ToolActionRow
              key={key}
              actions={actions}
              contentLayout={contentLayout}
              row={row}
              tool={tool}
            />
          ))}
        </View>
      </Rail>
    </FoldablePanel>
  );
}

/**
 * 单条工具行(对齐桌面 AgentActionRow 的「一行摘要,点击就地展开详情」模型):
 * 折叠态只有 状态图标 + 一行摘要 + chevron;点击行头就地展开 detail / diff /
 * 媒体条 / 结果预览,再点收起。展开态走共享进程内记忆(blockId 前缀 `toolrow-`,
 * 与组级 `tools-` key 空间天然隔离)。无详情可展的行不显示 chevron、不可点击。
 */
type ToolDetailActionKey = 'onRetryImageDelivery' | 'onLoadToolInput' | 'onOpenPayload' | 'onResolveRemoteMedia';
type ToolDetailActions = Pick<MessageActions, ToolDetailActionKey>;
/** Hand-picked tool actions must list every key: a dropped optional callback
 * silently disables it for those rows (process images stopped auto-loading). */
type ListedToolDetailActions = { [K in ToolDetailActionKey]: MessageActions[K] };

function ToolActionRow({
  actions,
  contentLayout,
  onOpenInput,
  node,
  repeatCount,
  row,
  rowKey,
  tool,
}: {
  actions: ToolDetailActions;
  contentLayout: MessageContentLayout;
  onOpenInput?: () => void;
  repeatCount?: number;
  node?: WorkTimelineNode;
  row: ToolRowPresentation;
  rowKey?: string;
  tool: NormalizedRemoteMessage;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  // 明确交付媒体仍由 ToolMediaBlock 承载；原生过程媒体留在所属工具步骤内。
  const isCollabTool = typeof tool.label === 'string' && tool.label.startsWith('collab:');
  const visibleSecondaryBody = isCollabTool && typeof tool.secondaryBody === 'string'
    ? (formatCollabToolResultText(readToolProcessText(tool.secondaryBody) ?? '', (state) => {
      if (state === 'completed') return t('message.renderer.statusCompleted');
      if (state === 'failed') return t('message.renderer.statusFailed');
      if (state === 'running') return t('message.renderer.statusRunning');
      return t('message.renderer.statusStopped');
    }) ?? undefined)
    : tool.secondaryBody;
  const displayTool = isCollabTool
    ? { ...tool, label: row.label || tool.label, secondaryBody: visibleSecondaryBody }
    : tool;
  const visibleBody = isCollabTool && tool.body === `${tool.label}()` ? '' : tool.body;
  const hasDetails = !!(row.detail || visibleBody || tool.diff || visibleSecondaryBody || onOpenInput);
  const processMedia = readToolProcessMedia(tool.secondaryBody);
  return (
    <ToolActivityRow node={node} label={row.label} status={row.status} hasError={row.hasError} repeatCount={repeatCount}
      blockId={`toolrow-${rowKey ?? tool.key}`} hasDetails={hasDetails}
      preview={processMedia.length ? processMedia.map((entry) => (
        <MediaPreview key={entry.url} label={mediaLabel({ ...entry, previewable: false })}
          layout={contentLayout} media={{ ...entry, previewable: false }}
          onOpen={actions.onOpenPayload ? () => actions.onOpenPayload!(buildMediaPayload(
            { ...entry, previewable: false }, mediaLabel({ ...entry, previewable: false }),
          )) : undefined}
          onOpenAudioPayload={actions.onOpenPayload}
          onResolveRemoteMedia={actions.onResolveRemoteMedia}
          variant={entry.kind === 'image' ? 'attachment' : 'card'} />
        )) : undefined}>
      {row.detail || visibleBody ? (
        <Text style={styles.toolRowDetailText}>{row.detail ?? visibleBody}</Text>
      ) : null}
      {tool.toolInputProjection ? (
        <ProjectedToolInputButton
          key={tool.toolInputProjection.toolUseMessageId}
          actions={actions}
          projection={tool.toolInputProjection}
        />
      ) : onOpenInput ? (
        <MessageContentOpenButton
          accessibilityLabel={t('message.renderer.viewToolInput')}
          onPress={onOpenInput}
          style={styles.toolInputPreview}
          testID="message.toolInputPayloadButton"
        >
          <View style={styles.toolInputActionRow}>
            <Text style={styles.toolInputActionText}>{t('message.renderer.viewToolInput')}</Text>
          </View>
        </MessageContentOpenButton>
      ) : null}
      {tool.diff ? (
        <DiffPreview diff={tool.diff} layout={contentLayout} onOpen={actions.onOpenPayload} />
      ) : null}
      {visibleSecondaryBody ? (
        <ToolResultPreview layout={contentLayout} tool={displayTool} onOpen={actions.onOpenPayload} onRetryImageDelivery={actions.onRetryImageDelivery} />
      ) : null}
    </ToolActivityRow>
  );
}

function ProjectedToolInputButton({
  actions,
  projection,
}: {
  actions: ToolDetailActions;
  projection: MobileToolInputProjection;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [status, setStatus] = useState<'error' | 'idle' | 'loading'>('idle');
  const requestSeqRef = useRef(0);

  useEffect(() => () => {
    requestSeqRef.current += 1;
  }, []);

  const openFullInput = useCallback(() => {
    if (!actions.onLoadToolInput || !actions.onOpenPayload || status === 'loading') return;
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    setStatus('loading');
    void actions.onLoadToolInput(projection).then((detail) => {
      if (requestSeqRef.current !== requestSeq) return;
      setStatus('idle');
      actions.onOpenPayload?.(buildTextPayload(
        t('message.renderer.toolInputTitle', { label: detail.toolName }),
        detail.body,
      ));
    }).catch(() => {
      if (requestSeqRef.current === requestSeq) setStatus('error');
    });
  }, [actions, projection, status, t]);

  const label = status === 'loading'
    ? t('message.renderer.loadingToolInput')
    : status === 'error'
      ? t('message.renderer.retryToolInput')
      : t('message.renderer.viewToolInput');
  return (
    <MessageContentOpenButton
      accessibilityLabel={label}
      disabled={status === 'loading'}
      onPress={openFullInput}
      style={styles.toolInputPreview}
      testID="message.toolInputPayloadButton"
    >
      <View style={styles.toolInputActionRow}>
        {status === 'loading' ? (
          <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
        ) : null}
        <Text style={styles.toolInputActionText}>{label}</Text>
      </View>
    </MessageContentOpenButton>
  );
}

function MessageRelativeTimeText({ accessibilityLabel, createdAt, style }: {
  accessibilityLabel?: string;
  createdAt: string;
  style: StyleProp<TextStyle>;
}) {
  useMinuteNow();
  return (
    <Text accessibilityLabel={accessibilityLabel} style={style} testID="message.timeText">
      {formatMessageRelativeTime(createdAt)}
    </Text>
  );
}

function TodoCard({
  animated,
  item,
  screenWidth,
}: {
  animated: boolean;
  item: MobileTodoCardItem;
  screenWidth?: number;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const presentation = summarizeTodoCardPresentation(item);
  const header = presentation.header;
  const layout = useMemo(() => buildMessageHierarchyLayout({
    screenWidth,
    summaryCount: header.summaryCount,
  }), [header.summaryCount, screenWidth]);
  return (
    <>
      <FoldablePanel
        title={header.title}
        subtitle={header.subtitle ?? undefined}
        chevronPosition={header.chevronPosition}
        chevronSize={header.chevronSize}
        defaultExpanded={header.defaultExpanded}
        leadingIcon={<ListTodo color={colors.textPrimary} size={header.iconSize} strokeWidth={iconStroke.regular} />}
        layout={layout}
        variant={header.variant}
      >
        <View style={[styles.stackSmall, { gap: layout.stackSmallGap }]}>
          {item.todos.map((todo, index) => (
            <TodoRow
              animated={animated}
              key={`${todo.content}:${index}`}
              layout={layout}
              todo={todo}
            />
          ))}
        </View>
      </FoldablePanel>
    </>
  );
}

function TodoRow({
  animated,
  layout,
  todo,
}: {
  animated: boolean;
  layout: MessageHierarchyLayout;
  todo: MobileTodoItem;
}) {
  const styles = useThemedStyles(makeStyles);
  const presentation = todoStatusPresentation(todo.status);
  return (
    <View
      style={[
        styles.todoRow,
        {
          gap: layout.todoRowGap,
          minHeight: layout.todoRowMinHeight,
        },
        todo.status === 'pending' && styles.todoRowPending,
      ]}
      testID="message.todoRow"
    >
      <View style={[styles.todoMark, { width: layout.todoMarkWidth }]}>
        <TodoStatusIcon animated={animated} status={presentation.status} />
      </View>
      <View style={styles.todoCopy}>
        <Text
          style={[
            styles.todoText,
            todo.status === 'pending' && styles.todoPending,
            todo.status === 'completed' && styles.todoDone,
          ]}
          numberOfLines={2}
        >
          {todo.content}
        </Text>
      </View>
    </View>
  );
}

function TodoStatusIcon({
  animated,
  status,
}: {
  animated: boolean;
  status: MobileTodoItem['status'];
}) {
  const { colors } = useTheme();
  if (status === 'completed') {
    return (
      <CircleCheck color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
    );
  }
  if (status === 'in_progress') {
    return <PlanStepLight animated={animated} color={colors.textPrimary} />;
  }
  return (
    <Circle color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
  );
}

// 在调用点求值,避免模块顶层把 i18n.t 结果冻结成常量(冻结语言)。
function agentTaskStatusLabel(status: AgentTaskStatus): string {
  switch (status) {
    case 'running':
      return i18n.t('message.renderer.statusRunning');
    case 'completed':
      return i18n.t('message.renderer.statusCompleted');
    case 'failed':
      return i18n.t('message.renderer.statusFailed');
    case 'stopped':
      return i18n.t('message.renderer.statusStopped');
  }
}

const AGENT_TASK_PROVIDER_LABEL: Record<AgentTaskCardModel['provider'], string> = {
  acp: 'ACP',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

function AgentTaskStatusIcon({ status, size = iconSize.md }: { status: AgentTaskStatus; size?: number;
}) {
  const { colors } = useTheme();
  if (status === 'completed') return (
      <CircleCheck color={colors.taskDone} size={size} strokeWidth={iconStroke.regular} />
    );
  if (status === 'failed') return (
      <CircleAlert color={colors.toolError} size={size} strokeWidth={iconStroke.regular} />
    );
  if (status === 'stopped') return (
      <CircleStop color={colors.textTertiary} size={size} strokeWidth={iconStroke.regular} />
    );
  if (status === 'running') return <CompactActivityIndicator color={colors.toolRunning} size={size} />;
  return (
    <CircleDashed color={colors.textTertiary} size={size} strokeWidth={iconStroke.regular} />
  );
}

function buildAgentTaskMeta(model: AgentTaskCardModel): string[] {
  const reported = subagentActivityLabelKey(model.reportedActivity);
  const parts: string[] = [AGENT_TASK_PROVIDER_LABEL[model.provider], reported ? i18n.t(reported) : agentTaskStatusLabel(model.status)];
  if (typeof model.totalTokens === 'number') parts.push(`${formatCompactTokens(model.totalTokens)} tokens`);
  if (typeof model.toolUses === 'number') parts.push(i18n.t('message.renderer.toolUseCount', { n: model.toolUses }));
  if (typeof model.durationMs === 'number') parts.push(formatLocalizedDuration(model.durationMs));
  return parts;
}

/**
 * Sub-agent task card (Claude `Task`/`Agent`, Codex `collab:*`) — mobile parity with the
 * desktop `AgentTaskCard`. Header shows the task title + a status-shaped icon; meta row carries
 * provider/status/usage; expanding reveals the prompt, summary, last tool, and output file.
 * Content comes from the shared `buildAgentTaskCardModel` (linked tool-call input + live update).
 */
function AgentTaskCard({
  item,
  actions,
  screenWidth,
}: {
  item: MobileAgentTaskItem;
  actions: MessageActions;
  screenWidth?: number;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const tool = useMemo(() => item.toolCall ? parseMessageToolUse(item.toolCall.source) : undefined, [item.toolCall]);
  const model = useMemo(
    () => buildAgentTaskCardModel({
      toolName: item.toolCall?.label,
      toolInput: tool?.input,
      update: item.update,
      // 重连后 live update 为空：协议级子任务错误结果必须恢复为 failed。
      result: item.toolCall?.secondaryBody,
      persistedStatus: item.toolCall?.agentTaskStatus,
    }),
    [item.toolCall, item.update, tool],
  );
  const title = model.title
    ? `${t('message.renderer.subagent')} · ${model.title}`
    : t('message.renderer.subagentTaskTitle');
  const subtitle = buildAgentTaskMeta(model).join(' · ');
  const layout = useMemo(
    () => buildMessageHierarchyLayout({ screenWidth, summaryCount: 0 }),
    [screenWidth],
  );
  const liveActivityLine = useMemo(() => {
    if (model.status !== 'running') return undefined;
    const recent = model.recentActivities;
    if (recent && recent.length > 0) {
      let current = recent[recent.length - 1];
      for (let i = recent.length - 1; i >= 0; i -= 1) {
        if (recent[i].status === 'running') {
          current = recent[i];
          break;
        }
      }
      const parts = [current.toolName, current.detail, current.error].filter(Boolean);
      return parts.length > 0 ? parts.join(' · ') : undefined;
    }
    if (model.lastToolName) {
      return [model.lastToolName, model.lastToolSummary].filter(Boolean).join(' · ');
    }
    return undefined;
  }, [model.lastToolName, model.lastToolSummary, model.recentActivities, model.status]);
  const hasDetails = !!(
    model.description
    || model.summary
    || model.spawnedAgentName
    || model.recentActivities?.length
    || model.lastToolName
    || model.outputFile
  );
  const detailProvider = model.provider;
  const openLabel = model.provider !== 'pi' ? t('message.payloadPresentation.viewDetails') : t('message.piSubagentControl.open');
  const runAlias = tool?.toolUseId ?? item.update?.parentToolUseId ?? item.update?.taskId;
  return (
    <FoldablePanel
      blockId={item.key}
      title={title}
      subtitle={subtitle || undefined}
      collapsedBody={liveActivityLine ? (
        <Text numberOfLines={1} style={styles.toolInputActionText}>{liveActivityLine}</Text>
      ) : undefined}
      chevronPosition="trailing"
      chevronSize={14}
      leadingIcon={<Bot color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      trailingMeta={subagentActivityLabelKey(model.reportedActivity) ? undefined : <AgentTaskStatusIcon status={model.status} />}
      layout={layout}
      variant="card"
      footer={detailProvider && runAlias && actions.onOpenSubagent ? (
        <MessageListActionButton
          accessibilityLabel={openLabel}
          onPress={() => actions.onOpenSubagent?.(detailProvider, runAlias)}
          style={[styles.payloadOpenButton, { minHeight: MESSAGE_CONTROL_TOUCH_SIZE }]}
          testID="message.subagentDetailOpen"
        >
          <Text style={styles.payloadOpenButtonText}>{openLabel}</Text>
        </MessageListActionButton>
      ) : null}
      testID="message.agentTaskToggle"
    >
      {hasDetails ? (
        <View style={[styles.stackSmall, { gap: layout.stackSmallGap }]}>
          {model.description ? (
            <Text style={styles.detailText}>{model.description}</Text>
          ) : null}
          {/* codex spawn 启动回执:shared model 只给结构化名字,句子按 locale 组装。 */}
          {model.spawnedAgentName ? (
            <Text style={styles.detailText}>
              {t('message.renderer.subagentStarted', { name: model.spawnedAgentName })}
            </Text>
          ) : null}
          {model.summary ? (
            <Text style={styles.detailText}>{model.summary}</Text>
          ) : null}
          {model.recentActivities?.length ? (
            <View style={[styles.stackSmall, { gap: layout.stackSmallGap }]}>
              <Text style={styles.toolInputActionText}>{t('message.renderer.recentActivity')}</Text>
              {model.recentActivities.map((activity) => {
                const label = [activity.toolName, activity.detail].filter(Boolean).join(' · ');
                return (
                  <Text key={activity.id} style={styles.detailText} numberOfLines={2}>
                    {activity.error ? `${label} — ${activity.error}` : label}
                  </Text>
                );
              })}
            </View>
          ) : model.lastToolName ? (
            <Text style={styles.detailText}>
              {t('message.renderer.recentTool', {
                name: [model.lastToolName, model.lastToolSummary].filter(Boolean).join(' · '),
              })}
            </Text>
          ) : null}
          {model.outputFile ? (
            <Text style={styles.detailText}>{t('message.renderer.outputFile', { file: model.outputFile })}</Text>
          ) : null}
        </View>
      ) : (
        <Text style={styles.detailText}>{t('message.renderer.noMoreDetail')}</Text>
      )}
    </FoldablePanel>
  );
}

/** Teammate-specific presentation; ordinary task folds keep their existing contract. */
function TeammateProcessCard({ item, actions }: { item: MobileWorkGroupItem; actions: MessageActions;
}) {
  const title = useTeammateElapsedTitle(item.isStreaming === true, item.startedAtMs, item.durationMs);
  const attentionLabel = useContext(CompanionChatContext).attention;
  return (
    <TeammateProcess id={item.key} compact={actions.companion} running={item.isStreaming} title={(item.isStreaming && attentionLabel) || title}>
    <TeammateProcessContents item={item} actions={actions} />
  </TeammateProcess>
  );
}

function TeammateProcessContents({ item, actions }: { item: MobileWorkGroupItem; actions: MessageActions;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const flattened = useMemo(() => {
    const leaves: MobileWorkGroupItem['children'] = [];
    const loaders: NonNullable<MobileWorkGroupItem['deferred']>[] = [];
    const walk = (group: MobileWorkGroupItem) => {
      if (group.deferred) loaders.push(group.deferred);
      group.children.forEach((child) => child.type === 'work_group' ? walk(child) : leaves.push(child));
    };
    walk(item);
    return { leaves, loaders };
  }, [item]);
  const loadersRef = useRef(flattened.loaders);
  loadersRef.current = flattened.loaders;
  const loaderKey = flattened.loaders.map((loader) => `${loader.owner}:${loader.key}`).join('|');
  useLayoutEffect(() => {
    const loaders = loadersRef.current;
    const releases = loaders.map((loader) => {
      if (loader.setVisible) return loader.setVisible(true, false);
      if (!loader.expanded) loader.toggle();
      return undefined;
    });
    return () => releases.forEach((release) => release?.());
  }, [loaderKey]);
  const childActions = useMemo(() => ({ ...actions, companionAvatar: undefined, intermediateProcess: true }), [actions]);
  const segments = useMemo(() => segmentTeammateWork(flattened.leaves,
        (child) => child.type === 'thinking' || child.type === 'tool_group'), [flattened.leaves]);
  return (
    <>
    {segments.map((segment, index) => segment.kind === 'content'
      ? (
          <RenderItemView key={segment.key} item={segment.item} actions={childActions} />
        ) : (
          <TeammateProcessActivities key={segment.key} id={`${item.key}:${segment.key}`} items={segment.items} actions={childActions}
          streaming={item.isStreaming === true && index === segments.length - 1} last={index === segments.length - 1} />),
      )}
    {/* Live turns already spin in the header; a detail-read row would come and go and shift the list. */}
    {!item.isStreaming && flattened.loaders.some((loader) => loader.loading) && (
          <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
        )}
    {flattened.loaders.filter((loader) => loader.failed).map((loader) => (
          <Pressable key={loader.key} accessibilityRole="button"
      onPress={loader.retry} style={{ minHeight: 44, justifyContent: 'center' }}><Text style={{ color: colors.textSecondary }}>{t('message.renderer.retryPreview')}</Text></Pressable>))}
  </>
  );
}
function TeammateProcessActivities({ id, items, actions, streaming, last }: {
  id: string; items: MobileWorkGroupItem['children']; actions: MessageActions; streaming: boolean; last: boolean;
}) {
  const { t } = useTranslation();
  const projection = useMemo(() => projectMobileWorkActivities(items, streaming, true), [items, streaming]);
  const summary = useMemo(() => summarizeTeammateWork(projection.activities), [projection]);
  const title = teammateWorkSummaryText({ ...summary, thinking: summary.thinking || items.some(child => child.type === 'thinking') }, streaming, t, mobileToolRowWording);
  const layout = useMemo(() => buildMessageContentLayout({ screenWidth: actions.screenWidth }), [actions.screenWidth]);
  return <TeammateWorkSegment id={id} title={title} running={streaming && (summary.running || !summary.toolCount)} last={last}
    hasTools={summary.toolCount > 0}>
    {items.map(child => child.type === 'tool_group' ? <View key={child.key}>
      {(projection.toolActivitiesByChildKey.get(child.key) ?? []).map(activity => <WorkToolActivityRow key={activity.key}
        activity={activity} actions={actions} contentLayout={layout} />)}
    </View> : null)}
  </TeammateWorkSegment>;
}

function WorkGroupCard({
  item,
  actions,
  onExpandSummary,
}: {
  item: MobileWorkGroupItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
  /**
   * Running group under a summary that already reads “Working <elapsed>”: only its live steps
   * are drawn, without a second header.
   */
  onExpandSummary?: () => void;
}) {
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const presentation = useMemo(
    () => summarizeWorkGroupPresentation(item, mobilePresentationLocalizer),
    [i18n.language, item],
  );
  const header = presentation.header;
  const isStreaming = item.isStreaming === true;
  const companionWorkingLabel = useContext(CompanionChatContext).working;
  const [rememberedExpanded, toggleExpanded] = useFoldableExpandedState(item.key, false);
  const liveHeadless = onExpandSummary !== undefined && isStreaming;
  const detailExpanded = item.deferred?.setVisible ? rememberedExpanded : (item.deferred?.expanded ?? rememberedExpanded);
  const expanded = !liveHeadless && detailExpanded;
  // Outer summary of a turn's process: rhythm bar in the header, and an unanswered turn keeps
  // its current narration and group (`openTail`) below the closed header.
  const summary = item.key.startsWith('work-summary-');
  const rhythm = useMemo(() => (summary ? mobileWorkFoldRhythm(item.children) : ''), [summary, item.children]);
  // Opened, the fold starts with the step counts that name the ticks; a lone step has no bar.
  const overview = useMemo(() => {
    if (!summary || !expanded) return null;
    const counts = mobileWorkFoldCounts(item.children);
    const steps = counts.slice(0, 4).reduce((sum, count) => sum + count, 0);
    return steps < 2 ? null : {
      counts,
      total: t('chat.workGroup.rhythm.steps', { count: steps }),
      labels: (['thinking', 'looking', 'acting', 'editing', 'failed'] as const)
        .map((kind) => t(`chat.workGroup.rhythm.kind.${kind}`)),
    };
  }, [summary, expanded, item.children, t]);
  const tailCount = summary ? Math.max(0, Math.min(item.openTail ?? 0, item.children.length)) : 0;
  // A Host older than the three-line preview sends up to five lines; show the rows a current Host would.
  const hostLines = isStreaming ? item.deferred?.lines : undefined;
  const lines = useMemo(() => hostLines && pickLiveWorkPreview(hostLines), [hostLines]);
  const lineMode = lines !== undefined;
  const deferredRef = useRef(item.deferred);
  deferredRef.current = item.deferred;
  // The read tail regroups this item, so its own isStreaming must not drive the read.
  useLayoutEffect(
    () => deferredRef.current?.setVisible?.(expanded, true),
    [item.deferred?.owner, item.deferred?.key, item.deferred?.livePreview, expanded],
  );
  const layout = useMemo(() => buildMessageHierarchyLayout({
    screenWidth: actions.screenWidth,
    summaryCount: header.summaryCount,
  }), [actions.screenWidth, header.summaryCount]);
  const contentLayout = useMemo(() => buildMessageContentLayout({ screenWidth: actions.screenWidth }), [actions.screenWidth]);
  const liveActivities = useMemo(() => isStreaming && !lineMode
    ? projectLiveMobileWorkActivities(item.children, true) : [], [item.children, isStreaming, lineMode]);
  // The outer group already occupies the reply column. Keep companion actions,
  // but neither repeat its portrait nor indent nested work groups a second time.
  const childActions = useMemo(() => actions.companion && actions.companionAvatar
    ? { ...actions, companionAvatar: undefined } : actions, [actions]);
  const activityProjection = useMemo(
    () =>
      expanded
      ? projectMobileWorkActivities(item.children, isStreaming)
      : null,
    [expanded, isStreaming, item.children],
  );
  // Tool detail rows do not consume message action/queue/share busy state.
  // Keep their callbacks and streaming flag stable across those unrelated updates.
  const toolActions = useMemo((): ListedToolDetailActions & Pick<MessageActions, 'isSessionStreaming'> => ({
    onLoadToolInput: actions.onLoadToolInput,
    onRetryImageDelivery: actions.onRetryImageDelivery,
    onOpenPayload: actions.onOpenPayload,
    onResolveRemoteMedia: actions.onResolveRemoteMedia,
    isSessionStreaming: actions.isSessionStreaming,
  }), [actions.onRetryImageDelivery, actions.onLoadToolInput, actions.onOpenPayload,
    actions.onResolveRemoteMedia, actions.isSessionStreaming]);
  const startedAtIso = isStreaming && item.startedAtMs !== undefined
    ? new Date(item.startedAtMs).toISOString()
    : undefined;
  const explorationSummary = activityProjection?.isPureExploration
    ? [
        activityProjection.explorationCounts.read > 0
          ? t('message.renderer.filesRead', { n: activityProjection.explorationCounts.read })
          : null,
        activityProjection.explorationCounts.search > 0
          ? t('message.renderer.searchCount', { n: activityProjection.explorationCounts.search })
          : null,
        activityProjection.explorationCounts.list > 0
          ? t('message.renderer.listCount', { n: activityProjection.explorationCounts.list })
          : null,
      ].filter((value): value is string => value !== null).join(' · ')
    : '';
  const title = [
    actions.companion && isStreaming && companionWorkingLabel ? companionWorkingLabel : presentation.title,
    explorationSummary,
  ].filter(Boolean).join(' · ');
  const onToggle = item.deferred?.setVisible ? toggleExpanded : (item.deferred?.toggle ?? toggleExpanded);
  const onActivatePreview = useCallback(() => {
    if (!liveHeadless) {
      onToggle();
      return;
    }
    if (!detailExpanded) onToggle();
    onExpandSummary();
  }, [detailExpanded, liveHeadless, onExpandSummary, onToggle]);
  const pluginWork = actions.companionPluginWork?.get(item.key);
  // The Host projects running lines for this view; folded groups render them as they are,
  // without building the hidden activity tree or reading any work details.
  // Expanding keeps these lines on screen until the detail read has rows to replace them.
  const holdLines = expanded && item.deferred?.awaitingDetails === true && !!lines?.length;
  const previewSteps = lines ?? liveActivities;
  const visibleSteps = expanded && !holdLines ? activityProjection?.activities : previewSteps;
  const timeline = useMemo(() => projectWorkTimeline(visibleSteps ?? [], isStreaming), [visibleSteps, isStreaming]);
  const lineRows = (!expanded || holdLines) && previewSteps.length ? (
    <View style={styles.workActivityStack}>
      {previewSteps.map(step => {
        const node = timeline.get(step.key);
        if (step.kind === 'tool' && 'message' in step) {
          return <WorkToolActivityRow key={step.key} activity={step} node={node}
            actions={toolActions} contentLayout={contentLayout} />;
        }
        const line = step.kind === 'thinking' && 'content' in step
          ? { kind: 'thinking' as const, key: step.key, text: step.content } : step;
        return <WorkLineRow key={step.key} line={line} node={node} onPress={onActivatePreview} />;
      })}
    </View>
  ) : null;
  const pluginHeader = pluginWork && (
    <PluginInvocationHeader plugins={pluginWork.plugins} running={pluginWork.running}
      showCompletionBadge={false} deviceId={actions.remoteDeviceId} sessionId={pluginWork.sessionId} />
  );
  // The summary header above already says the turn is working and for how long.
  if (liveHeadless) {
    return lineRows || pluginHeader ? <>{pluginHeader}{lineRows}</> : null;
  }
  // The phase the turn is on (or stopped on) stays below the closed summary.
  const tailRows = tailCount > 0 ? (
    <View style={styles.stackSmall} testID="message.workFoldTail">
      {item.children.slice(item.children.length - tailCount).map((child) => (child.type === 'work_group'
        ? <WorkGroupCard key={child.key} item={child} actions={childActions} onExpandSummary={isStreaming ? onToggle : undefined} />
        : <RenderItemView key={child.key} item={child} actions={childActions} />))}
    </View>
  ) : null;
  return (
    <>
      {pluginHeader}
      <FoldablePanel
        chevronPosition={header.chevronPosition}
        chevronSize={header.chevronSize}
        controlledExpanded={expanded}
        collapsedBody={tailRows ?? lineRows}
        onControlledToggle={onToggle}
        title={title}
        heading={<WorkTimelineHeading key={item.key} running={isStreaming} title={title}
          elapsed={isStreaming && startedAtIso ? <WorkGroupElapsed sinceIso={startedAtIso} /> : undefined} />}
        afterChevron={rhythm ? <WorkRhythmBar rhythm={rhythm} /> : undefined}
        layout={layout}
        testID="message.workGroupToggle"
        variant={header.variant}
      >
        {expanded && (
          <View style={[
            styles.workGroupStack,
            !timeline.size && styles.rail,
            !timeline.size && { borderLeftWidth: 1, paddingLeft: layout.railPaddingLeft },
          ]}>
            {overview && !holdLines && <WorkOverviewLine {...overview} />}
            {holdLines && lineRows}
            {item.deferred?.loading && (
              <CompactActivityIndicator color={colors.textTertiary} size={header.iconSize} />
            )}
            {item.deferred?.failed && (
              <MessageListActionButton
                accessibilityLabel={t('message.renderer.retryPreview')}
                disabled={item.deferred.loading}
                onPress={item.deferred.retry}
                style={[styles.payloadOpenButton, { minHeight: MESSAGE_CONTROL_TOUCH_SIZE, minWidth: MESSAGE_CONTROL_TOUCH_SIZE }]}
                testID="message.workDetailsRetry"
              >
                <Text style={styles.payloadOpenButtonText}>{t('message.renderer.retryPreview')}</Text>
              </MessageListActionButton>
            )}
            {!holdLines && item.children.map((child) => {
              if (child.type === 'thinking') {
                return (
                  <ExpandedWorkThinkingRow key={child.key} item={child} node={timeline.get(mobileWorkActivityKey(child.message))} />
                );
              }
              if (child.type === 'tool_group') {
                return (
                  <View key={child.key} style={styles.workActivityStack}>
                    {(activityProjection?.toolActivitiesByChildKey.get(child.key) ?? []).map((activity) => (
                      <WorkToolActivityRow
                        key={activity.key}
                        actions={toolActions}
                        activity={activity}
                        node={timeline.get(activity.key)}
                        contentLayout={contentLayout}
                      />
                    ))}
                  </View>
                );
              }
              return <RenderItemView key={child.key} item={child} actions={childActions} />;
            })}
          </View>
        )}
      </FoldablePanel>
    </>
  );
}

/** One Host-projected running line; pressing it opens the whole work group. */
const WorkLineRow = memo(function WorkLineRow({
  line,
  node,
  onPress,
}: {
  line: HistoryWorkLine;
  node?: WorkTimelineNode;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const label = useMemo(
    () =>
      line.kind === 'tool' ? formatToolRowText(line.descriptor, mobileToolRowWording).label || line.toolName : line.text,
    [i18n.language, line],
  );
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityValue={node && { text: t(workStepStatusKey[node.state]) }}
      accessibilityState={node?.live ? { selected: true } : undefined}
      onPress={onPress}
      style={({ pressed }) => [styles.toolRowHeader, workStepLayout.header, pressed && styles.pressed]}
      testID="message.workLine"
    >
      <WorkStepText live={node?.live === true} numberOfLines={1} boxStyle={workStepLayout.label}
        style={[styles.toolName, line.kind === 'thinking' && styles.italicText]}>
        {line.kind === 'thinking' ? <ThinkingInlineText content={label} /> : label}
      </WorkStepText>
      {line.kind === 'tool' && line.repeatCount && line.repeatCount > 1 ? (
        <Text style={styles.toolInputActionText}>×{line.repeatCount}</Text>
      ) : null}
      <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      {node && <WorkTimelineTrack node={node} />}
    </Pressable>
  );
});

/** The clock must not re-render an expanded group's entire activity tree. */
function WorkGroupElapsed({ sinceIso }: { sinceIso: string | undefined }) {
  const styles = useThemedStyles(makeStyles);
  const elapsedMs = useLiveElapsedMs(true, sinceIso);
  return elapsedMs === null
    ? null
    : (
    <Text style={styles.workGroupElapsed}>{formatLocalizedDuration(elapsedMs)}</Text>
  );
}

export const WorkToolActivityRow = memo(function WorkToolActivityRow({
  actions,
  node,
  activity,
  contentLayout,
  onOpenInput,
}: {
  actions: ToolDetailActions & Pick<MessageActions, 'isSessionStreaming'>;
  activity: MobileProjectedToolActivity;
  node?: WorkTimelineNode;
  contentLayout: MessageContentLayout;
  onOpenInput?: () => void;
}) {
  const { i18n } = useTranslation();
  const tool = activity.message.normalized;
  const row = useMemo(() => summarizeToolRowPresentation(tool, {
    isSessionStreaming: actions.isSessionStreaming === true,
    intentOverride: activity.intentOverride,
    statusOverride: activity.status,
    wording: mobileToolRowWording,
  }), [actions.isSessionStreaming, activity.intentOverride, activity.status, i18n.language, tool]);
  return (
    <ToolActionRow
      actions={actions}
      contentLayout={contentLayout}
      onOpenInput={onOpenInput}
      repeatCount={activity.repeatCount}
      node={node}
      row={row}
      rowKey={activity.key}
      tool={tool}
    />
  );
}, (previous, next) =>
    previous.actions === next.actions
  && previous.contentLayout === next.contentLayout
  && previous.onOpenInput === next.onOpenInput
  && previous.node?.state === next.node?.state
  && previous.node?.live === next.node?.live
  && previous.node?.last === next.node?.last
  && sameMobileWorkToolActivity(previous.activity, next.activity));

const ExpandedWorkThinkingRow = memo(function ExpandedWorkThinkingRow({
  item,
  node,
}: {
  item: MobileThinkingItem;
  node?: WorkTimelineNode;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [expanded, toggleExpanded] = useFoldableExpandedState(`work-${item.key}`, false);
  const [measuredLineCount, setMeasuredLineCount] = useRecyclingState(1);
  const rawContent = item.message.body.trim();
  const canExpand = rawContent.includes('\n') || measuredLineCount > 1;
  return (
    <Pressable
      accessibilityLabel={expanded ? t('message.renderer.collapseThinking') : t('message.renderer.expandThinking')}
      accessibilityRole="button"
      accessibilityState={{ expanded: canExpand ? expanded : undefined, selected: node?.live || undefined }}
      disabled={!canExpand}
      onPress={canExpand ? toggleExpanded : undefined}
      style={({ pressed }) => [
        styles.workThinkingRow,
        node && workStepLayout.header,
        expanded && styles.workThinkingRowExpanded,
        pressed && canExpand && styles.pressed,
      ]}
      testID="message.workThinkingToggle"
    >
      {!node && <View style={stylesStatic.workActivityIconSlot}>
        <Sparkles color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      </View>}
      <View style={node ? workStepLayout.label : styles.workThinkingText}>
        <WorkStepText
          live={node?.live === true}
          numberOfLines={expanded ? undefined : 1}
          style={[styles.workActivityText, styles.italicText]}
        >
          <ThinkingInlineText content={rawContent || t('message.renderer.thinkingNoContent')} />
        </WorkStepText>
        {!expanded ? (
          <View
            accessibilityElementsHidden
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            style={styles.workThinkingMeasureWrap}
          >
            <Text
              numberOfLines={2}
              onTextLayout={(event) => setMeasuredLineCount(event.nativeEvent.lines.length)}
              style={[styles.workActivityText, styles.italicText]}
            >
              <ThinkingInlineText content={rawContent || t('message.renderer.thinkingNoContent')} />
            </Text>
          </View>
        ) : null}
      </View>
      {canExpand
        ? (
        expanded ? (
          <ChevronDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        ) : (
          <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        )
      ) : null}
      {node && <WorkTimelineTrack node={node} />}
    </Pressable>
  );
});

// 真·子 agent 嵌套卡片(手机端净新能力):复用 FoldablePanel(与 ToolGroupCard/WorkGroupCard 同款折叠
// 路径,滚动安全已验证)、默认折叠;展开递归渲染内层 childItems(经 RenderItemView)+ 子 agent 终稿。
// 颜色全走主题 token,不新增 hex。
function SubagentCard({
  item,
  actions,
}: {
  item: MobileSubagentGroupItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [expanded, toggleExpanded] = useFoldableExpandedState(item.key, false);
  const deferred = item.deferred;
  useEffect(() => deferred?.setVisible?.(expanded, false), [deferred?.owner, deferred?.key, expanded]);
  // Subagent work is detail content, not another reply from the main partner.
  const childActions = useMemo(() => ({ ...actions, companionAvatar: undefined }), [actions]);
  const title = item.header.subagentType
    ? t('message.renderer.subagentTyped', { type: item.header.subagentType })
    : t('message.renderer.subagent');
  const statusText = item.status === 'completed' && item.durationMs !== undefined
      ? t('message.renderer.workedDuration', { duration: formatLocalizedDuration(item.durationMs) })
      : agentTaskStatusLabel(item.status);
  const subtitle = [item.header.description, statusText].filter(Boolean).join(' · ');
  return (
    <CollabCardShell
      blockId={item.key}
      controlledExpanded={expanded}
      onControlledToggle={toggleExpanded}
      leadingIcon={<Bot color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      title={title}
      subtitle={subtitle || undefined}
      screenWidth={actions.screenWidth}
      testID="message.subagentToggle"
    >
      {(layout) => (
        <View style={[styles.stack, { gap: layout.stackGap }]}>
          {item.runAlias && actions.onOpenSubagent ? <MessageListActionButton
            accessibilityLabel={t('message.payloadPresentation.viewDetails')}
            onPress={() => actions.onOpenSubagent?.('claude-code', item.runAlias!)}
            style={styles.payloadOpenButton}>
            <Text style={styles.payloadOpenButtonText}>{t('message.payloadPresentation.viewDetails')}</Text>
          </MessageListActionButton> : null}
          {deferred?.loading ? (
            <CompactActivityIndicator color={colors.textTertiary} size={iconSize.md} />
          ) : null}
          {deferred?.failed ? (
            <MessageListActionButton
              accessibilityLabel={t('message.renderer.retryPreview')}
              disabled={deferred.loading}
              onPress={deferred.retry}
              style={[styles.payloadOpenButton, { minHeight: MESSAGE_CONTROL_TOUCH_SIZE, minWidth: MESSAGE_CONTROL_TOUCH_SIZE }]}
              testID="message.subagentDetailsRetry"
            >
              <Text style={styles.payloadOpenButtonText}>{t('message.renderer.retryPreview')}</Text>
            </MessageListActionButton>
          ) : null}
          {/* 两级展开(与 WorkGroupCard 同规则):内层子卡保持各自折叠头行,按需下钻。 */}
          {item.childItems.map((child) => (
            <RenderItemView key={child.key} item={child} actions={childActions} />
          ))}
          {item.summary ? (
            <View style={styles.stackSmall}>
              <Text style={styles.foldSubtitle}>{t('message.renderer.subagentSummary')}</Text>
              <Text selectable style={styles.detailText} testID="message.subagentSummary">
                {item.summary}
              </Text>
            </View>
          ) : null}
        </View>
      )}
    </CollabCardShell>
  );
}

function FoldBodyReveal({ children, style }: { children: ReactNode; style: StyleProp<ViewStyle> }) {
  const reduceMotion = useReduceMotionEnabled();
  const opacity = useRef(new Animated.Value(reduceMotion === false ? 0 : 1)).current;
  useEffect(() => {
    if (reduceMotion !== false) {
      opacity.setValue(1);
      return;
    }
    const anim = Animated.timing(opacity, {
      duration: motionDuration.fast,
      easing: Easing.out(Easing.quad),
      toValue: 1,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [opacity, reduceMotion]);
  return <Animated.View style={[style, { opacity }]}>{children}</Animated.View>;
}

function FoldablePanel({
  blockId,
  title,
  subtitle,
  children,
  collapsedBody,
  controlledExpanded,
  defaultExpanded = false,
  layout,
  variant,
  footer,
  testID,
  leadingIcon,
  trailingMeta,
  heading,
  afterChevron,
  onControlledToggle,
  chevronSize = 18,
  chevronPosition = 'leading',
}: {
  /**
   * 传入则展开态走共享进程内记忆(默认折叠,虚拟化重挂/切会话/重分组不丢,
   * 见 expandedBlockMemory),**此时 defaultExpanded 无效**;不传则回退
   * 本地 state + defaultExpanded(TodoCard / Orca 协同卡这类无需记忆的卡)。
   */
  blockId?: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
  /** Running work lines shown under a folded header; the full body is still built only when expanded. */
  collapsedBody?: ReactNode;
  /** Controlled mode used by work groups. */
  controlledExpanded?: boolean;
  /** 仅无 blockId 的本地 state 路径生效;blockId 存在时由共享记忆决定(默认折叠)。 */
  defaultExpanded?: boolean;
  layout: MessageHierarchyLayout;
  variant: 'plain' | 'card';
  footer?: ReactNode;
  testID?: string;
  leadingIcon?: ReactNode;
  trailingMeta?: ReactNode;
  heading?: ReactNode;
  /** Drawn after a trailing chevron, inside the header button (work summary rhythm bar). */
  afterChevron?: ReactNode;
  onControlledToggle?: () => void;
  chevronSize?: number;
  chevronPosition?: 'leading' | 'trailing';
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [rememberedExpanded, toggleRememberedExpanded] = useFoldableExpandedState(blockId, defaultExpanded);
  // Todo/Orca panels intentionally do not use the process-wide block memory.
  // Their local default must still be restored when LegendList assigns this
  // recycled cell to another render item.
  const [recycledLocalExpanded, setRecycledLocalExpanded] = useRecyclingState(defaultExpanded);
  const localExpanded = blockId ? rememberedExpanded : recycledLocalExpanded;
  const toggleLocalExpanded = useCallback(
    () => setRecycledLocalExpanded((value) => !value),
    [setRecycledLocalExpanded],
  );
  const expanded = controlledExpanded ?? localExpanded;
  const rawToggleExpanded = onControlledToggle
    ?? (blockId ? toggleRememberedExpanded : toggleLocalExpanded);
  const toggleExpanded = useCallback(() => {
    playHaptic('selection');
    rawToggleExpanded();
  }, [rawToggleExpanded]);
  const headerLayoutStyle = variant === 'plain'
    ? styles.foldHeaderPlain
    : {
      gap: layout.foldHeaderGap,
      minHeight: layout.foldHeaderMinHeight,
      paddingHorizontal: layout.foldHeaderPaddingHorizontal,
      paddingVertical: layout.foldHeaderPaddingVertical,
    };
  const chevron = expanded ? (
    <ChevronDown color={colors.textTertiary} size={chevronSize} strokeWidth={iconStroke.regular} />
  ) : (
    <ChevronRight color={colors.textTertiary} size={chevronSize} strokeWidth={iconStroke.regular} />
  );
  return (
    <View style={variant === 'card' ? styles.foldCard : styles.foldPlain}>
      <FoldableHeaderButton
        accessibilityLabel={expanded ? t('message.renderer.collapseRow', { label: title }) : t('message.renderer.expandRow', { label: title })}
        expanded={expanded}
        hitSlop={variant === 'plain' ? FOLDABLE_HEADER_HIT_SLOP : undefined}
        onPress={toggleExpanded}
        style={headerLayoutStyle}
        testID={testID}
      >
        {chevronPosition === 'leading' ? chevron : null}
        {heading ?? (<>
          {leadingIcon}
          <View style={styles.foldText}>
            <Text
              style={[
                styles.foldTitle,
                variant === 'plain' && styles.foldTitlePlain,
              ]}
              numberOfLines={1}
            >
              {title}
            </Text>
            {subtitle ? (
              <Text style={styles.foldSubtitle} numberOfLines={1}>{subtitle}</Text>
            ) : null}
          </View>
          {trailingMeta}
        </>)}
        {chevronPosition === 'trailing' ? chevron : null}
        {afterChevron}
      </FoldableHeaderButton>
      {footer}
      {expanded ? (
        <FoldBodyReveal style={[
          styles.foldBody,
          variant === 'plain'
            ? styles.foldBodyPlain
            : {
              paddingBottom: layout.foldBodyPaddingBottom,
              paddingHorizontal: layout.foldBodyPaddingHorizontal,
            },
        ]}>
          {children}
        </FoldBodyReveal>
      ) : collapsedBody ? (
        <View style={[
          styles.foldBody,
          variant === 'plain'
            ? styles.foldBodyPlain
            : {
              paddingBottom: layout.foldBodyPaddingBottom,
              paddingHorizontal: layout.foldBodyPaddingHorizontal,
            },
        ]}>
          {collapsedBody}
        </View>
      ) : null}
    </View>
  );
}

function FoldableHeaderButton({
  accessibilityLabel,
  children,
  expanded,
  hitSlop,
  onPress,
  style,
  testID,
}: {
  accessibilityLabel: string;
  children: ReactNode;
  expanded: boolean;
  hitSlop?: typeof FOLDABLE_HEADER_HIT_SLOP;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      hitSlop={hitSlop}
      onPress={onPress}
      style={({ pressed }) => [
        styles.foldHeader,
        style,
        pressed && styles.pressed,
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

function Rail({ children, layout }: { children: ReactNode; layout: MessageHierarchyLayout;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={[styles.rail, { paddingLeft: layout.railPaddingLeft }]}>{children}</View>
  );
}

// 协同卡片统一外壳:FoldablePanel(card 变体)+ leadingIcon + title + 可折叠 body(经 Rail 缩进)。
// 子 agent 嵌套卡(SubagentCard)与 Orca 协同卡(OrcaCollabCard,派活/回报)共用同一套 chrome,
// 视觉一致;各自数据路径独立(SubagentCard 走 parentUuid 分组,OrcaCollabCard 走 message.orcaCard)。
// children 用 render-prop 拿到 layout(内层 stack 间距等)。
function CollabCardShell({
  blockId,
  controlledExpanded,
  onControlledToggle,
  leadingIcon,
  title,
  subtitle,
  defaultExpanded = false,
  screenWidth,
  testID,
  children,
}: {
  blockId?: string;
  controlledExpanded?: boolean;
  onControlledToggle?: () => void;
  leadingIcon: ReactNode;
  title: string;
  subtitle?: string;
  /** 仅无 blockId 时生效;blockId 存在时由共享记忆决定。 */
  defaultExpanded?: boolean;
  screenWidth?: number;
  testID?: string;
  children: (layout: MessageHierarchyLayout) => ReactNode;
}) {
  const layout = useMemo(() => buildMessageHierarchyLayout({
    screenWidth,
    summaryCount: 0,
  }), [screenWidth]);
  return (
    <FoldablePanel
      blockId={blockId}
      controlledExpanded={controlledExpanded}
      onControlledToggle={onControlledToggle}
      title={title}
      subtitle={subtitle}
      defaultExpanded={defaultExpanded}
      leadingIcon={leadingIcon}
      layout={layout}
      testID={testID}
      variant="card"
    >
      <Rail layout={layout}>{children(layout)}</Rail>
    </FoldablePanel>
  );
}

// 模块级常量:不依赖任何 prop/state,避免 MobileAgentSwitchCard 每次重渲染重建闭包。
const agentSwitchEngineLabel = mobileAgentLabelFromUnknown;

// 交接正文是否为英文格式(与 desktop SystemCard.tsx 同款判据)。content.handoff 是持久化
// 数据:英文化之前落库的行仍是中文正文,升级后展开老卡片看到的就是中文——标题里「原文为
// 英文」那句只能对新格式说。判据取英文结束标记的公共尾巴:三种英文标记都含它,旧中文标记不含。
const ENGLISH_HANDOFF_TERMINATOR_TAIL = "; the user's new message follows ==";

function isEnglishSourceHandoff(handoff: string): boolean {
  // 锚在尾部而非 includes(与 desktop SystemCard.tsx 同款):正文里嵌着历史原文,
  // 可能自身就含这段尾串,那样旧中文交接会被误判成英文。
  return handoff.trimEnd().endsWith(ENGLISH_HANDOFF_TERMINATOR_TAIL);
}

// session-agent-switch 边界卡 —— 1:1 对齐桌面 SystemCard.tsx 的 AgentSwitchCard:
// 「分隔线 + 居中药丸」语言(⇄ + 已从 X 切换到 Y + · 目标模型 + 可选 · 已续接原会话),
// 而非通用盒子卡片。药丸可点展开交接内容(切换时发给新引擎的上下文,数据来自
// desktop 落库 agent_switch 行 content.handoff)。全灰度、走主题 token,无 chromatic 色。
function MobileAgentSwitchCard({ data }: { data?: Record<string, unknown> }) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [expanded, setExpanded] = useRecyclingState(false);
  const engineFallback = t('models.pluginEngines.genericName');
  const from = agentSwitchEngineLabel(data?.fromAgentKind, data?.fromEngineName, engineFallback);
  const to = agentSwitchEngineLabel(data?.toAgentKind, data?.toEngineName, engineFallback);
  const rawToModel = typeof data?.toModel === 'string' ? data.toModel : '';
  // 插件引擎的 'default' 是「让引擎自己选」，不把内部取值当模型名显示。
  const toModel = data?.toAgentKind === 'acp' && rawToModel === 'default'
    ? t('models.pluginEngines.defaultModel')
    : rawToModel;
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const coverageKey = handoffCoverageKey(data);
  const resumed = data?.resumed === true;
  // 远程 Agent 换了电脑:药丸说位置(「Agent 改到 X 运行」),否则仍是「已从 X 切换到 Y」。
  const modelOnly = data?.modelOnly === true;
  const label = modelOnly ? `${data?.fromModel ?? ''} → ${toModel}` : (formatAgentSwitchLocationLabel(data, (key, options) => t(key, options))
    ?? t('message.renderer.agentSwitchLabel', { from, to }));
  const modelLabel = modelOnly ? '' : toModel;
  const historyLabel = !coverageKey && (resumed || data?.nativeHistory === 'fallback')
    ? t(data?.nativeHistory === 'fallback' ? 'message.renderer.sessionFallbackPill' : 'message.renderer.sessionResumedPill')
    : '';
  const accessibilityLabel = [label, modelLabel, historyLabel].filter(Boolean).join(' · ');

  return (
    <View style={styles.agentSwitchWrap} testID="message.systemCard.agent-switch">
      <View style={styles.agentSwitchRow}>
        <View style={styles.agentSwitchDivider} />
        <Pressable
          onPress={handoff ? () => setExpanded((v) => !v) : undefined}
          disabled={!handoff}
          accessibilityRole={handoff ? 'button' : undefined}
          accessibilityLabel={handoff ? t('message.renderer.agentSwitchViewHandoff', { label: accessibilityLabel }) : accessibilityLabel}
          accessibilityState={handoff ? { expanded } : undefined}
          style={[styles.agentSwitchPill, handoff ? styles.agentSwitchPillInteractive : undefined]}
        >
          <ArrowLeftRight color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          <Text style={styles.agentSwitchPillText}>
            {label}
            {modelLabel ? (
              <>
                <Text style={styles.agentSwitchDot}>{' · '}</Text>
                <Text style={styles.agentSwitchModel}>{modelLabel}</Text>
              </>
            ) : null}
            {historyLabel ? (
              <>
                <Text style={styles.agentSwitchDot}>{' · '}</Text>
                {historyLabel}
              </>
            ) : null}
          </Text>
          {handoff ? (
            expanded
              ? (
              <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
            ) : (
              <ChevronRight color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
            )
          ) : null}
        </Pressable>
        <View style={styles.agentSwitchDivider} />
      </View>
      {coverageKey ? <Text style={styles.agentSwitchCoverage}>{t(coverageKey)}</Text> : null}
      {expanded && handoff ? (
        <View style={styles.agentSwitchHandoffPanel}>
          <Text style={styles.agentSwitchHandoffTitle}>
            {t(
              coverageKey ? 'message.renderer.handoffContentTitle' : isEnglishSourceHandoff(handoff)
                ? 'message.renderer.handoffContentDescEnglishSource'
                : 'message.renderer.handoffContentDesc',
            )}
          </Text>
          {/* 交接全文内联展开:卡片本身在消息列表(LegendList)内,不再套内层 ScrollView——
              Android 上嵌套竖向滚动会被父列表截获手势导致内层滚不动(Fabric 更甚)。
              内联让外层列表统一滚动,iOS/Android 行为一致。 */}
          <Text selectable style={styles.agentSwitchHandoffText}>{handoff}</Text>
        </View>
      ) : null}
    </View>
  );
}

function MobileSystemCard({
  autoResumeInFlight,
  data,
  type,
}: {
  autoResumeInFlight?: boolean;
  data?: Record<string, unknown>;
  type: NonNullable<NormalizedRemoteMessage['systemCardType']>;
}) {
  const styles = useThemedStyles(makeStyles);
  if (type === 'compact' || type === 'goal-complete' || type === 'goal-resumed' || type === 'context-rebuild' || type === 'task-move') {
    return <MobileBoundaryNotice type={type} data={data} />;
  }
  // agent-switch 走专用「分隔线 + 药丸」渲染(对齐桌面),不落通用盒子卡片。
  if (type === 'agent-switch') return <MobileAgentSwitchCard data={data} />;
  if (type === 'input-handoff') return <InputHandoffRecordRow data={data} />;
  // auto-resume 复用桌面 AgentActionRow 的单行状态布局:默认只显示当前状态和压缩后的
  // 中断原因,完整诊断按需展开,避免底层错误全文把手机消息流撑成一张大卡片。
  if (type === 'auto-resume') {
    return (
      <MobileAutoResumeActionRow data={data} inFlight={autoResumeInFlight === true} />
    );
  }
  const card = formatMobileSystemCard(type, data);
  return (
    <View style={styles.systemCard} testID={`message.systemCard.${type}`}>
      <Text style={styles.systemCardTitle}>{card.title}</Text>
      {card.subtitle ? (
        <Text style={styles.systemCardBody}>{card.subtitle}</Text>
      ) : null}
      {card.body ? (
        <Text style={styles.systemCardBody}>{card.body}</Text>
      ) : null}
      {card.rows.length > 0 ? (
        <View style={styles.systemCardRows}>
          {card.rows.map((row, index) => (
            <View key={`${row.label}:${index}`} style={styles.systemCardRow}>
              <Text style={styles.systemCardLabel} numberOfLines={1}>{row.label}</Text>
              <Text style={styles.systemCardValue}>{row.value}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function MobileAutoResumeActionRow({
  data,
  inFlight,
}: {
  data?: Record<string, unknown>;
  inFlight: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [expanded, setExpanded] = useRecyclingState(false);
  const presentation = getMobileAutoResumePresentation(data, inFlight);
  const { canExpand, hasProgress, info, state } = presentation;
  const routeRecovery = formatModelRecoveryAction(info, state === 'live', t);
  const reconnectStalled = data?.reason === 'codex_reconnect_stalled' && !info.groupSwitchPending;
  const summary = state === 'live' && routeRecovery && !info.agentSwitch ? undefined
    : reconnectStalled ? t('session.tail.codexReconnectStalled') : presentation.summary;

  if (state === 'separator') {
    const label = t('message.systemCard.autoResume.separator');
    return (
      <View style={styles.autoResumeSeparator} testID="message.systemCard.auto-resume-separator">
        <View style={styles.autoResumeDivider} />
        <View style={styles.autoResumeSeparatorPill}>
          <RefreshCw color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          <Text style={styles.autoResumeSeparatorText}>{label}</Text>
        </View>
        <View style={styles.autoResumeDivider} />
      </View>
    );
  }

  const label = info.groupSwitchPending
    ? t('message.systemCard.autoResume.groupSwitchPending')
    : info.agentSwitch
    ? formatModelSourceSwitch(info.agentSwitch, t, 'message.systemCard.autoResume.agentSwitch')
    : info.agentReconnect
    ? info.agentReconnect.computer
      ? t('message.systemCard.autoResume.agentReconnect.named', { computer: info.agentReconnect.computer })
      : t('message.systemCard.autoResume.agentReconnect.unnamed')
    : info.groupSwitch
    ? t('message.systemCard.autoResume.groupSwitch')
    : info.geminiInputRetry
    ? t('chat.geminiRateLimit.retried')
    : info.usageLimitReset
    ? t('message.systemCard.autoResume.usageReset')
    : info.networkRecovery
    ? t('message.systemCard.autoResume.networkRecovered')
    : routeRecovery !== null
    ? routeRecovery
    : state === 'live'
    ? hasProgress
      ? t(reconnectStalled ? 'message.systemCard.autoResume.continuingWithProgress' : 'message.systemCard.autoResume.pendingWithProgress', {
          attempt: info.attempt,
          total: info.maxAttempts,
        })
      : t('message.systemCard.autoResume.pending')
    : state === 'succeeded'
      ? t('message.systemCard.autoResume.succeeded')
      : state === 'failed'
        ? t('message.systemCard.autoResume.failed')
        : t('message.systemCard.autoResume.neutral');
  const accessibilityLabel = summary ? `${label}: ${summary}` : label;

  return (
    <View style={styles.autoResumeRow} testID="message.systemCard.auto-resume">
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={canExpand ? 'button' : undefined}
        accessibilityState={canExpand ? { expanded } : undefined}
        disabled={!canExpand}
        onPress={canExpand
          ? () => setExpanded((value) => toggleMobileAutoResumeExpanded(value, canExpand))
          : undefined}
        style={({ pressed }) => [styles.autoResumeHeader, pressed && styles.pressed]}
      >
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.autoResumeIconSlot}
        >
          {state === 'live' ? (
            <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
          ) : state === 'succeeded' ? (
            <Check color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          ) : state === 'failed' ? (
            <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          ) : (
            <RefreshCw color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          )}
        </View>
        <Text style={styles.autoResumeTitle} numberOfLines={routeRecovery ? 2 : 1}>{label}</Text>
        {summary ? (
          <Text style={styles.autoResumeSummary} numberOfLines={1}>{summary}</Text>
        ) : (
          <View style={styles.autoResumeHeaderSpacer} />
        )}
        {canExpand ? (
          expanded ? (
            <ChevronDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          ) : (
            <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          )
        ) : null}
      </Pressable>
      {expanded && canExpand ? (
        <View style={styles.autoResumeDetailPanel}>
          {info.error ? (
            <>
              <Text style={styles.autoResumeDetailLabel}>
                {t('message.systemCard.autoResume.detail.reason')}
              </Text>
              <Text selectable style={styles.autoResumeDetailText}>{info.error}</Text>
            </>
          ) : null}
          {hasProgress || info.sessionTotal !== undefined ? (
            <View style={[styles.autoResumeDetailMeta, info.error && styles.autoResumeDetailMetaWithReason]}>
              {hasProgress ? (
                <Text style={styles.autoResumeDetailMetaText}>
                  {t('message.systemCard.autoResume.detail.attempt', {
                    attempt: info.attempt,
                    total: info.maxAttempts,
                  })}
                </Text>
              ) : null}
              {info.sessionTotal !== undefined ? (
                <Text style={styles.autoResumeDetailMetaText}>
                  {t('message.systemCard.autoResume.detail.sessionTotal', {
                    count: info.sessionTotal,
                  })}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// Orca 协同卡片:Lead 派活(dispatch)/ worker 回报(report)。与 SubagentCard 共用 CollabCardShell
// chrome(同款 leadingIcon+title+可折叠 body),视觉一致;数据路径仍是 message.orcaCard,不碰 parentUuid。
// 宿主盖章的 Lead / Worker 互发消息走 OrcaAgentMessage;这里只剩派活卡与没有宿主来源的旧互发行。
// Lead 派活和 worker 回报均默认收起;正文可选中(长按复制)。识别/文案抽取在 @/session/orcaCollab。
function OrcaCollabCard({ card, screenWidth, blockKey }: {
  card: OrcaCollabCardModel; screenWidth?: number; blockKey: string;
}) {
  const { accountGeneration } = useAuth();
  // Remember manual expansions using the
  // existing bounded block store, including across native route reconstruction.
  // Key prefix orca-expanded- (not the old orca-toggled-): dispatch cards used to default open, so a
  // remembered legacy toggle meant "collapsed"; never reinterpret it as "expanded".
  const [expanded, toggleExpanded] = useFoldableExpandedState(
    `orca-expanded-${JSON.stringify([accountGeneration, blockKey, card.variant])}`, false,
  );
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const body = card.body && card.body.trim() ? card.body : null;
  // body 为空时不渲染折叠件(无 chevron、无空 body 区),退化成静态卡,只显图标 + 标题。
  if (!body) {
    return (
      <View style={styles.foldCard} testID={`message.orcaCard.${card.variant}`}>
        <View style={styles.orcaStaticHeader}>
          <Bot color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          <Text style={styles.foldTitle} numberOfLines={1}>{card.title}</Text>
        </View>
      </View>
    );
  }
  return (
    <CollabCardShell
      leadingIcon={<Bot color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      title={card.title}
      controlledExpanded={expanded}
      onControlledToggle={toggleExpanded}
      screenWidth={screenWidth}
      testID={`message.orcaCard.${card.variant}`}
    >
      {() => (
        <Text selectable style={styles.systemCardBody} testID="message.orcaCardBody">
          {body}
        </Text>
      )}
    </CollabCardShell>
  );
}

const ViewabilityGatedMcpAppCard = memo(function ViewabilityGatedMcpAppCard(
  props: Omit<ComponentProps<typeof McpAppCard>, 'active'>,
) {
  const heavyContentVisible = useContext(MessageHeavyContentVisibilityContext);
  return <McpAppCard {...props} active={heavyContentVisible} />;
});

const ViewabilityGatedMermaidDiagram = memo(function ViewabilityGatedMermaidDiagram({
  source,
  testID,
}: {
  source: string;
  testID?: string;
}) {
  const heavyContentVisible = useContext(MessageHeavyContentVisibilityContext);
  return (
    <MermaidDiagramWebView
      active={heavyContentVisible}
      cachePreview
      source={source}
      testID={testID}
    />
  );
});

const ViewabilityGatedMathFormula = memo(function ViewabilityGatedMathFormula({
  source,
  testID,
}: {
  source: string;
  testID?: string;
}) {
  const heavyContentVisible = useContext(MessageHeavyContentVisibilityContext);
  return (
    <MathFormulaWebView
      active={heavyContentVisible}
      source={source}
      testID={testID}
    />
  );
});

/**
 * Orca Lead / Worker message the host stamped (agentMeta.origin.kind='orca'): reply-side sender row + rail +
 * five-line Markdown preview (Desktop AgentMessage). Paths in the report belong to the sender's task and computer,
 * so the body gets no file context of its own: task-local paths stay text and media resolve only from public URLs,
 * never from this (receiving) task's same-named files. `cindy-ui` blocks stay inert text (no rich answers).
 */
function OrcaAgentMessage({ message, messageKey, actions }: {
  message: NormalizedRemoteMessage; messageKey: string; actions: MessageActions;
}) {
  const styles = useMessageReadingStyles();
  const sender = message.agentSender!;
  const display = useMemo(() => messageSenderDisplay(sender, message.body), [sender, message.body]);
  const layout = useMemo(() => buildMessageContentLayout({ screenWidth: actions.screenWidth }), [actions.screenWidth]);
  const bodyLineHeight = StyleSheet.flatten(styles.messageText)?.lineHeight ?? lineHeight.body;
  const senderSessionId = message.sessionOrigin?.senderSessionId;
  const senderMessageClientId =
    message.sessionOrigin?.senderMessageClientId
    ?? (sender.kind !== 'workers' ? sender.messageClientId : undefined);
  const openOrigin = actions.onOpenOriginSession;
  const onOpen = openOrigin && senderSessionId && parseSourceSessionTarget(senderSessionId)
    ? () => {
        if (senderMessageClientId) openOrigin(senderSessionId, senderMessageClientId);
        else openOrigin(senderSessionId);
      }
    : undefined;
  return (
    <AgentMessageView
      sender={sender}
      display={display}
      blockKey={JSON.stringify([actions.remoteDeviceId, messageKey])}
      bodyLineHeight={bodyLineHeight}
      onOpen={onOpen}
      renderBody={(text) => (
        <ChatFilePathContext.Provider value={null}>
          <MarkdownBody publicMediaOnly pinContentWidth markdownImageCacheKey={messageKey} layout={layout} text={text}
            selectable onOpenPayload={actions.onOpenPayload} onOpenSessionLink={actions.onOpenSessionLink} />
        </ChatFilePathContext.Provider>
      )}
    />
  );
}

/** A frozen task result reads like a reply: same Markdown, links and file chips (Desktop MarkdownRenderer). */
function CompanionCardMarkdown({ text, actions, messageKey }: { text: string; actions: MessageActions; messageKey: string;
}) {
  const layout = useMemo(() => buildMessageContentLayout({ screenWidth: actions.screenWidth }), [actions.screenWidth]);
  return (
    <MarkdownBody renderRichAnswers markdownImageCacheKey={messageKey} layout={layout} text={text} selectable
    onOpenPayload={actions.onOpenPayload} onOpenSessionLink={actions.onOpenSessionLink} />
  );
}

// Streaming and rich blocks retain the native renderer. Selectable ordinary
// Android table messages promote once to one text document, keeping selection
// across paragraphs/cells; iOS and companion bodies retain native selection.
function MarkdownBodyBase({
  androidTableSelection = false,
  tableFallbackBackground,
  richStateKey,
  allowIosUITextView = true,
  codeCopyEnabled = true,
  boundTextRuns = false,
  publicMediaOnly = false,
  groupExternalLinks,
  markdownImageCacheKey,
  layout,
  onOpenPayload,
  onOpenSessionLink,
  pinContentWidth = false,
  selectable: selectionAllowed,
  streaming,
  text,
}: {
  /** Explicit ordinary-task opt-in; group/companion/iOS carriers are unchanged. */
  androidTableSelection?: boolean;
  tableFallbackBackground?: ViewStyle['backgroundColor'];
  renderRichAnswers?: boolean;
  /** Shared room bodies cannot resolve task-local media from model-authored paths. */
  publicMediaOnly?: boolean;
  /** Full group bodies keep the same link labels in reading and image-share selection. */
  groupExternalLinks?: 'interactive' | 'static';
  /** Persisted row ids may replace stream ids; clientId stays stable across that handoff. */
  richStateKey?: string;
  /** 普通任务的超长展开正文可禁用 UITextView，伙伴改用有界文本分组。 */
  allowIosUITextView?: boolean;
  /** Reuse bounded native text runs for expanded companion messages on iOS. */
  boundTextRuns?: boolean;
  /** 本地 Markdown 图片的稳定消息身份,避免后续消息复用同一路径的旧媒体缓存。 */
  markdownImageCacheKey?: string;
  layout: MessageContentLayout;
  onOpenPayload?: (payload: MessagePayload) => void;
  /** 会话深链 chip 点击回调(app 内跳转)。 */
  onOpenSessionLink?: (url: string) => void;
  /**
   * 仅 agent 拉伸气泡启用:用户气泡是 hug + maxWidth 86%,钉死测宽会把展开态撑出
   * 气泡(长代码围栏横向裁切 + 纵向巨高空白)。
   */
  pinContentWidth?: boolean;
  /** 分享图片选择态关闭块级操作,避免把按钮带进导出内容。 */
  codeCopyEnabled?: boolean;
  /** 完成态消息为 true:各块 Text 开原生选中(含内嵌图片 View 的块除外,Android 上有风险)。 */
  selectable?: boolean;
  /** 消息流式中:文件 chip 层跳过远端验证。 */
  streaming?: boolean;
  text: string;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useMessageReadingStyles();
  const chatFilePathContext = useContext(ChatFilePathContext);
  const resolveMarkdownMedia = useContext(MarkdownRemoteMediaContext);
  // iOS UITextView 在 stretch/百分比宽度下会偶发只量出部分高度,LegendList 按这次
  // 偏矮的 onLayout 裁切 agent 回复;点分享会换上确定宽度的容器从而完整显示。
  // 外层始终 stretch 测可用宽,内层再钉像素宽:测宽不能钉在自己身上,否则旋转/
  // 分屏变宽后 onLayout 仍报旧值。1px 内抖动忽略,避免公式 WebView 重挂。
  // Android RN Text 在 stretch 宽度下测高正确;钉宽靠换 key 重挂文本,会让每条
  // agent 回复挂载两遍,所以只在 iOS 测宽。外层 stretch 两端保留,版面宽度一致。
  const measuresSettledWidth = pinContentWidth && Platform.OS === 'ios';
  // Group chats, threads and cloud companions render this body in a plain ScrollView;
  // LegendList row state throws there, so only list rows use the recycling hook.
  const useRowState = useRowStateHook();
  const [contentWidth, setContentWidth] = useRowState(0);
  const [nativeBodySize, setNativeBodySize] = useRowState({ width: 0, height: 0 });
  const [tableReadyRevision, setTableReadyRevision] = useRowState<string | null>(null);
  const [tableFailedRevision, setTableFailedRevision] = useRowState<string | null>(null);
  const bodyInstance = useId();
  const documentKey = richStateKey ?? markdownImageCacheKey ?? bodyInstance;
  const documentRevision = JSON.stringify([documentKey, text]);
  const currentDocumentRevision = useRef(documentRevision);
  useLayoutEffect(() => { currentDocumentRevision.current = documentRevision; }, [documentRevision]);
  const handleSettledWidthLayout = useCallback((event: LayoutChangeEvent) => {
    if (!measuresSettledWidth) return;
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setContentWidth((current) => nextSettledContentWidth(current, nextWidth));
  }, [measuresSettledWidth]);
  const pinSettledWidth = measuresSettledWidth && contentWidth > 0;
  const settledTextStyle = useMemo(() => pinSettledWidth
    ? [styles.messageText, { width: contentWidth }]
    : styles.messageText, [contentWidth, pinSettledWidth, styles.messageText]);
  const markdownParseRef = useRef<MobileMarkdownParseResult | null>(null);
  const markdownParse = useMemo(() => {
    const cached = cachedMobileMarkdownDocument(text);
    if (cached) return { result: cached, durationMs: 0, cached: true };
    const startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    const result = parseMobileMarkdownIncremental(text, markdownParseRef.current);
    const finishedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
    return {
      result,
      durationMs: Math.max(0, finishedAt - startedAt),
      cached: false,
    };
  }, [text]);
  useLayoutEffect(() => {
    markdownParseRef.current = markdownParse.result;
    if (__DEV__ || mobileDebugEnabled()) {
      if (markdownParse.cached) recordMobileMarkdownCacheHit();
      else recordMobileMarkdownParse(markdownParse.result, markdownParse.durationMs);
    }
    if (mobileDebugEnabled() && !markdownParse.cached) mobileDebugLog('debug', 'performance', 'markdown parsed', {
      durationMs: markdownParse.durationMs, incremental: markdownParse.result.incremental,
      reusedBlockCount: markdownParse.result.reusedBlockCount, parsedSourceUtf16Length: markdownParse.result.parsedSourceUtf16Length,
    });
  }, [markdownParse]);
  // Streaming text changes every flush; only a settled body is worth keeping for later mounts.
  useEffect(() => {
    if (!streaming && !markdownParse.cached) rememberMobileMarkdownDocument(text, markdownParse.result);
  }, [markdownParse, streaming, text]);
  const blocks = markdownParse.result.blocks;
  const measureTableBootstrap = Platform.OS === 'android' && androidTableSelection;
  const tableCandidate = measureTableBootstrap && selectionAllowed === true && !streaming
    && blocks.some(block => block.type === 'table') && supportsTableMessageDocument(blocks);
  const linkActivation = useMarkdownLinkActivation(tableCandidate, documentRevision);
  const tableFailed = tableFailedRevision === documentRevision;
  const mountTableDocument = tableCandidate && !tableFailed && nativeBodySize.width > 0 && nativeBodySize.height > 0;
  const showTableDocument = mountTableDocument && tableReadyRevision === documentRevision;
  // Let Android draw the WebView behind the readable native body: alpha zero can
  // leave an undrawn WebView when it takes over. A promoted table still follows
  // the available width so its hug bubble can grow after rotation or split view.
  const tableDocumentStyle: ViewStyle | undefined = !showTableDocument
    ? { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, overflow: 'hidden' }
    : pinContentWidth ? undefined : {
      width: Math.max(nativeBodySize.width, layout.markdownTableAvailableWidth), maxWidth: '100%',
    };
  // The native bootstrap remains readable until the document is ready, with
  // no selectable duplicate that could lose handles during this one promotion.
  const selectable = selectionAllowed && !(tableCandidate && !tableFailed);
  useLayoutEffect(() => {
    if (!mountTableDocument && tableReadyRevision !== null) setTableReadyRevision(null);
  }, [mountTableDocument, tableReadyRevision]);
  const tableReady = useCallback((ready: boolean) => {
    if (currentDocumentRevision.current !== documentRevision) return;
    setTableReadyRevision(previous => ready ? documentRevision : previous === documentRevision ? null : previous);
  }, [documentRevision]);
  const tableFailedToLoad = useCallback(() => {
    if (currentDocumentRevision.current !== documentRevision) return;
    setTableReadyRevision(null);
    setTableFailedRevision(documentRevision);
  }, [documentRevision]);
  const hasNestedLists = blocks.some(block => block.type === 'list_item' && (block.depth ?? 0) > 0);
  // Paragraph layout needs UIKit on iOS. Expanded nested replies use bounded
  // native runs instead of reintroducing the giant UITextView that blanked.
  const paragraphUsesIosTextView = allowIosUITextView || hasNestedLists;
  const managedImagePreviewUrl = useCallback((url: string) => !publicMediaOnly && resolveMarkdownMedia
    ? mobileMarkdownManagedImagePreviewUrl(
      url, chatFilePathContext?.workdir, markdownImageCacheKey,
      chatFilePathContext?.remoteHostId, chatFilePathContext?.sessionId,
    ) : null, [chatFilePathContext, markdownImageCacheKey, publicMediaOnly, resolveMarkdownMedia]);
  const imageRendersPreview = useCallback((inline: Extract<MobileMarkdownInline, { type: 'image' }>) =>
      isMobileMarkdownImageDirectUrl(inline.url) || managedImagePreviewUrl(inline.url) !== null, [managedImagePreviewUrl]);
  // 图片预览内嵌 View，不能放进 Android selectable Text 或 iOS UITextView。
  const inlinesSelectable = useCallback((inlines: readonly MobileMarkdownInline[]) => (
      selectable === true
    && !inlines.some((inline) => inline.type === 'image' && imageRendersPreview(inline))
  ), [imageRendersPreview, selectable]);
  // 正文 Markdown 图片(![](url) / 安全 <img>)点击后走既有媒体 payload 查看器,与附件图片同一条链路。
  const openMarkdownImage = useCallback((url: string, alt?: string) => {
    if (!onOpenPayload) return;
    // Match the scoped preview/gallery URL; outside-workdir chips remain
    // explicitly openable through the existing single-image fallback.
    const resolvedUrl = managedImagePreviewUrl(url) ?? mobileMarkdownImageUrlForWorkdir(
      url,
      chatFilePathContext?.workdir,
      markdownImageCacheKey,
      chatFilePathContext?.remoteHostId,
      chatFilePathContext?.sessionId,
    );
    if (!resolvedUrl) return;
    const title = mobileMarkdownImageTitle(resolvedUrl, alt);
    // http(s) 直连预览;xdt 系 scheme 非直连,ImageLightbox 经 remote-media resolver 取图。
    onOpenPayload(buildMediaPayload(
      { kind: 'image', url: resolvedUrl, title, previewable: isMobileMarkdownImageDirectUrl(resolvedUrl) },
      title,
    ));
  }, [
    chatFilePathContext?.remoteHostId,
    chatFilePathContext?.sessionId,
    chatFilePathContext?.workdir,
    markdownImageCacheKey,
    managedImagePreviewUrl,
    onOpenPayload,
  ]);
  const openMarkdownMedia = useMemo(() => onOpenPayload
    ? (url: string, title: string, kind: 'video') => {
      onOpenPayload(buildMediaPayload({ kind, url, title, previewable: false }, title));
    }
    : undefined, [onOpenPayload]);
  const renderManagedImage = useCallback((inline: Extract<MobileMarkdownInline, { type: 'image' }>) => {
    const url = managedImagePreviewUrl(inline.url);
    if (!url) return null;
    const size = mobileMarkdownInlineImageSize(inline);
    const label = mobileMarkdownImageTitle(url, inline.alt);
    return (
      <View style={size}>
        <MediaPreview
          key={url}
          layout={{ ...layout, imagePreviewWidth: size.width, imagePreviewHeight: size.height }}
          media={{ kind: 'image', url, title: label, previewable: false }}
          label={label}
          onOpen={onOpenPayload ? () => openMarkdownImage(inline.url, inline.alt) : undefined}
          onResolveRemoteMedia={resolveMarkdownMedia}
          usePreviewState={useRowState}
        />
      </View>
    );
  }, [layout, managedImagePreviewUrl, onOpenPayload, openMarkdownImage, resolveMarkdownMedia, useRowState]);
  // Preserve the inline renderer while streaming or unrelated task metadata
  // changes; referenced task title changes still refresh every affected chip.
  const sessionLinkTitles = useMarkdownSessionLinkTitles(text);
  const renderInlines = useCallback(
    (
      inlines: readonly MobileMarkdownInline[],
      SpanText?: typeof Text,
      baseStyle?: StyleProp<TextStyle>,
      keyPrefix?: string,
    ) =>
      inlines.map((inline, index) => renderInline(inline, index, styles, {
        baseStyle,
        groupExternalLinks,
        keyPrefix,
        onOpenImage: openMarkdownImage,
        renderManagedImage,
        onOpenMedia: openMarkdownMedia,
        onOpenSessionLink,
        publicMediaOnly,
        sessionLinkTitles,
        SpanText,
        streaming,
      })
    ),
    // renderInline also reads translated fallback labels. Invalidate completed
    // memoized text blocks when useTranslation refreshes its bound translator.
    [groupExternalLinks, onOpenSessionLink, openMarkdownImage, openMarkdownMedia, publicMediaOnly, renderManagedImage, sessionLinkTitles, streaming, styles, t],
  );
  const textRunGroupingOptions = useMemo(() => ({
    ...(Platform.OS === 'android' ? ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS : {}),
    ...(boundTextRuns || hasNestedLists && !allowIosUITextView ? ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS : {}),
    imageRendersPreview,
  }), [allowIosUITextView, boundTextRuns, hasNestedLists, imageRendersPreview]);
  // 连续纯文本块合并为 text_run，图片预览保持独立。
  // Android selectable Text 在超长原生文本视图里会偶发高度/滚动协商异常,长 run 分块
  // 后仍保留块内跨段选择。伙伴的 iOS 长消息展开也复用同一分块，避免巨型 UITextView。
  const groups = useMemo(
    () => groupMobileMarkdownSelectableBlocks(blocks, textRunGroupingOptions),
    [blocks, textRunGroupingOptions],
  );
  // iOS 的可选或段落排版根使用 UITextView 家族，其余场景保持 RN Text。
  const spanFor = useCallback((blockSelectable: boolean, paragraphLayout = false) =>
      (blockSelectable || paragraphLayout) && (allowIosUITextView || paragraphLayout) && Platform.OS === 'ios'
      ? MarkdownSelectableSpan
      : undefined, [allowIosUITextView]);
  // 文本运行组:连续纯文本块(段落/标题/列表项)合进同一个原生文本视图,
  // 原生选择手柄即可横跨段落(单个 text view 是 iOS/Android 原生选择的天然边界)。
  // 段间距用「lineHeight = markdownBodyGap 的空行 span」还原:原生文本树内没有块级 gap 可用,
  // 一个高度恰为 gap 的空行在视觉上与原块间距一致。由单块切出的 continuation 不插间距。
  // 列表项保留同一原生文本树，通过段落缩进让自动换行仍留在当前层级。
  const renderTextRunBlock = useCallback((block: MobileMarkdownBlock, leadingGap: boolean): ReactNode => {
    if (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'list_item') return null;
    const runSelectable = selectable === true;
    const RunSpan = spanFor(runSelectable, hasNestedLists) ?? Text;
    const spans: ReactNode[] = [];
    if (leadingGap) {
      spans.push(
        <RunSpan key={`${block.key}:gap`} style={{ lineHeight: layout.markdownBodyGap }}>
          {'\n\n'}
        </RunSpan>,
      );
    }
    const baseStyle: StyleProp<TextStyle> = block.type === 'heading'
      ? [styles.markdownHeading, headingSizeStyle(styles, block.level)]
      : styles.messageText;
    const content: ReactNode[] = [];
    if (block.type === 'list_item' && !('textRunContinuation' in block && block.textRunContinuation)) {
      content.push(
        <RunSpan key={`${block.key}:marker`} style={[styles.messageText, styles.markdownListMarkerInline]}>
          {mobileMarkdownListMarkerText(block)}
        </RunSpan>,
      );
    }
    content.push(...renderInlines(block.inlines, spanFor(runSelectable, hasNestedLists), baseStyle, block.key));
    if (block.type === 'list_item' && (block.depth ?? 0) > 0) {
      spans.push(<MarkdownListParagraph key={`${block.key}:paragraph`}
        indent={(block.depth ?? 0) * styles.messageText.fontSize}
        continuation={'textRunContinuation' in block && block.textRunContinuation === true}>
        {content}
      </MarkdownListParagraph>);
    } else spans.push(...content);
    return spans;
  }, [hasNestedLists, layout.markdownBodyGap, renderInlines, selectable, spanFor, styles]);
  const renderTextRun = (group: Extract<MobileMarkdownBlockGroup, { type: 'text_run' }>): ReactNode => {
    const runSelectable = selectable === true;
    return (
      <MarkdownSelectableText
        allowIosUITextView={paragraphUsesIosTextView}
        paragraphLayout={hasNestedLists}
        alignmentTextStyles={group.blocks.map((block) => block.type === 'heading'
          ? headingSizeStyle(styles, block.level)
          : styles.messageText)}
        key={`${group.key}:${pinSettledWidth ? contentWidth : 'hug'}`}
        selectable={runSelectable}
        style={settledTextStyle}
        testID="message.markdownTextRun"
      >
        {group.blocks.map((block, index) => (
          <MarkdownBlockContent
            key={block.key}
            block={block}
            leadingGap={index > 0 && !block.textRunContinuation}
            renderBlock={renderTextRunBlock}
          />
        ))}
      </MarkdownSelectableText>
    );
  };
  const renderSingleBlock = useCallback((block: MobileMarkdownBlock): ReactNode => {
    // Only text_run groups are bounded. Code, quotes and table cells retain
    // the stable RN Text fallback in expanded long companion messages.
    const singleBlockAllowsIosUITextView = allowIosUITextView && !boundTextRuns;
    const singleBlockSpanFor = (blockSelectable: boolean) => blockSelectable && singleBlockAllowsIosUITextView
      ? spanFor(blockSelectable)
      : undefined;
    if (block.type === 'mermaid') {
      // 内联图表按「图片」形态呈现:无卡片 chrome、无标签文字、无按钮,
      // 就是一块圆角图表;点击任意位置打开沉浸式全屏详情(透明 Pressable
      // 盖住整块——WebView 会吞掉触摸事件,不盖层拿不到点击)。
      return (
        <View key={block.key} testID="message.mermaidPreviewButton">
          <ViewabilityGatedMermaidDiagram source={block.text} testID="message.mermaidDiagram" />
          {onOpenPayload ? (
            <Pressable
              accessibilityLabel={t('message.renderer.openDiagramDetail')}
              accessibilityRole="button"
              onPress={() => onOpenPayload(buildMermaidPayload(block.text))}
              style={StyleSheet.absoluteFill}
              testID="message.mermaidPreviewTap"
            />
          ) : null}
        </View>
      );
    }
    if (block.type === 'math') {
      // display 公式:WebView + KaTeX(形态对齐 mermaid 块,无 chip 卡壳——
      // 公式在视觉上是正文的一部分,背景与气泡底色一致)。
      return (
        <ViewabilityGatedMathFormula
          key={block.key}
          source={block.text}
          testID="message.mathFormula"
        />
      );
    }
    if (block.type === 'code') {
      // 围栏代码在气泡内换行,不用横向 ScrollView:后者在展开长用户消息时
      // 会按未折行内容报出超高,气泡巨幅空白并把每行裁在右侧圆角外。
      const showCodeCopyButton = codeCopyEnabled && block.text.trim().length > 0;
      return (
        <View key={block.key} style={styles.markdownCodeFrame}>
          <View
            style={[
              styles.markdownCodeContent,
              {
                paddingHorizontal: layout.codePaddingHorizontal,
                paddingBottom: layout.codePaddingVertical,
                paddingTop: layout.codePaddingVertical,
              },
              showCodeCopyButton && styles.markdownCodeContentWithCopy,
            ]}
          >
            <HighlightedCodeText
              SpanComponent={spanFor(selectable === true && singleBlockAllowsIosUITextView) ?? Text}
              allowIosUITextView={singleBlockAllowsIosUITextView}
              language={block.language}
              selectable={selectable === true}
              styles={styles}
              text={block.text}
            />
          </View>
          {showCodeCopyButton ? (
              <MarkdownBlockCopyButton text={block.text} />
            ) : null}
        </View>
      );
    }
    if (block.type === 'carousel') {
      return (
        <View key={block.key} style={styles.markdownCodeFrame}>
          <View style={styles.markdownBody}>
            {block.slides.flatMap((slide, slideIndex) =>
              slide.map((child) =>
                renderSingleBlock({ ...child, key: `${block.key}:${slideIndex}:${child.key}` }),
              ),
            )}
          </View>
        </View>
      );
    }
    if (block.type === 'heading') {
      const headingStyle = [
        styles.markdownHeading,
        headingSizeStyle(styles, block.level),
      ];
      const headingSelectable = inlinesSelectable(block.inlines);
      return (
        <MarkdownSelectableText
          allowIosUITextView={singleBlockAllowsIosUITextView}
          key={block.key}
          selectable={headingSelectable}
          style={headingStyle}
          testID="message.markdownHeading"
        >
          {renderInlines(block.inlines, singleBlockSpanFor(headingSelectable), headingStyle)}
        </MarkdownSelectableText>
      );
    }
    if (block.type === 'blockquote') {
      return (
        <View key={block.key} style={styles.markdownQuote} testID="message.markdownQuote">
          <MarkdownSelectableText
            allowIosUITextView={singleBlockAllowsIosUITextView}
            selectable={inlinesSelectable(block.inlines)}
            style={[styles.messageText, styles.markdownQuoteText]}
          >
            {renderInlines(block.inlines, singleBlockSpanFor(inlinesSelectable(block.inlines)))}
          </MarkdownSelectableText>
        </View>
      );
    }
    if (block.type === 'list_item') {
      const task = typeof block.checked === 'boolean';
      return (
        <View
          key={block.key}
          style={[styles.markdownListRow, { gap: layout.markdownListGap, paddingLeft: (block.depth ?? 0) * styles.messageText.fontSize }]}
          testID={task ? 'message.markdownTaskItem' : undefined}
        >
          <Text style={[
            styles.markdownListMarker,
            { width: layout.markdownListMarkerWidth * (styles.messageText.fontSize / typeScale.bodyLarge) },
            task && styles.markdownTaskMarker,
          ]}>
            {task ? block.checked ? '✓' : ''
                : mobileMarkdownListMarkerText(block).trim()}
          </Text>
          <MarkdownSelectableText
            allowIosUITextView={singleBlockAllowsIosUITextView}
            selectable={inlinesSelectable(block.inlines)}
            style={[styles.messageText, styles.markdownListText]}
          >
            {renderInlines(block.inlines, singleBlockSpanFor(inlinesSelectable(block.inlines)))}
          </MarkdownSelectableText>
        </View>
      );
    }
    if (block.type === 'table') {
      const columnWidths = buildMobileMarkdownTableColumnWidths({
        header: block.header,
        rows: block.rows,
        availableWidth: layout.markdownTableAvailableWidth,
        minWidth: layout.markdownTableCellMinWidth,
        linkText: groupExternalLinks ? groupExternalLinkText : undefined,
      });
      return (
        <View key={block.key} style={styles.markdownTableScroll}>
          <ScrollView
            horizontal
            style={styles.markdownTableScroll}
            testID="message.markdownTable"
          >
            <View style={styles.markdownTable}>
              <View style={[styles.markdownTableRow, styles.markdownTableHeaderRow]}>
                {columnWidths.map((columnWidth, index) => {
                  const cell = block.header[index] ?? [];
                  return (
                    <MarkdownSelectableText
                      adjustVerticalAlignment={false}
                      allowIosUITextView={singleBlockAllowsIosUITextView}
                      key={`${block.key}:th:${index}`}
                      selectable={inlinesSelectable(cell)}
                      style={[
                        styles.markdownTableCell,
                        { width: columnWidth },
                        styles.markdownTableHeaderCell,
                      ]}
                    >
                      {renderInlines(cell, singleBlockSpanFor(inlinesSelectable(cell)), [styles.markdownTableCell, styles.markdownTableHeaderCell])}
                    </MarkdownSelectableText>
                  );
                })}
              </View>
              {block.rows.map((row) => (
                <View key={row.key} style={styles.markdownTableRow}>
                  {columnWidths.map((columnWidth, index) => {
                    const cell = row.cells[index] ?? [];
                    return (
                      <MarkdownSelectableText
                        adjustVerticalAlignment={false}
                        allowIosUITextView={singleBlockAllowsIosUITextView}
                        key={`${row.key}:td:${index}`}
                        selectable={inlinesSelectable(cell)}
                        style={[styles.markdownTableCell, { width: columnWidth }]}
                      >
                        {renderInlines(cell, singleBlockSpanFor(inlinesSelectable(cell)), styles.markdownTableCell)}
                      </MarkdownSelectableText>
                    );
                  })}
                </View>
              ))}
            </View>
          </ScrollView>
          {codeCopyEnabled && !streaming ? (
            <MarkdownBlockCopyButton kind="table" text={mobileMarkdownTableToTsv(block)} />
          ) : null}
        </View>
      );
    }
    return (
      <MarkdownSelectableText
        allowIosUITextView={singleBlockAllowsIosUITextView}
        key={`${block.key}:${pinSettledWidth ? contentWidth : 'hug'}`}
        selectable={inlinesSelectable(block.inlines)}
        style={settledTextStyle}
      >
        {renderInlines(block.inlines, singleBlockSpanFor(inlinesSelectable(block.inlines)))}
      </MarkdownSelectableText>
    );
  }, [allowIosUITextView, boundTextRuns, codeCopyEnabled, contentWidth, inlinesSelectable, layout, onOpenPayload, pinSettledWidth, renderInlines, selectable, settledTextStyle, spanFor, streaming, styles, t]);
  return <MarkdownLinkActivationContext.Provider value={linkActivation}>
    <View
      collapsable={false}
      onLayout={measuresSettledWidth || measureTableBootstrap ? event => {
        if (measuresSettledWidth) handleSettledWidthLayout(event);
        if (measureTableBootstrap && !showTableDocument) {
          const { width, height: rawHeight } = event.nativeEvent.layout;
          const height = Math.ceil(rawHeight);
          if (width > 0 && height > 0) {
            setNativeBodySize(previous => previous.width === width && previous.height === height ? previous : { width, height });
          }
        }
      } : undefined}
      style={[
        styles.markdownBody,
        { maxWidth: '100%' },
        pinContentWidth ? { alignSelf: 'stretch' } : null,
      ]}
      testID="message.markdownBody"
    >
      {tableCandidate && tableFailed ? <ErrorNotice message={t('message.renderer.tableSelectionUnavailable')}
        actions={<MessageListActionButton accessibilityLabel={t('message.renderer.retryPreview')}
          onPress={() => setTableFailedRevision(null)}>
          <Text style={styles.payloadOpenButtonText}>{t('message.renderer.retryPreview')}</Text>
        </MessageListActionButton>} /> : null}
      {mountTableDocument ? <View pointerEvents={showTableDocument ? 'auto' : 'none'}
        accessibilityElementsHidden={!showTableDocument}
        importantForAccessibility={showTableDocument ? 'auto' : 'no-hide-descendants'}
        style={tableDocumentStyle}>
        <TableMessageDocument documentKey={documentKey} text={text} blocks={blocks} layout={layout}
          initialHeight={nativeBodySize.height} selectable={selectionAllowed} streaming={streaming}
          codeCopyEnabled={codeCopyEnabled} onOpenSessionLink={onOpenSessionLink}
          onReadyChange={tableReady} onFailure={tableFailedToLoad} />
      </View> : null}
      {!showTableDocument ? (
      <View
        collapsable={false}
        style={[
          pinSettledWidth ? { width: contentWidth, maxWidth: '100%' } : null,
          mountTableDocument ? { zIndex: 1, backgroundColor: tableFallbackBackground ?? colors.surface } : null,
        ]}
      >
      {groups.flatMap((group, groupIndex) => {
        const renderedGroup = group.type === 'text_run'
          ? (
              renderTextRun(group)
            ) : (
              <MarkdownBlockContent key={group.key} block={group.block} renderBlock={renderSingleBlock} />
            );
        if (groupIndex === 0 || isTextRunContinuationGroup(group)) {
          return [renderedGroup];
        }
        return [
          <View key={`${group.key}:body-gap`} style={{ height: layout.markdownBodyGap }} />,
          renderedGroup,
        ];
      })}
      </View>
      ) : null}
    </View>
  </MarkdownLinkActivationContext.Provider>;
}

/**
 * 「下划线 ⇔ 可点」的**唯一判据**(DESIGN.md §14.5 规则①要求双向成立:可点的一定有
 * 下划线,有下划线的一定可点)。onPress 缺席时不给 `markdownLink`,所以在结构上
 * 无法造出「有下划线却点不动」的元素。
 *
 * 为什么要收成一处:PR #1144 的两轮 review 各捉到一个反例(文件阅读器的会话 chip、
 * 以及同一面上本就带下划线 + pointer 的图片 chip),根因都是「加不加下划线」与
 * 「有没有 onPress」在各自的分支里独立决定 —— 判据分散必然漂移。本文件的会话 chip /
 * 图片 chip 的 onPress 也是条件式的(handler 由上层可选注入),同款隐患成立。
 *
 * 所有可点 inline 一律经此取样式,**不要在 case 分支里直接写 `styles.markdownLink`**
 * (chatPathCandidate.test.ts 有源码级守卫钉住这条)。路径 chip 不走这里:它的可点性
 * 由 ChatPathChipSpan 的 `lit` 单点裁决,同样是「一个判据」。
 */
function clickableInlineStyle(
  styles: ReturnType<typeof makeStyles>,
  onPress: undefined | (() => void),
  base: StyleProp<TextStyle>,
  extra?: StyleProp<TextStyle>,
): StyleProp<TextStyle> {
  return [base, onPress ? underlineDecoration(styles, base, styles.markdownLink) : undefined, extra];
}

/**
 * 可点下划线与外层删除线共存:RN 的 textDecorationLine 是单值,后叠的 underline 会盖掉
 * `~~链接~~` 的 line-through。base 已带删除线时改用合并值,两条线都画。
 */
function underlineDecoration(
  styles: ReturnType<typeof makeStyles>,
  base: StyleProp<TextStyle>,
  underline: StyleProp<TextStyle>,
): StyleProp<TextStyle> {
  return StyleSheet.flatten(base)?.textDecorationLine === 'line-through'
    ? [underline, styles.markdownUnderlineStrike]
    : underline;
}

function markdownMarkStyle(
  styles: ReturnType<typeof makeStyles>,
  mark: MobileMarkdownInlineMark,
): StyleProp<TextStyle> {
  if (mark === 'strong') return styles.markdownStrong;
  if (mark === 'emphasis') return styles.markdownEmphasis;
  return styles.markdownStrike;
}

/** 本地路径链接形态的路径 chip 包装:candidate 按 url memo,保证引用稳定——
 *  renderInline 是普通函数,若在其内直接 classify 会每次 render 产新对象,
 *  击穿 ChatPathChipSpan 的 memo/effect 依赖,unknown verdict(不落缓存)的
 *  chip 会随重渲染熄灭再点亮地闪烁(bot review 实捉,规则 7)。 */
function LinkPathChipSpan({
  url,
  display,
  bare,
  baseStyle,
  SpanText,
  styles,
  streaming,
}: {
  url: string;
  display: string;
  /** 正文裸写的路径(非作者手写的 `[label](url)`),决定点亮后是否套等宽 chip。 */
  bare?: boolean;
  baseStyle?: StyleProp<TextStyle>;
  SpanText: typeof Text;
  styles: ReturnType<typeof makeStyles>;
  streaming?: boolean;
}) {
  const candidate = useMemo(() => classifyChatPathLinkTarget(url), [url]);
  // 点亮后是否套等宽 chip,按 DESIGN.md §14.5 的落地推论分三档(与桌面
  // shouldRenderCodeReferenceLabel 的分流一一对应):
  //   - 正文裸写的路径 → **不套**。它的未点亮态是普通正文,套上会让同一句里点亮的
  //     `src/a.ts` 与未点亮的 `src/b.ts` 在字体、底色、下划线三处齐变。
  //   - 作者手写、label 读起来是文件引用(`[README.md](path)`)→ **套**。那是作者的
  //     排版意图,对齐桌面 FileTargetChip。
  //   - 作者手写、散文 label(`[看这份规则](path)`)→ 不套,对齐桌面 ResolvedLocalLink。
  const codeStyled = useMemo(
    () => !bare && candidate !== null && chatPathLabelReadsAsFileReference(display, candidate, url),
    [bare, candidate, display, url],
  );
  return (
    <ChatPathChipSpan
      candidate={candidate}
      explicitLink={!bare}
      chipStyle={
        codeStyled
          ? [baseStyle, styles.markdownInlineCode, underlineDecoration(styles, baseStyle, styles.markdownPathChip)]
          : [baseStyle, underlineDecoration(styles, baseStyle, styles.markdownPathChip)]
      }
      display={display}
      // 未点亮一律回落正文样式(与桌面一致:未解析的 local-candidate 渲染成纯 span)。
      plainStyle={baseStyle}
      SpanText={SpanText}
      streaming={streaming}
    />
  );
}

/** inline code 形态的路径 chip 包装:候选判定 + code 底色样式。 */
function InlineCodePathSpan({
  text,
  baseStyle,
  SpanText,
  styles,
  streaming,
}: {
  text: string;
  baseStyle?: StyleProp<TextStyle>;
  SpanText: typeof Text;
  styles: ReturnType<typeof makeStyles>;
  streaming?: boolean;
}) {
  const candidate = useMemo(() => classifyInlineCodePathCandidate(text), [text]);
  return (
    <ChatPathChipSpan
      candidate={candidate}
      chipStyle={[baseStyle, styles.markdownInlineCode, underlineDecoration(styles, baseStyle, styles.markdownPathChip)]}
      display={text}
      plainStyle={[baseStyle, styles.markdownInlineCode]}
      SpanText={SpanText}
      streaming={streaming}
    />
  );
}

function renderInline(
  inline: MobileMarkdownInline,
  index: number,
  styles: ReturnType<typeof makeStyles>,
  ctx: {
    groupExternalLinks?: 'interactive' | 'static';
    /** text_run 合并树里,每个 span 都要自带块级基础样式(扁平两级 flatten 不做深层继承)。 */
    baseStyle?: StyleProp<TextStyle>;
    /** text_run 合并树里多个块共父,key 需要块级前缀防冲突。 */
    keyPrefix?: string;
    onOpenImage?: (url: string, alt?: string) => void;
    renderManagedImage?: (inline: Extract<MobileMarkdownInline, { type: 'image' }>) => ReactNode;
    onOpenMedia?: (url: string, title: string, kind: 'video') => void;
    onOpenPayload?: (payload: MessagePayload) => void;
    onOpenSessionLink?: (url: string) => void;
    publicMediaOnly?: boolean;
    sessionLinkTitles?: Readonly<Record<string, string>>;
    /** 块可选中且 iOS 时为 MarkdownSelectableSpan(嵌套进 UITextView 原生树);缺省 RN Text。 */
    SpanText?: typeof Text;
    /** 消息流式中:文件 chip 层跳过远端验证(半截路径不发 stat)。 */
    streaming?: boolean;
  } = {},
): ReactNode {
  // 强调里的链接 / 代码等:外层强调样式叠进 baseStyle,其余照常渲染(span 平铺,不嵌套)。
  if (inline.marks?.length) {
    return renderInline({ ...inline, marks: undefined }, index, styles, {
      ...ctx,
      baseStyle: [ctx.baseStyle, ...inline.marks.map((mark) => markdownMarkStyle(styles, mark))],
    });
  }
  // Only interactive spans need the share-row cancellation context. Plain
  // formatting must not subscribe thousands of nodes to that gesture scope.
  const SpanText = ctx.SpanText ?? MessageBodyText;
  const StaticSpan = ctx.SpanText === MarkdownSelectableSpan ? UITextView : (ctx.SpanText ?? Text);
  const openImage = ctx.onOpenImage ?? (ctx.onOpenPayload
    ? (url: string, alt?: string) => {
        const title = mobileMarkdownImageTitle(url, alt);
        ctx.onOpenPayload?.(buildMediaPayload(
          { kind: 'image', url, title, previewable: isMobileMarkdownImageDirectUrl(url) },
          title,
        ));
      }
    : undefined);
  const spanKey = (suffix: string) =>
    ctx.keyPrefix ? `${ctx.keyPrefix}:${suffix}` : suffix;
  switch (inline.type) {
    case 'text':
      // RN inherits the enclosing text style; native selectable spans still
      // carry explicit block styles because their flattening contract differs.
      return !ctx.SpanText && !ctx.baseStyle
        ? inline.text
        : <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`text:${index}`)} style={ctx.baseStyle}>{inline.text}</StaticSpan>;
    case 'link': {
      if (inline.managedMediaKind) {
        const mediaKind = inline.managedMediaKind;
        const openManagedMedia = ctx.onOpenMedia && !ctx.publicMediaOnly
          ? () => ctx.onOpenMedia?.(inline.url, inline.text, mediaKind)
          : undefined;
        return (
          <SpanText
            key={spanKey(`media-link:${index}:${inline.url}`)}
            onPress={openManagedMedia}
            style={clickableInlineStyle(styles, openManagedMedia, ctx.baseStyle)}
          >
            {inline.text}
          </SpanText>
        );
      }
      const settingsTarget = parseSettingsNavigationUrl(inline.url);
      if (settingsTarget) return <SettingsLinkSpan key={spanKey(`settings:${index}:${inline.url}`)} target={settingsTarget}
        label={inline.text} SpanText={SpanText} style={clickableInlineStyle(styles, () => {}, ctx.baseStyle)} />;
      const session = parseSessionDeepLinkUrl(inline.url);
      if (session) {
        return (
          <MarkdownSessionLinkSpan
            baseStyle={ctx.baseStyle}
            inline={inline}
            key={spanKey(`session-link:${index}:${inline.url}`)}
            onOpenSessionLink={ctx.onOpenSessionLink}
            session={session}
            sessionLinkTitles={ctx.sessionLinkTitles}
            SpanText={SpanText}
            styles={styles}
          />
        );
      }
      // 非 session 的 Cindy 深链(project 等,双 scheme:cindy 主 + xdt-maker
      // 兼容存量;桌面端粘贴 chip 化后按 `[标题](深链)` / 裸链接发送):手机端
      // 没有对应跳转目标,渲染 label 纯文本;绝不落 Linking.openURL(这些
      // scheme 未注册到手机 OS,openURL 必失败,还会在部分 Android 上弹系统
      // 报错)。裸项目链接(text === url,侧边栏复制的无标题形态)推导目录名
      // 展示,不给用户看 percent-encoded 原串(review P2)。
      if (isCindyDeepLinkUrl(inline.url)) {
        const explicitLabel =
          inline.text.trim() && inline.text.trim() !== inline.url ? inline.text.trim() : null;
        const projectTarget = explicitLabel ? null : parseProjectDeepLinkUrl(inline.url);
        const display =
          explicitLabel
          ?? (projectTarget ? projectDisplayName(projectTarget.workingDir) : inline.url);
        return (
          <SpanText maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`xdt-link:${index}:${inline.url}`)} style={ctx.baseStyle}>
            {display}
          </SpanText>
        );
      }
      // 本地路径链接([README.md](/abs/README.md:17)):走文件 chip 链路——
      // 存在则点亮进预览/文件浏览器,不存在/未验证只显示 label 纯文本,
      // 绝不落 Linking.openURL(本地路径交给系统必失败)。此处 classify 只做
      // 分支判定(廉价纯函数),对象引用不下传;组件内按 url 重新 memo 一份。
      if (classifyChatPathLinkTarget(inline.url)) {
        return (
          <LinkPathChipSpan
            key={spanKey(`path-link:${index}:${inline.url}`)}
            bare={inline.bare}
            baseStyle={ctx.baseStyle}
            display={inline.text}
            SpanText={SpanText}
            streaming={ctx.streaming}
            styles={styles}
            url={inline.url}
          />
        );
      }
      // onPress 与下划线取同一个值,不可能一边有一边没有。
      const openExternalUrl = () => {
        void Linking.openURL(inline.url).catch(() => undefined);
      };
      if (ctx.groupExternalLinks && /^https?:\/\//i.test(inline.url)) {
        const display = groupExternalLinkDisplay(inline);
        const onPress = ctx.groupExternalLinks === 'interactive' ? openExternalUrl : undefined;
        return (
          <SpanText key={spanKey(`link:${index}:${inline.url}`)} onPress={onPress}
            style={clickableInlineStyle(styles, onPress, ctx.baseStyle, display.github ? styles.sessionLinkChipText : undefined)}>
            {display.text}
          </SpanText>
        );
      }
      return (
        <MailLinkSpan
          key={spanKey(`link:${index}:${inline.url}`)}
          url={inline.url}
          SpanText={SpanText}
          style={clickableInlineStyle(styles, openExternalUrl, ctx.baseStyle)}
        >
          {inline.text}
        </MailLinkSpan>
      );
    }
    case 'strong':
      return <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`strong:${index}`)} style={[ctx.baseStyle, styles.markdownStrong]}>{inline.text}</StaticSpan>;
    case 'emphasis':
      return <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`em:${index}`)} style={[ctx.baseStyle, styles.markdownEmphasis]}>{inline.text}</StaticSpan>;
    case 'code':
      if (!classifyInlineCodePathCandidate(inline.text)) {
        return <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`code:${index}`)} style={[ctx.baseStyle, styles.markdownInlineCode]}>{inline.text}</StaticSpan>;
      }
      return (
        <InlineCodePathSpan
          key={spanKey(`code:${index}`)}
          baseStyle={ctx.baseStyle}
          SpanText={SpanText}
          streaming={ctx.streaming}
          styles={styles}
          text={inline.text}
        />
      );
    case 'strikethrough':
      return <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`strike:${index}`)} style={[ctx.baseStyle, styles.markdownStrike]}>{inline.text}</StaticSpan>;
    case 'math': {
      const mathSegments = tokenizeInlineMath(inline.text);
      const baseFontSize = StyleSheet.flatten(ctx.baseStyle)?.fontSize ?? styles.messageText.fontSize;
      const subFontSize =
        baseFontSize <= typeScale.bodySmall
          ? typeScale.micro
          : baseFontSize <= typeScale.subtitle
            ? typeScale.caption
            : typeScale.footnote;
      return (
        <StaticSpan maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} key={spanKey(`math:${index}`)} style={ctx.baseStyle}>
          {mathSegments.map((segment, segIndex) => (
            <StaticSpan
              maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
              key={spanKey(`math:${index}:${segIndex}`)}
              style={[
                ctx.baseStyle,
                segment.kind === 'var'
                  ? styles.markdownMathVar
                  : segment.kind === 'sup'
                    ? styles.markdownMathSup
                    : segment.kind === 'sub'
                      ? [segment.italic ? styles.markdownMathVar : styles.markdownMathText, { fontSize: subFontSize }]
                      : styles.markdownMathText,
              ]}
            >
              {segment.text}
            </StaticSpan>
          ))}
        </StaticSpan>
      );
    }
    case 'image': {
      const direct = isMobileMarkdownImageDirectUrl(inline.url);
      const managedPreview = !ctx.publicMediaOnly && ctx.renderManagedImage?.(inline);
      if (managedPreview) {
        return (
          <Text key={spanKey(`image:${index}:${inline.url}`)} testID="message.markdownManagedImage">{managedPreview}</Text>
        );
      }
      // openImage 由上层可选注入 → 缺席时 chip 不可点,下划线也必须跟着不加
      // (clickableInlineStyle 保证两者同源)。
      const onPress = openImage && (direct || !ctx.publicMediaOnly)
        ? () => openImage(inline.url, inline.alt)
        : undefined;
      // 缺少路径上下文时保留文字入口；合法受管图由上面的 MediaPreview 取件。
      if (!direct) {
        const imageChipText = inline.alt
          ? mobileMarkdownImageAltChipText(inline.alt)
          : i18n.t('message.renderer.imageFallbackTitle');
        return (
          <SpanText
            key={spanKey(`image:${index}:${inline.url}`)}
            onPress={onPress}
            style={clickableInlineStyle(styles, onPress, ctx.baseStyle)}
            testID="message.markdownInlineImageChip"
          >
            {imageChipText}
          </SpanText>
        );
      }
      // 直连图统一按缩略图形态渲染(无法预知原图比例,cover 裁切 + 封顶尺寸),流式与完成态同一条路径;点按走全屏查看原图。
      // Android 不支持 <Text> 直接内嵌 <Image>(不渲染/行为未定义),用「Text 内嵌显式尺寸 View 包 Image」
      // 的形态承载(RN 对 Text 内嵌 View 双端支持,要求显式尺寸;规则 15,Android 真机待验证)。
      const size = mobileMarkdownInlineImageSize(inline);
      return (
        <Text
          key={`image:${index}:${inline.url}`}
          onPress={onPress}
          testID="message.markdownInlineImage"
        >
          <View style={size}>
            <MessageLoadingImage
              accessibilityLabel={inline.alt || i18n.t('message.renderer.imageFallbackTitle')}
              contentFit="cover"
              recyclingKey={inline.url}
              source={{ uri: inline.url }}
              style={[styles.markdownInlineImage, size]}
            />
          </View>
        </Text>
      );
    }
  }
}

function MarkdownSessionLinkSpan({
  baseStyle,
  inline,
  onOpenSessionLink,
  session,
  sessionLinkTitles,
  SpanText,
  styles,
}: {
  baseStyle?: StyleProp<TextStyle>;
  inline: Extract<MobileMarkdownInline, { type: 'link' }>;
  onOpenSessionLink?: (url: string) => void;
  session: SessionDeepLinkTarget;
  sessionLinkTitles?: Readonly<Record<string, string>>;
  SpanText: typeof Text;
  styles: ReturnType<typeof makeStyles>;
}) {
  const link = useMarkdownSessionLink({ inline, session, sessionLinkTitles, onOpenSessionLink });
  const companion = useContext(CompanionChatContext).active;
  const taskReference = companion && !session.messageClientId;
  // Android's selection menu reads the paragraph text; an inline View contributes only a placeholder.
  if (taskReference && Platform.OS !== 'android') {
    return <CompanionTaskLinkSpan title={link.title} onPress={link.onPress}
      nativeSpan={SpanText === MarkdownSelectableSpan} baseStyle={baseStyle} styles={styles} />;
  }
  return (
    <SpanText onPress={link.onPress}
      style={clickableInlineStyle(styles, link.onPress, baseStyle, taskReference ? styles.taskReference : styles.sessionLinkChipText)}>
      {link.text}
    </SpanText>
  );
}

function CompanionTaskLinkSpan({ title, onPress, nativeSpan, baseStyle, styles }: {
  title: string;
  onPress?: () => void;
  nativeSpan: boolean;
  baseStyle?: StyleProp<TextStyle>;
  styles: ReturnType<typeof makeStyles>;
}) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const maxWidth = Math.min(240, width * 0.55);
  if (nativeSpan) {
    return (
      <MarkdownSelectableSpan
        referenceChipMaxWidth={maxWidth}
        referenceChipBorderColor={colors.border}
        accessibilityRole={onPress ? 'link' : undefined}
        onPress={onPress}
        style={clickableInlineStyle(styles, onPress, baseStyle, styles.taskReference)}
      >{title}</MarkdownSelectableSpan>
    );
  }
  return <InlineReferenceChip label={title} icon={<CornerDownRight size={iconSize.sm} color={colors.textPrimary} />}
    maxWidth={maxWidth} onPress={onPress} underline />;
}

/** The caller selects this once for the strip's lifetime: recycled rows use list state,
 * while ordinary ScrollView children use React state. Keep the choice fixed while mounted. */
type MediaPreviewStateHook = <T>(initial: T | (() => T)) => readonly [T, Dispatch<SetStateAction<T>>];

/** 用户消息的附件条(图片缩略图 + 文件 chip);群聊时间线复用同一实现。 */
export function AttachmentStrip({
  attachments,
  messageKey,
  clientId,
  getImagePreview,
  align,
  layout,
  onOpen,
  onOpenFile,
  onImageError,
  imageReloadKeys,
  onResolveRemoteMedia,
  usePreviewState = useRecyclingState,
  imageRow = false,
}: {
  attachments: readonly NormalizedAttachment[];
  messageKey: string;
  clientId?: string;
  getImagePreview?: GetSentMessageImagePreview;
  align: 'left' | 'right';
  layout: MessageContentLayout;
  onOpen?: (payload: MessagePayload) => void;
  /** Index within this strip's file chips, for callers that resolve files by ID on tap. */
  onOpenFile?: (index: number) => void;
  /** Index within this strip's images, for owners that refresh short-lived authorization. */
  onImageError?: (index: number) => void;
  /** Reset only the failed image when authorization returns the same URL. */
  imageReloadKeys?: readonly number[];
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  usePreviewState?: MediaPreviewStateHook;
  /**
   * Images as one row of equal-height tiles (the task message layout, same as Desktop
   * UserMessage). Other callers retain their attachment layout.
   */
  imageRow?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  // 订阅本地缩略兜底版本:hydrate / 新注册落盘后,已渲染的 cindy-oss-attach:// 气泡
  // 自动从占位卡切到本地图(返回值不消费,订阅本身驱动重渲染)。
  useSentAttachmentThumbsVersion();
  const fileContext = useContext(ChatFilePathContext);
  const { imageAttachments, fileAttachments } = partitionMessageAttachments(attachments.map((attachment) =>
    svgAttachmentForDisplay(attachment, fileContext?.workdir, messageKey, fileContext?.remoteHostId, fileContext?.sessionId),
  ));
  const alignStyle = align === 'right' ? styles.attachmentStripRight : styles.attachmentStripLeft;
  const tileHeight = imageRow && imageAttachments.length > 0 ? userImageTileHeight(imageAttachments.length) : undefined;
  const imageNodes = imageAttachments.map((item, index) => (
    <MediaPreview
      key={`${item.kind}:${item.cacheKey ?? item.uri ?? item.name}:${index}:${imageReloadKeys?.[index] ?? 0}`}
      label={item.name}
      layout={layout}
      media={{
        kind: 'image',
        url: item.uri ?? '',
        previewable: item.previewable,
        ...(item.cacheKey ? { cacheKey: item.cacheKey } : {}),
      }}
      localPreview={clientId ? getImagePreview?.(clientId, index, item.name, undefined, item.sha256, item.uri) : undefined}
      onOpen={onOpen ? () => onOpen(buildAttachmentPayload(applySentAttachmentThumbOverlay(item))) : undefined}
      onResolveRemoteMedia={onResolveRemoteMedia}
      onImageError={onImageError ? () => onImageError(index) : undefined}
      variant="attachment"
      tileHeight={tileHeight}
      usePreviewState={usePreviewState}
    />
  ));

  return (
    <View style={[styles.attachmentStrip, alignStyle, { gap: layout.attachmentGap }]}>
      {/* 图片附件对齐桌面版 UserImageStrip:一行等高磁贴,行高按张数 176/132/104pt,宽度随比例
          夹在 0.7–2.4(长图顶部裁、横幅居中裁、小图在底色框里按原尺寸居中),放不下时横向滑动、
          不换行;加载前后行高不变。群聊(imageRow=false)仍逐张一行,与桌面群聊一致。
          overlay:本机上传的图在被控端物化改写前 url 仍是 cindy-oss-attach://,本地
          兜底命中时替换成 file:// 直接渲染(payload 同源替换,点开查看器同图)。 */}
      {tileHeight !== undefined ? (
        <AttachmentImageRow align={align} tileHeight={tileHeight}>{imageNodes}</AttachmentImageRow>
      ) : imageNodes}
      {fileAttachments.length > 0 ? (
        <View style={[
          styles.attachmentFileColumn,
          { gap: layout.attachmentGap, maxWidth: layout.markdownTableAvailableWidth },
          align === 'right' && styles.attachmentFileColumnRight,
        ]}>
          {fileAttachments.map((item, index) => (
            <FileChip
              key={`${item.kind}:${item.path ?? item.name}:${index}`}
              layout={layout}
              name={item.name}
              onOpen={onOpenFile ? () => onOpenFile(index) : onOpen ? () => onOpen(buildAttachmentPayload(item)) : undefined}
              path={item.path}
              audioSource={item.path || item.uri}
              audioAlign={align}
              mimeType={item.mimeType}
              onOpenAudioPayload={onOpenFile ? undefined : onOpen}
              onResolveRemoteMedia={onResolveRemoteMedia}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

// Keep tool output visible even when its tool steps are collapsed.
function ToolMediaBlock({
  item,
  actions,
}: {
  item: MobileToolMediaItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
}) {
  const styles = useThemedStyles(makeStyles);
  const contentLayout = useMemo(() => buildMessageContentLayout({
    screenWidth: actions.screenWidth,
  }), [actions.screenWidth]);
  const media = useMemo(
    () => dedupeToolMediaByUrl(item.tools.flatMap((tool) => tool.media ?? [])),
    [item.tools],
  );
  const openPayload = actions.onOpenPayload;
  const insetAudio = !!(actions.companion && actions.companionAvatar);
  const files = [...new Map(item.tools.flatMap((tool) => tool.files ?? []).map((file) => [file.url, file])).values()];
  const cards = [...new Map(item.tools.flatMap((tool) => (tool.cardIds ?? []).map((callId) => ({ callId, sessionId: tool.source.sessionId }))).map((card) => [card.callId, card])).values()];
  if (media.length === 0 && files.length === 0 && cards.length === 0) return null;
  return (
    <View
      style={[styles.toolMediaBlock, { gap: contentLayout.attachmentGap }]}
      testID="message.toolMediaBlock"
    >
      {cards.map((card) => (
        <PluginResultCard key={card.callId} {...card} actions={actions}
        anchoredCallIds={cards.filter(candidate => candidate.sessionId === card.sessionId).map(candidate => candidate.callId)}
        excludedUrls={[...item.tools.flatMap((tool) => extractPayloadToolResultMedia(tool.secondaryBody ?? '').map((entry) => entry.url)), ...files.map((file) => file.url)]} />))}
      {files.map((file) => (
        <FileChip key={file.url} name={file.title} path={file.url} layout={contentLayout}
        onOpen={openPayload ? () => openPayload(buildFilePayload(file.title, file.url)) : undefined}
        insetAudio={insetAudio} onOpenAudioPayload={openPayload} onResolveRemoteMedia={actions.onResolveRemoteMedia} />
      ))}
      {media.map((entry, index) => (
        <MediaPreview
          key={`${entry.kind}:${entry.url}:${index}`}
          label={entry.title || mediaLabel(entry)}
          layout={contentLayout}
          media={entry}
          onOpen={openPayload
            ? () => openPayload(buildMediaPayload(entry, entry.title || mediaLabel(entry)))
            : undefined}
          insetAudio={insetAudio} onOpenAudioPayload={openPayload}
          onResolveRemoteMedia={actions.onResolveRemoteMedia}
          variant={entry.kind === 'image' ? 'attachment' : 'card'}
        />
      ))}
    </View>
  );
}

/** Read-only fallback for desktop plugin cards. Reuse native text/media/file
 * components rather than executing plugin HTML or pretending its buttons work. */
function PluginResultCard({ callId, sessionId, excludedUrls, actions, anchoredCallIds = [] }: {
  callId: string; sessionId: string; excludedUrls: string[]; actions: MessageActions; anchoredCallIds?: readonly string[];
}) {
  const { blocks, error, retry, hidden, spawnCallIds = [] } = usePluginResultCard(actions.remoteDeviceId, sessionId, callId, false, true);
  const layout = buildMessageContentLayout({ screenWidth: actions.screenWidth });
  const styles = useMessageReadingStyles();
  const { t } = useTranslation();
  if (hidden) return null;
  // Desktop draws every plugin card in a frame; mail cards already draw their own.
  const mailCard = blocks?.some((block) => block.primitive === 'plugin-card-actions'
    && !!((block.data as { mail?: unknown; legacyMail?: unknown } | undefined)?.mail || (block.data as { legacyMail?: unknown } | undefined)?.legacyMail));
  // With live controls the card's text becomes their title and detail lines (Desktop's layout).
  const controlsText = !mailCard && actions.remoteDeviceId && blocks?.some((block) => block.primitive === 'plugin-card-actions')
    ? blocks.find((block) => block.id === 'text' && block.primitive === 'markdown') : undefined;
  return (
    <>
    <View style={mailCard ? styles.toolMediaBlock : styles.pluginResultCard} testID="message.pluginResultCard">
    {blocks?.map((block) => {
      if (block === controlsText) return null;
      if (block.primitive === 'plugin-card-actions') return (
            <PluginCardActions key={block.id} data={block.data} deviceId={actions.remoteDeviceId} sessionId={sessionId} callId={callId}
        onOpenSessionLink={actions.onOpenSessionLink}
        text={controlsText ? pluginCardPlainText(controlsText.fallbackMarkdown) : undefined}
        onOpenAttachment={actions.onOpenPayload ? (url, name) => actions.onOpenPayload!(buildMediaPayload({ kind: 'image', url, previewable: true }, name)) : undefined} />
          );
      const url = (block.data as { url?: unknown } | undefined)?.url;
      const kind = managedToolMediaKind(url);
      if (typeof url === 'string' && excludedUrls.includes(url)) return null;
      if (kind && typeof url === 'string') {
        const media = { kind, url, previewable: false };
        return (
            <MediaPreview key={block.id} label={mediaLabel(media)} layout={layout} media={media}
          onOpen={actions.onOpenPayload ? () => actions.onOpenPayload!(buildMediaPayload(media, mediaLabel(media))) : undefined}
          onOpenAudioPayload={actions.onOpenPayload}
          onResolveRemoteMedia={actions.onResolveRemoteMedia} variant={kind === 'image' ? 'attachment' : 'card'} />
          );
      }
      if (block.primitive === 'file' && typeof url === 'string' && /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.glb$/.test(url)) {
        const name = url.split('/').pop()!;
        return (
            <FileChip key={block.id} name={name} path={url} layout={layout}
          onOpen={actions.onOpenPayload ? () => actions.onOpenPayload!(buildFilePayload(name, url)) : undefined} />
          );
        }
        return (
          <Text key={block.id} selectable style={mailCard ? styles.messageText : styles.pluginResultCardText}>{pluginCardPlainText(block.fallbackMarkdown)}</Text>
        );
    })}
    {!blocks && !error ? (
        <Text style={styles.detailText}>{t('message.renderer.loading')}</Text>
      ) : null}
    {error ? (
        <MessageContentOpenButton onPress={retry} accessibilityLabel={t('message.renderer.retryPreview')}>
      <Text style={styles.detailText}>{t('message.renderer.retryPreview')}</Text>
    </MessageContentOpenButton>
      ) : null}
  </View>
    {blocks && spawnCallIds.filter(child => !anchoredCallIds.includes(child)).map(child => <PluginResultCard key={child} callId={child} sessionId={sessionId}
      excludedUrls={excludedUrls} actions={actions} />)}
    </>
  );
}

/**
 * 附件图原图尺寸的模块级缓存(键 = media.cacheKey ?? 源 media.url,跨 presign 刷新稳定)。
 * FlatList 虚拟化反复 unmount/remount MediaPreview,组件态存不住尺寸;
 * 到达上限只逐出最旧记录；清空整表会让已打开的图片再次经历占位尺寸 → 实际尺寸。
 */
function rememberAttachmentIntrinsicSize(size: AttachmentImageIntrinsicSize, ...uris: string[]) {
  for (const uri of uris) {
    attachmentIntrinsicSizeCache.delete(uri);
    attachmentIntrinsicSizeCache.set(uri, size);
  }
  while (attachmentIntrinsicSizeCache.size > ATTACHMENT_INTRINSIC_CACHE_MAX) {
    attachmentIntrinsicSizeCache.delete(attachmentIntrinsicSizeCache.keys().next().value!);
  }
}

// 相册候选仍可能是 ph://，必须由 expo-image 加载；只复用正式附件的布局，
// 不把本地相册地址声明为 RN Image / 远端查看器可直接预览的媒体。
function PendingAttachmentImage({ layout, uri, sourceUri = uri, onError, onSize, tileHeight, usePreviewState = useRecyclingState }: {
  layout: MessageContentLayout; uri: string; sourceUri?: string; onError?: () => void;
  onSize?: (size: AttachmentImageIntrinsicSize) => void;
  tileHeight?: number;
  usePreviewState?: MediaPreviewStateHook;
}) {
  const styles = useThemedStyles(makeStyles);
  const [intrinsicSize, setIntrinsicSize] = usePreviewState<AttachmentImageIntrinsicSize | null>(
    () => attachmentIntrinsicSizeCache.get(sourceUri) ?? attachmentIntrinsicSizeCache.get(uri) ?? null,
  );
  // The upload copy and materialized reference describe the same pixels. Carry their measured frame.
  useLayoutEffect(() => {
    if (!intrinsicSize) return;
    rememberAttachmentIntrinsicSize(intrinsicSize, sourceUri, uri);
  }, [intrinsicSize, sourceUri, uri]);
  const tile = tileHeight ? attachmentTileLayout(intrinsicSize, tileHeight) : undefined;
  const displaySize = tile?.image ?? attachmentImageDisplaySize(
    intrinsicSize, layout.attachmentImageMaxWidth, layout.attachmentImageMaxHeight,
  );
  return (
    <AttachmentImageFrame tile={tile}>
      <MessageLoadingImage
        source={{ uri }}
        recyclingKey={uri}
        contentFit={tile?.contentFit ?? 'contain'}
        contentPosition={tile?.contentPosition}
        onError={onError}
        onLoad={({ source: { width, height } }) => {
          if (!(width > 0 && height > 0)) return;
          rememberAttachmentIntrinsicSize({ width, height }, uri, sourceUri);
          setIntrinsicSize({ width, height });
          onSize?.({ width, height });
        }}
        squareCorners={!!tile}
        style={displaySize}
      />
    </AttachmentImageFrame>
  );
}

/**
 * MediaPreview — 聊天列表里的媒体缩略图 / 占位卡片。
 * 图片:可直接预览的(http/data:)直接渲染缩略图;桌面端媒体(xdt-image://)mount 时
 * 经取件队列懒取件后渲染缩略图(取件中为同尺寸静默占位帧,失败回落占位卡片文案但
 * 保持同尺寸帧避免列表 reflow)。点击一律走 onOpen 打开 payload 查看器看原图。
 * 视频与正文组件共用原生首帧预览，音频使用按需取件的附件卡。
 *
 * variant(对齐桌面版 ChatImageView 的两档):
 *   - 'card'      :工具产出媒体,固定小帧 cover 裁切;
 *   - 'attachment': 用户消息传 tileHeight 采用等高磁贴，其余附件按原始比例 contain。
 */
function MediaPreview({
  layout,
  media,
  label,
  onOpen,
  onOpenAudioPayload,
  insetAudio,
  onResolveRemoteMedia,
  onImageError,
  variant = 'card',
  presentationOnly = false,
  localPreview,
  tileHeight,
  usePreviewState = useRecyclingState,
}: {
  layout: MessageContentLayout;
  media: NormalizedToolMedia;
  label: string;
  onOpen?: () => void;
  onOpenAudioPayload?: (payload: MessagePayload) => void;
  insetAudio?: boolean;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  onImageError?: () => void;
  variant?: 'card' | 'attachment';
  presentationOnly?: boolean;
  localPreview?: SentMessageImagePreview;
  tileHeight?: number;
  usePreviewState?: MediaPreviewStateHook;
}) {
  const styles = useThemedStyles(makeStyles);
  const visible = useContext(MessageHeavyContentVisibilityContext);
  const mediaPayload = buildMediaPayload(media, label);
  const preview = summarizeMessagePayloadPreview(mediaPayload);
  const durableUri = media.kind === 'image' && variant === 'attachment'
    ? getSentAttachmentThumbUri(localPreview?.sourceRef ?? media.url)
    : null;
  const localCandidate = localPreview?.uri ?? durableUri;
  const [failedLocalUris, setFailedLocalUris] = usePreviewState<readonly string[]>([]);
  // Keep the sent source when a durable copy appears later; switch only after an actual load error.
  const localUri = [localCandidate, durableUri].find((uri) => uri && !failedLocalUris.includes(uri)) ?? null;
  const autoResolve = !localUri && shouldAutoResolveMediaThumbnail(media, !!onResolveRemoteMedia);
  const [resolveState, setResolveState] = usePreviewState<MediaThumbnailResolveState>({ status: 'idle' });
  const resolvedSourceRef = useRef<string | null>(null);
  const intrinsicSizeKey = media.cacheKey ?? media.url;
  // attachment 变体的原图尺寸。初值走模块级缓存:FlatList 虚拟化会反复
  // unmount/remount 本组件,不缓存的话每次划回都重新 getSize、重演一次
  // 占位帧 → 真图尺寸的切换(规则 7 的跳变)。
  const [intrinsicSize, setIntrinsicSize] = usePreviewState<AttachmentImageIntrinsicSize | null>(
    () => attachmentIntrinsicSizeCache.get(localPreview?.uri ?? intrinsicSizeKey)
      ?? attachmentIntrinsicSizeCache.get(localCandidate ?? intrinsicSizeKey)
      ?? (media.cacheKey ? attachmentIntrinsicSizeCache.get(media.url) : undefined)
      ?? null,
  );
  // Image 加载失败(典型:presign 过期)只强制重取一次,防 onError↔重取死循环。
  const imageRetryUsedRef = useRef(false);

  const resolveThumbnail = useCallback((forceRefresh: boolean, signal?: AbortSignal) => {
    if (!onResolveRemoteMedia) return;
    let cancelled = false;
    setResolveState({ status: 'loading' });
    void onResolveRemoteMedia(
      // thumbnail:列表缩略图只要被控端缩好的小图(1024px webp inline 回包),
      // 不为一个气泡预览拉整张原图;点开查看器仍按原图键另行取件(可缩放)。
      { kind: media.kind, url: media.url, previewable: media.previewable, thumbnail: media.kind === 'image' },
      { signal, forceRefresh },
    )
      .then((resolved) => {
        if (!cancelled && !signal?.aborted) {
          resolvedSourceRef.current = media.url;
          setResolveState({ status: 'ready', media: resolved });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && !signal?.aborted) setResolveState({ status: 'error', error });
      });
    return () => {
      cancelled = true;
    };
  }, [media.kind, media.previewable, media.url, onResolveRemoteMedia]);

  useEffect(() => {
    if (!autoResolve) return;
    // A resident row receives a new resolver when its route is recreated. Keep
    // its decoded image instead of replacing it with a loader on every reentry.
    // Source changes still resolve; actual decode failures use the latest resolver.
    if (resolveState.status === 'ready' && resolvedSourceRef.current === media.url) return;
    imageRetryUsedRef.current = false;
    const controller = new AbortController();
    const cancel = resolveThumbnail(false, controller.signal);
    return () => {
      cancel?.();
      controller.abort();
    };
  }, [autoResolve, resolveThumbnail]);

  const phase = mediaThumbnailPhase(media, resolveState, !!onResolveRemoteMedia);
  const { t } = useTranslation();
  const fallbackDetail = phase.kind === 'fallback' && phase.reason === 'error'
    ? t(mediaLoadFailureKey(resolveState.status === 'error' ? resolveState.error : undefined)) : preview.detail;
  const thumbUri = phase.kind === 'direct' ? media.url : phase.kind === 'resolved' ? phase.uri : null;

  const handleImageError = useCallback(() => {
    if (media.previewable) {
      setResolveState({ status: 'error' });
      onImageError?.();
      return;
    }
    if (imageRetryUsedRef.current) {
      setResolveState({ status: 'error' });
      return;
    }
    imageRetryUsedRef.current = true;
    resolveThumbnail(true);
  }, [media.previewable, onImageError, resolveThumbnail]);

  // Measure with the same decoder that displays the image: RN getSize cannot
  // decode SVG. On Android, resizing can decode the same thumbnail at slightly
  // different dimensions. Only its first load should size the frame.
  const measuredThumbUri = useRef<string | null>(null);
  const handleImageLoad = useCallback(({ source: { width, height } }: { source: AttachmentImageIntrinsicSize;
    }) => {
    if (!thumbUri || measuredThumbUri.current === thumbUri || !(width > 0 && height > 0)) return;
    measuredThumbUri.current = thumbUri;
    rememberAttachmentIntrinsicSize({ width, height }, intrinsicSizeKey);
    setIntrinsicSize({ width, height });
  }, [intrinsicSizeKey, setIntrinsicSize, thumbUri]);

  if (media.kind === 'audio') {
    const card = (
      <AudioAttachmentCard
        key={media.url}
        title={preview.title}
        needsFetch={!isDirectPreviewableMediaUrl(media.url)}
        availableWidth={layout.markdownTableAvailableWidth}
        presentationOnly={presentationOnly}
        prepare={onResolveRemoteMedia && onOpenAudioPayload
          ? (signal, forceRefresh) => resolveAttachmentPreviewSource(mediaPayload, onResolveRemoteMedia, signal, forceRefresh)
          : undefined}
        onOpen={onOpenAudioPayload
          ? (onAudioPhaseChange, preparedAudioSource) => onOpenAudioPayload({ ...mediaPayload, onAudioPhaseChange, preparedAudioSource })
          : onOpen}
      />
    );
    return insetAudio ? <View style={[styles.companionAvatarInset, styles.audioReplyInset]}>{card}</View> : card;
  }

  if (media.kind === 'video' && !presentationOnly) {
    return (
      <InlineVideoPlayer key={media.url} url={media.url} label={label}
      width={layout.markdownTableAvailableWidth} visible={visible} resolve={onResolveRemoteMedia} onOpen={onOpen} />
    );
  }

  if (localUri) {
    return (
      <MessageContentOpenButton presentationOnly={presentationOnly}
        accessibilityLabel={`${preview.actionLabel} ${preview.title}`} onPress={onOpen}
        style={styles.attachmentImageWrap} testID="message.mediaPreviewButton">
        <PendingAttachmentImage key={localPreview?.uri ?? localUri} layout={layout} tileHeight={tileHeight}
          uri={localUri} sourceUri={localPreview?.uri ?? localUri}
          usePreviewState={usePreviewState}
          onSize={setIntrinsicSize}
          onError={() => setFailedLocalUris((failed) => failed.includes(localUri) ? failed : [...failed, localUri])} />
      </MessageContentOpenButton>
    );
  }

  if (variant === 'attachment' && media.kind === 'image') {
    const tile = tileHeight ? attachmentTileLayout(intrinsicSize, tileHeight) : undefined;
    const displaySize = tile?.frame ?? attachmentImageDisplaySize(
      intrinsicSize,
      layout.attachmentImageMaxWidth,
      layout.attachmentImageMaxHeight,
    );
    return (
      <MessageContentOpenButton
        presentationOnly={presentationOnly}
        accessibilityLabel={`${preview.actionLabel} ${preview.title}`}
        onPress={onOpen}
        style={styles.attachmentImageWrap}
        testID="message.mediaPreviewButton"
      >
        <AttachmentImageFrame tile={tile}>
          {phase.kind === 'fallback' ? (
            // 取件失败保持附件帧尺寸(不回落小卡片帧造成 reflow);点开查看器可重试。
            <View
              style={[styles.attachmentImagePending, styles.attachmentImageFallback, displaySize]}
              testID="message.mediaThumbFallback"
            >
              <Text style={styles.mediaKind}>{preview.meta[0] ?? payloadMediaKindLabel(media.kind)}</Text>
              <Text style={styles.mediaHint} numberOfLines={2}>{fallbackDetail}</Text>
            </View>
          ) : thumbUri ? (
            <MessageLoadingImage
              contentFit={tile?.contentFit ?? 'contain'}
              contentPosition={tile?.contentPosition}
              recyclingKey={media.cacheKey ?? thumbUri}
              source={media.cacheKey ? { uri: thumbUri, cacheKey: media.cacheKey } : { uri: thumbUri }}
              onLoad={handleImageLoad}
              onError={handleImageError}
              squareCorners={!!tile}
              style={tile?.image ?? displaySize}
            />
          ) : (
            <MessageImagePlaceholder style={displaySize} />
          )}
        </AttachmentImageFrame>
      </MessageContentOpenButton>
    );
  }

  if (phase.kind === 'direct' || phase.kind === 'resolving' || phase.kind === 'resolved'
    || (phase.kind === 'fallback' && (phase.reason === 'error' || phase.reason === 'unsupported-mime'))) {
    const uri = thumbUri;
    const frameSize = { height: layout.imagePreviewHeight, width: layout.imagePreviewWidth };
    return (
      <MessageContentOpenButton
      presentationOnly={presentationOnly}
        accessibilityLabel={`${preview.actionLabel} ${preview.title}`}
        onPress={onOpen}
        style={[
          styles.imagePreviewWrap,
          { width: layout.imagePreviewWidth },
        ]}
        testID="message.mediaPreviewButton"
      >
        {uri ? (
          <MessageLoadingImage
            contentFit="cover"
            recyclingKey={media.cacheKey ?? uri}
            source={media.cacheKey ? { uri, cacheKey: media.cacheKey } : { uri }}
            onError={handleImageError}
            style={[styles.imagePreview, frameSize]}
          />
        ) : phase.kind === 'resolving' ? (
          <MessageImagePlaceholder style={[styles.imagePreview, frameSize]} />
        ) : (
          <View
            style={[styles.imagePreview, styles.imagePreviewFallback, frameSize]}
            testID="message.mediaThumbFallback"
          >
            <Text style={styles.mediaKind}>{preview.meta[0] ?? payloadMediaKindLabel(media.kind)}</Text>
            <Text style={styles.mediaHint} numberOfLines={2}>{fallbackDetail}</Text>
          </View>
        )}
      </MessageContentOpenButton>
    );
  }

  return (
    <MessageContentOpenButton
      presentationOnly={presentationOnly}
      accessibilityLabel={`${preview.actionLabel} ${preview.title}`}
      onPress={onOpen}
      style={[
        styles.mediaPlaceholder,
        {
          minHeight: layout.mediaPlaceholderMinHeight,
          width: layout.mediaPreviewWidth,
        },
      ]}
      testID="message.mediaPreviewButton"
    >
      <Text style={styles.mediaKind}>{preview.meta[0] ?? payloadMediaKindLabel(media.kind)}</Text>
      <Text style={styles.mediaTitle} numberOfLines={1}>{preview.title}</Text>
      <Text style={styles.mediaHint} numberOfLines={2}>
        {preview.detail}
      </Text>
    </MessageContentOpenButton>
  );
}

const FILE_CHIP_TEST_IDS = {
  default: 'message.filePreviewButton',
  pdf: 'message.filePreviewButton.pdf',
  drawio: 'message.filePreviewButton.drawio',
} as const;

const FILE_FALLBACK_STATUS_TEST_IDS = {
  pdf: 'message.fileFallbackStatus.pdf',
  drawio: 'message.fileFallbackStatus.drawio',
  other: 'message.fileFallbackStatus.other',
} as const;

function fileChipTestId(pathOrName: string): string {
  const kind = remoteFilePreviewKind(pathOrName);
  if (kind === 'pdf') return FILE_CHIP_TEST_IDS.pdf;
  if (kind === 'drawio') return FILE_CHIP_TEST_IDS.drawio;
  return FILE_CHIP_TEST_IDS.default;
}

function filePreviewStatusTestId(kind: ReturnType<typeof remoteFilePreviewKind>): string {
  if (kind === 'pdf') return FILE_FALLBACK_STATUS_TEST_IDS.pdf;
  if (kind === 'drawio') return FILE_FALLBACK_STATUS_TEST_IDS.drawio;
  if (kind !== 'text') return FILE_FALLBACK_STATUS_TEST_IDS.other;
  return 'message.filePreviewStatus';
}

function FileChip({
  layout,
  name,
  onOpen,
  path,
  audioSource = path,
  audioAlign,
  mimeType,
  onOpenAudioPayload,
  insetAudio,
  onResolveRemoteMedia,
  presentationOnly = false,
}: {
  layout: MessageContentLayout;
  name: string;
  onOpen?: () => void;
  path?: string;
  audioSource?: string;
  audioAlign?: 'left' | 'right';
  mimeType?: string;
  onOpenAudioPayload?: (payload: MessagePayload) => void;
  insetAudio?: boolean;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  presentationOnly?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const preview = summarizeMessagePayloadPreview(buildFilePayload(name, path ?? ''));
  if (audioSource && (attachmentPreviewKind(name, mimeType) === 'audio'
    || attachmentPreviewKind(previewSourceName(audioSource, '')) === 'audio')) {
    const direct = isDirectPreviewableMediaUrl(audioSource);
    const audioPayload = onOpenAudioPayload
      ? buildMediaPayload({ kind: 'audio', url: audioSource, mimeType, previewable: direct }, name)
      : undefined;
    const card = (
      <AudioAttachmentCard
        key={audioSource}
        title={name}
        needsFetch={!direct}
        availableWidth={layout.markdownTableAvailableWidth}
        align={audioAlign}
        presentationOnly={presentationOnly}
        prepare={audioPayload && onResolveRemoteMedia
          ? (signal, forceRefresh) => resolveAttachmentPreviewSource(audioPayload, onResolveRemoteMedia, signal, forceRefresh)
          : undefined}
        onOpen={audioPayload && onOpenAudioPayload
          ? (onAudioPhaseChange, preparedAudioSource) => onOpenAudioPayload({ ...audioPayload, onAudioPhaseChange, preparedAudioSource })
          : onOpen}
      />
    );
    return insetAudio ? <View style={[styles.companionAvatarInset, styles.audioReplyInset]}>{card}</View> : card;
  }
  return (
    <MessageContentOpenButton
      presentationOnly={presentationOnly}
      accessibilityLabel={`${preview.actionLabel} ${name}`}
      onPress={onOpen}
      style={[
        styles.fileChip,
        {
          maxWidth: layout.fileChipMaxWidth,
          minHeight: layout.fileChipMinHeight,
        },
      ]}
      testID={fileChipTestId(path ?? name)}
    >
      <View style={[styles.fileIconFrame, { width: layout.fileChipIconWidth }]}>
        <FileTypeIcon name={name || path} color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.fileText}>
        <Text style={styles.fileName} numberOfLines={1}>{preview.title}</Text>
      </View>
    </MessageContentOpenButton>
  );
}

function DiffPreview({
  diff,
  layout,
  onOpen,
}: {
  diff: NormalizedToolDiff;
  layout: MessageContentLayout;
  onOpen?: (payload: MessagePayload) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const first = diff.segments[0];
  const payload = buildDiffPayload(diff);
  const preview = summarizeMessagePayloadPreview(payload);
  return (
    <MessageContentOpenButton
      accessibilityLabel={`${preview.actionLabel} ${preview.title}`}
      onPress={onOpen ? () => onOpen(payload) : undefined}
      style={[
        styles.diffCard,
        {
          gap: layout.diffCardGap,
          padding: layout.diffCardPadding,
        },
      ]}
      testID="message.diffPreviewButton"
    >
      <Text style={styles.diffPath} numberOfLines={1}>{preview.title}</Text>
      <Text style={styles.diffStats}>{preview.meta.join(' · ')}</Text>
      {first ? (
        <View style={styles.diffRows}>
          {first.oldString ? (
            <Text style={[styles.diffLine, styles.diffDelete]} numberOfLines={2}>
              - {first.oldString}
            </Text>
          ) : null}
          {first.newString ? (
            <Text style={[styles.diffLine, styles.diffAdd]} numberOfLines={2}>
              + {first.newString}
            </Text>
          ) : null}
        </View>
      ) : null}
      {diff.segments.length > 1 ? (
        <Text style={styles.diffMore}>{t('message.renderer.diffEditCount', { n: diff.segments.length })}</Text>
      ) : null}
    </MessageContentOpenButton>
  );
}

const TOOL_RESULT_PREVIEW_MAX_CHARS = 520;

function ToolResultPreview({
  layout,
  tool,
  onOpen,
  onRetryImageDelivery,
}: {
  layout: MessageContentLayout;
  tool: NormalizedRemoteMessage;
  onOpen?: (payload: MessagePayload) => void;
  onRetryImageDelivery?: (imageId: string) => Promise<void>;
}) {
  const styles = useThemedStyles(makeStyles);
  const imageId = readFailedImageDelivery(tool.secondaryBody);
  if (imageId) return (
      <GeneratedImageRetry imageId={imageId} onRetry={onRetryImageDelivery} />
    );
  const payload = buildToolResultPayload({ ...tool, secondaryBody: readToolProcessText(tool.secondaryBody) });
  if (!payload) return null;
  const preview = summarizeMessagePayloadPreview(payload, { maxPreviewChars: TOOL_RESULT_PREVIEW_MAX_CHARS });
  // 「查看内容」hint 只在纯文本结果确实被截断(字符上限或行数上限)时显示——预览已
  // 完整呈现的短结果不需要这行提示(整个框仍可点开全屏)。非 text 类 payload(媒体/
  // diff 等)的 actionLabel 是打开方式说明,保持常显。长单行折行导致的视觉截断检测
  // 不到,漏显 hint 危害低(框可点),不为它引入逐行测量。
  const clipped = payload.body.trim().length > TOOL_RESULT_PREVIEW_MAX_CHARS
    || preview.previewText.split('\n').length > layout.toolResultMaxLines;
  const showHint = payload.kind !== 'text' || clipped;
  return (
    <MessageContentOpenButton
      accessibilityLabel={`${preview.actionLabel} ${preview.title}`}
      onPress={onOpen ? () => onOpen(payload) : undefined}
      style={styles.toolResultPreview}
      testID="message.toolPayloadButton"
    >
      <Text style={styles.toolResult} numberOfLines={layout.toolResultMaxLines}>{preview.previewText}</Text>
      {showHint ? (
        <Text style={styles.toolResultHint}>{preview.actionLabel}</Text>
      ) : null}
    </MessageContentOpenButton>
  );
}

export function MessagePayloadModal({
  payload,
  imageAnnotation,
  onClose,
  onReadTextFilePreview,
  onReleaseRemoteMedia,
  onResolveRemoteMedia,
  onShareImage,
}: {
  payload: MessagePayload | null;
  /** 图表导出图的标注配置(来自聊天 lightbox 的同一份 chatAnnotation)。 */
  imageAnnotation?: ImageLightboxAnnotationConfig;
  onClose(): void;
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>;
  onReleaseRemoteMedia?: (sourceUrl: string, media: MobileResolvedRemoteMedia) => void;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  onShareImage?: ComponentProps<typeof ImageLightbox>['onShareImage'];
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [payloadCopyState, setPayloadCopyState] = useState<PayloadHeaderCopyState>('idle');
  const payloadCopySeqRef = useRef(0);
  // 沉浸式图表查看器的导出:WebView 内光栅化 → 临时 PNG → 系统分享单
  // (含「存储图像 / 拷贝」,与图片消息同款路径)。
  const [mermaidExporting, setMermaidExporting] = useState(false);
  const mermaidViewRef = useRef<MermaidDiagramWebViewHandle | null>(null);
  // 图表标注:导出图的 lightbox 渲染在**本 Modal 的 children 里**——RN Modal 从
  // 所在组件树的 VC present,挂在外层(session 屏)树里会因该 VC 已 present 本
  // Modal 而挂起排队,表现为「点了没反应,关图表后标注才弹出」。嵌进来后 inner
  // Modal 从本 Modal 的 VC present,真正叠在图表之上;取消回图表,提交两层全关。
  const [annotatePayload, setAnnotatePayload] = useState<Extract<MessagePayload, { kind: 'media' }> | null>(null);
  const closeAnnotatePayload = useCallback(() => setAnnotatePayload(null), []);
  const annotateImages = useMemo(
    () => annotatePayload ? lightboxImagesForPayload([], annotatePayload) : null,
    [annotatePayload],
  );
  const annotateLightboxAnnotation = useMemo<ImageLightboxAnnotationConfig | undefined>(() => {
    if (!imageAnnotation) return undefined;
    return {
      ...imageAnnotation,
      onSubmit: async (image, uri, strokes, ctx) => {
        await imageAnnotation.onSubmit(image, uri, strokes, ctx);
        onClose(); // 提交成功:图表查看器一并关闭,回聊天看托盘
      },
    };
  }, [imageAnnotation, onClose]);
  const payloadSummary = useMemo(
    () => (payload ? summarizeMessagePayload(payload) : null),
    [i18nInstance.language, payload],
  );
  const payloadPreview = useMemo(
    () => (payload ? summarizeMessagePayloadPreview(payload) : null),
    [i18nInstance.language, payload],
  );
  const payloadDetailText = payloadHeaderDetailText(payloadPreview, payloadSummary?.subtitle);
  const canCopyPayload = !!payloadSummary?.copyableText?.trim();
  const canOpenPayloadUrl = payloadSummary?.openTarget?.kind === 'url'
    && isDirectPreviewableMediaUrl(payloadSummary.openTarget.value);
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const previewChrome = usePreviewChromeFrame();
  const headerLayout = buildPayloadHeaderLayout({
    canCopy: canCopyPayload,
    canOpen: canOpenPayloadUrl,
    canPageGallery: false, // 图片已走 ImageLightbox,本查看器不再有图库翻页
    screenHeight,
    screenWidth,
  });
  const modalSafeArea = buildPayloadModalSafeArea({
    androidStatusBarHeight: StatusBar.currentHeight ?? 0,
    landscape: headerLayout.landscape,
    platform: Platform.OS,
    safeAreaBottom: safeAreaInsets.bottom,
    safeAreaTop: safeAreaInsets.top,
  });

  useEffect(() => {
    payloadCopySeqRef.current += 1;
    setPayloadCopyState('idle');
  }, [payloadSummary?.copyableText]);

  useEffect(() => {
    if (payloadCopyState === 'idle' || payloadCopyState === 'copying') return;
    const timer = setTimeout(() => setPayloadCopyState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [payloadCopyState]);

  const copyPayload = useCallback(() => {
    const text = payloadSummary?.copyableText ?? '';
    if (!text.trim() || payloadCopyState === 'copying') return;
    playHaptic('selection');
    const seq = ++payloadCopySeqRef.current;
    setPayloadCopyState('copying');
    void writeClipboardText(text)
      .then(() => {
        if (payloadCopySeqRef.current === seq) setPayloadCopyState('copied');
      })
      .catch(() => {
        if (payloadCopySeqRef.current === seq) setPayloadCopyState('failed');
      });
  }, [payloadCopyState, payloadSummary?.copyableText]);

  const openPayloadUrl = useCallback(() => {
    const target = payloadSummary?.openTarget;
    if (target?.kind !== 'url' || !isDirectPreviewableMediaUrl(target.value)) return;
    void Linking.openURL(target.value).catch(() => undefined);
  }, [payloadSummary?.openTarget]);

  const exportMermaidPng = useCallback(async () => {
    const handle = mermaidViewRef.current;
    if (!handle || mermaidExporting) return;
    setMermaidExporting(true);
    try {
      const base64 = await handle.exportPng();
      const uri = await writeMermaidExportPngTemp(base64);
      if (!uri) throw new Error('write temp failed');
      // 动态 import:expo-sharing 在模块顶层 requireNativeModule('ExpoSharing'),
      // 旧 dev client 缺原生模块时顶层 import 会炸整个 bundle(同 lightbox 先例)。
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(uri, { mimeType: 'image/png' });
    } catch {
      Alert.alert(t('message.renderer.mermaidExportFailedTitle'), t('message.renderer.mermaidRenderIncompleteBody'));
    } finally {
      setMermaidExporting(false);
    }
  }, [mermaidExporting, t]);

  // 标注 / 发送到对话:导出 PNG 后打开嵌套标注 lightbox(见 annotatePayload
  // 注释),标注圆钮、直发进 composer 托盘等能力全部复用图片消息的既有链路。
  const annotateMermaid = useCallback(async () => {
    const handle = mermaidViewRef.current;
    if (!handle || !imageAnnotation || mermaidExporting) return;
    setMermaidExporting(true);
    try {
      const base64 = await handle.exportPng();
      const uri = await writeMermaidExportPngTemp(base64);
      if (!uri) throw new Error('write temp failed');
      setAnnotatePayload(buildMediaPayload(
        { kind: 'image', url: uri, previewable: true, title: t('message.renderer.mermaidDiagramTitle') },
        t('message.renderer.mermaidDiagramTitle'),
      ));
    } catch {
      Alert.alert(t('message.renderer.mermaidAnnotateFailedTitle'), t('message.renderer.mermaidRenderIncompleteBody'));
    } finally {
      setMermaidExporting(false);
    }
  }, [mermaidExporting, imageAnnotation, t]);

  // mermaid 走沉浸式全屏查看器:图表铺满整个 Modal(标题与源码区都不渲染,
  // 图表最大化优先),仅右上角浮动「复制源码 / 关闭」;源码用复制按钮获取。
  const immersiveMermaid = payload?.kind === 'mermaid';
  const audio = payload?.kind === 'media' && payload.media.kind === 'audio';
  const directAudio = audio && isDirectPreviewableMediaUrl(payload.media.url);
  if (
    payload &&
    (onResolveRemoteMedia || directAudio) &&
    ((payload.kind === "file" && payload.sourcePath) ||
      (payload.kind === "media" && !isLightboxMediaKind(payload.media.kind)))
  ) {
    return (
      <RemoteAttachmentPreview
        key={payload.kind === "file" ? payload.sourcePath : payload.media.url}
        name={payload.title}
        mediaKind={audio ? 'audio' : undefined}
        onClose={onClose}
        onAudioPhaseChange={payload.onAudioPhaseChange}
        resolve={(signal, forceRefresh) => payload.preparedAudioSource && !forceRefresh
          ? Promise.resolve(payload.preparedAudioSource)
          : resolveAttachmentPreviewSource(payload, onResolveRemoteMedia, signal, forceRefresh)}
      />
    );
  }

  return (
    <Modal
      animationType="slide"
      onRequestClose={onClose}
      presentationStyle="fullScreen"
      supportedOrientations={['portrait', 'landscape']}
      visible={!!payload}
    >
      {immersiveMermaid && payload ? (
        <View style={[
            styles.payloadModal,
            {
              paddingTop: previewChrome.documentContentTop,
              paddingBottom: safeAreaInsets.bottom,
            },
          ]} testID="message.payloadModal">
          <MermaidDiagramWebView
            bare
            deferSource
            fill
            ref={mermaidViewRef}
            source={payload.body}
            testID="message.payloadMermaidDiagram"
            zoomable
          />
          <PreviewHeader
            name={payload.title}
            onClose={onClose}
            actions={[
              {
                key: "copy",
                label: t("message.renderer.copyDetailContent"),
                onPress: copyPayload,
              },
              {
                key: "export",
                label: t("message.renderer.exportDiagramImage"),
                onPress: () => {
                  void exportMermaidPng();
                },
                disabled: mermaidExporting,
              },
              ...(imageAnnotation
                ? [
                    {
                      key: "annotate",
                      label: t('message.renderer.annotateSendToChat'),
                      onPress: () => { void annotateMermaid(); },
                      disabled: mermaidExporting,
                    },
                  ]
                : []),
            ]} />
              <PreviewFooter />
          {annotatePayload && annotateImages ? (
            // 嵌套标注层:必须渲染在本 Modal 的 children 内(见 annotatePayload 注释)。
            // 入口本身就是「标注」:打开即进标注模式;放弃标注直接回图表(对齐桌面)。
            <ImageLightbox
              annotation={annotateLightboxAnnotation}
              autoAnnotate
              images={annotateImages}
              initialUrl={annotatePayload.media.url}
              onClose={closeAnnotatePayload}
              onResolveRemoteMedia={onResolveRemoteMedia}
              onShareImage={onShareImage}
            />
          ) : null}
        </View>
      ) : (
      <View
        style={[
          styles.payloadModal,
          {
            paddingBottom: modalSafeArea.paddingBottom,
            // Landscape side insets hold the notch or a vertical system bar (Duo).
            paddingLeft: safeAreaInsets.left,
            paddingRight: safeAreaInsets.right,
            paddingTop: previewChrome.documentContentTop,
            },
        ]}
        testID="message.payloadModal"
      >
        <PreviewHeader
            name={payloadSummary?.title ?? ''}
            detail={payloadDetailText}
            onClose={onClose}
            actions={[
              ...(canCopyPayload
                ? [
                    {
                      key: "copy",
                      label: t('message.renderer.copyDetailContent'),
                      onPress: copyPayload,
                    },
                  ]
                : []),
              ...(canOpenPayloadUrl
                ? [
                    {
                      key: "open",
                      label: t('message.renderer.openDetailLink'),
                      onPress: openPayloadUrl,
                    },
                  ]
                : []),
            ]}
          />
        {payload ? (
          <View style={styles.payloadViewerBody} testID="message.payloadViewerBody">
            <MessagePayloadBody
              onReadTextFilePreview={onReadTextFilePreview}
              onReleaseRemoteMedia={onReleaseRemoteMedia}
              onResolveRemoteMedia={onResolveRemoteMedia}
              payload={payload}
            />
          </View>
        ) : null}
          <PreviewFooter />
        </View>
      )}
    </Modal>
  );
}

type RemoteMediaState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; media: MobileResolvedRemoteMedia }
  | { status: 'error'; message: string };

type PayloadHeaderCopyState = 'idle' | 'copying' | 'copied' | 'failed';

function PayloadHeaderActionButton({
  accessibilityLabel,
  children,
  disabled = false,
  onPress,
  style,
  testID,
}: {
  accessibilityLabel: string;
  children: ReactNode;
  disabled?: boolean;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const interactionDisabled = disabled || !onPress;
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: interactionDisabled }}
      disabled={interactionDisabled}
      onPress={interactionDisabled ? undefined : onPress}
      style={({ pressed }) => [
        style,
        pressed && styles.pressed,
        interactionDisabled && styles.disabled,
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

function payloadHeaderDetailText(
  preview: MessagePayloadPreview | null,
  fallback?: string,
): string | undefined {
  if (!preview) return fallback;
  if (preview.kind === 'diff') return fallback || preview.detail;
  return preview.detail || fallback;
}

function MessagePayloadBody({
  payload,
  onReadTextFilePreview,
  onReleaseRemoteMedia,
  onResolveRemoteMedia,
}: {
  payload: MessagePayload;
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>;
  onReleaseRemoteMedia?: (sourceUrl: string, media: MobileResolvedRemoteMedia) => void;
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { width: screenWidth } = useWindowDimensions();
  const [remoteState, setRemoteState] = useState<RemoteMediaState>({ status: 'idle' });
  const [playerStatus, setPlayerStatus] = useState<MobileMediaPlayerStatus | null>(null);
  const resolvedRemoteMediaRef = useRef<MobileResolvedRemoteMedia | null>(null);
  const bodyPresentation = useMemo(
    () => summarizeMessagePayloadBody(payload),
    [i18nInstance.language, payload],
  );
  const payloadLayout = useMemo(() => buildPayloadBodyLayout({
    kind: payload.kind,
    screenWidth,
  }), [payload.kind, screenWidth]);
  const remoteMedia = payload.kind === 'media' && !payload.media.previewable && isDesktopLocalMediaUrl(payload.media.url)
    ? payload.media
    : null;
  const mediaPlayerSourceKey = payload.kind === 'media'
    ? `${payload.media.kind}:${remoteState.status === 'ready' ? remoteState.media.url : payload.media.url}`
    : '';
  // forceRefresh:重试按钮显式重试时穿透取件队列的 20s 负缓存(挂载取件不传)。
  const resolve = useCallback((forceRefresh = false) => {
    if (!remoteMedia || !onResolveRemoteMedia) return;
    let cancelled = false;
    const startedAt = Date.now();
    setRemoteState({ status: 'loading' });
    // 用户主动打开的原图插队头,优先于列表缩略图的懒取件。
    void onResolveRemoteMedia(remoteMedia, { front: true, forceRefresh })
      .then((media) => {
        mobileDebugLog('debug', 'files', 'message media fetch done', {
          kind: remoteMedia.kind, ms: Date.now() - startedAt, source: resolvedUrlKind(media.url),
          previewable: media.previewable, size: media.size, left: cancelled, forceRefresh,
        });
        if (!cancelled) setRemoteState({ status: 'ready', media });
      })
      .catch((err) => {
        mobileDebugLog(cancelled ? 'debug' : 'warn', 'files', 'message media fetch failed', {
          kind: remoteMedia.kind, ms: Date.now() - startedAt, left: cancelled, forceRefresh, error: errorText(err),
        });
        if (!cancelled) setRemoteState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [onResolveRemoteMedia, remoteMedia]);

  useEffect(() => {
    setRemoteState({ status: 'idle' });
    resolvedRemoteMediaRef.current = null;
    return resolve();
  }, [resolve]);

  useEffect(() => {
    setPlayerStatus(null);
  }, [mediaPlayerSourceKey]);

  useEffect(() => {
    if (remoteState.status === 'ready') {
      resolvedRemoteMediaRef.current = remoteState.media;
    }
  }, [remoteState]);

  useEffect(() => () => {
    const resolved = resolvedRemoteMediaRef.current;
    // image 缩略图常驻列表,不随 payload viewer 关闭逐出。video/audio 关闭时只
    // 逐出 JS cache,OSS 对象延迟到换会话/页面卸载统一删除(见 [sessionId].tsx)。
    if (remoteMedia?.url && resolved && remoteMedia.kind !== 'image') {
      onReleaseRemoteMedia?.(remoteMedia.url, resolved);
    }
  }, [onReleaseRemoteMedia, remoteMedia?.kind, remoteMedia?.url]);

  if (payload.kind === 'media') {
    const resolved = remoteState.status === 'ready' ? remoteState.media : null;
    const displayUrl = resolved?.url ?? payload.media.url;
    const playerKind = payload.media.kind === 'video' || payload.media.kind === 'audio' ? payload.media.kind : null;
    const canInlinePlayer = playerKind !== null
      && isDirectPreviewableMediaUrl(displayUrl)
      && ((bodyPresentation.media?.canInlineDirectPlayer ?? false) || resolved?.previewable);
    const canOpenUrl = isDirectPreviewableMediaUrl(displayUrl);
    return (
      <View style={styles.payloadBody}>
        {canInlinePlayer && playerKind ? (
          <View style={[styles.payloadMediaPlayerFrame, { minHeight: payloadLayout.mediaFrameMinHeight }]}>
            <RemoteMediaPlayerWebView
              kind={playerKind}
              mimeType={resolved?.mimeType}
              onStatusChange={setPlayerStatus}
              style={[styles.payloadMediaPlayer, { minHeight: payloadLayout.mediaPlayerMinHeight }]}
              testID="message.remoteMediaPlayer"
              title={payload.title}
              url={displayUrl}
            />
            <Text style={styles.payloadMediaPlayerStatus} testID="message.remoteMediaPlayerStatus">
              {formatMediaPlayerStatus(playerStatus, playerKind)}
            </Text>
          </View>
        ) : (
          <View style={[
            styles.payloadMediaPlaceholder,
            {
              minHeight: payloadLayout.mediaPlaceholderMinHeight,
              padding: payloadLayout.bodyPadding,
            },
          ]}>
            <Text style={styles.payloadMediaKind}>{bodyPresentation.media?.kindLabel ?? payloadMediaKindLabel(payload.media.kind)}</Text>
            {remoteState.status === 'loading' ? (
              <ActivityIndicator color={colors.textSecondary} />
            ) : null}
            <Text style={styles.payloadMediaHint}>
              {remoteMedia
                ? remoteMediaStatusText(remoteState, bodyPresentation.media?.remoteIdleText)
                : (bodyPresentation.media?.unsupportedText ?? t('message.renderer.mediaNotPreviewable'))}
            </Text>
            {remoteState.status === 'error' && remoteMedia && onResolveRemoteMedia ? (
              <PayloadActionButton
                accessibilityLabel={t('message.renderer.retryRemoteMediaFetch')}
                label={t('message.renderer.retryFetch')}
                // 不能直接 onPress={resolve}:Pressable 会把事件对象塞进 forceRefresh 参数
                onPress={() => {
                  resolve(true);
                }}
                layout={payloadLayout}
                testID="message.remoteMediaRetryButton"
              />
            ) : null}
            {canOpenUrl ? (
              <PayloadActionButton
                accessibilityLabel={t('message.renderer.openMedia')}
                label={t('message.renderer.openMedia')}
                onPress={() => {
                  void Linking.openURL(displayUrl).catch(() => undefined);
                }}
                layout={payloadLayout}
                testID="message.remoteMediaOpenButton"
              />
            ) : null}
          </View>
        )}
        <ScrollView
          style={[styles.payloadScroll, { maxHeight: payloadLayout.textScrollMaxHeight }]}
          contentContainerStyle={[styles.payloadScrollContent, { padding: payloadLayout.bodyPadding }]}
        >
          <Text selectable style={styles.payloadText}>
            {formatMediaPayloadBody(payload, resolved, remoteState, bodyPresentation.bodyText)}
          </Text>
        </ScrollView>
      </View>
    );
  }

  if (payload.kind === 'file') {
    return (
      <FilePayloadBody
        onResolveRemoteMedia={onResolveRemoteMedia}
        layout={payloadLayout}
        onReadTextFilePreview={onReadTextFilePreview}
        payload={payload}
      />
    );
  }

  // mermaid 不经过本组件:MessagePayloadModal 里走沉浸式全屏查看器分支。

  if (payload.kind === 'diff') {
    return (
      <DiffPayloadBody
        diff={payload.diff}
        layout={payloadLayout}
        onReadTextFilePreview={onReadTextFilePreview}
      />
    );
  }

  return (
    <ScrollView
      style={styles.payloadBody}
      contentContainerStyle={[styles.payloadScrollContent, { padding: payloadLayout.bodyPadding }]}
    >
      <Text selectable style={styles.payloadText}>{bodyPresentation.bodyText || bodyPresentation.emptyText}</Text>
    </ScrollView>
  );
}

function DiffPayloadBody({
  diff,
  layout,
  onReadTextFilePreview,
}: {
  diff: NormalizedToolDiff;
  layout: PayloadBodyLayout;
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>;
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const view = useMemo(
    () => formatDiffPayloadView(diff),
    [diff, i18nInstance.language],
  );
  const [filePreviewVisible, setFilePreviewVisible] = useState(false);
  const { canPreview, loadPreview, previewKind, previewState } = useRemoteTextFilePreview(view.filePath, onReadTextFilePreview);
  const openFilePreview = useCallback(() => {
    setFilePreviewVisible(true);
    loadPreview();
  }, [loadPreview]);

  return (
    <View style={styles.payloadBody} testID="message.diffPayloadBody">
      <View style={[styles.payloadDiffHeaderBlock, { padding: layout.bodyPadding }]}>
        <Text selectable style={styles.payloadDiffPath} numberOfLines={2}>
          {view.filePath}
        </Text>
        <Text style={styles.payloadDiffStats}>{view.stats}</Text>
        <PayloadPathActions layout={layout} path={view.filePath}>
          {canPreview ? (
            <PayloadActionButton
              accessibilityLabel={t('message.renderer.readCurrentRemoteFile')}
              busy={previewState.status === 'loading'}
              label={previewState.status === 'unavailable'
                ? t('message.renderer.retryFilePreview')
                : t('message.renderer.readCurrentFile')}
              layout={layout}
              onPress={openFilePreview}
              testID="message.diffFilePreviewLoadButton"
            />
          ) : null}
        </PayloadPathActions>
      </View>
      {filePreviewVisible ? (
        <View
          style={[
            styles.payloadDiffFilePreviewBlock,
            {
              gap: layout.diffContentGap,
              padding: layout.bodyPadding,
            },
          ]}
          testID="message.diffFilePreviewBlock"
        >
          <Text style={styles.payloadDiffSectionTitle}>{t('message.renderer.currentFilePreview')}</Text>
          {previewState.status === 'loading' ? (
            <ActivityIndicator color={colors.textSecondary} />
          ) : null}
          <Text
            style={styles.payloadMediaHint}
            testID={previewState.status === 'ready' ? 'message.diffFilePreviewReady' : 'message.diffFilePreviewStatus'}
          >
            {textPreviewStatusText(previewState, canPreview, previewKind)}
          </Text>
          <ScrollView
            style={[styles.payloadDiffFilePreviewScroll, { maxHeight: layout.filePreviewMaxHeight }]}
            contentContainerStyle={[styles.payloadScrollContent, { padding: layout.bodyPadding }]}
          >
            <Text selectable style={[styles.payloadText, styles.payloadMonoText]} testID="message.diffFilePreviewText">
              {previewState.status === 'ready'
                ? previewState.data
                : textPreviewStatusText(previewState, canPreview, previewKind)}
            </Text>
          </ScrollView>
        </View>
      ) : null}
      <ScrollView
        style={styles.payloadDiffScroll}
        contentContainerStyle={[
          styles.payloadDiffContent,
          {
            gap: layout.diffContentGap,
            padding: layout.bodyPadding,
          },
        ]}
      >
        {view.sections.map((section) => (
          <View key={section.key} style={styles.payloadDiffSection} testID="message.diffCompareSection">
            <Text style={styles.payloadDiffSectionTitle}>{section.label}</Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              style={styles.payloadDiffCompareScroll}
              testID="message.diffCompareScroll"
            >
              <View style={[
                styles.payloadDiffCompareRow,
                {
                  gap: layout.diffPaneGap,
                  paddingBottom: layout.diffContentGap,
                },
              ]}>
                <DiffPayloadPane
                  emptyText={t('message.renderer.diffNoOldContent')}
                  layout={layout}
                  lines={section.oldLines}
                  prefix="-"
                  testID="message.diffCompareOldPane"
                  title={t('message.renderer.diffOldTitle')}
                  variant="old"
                />
                <DiffPayloadPane
                  emptyText={t('message.renderer.diffNoNewContent')}
                  layout={layout}
                  lines={section.newLines}
                  prefix="+"
                  testID="message.diffCompareNewPane"
                  title={t('message.renderer.diffNewTitle')}
                  variant="new"
                />
              </View>
            </ScrollView>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function DiffPayloadPane({
  emptyText,
  layout,
  lines,
  prefix,
  testID,
  title,
  variant,
}: {
  emptyText: string;
  layout: PayloadBodyLayout;
  lines: FormattedDiffPayloadLine[];
  prefix: '-' | '+';
  testID: string;
  title: string;
  variant: 'old' | 'new';
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={[styles.payloadDiffPane, { width: layout.diffPaneWidth }]} testID={testID}>
      <View style={styles.payloadDiffPaneHeader}>
        <Text style={styles.payloadDiffPaneTitle}>{title}</Text>
      </View>
      <View style={styles.payloadDiffPaneBody}>
        {lines.length > 0 ? (
          lines.map((line) => (
          <View
            key={line.key}
            style={[
              styles.payloadDiffCompareLine,
              { minHeight: layout.diffLineMinHeight },
              variant === 'old' ? styles.payloadDiffCompareLineOld : styles.payloadDiffCompareLineNew,
            ]}
            testID={variant === 'old' ? 'message.diffPayloadRow.delete' : 'message.diffPayloadRow.add'}
          >
            <Text style={[styles.payloadDiffLineNumber, { width: layout.diffLineNumberWidth }]}>{line.lineNumber}</Text>
            <Text style={[
              styles.payloadDiffLinePrefix,
              { width: layout.diffLinePrefixWidth },
              variant === 'old' ? styles.payloadDiffLinePrefixOld : styles.payloadDiffLinePrefixNew,
            ]}>
              {prefix}
            </Text>
            <Text selectable style={[
              styles.payloadDiffLineText,
              variant === 'old' ? styles.payloadDiffLineTextOld : styles.payloadDiffLineTextNew,
            ]} testID={variant === 'old' ? 'message.diffCompareOldLine' : 'message.diffCompareNewLine'}>
              {line.text || ' '}
            </Text>
          </View>
          ))) : (
          <Text style={styles.payloadDiffEmptyLine}>{emptyText}</Text>
        )}
      </View>
    </View>
  );
}

function FilePayloadBody({
  onResolveRemoteMedia,
  layout,
  payload,
  onReadTextFilePreview,
}: {
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  layout: PayloadBodyLayout;
  payload: Extract<MessagePayload, { kind: 'file' }>;
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>;
}) {
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const sourcePath = payload.sourcePath ?? '';
  const { accountGeneration } = useAuth();
  const fileContext = useContext(ChatFilePathContext);
  const [exporting, setExporting] = useState(false);
  const exportIdentity = JSON.stringify([accountGeneration, fileContext?.deviceId, fileContext?.sessionId, sourcePath]);
  const exportCurrent = useRef(exportIdentity); exportCurrent.current = exportIdentity;
  const exportBusy = useRef(false);
  const exportGeneration = useRef(0);
  useLayoutEffect(() => {
    exportCurrent.current = exportIdentity;
    exportGeneration.current += 1;
    exportBusy.current = false;
    setExporting(false);
    return () => { exportGeneration.current += 1; exportCurrent.current = ''; };
  }, [exportIdentity, onResolveRemoteMedia]);
  const exportFile = async () => {
    if (!onResolveRemoteMedia || exportBusy.current) return;
    const identity = exportIdentity;
    const generation = exportGeneration.current;
    const valid = () => exportCurrent.current === identity && exportGeneration.current === generation;
    exportBusy.current = true; setExporting(true);
    try {
      const resolved = await onResolveRemoteMedia({ kind: 'file', url: sourcePath, previewable: false }, { front: true });
      if (!valid()) return;
      const localUri = resolved.url.startsWith('file://') ? resolved.url : await downloadRemoteMediaShareTemp(resolved.url, resolved.mimeType, payload.title);
      if (!valid()) return;
      if (!localUri) throw new Error('download failed');
      const sharing = await import('expo-sharing');
      if (valid()) await sharing.shareAsync(localUri, { mimeType: resolved.mimeType });
    } catch {
      if (valid()) Alert.alert(t('files.browser.shareFailed'));
    } finally {
      if (valid()) { exportBusy.current = false; setExporting(false); }
    }
  };
  const bodyPresentation = useMemo(
    () => summarizeMessagePayloadBody(payload),
    [i18nInstance.language, payload],
  );
  const { canPreview, loadPreview, previewKind, previewState } = useRemoteTextFilePreview(sourcePath, onReadTextFilePreview);

  return (
    <View style={styles.payloadBody} testID="message.filePayloadBody">
      <View style={[
        styles.payloadMediaPlaceholder,
        {
          minHeight: layout.mediaPlaceholderMinHeight,
          padding: layout.bodyPadding,
        },
      ]}>
        <Text style={styles.payloadMediaKind}>{t('message.renderer.fileKind')}</Text>
        <Text selectable style={styles.payloadText}>
          {bodyPresentation.file?.displayPath ?? bodyPresentation.emptyText}
        </Text>
        {previewState.status === 'loading' ? (
          <ActivityIndicator color={colors.textSecondary} />
        ) : null}
        <Text style={styles.payloadMediaHint} testID={filePreviewStatusTestId(previewKind)}>
          {textPreviewStatusText(previewState, canPreview, previewKind)}
        </Text>
        <PayloadPathActions layout={layout} path={sourcePath}>
          {onResolveRemoteMedia && isDesktopLocalMediaUrl(sourcePath) ? (
            <PayloadActionButton
            accessibilityLabel={t('files.browser.exportShare')} label={t('files.browser.exportShare')}
            layout={layout} busy={exporting} onPress={() => { void exportFile(); }} testID="message.fileExportButton" />
          ) : null}

          {canPreview && previewState.status !== 'ready' ? (
            <PayloadActionButton
              accessibilityLabel={t('message.renderer.loadRemoteTextPreview')}
              busy={previewState.status === 'loading'}
              label={previewState.status === 'unavailable' ? t('message.renderer.retryPreview') : t('message.renderer.loadPreview')}
              layout={layout}
              onPress={loadPreview}
              testID="message.filePreviewLoadButton"
            />
          ) : null}
        </PayloadPathActions>
      </View>
      <ScrollView
        style={[styles.payloadScroll, { maxHeight: layout.textScrollMaxHeight }]}
        contentContainerStyle={[styles.payloadScrollContent, { padding: layout.bodyPadding }]}
      >
        <Text selectable style={[styles.payloadText, styles.payloadMonoText]} testID="message.filePreviewText">
          {previewState.status === 'ready' ? previewState.data : bodyPresentation.bodyText || bodyPresentation.emptyText}
        </Text>
      </ScrollView>
    </View>
  );
}

type RemoteTextFilePreviewLoadState =
  | Exclude<TextFilePreviewState, { status: 'unavailable' }>
  | { status: 'unavailable'; result: RemoteTextFilePreviewResult }
  | { status: 'unavailable'; message: string; size: number; limitMb?: number };

function useRemoteTextFilePreview(
  sourcePath: string,
  onReadTextFilePreview?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<RemoteTextFilePreviewResult>,
) {
  const { i18n: i18nInstance } = useTranslation();
  const [previewLoadState, setPreviewLoadState] = useState<RemoteTextFilePreviewLoadState>(
    { status: 'idle' },
  );
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewKind = useMemo(() => remoteFilePreviewKind(sourcePath), [sourcePath]);
  const canPreview = previewKind === 'text' && !!sourcePath && !!onReadTextFilePreview;

  useEffect(() => {
    previewSeqRef.current += 1;
    setPreviewLoadState({ status: 'idle' });
    return () => {
      previewSeqRef.current += 1;
      previewAbortRef.current?.abort();
    };
  }, [sourcePath, onReadTextFilePreview]);

  const loadPreview = useCallback(() => {
    if (!canPreview || previewLoadState.status === 'loading') return;
    const seq = ++previewSeqRef.current;
    previewAbortRef.current?.abort();
    const abort = new AbortController();
    previewAbortRef.current = abort;
    setPreviewLoadState({ status: 'loading' });
    void onReadTextFilePreview(sourcePath, { signal: abort.signal })
      .then((result) => {
        if (previewSeqRef.current !== seq) return;
        if (result.success && typeof result.data === 'string') {
          setPreviewLoadState({
            status: 'ready',
            data: result.data,
            size: result.size,
            limitMb: result.limitMb,
          });
          return;
        }
        setPreviewLoadState({
          status: 'unavailable',
          result,
        });
      })
      .catch((err) => {
        if (previewSeqRef.current !== seq) return;
        setPreviewLoadState({
          status: 'unavailable',
          message: err instanceof Error ? err.message : String(err),
          size: 0,
        });
      });
  }, [canPreview, onReadTextFilePreview, previewLoadState.status, sourcePath]);

  const previewState = useMemo<TextFilePreviewState>(() => {
    if (previewLoadState.status !== 'unavailable' || !('result' in previewLoadState)) {
      return previewLoadState;
    }
    return {
      status: 'unavailable',
      message: describeTextPreviewFailure(previewLoadState.result),
      size: previewLoadState.result.size,
      limitMb: previewLoadState.result.limitMb,
    };
  }, [i18nInstance.language, previewLoadState]);

  return { canPreview, loadPreview, previewKind, previewState };
}

type PayloadPathCopyState = 'idle' | 'copying' | 'copied' | 'failed';

function PayloadPathActions({
  children,
  layout,
  path,
}: {
  children?: ReactNode;
  layout: PayloadBodyLayout;
  path: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const [copyState, setCopyState] = useState<PayloadPathCopyState>('idle');
  const copySeqRef = useRef(0);
  const canCopy = path.trim().length > 0;

  useEffect(() => {
    copySeqRef.current += 1;
    setCopyState('idle');
  }, [path]);

  useEffect(() => {
    if (copyState === 'idle' || copyState === 'copying') return;
    const timer = setTimeout(() => setCopyState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [copyState]);

  const copyPath = useCallback(() => {
    if (!canCopy || copyState === 'copying') return;
    const seq = ++copySeqRef.current;
    setCopyState('copying');
    void writeClipboardText(path)
      .then(() => {
        if (copySeqRef.current === seq) setCopyState('copied');
      })
      .catch(() => {
        if (copySeqRef.current === seq) setCopyState('failed');
      });
  }, [canCopy, copyState, path]);

  if (!canCopy && !children) return null;

  return (
    <View style={styles.payloadActionBlock}>
      <View style={[styles.payloadActionRow, { gap: layout.actionGap }]} testID="message.payloadPathActions">
        {canCopy ? (
          <PayloadActionButton
            accessibilityLabel={t('message.renderer.copyRemoteFilePath')}
            busy={copyState === 'copying'}
            label={t('message.renderer.copyPath')}
            layout={layout}
            onPress={copyPath}
            testID="message.copyFilePathButton"
          />
        ) : null}
        {children}
      </View>
      {copyState === 'copied' || copyState === 'failed' ? (
        <Text style={styles.payloadPathCopyStatus} testID="message.copyFilePathStatus">
          {copyState === 'copied' ? t('message.renderer.copiedPath') : t('message.renderer.copyPathFailed')}
        </Text>
      ) : null}
    </View>
  );
}

function PayloadActionButton({
  accessibilityLabel,
  busy = false,
  disabled = false,
  label,
  layout,
  onPress,
  testID,
}: {
  accessibilityLabel?: string;
  /** 进行中:按钮只转圈、不显示文字(宽高由 minWidth/minHeight 保持不跳)。 */
  busy?: boolean;
  disabled?: boolean;
  label: string;
  layout: PayloadBodyLayout;
  onPress(): void;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const interactionDisabled = disabled || busy;
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ busy: busy || undefined, disabled: interactionDisabled }}
      disabled={interactionDisabled}
      onPress={interactionDisabled ? undefined : onPress}
      style={({ pressed }) => [
        styles.payloadOpenButton,
        {
          minHeight: layout.actionButtonMinHeight,
          minWidth: layout.actionButtonMinWidth,
        },
        pressed && styles.pressed,
        disabled && !busy && styles.disabled,
      ]}
      testID={testID}
    >
      {busy ? (
        <ActivityIndicator color={colors.textSecondary} size="small" />
      ) : (
        <Text style={styles.payloadOpenButtonText}>{label}</Text>
      )}
    </Pressable>
  );
}

function remoteMediaStatusText(state: RemoteMediaState, idleText = i18n.t('message.renderer.remoteMediaIdle')): string {
  if (state.status === 'loading') return i18n.t('message.renderer.remoteMediaLoading');
  if (state.status === 'ready') {
    const size = formatRemoteMediaSize(state.media.size);
    return [i18n.t('message.renderer.remoteMediaReady'), state.media.mimeType, size].filter(Boolean).join(' · ');
  }
  if (state.status === 'error') return i18n.t('message.renderer.remoteMediaFetchFailed', { message: state.message });
  return idleText;
}

function formatMediaPlayerStatus(
  status: MobileMediaPlayerStatus | null,
  kind: MobileMediaPlayerKind,
): string {
  const label = payloadMediaKindLabel(kind);
  if (!status) return i18n.t('message.renderer.mediaPending', { label });
  const progress = formatMediaPlayerProgress(status);
  switch (status.state) {
    case 'ready':
      return i18n.t('message.renderer.mediaLoaded', { label, progress });
    case 'playing':
      return i18n.t('message.renderer.mediaPlaying', { label, progress });
    case 'paused':
      return i18n.t('message.renderer.mediaPaused', { label, progress });
    case 'waiting':
      return i18n.t('message.renderer.mediaBuffering', { label, progress });
    case 'ended':
      return i18n.t('message.renderer.mediaEnded', { label, progress });
    case 'error':
      return i18n.t('message.renderer.mediaError', { label, error: status.error ? `: ${status.error}` : '' });
  }
}

function formatMediaPlayerProgress(status: MobileMediaPlayerStatus): string {
  if (typeof status.currentTime !== 'number' && typeof status.duration !== 'number') return '';
  const current = formatMediaPlayerTime(status.currentTime ?? 0);
  return typeof status.duration === 'number'
    ? ` · ${current} / ${formatMediaPlayerTime(status.duration)}`
    : ` · ${current}`;
}

function formatMediaPlayerTime(seconds: number): string {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const hh = Math.floor(safeSeconds / 3600);
  const mm = Math.floor((safeSeconds % 3600) / 60);
  const ss = safeSeconds % 60;
  if (hh > 0) return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  return `${mm}:${String(ss).padStart(2, '0')}`;
}

function formatMediaPayloadBody(
  payload: Extract<MessagePayload, { kind: 'media' }>,
  resolved: MobileResolvedRemoteMedia | null,
  state: RemoteMediaState,
  bodyText: string,
): string {
  const lines = [
    bodyText.trim() || i18n.t('message.renderer.mediaSourceUrl', { url: payload.media.url }),
  ];
  if (resolved) {
    const size = formatRemoteMediaSize(resolved.size);
    lines.push(
      i18n.t('message.renderer.mediaDownloadUrl', { url: resolved.url }),
      `MIME: ${resolved.mimeType}`,
      size ? i18n.t('message.renderer.mediaSize', { size }) : '',
      i18n.t('message.renderer.mediaExpiresAt', { time: resolved.expiresAt }),
    );
  } else if (state.status === 'error') {
    lines.push(i18n.t('message.renderer.mediaErrorLine', { message: state.message }));
  } else if (!payload.media.previewable && !bodyText.trim()) {
    lines.push(i18n.t('message.renderer.mediaDeviceLinkHint'));
  }
  return lines.filter(Boolean).join('\n');
}

function MessageControlButton({
  buttonSize,
  busy,
  copyState,
  disabled,
  id,
  iconSize,
  onPress,
}: {
  buttonSize: number;
  busy?: boolean;
  copyState: CopyMessageStatus | 'idle' | 'copying';
  disabled?: boolean;
  id: MobileMessageControlActionId;
  iconSize: number;
  onPress(): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={messageControlActionLabel(id, copyState)}
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      hitSlop={MESSAGE_CONTROL_HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => [
        styles.messageIconAction,
        { height: buttonSize, width: buttonSize },
        styles.messageIconActionTouchTarget,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID={messageControlActionTestID(id)}
    >
      {messageControlActionIcon(id, copyState, iconSize, colors, busy)}
    </Pressable>
  );
}

function MessageMoreButton({
  buttonSize,
  disabled,
  iconSize: size,
  onPress,
}: {
  buttonSize: number;
  disabled?: boolean;
  iconSize: number;
  onPress(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={t('message.renderer.moreActions')}
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      hitSlop={MESSAGE_CONTROL_HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => [
        styles.messageIconAction,
        { height: buttonSize, width: buttonSize },
        styles.messageIconActionTouchTarget,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID="message.moreButton"
    >
      <Ellipsis color={colors.textSecondary} size={size} strokeWidth={iconStroke.regular} />
    </Pressable>
  );
}

function MessageShareButton({
  buttonSize,
  iconSize: size,
  onPress,
}: {
  buttonSize: number;
  iconSize: number;
  onPress(): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <Pressable
      accessibilityLabel={t('session.shareImage.shareMessage')}
      accessibilityRole="button"
      hitSlop={MESSAGE_CONTROL_HIT_SLOP}
      onPress={onPress}
      style={({ pressed }) => [
        styles.messageIconAction,
        { height: buttonSize, width: buttonSize },
        styles.messageIconActionTouchTarget,
        pressed && styles.pressed,
      ]}
      testID="message.shareButton"
    >
      <ShareIcon color={colors.textSecondary} size={size} strokeWidth={iconStroke.regular} />
    </Pressable>
  );
}

function isMessageControlActionId(id: MessageActionBarItemId): id is 'copy' | 'edit' | 'fork' {
  return id === 'copy' || id === 'edit' || id === 'fork';
}

function messageControlActionLabel(
  id: MobileMessageControlActionId,
  copyState: CopyMessageStatus | 'idle' | 'copying',
): string {
  if (id === 'copy') return copyActionLabel(copyState);
  if (id === 'delete') return i18n.t('message.renderer.controlDelete');
  if (id === 'edit') return i18n.t('message.renderer.controlEdit');
  if (id === 'rewind') return i18n.t('message.renderer.controlRewind');
  return i18n.t('message.renderer.controlFork');
}

function messageControlActionTestID(id: MobileMessageControlActionId): string {
  if (id === 'copy') return 'message.copyButton';
  if (id === 'delete') return 'message.deleteButton';
  if (id === 'edit') return 'message.editButton';
  if (id === 'rewind') return 'message.rewindButton';
  return 'message.forkButton';
}

function messageControlActionIcon(
  id: MobileMessageControlActionId,
  copyState: CopyMessageStatus | 'idle' | 'copying',
  iconSize: number,
  colors: ThemeColors,
  busy = false,
): ReactNode {
  if (id === 'fork' && busy) {
    return <ActivityIndicator color={colors.textSecondary} size="small" />;
  }
  if (id === 'copy') {
    return copyState === 'copying'
      ? (
      <ActivityIndicator color={colors.textSecondary} size="small" />
    ) : copyState === 'copied'
        ? (
      <Check color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
    ) : (
      <Copy color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
    );
  }
  if (id === 'delete') return (
      <Trash2 color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
    );
  if (id === 'edit') return (
      <Pencil color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
    );
  if (id === 'rewind') return (
      <Undo2 color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
    );
  return (
    <Split color={colors.textSecondary} size={iconSize} strokeWidth={iconStroke.regular} />
  );
}

function mediaLabel(media: NormalizedToolMedia): string {
  const tail = media.url.split('/').pop() || media.url;
  return media.title || tail;
}

function findFirstUserMessageClientId(items: readonly MobileMessageRenderItem[]): string | undefined {
  for (const item of items) {
    const found = findFirstUserMessageClientIdInItem(item);
    if (found) return found;
  }
  return undefined;
}

interface WindowFrame {
  height: number;
  width: number;
  x: number;
  y: number;
}

function measureInWindow(
  target: unknown,
): Promise<WindowFrame | null> {
  return new Promise((resolve) => {
    const measurable = target as
      | {
      measureInWindow?: (
        callback: (x: number, y: number, width: number, height: number) => void,
      ) => void;
    } | null | undefined;
    if (!measurable?.measureInWindow) {
      resolve(null);
      return;
    }
    measurable.measureInWindow((x, y, width, height) => {
      if (![x, y, width, height].every(Number.isFinite)) {
        resolve(null);
        return;
      }
      resolve({ height, width, x, y });
    });
  });
}

function findFirstUserMessageClientIdInItem(
  item: MobileMessageRenderItem | MobileWorkChildItem,
): string | undefined {
  if (item.type === 'message' && item.message.kind === 'user') return messageClientId(item);
  if (item.type === 'work_group') {
    for (const child of item.children) {
      const found = findFirstUserMessageClientIdInItem(child);
      if (found) return found;
    }
  }
  return undefined;
}

/** 编辑入口的目标:最后一条真实用户消息。自动续跑等合成触发行不是用户发言,必须跳过(桌面同口径)。 */
export function findLastUserMessageClientId(items: readonly MobileMessageRenderItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const found = findLastUserMessageClientIdInItem(items[index]);
    if (found) return found;
  }
  return null;
}

function findLastUserMessageClientIdInItem(
  item: MobileMessageRenderItem | MobileWorkChildItem,
): string | null {
  if (item.type === 'message' && item.message.role === 'user') {
    return item.message.isSyntheticTrigger || item.message.systemCardType ? null : messageClientId(item);
  }
  if (item.type === 'work_group') {
    for (let index = item.children.length - 1; index >= 0; index--) {
      const found = findLastUserMessageClientIdInItem(item.children[index]);
      if (found) return found;
    }
  }
  return null;
}

function findLastUserInputClientId(items: readonly MobileMessageRenderItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const found = findLastUserInputClientIdInItem(items[index]);
    if (found) return found;
  }
  return null;
}

function findLastUserInputClientIdInItem(
  item: MobileMessageRenderItem | MobileWorkChildItem,
): string | null {
  if (item.type === 'message' && item.message.role === 'user') {
    const delivery = item.message.source.agentMeta?.delivery;
    return delivery === 'steer' ? null : messageClientId(item);
  }
  if (item.type === 'work_group') {
    for (let index = item.children.length - 1; index >= 0; index--) {
      const found = findLastUserInputClientIdInItem(item.children[index]);
      if (found) return found;
    }
  }
  return null;
}

function messageClientId(item: MobileMessageItem): string {
  return (
    item.message.source.clientId || item.message.source.id || item.message.key
  );
}

/** Host-stamped input a companion reply answers (agentMeta.replyToClientId). */
function readReplyToClientId(message: NormalizedRemoteMessage): string | null {
  const value = message.source.agentMeta?.replyToClientId;
  return typeof value === 'string' && value ? value : null;
}

/** A message the companion's reply can point back to: a visible message the owner typed. */
function isOwnerTypedMessage(message: NormalizedRemoteMessage | undefined): message is NormalizedRemoteMessage {
  return (
    !!message && message.kind === 'user' && !message.isSyntheticTrigger && !message.automationOrigin
    && !message.hookSource && !message.sessionOrigin && !message.systemCardType
  );
}

function CompanionTaskLetterText({ text, selectable, style }: { text: string; selectable: boolean; style: StyleProp<TextStyle> }) {
  if (Platform.OS !== 'ios' || text.length <= SELECTABLE_TEXT_RUN_MAX_UTF16_LENGTH) {
    return <MarkdownSelectableText selectable={selectable} style={style}>{text}</MarkdownSelectableText>;
  }
  const runs = [];
  for (let start = 0; start < text.length;) {
    const end = safeUtf16SliceEnd(text, start, SELECTABLE_TEXT_RUN_MAX_UTF16_LENGTH);
    runs.push(<MarkdownSelectableText key={start} selectable={selectable} style={style}>{text.slice(start, end)}</MarkdownSelectableText>);
    start = end;
  }
  return <View>{runs}</View>;
}

/**
 * Another task's reply delivered into a teammate chat (`agentMeta.origin.kind === 'session'`),
 * folded into a single left-aligned pill instead of a right-aligned user bubble (Desktop UserMessage botLetter).
 */
function isCompanionTaskLetterOrigin(message: NormalizedRemoteMessage): boolean {
  if (
    message.kind !== 'user'
    || !message.sessionOrigin
    || message.sessionOrigin.groupRequest
    || message.sessionOrigin.groupThread
    || message.sourcePlugin
    || message.hookSource
    || message.orcaCard
    || message.systemCardType
  ) {
    return false;
  }
  const origin = message.source.agentMeta?.origin;
  if (origin && typeof origin === 'object' && !Array.isArray(origin) && (origin as Record<string, unknown>).kind === 'orca') {
    return false;
  }
  return true;
}

/**
 * markdown 标题的字号档:h1 / h2 / h3+ 三档(见 markdownHeading* 的比例说明)。
 * 两处渲染路径(text_run 合并树与独立 heading 块)共用,避免再次分叉成
 * 「level <= 2 一刀切」那种只有两档、且第二档比正文还小的形态。
 */
function headingSizeStyle(
  styles: ReturnType<typeof makeStyles>,
  level: number,
): StyleProp<TextStyle> {
  if (level <= 1) return styles.markdownHeadingLarge;
  if (level === 2) return styles.markdownHeadingMedium;
  return styles.markdownHeadingSmall;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  messageFrame: { flex: 1, minHeight: 0 },
  messageList: { flex: 1 },
  messagesWithRoot: { justifyContent: 'flex-start' },
  messages: {
    flexGrow: 1,
    // Anchor a short conversation to the bottom (just above the composer) like a normal chat,
    // instead of pinning it to the top with dead space below. With flexGrow:1 this only affects
    // the under-one-screen case; once messages overflow the viewport the list scrolls normally.
    justifyContent: 'flex-end',
    gap: spacing.lg,
    paddingBottom: MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
  },
  messagesWide: {
    alignSelf: 'center',
    width: '100%',
  },
  focusedItem: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.borderStrong,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: -spacing.xs,
    padding: spacing.xs,
  },
  emptyCard: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 168,
    paddingHorizontal: spacing.lg,
  },
  emptyTitle: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  syncingTitle: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    marginTop: spacing.sm,
  },
  messageItem: {
    gap: 2,
    width: '100%',
  },
  shareSelectionContent: {
    flex: 1,
    minWidth: 0,
  },
  stickyShareOverlay: {
    height: SHARE_STICKY_CHECK_HEIGHT,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 5,
  },
  stickyShareControl: {
    alignItems: 'center',
    width: spacing.xl * 2,
  },
  sentInlineTextChunk: {
    flexBasis: '100%',
    flexShrink: 1,
    maxWidth: '100%',
  },
  companionThreadSummary: { maxWidth: '100%', marginTop: -2 },
  userMessageItem: {
    alignItems: 'flex-end',
  },
  agentMessageItem: {
    alignItems: 'stretch',
  },
  bubble: messageBubbleBase,
  bubbleCompact: compactMessageBubble,
  bubbleRich: {
    gap: spacing.sm,
  },
  companionAnswer: { backgroundColor: colors.surface, borderWidth: 0, paddingHorizontal: 0 },
  companionContinuedAnswer: { paddingTop: 0 },
  companionQuote: { alignSelf: 'stretch', marginBottom: spacing.xs },
  // Desktop BotAvatar sm (28) + gap-2.5; the task card reuses the same inset.
  companionAvatarRow: { flexDirection: 'row', alignItems: 'flex-start', gap: COMPANION_AVATAR_GAP },
  // A continued reply shares the process row's avatar and uses the smaller within-turn gap.
  companionContinuedRow: { marginTop: -spacing.sm },
  companionAvatarSlot: { flexShrink: 0, marginTop: 2 },
  companionProcessAvatarSlot: { flexShrink: 0 },
  companionAvatarPlaceholder: { width: COMPANION_AVATAR_SIZE },
  companionAvatarContent: { flex: 1, minWidth: 0 },
  companionProcessContent: { paddingTop: 2 },
  companionAvatarInset: { paddingLeft: COMPANION_AVATAR_SIZE + COMPANION_AVATAR_GAP },
  companionLetterExpanded: {
    alignSelf: 'stretch',
    borderLeftColor: colors.border,
    borderLeftWidth: 2,
    gap: spacing.xs,
    marginTop: spacing.xs,
    paddingLeft: spacing.md,
  },
  companionLetterBody: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
  companionTimeGroup: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    marginBottom: spacing.md,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  userBubble: userMessageBubble(colors),
  agentBubble: {
    alignSelf: 'stretch',
    backgroundColor: colors.surface,
    borderColor: colors.surface,
    borderWidth: 0,
    maxWidth: '100%',
    paddingHorizontal: 0,
    paddingVertical: spacing.xs,
  },
  hookSourceBubble: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  hookSourceHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    marginBottom: spacing.xs,
  },
  hookSourceTitle: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  hookSourceChannel: {
    color: colors.textTertiary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  messageText: { color: colors.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge },
  automationOriginRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 4,
    maxWidth: '86%',
  },
  automationOriginText: {
    color: colors.textTertiary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  sourceLabelStack: {
    alignItems: 'flex-start',
    gap: 2,
    maxWidth: '86%',
  },
  sourceLabelStackUser: {
    alignItems: 'flex-end',
  },
  failedSamplingAttemptText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  collapseMeasureWrap: {
    // left/right 与 `bubble` 基础样式的水平 padding(spacing.md)绑定——
    // bubbleCompact 显式覆盖为同值,bubbleRich 未覆盖(继承基础值)。若未来
    // 任何气泡变体改水平 padding,这里必须同步,否则测量宽度偏离正文实际
    // 可用宽度,临界行数(尤其自动任务的 4 行阈值)会误判收起/不收起。
    left: spacing.md,
    opacity: 0,
    position: 'absolute',
    right: spacing.md,
    top: 0,
  },
  collapseToggleText: {
    alignSelf: 'flex-start',
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    // Text onPress 无 hitSlop,靠 padding 把点击区撑到 ~32pt 高。
    paddingVertical: spacing.xs,
  },
  systemCard: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    padding: spacing.md,
  },
  systemCardTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
  },
  systemCardBody: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  systemCardRows: {
    gap: spacing.sm,
  },
  systemCardRow: {
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    paddingTop: spacing.sm,
  },
  systemCardLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  systemCardValue: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  autoResumeSeparator: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  autoResumeDivider: {
    backgroundColor: colors.border,
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  autoResumeSeparatorPill: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.xs,
    maxWidth: '78%',
    minHeight: 28,
    paddingHorizontal: spacing.sm,
  },
  autoResumeSeparatorText: {
    color: colors.textTertiary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  autoResumeRow: {
    alignSelf: 'stretch',
  },
  autoResumeHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.xs,
  },
  autoResumeIconSlot: {
    alignItems: 'center',
    height: 18,
    justifyContent: 'center',
    width: iconSize.md,
  },
  autoResumeTitle: {
    color: colors.textSecondary,
    flexShrink: 1,
    flexGrow: 0,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  autoResumeSummary: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  autoResumeHeaderSpacer: {
    flex: 1,
    minWidth: spacing.xs,
  },
  autoResumeDetailPanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: spacing.xs,
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  autoResumeDetailLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  autoResumeDetailText: {
    color: colors.textSecondary,
    fontFamily: monoFont,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    marginTop: 2,
  },
  autoResumeDetailMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  autoResumeDetailMetaWithReason: {
    marginTop: spacing.sm,
  },
  autoResumeDetailMetaText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  // ── agent-switch 分隔线 + 药丸(对齐桌面 AgentSwitchCard)────────────────
  agentSwitchWrap: {
    paddingVertical: spacing.sm,
  },
  agentSwitchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  agentSwitchDivider: {
    backgroundColor: colors.border,
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  agentSwitchPill: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  agentSwitchPillInteractive: {
    minHeight: 44,
  },
  agentSwitchPillText: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    fontWeight: fontWeight.medium,
  },
  // 分隔点:纯语义三级色,不再叠透明度「做淡」(§3 硬规则 1)。
  agentSwitchDot: {
    color: colors.textTertiary,
  },
  agentSwitchModel: {
    fontFamily: monoFont,
    fontWeight: fontWeight.regular,
  },
  agentSwitchCoverage: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    textAlign: 'center',
  },
  agentSwitchHandoffPanel: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  agentSwitchHandoffTitle: {
    color: colors.textTertiary,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    fontWeight: fontWeight.regular,
    marginBottom: spacing.xs,
  },
  agentSwitchHandoffText: {
    color: colors.textSecondary,
    fontFamily: monoFont,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  markdownBody: {},
  // 外链 / 会话深链等一切可点行内元素:**只有下划线**,不加粗、不换色、不换字体
  // (DESIGN.md §14.5;GitHub 的 `.markdown-body a` 同样只有 text-decoration)。
  //
  // 刻意**不写 color**:必须继承所在上下文的颜色。表头(markdownTableHeaderCell 用
  // textSecondary)、引用块等非正文色上下文里,写死 textPrimary 会让链接相对周围的
  // 不可点文本**除下划线之外还变色**,违反「可点态只多一条横线」(PR #1144 review 实捉)。
  markdownLink: {
    textDecorationLine: 'underline',
  },
  sessionLinkChipText: { backgroundColor: colors.surfaceChip },
  taskReference: {
    backgroundColor: colors.surfaceChip, color: colors.textPrimary,
    fontSize: typeScale.caption, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular,
  },
  // 对齐桌面聊天 markdown:<strong> 走浏览器默认 700,与 400 正文拉开明显对比。
  markdownStrong: { fontWeight: fontWeight.bold },
  markdownEmphasis: { fontStyle: 'italic' },
  // inline 公式:按数学排版规则区分变量斜体与符号/数字/函数正体,衬线体对齐 KaTeX
  // 气质,上标改走西文字体避免中文字体把 ¹²³ 放大成全角尺寸,下标走缩小字号统一基线。
  markdownMathVar: {
    fontFamily: Platform.select({ ios: 'Times New Roman', android: 'serif', default: 'serif' }),
    fontStyle: 'italic',
  },
  markdownMathText: {
    fontFamily: Platform.select({ ios: 'Times New Roman', android: 'serif', default: 'serif' }),
    fontStyle: 'normal',
  },
  markdownMathSup: {
    fontFamily: Platform.select({ ios: 'Helvetica Neue', android: 'sans-serif', default: undefined }),
    fontStyle: 'normal',
  },
  markdownStrike: { textDecorationLine: 'line-through' },
  markdownUnderlineStrike: { textDecorationLine: 'underline line-through' },
  // 行内 code:零底色 + 等宽字体 + 文字压暗(参照 Codex 客户端)。
  // 不给底色是平台约束:RN 嵌套在 Text 内的 inline 片段只认 backgroundColor,不认
  // borderRadius,底色在这里只能是直角方块,成段
  // 中文里一排方块比没有底色更糟。桌面走的是 GitHub 淡底 + 6px 圆角(CSS 能实现),
  // 两端形态刻意不同 —— 取值与理由见 chatInlineCodeText。
  markdownInlineCode: {
    color: colors.chatInlineCodeText,
    fontFamily: monoFont,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
  // 已验证存在的文件/目录路径 chip:**只加一条下划线,其它什么都不动**
  // (权威规则见 docs/design-rules/DESIGN.md §14.5,对齐 GitHub 的口径 ——
  // `.markdown-body code` 刻意不定义 color、纯靠继承,可点与不可点的行内 code
  // 差别只在那条横线)。
  //
  // 刻意**不**再写 color 与 fontWeight:本样式总是叠在 markdownInlineCode 之后,
  // 于是可点的行内 code 与不可点的行内 code 同色同字重,只差下划线 —— 差异越单一,
  // 「有横线 = 能点」这条规则越可信。早先这里钉 textPrimary + medium 是因为当时
  // 下划线还不是主信号,怕可点的比不可点的更淡;现在信号收敛到下划线,压暗是行内
  // code 的排版语义,继承它才是对的。
  markdownPathChip: {
    textDecorationLine: 'underline',
  },
  markdownInlineImage: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.control,
  },
  markdownHeading: {
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  // 三档标题,行高刻意选到能与 desktop 的相对比例对齐(desktop 正文 15:h1 20/1.4、
  // h2 18/1.556、h3 16/1.5≈正文;mobile 正文 17):
  //   h1  20/28 = 1.400  ← 与 desktop h1 的 1.4 相同
  //   h2  18/28 = 1.556  ← 与 desktop h2 的 1.556 相同
  //   h3+ 17/26          ← 与正文同字号,靠 medium 区分(同 desktop 让 h3 贴近正文)
  // 20/28 与 18/28 都是 lineHeight 阶梯里既有的 listTitle 配对,未扩档。
  // 改前 h1/h2 都是 bodyLarge(17)=正文字号、h3-h6 是 caption(12)——标题比正文还小。
  markdownHeadingLarge: {
    fontSize: typeScale.title,
    lineHeight: lineHeight.listTitle,
  },
  markdownHeadingMedium: {
    fontSize: typeScale.subtitle,
    lineHeight: lineHeight.listTitle,
  },
  markdownHeadingSmall: {
    fontSize: typeScale.bodyLarge,
    lineHeight: lineHeight.bodyLarge,
  },
  // 竖线对齐本文件 styles.rail(chatCodeBorder + 2px)——界面里「块引导竖线」是
  // 一套统一的视觉语言,淡是设计意图;引用块不另搞一套(desktop 侧同样跟随
  // --agent-actions-rail)。
  markdownQuote: {
    borderLeftColor: colors.chatCodeBorder,
    borderLeftWidth: 2,
    paddingLeft: spacing.sm,
  },
  // 引用正文与正文同色:textSecondary 对 surface 仅 3.1:1(light)/ 3.4:1(dark),
  // 低于 WCAG AA 4.5:1,而 `>` 常承载本轮最该看的内容 —— 这是引用块唯一要修的
  // 问题。「这是引用」由 rail + 内缩表达,不靠压低正文对比度。
  markdownQuoteText: {
    color: colors.textPrimary,
  },
  markdownListRow: { flexDirection: 'row', gap: spacing.sm },
  // text_run 合并树里的列表 marker 前缀(不占固定列宽,颜色与原 marker 一致)。
  markdownListMarkerInline: {
    color: colors.textPrimary,
  },
  // 编号/项目符号与列表项正文同色(对齐 desktop 的 list-decimal / list-disc:
  // 那边 marker 本就继承正文色)。编号在实际使用中承担段落引导,弱化到
  // 3.1:1 会让扫读整段丢失。
  markdownListMarker: {
    color: colors.textPrimary,
    fontSize: typeScale.bodyLarge,
    lineHeight: lineHeight.bodyLarge,
    textAlign: 'right',
    width: 24,
  },
  markdownTaskMarker: {
    borderColor: colors.borderStrong,
    borderRadius: radius.micro,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    marginTop: 3,
    minHeight: 16,
    overflow: 'hidden',
    textAlign: 'center',
    width: 16,
  },
  markdownListText: { flex: 1 },
  markdownCodeFrame: {
    alignSelf: 'stretch',
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    maxWidth: '100%',
    minWidth: 0,
    overflow: 'hidden',
  },
  markdownCodeContent: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  markdownCodeContentWithCopy: {
    // Keep code beside the floating action and its hitSlop, including on one-line blocks.
    paddingRight: spacing.sm + spacing.xxl + spacing.md,
    minHeight: spacing.sm + spacing.xxl + spacing.sm,
  },
  markdownCodeText: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontFamily: monoFont,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    maxWidth: '100%',
  },
  // 语法着色:只上 color,其余(字体/字号/行高)继承 markdownCodeText —— 嵌套 Text
  // 只支持有限样式,且改字号会让同一行的 token 高低不齐。
  syntaxKeyword: { color: colors.syntaxKeyword },
  syntaxString: { color: colors.syntaxString },
  syntaxComment: { color: colors.syntaxComment },
  syntaxNumber: { color: colors.syntaxNumber },
  syntaxFunction: { color: colors.syntaxFunction },
  syntaxProperty: { color: colors.syntaxProperty },
  markdownTableScroll: {
    maxWidth: '100%',
  },
  markdownTable: {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  markdownTableRow: {
    flexDirection: 'row',
  },
  markdownTableHeaderRow: {
    backgroundColor: colors.surfaceElevated,
  },
  markdownTableCell: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRightColor: colors.border,
    borderRightWidth: StyleSheet.hairlineWidth,
    color: colors.textPrimary,
    flexShrink: 0,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  markdownTableHeaderCell: {
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  detailText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  italicText: { fontStyle: 'italic' },
  thinkingStrong: { fontWeight: fontWeight.medium },
  thinkingCode: { fontFamily: monoFont, fontStyle: 'normal' },
  attachmentStrip: { gap: spacing.sm, marginBottom: spacing.xs, maxWidth: '100%' },
  attachmentStripLeft: { alignItems: 'flex-start' },
  attachmentStripRight: { alignItems: 'flex-end' },
  attachmentFileColumn: { gap: spacing.xs, maxWidth: '100%' },
  attachmentFileColumnRight: { alignItems: 'flex-end' },
  attachmentImageWrap: { borderRadius: radius.container, overflow: 'hidden' },
  attachmentImagePending: { backgroundColor: colors.surfaceChip, borderRadius: radius.container },
  attachmentImageFallback: {
    alignItems: 'center',
    gap: 2,
    justifyContent: 'center',
    padding: spacing.sm,
  },
  // tool 产出媒体独立块:agent 侧左对齐,逐个竖排(图片 attachment 帧自带圆角)。
  toolMediaBlock: { alignItems: 'flex-start', maxWidth: '100%' },
  audioReplyInset: { alignSelf: 'stretch' },
  pluginResultCard: {
    alignSelf: 'stretch',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
  },
  pluginResultCardText: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  imagePreviewWrap: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.container,
    overflow: 'hidden',
    width: 148,
  },
  imagePreview: { height: 96, width: 148 },
  imagePreviewFallback: {
    gap: 2,
    justifyContent: 'center',
    padding: spacing.sm,
  },
  mediaPlaceholder: {
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
    minHeight: 86,
    padding: spacing.sm,
    width: 160,
  },
  mediaKind: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  mediaTitle: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  mediaHint: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.micro },
  fileChip: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.xs,
    maxWidth: '100%',
    minHeight: 32,
    paddingHorizontal: spacing.sm,
  },
  fileIconFrame: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Basis auto, not `flex: 1`: a content-sized chip (left-aligned strip, group wrapper) would give the name zero width.
  fileText: { flexGrow: 1, flexShrink: 1, minWidth: 0 },
  fileName: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  diffCard: {
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    gap: spacing.xs,
    padding: spacing.sm,
  },
  diffPath: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  diffStats: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  diffRows: { gap: 2 },
  diffLine: { fontSize: typeScale.caption, lineHeight: lineHeight.micro },
  diffDelete: { color: colors.textSecondary },
  diffAdd: { color: colors.textPrimary, fontWeight: fontWeight.medium },
  diffMore: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  batchEditHint: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    color: colors.textSecondary,
    alignSelf: 'flex-end',
  },
  messageActionBar: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 2,
    marginTop: 0,
  },
  // Keep the row occupied while a reply streams so completion controls can appear
  // without changing the message's measured height in the middle of a turn.
  messageActionSlot: { minHeight: MESSAGE_CONTROL_TOUCH_SIZE },
  userMessageActionBar: { justifyContent: 'flex-end' },
  agentMessageActionBar: { justifyContent: 'flex-start' },
  messageIconAction: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  messageIconActionTouchTarget: {
    minHeight: MESSAGE_CONTROL_TOUCH_SIZE,
    minWidth: MESSAGE_CONTROL_TOUCH_SIZE,
  },
  messageActionMeta: {
    alignSelf: 'center',
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.bodyRelaxed,
  },
  foldPlain: { alignSelf: 'stretch' },
  foldCard: {
    alignSelf: 'stretch',
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  // 空 body 协同卡的静态表头(无 chevron、无折叠)。
  orcaStaticHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  foldHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  foldHeaderPlain: {
    gap: 6,
    minHeight: 22,
    paddingHorizontal: 0,
    paddingVertical: 2,
  },
  pressed: { opacity: 0.72 },
  disabled: { opacity: 0.42 },

  forkOriginRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  forkOriginLine: {
    backgroundColor: colors.border,
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  forkOriginButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 30,
    paddingHorizontal: spacing.sm,
  },
  forkOriginText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  loadEarlierButton: {
    alignItems: 'center',
    alignSelf: 'center',
    borderRadius: radius.pill,
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  loadEarlierText: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
  foldText: { flex: 1, minWidth: 0 },
  foldTitle: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  foldTitlePlain: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
  },
  foldSubtitle: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, marginTop: 2 },
  foldBody: { paddingHorizontal: spacing.md, paddingBottom: spacing.md },
  foldBodyPlain: {
    paddingBottom: 0,
    paddingHorizontal: 0,
    paddingTop: spacing.xs,
  },
  rail: {
    borderLeftColor: colors.chatCodeBorder,
    borderLeftWidth: 2,
    paddingLeft: spacing.md,
  },
  stack: { gap: spacing.md },
  stackSmall: { gap: spacing.sm },
  workActivityStack: { gap: 0 },
  // thinking 与 tool group 都由内部 28pt 行高控制；外层不再追加组间距，
  // 否则每段 thinking 前后会比连续工具行多出 8pt，视觉节奏不一致。
  workGroupStack: { gap: 0 },
  workGroupElapsed: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.caption,
  },
  workThinkingRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 6,
    minHeight: 28,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  workThinkingRowExpanded: { alignItems: 'flex-start' },
  workThinkingText: { flex: 1, minWidth: 0 },
  workActivityText: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
  workThinkingMeasureWrap: {
    left: 0,
    opacity: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  imageDeliveryHint: {
    color: colors.textSecondary, fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption, fontWeight: fontWeight.regular,
  },
  imageDeliveryRetry: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start', paddingHorizontal: spacing.sm },
  imageDeliveryRetryText: {
    color: colors.textPrimary, fontSize: typeScale.body,
    lineHeight: lineHeight.body, fontWeight: fontWeight.medium,
  },
  toolInputPreview: {
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toolInputActionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: MESSAGE_CONTROL_TOUCH_SIZE,
    paddingHorizontal: spacing.sm,
  },
  ...toolActivityStyles(colors),
  toolResultPreview: {
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    gap: spacing.xs,
  },
  toolResultHint: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    paddingBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  payloadModal: {
    backgroundColor: colors.surface,
    flex: 1,
  },
  // alignItems / minHeight 由 headerLayout 按横竖屏注入(横屏紧凑单行)。
  payloadHeader: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: spacing.md,
  },
  payloadHeaderText: { flex: 1, minWidth: 0 },
  // 面板大标题:§3 20/25 · 600。
  payloadTitle: { color: colors.textPrimary, fontSize: typeScale.title, fontWeight: fontWeight.semibold, lineHeight: lineHeight.title },
  payloadGalleryCount: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    marginTop: 2,
  },
  payloadHeaderActions: {
    flexShrink: 0,
    gap: spacing.xs,
  },
  payloadHeaderPrimaryActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  payloadHeaderButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 36,
    justifyContent: 'center',
    minHeight: 36,
    width: 36,
  },
  payloadHeaderStatus: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  payloadCloseButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 40,
    minHeight: 40,
    justifyContent: 'center',
    width: 40,
  },
  payloadCloseText: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  payloadViewerBody: {
    flex: 1,
    minHeight: 0,
  },
  payloadBody: { flex: 1 },
  payloadScroll: {
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    // 空间不足(典型:横屏)时源码区让位给上方主体(图表/播放器),自身滚动兜底。
    flexShrink: 1,
    maxHeight: 220,
  },
  // 沉浸式 mermaid 查看器的浮动操作区(复制/关闭),悬于图表右上角。
  payloadFloatingActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    position: 'absolute',
  },
  // 浮动按钮需要实底色,否则悬在图表线条上看不清。
  payloadFloatingButton: {
    backgroundColor: colors.surface,
  },
  payloadScrollContent: {
    padding: spacing.lg,
  },
  payloadText: { color: colors.textPrimary, fontSize: typeScale.bodyLarge, lineHeight: lineHeight.bodyLarge },
  payloadMonoText: { fontFamily: monoFont, fontSize: typeScale.footnote, lineHeight: lineHeight.bodySmall },
  payloadDiffHeaderBlock: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    padding: spacing.lg,
  },
  payloadDiffPath: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  payloadDiffStats: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.bodySmall,
  },
  payloadDiffFilePreviewBlock: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  payloadDiffFilePreviewScroll: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: 220,
  },
  payloadDiffScroll: {
    flex: 1,
  },
  payloadDiffContent: {
    gap: spacing.lg,
    padding: spacing.lg,
  },
  payloadDiffSection: {
    gap: spacing.sm,
  },
  payloadDiffCompareScroll: {
    width: '100%',
  },
  payloadDiffSectionTitle: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    textTransform: 'uppercase',
  },
  payloadDiffCompareRow: {
    flexDirection: 'row',
    gap: spacing.md,
    paddingBottom: spacing.xs,
  },
  payloadDiffPane: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    width: 320,
  },
  payloadDiffPaneHeader: {
    backgroundColor: colors.surfaceChip,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  payloadDiffPaneTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  payloadDiffPaneBody: {
    paddingVertical: spacing.xs,
  },
  payloadDiffCompareLine: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    minHeight: 24,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  payloadDiffCompareLineOld: {
    backgroundColor: colors.surfaceElevated,
  },
  payloadDiffCompareLineNew: {
    backgroundColor: colors.surface,
  },
  payloadDiffLineNumber: {
    color: colors.textTertiary,
    fontFamily: monoFont,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.bodySmall,
    marginRight: spacing.sm,
    textAlign: 'right',
    width: 34,
  },
  payloadDiffLinePrefix: {
    fontFamily: monoFont,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
    marginRight: spacing.sm,
    textAlign: 'center',
    width: 14,
  },
  payloadDiffLinePrefixOld: {
    color: colors.textSecondary,
  },
  payloadDiffLinePrefixNew: {
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  payloadDiffLineText: {
    flex: 1,
    fontFamily: monoFont,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.bodySmall,
  },
  payloadDiffLineTextOld: {
    color: colors.textSecondary,
    textDecorationLine: 'line-through',
  },
  payloadDiffLineTextNew: {
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  payloadDiffEmptyLine: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.bodySmall,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  payloadMediaPlayerFrame: {
    backgroundColor: colors.surfaceChip,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    minHeight: 300,
    width: '100%',
  },
  payloadMediaPlayer: {
    flex: 1,
    minHeight: 260,
    width: '100%',
  },
  payloadMediaPlayerStatus: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    textAlign: 'center',
  },
  payloadMediaPlaceholder: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 260,
    padding: spacing.xl,
  },
  payloadMediaKind: { color: colors.textPrimary, fontSize: typeScale.title, lineHeight: lineHeight.title, fontWeight: fontWeight.medium },
  payloadMediaHint: { color: colors.textSecondary, fontSize: typeScale.body, lineHeight: lineHeight.body, textAlign: 'center' },
  payloadActionBlock: {
    alignItems: 'center',
    gap: spacing.xs,
    width: '100%',
  },
  payloadActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'center',
  },
  payloadOpenButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 38,
    paddingHorizontal: spacing.lg,
  },
  payloadOpenButtonText: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  payloadPathCopyStatus: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    textAlign: 'center',
  },
  todoRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, minHeight: 32 },
  todoRowPending: { opacity: 0.72 },
  todoMark: { alignItems: 'center', justifyContent: 'center', width: 22 },
  todoCopy: { flex: 1, minWidth: 0 },
  todoText: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  todoPending: { color: colors.textTertiary },
  todoDone: { fontWeight: fontWeight.medium },
});

const useMessageReadingStyles = createReadingStyles(makeStyles, [
  'messageText', 'companionLetterBody', 'pluginResultCardText',
  'markdownHeadingLarge', 'markdownHeadingMedium', 'markdownHeadingSmall',
  'markdownInlineCode', 'markdownCodeText', 'markdownListMarker', 'markdownTableCell',
]);

export function MarkdownBody(props: Parameters<typeof MarkdownBodyBase>[0]) {
  const instanceKey = useId();
  const origin = useContext(ChatFilePathContext);
  const heavyContentVisible = useContext(MessageHeavyContentVisibilityContext);
  const withVisibility = (content: ReactNode, visible: boolean) => (
    <MessageHeavyContentVisibilityContext.Provider value={heavyContentVisible && visible}>{content}</MessageHeavyContentVisibilityContext.Provider>
  );
  const nativeProps = { ...props, androidTableSelection: false };
  const renderMedia = (node: RichNode, visible: boolean) => withVisibility(<RichAnswerMedia node={node} body={nativeProps} />, visible);
  // The annotation canvas loads its image with the same rules as answer images: task
  // files and managed media are fetched from the computer like any answer image.
  const resolveRemoteMedia = useContext(MarkdownRemoteMediaContext);
  const loadImage = useCallback(async (url: string, signal: AbortSignal) => {
    if (!resolveRemoteMedia) throw new Error('remote media unavailable');
    return (await resolveRemoteMedia({ kind: 'image', url, previewable: true }, { signal })).url;
  }, [resolveRemoteMedia]);
  const resolveImageUrl = (raw: string): string | null => {
    if (nativeProps.publicMediaOnly && !isMobileMarkdownImageDirectUrl(raw)) return null;
    return /^(?:https?|cindy-media):\/\//.test(raw) ? raw
      : mobileMarkdownManagedImagePreviewUrl(raw, origin?.workdir, nativeProps.markdownImageCacheKey, origin?.remoteHostId, origin?.sessionId);
  };
  const parts = useMemo(() => (props.renderRichAnswers ? splitRichAnswer(props.text) : []), [props.text, props.renderRichAnswers]);
  if (!parts.some((part) => part.kind === 'rich')) return <MarkdownBodyBase {...props} />;
  return (
    <View style={{ gap: spacing.lg }}>{parts.map((part) => part.kind === 'rich'
    ? (
          <RichAnswer renderMedia={renderMedia} resolveImageUrl={resolveImageUrl} loadImage={loadImage} key={part.key} source={part.source} complete={part.complete || !props.streaming}
        stateKey={`${origin?.deviceId ?? ''}:${origin?.sessionId ?? ''}:${props.richStateKey ?? props.markdownImageCacheKey ?? instanceKey}:${part.key}`}
        renderMarkdown={(text, id, visible) => withVisibility(<MarkdownBodyBase {...nativeProps} text={text} markdownImageCacheKey={`${props.markdownImageCacheKey}:${part.key}:${id}`} />, visible)} />
        ) : (
          <MarkdownBodyBase {...nativeProps} key={part.key} text={part.source} streaming={!part.complete && props.streaming} />),
      )}</View>
  );
}

/** Each composed column supplies its actual width; media never assumes a full message row. */
function RichAnswerMedia({ node, body }: { node: RichNode; body: Parameters<typeof MarkdownBodyBase>[0];
}) {
  const styles = useMessageReadingStyles();
  const origin = useContext(ChatFilePathContext);
  const resolver = useContext(MarkdownRemoteMediaContext);
  const visible = useContext(MessageHeavyContentVisibilityContext);
  const [width, setWidth] = useState(0);
  const raw = richMediaSource(node);
  if (!raw || (node.kind !== 'image' && node.kind !== 'video' && node.kind !== 'audio')) return null;
  if (body.publicMediaOnly && !isMobileMarkdownImageDirectUrl(raw)) {
    return <Text style={styles.messageText}>{richString(node, 'alt') || richString(node, 'label') || '◇'}</Text>;
  }
  if (node.kind === 'video' && youtubeVideo(raw)) return (
      <VideoSitePreview src={raw} title={richString(node, 'alt', 'YouTube')} />
    );
  const direct = /^(?:https?|xdt-audio|xdt-video|cindy-media):\/\//.test(raw);
  const resolveUrl = node.kind === 'video' ? mobileMarkdownImageUrlForWorkdir : mobileMarkdownManagedImagePreviewUrl;
  const url = direct ? raw : resolveUrl(raw, origin?.workdir, body.markdownImageCacheKey, origin?.remoteHostId, origin?.sessionId);
  // Images outside workdir retain explicit-open. Managed videos prepare a paused preview.
  if (!url) return (
      <MarkdownBodyBase {...body} text={richMarkdown(node) ?? ''} streaming={false} />
    );
  const label = richString(node, 'alt', node.kind);
  const media: NormalizedToolMedia = { kind: node.kind, url, title: label, previewable: isDirectPreviewableMediaUrl(url) };
  // Rich answers also render outside LegendList (cloud companions). Keep ordinary
  // state there, but remount the preview when a recycled row or streamed media
  // patch changes its identity, so resolved thumbnails/errors cannot cross images.
  const previewKey = JSON.stringify([origin?.deviceId, origin?.sessionId, body.richStateKey ?? body.markdownImageCacheKey, node.id, url]);
  const visual = richVisualStyle(node);
  const imageWidth = typeof visual.width === 'number' || typeof visual.width === 'string'
    ? width : Math.min(body.layout.imagePreviewWidth, width);
  const naturalFrameHeight =
    (imageWidth * body.layout.imagePreviewHeight) / body.layout.imagePreviewWidth;
  const imageHeight = Math.min(typeof visual.maxHeight === 'number' ? visual.maxHeight : Infinity,
    Math.max(typeof visual.minHeight === 'number' ? visual.minHeight : 0,
      typeof visual.height === 'number' ? visual.height : naturalFrameHeight));
  const layout = { ...body.layout, imagePreviewWidth: imageWidth,
    imagePreviewHeight: imageHeight,
    mediaPreviewWidth: Math.min(body.layout.mediaPreviewWidth, width),
    markdownTableAvailableWidth: Math.min(body.layout.markdownTableAvailableWidth, width) };
  return (
    <View style={{ minWidth: 0 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
    {width > 0 && node.kind === 'video' ? (
        <InlineVideoPlayer key={previewKey} url={url} label={label}
      width={width} visible={visible} resolve={resolver}
      onOpen={body.onOpenPayload ? () => body.onOpenPayload!(buildMediaPayload(media, label)) : undefined} />
      ) : width > 0 ? (
        <MediaPreview key={previewKey} layout={layout} media={media} label={label} onResolveRemoteMedia={resolver}
      usePreviewState={useState}
      onOpen={body.onOpenPayload ? () => body.onOpenPayload!(buildMediaPayload(media, label)) : undefined}
      onOpenAudioPayload={body.onOpenPayload} />
      ) : null}
  </View>
  );
}

function GeneratedImageRetry({ imageId, onRetry }: { imageId: string; onRetry?: (id: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <View>
    <Text style={styles.imageDeliveryHint}>{t(failed ? 'chat:imageDelivery.retryFailed' : 'chat:imageDelivery.failed')}</Text>
    {onRetry && (
        <Pressable accessibilityRole="button" disabled={pending} style={styles.imageDeliveryRetry} onPress={async () => {
      setPending(true); setFailed(false);
      try { await onRetry(imageId); } catch { setFailed(true); } finally { setPending(false); }
    }}><Text style={styles.imageDeliveryRetryText}>{t(pending ? 'chat:imageDelivery.retrying' : 'chat:imageDelivery.retry')}</Text></Pressable>
      )}
  </View>
  );
}
