import { useComposerKeyboardVoice } from '@/session/useComposerKeyboardVoice';
import { RenderDiagnosticBoundary } from '@/debug/renderErrorBoundary';
import { ComposerPalettePanel } from '@/session/ComposerPalettePanel';
import { startSlashPaletteLoad } from '@/session/loadSlashPalette';
import { usePaletteRetry } from '@/session/usePaletteRetry';
import { useAtResourcePalette } from '@/session/useAtResourcePalette';
import { ReplyReadAloudContext } from '@/voice-call/ReplyReadAloudContext';
import { useMobileReplyReadAloud } from '@/voice-call/useMobileReplyReadAloud';
import { isProviderSafetyRefusalError, parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { parseSessionPluginEngineDisplay, parseSessionRemoteModelDisplay } from '@cindy/maker-shared';
import {
  GOOGLE_GEMINI_MARK_DATA_URL,
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityProviderId,
} from '@cindy/maker-shared/branding';
import { useNavigationState, useRoute } from 'expo-router/react-navigation';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useFocusedCompanionWallpaper } from '@/theme/useFocusedCompanionWallpaper';
import { companionWallpaperKey, useWallpaper } from '@/theme/wallpaper';
import { ProjectSettingsSheet } from '@/session/ProjectSettingsSheet';
import { useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import { projectAliasComparisonKey, projectDirectoryName, resolveProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
import { isRemoteSessionDeletionUnknown } from '@cindy/device-link';
import { ProjectPickerIcon } from '@/session/ProjectPickerIcon';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { playHaptic } from '@/platform/haptics';
import { useStableCallback, useStableReturningCallback } from '@/hooks/useStableCallback';
import { TaskArchiveUndoSlot } from '@/session/TaskArchiveUndoNotice';
import { MobileVoiceCallBar } from '@/voice-call/MobileVoiceCallBar';
import {
  mobileVoiceCallStore,
  useMobileVoiceCallState,
  useMobileVoiceFloatingTopInset,
} from '@/voice-call/mobileVoiceCallStore';
import { composerRowChrome } from '@/session/composerGeometry';
import { ResizableComposerInputRow } from '@/session/ResizableComposerInputRow';
import { useComposerDragOpen } from '@/session/useComposerDragOpen';
import type { ViewInstance, ScrollViewInstance } from 'react-native';
import { useTaskListBack } from '@/utils/useTaskListBack';
import { useConversationTaskDrawer } from '@/session/useConversationTaskDrawer';
import { ComposerAttachmentPreview } from "@/session/ComposerAttachmentPreview";
import { snapshotRichAnswerValues } from '@/session/RichAnswer';
import { PluginUiEnablePrompt } from '@/plugins/PluginUiEnablePrompt';
import { deviceDisplayName } from '@/device-link/deviceName';
import { useResolvedDeviceName } from '@/device-link/useResolvedDeviceName';
import { SessionQuickSendProvider } from '@/session/SessionQuickSendContext';
import { SessionPluginCallProvider } from '@/session/SessionPluginCallContext';
import { SessionGestureLockProvider } from '@/session/SessionGestureLockContext';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCaller, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import { incomingShareDestination } from '@/session/incomingShare';
import { useSessionHistorySearch } from '@/session/useSessionHistorySearch';
import { useContentRecoveryDiagnostics } from '@/debug/useContentRecoveryDiagnostics';
import { displayedHistory, useHistoryClearedDiagnostics } from '@/debug/useHistoryClearedDiagnostics';
import { blockedSessionModelAtSend, taskModelCatalogRoutes } from '@/session/sessionModelAtSend';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { RunningTokenRatePopover } from '@/session/RunningTokenRatePopover';
import { attachCompanionStartedTasks, companionProcessItems } from '@/session/companionConversationPresentation';
import { foldsCompanionSilentTurns } from '@/session/companionSilentTurns';
import { companionChatScope } from '@/session/companionChatMemory';
import { useCompanionSilentTurns } from '@/session/useCompanionSilentTurns';
import { SessionOriginBanner } from '@/session/CompanionTaskLinks';
import { useRunningTokenRateHistory } from '@/session/useRunningTokenRateHistory';
import Svg, { Path, Rect } from 'react-native-svg';
import { HomeHeaderGlassButton } from '@/session/HomeHeaderGlassButton';
import { SessionStackActions, SessionStackHeader } from '@/session/SessionStackHeader';
import { HomeNewTaskButton } from '@/session/HomeNewTaskButton';
import { RecentMessageHistories, MessageHistoryOverlay, messageHistoryOverlayStaysMounted } from '@/session/RecentMessageHistories';
import { confirmRestoredSession, isRestoringSession } from '@/session/mobileSessionResume';
import { useViewedSession } from '@/session/useViewedSession';
import { rememberRecentTask } from '@/session/recentTasks';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { floatingTopRow, keyboardControlRegion, sharedStatusRowDrawerTop, sharedStatusRowTrailingReserve, type LayoutRect } from '@/platform/windowGeometry';
import { sessionNavigationTitleMaxWidth } from '@/platform/chrome/navigationTitleWidth';
import { useAdaptiveWindow, useAdaptiveWindowDimensions, PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { useSessionHeaderHeight } from '@/session/useSessionHeaderHeight';
import { useDoubleTap } from '@/session/useDoubleTap';
import { useSessionPaneLayout, useSessionSidebarToggleControl, useSessionSidebarWidthPreference } from '@/session/ResidentHomeList';
import { SessionSidebarToggle } from '@/session/SessionSidebarToggle';
import type { SessionSidebarToggleState } from '@/session/sessionSidebarIntent';
import { PaneChromeFrame, PaneContentSlide, PaneReadableWidth, useSessionPaneMotion } from '@/session/sessionPaneMotion';
import { nativeComposerAvailable, nativeComposerEarlyEditsAvailable } from '@/session/ComposerNativeInput';
import { getActiveMobileSessionRealm } from '@/config/env';
import { FailedScheduleNotice } from '@/session/FailedScheduleNotice';
import { shouldShowFailedScheduleNotice, type FailedScheduleRunSnapshot } from '@cindy/maker-shared/schedule-model';
import {
  armSafetyRefusalAutoRetry,
  clearStagedSafetyRefusalInEpisode,
  disarmSafetyRefusalAutoRetry,
  effectiveSafetyRefusalModelId,
  hasSwitchedSafetyRefusalModel,
  noteSafetyRefusalModelSwitchedInEpisode,
  safetyRefusalRefusedCanonicalModel,
  syncSafetyRefusalEpisode,
  type SafetyRefusalActiveIdentity,
  type SafetyRefusalEpisodeState,
} from '@cindy/maker-shared/safety-refusal-ui-state';
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { CompanionThreadRoot } from '@/session/CompanionThreads';
import { SessionMessageHistory } from '@/session/SessionMessageHistory';
import { companionEntryUsesReadMark, useCompanionEntry } from '@/session/companionEntryPosition';
import { peekRemoteResourceReadAt } from '@/device-link/remoteResourceCache';
import { MakerMemoryEntrySheet, type MobileMemoryEntryTarget } from '@/session/MakerMemoryEntrySheet';
import { CompanionHeader } from '@/session/CompanionHeader';
import { usePartnerConversationVisit } from '@/session/partnerConversationVisits';
import { CloudHomeUnreachableNotice, isMessageWaitingForCloudHome, useSustained } from '@/session/CloudHomeUnreachableNotice';
import { PendingCloudHomeNotice } from '@/session/PendingCloudHomeNotice';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { CHAT_HEADER_BLUR_FADE_INSIDE, ChatIdentityHeader } from '@/session/ChatIdentityHeader';
import { CompanionThreadPin } from '@/session/CompanionThreadPin';
import { useHiddenHistoryChase } from '@/session/hiddenHistoryChase';
import { collectCompanionPluginInvocations, companionPluginSourceMessages } from '@/session/pluginInvocations';
import { COMPANION_STATUS_AVATAR_SIZE, CompanionWorkingStatus, useCompanionDisplayResource, useCompanionWorkingLabel } from '@/session/CompanionWorkingStatus';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useRemoteResourceSession } from '@/session/useRemoteResourceSession';
import { companionReadThrough } from '@/session/teammateUnread';
import { SharedTaskEndedState } from '@/session/SharedTaskEndedState';
import { useSessionResourceCards } from '@/session/useSessionResourceCards';
import { SessionResourceCards } from '@/session/SessionResourceCards';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  cancelSideChatOutboxRecords,
  mobileDurableOutbox,
  durableOutboxDisplayItem,
  getCurrentMobileOutboxRecords,
  holdDurableOutboxCreation,
  isDurableOutboxCreationHeld,
  reconcileMobileOutboxDrafts,
} from '@/session/mobileDurableOutbox';
import { retainOutboxFile, durableOutboxUploadUri, removeOutboxFiles, outboxAttachmentNeedsLocalBytes } from '@/session/durableOutboxFiles';
import { canDiscardUncreatedSession, captureOutboxTimelineAnchor, hasUncreatedHostSession, isDurableCreationDraft, isDurableOutboxHandedOff, isDurableOutboxSettled, isDurableOutboxUnsent, isPendingHostCreation, isReturningOutboxCreationToEdit, observeDurableOutboxSending, type DurableCreationModelRouteIntent, type DurableOutboxRecord } from '@/session/durableOutbox';
import { deletedSessionCreationDraft, retryCreationPatch } from '@/session/cancelledCreationDraft';
import { isInFlightDeviceLinkError, isSharedTaskPeer, isScopedPeer, resolveRemoteText } from '@cindy/device-link';
import type { Topic, UnsentInputMutation } from '@cindy/device-link';
import {
  useRemoteDraftImagePreviews,
  useSyncedComposerDraft,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
import { isSyncedComposerDraftObserved, preserveRecoveredLocalDraft, readSyncedComposerDraft } from '@/session/syncedComposerDraftStore';
import { takeRefinementContextTail, truncateRefinementReply } from '@cindy/voice-input-core';
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  BellOff,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Ellipsis,
  Sparkles,
  Folder,
  Search,
  Hand,
  Image,
  ListTodo,
  Menu,
  MessagesSquare,
  Mic,
  Pencil,
  Plus,
  Settings,
  Square,
  Target,
  Terminal,
  Timer,
  UsersRound,
  Zap,
  X,
} from 'lucide-react-native';
import {
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
} from 'expo-audio';
import { renderConversationShareHtmlToPng } from 'xdt-screenshot-monitor';
import { Stack, useFocusEffect, useIsFocused, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { HEADER_HIDDEN_OPTIONS, stackGestureOptions } from '@/platform/stackScreenOptions';
import { useTaskLiveScreens } from '@/remote-desktop/useTaskLiveScreens';
import { liveScreenParam } from '@/remote-desktop/liveScreen';
import { memo, forwardRef, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject, type SetStateAction } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type PressableProps,
  type ScrollViewProps,
  type StyleProp,
  type TextInputContentSizeChangeEvent,
  type ViewStyle,
} from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { PendingAnswerTrailingInsetContext, usePendingQuestionScroll } from '@/session/usePendingQuestionScroll';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import Reanimated, { useAnimatedStyle } from 'react-native-reanimated';
import { MobileAgentMark } from '@/components/MobileAgentMark';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { SessionHeaderNativeBack, SessionHeaderNativeActions, SessionHeaderNativeTitle, SessionHeaderNativeBlur } from '@/session/SessionHeaderNativeControls';
import { TaskTagDots } from '@/session/TaskTags';

import { ScreenBackButton } from '@/components/MobilePrimitives';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '@/auth/AuthContext';
import { usePromptRecommendation } from '@/session/usePromptRecommendation';
import { PromptRecommendation } from '@/session/PromptRecommendation';
import { ComposerBackdropStart } from '@/session/ComposerBackdropStart';
import { usePromptRecommendationVisibility } from '@/session/usePromptRecommendationVisibility';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { useSessionSendNavigation, useVoiceSendHandoff } from '@/session/useSessionSendNavigation';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useStableValue } from '@/utils/useStableValue';
import { sameArrayIdentity } from '@/utils/valueEquality';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
import { AgentNetRefusalBanner } from '@/device-link/AgentNetRefusalBanner';
import { useMobileAgentNetVisibleRefusalReason } from '@/device-link/agentNetRefusal';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { hasSessionEntryPreviewMismatch } from '@/session/sessionEntrySyncIndicator';
import {
  isBlockingConnectionIssue,
  resolveEffectiveConnectionError,
  resolveVisibleConnectionError,
} from '@/components/connectionBannerVisibility';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import {
  useDeviceLinkPeerDetail,
  useDeviceLinkSubscriptionIdentity,
} from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { AgentNetUpgradeBanner } from '@/device-link/AgentNetUpgradeBanner';
import { useAgentNetUpgradePrompt } from '@/device-link/useAgentNetUpgradePrompt';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { subscribeSessionCredentialSwitchNotices } from '@/session/credentialSwitchOutcome';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useSharedTaskAccess } from '@/device-link/useSharedTaskAccess';
import { useLeaveSharedTask } from '@/device-link/useLeaveSharedTask';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import {
  classifyOutboxCreationFailure,
  connectionRecoverySyncRetryDelayMs,
  connectionIssueHint,
  describeRemoteComposerBlockingError,
  describeRemoteError,
  formatRemoteError,
  humanizeOutboxFailureError,
  humanizeRemoteError,
  isAutoRecoveringRemoteError,
  isPreconditionFailedRemoteError,
  isSessionRunningRemoteError,
} from '@/device-link/remoteStatus';
import { applyPluginEnginePick, resolvePermissionModeForNewSessionAgent, type NewSessionDraft } from '@/session/newSession';
import { mergeNewSessionEditFollowUps } from '@/session/mergeNewSessionEditFollowUps';
import { forgetPendingPrecreatedWorktree, parseDiscardPrecreatedAck } from '@/session/precreatedWorktreeRecovery';
import { agentAuthGateHint, agentAuthGateVerdict } from '@/session/agentAuthGate';
import { isTransientRemoteError, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import {
  createRemoteSyncReopenCoordinator,
  retryRemoteSyncRead,
  useRemoteSyncCoordinator,
  waitForCachedSubscription,
  type RemoteSyncRun,
} from '@/device-link/remoteSyncTask';
import {
  runConnectionScopedSessionMetadataRead,
  waitForIndependentSnapshotReads,
  runSessionMessagesSnapshotSingleFlight,
  runSessionPendingInteractionsSnapshotSingleFlight,
  runSessionProjectionSnapshotSingleFlight,
} from '@/device-link/sessionSnapshotSingleFlight';
import { isSessionReadingTailFresh, readReplacementCoveringSends, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import {
  isExplicitRemoteNotFoundError,
  isWorktreeChannelNotAllowedError,
  probeExactRemoteSessionClaim,
} from '@/session/newSessionWorktree';
import { shouldClearOperationErrorAfterSync, type SessionOperationError } from '@/session/sessionSyncErrorRecovery';
import { createTransientTopicSubscriptionCoordinator } from '@/device-link/transientTopicSubscription';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { focusRecoverySession } from '@/device-link/foregroundRecovery';
import { sessionOpenFor } from '@/debug/sessionOpen';
import { buildRemoteHistoryFreshnessKey, findRemoteHistoryView, useRemoteHistoryView } from '@/session/remoteHistoryView';
import { HistoryViewHandoff, earlierHistoryAfter, historyAfter, historyViewEndMs, isHistoryViewUnavailable, nextHistoryCacheReceipt } from '@cindy/maker-shared/message-window';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import {
  consumePendingSideChatMenuAction,
  discardPendingSideChat,
  readPendingSideChatIds,
  readPendingSideChats,
  readSideChatCreationSession,
  removePendingSideChatId,
  retrySideChatCreation,
  sideChatErrorKey,
  startSideChatCreation,
  subscribePendingSideChats,
  type PendingSideChatMenuState,
} from '@/session/sideChatCreation';
import {
  closeMobileSideChat,
  type SideChatCloseConfirmKind,
  type SideChatCloseOutcome,
} from '@/session/sideChatClose';
import { SideChatsSheet } from '@/session/SideChatsSheet';
import { canSwitchSideChatInPlace, resolveSideChatEntry } from '@/session/sideChatEntry';
import { useSideChatCount } from '@/session/useSideChatCount';
import { SessionTaskLayout, type SessionTaskChrome } from '@/session/SessionTaskLayout';
import { buildMobileSessionRenderWindow, mobileSessionHistoryBoundary } from '@/session/mobileHistoryRender';
import { useAskUserCardRecheck } from '@/session/askUserCardRecheck';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { insertMobileTurnChanges } from '@/session/mobileTurnChanges';
import { useMobileTurnChanges } from '@/session/useMobileTurnChanges';
import { useForkRecovery } from '@/session/useForkRecovery';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { InteractionPanel, type MobilePlanViewerState } from '@/session/InteractionPanel';
import {
  collectMobileAskContextSourceMessages,
  findPendingMobileAskSourceTarget,
  toMobileAskQuestionContextMessages,
} from '@/session/askUserContextMessages';
import type { AskUserFollowUpSubmission } from '@/session/AskUserHistoryCard';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  buildAskUserFollowUpIndex,
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
  normalizeAskQuestions,
} from '@cindy/maker-shared/interaction';
import {
  COMPANION_AVATAR_SIZE,
  findLastUserMessageClientId,
  type CompanionQuoteOptions,
  type MobileMessageActionBusyKind,
  type MobileMessageDraft,
  type MobileMessageEditDraft,
} from '@/session/MessageRenderer';
import {
  buildMessageEditAttachments,
  commitMessageEditRewind,
  MESSAGE_EDIT_STOP_OPTIONS,
  messageEditErrorText,
  mergeMessageEditDraft,
  messageEditRollbackHint,
  type MessageEditRollbackHint,
} from '@/session/messageEdit';
import { BotGroupQuote } from '@/session/BotGroupQuote';
import {
  clearSentCompanionReplyQuote,
  companionReplyQuoteDisplay,
  companionReplyQuoteScope,
  getPendingCompanionReplyQuote,
  setPendingCompanionReplyQuote,
  usePendingCompanionReplyQuote,
} from '@/session/companionReplyQuote';
import { useCompanionReplyTargetPreference } from '@/session/companionReplyTargetPreference';
import {
  bundledAssetToDataUri,
  cleanupConversationSharePngTemps,
  deleteConversationSharePngTemp,
  writeConversationSharePngTemp,
} from '@/session/ConversationShareWebView';
import {
  ConversationShareSvg,
  type ConversationShareSvgHandle,
} from '@/session/ConversationShareSvg';
import {
  buildConversationShareHtmlAsync,
  buildConversationShareContentWidth,
  type ConversationShareMessage,
  type ConversationShareWebViewColors,
} from '@/session/conversationShareWebViewHtml';
import {
  collectConversationShareBlockIds,
  collectConversationShareMessages,
} from '@/session/conversationShareMessages';
import {
  buildConversationShareMarkdownFilename,
  formatConversationShareMarkdown,
} from '@/session/conversationShareMarkdown';
import {
  classifyConversationShareMarkdownErrorCode,
  ConversationShareMarkdownWriteError,
  runConversationMarkdownShare,
} from '@/session/conversationShareMarkdownFile';
import { useConversationShareImages } from '@/session/useConversationShareImages';
import {
  isFoldableBlockExpanded,
  useFoldableExpandedBlocksSnapshot,
} from '@/session/expandedBlockMemory';
import { ShareSelectAllButton } from '@/session/ShareSelectAllButton';
import { ShareSelectionBar } from '@/session/ShareSelectionBar';
import {
  shareSelectionStore,
  useShareSelectionActive,
  useShareSelectionCount,
  useShareSelectionRevision,
} from '@/session/shareSelectionStore';
import { ComposerRichInput, type ComposerDraftDetachOutcome, type ComposerLateDraftDetachOutcome, type ComposerRichInputHandle } from '@/session/ComposerRichInput';
import { createComposerDraftSource, useComposerVoiceDraftWriter, type ComposerDraftSource } from '@/session/composerDraftSource';
import {
  createComposerVoiceDictationMarks,
  type ComposerVoiceDictationRun,
} from '@/session/composerVoiceDictation';
import { InlineQueueSection } from '@/session/InlineQueueSection';
import { inputProjectionErrorI18nKey } from '@/session/inputProjectionError';
import { remoteActionErrorI18nKey } from '@/session/agentErrorI18n';
import { RewindPreviewPanel } from '@/session/RewindPreviewPanel';
import { BlurBackdrop, FLOATING_CHROME_BLUR_INTENSITY } from '@/session/BlurBackdrop';
import { SheetModal } from '@/session/SheetModal';
import { SheetGrabber, SheetSurface } from '@/session/SheetSurface';
import { NativePermissionSheet } from '@/session/NativePermissionSheet';
import { permissionAccentColor, permissionPresentation } from '@/session/permissionPresentation';
import {
  SessionMenuSheet,
  type SessionExtraDirBrowserState,
} from '@/session/SessionMenuSheet';
import { sessionMenuAllowsRename, type SessionMenuView } from '@/session/sessionMenu';
import { SessionSearchNative } from '@/session/SessionSearchNative';
import { useHostManagedSession } from '@/session/hostManagedSession';
import {
  interactionKind,
  isPendingInteractionCollapsed,
  pendingInteractionsBlockRemoteComposer,
  readRequestId,
  selectPendingInteractionByRequestId,
  shouldUseFullHeightPendingInteractionSurface,
} from '@/session/interactionModel';
import {
  prunePendingInteractionCollapse,
  setPendingInteractionsCollapsed,
  togglePendingInteractionCollapse,
  useCollapsedPendingRequestIds,
} from '@/session/pendingInteractionCollapseStore';
import {
  AskUserSheetContainer,
  CollapsedAskBarDragWrap,
} from '@/session/AskUserSheetContainer';
import type { AskSheetSnap } from '@/session/askSheetDragModel';
import {
  buildSessionRuntimeOptions,
  normalizeMobileAgentCapabilities,
  reconcileRuntimeDraftWithCapabilities,
  type MobileAgentCapabilities,
  type MobileModelOption,
  type MobileSessionRuntimeOptions,
} from '@/session/agentCapabilities';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import { useDeviceApiKeyStatus, useDeviceModelPricing } from '@/device-link/useDeviceModelMeta';
import type { DeviceApiKeyStatus } from '@/device-link/deviceModelMetaCache';
import { hydrateDraftModelMemory } from '@/session/draftModelMemory';
import { modelSourceOf, rememberModelChoice, type ModelChoice, type ModelSource } from '@/session/mergedModelMemory';
import type { MobileModelConfiguration } from '@/session/unifiedMobileModels';
import { compactModelDisplayName } from '@cindy/model-providers/compact-model-name';
import { clampEffortToSupported, nearestSupportedEffort } from '@cindy/model-providers/effort-resolution';
import { resolveAgentCapability } from '@cindy/model-providers/unified-selection';
import {
  isAgentSwitchSuperseded,
  isModelSetSuperseded,
  reconcileFailedAgentSwitch,
  reconcileImmediateAgentSwitch,
  recoverOptimisticControlPatch,
  refreshAuthoritativeSessionModelState,
  SESSION_CONTROL_FIELDS,
  SESSION_MODEL_SELECTION_FIELDS,
} from '@/session/sessionModelSwitchControl';
import type { AgentKind } from '@cindy/model-providers/types';
import { ModelPickerSheet } from '@/session/ModelPickerSheet';
import { getCachedProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import {
  applyHostModelGroupResult,
  canonicalSafetyModelId,
  formatHostModelGroupSwitchOfferModel,
  hostModelGroupUnavailableText,
  isHostModelGroupTaskMissing,
  parseHostModelGroupSessionBinding,
  stageHostSessionModelGroup,
  buildModelGroupTaskQuickEffort,
  hostModelGroupDefaultEffort,
  hostModelGroupRowEffort,
  pendingMergedRouteEffort,
  resolveHostModelGroup,
  resolveHostModelGroupLocationName,
  useHostModelGroupPickerOptions,
  useHostModelGroupsState,
  useHostModelGroupSwitchOffer,
  type HostModelGroupSwitchOffer,
} from '@/session/hostModelGroups';
import { MobileModelIconMark } from '@/session/MobileProviderMark';
import { SharedRemoteModelMark } from '@/session/SharedRemoteModelMark';
import { getModel, type ProviderView } from '@cindy/model-providers/registry';
import { shouldBlockLegacyRemoteModelWindowSwitch } from '@cindy/maker-shared/agent-capabilities';
import { remoteAgentModelMemoryFor } from '@/session/remoteAgentModelMemory';
import { makeSessionModelMemory } from '@/session/sessionModelMemory';
import { composerModelLabel, effortLabelFromRuntime, rowFastEditable } from '@/session/modelPickerRows';
import { codexEffortDescription } from '@/session/modelQuickConfig';
import { isModelCatalogPending, useModelDisplayName } from '@/session/modelDisplayNameCache';
import {
  buildMobileModelSections,
  isSessionComposerSourceDisconnected,
  unavailableSelectionMessageKey,
  resolveRowSelection,
  type ProviderModelRow,
} from '@/session/providerModelSections';
import {
  MOBILE_MAX_ATTACHMENTS,
  attachmentDisplayLabel,
  mergeAttachmentsWithinLimit,
} from '@/session/attachments';
import {
  ContextSheet,
  ContextSheetFooterButton,
  ContextSheetGroup,
  ContextSheetRow,
} from '@/session/ContextSheet';
import { ComposerPluginPalette, ContextSheetPlugins } from '@/session/ContextSheetPlugins';
import { appendComposerPluginTrigger, placeComposerPlugin } from '@/session/composerPlugins';
import type { ComposerPlugin } from '@/session/remoteComposerPlugins';
import {
  OrcaTeamPanelView,
  OrcaWorkerDispatchView,
  OrcaWorkerEditView,
  OrcaWorkerFormView,
  OrcaWorkerManageView,
} from '@/session/ContextSheetCollabView';
import { OrcaWorkerDirectoryPicker } from '@/session/OrcaWorkerDirectoryPicker';
import { useSessionOrcaCollab, type CollabSheetView } from '@/session/useSessionOrcaCollab';
import {
  orcaWorkerDisplayName,
  orcaWorkerProvidersForLead,
  subscribeOrcaStartFailure,
  summarizeOrcaTeamBar,
  takeOrcaStartFailure,
} from '@/session/orcaTeam';
import { ContextSheetMediaAddButton, useContextSheetMediaSelection } from '@/session/ContextSheetMediaSelection';
import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import { RecentPhotosStrip } from '@/session/ContextSheetMediaViews';
import { useRecentPhotosPrefetch } from '@/session/useRecentPhotosPrefetch';
import { ContextSheetGoalView, goalStatusLabel } from '@/session/ContextSheetGoalView';
import { parseGoalLimitsRouteParam } from '@/session/goalLimitsRouteParam';
import { ComposerAttachmentCollapsedBadge, ComposerAttachmentTray } from '@/session/ComposerAttachmentTray';
import { useComposerPendingImagePreview } from '@/session/useComposerPendingImagePreview';
import { useSlowSendVisible, type SlowSendPhase } from '@/session/SlowSendNotice';
import { ComposerActivityPill, composerActivityPillOverlayColor, makeComposerActivityPillStyles } from '@/session/ComposerActivityPill';
import { useSessionBackgroundTaskCount } from '@/session/useSessionBackgroundTaskCount';
import { PlanModeChip } from '@/session/PlanModeChip';
import { pickWriteFields, retryPatchWhileLatest, writeGuardFields } from '@/session/swipeRowRegistry';
import { unarchiveSessionAfterSend } from '@/session/unarchiveAfterSend';
import { cacheConfirmedHomeSessionStatus, getHomeDeviceDirectoryScopeKey } from '@/session/mobileHomeListCache';
import {
  dismissNewSessionCreation,
  getNewSessionCreationTask,
  retryNewSessionCreation, cancelPendingAttachmentCreation,
  shouldBlockSessionSync,
  stashNewSessionDraftForEdit,
  useNewSessionCreationTask,
  usePendingHostDialogueCreation,
  withNewSessionCreationRemoval,
  appendNewSessionEditComposer,
} from '@/session/newSessionCreation';
import {
  discardComposerAnnotationSnapshot,
  type ComposerAnnotationAttachmentSnapshot,
} from '@/session/composerAnnotationSnapshot';
import {
  useComposerImageAnnotations,
  type UseComposerImageAnnotationsResult,
} from '@/session/useComposerImageAnnotations';
import { buildMediaPayload } from '@/session/messagePayload';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { canBrowsePhotoLibraryDirectly } from '@/session/photoLibraryPolicy';
import type { ContextSheetMediaAsset } from '@/session/useContextSheetMediaAssets';
import { sessionCollaborationLabel } from '@/session/collaboration';
import {
  agentKindForSession,
  composerSlashInvocationName,
  detectComposerTrigger,
  filterAtResources,
  filterSlashCommands,
} from '@/session/composerPalette';
import { buildComposerTouchLayout } from '@/session/composerTouchLayout';
import { useComposerPressFallback } from '@/session/composerPressFallback';
import { useComposerDock } from '@/session/composerMorph';
import { DockKeyboardLift, DockKeyboardViewportSpacer } from '@/session/ComposerDockKeyboardFollow';
import { useComposerPillOpen } from '@/session/useComposerPillOpen';
import { getLocales } from 'expo-localization';
import { useVoiceSendBubble } from '@/session/useVoiceSendBubble';
import { buildVoiceSendPreviewItem, withVoiceSendPreview } from '@/session/voiceSendPreviewItem';
import { canHoldToTalk } from '@/session/composerHoldToTalk';
import { createMobileHybridHoldToTalkDriver } from '@/session/mobileHybridHoldToTalk';
import { trackLateVoiceRefinement, type LateVoiceRefinement } from '@/session/lateVoiceRefinement';
import {
  createMobileOnDeviceAsrProvider,
  warmOnDeviceSpeechAssets,
} from '@/session/mobileOnDeviceAsrProvider';
import {
  hydrateMobileSpokenLocale,
  recordObservedSpokenText,
  resolveMobileOnDeviceSpeechLocale,
} from '@/session/mobileSpokenLocaleStore';
import { MinimizedVoiceToolbar, MinimizedVoiceTranscript } from '@/session/MinimizedVoiceComposer';
import type { VoiceDraftSnapshot } from '@/session/voiceDraftText';
import {
  useComposerHoldToTalk,
  type ComposerHoldToTalkOptions,
  type HoldToTalkHybridDriver,
  type OpenTapOverlayOptions,
} from '@/session/useComposerHoldToTalk';
import { useVoiceDraftTapToStop } from '@/session/voiceDraftTapToStop';
import { composerBottomContentPadding, composerGeometry } from '@/session/composerGeometry';
import {
  composerDraftEditedAt,
  confirmLateWebComposerSend,
  discardDetachedComposerSend,
  discardUnconfirmedWebComposerSend,
  persistComposerDraftBeforeDetach,
  persistDetachedComposerSend,
  persistWebComposerSendBeforeDetach,
  clearComposerDraft,
  flushComposerDraftWrites,
  isComposerDraftResidentSync,
  readComposerDocumentDraft,
  readComposerDocumentDraftSync,
  readComposerDraft,
  readComposerDraftSync,
  saveComposerDocumentDraft,
  saveComposerDraft,
} from '@/session/composerDraftStore';
import {
  appendComposerNode,
  applyRemoteSyncedDraftText,
  composerDocumentsEqual,
  composerDocumentHasContent,
  composerDocumentFromEncodedMessage,
  composerDocumentProjectedText,
  composerDocumentQuotes,
  emptyComposerDocument,
  hydrateComposerMessageReferenceBodies,
  mentionComposerNode,
  migrateLegacyComposerDraft,
  normalizeComposerDocument,
  reconcileComposerProjectedText,
  reconcileComposerVoiceDraft,
  replaceComposerTextRange,
  resolveComposerDraftSyncAction,
  serializeComposerDocument,
  sessionLinkComposerNode,
  slashCommandTextNode,
  textComposerDocument,
  displayComposerSlashRuntimeAliases,
  restoreComposerSlashRuntimeAliases,
  type ComposerDocument,
  type ComposerSlashRuntimeAlias,
  type ComposerVoiceDraftUpdate,
} from '@/session/composerDocument';
import { remoteRetryLabelKey } from '@/session/autoResumePresentation';
import { boundAgentReferenceText, formatModelRecoveryAction, worktreeRestoreRecheckKey } from '@cindy/maker-shared/agent-input-projection';
import {
  appendQuote,
  clearQuotes,
  getQuotes,
  hydrateQuotes,
  resolveOrderedQuoteDraft,
  truncateQuoteText,
  useSessionQuotes,
} from '@/session/chatQuoteStore';
import { QuoteCapsule } from '@/session/QuoteCapsule';
import { formatQuotesForSend, stripChatQuoteMarkerLines } from '@cindy/maker-shared/chat-quotes';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';
import {
  effectiveAgentDeviceId,
  resolveAgentLocationPick,
  resolveComposerModelPillCopy,
  intentChangesAgentLocation,
  mobileAgentLabel,
  normalizeSessionAgentSwitchIntent,
  sessionAgentSwitchIntentPatch,
  sessionAgentKind as resolveSessionAgentKind,
  sessionAgentRunsOnOtherComputer,
  supportsMobileSessionAgentSwitch,
  type MobileSessionAgentKind,
} from '@/session/sessionAgentSwitch';
import {
  findPluginEngine,
  isPluginEngineEffort,
  isPluginEngineSessionKind,
  isPluginEngineSwitchSourceAllowed,
  isSamePluginEngineChoice,
  pluginEngineExecutionDeviceId,
  pluginEngineModelName,
  pluginEnginePermissionMode,
  pluginEngineSessionCapabilities,
  resolvePluginEngineEffort,
  useControlledRemotePluginEngines,
  usePluginEngines,
  usePluginEngineUsageSupport,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  type MobilePluginEngineSelection,
  boundByokPickerEngines,
  isBoundByokRoute,
  isBoundByokSelectionAvailable,
} from '@/session/pluginEngines';
import { PluginEngineMark } from '@/session/PluginEngineMark';
import { ComposerModelEffortPill, type ComposerEffortShortcut } from '@/session/ComposerModelEffortPill';
import { formatProviderAccountLabel, resolveSessionUsageAccount } from '@/session/sessionUsageAccount';
import { switchOfferCatalogProviders, switchOfferStillCurrent, type LiveSwitchOffer } from '@/session/switchOfferCatalog';
import { useRemoteAgentCatalogs, useRemoteAgentCatalogsWithStatus } from '@/session/useRemoteAgentCatalogs';
import { isProviderShareAgentDeviceId } from '@/session/providerShareAgentDevice';
import { useSessionProviderGroup } from '@/session/useSessionProviderGroup';
import {
  acceptMobilePluginGroupSwitchOffer,
  matchesMobilePluginGroupMember,
  useMobilePluginGroupSwitchOffer,
  askMobileSessionRebalance,
  offerMobileSessionRebalance,
  useMobileSessionRebalancePrefetch,
} from '@/session/sessionRebalancePrompt';
import {
  drainComposerAnnotationSubmissions,
  drainComposerAttachments,
  queueComposerAnnotationSubmission,
} from '@/session/composerAttachmentInbox';
import {
  isHiddenPendingQueueClientId,
  isExecutionPausedLocks,
  isQueueEffectivelyPaused,
  mapVisibleQueueTargetIndex,
} from '@cindy/maker-shared/queue';
import { moveQueuedInput } from '@/session/queueMove';
import {
  buildQueuedTextMessage,
  buildQueuedMessageForEngine,
  buildQueueRowPresentation,
  confirmedQueueClientIds,
  createQueueEditTextState,
  normalizeInputProjection,
  queueEditConfirmedRemovals,
  queueEditMessageFileIds,
  queuedMessageHasEncodedQuotes,
  queuedMessageReplyQuote,
  resolveQueueEditTextSubmission,
  stopOptionsForProjection,
  type QueueEditTextState,
} from '@/session/inputProjection';
import {
  mergePendingSendItems,
  buildPendingSendItems,
  pendingSendPreparationKey,
  pendingSendItemKey,
  type MobilePendingSendActions,
  type MobilePendingSendHoldAction,
  type MobilePendingSendWaitingFor,
} from '@/session/pendingSendItems';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import {
  beginOutboxBackgroundSend, getOutboxLeftInBackgroundVersion, hasOutboxBackgroundSend, isPendingDeliveryAfterLeaving, isPendingPlainText,
  subscribeOutboxLeftInBackground,
} from '@/session/outboxBackgroundSend';
import { noteLocalSend } from '@/session/localSendMotion';
import { isSourceDeviceRemoved } from '@/session/messageSourceLabels';
import {
  appendOptimisticUserMessage,
  confirmedHistoryUserClientIds,
  mergeAnchoredOutboxOptimisticUsers,
  repliedHistoryUserClientIds,
  projectOptimisticUserMessages,
  reconcileOptimisticUserMessages,
  type OptimisticUserMessage,
} from '@/session/optimisticUserMessages';
import { historySnapshotAgedOutAnchor } from '@/session/outboxHistoryCache';
import { useWaitingComputerRecovery } from '@/session/useWaitingComputerRecovery';
import { isMaintenanceDraft } from '@/session/maintenanceOutboxDraft';
import { usePendingOutboxActions, usePendingSendActions } from '@/session/usePendingSendActions';
import {
  acquireQueueEditLock,
  commitQueueEdit,
  releaseQueueEditLockAfter,
  type QueueEditLockOwner,
} from '@/session/queueEditLifecycle';
import {
  createQueueEditDraftScope,
  type QueueEditDraftTarget,
  type ResumedQueueEdit,
} from '@/session/queueEditDraft';
import { createRemoteQueueEditLock } from '@/session/remoteQueueEditLock';
import { captureRemoteInputStop } from '@/session/remoteInputStop';
import { sessionStopRequests, useSessionStopPhase } from '@/session/sessionStopRequest';
import { clearedFailure, movedQueueRow, resumedQueue, steeringQueueRow } from '@/session/optimisticInputProjection';
import { isInputHeldByHost, trackSessionStart } from '@/session/sessionStarting';
import {
  findErrorTailClientId,
  findRetryableDismissedErrorTailClientId,
  isSessionTailContinuationSuppressed,
  isContinuationQueueItem,
  resolveSessionTailBanner,
} from '@/session/sessionTailBannerModel';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { SessionPrStrip, useSessionPrStrip } from '@/session/SessionPrStrip';
import { ComposerPrButton } from '@/session/ComposerPrButton';
import { prCapsuleKind, prCapsuleSummary } from '@/session/sessionPrStripModel';
import { WorktreeRestoreBanner } from '@/session/WorktreeRestoreBanner';
import { sessionWorktreeInfo } from '@/session/sessionWorktree';
import { buildErrorDiagnosisPrompt, type ErrorDiagnosisSource } from '@/session/errorDiagnosisPrompt';
import { useHistoryRecoveryNavigation } from '@/session/useHistoryRecoveryNavigation';
import { sessionActivitySignature, useSessionActivityInvalidation } from '@/session/useSessionActivityInvalidation';
import { useSessionMessageHistoryRead } from '@/session/useSessionMessageHistoryRead';
import { canOfferCodexHistoryRecovery } from '@cindy/maker-shared/error-redaction';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  canContinueFailedTurn,
  isRemoteExecBackgroundWakeupClientId,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  ComposerToolbarLeftGroup,
  ComposerToolbarSpacer,
  ComposerToolbarVoiceSlot,
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  MOBILE_COMPOSER_INPUT_MAX_HEIGHT,
  MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
  MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  MOBILE_COMPOSER_TOOL_GAP,
  VoiceMicWaveCaret,
  resolveMobileComposerVoiceButtonPlacement,
} from '@/session/MobileComposerInputRow';
import { ComposerFrame, nativeComposerFrameAvailable } from '@/session/ComposerFrame';
import { VoiceRecordingPillContent, useMobileVoiceRecordingTimer } from '@/session/VoiceRecordingPill';
import { VoicePillWidthFrame } from '@/session/voicePillWidthMotion';
import { useMobileVoiceProcessingIndicator } from '@/session/useMobileVoiceProcessingIndicator';
import { useHandheldSessionControls, useHandheldVoiceKey } from '@/handheld/handheldMode';
import { useComposerCardTransition } from '@/session/useComposerCardTransition';
import { ComposerKeyboardAvoidingView } from '@/session/ComposerKeyboardAvoidingView';
import { useComposerResize } from '@/session/useComposerResize';
import { useScreenKeyboard } from '@/session/chatKeyboardFollow';
import { KeyboardFollowScrollView } from '@/session/KeyboardFollowScrollView';
import { ComposerPullThroughScrollView, useComposerPullThroughBridge, type ComposerPullThroughBridge } from '@/session/composerPullThrough';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { buildSessionComposerLayout } from '@/session/sessionComposerLayout';
import { discardMobileUploadedAttachment } from '@/session/mobileAttachmentUpload';
import { useMobileLocalAttachments } from '@/session/useMobileLocalAttachments';
import { outboxUploadAdoptionKey, outboxUploadAdoptionPrefix } from '@/session/inFlightUploadAdoption';
import {
  getSentMessageImagePreview,
  pruneSentMessageImagePreviews,
  rememberOutboxImagePreviews,
  rememberSentMessageImagePreviews,
  type SentMessageImagePreviews,
} from '@/session/sentMessageImagePreviews';
import {
  buildOutboxItem,
  createOutboxClientId,
  hasActiveOutboxHandoff,
  isOutboxMessageLeaving,
  outboxDisplayItem,
  outboxItemAttachments,
  recoverOutboxItemsToComposerDraft,
  shouldHoldOutboxDispatchForConnection,
  unacknowledgedOutboxClientIds,
  type MobileOutboxConnectionState,
  type MobileOutboxDisplayItem,
  type MobileOutboxItem,
  type MobileRecoverableDraftItem,
} from '@/session/sessionOutbox';
import { buildComposerPaletteCacheKey } from '@/session/composerPaletteCache';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  isAgentCapabilitiesGenerationCurrent,
  isAgentCapabilitiesSupersededError,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import { modelSelectionCapabilityReader, type ModelSelectionCapabilities } from '@/session/modelSelectionCapabilities';
import { useModelPickerCapabilities } from '@/session/useModelPickerCapabilities';
import {
  getCachedHostCapabilitiesForDevice,
  loadHostCapabilitiesWithFallback,
  resolveHostCapabilityProbeAgents,
  useSessionCapabilitiesRefreshNonce,
} from '@/session/sessionCapabilitiesRecovery';
import {
  resolveVoiceDraftAtFinish,
  isMobileVoiceMicPermissionError,
  mobileVoiceMicPermissionError,
  mobileVoiceRealtimeAudioUnavailableError,
  type MobileVoiceState,
} from '@/session/mobileVoiceInput';
import {
  isMobileVoiceBusyState,
  resolveComposerVoiceHoldActive,
  shouldArmComposerVoiceHold,
} from '@/session/composerVoiceHold';
import { COMPOSER_TEXT_HORIZONTAL_PADDING } from '@/session/composerTextMetrics';
import {
  COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
  COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
  COMPOSER_TEXT_PADDING_BOTTOM,
  COMPOSER_TEXT_PADDING_TOP,
} from '@/session/composerTextPlatformMetrics';
import {
  isMobileRealtimeAudioAvailable,
  shouldShowMobileVoiceUi,
} from '@/session/mobileRealtimeAudio';
import {
  discardPendingPrewarm,
  prewarmMobileVoiceStart,
  takePrewarmedMobileVoiceAsr,
  type PrewarmedMobileVoiceAsr,
} from '@/session/mobileVoicePrewarm';
import {
  resolveMobileVoiceRecordingPermission,
  shouldCancelMobileVoiceForBackground,
  waitForMobileVoiceAppActive,
} from '@/session/mobileVoiceStartup';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  createMobileCindyVoiceCredential,
  MobileCindyVoiceRunContext,
} from '@/session/mobileCindyVoiceSession';
import {
  currentMobileVoiceUiLanguage,
  resolveMobileVoiceRefinementSourceLanguage,
} from '@/session/mobileVoiceLanguage';
import {
  getMobileVoiceInputHistoryForHost,
  recordMobileVoiceInputHistoryForHost,
  updateMobileVoiceInputHistoryEntryForHost,
} from '@/session/mobileVoiceHistoryStore';
import {
  hydrateMobileVoiceDictionary,
  refreshMobileVoiceDictionary,
} from '@/session/mobileVoiceDictionaryCache';
import {
  applyMobileVoiceInteractionSoundToCredential,
  hydrateMobileVoiceInteractionSounds,
} from '@/session/mobileVoiceInteractionSoundStore';
import {
  playMobileVoiceInputEndCue,
} from '@/session/mobileVoiceCue';
import {
  createMobileVoiceControllerSession,
  replayMobileVoiceAudio,
  type MobileVoiceControllerSession,
} from '@/session/mobileVoiceController';
import { createMobileSpeakerGate, warmMobileSpeakerFilter } from '@/session/mobileSpeakerFilter';
import { useMobileFailedVoiceRetry } from '@/session/useMobileFailedVoiceRetry';
import { useSpeakerFilterNotice } from '@/session/useSpeakerFilterNotice';
import {
  createMobileVoiceDictionaryLearningTracker,
  type MobileVoiceDictionaryLearningTracker,
} from '@/session/mobileVoiceDictionaryLearning';
import {
  bridgeLatestMessagePage,
  hasOlderMessagesAfterReopen,
  hasOlderMessagesByServerCount,
  listMessagesWithPayloadRetry,
  oldestMessageCursor,
  projectLoadedMessageWindowIncrementally,
  type LoadedMessageWindowProjection,
  shouldKeepOlderMessagesAffordance,
} from '@/session/messagePaging';
import {
  fetchMobileToolInputDetail,
  type MobileToolInputDetail,
  type MobileToolInputProjection,
} from '@/session/messageToolPayloadProjection';
import {
  HISTORY_BACKFILL_MAX_GAPS_PER_VISIT,
  HISTORY_GAP_MAX_CONSIDERED_PER_VISIT,
  HISTORY_GAP_PROBE_LIMIT,
  backfillHistoryWindowGap,
  findHistoryWindowGap,
  historyWindowGapKey,
} from '@/session/historyWindowGap';
import { dropSyntheticTriggerItems, isHiddenSyntheticTriggerItem, type MobileMessageRenderItem } from '@/session/messageRenderModel';
import { deriveMyQuestions, currentMyQuestion } from '@/session/myQuestions';
import { classifyNavIndexError, mergeLoadedWithIndexedQuestions } from '@/session/mobileNavIndex';
import { useMobileNavIndex } from '@/session/useMobileNavIndex';
import { resolveMobileAskQuestionSourceTarget } from '@/session/mobileQuestionJump';
import { useMobileQuestionJump, useMobileQuestionReading } from '@/session/useMobileQuestionJump';
import {
  readRestoredQuestionRow, RestoredQuestionsBar, restoredFailureStillNeedsNotice, settleRestoredFollowUpFailure, type RestoredFollowUpFailure,
} from '@/session/RestoredQuestionsBar';
import { useRouteFocusForeground, useRouteFocusJump } from '@/session/useRouteFocusJump';
import { classifyRouteFocusFailure } from '@/session/routeFocusFailure';
import { messageReadingPosition } from '@/session/messageReadingPosition';
import {
  commitMobileStreamingPrefixItems,
  type MobileStreamingRenderPrefixCache,
} from '@/session/messageRenderStreamingCache';
import {
  resolveSessionMessageEmptyState,
  shouldShowCachedHistoryNotice,
} from '@/session/sessionEmptyState';
import { deferScheduleIndexHydration } from '@/session/scheduleIndexDefer';
import { isSessionBoundToScheduleInIndexCache, sessionMayHaveScheduleRuns } from '@/session/scheduleIndex';
import { confirmArchiveWithSchedules, loadActiveBoundScheduleNames } from '@/session/archiveScheduleConfirm';
import { useTaskAutoArchive } from '@/session/useTaskAutoArchive';
import { taskAutoArchive } from '@/plugins/taskAutoArchive';
import { useSessionListActions } from '@/session/useSessionListActions';
import { markSessionScheduleRunsRead, unreadRunIdFromProjection } from '@/session/scheduleRunRead';
import {
  clearMobileRemoteAttentionReplay,
  confirmMobileScheduleRunRead,
  enqueueMobileRemoteAttentionReplay,
  isMobileRemoteAttentionReceiptCurrent,
  markMobileScheduleRunsReadOptimistically,
  revertMobileScheduleRunRead,
} from '@/session/remoteReadReplay';
import { useRemoteScheduleEventSnapshot } from '@/scheduler/remoteScheduleEvents';
import { buildSessionNativeShellLayout } from '@/session/mobileNativeShellLayout';
import { buildWideSessionNavLayout } from '@/session/wideSessionNav';
import { SessionFloatingDrawer } from '@/session/SessionTaskDrawer';
import { SessionSyncPanel } from '@/session/SessionSyncPanel';
import { ConversationTaskDrawerGesture } from '@/session/ConversationTaskDrawerGesture';
import { botGroupRoute } from '@/session/botGroupNavigation';
import {
  sessionReturnsToTaskList,
  sessionSwipeReturnsToSource,
  stackBackMatchesTaskListReturn,
  pushSessionDrillDown,
  switchDrawerSessionInPlace,
  switchSideChatInPlace,
  taskListSessionTarget,
  type SessionRouteParamsNavigation,
} from '@/session/sessionDrawerNavigation';
import {
  findStackedSessionRoute,
  navigateToCollabSession,
  resolveOrcaSourceSessionTarget,
  type CollabSessionStateLike,
} from '@/session/collabSessionNavigation';
import type { RemoteSessionListItem } from '@/session/sessionList';
import { findMobileMessageSearchHits, nextMessageSearchIndex } from '@/session/messageSearch';
import { useSessionMessageSearchSelection } from '@/session/useSessionMessageSearchSelection';
import { localizeSearchLoadEarlierAction } from '@/session/sessionSearchPresentation';
import {
  buildSearchLoadEarlierAction,
  findMobileRenderItemKeyByClientId,
  resolveSessionContentBottomInset,
} from '@/session/messageScroll';
import {
  buildMobileSessionDeepLink,
  buildMobileSessionMessageDeepLink,
  parseSessionDeepLinkUrl,
  resolveSessionLinkDeviceId,
} from '@/session/sessionLinks';
import {
  extractMobileSessionReferences,
  MobileSessionReferenceError,
  prepareMobileQueuedSessionReferences,
  prepareMobileQueuedSessionReferencesForSteer,
} from '@/session/sessionReferences';
import { compactSessionMessageLabel, mobileSessionMessageDisplayText } from '@/session/sessionMessageText';
import { copyMessageText } from '@/session/messageActions';
import {
  remoteSessionStore,
  resolveSessionWriteDevices,
  sessionMetaWriteGuard,
  sessionMetaWriteQueue,
  SESSION_CONTROL_WRITES,
  sessionPendingWrites,
  type RemoteSessionRunStatus,
  useRemoteSessionDetail,
  useSessionGoalStatus,
  useSessionInputProjection,
  useSessionMessages,
  useSessionPendingInteractions,
  useSessionPendingInteractionsAuthoritative,
  useSessionRunStatus,
  useSessionMakerTurnRunning,
  useSessionRunning,
  useSessionStarting,
  useSessionTaskUpdates,
} from '@/session/remoteSessionStore';
import { useFailedCreationReturnToEdit } from '@/session/useFailedCreationReturnToEdit';
import {
  isDeviceUnresponsiveRemoteError,
  patchSessionWithDeleteTarget,
  type MobileGoalLimitsInput,
  type MobileGoalStatusPayload,
  type MobileSessionAgentSwitchIntent,
} from '@cindy/maker-shared/device-link-contract';
import {
  type MobileRemoteMediaPresignResult,
  type MobileResolvedRemoteMedia,
} from '@/session/remoteMedia';
import {
  type RemoteMediaRequest,
  type RemoteMediaRequestOptions,
} from '@/session/remoteMediaResolveQueue';
import {
  createCachedRemoteMediaQueue,
  remoteMediaDiskSource,
  resolveImageShareUri,
  type CachedRemoteMediaQueue,
} from '@/session/cachedRemoteMediaQueue';
import { ChatFilePathContext, type ChatFilePathContextValue, type ChatFilePathTarget } from '@/session/chatFilePathContext';
import { pathDisplayName, toWorkdirRel } from '@/session/chatPathCandidate';
import type { RemoteMediaSshContext } from '@/session/fileBrowserGallery';
import { fetchRemoteAbsFileToUrl } from '@/session/remoteAbsFileFetch';
import { showActionMenu, usesSystemActionMenu } from '@/platform/chrome';
import { ChatFileChipMenuSheet } from '@/session/ChatFileChipMenuSheet';
import { MessageDeleteMenu } from '@/session/MessageDeleteMenu';
import { ModelSwitchFailure } from '@/session/ModelSwitchFailure';
import { SESSION_TRANSIENT_NOTICE_READ_MS, SessionTransientNotice, type SessionTransientNoticeValue } from '@/session/SessionTransientNotice';
import { formatLocalizedSeconds } from '@/session/sessionDurationFormat';
import {
  chatFileChipMenuRows,
  chatFileChipMenuTitle,
  type ChatFileChipMenuActionKey,
} from '@/session/chatFileChipMenuModel';
import { appendPathToComposerDocument, mergePathIntoComposerDraft, shareMimeForFileName } from '@/session/fileBrowserActions';
import { exportRemoteFileToUrl } from '@/session/fileBrowserExport';
import { normalizeRemoteOpDirEntries, parentRelPath } from '@/session/fileBrowserGrid';
import * as Clipboard from 'expo-clipboard';
import { imageMimeFromUrl } from '@/session/remoteMediaDiskCache';
import { downloadRemoteMediaShareTemp } from '@/session/remoteMediaDiskCacheExpo';
import {
  buildRewindPreviewState,
  isCommitReadyRewindState,
  rewindCommitBindOpts,
  type RewindPreviewState,
} from '@/session/rewindPreview';
import { useTaskPluginShortcuts } from '@/plugins/useTaskPluginShortcuts';
import { OpenTaskPluginShortcut } from '@/plugins/openTaskPluginShortcut';
import { MinimizedPlayBar } from '@/plugins/MinimizedPlayBar';
import { useTaskShortcuts, shortcutTestId, type TaskShortcut } from '@/session/taskShortcuts';
import { taskShortcutIcon } from '@/session/taskShortcutIcon';
import {
  buildContextUsageCreateOpts,
  canUseLocalCodexRateLimitControl,
  shouldFallbackToLegacyCodexUsage,
} from '@/session/sessionControls';
import { buildSessionOperationLayout, composerDisabledReasonI18nKey } from '@/session/sessionOperationLayout';
import { computeVanishedQueueItems, mergeSettlingItems, settleEnqueueResult } from '@/session/queueSettling';
import {
  buildMobileSystemCardData,
  commandNeedsRemoteSession,
  mergeMobileLocalSlashCommands,
  parseMobileLocalSystemCommand,
} from '@/session/systemCard';
import {
  buildLearnCardData,
  buildLearnStartRequest,
  executeMobileGoalCommand,
  mergeMobileGoalCommand,
  mergeMobileSideChatCommand,
  buildMobileSideChatDraft,
  parseMobileDesktopCommand,
} from '@/session/desktopSlashCommands';
import type {
  InputProjection,
  PendingInteraction,
  QueuedRemoteMessage,
  RemoteMessage,
  RemoteSerializedAttachment,
  RemoteSession,
} from '@/session/types';
import type {
  MobileAtResourceItem,
  MobileModelPricingMap,
  MobileSlashCommand,
  RemoteDirectoryEntry,
} from '@/device-link/mobileMakerTransport';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/i18n';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { resolveMobileUserBubbleColors, useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { isOwnUserBubble } from '@/session/userBubbleOwnership';
import { fontWeight, iconSize, iconStroke, lineHeight, navigationChrome, radius, spacing, typeScale } from '@/theme/tokens';

const COMPOSER_CONTROL_HIT_SLOP = { bottom: 8, left: 8, right: 8, top: 8 };
const COMPANION_NATIVE_HEADER_OPTIONS = { headerShown: false, headerTitle: '' } as const;
const COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT = MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT;
const COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD = 34;
const COMPOSER_INPUT_LINE_HEIGHT = MOBILE_COMPOSER_INPUT_LINE_HEIGHT;
const COMPOSER_INPUT_MAX_CONTENT_HEIGHT = MOBILE_COMPOSER_INPUT_MAX_HEIGHT;
const COMPOSER_VERTICAL_PADDING_HEIGHT = composerRowChrome.verticalPadding;
const COMPOSER_STATUS_ROW_RESERVED_HEIGHT = 28;
const COMPOSER_STACK_GAP_HEIGHT = 4;
const COMPOSER_INPUT_ROW_CHROME_HEIGHT = composerRowChrome.collapsed;
const COMPOSER_CARD_ROW_CHROME_HEIGHT = composerRowChrome.expanded;
const COMPOSER_ATTACHMENT_ERROR_MAX_LINES = 2;
const COMPOSER_COLLAPSED_ERROR_HEIGHT = lineHeight.caption + spacing.xs;
const REOPEN_MESSAGE_WINDOW_LIMITS = [20, 10, 5, 1] as const;
const TAIL_RETRY_HIDE_TIMEOUT_MS = 15_000;
const nativeConversationShareAvailable = Platform.OS === 'ios';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareCharacterAsset = require('../../assets/share/cindy-share-character.jpg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoLightAsset = require('../../assets/login/login-wordmark.png');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoDarkAsset = require('../../assets/login/login-wordmark-dark.png');

interface MessageEditingState {
  clientId: string;
  stashedDocument: ComposerDocument;
  stashedAttachments: RemoteSerializedAttachment[];
  rollbackHint: MessageEditRollbackHint;
  slashRuntimeAliases: ComposerSlashRuntimeAlias[];
}

interface QueueEditingState {
  clientId: string;
  draftTarget?: QueueEditDraftTarget;
  resumed: boolean;
  stashedDraft: string;
  stashedDocument: ComposerDocument;
  stashedAttachments: RemoteSerializedAttachment[];
  messageFileIds: ReadonlySet<string>;
  removedMessageFiles: RemoteSerializedAttachment[];
  stopTrackingMessageFiles: () => void;
  textState: QueueEditTextState;
}

interface ComposerRuntimeSummary {
  modelSummary: string;
  permissionLabel: string;
  permissionMode: string;
}

function buildComposerRuntimeSummary(
  session: RemoteSession,
  runtime: MobileSessionRuntimeOptions,
  catalogModelName?: string,
): ComposerRuntimeSummary {
  const modelLabel = composerModelLabel(session.model, catalogModelName, runtime.currentModel?.label);
  const effortLabel = effortLabelFromRuntime(runtime, session.effort);
  return {
    modelSummary: [modelLabel, effortLabel].filter(Boolean).join(' · '),
    permissionLabel: choiceLabel(runtime.permissionOptions, session.permissionMode),
    permissionMode: session.permissionMode,
  };
}

function choiceLabel(options: readonly { id: string; label: string }[], value: string | null | undefined): string {
  if (!value) return '';
  return options.find((option) => option.id === value)?.label ?? value;
}

const SESSION_READ_ACK_DWELL_MS = 200;

function isChannelNotAllowedError(err: unknown): boolean {
  const formatted = formatRemoteError(err);
  return (
    formatted.includes('CHANNEL_NOT_ALLOWED') || formatted.includes('DEVICE_LINK_CHANNEL_NOT_ALLOWED')
  );
}

function isRetryableEnqueueTransportError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'NOT_CONNECTED' || code === 'BACKPRESSURE') return true;
  const formatted = formatRemoteError(err);
  return (
    formatted.includes('[NOT_CONNECTED]')
    || formatted.includes('[DEVICE_LINK_NOT_CONNECTED]')
    || formatted.includes('[BACKPRESSURE]')
  );
}

function isAutoRecoveringSessionReferencePreparationError(err: unknown): boolean {
  return (
    isAutoRecoveringRemoteError(err)
    || (err instanceof MobileSessionReferenceError && err.code === 'SESSION_REFERENCE_OFFLINE')
  );
}

const ENQUEUE_RECONNECT_RETRIES = 3;
const ENQUEUE_RECONNECT_BACKOFF_MS = 300;

const COMPOSER_ACTIVITY_SETTLE_MS = 600;
const MOBILE_AGENT_PREWARM_INTERVAL_MS = 30_000;
const EMPTY_PROVIDER_VIEWS: readonly ProviderView[] = [];
const EMPTY_SUBSCRIPTION_TOPICS: readonly Topic[] = [];
const EMPTY_MODEL_OPTIONS: readonly MobileModelOption[] = [];
const RETURN_FALSE_ASYNC = () => Promise.resolve(false);
const RETURN_FALSE = () => false;
const REJECT_UNMOUNTED_CAPABILITIES = () => Promise.reject(new Error('unmounted'));
const EMPTY_CLIENT_IDS: ReadonlySet<string> = new Set();
const EMPTY_MESSAGES: readonly RemoteMessage[] = [];

const EMPTY_SETTLING_ITEMS: readonly QueuedRemoteMessage[] = [];
const EMPTY_SETTLING_BASELINE: {
  sessionId: string;
  queue: readonly QueuedRemoteMessage[];
  steeringSource: readonly string[];
  steeringClientIds: ReadonlySet<string>;
} = { sessionId: '', queue: [], steeringSource: [], steeringClientIds: new Set() };

function recoveryClientId(recovery: unknown): string | null {
  const rec = recovery as { kind?: unknown; clientId?: unknown; item?: { clientId?: unknown } } | null | undefined;
  const clientId = rec?.kind === 'active-turn' ? rec.item?.clientId : rec?.kind === 'queue-head' ? rec.clientId : undefined;
  return typeof clientId === 'string' && clientId.trim().length > 0 ? clientId.trim() : null;
}

function isRemoteSessionMissing(row: RemoteSession | null | undefined): boolean {
  return !row || row.pendingLocalCreation === true;
}

function outboxItemDraftText(item: MobileOutboxItem): string {
  return (item.quotesEncoded ? stripChatQuoteMarkerLines(item.text) : item.text).trim();
}

function attachmentIdSetsEqual(
  a: readonly { id: string }[] | undefined,
  b: readonly { id: string }[] | undefined,
): boolean {
  const idsA = (a ?? []).map((item) => item.id).sort();
  const idsB = (b ?? []).map((item) => item.id).sort();
  return (
    idsA.length === idsB.length && idsA.every((id, index) => id === idsB[index])
  );
}

function restoreRecoverableItemsToDraft(
  draftSessionId: string,
  sessionItems: readonly MobileRecoverableDraftItem[],
): void {
  {
    const existingVisibleText = readComposerDraftSync(draftSessionId)?.trim() ?? '';
    const existingQuotes = [...getQuotes(draftSessionId)];
    const existingOrderedDraft = resolveOrderedQuoteDraft(
      draftSessionId,
      existingVisibleText,
      existingQuotes,
    );
    const existingDocument = readComposerDocumentDraftSync(draftSessionId)
      ?? migrateLegacyComposerDraft(existingVisibleText, existingQuotes, existingOrderedDraft?.encodedBody);
    const existingEncodedBody = serializeComposerDocument(existingDocument).text;
    const recovery = recoverOutboxItemsToComposerDraft(sessionItems, {
      visibleText: existingVisibleText,
      encodedBody: existingEncodedBody,
      quotes: existingQuotes,
      document: existingDocument,
    });
    if (recovery.visibleText || recovery.quotes.length > 0) {
      saveComposerDraft(draftSessionId, recovery.visibleText);
      saveComposerDocumentDraft(
        draftSessionId,
        recovery.document,
      );
      clearQuotes(draftSessionId);
    }
  }
}

interface ImmediateComposerDraftScope {
  document: ComposerDocument;
  ordered: ReturnType<typeof resolveOrderedQuoteDraft>;
  quotes: ReturnType<typeof getQuotes>;
}

function createCompanionPortrait({ avatar, ...identity }: Omit<ComponentProps<typeof RemoteCompanionAvatar>, 'avatar' | 'size' | 'framed'> & {
  avatar: ComponentProps<typeof RemoteCompanionAvatar>['avatar'] | null | undefined;
}) {
  return (size: number) => avatar ? <RemoteCompanionAvatar {...identity} avatar={avatar} size={size} framed /> : undefined;
}

function readImmediateComposerDraftScope(
  sessionId: string,
  routeDraft: string | null,
): ImmediateComposerDraftScope {
  const storedDocument = readComposerDocumentDraftSync(sessionId);
  const useRouteDraft = !!routeDraft && storedDocument?.nodes.length === 0;
  const visibleText = (useRouteDraft ? routeDraft : readComposerDraftSync(sessionId)) || routeDraft || '';
  const quotes = getQuotes(sessionId);
  const ordered = resolveOrderedQuoteDraft(sessionId, visibleText, quotes);
  let document: ComposerDocument;
  if (storedDocument && !useRouteDraft) {
    document = storedDocument;
    for (const quote of quotes) {
      document = appendComposerNode(document, { type: 'quote', quote });
    }
  } else {
    document = migrateLegacyComposerDraft(visibleText, quotes, ordered?.encodedBody);
  }
  return { document, ordered, quotes };
}

function composerDraftScopeKey(sessionId: string, routeDraft: string | null): string {
  return JSON.stringify([sessionId, routeDraft ?? '']);
}

const MemoizedSessionScreenContent = memo(SessionScreenContent);

export default function SessionScreen() {
  return (
    <SessionTaskLayout>
      {(chrome) => (
        <RenderDiagnosticBoundary name="session-root">
          <MemoizedSessionScreenContent {...chrome} />
        </RenderDiagnosticBoundary>
      )}
    </SessionTaskLayout>
  );
}

function SessionScreenContent({ beforeSessionSwitchRef, deferSendNavigationRef, newSessionActionRef, prepareSessionRemovalAdvance, resolvedDeviceId, resolvedSessionId, shareRouteHandoff, resumeHomeMove, preserveLocalDraftOnRebind }: SessionTaskChrome) {
  const styles = useThemedStyles(makeStyles);
  const composerPullThrough = useComposerPullThroughBridge();
  const { colors, mode } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const params = useLocalSearchParams<{
    sessionId: string;
    sessionEntry?: string;
    taskListEntry?: string;
    notificationResponse?: string;
    resourceKind?: string;
    resourceHistorySessionId?: string;
    resourceCollectionId?: string;
    resourceId?: string;
    resourceThreadRootSessionId?: string;
    resourceThreadRootClientId?: string;
    deviceId?: string;
    deviceIdSource?: string;
    deviceName?: string;
    draft?: string;
    goalError?: string;
    goalObjective?: string;
    goalLimits?: string;
    focusClientId?: string;
    focusComposerRequestKey?: string;
    focusRequestKey?: string;
    visualFocusComposer?: string;
    openSearch?: string;
    openSearchRequest?: string;
    visualOpenSearch?: string;
    visualSearchQuery?: string;
    companionSettings?: string;
    offlineWatchGeneration?: string;
  }>();
  const sessionId = resolvedSessionId || (readRouteParam(params.sessionId) ?? '');
  const notificationResponse = readRouteParam(params.notificationResponse);
  const syncedNotificationResponseRef = useRef<string | null>(null);
  const shareSelectionActive = useShareSelectionActive(sessionId);
  const shareSelectionCount = useShareSelectionCount();
  const shareSelectionRevision = useShareSelectionRevision();
  const listedSession = remoteSessionStore.getSessions?.()?.find((item) => item.id === sessionId);
  const deviceId = resolvedDeviceId;
  const rewindRequestSeqRef = useRef(0);
  const routeDeviceName = readRouteParam(params.deviceName);
  const routeDraft = readRouteParam(params.draft);
  const routeFocusClientId = readRouteParam(params.focusClientId);
  const routeFocusComposerRequestKey = readRouteParam(params.focusComposerRequestKey);
  const routeFocusRequestKey = readRouteParam(params.focusRequestKey);
  const visualFocusComposer = MOBILE_VISUAL_MOCK_ENABLED && readRouteParam(params.visualFocusComposer) === '1';
  const visualOpenSearch = MOBILE_VISUAL_MOCK_ENABLED && readRouteParam(params.visualOpenSearch) === '1';
  const visualSearchQuery = MOBILE_VISUAL_MOCK_ENABLED ? readRouteParam(params.visualSearchQuery) : null;
  const navigation = useNavigation<SessionRouteParamsNavigation & {
    isFocused(): boolean;
    addListener(event: 'beforeRemove', callback: () => void): () => void;
    setOptions(options: { animation?: 'none' | 'default' }): void;
    getState(): CollabSessionStateLike | undefined;
  }>();
  const credentialNoticeAlias = deviceId && deviceId === listedSession?.canonicalDeviceId
    && !isScopedPeer(deviceId) && !isScopedPeer(listedSession.deviceLinkDeviceId)
    ? listedSession.deviceLinkDeviceId : undefined;
  useEffect(() => subscribeSessionCredentialSwitchNotices(
    deviceId, sessionId, () => navigation.isFocused(), (key) => Alert.alert(t(key)), credentialNoticeAlias,
  ), [credentialNoticeAlias, deviceId, navigation, sessionId, t]);
  const router = useRouter();
  const route = useRoute();
  const swipeReturnsToSource = useNavigationState(state => sessionSwipeReturnsToSource(state, route.key));
  const nativeBackMatchesHome = useNavigationState(state => stackBackMatchesTaskListReturn(state, route.key));
  const messageAuthorityRef = useRef<ReturnType<
    typeof remoteSessionStore.enterSessionMessageDetail
  > | null>(null);
  const messageScreenFocusedRef = useRef(false);
  const messageAppActiveRef = useRef(getEffectiveAppState() === 'active');
  const [appStateActive, setAppStateActive] = useState(messageAppActiveRef.current);
  const isReadingPositionActive = useCallback(
    () => messageScreenFocusedRef.current && messageAppActiveRef.current, []);
  const handledMessageReloadRevisionRef = useRef(0);
  const completedMessageReloadRevisionRef = useRef(0);
  const attemptedMessageReloadKeyRef = useRef<string | null>(null);
  const [messageReloadRevision, setMessageReloadRevision] = useState(0);
  const messageReloadRevisionRef = useRef(0);
  messageReloadRevisionRef.current = messageReloadRevision;
  useFocusEffect(
    useCallback(() => {
      const releaseRecoveryFocus = focusRecoverySession(deviceId, sessionId);
      messageScreenFocusedRef.current = true;
      messageAppActiveRef.current = getEffectiveAppState() === 'active';
      setAppStateActive(messageAppActiveRef.current);
      if (messageAppActiveRef.current) {
        messageAuthorityRef.current = remoteSessionStore.enterSessionMessageDetail(sessionId);
        setMessageReloadRevision((value) => value + 1);
      }
      return () => {
        releaseRecoveryFocus();
        messageScreenFocusedRef.current = false;
        sessionOpenFor(deviceId, sessionId)?.leave();
        findRemoteHistoryView(deviceId, sessionId)?.setActive(false);
        const authority = messageAuthorityRef.current;
        messageAuthorityRef.current = null;
        if (authority) {
          remoteSessionStore.leaveSessionMessageDetail(sessionId, 'detail-blur', authority);
        }
      };
    }, [deviceId, notificationResponse, sessionId]),
  );
  useEffect(() => {
    const updateActive = (active: boolean) => {
      if (active === messageAppActiveRef.current) return;
      messageAppActiveRef.current = active;
      setAppStateActive(active);
      if (!active) {
        sessionOpenFor(deviceId, sessionId)?.leave();
        findRemoteHistoryView(deviceId, sessionId)?.setActive(false);
        const authority = messageAuthorityRef.current;
        messageAuthorityRef.current = null;
        if (authority) {
          remoteSessionStore.leaveSessionMessageDetail(sessionId, 'app-background', authority);
        }
        return;
      }
      if (!messageScreenFocusedRef.current || messageAuthorityRef.current) return;
      messageAuthorityRef.current = remoteSessionStore.enterSessionMessageDetail(sessionId);
      findRemoteHistoryView(deviceId, sessionId)?.setActive(true);
      setMessageReloadRevision((value) => value + 1);
    };
    const subscription = subscribeAppForegroundState(state => updateActive(state === 'active'));
    updateActive(getEffectiveAppState() === 'active');
    return () => subscription.remove();
  }, [deviceId, sessionId]);
  const auth = useAuth();
  const outboxOwner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const adaptiveWindow = useAdaptiveWindow();
  const windowDimensions = useAdaptiveWindowDimensions();
  const insets = adaptiveWindow.insets;
  const pluginScreenFocused = useIsFocused();
  const keyboardState = useMobileKeyboardState(pluginScreenFocused);
  const [inlineEditing, setInlineEditing] = useState(false);
  const {
    getDevicePresenceEpoch,
    getPresenceAvailability,
    getPresenceSnapshots,
    getSubscriptionIdentity,
    trackSubscriptionWait,
    onAgentsChanged,
    readDeviceList,
    holdBackgroundConnection,
    recoverWaitingPeer,
    beginTaskSync,
    watchHistorySession,
    invoke,
    openLink,
    reopenLink,
    subscribe,
    unsubscribe,
  } = useDeviceLinkActions();
  const {
    connectionEpoch,
    connectionIssue,
    status,
    presenceAvailable,
    devicePresenceEpoch: sessionDevicePresenceEpoch,
    peerSnapshot: sessionPeerSnapshot,
  } = useDeviceLinkPeerDetail(deviceId);
  void presenceAvailable;
  void sessionDevicePresenceEpoch;
  const { missing: returnFromMissingSession, returning: leavingMissingSession } = useViewedSession(deviceId, sessionId, status, readDeviceList);
  const agentNetUpgrade = useAgentNetUpgradePrompt(sessionPeerSnapshot);
  const agentNetRefusalReason = useMobileAgentNetVisibleRefusalReason();
  const revokedDevices = useRevokedDevices();
  const unresponsiveDevices = useUnresponsiveDevices();
  const maker = useMobileMakerTransport(deviceId);
  const currentSession = useRemoteSessionDetail(deviceId, sessionId);
  const currentSessionRef = useRef(currentSession);
  currentSessionRef.current = currentSession;
  const { deviceName, knownDeviceName, knownDevices } = useResolvedDeviceName({
    deviceId,
    routeDeviceName,
    sessionDeviceName: currentSession?.deviceLinkDeviceName ?? listedSession?.deviceLinkDeviceName,
    readDeviceList,
    status,
    connectionEpoch,
  });
  useFocusEffect(useCallback(() => {
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId, deviceName: knownDeviceName ?? '', sessionId } });
  }, [deviceId, knownDeviceName, sessionId]));
  const creationTask = useNewSessionCreationTask(sessionId);
  const creationBlocksReads = currentSession?.pendingLocalCreation === true
    || creationTask?.status === 'running' || creationTask?.status === 'create-failed';
  const pendingHostDialogueCreation = usePendingHostDialogueCreation(sessionId, deviceId);
  const sessionSyncBlocked = creationBlocksReads || pendingHostDialogueCreation;
  const sideChatPending = currentSession?.source === 'side-chat' && currentSession.pendingLocalCreation === true;
  const remoteHistoryAvailable = !sideChatPending && status === 'online' && getPresenceAvailability(deviceId) !== false;
  const localNetworkStatus = useLocalNetworkStatus();
  const showCachedHistoryNotice = localNetworkStatus !== 'unavailable'
    && shouldShowCachedHistoryNotice(status, getPresenceAvailability(deviceId));
  const sideChatParent = useRemoteSessionDetail(deviceId, currentSession?.source === 'side-chat' ? (currentSession.parentSessionId ?? '')
      : '');
  const sideChatBoundary = mobileSessionHistoryBoundary(currentSession);
  const unfilteredHistoryView = useRemoteHistoryView(deviceId, sessionId, maker,
    () => messageScreenFocusedRef.current && messageAppActiveRef.current, remoteHistoryAvailable && !creationBlocksReads);
  const currentClearedAt = Date.parse(currentSession?.clearedAt ?? '');
  const clearedAtMs = Number.isFinite(currentClearedAt) ? currentClearedAt : null;
  const historyView = useMemo(() => ({ ...unfilteredHistoryView,
    snapshot: earlierHistoryAfter(historyAfter(unfilteredHistoryView.snapshot, sideChatBoundary)!,
      clearedAtMs === null ? null : clearedAtMs + 1),
  }), [unfilteredHistoryView.view, unfilteredHistoryView.snapshot, unfilteredHistoryView.needsRawHistory, unfilteredHistoryView.cacheRestoring, sideChatBoundary, clearedAtMs]);
  useEffect(() => {
    if (messageScreenFocusedRef.current && messageAppActiveRef.current) historyView.view.setActive(true);
  }, [connectionEpoch, messageReloadRevision, historyView.view]);
  const routeFocusKey = routeFocusClientId
    ? `${sessionId}:${routeFocusClientId}:${routeFocusRequestKey ?? 'default'}`
    : null;
  const questionReading = useMobileQuestionReading({
    accountGeneration: auth.accountGeneration, deviceId, sessionId, tail: historyView.view,
    clearedAtMs, sideChatBoundary, remoteHistoryAvailable, routeFocusKey,
  });
  const exitQuestionReading = questionReading.exit;
  const detachedReading = questionReading.active !== null;
  const renderHistoryView = questionReading.active?.section ?? historyView.view;
  const renderHistorySnapshot = questionReading.snapshot ?? historyView.snapshot;
  const inheritedMessages = useSessionMessages(sessionId, deviceId);
  const rawMessages = useMemo(() => sideChatBoundary === undefined ? inheritedMessages
    : inheritedMessages.filter(
            (message) => Date.parse(message.createdAt) >= sideChatBoundary), [inheritedMessages, sideChatBoundary]);
  const historyHandoff = useMemo(() => new HistoryViewHandoff<RemoteMessage>(
    (row) => row.agentMeta?.isStreaming === true,
  ), [historyView.view]);
  const handoff = useMemo(() => historyHandoff.reconcile(historyView.snapshot, rawMessages),
    [historyHandoff, rawMessages, historyView.snapshot]);
  const rawFallbackLoggedKeyRef = useRef('');
  useEffect(() => {
    if (!deviceId || !sessionId) return;
    const taskKey = `${deviceId}:${sessionId}`;
    if (
      !historyView.cacheRestoring
      && !historyView.snapshot.ready
      && !isHistoryViewUnavailable(historyView.snapshot.error)
      && rawMessages.length > 0
      && rawFallbackLoggedKeyRef.current !== taskKey
    ) {
      rawFallbackLoggedKeyRef.current = taskKey;
      const newestCreatedAtMs = Date.parse(rawMessages[rawMessages.length - 1]?.createdAt ?? '');
      mobileDebugLog('info', 'recovery', 'history raw fallback shown', {
        hostRef: deviceId.slice(0, 8),
        sessionRef: sessionId.slice(0, 8),
        rawCount: rawMessages.length,
        newestAgeMs: Number.isFinite(newestCreatedAtMs) ? Math.max(0, Date.now() - newestCreatedAtMs) : null,
      });
    }
  }, [deviceId, sessionId, historyView.cacheRestoring, historyView.snapshot.ready, historyView.snapshot.error, rawMessages]);
  const messages = handoff.messages;
  const messageStructureToken = remoteSessionStore.getSessionMessageStructureToken(sessionId);
  const filteredMessageIndexes = useMemo(() => new Set(sideChatBoundary === undefined ? [] : messages.keys()), [messages, sideChatBoundary]);
  const messageStructureChangedIndexes = sideChatBoundary === undefined ? remoteSessionStore
    .getSessionMessageStructureChangedIndexes(sessionId) : filteredMessageIndexes;
  const latestMessagesRef = useRef(messages);
  latestMessagesRef.current = messages;
  const sessionRetention = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionRetention(sessionId),
  );
  const isScheduleDetail = sessionRetention === 'schedule';
  const pending = useSessionPendingInteractions(sessionId);
  const pendingInteractionsAuthoritative = useSessionPendingInteractionsAuthoritative(sessionId);
  const inputProjection = useSessionInputProjection(sessionId);
  const restoredQuestionIdsRef = useRef<readonly string[] | undefined>(undefined);
  restoredQuestionIdsRef.current = inputProjection.restoredQuestionClientIds;
  const remoteSessionRunning = useSessionRunning(sessionId);
  const makerTurnRunning = useSessionMakerTurnRunning(sessionId);
  const recommendationSession = currentSession;
  const remoteSessionRunStatus = useSessionRunStatus(sessionId);
  const currentRecoveryClientId = recoveryClientId(inputProjection.recovery);

  const activeError = useMemo(() => {
    const message = inputProjection.error;
    if (!message) return null;
    const terminal = remoteSessionRunStatus.terminalError;
    return {
      message,
      reason: inputProjection.errorReason,
      targetClientId: inputProjection.tailRecovery?.targetClientId ?? currentRecoveryClientId,
      clientId: inputProjection.errorPersistId ?? (terminal?.message === message ? terminal.clientId : null),
    };
  }, [inputProjection.error, inputProjection.errorReason, inputProjection.errorPersistId, remoteSessionRunStatus.terminalError,
    inputProjection.tailRecovery?.targetClientId, currentRecoveryClientId]);
  const taskUpdates = useSessionTaskUpdates(sessionId);
  const activeComposerDraftScopeKey = composerDraftScopeKey(sessionId, routeDraft);
  const preservesTeammateDraftEdits = Platform.OS === 'ios' && readRouteParam(params.resourceKind) === 'bot'
    && readRouteParam(params.resourceCollectionId) === 'teammates'
    && !readRouteParam(params.resourceThreadRootSessionId) && !readRouteParam(params.resourceThreadRootClientId);
  const [composerDraftStateKey, setComposerDraftStateKey] = useState(activeComposerDraftScopeKey);
  const [composerDraftSource, setComposerDraftSource] = useState(() =>
    createComposerDraftSource(readImmediateComposerDraftScope(sessionId, routeDraft).document),
  );
  const activeComposerDraftSourceRef = useRef(composerDraftSource);
  useEffect(() => {
    activeComposerDraftSourceRef.current = composerDraftSource;
  }, [composerDraftSource]);
  const [composerDraftHydrated, setComposerDraftHydrated] = useState(false);
  const appliedRouteDraftRef = useRef<string | null>(null);
  const draftRef = useRef(composerDraftSource.getSnapshot().draft);
  const composerDocumentRef = useRef<ComposerDocument>(composerDraftSource.getSnapshot().document);
  if (composerDraftStateKey !== activeComposerDraftScopeKey) {
    const nextScope = readImmediateComposerDraftScope(sessionId, routeDraft);
    const nextDraft = composerDocumentProjectedText(nextScope.document);
    setComposerDraftStateKey(activeComposerDraftScopeKey);
    setComposerDraftSource(createComposerDraftSource(nextScope.document));
    setComposerDraftHydrated(false);
    appliedRouteDraftRef.current = null;
    composerDocumentRef.current = nextScope.document;
    draftRef.current = nextDraft;
  }
  const conversationShareSvgRef = useRef<ConversationShareSvgHandle | null>(null);
  const topOverlayRef = useRef<ViewInstance>(null);
  const bottomOverlayRef = useRef<ViewInstance>(null);
  const shareSelectionActiveRef = useRef(shareSelectionActive);
  shareSelectionActiveRef.current = shareSelectionActive;
  const shareSelectionRevisionRef = useRef(shareSelectionRevision);
  shareSelectionRevisionRef.current = shareSelectionRevision;
  const shareOperationSeqRef = useRef(0);
  const [conversationShareBusyTarget, setConversationShareBusyTarget] = useState<'image' | 'markdown' | null>(null);
  const conversationShareBusy = conversationShareBusyTarget !== null;
  const [shareCharacterSrc, setShareCharacterSrc] = useState<string | null>(null);
  const [shareLogoSrc, setShareLogoSrc] = useState<string | null>(null);
  const shareLogoModeRef = useRef<string | null>(null);
  const quotes = useSessionQuotes(sessionId);
  const handleQuoteSelection = useCallback((quote: { text: string }) => {
    appendQuote(sessionId, { text: truncateQuoteText(quote.text) });
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [sessionId]);
  useEffect(() => {
    shareOperationSeqRef.current += 1;
    setConversationShareBusyTarget(null);
    shareSelectionStore.exitIfNotSession(sessionId);
    return () => {
      shareOperationSeqRef.current += 1;
      if (shareSelectionStore.getActiveSessionId() === sessionId) shareSelectionStore.exit();
    };
  }, [sessionId]);
  useEffect(() => {
    if (!nativeConversationShareAvailable || !shareSelectionActive) return undefined;
    let cancelled = false;
    const logoNeedsLoad = shareLogoModeRef.current !== mode || !shareLogoSrc;
    void Promise.all([
      shareCharacterSrc
        ? Promise.resolve(shareCharacterSrc)
        : bundledAssetToDataUri(shareCharacterAsset, 'image/jpeg'),
      logoNeedsLoad
        ? bundledAssetToDataUri(
            mode === 'dark' ? shareLogoDarkAsset : shareLogoLightAsset,
            'image/png',
          )
        : Promise.resolve(shareLogoSrc),
    ]).then(([character, logo]) => {
      if (cancelled) return;
      shareLogoModeRef.current = mode;
      setShareCharacterSrc(character);
      setShareLogoSrc(logo);
    });
    return () => { cancelled = true; };
  }, [mode, shareCharacterSrc, shareLogoSrc, shareSelectionActive]);
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const [contextSheetView, setContextSheetView] = useState<'main' | 'goal' | CollabSheetView>('main');
  const contextSheetMediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [permissionSheetOpen, setPermissionSheetOpen] = useState(false);
  const [modelSheetAgentKind, setModelSheetAgentKind] = useState<MobileSessionAgentKind>('claude-code');
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [mediaAssetAttachments, setMediaAssetAttachments] = useState<Record<string, string>>({});
  const mediaAssetAttachmentsRef = useRef(mediaAssetAttachments);
  mediaAssetAttachmentsRef.current = mediaAssetAttachments;
  const mediaTapAcceptedRef = useRef(false);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const attachmentPreviewsRef = useRef(attachmentPreviews);
  attachmentPreviewsRef.current = attachmentPreviews;
  const [composerPreviewAttachmentId, setComposerPreviewAttachmentId] = useState<string | null>(null);
  const syncedComposerDraftRef = useRef<UseSyncedComposerDraftResult | null>(null);
  const uploadsBeforeHydration = useRef(new Set<string>());
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(() => readRouteParam(params.goalError));
  const [goalRestore, setGoalRestore] = useState<{ sessionId: string; objective: string; limits?: MobileGoalLimitsInput;
  } | null>(() => {
    const objective = readRouteParam(params.goalObjective);
    if (!objective) return null;
    const limits = parseGoalLimitsRouteParam(readRouteParam(params.goalLimits));
    return { sessionId: readRouteParam(params.sessionId) ?? '', objective, ...(limits ? { limits } : {}) };
  });
  const goalRestoreForSession =
    goalRestore && goalRestore.sessionId === sessionId ? goalRestore : undefined;
  useEffect(() => {
    if (goalError) {
      setContextSheetView('goal');
      setContextSheetOpen(true);
    }
  }, [goalError]);
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setGoalRestore(null);
      setGoalError(null);
    }
  }, [sessionId]);
  const [attachmentNotice, setAttachmentNotice] = useState<{ message: string; uploadLocalId?: string } | null>(null);
  const setAttachmentError = useStableCallback((message: string | null, context?: { uploadLocalId?: string }) => {
    setAttachmentNotice(message ? { message, uploadLocalId: context?.uploadLocalId } : null);
  });
  const composerAnnotationsRef = useRef<UseComposerImageAnnotationsResult | null>(null);
  const {
    pendingUploads,
    pastePlaceholderCount,
    beginPastePlaceholders,
    failPastePlaceholders,
    addImages: addLocalImageAttachments,
    addDocument: addLocalFileAttachment,
    addPastedImages: addPastedImageAttachments,
    enqueueUploads,
    removePendingUpload,
    retryPendingUpload,
    discardAllPendingUploads,
    discardAllPendingUploadsForScopeChange,
    canKeepUploadDraft,
    waitForPendingUploads,
    beginOutboxAttachmentHandoff,
    getUploadedSource,
    insertUploadedAttachment,
    getUploadedAttachmentId,
    releaseUploadedSources,
    waitForPastePlaceholdersSettled,
    hasPastePlaceholders,
    getPendingUploadCount,
    hasAttachmentInput,
    watchForNewAttachments,
  } = useMobileLocalAttachments({
    attachmentScopeKey: sessionId,
    draftOwner: !isScopedPeer(deviceId) ? outboxOwner : undefined,
    keepUploadsOnLeave: () => (
      !queueEditingRef.current && !messageEditingRef.current && sessionRemovedKeyRef.current !== sessionId
      && currentSession?.status !== 'archived' && currentSession?.status !== 'deleted'
    ),
    deviceId,
    getAccessToken: auth.getAccessToken,
    getAttachmentCount: () => attachmentsRef.current.length,
    onUploaded: (rawAttachment, candidate) => {
      if (attachmentsRef.current.some(item => item.id === rawAttachment.id)) return;
      const attachment = composerAnnotationsRef.current
        ?.decorateUploadedAttachment(rawAttachment, candidate) ?? rawAttachment;
      attachmentsRef.current = insertUploadedAttachment(attachmentsRef.current, attachment);
      if (candidate.kind === 'image') {
        setAttachmentPreviews((current) => {
          const next = { ...current, [attachment.id]: candidate.uri };
          attachmentPreviewsRef.current = next;
          return next;
        });
      }
      if (candidate.sourceId) {
        const sourceId = candidate.sourceId;
        setMediaAssetAttachments((current) => {
          const next = { ...current, [sourceId]: attachment.id };
          mediaAssetAttachmentsRef.current = next;
          return next;
        });
      }
      setAttachments((current) => insertUploadedAttachment(current, attachment));
      if (queueEditingRef.current || messageEditingRef.current || isCompanionSubpage) return;
      const draft = syncedComposerDraftRef.current;
      if (remoteHistoryAvailable && draft?.localHydrated) draft.syncUploadedAttachment(attachment);
      else uploadsBeforeHydration.current.add(attachment.id);
    },
    onError: setAttachmentError,
    onPickerSettled: () => { resumeHomeMoveIfIdle(); },
    onPicked: () => {
      setContextSheetOpen(false);
      requestAnimationFrame(() => composerInputRef.current?.focus());
    },
  });
  const attachmentError = attachmentNotice?.uploadLocalId && !pendingUploads.some(
    upload => upload.localId === attachmentNotice.uploadLocalId && upload.failed,
  ) ? null : attachmentNotice?.message ?? null;
  useEffect(() => {
    outboxSessionAliveRef.current = sessionId;
    return () => { outboxSessionAliveRef.current = null; };
  }, [sessionId]);
  const [queueEditing, setQueueEditing] = useState<QueueEditingState | null>(null);
  const [messageEditing, setMessageEditing] = useState<MessageEditingState | null>(null);
  const messageEditingRef = useRef<MessageEditingState | null>(null);
  const [messageEditSubmitting, setMessageEditSubmitting] = useState(false);
  const messageEditSubmittingRef = useRef(false);
  const messageEditLockGenerationRef = useRef(0);
  const messageEditSeqRef = useRef(0);
  const [voiceStartPending, setVoiceStartPending] = useState(false);
  const voiceStartPendingSeqRef = useRef(0);
  const voiceStartedOnPressInRef = useRef(false);
  const [voiceState, setVoiceStateInternal] = useState<MobileVoiceState>('idle');
  const { prompt: promptRecommendation, dismiss: dismissPromptRecommendation } = usePromptRecommendation({
    ownerId: auth.user?.id, deviceId, sessionId, maker,
    completedReply: messages.findLast(m => m.role === 'user' || m.role === 'assistant' || m.role === 'error')?.role === 'assistant'
      && (recommendationSession?.activeTurnStartedAt ?? 0) < (recommendationSession?.lastTurnEndedAt ?? 0),
    available: composerDraftHydrated && remoteHistoryAvailable && !revokedDevices.has(deviceId) && !unresponsiveDevices.has(deviceId),
    connectionEpoch,
    agentKind: recommendationSession
      ? (isPluginEngineSessionKind(recommendationSession.agentKind) ? 'acp' : agentKindForSession(recommendationSession))
      : null,
    revision: recommendationSession?.lastTurnEndedAt, running: remoteSessionRunning,
    composerSource: composerDraftSource,
    queueEditing: queueEditing !== null || messageEditing !== null,
    hasAttachments: attachments.length > 0 || pendingUploads.length > 0 || pastePlaceholderCount > 0,
    hasTerminalError: remoteSessionRunStatus.hasTerminalError === true,
    voiceIsBusy: voiceStartPending || isMobileVoiceBusyState(voiceState),
  });
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const failedVoiceRetry = useMobileFailedVoiceRetry(JSON.stringify([auth.accountGeneration, sessionId]));
  const voiceRetryRunSeqRef = useRef(0);
  const voiceRetryAbortRef = useRef<AbortController | null>(null);
  const {
    visible: voiceSpeakerFiltered,
    show: showVoiceSpeakerFiltered,
    clear: clearVoiceSpeakerFiltered,
  } = useSpeakerFilterNotice();
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  const [voiceCaretPlacementPending, setVoiceCaretPlacementPending] = useState(false);
  const voiceCaretPlacementSeqRef = useRef(0);
  const [composerVoiceHoldArmed, setComposerVoiceHoldArmed] = useState(false);
  const voiceStateTransitionRef = useRef<MobileVoiceState>('idle');
  const setVoiceState = useCallback((next: MobileVoiceState) => {
    if (shouldArmComposerVoiceHold(voiceStateTransitionRef.current, next)) {
      setComposerVoiceHoldArmed(true);
    }
    voiceStateTransitionRef.current = next;
    setVoiceStateInternal(next);
    setVoiceStartPending(false);
  }, []);
  const [searchOpen, setSearchOpen] = useSessionHistorySearch(
    readRouteParam(params.openSearch), readRouteParam(params.openSearchRequest));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const pendingQuestionJump = useRef<{ deviceId: string; sessionId: string; clientId: string } | null>(null);
  const [menuInitialView, setMenuInitialView] = useState<SessionMenuView>('menu');
  const [sideChatsOpen, setSideChatsOpen] = useState(false);
  const [sideChatClosing, setSideChatClosing] = useState(false);
  const sideChatClosingIdsRef = useRef(new Set<string>());
  const sideChatMenuPendingRef = useRef<PendingSideChatMenuState>({ pending: false });
  const sideChatCreatingRef = useRef(false);
  const sideChatEnteringRef = useRef(false);
  const sideChatEnteringTokenRef = useRef(0);
  const [sideChatEntering, setSideChatEntering] = useState(false);
  useEffect(() => {
    sideChatEnteringTokenRef.current += 1;
    sideChatEnteringRef.current = false;
    setSideChatEntering(false);
    setSideChatsOpen(false);
    setSideChatClosing(sideChatClosingIdsRef.current.has(sessionId));
    sideChatMenuPendingRef.current.pending = false;
  }, [deviceId, sessionId]);
  const [sessionSearchPendingOpen, setSessionSearchPendingOpen] = useState(false);
  const [queueSelectedClientId, setQueueSelectedClientId] = useState<string | null>(null);
  const queueEditingRef = useRef<QueueEditingState | null>(null);
  const sessionRemovedKeyRef = useRef<string | null>(null);
  const discardQueueEditTransientAttachmentResourcesRef = useRef<
    | ((editing: QueueEditingState, attachmentsAtExit: readonly RemoteSerializedAttachment[]) => void) | null
  >(null);
  const queueEditSaveInFlightRef = useRef<Promise<void> | null>(null);
  const queueEditScopeExitAttachmentsRef = useRef<{
    clientId: string;
    attachments: RemoteSerializedAttachment[];
    attachmentPreviews: Record<string, string>;
    mediaAssetAttachments: Record<string, string>;
    annotations?: ComposerAnnotationAttachmentSnapshot;
  } | null>(null);
  const discardSessionComposerAttachmentStateRef = useRef<() => void>(() => undefined);
  discardSessionComposerAttachmentStateRef.current = () => {
    const editing = queueEditingRef.current;
    const currentAttachments = [...attachmentsRef.current];
    const deferQueueEditAttachments = !!editing;
    const alreadyCaptured = !!editing && queueEditScopeExitAttachmentsRef.current?.clientId === editing.clientId;
    if (editing && deferQueueEditAttachments && !alreadyCaptured) {
      const currentAttachmentIds = new Set(currentAttachments.map((attachment) => attachment.id));
      queueEditScopeExitAttachmentsRef.current = {
        clientId: editing.clientId,
        attachments: currentAttachments,
        attachmentPreviews: Object.fromEntries(
          Object.entries(attachmentPreviewsRef?.current ?? {}).filter(([id]) => currentAttachmentIds.has(id)),
        ),
        mediaAssetAttachments: Object.fromEntries(
          Object.entries(mediaAssetAttachmentsRef?.current ?? {}).filter(([, id]) => currentAttachmentIds.has(id)),
        ),
        annotations: composerAnnotationsRef.current?.detachAttachments(currentAttachmentIds),
      };
    }
    const attachmentsById = new Map<string, RemoteSerializedAttachment>();
    if (!deferQueueEditAttachments) {
      for (const attachment of currentAttachments) attachmentsById.set(attachment.id, attachment);
    }
    if (!alreadyCaptured) {
      for (const attachment of editing?.stashedAttachments ?? []) {
        attachmentsById.set(attachment.id, attachment);
      }
    }
    releaseUploadedSources([...attachmentsById.keys()]);
    uploadsBeforeHydration.current.clear();
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachmentPreviews({});
    setMediaAssetAttachments({});
    setComposerPreviewAttachmentId(null);
    setAttachmentError(null);
    composerAnnotationsRef.current?.forgetAllAttachments();
    const messageFileIds = editing
      ? queueEditMessageFileIds(editing, remoteSessionStore.getInputProjection(sessionId))
      : null;
    for (const attachment of attachmentsById.values()) {
      if (messageFileIds?.has(attachment.id)) continue;
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
    }
  };
  useEffect(() => () => {
    discardSessionComposerAttachmentStateRef.current();
  }, [sessionId]);
  useLayoutEffect(() => {
    const discard = () => {
      cancelPendingAttachmentCreation(sessionId, deviceId);
      if (!canKeepUploadDraft()) discardAllPendingUploadsForScopeChange();
      discardSessionComposerAttachmentStateRef.current();
    };
    beforeSessionSwitchRef.current = discard;
    return () => {
      if (beforeSessionSwitchRef.current === discard) beforeSessionSwitchRef.current = null;
    };
  }, [beforeSessionSwitchRef, canKeepUploadDraft, discardAllPendingUploadsForScopeChange, sessionId, deviceId]);
  const queueEditLockOwnerRef = useRef<QueueEditLockOwner | null>(null);
  const queueEditSaveOwnerRef = useRef<QueueEditLockOwner | null>(null);
  const [settlingState, setSettlingState] = useState<{
    sessionId: string;
    items: readonly QueuedRemoteMessage[];
  }>(() => ({ sessionId, items: [] }));
  const settlingQueueItems = settlingState.sessionId === sessionId ? settlingState.items : EMPTY_SETTLING_ITEMS;
  const setSettlingQueueItems = useCallback((
    updater: (current: readonly QueuedRemoteMessage[]) => readonly QueuedRemoteMessage[],
  ) => {
    setSettlingState((current) => {
      const base = current.sessionId === sessionId ? current.items : EMPTY_SETTLING_ITEMS;
      const next = updater(base);
      if (next === base && current.sessionId === sessionId) return current;
      return { sessionId, items: next };
    });
  }, [sessionId]);
  const settlingAddedAtRef = useRef<Map<string, number>>(new Map());
  const sentImagePreviewsRef = useRef<SentMessageImagePreviews>(new Map());
  const liveImagePreviewClientIdsRef = useRef<ReadonlySet<string>>(new Set());
  const rememberSentAttachmentPreviews = useCallback((
    clientId: string,
    attachments: readonly RemoteSerializedAttachment[],
    previewOf: (attachment: RemoteSerializedAttachment) => string | null | undefined,
    galleryKeyOf?: (attachment: RemoteSerializedAttachment) => string | undefined,
  ) => {
    rememberSentMessageImagePreviews(sentImagePreviewsRef.current, sessionId, clientId, attachments,
      previewOf, galleryKeyOf, liveImagePreviewClientIdsRef.current);
  }, [sessionId]);
  const getSentImagePreview = useCallback((clientId: string, imageIndex: number, name: string, attachmentId?: string, sha256?: string, sourceRef?: string) =>
      getSentMessageImagePreview(sentImagePreviewsRef.current, sessionId, clientId, imageIndex, name, attachmentId, sha256, sourceRef,
      ), [sessionId]);
  const [sendingQueueClientIds, setSendingQueueClientIds] = useState<ReadonlySet<string>>(new Set());
  const [optimisticUserState, setOptimisticUserState] = useState<{
    sessionId: string;
    items: readonly OptimisticUserMessage[];
  }>(() => ({ sessionId, items: [] }));
  if (optimisticUserState.sessionId !== sessionId) {
    setOptimisticUserState({ sessionId, items: [] });
  }
  const markQueueItemSending = useCallback((queued: QueuedRemoteMessage) => {
    const clientId = queued.clientId;
    setLocallyRemovedQueueClientIds((current) => {
      if (!current.has(clientId)) return current;
      const next = new Set(current);
      next.delete(clientId);
      return next;
    });
    const projection = remoteSessionStore.getInputProjection(sessionId);
    const source = remoteSessionStore.getMessages(sessionId);
    const observed = latestMessagesRef.current;
    const busy = projection.pendingQueue.length > 0 || projection.steeringQueueClientIds.length > 0
      || projection.queueAbortPending || remoteSessionStore.isSessionRunning(sessionId)
      || remoteSessionStore.getPendingInteractions(sessionId).length > 0
      || remoteSessionStore.isCurrentReplyStreaming(sessionId, sideChatBoundary);
    if (!busy) setOptimisticUserState((current) => current.sessionId !== sessionId ? current : {
      sessionId, items: appendOptimisticUserMessage(current.items, source, queued, sessionId, observed),
    });
    setSendingQueueClientIds((current) => {
      if (current.has(clientId)) return current;
      const next = new Set(current);
      next.add(clientId);
      return next;
    });
  }, [sessionId, sideChatBoundary]);
  const clearQueueItemSending = useCallback((queued: QueuedRemoteMessage, accepted: boolean, before: InputProjection) => {
    const clientId = queued.clientId;
    setSendingQueueClientIds((current) => {
      if (!current.has(clientId)) return current;
      const next = new Set(current);
      next.delete(clientId);
      return next;
    });
    if (outboxSessionAliveRef.current !== sessionId) return;
    const projection = remoteSessionStore.getInputProjection(sessionId);
    const completed = settleEnqueueResult([], queued, accepted, {
      queueHoldPerMessage: projection.queueHoldPerMessage,
      previous: [...before.pendingQueue, queued],
      current: projection.pendingQueue,
      previousSteeringClientIds: new Set(before.steeringQueueClientIds),
      currentSteeringClientIds: new Set(projection.steeringQueueClientIds),
      hiddenClientIds: confirmedHistoryUserClientIds(historyView.view.getSnapshot(), remoteSessionStore.getMessages(sessionId),
        remoteSessionStore.getSessionDeviceId(sessionId) === deviceId ? { sessionId, clientIds: new Set([clientId]) } : undefined),
      locallyRemovedClientIds: new Set(),
    });
    if (completed.length > 0) {
      if (!settlingAddedAtRef.current.has(clientId)) settlingAddedAtRef.current.set(clientId, Date.now());
    }
    if (!accepted) {
      settlingAddedAtRef.current.delete(clientId);
      setLocallyRemovedQueueClientIds((current) => new Set([...current, clientId]));
    }
    setSettlingQueueItems((current) => accepted ? mergeSettlingItems(current, completed)
      : current.filter((item) => item.clientId !== clientId));
  }, [sessionId, deviceId, setSettlingQueueItems, historyView.view]);
  const [settlingBaselineState, setSettlingBaseline] = useState<{
    sessionId: string;
    queue: readonly QueuedRemoteMessage[];
    steeringSource: readonly string[];
    steeringClientIds: ReadonlySet<string>;
  }>(() => ({ sessionId, queue: [], steeringSource: [], steeringClientIds: new Set() }));
  const settlingBaseline = settlingBaselineState.sessionId === sessionId
    ? settlingBaselineState
    : EMPTY_SETTLING_BASELINE;
  const [locallyRemovedQueueClientIds, setLocallyRemovedQueueClientIds] = useState<ReadonlySet<string>>(new Set());
  const [pendingHistoryExpanded, setPendingHistoryExpanded] = useState(false);
  const [pendingInteractionActiveRequestId, setPendingInteractionActiveRequestId] = useState<string | null>(null);
  const jumpFocusSeqRef = useRef(0);
  const [jumpFocusTarget, setJumpFocusTarget] = useState<{
    clientId: string;
    seq: number;
  } | null>(null);
  const jumpToMessage = useCallback((clientId: string) => {
    if (!clientId) return;
    jumpFocusSeqRef.current += 1;
    setJumpFocusTarget({
      clientId,
      seq: jumpFocusSeqRef.current,
    });
  }, []);
  useEffect(() => {
    setJumpFocusTarget(null);
  }, [sessionId]);
  const collapsedPendingRequestIds = useCollapsedPendingRequestIds(sessionId);
  const [pendingPlanViewerState, setPendingPlanViewerState] = useState<MobilePlanViewerState>('half');
  const [searchQuery, setSearchQuery] = useState('');
  const [routeFocusedClientId, setRouteFocusedClientId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendingMessage, setSendingMessage] = useState(false);
  const sendInFlightRef = useRef(false);
  const sendingClientIdRef = useRef<string | null>(null);
  const rawOutboxRecords = useSyncExternalStore(mobileDurableOutbox.subscribe, mobileDurableOutbox.getSnapshot);
  const durableOutboxRecords = useMemo(() => rawOutboxRecords.filter((record) => record.accountId === outboxOwner.accountKey && !isDurableOutboxSettled(record)), [rawOutboxRecords, outboxOwner]);
  const taskOutboxRecords = useMemo(() => durableOutboxRecords
    .filter((r) => r.deviceId === deviceId && r.item.sessionId === sessionId && r.accountId === getMobileAuthOwner().accountKey),
    [durableOutboxRecords, deviceId, sessionId]);
  const localOutboxSaves = useSyncExternalStore(mobileDurableOutbox.subscribe, mobileDurableOutbox.getLocalSaves);
  const taskLocalOutboxSaves = useMemo(() => localOutboxSaves.filter(({ record }) =>
    record.accountId === outboxOwner.accountKey && record.deviceId === deviceId && record.item.sessionId === sessionId,
  ), [localOutboxSaves, outboxOwner.accountKey, deviceId, sessionId]);
  const failedCreationRecord = useMemo(
    () => taskOutboxRecords.find((r) => r.state === 'failed' && hasUncreatedHostSession(r) && !isDurableCreationDraft(r)) ?? null,
    [taskOutboxRecords],
  );
  const cancellingCreation = taskOutboxRecords.find((r) => r.cancelRequested && hasUncreatedHostSession(r));
  const [dismissedCancellation, setDismissedCancellation] = useState<string | null>(null);
  const outboxItems = useMemo(() => taskOutboxRecords.map(durableOutboxDisplayItem), [taskOutboxRecords]);
  const outboxRef = useRef<readonly MobileOutboxItem[]>(outboxItems);
  outboxRef.current = outboxItems;
  useEffect(() => observeDurableOutboxSending(mobileDurableOutbox, deviceId, sessionId, (record) => {
    markQueueItemSending(record.prepared!);
    rememberOutboxImagePreviews(sentImagePreviewsRef.current, sessionId, durableOutboxDisplayItem(record),
      liveImagePreviewClientIdsRef.current);
  }, (clientId) => {
    setSendingQueueClientIds((current) => {
      if (!current.has(clientId)) return current;
      const next = new Set(current);
      next.delete(clientId);
      return next;
    });
  }, outboxOwner.accountKey), [outboxOwner, deviceId, sessionId, markQueueItemSending]);
  const pageMessageWorkLeaseRef = useRef<ReturnType<
    typeof remoteSessionStore.acquireSessionMessageWork
  > | null>(null);
  const pageHasMessageWork = outboxItems.length > 0
    || pendingUploads.length > 0
    || pastePlaceholderCount > 0
    || getPendingUploadCount() > 0
    || sendInFlightRef.current
    || sending
    || sendingQueueClientIds.size > 0
    || settlingQueueItems.length > 0
    || attachments.length > 0;
  useLayoutEffect(() => {
    const lease = remoteSessionStore.acquireSessionMessageWork(sessionId, pageHasMessageWork);
    pageMessageWorkLeaseRef.current = lease;
    return () => {
      if (pageMessageWorkLeaseRef.current === lease) pageMessageWorkLeaseRef.current = null;
      lease.release();
    };
  }, [sessionId]);
  useLayoutEffect(() => {
    pageMessageWorkLeaseRef.current?.update(pageHasMessageWork);
  }, [pageHasMessageWork]);
  const outboxSessionAliveRef = useRef<string | null>(sessionId);
  const messageListFollowLatestCounterRef = useRef(0);
  const [messageListFollowLatestRequestKey, setMessageListFollowLatestRequestKey] = useState<number | string>(0);
  const returnToLiveHistory = useCallback(() => {
    exitQuestionReading();
    setJumpFocusTarget(null);
    messageListFollowLatestCounterRef.current += 1;
    setMessageListFollowLatestRequestKey(messageListFollowLatestCounterRef.current);
  }, [exitQuestionReading]);
  const [bottomOverlayContentHeight, setBottomOverlayContentHeight] = useState(0);
  const [composerInputTop, setComposerInputTop] = useState(0);
  const [topOverlayHeight, setTopOverlayHeight] = useState(0);
  const composerResizeDraggingRef = useRef(false);
  const pendingBottomOverlayHeightRef = useRef<number | null>(null);
  const pendingTopOverlayHeightRef = useRef<number | null>(null);
  const [composerActivityStartedAt, setComposerActivityStartedAt] = useState<number | null>(null);
  const lastPendingPlanRequestIdRef = useRef<string | null>(null);
  const [queueBusy, setQueueBusy] = useState(false);
  const [retryHiddenTailClientId, setRetryHiddenTailClientId] = useState<string | null>(null);
  const [controlWrites, setControlWrites] = useState(0);
  const controlBusy = controlWrites > 0;
  const setControlBusy = useCallback(
    (busy: boolean) => setControlWrites((count) => count + (busy ? 1 : -1)),
    [],
  );
  const [messageActionBusy, setMessageActionBusy] = useState<{
    clientId: string;
    kind: MobileMessageActionBusyKind;
  } | null>(null);
  const [forkModelPickerOpen, setForkModelPickerOpen] = useState(false);
  const [pendingCreationModelPickerOpen, setPendingCreationModelPickerOpen] = useState(false);
  const modelCatalogOpen = modelSheetOpen || forkModelPickerOpen || pendingCreationModelPickerOpen;
  const [rewindState, setRewindState] = useState<RewindPreviewState>({ kind: 'idle' });
  const [prevRewindSessionId, setPrevRewindSessionId] = useState(sessionId);
  if (prevRewindSessionId !== sessionId) {
    setPrevRewindSessionId(sessionId);
    setRewindState({ kind: 'idle' });
    setMessageActionBusy(null);
    setForkModelPickerOpen(false);
    setLoading(false);
    setPendingCreationModelPickerOpen(false);
    rewindRequestSeqRef.current += 1;
  }
  const [accountUsage, setAccountUsage] = useState<unknown>(null);
  const [codexRateLimits, setCodexRateLimits] = useState<MobileCodexRateLimitsResult | null>(null);
  const [codexResetBusy, setCodexResetBusy] = useState(false);
  const [codexResetRetryKey, setCodexResetRetryKey] = useState<string | null>(null);
  const contextUsageSessionRef = useRef(sessionId);
  useEffect(() => {
    if (contextUsageSessionRef.current === sessionId) return;
    contextUsageSessionRef.current = sessionId;
    setAccountUsage(null);
    setCodexRateLimits(null);
    setCodexResetBusy(false);
    setCodexResetRetryKey(null);
  }, [sessionId]);
  const initialCapabilityAgentKind = currentSession ? agentKindForSession(currentSession) : null;
  const pluginEngineTask = isPluginEngineSessionKind(currentSession?.agentKind);
  const [hostCapabilitiesState, setHostCapabilitiesState] = useState<{
    capabilities: MobileAgentCapabilities | null;
    agentKind: MobileSessionAgentKind | null;
  }>(() => {
    if (!deviceId || !initialCapabilityAgentKind) {
      return { capabilities: null, agentKind: null };
    }
    const cached = getCachedHostCapabilitiesForDevice(
      deviceId,
      initialCapabilityAgentKind,
      pluginEngineTask,
    );
    return cached
      ? { capabilities: cached.capabilities, agentKind: cached.agentKind }
      : { capabilities: null, agentKind: null };
  });
  const hostCapabilities = hostCapabilitiesState.capabilities;
  const hostCapabilitiesAgentKind = hostCapabilitiesState.agentKind;
  const pluginEngineSwitchIntent = currentSession?.pluginEngineSwitchIntent ?? null;
  const currentPluginEngineIsRemote = !!currentSession?.agentDeviceId && currentSession.agentDeviceId !== deviceId;
  const pluginEngineTargetId = pluginEngineExecutionDeviceId(currentSession?.agentDeviceId, pluginEngineSwitchIntent);
  const pluginEngineTargetIsRemote = !!pluginEngineTargetId && pluginEngineTargetId !== deviceId;
  const pluginEngineSwitchEligible = !!currentSession && !!deviceId && !isSharedTaskPeer(deviceId)
    && !currentSession.remoteHostId
    && isPluginEngineSwitchSourceAllowed(currentSession.source);
  const [pluginAppActive, setPluginAppActive] = useState(() => AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      setPluginAppActive(nextState === 'active');
    });
    return () => { subscription.remove(); };
  }, []);
  const pluginPushRefreshActive = pluginScreenFocused && pluginAppActive;
  const pluginEngines = usePluginEngines(
    maker,
    deviceId,
    pluginEngineTask || pluginEngineSwitchEligible || pendingCreationModelPickerOpen,
    pluginPushRefreshActive,
    connectionEpoch,
  );
  const pluginEngineKeepDeviceIds = useMemo(
    () => [...new Set([
      currentPluginEngineIsRemote ? currentSession?.agentDeviceId : null,
      pluginEngineTargetIsRemote ? pluginEngineTargetId : null,
    ].filter((id): id is string => !!id))],
    [currentPluginEngineIsRemote, currentSession?.agentDeviceId, pluginEngineTargetId, pluginEngineTargetIsRemote],
  );
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: (pluginEngineTask && currentPluginEngineIsRemote)
      || ((pluginEngineSwitchEligible || pendingCreationModelPickerOpen) && (modelCatalogOpen || pluginEngineTargetIsRemote)),
    pushRefreshActive: pluginPushRefreshActive,
    discoverAll: (pluginEngineSwitchEligible || pendingCreationModelPickerOpen) && modelCatalogOpen,
    pickerOpen: modelCatalogOpen,
    refreshOnDiscoveryOpen: true,
    invoke,
    keepDeviceIds: pluginEngineKeepDeviceIds,
    connectionEpoch,
  });
  const { running: runningModel, pending: pendingModel } = taskModelCatalogRoutes(currentSession, deviceId);
  const composerDeviceProviders = useDeviceProviders(
    deviceId || undefined,
    modelCatalogOpen,
    runningModel?.deviceId === deviceId ? runningModel.route : undefined,
    pendingModel?.deviceId === deviceId ? pendingModel.route : undefined,
  );
  const boundByokEngines = useMemo(
    () => pluginEngineSwitchEligible && !currentSession?.agentDeviceId && !pluginEngineTargetIsRemote
      ? boundByokPickerEngines(deviceId, composerDeviceProviders.mobileBoundByok)
      : [],
    [composerDeviceProviders.mobileBoundByok, currentSession?.agentDeviceId, deviceId, pluginEngineSwitchEligible, pluginEngineTargetIsRemote],
  );
  const allSessionPluginEnginesRaw = useMemo(
    () => [...pluginEngines.engines, ...boundByokEngines, ...remotePluginEngines.engines],
    [pluginEngines.engines, boundByokEngines, remotePluginEngines.engines],
  );
  const currentPluginEngine = pluginEngineTask
    ? findPluginEngine(
        allSessionPluginEnginesRaw,
        currentSession?.providerId,
        currentPluginEngineIsRemote ? currentSession?.agentDeviceId ?? null : null,
      )
    : null;
  const capabilities = useMemo(
    () => pluginEngineTask
      ? pluginEngineSessionCapabilities(hostCapabilities, currentPluginEngine, {
          defaultModel: t('models.pluginEngines.defaultModel'),
          effort: (effort) => t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
        })
      : hostCapabilities,
    [currentPluginEngine, hostCapabilities, pluginEngineTask, t],
  );
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(false);
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [alternateCapabilities, setAlternateCapabilities] = useState<MobileAgentCapabilities | null>(null);
  const [alternateCapabilitiesAgentKind, setAlternateCapabilitiesAgentKind] = useState<MobileSessionAgentKind | null>(null);
  const [alternateCapabilitiesLoading, setAlternateCapabilitiesLoading] = useState(false);
  const [alternateCapabilitiesError, setAlternateCapabilitiesError] = useState<string | null>(null);
  const [extraDirBrowseOpen, setExtraDirBrowseOpen] = useState(false);
  const [extraDirBrowsePath, setExtraDirBrowsePath] = useState('');
  const [extraDirBrowseParent, setExtraDirBrowseParent] = useState<string | null>(null);
  const [extraDirBrowseEntries, setExtraDirBrowseEntries] = useState<RemoteDirectoryEntry[]>([]);
  const [extraDirBrowseLoading, setExtraDirBrowseLoading] = useState(false);
  const [extraDirBrowseError, setExtraDirBrowseError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<SessionOperationError | null>(null);
  const operationErrorRef = useRef<SessionOperationError | null>(null);
  const setError = useCallback((message: string | null) => {
    const next = message === null ? null : { message };
    operationErrorRef.current = next;
    setOperationError(next);
  }, []);
  const error = operationError?.message ?? null;
  const [syncError, setSyncError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyRequestSeqRef = useRef(0);
  const historyRequestInFlightRef = useRef<number | null>(null);
  const messageWindowReconciledRef = useRef(false);
  const errorScopeKey = JSON.stringify([deviceId, sessionId]);
  const [errorScope, setErrorScope] = useState(errorScopeKey);
  if (errorScope !== errorScopeKey) {
    setErrorScope(errorScopeKey);
    setError(null);
    setSyncError(null);
    setHistoryError(null);
    setLoadingEarlier(false);
    historyRequestSeqRef.current += 1;
    historyRequestInFlightRef.current = null;
    messageWindowReconciledRef.current = false;
    completedMessageReloadRevisionRef.current = 0;
    attemptedMessageReloadKeyRef.current = null;
  }
  useEffect(() => () => { historyRequestSeqRef.current += 1; }, []);
  const [outboxTransportHold, setOutboxTransportHold] = useState<{
    deviceId: string;
    error: string | null;
  } | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [readAckSyncedKey, setReadAckSyncedKey] = useState<string | null>(null);
  const [contentSyncedKey, setContentSyncedKey] = useState<string | null>(null);
  const subscriptionTopics = useMemo<readonly Topic[]>(
    () => (deviceId && sessionId ? ['sessions', `session:${sessionId}`] : EMPTY_SUBSCRIPTION_TOPICS),
    [deviceId, sessionId],
  );
  const subscriptionAck = useDeviceLinkSubscriptionIdentity(deviceId, subscriptionTopics);
  const contentRecoveryKey = subscriptionAck === null ? null
    : JSON.stringify([deviceId, sessionId, connectionEpoch, subscriptionAck]);
  const contentRecoveryKeyRef = useRef(contentRecoveryKey);
  contentRecoveryKeyRef.current = contentRecoveryKey;
  const [sessionMetadataSyncedKey, setSessionMetadataSyncedKey] = useState<string | null>(null);
  const readAckEpochRef = useRef(connectionEpoch);
  readAckEpochRef.current = connectionEpoch;
  const sessionSubscriptionIdentity = JSON.stringify([deviceId, sessionId, connectionEpoch]);
  const [messageHistoryRead, setMessageHistoryRead] = useSessionMessageHistoryRead({
    deviceId, sessionId, notificationResponse, subscriptionIdentity: sessionSubscriptionIdentity,
  });
  const readingTailAuthority = messageAuthorityRef.current;
  const canValidateReadingTail = !!readingTailAuthority && readingTailAuthority.sessionId === sessionId
    && isSessionReadingTailFresh({
      snapshot: historyView.snapshot, cacheRestoring: historyView.cacheRestoring,
      historyRead: messageHistoryRead, subscriptionIdentity: sessionSubscriptionIdentity,
      detailGeneration: readingTailAuthority.generation,
    });
  const readingTailFresh = useMemo(() => canValidateReadingTail
    ? () => messageAuthorityRef.current === readingTailAuthority
    : false, [canValidateReadingTail, readingTailAuthority]);
  const sessionSubscriptionIdentityRef = useRef<string | null>(sessionSubscriptionIdentity);
  sessionSubscriptionIdentityRef.current = sessionSubscriptionIdentity;
  useEffect(() => () => {
    if (sessionSubscriptionIdentityRef.current === sessionSubscriptionIdentity) {
      sessionSubscriptionIdentityRef.current = null;
    }
  }, [sessionSubscriptionIdentity]);
  const sessionsSubscriptionCoordinatorRef = useRef<ReturnType<
    typeof createTransientTopicSubscriptionCoordinator
  > | null>(null);
  sessionsSubscriptionCoordinatorRef.current ??= createTransientTopicSubscriptionCoordinator();
  const readAckGateGenRef = useRef(0);
  const readAckVisitKey = JSON.stringify([deviceId, sessionId, notificationResponse]);
  const [prevReadAckVisitKey, setPrevReadAckVisitKey] = useState(readAckVisitKey);
  if (prevReadAckVisitKey !== readAckVisitKey) {
    setPrevReadAckVisitKey(readAckVisitKey);
    setReadAckSyncedKey(null);
    setSessionMetadataSyncedKey(null);
    setContentSyncedKey(null);
    readAckGateGenRef.current += 1;
  }
  const remoteMediaDepsRef = useRef({ auth, maker });
  useLayoutEffect(() => {
    remoteMediaDepsRef.current = { auth, maker };
  }, [auth, maker]);
  const deviceIdRef = useRef(deviceId);
  useLayoutEffect(() => {
    deviceIdRef.current = deviceId;
  }, [deviceId]);
  const diskCacheSourceOf = useCallback(
    (url: string) => remoteMediaDiskSource(remoteMediaDepsRef.current.auth.user?.id, deviceIdRef.current, url),
    [],
  );
  const remoteMediaQueueRef = useRef<CachedRemoteMediaQueue | null>(null);
  const remoteMediaMountedRef = useRef(true);
  useEffect(() => {
    remoteMediaMountedRef.current = true;
    return () => {
      remoteMediaMountedRef.current = false;
    };
  }, []);
  const createRemoteMediaQueue = useCallback(() => createCachedRemoteMediaQueue(() => {
    const deps = remoteMediaDepsRef.current;
    return {
      deviceId: deviceIdRef.current,
      apiFetch: deps.auth.apiFetch,
      fetchRemoteMedia: deps.maker.fetchRemoteMedia,
      diskSource: diskCacheSourceOf,
    };
  }, {
    maxCacheBytes: 16 * 1024 * 1024,
  }), [diskCacheSourceOf]);
  remoteMediaQueueRef.current ??= createRemoteMediaQueue();
  const voiceRecordingActiveRef = useRef(false);
  const voicePermissionRequestInFlightRef = useRef(false);
  const voicePermissionRequestSeqRef = useRef(0);
  const voicePermissionRequestAbortRef = useRef<AbortController | null>(null);
  const voiceStartupInFlightRef = useRef(false);
  const voiceStartupSeqRef = useRef(0);
  const voiceStopInFlightRef = useRef(false);
  const voiceLongPressActiveRef = useRef(false);
  const voiceSuppressNextPressRef = useRef(false);
  const voiceStopAfterStartRef = useRef(false);
  const finishVoiceRecordingRef = useRef<((options?: { focusInput?: boolean }) => void) | null>(null);
  const composerInputRef = useRef<ComposerRichInputHandle | null>(null);
  const voiceControllerSessionRef = useRef<MobileVoiceControllerSession | null>(null);
  const voiceDictionaryLearningTrackerRef = useRef<MobileVoiceDictionaryLearningTracker | null>(null);
  const sendLatestRef = useRef<
    | ((options?: {
    draftOverride?: string;
    documentOverride?: ComposerDocument;
    lateRefinement?: LateVoiceRefinement;
    clientId?: string;
  }) => Promise<boolean | void>) | null>(null);
  const sendButtonRef = useRef<ViewInstance>(null);
  const composerSendTargetEnabledRef = useRef(false);
  const slashCommandsRef = useMemo<RefObject<MobileSlashCommand[]>>(
    () => ({ current: [] }),
    [activeComposerDraftScopeKey],
  );
  const sendButtonFrameRef = useRef<{ height: number; width: number; x: number; y: number;
  } | null>(null);
  const capabilitiesLoadSeqRef = useRef(0);
  const alternateCapabilitiesLoadSeqRef = useRef(0);
  const agentSwitchIntentLoadSeqRef = useRef(0);
  const agentSwitchWriteSeqRef = useRef(0);
  const pendingSkillSelectionRef = useRef<{ name: string; sid: string } | null>(null);
  const extraDirBrowseSeqRef = useRef(0);
  const autoRetrySyncStateRef = useRef<{ identity: string; attempt: number } | null>(null);
  const loadedRouteFocusKeyRef = useRef<string | null>(null);
  const appliedRouteFocusKeyRef = useRef<string | null>(null);
  const appliedRouteComposerFocusKeyRef = useRef<string | null>(null);
  const handleChipMenuActionRef = useRef<(key: ChatFileChipMenuActionKey, target: ChatFilePathTarget) => void>(() => {});
  const targetAvailableRef = useRef<boolean | null>(null);
  const targetAvailableDeviceRef = useRef<string | null>(null);
  const syncedConnectionEpochRef = useRef(connectionEpoch);
  const sessionManagedByHost = useHostManagedSession(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    currentSession,
  );
  const openCollabSession = useCallback((
    targetSessionId: string,
    target?: { deviceId: string; deviceName?: string | null },
    focusComposer = false,
  ) => {
    if (!deviceId || !targetSessionId) return;
    const targetDeviceId = target?.deviceId ?? deviceId;
    const targetDeviceName = target
      ? (target.deviceName ?? t('session.collab.otherComputer'))
      : deviceName;
    navigateToCollabSession(
      {
        getState: () => navigation.getState(),
        push: (target) => pushSessionDrillDown(router, {
          sessionId: target.sessionId,
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          ...(focusComposer ? { focusComposerRequestKey: target.sessionId } : {}),
        }),
        dismissTo: (target) => router.dismissTo({
          pathname: '/sessions/[sessionId]',
          params: {
            sessionId: target.sessionId,
            deviceId: target.deviceId,
            deviceName: target.deviceName,
          },
        }),
      },
      { sessionId: targetSessionId, deviceId: targetDeviceId, deviceName: targetDeviceName },
      sessionId,
    );
  }, [deviceId, deviceName, navigation, router, sessionId, t]);
  const collabProvidersRef = useRef<readonly ProviderView[] | null>(null);
  const executionMakerForDevice = useCallback(
    (targetDeviceId: string) => createMobileMakerTransport({ deviceId: targetDeviceId, invoke }),
    [invoke],
  );
  const collabAvailable = !isSharedTaskPeer(deviceId) && readRouteParam(params.resourceHistorySessionId) !== sessionId;
  const collab = useSessionOrcaCollab({
    maker,
    executionMakerForDevice,
    deviceId: deviceId || null,
    sessionId,
    session: currentSession,
    prefsScope: outboxOwner.accountKey || null,
    connectionEpoch,
    getProviders: () => collabProvidersRef.current,
    enabled: collabAvailable && !sessionManagedByHost,
    browseCompanionTeam: collabAvailable && sessionManagedByHost,
    sheetView: contextSheetView === 'collab'
      || contextSheetView === 'collab-create'
      || contextSheetView === 'collab-worker'
      || contextSheetView === 'collab-dispatch'
      || contextSheetView === 'collab-edit'
      ? contextSheetView
      : null,
    sheetOpen: contextSheetOpen,
    setSheetView: setContextSheetView,
    setSheetOpen: setContextSheetOpen,
    openSession: openCollabSession,
    workerAgentLocationSelectable: capabilities?.supportsOrcaWorkerAgentDevice === true,
    workerModelGroupSelectable: capabilities?.supportsOrcaWorkerModelGroup === true,
    screenFocused: pluginPushRefreshActive,
    canUpdateWorker: capabilities?.supportsOrcaWorkerUpdate === true,
    hasOlderMessages: hasOlderMessages || historyView.snapshot.hasMore,
  });
  const errorProviderName = (providerId?: string | null): string | undefined => {
    if (!providerId || providerId === 'xd') return undefined;
    const catalogDeviceId = runningModel?.deviceId ?? currentSession?.agentDeviceId ?? deviceId;
    const catalog = catalogDeviceId === deviceId
      ? composerDeviceProviders.ready ? composerDeviceProviders.providers : []
      : remoteAgentCatalogs.find((item) => item.deviceId === catalogDeviceId)?.providers ?? [];
    const provider = catalog.find((item) => item.id === providerId);
    if (provider?.auth?.native === 'claude') return 'Anthropic';
    if (provider?.auth?.native === 'codex') return 'OpenAI';
    return provider?.name?.trim() || undefined;
  };
  const collabWorkerDeviceId = collab.workerForm.form.executionDeviceId ?? deviceId;
  const collabProvidersActive = collab.eligible && (
    collab.workerForm.modelPicker.open
    || (contextSheetOpen && (
      contextSheetView === 'collab'
      || contextSheetView === 'collab-create'
      || contextSheetView === 'collab-edit'
    ))
  );
  const collabDeviceProviders = useDeviceProviders(collabWorkerDeviceId || undefined, collab.workerForm.modelPicker.open, undefined, undefined, collabProvidersActive);
  const collabModelPricing = useDeviceModelPricing(
    collabWorkerDeviceId || undefined,
    collab.workerForm.modelPicker.open,
  );
  const collabApiKeyStatus = useDeviceApiKeyStatus(
    collabWorkerDeviceId || undefined,
    collab.workerForm.modelPicker.open,
  );
  const collabWorkerProviders = useMemo(
    () => orcaWorkerProvidersForLead(collabDeviceProviders.providers, !!currentSession?.remoteHostId?.trim()),
    [collabDeviceProviders.providers, currentSession?.remoteHostId],
  );
  collabProvidersRef.current = collabDeviceProviders.ready ? collabWorkerProviders : null;
  const refreshWorkerSelf = collab.refreshWorkerSelf;
  useEffect(() => {
    if (settingsOpen && collab.isWorker) void refreshWorkerSelf();
  }, [collab.isWorker, refreshWorkerSelf, settingsOpen]);
  useEffect(() => {
    const show = () => {
      const reason = takeOrcaStartFailure(sessionId);
      if (reason) setError(t('session.collab.startFailedContinue', { reason }));
    };
    show();
    return subscribeOrcaStartFailure((failedSessionId) => {
      if (failedSessionId === sessionId) show();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  const accountProvider = composerDeviceProviders.ready
    ? composerDeviceProviders.providers.find((provider) => provider.id === currentSession?.providerId)
    : undefined;
  const localCodexRateLimitControl = !sessionAgentRunsOnOtherComputer(currentSession)
    && canUseLocalCodexRateLimitControl(currentSession, accountProvider);
  const accountProviderId = currentSession?.providerId ?? 'openai';
  const accountControlScope = `${deviceId}\0${sessionId}\0${accountProviderId}`;
  const accountControlScopeRef = useRef(accountControlScope);
  accountControlScopeRef.current = accountControlScope;
  const [storedAccountControlScope, setStoredAccountControlScope] = useState(accountControlScope);
  if (storedAccountControlScope !== accountControlScope) {
    setStoredAccountControlScope(accountControlScope);
    setAccountUsage(null);
    setCodexRateLimits(null);
    setCodexResetBusy(false);
    setCodexResetRetryKey(null);
  }
  const isDeviceAccessRevoked = !!deviceId && revokedDevices.has(deviceId);
  const isSharedTaskAccessRevoked = isDeviceAccessRevoked && isSharedTaskPeer(deviceId);
  const isDeviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  const connectionError = resolveEffectiveConnectionError(
    isDeviceAccessRevoked ? '[ACCESS_REVOKED] access revoked by target device' : (syncError ?? error),
    isDeviceUnresponsive,
  );
  const visibleConnectionError = resolveVisibleConnectionError(connectionError, isDeviceUnresponsive);
  const targetAvailableForDispatch = getPresenceAvailability(deviceId);
  const screenAutoRecoveringError = connectionError && isAutoRecoveringRemoteError(connectionError)
    ? connectionError
    : null;
  const hasLatchedOutboxTransportHold = outboxTransportHold?.deviceId === deviceId;
  const heldOutboxTransportError = hasLatchedOutboxTransportHold
    ? outboxTransportHold.error
    : null;
  const latchOutboxTransportHold = useCallback((nextError: string | null) => {
    if (!deviceId) return;
    setOutboxTransportHold((current) => {
      const currentError = current?.deviceId === deviceId ? current.error : null;
      const errorForHold = nextError ?? currentError;
      if (current?.deviceId === deviceId && current.error === errorForHold) return current;
      return { deviceId, error: errorForHold };
    });
  }, [deviceId]);
  const activeOutboxTransportError = connectionError === null
    ? heldOutboxTransportError
    : screenAutoRecoveringError;
  useLayoutEffect(() => {
    const connectionBlocked = status !== 'online'
      || targetAvailableForDispatch === false
      || isDeviceUnresponsive
      || screenAutoRecoveringError !== null;
    if (!connectionBlocked) return;
    latchOutboxTransportHold(screenAutoRecoveringError);
  }, [
    isDeviceUnresponsive,
    latchOutboxTransportHold,
    screenAutoRecoveringError,
    status,
    targetAvailableForDispatch,
  ]);
  const connectionEpochRecoverySyncPending = status === 'online'
    && syncedConnectionEpochRef.current !== connectionEpoch;
  const presenceRecoverySyncPending = status === 'online'
    && targetAvailableForDispatch === true
    && (
      targetAvailableDeviceRef.current !== deviceId
      || targetAvailableRef.current !== true
    );
  const outboxRecoverySyncHeld = hasLatchedOutboxTransportHold
    || connectionEpochRecoverySyncPending
    || presenceRecoverySyncPending;
  const hasRenderedMessages = historyView.snapshot.ready ? historyView.snapshot.items.length > 0 : messages.length > 0;
  const canonicalShareRedirect = useRef<string | null>(null);
  const preserveShareForCanonicalRedirect = useCallback((resource: NonNullable<Parameters<typeof incomingShareDestination>[2]>) => {
    canonicalShareRedirect.current = incomingShareDestination(deviceId, sessionId, resource);
  }, [deviceId, sessionId]);
  const [companionTopicsCovering, setCompanionTopicsCovering] = useState(false);
  const companionEntry = useRemoteResourceSession(deviceId, deviceName, sessionId,
    currentSession?.id === sessionId && hasRenderedMessages
      && readAckSyncedKey === `${sessionId}:${connectionEpoch}` &&
      contentRecoveryKey !== null && contentSyncedKey === contentRecoveryKey
      && !outboxRecoverySyncHeld && !loading,
    sessionMetadataSyncedKey === `${sessionId}:${connectionEpoch}`
      && (readRouteParam(params.resourceKind) !== 'bot' || currentSession?.source === 'bot'),
    preserveShareForCanonicalRedirect);
  const companionResource = companionEntry.resource;

  const remoteTransportUnavailable = status !== 'online'
    || targetAvailableForDispatch === false
    || isDeviceUnresponsive
    || outboxRecoverySyncHeld;
  const remoteRealtimeControlsUnavailable = remoteTransportUnavailable || !companionEntry.ready;
  const outboxConnectionState = useMemo<MobileOutboxConnectionState>(() => ({
    relayOnline: status === 'online',
    targetAvailable: targetAvailableForDispatch,
    deviceUnresponsive: isDeviceUnresponsive,
    autoRecoveringError: outboxRecoverySyncHeld || !companionEntry.ready,
    syncInProgress: loading,
  }), [status, targetAvailableForDispatch, isDeviceUnresponsive, outboxRecoverySyncHeld, companionEntry.ready, loading]);
  const outboxConnectionStateRef = useRef(outboxConnectionState);
  outboxConnectionStateRef.current = outboxConnectionState;
  const outboxConnectionDispatchBlocked = shouldHoldOutboxDispatchForConnection(
    outboxConnectionState,
  );
  const confirmedComputerOffline = outboxConnectionState.relayOnline
    && localNetworkStatus !== 'unavailable'
    && outboxConnectionState.targetAvailable === false;
  const waitingSend = confirmedComputerOffline
    && !isDeviceAccessRevoked && !isScopedPeer(deviceId)
    ? outboxItems.find(item => item.phase === 'uploading')
    : undefined;
  const outboxWaitingFor: MobilePendingSendWaitingFor | null = confirmedComputerOffline
    ? 'computer'
    : null;
  const connectionRecoveryError = companionEntry.error ?? activeOutboxTransportError ?? connectionError;
  const bannerError = connectionRecoveryError ?? historyError;
  const bannerRetriesHistory = connectionRecoveryError === null && historyError !== null;
  const contentRecoveryState = contentRecoveryKey !== null
    && contentSyncedKey === contentRecoveryKey
    && readAckSyncedKey === `${sessionId}:${connectionEpoch}`
    && !outboxRecoverySyncHeld
    ? 'recovered' : 'syncing';
  const contentRecoveryStage = status !== 'online' || targetAvailableForDispatch === false ? 'connect'
    : contentRecoveryKey === null ? 'subscribe'
      : canValidateReadingTail ? 'settle' : 'content';
  useContentRecoveryDiagnostics(contentRecoveryState, `${deviceId}:${sessionId}`, contentRecoveryStage,
    () => deviceId && sessionId ? trackSubscriptionWait?.(deviceId, ['sessions', `session:${sessionId}`]) : undefined);
  const showConnectionBanner = useShowConnectionBanner(
    status,
    bannerError,
    connectionIssue,
    isDeviceUnresponsive,
  );
  const routeResourceKind = readRouteParam(params.resourceKind);
  const cloudHome = useCloudCompanionHome(
    !!companionResource || routeResourceKind === 'bot' || currentSession?.source === 'bot',
  );
  const watchOfflineEntry = routeResourceKind === 'bot' && !isDeviceAccessRevoked
    && readRouteParam(params.offlineWatchGeneration) === String(auth.accountGeneration);
  const cloudHomeBotId = companionResource?.ref.id ?? (watchOfflineEntry ? readRouteParam(params.resourceId) : null);
  const cloudHomeActor = cloudHome.supported && cloudHomeBotId
    ? cloudHome.actors.find(
        (actor) => actor.kind === 'bot' && actor.externalId === cloudHomeBotId && actor.homeDeviceId === deviceId,
      ) ?? null
    : null;
  const cloudHomeUnreachable = useSustained(!!cloudHomeActor
    && localNetworkStatus !== 'unavailable'
    && isMessageWaitingForCloudHome(durableOutboxRecords, { deviceId, sessionId }, outboxConnectionState));
  const watchCloudHome = !!cloudHomeActor && watchOfflineEntry;
  const openCloudHome = () => {
    if (!cloudHomeActor) return;
    router.push({
      pathname: '/companions/cloud/[actorId]',
      params: { actorId: cloudHomeActor.id, botId: cloudHomeActor.externalId, deviceId, deviceName,
        title: companionResource ? resolveRemoteText(companionResource.display.title, i18nInstance.language) : cloudHomeActor.name },
    });
  };
  const quietConnection = !!cloudHomeActor;
  const hasCurrentSession = currentSession !== null;
  const currentAgentKind = useMemo(
    () => (currentSession ? agentKindForSession(currentSession) : null),
    [currentSession?.agentKind, currentSession?.id],
  );
  const scheduleEventSnapshot = useRemoteScheduleEventSnapshot(deviceId);
  const completedRunId = unreadRunIdFromProjection(scheduleEventSnapshot.lastProjection, sessionId);
  const scheduleNoticeSource = JSON.stringify([getActiveMobileSessionRealm(), auth.user?.id, deviceId, sessionId]);
  const sessionSourceForSchedule = currentSession?.source;
  const sessionArchivedForSchedule = currentSession?.status === 'archived';
  const [scheduleFailure, setScheduleFailure] = useState<{ source: string; run?: FailedScheduleRunSnapshot;
  } | null>(null);
  const liveAttention = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionLiveActivity(sessionId)?.attention === true,
  );
  const manualUnreadHeld = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.isManualUnreadHeld?.(sessionId, deviceId) === true,
  );
  const companionChat = useHostManagedSession(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    companionResource?.ref.kind === 'bot' ? { source: 'bot' } : currentSession,
    false,
  );
  const lastAckKeyRef = useRef<string | null>(null);
  const companionReadable = companionResource?.ref.kind === 'bot' && companionEntryUsesReadMark({
    companionChat,
    readOnly: !!companionEntry.readOnly,
    thread: !!(companionEntry.threadRootSessionId || companionEntry.threadRootClientId),
  });
  const companionHistoryEntry = useCompanionEntry(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    companionChat,
    companionReadable ? companionResource.display.lastReadAt : undefined,
    companionReadable ? peekRemoteResourceReadAt(auth.user?.id ?? '', deviceId, companionResource.ref.id) : undefined,
    companionEntry.ready,
  );
  const permanentReadFailureRef = useRef<{ owner: ReturnType<typeof getMobileAuthOwner>; key: string; epoch: number } | null>(null);
  const sessionResourceCards = useSessionResourceCards(
    deviceId, deviceName, sessionId, currentSession?.source, remoteSessionRunning,
  );
  const composerBackdropTop = sessionResourceCards.blocked ? 0 : composerInputTop;
  useSharedTaskAccess(deviceId, sessionId, appStateActive);
  const sharedTaskExit = useLeaveSharedTask({
    deviceId, enabled: settingsOpen && !isSharedTaskAccessRevoked,
    onLeft: () => { setSettingsOpen(false); router.replace('/devices'); },
    onError: (message) => { setSettingsOpen(false); setError(message); },
  });
  useFocusEffect(useCallback(() => {
    if (!appStateActive || !deviceId || !sessionId || !remoteHistoryAvailable) return;
    const owner = getMobileAuthOwner();
    let active = true;
    const isActive = () => active && isMobileAuthOwnerCurrent(owner) && messageScreenFocusedRef.current && messageAppActiveRef.current;
    const cancel = deferScheduleIndexHydration(() => {
      if (!sessionMayHaveScheduleRuns(deviceId, sessionId, sessionSourceForSchedule, sessionArchivedForSchedule)) {
        setScheduleFailure((current) =>
          current?.source === scheduleNoticeSource && current.run
            ? { source: scheduleNoticeSource, run: undefined }
            : current,
        );
        return;
      }
      void withTransientRemoteRetry(() => markSessionScheduleRunsRead(maker, sessionId, deviceId, isActive, {
        archived: sessionArchivedForSchedule,
        onIndex: (index) => {
          const entry = index.get(sessionId);
          const run = entry?.latestFailedRun;
          const name = entry && entry.scheduleName !== entry.scheduleId ? entry.scheduleName : undefined;
          setScheduleFailure({
            source: scheduleNoticeSource,
            run: run && !run.scheduleName && name && run.scheduleId === entry?.scheduleId
              ? { ...run, scheduleName: name }
              : run,
          });
        },
      })).catch((err) => {
        if (isActive() && (isTransientRemoteError(err) || isDeviceUnresponsiveRemoteError(err))) {
          const incomingEpoch = remoteSessionStore.getSessionActivityIncomingEpoch?.(sessionId) ?? 0;
          markMobileScheduleRunsReadOptimistically(deviceId, sessionId, [], {
            pendingReplay: true,
            needsIndexScan: true,
            incomingEpoch,
          });
        }
      });
    });
    return () => { active = false; cancel(); };
  }, [appStateActive, connectionEpoch, deviceId, invoke, maker, remoteHistoryAvailable, scheduleEventSnapshot.sessionIndexVersion, scheduleNoticeSource, sessionArchivedForSchedule, sessionId, sessionSourceForSchedule]));
  useFocusEffect(useCallback(() => {
    if (!appStateActive || !remoteHistoryAvailable || !completedRunId || !deviceId || !sessionId) return;
    const owner = getMobileAuthOwner();
    markMobileScheduleRunsReadOptimistically(deviceId, sessionId, [completedRunId]);
    void maker.schedule.markRunRead(completedRunId)
      .then(() => {
        if (isMobileAuthOwnerCurrent(owner)) confirmMobileScheduleRunRead(deviceId, completedRunId);
      })
      .catch((err) => {
        if (!isMobileAuthOwnerCurrent(owner)) return;
        if (isTransientRemoteError(err) || isDeviceUnresponsiveRemoteError(err)) {
          markMobileScheduleRunsReadOptimistically(deviceId, sessionId, [completedRunId], { pendingReplay: true });
        } else {
          revertMobileScheduleRunRead(deviceId, completedRunId);
        }
      });
  }, [appStateActive, completedRunId, deviceId, maker, remoteHistoryAvailable, sessionId]));
  useFocusEffect(
    useCallback(() => {
      if (!deviceId || !sessionId) return undefined;
      return remoteSessionStore.registerViewedSession?.(sessionId, deviceId);
    }, [deviceId, sessionId]),
  );
  useFocusEffect(
    useCallback(() => {
      if (!appStateActive || !deviceId || !sessionId || !hasRenderedMessages) return undefined;
      if (readAckSyncedKey !== `${sessionId}:${connectionEpoch}`) return undefined;
      if (manualUnreadHeld || remoteSessionStore.isManualUnreadHeld?.(sessionId, deviceId)) return undefined;
      const ackKey = `${deviceId}:${sessionId}:${connectionEpoch}`;
      if (!liveAttention && lastAckKeyRef.current === ackKey) return undefined;
      const owner = getMobileAuthOwner();
      const incomingEpoch = remoteSessionStore.getSessionActivityIncomingEpoch?.(sessionId) ?? 0;
      const permanent = permanentReadFailureRef.current;
      if (permanent?.key === ackKey && permanent.epoch === incomingEpoch && isMobileAuthOwnerCurrent(permanent.owner)) return undefined;
      const timer = setTimeout(() => {
        if (!isMobileAuthOwnerCurrent(owner)) return;
        if (remoteSessionStore.isManualUnreadHeld?.(sessionId, deviceId)) return;
        const gateGenAtFire = readAckGateGenRef.current;
        lastAckKeyRef.current = ackKey;
        const liveActivityAtAck = remoteSessionStore.getSessionLiveActivity(sessionId, deviceId);
        const optimistic = remoteSessionStore.acknowledgeSessionAttentionOptimistically?.(sessionId, 'explicit')
          ?? { cleared: false, previous: null, incomingEpoch: remoteSessionStore.getSessionActivityIncomingEpoch?.(sessionId) ?? 0, receiptVersion: undefined };
        const { incomingEpoch, receiptVersion } = optimistic;
        const activityForToken = optimistic.previous ?? liveActivityAtAck;
        const expectedCompletionToken =
          activityForToken?.phase === 'completed' ? activityForToken.completionToken : undefined;
        const isCurrent = () => isMobileAuthOwnerCurrent(owner)
          && isMobileRemoteAttentionReceiptCurrent(sessionId, incomingEpoch, receiptVersion);
        void withTransientRemoteRetry(() => {
          if (!isCurrent()) throw new Error('RECEIPT_SUPERSEDED');
          return expectedCompletionToken
            ? maker.clearSessionAttention(sessionId, 'explicit', expectedCompletionToken)
            : maker.clearSessionAttention(sessionId, 'explicit');
        })
          .then(() => {
            if (!isCurrent()) return;
            clearMobileRemoteAttentionReplay(deviceId, sessionId, 'explicit', incomingEpoch, receiptVersion);
            remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(sessionId, incomingEpoch, receiptVersion);
          })
          .catch((err) => {
            if (!isCurrent()) return;
            if (isTransientRemoteError(err) || isDeviceUnresponsiveRemoteError(err)) {
              enqueueMobileRemoteAttentionReplay(
                deviceId,
                sessionId,
                'explicit',
                incomingEpoch,
                receiptVersion,
                expectedCompletionToken,
              );
              return;
            }
            if (readAckGateGenRef.current === gateGenAtFire) {
              permanentReadFailureRef.current = { owner, key: ackKey, epoch: incomingEpoch };
            }
            if (isWorktreeChannelNotAllowedError(err)) {
              remoteSessionStore.confirmOptimisticSessionAttentionCleared?.(sessionId, incomingEpoch, receiptVersion);
            } else if (optimistic.cleared) {
              remoteSessionStore.revertOptimisticSessionAttention?.(sessionId, incomingEpoch, receiptVersion);
            }
          });
      }, SESSION_READ_ACK_DWELL_MS);
      return () => clearTimeout(timer);
    }, [appStateActive, connectionEpoch, deviceId, hasRenderedMessages, liveAttention, maker, manualUnreadHeld, readAckSyncedKey, sessionId]),
  );
  const activePendingInteraction = useMemo(() => {
    return selectPendingInteractionByRequestId(pending, pendingInteractionActiveRequestId);
  }, [pending, pendingInteractionActiveRequestId]);
  const activePendingRequestId = activePendingInteraction
    ? readRequestId(activePendingInteraction)
    : null;
  const activePendingKind = activePendingInteraction
    ? interactionKind(activePendingInteraction)
    : null;
  const pendingQuestionScroll = usePendingQuestionScroll(
    activePendingKind === 'ask_user_question' ? activePendingRequestId : null,
  );
  const activePendingCollapsed = isPendingInteractionCollapsed(
    collapsedPendingRequestIds,
    activePendingRequestId,
  );
  const pendingInteractionFullHeight = shouldUseFullHeightPendingInteractionSurface({
    activeKind: activePendingKind,
    collapsed: activePendingCollapsed,
    planViewerState: pendingPlanViewerState,
  });
  const [askSheetSnap, setAskSheetSnap] = useState<AskSheetSnap>('half');
  const pendingAskRequestIds = useMemo(
    () => pending
      .filter((item) => interactionKind(item) === 'ask_user_question')
      .map((item) => readRequestId(item))
      .filter((id): id is string => Boolean(id)),
    [pending],
  );
  const toggleCollapsedPendingRequest = useCallback((requestId: string) => {
    Keyboard.dismiss();
    const currentlyCollapsed = isPendingInteractionCollapsed(collapsedPendingRequestIds, requestId);
    if (activePendingKind === 'ask_user_question' && activePendingRequestId === requestId) {
      if (currentlyCollapsed) {
        setAskSheetSnap('full');
      }
      setPendingInteractionsCollapsed(sessionId, pendingAskRequestIds.length > 0 ? pendingAskRequestIds : [requestId], !currentlyCollapsed);
      return;
    }
    togglePendingInteractionCollapse(sessionId, requestId);
  }, [activePendingKind, activePendingRequestId, collapsedPendingRequestIds, pendingAskRequestIds, sessionId]);
  const collapseActiveAskSheet = useCallback(() => {
    if (!activePendingRequestId) return;
    Keyboard.dismiss();
    setPendingInteractionsCollapsed(sessionId, pendingAskRequestIds.length > 0 ? pendingAskRequestIds : [activePendingRequestId], true);
  }, [activePendingRequestId, pendingAskRequestIds, sessionId]);
  const expandCollapsedAskBar = useCallback((snap: AskSheetSnap) => {
    if (!activePendingRequestId) return;
    Keyboard.dismiss();
    setAskSheetSnap(snap);
    setPendingInteractionsCollapsed(sessionId, pendingAskRequestIds.length > 0 ? pendingAskRequestIds : [activePendingRequestId], false);
  }, [activePendingRequestId, pendingAskRequestIds, sessionId]);
  const pendingInteractionCollapse = useMemo(
    () => ({ requestIds: collapsedPendingRequestIds, onToggle: toggleCollapsedPendingRequest }),
    [collapsedPendingRequestIds, toggleCollapsedPendingRequest],
  );
  const hasActivePendingInteraction = activePendingInteraction !== null;
  const pendingInteractionBlocksComposer = pendingInteractionsBlockRemoteComposer(pending, collapsedPendingRequestIds);
  const remoteUnavailableReason = useMemo(
    () => describeRemoteError(visibleConnectionError),
    [visibleConnectionError, i18nInstance.language],
  );
  const activeComposerConnectionIssue = status !== 'online' && isBlockingConnectionIssue(connectionIssue)
    ? connectionIssue
    : null;
  const composerRemoteUnavailableReason = activeComposerConnectionIssue
    ? connectionIssueHint(activeComposerConnectionIssue.kind)
    : describeRemoteComposerBlockingError(connectionError);
  const cacheSeededReason = currentSession?.cacheSeeded
    ? t('session.screen.composerSyncing')
    : null;
  const pendingCreationReason = currentSession?.pendingLocalCreation
    ? t('session.screen.composerCreating')
    : null;
  const sessionSettingsLocked = isRemoteSessionMissing(currentSession);
  const taskMove = currentSession?.taskMove ?? null;
  const taskMoveReadOnlyReason = taskMove
    ? t(taskMove.state === 'moved' ? 'session.screen.taskMoved' : 'session.screen.taskMoving', {
      name: taskMove.deviceName || t('message.systemCard.taskMove.anotherComputer'),
    })
    : null;
  const sessionOperationLayout = useMemo(
    () => buildSessionOperationLayout({
      hasCurrentSession,
      hasActivePendingInteraction,
      pendingInteractionBlocksComposer: pendingInteractionBlocksComposer && !isSharedTaskPeer(deviceId),
      readOnlyReason: taskMoveReadOnlyReason,
      remoteUnavailableReason: composerRemoteUnavailableReason,
    }),
    [composerRemoteUnavailableReason, hasActivePendingInteraction, hasCurrentSession, pendingInteractionBlocksComposer, deviceId, taskMoveReadOnlyReason],
  );
  useEffect(() => {
    if (!pendingInteractionActiveRequestId) return;
    if (!pending.some((item) => readRequestId(item) === pendingInteractionActiveRequestId)) {
      setPendingInteractionActiveRequestId(null);
    }
  }, [pending, pendingInteractionActiveRequestId]);
  useEffect(() => {
    setAskSheetSnap('half');
  }, [sessionId, activePendingRequestId]);
  useEffect(() => {
    prunePendingInteractionCollapse(sessionId, pending, {
      authoritative: pendingInteractionsAuthoritative,
    });
  }, [pending, pendingInteractionsAuthoritative, sessionId]);
  useEffect(() => {
    if (
      sessionOperationLayout.composerSlot !== 'pending-interaction'
      || activePendingKind !== 'plan_review'
    ) {
      setPendingPlanViewerState('half');
      lastPendingPlanRequestIdRef.current = null;
      return;
    }
    if (lastPendingPlanRequestIdRef.current !== activePendingRequestId) {
      lastPendingPlanRequestIdRef.current = activePendingRequestId;
      setPendingPlanViewerState('half');
    }
  }, [activePendingKind, activePendingRequestId, sessionOperationLayout.composerSlot]);
  const canUseComposer = sessionOperationLayout.canUseComposer && !sessionResourceCards.blocked && companionEntry.canCompose
    && !cancellingCreation
    && creationTask?.status !== 'create-failed'
    && !(creationTask?.attachmentPreview && !taskOutboxRecords.some(r => r.creation));
  const callAnswerPlugin = useCallback<RichPluginCaller>(async (request) => {
    try {
      return await invoke(deviceId, RICH_ANSWER_CALL_CHANNEL, [sessionId, request], { noResultCache: true }) as RichPluginCallResult;
    } catch (error) {
      if (/CHANNEL_NOT_ALLOWED/.test(error instanceof Error ? error.message : String(error)))
        return { ok: false, message: t('message.richAnswer.callNeedsDesktopUpdate') };
      throw error;
    }
  }, [deviceId, invoke, sessionId, t]);
  const hostStopUnavailable = !canUseComposer || sessionSettingsLocked || remoteTransportUnavailable || !companionEntry.stopReady;
  const canUseRemoteSessionControls = canUseComposer
    && !sessionSettingsLocked
    && !remoteRealtimeControlsUnavailable;
  const canConfigureSessionModel = canUseRemoteSessionControls
    && !isSharedTaskPeer(deviceId);
  const composerDisabledReasonKey = composerDisabledReasonI18nKey(
    sessionOperationLayout.composerDisabledReasonSource,
  );
  const composerDisabledReason = cancellingCreation
    ? t(cancellingCreation.creation?.worktree ? 'session.new.worktreeCleanupPending' : 'session.screen.deleteUnconfirmed')
    : companionEntry.readOnly ? t('session.presentation.overview.readOnly')
    : !companionEntry.canCompose ? t('shared.syncing') : composerDisabledReasonKey
    ? t(composerDisabledReasonKey)
    : (sessionOperationLayout.composerDisabledReason
      ?? (sessionResourceCards.blocked
        ? (sessionResourceCards.blockedReason ?? t('shared.syncing'))
            : null));
  const queueAvailabilityReason = cacheSeededReason
    ?? pendingCreationReason
    ?? (sessionOperationLayout.showQueue ? null : composerDisabledReason);
  const inlineFeedbackInteraction = activePendingKind === 'issue_confirm'
    && activePendingInteraction?.request.remoteConfirmSupported === true
    && !pendingInteractionBlocksComposer;
  const companionInlineInteraction = inlineFeedbackInteraction || (companionChat && pending.length > 0 && !pendingInteractionFullHeight
    && activePendingKind !== 'input_handoff');
  const showMessageHistory = companionInlineInteraction || sessionOperationLayout.messageHistoryMode === 'visible'
    || (sessionOperationLayout.messageHistoryMode === 'collapsed' && pendingHistoryExpanded);
  const showSyncingShell = sessionOperationLayout.composerSlot === 'missing-session'
    && !remoteUnavailableReason;
  const messageEmptyState = resolveSessionMessageEmptyState({
    loading,
    showSyncingShell,
    subscriptionIdentity: sessionSubscriptionIdentity,
    historyRead: messageHistoryRead,
    historySnapshot: historyView.snapshot,
    messageCount: messages.length,
    status,
    targetAvailable: showCachedHistoryNotice ? false : (targetAvailableForDispatch === false ? null : targetAvailableForDispatch),
    remoteUnavailableReason,
    historyNotCachedMessage: t('message.renderer.historyNotCached'),
  });
  const { syncingWhileEmpty } = messageEmptyState;
  const voiceIsProcessing = voiceState === 'submitting' || voiceState === 'refining';
  const composerSendUnavailableReason = canUseComposer ? null : composerDisabledReason;
  const canStopQueue = !!stopOptionsForProjection(inputProjection)
    && !isQueueEffectivelyPaused(inputProjection)
    && !inputProjection.queueAbortPending;
  const currentTurnStreaming = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.isCurrentReplyStreaming(sessionId, sideChatBoundary),
  );
  useMobileSessionRebalancePrefetch({
    invoke,
    hostDeviceId: deviceId,
    sessionId,
    idle: !pluginEngineTask && status === 'online' && !remoteSessionRunning && !currentTurnStreaming,
  });
  const canStopCurrentRun = (remoteSessionRunning || currentTurnStreaming)
    && !inputProjection.queueAbortPending;
  const sessionStarting = useSessionStarting(sessionId)
    && !isQueueEffectivelyPaused(inputProjection)
    && !inputProjection.queueAbortPending;
  const canStopBeforeArrival = !cancellingCreation && ((sending && sendingMessage && !outboxConnectionDispatchBlocked)
    || isOutboxMessageLeaving(taskOutboxRecords, { deviceId, sessionId }, outboxConnectionState));
  const stopPhase = useSessionStopPhase(deviceId, sessionId);
  const hostStoppable = canStopQueue || canStopCurrentRun || sessionStarting;
  const canStopComposer = stopPhase === null && (hostStoppable || canStopBeforeArrival);
  const remoteStopUnavailable = hostStopUnavailable && !canStopBeforeArrival;
  useEffect(() => {
    if (stopPhase === 'delivered' && !hostStoppable) sessionStopRequests.settle({ deviceId, sessionId });
  }, [deviceId, hostStoppable, sessionId, stopPhase]);
  const sessionAgentKind: MobileSessionAgentKind = currentSession
    ? resolveSessionAgentKind(currentSession)
    : 'claude-code';
  const agentSwitchIntent = currentSession?.agentSwitchIntent ?? null;
  const composerDisplayAgentKind = agentSwitchIntent?.targetAgentKind ?? sessionAgentKind;
  const composerSwitchesAgent = composerDisplayAgentKind !== sessionAgentKind || (pluginEngineTask && !!agentSwitchIntent);
  const sessionAgentSwitchSupported = !!currentSession
    && supportsMobileSessionAgentSwitch(currentSession, capabilities);
  const hostSupportsRemoteModelWindowRebuild = !!deviceId && !isScopedPeer(deviceId) &&
    !currentSession?.remoteHostId && !isProviderShareAgentDeviceId(currentSession?.agentDeviceId) &&
    !(currentSession?.agentDeviceId && sessionAgentKind === 'pi') &&
    capabilities?.supportsRemoteModelWindowRebuild === true;

  const modelSelectionUsesWindowIntent = hostSupportsRemoteModelWindowRebuild && sessionAgentSwitchSupported;
  const orcaModelSelectionUsesIntent = !!currentSession?.orcaRole && sessionAgentSwitchSupported;
  const orcaAgentLocationLocked = !!currentSession?.orcaRole
    && capabilities?.supportsOrcaAgentRelocation !== true;
  const orcaRemoteWorkerLocationLocked = !!currentSession?.orcaRemoteLead
    && capabilities?.supportsOrcaRemoteWorkerAgentRelocation !== true;
  const agentLocationMovable = sessionAgentSwitchSupported
    && !isSharedTaskPeer(deviceId)
    && !!currentSession
    && !orcaAgentLocationLocked
    && !orcaRemoteWorkerLocationLocked
    && Object.prototype.hasOwnProperty.call(currentSession, 'agentDeviceId');
  const currentAgentDeviceId = sessionAgentRunsOnOtherComputer(currentSession)
    ? currentSession!.agentDeviceId!
    : null;
  const orcaRemoteAgentDeviceId = orcaAgentLocationLocked ? currentAgentDeviceId : null;
  const nextAgentDeviceId = effectiveAgentDeviceId(currentSession, agentSwitchIntent);
  const remoteAgentKeepDeviceIds = useMemo(
    () => [...new Set([
      currentAgentDeviceId,
      nextAgentDeviceId,
      pluginEngineTargetIsRemote ? pluginEngineTargetId : null,
    ].filter((id): id is string => !!id))],
    [currentAgentDeviceId, nextAgentDeviceId, pluginEngineTargetId, pluginEngineTargetIsRemote],
  );
  const { catalogs: remoteAgentCatalogs, retainedCatalog: remoteRetainedCatalog, pendingCatalog: remotePendingCatalog } = useRemoteAgentCatalogsWithStatus({
    enabled: !!deviceId && !isSharedTaskPeer(deviceId) && (
      ((agentLocationMovable || pendingCreationModelPickerOpen) && modelCatalogOpen) || remoteAgentKeepDeviceIds.length > 0
    ),
    controlledDeviceId: deviceId,
    keepDeviceIds: remoteAgentKeepDeviceIds,
    retainedModel: runningModel?.deviceId !== deviceId ? runningModel : undefined,
    pendingModel: pendingModel?.deviceId !== deviceId ? pendingModel : undefined,
    keepOnly: !((agentLocationMovable || pendingCreationModelPickerOpen) && modelCatalogOpen),
  });
  const modelSheetRemoteCatalogs = useMemo(
    () => orcaRemoteAgentDeviceId
      ? remoteAgentCatalogs.filter((catalog) => catalog.deviceId === orcaRemoteAgentDeviceId)
      : remoteAgentCatalogs,
    [orcaRemoteAgentDeviceId, remoteAgentCatalogs],
  );
  const modelCapabilitiesDeviceId = orcaRemoteAgentDeviceId
    && !isProviderShareAgentDeviceId(orcaRemoteAgentDeviceId)
    ? orcaRemoteAgentDeviceId
    : deviceId;
  const loadComposerAgentCapabilities = useCallback(
    (agent: MobileSessionAgentKind, catalogDeviceId: string | null = orcaRemoteAgentDeviceId) =>
      (catalogDeviceId && !isProviderShareAgentDeviceId(catalogDeviceId)
        ? executionMakerForDevice(catalogDeviceId)
        : maker).getCapabilities(agent),
    [executionMakerForDevice, maker, orcaRemoteAgentDeviceId],
  );
  const composerPickerCapabilities = useModelPickerCapabilities(
    modelSheetOpen && canConfigureSessionModel, deviceId, loadComposerAgentCapabilities,
  );
  const modelPickerAbortRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!modelSheetOpen || !canConfigureSessionModel) return;
    const controller = new AbortController();
    modelPickerAbortRef.current = controller;
    return () => {
      modelPickerAbortRef.current = null;
      controller.abort();
    };
  }, [modelSheetOpen, canConfigureSessionModel, deviceId, loadComposerAgentCapabilities]);
  const currentProviderId = currentSession?.providerId ?? null;
  const sessionProviderGroup = useSessionProviderGroup({
    enabled: agentLocationMovable && modelSheetOpen && !intentChangesAgentLocation(agentSwitchIntent),
    hostDeviceId: deviceId,
    sessionId,
    routeKey: JSON.stringify([currentAgentDeviceId, currentProviderId]),
  });
  const remoteProviderGroup = useMemo(
    () => ({
      bound: sessionProviderGroup,
      running: { deviceId: currentAgentDeviceId, providerId: currentProviderId },
    }),
    [sessionProviderGroup, currentAgentDeviceId, currentProviderId],
  );
  const workerAgentKeepDeviceIds = useMemo(
    () => [...new Set([currentAgentDeviceId, collab.workerForm.form.agentDeviceId]
      .filter((id): id is string => !!id))],
    [currentAgentDeviceId, collab.workerForm.form.agentDeviceId],
  );
  const workerAgentCatalogs = useRemoteAgentCatalogs({
    enabled: !!deviceId
      && !isSharedTaskPeer(deviceId)
      && collab.workerForm.agentLocationSelectable
      && collab.workerForm.modelPicker.open,
    controlledDeviceId: collabWorkerDeviceId,
    keepDeviceIds: workerAgentKeepDeviceIds,
  });
  const lastKnownCatalogProvidersRef = useRef<{
    deviceId: string;
    byCatalogKey: Map<string, readonly ProviderView[]>;
  }>({ deviceId: '', byCatalogKey: new Map() });
  if (lastKnownCatalogProvidersRef.current.deviceId !== (deviceId ?? '')) {
    lastKnownCatalogProvidersRef.current = { deviceId: deviceId ?? '', byCatalogKey: new Map() };
  }
  if (composerDeviceProviders.providers.length > 0) {
    lastKnownCatalogProvidersRef.current.byCatalogKey.set('', composerDeviceProviders.providers);
  }
  for (const catalog of remoteAgentCatalogs) {
    if (catalog.providers.length > 0) {
      lastKnownCatalogProvidersRef.current.byCatalogKey.set(catalog.deviceId, catalog.providers);
    }
  }
  const agentCatalogFor = useCallback((agentDeviceId: string | null) => {
    if (!agentDeviceId) return composerDeviceProviders;
    const catalog = remoteAgentCatalogs.find((item) => item.deviceId === agentDeviceId);
    return {
      providers: catalog?.providers ?? EMPTY_PROVIDER_VIEWS,
      modelVisibilityOverrides: catalog?.modelVisibilityOverrides,
      loading: !catalog || catalog.status === 'loading',
      error: catalog?.status === 'error' ? 'remote-catalog-error' : null,
      ready: catalog?.status === 'ready',
      unsupported: false,
    };
  }, [composerDeviceProviders, remoteAgentCatalogs]);
  const currentAgentCatalog = useMemo(
    () => agentCatalogFor(currentAgentDeviceId),
    [agentCatalogFor, currentAgentDeviceId],
  );
  const composerAgentCatalog = useMemo(
    () => agentCatalogFor(nextAgentDeviceId),
    [agentCatalogFor, nextAgentDeviceId],
  );
  const usageAccount = resolveSessionUsageAccount({
    agentDeviceId: currentAgentDeviceId,
    providerId: currentSession?.providerId,
    sharedTaskGuest: isSharedTaskPeer(deviceId),
    remoteHostId: currentSession?.remoteHostId,
  });
  const usageDeviceId = usageAccount.kind === 'device' ? usageAccount.deviceId : deviceId;
  const agentAccountMaker = useMobileMakerTransport(usageDeviceId);
  const pluginReportsUsage = usePluginEngineUsageSupport(usageDeviceId, pluginEngineTask ? currentSession?.providerId : null);
  const menuAccountReader = usageAccount.kind === 'unreadable' || pluginReportsUsage === false
    ? null : usageAccount.kind === 'device' ? agentAccountMaker : maker;
  const menuAccountProvider = usageAccount.kind !== 'host'
    ? currentAgentCatalog.loading
        ? undefined
        : currentAgentCatalog.providers.find((provider) => provider.id === currentSession?.providerId,
          )
    : accountProvider;
  const currentSessionModel = currentSession?.model ?? '';
  const currentSessionEffort = currentSession?.effort ?? '';
  const currentSessionFastMode = currentSession?.fastMode ?? false;
  const currentSessionAgentDeviceId = currentSession?.agentDeviceId ?? null;
  const runtimeOptions = useMemo(
    () => (hasCurrentSession ? buildSessionRuntimeOptions({ model: currentSessionModel }, capabilities) : null),
    [capabilities, currentSessionModel, hasCurrentSession],
  );
  const sessionModelDisplayName = useMemo((): string | null => {
    const model = currentSession?.model?.trim();
    if (!model) return null;
    if (pluginEngineTask) {
      const fromPlugin = pluginEngineModelName(currentPluginEngine, model)?.trim();
      if (fromPlugin) return fromPlugin;
    }
    const fromRuntime = runtimeOptions?.currentModel?.label?.trim();
    if (fromRuntime && fromRuntime !== model) return fromRuntime;
    const providers = currentAgentCatalog.providers;
    const ordered = currentSession?.providerId
      ? [...providers.filter((p) => p.id === currentSession.providerId), ...providers.filter((p) => p.id !== currentSession.providerId)]
      : providers;
    for (const provider of ordered) {
      const catalogs: ReadonlyArray<ReadonlyArray<{ id: string; name?: string }> | undefined> = Object.values(provider.models ?? {});
      for (const models of catalogs) {
        const match: { id: string; name?: string } | undefined = models?.find((item) => item.id === model);
        const name: string | undefined = match?.name?.trim();
        if (name && name !== model) return name;
      }
    }
    return null;
  }, [currentAgentCatalog.providers, currentPluginEngine, currentSession?.model, currentSession?.providerId, pluginEngineTask, runtimeOptions]);
  const composerDisplaySession = useMemo(() => {
    if (!currentSession || !agentSwitchIntent) return currentSession;
    return {
      ...currentSession,
      model: agentSwitchIntent.model,
      providerId: agentSwitchIntent.providerId,
      effort: agentSwitchIntent.effort ?? currentSession.effort,
      fastMode: agentSwitchIntent.fastMode ?? false,
    };
  }, [agentSwitchIntent, currentSession]);
  const composerDisplayCapabilities = !agentSwitchIntent
    ? capabilities
    : agentSwitchIntent.targetAgentKind === sessionAgentKind
      ? (pluginEngineTask
          ? (hostCapabilitiesAgentKind === sessionAgentKind ? hostCapabilities : null)
          : capabilities)
      : alternateCapabilitiesAgentKind === agentSwitchIntent.targetAgentKind
        ? alternateCapabilities
        : null;
  const composerDisplayModel = composerDisplaySession?.model ?? '';
  const composerDisplayRuntimeOptions = useMemo(
    () => (hasCurrentSession
      ? buildSessionRuntimeOptions({ model: composerDisplayModel }, composerDisplayCapabilities)
      : null),
    [composerDisplayCapabilities, composerDisplayModel, hasCurrentSession],
  );
  const composerModelSections = useMemo(
    () => composerDisplaySession
      ? buildMobileModelSections({
          providers: composerAgentCatalog.providers,
          agentKind: composerDisplayAgentKind,
          selectedModelId: composerDisplaySession.model,
          selectedProviderId: composerDisplaySession.providerId ?? null,
          visibilityOverrides: composerAgentCatalog.modelVisibilityOverrides,
          existingSessionRoute: true,
        })
      : null,
    [composerAgentCatalog.providers, composerAgentCatalog.modelVisibilityOverrides, composerDisplayAgentKind, composerDisplaySession],
  );
  const modelMetaEnabled = (modelSheetOpen && canConfigureSessionModel) || forkModelPickerOpen || pendingCreationModelPickerOpen;
  const deviceModelPricing = useDeviceModelPricing(deviceId || undefined, modelMetaEnabled);
  const deviceApiKeyStatus = useDeviceApiKeyStatus(deviceId || undefined, modelMetaEnabled);
  const forkPickerAgents = useMemo<readonly AgentKind[]>(() => ['claude-code', 'codex', 'pi'], []);
  const sessionPickerAgents = useMemo<readonly AgentKind[]>(
    () => (sessionAgentSwitchSupported ? forkPickerAgents : pluginEngineTask ? [] : [sessionAgentKind]),
    [forkPickerAgents, pluginEngineTask, sessionAgentKind, sessionAgentSwitchSupported],
  );
  const composerAgentAuthHint = useMemo(() => {
    if (currentAgentDeviceId || pluginEngineTask || pluginEngineSwitchIntent) return null;
    const verdict = agentAuthGateVerdict({
      providers: composerDeviceProviders.providers,
      loading: composerDeviceProviders.loading,
      error: composerDeviceProviders.error,
      agentKind: sessionAgentKind,
      existingSessionRoute: true,
    });
    return verdict === 'unauthenticated' ? agentAuthGateHint(sessionAgentKind) : null;
  }, [
    composerDeviceProviders.providers,
    composerDeviceProviders.loading,
    composerDeviceProviders.error,
    currentAgentDeviceId,
    pluginEngineSwitchIntent,
    pluginEngineTask,
    sessionAgentKind,
  ]);
  const sessionModelMemory = useMemo(
    () => makeSessionModelMemory(deviceId ?? '', (agent, providerId, model, patch) => {
      void maker.setSessionModelPref({ sessionId, agent, providerId, model, ...patch }).catch(() => undefined);
      void maker.applyNewMakerDraftPref({ agent, providerId, modelId: model, active: false, ...patch }).catch(() => undefined);
    }),
    [deviceId, maker, sessionId],
  );
  useEffect(() => {
    void hydrateDraftModelMemory();
  }, []);
  const modelSheetUsesIntent = Boolean(
    agentSwitchIntent?.targetAgentKind
      && (agentSwitchIntent.targetAgentKind === modelSheetAgentKind
        || (modelSheetOpen && modelSheetAgentKind === sessionAgentKind)),
  );
  const modelSheetIntent = modelSheetUsesIntent ? agentSwitchIntent : null;
  const modelSheetCapabilities = modelSheetAgentKind === sessionAgentKind
    ? (pluginEngineTask
        ? (hostCapabilitiesAgentKind === sessionAgentKind ? hostCapabilities : null)
        : capabilities)
    : alternateCapabilitiesAgentKind === modelSheetAgentKind
      ? alternateCapabilities
      : null;
  const modelSheetCapabilitiesLoading = modelSheetAgentKind === sessionAgentKind
    ? capabilitiesLoading
    : alternateCapabilitiesLoading;
  const modelSheetCapabilitiesError = modelSheetAgentKind === sessionAgentKind
    ? capabilitiesError
    : alternateCapabilitiesError;
  const hasModelSheetIntent = modelSheetIntent !== null;
  const modelSheetIntentModel = modelSheetIntent?.model ?? '';
  const modelSheetIntentProviderId = modelSheetIntent?.providerId ?? null;
  const modelSheetIntentEffort = modelSheetIntent?.effort ?? '';
  const modelSheetIntentFastMode = modelSheetIntent?.fastMode ?? false;
  const modelSheetSameAgent = modelSheetAgentKind === sessionAgentKind;
  const modelSheetSelection = useMemo(
    () => (hasCurrentSession
      ? {
          model: hasModelSheetIntent ? modelSheetIntentModel : modelSheetSameAgent ? currentSessionModel : '',
          providerId: hasModelSheetIntent ? modelSheetIntentProviderId : modelSheetSameAgent ? currentProviderId : null,
          effort: hasModelSheetIntent ? modelSheetIntentEffort : modelSheetSameAgent ? currentSessionEffort : '',
          fastMode: hasModelSheetIntent ? modelSheetIntentFastMode : modelSheetSameAgent ? currentSessionFastMode : false,
        }
      : null),
    [
      currentProviderId,
      currentSessionEffort,
      currentSessionFastMode,
      currentSessionModel,
      hasCurrentSession,
      hasModelSheetIntent,
      modelSheetIntentEffort,
      modelSheetIntentFastMode,
      modelSheetIntentModel,
      modelSheetIntentProviderId,
      modelSheetSameAgent,
    ],
  );
  const modelSheetRuntimeOptions = useMemo(
    () => modelSheetSelection
      ? buildSessionRuntimeOptions(modelSheetSelection, modelSheetCapabilities)
      : null,
    [modelSheetCapabilities, modelSheetSelection],
  );
  const composerActiveSourceProvider = useMemo(
    () => composerModelSections
      ? (composerModelSections.connected.find((p) => p.id === composerModelSections.activeSourceId) ?? null)
        : null,
    [composerModelSections],
  );
  const sharedRemoteModelDisplay = useMemo(
    () => (isSharedTaskPeer(deviceId) && !pluginEngineTask && !agentSwitchIntent
      ? parseSessionRemoteModelDisplay(currentSession?.remoteModelDisplay)
      : null),
    [agentSwitchIntent, currentSession?.remoteModelDisplay, deviceId, pluginEngineTask],
  );
  const sharedGuestRemoteAgentRoute = isSharedTaskPeer(deviceId)
    && (Boolean(currentSession?.agentDeviceId) || Boolean(sharedRemoteModelDisplay));
  const composerSelectedSourceDisconnected = useMemo(
    () => (sharedGuestRemoteAgentRoute
      ? false
      : isSessionComposerSourceDisconnected({
          session: composerDisplaySession,
          agentKind: composerDisplayAgentKind,
          catalog: composerAgentCatalog,
          pluginEngineActive: Boolean(pluginEngineSwitchIntent) || (pluginEngineTask && !agentSwitchIntent),
          pendingModelGroupSwitch: Boolean(currentSession?.modelGroupBinding?.pendingSwitch),
          agentSwitchPending: Boolean(agentSwitchIntent),
        })),
    [
      agentSwitchIntent,
      composerAgentCatalog,
      composerDisplayAgentKind,
      composerDisplaySession,
      currentSession?.modelGroupBinding?.pendingSwitch,
      pluginEngineSwitchIntent,
      pluginEngineTask,
      sharedGuestRemoteAgentRoute,
    ],
  );
  const composerPillSourceProvider = useMemo(() => {
    if (!composerSelectedSourceDisconnected) return composerActiveSourceProvider;
    return (
      composerAgentCatalog.providers.find(
      (provider) => provider.id === composerDisplaySession?.providerId,
    ) ?? null
    );
  }, [
    composerActiveSourceProvider,
    composerAgentCatalog.providers,
    composerSelectedSourceDisconnected,
    composerDisplaySession?.providerId,
  ]);
  const composerPillSourceId = composerSelectedSourceDisconnected
    ? (composerDisplaySession?.providerId ?? null)
    : (composerPillSourceProvider?.id ?? null);
  const composerCatalogModel = composerDisplaySession && composerPillSourceProvider
    ? getModel(composerPillSourceProvider, composerDisplaySession.model, composerDisplayAgentKind)
    : undefined;
  const catalogModelName = useModelDisplayName(
    composerDisplaySession?.model && (!pluginEngineTask || !!agentSwitchIntent)
      ? {
          deviceId: nextAgentDeviceId ?? deviceId ?? null,
          providerId: composerDisplaySession.providerId ?? null,
          agentKind: composerDisplayAgentKind,
          modelId: composerDisplaySession.model,
        }
      : null,
    composerCatalogModel?.name ?? sharedRemoteModelDisplay?.modelName,
    isModelCatalogPending(composerAgentCatalog),
    composerPillSourceProvider?.id,
  );
  const composerRuntimeSummary = useMemo(
    () => composerDisplaySession && composerDisplayRuntimeOptions
      ? buildComposerRuntimeSummary(composerDisplaySession, composerDisplayRuntimeOptions, catalogModelName)
      : null,
    [composerDisplayRuntimeOptions, composerDisplaySession, catalogModelName, i18nInstance.language],
  );
  const composerPillFastOn = agentSwitchIntent
    ? (agentSwitchIntent.fastMode ?? false)
    : !composerSelectedSourceDisconnected && rowFastEditable({
        provider: composerActiveSourceProvider ?? undefined,
        modelId: currentSession?.model ?? '',
        agentKind: sessionAgentKind,
        hasFastModeCap: capabilities?.hasFastMode === true,
      }) && (currentSession?.fastMode ?? false);
  const allSessionPluginEngines = useMemo(() => {
    if (remotePluginEngines.engines.length === 0) return allSessionPluginEnginesRaw;
    const byDevice = new Map(remoteAgentCatalogs.map((catalog) => [catalog.deviceId, catalog]));
    const keptDevices = new Set(pluginEngineKeepDeviceIds);
    return [
      ...pluginEngines.engines,
      ...boundByokEngines,
      ...remotePluginEngines.engines.flatMap((engine) => {
        const catalog = engine.deviceId ? byDevice.get(engine.deviceId) : undefined;
        if (catalog?.offline && (!engine.deviceId || !keptDevices.has(engine.deviceId))) return [];
        if (!catalog) return [engine];
        return [{
          ...engine,
          deviceName: catalog.name || engine.deviceName,
          ...(catalog.favoriteSource ? { favoriteSource: catalog.favoriteSource } : {}),
        }];
      }),
    ];
  }, [allSessionPluginEnginesRaw, boundByokEngines, pluginEngines.engines, remotePluginEngines.engines, remoteAgentCatalogs, pluginEngineKeepDeviceIds]);
  const composerPluginEngine = pluginEngineSwitchIntent
    ? {
        engine: findPluginEngine(
          allSessionPluginEngines,
          pluginEngineSwitchIntent.providerId,
          pluginEngineTargetIsRemote ? pluginEngineTargetId : null,
        ),
        modelId: pluginEngineSwitchIntent.model,
        effort: pluginEngineSwitchIntent.effort ?? null,
        pending: true,
      }
    : pluginEngineTask && !agentSwitchIntent && currentSession
      ? { engine: currentPluginEngine, modelId: currentSession.model, effort: currentSession.effort, pending: false }
      : null;
  const boundByokNeedsReselection = composerDeviceProviders.mobileBoundByok?.version === 1
    && pluginEngineSwitchEligible && !currentSession?.agentDeviceId && !pluginEngineTargetIsRemote
    && !!composerPluginEngine && !agentSwitchIntent
    && isBoundByokRoute(pluginEngineSwitchIntent?.providerId ?? currentSession?.providerId)
    && !isBoundByokSelectionAvailable(
      composerPluginEngine.engine, composerPluginEngine.modelId, composerPluginEngine.effort,
    );
  const composerPluginEngineDisplay = (() => {
    if (!composerPluginEngine) return null;
    const { engine, modelId, effort, pending } = composerPluginEngine;
    const fallbackDisplay = !engine && !pending && isSharedTaskPeer(deviceId)
      ? parseSessionPluginEngineDisplay(currentSession?.pluginEngineDisplay)
      : null;
    const isDefaultModel = !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL;
    const model = isDefaultModel
      ? t('models.pluginEngines.defaultModel')
      : composerModelLabel(modelId, pluginEngineModelName(engine, modelId) ?? fallbackDisplay?.modelName);
    const level = engine
      ? resolvePluginEngineEffort(engine, modelId, effort)
      : (fallbackDisplay?.effort ?? null);
    const modelSummary = [model, level ? t(`models.options.effortLevels.${level}`, { defaultValue: level }) : null]
      .filter(Boolean).join(' · ');
    const isSharedAntigravity = !engine && !pending && isSharedTaskPeer(deviceId)
      && (fallbackDisplay?.harnessBrand === 'antigravity' || isAntigravityProviderId(currentSession?.providerId));
    const engineName = engine?.name
      ?? fallbackDisplay?.engineName
      ?? (isSharedAntigravity ? GOOGLE_GEMINI_PROVIDER_NAME : t('models.pluginEngines.genericName'));
    const executionDeviceName = pluginEngineTargetIsRemote && !isSharedTaskPeer(deviceId)
      ? deviceDisplayName(pluginEngineTargetId, remoteAgentCatalogs.find((catalog) => catalog.deviceId === pluginEngineTargetId)?.name, knownDevices)
      : null;
    const sourceName = executionDeviceName ? `${engineName} · ${executionDeviceName}` : engineName;
    return {
      engineName,
      sourceName,
      modelSummary,
      modelOnlySummary: model,
      isDefaultModel,
      pending,
      iconDataUrl: engine?.iconDataUrl ?? (isSharedAntigravity ? GOOGLE_GEMINI_MARK_DATA_URL : fallbackDisplay?.iconDataUrl) ?? null,
    };
  })();
  const composerPreparationIntent = pluginEngineSwitchIntent ?? agentSwitchIntent;
  const nextAgentDeviceName = nextAgentDeviceId
    ? (remoteAgentCatalogs.find((item) => item.deviceId === nextAgentDeviceId)?.name ?? null)
    : null;
  const {
    label: composerRuntimeLabel,
    accessibilityDetails: composerRuntimeAccessibilityDetails,
  } = resolveComposerModelPillCopy({
    preparation: composerPreparationIntent?.preparation,
    pluginEngine: composerPluginEngineDisplay,
    builtinModelSummary: composerRuntimeSummary?.modelSummary ?? '',
    builtinSwitch: agentSwitchIntent
      ? { targetAgentKind: agentSwitchIntent.targetAgentKind, switchesAgent: composerSwitchesAgent }
      : null,
    nextAgentDeviceName: nextAgentDeviceName && nextAgentDeviceName !== nextAgentDeviceId
      ? nextAgentDeviceName
      : null,
    labels: {
      preparation: (state) => t(`session.screen.modelSwitchPreparation.${state}`),
      nextAgentSwitch: (agent, model) => t('session.screen.nextAgentSwitch', { agent, model }),
      nextModelSelection: (model) => t('session.screen.nextModelSelection', { model }),
    },
  });
  const composerRuntimeSplitLabel = resolveComposerModelPillCopy({
    preparation: composerPreparationIntent?.preparation,
    pluginEngine: composerPluginEngineDisplay
      ? { ...composerPluginEngineDisplay, modelSummary: composerPluginEngineDisplay.modelOnlySummary }
      : null,
    builtinModelSummary: composerDisplaySession
      ? composerModelLabel(composerDisplaySession.model, catalogModelName)
      : '',
    builtinSwitch: agentSwitchIntent
      ? { targetAgentKind: agentSwitchIntent.targetAgentKind, switchesAgent: composerSwitchesAgent }
      : null,
    nextAgentDeviceName: nextAgentDeviceName && nextAgentDeviceName !== nextAgentDeviceId
      ? nextAgentDeviceName
      : null,
    labels: {
      preparation: (state) => t(`session.screen.modelSwitchPreparation.${state}`),
      nextAgentSwitch: (agent, model) => t('session.screen.nextAgentSwitch', { agent, model }),
      nextModelSelection: (model) => t('session.screen.nextModelSelection', { model }),
    },
  }).label;
  const controlledComputerName = (() => {
    const name = currentSession?.deviceLinkDeviceName?.trim();
    return name && name !== deviceId ? name : null;
  })();
  const paneLayout = useSessionPaneLayout();
  const sidebarToggle = useSessionSidebarToggleControl();
  const paneMotion = useSessionPaneMotion();
  const paneRight = paneLayout.detail.x + paneLayout.detail.width;
  const { selected: wallpaper } = useWallpaper();
  const blurOutsets = !paneLayout.persistent && wallpaper !== 'none' ? insets : undefined;
  const horizontalSystemHeader = Platform.OS === 'ios' && adaptiveWindow.barEdge === 'none'
    && !paneLayout.persistent && !shareSelectionActive;
  const composerRegion = keyboardControlRegion(adaptiveWindow, keyboardState.height);
  const detailViewport = useMemo(() => ({ x: paneLayout.detail.x, y: paneLayout.detail.y, width: paneLayout.detail.width, height: windowDimensions.height }),
    [paneLayout.detail.x, paneLayout.detail.y, paneLayout.detail.width, windowDimensions.height]);
  const nativeShellLayout = useMemo(() => buildSessionNativeShellLayout({
    attachmentPickerOpen: false,
    keyboardHeight: keyboardState.height,
    keyboardVisible: keyboardState.visible,
    paletteOpen: false,
    platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web',
    safeAreaBottomInset: insets.bottom,
    screenHeight: windowDimensions.height,
    screenWidth: detailViewport.width,
  }), [
    insets.bottom,
    keyboardState.height,
    keyboardState.visible,
    windowDimensions.height,
    detailViewport.width,
  ]);
  const composerDock = useComposerDock();
  const composerTouchLayout = useMemo(() => ({ ...buildComposerTouchLayout({ screenWidth: detailViewport.width }),
    ...(composerDock.enabled ? { composerPaddingHorizontal: composerGeometry.horizontalInset } : {}),
  }), [detailViewport.width, composerDock.enabled]);
  const sidebarWidthPreference = useSessionSidebarWidthPreference();
  const nativeHeaderHeight = useSessionHeaderHeight(JSON.stringify([
    windowDimensions.width, windowDimensions.height, windowDimensions.fontScale,
    insets.top, insets.bottom, insets.left, insets.right, adaptiveWindow.barEdge,
  ]));
  const wideSessionNav = useMemo(() => buildWideSessionNavLayout({
    iosPad: Platform.OS === 'ios' && Platform.isPad,
    platform: Platform.OS,
    preferredWidth: sidebarWidthPreference.width,
    trailingReserve: sharedStatusRowTrailingReserve(adaptiveWindow, nativeHeaderHeight),
    windowHeight: windowDimensions.height,
    windowWidth: windowDimensions.width,
  }), [adaptiveWindow, nativeHeaderHeight, sidebarWidthPreference.width, windowDimensions.height, windowDimensions.width]);
  const sessionHeaderTop = horizontalSystemHeader ? nativeHeaderHeight
    : adaptiveWindow.barEdge !== 'none' ? Math.max(
      floatingTopRow(adaptiveWindow, navigationChrome.target).top,
      insets.top + (paneLayout.persistent ? spacing.lg : 0))
    : insets.top + (paneLayout.persistent ? spacing.lg : 0);
  const topChromeHeight = Math.max(topOverlayHeight,
    horizontalSystemHeader ? nativeHeaderHeight : sessionHeaderTop + navigationChrome.target);
  const sessionListDrawerTopInset = horizontalSystemHeader
    ? sharedStatusRowDrawerTop(nativeHeaderHeight, insets.top) : undefined;
  const goBackOneLevel = useGuardedBack();
  const backToTaskList = useTaskListBack();
  const returnsToTaskList = sessionReturnsToTaskList(
    params,
    companionChat,
    Boolean(companionEntry.threadRootSessionId),
  );
  const companionHeaderSingleLevelHome = Platform.OS === 'ios'
    && companionChat
    && !companionEntry.threadRootSessionId
    && !companionEntry.threadRootClientId
    && returnsToTaskList
    && params.taskListEntry !== 'sidebar';
  const companionHeaderBack = useTaskListBack({
    singleLevelHomeBack: companionHeaderSingleLevelHome ? goBackOneLevel : undefined,
  });
  const goBackToHome = returnsToTaskList ? backToTaskList : goBackOneLevel;
  const { beginSendHandoff, deferSendNavigation } = useSessionSendNavigation(
    JSON.stringify([auth.accountGeneration, sessionId]),
  );
  useLayoutEffect(() => {
    deferSendNavigationRef.current = deferSendNavigation;
    return () => {
      if (deferSendNavigationRef.current === deferSendNavigation) deferSendNavigationRef.current = null;
    };
  }, [deferSendNavigation, deferSendNavigationRef]);
  const deferredGoBackToHome = useCallback(() => {
    const back = companionHeaderSingleLevelHome ? companionHeaderBack : goBackToHome;
    if (!deferSendNavigation(back)) back();
  }, [companionHeaderBack, companionHeaderSingleLevelHome, deferSendNavigation, goBackToHome]);
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (returnsToTaskList) {
        deferredGoBackToHome();
        return true;
      }
      return deferSendNavigation(goBackOneLevel);
    });
    return () => sub.remove();
  }, [deferredGoBackToHome, deferSendNavigation, goBackOneLevel, returnsToTaskList]));
  const deferredGoBackOneLevel = useCallback(() => {
    if (!deferSendNavigation(goBackOneLevel)) goBackOneLevel();
  }, [deferSendNavigation, goBackOneLevel]);
  const { sessionListDrawerOpen, sessionListDrawerOverlayMounted, sessionListDrawerWidthRef, sessionListDrawerClosingRef, pendingDrawerNavigationRef, openSessionListDrawer, closeSessionListDrawer, stackGestureEnabled: drawerAllowsStackGesture, sessionListDrawerFloating, sessionListDrawerMotion, drawerGestureOptions, queueDrawerNavigation, handleSessionListDrawerClosed } = useConversationTaskDrawer({
    enabled: wideSessionNav.enabled, persistent: paneLayout.persistent, width: wideSessionNav.drawerWidth,
    onSwipeBack: windowDimensions.height > windowDimensions.width && swipeReturnsToSource
      && router.canGoBack() ? deferredGoBackOneLevel : undefined,
  });
  const [answerGestureLock, setAnswerGestureLock] = useState(false);
  const stackGestureEnabled = drawerAllowsStackGesture && !answerGestureLock && (!returnsToTaskList || nativeBackMatchesHome);
  const handleDrawerSelectSession = useCallback((item: RemoteSessionListItem) => {
    const targetSession = item.session as RemoteSession;
    const focusClientId = 'searchFocusClientId' in item
      ? (item as { searchFocusClientId?: string }).searchFocusClientId
      : undefined;
    if (targetSession.id === sessionId && !focusClientId && !('searchLocallyCached' in item)) {
      closeSessionListDrawer();
      return;
    }
    const destination = taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id));
    if (!destination) {
      Alert.alert(t('devices.list.error.sessionDeviceNotFound'));
      return;
    }
    const switchSession = () => queueDrawerNavigation(() => {
      beforeSessionSwitchRef.current?.();
      switchDrawerSessionInPlace(navigation, destination);
    });
    if (!deferSendNavigation(switchSession)) return switchSession();
  }, [beforeSessionSwitchRef, closeSessionListDrawer, deferSendNavigation, navigation, queueDrawerNavigation, sessionId, t]);
  const guardedPush = useGuardedPush();
  const liveScreensFocused = useIsFocused();
  const shortcutScope = JSON.stringify([auth.accountGeneration, deviceId, sessionId]);
  const canOpenTaskTools = !!deviceId && !!currentSession;
  const canUseLiveScreens = !!deviceId && !!currentSession && currentSession.orcaRole !== 'worker'
    && currentSession.source !== 'side-chat';
  const canUsePluginShortcuts = canUseLiveScreens && !isDeviceAccessRevoked
    && !isScopedPeer(deviceId) && !sessionManagedByHost;
  const taskLiveScreens = useTaskLiveScreens(deviceId, sessionId, liveScreensFocused && canUseLiveScreens);
  const taskPlugins = useTaskPluginShortcuts({ deviceId, sessionId, enabled: canUsePluginShortcuts,
    keepMinimized: messageHistoryOverlayStaysMounted });
  const taskTools = useTaskShortcuts(shortcutScope, !canOpenTaskTools ? [] : [
    {
      id: 'remoteDesktop', label: t('remoteDesktop.title'), icon: 'desktop',
      onPress: () => {
        if (deviceId) guardedPush({ pathname: '/devices/desktop/[deviceId]', params: { deviceId, deviceName } });
      },
    },
    ...taskPlugins.shortcuts.map(entry => ({ ...entry, id: 'plugin-' + entry.id })),
    ...taskLiveScreens.map(screen => ({
      id: 'screen-' + liveScreenParam(screen), label: screen.name, icon: 'screen' as const,
      onPress: () => {
        if (deviceId) guardedPush({
          pathname: '/devices/desktop/[deviceId]',
          params: { deviceId, deviceName, liveScreen: liveScreenParam(screen) },
        });
      },
    })),
    {
      id: 'files', label: t('session.presentation.overview.actions.files.a11y'), icon: 'files',
      disabled: !currentSession?.workingDir,
      onPress: () => {
        if (deviceId && currentSession?.workingDir) {
          guardedPush({ pathname: '/files/[sessionId]', params: { sessionId, deviceId, deviceName } });
        }
      },
    },
  ]);
  const pendingShortcut = useRef<{ scope: string; id: string } | null>(null);
  const homeNewSessionActionRef = newSessionActionRef;
  const handleDrawerNewSession = useCallback(() => {
    const openNew = () => {
      if (homeNewSessionActionRef.current) { homeNewSessionActionRef.current(); return; }
      queueDrawerNavigation(() => {
        guardedPush({ pathname: '/sessions/new', params: { deviceId, deviceName } });
      });
    };
    if (!deferSendNavigation(openNew)) openNew();
  }, [deferSendNavigation, deviceId, deviceName, guardedPush, queueDrawerNavigation]);
  const canDiagnoseError = !!deviceId && !!sessionId && !isSharedTaskPeer(deviceId);
  const handleDiagnoseError = useCallback((source: ErrorDiagnosisSource) => {
    if (!deviceId || !sessionId) return;
    guardedPush({
      pathname: '/sessions/new',
      params: {
        deviceId,
        deviceName,
        deviceExplicit: '1',
        sessionEntry: 'drillDown',
        draft: buildErrorDiagnosisPrompt(t, buildMobileSessionDeepLink(sessionId), source),
      },
    });
  }, [deviceId, deviceName, guardedPush, sessionId, t]);
  const handleComposerInputPressIn = useCallback(() => {
    if (voiceRecordingActiveRef.current || voiceState === 'listening') {
      finishVoiceRecordingRef.current?.({ focusInput: true });
    }
  }, [voiceState]);
  const openSessionMenu = useCallback((view: SessionMenuView = 'menu') => {
    sideChatMenuPendingRef.current.pending = false;
    pendingQuestionJump.current = null;
    setMenuInitialView(view);
    setSettingsOpen(true);
  }, []);
  const measureSendButtonTarget = useCallback(() => {
    sendButtonRef.current?.measureInWindow((x, y, width, height) => {
      sendButtonFrameRef.current = { x, y, width, height };
    });
  }, []);
  const isPointInsideSendButton = useCallback((event: GestureResponderEvent) => {
    const frame = sendButtonFrameRef.current;
    if (!composerSendTargetEnabledRef.current || !frame || !canUseComposer) return false;
    const { pageX, pageY } = event.nativeEvent;
    const pad = 10;
    return (
        pageX >= frame.x - pad
      && pageX <= frame.x + frame.width + pad
      && pageY >= frame.y - pad
      && pageY <= frame.y + frame.height + pad
      );
  }, [canUseComposer]);
  const updateVoiceReleaseToSendTarget = useCallback((event: GestureResponderEvent): boolean => {
    const active = voiceLongPressActiveRef.current && isPointInsideSendButton(event);
    setVoiceReleaseToSendActive(active);
    return active;
  }, [isPointInsideSendButton]);
  const bottomOverlayHeight = useMemo(
    () => Math.ceil(bottomOverlayContentHeight),
    [bottomOverlayContentHeight],
  );
  const androidFrostedComposer = Platform.OS === 'android' && !companionChat;
  const [keyboardAreaHeight, setKeyboardAreaHeight] = useState<number | null>(null);
  const handleKeyboardAreaLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setKeyboardAreaHeight((current) => (current === next ? current : next));
  }, []);

  const [voiceDictationMarks] = useState(createComposerVoiceDictationMarks);
  const voiceDictationScope = useCallback(() => {
    const queueEdit = queueEditingRef.current;
    if (queueEdit) return `${sessionId}\u0000queue:${queueEdit.clientId}`;
    return messageEditingRef.current ? `${sessionId}\u0000message-edit` : sessionId;
  }, [sessionId]);

  const applyComposerDocument = useCallback((
    value: ComposerDocument,
    options?: { persist?: boolean; preserveEditedAt?: boolean },
  ) => {
    const previousProjected = draftRef.current;
    composerDocumentRef.current = value;
    const projected = composerDocumentProjectedText(value);
    draftRef.current = projected;
    const pendingSkill = pendingSkillSelectionRef.current;
    const head = /^\/([a-z][\w-]*)/i.exec(projected.trimStart());
    if (pendingSkill && (pendingSkill.sid !== sessionId || head?.[1].toLowerCase() !== pendingSkill.name.toLowerCase())) {
      pendingSkillSelectionRef.current = null;
    }
    composerDraftSource.setDocument(value);
    voiceDictionaryLearningTrackerRef.current?.inspectDraft(projected);
    voiceDictationMarks.noteDraft(voiceDictationScope(), projected);
    if (options?.persist !== false) {
      saveComposerDocumentDraft(sessionId, value, options);
      saveComposerDraft(sessionId, projected);
      const syncAction = resolveComposerDraftSyncAction(
        previousProjected,
        value,
        sendInFlightRef.current,
      );
      if (syncAction.kind === 'clear') {
        syncedComposerDraftRef.current?.clearSyncedDraft(syncAction.reason);
      } else if (syncAction.kind === 'syncText') {
        syncedComposerDraftRef.current?.syncText(syncAction.text);
      }
    }
  }, [composerDraftSource, sessionId, voiceDictationMarks, voiceDictationScope]);

  const applyComposerDraft = useCallback((value: string, options?: { persist?: boolean }) => {
    const document = reconcileComposerProjectedText(composerDocumentRef.current, value);
    applyComposerDocument(document, options);
  }, [applyComposerDocument]);

  const replaceComposerDraft = useCallback((value: string, options?: { persist?: boolean }) => {
    applyComposerDocument(textComposerDocument(value), options);
  }, [applyComposerDocument]);

  const applyRichComposerChange = useCallback((value: ComposerDocument) => {
    applyComposerDocument(value, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
  }, [applyComposerDocument]);

  const setComposerDraft = useCallback((next: SetStateAction<string>) => {
    const value = typeof next === 'function' ? next(draftRef.current) : next;
    applyComposerDraft(value, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
  }, [applyComposerDraft]);

  const isCompanionSubpage = companionEntry.readOnly
    || Boolean(companionEntry.threadRootSessionId || companionEntry.threadRootClientId);
  const incomingShareDestinations = useMemo(() => {
    const task = incomingShareDestination(deviceId, sessionId);
    if (isCompanionSubpage) return [task];
    const resource = incomingShareDestination(deviceId, sessionId, {
      collectionId: readRouteParam(params.resourceCollectionId) ?? '',
      kind: readRouteParam(params.resourceKind) ?? '',
      id: readRouteParam(params.resourceId) ?? '',
    });
    return resource === task ? [task] : [task, resource];
  }, [deviceId, sessionId, isCompanionSubpage, params.resourceCollectionId, params.resourceKind, params.resourceId]);

  const holdToTalkActiveRef = useRef(false);
  const resumeHomeMoveIfIdle = useIncomingShareComposer({
    destination: incomingShareDestinations,
    canonicalRedirect: canonicalShareRedirect,
    shareRouteHandoff,
    sessionTarget: {
      deviceId, sessionId, resumeHomeMove, draftSource: composerDraftSource, hasAttachmentInput,
      hasPendingAction: () => attachmentsRef.current.length > 0 || sendInFlightRef.current || sending
        || !!queueEditingRef.current || !!messageEditingRef.current
        || voiceStartPending || voicePermissionRequestInFlightRef.current || voiceStartupInFlightRef.current
        || (voiceRecordingActiveRef.current && voiceStateTransitionRef.current !== 'error')
        || voiceStopInFlightRef.current || isMobileVoiceBusyState(voiceStateTransitionRef.current)
        || failedVoiceRetry.hasRetainedAudio() || holdToTalkActiveRef.current,
    },
    ready: composerDraftHydrated && canUseComposer && companionEntry.ready
      && !queueEditing && !messageEditing && !queueEditingRef.current && !messageEditingRef.current,
    appendText: (text) =>
      setComposerDraft((current) => [current, text].filter(Boolean).join('\n\n')),
    attachmentCount: attachments.length,
    enqueueUploads, getPendingUploadCount, onError: setAttachmentError,
  });

  const lastAgentPrewarmRef = useRef<{ at: number; settings: string } | null>(null);
  const pendingSideChatTypingRef = useRef<string | null>(null);
  const prewarmAgentOnTyping = useStableCallback(() => {
    if (queueEditingRef.current) return;
    const session = remoteSessionStore.getSessions().find((item) => item.id === sessionId) ?? currentSession;
    if (session?.source === 'side-chat' && session.pendingLocalCreation) {
      pendingSideChatTypingRef.current = sessionId;
      return;
    }
    if (!session?.workingDir || remoteSessionStore.isSessionRunning(sessionId)) return;
    if (isPluginEngineSessionKind(session.agentKind) || session.pluginEngineSwitchIntent) return;
    const now = Date.now();
    const { createOpts } = buildQueuedTextMessage(session, '', new Date(now));
    const settings = JSON.stringify([
      createOpts.agentKind,
      createOpts.workingDir,
      createOpts.model,
      createOpts.providerId ?? null,
      createOpts.effort,
      createOpts.permissionMode,
      createOpts.fastMode ?? null,
    ]);
    const last = lastAgentPrewarmRef.current;
    if (last && last.settings === settings && now - last.at < MOBILE_AGENT_PREWARM_INTERVAL_MS) return;
    lastAgentPrewarmRef.current = { at: now, settings };
    void maker.prewarmSession(sessionId, createOpts).catch(() => undefined);
  });
  const applyTypedComposerChange = useCallback((value: ComposerDocument) => {
    applyRichComposerChange(value);
    prewarmAgentOnTyping();
  }, [applyRichComposerChange, prewarmAgentOnTyping]);
  const setTypedComposerDraft = useCallback((next: SetStateAction<string>) => {
    setComposerDraft(next);
    prewarmAgentOnTyping();
  }, [prewarmAgentOnTyping, setComposerDraft]);
  const dismissComposerKeyboard = useCallback(() => composerInputRef.current?.dismissKeyboard?.(), []);
  useFocusEffect(useCallback(() => dismissComposerKeyboard, [dismissComposerKeyboard]));
  const handleHoldToTalkActiveChange = useCallback((active: boolean) => {
    if (active) dismissComposerKeyboard();
    holdToTalkActiveRef.current = active;
    if (!active) resumeHomeMoveIfIdle();
  }, [dismissComposerKeyboard, resumeHomeMoveIfIdle]);
  const openVoiceOverlayRef = useRef<((options?: OpenTapOverlayOptions) => boolean) | null>(null);
  const voiceOverlayAvailableRef = useRef(false);
  const holdToTalkDraftSnapshotRef = useRef<{
    initialDraft: string;
    hasNewAttachments: () => boolean;
    initialReply: ReturnType<typeof getPendingCompanionReplyQuote>;
    initialDocument: ComposerDocument;
    initialSelection: { start: number; end: number };
    insertedRange?: { start: number; end: number; text: string };
  } | null>(null);
  const handleHoldToTalkStart = useCallback(() => {
    failedVoiceRetry.clear();
    clearVoiceSpeakerFiltered();
    setVoiceError(null);
    const initialDraft = draftRef.current;
    const initialDocument = composerDocumentRef.current;
    const initialSelection = composerInputRef.current?.getSelection(initialDraft)
      ?? { start: initialDraft.length, end: initialDraft.length };
    holdToTalkDraftSnapshotRef.current = {
      initialDraft,
      hasNewAttachments: watchForNewAttachments(() => attachmentsRef.current),
      initialReply: getPendingCompanionReplyQuote(companionReplyQuoteScope(deviceId, sessionId)),
      initialDocument,
      initialSelection: {
        start: Math.max(0, Math.min(initialDraft.length, initialSelection.start)),
        end: Math.max(0, Math.min(initialDraft.length, initialSelection.end)),
      },
    };
  }, [clearVoiceSpeakerFiltered, failedVoiceRetry, watchForNewAttachments, deviceId, sessionId]);
  const voiceSendBubble = useVoiceSendBubble({
    scope: `${deviceId}:${sessionId}`,
    buildItem: (input) => {
      const snapshot = holdToTalkDraftSnapshotRef.current;
      if (!snapshot || !canUseComposer || !currentSession
        || queueEditingRef.current || messageEditingRef.current) return null;
      if (input.initial && !input.confirmed && (
        draftRef.current !== snapshot.initialDraft
        || snapshot.hasNewAttachments()
        || snapshot.initialReply !== getPendingCompanionReplyQuote(companionReplyQuoteScope(deviceId, sessionId))
        || !composerDocumentsEqual(snapshot.initialDocument, composerDocumentRef.current)
      )) return null;
      return buildVoiceSendPreviewItem({
        ...input, sessionId, snapshot, attachments: attachmentsRef.current, attachmentPreviews, pendingUploads,
        replyQuote: snapshot.initialReply,
      });
    },
    onShown: (clientId) => {
      cancelRouteFocusJump();
      exitQuestionReading();
      requestMessageListFollowLatest({ mode: 'send', sendClientId: clientId });
    },
  });
  const sendVoiceBubble = voiceSendBubble.send;
  const handleHoldToTalkAction = useCallback<SessionVoiceActionHandler>((action, openForEdit, trace) => {
    trace?.mark('edit');
    const snapshot = holdToTalkDraftSnapshotRef.current;
    if (!snapshot) {
      trace?.mark('refocusSkipped');
      return;
    }
    const merged = resolveVoiceDraftAtFinish(
      snapshot,
      draftRef.current,
      action,
      snapshot.hasNewAttachments()
        || snapshot.initialReply !== getPendingCompanionReplyQuote(companionReplyQuoteScope(deviceId, sessionId))
        || !composerDocumentsEqual(snapshot.initialDocument, composerDocumentRef.current),
    );
    if (!merged.insertion) {
      if (merged.shouldSend) {
        sendVoiceBubble(action.text, async (clientId) => sendLatestRef.current?.({
          documentOverride: composerDocumentRef.current, clientId,
        }));
      } else if (action.type === 'edit') {
        const isCurrent = () => holdToTalkDraftSnapshotRef.current === snapshot
          && outboxSessionAliveRef.current === sessionId && navigation.isFocused();
        if (isCurrent()) openForEdit?.(isCurrent);
        requestAnimationFrame(() => {
          const input = isCurrent() ? composerInputRef.current : null;
          trace?.mark(input ? 'refocusRequested' : 'refocusSkipped');
          input?.focus({ showKeyboard: true });
        });
      }
      return;
    }
    const mergedDocument = replaceComposerTextRange(
      composerDocumentRef.current,
      merged.selection.start,
      merged.selection.end,
      [{ type: 'text', text: merged.replacement }],
    );
    const result = {
      ...snapshot,
      insertedRange: merged.insertion,
    };
    holdToTalkDraftSnapshotRef.current = result;
    applyTypedComposerChange(mergedDocument);
    voiceDictationMarks.mark(voiceDictationScope());
    if (merged.shouldSend) {
      sendVoiceBubble(action.text, async (clientId) => sendLatestRef.current?.({
        documentOverride: mergedDocument, clientId,
        ...(action.type === 'send' && action.lateRefinement ? { lateRefinement: action.lateRefinement } : {}),
      }));
      return;
    }
    if (action.type !== 'edit') return;
    const input = composerInputRef.current;
    const isCurrent = () => composerInputRef.current === input
      && holdToTalkDraftSnapshotRef.current === result
      && outboxSessionAliveRef.current === sessionId && navigation.isFocused();
    if (input && isCurrent()) openForEdit?.(isCurrent);
    requestAnimationFrame(() => {
      if (input && isCurrent()) {
        trace?.mark('refocusRequested');
        input.applyDocumentAndFocusSelection(composerDocumentRef.current, result.insertedRange.end, {
          showKeyboardIf: isCurrent,
          voiceKeyboardRound: trace?.round,
        });
      } else {
        trace?.mark('refocusSkipped');
      }
    });
  }, [applyTypedComposerChange, deviceId, navigation, sendVoiceBubble, sessionId, voiceDictationMarks, voiceDictationScope]);
  const renderItemsForHoldToTalkRef = useRef<Parameters<typeof buildMobileVoiceSessionRefinementContext>[1]>([]);
  const holdToTalkDriverDepsRef = useRef({
    auth,
    maker,
    openLink,
    applyTypedComposerChange,
    failedVoiceRetry,
    prewarmAgentOnTyping,
    showVoiceSpeakerFiltered,
  });
  holdToTalkDriverDepsRef.current = {
    auth,
    maker,
    openLink,
    applyTypedComposerChange,
    failedVoiceRetry,
    prewarmAgentOnTyping,
    showVoiceSpeakerFiltered,
  };
  const holdToTalkHybridDriver = useMemo<HoldToTalkHybridDriver | null>(() => {
    if (!deviceId) return null;
    return createMobileHybridHoldToTalkDriver({
      getDeviceId: () => deviceId,
      getAccessToken: () => holdToTalkDriverDepsRef.current.auth.getAccessToken(),
      refreshAccessToken: () => holdToTalkDriverDepsRef.current.auth.refreshAccessToken(),
      apiFetch: (path, options) => holdToTalkDriverDepsRef.current.auth.apiFetch(path, options),
      openLink: (targetDeviceId) => holdToTalkDriverDepsRef.current.openLink(targetDeviceId),
      fetchVoiceDictionary: () => holdToTalkDriverDepsRef.current.maker.getVoiceDictionary(),
      buildRefinementContext: () => {
        const snapshot = holdToTalkDraftSnapshotRef.current;
        const currentDraft = snapshot?.initialDraft ?? draftRef.current;
        const currentSelection = snapshot?.initialSelection
          ?? { start: currentDraft.length, end: currentDraft.length };
        return buildMobileVoiceSessionRefinementContext(
          currentDraft,
          renderItemsForHoldToTalkRef.current,
          currentSelection,
        );
      },
      onBeforeStart: () => {
        holdToTalkDriverDepsRef.current.prewarmAgentOnTyping();
        stopReplyForRecording.current?.();
      },
      onSpeakerFiltered: () => {
        holdToTalkDriverDepsRef.current.showVoiceSpeakerFiltered();
      },
      onRetainedFailedAudio: (audio) => {
        holdToTalkDriverDepsRef.current.failedVoiceRetry.retain(audio);
      },
      onBackgroundEditRefined: ({ refinedText }) => {
        const snapshot = holdToTalkDraftSnapshotRef.current;
        const inserted = snapshot?.insertedRange;
        if (!snapshot || !inserted) return;
        const currentDraft = draftRef.current;
        if (currentDraft.slice(inserted.start, inserted.end) !== inserted.text) return;
        const nextDocument = replaceComposerTextRange(
          composerDocumentRef.current,
          inserted.start,
          inserted.end,
          [{ type: 'text', text: refinedText }],
        );
        const nextEnd = inserted.start + refinedText.length;
        snapshot.insertedRange = { start: inserted.start, end: nextEnd, text: refinedText };
        const input = composerInputRef.current;
        if (Platform.OS === 'android') {
          input?.applyDocumentAndSetSelection(nextDocument, nextEnd, { continuingVoiceEdit: true });
        }
        holdToTalkDriverDepsRef.current.applyTypedComposerChange(nextDocument);
        if (Platform.OS === 'android') return;
        requestAnimationFrame(() => {
          if (input && composerInputRef.current === input) {
            input.applyDocumentAndSetSelection(composerDocumentRef.current, nextEnd);
          }
        });
      },
      onRefinementApplied: (input) => {
        voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion(input);
      },
    });
  }, [deviceId]);
  const holdToTalkHybridDriverRef = useRef(holdToTalkHybridDriver);
  holdToTalkHybridDriverRef.current = holdToTalkHybridDriver;
  useEffect(() => () => {
    holdToTalkHybridDriver?.cancel();
  }, [holdToTalkHybridDriver]);

  const writeVoiceDraft = useComposerVoiceDraftWriter(sessionId, (
    { voiceRun, ...update }: ComposerVoiceDraftUpdate & { voiceRun: ComposerVoiceDictationRun },
  ) => {
    applyRichComposerChange(reconcileComposerVoiceDraft(composerDocumentRef.current, update));
    voiceDictationMarks.noteVoiceDraft(voiceRun, update.draft);
  });

  useEffect(() => {
    const tracker = createMobileVoiceDictionaryLearningTracker({
      submit: (request) => maker.recordVoiceDictionaryLearning(request),
    });
    voiceDictionaryLearningTrackerRef.current = tracker;
    return () => {
      tracker.dispose();
      if (voiceDictionaryLearningTrackerRef.current === tracker) {
        voiceDictionaryLearningTrackerRef.current = null;
      }
    };
  }, [maker]);
  const extraDirBrowser = useMemo<SessionExtraDirBrowserState | null>(() => {
    if (!currentSession || currentSession.workspaceKind !== 'project') return null;
    return {
      entries: extraDirBrowseEntries,
      error: extraDirBrowseError,
      loading: extraDirBrowseLoading,
      open: extraDirBrowseOpen,
      parent: extraDirBrowseParent,
      path: extraDirBrowsePath,
    };
  }, [
    currentSession,
    extraDirBrowseEntries,
    extraDirBrowseError,
    extraDirBrowseLoading,
    extraDirBrowseOpen,
    extraDirBrowseParent,
    extraDirBrowsePath,
  ]);

  const resetForSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (resetForSessionIdRef.current === sessionId) return;
    resetForSessionIdRef.current = sessionId;
    setSessionSearchPendingOpen(false);
    setSettingsOpen(false);
    setQueueSelectedClientId(null);
    queueEditingRef.current = null;
    setQueueEditing(null);
    messageEditSeqRef.current += 1;
    messageEditingRef.current = null;
    setMessageEditing(null);
    messageEditLockGenerationRef.current += 1;
    messageEditSubmittingRef.current = false;
    setMessageEditSubmitting(false);
    setSettlingQueueItems(() => EMPTY_SETTLING_ITEMS);
    settlingAddedAtRef.current.clear();
    setSettlingBaseline({ ...EMPTY_SETTLING_BASELINE, sessionId });
    setLocallyRemovedQueueClientIds(new Set());
  }, [sessionId]);

  const queueEditSessionMetaRef = useRef<{
    sessionId: string;
    deviceId: string;
    status: RemoteSession['status'] | undefined;
  }>({
    sessionId,
    deviceId,
    status: currentSession?.status,
  });
  useEffect(() => {
    queueEditSessionMetaRef.current = {
      sessionId,
      deviceId,
      status: currentSession?.status,
    };
  }, [currentSession?.status, deviceId, sessionId]);

  useEffect(() => () => {
    const editing = queueEditingRef.current;
    if (editing) {
      const voiceDictationAtExit = voiceDictationMarks.has(`${sessionId}\u0000queue:${editing.clientId}`);
      queueEditingRef.current = null;
      const currentLockOwner = queueEditLockOwnerRef.current;
      const idleLockOwner = currentLockOwner?.clientId === editing.clientId
        ? currentLockOwner
        : null;
      const currentSaveOwner = queueEditSaveOwnerRef.current;
      const saveLockOwner = currentSaveOwner?.clientId === editing.clientId
        ? currentSaveOwner
        : null;
      const lockOwner = saveLockOwner ?? idleLockOwner;
      if (idleLockOwner) queueEditLockOwnerRef.current = null;
      if (saveLockOwner) queueEditSaveOwnerRef.current = null;
      const inFlightSave = queueEditSaveInFlightRef.current;
      const scopeExitSnapshot = queueEditScopeExitAttachmentsRef.current;
      if (scopeExitSnapshot?.clientId === editing.clientId) {
        queueEditScopeExitAttachmentsRef.current = null;
      }
      const attachmentsSnapshot = scopeExitSnapshot?.clientId === editing.clientId
        ? scopeExitSnapshot.attachments
        : [...attachmentsRef.current];
      const attachmentPreviewsSnapshot = scopeExitSnapshot?.clientId === editing.clientId
        ? scopeExitSnapshot.attachmentPreviews
        : (attachmentPreviewsRef?.current ?? {});
      const mediaAssetAttachmentsSnapshot = scopeExitSnapshot?.clientId === editing.clientId
        ? scopeExitSnapshot.mediaAssetAttachments
        : (mediaAssetAttachmentsRef?.current ?? {});
      const annotationsSnapshot = scopeExitSnapshot?.clientId === editing.clientId
        ? scopeExitSnapshot.annotations
        : undefined;
      const discardQueueEditTransientAttachmentResources =
        discardQueueEditTransientAttachmentResourcesRef.current;
      const finalize = () => {
        discardComposerAnnotationSnapshot(annotationsSnapshot);
        discardQueueEditTransientAttachmentResources?.(editing, attachmentsSnapshot);
      };
      const leavingSessionMeta = queueEditSessionMetaRef?.current;
      const sessionStatus = leavingSessionMeta?.sessionId === sessionId
        ? leavingSessionMeta.status
        : undefined;
      const sessionRemoved = sessionRemovedKeyRef?.current === sessionId
        || sessionStatus === 'archived'
        || sessionStatus === 'deleted';
      const leaveDeviceId = leavingSessionMeta?.sessionId === sessionId
        ? (leavingSessionMeta.deviceId || deviceId)
        : deviceId;
      const activeDraftSource = activeComposerDraftSourceRef?.current;
      const suspended = Boolean(
        !inFlightSave
        && !sendInFlightRef.current
        && !sessionRemoved
        && editing.draftTarget?.suspend({
          deviceId: leaveDeviceId,
          document: activeDraftSource ? activeDraftSource.getSnapshot().document : composerDocumentRef.current,
          attachments: attachmentsSnapshot,
          attachmentPreviews: attachmentPreviewsSnapshot,
          mediaAssetAttachments: mediaAssetAttachmentsSnapshot,
          annotations: annotationsSnapshot,
          messageFileIds: editing.messageFileIds,
          removedMessageFiles: editing.removedMessageFiles,
          textState: editing.textState,
          lockOwner,
          voiceDictation: voiceDictationAtExit,
          projection: remoteSessionStore.getInputProjection(sessionId),
          discardTransientAttachments: (suspendedEditing, suspendedAttachments) => {
            discardQueueEditTransientAttachmentResources?.(
              suspendedEditing as QueueEditingState,
              suspendedAttachments,
            );
          },
        }),
      );
      if (suspended) {
        editing.stopTrackingMessageFiles();
      } else {
        if (lockOwner) void releaseQueueEditLockAfter(lockOwner, inFlightSave).catch(() => undefined);
        if (inFlightSave) void inFlightSave.then(finalize, finalize);
        else finalize();
      }
      attachmentsRef.current = [];
      setAttachments([]);
    }
  }, [sessionId]);

  useEffect(() => {
    if (canUseRemoteSessionControls) return;
    setModelSheetOpen(false);
    setPermissionSheetOpen(false);
  }, [canUseRemoteSessionControls]);

  useEffect(() => {
    if (!canConfigureSessionModel) setModelSheetOpen(false);
  }, [canConfigureSessionModel]);

  useEffect(() => {
    if (!sessionManagedByHost) return;
    setSettingsOpen(false);
    if (contextSheetView !== 'main' && !(contextSheetView === 'collab' && collab.isLead)) {
      setContextSheetView('main');
      setContextSheetOpen(false);
    }
  }, [collab.isLead, contextSheetView, sessionManagedByHost]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') void flushComposerDraftWrites();
    });
    return () => {
      subscription.remove();
      void flushComposerDraftWrites();
    };
  }, []);

  useEffect(() => {
    extraDirBrowseSeqRef.current += 1;
    setExtraDirBrowseOpen(false);
    setExtraDirBrowsePath('');
    setExtraDirBrowseParent(null);
    setExtraDirBrowseEntries([]);
    setExtraDirBrowseLoading(false);
    setExtraDirBrowseError(null);
  }, [sessionId]);

  useEffect(() => {
    if (sessionOperationLayout.messageHistoryMode !== 'collapsed') {
      setPendingHistoryExpanded(false);
    }
  }, [sessionId, sessionOperationLayout.messageHistoryMode]);


  useEffect(() => {
    const key = activeComposerDraftScopeKey;
    if (appliedRouteDraftRef.current === key) return;
    appliedRouteDraftRef.current = key;
    const draftOwner = getMobileAuthOwner();
    const routeOpenedAt = Date.now();
    setComposerDraftHydrated(false);
    let cancelled = false;
    let finished = false;
    const immediateScope = readImmediateComposerDraftScope(sessionId, routeDraft);
    const immediateQuotes = immediateScope.quotes;
    const immediateDocument = immediateScope.document;
    const immediateOrdered = immediateScope.ordered;
    applyComposerDocument(immediateDocument, { persist: false });
    const immediateDocumentSnapshot = immediateDocument;
    if (immediateQuotes.length > 0) clearQuotes(sessionId);
    const quoteHydration = immediateQuotes.length > 0
      ? Promise.resolve()
      : hydrateQuotes(sessionId);

    void reconcileMobileOutboxDrafts(sessionId, deviceId, t('session.screen.operationFailed')).then((recoveredSendAt) => Promise.all([
      quoteHydration,
      readComposerDocumentDraft(sessionId),
      readComposerDraft(sessionId),
      recoveredSendAt,
    ])).then(async ([, storedDocument, storedDraft, recoveredSendAt]) => {
      if (cancelled || appliedRouteDraftRef.current !== key || !isMobileAuthOwnerCurrent(draftOwner)) return;
      const useRouteDraft = !!routeDraft && (storedDocument ? storedDocument.nodes.length === 0 : !storedDraft);
      if (deviceId && (recoveredSendAt !== undefined
        || useRouteDraft
        || (storedDocument && composerDraftEditedAt(storedDocument) !== undefined)
        || composerDraftEditedAt(composerDocumentRef.current) !== undefined)) {
        await readSyncedComposerDraft(deviceId, sessionId);
        if (cancelled || appliedRouteDraftRef.current !== key || !isMobileAuthOwnerCurrent(draftOwner)) return;
      }
      finished = true;
      const hydratedQuotes = [...getQuotes(sessionId)];
      const fallbackText = (useRouteDraft ? routeDraft : storedDraft) || routeDraft || '';
      const ordered = resolveOrderedQuoteDraft(sessionId, fallbackText, hydratedQuotes);
      let nextDocument: ComposerDocument;
      let draftEditedAt = useRouteDraft ? routeOpenedAt : storedDocument ? composerDraftEditedAt(storedDocument) : undefined;
      let hydratedQuotesIncluded = false;
      if (storedDocument && !useRouteDraft) {
        nextDocument = storedDocument;
        for (const quote of immediateQuotes) {
          nextDocument = appendComposerNode(nextDocument, { type: 'quote', quote });
        }
      } else if (immediateQuotes.length > 0) {
        nextDocument = migrateLegacyComposerDraft(
          fallbackText,
          immediateQuotes,
          immediateOrdered?.encodedBody,
        );
      } else {
        nextDocument = migrateLegacyComposerDraft(fallbackText, hydratedQuotes, ordered?.encodedBody);
        hydratedQuotesIncluded = true;
      }
      if (!hydratedQuotesIncluded) {
        for (const quote of hydratedQuotes) {
          nextDocument = appendComposerNode(nextDocument, { type: 'quote', quote });
        }
      }
      const visibleDocument = composerDocumentRef.current;
      const visibleEditedAt = composerDraftEditedAt(visibleDocument);
      if (visibleDocument !== immediateDocumentSnapshot
        && (visibleEditedAt !== undefined || !composerDocumentsEqual(visibleDocument, immediateDocumentSnapshot))) {
        nextDocument = visibleDocument;
        draftEditedAt = visibleEditedAt;
        for (const quote of hydratedQuotes) {
          nextDocument = appendComposerNode(nextDocument, { type: 'quote', quote });
        }
      }
      clearQuotes(sessionId);
      if (deviceId && (recoveredSendAt !== undefined || draftEditedAt !== undefined)) {
        preserveRecoveredLocalDraft(deviceId, sessionId, composerDocumentProjectedText(nextDocument), recoveredSendAt, draftEditedAt);
      }
      applyComposerDocument(nextDocument, { preserveEditedAt: true });
      setComposerDraftHydrated(true);
    }).catch((error) => {
      if (cancelled || appliedRouteDraftRef.current !== key) return;
      finished = true;
      const message = error instanceof Error ? error.message : String(error);
      const pendingHandoff = message.includes('COMPOSER_DRAFT_INVALID')
        || message.includes('COMPOSER_DRAFT_RECOVERY_READ_FAILED')
        || message.includes('OUTBOX_STALE_WRITE')
        || message.includes('OUTBOX_OWNER_CHANGED');
      if (!pendingHandoff) {
        setComposerDraftHydrated(true);
        return;
      }
      setError(formatRemoteError(error));
    });
    return () => {
      cancelled = true;
      if (!finished && appliedRouteDraftRef.current === key) appliedRouteDraftRef.current = null;
      void flushComposerDraftWrites(sessionId);
    };
  }, [activeComposerDraftScopeKey, applyComposerDocument, deviceId, routeDraft, sessionId, t]);

  const appliedDraftRequestRef = useRef<{ scopeKey: string; requestKey: string | null } | null>(null);
  useEffect(() => {
    const previous = appliedDraftRequestRef.current;
    appliedDraftRequestRef.current = {
      scopeKey: activeComposerDraftScopeKey,
      requestKey: routeFocusComposerRequestKey,
    };
    if (!routeDraft || !routeFocusComposerRequestKey) return;
    if (!previous || previous.scopeKey !== activeComposerDraftScopeKey) return;
    if (previous.requestKey === routeFocusComposerRequestKey) return;
    if (queueEditingRef.current || messageEditingRef.current) return;
    const document = readComposerDocumentDraftSync(sessionId);
    if (!document) return;
    applyComposerDocument(document, { preserveEditedAt: true });
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(document, { focus: false });
  }, [activeComposerDraftScopeKey, applyComposerDocument, routeDraft, routeFocusComposerRequestKey, sessionId]);

  useEffect(() => {
    if (!composerDraftHydrated || quotes.length === 0) return;
    let next = composerDocumentRef.current;
    for (const quote of quotes) next = appendComposerNode(next, { type: 'quote', quote });
    clearQuotes(sessionId);
    applyComposerDocument(next, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(next, { focus: false });
  }, [applyComposerDocument, composerDraftHydrated, quotes, sessionId]);

  const capabilitiesRefreshNonce = useSessionCapabilitiesRefreshNonce({
    deviceId,
    secondaryDeviceId: modelCapabilitiesDeviceId !== deviceId ? modelCapabilitiesDeviceId : null,
    connectionEpoch,
    devicePresenceEpoch: deviceId ? (getDevicePresenceEpoch?.(deviceId) ?? 0) : 0,
    online: status === 'online',
    targetAvailable: getPresenceAvailability(deviceId) !== false,
    pickerOpen: modelCatalogOpen,
    hasCapabilities: hostCapabilities !== null,
    capabilitiesLoading,
    onAgentsChanged,
  });

  useEffect(() => {
    if (!currentAgentKind || !deviceId) {
      capabilitiesLoadSeqRef.current += 1;
      setHostCapabilitiesState({ capabilities: null, agentKind: null });
      setCapabilitiesLoading(false);
      setCapabilitiesError(null);
      return;
    }
    const seq = ++capabilitiesLoadSeqRef.current;
    let cancelled = false;
    const probeAgents = resolveHostCapabilityProbeAgents(currentAgentKind, pluginEngineTask);
    let attemptGeneration = getAgentCapabilitiesGeneration(deviceId);
    const unsubscribes = probeAgents.map((agentKind) => subscribeAgentCapabilities(deviceId, agentKind, (next) => {
      if (cancelled) return;
      if (next) {
        setHostCapabilitiesState((current) => {
          if (
            current.capabilities
            && current.agentKind === currentAgentKind
            && agentKind !== currentAgentKind
          ) {
            return current;
          }
          return { capabilities: next, agentKind };
        });
        setCapabilitiesLoading(false);
        setCapabilitiesError(null);
        return;
      }
      const fallback = getCachedHostCapabilitiesForDevice(deviceId, currentAgentKind, pluginEngineTask);
      setHostCapabilitiesState(
        fallback
          ? { capabilities: fallback.capabilities, agentKind: fallback.agentKind }
          : { capabilities: null, agentKind: null },
      );
      setCapabilitiesLoading(false);
      setCapabilitiesError(null);
    }));
    const cachedMatch = getCachedHostCapabilitiesForDevice(deviceId, currentAgentKind, pluginEngineTask);
    if (cachedMatch) {
      setHostCapabilitiesState({
        capabilities: cachedMatch.capabilities,
        agentKind: cachedMatch.agentKind,
      });
      setCapabilitiesLoading(false);
      if (capabilitiesRefreshNonce === 0 && cachedMatch.fresh) {
        setCapabilitiesError(null);
        return () => {
          cancelled = true;
          for (const unsubscribe of unsubscribes) unsubscribe();
        };
      }
    } else {
      setHostCapabilitiesState({ capabilities: null, agentKind: null });
      setCapabilitiesLoading(true);
    }
    setCapabilitiesError(null);
    void loadHostCapabilitiesWithFallback({
      preferredAgentKind: currentAgentKind,
      pluginEngineTask,
      fetchCapabilities: (agentKind) => {
        let unwrappedError: unknown;
        return withTransientRemoteRetry(async () => {
          unwrappedError = undefined;
          await openLink(deviceId);
          attemptGeneration = getAgentCapabilitiesGeneration(deviceId);
          try {
            return await maker.getCapabilities(agentKind);
          } catch (error) {
            if (isAgentCapabilitiesSupersededError(error) && capabilitiesLoadSeqRef.current === seq) {
              unwrappedError = error;
              throw new Error('LINK_NOT_OPEN');
            }
            throw error;
          }
        }, { shouldRetry: () => !cancelled && capabilitiesLoadSeqRef.current === seq })
          .catch((error) => {
            throw unwrappedError ?? error;
          });
      },
      normalize: normalizeMobileAgentCapabilities,
      isCancelled: () => cancelled || capabilitiesLoadSeqRef.current !== seq,
      shouldStopOnError: isTransientRemoteError,
    })
      .then((outcome) => {
        if (capabilitiesLoadSeqRef.current !== seq) return;
        if (outcome.result) {
          commitAgentCapabilities(
            deviceId,
            outcome.result.agentKind,
            attemptGeneration,
            outcome.result.capabilities,
            outcome.result.raw,
          );
          return;
        }
        if (!isAgentCapabilitiesGenerationCurrent(deviceId, attemptGeneration)) return;
        if (!cachedMatch) setHostCapabilitiesState({ capabilities: null, agentKind: null });
        if (outcome.lastError) {
          setCapabilitiesError(formatRemoteError(outcome.lastError));
        } else if (outcome.unsupported) {
          setCapabilitiesError(t('session.common.capabilitiesUnsupported'));
        }
      })
      .finally(() => {
        if (capabilitiesLoadSeqRef.current === seq) setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [capabilitiesRefreshNonce, currentAgentKind, deviceId, maker, openLink, pluginEngineTask]);

  useEffect(() => {
    if (
      !deviceId
      || !currentSession
      || !hostCapabilities
      || agentSwitchIntent === null
      || supportsMobileSessionAgentSwitch(currentSession, capabilities)
    ) return;
    remoteSessionStore.applySessionPatch(deviceId, sessionId, { agentSwitchIntent: null });
  }, [agentSwitchIntent, capabilities, currentSession, deviceId, hostCapabilities, sessionId]);

  useEffect(() => {
    if (!deviceId || !sessionAgentSwitchSupported) {
      alternateCapabilitiesLoadSeqRef.current += 1;
      setAlternateCapabilities(null);
      setAlternateCapabilitiesAgentKind(null);
      setAlternateCapabilitiesLoading(false);
      setAlternateCapabilitiesError(null);
      return;
    }
    const targetAgentKind = modelSheetOpen && modelSheetAgentKind !== sessionAgentKind
      ? modelSheetAgentKind
      : agentSwitchIntent?.targetAgentKind !== sessionAgentKind
        ? (agentSwitchIntent?.targetAgentKind ?? null)
          : null;
    if (!targetAgentKind) {
      alternateCapabilitiesLoadSeqRef.current += 1;
      setAlternateCapabilities(null);
      setAlternateCapabilitiesAgentKind(null);
      setAlternateCapabilitiesLoading(false);
      setAlternateCapabilitiesError(null);
      return;
    }
    const seq = ++alternateCapabilitiesLoadSeqRef.current;
    let cancelled = false;
    setAlternateCapabilitiesAgentKind(targetAgentKind);
    const cacheKey = buildAgentCapabilitiesCacheKey(modelCapabilitiesDeviceId, targetAgentKind);
    const unsubscribe = subscribeAgentCapabilities(modelCapabilitiesDeviceId, targetAgentKind, (next) => {
      if (cancelled) return;
      setAlternateCapabilitiesAgentKind(targetAgentKind);
      setAlternateCapabilities(next);
      setAlternateCapabilitiesLoading(false);
      setAlternateCapabilitiesError(null);
    });
    const cached = getCachedAgentCapabilities(cacheKey);
    if (cached) {
      setAlternateCapabilities(cached);
      setAlternateCapabilitiesLoading(false);
      if (capabilitiesRefreshNonce === 0 && isAgentCapabilitiesFresh(cacheKey)) {
        setAlternateCapabilitiesError(null);
        return () => {
          cancelled = true;
          unsubscribe();
        };
      }
    } else {
      setAlternateCapabilities(null);
      setAlternateCapabilitiesLoading(true);
    }
    setAlternateCapabilitiesError(null);
    let attemptGeneration = getAgentCapabilitiesGeneration(modelCapabilitiesDeviceId);
    let unwrappedError: unknown;
    void withTransientRemoteRetry(async () => {
      unwrappedError = undefined;
      await openLink(modelCapabilitiesDeviceId);
      attemptGeneration = getAgentCapabilitiesGeneration(modelCapabilitiesDeviceId);
      try {
        return await loadComposerAgentCapabilities(targetAgentKind);
      } catch (error) {
        if (isAgentCapabilitiesSupersededError(error) && alternateCapabilitiesLoadSeqRef.current === seq) {
          unwrappedError = error;
          throw new Error('LINK_NOT_OPEN');
        }
        throw error;
      }
    }, { shouldRetry: () => alternateCapabilitiesLoadSeqRef.current === seq })
      .catch((error) => {
        throw unwrappedError ?? error;
      })
      .then((result) => {
        if (alternateCapabilitiesLoadSeqRef.current !== seq) return;
        const normalized = normalizeMobileAgentCapabilities(result);
        if (normalized) {
          commitAgentCapabilities(modelCapabilitiesDeviceId, targetAgentKind, attemptGeneration, normalized, result);
        } else {
          if (!isAgentCapabilitiesGenerationCurrent(modelCapabilitiesDeviceId, attemptGeneration)) return;
          if (!cached) setAlternateCapabilities(null);
          setAlternateCapabilitiesError(t('session.common.capabilitiesUnsupported'));
        }
      })
      .catch((err) => {
        if (alternateCapabilitiesLoadSeqRef.current !== seq) return;
        if (!isAgentCapabilitiesGenerationCurrent(modelCapabilitiesDeviceId, attemptGeneration)) return;
        if (!cached) setAlternateCapabilities(null);
        setAlternateCapabilitiesError(formatRemoteError(err));
      })
      .finally(() => {
        if (alternateCapabilitiesLoadSeqRef.current === seq) setAlternateCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [
    agentSwitchIntent?.targetAgentKind,
    capabilitiesRefreshNonce,
    deviceId,
    maker,
    modelSheetAgentKind,
    modelSheetOpen,
    openLink,
    sessionAgentKind,
    sessionAgentSwitchSupported,
    modelCapabilitiesDeviceId,
    loadComposerAgentCapabilities,
  ]);

  useEffect(() => {
    if (creationBlocksReads || !deviceId || !sessionAgentSwitchSupported) {
      agentSwitchIntentLoadSeqRef.current += 1;
      return;
    }
    const seq = ++agentSwitchIntentLoadSeqRef.current;
    const owner = getMobileAuthOwner();
    const intentFields = ['agentSwitchIntent', 'pluginEngineSwitchIntent'];
    const intentFence = sessionMetaWriteGuard.captureSnapshot(sessionId, intentFields);
    const projectionFields = ['model', 'modelGroupBinding'];
    let cancelled = false;
    let retryImmediately = true;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !cancelled && agentSwitchIntentLoadSeqRef.current === seq
      && isMobileAuthOwnerCurrent(owner) && !intentFence.staleFields().length;
    const projectionPending = () =>
      sessionPendingWrites.pendingFields(sessionId).some(key => projectionFields.includes(key));
    const waitForQuiet = () => {
      const quietSince = sessionMetaWriteGuard.captureSnapshot(sessionId, projectionFields);
      recheck = setTimeout(() => {
        if (!isCurrent()) return;
        if (quietSince.staleFields().length || projectionPending()) waitForQuiet();
        else startRecovery();
      }, 250);
    };
    const recoverIntent = async () => {
      while (isCurrent()) {
        const projection = sessionMetaWriteGuard.captureSnapshot(sessionId, projectionFields);
        const result = await withTransientRemoteRetry(async () => {
          await openLink(deviceId);
          if (!isCurrent()) return;
          return maker.getSessionAgentSwitchIntent(sessionId);
        });
        if (!isCurrent()) return;
        if (sessionPendingWrites.pendingFields(sessionId).some(key => intentFields.includes(key))) return;
        const writing = projectionPending();
        if (projection.staleFields().length || writing) {
          if (retryImmediately && !writing) {
            retryImmediately = false;
            continue;
          }
          waitForQuiet();
          return;
        }
        remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionAgentSwitchIntentPatch(result));
        return;
      }
    };
    const startRecovery = () => {
      void recoverIntent().catch((err) => {
        console.debug('[agent-switch] getSessionAgentSwitchIntent 读回失败,保留现有镜像', err);
        mobileDebugLog('debug', 'recovery', 'agent switch intent read failed; retaining snapshot', err);
      });
    };
    startRecovery();
    return () => {
      cancelled = true;
      if (recheck !== undefined) clearTimeout(recheck);
    };
  }, [connectionEpoch, creationBlocksReads, deviceId, maker, openLink, sessionAgentSwitchSupported, sessionId]);

  const syncSession = async (syncRun: RemoteSyncRun) => {
    const snapshotStartedAt = Date.now();
    const options = { replaceMessages: syncRun.replaceMessages };
    if (!deviceId || !sessionId || syncRun.isStale()) return;
    if (options.replaceMessages) exitQuestionReading();
    if (!remoteHistoryAvailable) { setLoading(false); return; }
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    const messageAuthorityCurrent = () =>
      remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority);
    if (!messageAuthorityCurrent()) return;
    if (shouldBlockSessionSync(sessionId, deviceId)) {
      if (!syncRun.isStale()) setLoading(false);
      return;
    }
    const readAckEpochAtStart = readAckEpochRef.current;
    const reloadRevisionAtStart = messageReloadRevisionRef.current;
    const reportSyncPhase = (phase: string, extra: { readMs?: number; commitMs?: number; outcome?: string } = {}) => {
      if (syncRun.isStale() || !messageAuthorityCurrent()) return;
      mobileDebugLog('debug', 'recovery', 'detail sync phase', {
        startedAt: snapshotStartedAt, connection: readAckEpochAtStart, phase, reasons: syncRun.reasons,
        totalMs: Math.max(0, Date.now() - snapshotStartedAt), ...extra,
      });
    };
    const subscriptionIdentityAtStart = JSON.stringify([
      deviceId,
      sessionId,
      readAckEpochAtStart,
    ]);
    const subscriptionRetryIsStale = () =>
        syncRun.isStale()
      || sessionSubscriptionIdentityRef.current !== subscriptionIdentityAtStart;
    const syncReopenCoordinator = createRemoteSyncReopenCoordinator(async () => {
      await reopenLink(deviceId);
    });
    const readAckGateGenAtStart = readAckGateGenRef.current;
    const fetchSessionMetadata = () => {
      const modelReadFence = sessionMetaWriteGuard.captureSnapshot(sessionId, SESSION_MODEL_SELECTION_FIELDS);
      const controlReadFence = sessionMetaWriteGuard.captureSnapshot(sessionId, SESSION_CONTROL_FIELDS);
      const titleReadFence = sessionMetaWriteGuard.captureSnapshot(sessionId, ['title']);
      return runConnectionScopedSessionMetadataRead(
        async () => {
          try {
            const meta = await maker.getSession(sessionId);
            if (!subscriptionRetryIsStale() && messageAuthorityCurrent() && isRestoringSession(deviceId, sessionId) && (!meta || meta.status === 'deleted')) {
              returnFromMissingSession();
              throw new Error('Restored task removed');
            }
            return meta;
          } catch (error) {
            if (!subscriptionRetryIsStale() && messageAuthorityCurrent() && isExplicitRemoteNotFoundError(error)) returnFromMissingSession();
            throw error;
          }
        },
        () =>
              !subscriptionRetryIsStale()
          && messageAuthorityCurrent()
          && readAckGateGenRef.current === readAckGateGenAtStart,
        (sessionMeta) => {
          const resourceKind = readRouteParam(params.resourceKind);
          if (resourceKind) {
            const origin = remoteSessionStore.getSessionDeviceId(sessionId);
            if (!sessionMeta || sessionMeta.id !== sessionId
              || (resourceKind === 'bot' && sessionMeta.source !== 'bot')) {
              throw new Error(t('devices.resources.noConversation'));
            }
            if (origin && origin !== deviceId) {
              const rebound = resourceKind === 'bot' && sessionMeta.source === 'bot'
                && remoteSessionStore.rebindCompanionSessionDevice?.(deviceId, deviceName, sessionMeta) === true;
              if (!rebound) throw new Error(t('devices.resources.noConversation'));
              confirmRestoredSession(deviceId, sessionId);
              setSessionMetadataSyncedKey(`${sessionId}:${readAckEpochAtStart}`);
              return;
            }
          }
          confirmRestoredSession(deviceId, sessionId);
          const staleFields = [...modelReadFence.staleFields(), ...controlReadFence.staleFields(), ...titleReadFence.staleFields()];
          remoteSessionStore.upsertDeviceSession(
            deviceId,
            deviceName,
            sessionMeta,
            staleFields.length > 0 ? { preserveFields: staleFields } : undefined,
          );
          setSessionMetadataSyncedKey(`${sessionId}:${readAckEpochAtStart}`);
        },
      );
    };
    const storedMessagesAtStart = remoteSessionStore.getMessages(sessionId);
    const storedSessionAtStart = remoteSessionStore.getSessions().find((item) => item.id === sessionId) ?? null;
    const isReopen = !options.replaceMessages
      && (historyView.view.getSnapshot().ready || storedMessagesAtStart.length > 0)
      && storedSessionAtStart !== null;
    let earlyPage: ReturnType<typeof historyView.view.refreshLatest> | undefined;
    const prepareLinkAndSubscription = async () => {
      const refreshStalePage = (newest?: number) => {
        if (earlyPage || subscriptionRetryIsStale() || !messageAuthorityCurrent()) return;
        if (newest !== undefined && (!Number.isFinite(newest) || newest <= 0)) return;
        const snapshot = historyView.view.getSnapshot();
        if (snapshot.ready && snapshot.stale && !snapshot.loading && !snapshot.error && historyView.view.isActive()
          && (newest === undefined || newest > historyViewEndMs(snapshot))) {
          finishTaskSync?.sending();
          earlyPage = historyView.view.refreshLatest();
          void earlyPage.catch(() => undefined);
        }
      };
      const openingAt = Date.now();
      let offLoading: (() => void) | undefined;
      const onSessionReady = () => {
        if (!historyView.view.getSnapshot().loading) { refreshStalePage(); return; }
        offLoading ??= historyView.view.subscribe(() => {
          if (historyView.view.getSnapshot().loading) return;
          offLoading?.();
          offLoading = undefined;
          refreshStalePage();
        });
      };
      const off = isReopen ? watchHistorySession?.(deviceId, sessionId, onSessionReady) : undefined;
      try {
        await retryRemoteSyncRead(syncRun, () => openLink(deviceId));
      } finally { off?.(); offLoading?.(); }
      const slowOpen = Date.now() - openingAt >= 2000;
      if (subscriptionRetryIsStale()) return;
      sessionOpenFor(deviceId, sessionId)?.linkOpened();
      let subscriptionAttemptVersion = syncReopenCoordinator.captureVersion();
      const sessionsReady = sessionsSubscriptionCoordinatorRef.current!.start({
        identity: subscriptionIdentityAtStart,
        isStale: subscriptionRetryIsStale,
        reopenLink: () => syncReopenCoordinator.reopenAfter(subscriptionAttemptVersion),
        subscribe: () => {
          subscriptionAttemptVersion = syncReopenCoordinator.captureVersion();
          return subscribe(`session:${sessionId}`, deviceId, ['sessions']);
        },
      });
      const needsAck = (getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null) === null;
      const subscribed = () => (getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null) !== null;
      if (isReopen && needsAck) refreshStalePage(storedSessionAtStart?.activeTurnStartedAt ?? 0);
      await waitForCachedSubscription(syncRun, isReopen && needsAck, sessionsReady, subscribed,
        () => refreshStalePage(slowOpen ? undefined : Date.parse(storedSessionAtStart?.userSendAt ?? '')));
    };
    const retryRead = <T,>(read: () => Promise<T>): Promise<T> => {
      let failedAtVersion: number | null = null;
      return retryRemoteSyncRead(syncRun, async () => {
        if (failedAtVersion !== null) {
          await syncReopenCoordinator.reopenAfter(failedAtVersion);
        }
        if (syncRun.isStale()) throw new Error('Remote sync superseded');
        const attemptVersion = syncReopenCoordinator.captureVersion();
        return read().catch((err) => {
          failedAtVersion = attemptVersion;
          throw err;
        });
      });
    };
    const snapshotScope: {
      deviceId: string;
      sessionId: string;
      connectionEpoch: number;
      subscriptionIdentity?: number | null;
      signal: AbortSignal;
    } = {
      deviceId,
      sessionId,
      connectionEpoch: readAckEpochAtStart,
      signal: syncRun.signal,
    };
    const fetchActiveSessionSnapshot = async () => {
      const activityEpochAtFetchStart = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      const activeSessions = await maker.listActiveSessions().catch((error) => {
        if (isTransientRemoteError(error)) throw error;
        return null;
      });
      return { activeSessions, activityEpochAtFetchStart };
    };
    const fetchProjection = async () => {
      const authorityEpochAtStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await runSessionProjectionSnapshotSingleFlight(
        snapshotScope,
        authorityEpochAtStart,
        () => maker.input.getProjection(sessionId),
      );
      return { projection, authorityEpochAtStart };
    };
    if (syncRun.isStale()) return;
    const finishTaskSync = beginTaskSync?.(deviceId, sessionId);
    const operationErrorAtSyncStart = operationErrorRef.current;
    setLoading(true);
    try {
      await prepareLinkAndSubscription();
      sessionOpenFor(deviceId, sessionId)?.linkReady();
      reportSyncPhase('link-ready');
      if (syncRun.isStale() || !messageAuthorityCurrent()) return;
      const ownerAtReadStart = getMobileAuthOwner();
      const ackAtReadStart = getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null;
      snapshotScope.subscriptionIdentity = ackAtReadStart;
      const contentKeyAtStart = ackAtReadStart === null ? null
        : JSON.stringify([deviceId, sessionId, readAckEpochAtStart, ackAtReadStart]);
      const isCurrent = () => !syncRun.isStale() && messageAuthorityCurrent();
      const pushRefresh = notificationResponse !== null
        && syncedNotificationResponseRef.current !== notificationResponse;
      const forceHistoryRefresh = options.replaceMessages
        || pushRefresh
        || syncRun.reasons.includes('manual')
        || syncRun.reasons.includes('rewind-commit');
      const historyFreshness = forceHistoryRefresh
        ? true
        : buildRemoteHistoryFreshnessKey({
          ownerAccountKey: ownerAtReadStart.accountKey,
          ownerGeneration: ownerAtReadStart.generation,
          ownerSwitching: ownerAtReadStart.switching === true,
          deviceId,
          sessionId,
          connectionEpoch: readAckEpochAtStart,
          subscriptionIdentity: ackAtReadStart,
        });
      let usedHistoryView = false;
      const replacement = options.replaceMessages ? remoteSessionStore.trackMessageReplacement(deviceId, sessionId) : null;
      if (!earlyPage || ackAtReadStart !== null) finishTaskSync?.sending();
      const messageRead = syncSessionMessageWindow({
        historyConfirmation: {
          key: subscriptionIdentityAtStart,
          detailGeneration: messageAuthority.generation,
          generation: readAckGateGenAtStart,
          generationRef: readAckGateGenRef,
          source: () => usedHistoryView ? 'outline' : 'raw',
          commit: (receipt) => {
            setMessageHistoryRead(receipt);
            finishTaskSync?.();
          },
        },
        readMetadata: () => retryRead(fetchSessionMetadata),
        isReopen,
        storedSession: storedSessionAtStart,
        eager: !isReopen || pushRefresh || ackAtReadStart !== null || historyView.view.getSnapshot().ready
          || !remoteSessionStore.isSessionMessageWindowSynced(sessionId, storedSessionAtStart),
        isWindowSynced: (sessionMeta) => remoteSessionStore.isSessionMessageWindowSynced(sessionId, sessionMeta),
        readLatest: async () => {
          if (options.replaceMessages && historyView.view.getSnapshot().ready) historyView.view.reset();
          const reuseEarly = earlyPage && ackAtReadStart === null && !forceHistoryRefresh;
          let latestCommit = reuseEarly ? await earlyPage : await historyView.view.refreshLatest(historyFreshness);
          const earlyError = reuseEarly && !latestCommit ? historyView.view.getSnapshot().error : undefined;
          const peerReset = (earlyError as { code?: string } | null)?.code === 'PEER_RESET'
            || /^\[?PEER_RESET\b/.test(String(earlyError instanceof Error ? earlyError.message : earlyError));
          if (earlyError && isCurrent() && (peerReset || isTransientRemoteError(earlyError))) {
            finishTaskSync?.sending();
            latestCommit = await historyView.view.refreshLatest(historyFreshness);
          }
          const viewState = historyView.view.getSnapshot();
          if (latestCommit && latestCommit === viewState.readReceipt && viewState.ready && !viewState.stale && !viewState.error) {
            usedHistoryView = true;
            return { messages: [], limit: 20, reducedByPayloadTooLarge: false };
          }
          if (viewState.error && !isHistoryViewUnavailable(viewState.error)) throw viewState.error;
          const readPage = () => retryRead(() => listMessagesWithPayloadRetry(
            (limit) => {
              replacement?.begin();
              return runSessionMessagesSnapshotSingleFlight(
                snapshotScope,
                limit,
                { kind: 'detail', generation: messageAuthority.generation },
                () => maker.listMessages(sessionId, { limit }),
              );
            },
            isReopen ? REOPEN_MESSAGE_WINDOW_LIMITS : undefined,
          ));
          if (replacement) {
            return readReplacementCoveringSends({
              baseline: storedMessagesAtStart,
              storedRows: () => remoteSessionStore.getMessages(sessionId),
              read: readPage,
              isCurrent,
            });
          }
          const latest = await readPage();
          return bridgeLatestMessagePage(latest, {
            needsBridge: (rows, more) =>
              remoteSessionStore.latestMessageWindowNeedsBridge(sessionId, rows, more),
            readBefore: (before) => retryRead(() => listMessagesWithPayloadRetry(
              (limit) => maker.listMessages(sessionId, { limit, before }),
            )),
            isCurrent,
          });
        },
        isCurrent,
        commitMessages: (history) => {
          if (usedHistoryView) {
            messageWindowReconciledRef.current = true;
            return;
          }
          const rows: RemoteMessage[] = Array.isArray(history.messages) ? history.messages : [];
          const historyPage = replacement ? replacement.reconcile(rows) : rows;
          const moreBeyondWindow = shouldKeepOlderMessagesAffordance(history);
          if (replacement) {
            remoteSessionStore.setMessages(sessionId, historyPage, { authority: messageAuthority });
            replacement.release();
          } else {
            remoteSessionStore.setLatestMessageWindow(sessionId, historyPage, {
              deviceId,
              authority: messageAuthority,
              moreBeyondWindow,
            });
          }
          messageWindowReconciledRef.current = true;
          setHasOlderMessages(moreBeyondWindow);
        },
        commit: (sessionMeta, history) => {
          if (history !== null && !usedHistoryView) {
            remoteSessionStore.markSessionMessagesSynced(sessionId, sessionMeta);
            if (pushRefresh) syncedNotificationResponseRef.current = notificationResponse;
          }
          if (history === null) {
            messageWindowReconciledRef.current = true;
            setHasOlderMessages(hasOlderMessagesAfterReopen(
              sessionMeta._count?.messages, remoteSessionStore.getMessages(sessionId),
            ));
          }
        },
      }).finally(() => replacement?.release());
      const commitRead = <T,>(phase: string, read: () => Promise<T>, commit: (value: T) => void | boolean) => {
        const startedAt = Date.now();
        return runConnectionScopedSessionMetadataRead(() => retryRead(read), isCurrent, (value) => {
          const commitAt = Date.now();
          const applied = commit(value);
          reportSyncPhase(phase, { readMs: Math.max(0, commitAt - startedAt), commitMs: Math.max(0, Date.now() - commitAt), outcome: applied === false ? 'superseded' : 'applied' });
        }).catch((error) => {
          reportSyncPhase(phase, { readMs: Math.max(0, Date.now() - startedAt), outcome: 'failed' });
          throw error;
        });
      };
      await waitForIndependentSnapshotReads([
        messageRead.then(() => reportSyncPhase('history-settled')).catch((error) => {
          reportSyncPhase('history', { outcome: 'failed' });
          throw error;
        }),
        commitRead('pending', () => remoteSessionStore.syncPendingInteractions(
          sessionId,
          deviceId,
          (version) => runSessionPendingInteractionsSnapshotSingleFlight(
            snapshotScope, version, () => maker.getPendingInteractions(sessionId),
          ),
          isCurrent,
        ), (applied) => applied),
        commitRead('projection', fetchProjection, (projectionResult) => {
          remoteSessionStore.setInputProjectionIfCurrent(
            sessionId, projectionResult.projection, projectionResult.authorityEpochAtStart,
            { source: { deviceId, connectionEpoch: readAckEpochAtStart } },
          );
        }),
        commitRead('active', fetchActiveSessionSnapshot, (activeSessionSnapshot) => {
          remoteSessionStore.setActiveSessionSnapshots(
            deviceId,
            activeSessionSnapshot.activeSessions,
            activeSessionSnapshot.activityEpochAtFetchStart,
          );
        }),
      ]);
      if (!isCurrent()) return;
      if (syncRun.isStale() || !messageAuthorityCurrent()) return;
      setSyncError(null);
      if (shouldClearOperationErrorAfterSync(operationErrorRef.current, operationErrorAtSyncStart)) {
        setError(null);
      }
      setOutboxTransportHold((current) => current?.deviceId === deviceId ? null : current);
      setLastSyncedAt(Date.now());
      if (reloadRevisionAtStart > completedMessageReloadRevisionRef.current) {
        completedMessageReloadRevisionRef.current = reloadRevisionAtStart;
      }
      setContentSyncedKey(contentKeyAtStart);
      if (contentKeyAtStart !== null && contentRecoveryKeyRef.current === contentKeyAtStart) {
        syncRun.satisfy('subscription-acked');
        reportSyncPhase('complete');
      }
      if (readAckGateGenRef.current === readAckGateGenAtStart) {
        setReadAckSyncedKey(`${sessionId}:${readAckEpochAtStart}`);
      }
    } catch (err) {
      if (leavingMissingSession.current) return;
      if (!syncRun.isStale() && messageAuthorityCurrent()) {
        const formatted = formatRemoteError(err);
        setSyncError(formatted);
        latchOutboxTransportHold(formatted);
        finishTaskSync?.failed();
        throw err;
      }
    } finally {
      finishTaskSync?.(false);
      if (!syncRun.isStale() && messageAuthorityCurrent()) setLoading(false);
    }
  };
  const remoteSyncContextKey = JSON.stringify([
    deviceId,
    sessionId,
    notificationResponse,
    appStateActive,
    messageReloadRevision,
    connectionEpoch,
    status,
    targetAvailableForDispatch,
    isDeviceUnresponsive,
  ]);
  const requestSync = useRemoteSyncCoordinator(
    (run) => syncSession(run),
    remoteSyncContextKey,
  );
  useEffect(() => {
    if (!historyView.view.isActive() || !historyView.needsRawHistory) return;
    void requestSync({ reason: 'manual', replaceMessages: true });
  }, [historyView.needsRawHistory, historyView.view, requestSync]);
  const load = useCallback(
    () => requestSync({ reason: 'passive-refresh' }),
    [requestSync],
  );
  const recoveryLoadCommitRef = useRef(false);
  useLayoutEffect(() => {
    recoveryLoadCommitRef.current = false;
  });
  useEffect(function syncOnPendingReload() {
    if (messageReloadRevision === 0) return;
    if (handledMessageReloadRevisionRef.current === messageReloadRevision
      && completedMessageReloadRevisionRef.current >= messageReloadRevision) return;
    if (!appStateActive || !messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    if (!remoteHistoryAvailable || sessionSyncBlocked) return;
    const attemptKey = `${messageReloadRevision}:${remoteSyncContextKey}`;
    if (handledMessageReloadRevisionRef.current === messageReloadRevision
      && attemptedMessageReloadKeyRef.current === attemptKey) return;
    handledMessageReloadRevisionRef.current = messageReloadRevision;
    attemptedMessageReloadKeyRef.current = attemptKey;
    if (recoveryLoadCommitRef.current) return;
    recoveryLoadCommitRef.current = true;
    void load();
  }, [
    appStateActive,
    load,
    messageReloadRevision,
    remoteHistoryAvailable,
    remoteSyncContextKey,
    sessionSyncBlocked,
  ]);
  useEffect(function syncAfterSubscription() {
    if (!contentRecoveryKey || status !== 'online') return;
    if (contentSyncedKey === contentRecoveryKey) return;
    if (!appStateActive || !messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    if (!remoteHistoryAvailable || sessionSyncBlocked) return;
    if (recoveryLoadCommitRef.current) return;
    recoveryLoadCommitRef.current = true;
    void requestSync({ reason: 'subscription-acked', replaceMessages: false });
  }, [
    appStateActive,
    contentRecoveryKey,
    contentSyncedKey,
    remoteHistoryAvailable,
    requestSync,
    sessionSyncBlocked,
    status,
  ]);
  const pendingSideChatIdRef = useRef<string | null>(null);
  useEffect(function syncOnSideChatReady() {
    const wasPending = pendingSideChatIdRef.current === sessionId;
    pendingSideChatIdRef.current = sideChatPending ? sessionId : null;
    if (!wasPending || sideChatPending || !messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    if (!recoveryLoadCommitRef.current && remoteHistoryAvailable && !sessionSyncBlocked) {
      recoveryLoadCommitRef.current = true;
      void load();
    }
    if (pendingSideChatTypingRef.current === sessionId) {
      pendingSideChatTypingRef.current = null;
      if (composerDocumentHasContent(composerDocumentRef.current)) prewarmAgentOnTyping();
    }
  }, [
    load,
    prewarmAgentOnTyping,
    remoteHistoryAvailable,
    sessionId,
    sessionSyncBlocked,
    sideChatPending,
  ]);

  const discardRecoveredAttachments = (attachments: readonly RemoteSerializedAttachment[]) => {
    for (const attachment of attachments) {
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
    }
  };

  const adoptRecoveredAttachments = (
    firstMessageAttachments: readonly RemoteSerializedAttachment[],
    followUps: readonly MobileOutboxItem[],
  ) => {
    const followUpAttachments = followUps.flatMap(outboxItemAttachments);
    if (firstMessageAttachments.length === 0 && followUpAttachments.length === 0) return;
    const withFirst = mergeAttachmentsWithinLimit(attachmentsRef.current, firstMessageAttachments);
    const withFollowUps = mergeAttachmentsWithinLimit(withFirst.merged, followUpAttachments);
    const previewByAttachmentId: Record<string, string> = {};
    for (const item of followUps) {
      item.attachmentSlots.forEach((slot, index) => {
        const previewUri = item.slotMeta[index]?.previewUri;
        if (slot && previewUri) previewByAttachmentId[slot.id] = previewUri;
      });
    }
    if (Object.keys(previewByAttachmentId).length > 0) {
      setAttachmentPreviews((current) => ({ ...previewByAttachmentId, ...current }));
    }
    attachmentsRef.current = withFollowUps.merged;
    setAttachments(withFollowUps.merged);
    const dropped = [...withFirst.dropped, ...withFollowUps.dropped];
    discardRecoveredAttachments(dropped);
    if (dropped.length > 0) {
      setAttachmentError(t('session.screen.attachmentsNotCarriedBack', { count: dropped.length }));
    }
  };

  const creationScreenFocused = useIsFocused();
  const lastCreationTarget = useRef({ sessionId, deviceId });
  useEffect(() => {
    const previous = lastCreationTarget.current;
    if (sessionId !== previous.sessionId || deviceId !== previous.deviceId) {
      cancelPendingAttachmentCreation(previous.sessionId, previous.deviceId);
      lastCreationTarget.current = { sessionId, deviceId };
    }
  }, [sessionId, deviceId]);
  useEffect(() => navigation.addListener('beforeRemove', () => {
    cancelPendingAttachmentCreation(sessionId, deviceId);
  }), [navigation, sessionId, deviceId]);

  const returnFailedCreationToEdit = useFailedCreationReturnToEdit({
    getToken: auth.getAccessToken,
    task: creationTask?.deviceId === deviceId ? creationTask : null,
    focused: creationScreenFocused,
    sending,
    connectionEpoch,
    onReady: (retryParams) => router.replace({ pathname: '/sessions/new', params: {
      ...retryParams,
      ...(params.sessionEntry === 'drillDown' ? { sessionEntry: 'drillDown' } : {}),
      creationError: creationTask?.error ?? t('session.screen.createFailedDefault'),
    } }),
    onError: (err) => setError(t('session.screen.createFailedNotice', { message: formatRemoteError(err) })),
    beforeNavigate: async () => {
      const owner = getMobileAuthOwner();
      if (outboxSessionAliveRef.current !== sessionId) return;
      const notice = hasAttachmentInput()
        ? t('session.screen.pendingAttachmentsNotCarriedBack')
        : attachmentError;
      if (notice) setAttachmentError(notice);
      discardAllPendingUploadsForScopeChange();
      const text = draftRef.current;
      const files = [...attachmentsRef.current];
      if (!text && files.length === 0 && !notice) return;
      const dropped = await appendNewSessionEditComposer(sessionId, deviceId, { text, attachments: files, notice, getUploadedSource });
      if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId) return;
      releaseUploadedSources(files.map((file) => file.id));
      attachmentsRef.current = [];
      setAttachments([]);
      replaceComposerDraft('');
      discardRecoveredAttachments(dropped);
    },
    stashDraft: prepared => {
      const { items: followUps, cancelledUploadCount } = takeOutboxForSession(sessionId, 'cancel');
      if (followUps.length > 0) {
        const { merged, dropped } = mergeAttachmentsWithinLimit(
          prepared.attachments,
          followUps.flatMap(outboxItemAttachments),
        );
        discardRecoveredAttachments(dropped);
        const unrecoveredCount = dropped.length + cancelledUploadCount;
        stashNewSessionDraftForEdit(prepared, {
          draft: {
            ...prepared.draft,
            firstMessage: [
              prepared.draft.firstMessage,
              ...followUps.map(outboxItemDraftText),
            ].filter(Boolean).join('\n\n'),
          },
          attachments: merged,
          notice: unrecoveredCount > 0
            ? t('session.screen.attachmentsNotCarriedBack', { count: unrecoveredCount })
            : null,
        });
      } else {
        stashNewSessionDraftForEdit(prepared);
      }
    },
  });
  const pendingHostCreationStatus = useMemo(() => {
    const record = durableOutboxRecords.find((r) => r.deviceId === deviceId && r.item.sessionId === sessionId && isPendingHostCreation(r));
    if (!record) return null;
    return record.state === 'failed' ? 'create-failed' : 'running';
  }, [durableOutboxRecords, deviceId, sessionId]);
  const prevCreationStatusRef = useRef<string | null>(null);
  useEffect(function syncAfterCreationTransition() {
    const prev = prevCreationStatusRef.current;
    const status = creationTask?.status ?? pendingHostCreationStatus;
    prevCreationStatusRef.current = status;
    if (status === prev) return;
    const triggerPostCreationSync = () => {
      if (remoteHistoryAvailable && appStateActive && messageScreenFocusedRef.current && messageAppActiveRef.current) {
        if (recoveryLoadCommitRef.current) return;
        recoveryLoadCommitRef.current = true;
        void load();
        return;
      }
      setMessageReloadRevision((value) => value + 1);
    };
    if (status === null) {
      if (prev === 'running') {
        setError(null);
        triggerPostCreationSync();
      }
      return;
    }
    if (status === 'enqueue-failed') {
      const durableFirst = getCurrentMobileOutboxRecords().find((r) => r.item.sessionId === sessionId && r.deviceId === deviceId && r.creation);
      if (durableFirst) {
        const owner = getMobileAuthOwner();
        void mobileDurableOutbox.update(durableFirst, { state: 'queued', suspended: false, error: undefined }).then(() => {
          if (isMobileAuthOwnerCurrent(owner)) dismissNewSessionCreation(sessionId);
        }).catch((err) => {
          if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) setError(formatRemoteError(err));
        });
        triggerPostCreationSync();
        return;
      }
      const { items: followUps } = takeOutboxForSession(sessionId, 'release-to-tray');
      if (creationTask) {
        const restoredText = creationTask.draft.firstMessage;
        const recoverables: MobileRecoverableDraftItem[] = [
          ...(restoredText
            ? [{
                text: restoredText,
                quotesEncoded: stripChatQuoteMarkerLines(restoredText) !== restoredText,
                pastedTextRanges: [],
                slashCommandRanges: [],
                agentReferences: [],
              }]
            : []),
          ...followUps,
        ];
        if (recoverables.length > 0) restoreRecoverableItemsToDraft(sessionId, recoverables);
        adoptRecoveredAttachments(creationTask.attachments, followUps);
      } else if (followUps.length > 0) {
        restoreRecoverableItemsToDraft(sessionId, followUps);
        adoptRecoveredAttachments([], followUps);
      }
      setError(creationTask?.error ?? t('session.screen.firstMessageNotSent'));
      dismissNewSessionCreation(sessionId);
      triggerPostCreationSync();
    }
  }, [appStateActive, creationTask, deviceId, deviceName, load, navigation, pendingHostCreationStatus, remoteHistoryAvailable, router, sessionId, setComposerDraft]);

  const sendingQueueBadgeClientIds = useMemo(() => {
    const creationPendingClientId = creationTask?.status === 'running'
      ? creationTask.firstMessageClientId
      : null;
    const sending = new Set(sendingQueueClientIds);
    for (const record of durableOutboxRecords) {
      if (record.item.sessionId === sessionId && record.deviceId === deviceId
        && !(record.state === 'host-owned' && isDurableOutboxHandedOff(record))) sending.add(record.item.clientId);
    }
    if (!creationPendingClientId || sending.has(creationPendingClientId)) {
      return sending;
    }
    sending.add(creationPendingClientId);
    return sending;
  }, [creationTask, sendingQueueClientIds, durableOutboxRecords, sessionId, deviceId]);

  const liveActivitySig = useSyncExternalStore(remoteSessionStore.subscribe,
    () => sessionActivitySignature(remoteSessionStore.getSessionLiveActivity(sessionId)));
  useSessionActivityInvalidation({
    liveActivitySig,
    liveAttention,
    sessionSubscriptionIdentity,
    readAckGateGenRef,
    setReadAckSyncedKey,
    setSessionMetadataSyncedKey,
    setMessageHistoryRead,
    noteRemoteHistoryChange: () => historyView.view.noteRemoteChange(),
    load,
  });

  useFocusEffect(
    useCallback(() => {
      let composerFocusFrame: number | null = null;
      const pending = drainComposerAttachments(sessionId);
      if (pending.length > 0) {
        const { merged, dropped } = mergeAttachmentsWithinLimit(attachmentsRef.current, pending);
        attachmentsRef.current = merged;
        setAttachments(merged);
        if (dropped.length > 0) {
          setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS }));
        }
      }
      const annotationsApi = composerAnnotationsRef.current;
      if (annotationsApi) {
        const submissions = drainComposerAnnotationSubmissions(sessionId);
        if (submissions.length > 0) {
          void (async () => {
            for (const submission of submissions) {
              try {
                await annotationsApi.submitExternalAnnotation(
                  submission.displayUri,
                  submission.strokes,
                  submission.mimeType,
                  { naturalWidth: submission.naturalWidth, naturalHeight: submission.naturalHeight },
                );
              } catch {
                const retryCount = (submission.retryCount ?? 0) + 1;
                if (retryCount < 2) {
                  queueComposerAnnotationSubmission(sessionId, { ...submission, retryCount });
                }
              }
            }
          })();
        }
      }
      if (
        canUseComposer
        && routeFocusComposerRequestKey
        && appliedRouteComposerFocusKeyRef.current !== routeFocusComposerRequestKey
      ) {
        appliedRouteComposerFocusKeyRef.current = routeFocusComposerRequestKey;
        composerFocusFrame = requestAnimationFrame(() => composerInputRef.current?.focus());
      }
      return () => {
        if (composerFocusFrame !== null) cancelAnimationFrame(composerFocusFrame);
      };
    }, [canUseComposer, routeFocusComposerRequestKey, sessionId]),
  );

  useFocusEffect(
    useCallback(() => {
      if (!deviceId || !sessionId) return undefined;
      return startFocusedTopicSubscription({
        deviceId,
        owner: `session:${sessionId}`,
        subscribe,
        topic: `session:${sessionId}`,
        unsubscribe,
      });
    }, [deviceId, sessionId, subscribe, unsubscribe]),
  );

  useEffect(() => {
    if (isScheduleDetail) return;
    const currentMessages = latestMessagesRef.current;
    if (messageWindowReconciledRef.current || lastSyncedAt !== null || hasOlderMessages || currentMessages.length === 0) return;
    if (hasOlderMessagesByServerCount(currentSession?._count?.messages, currentMessages)) {
      setHasOlderMessages(true);
    }
  }, [currentSession?._count?.messages, hasOlderMessages, isScheduleDetail, lastSyncedAt, messageStructureToken]);

  useEffect(function syncOnConnectionEpochChange() {
    if (status !== 'online') return;
    if (syncedConnectionEpochRef.current === connectionEpoch) return;
    latchOutboxTransportHold(null);
    if (!appStateActive || !messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    if (!remoteHistoryAvailable || sessionSyncBlocked) return;
    syncedConnectionEpochRef.current = connectionEpoch;
    if (recoveryLoadCommitRef.current) return;
    recoveryLoadCommitRef.current = true;
    void load();
  }, [appStateActive, connectionEpoch, latchOutboxTransportHold, load, messageReloadRevision, remoteHistoryAvailable, sessionSyncBlocked, status]);

  useEffect(function syncOnTargetAvailabilityRecovered() {
    const sameDevice = targetAvailableDeviceRef.current === deviceId;
    const wasAvailable = sameDevice
      ? targetAvailableRef.current
      : null;
    targetAvailableDeviceRef.current = deviceId ?? null;
    targetAvailableRef.current = targetAvailableForDispatch;
    if (targetAvailableForDispatch === true && wasAvailable !== true && status === 'online') {
      latchOutboxTransportHold(null);
      if (sameDevice && !recoveryLoadCommitRef.current) {
        recoveryLoadCommitRef.current = true;
        void load();
      }
    }
  }, [deviceId, latchOutboxTransportHold, load, status, targetAvailableForDispatch]);

  useEffect(() => {
    if (currentSession || !deviceId || !sessionId || loading || status !== 'online') return;
    const timer = setTimeout(() => {
      void load();
    }, 1500);
    return () => clearTimeout(timer);
  }, [currentSession, deviceId, load, loading, sessionId, status]);

  const prevBreakerStateRef = useRef({ deviceId, unresponsive: isDeviceUnresponsive });
  useEffect(function syncOnDeviceBreakerRecovered() {
    const prev = prevBreakerStateRef.current;
    prevBreakerStateRef.current = { deviceId, unresponsive: isDeviceUnresponsive };
    if (prev.deviceId !== deviceId) return;
    if (!prev.unresponsive || isDeviceUnresponsive) return;
    if (!deviceId || !sessionId || status !== 'online') return;
    if (recoveryLoadCommitRef.current) return;
    recoveryLoadCommitRef.current = true;
    void load();
  }, [deviceId, isDeviceUnresponsive, load, sessionId, status]);

  const shouldAutoRetryConnectionSync = connectionRecoveryError !== null
    && isAutoRecoveringRemoteError(connectionRecoveryError);
  useEffect(() => {
    if (!shouldAutoRetryConnectionSync) {
      autoRetrySyncStateRef.current = null;
      return;
    }
    if (
      isDeviceAccessRevoked
      || !hasCurrentSession
      || !deviceId
      || !sessionId
      || loading
      || status !== 'online'
      || targetAvailableForDispatch === false
      || isDeviceUnresponsive
    ) {
      return;
    }
    const retryIdentity = `${deviceId}:${sessionId}:${connectionEpoch}`;
    const current = autoRetrySyncStateRef.current;
    const retryState = current?.identity === retryIdentity
      ? current
      : { identity: retryIdentity, attempt: 0 };
    autoRetrySyncStateRef.current = retryState;
    const timer = setTimeout(() => {
      const latest = autoRetrySyncStateRef.current;
      if (latest?.identity !== retryIdentity || latest.attempt !== retryState.attempt) return;
      autoRetrySyncStateRef.current = {
        identity: retryIdentity,
        attempt: retryState.attempt + 1,
      };
      void load();
    }, connectionRecoverySyncRetryDelayMs(retryState.attempt));
    return () => clearTimeout(timer);
  }, [
    shouldAutoRetryConnectionSync,
    hasCurrentSession,
    deviceId,
    isDeviceAccessRevoked,
    isDeviceUnresponsive,
    load,
    loading,
    connectionEpoch,
    sessionId,
    status,
    targetAvailableForDispatch,
  ]);

  const hasPendingRefresh = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.hasPendingRefresh(sessionId ?? ''),
  );
  useEffect(function refreshPendingHistory() {
    if (!hasPendingRefresh || loading || !deviceId || !sessionId) return;
    if (!remoteSessionStore.consumePendingRefresh(sessionId)) return;
    historyView.view.invalidate();
    void load();
  }, [hasPendingRefresh, historyView.view, load, loading, deviceId, sessionId]);

  const isSessionStreaming = useMemo(
    () => sending || canStopQueue || remoteSessionRunning || currentTurnStreaming,
    [canStopQueue, currentTurnStreaming, remoteSessionRunning, sending],
  );
  const {
    begin: beginHistoryRecovery,
    invalidate: invalidateHistoryRecoveryNavigation,
    isPending: isHistoryRecoveryPending,
    pending: historyRecoveryBusy,
  } = useHistoryRecoveryNavigation({
    source: JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    running: isSessionStreaming,
    startedAt: currentSession?.activeTurnStartedAt ?? null,
    endedAt: currentSession?.lastTurnEndedAt ?? null,
  });
  useFocusEffect(useCallback(() => invalidateHistoryRecoveryNavigation, [invalidateHistoryRecoveryNavigation]));
  const isMessageListStreaming = remoteSessionRunning || currentTurnStreaming;
  const agedOutConfirmedOutboxClientIds = useMemo(() => {
    if (!historyView.snapshot.ready || taskOutboxRecords.length === 0) return EMPTY_CLIENT_IDS;
    const ids = new Set<string>();
    for (const record of taskOutboxRecords) {
      if (
        record.state === 'host-owned'
        && record.historyConfirmed === true
        && record.historyAnchor
        && !record.cancelRequested
        && historySnapshotAgedOutAnchor(historyView.snapshot, record.historyAnchor)
      ) {
        ids.add(record.item.clientId);
      }
    }
    return ids.size > 0 ? ids : EMPTY_CLIENT_IDS;
  }, [historyView.snapshot, taskOutboxRecords]);
  const rawHistoryDeviceId = remoteSessionStore.getSessionDeviceId(sessionId);
  const pendingHistoryScope = useMemo(() => {
    if (rawHistoryDeviceId !== deviceId) return undefined;
    const previous = settlingBaseline.queue === inputProjection.pendingQueue ? EMPTY_SETTLING_ITEMS : settlingBaseline.queue;
    if (!previous.length && !settlingQueueItems.length && !optimisticUserState.items.length) return undefined;
    const clientIds = new Set([
      ...previous.map(item => item.clientId),
      ...settlingQueueItems.map(item => item.clientId),
      ...optimisticUserState.items.map(entry => entry.message.clientId),
    ]);
    return { sessionId, clientIds };
  }, [rawHistoryDeviceId, deviceId, sessionId, settlingBaseline.queue, inputProjection.pendingQueue,
    settlingQueueItems, optimisticUserState.items]);
  const confirmationMessages = pendingHistoryScope || isHistoryViewUnavailable(historyView.snapshot.error)
    ? rawMessages : EMPTY_MESSAGES;
  const confirmedUserClientIds = useMemo(() => confirmedHistoryUserClientIds(
    historyView.snapshot, confirmationMessages, pendingHistoryScope, agedOutConfirmedOutboxClientIds,
  ), [historyView.snapshot, confirmationMessages, pendingHistoryScope, agedOutConfirmedOutboxClientIds]);
  const messageHandoffActive = useMemo(() => hasActiveOutboxHandoff(
    durableOutboxRecords,
    { deviceId, sessionId },
    outboxConnectionState,
    () => {
      const confirmedOutbox = rawHistoryDeviceId === deviceId ? {
        sessionId,
        clientIds: new Set(taskOutboxRecords.filter((record) => record.historyConfirmed).map((record) => record.item.clientId)),
      } : undefined;
      return new Set([
        ...inputProjection.pendingQueue.map((item) => item.clientId),
        ...agedOutConfirmedOutboxClientIds,
        ...repliedHistoryUserClientIds(historyView.snapshot, rawMessages, confirmedOutbox),
      ]);
    },
  ), [durableOutboxRecords, deviceId, sessionId, outboxConnectionState, rawHistoryDeviceId, taskOutboxRecords,
    inputProjection.pendingQueue, agedOutConfirmedOutboxClientIds, historyView.snapshot, rawMessages]);
  const creationRunning = creationTask?.status === 'running';
  const creationStartedAt = creationRunning ? creationTask.startedAt : null;
  const creationSlowPhase = useSlowSendVisible(creationStartedAt) ? (creationTask?.phase ?? null)
    : null;
  const composerActivitySignal = isSessionStreaming || messageHandoffActive || creationRunning || stopPhase !== null;
  const [streamingSticky, setStreamingSticky] = useState<string | null>(null);
  useEffect(() => {
    if (composerActivitySignal) {
      setStreamingSticky(sessionId);
      return undefined;
    }
    const timer = setTimeout(() => setStreamingSticky(null), COMPOSER_ACTIVITY_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [composerActivitySignal, sessionId]);
  const showComposerActivity = composerActivitySignal || streamingSticky === sessionId;
  const pendingRecoveryStatus = useMemo(() => {
    const pending = inputProjection.autoResumePending;
    if (!pending) return null;
    if (readRecord(pending.groupSwitchPending)) return { label: t('message.systemCard.autoResume.groupSwitchPending') };
    const routeRecovery = formatModelRecoveryAction(pending, true, t);
    if (routeRecovery) return { label: routeRecovery, recoveryAction: true };
    const attempt = typeof pending.attempt === 'number' ? pending.attempt : 0;
    const maxAttempts = typeof pending.maxAttempts === 'number' ? pending.maxAttempts : 0;
    return attempt > 0 && maxAttempts > 0
      ? { label: t(pending.reason === 'codex_reconnect_stalled' ? 'message.systemCard.autoResume.continuingWithProgress' : 'message.systemCard.autoResume.pendingWithProgress', { attempt, total: maxAttempts }) }
      : { label: t('message.systemCard.autoResume.pending') };
  }, [inputProjection.autoResumePending, t]);
  useEffect(() => {
    setComposerActivityStartedAt(showComposerActivity ? Date.now() : null);
  }, [showComposerActivity, sessionId]);
  const [creationTurnStart, setCreationTurnStart] = useState<{ sessionId: string; startedAt: number;
  } | null>(null);
  useEffect(() => {
    if (creationStartedAt !== null && sessionId) setCreationTurnStart({ sessionId, startedAt: creationStartedAt });
    else setCreationTurnStart((prev) => (prev?.sessionId === sessionId && showComposerActivity ? prev : null));
  }, [creationStartedAt, sessionId, showComposerActivity]);
  const creationTurnStartedAt = creationTurnStart?.sessionId === sessionId ? creationTurnStart.startedAt : null;
  const composerActivityStartedAtMs = creationTurnStartedAt ?? remoteSessionRunStatus.startedAt ?? composerActivityStartedAt;
  const composerActivityTokenUsage = remoteSessionRunStatus.tokenUsage;
  const forkOrigin = useMemo(
    () =>
      currentSession?.source !== 'side-chat' && currentSession?.parentSessionId && currentSession.forkedAtMessageId
        ? {
            parentSessionId: currentSession.parentSessionId,
            forkedAtMessageId: currentSession.forkedAtMessageId,
            forkedSessionCreatedAt: currentSession.createdAt,
          }
        : null,
    [currentSession?.source, currentSession?.createdAt, currentSession?.forkedAtMessageId, currentSession?.parentSessionId],
  );
  const inputsThatDidNotDispatch = useMemo(() => new Set([
    ...locallyRemovedQueueClientIds,
    ...(inputProjection.withdrawnQueueClientIds ?? []),
    ...(inputProjection.unsentInputs ?? []).map(({ item }) => item.clientId),
  ]), [locallyRemovedQueueClientIds, inputProjection.withdrawnQueueClientIds, inputProjection.unsentInputs]);
  useLayoutEffect(() => {
    if (
      settlingBaseline.queue === inputProjection.pendingQueue
      && settlingBaseline.steeringSource === inputProjection.steeringQueueClientIds
    ) {
      return;
    }
    const previous = settlingBaseline.queue;
    const previousSteering = settlingBaseline.steeringClientIds;
    const currentIds = new Set(inputProjection.pendingQueue.map((item) => item.clientId));
    const currentSteering = new Set(inputProjection.steeringQueueClientIds);
    setSettlingBaseline({
      sessionId,
      queue: inputProjection.pendingQueue,
      steeringSource: inputProjection.steeringQueueClientIds,
      steeringClientIds: currentSteering,
    });
    const vanished = computeVanishedQueueItems({
      previous,
      queueHoldPerMessage: inputProjection.queueHoldPerMessage,
      current: inputProjection.pendingQueue,
      previousSteeringClientIds: previousSteering,
      currentSteeringClientIds: currentSteering,
      hiddenClientIds: confirmedUserClientIds,
      locallyRemovedClientIds: inputsThatDidNotDispatch,
    });
    const now = Date.now();
    for (const item of vanished) settlingAddedAtRef.current.set(item.clientId, now);
    setSettlingQueueItems((current) => {
      const kept = current.filter((item) => !currentIds.has(item.clientId));
      for (const item of current) {
        if (currentIds.has(item.clientId)) settlingAddedAtRef.current.delete(item.clientId);
      }
      const added = vanished.filter((item) => !kept.some((existing) => existing.clientId === item.clientId));
      if (added.length === 0 && kept.length === current.length) return current;
      return [...kept, ...added];
    });
  }, [
    inputProjection.queueHoldPerMessage,
    inputProjection.pendingQueue,
    inputProjection.steeringQueueClientIds,
    inputsThatDidNotDispatch,
    confirmedUserClientIds,
    sessionId,
    setSettlingQueueItems,
    settlingBaseline,
  ]);
  const settledClientIds = useMemo(
    () => new Set([...confirmedUserClientIds, ...inputsThatDidNotDispatch]),
    [inputsThatDidNotDispatch, confirmedUserClientIds],
  );
  useLayoutEffect(() => {
    setSettlingQueueItems((current) => {
      const next = current.filter((item) => !settledClientIds.has(item.clientId));
      if (next.length === current.length) return current;
      for (const item of current) {
        if (settledClientIds.has(item.clientId)) settlingAddedAtRef.current.delete(item.clientId);
      }
      return next;
    });
  }, [setSettlingQueueItems, settledClientIds]);
  const derivedSettlingItems = useMemo(
    () => computeVanishedQueueItems({
      previous: settlingBaseline.queue,
      queueHoldPerMessage: inputProjection.queueHoldPerMessage,
      current: inputProjection.pendingQueue,
      previousSteeringClientIds: settlingBaseline.steeringClientIds,
      currentSteeringClientIds: new Set(inputProjection.steeringQueueClientIds),
      hiddenClientIds: confirmedUserClientIds,
      locallyRemovedClientIds: inputsThatDidNotDispatch,
    }),
    [
      inputProjection.queueHoldPerMessage,
      inputProjection.pendingQueue,
      inputProjection.steeringQueueClientIds,
      inputsThatDidNotDispatch,
      confirmedUserClientIds,
      settlingBaseline,
    ],
  );
  const settlingItemsForRender = useMemo(
    () => mergeSettlingItems(
      settlingQueueItems.filter((item) => !settledClientIds.has(item.clientId)),
      derivedSettlingItems,
    ),
    [derivedSettlingItems, settlingQueueItems, settledClientIds],
  );

  useEffect(() => {
    if (settlingQueueItems.length === 0) return undefined;
    const SETTLE_TIMEOUT_MS = 10_000;
    const timer = setTimeout(() => {
      const cutoff = Date.now() - SETTLE_TIMEOUT_MS;
      setSettlingQueueItems((current) => current.filter((item) => {
        const addedAt = settlingAddedAtRef.current.get(item.clientId) ?? 0;
        if (addedAt > cutoff) return true;
        settlingAddedAtRef.current.delete(item.clientId);
        return false;
      }));
    }, SETTLE_TIMEOUT_MS + 500);
    return () => clearTimeout(timer);
  }, [setSettlingQueueItems, settlingQueueItems]);
  const [dismissedTailErrorClientIds, setDismissedTailErrorClientIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setDismissedTailErrorClientIds(new Set());
  }, [sessionId]);
  const errorTailClientId = useMemo(() => {
    const id = findErrorTailClientId(latestMessagesRef.current);
    return id && !dismissedTailErrorClientIds.has(id) ? id : null;
  }, [dismissedTailErrorClientIds, messageStructureToken]);
  const projectedMessageWindowRef = useRef<{
    projection: LoadedMessageWindowProjection;
    sessionId: string;
  } | null>(null);
  const projectedMessageWindow = useMemo(() => {
    const projection = projectLoadedMessageWindowIncrementally({
      changedIndexes: messageStructureChangedIndexes,
      messages,
      previous: projectedMessageWindowRef.current?.sessionId === sessionId
        ? projectedMessageWindowRef.current.projection
        : null,
      structureToken: messageStructureToken,
    });
    projectedMessageWindowRef.current = { projection, sessionId };
    return projection;
  }, [messageStructureChangedIndexes, messageStructureToken, messages, sessionId]);
  const previousRenderItemsRef = useRef<{
    sessionId: string;
    items: readonly MobileMessageRenderItem[];
    prefix: MobileStreamingRenderPrefixCache | null;
  } | null>(null);
  const optimisticUsers = useMemo(() => {
    const activeIds = new Set([
      ...sendingQueueClientIds,
      ...settlingItemsForRender.map((item) => item.clientId),
      ...durableOutboxRecords.filter((record) => record.deviceId === deviceId
        && record.item.sessionId === sessionId && (record.state !== 'failed' || record.historyConfirmation)
        && !record.cancelRequested && !record.suspended).map((record) => record.item.clientId),
    ]);
    for (const clientId of inputsThatDidNotDispatch) activeIds.delete(clientId);
    return reconcileOptimisticUserMessages(
      optimisticUserState.sessionId === sessionId ? optimisticUserState.items : [],
      rawMessages, activeIds, confirmedUserClientIds,
    );
  }, [optimisticUserState, sessionId, rawMessages, inputsThatDidNotDispatch,
    sendingQueueClientIds, settlingItemsForRender, confirmedUserClientIds, durableOutboxRecords, deviceId]);
  if (optimisticUserState.sessionId === sessionId && optimisticUsers !== optimisticUserState.items) {
    setOptimisticUserState({ sessionId, items: optimisticUsers });
  }
  const needsMessageIds = optimisticUsers.length > 0 || taskOutboxRecords.length > 0 || taskLocalOutboxSaves.length > 0
    || !!creationTask?.attachmentPreview || inputProjection.pendingQueue.length > 0 || settlingItemsForRender.length > 0
    || !!inputProjection.unsentInputs?.length;
  const queueHiddenClientIds = useMemo(() => {
    if (!needsMessageIds) return EMPTY_CLIENT_IDS;
    const ids = new Set<string>(agedOutConfirmedOutboxClientIds);
    for (const message of messages) {
      if (message.clientId) ids.add(message.clientId);
    }
    return ids;
  }, [agedOutConfirmedOutboxClientIds, messages, needsMessageIds]);
  const effectiveOptimisticUsers = useMemo(() => taskOutboxRecords.length === 0 ? optimisticUsers : mergeAnchoredOutboxOptimisticUsers(
    optimisticUsers,
    taskOutboxRecords,
    sessionId,
    new Set([...queueHiddenClientIds, ...confirmedUserClientIds, ...inputsThatDidNotDispatch]),
    new Set(inputProjection.pendingQueue.map((item) => item.clientId)),
  ), [optimisticUsers, taskOutboxRecords, sessionId, queueHiddenClientIds, confirmedUserClientIds, inputsThatDidNotDispatch, inputProjection.pendingQueue]);
  const localUserClientIds = useMemo(() => new Set(effectiveOptimisticUsers.map((entry) => entry.message.clientId)), [effectiveOptimisticUsers]);
  const optimisticClientIds = useMemo(() => new Set([...localUserClientIds].filter((id) => !queueHiddenClientIds.has(id))),
    [localUserClientIds, queueHiddenClientIds]);
  const projectedMessages = useMemo(() => projectOptimisticUserMessages(projectedMessageWindow.projected, effectiveOptimisticUsers),
    [projectedMessageWindow.projected, effectiveOptimisticUsers]);
  const renderMessageStructureToken = useMemo(() => ({}), [messageStructureToken, effectiveOptimisticUsers]);
  const projectedMessageStructureChangedIndexes = effectiveOptimisticUsers.length > 0 ? undefined : projectedMessageWindow.changedIndexes;
  const oldestLoadedMessageCursor = useMemo(
    () => historyView.snapshot.ready ? historyView.snapshot.nextCursor : oldestMessageCursor(latestMessagesRef.current),
    [messageStructureToken, historyView.snapshot],
  );
  const pendingQuestionIds = useMemo(() => pendingInteractionsAuthoritative
    ? new Set(pending.filter((item) => item.request.kind === 'ask_user_question')
      .map((item) => String(item.request.requestId))) : undefined,
  [pending, pendingInteractionsAuthoritative]);
  const streamingRenderPrefixRef = useRef<MobileStreamingRenderPrefixCache | null>(null);
  const renderWindow = useMemo(
    () => {
      return buildMobileSessionRenderWindow({
        raw: {
          cacheKey: i18nInstance.language,
          messages: detachedReading ? [] : projectedMessages,
          messageStructureChangedIndexes: projectedMessageStructureChangedIndexes,
          messageStructureToken: renderMessageStructureToken,
          options: {
            autoResumePending: inputProjection.autoResumePending,
            preserveSourceOrder: effectiveOptimisticUsers.length > 0,
            retainSyntheticTriggers: !companionChat,
            isSessionStreaming: !detachedReading && isMessageListStreaming,
            renderOrphanTaskUpdates: !detachedReading && makerTurnRunning,
            sessionId,
            sessionSource: currentSession?.source,
            pendingQuestionIds,
            keepHiddenTurnBoundaries: companionChat,
          },
          prefixCache: streamingRenderPrefixRef,
          taskUpdates,
        },
        history: {
          view: renderHistoryView, snapshot: renderHistorySnapshot, messages: detachedReading ? [] : projectedMessages,
          streaming: !detachedReading && isMessageListStreaming, sessionId, sessionSource: currentSession?.source,
          taskUpdates: detachedReading ? undefined : taskUpdates, pendingQuestionIds,
          pendingHandoff: detachedReading ? undefined : handoff.pending,
          staleTail: detachedReading ? undefined : handoff.tail, localUserClientIds,
          retainSyntheticTriggers: !companionChat,
        },
        forkOrigin, errorTailClientId, activeError, previousRenderState: previousRenderItemsRef.current,
      });
    },
    [pendingQuestionIds, companionChat, effectiveOptimisticUsers, currentSession?.source, localUserClientIds, renderMessageStructureToken, renderHistorySnapshot, renderHistoryView, detachedReading, handoff.pending, handoff.tail, errorTailClientId, activeError, forkOrigin, i18nInstance.language, inputProjection.autoResumePending, isMessageListStreaming, makerTurnRunning, messageStructureToken, projectedMessages, projectedMessageStructureChangedIndexes, sessionId, taskUpdates],
  );
  useAskUserCardRecheck({ sessionId, deviceId, rows: handoff.messages, pendingQuestionIds, available: remoteHistoryAvailable,
    around: maker.aroundMessagesByClientId, merge: rows => remoteSessionStore.mergeMessages(sessionId, rows) });
  const renderItems = useMemo(() => {
    const visible = dropSyntheticTriggerItems(renderWindow.items);
    return optimisticClientIds.size === 0
      ? visible
      : visible.filter((item) => !(item.type === 'message' && optimisticClientIds.has(item.message.source.clientId)));
  }, [renderWindow.items, optimisticClientIds]);
  renderItemsForHoldToTalkRef.current = renderItems;
  useHistoryClearedDiagnostics(displayedHistory({
    identity: `${auth.accountGeneration}:${deviceId}:${sessionId}:${sideChatBoundary ?? ''}`,
    renderedCount: renderItems.length,
    clearedAtMs, resets: historyView.resets, tail: historyView.snapshot,
    section: questionReading.active ? { view: questionReading.active.section, snapshot: questionReading.snapshot } : null,
  }));
  const companionHiddenTurnStarts = useMemo(() => new Set<string>(), [companionChat, isMessageListStreaming, renderWindow.items]);
  const timelineItems = useMemo(
    () => {
      if (companionChat) return companionProcessItems(renderWindow.items, isMessageListStreaming, first => companionHiddenTurnStarts.add(first.key));
      const visible = dropSyntheticTriggerItems(renderWindow.items);
      return isSharedTaskPeer(deviceId) ? visible : attachCompanionStartedTasks(visible);
    },
    [companionChat, companionHiddenTurnStarts, deviceId, isMessageListStreaming, renderWindow.items],
  );
  const loadedMyQuestions = useMemo(
    () => settingsOpen && currentSession?.orcaRole !== 'worker' ? deriveMyQuestions(renderItems) : [],
    [settingsOpen, currentSession?.orcaRole, renderItems],
  );
  const renderItemsStructureKey = useMemo(
    () => ({}),
    [pendingQuestionIds, effectiveOptimisticUsers, renderHistorySnapshot, errorTailClientId, activeError, forkOrigin, i18nInstance.language, inputProjection.autoResumePending, isMessageListStreaming, makerTurnRunning, messageStructureToken, sessionId, taskUpdates],
  );
  useLayoutEffect(() => {
    if (
      renderWindow.prefix
      && previousRenderItemsRef.current?.prefix !== renderWindow.prefix
      && streamingRenderPrefixRef.current === renderWindow.prefix
    ) {
      commitMobileStreamingPrefixItems(renderWindow.prefix, renderWindow.items);
    }
    previousRenderItemsRef.current = {
      sessionId,
      items: renderWindow.items,
      prefix: renderWindow.prefix,
    };
  }, [renderWindow.items, renderWindow.prefix, sessionId]);
  const canShowSyncingIndicator = localNetworkStatus !== 'unavailable' && !showConnectionBanner && !showCachedHistoryNotice
    && (loading || historyView.snapshot.loading || status === 'connecting' || contentRecoveryState === 'syncing');
  const entryPreviewMismatch = canShowSyncingIndicator && hasSessionEntryPreviewMismatch(
    sessionId,
    remoteSessionStore.getSessionMessagePreview(sessionId),
    currentSession?.preview,
    messages,
    historyView.snapshot,
  );
  const showSyncingIndicator = canShowSyncingIndicator
    && (!hasRenderedMessages || entryPreviewMismatch || outboxRecoverySyncHeld || status === 'connecting');
  const showSyncingImmediately = showSyncingIndicator && entryPreviewMismatch;
  const searchHits = useMemo(
    () => searchOpen && searchQuery.trim()
      ? findMobileMessageSearchHits(renderItems, searchQuery)
      : [],
    [renderItems, searchOpen, searchQuery],
  );
  const { activeSearchHit, activeSearchIndex, setActiveSearchIndex } = useSessionMessageSearchSelection(
    searchHits, searchQuery, JSON.stringify([deviceId, sessionId]),
  );
  const routeFocusedItemKey = useMemo(
    () => findMobileRenderItemKeyByClientId(timelineItems, routeFocusedClientId),
    [timelineItems, routeFocusedClientId],
  );
  const jumpFocusedItemKey = useMemo(
    () => findMobileRenderItemKeyByClientId(timelineItems, jumpFocusTarget?.clientId ?? null),
    [timelineItems, jumpFocusTarget?.clientId],
  );
  useEffect(() => {
    if (!jumpFocusedItemKey || !jumpFocusTarget) return;
    const timer = setTimeout(() => setJumpFocusTarget(current => current === jumpFocusTarget ? null : current), 1800);
    return () => clearTimeout(timer);
  }, [jumpFocusedItemKey, jumpFocusTarget]);
  const jumpToQuestion = useMobileQuestionJump({
    reading: questionReading, deviceId, sessionId, tail: historyView.view, clearedAtMs, sideChatBoundary,
    around: maker.aroundMessagesByClientId,
    isInTimeline: clientId => Boolean(findMobileRenderItemKeyByClientId(timelineItems, clientId)),
    captureRawAuthority: () => {
      const authority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
      const owner = getMobileAuthOwner();
      return {
        isCurrent: () => isMobileAuthOwnerCurrent(owner) && messageScreenFocusedRef.current
          && remoteSessionStore.isSessionMessageAuthorityCurrent(authority),
        merge: rows => remoteSessionStore.mergeMessages(sessionId, rows, { authority }),
      };
    },
    syncHistory: () => requestSync({ reason: 'manual', replaceMessages: true }),
    onFocus: clientId => { setSearchOpen(false); jumpToMessage(clientId); },
    onNotFound: () => showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS),
    onError: error => {
      if (classifyRouteFocusFailure(error) === 'unreachable') {
        showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS);
      } else setError(formatRemoteError(error));
    },
  });
  const focusedMessageItemKey = activeSearchHit?.itemKey ?? jumpFocusedItemKey ?? routeFocusedItemKey;
  const focusedMessageRequestKey = activeSearchHit
    ? `search:${JSON.stringify([searchQuery, activeSearchHit.itemKey])}`
    : jumpFocusedItemKey && jumpFocusTarget
      ? `jump:${jumpFocusTarget.seq}:${jumpFocusTarget.clientId}`
      : routeFocusedItemKey && routeFocusKey
        ? `route:${routeFocusKey}`
        : null;
  const timelineAskContextSourceMessages = useMemo(
    () => collectMobileAskContextSourceMessages(
      renderHistorySnapshot,
      detachedReading ? EMPTY_MESSAGES : projectedMessages,
    ),
    [renderHistorySnapshot, detachedReading, projectedMessages],
  );
  const tailAskContextSourceMessages = useMemo(
    () => (
      renderHistorySnapshot === historyView.snapshot && !detachedReading
        ? timelineAskContextSourceMessages
        : collectMobileAskContextSourceMessages(historyView.snapshot, projectedMessages)
    ),
    [renderHistorySnapshot, historyView.snapshot, detachedReading, timelineAskContextSourceMessages, projectedMessages],
  );
  const prevAskUserFollowUpIndexRef = useRef<ReturnType<typeof buildAskUserFollowUpIndex>>(new Map());
  const askUserFollowUpIndex = useMemo(() => {
    const next = buildAskUserFollowUpIndex(
      timelineAskContextSourceMessages,
      inputProjection.pendingQueue.map((entry) => entry.clientId),
    );
    const prev = prevAskUserFollowUpIndexRef.current;
    if (prev.size === next.size) {
      let same = true;
      for (const [key, entry] of next) {
        const existing = prev.get(key);
        if (!existing || existing.status !== entry.status || existing.clientId !== entry.clientId) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    prevAskUserFollowUpIndexRef.current = next;
    return next;
  }, [timelineAskContextSourceMessages, inputProjection.pendingQueue]);
  const hasPendingAskUserQuestion = useMemo(
    () => pending.some((item) => item.request.kind === 'ask_user_question'),
    [pending],
  );
  const prevAskUserContextMessagesRef = useRef<ReturnType<typeof toMobileAskQuestionContextMessages>>([]);
  const askUserContextMessages = useMemo(() => {
    let lastAskUserIndex = -1;
    for (let i = timelineAskContextSourceMessages.length - 1; i >= 0; i -= 1) {
      if (timelineAskContextSourceMessages[i]?.role === 'ask_user') {
        lastAskUserIndex = i;
        break;
      }
    }
    const prev = prevAskUserContextMessagesRef.current;
    if (lastAskUserIndex === -1) {
      if (prev.length === 0) return prev;
      const empty: ReturnType<typeof toMobileAskQuestionContextMessages> = [];
      prevAskUserContextMessagesRef.current = empty;
      return empty;
    }
    const next = toMobileAskQuestionContextMessages(timelineAskContextSourceMessages.slice(0, lastAskUserIndex + 1));
    if (prev.length === next.length && prev.every((entry, idx) => entry === next[idx])) {
      return prev;
    }
    prevAskUserContextMessagesRef.current = next;
    return next;
  }, [timelineAskContextSourceMessages]);
  const prevPendingAskContextMessagesRef = useRef<ReturnType<typeof toMobileAskQuestionContextMessages>>([]);
  const pendingAskContextMessages = useMemo(() => {
    const prev = prevPendingAskContextMessagesRef.current;
    if (!hasPendingAskUserQuestion) {
      if (prev.length === 0) return prev;
      const empty: ReturnType<typeof toMobileAskQuestionContextMessages> = [];
      prevPendingAskContextMessagesRef.current = empty;
      return empty;
    }
    const next = toMobileAskQuestionContextMessages(tailAskContextSourceMessages);
    if (prev.length === next.length && prev.every((entry, idx) => entry === next[idx])) {
      return prev;
    }
    prevPendingAskContextMessagesRef.current = next;
    return next;
  }, [hasPendingAskUserQuestion, tailAskContextSourceMessages]);
  const hasUnloadedOlderHistoryForAsk = historyView.snapshot.ready
    ? (historyView.snapshot.hasMore || Boolean(historyView.snapshot.earlier?.windows.some((window) => window.hasMore)))
    : hasOlderMessages;
  const getPendingAskSourceTarget = useCallback(
    (item: PendingInteraction) => {
      if (item.request.kind !== 'ask_user_question') return null;
      const persistId =
        (typeof item.persistId === 'string' && item.persistId.trim() ? item.persistId.trim() : undefined)
        ?? (typeof (item.request as { persistId?: unknown }).persistId === 'string'
          && (item.request as { persistId: string }).persistId.trim()
          ? (item.request as { persistId: string }).persistId.trim()
          : undefined);
      return findPendingMobileAskSourceTarget(pendingAskContextMessages, {
        persistId,
        requestId: readRequestId(item),
        questions: normalizeAskQuestions(item.request.questions),
        hasUnloadedOlderHistory: hasUnloadedOlderHistoryForAsk,
      });
    },
    [pendingAskContextMessages, hasUnloadedOlderHistoryForAsk],
  );
  const jumpToSourceMessage = useStableCallback((clientId: string) => {
    if (!clientId) return;
    const coldAskItem = pending.find((item) => {
      if (item.request.kind !== 'ask_user_question') return false;
      const target = getPendingAskSourceTarget(item);
      return target?.resolveAroundAnchor === true && target.clientId === clientId;
    });
    if (!coldAskItem) {
      void jumpToQuestion(clientId);
      return;
    }
    if (!deviceId) return;
    const stillSelected = questionReading.begin();
    const authority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    const owner = getMobileAuthOwner();
    const isCurrent = () =>
      stillSelected()
      && isMobileAuthOwnerCurrent(owner)
      && messageScreenFocusedRef.current
      && remoteSessionStore.isSessionMessageAuthorityCurrent(authority);
    void resolveMobileAskQuestionSourceTarget({
      anchorClientId: clientId,
      requestId: readRequestId(coldAskItem) ?? undefined,
      questions: normalizeAskQuestions(coldAskItem.request.questions),
      sessionId,
      sideChatBoundary,
      clearedAtMs,
      around: maker.aroundMessagesByClientId,
      isCurrent,
    }).then(
      (resolvedClientId) => {
        if (!isCurrent()) return;
        if (!resolvedClientId) {
          showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS);
          return;
        }
        void jumpToQuestion(resolvedClientId);
      },
      (error) => {
        if (!isCurrent()) return;
        if (isHistoryViewUnavailable(error)) {
          void requestSync({ reason: 'manual', replaceMessages: true }).catch(() => undefined);
          return;
        }
        if (classifyNavIndexError(error).kind === 'aborted') return;
        const failure = classifyRouteFocusFailure(error);
        if (failure === 'notFound') {
          showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS);
        } else if (failure === 'unreachable') {
          showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS);
        } else {
          setError(formatRemoteError(error));
        }
      },
    );
  });

  const routeFocusForeground = useRouteFocusForeground(routeFocusKey, appStateActive);
  const routeFocusJump = useRouteFocusJump({
    focusKey: deviceId && sessionId ? routeFocusKey : null,
    clientId: routeFocusClientId,
    inTimeline: Boolean(routeFocusClientId && !detachedReading && findMobileRenderItemKeyByClientId(renderItems, routeFocusClientId)),
    historyReady: historyView.snapshot.ready,
    historyFailed: historyView.snapshot.error != null,
    active: creationScreenFocused && routeFocusForeground,
    jump: jumpToQuestion,
    cancelJump: questionReading.cancelJump,
    onUnavailable: () => showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS),
    onLegacyTimeout: () => showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS),
  });
  const routeFocusStep = routeFocusJump.step;
  const cancelRouteFocusJump = routeFocusJump.cancel;
  const finishLegacyRouteFocus = routeFocusJump.finishLegacy;

  useEffect(() => {
    if (detachedReading) return;
    if (!routeFocusClientId || !routeFocusKey || !deviceId || !sessionId) {
      setRouteFocusedClientId(null);
      loadedRouteFocusKeyRef.current = null;
      appliedRouteFocusKeyRef.current = null;
      return;
    }

    const existingItemKey = findMobileRenderItemKeyByClientId(renderItems, routeFocusClientId);
    if (routeFocusStep === 'cancelled' || routeFocusStep === 'expired' || (!existingItemKey && routeFocusStep !== 'legacy')) return;
    if (existingItemKey) {
      if (appliedRouteFocusKeyRef.current !== routeFocusKey) {
        appliedRouteFocusKeyRef.current = routeFocusKey;
        setRouteFocusedClientId(routeFocusClientId);
      }
      return;
    }

    setRouteFocusedClientId((current) =>
      current === routeFocusClientId ? current : null,
    );
    if (loadedRouteFocusKeyRef.current === routeFocusKey) return;
    loadedRouteFocusKeyRef.current = routeFocusKey;

    let cancelled = false;
    const releasePendingRouteFocusLookup = () => {
      if (
        loadedRouteFocusKeyRef.current === routeFocusKey
        && appliedRouteFocusKeyRef.current !== routeFocusKey
      ) loadedRouteFocusKeyRef.current = null;
    };
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    void withTransientRemoteRetry(() =>
      maker.aroundMessagesByClientId(sessionId, routeFocusClientId, { radius: historyView.snapshot.ready ? 0 : 60 }),
    )
      .then(async (list) => {
        if (
          cancelled
          || !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)
        ) {
          releasePendingRouteFocusLookup();
          return;
        }
        if (historyView.view.getSnapshot().ready) {
          const target = list.find((row) => row.clientId === routeFocusClientId);
          const found = target ? await historyView.view.locate(target.clientId, target.createdAt) : null;
          if (cancelled) return;
          if (!found && !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) return releasePendingRouteFocusLookup();
          if (!found) showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS);
          finishLegacyRouteFocus(found ? 'focused' : 'notFound');
          return;
        }
        remoteSessionStore.mergeMessages(
          sessionId,
          Array.isArray(list) ? list : [],
          { authority: messageAuthority },
        );
        if (!Array.isArray(list) || list.length === 0) {
          showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS);
          finishLegacyRouteFocus('notFound');
          return;
        }
        appliedRouteFocusKeyRef.current = routeFocusKey;
        setRouteFocusedClientId(routeFocusClientId);
        finishLegacyRouteFocus('focused');
      })
      .catch(async (err) => {
        if (cancelled) return;
        if (!remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) {
          releasePendingRouteFocusLookup();
          return;
        }
        if (isHistoryViewUnavailable(err)) {
          releasePendingRouteFocusLookup();
          await requestSync({ reason: 'manual', replaceMessages: true });
          return;
        }
        const failure = classifyRouteFocusFailure(err);
        if (failure === 'notFound') {
          showTransientNotice(t('session.screen.locateMessageNotFound'), SESSION_TRANSIENT_NOTICE_READ_MS);
          finishLegacyRouteFocus('notFound');
        } else if (failure === 'unreachable') {
          showTransientNotice(t('session.screen.locateMessageTimedOut'), SESSION_TRANSIENT_NOTICE_READ_MS);
          finishLegacyRouteFocus('timeout');
        } else {
          setError(formatRemoteError(err));
          finishLegacyRouteFocus('failed');
        }
      });

    return () => {
      cancelled = true;
      releasePendingRouteFocusLookup();
    };
  }, [detachedReading, deviceId, finishLegacyRouteFocus, maker, messageReloadRevision, renderItems, requestSync, routeFocusClientId, routeFocusKey, routeFocusStep, sessionId]);

  useEffect(() => {
    if (!routeFocusedItemKey || !routeFocusKey) return;
    const timer = setTimeout(() => {
      if (appliedRouteFocusKeyRef.current === routeFocusKey) {
        setRouteFocusedClientId(null);
      }
    }, 2200);
    return () => clearTimeout(timer);
  }, [routeFocusedItemKey, routeFocusKey]);

  useEffect(() => {
    if (!visualOpenSearch) return;
    setSearchOpen(true);
    if (visualSearchQuery !== null) setSearchQuery(visualSearchQuery);
  }, [visualOpenSearch, visualSearchQuery]);

  const moveSearchHit = useCallback((direction: 'previous' | 'next') => {
    setActiveSearchIndex((index) => nextMessageSearchIndex(searchHits.length, index, direction));
  }, [searchHits.length, setActiveSearchIndex]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
  }, []);

  const resolveRemoteMedia = useCallback(
    (media: RemoteMediaRequest, opts?: RemoteMediaRequestOptions) =>
      remoteMediaMountedRef.current
        ? (remoteMediaQueueRef.current ??= createRemoteMediaQueue()).queue.request(media, opts)
        : Promise.reject(new Error(i18n.t('composer.attachments.mediaFetchCancelled'))),
    [createRemoteMediaQueue],
  );

  const releaseRemoteMedia = useCallback((
    sourceUrl: string,
    _media: MobileResolvedRemoteMedia,
  ) => {
    remoteMediaQueueRef.current?.queue.evict(sourceUrl);
  }, []);

  const syncedComposerDraft = useSyncedComposerDraft({
    preserveLocalDraftOnRebind,
    localDeviceId: auth.deviceId ?? undefined,
    deviceId: deviceId || undefined,
    sessionKey: sessionId || undefined,
    invoke,
    connected: remoteHistoryAvailable && Boolean(deviceId) && !isSharedTaskPeer(deviceId),
    paused: Boolean(
      queueEditing ||
        messageEditing ||
        isCompanionSubpage ||
        !sessionId ||
        !deviceId ||
        !composerDraftHydrated,
    ),
    getCurrentText: () => draftRef.current,
    getCurrentAttachments: () => attachmentsRef.current,
    onApplyRemoteText: (text) => {
      const next = applyRemoteSyncedDraftText(composerDocumentRef.current, text);
      if (next !== composerDocumentRef.current) {
        applyComposerDocument(next, { persist: true });
      }
    },
    onApplyRemoteAttachments: (nextAttachments) => {
      attachmentsRef.current = nextAttachments;
      setAttachments(nextAttachments);
    },
    onRemoteCleared: (source) => {
      replaceComposerDraft('', { persist: true });
      if (source === 'live') uploadsBeforeHydration.current.clear();
      const restored = attachmentsRef.current.filter(item => uploadsBeforeHydration.current.has(item.id));
      const keep = new Set(restored.map(item => item.id));
      attachmentsRef.current = restored;
      setAttachments(restored);
      setAttachmentPreviews(current => Object.fromEntries(Object.entries(current).filter(([id]) => keep.has(id))));
      setMediaAssetAttachments(current => Object.fromEntries(Object.entries(current).filter(([, id]) => keep.has(id))));
    },
    onAttachmentMaterialized: (attachmentId, materialized) => {
      attachmentsRef.current = attachmentsRef.current.map((item) =>
        item.id === attachmentId
          ? { ...item, path: materialized.path, ...(materialized.url ? { url: materialized.url } : {}) }
          : item,
      );
      setAttachments((current) =>
        current.map((item) =>
          item.id === attachmentId
            ? { ...item, path: materialized.path, ...(materialized.url ? { url: materialized.url } : {}) }
            : item,
        ),
      );
    },
  });
  syncedComposerDraftRef.current = syncedComposerDraft;
  useRemoteDraftImagePreviews({
    enabled: Boolean(deviceId && remoteHistoryAvailable),
    scopeKey: `${deviceId ?? ''}\u0000${sessionId}`,
    attachments,
    attachmentPreviews,
    setAttachmentPreviews,
    resolvePreviewUrl: (url) =>
      resolveRemoteMedia({ kind: 'image', url, thumbnail: true }).then((resolved) => resolved.url),
  });

  useEffect(() => {
    if (!remoteHistoryAvailable || !syncedComposerDraft.localHydrated || !uploadsBeforeHydration.current.size) return;
    for (const attachment of attachmentsRef.current) {
      if (uploadsBeforeHydration.current.has(attachment.id)) syncedComposerDraft.syncUploadedAttachment(attachment);
    }
    uploadsBeforeHydration.current.clear();
  }, [remoteHistoryAvailable, syncedComposerDraft.localHydrated, syncedComposerDraft.syncUploadedAttachment]);

  const shareLightboxImage = useCallback(async (
    media: MobileMessageGalleryImage['payload']['media'],
    displayUri: string,
    mimeType?: string,
    sizeBytes?: number,
  ) => {
    try {
      const effectiveMime = mimeType ?? imageMimeFromUrl(displayUri) ?? undefined;
      const localUri = await resolveImageShareUri(media, displayUri, effectiveMime ?? 'image/jpeg', diskCacheSourceOf, sizeBytes);
      if (!localUri) throw new Error(t('session.screen.shareNoLocalImage'));
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(localUri, effectiveMime ? { mimeType: effectiveMime } : undefined);
    } catch {
      Alert.alert(t('session.screen.shareFailedTitle'), t('session.screen.shareUnsupported'));
    }
  }, [diskCacheSourceOf, t]);

  const releaseRemoteMediaQueue = useCallback(() => {
    remoteMediaQueueRef.current?.releaseAll();
    remoteMediaQueueRef.current = null;
  }, []);

  useEffect(() => () => {
    releaseRemoteMediaQueue();
  }, [releaseRemoteMediaQueue, sessionId]);

  const backfillRunSeqRef = useRef(0);
  const backfillLatestRunSeqRef = useRef(0);
  const abandonInFlightBackfill = useCallback(() => {
    backfillRunSeqRef.current += 1;
    backfillLatestRunSeqRef.current = backfillRunSeqRef.current;
  }, []);
  useEffect(() => {
    abandonInFlightBackfill();
  }, [abandonInFlightBackfill, sessionId, connectionEpoch]);

  const loadEarlierMessages = useCallback(async () => {
    if (isScheduleDetail) return;
    if (!remoteHistoryAvailable) return;
    if (historyView.snapshot.ready) {
      const failure = await historyView.view.loadOlder();
      if (!historyView.view.isActive() || findRemoteHistoryView(deviceId, sessionId) !== historyView.view) return;
      if (isHistoryViewUnavailable(historyView.view.getSnapshot().error)) {
        setHistoryError(null);
        await requestSync({ reason: 'manual', replaceMessages: true });
        return;
      }
      setHistoryError(failure ? formatRemoteError(failure) : null);
      return;
    }
    if (!deviceId || !sessionId || loadingEarlier || historyRequestInFlightRef.current !== null || !hasOlderMessages) return;
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    if (!remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) return;
    const before = oldestLoadedMessageCursor;
    if (!before) {
      setHasOlderMessages(false);
      return;
    }
    abandonInFlightBackfill();
    const requestSeq = ++historyRequestSeqRef.current;
    historyRequestInFlightRef.current = requestSeq;
    const isCurrentHistoryRequest = () => historyRequestSeqRef.current === requestSeq
      && remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority);
    setLoadingEarlier(true);
    try {
      const page = await withTransientRemoteRetry(() =>
        listMessagesWithPayloadRetry((limit) => maker.listMessages(sessionId, { limit, before })),
      );
      if (!isCurrentHistoryRequest()) return;
      const pageList = Array.isArray(page.messages) ? page.messages : [];
      if (!remoteSessionStore.mergeEarlierMessages(sessionId, pageList, {
        authority: messageAuthority,
        before,
      })) return;
      setHistoryError(null);
      setHasOlderMessages(shouldKeepOlderMessagesAffordance(page));
    } catch (err) {
      if (isCurrentHistoryRequest()) {
        setHistoryError(formatRemoteError(err));
      }
    } finally {
      if (historyRequestSeqRef.current === requestSeq) {
        historyRequestInFlightRef.current = null;
        setLoadingEarlier(false);
      }
    }
  }, [remoteHistoryAvailable, historyView.snapshot.ready, historyView.view, requestSync, abandonInFlightBackfill, deviceId, hasOlderMessages, isScheduleDetail, loadingEarlier, maker, oldestLoadedMessageCursor, sessionId]);

  const retryImageDelivery = useCallback((imageId: string) => maker.input.retryImageDelivery(sessionId, imageId), [maker, sessionId]);

  const loadToolInput = useCallback(async (
    ref: MobileToolInputProjection,
  ): Promise<MobileToolInputDetail> => {
    if (!deviceId) throw new Error('tool input device is unavailable');
    return fetchMobileToolInputDetail(
      ref,
      (messageId, options) => maker.aroundMessages(sessionId, messageId, options),
    );
  }, [deviceId, maker, sessionId]);

  const backfillGapStateRef = useRef<{
    sid: string;
    epoch: number;
    contiguous: Set<string>;
    backfilled: Set<string>;
    failed: Set<string>;
  } | null>(null);
  const [backfillInFlightRun, setBackfillInFlightRun] = useState<{ sid: string; seq: number } | null>(null);
  useEffect(() => {
    if (isScheduleDetail) return;
    if (!deviceId || !sessionId) return;
    if (historyView.snapshot.ready) return;
    if (readAckSyncedKey !== `${sessionId}:${connectionEpoch}`) return;
    if (loading || loadingEarlier || backfillInFlightRun?.sid === sessionId) return;
    const existingState = backfillGapStateRef.current;
    const gapState = existingState?.sid === sessionId
      ? existingState
      : {
        sid: sessionId,
        epoch: connectionEpoch,
        contiguous: new Set<string>(),
        backfilled: new Set<string>(),
        failed: new Set<string>(),
      };
    if (gapState.epoch !== connectionEpoch) {
      gapState.epoch = connectionEpoch;
      gapState.failed.clear();
    }
    backfillGapStateRef.current = gapState;
    const consideredKeys = new Set<string>([
      ...gapState.contiguous,
      ...gapState.backfilled,
      ...gapState.failed,
    ]);
    if (gapState.backfilled.size >= HISTORY_BACKFILL_MAX_GAPS_PER_VISIT) return;
    if (consideredKeys.size >= HISTORY_GAP_MAX_CONSIDERED_PER_VISIT) return;
    const gap = findHistoryWindowGap(latestMessagesRef.current, consideredKeys);
    if (!gap) return;
    const gapKey = historyWindowGapKey(gap);
    const sessionIdAtStart = sessionId;
    const epochAtStart = connectionEpoch;
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionIdAtStart);
    if (!remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) return;
    const runSeq = backfillRunSeqRef.current + 1;
    backfillRunSeqRef.current = runSeq;
    backfillLatestRunSeqRef.current = runSeq;
    setBackfillInFlightRun({ sid: sessionIdAtStart, seq: runSeq });
    void backfillHistoryWindowGap(gap, {
      listPage: async (before, limit) => {
        const page = await listMessagesWithPayloadRetry(
          (retryLimit) => maker.listMessages(sessionIdAtStart, { limit: retryLimit, before }),
          limit === HISTORY_GAP_PROBE_LIMIT ? [HISTORY_GAP_PROBE_LIMIT] : undefined,
        );
        return Array.isArray(page.messages) ? page.messages : [];
      },
      merge: (rows) => {
        if (rows.length > 0) {
          remoteSessionStore.mergeMessages(sessionIdAtStart, rows, { authority: messageAuthority });
        }
      },
      isCancelled: () => backfillLatestRunSeqRef.current !== runSeq
        || !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)
        || !remoteSessionStore.getMessages(sessionIdAtStart).some((row) => row.id === gap.newerId),
    }).then((outcome) => {
      if (
        backfillLatestRunSeqRef.current !== runSeq
        || !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)
      ) return;
      const state = backfillGapStateRef.current;
      if (!state || state.sid !== sessionIdAtStart || state.epoch !== epochAtStart) return;
      if (outcome === 'contiguous') state.contiguous.add(gapKey);
      else if (outcome === 'failed') state.failed.add(gapKey);
      else if (outcome !== 'cancelled') state.backfilled.add(gapKey);
    }).finally(() => {
      setBackfillInFlightRun((current) => (current?.seq === runSeq ? null : current));
    });
  }, [
    backfillInFlightRun,
    connectionEpoch,
    deviceId,
    isScheduleDetail,
    loading,
    loadingEarlier,
    maker,
    messageStructureToken,
    readAckSyncedKey,
    sessionId,
  ]);

  const supportsSideChats = !!currentSession && !sessionManagedByHost && !currentSession.remoteHostId
    && !isSharedTaskPeer(deviceId) && !['bot', 'review'].includes(currentSession.source ?? '');
  const canUseSideChats = supportsSideChats && !currentSession.pendingLocalCreation;
  const insideSideChat = currentSession?.source === 'side-chat';
  const sideChatMainId = insideSideChat ? (currentSession.parentSessionId ?? '') : sessionId;
  const readSideChatDraftIds = useCallback(
    (hostIds?: ReadonlySet<string>) => readPendingSideChatIds(deviceId, sideChatMainId, hostIds),
    [deviceId, sideChatMainId],
  );
  const sideChatCount = useSideChatCount({ deviceId, sessionId: sideChatMainId, maker, owner: outboxOwner,
    enabled: !!sideChatMainId && (insideSideChat ? supportsSideChats : !creationBlocksReads && canUseSideChats),
    remoteAvailable: remoteHistoryAvailable,
    refreshKey: `${connectionEpoch}:${sideChatsOpen}`,
    readPendingIds: readSideChatDraftIds,
    subscribePending: subscribePendingSideChats,
  });
  const cleanupDiscardedSideChat = useCallback((childId: string) =>
    patchSessionWithDeleteTarget({ status: 'deleted' }, 'side-chat', (body) =>
      invoke<RemoteSession>(deviceId, 'local-db:sessions:patch-meta', [childId, body]),
    ).then(() => undefined),
  [deviceId, invoke]);
  const sideChatSummaryAvailable = !companionChat && !shareSelectionActive
    && sessionOperationLayout.composerSlot === 'editable';
  const openSideChat = useStableCallback((row: RemoteSession) => {
    if (!messageScreenFocusedRef.current || !isMobileAuthOwnerCurrent(outboxOwner)) return;
    const cached = row.pendingLocalCreation && remoteSessionStore.getSessions().find(s => s.id === row.id
      && (s.deviceLinkDeviceId === deviceId || s.canonicalDeviceId === deviceId));
    if (!cached) remoteSessionStore.upsertDeviceSession(deviceId, deviceName, row);
    Keyboard.dismiss();
    const target = { sessionId: row.id, deviceId, deviceName };
    const switchesPeer = canSwitchSideChatInPlace({
      insideSideChat,
      row,
      currentSessionId: sessionId,
      hasAttachmentInput: hasAttachmentInput(),
      hasAttachments: attachmentsRef.current.length > 0,
      hasQueueEdit: !!queueEditingRef.current,
      hasMessageEdit: !!messageEditingRef.current || messageEditSubmittingRef.current,
      hasStackedTarget: findStackedSessionRoute(navigation.getState(), target),
    });
    if (!switchesPeer) {
      openCollabSession(row.id, undefined, row.pendingLocalCreation);
      return;
    }
    const switchPeer = () => {
      discardAllPendingUploadsForScopeChange();
      discardSessionComposerAttachmentStateRef.current();
      switchSideChatInPlace(navigation, params, {
        ...target,
        ...(row.pendingLocalCreation ? { focusComposerRequestKey: row.id } : {}),
      });
    };
    if (!deferSendNavigation(switchPeer)) switchPeer();
  });
  const createSideChat = async (quoteText?: string, draft?: ComposerDocument, pickerParent?: RemoteSession): Promise<RemoteSession | null> => {
    if (!canUseSideChats || !currentSession || sideChatCreatingRef.current) return null;
    const parentId = currentSession.source === 'side-chat' ? currentSession.parentSessionId : sessionId;
    if (!parentId) return null;
    const owner = getMobileAuthOwner();
    const authority = messageAuthorityRef.current;
    const isCurrent = () => isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId
      && messageScreenFocusedRef.current && messageAuthorityRef.current === authority;
    if (!isCurrent()) return null;
    sideChatCreatingRef.current = true;
    setError(null);
    try {
      const parent = pickerParent ?? (currentSession.id === parentId ? currentSession : sideChatParent);
      const optimistic = capabilities?.supportsSideChatChildId && parent?.status === 'active' && !parent.cacheSeeded;
      const child = optimistic
        ? startSideChatCreation(parent, { deviceId, deviceName }, maker, { cleanupDiscarded: cleanupDiscardedSideChat })
        : await maker.createSideChat(parentId);
      if (!isCurrent()) return null;
      if (draft || quoteText) saveComposerDocumentDraft(child.id, draft ?? {
        version: 1, nodes: [{ type: 'quote', quote: { text: truncateQuoteText(quoteText!) } }],
      });
      return child;
    } catch (err) {
      if (isCurrent()) setError(t(sideChatErrorKey(err)));
      return null;
    } finally { sideChatCreatingRef.current = false; }
  };
  const readSideChatDrafts = useCallback((parent: RemoteSession, hostIds: ReadonlySet<string>) =>
    readPendingSideChats(parent, deviceId, hostIds), [deviceId]);
  const askInSideChat = async (text?: string): Promise<void> => {
    const child = await createSideChat(text);
    if (child && messageScreenFocusedRef.current) openSideChat(child);
  };
  const stableAskInSideChat = useStableCallback(askInSideChat);
  const openSideChatList = useCallback(() => {
    Keyboard.dismiss();
    setModelSheetOpen(false);
    setSideChatsOpen(true);
  }, []);
  const runSideChatEntry = useStableCallback((enter: () => Promise<void>) => {
    if (sideChatEnteringRef.current) return;
    const token = ++sideChatEnteringTokenRef.current;
    sideChatEnteringRef.current = true;
    const slow = setTimeout(() => {
      if (sideChatEnteringTokenRef.current === token) setSideChatEntering(true);
    }, 200);
    void enter().finally(() => {
      clearTimeout(slow);
      if (sideChatEnteringTokenRef.current !== token) return;
      sideChatEnteringRef.current = false;
      setSideChatEntering(false);
    });
  });
  const createPeerSideChat = useStableCallback(() => runSideChatEntry(() => askInSideChat()));
  const enterSideChat = useStableCallback(() => {
    if (!canUseSideChats || !currentSession) return;
    const authority = messageAuthorityRef.current;
    runSideChatEntry(async () => {
      const entry = await resolveSideChatEntry({
        parent: currentSession,
        deviceId,
        maker,
        remoteAvailable: remoteHistoryAvailable,
        readPending: readSideChatDrafts,
      }).catch(() => ({ kind: 'list' as const }));
      if (outboxSessionAliveRef.current !== sessionId || !messageScreenFocusedRef.current
        || messageAuthorityRef.current !== authority) return;
      if (entry.kind === 'open') openSideChat(entry.row);
      else if (entry.kind === 'create') await askInSideChat();
      else openSideChatList();
    });
  });
  const sideChatMenuTargetRef = useRef({ canUseSideChats, session: currentSession });
  sideChatMenuTargetRef.current = { canUseSideChats, session: currentSession };
  const handleSessionMenuClosed = useCallback(() => {
    const shortcut = pendingShortcut.current;
    pendingShortcut.current = null;
    if (shortcut?.scope === shortcutScope) {
      taskTools.actions.find(action => action.id === shortcut.id)?.onPress();
    }
    const question = pendingQuestionJump.current;
    pendingQuestionJump.current = null;
    if (question && question.sessionId === sessionId && question.deviceId === deviceId) {
      cancelRouteFocusJump();
      void jumpToQuestion(question.clientId);
    }
    const action = consumePendingSideChatMenuAction(sideChatMenuPendingRef.current, sideChatMenuTargetRef.current);
    if (action === 'enter') enterSideChat();
    else if (action === 'list') openSideChatList();
    if (sessionSearchPendingOpen) {
      setSessionSearchPendingOpen(false);
      setSearchOpen(true);
    }
  }, [sessionSearchPendingOpen, deviceId, sessionId, enterSideChat, cancelRouteFocusJump, jumpToQuestion, openSideChatList, shortcutScope, taskTools.actions]);
  const selectSlashCommand = useCallback((command: MobileSlashCommand) => {
    pendingSkillSelectionRef.current = command.kind === 'agent-skill'
      ? { name: command.name, sid: sessionId }
      : null;
    const trigger = detectComposerTrigger(draftRef.current);
    if (trigger.kind !== 'slash') return;
    const nextDocument = replaceComposerTextRange(
      composerDocumentRef.current,
      trigger.from,
      draftRef.current.length,
      [slashCommandTextNode(composerSlashInvocationName(command)), { type: 'text', text: ' ' }],
    );
    applyComposerDocument(
      nextDocument,
      queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined,
    );
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(nextDocument);
    if (command.kind === 'desktop' && command.name === 'side' && canUseSideChats && !queueEditingRef.current) {
      void sendLatestRef.current?.({ documentOverride: nextDocument });
    }
  }, [applyComposerDocument, canUseSideChats, sessionId]);

  const openPluginPalette = useCallback(() => {
    const document = appendComposerPluginTrigger(composerDocumentRef.current);
    applyComposerDocument(document, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(document);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [applyComposerDocument]);

  const selectComposerPlugin = useCallback((plugin: ComposerPlugin, roster: ComposerPlugin[]) => {
    const nextDocument = placeComposerPlugin(composerDocumentRef.current, plugin, roster);
    applyComposerDocument(nextDocument, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(nextDocument);
  }, [applyComposerDocument]);

  const selectAtResource = useCallback((item: MobileAtResourceItem) => {
    const trigger = detectComposerTrigger(draftRef.current);
    if (trigger.kind !== 'at') return;
    const nextDocument = replaceComposerTextRange(
      composerDocumentRef.current,
      trigger.from,
      draftRef.current.length,
      [mentionComposerNode(item), { type: 'text', text: ' ' }],
    );
    applyComposerDocument(
      nextDocument,
      queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined,
    );
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(nextDocument);
  }, [applyComposerDocument]);

  const stopReplyForRecording = useRef<(() => void) | null>(null);
  const startVoiceRecording = async () => {
    const requestedAt = Date.now();
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceRecordingActiveRef.current
      || voiceState === 'listening'
      || voiceIsProcessing
      || mobileVoiceCallStore.isActiveOrVisible(mobileVoiceCallStore.getState())
    ) return;
    dismissComposerKeyboard();
    prewarmAgentOnTyping();
    const retryRunSeq = ++voiceRetryRunSeqRef.current;
    failedVoiceRetry.clear();
    voiceStopAfterStartRef.current = false;
    setVoiceError(null);
    clearVoiceSpeakerFiltered();
    setVoiceReleaseToSendActive(false);
    let claimedPrewarm: PrewarmedMobileVoiceAsr | null = null;
    let permissionRequestSeq: number | null = null;
    let permissionRequestAbortController: AbortController | null = null;
    let startupSeq: number | null = null;
    let createdController: MobileVoiceControllerSession | null = null;
    const getCreatedController = (): MobileVoiceControllerSession | null => createdController;
    try {
      if (!deviceId) {
        setVoiceState('error');
        setVoiceError(t('session.screen.voiceNoRemoteDevice'));
        return;
      }
      if (!isMobileRealtimeAudioAvailable()) {
        setVoiceState('error');
        setVoiceError(mobileVoiceRealtimeAudioUnavailableError());
        return;
      }
      permissionRequestSeq = voicePermissionRequestSeqRef.current + 1;
      voicePermissionRequestSeqRef.current = permissionRequestSeq;
      const currentPermissionAbortController = new AbortController();
      permissionRequestAbortController = currentPermissionAbortController;
      voicePermissionRequestAbortRef.current = currentPermissionAbortController;
      voicePermissionRequestInFlightRef.current = true;
      let permissionResult: Awaited<ReturnType<typeof resolveMobileVoiceRecordingPermission>>;
      try {
        stopReplyForRecording.current?.();
        if (currentPermissionAbortController.signal.aborted) return;
        permissionResult = await resolveMobileVoiceRecordingPermission({
          getPermission: getRecordingPermissionsAsync,
          requestPermission: requestRecordingPermissionsAsync,
          isRequestCurrent: () => voicePermissionRequestSeqRef.current === permissionRequestSeq,
          isAppActive: () => AppState.currentState === 'active',
          subscribeToAppState: (listener) => {
            const subscription = AppState.addEventListener('change', listener);
            return () => subscription.remove();
          },
          signal: currentPermissionAbortController.signal,
          waitForAppActive: () => waitForMobileVoiceAppActive({
            isAppActive: () => AppState.currentState === 'active',
            subscribe: (listener) => {
              const subscription = AppState.addEventListener('change', listener);
              return () => subscription.remove();
            },
            signal: currentPermissionAbortController.signal,
          }),
        });
      } finally {
        if (voicePermissionRequestSeqRef.current === permissionRequestSeq) {
          voicePermissionRequestInFlightRef.current = false;
        }
        if (voicePermissionRequestAbortRef.current === permissionRequestAbortController) {
          voicePermissionRequestAbortRef.current = null;
        }
      }
      if (permissionResult === 'cancelled') return;
      if (permissionResult === 'denied') {
        voiceRecordingActiveRef.current = false;
        voiceStopAfterStartRef.current = false;
        setVoiceState('error');
        setVoiceError(mobileVoiceMicPermissionError());
        return;
      }
      if (
        voicePermissionRequestSeqRef.current !== permissionRequestSeq
        || AppState.currentState !== 'active'
      ) return;
      startupSeq = voiceStartupSeqRef.current + 1;
      voiceStartupSeqRef.current = startupSeq;
      voiceStartupInFlightRef.current = true;
      void openLink(deviceId).catch(() => undefined);
      void refreshMobileVoiceDictionary(deviceId, () => maker.getVoiceDictionary());
      void hydrateMobileSpokenLocale();
      await hydrateMobileVoiceInteractionSounds().catch(() => undefined);
      if (voiceStartupSeqRef.current !== startupSeq) return;
      const prewarmedVoice = await (takePrewarmedMobileVoiceAsr(deviceId) ?? Promise.resolve(null));
      let localVoiceInputHistory: readonly string[] | undefined;
      void getMobileVoiceInputHistoryForHost(deviceId, prewarmedVoice?.credential.settings?.voiceInputHistory)
        .then((history) => { localVoiceInputHistory = history; }, () => undefined);
      void hydrateMobileVoiceDictionary(deviceId).catch(() => undefined);
      claimedPrewarm = prewarmedVoice;
      const rawCredential = prewarmedVoice?.credential
        ?? createMobileCindyVoiceCredential(deviceId);
      const credential = applyMobileVoiceInteractionSoundToCredential(rawCredential, deviceId);
      const voiceContext = prewarmedVoice
        ? prewarmedVoice.voiceContext
        : new MobileCindyVoiceRunContext(
          () => auth.getAccessToken(),
          () => auth.refreshAccessToken(),
          auth.apiFetch,
          credential.settings?.language,
          CINDY_MANAGED_REFINER_PROVIDER,
        );
      const deviceLanguageTag = getLocales()[0]?.languageTag;
      const onDeviceSpeechLocale = resolveMobileOnDeviceSpeechLocale({
        appLanguage: i18n.language,
        deviceLanguageTag,
        recentHistory: prewarmedVoice?.credential.settings?.voiceInputHistory,
      });
      warmOnDeviceSpeechAssets(onDeviceSpeechLocale);
      const audioGate = createMobileSpeakerGate(() => {
        if (voiceStartupSeqRef.current === startupSeq) showVoiceSpeakerFiltered();
      });
      if (voiceStartupSeqRef.current !== startupSeq) {
        void prewarmedVoice?.asr.stop().catch(() => undefined);
        return;
      }
      const startController = async () => {
        const initialDraft = draftRef.current;
        const initialDocument = composerDocumentRef.current;
        const voiceRun = voiceDictationMarks.beginVoiceRun(voiceDictationScope(), initialDraft);
        const input = composerInputRef.current;
        const initialSelection = input?.getSelection(initialDraft)
          ?? { start: initialDraft.length, end: initialDraft.length };
        const controller = createMobileVoiceControllerSession({
          credential,
          audioGate,
          requestedAt,
          ...(prewarmedVoice ? { asr: prewarmedVoice.asr } : {}),
          onDeviceAsr: createMobileOnDeviceAsrProvider({
            locale: onDeviceSpeechLocale,
            sampleRate: credential.asr.pcmSampleRate ?? 16_000,
          }),
          onCloudTranscriptObserved: (text) => {
            recordObservedSpokenText(text, { appLanguage: i18n.language, deviceLanguageTag });
          },
          connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
          refinerTargetProvider: (providerId: string, options?: { refreshAccessToken?: boolean }) =>
            voiceContext.createRefinerTarget(providerId, options),
          refineRequestBudget: () => voiceContext.refineRequestBudget(),
          maxSessionMs: () => voiceContext.maxSessionMs(),
          warmRefiner: (input: { system: string; user: unknown; promptCacheKey: string;
          }) =>
            voiceContext.warmRefiner(input),
          initialDraft,
          initialSelection,
          refinementContext: buildMobileVoiceSessionRefinementContext(initialDraft, renderItems, initialSelection),
          localVoiceInputHistory: () => localVoiceInputHistory,
          readCurrentDraft: () => draftRef.current,
          onDraftChanged: (text, selection, replacement) => {
            if (selection) input?.rememberSelection(text, selection);
            writeVoiceDraft({ draft: text, initialDocument, initialSelection, insertionEnd: selection?.end, replacement, voiceRun });
          },
          onStateChanged: (next) => {
            if (voiceStartupSeqRef.current !== startupSeq) return;
            if (next === 'listening') playHaptic('commit');
            setVoiceState(next);
          },
          onError: (message) => {
            if (voiceStartupSeqRef.current !== startupSeq) return;
            setVoiceState('error');
            setVoiceError(message);
          },
          onRetainedFailedAudio: (audio) => {
            if (voiceRetryRunSeqRef.current === retryRunSeq) {
              failedVoiceRetry.retain(audio);
            }
          },
          onReadyForEndCue: credential.settings?.playInteractionSound ? playMobileVoiceInputEndCue : undefined,
          recordHistory: (text) => recordMobileVoiceInputHistoryForHost(deviceId, text),
          updateHistoryEntry: (entryId, text) => updateMobileVoiceInputHistoryEntryForHost(deviceId, entryId, text),
          onRefinementApplied: (input) => {
            const uiLanguage = currentMobileVoiceUiLanguage();
            voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion({
              ...input,
              uiLanguage,
              sourceLanguage: resolveMobileVoiceRefinementSourceLanguage(
                credential.settings?.language,
                uiLanguage,
              ),
            });
          },
        });
        createdController = controller;
        voiceControllerSessionRef.current = controller;
        voiceRecordingActiveRef.current = true;
        await controller.start();
        voiceStartupInFlightRef.current = false;
      };
      await startController();
      if (voiceStartupSeqRef.current !== startupSeq) {
        const created = getCreatedController();
        if (created) {
          if (voiceControllerSessionRef.current === created) {
            voiceControllerSessionRef.current = null;
            voiceRecordingActiveRef.current = false;
            voiceStopInFlightRef.current = false;
          }
          await created.cancel().catch(() => undefined);
        }
        return;
      }
      if (voiceStopAfterStartRef.current && finishVoiceRecordingRef.current) {
        voiceStopAfterStartRef.current = false;
        finishVoiceRecordingRef.current();
      }
    } catch (err) {
      void claimedPrewarm?.asr.stop().catch(() => undefined);
      if (
        startupSeq === null
        && permissionRequestSeq !== null
        && voicePermissionRequestSeqRef.current !== permissionRequestSeq
      ) return;
      if (startupSeq !== null && voiceStartupSeqRef.current !== startupSeq) {
        const created = getCreatedController();
        if (created) {
          if (voiceControllerSessionRef.current === created) {
            voiceControllerSessionRef.current = null;
            voiceRecordingActiveRef.current = false;
          }
          await created.cancel().catch(() => undefined);
        }
        return;
      }
      const controller = voiceControllerSessionRef.current;
      voiceControllerSessionRef.current = null;
      await controller?.cancel().catch(() => undefined);
      voiceStartupInFlightRef.current = false;
      voiceStopInFlightRef.current = false;
      voiceRecordingActiveRef.current = false;
      voiceLongPressActiveRef.current = false;
      voiceStopAfterStartRef.current = false;
      setVoiceState('error');
      setVoiceError(formatRemoteError(err));
    } finally {
      resumeHomeMoveIfIdle();
    }
  };

  const cancelVoiceForAppBackground = useCallback(() => {
    const retrying = !!voiceRetryAbortRef.current;
    voiceRetryRunSeqRef.current += 1;
    voiceRetryAbortRef.current?.abort();
    voiceRetryAbortRef.current = null;
    const controller = voiceControllerSessionRef.current;
    const ownsActiveRun = shouldCancelMobileVoiceForBackground({
      startupInFlight: voiceStartupInFlightRef.current,
      recordingActive: voiceRecordingActiveRef.current,
      hasController: Boolean(controller),
    });
    if (!ownsActiveRun) {
      if (retrying) {
        setVoiceState('idle');
        setVoiceCaretPlacementPending(false);
      }
      discardPendingPrewarm();
      return;
    }

    failedVoiceRetry.clear();
    voiceStartupSeqRef.current += 1;
    voiceControllerSessionRef.current = null;
    voiceStartupInFlightRef.current = false;
    voiceStopInFlightRef.current = false;
    voiceRecordingActiveRef.current = false;
    voiceLongPressActiveRef.current = false;
    voiceSuppressNextPressRef.current = false;
    voiceStopAfterStartRef.current = false;
    setVoiceReleaseToSendActive(false);
    setComposerVoiceHoldArmed(false);
    setVoiceState('idle');
    setVoiceError(null);
    discardPendingPrewarm();
    if (controller) void controller.cancel().catch(() => undefined);
  }, [failedVoiceRetry, setVoiceState]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'background') return;
      cancelVoiceForAppBackground();
    });
    return () => subscription.remove();
  }, [cancelVoiceForAppBackground]);

  const cancelVoiceForGestureTermination = useCallback(() => {
    voicePermissionRequestSeqRef.current += 1;
    voicePermissionRequestAbortRef.current?.abort();
    voicePermissionRequestAbortRef.current = null;
    voicePermissionRequestInFlightRef.current = false;
    cancelVoiceForAppBackground();
  }, [cancelVoiceForAppBackground]);

  useEffect(() => {
    return () => {
      const controller = voiceControllerSessionRef.current;
      voiceControllerSessionRef.current = null;
      voicePermissionRequestSeqRef.current += 1;
      voicePermissionRequestAbortRef.current?.abort();
      voicePermissionRequestAbortRef.current = null;
      voicePermissionRequestInFlightRef.current = false;
      voiceStartupSeqRef.current += 1;
      voiceRetryRunSeqRef.current += 1;
      voiceRetryAbortRef.current?.abort();
      voiceRetryAbortRef.current = null;
      voiceStartupInFlightRef.current = false;
      voiceStopInFlightRef.current = false;
      voiceRecordingActiveRef.current = false;
      voiceLongPressActiveRef.current = false;
      voiceSuppressNextPressRef.current = false;
      voiceStopAfterStartRef.current = false;
      voiceDictionaryLearningTrackerRef.current?.dispose();
      setVoiceState('idle');
      setComposerVoiceHoldArmed(false);
      voiceCaretPlacementSeqRef.current += 1;
      setVoiceCaretPlacementPending(false);
      if (controller) void controller.cancel().catch(() => undefined);
      holdToTalkHybridDriverRef.current?.cancel();
      holdToTalkDraftSnapshotRef.current = null;
      discardPendingPrewarm();
    };
  }, [sessionId]);

  const finishVoiceRecording = useCallback(async (options: { sendAfterTranscribe?: boolean; focusInput?: boolean } = {}) => {
    if (voiceStopInFlightRef.current) return;
    const controller = voiceControllerSessionRef.current;
    if (!controller) return;
    if (!voiceRecordingActiveRef.current && voiceState !== 'listening') return;
    voiceStopInFlightRef.current = true;
    voiceControllerSessionRef.current = null;
    voiceStopAfterStartRef.current = false;
    voiceStartupInFlightRef.current = false;
    voiceLongPressActiveRef.current = false;
    voiceSuppressNextPressRef.current = false;
    voiceRecordingActiveRef.current = false;
    setVoiceReleaseToSendActive(false);
    const caretPlacementSeq = ++voiceCaretPlacementSeqRef.current;
    setVoiceCaretPlacementPending(true);
    setVoiceState('submitting');
    setVoiceError(null);
    try {
      const documentBeforeStop = composerDocumentRef.current;
      const inputBeforeStop = composerInputRef.current;
      const latestDraft = await controller.stop();
      setVoiceState('done');
      const latestDocument = latestDraft.trim()
        ? reconcileComposerProjectedText(composerDocumentRef.current, latestDraft)
        : documentBeforeStop;
      const insertionEnd = composerInputRef.current?.getSelection(latestDraft).end ?? latestDraft.length;
      requestAnimationFrame(() => {
        if (inputBeforeStop && composerInputRef.current === inputBeforeStop && draftRef.current === latestDraft) {
          if (options.focusInput) inputBeforeStop.applyDocumentAndFocusSelection(composerDocumentRef.current, insertionEnd);
          else inputBeforeStop.applyDocumentAndSetSelection(composerDocumentRef.current, insertionEnd);
        }
        if (voiceCaretPlacementSeqRef.current === caretPlacementSeq) setVoiceCaretPlacementPending(false);
      });
      if (options.sendAfterTranscribe && (composerDocumentHasContent(latestDocument) || attachments.length > 0)) {
        const sendLatest = sendLatestRef.current;
        if (!sendLatest) throw new Error(t('session.screen.voiceSenderNotReady'));
        await sendLatest({ documentOverride: latestDocument });
      }
    } catch (err) {
      voiceControllerSessionRef.current = null;
      voiceRecordingActiveRef.current = false;
      if (voiceCaretPlacementSeqRef.current === caretPlacementSeq) setVoiceCaretPlacementPending(false);
      setVoiceState('error');
      setVoiceError(formatRemoteError(err));
    } finally {
      voiceStopInFlightRef.current = false;
      resumeHomeMoveIfIdle();
    }
  }, [attachments.length, resumeHomeMoveIfIdle, t, voiceState]);

  const retryFailedVoiceRecording = useCallback(async () => {
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceRecordingActiveRef.current
      || voiceState === 'listening'
      || voiceIsProcessing
      || mobileVoiceCallStore.isActiveOrVisible(mobileVoiceCallStore.getState())
    ) return;
    if (!deviceId) return;
    const retained = failedVoiceRetry.peek();
    if (!retained) return;
    dismissComposerKeyboard();
    const retryRunSeq = ++voiceRetryRunSeqRef.current;
    const retryAbort = new AbortController();
    voiceRetryAbortRef.current = retryAbort;
    voiceStopInFlightRef.current = true;
    const caretPlacementSeq = ++voiceCaretPlacementSeqRef.current;
    setVoiceCaretPlacementPending(true);
    setVoiceError(null);
    clearVoiceSpeakerFiltered();
    setVoiceState('submitting');
    try {
      const credential = createMobileCindyVoiceCredential(deviceId);
      const voiceContext = new MobileCindyVoiceRunContext(
        () => auth.getAccessToken(),
        () => auth.refreshAccessToken(),
        auth.apiFetch,
        credential.settings?.language,
        CINDY_MANAGED_REFINER_PROVIDER,
      );
      const [localVoiceInputHistory] = await Promise.all([
        getMobileVoiceInputHistoryForHost(deviceId, credential.settings?.voiceInputHistory).catch(() => undefined),
        hydrateMobileVoiceDictionary(deviceId).catch(() => undefined),
      ]);
      if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
      const initialDraft = draftRef.current;
      const initialDocument = composerDocumentRef.current;
      const voiceRun = voiceDictationMarks.beginVoiceRun(voiceDictationScope(), initialDraft);
      const input = composerInputRef.current;
      const initialSelection = input?.getSelection(initialDraft)
        ?? { start: initialDraft.length, end: initialDraft.length };
      const latestDraft = await replayMobileVoiceAudio({
        audio: retained,
        signal: retryAbort.signal,
        credential,
        requestedAt: Date.now(),
        connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
        refinerTargetProvider: (providerId: string, options?: { refreshAccessToken?: boolean }) =>
          voiceContext.createRefinerTarget(providerId, options),
        refineRequestBudget: () => voiceContext.refineRequestBudget(),
        warmRefiner: (warmInput: { system: string; user: unknown; promptCacheKey: string }) =>
          voiceContext.warmRefiner(warmInput),
        initialDraft,
        initialSelection,
        refinementContext: buildMobileVoiceSessionRefinementContext(initialDraft, renderItems, initialSelection),
        localVoiceInputHistory,
        readCurrentDraft: () => draftRef.current,
        onDraftChanged: (text, selection, replacement) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          if (selection) input?.rememberSelection(text, selection);
          writeVoiceDraft({ draft: text, initialDocument, initialSelection, insertionEnd: selection?.end, replacement, voiceRun });
        },
        onStateChanged: (next) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          setVoiceState(next);
        },
        onError: (message) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          setVoiceState('error');
          setVoiceError(message);
        },
        recordHistory: (text) => recordMobileVoiceInputHistoryForHost(deviceId, text),
        updateHistoryEntry: (entryId, text) => updateMobileVoiceInputHistoryEntryForHost(deviceId, entryId, text),
        onRefinementApplied: (refinementInput) => {
          const uiLanguage = currentMobileVoiceUiLanguage();
          voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion({
            ...refinementInput,
            uiLanguage,
            sourceLanguage: resolveMobileVoiceRefinementSourceLanguage(
              credential.settings?.language,
              uiLanguage,
            ),
          });
        },
      });
      if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
      failedVoiceRetry.clear();
      setVoiceState('done');
      setVoiceError(null);
      const insertionEnd = composerInputRef.current?.getSelection(latestDraft).end ?? latestDraft.length;
      requestAnimationFrame(() => {
        if (input && composerInputRef.current === input && draftRef.current === latestDraft) {
          input.applyDocumentAndSetSelection(composerDocumentRef.current, insertionEnd);
        }
        if (voiceCaretPlacementSeqRef.current === caretPlacementSeq) setVoiceCaretPlacementPending(false);
      });
    } catch (err) {
      if (voiceCaretPlacementSeqRef.current === caretPlacementSeq) setVoiceCaretPlacementPending(false);
      if (voiceRetryRunSeqRef.current === retryRunSeq) {
        setVoiceState('error');
        setVoiceError(formatRemoteError(err));
      }
    } finally {
      if (voiceRetryAbortRef.current === retryAbort) voiceRetryAbortRef.current = null;
      voiceStopInFlightRef.current = false;
      resumeHomeMoveIfIdle();
    }
  }, [auth, clearVoiceSpeakerFiltered, deviceId, dismissComposerKeyboard, failedVoiceRetry, renderItems, resumeHomeMoveIfIdle, setVoiceState, voiceDictationMarks, voiceDictationScope, voiceIsProcessing, voiceState, writeVoiceDraft]);

  const openVoiceSettings = useCallback(() => {
    void Linking.openSettings().catch((err) => {
      setVoiceError(formatRemoteError(err));
    });
  }, []);

  useEffect(() => {
    finishVoiceRecordingRef.current = (options) => {
      void finishVoiceRecording(options);
    };
  }, [finishVoiceRecording]);

  const onKeyboardVoice = useComposerKeyboardVoice({
    active: () => voiceRecordingActiveRef.current,
    start: startVoiceRecording,
    stop: () => { void finishVoiceRecording({ sendAfterTranscribe: false }); },
    cancel: cancelVoiceForGestureTermination,
  });

  const toggleVoiceRecording = () => {
    if (voiceRecordingActiveRef.current || voiceState === 'listening') {
      void finishVoiceRecording();
      return;
    }
    if (voiceState === 'idle' || voiceState === 'done' || voiceState === 'error') {
      void startVoiceRecording();
    }
  };

  const handleVoiceButtonPressIn = () => {
    voiceStartedOnPressInRef.current = false;
    if (voiceIsProcessing) return;
    if (voiceRecordingActiveRef.current || voiceState === 'listening') return;
    if (!deviceId || !isMobileRealtimeAudioAvailable()) return;
    warmMobileSpeakerFilter();
    prewarmMobileVoiceStart(deviceId, {
      getAccessToken: () => auth.getAccessToken(),
      refreshAccessToken: () => auth.refreshAccessToken(),
      apiFetch: auth.apiFetch,
    });
    if (voiceOverlayAvailableRef.current) return;
    if (voiceStartupInFlightRef.current || voiceStopInFlightRef.current) return;
    voiceStartedOnPressInRef.current = true;
    const pendingSeq = ++voiceStartPendingSeqRef.current;
    setVoiceStartPending(true);
    void startVoiceRecording()
      .catch(() => undefined)
      .finally(() => {
        if (voiceRecordingActiveRef.current) return;
        if (voiceStartPendingSeqRef.current === pendingSeq) setVoiceStartPending(false);
      });
  };

  useHandheldVoiceKey({
    start: () => {
      voiceSuppressNextPressRef.current = false;
      if (voiceOverlayAvailableRef.current) {
        if (!voiceRecordingActiveRef.current && voiceState !== 'listening' && !voiceIsProcessing) {
          void startVoiceRecording();
        }
        return;
      }
      handleVoiceButtonPressIn();
      voiceStartedOnPressInRef.current = false;
    },
    end: () => {
      if (!voiceRecordingActiveRef.current) {
        voiceStopAfterStartRef.current = true;
        return;
      }
      void finishVoiceRecording({ sendAfterTranscribe: false });
    },
  });

  const removeRemoteFileAttachment = useCallback((id: string) => {
    const removed = attachments.find((item) => item.id === id);
    const editing = queueEditingRef.current;
    if (removed && editing?.messageFileIds.has(id)) editing.removedMessageFiles.push(removed);
    else if (removed) discardMobileUploadedAttachment(removed, { getToken: () => auth.getAccessToken() });
    uploadsBeforeHydration.current.delete(id);
    attachmentsRef.current = attachmentsRef.current.filter((item) => item.id !== id);
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentPreviews((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setMediaAssetAttachments((current) => {
      const entries = Object.entries(current).filter(([, attachmentId]) => attachmentId !== id);
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
    composerAnnotationsRef.current?.forgetAttachment(id);
    releaseUploadedSources([id]);
    syncedComposerDraftRef.current?.syncRemovedAttachment(id);
    setAttachmentError(null);
  }, [attachments, auth]);

  const composerAnnotations = useComposerImageAnnotations({
    getAccessToken: () => auth.getAccessToken(),
    enqueueUploads,
    removeAttachment: removeRemoteFileAttachment,
    getRemainingAttachmentSlots: () =>
      MOBILE_MAX_ATTACHMENTS - attachmentsRef.current.length - getPendingUploadCount(),
    getAttachment: (attachmentId) => attachmentsRef.current.find((item) => item.id === attachmentId),
  });
  composerAnnotationsRef.current = composerAnnotations;

  const requestMessageListFollowLatest = useCallback((options?: { sendClientId?: string; mode?: 'send' | 'override' }) => {
    messageListFollowLatestCounterRef.current += 1;
    const next = messageListFollowLatestCounterRef.current;
    if (options?.mode === 'send' || typeof options?.sendClientId === 'string') {
      const sendKey = typeof options?.sendClientId === 'string' && options.sendClientId.length > 0
        ? pendingSendItemKey(options.sendClientId)
        : '';
      setMessageListFollowLatestRequestKey(`send:${next}:${sendKey}`);
      return;
    }
    setMessageListFollowLatestRequestKey(next);
  }, []);

  const handleBottomOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height);
    if (composerResizeDraggingRef.current || paneMotion?.isSliding()) {
      pendingBottomOverlayHeightRef.current = nextHeight;
      return;
    }
    pendingBottomOverlayHeightRef.current = null;
    setBottomOverlayContentHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) > 1 ? nextHeight : currentHeight
    );
  }, [paneMotion]);

  const handleComposerInputTopLayout = useCallback((event: LayoutChangeEvent) => {
    const nextTop = Math.floor(event.nativeEvent.layout.y);
    setComposerInputTop((currentTop) =>
        Math.abs(currentTop - nextTop) > 1 ? nextTop : currentTop);
  }, []);

  const applyPendingBottomOverlayHeight = useCallback(() => {
    if (composerResizeDraggingRef.current || paneMotion?.isSliding()) return;
    const pendingHeight = pendingBottomOverlayHeightRef.current;
    if (pendingHeight === null) return;
    pendingBottomOverlayHeightRef.current = null;
    setBottomOverlayContentHeight((height) => Math.abs(height - pendingHeight) > 1 ? pendingHeight : height);
  }, [paneMotion]);
  const handleComposerDragActiveChange = useCallback((active: boolean) => {
    composerResizeDraggingRef.current = active;
    applyPendingBottomOverlayHeight();
  }, [applyPendingBottomOverlayHeight]);

  const handleTopOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height);
    pendingTopOverlayHeightRef.current = nextHeight;
    if (paneMotion?.isSliding()) return;
    setTopOverlayHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) > 1 ? nextHeight : currentHeight
    );
  }, [paneMotion]);
  useLayoutEffect(() => paneMotion?.onSettle(() => startTransition(() => {
    applyPendingBottomOverlayHeight();
    const height = pendingTopOverlayHeightRef.current;
    if (height !== null) setTopOverlayHeight(current => Math.abs(current - height) > 1 ? height : current);
  })), [paneMotion, applyPendingBottomOverlayHeight]);


  const readAuthoritativeEnqueueAcceptance = async (targetSessionId: string, clientId: string,
    expectedRemoteEpoch: number) => {
    try {
      const expectedAuthorityEpoch = remoteSessionStore.captureInputProjectionAuthorityEpoch(targetSessionId);
      const queryRemoteEpoch = remoteSessionStore.captureInputProjectionRemoteEpoch(targetSessionId);
      const fresh = await maker.input.getProjection(targetSessionId);
      const accepted = fresh.pendingQueue.some((item) => item.clientId === clientId)
        || remoteSessionStore.hasAuthoritativeQueuedItemSince(
          targetSessionId,
          clientId,
          expectedRemoteEpoch,
        );
      remoteSessionStore.setInputProjectionIfCurrent(
        targetSessionId, fresh, expectedAuthorityEpoch,
        { expectedRemoteEpoch: queryRemoteEpoch, acceptedClientId: accepted ? clientId : undefined,
          source: { deviceId, connectionEpoch } },
      );
      return accepted;
    } catch {
      return remoteSessionStore.hasAuthoritativeQueuedItemSince(targetSessionId, clientId, expectedRemoteEpoch);
    }
  };

  const readSessionRowNow = () => remoteSessionStore.getSessions().find((item) => item.id === sessionId) ?? null;
  const outboxConnectionBlockedNow = () => shouldHoldOutboxDispatchForConnection(outboxConnectionStateRef.current);
  const outboxDispatchBlockedNow = () => {
    const row = readSessionRowNow();
    return (
      outboxConnectionBlockedNow() || isRemoteSessionMissing(row) || row?.cacheSeeded === true
      || getNewSessionCreationTask(sessionId) !== null
    );
  };
  const { retryOutboxItem: retryStoredOutboxItem, removeOutboxItem: removeStoredOutboxItem, deleteConfirmedSession } = usePendingOutboxActions({
    deviceId, deviceName, sessionId, router, outboxSessionAliveRef,
    setError, setQueueSelectedClientId, t,
    onDeletedUncreatedSession: () => { if (navigation.isFocused()) deferredGoBackOneLevel(); },
  });
  const retryOutboxItem = useCallback((clientId: string) => {
    const localSave = taskLocalOutboxSaves.find(({ record }) => record.item.clientId === clientId);
    if (localSave) {
      const owner = getMobileAuthOwner();
      if (canUseComposer && outboxSessionAliveRef.current === sessionId && deviceIdRef.current === deviceId
        && localSave.record.accountId === owner.accountKey) {
        if (localSave.record.draftHandoff?.detached
          && (!composerDraftHydrated || queueEditingRef.current || messageEditingRef.current)) return;
        setError(null);
        void mobileDurableOutbox.retryLocalSave(localSave, (record, guard) =>
          persistDetachedComposerSend(record, () => {
            guard();
            if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId
              || deviceIdRef.current !== deviceId) throw new Error('OUTBOX_OWNER_CHANGED');
          }, composerDocumentRef.current));
      }
      return;
    }
    const task = getNewSessionCreationTask(sessionId);
    const maintenanceRefused = getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
      && record.item.sessionId === sessionId && record.item.clientId === clientId && isMaintenanceDraft(record));
    if (!maintenanceRefused && task?.enteredWithAttachments && task.deviceId === deviceId && task.firstMessageClientId === clientId) {
      retryNewSessionCreation(sessionId);
    } else retryStoredOutboxItem(clientId);
  }, [sessionId, deviceId, retryStoredOutboxItem, taskLocalOutboxSaves, canUseComposer, composerDraftHydrated]);
  const removeOutboxItem = useCallback((clientId: string) => {
    const localSave = taskLocalOutboxSaves.find(({ record }) => record.item.clientId === clientId);
    if (!localSave) return removeStoredOutboxItem(clientId);
    Alert.alert(t('session.outbox.deleteConfirmTitle'), t('session.outbox.deleteConfirmBody'), [
      { text: t('session.common.cancel'), style: 'cancel' },
      { text: t('session.common.delete'), style: 'destructive', onPress: () => {
        if (mobileDurableOutbox.getLocalSaves().includes(localSave) && localSave.error !== null) {
          const owner = getMobileAuthOwner();
          void discardDetachedComposerSend(sessionId, localSave.record.item.clientId, () => {
            if (!isMobileAuthOwnerCurrent(owner) || owner.accountKey !== localSave.record.accountId) {
              throw new Error('OUTBOX_OWNER_CHANGED');
            }
          }).then(() => {
            mobileDurableOutbox.dismissLocalSave(localSave.record);
            setError(null);
          }).catch((error) => setError(formatRemoteError(error)));
        }
      } },
    ]);
  }, [removeStoredOutboxItem, sessionId, t, taskLocalOutboxSaves]);
  const outboxLeftVersion = useSyncExternalStore(subscribeOutboxLeftInBackground, getOutboxLeftInBackgroundVersion);
  const outboxDisplayItems = useMemo(() => {
    const head = taskOutboxRecords.findIndex((record) => !isDurableOutboxHandedOff(record));
    const entry = creationTask?.enteredWithAttachments && creationTask.deviceId === deviceId ? creationTask : null;
    const items: MobileOutboxDisplayItem[] = taskOutboxRecords.map((record, index) => {
      const item = outboxItems[index]!;
      const maintenanceDraft = isMaintenanceDraft(record);
      const first = !maintenanceDraft && entry?.firstMessageClientId === item.clientId;
      const timelineAnchor = record.timelineAnchor
        ?? (record.creation ? { firstInSession: true as const } : undefined);
      const ownedByCreationNotice = first
        ? entry.status === 'create-failed'
        : !entry && record.state === 'failed' && hasUncreatedHostSession(record);
      return { ...outboxDisplayItem(first ? { ...item,
        phase: entry.status === 'create-failed' ? 'failed' : 'uploading', enqueueError: entry.error } : item),
        ...(maintenanceDraft && { maintenanceDraft: record }),
        sentAt: record.createdAt, pendingDelivery: isPendingDeliveryAfterLeaving(record),
        deliveryAccepted: record.state === 'host-owned' && isDurableOutboxHandedOff(record),
        historyConfirmation: record.historyConfirmation,
        ...(record.historyAnchor ? { historyAnchor: record.historyAnchor } : {}),
        ...(timelineAnchor ? { timelineAnchor } : {}),
        waitingForPrevious: head !== -1 && index > head && !isDurableOutboxHandedOff(record),
        ...(ownedByCreationNotice ? { hideFailureNotice: true } : {}),
        canCancel: !record.historyConfirmation
          && (!hasUncreatedHostSession(record) || canDiscardUncreatedSession(record)) };
    });
    if (entry?.attachmentPreview && !items.some(item => item.clientId === entry.firstMessageClientId)) {
      items.unshift({ ...outboxDisplayItem({ ...entry.attachmentPreview,
        phase: entry.status === 'create-failed' ? 'failed' : 'uploading', enqueueError: entry.error }),
        sentAt: entry.startedAt, pendingDelivery: false, deliveryAccepted: false,
        historyConfirmation: undefined, waitingForPrevious: false,
        ...(entry.status === 'create-failed' ? { hideFailureNotice: true } : {}),
        canCancel: false });
    }
    for (const { record, error } of taskLocalOutboxSaves) {
      if (items.some((item) => item.clientId === record.item.clientId)) continue;
      items.push({
        ...outboxDisplayItem(durableOutboxDisplayItem(record)),
        failed: error !== null,
        errorText: error,
        savingLocally: error === null,
        canCancel: error !== null,
        sentAt: record.createdAt,
        timelineAnchor: record.timelineAnchor,
        pendingDelivery: false,
        deliveryAccepted: false,
        historyConfirmation: undefined,
        waitingForPrevious: false,
      });
    }
    return items;
  }, [taskOutboxRecords, outboxItems, outboxLeftVersion, creationTask, deviceId, taskLocalOutboxSaves]);

  const takeOutboxForSession = (
    targetSessionId: string, _uploads: 'release-to-tray' | 'cancel',
  ): { items: MobileOutboxItem[]; cancelledUploadCount: number } => {
    if (getCurrentMobileOutboxRecords().some((r) => r.item.sessionId === targetSessionId && r.deviceId === deviceId)) {
      throw new Error(t('session.outbox.restoreFailed'));
    }
    return { items: [], cancelledUploadCount: 0 };
  };

  const livePendingSendClientIds = useMemo(() => new Set([
    ...settlingItemsForRender, ...inputProjection.pendingQueue, ...outboxDisplayItems,
    ...(inputProjection.unsentInputs ?? []).map(({ item }) => item),
  ].map((item) => item.clientId)), [settlingItemsForRender, inputProjection.pendingQueue, inputProjection.unsentInputs, outboxDisplayItems]);
  const visiblePendingQueue = useMemo(
    () => inputProjection.pendingQueue.filter((entry) => !isHiddenPendingQueueClientId(entry.clientId)),
    [inputProjection.pendingQueue],
  );
  const pendingSendGroupKeys = useMemo(() => new Set([...livePendingSendClientIds].map(pendingSendItemKey)),
    [livePendingSendClientIds]);
  const projectedSendItems = useMemo(
    () => {
      pruneSentMessageImagePreviews(sentImagePreviewsRef.current, sessionId, livePendingSendClientIds, liveImagePreviewClientIdsRef.current);
      liveImagePreviewClientIdsRef.current = livePendingSendClientIds;
      for (const item of outboxItems) {
        rememberOutboxImagePreviews(sentImagePreviewsRef.current, sessionId, item, livePendingSendClientIds);
      }
      for (const item of [...settlingItemsForRender, ...inputProjection.pendingQueue,
        ...(inputProjection.unsentInputs ?? []).map(({ item }) => item)]) {
        rememberSentAttachmentPreviews(item.clientId, item.files ?? [], () => null);
      }
      const presentationByClientId = new Map<
        string,
        { actions: MobilePendingSendActions; hint: string | null; holdAction: MobilePendingSendHoldAction | null }
      >();
      visiblePendingQueue.forEach((item, index) => {
        const presentation = buildQueueRowPresentation({
          busy: queueBusy,
          item,
          originalIndex: index,
          projection: inputProjection,
          queueLength: visiblePendingQueue.length,
          readOnlyReason: queueAvailabilityReason,
        });
        presentationByClientId.set(item.clientId, {
          actions: presentation.actions,
          hint: presentation.hint,
          holdAction: presentation.holdAction,
        });
      });
      return buildPendingSendItems({
        queue: creationTask?.enteredWithAttachments
          ? inputProjection.pendingQueue.filter(item => item.clientId !== creationTask.firstMessageClientId
            || !outboxDisplayItems.some(outbox => outbox.clientId === item.clientId))
          : inputProjection.pendingQueue,
        unsent: inputProjection.unsentInputs,
        settling: settlingItemsForRender,
        outbox: outboxDisplayItems,
        hiddenClientIds: queueHiddenClientIds,
        sendingClientIds: sendingQueueBadgeClientIds,
        confirmedQueueClientIds: confirmedQueueClientIds(inputProjection, deviceId, connectionEpoch),
        editingClientId: queueEditing?.clientId ?? null,
        steeringClientIds: new Set(inputProjection.steeringQueueClientIds),
        presentationByClientId,
        getImagePreview: getSentImagePreview,
        outboxWaitingFor,
        projection: inputProjection,
      });
    },
    [
      i18nInstance.language,
      getSentImagePreview,
      rememberSentAttachmentPreviews,
      sessionId,
      inputProjection,
      visiblePendingQueue,
      livePendingSendClientIds,
      outboxItems,
      outboxDisplayItems, creationTask,
      outboxWaitingFor,
      queueBusy,
      queueEditing?.clientId,
      queueHiddenClientIds,
      queueAvailabilityReason,
      sendingQueueBadgeClientIds,
      deviceId,
      connectionEpoch,
      settlingItemsForRender,
    ],
  );
  const pendingSendItems = useMemo(
    () => withVoiceSendPreview(projectedSendItems, voiceSendBubble.item),
    [projectedSendItems, voiceSendBubble.item],
  );
  const turnChanges = useMobileTurnChanges({
    deviceId, sessionId, owner: outboxOwner, invoke,
    syncKey: appStateActive && remoteHistoryAvailable ? contentRecoveryKey : null,
    enabled: !!currentSession && !companionChat
      && !isDeviceAccessRevoked && !isScopedPeer(listedSession?.deviceLinkDeviceId),
  });
  const timelineWithTurnChanges = useMemo(
    () => {
      if (companionChat || turnChanges.length === 0) return timelineItems;
      const withChanges = insertMobileTurnChanges(renderWindow.items, turnChanges);
      return isSharedTaskPeer(deviceId) ? withChanges : attachCompanionStartedTasks(withChanges);
    },
    [companionChat, deviceId, renderWindow.items, timelineItems, turnChanges],
  );
  const confirmedViewUserClientIds = historyView.snapshot.ready ? confirmedUserClientIds : undefined;
  const messageListItems = useMemo(
    () => detachedReading ? timelineWithTurnChanges : mergePendingSendItems(timelineWithTurnChanges, pendingSendItems, optimisticClientIds, confirmedViewUserClientIds),
    [detachedReading, timelineWithTurnChanges, pendingSendItems, optimisticClientIds, confirmedViewUserClientIds],
  );
  const { items: messageHistoryItems, control: silentTurnsControl, noteTopics: noteSilentTurnTopics } = useCompanionSilentTurns({
    items: messageListItems,
    hiddenTurnStarts: companionHiddenTurnStarts,
    enabled: foldsCompanionSilentTurns({
      companionChat, shareSelectionActive, deviceId,
      thread: !!(companionEntry.threadRootSessionId || companionEntry.threadRootClientId),
    }),
    scope: companionChatScope(auth.accountGeneration, deviceId, sessionId),
    onScreen: appStateActive && pluginScreenFocused,
    detached: detachedReading,
    accountGeneration: auth.accountGeneration,
    deviceId,
  });
  const preparingActivityPhase = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionLiveActivity(sessionId)?.phase ?? null,
  );
  const preparationKey = pendingSendPreparationKey(pendingSendItems, {
    turnRunning: makerTurnRunning,
    runStatus: remoteSessionRunStatus,
    activityPhase: preparingActivityPhase,
    replyStreaming: currentTurnStreaming,
    blocked: !showComposerActivity || outboxWaitingFor !== null
      || !!remoteSessionRunStatus.reconnectAttempt || !!pendingRecoveryStatus,
  });
  const stoppingAfterUpload = stopPhase !== null && taskOutboxRecords.some((record) => record.uploads.length > 0
    && isDurableOutboxUnsent(record) && sessionStopRequests.isArriving({ deviceId, sessionId }, record.item.clientId));
  const stoppingStatus = stopPhase === null ? null
    : { label: t(stoppingAfterUpload ? 'session.screen.stopAfterUpload' : 'session.screen.stopping'), recoveryAction: true };
  const preparationLabel = preparationKey ? t(preparationKey) : null;
  const canLoadEarlierHistory = (historyView.snapshot.ready ? historyView.snapshot.hasMore : hasOlderMessages && messages.length > 0)
    && !isScheduleDetail;
  const navIndex = useMobileNavIndex({
    settingsOpen: settingsOpen && appStateActive && pluginScreenFocused,
    hasUnloadedHistory: canLoadEarlierHistory || detachedReading,
    isWorker: collab.isWorker || currentSession?.orcaRole === 'worker', companionChat, isScheduleDetail,
    remoteHistoryAvailable, creationBlocksReads, accountGeneration: auth.accountGeneration,
    deviceId, sessionId, clearedAtMs, sideChatBoundary, historyRevision: questionReading.historyRevision,
    readNavIndex: maker.readNavIndex,
  });
  const myQuestions = useMemo(() => mergeLoadedWithIndexedQuestions(navIndex.indexedQuestions, loadedMyQuestions),
    [navIndex.indexedQuestions, loadedMyQuestions]);
  const canLoadEarlierReading = detachedReading ? Boolean(renderHistorySnapshot.hasMore) && !isScheduleDetail : canLoadEarlierHistory;
  const isLoadingEarlierHistory = historyView.snapshot.ready ? historyView.view.isLoadingOlder() : loadingEarlier;
  const isLoadingEarlierReading = detachedReading ? renderHistoryView.isLoadingOlder()
    : isLoadingEarlierHistory;
  const loadEarlierInQuestionReading = useCallback(() => questionReading.loadOlder({
    onHistoryError: error => setHistoryError(error ? formatRemoteError(error) : null),
    onHistoryUnavailable: () => requestSync({ reason: 'manual', replaceMessages: true }),
  }), [questionReading.loadOlder, requestSync]);
  const loadEarlierReading = detachedReading ? loadEarlierInQuestionReading : loadEarlierMessages;
  const loadNewerReading = useCallback(() => questionReading.loadNewer(maker.aroundMessagesByClientId),
    [questionReading.loadNewer, maker]);
  const chasingHiddenHistory = useHiddenHistoryChase({
    scope: `${auth.accountGeneration}:${deviceId}:${sessionId}`,
    enabled: appStateActive && remoteHistoryAvailable && !isScheduleDetail && !detachedReading,
    visibleCount: messageListItems.length,
    canLoadEarlier: canLoadEarlierHistory,
    loading: historyView.snapshot.ready ? historyView.snapshot.loading : loading || loadingEarlier,
    cursor: historyView.snapshot.ready ? historyView.snapshot.nextCursor : oldestLoadedMessageCursor,
  }, () => { void loadEarlierMessages(); });
  const companionDisplay = useCompanionDisplayResource(deviceId, sessionId, companionResource, companionChat);
  usePartnerConversationVisit({
    enabled: liveScreensFocused && appStateActive && companionChat && !isCompanionSubpage && companionResource?.ref.kind === 'bot' && hasRenderedMessages,
    userId: auth.user?.id ?? '',
    deviceId,
    botId: companionResource?.ref.id ?? '',
  });
  const companionWallpaperTargetKey =
    companionChat && companionDisplay?.ref.id
      ? companionWallpaperKey(
          companionDisplay.ref.id,
          deviceId,
          Boolean(
            cloudHomeActor ||
              (cloudHome.supported &&
                cloudHome.actors.some(
                  (actor) => actor.kind === 'bot' && actor.externalId === companionDisplay.ref.id,
                )),
          ),
        )
      : null;
  useFocusedCompanionWallpaper(companionWallpaperTargetKey);
  const [companionSettingsRequest, setCompanionSettingsRequest] = useState<{ sessionId: string; page: 'memory' | 'capabilities'; sequence: number;
  }>();
  const openCompanionSettings = useCallback((page: 'memory' | 'capabilities') => setCompanionSettingsRequest((previous) => ({ sessionId, page, sequence: (previous?.sequence ?? 0) + 1 })), [sessionId]);
  const memoryEntryContext = JSON.stringify([auth.accountGeneration, deviceId, sessionId]);
  const [memoryEntrySelection, setMemoryEntrySelection] = useState<{
    context: string;
    target: MobileMemoryEntryTarget;
  } | null>(null);
  const memoryEntryTarget = memoryEntrySelection?.context === memoryEntryContext ? memoryEntrySelection.target : null;
  useEffect(() => {
    setMemoryEntrySelection(null);
  }, [memoryEntryContext]);
  const openMemoryEntry = useCallback(
    (entry: { key: string; title: string; scope?: 'user' | 'project' }) => {
      if (!deviceId || isSharedTaskPeer(deviceId)) return;
      setMemoryEntrySelection({
        context: memoryEntryContext,
        target: {
          filename: entry.key,
          title: entry.title,
          scope: entry.scope,
          task: currentSession?.workingDir
            ? { workingDir: currentSession.workingDir, remoteHostId: currentSession.remoteHostId ?? null }
            : null,
        },
      });
    },
    [currentSession?.remoteHostId, currentSession?.workingDir, deviceId, memoryEntryContext],
  );
  const routeCompanionSettings = readRouteParam(params.companionSettings);
  const openedCompanionSettings = useRef('');
  useEffect(() => {
    if (routeCompanionSettings !== 'capabilities' || openedCompanionSettings.current === sessionId) return;
    openedCompanionSettings.current = sessionId;
    openCompanionSettings('capabilities');
  }, [routeCompanionSettings, sessionId, openCompanionSettings]);
  const companionWorkingLabel = useCompanionWorkingLabel({ sessionId, deviceId, botId: companionDisplay?.ref.id ?? '',
    active: companionChat && (showComposerActivity || !!pendingRecoveryStatus), messages,
    reconnectAttempt: remoteSessionRunStatus.reconnectAttempt, recoveryLabel: pendingRecoveryStatus?.label });
  const companionAvatarData = companionDisplay?.display.avatar;
  const companionName = companionDisplay ? resolveRemoteText(companionDisplay.display.title, i18nInstance.language) : '';
  const companionOnline = !showCachedHistoryNotice && !remoteUnavailableReason;
  const companionAvatarOnline = status === 'online' && targetAvailableForDispatch !== false;
  const voiceCallState = useMobileVoiceCallState();
  const floatingVoiceTopInset = useMobileVoiceFloatingTopInset();
  const isVoiceCallForThisSession = Boolean(
    sessionId
    && voiceCallState.target
    && voiceCallState.target.deviceId === deviceId
    && voiceCallState.target.sessionId === sessionId
    && voiceCallState.snapshot.phase !== 'idle',
  );
  const messageListTopOverlayHeight =
    topOverlayHeight + (isVoiceCallForThisSession ? 0 : floatingVoiceTopInset);
  const isVoiceCallActiveElsewhere = Boolean(
    voiceCallState.target
    && voiceCallState.snapshot.phase !== 'idle'
    && !isVoiceCallForThisSession,
  );
  const isCompanionVoiceTarget = Boolean(
    companionChat
    && companionDisplay?.ref.id
    && !companionEntry.readOnly
    && !companionEntry.threadRootSessionId,
  );
  const isOrdinarySessionVoiceTarget = Boolean(
    !companionChat
    && sessionId
    && !isScheduleDetail
    && !currentSession?.remoteHostId,
  );
  const canShowVoiceCallButton = Boolean(
    (isCompanionVoiceTarget || isOrdinarySessionVoiceTarget)
    && !isScopedPeer(deviceId)
    && canUseComposer
    && !shareSelectionActive
    && queueEditing === null
    && messageEditing === null
    && !sending
    && !messageEditSubmitting
    && !isVoiceCallForThisSession,
  );
  const handleStartCompanionVoiceCall = () => {
    if (!sessionId || isVoiceCallActiveElsewhere) return;
    if (companionChat) {
      const botId = companionDisplay?.ref.id;
      if (!botId) return;
      playHaptic('commit');
      mobileVoiceCallStore.startCall({
        deviceId,
        deviceName,
        kind: 'companion',
        botId,
        botName: companionName || t('message.voiceCall.companion'),
        sessionId,
      });
      return;
    }
    const taskTitle =
      projectDraftSessionTitle(currentSession?.title, '')
      || 'Cindy';
    playHaptic('commit');
    mobileVoiceCallStore.startCall({
      deviceId,
      deviceName,
      kind: 'session',
      botName: taskTitle,
      sessionId,
    });
  };
  useLayoutEffect(() => {
    if (!liveScreensFocused || !sessionId || !isVoiceCallForThisSession) return;
    return mobileVoiceCallStore.registerInlineOwner(deviceId, sessionId);
  }, [deviceId, isVoiceCallForThisSession, liveScreensFocused, sessionId]);
  const hasPendingQuestions = (pendingQuestionIds?.size ?? 0) > 0;
  useEffect(() => {
    if (!sessionId || !isVoiceCallForThisSession) return;
    mobileVoiceCallStore.setQuestionBridge(deviceId, sessionId, hasPendingQuestions);
    return () => {
      mobileVoiceCallStore.setQuestionBridge(deviceId, sessionId, false);
    };
  }, [deviceId, hasPendingQuestions, isVoiceCallForThisSession, sessionId]);
  const companionPortrait = useMemo(() => createCompanionPortrait({
    avatar: companionAvatarData, deviceId, name: companionName, online: companionAvatarOnline,
  }),
  [companionAvatarData?.kind, companionAvatarData?.value, companionAvatarData?.color, companionAvatarData?.fallbackText,
    companionName, companionAvatarOnline, deviceId]);
  const companionReplyAvatar = useMemo(() => companionChat ? companionPortrait(COMPANION_AVATAR_SIZE) : undefined,
    [companionChat, companionPortrait]);
  const companionThreadAvatar = useMemo(() => companionPortrait(iconSize.lg), [companionPortrait]);
  const companionThreadOptions = { deviceId, deviceName, sessionId,
    botId: companionDisplay?.ref.id ?? '', avatar: companionThreadAvatar,
    enabled: companionChat && !companionEntry.readOnly && !companionEntry.threadRootSessionId, controlsReady: companionEntry.ready };
  const companionThreadRoot = companionEntry.threadRootSessionId ? (
    <CompanionThreadRoot
    deviceId={deviceId} rootSessionId={companionEntry.threadRootSessionId} rootClientId={companionEntry.threadRootClientId}
    companionName={companionName} enabled={companionEntry.ready} />
  ) : undefined;
  const showCompanionReplyTargets = useCompanionReplyTargetPreference();
  const pendingReplyScope = companionReplyQuoteScope(deviceId, sessionId);
  const pendingCompanionReplyQuote = usePendingCompanionReplyQuote(companionChat && sessionId ? pendingReplyScope : null);
  const companionQuoteNames = useMemo(() => ({ owner: t('message.renderer.you'), companion: companionName }), [companionName, t]);
  const companionQuoteOptions = useMemo<CompanionQuoteOptions | undefined>(() =>
      companionChat && sessionId ? {
    names: companionQuoteNames,
    showReplyTargets: showCompanionReplyTargets,
    onQuote: (quote) => {
      setPendingCompanionReplyQuote(pendingReplyScope, quote);
      requestAnimationFrame(() => composerInputRef.current?.focus());
    },
    onLocate: (clientId) => router.setParams({ focusClientId: clientId, focusRequestKey: String(Date.now()) }),
  } : undefined, [companionChat, companionQuoteNames, pendingReplyScope, router, sessionId, showCompanionReplyTargets]);
  const pendingCompanionQuoteOriginal = useMemo(() => {
    const clientId = pendingCompanionReplyQuote?.clientId;
    if (!clientId) return undefined;
    for (const entry of messageListItems) {
      if (entry.type === 'message' && (entry.message.source.clientId || entry.message.source.id) === clientId) return entry.message;
    }
    return undefined;
  }, [messageListItems, pendingCompanionReplyQuote?.clientId]);
  const companionInteractionIdentity = useMemo(() => companionChat && companionName
    ? { name: companionName, avatar: companionPortrait(COMPANION_AVATAR_SIZE) } : null,
  [companionChat, companionName, companionPortrait]);
  const pluginSourceMessages = useStableValue(
    useMemo(() => companionChat ? companionPluginSourceMessages(projectedMessages) : EMPTY_MESSAGES,
      [companionChat, projectedMessages]),
    sameArrayIdentity,
  );
  const companionPluginInvocations = useMemo(() => companionChat ? collectCompanionPluginInvocations(pluginSourceMessages) : undefined,
    [companionChat, pluginSourceMessages]);
  const companionWorkGroupLabel = companionChat && activePendingKind
    ? t(`devices.presentation.sessionList.preview.${activePendingKind === 'permission' ? 'permission'
      : activePendingKind === 'ask_user_question' ? 'answer'
      : activePendingKind === 'plan_review' ? 'planReview' : 'attention'}`)
    : companionWorkingLabel;
  const companionItemsStructureKey = companionChat ? messageHistoryItems.map((item) => item.key).join('\u0000') : null;
  const messageListStructureKey = useMemo(
    () => ({}),
    [pendingSendItems, renderItemsStructureKey, optimisticClientIds, companionItemsStructureKey, turnChanges],
  );
  const shareExpandableBlockIds = useMemo(
    () =>
      shareSelectionActive ? collectConversationShareBlockIds(messageListItems) : [],
    [messageListItems, shareSelectionActive],
  );
  const shareExpansionSnapshot = useFoldableExpandedBlocksSnapshot(shareExpandableBlockIds);
  const viewerAccountId = auth.user?.id;
  const shareMessages = useMemo(() => {
    if (!shareSelectionActive) return [];
    return collectConversationShareMessages(
      messageListItems,
      isFoldableBlockExpanded,
      (message) => isOwnUserBubble(message, { accountId: viewerAccountId, remoteDeviceId: deviceId }),
      companionChat,
    );
  }, [
    companionChat,
    deviceId,
    i18nInstance.language,
    messageListItems,
    shareExpansionSnapshot,
    shareSelectionActive,
    viewerAccountId,
  ]);
  const shareMessageById = useMemo(
    () => new Map(shareMessages.map((message) => [message.clientId, message])),
    [shareMessages],
  );
  const allShareableIds = useMemo(
    () => shareMessages.map((message) => message.clientId),
    [shareMessages],
  );
  useEffect(() => {
    if (!shareSelectionActive) return;
    const exposedSelectedIds = shareSelectionStore.getSelectedIdsInOrder(allShareableIds);
    if (exposedSelectedIds.length === shareSelectionStore.count()) return;
    shareSelectionStore.setSelection(exposedSelectedIds);
  }, [allShareableIds, shareSelectionActive]);
  const selectedShareMessages = useMemo(() => {
    if (!shareSelectionActive) return [];
    return shareSelectionStore
      .getSelectedIdsInOrder(allShareableIds)
      .map((clientId) => shareMessageById.get(clientId))
      .filter((message): message is ConversationShareMessage => message !== undefined);
  }, [allShareableIds, shareMessageById, shareSelectionActive, shareSelectionRevision]);
  const { preference: userBubblePreference } = useUserBubbleAppearance();
  const userBubbleColors = useMemo(
    () => resolveMobileUserBubbleColors(userBubblePreference, mode, colors),
    [colors, mode, userBubblePreference],
  );
  const conversationShareWidth = buildConversationShareContentWidth(detailViewport);
  const conversationShareColors = useMemo<ConversationShareWebViewColors>(() => ({
    success: colors.statusDone, warning: colors.warningFg, danger: colors.statusError,
    background: colors.surface,
    border: colors.border,
    ownUserBubble: userBubbleColors,
    codeSurface: colors.chatCodeSurface,
    inlineCode: colors.chatInlineCodeText,
    surfaceChip: colors.surfaceChip,
    surfaceElevated: colors.surfaceElevated,
    syntax: {
      comment: colors.syntaxComment,
      function: colors.syntaxFunction,
      keyword: colors.syntaxKeyword,
      number: colors.syntaxNumber,
      property: colors.syntaxProperty,
      string: colors.syntaxString,
    },
    textPrimary: colors.textPrimary,
    textSecondary: colors.textSecondary,
    textTertiary: colors.textTertiary,
    dark: mode === 'dark',
  }), [colors, mode, userBubbleColors]);
  const chatFilePathOrigin = useMemo(() => {
    const workdir = currentSession?.workingDir?.trim();
    return deviceId && workdir ? { deviceId, sessionId, workdir } : null;
  }, [currentSession?.workingDir, deviceId, sessionId]);
  const snapshotShareRichValues = useCallback((message: ConversationShareMessage) => snapshotRichAnswerValues(message.body, {
    userId: auth.user?.id,
    origin: chatFilePathOrigin,
    messageKey: message.richStateKey ?? message.clientId,
  }), [auth.user?.id, chatFilePathOrigin]);
  const shareImages = useConversationShareImages(selectedShareMessages, resolveRemoteMedia, {
    contentWidth: conversationShareWidth,
    snapshotRichValues: snapshotShareRichValues,
    workdir: currentSession?.workingDir ?? undefined,
    remoteHostId: currentSession?.remoteHostId ?? undefined,
    sessionId,
  });
  const enterShareSelection = useCallback((clientId: string) => {
    Keyboard.dismiss();
    shareSelectionStore.enter(sessionId, clientId);
  }, [sessionId]);
  const cancelShareSelection = useCallback(() => {
    shareOperationSeqRef.current += 1;
    shareImages.cancel();
    setConversationShareBusyTarget(null);
    shareSelectionStore.exit();
  }, [shareImages.cancel]);
  const exportConversationSharePng = async () => {
    const messages = await shareImages.prepare();
    if (messages.length === 0) throw new Error('conversation share selection changed');
    const nativeShareAssetsReady = Boolean(
      nativeConversationShareAvailable
      && shareCharacterSrc
      && shareLogoSrc
      && shareLogoModeRef.current === mode,
    );
    if (nativeShareAssetsReady) {
      try {
        const nativeBase64 = await renderConversationShareHtmlToPng({
          html: await buildConversationShareHtmlAsync({
            allShareableIds,
            characterSrc: shareCharacterSrc ?? undefined,
            colors: conversationShareColors,
            contentWidth: conversationShareWidth,
            logoSrc: shareLogoSrc ?? undefined,
            selectedMessages: messages,
          }),
          width: conversationShareWidth,
        });
        if (nativeBase64) {
          console.info('[conversation-share] native webview export succeeded');
          return nativeBase64;
        }
      } catch (error) {
        console.warn('[conversation-share] native webview export failed; falling back to svg', error);
      }
    }
    const svg = conversationShareSvgRef.current;
    if (!svg) throw new Error('conversation share svg renderer is unavailable');
    return svg.exportPng();
  };
  const shareSelectedConversation = async () => {
    if (
      conversationShareBusy
      || !shareSelectionActive
      || selectedShareMessages.length === 0
    ) return;
    const operationSeq = shareOperationSeqRef.current + 1;
    shareOperationSeqRef.current = operationSeq;
    const operationSelectionRevision = shareSelectionRevisionRef.current;
    const isShareOperationActive = () =>
      shareOperationSeqRef.current === operationSeq
      && shareSelectionActiveRef.current
      && shareSelectionRevisionRef.current === operationSelectionRevision;
    let localUri: string | null = null;
    let shareCompleted = false;
    let restoreShareSelection: (() => boolean) | undefined;
    setConversationShareBusyTarget('image');
    try {
      await cleanupConversationSharePngTemps();
      if (!isShareOperationActive()) return;
      const base64 = await exportConversationSharePng();
      if (!isShareOperationActive()) return;
      localUri = await writeConversationSharePngTemp(base64);
      if (!isShareOperationActive()) return;
      if (!localUri) throw new Error(t('session.screen.shareNoLocalImage'));
      const sharing = await import('expo-sharing');
      if (!isShareOperationActive()) return;
      restoreShareSelection = shareSelectionStore.exitForShare();
      await sharing.shareAsync(localUri, { mimeType: 'image/png' });
      shareCompleted = true;
    } catch (error) {
      if (shareOperationSeqRef.current !== operationSeq) return;
      if (restoreShareSelection ? !restoreShareSelection() : !isShareOperationActive()) return;
      console.warn('[conversation-share] failed to generate or open share image', error);
      Alert.alert(t('session.screen.shareFailedTitle'), t('session.screen.shareImageFailed'));
    } finally {
      if (!shareCompleted && localUri) await deleteConversationSharePngTemp(localUri);
      if (shareOperationSeqRef.current === operationSeq) setConversationShareBusyTarget(null);
    }
  };
  const shareSelectedConversationMarkdown = async () => {
    if (
      conversationShareBusy
      || !shareSelectionActive
      || selectedShareMessages.length === 0
    ) return;
    const owner = getMobileAuthOwner();
    if (owner.switching || !isMobileAuthOwnerCurrent(owner)) return;
    const selectedIdSet = new Set(
      shareSelectionStore.getSelectedIdsInOrder(allShareableIds),
    );
    if (selectedIdSet.size === 0) return;
    const operationSessionId = sessionId;
    const operationSeq = shareOperationSeqRef.current + 1;
    shareOperationSeqRef.current = operationSeq;
    const operationSelectionRevision = shareSelectionRevisionRef.current;
    const isShareContextCurrent = () =>
      shareOperationSeqRef.current === operationSeq
      && outboxSessionAliveRef.current === operationSessionId
      && !owner.switching
      && isMobileAuthOwnerCurrent(owner);
    const isShareOperationActive = () =>
      isShareContextCurrent()
      && shareSelectionActiveRef.current
      && shareSelectionRevisionRef.current === operationSelectionRevision;
    const userLabel = t('message.renderer.you');
    const assistantLabel = companionChat && companionName ? companionName : 'Cindy';
    const unnamedTitle = t('session.menu.unnamedTitle');
    const sessionTitle = projectDraftSessionTitle(currentSession?.title, unnamedTitle);
    const fullMessages = collectConversationShareMessages(
      messageListItems,
      isFoldableBlockExpanded,
      (message) => isOwnUserBubble(message, { accountId: viewerAccountId, remoteDeviceId: deviceId }),
      companionChat,
      {
        preserveFullContent: true,
        resolveAuthorName: (message) => {
          if (message.kind === 'assistant') return assistantLabel;
          if (message.sharedAuthorName) return message.sharedAuthorName;
          if (message.hookSource?.senderName) return message.hookSource.senderName;
          return userLabel;
        },
      },
    )
      .filter((message) => selectedIdSet.has(message.clientId))
      .map((message) => {
        const richValues = snapshotShareRichValues(message);
        return richValues ? { ...message, richValues } : message;
      });
    if (fullMessages.length === 0) return;
    const listSeparator = t('message.pluginInvocation.listSeparator');
    const content = formatConversationShareMarkdown(fullMessages, {
      title: sessionTitle,
      fallbackTitle: unnamedTitle,
      userLabel,
      assistantLabel,
      formatAttachments: (names) =>
        t('message.actions.attachmentsPrefix', { names: names.join(listSeparator) }),
    });
    const filename = buildConversationShareMarkdownFilename(sessionTitle, unnamedTitle);
    await runConversationMarkdownShare({
      content,
      filename,
      isOperationActive: isShareOperationActive,
      isContextCurrent: isShareContextCurrent,
      exitForShare: () => shareSelectionStore.exitForShare(),
      onBusyChange: (busy) => {
        if (busy) setConversationShareBusyTarget('markdown');
        else if (shareOperationSeqRef.current === operationSeq) setConversationShareBusyTarget(null);
      },
      onError: (error) => {
        if (error instanceof ConversationShareMarkdownWriteError) {
          console.warn('[conversation-share] failed to prepare share markdown', {
            stage: error.stage,
            code: error.code,
          });
        } else {
          console.warn('[conversation-share] failed to open share markdown', {
            code: classifyConversationShareMarkdownErrorCode(error),
          });
        }
        Alert.alert(t('session.screen.shareFailedTitle'), t('session.screen.shareMarkdownFailed'));
      },
    });
  };
  async function send(options: {
    draftOverride?: string;
    documentOverride?: ComposerDocument;
    independentText?: string;
    messageEditResend?: boolean;
    voiceDictation?: boolean;
    lateRefinement?: LateVoiceRefinement;
    clientId?: string;
  } = {}) {
    const clickedAt = Date.now();
    const independent = options.independentText !== undefined;
    let messageAccepted = false;
    const cancellationPending = () => getCurrentMobileOutboxRecords().some(record => record.deviceId === deviceId
      && record.item.sessionId === sessionId && record.cancelRequested && hasUncreatedHostSession(record));
    if (cancellationPending()) return;
    if (messageEditSubmittingRef.current && !options.messageEditResend) return;
    if (!composerDraftHydrated) return;
    if (boundByokNeedsReselection) {
      setError(t('session.common.boundByokReselect'));
      setModelSheetOpen(true);
      return;
    }
    if (
      !independent && voiceState === 'listening' &&
      options.draftOverride === undefined &&
      options.documentOverride === undefined
    ) {
      Keyboard.dismiss();
      await finishVoiceRecording({ sendAfterTranscribe: true });
      return;
    }
    if (!independent && messageEditingRef.current) {
      await submitMessageEdit(options.documentOverride ?? (options.draftOverride === undefined
        ? undefined
        : reconcileComposerProjectedText(composerDocumentRef.current, options.draftOverride)));
      return;
    }
    if (sendInFlightRef.current || sending) return;
    sendInFlightRef.current = true;
    const sendClientId = options.clientId ?? createOutboxClientId();
    sendingClientIdRef.current = sendClientId;
    setSending(true);
    setSendingMessage(!queueEditingRef.current && !options.messageEditResend
      && (independent || !composerDocumentProjectedText(composerDocumentRef.current).trimStart().startsWith('/')));
    sessionStopRequests.yieldToNewSend({ deviceId, sessionId });
    const messageWorkLease = remoteSessionStore.acquireSessionMessageWork(sessionId, true);
    const ownerAtSend = getMobileAuthOwner();
    let finishHandoff = !independent && !options.messageEditResend ? beginSendHandoff() : undefined;
    let releaseEarlyBackgroundSend: (() => void) | undefined;
    let keepScreenForFeedback = false;
    try {
    const resourceCollectionId = readRouteParam(params.resourceCollectionId);
    const resourceId = readRouteParam(params.resourceId);
    const resourceRefAtSend = readRouteParam(params.resourceKind) === 'bot' && resourceCollectionId && resourceId
      ? { collectionId: resourceCollectionId, kind: 'bot', id: resourceId } : undefined;
    if (resourceRefAtSend?.collectionId === 'teammates' && Platform.OS === 'ios'
      && mobileDurableOutbox.getLocalSaves().some(({ record }) => record.accountId === ownerAtSend.accountKey
        && record.deviceId === deviceId && record.item.sessionId === sessionId)) {
      setError(t('message.queue.waitingForPrevious'));
      return;
    }
    let visibleDocument: ComposerDocument | undefined;
    const inputAtSend = composerInputRef.current;
    const draftAtClick = (inputAtSend?.captureDraftForSend || inputAtSend?.captureDraftDetachForSend)
      && composerDocumentRef.current;
    const freezePlainTeammateDraft = draftAtClick && resourceRefAtSend?.collectionId === 'teammates' && Platform.OS === 'ios'
      && !independent && !options.messageEditResend && !options.voiceDictation
      && options.documentOverride === undefined && options.draftOverride === undefined
      && !queueEditingRef.current && attachmentsRef.current.length === 0 && getPendingUploadCount() === 0
      && (runtimeOptions?.planModeSupported === true || permissionModeOrAsk(currentSession?.permissionMode) !== 'plan')
      && !hasPastePlaceholders() && !getPendingCompanionReplyQuote(pendingReplyScope)
      && !voiceDictationMarks.has(voiceDictationScope())
      && !readRouteParam(params.resourceThreadRootSessionId) && !readRouteParam(params.resourceThreadRootClientId)
      && draftAtClick.nodes.every(node => node.type === 'text' && !node.slashCommand);
    const plainTextAtClick = freezePlainTeammateDraft && draftAtClick ? composerDocumentProjectedText(draftAtClick).trim() : '';
    const captureWebDraft = freezePlainTeammateDraft && !plainTextAtClick.startsWith('/')
      ? inputAtSend?.captureDraftForSend : undefined;
    let detachDraftAtClick = !captureWebDraft && draftAtClick && plainTextAtClick && !plainTextAtClick.startsWith('/')
      ? inputAtSend?.captureDraftDetachForSend?.(draftAtClick, clickedAt)
      : undefined;
    if (!independent && options.documentOverride === undefined && options.draftOverride === undefined && !inputAtSend) {
      keepScreenForFeedback = true;
      Alert.alert(t('session.screen.operationFailed'), t('session.screen.inputSyncFailed'));
      return;
    }
    let reservedClientId = options.clientId;
    if (finishHandoff && canUseComposer && currentSession && deviceId
      && status !== 'stopped' && holdBackgroundConnection && !queueEditingRef.current) {
      reservedClientId ??= sendClientId;
      releaseEarlyBackgroundSend = beginOutboxBackgroundSend({
        accountId: ownerAtSend.accountKey, deviceId, item: { sessionId, clientId: reservedClientId },
      }, holdBackgroundConnection, beginBackgroundWork);
    }
    let detachWebDraftAtClick: ((onLateDetach?: (outcome: ComposerLateDraftDetachOutcome) => void) => Promise<ComposerDraftDetachOutcome>) | undefined;
    if (detachDraftAtClick) {
      visibleDocument = draftAtClick;
    } else if (!independent && options.documentOverride === undefined && options.draftOverride === undefined
      && (captureWebDraft || inputAtSend?.flushDocument)) {
      const queueEditAtFlush = queueEditingRef.current;
      const flushScopeAlive = () => isMobileAuthOwnerCurrent(ownerAtSend)
        && outboxSessionAliveRef.current === sessionId && deviceIdRef.current === deviceId
        && !cancellationPending()
        && composerInputRef.current === inputAtSend && queueEditingRef.current === queueEditAtFlush;
      try {
        if (captureWebDraft) {
          const captured = await captureWebDraft(clickedAt, flushScopeAlive);
          visibleDocument = captured.document;
          detachDraftAtClick = captured.detach;
          detachWebDraftAtClick = captured.detachWithOutcome;
        } else {
          visibleDocument = await inputAtSend?.flushDocument?.(flushScopeAlive);
        }
      } catch {
        keepScreenForFeedback = true;
        if (flushScopeAlive()) Alert.alert(t('session.screen.operationFailed'), t('session.screen.inputSyncFailed'));
        return;
      }
      if (!flushScopeAlive()) return;
    }
    const commandsAtSend = slashCommandsRef.current;
    const documentAtSend = independent ? textComposerDocument(options.independentText!) : (options.documentOverride
      ?? (options.draftOverride === undefined
        ? (visibleDocument ?? composerDocumentRef.current)
            : reconcileComposerProjectedText(composerDocumentRef.current, options.draftOverride,
              )));
    const visibleDraft = composerDocumentProjectedText(documentAtSend);
    const body = visibleDraft.trim();
    const serializedAtSend = serializeComposerDocument(documentAtSend);
    const queueEditAtSendStart = independent ? null : queueEditingRef.current;
    const queueEditSubmission = queueEditAtSendStart
      ? resolveQueueEditTextSubmission(queueEditAtSendStart.textState, documentAtSend)
      : null;
    const queueEditPreservesEncodedQuotes = queueEditSubmission?.quotesEncoded === true;
    const text = queueEditSubmission?.text ?? serializedAtSend.text;
    const quotesEncodedAtSend = queueEditSubmission?.quotesEncoded ?? serializedAtSend.quotesEncoded;
    let agentReferencesAtSend = queueEditSubmission?.agentReferences ?? serializedAtSend.agentReferences;
    const pastedTextRangesAtSend = queueEditSubmission?.pastedTextRanges ?? serializedAtSend.pastedTextRanges;
    const slashCommandRangesAtSend = independent ? [] : (queueEditSubmission?.slashCommandRanges ?? serializedAtSend.slashCommandRanges);
    const voiceDictationScopeAtSend = voiceDictationScope();
    const voiceDictationAtSend = !independent
      && (options.voiceDictation ?? voiceDictationMarks.has(voiceDictationScopeAtSend));
    if (!canUseComposer || cancellationPending()) {
      if (options.documentOverride) applyComposerDocument(options.documentOverride);
      else if (options.draftOverride !== undefined) setComposerDraft(options.draftOverride);
      return;
    }
    if (
      (!text && attachments.length === 0 && pendingUploads.length === 0) ||
      !deviceId
    ) {
      if (options.documentOverride) applyComposerDocument(options.documentOverride);
      return;
    }
    if (!currentSession) {
      keepScreenForFeedback = true;
      setError(t('session.screen.sessionNotFoundResync'));
      if (options.documentOverride) applyComposerDocument(options.documentOverride);
      return;
    }
    cancelRouteFocusJump();
    exitQuestionReading();
    const collapseComposerAfterSend = () => {
      setComposerVoiceHoldArmed(false);
      composerInputRef.current?.blur();
      Keyboard.dismiss();
    };
    const connectionDispatchBlockedAtSend = outboxConnectionBlockedNow();
    invalidateHistoryRecoveryNavigation();
    if (!connectionDispatchBlockedAtSend) setError(null);
    const outboxEligible = !queueEditAtSendStart;
    const replyQuoteAtSend = outboxEligible && !independent ? (getPendingCompanionReplyQuote(pendingReplyScope) ?? undefined)
          : undefined;
    const uploadsInFlight = outboxEligible && !independent ? getPendingUploadCount() : 0;
    const willHaveAttachments = !independent && (attachmentsRef.current.length > 0 || uploadsInFlight > 0);
    const earlyLocalCommand = independent || options.messageEditResend || willHaveAttachments ? null : parseMobileLocalSystemCommand(body);
    const pendingSkillAtSend = pendingSkillSelectionRef.current;
    const parsedDesktopCommandAtSend = independent || options.messageEditResend ? null : parseMobileDesktopCommand(body, commandsAtSend);
    const eligibleDesktopCommand = willHaveAttachments && !['goal', 'side'].includes(parsedDesktopCommandAtSend?.name ?? '')
      ? null : parsedDesktopCommandAtSend;
    const earlyDesktopCommand =
      eligibleDesktopCommand
      && pendingSkillAtSend?.sid === sessionId
      && pendingSkillAtSend.name === eligibleDesktopCommand.name
        ? null
        : eligibleDesktopCommand;
    if (finishHandoff && (!outboxEligible || earlyDesktopCommand || earlyLocalCommand || willHaveAttachments || hasPastePlaceholders())) {
      if (finishHandoff()) return;
      finishHandoff = undefined;
    }
    if (outboxEligible && earlyDesktopCommand?.name === 'side') {
      if (!canUseSideChats) { setError(t('session.sideChat.unavailable')); return; }
      if (willHaveAttachments || hasAttachmentInput()) { setError(t('session.sideChat.commandAttachments')); return; }
      collapseComposerAfterSend();
      const child = await createSideChat(undefined, buildMobileSideChatDraft(documentAtSend));
      if (!child) return;
      if (composerDocumentsEqual(composerDocumentRef.current, documentAtSend)) {
        applyComposerDocument(normalizeComposerDocument({ version: 1, nodes: [] }));
      }
      openSideChat(child);
      return;
    }
    if (outboxEligible && earlyDesktopCommand?.name === 'goal') {
      if (willHaveAttachments) {
        setError(t('session.screen.goalCommandAttachments'));
        return;
      }
      if (isRemoteSessionMissing(readSessionRowNow())) {
        setError(t('session.screen.commandWaitsForSession'));
        return;
      }
      if (goalBusy) return;
      collapseComposerAfterSend();
      const commandOwner = getMobileAuthOwner();
      const commandScopeAlive = () => isMobileAuthOwnerCurrent(commandOwner)
        && outboxSessionAliveRef.current === sessionId && deviceIdRef.current === deviceId;
      setGoalBusy(true);
      setGoalError(null);
      try {
        const result = await executeMobileGoalCommand(earlyDesktopCommand.args, sessionId, maker.goal);
        if (!commandScopeAlive()) return;
        if (result.status !== undefined) remoteSessionStore.setGoalStatus(sessionId, result.status);
        if (result.command.action === 'set') {
          setGoalRestore(null);
          router.setParams({ goalObjective: undefined, goalLimits: undefined, goalError: undefined });
        }
        if (result.command.action === 'open-dialog') {
          setContextSheetView('goal');
          setContextSheetOpen(true);
        }
        if (composerDocumentsEqual(composerDocumentRef.current, documentAtSend)) {
          applyComposerDocument(normalizeComposerDocument({
            version: 1, nodes: documentAtSend.nodes.filter((node) => node.type === 'quote'),
          }));
        }
      } catch (err) {
        if (!commandScopeAlive()) return;
        const message = humanizeRemoteError(err);
        setGoalError(message);
        setError(message);
      } finally {
        if (commandScopeAlive()) setGoalBusy(false);
      }
      return;
    }
    const sessionAtSend = readSessionRowNow() ?? currentSession;
    const blockedModel = canConfigureSessionModel && !earlyLocalCommand && !earlyDesktopCommand
      && blockedSessionModelAtSend(sessionAtSend, deviceId, composerDeviceProviders.retainedCatalog, composerDeviceProviders.pendingCatalog,
        remoteRetainedCatalog, remotePendingCatalog);
    if (blockedModel) {
      keepScreenForFeedback = true;
      setError(blockedModel.reason === 'hidden'
        ? t('session.common.modelHiddenReselect', { model: blockedModel.modelId }) : t('models.picker.loadingDefault'));
      setModelSheetAgentKind(blockedModel.agent);
      setModelSheetOpen(true);
      sendInFlightRef.current = false;
      setSending(false);
      if (options.documentOverride) applyComposerDocument(options.documentOverride);
      else if (options.draftOverride !== undefined) setComposerDraft(options.draftOverride);
      return;
    }
    if (
      commandNeedsRemoteSession(earlyLocalCommand, earlyDesktopCommand)
      && (isRemoteSessionMissing(readSessionRowNow()) || connectionDispatchBlockedAtSend || !companionEntry.ready)
    ) {
      setError(t(isRemoteSessionMissing(readSessionRowNow())
        ? 'session.screen.commandWaitsForSession' : 'session.screen.sessionNotSyncedRetry'));
      sendInFlightRef.current = false;
      setSending(false);
      return;
    }
    const rawSessionRefsAtSend = outboxEligible && !earlyLocalCommand && !earlyDesktopCommand
      ? extractMobileSessionReferences(text, remoteSessionStore.getSessionDeviceId)
      : [];
    const dispatchBlockedAtSend = outboxDispatchBlockedNow();
    const legacyPlanRequiresLiveDispatch = outboxEligible
      && !earlyLocalCommand
      && !earlyDesktopCommand
      && runtimeOptions?.planModeSupported !== true
      && permissionModeOrAsk((readSessionRowNow() ?? currentSession).permissionMode) === 'plan';
    if (legacyPlanRequiresLiveDispatch && (
      dispatchBlockedAtSend || outboxRef.current.length > 0
    )) {
      sendInFlightRef.current = false;
      setSending(false);
      return;
    }
    const useDurableOutbox = outboxEligible && !earlyLocalCommand && !earlyDesktopCommand && !legacyPlanRequiresLiveDispatch;
    const keepsTeammateComposerFocused = !independent && !options.messageEditResend
      && useDurableOutbox && resourceRefAtSend?.collectionId === 'teammates'
      && Platform.OS === 'ios' && !!text && !willHaveAttachments && !hasPastePlaceholders()
      && !voiceDictationAtSend && !replyQuoteAtSend
      && !readRouteParam(params.resourceThreadRootSessionId) && !readRouteParam(params.resourceThreadRootClientId)
      && documentAtSend.nodes.every((node) => node.type === 'text' && !node.slashCommand);
    const detachTeammateDraft = keepsTeammateComposerFocused
      ? detachDraftAtClick ?? inputAtSend?.captureDraftDetachForSend?.(documentAtSend, clickedAt)
        ?? (inputAtSend?.detachDraftForSend ? () => inputAtSend.detachDraftForSend!(documentAtSend) : undefined)
      : undefined;
    if (keepsTeammateComposerFocused) setComposerVoiceHoldArmed(false);
    else if (!independent && !options.messageEditResend) collapseComposerAfterSend();
    if (!useDurableOutbox && finishHandoff) {
      if (finishHandoff()) return;
      finishHandoff = undefined;
    }
    const outboxClientId = useDurableOutbox ? reservedClientId ?? sendClientId : undefined;
    setSendingMessage(useDurableOutbox);
    const planModeAtSend = runtimeOptions?.planModeSupported === true
      ? (readSessionRowNow() ?? currentSession).planModeEnabled === true
      : undefined;
    if (
      useDurableOutbox
      && !dispatchBlockedAtSend
      && outboxRef.current.length === 0
      && !remoteSessionRunning
      && !currentTurnStreaming
      && !isRemoteSessionMissing(readSessionRowNow())
    ) {
      let leftBeforeRebalance = false;
      let rearmAfterRebalance = false;
      await offerMobileSessionRebalance({
        invoke,
        hostDeviceId: deviceId,
        sessionId,
        clientId: outboxClientId!,
        beforeWait: () => {
          if (!finishHandoff) return true;
          rearmAfterRebalance = true;
          if (finishHandoff()) {
            leftBeforeRebalance = true;
            return false;
          }
          finishHandoff = undefined;
          return true;
        },
        ask: askMobileSessionRebalance,
      });
      if (leftBeforeRebalance || outboxSessionAliveRef.current !== sessionId || !isMobileAuthOwnerCurrent(ownerAtSend)
        || cancellationPending()) return;
      if (rearmAfterRebalance && !willHaveAttachments && !hasPastePlaceholders()) {
        finishHandoff = beginSendHandoff();
      }
    }
    if (!independent) {
      pendingSkillSelectionRef.current = null;
      dismissPromptRecommendation();
    }
    if (outboxEligible && !earlyLocalCommand && !earlyDesktopCommand) taskAutoArchive.cancelPending(sessionId);
    const documentBeforeSend = documentAtSend;
    const documentAfterOptimisticClear =
      outboxEligible && (earlyLocalCommand || earlyDesktopCommand)
        ? normalizeComposerDocument({
            version: 1,
            nodes: documentAtSend.nodes.filter((node) => node.type === 'quote'),
          })
        : emptyComposerDocument();
    const capturedDraftRecoveryItem = (): MobileRecoverableDraftItem => ({
      text,
      quotesEncoded: quotesEncodedAtSend,
      agentReferences: agentReferencesAtSend,
      pastedTextRanges: pastedTextRangesAtSend,
      slashCommandRanges: slashCommandRangesAtSend ?? [],
    });
    let directDraftCleared = false;
    let queueEditDraftRestored = false;
    const restoreDraftAfterFailure = () => {
      if (independent) return;
      if (queueEditAtSendStart) {
        if (queueEditDraftRestored
          || queueEditingRef.current !== queueEditAtSendStart) return;
        queueEditDraftRestored = true;
        let restoredDocument = composerDocumentRef.current;
        if (directDraftCleared) {
          restoredDocument = normalizeComposerDocument({
            version: 1,
            nodes: [
              ...documentBeforeSend.nodes,
              ...(composerDocumentHasContent(documentBeforeSend) && composerDocumentHasContent(restoredDocument)
                ? [{ type: 'text' as const, text: '\n\n' }] : []),
              ...restoredDocument.nodes,
            ],
          });
          composerInputRef.current?.applyDocumentAndSetSelection(
            restoredDocument, composerDocumentProjectedText(restoredDocument).length,
          );
        }
        applyComposerDocument(restoredDocument, queueEditAtSendStart.resumed ? { persist: false } : undefined);
        if (voiceDictationAtSend) voiceDictationMarks.mark(voiceDictationScopeAtSend);
        return;
      }
      if (composerDocumentsEqual(composerDocumentRef.current, documentAfterOptimisticClear)) {
        applyComposerDocument(documentBeforeSend);
        if (voiceDictationAtSend) voiceDictationMarks.mark(voiceDictationScopeAtSend);
      }
    };
    const restoreDirectSendDraftAfterFailure = () => {
      if (independent) return;
      if (
        !legacyPlanRequiresLiveDispatch
        || composerDocumentsEqual(composerDocumentRef.current, documentAfterOptimisticClear)
      ) {
        restoreDraftAfterFailure();
        return;
      }
      const currentDocument = composerDocumentRef.current;
      const currentSerialized = serializeComposerDocument(currentDocument);
      const recovery = recoverOutboxItemsToComposerDraft([capturedDraftRecoveryItem()], {
        visibleText: composerDocumentProjectedText(currentDocument),
        encodedBody: currentSerialized.text,
        quotes: [],
        document: currentDocument,
      });
      applyComposerDocument(recovery.document);
      if (voiceDictationAtSend) voiceDictationMarks.mark(voiceDictationScopeAtSend);
    };
    let detachedTeammateDraft = false;
    let scopeExitDraftRecovered = false;
    const sendScopeStillAlive = () => outboxSessionAliveRef.current === sessionId
      && deviceIdRef.current === deviceId && !cancellationPending();
    const recoverCapturedDraftForScopeExit = () => {
      if (independent || scopeExitDraftRecovered || !outboxEligible || useDurableOutbox) return;
      scopeExitDraftRecovered = true;
      restoreRecoverableItemsToDraft(sessionId, [capturedDraftRecoveryItem()]);
    };
    if (!independent && text && !useDurableOutbox
      && composerDocumentsEqual(composerDocumentRef.current, documentBeforeSend)) {
      applyComposerDocument(documentAfterOptimisticClear, queueEditAtSendStart?.resumed ? { persist: false } : undefined);
      directDraftCleared = true;
    }
    const needsRemoteReferenceHydration = documentAtSend.nodes.some(
      (node) => node.type === 'session-link' && !!node.messageClientId && !node.agentText,
    );
    let rearmAfterReferenceHydration = false;
    if (needsRemoteReferenceHydration && finishHandoff) {
      rearmAfterReferenceHydration = true;
      if (finishHandoff()) return;
      finishHandoff = undefined;
    }
    const hydratedDocumentAtSend = needsRemoteReferenceHydration
      ? await hydrateComposerMessageReferenceBodies(documentAtSend, resolvePastedSessionLinkLabel)
      : documentAtSend;
    if (!isMobileAuthOwnerCurrent(ownerAtSend)) return;
    if (!sendScopeStillAlive()) {
      recoverCapturedDraftForScopeExit();
      sendInFlightRef.current = false;
      setSending(false);
      return;
    }
    if (rearmAfterReferenceHydration && !willHaveAttachments && !hasPastePlaceholders()) {
      finishHandoff = beginSendHandoff();
    }
    if (!composerDocumentsEqual(hydratedDocumentAtSend, documentAtSend)) {
      agentReferencesAtSend = queueEditAtSendStart
        ? resolveQueueEditTextSubmission(
            queueEditAtSendStart.textState,
            hydratedDocumentAtSend,
          ).agentReferences
        : serializeComposerDocument(hydratedDocumentAtSend).agentReferences;
    }
    if (!keepsTeammateComposerFocused) requestMessageListFollowLatest({ mode: 'send', sendClientId: outboxClientId });
    const useLocalOutbox = useDurableOutbox;
    if (useLocalOutbox) {
      try {
        if (!dispatchBlockedAtSend && !currentSession.workingDir) {
          keepScreenForFeedback = true;
          setError(t('session.screen.missingWorkingDir'));
          restoreDraftAfterFailure();
          return;
        }
        if (!independent && hasPastePlaceholders()) {
          await waitForPastePlaceholdersSettled();
          if (!sendScopeStillAlive()) {
            recoverCapturedDraftForScopeExit();
            return;
          }
        }
        if (!isMobileAuthOwnerCurrent(ownerAtSend)) return;
        const requiresAttachmentHandoff = !independent && (!resourceRefAtSend || willHaveAttachments
          || attachmentsRef.current.length > 0 || getPendingUploadCount() > 0 || hasPastePlaceholders());
        const handoff = requiresAttachmentHandoff ? await beginOutboxAttachmentHandoff() : null;
        let record: DurableOutboxRecord | undefined;
        let committed = false;
        try {
          const pendingSources = handoff ? await handoff.prepare() : [];
          if (!sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) return;
          const readyAttachments = independent ? [] : [...attachmentsRef.current];
          const readyPreviews = readyAttachments.map((attachment) => attachmentPreviews[attachment.id] ?? null);
          const permissionModeAtSend = permissionModeOrAsk(currentSession.permissionMode);
          const item = buildOutboxItem({
            clientId: outboxClientId!, sessionId, text, quotesEncoded: quotesEncodedAtSend,
            sessionRefs: rawSessionRefsAtSend, agentReferences: agentReferencesAtSend,
            pastedTextRanges: pastedTextRangesAtSend, slashCommandRanges: slashCommandRangesAtSend ?? [],
            ...(replyQuoteAtSend ? { replyQuote: replyQuoteAtSend } : {}),
            permissionModeAtSend, planModeAtSend, readyAttachments, readyPreviews,
            ...(voiceDictationAtSend ? { voiceDictation: true } : {}),
            attachmentOrder: incomingShareSlotOrder([
              ...readyAttachments.map(
                  (attachment) => getUploadedSource(attachment.id)?.incomingShareOrder),
              ...pendingSources.map(({ source }) => source.incomingShareOrder),
            ]),
            claimedUploads: pendingSources.map(({ localId, source }) => ({ localId, failed: false, kind: source.kind, previewUri: source.uri })),
          });
          trackLateVoiceRefinement(item, options.lateRefinement);
          const clearedAt = currentSession.clearedAt ? Date.parse(currentSession.clearedAt) : null;
          const sendProjection = remoteSessionStore.getInputProjection(sessionId);
          const currentTaskOutbox = getCurrentMobileOutboxRecords().filter(
            (existing) => existing.deviceId === deviceId && existing.item.sessionId === sessionId,
          );
          const busyAtSend = sendProjection.pendingQueue.length > 0
            || sendProjection.steeringQueueClientIds.length > 0
            || sendProjection.queueAbortPending
            || remoteSessionStore.isSessionRunning(sessionId)
            || remoteSessionStore.getPendingInteractions(sessionId).length > 0
            || remoteSessionStore.isCurrentReplyStreaming(sessionId, sideChatBoundary)
            || currentTaskOutbox.some((existing) => !isDurableOutboxHandedOff(existing))
            || messageHandoffActive;
          const timelineAnchor = captureOutboxTimelineAnchor({
            busy: busyAtSend,
            observedMessages: latestMessagesRef.current,
            historySnapshot: historyView.view.getSnapshot(),
          });
          const threadRootSessionId = readRouteParam(params.resourceThreadRootSessionId);
          const threadRootClientId = readRouteParam(params.resourceThreadRootClientId);
          record = {
            version: 1, accountId: ownerAtSend.accountKey, deviceId, item,
            createdAt: clickedAt,
            ...(timelineAnchor ? { timelineAnchor } : {}),
            ...(resourceRefAtSend ? { resourceRef: resourceRefAtSend } : {}),
            ...(readRouteParam(params.resourceKind) === 'bot' && readRouteParam(params.resourceCollectionId) && readRouteParam(params.resourceId) && threadRootSessionId && threadRootClientId
              ? { thread: { rootSessionId: threadRootSessionId, rootClientId: threadRootClientId } }
              : {}),
            ...(!independent ? { draftHandoff: { before: documentBeforeSend, after: documentAfterOptimisticClear } } : {}),
            state: 'queued', uploads: [], clearBoundaryMs: clearedAt !== null && Number.isFinite(clearedAt) ? clearedAt : null,
          };
          for (let slot = 0; slot < readyAttachments.length; slot++) {
            const source = getUploadedSource(readyAttachments[slot].id);
            if (!source && !outboxAttachmentNeedsLocalBytes(readyAttachments[slot])) continue;
            if (!source) throw new Error(t('session.screen.attachmentsNotCarriedBack', { count: 1 }));
            record.uploads.push(await retainOutboxFile(record, item.attachmentSlots.findIndex(
                    (attachment) => attachment?.id === readyAttachments[slot].id), source));
          }
          for (const { localId, source } of pendingSources) {
            record.uploads.push(await retainOutboxFile(record, item.slotByLocalId[localId]!, source));
          }
          if (!sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) return;
          if (keepsTeammateComposerFocused) {
            if ((detachWebDraftAtClick || detachTeammateDraft)
              && mobileDurableOutbox.getSnapshot().some((queued) => queued.item.sessionId === sessionId
                && queued.deviceId === deviceId && queued.draftHandoff?.detached)) {
              await mobileDurableOutbox.reconcileDrafts(sessionId, { detachedForDevice: record.deviceId });
              if (!sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) return;
            }
            mobileDurableOutbox.showLocalSave(record);
            requestMessageListFollowLatest({ mode: 'send', sendClientId: record.item.clientId });
            if (detachWebDraftAtClick) {
              const guardDraft = () => {
                if (!isMobileAuthOwnerCurrent(ownerAtSend)) throw new Error('OUTBOX_OWNER_CHANGED');
              };
              record.draftHandoff = { before: documentBeforeSend, after: documentAfterOptimisticClear, detached: true };
              try {
                await persistWebComposerSendBeforeDetach(record, guardDraft);
              } catch (error) {
                mobileDurableOutbox.dismissLocalSave(record);
                throw error;
              }
              try {
                const detachedRecord = record;
                const discardUnconfirmed = () => discardUnconfirmedWebComposerSend(sessionId, detachedRecord.item.clientId, guardDraft);
                const onLateDetach = (outcome: ComposerLateDraftDetachOutcome) => {
                  if (outcome === 'not-detached' || outcome === 'webview-rebuilt') {
                    void discardUnconfirmed().catch((error: unknown) => {
                      if (sendScopeStillAlive() && isMobileAuthOwnerCurrent(ownerAtSend)) setError(formatRemoteError(error));
                    });
                    return;
                  }
                  void confirmLateWebComposerSend(detachedRecord, guardDraft).then((confirmed) => {
                    if (confirmed && isMobileAuthOwnerCurrent(ownerAtSend)) {
                      mobileDurableOutbox.restoreLocalSave(detachedRecord, t('session.screen.inputSyncFailed'));
                    }
                  }, (error: unknown) => {
                    if (isMobileAuthOwnerCurrent(ownerAtSend)) {
                      mobileDurableOutbox.restoreLocalSave(detachedRecord, formatRemoteError(error));
                    }
                  });
                };
                const outcome = sendScopeStillAlive() ? await detachWebDraftAtClick(onLateDetach) : 'not-detached';
                if (outcome === 'not-detached' || outcome === 'webview-rebuilt') {
                  await discardUnconfirmed();
                  mobileDurableOutbox.dismissLocalSave(record);
                } else if (outcome === 'detached') {
                  detachedTeammateDraft = true;
                  await persistDetachedComposerSend(record, guardDraft);
                } else {
                  mobileDurableOutbox.dismissLocalSave(record);
                }
                if (!detachedTeammateDraft || !sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) {
                  if (detachedTeammateDraft && isMobileAuthOwnerCurrent(ownerAtSend)) {
                    mobileDurableOutbox.noteLocalSaveFailure(record, t('session.screen.inputSyncFailed'));
                  }
                  if (sendScopeStillAlive()) {
                    keepScreenForFeedback = true;
                    setError(t('session.screen.inputSyncFailed'));
                  }
                  return;
                }
              } catch (error) {
                mobileDurableOutbox.noteLocalSaveFailure(record, formatRemoteError(error));
                throw error;
              }
            } else if (detachTeammateDraft) {
              const guardDraft = () => {
                if (!isMobileAuthOwnerCurrent(ownerAtSend)) throw new Error('OUTBOX_OWNER_CHANGED');
              };
              let releaseDraftCheckpoint: () => void;
              try {
                releaseDraftCheckpoint = await persistComposerDraftBeforeDetach(sessionId, documentBeforeSend, guardDraft);
              } catch (error) {
                mobileDurableOutbox.dismissLocalSave(record);
                throw error;
              }
              try {
                if (!sendScopeStillAlive()) {
                  mobileDurableOutbox.dismissLocalSave(record);
                  return;
                }
                detachedTeammateDraft = await detachTeammateDraft().catch(() => false);
                if (!detachedTeammateDraft) {
                  mobileDurableOutbox.dismissLocalSave(record);
                  if (sendScopeStillAlive()) {
                    keepScreenForFeedback = true;
                    setError(t('session.screen.inputSyncFailed'));
                  }
                  return;
                }
                record.draftHandoff = {
                  before: documentBeforeSend, after: documentAfterOptimisticClear, detached: true,
                };
                await persistDetachedComposerSend(record, guardDraft);
              } catch (error) {
                mobileDurableOutbox.noteLocalSaveFailure(record, formatRemoteError(error));
                throw error;
              } finally {
                releaseDraftCheckpoint();
              }
              if (!sendScopeStillAlive() || !isMobileAuthOwnerCurrent(ownerAtSend)) {
                if (isMobileAuthOwnerCurrent(ownerAtSend)) {
                  mobileDurableOutbox.noteLocalSaveFailure(record, t('session.screen.inputSyncFailed'));
                }
                return;
              }
            }
          }
          noteLocalSend(record.item.clientId);
          const activeEarlyBackgroundSend = releaseEarlyBackgroundSend && hasOutboxBackgroundSend(record)
            ? releaseEarlyBackgroundSend : undefined;
          const finishBackgroundSend = status !== 'stopped' && holdBackgroundConnection && isPendingPlainText(record)
            ? activeEarlyBackgroundSend ?? beginOutboxBackgroundSend(record, holdBackgroundConnection, beginBackgroundWork) : undefined;
          if (releaseEarlyBackgroundSend !== finishBackgroundSend) releaseEarlyBackgroundSend?.();
          releaseEarlyBackgroundSend = undefined;
          try {
            if (handoff && pendingSources.length > 0) {
              const saved = record;
              await mobileDurableOutbox.add(saved, () => handoff.release(true, {
                adopt: (localId) => {
                  const slot = item.slotByLocalId[localId];
                  if (slot === undefined) return null;
                  return {
                    key: outboxUploadAdoptionKey(saved, slot),
                    prefix: outboxUploadAdoptionPrefix(saved),
                  };
                },
              }));
            } else {
              await mobileDurableOutbox.add(record);
            }
          } catch (error) {
            finishBackgroundSend?.();
            if (keepsTeammateComposerFocused) {
              if (!detachedTeammateDraft
                && composerDocumentsEqual(composerDocumentRef.current, documentBeforeSend)) {
                mobileDurableOutbox.dismissLocalSave(record);
              } else {
                mobileDurableOutbox.noteLocalSaveFailure(record, formatRemoteError(error));
              }
            }
            throw error;
          }
          committed = true;
          messageAccepted = true;
          mobileDebugLog('debug', 'device-link', 'send saved on phone', {
            client: item.clientId.slice(-8), clickToSavedMs: Date.now() - clickedAt,
          });
          if (replyQuoteAtSend) clearSentCompanionReplyQuote(pendingReplyScope, replyQuoteAtSend);
          if (!isMobileAuthOwnerCurrent(ownerAtSend)) return messageAccepted;
          if (!sendScopeStillAlive()) {
            const stored = readComposerDocumentDraftSync(sessionId);
            if (!independent && !detachedTeammateDraft && stored
              && composerDocumentsEqual(stored, documentBeforeSend)) {
              saveComposerDraft(sessionId, '');
              saveComposerDocumentDraft(sessionId, emptyComposerDocument());
              clearQuotes(sessionId);
            }
            return messageAccepted;
          }
          if (!independent && !detachedTeammateDraft
            && composerDocumentsEqual(composerDocumentRef.current, documentBeforeSend)) {
            applyComposerDocument(documentAfterOptimisticClear);
          }
          rememberSentAttachmentPreviews(record.item.clientId, readyAttachments, (attachment) => {
            const slot = item.attachmentSlots.findIndex((a) => a?.id === attachment.id);
            const upload = record?.uploads.find((u) => u.slot === slot);
            return record && upload ? durableOutboxUploadUri(record, upload) : (readyPreviews[readyAttachments.findIndex((a) => a.id === attachment.id)] ?? null);
          }, (attachment) => {
            const slot = item.attachmentSlots.findIndex((entry) => entry?.id === attachment.id);
            return slot >= 0 ? `${item.clientId}-slot-${slot}` : undefined;
          });
          releaseUploadedSources(readyAttachments.map((a) => a.id));
        const sentAttachmentIds = new Set(readyAttachments.map((attachment) => attachment.id));
        setMediaAssetAttachments((current) => Object.fromEntries(
          Object.entries(current).filter(([, attachmentId]) => !sentAttachmentIds.has(attachmentId)),
        ));
        setAttachmentPreviews((current) => Object.fromEntries(
          Object.entries(current).filter(([attachmentId]) => !sentAttachmentIds.has(attachmentId)),
        ));
        for (const attachmentId of sentAttachmentIds) {
          composerAnnotationsRef.current?.forgetAttachment(attachmentId);
        }
        const remainingAttachments = attachmentsRef.current.filter((a) => !sentAttachmentIds.has(a.id));
        setAttachments(remainingAttachments);
        attachmentsRef.current = remainingAttachments;
        if (!independent) setAttachmentError(null);
        if (permissionModeAtSend === 'plan') {
          const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
          const remembered = prePlanPermissionModeRef.current;
          const restored = remembered && remembered !== 'plan' ? remembered : fallback;
          void maker.setPermissionMode(sessionId, restored).catch(() => undefined);
        }
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        if (!keepsTeammateComposerFocused) requestMessageListFollowLatest({ mode: 'send', sendClientId: outboxClientId });
        } finally {
          handoff?.release(committed);
          if (!committed && record) await removeOutboxFiles(record).catch(() => undefined);
        }
      } catch (err) {
        keepScreenForFeedback = true;
        setError(formatRemoteError(err));
      } finally {
        sendInFlightRef.current = false;
        setSending(false);
      }
      return messageAccepted;
    }
    try {
      const { failedCount } = independent ? { failedCount: 0 } : await waitForPendingUploads();
      if (!sendScopeStillAlive()) {
        recoverCapturedDraftForScopeExit();
        return;
      }
      if (failedCount > 0) {
        restoreDirectSendDraftAfterFailure();
        return;
      }
      const sendAttachments = independent ? [] : attachmentsRef.current;
      const sessionAtSend = remoteSessionStore.getSessions().find((item) => item.id === sessionId)
        ?? currentSession;
      const hasAttachments = sendAttachments.length > 0;
      if (!text && !hasAttachments) return;
      const editingQueueItem = queueEditAtSendStart;
      if (editingQueueItem && queueEditingRef.current?.clientId !== editingQueueItem.clientId) {
        return;
      }
      if (editingQueueItem) {
        const original = remoteSessionStore.getInputProjection(sessionId).pendingQueue
          .find((entry) => entry.clientId === editingQueueItem.clientId);
        if (!original) {
          setError(t('session.screen.queueMessageGone'));
          cancelQueueEdit();
          return;
        }
        let updated: QueuedRemoteMessage;
        try {
          const updatedDraft = {
            ...await buildQueuedMessageForEngine(maker, sessionAtSend, text, new Date(), editingQueueItem.clientId, {
              attachments: sendAttachments,
              quotesEncoded: queueEditPreservesEncodedQuotes,
              agentReferences: agentReferencesAtSend,
              pastedTextRanges: pastedTextRangesAtSend,
              slashCommandRanges: slashCommandRangesAtSend,
              replyQuote: queuedMessageReplyQuote(original),
              voiceDictation: original.voiceDictation === true || voiceDictationAtSend,
            }),
            ...(original.sessionRefs && original.sessionRefs.length > 0
              ? { sessionRefs: [...original.sessionRefs] }
              : {}),
            sessionRefDevices: original.sessionRefDevices,
          };
          updated = await prepareMobileQueuedSessionReferences(
            updatedDraft,
            invoke,
            remoteSessionStore.getSessionDeviceId,
            deviceId,
          );
        } catch (err) {
          restoreDraftAfterFailure();
          throw err;
        }
        if (queueEditingRef.current?.clientId !== editingQueueItem.clientId) {
          return;
        }
        const currentLockOwner = queueEditLockOwnerRef.current;
        const lockOwner = currentLockOwner?.clientId === editingQueueItem.clientId
          ? currentLockOwner
          : acquireQueueEditLock(null, editingQueueItem.clientId, makeQueueEditLockCallback());
        queueEditLockOwnerRef.current = null;
        queueEditSaveOwnerRef.current = lockOwner;
        let lockReady = false;
        let editSaved = false;
        const restoreQueueEditDraftAfterFailure = () => {
          if (queueEditingRef.current?.clientId === editingQueueItem.clientId) {
            restoreDraftAfterFailure();
          }
        };
        const staleResumedEdit = () => {
          if (!editingQueueItem.resumed) return false;
          if (queueEditingRef.current !== editingQueueItem || !isMobileAuthOwnerCurrent(ownerAtSend)) return true;
          const current = remoteSessionStore.getInputProjection(sessionId).pendingQueue
            .find(entry => entry.clientId === editingQueueItem.clientId);
          if (editingQueueItem.draftTarget?.matches(current)) return false;
          cancelQueueEdit();
          setError(t('session.screen.queueMessageGone'));
          return true;
        };
        const save = (async () => {
          await lockOwner.ready;
          lockReady = true;
          editSaved = await commitQueueEdit(lockOwner, async () => {
            if (staleResumedEdit()) return false;
            try {
              const projectionEpochAtRequestStart =
                remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
              const projection = await maker.input.updateContent(sessionId, editingQueueItem.clientId, updated);
              editingQueueItem.messageFileIds = queueEditMessageFileIds(editingQueueItem, projection);
              rememberSentAttachmentPreviews(editingQueueItem.clientId, sendAttachments,
                (attachment) => attachmentPreviews[attachment.id]);
              applyProjectionIfCurrent(projection, projectionEpochAtRequestStart);
              const latest = remoteSessionStore.getInputProjection(sessionId);
              for (const removed of queueEditConfirmedRemovals(editingQueueItem, projection, latest, sendAttachments)) {
                discardMobileUploadedAttachment(removed, { getToken: () => auth.getAccessToken() });
              }
            } catch (err) {
              if (
                isChannelNotAllowedError(err)
                && text.trim().length > 0
                && attachmentIdSetsEqual(original.files, sendAttachments)
                && queuedMessageHasEncodedQuotes(original) === queueEditPreservesEncodedQuotes
              ) {
                try {
                  const projectionEpochAtRequestStart =
                    remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
                  if (staleResumedEdit()) return false;
                  const projection = await maker.input.updateText(
                    sessionId,
                    editingQueueItem.clientId,
                    text,
                    updated.sessionRefs,
                    updated.trustedSessionReferenceContexts,
                    updated.workingDir,
                    updated.sessionRefDevices ?? (original.sessionRefDevices ? {} : undefined),
                  );
                  applyProjectionIfCurrent(projection, projectionEpochAtRequestStart);
                } catch (fallbackErr) {
                  restoreQueueEditDraftAfterFailure();
                  if (isChannelNotAllowedError(fallbackErr)) {
                    setError(t('session.screen.editQueueUnsupported'));
                    return false;
                  }
                  throw fallbackErr;
                }
              } else if (isChannelNotAllowedError(err)) {
                setError(t('session.screen.editQueueUnsupported'));
                restoreQueueEditDraftAfterFailure();
                return false;
              } else {
                restoreQueueEditDraftAfterFailure();
                throw err;
              }
            }
            return true;
          });
        })();
        queueEditSaveInFlightRef.current = save;
        try {
          await save;
        } catch (err) {
          restoreQueueEditDraftAfterFailure();
          if (
            queueEditSaveOwnerRef.current === lockOwner
            && queueEditingRef.current?.clientId === editingQueueItem.clientId
          ) {
            queueEditSaveOwnerRef.current = null;
            queueEditLockOwnerRef.current = lockReady
              ? lockOwner
              : acquireQueueEditLock(null, editingQueueItem.clientId, lockOwner.callback);
          }
          throw err;
        } finally {
          if (queueEditSaveInFlightRef.current === save) queueEditSaveInFlightRef.current = null;
        }
        if (!editSaved) {
          if (
            queueEditSaveOwnerRef.current === lockOwner
            && queueEditingRef.current?.clientId === editingQueueItem.clientId
          ) {
            queueEditSaveOwnerRef.current = null;
            queueEditLockOwnerRef.current = lockOwner;
          }
          return;
        }
        if (queueEditSaveOwnerRef.current === lockOwner) {
          queueEditSaveOwnerRef.current = null;
        }
        const savedAttachmentIds = new Set(sendAttachments.map((attachment) => attachment.id));
        setMediaAssetAttachments((current) => Object.fromEntries(
          Object.entries(current).filter(([, attachmentId]) => !savedAttachmentIds.has(attachmentId)),
        ));
        setAttachmentPreviews((current) => Object.fromEntries(
          Object.entries(current).filter(([attachmentId]) => !savedAttachmentIds.has(attachmentId)),
        ));
        for (const attachmentId of savedAttachmentIds) {
          composerAnnotationsRef.current?.forgetAttachment(attachmentId);
        }
        if (queueEditingRef.current?.clientId === editingQueueItem.clientId) {
          finishQueueEditSave();
        }
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        return;
      }
      const localSystemCommand = hasAttachments ? null : earlyLocalCommand;
      const desktopCommand = hasAttachments ? null : earlyDesktopCommand;
      if (!sessionAtSend.workingDir && !localSystemCommand && !desktopCommand) {
        setError(t('session.screen.missingWorkingDir'));
        restoreDirectSendDraftAfterFailure();
        return;
      }
      if (desktopCommand?.name === 'learn') {
        let cardData: Record<string, unknown>;
        try {
          const { runId } = await maker.learnStart(
            buildLearnStartRequest(desktopCommand.args, sessionId),
          );
          cardData = buildLearnCardData({ runId });
        } catch (err) {
          cardData = buildLearnCardData({ errorMessage: formatRemoteError(err) });
          restoreDraftAfterFailure();
        }
        remoteSessionStore.appendLocalSystemCard(sessionId, 'learn', cardData, undefined, deviceId);
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        requestMessageListFollowLatest();
        return;
      }
      if (localSystemCommand) {
        let data: Record<string, unknown>;
        if (localSystemCommand === 'context') {
          try {
            const usage = await maker.getContextUsage(
              sessionId,
              buildContextUsageCreateOpts(sessionAtSend),
            );
            data = buildMobileSystemCardData(localSystemCommand, {
              contextUsage: usage,
              projection: inputProjection,
              remoteCommands: commandsAtSend,
              session: sessionAtSend,
            });
          } catch (err) {
            data = buildMobileSystemCardData(localSystemCommand, {
              contextError: formatRemoteError(err),
              projection: inputProjection,
              remoteCommands: commandsAtSend,
              session: sessionAtSend,
            });
          }
        } else {
          data = buildMobileSystemCardData(localSystemCommand, {
            projection: inputProjection,
            remoteCommands: commandsAtSend,
            session: sessionAtSend,
          });
        }
        remoteSessionStore.appendLocalSystemCard(sessionId, localSystemCommand, data, undefined, deviceId);
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        requestMessageListFollowLatest();
        return;
      }
      let queued: QueuedRemoteMessage;
      try {
        const queuedDraft = await buildQueuedMessageForEngine(maker, sessionAtSend, text, new Date(), options.clientId, {
          attachments: sendAttachments,
          quotesEncoded: quotesEncodedAtSend,
          agentReferences: agentReferencesAtSend,
          pastedTextRanges: pastedTextRangesAtSend,
          slashCommandRanges: slashCommandRangesAtSend,
          replyQuote: replyQuoteAtSend,
          voiceDictation: voiceDictationAtSend,
        });
        if (!sendScopeStillAlive()) {
          recoverCapturedDraftForScopeExit();
          return;
        }
        queued = await prepareMobileQueuedSessionReferences(
          queuedDraft,
          invoke,
          remoteSessionStore.getSessionDeviceId,
          deviceId,
        );
      } catch (err) {
        restoreDirectSendDraftAfterFailure();
        throw err;
      }
      const projectionBeforeSend = remoteSessionStore.getInputProjection(sessionId);
      noteLocalSend(queued.clientId);
      markQueueItemSending(queued);
      remoteSessionStore.setInputProjectionOptimistically(sessionId, {
        ...projectionBeforeSend,
        sessionId: projectionBeforeSend.sessionId || sessionId,
        pendingQueue: [...projectionBeforeSend.pendingQueue, queued],
      });
      rememberSentAttachmentPreviews(
        queued.clientId,
        sendAttachments,
        (attachment) => attachmentPreviews[attachment.id],
      );
      const projectionRemoteEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionRemoteEpoch(sessionId);
      if (!independent) {
        setAttachments([]);
        attachmentsRef.current = [];
      }
      if (!independent) setAttachmentError(null);
      requestMessageListFollowLatest({ mode: 'send', sendClientId: queued.clientId });
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      let enqueueAccepted = false;
      try {
        let projection: InputProjection | undefined;
        for (let attempt = 0; ; attempt++) {
          try {
            projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
            break;
          } catch (err) {
            if (
              attempt >= ENQUEUE_RECONNECT_RETRIES
              || !isRetryableEnqueueTransportError(err)
              || isInFlightDeviceLinkError(err)
            ) throw err;
            await new Promise((resolve) => setTimeout(resolve, ENQUEUE_RECONNECT_BACKOFF_MS * 2 ** attempt));
          }
        }
        remoteSessionStore.setInputProjectionIfCurrent(
          sessionId,
          projection,
          projectionEpochAtRequestStart,
          { expectedRemoteEpoch: projectionRemoteEpochAtRequestStart, acceptedClientId: queued.clientId,
            source: { deviceId, connectionEpoch } },
        );
        enqueueAccepted = true;
        if (replyQuoteAtSend) clearSentCompanionReplyQuote(pendingReplyScope, replyQuoteAtSend);
      } catch (err) {
        const accepted = await readAuthoritativeEnqueueAcceptance(
          sessionId, queued.clientId, projectionRemoteEpochAtRequestStart,
        );
        enqueueAccepted = accepted;
        if (!accepted) {
          const current = remoteSessionStore.getInputProjection(sessionId);
          remoteSessionStore.setInputProjectionOptimistically(sessionId, {
            ...current,
            pendingQueue: current.pendingQueue.filter((item) => item.clientId !== queued.clientId),
          });
          const restoredIds = new Set(sendAttachments.map((attachment) => attachment.id));
          const mergeRestored = (current: RemoteSerializedAttachment[]) => [
            ...sendAttachments,
            ...current.filter((attachment) => !restoredIds.has(attachment.id)),
          ];
          attachmentsRef.current = mergeRestored(attachmentsRef.current);
          setAttachments(mergeRestored);
          restoreDirectSendDraftAfterFailure();
          throw err;
        }
      } finally {
        clearQueueItemSending(queued, enqueueAccepted, projectionBeforeSend);
      }
      messageAccepted = enqueueAccepted;
      if (enqueueAccepted) void unarchiveSessionAfterSend(sessionId, deviceId, invoke);
      if (!sendScopeStillAlive()) return messageAccepted;
      if (sessionAtSend.permissionMode === 'plan') {
        const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
        const remembered = prePlanPermissionModeRef.current;
        const restored = remembered && remembered !== 'plan' ? remembered : fallback;
        void maker.setPermissionMode(sessionId, restored).catch(() => undefined);
      }
      if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
      const sentAttachmentIds = new Set(sendAttachments.map((attachment) => attachment.id));
      setMediaAssetAttachments((current) => Object.fromEntries(
        Object.entries(current).filter(([, attachmentId]) => !sentAttachmentIds.has(attachmentId)),
      ));
      setAttachmentPreviews((current) => Object.fromEntries(
        Object.entries(current).filter(([attachmentId]) => !sentAttachmentIds.has(attachmentId)),
      ));
      for (const attachmentId of sentAttachmentIds) {
        composerAnnotationsRef.current?.forgetAttachment(attachmentId);
      }
    } catch (err) {
      setError(formatRemoteError(err));
    }
    } finally {
      releaseEarlyBackgroundSend?.();
      sendInFlightRef.current = false;
      setSending(false);
      if (!messageAccepted) sessionStopRequests.forgetArrival({ deviceId, sessionId }, sendClientId);
      messageWorkLease.release();
      finishHandoff?.(!keepScreenForFeedback);
    }
    return messageAccepted;
  }

  useEffect(() => {
    sendLatestRef.current = send;
  });

  const handheldSendTarget = useHandheldSessionControls(sessionId, () => {
    if (!navigation.isFocused() || !canUseComposer || !composerSendTargetEnabledRef.current
      || !draftRef.current.trim() || !composerDraftHydrated
      || sendInFlightRef.current || messageEditSubmittingRef.current
      || voiceRecordingActiveRef.current || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current || voiceState === 'listening' || voiceIsProcessing) return;
    playHaptic('commit');
    void sendLatestRef.current?.();
  }, !(contextSheetOpen || modelSheetOpen || permissionSheetOpen || settingsOpen || sideChatsOpen
    || searchOpen || extraDirBrowseOpen || sessionListDrawerOverlayMounted || shareSelectionActive));

  const applyProjectionIfCurrent = useCallback((projection: InputProjection, expectedEpoch: number) => {
    remoteSessionStore.setInputProjectionIfCurrent(sessionId, projection, expectedEpoch);
  }, [sessionId]);

  const runQueueAction = async (
    action: () => Promise<InputProjection | boolean>,
  ) => {
    if (queueBusy) return;
    setQueueBusy(true);
    if (!outboxConnectionDispatchBlocked) setError(null);
    const projectionEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
    try {
      const result = await action();
      if (typeof result !== 'boolean') {
        applyProjectionIfCurrent(result, projectionEpochAtRequestStart);
      }
    } catch (err) {
      setError(formatRemoteError(err));
    } finally {
      setQueueBusy(false);
    }
  };

  const runOptimisticQueueAction = async (opts: {
    optimistic: (current: InputProjection) => InputProjection;
    rollback: (current: InputProjection) => InputProjection;
    onFailure?: () => void;
    action: () => Promise<InputProjection | boolean>;
  }) => {
    if (queueBusy) return;
    setQueueBusy(true);
    if (!outboxConnectionDispatchBlocked) setError(null);
    remoteSessionStore.setInputProjectionOptimistically(
      sessionId,
      opts.optimistic(remoteSessionStore.getInputProjection(sessionId)),
    );
    const projectionEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
    const replacementEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionReplacementEpoch(sessionId);
    try {
      const result = await opts.action();
      if (typeof result !== 'boolean') {
        applyProjectionIfCurrent(result, projectionEpochAtRequestStart);
      }
    } catch (err) {
      opts.onFailure?.();
      if (remoteSessionStore.captureInputProjectionReplacementEpoch(sessionId) === replacementEpochAtRequestStart) {
        remoteSessionStore.setInputProjectionOptimistically(
          sessionId,
          opts.rollback(remoteSessionStore.getInputProjection(sessionId)),
        );
      }
      setError(formatRemoteError(err));
    } finally {
      setQueueBusy(false);
    }
  };

  const stopSession = () => {
    const target = { deviceId, sessionId };
    if (sessionStopRequests.phase(target) !== null || (Platform.OS === 'android' && (
      outboxSessionAliveRef.current !== sessionId
      || deviceIdRef.current !== deviceId
      || !navigation.isFocused()
      || !isMobileAuthOwnerCurrent(outboxOwner)))) return;
    const arriving = canStopBeforeArrival ? unacknowledgedOutboxClientIds(getCurrentMobileOutboxRecords(), target) : [];
    if (sendInFlightRef.current && sendingMessage && sendingClientIdRef.current) arriving.push(sendingClientIdRef.current);
    const stopHost = canStopQueue || canStopCurrentRun || arriving.length === 0;
    if (stopHost && hostStopUnavailable) {
      setError(status === 'online'
        ? '[DEVICE_OFFLINE]'
        : '[NOT_CONNECTED]');
      return;
    }
    playHaptic('commit');
    if (!outboxConnectionDispatchBlocked) setError(null);
    sessionStopRequests.begin(target, arriving);
    if (!stopHost) return;
    const requestStop = captureRemoteInputStop(maker.input, deviceId, sessionId, { keepQueue: true, pauseQueue: true, stopTrigger: 'stop-button' });
    const projectionEpochAtRequestStart = remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
    void sessionStopRequests.deliver(target, async () => {
      applyProjectionIfCurrent(await requestStop(), projectionEpochAtRequestStart);
    });
  };
  useEffect(() => sessionStopRequests.onFailure({ deviceId, sessionId }, (error) => {
    setError(isTransientRemoteError(error) ? t('session.screen.stopNotDelivered') : formatRemoteError(error));
  }), [deviceId, sessionId, t]);

  const pendingImagePreview = useComposerPendingImagePreview(
    { attachments, previews: attachmentPreviews, pendingUploads, getUploadedAttachmentId },
    { resolveRemoteMedia },
  );
  const splitComposer = nativeComposerFrameAvailable && !companionChat && !sessionResourceCards.blocked
    && sessionOperationLayout.composerSlot === 'editable';
  const renderComposerControls = ({ composerLayout, composerSendUnavailableReason, composerStopDisabledReason, composerStopDisabled, composerShowInlineStop, composerSendSlotIsStop, composerShowSendButton, composerShowVoiceCallButton, composerSendDisabled, voiceSendPending, voiceSendProcessing, voiceIsListening, voiceIsProcessing, voiceProcessingIndicator, voiceIsBusy, voiceRecordingTimer, composerVoicePlacement }: SessionComposerControlState): SessionComposerControls => {
    composerSendTargetEnabledRef.current = composerShowSendButton && !composerSendDisabled;
    if (!composerShowSendButton) sendButtonFrameRef.current = null;
  const renderSessionPermissionButton = () => {
    if (isSharedTaskPeer(deviceId)) return null;
    if (currentSession?.localAppToolPolicy) {
      const label = t(currentSession.localAppToolPolicy === 'native' ? 'models.picker.nativePermissions' : 'models.picker.clientPermissions');
      return (
        <Text accessibilityLabel={label} numberOfLines={1} ellipsizeMode="tail"
          style={[styles.composerActivityMetaText, styles.appPermissionLabel]} testID="session.permissionIndicator">
          {label}
        </Text>
      );
    }
    const presentation = permissionPresentation(displayPermissionMode, displayPermissionLabel);
    const accent = presentation.accent !== 'neutral'
      ? permissionAccentColor(presentation.accent, colors)
      : null;
    return (
      <RouteActionButton
        accessibilityLabel={t('models.picker.permissionModeAccessibility', { mode: presentation.label })}
        active={permissionSheetOpen}
        disabled={!canUseRemoteSessionControls}
        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
        onPress={() => {
          setModelSheetOpen(false);
          setPermissionSheetOpen(true);
        }}
        pressInFallback
        style={[
          styles.composerInlineToolButton,
          splitComposer && styles.composerPlainTool,
          permissionSheetOpen && styles.composerToolButtonActive,
        ]}
        testID="session.permissionIndicator"
      >
        <presentation.Icon
          color={accent ?? colors.textSecondary}
          size={splitComposer ? iconSize.lg : iconSize.sm}
          strokeWidth={iconStroke.regular}
        />
      </RouteActionButton>
    );
  };

  const renderComposerToolbar = () => (
    <>
      <ComposerToolbarLeftGroup testID="session.composerToolbarLeft">
        {renderComposerAttachmentButton()}
        {renderSessionPermissionButton()}
        {!isSharedTaskPeer(deviceId) && !sessionManagedByHost && planModeOn ? (
          <PlanModeChip
            disabled={!canUseRemoteSessionControls}
            onExit={() => togglePlanMode(false)}
            testID="session.planModeChip"
          />
        ) : null}
        {composerRuntimeSummary ? (() => {
          const customManagedRoute = !composerPreparationIntent
            && activeSessionModelGroupBinding
            && !activeSessionModelGroupBinding.isSourceRoute
            ? activeSessionModelGroupBinding
            : null;
          const customManagedCompactModel = customManagedRoute && !customManagedRoute.pendingSwitch
            ? compactModelDisplayName(
                composerPluginEngine
                  ? (!composerPluginEngine.modelId || composerPluginEngine.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
                      ? null
                      : (pluginEngineModelName(composerPluginEngine.engine, composerPluginEngine.modelId) ?? composerPluginEngine.modelId))
                  : (catalogModelName || composerDisplaySession?.model || null),
              )
            : null;
          const customManagedEffortLabel = customManagedRoute
            ? (customManagedRoute.pendingSwitch
                ? (() => {
                    const pendingEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
                    const matched = sessionHostModelGroups?.find((item) => item.id === customManagedRoute.selection.id);
                    const pendingEffort = customManagedRoute.deferredEffort
                      && (pendingEfforts as readonly string[]).includes(customManagedRoute.deferredEffort)
                      ? customManagedRoute.deferredEffort
                      : matched ? hostModelGroupDefaultEffort(matched) : 'medium';
                    return t(`models.options.effortLevels.${pendingEffort}`, { defaultValue: pendingEffort });
                  })()
                : composerPluginEngine
                  ? (() => {
                      const pluginEffort = resolvePluginEngineEffort(
                        composerPluginEngine.engine,
                        composerPluginEngine.modelId,
                        composerPluginEngine.effort,
                      );
                      return pluginEffort
                        ? t(`models.options.effortLevels.${pluginEffort}`, { defaultValue: pluginEffort })
                        : '';
                    })()
                  : (composerDisplaySession && composerDisplayRuntimeOptions
                      ? effortLabelFromRuntime(composerDisplayRuntimeOptions, composerDisplaySession.effort)
                      : ''))
            : '';
          const composerRuntimeAccessibilityLabel = [
            pendingMergedSourceInfo?.label ?? customManagedRoute?.routeName,
            pendingMergedSourceInfo ? pendingMergedSourceInfo.effortLabel : composerRuntimeAccessibilityDetails,
          ].filter(Boolean).join(' · ');
          return (
          <ComposerRuntimePill
            disabled={!canConfigureSessionModel}
            accessibilityLabel={composerRuntimeAccessibilityLabel}
            effortTestID="session.composerEffortButton"
            errorTone={composerSelectedSourceDisconnected}
            fastOn={customManagedRoute || pendingMergedSourceInfo || composerPluginEngineDisplay ? false : composerPillFastOn}
            label={customManagedRoute
              ? customManagedRoute.routeName
              : pendingMergedSourceInfo
                ? pendingMergedSourceInfo.label
                : (composerEffortShortcut ? composerRuntimeSplitLabel : composerRuntimeLabel)}
            secondaryLabel={customManagedCompactModel ? `(${customManagedCompactModel})` : undefined}
            shortcut={composerEffortShortcut}
            suffixLabel={
              customManagedRoute && customManagedEffortLabel
                ? ` · ${customManagedEffortLabel}`
                : pendingMergedSourceInfo && pendingMergedSourceInfo.effortLabel
                  ? ` · ${pendingMergedSourceInfo.effortLabel}`
                  : undefined
            }
            leading={customManagedRoute ? (
              <Sparkles color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            ) : pendingMergedSourceInfo ? (
              pendingMergedSourceInfo.leading.kind === 'plugin' ? (
                <PluginEngineMark
                  iconDataUrl={pendingMergedSourceInfo.leading.iconDataUrl}
                  routed
                  size={iconSize.sm}
                />
              ) : pendingMergedSourceInfo.leading.kind === 'provider' ? (
                <MobileModelIconMark
                  icon={pendingMergedSourceInfo.leading.modelIcon}
                  name={pendingMergedSourceInfo.leading.provider.name}
                  providerId={pendingMergedSourceInfo.leading.provider.id}
                  routing={pendingMergedSourceInfo.leading.provider.routing}
                  logoKind={pendingMergedSourceInfo.leading.provider.logoKind}
                  customIcon={pendingMergedSourceInfo.leading.provider.customIcon}
                  routed
                />
              ) : (
                <Sparkles color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              )
            ) : composerPluginEngineDisplay ? (
              <PluginEngineMark
                iconDataUrl={composerPluginEngineDisplay.iconDataUrl}
                remote={pluginEngineTargetIsRemote && !activeSessionModelGroupBinding}
                routed={Boolean(activeSessionModelGroupBinding)}
                size={iconSize.sm}
              />
            ) : agentSwitchIntent && composerSwitchesAgent ? (
              <MobileAgentMark
                agentKind={agentSwitchIntent.targetAgentKind}
                color={colors.textSecondary}
                size={iconSize.sm}
              />
            ) : composerPillSourceId ? (
              <MobileModelIconMark
                color={composerSelectedSourceDisconnected ? colors.statusError : undefined}
                icon={composerCatalogModel?.icon}
                name={composerPillSourceProvider?.name ?? composerPillSourceId}
                providerId={composerPillSourceId}
                routing={composerPillSourceProvider?.routing}
                logoKind={composerPillSourceProvider?.logoKind}
                customIcon={composerPillSourceProvider?.customIcon}
                remote={Boolean(nextAgentDeviceId)}
                routed={Boolean(activeSessionModelGroupBinding)}
              />
            ) : sharedRemoteModelDisplay?.modelName ? (
              <SharedRemoteModelMark
                display={sharedRemoteModelDisplay}
                providerId={composerDisplaySession?.providerId}
                remote={Boolean(nextAgentDeviceId)}
              />
            ) : null}
            onPress={toggleComposerModelPicker}
            testID="session.composerModelButton"
          />
          );
        })() : null}
      </ComposerToolbarLeftGroup>
      <ComposerToolbarSpacer />
      {renderComposerInlineStop()}
      {composerVoicePlacement?.inline || composerVoicePlacement?.floating
        ? (
          <ComposerToolbarVoiceSlot width={voiceRecordingTimer.pillWidth} />
        ) : null}
      {renderComposerSendSlot()}
    </>
  );
  const renderComposerVoiceButton = (buttonStyle?: StyleProp<ViewStyle>) => (
    <VoicePillWidthFrame hitSlop={COMPOSER_CONTROL_HIT_SLOP} width={voiceRecordingTimer.pillWidth}>
      <RouteActionButton
        accessibilityLabel={voiceIsListening ? t('session.common.voiceStopRecording') : t('session.screen.voiceStartInput')}
        accessibilityHint={composerLayout.voice.disabledReason ?? composerSendUnavailableReason ?? undefined}
        active={composerLayout.voice.active}
        busy={voiceIsProcessing || voiceSendProcessing}
        disabled={composerLayout.voice.disabled || voiceSendPending || (!canUseComposer && !voiceIsBusy)}
        disabledStyle={(voiceProcessingIndicator.stopping && !sending) || voiceSendPending ? null : undefined}
        delayLongPress={320}
        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
        pointerEvents={Platform.OS === 'ios' || Platform.OS === 'android' ? 'box-only' : undefined}
        onPressIn={handleVoiceButtonPressIn}
        onLongPress={() => {
          if (voiceOverlayAvailableRef.current) {
            openVoiceOverlayRef.current?.({ startsMinimized: true });
            return;
          }
          voiceLongPressActiveRef.current = true;
          voiceSuppressNextPressRef.current = true;
          measureSendButtonTarget();
          if (!voiceRecordingActiveRef.current) void startVoiceRecording();
        }}
        onPress={() => {
          if (voiceSuppressNextPressRef.current) {
            voiceSuppressNextPressRef.current = false;
            return;
          }
          if (voiceStartedOnPressInRef.current) {
            voiceStartedOnPressInRef.current = false;
            return;
          }
          if (!voiceRecordingActiveRef.current && voiceState !== 'listening' && voiceOverlayAvailableRef.current) {
            openVoiceOverlayRef.current?.({ startsMinimized: false });
            return;
          }
          toggleVoiceRecording();
        }}
        onPressOut={(event) => {
          if (!voiceLongPressActiveRef.current) return;
          voiceStartedOnPressInRef.current = false;
          const shouldSend = updateVoiceReleaseToSendTarget(event);
          voiceLongPressActiveRef.current = false;
          voiceSuppressNextPressRef.current = true;
          setVoiceReleaseToSendActive(false);
          if (!voiceRecordingActiveRef.current) {
            voiceStopAfterStartRef.current = true;
            return;
          }
          void finishVoiceRecording({ sendAfterTranscribe: shouldSend });
        }}
        onResponderMove={updateVoiceReleaseToSendTarget}
        onTouchCancel={() => {
          if (voiceOverlayAvailableRef.current) {
            discardPendingPrewarm();
          }
          if (!voiceStartedOnPressInRef.current) return;
          voiceStartedOnPressInRef.current = false;
          cancelVoiceForGestureTermination();
        }}
        style={[
          styles.composerInlineToolButton,
          splitComposer && styles.composerPlainTool,
          buttonStyle,
          voiceRecordingTimer.label !== null && styles.composerToolButtonPrimary,
          styles.voicePillFill,
        ]}
        testID="session.voiceButton"
      >
        {voiceProcessingIndicator.showProcessing || voiceSendProcessing ? (
          <ActivityIndicator color={colors.textSecondary} size="small" />
        ) : voiceRecordingTimer.label !== null ? (
          <VoiceRecordingPillContent label={voiceRecordingTimer.label} testID="session.voiceRecordingPill" />
        ) : (
          splitComposer ? <Mic color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} /> :
          <Mic color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        )}
      </RouteActionButton>
    </VoicePillWidthFrame>
  );

  const renderComposerAttachmentButton = () => (
    <RouteActionButton
      accessibilityLabel={composerLayout.attachment.active ? composerLayout.attachment.label : t('session.common.openContextPanel')}
      accessibilityHint={composerLayout.attachment.disabledReason ?? composerSendUnavailableReason ?? undefined}
      active={composerLayout.attachment.active}
      disabled={composerLayout.attachment.disabled || voiceSendBubble.item !== null || (!canUseComposer && !composerLayout.attachment.active)}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      onPress={() => {
        setModelSheetOpen(false);
        setContextSheetView('main');
        setContextSheetOpen(true);
      }}
      pressInFallback
      style={[
        styles.composerInlineToolButton,
        splitComposer && styles.composerPlainTool,
        composerLayout.attachment.active && styles.composerToolButtonActive,
      ]}
      testID="session.attachmentToggleButton"
    >
      <Plus
        color={composerLayout.attachment.active ? colors.textPrimary : colors.textSecondary}
        size={splitComposer ? iconSize.lg : iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
    </RouteActionButton>
  );

  const renderComposerAttachmentTray = () => (
    <ComposerAttachmentTray
      attachments={attachments}
      onPreviewPending={pendingImagePreview.open}
      onPreview={setComposerPreviewAttachmentId}
      onRemove={removeRemoteFileAttachment}
      onRemovePending={removePendingUpload}
      onRetryPending={retryPendingUpload}
      pastePlaceholderCount={pastePlaceholderCount}
      pendingUploads={pendingUploads}
      previews={attachmentPreviews}
      removeDisabled={composerLayout.attachment.remove.disabled || voiceSendBubble.item !== null}
      removeDisabledReason={composerLayout.attachment.remove.disabledReason ?? undefined}
      testIDPrefix="session"
    />
  );

  const renderComposerCollapsedAttachmentBadge = () =>
      attachments.length > 0 || pendingUploads.length > 0 || pastePlaceholderCount > 0 ? (
    <ComposerAttachmentCollapsedBadge
      attachments={attachments}
      onPress={() => composerInputRef.current?.focus()}
      pastePlaceholderCount={pastePlaceholderCount}
      pendingUploads={pendingUploads}
      previews={attachmentPreviews}
      testID="session.attachmentCollapsedBadge"
    />
  ) : null;

  const renderCompactAttachmentButton = () => (
    <RouteActionButton
      accessibilityHint={composerLayout.attachment.disabledReason ?? composerSendUnavailableReason ?? undefined}
      accessibilityLabel={composerLayout.attachment.active ? composerLayout.attachment.label : t('session.common.openContextPanel')}
      active={composerLayout.attachment.active}
      disabled={composerLayout.attachment.disabled || voiceSendBubble.item !== null || (!canUseComposer && !composerLayout.attachment.active)}
      onPress={() => {
        setModelSheetOpen(false);
        setContextSheetView('main');
        setContextSheetOpen(true);
      }}
      style={splitComposer ? styles.composerDetachedAttachmentHit : styles.composerCompactAttachmentHit}
      testID="session.attachmentToggleButton"
    >
      <View
        pointerEvents="none"
        style={[
          styles.composerInlineToolButton,
          splitComposer && styles.composerPlainTool,
          composerLayout.attachment.active && styles.composerToolButtonActive,
        ]}
      >
        <Plus
          color={splitComposer || composerLayout.attachment.active ? colors.textPrimary : colors.textSecondary}
          size={splitComposer ? iconSize.xl : iconSize.sm}
          strokeWidth={iconStroke.regular}
        />
      </View>
    </RouteActionButton>
  );

  const renderComposerCompactLeading = () => splitComposer ? renderComposerCollapsedAttachmentBadge() : (
    <View style={styles.composerCompactLeading}>
      {renderCompactAttachmentButton()}
      {renderComposerCollapsedAttachmentBadge()}
    </View>
  );

  const secondaryStop = splitComposer && composerShowInlineStop;
  const stopTint = composerStopDisabled ? colors.textSecondary : secondaryStop ? colors.textPrimary : colors.ctaText;
  const renderComposerStopButton = () => (
    <RouteActionButton
      accessibilityLabel={t('session.screen.stopSession')}
      accessibilityHint={composerStopDisabledReason ?? undefined}
      disabled={composerStopDisabled}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      onPress={stopSession}
      pressInFallback
      pressedStyle={styles.sendButtonPressed}
      style={[
        styles.sendButton,
        composerStopDisabled && styles.sendButtonInactive,
        secondaryStop && styles.composerPlainTool,
      ]}
      testID="session.stopButton"
    >
      <Square
        color={stopTint}
        size={splitComposer ? iconSize.xs : iconSize.xxs}
        strokeWidth={0}
        fill={stopTint}
      />
    </RouteActionButton>
  );

  const renderComposerInlineStop = () => composerShowInlineStop ? renderComposerStopButton() : null;

  const submitComposer = () => {
    playHaptic('commit');
    void send();
  };

  const renderComposerSendSlot = () => (
    <>
      {composerSendSlotIsStop ? (
        renderComposerStopButton()
      ) : composerShowSendButton ? (
        <RouteActionButton
          ref={sendButtonRef}
          nativeID={handheldSendTarget}
          accessibilityLabel={voiceIsListening ? t('session.screen.voiceStopAndSend') : t('session.screen.sendMessage')}
          accessibilityHint={composerLayout.send.disabledReason ?? composerLayout.guidanceText}
          disabled={composerSendDisabled}
          hitSlop={COMPOSER_CONTROL_HIT_SLOP}
          onLayout={measureSendButtonTarget}
          onPress={submitComposer}
          pressInFallback
          pressedStyle={styles.sendButtonPressed}
          style={[
            styles.sendButton,
            voiceReleaseToSendActive && styles.sendButtonVoiceTarget,
            composerSendDisabled && styles.sendButtonInactive,
          ]}
          testID="session.sendButton"
        >
          {sending || messageEditSubmitting ? (
            <ActivityIndicator color={colors.textSecondary} size="small" />
          ) : (
            splitComposer ? <ArrowUp size={iconSize.action} strokeWidth={iconStroke.regular}
              color={composerSendDisabled ? colors.textSecondary : colors.ctaText} /> :
            <PaperPlaneIcon
              color={composerSendDisabled ? colors.textSecondary : colors.ctaText}
              size={iconSize.lg}
            />
          )}
        </RouteActionButton>
      ) : composerShowVoiceCallButton ? (
        <RouteActionButton
          accessibilityLabel={t('message.voiceCall.startCall')}
          accessibilityHint={
            isVoiceCallActiveElsewhere
              ? t('message.voiceCall.inCallWith', { name: voiceCallState.target?.botName ?? '' })
              : undefined
          }
          disabled={isVoiceCallActiveElsewhere}
          hitSlop={COMPOSER_CONTROL_HIT_SLOP}
          onPress={handleStartCompanionVoiceCall}
          pressInFallback
          pressedStyle={styles.sendButtonPressed}
          style={[
            styles.sendButton,
            isVoiceCallActiveElsewhere && styles.sendButtonInactive,
          ]}
          testID="session.voiceCallButton"
        >
          <AudioLines
            color={isVoiceCallActiveElsewhere ? colors.textSecondary : colors.ctaText}
            size={iconSize.lg}
            strokeWidth={iconStroke.regular}
          />
        </RouteActionButton>
      ) : null}
    </>
  );

  const renderComposerTrailingActions = () => (
    <>
      {renderComposerInlineStop()}
      {composerShowInlineStop && composerVoicePlacement?.floating
        ? (
          <ComposerToolbarVoiceSlot width={voiceRecordingTimer.pillWidth} />
        ) : null}
      {renderComposerSendSlot()}
    </>
  );


    return {
      onHardwareSubmit: composerShowSendButton && !composerSendSlotIsStop && !composerSendDisabled && !voiceIsBusy && !voiceStartPending
        ? submitComposer : undefined,
      headerStop: (
        <RouteActionButton
          accessibilityLabel={t('session.screen.stopSession')}
          accessibilityHint={composerStopDisabledReason ?? undefined}
          disabled={composerStopDisabled}
          onPress={stopSession}
          pressInFallback
          style={styles.composerHeaderStop}
          testID="session.stopButton"
        >
          <Square size={iconSize.xs} strokeWidth={0} fill={composerStopDisabled ? colors.textSecondary : colors.textPrimary} />
          <Text numberOfLines={1} style={styles.composerHeaderLabel}>{t('session.common.stopRun')}</Text>
        </RouteActionButton>
      ),
      toolbar: renderComposerToolbar(),
      detachedAttachment: splitComposer ? renderCompactAttachmentButton() : null,
      leading: renderComposerCompactLeading(),
      trailing: renderComposerTrailingActions(),
      voiceButton: renderComposerVoiceButton,
      attachmentTray: renderComposerAttachmentTray(),
    };
  };

  const [transientNotice, setTransientNotice] = useState<SessionTransientNoticeValue | null>(null);
  const transientNoticeSeqRef = useRef(0);
  const showTransientNotice = useCallback((message: string, durationMs?: number) => {
    transientNoticeSeqRef.current += 1;
    setTransientNotice({ id: transientNoticeSeqRef.current, message, ...(durationMs ? { durationMs } : {}) });
  }, []);
  const replyReadAloud = useMobileReplyReadAloud({
    deviceId, sessionId, botId: companionChat ? companionDisplay?.ref.id : undefined,
    enabled: (isCompanionVoiceTarget || isOrdinarySessionVoiceTarget) && !!deviceId && !!sessionId
      && !isScopedPeer(deviceId) && canUseComposer && appStateActive && liveScreensFocused
      && !remoteUnavailableReason && !voiceCallState.target && voiceState !== 'listening' && !voiceIsProcessing,
    stopForRecording: stopReplyForRecording,
    recordingBusy: () => voicePermissionRequestInFlightRef.current || voiceStartupInFlightRef.current || voiceRecordingActiveRef.current || voiceStopInFlightRef.current,
    owner: auth.accountGeneration, invoke, failed: () => showTransientNotice(t('message.voiceCall.readAloudFailed')),
  });

  const dismissTransientNotice = useCallback(() => setTransientNotice(null), []);

  const resumeQueue = () => {
    const stopTarget = { deviceId, sessionId };
    const stoppedArrivals = sessionStopRequests.arriving()
      .find(({ target }) => target.deviceId === deviceId && target.sessionId === sessionId)?.clientIds ?? [];
    sessionStopRequests.cancel(stopTarget);
    const before = remoteSessionStore.getInputProjection(sessionId);
    const next = before.queueHoldPerMessage
      ? before.pendingQueue.find((item) => item.held !== true) : before.pendingQueue[0];
    const resume = () => maker.input.resume(sessionId, { resumeExecution: true });
    void runOptimisticQueueAction({
      ...resumedQueue(before),
      action: () => sessionStopRequests.track(stopTarget, () => next ? trackSessionStart(sessionId, next.clientId, resume, isInputHeldByHost) : resume()).catch((error) => {
        if (stoppedArrivals.length > 0) sessionStopRequests.begin(stopTarget, stoppedArrivals);
        throw error;
      }),
    });
  };

  const steerQueueItem = (item: QueuedRemoteMessage) => {
    void runOptimisticQueueAction({ ...steeringQueueRow(item.clientId), action: () => sessionStopRequests.track({ deviceId, sessionId }, async () => {
      const prepared = await prepareMobileQueuedSessionReferencesForSteer(
        item,
        invoke,
        remoteSessionStore.getSessionDeviceId,
        deviceId,
      );
      const accepted = await maker.input.steer(sessionId, prepared, { removeFromQueue: true, touchUserSend: true });
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await maker.input.getProjection(sessionId);
      const projectionApplied = remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        projection,
        projectionEpochAtRequestStart,
      );
      if (projectionApplied && remoteSessionStore.getInputProjection(sessionId).pendingQueue
        .some((entry) => entry.clientId === item.clientId)) {
        showTransientNotice(t('message.queue.steerQueued'));
      }
      return accepted;
    }) });
  };

  const moveQueueItem = (clientId: string, direction: 'up' | 'down') => {
    const projection = remoteSessionStore.getInputProjection(sessionId);
    const visibleQueue = projection.pendingQueue.filter(
      (entry) => !isHiddenPendingQueueClientId(entry.clientId),
    );
    const visibleIndex = visibleQueue.findIndex((entry) => entry.clientId === clientId);
    const item = visibleQueue[visibleIndex];
    if (!item) return;
    const { actions } = buildQueueRowPresentation({
      busy: queueBusy, item, originalIndex: visibleIndex, projection,
      queueLength: visibleQueue.length,
      readOnlyReason: queueAvailabilityReason,
    });
    const action = actions[direction === 'up' ? 'moveUp' : 'moveDown'];
    if (action.disabled || action.targetIndex == null) return;
    const targetIndex = mapVisibleQueueTargetIndex(
      projection.pendingQueue,
      visibleQueue,
      action.targetIndex,
    );
    const visibleTargetIndex = action.targetIndex;
    setQueueSelectedClientId(null);
    void runOptimisticQueueAction({
      ...movedQueueRow(projection, clientId, targetIndex),
      action: () => moveQueuedInput(maker.input, sessionId, clientId, {
        rawTargetIndex: targetIndex,
        visibleQueue,
        visibleTargetIndex,
      }),
    });
  };

  const setQueueHold = (clientId: string, held: boolean) => {
    const projection = remoteSessionStore.getInputProjection(sessionId);
    const visibleQueue = projection.pendingQueue.filter(
      (entry) => !isHiddenPendingQueueClientId(entry.clientId),
    );
    const visibleIndex = visibleQueue.findIndex((entry) => entry.clientId === clientId);
    const item = visibleQueue[visibleIndex];
    if (!item) return;
    const { holdAction } = buildQueueRowPresentation({
      busy: queueBusy, item, originalIndex: visibleIndex, projection,
      queueLength: visibleQueue.length,
      readOnlyReason: queueAvailabilityReason,
    });
    if (!holdAction || holdAction.disabled || holdAction.kind !== (held ? 'hold' : 'release')) return;
    const withHeld = (current: InputProjection, next: boolean): InputProjection => ({
      ...current,
      pendingQueue: current.pendingQueue.map((entry) => {
        if (entry.clientId !== clientId) return entry;
        if (next) return { ...entry, held: true as const };
        const rest = { ...entry };
        delete rest.held;
        return rest;
      }),
    });
    void runOptimisticQueueAction({
      optimistic: (current) => withHeld(current, held),
      rollback: (current) => withHeld(current, !held),
      action: () => held
        ? maker.input.setHold(sessionId, clientId)
        : maker.input.setHold(sessionId, null, { releaseClientId: clientId }),
    });
  };

  const makeQueueEditLockCallback = useCallback(() => {
    const callback = createRemoteQueueEditLock({
      owner: outboxOwner, deviceId, sessionId, input: maker.input, editLockId: createOutboxClientId(),
      onError: (clientId, err) => {
        const current = queueEditLockOwnerRef.current ?? queueEditSaveOwnerRef.current;
        if (current?.callback === callback && queueEditingRef.current?.clientId === clientId) {
          setError(formatRemoteError(err));
        }
      },
    });
    return callback;
  }, [deviceId, maker, outboxOwner, sessionId]);

  const removeQueueItem = (clientId: string) => {
    const before = remoteSessionStore.getInputProjection(sessionId);
    const index = before.pendingQueue.findIndex((item) => item.clientId === clientId);
    const removed = index >= 0 ? before.pendingQueue[index] : undefined;
    setLocallyRemovedQueueClientIds((current) => {
      if (current.has(clientId)) return current;
      const next = new Set(current);
      next.add(clientId);
      return next;
    });
    if (!removed) {
      void runQueueAction(() => maker.input.remove(sessionId, clientId));
      return;
    }
    void runOptimisticQueueAction({
      optimistic: (current) => ({
        ...current,
        pendingQueue: current.pendingQueue.filter((item) => item.clientId !== clientId),
      }),
      onFailure: () => {
        setLocallyRemovedQueueClientIds((current) => {
          if (!current.has(clientId)) return current;
          const next = new Set(current);
          next.delete(clientId);
          return next;
        });
      },
      rollback: (current) => {
        if (
          current.pendingQueue.some((item) => item.clientId === clientId)
          || current.withdrawnQueueClientIds?.includes(clientId)
        ) return current;
        const next = [...current.pendingQueue];
        next.splice(Math.min(index, next.length), 0, removed);
        return { ...current, pendingQueue: next };
      },
      action: () => maker.input.remove(sessionId, clientId),
    });
  };

  const discardQueueEditTransientAttachmentResources = useCallback((
    editing: QueueEditingState,
    attachmentsAtExit: readonly RemoteSerializedAttachment[],
  ) => {
    editing.stopTrackingMessageFiles();
    const stashedIds = new Set(editing.stashedAttachments.map((item) => item.id));
    const queuedFileIds = new Set(
      (remoteSessionStore.getInputProjection(sessionId).pendingQueue
        .find((item) => item.clientId === editing.clientId)?.files ?? [])
        .map((item) => item.id),
    );
    const releasedIds = new Set<string>();
    for (const attachment of attachmentsAtExit) {
      if (stashedIds.has(attachment.id) || queuedFileIds.has(attachment.id)) continue;
      if (!editing.messageFileIds.has(attachment.id)) {
        discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
      }
      releasedIds.add(attachment.id);
    }
    releaseUploadedSources([...releasedIds]);
    return releasedIds;
  }, [auth, sessionId, releaseUploadedSources]);

  const discardQueueEditTransientAttachments = useCallback((
    editing: QueueEditingState,
    attachmentsAtExit: readonly RemoteSerializedAttachment[] = attachmentsRef.current,
  ) => {
    discardAllPendingUploads();
    const releasedIds = discardQueueEditTransientAttachmentResources(editing, attachmentsAtExit);
    if (releasedIds.size > 0) {
      for (const attachmentId of releasedIds) {
        composerAnnotationsRef.current?.forgetAttachment(attachmentId);
      }
      setAttachmentPreviews((current) => Object.fromEntries(
        Object.entries(current).filter(([attachmentId]) => !releasedIds.has(attachmentId)),
      ));
      setMediaAssetAttachments((current) => Object.fromEntries(
        Object.entries(current).filter(([, attachmentId]) => !releasedIds.has(attachmentId)),
      ));
    }
  }, [discardAllPendingUploads, discardQueueEditTransientAttachmentResources]);
  useEffect(() => {
    discardQueueEditTransientAttachmentResourcesRef.current =
      discardQueueEditTransientAttachmentResources;
  }, [discardQueueEditTransientAttachmentResources]);

  const restoreMessageEditStash = useCallback((editing: MessageEditingState, mode: 'replace' | 'merge') => {
    const stashHasText = composerDocumentHasContent(editing.stashedDocument);
    const currentHasText = composerDocumentHasContent(composerDocumentRef.current);
    const document = mode === 'replace'
      ? editing.stashedDocument
      : normalizeComposerDocument({
          version: 1,
          nodes: [
            ...composerDocumentRef.current.nodes,
            ...(stashHasText
              ? [
                  ...(currentHasText ? [{ type: 'text' as const, text: '\n\n' }] : []),
                  ...editing.stashedDocument.nodes,
                ]
              : []),
          ],
        });
    const current = mode === 'replace' ? [] : attachmentsRef.current;
    const currentIds = new Set(current.map((attachment) => attachment.id));
    const nextAttachments = [
      ...current,
      ...editing.stashedAttachments.filter((attachment) => !currentIds.has(attachment.id)),
    ];
    composerInputRef.current?.applyDocumentAndSetSelection(
      document, composerDocumentProjectedText(document).length,
    );
    applyComposerDocument(document);
    attachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
  }, [applyComposerDocument]);

  const cancelMessageEdit = useCallback(() => {
    const editing = messageEditingRef.current;
    if (!editing || messageEditSubmittingRef.current) return;
    messageEditSeqRef.current += 1;
    messageEditingRef.current = null;
    setMessageEditing(null);
    discardAllPendingUploads();
    const stashedIds = new Set(editing.stashedAttachments.map((attachment) => attachment.id));
    const discardedIds = new Set<string>();
    for (const attachment of attachmentsRef.current) {
      if (stashedIds.has(attachment.id)) continue;
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
      discardedIds.add(attachment.id);
    }
    releaseUploadedSources([...discardedIds]);
    if (discardedIds.size > 0) {
      setAttachmentPreviews((current) => Object.fromEntries(
        Object.entries(current).filter(([attachmentId]) => !discardedIds.has(attachmentId)),
      ));
      setMediaAssetAttachments((current) => Object.fromEntries(
        Object.entries(current).filter(([, attachmentId]) => !discardedIds.has(attachmentId)),
      ));
    }
    restoreMessageEditStash(editing, 'replace');
  }, [auth, discardAllPendingUploads, releaseUploadedSources, restoreMessageEditStash]);

  const beginMessageEdit = useCallback((clientId: string, draft: MobileMessageEditDraft) => {
    if (!deviceId || !canUseComposer || messageEditSubmittingRef.current || sendInFlightRef.current) return;
    if (messageEditingRef.current?.clientId === clientId) return;
    if (
      queueEditingRef.current
      || remoteSessionStore.getInputProjection(sessionId).pendingQueue.some(
        (entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId),
      )
      || outboxRef.current.length > 0
    ) {
      setError(t('session.messageEdit.queueNotEmpty'));
      return;
    }
    if (getPendingUploadCount() > 0) {
      setError(t('session.messageEdit.uploadsPending'));
      return;
    }
    const previous = messageEditingRef.current;
    const { document: editDocument, aliases: slashRuntimeAliases } =
      displayComposerSlashRuntimeAliases(draft.document);
    const next: MessageEditingState = {
      clientId,
      stashedDocument: previous?.stashedDocument ?? composerDocumentRef.current,
      stashedAttachments: previous ? previous.stashedAttachments : [...attachmentsRef.current],
      rollbackHint: null,
      slashRuntimeAliases,
    };
    messageEditSeqRef.current += 1;
    messageEditingRef.current = next;
    voiceDictationMarks.clear(voiceDictationScope());
    setMessageEditing(next);
    setError(null);
    applyComposerDocument(editDocument, { persist: false });
    const files = buildMessageEditAttachments(draft.attachments, `message-edit:${clientId}`);
    attachmentsRef.current = files;
    setAttachments(files);
    setAttachmentError(null);
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(editDocument);
  }, [applyComposerDocument, canUseComposer, deviceId, getPendingUploadCount, sessionId, t, voiceDictationMarks, voiceDictationScope]);

  const messageEditPreviewSeqRef = useRef(-1);
  useEffect(() => {
    const editing = messageEditing;
    if (!editing || remoteSessionRunning) return;
    const seq = messageEditSeqRef.current;
    if (messageEditPreviewSeqRef.current === seq) return;
    messageEditPreviewSeqRef.current = seq;
    void maker.rewindPreview(sessionId, editing.clientId).then((preview) => {
      const current = messageEditingRef.current;
      if (messageEditSeqRef.current !== seq || !current) return;
      const updated = { ...current, rollbackHint: messageEditRollbackHint(preview) };
      messageEditingRef.current = updated;
      setMessageEditing(updated);
    }, () => undefined);
  }, [maker, messageEditing, remoteSessionRunning, sessionId]);

  const latestLoadedUserClientId = useMemo(
    () => findLastUserMessageClientId(messageListItems),
    [messageListItems],
  );
  useEffect(() => {
    const editing = messageEditingRef.current;
    if (!editing || messageEditSubmittingRef.current) return;
    if (latestLoadedUserClientId && latestLoadedUserClientId !== editing.clientId) cancelMessageEdit();
  }, [cancelMessageEdit, latestLoadedUserClientId, messageEditing]);

  const hasBlockingPendingQueue = useMemo(
    () => inputProjection.pendingQueue.some((entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId)),
    [inputProjection.pendingQueue],
  );
  useEffect(() => {
    if (!messageEditingRef.current || messageEditSubmittingRef.current) return;
    if (hasBlockingPendingQueue) cancelMessageEdit();
  }, [cancelMessageEdit, hasBlockingPendingQueue, messageEditing]);

  function persistMessageEditDraft(draftSessionId: string, input: { stash: ComposerDocument; replacement: ComposerDocument | null }) {
    const merged = mergeMessageEditDraft({
      stored: readComposerDocumentDraftSync(draftSessionId),
      ...input,
    });
    saveComposerDraft(draftSessionId, composerDocumentProjectedText(merged));
    saveComposerDocumentDraft(draftSessionId, merged);
  }

  async function submitMessageEdit(documentOverride?: ComposerDocument) {
    const editing = messageEditingRef.current;
    if (!editing || messageEditSubmittingRef.current || sendInFlightRef.current) return;
    if (!deviceId || !canUseComposer) return;
    const requestStop = captureRemoteInputStop(maker.input, deviceId, sessionId, MESSAGE_EDIT_STOP_OPTIONS);
    const seq = messageEditSeqRef.current;
    const stillCurrent = () => messageEditSeqRef.current === seq && outboxSessionAliveRef.current === sessionId;
    let document = documentOverride ?? composerDocumentRef.current;
    const inputAtSend = composerInputRef.current;
    if (!documentOverride && inputAtSend?.flushDocument) {
      try {
        document = await inputAtSend.flushDocument(stillCurrent);
      } catch {
        if (stillCurrent()) Alert.alert(t('session.screen.operationFailed'), t('session.screen.inputSyncFailed'));
        return;
      }
      if (!stillCurrent()) return;
    }
    const resendDocument = restoreComposerSlashRuntimeAliases(document, editing.slashRuntimeAliases);
    if (!composerDocumentHasContent(document) && attachmentsRef.current.length === 0 && getPendingUploadCount() === 0) {
      return;
    }
    const hasPendingInput = () => remoteSessionStore.getInputProjection(sessionId).pendingQueue.some(
      (entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId),
    ) || getCurrentMobileOutboxRecords().some(
      (record) => record.deviceId === deviceId && record.item.sessionId === sessionId,
    );
    if (hasPendingInput()) {
      setError(t('session.messageEdit.queueNotEmpty'));
      return;
    }
    messageEditSubmittingRef.current = true;
    setMessageEditSubmitting(true);
    const lockGeneration = ++messageEditLockGenerationRef.current;
    setError(null);
    setComposerVoiceHoldArmed(false);
    composerInputRef.current?.blur();
    Keyboard.dismiss();
    try {
      let updated: Awaited<ReturnType<typeof maker.rewindCommit>> | null;
      try {
        updated = await commitMessageEditRewind({
          rewindCommit: (opts) => maker.rewindCommit(sessionId, editing.clientId, opts),
          requestStop,
          hasPendingInput,
          ...(messageEditingRef.current?.rollbackHint?.kind === 'conversation-only'
            ? { allowFileRestore: false as const }
            : {}),
          stillCurrent,
        });
      } catch (err) {
        if (stillCurrent()) setError(messageEditErrorText(err) ?? humanizeRemoteError(err));
        return;
      }
      if (updated) remoteSessionStore.applySessionPatch(deviceId, sessionId, updated);
      if (!stillCurrent()) {
        persistMessageEditDraft(sessionId, { stash: editing.stashedDocument, replacement: resendDocument });
        if (updated) remoteSessionStore.invalidateSessionMessageWindow(sessionId, deviceId);
        return;
      }
      const editVoiceDictationScope = voiceDictationScope();
      const editVoiceDictation = voiceDictationMarks.has(editVoiceDictationScope);
      voiceDictationMarks.clear(editVoiceDictationScope);
      messageEditSeqRef.current += 1;
      messageEditingRef.current = null;
      setMessageEditing(null);
      if (!updated || resendDocument !== document) {
        composerInputRef.current?.applyDocumentAndSetSelection(
          resendDocument,
          composerDocumentProjectedText(resendDocument).length,
        );
        applyComposerDocument(resendDocument, { persist: false });
      }
      if (!updated) {
        restoreMessageEditStash(editing, 'merge');
        setError(t('session.messageEdit.queueNotEmpty'));
        return;
      }
      const accepted = await send({
        documentOverride: resendDocument,
        messageEditResend: true,
        voiceDictation: editVoiceDictation,
      });
      await requestSync({ reason: 'rewind-commit', replaceMessages: true }).catch(() => undefined);
      if (outboxSessionAliveRef.current !== sessionId) {
        persistMessageEditDraft(sessionId, {
          stash: editing.stashedDocument,
          replacement: accepted === true ? null : resendDocument,
        });
        return;
      }
      restoreMessageEditStash(editing, 'merge');
    } finally {
      if (messageEditLockGenerationRef.current === lockGeneration) {
        messageEditSubmittingRef.current = false;
        setMessageEditSubmitting(false);
      }
    }
  }

  const queueEditDraftScope = useMemo(() => deviceId && sessionId && !outboxOwner.switching
    ? createQueueEditDraftScope(outboxOwner, deviceId, sessionId) : null,
  [deviceId, outboxOwner, sessionId]);
  const beginQueueEdit = useCallback((item: QueuedRemoteMessage, restored?: ResumedQueueEdit) => {
    if (queueAvailabilityReason || queueBusy) return;
    if (messageEditingRef.current) return;
    if (queueEditSaveInFlightRef.current) {
      setError(t('session.screen.savingPreviousQueueEdit'));
      return;
    }
    if (pendingUploads.length > 0) {
      setError(t('session.screen.attachmentsUploadingBeforeEdit'));
      return;
    }
    const previous = queueEditingRef.current;
    if (previous?.clientId === item.clientId) return;
    if (previous) {
      voiceDictationMarks.clear(voiceDictationScope());
      discardQueueEditTransientAttachments(previous);
    }
    const textState = restored?.textState ?? createQueueEditTextState(item);
    const document = restored?.document ?? textState.document;
    const messageFileIds = restored
      ? new Set([...restored.messageFileIds, ...(item.files ?? []).map((file) => file.id)])
      : new Set((item.files ?? []).map((file) => file.id));
    const next: QueueEditingState = {
      clientId: item.clientId,
      stashedDraft: previous?.stashedDraft ?? draftRef.current,
      stashedDocument: previous?.stashedDocument ?? composerDocumentRef.current,
      stashedAttachments: previous?.stashedAttachments ?? [...attachmentsRef.current],
      messageFileIds,
      removedMessageFiles: restored ? [...restored.removedMessageFiles] : [],
      stopTrackingMessageFiles: () => undefined,
      textState,
      draftTarget: queueEditDraftScope?.begin(item),
      resumed: restored !== undefined,
    };
    next.stopTrackingMessageFiles = remoteSessionStore.subscribeInputProjection(sessionId, (projection) => {
      next.messageFileIds = queueEditMessageFileIds(next, projection);
    });
    queueEditingRef.current = next;
    if (restored?.voiceDictation) voiceDictationMarks.mark(voiceDictationScope());
    else voiceDictationMarks.clear(voiceDictationScope());
    setQueueEditing(next);
    setQueueSelectedClientId(null);
    applyComposerDocument(document, { persist: false });
    const files = restored ? [...restored.attachments] : (item.files ? [...item.files] : []);
    attachmentsRef.current = files;
    setAttachments(files);
    if (restored) {
      if (Object.keys(restored.attachmentPreviews).length > 0) {
        setAttachmentPreviews((current) => {
          const merged = { ...current, ...restored.attachmentPreviews };
          attachmentPreviewsRef.current = merged;
          return merged;
        });
      }
      if (Object.keys(restored.mediaAssetAttachments).length > 0) {
        setMediaAssetAttachments((current) => {
          const merged = { ...current, ...restored.mediaAssetAttachments };
          mediaAssetAttachmentsRef.current = merged;
          return merged;
        });
      }
      composerAnnotationsRef.current?.restoreAttachments(restored.annotations);
    }
    setAttachmentError(null);
    if (restored?.lockOwner) {
      const existingOwner = queueEditLockOwnerRef.current;
      if (existingOwner && existingOwner !== restored.lockOwner) {
        void releaseQueueEditLockAfter(existingOwner, null).catch(() => undefined);
      }
      queueEditLockOwnerRef.current = restored.lockOwner;
    } else {
      queueEditLockOwnerRef.current = acquireQueueEditLock(
        queueEditLockOwnerRef.current,
        item.clientId,
        makeQueueEditLockCallback(),
      );
    }
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(document);
  }, [applyComposerDocument, discardQueueEditTransientAttachments, pendingUploads.length,
    queueAvailabilityReason, queueBusy, queueEditDraftScope, makeQueueEditLockCallback, sessionId, t, voiceDictationMarks, voiceDictationScope]);

  useEffect(() => {
    if (!queueEditDraftScope || !liveScreensFocused || !composerDraftHydrated || !canUseComposer
      || queueAvailabilityReason || queueBusy || sending || pendingUploads.length > 0
      || queueEditingRef.current || messageEditingRef.current || queueEditSaveInFlightRef.current
      || currentSessionRef?.current?.status === 'archived'
      || currentSessionRef?.current?.status === 'deleted'
      || remoteSessionStore.getInputProjection(sessionId) !== inputProjection) return;
    const saved = queueEditDraftScope.take(inputProjection, pendingSendItems);
    if (saved) beginQueueEdit(saved.item, saved);
  }, [beginQueueEdit, canUseComposer, composerDraftHydrated, inputProjection, liveScreensFocused,
    pendingSendItems, pendingUploads.length, queueAvailabilityReason, queueBusy, queueEditDraftScope, sending, sessionId]);

  const reconnectWaitingComputer = useWaitingComputerRecovery(
    deviceId, waitingSend?.clientId, readDeviceList, recoverWaitingPeer,
  );
  const mutateUnsent = (mutation: UnsentInputMutation) => {
    const apply = () => {
      if (outboxSessionAliveRef.current !== sessionId || queueAvailabilityReason) return;
      void runQueueAction(() => maker.input.mutateUnsent(sessionId, mutation));
    };
    if (mutation.action === 'retry') apply();
    else Alert.alert(t('session.outbox.deleteConfirmTitle'), t('session.outbox.deleteConfirmBody'), [
      { text: t('session.common.cancel'), style: 'cancel' },
      { text: t('session.common.delete'), style: 'destructive', onPress: apply },
    ]);
  };
  const pendingSendActions = usePendingSendActions({
    deviceId,
    waitingComputerName: deviceName,
    reconnectComputer: waitingSend ? reconnectWaitingComputer : undefined,
    beginQueueEdit, moveQueueItem, setQueueHold, queueBusy, queueSelectedClientId,
    removeQueueItem, removeOutboxItem, retryOutboxItem, sessionId,
    mutateUnsent: queueAvailabilityReason ? undefined : mutateUnsent,
    setQueueSelectedClientId, steerQueueItem,
  });

  const exitQueueEdit = useCallback((saved: boolean, options?: { restoreStash?: boolean }) => {
    const editing = queueEditingRef.current;
    if (!editing) return;
    voiceDictationMarks.clear(voiceDictationScope());
    const currentDocument = composerDocumentRef.current;
    const restoredDocument = !saved || !composerDocumentHasContent(currentDocument)
      ? editing.stashedDocument
      : normalizeComposerDocument({
          version: 1,
          nodes: [
            ...editing.stashedDocument.nodes,
            ...(composerDocumentHasContent(editing.stashedDocument)
              ? [{ type: 'text' as const, text: '\n\n' }]
              : []),
            ...currentDocument.nodes,
          ],
        });
    queueEditingRef.current = null;
    setQueueEditing(null);
    const currentLockOwner = queueEditLockOwnerRef.current;
    const idleLockOwner = currentLockOwner?.clientId === editing.clientId
      ? currentLockOwner
      : null;
    const currentSaveOwner = queueEditSaveOwnerRef.current;
    const saveLockOwner = currentSaveOwner?.clientId === editing.clientId
      ? currentSaveOwner
      : null;
    if (idleLockOwner) queueEditLockOwnerRef.current = null;
    if (saveLockOwner) queueEditSaveOwnerRef.current = null;
    const lockOwner = saveLockOwner ?? idleLockOwner;
    const inFlightSave = saveLockOwner ? queueEditSaveInFlightRef.current : null;
    if (lockOwner) {
      void releaseQueueEditLockAfter(lockOwner, inFlightSave)
        .catch(() => undefined);
    }
    if (inFlightSave) {
      const attachmentsSnapshot = [...attachmentsRef.current];
      const discard = () => discardQueueEditTransientAttachments(editing, attachmentsSnapshot);
      void inFlightSave.then(discard, discard);
    } else {
      discardQueueEditTransientAttachments(editing);
    }
    if (options?.restoreStash !== false) {
      composerInputRef.current?.applyDocumentAndSetSelection(
        restoredDocument, composerDocumentProjectedText(restoredDocument).length,
      );
      applyComposerDocument(restoredDocument);
      attachmentsRef.current = [...editing.stashedAttachments];
      setAttachments([...editing.stashedAttachments]);
    } else {
      attachmentsRef.current = [];
      setAttachments([]);
    }
  }, [applyComposerDocument, discardQueueEditTransientAttachments, voiceDictationMarks, voiceDictationScope]);

  const cancelQueueEdit = useCallback(() => exitQueueEdit(false), [exitQueueEdit]);
  const finishQueueEditSave = useCallback(() => exitQueueEdit(true), [exitQueueEdit]);

  useEffect(() => {
    const markRemoved = () => {
      sessionRemovedKeyRef.current = sessionId;
      if (queueEditingRef.current && !queueEditSaveInFlightRef.current) {
        exitQueueEdit(false, { restoreStash: false });
      }
    };
    const matchesActiveDevice = (removedDeviceId: string, allowEmpty: boolean) => {
      const activeDeviceId = deviceIdRef.current || deviceId;
      if (!removedDeviceId) return allowEmpty;
      if (!activeDeviceId || removedDeviceId === activeDeviceId) return true;
      const resolve = remoteSessionStore.resolveCanonicalDeviceId;
      if (!resolve) return false;
      const resolvedRemoved = resolve(removedDeviceId);
      const resolvedActive = resolve(activeDeviceId);
      return Boolean(resolvedRemoved && resolvedActive && resolvedRemoved === resolvedActive);
    };
    const stopSessionRemoved = remoteSessionStore.onSessionRemoved?.((removedDeviceId, removedSessionId) => {
      if (removedSessionId !== sessionId) return;
      if (!matchesActiveDevice(removedDeviceId, true)) return;
      markRemoved();
    });
    const stopDeviceRemoved = remoteSessionStore.onDeviceRemoved?.((removedDeviceId) => {
      if (!matchesActiveDevice(removedDeviceId, false)) return;
      markRemoved();
    });
    return () => {
      stopSessionRemoved?.();
      stopDeviceRemoved?.();
    };
  }, [deviceId, exitQueueEdit, sessionId]);

  useEffect(() => {
    if (currentSession?.status === 'active' && !currentSession.cacheSeeded) {
      if (sessionRemovedKeyRef.current === sessionId) sessionRemovedKeyRef.current = null;
      return;
    }
    if (currentSession?.status !== 'archived' && currentSession?.status !== 'deleted') return;
    sessionRemovedKeyRef.current = sessionId;
    queueEditDraftScope?.discard();
    if (queueEditingRef.current && !queueEditSaveInFlightRef.current) {
      exitQueueEdit(false, { restoreStash: false });
    }
  }, [currentSession?.cacheSeeded, currentSession?.status, exitQueueEdit, queueEditDraftScope, sessionId]);

  useEffect(() => {
    const editing = queueEditing;
    if (!editing) return;
    const item = inputProjection.pendingQueue.find(entry => entry.clientId === editing.clientId);
    if (!item || (editing.resumed && !queueEditSaveInFlightRef.current && !editing.draftTarget?.matches(item))) {
      cancelQueueEdit();
    }
  }, [cancelQueueEdit, inputProjection.pendingQueue, queueEditing]);

  const clearFailureWhile = (action: () => Promise<InputProjection>) => {
    const before = remoteSessionStore.getInputProjection(sessionId);
    setRetryHiddenTailClientId(before.errorPersistId ?? findErrorTailClientId(messages));
    return runOptimisticQueueAction({ ...clearedFailure(before), action });
  };
  const retryQueueErrorWithRecovery = (capturedRecoveryClientId?: string | null, capturedTailRecoveryId?: string) => {
    if (queueAvailabilityReason || !inputProjection.errorRetryText || isHistoryRecoveryPending()) return;
    const confirmedRecoveryClientId = (
      typeof capturedRecoveryClientId === 'string' || capturedRecoveryClientId === null
        ? capturedRecoveryClientId
        : currentRecoveryClientId
    ) ?? undefined;
    invalidateHistoryRecoveryNavigation();
    const expectedTailRecoveryId = capturedRecoveryClientId === undefined ? inputProjection.tailRecovery?.id : capturedTailRecoveryId;
    void clearFailureWhile(() => sessionStopRequests.track({ deviceId, sessionId }, () => trackSessionStart(
      sessionId,
      confirmedRecoveryClientId ?? `retry:${sessionId}`,
      () => maker.input.retryLastError(
        sessionId,
        confirmedRecoveryClientId || expectedTailRecoveryId
          ? { ...(confirmedRecoveryClientId ? { ownerConfirmed: true, confirmedRecoveryClientId } : {}), expectedTailRecoveryId }
          : undefined,
      ),
      isInputHeldByHost,
    )));
  };
  const retryQueueError = () => {
    retryQueueErrorWithRecovery();
  };

  const canContinueError = canContinueFailedTurn({
    error: inputProjection.error,
    retryText: inputProjection.errorRetryText,
    running: isSessionStreaming || inputProjection.queueAbortPending
      || !!inputProjection.credentialSwitchWait || inputProjection.pendingQueue.length > 0
      || settlingItemsForRender.length > 0,
    hostCanContinue: inputProjection.tailRecovery ? inputProjection.tailRecovery.action === 'continue' : inputProjection.errorCanContinue === true,
  });
  const continueQueueError = () => {
    if (!canContinueError || queueAvailabilityReason || isHistoryRecoveryPending()) return;
    if (!currentSession || currentSession.cacheSeeded) {
      setError(t('session.screen.sessionNotSyncedRetry'));
      return;
    }
    invalidateHistoryRecoveryNavigation();
    const queued = buildQueuedTextMessage(currentSession, CONTINUE_AFTER_ERROR_PROMPT);
    queued.createOpts = { ...queued.createOpts, planMode: false };
    void clearFailureWhile(() => sessionStopRequests.track({ deviceId, sessionId }, () => trackSessionStart(
      sessionId,
      queued.clientId,
      () => maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() }),
      isInputHeldByHost,
    )));
  };

  const clearQueueError = () => {
    if (queueAvailabilityReason) return;
    const expectedTailRecoveryId = inputProjection.tailRecovery?.id;
    void clearFailureWhile(() => maker.input.clearError(sessionId, expectedTailRecoveryId ? { expectedTailRecoveryId } : undefined));
  };

  const cancelUsageLimitWait = () => {
    if (queueAvailabilityReason) return;
    void runQueueAction(() => maker.input.cancelUsageLimitWait(sessionId));
  };

  const sendRef = useRef(send);
  sendRef.current = send;
  const quickSendText = useCallback(
    async (text: string) => (await sendRef.current({ independentText: text })) === true,
    [],
  );

  const handleFollowUpAskUser = useStableReturningCallback(async (submission: AskUserFollowUpSubmission, report?: (failure: RestoredFollowUpFailure) => void): Promise<boolean> => {
    if (!sessionId || !canUseComposer) return false;
    if (submission.requestId) {
      const liveMatch = pending.find((item) => readRequestId(item) === submission.requestId);
      if (liveMatch) {
        setPendingInteractionActiveRequestId(submission.requestId);
        if (isPendingInteractionCollapsed(collapsedPendingRequestIds, submission.requestId)) {
          togglePendingInteractionCollapse(sessionId, submission.requestId);
        }
        return true;
      }
    }
    const modelText = formatAsyncQuestionSupplement(
      submission.questions,
      submission.answers,
      { late: true },
    );
    if (!modelText) return false;
    try {
      const targetSession = currentSession && !currentSession.cacheSeeded
        ? currentSession
        : await maker.getSession(sessionId);
      const answerIdentityText = formatAsyncQuestionSupplement(
        submission.questions,
        submission.answers,
      );
      const answerId = bytesToHex(sha256(answerIdentityText));
      const displayText = formatAsyncQuestionReplyDisplay(
        submission.questions,
        submission.answers,
      );
      const queued = buildQueuedTextMessage(
        targetSession,
        displayText,
        new Date(),
        `question-reply:followup:${submission.requestId ?? 'history'}:${answerId}`,
        { planMode: false },
      );
      queued.text = modelText;
      const shouldSteer = remoteSessionRunning && !inputProjection.queuePaused;
      const restoredOpts = report ? { restoredQuestion: true } : {};
      const steered = shouldSteer
        ? await maker.input.steer(sessionId, queued, { touchUserSend: true, ...restoredOpts })
        : false;
      if (!steered) {
        let projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now(), ...restoredOpts });
        if (projection.queuePaused && inputProjection.queuePaused && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
          projection = await maker.input.resume(sessionId, { resumeExecution: false });
        }
        remoteSessionStore.setInputProjection(sessionId, projection);
      }
      return true;
    } catch (err) {
      if (report) settleRestoredFollowUpFailure(err, () => report('handled'), () => report('refused'), () => report('unconfirmed'));
      else setError(formatRemoteError(err));
      return false;
    }
  }, RETURN_FALSE_ASYNC);

  const [tailInterruptAcked, setTailInterruptAcked] = useState(false);
  const [tailBannerBusy, setTailBannerBusy] = useState(false);
  useEffect(() => {
    setTailInterruptAcked(false);
    setTailBannerBusy(false);
    setRetryHiddenTailClientId(null);
  }, [sessionId]);
  const tailContinuationInFlight = useMemo(
    () => inputProjection.pendingQueue.some(isContinuationQueueItem)
      || settlingItemsForRender.some(isContinuationQueueItem),
    [inputProjection.pendingQueue, settlingItemsForRender],
  );
  useEffect(() => {
    if (retryHiddenTailClientId === null) return;
    if (tailContinuationInFlight || isSessionStreaming || inputProjection.error) {
      setRetryHiddenTailClientId(null);
    }
  }, [tailContinuationInFlight, isSessionStreaming, inputProjection.error, retryHiddenTailClientId]);
  useEffect(() => {
    if (retryHiddenTailClientId === null) return undefined;
    const timer = setTimeout(() => setRetryHiddenTailClientId(null), TAIL_RETRY_HIDE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [retryHiddenTailClientId]);
  useEffect(() => {
    if (isSessionStreaming) setTailInterruptAcked(true);
  }, [sessionId, isSessionStreaming]);
  const tailHiddenForBanner = useMemo(() => {
    if (!retryHiddenTailClientId) return dismissedTailErrorClientIds;
    return new Set([...dismissedTailErrorClientIds, retryHiddenTailClientId]);
  }, [dismissedTailErrorClientIds, retryHiddenTailClientId]);
  const tailBannerState = useMemo(() => resolveSessionTailBanner({
    messages,
    session: currentSession,
    projection: inputProjection,
    isSessionStreaming,
    continuationInFlight: tailContinuationInFlight,
    sessionMetadataSyncedForConnection: sessionMetadataSyncedKey === `${sessionId}:${connectionEpoch}`,
    interruptAcked: tailInterruptAcked,
    hiddenErrorClientIds: tailHiddenForBanner,
  }), [connectionEpoch, currentSession, i18nInstance.language, inputProjection, isSessionStreaming, messages, sessionId, sessionMetadataSyncedKey, tailContinuationInFlight, tailHiddenForBanner, tailInterruptAcked]);

  const pluginGroupSwitchOffer = useMobilePluginGroupSwitchOffer({
    invoke, hostDeviceId: deviceId, sessionId,
    errorId: pluginEngineTask && status === 'online' && !isSharedTaskPeer(deviceId) && tailBannerState?.kind === 'error-tail'
      ? tailBannerState.clientId : undefined,
  });
  const sendTailContinuation = async (errorClientId: string | null, interrupted: boolean, freshSession?: RemoteSession) => {
    const sessionAtSend = freshSession ?? currentSession;
    if (tailBannerBusy || !sessionId || isHistoryRecoveryPending()) return;
    if (!sessionAtSend || sessionAtSend.cacheSeeded) {
      setError(t('session.screen.sessionNotSyncedRetry'));
      return;
    }
    invalidateHistoryRecoveryNavigation();
    const prompt = interrupted ? CONTINUE_AFTER_APP_EXIT_PROMPT : CONTINUE_AFTER_ERROR_PROMPT;
    setTailBannerBusy(true);
    if (errorClientId) {
      setRetryHiddenTailClientId(errorClientId);
    } else {
      setTailInterruptAcked(true);
    }
    try {
      const queued = buildQueuedTextMessage(sessionAtSend, prompt);
      queued.createOpts = { ...queued.createOpts, planMode: false };
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
      remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        projection,
        projectionEpochAtRequestStart,
      );
    } catch (err) {
      if (errorClientId) {
        setRetryHiddenTailClientId((current) =>
          current === errorClientId ? null : current,
        );
      } else {
        setTailInterruptAcked(false);
      }
      setError(formatRemoteError(err));
    } finally {
      setTailBannerBusy(false);
    }
  };
  const continueTailBanner = async () => {
    const state = tailBannerState;
    if (!state) return;
    await sendTailContinuation(
      state.kind === 'error-tail' ? state.clientId : null,
      state.kind === 'interrupted' || state.continueKind === 'interrupted',
    );
  };
  const applyPluginGroupSwitch = async () => {
    if (!pluginGroupSwitchOffer || tailBannerBusy || tailBannerState?.kind !== 'error-tail' || isHistoryRecoveryPending()) return;
    setTailBannerBusy(true);
    try {
      if (!await acceptMobilePluginGroupSwitchOffer(invoke, deviceId, sessionId, pluginGroupSwitchOffer.memberKey)) {
        setError(t('session.providerGroupRebalance.pluginSwitchUnavailable'));
        return;
      }
      const fresh = await maker.getSession(sessionId);
      if (!fresh || !isPluginEngineSessionKind(fresh.agentKind) || !matchesMobilePluginGroupMember(pluginGroupSwitchOffer, fresh)) {
        setError(t('session.providerGroupRebalance.pluginSwitchUnavailable'));
        return;
      }
      await sendTailContinuation(tailBannerState.clientId, false, fresh);
    } catch (error) {
      setError(formatRemoteError(error));
    } finally {
      setTailBannerBusy(false);
    }
  };
  const retryErrorClientId = useMemo(() => {
    if (isSessionTailContinuationSuppressed({
      projection: inputProjection,
      isSessionStreaming,
      continuationInFlight: tailContinuationInFlight,
    })) return null;
    const id = findRetryableDismissedErrorTailClientId(messages, dismissedTailErrorClientIds);
    return id && id !== retryHiddenTailClientId ? id : null;
  }, [dismissedTailErrorClientIds, inputProjection, isSessionStreaming, messages, retryHiddenTailClientId,
    tailContinuationInFlight]);
  const retryDismissedTailError = useStableCallback(() => {
    if (retryErrorClientId) void sendTailContinuation(retryErrorClientId, false);
  });

  const dismissTailBanner = useCallback(() => {
    const state = tailBannerState;
    if (!state || !sessionId) return;
    if (state.kind === 'error-tail') {
      setDismissedTailErrorClientIds((prev) => new Set([...prev, state.clientId]));
      void maker.dismissErrorMessage(sessionId, state.clientId).catch(() => undefined);
    } else {
      setTailInterruptAcked(true);
      void maker.ackInterruptedTurn(sessionId).catch(() => undefined);
    }
  }, [maker, sessionId, tailBannerState]);

  const isLiveSafetyRefusal = Boolean(
    !isSessionStreaming
    && !tailContinuationInFlight
    && inputProjection.error
    && isProviderSafetyRefusalError(inputProjection.error, inputProjection.errorReason),
  );
  const isTailSafetyRefusal = Boolean(
    !inputProjection.error
    && tailBannerState?.kind === 'error-tail'
    && tailBannerState.continueKind === 'error'
    && isProviderSafetyRefusalError(tailBannerState.rawError ?? '', tailBannerState.reason ?? undefined),
  );
  const isSafetyRefusalShowing = isLiveSafetyRefusal || isTailSafetyRefusal;
  const safetyRefusalSurface = isLiveSafetyRefusal
    ? 'live'
    : isTailSafetyRefusal
      ? 'tail'
      : null;
  const safetyRefusalLiveInstanceId = isLiveSafetyRefusal ? (inputProjection.errorInstanceId ?? null) : null;
  const safetyRefusalPersistedMessageId = isLiveSafetyRefusal
    ? (inputProjection.errorPersistId ?? null)
    : isTailSafetyRefusal && tailBannerState?.kind === 'error-tail'
      ? tailBannerState.clientId
      : null;
  const activeSafetyRefusal = useMemo<SafetyRefusalActiveIdentity | null>(
    () =>
      safetyRefusalSurface
        ? {
            surface: safetyRefusalSurface,
            liveInstanceId: safetyRefusalLiveInstanceId,
            persistedMessageId: safetyRefusalPersistedMessageId,
          }
        : null,
    [safetyRefusalSurface, safetyRefusalLiveInstanceId, safetyRefusalPersistedMessageId],
  );
  const [safetyRefusalEpisode, setSafetyRefusalEpisode] = useState<SafetyRefusalEpisodeState | null>(null);
  const safetyRefusalEpisodeRef = useRef<SafetyRefusalEpisodeState | null>(null);
  const updateSafetyRefusalEpisode = useCallback(
    (updater: (prev: SafetyRefusalEpisodeState | null) => SafetyRefusalEpisodeState | null) => {
      const next = updater(safetyRefusalEpisodeRef.current);
      if (next === safetyRefusalEpisodeRef.current) return next;
      safetyRefusalEpisodeRef.current = next;
      setSafetyRefusalEpisode(next);
      return next;
    },
    [],
  );
  const sessionPersistedSafetyCanonicalModel = canonicalSafetyModelId(currentSession?.model ?? null);
  const fallbackEffectiveSafetyModelId =
    pluginEngineSwitchIntent?.model ?? agentSwitchIntent?.model ?? currentSession?.model ?? null;
  const effectiveSafetyModelId = effectiveSafetyRefusalModelId(
    safetyRefusalEpisode,
    sessionId,
    activeSafetyRefusal,
    fallbackEffectiveSafetyModelId,
  );
  const currentSafetyCanonicalModel = canonicalSafetyModelId(effectiveSafetyModelId);
  const refusedCanonicalModel = safetyRefusalRefusedCanonicalModel(
    safetyRefusalEpisode,
    sessionId,
    activeSafetyRefusal,
    sessionPersistedSafetyCanonicalModel,
  );
  const modelSwitchedSinceRefusal = hasSwitchedSafetyRefusalModel(
    safetyRefusalEpisode,
    sessionId,
    activeSafetyRefusal,
    currentSafetyCanonicalModel,
  );
  const activeSafetyRefusalRef = useRef<SafetyRefusalActiveIdentity | null>(activeSafetyRefusal);
  activeSafetyRefusalRef.current = activeSafetyRefusal;
  const sessionPersistedSafetyCanonicalModelRef = useRef<string | null>(sessionPersistedSafetyCanonicalModel);
  sessionPersistedSafetyCanonicalModelRef.current = sessionPersistedSafetyCanonicalModel;
  const fallbackEffectiveSafetyModelIdRef = useRef<string | null>(fallbackEffectiveSafetyModelId);
  fallbackEffectiveSafetyModelIdRef.current = fallbackEffectiveSafetyModelId;
  const noteSafetyRefusalModelSwitched = useCallback(
    (modelId: string, options?: { source?: 'staged-model-group'; selectionKey?: string }) => {
      updateSafetyRefusalEpisode((prev) =>
        noteSafetyRefusalModelSwitchedInEpisode(prev, {
          sessionId,
          active: activeSafetyRefusalRef.current,
          fallbackRefusedCanonicalModel: sessionPersistedSafetyCanonicalModelRef.current,
          modelId,
          ...(options?.source ? { source: options.source } : {}),
          ...(options?.selectionKey ? { selectionKey: options.selectionKey } : {}),
        }),
      );
    },
    [sessionId, updateSafetyRefusalEpisode],
  );
  const clearStagedSafetyRefusalModelSwitch = useCallback(() => {
    updateSafetyRefusalEpisode((prev) => clearStagedSafetyRefusalInEpisode(prev, sessionId));
  }, [sessionId, updateSafetyRefusalEpisode]);
  const safetySwitchInFlightCountRef = useRef(0);
  const modelPickSeqRef = useRef(0);
  const [safetySwitchSettledSeq, setSafetySwitchSettledSeq] = useState(0);

  const requestPostSettleModelSync = useCallback((
    targetDeviceId: string,
    targetSessionId: string,
    extraFields?: readonly string[],
  ) => {
    remoteSessionStore.requestReseed(targetDeviceId);
    const owner = getMobileAuthOwner();
    void refreshAuthoritativeSessionModelState({
      deviceId: targetDeviceId,
      sessionId: targetSessionId,
      maker,
      store: remoteSessionStore,
      guard: sessionMetaWriteGuard,
      pendingWrites: sessionPendingWrites,
      extraFields,
      isCurrent: () => isMobileAuthOwnerCurrent(owner),
    });
  }, [maker]);

  const runControlAction = async (
    action: (modelWrite: { isLatest(): boolean }) => Promise<void | boolean>,
    optimisticPatch?: Partial<RemoteSession>,
    opts?: { recover?: 'rollback' | 'refetch'; protectModelSelection?: boolean },
  ) => {
    if (!canUseRemoteSessionControls) return false;
    setControlBusy(true);
    if (!outboxConnectionDispatchBlocked) setError(null);
    const pendingFields = sessionPendingWrites.pendingFields(sessionId);
    const recover = opts?.recover
      ?? (optimisticPatch && pendingFields.some((field) => field in optimisticPatch) ? 'refetch' : undefined);
    let rollbackPatch: Partial<RemoteSession> | null = null;
    let releaseModelWrite: (() => boolean) | undefined;
    let writeGuard: { isLatest(): boolean; markSettled(): void } | undefined;
    let needsPostSettleReseed = false;
    if (optimisticPatch && deviceId && currentSession) {
      if (opts?.protectModelSelection) {
        releaseModelWrite = sessionPendingWrites.track(sessionId, Object.keys(optimisticPatch));
        writeGuard = sessionMetaWriteGuard.begin(sessionId, Object.keys(optimisticPatch));
        remoteSessionStore.noteLocalSessionMutation(deviceId);
      }
      const rollback: Record<string, unknown> = {};
      for (const key of Object.keys(optimisticPatch)) {
        rollback[key] = currentSession[key as keyof RemoteSession];
      }
      rollbackPatch = rollback as Partial<RemoteSession>;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, optimisticPatch);
    }
    const modelWrite = sessionMetaWriteGuard.begin(sessionId, [], ['model', 'effort']);
    try {
      const applied = await sessionMetaWriteQueue.enqueue(sessionId, SESSION_CONTROL_WRITES, () => action(modelWrite));
      if (applied === false && rollbackPatch && deviceId) {
        await recoverOptimisticControlPatch({
          deviceId,
          sessionId,
          optimisticPatch: optimisticPatch ?? rollbackPatch,
          rollbackPatch,
          recover,
          maker,
          store: remoteSessionStore,
          isCurrent: () => !writeGuard || writeGuard.isLatest(),
        });
      }
      if (
        opts?.protectModelSelection
        && optimisticPatch
        && deviceId
      ) {
        const latest = writeGuard?.isLatest() === true;
        const hadMaskedPush = latest
          && sessionPendingWrites.consumeMaskedPush(sessionId, Object.keys(optimisticPatch));
        if ((applied === false && (!latest || recover !== 'refetch')) || hadMaskedPush) {
          needsPostSettleReseed = true;
        }
      }
      return applied !== false;
    } catch (err) {
      if (rollbackPatch && optimisticPatch && deviceId) {
        await recoverOptimisticControlPatch({
          deviceId,
          sessionId,
          optimisticPatch,
          rollbackPatch,
          recover,
          maker,
          store: remoteSessionStore,
          isCurrent: () => !writeGuard || writeGuard.isLatest(),
        });
      }
      if (
        opts?.protectModelSelection
        && optimisticPatch
        && deviceId
      ) {
        const latest = writeGuard?.isLatest() === true;
        const hadMaskedPush = latest
          && sessionPendingWrites.consumeMaskedPush(sessionId, Object.keys(optimisticPatch));
        if (!latest || recover !== 'refetch' || hadMaskedPush) {
          needsPostSettleReseed = true;
        }
      }
      setError(formatRemoteError(err));
      return false;
    } finally {
      if (releaseModelWrite?.()) {
        needsPostSettleReseed = true;
      }
      if (writeGuard && deviceId) {
        writeGuard.markSettled();
        remoteSessionStore.noteLocalSessionMutation(deviceId);
      }
      setControlBusy(false);
      if (needsPostSettleReseed && deviceId) {
        requestPostSettleModelSync(deviceId, sessionId, optimisticPatch ? Object.keys(optimisticPatch) : undefined);
      }
    }
  };

  const writeSessionAgentSwitchIntent = async (
    nextIntent: NonNullable<RemoteSession['agentSwitchIntent']>,
    options?: { preserveModelGroupBinding?: boolean },
  ): Promise<boolean> => {
    if (!deviceId || isSharedTaskPeer(deviceId)) return false;
    if (!canUseRemoteSessionControls) return false;
    const seq = ++agentSwitchWriteSeqRef.current;
    const existingSession = remoteSessionStore.getSessions().find((item) => item.id === sessionId);
    const previousIntent = normalizeSessionAgentSwitchIntent(existingSession?.agentSwitchIntent);
    const previousPluginEngineIntent = existingSession?.pluginEngineSwitchIntent ?? null;
    const previousModelGroupBinding = existingSession?.modelGroupBinding ?? null;
    const clearModelGroup = options?.preserveModelGroupBinding !== true && previousModelGroupBinding !== null;
    const fallbackPatch: Partial<RemoteSession> = {
      agentSwitchIntent: previousIntent,
      pluginEngineSwitchIntent: previousPluginEngineIntent,
      ...(clearModelGroup ? { modelGroupBinding: previousModelGroupBinding } : {}),
    };
    setControlBusy(true);
    if (!outboxConnectionDispatchBlocked) setError(null);
    const writeGuard = sessionMetaWriteGuard.begin(sessionId, SESSION_MODEL_SELECTION_FIELDS);
    const isCurrentWrite = () => agentSwitchWriteSeqRef.current === seq && writeGuard.isLatest();
    remoteSessionStore.noteLocalSessionMutation(deviceId);
    const releasePending = sessionPendingWrites.track(sessionId, SESSION_MODEL_SELECTION_FIELDS);
    let needsPostSettleReseed = false;
    remoteSessionStore.applySessionPatch(deviceId, sessionId, {
      agentSwitchIntent: nextIntent,
      pluginEngineSwitchIntent: null,
      ...(clearModelGroup ? { modelGroupBinding: null } : {}),
    });
    try {
      const result = await sessionMetaWriteQueue.enqueue(sessionId, SESSION_CONTROL_WRITES, () => maker.switchSessionAgent(
        sessionId,
        nextIntent.targetAgentKind,
        nextIntent.model,
        nextIntent.providerId,
        nextIntent.effort,
        nextIntent.fastMode,
        nextIntent.agentDeviceId !== undefined
          ? { agentDeviceId: nextIntent.agentDeviceId }
          : undefined,
      ));
      if (!isCurrentWrite()) return true;
      if (isAgentSwitchSuperseded(result)) {
        await reconcileFailedAgentSwitch({
          deviceId,
          sessionId,
          fallbackPatch,
          maker,
          store: remoteSessionStore,
          isCurrent: isCurrentWrite,
        });
        showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
        return false;
      }
      if (result.deferred !== true) {
        const reconciled = await reconcileImmediateAgentSwitch({
          deviceId,
          sessionId,
          target: nextIntent,
          preserveModelGroupBinding: options?.preserveModelGroupBinding,
          deferReseed: true,
          maker,
          store: remoteSessionStore,
          isCurrent: isCurrentWrite,
        });
        if (reconciled.needsReseed) needsPostSettleReseed = true;
      }
      return true;
    } catch (err) {
      if (isCurrentWrite()) {
        await reconcileFailedAgentSwitch({
          deviceId,
          sessionId,
          fallbackPatch,
          maker,
          store: remoteSessionStore,
          isCurrent: isCurrentWrite,
        });
        if (isCurrentWrite()) {
          setError(formatRemoteError(err));
        }
      }
      return false;
    } finally {
      if (
        writeGuard.isLatest()
        && sessionPendingWrites.consumeMaskedPush(sessionId, SESSION_MODEL_SELECTION_FIELDS)
      ) {
        needsPostSettleReseed = true;
      }
      writeGuard.markSettled();
      remoteSessionStore.noteLocalSessionMutation(deviceId);
      if (releasePending()) {
        needsPostSettleReseed = true;
      }
      if (needsPostSettleReseed) {
        requestPostSettleModelSync(deviceId, sessionId);
      }
      setControlBusy(false);
    }
  };

  const prePlanPermissionModeRef = useRef<string | null>(null);
  const planModeCapability = runtimeOptions?.planModeSupported === true;
  const legacyPlanSupported = runtimeOptions?.permissionOptions.some((option) => option.id === 'plan') ?? false;
  const planModeSupported = planModeCapability || (!pluginEngineTask && legacyPlanSupported);
  const legacyPlanModeOn = currentSession?.permissionMode === 'plan';
  const planModeOn = planModeCapability ? currentSession?.planModeEnabled === true : legacyPlanModeOn;
  const stableRunControlAction = useStableReturningCallback(runControlAction, RETURN_FALSE_ASYNC);
  const stableWriteSessionAgentSwitchIntent = useStableReturningCallback(writeSessionAgentSwitchIntent, RETURN_FALSE_ASYNC);

  const togglePlanMode = (next: boolean) => {
    if (!canUseRemoteSessionControls || !currentSession) return;
    if (planModeCapability) {
      void runControlAction(
        () => maker.setPlanMode(sessionId, next),
        { planModeEnabled: next },
        { protectModelSelection: true },
      );
      return;
    }
    if (next) {
      prePlanPermissionModeRef.current = currentSession.permissionMode ?? null;
      void runControlAction(
        () => maker.setPermissionMode(sessionId, 'plan'),
        { permissionMode: 'plan' },
        { protectModelSelection: true },
      );
      return;
    }
    const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
    const remembered = prePlanPermissionModeRef.current;
    const restored = remembered && remembered !== 'plan' ? remembered : fallback;
    void runControlAction(
      () => maker.setPermissionMode(sessionId, restored),
      { permissionMode: restored },
      { protectModelSelection: true },
    );
  };
  const displayPermissionMode = legacyPlanModeOn
    ? prePlanPermissionModeRef.current && prePlanPermissionModeRef.current !== 'plan'
      ? prePlanPermissionModeRef.current
      : (runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask')
    : (currentSession?.permissionMode ?? 'ask');
  const displayPermissionLabel =
    runtimeOptions?.permissionOptions.find((option) => option.id === displayPermissionMode)?.label
      ?? displayPermissionMode;
  const selectSessionPermissionMode = (mode: string) => {
    void (async () => {
      if (!currentSession || currentSession.localAppToolPolicy) return;
      await runControlAction(
        () => maker.setPermissionMode(sessionId, mode),
        { permissionMode: mode },
        { protectModelSelection: true },
      );
    })();
  };

  const uploadingMediaAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pending of pendingUploads) {
      if (pending.sourceId) ids.add(pending.sourceId);
    }
    return ids;
  }, [pendingUploads]);
  const addMediaAssetAttachments = useCallback((assets: readonly ContextSheetMediaAsset[], dismiss?: (afterClose: () => void) => void) => {
    if (mediaTapAcceptedRef.current) return;
    const fresh = assets.filter((asset) => !mediaAssetAttachments[asset.id] && !uploadingMediaAssetIds.has(asset.id));
    if (fresh.length === 0) return;
    if (attachments.length + getPendingUploadCount() + fresh.length > MOBILE_MAX_ATTACHMENTS) {
      setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS }));
      return;
    }
    mediaTapAcceptedRef.current = true;
    setAttachmentError(null);
    enqueueUploads(contextSheetMediaUploadCandidates(fresh), { token: auth.getAccessToken() });
    const restoreEditing = () => {
      composerInputRef.current?.blur();
      requestAnimationFrame(() => composerInputRef.current?.focus());
    };
    if (dismiss) dismiss(restoreEditing);
    else {
      setContextSheetOpen(false);
      restoreEditing();
    }
  }, [auth, enqueueUploads, attachments.length, getPendingUploadCount, mediaAssetAttachments, uploadingMediaAssetIds, t]);
  const toggleMediaAssetAttachment = useCallback(
    (asset: ContextSheetMediaAsset, dismiss?: (afterClose: () => void) => void) => addMediaAssetAttachments([asset], dismiss),
    [addMediaAssetAttachments],
  );
  const mediaSelection = useContextSheetMediaSelection({
    open: contextSheetOpen,
    getRemainingSlots: () => MOBILE_MAX_ATTACHMENTS - attachments.length - getPendingUploadCount(),
    onLimitReached: () => setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS })),
    onChanged: () => setAttachmentError(null),
  });
  const selectedMediaAssetIds = useMemo(() => {
    const attachmentIds = new Set(attachments.map((item) => item.id));
    return new Set(
      Object.entries(mediaAssetAttachments)
        .filter(([, attachmentId]) => attachmentIds.has(attachmentId))
        .map(([assetId]) => assetId),
    );
  }, [attachments, mediaAssetAttachments]);
  const composerGalleryImages = useMemo<MobileMessageGalleryImage[]>(() => {
    const images: MobileMessageGalleryImage[] = [];
    for (const attachment of attachments) {
      const preview = attachment.category === 'image' ? attachmentPreviews[attachment.id] : undefined;
      if (!preview) continue;
      const src = composerAnnotations.trayImageSourceUri(attachment.id, preview);
      const payload = buildMediaPayload({
        kind: 'image',
        previewable: true,
        title: attachment.name,
        url: src,
      }, attachment.name);
      if (payload.kind === 'media') {
        images.push({ key: attachment.id, payload, title: attachment.name, url: src });
      }
    }
    return images;
  }, [attachments, attachmentPreviews, composerAnnotations.trayImageSourceUri]);
  useEffect(() => {
    if (contextSheetOpen) mediaTapAcceptedRef.current = false;
  }, [contextSheetOpen]);
  useRecentPhotosPrefetch();

  const goalStatus = useSessionGoalStatus(sessionId);
  useFocusEffect(useCallback(() => {
    if (creationBlocksReads || !appStateActive || !remoteHistoryAvailable || !deviceId || !sessionId || isSharedTaskPeer(deviceId)) return;
    let cancelled = false;
    void (async () => {
      try {
        const status = await maker.goal.getStatus(sessionId);
        if (!cancelled) remoteSessionStore.setGoalStatus(sessionId, status ?? null);
      } catch (err) {
        if (!cancelled && contextSheetOpen && contextSheetView === 'goal') {
          setGoalError(humanizeRemoteError(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appStateActive, connectionEpoch, contextSheetOpen, contextSheetView, creationBlocksReads, deviceId, maker, remoteHistoryAvailable, sessionId]));
  const runGoalAction = async (
    action: () => Promise<void>,
    optimistic?: MobileGoalStatusPayload | null,
  ) => {
    if (goalBusy) return;
    setGoalBusy(true);
    setGoalError(null);
    const previous = goalStatus;
    if (optimistic !== undefined) remoteSessionStore.setGoalStatus(sessionId, optimistic);
    try {
      await action();
      const status = await maker.goal.getStatus(sessionId).catch(() => null);
      remoteSessionStore.setGoalStatus(sessionId, status ?? null);
    } catch (err) {
      setGoalError(humanizeRemoteError(err));
      if (optimistic !== undefined) {
        const status = await maker.goal.getStatus(sessionId).catch(() => undefined);
        if (status !== undefined) {
          remoteSessionStore.setGoalStatus(sessionId, status ?? null);
        } else if (previous !== undefined) {
          remoteSessionStore.setGoalStatus(sessionId, previous);
        }
      }
    } finally {
      setGoalBusy(false);
    }
  };
  const handleSetGoal = useStableCallback((input: { objective: string; limits?: MobileGoalLimitsInput }) => {
    void (async () => {
      if (goalBusy) return;
      setGoalBusy(true);
      setGoalError(null);
      try {
        if (goalStatus === undefined) {
          const current = await maker.goal.getStatus(sessionId);
          remoteSessionStore.setGoalStatus(sessionId, current ?? null);
          if (current) {
            setGoalError(t('session.screen.goalAlreadyActive'));
            return;
          }
        }
        await maker.goal.set({ sessionId, ...input });
        const status = await maker.goal.getStatus(sessionId).catch(() => null);
        remoteSessionStore.setGoalStatus(sessionId, status ?? null);
        setComposerDraft('');
        setContextSheetOpen(false);
        setContextSheetView('main');
        requestMessageListFollowLatest({ mode: 'send' });
        setGoalRestore(null);
        router.setParams({
          goalObjective: undefined,
          goalLimits: undefined,
          goalError: undefined,
        });
      } catch (err) {
        setGoalError(humanizeRemoteError(err));
      } finally {
        setGoalBusy(false);
      }
    })();
  });
  const handlePauseGoal = useStableCallback(() => {
    void runGoalAction(
      () => maker.goal.pause(sessionId),
      goalStatus ? { ...goalStatus, status: 'paused' } : undefined,
    );
  });
  const handleResumeGoal = useStableCallback(() => {
    void runGoalAction(
      () => maker.goal.resume(sessionId),
      goalStatus ? { ...goalStatus, status: 'active' } : undefined,
    );
  });
  const handleClearGoal = useStableCallback(() => {
    void runGoalAction(() => maker.goal.clear(sessionId), null);
  });

  const showRemoteModelWindowUnsupported = useCallback((
    targetContextWindow: number | undefined,
    fallbackDescription?: string,
  ): void => {
    const contextTokens = currentSession?.contextTokens;
    const description =
      typeof contextTokens === 'number' &&
      Number.isFinite(contextTokens) &&
      contextTokens > 0 &&
      typeof targetContextWindow === 'number' &&
      Number.isFinite(targetContextWindow) &&
      targetContextWindow > 0
        ? t('models.contextWindowSwitch.remoteDescription', {
            used: formatModelWindowTokens(contextTokens),
            total: formatModelWindowTokens(targetContextWindow),
            pct: Math.round((contextTokens / targetContextWindow) * 100),
          })
        : fallbackDescription;
    Alert.alert(t('models.contextWindowSwitch.remoteTitle'), description, [
      { text: t('models.contextWindowSwitch.cancel'), style: 'cancel' },
    ]);
  }, [currentSession?.contextTokens, t]);

  const canStageModelWindowSelection = useCallback((
    targetAgentKind: MobileSessionAgentKind,
    targetContextWindow: number | undefined,
    hostGuardSupported: boolean,
    relocates: boolean,
  ): boolean => {
    if (relocates || targetAgentKind !== sessionAgentKind) return true;
    const contextTokens = currentSession?.contextTokens;
    const currentContextWindow = currentSession?.contextWindow;
    const pressuredShrink = targetAgentKind !== 'codex' &&
      typeof contextTokens === 'number' && Number.isFinite(contextTokens) &&
      typeof targetContextWindow === 'number' && Number.isFinite(targetContextWindow) &&
      targetContextWindow > 0 && contextTokens / targetContextWindow >= 0.9 &&
      !(typeof currentContextWindow === 'number' && Number.isFinite(currentContextWindow) &&
        currentContextWindow > 0 && targetContextWindow >= currentContextWindow);
    if (pressuredShrink && hostSupportsRemoteModelWindowRebuild) {
      showTransientNotice(t('models.contextWindowSwitch.condensedToast'));
      return true;
    }
    if (pressuredShrink || shouldBlockLegacyRemoteModelWindowSwitch({
      hostGuardSupported, agentKind: targetAgentKind, contextTokens,
      currentContextWindow, targetContextWindow,
    })) {
      showRemoteModelWindowUnsupported(targetContextWindow);
      return false;
    }
    return true;
  }, [sessionAgentKind, currentSession?.contextTokens, currentSession?.contextWindow,
    hostSupportsRemoteModelWindowRebuild, showRemoteModelWindowUnsupported, showTransientNotice, t]);

  const setComposerModel = async (args: {
    model: string;
    providerId?: string;
    targetContextWindow?: number;
    selection?: { effort: string | null; fastMode: boolean | 'ultrafast' };
    hostGuardSupported?: boolean;
  }): Promise<boolean> => {
    if (!canConfigureSessionModel) return false;
    const hostGuardSupported = args.hostGuardSupported ?? (modelSheetCapabilities?.supportsModelWindowSwitchGuard === true);
    if (!canStageModelWindowSelection(sessionAgentKind, args.targetContextWindow,
      hostGuardSupported, false)) return false;
    try {
      const result = await maker.setModel(sessionId, args.model, args.providerId, args.selection);
      if (isModelSetSuperseded(result)) {
        showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
      }
      return !isModelSetSuperseded(result);
    } catch (err) {
      const reason = formatRemoteError(err);
      const isRemoteModelWindowUnsupported =
        reason.includes('remote model-window rebuild is unsupported') ||
        reason.includes('remote model-window confirmation is unsupported');
      if (
        !isPreconditionFailedRemoteError(err) ||
        !isRemoteModelWindowUnsupported
      ) {
        throw err;
      }
      showRemoteModelWindowUnsupported(args.targetContextWindow, reason);
      return false;
    }
  };

  const selectComposerModelRow = (row: ProviderModelRow) => {
    setModelSheetOpen(false);
    if (!canUseRemoteSessionControls || !currentSession || !modelSheetSelection) return;
    const next = resolveRowSelection({
      row,
      agentKind: modelSheetAgentKind,
      currentModelId: modelSheetSelection.model,
      currentProviderId: modelSheetSelection.providerId,
      currentEffort: modelSheetSelection.effort,
      hasFastModeCap: modelSheetCapabilities?.hasFastMode === true,
      memory: sessionModelMemory,
    });
    const atomicSelection = modelSheetCapabilities?.supportsModelWindowSwitchGuard === true
      ? { effort: next.effort || null, fastMode: next.fastMode }
      : undefined;
    modelPickSeqRef.current += 1;
    safetySwitchInFlightCountRef.current += 1;
    void (async () => {
      try {
        const location = resolveAgentLocationPick({
          movable: agentLocationMovable,
          session: currentSession,
          catalogDeviceId: null,
        });
        if (!location) return;
        if (modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent || modelSheetAgentKind !== sessionAgentKind || location.agentDeviceId !== undefined) {
          if (!canStageModelWindowSelection(modelSheetAgentKind, row.model.contextWindow,
            modelSheetCapabilities?.supportsModelWindowSwitchGuard === true,
            location.agentDeviceId !== undefined)) return;
          const staged = await writeSessionAgentSwitchIntent({
            targetAgentKind: modelSheetAgentKind,
            model: next.model,
            providerId: next.providerId,
            ...(next.effort ? { effort: next.effort } : {}),
            fastMode: next.fastMode,
            ...location,
          });
          if (staged) noteSafetyRefusalModelSwitched(next.model);
          return;
        }
        const applied = await runControlAction(async () => {
          const applied = await setComposerModel({
            model: next.model,
            providerId: next.providerId,
            targetContextWindow: row.model.contextWindow,
            selection: atomicSelection,
          });
          if (!applied) return false;
          if (!atomicSelection && next.effort && next.effort !== modelSheetSelection.effort) {
            await maker.setEffort(sessionId, next.effort);
          }
          if (!atomicSelection && next.fastMode !== modelSheetSelection.fastMode) {
            await maker.setFastMode(sessionId, next.fastMode);
          }
        }, {
          model: next.model,
          providerId: next.providerId,
          ...(next.effort ? { effort: next.effort } : {}),
          fastMode: next.fastMode,
          ...(agentSwitchIntent ? { agentSwitchIntent: null } : {}),
          ...(pluginEngineSwitchIntent ? { pluginEngineSwitchIntent: null } : {}),
          ...(currentSession.modelGroupBinding ? { modelGroupBinding: null } : {}),
        }, { recover: 'refetch', protectModelSelection: true });
        if (applied) noteSafetyRefusalModelSwitched(next.model);
      } finally {
        safetySwitchInFlightCountRef.current = Math.max(0, safetySwitchInFlightCountRef.current - 1);
        setSafetySwitchSettledSeq((n) => n + 1);
      }
    })();
  };
  const selectUnifiedComposerModel = async (
    config: MobileModelConfiguration,
    source?: {
      deviceId: string | null;
      preserveModelGroupBinding?: boolean;
      readSwitchOfferProviders?: () => readonly ProviderView[];
      isSwitchOfferCurrent?: () => boolean;
    },
    readCapabilities?: ModelSelectionCapabilities,
  ): Promise<boolean> => {
    if (!canUseRemoteSessionControls || !currentSession) return false;
    const preserveModelGroupBinding = source?.preserveModelGroupBinding === true;
    if (!preserveModelGroupBinding) modelPickSeqRef.current += 1;
    const pick = modelPickSeqRef.current;
    safetySwitchInFlightCountRef.current += 1;
    try {
      const catalogDeviceId = source?.deviceId ?? null;
      const catalogProviders = catalogDeviceId
        ? (remoteAgentCatalogs.find((item) => item.deviceId === catalogDeviceId)?.providers ?? [])
          : composerDeviceProviders.providers;
      const fallbackProviders = lastKnownCatalogProvidersRef.current.byCatalogKey.get(catalogDeviceId ?? '') ?? [];
      const resolveSwitchOfferCapability = () => source?.readSwitchOfferProviders
        ? resolveAgentCapability(source.readSwitchOfferProviders(), config.providerId, config.modelId, config.agent)
        : null;
      const knownCapability = resolveAgentCapability(catalogProviders, config.providerId, config.modelId, config.agent)
        ?? (fallbackProviders.length > 0
          ? resolveAgentCapability(fallbackProviders, config.providerId, config.modelId, config.agent)
          : null);
      const switchOfferIsCurrent = () => source?.isSwitchOfferCurrent ? source.isSwitchOfferCurrent() : true;
      const requiresSwitchOfferCatalog = catalogDeviceId !== null && !!source?.readSwitchOfferProviders;
      const initialSwitchOfferCapability = resolveSwitchOfferCapability();
      if (!switchOfferIsCurrent()) return false;
      if (requiresSwitchOfferCatalog ? !initialSwitchOfferCapability : !knownCapability && !initialSwitchOfferCapability) return false;
      const targetCapabilities = readCapabilities
        ? await readCapabilities(config.agent, catalogDeviceId)
        : normalizeMobileAgentCapabilities(await loadComposerAgentCapabilities(config.agent, catalogDeviceId));
      if (!targetCapabilities || deviceIdRef.current !== deviceId || !switchOfferIsCurrent()
        || modelPickSeqRef.current !== pick) return false;
      const capability = requiresSwitchOfferCatalog
        ? resolveSwitchOfferCapability()
        : (knownCapability ?? resolveSwitchOfferCapability());
      if (!capability) return false;
      if (config.fast && (!capability.supportsFastMode || !targetCapabilities.hasFastMode)) return false;
      const location = resolveAgentLocationPick({
        movable: agentLocationMovable,
        session: currentSession,
        catalogDeviceId,
      });
      if (!location) return false;
      const relocates = location.agentDeviceId !== undefined;
      if (pluginEngineTask) {
        if (!sessionAgentSwitchSupported) return false;
        const applied = await writeSessionAgentSwitchIntent({
          targetAgentKind: config.agent,
          model: config.modelId,
          providerId: config.providerId,
          ...(config.effort ? { effort: config.effort } : {}),
          fastMode: config.fast,
          ...location,
        }, ...(preserveModelGroupBinding ? [{ preserveModelGroupBinding: true }] : []));
        if (applied) {
          setModelSheetAgentKind(config.agent);
          noteSafetyRefusalModelSwitched(config.modelId);
        }
        return applied;
      }
      if (config.agent !== sessionAgentKind) {
        if (!sessionAgentSwitchSupported) return false;
        const applied = await writeSessionAgentSwitchIntent({targetAgentKind:config.agent,model:config.modelId,
          providerId:config.providerId,effort:config.effort,fastMode:config.fast,...location},
          ...(preserveModelGroupBinding ? [{ preserveModelGroupBinding: true }] : []));
        if (applied) {
          setModelSheetAgentKind(config.agent);
          noteSafetyRefusalModelSwitched(config.modelId);
        }
        return applied;
      }
      if (relocates || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent) {
        if (!canStageModelWindowSelection(config.agent, capability.contextWindow,
          targetCapabilities.supportsModelWindowSwitchGuard === true, relocates)) return false;
        const applied = await writeSessionAgentSwitchIntent({
          targetAgentKind: config.agent,
          model: config.modelId,
          providerId: config.providerId,
          ...(config.effort ? { effort: config.effort } : {}),
          fastMode: config.fast,
          ...location,
        }, ...(preserveModelGroupBinding ? [{ preserveModelGroupBinding: true }] : []));
        if (applied) {
          setModelSheetAgentKind(config.agent);
          noteSafetyRefusalModelSwitched(config.modelId);
        }
        return applied;
      }
      const hostGuardSupported = targetCapabilities.supportsModelWindowSwitchGuard === true;
      const selection = hostGuardSupported
        ? { effort:config.effort || null,fastMode:config.fast } : undefined;
      const applied = await runControlAction(async () => {
        const applied = await setComposerModel({model:config.modelId,providerId:config.providerId,
          targetContextWindow:capability.contextWindow,selection,hostGuardSupported});
        if (!applied) return false;
        if (!selection && config.effort && config.effort !== currentSession.effort) await maker.setEffort(sessionId,config.effort);
        if (!selection && config.fast !== (currentSession.fastMode ?? false)) await maker.setFastMode(sessionId,config.fast);
        return true;
      }, {model:config.modelId,providerId:config.providerId,effort:config.effort,fastMode:config.fast,
        ...(agentSwitchIntent ? {agentSwitchIntent:null} : {}),
        ...(pluginEngineSwitchIntent ? {pluginEngineSwitchIntent:null} : {}),
        ...(!preserveModelGroupBinding && currentSession.modelGroupBinding ? { modelGroupBinding: null } : {})}, { recover: 'refetch', protectModelSelection: true });
      if (applied) {
        setModelSheetAgentKind(config.agent);
        noteSafetyRefusalModelSwitched(config.modelId);
      }
      return applied;
    } finally {
      safetySwitchInFlightCountRef.current = Math.max(0, safetySwitchInFlightCountRef.current - 1);
      setSafetySwitchSettledSeq((n) => n + 1);
    }
  };

  const selectComposerPluginEngine = async (
    selection: MobilePluginEngineSelection,
    options?: { preserveModelGroupBinding?: boolean },
  ): Promise<boolean> => {
    if (!canUseRemoteSessionControls || !currentSession || !deviceId) return false;
    if (options?.preserveModelGroupBinding !== true) modelPickSeqRef.current += 1;
    const boundByok = isBoundByokRoute(selection.providerId);
    if (boundByok && (selection.deviceId || !isBoundByokSelectionAvailable(
      findPluginEngine(boundByokEngines, selection.providerId), selection.modelId, selection.effort,
    ))) {
      setError(t('session.common.boundByokReselect'));
      return false;
    }
    safetySwitchInFlightCountRef.current += 1;
    try {
      const preserveModelGroupBinding = options?.preserveModelGroupBinding === true;
      const targetDeviceId = selection.deviceId ?? null;
      const currentDeviceId = currentPluginEngineIsRemote ? (currentSession.agentDeviceId ?? null) : null;
      const sameRunningEngine = pluginEngineTask && isSamePluginEngineChoice(
        { providerId: selection.providerId, deviceId: targetDeviceId },
        { providerId: currentSession.providerId ?? '', deviceId: currentDeviceId },
      );
      if (sameRunningEngine) {
        const effort = selection.effort ?? null;
        const fastMode = selection.modelId === currentSession.model ? currentSession.fastMode ?? false : false;
        const applied = await runControlAction(async (modelWrite) => {
          if (currentSession.agentSwitchIntent || currentSession.pluginEngineSwitchIntent) {
            const switchResult = await maker.switchSessionAgent(
              sessionId, 'acp', selection.modelId, selection.providerId, effort ?? '', fastMode,
              targetDeviceId !== null || currentPluginEngineIsRemote ? { agentDeviceId: targetDeviceId } : undefined,
            );
            if (isAgentSwitchSuperseded(switchResult)) {
              showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
              return false;
            }
          }
          const effortFence = sessionMetaWriteGuard.captureSnapshot(sessionId, ['effort', 'modelEffortSnapshot']);
          const setResult = await maker.setModel(sessionId, selection.modelId, undefined, { effort, fastMode });
          if (isModelSetSuperseded(setResult)) {
            showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
            return false;
          }
          if (typeof setResult?.effectiveEffort === 'string' && modelWrite.isLatest() && !effortFence.staleFields().length) {
            remoteSessionStore.applySessionPatch(deviceId, sessionId, { effort: setResult.effectiveEffort });
          }
          return true;
        }, {
          model: selection.modelId,
          ...(boundByok || effort ? { effort: effort ?? '' } : {}),
          agentSwitchIntent: null,
          pluginEngineSwitchIntent: null,
          ...(!preserveModelGroupBinding && currentSession.modelGroupBinding ? { modelGroupBinding: null } : {}),
        }, { recover: 'refetch', protectModelSelection: true });
        if (applied) noteSafetyRefusalModelSwitched(selection.modelId);
        return applied;
      }
      if (!pluginEngineSwitchEligible || !sessionAgentSwitchSupported) return false;
      const seq = ++agentSwitchWriteSeqRef.current;
      const clearModelGroup = !preserveModelGroupBinding && Boolean(currentSession.modelGroupBinding);
      const previous: Partial<RemoteSession> = {
        agentSwitchIntent: currentSession.agentSwitchIntent ?? null,
        pluginEngineSwitchIntent: currentSession.pluginEngineSwitchIntent ?? null,
        ...(clearModelGroup ? { modelGroupBinding: currentSession.modelGroupBinding ?? null } : {}),
      };
      const sendAgentDeviceId = targetDeviceId !== null || currentPluginEngineIsRemote || !!currentSession.agentDeviceId;
      setControlBusy(true);
      const writeGuard = sessionMetaWriteGuard.begin(sessionId, SESSION_MODEL_SELECTION_FIELDS);
      const isCurrentWrite = () => agentSwitchWriteSeqRef.current === seq && writeGuard.isLatest();
      remoteSessionStore.noteLocalSessionMutation(deviceId);
      const releasePending = sessionPendingWrites.track(sessionId, SESSION_MODEL_SELECTION_FIELDS);
      let needsPostSettleReseed = false;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, {
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: {
          providerId: selection.providerId,
          model: selection.modelId,
          agentDeviceId: targetDeviceId,
          ...(selection.effort ? { effort: selection.effort } : {}),
        },
        ...(clearModelGroup ? { modelGroupBinding: null } : {}),
      });
      try {
        const result = await sessionMetaWriteQueue.enqueue(sessionId, SESSION_CONTROL_WRITES, () => maker.switchSessionAgent(
          sessionId, 'acp', selection.modelId, selection.providerId, selection.effort ?? '', false,
          sendAgentDeviceId ? { agentDeviceId: targetDeviceId } : undefined));
        if (!isCurrentWrite()) return true;
        if (isAgentSwitchSuperseded(result)) {
          await reconcileFailedAgentSwitch({
            deviceId,
            sessionId,
            fallbackPatch: previous,
            maker,
            store: remoteSessionStore,
            isCurrent: isCurrentWrite,
          });
          showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
          return false;
        }
        if (result && result.deferred !== true) {
          const reconciled = await reconcileImmediateAgentSwitch({
            deviceId,
            sessionId,
            target: {
              targetAgentKind: 'acp',
              model: selection.modelId,
              providerId: selection.providerId,
              ...(selection.effort ? { effort: selection.effort } : {}),
              fastMode: false,
              ...(sendAgentDeviceId ? { agentDeviceId: targetDeviceId } : {}),
            },
            preserveModelGroupBinding,
            deferReseed: true,
            maker,
            store: remoteSessionStore,
            isCurrent: isCurrentWrite,
          });
          if (reconciled.needsReseed) needsPostSettleReseed = true;
        }
        noteSafetyRefusalModelSwitched(selection.modelId);
        return true;
      } catch (err) {
        if (isCurrentWrite()) {
          await reconcileFailedAgentSwitch({
            deviceId,
            sessionId,
            fallbackPatch: previous,
            maker,
            store: remoteSessionStore,
            isCurrent: isCurrentWrite,
          });
          if (isCurrentWrite()) {
            const failure = formatRemoteError(err);
            setError(boundByok && parseAgentErrorCode(failure)?.code === 'MODEL_SELECTION_UNAVAILABLE'
              ? t('session.common.boundByokReselect') : failure);
          }
        }
        return false;
      } finally {
        if (
          writeGuard.isLatest()
          && sessionPendingWrites.consumeMaskedPush(sessionId, SESSION_MODEL_SELECTION_FIELDS)
        ) {
          needsPostSettleReseed = true;
        }
        writeGuard.markSettled();
        remoteSessionStore.noteLocalSessionMutation(deviceId);
        if (releasePending()) {
          needsPostSettleReseed = true;
        }
        if (needsPostSettleReseed) {
          requestPostSettleModelSync(deviceId, sessionId);
        }
        setControlBusy(false);
      }
    } finally {
      safetySwitchInFlightCountRef.current = Math.max(0, safetySwitchInFlightCountRef.current - 1);
      setSafetySwitchSettledSeq((n) => n + 1);
    }
  };
  const refreshSessionPluginEngines = useStableCallback(() => {
    pluginEngines.refresh();
  });
  const stableSelectComposerPluginEngine = useStableReturningCallback(
    selectComposerPluginEngine,
    RETURN_FALSE_ASYNC,
  );
  const hasAgentSwitchIntent = agentSwitchIntent !== null;
  const pluginSwitchProviderId = pluginEngineSwitchIntent?.providerId ?? null;
  const pluginSwitchModel = pluginEngineSwitchIntent?.model ?? '';
  const pluginSwitchEffort = pluginEngineSwitchIntent?.effort;
  const composerPluginEngineOptions = useMemo(() => {
    if (!pluginEngineSwitchEligible && !pluginEngineTask) return undefined;
    if (!hasCurrentSession || allSessionPluginEngines.length === 0) return undefined;
    const active: MobilePluginEngineSelection | null = pluginSwitchProviderId
      ? {
          providerId: pluginSwitchProviderId,
          modelId: pluginSwitchModel,
          ...(isPluginEngineEffort(pluginSwitchEffort) ? { effort: pluginSwitchEffort } : {}),
          ...(pluginEngineTargetIsRemote && pluginEngineTargetId ? { deviceId: pluginEngineTargetId } : {}),
        }
      : pluginEngineTask && !hasAgentSwitchIntent && currentProviderId
        ? {
            providerId: currentProviderId,
            modelId: currentSessionModel || PLUGIN_ENGINE_DEFAULT_MODEL,
            ...(isPluginEngineEffort(currentSessionEffort) ? { effort: currentSessionEffort } : {}),
            ...(currentPluginEngineIsRemote && currentSessionAgentDeviceId ? { deviceId: currentSessionAgentDeviceId } : {}),
          }
        : null;
    return {
      engines: allSessionPluginEngines,
      active,
      onSelect: stableSelectComposerPluginEngine,
      onOpen: refreshSessionPluginEngines,
    };
  }, [
    allSessionPluginEngines,
    currentPluginEngineIsRemote,
    currentProviderId,
    currentSessionAgentDeviceId,
    currentSessionEffort,
    currentSessionModel,
    hasAgentSwitchIntent,
    hasCurrentSession,
    pluginEngineSwitchEligible,
    pluginEngineTargetId,
    pluginEngineTargetIsRemote,
    pluginEngineTask,
    pluginSwitchEffort,
    pluginSwitchModel,
    pluginSwitchProviderId,
    refreshSessionPluginEngines,
    stableSelectComposerPluginEngine,
  ]);

  const sessionModelGroupsEligible = !!currentSession && !!deviceId && !isSharedTaskPeer(deviceId)
    && (!pluginEngineTask || sessionAgentSwitchSupported)
    && currentSession.source !== 'review';
  const activeSessionModelGroupBinding = sessionModelGroupsEligible
    ? (currentSession?.modelGroupBinding ?? null)
    : null;
  const { payload: sessionHostModelGroupsPayload, unsupported: sessionHostModelGroupsUnsupported } =
    useHostModelGroupsState(deviceId, maker, (sessionModelGroupsEligible && (modelSheetOpen || !!activeSessionModelGroupBinding)) || forkModelPickerOpen || pendingCreationModelPickerOpen, connectionEpoch);
  const sessionHostModelGroups = sessionHostModelGroupsPayload?.groups ?? null;
  const rememberComposerChoice = useCallback(async (
    applied: boolean | Promise<boolean>,
    source: ModelSource | null,
    choice: ModelChoice,
  ): Promise<boolean> => {
    if (!(await applied)) return false;
    const binding = activeSessionModelGroupBinding;
    const customRouteControlsTask = binding !== null && !binding.isSourceRoute && !composerPreparationIntent;
    if (!source || customRouteControlsTask) return true;
    rememberModelChoice(
      source,
      binding && sessionHostModelGroupsPayload?.expandedRoutes.find((route) => route.id === binding.selection.id),
      (agentDeviceId) => (agentDeviceId ? remoteAgentModelMemoryFor(agentDeviceId) : sessionModelMemory),
      choice,
    );
    return true;
  }, [activeSessionModelGroupBinding, composerPreparationIntent, sessionHostModelGroupsPayload?.expandedRoutes, sessionModelMemory]);
  const refreshSessionGroupBinding = useCallback(async (
    deviceAtStart: string,
    matches?: (binding: RemoteSession['modelGroupBinding']) => boolean,
  ): Promise<boolean> => {
    if (deviceIdRef.current !== deviceAtStart) return false;
    sessionMetaWriteGuard.advanceSnapshotFences(sessionId, ['modelGroupBinding']);
    remoteSessionStore.noteLocalSessionMutation(deviceAtStart);
    if (typeof maker.getModelGroupSessionBinding !== 'function') return false;
    const owner = getMobileAuthOwner();
    const readCurrent = () => remoteSessionStore.getSessionDeviceId(sessionId) === deviceAtStart
      ? remoteSessionStore.getSessions().find(row => row.id === sessionId) : undefined;
    const before = matches ? readCurrent() : undefined;
    const writes = sessionMetaWriteGuard.begin(sessionId, [], SESSION_MODEL_SELECTION_FIELDS);
    const fence = sessionMetaWriteGuard.captureSnapshot(sessionId, SESSION_MODEL_SELECTION_FIELDS);
    try {
      const raw = await maker.getModelGroupSessionBinding(sessionId);
      if (deviceIdRef.current !== deviceAtStart || !isMobileAuthOwnerCurrent(owner) || !writes.isLatest()) return false;
      const pending = sessionPendingWrites.pendingFields(sessionId);
      if (SESSION_MODEL_SELECTION_FIELDS.some(key => pending.includes(key))) return false;
      const binding = parseHostModelGroupSessionBinding(raw);
      if (!binding) return false;
      const stale = fence.staleFields();
      if (stale.length) {
        if (!matches || !matches(binding)) return false;
        const current = readCurrent();
        if (!current) return false;
        const runtimeChanged = SESSION_MODEL_SELECTION_FIELDS.some(key =>
          key !== 'modelGroupBinding' && stale.includes(key) && (!before || before[key] !== current[key]));
        if (runtimeChanged) return false;
        if (stale.includes('modelGroupBinding')) return matches(current.modelGroupBinding);
      }
      remoteSessionStore.applySessionPatch(deviceAtStart, sessionId, { modelGroupBinding: binding });
      return matches ? matches(binding) : true;
    } catch {
      return false;
    }
  }, [maker, sessionId]);
  const switchSessionByModelGroup = async (
    id: string,
    overrides?: { effort?: string; taskEffort?: true; fast?: boolean | 'ultrafast' },
  ): Promise<boolean> => {
    if (!currentSession || !canUseRemoteSessionControls) return false;
    const pick = ++modelPickSeqRef.current;
    safetySwitchInFlightCountRef.current += 1;
    try {
      const deviceAtStart = deviceId;
      const owner = getMobileAuthOwner();
      const isCurrent = () => deviceIdRef.current === deviceAtStart && isMobileAuthOwnerCurrent(owner)
        && modelPickSeqRef.current === pick;
      const modelPickerSignal = modelPickerAbortRef.current?.signal;
      const group = sessionHostModelGroups?.find((item) => item.id === id);
      const sshHostId = currentSession.remoteHostId || undefined;
      const location = sshHostId
        ? { agentDeviceId: null, sshHostId }
        : (!agentLocationMovable ? { agentDeviceId: nextAgentDeviceId ?? null } : undefined);
      const routeName = group?.name || '';
      const sourceDeviceName = (agentDeviceId: string) => resolveHostModelGroupLocationName(agentDeviceId, {
        remoteAgentCatalogs,
        remotePluginEngines: remotePluginEngines.engines,
        cachedShares: deviceAtStart ? getCachedProviderShareCatalogs(deviceAtStart) : undefined,
        devices: knownDevices,
      }, t);
      let result: Awaited<ReturnType<typeof resolveHostModelGroup>>;
      try {
        result = await resolveHostModelGroup(
          maker,
          id,
          overrides
            ? {
                effort: overrides.effort || undefined,
                ...(overrides.taskEffort ? { taskEffort: true as const } : {}),
                fastMode: overrides.fast,
              }
            : undefined,
          location,
          true,
          { throwOnError: true },
        );
      } catch (err) {
        if (isCurrent()) {
          throw new ModelSwitchFailure(t('models.modelGroups.picker.switchFailedWhy', { name: routeName, reason: humanizeRemoteError(err) }));
        }
        return false;
      }
      if (!isCurrent()) return false;
      if (!result || result.outcome !== 'routed') {
        throw new ModelSwitchFailure(
          t('models.modelGroups.picker.switchUnavailable', { name: result?.groupName || routeName }),
          hostModelGroupUnavailableText(result, routeName, t, sourceDeviceName, i18nInstance.resolvedLanguage ?? i18nInstance.language, true),
        );
      }
      const currentRoute = {
        agentKind: currentSession.agentKind,
        providerId: currentSession.providerId,
        agentDeviceId: currentPluginEngineIsRemote ? currentSession.agentDeviceId : null,
        accountId: currentSession.modelGroupBinding?.currentAccountId,
      };
      const sameAccount = !result.route.accountId || currentRoute.accountId === result.route.accountId;
      if (result.supportsDeferredSessionSelection && !(sameAccount && isSameAcpModelRoute(currentRoute, result.route))) {
        const stage = await stageHostSessionModelGroup(maker, sessionId, id, {
          effort: overrides?.effort,
          ...(overrides?.taskEffort ? { taskEffort: true as const } : {}),
          fastMode: overrides?.fast,
          location,
        });
        if (!isCurrent()) return false;
        if (!stage.staged) {
          throw new ModelSwitchFailure(stage.error !== undefined
            ? t('models.modelGroups.picker.switchFailedWhy', {
                name: result.groupName,
                reason: isHostModelGroupTaskMissing(stage.error)
                  ? t('models.modelGroups.picker.taskGone')
                  : humanizeRemoteError(stage.error),
              })
            : t('models.modelGroups.picker.switchUnavailable', { name: result.groupName }));
        } else {
          noteSafetyRefusalModelSwitched(result.route.model, {
            source: 'staged-model-group',
            selectionKey: `route:${id}`,
          });
          void refreshSessionGroupBinding(deviceAtStart);
          showTransientNotice(t('models.modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
        }
        return stage.staged;
      }
      const { route } = result;
      const applied = route.agentKind === 'acp'
        ? await selectComposerPluginEngine({
            providerId: route.providerId,
            modelId: route.model,
            ...(route.agentDeviceId ? { deviceId: route.agentDeviceId } : {}),
            ...(isPluginEngineEffort(route.effort) ? { effort: route.effort } : {}),
          }, { preserveModelGroupBinding: true })
        : await selectUnifiedComposerModel(
            {
              agent: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
              modelId: route.model,
              providerId: route.providerId,
              effort: route.effort ?? overrides?.effort ?? '',
              fast: route.fastMode ?? overrides?.fast ?? false,
            },
            { deviceId: route.agentDeviceId ?? null, preserveModelGroupBinding: true },
            modelSelectionCapabilityReader(deviceAtStart, loadComposerAgentCapabilities, modelPickerSignal),
          );
      if (!applied || !isCurrent()) return false;
      const bindOptions = overrides?.taskEffort && overrides.effort
        ? { taskEffort: true as const, taskEffortLevel: overrides.effort }
        : { taskEffort: false as const };
      try {
        await applyHostModelGroupResult(maker, sessionId, id, result, null, { ...bindOptions, requireBinding: true });
      } catch {
        return false;
      }
      if (!isCurrent()) return false;
      const confirmed = await refreshSessionGroupBinding(deviceAtStart, binding =>
        binding?.selection.id === id && !binding.selection.deviceId
        && !!binding.taskEffort === bindOptions.taskEffort
        && (!bindOptions.taskEffort || binding.taskEffortLevel === bindOptions.taskEffortLevel));
      if (!confirmed || !isCurrent()) return false;
      showTransientNotice(t('models.modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
      return true;
    } finally {
      safetySwitchInFlightCountRef.current = Math.max(0, safetySwitchInFlightCountRef.current - 1);
      setSafetySwitchSettledSeq((n) => n + 1);
    }
  };
  const detachSessionModelGroup = async (): Promise<boolean> => {
    if (!sessionId || !deviceId || !canUseRemoteSessionControls) return false;
    modelPickSeqRef.current += 1;
    const writeGuard = sessionMetaWriteGuard.begin(sessionId, ['modelGroupBinding']);
    remoteSessionStore.noteLocalSessionMutation(deviceId);
    const releasePending = sessionPendingWrites.track(sessionId, ['modelGroupBinding']);
    let needsPostSettleReseed = false;
    try {
      const res = await sessionMetaWriteQueue.enqueue(
        sessionId, SESSION_CONTROL_WRITES, () => maker.unbindModelGroupSession(sessionId),
      );
      if (res.unbound) {
        if (!writeGuard.isLatest()) return true;
        remoteSessionStore.applySessionPatch(deviceId, sessionId, { modelGroupBinding: null });
        clearStagedSafetyRefusalModelSwitch();
        showTransientNotice(t('models.modelGroups.picker.detached'));
        return true;
      }
      return false;
    } finally {
      if (writeGuard.isLatest() && sessionPendingWrites.consumeMaskedPush(sessionId, ['modelGroupBinding'])) {
        needsPostSettleReseed = true;
      }
      writeGuard.markSettled();
      remoteSessionStore.noteLocalSessionMutation(deviceId);
      if (releasePending()) {
        needsPostSettleReseed = true;
      }
      if (needsPostSettleReseed) {
        requestPostSettleModelSync(deviceId, sessionId);
      }
    }
  };
  const updatePendingRouteDeferredEffort = (next: string) => {
    if (!sessionId || !deviceId || !activeSessionModelGroupBinding?.pendingSwitch) return false;
    if (!next && (activeSessionModelGroupBinding.isSourceRoute || !activeSessionModelGroupBinding.deferredEffort)) return false;
    const deviceAtStart = deviceId;
    const { deferredEffort: _effort, taskEffort: _taskEffort, taskEffortLevel: _level, ...routeBinding } = activeSessionModelGroupBinding;
    return runControlAction(
      () => maker.setEffort(sessionId, next, { taskChoice: true }),
      {
        modelGroupBinding: {
          ...routeBinding,
          ...(next ? { deferredEffort: next, taskEffort: true, taskEffortLevel: next } : {}),
        },
      },
      { recover: 'refetch', protectModelSelection: true },
    ).then((ok) => {
      if (ok) void refreshSessionGroupBinding(deviceAtStart);
      return ok;
    });
  };
  const pendingMergedSourceInfo = useMemo(() => {
    if (
      composerPreparationIntent
      || !activeSessionModelGroupBinding?.pendingSwitch
      || !activeSessionModelGroupBinding.isSourceRoute
    ) {
      return null;
    }
    const expanded = sessionHostModelGroupsPayload?.expandedRoutes.find(
      (item) => item.id === activeSessionModelGroupBinding.selection.id,
    ) ?? null;
    type LeadingMark =
      | { kind: 'plugin'; iconDataUrl?: string | null }
      | { kind: 'provider'; provider: ProviderView; modelIcon?: string }
      | { kind: 'sparkles' };
    let leading: LeadingMark = { kind: 'sparkles' };
    let label = expanded?.name || activeSessionModelGroupBinding.routeName;
    let efforts: readonly string[] = [];
    let defaultEffort: string | null = null;
    let source: ModelSource | null = null;
    for (const candidate of expanded?.candidates ?? []) {
      if (candidate.off) continue;
      if (candidate.agentKind === 'acp') {
        const engine = findPluginEngine(allSessionPluginEngines, candidate.providerId, candidate.agentDeviceId ?? null);
        if (engine) {
          leading = { kind: 'plugin', iconDataUrl: engine.iconDataUrl ?? null };
          source = modelSourceOf(candidate);
          const model = engine.models.find((item) => item.id === candidate.model);
          label = model?.displayName || expanded?.name || composerModelLabel(candidate.model, null);
          if (model?.efforts?.length) {
            efforts = model.efforts;
            defaultEffort = model.defaultEffort ?? null;
          }
          break;
        }
      } else {
        const providersList = candidate.agentDeviceId
          ? (remoteAgentCatalogs.find((catalog) => catalog.deviceId === candidate.agentDeviceId)?.providers ?? [])
          : composerDeviceProviders.providers;
        const provider = providersList.find((item) => item.id === candidate.providerId);
        if (provider) {
          const candidateAgent = candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind;
          const catalogModel = getModel(provider, candidate.model, candidateAgent);
          leading = { kind: 'provider', provider, modelIcon: catalogModel?.icon };
          source = modelSourceOf(candidate);
          label = catalogModel?.name || expanded?.name || composerModelLabel(candidate.model, null);
          if (catalogModel?.efforts?.length) {
            efforts = catalogModel.efforts;
            defaultEffort = catalogModel.defaultEffort ?? null;
          }
          break;
        }
      }
    }
    const { displayEffort, checkedEffort } = pendingMergedRouteEffort(
      efforts, defaultEffort, activeSessionModelGroupBinding.deferredEffort,
    );
    const effortLabel = displayEffort
      ? t(`models.options.effortLevels.${displayEffort}`, { defaultValue: displayEffort })
      : '';
    return {
      label,
      leading,
      efforts,
      effort: checkedEffort,
      effortLabel,
      source,
    };
  }, [
    activeSessionModelGroupBinding,
    allSessionPluginEngines,
    composerDeviceProviders.providers,
    composerPreparationIntent,
    remoteAgentCatalogs,
    sessionHostModelGroupsPayload?.expandedRoutes,
    t,
  ]);
  const hasActiveModelGroupBinding = activeSessionModelGroupBinding !== null;
  const activeBindingSelectionId = activeSessionModelGroupBinding?.selection.id ?? null;
  const activeBindingRouteName = activeSessionModelGroupBinding?.routeName ?? '';
  const activeBindingParentName = activeSessionModelGroupBinding?.parentName;
  const activeBindingIsSourceRoute = activeSessionModelGroupBinding?.isSourceRoute;
  const activeBindingPendingSwitch = activeSessionModelGroupBinding?.pendingSwitch === true;
  const activeBindingDeferredEffort = activeSessionModelGroupBinding?.deferredEffort ?? null;
  const activeBindingDeferredFastMode = activeSessionModelGroupBinding?.deferredFastMode;
  const stableUpdatePendingRouteDeferredEffort = useStableReturningCallback(
    updatePendingRouteDeferredEffort,
    RETURN_FALSE_ASYNC,
  );
  const stableChangeManagedRoutePluginEffort = useStableReturningCallback((next: string) => {
    if (!currentSession) return false;
    const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
    if (!resolvePluginEngineEffort(currentPluginEngine, model, next)) return false;
    return runControlAction(async () => {
      const result = await maker.setModel(sessionId, model, undefined, { effort: next, fastMode: false, taskChoice: true });
      if (isModelSetSuperseded(result)) {
        showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
        return false;
      }
    }, { effort: next }, { recover: 'refetch', protectModelSelection: true });
  }, RETURN_FALSE_ASYNC);
  const stableChangeManagedRouteBuiltinEffort = useStableReturningCallback(
    (next: string) =>
      runControlAction(
        () => maker.setEffort(sessionId, next, { taskChoice: true }),
        { effort: next },
        { recover: 'refetch', protectModelSelection: true },
      ),
    RETURN_FALSE_ASYNC,
  );
  const composerDisplayEffort = composerDisplaySession?.effort ?? '';
  const composerDisplayProviderId = composerDisplaySession?.providerId ?? null;
  const composerDisplayAgentDeviceId = composerDisplaySession?.agentDeviceId ?? null;
  const composerDisplayRawAgentKind = composerDisplaySession?.agentKind;
  const activeManagedRouteQuickEffort = useMemo(() => {
    if (
      !hasActiveModelGroupBinding
      || !activeBindingSelectionId
      || activeBindingIsSourceRoute
      || !canConfigureSessionModel
      || composerPreparationIntent
    ) {
      return null;
    }
    const matchedGroup = sessionHostModelGroups?.find((item) => item.id === activeBindingSelectionId);
    const customEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
    const uniformEffort = matchedGroup?.effort && (customEfforts as readonly string[]).includes(matchedGroup.effort)
      ? matchedGroup.effort
      : null;
    const resolveSettledCandidateDefault = (running: {
      agentKind: 'cc' | 'codex' | 'pi' | 'acp';
      providerId: string | null | undefined;
      model: string | null | undefined;
      agentDeviceId: string | null | undefined;
    }): string | undefined => {
      const overrides = matchedGroup?.candidateEfforts ?? [];
      const expandedRoutes = sessionHostModelGroupsPayload?.expandedRoutes ?? [];
      const matchesCandidate = (
        entry: NonNullable<typeof matchedGroup>['candidateEfforts'] extends Array<infer T> | undefined ? T : never,
        matchDevice: boolean,
      ): boolean => {
        if (entry.mergedId && entry.mergedModel) {
          const child = expandedRoutes.find((route) => route.parent.id === entry.mergedId && (route.parent.model ?? route.id) === entry.mergedModel);
          if (child?.candidates.some((member) =>
            !member.off
            && member.agentKind === running.agentKind
            && member.providerId === running.providerId
            && member.model === running.model
            && (!matchDevice || (member.agentDeviceId ?? null) === (running.agentDeviceId ?? null))
          )) {
            return true;
          }
        }
        return entry.agentKind === running.agentKind
          && entry.providerId === running.providerId
          && entry.model === running.model
          && (!matchDevice || (entry.agentDeviceId ?? null) === (running.agentDeviceId ?? null));
      };
      const matchedOverride = (running.providerId && running.model)
        ? (overrides.find((entry) => matchesCandidate(entry, true)) ?? overrides.find((entry) => matchesCandidate(entry, false)))
        : undefined;
      const target = matchedOverride?.effort ?? matchedGroup?.routeEffort ?? uniformEffort ?? undefined;
      return target && (customEfforts as readonly string[]).includes(target) ? target : undefined;
    };
    const clampRouteDefault = (target: string | undefined, supported: readonly string[]): string | undefined => {
      if (!target || supported.length === 0) return undefined;
      if (supported.includes(target)) return target;
      return nearestSupportedEffort(target, supported)
        ?? clampEffortToSupported(target, supported)
        ?? undefined;
    };
    if (activeBindingPendingSwitch) {
      const deferredEffort = activeBindingDeferredEffort
        && (customEfforts as readonly string[]).includes(activeBindingDeferredEffort)
        ? activeBindingDeferredEffort
        : null;
      return buildModelGroupTaskQuickEffort(
        matchedGroup ?? { id: activeBindingSelectionId, name: activeBindingRouteName, sources: 0 },
        deferredEffort,
        t,
        (next) => {
          if (next) void stableUpdatePendingRouteDeferredEffort(next);
          else if (deferredEffort) void stableUpdatePendingRouteDeferredEffort('');
        },
        t('models.modelGroups.picker.taskEffortHint'),
      );
    }
    if (pluginEngineTask && hasCurrentSession) {
      const pluginModel = currentPluginEngine?.models.find((item) => item.id === currentSessionModel);
      const efforts = pluginModel?.efforts ?? [];
      if (efforts.length < 2) return null;
      const effort = resolvePluginEngineEffort(currentPluginEngine, currentSessionModel, currentSessionEffort) ?? efforts[0] ?? '';
      const clampedDefault = clampRouteDefault(
        resolveSettledCandidateDefault({
          agentKind: 'acp',
          providerId: currentProviderId,
          model: currentSessionModel,
          agentDeviceId: currentSessionAgentDeviceId,
        }),
        efforts,
      );
      return {
        efforts,
        effort,
        effortLabel: effort ? t(`models.options.effortLevels.${effort}`, { defaultValue: effort }) : '',
        ...(clampedDefault ? { recommendedEffort: clampedDefault } : {}),
        hint: t('models.modelGroups.picker.taskEffortHint'),
        onChange: stableChangeManagedRoutePluginEffort,
      };
    }
    if (!hasCurrentSession || !composerDisplayRawAgentKind) return null;
    const efforts = composerCatalogModel?.efforts?.length
      ? composerCatalogModel.efforts
      : (composerDisplayRuntimeOptions?.effortOptions.map((item) => item.id) ?? []);
    if (efforts.length < 2) return null;
    const effort = composerDisplayEffort || efforts[0] || '';
    const clampedDefault = clampRouteDefault(
      resolveSettledCandidateDefault({
        agentKind: composerDisplayRawAgentKind,
        providerId: composerDisplayProviderId,
        model: composerDisplayModel,
        agentDeviceId: composerDisplayAgentDeviceId,
      }),
      efforts,
    );
    return {
      efforts,
      effort,
      effortLabel: effort ? t(`models.options.effortLevels.${effort}`, { defaultValue: effort }) : '',
      ...(clampedDefault ? { recommendedEffort: clampedDefault } : {}),
      hint: t('models.modelGroups.picker.taskEffortHint'),
      onChange: stableChangeManagedRouteBuiltinEffort,
    };
  }, [
    activeBindingDeferredEffort,
    activeBindingIsSourceRoute,
    activeBindingPendingSwitch,
    activeBindingRouteName,
    activeBindingSelectionId,
    canConfigureSessionModel,
    composerCatalogModel?.efforts,
    composerDisplayAgentDeviceId,
    composerDisplayEffort,
    composerDisplayModel,
    composerDisplayProviderId,
    composerDisplayRawAgentKind,
    composerDisplayRuntimeOptions?.effortOptions,
    composerPreparationIntent,
    currentPluginEngine,
    currentProviderId,
    currentSessionAgentDeviceId,
    currentSessionEffort,
    currentSessionModel,
    hasActiveModelGroupBinding,
    hasCurrentSession,
    pluginEngineTask,
    sessionHostModelGroups,
    sessionHostModelGroupsPayload?.expandedRoutes,
    stableChangeManagedRouteBuiltinEffort,
    stableChangeManagedRoutePluginEffort,
    stableUpdatePendingRouteDeferredEffort,
    t,
  ]);
  const isCurrentComposerTask = useStableReturningCallback(
    (taskDeviceId: string, taskSessionId: string) => taskDeviceId === deviceId && taskSessionId === sessionId,
    RETURN_FALSE,
  );
  const composerEffortShortcut = useMemo<ComposerEffortShortcut | null>(() => {
    if (!canConfigureSessionModel || composerSelectedSourceDisconnected) return null;
    const forThisTask = <Args extends unknown[], Result>(run: (...args: Args) => Result) => (...args: Args) => (
      isCurrentComposerTask(deviceId, sessionId) && run(...args)
    );
    const runTaskControl = forThisTask(stableRunControlAction);
    const writeTaskAgentSwitchIntent = forThisTask(stableWriteSessionAgentSwitchIntent);
    const selectTaskPluginEngine = forThisTask(stableSelectComposerPluginEngine);
    const updateTaskRouteEffort = forThisTask(stableUpdatePendingRouteDeferredEffort);
    const labelOf = (level: string) => t(`models.options.effortLevels.${level}`, { defaultValue: level });
    const speedLabelOf = (value: boolean | 'ultrafast') =>
      value === 'ultrafast'
        ? t('models.options.speed.ultrafast')
        : value
          ? t('models.options.speed.fast')
          : t('models.options.speed.standard');
    const canFastBuiltin = Boolean(
      composerDisplaySession
      && !composerPluginEngine
      && (agentSwitchIntent
        ? (composerCatalogModel?.supportsFastMode === true
          && (Boolean(nextAgentDeviceId) || composerDisplayCapabilities?.hasFastMode === true))
        : rowFastEditable({
            provider: composerActiveSourceProvider ?? undefined,
            modelId: composerDisplaySession.model,
            agentKind: composerDisplayAgentKind,
            hasFastModeCap: capabilities?.hasFastMode === true,
          })),
    );
    const canUltrafastBuiltin = canFastBuiltin
      && composerDisplayAgentKind === 'codex'
      && composerCatalogModel?.supportsUltrafastMode === true;
    const shownProviderId = composerDisplaySession?.providerId ?? composerActiveSourceProvider?.id;
    const shownSource: ModelSource | null = composerDisplaySession && shownProviderId
      ? {
          agent: composerDisplayAgentKind,
          providerId: shownProviderId,
          modelId: composerDisplaySession.model,
          agentDeviceId: nextAgentDeviceId,
        }
      : null;
    const applyBuiltinFast = (next: boolean | 'ultrafast') => {
      if (agentSwitchIntent) {
        return rememberComposerChoice(
          writeTaskAgentSwitchIntent({ ...agentSwitchIntent, fastMode: next }),
          shownSource,
          { fast: next },
        );
      }
      if (!pluginEngineTask) {
        return rememberComposerChoice(
          runTaskControl(
            () => maker.setFastMode(sessionId, next),
            { fastMode: next },
            { recover: 'refetch', protectModelSelection: true },
          ),
          shownSource,
          { fast: next },
        );
      }
      return false;
    };
    if (activeManagedRouteQuickEffort && activeSessionModelGroupBinding) {
      const routeEffort = activeManagedRouteQuickEffort.effort || null;
      return {
        kind: 'route',
        label: activeManagedRouteQuickEffort.effortLabel || (routeEffort ? labelOf(routeEffort) : ''),
        efforts: activeManagedRouteQuickEffort.efforts,
        effort: routeEffort,
        recommended: activeManagedRouteQuickEffort.recommendedEffort ?? null,
        recommendedLabel: t('models.modelGroups.picker.routeDefault'),
        labelOf,
        onEffortChange: forThisTask(activeManagedRouteQuickEffort.onChange),
        speed: !activeSessionModelGroupBinding.pendingSwitch && !pluginEngineTask && canFastBuiltin
          ? {
              value: composerPillFastOn,
              ultrafast: canUltrafastBuiltin,
              onChange: applyBuiltinFast,
            }
          : null,
        hint: activeManagedRouteQuickEffort.hint ?? null,
        followOption: activeManagedRouteQuickEffort.customOption
          ? { ...activeManagedRouteQuickEffort.customOption, onSelect: forThisTask(activeManagedRouteQuickEffort.customOption.onSelect) }
          : null,
      };
    }
    if (pendingMergedSourceInfo) {
      if (pendingMergedSourceInfo.efforts.length < 2) return null;
      const pendingEffort = pendingMergedSourceInfo.effort || null;
      return {
        kind: 'route',
        label: pendingMergedSourceInfo.effortLabel,
        efforts: pendingMergedSourceInfo.efforts,
        effort: pendingEffort,
        labelOf,
        onEffortChange: (next) => rememberComposerChoice(
          updateTaskRouteEffort(next),
          pendingMergedSourceInfo.source,
          { effort: next },
        ),
      };
    }
    if (composerPluginEngine) {
      const pluginModel = composerPluginEngine.engine?.models.find(
        (item) => item.id === composerPluginEngine.modelId,
      );
      const efforts = pluginModel?.efforts ?? [];
      if (efforts.length < 2) return null;
      const effort = resolvePluginEngineEffort(
        composerPluginEngine.engine,
        composerPluginEngine.modelId,
        composerPluginEngine.effort,
      ) ?? efforts[0] ?? null;
      return {
        kind: 'engine',
        label: effort ? labelOf(effort) : '',
        efforts,
        effort,
        labelOf,
        onEffortChange: (next) => {
          const valid = resolvePluginEngineEffort(
            composerPluginEngine.engine,
            composerPluginEngine.modelId,
            next,
          );
          if (!valid) return false;
          const engineSource: ModelSource | null = composerPluginEngine.engine
            ? {
                agent: 'acp',
                providerId: composerPluginEngine.engine.providerId,
                modelId: composerPluginEngine.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
                agentDeviceId: composerPluginEngine.engine.deviceId ?? null,
              }
            : null;
          if (pluginEngineSwitchIntent) {
            return rememberComposerChoice(selectTaskPluginEngine({
              providerId: pluginEngineSwitchIntent.providerId,
              modelId: pluginEngineSwitchIntent.model,
              effort: valid,
              ...(pluginEngineTargetIsRemote && pluginEngineTargetId ? { deviceId: pluginEngineTargetId } : {}),
            }), engineSource, { effort: valid });
          }
          if (currentSession) {
            const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
            return rememberComposerChoice(runTaskControl(async () => {
              const result = await maker.setModel(sessionId, model, undefined, { effort: valid, fastMode: false, taskChoice: true });
              if (isModelSetSuperseded(result)) {
                showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
                return false;
              }
            }, { effort: valid }, { recover: 'refetch', protectModelSelection: true }), engineSource, { effort: valid });
          }
          return false;
        },
      };
    }
    if (!composerDisplaySession) return null;
    const efforts = composerCatalogModel?.efforts?.length
      ? composerCatalogModel.efforts
      : (composerDisplayRuntimeOptions?.effortOptions.map((item) => item.id) ?? []);
    if (efforts.length < 2 && !canFastBuiltin) return null;
    const resolvedEffort = efforts.length >= 2 ? (composerDisplaySession.effort || efforts[0] || null) : null;
    return {
      kind: 'model',
      label: resolvedEffort ? labelOf(resolvedEffort) : speedLabelOf(composerPillFastOn),
      efforts,
      effort: resolvedEffort,
      labelOf,
      descriptionOf: (level) => codexEffortDescription(t, composerDisplayAgentKind, efforts, level, { topTiersOnly: true }),
      onEffortChange: (next) => {
        if (agentSwitchIntent) {
          return rememberComposerChoice(
            writeTaskAgentSwitchIntent({ ...agentSwitchIntent, effort: next }),
            shownSource,
            { effort: next },
          );
        }
        return rememberComposerChoice(
          runTaskControl(
            () => maker.setEffort(sessionId, next, { taskChoice: true }),
            { effort: next },
            { recover: 'refetch', protectModelSelection: true },
          ),
          shownSource,
          { effort: next },
        );
      },
      speed: canFastBuiltin
        ? {
            value: composerPillFastOn,
            ultrafast: canUltrafastBuiltin,
            onChange: applyBuiltinFast,
          }
        : null,
    };
  }, [
    activeManagedRouteQuickEffort,
    activeSessionModelGroupBinding,
    agentSwitchIntent,
    canConfigureSessionModel,
    capabilities?.hasFastMode,
    catalogModelName,
    composerActiveSourceProvider,
    composerCatalogModel?.efforts,
    composerCatalogModel?.supportsFastMode,
    composerCatalogModel?.supportsUltrafastMode,
    composerDisplayAgentKind,
    composerDisplayCapabilities?.hasFastMode,
    composerDisplayRuntimeOptions?.effortOptions,
    composerDisplaySession,
    composerPillFastOn,
    composerPluginEngine,
    composerSelectedSourceDisconnected,
    currentSession,
    deviceId,
    isCurrentComposerTask,
    maker,
    nextAgentDeviceId,
    pendingMergedSourceInfo,
    pluginEngineSwitchIntent,
    pluginEngineTargetId,
    pluginEngineTargetIsRemote,
    pluginEngineTask,
    rememberComposerChoice,
    stableRunControlAction,
    stableSelectComposerPluginEngine,
    sessionId,
    t,
    stableUpdatePendingRouteDeferredEffort,
    stableWriteSessionAgentSwitchIntent,
  ]);
  const stableSwitchSessionByModelGroup = useStableReturningCallback(
    switchSessionByModelGroup,
    RETURN_FALSE_ASYNC,
  );
  const stableSelectComposerModelGroup = useStableReturningCallback(
    (id: string) => switchSessionByModelGroup(id),
    RETURN_FALSE_ASYNC,
  );
  const stableDetachSessionModelGroup = useStableReturningCallback(
    detachSessionModelGroup,
    RETURN_FALSE_ASYNC,
  );
  const stablePickMergedModelGroup = useStableReturningCallback(
    (routeId: string, config: MobileModelConfiguration, opts?: { taskEffort?: true; speedOnly?: true }) => {
      const binding = activeSessionModelGroupBinding?.selection.id === routeId ? activeSessionModelGroupBinding : null;
      if (binding?.pendingSwitch && opts?.taskEffort && config.effort) {
        return updatePendingRouteDeferredEffort(config.effort);
      }
      if (binding && opts?.speedOnly) {
        if (binding.pendingSwitch) {
          const deviceAtStart = deviceId;
          const { deferredFastMode: _fast, ...routeBinding } = binding;
          return runControlAction(
            () => maker.setFastMode(sessionId, config.fast),
            {
              modelGroupBinding: {
                ...routeBinding,
                ...(config.fast ? { deferredFastMode: config.fast } : {}),
              },
            },
            { recover: 'refetch', protectModelSelection: true },
          ).then((ok) => {
            if (ok) void refreshSessionGroupBinding(deviceAtStart);
            return ok;
          });
        }
        return runControlAction(
          () => maker.setFastMode(sessionId, config.fast),
          { fastMode: config.fast },
          { recover: 'refetch', protectModelSelection: true },
        );
      }
      return switchSessionByModelGroup(routeId, {
        effort: config.effort,
        ...(opts?.taskEffort ? { taskEffort: true as const } : {}),
        fast: config.fast,
      });
    },
    RETURN_FALSE_ASYNC,
  );
  const composerModelGroupRowEffort = useMemo(
    () => hostModelGroupRowEffort(
      sessionHostModelGroups ?? null,
      t('models.modelGroups.picker.taskEffortHint'),
      (id, effort) => stableSwitchSessionByModelGroup(id, effort ? { effort, taskEffort: true } : undefined),
    ),
    [sessionHostModelGroups, stableSwitchSessionByModelGroup, t],
  );
  const composerModelGroupExtra = useMemo(() => ({
    managedMeta: hasActiveModelGroupBinding
      ? {
          routeName: activeBindingParentName ?? activeBindingRouteName,
          isSourceRoute: activeBindingIsSourceRoute,
        }
      : null,
    onDetach: hasActiveModelGroupBinding ? stableDetachSessionModelGroup : undefined,
    quickEffort: activeManagedRouteQuickEffort,
    ...(canConfigureSessionModel && !composerPreparationIntent ? { rowEffort: composerModelGroupRowEffort } : {}),
    sourceRoutesPayload: sessionHostModelGroupsPayload,
    unsupported: sessionHostModelGroupsUnsupported,
    activeRouteId: activeBindingSelectionId,
    memberPinned: !hasActiveModelGroupBinding,
    pendingSourceRoute:
      activeBindingIsSourceRoute && activeBindingPendingSwitch && activeBindingSelectionId
        ? {
            routeId: activeBindingSelectionId,
            deferredEffort: activeBindingDeferredEffort,
            ...(activeBindingDeferredFastMode
              ? { deferredFastMode: activeBindingDeferredFastMode }
              : {}),
          }
        : null,
    onPickMerged: stablePickMergedModelGroup,
  }), [
    activeBindingDeferredEffort,
    activeBindingDeferredFastMode,
    activeBindingIsSourceRoute,
    activeBindingParentName,
    activeBindingPendingSwitch,
    activeBindingRouteName,
    activeBindingSelectionId,
    activeManagedRouteQuickEffort,
    canConfigureSessionModel,
    composerModelGroupRowEffort,
    composerPreparationIntent,
    hasActiveModelGroupBinding,
    sessionHostModelGroupsPayload,
    sessionHostModelGroupsUnsupported,
    stableDetachSessionModelGroup,
    stablePickMergedModelGroup,
  ]);
  const composerModelGroupOptions = useHostModelGroupPickerOptions(
    sessionModelGroupsEligible ? sessionHostModelGroups : null,
    activeBindingIsSourceRoute ? null : activeBindingSelectionId,
    stableSelectComposerModelGroup,
    t,
    composerModelGroupExtra,
  );
  const errorBannerShowing = Boolean(inputProjection.error) || tailBannerState?.kind === 'error-tail';
  const providerGroupExhausted = Boolean(
    (inputProjection.error && inputProjection.error.includes('[REMOTE_AGENT_GROUP_USAGE_LIMIT]'))
    || (tailBannerState?.kind === 'error-tail'
      && (tailBannerState.rawError?.includes('[REMOTE_AGENT_GROUP_USAGE_LIMIT]')
        || tailBannerState.text.includes('[REMOTE_AGENT_GROUP_USAGE_LIMIT]'))),
  );
  const rawSessionModelGroupSwitchOffer = useHostModelGroupSwitchOffer(
    sessionId,
    sessionModelGroupsEligible && canConfigureSessionModel && errorBannerShowing,
    maker,
    `${inputProjection.error ?? ''}:${tailBannerState?.kind === 'error-tail' ? tailBannerState.clientId : ''}:${currentSession?.model ?? ''}:${currentSession?.providerId ?? ''}:${currentSession?.agentDeviceId ?? ''}:${isSafetyRefusalShowing ? 'safety' : 'std'}`,
    providerGroupExhausted,
    isSafetyRefusalShowing,
  );
  const sessionModelGroupSwitchOffer = useMemo(() => {
    if (!rawSessionModelGroupSwitchOffer) return null;
    if (isSafetyRefusalShowing) {
      const offerCanonical = canonicalSafetyModelId(rawSessionModelGroupSwitchOffer.model);
      if (offerCanonical && (offerCanonical === currentSafetyCanonicalModel || offerCanonical === refusedCanonicalModel)) {
        return null;
      }
    }
    return rawSessionModelGroupSwitchOffer;
  }, [rawSessionModelGroupSwitchOffer, isSafetyRefusalShowing, currentSafetyCanonicalModel, refusedCanonicalModel]);
  const switchOfferRemoteDeviceId = sessionModelGroupSwitchOffer?.agentDeviceId ?? null;
  const switchOfferKeepDeviceIds = useMemo(
    () => (switchOfferRemoteDeviceId ? [switchOfferRemoteDeviceId] : []),
    [switchOfferRemoteDeviceId],
  );
  const switchOfferRemoteCatalogs = useRemoteAgentCatalogs({
    enabled: !!deviceId && !isSharedTaskPeer(deviceId) && !!switchOfferRemoteDeviceId
      && !remoteAgentCatalogs.some((catalog) => catalog.deviceId === switchOfferRemoteDeviceId),
    controlledDeviceId: deviceId,
    keepDeviceIds: switchOfferKeepDeviceIds,
    keepOnly: true,
  });
  const switchOfferScope = JSON.stringify([auth.accountGeneration, deviceId, sessionId]);
  const liveSwitchOfferRef = useRef<LiveSwitchOffer & { accountGeneration: number }>({
    accountGeneration: auth.accountGeneration, scope: '', offer: null, catalogs: [], revokedDeviceIds: revokedDevices,
  });
  useLayoutEffect(() => {
    liveSwitchOfferRef.current = {
      accountGeneration: auth.accountGeneration,
      scope: switchOfferScope,
      offer: sessionModelGroupSwitchOffer,
      catalogs: [...remoteAgentCatalogs, ...switchOfferRemoteCatalogs],
      revokedDeviceIds: revokedDevices,
    };
    return () => {
      liveSwitchOfferRef.current = {
        accountGeneration: -1, scope: '', offer: null, catalogs: [], revokedDeviceIds: new Set<string>(),
      };
    };
  }, [auth.accountGeneration, switchOfferScope, sessionModelGroupSwitchOffer, remoteAgentCatalogs, switchOfferRemoteCatalogs, revokedDevices]);
  const switchOfferApplyingRef = useRef(false);
  const applyModelGroupSwitchOffer = async (offer: HostModelGroupSwitchOffer, source: 'queue' | 'tail') => {
    if (!currentSession || !canConfigureSessionModel || controlBusy || switchOfferApplyingRef.current) return;
    if (source === 'tail' && tailBannerBusy) return;
    switchOfferApplyingRef.current = true;
    if (source === 'tail') setTailBannerBusy(true);
    const accountGeneration = auth.accountGeneration;
    try {
      updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
      const capturedRecoveryClientId = currentRecoveryClientId;
      const capturedTailRecoveryId = inputProjection.tailRecovery?.id;
      const applied = offer.agentKind === 'acp'
        ? await selectComposerPluginEngine({
            providerId: offer.providerId,
            modelId: offer.model,
            ...(offer.agentDeviceId ? { deviceId: offer.agentDeviceId } : {}),
            ...(isPluginEngineEffort(offer.effort) ? { effort: offer.effort } : {}),
          }, { preserveModelGroupBinding: true })
        : await selectUnifiedComposerModel(
            {
              agent: offer.agentKind === 'cc' ? 'claude-code' : offer.agentKind,
              modelId: offer.model,
              providerId: offer.providerId,
              effort: offer.effort ?? '',
              fast: offer.fastMode ?? false,
            },
            {
              deviceId: offer.agentDeviceId ?? null,
              preserveModelGroupBinding: true,
              readSwitchOfferProviders: () => switchOfferCatalogProviders(offer, switchOfferScope, liveSwitchOfferRef.current),
              isSwitchOfferCurrent: () => switchOfferStillCurrent(offer, switchOfferScope, liveSwitchOfferRef.current),
            },
            modelSelectionCapabilityReader(deviceId, loadComposerAgentCapabilities),
          );
      if (!applied || liveSwitchOfferRef.current.accountGeneration !== accountGeneration) return;
      await maker.bindModelGroupSession({
        sessionId,
        selection: offer.selection,
        route: {
          agentKind: offer.agentKind,
          providerId: offer.providerId,
          model: offer.model,
          ...(offer.agentDeviceId ? { agentDeviceId: offer.agentDeviceId } : {}),
          ...(!offer.agentDeviceId && offer.accountId ? { accountId: offer.accountId } : {}),
        },
      }).catch(() => undefined);
      if (liveSwitchOfferRef.current.accountGeneration !== accountGeneration) return;
      if (source === 'tail' || activeSafetyRefusalRef.current?.surface === 'tail') {
        await continueTailBanner();
      } else if (inputProjection.errorRetryText) {
        retryQueueErrorWithRecovery(
          capturedRecoveryClientId ?? currentRecoveryClientId,
          capturedTailRecoveryId ?? inputProjection.tailRecovery?.id,
        );
      } else if (canContinueError) {
        continueQueueError();
      }
    } finally {
      switchOfferApplyingRef.current = false;
      if (source === 'tail') setTailBannerBusy(false);
    }
  };
  const stagedSafetySelectionKey = activeSessionModelGroupBinding?.pendingSwitch
    ? `${activeSessionModelGroupBinding.selection.type}:${activeSessionModelGroupBinding.selection.id}`
    : null;
  const triggerPendingSafetySwitchRetry = (): boolean => {
    const episode = safetyRefusalEpisodeRef.current;
    if (!episode || !sessionId || episode.sessionId !== sessionId || !episode.pendingAutoRetry) {
      return false;
    }
    const active = activeSafetyRefusalRef.current;
    if (!active) {
      updateSafetyRefusalEpisode(() => null);
      return false;
    }
    if (controlBusy || safetySwitchInFlightCountRef.current > 0) return false;
    const latestModelId = effectiveSafetyRefusalModelId(
      episode,
      sessionId,
      active,
      fallbackEffectiveSafetyModelIdRef.current,
    );
    const latestCanonical = canonicalSafetyModelId(latestModelId);
    if (!hasSwitchedSafetyRefusalModel(episode, sessionId, active, latestCanonical)) {
      return false;
    }
    const pending = episode.pendingAutoRetry;
    updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
    setModelSheetOpen(false);
    if (active.surface === 'live') {
      if (inputProjection.errorRetryText) {
        retryQueueErrorWithRecovery(
          pending.capturedRecoveryClientId ?? currentRecoveryClientId,
          pending.capturedTailRecoveryId ?? inputProjection.tailRecovery?.id,
        );
      } else if (canContinueError) {
        continueQueueError();
      }
    } else {
      void continueTailBanner();
    }
    return true;
  };
  useEffect(() => {
    updateSafetyRefusalEpisode((prev) =>
      syncSafetyRefusalEpisode(prev, {
        sessionId,
        active: activeSafetyRefusal,
        persistedCanonicalModel: sessionPersistedSafetyCanonicalModel,
        stagedSelectionKey: stagedSafetySelectionKey,
        isBusyOrRunning:
          controlBusy ||
          safetySwitchInFlightCountRef.current > 0 ||
          isSessionStreaming ||
          tailContinuationInFlight,
      }),
    );
  }, [
    sessionId,
    activeSafetyRefusal,
    sessionPersistedSafetyCanonicalModel,
    stagedSafetySelectionKey,
    controlBusy,
    isSessionStreaming,
    tailContinuationInFlight,
    safetySwitchSettledSeq,
    updateSafetyRefusalEpisode,
  ]);
  useEffect(() => {
    if (!activeSafetyRefusal) return;
    if (triggerPendingSafetySwitchRetry()) return;
    if (!modelSheetOpen && !controlBusy && safetySwitchInFlightCountRef.current === 0) {
      updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
    }
  }, [
    activeSafetyRefusal,
    safetyRefusalEpisode,
    currentSafetyCanonicalModel,
    refusedCanonicalModel,
    controlBusy,
    modelSheetOpen,
    safetySwitchSettledSeq,
    sessionId,
    currentSession,
    maker,
    t,
    tailBannerState,
    tailBannerBusy,
    inputProjection.errorRetryText,
    inputProjection.tailRecovery?.id,
    currentRecoveryClientId,
    canContinueError,
    queueAvailabilityReason,
    queueBusy,
    outboxConnectionDispatchBlocked,
    isHistoryRecoveryPending,
    invalidateHistoryRecoveryNavigation,
    updateSafetyRefusalEpisode,
  ]);
  const openSafetySwitchModelPicker = useStableCallback((source: 'queue' | 'tail') => {
    const active = activeSafetyRefusalRef.current;
    if (!sessionId || !active || !canConfigureSessionModel) return;
    updateSafetyRefusalEpisode((prev) =>
      armSafetyRefusalAutoRetry(prev, {
        sessionId,
        active,
        fallbackRefusedCanonicalModel: sessionPersistedSafetyCanonicalModelRef.current,
        capturedRecoveryClientId: source === 'queue' ? currentRecoveryClientId : null,
        capturedTailRecoveryId: source === 'queue' ? inputProjection.tailRecovery?.id : undefined,
      }),
    );
    setModelSheetAgentKind(agentSwitchIntent?.targetAgentKind ?? sessionAgentKind);
    setModelSheetOpen(true);
  });
  const formatSwitchOfferLabel = useCallback((offer: HostModelGroupSwitchOffer) => {
    const model = formatHostModelGroupSwitchOfferModel(
      offer,
      t,
      (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
        requireKnownDeviceName: Platform.OS === 'android',
        remoteAgentCatalogs,
        extraCatalogs: switchOfferRemoteCatalogs,
        remotePluginEngines: remotePluginEngines.engines,
        cachedShares: deviceId ? getCachedProviderShareCatalogs(deviceId) : undefined,
        devices: knownDevices,
      }, t),
    );
    return t('models.modelGroups.switchOffer.button', {
      model,
      defaultValue: `Switch to ${model}`,
    });
  }, [deviceId, knownDevices, remoteAgentCatalogs, remotePluginEngines.engines, switchOfferRemoteCatalogs, t]);

  const selectComposerFlatModel = (option: MobileModelOption) => {
    setModelSheetOpen(false);
    if (!canUseRemoteSessionControls || modelSheetAgentKind !== sessionAgentKind) return;
    const next = reconcileRuntimeDraftWithCapabilities({
      model: option.id,
      effort: modelSheetSelection?.effort ?? '',
      permissionMode: currentSession?.permissionMode ?? 'default',
      fastMode: modelSheetSelection?.fastMode ?? false,
    }, modelSheetCapabilities);
    const atomicSelection = modelSheetCapabilities?.supportsModelWindowSwitchGuard === true
      ? { effort: next.effort || null, fastMode: next.fastMode }
      : undefined;
    modelPickSeqRef.current += 1;
    safetySwitchInFlightCountRef.current += 1;
    void (async () => {
      try {
        const location = resolveAgentLocationPick({
          movable: agentLocationMovable,
          session: currentSession,
          catalogDeviceId: null,
        });
        if (!location) return;
        if (location.agentDeviceId !== undefined || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent) {
          if (!canStageModelWindowSelection(sessionAgentKind, option.contextWindow,
            modelSheetCapabilities?.supportsModelWindowSwitchGuard === true,
            location.agentDeviceId !== undefined)) return;
          const staged = await writeSessionAgentSwitchIntent({
            targetAgentKind: sessionAgentKind,
            model: option.id,
            providerId: null,
            ...(next.effort ? { effort: next.effort } : {}),
            fastMode: next.fastMode,
            ...location,
          });
          if (staged) noteSafetyRefusalModelSwitched(option.id);
          return;
        }
        const applied = await runControlAction(
          () => setComposerModel({
            model: option.id,
            targetContextWindow: option.contextWindow,
            selection: atomicSelection,
          }),
          {
            model: option.id,
            ...(atomicSelection?.effort ? { effort: atomicSelection.effort } : {}),
            ...(atomicSelection ? { fastMode: atomicSelection.fastMode } : {}),
            ...(agentSwitchIntent ? { agentSwitchIntent: null } : {}),
            ...(pluginEngineSwitchIntent ? { pluginEngineSwitchIntent: null } : {}),
            ...(currentSession?.modelGroupBinding ? { modelGroupBinding: null } : {}),
          },
          { recover: 'refetch', protectModelSelection: true },
        );
        if (applied) noteSafetyRefusalModelSwitched(option.id);
      } finally {
        safetySwitchInFlightCountRef.current = Math.max(0, safetySwitchInFlightCountRef.current - 1);
        setSafetySwitchSettledSeq((n) => n + 1);
      }
    })();
  };
  const browseComposerModelAgent = useCallback((next: MobileSessionAgentKind) => {
    if (next === modelSheetAgentKind) return true;
    if (next !== sessionAgentKind && !sessionAgentSwitchSupported) return false;
    setModelSheetAgentKind(next);
    return true;
  }, [modelSheetAgentKind, sessionAgentKind, sessionAgentSwitchSupported]);
  const changeComposerSelectedEffort = (effort: string) => {
    if (!canConfigureSessionModel) return;
    if (
      (pluginEngineTask || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent || modelSheetAgentKind !== sessionAgentKind || intentChangesAgentLocation(agentSwitchIntent))
      && agentSwitchIntent?.targetAgentKind === modelSheetAgentKind
    ) {
      void writeSessionAgentSwitchIntent({ ...agentSwitchIntent, effort });
      return;
    }
    if (pluginEngineTask) {
      if (!agentSwitchIntent && currentSession) {
        const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
        if (!resolvePluginEngineEffort(currentPluginEngine, model, effort)) return;
        void runControlAction(async () => {
          const result = await maker.setModel(sessionId, model, undefined, { effort, fastMode: false, taskChoice: true });
          if (isModelSetSuperseded(result)) {
            showTransientNotice(t('models.switchOutcome.previousSettingsRetained'));
            return false;
          }
        }, { effort }, { recover: 'refetch', protectModelSelection: true });
      }
      return;
    }
    if (modelSheetAgentKind === sessionAgentKind) {
      void runControlAction(
        () => maker.setEffort(sessionId, effort, { taskChoice: true }),
        { effort },
        { recover: 'refetch', protectModelSelection: true },
      );
    }
  };
  const changeComposerSelectedFastMode = (enabled: boolean | 'ultrafast') => {
    if (!canConfigureSessionModel) return;
    if (
      (pluginEngineTask || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent || modelSheetAgentKind !== sessionAgentKind || intentChangesAgentLocation(agentSwitchIntent))
      && agentSwitchIntent?.targetAgentKind === modelSheetAgentKind
    ) {
      void writeSessionAgentSwitchIntent({ ...agentSwitchIntent, fastMode: enabled });
      return;
    }
    if (modelSheetAgentKind === sessionAgentKind && !pluginEngineTask) {
      void runControlAction(
        () => maker.setFastMode(sessionId, enabled),
        { fastMode: enabled },
        { recover: 'refetch', protectModelSelection: true },
      );
    }
  };
  const toggleComposerModelPicker = useStableCallback(() => {
    if (!canConfigureSessionModel) {
      setModelSheetOpen(false);
      return;
    }
    if (modelSheetOpen) {
      setModelSheetOpen(false);
      return;
    }
    setModelSheetAgentKind(agentSwitchIntent?.targetAgentKind ?? sessionAgentKind);
    setModelSheetOpen(true);
  });

  const stableCloseModelSheet = useCallback(() => setModelSheetOpen(false), []);
  const stableModelSheetLoadCapabilities = useStableReturningCallback(
    (agent: AgentKind, isCurrent: () => boolean) => loadMobileAgentCapabilities({
      isCurrent,
      deviceId: modelCapabilitiesDeviceId,
      agentKind: agent,
      openLink,
      getCapabilities: (kind) => loadComposerAgentCapabilities(kind as MobileSessionAgentKind),
    }),
    REJECT_UNMOUNTED_CAPABILITIES,
  );
  const stableModelSheetSelectUnified = useStableReturningCallback(
    (config: MobileModelConfiguration, source?: { deviceId: string | null }) =>
      selectUnifiedComposerModel(config, source, composerPickerCapabilities),
    RETURN_FALSE_ASYNC,
  );
  const stableBrowseComposerModelAgent = useStableReturningCallback(
    browseComposerModelAgent,
    RETURN_FALSE,
  );
  const stableChangeComposerSelectedEffort = useStableCallback(changeComposerSelectedEffort);
  const stableChangeComposerSelectedFastMode = useStableCallback(changeComposerSelectedFastMode);
  const stableSelectComposerFlatModel = useStableCallback(selectComposerFlatModel);
  const stableSelectSessionPermissionMode = useStableCallback(selectSessionPermissionMode);
  const stableSelectComposerModelRow = useStableCallback(selectComposerModelRow);
  const modelSheetScope = useMemo(
    () => JSON.stringify([auth.user?.id, deviceId, orcaRemoteAgentDeviceId]),
    [auth.user?.id, deviceId, orcaRemoteAgentDeviceId],
  );
  const modelSheetCurrentSelection = useMemo(
    () => ({
      agentKind: sessionAgentKind,
      activeModelId: currentSessionModel,
      selectedProviderId: currentProviderId,
      selectedEffort: currentSessionEffort,
      selectedFastMode: currentSessionFastMode,
    }),
    [sessionAgentKind, currentSessionModel, currentProviderId, currentSessionEffort, currentSessionFastMode],
  );
  const modelSheetRemote = useMemo(
    () => (agentLocationMovable || orcaRemoteAgentDeviceId
      ? {
          catalogs: modelSheetRemoteCatalogs,
          selectedDeviceId: nextAgentDeviceId,
          getPresenceSnapshots: currentSession?.sdkSessionId && sessionAgentKind === 'claude-code'
            && !isScopedPeer(deviceId) ? getPresenceSnapshots : undefined,
          hostDeviceName: controlledComputerName,
          hostDeviceId: deviceId,
          providerGroup: remoteProviderGroup,
        }
      : undefined),
    [
      agentLocationMovable,
      controlledComputerName,
      currentSession?.sdkSessionId,
      deviceId,
      getPresenceSnapshots,
      modelSheetRemoteCatalogs,
      nextAgentDeviceId,
      orcaRemoteAgentDeviceId,
      remoteProviderGroup,
      sessionAgentKind,
    ],
  );
  const modelSheetWarningNotice = boundByokNeedsReselection
    ? t('session.common.boundByokReselect')
    : composerSelectedSourceDisconnected
      ? t(unavailableSelectionMessageKey({
          providers: composerAgentCatalog.providers,
          providerId: composerDisplaySession?.providerId,
          modelId: composerDisplayModel,
          agentKind: composerDisplayAgentKind,
          visibility: composerAgentCatalog.modelVisibilityOverrides,
        }))
      : null;
  const modelSheetUnified = useMemo(
    () => ({
      currentSelection: modelSheetCurrentSelection,
      scope: modelSheetScope,
      capabilitiesDeviceId: modelCapabilitiesDeviceId,
      catalogDeviceLabel: controlledComputerName || null,
      warningNotice: modelSheetWarningNotice,
      agents: sessionPickerAgents,
      loadCapabilities: stableModelSheetLoadCapabilities,
      onSelect: stableModelSheetSelectUnified,
      ...(composerPluginEngineOptions ? { pluginEngines: composerPluginEngineOptions } : {}),
      ...(composerModelGroupOptions ? { modelGroups: composerModelGroupOptions } : {}),
      remote: modelSheetRemote,
    }),
    [
      composerModelGroupOptions,
      composerPluginEngineOptions,
      controlledComputerName,
      modelCapabilitiesDeviceId,
      modelSheetCurrentSelection,
      modelSheetRemote,
      modelSheetScope,
      modelSheetWarningNotice,
      sessionPickerAgents,
      stableModelSheetLoadCapabilities,
      stableModelSheetSelectUnified,
    ],
  );
  const modelSheetControlsDisabled = !canUseRemoteSessionControls;
  const modelSheetAgentSwitch = useMemo(
    () => (sessionAgentSwitchSupported
      ? {
          browsingAgentKind: modelSheetAgentKind,
          currentAgentKind: sessionAgentKind,
          disabled: modelSheetControlsDisabled,
          onBrowseAgent: stableBrowseComposerModelAgent,
        }
      : undefined),
    [
      modelSheetAgentKind,
      modelSheetControlsDisabled,
      sessionAgentKind,
      sessionAgentSwitchSupported,
      stableBrowseComposerModelAgent,
    ],
  );

  const refreshAccountUsage = useCallback(async () => {
    if (!localCodexRateLimitControl) {
      setAccountUsage(null);
      setCodexRateLimits(null);
      setCodexResetRetryKey(null);
      return;
    }
    try {
      const snapshot = await maker.getCodexRateLimits(accountProviderId === 'openai' ? undefined : accountProviderId);
      if (accountControlScopeRef.current !== accountControlScope) return;
      setCodexRateLimits(snapshot);
      setAccountUsage(snapshot.rateLimits);
    } catch (err) {
      if (accountControlScopeRef.current !== accountControlScope) return;
      setCodexRateLimits(null);
      setCodexResetRetryKey(null);
      if (accountProviderId !== 'openai' || !shouldFallbackToLegacyCodexUsage(err)) {
        setAccountUsage(null);
        return;
      }
      try {
        const snapshot = await maker.getAccountUsage('codex', accountProviderId === 'openai' ? undefined : accountProviderId);
        if (accountControlScopeRef.current !== accountControlScope) return;
        setAccountUsage(snapshot);
      } catch {
      }
    }
  }, [localCodexRateLimitControl, maker, sessionId, accountProviderId, accountControlScope]);

  const resetCodexRateLimits = useCallback(async () => {
    const offer = codexRateLimits?.resetOffer;
    const idempotencyKey = codexResetRetryKey ?? offer?.idempotencyKey;
    if (!idempotencyKey || codexResetBusy) return;
    if (!offer
      || (codexResetRetryKey !== null && offer.idempotencyKey !== codexResetRetryKey)) {
      setCodexResetRetryKey(null);
      await refreshAccountUsage();
      if (accountControlScopeRef.current !== accountControlScope) return;
      Alert.alert(t('session.screen.resetReconfirmTitle'), t('session.screen.resetOfferExpired'));
      return;
    }
    setCodexResetRetryKey(idempotencyKey);
    setCodexResetBusy(true);
    try {
      const result = await maker.resetCodexRateLimits(idempotencyKey, accountProviderId === 'openai' ? undefined : accountProviderId);
      if (accountControlScopeRef.current !== accountControlScope) return;
      setCodexResetRetryKey(null);
      if (result.rateLimits) {
        setCodexRateLimits(result.rateLimits);
        setAccountUsage(result.rateLimits.rateLimits);
      } else {
        await refreshAccountUsage();
        if (accountControlScopeRef.current !== accountControlScope) return;
      }
      const message = {
        reset: t('session.screen.resetOutcomeReset'),
        nothingToReset: t('session.screen.resetOutcomeNothing'),
        noCredit: t('session.screen.resetOutcomeNoCredit'),
        alreadyRedeemed: t('session.screen.resetOutcomeAlready'),
      }[result.outcome];
      Alert.alert(result.outcome === 'reset' ? t('session.screen.resetDoneTitle') : t('session.screen.resetResultTitle'), message);
    } catch (err) {
      if (accountControlScopeRef.current === accountControlScope) {
        if (isPreconditionFailedRemoteError(err)) {
          setCodexResetRetryKey(null);
          setCodexRateLimits((current) => current ? { ...current, resetOffer: null } : null);
          await refreshAccountUsage();
          if (accountControlScopeRef.current === accountControlScope) {
            Alert.alert(t('session.screen.resetReconfirmTitle'), humanizeRemoteError(err));
          }
        } else {
          Alert.alert(t('session.screen.resetFailedTitle'), humanizeRemoteError(err));
        }
      }
    } finally {
      if (accountControlScopeRef.current === accountControlScope) setCodexResetBusy(false);
    }
  }, [codexRateLimits, codexResetBusy, codexResetRetryKey, maker, refreshAccountUsage, sessionId, accountProviderId, accountControlScope]);

  const loadExtraDirBrowsePath = async (targetPath: string) => {
    if (!deviceId || !currentSession || currentSession.workspaceKind !== 'project') return;
    const seq = ++extraDirBrowseSeqRef.current;
    setExtraDirBrowseLoading(true);
    setExtraDirBrowseError(null);
    try {
      const result = await withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.fs.listDir(targetPath.trim() || '~');
      });
      if (seq !== extraDirBrowseSeqRef.current) return;
      setExtraDirBrowsePath(result.resolvedPath);
      setExtraDirBrowseParent(result.parent);
      setExtraDirBrowseEntries(result.entries);
    } catch (err) {
      if (seq !== extraDirBrowseSeqRef.current) return;
      setExtraDirBrowseEntries([]);
      setExtraDirBrowseError(formatRemoteError(err));
    } finally {
      if (seq === extraDirBrowseSeqRef.current) setExtraDirBrowseLoading(false);
    }
  };

  const toggleExtraDirBrowser = () => {
    if (!currentSession || currentSession.workspaceKind !== 'project') return;
    const nextOpen = !extraDirBrowseOpen;
    setExtraDirBrowseOpen(nextOpen);
    if (nextOpen) {
      void loadExtraDirBrowsePath(currentSession.workingDir?.trim() || '~');
    }
  };

  const [sessionListDrawerDismissingToHome, setSessionListDrawerDismissingToHome] = useState(false);
  const goHomeFromDrawer = backToTaskList;
  const dismissSessionListDrawerToHome = useCallback(() => {
    if (sessionListDrawerClosingRef.current || pendingDrawerNavigationRef.current) return;
    navigation.setOptions({ animation: 'none' });
    if (Platform.OS !== 'ios') { queueDrawerNavigation(goHomeFromDrawer); return; }
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerDismissingToHome(true);
  }, [goHomeFromDrawer, navigation, queueDrawerNavigation]);
  useEffect(() => {
    if (!sessionListDrawerDismissingToHome) return;
    const frame = requestAnimationFrame(goHomeFromDrawer);
    return () => cancelAnimationFrame(frame);
  }, [goHomeFromDrawer, sessionListDrawerDismissingToHome]);
  const sessionListDrawerResize = useMemo(() => wideSessionNav.resizeBounds ? {
    bounds: wideSessionNav.resizeBounds,
    onResize: sidebarWidthPreference.setWidth,
    home: { width: windowDimensions.width, open: dismissSessionListDrawerToHome },
  } : undefined, [dismissSessionListDrawerToHome, sidebarWidthPreference.setWidth,
    wideSessionNav.resizeBounds, windowDimensions.width]);

  const openChatPathTarget = useCallback((target: ChatFilePathTarget) => {
    const ownerSessionId = target.scope?.sessionId ?? sessionId;
    if (target.kind === 'directory') {
      if (target.relPath === null) return;
      router.push({
        pathname: '/files/[sessionId]',
        params: { sessionId: ownerSessionId, deviceId, deviceName, relPath: target.relPath },
      });
      return;
    }
    router.push({
      pathname: '/files/preview/[sessionId]',
      params: {
        sessionId: ownerSessionId,
        deviceId,
        deviceName,
        ...(target.relPath !== null
          ? { relPath: target.relPath }
          : { absPath: target.absPath }),
        ...(target.line !== undefined ? { line: String(target.line) } : {}),
      },
    });
  }, [deviceId, deviceName, router, sessionId]);

  const [chipMenuTarget, setChipMenuTarget] = useState<ChatFilePathTarget | null>(null);
  const [chipShareBusy, setChipShareBusy] = useState(false);

  const chatFilePathContextValue = useMemo<ChatFilePathContextValue | null>(() => {
    if (!chatFilePathOrigin) return null;
    const { deviceId, sessionId, workdir } = chatFilePathOrigin;
    let linkReady: Promise<void> | null = null;
    const ensureLink = () => {
      if (!linkReady) {
        linkReady = openLink(deviceId).then(() => undefined);
        linkReady.catch(() => {
          linkReady = null;
        });
      }
      return linkReady;
    };
    return {
      deviceId,
      sessionId,
      workdir,
      ...(currentSession?.remoteHostId?.trim()
        ? { remoteHostId: currentSession.remoteHostId.trim() }
        : {}),
      statPath: async (absPath: string) => {
        const sshHostId = currentSession?.remoteHostId?.trim();
        if (sshHostId) {
          const rel = toWorkdirRel(workdir, absPath);
          if (rel === null) {
            throw new Error('SSH_ABS_STAT_UNAVAILABLE');
          }
          await ensureLink();
          try {
            const st = await maker.fileBrowser.stat(workdir, rel);
            return { kind: st.type === 'directory' ? 'dir' : 'file', resolvedPath: absPath };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/ENOENT|NOT_FOUND|NO_SUCH|no such file/i.test(msg)) {
              return { kind: 'missing', resolvedPath: absPath };
            }
            linkReady = null;
            throw err;
          }
        }
        await ensureLink();
        try {
          return await maker.fs.statPath(absPath);
        } catch (err) {
          linkReady = null;
          throw err;
        }
      },
      onOpenPath: openChatPathTarget,
      onLongPressPath: (target) => {
        if (usesSystemActionMenu()) {
          const rows = chatFileChipMenuRows(target, Platform.OS);
          void showActionMenu({
            cancelLabel: t('session.common.cancel'),
            items: rows.map((row) => ({ key: row.key, label: row.label })),
            title: chatFileChipMenuTitle(target),
            userInterfaceStyle: mode,
          }).then((result) => {
            if (result.kind === 'action') handleChipMenuActionRef.current(result.key, target);
          });
          return;
        }
        setChipMenuTarget(target);
      },
    };
  }, [
    chatFilePathOrigin,
    connectionEpoch,
    currentSession?.remoteHostId,
    maker,
    mode,
    openChatPathTarget,
    openLink,
    t,
  ]);

  const shareChipFile = useCallback(async (target: ChatFilePathTarget) => {
    const workdir = target.scope?.workdir.trim() || currentSession?.workingDir?.trim();
    if (!deviceId || !workdir || chipShareBusy) return;
    setChipShareBusy(true);
    try {
      const name = pathDisplayName(target.relPath ?? target.absPath);
      const presignGet = (ossKey: string) => auth.apiFetch<MobileRemoteMediaPresignResult>(
        '/api/device-link/media/presign-get',
        { baseUrl: deviceLinkMediaApiBaseUrl(ossKey), method: 'POST', body: { key: ossKey } },
      );
      const deleteOssObject = (key: string) => {
        void auth.apiFetch('/api/device-link/media', {
          baseUrl: deviceLinkMediaApiBaseUrl(key), method: 'DELETE', body: { key },
        }).catch(() => undefined);
      };
      const remoteHostId = currentSession?.remoteHostId?.trim();
      const ownerSessionId = target.scope?.sessionId ?? sessionId;
      const sshContext: RemoteMediaSshContext | null =
        remoteHostId && ownerSessionId && workdir
          ? { sessionId: ownerSessionId, remoteHostId, workdir }
          : null;
      let url: string;
      if (target.relPath === null || sshContext) {
        url = await fetchRemoteAbsFileToUrl(
          { maker, deviceId, openLink, presignGet, stream: false, latest: true, deleteOssObject },
          target.absPath,
          sshContext,
        );
      } else {
        url = await exportRemoteFileToUrl(
          { maker, deviceId, openLink, presignGet, latest: true, deleteOssObject },
          workdir,
          target.relPath,
          0,
        );
      }
      const mime = shareMimeForFileName(name);
      const localUri = await downloadRemoteMediaShareTemp(url, mime, name);
      if (!localUri) throw new Error(t('session.screen.downloadFailed'));
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(localUri, { mimeType: mime });
      setChipMenuTarget((prev) =>
          prev?.absPath === target.absPath ? null : prev,
        );
    } catch (err) {
      Alert.alert(t('session.screen.shareFailedTitle'), formatRemoteError(err));
    } finally {
      setChipShareBusy(false);
    }
  }, [auth, chipShareBusy, currentSession?.remoteHostId, currentSession?.workingDir, deviceId, maker, openLink, sessionId]);

  const handleChipMenuAction = useCallback((key: ChatFileChipMenuActionKey, target: ChatFilePathTarget) => {
    switch (key) {
      case 'open':
        setChipMenuTarget(null);
        openChatPathTarget(target);
        return;
      case 'revealInBrowser':
        if (target.relPath === null) return;
        setChipMenuTarget(null);
        router.push({
          pathname: '/files/[sessionId]',
          params: { sessionId: target.scope?.sessionId ?? sessionId, deviceId, deviceName, relPath: parentRelPath(target.relPath) ?? '' },
        });
        return;
      case 'sendToSession': {
        const editingOtherMessage = Boolean(queueEditingRef.current || messageEditingRef.current);
        if (editingOtherMessage) {
          const next = appendPathToComposerDocument(composerDocumentRef.current, (target.scope ? null : target.relPath) ?? target.absPath, target.kind === 'directory' ? 'dir' : 'file');
          if (next !== composerDocumentRef.current) applyComposerDocument(next, { persist: false });
          composerInputRef.current?.applyDocumentAndSetSelectionToEnd(composerDocumentRef.current);
          setChipMenuTarget(null);
          return;
        }
        const canSyncDraft = !editingOtherMessage
          && isComposerDraftResidentSync(sessionId)
          && (readComposerDraftSync(sessionId) ?? '') === draftRef.current
          && (!deviceId || (Boolean(syncedComposerDraftRef.current?.hydrated) && isSyncedComposerDraftObserved(deviceId, sessionId)));
        const persistOptions = canSyncDraft ? undefined : { persist: false };
        const merged = mergePathIntoComposerDraft(
          sessionId,
          (target.scope ? null : target.relPath) ?? target.absPath,
          target.kind === 'directory' ? 'dir' : 'file',
          editingOtherMessage ? undefined : deviceId,
        );
        const mergedDocument = readComposerDocumentDraftSync(sessionId);
        if (mergedDocument) {
          applyComposerDocument(mergedDocument, persistOptions);
          composerInputRef.current?.applyDocumentAndSetSelectionToEnd(mergedDocument);
        } else {
          applyComposerDraft(merged, persistOptions);
          composerInputRef.current?.applyDocumentAndSetSelectionToEnd(composerDocumentRef.current);
        }
        setChipMenuTarget(null);
        return;
      }
      case 'copyPath':
        setChipMenuTarget(null);
        void Clipboard.setStringAsync(target.absPath).then(
          (ok) => {
            if (ok === false) Alert.alert(t('message.renderer.copyPathFailed'));
            else showTransientNotice(t('message.renderer.copiedPath'));
          },
          () => Alert.alert(t('message.renderer.copyPathFailed')),
        );
        return;
      case 'share':
        void shareChipFile(target);
        return;
    }
  }, [applyComposerDocument, applyComposerDraft, deviceId, deviceName, openChatPathTarget, router, sessionId, shareChipFile, showTransientNotice, t]);
  handleChipMenuActionRef.current = handleChipMenuAction;

  const { patchSession: patchSessionFromList } = useSessionListActions({ preferredRpcDeviceId: deviceId });
  const patchSessionMeta = (
    patch: Parameters<typeof maker.patchSessionMeta>[1],
    prepare?: (isCurrent: () => boolean) => Promise<boolean>,
  ) => {
    const session = currentSession;
    if (!deviceId || !session) return;
    if (patch.status === 'archived' || patch.status === 'deleted') {
      const isCurrent = () => sessionSubscriptionIdentityRef.current === sessionSubscriptionIdentity;
      if (!isCurrent()) return;
      const advanceAfterRemoval = prepareSessionRemovalAdvance?.({
        sessionId,
        deviceId,
        source: session.source,
      }, { includeArchived: session.status === 'archived', onNoNext: goBackToHome });
      return patchSessionFromList(
        session,
        patch,
        patch.status === 'archived' ? async (isLatest) => {
          const canConfirm = () => isCurrent() && isLatest();
          return canConfirm() && (await (prepare?.(canConfirm) ?? true)) && canConfirm();
        } : undefined,
        advanceAfterRemoval ? undefined : () => { if (isCurrent()) goBackToHome(); },
        advanceAfterRemoval?.commit,
        advanceAfterRemoval?.cancel,
      ).catch((err: unknown) => {
        if (patch.status === 'deleted' && isRemoteSessionDeletionUnknown(err)) Alert.alert(t('session.screen.deleteUnconfirmed'));
        else Alert.alert(t('session.screen.operationFailed'), humanizeRemoteError(err));
      });
    }
    const { rpcDeviceId, shardId } = resolveSessionWriteDevices(sessionId, session, deviceId)
      ?? { rpcDeviceId: deviceId, shardId: deviceId };
    const cacheOwner = getMobileAuthOwner();
    const cacheScopeKey = cacheOwner.accountKey
      ? getHomeDeviceDirectoryScopeKey(cacheOwner.accountKey)
      : cacheOwner.accountId;
    const fields = Object.keys(patch);
    const write = sessionMetaWriteGuard.begin(sessionId, writeGuardFields(patch));
    remoteSessionStore.applySessionPatch(shardId, sessionId, patch as Partial<RemoteSession>);
    const releasePending = sessionPendingWrites.track(sessionId, fields);
    void (async () => {
      try {
        const updated = await withNewSessionCreationRemoval(sessionId, rpcDeviceId, patch.status,
          () => sessionMetaWriteQueue.enqueue(sessionId, fields, () => retryPatchWhileLatest(
          write.isLatest,
          (assertStillLatest) => invoke<RemoteSession>(
            rpcDeviceId,
            'local-db:sessions:patch-meta',
            [sessionId, patch],
            { preSend: assertStillLatest },
          ),
        ).then(confirmed => {
          if (confirmed && patch.status === 'active') {
            void cacheConfirmedHomeSessionStatus(cacheOwner.accountId, shardId, sessionId, confirmed,
              () => isMobileAuthOwnerCurrent(cacheOwner), cacheScopeKey);
          }
          return confirmed;
        })), write.isLatest);
        if (updated && write.isLatest()) {
          const currentUpdatedAt = remoteSessionStore.getSessions()
            .find((s) => s.id === sessionId)?.updatedAt ?? null;
          const settled = pickWriteFields(updated, fields, currentUpdatedAt);
          remoteSessionStore.applySessionPatch(shardId, sessionId, settled);
          if (sessionPendingWrites.consumeMaskedPush(sessionId, fields)) {
            remoteSessionStore.requestReseed(shardId);
          }
        }
      } catch (err) {
        if (write.isLatest()) {
          if (fields.includes('status') && isExplicitRemoteNotFoundError(err)) {
            if (sessionSubscriptionIdentityRef.current !== sessionSubscriptionIdentity) {
              remoteSessionStore.applySessionPatch(shardId, sessionId, { status: 'deleted' });
              return;
            }
            const advanceAfterOrphanRemoval = prepareSessionRemovalAdvance?.({
              sessionId,
              deviceId,
              source: session.source,
            }, { includeArchived: session.status === 'archived', onNoNext: goBackToHome });
            try {
              remoteSessionStore.applySessionPatch(shardId, sessionId, { status: 'deleted' });
            } finally {
              if (advanceAfterOrphanRemoval) advanceAfterOrphanRemoval.commit();
              else goBackToHome();
            }
            return;
          }
          if (fields.includes('status')) {
            releasePending();
            const shardName = remoteSessionStore.getSessions()
              .find((s) => s.deviceLinkDeviceId === shardId)?.deviceLinkDeviceName
              ?? session.deviceLinkDeviceName
              ?? shardId;
            remoteSessionStore.upsertDeviceSession(shardId, shardName, session);
          } else {
            const currentUpdatedAt = remoteSessionStore.getSessions()
              .find((s) => s.id === sessionId)?.updatedAt ?? null;
            remoteSessionStore.applySessionPatch(
              shardId,
              sessionId,
              pickWriteFields(session, fields, currentUpdatedAt),
            );
          }
        }
        remoteSessionStore.requestReseed(shardId);
        Alert.alert(t('session.screen.operationFailed'), humanizeRemoteError(err));
      } finally {
        releasePending();
      }
    })();
  };

  const canCloseCurrentSideChat = !!currentSession
    && !sessionManagedByHost
    && !currentSession.remoteHostId
    && !isSharedTaskPeer(deviceId)
    && currentSession.source === 'side-chat'
    && !currentSession.sideChatPromoted
    && !!currentSession.parentSessionId;

  const confirmSideChatClose = useCallback((
    kind: SideChatCloseConfirmKind,
    onConfirmed?: () => void,
  ): Promise<boolean> => new Promise((resolve) => {
    const isPromoted = kind === 'promoted' || kind === 'promoted-running';
    const title = t(isPromoted ? 'session.sideChat.closePromotedTitle' : 'session.sideChat.closeConfirmTitle');
    const body = t(
      kind === 'promoted-running'
        ? 'session.sideChat.closePromotedRunningBody'
        : kind === 'promoted'
          ? 'session.sideChat.closePromotedBody'
          : kind === 'pending'
            ? 'session.sideChat.closePendingBody'
            : 'session.sideChat.closeConfirmBody',
    );
    const confirmLabel = t(isPromoted ? 'session.sideChat.closePromotedAction' : 'session.sideChat.closeConfirmAction');
    let settled = false;
    const finish = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      if (accepted) onConfirmed?.();
      resolve(accepted);
    };
    Alert.alert(title, body, [
      { text: t('session.common.cancel'), style: 'cancel', onPress: () => finish(false) },
      { text: confirmLabel, style: 'destructive', onPress: () => finish(true) },
    ], { cancelable: true, onDismiss: () => finish(false) });
  }), [t]);

  const closeSideChatSession = async (
    row: RemoteSession,
    options?: {
      onConfirmed?: () => void;
      deferCommit?: (commit: () => void) => void;
    },
  ): Promise<SideChatCloseOutcome> => {
    const parentId = row.parentSessionId;
    if (!deviceId || !parentId || sideChatClosingIdsRef.current.has(row.id)) return 'cancelled';
    const owner = getMobileAuthOwner();
    const isCurrent = () => isMobileAuthOwnerCurrent(owner);
    const isClosingCurrent = row.id === sessionId;
    const targetIdentity = sessionSubscriptionIdentity;
    const { rpcDeviceId, shardId } = resolveSessionWriteDevices(row.id, row, deviceId)
      ?? { rpcDeviceId: deviceId, shardId: deviceId };
    const deferCommit = options?.deferCommit;
    sideChatClosingIdsRef.current.add(row.id);
    if (isClosingCurrent) setSideChatClosing(true);
    const finishClosing = () => {
      sideChatClosingIdsRef.current.delete(row.id);
      if (isClosingCurrent && sessionSubscriptionIdentityRef.current === targetIdentity) {
        setSideChatClosing(false);
      }
    };
    let commitDeferred = false;
    let confirmedNotified = false;
    const notifyConfirmed = () => {
      if (confirmedNotified) return;
      confirmedNotified = true;
      options?.onConfirmed?.();
    };
    try {
      return await closeMobileSideChat({
        row,
        parentId,
        shardId,
        maker,
        readLocalSession: (targetId) => readSideChatCreationSession(targetId, [deviceId, shardId]),
        invokePatchMeta: (targetId, patch) => invoke<RemoteSession>(
          rpcDeviceId,
          'local-db:sessions:patch-meta',
          [targetId, patch],
        ),
        confirm: (kind) => confirmSideChatClose(kind, notifyConfirmed),
        isCurrent,
        deferCommit: deferCommit && ((commit) => {
          deferCommit(() => {
            try { commit(); } finally { finishClosing(); }
          });
          commitDeferred = true;
        }),
        cancelOutbox: async (targetId, targetShardId) => {
          await cancelSideChatOutboxRecords(targetId, deviceId);
          if (targetShardId !== deviceId) {
            await cancelSideChatOutboxRecords(targetId, targetShardId);
          }
        },
        discardPending: async (child, targetShardId, discardOpts) => {
          await Promise.all((targetShardId === deviceId ? [deviceId] : [deviceId, targetShardId])
            .map((targetDeviceId) => discardPendingSideChat(child, targetDeviceId, discardOpts)));
        },
        removePendingId: async (targetShardId, targetParentId, targetChildId) => {
          await removePendingSideChatId(deviceId, targetParentId, targetChildId);
          if (targetShardId !== deviceId) {
            await removePendingSideChatId(targetShardId, targetParentId, targetChildId);
          }
        },
        clearDraft: (targetId) => {
          clearComposerDraft(targetId);
          clearQuotes(targetId);
        },
        applyClosedStatus: (targetShardId, targetSessionId, status) => {
          const stillOnTarget = isClosingCurrent
            && sessionSubscriptionIdentityRef.current === targetIdentity;
          const advance = stillOnTarget ? prepareSessionRemovalAdvance({
            sessionId: targetSessionId,
            deviceId,
            source: row.source,
          }, {
            returnToParent: () => router.dismissTo({
              pathname: '/sessions/[sessionId]',
              params: { sessionId: parentId, deviceId, deviceName },
            }),
          }) : null;
          remoteSessionStore.applySessionPatch(targetShardId, targetSessionId, { status });
          advance?.commit();
        },
      });
    } finally {
      if (!commitDeferred) finishClosing();
    }
  };

  const closeCurrentSideChat = (onConfirmed?: () => void) => {
    if (!currentSession || !canCloseCurrentSideChat) return;
    const owner = getMobileAuthOwner();
    void closeSideChatSession(currentSession, onConfirmed ? { onConfirmed } : undefined).catch(() => {
      if (isMobileAuthOwnerCurrent(owner)) {
        Alert.alert(t('session.screen.operationFailed'), t('session.sideChat.closeFailed'));
      }
    });
  };

  const archiveFromCard = () => {
    void patchSessionMeta({ status: 'archived' }, async (isCurrent) => {
      const names = deviceId
        ? await loadActiveBoundScheduleNames({
            deviceId,
            invoke,
            sessionId,
            source: sessionSourceForSchedule,
            orcaRole: currentSession?.orcaRole,
          })
        : [];
      return isCurrent() && confirmArchiveWithSchedules(t, names);
    });
  };
  useTaskAutoArchive({
    session: currentSession?.id === sessionId ? currentSession : null,
    deviceId,
    invoke,
    enabled: !sessionManagedByHost && currentSession?.orcaRole !== 'worker'
      && currentSession?.source !== 'bot' && currentSession?.source !== 'side-chat',
    historyLoaded: readAckSyncedKey === `${sessionId}:${connectionEpoch}`,
    messages,
    archive: archiveFromCard,
    patchSession: patchSessionFromList,
  });

  const previewRewindAtMessage = useCallback(async (clientId: string, draft: MobileMessageDraft) => {
    if (messageActionBusy) return;
    const seq = ++rewindRequestSeqRef.current;
    setMessageActionBusy({ clientId, kind: 'rewind' });
    setError(null);
    setRewindState({
      kind: 'loading',
      clientId,
      draftText: draft.text,
      draftQuotes: draft.quotes,
      draftDocument: draft.document,
      ...(draft.orderedBody ? { draftOrderedBody: draft.orderedBody } : {}),
    });
    try {
      const preview = await maker.rewindPreview(sessionId, clientId);
      if (rewindRequestSeqRef.current !== seq) return;
      setRewindState(buildRewindPreviewState(
        clientId,
        draft.text,
        preview,
        draft.quotes,
        draft.orderedBody,
        draft.document,
      ));
    } catch (err) {
      if (rewindRequestSeqRef.current !== seq) return;
      setRewindState({
        kind: 'error',
        clientId,
        draftText: draft.text,
        draftQuotes: draft.quotes,
        draftDocument: draft.document,
        ...(draft.orderedBody ? { draftOrderedBody: draft.orderedBody } : {}),
        errorText: formatRemoteError(err),
      });
    } finally {
      if (rewindRequestSeqRef.current === seq) setMessageActionBusy(null);
    }
  }, [maker, messageActionBusy, sessionId]);


  const forkRecovery = useForkRecovery({
    scope: JSON.stringify([accountControlScope, sessionId, currentSession?.clearedAt]), sessionId, maker,
    storageScope: JSON.stringify([deviceId, sessionId]),
    setPickerOpen: setForkModelPickerOpen,
    onBusy: clientId => {
      setMessageActionBusy(clientId ? { clientId, kind: 'fork' } : null);
      if (clientId) setError(null);
    },
    onError: setError,
    onComplete: (forked, draft, outcome) => {
      if (!deviceId) return;
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, forked);
      const forkDocument = draft?.document ?? migrateLegacyComposerDraft(
        draft?.text,
        draft?.quotes ?? [],
        draft?.orderedBody,
      );
      saveComposerDocumentDraft(forked.id, forkDocument);
      saveComposerDraft(forked.id, composerDocumentProjectedText(forkDocument));
      clearQuotes(forked.id);
      if (outcome) Alert.alert(t(outcome === 'native' ? 'session.forkRecovery.nativeSuccess' : 'session.forkRecovery.handoffSuccess'));
      pushSessionDrillDown(router, { sessionId: forked.id, deviceId, deviceName });
    },
  });
  const performForkAtMessage = useCallback(async (clientId: string, draft?: MobileMessageDraft) => {
    if (!deviceId || messageActionBusy) return;
    await forkRecovery.run(clientId, draft);
  }, [deviceId, messageActionBusy, forkRecovery]);

  const pickForkModelGroup = useCallback(async (
    id: string,
    overrides?: { effort?: string; fast?: boolean | 'ultrafast' },
  ): Promise<boolean> => {
    const resolved = await resolveHostModelGroup(
      maker,
      id,
      overrides ? { effort: overrides.effort || undefined, fastMode: overrides.fast } : undefined,
    );
    if (!resolved || resolved.outcome !== 'routed') {
      Alert.alert(t('models.modelGroups.picker.chooseUnavailable', { name: resolved?.groupName ?? '' }));
      return false;
    }
    const { route } = resolved;
    const agentKind = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
    return forkRecovery.pick({
      agentKind,
      model: agentKind === 'acp' ? (route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : route.model,
      providerId: route.providerId,
      agentDeviceId: route.agentDeviceId ?? null,
      effort: route.effort ?? overrides?.effort ?? '',
      fastMode: agentKind === 'acp' ? false : (route.fastMode ?? overrides?.fast ?? false),
    });
  }, [forkRecovery, maker, t]);
  const forkModelGroupExtra = useMemo(() => ({
    sourceRoutesPayload: sessionHostModelGroupsPayload,
    unsupported: sessionHostModelGroupsUnsupported,
    activeRouteId: null,
    onPickMerged: (routeId: string, config: { effort?: string; fast?: boolean | 'ultrafast' }) =>
      pickForkModelGroup(routeId, { effort: config.effort, fast: config.fast }),
  }), [pickForkModelGroup, sessionHostModelGroupsPayload, sessionHostModelGroupsUnsupported]);
  const forkModelGroupOptions = useHostModelGroupPickerOptions(
    sessionHostModelGroups,
    null,
    (id) => pickForkModelGroup(id),
    t,
    forkModelGroupExtra,
  );
  useEffect(() => {
    if (!failedCreationRecord && pendingCreationModelPickerOpen) {
      setPendingCreationModelPickerOpen(false);
    }
  }, [failedCreationRecord, pendingCreationModelPickerOpen]);
  const probeFailedOutboxCreationForEdit = useCallback(async (record: DurableOutboxRecord, probeWorktree = false) => {
    const owner = getMobileAuthOwner();
    const current = () => isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId
      && getCurrentMobileOutboxRecords().includes(record) && !record.cancelRequested
      && !isDurableCreationDraft(record) && !isDurableOutboxCreationHeld(sessionId);
    if (!current()) return false;
    if (record.creation?.hostCreateStarted || (probeWorktree && !canDiscardUncreatedSession(record))) {
      const claim = await probeExactRemoteSessionClaim(sessionId, maker.getSession);
      if (!current()) return false;
      if (claim === 'deleted') {
        const worktree = record.creation?.worktree;
        await mobileDurableOutbox.update(record, deletedSessionCreationDraft(record));
        if (isMobileAuthOwnerCurrent(owner) && worktree?.worktreeAccountId && worktree.recoveryKey) {
          await forgetPendingPrecreatedWorktree(worktree.worktreeAccountId, {
            sessionId,
            recoveryKey: worktree.recoveryKey,
            ...(worktree.createdAt !== undefined ? { createdAt: worktree.createdAt } : {}),
          }).catch(() => undefined);
        }
        return false;
      }
      if (claim === 'claimed') {
        if (isReturningOutboxCreationToEdit(record)) {
          await mobileDurableOutbox.update(record, { state: 'queued', suspended: false, error: undefined });
        } else {
          retryStoredOutboxItem(record.item.clientId);
        }
        return false;
      }
    }
    return true;
  }, [maker, retryStoredOutboxItem, sessionId]);
  const applyPendingCreationModelUpdate = useCallback(async (
    buildPatch: (record: DurableOutboxRecord) => {
      draft: NewSessionDraft;
      modelRoute?: DurableCreationModelRouteIntent;
      permissionModeAtSend?: string;
      sessionPatch: Partial<RemoteSession>;
    },
  ): Promise<boolean> => {
    const owner = getMobileAuthOwner();
    const target = getCurrentMobileOutboxRecords().find(
      (entry) => entry.deviceId === deviceId && entry.item.sessionId === sessionId
        && entry.state === 'failed' && hasUncreatedHostSession(entry) && entry.creation,
    );
    if (!target?.creation) {
      setPendingCreationModelPickerOpen(false);
      return false;
    }
    try {
      if (isReturningOutboxCreationToEdit(target) || !await probeFailedOutboxCreationForEdit(target) || isDurableOutboxCreationHeld(sessionId)) return false;
      const { draft: nextDraft, modelRoute, permissionModeAtSend, sessionPatch } = buildPatch(target);
      const patch = retryCreationPatch(target, {
        ...target.creation,
        draft: {
          ...nextDraft,
          modelGroup: modelRoute && !modelRoute.isSourceRoute
            ? nextDraft.modelGroup?.id === modelRoute.routeId ? nextDraft.modelGroup : { id: modelRoute.routeId }
            : undefined,
        },
        modelRoute,
      });
      if (!patch) return false;
      await mobileDurableOutbox.update(target, {
        ...patch,
        ...(permissionModeAtSend !== undefined
          ? { item: { ...target.item, permissionModeAtSend } }
          : {}),
      });
      if (!isMobileAuthOwnerCurrent(owner)) return false;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionPatch);
      setPendingCreationModelPickerOpen(false);
      return true;
    } catch (err) {
      if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) {
        setError(formatRemoteError(err));
      }
      return false;
    }
  }, [probeFailedOutboxCreationForEdit, deviceId, sessionId]);
  const pickPendingCreationModelGroup = useCallback(async (
    id: string,
    isSourceRoute: boolean,
    overrides?: { effort?: string; fast?: boolean | 'ultrafast' },
  ): Promise<boolean> => applyPendingCreationModelUpdate((record) => {
    const previousDraft = record.creation!.draft;
    const baseDraft = applyPluginEnginePick(previousDraft, null);
    const permissionMode = previousDraft.pluginEngine
      ? resolvePermissionModeForNewSessionAgent(baseDraft.agentKind, previousDraft.pluginEngine.permissionMode)
      : baseDraft.permissionMode;
    const nextDraft: NewSessionDraft = {
      ...baseDraft,
      permissionMode,
      ...(overrides?.effort !== undefined ? { effort: overrides.effort } : {}),
      ...(overrides?.fast !== undefined ? { fastMode: overrides.fast } : {}),
    };
    return {
      draft: nextDraft,
      modelRoute: {
        routeId: id,
        isSourceRoute,
        keptModelName: baseDraft.model,
        ...(!isSourceRoute && overrides?.effort ? { taskEffort: overrides.effort } : {}),
        resolved: false,
      },
      permissionModeAtSend: permissionMode,
      sessionPatch: {
        agentKind: nextDraft.agentKind === 'claude-code' ? 'cc' : nextDraft.agentKind,
        model: nextDraft.model,
        providerId: nextDraft.providerId ?? null,
        agentDeviceId: nextDraft.agentDeviceId ?? undefined,
        effort: nextDraft.effort,
        fastMode: nextDraft.fastMode,
        permissionMode,
      },
    };
  }), [applyPendingCreationModelUpdate]);
  const pendingCreationModelGroupExtra = useMemo(() => ({
    sourceRoutesPayload: sessionHostModelGroupsPayload,
    unsupported: sessionHostModelGroupsUnsupported,
    activeRouteId: failedCreationRecord?.creation?.modelRoute?.routeId ?? null,
    onPickMerged: (routeId: string, config: { effort?: string; fast?: boolean | 'ultrafast' }) =>
      pickPendingCreationModelGroup(routeId, true, { effort: config.effort, fast: config.fast }),
  }), [failedCreationRecord?.creation?.modelRoute?.routeId, pickPendingCreationModelGroup, sessionHostModelGroupsPayload, sessionHostModelGroupsUnsupported]);
  const pendingCreationModelGroupOptions = useHostModelGroupPickerOptions(
    sessionHostModelGroups,
    failedCreationRecord?.creation?.modelRoute?.routeId ?? null,
    (id) => pickPendingCreationModelGroup(id, false),
    t,
    pendingCreationModelGroupExtra,
  );
  const useProjectFolderForFailedCreation = useCallback(async () => {
    const owner = getMobileAuthOwner();
    const target = getCurrentMobileOutboxRecords().find(
      (entry) => entry.deviceId === deviceId && entry.item.sessionId === sessionId
        && entry.state === 'failed' && hasUncreatedHostSession(entry) && entry.creation?.worktree,
    );
    if (!target?.creation?.worktree) return;
    const baseDir = target.creation.worktree.workingDir;
    try {
      if (isReturningOutboxCreationToEdit(target) || !await probeFailedOutboxCreationForEdit(target) || isDurableOutboxCreationHeld(sessionId)) return;
      const patch = retryCreationPatch(target, {
        ...target.creation,
        draft: { ...target.creation.draft, workingDir: baseDir },
        originalWorkingDir: undefined,
        worktree: { ...target.creation.worktree, fallbackToBaseDir: true },
      });
      if (!patch) return;
      await mobileDurableOutbox.update(target, patch);
      if (!isMobileAuthOwnerCurrent(owner)) return;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, {
        workingDir: baseDir,
        projectDir: undefined,
      });
    } catch (err) {
      if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) {
        setError(formatRemoteError(err));
      }
    }
  }, [probeFailedOutboxCreationForEdit, deviceId, sessionId]);
  const returnFailedOutboxCreationToEdit = useCallback(async () => {
    const owner = getMobileAuthOwner();
    const target = getCurrentMobileOutboxRecords().find(
      (entry) => entry.deviceId === deviceId && entry.item.sessionId === sessionId
        && entry.state === 'failed' && hasUncreatedHostSession(entry) && entry.creation,
    );
    if (!target?.creation) return;
    let release: (() => void) | undefined;
    try {
      if (!await probeFailedOutboxCreationForEdit(target, true) || isDurableOutboxCreationHeld(sessionId)) return;
      release = holdDurableOutboxCreation(sessionId);
      const worktree = target.creation.worktree;
      let current = target;
      if (worktree && (worktree.createStarted || worktree.createdPath)) {
        if (!target.suspended) {
          current = await mobileDurableOutbox.update(target, {
            suspended: true,
            creation: { ...target.creation, needsHostCreation: true },
          });
        }
        if (!isMobileAuthOwnerCurrent(owner)) return;
        const ack = await maker.worktree.discardPrecreated({ sessionId, recoveryKey: worktree.recoveryKey });
        if (!parseDiscardPrecreatedAck(ack)) throw new Error(t('session.new.worktreeCleanupPending'));
      }
      if (worktree?.worktreeAccountId) {
        await forgetPendingPrecreatedWorktree(worktree.worktreeAccountId, {
          sessionId,
          recoveryKey: worktree.recoveryKey,
          ...(worktree.createdAt !== undefined ? { createdAt: worktree.createdAt } : {}),
        });
      }
      if (!isMobileAuthOwnerCurrent(owner)) return;
      const restoredWorkingDir = worktree?.workingDir ?? target.creation.originalWorkingDir ?? target.creation.draft.workingDir;
      const message = humanizeOutboxFailureError(target.error, deviceName)
        || t('session.screen.createFailedDefault');
      await mobileDurableOutbox.update(current, {
        suspended: true,
        state: 'failed',
        error: target.error || t('session.screen.firstMessageNotSent'),
        creation: {
          ...target.creation,
          draft: { ...target.creation.draft, workingDir: restoredWorkingDir },
          originalWorkingDir: undefined,
          worktree: worktree ? { ...worktree, createStarted: false, createdPath: undefined } : undefined,
          needsHostCreation: undefined,
          hostCreateStarted: undefined,
          failureKind: undefined,
          editReady: true,
        },
      });
      if (!isMobileAuthOwnerCurrent(owner)) return;
      await mergeNewSessionEditFollowUps(sessionId, deviceId, auth.getAccessToken);
      if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId) return;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, { status: 'deleted' });
      remoteSessionStore.setInputProjectionOptimistically(sessionId, null);
      remoteSessionStore.clearPendingTitlePreview(sessionId);
      router.replace({
        pathname: '/sessions/new',
        params: {
          deviceId,
          deviceName,
          recoverySessionId: sessionId,
          ...(params.sessionEntry === 'drillDown' ? { sessionEntry: 'drillDown' } : {}),
          creationError: message,
        },
      });
    } catch (err) {
      if (isMobileAuthOwnerCurrent(owner) && outboxSessionAliveRef.current === sessionId) {
        setError(formatRemoteError(err));
      }
    } finally {
      release?.();
    }
  }, [auth.getAccessToken, probeFailedOutboxCreationForEdit, deviceId, deviceName, maker, params.sessionEntry, router, sessionId, t]);

  const forkAtMessage = useCallback((clientId: string, draft?: MobileMessageDraft) => {
    if (!deviceId || messageActionBusy) return;
    Alert.alert(
      t('session.screen.forkConfirmTitle'),
      t('session.screen.forkConfirmDescription'),
      [
        { text: t('session.screen.forkCancel'), style: 'cancel' },
        {
          text: t('session.screen.forkConfirm'),
          onPress: () => void performForkAtMessage(clientId, draft),
        },
      ],
    );
  }, [deviceId, messageActionBusy, performForkAtMessage, t]);

  const historyRecoveryError = inputProjection.error ?? (tailBannerState?.kind === 'error-tail'
    ? (tailBannerState.rawError ?? tailBannerState.text)
      : '');
  const canRecoverHistory = !isSharedTaskPeer(deviceId) && canUseRemoteSessionControls &&
    !queueAvailabilityReason && !messageActionBusy && !tailBannerBusy && !queueBusy &&
    Boolean(currentSession?.sdkSessionId) && canOfferCodexHistoryRecovery({
      message: historyRecoveryError, agentKind: sessionAgentKind,
      remoteHostId: currentSession?.remoteHostId, agentDeviceId: currentSession?.agentDeviceId,
      running: isSessionStreaming || remoteSessionRunning,
    });
  const recoverReadableHistory = useCallback(async () => {
    if (!canRecoverHistory || !deviceId) return;
    const recovery = beginHistoryRecovery();
    if (!recovery) return;
    try {
      const forked = await maker.forkStripEncrypted(sessionId);
      if (!recovery.isCurrent() || !navigation.isFocused()) return;
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, forked);
      pushSessionDrillDown(router, { sessionId: forked.id, deviceId, deviceName });
    } catch (err) {
      if (recovery.isCurrent() && navigation.isFocused()) {
        setError(formatRemoteError(err));
      }
    } finally {
      recovery.release();
    }
  }, [beginHistoryRecovery, canRecoverHistory, deviceId, deviceName, maker, navigation, router, sessionId]);

  const openForkOrigin = useCallback(() => {
    const parentSessionId = currentSession?.parentSessionId;
    const forkedAtMessageId = currentSession?.forkedAtMessageId;
    if (!deviceId || !parentSessionId || !forkedAtMessageId) return;
    pushSessionDrillDown(router, {
      sessionId: parentSessionId,
      deviceId,
      deviceName,
      focusClientId: forkedAtMessageId,
      focusRequestKey: String(Date.now()),
    });
  }, [
    currentSession?.forkedAtMessageId,
    currentSession?.parentSessionId,
    deviceId,
    deviceName,
    router,
  ]);

  const openOriginSession = useCallback((originSessionId: string, focusClientId?: string) => {
    if (isSharedTaskPeer(deviceId)) return;
    const target = resolveOrcaSourceSessionTarget(originSessionId, deviceId, collab.team.workers);
    const targetDeviceId = target?.deviceId ?? deviceId;
    if (!target || !targetDeviceId) return;
    if (target.sessionId === sessionId && targetDeviceId === deviceId) {
      if (focusClientId) {
        router.setParams({
          focusClientId,
          focusRequestKey: String(Date.now()),
        });
      }
      return;
    }
    const targetDevice = remoteSessionStore.getDeviceIdentity().find((item) => item.deviceId === targetDeviceId);
    pushSessionDrillDown(router, {
      sessionId: target.sessionId,
      deviceId: targetDeviceId,
      deviceName: targetDevice?.name ?? (targetDeviceId === deviceId ? deviceName : targetDeviceId),
      ...(focusClientId
        ? {
            focusClientId,
            focusRequestKey: String(Date.now()),
          }
        : {}),
    });
  }, [collab.team.workers, deviceId, deviceName, router, sessionId]);

  const openOrcaWorker = useCallback((workerSessionId: string) => {
    const worker = collab.team.workers.find(item => item.sessionId === workerSessionId);
    if (worker) collab.openWorker(worker);
    else openOriginSession(workerSessionId);
  }, [collab.team.workers, collab.openWorker, openOriginSession]);

  const openSourceGroup = useCallback((group: { groupId: string; messageId?: string; threadRootId?: string }) => {
    if (isSharedTaskPeer(deviceId)) return;
    const id = group.groupId.trim();
    if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return;
    const uuidRe = /^[0-9a-f-]{36}$/i;
    const messageId = group.messageId?.trim();
    const validMessageId = messageId && uuidRe.test(messageId) ? messageId : undefined;
    const threadRootId = group.threadRootId?.trim();
    const validThreadRootId = validMessageId && threadRootId && uuidRe.test(threadRootId) ? threadRootId : undefined;
    const route = botGroupRoute({ deviceId: '', deviceName: '' }, id, 'drillDown');
    router.push({
      ...route,
      params: {
        ...route.params,
        ...(validMessageId ? { messageId: validMessageId } : {}),
        ...(validThreadRootId ? { threadRootId: validThreadRootId } : {}),
      },
    });
  }, [deviceId, router]);

  const openSourceDevice = useCallback((sourceDeviceId: string) => {
    if (isSourceDeviceRemoved(sourceDeviceId, remoteSessionStore.getDeviceIdentity())) {
      Alert.alert(t('message.renderer.sourceDeviceRemoved'));
      return;
    }
    router.push({
      pathname: '/devices/manage/[deviceId]',
      params: { deviceId: sourceDeviceId },
    });
  }, [router, t]);

  const openSessionLink = useCallback((url: string) => {
    const target = parseSessionDeepLinkUrl(url);
    if (!target) return;
    const sharedPeer = isSharedTaskPeer(target.deviceId) ? target.deviceId : null;
    if (target.sessionId === sessionId && (!sharedPeer || sharedPeer === deviceId)) {
      if (target.messageClientId) {
        router.setParams({
          focusClientId: target.messageClientId,
          focusRequestKey: String(Date.now()),
        });
      }
      return;
    }
    const targetSession = remoteSessionStore.getSessions().find((item) =>
      item.id === target.sessionId && (!sharedPeer || item.deviceLinkDeviceId === sharedPeer));
    const targetDeviceId = resolveSessionLinkDeviceId({
      listedDeviceId: targetSession?.canonicalDeviceId
        ?? targetSession?.deviceLinkDeviceId
        ?? remoteSessionStore.getSessionDeviceId(target.sessionId),
      linkedDeviceId: target.deviceId,
      currentDeviceId: deviceId,
    });
    if (!targetDeviceId) {
      setError(t('session.screen.sessionDeviceNotFound'));
      return;
    }
    pushSessionDrillDown(router, {
      sessionId: target.sessionId,
      deviceId: targetDeviceId,
      deviceName: targetSession?.deviceLinkDeviceName
        ?? (targetDeviceId === deviceId ? deviceName : undefined)
        ?? (sharedPeer ? t('sharedTask.hostDevice') : targetDeviceId),
      ...(target.messageClientId
        ? {
            focusClientId: target.messageClientId,
            focusRequestKey: String(Date.now()),
          }
        : {}),
    });
  }, [deviceId, deviceName, router, sessionId, setError, t]);

  const copyMessageLink = useStableCallback((clientId: string) => {
    if (!sessionId) return;
    void copyMessageText(buildMobileSessionMessageDeepLink(sessionId, clientId, { session: currentSession, deviceId }));
  });

  const resolvePastedSessionLinkLabel = useCallback(async (href: string) => {
    const target = parseSessionDeepLinkUrl(href);
    if (!target) return null;
    const sharedPeer = isSharedTaskPeer(target.deviceId) ? target.deviceId : null;
    const targetSession = remoteSessionStore.getSessions().find((item) =>
      item.id === target.sessionId && (!sharedPeer || item.deviceLinkDeviceId === sharedPeer));
    const targetDeviceId = resolveSessionLinkDeviceId({
      listedDeviceId: targetSession?.canonicalDeviceId
        ?? targetSession?.deviceLinkDeviceId
        ?? remoteSessionStore.getSessionDeviceId(target.sessionId),
      linkedDeviceId: target.deviceId,
      currentDeviceId: deviceId,
    });
    const targetMaker = targetDeviceId
      ? targetDeviceId === deviceId
          ? maker
          : createMobileMakerTransport({ deviceId: targetDeviceId, invoke })
      : null;

    try {
      if (target.messageClientId) {
        let targetMessage = remoteSessionStore.getMessages(target.sessionId).find((message) =>
                message.clientId === target.messageClientId || message.id === target.messageClientId,
            );
        if (!targetMessage && targetMaker && targetDeviceId) {
          await openLink(targetDeviceId);
          const around = await targetMaker.aroundMessagesByClientId(
            target.sessionId,
            target.messageClientId,
            { radius: 1 },
          );
          targetMessage = around.find((message) =>
                message.clientId === target.messageClientId || message.id === target.messageClientId,
            );
        }
        const text = targetMessage ? mobileSessionMessageDisplayText(targetMessage) : null;
        if (!text) return null;
        const bounded = boundAgentReferenceText(text);
        return {
          label: compactSessionMessageLabel(text),
          agentText: bounded.text,
          ...(bounded.truncated ? { agentTextTruncated: true } : {}),
        };
      }

      const knownTitle = targetSession?.title?.trim();
      if (knownTitle) return { label: compactSessionMessageLabel(knownTitle) };
      if (!targetMaker || !targetDeviceId) return null;
      await openLink(targetDeviceId);
      const fresh = await targetMaker.getSession(target.sessionId);
      const title = fresh.title?.trim();
      return title ? { label: compactSessionMessageLabel(title) } : null;
    } catch {
      return null;
    }
  }, [deviceId, invoke, maker, openLink]);

  const addMessageToComposer = useStableCallback((clientId: string) => {
    if (!sessionId || !canUseComposer) return;
    const target = latestMessagesRef.current.find((message) => message.clientId === clientId || message.id === clientId,
      );
    const summary = target ? mobileSessionMessageDisplayText(target) : null;
    const bounded = summary ? boundAgentReferenceText(summary) : null;
    const node = sessionLinkComposerNode({
      href: buildMobileSessionMessageDeepLink(sessionId, clientId, { session: currentSession, deviceId }),
      label: compactSessionMessageLabel(summary ?? clientId),
      titled: true,
      ...(bounded?.text ? { agentText: bounded.text } : {}),
      ...(bounded?.truncated ? { agentTextTruncated: true } : {}),
    });
    const editor = composerInputRef.current;
    if (editor) editor.insertNode(node);
    else applyComposerDocument(appendComposerNode(composerDocumentRef.current, node));
    requestAnimationFrame(() => composerInputRef.current?.focus());
  });

  const deleteMessage = useCallback((clientId: string) => {
    if (!deviceId || messageActionBusy) return;
    Alert.alert(t('session.screen.deleteMessageTitle'), t('session.screen.deleteMessageBody'), [
      { text: t('session.common.cancel'), style: 'cancel' },
      {
        text: t('session.screen.deleteMessageAction'),
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setMessageActionBusy({ clientId, kind: 'delete' });
            setError(null);
            const deletion = remoteSessionStore.trackMessageDeletion(deviceId, sessionId, clientId);
            try {
              const result = await maker.deleteMessage(sessionId, clientId);
              const returnedClientIds = Array.isArray(result.clientIds)
                ? result.clientIds.filter((value): value is string =>
                    typeof value === 'string' && value.length > 0,
                  )
                : [];
              remoteSessionStore.removeMessages(
                sessionId,
                returnedClientIds.length > 0 ? returnedClientIds : [clientId],
                deviceId,
                ...(deletion.confirms(result.clientIds) ? [{ keepReadingPosition: true }] : []),
              );
              deletion.retain(result.clientIds);
            } catch (err) {
              deletion.release();
              if (isSessionRunningRemoteError(err)) {
                Alert.alert(t('session.screen.deleteMessageBusy'));
              } else {
                setError(formatRemoteError(err));
              }
            } finally {
              setMessageActionBusy(null);
            }
          })();
        },
      },
    ]);
  }, [deviceId, maker, messageActionBusy, sessionId]);

  const confirmRewind = useCallback(async () => {
    if (!deviceId || messageActionBusy || !isCommitReadyRewindState(rewindState)) return;
    const state = rewindState;
    const seq = ++rewindRequestSeqRef.current;
    setMessageActionBusy({ clientId: state.clientId, kind: 'rewind' });
    setError(null);
    try {
      const updated = await maker.rewindCommit(
        sessionId,
        state.clientId,
        rewindCommitBindOpts(state),
      );
      remoteSessionStore.applySessionPatch(deviceId, sessionId, updated);
      if (rewindRequestSeqRef.current !== seq) {
        remoteSessionStore.invalidateSessionMessageWindow(sessionId, deviceId);
        return;
      }
      voiceDictationMarks.clear(voiceDictationScope());
      applyComposerDocument(state.draftDocument ?? migrateLegacyComposerDraft(
        state.draftText,
        state.draftQuotes,
        state.draftOrderedBody,
      ));
      clearQuotes(sessionId);
      setRewindState({ kind: 'idle' });
      await requestSync({ reason: 'rewind-commit', replaceMessages: true });
    } catch (err) {
      if (rewindRequestSeqRef.current !== seq) return;
      setError(formatRemoteError(err));
      setRewindState({
        kind: 'error',
        clientId: state.clientId,
        draftText: state.draftText,
        draftQuotes: state.draftQuotes,
        ...(state.draftDocument ? { draftDocument: state.draftDocument } : {}),
        ...(state.draftOrderedBody ? { draftOrderedBody: state.draftOrderedBody } : {}),
        errorText: formatRemoteError(err),
      });
    } finally {
      if (rewindRequestSeqRef.current === seq) setMessageActionBusy(null);
    }
  }, [
    applyComposerDocument, deviceId, maker, messageActionBusy, requestSync, rewindState, sessionId,
    voiceDictationMarks, voiceDictationScope,
  ]);

  const pinPermissionActions = activePendingKind === 'permission' && !activePendingCollapsed;
  const expandedPendingSurface = pendingInteractionFullHeight && activePendingKind !== 'issue_confirm';
  const useDraggableAskSheet = activePendingKind === 'ask_user_question'
    && !activePendingCollapsed
    && !pendingInteractionFullHeight
    && !pinPermissionActions;
  const askSheetBounds = useMemo(() => {
    const half = Math.min(
      keyboardState.visible ? nativeShellLayout.pendingSurfaceMaxHeight : nativeShellLayout.pendingAskHalfMaxHeight,
      composerRegion.height,
    );
    const full = Math.min(
      keyboardState.visible ? nativeShellLayout.pendingSurfaceMaxHeight : nativeShellLayout.pendingSurfaceExpandedHeight,
      composerRegion.height,
    );
    return { half, full: Math.max(half, full) };
  }, [
    composerRegion.height,
    keyboardState.visible,
    nativeShellLayout.pendingAskHalfMaxHeight,
    nativeShellLayout.pendingSurfaceExpandedHeight,
    nativeShellLayout.pendingSurfaceMaxHeight,
  ]);
  const handleMessageListUserScrollBegin = useStableCallback(() => {
    cancelRouteFocusJump();
    questionReading.allowNewer();
    if (
      companionInlineInteraction
      || activePendingKind !== 'ask_user_question'
      || !activePendingRequestId
      || activePendingCollapsed
    ) {
      return;
    }
    Keyboard.dismiss();
    setPendingInteractionsCollapsed(
      sessionId,
      pendingAskRequestIds.length > 0 ? pendingAskRequestIds : [activePendingRequestId],
      true,
    );
  });
  const pendingInteractionDock = sessionOperationLayout.composerSlot === 'pending-interaction';
  const dockKeyboardFollow = Platform.OS === 'ios' && composerDock.enabled && nativeComposerFrameAvailable
    && adaptiveWindow.regions.length === 0
    && (sessionOperationLayout.composerSlot === 'editable' || pendingInteractionDock)
    && !shareSelectionActive && !isSharedTaskAccessRevoked;
  const androidKeyboardFollow = Platform.OS === 'android' && pluginScreenFocused && !inlineEditing
    && adaptiveWindow.regions.length === 0
    && (sessionOperationLayout.composerSlot === 'editable' || pendingInteractionDock)
    && !shareSelectionActive && !isSharedTaskAccessRevoked;
  const chatKeyboard = useScreenKeyboard(androidKeyboardFollow, insets.bottom);
  const renderMessageScroll = useCallback(
    (props: ScrollViewProps) => chatKeyboard
      ? <KeyboardFollowScrollView {...props} bridge={composerPullThrough} />
      : <ComposerPullThroughScrollView {...props} bridge={composerPullThrough} />,
    [chatKeyboard, composerPullThrough],
  );
  const companionHeaderShown = companionChat && !!companionResource && !shareSelectionActive;
  const headerNode = (
    <>
    <Stack.Screen options={stackGestureOptions(stackGestureEnabled)} />
    {companionHeaderShown ? (
        <>
      {horizontalSystemHeader || adaptiveWindow.barEdge !== 'none' ? null : (
            <Stack.Screen options={COMPANION_NATIVE_HEADER_OPTIONS} />
          )}
      {companionEntry.threadRootSessionId ? (
            <ChatIdentityHeader routeOwnsBackdrop nativeHeader={horizontalSystemHeader} sidebarToggle={sidebarToggle}
        testIDPrefix="companion.thread" mark={companionPortrait(32)}
        title={projectDraftSessionTitle(currentSession?.title, t('groupChat.thread.title')) || t('groupChat.thread.title')}
        subtitle={companionName} identityLabel={[t('groupChat.thread.title'), currentSession?.title].filter(Boolean).join(', ')} onBack={deferredGoBackToHome}
        accessory={currentSession?.source === 'bot' && currentSession.status === 'active' && !companionEntry.readOnly && !isSharedTaskPeer(deviceId)
          ? <CompanionThreadPin deviceId={deviceId} session={currentSession} online={companionOnline} /> : undefined} />
          ) : (
            <CompanionHeader key={`${auth.accountGeneration}:${deviceId}:${companionResource.ref.id}`}
        nativeHeader={horizontalSystemHeader}
        sidebarToggle={sidebarToggle}
        resource={companionResource} deviceId={deviceId} deviceName={deviceName} online={companionOnline} avatarOnline={companionAvatarOnline}
        topicsEnabled={companionThreadOptions.enabled} onTopicsCoverChange={setCompanionTopicsCovering}
        beginDeletion={companionEntry.beginDeletion}
        settingsRequest={companionSettingsRequest?.sessionId === sessionId ? companionSettingsRequest : undefined}
        working={!!companionWorkingLabel}
        sessionId={sessionId ?? ''}
        onSearch={() => setSearchOpen(true)}
        onBack={deferredGoBackToHome} />
          )}
    </>
      ) : (
        <SessionHeaderBar
              deviceId={deviceId}
              deviceName={deviceName}
              horizontalSystemHeader={horizontalSystemHeader}
              statusRowReserve={sharedStatusRowTrailingReserve(adaptiveWindow, nativeHeaderHeight)}
              currentSession={currentSession}
              isDeviceAccessRevoked={isDeviceAccessRevoked}
              sharedTaskEnded={isSharedTaskAccessRevoked}
              shareSelectionLeadingInset={nativeShellLayout.wideViewport
                ? Math.max(0, (detailViewport.width - nativeShellLayout.contentMaxWidth) / 2)
                : 0}
              shareSelectAllNode={shareSelectionActive ? (
                <ShareSelectAllButton busy={conversationShareBusy} shareableIds={allShareableIds} />
              ) : undefined}
              syncing={showSyncingIndicator}
              syncingImmediately={showSyncingImmediately}
              messageOnly={sessionManagedByHost}
              onBack={sessionListDrawerOverlayMounted ? closeSessionListDrawer : deferredGoBackToHome}
              noticeOverride={currentSession?.source === 'side-chat'
                ? t('session.sideChat.fromMain', { title: sideChatParent?.title || t('session.sideChat.mainTask') }) : undefined}
              onOpenSessionList={!paneLayout.persistent && wideSessionNav.enabled ? openSessionListDrawer : undefined}
              sidebarToggle={sidebarToggle}
              onNewSession={paneLayout.persistent ? handleDrawerNewSession : undefined}
              shortcuts={taskTools.header}
              onOpenSettings={() => openSessionMenu('menu')}
              onTitleDoubleTap={currentSession && !isDeviceAccessRevoked
                && sessionMenuAllowsRename(currentSession, sessionManagedByHost)
                ? () => openSessionMenu('rename')
                : undefined}
              automation={!isDeviceAccessRevoked && !isSharedTaskAccessRevoked && !sessionManagedByHost && !!deviceId && (
                currentSession?.source === 'scheduler'
                || isSessionBoundToScheduleInIndexCache(deviceId, sessionId)
              ) ? {
                label: t('devices.list.menu.groupAutomation'),
                onPress: () => {
                  guardedPush({
                    pathname: '/automations/[deviceId]',
                    params: { deviceId },
                  });
                },
              } : undefined}
              pendingCount={pending.length}
              queuePaused={(inputProjection ? isQueueEffectivelyPaused(inputProjection) : false) && visiblePendingQueue.length > 0}
              title={isDeviceAccessRevoked
                ? t('session.screen.accessRevokedShort')
                : currentSession?.source === 'side-chat' ? t('session.sideChat.title')
                :
                  projectDraftSessionTitle(currentSession?.title, t('session.menu.unnamedTitle'))
                  || currentSession?.workingDir
                  || (visibleConnectionError ? t('session.screen.sessionNotSynced') : knownDeviceName || t('session.screen.conversationFallback'))
          }
        />
      )}
    </>
  );
  const backgroundTaskCount = useSessionBackgroundTaskCount({
    enabled: Platform.OS === 'android' && liveScreensFocused && appStateActive
      && !!deviceId && !!sessionId && !isScopedPeer(deviceId)
      && remoteHistoryAvailable && !isDeviceAccessRevoked && !isDeviceUnresponsive
      && !isScheduleDetail && !companionChat && !sessionManagedByHost && !remoteSessionRunStatus.isRunning
      && !showComposerActivity && !pendingRecoveryStatus && !remoteSessionRunStatus.reconnectAttempt
      && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive
      && currentSession?.id === sessionId && !!currentSession
      && (currentSession.source == null || currentSession.source === 'desktop' || currentSession.source === 'mobile')
      && !(syncingWhileEmpty && !hasRenderedMessages),
    deviceId, sessionId, invoke, accountGeneration: auth.accountGeneration, connectionEpoch,
  });
  const renderActivity = !companionChat
    && (showComposerActivity || (pendingRecoveryStatus && (pendingRecoveryStatus.recoveryAction || !remoteSessionRunStatus.reconnectAttempt)))
    && (creationSlowPhase !== null || stoppingStatus !== null || preparationLabel !== null || !(syncingWhileEmpty && !hasRenderedMessages))
    ? (compact: boolean) => (
      <ComposerActivityStatus
        inline={splitComposer}
        compact={compact}
        availableRegion={composerRegion}
        key={JSON.stringify([auth.accountGeneration, deviceId, sessionId])}
        sessionKey={JSON.stringify([auth.accountGeneration, deviceId, sessionId])}
        reconnectAttempt={remoteSessionRunStatus.reconnectAttempt}
        pendingRecovery={stoppingStatus ?? pendingRecoveryStatus}
        preparationLabel={preparationLabel}
        sideTaskRunning={remoteSessionRunStatus.sideTaskRunning}
        startedAt={composerActivityStartedAtMs}
        rateStartedAt={remoteSessionRunStatus.startedAt}
        streaming={isSessionStreaming}
        tokenUsage={composerActivityTokenUsage}
        agentKind={currentSession?.agentKind}
        outputTokens={remoteSessionRunStatus.outputTokens}
        generationDurationMs={remoteSessionRunStatus.generationDurationMs}
        generationReliable={remoteSessionRunStatus.generationReliable}
        tokenSpeed={remoteSessionRunStatus.tokenSpeed}
        generationActive={remoteSessionRunStatus.generationActive}
        replyStreaming={makerTurnRunning && currentTurnStreaming
          && /^generating(?:…|\.\.\.)?$/i.test(remoteSessionRunStatus.status.trim())}
        visible={showComposerActivity}
        slowSendPhase={creationSlowPhase}
      />
    ) : backgroundTaskCount > 0 ? () => (
      <ComposerActivityPill
        label={t('session.screen.backgroundTasksRunning', { taskCount: backgroundTaskCount })}
        live
        tabularNums
      />
    ) : undefined;
  const prDeviceId = deviceId && !isSharedTaskPeer(deviceId) && !sessionManagedByHost && currentSession?.orcaRole !== 'worker'
    ? deviceId : undefined;
  const prEnabled = creationScreenFocused && currentSession?.id === sessionId;
  return (
    <ConversationTaskDrawerGesture options={drawerGestureOptions}>
    <View style={styles.safeArea} testID="session.screen">
      <WallpaperBackdrop />
      <PaneViewportProvider value={detailViewport}>
      <PaneContentSlide detail={paneLayout.detail} live={Platform.OS === 'ios'}>
      <ComposerKeyboardAvoidingView
        keyboard={keyboardState}
        enabled={!dockKeyboardFollow && !androidKeyboardFollow}
        accessibilityElementsHidden={sessionListDrawerOverlayMounted}
        behavior={nativeShellLayout.keyboardAvoidingBehavior}
        importantForAccessibility={sessionListDrawerOverlayMounted ? 'no-hide-descendants' : 'auto'}
        keyboardVerticalOffset={nativeShellLayout.keyboardVerticalOffset}
        style={[styles.keyboard, !paneMotion && { marginLeft: paneLayout.detail.x, marginRight: Math.max(0, windowDimensions.width - paneRight) }]}
      >
        {Platform.OS === 'ios' ? (
          <SessionHeaderNativeBlur height={topChromeHeight} horizontalOutsets={blurOutsets}
            fadeInside={companionHeaderShown ? CHAT_HEADER_BLUR_FADE_INSIDE : undefined} />
        ) : null}
        <SessionChromeLayer
          hiddenFromAccessibility={sessionListDrawerOverlayMounted}
          height={topChromeHeight}
          left={paneLayout.detail.x}
          viewport={detailViewport}
          width={paneLayout.detail.width}
        >
        <View ref={topOverlayRef} onLayout={handleTopOverlayLayout} pointerEvents="box-none" style={styles.sessionChrome} testID="session.chrome">
          {Platform.OS !== 'ios' && !companionChat ? (
            <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="session.chromeFrost">
              <BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />
            </View>
          ) : null}
          <View style={[styles.sessionChromeContent, { paddingTop: sessionHeaderTop }, companionChat && Platform.OS !== 'ios' && { backgroundColor: colors.surface }]}>
            <RenderDiagnosticBoundary name="session-header">
            {headerNode}

            {!companionChat && !isSharedTaskAccessRevoked && !isSharedTaskPeer(deviceId) && !currentSession?.orcaRemoteLead && currentSession?.createdBySession ? (
              <SessionOriginBanner
                origin={currentSession.createdBySession}
                hostDeviceId={deviceId}
                onOpenSession={openOriginSession}
              />
            ) : null}

            {watchCloudHome ? (
              <PendingCloudHomeNotice key={`${auth.accountGeneration}:${deviceId}:${sessionId}`}
                host={{ deviceId, deviceName }} sessionReady={companionEntry.ready} networkAvailable={localNetworkStatus !== 'unavailable'}
                sendUnreachable={cloudHomeUnreachable} onSwitch={openCloudHome} />
            ) : cloudHomeActor && cloudHomeUnreachable ? (
              <CloudHomeUnreachableNotice deviceName={deviceName} onSwitch={openCloudHome} />
            ) : null}
            {!isSharedTaskAccessRevoked && !quietConnection && (showConnectionBanner || showCachedHistoryNotice) ? (
              <ConnectionBanner
                density="compact"
                cachedOnly={showCachedHistoryNotice}
                deviceUnresponsive={isDeviceUnresponsive}
                error={bannerError}
                requestErrorAutoRecovering={bannerRetriesHistory ? false : undefined}
                issue={connectionIssue}
                lastSyncedAt={lastSyncedAt}
                loading={loading || loadingEarlier}
                onSync={() => {
                  if (companionEntry.error) companionEntry.retry();
                  if (bannerRetriesHistory) void loadEarlierReading();
                  else void requestSync({ reason: 'manual', replaceMessages: false });
                }}
                status={status}
                recovery={contentRecoveryState}
                variant="inline"
              />
            ) : null}
            <AgentNetRefusalBanner
              density="compact"
              suppressed={isSharedTaskAccessRevoked || quietConnection || showConnectionBanner || showCachedHistoryNotice}
              variant="inline"
            />
            {!companionChat && !isSharedTaskAccessRevoked && !isSharedTaskPeer(deviceId) && !quietConnection && !showConnectionBanner && !showCachedHistoryNotice && agentNetRefusalReason === null && agentNetUpgrade.mode !== 'hidden' && !agentNetUpgrade.dismissed ? (
              <AgentNetUpgradeBanner
                canOpenSettings={agentNetUpgrade.canOpenSettings}
                deviceName={deviceName}
                mode={agentNetUpgrade.mode}
                onDismiss={agentNetUpgrade.dismiss}
                onOpenSettings={agentNetUpgrade.openSettings}
                testIDPrefix="session.agentNetUpgrade"
                variant="bar"
              />
            ) : null}
            </RenderDiagnosticBoundary>
          </View>
        </View>
        </SessionChromeLayer>
        <RenderDiagnosticBoundary name="session-sheets">
        {sharedTaskExit.dialog}
        <MountOnFirstOpen open={settingsOpen}>{() =>
              currentSession ? (
          <SessionMenuSheet
            openEntries={canOpenTaskTools && currentSession && deviceId ? [
              ...taskTools.actions.map(action => ({
                id: action.id,
                label: action.label,
                icon: taskShortcutIcon(action.icon),
                disabled: action.disabled,
                onPress: () => {
                  pendingShortcut.current = { scope: shortcutScope, id: action.id };
                  setSettingsOpen(false);
                },
              })),
              ...(!isScopedPeer(deviceId) && !currentSession.remoteHostId?.trim() ? [{
                id: 'remoteTerminal',
                label: t('remoteTerminal.title'),
                icon: Terminal,
                onPress: () => {
                  setSettingsOpen(false);
                  guardedPush({
                    pathname: '/devices/terminal/[deviceId]',
                    params: {
                      deviceId,
                      deviceName,
                      ...(currentSession.workingDir ? { cwd: currentSession.workingDir } : {}),
                    },
                  });
                },
              }] : []),
            ] : undefined}
            onOpenSideChats={canUseSideChats ? () => {
              sideChatMenuPendingRef.current.pending = true;
              setSettingsOpen(false);
            } : undefined}
            onCloseSideChat={canCloseCurrentSideChat ? closeCurrentSideChat : undefined}
            sideChatClosing={sideChatClosing}
            tagDeviceId={deviceId}
            onLeaveSharing={() => void sharedTaskExit.leave()}
            leavingSharing={sharedTaskExit.busy}
            onOpenSharing={() => {
              setSettingsOpen(false);
              guardedPush({ pathname: '/shared-session', params: { sessionId, deviceId } });
            }}
            providerName={formatProviderAccountLabel(menuAccountProvider)}
            modelLabel={sessionModelDisplayName}
            messageOnly={sessionManagedByHost}
            myQuestions={{
              questions: myQuestions,
              current: questions => currentMyQuestion(questions, timelineItems,
                detachedReading ? questionReading.position.read() : messageReadingPosition(deviceId, sessionId).read(), detachedReading),
              hasOlder: navIndex.active ? navIndex.hasMore : canLoadEarlierHistory,
              loadingEarlier: navIndex.active ? navIndex.loadingOlder : isLoadingEarlierHistory,
              loadError: navIndex.error,
              onLoadEarlier: () => void (navIndex.active ? navIndex.loadOlder() : loadEarlierMessages()),
              hasMoreCount: navIndex.active && navIndex.hasMore,
              onJump: clientId => {
                if (!deviceId || pendingQuestionJump.current) return;
                pendingQuestionJump.current = { deviceId, sessionId, clientId };
                setSettingsOpen(false);
              },
            }}
            onOpenSearch={() => {
              setSessionSearchPendingOpen(true);
              setSettingsOpen(false);
            }}
            usageReader={maker}
            accountUsageReader={menuAccountReader}
            accountProvider={menuAccountProvider}
            accountUsage={localCodexRateLimitControl ? accountUsage : null}
            busy={controlBusy}
            codexRateLimits={localCodexRateLimitControl ? codexRateLimits : null}
            codexResetBusy={codexResetBusy}
            onContextError={setError}
            extraDirBrowser={extraDirBrowser}
            initialView={menuInitialView}
            keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
            onArchive={(prepare) => { void patchSessionMeta({ status: 'archived' }, prepare); }}
            confirmArchive={async (isCurrent) => {
              const names = deviceId
                ? await loadActiveBoundScheduleNames({
                    deviceId,
                    invoke,
                    sessionId,
                    source: sessionSourceForSchedule,
                    orcaRole: currentSession?.orcaRole,
                  })
                : [];
              return isCurrent() && confirmArchiveWithSchedules(t, names);
            }}
            onClose={() => setSettingsOpen(false)}
            onClosed={handleSessionMenuClosed}
            onDelete={() => {
              if (!isMobileAuthOwnerCurrent(outboxOwner) || outboxSessionAliveRef.current !== sessionId || deviceIdRef.current !== deviceId) return;
              const creation = failedCreationRecord ?? cancellingCreation;
              setDismissedCancellation(null);
              deleteConfirmedSession(creation?.item.clientId, () => patchSessionMeta({ status: 'deleted' }));
            }}
            onLoadExtraDirPath={(path) => void loadExtraDirBrowsePath(path)}
            onRefreshAccountUsage={() => void refreshAccountUsage()}
            onResetCodexRateLimits={() => void resetCodexRateLimits()}
            onSaveCodexResetAutoUse={async (patch) => {
              const key = codexRateLimits?.autoUse?.accountKey;
              if (!key || !maker || !localCodexRateLimitControl) throw new Error('Account unavailable');
              const result = await maker.setCodexResetAutoUse(patch, key, accountProviderId);
              if (accountControlScopeRef.current !== accountControlScope) return;
              setCodexRateLimits(result);
              setAccountUsage(result.rateLimits);
            }}
            onOpenWorkspace={() => {
              if (!currentSession.workingDir) return;
              setSettingsOpen(false);
              guardedPush({
                pathname: '/files/[sessionId]',
                params: { sessionId, deviceId, deviceName },
              });
            }}
            worker={collab.isWorker ? {
              onIdle: collab.workerSelf && collab.workerSelf.status !== 'idle'
                ? (onConfirmed) => collab.confirmIdleSelf(onConfirmed)
                : undefined,
              onArchive: collab.workerSelf ? (onConfirmed) => collab.confirmArchiveSelf(onConfirmed) : undefined,
            } : undefined}
            onRegenerateTitle={() => maker.regenerateSessionTitle(sessionId)}
            onRename={(title) => patchSessionMeta({ title })}
            onRestore={() => patchSessionMeta({ status: 'active' })}
            onSetExtraDirs={(dirs) => void runControlAction(
              () => maker.setExtraDirs(sessionId, dirs),
              { extraDirs: dirs },
              { recover: 'refetch', protectModelSelection: true },
            )}
            onToggleExtraDirBrowser={toggleExtraDirBrowser}
            onTogglePinned={() => patchSessionMeta({ pinnedAt: currentSession.pinnedAt ? null : new Date().toISOString() })}
            session={currentSession}
            visible={settingsOpen}
          />
        ) : null
            }</MountOnFirstOpen>
        {currentSession ? (
            <SideChatsSheet key={`${deviceId}:${sessionId}`} visible={sideChatsOpen}
          session={currentSession} cachedParent={sideChatParent} maker={maker} remoteAvailable={remoteHistoryAvailable} onClose={() => setSideChatsOpen(false)}
          onCreate={parent => createSideChat(undefined, undefined, parent)} readPending={readSideChatDrafts} onSelect={openSideChat}
          onCloseSideChat={closeSideChatSession} />
          ) : null}
        {deviceId && !isSharedTaskPeer(deviceId) ? (
          <MakerMemoryEntrySheet
            key={memoryEntryContext}
            visible={!!memoryEntryTarget}
            onClose={() => setMemoryEntrySelection(null)}
            deviceId={deviceId}
            online={canUseRemoteSessionControls}
            target={memoryEntryTarget}
          />
        ) : null}
        <SessionSearchSheet
          activeIndex={activeSearchIndex}
          hasOlderMessages={hasOlderMessages && !isScheduleDetail}
          hitCount={searchHits.length}
          loadingEarlier={loadingEarlier}
          onChangeQuery={setSearchQuery}
          onClose={closeSearch}
          onLoadEarlier={() => void loadEarlierMessages()}
          onMove={moveSearchHit}
          query={searchQuery}
          sheetMaxHeight={nativeShellLayout.sheetMaxHeight}
          keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
          visible={searchOpen}
        />
        <ChatFileChipMenuSheet
          keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
          onAction={handleChipMenuAction}
          onClose={() => setChipMenuTarget(null)}
          shareBusy={chipShareBusy}
          target={chipMenuTarget}
        />
        <MountOnFirstOpen open={contextSheetOpen}>{() => (
          <ContextSheet
        media={contextSheetView === 'main' && contextSheetMediaLibraryEnabled ? (
              <RecentPhotosStrip
                busyAssetIds={uploadingMediaAssetIds}
                disabled={!canUseComposer}
                enabled={contextSheetOpen}
                onToggleAsset={toggleMediaAssetAttachment}
                selection={mediaSelection}
                selectedAssetIds={selectedMediaAssetIds}
                testID="session.contextSheetPhotos"
              />
            ) : null}
        error={contextSheetView === 'main' ? attachmentError : null}
          keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
          onBack={contextSheetView === 'collab-dispatch' || contextSheetView === 'collab-edit'
            ? () => setContextSheetView('collab-worker')
            : contextSheetView === 'collab-create' || contextSheetView === 'collab-worker'
              ? () => setContextSheetView('collab')
              : contextSheetView !== 'main' ? () => setContextSheetView('main') : undefined}
          onClose={() => setContextSheetOpen(false)}
          footer={contextSheetView === 'collab' && !collab.isLead ? (
            <ContextSheetFooterButton
              busy={collab.busy}
              disabled={!collab.canSubmit || collab.entryBlocked}
              label={t('session.collab.enableSubmit')}
              onPress={() => void collab.submitEnable()}
              testID="session.collabEnableButton"
            />
          ) : contextSheetView === 'collab-create' ? (
            <ContextSheetFooterButton
              busy={collab.busy}
              disabled={!collab.canSubmit}
              label={t('session.collab.createWorkerSubmit')}
              onPress={() => void collab.submitCreate()}
              testID="session.collabCreateWorkerButton"
            />
          ) : contextSheetView === 'collab-dispatch' ? (
            <ContextSheetFooterButton
              busy={collab.busy}
              disabled={!collab.canSubmitDispatch}
              label={t('session.collab.dispatchSubmit')}
              onPress={() => void collab.submitDispatchWorker()}
              testID="session.collabDispatchWorkerButton"
            />
          ) : contextSheetView === 'collab-edit' ? (
            <ContextSheetFooterButton
              busy={collab.busy}
              disabled={!collab.canSubmitEdit}
              label={t('session.collab.editSubmit')}
              onPress={() => void collab.submitEditWorker()}
              testID="session.collabEditWorkerButton"
            />
          ) : contextSheetView === 'main' && contextSheetMediaLibraryEnabled && mediaSelection.assets.length > 0 ? (
            <ContextSheetMediaAddButton
              disabled={!canUseComposer}
              onAddAssets={addMediaAssetAttachments}
              selection={mediaSelection}
              testID="session.contextSheetAddPhotosButton"
            />
          ) : undefined}
          testID="session.contextSheet"
          title={contextSheetView === 'goal'
            ? t('session.common.goalMode')
            : contextSheetView === 'collab'
              ? collab.isLead ? t('session.collab.title') : t('session.collab.enableTitle')
              : contextSheetView === 'collab-create'
                ? t('session.collab.createWorkerTitle')
                : contextSheetView === 'collab-worker'
                  ? (collab.selectedWorker ? orcaWorkerDisplayName(collab.selectedWorker) : t('session.collab.title'))
                  : contextSheetView === 'collab-dispatch'
                    ? t('session.collab.dispatchTitle')
                    : contextSheetView === 'collab-edit'
                      ? t('session.collab.editTitle')
                      : t('session.common.context')}
          visible={contextSheetOpen}
        >
          {contextSheetView === 'main' ? (
            <>


              <ContextSheetGroup label={Platform.OS === 'ios' && contextSheetMediaLibraryEnabled ? '' : t('session.common.groupAdd')}>
                <ContextSheetRow
                  accessibilityHint={composerSendUnavailableReason ?? undefined}
                  disabled={!canUseComposer}
                  icon={<Image color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.common.photosAndVideos')}
                  onPress={() => void addLocalImageAttachments('library')}
                  dismissBeforePress
                  testID="session.contextSheetPhotoRow"
                />
                <ContextSheetRow
                  accessibilityHint={composerSendUnavailableReason ?? undefined}
                  disabled={!canUseComposer}
                  icon={<Camera color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.common.takePhoto')}
                  onPress={() => void addLocalImageAttachments('camera')}
                  dismissBeforePress
                  testID="session.contextSheetCameraRow"
                />
                <ContextSheetRow
                  accessibilityHint={composerSendUnavailableReason ?? undefined}
                  disabled={!canUseComposer}
                  icon={<Folder color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.common.file')}
                  onPress={() => void addLocalFileAttachment()}
                  dismissBeforePress
                  testID="session.contextSheetFileRow"
                />
              </ContextSheetGroup>
              {!isSharedTaskPeer(deviceId) && !sessionManagedByHost ? (
                      <ContextSheetGroup label={t('session.common.groupMode')}>
                {planModeSupported ? (
                  <ContextSheetRow
                    accessibilityHint={composerSendUnavailableReason ?? undefined}
                    disabled={!canUseRemoteSessionControls}
                    icon={<ListTodo color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                    label={t('session.common.planMode')}
                    onPress={() => {
                      togglePlanMode(!planModeOn);
                      setContextSheetOpen(false);
                    }}
                    testID="session.contextSheetPlanRow"
                    trailing={planModeOn ? (
                                <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.bold} />
                              ) : null}
                    trailingSize={iconSize.md}
                  />
                ) : null}
                <ContextSheetRow
                  icon={<Target color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.common.goalMode')}
                  detail={goalStatus ? goalStatusLabel(goalStatus.status, goalStatus.lastReason) : undefined}
                  onPress={() => setContextSheetView('goal')}
                  testID="session.contextSheetGoalRow"
                  trailing="chevron"
                />
                {collab.eligible ? (
                  <ContextSheetRow
                    accessibilityHint={collab.entryHint ?? undefined}
                    icon={<UsersRound color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                    label={t('session.collab.modeLabel')}
                    detail={collab.isLead ? t('session.collab.enabled') : undefined}
                    onPress={collab.openFromMain}
                    testID="session.contextSheetCollabRow"
                    trailing="chevron"
                  />
                ) : null}
              </ContextSheetGroup>
                    ) : null}
              {!isSharedTaskPeer(deviceId) ? (
                      <ContextSheetPlugins
                disabled={!canUseComposer}
                onOpen={openPluginPalette}
                testID="session.contextSheetPlugins"
              />
                    ) : null}
            </>
          ) : contextSheetView === 'collab' && collab.isLead ? (
            <OrcaTeamPanelView
              readOnly={!collab.eligible}
              busy={collab.busy}
              deviceId={deviceId}
              error={collab.error ?? collab.team.error}
              loading={collab.team.loading}
              onCreateWorker={collab.openCreateWorker}
              onEndTeam={collab.confirmEndTeam}
              onWorkerLongPress={collab.showWorkerActions}
              onWorkerPress={collab.openWorker}
              settings={collab.team.settings}
              workers={collab.team.workers}
            />
          ) : contextSheetView === 'collab-worker' && collab.isLead && collab.selectedWorker ? (
            <OrcaWorkerManageView
              busy={collab.busy}
              canUpdateWorker={collab.canUpdateWorker}
              deviceId={deviceId}
              error={collab.error}
              onArchive={() => collab.confirmArchive(collab.selectedWorker!)}
              onDispatch={() => collab.openDispatchWorker(collab.selectedWorker!)}
              onEdit={() => collab.openEditWorker(collab.selectedWorker!)}
              onIdle={() => collab.confirmIdleWorker(collab.selectedWorker!)}
              onOpen={() => collab.openWorker(collab.selectedWorker!)}
              worker={collab.selectedWorker}
            />
          ) : contextSheetView === 'collab-dispatch' && collab.isLead && collab.selectedWorker ? (
            <OrcaWorkerDispatchView
              busy={collab.busy}
              error={collab.error}
              onChangeTask={collab.setDispatchTask}
              task={collab.dispatchTask}
              worker={collab.selectedWorker}
            />
          ) : contextSheetView === 'collab-edit' && collab.isLead && collab.selectedWorker && collab.editDraft ? (
            <OrcaWorkerEditView
              busy={collab.busy}
              draft={collab.editDraft}
              error={collab.error}
              labelError={collab.editValidation.labelError}
              onChange={collab.updateEditDraft}
              roleError={collab.editValidation.roleError}
              roles={collab.workerForm.roles}
            />
          ) : contextSheetView === 'collab' || contextSheetView === 'collab-create' ? (
            <OrcaWorkerFormView
              agents={collab.workerForm.agents}
              deviceId={deviceId}
              executionDevices={collab.workerForm.executionDevices}
              executionDevicesLoading={collab.workerForm.executionDevicesLoading}
              executionDevicesError={collab.workerForm.executionDevicesError}
              busy={collab.busy}
              customRoleMode={collab.workerForm.customRoleMode}
              description={contextSheetView === 'collab' ? t('session.collab.enableHint') : null}
              error={collab.error}
              form={collab.workerForm.form}
              notice={contextSheetView === 'collab' ? collab.entryHint : null}
              onAgentChange={collab.workerForm.changeAgent}
              onChange={collab.workerForm.patch}
              onPermissionChange={(mode) => void collab.workerForm.changePermission(mode)}
              permissionPreference={collab.workerForm.permissionPreference}
              onRestoreDefaultPermission={() => void collab.workerForm.restoreDefaultPermission()}
              onRemoveRole={collab.workerForm.removeRole}
              onSelectRole={collab.workerForm.selectRole}
              roles={collab.workerForm.roles}
              rolesEditable={collab.workerForm.rolesEditable}
              onPickModel={collab.workerForm.modelPicker.openPicker}
              onPickDirectory={collab.workerForm.directoryPicker.openPicker}
            />
          ) : (
            <ContextSheetGoalView
              key={sessionId}
              busy={goalBusy}
              error={goalError}
              goal={goalStatus}
              initial={goalRestoreForSession}
              initialObjective={goalRestoreForSession ? undefined : (draftRef.current.trim() || undefined)}
              onClearGoal={handleClearGoal}
              onPauseGoal={handlePauseGoal}
              onResumeGoal={handleResumeGoal}
              onSetGoal={handleSetGoal}
              testID="session.contextSheetGoalView"
            />
          )}
        </ContextSheet>
        )}</MountOnFirstOpen>
        <MountOnFirstOpen open={pendingCreationModelPickerOpen}>{() => {
          const activeDraft = failedCreationRecord?.creation?.draft ?? null;
          return (
            <ModelPickerSheet
              unified={{
                ...(activeDraft && !activeDraft.pluginEngine ? {
                  currentSelection: {
                    agentKind: activeDraft.agentKind,
                    activeModelId: activeDraft.model,
                    selectedProviderId: activeDraft.providerId ?? null,
                    selectedEffort: activeDraft.effort ?? '',
                    selectedFastMode: activeDraft.fastMode ?? false,
                  },
                } : {}),
                scope: JSON.stringify([auth.user?.id, deviceId, 'pending-creation-recovery']),
                catalogDeviceLabel: controlledComputerName || null,
                agents: forkPickerAgents,
                loadCapabilities: (agent, isCurrent) => loadMobileAgentCapabilities({
                  isCurrent,
                  deviceId,
                  agentKind: agent,
                  openLink,
                  getCapabilities: (kind) => maker.getCapabilities(kind as MobileSessionAgentKind),
                }),
                onSelect: async (config, source) => {
                  const remoteDeviceId = source?.deviceId ?? null;
                  const targetCapDeviceId = remoteDeviceId && !isProviderShareAgentDeviceId(remoteDeviceId)
                    ? remoteDeviceId
                    : deviceId;
                  const capabilitiesMaker = remoteDeviceId && !isProviderShareAgentDeviceId(remoteDeviceId)
                    ? createMobileMakerTransport({ deviceId: remoteDeviceId, invoke })
                    : maker;
                  const targetCapabilities = await loadMobileAgentCapabilities({
                    deviceId: targetCapDeviceId,
                    agentKind: config.agent,
                    openLink,
                    getCapabilities: (kind) => capabilitiesMaker.getCapabilities(kind as MobileSessionAgentKind),
                  }).catch(() => null);
                  return applyPendingCreationModelUpdate((record) => {
                    const baseDraft = applyPluginEnginePick(record.creation!.draft, null);
                    const currentPermission = record.creation!.draft.pluginEngine?.permissionMode
                      ?? record.creation!.draft.permissionMode;
                    const permissionMode = resolvePermissionModeForNewSessionAgent(
                      config.agent,
                      currentPermission,
                      targetCapabilities?.permissionModes.map((option) => option.id),
                    );
                    const fastMode = targetCapabilities
                      ? (targetCapabilities.hasFastMode === true && config.fast)
                      : config.fast;
                    const nextDraft: NewSessionDraft = {
                      ...baseDraft,
                      agentKind: config.agent,
                      model: config.modelId,
                      providerId: config.providerId ?? null,
                      effort: config.effort ?? '',
                      fastMode,
                      permissionMode,
                      agentDeviceId: remoteDeviceId,
                    };
                    return {
                      draft: nextDraft,
                      modelRoute: undefined,
                      permissionModeAtSend: permissionMode,
                      sessionPatch: {
                        agentKind: nextDraft.agentKind === 'claude-code' ? 'cc' : nextDraft.agentKind,
                        model: nextDraft.model,
                        providerId: nextDraft.providerId ?? undefined,
                        effort: nextDraft.effort,
                        fastMode: nextDraft.fastMode,
                        permissionMode,
                        agentDeviceId: nextDraft.agentDeviceId ?? undefined,
                      },
                    };
                  });
                },
                ...(pendingCreationModelGroupOptions ? { modelGroups: pendingCreationModelGroupOptions } : {}),
                ...(allSessionPluginEngines.length > 0 ? {
                  pluginEngines: {
                    engines: allSessionPluginEngines,
                    active: activeDraft?.pluginEngine ? {
                      providerId: activeDraft.pluginEngine.providerId,
                      modelId: activeDraft.pluginEngine.model || PLUGIN_ENGINE_DEFAULT_MODEL,
                      ...(isPluginEngineEffort(activeDraft.pluginEngine.effort) ? { effort: activeDraft.pluginEngine.effort } : {}),
                      ...(activeDraft.pluginEngine.agentDeviceId ? { deviceId: activeDraft.pluginEngine.agentDeviceId } : {}),
                    } : null,
                    onOpen: refreshSessionPluginEngines,
                    onSelect: (selection) => applyPendingCreationModelUpdate((record) => {
                      const matchedEngine = findPluginEngine(
                        allSessionPluginEngines,
                        selection.providerId,
                        selection.deviceId ?? null,
                      );
                      const permissionMode = pluginEnginePermissionMode(
                        record.creation!.draft.pluginEngine?.permissionMode ?? record.creation!.draft.permissionMode,
                        matchedEngine,
                      );
                      const nextDraft: NewSessionDraft = {
                        ...applyPluginEnginePick(record.creation!.draft, {
                          providerId: selection.providerId,
                          model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
                          effort: selection.effort ?? '',
                          permissionMode,
                          agentDeviceId: selection.deviceId ?? null,
                        }),
                        permissionMode,
                      };
                      return {
                        draft: nextDraft,
                        modelRoute: undefined,
                        permissionModeAtSend: permissionMode,
                        sessionPatch: {
                          agentKind: 'acp',
                          model: nextDraft.pluginEngine!.model,
                          providerId: nextDraft.pluginEngine!.providerId,
                          effort: nextDraft.pluginEngine!.effort,
                          fastMode: false,
                          permissionMode,
                          agentDeviceId: nextDraft.agentDeviceId ?? undefined,
                        },
                      };
                    }),
                  },
                } : {}),
                remote: {
                  catalogs: remoteAgentCatalogs,
                  selectedDeviceId: activeDraft?.agentDeviceId ?? null,
                  hostDeviceId: deviceId,
                  hostDeviceName: controlledComputerName,
                  providerGroup: remoteProviderGroup,
                },
              }}
              activeModelId={activeDraft?.pluginEngine?.model ?? activeDraft?.model ?? ''}
              activePermissionMode={activeDraft?.permissionMode ?? ''}
              agentKind={activeDraft?.agentKind ?? 'codex'}
              apiKeyStatus={deviceApiKeyStatus}
              capabilities={null}
              flatOptions={[]}
              hidePermissionTrigger
              keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
              loading={composerDeviceProviders.loading}
              providers={composerDeviceProviders.providers}
              providersReady={composerDeviceProviders.ready}
              providersUnsupported={composerDeviceProviders.unsupported}
              modelVisibilityOverrides={composerDeviceProviders.modelVisibilityOverrides}
              onClose={() => setPendingCreationModelPickerOpen(false)}
              onSelectFlatModel={() => undefined}
              onSelectPermissionMode={() => undefined}
              onSelectProviderRow={() => undefined}
              permissionOptions={[]}
              pricing={deviceModelPricing}
              selectedEffort={activeDraft?.pluginEngine?.effort ?? activeDraft?.effort ?? ''}
              selectedFastMode={activeDraft?.pluginEngine ? false : (activeDraft?.fastMode ?? false)}
              selectedProviderId={activeDraft?.pluginEngine?.providerId ?? activeDraft?.providerId ?? null}
              testID="session.pendingCreationModelSheet"
              visible={pendingCreationModelPickerOpen}
            />
          );
        }}</MountOnFirstOpen>
        <MountOnFirstOpen open={forkModelPickerOpen}>{() => (
          <ModelPickerSheet
            unified={{
              scope: JSON.stringify([auth.user?.id, deviceId, 'fork-history-handoff']),
              catalogDeviceLabel: controlledComputerName || null,
              agents: forkPickerAgents,
              loadCapabilities: (agent, isCurrent) => loadMobileAgentCapabilities({
                isCurrent,
                deviceId,
                agentKind: agent,
                openLink,
                getCapabilities: (kind) => maker.getCapabilities(kind as MobileSessionAgentKind),
              }),
              onSelect: async (config, source) => forkRecovery.pick({
                agentKind: config.agent, model: config.modelId, providerId: config.providerId,
                agentDeviceId: source?.deviceId ?? null, effort: config.effort ?? '', fastMode: config.fast,
              }),
              ...(forkModelGroupOptions ? { modelGroups: forkModelGroupOptions } : {}),
              ...(composerPluginEngineOptions ? { pluginEngines: {
                ...composerPluginEngineOptions,
                active: null,
                engines: composerPluginEngineOptions.engines.filter((engine) => !engine.boundByok),
                onSelect: selection => forkRecovery.pick({ agentKind: 'acp', providerId: selection.providerId,
                  model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL, effort: selection.effort ?? '',
                  fastMode: false, agentDeviceId: selection.deviceId ?? null }),
              } } : {}),
              remote: { catalogs: remoteAgentCatalogs, selectedDeviceId: null,
                hostDeviceId: deviceId, hostDeviceName: controlledComputerName, providerGroup: remoteProviderGroup },
            }}
            activeModelId="" activePermissionMode="" agentKind="codex" apiKeyStatus={deviceApiKeyStatus}
            capabilities={null} flatOptions={[]} hidePermissionTrigger
            keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
            loading={composerDeviceProviders.loading} providers={composerDeviceProviders.providers}
            providersReady={composerDeviceProviders.ready} providersUnsupported={composerDeviceProviders.unsupported}
            modelVisibilityOverrides={composerDeviceProviders.modelVisibilityOverrides}
            onClose={() => setForkModelPickerOpen(false)} onClosed={forkRecovery.pickerClosed} onSelectFlatModel={() => undefined}
            onSelectPermissionMode={() => undefined} onSelectProviderRow={() => undefined}
            permissionOptions={[]} pricing={deviceModelPricing} selectedEffort="" selectedFastMode={false}
            selectedProviderId={null} testID="session.forkModelSheet" visible={forkModelPickerOpen}
          />
        )}</MountOnFirstOpen>
        <MountOnFirstOpen open={modelSheetOpen && canConfigureSessionModel}>{() =>
              currentSession && canConfigureSessionModel && runtimeOptions && modelSheetSelection && modelSheetRuntimeOptions ? (
          <ModelPickerSheet
            subscriptionTaskId={sessionId}
            unified={modelSheetUnified}
            activeModelId={modelSheetSelection.model}
            existingSessionRoute

            activePermissionMode={displayPermissionMode ?? currentSession.permissionMode}
            agentKind={modelSheetAgentKind}
            agentSwitch={modelSheetAgentSwitch}
            apiKeyStatus={deviceApiKeyStatus}
            capabilities={modelSheetCapabilities}
            disabled={modelSheetControlsDisabled}
            emptyHint={!orcaRemoteAgentDeviceId && composerDeviceProviders.error && !composerDeviceProviders.unsupported
              ? humanizeRemoteError(composerDeviceProviders.error)
              : (modelSheetCapabilitiesError ?? undefined)
                  }
            flatOptions={orcaRemoteAgentDeviceId ? EMPTY_MODEL_OPTIONS : modelSheetRuntimeOptions.modelOptions}
            providersReady={composerDeviceProviders.ready}
            providersUnsupported={orcaRemoteAgentDeviceId ? false : composerDeviceProviders.unsupported}
            modelVisibilityOverrides={composerDeviceProviders.modelVisibilityOverrides}
            keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
            loading={(orcaRemoteAgentDeviceId ? currentAgentCatalog.loading : composerDeviceProviders.loading) || modelSheetCapabilitiesLoading}
            loadingHint={modelSheetCapabilitiesLoading
              ? t('session.screen.readingCapabilities', { agent: mobileAgentLabel(modelSheetAgentKind) })
              : undefined}
            modelMemory={sessionModelMemory}
            onChangeSelectedEffort={stableChangeComposerSelectedEffort}
            onChangeSelectedFastMode={stableChangeComposerSelectedFastMode}
            onClose={stableCloseModelSheet}
            onSelectFlatModel={stableSelectComposerFlatModel}
            hidePermissionTrigger
            onSelectPermissionMode={stableSelectSessionPermissionMode}
            onSelectProviderRow={stableSelectComposerModelRow}
            permissionDisabled={modelSheetControlsDisabled}
            permissionOptions={runtimeOptions.permissionOptions}
            pricing={deviceModelPricing}
            providers={orcaRemoteAgentDeviceId ? EMPTY_PROVIDER_VIEWS : composerDeviceProviders.providers}
            selectedEffort={modelSheetSelection.effort}
            selectedFastMode={modelSheetSelection.fastMode}
            selectedProviderId={modelSheetSelection.providerId}
            testID="session.modelSheet"
            visible={modelSheetOpen && canConfigureSessionModel}
          />
        ) : null
            }</MountOnFirstOpen>
        <OrcaWorkerDirectoryPicker picker={collab.workerForm.directoryPicker}
          deviceId={collab.workerForm.form.executionDeviceId} workingDir={collab.workerForm.form.remoteDir} mode={collab.workerForm.form.remoteDirMode} />
        <MountOnFirstOpen open={collab.workerForm.modelPicker.open}>{() => currentSession && collab.eligible ? (
          <ModelPickerSheet
            unified={{
              currentSelection: collab.workerForm.form.agent !== 'acp' && collab.workerForm.form.model ? {
                agentKind: collab.workerForm.form.agent,
                activeModelId: collab.workerForm.form.model.id,
                selectedProviderId: collab.workerForm.form.model.providerId,
                selectedEffort: collab.workerForm.form.model.effort ?? '',
                selectedFastMode: collab.workerForm.form.model.fast,
              } : undefined,
              scope: JSON.stringify([auth.user?.id, collabWorkerDeviceId, 'orca-worker']),
              agents: collab.workerForm.pickerAgents,
              loadCapabilities: (agent, isCurrent) => loadMobileAgentCapabilities({
                isCurrent,
                deviceId: collabWorkerDeviceId,
                agentKind: agent,
                openLink,
                getCapabilities: (kind) => collab.workerForm.maker.getCapabilities(kind as MobileSessionAgentKind),
              }),
              onSelect: collab.workerForm.modelPicker.select,
              ...(collab.workerForm.modelPicker.pluginEngines
                ? { pluginEngines: collab.workerForm.modelPicker.pluginEngines }
                : {}),
              modelGroups: collab.workerForm.modelPicker.modelGroups,
              ...(collab.workerForm.agentLocationSelectable
                ? {
                    remote: {
                      catalogs: workerAgentCatalogs,
                      selectedDeviceId: collab.workerForm.form.agentDeviceId ?? null,
                      hostDeviceId: collabWorkerDeviceId || undefined,
                    },
                  }
                : { remote: undefined }),
            }}
            activeModelId={collab.workerForm.form.agent === 'acp' ? '' : (collab.workerForm.form.model?.id ?? '')}
            activePermissionMode=""
            agentKind={collab.workerForm.form.agent === 'acp'
              ? (collab.workerForm.pickerAgents[0] ?? 'claude-code')
              : collab.workerForm.form.agent}
            apiKeyStatus={collabApiKeyStatus}
            capabilities={null}
            emptyHint={collabDeviceProviders.error && !collabDeviceProviders.unsupported
              ? humanizeRemoteError(collabDeviceProviders.error)
              : undefined}
            flatOptions={collab.workerForm.modelPicker.flatModelOptions}
            hidePermissionTrigger
            keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
            loading={collabDeviceProviders.loading}
            modelVisibilityOverrides={collabDeviceProviders.modelVisibilityOverrides}
            onClose={collab.workerForm.modelPicker.close}
            onClosed={collab.workerForm.modelPicker.closed}
            onSelectFlatModel={collab.workerForm.modelPicker.selectFlatModel}
            onSelectPermissionMode={() => undefined}
            onSelectProviderRow={() => undefined}
            permissionOptions={[]}
            pricing={collabModelPricing}
            providers={collabWorkerProviders}
            providersReady={collabDeviceProviders.ready}
            providersUnsupported={collabDeviceProviders.unsupported}
            selectedEffort={collab.workerForm.form.model?.effort ?? ''}
            selectedFastMode={collab.workerForm.form.model?.fast ?? false}
            selectedProviderId={collab.workerForm.form.model?.providerId ?? null}
            testID="session.collabModelSheet"
            visible={collab.workerForm.modelPicker.open}
          />
        ) : null}</MountOnFirstOpen>
        {currentSession && runtimeOptions ? (
          <NativePermissionSheet
            visible={permissionSheetOpen && canUseRemoteSessionControls && !currentSession.localAppToolPolicy}
            onClose={() => setPermissionSheetOpen(false)}
            activeMode={displayPermissionMode}
            disabled={!canUseRemoteSessionControls}
            onSelect={selectSessionPermissionMode}
            options={runtimeOptions.permissionOptions}
            testID="session.permissionSheet"
          />
        ) : null}
        {pendingImagePreview.host}
          <ComposerAttachmentPreview
            attachments={attachments}
            images={composerGalleryImages} temporary={pendingImagePreview.temporary}
            selectedId={composerPreviewAttachmentId}
            annotation={composerAnnotations.trayAnnotation}
            resolveRemoteMedia={resolveRemoteMedia}
            onClose={() => setComposerPreviewAttachmentId(null)}
          />
          {composerAnnotations.host}
        </RenderDiagnosticBoundary>
        <View style={styles.sessionMainLayer} testID="session.mainLayer">
          <RenderDiagnosticBoundary name="session-messages">
          {isSharedTaskAccessRevoked ? (
            <ScrollView contentContainerStyle={{ paddingTop: messageListTopOverlayHeight + spacing.lg, paddingHorizontal: spacing.lg }}>
              <SharedTaskEndedState onReturnToTasks={() => router.replace('/devices')} />
            </ScrollView>
          ) : sessionOperationLayout.composerSlot === 'missing-session' && remoteUnavailableReason ? (
            <SessionSyncPlaceholder
              loading={loading}
              topInset={messageListTopOverlayHeight}
              onSync={composerRemoteUnavailableReason
                ? () => void requestSync({ reason: 'manual', replaceMessages: false })
                : undefined}
            />
          ) : (
            <>
              <RewindPreviewPanel
                committing={!!messageActionBusy && isCommitReadyRewindState(rewindState)}
                onCancel={() => setRewindState({ kind: 'idle' })}
                onConfirm={() => void confirmRewind()}
                state={rewindState}
                bottomOverlayHeight={bottomOverlayHeight}
                topOverlayHeight={messageListTopOverlayHeight}
              />

              {!companionInlineInteraction && sessionOperationLayout.messageHistoryMode === 'collapsed' ? (
                <MessageHistoryToggle
                  expanded={pendingHistoryExpanded}
                  onToggle={() => setPendingHistoryExpanded((value) => !value)}
                />
              ) : null}

              {showMessageHistory || showSyncingShell ? (
                <RecentMessageHistories
                  key={auth.accountGeneration}
                  syncPaneWidth={paneLayout.canCollapseSidebar}
                  activeKey={JSON.stringify([deviceId, sessionId])}
                  ready={topOverlayHeight > 0 && (historyView.snapshot.ready || (!historyView.cacheRestoring && (messageListItems.length > 0 || (!loading && !syncingWhileEmpty))))}
                  topInset={Platform.OS === 'android' ? 0 : messageListTopOverlayHeight}
                  bottomInset={androidFrostedComposer ? 0 : bottomOverlayHeight}
                  keyboard={chatKeyboard}
                  keyboardHeight={androidFrostedComposer ? undefined : chatKeyboard?.height}
                  interactive={!sessionListDrawerOverlayMounted}>

                <OpenTaskPluginShortcut.Provider value={taskPlugins.open}>
                <SessionPluginCallProvider value={canUseComposer && !isSharedTaskPeer(deviceId) ? callAnswerPlugin : null}>
                <SessionGestureLockProvider value={setAnswerGestureLock}>
                <SessionQuickSendProvider value={canUseComposer ? quickSendText : null}>
                <ReplyReadAloudContext.Provider value={replyReadAloud}>
                <ChatFilePathContext.Provider value={chatFilePathContextValue}>
                  <SessionMessageHistory boundByokLoginEngine={currentPluginEngine} sessionId={sessionId} modelProviders={currentAgentCatalog.providers}
                    modelCatalogDeviceId={currentAgentDeviceId ?? deviceId} parentIsPi={currentSession?.agentKind === 'pi'}
                    sessionAgentKind={currentSession?.agentKind}
                    companion={companionChat} companionQuote={companionQuoteOptions}
                    companionThreadOptions={companionThreadOptions} conversationHeader={companionThreadRoot}
                    onOpenCompanionSettings={openCompanionSettings}
                    onOpenMemoryEntry={deviceId && !isSharedTaskPeer(deviceId) ? openMemoryEntry : undefined}
                    onCompanionReadThrough={companionReadThrough(companionChat, companionTopicsCovering, companionEntry.markReadThrough)}
                    companionEntry={companionHistoryEntry} companionWorkingLabel={companionWorkGroupLabel}
                    companionAttentionLabel={activePendingKind ? (companionWorkGroupLabel ?? undefined)
                              : undefined}
                    companionAvatar={companionReplyAvatar}
                    companionPluginInvocations={companionPluginInvocations}
                    remoteDeviceId={deviceId}
                    bottomOverlayHeight={bottomOverlayHeight}
                    renderScrollComponent={renderMessageScroll}
                    onInlineEditingChange={setInlineEditing}
                    inlineFeedbackInteraction={inlineFeedbackInteraction && !shareSelectionActive}
                    contentBottomInset={resolveSessionContentBottomInset({
                      bottomOverlayHeight,
                      companionInlineInteraction,
                      inlineFeedbackInteraction,
                      platform: Platform.OS,
                      shareSelectionActive,
                      composerSlot: sessionOperationLayout.composerSlot,
                      nativeComposerFrameAvailable,
                      inlineGap: spacing.md,
                    })}
                    topOverlayHeight={messageListTopOverlayHeight}
                    busyAction={messageActionBusy?.kind ?? null}
                    busyClientId={messageActionBusy?.clientId ?? null}
                    canLoadEarlier={canLoadEarlierReading}
                    historyGapAvailable={remoteHistoryAvailable}
                    detachedReading={detachedReading}
                    detachedReadingPosition={questionReading.position}
                    onExitDetachedReading={returnToLiveHistory}
                    emptyTestID="session.messageList.empty"
                    emptyMessage={companionEntry.threadRootSessionId ? t('groupChat.thread.empty') : messageEmptyState.emptyMessage}
                    focusedItemKey={focusedMessageItemKey ?? null}
                    focusedRequestKey={focusedMessageRequestKey}
                    followLatestRequestKey={messageListFollowLatestRequestKey}
                    isSessionStreaming={!detachedReading && isSessionStreaming}
                    makerTurnRunning={!detachedReading && makerTurnRunning}
                    continuationTurnClientId={inputProjection.continuationTurnClientId}
                    continuationInFlightProjectionCapability={
                      inputProjection.continuationInFlightProjectionCapability
                    }
                    hasPendingInteraction={!detachedReading && Boolean(companionInlineInteraction && !shareSelectionActive)}
                    items={messageHistoryItems}
                    silentTurns={silentTurnsControl}
                    onCompanionTopics={noteSilentTurnTopics}
                    itemsStructureKey={messageListStructureKey}
                    readingTail={renderWindow.readingTail}
                    historyReceipt={detachedReading || historyView.snapshot.stale ? undefined : historyView.snapshot.readReceipt}
                    readingTailFresh={!detachedReading && readingTailFresh}
                    pendingSend={pendingSendActions}
                    pendingSendGroupKeys={pendingSendGroupKeys}
                    getSentImagePreview={getSentImagePreview}
                    loadingEarlier={isLoadingEarlierReading}
                    loadEarlierProgressKey={detachedReading ? renderHistorySnapshot.nextCursor : oldestLoadedMessageCursor}
                    onCopyMessageLink={copyMessageLink}
                    onAddMessageToComposer={canUseComposer ? addMessageToComposer : undefined}
                    onSideChatMessage={canUseSideChats && currentSession?.source !== 'side-chat' ? stableAskInSideChat : undefined}
                    onDiagnoseError={canDiagnoseError ? handleDiagnoseError : undefined}
                    retryErrorClientId={retryErrorClientId}
                    onRetryError={retryDismissedTailError}
                    retryErrorBusy={tailBannerBusy}
                    onDeleteMessage={isSharedTaskPeer(deviceId) ? undefined : deleteMessage}
                    onForkMessage={isSharedTaskPeer(deviceId) ? undefined : forkAtMessage}
                    onLoadEarlier={loadEarlierReading}
                    onLoadNewer={detachedReading ? loadNewerReading : undefined}
                    onLoadToolInput={loadToolInput}
                    onRetryImageDelivery={isSharedTaskPeer(deviceId) ? undefined : retryImageDelivery}
                    onOpenForkOrigin={forkOrigin ? openForkOrigin : undefined}
                    onOpenOriginSession={isSharedTaskPeer(deviceId) ? undefined : openOriginSession}
                    orcaWorkers={collab.team.workers}
                    onOpenOrcaWorker={isSharedTaskPeer(deviceId) ? undefined : openOrcaWorker}
                    onOpenSourceGroup={isSharedTaskPeer(deviceId) ? undefined : openSourceGroup}
                    viewerDeviceId={auth.deviceId}
                    onOpenSourceDevice={openSourceDevice}
                    onOpenSessionLink={openSessionLink}
                    onPreviewRewind={isSharedTaskPeer(deviceId) ? undefined : previewRewindAtMessage}
                    onEditMessage={isSharedTaskPeer(deviceId) || !canUseComposer ? undefined : beginMessageEdit}
                    editingMessageClientId={messageEditing?.clientId ?? null}
                    onEnterShareSelection={enterShareSelection}
                    shareSelectionActive={shareSelectionActive}
                    shareSelectionBusy={conversationShareBusy}
                    onQuoteSelection={canUseComposer ? handleQuoteSelection : undefined}
                    onReadTextFilePreview={maker.fs.readTextFilePreview}
                    onReleaseRemoteMedia={releaseRemoteMedia}
                    onResolveRemoteMedia={resolveRemoteMedia}
                    onFollowUpAskUser={canUseComposer ? handleFollowUpAskUser : undefined}
                    askUserFollowUpIndex={askUserFollowUpIndex}
                    askUserContextMessages={askUserContextMessages}
                    onJumpToMessage={jumpToSourceMessage}
                    onShareImage={shareLightboxImage}
                    onUserScrollBegin={handleMessageListUserScrollBegin}
                    imageAnnotation={composerAnnotations.chatAnnotation}
                    queueFooter={
                            <>
                        {companionInlineInteraction && !shareSelectionActive ? (
                                <RenderDiagnosticBoundary name="session-interaction">
                                <InteractionPanel
                          fileContext={chatFilePathContextValue}
                          embedded
                          companion={companionChat}
                          companionIdentity={companionInteractionIdentity}
                          hangFromAvatar
                          collapse={pendingInteractionCollapse} deviceId={deviceId} sessionId={sessionId}
                          interactions={pending} activeRequestId={pendingInteractionActiveRequestId}
                          onActiveRequestIdChange={setPendingInteractionActiveRequestId}
                          getSourceContextTarget={getPendingAskSourceTarget}
                          onJumpToMessage={jumpToSourceMessage}
                          planViewerState={pendingPlanViewerState} onPlanViewerStateChange={setPendingPlanViewerState}
                          onError={setError}
                        />
                                </RenderDiagnosticBoundary>
                              ) : null}
                        <RenderDiagnosticBoundary name="session-tail">
                        {deviceId && sessionId && !isSharedTaskPeer(deviceId) ? (
                          <WorktreeRestoreBanner
                            deviceId={deviceId}
                            sessionId={sessionId}
                            online={canUseRemoteSessionControls}
                            hasWorktree={Boolean(currentSession?.worktreePath || (currentSession ? sessionWorktreeInfo(currentSession) : null))}
                            recheckKey={worktreeRestoreRecheckKey(inputProjection.error, inputProjection.recovery)}
                          />
                        ) : null}
                        {tailBannerState ? (
                          <SessionTailBanner
                            boundByokLoginEngine={currentPluginEngine}
                            busy={tailBannerBusy || historyRecoveryBusy}
                            providerId={currentSession?.providerId}
                            providerName={errorProviderName(tailBannerState.kind === 'error-tail' ? tailBannerState.providerId ?? currentSession?.providerId : currentSession?.providerId)}
                            providerGroupSwitchOffer={pluginGroupSwitchOffer ? {
                              label: t('session.providerGroupRebalance.pluginSwitchContinue', { label: pluginGroupSwitchOffer.label }),
                              onPress: () => void applyPluginGroupSwitch(),
                            } : null}
                            modelGroupSwitchOffer={
                              tailBannerState.kind === 'error-tail' && sessionModelGroupSwitchOffer
                                ? {
                                    label: formatSwitchOfferLabel(sessionModelGroupSwitchOffer),
                                    onPress: () => void applyModelGroupSwitchOffer(sessionModelGroupSwitchOffer, 'tail'),
                                  }
                                : null
                            }
                            onSwitchModelAndRetry={
                              canConfigureSessionModel
                                ? () => openSafetySwitchModelPicker('tail')
                                : undefined
                            }
                            modelSwitchedSinceRefusal={modelSwitchedSinceRefusal}
                            onRecoverHistory={canRecoverHistory ? () => void recoverReadableHistory() : undefined}
                            onContinue={() => void continueTailBanner()}
                            onDismiss={dismissTailBanner}
                            onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                            state={tailBannerState}
                          />
                        ) : null}
                        {shouldShowFailedScheduleNotice({
                          latestFailedRun: scheduleFailure?.source === scheduleNoticeSource ? scheduleFailure.run : null,
                          userSendAt: currentSession?.id === sessionId ? currentSession.userSendAt : undefined,
                          activeTurnStartedAt: currentSession?.id === sessionId ? currentSession.activeTurnStartedAt : undefined,
                          lastTurnEndedAt: currentSession?.id === sessionId ? currentSession.lastTurnEndedAt : undefined,
                          readOnly: false,
                          tailError: !!errorTailClientId || !!retryHiddenTailClientId,
                          interrupted: tailBannerState?.kind === 'interrupted',
                          continuationPending: tailContinuationInFlight || sessionStarting,
                          error: !!inputProjection.error, credentialWait: !!inputProjection.credentialSwitchWait,
                          streaming: isSessionStreaming, running: remoteSessionRunning,
                        }) && scheduleFailure?.run ? (
                          <FailedScheduleNotice key={scheduleNoticeSource}
                            source={scheduleNoticeSource} run={scheduleFailure.run}
                            onOpenAutomation={deviceId && !isSharedTaskPeer(deviceId) && !isDeviceAccessRevoked && !sessionManagedByHost
                              ? scheduleId => guardedPush({ pathname: '/automations/[deviceId]', params: { deviceId, scheduleId } })
                              : undefined}
                            onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined} />
                        ) : null}
                        <InlineQueueSection
                          boundByokLoginEngine={currentPluginEngine}
                          busy={queueBusy || historyRecoveryBusy}
                          isRunning={remoteSessionRunning || isSessionStreaming}
                          modelGroupSwitchOffer={
                            inputProjection.error && sessionModelGroupSwitchOffer
                              ? {
                                  label: formatSwitchOfferLabel(sessionModelGroupSwitchOffer),
                                  onPress: () => void applyModelGroupSwitchOffer(sessionModelGroupSwitchOffer, 'queue'),
                                }
                              : null
                          }
                          onSwitchModelAndRetry={
                            canConfigureSessionModel
                              ? () => openSafetySwitchModelPicker('queue')
                              : undefined
                          }
                          modelSwitchedSinceRefusal={modelSwitchedSinceRefusal}
                          onRecoverHistory={canRecoverHistory ? () => void recoverReadableHistory() : undefined}
                          sessionSource={currentSession?.source}
                          currentModel={currentSession?.model}
                          pendingModel={agentSwitchIntent?.model}
                          hostDeviceId={deviceId}
                          agentDeviceId={currentAgentDeviceId}
                          getPresenceSnapshots={isScopedPeer(deviceId) ? undefined : getPresenceSnapshots}
                          providerId={currentSession?.providerId}
                          providerName={errorProviderName(currentSession?.providerId)}
                          onClearError={clearQueueError}
                          onChangeModel={canConfigureSessionModel ? toggleComposerModelPicker : undefined}
                          onCancelUsageLimitWait={cancelUsageLimitWait}
                          onResume={resumeQueue}
                          onRetryError={retryQueueError}
                          onContinueAfterError={canContinueError ? continueQueueError : undefined}
                          onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                          projection={inputProjection}
                          readOnlyReason={queueAvailabilityReason}
                        />
                        </RenderDiagnosticBoundary>
                      </>
                          }
                    scrollResetKey={sessionId}
                    isReadingPositionActive={isReadingPositionActive}
                    syncingWhileEmpty={syncingWhileEmpty || chasingHiddenHistory}
                    testID="session.messageList"
                  />
                </ChatFilePathContext.Provider>
                </ReplyReadAloudContext.Provider>
                </SessionQuickSendProvider>
                </SessionGestureLockProvider>
                </SessionPluginCallProvider>
                </OpenTaskPluginShortcut.Provider>
                </RecentMessageHistories>
              ) : null}

            </>
          )}
          </RenderDiagnosticBoundary>
        </View>

        {!isSharedTaskAccessRevoked && nativeComposerFrameAvailable && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive ? (
          <DockKeyboardLift active={dockKeyboardFollow && pluginScreenFocused} restingBottom={composerDock.restingBottom} keyboardGap={composerDock.keyboardGap}
            pointerEvents="none" style={StyleSheet.absoluteFill}>
            <SessionHeaderNativeBlur
              edge="bottom"
              horizontalOutsets={blurOutsets}
              height={Math.max(0, bottomOverlayHeight - composerBackdropTop)}
              inset={dockKeyboardFollow ? 0 : nativeShellLayout.keyboardBottomInset}
            />
          </DockKeyboardLift>
        ) : null}
        {Platform.OS === 'android' ? (
          <View onLayout={handleKeyboardAreaLayout} pointerEvents="none" style={StyleSheet.absoluteFill} />
        ) : null}
        <SessionChromeLayer
          enabled={androidFrostedComposer}
          height={keyboardAreaHeight ?? windowDimensions.height}
          hiddenFromAccessibility={sessionListDrawerOverlayMounted}
          left={paneLayout.detail.x}
          viewport={detailViewport}
          width={paneLayout.detail.width}
        >
        {!isSharedTaskAccessRevoked && (
              <DockKeyboardLift
          active={dockKeyboardFollow && pluginScreenFocused}
          restingBottom={pendingInteractionDock ? 0 : composerDock.restingBottom}
          keyboardGap={pendingInteractionDock ? 0 : composerDock.keyboardGap}
          keyboardHeight={chatKeyboard?.height}
          pointerEvents="box-none"
          testID="session.bottomViewport"
          style={[
            StyleSheet.absoluteFill,
            { zIndex: 10 },
            adaptiveWindow.regions.length > 0 && {
              left: Math.max(0, composerRegion.x - paneLayout.detail.x),
              right: Math.max(0, paneLayout.detail.x + paneLayout.detail.width - composerRegion.x - composerRegion.width),
              top: composerRegion.y,
              bottom: windowDimensions.height - composerRegion.y - composerRegion.height,
              overflow: 'hidden',
            },
          ]}
        ><View
          ref={bottomOverlayRef}
          onLayout={handleBottomOverlayLayout}
          pointerEvents="box-none"
          style={[
            styles.sessionBottomLayer,
            androidFrostedComposer && styles.sessionBottomFrosted,
            sessionOperationLayout.composerSlot === 'editable' && { overflow: 'visible' },
            adaptiveWindow.regions.length > 0 && {
              maxHeight: composerRegion.height,
            },
            pendingInteractionDock && pinPermissionActions && {
              maxHeight: Math.max(0, composerRegion.y + composerRegion.height
                - Math.max(composerRegion.y, topChromeHeight + spacing.sm)),
            },
            nativeComposerFrameAvailable && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive
              && styles.sessionBottomFloating,
            shareSelectionActive && { overflow: 'visible' },
            { bottom: adaptiveWindow.regions.length > 0
              ? -insets.bottom : dockKeyboardFollow ? 0 : nativeShellLayout.keyboardBottomInset },
          ]}
          testID="session.bottomLayer"
        >
          {androidFrostedComposer ? (
            <View pointerEvents="none" style={[
              StyleSheet.absoluteFill,
              sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive && { top: composerBackdropTop },
            ]} testID="session.composerFrost">
              <BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />
            </View>
          ) : null}
          <PaneReadableWidth
            right={paneRight}
            pointerEvents="box-none"
            style={[
              styles.sessionBottomContent,
              pendingInteractionDock && pinPermissionActions && styles.shrinkToDock,
              {
                paddingBottom: sessionOperationLayout.composerSlot === 'pending-interaction'
                  ? 0
                  : dockKeyboardFollow
                              ?
                                composerBottomContentPadding(composerDock.restingBottom, 0, spacing.xs)
                  : composerDock.enabled && sessionOperationLayout.composerSlot === 'editable'
                    ? keyboardState.visible
                                  ?
                                    insets.bottom + composerDock.keyboardGap - spacing.xs
                      : composerBottomContentPadding(composerDock.restingBottom,
                      adaptiveWindow.regions.length > 0
                        ? windowDimensions.height - composerRegion.y - composerRegion.height - insets.bottom
                        : nativeShellLayout.keyboardBottomInset,
                      spacing.xs)
                    : insets.bottom,
              },
              nativeShellLayout.wideViewport && { maxWidth: nativeShellLayout.contentMaxWidth },
            ]}
            testID="session.bottomContent"
          >
          <RenderDiagnosticBoundary name="session-composer">
          <SessionComposerPalette
            key={activeComposerDraftScopeKey}
            source={composerDraftSource}
            commandsRef={slashCommandsRef}
            pendingSkillSelectionRef={pendingSkillSelectionRef}
            canUseComposer={canUseComposer}
            canUseRemoteSessionControls={canUseRemoteSessionControls}
            canUseSideChats={canUseSideChats}
            currentSession={currentSession}
            deviceId={deviceId}
            maker={maker}
            openLink={openLink}
            shareSelectionActive={shareSelectionActive}
            nativeShellLayout={nativeShellLayout}
            composerHorizontalInset={composerTouchLayout.composerPaddingHorizontal}
            selectSlashCommand={selectSlashCommand}
            selectComposerPlugin={selectComposerPlugin}
            selectAtResource={selectAtResource}
          />
          {!shareSelectionActive && !isSharedTaskPeer(deviceId) && !sessionManagedByHost && goalStatus ? (
            <Pressable
              accessibilityLabel={`${t('session.common.goalMode')} · ${goalStatusLabel(goalStatus.status, goalStatus.lastReason)}`}
              accessibilityRole="button"
              onPress={() => {
                setModelSheetOpen(false);
                setContextSheetView('goal');
                setContextSheetOpen(true);
              }}
              style={({ pressed }) => [
                styles.queueEditBar,
                { minHeight: 44, marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                pressed && styles.collabBarPressed,
              ]}
              testID="session.goalStatusBar"
            >
              <Target color={goalStatus.status === 'active' ? colors.statusAccent : colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              <Text numberOfLines={2} style={styles.queueEditBarText}>
                {t('session.common.goalMode')} ·{" "}
                          {goalStatusLabel(goalStatus.status, goalStatus.lastReason)}
              </Text>
              <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
          <PluginUiEnablePrompt deviceId={deviceId} deviceName={deviceName} sessionId={sessionId}
            online={!remoteRealtimeControlsUnavailable} active={creationScreenFocused && !shareSelectionActive} />
          </RenderDiagnosticBoundary>
          {(inputProjection.restoredQuestionClientIds?.length ?? 0) > 0 && canUseComposer && !shareSelectionActive && !isSharedTaskPeer(deviceId) ? (
            <RestoredQuestionsBar
              sessionId={sessionId}
              deviceId={deviceId}
              clientIds={inputProjection.restoredQuestionClientIds ?? []}
              batch={inputProjection.restoredQuestionBatch}
              liveQuestionActive={pending.length > 0}
              load={(clientId) => {
                const authority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
                return readRestoredQuestionRow({
                  sessionId, clientId, around: maker.aroundMessagesByClientId,
                  hasLocalRow: (id) => remoteSessionStore.getMessages(sessionId).some((item) => item.clientId === id),
                  merge: (row) => remoteSessionStore.mergeMessages(sessionId, [{ ...row, cacheReceipt: nextHistoryCacheReceipt() }], { authority }),
                });
              }}
              recheck={async () => {
                const projection = normalizeInputProjection(await maker.input.getProjection(sessionId), sessionId);
                return projection.restoredQuestionClientIds;
              }}
              onFollowUp={handleFollowUpAskUser}
              onDismiss={(batch) => maker.dismissRestoredQuestions(sessionId, batch)}
              onNotice={(message) => showTransientNotice(message, SESSION_TRANSIENT_NOTICE_READ_MS)}
              onDetachedFailure={(clientId) => {
                if (!restoredFailureStillNeedsNotice(restoredQuestionIdsRef.current, clientId)) return;
                showTransientNotice(t('interaction.panel.restoredSendUnconfirmed'), SESSION_TRANSIENT_NOTICE_READ_MS);
              }}
              onDismissed={() => showTransientNotice(t('interaction.panel.restoredDismissHint'), SESSION_TRANSIENT_NOTICE_READ_MS)}
            />
          ) : null}
          {!shareSelectionActive && !companionInlineInteraction && sessionOperationLayout.pendingInteractionPlacement === 'above-composer' ? (
            <RenderDiagnosticBoundary name="session-interaction">
            <CollapsedAskBarDragWrap
              bounds={askSheetBounds}
              enabled={activePendingKind === 'ask_user_question' && activePendingCollapsed}
              onExpand={expandCollapsedAskBar}
              style={[
                styles.pendingInteractionSurface,
                { maxHeight: nativeShellLayout.paletteMaxHeight },
              ]}
            >
              <ScrollView
                keyboardShouldPersistTaps="handled"
                nestedScrollEnabled
                scrollEnabled={!(activePendingKind === 'ask_user_question' && activePendingCollapsed)}
                testID="interaction.aboveComposerScroll"
              >
                <InteractionPanel
                  fileContext={chatFilePathContextValue}
                  companion={companionChat}
                  companionIdentity={companionInteractionIdentity}
                  collapse={pendingInteractionCollapse}
                  deviceId={deviceId}
                  sessionId={sessionId}
                  interactions={pending}
                  activeRequestId={pendingInteractionActiveRequestId}
                  onActiveRequestIdChange={setPendingInteractionActiveRequestId}
                  getSourceContextTarget={getPendingAskSourceTarget}
                  onJumpToMessage={jumpToSourceMessage}
                  onError={setError}
                />
              </ScrollView>
            </CollapsedAskBarDragWrap>
            </RenderDiagnosticBoundary>
          ) : null}

          {taskPlugins.minimized ? (
            <MinimizedPlayBar {...taskPlugins.minimized}
              style={{ marginHorizontal: composerTouchLayout.composerPaddingHorizontal }} />
          ) : null}
          {shareSelectionActive ? null : sessionOperationLayout.composerSlot === 'pending-interaction' ? (
            companionInlineInteraction ? null : (
            <RenderDiagnosticBoundary key="pending-interaction" name="session-interaction">
            {useDraggableAskSheet ? (
              <AskUserSheetContainer
                bounds={askSheetBounds}
                onCollapse={collapseActiveAskSheet}
                onSnapChange={setAskSheetSnap}
                pendingQuestionScroll={pendingQuestionScroll}
                snap={askSheetSnap}
              >
                <InteractionPanel
                  fileContext={chatFilePathContextValue}
                  companion={companionChat}
                  companionIdentity={companionInteractionIdentity}
                  safeAreaBottomInset={insets.bottom}
                  collapse={pendingInteractionCollapse}
                  deviceId={deviceId}
                  sessionId={sessionId}
                  interactions={pending}
                  activeRequestId={pendingInteractionActiveRequestId}
                  onActiveRequestIdChange={setPendingInteractionActiveRequestId}
                  getSourceContextTarget={getPendingAskSourceTarget}
                  onJumpToMessage={jumpToSourceMessage}
                  planViewerState={pendingPlanViewerState}
                  onPlanViewerStateChange={setPendingPlanViewerState}
                  onError={setError}
                />
              </AskUserSheetContainer>
            ) : (
            <View
              style={[
                styles.pendingInteractionSurface,
                pinPermissionActions && styles.shrinkToDock,
                expandedPendingSurface
                  ? {
                    height: Math.min(nativeShellLayout.pendingSurfaceExpandedHeight, composerRegion.height),
                    maxHeight: Math.min(nativeShellLayout.pendingSurfaceExpandedHeight, composerRegion.height),
                  }
                  : { maxHeight: Math.min(nativeShellLayout.pendingSurfaceMaxHeight, composerRegion.height) },
              ]}
              testID="interaction.bottomSurface"
            >
              {pendingInteractionFullHeight || pinPermissionActions ? (
                <View
                  style={[
                    styles.pendingInteractionFullContent,
                    !expandedPendingSurface
                      ? { flexGrow: 0, flexShrink: 1, maxHeight: Math.min(nativeShellLayout.pendingSurfaceMaxHeight, composerRegion.height) }
                      : { height: Math.min(nativeShellLayout.pendingSurfaceExpandedHeight, composerRegion.height) },
                  ]}
                  testID="interaction.bottomScroll"
                >
                  <InteractionPanel
                    fileContext={chatFilePathContextValue}
                  companion={companionChat}
                  companionIdentity={companionInteractionIdentity}
                    safeAreaBottomInset={insets.bottom}
                    collapse={pendingInteractionCollapse}
                    deviceId={deviceId}
                    fillAvailableHeight={expandedPendingSurface}
                    pinPermissionActions={pinPermissionActions}
                    sessionId={sessionId}
                    interactions={pending}
                    activeRequestId={pendingInteractionActiveRequestId}
                    onActiveRequestIdChange={setPendingInteractionActiveRequestId}
                    getSourceContextTarget={getPendingAskSourceTarget}
                    onJumpToMessage={jumpToSourceMessage}
                    planViewerState={pendingPlanViewerState}
                    onPlanViewerStateChange={setPendingPlanViewerState}
                    onError={setError}
                  />
                </View>
              ) : (
                <ScrollView
                  ref={pendingQuestionScroll.scrollRef}
                  keyboardShouldPersistTaps="handled"
                  nestedScrollEnabled
                  onFocus={pendingQuestionScroll.onFocus}
                  onBlur={pendingQuestionScroll.onBlur}
                  onLayout={pendingQuestionScroll.onLayout}
                  onContentSizeChange={pendingQuestionScroll.onContentSizeChange}
                  testID="interaction.bottomScroll"
                >
                <PendingAnswerTrailingInsetContext.Provider value={pendingQuestionScroll.setTrailingInset}>
                <InteractionPanel
                  fileContext={chatFilePathContextValue}
                  companion={companionChat}
                  companionIdentity={companionInteractionIdentity}
                  safeAreaBottomInset={insets.bottom}
                  collapse={pendingInteractionCollapse}
                  deviceId={deviceId}
                  sessionId={sessionId}
                  interactions={pending}
                  activeRequestId={pendingInteractionActiveRequestId}
                  onActiveRequestIdChange={setPendingInteractionActiveRequestId}
                  getSourceContextTarget={getPendingAskSourceTarget}
                  onJumpToMessage={jumpToSourceMessage}
                  planViewerState={pendingPlanViewerState}
                  onPlanViewerStateChange={setPendingPlanViewerState}
                  onError={setError}
                />
                </PendingAnswerTrailingInsetContext.Provider>
                </ScrollView>
              )}
            </View>
            )}
            </RenderDiagnosticBoundary>
          )) : (
            <RenderDiagnosticBoundary key="composer" name="session-composer">
              {creationTask?.enteredWithAttachments && creationTask.status === 'create-failed' && (
                <ErrorNotice message={t('session.recovery.creation')} description={humanizeOutboxFailureError(creationTask.error, deviceName) || undefined} actions={<>
                  <ErrorNoticeAction primary label={t('session.screen.retry')} onPress={() => retryNewSessionCreation(sessionId)} />
                  <ErrorNoticeAction label={t('session.screen.backToEdit')} onPress={() => {
                    if (creationTask.attachmentPreview && !taskOutboxRecords.some(r => r.creation)) deferredGoBackOneLevel();
                    else returnFailedCreationToEdit();
                  }} />
                </>} />
              )}
              {cancellingCreation && (() => {
                const clientId = cancellingCreation.item.clientId;
                const retry = cancellingCreation.state === 'failed' ? <ErrorNoticeAction
                  primary label={t('session.screen.retry')} onPress={() => retryStoredOutboxItem(clientId)}
                  testID="session.creationFailure.retry" /> : null;
                if (dismissedCancellation === clientId) return retry;
                const message = t(cancellingCreation.creation?.worktree ? 'session.new.worktreeCleanupPending' : 'session.screen.deleteUnconfirmed');
                const reason = cancellingCreation.state === 'failed' ? humanizeOutboxFailureError(cancellingCreation.error, deviceName) : null;
                return <ErrorNotice message={message} description={reason && reason !== message ? reason : undefined}
                  dismissLabel={t('session.tail.dismissNotice')} onDismiss={() => setDismissedCancellation(clientId)}
                  testID="session.creationCancellationPending" actions={retry} />;
              })()}
              {!creationTask?.enteredWithAttachments && failedCreationRecord && !failedCreationRecord.cancelRequested && (() => {
                const failureKind = failedCreationRecord.creation?.failureKind
                  ?? classifyOutboxCreationFailure(failedCreationRecord.error ?? '');
                const canFallbackToProjectFolder = Boolean(
                  failedCreationRecord.creation?.worktree && !failedCreationRecord.creation.worktree.fallbackToBaseDir,
                );
                const boundByokRejected = isBoundByokRoute(failedCreationRecord.creation?.draft.pluginEngine?.providerId)
                  && parseAgentErrorCode(failedCreationRecord.error ?? '')?.code === 'MODEL_SELECTION_UNAVAILABLE';
                const reason = boundByokRejected
                  ? t('session.common.boundByokReselect')
                  : humanizeOutboxFailureError(failedCreationRecord.error, deviceName) || undefined;
                const message = reason && failureKind === 'worktree' ? t('session.new.worktreeCreateFailed', { message: reason }) : reason;
                const deleteAction = <MessageDeleteMenu
                  onDelete={() => removeOutboxItem(failedCreationRecord.item.clientId)}
                  testID="session.creationFailure.menu"
                />;
                if (isReturningOutboxCreationToEdit(failedCreationRecord)) {
                  return <ErrorNotice message={t('session.recovery.creation')} description={message} testID="session.creationFailureNotice" actions={<>
                    <ErrorNoticeAction
                      primary
                      label={t('session.screen.backToEdit')}
                      onPress={() => void returnFailedOutboxCreationToEdit()}
                      testID="session.creationFailure.retry"
                    />
                    {deleteAction}
                  </>} />;
                }
                return (
                  <ErrorNotice
                    message={t('session.recovery.creation')}
                    description={message}
                    testID="session.creationFailureNotice"
                    actions={<>
                      {failureKind === 'worktree' && canFallbackToProjectFolder ? (
                        <ErrorNoticeAction
                          primary
                          label={t('session.screen.useProjectFolder')}
                          onPress={useProjectFolderForFailedCreation}
                          testID="session.creationFailure.useProjectFolder"
                        />
                      ) : failureKind === 'auth' || failureKind === 'model' ? (
                        <ErrorNoticeAction
                          primary
                          label={t('session.screen.changeModel')}
                          onPress={() => setPendingCreationModelPickerOpen(true)}
                          testID="session.creationFailure.changeModel"
                        />
                      ) : failureKind === 'workspace' ? (
                        <ErrorNoticeAction
                          primary
                          label={t('session.screen.backToEdit')}
                          onPress={() => void returnFailedOutboxCreationToEdit()}
                          testID="session.creationFailure.backToEdit"
                        />
                      ) : null}
                      {boundByokRejected ? null : <ErrorNoticeAction
                        primary={!(failureKind === 'worktree' && canFallbackToProjectFolder) && failureKind !== 'auth' && failureKind !== 'model' && failureKind !== 'workspace'}
                        label={t('session.screen.retry')}
                        onPress={() => retryStoredOutboxItem(failedCreationRecord.item.clientId)}
                        testID="session.creationFailure.retry"
                      />}
                      {failureKind !== 'auth' && failureKind !== 'model' && failureKind !== 'workspace' && !(failureKind === 'worktree' && canFallbackToProjectFolder) ? (
                        <ErrorNoticeAction
                          label={t('session.screen.changeModel')}
                          onPress={() => setPendingCreationModelPickerOpen(true)}
                          testID="session.creationFailure.changeModel"
                        />
                      ) : null}
                      {deleteAction}
                    </>}
                  />
                );
              })()}
              {sideChatPending && currentSession?.sideChatCreationError && (
                <ErrorNotice message={t(currentSession.sideChatCreationError)} actions={<>
                  <ErrorNoticeAction label={t('session.screen.retry')} onPress={() => {
                    if (isMobileAuthOwnerCurrent(outboxOwner) && !sideChatClosingIdsRef.current.has(sessionId)) {
                      void retrySideChatCreation(sessionId, { deviceId, deviceName }, maker, { cleanupDiscarded: cleanupDiscardedSideChat });
                    }
                  }} />
                  {canCloseCurrentSideChat ? (
                    <ErrorNoticeAction label={t('session.sideChat.closeShort')} onPress={() => closeCurrentSideChat()} />
                  ) : null}
                </>} />
              )}
              {!splitComposer && renderActivity ? (
                <View pointerEvents="box-none" style={[
                  styles.composerActivityFrame,
                  { paddingHorizontal: composerTouchLayout.composerPaddingHorizontal },
                ]}>
                  {renderActivity(false)}
                </View>
              ) : null}
              {showComposerActivity && remoteSessionRunStatus.reconnectAttempt?.providerGuidance ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.composerHeaderMetric, { marginHorizontal: composerTouchLayout.composerPaddingHorizontal }]}
                >
                  {remoteSessionRunStatus.reconnectAttempt.providerGuidance}
                </Text>
              ) : null}
              {companionChat && (preparationLabel || companionWorkingLabel) && !messageListItems.some(
                          (item) => item.type === 'work_group' && item.teammateJournal && item.isStreaming) && !companionInlineInteraction
                && (preparationLabel !== null || !(syncingWhileEmpty && !hasRenderedMessages)) ? (
                <View
                  style={[
                    styles.composerActivityFrame,
                    { paddingHorizontal: composerTouchLayout.composerPaddingHorizontal },
                  ]}
                >
                  <CompanionWorkingStatus
                    key={JSON.stringify([auth.accountGeneration, deviceId, sessionId])}
                    label={preparationLabel ?? companionWorkingLabel}
                    avatar={companionPortrait(COMPANION_STATUS_AVATAR_SIZE)}
                  />
                </View>
              ) : null}
              {!shareSelectionActive && currentSession?.source === 'side-chat'
                && currentSession.parentSessionId ? (
                <View
                  style={[
                    styles.sideChatActionBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                  ]}
                >
                  <Pressable accessibilityRole="button"
                    onPress={() => openCollabSession(currentSession.parentSessionId!)}
                    style={({ pressed }) => [
                      styles.sideChatActionBarPrimary,
                      pressed && styles.collabBarPressed,
                    ]}
                    testID="session.sideChat.returnMain">
                    <ChevronLeft color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    <Text numberOfLines={1} style={styles.queueEditBarText}>{t('session.sideChat.returnMain')}</Text>
                  </Pressable>
                  {sideChatCount > 1 ? (
                    <>
                      <View style={styles.sideChatActionBarDivider} />
                      <Pressable
                        accessibilityLabel={t('session.sideChat.summary', { count: sideChatCount })}
                        accessibilityRole="button"
                        onPress={openSideChatList}
                        style={({ pressed }) => [styles.sideChatActionBarControl, pressed && styles.collabBarPressed]}
                        testID="session.sideChat.switch"
                      >
                        <MessagesSquare color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                        <Text numberOfLines={1} style={styles.sideChatActionBarCount}>{sideChatCount}</Text>
                      </Pressable>
                    </>
                  ) : null}
                  <View style={styles.sideChatActionBarDivider} />
                  <Pressable
                    accessibilityLabel={t('session.sideChat.create')}
                    accessibilityRole="button"
                    accessibilityState={{ busy: sideChatEntering, disabled: !canUseSideChats || sideChatEntering }}
                    disabled={!canUseSideChats || sideChatEntering}
                    onPress={createPeerSideChat}
                    style={({ pressed }) => [
                      styles.sideChatActionBarControl,
                      pressed && styles.collabBarPressed,
                      !canUseSideChats && styles.sideChatActionBarDisabled,
                    ]}
                    testID="session.sideChat.createBar"
                  >
                    {sideChatEntering
                      ? <ActivityIndicator color={colors.textSecondary} size="small" />
                      : <Plus color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
                  </Pressable>
                  {canCloseCurrentSideChat ? (
                    <>
                      <View style={styles.sideChatActionBarDivider} />
                      <Pressable
                        accessibilityLabel={t('session.sideChat.close')}
                        accessibilityRole="button"
                        accessibilityState={{ disabled: sideChatClosing }}
                        disabled={sideChatClosing}
                        onPress={() => closeCurrentSideChat()}
                        style={({ pressed }) => [
                          styles.sideChatActionBarClose,
                          pressed && styles.collabBarPressed,
                          sideChatClosing && styles.sideChatActionBarDisabled,
                        ]}
                        testID="session.sideChat.closeBar"
                      >
                        <Text numberOfLines={1} style={styles.sideChatActionBarCloseText}>
                          {t('session.sideChat.closeShort')}
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                </View>
              ) : null}
              {!shareSelectionActive
                && (collab.isLead
                  || (collab.isWorker && collab.workerLeadSessionId)
                  || (collab.isRemoteWorker && collab.remoteLead)) ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    if (collab.isRemoteWorker && collab.remoteLead) {
                      collab.openRemoteLead();
                      return;
                    }
                    if (!collab.isLead) {
                      collab.openLead();
                      return;
                    }
                    setModelSheetOpen(false);
                    collab.openFromMain();
                    setContextSheetOpen(true);
                  }}
                  style={({ pressed }) => [
                    styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                    pressed && styles.collabBarPressed,
                  ]}
                  testID="session.collabBar"
                >
                  <UsersRound
                    color={collab.isLead && summarizeOrcaTeamBar(collab.team.workers).errorCount > 0
                      ? colors.statusError
                      : colors.textTertiary}
                    size={iconSize.sm}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text numberOfLines={1} style={styles.queueEditBarText}>
                    {collab.isLead
                      ? (() => {
                          const summary = summarizeOrcaTeamBar(collab.team.workers);
                          const base = t('session.collab.barLead', {
                            count: summary.total,
                            running: summary.running,
                          });
                          if (summary.errorCount > 0) {
                            return `${base} · ${t('session.collab.barErrorSuffix', { count: summary.errorCount })}`;
                          }
                          if (summary.remoteCount > 0) {
                            return `${base} · ${t('session.collab.remoteCountSuffix', { count: summary.remoteCount })}`;
                          }
                          return base;
                        })()
                      : collab.isRemoteWorker && collab.remoteLead
                        ? (() => {
                            const leadDevice = collab.remoteLead.leadDeviceName?.trim() || t('session.collab.otherComputer');
                            return collab.remoteLead.releasedAt != null
                              ? t('session.collab.barRemoteWorkerEnded', { device: leadDevice })
                              : t('session.collab.barRemoteWorker', { device: leadDevice });
                          })()
                        : t('session.collab.barWorker')}
                  </Text>
                  <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              ) : null}
              {!splitComposer && prDeviceId ? (
                <SessionPrStrip
                  deviceId={prDeviceId}
                  enabled={prEnabled}
                  hidden={keyboardState.visible
                    || (sessionOperationLayout.composerSlot !== 'editable' && sessionOperationLayout.composerSlot !== 'read-only')}
                  horizontalInset={composerTouchLayout.composerPaddingHorizontal}
                  refreshKey={currentSession?.updatedAt}
                  sessionId={sessionId}
                />
              ) : null}
              {messageEditing && !queueEditing ? (
                <View
                  style={[
                    styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                  ]}
                  testID="session.messageEditBar"
                >
                  <Pencil color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  <View style={styles.messageEditBarBody}>
                    <Text numberOfLines={1} style={styles.messageEditBarText}>
                      {t('session.messageEdit.editing')}
                    </Text>
                    {messageEditing.rollbackHint ? (
                      <Text numberOfLines={2} style={styles.messageEditBarText} testID="session.messageEditRollbackHint">
                        {messageEditing.rollbackHint.kind === 'files'
                          ? t('session.messageEdit.rollbackHint', { count: messageEditing.rollbackHint.count })
                          : t('session.messageEdit.conversationOnlyHint')}
                      </Text>
                    ) : null}
                  </View>
                  <RouteActionButton
                    accessibilityLabel={t('session.messageEdit.discard')}
                    disabled={messageEditSubmitting || sending}
                    hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                    onPress={() => cancelMessageEdit()}
                    style={styles.queueEditBarClose}
                    testID="session.messageEditCancel"
                  >
                    <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  </RouteActionButton>
                </View>
              ) : null}
              {queueEditing ? (
                <View
                  style={[
                    styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                  ]}
                  testID="session.queueEditBar"
                >
                  <Pencil color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  <Text numberOfLines={1} style={styles.queueEditBarText}>
                    {(() => {
                      const index = visiblePendingQueue
                        .findIndex((item) => item.clientId === queueEditing.clientId);
                      return index >= 0 ? t('session.screen.editingQueueMessageNumbered', { index: index + 1 }) : t('session.screen.editingQueueMessage');
                    })()}
                  </Text>
                  <RouteActionButton
                    accessibilityLabel={t('session.screen.discardQueueEdit')}
                    accessibilityHint={sending ? t('session.screen.savingHint') : undefined}
                    disabled={sending}
                    hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                    onPress={() => cancelQueueEdit()}
                    style={styles.queueEditBarClose}
                    testID="session.queueEditCancel"
                  >
                    <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  </RouteActionButton>
                </View>
              ) : null}
              {composerAgentAuthHint ? (
                <View
                  style={[
                    styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                  ]}
                  testID="session.agentAuthGateHint"
                >
                  <Text style={styles.queueEditBarText}>{composerAgentAuthHint}</Text>
                </View>
              ) : null}
              {sideChatCount > 0 && !insideSideChat && sideChatSummaryAvailable ? (
                <Pressable accessibilityRole="button" accessibilityLabel={t('session.sideChat.summary', { count: sideChatCount })}
                  accessibilityState={{ busy: sideChatEntering }}
                  onPress={enterSideChat}
                  style={({ pressed }) => [styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                    pressed && styles.collabBarPressed]}
                  testID="session.sideChat.bar">
                  <MessagesSquare size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
                  <Text numberOfLines={1} style={styles.queueEditBarText}>{t('session.sideChat.summary', { count: sideChatCount })}</Text>
                  {sideChatEntering
                    ? <ActivityIndicator color={colors.textTertiary} size="small" />
                    : <ChevronRight size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />}
                </Pressable>
              ) : null}
              {companionChat && pendingCompanionReplyQuote && sessionId && !shareSelectionActive
                && sessionOperationLayout.composerSlot === 'editable' ? (
                <View
                  style={[styles.companionQuoteBar, { marginHorizontal: composerTouchLayout.composerPaddingHorizontal }]}
                  testID="session.companionQuoteBar"
                >
                  <View style={styles.companionQuoteBarBody}>
                    <BotGroupQuote display={companionReplyQuoteDisplay(pendingCompanionReplyQuote,
                      pendingCompanionQuoteOriginal, companionQuoteNames)} />
                  </View>
                  <RouteActionButton
                    accessibilityLabel={t('message.quote.remove')}
                    hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                    onPress={() => setPendingCompanionReplyQuote(pendingReplyScope, null)}
                    style={styles.queueEditBarClose}
                    testID="session.companionQuoteRemove"
                  >
                    <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  </RouteActionButton>
                </View>
              ) : null}
              <TaskArchiveUndoSlot active={liveScreensFocused} />
              <SessionResourceCards state={sessionResourceCards} />
              {!sessionResourceCards.blocked ? (
                <>
                  {isVoiceCallForThisSession ? (
                    <View
                      style={{
                        paddingHorizontal: composerTouchLayout.composerPaddingHorizontal,
                        paddingBottom: spacing.xs,
                      }}
                    >
                      <MobileVoiceCallBar mode="inline" />
                    </View>
                  ) : null}
                  <SessionComposerInput
                    split={splitComposer}
                    renderActivity={splitComposer ? renderActivity : undefined}
                    prDeviceId={splitComposer ? prDeviceId : undefined}
                    prEnabled={prEnabled}
                    prRefreshKey={currentSession?.updatedAt}
                    canShowVoiceCallButton={canShowVoiceCallButton}
                    dictationBlockedByVoiceCall={isVoiceCallForThisSession || isVoiceCallActiveElsewhere}
                promptRecommendation={promptRecommendation}
                onDismissPromptRecommendation={dismissPromptRecommendation}
                key={activeComposerDraftScopeKey}
                source={composerDraftSource}
                preserveEditsBeforeSendClear={preservesTeammateDraftEdits}
                sessionId={sessionId}
                composerInputRef={composerInputRef}
                canUseComposer={canUseComposer}
                canStopComposer={canStopComposer}
                canStopSending={canStopBeforeArrival}
                remoteStopUnavailable={remoteStopUnavailable}
                remoteUnavailableReason={remoteUnavailableReason}
                voiceState={voiceState}
                voiceStartPending={voiceStartPending}
                onKeyboardVoice={onKeyboardVoice}
                voiceCaretPlacementPending={voiceCaretPlacementPending}
                voiceError={voiceError}
                voiceSpeakerFiltered={voiceSpeakerFiltered}
                canRetryVoice={failedVoiceRetry.canRetry}
                retryVoiceRecording={retryFailedVoiceRecording}
                composerVoiceHoldArmed={composerVoiceHoldArmed}
                setComposerVoiceHoldArmed={setComposerVoiceHoldArmed}
                modelSheetOpen={modelSheetOpen}
                permissionSheetOpen={permissionSheetOpen}
                sending={sending || messageEditSubmitting}
                queueBusy={queueBusy}
                nativeShellLayout={nativeShellLayout}
                composerTouchLayout={composerTouchLayout}
                keyboardState={keyboardState}
                attachmentError={attachmentError}
                visualFocusComposer={visualFocusComposer}
                applyRichComposerChange={applyTypedComposerChange}
                setComposerDraft={setTypedComposerDraft}
                handleComposerInputPressIn={handleComposerInputPressIn}
                beginPastePlaceholders={beginPastePlaceholders}
                failPastePlaceholders={failPastePlaceholders}
                resolvePastedSessionLinkLabel={resolvePastedSessionLinkLabel}
                openVoiceSettings={openVoiceSettings}
                composerSendUnavailableReason={canUseComposer ? null : composerDisabledReason}
                attachmentCount={attachments.length}
                pendingUploadCount={pendingUploads.length}
                onPasteImages={(uris) => {
                  prewarmAgentOnTyping();
                  void addPastedImageAttachments(uris);
                }}
                onDragActiveChange={handleComposerDragActiveChange}
                onInputTopLayout={handleComposerInputTopLayout}
                composerPullThrough={composerPullThrough}
                renderControls={renderComposerControls}
                onHoldToTalkStart={handleHoldToTalkStart}
                onHoldToTalkAction={handleHoldToTalkAction}
                voiceDraftSnapshotRef={holdToTalkDraftSnapshotRef}
                voiceBubbleShown={voiceSendBubble.item !== null}
                onVoiceSendPending={voiceSendBubble.update}
                onHoldToTalkActiveChange={handleHoldToTalkActiveChange}
                beginSendHandoff={beginSendHandoff}
                openVoiceOverlayRef={openVoiceOverlayRef}
                voiceOverlayAvailableRef={voiceOverlayAvailableRef}
                holdToTalkHybridDriver={holdToTalkHybridDriver}
                screenFocused={pluginScreenFocused}
                  />
                </>
                        ) : null}
            </RenderDiagnosticBoundary>
        )}
          {shareSelectionActive ? (
            <RenderDiagnosticBoundary name="session-share">
            <ShareSelectionBar
              busy={conversationShareBusy}
              busyTarget={conversationShareBusyTarget ?? undefined}
              count={shareSelectionCount}
              onCancel={cancelShareSelection}
              onShare={() => void shareSelectedConversation()}
              onShareMarkdown={() => void shareSelectedConversationMarkdown()}
            />
            </RenderDiagnosticBoundary>
          ) : null}
          </PaneReadableWidth>
        </View>
        </DockKeyboardLift>
            )}
        </SessionChromeLayer>
        <DockKeyboardViewportSpacer
          active={dockKeyboardFollow && pluginScreenFocused}
          restingBottom={pendingInteractionDock ? 0 : composerDock.restingBottom}
          keyboardGap={pendingInteractionDock ? 0 : composerDock.keyboardGap}
        />
      </ComposerKeyboardAvoidingView>
      </PaneContentSlide>
      </PaneViewportProvider>

      {Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none' && paneLayout.persistent
        && !shareSelectionActive && !sessionListDrawerOverlayMounted ? (
        <RenderDiagnosticBoundary name="session-drawer">
        <HomeNewTaskButton bottomInset={insets.bottom} onPress={handleDrawerNewSession} />
        </RenderDiagnosticBoundary>
      ) : null}

      {shareSelectionActive && selectedShareMessages.length > 0 ? (
        <RenderDiagnosticBoundary name="session-share">
        <ConversationShareSvg
          key={`${shareImages.revision}-${mode}`}
          allShareableIds={allShareableIds}
          colors={conversationShareColors}
          messages={shareImages.messages}
          ref={conversationShareSvgRef}
          width={shareImages.contentWidth ?? conversationShareWidth}
        />
        </RenderDiagnosticBoundary>
      ) : null}
      <MessageHistoryOverlay>
        <RenderDiagnosticBoundary name="session-overlay">
        {taskPlugins.overlay}
        </RenderDiagnosticBoundary>
      </MessageHistoryOverlay>
      <MessageHistoryOverlay>
        <RenderDiagnosticBoundary name="session-overlay">
        <SessionTransientNotice
          notice={transientNotice}
          onDismiss={dismissTransientNotice}
          top={topChromeHeight + spacing.sm}
        />
        </RenderDiagnosticBoundary>
      </MessageHistoryOverlay>
      <MessageHistoryOverlay>
        {!paneLayout.persistent || sessionListDrawerOverlayMounted ? (
        <RenderDiagnosticBoundary name="session-drawer">
        <SessionFloatingDrawer
          overlayMounted={sessionListDrawerOverlayMounted}
          aboveSystemBar={Platform.OS === 'ios'}
          newSessionActionRef={homeNewSessionActionRef}
          newSessionInSystemBar={paneLayout.persistent && Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none'}
          currentSessionId={sessionId}
          currentDeviceId={deviceId || undefined}
          currentBotId={readRouteParam(params.resourceKind) === 'bot' ? (readRouteParam(params.resourceId) ?? undefined) : undefined}
          onClose={closeSessionListDrawer}
          onClosed={handleSessionListDrawerClosed}
          runNavigation={queueDrawerNavigation}
          onSelectSession={handleDrawerSelectSession}
          open={sessionListDrawerOpen}
          topInset={sessionListDrawerTopInset}
          retainedHeight={liveScreensFocused && sessionListDrawerFloating && Platform.OS === 'ios'
            ? Math.max(1, adaptiveWindow.height - (sessionListDrawerTopInset ?? insets.top)) : undefined}
          width={sessionListDrawerWidthRef.current}
          resize={paneLayout.persistent ? undefined : sessionListDrawerResize}
          motion={sessionListDrawerMotion}
        />
        </RenderDiagnosticBoundary>
        ) : null}
      </MessageHistoryOverlay>
    </View>
    </ConversationTaskDrawerGesture>
  );
}

function SessionChromeLayer({
  children,
  enabled = true,
  height,
  hiddenFromAccessibility,
  left,
  viewport,
  width,
}: {
  children: ReactNode;
  enabled?: boolean;
  height?: number;
  hiddenFromAccessibility: boolean;
  left: number;
  viewport: { height: number; width: number; x: number; y: number };
  width: number;
}) {
  const motion = useSessionPaneMotion();
  if (Platform.OS !== 'android' || !enabled) return <>{children}</>;
  return (
    <MessageHistoryOverlay>
      <PaneChromeFrame
        motion={motion}
        left={left}
        width={width}
        importantForAccessibility={hiddenFromAccessibility ? 'no-hide-descendants' : 'auto'}
        pointerEvents="box-none"
        style={{ height, top: 0 }}
      >
        <PaneViewportProvider value={viewport}>{children}</PaneViewportProvider>
      </PaneChromeFrame>
    </MessageHistoryOverlay>
  );
}

type SessionHeaderIcon = typeof Folder;

function SessionHeaderBar({
  deviceId,
  deviceName,
  horizontalSystemHeader,
  statusRowReserve,
  noticeOverride,
  currentSession,
  isDeviceAccessRevoked,
  sharedTaskEnded = false,
  shareSelectionLeadingInset,
  shareSelectAllNode,
  syncing,
  syncingImmediately,
  messageOnly,
  onBack,
  onNewSession,
  onOpenSessionList,
  sidebarToggle,
  onOpenSettings,
  shortcuts,
  automation,
  onTitleDoubleTap,
  pendingCount,
  queuePaused,
  title,
}: {
  deviceId: string;
  deviceName?: string;
  horizontalSystemHeader: boolean;
  statusRowReserve: number;
  noticeOverride?: string;
  currentSession: RemoteSession | null;
  isDeviceAccessRevoked: boolean;
  sharedTaskEnded?: boolean;
  shareSelectionLeadingInset: number;
  shareSelectAllNode?: ReactNode;
  syncing: boolean;
  syncingImmediately: boolean;
  messageOnly: boolean;
  onBack(): void;
  onNewSession?: () => void;
  onOpenSessionList?: () => void;
  sidebarToggle?: SessionSidebarToggleState;
  onOpenSettings(): void;
  shortcuts: TaskShortcut[];
  automation?: { label: string; onPress(): void };
  onTitleDoubleTap?: () => void;
  pendingCount: number;
  queuePaused: boolean;
  title: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const projectDirectory = currentSession && sessionProjectDirectory(currentSession);
  const hostProjectKey = projectDirectory
    ? currentSession?.remoteHostId
      ? `remote:${encodeURIComponent(currentSession.remoteHostId)}:${projectDirectory}`
      : `local:${projectDirectory}`
    : null;
  const projectInfo = useRemoteProjectAliases().get(deviceId);
  const projectComparison = projectInfo && hostProjectKey && projectAliasComparisonKey(hostProjectKey, projectInfo.platform);
  const projectName = projectInfo?.aliases.find(row => projectAliasComparisonKey(row.projectKey, projectInfo.platform) === projectComparison)?.alias
    || (projectDirectory ? projectDirectoryName(projectDirectory) : '');
  const projectNotificationsMuted = resolveProjectNotificationsMuted(projectInfo, hostProjectKey);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  useEffect(() => setProjectSettingsOpen(false), [deviceId, hostProjectKey]);
  const canShowProject = !messageOnly && !isDeviceAccessRevoked && !sharedTaskEnded
    && !isSharedTaskPeer(deviceId) && currentSession?.workspaceKind !== 'dialogue' && !!projectDirectory;
  const projectSettings = projectSettingsOpen && canShowProject && hostProjectKey && projectDirectory ? (
    <ProjectSettingsSheet key={`${deviceId}:${hostProjectKey}`} deviceId={deviceId}
      projectKey={hostProjectKey} directory={projectDirectory} title={projectName} deviceName={deviceName ?? deviceDisplayName(deviceId, currentSession?.deviceLinkDeviceName)}
      visible onClose={() => setProjectSettingsOpen(false)} />
  ) : null;
  const projectIcon = useMemo(() => !messageOnly && !isDeviceAccessRevoked && !sharedTaskEnded
    ? currentSession?.workspaceKind === 'dialogue'
      ? <View style={{ width: 20, height: 20, alignItems: 'center', justifyContent: 'center' }}>
          <MessagesSquare size={iconSize.md} strokeWidth={iconStroke.thin} color={colors.textSecondary} />
        </View>
      : canShowProject && projectDirectory
        ? <Pressable accessibilityRole="button"
            accessibilityLabel={projectNotificationsMuted
              ? `${t('settings.projectInfo.title')} · ${t('settings.projectInfo.mutedBadge')}`
              : t('settings.projectInfo.title')}
            onPress={() => setProjectSettingsOpen(true)} hitSlop={12}
            style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.xs }}>
            <View style={{ width: 20, height: 20, alignItems: 'center', justifyContent: 'center' }}>
              <ProjectPickerIcon deviceId={deviceId} workingDir={projectDirectory}
                remoteHostId={currentSession?.remoteHostId} size={iconSize.action} />
            </View>
            {projectNotificationsMuted ? (
              <BellOff size={iconSize.xs} strokeWidth={iconStroke.regular} color={colors.textTertiary} />
            ) : null}
          </Pressable>
        : null
    : null, [messageOnly, isDeviceAccessRevoked, sharedTaskEnded, currentSession?.workspaceKind, currentSession?.remoteHostId, canShowProject, projectDirectory, projectNotificationsMuted, colors.textSecondary, colors.textTertiary, deviceId, t]);
  const workerHeader = currentSession?.orcaRole === 'worker' || currentSession?.source === 'side-chat';
  const visibleShortcuts = workerHeader ? [] : shortcuts;
  const notice = sharedTaskEnded ? null : (noticeOverride ?? compactSessionHeaderNotice({
    isDeviceAccessRevoked,
    pendingCount,
    queuePaused,
    session: currentSession,
  }));
  const nativeHeader = Platform.OS === 'ios';
  const titleDoubleTap = sharedTaskEnded ? undefined : onTitleDoubleTap;
  const handleTitlePress = useDoubleTap(titleDoubleTap);
  const systemBack = useSystemNavigationBack();
  const headerWindow = useAdaptiveWindow();
  const headerInsets = headerWindow.insets;
  const listOnly = !!onOpenSessionList && headerWindow.height > headerWindow.width;
  const nativeTitleMaxWidth = sessionNavigationTitleMaxWidth({
    barWidth: headerWindow.width - Math.max(headerInsets.left, headerWindow.windowControls?.width ?? 0) - headerInsets.right,
    additionalListButton: !!onOpenSessionList && !listOnly, detailsOnly: workerHeader, statusRowReserve,
  });
  const sessionListButton = onOpenSessionList ? (
    <HomeHeaderGlassButton accessibilityLabel={t('home.drawer.openA11y')}
      onPress={onOpenSessionList} floatingFallback={listOnly} testID="session.sessionListButton">
      {listOnly ? (
        <Svg width={iconSize.action} height={iconSize.action} viewBox="0 0 24 24" fill="none"
          stroke={colors.textPrimary} strokeWidth={iconStroke.thin} strokeLinecap="round">
          <Rect x={1} y={3.5} width={22} height={17} rx={3} />
          <Path d="M9 4v16 M4 8h2 M4 10.5h2 M4 13h2" />
        </Svg>
      ) : <Menu color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />}
    </HomeHeaderGlassButton>
  ) : null;

  if (horizontalSystemHeader) {
    return <>{projectSettings}<SessionStackHeader projectIcon={projectIcon} titleMaxWidth={nativeTitleMaxWidth}
      title={title} automation={automation}
      tags={isDeviceAccessRevoked ? undefined : currentSession?.tags} onTagsPress={onOpenSettings}
      onTitleDoubleTap={titleDoubleTap} syncing={syncing} syncingImmediately={syncingImmediately} notice={notice}
      available={!!currentSession} detailsOnly={workerHeader}
      onDetails={onOpenSettings} shortcuts={visibleShortcuts} onBack={onBack} onOpenSessionList={onOpenSessionList} listOnly={listOnly} /></>;
  }

  if (shareSelectAllNode) {
    return (
      <View
        style={[
          styles.sessionHeaderBar,
          nativeHeader && styles.sessionHeaderBarNative,
          { paddingLeft: shareSelectionLeadingInset + spacing.sm },
        ]}
        testID="session.summary"
      >
        <Stack.Screen options={HEADER_HIDDEN_OPTIONS} />
        {shareSelectAllNode}
      </View>
    );
  }
  return (
    <View style={[styles.sessionHeaderBar, nativeHeader && styles.sessionHeaderBarNative]} testID="session.summary">
      {projectSettings}
      <SystemNavigationBack label={t('shared.back')} onPress={onBack} hideBackButton={listOnly} sidebarToggle={sidebarToggle} />
      {sessionListButton}
      {systemBack ? (
        <SessionStackActions available={!!currentSession} detailsOnly={workerHeader}
          onDetails={onOpenSettings} shortcuts={visibleShortcuts} />
      ) : null}
      {systemBack || listOnly ? null : nativeHeader ? (
        <SessionHeaderNativeBack label={t('shared.back')} onPress={onBack} />
      ) : (
        <ScreenBackButton
          hitSlop={4}
          onPress={onBack}
          style={styles.sessionHeaderBackButton}
          testID="session.backButton"
        />
      )}
      {!systemBack && sidebarToggle ? (
        <SessionSidebarToggle toggle={sidebarToggle} testID="session.sidebarToggle" />
      ) : null}

      {nativeHeader ? <SessionHeaderNativeTitle
        title={sharedTaskEnded ? t('sharedTask.ended') : title}
        projectIcon={projectIcon}
          automation={automation}
          tags={isDeviceAccessRevoked ? undefined : currentSession?.tags}
          onTagsPress={onOpenSettings}
          onTitleDoubleTap={titleDoubleTap}
        syncing={syncing}
        syncingImmediately={syncingImmediately}
        notice={notice}
      /> : (
      <View style={styles.sessionHeaderTextBlock}>
        <View style={styles.sessionHeaderTitleRow}>
          {projectIcon}
          <Pressable accessible={false} disabled={!titleDoubleTap} onPress={handleTitlePress}
            style={{ flexShrink: 1, minWidth: 0, minHeight: 44, justifyContent: 'center' }} testID="session.titleArea">
          <Text numberOfLines={1} style={styles.sessionHeaderTitle} testID="session.title">
            {sharedTaskEnded ? t('sharedTask.ended') : title}
          </Text>
          </Pressable>
          {automation ? (
            <Pressable
              accessibilityLabel={automation.label}
              accessibilityRole="button"
              hitSlop={8}
              onPress={automation.onPress}
              testID="session.headerAutomation"
            >
              <Timer
                color={colors.textTertiary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
            </Pressable>
          ) : null}
          <TaskTagDots
              tags={isDeviceAccessRevoked ? undefined : currentSession?.tags}
              maxVisible={7}
              onPress={onOpenSettings}
            />
            <QuietSyncIndicator active={syncing} immediate={syncingImmediately} />
        </View>
        {notice ? (
          <Text numberOfLines={1} style={styles.sessionHeaderNotice} testID="session.headerNotice">
            {notice}
          </Text>
        ) : null}
      </View>
      )}

      {sharedTaskEnded || systemBack ? null : nativeHeader ? (
        <SessionHeaderNativeActions
          available={!!currentSession}
          moreLabel={t('session.menu.details')}
          detailsOnly={workerHeader}
          onDetails={onOpenSettings}
          shortcuts={visibleShortcuts}
        />
      ) : (
        <View style={styles.sessionHeaderActions}>
        {visibleShortcuts.map(action => (
          <SessionHeaderIconButton
            key={action.id}
            accessibilityLabel={action.label}
            disabled={!currentSession || action.disabled}
            icon={taskShortcutIcon(action.icon)}
            onPress={currentSession ? action.onPress : undefined}
            onLongPress={onOpenSettings}
            testID={shortcutTestId(action)}
          />
        ))}
        <SessionHeaderIconButton
          accessibilityLabel={t('session.menu.details')}
          active={false}
          disabled={!currentSession}
          icon={Ellipsis}
          onPress={currentSession ? onOpenSettings : undefined}
          testID="session.controlsToggle"
        />
      </View>
      )}
    </View>
  );
}

function SessionHeaderIconButton({
  accessibilityHint,
  accessibilityLabel,
  active,
  attention = false,
  buttonRef,
  disabled,
  hitSlop,
  icon: Icon,
  onPress,
  onLongPress,
  testID,
}: {
  accessibilityHint?: string;
  accessibilityLabel: string;
  active?: boolean;
  attention?: boolean;
  buttonRef?: RefObject<ViewInstance | null>;
  disabled?: boolean;
  hitSlop?: PressableProps['hitSlop'];
  icon: SessionHeaderIcon;
  onPress?: () => void;
  onLongPress?: () => void;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const color = colors.textPrimary;
  return (
    <RouteActionButton
      ref={buttonRef}
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibilityLabel}
      active={active}
      disabled={disabled}
      hitSlop={hitSlop}
      onPress={onPress}
      onLongPress={onLongPress}
      pressedStyle={styles.sessionHeaderIconPressed}
      style={[
        styles.sessionHeaderIconButton,
        active && styles.sessionHeaderIconButtonActive,
      ]}
      testID={testID}
    >
      <Icon color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />
      {attention ? (
        <View style={styles.sessionHeaderIconDot} />
      ) : null}
    </RouteActionButton>
  );
}

function compactSessionHeaderNotice({
  isDeviceAccessRevoked,
  pendingCount,
  queuePaused,
  session,
}: {
  isDeviceAccessRevoked: boolean;
  pendingCount: number;
  queuePaused: boolean;
  session: RemoteSession | null;
}): string | null {
  if (isDeviceAccessRevoked) return i18n.t('session.screen.accessRevoked');
  if (!session) return null;
  if (pendingCount > 0) return i18n.t('session.screen.pendingCount', { num: pendingCount });
  const collaborationLabel = sessionCollaborationLabel(session);
  if (collaborationLabel) return collaborationLabel;
  if (session.status === 'archived') return i18n.t('session.screen.archived');
  if (queuePaused) return i18n.t('session.screen.queuePausedNotice');
  return null;
}

interface SessionComposerPaletteProps {
  source: ComposerDraftSource;
  commandsRef: RefObject<MobileSlashCommand[]>;
  pendingSkillSelectionRef: RefObject<{ name: string; sid: string } | null>;
  canUseComposer: boolean;
  canUseRemoteSessionControls: boolean;
  canUseSideChats: boolean;
  currentSession: RemoteSession | null | undefined;
  deviceId: string;
  maker: ReturnType<typeof useMobileMakerTransport>;
  openLink: ReturnType<typeof useDeviceLinkActions>['openLink'];
  shareSelectionActive: boolean;
  nativeShellLayout: ReturnType<typeof buildSessionNativeShellLayout>;
  composerHorizontalInset: number;
  selectSlashCommand: (command: MobileSlashCommand) => void;
  selectComposerPlugin: (plugin: ComposerPlugin, roster: ComposerPlugin[]) => void;
  selectAtResource: (item: MobileAtResourceItem) => void;
}

function SessionComposerPalette({
  source, commandsRef, pendingSkillSelectionRef, canUseComposer, canUseRemoteSessionControls, canUseSideChats,
  currentSession, deviceId, maker, openLink, shareSelectionActive, nativeShellLayout,
  composerHorizontalInset, selectSlashCommand, selectComposerPlugin, selectAtResource,
}: SessionComposerPaletteProps) {
  const { draft } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { t } = useTranslation();
  const [slashCommands, setLocalSlashCommands] = useState<MobileSlashCommand[]>([]);
  const [slashPaletteLoading, setSlashPaletteLoading] = useState(false);
  const [slashFailed, setSlashFailed] = useState(false);
  const partialSlash = useRef<{ key: string; items: MobileSlashCommand[] } | null>(null);
  const setSlashCommands = useCallback((commands: MobileSlashCommand[]) => {
    commandsRef.current = commands;
    setLocalSlashCommands(commands);
  }, [commandsRef]);
  const composerTrigger = useMemo(() => detectComposerTrigger(draft), [draft]);
  const visibleSlashCommands = useMemo(
    () => canUseComposer && composerTrigger.kind === 'slash'
      ? filterSlashCommands(mergeMobileLocalSlashCommands(mergeMobileGoalCommand(
        canUseSideChats ? mergeMobileSideChatCommand(slashCommands, t('session.sideChat.commandDescription'))
          : slashCommands.filter(
                      (command) => command.kind !== 'desktop' || command.name !== 'side'),
        t('session.common.goalMode'))), composerTrigger.query, 'all')
      : [],
    [canUseComposer, canUseSideChats, composerTrigger, slashCommands, t],
  );
  const canLoadPalette = canUseComposer && !shareSelectionActive && !isRemoteSessionMissing(currentSession);
  const slashSessionId = currentSession?.id ?? null;
  const slashSessionAgentKind = currentSession?.agentKind ?? null;
  const slashSessionWorkingDir = currentSession?.workingDir ?? '';
  const slashPaletteKey = currentSession && deviceId
    ? buildComposerPaletteCacheKey(
      deviceId,
      isPluginEngineSessionKind(currentSession.agentKind) ? 'acp' : agentKindForSession(currentSession),
      currentSession.workingDir ?? '',
      currentSession.id,
    )
    : '';
  const { attempt: slashRetry, retry: retrySlash, forceReload: slashForceReload } = usePaletteRetry(
    canUseRemoteSessionControls, canLoadPalette && composerTrigger.kind === 'slash', slashPaletteKey,
  );
  const atPalette = useAtResourcePalette({
    controlsAvailable: canUseRemoteSessionControls,
    deviceId,
    sessionId: currentSession?.id,
    agentKind: currentSession ? agentKindForSession(currentSession) : 'claude-code',
    workingDir: canLoadPalette ? currentSession?.workingDir : undefined,
    query: composerTrigger.kind === 'at' ? composerTrigger.query : undefined,
    maker,
    openLink,
  });
  const visibleAtResources = useMemo(
    () => canUseComposer && composerTrigger.kind === 'at'
      ? filterAtResources(atPalette.items, composerTrigger.query, 5)
      : [],
    [atPalette.items, canUseComposer, composerTrigger],
  );

  const currentSessionForSlashRef = useRef(currentSession);
  currentSessionForSlashRef.current = currentSession;
  useEffect(() => {
    const currentSession = currentSessionForSlashRef.current;
    if (!canLoadPalette || composerTrigger.kind !== 'slash' || !currentSession || !deviceId) {
      partialSlash.current = null;
      setSlashCommands([]);
      setSlashPaletteLoading(false);
      setSlashFailed(false);
      return;
    }
    pendingSkillSelectionRef.current = null;
    const isPluginSlash = isPluginEngineSessionKind(currentSession.agentKind);
    const agentKind = isPluginSlash ? ('acp' as const) : agentKindForSession(currentSession);
    return startSlashPaletteLoad({
      key: slashPaletteKey,
      partial: partialSlash,
      connect: () => openLink(deviceId),
      sources: {
        commands: agentKind === 'acp' ? undefined : () => maker.listAgentCommands(
          agentKind,
          slashForceReload ? { sessionId: currentSession.id, forceReload: true } : { sessionId: currentSession.id },
        ),
        skills: () => maker.listAgentSkills(agentKind, {
          ...(currentSession.workingDir ? { workingDir: currentSession.workingDir } : {}),
          forceReload: slashForceReload,
          sessionId: currentSession.id,
        }),
        desktop: () => maker.listDesktopCommands(),
      },
      setItems: setSlashCommands,
      setLoading: setSlashPaletteLoading,
      setFailed: setSlashFailed,
    });
  }, [slashRetry, slashForceReload, slashPaletteKey, canLoadPalette, composerTrigger.kind, slashSessionId, slashSessionAgentKind, slashSessionWorkingDir, deviceId, maker, openLink, setSlashCommands, pendingSkillSelectionRef]);

  return (
    <>
          {!shareSelectionActive && canUseComposer && !isSharedTaskPeer(deviceId) ? (
            <ComposerPluginPalette
              deviceId={deviceId}
              workingDir={currentSession?.workingDir ?? undefined}
              draft={draft}
              horizontalInset={composerHorizontalInset}
              maxHeight={nativeShellLayout.paletteMaxHeight}
              onSelect={selectComposerPlugin}
              testID="session.pluginPalette"
            />
          ) : null}
          {!shareSelectionActive && canUseComposer && composerTrigger.kind === 'slash' ? (
            <ComposerPalettePanel
              emptyText={t('session.common.noMatchingCommands')}
              failure={slashFailed ? 'retryable' : null}
              onRetry={retrySlash}
              loading={slashPaletteLoading}
              maxHeight={nativeShellLayout.paletteMaxHeight}
              testID="session.slashPalette"
            >
              {visibleSlashCommands.map((command) => (
                <ComposerPaletteRow
                  accessibilityLabel={t('session.common.insertCommand', { name: command.name })}
                  key={`${command.kind}:${command.name}`}
                  onPress={() => selectSlashCommand(command)}
                  primary={`/${command.name}`}
                  secondary={
                    command.kind === 'agent-skill'
                      ? command.source
                      : command.kind === 'desktop'
                        ? 'desktop'
                        : 'agent-cmd'
                  }
                  testID="session.slashCommandRow"
                />
              ))}
            </ComposerPalettePanel>
          ) : null}

          {!shareSelectionActive && canUseComposer && composerTrigger.kind === 'at' ? (
            <ComposerPalettePanel
              emptyText={atPalette.truncated ? t('session.common.keepTypingToNarrow') : t('session.common.noMatchingResources')}
              failure={atPalette.failure}
              onRetry={atPalette.retry}
              loading={atPalette.loading}
              maxHeight={nativeShellLayout.paletteMaxHeight}
              testID="session.atPalette"
            >
              {visibleAtResources.map((item) => (
                <ComposerPaletteRow
                  accessibilityLabel={t('session.common.insertResource', { name: item.name })}
                  key={`${item.type}:${item.relPath}`}
                  onPress={() => selectAtResource(item)}
                  primary={item.type === 'dir' ? `${item.name}/` : item.name}
                  secondary={item.type === 'agent' ? 'Agent' : item.relPath}
                  testID="session.atResourceRow"
                />
              ))}
            </ComposerPalettePanel>
          ) : null}


    </>
  );
}

type SessionVoiceActionHandler = (
  action: Parameters<ComposerHoldToTalkOptions['onAction']>[0],
  openForEdit: ReturnType<typeof useComposerPillOpen>['openForEdit'],
  trace?: Parameters<ComposerHoldToTalkOptions['onAction']>[1],
) => void;

interface SessionComposerControlState {
  composerLayout: ReturnType<typeof buildSessionComposerLayout>;
  composerSendUnavailableReason: string | null;
  composerStopDisabledReason: string | null | undefined;
  composerStopDisabled: boolean;
  composerShowInlineStop: boolean;
  composerSendSlotIsStop: boolean;
  composerShowSendButton: boolean;
  composerShowVoiceCallButton: boolean;
  composerSendDisabled: boolean;
  voiceSendPending: boolean;
  voiceSendProcessing: boolean;
  voiceIsListening: boolean;
  voiceIsProcessing: boolean;
  voiceProcessingIndicator: ReturnType<typeof useMobileVoiceProcessingIndicator>;
  voiceIsBusy: boolean;
  voiceRecordingTimer: ReturnType<typeof useMobileVoiceRecordingTimer>;
  composerVoicePlacement: ReturnType<typeof resolveMobileComposerVoiceButtonPlacement> | undefined;
}
interface SessionComposerControls {
  onHardwareSubmit?: () => void;
  headerStop: ReactNode;
  detachedAttachment: ReactNode;
  toolbar: ReactNode;
  leading: ReactNode;
  trailing: ReactNode;
  attachmentTray: ReactNode;
  voiceButton: (style?: StyleProp<ViewStyle>) => ReactNode;
}
interface SessionComposerInputProps {
  preserveEditsBeforeSendClear?: boolean;
  split: boolean;
  renderActivity?: (compact: boolean) => ReactNode;
  prDeviceId?: string;
  prEnabled: boolean;
  prRefreshKey?: string;
  canShowVoiceCallButton?: boolean;
  dictationBlockedByVoiceCall?: boolean;
  promptRecommendation?: string | null;
  onDismissPromptRecommendation: () => void;
  source: ComposerDraftSource;
  sessionId: string;
  composerInputRef: RefObject<ComposerRichInputHandle | null>;
  canUseComposer: boolean;
  canStopComposer: boolean;
  canStopSending: boolean;
  remoteStopUnavailable: boolean;
  remoteUnavailableReason: string | null;
  composerSendUnavailableReason: string | null;
  voiceState: MobileVoiceState;
  voiceStartPending: boolean;
  onKeyboardVoice: ReturnType<typeof useComposerKeyboardVoice>;
  voiceCaretPlacementPending: boolean;
  voiceError: string | null;
  voiceSpeakerFiltered: boolean;
  canRetryVoice: boolean;
  retryVoiceRecording: () => void;
  composerVoiceHoldArmed: boolean;
  setComposerVoiceHoldArmed: (value: boolean) => void;
  modelSheetOpen: boolean;
  permissionSheetOpen: boolean;
  sending: boolean;
  queueBusy: boolean;
  nativeShellLayout: ReturnType<typeof buildSessionNativeShellLayout>;
  composerTouchLayout: ReturnType<typeof buildComposerTouchLayout>;
  keyboardState: ReturnType<typeof useMobileKeyboardState>;
  attachmentError: string | null;
  attachmentCount: number;
  pendingUploadCount: number;
  visualFocusComposer: boolean;
  applyRichComposerChange: (value: ComposerDocument) => void;
  setComposerDraft: (value: SetStateAction<string>) => void;
  handleComposerInputPressIn: () => void;
  onPasteImages: (uris: string[]) => void;
  beginPastePlaceholders: (count: number) => void;
  failPastePlaceholders: () => void;
  resolvePastedSessionLinkLabel: NonNullable<React.ComponentProps<typeof ComposerRichInput>['resolveSessionLinkLabel']>;
  openVoiceSettings: () => void;
  onDragActiveChange: (active: boolean) => void;
  onInputTopLayout: (event: LayoutChangeEvent) => void;
  composerPullThrough: ComposerPullThroughBridge;
  renderControls: (state: SessionComposerControlState) => SessionComposerControls;
  onHoldToTalkStart: () => void;
  voiceDraftSnapshotRef: RefObject<VoiceDraftSnapshot | null>;
  voiceBubbleShown: boolean;
  onVoiceSendPending: (transcript: string | null) => void;
  onHoldToTalkAction: SessionVoiceActionHandler;
  onHoldToTalkActiveChange: (active: boolean) => void;
  beginSendHandoff: ReturnType<typeof useSessionSendNavigation>['beginSendHandoff'];
  openVoiceOverlayRef: RefObject<((options?: OpenTapOverlayOptions) => boolean) | null>;
  voiceOverlayAvailableRef: RefObject<boolean>;
  holdToTalkHybridDriver?: HoldToTalkHybridDriver | null;
  screenFocused: boolean;
}

const ignoreCollapsedPress = () => undefined;

function SessionComposerInput({
  split, renderActivity, prDeviceId, prEnabled, prRefreshKey,
  canShowVoiceCallButton = false,
  dictationBlockedByVoiceCall = false,
  promptRecommendation,
  onDismissPromptRecommendation,
  preserveEditsBeforeSendClear,
  source, sessionId, composerInputRef, canUseComposer, canStopComposer, canStopSending, remoteStopUnavailable, remoteUnavailableReason, voiceState, voiceStartPending, onKeyboardVoice, voiceCaretPlacementPending, voiceError, voiceSpeakerFiltered, canRetryVoice, retryVoiceRecording, composerVoiceHoldArmed, setComposerVoiceHoldArmed, modelSheetOpen, permissionSheetOpen, sending, queueBusy, nativeShellLayout, composerTouchLayout, keyboardState, attachmentError, visualFocusComposer, applyRichComposerChange, setComposerDraft, handleComposerInputPressIn, beginPastePlaceholders, failPastePlaceholders, resolvePastedSessionLinkLabel, openVoiceSettings,
  composerSendUnavailableReason, attachmentCount, pendingUploadCount,
  onPasteImages, onDragActiveChange, onInputTopLayout, composerPullThrough, renderControls, onHoldToTalkStart, onHoldToTalkAction, voiceDraftSnapshotRef, voiceBubbleShown, onVoiceSendPending, onHoldToTalkActiveChange, beginSendHandoff, openVoiceOverlayRef, voiceOverlayAvailableRef, holdToTalkHybridDriver, screenFocused,
}: SessionComposerInputProps) {
  const { document: composerDocument, draft } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const usesNativeComposer = nativeComposerAvailable && (nativeComposerEarlyEditsAvailable || !preserveEditsBeforeSendClear);
  const { t, i18n: i18nInstance } = useTranslation();
  const voiceDraftTap = useVoiceDraftTapToStop(handleComposerInputPressIn);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const windowDimensions = useAdaptiveWindow();
  const composerDock = useComposerDock();
  const [composerFocused, setComposerFocused] = useState(false);
  const focusComposer = () => composerInputRef.current?.focus();
  const composerPillOpen = useComposerPillOpen(composerDock.enabled, focusComposer);
  const composerCollapsedPress = canUseComposer ? composerPillOpen.onCollapsedPress : undefined;
  const composerOpenForEdit = canUseComposer ? composerPillOpen.openForEdit : undefined;
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(composerFocused, focusComposer);
  const [composerInputContentHeight, setComposerInputContentHeight] = useState(COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT);
  const [composerAttachmentTrayHeight, setComposerAttachmentTrayHeight] = useState(0);
  const [voiceDraftCaretFrame, setVoiceDraftCaretFrame] = useState({ left: 0, top: 0 });
  const voiceDraftCaretRef = useRef<ViewInstance>(null);
  const voiceDraftMeasuredBlockRef = useRef<ViewInstance>(null);
  const composerScrollViewRef = useRef<ScrollViewInstance>(null);
  const composerScrollEnabledRef = useRef(false);
  const voiceDraftScrollRef = useRef<ScrollViewInstance>(null);
  const composerTrigger = useMemo(() => detectComposerTrigger(draft), [draft]);
  const voiceUiAvailable = shouldShowMobileVoiceUi(Platform.OS) && !dictationBlockedByVoiceCall;
  const voiceIsListening = voiceState === 'listening';
  const voiceIsProcessing = voiceState === 'submitting' || voiceState === 'refining';
  const voiceIsBusy = voiceIsListening || voiceIsProcessing;
  const canOpenVoiceSettings = isMobileVoiceMicPermissionError(voiceError);
  const composerQuoteCount = composerDocumentQuotes(composerDocument).length;
  const draftMovedToBubble = voiceBubbleShown;
  const visibleDraft = draftMovedToBubble ? '' : draft;
  const composerSending = sending && !draftMovedToBubble;
  const composerLayout = useMemo(() => buildSessionComposerLayout({
    attachmentBusy: false,
    attachmentCount: draftMovedToBubble ? 0 : attachmentCount + pendingUploadCount,
    attachmentPickerOpen: false,
    canStop: canStopComposer,
    draftText: visibleDraft,
    queueBusy,
    quoteCount: draftMovedToBubble ? 0 : composerQuoteCount,
    sendUnavailableReason: composerSendUnavailableReason,
    sending: composerSending,
    voiceState,
  }), [
    attachmentCount,
    pendingUploadCount,
    canStopComposer,
    canUseComposer,
    composerQuoteCount,
    composerSendUnavailableReason,
    composerSending,
    draftMovedToBubble,
    i18nInstance.language,
    queueBusy,
    visibleDraft,
    voiceState,
  ]);
  const composerImagePasteHandlers = useMemo(() => ({
    onPasteImages: sending ? undefined : onPasteImages,
    onPasteImagesLoading: sending ? undefined : beginPastePlaceholders,
    onPasteImagesLoadFailed: failPastePlaceholders,
  }), [beginPastePlaceholders, failPastePlaceholders, onPasteImages, sending]);
  const compactComposer = composerLayout.density === 'compact';
  const composerSendSlotIsStop = composerLayout.stop.visible
    && composerLayout.send.disabled
    && (!composerSending || canStopSending)
    && !voiceIsBusy
    && !voiceStartPending;
  const composerSendDisabled = composerLayout.send.disabled
    || (Platform.OS === 'ios' && !composerLayout.send.visible && !voiceStartPending);
  const composerStopDisabled = composerLayout.stop.disabled || remoteStopUnavailable;
  const composerStopDisabledReason = remoteStopUnavailable
    ? (remoteUnavailableReason ?? t('session.menu.aiRenameOffline'))
    : composerLayout.stop.disabledReason;
  const composerShowInlineStop = composerLayout.stop.visible && !composerSendSlotIsStop && !composerSending;
  const composerShowSendButton = composerLayout.send.visible || voiceStartPending;
  const composerShowVoiceCallButton = canShowVoiceCallButton
    && !composerSendSlotIsStop
    && !composerShowSendButton
    && !voiceIsBusy
    && !voiceStartPending
    && !voiceBubbleShown;
  const composerVoicePlacement = voiceUiAvailable
    ? resolveMobileComposerVoiceButtonPlacement({
      hasTrailingAction: composerSendSlotIsStop || composerShowSendButton || composerShowVoiceCallButton,
    })
    : undefined;
  const voiceProcessingIndicator = useMobileVoiceProcessingIndicator(voiceState);
  const voiceRecordingTimer = useMobileVoiceRecordingTimer({
    expanded: voiceIsListening || voiceStartPending || voiceProcessingIndicator.stopping,
    counting: voiceIsListening,
  });
  const composerEffectiveContentHeight = draftMovedToBubble
    ? COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT : composerInputContentHeight;
  const voiceDraftShowsListeningPrompt = voiceIsListening && draft.length === 0;
  const holdToTalk = useComposerHoldToTalk({
    enabled: canHoldToTalk({
      editable: canUseComposer && !composerLayout.input.disabled,
      draftEmpty: draft.length === 0 && composerQuoteCount === 0,
      voiceBusy: voiceIsBusy,
      voiceStartPending,
      sending,
    }),
    focused: screenFocused,
    tapEnabled: canUseComposer && !composerLayout.input.disabled && !voiceIsBusy && !voiceStartPending && !sending && !voiceBubbleShown,
    inputFocused: composerFocused,
    onHoldStart: () => {
      composerPillOpen.finishOpening();
      onHoldToTalkStart();
    },
    onAction: (action, trace) => onHoldToTalkAction(action, composerOpenForEdit, trace),
    onHoldActiveChange: onHoldToTalkActiveChange,
    onShortPress: composerCollapsedPress ?? (() => composerInputRef.current?.focus({ showKeyboard: true })),
    hybridDriver: holdToTalkHybridDriver,
    draftSnapshotRef: voiceDraftSnapshotRef,
    accessibilityLabel: t('session.screen.composerPlaceholder'),
    testID: 'session.holdToTalk',
  });
  openVoiceOverlayRef.current = holdToTalk.tapOverlayAvailable ? holdToTalk.openTapOverlay : null;
  voiceOverlayAvailableRef.current = holdToTalk.tapOverlayAvailable;
  useVoiceSendHandoff(holdToTalk.pendingSend !== null, beginSendHandoff);
  useLayoutEffect(() => onVoiceSendPending(holdToTalk.pendingSend), [holdToTalk.pendingSend, onVoiceSendPending]);
  const voiceSendPending = voiceBubbleShown || holdToTalk.pendingSend !== null || holdToTalk.finishingEdit;
  const voiceSendProcessing = useMobileVoiceProcessingIndicator(
    voiceSendPending && !voiceBubbleShown ? 'submitting' : 'idle',
  ).showProcessing;
  const composerPlaceholder = holdToTalk.available && !composerFocused
    && !composerLayout.input.disabled && !voiceIsBusy && !voiceStartPending
    ? t('session.screen.holdToTalkPlaceholder')
    : composerLayout.input.placeholder;
  const voiceSettingsActionVisible = holdToTalk.notice
    ? holdToTalk.notice === 'micDenied'
    : canOpenVoiceSettings;
  const voiceStatusText = holdToTalk.noticeText
    ?? voiceError
    ?? (voiceSpeakerFiltered ? t('composer.voice.speakerFiltered') : null);
  const voiceStatusVisible = (voiceUiAvailable || holdToTalk.notice != null) && Boolean(voiceStatusText);

  const composerVoiceHoldActive = resolveComposerVoiceHoldActive({
    armed: composerVoiceHoldArmed,
    draftText: visibleDraft,
  });
  const composerCardActive = !voiceBubbleShown && ((canUseComposer && (composerFocused || composerPillOpen.opening || composerDragOpen))
    || modelSheetOpen
    || permissionSheetOpen
    || voiceStartPending
    || voiceIsBusy
    || composerVoiceHoldActive
    || holdToTalk.minimized !== null
    || (holdToTalk.keepCardOpen && visibleDraft.length > 0));
  useEffect(() => {
    if (!voiceBubbleShown) return;
    setComposerVoiceHoldArmed(false);
    composerInputRef.current?.blur();
    Keyboard.dismiss();
  }, [voiceBubbleShown]);
  const recommendationPresentation = usePromptRecommendationVisibility(sessionId, draft, composerCardActive, keyboardState.visible);
  const visibleRecommendation = promptRecommendation && recommendationPresentation.visible
    && !composerQuoteCount && !attachmentCount && !pendingUploadCount
    && canUseComposer && !canStopComposer && !sending && !queueBusy
    && !voiceIsBusy && !voiceStartPending && !voiceBubbleShown && !modelSheetOpen && !permissionSheetOpen
    ? promptRecommendation : null;
  const acceptRecommendation = useCallback(() => {
    if (!visibleRecommendation || source.getSnapshot().document !== composerDocument) return;
    recommendationPresentation.hide();
    setComposerDraft(visibleRecommendation);
    composerInputRef.current?.focus();
  }, [visibleRecommendation, source, composerDocument, recommendationPresentation.hide, setComposerDraft, composerInputRef]);
  const [prSheetActive, setPrSheetActive] = useState(false);
  const prRows = useSessionPrStrip(prDeviceId, sessionId, prEnabled && !!prDeviceId, prRefreshKey);
  const prSummary = useMemo(() => prCapsuleSummary(prRows), [prRows]);
  const headlineKind = prSummary?.beads[0] ? prCapsuleKind(prSummary.beads[0]) : null;
  const urgentPr = headlineKind === 'failed' || headlineKind === 'conflict';
  const showPr = !!prSummary && (urgentPr || (!composerCardActive && !keyboardState.visible));
  const showHeader = split && !!(renderActivity || visibleRecommendation || showPr);
  const mountHeader = showHeader || (split && prSheetActive && !!prDeviceId);
  const stopInHeader = !!renderActivity && composerCardActive && !showPr && !voiceIsBusy && !voiceStartPending
    && (composerSendSlotIsStop || composerShowInlineStop);
  const headerHeight = showHeader ? MOBILE_COMPOSER_MIN_TOUCH_TARGET + spacing.xs : 0;
  useComposerCardTransition(composerCardActive, keyboardState, modelSheetOpen || permissionSheetOpen, showHeader);
  const composerChromeHeight = useMemo(() => {
    const statusReserve = voiceStatusVisible
      ? COMPOSER_STATUS_ROW_RESERVED_HEIGHT + COMPOSER_STACK_GAP_HEIGHT
      : 0;
    const rowChrome = composerCardActive
      ? COMPOSER_CARD_ROW_CHROME_HEIGHT
      : COMPOSER_INPUT_ROW_CHROME_HEIGHT;
    const attachmentErrorReserve = attachmentError && !composerCardActive ? COMPOSER_COLLAPSED_ERROR_HEIGHT : 0;
    return (
      COMPOSER_VERTICAL_PADDING_HEIGHT + headerHeight + statusReserve + attachmentErrorReserve + rowChrome + composerAttachmentTrayHeight
    );
  }, [attachmentError, composerAttachmentTrayHeight, composerCardActive, headerHeight, voiceStatusVisible]);
  const composerInputMaxContentHeight = useMemo(() => {
    const availableHeight = nativeShellLayout.composerMaxHeight - composerChromeHeight;
    return Math.min(
      COMPOSER_INPUT_MAX_CONTENT_HEIGHT,
      Math.max(COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT, availableHeight),
    );
  }, [composerChromeHeight, nativeShellLayout.composerMaxHeight]);
  const handleComposerSnapToAuto = useCallback(() => {
    holdToTalk.closeCard();
    setComposerVoiceHoldArmed(false);
    composerInputRef.current?.blur();
  }, [holdToTalk.closeCard]);
  const handleGrabberTouchActiveChange = useCallback((active: boolean) => {
    onDragActiveChange(active);
    composerScrollViewRef.current?.setNativeProps({
      scrollEnabled: active ? false : composerScrollEnabledRef.current,
    });
  }, [onDragActiveChange]);
  const composerShellHasScrollableContent = attachmentCount > 0
    || pendingUploadCount > 0
    || attachmentError !== null
    || composerTrigger.kind === 'slash'
    || composerTrigger.kind === 'at';
  const composerShellScrolls = (nativeShellLayout.composerScrollEnabled || composerTrigger.kind !== 'none' || !!attachmentError)
    && composerShellHasScrollableContent;
  const composerResize = useComposerResize({
    autoMaxContentHeight: composerInputMaxContentHeight,
    bodyDragEnabled: holdToTalk.minimized === null && canUseComposer && (composerCardActive ? !composerShellScrolls : !composerLayout.input.disabled),
    onDragOpenChange: handleComposerDragOpenChange,
    onDragOpenCommit: handleComposerDragOpenCommit,
    collapsed: !composerCardActive,
    minFrameHeight: Platform.OS !== 'ios' && voiceIsListening ? MOBILE_COMPOSER_MIN_TOUCH_TARGET : undefined,
    composerChromeHeight,
    contentHeight: composerEffectiveContentHeight,
    keyboardHeight: keyboardState.visible ? keyboardState.height : 0,
    onGrabberTouchActiveChange: handleGrabberTouchActiveChange,
    onSnapToAuto: handleComposerSnapToAuto,
    pullThrough: composerPullThrough,
    singleLineContentHeight: COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT,
    windowHeight: windowDimensions.height,
  });
  const composerResizeReset = composerResize.reset;
  useEffect(() => {
    if (draft.length === 0) {
      composerResizeReset();
      setComposerVoiceHoldArmed(false);
    }
  }, [draft, composerResizeReset]);
  const composerInputIsMultiline = composerResize.dragging
    || composerResize.mode === 'manual'
    || (visibleDraft.length > 0
      && (draft.includes('\n') || composerEffectiveContentHeight > COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD));
  const collapsedDraftPreview = draftMovedToBubble && (draft.length > 0 || composerDocumentHasContent(composerDocument)) ? composerPlaceholder : split && usesNativeComposer && !composerCardActive && composerInputIsMultiline
    && canUseComposer && !composerLayout.input.disabled && composerDocument.nodes.every(node => node.type === 'text')
    ? draft.trimStart().replace(/[\r\n]+/g, ' ') : undefined;
  const composerInputVisibleHeight = composerResize.visibleContentHeight;
  const composerInputScrollEnabled = composerResize.scrollEnabled;
  const composerScrollEnabled = composerShellScrolls && !composerResize.dragging;
  composerScrollEnabledRef.current = composerScrollEnabled;
  const resizeActive = composerResize.active;
  const manualResize = composerResize.mode === 'manual';
  const expandedMaxHeight = composerResize.maxFrameHeight + composerChromeHeight;
  const autoMaxHeight = nativeShellLayout.composerMaxHeight;
  const composerContainerStyle = useAnimatedStyle(() => ({
    maxHeight: resizeActive.value || manualResize ? expandedMaxHeight : autoMaxHeight,
  }));
  const handleComposerInputContentSizeChange = useCallback((event: TextInputContentSizeChangeEvent) => {
    const nextHeight = Math.max(
      COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT,
      Math.ceil(event.nativeEvent.contentSize.height),
    );
    setComposerInputContentHeight((currentHeight) =>
        Math.abs(currentHeight - nextHeight) < 1 ? currentHeight : nextHeight
    );
  }, []);
  const handleComposerRichInputHeight = useCallback((height: number) => {
    const nextHeight = Math.max(COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT, Math.ceil(height));
    setComposerInputContentHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) < 1 ? currentHeight : nextHeight,
    );
  }, []);
  const handleVoiceDraftTextLayout = useCallback(() => {
    const block = voiceDraftMeasuredBlockRef.current;
    const caret = voiceDraftCaretRef.current;
    if (!block || !caret) return;
    caret.measureLayout(block, (x, y) => {
      if (caret !== voiceDraftCaretRef.current || block !== voiceDraftMeasuredBlockRef.current) return;
      const nextFrame = { left: Math.max(0, Math.round(x)), top: Math.max(0, Math.round(y)) };
      setVoiceDraftCaretFrame((current) => current.left === nextFrame.left && current.top === nextFrame.top ? current : nextFrame);
    }, () => undefined);
  }, []);

  const voiceDraftInsertionEnd = composerInputRef.current?.getSelection(draft).end ?? draft.length;
  const renderComposerInputOverlay = () => voiceIsListening && usesNativeComposer ? (
    <Pressable accessibilityLabel={t('session.common.voiceStopRecording')} accessibilityRole="button" onPress={voiceDraftTap.onPress} onTouchStart={voiceDraftTap.onTouchStart} onTouchMove={voiceDraftTap.onTouchMove} onTouchEnd={voiceDraftTap.onTouchEnd} onTouchCancel={voiceDraftTap.onTouchCancel} style={styles.voiceDraftOverlay} testID="session.voiceDraftOverlay" />
  ) : voiceIsListening ? (
    <Pressable
      accessibilityLabel={t('session.common.voiceStopRecording')}
      accessibilityRole="button"
      onPress={voiceDraftTap.onPress}
      onTouchStart={voiceDraftTap.onTouchStart}
      onTouchMove={voiceDraftTap.onTouchMove}
      onTouchEnd={voiceDraftTap.onTouchEnd}
      onTouchCancel={voiceDraftTap.onTouchCancel}
      style={styles.voiceDraftOverlay}
      testID="session.voiceDraftOverlay"
    >
      <ScrollView
        ref={voiceDraftScrollRef}
        contentContainerStyle={[
          styles.voiceDraftOverlayContent,
          !composerCardActive && styles.voiceDraftOverlayContentGeometric,
        ]}
        onContentSizeChange={() => {
          requestAnimationFrame(() => {
            voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
          });
        }}
        onLayout={() => {
          requestAnimationFrame(() => {
            voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
          });
        }}
        pointerEvents="none"
        scrollEnabled={composerInputScrollEnabled}
        showsVerticalScrollIndicator={false}
        style={styles.voiceDraftScroll}
      >
        {voiceDraftShowsListeningPrompt ? (
          <View style={styles.voiceDraftListeningPrompt}>
            <VoiceMicWaveCaret color={colors.textPrimary} testID="session.voiceMicCaret" />
            <Text style={styles.voiceDraftListeningText}>{composerLayout.input.placeholder}</Text>
          </View>
        ) : (
          <View ref={voiceDraftMeasuredBlockRef} collapsable={false} style={styles.voiceDraftMeasuredBlock}>
            <Text onTextLayout={handleVoiceDraftTextLayout} style={styles.voiceDraftText}>
              {draft.slice(0, voiceDraftInsertionEnd)}
              <VoiceMicWaveCaret color={colors.textPrimary} testID="session.voiceMicCaret" viewRef={voiceDraftCaretRef} />
              {draft.slice(voiceDraftInsertionEnd)}
            </Text>
          </View>
        )}
      </ScrollView>
    </Pressable>
  ) : null;

  useEffect(() => {
    if (!voiceIsListening) return undefined;
    const frame = requestAnimationFrame(() => {
      voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [composerInputContentHeight, composerInputVisibleHeight, draft, voiceDraftCaretFrame.top, voiceIsListening]);

  useEffect(() => {
    if (voiceIsListening && draft.length > 0) return;
    setVoiceDraftCaretFrame({ left: 0, top: 0 });
  }, [draft.length, voiceIsListening]);


  const controls = renderControls({
    composerLayout, composerSendUnavailableReason, composerStopDisabledReason, composerStopDisabled,
    composerShowInlineStop: composerShowInlineStop && !stopInHeader,
    composerSendSlotIsStop: composerSendSlotIsStop && !stopInHeader,
    composerShowSendButton: composerShowSendButton || stopInHeader,
    composerShowVoiceCallButton, composerSendDisabled: composerSendDisabled || voiceSendPending, voiceSendPending, voiceSendProcessing, voiceIsListening, voiceIsProcessing,
    voiceProcessingIndicator, voiceIsBusy, voiceRecordingTimer, composerVoicePlacement,
  });
  const attachmentStatus = attachmentError ? (
    <Text numberOfLines={composerCardActive ? COMPOSER_ATTACHMENT_ERROR_MAX_LINES : 1} style={styles.attachmentErrorText} testID="session.attachmentStatus">
      {attachmentError}
    </Text>
  ) : null;
  const suggestion = visibleRecommendation ? (
    <PromptRecommendation
      key={`${sessionId}:${visibleRecommendation}`}
      inline={split}
      relatedNumber={showPr && prSummary && 'number' in prSummary.headline ? prSummary.headline.number : undefined}
      prompt={visibleRecommendation}
      onAccept={acceptRecommendation}
      onDismiss={onDismissPromptRecommendation}
    />
  ) : null;
  return (
    <>
      <ComposerBackdropStart onLayout={onInputTopLayout}>
        {!split && suggestion ? (
          <View style={{ paddingHorizontal: composerTouchLayout.composerPaddingHorizontal }}>{suggestion}</View>
        ) : null}
      </ComposerBackdropStart>
              <Reanimated.View
                style={[
                  styles.composer,
                  composerContainerStyle,
                  {
                    paddingHorizontal: composerTouchLayout.composerPaddingHorizontal,
                  },
                ]}
                testID="session.composer"
              >
                {voiceStatusVisible ? (
                  <View style={styles.voiceStatusRow}>
                    <Text style={styles.voiceStatusText} testID="session.voiceStatus">
                      {voiceStatusText}
                    </Text>
                    {voiceSettingsActionVisible ? (
                      <RouteActionButton
                        accessibilityLabel={t('session.common.openMicPermission')}
                        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                        onPress={openVoiceSettings}
                        style={styles.voiceCancelButton}
                        testID="session.voiceSettingsButton"
                      >
                        <Settings color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                      </RouteActionButton>
                    ) : canRetryVoice && (voiceError || holdToTalk.notice === 'failed') && !voiceIsBusy && !voiceStartPending ? (
                      <Pressable
                        accessibilityLabel={t('composer.voice.retryRecognition')}
                        accessibilityRole="button"
                        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                        onPress={retryVoiceRecording}
                        style={({ pressed }) => [styles.voiceRetryButton, pressed && styles.voiceRetryButtonPressed]}
                        testID="session.voiceRetryButton"
                      >
                        <Text numberOfLines={1} style={styles.voiceRetryButtonText}>
                          {t('composer.voice.retryRecognition')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
                {!composerCardActive && attachmentStatus}
                {mountHeader ? (
                  <View
                    pointerEvents="box-none"
                    style={showHeader ? styles.composerHeader : styles.composerHeaderHidden}
                    testID="session.composerHeader"
                  >
                    {showHeader ? (
                      renderActivity ? (
                        <View style={styles.composerProgress}>
                          {renderActivity(showPr && windowDimensions.width < 370)}
                        </View>
                      ) : suggestion
                    ) : null}
                    {showHeader && stopInHeader ? controls.headerStop : null}
                    {((showPr && prSummary) || prSheetActive) && prDeviceId ? (
                      <ComposerPrButton
                        deviceId={prDeviceId}
                        onSheetActiveChange={setPrSheetActive}
                        rows={prRows}
                        summary={prSummary}
                        triggerHidden={!showHeader || !showPr}
                      />
                    ) : null}
                  </View>
                ) : null}
                <View pointerEvents={voiceBubbleShown ? 'none' : 'auto'} style={split ? styles.composerSplitRow : styles.composerScrollFrame}>
                  {!composerCardActive && !voiceBubbleShown && controls.detachedAttachment ? (
                    <ComposerFrame
                      expanded={false}
                      style={{ width: composerDock.pillHeight, height: composerDock.pillHeight }}
                      testID="session.detachedAttachment"
                    >
                      {controls.detachedAttachment}
                    </ComposerFrame>
                  ) : null}
                  <ComposerFrame
                    expanded={composerCardActive}
                    expandToken={composerPillOpen.expandToken}
                    unframed={!nativeComposerFrameAvailable}
                    style={split ? styles.composerSplitInput : styles.composerScrollFrame}
                  >
                    <View onTouchStart={recommendationPresentation.hide} style={[
                      styles.composerSurface,
                      compactComposer && !composerCardActive && styles.composerSurfaceCompact,
                    ]}>
                      <ResizableComposerInputRow resize={composerResize}
                        key={sessionId}
                        onKeyboardVoice={onKeyboardVoice}
                        keyboardVoiceEnabled={canUseComposer && voiceUiAvailable && !voiceBubbleShown}
                        frameOutside={nativeComposerFrameAvailable}
                        bodyScrollGesture={composerResize.scrollGesture}
                        bodyScrollRef={composerScrollViewRef}
                        bodyScrollTestID="session.composerScroll"
                        bodyScrollEnabled={composerScrollEnabled}
                        collapsedHeight={composerDock.enabled ? composerDock.pillHeight : undefined}
                        collapsedOverflowText={collapsedDraftPreview}
                        collapsedOverflowMuted={draftMovedToBubble}
                        collapsedOpensEditor={!voiceBubbleShown}
                        onCollapsedPress={voiceBubbleShown ? ignoreCollapsedPress : composerCollapsedPress ?? (collapsedDraftPreview ? focusComposer : undefined)}
                        accessibilityLabel={t('session.screen.composerPlaceholder')}
                        accessibilityHint={composerLayout.input.disabledReason ?? undefined}
                        accessoryAbove={<>{controls.attachmentTray}{attachmentStatus}</>}
                        onAccessoryAboveHeightChange={setComposerAttachmentTrayHeight}
                        autoFocus={visualFocusComposer}
                        cardActive={composerCardActive}
                        caretHidden={voiceIsListening}
                        compact={compactComposer && !composerCardActive}
                        editable={!composerLayout.input.disabled}
                        floatingVoiceButton={voiceUiAvailable ? controls.voiceButton : undefined}
                        cursorColor={colors.inputCaret}
                        inputFrameAnimatedStyle={composerResize.frameStyle}
                        inputFrameRef={composerResize.textFrameRef}
                        collapseProgress={composerResize.collapseProgress}
                        inputFrameMinHeight={Platform.OS !== 'ios' && voiceIsListening ? MOBILE_COMPOSER_MIN_TOUCH_TARGET : undefined}
                        onHardwareSubmit={controls.onHardwareSubmit}
                        inputElement={
                          <ComposerRichInput
                            ref={composerInputRef}
                            preserveEditsBeforeSendClear={preserveEditsBeforeSendClear}
                            accessibilityHint={composerLayout.input.disabledReason ?? undefined}
                            accessibilityLabel={t('session.screen.composerPlaceholder')}
                            document={composerDocument}
                            editable={!composerLayout.input.disabled && !voiceBubbleShown}
                            height={composerInputVisibleHeight}
                            animatedHeight={composerResize.contentHeight}
                            hidden={!!collapsedDraftPreview || (voiceIsListening && !usesNativeComposer)}
                            caretHidden={voiceIsListening || voiceCaretPlacementPending}
                            maxHeight={composerResize.inputMaxHeight}
                            opticalPadding={composerCardActive}
                            onBlur={() => {
                              setComposerFocused(false);
                              setComposerVoiceHoldArmed(false);
                            }}
                            onChangeDocument={applyRichComposerChange}
                            onFocus={() => {
                              holdToTalk.closeCard();
                              setComposerFocused(true);
                              composerPillOpen.finishOpening();
                            }}
                            onHardwareSubmit={controls.onHardwareSubmit}
                            onHeightChange={handleComposerRichInputHeight}
                            onScrollEdgeChange={composerResize.setTextScrollEdge}
                            {...composerImagePasteHandlers}
                            placeholder={voiceIsListening ? '' : composerPlaceholder}
                            resolveSessionLinkLabel={resolvePastedSessionLinkLabel}
                            testID="session.composerRichInput"
                            theme={{
                              background: colors.chatCodeSurface,
                              border: colors.border,
                              chip: colors.surfaceChip,
                              focus: colors.inputCaret,
                              placeholder: colors.textPlaceholder,
                              text: colors.textPrimary,
                              textSecondary: colors.textSecondary,
                            }}
                          />
                        }
                        recordingContent={holdToTalk.minimized ? (
                          <MinimizedVoiceTranscript recording={holdToTalk.minimized} draft={draft} snapshot={voiceDraftSnapshotRef.current} nativeInput={usesNativeComposer} />
                        ) : null}
                        inputOverlay={renderComposerInputOverlay()}
                        holdToTalk={holdToTalk.element}
                        inputStyle={voiceIsListening ? styles.inputVoiceHidden : undefined}
                        inputTestID="session.composerInput"
                        leading={controls.leading}
                        rowStyle={split && !composerCardActive && styles.composerSplitPill}
                        maxHeight={composerResize.inputMaxHeight}
                        multilineShape={!composerCardActive && composerInputIsMultiline}
                        onBlur={() => {
                          setComposerFocused(false);
                          setComposerVoiceHoldArmed(false);
                        }}
                        onChangeText={setComposerDraft}
                        onContentSizeChange={handleComposerInputContentSizeChange}
                        onFocus={() => {
                          holdToTalk.closeCard();
                          setComposerFocused(true);
                          handleComposerInputPressIn();
                        }}
                        {...composerImagePasteHandlers}
                        onPressIn={handleComposerInputPressIn}
                        placeholder={voiceIsListening ? '' : composerPlaceholder}
                        placeholderTextColor={colors.textPlaceholder}
                        pullThrough={composerPullThrough}
                        grabberTestID="session.composerResizeGrabber"
                        scrollEnabled={composerInputScrollEnabled}
                        selectionColor={colors.inputCaret}
                        testID="session.composerInputRow"
                        toolbar={holdToTalk.minimized
                          ? <MinimizedVoiceToolbar recording={holdToTalk.minimized} draft={draft} plain={split} />
                          : controls.toolbar}
                        trailing={composerCardActive ? null : controls.trailing}
                        value={draft}
                        voicePlacement={composerVoicePlacement}
                      />
                    </View>
                  </ComposerFrame>
                </View>
              </Reanimated.View>
    </>

  );
}

function SessionSearchSheet({
  activeIndex,
  hasOlderMessages,
  hitCount,
  keyboardAvoidingBehavior,
  loadingEarlier,
  onChangeQuery,
  onClose,
  onLoadEarlier,
  onMove,
  query,
  sheetMaxHeight,
  visible,
}: {
  activeIndex: number;
  hasOlderMessages: boolean;
  hitCount: number;
  keyboardAvoidingBehavior: 'height' | 'padding' | undefined;
  loadingEarlier: boolean;
  onChangeQuery(value: string): void;
  onClose(): void;
  onLoadEarlier(): void;
  onMove(direction: 'previous' | 'next'): void;
  query: string;
  sheetMaxHeight: number;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const normalizedQuery = query.trim();
  const hasHits = hitCount > 0;
  const loadEarlierAction = localizeSearchLoadEarlierAction(buildSearchLoadEarlierAction({
    hasHits,
    hasOlderMessages,
    loading: loadingEarlier,
    query,
  }), hasHits, t);
  const counter = normalizedQuery
    ? hasHits ? `${activeIndex + 1} / ${hitCount}` : '0 / 0'
    : t('session.screen.searchEnterKeyword');
  if (Platform.OS === 'ios') {
    return (
      <SessionSearchNative
      visible={visible}
      query={query}
      counter={counter}
      hasHits={hasHits}
      loadEarlier={loadEarlierAction}
      onChangeQuery={onChangeQuery}
      onClose={onClose}
      onMove={onMove}
      onLoadEarlier={onLoadEarlier}
    />
    );
  }
  return (
    <SheetModal
      backdropTestID="search.backdrop"
      keyboardAvoiding
      keyboardAvoidingBehavior={keyboardAvoidingBehavior}
      onBackdropPress={onClose}
      onRequestClose={onClose}
      visible={visible}
    >
      <SafeAreaView
        style={[styles.adhocSheet, { maxHeight: sheetMaxHeight }]}
        testID="search.sheet"
      >
        <BlurBackdrop intensity={32} overlayColor={colors.surfaceGlassPanel} />
        <SheetGrabber style={styles.adhocSheetGrabber} />
        <View style={styles.adhocSheetHeader}>
          <View style={styles.adhocSheetHeaderText}>
            <Text style={styles.adhocSheetTitle}>{t('session.screen.searchTitle')}</Text>
          </View>
        </View>
        <View style={styles.searchPanel} testID="session.searchPanel">
          <View style={styles.searchInputPill}>
            <Search color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            <TextInput
              accessibilityLabel={t('session.screen.searchPlaceholder')}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus={visible}
              onChangeText={onChangeQuery}
              placeholder={t('session.screen.searchPlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              returnKeyType="search"
              style={styles.searchInput}
              testID="session.searchInput"
              value={query}
            />
            {query ? (
              <Pressable
                accessibilityLabel={t('devices.detail.search.clearA11y')}
                accessibilityRole="button"
                onPress={() => onChangeQuery('')}
                style={({ pressed }) => [styles.searchClearButton, pressed && mobileInteractionStyles.pressed]}
                testID="session.searchClearButton"
              >
                <X color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              </Pressable>
            ) : null}
          </View>
          <View style={styles.searchToolbar}>
            <Text style={styles.searchCounter} testID="session.searchCounter">
              {counter}
            </Text>
            <View style={styles.searchButtons}>
              <RouteActionButton
                accessibilityLabel={t('session.screen.searchPrevious')}
                disabled={!hasHits}
                onPress={() => onMove('previous')}
                hitSlop={5}
                style={styles.searchNavButton}
                testID="session.searchPreviousButton"
              >
                <ChevronUp color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
              </RouteActionButton>
              <RouteActionButton
                accessibilityLabel={t('session.screen.searchNext')}
                disabled={!hasHits}
                onPress={() => onMove('next')}
                hitSlop={5}
                style={styles.searchNavButton}
                testID="session.searchNextButton"
              >
                <ChevronDown color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
              </RouteActionButton>
            </View>
          </View>
          {loadEarlierAction.visible ? (
            <RouteActionButton
              accessibilityLabel={loadEarlierAction.accessibilityLabel}
              disabled={loadEarlierAction.disabled}
              onPress={onLoadEarlier}
              style={styles.searchLoadEarlierButton}
              testID="session.searchLoadEarlierButton"
            >
              <Text style={styles.searchLoadEarlierText}>{loadEarlierAction.label}</Text>
            </RouteActionButton>
          ) : null}
        </View>
      </SafeAreaView>
    </SheetModal>
  );
}

function SessionSyncPlaceholder(props: Omit<ComponentProps<typeof SessionSyncPanel>, 'ActionButton'>) {
  return <SessionSyncPanel {...props} ActionButton={RouteActionButton} />;
}

function MessageHistoryToggle({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <RouteActionButton
      accessibilityLabel={expanded ? t('session.screen.collapseHistory') : t('session.screen.expandHistory')}
      onPress={onToggle}
      style={styles.historyToggle}
      testID="session.pendingHistoryToggle"
    >
      <Text style={styles.historyToggleTitle}>{expanded ? t('session.screen.collapseHistory') : t('session.screen.expandHistory')}</Text>
    </RouteActionButton>
  );
}

function readRouteParam(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildMobileVoiceSessionRefinementContext(
  draftText: string,
  items: readonly MobileMessageRenderItem[],
  selection: { start: number; end: number },
) {
  const selectionBefore = takeRefinementContextTail(draftText.slice(0, selection.start));
  const selectionAfter = draftText.slice(selection.end, selection.end + 1200);
  const replyToMessage = findLastAssistantMessageText(items);
  return {
    selectionBefore: selectionBefore || undefined,
    selectedText: draftText.slice(selection.start, selection.end).slice(0, 1200) || undefined,
    selectionAfter: selectionAfter || undefined,
    replyToMessage: replyToMessage || undefined,
  };
}

function findLastAssistantMessageText(items: readonly MobileMessageRenderItem[]): string {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    if (item.type === 'message' && item.message.kind === 'assistant' && !item.message.isStreaming) {
      return truncateRefinementReply(item.message.body);
    }
    if (item.type === 'work_group') {
      const nested = findLastAssistantMessageText(item.children);
      if (nested) return nested;
    }
    if (item.type === 'subagent_group') {
      const nested = findLastAssistantMessageText(item.childItems);
      if (nested) return nested;
    }
  }
  return '';
}

interface RouteActionButtonProps {
  accessibilityHint?: string;
  accessibilityLabel: string;
  active?: boolean;
  busy?: boolean;
  children: ReactNode;
  delayLongPress?: number;
  disabled?: boolean;
  disabledStyle?: StyleProp<ViewStyle>;
  hitSlop?: PressableProps['hitSlop'];
  nativeID?: string;
  onLayout?: PressableProps['onLayout'];
  onLongPress?: () => void;
  onPress?: () => void;
  onPressIn?: PressableProps['onPressIn'];
  onPressOut?: PressableProps['onPressOut'];
  onResponderMove?: PressableProps['onResponderMove'];
  pressInFallback?: boolean;
  onTouchCancel?: PressableProps['onTouchCancel'];
  pointerEvents?: PressableProps['pointerEvents'];
  pressedStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const RouteActionButton = forwardRef<ViewInstance, RouteActionButtonProps>(function RouteActionButton({
  accessibilityHint,
  accessibilityLabel,
  active = false,
  busy = false,
  children,
  delayLongPress,
  disabled = false,
  disabledStyle,
  hitSlop,
  nativeID,
  onLayout,
  onLongPress,
  onPress,
  onPressIn,
  onPressOut,
  onResponderMove,
  onTouchCancel,
  pointerEvents,
  pressInFallback = false,
  pressedStyle,
  style,
  testID,
}, ref) {
  const styles = useThemedStyles(makeStyles);
  const resolvedDisabledStyle = disabledStyle === undefined ? styles.sendButtonDisabled : disabledStyle;
  const resolvedPressedStyle = pressedStyle === undefined ? styles.routeButtonPressed : pressedStyle;
  const interactionDisabled = disabled || busy || !onPress;
  const pressFallback = useComposerPressFallback({
    enabled: Platform.OS === 'android' && pressInFallback && !interactionDisabled,
    onPress: () => onPress?.(),
  });
  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    pressFallback.beginPress(event.nativeEvent.pageX, event.nativeEvent.pageY);
    onPressIn?.(event);
  }, [onPressIn, pressFallback]);
  const handlePress = useCallback(() => {
    if (pressFallback.finishPress()) return;
    onPress?.();
  }, [onPress, pressFallback]);
  const handlePressMove = useCallback((event: GestureResponderEvent) => {
    pressFallback.movePress(event.nativeEvent.pageX, event.nativeEvent.pageY);
  }, [pressFallback]);
  return (
    <Pressable
      ref={ref}
      accessibilityHint={accessibilityHint}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{
        busy: busy || undefined,
        disabled: interactionDisabled,
        selected: active || undefined,
      }}
      delayLongPress={delayLongPress}
      disabled={interactionDisabled}
      hitSlop={hitSlop}
      nativeID={nativeID}
      onLayout={onLayout}
      onLongPress={interactionDisabled ? undefined : onLongPress}
      onPress={interactionDisabled ? undefined : handlePress}
      onPressIn={interactionDisabled ? undefined : handlePressIn}
      onPressMove={interactionDisabled ? undefined : handlePressMove}
      onPressOut={interactionDisabled ? undefined : onPressOut}
      onResponderMove={interactionDisabled ? undefined : onResponderMove}
      onTouchCancel={interactionDisabled ? undefined : onTouchCancel}
      pointerEvents={pointerEvents}
      style={({ pressed }) => [
        style,
        pressed && resolvedPressedStyle,
        interactionDisabled && resolvedDisabledStyle,
      ]}
      testID={testID}
    >
      {children}
    </Pressable>
  );
});

function ComposerRuntimePill({
  accessibilityLabel,
  disabled = false,
  effortTestID,
  errorTone = false,
  icon: Icon,
  fastOn = false,
  label,
  secondaryLabel,
  shortcut,
  suffixLabel,
  leading,
  onPress,
  testID,
  tone,
}: {
  accessibilityLabel?: string;
  disabled?: boolean;
  effortTestID?: string;
  errorTone?: boolean;
  icon?: typeof Hand;
  fastOn?: boolean | 'ultrafast';
  label: string;
  secondaryLabel?: string;
  shortcut?: ComposerEffortShortcut | null;
  suffixLabel?: string;
  leading?: ReactNode;
  onPress(): void;
  testID: string;
  tone?: 'bypassPermissions';
}) {
  const { colors } = useTheme();
  const color = tone === 'bypassPermissions' ? colors.statusAccent : colors.textSecondary;
  const resolvedLeading = leading ?? (Icon
    ? <Icon color={color} size={iconSize.sm} strokeWidth={iconStroke.regular} />
    : null);
  return (
    <ComposerModelEffortPill
      accessibilityLabel={accessibilityLabel ?? label}
      disabled={disabled}
      effortTestID={effortTestID}
      errorTone={errorTone}
      fallbackFastOn={fastOn}
      fallbackSuffixLabel={suffixLabel}
      label={label}
      leading={resolvedLeading}
      onPress={onPress}
      secondaryLabel={secondaryLabel}
      shortcut={shortcut}
      testID={testID}
    />
  );
}

function ComposerActivityStatus({
  inline,
  compact,
  availableRegion,
  sessionKey,
  reconnectAttempt,
  pendingRecovery = null,
  preparationLabel = null,
  sideTaskRunning,
  startedAt,
  rateStartedAt = startedAt,
  streaming = false,
  tokenUsage,
  agentKind,
  outputTokens: reportedOutputTokens,
  generationDurationMs: reportedGenerationDurationMs,
  generationReliable: reportedGenerationReliable,
  tokenSpeed,
  generationActive,
  replyStreaming,
  visible,
  slowSendPhase = null,
}: {
  inline: boolean;
  compact: boolean;
  availableRegion?: LayoutRect;
  sessionKey: string;
  reconnectAttempt: RemoteSessionRunStatus['reconnectAttempt'];
  pendingRecovery?: { label: string; attempt?: number; maxAttempts?: number; recoveryAction?: boolean } | null;
  preparationLabel?: string | null;
  sideTaskRunning: boolean;
  startedAt: number | null;
  rateStartedAt?: number | null;
  streaming?: boolean;
  tokenUsage: number;
  agentKind?: string | null;
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
  generationActive: boolean;
  replyStreaming: boolean;
  visible: boolean;
  slowSendPhase?: SlowSendPhase | null;
}) {
  const outputTokens = tokenSpeed?.tokens ?? reportedOutputTokens;
  const generationDurationMs = tokenSpeed?.elapsedMs ?? reportedGenerationDurationMs;
  const generationReliable = tokenSpeed ? true : reportedGenerationReliable;
  const styles = useThemedStyles(makeStyles);
  const pillStyles = useThemedStyles(makeComposerActivityPillStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!visible || !startedAt) {
      setElapsed(0);
      return undefined;
    }
    const updateElapsed = () => {
      setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    updateElapsed();
    const interval = setInterval(updateElapsed, 1000);
    return () => clearInterval(interval);
  }, [startedAt, visible]);

  const samplerStartedAt = rateStartedAt === undefined ? startedAt : rateStartedAt;
  const rateHistory = useRunningTokenRateHistory({
    sessionKey,
    startedAt: samplerStartedAt,
    outputTokens,
    generationDurationMs,
    generationReliable: (tokenSpeed ? true : generationReliable && visible) && !reconnectAttempt && !sideTaskRunning && !preparationLabel,
    tokenSpeed,
    streaming,
  });

  if (pendingRecovery && (pendingRecovery.recoveryAction || !reconnectAttempt)) {
    if (inline) return (
      <View style={styles.composerProgressLine} testID="session.composerActivityStatus">
        <Sparkles size={iconSize.md} color={colors.statusAccent} strokeWidth={iconStroke.regular} />
        <Text numberOfLines={1} accessibilityLiveRegion="polite" style={styles.composerHeaderLabel}>{pendingRecovery.label}</Text>
        {pendingRecovery.attempt !== undefined && pendingRecovery.maxAttempts !== undefined ? (
          <Text style={styles.composerHeaderMetric}>{pendingRecovery.attempt}/{pendingRecovery.maxAttempts}</Text>
        ) : null}
      </View>
    );
    return (
      <View
        pointerEvents="box-none"
        style={pillStyles.composerActivityStatus}
        testID="session.composerActivityStatus"
      >
        <ComposerActivityPill label={pendingRecovery.label} live={pendingRecovery.recoveryAction}>
          {pendingRecovery.attempt !== undefined && pendingRecovery.maxAttempts !== undefined ? (
            <Text style={[pillStyles.composerActivityStatusText, pillStyles.composerActivityProgressText]}>
              {pendingRecovery.attempt}/{pendingRecovery.maxAttempts}
            </Text>
          ) : null}
        </ComposerActivityPill>
      </View>
    );
  }
  if (!visible) return null;

  const elapsedText = formatComposerActivityElapsed(elapsed);
  const tokenCount = formatComposerActivityTokenCount(tokenUsage);
  const tokenText = t('session.screen.tokenCount', { tokens: tokenCount });
  const tokenA11yText = t('session.screen.tokenCountFull', { tokens: tokenCount });
  const showElapsedOnly = sideTaskRunning || Boolean(reconnectAttempt) || Boolean(preparationLabel);
  const showLiveRate = !showElapsedOnly && (tokenSpeed?.measurement || !tokenSpeed || (tokenSpeed.streaming && tokenSpeed.rate > 0));
  const rateValue = formatComposerActivityRateValue(
    showLiveRate && rateHistory.latestRateFresh ? rateHistory.latestRate : null,
  );
  const canShowRateDetails = !showElapsedOnly && (
    (tokenSpeed !== undefined && tokenSpeed.tokens > 0)
    || (generationReliable
      && outputTokens > 0
      && Number.isFinite(outputTokens)
      && Number.isFinite(generationDurationMs)
      && generationDurationMs > 0));
  const rateText = rateValue ? t('session.screen.tokenRate', { rate: rateValue }) : null;
  const showUsageMeta = !showElapsedOnly && (Boolean(rateText) || tokenUsage > 0);
  const showTokenCount = !showElapsedOnly && tokenUsage > 0 && !rateText
    && (!inline || (!compact && !canShowRateDetails));
  const tokenCountHint = showTokenCount && agentKind === 'cc'
    ? t('session.screen.claudeTokenCountHint')
    : undefined;
  const usageMeta = (
    <View style={[pillStyles.composerActivityPill, styles.composerActivityMeta]}>
      <BlurBackdrop intensity={FLOATING_CHROME_BLUR_INTENSITY} overlayColor={composerActivityPillOverlayColor(colors)} style={pillStyles.composerActivityPillBackdrop} />
      <Text style={styles.composerActivityMetaText}>{elapsedText}</Text>
      {showUsageMeta ? (
        <>
          <Text style={styles.composerActivityMetaText}>·</Text>
          {rateText ? (
            <Text
              accessibilityLabel={rateText}
              style={styles.composerActivityMetaText}
            >
              {rateText}
            </Text>
          ) : (
            <>
              <ArrowDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              <Text
                accessibilityLabel={tokenA11yText}
                style={styles.composerActivityMetaText}
              >
                {tokenText}
              </Text>
            </>
          )}
        </>
      ) : null}
    </View>
  );
  const activityText = reconnectAttempt
    ? t(remoteRetryLabelKey(reconnectAttempt))
    : preparationLabel
      ? preparationLabel
    :
      slowSendPhase ? t(`session.new.slowSend.${slowSendPhase}`)
    : replyStreaming && !sideTaskRunning ? t('session.screen.replyStreaming')
    : t('session.screen.thinking');

  if (inline) {
    const label = activityText.replace(/(?:…|\.{3})$/, '');
    const attempt = reconnectAttempt?.attempt !== undefined
      ? `${reconnectAttempt.attempt}/${reconnectAttempt.maxAttempts}` : null;
    const usage = rateText ?? (showUsageMeta && !canShowRateDetails ? tokenText : null);
    const metric = attempt ?? (usage && !compact ? `${elapsedText} · ${usage}` : elapsedText);
    return (
      <RunningTokenRatePopover
        inline
        key={sessionKey}
        enabled={canShowRateDetails}
        availableRegion={availableRegion}
        sessionKey={sessionKey}
        startedAt={samplerStartedAt}
        history={rateHistory}
        outputTokens={outputTokens}
        totalOutputTokens={tokenSpeed?.totalOutputTokens}
        measuredAverage={tokenSpeed?.measurement?.average}
        generationDurationMs={generationDurationMs}
        generationReliable={(tokenSpeed ? true : generationReliable) && !showElapsedOnly}
        tokenCountHint={tokenCountHint}
        tokenCountText={tokenText}
        label={[label, attempt ?? elapsedText, rateText, showUsageMeta && tokenUsage > 0 && tokenA11yText].filter(Boolean).join(' · ')}
      >
        <View style={styles.composerProgressLine} testID="session.composerActivityStatus">
          <Sparkles size={iconSize.lg} color={colors.statusAccent} strokeWidth={iconStroke.regular} />
          <Text numberOfLines={1} style={styles.composerHeaderLabel}
            accessibilityLiveRegion={reconnectAttempt || slowSendPhase ? 'polite' : 'none'}>{label}</Text>
          <Text numberOfLines={1} style={styles.composerHeaderMetric}>{metric}</Text>
        </View>
      </RunningTokenRatePopover>
    );
  }
  return (
    <View
      pointerEvents="box-none"
      style={pillStyles.composerActivityStatus}
      testID="session.composerActivityStatus"
    >
      <ComposerActivityPill label={activityText} live={Boolean(reconnectAttempt) || (Boolean(slowSendPhase) && !preparationLabel)}>
        {reconnectAttempt?.attempt !== undefined ? (
          <Text style={[pillStyles.composerActivityStatusText, pillStyles.composerActivityProgressText]}>
            {reconnectAttempt.attempt}/{reconnectAttempt.maxAttempts}
          </Text>
        ) : null}
      </ComposerActivityPill>
      <RunningTokenRatePopover
        key={sessionKey}
        enabled={canShowRateDetails}
        availableRegion={availableRegion}
        sessionKey={sessionKey}
        startedAt={samplerStartedAt}
        history={rateHistory}
        outputTokens={outputTokens}
        totalOutputTokens={tokenSpeed?.totalOutputTokens}
        measuredAverage={tokenSpeed?.measurement?.average}
        generationDurationMs={generationDurationMs}
        generationReliable={(tokenSpeed ? true : generationReliable) && !showElapsedOnly}
        tokenCountHint={tokenCountHint}
        tokenCountText={tokenText}
        label={showUsageMeta ? `${elapsedText} · ${rateText ?? tokenA11yText}` : elapsedText}
      >
        {usageMeta}
      </RunningTokenRatePopover>
    </View>
  );
}

function formatModelWindowTokens(value: number): string {
  return value >= 1_000_000
    ? `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    : `${Math.round(value / 1_000)}K`;
}

function formatComposerActivityElapsed(seconds: number): string {
  return formatLocalizedSeconds(seconds, { alwaysShowSeconds: true });
}

function formatComposerActivityTokenCount(tokenUsage: number): string {
  const safeTokens = Math.max(0, Math.round(tokenUsage));
  return safeTokens >= 1000 ? `${(safeTokens / 1000).toFixed(1)}k` : `${safeTokens}`;
}

function formatComposerActivityRateValue(rate: number | null): string | null {
  if (rate === null || !Number.isFinite(rate) || rate < 0) return null;
  if (rate === 0) return '0';
  return rate < 0.1 ? '<0.1' : rate >= 100 ? rate.toFixed(0) : rate.toFixed(1).replace(/\.0$/, '');
}

function ComposerPaletteRow({
  accessibilityLabel,
  onPress,
  primary,
  secondary,
  testID,
}: {
  accessibilityLabel: string;
  onPress: () => void;
  primary: string;
  secondary: string;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <RouteActionButton
      accessibilityLabel={accessibilityLabel}
      disabledStyle={undefined}
      onPress={onPress}
      pressedStyle={styles.paletteRowPressed}
      style={styles.paletteRow}
      testID={testID}
    >
      <Text style={styles.palettePrimary} numberOfLines={1}>{primary}</Text>
      <Text style={styles.paletteSecondary} numberOfLines={1}>{secondary}</Text>
    </RouteActionButton>
  );
}


const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.surface },
  keyboard: { flex: 1 },
  sessionChrome: {
    left: 0,
    overflow: Platform.OS === 'ios' ? 'visible' : 'hidden',
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 10,
    backgroundColor: 'transparent',
  },
  sessionChromeContent: {
    width: '100%',
  },
  sessionMainLayer: {
    flex: 1,
    minHeight: 0,
  },
  sessionBottomLayer: {
    backgroundColor: colors.surface,
    bottom: 0,
    left: 0,
    overflow: 'hidden',
    position: 'absolute',
    right: 0,
    zIndex: 10,
  },
  sessionBottomContent: {
    alignSelf: 'center',
    width: '100%',
  },
  sessionBottomFrosted: {
    backgroundColor: 'transparent',
  },
  sessionBottomFloating: {
    backgroundColor: 'transparent',
    overflow: 'visible',
  },
  companionQuoteBar: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.xs,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    paddingVertical: spacing.sm,
  },
  companionQuoteBarBody: { flex: 1, minWidth: 0 },
  queueEditBar: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  collabBarPressed: {
    opacity: 0.7,
  },
  sideChatActionBar: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    marginBottom: spacing.xs,
    minHeight: 44,
  },
  sideChatActionBarPrimary: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    minWidth: 0,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  sideChatActionBarDivider: {
    backgroundColor: colors.border,
    height: 18,
    width: StyleSheet.hairlineWidth,
  },
  sideChatActionBarControl: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: spacing.sm,
  },
  sideChatActionBarCount: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  sideChatActionBarClose: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  sideChatActionBarCloseText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  sideChatActionBarDisabled: {
    opacity: 0.4,
  },
  queueEditBarText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  messageEditBarBody: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  messageEditBarText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  queueEditBarClose: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    height: 26,
    justifyContent: 'center',
    width: 26,
  },
  sessionHeaderBar: {
    alignItems: 'center',
    backgroundColor: 'transparent',
    borderBottomColor: colors.chatHeaderDivider,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 50,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  sessionHeaderBackButton: {
    flexShrink: 0,
  },
  sessionHeaderBarNative: {
    borderBottomWidth: 0,
    gap: spacing.sm,
    minHeight: Platform.OS === 'ios' && Platform.isPad ? 50 : 44,
    paddingHorizontal: spacing.lg,
    paddingVertical: 0,
  },
  sessionHeaderTextBlock: {
    flex: 1,
    minWidth: 0,
    paddingLeft: spacing.xs,
  },
  sessionHeaderTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    minWidth: 0,
  },
  sessionHeaderTitle: {
    flexShrink: 1,
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.body,
    minWidth: 0,
  },
  sessionHeaderNotice: {
    color: colors.textSecondary,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    marginTop: 2,
  },
  sessionHeaderActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 2,
  },
  sessionHeaderIconButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 38,
    justifyContent: 'center',
    position: 'relative',
    width: 38,
  },
  sessionHeaderIconButtonActive: {
    backgroundColor: colors.surfaceChip,
  },
  sessionHeaderIconPressed: {
    backgroundColor: colors.surfaceChip,
  },
  sessionHeaderIconDot: {
    backgroundColor: colors.statusAccent,
    borderRadius: radius.pill,
    height: 6,
    position: 'absolute',
    right: 6,
    top: 6,
    width: 6,
  },
  adhocSheetGrabber: {
    paddingTop: spacing.sm,
  },
  adhocSheet: {
    backgroundColor: 'transparent',
    borderTopColor: colors.border,
    borderTopLeftRadius: radius.container,
    borderTopRightRadius: radius.container,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  adhocSheetHeader: {
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  adhocSheetHeaderText: {
    flex: 1,
    minWidth: 0,
  },
  adhocSheetTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.semibold,
    textAlign: 'center',

  },
  searchPanel: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  searchInputPill: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingLeft: spacing.lg,
    paddingRight: spacing.xs,
  },
  searchInput: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.bodySmall,
    minWidth: 0,
    paddingVertical: spacing.sm,
  },
  searchClearButton: {
    alignItems: 'center',
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  searchToolbar: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  searchCounter: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  searchButtons: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  searchNavButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 44,
    justifyContent: 'center',
    width: 44,
  },
  searchLoadEarlierButton: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 34,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  searchLoadEarlierText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  historyToggle: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    justifyContent: 'center',
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    minHeight: 36,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  historyToggleTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  pendingInteractionSurface: {
    backgroundColor: colors.surface,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    maxHeight: '62%',
  },
  shrinkToDock: { flexShrink: 1, minHeight: 0 },
  pendingInteractionFullContent: {
    flexGrow: 1,
    minHeight: 0,
  },
  composer: {
    backgroundColor: 'transparent',
    gap: spacing.xs,
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  composerScrollFrame: {
    flexShrink: 1,
    overflow: 'visible',
  },
  composerSplitRow: {
    flexDirection: 'row',
    flexShrink: 1,
    alignItems: 'center',
    gap: spacing.sm,
  },
  composerSplitInput: { flex: 1, minWidth: 0, overflow: 'visible' },
  composerSplitPill: { paddingLeft: spacing.lg },
  composerDetachedAttachmentHit: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  composerSurface: {
    flexShrink: 1,
    gap: 6,
  },
  composerSurfaceCompact: {
    gap: 0,
  },
  composerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    height: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  composerHeaderHidden: {
    height: 0,
    overflow: 'hidden',
  },
  composerProgress: { flex: 1, minWidth: 0 },
  composerProgressLine: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  composerHeaderStop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: spacing.xs, minHeight: 44, minWidth: 44, maxWidth: '36%' },
  composerHeaderLabel: {
    color: colors.textPrimary, flexShrink: 1, fontWeight: fontWeight.medium,
    fontSize: typeScale.footnote, lineHeight: lineHeight.caption,
  },
  composerHeaderMetric: {
    color: colors.textSecondary, flexShrink: 1, fontVariant: ['tabular-nums'],
    fontSize: typeScale.footnote, lineHeight: lineHeight.caption,
  },
  composerActivityFrame: {
    alignSelf: 'stretch',
    marginTop: spacing.lg,
  },
  composerActivityMeta: {
    alignItems: 'center',
    flexShrink: 0,
    flexDirection: 'row',
    gap: 4,
    minWidth: 0,
  },
  appPermissionLabel: { flexShrink: 1, minWidth: 0 },
  composerActivityMetaText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  composerRuntimePill: {
    alignItems: 'center',
    backgroundColor: colors.sheetActionSurface,
    borderColor: colors.sheetActionBorder,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.xs,
    minHeight: 34,
    minWidth: 0,
    paddingHorizontal: spacing.md,
  },
  composerRuntimePillText: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  composerRuntimePillSecondary: {
    color: colors.textSecondary,
    fontWeight: fontWeight.regular,
  },
  composerRuntimePillTextRisky: {
    color: colors.statusAccent,
  },
  attachmentErrorText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.xs,
  },
  voiceStatusRow: {
    alignItems: 'center',
    flexShrink: 0,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  voiceStatusText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  voiceCancelButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  voiceRetryButton: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 28,
    paddingHorizontal: spacing.sm,
  },
  voiceRetryButtonPressed: {
    opacity: 0.7,
  },
  voiceRetryButtonText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  voicePillFill: { overflow: 'hidden', width: '100%' },
  composerPlainTool: { backgroundColor: 'transparent', borderWidth: 0 },
  composerInlineToolButton: {
    alignItems: 'center',
    backgroundColor: colors.sheetActionSurface,
    borderColor: colors.sheetActionBorder,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.pill,
    justifyContent: 'center',
    height: 34,
    width: 34,
  },
  composerCompactLeading: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    height: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
    marginRight: spacing.xs,
    minWidth: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  composerCompactAttachmentHit: {
    alignItems: 'center',
    height: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  composerToolButtonActive: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.borderStrong,
  },
  composerToolButtonPrimary: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.borderStrong,
  },
  voiceDraftOverlay: {
    ...StyleSheet.absoluteFill,
    overflow: 'hidden',
  },
  voiceDraftScroll: {
    flex: 1,
  },
  voiceDraftOverlayContent: {
    paddingBottom: COMPOSER_TEXT_PADDING_BOTTOM,
    paddingHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING,
    paddingTop: COMPOSER_TEXT_PADDING_TOP,
  },
  voiceDraftOverlayContentGeometric: {
    paddingBottom: COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
    paddingTop: COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
  },
  voiceDraftMeasuredBlock: {
    minHeight: COMPOSER_INPUT_LINE_HEIGHT,
    position: 'relative',
  },
  voiceDraftText: {
    color: colors.textPrimary,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  voiceDraftListeningPrompt: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: COMPOSER_INPUT_LINE_HEIGHT,
  },
  voiceDraftListeningText: {
    color: colors.textPlaceholder,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  paletteRow: {
    alignItems: 'center',
    borderRadius: radius.container,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 42,
    paddingHorizontal: spacing.md,
  },
  paletteRowPressed: { backgroundColor: colors.surfaceChip },
  palettePrimary: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  paletteSecondary: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    maxWidth: 160,
  },
  inputVoiceHidden: {
    color: 'transparent',
  },
  sendButton: {
    alignItems: 'center',
    backgroundColor: colors.cta,
    borderColor: colors.cta,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 34,
    width: 34,
    justifyContent: 'center',
  },
  sendButtonInactive: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
  },
  sendButtonVoiceTarget: {
    borderColor: colors.borderStrong,
  },
  sendButtonPressed: { opacity: 0.86 },
  sendButtonDisabled: { opacity: 0.45 },
  routeButtonPressed: { opacity: 0.72 },
});
