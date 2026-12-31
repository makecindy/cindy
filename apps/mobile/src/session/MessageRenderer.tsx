import { PagedTextDocument } from './PagedTextDocument';
import { localTextPages, type TextPreviewPages } from './textPreviewPages';
import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import type { MobilePluginEngine } from './pluginEngines';
import { useBoundByokLoginMessage } from './boundByokLogin';
import { formatTurnModelChange, type TurnModelProvider } from '@cindy/maker-shared/model-route';
import { MountOnFirstOpen } from "./MountOnFirstOpen";
import { NativePreviewModal } from "./NativePreviewModal";
import type { OrcaDispatchWorkerRef } from '@cindy/maker-shared/orca-team';
import { isWallpaperActive, useWallpaper, wallpaperRaisedFill, wallpaperTableSurface } from '@/theme/wallpaper';
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import { parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { parseBotGroupAttachmentLinkHref } from '@cindy/maker-shared/botGroupChat';
import { SettingsLinkSpan } from './SettingsLinkSpan';
import { groupExternalLinkDisplay, groupExternalLinkText } from './groupExternalLinkDisplay';
import type { ViewInstance } from 'react-native';
import {
  attachmentFileForShare,
  filePayloadPreviewKind,
  filePayloadPreviewName,
  imagePreviewPayloadForFile,
  resolveAttachmentPreviewSource,
} from './messagePayload';
import { videoCompatForPlatform } from './videoCompat';
import {
  PreviewHeader,
  PreviewFooter,
} from "./PreviewChrome";
import { RemoteAttachmentPreview, attachmentDocumentPage } from "./RemoteAttachmentPreview";
import { pickLiveWorkPreview, projectWorkTimeline, type WorkTimelineNode, segmentTeammateWork, summarizeTeammateWork, teammateWorkSummaryText } from '@cindy/maker-shared/work-activity-projection';
import { TeammateProcess, TeammateWorkSegment, useTeammateElapsedTitle } from './TeammateProcess';
import { disclosureOpeningShift, ProcessDisclosureViewport, useProcessDisclosureViewport } from './useProcessDisclosureViewport';
import { SidebarReadingHold, SidebarReplyLayouts, SidebarRowLayout, useSidebarReadingPosition, useSidebarTextRuns } from './useSidebarReadingPosition';
import { PaneRightAnchor, useSettledPaneEdge } from './sessionPaneMotion';
import { SidebarTextRun } from './SidebarTextRun';
import { VideoSitePreview } from './VideoSitePreview';
import { InlineVideoPlayer } from './InlineVideoPlayer';
import { youtubeVideo } from '@cindy/maker-shared/rich-answer';
import { richVisualStyle, splitRichAnswer, richAnswerText, richMediaSource, richMarkdown, richString, type RichNode } from '@cindy/maker-shared/rich-answer';
import { RichAnswer } from './RichAnswer';
import { SvgFenceBlock } from './SvgFenceBlock';
import { commandStepImages, generatedImageStepImages, latestWorkFoldImages, readFailedImageDelivery, readToolProcessText, toolStepPreviewMedia, type ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';
import { formatCollabToolResultText } from '@cindy/maker-shared/tool-use-descriptor';
import { PluginCardActions } from '@/plugins/PluginCardActions';
import { McpAppCard } from './McpAppCard';
import { RichContentContext, useMessageRichContentLifecycle } from './richContentContext';
import { RichContentRuntime } from './richContentRuntime';
import { measuredMessageRowVisible, MessageListItemInViewportContext, MessageListItemViewableContext, MessageListVisibility, MessageListVisibilityContext, useMessageListItemVisible } from './messageListVisibility';
import { LegendListRowContext, useRowStateHook } from './listRowState';
import { MessageContentOpenButton } from './MessageContentOpenButton';
import { AudioAttachmentCard } from './AudioAttachmentCard';
import { CompanionLearningFooter } from './CompanionLearningFooter';
import { MemoryReadsFooter } from './MemoryReadsFooter';
import { CompanionTaskResultCard } from './CompanionTaskResultCard';
import {
  AutomationRequestPill,
  CompanionStartedTasks,
  CompanionTaskLetterOpen,
  CompanionTaskLetterPill,
} from './CompanionTaskLinks';
import { botTaskResultKey, readBotTaskResults } from '@cindy/maker-shared/botCollaboration';
import type { ErrorDiagnosisSource } from './errorDiagnosisPrompt';
import { AgentErrorDetails } from './AgentErrorDetails';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { localizeAgentError } from './agentErrorI18n';
import { DeliveredFiles } from './DeliveredFiles';
import { VideoCoverMark } from './VideoCoverMark';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { CompanionThreadSummary, type CompanionThreads } from './CompanionThreads';
import { companionTimeGroupRows, companionTurnContinuations } from './companionConversationPresentation';
import { CompanionMessageActions } from './CompanionMessageActions';
import { compactMessageBubble, messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { MarkdownBlockCopyButton } from './MarkdownBlockCopyButton';
import { BotGroupQuote } from './BotGroupQuote';
import { companionReplyQuoteDisplay, companionReplyQuoteFor } from './companionReplyQuote';
import type { ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { InlinePreviewCovered, FullscreenVideoRow, PinFullscreenVideo, useMessageHistoryActive, useMessageHistoryPositioning } from './messageHistoryActivity';
import { usePaneViewport } from '@/platform/AdaptiveWindowContext';
import {
  observeMessageReadingPosition,
  shouldRestoreMobileReadingPosition,
  subscribeMessageReadingPositionHydration,
  type MessageReadingPosition,
} from './messageReadingPosition';
import {
  COMPANION_FIRST_UNREAD_CONTEXT_PX,
  COMPANION_UNREAD_BACKFILL_PAGES,
  companionReplyTime,
  companionUnreadMayPrecedeLoaded,
  findFirstUnreadCompanionReplyIndex,
  type CompanionEntry,
  type CompanionEntryPositioning,
} from './companionEntryPosition';
import { letterBlockId, mobileRowIndexForItemKey, silentTurnTimeGroups, unfoldSilentTurns } from './companionSilentTurns';
import { SilentTurns } from './SilentTurns';
import type { CompanionSilentTurnsControl } from './useCompanionSilentTurns';
import type { SilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { PluginInvocationHeader } from './PluginInvocationHeader';
import { PlanStepLight } from './PlanStepLight';
import { companionPluginWorkEntries, type PluginInvocation } from './pluginInvocations';
import { useAuth } from '@/auth/AuthContext';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isScopedPeer } from '@cindy/device-link';
import { subagentActivityLabelKey, type SubagentDetailTarget } from '@/device-link/piSubagentControl';
import { downloadRemoteMediaShareTemp } from './remoteMediaDiskCacheExpo';
import { imageMimeFromUrl } from './remoteMediaDiskCache';
import { nativeFileSave } from './nativeFileSave';
import { usePluginResultCard } from './usePluginResultCard';
import { PluginCardImageGrid, pluginCardSections, pluginCardShowsUrl, urlsShownOutsideCard } from './PluginCardImageGrid';
import { releaseYieldingHome, releaseYieldingHomeWhen, trackShownBody } from './homeYield';
import { MessageListRevealContext, MessageListKeepKeyboardContext } from './messageListReveal';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { attachmentPreviewKind, hasVideoCover, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { AuthorizationMessageCard } from './AuthorizationMessageCard';
import { AskUserHistoryCard, type AskUserFollowUpSubmission } from './AskUserHistoryCard';
import { findHistoryMobileAskSourceTarget } from './askUserContextMessages';
import {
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
import { createContext, Fragment, lazy, memo, Suspense, useId, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type Dispatch, type ReactElement, type ReactNode, type RefObject, type SetStateAction } from 'react';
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
  Info,
  ListTodo,
  MessageSquare,
  Monitor,
  Plug,
  RefreshCw,
  Pencil,
  PencilLine,
  Share as ShareIcon,
  Send,
  Smartphone,
  Split,
  Sparkles,
  Square,
  SquareTerminal,
  Volume2,
  Timer,
  Trash2,
  Undo2,
  Workflow,
  X,
} from 'lucide-react-native';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Easing,
  Linking,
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
  useSyncLayout,
  type LegendListMetrics,
  type OnViewableItemsChangedInfo,
  type LegendListRef,
} from '@legendapp/list/react-native';
import { HighlightedCodeText } from './HighlightedCodeText';
import { buildComposerTouchLayout } from '@/session/composerTouchLayout';
import * as expandedBlockMemory from '@/session/expandedBlockMemory';
import { useFoldableExpandedState } from '@/session/expandedBlockMemory';
import { WorkOverviewLine, WorkRhythmBar, WorkStepText, WorkTimelineHeading, WorkTimelineTrack, workStepLayout, workStepStatusKey } from './WorkTimeline';
import { DisclosureRow, TurnTopAnchorReleaseContext } from './disclosureMotion';
import { CompactActivityIndicator, ToolActivityRow, toolActivityStyles } from './ToolActivityRow';
import {
  joinChatQuoteTextSegments,
  parseChatQuoteSegments,
  type ChatQuote,
} from '@cindy/maker-shared/chat-quotes';
import { splitGhostDirective } from '@cindy/maker-shared/ghost-command';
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
  canFoldPluginDirective,
  mayExceedVisualLineThreshold,
  resolveUserMessageCollapse,
} from '@/session/userMessageCollapse';
import {
  attachmentSource,
  collectMobileMessageGalleryImages,
  galleryImageIndexForPayload,
  isLightboxMediaKind,
  lightboxImagesForPayload,
  collectMobileMessageAttachmentPayloads,
  type MobileMessageGalleryImage,
} from '@/session/messageGallery';
import { useMessageGallerySource } from '@/session/useMessageGallerySource';
import {
  applySentAttachmentThumbOverlay,
  useSentAttachmentThumbUri,
  useSentAttachmentThumbsVersion,
} from '@/session/sentAttachmentThumbStore';
import type { GetSentMessageImagePreview, SentMessageImagePreview } from '@/session/sentMessageImagePreviews';
import {
  buildMobileMessageCopyText,
  copyMessageText,
  formatMessageAbsoluteTime,
  formatMessageRelativeTime,
  formatModelShortLabel,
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
  mobileMarkdownTextRunMarker,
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
  svgFenceBlocksAsCode,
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
import { ChatContentMarker, ChatKeyboardContext, ChatKeyboardRise, useInlineEditingReport } from '@/session/chatKeyboardFollow';
import { ChatFilePathContext, MarkdownLinkActivationContext, useMarkdownLinkActivation } from '@/session/chatFilePathContext';
import { messageSenderDisplay } from '@cindy/maker-shared/message-sender';
import { AgentMessageView } from '@/session/AgentMessageView';
import { MailLinkSpan } from '@/session/MailLinkSpan';
import { GroupExternalLinkSpan } from '@/session/GroupExternalLinkSpan';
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
  countRunningAgentTasks,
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
  type MobileSilentTurnsItem,
  type MobileWorkGroupItem,
} from '@/session/messageRenderModel';
import {
  OutboxHistoryConfirmationRow,
  PendingSendBubble,
  type PendingSendBubbleActions,
} from '@/session/PendingSendBubble';
import { buildMobileMessageListExtraData, type MobilePendingSendItem } from '@/session/pendingSendItems';
import { dedupeToolMediaByUrl, isRunningAgentTaskItem } from '@cindy/maker-shared/message-render';
import { tokenizeThinkingText } from '@cindy/maker-shared/thinking-text';
import {
  backgroundBashResultIndicatesRunning,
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
import { formatAgentSwitchLocationLabel, formatMobilePluginModelRouteCard, formatMobileSystemCard, handoffCoverageKey } from '@/session/systemCard';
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
  collectDeferredRunningMobileToolLines,
  projectRunningMobileToolActivities,
  type MobileProjectedToolActivity,
  sameMobileWorkToolActivity,
} from '@/session/workActivityProjection';
import { logUnhandledRenderItem } from '@/session/assertNever';
import type { OrcaCollabCard as OrcaCollabCardModel } from '@/session/orcaCollab';
import {
  buildMessageLoadEarlierAction,
  computeMobileFocusViewportOffset,
  DEFAULT_NEAR_BOTTOM_THRESHOLD,
  DEFAULT_TURN_TOP_PADDING_PX,
  doesMobileReplyOverflowViewport,
  evaluateMessageWindowUpdate,
  evaluateMobileTurnTopAnchor,
  findMobileLatestTurnReply,
  mobileSplitReplyOpening,
  findMobileTurnQuestionLead,
  isNearMessageListBottom,
  measureMobileTurnReplySpanHeightPx,
  MOBILE_ANCHOR_VERIFY_TOLERANCE,
  MOBILE_NATIVE_MISS_SETTLED_FRAMES,
  MOBILE_TURN_TOP_ANCHOR_MAX_MS,
  MOBILE_MVCP_SETTLE_QUIET_MS,
  mobileLoadEarlierPrefetchThreshold,
  mobileMessageListKeysSignature,
  mobileMessageListEndOffset,
  mobileMvcpSettleDeadline,
  mobileMessageListTopPadding,
  MOBILE_FOLLOW_REPIN_END_TOLERANCE,
  MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE,
  MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
  type MessageScrollMetrics,
  isMobileReplyForSendRequest,
  mobileMessageListBottomPadding,
  mobileMessageListEffectiveContentHeight,
  parseMobileFollowLatestRequest,
  resolveMobileNearBottomOnScroll,
  shouldAnimateMobileFocusScroll,
  shouldAutoLoadEarlier,
  shouldAnchorTurnToQuestion,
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
  shouldDisableAndroidHistoryPrependNativeMvcp,
  shouldStageAndroidHistoryPrepend,
  shouldHoldMobileReadingRow,
  stepMobileFocusSettle,
  MOBILE_FOCUS_SETTLE_MAX_MS,
  type MobileFocusSettleSample,
  type AndroidHistoryPrependStage,
  type MobileHistoryAnchor,
  type MobileHistoryAnchorPendingCorrection,
  type MobileReadingRows,
  type MobileHistoryAnchorResolveState,
} from '@/session/messageHistoryAnchor';
import { createMobileScrollMotion, useHeldReadingWindow } from '@/session/useHeldReadingWindow';
import {
  mobileMessageHistoryAnchorIdentity,
  mobileMessageHistoryOnlyExpandedFirstWorkGroup,
  mobileMessageHistoryRowKeyByIdentity,
} from '@/session/messageHistoryAnchorIdentity';
import { observeSessionTail, sessionOpenFor } from '@/debug/sessionOpen';
import { timedStallWork } from '@/debug/stallWork';
import { startMessageMediaOpen, type MessageImageOpen } from '@/session/messageImageOpen';
import { ImageLightbox, type ImageLightboxAnnotationConfig } from '@/session/ImageLightbox';
import {
  MermaidDiagramWebView,
  writeMermaidExportPngTemp,
  type MermaidDiagramWebViewHandle,
} from '@/session/mermaidWebView';
import { MathFormulaWebView } from '@/session/mathWebView';
import { HorizontalSwipeTableBlock } from '@/session/horizontalSwipeClaim';
import { MarkdownViewportRowContext, useMarkdownBlockViewport, useMarkdownViewportRow } from '@/session/useMarkdownBlockViewport';
import { getMobileMessageWebViewMetrics } from '@/session/mobileMessageWebViewMetrics';
import {
  getMobileMarkdownRenderMetrics,
  recordMobileMarkdownCacheHit,
  recordMobileMarkdownParse,
  recordMobileMessageRenderItem,
} from '@/session/mobileMarkdownRenderMetrics';
import { tokenizeInlineMath } from '@cindy/maker-shared/math-markdown';
import type { RemoteTextFilePreviewResult } from '@/device-link/mobileMakerTransport';
import { MobileTurnChangesCard } from '@/session/MobileTurnChangesCard';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useStableCallback } from '@/hooks/useStableCallback';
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
import { isFirstHistoryDetailLoad, type HistoryReadingTail, type HistoryWorkLine } from '@cindy/maker-shared/message-window';

const PiSubagentControlSheet = lazy(async () => ({
  default: (await import('./PiSubagentControlSheet')).PiSubagentControlSheet,
}));

const MESSAGE_CONTROL_HIT_SLOP = { bottom: 10, left: 10, right: 10, top: 10 };
const MESSAGE_CONTROL_TOUCH_SIZE = 44;
const MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD = 5;
const SILENT_TURN_RELEASE_DELAY_MS = 80;
const SILENT_TURN_FOLD_RENDER_MS = 100;
const MESSAGE_LIST_VIEWABILITY_CONFIG_ID = 'message-heavy-content';

export const MessageHeavyContentVisibilityContext = createContext(true);
type HistoryImageFrames = Map<string, AttachmentImageIntrinsicSize | null>;
const HistoryImageFramesContext = createContext<HistoryImageFrames | null>(null);
const GeneratedImagesShownOutsideContext = createContext(false);
const MarkdownRemoteMediaContext = createContext<ResolveRemoteMediaFn | undefined>(undefined);
const TurnModelProvidersContext = createContext<{ providers?: readonly TurnModelProvider[]; deviceId?: string | null }>({});
const CompanionChatContext = createContext<{ active: boolean; working?: string | null; attention?: string }>({ active: false });

function useLatestHandler<A extends unknown[], R>(
  handler: ((...args: A) => R) | undefined,
): ((...args: A) => R) | undefined {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const stable = useCallback((...args: A) => handlerRef.current?.(...args) as R, []);
  return handler ? stable : undefined;
}

const SHARE_STICKY_CHECK_HEIGHT = 44;
const STICKY_SHARE_CHECK_THROTTLE_MS = 150;
const MOBILE_INITIAL_REVEAL_MAX_MS = 300;
const WAITING_FOR_ENTRY_BOOKMARK = Symbol('waiting for reading bookmark');
const parseMessageMarkdown = timedStallWork('messageBuildMs', parseMobileMarkdownIncremental);
const noReadingPositionHydration = () => false;
const noReadingPosition = () => null;
const noReadingPositionSubscription = () => () => {};
const MOBILE_PROGRAMMATIC_SCROLL_SETTLE_MS = 1000;
const MOBILE_PROGRAMMATIC_ANIMATED_SCROLL_SETTLE_MS = 1400;
const MAX_INITIAL_HISTORY_AUTOFILL_PAGES = 3;
const MOBILE_MESSAGE_ESTIMATED_ITEM_SIZE = 100;
const MOBILE_HISTORY_ANCHOR_VERIFY_MAX_FRAMES = 180;
const MOBILE_HISTORY_ANCHOR_VERIFY_MAX_MS = 3000;
const MOBILE_HISTORY_ANCHOR_STABLE_FRAMES = 2;
const MOBILE_HISTORY_MVCP_DATA_DRAIN_MS = 260;
const MOBILE_HISTORY_MVCP_DRAIN_CAP_MS = 350;
const CANCEL_LEGEND_LIST_SCROLL_SENTINEL = Object.freeze({});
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
const MOBILE_MESSAGE_DRAW_DISTANCE = Platform.OS === 'android' ? 400 : 800;
const ANDROID_TABLE_DOCUMENT_MAX_UTF16_LENGTH = 16_000;
const ANDROID_TABLE_DOCUMENT_MAX_HEIGHT = 2_800;
const FOLDABLE_HEADER_HIT_SLOP = { bottom: 10, left: 4, right: 4, top: 10 };

function assistantReplyKey(item: unknown): string | null {
  const row = item as MobileMessageRenderItem;
  return row.type === 'message' && row.message.kind === 'assistant' ? row.message.key : null;
}

function assistantReplyText(item: unknown): string {
  const row = item as MobileMessageRenderItem;
  return row.type === 'message' ? row.message.body : '';
}

function mobileMessageListItemType(item: MobileMessageRenderItem): MobileMessageRenderItem['type'] {
  return item.type === 'pending_send' ? 'message' : item.type;
}

interface SilentTurnFocusTarget {
  row: ViewInstance | null;
  message: ViewInstance | null;
}

function silentTurnMessageTop({ row, message }: SilentTurnFocusTarget): number | null {
  if (!row || !message) return null;
  let top: number | null = null;
  message.measureLayout(row, (_x, y) => { top = y; });
  return top;
}

const DISCLOSURE_OPENING_FOLLOW_MS = 1000;

const NO_SILENT_TURN_GATE: Pick<SilentTurnGate, 'isEntering' | 'settle'> = {
  isEntering: () => false,
  settle: () => undefined,
};

const SilentTurnsListContext = createContext<{
  gate: Pick<SilentTurnGate, 'isEntering' | 'settle'>;
  continuationKeys: ReadonlySet<string>;
  focusedItemKey: string | null;
  focusRunKey: string | null;
  focusTarget: SilentTurnFocusTarget;
  followOpening?(header: ViewInstance | null): (shownHeight: number) => void;
}>({
  gate: NO_SILENT_TURN_GATE,
  continuationKeys: new Set(),
  focusedItemKey: null,
  focusRunKey: null,
  focusTarget: { row: null, message: null },
});

type FocusedItemStore = { scope: string; key: string | null; runKey: string | null; subscribe(l: () => void): () => void; set(scope: string, key: string | null, runKey: string | null): void };
const FocusedItemStoreContext = createContext<FocusedItemStore>({ scope: '', key: null, runKey: null, subscribe: () => () => undefined, set: () => undefined });
function createFocusedItemStore(scope: string, key: string | null, runKey: string | null): FocusedItemStore {
  const listeners = new Set<() => void>();
  const store: FocusedItemStore = { scope, key, runKey, subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; }, set(s, k, r) {
    if (store.scope === s && store.key === k && store.runKey === r) return;
    store.scope = s; store.key = k; store.runKey = r;
    for (const l of [...listeners]) l();
  } };
  return store;
}

function hasUnfollowedFreshLocalSend(
  items: readonly MobileMessageRenderItem[],
  followedKeys: ReadonlySet<string>,
  now = Date.now(),
): boolean {
  for (let index = items.length - 1; index >= Math.max(0, items.length - 3); index--) {
    const item = items[index];
    if (item.type !== 'pending_send' && item.type !== 'message') continue;
    const sentAt = localSendStartedAt(item.key);
    if (sentAt === null || now - sentAt >= LOCAL_SEND_FRESH_MS) continue;
    return !followedKeys.has(item.key);
  }
  return false;
}

function resolveMobileMessageHistoryAnchorOffset(
  anchor: MobileHistoryAnchor,
  state: MobileHistoryAnchorResolveState,
  topOffsetAdjustment: number,
): number | null {
  if (typeof state.positionByKey !== 'function' && typeof state.positionAtIndex !== 'function') {
    return null;
  }
  return resolveMobileHistoryAnchorOffset(anchor, {
    ...state,
    positionByKey: typeof state.positionByKey === 'function' ? state.positionByKey : () => undefined,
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

export interface MobileMessageDraft {
  document: ComposerDocument;
  text: string;
  quotes: readonly ChatQuote[];
  orderedBody?: string;
}

export type MobileMessageActionBusyKind = 'fork' | 'rewind' | 'delete';

export interface MobileMessageEditDraft extends MobileMessageDraft {
  attachments: readonly NormalizedAttachment[];
}

export const COMPANION_AVATAR_SIZE = 28;
const COMPANION_AVATAR_GAP = 10;

export interface CompanionQuoteOptions {
  names: { owner: string; companion: string };
  showReplyTargets: boolean;
  onQuote: (quote: ChatReplyQuote) => void;
  onLocate: (clientId: string) => void;
}

interface CompanionQuoteActions extends CompanionQuoteOptions {
  getMessage: (clientId: string) => NormalizedRemoteMessage | undefined;
  isLastReplyFor: (assistantClientId: string) => boolean;
}

interface MessageActions {
  boundByokLoginEngine?: MobilePluginEngine | null;
  onOpenSubagent?: (provider: SubagentDetailTarget['provider'], runIdOrAlias: string) => void;
  sessionAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  onRetryImageDelivery?: (imageId: string) => Promise<void>;
  companion?: boolean;
  intermediateProcess?: boolean;
  companionQuoteActions?: CompanionQuoteActions;
  companionThreads?: CompanionThreads;
  onCompanionReadThrough?: (at: number) => void;
  companionEntry?: CompanionEntry;
  silentTurns?: CompanionSilentTurnsControl;
  onOpenCompanionSettings?: (page: 'memory' | 'capabilities') => void;
  onOpenMemoryEntry?: (entry: { key: string; title: string; scope?: 'user' | 'project' }) => void;
  companionAvatar?: ReactNode;
  companionTurnContinuation?: boolean;
  companionTimeGroups?: ReadonlyMap<string, number>;
  companionPluginWork?: ReturnType<typeof companionPluginWorkEntries>;
  remoteDeviceId?: string;
  onCopyMessageLink?: (clientId: string) => void;
  onAddMessageToComposer?: (clientId: string) => void;
  onSideChatMessage?: (text: string) => void;
  onDiagnoseError?: (error: ErrorDiagnosisSource) => void;
  onQuoteSelection?: (quote: { text: string }) => void;
  onForkMessage?: (clientId: string, draft?: MobileMessageDraft) => void;
  onDeleteMessage?: (clientId: string) => void;
  onLoadEarlier?: () => void | Promise<void>;
  onLoadNewer?: () => void | Promise<void>;
  onOpenForkOrigin?: () => void;
  onFillHistoryGap?: () => void;
  onOpenOriginSession?: (sessionId: string, focusClientId?: string) => void;
  onOpenOrcaWorker?: (sessionId: string) => void;
  orcaWorkers?: readonly OrcaDispatchWorkerRef[];
  onOpenSourceGroup?: (group: { groupId: string; messageId?: string; threadRootId?: string }) => void;
  viewerDeviceId?: string | null;
  onOpenSourceDevice?: (deviceId: string) => void;
  onOpenPayload?: (payload: MessagePayload) => void;
  onOpenPayloadFromItem?: (payload: MessagePayload, sourceGroupKey: string) => void;
  onLoadToolInput?: (ref: MobileToolInputProjection) => Promise<MobileToolInputDetail>;
  onOpenSessionLink?: (url: string) => void;
  onPreviewRewind?: (clientId: string, draft: MobileMessageDraft) => void;
  onEditMessage?: (clientId: string, draft: MobileMessageEditDraft) => void;
  editingMessageClientId?: string | null;
  onEnterShareSelection?: (clientId: string) => void;
  onShareableMessageViewChange?: (clientId: string, view: ViewInstance | null) => void;
  shareSelectionActive?: boolean;
  shareSelectionBusy?: boolean;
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
  historyGapAvailable?: boolean;
  loadingEarlier?: boolean;
  screenWidth?: number;
  isSessionStreaming?: boolean;
  makerTurnRunning?: boolean;
  continuationTurnClientId?: string | null;
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  lastUserInputClientId?: string | null;
  lastUserMessageClientId?: string | null;
  retryErrorClientId?: string | null;
  onRetryError?: () => void;
  retryErrorBusy?: boolean;
}

function sameMapEntries<V>(
  a: ReadonlyMap<string, V> | undefined,
  b: ReadonlyMap<string, V> | undefined,
  valueEqual: (x: V, y: V) => boolean,
): boolean {
  return a === b || (!!a && !!b && mapContentEqual(a, b, valueEqual));
}

const readingTailCheck = (fresh: boolean | (() => boolean)) => typeof fresh === 'function' ? fresh : () => fresh;

const DISCLOSURE_TAIL_ROWS = 6;

function bindReadingPosition<Event, Position>(run: (event: Event, position: Position) => void, position: Position) {
  return (event: Event) => run(event, position);
}

function usePositionBoundHandler<Event, Position>(
  position: Position,
  run: (event: Event, isCurrentPosition: boolean) => void,
) {
  const runForPosition = useStableCallback((event: Event, bound: Position) => run(event, bound === position));
  return useMemo(() => bindReadingPosition(runForPosition, position), [runForPosition, position]);
}

function createMessageItemRenderer({ actions, companionContinuationKeys, focusScopeKey }: {
  actions: MessageActions;
  companionContinuationKeys: ReadonlySet<string>;
  focusScopeKey: string;
}) {
  return ({ item }: { item: MobileMessageRenderItem }) => {
    if (__DEV__ || mobileDebugEnabled()) recordMobileMessageRenderItem();
    return (
      <DisclosureRow rowKey={item.key}>
        <SidebarRowLayout />
        <RenderListItemView
          actions={actions}
          companionTurnContinuation={companionContinuationKeys.has(item.key)}
          focusScopeKey={focusScopeKey}
          item={item}
        />
      </DisclosureRow>
    );
  };
}

export function MessageRenderer(incomingProps: {
  modelProviders?: readonly TurnModelProvider[];
  modelCatalogDeviceId?: string | null;
  boundByokLoginEngine?: MobilePluginEngine | null;
  sessionId?: string;
  parentIsPi?: boolean;
  companion?: boolean;
  companionQuote?: CompanionQuoteOptions;
  companionThreads?: CompanionThreads;
  conversationHeader?: ReactNode;
  onOpenCompanionSettings?: (page: 'memory' | 'capabilities') => void;
  onOpenMemoryEntry?: (entry: { key: string; title: string; scope?: 'user' | 'project' }) => void;
  companionWorkingLabel?: string | null;
  companionAttentionLabel?: string;
  companionAvatar?: ReactNode;
  companionPluginInvocations?: ReadonlyMap<string, PluginInvocation[]>;
  isReadingPositionActive?: () => boolean;
  bottomOverlayHeight?: number;
  renderScrollComponent?: (props: ScrollViewProps) => ReactElement<ScrollViewProps>;
  onInlineEditingChange?: (editing: boolean) => void;
  contentBottomInset?: number;
  topOverlayHeight?: number;
  focusedItemKey?: string | null;
  focusedRequestKey?: number | string | null;
  followLatestRequestKey?: number | string | null;
  detachedReading?: boolean;
  detachedReadingPosition?: {
    read(): MessageReadingPosition | undefined;
    write(position: MessageReadingPosition): void;
    isHydrating(): boolean;
  };
  onExitDetachedReading?: () => void;
  items: readonly MobileMessageRenderItem[];
  pendingSendGroupKeys?: ReadonlySet<string>;
  itemsStructureKey?: unknown;
  readingTail?: HistoryReadingTail;
  historyReceipt?: object;
  readingTailFresh?: boolean | (() => boolean);
  loadEarlierProgressKey?: string | null;
  emptyTestID?: string;
  emptyMessage?: string;
  queueFooter?: ReactNode;
  hasPendingInteraction?: boolean;
  onUserScrollBegin?: () => void;
  scrollResetKey?: string;
  foldedAway?: boolean;
  syncingWhileEmpty?: boolean;
  testID?: string;
  devRecycleItems?: boolean;
  onShareImage?: (
    media: Extract<MessagePayload, { kind: 'media' }>['media'],
    displayUri: string,
    mimeType?: string,
    sizeBytes?: number,
  ) => void | Promise<void>;
  imageAnnotation?: ImageLightboxAnnotationConfig;
  onEnterShareSelection?: (clientId: string) => void;
  shareSelectionActive?: boolean;
  shareSelectionBusy?: boolean;
  devExposeList?: (api: {
    scrollTo: (y: number) => void;
    getMetrics: () => { contentHeight: number; offsetY: number; viewportHeight: number;
    };
    getWebViewMetrics: typeof getMobileMessageWebViewMetrics;
    getMarkdownMetrics: typeof getMobileMarkdownRenderMetrics;
  }) => void;
} & MessageActions) {
  const scrollActivityRef = useRef<() => boolean>(() => false);
  const [scrollMotion] = useState(createMobileScrollMotion);
  const isScrollActive = useCallback(() => scrollActivityRef.current(), []);
  const {
  boundByokLoginEngine,
  modelProviders,
  modelCatalogDeviceId,
  sessionId,
  parentIsPi = false,
  sessionAgentKind,
  companion = false,
  companionQuote,
  companionThreads,
  conversationHeader,
  companionWorkingLabel,
  companionAttentionLabel,
  onOpenCompanionSettings,
  onOpenMemoryEntry,
  companionAvatar,
  companionPluginInvocations,
  remoteDeviceId,
  topOverlayHeight,
  focusedItemKey,
  followLatestRequestKey,
  detachedReading = false,
  detachedReadingPosition,
  onExitDetachedReading,
  items,
  itemsStructureKey,
  readingTail,
  historyReceipt,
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
  onLoadNewer,
  onLoadToolInput,
  onRetryImageDelivery,
  onOpenForkOrigin,
  onOpenOriginSession,
  onOpenOrcaWorker,
  orcaWorkers,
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
  historyGapAvailable = true,
  emptyTestID,
  emptyMessage,
  bottomOverlayHeight,
  contentBottomInset,
  renderScrollComponent,
  onInlineEditingChange,
  isSessionStreaming,
  makerTurnRunning,
  continuationTurnClientId,
  continuationInFlightProjectionCapability,
  loadingEarlier,
  loadEarlierProgressKey,
  focusedRequestKey,
  queueFooter,
  hasPendingInteraction = false,
  onUserScrollBegin,
  scrollResetKey,
  isReadingPositionActive,
  onCompanionReadThrough,
  companionEntry,
  silentTurns,
  foldedAway = false,
  syncingWhileEmpty,
  testID,
  devExposeList,
  devRecycleItems = false,
  } = useHeldReadingWindow<typeof incomingProps>(incomingProps, isScrollActive, MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR);
  const modelDirectory = useMemo(() => ({ providers: modelProviders, deviceId: modelCatalogDeviceId }), [modelProviders, modelCatalogDeviceId]);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const historyActive = useMessageHistoryActive();
  const { accountGeneration } = useAuth();
  const bookmarkDeviceId = scrollResetKey ? remoteDeviceId : undefined;
  const historyViewportKey = useMemo(() => JSON.stringify([accountGeneration, bookmarkDeviceId, scrollResetKey]),
    [accountGeneration, bookmarkDeviceId, scrollResetKey]);
  const imageFrames = useMemo<HistoryImageFrames>(() => new Map(), [historyViewportKey]);
  const richContent = useMemo(() => (Platform.OS === 'android' ? new RichContentRuntime() : null),
    [scrollResetKey, remoteDeviceId, accountGeneration]);
  useMessageRichContentLifecycle(richContent, historyActive, companion);
  const listRef = useRef<LegendListRef>(null);
  const messageListVisibility = useMemo(() => new MessageListVisibility(
    () => listRef.current?.getNativeScrollRef()?.getBoundingClientRect?.(),
  ), [historyViewportKey]);
  const tableDocuments = useTableDocumentList(richContent, Platform.OS === 'android' && !companion);
  const [fullscreenRow, setFullscreenRow] = useState<{ scope: string; key: string } | null>(null);
  const pinFullscreen = useCallback((key: string) => {
    const row = { scope: historyViewportKey, key };
    setFullscreenRow(row);
    return () => setFullscreenRow(current => current === row ? null : current);
  }, [historyViewportKey]);
  const alwaysRender = useMemo(() => fullscreenRow?.scope === historyViewportKey
    ? { keys: [...new Set([...(tableDocuments.alwaysRender?.keys ?? []), fullscreenRow.key])] }
    : tableDocuments.alwaysRender, [fullscreenRow, historyViewportKey, tableDocuments.alwaysRender]);
  const historyPositioning = useMessageHistoryPositioning();
  const historyPositioningRef = useRef(historyPositioning);
  historyPositioningRef.current = historyPositioning;
  const foldedAwayRef = useRef(foldedAway);
  foldedAwayRef.current = foldedAway;
  const historyActiveRef = useRef(historyActive);
  historyActiveRef.current = historyActive;
  const detachedReadingRef = useRef(detachedReading);
  detachedReadingRef.current = detachedReading;
  const readingPositionStore = useMemo(() => !detachedReading && !companion && scrollResetKey && bookmarkDeviceId
    ? observeMessageReadingPosition(bookmarkDeviceId, scrollResetKey) : null, [bookmarkDeviceId, scrollResetKey, accountGeneration, detachedReading, companion]);
  const liveReadingPosition = useSyncExternalStore(
    readingPositionStore?.subscribe ?? noReadingPositionSubscription,
    readingPositionStore?.getSnapshot ?? noReadingPosition, noReadingPosition,
  );
  const guardedLiveReadingPosition = useMemo(() => liveReadingPosition && {
    ...liveReadingPosition,
    write: (position: MessageReadingPosition) => {
      if (!detachedReadingRef.current) liveReadingPosition.write(position);
    },
  }, [liveReadingPosition]);
  const readingPosition = detachedReading ? detachedReadingPosition : guardedLiveReadingPosition;
  const bookmarkHydrating = useSyncExternalStore(
    subscribeMessageReadingPositionHydration, readingPosition?.isHydrating ?? noReadingPositionHydration,
    noReadingPositionHydration,
  );
  const readingPositionActiveRef = useRef(isReadingPositionActive);
  readingPositionActiveRef.current = isReadingPositionActive;
  const rawStructureIdentity = itemsStructureKey ?? items;
  const readingTailRef = useRef(readingTail);
  readingTailRef.current = readingTail;
  const canUseReadingTail = useMemo(() => readingTailCheck(readingTailFresh), [readingTailFresh]);
  const shouldRestoreSavedPosition = shouldRestoreMobileReadingPosition(
    readingPosition?.read(), readingTailRef.current, canUseReadingTail(),
  );
  const entryBookmarkRef = useRef<MessageReadingPosition | typeof WAITING_FOR_ENTRY_BOOKMARK | null | undefined>(undefined);
  const focusRunKey = focusedItemKey
    ? `${focusedRequestKey ?? 'default'}:${focusedItemKey}`
    : null;
  const focusedItemKeyRef = useRef(focusedItemKey);
  const focusOwnershipKey = JSON.stringify([historyViewportKey, focusRunKey]);
  const focusOwnershipKeyRef = useRef(focusOwnershipKey);
  if (focusOwnershipKeyRef.current !== focusOwnershipKey) {
    focusOwnershipKeyRef.current = focusOwnershipKey;
    focusedItemKeyRef.current = focusedItemKey;
  }
  const listMetricsRef = useRef<LegendListMetrics>({ footerSize: 0, headerSize: 0 });
  const listTopPaddingRef = useRef(0);
  const listBottomPaddingRef = useRef(0);
  const shareableMessageViewsRef = useRef(new Map<string, ViewInstance>());
  const windowDimensions = usePaneViewport();
  const paneEdge = useSettledPaneEdge();
  const viewportLayout = useMemo(() => buildMobileReadableViewportLayout({
    screenHeight: windowDimensions.height,
    screenWidth: windowDimensions.width,
  }), [windowDimensions.height, windowDimensions.width]);
  const deferredContentWidth = useDeferredValue(viewportLayout.contentWidth);
  const settledRowLayout = buildMessageContentLayout({ screenWidth: viewportLayout.contentWidth });
  const rowContentWidth = paneEdge === undefined
    || buildMessageContentLayout({ screenWidth: deferredContentWidth }).compact !== settledRowLayout.compact
    ? viewportLayout.contentWidth : deferredContentWidth;
  const settledTableWidth = settledRowLayout.markdownTableAvailableWidth;
  const paneTableWidth = useMemo(() => rowContentWidth === viewportLayout.contentWidth ? null : {
    row: buildMessageContentLayout({ screenWidth: rowContentWidth }).markdownTableAvailableWidth,
    settled: settledTableWidth,
  }, [rowContentWidth, settledTableWidth, viewportLayout.contentWidth]);
  const wideContentInset = viewportLayout.wideViewport
    ? Math.max(0, (windowDimensions.width - viewportLayout.contentMaxWidth) / 2)
    : 0;
  const nearBottomRef = useRef(!shouldRestoreSavedPosition);
  const anchoredTurnTopKeyRef = useRef<string | null>(null);
  const anchoredTurnTopTargetIndexRef = useRef<number | null>(null);
  const disclosureResizePendingRef = useRef(new Map<string, { row: string; step: 'opening' | 'overflowing' | 'open' | 'closed' }>());
  const disclosureFollowSuspendedRef = useRef(false);
  const disclosureViewportRef = useRef<MessageScrollMetrics | null>(null);
  if (focusedItemKeyRef.current) {
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    anchoredTurnTopKeyRef.current = null;
    anchoredTurnTopTargetIndexRef.current = null;
  }
  const releaseTurnTopAnchor = useCallback((expanding: boolean | null = true, disclosureKey = 'default', row = disclosureKey) => {
    if (expanding === null) {
      disclosureResizePendingRef.current.delete(disclosureKey);
      if (disclosureResizePendingRef.current.size === 0) {
        disclosureViewportRef.current = null;
      }
      return;
    }
    disclosureResizePendingRef.current.set(disclosureKey, { row, step: expanding ? 'opening' : 'closed' });
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    if (typeof anchoredTurnTopTargetIndexRef !== 'undefined') {
      anchoredTurnTopTargetIndexRef.current = null;
    }
    if (
      typeof reopeningAnchorRef !== 'undefined'
      && (reopeningAnchorRef.current?.source === 'turn-top' || reopeningAnchorRef.current?.source === 'focus')
    ) {
      reopeningAnchorRef.current = null;
    }
  }, []);
  const explicitBottomOverrideKeyRef = useRef<string | null>(null);
  const replyBaselineContentHeightRef = useRef<{ key: string; height: number } | null>(null);
  const isDraggingRef = useRef(false);
  const isMomentumScrollingRef = useRef(false);
  const dragStartOffsetYRef = useRef<number | null>(null);
  const pendingViewportExpandPreviousHeightRef = useRef(0);
  const userScrollForOlderRef = useRef(false);
  const openedRowHoldsHistoryRef = useRef(false);
  const historyTouchStartYRef = useRef<number | null>(null);
  const historyTouchTriggeredRef = useRef(false);
  const initialHistoryAutofillRemainingRef = useRef(MAX_INITIAL_HISTORY_AUTOFILL_PAGES);
  const lastAutoLoadEarlierKeyRef = useRef<string | null>(null);
  const lastScrollHistoryEvaluationAtRef = useRef(0);
  const pendingScrollHistoryMetricsRef = useRef<MessageScrollMetrics | null>(null);
  const scrollHistoryEvaluationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptAutoLoadEarlierRef = useRef<(nativeMetrics?: MessageScrollMetrics) => void>(() => {});
  const readingOlderRef = useRef(false);
  const readingOlderRequestGenerationRef = useRef(0);
  const historyPrependTransactionRef = useRef<MobileHistoryPrependTransaction | null>(null);
  const historyAnchorVerifyFrameRef = useRef<number | null>(null);
  const queuedLoadEarlierRef = useRef(false);
  const queuedLoadEarlierFlushFrameRef = useRef<number | null>(null);
  const [androidPrependStage, setAndroidPrependStage] = useState<AndroidHistoryPrependStage | null>(null);
  const androidPrependStageRef = useRef<AndroidHistoryPrependStage | null>(androidPrependStage);
  androidPrependStageRef.current = androidPrependStage;
  const [, setAndroidPrependReleaseVersion] = useState(0);
  const androidMvcpDrainTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const androidMvcpDrainDeadlineRef = useRef(0);
  const androidPrependDrainCapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const androidPrependDrainCapHitRef = useRef(false);
  const androidPrependCommitCheckFrameRef = useRef<number | null>(null);
  const advanceAndroidHistoryPrependCommitRef = useRef<() => void>(() => {});
  const lastCommittedListSnapshotRef = useRef<{
    viewportKey: string;
    detachedViewport: unknown;
    items: readonly MobileMessageRenderItem[];
    structureIdentity: unknown;
    progressKey: string | null;
    canLoadEarlier: boolean;
  } | null>(null);
  const prevCommittedItemKeysSignatureRef = useRef<string | null>(null);
  const followedLocalSendKeysRef = useRef(new Set<string>());
  const detachedViewport = detachedReading ? detachedReadingPosition ?? true : null;
  const loadingEarlierRef = useRef(loadingEarlier === true);
  loadingEarlierRef.current = loadingEarlier === true;
  const mvcpSettleAtRef = useRef(0);
  const programmaticScrollGenerationRef = useRef(0);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const programmaticScrollInFlightRef = useRef(false);
  const programmaticAnimatedScrollInFlightRef = useRef(false);
  const programmaticScrollSettleAtRef = useRef(0);
  const legendListScrollPendingRef = useRef(false);
  const previousFollowLatestRequestKeyRef = useRef(followLatestRequestKey);
  const previousItemKeysRef = useRef<readonly string[]>([]);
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
  const followingDisclosureKeyRef = useRef<string | null>(null);
  const processViewport = useProcessDisclosureViewport(() => scrollMetricsRef.current, () => {
    const listState = listRef.current?.getState();
    const trailingGapSpace = !conversationHeader && listState
      && listState.contentLength <= listState.scrollLength + 1 ? spacing.lg : 0;
    const leading = trailingGapSpace + Math.max(0, getCurrentHistoryTopOffsetAdjustment()
      - listTopPaddingRef.current - listMetricsRef.current.headerSize);
    setProcessLeadingSpace(previous => previous ?? leading);
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    nearBottomRef.current = false;
    tailFollowerRef.current?.reset();
    clearProgrammaticScroll();
    userScrollForOlderRef.current = true;
    openedRowHoldsHistoryRef.current = true;
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    if (reopeningAnchorRef.current?.source === 'turn-top' || reopeningAnchorRef.current?.source === 'focus') {
      reopeningAnchorRef.current = null;
    }
    setIsAwayFromBottom(true);
  }, () => {
    openedRowHoldsHistoryRef.current = false;
    followingDisclosureKeyRef.current = null;
    setProcessLeadingSpace(null);
  });
  const inspectDisclosure = useStableCallback((shrinkingBy: number, userMessageKey?: string) => {
    const state = userMessageKey ? listRef.current?.getState() : null;
    if (followingDisclosureKeyRef.current !== userMessageKey) followingDisclosureKeyRef.current = null;
    if (userMessageKey && !conversationHeader && state && state.scrollLength > 0 && state.contentLength > 0
      && nearBottomRef.current && !anchoredTurnTopKeyRef.current && !processViewport.inspecting.current
      && !readingOlderRef.current && !focusedItemKeyRef.current && !inlineEditorCountRef.current
      && !isDraggingRef.current && !isMomentumScrollingRef.current) {
      followingDisclosureKeyRef.current = userMessageKey;
      if (state.contentLength <= state.scrollLength + 1) return;
    }
    processViewport.inspect(shrinkingBy);
  });
  const initialAnchorDoneRef = useRef(false);
  const companionEntryRef = useRef(companionEntry);
  companionEntryRef.current = companionEntry;
  const companionEntryStateRef = useRef<CompanionEntryPositioning | null>(null);
  const companionEntryReleasedRef = useRef(false);
  const reopeningAnchorRef = useRef<{ anchor: MobileHistoryAnchor; expires: number; corrections: number; source?: 'bookmark' | 'turn-top' | 'focus';
    settle?: MobileFocusSettleSample;
    queuedTarget?: number;
    held?: boolean;
    nativeMissedFrames?: number;
    insideSilentTurn?: boolean;
  } | null>(null);
  const silentTurnFocusRef = useRef<SilentTurnFocusTarget>({ row: null, message: null });
  const reopeningFrameRef = useRef<number | null>(null);
  const initialRevealGenerationRef = useRef(0);
  const initialRevealAnimationRef = useRef<Animated.CompositeAnimation | null>(null);
  const initialRevealProgress = useMemo(
    () => new Animated.Value(0),
    [historyViewportKey],
  );
  const [listRevealed, setListRevealed] = useState(false);
  const setSilentTurnsRevealedAt = silentTurns?.setRevealedAt;
  const setSilentTurnsRevealedAtRef = useRef(setSilentTurnsRevealedAt);
  setSilentTurnsRevealedAtRef.current = setSilentTurnsRevealedAt;
  useLayoutEffect(() => {
    if (listRevealed) setSilentTurnsRevealedAt?.(Date.now());
  }, [setSilentTurnsRevealedAt, listRevealed]);
  const initialRevealCoverOpacity = useMemo(() => initialRevealProgress.interpolate({
    inputRange: [0, 1], outputRange: [1, 0],
  }), [initialRevealProgress]);
  useEffect(() => {
    mobileDebugLog('debug', 'recovery', 'message list visibility gate', {
      hostRef: remoteDeviceId?.slice(0, 8), sessionRef: scrollResetKey?.slice(0, 8),
      revealed: listRevealed, active: historyActive, positioning: historyPositioning,
      initialAnchorDone: initialAnchorDoneRef.current,
      revealAnimationPending: initialRevealAnimationRef.current !== null,
    });
  }, [remoteDeviceId, scrollResetKey, listRevealed, historyActive, historyPositioning]);
  const [loadEarlierEvaluationVersion, setLoadEarlierEvaluationVersion] = useState(0);
  const regroupedHistoryContinuationRef = useRef(false);
  const visibleCompanionReplyKeysRef = useRef(new Set<string>());
  const shownCompanionReplyAtRef = useRef(0);
  const prevHistoryViewportKeyRef = useRef(historyViewportKey);
  if (prevHistoryViewportKeyRef.current !== historyViewportKey) {
    prevHistoryViewportKeyRef.current = historyViewportKey;
    processViewport.resume();
    disclosureResizePendingRef.current.clear();
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    visibleCompanionReplyKeysRef.current.clear();
    shownCompanionReplyAtRef.current = 0;
    listMetricsRef.current = { footerSize: 0, headerSize: 0 };
    nearBottomRef.current = !shouldRestoreSavedPosition;
    anchoredTurnTopKeyRef.current = null;
    explicitBottomOverrideKeyRef.current = null;
    replyBaselineContentHeightRef.current = null;
    isDraggingRef.current = false;
    isMomentumScrollingRef.current = false;
    dragStartOffsetYRef.current = null;
    pendingViewportExpandPreviousHeightRef.current = 0;
    userScrollForOlderRef.current = false;
    openedRowHoldsHistoryRef.current = false;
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
    if (androidPrependStage !== null) setAndroidPrependStage(null);
    androidPrependStageRef.current = null;
    if (androidMvcpDrainTimerRef.current !== null) {
      clearTimeout(androidMvcpDrainTimerRef.current);
      androidMvcpDrainTimerRef.current = null;
    }
    androidMvcpDrainDeadlineRef.current = 0;
    if (androidPrependDrainCapTimerRef.current !== null) {
      clearTimeout(androidPrependDrainCapTimerRef.current);
      androidPrependDrainCapTimerRef.current = null;
    }
    androidPrependDrainCapHitRef.current = false;
    if (androidPrependCommitCheckFrameRef.current !== null) {
      cancelAnimationFrame(androidPrependCommitCheckFrameRef.current);
      androidPrependCommitCheckFrameRef.current = null;
    }
    lastCommittedListSnapshotRef.current = null;
    prevCommittedItemKeysSignatureRef.current = null;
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
    legendListScrollPendingRef.current = false;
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
    companionEntryStateRef.current = null;
    companionEntryReleasedRef.current = false;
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
  const activeAndroidPrependTransaction = historyPrependTransactionRef.current;
  const committedListSnapshot = lastCommittedListSnapshotRef.current;
  const incomingFirstItemKey = items[0]?.key ?? null;
  const incomingHistoryProgressKey = loadEarlierProgressKey ?? incomingFirstItemKey;
  const incomingHasUnfollowedFreshLocalSend = MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
    && activeAndroidPrependTransaction !== null
    && hasUnfollowedFreshLocalSend(items, followedLocalSendKeysRef.current);
  const holdingAndroidHistoryPrepend = shouldStageAndroidHistoryPrepend({
    usesAppOwnedAnchor: MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR,
    hasActiveTransaction: activeAndroidPrependTransaction !== null,
    transactionGeneration: activeAndroidPrependTransaction?.generation ?? -1,
    pageCommitted: activeAndroidPrependTransaction?.pageCommitted ?? false,
    startProgressKey: activeAndroidPrependTransaction?.startProgressKey ?? null,
    incomingProgressKey: incomingHistoryProgressKey,
    stage: androidPrependStage,
    hasCommittedSnapshot: committedListSnapshot !== null,
    snapshotMatchesViewport: committedListSnapshot !== null
      && committedListSnapshot.viewportKey === historyViewportKey
      && committedListSnapshot.detachedViewport === detachedViewport,
    committedItemCount: committedListSnapshot?.items.length ?? 0,
    incomingItemCount: items.length,
    initialAnchorDone: initialAnchorDoneRef.current,
    hasFocusedItem: Boolean(focusedItemKeyRef.current),
    userInitiated: activeAndroidPrependTransaction?.userInitiated ?? false,
    nearBottom: nearBottomRef.current,
    hasUnfollowedFreshLocalSend: incomingHasUnfollowedFreshLocalSend,
  });
  const holdingAndroidHistoryPrependRef = useRef(holdingAndroidHistoryPrepend);
  holdingAndroidHistoryPrependRef.current = holdingAndroidHistoryPrepend;
  const historyPrependNativeMvcpDisabled = shouldDisableAndroidHistoryPrependNativeMvcp({
    usesAppOwnedAnchor: MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR,
    hasActiveTransaction: activeAndroidPrependTransaction !== null,
    transactionGeneration: activeAndroidPrependTransaction?.generation ?? -1,
    stage: androidPrependStage,
    holdingPrepend: holdingAndroidHistoryPrepend,
    incomingItemCount: items.length,
    initialAnchorDone: initialAnchorDoneRef.current,
    hasFocusedItem: Boolean(focusedItemKeyRef.current),
    userInitiated: activeAndroidPrependTransaction?.userInitiated ?? false,
    nearBottom: nearBottomRef.current,
    hasUnfollowedFreshLocalSend: incomingHasUnfollowedFreshLocalSend,
  });
  const historyPrependNativeMvcpDisabledRef = useRef(historyPrependNativeMvcpDisabled);
  historyPrependNativeMvcpDisabledRef.current = historyPrependNativeMvcpDisabled;
  const listData = holdingAndroidHistoryPrepend && committedListSnapshot
    ? committedListSnapshot.items
    : items;
  const awaitingMessages = listData.length === 0 && syncingWhileEmpty === true;
  useEffect(() => {
    if (!historyActive || !historyPositioning || !listRevealed || awaitingMessages) return;
    const stopWaiting = releaseYieldingHomeWhen(() => !reopeningAnchorRef.current);
    const hide = trackShownBody();
    return () => { stopWaiting(); hide(); };
  }, [historyActive, historyPositioning, listRevealed, awaitingMessages]);
  useEffect(() => {
    if (!historyActive || !historyPositioning || !listRevealed || listData !== items
      || !sessionOpenFor(remoteDeviceId, scrollResetKey)) return;
    const index = items.findLastIndex(item => item.type !== 'pending_send' && item.type !== 'fork_origin'
      && item.type !== 'history_gap');
    if (index < 0) return;
    const opening = historyReceipt ? mobileSplitReplyOpening(items, index) : undefined;
    return observeSessionTail(remoteDeviceId, scrollResetKey, items[index].key, historyReceipt, messageListVisibility, {
      openingKey: opening?.key,
      measure: key => measuredMessageRowVisible(
        listRef.current?.getState(), key, opening?.key === key ? opening.index : index, messageListVisibility.viewport?.(),
        topOverlayHeight ?? 0, bottomOverlayHeight ?? 0, MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD,
      ),
    });
  }, [historyActive, historyPositioning, listRevealed, listData, items, remoteDeviceId, scrollResetKey, historyReceipt,
    messageListVisibility, topOverlayHeight, bottomOverlayHeight]);
  const itemStructureIdentity = holdingAndroidHistoryPrepend && committedListSnapshot
    ? committedListSnapshot.structureIdentity
    : rawStructureIdentity;
  const flatData = useMemo(() => unfoldSilentTurns(listData), [listData]);
  const itemsForStructureRef = useRef(flatData);
  itemsForStructureRef.current = flatData;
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
    if (companion) for (const item of listData) {
      const stamp = companionReplyTime(item);
      if (stamp !== undefined) times.set(item.key, stamp);
    }
    return times;
  }, [companion, listData]);
  const acknowledgeCompanionRead = () => {
    if (!companion || !onCompanionReadThrough || !listRevealed || !initialAnchorDoneRef.current
      || isSessionStreaming || !historyActiveRef.current
      || isReadingPositionActive?.() === false) return;
    for (const key of visibleCompanionReplyKeysRef.current) {
      shownCompanionReplyAtRef.current = Math.max(shownCompanionReplyAtRef.current, companionReplyTimes.get(key) ?? 0);
    }
    if (!nearBottomRef.current) return;
    const { contentHeight, viewportHeight, offsetY } = scrollMetricsRef.current;
    if (viewportHeight <= 0 || contentHeight <= 0
      || contentHeight - viewportHeight - offsetY > mobileMessageListNearBottomThreshold(bottomOverlayHeight)) return;
    if (shownCompanionReplyAtRef.current > 0) onCompanionReadThrough(shownCompanionReplyAtRef.current);
  };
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
  }, [companion, onCompanionReadThrough, listRevealed, isSessionStreaming, isReadingPositionActive, companionReplyTimes,
    bottomOverlayHeight, isAwayFromBottom]);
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
    setSubagentDetailVisible(false);
    setSubagentDetailTarget(null);
  }, [sessionId, remoteDeviceId, accountGeneration]);
  const [payloadSourceGroupKey, setPayloadSourceGroupKey] = useState<string | null>(null);
  const imageOpen = useRef<MessageImageOpen | undefined>(undefined);
  const openPayload = useCallback((next: MessagePayload) => {
    const preview = asPreviewPayload(next);
    imageOpen.current = preview.kind === 'media' && isLightboxMediaKind(preview.media.kind)
      ? startMessageMediaOpen(preview.media.kind) : undefined;
    setPayloadSourceGroupKey(null);
    setAttachmentPayloads([]);
    setPayload(preview);
  }, []);
  const openPayloadFromItem = useStableCallback((next: MessagePayload, sourceGroupKey: string) => {
    const preview = asPreviewPayload(next);
    imageOpen.current = preview.kind === 'media' && isLightboxMediaKind(preview.media.kind)
      ? startMessageMediaOpen(preview.media.kind) : undefined;
    setPayloadSourceGroupKey(sourceGroupKey);
    const item = flatDataRef.current.find(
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
    const source = attachmentSource(next);
    const available = entries.filter(entry => !!attachmentSource(entry));
    const at = source ? available.findIndex(entry => attachmentSource(entry) === source) : -1;
    const mixed = available.some(entry => entry.kind === 'file' || (entry.kind === 'media' && entry.media.kind === 'audio'));
    if (at >= 0) available[at] = next;
    setAttachmentPayloads(at >= 0 && mixed && available.length > 1 ? available : []);
    setAttachmentIndex(Math.max(0, at));
    setPayload(preview);
  });
  useEffect(() => {
    if (!historyActive) setPayload(null);
  }, [historyActive, payload]);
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
    legendListScrollPendingRef.current = true;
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
    if (legendListScrollPendingRef.current) {
      legendListScrollPendingRef.current = false;
      void listRef.current?.scrollItemIntoView?.({
        item: CANCEL_LEGEND_LIST_SCROLL_SENTINEL,
      });
    }
  }, []);

  const clearAndroidPrependDrainCapTimer = useCallback(() => {
    if (androidPrependDrainCapTimerRef.current !== null) {
      clearTimeout(androidPrependDrainCapTimerRef.current);
      androidPrependDrainCapTimerRef.current = null;
    }
    androidPrependDrainCapHitRef.current = false;
    if (androidPrependCommitCheckFrameRef.current !== null) {
      cancelAnimationFrame(androidPrependCommitCheckFrameRef.current);
      androidPrependCommitCheckFrameRef.current = null;
    }
  }, []);

  const noteAndroidNativeMvcpActivity = useCallback((delayMs = MOBILE_MVCP_SETTLE_QUIET_MS) => {
    if (
      !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
      || historyPrependNativeMvcpDisabledRef.current
    ) return;
    const nextDeadline = Date.now() + delayMs;
    if (
      androidMvcpDrainTimerRef.current !== null
      && nextDeadline <= androidMvcpDrainDeadlineRef.current
    ) return;
    if (androidMvcpDrainTimerRef.current !== null) {
      clearTimeout(androidMvcpDrainTimerRef.current);
    }
    androidMvcpDrainDeadlineRef.current = nextDeadline;
    androidMvcpDrainTimerRef.current = setTimeout(() => {
      androidMvcpDrainTimerRef.current = null;
      androidMvcpDrainDeadlineRef.current = 0;
      advanceAndroidHistoryPrependCommitRef.current();
    }, delayMs);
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
  scrollActivityRef.current = () => isUserControllingScroll() || scrollMotion.isMoving();

  const revealPositionedHistory = useCallback(() => {
    const animation = initialRevealAnimationRef.current;
    if (!initialAnchorDoneRef.current || !animation) return;
    initialRevealAnimationRef.current = null;
    animation.stop();
    initialRevealProgress.setValue(1);
    setSilentTurnsRevealedAtRef.current?.(Date.now());
    setListRevealed(true);
  }, [initialRevealProgress]);

  const normalizeMessageScrollMetrics = useCallback((metrics: MessageScrollMetrics): MessageScrollMetrics => {
    const listState = listRef.current?.getState();
    const trailingGap = Platform.OS === 'android' && listState?.data?.length ? spacing.lg : 0;
    const contentHeight = mobileMessageListEffectiveContentHeight(
      metrics.contentHeight, listState?.contentLength, trailingGap,
    );
    return contentHeight === metrics.contentHeight ? metrics : { ...metrics, contentHeight };
  }, []);

  const getTailFollower = useCallback(() => {
    if (!tailFollowerRef.current) {
      tailFollowerRef.current = createMobileTailFollower({
        read: () => {
          const metrics = normalizeMessageScrollMetrics(scrollMetricsRef.current);
          return {
            metrics,
            stickToLatest: nearBottomRef.current && inlineEditorCountRef.current === 0,
            userControllingScroll: isUserControllingScroll(),
            preservingHistory: readingOlderRef.current
              || (!historyPositioningRef.current && (!foldedAwayRef.current || anchoredTurnTopKeyRef.current !== null))
              || disclosureResizePendingRef.current.size > 0,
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
  }, [isUserControllingScroll, markProgrammaticScroll, normalizeMessageScrollMetrics, revealPositionedHistory]);

  const resumeDisclosureFollow = useCallback(() => {
    for (const disclosure of disclosureResizePendingRef.current.values()) {
      if (disclosure.step === 'overflowing') disclosure.step = 'open';
    }
    if (nearBottomRef.current || !disclosureFollowSuspendedRef.current || detachedReadingRef.current
      || readingOlderRef.current || processViewport.inspecting.current || inlineEditorCountRef.current > 0
      || focusedItemKeyRef.current) return false;
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    nearBottomRef.current = true;
    userScrollForOlderRef.current = false;
    setIsAwayFromBottom(false);
    setHasNewMessages(false);
    return true;
  }, [processViewport.inspecting, setHasNewMessages, setIsAwayFromBottom]);

  const scrollToEndProgrammatically = useCallback((
    animated: boolean,
    intent: 'follow' | 'explicit' = 'follow',
  ) => {
    if (intent === 'explicit') {
      disclosureResizePendingRef.current.clear();
      disclosureFollowSuspendedRef.current = false;
      disclosureViewportRef.current = null;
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

  const readingRows: MobileReadingRows = {
    detached: detachedReading,
    firstKey: listData[0]?.key ?? null,
    viewportKey: historyViewportKey,
    focusKey: focusedRequestKey,
    followKey: followLatestRequestKey,
  };
  const committedReadingRowsRef = useRef(readingRows);
  const heldReadingRowRef = useRef<MobileHistoryAnchor | null>(null);
  if (historyPositioning && shouldHoldMobileReadingRow(
    committedReadingRowsRef.current, readingRows, MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR,
  )) {
    heldReadingRowRef.current = captureCurrentHistoryAnchor(true);
  }

  const onLoadNewerRef = useRef(onLoadNewer);
  onLoadNewerRef.current = onLoadNewer;
  const loadingNewerRef = useRef<{ owner: string } | null>(null);
  const lastLoadNewerKeyRef = useRef<string | null>(null);
  const requestLoadNewer = useCallback(() => {
    const load = onLoadNewerRef.current;
    const state = listRef.current?.getState();
    const owner = focusOwnershipKeyRef.current;
    if (!load || !state || loadingNewerRef.current?.owner === owner || !historyActiveRef.current) return;
    const key = `${scrollMetricsRef.current.contentHeight}:${state.data.length}`;
    if (lastLoadNewerKeyRef.current === key) return;
    lastLoadNewerKeyRef.current = key;
    const request = { owner };
    loadingNewerRef.current = request;
    const finished = () => { if (loadingNewerRef.current === request) loadingNewerRef.current = null; };
    void Promise.resolve(load()).then(finished, finished);
  }, []);
  const loadNewerNearEnd = useCallback(() => {
    if (!onLoadNewerRef.current || reopeningAnchorRef.current?.source === 'focus') return;
    const { contentHeight, offsetY, viewportHeight } = scrollMetricsRef.current;
    if (viewportHeight > 0 && contentHeight - offsetY - viewportHeight <= viewportHeight) requestLoadNewer();
  }, [requestLoadNewer]);

  const reconcileReopeningAnchor = useCallback(() => {
    if (!historyPositioningRef.current || !reopeningAnchorRef.current || reopeningFrameRef.current !== null) return;
    const step = () => {
      reopeningFrameRef.current = null;
      const pending = reopeningAnchorRef.current;
      if (!pending || !historyPositioningRef.current) return;
      const focusing = pending.source === 'focus';
      const entering = pending.source === undefined;
      if (Date.now() > pending.expires || (!focusing && pending.corrections >= 20)) {
        reopeningAnchorRef.current = null;
        return;
      }
      const state = listRef.current?.getState();
      if (!state) return;
      if (focusing || entering) reopeningFrameRef.current = requestAnimationFrame(step);
      if (state.scrollLength <= 0) return;
      const key = pending.anchor.identityKey
        ? (mobileMessageHistoryRowKeyByIdentity(state.data, pending.anchor.identityKey) ?? pending.anchor.key)
        : pending.anchor.key;
      const index = state.data.findIndex((item) => item.key === key);
      if (index < 0) return;
      const messageTop = pending.insideSilentTurn ? silentTurnMessageTop(silentTurnFocusRef.current) : 0;
      const measured = messageTop !== null && Number.isFinite(state.sizeAtIndex(index));
      if (!focusing && !measured) return;
      const resolvedTarget = resolveMobileMessageHistoryAnchorOffset(messageTop
        ? { ...pending.anchor, viewportOffset: pending.anchor.viewportOffset - messageTop } : pending.anchor, state,
        getCurrentHistoryTopOffsetAdjustment());
      if (resolvedTarget === null) return;
      let target = typeof state.contentLength === 'number' && Number.isFinite(state.contentLength) && state.contentLength > 0
        ? Math.min(resolvedTarget, Math.max(0, state.contentLength - state.scrollLength))
        : resolvedTarget;
      if (pending.nativeMissedFrames !== undefined && Math.abs(state.scroll - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
        pending.nativeMissedFrames++;
        if (pending.nativeMissedFrames < MOBILE_NATIVE_MISS_SETTLED_FRAMES) {
          reopeningFrameRef.current = requestAnimationFrame(step);
          return;
        }
        pending.nativeMissedFrames = undefined;
        if (!historyActiveRef.current || readingOlderRef.current || isUserControllingScroll()
          || inlineEditorCountRef.current > 0 || processViewport.inspecting.current
          || Math.abs(scrollMetricsRef.current.offsetY - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
          releaseYieldingHome();
          return;
        }
        pending.corrections++;
        markProgrammaticScroll(false);
        listRef.current?.getNativeScrollRef()?.scrollTo({ y: target, animated: false });
        return;
      }
      if (focusing) {
        const metrics = scrollMetricsRef.current;
        const settle = stepMobileFocusSettle(pending.settle, {
          anchorOffset: resolvedTarget,
          nativeOffset: metrics.offsetY,
          contentHeight: metrics.contentHeight,
          viewportHeight: metrics.viewportHeight,
          targetMeasured: measured,
          tolerance: MOBILE_ANCHOR_VERIFY_TOLERANCE,
        });
        const waiting = !pending.held && loadingNewerRef.current?.owner === focusOwnershipKeyRef.current;
        if (!pending.held && settle.sample.target < resolvedTarget - MOBILE_ANCHOR_VERIFY_TOLERANCE) requestLoadNewer();
        pending.settle = waiting ? undefined : settle.sample;
        if (!waiting && settle.settled) {
          reopeningAnchorRef.current = null;
          releaseYieldingHome();
          return;
        }
        if (!settle.scroll) return;
        target = settle.sample.target;
      } else if (entering) {
        const believed = Math.abs(state.scroll - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE;
        if (!believed && pending.queuedTarget !== undefined && programmaticScrollInFlightRef.current
          && Math.abs(pending.queuedTarget - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
          pending.settle = undefined;
          return;
        }
        pending.queuedTarget = undefined;
        const settle = stepMobileFocusSettle(pending.settle, {
          anchorOffset: target,
          nativeOffset: scrollMetricsRef.current.offsetY,
          contentHeight: 0,
          viewportHeight: 0,
          targetMeasured: measured,
          tolerance: MOBILE_ANCHOR_VERIFY_TOLERANCE,
        });
        pending.settle = settle.sample;
        const aligned = Math.abs(settle.sample.offset - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE;
        if (settle.settled && aligned) {
          reopeningAnchorRef.current = null;
          releaseYieldingHome();
          return;
        }
        if (settle.sample.stableFrames === 0 ? believed : !settle.scroll) return;
        if (believed) {
          pending.corrections++;
          markProgrammaticScroll(false);
          listRef.current?.getNativeScrollRef()?.scrollTo({ y: target, animated: false });
          return;
        }
      } else if (Math.abs(state.scroll - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
        if (Math.abs(scrollMetricsRef.current.offsetY - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) releaseYieldingHome();
        return;
      }
      pending.corrections++;
      markProgrammaticScroll(false);
      listRef.current?.scrollToOffset({ offset: target, animated: false });
      if (entering && Math.abs((listRef.current?.getState().scroll ?? target) - target) > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
        pending.queuedTarget = target;
      }
    };
    reopeningFrameRef.current = requestAnimationFrame(step);
  }, [getCurrentHistoryTopOffsetAdjustment, isUserControllingScroll, markProgrammaticScroll, processViewport.inspecting, requestLoadNewer]);

  useLayoutEffect(() => {
    committedReadingRowsRef.current = readingRows;
    const anchor = heldReadingRowRef.current;
    if (!anchor) return;
    heldReadingRowRef.current = null;
    const active = reopeningAnchorRef.current;
    if (active?.source === 'focus' && !active.held) return;
    reopeningAnchorRef.current = {
      anchor,
      expires: Date.now() + MOBILE_FOCUS_SETTLE_MAX_MS,
      corrections: 0,
      source: 'focus',
      held: true,
    };
    reconcileReopeningAnchor();
  });

  const releaseAndroidPrependViewportOwnership = useCallback((generation: number) => {
    clearAndroidPrependDrainCapTimer();
    clearProgrammaticScroll();
    setAndroidPrependStage((prev) => (prev?.generation === generation ? null : prev));
  }, [clearAndroidPrependDrainCapTimer, clearProgrammaticScroll]);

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
    if (androidPrependStageRef.current?.generation === generation) {
      releaseAndroidPrependViewportOwnership(generation);
    } else {
      clearAndroidPrependDrainCapTimer();
    }
    setLoadEarlierEvaluationVersion((version) => version + 1);
    getTailFollower().reconcile();
  }, [clearAndroidPrependDrainCapTimer, getTailFollower, releaseAndroidPrependViewportOwnership]);

  const maybeFinishHistoryPrependTransaction = useCallback((generation: number) => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || transaction.generation !== generation) return;
    if (!transaction.pageCommitted && holdingAndroidHistoryPrependRef.current) return;
    if (loadingEarlierRef.current || !transaction.promiseSettled) return;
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

  const handoffHistoryPrependToUser = useCallback((viewportTakenOver = true) => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (viewportTakenOver) transaction.userControlledDuringRequest = true;
    if (!MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    if (!transaction.pageCommitted) {
      if (
        androidPrependStageRef.current?.generation === transaction.generation
        && androidPrependStageRef.current.phase === 'disabling-mvcp'
      ) {
        clearAndroidPrependDrainCapTimer();
        setAndroidPrependStage(null);
      }
      transaction.userHandoffPending = true;
      return;
    }
    if (transaction.anchorStable) return;
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
    transaction.userControlledAfterCommit = true;
    transaction.pendingCorrection = null;
    transaction.userHandoffPending = true;
    if (viewportTakenOver) {
      transaction.anchorStable = true;
      releaseAndroidPrependViewportOwnership(transaction.generation);
      return;
    }
    clearProgrammaticScroll();
  }, [
    clearAndroidPrependDrainCapTimer,
    clearProgrammaticScroll,
    releaseAndroidPrependViewportOwnership,
  ]);

  const cancelHistoryPrependTransaction = useCallback(() => {
    const hadStage = androidPrependStageRef.current !== null;
    const wasHolding = holdingAndroidHistoryPrependRef.current;
    readingOlderRequestGenerationRef.current += 1;
    readingOlderRef.current = false;
    historyPrependTransactionRef.current = null;
    queuedLoadEarlierRef.current = false;
    regroupedHistoryContinuationRef.current = false;
    clearAndroidPrependDrainCapTimer();
    if (hadStage) {
      clearProgrammaticScroll();
      setAndroidPrependStage(null);
    }
    if (wasHolding) {
      setAndroidPrependReleaseVersion((version) => version + 1);
    }
    if (queuedLoadEarlierFlushFrameRef.current !== null) {
      cancelAnimationFrame(queuedLoadEarlierFlushFrameRef.current);
      queuedLoadEarlierFlushFrameRef.current = null;
    }
    if (historyAnchorVerifyFrameRef.current !== null) {
      cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
      historyAnchorVerifyFrameRef.current = null;
    }
    if (androidPrependCommitCheckFrameRef.current !== null) {
      cancelAnimationFrame(androidPrependCommitCheckFrameRef.current);
      androidPrependCommitCheckFrameRef.current = null;
    }
  }, [clearAndroidPrependDrainCapTimer, clearProgrammaticScroll]);

  const scheduleHistoryAnchorRestore = useCallback((generation: number) => {
    const nativeMvcpDisabled = typeof historyPrependNativeMvcpDisabledRef === 'undefined'
      ? true
      : historyPrependNativeMvcpDisabledRef.current;
    if (
      !historyPositioningRef.current
      || !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
      || !nativeMvcpDisabled
    ) return;
    const transaction = historyPrependTransactionRef.current;
    if (
      !transaction
      || transaction.generation !== generation
      || !transaction.pageCommitted
      || transaction.anchorStable
      || transaction.userControlledAfterCommit
    ) return;
    if (historyAnchorVerifyFrameRef.current !== null) return;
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
      const currentNativeMvcpDisabled = typeof historyPrependNativeMvcpDisabledRef === 'undefined'
        ? true
        : historyPrependNativeMvcpDisabledRef.current;
      if (
        !historyPositioningRef.current
        || !currentNativeMvcpDisabled
        || !currentTransaction
        || currentTransaction.generation !== generation
        || currentTransaction.anchorStable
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
            currentTransaction.pendingCorrection = null;
            currentTransaction.anchorStable = true;
            if (typeof releaseAndroidPrependViewportOwnership === 'function') {
              releaseAndroidPrependViewportOwnership(generation);
            }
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

      console.warn('[message-list] history prepend anchor did not settle before the retry bound');
      historyAnchorVerifyFrameRef.current = null;
      currentTransaction.pendingCorrection = null;
      currentTransaction.anchorStable = true;
      if (typeof releaseAndroidPrependViewportOwnership === 'function') {
        releaseAndroidPrependViewportOwnership(generation);
      }
      maybeFinishHistoryPrependTransaction(generation);
    };

    step(0, 0, null);
  }, [
    getCurrentHistoryTopOffsetAdjustment,
    markMobileMvcpSettle,
    maybeFinishHistoryPrependTransaction,
    releaseAndroidPrependViewportOwnership,
    scrollToOffsetProgrammatically,
  ]);

  const scheduleHistoryPrependUserHandoffSettle = useCallback(() => {
    if (!historyPositioningRef.current || !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || !transaction.userHandoffPending) return;
    if (historyAnchorVerifyFrameRef.current !== null) return;
    const generation = transaction.generation;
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
        currentTransaction.pendingCorrection = null;
        if (
          !currentTransaction.anchorStable
          && currentTransaction.userControlledAfterCommit
          && historyPrependNativeMvcpDisabledRef.current
        ) {
          currentTransaction.userControlledAfterCommit = false;
          currentTransaction.verifyDeadlineAt = 0;
          scheduleHistoryAnchorRestore(generation);
          return;
        }
        maybeFinishHistoryPrependTransaction(generation);
        return;
      }
      if (holdingAndroidHistoryPrependRef.current) {
        currentTransaction.userHandoffPending = false;
        advanceAndroidHistoryPrependCommitRef.current();
        return;
      }
      if (currentTransaction.promiseSettled && !loadingEarlierRef.current) {
        currentTransaction.userHandoffPending = false;
        currentTransaction.userControlledAfterCommit = false;
        currentTransaction.pendingCorrection = null;
        currentTransaction.anchorStable = true;
        maybeFinishHistoryPrependTransaction(generation);
      }
    });
  }, [maybeFinishHistoryPrependTransaction, scheduleHistoryAnchorRestore]);

  const advanceAndroidHistoryPrependCommit = useCallback(() => {
    if (
      !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
      || !historyActiveRef.current
      || !historyPositioningRef.current
      || !holdingAndroidHistoryPrependRef.current
    ) return;
    const transaction = historyPrependTransactionRef.current;
    if (!transaction || transaction.pageCommitted) return;
    const stage = androidPrependStageRef.current;
    if (isUserControllingScroll() || transaction.userHandoffPending) {
      if (stage?.generation === transaction.generation && stage.phase === 'disabling-mvcp') {
        clearAndroidPrependDrainCapTimer();
        setAndroidPrependStage(null);
      }
      if (!isUserControllingScroll() && transaction.userHandoffPending) {
        scheduleHistoryPrependUserHandoffSettle();
      }
      return;
    }
    if (stage?.generation === transaction.generation && stage.phase === 'disabling-mvcp') {
      if (androidMvcpDrainTimerRef.current !== null) {
        if (!stage.forcedAfterCap) {
          setAndroidPrependStage(null);
        }
        return;
      }
      const freshAnchor = captureCurrentHistoryAnchor(true);
      if (freshAnchor) transaction.anchor = freshAnchor;
      if (lastCommittedListSnapshotRef.current) {
        transaction.startItems = lastCommittedListSnapshotRef.current.items;
      }
      transaction.userHandoffPending = false;
      if (historyAnchorVerifyFrameRef.current !== null) {
        cancelAnimationFrame(historyAnchorVerifyFrameRef.current);
        historyAnchorVerifyFrameRef.current = null;
      }
      clearAndroidPrependDrainCapTimer();
      setAndroidPrependStage({ generation: transaction.generation, phase: 'committing' });
      return;
    }
    if (stage !== null) return;
    if (androidMvcpDrainTimerRef.current !== null && !androidPrependDrainCapHitRef.current) {
      if (androidPrependDrainCapTimerRef.current === null) {
        const generation = transaction.generation;
        androidPrependDrainCapTimerRef.current = setTimeout(() => {
          androidPrependDrainCapTimerRef.current = null;
          const current = historyPrependTransactionRef.current;
          if (
            !current
            || current.generation !== generation
            || current.pageCommitted
            || !holdingAndroidHistoryPrependRef.current
          ) return;
          androidPrependDrainCapHitRef.current = true;
          advanceAndroidHistoryPrependCommitRef.current();
        }, MOBILE_HISTORY_MVCP_DRAIN_CAP_MS);
      }
      return;
    }
    const forcedAfterCap = androidMvcpDrainTimerRef.current !== null && androidPrependDrainCapHitRef.current;
    if (androidPrependDrainCapTimerRef.current !== null) {
      clearTimeout(androidPrependDrainCapTimerRef.current);
      androidPrependDrainCapTimerRef.current = null;
    }
    setAndroidPrependStage({
      generation: transaction.generation,
      phase: 'disabling-mvcp',
      forcedAfterCap,
    });
  }, [
    captureCurrentHistoryAnchor,
    clearAndroidPrependDrainCapTimer,
    isUserControllingScroll,
    scheduleHistoryPrependUserHandoffSettle,
  ]);
  advanceAndroidHistoryPrependCommitRef.current = advanceAndroidHistoryPrependCommit;

  const scheduleAndroidHistoryPrependCommitCheck = useCallback(() => {
    if (
      !MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR
      || !holdingAndroidHistoryPrependRef.current
      || androidPrependCommitCheckFrameRef.current !== null
      || (historyAnchorVerifyFrameRef.current !== null
        && historyPrependTransactionRef.current?.userHandoffPending)
    ) return;
    androidPrependCommitCheckFrameRef.current = requestAnimationFrame(() => {
      androidPrependCommitCheckFrameRef.current = null;
      advanceAndroidHistoryPrependCommitRef.current();
    });
  }, []);

  const runStickToLatestVerify = useCallback(() => {
    getTailFollower().reconcile();
  }, [getTailFollower]);
  useEffect(() => {
    if (foldedAway) runStickToLatestVerify();
  }, [foldedAway, runStickToLatestVerify]);

  useEffect(() => {
    if (!__DEV__) return;
    devExposeList?.({
      scrollTo: (y: number) => scrollToOffsetProgrammatically(y, false),
      getMetrics: () => scrollMetricsRef.current,
      getWebViewMetrics: getMobileMessageWebViewMetrics,
      getMarkdownMetrics: getMobileMarkdownRenderMetrics,
    });
  }, [devExposeList, scrollToOffsetProgrammatically]);

  const companionContinuationKeys = useStableValue(
    useMemo(() => companion ? companionTurnContinuations(flatData) : new Set<string>(), [companion, flatData]),
    (previous, next) => previous.size === next.size && [...previous].every(key => next.has(key)),
  );
  const listDataRef = useRef(listData);
  listDataRef.current = listData;
  const flatDataRef = useRef(flatData);
  flatDataRef.current = flatData;
  const prevListLengthRef = useRef(listData.length);
  if (prevListLengthRef.current !== listData.length) {
    if (
      prevListLengthRef.current === 0
      && listData.length > 0
      && !initialAnchorDoneRef.current
      && listRevealed
    ) {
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
  const firstItemKey = itemKeys[0] ?? null;
  const historyProgressKey = loadEarlierProgressKey ?? firstItemKey;
  const committedHistoryProgressKey = holdingAndroidHistoryPrepend && committedListSnapshot
    ? committedListSnapshot.progressKey
    : historyProgressKey;
  const effectiveCanLoadEarlier = holdingAndroidHistoryPrepend && committedListSnapshot
    ? committedListSnapshot.canLoadEarlier
    : canLoadEarlier === true;
  useLayoutEffect(() => {
    if (holdingAndroidHistoryPrepend) return;
    lastCommittedListSnapshotRef.current = {
      viewportKey: historyViewportKey,
      detachedViewport,
      items: listData,
      structureIdentity: itemStructureIdentity,
      progressKey: committedHistoryProgressKey,
      canLoadEarlier: effectiveCanLoadEarlier,
    };
    const previousSignature = prevCommittedItemKeysSignatureRef.current;
    prevCommittedItemKeysSignatureRef.current = itemKeysSignature;
    if (previousSignature !== null && previousSignature !== itemKeysSignature) {
      noteAndroidNativeMvcpActivity(MOBILE_HISTORY_MVCP_DATA_DRAIN_MS);
    }
  }, [
    committedHistoryProgressKey,
    detachedViewport,
    effectiveCanLoadEarlier,
    historyViewportKey,
    holdingAndroidHistoryPrepend,
    itemKeysSignature,
    itemStructureIdentity,
    listData,
    noteAndroidNativeMvcpActivity,
  ]);
  useLayoutEffect(() => {
    if (!MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) return;
    if (androidPrependStage !== null && !historyPrependNativeMvcpDisabled) {
      cancelHistoryPrependTransaction();
      return;
    }
    if (!historyPositioning || !historyActive) {
      clearAndroidPrependDrainCapTimer();
      if (androidPrependStage?.phase === 'disabling-mvcp') {
        setAndroidPrependStage(null);
      }
      return;
    }
    if (holdingAndroidHistoryPrepend) {
      advanceAndroidHistoryPrependCommit();
    }
  }, [
    advanceAndroidHistoryPrependCommit,
    androidPrependStage,
    cancelHistoryPrependTransaction,
    clearAndroidPrependDrainCapTimer,
    historyActive,
    historyPositioning,
    historyPrependNativeMvcpDisabled,
    holdingAndroidHistoryPrepend,
  ]);
  useLayoutEffect(() => {
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (holdingAndroidHistoryPrepend) return;
    if (transaction.startProgressKey !== committedHistoryProgressKey) {
      transaction.pageCommitted = true;
      transaction.continueAfterRegroup = transaction.userInitiated
        && mobileMessageHistoryOnlyExpandedFirstWorkGroup(
          transaction.startItems,
          listDataRef.current,
        );
      if (!MOBILE_HISTORY_PREPEND_USES_APP_OWNED_ANCHOR) {
        transaction.anchorStable = true;
        maybeFinishHistoryPrependTransaction(transaction.generation);
        return;
      }
      if (!historyPrependNativeMvcpDisabledRef.current) {
        transaction.anchorStable = true;
        maybeFinishHistoryPrependTransaction(transaction.generation);
        return;
      }
      scheduleHistoryAnchorRestore(transaction.generation);
      maybeFinishHistoryPrependTransaction(transaction.generation);
      return;
    }
    if (transaction.promiseSettled && !loadingEarlier) {
      transaction.anchorStable = true;
      maybeFinishHistoryPrependTransaction(transaction.generation);
    }
  }, [
    committedHistoryProgressKey,
    holdingAndroidHistoryPrepend,
    itemKeysSignature,
    loadEarlierEvaluationVersion,
    loadingEarlier,
    maybeFinishHistoryPrependTransaction,
    scheduleHistoryAnchorRestore,
  ]);
  useEffect(() => {
    markMobileMvcpSettle();
  }, [itemKeysSignature, markMobileMvcpSettle]);
  const imageLightboxOpen = historyActive && payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind);
  const sentThumbsVersion = useSentAttachmentThumbsVersion(imageLightboxOpen);
  const gallerySource = useMessageGallerySource(flatData, itemKeys, imageLightboxOpen ? payloadSourceGroupKey : null);
  const galleryImages = useMemo(
    () =>
      imageLightboxOpen
      ? collectMobileMessageGalleryImages(
          gallerySource,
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
      gallerySource,
      pendingSendGroupKeys,
      sentThumbsVersion,
    ],
  );
  const lightboxImagesRef = useRef<readonly MobileMessageGalleryImage[] | null>(null);
  const lightboxImages = useMemo(() => {
    if (!(payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind)) || !galleryImages) {
      lightboxImagesRef.current = null;
      return null;
    }
    const prev = lightboxImagesRef.current;
    const sourceGroupPresent = gallerySource.length > 0;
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
  }, [galleryImages, gallerySource.length, imageLightboxOpen, payload, payloadSourceGroupKey, pendingSendGroupKeys]);
  const attachmentPages = useMemo(() => {
    if (!historyActive || !payload || !attachmentPayloads.length || !onResolveRemoteMedia) return null;
    return messageAttachmentPages(attachmentPayloads, lightboxImages ?? [], onResolveRemoteMedia, closePayload);
  }, [attachmentPayloads, lightboxImages, onResolveRemoteMedia, closePayload, historyActive, payload]);
  const initialLightboxImage = attachmentPages?.[attachmentIndex] ?? (lightboxImages
    ? lightboxImages[galleryImageIndexForPayload(lightboxImages, payload)]
    : undefined);
  const saveLightboxImage = useCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType: string | undefined,
    signal: AbortSignal,
  ) => {
    const pages = attachmentPages ?? lightboxImages ?? [];
    const image = pages.find((page): page is MobileMessageGalleryImage =>
      'payload' in page && page.payload?.media === media)
      ?? pages.find((page): page is MobileMessageGalleryImage =>
        'payload' in page && page.payload?.media.url === media.url);
    const mime = mimeType ?? imageMimeFromUrl(displayUri) ?? 'image/jpeg';
    const { saveMediaUrlToPhone } = await import('./saveFileToPhone');
    await saveMediaUrlToPhone(displayUri, mime, image?.title || media.title || 'image', signal);
  }, [attachmentPages, lightboxImages]);
  const saveLightboxAvailable = !!nativeFileSave();
  const bottomPadding = mobileMessageListBottomPadding(bottomOverlayHeight, contentBottomInset);
  const topPadding = mobileMessageListTopPadding(topOverlayHeight);
  listBottomPaddingRef.current = bottomPadding;
  listTopPaddingRef.current = topPadding;
  const prevTopPaddingRef = useRef(topPadding);
  const floatingBottomOffset = Math.max(
    spacing.lg,
    Math.ceil(bottomOverlayHeight ?? 0) + spacing.md,
  );
  const scrollToBottomFabRight = useMemo(() => {
    const touchLayout = buildComposerTouchLayout({ screenWidth: windowDimensions.width });
    const micCenterFromRight = touchLayout.composerPaddingHorizontal
      + MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT
      + MOBILE_COMPOSER_CONTROL_SIZE / 2;
    return Math.round(wideContentInset + micCenterFromRight - SCROLL_TO_BOTTOM_FAB_SIZE / 2);
  }, [wideContentInset, windowDimensions.width]);
  const loadEarlierAction = buildMessageLoadEarlierAction({
    hasOlderMessages: effectiveCanLoadEarlier,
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
  const companionPluginWork = useStableValue(
    useMemo(() => companion ? companionPluginWorkEntries(flatData, companionPluginInvocations) : undefined, [companion, flatData, companionPluginInvocations]),
    (previous, next) => sameMapEntries(previous, next, (a, b) =>
      a.sessionId === b.sessionId && a.running === b.running && sameArrayIdentity(a.plugins, b.plugins)),
  );
  const pendingSentAtRef = useRef(new Map<string, number>());
  const companionTimeGroups = useStableValue(
    useMemo(() => {
      if (!companion) return undefined;
      const groups = collectBotMessageTimeGroups(flatData.flatMap((item): BotTimelineMessage[] => {
        if (item.type === 'pending_send') {
          const sentAt = item.sentAt ?? localSendStartedAt(item.key);
          if (sentAt === null) return [];
          pendingSentAtRef.current.set(item.key, sentAt);
          return [{ clientId: item.key, createdAt: sentAt }];
        }
        return item.type === 'message' && (item.message.kind === 'user' || item.message.kind === 'assistant' || item.message.companion)
          ? [{ clientId: item.key, createdAt: pendingSentAtRef.current.get(item.key) ?? localSendStartedAt(item.key) ?? item.message.createdAt }] : [];
      }));
      return silentTurnTimeGroups(listData, companionTimeGroupRows(flatData, groups, companionContinuationKeys));
    }, [companion, listData, flatData, companionContinuationKeys]),
    (previous, next) => sameMapEntries(previous, next, (a, b) => a === b),
  );
  const showCompanionReplyTargets = !!(companion && companionQuote?.showReplyTargets);
  const lastCompanionReplyKey = useMemo(() => {
    if (!showCompanionReplyTargets) return '';
    const answered = new Set<string>();
    const lastReplies: string[] = [];
    for (let index = flatData.length - 1; index >= 0; index -= 1) {
      const entry = flatData[index];
      if (entry.type !== 'message' || entry.message.kind !== 'assistant') continue;
      const target = readReplyToClientId(entry.message);
      if (!target || answered.has(target)) continue;
      answered.add(target);
      lastReplies.push(messageClientId(entry));
    }
    return lastReplies.join('\n');
  }, [flatData, showCompanionReplyTargets]);
  const companionQuoteActions = useMemo<CompanionQuoteActions | undefined>(() => {
    if (!companion || !companionQuote) return undefined;
    const lastReplies = new Set(lastCompanionReplyKey ? lastCompanionReplyKey.split('\n') : []);
    return {
    ...companionQuote,
    getMessage: (clientId) => {
      for (const entry of flatDataRef.current) {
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
  const openMemoryEntryAction = useLatestHandler(
    remoteDeviceId && isScopedPeer(remoteDeviceId) ? undefined : onOpenMemoryEntry,
  );
  const stableAddMessageToComposer = useLatestHandler(onAddMessageToComposer);
  const stableSideChatMessage = useLatestHandler(onSideChatMessage);
  const stableDiagnoseError = useLatestHandler(onDiagnoseError);
  const stableRetryError = useLatestHandler(onRetryError);
  const stableCopyMessageLink = useLatestHandler(onCopyMessageLink);
  const stableForkMessage = useLatestHandler(onForkMessage);
  const stableDeleteMessage = useLatestHandler(onDeleteMessage);
  const stableOpenForkOrigin = useLatestHandler(onOpenForkOrigin);
  const stableFillHistoryGap = useLatestHandler(historyGapAvailable ? onLoadEarlier : undefined);
  const stableOpenOriginSession = useLatestHandler(onOpenOriginSession);
  const stableOpenOrcaWorker = useLatestHandler(onOpenOrcaWorker);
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
    boundByokLoginEngine,
    onOpenSubagent: subagentOpenAction,
    sessionAgentKind,
    companion,
    companionQuoteActions,
    companionThreads,
    onOpenCompanionSettings: stableOpenCompanionSettings,
    onOpenMemoryEntry: openMemoryEntryAction,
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
    onFillHistoryGap: stableFillHistoryGap,
    onOpenOriginSession: stableOpenOriginSession,
    onOpenOrcaWorker: stableOpenOrcaWorker,
    orcaWorkers,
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
    screenWidth: rowContentWidth,
  }), [
    boundByokLoginEngine,
    subagentOpenAction,
    sessionAgentKind,
    companion,
    companionQuoteActions,
    companionThreads,
    stableOpenCompanionSettings,
    openMemoryEntryAction,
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
    stableFillHistoryGap,
    stableOpenOriginSession,
    stableOpenOrcaWorker,
    orcaWorkers,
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
    rowContentWidth,
  ]);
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
  const followDisclosureOpening = useCallback((header: ViewInstance | null) => {
    let showingSince = Infinity;
    let edges: Omit<Parameters<typeof disclosureOpeningShift>[0], 'shownHeight'> | null = null;
    let offsetY = 0;
    let shownHeight = 0;
    let shifted = 0;
    let generation = programmaticScrollGenerationRef.current;
    const follow = () => {
      if (!edges || generation !== programmaticScrollGenerationRef.current || !historyActiveRef.current || isUserControllingScroll() || Date.now() - showingSince > DISCLOSURE_OPENING_FOLLOW_MS) return;
      const shift = disclosureOpeningShift({ ...edges, shownHeight });
      if (shift - shifted < 1) return;
      shifted = shift;
      scrollToOffsetProgrammatically(offsetY + shift, false);
      generation = programmaticScrollGenerationRef.current;
    };
    void Promise.all([measureInWindow(listRef.current?.getNativeScrollRef()), measureInWindow(header)]).then(([frame, rect]) => {
      if (!frame || !rect) return;
      offsetY = scrollMetricsRef.current.offsetY;
      edges = {
        headerTop: rect.y, headerBottom: rect.y + rect.height,
        viewportTop: frame.y + (topOverlayHeightRef.current ?? 0) + spacing.sm,
        viewportBottom: frame.y + frame.height - (bottomOverlayHeightRef.current ?? 0) - spacing.sm,
      };
      follow();
    });
    return (next: number) => {
      shownHeight = next;
      if (next > 0) showingSince = Math.min(showingSince, Date.now());
      follow();
    };
  }, [isUserControllingScroll, scrollToOffsetProgrammatically]);
  const revealContextValue = useCallback((rect: { top: number; bottom: number }) => { void revealWindowRect(rect); }, [revealWindowRect]);
  const [inlineEditorCount, setInlineEditorCount] = useState(0);
  const keepInlineKeyboard = useCallback(() => {
    inlineEditorCountRef.current++;
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    nearBottomRef.current = false;
    tailFollowerRef.current?.reset();
    setIsAwayFromBottom(true);
    setInlineEditorCount(count => count + 1);
    return () => {
      inlineEditorCountRef.current--;
      setInlineEditorCount(count => count - 1);
    };
  }, [setIsAwayFromBottom]);
  const inlineEditing = inlineEditorCount > 0;
  useInlineEditingReport(inlineEditing, onInlineEditingChange);
  const chatKeyboard = useContext(ChatKeyboardContext);
  const keyboardCoverRef = useRef(0);
  const bottomAligned = !conversationHeader && processLeadingSpace === null;
  useLayoutEffect(() => {
    if (!chatKeyboard) return;
    chatKeyboard.followsLatest.value = !isAwayFromBottom;
    chatKeyboard.bottomAligned.value = bottomAligned;
  }, [bottomAligned, chatKeyboard, isAwayFromBottom]);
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
  const scrollToBottom = useCallback((animated = true) => {
    entryBookmarkRef.current = null;
    companionEntryReleasedRef.current = true;
    focusedItemKeyRef.current = null;
    if (typeof reopeningAnchorRef !== 'undefined') {
      reopeningAnchorRef.current = null;
    }
    nearBottomRef.current = true;
    cancelHistoryPrependTransaction();
    userScrollForOlderRef.current = false;
    setIsAwayFromBottom(false);
    setHasNewMessages(false);
    scrollToEndProgrammatically(animated, 'explicit');
  }, [cancelHistoryPrependTransaction, scrollToEndProgrammatically]);

  const handleJumpToBottom = useStableCallback(() => {
    const currentItems = typeof listDataRef !== 'undefined'
      ? listDataRef.current
      : (typeof listData !== 'undefined' ? listData : []);
    const currentReply = findMobileLatestTurnReply(currentItems);
    explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
    anchoredTurnTopKeyRef.current = null;
    if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
      reopeningAnchorRef.current = null;
    }
    scrollToBottom();
  });

  const hasPendingInteractionRef = useRef(hasPendingInteraction);
  hasPendingInteractionRef.current = hasPendingInteraction;

  const checkTurnTopAnchor = (contentHeight: number): 'anchor-reply-top' | 'hold-reply-top' | 'follow-bottom' => {
    if (!historyPositioningRef.current) return 'follow-bottom';
    const isStationaryTouch =
      typeof historyTouchStartYRef !== 'undefined'
      && historyTouchStartYRef.current !== null
      && (typeof isDraggingRef === 'undefined' || !isDraggingRef.current);
    if (isStationaryTouch) {
      return 'follow-bottom';
    }
    if (
      (typeof isDraggingRef !== 'undefined' && isDraggingRef.current)
      || (typeof isMomentumScrollingRef !== 'undefined' && isMomentumScrollingRef.current)
      || (typeof focusedItemKeyRef !== 'undefined' && Boolean(focusedItemKeyRef.current))
      || (typeof userScrollForOlderRef !== 'undefined' && userScrollForOlderRef.current && !nearBottomRef.current)
      || (typeof inlineEditorCountRef !== 'undefined' && inlineEditorCountRef.current > 0)
    ) {
      if (typeof anchoredTurnTopKeyRef !== 'undefined') {
        anchoredTurnTopKeyRef.current = null;
      }
      if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
        reopeningAnchorRef.current = null;
      }
      return 'follow-bottom';
    }
    const currentItems = typeof listDataRef !== 'undefined'
      ? listDataRef.current
      : (typeof listData !== 'undefined' ? listData : []);
    let lastUserIndex = -1;
    for (let i = currentItems.length - 1; i >= 0; i--) {
      const it = currentItems[i];
      if (it.type === 'silent_turns' || (it.type === 'message' && it.message?.role === 'user')) {
        lastUserIndex = i;
        break;
      }
    }
    const hasTerminalError = currentItems.slice(Math.max(0, lastUserIndex)).some(
      (it) => it.type === 'message' && it.message?.role === 'error',
    );
    const hasPendingQueueInteraction = typeof hasPendingInteractionRef !== 'undefined' && hasPendingInteractionRef.current;
    if (hasTerminalError || hasPendingQueueInteraction) {
      if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
        reopeningAnchorRef.current = null;
      }
      if (typeof anchoredTurnTopKeyRef !== 'undefined' && anchoredTurnTopKeyRef.current !== null) {
        anchoredTurnTopKeyRef.current = null;
        if (
          (typeof focusedItemKeyRef === 'undefined' || !focusedItemKeyRef.current)
          && (typeof userScrollForOlderRef === 'undefined' || !userScrollForOlderRef.current || nearBottomRef.current)
          && (typeof isDraggingRef === 'undefined' || !isDraggingRef.current)
          && (typeof inlineEditorCountRef === 'undefined' || inlineEditorCountRef.current === 0)
        ) {
          nearBottomRef.current = true;
          setIsAwayFromBottom(false);
        }
      }
      return 'follow-bottom';
    }
    if (!nearBottomRef.current && (typeof anchoredTurnTopKeyRef === 'undefined' || !anchoredTurnTopKeyRef.current)) return 'follow-bottom';
    const reply = findMobileLatestTurnReply(currentItems);
    if (!reply) {
      if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
        reopeningAnchorRef.current = null;
      }
      if (typeof anchoredTurnTopKeyRef !== 'undefined' && anchoredTurnTopKeyRef.current !== null) {
        anchoredTurnTopKeyRef.current = null;
        if (
          (typeof focusedItemKeyRef === 'undefined' || !focusedItemKeyRef.current)
          && (typeof userScrollForOlderRef === 'undefined' || !userScrollForOlderRef.current || nearBottomRef.current)
          && (typeof isDraggingRef === 'undefined' || !isDraggingRef.current)
          && (typeof inlineEditorCountRef === 'undefined' || inlineEditorCountRef.current === 0)
        ) {
          nearBottomRef.current = true;
          setIsAwayFromBottom(false);
        }
      }
      return 'follow-bottom';
    }

    if (typeof anchoredTurnTopKeyRef !== 'undefined' && anchoredTurnTopKeyRef.current !== null && anchoredTurnTopKeyRef.current !== reply.key) {
      anchoredTurnTopKeyRef.current = null;
      if (
        (typeof focusedItemKeyRef === 'undefined' || !focusedItemKeyRef.current)
        && (typeof userScrollForOlderRef === 'undefined' || !userScrollForOlderRef.current || nearBottomRef.current)
        && (typeof isDraggingRef === 'undefined' || !isDraggingRef.current)
        && (typeof inlineEditorCountRef === 'undefined' || inlineEditorCountRef.current === 0)
      ) {
        nearBottomRef.current = true;
      }
    }

    if (shouldResetTurnTopOverride(explicitBottomOverrideKeyRef.current, reply.key)) {
      explicitBottomOverrideKeyRef.current = null;
    }

    const listState = typeof listRef !== 'undefined' ? listRef.current?.getState?.() : undefined;
    const effectiveContentHeight = Math.max(
      contentHeight,
      typeof listState?.contentLength === 'number' && Number.isFinite(listState.contentLength)
        ? listState.contentLength
        : 0,
    );
    if (!replyBaselineContentHeightRef.current || replyBaselineContentHeightRef.current.key !== reply.key) {
      replyBaselineContentHeightRef.current = { key: reply.key, height: effectiveContentHeight };
    }
    const replyGrowthDeltaPx = Math.max(0, effectiveContentHeight - replyBaselineContentHeightRef.current.height);
    const topOverlayInset = typeof topOverlayHeightRef !== 'undefined' && typeof topOverlayHeightRef.current === 'number' && Number.isFinite(topOverlayHeightRef.current)
      ? Math.max(0, topOverlayHeightRef.current)
      : (typeof topOverlayHeight === 'number' && Number.isFinite(topOverlayHeight) ? Math.max(0, topOverlayHeight) : 0);
    const listBottomPaddingValue =
      typeof listBottomPaddingRef !== 'undefined' && typeof listBottomPaddingRef.current === 'number' && Number.isFinite(listBottomPaddingRef.current)
        ? Math.max(0, listBottomPaddingRef.current)
        : 0;
    const rawBottomOverlayValue =
      typeof bottomOverlayHeightRef !== 'undefined' && typeof bottomOverlayHeightRef.current === 'number' && Number.isFinite(bottomOverlayHeightRef.current)
        ? Math.max(0, bottomOverlayHeightRef.current)
        : (typeof bottomOverlayHeight === 'number' && Number.isFinite(bottomOverlayHeight) ? Math.max(0, bottomOverlayHeight) : 0);
    const bottomOverlayInset = Math.max(listBottomPaddingValue, rawBottomOverlayValue);
    const keyboardCover = typeof keyboardCoverRef !== 'undefined' ? keyboardCoverRef.current : 0;
    const viewportHeight = scrollMetricsRef.current.viewportHeight + keyboardCover;
    const unobscuredViewportHeight = Math.max(
      0,
      viewportHeight - topOverlayInset - bottomOverlayInset,
    );
    const readBlockExpanded =
      typeof expandedBlockMemory !== 'undefined'
      && 'isFoldableBlockExpanded' in expandedBlockMemory
      && typeof expandedBlockMemory.isFoldableBlockExpanded === 'function'
        ? expandedBlockMemory.isFoldableBlockExpanded
        : undefined;
    const questionLead = findMobileTurnQuestionLead(currentItems, reply.index, {
      isBlockExpanded: readBlockExpanded,
      knownSizes: listState?.sizes instanceof Map ? listState.sizes : undefined,
      getMeasuredPositionAtIndex:
        listState && typeof listState.positionAtIndex === 'function'
          ? (idx) => listState.positionAtIndex(idx)
          : undefined,
    });
    const currentAnchoredTargetIndex =
      anchoredTurnTopKeyRef.current === reply.key && typeof anchoredTurnTopTargetIndexRef !== 'undefined'
        ? anchoredTurnTopTargetIndexRef.current
        : null;
    const questionFits = (readableViewportHeightPx: number, minVisibleReplyOpeningPx?: number) => questionLead !== null
      && shouldAnchorTurnToQuestion({
        leadHeightPx: questionLead.leadHeightPx, readableViewportHeightPx, minVisibleReplyOpeningPx,
      });
    const questionFitsScreen = questionFits(unobscuredViewportHeight);
    const useQuestionAnchor =
      questionLead !== null
      && (questionFits(unobscuredViewportHeight - keyboardCover)
        || (questionFitsScreen && currentAnchoredTargetIndex === questionLead.questionIndex
          && questionFits(unobscuredViewportHeight - keyboardCover, lineHeight.bodyLarge)));
    const targetAnchorIndex = useQuestionAnchor ? questionLead.questionIndex : reply.index;
    const anchorLeadHeightPx = questionLead !== null && questionFitsScreen ? questionLead.leadHeightPx : 0;
    const measuredReplyHeightPx = measureMobileTurnReplySpanHeightPx(currentItems, reply.index, listState);
    const isOverflowingViewport = doesMobileReplyOverflowViewport({
      textLength: reply.textLength,
      lineCount: reply.lineCount,
      imageCount: reply.imageCount,
      viewportHeight,
      contentHeight: effectiveContentHeight,
      replyGrowthDeltaPx,
      topInsetPx: topOverlayInset,
      bottomInsetPx: bottomOverlayInset,
      measuredReplyHeightPx,
      leadHeightPx: anchorLeadHeightPx,
    });
    const decision = evaluateMobileTurnTopAnchor({
      replyKey: reply.key,
      replyIndex: reply.index,
      anchorIndex: targetAnchorIndex,
      anchoredTargetIndex: currentAnchoredTargetIndex,
      contentHeight: effectiveContentHeight,
      viewportHeight,
      anchoredReplyKey: anchoredTurnTopKeyRef.current,
      explicitBottomOverrideKey: explicitBottomOverrideKeyRef.current,
      isOverflowingViewport,
    });

    if (decision.action === 'anchor-reply-top') {
      anchoredTurnTopKeyRef.current = decision.nextAnchoredReplyKey;
      if (typeof anchoredTurnTopTargetIndexRef !== 'undefined') {
        anchoredTurnTopTargetIndexRef.current = decision.targetIndex;
      }
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
      tailFollowerRef.current?.reset();
      if (chatKeyboard) chatKeyboard.questionStopTime.value = Date.now();
      if (decision.targetIndex !== null) {
        const desiredViewportOffset = topOverlayInset + DEFAULT_TURN_TOP_PADDING_PX;
        const targetItem = currentItems[decision.targetIndex];
        if (targetItem && typeof reopeningAnchorRef !== 'undefined') {
          const identityKey = typeof mobileMessageHistoryAnchorIdentity === 'function'
            ? mobileMessageHistoryAnchorIdentity(targetItem)
            : undefined;
          reopeningAnchorRef.current = {
            anchor: {
              key: targetItem.key,
              ...(identityKey && identityKey !== targetItem.key ? { identityKey } : {}),
              viewportOffset: desiredViewportOffset,
            },
            expires: Date.now() + MOBILE_TURN_TOP_ANCHOR_MAX_MS,
            corrections: 0,
            source: 'turn-top',
          };
        }
        const pending = reopeningAnchorRef.current;
        const positioned = scrollToIndexProgrammatically(decision.targetIndex, 0, desiredViewportOffset);
        reconcileReopeningAnchor();
        if (pending?.source === 'turn-top' && positioned) {
          void positioned.then(() => {
            if (reopeningAnchorRef.current !== pending || pending.corrections !== 0
              || pending.nativeMissedFrames !== undefined || !historyPositioningRef.current || Date.now() > pending.expires) return;
            pending.nativeMissedFrames = 0;
            reconcileReopeningAnchor();
          }, () => {});
        }
      }
      return 'anchor-reply-top';
    }
    if (decision.action === 'hold-reply-top') {
      const measuredTurnFits = measuredReplyHeightPx !== null
        && measuredReplyHeightPx + anchorLeadHeightPx + DEFAULT_TURN_TOP_PADDING_PX <= unobscuredViewportHeight;
      if (!measuredTurnFits || readingOlderRef.current || processViewport.inspecting.current
        || disclosureResizePendingRef.current.size > 0) return 'hold-reply-top';
    }
    if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
      reopeningAnchorRef.current = null;
    }
    if (typeof anchoredTurnTopKeyRef !== 'undefined' && anchoredTurnTopKeyRef.current !== null) {
      anchoredTurnTopKeyRef.current = null;
      if (typeof anchoredTurnTopTargetIndexRef !== 'undefined') {
        anchoredTurnTopTargetIndexRef.current = null;
      }
      if (
        (typeof focusedItemKeyRef === 'undefined' || !focusedItemKeyRef.current)
        && (typeof userScrollForOlderRef === 'undefined' || !userScrollForOlderRef.current || nearBottomRef.current)
        && (typeof isDraggingRef === 'undefined' || !isDraggingRef.current)
        && (typeof inlineEditorCountRef === 'undefined' || inlineEditorCountRef.current === 0)
      ) {
        nearBottomRef.current = true;
        setIsAwayFromBottom(false);
      }
    }
    return 'follow-bottom';
  };
  const checkTurnTopAnchorRef = useRef(checkTurnTopAnchor);
  checkTurnTopAnchorRef.current = checkTurnTopAnchor;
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
      if (focusedItemKeyRef.current && lastAppliedFocusKeyRef.current !== focusRunKey) return;
      const currentReply = findMobileLatestTurnReply(listData);
      if (currentReply && currentReply.index > index) {
        if (explicitBottomOverrideKeyRef.current !== currentReply.key) {
          explicitBottomOverrideKeyRef.current = null;
        }
        if (anchoredTurnTopKeyRef.current === currentReply.key) return;
        const turnAnchorDecision = checkTurnTopAnchorRef.current(scrollMetricsRef.current.contentHeight);
        if (turnAnchorDecision === 'anchor-reply-top' || turnAnchorDecision === 'hold-reply-top') return;
        scrollToBottom();
        return;
      }
      explicitBottomOverrideKeyRef.current = null;
      anchoredTurnTopKeyRef.current = null;
      if (typeof anchoredTurnTopTargetIndexRef !== 'undefined') {
        anchoredTurnTopTargetIndexRef.current = null;
      }
      if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
        reopeningAnchorRef.current = null;
      }
      replyBaselineContentHeightRef.current = null;
      scrollToBottom();
      return;
    }
  }, [focusRunKey, historyActive, listData, scrollToBottom]);

  const handleFollowLatestRequest = useCallback((requestKey: unknown) => {
    if (requestKey === null || requestKey === undefined) return;
    const currentItems = listDataRef.current;
    const currentReply = findMobileLatestTurnReply(currentItems);
    const parsedRequest = parseMobileFollowLatestRequest(requestKey);
    if (parsedRequest.isSend && currentReply) {
      const now = Date.now();
      const replyBelongsToSend = isMobileReplyForSendRequest(currentItems, currentReply.index, {
        sendItemKey: parsedRequest.sendItemKey,
        isFreshLocalSendKey: typeof localSendStartedAt === 'function'
          ? (key) => {
              const sentAt = localSendStartedAt(key);
              return sentAt !== null && now - sentAt < LOCAL_SEND_FRESH_MS;
            }
          : undefined,
      });
      if (replyBelongsToSend) {
        if (anchoredTurnTopKeyRef.current === currentReply.key) {
          return;
        }
        if (typeof checkTurnTopAnchorRef !== 'undefined' && typeof checkTurnTopAnchorRef.current === 'function') {
          const turnAnchorDecision = checkTurnTopAnchorRef.current(scrollMetricsRef.current.contentHeight);
          if (turnAnchorDecision === 'anchor-reply-top' || turnAnchorDecision === 'hold-reply-top') {
            return;
          }
        }
        scrollToBottom();
        return;
      }
    }
    explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
    anchoredTurnTopKeyRef.current = null;
    if (typeof anchoredTurnTopTargetIndexRef !== 'undefined') {
      anchoredTurnTopTargetIndexRef.current = null;
    }
    if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'turn-top') {
      reopeningAnchorRef.current = null;
    }
    replyBaselineContentHeightRef.current = null;
    scrollToBottom();
  }, [scrollToBottom]);

  const followRequestWasActiveRef = useRef(historyActive);
  useEffect(() => {
    const wasActive = followRequestWasActiveRef.current;
    followRequestWasActiveRef.current = historyActive;
    if (!historyActive || !wasActive) {
      previousFollowLatestRequestKeyRef.current = followLatestRequestKey;
      return;
    }
    if (previousFollowLatestRequestKeyRef.current === followLatestRequestKey) return;
    previousFollowLatestRequestKeyRef.current = followLatestRequestKey;
    handleFollowLatestRequest(followLatestRequestKey);
  }, [historyActive, followLatestRequestKey, handleFollowLatestRequest]);

  const beginLoadEarlier = () => {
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
    if (userScrollForOlderRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    const markRequestSettled = () => {
      const transaction = historyPrependTransactionRef.current;
      if (!transaction || transaction.generation !== generation) return;
      transaction.promiseSettled = true;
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
  };

  const flushQueuedLoadEarlier = () => {
    if (!historyActiveRef.current || !historyPositioningRef.current || !queuedLoadEarlierRef.current) return;
    queuedLoadEarlierRef.current = false;
    beginLoadEarlier();
  };

  const scheduleQueuedLoadEarlierFlush = () => {
    if (queuedLoadEarlierFlushFrameRef.current !== null) return;
    queuedLoadEarlierFlushFrameRef.current = requestAnimationFrame(() => {
      queuedLoadEarlierFlushFrameRef.current = null;
      flushQueuedLoadEarlier();
    });
  };

  const requestLoadEarlier = () => {
    if (!onLoadEarlier || readingOlderRef.current || queuedLoadEarlierRef.current) return;
    queuedLoadEarlierRef.current = true;
    readingOlderRef.current = true;
    if (userScrollForOlderRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    scheduleQueuedLoadEarlierFlush();
  };

  const previousDetachedViewportRef = useRef(detachedViewport);
  useLayoutEffect(() => {
    if (previousDetachedViewportRef.current === detachedViewport) return;
    previousDetachedViewportRef.current = detachedViewport;
    userScrollForOlderRef.current = false;
    lastAutoLoadEarlierKeyRef.current = null;
    cancelHistoryPrependTransaction();
  }, [cancelHistoryPrependTransaction, detachedViewport]);

  const attemptAutoLoadEarlier = (nativeMetrics?: MessageScrollMetrics) => {
    if (!historyActiveRef.current || !onLoadEarlier) return;
    if (openedRowHoldsHistoryRef.current) return;
    if (readingOlderRef.current || queuedLoadEarlierRef.current) return;
    if (typeof reopeningAnchorRef !== 'undefined' && reopeningAnchorRef.current?.source === 'focus') return;
    if (
      typeof programmaticScrollInFlightRef !== 'undefined'
      && programmaticScrollInFlightRef.current
      && typeof focusedItemKeyRef !== 'undefined'
      && focusedItemKeyRef.current
    ) return;
    const userScrolledForOlder = userScrollForOlderRef.current;
    const initialAutoFillAllowed = listRevealed
      && !detachedReading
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
  };
  attemptAutoLoadEarlierRef.current = attemptAutoLoadEarlier;

  const repinAfterViewportExpand = useCallback(() => {
    const previousViewportHeight = pendingViewportExpandPreviousHeightRef.current;
    pendingViewportExpandPreviousHeightRef.current = 0;
    if (!previousViewportHeight || !historyActiveRef.current || nearBottomRef.current
      || readingOlderRef.current
      || focusedItemKeyRef.current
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
    if (!nearBottomRef.current && previous.contentHeight > 0 && previous.viewportHeight > 0
      && scrollMetricsRef.current.contentHeight > 0
      && isNearMessageListBottom(previous, DEFAULT_NEAR_BOTTOM_THRESHOLD)
        !== isNearMessageListBottom(scrollMetricsRef.current, DEFAULT_NEAR_BOTTOM_THRESHOLD)) {
      saveCurrentReadingPosition();
    }
  }, [saveCurrentReadingPosition]);

  const takeOverEntryPosition = useCallback(() => {
    if (entryBookmarkRef.current === WAITING_FOR_ENTRY_BOOKMARK && !readingPosition?.isHydrating()) {
      readingPosition?.write({ anchor: null, atEnd: true });
    }
    entryBookmarkRef.current = null;
    companionEntryReleasedRef.current = true;
    reopeningAnchorRef.current = null;
  }, [readingPosition]);

  const reconcileDisclosureViewportShrink = useCallback((previous: MessageScrollMetrics, next: MessageScrollMetrics) => {
    const baseline = disclosureViewportRef.current ?? previous;
    const metrics = normalizeMessageScrollMetrics(next);
    if (disclosureResizePendingRef.current.size === 0 || !nearBottomRef.current
      || inlineEditorCountRef.current > 0 || focusedItemKeyRef.current || readingOlderRef.current
      || !Number.isFinite(metrics.viewportHeight) || metrics.viewportHeight <= 0) {
      disclosureViewportRef.current = null;
      return;
    }
    if ((metrics.contentHeight > baseline.contentHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE
      && metrics.contentHeight > baseline.viewportHeight)
      || isUserControllingScroll()) {
      disclosureViewportRef.current = metrics.contentHeight <= metrics.viewportHeight ? metrics : baseline;
      return;
    }
    if (!disclosureViewportRef.current && baseline.viewportHeight <= metrics.viewportHeight
      && metrics.contentHeight > metrics.viewportHeight) return;
    disclosureViewportRef.current = metrics;
    if (baseline.viewportHeight <= metrics.viewportHeight || metrics.contentHeight <= metrics.viewportHeight) return;
    const endOffset = mobileMessageListEndOffset(metrics);
    if (Math.abs(metrics.offsetY - endOffset) > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      scrollToOffsetProgrammatically(endOffset, false);
    }
  }, [isUserControllingScroll, normalizeMessageScrollMetrics, scrollToOffsetProgrammatically]);

  const handleScroll = (
    event: NativeSyntheticEvent<NativeScrollEvent>,
    isFinalDragSample = false,
    isCurrentPosition = true,
  ) => {
    messageListVisibility.viewportChanged();
    richContent?.onScroll();
    if (!historyPositioningRef.current) {
      if (foldedAwayRef.current && nearBottomRef.current) {
        scrollMetricsRef.current = {
          contentHeight: event.nativeEvent.contentSize.height,
          offsetY: event.nativeEvent.contentOffset.y,
          viewportHeight: event.nativeEvent.layoutMeasurement.height,
        };
        runStickToLatestVerify();
      }
      return;
    }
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
    const pendingViewportHeight = pendingViewportExpandPreviousHeightRef.current;
    if (isDragSample) {
      disclosureFollowSuspendedRef.current = false;
      disclosureViewportRef.current = null;
    }
    if (!isDragSample) pendingViewportExpandPreviousHeightRef.current = 0;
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
    loadNewerNearEnd();
    let arrived = false;
    const reopening = reopeningAnchorRef.current;
    if (reopening) {
      const state = listRef.current?.getState();
      const resolvedTarget = state ? resolveMobileMessageHistoryAnchorOffset(reopening.anchor,
        state, getCurrentHistoryTopOffsetAdjustment()) : null;
      const target = resolvedTarget !== null && state
        && typeof state.contentLength === 'number' && Number.isFinite(state.contentLength) && state.contentLength > 0
        ? Math.min(resolvedTarget, Math.max(0, state.contentLength - state.scrollLength))
        : resolvedTarget;
      if (target !== null && Math.abs(metrics.offsetY - target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE) {
        if (reopening.source !== 'focus') {
          reopeningAnchorRef.current = null;
        }
        revealPositionedHistory();
        arrived = true;
      } else if (
        (reopening.source === 'focus' || reopening.source === 'turn-top')
        && target !== null
        && !isDragSample
        && !isMomentumScrollingRef.current
        && historyTouchStartYRef.current === null
        && !programmaticAnimatedScrollInFlightRef.current
      ) {
        if (reopening.source === 'turn-top') reopening.nativeMissedFrames = 0;
        reconcileReopeningAnchor();
      }
    }
    if (!historyActiveRef.current) return;
    if (arrived) releaseYieldingHome();
    if (!isDragSample) reconcileDisclosureViewportShrink(previous, metrics);
    if (entryBookmarkRef.current && !readingOlderRef.current && !programmaticScrollInFlightRef.current
      && Date.now() >= mvcpSettleAtRef.current
      && metrics.viewportHeight > 0 && metrics.viewportHeight === previousViewportHeight
      && metrics.contentHeight === previous.contentHeight
      && Math.min(metrics.offsetY, previousOffsetY) >= 0
      && Math.max(metrics.offsetY, previousOffsetY) <= metrics.contentHeight - metrics.viewportHeight
      && Math.abs(metrics.offsetY - previousOffsetY) > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      if (isCurrentPosition) takeOverEntryPosition();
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
        if (metrics.viewportHeight > 0 && metrics.contentHeight >= metrics.viewportHeight
          && !programmaticScrollInFlightRef.current
          && (readingPositionActiveRef.current?.() ?? true)) {
          const anchor = captureCurrentHistoryAnchor(true);
          const tail = readingTailRef.current;
          if (anchor && isCurrentPosition) readingPosition?.write({ anchor, atEnd: false, ...(tail ? { readingTail: tail } : {}) });
        }
      }
      if (isCurrentPosition) attemptAutoLoadEarlier(metrics);
      if (shareSelectionActiveRef.current) scheduleStickyShareCheck();
      return;
    }
    const wasNearBottom = nearBottomRef.current;
    const scrollDelta = metrics.offsetY - previousOffsetY;
    const effectiveContentHeight = normalizeMessageScrollMetrics(metrics).contentHeight;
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
      const confirmsLayout = pendingViewportHeight > 0
        && Math.abs(metrics.viewportHeight - previousViewportHeight) <= MOBILE_ANCHOR_VERIFY_TOLERANCE;
      const viewportBeforeExpansion = confirmsLayout ? pendingViewportHeight : previousViewportHeight;
      const atExpandedEnd = !nearBottomRef.current
        && !focusedItemKeyRef.current
        && !isDragSample
        && !isMomentumScrollingRef.current
        && historyTouchStartYRef.current === null
        && !programmaticScrollInFlightRef.current
        && !processViewport.inspecting.current
        && inlineEditorCountRef.current === 0
        && shouldRepinMobileFollowOnViewportExpand({
          previousViewportHeight: viewportBeforeExpansion,
          nextViewportHeight: metrics.viewportHeight,
          contentHeight: metrics.contentHeight,
          offsetY: metrics.offsetY,
        });
      const repinnedByViewportExpand = atExpandedEnd
        && (!userScrollForOlderRef.current
          || effectiveContentHeight - metrics.viewportHeight - metrics.offsetY <= MOBILE_FOLLOW_REPIN_END_TOLERANCE);
      if (atExpandedEnd && !repinnedByViewportExpand) {
        pendingViewportExpandPreviousHeightRef.current = viewportBeforeExpansion;
      }
      const preserveReopeningAnchor = Boolean(reopening)
        && !isDragSample
        && !isMomentumScrollingRef.current
        && historyTouchStartYRef.current === null;
      const preserveHistoryBrowseIntent = !repinnedByViewportExpand && shouldPreserveMobileHistoryBrowseIntent({
        historyBrowseIntent: (userScrollForOlderRef.current || processViewport.inspecting.current) && !nearBottomRef.current,
        userControllingScroll: isDragSample
          || isMomentumScrollingRef.current
          || historyTouchStartYRef.current !== null,
      });
      const preserveFollowIntent = nearBottomRef.current && !isMomentumScrollingRef.current;
      const nearBottom = detachedReadingRef.current || preserveReopeningAnchor || preserveHistoryBrowseIntent || processViewport.inspecting.current || inlineEditorCountRef.current > 0
        ? false
        : repinnedByViewportExpand || resumedProcessFollow || preserveFollowIntent || resolveMobileNearBottomOnScroll({
          wasNearBottom: nearBottomRef.current,
          metrics,
          programmaticScrollInFlight: programmaticScrollInFlightRef.current,
          scrollDelta,
          bottomOverlayHeight,
        });
      nearBottomRef.current = nearBottom;
      if (!wasNearBottom && nearBottom && (scrollDelta > 0 || repinnedByViewportExpand)) {
        userScrollForOlderRef.current = false;
        if (scrollDelta > 0 && !repinnedByViewportExpand) {
          focusedItemKeyRef.current = null;
          if (typeof explicitBottomOverrideKeyRef !== 'undefined' && typeof anchoredTurnTopKeyRef !== 'undefined') {
            const currentItems = typeof listDataRef !== 'undefined'
              ? listDataRef.current
              : (typeof listData !== 'undefined' ? listData : []);
            const currentReply = findMobileLatestTurnReply(currentItems);
            explicitBottomOverrideKeyRef.current = currentReply?.key ?? null;
            anchoredTurnTopKeyRef.current = null;
          }
        } else if (typeof anchoredTurnTopKeyRef !== 'undefined') {
          anchoredTurnTopKeyRef.current = null;
        }
      }
      setIsAwayFromBottom(!nearBottom);
      if (nearBottom) setHasNewMessages(false);
    }
    if (nearBottomRef.current && !isDragSample && !isUserControllingScroll()
      && effectiveContentHeight > 0 && metrics.viewportHeight > 0
      && effectiveContentHeight - metrics.viewportHeight - metrics.offsetY > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      runStickToLatestVerify();
    }
    acknowledgeCompanionReadRef.current();
    if (isCurrentPosition) attemptAutoLoadEarlier(metrics);
    if (shareSelectionActiveRef.current) scheduleStickyShareCheck();
    if (isCurrentPosition) saveCurrentReadingPosition();
  };

  const handleListScroll = usePositionBoundHandler(readingPosition, (
    event: NativeSyntheticEvent<NativeScrollEvent>,
    isCurrentPosition,
  ) => {
    scrollMotion.note(event.nativeEvent.contentOffset.y,
      programmaticScrollInFlightRef.current && reopeningAnchorRef.current !== null);
    handleScroll(event, false, isCurrentPosition);
  });

  const handleHistoryTouchStart = useCallback((event: GestureResponderEvent) => {
    if (!historyPositioningRef.current) return;
    takeOverEntryPosition();
    isMomentumScrollingRef.current = false;
    historyTouchStartYRef.current = event.nativeEvent.pageY;
    historyTouchTriggeredRef.current = false;
    clearProgrammaticScroll();
    handoffHistoryPrependToUser(false);
  }, [clearProgrammaticScroll, handoffHistoryPrependToUser, takeOverEntryPosition]);

  const maybeTriggerHistoryTouch = (pageY: number) => {
    const startY = historyTouchStartYRef.current;
    if (
      startY === null
      || historyTouchTriggeredRef.current
      || pageY - startY < MOBILE_FOLLOW_UNPIN_DRAG_DEAD_ZONE
    ) return;
    historyTouchTriggeredRef.current = true;
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    userScrollForOlderRef.current = true;
    openedRowHoldsHistoryRef.current = false;
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    lastAutoLoadEarlierKeyRef.current = null;
    handoffHistoryPrependToUser();
    attemptAutoLoadEarlier(scrollMetricsRef.current);
  };

  const handleHistoryTouchMove = useStableCallback((event: GestureResponderEvent) => {
    maybeTriggerHistoryTouch(event.nativeEvent.pageY);
  });

  const handleHistoryTouchEnd = useStableCallback((event: GestureResponderEvent) => {
    maybeTriggerHistoryTouch(event.nativeEvent.pageY);
    historyTouchStartYRef.current = null;
    historyTouchTriggeredRef.current = false;
    reconcileDisclosureViewportShrink(scrollMetricsRef.current, scrollMetricsRef.current);
    scheduleHistoryPrependUserHandoffSettle();
    scheduleAndroidHistoryPrependCommitCheck();
    scheduleQueuedLoadEarlierFlush();
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    runStickToLatestVerify();
  });

  const handleHistoryTouchCancel = useStableCallback(() => {
    isDraggingRef.current = false;
    historyTouchStartYRef.current = null;
    historyTouchTriggeredRef.current = false;
    reconcileDisclosureViewportShrink(scrollMetricsRef.current, scrollMetricsRef.current);
    scheduleHistoryPrependUserHandoffSettle();
    scheduleAndroidHistoryPrependCommitCheck();
    scheduleQueuedLoadEarlierFlush();
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    runStickToLatestVerify();
  });

  const onUserScrollBeginRef = useRef(onUserScrollBegin);
  onUserScrollBeginRef.current = onUserScrollBegin;

  const handleScrollBeginDrag = usePositionBoundHandler(readingPosition, (
    event: NativeSyntheticEvent<NativeScrollEvent>,
    isCurrentPosition,
  ) => {
    onUserScrollBeginRef.current?.();
    if (!historyPositioningRef.current) return;
    disclosureResizePendingRef.current.clear();
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    if (isCurrentPosition) takeOverEntryPosition();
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
    openedRowHoldsHistoryRef.current = false;
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    lastAutoLoadEarlierKeyRef.current = null;
    lastLoadNewerKeyRef.current = null;
    if (isCurrentPosition) attemptAutoLoadEarlier(nativeMetrics);
    handoffHistoryPrependToUser();
  });

  const handleScrollEndDrag = usePositionBoundHandler(readingPosition, (
    event: NativeSyntheticEvent<NativeScrollEvent>,
    isCurrentPosition,
  ) => {
    handleScroll(event, true, isCurrentPosition);
    isDraggingRef.current = false;
    dragStartOffsetYRef.current = null;
    if (nearBottomRef.current) {
      userScrollForOlderRef.current = false;
    }
    repinAfterViewportExpand();
    scheduleHistoryPrependUserHandoffSettle();
    scheduleAndroidHistoryPrependCommitCheck();
    scheduleQueuedLoadEarlierFlush();
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    runStickToLatestVerify();
  });

  const handleMomentumScrollBegin = useCallback(() => {
    if (!historyPositioningRef.current) return;
    isMomentumScrollingRef.current = true;
    handoffHistoryPrependToUser();
  }, [handoffHistoryPrependToUser]);

  const handleMomentumScrollEnd = usePositionBoundHandler(readingPosition, (
    event: NativeSyntheticEvent<NativeScrollEvent> | undefined,
    isCurrentPosition,
  ) => {
    if (event) handleScroll(event, false, isCurrentPosition);
    isMomentumScrollingRef.current = false;
    scheduleHistoryPrependUserHandoffSettle();
    scheduleAndroidHistoryPrependCommitCheck();
    scheduleQueuedLoadEarlierFlush();
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    runStickToLatestVerify();
  });

  useEffect(() => {
    if (!historyPositioning) {
      tailFollowerRef.current?.reset();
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
    if (reopeningAnchorRef.current?.source === undefined) reconcileReopeningAnchor();
    const transaction = historyPrependTransactionRef.current;
    if (transaction?.userHandoffPending) scheduleHistoryPrependUserHandoffSettle();
    else if (transaction?.pageCommitted && !transaction.anchorStable
      && historyAnchorVerifyFrameRef.current === null) {
      transaction.verifyDeadlineAt = 0;
      scheduleHistoryAnchorRestore(transaction.generation);
    }
    if (queuedLoadEarlierRef.current) scheduleQueuedLoadEarlierFlush();
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        return;
      }
    }
    getTailFollower().reconcile();
  }, [historyPositioning, getTailFollower, clearProgrammaticScroll, reconcileReopeningAnchor,
    scheduleHistoryPrependUserHandoffSettle, scheduleHistoryAnchorRestore, historyProgressKey, onLoadEarlier]);

  const handleStartReached = useStableCallback(() => {
    attemptAutoLoadEarlier();
  });

  useEffect(() => {
    attemptAutoLoadEarlier();
  }, [detachedReading, historyProgressKey, loadEarlierAction.disabled, loadEarlierAction.visible, listRevealed,
    onLoadEarlier, loadEarlierEvaluationVersion]);

  const handleListLayout = useCallback((event: LayoutChangeEvent) => {
    messageListVisibility.viewportChanged();
    const viewportHeight = event.nativeEvent.layout.height;
    if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return;
    const previous = scrollMetricsRef.current;
    scrollMetricsRef.current = { ...previous, viewportHeight };
    reconcileDisclosureViewportShrink(previous, scrollMetricsRef.current);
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
      && !focusedItemKeyRef.current
      && !isUserControllingScroll()
      && !programmaticScrollInFlightRef.current
      && !processViewport.inspecting.current
      && inlineEditorCountRef.current === 0
    ) {
      const mayReachEnd = shouldRepinMobileFollowOnViewportExpand({
        previousViewportHeight: previous.viewportHeight,
        nextViewportHeight: viewportHeight,
        contentHeight: previous.contentHeight,
        offsetY: previous.offsetY,
      });
      if (userScrollForOlderRef.current) {
        if (mayReachEnd) pendingViewportExpandPreviousHeightRef.current = previous.viewportHeight;
        else if (viewportHeight < previous.viewportHeight) pendingViewportExpandPreviousHeightRef.current = 0;
      } else if (mayReachEnd) {
        nearBottomRef.current = true;
        if (typeof anchoredTurnTopKeyRef !== 'undefined') {
          anchoredTurnTopKeyRef.current = null;
        }
        setIsAwayFromBottom(false);
        setHasNewMessages(false);
      }
    }
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
    if (typeof anchorChecker === 'function') {
      const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
      if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
        acknowledgeCompanionReadRef.current();
        markMobileMvcpSettle();
        noteAndroidNativeMvcpActivity();
        return;
      }
    }
    markMobileMvcpSettle();
    noteAndroidNativeMvcpActivity();
    if (nearBottomRef.current) runStickToLatestVerify();
    else refreshReadingPositionAfterResize(previous);
    acknowledgeCompanionReadRef.current();
  }, [
    isUserControllingScroll,
    messageListVisibility,
    markMobileMvcpSettle,
    noteAndroidNativeMvcpActivity,
    processViewport.inspecting,
    refreshReadingPositionAfterResize,
    runStickToLatestVerify,
    reconcileDisclosureViewportShrink,
    setHasNewMessages,
    setIsAwayFromBottom,
  ]);

  const handleMessageListLayout = useCallback((event: LayoutChangeEvent) => {
    keyboardCoverRef.current = chatKeyboard?.coveredHeight.current ?? 0;
    handleListLayout(event);
  }, [chatKeyboard, handleListLayout]);

  const { restore: restoreSidebarPosition, settle: settleSidebarPosition, registry: sidebarReplies } = useSidebarReadingPosition({
    paneEdge: detachedReading ? undefined : paneEdge,
    replyKey: assistantReplyKey,
    replyText: assistantReplyText,
    rowKey: item => item.key,
    viewportKey: historyViewportKey,
    width: viewportLayout.contentWidth,
    generation: programmaticScrollGenerationRef,
    read: () => {
      if (!historyActiveRef.current || !historyPositioningRef.current || !initialAnchorDoneRef.current
        || readingOlderRef.current
        || (focusedItemKeyRef.current && lastAppliedFocusKeyRef.current !== focusRunKey)
        || (reopeningAnchorRef.current && Date.now() <= reopeningAnchorRef.current.expires) || anchoredTurnTopKeyRef.current
        || processViewport.inspecting.current || isUserControllingScroll() || inlineEditorCountRef.current
        || readingPositionActiveRef.current?.() === false) return null;
      const state = listRef.current?.getState();
      return state && {
        hold: nearBottomRef.current ? 'end' : 'line',
        state, trailingGap: Platform.OS === 'android' ? spacing.lg : 0, top: getCurrentHistoryTopOffsetAdjustment(),
        topInset: topOverlayHeight ?? 0, bottomInset: bottomOverlayHeight ?? 0,
        shift: historyPrependNativeMvcpDisabledRef.current ? null
          : delta => listRef.current?.setVisibleContentAnchorOffset(offset => offset + delta),
      };
    },
    scroll: scrollToOffsetProgrammatically,
  });

  const handleItemSizeChanged = useCallback(({ itemKey, previous, size }: { itemKey: string; previous: number; size: number }) => {
    restoreSidebarPosition();
    noteAndroidNativeMvcpActivity();
    reconcileReopeningAnchor();
    const measured = normalizeMessageScrollMetrics(scrollMetricsRef.current);
    const fits = measured.contentHeight > 0 && measured.contentHeight <= measured.viewportHeight;
    for (const disclosure of disclosureResizePendingRef.current.values()) {
      if (disclosure.row === itemKey && disclosure.step !== 'closed' && size > previous) disclosure.step = fits ? 'open' : 'overflowing';
    }
    if (fits) resumeDisclosureFollow();
    if (followingDisclosureKeyRef.current !== itemKey) {
      if (
        !readingOlderRef.current
        && !processViewport.inspecting.current
        && disclosureResizePendingRef.current.size === 0
      ) {
        const anchorState = listRef.current?.getState?.();
        const latestHeight = Math.max(
          scrollMetricsRef.current.contentHeight,
          typeof anchorState?.contentLength === 'number' && Number.isFinite(anchorState.contentLength)
            ? anchorState.contentLength
            : 0,
        );
        const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
          ? checkTurnTopAnchorRef.current
          : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
        if (latestHeight > 0 && typeof anchorChecker === 'function') {
          const wasAnchored = anchoredTurnTopKeyRef.current !== null;
          const turnTopAction = anchorChecker(latestHeight);
          if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
            acknowledgeCompanionReadRef.current();
          } else if (wasAnchored && nearBottomRef.current) {
            runStickToLatestVerify();
          }
        }
      }
      return;
    }
    const state = listRef.current?.getState();
    if (!state || state.scrollLength <= 0 || state.contentLength <= 0) return;
    if (state.contentLength > state.scrollLength + 1) {
      if (nearBottomRef.current && !isDraggingRef.current) processViewport.inspect(0);
      return;
    }
    followingDisclosureKeyRef.current = null;
    if (processViewport.inspecting.current) {
      processViewport.resume();
      nearBottomRef.current = true;
      userScrollForOlderRef.current = false;
      setIsAwayFromBottom(false);
    }
  }, [
    normalizeMessageScrollMetrics,
    noteAndroidNativeMvcpActivity,
    processViewport.inspect,
    processViewport.inspecting,
    processViewport.resume,
    reconcileReopeningAnchor,
    resumeDisclosureFollow,
    restoreSidebarPosition,
    runStickToLatestVerify,
    setIsAwayFromBottom,
  ]);

  const handleListMetricsChange = useCallback((metrics: LegendListMetrics) => {
    listMetricsRef.current = metrics;
    reconcileReopeningAnchor();
    if (!readingOlderRef.current) return;
    const transaction = historyPrependTransactionRef.current;
    if (!transaction) return;
    if (
      transaction.pageCommitted
      && !transaction.anchorStable
      && historyPrependNativeMvcpDisabledRef.current
    ) {
      scheduleHistoryAnchorRestore(transaction.generation);
    }
  }, [reconcileReopeningAnchor, scheduleHistoryAnchorRestore]);

  const holdForOpenDisclosure = useCallback(() => {
    if (nearBottomRef.current) disclosureFollowSuspendedRef.current = true;
    nearBottomRef.current = false;
    userScrollForOlderRef.current = true;
    tailFollowerRef.current?.reset();
    clearProgrammaticScroll();
    setIsAwayFromBottom(true);
  }, [clearProgrammaticScroll, setIsAwayFromBottom]);

  const handleContentSize = useCallback((_width: number, height: number) => {
    messageListVisibility.viewportChanged();
    reconcileReopeningAnchor();
    markMobileMvcpSettle();
    noteAndroidNativeMvcpActivity();
    const previous = scrollMetricsRef.current;
    if (pendingViewportExpandPreviousHeightRef.current && !isDraggingRef.current
      && height - previous.viewportHeight - previous.offsetY > MOBILE_ANCHOR_VERIFY_TOLERANCE) {
      pendingViewportExpandPreviousHeightRef.current = 0;
    }
    scrollMetricsRef.current = { ...previous, contentHeight: height };
    loadNewerNearEnd();
    if (disclosureResizePendingRef.current.size > 0 || disclosureFollowSuspendedRef.current) {
      const disclosureMetrics = normalizeMessageScrollMetrics(scrollMetricsRef.current);
      const disclosureContentHeight = disclosureMetrics.contentHeight;
      if (nearBottomRef.current && disclosureContentHeight > 0 && disclosureContentHeight <= previous.viewportHeight) {
        disclosureViewportRef.current = disclosureMetrics;
      }
      const overtaken = nearBottomRef.current && disclosureContentHeight > previous.viewportHeight;
      const closedRows = disclosureContentHeight > previous.viewportHeight ? []
        : [...disclosureResizePendingRef.current.values()].flatMap(({ row, step }) => step === 'closed' ? row : []);
      for (const [key, disclosure] of disclosureResizePendingRef.current) {
        if (disclosure.step === 'closed' || disclosure.step === 'open' && overtaken) disclosureResizePendingRef.current.delete(key);
        else if (closedRows.includes(disclosure.row)) disclosure.step = 'open';
      }
      const expanding = disclosureResizePendingRef.current.size > 0;
      if (!expanding) disclosureViewportRef.current = null;
      if (!processViewport.inspecting.current && previous.viewportHeight > 0 && inlineEditorCountRef.current === 0
        && !focusedItemKeyRef.current && !readingOlderRef.current) {
        const collapsedAtEnd = !expanding
          && mobileMessageListEndOffset(disclosureMetrics) - disclosureMetrics.offsetY <= MOBILE_FOLLOW_REPIN_END_TOLERANCE;
        const resumed = (disclosureContentHeight <= previous.viewportHeight || collapsedAtEnd) && resumeDisclosureFollow();
        if (!resumed && expanding && disclosureContentHeight > previous.viewportHeight
          && (!disclosureViewportRef.current || !nearBottomRef.current
            || disclosureContentHeight > disclosureViewportRef.current.contentHeight + MOBILE_ANCHOR_VERIFY_TOLERANCE)) {
          holdForOpenDisclosure();
        }
      }
    }
    if (readingOlderRef.current) {
      const transaction = historyPrependTransactionRef.current;
      if (
        transaction
        && transaction.pageCommitted
        && !transaction.anchorStable
        && historyPrependNativeMvcpDisabledRef.current
      ) {
        scheduleHistoryAnchorRestore(transaction.generation);
      }
      return;
    }
    refreshReadingPositionAfterResize(previous);
    const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
      ? checkTurnTopAnchorRef.current
      : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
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
    holdForOpenDisclosure,
    messageListVisibility,
    reconcileReopeningAnchor,
    markMobileMvcpSettle,
    noteAndroidNativeMvcpActivity,
    resumeDisclosureFollow,
    processViewport.inspecting,
    normalizeMessageScrollMetrics,
    refreshReadingPositionAfterResize,
    scheduleHistoryAnchorRestore,
  ]);

  const seekReadingBookmark = useCallback((saved: MessageReadingPosition | undefined, tailFresh: boolean) => {
    if (!saved?.anchor || !shouldRestoreMobileReadingPosition(saved, readingTailRef.current, tailFresh)) return 'ineligible';
    const rows = listDataRef.current;
    for (const candidate of [saved.anchor, ...(saved.anchor.fallbacks ?? [])]) {
      const key = candidate.identityKey
        ? (mobileMessageHistoryRowKeyByIdentity(rows, candidate.identityKey) ?? candidate.key)
        : candidate.key;
      const index = rows.findIndex((item) => item.key === key);
      if (index < 0) continue;
      if (typeof anchoredTurnTopKeyRef !== 'undefined') {
        anchoredTurnTopKeyRef.current = null;
      }
      reopeningAnchorRef.current = { anchor: { ...candidate, key }, expires: Date.now() + 3000, corrections: 0 };
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
      markProgrammaticScroll(false);
      void listRef.current?.scrollToIndex({ animated: false, index, viewPosition: 0, viewOffset: candidate.viewportOffset });
      reconcileReopeningAnchor();
      return 'applied';
    }
    return 'waiting-for-row';
  }, [markProgrammaticScroll, reconcileReopeningAnchor]);

  const companionUnreadSettleFrameRef = useRef<number | null>(null);
  const cancelCompanionUnreadSettle = useCallback(() => {
    if (companionUnreadSettleFrameRef.current !== null) cancelAnimationFrame(companionUnreadSettleFrameRef.current);
    companionUnreadSettleFrameRef.current = null;
  }, []);
  const holdCompanionLatestReplyAtBottom = useCallback(() => {
    if (reopeningAnchorRef.current?.source === 'turn-top') reopeningAnchorRef.current = null;
    anchoredTurnTopKeyRef.current = null;
    anchoredTurnTopTargetIndexRef.current = null;
    explicitBottomOverrideKeyRef.current = findMobileLatestTurnReply(listDataRef.current)?.key ?? null;
  }, []);
  const settleCompanionUnreadAtEnd = useCallback((expires: number) => {
    companionUnreadSettleFrameRef.current = null;
    if (nearBottomRef.current || userScrollForOlderRef.current || isUserControllingScroll()) return;
    const state = listRef.current?.getState();
    const metrics = normalizeMessageScrollMetrics(scrollMetricsRef.current);
    const nativeEndOffset = mobileMessageListEndOffset(metrics);
    const atEnd = !!state && state.contentLength > 0
      && metrics.offsetY >= nativeEndOffset - MOBILE_ANCHOR_VERIFY_TOLERANCE;
    const anchor = reopeningAnchorRef.current;
    if (anchor && atEnd && anchor.source === undefined) {
      const index = state.data.findIndex((item) => item.key === anchor.anchor.key);
      const target = index >= 0 && Number.isFinite(state.sizeAtIndex(index))
        ? resolveMobileMessageHistoryAnchorOffset(anchor.anchor, state, getCurrentHistoryTopOffsetAdjustment())
        : null;
      if (target !== null && target >= nativeEndOffset - MOBILE_ANCHOR_VERIFY_TOLERANCE) reopeningAnchorRef.current = null;
    }
    const settled = reopeningAnchorRef.current === null;
    if (settled && atEnd) {
      nearBottomRef.current = true;
      setIsAwayFromBottom(false);
      holdCompanionLatestReplyAtBottom();
      acknowledgeCompanionReadRef.current();
      return;
    }
    if (settled || Date.now() > expires) return;
    companionUnreadSettleFrameRef.current = requestAnimationFrame(() => settleCompanionUnreadAtEnd(expires));
  }, [
    getCurrentHistoryTopOffsetAdjustment, holdCompanionLatestReplyAtBottom, isUserControllingScroll,
    normalizeMessageScrollMetrics, setIsAwayFromBottom,
  ]);
  useEffect(() => cancelCompanionUnreadSettle, [cancelCompanionUnreadSettle, historyViewportKey]);

  const seekCompanionFirstUnread = useCallback((): string | null => {
    const rows = listDataRef.current;
    const index = findFirstUnreadCompanionReplyIndex(rows, companionEntryRef.current?.readAt);
    if (index < 0) return null;
    const target = rows[index]!;
    const identityKey = mobileMessageHistoryAnchorIdentity(target);
    const viewportOffset = Math.max(0, topOverlayHeightRef.current ?? 0) + COMPANION_FIRST_UNREAD_CONTEXT_PX;
    cancelHistoryPrependTransaction();
    anchoredTurnTopKeyRef.current = null;
    anchoredTurnTopTargetIndexRef.current = null;
    explicitBottomOverrideKeyRef.current = null;
    const expires = Date.now() + 3000;
    reopeningAnchorRef.current = {
      anchor: { key: target.key, ...(identityKey && identityKey !== target.key ? { identityKey } : {}), viewportOffset },
      expires,
      corrections: 0,
    };
    nearBottomRef.current = false;
    userScrollForOlderRef.current = false;
    setIsAwayFromBottom(true);
    markProgrammaticScroll(false);
    void listRef.current?.scrollToIndex({ animated: false, index, viewPosition: 0, viewOffset: viewportOffset });
    reconcileReopeningAnchor();
    cancelCompanionUnreadSettle();
    companionUnreadSettleFrameRef.current = requestAnimationFrame(() => settleCompanionUnreadAtEnd(expires));
    return target.key;
  }, [
    cancelCompanionUnreadSettle, cancelHistoryPrependTransaction, markProgrammaticScroll, reconcileReopeningAnchor,
    setIsAwayFromBottom, settleCompanionUnreadAtEnd,
  ]);

  const enterCompanionHistory = useCallback((repositionAtLatest: boolean) => {
    entryBookmarkRef.current = null;
    processViewport.resume();
    const target = seekCompanionFirstUnread();
    if (target === null) {
      if (repositionAtLatest) scrollToBottom(false);
      holdCompanionLatestReplyAtBottom();
    }
    companionEntryReleasedRef.current = false;
    companionEntryStateRef.current = {
      visit: companionEntryRef.current?.visit,
      pending: true,
      target,
      latestHeld: false,
      pages: new Set(),
      followRequest: followLatestRequestKey,
      focusRun: focusRunKey,
    };
    return target === null ? 'latest' as const : 'first-unread' as const;
  }, [
    focusRunKey, followLatestRequestKey, holdCompanionLatestReplyAtBottom, processViewport.resume, scrollToBottom,
    seekCompanionFirstUnread,
  ]);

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
    const onlyJustSent = !companion && !focusedItemKeyRef.current
      && listData.every((item) => item.type === 'pending_send');
    initialRevealProgress.setValue(onlyJustSent ? 1 : 0);
    setListRevealed(onlyJustSent);
    if (!onlyJustSent) {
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
      setSilentTurnsRevealedAtRef.current?.(Date.now() + MOBILE_INITIAL_REVEAL_MAX_MS - SILENT_TURN_FOLD_RENDER_MS);
      revealAnimation.start(() => {
        if (initialRevealAnimationRef.current === revealAnimation) {
          initialRevealAnimationRef.current = null;
        }
        finish();
      });
    }

    if (focusedItemKeyRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    } else if (companion) {
      if (enterCompanionHistory(false) === 'latest') {
        nearBottomRef.current = true;
        setIsAwayFromBottom(false);
        scrollToEndProgrammatically(false);
      }
    } else {
      const saved = readingPosition?.read();
      const result = seekReadingBookmark(saved, canUseReadingTail());
      if (result === 'applied') return;
      if (entryBookmarkRef.current === undefined
        && (result === 'waiting-for-row' || (!saved && readingPosition?.isHydrating()))) {
        entryBookmarkRef.current = WAITING_FOR_ENTRY_BOOKMARK;
      }
      const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
        ? checkTurnTopAnchorRef.current
        : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
      let anchored = false;
      if (typeof anchorChecker === 'function') {
        const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
        if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
          anchored = true;
        }
      }
      if (!anchored) {
        nearBottomRef.current = true;
        setIsAwayFromBottom(false);
        scrollToEndProgrammatically(false);
      }
    }
  }, [
    historyPositioning,
    readingPosition,
    canUseReadingTail,
    seekReadingBookmark,
    initialRevealProgress,
    listData.length,
    historyViewportKey,
    scrollToEndProgrammatically,
    companion,
    enterCompanionHistory,
  ]);

  const companionEntryVisit = companionEntry?.visit;
  const companionEntryReadAt = companionEntry?.readAt;
  useLayoutEffect(() => {
    if (!companion || !historyActive || !historyPositioning || !initialAnchorDoneRef.current
      || listData.length === 0) return;
    const state = companionEntryStateRef.current;
    if (state && state.visit === undefined) state.visit = companionEntryVisit;
    if (!state || state.visit !== companionEntryVisit) {
      if (focusedItemKeyRef.current || (!state && companionEntryReleasedRef.current)) {
        companionEntryStateRef.current = {
          visit: companionEntryVisit, pending: false, target: null, latestHeld: true, pages: new Set(),
          followRequest: followLatestRequestKey, focusRun: focusRunKey,
        };
        return;
      }
      enterCompanionHistory(true);
      return;
    }
    if (companionEntryReleasedRef.current || focusedItemKeyRef.current || userScrollForOlderRef.current
      || isUserControllingScroll() || state.followRequest !== followLatestRequestKey || state.focusRun !== focusRunKey) {
      state.pending = false;
    }
    if (!state.pending) return;
    const readAt = companionEntryRef.current?.readAt;
    const index = findFirstUnreadCompanionReplyIndex(listData, readAt);
    const target = index < 0 ? null : listData[index]!.key;
    if (target !== null && target !== state.target) state.target = seekCompanionFirstUnread();
    else if (target === null && state.target !== null) {
      cancelCompanionUnreadSettle();
      scrollToBottom(false);
      companionEntryReleasedRef.current = false;
      state.target = null;
      state.latestHeld = false;
    }
    if (state.target === null) {
      if (!state.latestHeld) holdCompanionLatestReplyAtBottom();
      if (canUseReadingTail()) state.latestHeld = true;
    }
    if (readAt === undefined || !canUseReadingTail()) return;
    if (canLoadEarlier === true && historyProgressKey !== null && companionUnreadMayPrecedeLoaded(listData, readAt)
      && state.pages.size < COMPANION_UNREAD_BACKFILL_PAGES) {
      if (!loadingEarlier && !readingOlderRef.current && !state.pages.has(historyProgressKey)) {
        state.pages.add(historyProgressKey);
        requestLoadEarlier();
      }
      return;
    }
    if (state.target === null && loadingEarlier !== true) state.pending = false;
  }, [
    companion, historyActive, historyPositioning, listData, companionEntryVisit, companionEntryReadAt, readingTailFresh,
    canLoadEarlier, loadingEarlier, historyProgressKey, loadEarlierEvaluationVersion, followLatestRequestKey, focusRunKey,
    canUseReadingTail, cancelCompanionUnreadSettle, enterCompanionHistory, holdCompanionLatestReplyAtBottom,
    isUserControllingScroll, onLoadEarlier, scrollToBottom, seekCompanionFirstUnread,
  ]);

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
      const seekResult = seekReadingBookmark(saved, canUseReadingTail());
      if (seekResult === 'waiting-for-row') return;
      if (seekResult === 'applied' && typeof anchoredTurnTopKeyRef !== 'undefined') {
        anchoredTurnTopKeyRef.current = null;
      }
      entryBookmarkRef.current = saved ?? null;
    }
    if (entryBookmarkRef.current === undefined) entryBookmarkRef.current = readingPosition?.read() ?? null;
    if (!canUseReadingTail()) return;
    const saved = entryBookmarkRef.current;
    entryBookmarkRef.current = null;
    if (!saved) return;
    if (shouldRestoreMobileReadingPosition(saved, readingTailRef.current)) {
      if (typeof anchoredTurnTopKeyRef !== 'undefined') {
        anchoredTurnTopKeyRef.current = null;
      }
      return;
    }
    if (!saved.atEnd) readingPosition?.write({ anchor: null, atEnd: true });
    if (!nearBottomRef.current) {
      const hadActiveTurnTopAnchor =
        typeof anchoredTurnTopKeyRef !== 'undefined' && anchoredTurnTopKeyRef.current !== null;
      if (!hadActiveTurnTopAnchor) {
        nearBottomRef.current = true;
        userScrollForOlderRef.current = false;
      }
      const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
        ? checkTurnTopAnchorRef.current
        : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
      let anchored = false;
      if (typeof anchorChecker === 'function') {
        const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
        if (turnTopAction === 'anchor-reply-top' || turnTopAction === 'hold-reply-top') {
          nearBottomRef.current = false;
          anchored = true;
        }
      }
      if (!anchored) {
        scrollToBottom(false);
      }
    }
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

  useEffect(() => {
    lastAppliedFocusKeyRef.current = null;
    setHasNewMessages(false);
  }, [historyViewportKey]);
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
    if (androidMvcpDrainTimerRef.current !== null) clearTimeout(androidMvcpDrainTimerRef.current);
    if (androidPrependDrainCapTimerRef.current !== null) clearTimeout(androidPrependDrainCapTimerRef.current);
    if (androidPrependCommitCheckFrameRef.current !== null) cancelAnimationFrame(androidPrependCommitCheckFrameRef.current);
    legendListScrollPendingRef.current = false;
    initialRevealAnimationRef.current?.stop();
  }, [clearProgrammaticScroll]);

  useEffect(() => {
    if (!historyPositioning) return;
    const prev = prevTopPaddingRef.current;
    prevTopPaddingRef.current = topPadding;
    const delta = topPadding - prev;
    if (delta === 0 || (nearBottomRef.current && !readingOlderRef.current)) return;
    if (reopeningAnchorRef.current) {
      reconcileReopeningAnchor();
      return;
    }
    if (!initialAnchorDoneRef.current || nativeScrollEventSequenceRef.current === 0) return;
    const { offsetY } = scrollMetricsRef.current;
    scrollToOffsetProgrammatically(Math.max(0, offsetY + delta), false);
  }, [historyPositioning, reconcileReopeningAnchor, scrollToOffsetProgrammatically, topPadding]);

  useEffect(() => {
    if (!focusedItemKey || !focusRunKey) {
      lastAppliedFocusKeyRef.current = null;
      return;
    }
    if (!focusedItemKeyRef.current) return;
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    if (!historyPositioning) return;
    if (lastAppliedFocusKeyRef.current === focusRunKey) return;
    const index = mobileRowIndexForItemKey(listData, focusedItemKey);
    if (index < 0) return;
    const targetItem = listData[index];
    lastAppliedFocusKeyRef.current = focusRunKey;
    reopeningAnchorRef.current = null;
    userScrollForOlderRef.current = true;
    lastAutoLoadEarlierKeyRef.current = null;
    lastLoadNewerKeyRef.current = null;
    nearBottomRef.current = false;
    setIsAwayFromBottom(true);
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    const listState = listRef.current?.getState();
    const viewportHeight = scrollMetricsRef.current.viewportHeight || listState?.scrollLength || 0;
    const desiredViewportOffset = computeMobileFocusViewportOffset({
      topOverlayHeight: topOverlayHeightRef.current ?? 0,
      bottomOverlayHeight: bottomOverlayHeightRef.current ?? 0,
      viewportHeight,
    });
    const identityKey = typeof mobileMessageHistoryAnchorIdentity === 'function'
      ? mobileMessageHistoryAnchorIdentity(targetItem)
      : undefined;
    const focusAnchor: MobileHistoryAnchor = {
      key: targetItem.key,
      ...(identityKey && identityKey !== targetItem.key ? { identityKey } : {}),
      viewportOffset: desiredViewportOffset,
    };
    const estimatedTargetOffset = listState
      ? resolveMobileMessageHistoryAnchorOffset(focusAnchor, listState, getCurrentHistoryTopOffsetAdjustment())
      : null;
    const targetMeasured = Boolean(listState && Number.isFinite(listState.sizeAtIndex(index)));
    const insideSilentTurn = targetItem.key !== focusedItemKey;
    const animated = !insideSilentTurn && shouldAnimateMobileFocusScroll({
      listRevealed,
      initialRevealAnimating: Boolean(initialRevealAnimationRef.current),
      targetMeasured,
      currentOffset: listState?.scroll ?? scrollMetricsRef.current.offsetY,
      estimatedTargetOffset,
      viewportHeight,
    });
    const armFocusAnchor = () => {
      reopeningAnchorRef.current = {
        anchor: focusAnchor,
        expires: Date.now() + MOBILE_FOCUS_SETTLE_MAX_MS,
        corrections: 0,
        source: 'focus',
        ...(insideSilentTurn ? { insideSilentTurn: true } : {}),
      };
      reconcileReopeningAnchor();
    };
    const generation = initialRevealGenerationRef.current;
    const scrollPromise = scrollToIndexProgrammatically(index, 0, animated, desiredViewportOffset);
    const scrollGeneration = programmaticScrollGenerationRef.current;
    if (!animated) {
      armFocusAnchor();
    }
    void Promise.resolve(scrollPromise).then(() => {
      if (initialRevealGenerationRef.current === generation && lastAppliedFocusKeyRef.current === focusRunKey) {
        if (
          animated
          && programmaticScrollGenerationRef.current === scrollGeneration
          && !isDraggingRef.current
          && !isMomentumScrollingRef.current
          && historyTouchStartYRef.current === null
        ) {
          armFocusAnchor();
        } else if (!animated && reopeningAnchorRef.current?.source === 'focus') {
          reconcileReopeningAnchor();
        }
        revealPositionedHistory();
      }
    }, () => { });
  }, [
    historyPositioning,
    focusRunKey,
    focusedItemKey,
    getCurrentHistoryTopOffsetAdjustment,
    listData,
    listRevealed,
    reconcileReopeningAnchor,
    revealPositionedHistory,
    scrollToIndexProgrammatically,
  ]);

  const previousWindowDetachedRef = useRef(detachedReading);
  useEffect(() => {
    const decision = evaluateMessageWindowUpdate({
      previousKeys: previousItemKeysRef.current,
      nextKeys: itemKeys,
      wasNearBottom: nearBottomRef.current,
    });
    if (decision.preserveVisibleAnchor && userScrollForOlderRef.current) {
      nearBottomRef.current = false;
      setIsAwayFromBottom(true);
    }
    if (!focusedItemKey && disclosureResizePendingRef.current.size === 0 && decision.shouldAutoFollow && decision.autoFollowTarget === 'content-end') {
      const anchorChecker = typeof checkTurnTopAnchorRef !== 'undefined'
        ? checkTurnTopAnchorRef.current
        : (typeof (globalThis as any).checkTurnTopAnchor !== 'undefined' ? (globalThis as any).checkTurnTopAnchor : null);
      if (typeof anchorChecker === 'function') {
        const turnTopAction = anchorChecker(scrollMetricsRef.current.contentHeight);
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
    } else if (decision.showNewMessageIndicator && !detachedReading && !previousWindowDetachedRef.current) {
      setHasNewMessages(true);
    }
    previousWindowDetachedRef.current = detachedReading;
    previousItemKeysRef.current = itemKeys;
  }, [
    focusedItemKey,
    itemKeys,
    runStickToLatestVerify,
    setHasNewMessages,
    setIsAwayFromBottom,
  ]);

  const handleLoadEarlierPress = useStableCallback(() => {
    disclosureFollowSuspendedRef.current = false;
    disclosureViewportRef.current = null;
    userScrollForOlderRef.current = true;
    openedRowHoldsHistoryRef.current = false;
    if (typeof anchoredTurnTopKeyRef !== 'undefined') {
      anchoredTurnTopKeyRef.current = null;
    }
    lastAutoLoadEarlierKeyRef.current = null;
    requestLoadEarlier();
  });

  const silentTurnGate = silentTurns?.gate ?? NO_SILENT_TURN_GATE;
  const silentTurnsListValue = useMemo(() => ({
    gate: silentTurnGate,
    continuationKeys: companionContinuationKeys,
    focusedItemKey: focusedItemKey ?? null,
    focusRunKey,
    focusTarget: silentTurnFocusRef.current,
    followOpening: followDisclosureOpening,
  }), [silentTurnGate, companionContinuationKeys, focusedItemKey, focusRunKey, followDisclosureOpening]);
  const holdListSizeRef = useRef<(() => void) | null>(null);
  const silentTurnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueSilentTurnRelease = useStableCallback(() => {
    if (silentTurnTimerRef.current !== null) clearTimeout(silentTurnTimerRef.current);
    silentTurnTimerRef.current = null;
    if (!silentTurns?.held) return;
    silentTurnTimerRef.current = setTimeout(() => {
      silentTurnTimerRef.current = null;
      if (!initialAnchorDoneRef.current || !historyActiveRef.current || !historyPositioningRef.current
        || !nearBottomRef.current || anchoredTurnTopKeyRef.current || isUserControllingScroll()
        || processViewport.inspecting.current || inlineEditorCountRef.current || focusedItemKeyRef.current
        || readingOlderRef.current || readingPositionActiveRef.current?.() === false) return;
      silentTurns.release(() => holdListSizeRef.current?.());
    }, SILENT_TURN_RELEASE_DELAY_MS);
  });
  useEffect(() => {
    if (listRevealed && !payload) queueSilentTurnRelease();
    return () => {
      if (silentTurnTimerRef.current !== null) clearTimeout(silentTurnTimerRef.current);
      silentTurnTimerRef.current = null;
    };
  }, [silentTurns, queueSilentTurnRelease, listRevealed, payload, isAwayFromBottom, inlineEditorCount, focusedItemKey, historyActive]);

  const focusScopeKey = sessionId ? `${historyViewportKey}:${sessionId}` : historyViewportKey;
  const [focusedItemStore] = useState(() => createFocusedItemStore(focusScopeKey, focusedItemKey || null, focusRunKey));
  useLayoutEffect(() => { focusedItemStore.set(focusScopeKey, focusedItemKey || null, focusRunKey); }, [focusedItemStore, focusScopeKey, focusedItemKey, focusRunKey]);
  const renderMessageItem = useMemo(
    () => createMessageItemRenderer({ actions, companionContinuationKeys, focusScopeKey }),
    [actions, focusScopeKey, companionContinuationKeys],
  );
  const messageListExtraData = useMemo(
    () => ({
      ...buildMobileMessageListExtraData(
        pendingSend?.selectedClientId ?? null,
        shareSelectionActive === true,
      ),
      companion,
      companionPluginWork,
      companionThreads,
      lastCompanionReplyKey,
      companionTimeGroups,
      companionContinuationKeys,
      sessionAgentKind,
      contentWidth: rowContentWidth,
    }),
    [pendingSend?.selectedClientId, shareSelectionActive, companion, companionPluginWork, companionThreads,
      lastCompanionReplyKey, companionTimeGroups, companionContinuationKeys, sessionAgentKind, rowContentWidth],
  );
  const recycleItems = __DEV__ ? devRecycleItems === true : false;
  const anchorVisibleRowsOnDataChange = isAwayFromBottom || readingOlderRef.current;
  const foldsSilentTurns = silentTurns !== undefined;
  const listHeaderElement = useMemo(() => (
    <>
      <ChatContentMarker at="contentTop" />
      {foldsSilentTurns && <ListSizeHold holdRef={holdListSizeRef} />}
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
    foldsSilentTurns,
    handleLoadEarlierPress,
    loadEarlierAction.accessibilityLabel,
    loadEarlierAction.disabled,
    loadEarlierAction.label,
    loadEarlierAction.visible,
    processLeadingSpace,
    styles.loadEarlierButton,
    styles.loadEarlierText,
  ]);
  const marksContentEnd = chatKeyboard !== null && !bottomAligned;
  const listFooterElement = useMemo(() => (
    (queueFooter || processViewport.footerHeight > 0 || marksContentEnd
      ? <>{queueFooter}{processViewport.footerHeight > 0 && <View style={{ height: processViewport.footerHeight }} />}
        {marksContentEnd && <ChatContentMarker at="contentEnd" />}</>
      : null) ?? undefined
  ), [marksContentEnd, processViewport.footerHeight, queueFooter]);

  return (
    <SelectionQuoteContext.Provider value={selectionQuoteContextValue}>
    <ProcessDisclosureViewport.Provider value={inspectDisclosure}>
    <TurnTopAnchorReleaseContext.Provider value={releaseTurnTopAnchor}>
    <RichContentContext.Provider value={richContent}>
    <HistoryImageFramesContext.Provider value={imageFrames}>
    <MessageListVisibilityContext.Provider value={messageListVisibility}>
    <InlinePreviewCovered.Provider value={!!payload}>
    <PinFullscreenVideo.Provider value={pinFullscreen}>
    <TableDocumentListContext.Provider value={tableDocuments.context}>
    <MarkdownRemoteMediaContext.Provider value={onResolveRemoteMedia}>
    <MessageListRevealContext.Provider value={revealContextValue}>
    <MessageListKeepKeyboardContext.Provider value={keepInlineKeyboard}>
    <TurnModelProvidersContext.Provider value={modelDirectory}>
    <CompanionChatContext.Provider value={companionChatContext}>
    <SilentTurnsListContext.Provider value={silentTurnsListValue}>
    <FocusedItemStoreContext.Provider value={focusedItemStore}>
    <ChatMediaTintColor.Provider value={companion ? colors.textPrimary : undefined}>
    <View
      style={styles.messageFrame}
      onTouchStart={handleHistoryTouchStart}
      onTouchMove={handleHistoryTouchMove}
      onTouchEnd={(event) => {
        handleHistoryTouchEnd(event);
        queueSilentTurnRelease();
      }}
      onTouchCancel={() => {
        handleHistoryTouchCancel();
        queueSilentTurnRelease();
      }}
    >
      <View collapsable={false} style={styles.messageList} accessibilityElementsHidden={!listRevealed}
        importantForAccessibility={listRevealed ? 'auto' : 'no-hide-descendants'}>
      <SidebarReplyLayouts.Provider value={sidebarReplies}><PaneContentWidth.Provider value={paneEdge === undefined || Platform.OS !== 'ios' ? undefined : viewportLayout.contentWidth}><PaneTableWidth.Provider value={paneTableWidth}>
      <LegendList
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={inlineEditorCount > 0 ? 'none' : Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        key={historyViewportKey}
        data={listData}
        extraData={messageListExtraData}
        getItemType={mobileMessageListItemType}
        onItemSizeChanged={handleItemSizeChanged}
        keyExtractor={(item) => item.key}
        renderItem={renderMessageItem}
        recycleItems={recycleItems}
        alwaysRender={isAwayFromBottom && disclosureFollowSuspendedRef.current && disclosureResizePendingRef.current.size > 0
          ? { ...alwaysRender, bottom: DISCLOSURE_TAIL_ROWS } : alwaysRender}
        viewabilityConfigCallbackPairs={tableDocuments.viewability}
        estimatedItemSize={MOBILE_MESSAGE_ESTIMATED_ITEM_SIZE}
        drawDistance={MOBILE_MESSAGE_DRAW_DISTANCE}
        alignItemsAtEnd={bottomAligned}
        maintainScrollAtEnd={false}
        maintainVisibleContentPosition={historyPrependNativeMvcpDisabled
          ? false
          : { data: anchorVisibleRowsOnDataChange, size: true }}
        contentContainerStyle={[
          styles.messages,
          bottomAligned ? styles.messagesNativelyAtEnd : styles.messagesWithRoot,
          conversationHeader ? styles.messagesBelowOriginal : undefined,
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
        ListHeaderComponentStyle={bottomAligned ? styles.messagesAtEnd : undefined}
        ListFooterComponent={listFooterElement}
        onLayout={handleMessageListLayout}
        onMetricsChange={handleListMetricsChange}
        onContentSizeChange={handleContentSize}
        onScroll={handleListScroll}
        onScrollBeginDrag={handleScrollBeginDrag}
        onScrollEndDrag={(event) => {
          handleScrollEndDrag(event);
          queueSilentTurnRelease();
        }}
        onMomentumScrollBegin={handleMomentumScrollBegin}
        onMomentumScrollEnd={(event) => {
          handleMomentumScrollEnd(event);
          queueSilentTurnRelease();
        }}
        onStartReached={handleStartReached}
        onStartReachedThreshold={2}
        scrollEventThrottle={16}
        ref={listRef}
        style={styles.messageListScroller}
        testID={testID ?? 'message.list'}
        viewabilityConfig={viewabilityConfigRef.current}
        onViewableItemsChanged={handleViewableItemsChanged}
        renderScrollComponent={renderScrollComponent}
      />
      <SidebarReadingHold settle={settleSidebarPosition} />
      </PaneTableWidth.Provider></PaneContentWidth.Provider></SidebarReplyLayouts.Provider>
      {!listRevealed ? <Animated.View pointerEvents="none" accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants" testID="message.entryCover"
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.surface, opacity: initialRevealCoverOpacity }]} /> : null}
      </View>
      {shareSelectionActive && stickyShareClientId ? (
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
      {!inlineEditing && (detachedReading || hasNewMessages || showJumpToLatest) ? (
        <ChatKeyboardRise>
        <PaneRightAnchor style={styles.jumpAnchor} pointerEvents="box-none">
        <MessageScrollToBottomButton hasNewMessages={!detachedReading && hasNewMessages}
          onPress={detachedReading ? onExitDetachedReading ?? handleJumpToBottom : handleJumpToBottom}
          style={{ position: 'absolute', bottom: floatingBottomOffset, right: scrollToBottomFabRight }}
          testID={!detachedReading && hasNewMessages ? 'message.newMessageButton' : 'message.jumpToLatestButton'}
          dotTestID="message.newMessageDot" />
        </PaneRightAnchor>
        </ChatKeyboardRise>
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
        <ImageLightbox
          annotation={imageAnnotation}
          images={attachmentPages ?? lightboxImages}
          imageOpen={imageOpen.current}
          initialImageKey={initialLightboxImage?.key ?? payload.galleryImageKey}
          initialUrl={initialLightboxImage?.url ?? payload.media.url}
          onClose={closePayload}
          onReleaseRemoteMedia={onReleaseRemoteMedia}
          onResolveRemoteMedia={onResolveRemoteMedia}
          onShareImage={onShareImage}
          onSaveFile={saveLightboxAvailable ? saveLightboxImage : undefined}
        />
      ) : attachmentPages && initialLightboxImage ? (
        <ImageLightbox
          annotation={imageAnnotation}
          images={attachmentPages}
          initialImageKey={initialLightboxImage.key}
          initialUrl={initialLightboxImage.url}
          onClose={closePayload}
          onReleaseRemoteMedia={onReleaseRemoteMedia}
          onResolveRemoteMedia={onResolveRemoteMedia}
          onShareImage={onShareImage}
          onSaveFile={saveLightboxAvailable ? saveLightboxImage : undefined}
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
    </FocusedItemStoreContext.Provider>
    </SilentTurnsListContext.Provider>
    </CompanionChatContext.Provider>
    </TurnModelProvidersContext.Provider>
    </MessageListKeepKeyboardContext.Provider>
    </MessageListRevealContext.Provider>
    </MarkdownRemoteMediaContext.Provider>
    </TableDocumentListContext.Provider>
    </PinFullscreenVideo.Provider>
    </InlinePreviewCovered.Provider>
    </MessageListVisibilityContext.Provider>
    </HistoryImageFramesContext.Provider>
    </RichContentContext.Provider>
    </TurnTopAnchorReleaseContext.Provider>
    </ProcessDisclosureViewport.Provider>
    </SelectionQuoteContext.Provider>
  );
}

const RenderItemView = memo(function RenderItemView({
  item,
  groupTimestamp,
  actions,
  focused = false,
  focusExpandKey = null,
}: {
  item: MobileMessageRenderItem | MobileWorkChildItem;
  groupTimestamp?: number;
  actions: MessageActions & { firstUserMessageClientId?: string };
  focused?: boolean;
  focusExpandKey?: string | null;
}) {
  const styles = useThemedStyles(makeStyles);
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
        <WorkGroupCard item={item} actions={actions} focusExpandKey={focusExpandKey} />
      );
      break;
    case 'subagent_group':
      node = <SubagentCard item={item} actions={actions} />;
      break;
    case 'turn_changes':
      node = <MobileTurnChangesCard summary={item.summary} />;
      break;
    case 'fork_origin':
      node = <ForkOriginMarker onOpenForkOrigin={actions.onOpenForkOrigin} />;
      break;
    case 'history_gap':
      node = <HistoryGapMarker loading={item.loading} onFill={actions.onFillHistoryGap} />;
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
    case 'silent_turns':
      return <SilentTurnsCard item={item} actions={actions} />;
    case 'pending_send':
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
            hostDeviceId={actions.remoteDeviceId}
            taskLetter={actions.companion === true ? item.taskLetter : undefined}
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
              <MarkdownBody key={`text:${index}`} text={text} streaming={false}
                selectable pinContentWidth={false}
                allowIosUITextView={!longMessage || actions.companion === true}
                boundTextRuns={longMessage && actions.companion === true}
                onOpenSessionLink={actions.onOpenSessionLink}
                layout={buildMessageContentLayout({ screenWidth: actions.screenWidth })} />
            )}
            resolveRemoteMedia={actions.onResolveRemoteMedia}
          />
        )
        : null;
      break;
    default:
      logUnhandledRenderItem(item);
      break;
  }
  const processAvatar = actions.companion && item.type === 'work_group' && !actions.companionTurnContinuation
    ? actions.companionAvatar : undefined;
  const alignWithReplies = !!actions.companionAvatar && actions.companion
    && ((item.type === 'message' && !!item.message.companion)
      || item.type === 'bot_started_tasks'
      || (item.type === 'pending_send' && !!item.taskLetter)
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

const PREVIEW_PENDING_SEND_ACTIONS: PendingSendBubbleActions = {
  selectedClientId: null,
  onSelect: () => undefined,
  onRemove: () => undefined,
  onBeginEdit: () => undefined,
  onSteer: () => undefined,
  onMove: () => undefined,
  onRetryOutbox: () => undefined,
  onRemoveOutbox: () => undefined,
};

export function PendingSendMessage({ item, screenWidth }: { item: MobilePendingSendItem; screenWidth: number }) {
  const previewActions = useMemo(() => ({ pendingSend: PREVIEW_PENDING_SEND_ACTIONS, screenWidth }), [screenWidth]);
  return <RenderItemView actions={previewActions} item={item} />;
}

function useMessageRowActions(actions: MessageActions, itemKey: string, companionTurnContinuation: boolean) {
  const openPayloadFromItem = actions.onOpenPayloadFromItem;
  return useMemo(() => ({
    ...actions,
    companionTurnContinuation,
    ...(openPayloadFromItem ? { onOpenPayload: (next: MessagePayload) => openPayloadFromItem(next, itemKey) } : {}),
  }), [actions, companionTurnContinuation, itemKey, openPayloadFromItem]);
}

function ListSizeHold({ holdRef }: { holdRef: RefObject<(() => void) | null> }) {
  const hold = useSyncLayout();
  useLayoutEffect(() => {
    holdRef.current = hold;
    return () => { holdRef.current = null; };
  }, [hold, holdRef]);
  return null;
}

const SilentTurnMessage = memo(function SilentTurnMessage({ item, actions, continuation, focusTarget, focusExpandKey = null }: {
  item: MobileMessageRenderItem;
  actions: MessageActions;
  continuation: boolean;
  focusTarget: SilentTurnFocusTarget | null;
  focusExpandKey?: string | null;
}) {
  const itemActions = useMessageRowActions(actions, item.key, continuation);
  const viewRef = useRef<ViewInstance | null>(null);
  useLayoutEffect(() => {
    if (!focusTarget) return;
    const view = viewRef.current;
    focusTarget.message = view;
    return () => {
      if (focusTarget.message === view) focusTarget.message = null;
    };
  }, [focusTarget]);
  return (
    <View ref={viewRef} collapsable={false}>
      <RenderItemView actions={itemActions} focused={focusTarget !== null} focusExpandKey={focusExpandKey} item={item}
        groupTimestamp={actions.companionTimeGroups?.get(item.key)} />
    </View>
  );
});

function SilentTurnsCard({ item, actions }: { item: MobileSilentTurnsItem; actions: MessageActions }) {
  const styles = useThemedStyles(makeStyles);
  const { gate, continuationKeys, focusedItemKey, focusRunKey, focusTarget, followOpening } = useContext(SilentTurnsListContext);
  const focused = focusedItemKey !== null
    && item.turns.some(turn => turn.items.some(child => child.key === focusedItemKey));
  const rowRef = useRef<ViewInstance | null>(null);
  useLayoutEffect(() => {
    if (!focused) return;
    const row = rowRef.current;
    focusTarget.row = row;
    return () => {
      if (focusTarget.row === row) focusTarget.row = null;
    };
  }, [focused, focusTarget]);
  const timestamp = actions.companionTimeGroups?.get(item.key);
  return (
    <View ref={rowRef} collapsable={false}>
      {timestamp !== undefined ? <CompanionTimeGroupStamp timestamp={timestamp} /> : null}
      <SilentTurns item={item} gate={gate} revealKey={focused ? focusRunKey : null}
        hostDeviceId={actions.remoteDeviceId} followOpening={followOpening}
        headerStyle={actions.companionAvatar ? styles.companionAvatarInset : undefined}
        renderItem={child => {
          const isChildFocused = focused && child.key === focusedItemKey;
          return (
            <SilentTurnMessage key={child.key} item={child} actions={actions}
              continuation={continuationKeys.has(child.key)}
              focusTarget={isChildFocused ? focusTarget : null}
              focusExpandKey={isChildFocused ? focusRunKey : null} />
          );
        }} />
    </View>
  );
}

const RenderListItemView = memo(function RenderListItemView({
  item,
  actions,
  focusScopeKey,
  companionTurnContinuation,
}: {
  item: MobileMessageRenderItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
  focusScopeKey: string;
  companionTurnContinuation: boolean;
}) {
  const focusedItemStore = useContext(FocusedItemStoreContext);
  const readFocusExpandKey = () => (focusedItemStore.scope === focusScopeKey && focusedItemStore.key === item.key ? focusedItemStore.runKey : null);
  const focusExpandKey = useSyncExternalStore(focusedItemStore.subscribe, readFocusExpandKey, readFocusExpandKey);
  const focused = focusExpandKey !== null;
  const historyActive = useMessageHistoryActive();
  const isViewable = useMessageListItemVisible(item.key);
  const heavyContentVisible = historyActive && (focused || isViewable);
  const viewportRow = useMarkdownViewportRow(item.key, MESSAGE_LIST_VISIBLE_PERCENT_THRESHOLD);
  const itemActions = useMessageRowActions(actions, item.key, companionTurnContinuation);
  return (
    <LegendListRowContext.Provider value>
    <MessageListItemViewableContext.Provider value={isViewable}>
    <MessageHeavyContentVisibilityContext.Provider value={heavyContentVisible}>
    <MarkdownViewportRowContext.Provider value={viewportRow}>
    <GeneratedImagesShownOutsideContext.Provider value>
    <FullscreenVideoRow.Provider value={item.key}>
    <TableDocumentRow rowKey={item.key}>
      <RenderItemView actions={itemActions} focused={focused} focusExpandKey={focusExpandKey} item={item} groupTimestamp={actions.companionTimeGroups?.get(item.key)} />
    </TableDocumentRow>
    </FullscreenVideoRow.Provider>
    </GeneratedImagesShownOutsideContext.Provider>
    </MarkdownViewportRowContext.Provider>
    </MessageHeavyContentVisibilityContext.Provider>
    </MessageListItemViewableContext.Provider>
    </LegendListRowContext.Provider>
  );
});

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

function HistoryGapMarker({ loading, onFill }: { loading: boolean; onFill?: () => void }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const label = t(loading ? 'message.renderer.historyGapLoading' : 'message.renderer.historyGapLoad');
  return (
    <View style={styles.forkOriginRow} testID="message.historyGap">
      <View style={styles.forkOriginLine} />
      {loading ? (
        <View accessibilityLabel={label} accessible style={styles.forkOriginButton}>
          <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
          <Text style={styles.forkOriginText}>{label}</Text>
        </View>
      ) : (
        <MessageListActionButton
          accessibilityLabel={label}
          onPress={onFill}
          style={styles.forkOriginButton}
          testID="message.historyGapButton"
        >
          <Text style={styles.forkOriginText}>{label}</Text>
        </MessageListActionButton>
      )}
      <View style={styles.forkOriginLine} />
    </View>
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
  item: sourceItem,
  actions,
}: {
  item: MobileMessageItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
}) {
  const { colors: userBubbleColors } = useUserBubbleAppearance();
  const { user: viewer } = useAuth();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const styles = useMessageReadingStyles();
  const { colors, mode } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const message = sourceItem.message;
  const canShowPluginDirective = canFoldPluginDirective(message, actions.companion);
  const ghostSplit = useMemo(
    () => canShowPluginDirective ? splitGhostDirective(message.body) : null,
    [canShowPluginDirective, message.body],
  );
  const item = useMemo(() => ghostSplit
    ? { ...sourceItem, message: { ...message, body: ghostSplit.body } }
    : sourceItem, [ghostSplit, message, sourceItem]);
  const [pluginDirectiveExpanded, setPluginDirectiveExpanded] = useRecyclingState(false);
  const pluginDirective = ghostSplit?.directive;
  const pluginDirectiveLabel = pluginDirective?.kind === 'command' ? pluginDirective.name
    : pluginDirective?.ghosts.map((ghost) => ghost.name).join(t('message.pluginInvocation.listSeparator'));
  const [copyState, setCopyState] = useRecyclingState<CopyMessageStatus | 'idle' | 'copying'>('idle');
  const [actionSheetOpen, setActionSheetOpen] = useRecyclingState(false);
  const historyActive = useMessageHistoryActive();
  useEffect(() => {
    if (!historyActive) setActionSheetOpen(false);
  }, [historyActive, setActionSheetOpen]);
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
  const draftBody = message.draftBody ?? message.body;
  const draftText = message.draftBody ?? (
    ghostSplit ? bubbleBody + message.body.slice(ghostSplit.body.length) : bubbleBody
  );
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
  const isUser = presentation.isUserAligned && !item.message.hookSource;
  const isStreamingAssistant = item.message.kind === 'assistant' && item.message.isStreaming === true;
  const clientId = messageClientId(item);
  const isPolicyRefusalError = item.message.role === 'error' && item.message.errorReason === ACP_POLICY_REFUSAL_REASON;
  const showErrorRetry = item.message.role === 'error'
    && !isPolicyRefusalError
    && !!actions.onRetryError && !!clientId && clientId === actions.retryErrorClientId;
  const shareableMessage = isShareableMessage(item.message);
  const handleShareableMessageViewChange = useCallback((view: ViewInstance | null) => {
    actions.onShareableMessageViewChange?.(clientId, view);
  }, [actions.onShareableMessageViewChange, clientId]);
  const shareSelectionActive = actions.shareSelectionActive === true
    && shareableMessage;
  const isFirstUserMessage = item.message.kind === 'user' && clientId === actions.firstUserMessageClientId;
  const canUseCompletedActions = !isStreamingAssistant;
  const copyText = useMemo(() => {
    if (isStreamingAssistant) return '';
    const raw = buildMobileMessageCopyText(item.message);
    return item.message.kind === 'assistant' ? richAnswerText(raw) : raw;
  }, [isStreamingAssistant, item.message, i18nInstance.language]);
  const showCompletedActionBar = !shareSelectionActive && mobileMessageShowsActionBar({
    role: item.message.role,
    hasSystemCard: !!item.message.systemCardType,
    isStreamingAssistant,
    isTurnFinalAssistant: item.message.isTurnFinalAssistant === true,
    kind: item.message.kind,
  });
  const canCopy = showCompletedActionBar && copyText.trim().length > 0;
  const canSelectVisibleText = canUseCompletedActions && copyText.trim().length > 0;
  const absoluteTime = useMemo(() => formatMessageAbsoluteTime(item.message.createdAt), [item.message.createdAt]);
  const hasRelativeTime = showCompletedActionBar && !!absoluteTime;
  const costParts = showCompletedActionBar && item.message.kind === 'assistant' && item.message.turnMoney
    ? messageCostParts(item.message.turnMoney, item.message.source.agentMeta?.turnUsageDetails)
    : null;
  const turnCost = costParts
    ? [...costParts.conversation, ...costParts.additional].map(formatMessageTurnCost).join(' + ')
    : '';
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
  const automationOrigin = item.message.kind === 'user' ? item.message.automationOrigin : undefined;
  const hookSource = item.message.hookSource;
  const collapseThreshold = automationOrigin
    ? AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD
    : LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD;
  const collapsedLineCount = automationOrigin
    ? AUTOMATION_USER_MESSAGE_COLLAPSED_LINES
    : LONG_USER_MESSAGE_COLLAPSED_LINES;
  const collapseMeasureEnabled = (isUser || hookSource !== undefined)
    && (item.message.kind === 'user' || hookSource !== undefined)
    && !item.message.systemCardType
    && !!displayBubbleBody
    && mayExceedVisualLineThreshold(displayBubbleBody, collapseThreshold);
  const [measuredBody, setMeasuredBody] = useRecyclingState<{
    body: string;
    lines: number;
  } | null>(null);
  const measuredBodyLines =
    measuredBody && measuredBody.body === displayBubbleBody ? measuredBody.lines : null;
  const [longMessageExpanded, setLongMessageExpanded] = useRecyclingState(false);
  const pluginLoginMessage = useBoundByokLoginMessage(
    actions.boundByokLoginEngine, item.message.errorReason, item.message.rawError, item.message.errorProviderId,
  );
  const inspectViewport = useContext(ProcessDisclosureViewport);
  const [collapseLatchBody, setCollapseLatchBody] = useRecyclingState<string | null>(null);
  const collapseLatched = collapseLatchBody === displayBubbleBody;
  const collapseResolved = collapseMeasureEnabled
    && resolveUserMessageCollapse(displayBubbleBody, measuredBodyLines, collapseThreshold);
  useEffect(() => {
    if (collapseResolved && !collapseLatched) setCollapseLatchBody(displayBubbleBody);
  }, [collapseResolved, collapseLatched, displayBubbleBody]);
  const shouldCollapseLongMessage = (collapseMeasureEnabled && collapseLatched) || collapseResolved;
  const longMessageCollapsed = shouldCollapseLongMessage && !longMessageExpanded;
  const readAloud = useContext(ReplyReadAloudContext);
  const readAloudStopRef = useRef(readAloud?.stop);
  readAloudStopRef.current = readAloud?.stop;
  const readAvailable = Boolean(readAloud);
  const readableText = useMemo(() => showCompletedActionBar && readAvailable && item.message.kind === 'assistant' && item.message.turnCompleted
    ? streamingSpeechText(copyText, true) : '', [showCompletedActionBar, readAvailable, item.message.kind, item.message.turnCompleted, copyText]);
  const readAction = showCompletedActionBar && readAloud && clientId && item.message.kind === 'assistant' && item.message.turnCompleted && !isStreamingAssistant
    && !item.message.systemCardType && !actions.intermediateProcess && readableText
    ? (readAloud.messageId === clientId ? 'stopReadAloud' : 'readAloud') : undefined;
  const isReadingThisMessage = Boolean(readAloud && clientId && readAloud.messageId === clientId);
  useEffect(() => {
    if (isReadingThisMessage && readAction !== 'stopReadAloud') readAloudStopRef.current?.();
  }, [isReadingThisMessage, readAction]);
  const messageMenu = useMemo(() => buildMobileMessageMenu({
    canSideChat,
    canAddToChat,
    canCopyLink,
    canDelete,
    canEditInMenu: editInMenu && !editing,
    canRewind,
  }), [canSideChat, canAddToChat, canCopyLink, canDelete, editInMenu, editing, canRewind, i18nInstance.language]);
  const isBotLetter = Boolean(actions.companion && !editing && isCompanionTaskLetterOrigin(item.message));
  const isCollapsedAutomation = Boolean(
    item.message.kind === 'user'
    && automationOrigin
    && !editing
    && !isBotLetter
    && !item.message.hookSource
    && !item.message.orcaCard
    && !item.message.systemCardType,
  );
  const [letterExpanded, toggleLetterExpanded] = useFoldableExpandedState(isBotLetter ? letterBlockId(item.key) : null, false);
  const [automationExpanded, setAutomationExpanded] = useRecyclingState(false);
  const [automationIdVisible, setAutomationIdVisible] = useRecyclingState(false);
  const actionBar = useMemo(() => buildMessageActionBarPresentation({
    align: isUser && !isBotLetter ? 'user' : 'agent',
    canCopy,
    canEdit,
    canFork,
    hasMoreActions: messageMenu.length > 0,
    hasTime: hasRelativeTime,
    hasTurnCost: !!turnCost || !!turnTokens,
    isStreaming: isStreamingAssistant,
  }), [canCopy, canEdit, canFork, hasRelativeTime, isBotLetter, isStreamingAssistant, isUser, messageMenu.length, turnCost, turnTokens]);
  const hasCompanionThread = actions.companionThreads?.threads.has(clientId);
  const threadEligible = !actions.intermediateProcess && actions.companion && actions.companionThreads && clientId && !isStreamingAssistant
    && !isBotLetter && (!isCollapsedAutomation || (automationExpanded && hasCompanionThread))
    && !!companionReplyQuoteFor(item.message);
  const hasActions = !actions.intermediateProcess && (actionBar.items.length > 0 || canShare || !!threadEligible);
  const reserveActionSlot = !actions.intermediateProcess && !shareSelectionActive
    && !actions.companion
    && isStreamingAssistant
    && !item.message.systemCardType
    && !hasActions;
  const actionBusy = !!clientId && actions.busyClientId === clientId;
  const forkBusy = actionBusy && actions.busyAction === 'fork';
  const disabled = !!actions.busyClientId;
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
    if (id === 'rewind') return selectControlAction('rewind');
    if (id === 'edit') return selectControlAction('edit');
    if (id === 'delete') return selectControlAction('delete');
    if (id === 'add-to-chat') return actions.onAddMessageToComposer?.(clientId);
    if (id === 'side-chat') return actions.onSideChatMessage?.(copyText);
    actions.onCopyMessageLink?.(clientId);
  }, [actions, clientId, copyText, selectControlAction]);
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
    hookSource || item.message.systemCardType || displayBubbleBody || item.message.secondaryBody || pluginDirective ||
    (item.message.kind === 'ask_user' && item.message.askUserCard) ||
    (companionQuote && (replyQuote || replyTarget))
  );
  const bubbleShown = item.message.role !== 'error'
    && (hasBubbleContent || (!attachmentStripNode && messageQuotes.length === 0));
  const ownBubbleColors = isUser && !item.message.systemCardType && userBubbleColors
    && isOwnUserBubble(item.message, { accountId: viewer?.id, remoteDeviceId: actions.remoteDeviceId })
    ? userBubbleColors : undefined;
  const wallpaperActive = isWallpaperActive(wallpaper, paperAppearance);
  const tableFallbackBackground = ownBubbleColors?.background
    ?? (isUser || hookSource ? colors.surfaceElevated : colors.surface);
  const bubble = (
    <View
      style={[
        styles.bubble,
        presentation.density === 'compact' && styles.bubbleCompact,
        presentation.density === 'rich' && styles.bubbleRich,
        isUser ? styles.userBubble : styles.agentBubble,
        actions.companion && !isUser && !item.message.systemCardType && styles.companionAnswer,
        !isUser && !item.message.systemCardType && wallpaperActive && { backgroundColor: 'transparent' },
        actions.companionTurnContinuation && !isUser && item.message.kind === 'assistant' && styles.companionContinuedAnswer,
        actions.intermediateProcess && { paddingVertical: 0 },
        hookSource && styles.hookSourceBubble,
        (isUser || hookSource) && wallpaperActive && !item.message.systemCardType && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) },
        ownBubbleColors && { backgroundColor: ownBubbleColors.background, borderColor: ownBubbleColors.border },
      ]}
      testID={isUser ? 'message.userBubble' : 'message.agentBubble'}
    >
      {hookSource ? (
        <View style={styles.hookSourceHeader} testID="message.hookSource">
          {hookSource.im === 'telegram' && !hookSource.platformName
            ? (
            <Send color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          ) : (
            <MessageSquare color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          )}
          <Text numberOfLines={1} style={styles.hookSourceTitle}>
            {imSourceHeaderTitle(hookSource.im, hookSource)}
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
          sessionId={item.message.source.sessionId}
          deviceId={actions.remoteDeviceId}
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
              ? findHistoryMobileAskSourceTarget(actions.askUserContextMessages, {
                  messageClientId: item.message.source.clientId,
                  persistId: item.message.source.id,
                  requestId: item.message.askUserCard.requestId,
                  questions: item.message.askUserCard.classification.items.map((entry) => entry.question),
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
        <Text
          accessibilityLabel={longMessageExpanded ? t('message.renderer.collapseMessage') : t('message.renderer.expandMessage')}
          accessibilityRole="button"
          onPress={() => {
            inspectViewport?.(0, item.key);
            setLongMessageExpanded((expanded) => !expanded);
          }}
          style={styles.collapseToggleText}
          suppressHighlighting
          testID="message.collapseToggle"
        >
          {longMessageExpanded ? t('message.renderer.collapse') : t('message.renderer.expand')}
        </Text>
      ) : null}
      {pluginDirective && pluginDirectiveLabel ? (
        <>
          <Text
            accessibilityRole="button"
            accessibilityState={{ expanded: pluginDirectiveExpanded }}
            onPress={() => {
              inspectViewport?.(0, item.key);
              setPluginDirectiveExpanded((expanded) => !expanded);
            }}
            style={styles.collapseToggleText}
            suppressHighlighting
          >
            {t(pluginDirectiveExpanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', {
              label: pluginDirectiveLabel,
            })}
          </Text>
          {pluginDirectiveExpanded ? <Text style={styles.detailText}>{pluginDirective.raw}</Text> : null}
        </>
      ) : null}
      {item.message.secondaryBody ? (
        <MarkdownSelectableText selectable={bubbleTextSelectable} style={styles.detailText}>
          {item.message.secondaryBody}
        </MarkdownSelectableText>
      ) : null}
    </View>
  );

  const dispatchRoute = item.message.kind === 'user' ? readMessageDispatchRoute(item.message.source.agentMeta) : undefined;
  const dispatchRouteNotice = dispatchRoute && messageDispatchRouteMismatch(dispatchRoute) && dispatchRoute.selected ? (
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
  ) : null;
  const readButton = readAction && readAloud ? (
    <MessageReadAloudButton
      action={readAction}
      buttonSize={actions.companion ? MESSAGE_CONTROL_TOUCH_SIZE : actionBar.buttonSize}
      disabled={disabled && !(forkBusy && isReadingThisMessage)}
      hitSlop={actions.companion ? undefined : MESSAGE_CONTROL_HIT_SLOP}
      iconSize={actions.companion ? iconSize.sm : actionBar.iconSize}
      onPress={isReadingThisMessage ? readAloud.stop : () => readAloud.start(clientId)}
    />
  ) : null;
  const companionActionsNode = hasActions && actions.companion ? (
    <CompanionMessageActions user={isUser && !isBotLetter && !isCollapsedAutomation} copied={copyState === 'copied'} copying={copyState === 'copying'} disabled={disabled}
      onCopy={canCopy ? copyMessage : undefined}
      readButton={readButton}
      actions={[
        ...(threadEligible ? [{ id: 'thread', title: t(hasCompanionThread ? 'groupChat.thread.open' : 'groupChat.thread.create'), image: 'bubble.left.and.bubble.right', disabled: actions.companionThreads?.busy }] : []),
        ...(canCopy ? [{ id: 'copy', title: copyActionLabel(copyState), image: 'doc.on.doc', disabled: copyState === 'copying' }] : []),
        ...(canShare ? [{ id: 'share', title: t('session.shareImage.shareMessage'), image: 'square.and.arrow.up' }] : []),
        ...messageMenu.map((item) => ({ id: item.id, title: item.label, image: item.image, destructive: item.destructive, disabled: actionBusy })),
        ...(absoluteTime ? [{ id: 'time', title: absoluteTime.slice(0, 16), disabled: true }] : []),
      ]}
      onAction={(id) => {
        const quote = id === 'add-to-chat' && companionQuote ? companionReplyQuoteFor(item.message) : null;
        if (id === 'thread') actions.companionThreads?.open(item.message);
        else if (quote) companionQuote?.onQuote(quote);
        else if (id === 'copy') selectControlAction(id);
        else if (id === 'share') actions.onEnterShareSelection?.(clientId);
        else if (messageMenu.some((item) => item.id === id)) selectMenuAction(id as MobileMessageMenuActionId);
      }} />
  ) : null;

  const companionThreadSummary = threadEligible && actions.companionThreads ? (
    <View style={styles.companionThreadSummary}>
      <CompanionThreadSummary message={item.message} topics={actions.companionThreads} />
    </View>
  ) : null;

  const messageActionsNode = hasActions || reserveActionSlot ? (
    <View
      style={[
        styles.messageActionBar,
        reserveActionSlot && styles.messageActionSlot,
        !isCollapsedAutomation && actionBar.align === 'right' ? styles.userMessageActionBar : styles.agentMessageActionBar,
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
              {id === 'copy' ? readButton : null}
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
        onToggle={toggleLetterExpanded}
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
  ) : isCollapsedAutomation && automationOrigin ? (
    <View
      ref={shareableMessage ? handleShareableMessageViewChange : undefined}
      style={[
        styles.messageItem,
        styles.agentMessageItem,
        actions.companionAvatar ? styles.companionAvatarInset : null,
      ]}
      testID="message.automationRequestRow"
    >
      <AutomationRequestPill
        label={automationOriginLabel(automationOrigin)}
        expanded={automationExpanded}
        idText={automationOrigin.scheduleId ? t('message.renderer.sourceAutomationId', { id: automationOrigin.scheduleId }) : undefined}
        onToggleId={automationOrigin.scheduleId ? () => setAutomationIdVisible((visible) => !visible) : undefined}
        onToggle={() => setAutomationExpanded((value) => !value)}
      />
      {!automationExpanded && automationIdVisible && automationOrigin.scheduleId ? (
        <Text selectable style={styles.automationOriginText} testID="message.automationOriginId">
          {t('message.renderer.sourceAutomationId', { id: automationOrigin.scheduleId })}
        </Text>
      ) : null}
      {automationExpanded ? (
        <View style={styles.companionLetterExpanded} testID="message.automationRequestBody">
          {displayBubbleBody ? (
            <CompanionTaskLetterText text={displayBubbleBody} selectable={bubbleTextSelectable} style={styles.companionLetterBody} />
          ) : null}
          {automationOrigin.scheduleId ? (
            <Text selectable style={styles.automationOriginText} testID="message.automationOriginId">
              {t('message.renderer.sourceAutomationId', { id: automationOrigin.scheduleId })}
            </Text>
          ) : null}
        </View>
      ) : null}
      {attachmentStripNode}
      {dispatchRouteNotice}
      {companionThreadSummary}
      {automationExpanded ? companionActionsNode ?? messageActionsNode : null}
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
        <AutomationOriginLabel align={isUser ? 'user' : 'agent'} origin={automationOrigin} />
      ) : null}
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
      {dispatchRouteNotice}
      {item.message.failedSamplingAttempt ? <FailedSamplingNotice /> : null}
      {item.message.role === 'error' ? (
        <ErrorNotice message={pluginLoginMessage ?? ((showErrorRetry || item.message.errorReason === ACP_ACTION_REQUIRED_REASON || isPolicyRefusalError) && item.message.rawError
          ? localizeAgentError(item.message.errorReason, null, item.message.rawError, undefined, undefined, {
              providerId: item.message.errorProviderId,
              actionRequired: item.message.actionRequired,
              ...(actions.boundByokLoginEngine && (!item.message.errorProviderId
                || actions.boundByokLoginEngine.providerId === item.message.errorProviderId)
                ? { pluginEngineName: pluginEngineHarnessName(actions.boundByokLoginEngine) } : {}),
              retry: true,
            }) ?? displayBubbleBody
          : displayBubbleBody)}>
          {!pluginLoginMessage && item.message.rawError ? (() => {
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
          messageKey={item.key}
          orcaWorkers={actions.orcaWorkers}
          onOpenOrcaWorker={actions.onOpenOrcaWorker}
          hostDeviceId={actions.remoteDeviceId}
          onOpenSession={actions.onOpenOriginSession}
          onOpenSessionLink={actions.onOpenSessionLink}
        />
      ) : null}
      {companionThreadSummary}
      {item.message.kind === 'assistant' && item.message.body.trim() ? (
        <CompanionLearningFooter receipts={item.message.source.agentMeta?.botLearning}
          onOpenSettings={actions.companion ? actions.onOpenCompanionSettings : undefined}
          onOpenMemoryEntry={actions.onOpenMemoryEntry} />
      ) : null}
      {item.message.kind === 'assistant' && item.message.body.trim() ? (
        <MemoryReadsFooter reads={item.message.source.agentMeta?.memoryReads}
          onOpenMemoryEntry={actions.onOpenMemoryEntry}
          companion={Boolean(actions.companion)}
          onOpenCompanionMemory={actions.onOpenMemoryEntry && actions.onOpenCompanionSettings
            ? () => actions.onOpenCompanionSettings?.('memory')
            : undefined} />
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
      ) : companionActionsNode ?? messageActionsNode}
      <MessageActionSheet
        disabledActions={actionBusy ? ['edit', 'rewind', 'delete'] : undefined}
        items={messageMenu}
        onAction={selectMenuAction}
        onClose={() => setActionSheetOpen(false)}
        visible={historyActive && actionSheetOpen}
      />
    </View>
  );

  const companionAvatar = actions.companion && !isUser && item.message.kind === 'assistant'
    && !item.message.systemCardType ? actions.companionAvatar : undefined;
  const rowNode = companionAvatar ? (
    <View style={[styles.companionAvatarRow, actions.companionTurnContinuation && styles.companionContinuedRow]} testID="companion.replyRow">
      <View style={styles.companionAvatarSlot}>
        {actions.companionTurnContinuation ? <View style={styles.companionAvatarPlaceholder} /> : companionAvatar}
      </View>
      <View style={styles.companionAvatarContent}>{messageNode}</View>
    </View>
  ) : isUser && !isBotLetter && !isCollapsedAutomation ? (
    <PaneRightAnchor>{messageNode}</PaneRightAnchor>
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

type ToolDetailActionKey = 'onRetryImageDelivery' | 'onLoadToolInput' | 'onOpenPayload' | 'onResolveRemoteMedia';
type ToolDetailActions = Pick<MessageActions, ToolDetailActionKey>;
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
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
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
  const generatedImagesShownOutside = useContext(GeneratedImagesShownOutsideContext);
  const shownOutside = generatedImagesShownOutside
    ? new Set(generatedImageStepImages(tool.label, tool.secondaryBody).map((image) => image.url))
    : null;
  const processMedia = toolStepPreviewMedia(tool.label, tool.secondaryBody).filter((entry) => !shownOutside?.has(entry.url));
  const backgroundCall = tool.agentTaskStatus === 'failed' && tool.source?.role === 'tool_use'
    && tool.toolResultIsError !== true && !row.hasError
    ? parseMessageToolUse(tool.source) : null;
  const failedBackgroundBash = backgroundCall !== null && !backgroundCall.mcpToolName && !backgroundCall.acp
    && backgroundBashResultIndicatesRunning(backgroundCall.toolName, backgroundCall.input, tool.secondaryBody);
  return (
    <ToolActivityRow node={node} label={row.label} status={row.status} hasError={row.hasError} repeatCount={repeatCount}
      blockId={`toolrow-${rowKey ?? tool.key}`} hasDetails={hasDetails}
      preview={failedBackgroundBash || processMedia.length ? [
        ...(failedBackgroundBash ? [<Text key="background-bash-failed"
          style={[styles.toolRowDetailText, { color: colors.errorText }]}
          testID="message.backgroundBashFailed">{t('message.renderer.statusBackgroundTaskFailed')}</Text>] : []),
        ...processMedia.map((entry) => (
        <MediaPreview key={entry.url} label={mediaLabel({ ...entry, previewable: false })}
          layout={contentLayout} media={{ ...entry, previewable: false }}
          onOpen={actions.onOpenPayload ? () => actions.onOpenPayload!(buildMediaPayload(
            { ...entry, previewable: false }, mediaLabel({ ...entry, previewable: false }),
          )) : undefined}
          onOpenAudioPayload={actions.onOpenPayload}
          onResolveRemoteMedia={actions.onResolveRemoteMedia}
          variant={entry.kind === 'image' ? 'attachment' : 'card'} />
        )),
      ] : undefined}>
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
  const pendingRef = useRef(false);

  useEffect(() => () => {
    requestSeqRef.current += 1;
    pendingRef.current = false;
  }, []);

  const openFullInput = useCallback(() => {
    if (!actions.onLoadToolInput || !actions.onOpenPayload || pendingRef.current) return;
    pendingRef.current = true;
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
    }).finally(() => {
      if (requestSeqRef.current === requestSeq) pendingRef.current = false;
    });
  }, [actions, projection, t]);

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

function buildAgentTaskMeta(model: AgentTaskCardModel, sourceLabel: string, modelLabel?: string): string[] {
  const reported = subagentActivityLabelKey(model.reportedActivity);
  const parts: string[] = [sourceLabel, reported ? i18n.t(reported) : agentTaskStatusLabel(model.status)];
  if (modelLabel) parts.push(modelLabel);
  if (typeof model.totalTokens === 'number') parts.push(`${formatCompactTokens(model.totalTokens)} tokens`);
  if (typeof model.toolUses === 'number') parts.push(i18n.t('message.renderer.toolUseCount', { n: model.toolUses }));
  if (typeof model.durationMs === 'number') parts.push(formatLocalizedDuration(model.durationMs));
  return parts;
}

const PI_SUBAGENT_MAX_TASKS_PER_CALL = 8;

function piRequestedTaskCount(
  item: MobileAgentTaskItem,
  tool: ReturnType<typeof parseMessageToolUse> | undefined,
  sessionAgentKind: MessageActions['sessionAgentKind'],
): number | undefined {
  if ((item.update?.provider ?? sessionAgentKind) !== 'pi' || tool?.toolName !== 'subagent' || tool.acp || tool.mcpToolName) return;
  const source = item.toolCall?.source;
  if (source?.agentMeta?.remoteContentTruncated === true) return;
  const isComplete = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
    && !Array.isArray(value) && !('__deviceLinkTruncated' in value);
  const { input } = tool;
  if (!isComplete(source?.content) || !isComplete(input)) return;
  if (input.action !== undefined && input.action !== 'run') return;
  const { tasks } = input;
  if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > PI_SUBAGENT_MAX_TASKS_PER_CALL) return;
  const listed = tasks.every((task) => isComplete(task)
    && [task.agent, task.task].every((value) => typeof value === 'string' && value.trim()));
  return listed ? tasks.length : undefined;
}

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
      result: item.toolCall?.secondaryBody,
      persistedStatus: item.toolCall?.agentTaskStatus,
    }),
    [item.toolCall, item.update, tool],
  );
  const requestedTaskCount = piRequestedTaskCount(item, tool, actions.sessionAgentKind);
  const reportedModel = item.update?.model;
  const input = tool?.input;
  const collabReceivers = item.update?.provider === 'codex' && tool?.toolName.startsWith('collab:')
    && !tool.acp && !tool.mcpToolName && input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>).receiverThreadIds : undefined;
  const hasMultipleReceivers = (item.update?.receiverThreadIds?.length ?? 0) > 1
    || (Array.isArray(collabReceivers) && new Set(collabReceivers.filter(
      (id): id is string => typeof id === 'string' && !!id.trim(),
    ).map(id => id.trim())).size > 1);
  const modelName = !requestedTaskCount && !hasMultipleReceivers
    && typeof reportedModel === 'string' ? reportedModel.trim() : '';
  const modelLabel = modelName ? `${t('message.systemCard.modelLabel')}: ${modelName}` : t('message.usageCost.unknownModel');
  const isCommand = item.update?.taskType === 'local_bash';
  const isWorkflow = item.update?.taskType === 'local_workflow';
  const isSubagent = !isCommand && !isWorkflow;
  const sourceLabel = isCommand ? t('message.renderer.backgroundCommand')
    : isWorkflow ? t('message.renderer.workflow') : AGENT_TASK_PROVIDER_LABEL[model.provider];
  const title = !isSubagent
    ? (isWorkflow ? item.update?.workflowName : undefined) ?? model.title ?? sourceLabel
    : model.title
      ? `${t('message.renderer.subagent')} · ${model.title}`
      : t('message.renderer.subagentTaskTitle');
  const subtitle = buildAgentTaskMeta(model, sourceLabel, isSubagent ? modelLabel : undefined).join(' · ');
  const LeadingIcon = isCommand ? SquareTerminal : isWorkflow ? Workflow : Bot;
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
    requestedTaskCount
    || model.description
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
      leadingIcon={<LeadingIcon color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      trailingMeta={subagentActivityLabelKey(model.reportedActivity) ? undefined : <AgentTaskStatusIcon status={model.status} />}
      layout={layout}
      variant="card"
      footer={isSubagent && detailProvider && runAlias && actions.onOpenSubagent ? (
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
      {isSubagent ? <Text selectable style={styles.detailText} testID="message.agentTaskModel">{modelLabel}</Text> : null}
      {hasDetails ? (
        <View style={[styles.stackSmall, { gap: layout.stackSmallGap }]}>
          {requestedTaskCount ? (
            <Text style={styles.detailText}>
              {t('message.renderer.subagentRequestedCount', { count: requestedTaskCount })}
            </Text>
          ) : null}
          {model.description ? (
            <Text style={styles.detailText}>{model.description}</Text>
          ) : null}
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

function TeammateProcessCard({ item, actions }: { item: MobileWorkGroupItem; actions: MessageActions;
}) {
  const title = useTeammateElapsedTitle(item.isStreaming === true, item.startedAtMs, item.durationMs);
  const attentionLabel = useContext(CompanionChatContext).attention;
  const pinned = useMemo(() => countRunningAgentTasks(item.children) > 0, [item.children]);
  return (
    <TeammateProcess id={item.key} compact={actions.companion} running={item.isStreaming} pinned={pinned}
      title={(item.isStreaming && attentionLabel) || title}>
    {(expanded) => <TeammateProcessContents item={item} actions={actions} expanded={expanded} />}
  </TeammateProcess>
  );
}

function TeammateProcessContents({ item, actions, expanded }: { item: MobileWorkGroupItem; actions: MessageActions; expanded: boolean;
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
  const segments = useMemo(() => segmentTeammateWork(flattened.leaves,
        (child) => child.type === 'thinking' || child.type === 'tool_group'), [flattened.leaves]);
  const runningTasks = useMemo(() => segments.filter((segment) => segment.kind === 'content'
    && isRunningAgentTaskItem(segment.item)).map((segment) => segment.key), [segments]);
  const pinnedKeysRef = useRef<readonly string[]>([]);
  const pinnedKeys = expanded ? [] : runningTasks.length ? runningTasks : pinnedKeysRef.current;
  useLayoutEffect(() => { pinnedKeysRef.current = pinnedKeys; });
  const showsDetails = pinnedKeys.length === 0;
  const visible = showsDetails ? segments : segments.filter((segment) => pinnedKeys.includes(segment.key));
  const loadersRef = useRef(flattened.loaders);
  loadersRef.current = flattened.loaders;
  const loaderKey = flattened.loaders.map((loader) => `${loader.owner}:${loader.key}`).join('|');
  useLayoutEffect(() => {
    if (!showsDetails) return;
    const loaders = loadersRef.current;
    const releases = loaders.map((loader) => {
      if (loader.setVisible) return loader.setVisible(true, false);
      if (!loader.expanded) loader.toggle();
      return undefined;
    });
    return () => releases.forEach((release) => release?.());
  }, [loaderKey, showsDetails]);
  const childActions = useMemo(() => ({ ...actions, companionAvatar: undefined, intermediateProcess: true }), [actions]);
  return (
    <>
    {visible.map((segment, index) => segment.kind === 'content'
      ? (
          <RenderItemView key={segment.key} item={segment.item} actions={childActions} />
        ) : (
          <TeammateProcessActivities key={segment.key} id={`${item.key}:${segment.key}`} items={segment.items} actions={childActions}
          streaming={item.isStreaming === true && index === visible.length - 1} last={index === visible.length - 1} />),
      )}
    {showsDetails && !item.isStreaming && flattened.loaders.some(isFirstHistoryDetailLoad) && (
          <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
        )}
    {showsDetails && flattened.loaders.filter((loader) => loader.failed).map((loader) => (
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

function collectMobileFoldImages(
  children: MobileWorkGroupItem['children'], deferred: MobileWorkGroupItem['deferred'],
): ProcessMediaRef[] {
  return [
    ...(deferred?.images ?? []),
    ...children.flatMap((child): ProcessMediaRef[] => {
      if (child.type === 'work_group') return collectMobileFoldImages(child.children, child.deferred);
      return child.type === 'tool_group' ? child.tools.flatMap((tool) => deferred?.imageCallIds?.has(tool.source.clientId)
        ? [] : commandStepImages(tool.secondaryBody)) : [];
    }),
  ];
}

function WorkGroupCard({
  item,
  actions,
  onExpandSummary,
  focusExpandKey = null,
}: {
  item: MobileWorkGroupItem;
  actions: MessageActions & { firstUserMessageClientId?: string };
  onExpandSummary?: () => void;
  focusExpandKey?: string | null;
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
  const summary = item.key.startsWith('work-summary-');
  const rhythm = useMemo(() => (summary ? mobileWorkFoldRhythm(item.children) : ''), [summary, item.children]);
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
  const hostLines = isStreaming ? item.deferred?.lines : undefined;
  const lines = useMemo(() => hostLines && pickLiveWorkPreview(hostLines), [hostLines]);
  const lineMode = lines !== undefined;
  const deferredRef = useRef(item.deferred);
  deferredRef.current = item.deferred;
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
  const childActions = useMemo(() => actions.companion && actions.companionAvatar
    ? { ...actions, companionAvatar: undefined } : actions, [actions]);
  const hasRunningTools = item.hasRunningTools === true;
  const showRunningInDetails = isStreaming || hasRunningTools;
  const activityProjection = useMemo(
    () =>
      expanded
      ? projectMobileWorkActivities(item.children, showRunningInDetails)
      : null,
    [expanded, showRunningInDetails, item.children],
  );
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
  const lastFocusExpandKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusExpandKey) {
      lastFocusExpandKeyRef.current = null;
      return;
    }
    if (focusExpandKey === lastFocusExpandKeyRef.current) return;
    lastFocusExpandKeyRef.current = focusExpandKey;
    if (!expanded && !liveHeadless) {
      onToggle();
    }
  }, [expanded, focusExpandKey, liveHeadless, onToggle]);
  const releaseTurnTopAnchor = useContext(TurnTopAnchorReleaseContext);
  const disclosureKey = `work-group:${item.key}`;
  useEffect(() => () => releaseTurnTopAnchor?.(null, disclosureKey), [disclosureKey, releaseTurnTopAnchor]);
  const expandSummaryFromPreview = useCallback(() => {
    releaseTurnTopAnchor?.(true, disclosureKey);
    onToggle();
  }, [disclosureKey, onToggle, releaseTurnTopAnchor]);
  const onActivatePreview = useCallback(() => {
    releaseTurnTopAnchor?.(liveHeadless || !detailExpanded, disclosureKey);
    if (!liveHeadless) {
      onToggle();
      return;
    }
    if (!detailExpanded) onToggle();
    onExpandSummary();
  }, [detailExpanded, disclosureKey, liveHeadless, onExpandSummary, onToggle, releaseTurnTopAnchor]);
  const pluginWork = actions.companionPluginWork?.get(item.key);
  const holdLines = expanded && item.deferred?.awaitingDetails === true && !!lines?.length;
  const foldedChildren = useMemo(
    () => (tailCount > 0 ? item.children.slice(0, item.children.length - tailCount) : item.children),
    [item.children, tailCount],
  );
  const runningToolSteps = useMemo(() => {
    if (expanded || liveHeadless || !hasRunningTools || lines?.length || liveActivities.length) return [];
    const projected = projectRunningMobileToolActivities(foldedChildren);
    if (projected.length > 0) return projected;
    return collectDeferredRunningMobileToolLines(foldedChildren, summary ? undefined : item.deferred);
  }, [expanded, liveHeadless, hasRunningTools, lines, liveActivities.length, foldedChildren, summary, item.deferred]);
  const previewSteps = lines?.length ? lines : (liveActivities.length ? liveActivities : runningToolSteps);
  const visibleSteps = expanded && !holdLines ? activityProjection?.activities : previewSteps;
  const timeline = useMemo(() => projectWorkTimeline(visibleSteps ?? [], showRunningInDetails), [visibleSteps, showRunningInDetails]);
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
  if (liveHeadless) {
    return lineRows || pluginHeader ? <>{pluginHeader}{lineRows}</> : null;
  }
  const foldImages = !isStreaming && !actions.companion
    ? latestWorkFoldImages(collectMobileFoldImages(foldedChildren, item.deferred)) : [];
  const foldImageTileHeight = userImageTileHeight(foldImages.length);
  const imageRow = foldImages.length > 0 ? (
    <AttachmentImageRow align="left" tileHeight={foldImageTileHeight} testID="message.workFoldImages">
      {foldImages.map((image) => {
        const media = { ...image, previewable: false };
        return (
          <MediaPreview key={image.url} label={mediaLabel(media)} layout={contentLayout} media={media}
            onOpen={actions.onOpenPayload ? () => actions.onOpenPayload!(buildMediaPayload(media, mediaLabel(media))) : undefined}
            onResolveRemoteMedia={actions.onResolveRemoteMedia} variant="attachment" tileHeight={foldImageTileHeight} />
        );
      })}
    </AttachmentImageRow>
  ) : null;
  const tailRows = tailCount > 0 ? (
    <View style={styles.stackSmall} testID="message.workFoldTail">
      {item.children.slice(item.children.length - tailCount).map((child) => (child.type === 'work_group'
        ? <WorkGroupCard key={child.key} item={child} actions={childActions} focusExpandKey={focusExpandKey} onExpandSummary={isStreaming ? expandSummaryFromPreview : undefined} />
        : <RenderItemView key={child.key} item={child} actions={childActions} focusExpandKey={focusExpandKey} />))}
    </View>
  ) : null;
  const stepsAndTail = runningToolSteps.length > 0 && tailRows ? (
    <>
      {lineRows}
      {tailRows}
    </>
  ) : (tailRows ?? lineRows);
  const collapsedBody = imageRow && stepsAndTail
    ? <View style={styles.stackSmall}>{imageRow}{stepsAndTail}</View>
    : (imageRow ?? stepsAndTail);
  return (
    <>
      {pluginHeader}
      <FoldablePanel
        chevronPosition={header.chevronPosition}
        disclosureKey={disclosureKey}
        chevronSize={header.chevronSize}
        controlledExpanded={expanded}
        collapsedBody={collapsedBody}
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
            {isFirstHistoryDetailLoad(item.deferred) && (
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
              return <RenderItemView key={child.key} item={child} actions={childActions} focusExpandKey={focusExpandKey} />;
            })}
          </View>
        )}
      </FoldablePanel>
    </>
  );
}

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
  const releaseTurnTopAnchor = useContext(TurnTopAnchorReleaseContext);
  const disclosureKey = `work-thinking:${item.key}`;
  useEffect(() => () => releaseTurnTopAnchor?.(null, disclosureKey), [disclosureKey, releaseTurnTopAnchor]);
  const handleToggle = useCallback(() => {
    releaseTurnTopAnchor?.(!expanded, disclosureKey);
    toggleExpanded();
  }, [disclosureKey, expanded, releaseTurnTopAnchor, toggleExpanded]);
  const [measuredLineCount, setMeasuredLineCount] = useRecyclingState(1);
  const rawContent = item.message.body.trim();
  const canExpand = rawContent.includes('\n') || measuredLineCount > 1;
  return (
    <Pressable
      accessibilityLabel={expanded ? t('message.renderer.collapseThinking') : t('message.renderer.expandThinking')}
      accessibilityRole="button"
      accessibilityState={{ expanded: canExpand ? expanded : undefined, selected: node?.live || undefined }}
      disabled={!canExpand}
      onPress={canExpand ? handleToggle : undefined}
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
          {isFirstHistoryDetailLoad(deferred) ? (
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
  disclosureKey: controlledDisclosureKey,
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
  blockId?: string;
  disclosureKey?: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
  collapsedBody?: ReactNode;
  controlledExpanded?: boolean;
  defaultExpanded?: boolean;
  layout: MessageHierarchyLayout;
  variant: 'plain' | 'card';
  footer?: ReactNode;
  testID?: string;
  leadingIcon?: ReactNode;
  trailingMeta?: ReactNode;
  heading?: ReactNode;
  afterChevron?: ReactNode;
  onControlledToggle?: () => void;
  chevronSize?: number;
  chevronPosition?: 'leading' | 'trailing';
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [rememberedExpanded, toggleRememberedExpanded] = useFoldableExpandedState(blockId, defaultExpanded);
  const [recycledLocalExpanded, setRecycledLocalExpanded] = useRecyclingState(defaultExpanded);
  const localExpanded = blockId ? rememberedExpanded : recycledLocalExpanded;
  const toggleLocalExpanded = useCallback(
    () => setRecycledLocalExpanded((value) => !value),
    [setRecycledLocalExpanded],
  );
  const releaseTurnTopAnchor = useContext(TurnTopAnchorReleaseContext);
  const instanceKey = useId();
  const disclosureKey = controlledDisclosureKey ?? `foldable:${blockId ?? instanceKey}`;
  useEffect(() => () => releaseTurnTopAnchor?.(null, disclosureKey), [disclosureKey, releaseTurnTopAnchor]);
  const expanded = controlledExpanded ?? localExpanded;
  const rawToggleExpanded = onControlledToggle
    ?? (blockId ? toggleRememberedExpanded : toggleLocalExpanded);
  const toggleExpanded = useCallback(() => {
    releaseTurnTopAnchor?.(!expanded, disclosureKey);
    playHaptic('selection');
    rawToggleExpanded();
  }, [disclosureKey, expanded, rawToggleExpanded, releaseTurnTopAnchor]);
  const headerLayoutStyle = variant === 'plain'
    ? styles.foldHeaderPlain
    : {
      gap: layout.foldHeaderGap,
      minHeight: layout.foldHeaderMinHeight,
      paddingHorizontal: layout.foldHeaderPaddingHorizontal,
      paddingVertical: layout.foldHeaderPaddingVertical,
    };
  const foldBodyStyle = [
    styles.foldBody,
    variant === 'plain'
      ? styles.foldBodyPlain
      : {
        paddingBottom: layout.foldBodyPaddingBottom,
        paddingHorizontal: layout.foldBodyPaddingHorizontal,
      },
  ];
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
      {variant === 'plain' || !footer ? footer : <View style={foldBodyStyle}>{footer}</View>}
      {expanded ? (
        <FoldBodyReveal style={foldBodyStyle}>
          {children}
        </FoldBodyReveal>
      ) : collapsedBody ? (
        <View style={foldBodyStyle}>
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

const agentSwitchEngineLabel = mobileAgentLabelFromUnknown;

const ENGLISH_HANDOFF_TERMINATOR_TAIL = "; the user's new message follows ==";

function isEnglishSourceHandoff(handoff: string): boolean {
  return handoff.trimEnd().endsWith(ENGLISH_HANDOFF_TERMINATOR_TAIL);
}

function MobileAgentSwitchCard({ data }: { data?: Record<string, unknown> }) {
  const directory = useContext(TurnModelProvidersContext);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [expanded, setExpanded] = useRecyclingState(false);
  const engineFallback = t('models.pluginEngines.genericName');
  const from = agentSwitchEngineLabel(data?.fromAgentKind, data?.fromEngineName, engineFallback);
  const to = agentSwitchEngineLabel(data?.toAgentKind, data?.toEngineName, engineFallback);
  const rawToModel = typeof data?.toModel === 'string' ? data.toModel : '';
  const toModel = data?.toAgentKind === 'acp' && rawToModel === 'default'
    ? t('models.pluginEngines.defaultModel')
    : rawToModel;
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const coverageKey = handoffCoverageKey(data);
  const resumed = data?.resumed === true;
  const [details, setDetails] = useRecyclingState(false);
  const total = data?.handoffWorkLedgerCount;
  const showWorkLog = typeof total === 'number' && Number.isSafeInteger(total) && total > 0;
  const modelOnly = data?.modelOnly === true;
  const sameSource = modelOnly && data.fromProviderId === data.toProviderId
    && data.fromProviderDeviceId === data.toProviderDeviceId;
  const shortFrom = sameSource && typeof data.fromModel === 'string' ? formatModelShortLabel(data.fromModel) : '';
  const shortTo = sameSource ? formatModelShortLabel(rawToModel) : '';
  const label = !modelOnly
    ? formatAgentSwitchLocationLabel(data, (key, options) => t(key, options))
      ?? t('message.renderer.agentSwitchLabel', { from, to })
    : shortFrom && shortTo && shortFrom !== shortTo
      ? `${shortFrom} → ${shortTo}`
      : formatTurnModelChange(data, directory.providers, directory.deviceId);
  const modelLabel = modelOnly ? '' : toModel;
  const historyLabel = !coverageKey && (resumed || data?.nativeHistory === 'fallback')
    ? t(data?.nativeHistory === 'fallback' ? 'message.renderer.sessionFallbackPill' : 'message.renderer.sessionResumedPill')
    : '';
  const detailTitle = coverageKey ? t('message.renderer.handoffContentTitle') : isEnglishSourceHandoff(handoff)
    ? t('message.renderer.handoffContentDescEnglishSource')
    : t('message.renderer.handoffContentDesc');
  const accessibilityLabel = [label, modelLabel, historyLabel, coverageKey ? t(coverageKey) : ''].filter(Boolean).join(' · ');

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
          {showWorkLog ? (
            <Text style={styles.agentSwitchCoverage}>{t('message.renderer.workLogSize', { total })}</Text>
          ) : null}
          {showWorkLog ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={detailTitle}
              accessibilityState={{ expanded: details }}
              onPress={() => setDetails(value => !value)}
              hitSlop={spacing.xs}
              style={styles.agentSwitchDetailsButton}
            >
              {details
                ? <ChevronDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                : <ChevronRight color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />}
              <Text style={styles.agentSwitchDetailsLabel}>{detailTitle}</Text>
            </Pressable>
          ) : <Text style={styles.agentSwitchHandoffTitle}>{detailTitle}</Text>}
          {!showWorkLog || details ? <Text selectable style={styles.agentSwitchHandoffText}>{handoff}</Text> : null}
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
  if (type === 'agent-switch') return <MobileAgentSwitchCard data={data} />;
  if (type === 'input-handoff') return <InputHandoffRecordRow data={data} />;
  if (type === 'plugin-model-route') return <MobilePluginModelRouteRow data={data} />;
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

function MobilePluginModelRouteRow({
  data,
}: {
  data?: Record<string, unknown>;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const [expanded, setExpanded] = useRecyclingState(false);
  const view = formatMobilePluginModelRouteCard(data);
  if (!view) return null;
  const Icon = view.kind === 'kept' ? Info : view.kind === 'model-group' ? Sparkles : Plug;
  const accessibilityLabel = view.reason ? `${view.fullTitle} · ${view.reason}` : view.fullTitle;
  return (
    <View style={styles.pluginModelRouteRow} testID="message.systemCard.plugin-model-route">
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        hitSlop={{ top: spacing.xs, bottom: spacing.xs }}
        onPress={() => setExpanded((value) => !value)}
        style={({ pressed }) => [styles.pluginModelRouteHeader, pressed && styles.pressed]}
      >
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={styles.pluginModelRouteIconSlot}
        >
          <Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
        </View>
        <Text style={styles.pluginModelRouteSummary} numberOfLines={1} ellipsizeMode="tail">
          {view.summaryPrefix}
          <Text style={styles.pluginModelRouteHighlight}>{view.summaryHighlight}</Text>
        </Text>
        {expanded ? (
          <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
        ) : (
          <ChevronRight color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
        )}
      </Pressable>
      {expanded ? (
        <View style={styles.pluginModelRouteDetail}>
          <Text selectable style={styles.pluginModelRouteDetailTitle}>{view.fullTitle}</Text>
          {view.reason ? (
            <Text selectable style={styles.pluginModelRouteDetailBody}>{view.reason}</Text>
          ) : null}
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

function OrcaCollabCard({ card, screenWidth, blockKey }: {
  card: OrcaCollabCardModel; screenWidth?: number; blockKey: string;
}) {
  const { accountGeneration } = useAuth();
  const [expanded, toggleExpanded] = useFoldableExpandedState(
    `orca-expanded-${JSON.stringify([accountGeneration, blockKey, card.variant])}`, false,
  );
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const body = card.body && card.body.trim() ? card.body : null;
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

function MarkdownWebViewBlock({ children, shown, kind }: {
  children: ReactNode;
  shown: boolean;
  kind: 'math' | 'mermaid';
}) {
  const rowActive = useContext(MessageHeavyContentVisibilityContext);
  const { ref, onLayout, visible } = useMarkdownBlockViewport(rowActive, shown);
  if (!ref && kind === 'math') return children;
  return (
    <View ref={ref} onLayout={onLayout} testID={kind === 'mermaid' ? 'message.mermaidPreviewButton' : undefined}>
      <MessageHeavyContentVisibilityContext.Provider value={rowActive || visible}>
        {children}
      </MessageHeavyContentVisibilityContext.Provider>
    </View>
  );
}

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

function CompanionCardMarkdown({ text, actions, messageKey }: { text: string; actions: MessageActions; messageKey: string;
}) {
  const layout = useMemo(() => buildMessageContentLayout({ screenWidth: actions.screenWidth }), [actions.screenWidth]);
  return (
    <MarkdownBody renderRichAnswers markdownImageCacheKey={messageKey} layout={layout} text={text} selectable
    onOpenPayload={actions.onOpenPayload} onOpenSessionLink={actions.onOpenSessionLink} />
  );
}

function MarkdownBodyBase({
  renderRichAnswers,
  richNodeVisible = true,
  androidTableSelection = false,
  tableFallbackBackground,
  richStateKey,
  allowIosUITextView = true,
  codeCopyEnabled = true,
  boundTextRuns = false,
  publicMediaOnly = false,
  groupExternalLinks,
  inlineAttachmentIds,
  onOpenInlineAttachment,
  markdownImageCacheKey,
  layout,
  onOpenPayload,
  onOpenSessionLink,
  pinContentWidth = false,
  selectable: selectionAllowed,
  streaming,
  svgPreview = true,
  text,
}: {
  richNodeVisible?: boolean;
  androidTableSelection?: boolean;
  tableFallbackBackground?: ViewStyle['backgroundColor'];
  renderRichAnswers?: boolean;
  publicMediaOnly?: boolean;
  groupExternalLinks?: 'interactive' | 'static';
  inlineAttachmentIds?: ReadonlySet<string>;
  onOpenInlineAttachment?: (attachmentId: string) => void;
  richStateKey?: string;
  allowIosUITextView?: boolean;
  boundTextRuns?: boolean;
  markdownImageCacheKey?: string;
  layout: MessageContentLayout;
  onOpenPayload?: (payload: MessagePayload) => void;
  onOpenSessionLink?: (url: string) => void;
  pinContentWidth?: boolean;
  codeCopyEnabled?: boolean;
  selectable?: boolean;
  streaming?: boolean;
  svgPreview?: boolean;
  text: string;
}) {
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const tableSurface = useMemo(
    () => wallpaperTableSurface(wallpaper, colors, mode, paperAppearance),
    [wallpaper, colors, mode, paperAppearance],
  );
  const { t } = useTranslation();
  const styles = useMessageReadingStyles();
  const chatFilePathContext = useContext(ChatFilePathContext);
  const resolveMarkdownMedia = useContext(MarkdownRemoteMediaContext);
  const measuresSettledWidth = pinContentWidth && Platform.OS === 'ios';
  const useRowState = useRowStateHook();
  const paneContentWidth = useContext(PaneContentWidth);
  const [measuredBody, setMeasuredBody] = useRowState({ width: 0, pane: paneContentWidth });
  const contentWidth = measuredBody.width && paneContentWidth !== undefined && measuredBody.pane !== undefined
    ? measuredBody.width + paneContentWidth - measuredBody.pane : measuredBody.width;
  const [nativeBodySize, setNativeBodySize] = useRowState({ width: 0, height: 0 });
  const [tableReadyRevision, setTableReadyRevision] = useRowState<string | null>(null);
  const [tableFailedRevision, setTableFailedRevision] = useRowState<string | null>(null);
  const bodyInstance = useId();
  const documentKey = richStateKey ?? markdownImageCacheKey ?? bodyInstance;
  const handleSettledWidthLayout = useCallback((event: LayoutChangeEvent) => {
    if (!measuresSettledWidth) return;
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setMeasuredBody((current) => {
      const width = nextSettledContentWidth(current.width, nextWidth);
      return width === current.width && current.pane === paneContentWidth ? current : { width, pane: paneContentWidth };
    });
  }, [measuresSettledWidth, paneContentWidth, setMeasuredBody]);
  const pinSettledWidth = measuresSettledWidth && contentWidth > 0;
  const textWidthKey = paneContentWidth !== undefined ? 'pane' : pinSettledWidth ? contentWidth : 'hug';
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
    const result = parseMessageMarkdown(text, markdownParseRef.current);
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
  useEffect(() => {
    if (!streaming && !markdownParse.cached) rememberMobileMarkdownDocument(text, markdownParse.result);
  }, [markdownParse, streaming, text]);
  const parsedBlocks = markdownParse.result.blocks;
  const blocks = useMemo(
    () => (svgPreview ? parsedBlocks : svgFenceBlocksAsCode(parsedBlocks)),
    [parsedBlocks, svgPreview],
  );
  const measureTableBootstrap = Platform.OS === 'android' && androidTableSelection;
  const tableCandidate = measureTableBootstrap && selectionAllowed === true && !streaming
    && text.length <= ANDROID_TABLE_DOCUMENT_MAX_UTF16_LENGTH
    && blocks.some(block => block.type === 'table') && supportsTableMessageDocument(blocks);
  const documentRevision = useMemo(
    () => (tableCandidate ? JSON.stringify([documentKey, text]) : ''),
    [tableCandidate, documentKey, text],
  );
  const currentDocumentRevision = useRef(documentRevision);
  useLayoutEffect(() => { currentDocumentRevision.current = documentRevision; }, [documentRevision]);
  const linkActivation = useMarkdownLinkActivation(tableCandidate, documentRevision);
  const tableFailed = documentRevision !== '' && tableFailedRevision === documentRevision;
  const mountTableDocument = tableCandidate && !tableFailed && nativeBodySize.width > 0
    && nativeBodySize.height > 0 && nativeBodySize.height <= ANDROID_TABLE_DOCUMENT_MAX_HEIGHT;
  const showTableDocument = mountTableDocument && documentRevision !== '' && tableReadyRevision === documentRevision;
  const tableDocumentStyle: ViewStyle | undefined = !showTableDocument
    ? { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, overflow: 'hidden' }
    : pinContentWidth ? undefined : {
      width: Math.max(nativeBodySize.width, layout.markdownTableAvailableWidth), maxWidth: '100%',
    };
  const selectable = selectionAllowed;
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
  const paragraphUsesIosTextView = allowIosUITextView || hasNestedLists;
  const managedImagePreviewUrl = useCallback((url: string) => !publicMediaOnly && resolveMarkdownMedia
    ? mobileMarkdownManagedImagePreviewUrl(
      url, chatFilePathContext?.workdir, markdownImageCacheKey,
      chatFilePathContext?.remoteHostId, chatFilePathContext?.sessionId,
    ) : null, [chatFilePathContext, markdownImageCacheKey, publicMediaOnly, resolveMarkdownMedia]);
  const imageRendersPreview = useCallback((inline: Extract<MobileMarkdownInline, { type: 'image' }>) =>
      isMobileMarkdownImageDirectUrl(inline.url) || managedImagePreviewUrl(inline.url) !== null, [managedImagePreviewUrl]);
  const inlinesSelectable = useCallback((inlines: readonly MobileMarkdownInline[]) => (
      selectable === true
    && !inlines.some((inline) => inline.type === 'image' && imageRendersPreview(inline))
  ), [imageRendersPreview, selectable]);
  const openMarkdownImage = useStableCallback((url: string, alt?: string) => {
    if (!onOpenPayload) return;
    const resolvedUrl = managedImagePreviewUrl(url) ?? mobileMarkdownImageUrlForWorkdir(
      url,
      chatFilePathContext?.workdir,
      markdownImageCacheKey,
      chatFilePathContext?.remoteHostId,
      chatFilePathContext?.sessionId,
    );
    if (!resolvedUrl) return;
    const title = mobileMarkdownImageTitle(resolvedUrl, alt);
    onOpenPayload(buildMediaPayload(
      { kind: 'image', url: resolvedUrl, title, previewable: isMobileMarkdownImageDirectUrl(resolvedUrl) },
      title,
    ));
  });
  const openVideo = useStableCallback((url: string, title: string, kind: 'video') => {
    onOpenPayload?.(buildMediaPayload({ kind, url, title, previewable: false }, title));
  });
  const openMarkdownMedia = onOpenPayload ? openVideo : undefined;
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
        inlineAttachmentIds,
        onOpenInlineAttachment,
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
    [groupExternalLinks, inlineAttachmentIds, onOpenInlineAttachment, onOpenSessionLink, openMarkdownImage, openMarkdownMedia, publicMediaOnly, renderManagedImage, sessionLinkTitles, streaming, styles, t],
  );
  const textRunGroupingOptions = useMemo(() => ({
    ...(Platform.OS === 'android' ? ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS : {}),
    ...(boundTextRuns || hasNestedLists && !allowIosUITextView ? ANDROID_SELECTABLE_TEXT_RUN_GROUPING_OPTIONS : {}),
    includeBlockquotes: Platform.OS === 'android' && selectable === true && blocks.length > 1,
    keepCompactQuotedTextTogether: Platform.OS === 'android' && selectable === true,
    imageRendersPreview,
  }), [allowIosUITextView, blocks.length, boundTextRuns, hasNestedLists, imageRendersPreview, selectable]);
  const groups = useMemo(
    () => groupMobileMarkdownSelectableBlocks(blocks, textRunGroupingOptions),
    [blocks, textRunGroupingOptions],
  );
  const measureSidebarRun = useSidebarTextRuns(renderRichAnswers && !streaming && groups.length > 0
    ? markdownImageCacheKey : undefined);
  const spanFor = useCallback((blockSelectable: boolean, paragraphLayout = false) =>
      (blockSelectable || paragraphLayout) && (allowIosUITextView || paragraphLayout) && Platform.OS === 'ios'
      ? MarkdownSelectableSpan
      : undefined, [allowIosUITextView]);
  const renderTextRunBlock = useCallback((block: MobileMarkdownBlock, leadingGap: boolean): ReactNode => {
    if (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'list_item' && block.type !== 'blockquote') return null;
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
    const marker = mobileMarkdownTextRunMarker(block);
    if (marker) {
      content.push(
        <RunSpan key={`${block.key}:marker`} style={[styles.messageText, styles.markdownListMarkerInline]}>
          {marker}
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
    const key = `${group.key}:${textWidthKey}`;
    const renderRun = (runBlocks: typeof group.blocks, props?: Pick<ComponentProps<typeof MarkdownSelectableText>, 'onLayout' | 'style'>) => (
      <MarkdownSelectableText
        allowIosUITextView={paragraphUsesIosTextView}
        paragraphLayout={hasNestedLists}
        alignmentTextStyles={runBlocks.map((block) => block.type === 'heading'
          ? headingSizeStyle(styles, block.level)
          : styles.messageText)}
        key={key}
        selectable={runSelectable}
        style={props?.style ? [settledTextStyle, props.style] : settledTextStyle}
        testID="message.markdownTextRun"
        onLayout={props?.onLayout}
      >
        {runBlocks.map((block, index) => (
          <MarkdownBlockContent
            key={block.key}
            block={block}
            leadingGap={index > 0 && !block.textRunContinuation}
            renderBlock={renderTextRunBlock}
          />
        ))}
      </MarkdownSelectableText>
    );
    return measureSidebarRun
      ? <SidebarTextRun key={key} id={group.key} blocks={group.blocks} measure={measureSidebarRun}>{renderRun}</SidebarTextRun>
      : renderRun(group.blocks);
  };
  const renderCodeBlock = useMemo(() => codeBlockRenderer({
    allowIosUITextView: allowIosUITextView && !boundTextRuns, copyEnabled: codeCopyEnabled, layout, selectable, spanFor, styles,
  }), [allowIosUITextView, boundTextRuns, codeCopyEnabled, layout, selectable, spanFor, styles]);
  const renderSvgSource = useMemo(() => svgSourceRenderer(renderCodeBlock), [renderCodeBlock]);
  const renderSingleBlock = useCallback((block: MobileMarkdownBlock): ReactNode => {
    const singleBlockAllowsIosUITextView = allowIosUITextView && !boundTextRuns;
    const singleBlockSpanFor = (blockSelectable: boolean) => blockSelectable && singleBlockAllowsIosUITextView
      ? spanFor(blockSelectable)
      : undefined;
    if (block.type === 'mermaid') {
      return (
        <MarkdownWebViewBlock key={block.key} kind="mermaid" shown={richNodeVisible}>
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
        </MarkdownWebViewBlock>
      );
    }
    if (block.type === 'svg') {
      return (
        <SvgFenceBlock
          key={block.key}
          text={block.text}
          renderSource={renderSvgSource}
        />
      );
    }
    if (block.type === 'math') {
      return (
        <MarkdownWebViewBlock key={block.key} kind="math" shown={richNodeVisible}>
          <ViewabilityGatedMathFormula source={block.text} testID="message.mathFormula" />
        </MarkdownWebViewBlock>
      );
    }
    if (block.type === 'code') {
      return renderCodeBlock(block);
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
            task
              ? styles.markdownTaskMarker
              : { minWidth: layout.markdownListMarkerWidth * (styles.messageText.fontSize / typeScale.bodyLarge) },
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
      const columnWidthsFor = (availableWidth: number) => buildMobileMarkdownTableColumnWidths({
        header: block.header,
        rows: block.rows,
        availableWidth,
        minWidth: layout.markdownTableCellMinWidth,
        linkText: groupExternalLinks ? groupExternalLinkText : undefined,
      });
      return (
        <PaneTableBlock
          key={block.key}
          estimatedWidth={layout.markdownTableAvailableWidth}
          style={styles.markdownTableScroll}
          scrollStyle={styles.markdownTableScroll}
          scrollTestID="message.markdownTable"
          footer={codeCopyEnabled && !streaming ? (
            <MarkdownBlockCopyButton kind="table" text={mobileMarkdownTableToTsv(block)} />
          ) : null}
        >
          {availableWidth => {
            const columnWidths = columnWidthsFor(availableWidth);
            return (
              <View style={[styles.markdownTable, tableSurface && { backgroundColor: tableSurface.bodyFill }]}>
                <View style={[styles.markdownTableRow, styles.markdownTableHeaderRow, tableSurface && { backgroundColor: tableSurface.headerFill }]}>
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
            );
          }}
        </PaneTableBlock>
      );
    }
    return (
      <MarkdownSelectableText
        allowIosUITextView={singleBlockAllowsIosUITextView}
        key={`${block.key}:${textWidthKey}`}
        selectable={inlinesSelectable(block.inlines)}
        style={settledTextStyle}
      >
        {renderInlines(block.inlines, singleBlockSpanFor(inlinesSelectable(block.inlines)))}
      </MarkdownSelectableText>
    );
  }, [allowIosUITextView, boundTextRuns, codeCopyEnabled, inlinesSelectable, layout, onOpenPayload, renderCodeBlock, renderInlines, renderSvgSource, richNodeVisible, selectable, settledTextStyle, spanFor, streaming, styles, t, tableSurface, textWidthKey]);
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

const PaneContentWidth = createContext<number | undefined>(undefined);
const PaneTableWidth = createContext<{ row: number; settled: number } | null>(null);

function PaneTableBlock({ estimatedWidth, ...block }: ComponentProps<typeof HorizontalSwipeTableBlock>) {
  const pane = useContext(PaneTableWidth);
  return <HorizontalSwipeTableBlock {...block} estimatedWidth={pane?.row === estimatedWidth ? pane.settled : estimatedWidth} />;
}

function codeBlockRenderer({ allowIosUITextView, copyEnabled, layout, selectable, spanFor, styles }: {
  allowIosUITextView: boolean;
  copyEnabled: boolean;
  layout: MessageContentLayout;
  selectable: boolean | undefined;
  spanFor: (blockSelectable: boolean) => typeof Text | undefined;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (block: { key?: string; language?: string; text: string }): ReactNode => {
    const showCodeCopyButton = copyEnabled && block.text.trim().length > 0;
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
            SpanComponent={spanFor(selectable === true && allowIosUITextView) ?? Text}
            allowIosUITextView={allowIosUITextView}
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
  };
}

function svgSourceRenderer(renderCodeBlock: ReturnType<typeof codeBlockRenderer>) {
  return (svgText: string): ReactNode => renderCodeBlock({ language: 'svg', text: svgText });
}

function clickableInlineStyle(
  styles: ReturnType<typeof makeStyles>,
  onPress: undefined | (() => void),
  base: StyleProp<TextStyle>,
  extra?: StyleProp<TextStyle>,
): StyleProp<TextStyle> {
  return [base, onPress ? underlineDecoration(styles, base, styles.markdownLink) : undefined, extra];
}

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
  bare?: boolean;
  baseStyle?: StyleProp<TextStyle>;
  SpanText: typeof Text;
  styles: ReturnType<typeof makeStyles>;
  streaming?: boolean;
}) {
  const candidate = useMemo(() => classifyChatPathLinkTarget(url), [url]);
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
      plainStyle={baseStyle}
      SpanText={SpanText}
      streaming={streaming}
    />
  );
}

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
    inlineAttachmentIds?: ReadonlySet<string>;
    onOpenInlineAttachment?: (attachmentId: string) => void;
    baseStyle?: StyleProp<TextStyle>;
    keyPrefix?: string;
    onOpenImage?: (url: string, alt?: string) => void;
    renderManagedImage?: (inline: Extract<MobileMarkdownInline, { type: 'image' }>) => ReactNode;
    onOpenMedia?: (url: string, title: string, kind: 'video') => void;
    onOpenPayload?: (payload: MessagePayload) => void;
    onOpenSessionLink?: (url: string) => void;
    publicMediaOnly?: boolean;
    sessionLinkTitles?: Readonly<Record<string, string>>;
    SpanText?: typeof Text;
    streaming?: boolean;
  } = {},
): ReactNode {
  if (inline.marks?.length) {
    return renderInline({ ...inline, marks: undefined }, index, styles, {
      ...ctx,
      baseStyle: [ctx.baseStyle, ...inline.marks.map((mark) => markdownMarkStyle(styles, mark))],
    });
  }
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
      const inlineAttachmentId = parseBotGroupAttachmentLinkHref(inline.url);
      if (inlineAttachmentId) {
        const canOpen = ctx.groupExternalLinks === 'interactive'
          && Boolean(ctx.onOpenInlineAttachment)
          && Boolean(ctx.inlineAttachmentIds?.has(inlineAttachmentId));
        const onPress = canOpen ? () => ctx.onOpenInlineAttachment?.(inlineAttachmentId) : undefined;
        return (
          <SpanText
            key={spanKey(`attachment:${index}:${inlineAttachmentId}`)}
            onPress={onPress}
            style={clickableInlineStyle(styles, onPress, ctx.baseStyle)}
          >
            {inline.text}
          </SpanText>
        );
      }
      const openExternalUrl = () => {
        void Linking.openURL(inline.url).catch(() => undefined);
      };
      if (ctx.groupExternalLinks && /^https?:\/\//i.test(inline.url)) {
        const display = groupExternalLinkDisplay(inline);
        const onPress = ctx.groupExternalLinks === 'interactive' ? openExternalUrl : undefined;
        const style = clickableInlineStyle(styles, onPress, ctx.baseStyle, display.github ? styles.sessionLinkChipText : undefined);
        return onPress ? (
          <GroupExternalLinkSpan key={spanKey(`link:${index}:${inline.url}`)} url={inline.url} SpanText={SpanText} style={style}>
            {display.text}
          </GroupExternalLinkSpan>
        ) : (
          <SpanText key={spanKey(`link:${index}:${inline.url}`)} onPress={onPress} style={style}>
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
      const onPress = openImage && (direct || !ctx.publicMediaOnly)
        ? () => openImage(inline.url, inline.alt)
        : undefined;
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

type MediaPreviewStateHook = <T>(initial: T | (() => T)) => readonly [T, Dispatch<SetStateAction<T>>];

export function AttachmentStrip({
  attachments,
  messageKey,
  clientId,
  getImagePreview,
  align,
  layout,
  onOpen,
  onOpenFile,
  onOpenImage,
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
  onOpenFile?: (index: number) => void;
  onOpenImage?: (index: number) => void;
  onImageError?: (index: number) => void;
  imageReloadKeys?: readonly number[];
  onResolveRemoteMedia?: ResolveRemoteMediaFn;
  usePreviewState?: MediaPreviewStateHook;
  imageRow?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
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
      onOpen={onOpenImage ? () => onOpenImage(index)
        : onOpen ? () => onOpen(buildAttachmentPayload(applySentAttachmentThumbOverlay(item))) : undefined}
      onResolveRemoteMedia={onResolveRemoteMedia}
      onImageError={onImageError ? () => onImageError(index) : undefined}
      variant="attachment"
      tileHeight={tileHeight}
      usePreviewState={usePreviewState}
    />
  ));

  return (
    <View style={[styles.attachmentStrip, alignStyle, { gap: layout.attachmentGap }]}>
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
  const delivered = files.filter(file => file.delivery);
  const cards = [...new Map(item.tools.flatMap((tool) => (tool.cardIds ?? []).map((callId) => ({ callId, sessionId: tool.source.sessionId }))).map((card) => [card.callId, card])).values()];
  if (media.length === 0 && files.length === 0 && cards.length === 0) return null;
  const mediaByCard = new Map<string, NormalizedToolMedia[]>();
  for (const entry of media) if (entry.cardId) mediaByCard.set(entry.cardId, [...(mediaByCard.get(entry.cardId) ?? []), entry]);
  const renderMedia = (entry: NormalizedToolMedia, index: number) => (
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
  );
  return (
    <View
      style={[styles.toolMediaBlock, { gap: contentLayout.attachmentGap }]}
      testID="message.toolMediaBlock"
    >
      {cards.map((card) => (
        <PluginResultCard key={card.callId} {...card} actions={actions}
        anchoredCallIds={cards.filter(candidate => candidate.sessionId === card.sessionId).map(candidate => candidate.callId)}
        excludedUrls={[...urlsShownOutsideCard(item.tools.map((tool) => tool.secondaryBody ?? '')), ...files.map((file) => file.url)]} />))}
      {delivered.length > 0 && <DeliveredFiles key={JSON.stringify(delivered.map(file => file.url))} files={delivered}
        deviceId={actions.onResolveRemoteMedia ? actions.remoteDeviceId : undefined}
        open={openPayload ? file => openPayload(buildFilePayload(file.name ?? file.title, file.url)) : undefined}
        renderThumbnail={(file, size, fallback) => <MediaPreview label={file.title} layout={contentLayout}
          media={{ kind: 'image', url: file.url, title: file.title, previewable: false }}
          onResolveRemoteMedia={actions.onResolveRemoteMedia} thumbnail={{ size, fallback, video: hasVideoCover(file.url) }} />} />}
      {files.filter(file => !file.delivery).map((file) => (
        <FileChip key={file.url} name={file.title} path={file.url} layout={contentLayout}
        onOpen={openPayload ? () => openPayload(buildFilePayload(file.title, file.url)) : undefined}
        insetAudio={insetAudio} onOpenAudioPayload={openPayload} onResolveRemoteMedia={actions.onResolveRemoteMedia} />
      ))}
      {media.filter((entry) => !entry.cardId).map(renderMedia)}
      {[...mediaByCard].map(([callId, entries]) => (
        <MediaMissingFromCard key={callId} callId={callId}
          sessionId={cards.find((card) => card.callId === callId)?.sessionId
            ?? item.tools.find((tool) => tool.media?.some((entry) => entry.cardId === callId))?.source.sessionId
            ?? item.tools[0].source.sessionId}
          deviceId={actions.remoteDeviceId} media={entries} render={renderMedia} />
      ))}
    </View>
  );
}

function MediaMissingFromCard({ callId, sessionId, deviceId, media, render }: {
  callId: string; sessionId: string; deviceId: string | undefined; media: NormalizedToolMedia[];
  render: (entry: NormalizedToolMedia, index: number) => ReactNode;
}) {
  const { blocks, error, hidden, offline } = usePluginResultCard(deviceId, sessionId, callId);
  if (blocks && !hidden) return <>{media.filter((entry) => !pluginCardShowsUrl(blocks, entry.url)).map(render)}</>;
  return hidden || error || offline || !deviceId ? <>{media.map(render)}</> : null;
}

function PluginResultCard({ callId, sessionId, excludedUrls, actions, anchoredCallIds = [] }: {
  callId: string; sessionId: string; excludedUrls: string[]; actions: MessageActions; anchoredCallIds?: readonly string[];
}) {
  const { blocks, error, retry, hidden, offline, spawnCallIds = [] } = usePluginResultCard(actions.remoteDeviceId, sessionId, callId, false, true);
  const layout = buildMessageContentLayout({ screenWidth: actions.screenWidth });
  const styles = useMessageReadingStyles();
  const { t } = useTranslation();
  if (hidden) return null;
  const mailCard = blocks?.some((block) => block.primitive === 'plugin-card-actions'
    && !!((block.data as { mail?: unknown; legacyMail?: unknown } | undefined)?.mail || (block.data as { legacyMail?: unknown } | undefined)?.legacyMail));
  const controlsText = !mailCard && actions.remoteDeviceId && blocks?.some((block) => block.primitive === 'plugin-card-actions')
    ? blocks.find((block) => block.id === 'text' && block.primitive === 'markdown') : undefined;
  return (
    <>
    <View style={mailCard ? styles.toolMediaBlock : styles.pluginResultCard} testID="message.pluginResultCard">
    {pluginCardSections(blocks?.filter((block) => block !== controlsText) ?? [], excludedUrls).map((section) => {
      if (section.kind === 'images') return (
        <PluginCardImageGrid key={section.key} urls={section.urls}
          label={(index) => `${payloadMediaKindLabel('image')} ${index + 1}/${section.urls.length}`}
          open={actions.onOpenPayload ? (url) => {
            const media = { kind: 'image' as const, url, previewable: false };
            actions.onOpenPayload!(buildMediaPayload(media, mediaLabel(media)));
          } : undefined}
          renderThumbnail={(url) => {
            const media = { kind: 'image' as const, url, previewable: false };
            return (
              <MediaPreview label={mediaLabel(media)} layout={layout} media={media}
                onResolveRemoteMedia={actions.onResolveRemoteMedia}
                thumbnail={{ size: '100%', video: false, fallback: (
                  <View style={[styles.attachmentImagePending, styles.attachmentImageFallback, { height: '100%', width: '100%' }]}>
                    <Text style={styles.mediaKind}>{payloadMediaKindLabel('image')}</Text>
                  </View>
                ) }} />
            );
          }} />
      );
      const { block } = section;
      if (block.primitive === 'plugin-card-actions') return (
            <PluginCardActions key={block.id} data={block.data} deviceId={actions.remoteDeviceId} sessionId={sessionId} callId={callId}
        onOpenSessionLink={actions.onOpenSessionLink}
        text={controlsText ? pluginCardPlainText(controlsText.fallbackMarkdown) : undefined}
        onOpenAttachment={actions.onOpenPayload ? (url, name) => actions.onOpenPayload!(buildMediaPayload({ kind: 'image', url, previewable: true }, name)) : undefined} />
          );
      const url = (block.data as { url?: unknown } | undefined)?.url;
      const kind = managedToolMediaKind(url);
      if (kind && typeof url === 'string') {
        const media = { kind, url, previewable: false };
        return (
            <MediaPreview key={`${block.id}:${url}`} label={mediaLabel(media)} layout={layout} media={media}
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
        <MessageContentOpenButton onPress={retry} disabled={offline} accessibilityLabel={t('message.renderer.retryPreview')}>
      <Text style={styles.detailText}>{t('message.renderer.retryPreview')}</Text>
    </MessageContentOpenButton>
      ) : null}
  </View>
    {blocks && spawnCallIds.filter(child => !anchoredCallIds.includes(child)).map(child => <PluginResultCard key={child} callId={child} sessionId={sessionId}
      excludedUrls={excludedUrls} actions={actions} />)}
    </>
  );
}

function rememberAttachmentIntrinsicSize(size: AttachmentImageIntrinsicSize, ...uris: string[]) {
  for (const uri of uris) {
    attachmentIntrinsicSizeCache.delete(uri);
    attachmentIntrinsicSizeCache.set(uri, size);
  }
  while (attachmentIntrinsicSizeCache.size > ATTACHMENT_INTRINSIC_CACHE_MAX) {
    attachmentIntrinsicSizeCache.delete(attachmentIntrinsicSizeCache.keys().next().value!);
  }
}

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
  thumbnail,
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
  thumbnail?: { size: number | '100%'; fallback: ReactNode; video: boolean };
  usePreviewState?: MediaPreviewStateHook;
}) {
  const styles = useThemedStyles(makeStyles);
  const visible = useContext(MessageHeavyContentVisibilityContext);
  const inViewport = useContext(MessageListItemInViewportContext);
  const positioning = useMessageHistoryPositioning();
  const allowThumbnail = inViewport === null || (positioning && (visible || inViewport));
  const mediaPayload = buildMediaPayload(media, label);
  const preview = summarizeMessagePayloadPreview(mediaPayload);
  const durableUri = useSentAttachmentThumbUri(
    media.kind === 'image' && variant === 'attachment' ? localPreview?.sourceRef ?? media.url : null,
  );
  const localCandidate = localPreview?.uri ?? durableUri;
  const [failedLocalUris, setFailedLocalUris] = usePreviewState<readonly string[]>([]);
  const localUri = [localCandidate, durableUri].find((uri) => uri && !failedLocalUris.includes(uri)) ?? null;
  const autoResolve = !localUri && shouldAutoResolveMediaThumbnail(media, !!onResolveRemoteMedia);
  const [resolveState, setResolveState] = usePreviewState<MediaThumbnailResolveState>({ status: 'idle' });
  const resolvedSourceRef = useRef<string | null>(null);
  const intrinsicSizeKey = media.cacheKey ?? media.url;
  const historyFrames = useContext(HistoryImageFramesContext);
  const frames = !tileHeight && variant === 'attachment' && media.kind === 'image' ? historyFrames : null;
  const [intrinsicSize, setIntrinsicSize] = usePreviewState<AttachmentImageIntrinsicSize | null>(
    () => {
      const reserved = frames?.get(intrinsicSizeKey);
      if (reserved !== undefined) return reserved;
      if (frames && !media.cacheKey && !/^cindy-media:\/\/blobs\/[0-9a-f]{64}\./.test(media.url)) return null;
      return attachmentIntrinsicSizeCache.get(localPreview?.uri ?? intrinsicSizeKey)
        ?? attachmentIntrinsicSizeCache.get(localCandidate ?? intrinsicSizeKey)
        ?? (media.cacheKey ? attachmentIntrinsicSizeCache.get(media.url) : undefined)
        ?? null;
    },
  );
  useLayoutEffect(() => {
    if (!frames) return;
    frames.delete(intrinsicSizeKey);
    frames.set(intrinsicSizeKey, intrinsicSize);
    if (frames.size > ATTACHMENT_INTRINSIC_CACHE_MAX) frames.delete(frames.keys().next().value!);
  }, [frames, intrinsicSizeKey, intrinsicSize]);
  const thumbnailRequest = useRef<{ controller: AbortController; forceRefresh: boolean } | null>(null);

  const resolveThumbnail = useCallback((forceRefresh: boolean) => {
    if (!onResolveRemoteMedia) return;
    const controller = new AbortController();
    const { signal } = controller;
    thumbnailRequest.current = { controller, forceRefresh };
    const acceptResult = () => {
      if (thumbnailRequest.current?.controller !== controller) return false;
      if (!signal.aborted) return true;
      thumbnailRequest.current = null;
      setResolveState({ status: 'idle' });
      return false;
    };
    setResolveState({ status: 'loading' });
    void onResolveRemoteMedia(
      { kind: media.kind, url: media.url, previewable: media.previewable, thumbnail: media.kind === 'image' },
      { signal, forceRefresh },
    )
      .then((resolved) => {
        if (acceptResult()) {
          resolvedSourceRef.current = media.url;
          setResolveState({ status: 'ready', media: resolved });
        }
      })
      .catch((error: unknown) => {
        if (acceptResult()) setResolveState({ status: 'error', error });
      });
  }, [media.kind, media.previewable, media.url, onResolveRemoteMedia]);

  useEffect(() => () => {
    thumbnailRequest.current?.controller.abort();
    thumbnailRequest.current = null;
  }, [autoResolve, resolveThumbnail]);

  const retryThumbnail = resolveState.status === 'retry' && resolveState.source === media.url;
  useEffect(() => {
    if (!autoResolve) return;
    const request = thumbnailRequest.current;
    if (!allowThumbnail) {
      if (request && !request.forceRefresh && resolveState.status === 'loading') request.controller.abort();
      return;
    }
    if (retryThumbnail && !positioning) return;
    if (request && !retryThumbnail) return;
    if (resolveState.status === 'ready' && resolvedSourceRef.current === media.url) return;
    resolveThumbnail(retryThumbnail);
  }, [autoResolve, allowThumbnail, positioning, resolveThumbnail, resolveState.status, media.url, retryThumbnail]);

  const phase = mediaThumbnailPhase(media,
    resolveState.status === 'ready' && resolvedSourceRef.current !== media.url ? { status: 'idle' } : resolveState,
    !!onResolveRemoteMedia);
  const { t } = useTranslation();
  const fallbackDetail = phase.kind === 'fallback' && phase.reason === 'error'
    ? t(mediaLoadFailureKey(resolveState.status === 'error' ? resolveState.error : undefined, 'thumbnail'))
    : preview.detail;
  const thumbUri = phase.kind === 'direct' ? media.url : phase.kind === 'resolved' ? phase.uri : null;

  const handleImageError = useCallback(() => {
    if (media.previewable) {
      setResolveState({ status: 'error' });
      onImageError?.();
      return;
    }
    const refreshed = thumbnailRequest.current?.forceRefresh;
    if (inViewport !== null || !positioning) {
      setResolveState(current => {
        if (current !== resolveState) return current;
        return refreshed ? { status: 'error' } : { status: 'retry', source: media.url };
      });
      return;
    }
    if (refreshed) {
      setResolveState({ status: 'error' });
      return;
    }
    resolveThumbnail(true);
  }, [media.previewable, media.url, onImageError, resolveThumbnail, inViewport, positioning, resolveState, setResolveState]);

  const measuredThumbUri = useRef<string | null>(null);
  const activeThumb = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeThumb.current = thumbUri;
    return () => { activeThumb.current = null; };
  }, [thumbUri]);
  const handleImageLoad = useCallback(({ source: { width, height } }: { source: AttachmentImageIntrinsicSize;
    }) => {
    if (!thumbUri || activeThumb.current !== thumbUri || measuredThumbUri.current === thumbUri
      || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    measuredThumbUri.current = thumbUri;
    rememberAttachmentIntrinsicSize({ width, height }, intrinsicSizeKey);
    if (!frames) setIntrinsicSize({ width, height });
  }, [frames, intrinsicSizeKey, setIntrinsicSize, thumbUri]);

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

  if (thumbnail) {
    if (phase.kind === 'fallback') return thumbnail.fallback;
    const frame = [styles.deliveredThumbnail, { height: thumbnail.size, width: thumbnail.size }];
    if (!thumbUri) return thumbnail.video ? thumbnail.fallback : <MessageImagePlaceholder style={frame} />;
    return <>
      <MessageLoadingImage contentFit="cover" recyclingKey={thumbUri} source={{ uri: thumbUri }}
        onError={handleImageError} style={frame} />
      {thumbnail.video && <VideoCoverMark />}
    </>;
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
            <View
              style={[styles.attachmentImagePending, styles.attachmentImageFallback, displaySize]}
              testID="message.mediaThumbFallback"
            >
              <Text style={styles.mediaKind}>{preview.meta[0] ?? payloadMediaKindLabel(media.kind)}</Text>
              <Text style={styles.mediaHint} numberOfLines={2}>{fallbackDetail}</Text>
            </View>
          ) : thumbUri ? (
            <MessageLoadingImage
              contentFit={tile?.contentFit ?? (frames ? 'scale-down' : 'contain')}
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

function asPreviewPayload(entry: MessagePayload): MessagePayload {
  return imagePreviewPayloadForFile(entry);
}

export function messageAttachmentPages(
  entries: readonly MessagePayload[], gallery: readonly MobileMessageGalleryImage[],
  resolve: ResolveRemoteMediaFn, onClose: () => void,
) {
  const visuals = new Map(gallery.map(image => [image.url, image]));
  return entries.flatMap((sourceEntry, index) => {
    const entry = asPreviewPayload(sourceEntry);
    if (entry.kind !== 'file' && entry.kind !== 'media') return [];
    const key = 'attachment:' + index;
    if (entry.kind === 'media' && isLightboxMediaKind(entry.media.kind)) {
      const image = visuals.get(entry.media.url);
      visuals.delete(entry.media.url);
      return [image ?? { key, title: entry.title, url: entry.media.url, payload: entry }];
    }
    const audio = entry.kind === 'media' && entry.media.kind === 'audio';
    const source = attachmentSource(entry);
    if (!source) return [];
    const previewName = entry.kind === 'file' ? filePayloadPreviewName(entry.title, source) : entry.title;
    const kind = entry.kind === 'file' ? filePayloadPreviewKind(entry.title, source) : attachmentPreviewKind(entry.title);
    const videoCompat = videoCompatForPlatform(source, Platform.OS) ?? videoCompatForPlatform(previewName, Platform.OS);
    return [attachmentDocumentPage(key, {
      name: previewName,
      mediaKind: audio || kind === 'audio' ? 'audio' : undefined,
      onClose,
      onAudioPhaseChange: entry.onAudioPhaseChange,
      resolve: (signal, force) => entry.preparedAudioSource && !force && entry.preparedAudioSource.isAvailable?.() !== false
        ? Promise.resolve(entry.preparedAudioSource)
        : resolveAttachmentPreviewSource(entry, resolve, signal, force, videoCompat),
      resolveForShare: videoCompat ? signal => resolveAttachmentPreviewSource(entry, resolve, signal) : attachmentFileForShare(entry, resolve),
    })];
  });
}

export function MessagePayloadModal(props: ComponentProps<typeof MessagePayloadModalContent>) {
  return (
    <MountOnFirstOpen open={props.payload != null}>
      {() => <MessagePayloadModalContent {...props} />}
    </MountOnFirstOpen>
  );
}

function MessagePayloadModalContent({
  payload,
  imageAnnotation,
  onClose,
  onReadTextFilePreview,
  onReleaseRemoteMedia,
  onResolveRemoteMedia,
  onShareImage,
}: {
  payload: MessagePayload | null;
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
  const [mermaidExporting, setMermaidExporting] = useState(false);
  const mermaidViewRef = useRef<MermaidDiagramWebViewHandle | null>(null);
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
        onClose();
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
    canPageGallery: false,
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
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(uri, { mimeType: 'image/png' });
    } catch {
      Alert.alert(t('message.renderer.mermaidExportFailedTitle'), t('message.renderer.mermaidRenderIncompleteBody'));
    } finally {
      setMermaidExporting(false);
    }
  }, [mermaidExporting, t]);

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

  const immersiveMermaid = payload?.kind === 'mermaid';
  const audio = payload?.kind === 'media' && payload.media.kind === 'audio';
  const directAudio = audio && isDirectPreviewableMediaUrl(payload.media.url);
  if (
    payload &&
    (onResolveRemoteMedia || directAudio) &&
    ((payload.kind === "file" && payload.sourcePath) ||
      (payload.kind === "media" && !isLightboxMediaKind(payload.media.kind)))
  ) {
    const platform = Platform?.OS ?? '';
    const source = payload.kind === "file" ? payload.sourcePath : payload.media.url;
    const previewName = payload.kind === "file"
      ? filePayloadPreviewName(payload.title, payload.sourcePath)
      : payload.title;
    const previewKind = payload.kind === "file"
      ? filePayloadPreviewKind(payload.title, payload.sourcePath)
      : undefined;
    const isWebmMime =
      payload.kind === "media" &&
      typeof payload.media.mimeType === "string" &&
      /^video\/webm(?:\s*;|$)/i.test(payload.media.mimeType.trim());
    const videoCompat =
      (platform === 'ios' && isWebmMime ? 'mp4' : undefined) ??
      videoCompatForPlatform(source, platform) ??
      videoCompatForPlatform(previewName, platform);
    return (
      <RemoteAttachmentPreview
        key={payload.kind === "file" ? payload.sourcePath : payload.media.url}
        name={previewName}
        mediaKind={audio || previewKind === 'audio' ? 'audio' : undefined}
        onClose={onClose}
        onAudioPhaseChange={payload.onAudioPhaseChange}
        resolve={(signal, forceRefresh) => {
          if (payload.preparedAudioSource && !forceRefresh && payload.preparedAudioSource.isAvailable?.() !== false) {
            return Promise.resolve(payload.preparedAudioSource);
          }
          return resolveAttachmentPreviewSource(
            payload,
            onResolveRemoteMedia,
            signal,
            forceRefresh,
            videoCompat,
          );
        }}
        resolveForShare={
          videoCompat
            ? (signal) =>
                resolveAttachmentPreviewSource(
                  payload,
                  onResolveRemoteMedia,
                  signal,
                  false,
                  undefined,
                )
            : attachmentFileForShare(payload, onResolveRemoteMedia)
        }
      />
    );
  }

  return (
    <NativePreviewModal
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
    </NativePreviewModal>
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
  const resolve = useCallback((forceRefresh = false) => {
    if (!remoteMedia || !onResolveRemoteMedia) return;
    let cancelled = false;
    const startedAt = Date.now();
    setRemoteState({ status: 'loading' });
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
  const { canPreview, loadPreview, previewKind, previewState, pages } = useRemoteTextFilePreview(view.filePath, onReadTextFilePreview);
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
          {pages ? <View style={{ height: layout.filePreviewMaxHeight }}>
            <PagedTextDocument key={pages.file.uri} name={view.filePath} pages={pages} showSource={loadPreview} onFailure={loadPreview} />
          </View> : <ScrollView
            style={[styles.payloadDiffFilePreviewScroll, { maxHeight: layout.filePreviewMaxHeight }]}
            contentContainerStyle={[styles.payloadScrollContent, { padding: layout.bodyPadding }]}
          >
            <Text selectable style={[styles.payloadText, styles.payloadMonoText]} testID="message.diffFilePreviewText">
              {previewState.status === 'ready'
                ? previewState.data
                : textPreviewStatusText(previewState, canPreview, previewKind)}
            </Text>
          </ScrollView>}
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
      const release = resolved.protectLocalFile?.();
      const localUri = await downloadRemoteMediaShareTemp(resolved.url, resolved.mimeType, payload.title).finally(() => release?.());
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
  const { canPreview, loadPreview, previewKind, previewState, pages } = useRemoteTextFilePreview(sourcePath, onReadTextFilePreview);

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
      {pages ? <View style={{ height: layout.textScrollMaxHeight }}>
        <PagedTextDocument key={pages.file.uri} name={sourcePath} pages={pages} showSource={loadPreview} onFailure={loadPreview} />
      </View> : <ScrollView
        style={[styles.payloadScroll, { maxHeight: layout.textScrollMaxHeight }]}
        contentContainerStyle={[styles.payloadScrollContent, { padding: layout.bodyPadding }]}
      >
        <Text selectable style={[styles.payloadText, styles.payloadMonoText]} testID="message.filePreviewText">
          {previewState.status === 'ready' ? previewState.data : bodyPresentation.bodyText || bodyPresentation.emptyText}
        </Text>
      </ScrollView>}
    </View>
  );
}

type RemoteTextFilePreviewLoadState =
  | (Exclude<TextFilePreviewState, { status: 'unavailable' }> & { pages?: TextPreviewPages })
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
            pages: result[localTextPages],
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

  return { canPreview, loadPreview, previewKind, previewState, pages: previewLoadState.status === 'ready' ? previewLoadState.pages : undefined };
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

function MessageReadAloudButton({
  action,
  buttonSize,
  disabled,
  hitSlop,
  iconSize: size,
  onPress,
}: {
  action: 'readAloud' | 'stopReadAloud';
  buttonSize: number;
  disabled: boolean;
  hitSlop?: typeof MESSAGE_CONTROL_HIT_SLOP;
  iconSize: number;
  onPress(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const Icon = action === 'stopReadAloud' ? Square : Volume2;
  return (
    <Pressable
      accessibilityLabel={t(`message.voiceCall.${action}`)}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={hitSlop}
      onPress={onPress}
      style={({ pressed }) => [
        styles.messageIconAction,
        { height: buttonSize, width: buttonSize },
        styles.messageIconActionTouchTarget,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID="message.readAloudButton"
    >
      <Icon color={colors.textSecondary} size={size} strokeWidth={iconStroke.regular} />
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

function readReplyToClientId(message: NormalizedRemoteMessage): string | null {
  const value = message.source.agentMeta?.replyToClientId;
  return typeof value === 'string' && value ? value : null;
}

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
  messageListScroller: Platform.OS === 'android' ? { flex: 1, overflow: 'visible' } : { flex: 1 },
  jumpAnchor: { bottom: 0, position: 'absolute', top: 0, width: '100%' },
  messagesWithRoot: { justifyContent: 'flex-start' },
  messagesBelowOriginal: Platform.OS === 'android' ? { position: 'absolute', width: '100%', minHeight: '100%' } : {},
  messagesAtEnd: { marginTop: Platform.OS === 'android' ? 'auto' : undefined },
  messagesNativelyAtEnd: { minHeight: Platform.OS === 'android' ? 0 : undefined },
  messages: {
    flexGrow: 1,
    justifyContent: Platform.OS === 'android' ? 'flex-start' : 'flex-end',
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
  companionAvatarRow: { flexDirection: 'row', alignItems: 'flex-start', gap: COMPANION_AVATAR_GAP },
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
    paddingVertical: spacing.xs,
  },
  pluginModelRouteRow: {
    alignSelf: 'stretch',
  },
  pluginModelRouteHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.xs,
  },
  pluginModelRouteIconSlot: {
    alignItems: 'center',
    height: lineHeight.caption,
    justifyContent: 'center',
    width: iconSize.sm,
  },
  pluginModelRouteSummary: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  pluginModelRouteHighlight: {
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  pluginModelRouteDetail: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    marginBottom: spacing.xs,
    marginHorizontal: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  pluginModelRouteDetailTitle: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  pluginModelRouteDetailBody: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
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
  agentSwitchDetailsButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
  },
  agentSwitchDetailsLabel: {
    flexShrink: 1,
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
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
  markdownLink: {
    textDecorationLine: 'underline',
  },
  sessionLinkChipText: { backgroundColor: colors.surfaceChip },
  taskReference: {
    backgroundColor: colors.surfaceChip, color: colors.textPrimary,
    fontSize: typeScale.caption, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular,
  },
  markdownStrong: { fontWeight: fontWeight.bold },
  markdownEmphasis: { fontStyle: 'italic' },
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
  markdownInlineCode: {
    color: colors.chatInlineCodeText,
    fontFamily: monoFont,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
  },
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
  markdownQuote: {
    borderLeftColor: colors.chatCodeBorder,
    borderLeftWidth: 2,
    paddingLeft: spacing.sm,
  },
  markdownQuoteText: {
    color: colors.textPrimary,
  },
  markdownListRow: { flexDirection: 'row', gap: spacing.sm },
  markdownListMarkerInline: {
    color: colors.textPrimary,
  },
  markdownListMarker: {
    color: colors.textPrimary,
    flexShrink: 0,
    fontSize: typeScale.bodyLarge,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.bodyLarge,
    textAlign: 'right',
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
  deliveredThumbnail: { borderRadius: radius.control },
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
  payloadHeader: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: spacing.md,
  },
  payloadHeaderText: { flex: 1, minWidth: 0 },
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
    flexShrink: 1,
    maxHeight: 220,
  },
  payloadFloatingActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    position: 'absolute',
  },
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
  const nativeProps = { ...props, androidTableSelection: false, renderRichAnswers: false };
  const gallery = useRef(new Map<string, NormalizedToolMedia>());
  const renderMedia = (node: RichNode, visible: boolean) => withVisibility(
    <RichAnswerMedia node={node} body={nativeProps} gallery={gallery.current} />, visible);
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
          <PaneContentWidth.Provider key={part.key} value={undefined}><RichAnswer renderMedia={renderMedia} resolveImageUrl={resolveImageUrl} loadImage={loadImage} source={part.source} complete={part.complete || !props.streaming}
        stateKey={`${origin?.deviceId ?? ''}:${origin?.sessionId ?? ''}:${props.richStateKey ?? props.markdownImageCacheKey ?? instanceKey}:${part.key}`}
        renderMarkdown={(text, id, visible) => withVisibility(<MarkdownBodyBase {...nativeProps} richNodeVisible={visible} svgPreview={false} text={text} markdownImageCacheKey={`${props.markdownImageCacheKey}:${part.key}:${id}`} />, visible)} /></PaneContentWidth.Provider>
        ) : (
          <MarkdownBodyBase {...nativeProps} key={part.key} text={part.source} streaming={!part.complete && props.streaming} />),
      )}</View>
  );
}

function RichGalleryItem({ gallery, media }: { gallery: Map<string, NormalizedToolMedia>; media: NormalizedToolMedia }) {
  const id = useId();
  useLayoutEffect(() => { gallery.set(id, media); }, [gallery, id, media]);
  useLayoutEffect(() => () => { gallery.delete(id); }, [gallery, id]);
  return null;
}

function RichAnswerMedia({ node, body, gallery }: { node: RichNode; body: Parameters<typeof MarkdownBodyBase>[0];
  gallery: Map<string, NormalizedToolMedia>;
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
  if (!url) return (
      <MarkdownBodyBase {...body} text={richMarkdown(node) ?? ''} streaming={false} />
    );
  const label = richString(node, 'alt', node.kind);
  const media: NormalizedToolMedia = { kind: node.kind, url, title: label, previewable: isDirectPreviewableMediaUrl(url) };
  const open = body.onOpenPayload ? () => body.onOpenPayload!({
    ...buildMediaPayload(media, label), galleryMedia: [...gallery.values()],
  }) : undefined;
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
    <View style={{ minWidth: 0 }} onLayout={({ nativeEvent: { layout } }) => {
      if (layout.width > 0 || node.kind !== 'video') setWidth(layout.width);
    }}>
    {visible && isLightboxMediaKind(media.kind) ? <RichGalleryItem gallery={gallery} media={media} /> : null}
    {width > 0 && node.kind === 'video' ? (
        <InlineVideoPlayer key={previewKey} url={url} label={label}
      width={width} visible={visible} resolve={resolver}
      onOpen={open} />
      ) : width > 0 ? (
        <MediaPreview key={previewKey} layout={layout} media={media} label={label} onResolveRemoteMedia={resolver}
      usePreviewState={useState}
      onOpen={open}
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
    <Text style={styles.imageDeliveryHint}>{t(failed ? 'chat.imageDelivery.retryFailed' : 'chat.imageDelivery.failed')}</Text>
    {onRetry && (
        <Pressable accessibilityRole="button" disabled={pending} style={styles.imageDeliveryRetry} onPress={async () => {
      setPending(true); setFailed(false);
      try { await onRetry(imageId); } catch { setFailed(true); } finally { setPending(false); }
    }}><Text style={styles.imageDeliveryRetryText}>{t(pending ? 'chat.imageDelivery.retrying' : 'chat.imageDelivery.retry')}</Text></Pressable>
      )}
  </View>
  );
}
