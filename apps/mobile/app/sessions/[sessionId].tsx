import { ReplyReadAloudContext } from '@/voice-call/ReplyReadAloudContext';
import { useMobileReplyReadAloud } from '@/voice-call/useMobileReplyReadAloud';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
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
import { SessionQuickSendProvider } from '@/session/SessionQuickSendContext';
import { SessionPluginCallProvider } from '@/session/SessionPluginCallContext';
import { SessionGestureLockProvider } from '@/session/SessionGestureLockContext';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCaller, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import { incomingShareDestination } from '@/session/incomingShare';
import { useSessionHistorySearch } from '@/session/useSessionHistorySearch';
import { useContentRecoveryDiagnostics } from '@/debug/useContentRecoveryDiagnostics';
import { blockedSessionModelAtSend, taskModelCatalogRoutes } from '@/session/sessionModelAtSend';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { RunningTokenRatePopover } from '@/session/RunningTokenRatePopover';
import { attachCompanionStartedTasks, companionProcessItems } from '@/session/companionConversationPresentation';
import { SessionOriginBanner } from '@/session/CompanionTaskLinks';
import { useRunningTokenRateHistory } from '@/session/useRunningTokenRateHistory';
import Svg, { Path, Rect } from 'react-native-svg';
import { HomeHeaderGlassButton } from '@/session/HomeHeaderGlassButton';
import { SessionStackActions, SessionStackHeader } from '@/session/SessionStackHeader';
import { HomeNewTaskButton } from '@/session/HomeNewTaskButton';
import { RecentMessageHistories, MessageHistoryOverlay } from '@/session/RecentMessageHistories';
import { confirmRestoredSession, isRestoringSession } from '@/session/mobileSessionResume';
import { useViewedSession } from '@/session/useViewedSession';
import { rememberRecentTask } from '@/session/recentTasks';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { floatingTopRow, keyboardControlRegion, sharedStatusRowDrawerTop, sharedStatusRowTrailingReserve, type LayoutRect } from '@/platform/windowGeometry';
import { sessionNavigationTitleMaxWidth } from '@/platform/chrome/navigationTitleWidth';
import { useAdaptiveWindow, useAdaptiveWindowDimensions, PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { useSessionHeaderHeight } from '@/session/useSessionHeaderHeight';
import { useDoubleTap } from '@/session/useDoubleTap';
import { useSessionPaneLayout, useSessionSidebarWidthPreference } from '@/session/ResidentHomeList';
import { nativeComposerAvailable } from '@/session/ComposerNativeInput';
import { getActiveMobileSessionRealm } from '@/config/env';
import { FailedScheduleNotice } from '@/session/FailedScheduleNotice';
import { shouldShowFailedScheduleNotice, type FailedScheduleRunSnapshot } from '@cindy/maker-shared/schedule-model';
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { CompanionThreadRoot } from '@/session/CompanionThreads';
import { SessionMessageHistory } from '@/session/SessionMessageHistory';
import { CompanionHeader } from '@/session/CompanionHeader';
import { CloudHomeUnreachableNotice, isMessageWaitingForCloudHome, useSustained } from '@/session/CloudHomeUnreachableNotice';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { CHAT_HEADER_BLUR_FADE_INSIDE, ChatIdentityHeader } from '@/session/ChatIdentityHeader';
import { useHiddenHistoryChase } from '@/session/hiddenHistoryChase';
import { collectCompanionPluginInvocations, companionPluginSourceMessages } from '@/session/pluginInvocations';
import { COMPANION_STATUS_AVATAR_SIZE, CompanionWorkingStatus, useCompanionDisplayResource, useCompanionWorkingLabel } from '@/session/CompanionWorkingStatus';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useRemoteResourceSession } from '@/session/useRemoteResourceSession';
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
import { canDiscardUncreatedSession, captureOutboxTimelineAnchor, hasUncreatedHostSession, isDurableCreationDraft, isDurableOutboxHandedOff, isDurableOutboxSettled, isPendingHostCreation, isReturningOutboxCreationToEdit, observeDurableOutboxSending, type DurableCreationModelRouteIntent, type DurableOutboxRecord } from '@/session/durableOutbox';
import { deletedSessionCreationDraft, retryCreationPatch } from '@/session/cancelledCreationDraft';
import { isInFlightDeviceLinkError, isSharedTaskPeer, isScopedPeer, resolveRemoteText } from '@cindy/device-link';
import type { UnsentInputMutation } from '@cindy/device-link';
import { takeRefinementContextTail, truncateRefinementReply } from '@cindy/voice-input-core';
import {
  ArrowDown,
  AudioLines,
  BellOff,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Ellipsis,
  Sparkles,
  Folder,
  Hand,
  Image,
  List,
  ListTodo,
  Monitor,
  Smartphone,
  Menu,
  MessagesSquare,
  Mic,
  Pencil,
  Plus,
  RefreshCw,
  Search,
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
import { useTaskLiveScreens } from '@/remote-desktop/useTaskLiveScreens';
import { liveScreenParam } from '@/remote-desktop/liveScreen';
import { memo, forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject, type SetStateAction } from 'react';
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
import { usePromptRecommendationVisibility } from '@/session/usePromptRecommendationVisibility';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { useSessionSendNavigation } from '@/session/useSessionSendNavigation';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useStableValue } from '@/utils/useStableValue';
import { sameArrayIdentity } from '@/utils/valueEquality';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import { ConnectionBanner, useShowConnectionBanner } from '@/components/ConnectionBanner';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { hasSessionEntryPreviewMismatch } from '@/session/sessionEntrySyncIndicator';
import {
  isBlockingConnectionIssue,
  resolveEffectiveConnectionError,
  resolveVisibleConnectionError,
} from '@/components/connectionBannerVisibility';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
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
import { isSessionReadingTailFresh, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import { isExplicitRemoteNotFoundError, probeExactRemoteSessionClaim } from '@/session/newSessionWorktree';
import { shouldClearOperationErrorAfterSync, type SessionOperationError } from '@/session/sessionSyncErrorRecovery';
import { createTransientTopicSubscriptionCoordinator } from '@/device-link/transientTopicSubscription';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { findRemoteHistoryView, useRemoteHistoryView } from '@/session/remoteHistoryView';
import { HistoryViewHandoff, historyAfter, isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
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
import { useSideChatCount } from '@/session/useSideChatCount';
import { SessionTaskLayout, type SessionTaskChrome } from '@/session/SessionTaskLayout';
import { buildMobileSessionRenderWindow, mobileSessionHistoryBoundary } from '@/session/mobileHistoryRender';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { useForkRecovery } from '@/session/useForkRecovery';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { InteractionPanel, type MobilePlanViewerState } from '@/session/InteractionPanel';
import {
  toMobileAskQuestionContextMessages,
  type AskUserFollowUpSubmission,
} from '@/session/AskUserHistoryCard';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  buildAskUserFollowUpIndex,
  findAskQuestionContextTarget,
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
  buildConversationShareHtml,
  buildConversationShareContentWidth,
  type ConversationShareMessage,
  type ConversationShareWebViewColors,
} from '@/session/conversationShareWebViewHtml';
import {
  collectConversationShareBlockIds,
  collectConversationShareMessages,
} from '@/session/conversationShareMessages';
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
import { ComposerRichInput, type ComposerRichInputHandle } from '@/session/ComposerRichInput';
import { createComposerDraftSource, useComposerVoiceDraftWriter, type ComposerDraftSource } from '@/session/composerDraftSource';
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
  togglePendingInteractionCollapse,
  useCollapsedPendingRequestIds,
} from '@/session/pendingInteractionCollapseStore';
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
import type { MobileModelMemoryAccessors } from '@/session/draftModelMemory';
import type { MobileModelConfiguration } from '@/session/unifiedMobileModels';
import { clampEffortToSupported, compactModelDisplayName, nearestSupportedEffort, resolveAgentCapability } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/model-providers/types';
import { ModelPickerSheet } from '@/session/ModelPickerSheet';
import {
  applyHostModelGroupResult,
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
  useHostModelGroupPickerOptions,
  useHostModelGroupsState,
  useHostModelGroupSwitchOffer,
  type HostModelGroupSwitchOffer,
} from '@/session/hostModelGroups';
import { MobileModelIconMark } from '@/session/MobileProviderMark';
import { getModel, type ProviderView } from '@cindy/model-providers/registry';
import { shouldBlockLegacyRemoteModelWindowSwitch } from '@cindy/maker-shared/agent-capabilities';
import { clearSessionMirror, makeSessionMirrorAccessors } from '@/session/sessionModelMirror';
import { composerModelLabel, effortLabelFromRuntime, rowFastEditable } from '@/session/modelPickerRows';
import { isModelCatalogPending, useModelDisplayName } from '@/session/modelDisplayNameCache';
import {
  buildMobileModelSections,
  isSelectedSourceDisconnected,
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
import { appendComposerPluginTrigger, detectComposerPluginTrigger, placeComposerPlugin } from '@/session/composerPlugins';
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
import { ContextSheetGoalView, goalStatusLabel } from '@/session/ContextSheetGoalView';
import { parseGoalLimitsRouteParam } from '@/session/goalLimitsRouteParam';
import { ComposerAttachmentCollapsedBadge, ComposerAttachmentTray } from '@/session/ComposerAttachmentTray';
import { useComposerPendingImagePreview } from '@/session/useComposerPendingImagePreview';
import { useSlowSendVisible, type SlowSendPhase } from '@/session/SlowSendNotice';
import { ComposerActivityPill, composerActivityPillOverlayColor, makeComposerActivityPillStyles } from '@/session/ComposerActivityPill';
import { PlanModeChip } from '@/session/PlanModeChip';
import { pickWriteFields, retryPatchWhileLatest, writeGuardFields } from '@/session/swipeRowRegistry';
import { unarchiveSessionAfterSend } from '@/session/unarchiveAfterSend';
import {
  dismissNewSessionCreation,
  getNewSessionCreationTask,
  retryNewSessionCreation, cancelPendingAttachmentCreation,
  shouldBlockSessionSync,
  stashNewSessionDraftForEdit,
  useNewSessionCreationTask,
  withNewSessionCreationRemoval,
  appendNewSessionEditComposer,
} from '@/session/newSessionCreation';
import {
  useComposerImageAnnotations,
  type UseComposerImageAnnotationsResult,
} from '@/session/useComposerImageAnnotations';
import { buildMediaPayload } from '@/session/messagePayload';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { canBrowsePhotoLibraryDirectly } from '@/session/photoLibraryPolicy';
import {
  prefetchContextSheetMediaAssets,
  type ContextSheetMediaAsset,
} from '@/session/useContextSheetMediaAssets';
import { sessionCollaborationLabel } from '@/session/collaboration';
import {
  agentKindForSession,
  composerSlashInvocationName,
  detectComposerTrigger,
  filterAtResources,
  filterSlashCommands,
  mergeSlashCommands,
} from '@/session/composerPalette';
import { buildComposerTouchLayout } from '@/session/composerTouchLayout';
import { useComposerPressFallback } from '@/session/composerPressFallback';
import { useComposerDock } from '@/session/composerMorph';
import { DockKeyboardLift, DockKeyboardViewportSpacer } from '@/session/ComposerDockKeyboardFollow';
import { useComposerPillOpen } from '@/session/useComposerPillOpen';
import { useVoiceDraftTapToStop } from '@/session/voiceDraftTapToStop';
import { composerBottomContentPadding, composerGeometry } from '@/session/composerGeometry';
import {
  clearComposerDraft,
  flushComposerDraftWrites,
  readComposerDocumentDraft,
  readComposerDocumentDraftSync,
  readComposerDraft,
  readComposerDraftSync,
  saveComposerDocumentDraft,
  saveComposerDraft,
} from '@/session/composerDraftStore';
import {
  appendComposerNode,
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
import { boundAgentReferenceText, formatModelRecoveryAction } from '@cindy/maker-shared/agent-input-projection';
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
} from '@/session/pluginEngines';
import { PluginEngineMark } from '@/session/PluginEngineMark';
import { ComposerModelEffortPill, type ComposerEffortShortcut } from '@/session/ComposerModelEffortPill';
import { formatProviderAccountLabel, resolveSessionUsageAccount } from '@/session/sessionUsageAccount';
import { useRemoteAgentCatalogs, useRemoteAgentCatalogsWithStatus } from '@/session/useRemoteAgentCatalogs';
import { isProviderShareAgentDeviceId } from '@/session/providerShareAgentDevice';
import { useSessionProviderGroup } from '@/session/useSessionProviderGroup';
import {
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
import {
  buildQueuedTextMessage,
  buildQueuedMessageForEngine,
  buildQueueRowPresentation,
  createQueueEditTextState,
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
  type MobilePendingSendWaitingFor,
} from '@/session/pendingSendItems';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import {
  beginOutboxBackgroundSend, getOutboxLeftInBackgroundVersion, isPendingDeliveryAfterLeaving, isPendingPlainText,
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
import { useWaitingComputerRecovery } from '@/session/useWaitingComputerRecovery';
import { usePendingOutboxActions, usePendingSendActions } from '@/session/usePendingSendActions';
import {
  acquireQueueEditLock,
  commitQueueEdit,
  releaseQueueEditLockAfter,
  type QueueEditLockOwner,
} from '@/session/queueEditLifecycle';
import {
  findErrorTailClientId,
  findRetryableDismissedErrorTailClientId,
  isSessionTailContinuationSuppressed,
  isContinuationQueueItem,
  resolveSessionTailBanner,
} from '@/session/sessionTailBannerModel';
import { SessionTailBanner } from '@/session/SessionTailBanner';
import { SessionPrStrip } from '@/session/SessionPrStrip';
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
import { ComposerPullThroughScrollView, useComposerPullThroughBridge, type ComposerPullThroughBridge } from '@/session/composerPullThrough';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { buildSessionComposerLayout } from '@/session/sessionComposerLayout';
import { discardMobileUploadedAttachment } from '@/session/mobileAttachmentUpload';
import { useMobileLocalAttachments } from '@/session/useMobileLocalAttachments';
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
  outboxDisplayItem,
  outboxItemAttachments,
  recoverOutboxItemsToComposerDraft,
  shouldHoldOutboxDispatchForConnection,
  type MobileOutboxConnectionState,
  type MobileOutboxItem,
  type MobileRecoverableDraftItem,
} from '@/session/sessionOutbox';
import {
  AT_RESOURCE_QUERY_DEBOUNCE_MS,
  buildComposerPaletteCacheKey,
  readAtResourceScanCache,
  readSlashCommandCache,
  writeAtResourceScanCache,
  writeSlashCommandCache,
} from '@/session/composerPaletteCache';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesGenerationCurrent,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import {
  isMobileVoiceMicPermissionError,
  mobileVoiceMicPermissionError,
  mobileVoiceRealtimeAudioUnavailableError,
  type MobileVoiceState,
} from '@/session/mobileVoiceInput';
import {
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
import type { MobileMessageRenderItem } from '@/session/messageRenderModel';
import { deriveMyQuestions, currentMyQuestion } from '@/session/myQuestions';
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
import { useRemoteScheduleEventSnapshot } from '@/scheduler/remoteScheduleEvents';
import { buildSessionNativeShellLayout } from '@/session/mobileNativeShellLayout';
import { buildWideSessionNavLayout } from '@/session/wideSessionNav';
import { SessionFloatingDrawer } from '@/session/SessionTaskDrawer';
import { GestureDetector } from '@/platform/gestureHandler';
import {
  sessionSwipeReturnsToSource,
  pushSessionDrillDown,
  switchDrawerSessionInPlace,
  taskListSessionTarget,
  type SessionRouteParamsNavigation,
} from '@/session/sessionDrawerNavigation';
import {
  navigateToCollabSession,
  resolveOrcaSourceSessionTarget,
  type CollabSessionStateLike,
} from '@/session/collabSessionNavigation';
import type { RemoteSessionListItem } from '@/session/sessionList';
import {
  findMobileMessageSearchHits,
  nextMessageSearchIndex,
  normalizeMessageSearchIndex,
} from '@/session/messageSearch';
import {
  buildSearchLoadEarlierAction,
  findMobileRenderItemKeyByClientId,
  MOBILE_MESSAGE_LIST_BOTTOM_PADDING,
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
  useSessionTaskUpdates,
} from '@/session/remoteSessionStore';
import { useFailedCreationReturnToEdit } from '@/session/useFailedCreationReturnToEdit';
import {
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
  sharedRemoteMediaDiskCache,
  type CachedRemoteMediaQueue,
} from '@/session/cachedRemoteMediaQueue';
import { ChatFilePathContext, type ChatFilePathContextValue, type ChatFilePathTarget } from '@/session/chatFilePathContext';
import { pathDisplayName, toWorkdirRel } from '@/session/chatPathCandidate';
import type { RemoteMediaSshContext } from '@/session/fileBrowserGallery';
import { fetchRemoteAbsFileToUrl } from '@/session/remoteAbsFileFetch';
import { showActionMenu, usesSystemActionMenu } from '@/platform/chrome';
import { ChatFileChipMenuSheet } from '@/session/ChatFileChipMenuSheet';
import { SessionTransientNotice, type SessionTransientNoticeValue } from '@/session/SessionTransientNotice';
import { formatLocalizedSeconds } from '@/session/sessionDurationFormat';
import {
  chatFileChipMenuRows,
  chatFileChipMenuTitle,
  type ChatFileChipMenuActionKey,
} from '@/session/chatFileChipMenuModel';
import { mergePathIntoComposerDraft, shareMimeForFileName } from '@/session/fileBrowserActions';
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
import { projectMobileSessionActions } from '@/session/sessionActionProjection';
import {
  buildContextUsageCreateOpts,
  canUseLocalCodexRateLimitControl,
  shouldFallbackToLegacyCodexUsage,
} from '@/session/sessionControls';
import { buildSessionOperationLayout, composerDisabledReasonI18nKey } from '@/session/sessionOperationLayout';
import { computeVanishedQueueItems, mergeSettlingItems, settleEnqueueResult } from '@/session/queueSettling';
import {
  summarizeSessionOverview,
  type SessionActionStripActionId,
} from '@/session/sessionOverview';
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
  filterMobileDesktopCommands,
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
  MobileDesktopCommandListResult,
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

const SESSION_ACTION_TEST_IDS = {
  files: 'session.filesButton',
  queue: 'session.queueButton',
  search: 'session.searchToggleButton',
  settings: 'session.controlsToggle',
  usage: 'session.usageButton',
} satisfies Record<SessionActionStripActionId, string>;
const COMPOSER_CONTROL_HIT_SLOP = { bottom: 8, left: 8, right: 8, top: 8 };
/**
 * When the companion uses an in-content header row, hide the native bar the
 * task header may have configured while the entry was still resolving, so its title and sync
 * spinner never sit on top of the companion identity. Stable object: expo-router applies screen
 * options in a layout effect.
 */
const COMPANION_NATIVE_HEADER_OPTIONS = { headerShown: false, headerTitle: '' } as const;
const COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT = MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT;
const COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD = 34;
const COMPOSER_INPUT_LINE_HEIGHT = MOBILE_COMPOSER_INPUT_LINE_HEIGHT;
const COMPOSER_INPUT_MAX_CONTENT_HEIGHT = MOBILE_COMPOSER_INPUT_MAX_HEIGHT;
const COMPOSER_VERTICAL_PADDING_HEIGHT = composerRowChrome.verticalPadding;
const COMPOSER_STATUS_ROW_RESERVED_HEIGHT = 28;
const COMPOSER_STACK_GAP_HEIGHT = 4;
const COMPOSER_INPUT_ROW_CHROME_HEIGHT = composerRowChrome.collapsed;
// 聚焦卡片形态的 row chrome:paddingTop 26 + paddingBottom 8 + 层间 gap 8 + 工具排 ~36。
const COMPOSER_CARD_ROW_CHROME_HEIGHT = composerRowChrome.expanded;
// 重开且检测到有新内容时,只拉最新小窗对账(比首开整窗 80 便宜很多);payload 过大再逐档退。
const REOPEN_MESSAGE_WINDOW_LIMITS = [20, 10, 5, 1] as const;
// session-tail-banner「重试」短窗口隐藏的超时兜底(接管信号全部丢失时恢复错误入口);
// 覆盖 settling 窗口上限(10s)之后仍无任何在途证据的场景。
const TAIL_RETRY_HIDE_TIMEOUT_MS = 15_000;
const nativeConversationShareAvailable = Platform.OS === 'ios';

// 原生 WKWebView 只能稳定读取 data URI；SVG 兜底直接使用同一组 bundle asset。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareCharacterAsset = require('../../assets/share/cindy-share-character.jpg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoLightAsset = require('../../assets/login/login-wordmark.png');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shareLogoDarkAsset = require('../../assets/login/login-wordmark-dark.png');

/** 编辑最后一条用户消息:composer 暂时承载这条消息,stash 保存用户原本的草稿与附件。 */
interface MessageEditingState {
  clientId: string;
  stashedDocument: ComposerDocument;
  stashedAttachments: RemoteSerializedAttachment[];
  /** null = 预览尚未返回或失败(不提示、不阻塞发送)。 */
  rollbackHint: MessageEditRollbackHint;
  /** 编辑时只显示 `/pr`;重发前换回原消息里的线路名(`/cindy-plugin-…:pr`、`/skill:git`)。 */
  slashRuntimeAliases: ComposerSlashRuntimeAlias[];
}

/**
 * 排队消息「复用 composer 编辑」的会话内状态:clientId 定位队列条目,
 * stashed* 暂存进入编辑前用户的草稿与附件托盘(保存/放弃/条目消失时恢复)。
 */
interface QueueEditingState {
  clientId: string;
  stashedDraft: string;
  stashedDocument: ComposerDocument;
  stashedAttachments: RemoteSerializedAttachment[];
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

/** 会话已读回执的驻留门槛:聚焦本会话且消息已渲染后停满这段时间才算「真实看到」。 */
const SESSION_READ_ACK_DWELL_MS = 200;

/** 旧被控端没有 update-content 通道时的降级判定(与 mobileVoiceInput 同款字符串匹配)。 */
function isChannelNotAllowedError(err: unknown): boolean {
  const formatted = formatRemoteError(err);
  return (
    formatted.includes('CHANNEL_NOT_ALLOWED') || formatted.includes('DEVICE_LINK_CHANNEL_NOT_ALLOWED')
  );
}

/**
 * enqueue 可自动重试的瞬时传输错误。NOT_CONNECTED **不保证请求未送达**:多数来自发送前的本地拒绝
 * (未连接 / 有界等待超时),但断连瞬间 in-flight 的 invoke 也会被 failAllPending
 * 批量 reject 成 NOT_CONNECTED——请求可能已出、只是 ack 丢了。因此命中它只代表
 * 「值得评估自动重试」,仍必须同时通过 inFlight 守卫。BACKPRESSURE 要么发生在本地
 * 发送前,要么是被控端 admission 明确拒绝执行,可直接进入同一退避重试路径。
 */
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

/** 引用 capability 查询是只读前置步骤，离线后可安全等待连接恢复再做。 */
function isAutoRecoveringSessionReferencePreparationError(err: unknown): boolean {
  return (
    isAutoRecoveringRemoteError(err)
    || (err instanceof MobileSessionReferenceError && err.code === 'SESSION_REFERENCE_OFFLINE')
  );
}

/** enqueue 对可安全重发的瞬时传输错误做有界退避。 */
const ENQUEUE_RECONNECT_RETRIES = 3;
const ENQUEUE_RECONNECT_BACKOFF_MS = 300;

/**
 * composer 活动条(「思考中 · 0s · N tokens」)的下降沿去抖窗口。
 *
 * 运行信号由 sending / 队列可停 / 远端 run status / turn streaming 四路拼成,交接时会
 * 漏出一两帧「都不为真」的空隙(实测新建会话日志 streaming 1→0→1),活动条会在那里
 * 闪一下、计时还被重置回 0s。真停了推迟这点时间熄灭无感,交接空隙则被吃掉。
 */
const COMPOSER_ACTIVITY_SETTLE_MS = 600;
/**
 * 打字预热提醒的最短间隔；被控端每次提醒都会顺延预热进程的空闲回收。换了模型、深度、
 * 权限、引擎或目录时被控端可能已关掉旧进程，下一次输入立即重新提醒。
 */
const MOBILE_AGENT_PREWARM_INTERVAL_MS = 30_000;
/** 另一台电脑的目录还没读到时的空供应商列表(稳定引用,不触发下游 memo 重算)。 */
const EMPTY_PROVIDER_VIEWS: readonly ProviderView[] = [];
const EMPTY_PLUGIN_SOURCE_MESSAGES: readonly RemoteMessage[] = [];

/** 落定集合 / 基线的空值(模块级常量:引用稳定,不让 memo 每帧失效)。 */
const EMPTY_SETTLING_ITEMS: readonly QueuedRemoteMessage[] = [];
const EMPTY_SETTLING_BASELINE: {
  sessionId: string;
  queue: readonly QueuedRemoteMessage[];
  steeringSource: readonly string[];
  steeringClientIds: ReadonlySet<string>;
} = { sessionId: '', queue: [], steeringSource: [], steeringClientIds: new Set() };

/**
 * 「这个会话在被控端还不存在」——所有**需要远端会话**的入口共用的唯一判据。
 *
 * 新建乐观管线的合成会话行在 create 成功前带 `pendingLocalCreation`,此刻任何以
 * sessionId 打过去的 RPC 都会失败。三类入口都要看它(review 收敛检查点:这个语义
 * 原先只在会话设置那一处写了,slash 命令那条路漏了,于是创建窗口内发 `/context`
 * 会消费掉草稿再糊一张错误卡):
 *  - 消息派发:由 outboxDispatchBlockedNow 复合(它还要求字段权威、管线已收口);
 *  - 会话设置类 RPC(model / effort / fast / permission / plan);
 *  - 需要远端的 slash 命令(/context 取用量、/learn 打蒸馏)。
 *
 * 行不存在也算「不存在」:那种状态下这些 RPC 同样无处可去。
 */
function isRemoteSessionMissing(row: RemoteSession | null | undefined): boolean {
  return !row || row.pendingLocalCreation === true;
}

/** 恢复进「只有一个输入框」的新建页时,气泡文本要剥掉产品私有 marker。 */
function outboxItemDraftText(item: MobileOutboxItem): string {
  return (item.quotesEncoded ? stripChatQuoteMarkerLines(item.text) : item.text).trim();
}

/** 编辑保存的降级判定:附件集合(按 id,顺序不敏感)未变时可退回 update-text。 */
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

/**
 * 把一组待发条目按给定顺序合并回某个会话的草稿。
 *
 * 显式收 sessionId(而不是从条目上读)是为了让**不属于 outbox 的消息**也能参与同一次
 * 合并:新建会话 enqueue 失败时,首条消息来自 creationTask.draft,必须排在创建期间攒下
 * 的后续消息前面,否则用户无法恢复原始顺序(重试后续会超到首条前面)。
 */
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

/**
 * 当前任务首帧可同步取得的 composer 真相。AsyncStorage 尚未 hydrate 时宁可返回
 * 当前任务空态，也不能让复用的 SessionScreen 把上一任务文档交给新任务编辑器。
 */
function readImmediateComposerDraftScope(
  sessionId: string,
  routeDraft: string | null,
): ImmediateComposerDraftScope {
  const visibleText = readComposerDraftSync(sessionId) ?? routeDraft ?? '';
  const quotes = getQuotes(sessionId);
  const ordered = resolveOrderedQuoteDraft(sessionId, visibleText, quotes);
  const storedDocument = readComposerDocumentDraftSync(sessionId);
  let document = storedDocument
    ?? migrateLegacyComposerDraft(visibleText, quotes, ordered?.encodedBody);
  if (storedDocument) {
    for (const quote of quotes) {
      document = appendComposerNode(document, { type: 'quote', quote });
    }
  }
  return { document, ordered, quotes };
}

function composerDraftScopeKey(sessionId: string, routeDraft: string | null): string {
  return JSON.stringify([sessionId, routeDraft ?? '']);
}

// Sidebar and task metadata can update independently of the conversation content.
// Keep the keyed task lifetime, but skip parent-only rerenders of the heavy detail.
const MemoizedSessionScreenContent = memo(SessionScreenContent);

export default function SessionScreen() {
  return (
    <SessionTaskLayout>{(chrome) => <MemoizedSessionScreenContent {...chrome} />}</SessionTaskLayout>
  );
}

function SessionScreenContent({ beforeSessionSwitchRef, deferSendNavigationRef, newSessionActionRef, prepareSessionRemovalAdvance }: SessionTaskChrome) {
  const styles = useThemedStyles(makeStyles);
  const composerPullThrough = useComposerPullThroughBridge();
  const renderMessageScroll = useCallback(
    (props: ScrollViewProps) => (
      <ComposerPullThroughScrollView {...props} bridge={composerPullThrough} />
    ),
    [composerPullThrough],
  );
  const { colors, mode } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const params = useLocalSearchParams<{
    sessionId: string;
    sessionEntry?: string;
    notificationResponse?: string;
    resourceKind?: string;
    resourceHistorySessionId?: string;
    resourceCollectionId?: string;
    resourceId?: string;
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
    /** Open the teammate's settings on this page (群设置 → 伙伴在本群 → 工具与授权). */
    companionSettings?: string;
  }>();
  const sessionId = readRouteParam(params.sessionId) ?? '';
  const notificationResponse = readRouteParam(params.notificationResponse);
  const syncedNotificationResponseRef = useRef<string | null>(null);
  const shareSelectionActive = useShareSelectionActive(sessionId);
  const shareSelectionCount = useShareSelectionCount();
  const shareSelectionRevision = useShareSelectionRevision();
  const linkedDeviceId = readRouteParam(params.deviceId);
  const listedSession = remoteSessionStore.getSessions?.()?.find((item) => item.id === sessionId);
  const deviceId = resolveSessionLinkDeviceId({
    listedDeviceId: listedSession?.canonicalDeviceId ?? listedSession?.deviceLinkDeviceId,
    linkedDeviceId,
    deviceIdSource: readRouteParam(params.deviceIdSource),
    currentDeviceId: remoteSessionStore.getSessionDeviceId(sessionId),
  }) ?? '';
  // 回撤 preview/commit 的「请求代际」。每次发起 +1、每次切 session 也 +1(见下方 reset effect),
  // 异步返回后代际已变则丢弃。比只比较 sessionId 更严谨:仅比 sessionId 无法失效「A 发起 → 切到 B →
  // 请求返回前又切回 A」期间的 stale 请求(切回后 sessionId 再次相等会误放行,导致确认框在 A 复活或
  // 覆盖切回后新发起的预览);代际每次 session 变化都递增,能正确作废这类请求,也能让同一 session 内
  // 新发起的请求作废旧请求。
  const rewindRequestSeqRef = useRef(0);
  const deviceName = deviceDisplayName(deviceId, readRouteParam(params.deviceName));
  useFocusEffect(useCallback(() => {
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId, deviceName, sessionId } });
  }, [deviceId, deviceName, sessionId]));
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
    // useNavigation 返回的 navigation 对象没有 getRootState(那是容器 ref 的方法),
    // 这里只需要本 route 所属 navigator 的 state —— session 路由直属 root stack。
    getState(): CollabSessionStateLike | undefined;
  }>();
  // The selected device can send outcomes under its Device Link shard ID.
  // A shared peer keeps its own scope even if the listed task has a physical device.
  const credentialNoticeAlias = deviceId && deviceId === listedSession?.canonicalDeviceId
    && !isScopedPeer(deviceId) && !isScopedPeer(listedSession.deviceLinkDeviceId)
    ? listedSession.deviceLinkDeviceId : undefined;
  useEffect(() => subscribeSessionCredentialSwitchNotices(
    deviceId, sessionId, () => navigation.isFocused(), (key) => Alert.alert(t(key)), credentialNoticeAlias,
  ), [credentialNoticeAlias, deviceId, navigation, sessionId, t]);
  const router = useRouter();
  const route = useRoute();
  const swipeReturnsToSource = useNavigationState(state => sessionSwipeReturnsToSource(state, route.key));
  // 完整消息读取权限按「会话 + 单调代际」登记。focus 与 AppState 正交：后台时
  // 导航仍可能保持 focused，必须立即撤权；重新聚焦/回前台会生成新代际，使旧
  // listMessages 响应永久失效。
  const messageAuthorityRef = useRef<ReturnType<
    typeof remoteSessionStore.enterSessionMessageDetail
  > | null>(null);
  const messageScreenFocusedRef = useRef(false);
  const messageAppActiveRef = useRef(getEffectiveAppState() === 'active');
  // Stable: MessageRenderer re-runs its companion read acknowledgement when this changes.
  const isReadingPositionActive = useCallback(
    () => messageScreenFocusedRef.current && messageAppActiveRef.current, []);
  const handledMessageReloadRevisionRef = useRef(0);
  const [messageReloadRevision, setMessageReloadRevision] = useState(0);
  useFocusEffect(
    useCallback(() => {
      messageScreenFocusedRef.current = true;
      if (messageAppActiveRef.current) {
        messageAuthorityRef.current = remoteSessionStore.enterSessionMessageDetail(sessionId);
        // authority 是消息同步的前置条件。首次 focus 也必须在 enter 成功后触发 load；
        // 否则导航 focus 晚于 mount effect 时，首轮 sync 会因无 authority 被丢弃且不再补发。
        setMessageReloadRevision((value) => value + 1);
      }
      return () => {
        messageScreenFocusedRef.current = false;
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
    const subscription = subscribeAppForegroundState((nextState) => {
      const active = nextState === 'active';
      messageAppActiveRef.current = active;
      if (!active) {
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
    });
    return () => subscription.remove();
  }, [deviceId, sessionId]);
  const auth = useAuth();
  const outboxOwner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const adaptiveWindow = useAdaptiveWindow();
  const windowDimensions = useAdaptiveWindowDimensions();
  const insets = adaptiveWindow.insets;
  const keyboardState = useMobileKeyboardState();
  const {
    connectionEpoch,
    connectionIssue,
    getPresenceAvailability,
    getSubscriptionIdentity,
    readDeviceList,
    holdBackgroundConnection,
    recoverWaitingPeer,
    invoke,
    openLink,
    reopenLink,
    status,
    subscribe,
    unsubscribe,
  } = useDeviceLink(deviceId);
  const { missing: returnFromMissingSession, returning: leavingMissingSession } = useViewedSession(deviceId, sessionId, status, readDeviceList);
  const revokedDevices = useRevokedDevices();
  const unresponsiveDevices = useUnresponsiveDevices();
  const maker = useMobileMakerTransport(deviceId);
  // A failed roster read leaves presence unknown after reconnect. Allow the
  // existing link/subscription path to establish reachability instead of
  // blocking both history and sync until a presence change happens to arrive.
  const currentSession = useRemoteSessionDetail(deviceId, sessionId);
  const creationTask = useNewSessionCreationTask(sessionId);
  const creationBlocksReads = currentSession?.pendingLocalCreation === true
    || creationTask?.status === 'running' || creationTask?.status === 'create-failed';
  const sideChatPending = currentSession?.source === 'side-chat' && currentSession.pendingLocalCreation === true;
  const remoteHistoryAvailable = !sideChatPending && status === 'online' && getPresenceAvailability(deviceId) !== false;
  const localNetworkStatus = useLocalNetworkStatus();
  // Unknown presence or phone-side network loss is not proof the remote computer is offline.
  const showCachedHistoryNotice = localNetworkStatus !== 'unavailable'
    && shouldShowCachedHistoryNotice(status, getPresenceAvailability(deviceId));
  const sideChatParent = useRemoteSessionDetail(deviceId, currentSession?.source === 'side-chat' ? (currentSession.parentSessionId ?? '')
      : '');
  const sideChatBoundary = mobileSessionHistoryBoundary(currentSession);
  const unfilteredHistoryView = useRemoteHistoryView(deviceId, sessionId, maker,
    () => messageScreenFocusedRef.current && messageAppActiveRef.current, remoteHistoryAvailable && !creationBlocksReads);
  const historyView = useMemo(() => ({ ...unfilteredHistoryView,
    snapshot: historyAfter(unfilteredHistoryView.snapshot, sideChatBoundary)!,
  }), [unfilteredHistoryView.view, unfilteredHistoryView.snapshot, unfilteredHistoryView.cacheRestoring, sideChatBoundary]);
  useEffect(() => {
    if (messageScreenFocusedRef.current && messageAppActiveRef.current) historyView.view.setActive(true);
  }, [connectionEpoch, messageReloadRevision, historyView.view]);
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
  // pending 列表是否已被被控端的全量快照确认过(空列表能不能当「都处理完了」用)。
  const pendingInteractionsAuthoritative = useSessionPendingInteractionsAuthoritative(sessionId);
  const inputProjection = useSessionInputProjection(sessionId);
  const remoteSessionRunning = useSessionRunning(sessionId);
  const makerTurnRunning = useSessionMakerTurnRunning(sessionId);
  const recommendationSession = currentSession;
  const remoteSessionRunStatus = useSessionRunStatus(sessionId);
  // A terminal event carries the persisted identity; never guess from matching history text.
  const activeErrorClientId = inputProjection.error
    && remoteSessionRunStatus.terminalError?.message === inputProjection.error
    ? remoteSessionRunStatus.terminalError.clientId : null;
  const taskUpdates = useSessionTaskUpdates(sessionId);
  const activeComposerDraftScopeKey = composerDraftScopeKey(sessionId, routeDraft);
  const [composerDraftStateKey, setComposerDraftStateKey] = useState(activeComposerDraftScopeKey);
  const [composerDraftSource, setComposerDraftSource] = useState(() =>
    createComposerDraftSource(readImmediateComposerDraftScope(sessionId, routeDraft).document),
  );
  const [composerDraftHydrated, setComposerDraftHydrated] = useState(false);
  const appliedRouteDraftRef = useRef<string | null>(null);
  const draftRef = useRef(composerDraftSource.getSnapshot().draft);
  const composerDocumentRef = useRef<ComposerDocument>(composerDraftSource.getSnapshot().document);
  // replaceParams 复用同一 SessionScreen。任务参数变化的这次 render 仍拿着 A 的
  // state；若直接让 key={sessionId} 子树挂载，B 编辑器会先用 A 文档初始化，再等
  // 被动 effect 水合纠正。沿本页 read-ack 的 render-phase 换代模式同步种入 B 的
  // 内存快照（冷缓存未 hydrate 时为空），React 会丢弃本次旧输出后重渲。
  if (composerDraftStateKey !== activeComposerDraftScopeKey) {
    const nextScope = readImmediateComposerDraftScope(sessionId, routeDraft);
    const nextDraft = composerDocumentProjectedText(nextScope.document);
    setComposerDraftStateKey(activeComposerDraftScopeKey);
    setComposerDraftSource(createComposerDraftSource(nextScope.document));
    setComposerDraftHydrated(false);
    // 旧 A 的 AsyncStorage promise 可能在 effect cleanup 前落定；先让它的 key 失配。
    // 保持 null 也确保 B 的 effect 仍会继续异步 hydrate 磁盘草稿与冷启动引用。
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
  const [conversationShareBusy, setConversationShareBusy] = useState(false);
  const [shareCharacterSrc, setShareCharacterSrc] = useState<string | null>(null);
  const [shareLogoSrc, setShareLogoSrc] = useState<string | null>(null);
  const shareLogoModeRef = useRef<string | null>(null);
  // chat-text-quote:待随下一条消息发送的选中文字引用(全局 store,消息流选区
  // 按钮 / 文件预览页写入;发送时拼进正文,命中本地命令时保留)。
  const quotes = useSessionQuotes(sessionId);
  // 采集回调必须 memoize:内联箭头每次渲染换新引用,会让 MessageRenderer 的
  // SelectionQuoteContext value 重建,FlatList 里所有可见 MarkdownSelectableText
  // 跟着重渲(打字等无关 state 变化都触发),长转录会话开销明显(review P2)。
  const handleQuoteSelection = useCallback((quote: { text: string }) => {
    appendQuote(sessionId, { text: truncateQuoteText(quote.text) });
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [sessionId]);
  useEffect(() => {
    shareOperationSeqRef.current += 1;
    setConversationShareBusy(false);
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
  // Context 面板(+ 号弹出的可拖动 sheet):open + 面板内子视图(主视图 / 截图列表 / 目标模式)。
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const [contextSheetView, setContextSheetView] = useState<'main' | 'goal' | CollabSheetView>('main');
  const contextSheetMediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);
  // 模型 + 权限浮窗(ContextSheet 同款 Modal,含二级「模型选项 / 权限」叠层)。
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  // 权限模式独立浮窗(composer 左侧图标钮点开,与模型浮窗同属 composer 激活态)。
  const [permissionSheetOpen, setPermissionSheetOpen] = useState(false);
  // 已建会话的模型浮窗可先浏览另一 Agent；只改此浏览态不触碰会话，选模型才登记 intent。
  const [modelSheetAgentKind, setModelSheetAgentKind] = useState<MobileSessionAgentKind>('claude-code');
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  // send() 里 await 在途图片上传后闭包里的 attachments 已是旧值,经 ref 读最新列表。
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  // 相册资产 → 已上传附件 id 的映射(缩略图勾选态真相);发送/清空附件时一并重置。
  const [mediaAssetAttachments, setMediaAssetAttachments] = useState<Record<string, string>>({});
  // 待选相册资产(按选中顺序;Cursor 式两段提交,底部「加入对话」统一上传)。
  const mediaTapAcceptedRef = useRef(false);
  // 本机图片附件的本地预览 uri(attachmentId → file://),composer 托盘缩略图 / 全图查看用。
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  // composer 托盘里正被全屏查看的图片附件 id(null = 关闭)。
  const [composerPreviewAttachmentId, setComposerPreviewAttachmentId] = useState<string | null>(null);
  const [goalBusy, setGoalBusy] = useState(false);
  // 新建页 goal.set 失败接回时经路由参数带入(见 new.tsx 创建流程);
  // 平时无参 → null,与旧行为一致。
  const [goalError, setGoalError] = useState<string | null>(() => readRouteParam(params.goalError));
  // 新建页 goal.set 失败接回时经路由参数带入的完整 Goal 输入(codex review P2):
  // objective 原样、limits 经 parseGoalLimitsRouteParam 严格解析(坏参数忽略整个
  // limits,不改写为 null——改写会让 limitsTouched=true 显式提交「全部无限」覆盖
  // 被控端默认;独立审核者 P2)。平时无参 → null,与旧行为一致(表单仍从 composer
  // 文字初始化)。
  const [goalRestore, setGoalRestore] = useState<{ sessionId: string; objective: string; limits?: MobileGoalLimitsInput;
  } | null>(() => {
    const objective = readRouteParam(params.goalObjective);
    if (!objective) return null;
    const limits = parseGoalLimitsRouteParam(readRouteParam(params.goalLimits));
    return { sessionId: readRouteParam(params.sessionId) ?? '', objective, ...(limits ? { limits } : {}) };
  });
  // 渲染期按当前 sessionId 过滤恢复值:非当前任务的接回值立即失效(不依赖换代
  // effect 的 commit 后清理时序),新任务表单不会用旧 objective/limits 初始化。
  const goalRestoreForSession =
    goalRestore && goalRestore.sessionId === sessionId ? goalRestore : undefined;
  // goal.set 失败接回(codex review P2):仅初始化 error 不打开面板,用户跳转后
  // 看不到目标设置失败——带入错误时自动打开 Goal 视图,让失败提示可见。
  useEffect(() => {
    if (goalError) {
      setContextSheetView('goal');
      setContextSheetOpen(true);
    }
  }, [goalError]);
  // goal 接回载荷按任务换代清理(codex review P2):任务抽屉 replaceParams 原地
  // 更新同一 SessionScreen 实例,goalRestore/goalError 只在首次挂载初始化——切
  // 任务后残留会让新任务的 Goal 表单预填旧任务的 objective/limits,甚至把旧目标
  // 提交到新任务。prevSessionIdRef 与当前 sessionId 同步初始化:首次挂载
  // (prev===cur)不触发清理,保留路由带入的接回值;同一任务内 router.setParams
  // 清参由 handleSetGoal 成功路径处理,不依赖本 effect。
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setGoalRestore(null);
      setGoalError(null);
    }
  }, [sessionId]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  // 圈点标注接线 api 的 ref 中转:hook 实例声明在 removeRemoteFileAttachment 之后
  // (依赖它做再编辑替换),而 onUploaded 闭包在此之前就要引用 decorate——回调
  // 均为延迟执行,经 ref 读最新实例即可。
  const composerAnnotationsRef = useRef<UseComposerImageAnnotationsResult | null>(null);
  // 本机附件(相册 / 拍照 / 文件)乐观上传:picker 一返回即进托盘,上传转后台。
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
  } = useMobileLocalAttachments({
    attachmentScopeKey: sessionId,
    deviceId,
    getAccessToken: () => auth.getAccessToken(),
    getAttachmentCount: () => attachmentsRef.current.length,
    onUploaded: (rawAttachment, candidate) => {
      // 标注类 candidate:记录「矢量笔迹 + 原图」再编辑真相并打 annotated wire 标。
      const attachment = composerAnnotationsRef.current
        ?.decorateUploadedAttachment(rawAttachment, candidate) ?? rawAttachment;
      // send() 在 waitForPendingUploads 落定后同步读 ref,而 setState 到 commit 有
      // 微任务延迟——这里派发时同步镜像,保证「上传完成→立即发送」不丢刚落定的附件。
      attachmentsRef.current = insertUploadedAttachment(attachmentsRef.current, attachment);
      if (candidate.kind === 'image') {
        setAttachmentPreviews((current) => ({ ...current, [attachment.id]: candidate.uri }));
      }
      if (candidate.sourceId) {
        // 相册面板来源:asset.id → attachment.id 映射,驱动面板勾选角标。
        const sourceId = candidate.sourceId;
        setMediaAssetAttachments((current) => ({ ...current, [sourceId]: attachment.id }));
      }
      setAttachments((current) => insertUploadedAttachment(current, attachment));
    },
    onError: (message) => {
      setAttachmentError(message);
    },
    onPicked: () => {
      setContextSheetOpen(false);
      requestAnimationFrame(() => composerInputRef.current?.focus());
    },
  });
  // The page only owns its composer. Accepted outbox records belong to the app bridge.
  useEffect(() => {
    outboxSessionAliveRef.current = sessionId;
    return () => { outboxSessionAliveRef.current = null; };
  }, [sessionId]);
  // 排队编辑复用 composer；推荐只属于用户的普通草稿。
  const [queueEditing, setQueueEditing] = useState<QueueEditingState | null>(null);
  // 编辑最后一条用户消息同样复用 composer(对齐桌面编辑框):发送 = rewind + 重发,
  // 取消原样恢复 stash。ref 镜像供 send() 等异步闭包读最新值。
  const [messageEditing, setMessageEditing] = useState<MessageEditingState | null>(null);
  const messageEditingRef = useRef<MessageEditingState | null>(null);
  const [messageEditSubmitting, setMessageEditSubmitting] = useState(false);
  const messageEditSubmittingRef = useRef(false);
  // 提交锁的代际:切任务时释放锁并推进代际,旧任务的迟到收尾只释放自己那一代,不动新任务的锁。
  const messageEditLockGenerationRef = useRef(0);
  // 进入 / 退出 / 切任务都推进代际,迟到的预览结果不落到别的编辑上。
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
    voiceIsBusy: voiceStartPending || voiceState === 'listening'
      || voiceState === 'submitting' || voiceState === 'refining',
  });
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const failedVoiceRetry = useMobileFailedVoiceRetry(`${deviceId ?? ''}:${sessionId}`);
  const voiceRetryRunSeqRef = useRef(0);
  const voiceRetryAbortRef = useRef<AbortController | null>(null);
  const {
    visible: voiceSpeakerFiltered,
    show: showVoiceSpeakerFiltered,
    clear: clearVoiceSpeakerFiltered,
  } = useSpeakerFilterNotice();
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  // 听写期间原生光标停在插入前的位置;停止后要等最终识别与润色完成才定位到插入末尾。
  // 这段时间继续隐藏光标,避免先在文字中间闪现再跳到末尾。
  const [voiceCaretPlacementPending, setVoiceCaretPlacementPending] = useState(false);
  // 隐藏光标属于发起停止的那个任务:切任务时作废,迟到的停止收尾不得改动新任务的标记。
  const voiceCaretPlacementSeqRef = useRef(0);
  // 「语音结束保持展开」hold:语音真实收尾(busy → done/error)时布防,草稿仍有
  // 内容即生效、一行文字也不收(composerVoiceHoldActive);下拉收起 / 失焦 / 草稿清空解除。
  const [composerVoiceHoldArmed, setComposerVoiceHoldArmed] = useState(false);
  // 所有语音收尾路径(finish 主路径、controller onStateChanged、各错误分支)都经
  // setVoiceState 落状态,布防收敛在这一个包装里;与 voiceState 同一批 setState
  // 提交,语音结束瞬间卡片不会先塌一帧再弹开。
  const voiceStateTransitionRef = useRef<MobileVoiceState>('idle');
  const setVoiceState = useCallback((next: MobileVoiceState) => {
    if (shouldArmComposerVoiceHold(voiceStateTransitionRef.current, next)) {
      setComposerVoiceHoldArmed(true);
    }
    voiceStateTransitionRef.current = next;
    setVoiceStateInternal(next);
    // 首段音频到达时与 listening 同批交接;停止、取消和错误也在这里收回 pending。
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
  useEffect(() => {
    setSideChatsOpen(false);
    setSideChatClosing(sideChatClosingIdsRef.current.has(sessionId));
    sideChatMenuPendingRef.current.pending = false;
  }, [deviceId, sessionId]);
  const [sessionSearchPendingOpen, setSessionSearchPendingOpen] = useState(false);
  // inline 排队区:展开操作行的条目(同时只展开一条;null=全收起)。
  const [queueSelectedClientId, setQueueSelectedClientId] = useState<string | null>(null);
  // 排队消息「复用 composer 编辑」态:进入时把队列条目的文本/附件载入 composer,
  // 暂存(stash)用户原本的草稿与附件托盘,退出(保存/放弃/条目消失)时恢复。
  // ref 镜像供 send() 等异步闭包读最新值。
  const queueEditingRef = useRef<QueueEditingState | null>(null);
  // 会话切换 cleanup(声明在前)引用组件后段的回收函数,经 ref 断开声明顺序依赖。
  const discardQueueEditTransientAttachmentResourcesRef = useRef<
    | ((editing: QueueEditingState, attachmentsAtExit: readonly RemoteSerializedAttachment[]) => void) | null
  >(null);
  // 排队编辑保存(update-content RPC)在途 promise:会话切换 cleanup 据此把解锁
  // 排到保存落定之后,防止 device-link 并发下解锁超车、桌面端用旧内容抢先派发。
  const queueEditSaveInFlightRef = useRef<Promise<void> | null>(null);
  // 保存中的排队编辑切任务时，composer 必须立即清空，但附件回收不能抢在
  // update-content 落定前。先保存 A 的托盘快照，交给 A 的 cleanup 延后判断。
  const queueEditScopeExitAttachmentsRef = useRef<{
    clientId: string;
    attachments: RemoteSerializedAttachment[];
  } | null>(null);
  // 当前 session 的 composer 附件是页面实例级 state；replaceParams 原地切任务不会
  // 自动卸载它们。状态 / OSS 回收走 ref 读取最新快照；上传代际封口必须由调用方
  // 使用旧 session render 捕获的方法执行，不能在 cleanup 时误封新 session。
  const discardSessionComposerAttachmentStateRef = useRef<() => void>(() => undefined);
  discardSessionComposerAttachmentStateRef.current = () => {
    // 排队编辑时 composer 正展示队列条目的 files，用户原本未发送的附件在 stash。
    // 两批都属于 A；切到 B 时都不能恢复或复用。对非 OSS 的队列文件 discard 是 no-op。
    const editing = queueEditingRef.current;
    const currentAttachments = [...attachmentsRef.current];
    const deferQueueEditAttachments = !!editing && !!queueEditSaveInFlightRef.current;
    if (editing && deferQueueEditAttachments && currentAttachments.length > 0) {
      queueEditScopeExitAttachmentsRef.current = {
        clientId: editing.clientId,
        attachments: currentAttachments,
      };
    }
    const attachmentsById = new Map<string, RemoteSerializedAttachment>();
    // 保存中的当前托盘可能马上成为队列条目的正式 files；由旧 session cleanup
    // 等保存落定后再区分“已保存”与“编辑期临时新增”，这里不能提前 DELETE。
    if (!deferQueueEditAttachments) {
      for (const attachment of currentAttachments) attachmentsById.set(attachment.id, attachment);
    }
    for (const attachment of editing?.stashedAttachments ?? []) {
      attachmentsById.set(attachment.id, attachment);
    }
    releaseUploadedSources([...attachmentsById.keys()]);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachmentPreviews({});
    setMediaAssetAttachments({});
    setComposerPreviewAttachmentId(null);
    setAttachmentError(null);
    composerAnnotationsRef.current?.forgetAllAttachments();
    for (const attachment of attachmentsById.values()) {
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
    }
  };
  // 抽屉入口会在 replaceParams 前同步调用；这里仍保留 sessionId / 卸载兜底，覆盖
  // 其它原地换代入口。effect 捕获本次 render 的 scope-change 方法，A cleanup 只封 A。
  useEffect(() => () => {
    discardAllPendingUploadsForScopeChange();
    discardSessionComposerAttachmentStateRef.current();
  }, [discardAllPendingUploadsForScopeChange, sessionId]);
  useLayoutEffect(() => {
    const discard = () => {
      cancelPendingAttachmentCreation(sessionId, deviceId);
      discardAllPendingUploadsForScopeChange();
      discardSessionComposerAttachmentStateRef.current();
    };
    beforeSessionSwitchRef.current = discard;
    return () => {
      if (beforeSessionSwitchRef.current === discard) beforeSessionSwitchRef.current = null;
    };
  }, [beforeSessionSwitchRef, discardAllPendingUploadsForScopeChange, sessionId, deviceId]);
  const queueEditLockOwnerRef = useRef<QueueEditLockOwner | null>(null);
  const queueEditSaveOwnerRef = useRef<QueueEditLockOwner | null>(null);
  // 「已出队、消息尚未回流」的落定中条目:桌面端 drain 会先从 pendingQueue 摘除、
  // 后落库推送,device-link 下两者相隔可感知——此间继续渲染半透明气泡(转圈徽标),
  // 消息回流(clientId 进入 queueHiddenClientIds)或超时后移除,保证「原位变实」
  // 不闪断。用户主动删除的条目经 locallyRemoved 集合排除,不产生幽灵气泡。
  // 状态本体带归属会话:同一个 SessionScreen 实例会原地从会话 A 切到 B,而清理是**被动**
  // effect(layout effect 先跑、它后跑),清理落地前 B 的首帧会照着 A 的残留画气泡 ——
  // 用户会在 B 里看到一瞬间 A 的消息内容(review P1)。带上 sessionId 后读侧一律先核身份,
  // 不匹配即视为空,时序不再影响正确性;被动清理只剩释放内存的作用。
  const [settlingState, setSettlingState] = useState<{
    sessionId: string;
    items: readonly QueuedRemoteMessage[];
  }>(() => ({ sessionId, items: [] }));
  const settlingQueueItems = settlingState.sessionId === sessionId ? settlingState.items : EMPTY_SETTLING_ITEMS;
  /** 更新本会话的落定集合;跨会话残留一律先丢掉再算(不把 A 的条目并进 B)。 */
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
  /**
   * 按任务、消息和图片顺序保存发送预览，跨桌面端媒体地址物化继续使用。
   *
   * 排队气泡里的图不能等 sentAttachmentThumbStore 那条链(上传落定 → 拷进自有目录 →
   * AsyncStorage hydrate)——期间查询一律返回 null,气泡只能画空占位格。发送时手边就有
   * 预览,记下来直接用;store 仍是重开会话 / 预览失效后的后备。
   * 活跃发送条目全部保留，另保留最近 64 条历史记录；正式内容还会核对图片指纹。
   */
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
  // 「乐观气泡已上屏、enqueue RPC 尚未落定」的 clientId:这段窗口消息是否真的发出
  // 还没有答案(弱网可达数秒,且失败会回滚摘除气泡),徽标必须是转圈而不是「排入
  // 队尾」——后者是已确认入队的语义。成功 / 回滚 / 转失败任一落定即移除。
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
    // Capture at send time, not when React later runs the state updater.
    const observed = latestMessagesRef.current;
    // Match Desktop's idle-send placement. Busy follow-ups retain the existing
    // pending tail until authoritative history supplies their transcript row.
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
      previous: [...before.pendingQueue, queued],
      current: projection.pendingQueue,
      previousSteeringClientIds: new Set(before.steeringQueueClientIds),
      currentSteeringClientIds: new Set(projection.steeringQueueClientIds),
      hiddenClientIds: confirmedHistoryUserClientIds(historyView.view.getSnapshot(), remoteSessionStore.getMessages(sessionId)),
      // Local cancellation is filtered by settlingRetired on the current render;
      // do not capture its pre-enqueue state across the asynchronous RPC.
      locallyRemovedClientIds: new Set(),
    });
    // The enqueue RPC can finish after drain but before any queued frame commits.
    // Transfer ownership in the same completion callback, including reconciled ACK loss.
    if (completed.length > 0) {
      if (!settlingAddedAtRef.current.has(clientId)) settlingAddedAtRef.current.set(clientId, Date.now());
    }
    if (!accepted) {
      settlingAddedAtRef.current.delete(clientId);
      setLocallyRemovedQueueClientIds((current) => new Set([...current, clientId]));
    }
    setSettlingQueueItems((current) => accepted ? mergeSettlingItems(current, completed)
      : current.filter((item) => item.clientId !== clientId));
  }, [sessionId, setSettlingQueueItems, historyView.view]);
  /**
   * 落定判定的基线:上一帧的 pendingQueue 与插队标记。
   *
   * 必须是 state,不能是 ref(review P1)。render 阶段的现算(derivedSettlingItems)拿它
   * 当输入,而 useMemo 只在**列出的依赖**变化时重算——基线放 ref 时它推进不触发重算,
   * memo 就带着「上一次转移」的答案继续活着:队首被其它控制端删除 / 被 /clear 消化、
   * 消息永不回流时,10s 超时把条目从 settlingQueueItems 移除后,过期缓存又把它加回来,
   * 转圈永不停。放 state 后 memo 的依赖 = 它的全部输入,这类错误在结构上不可能再出现。
   * 存 projection 的原数组引用(不拷贝)是为了让「本帧是否已处理过」可用身份判定。
   */
  const [settlingBaselineState, setSettlingBaseline] = useState<{
    sessionId: string;
    queue: readonly QueuedRemoteMessage[];
    steeringSource: readonly string[];
    steeringClientIds: ReadonlySet<string>;
  }>(() => ({ sessionId, queue: [], steeringSource: [], steeringClientIds: new Set() }));
  // 基线同样按会话核身份:切到 B 的首帧若拿 A 的队列当基线,A 里有、B 里没有的条目会被
  // 判成「刚出队」,当场把 A 的消息画进 B(review P1)。不匹配 → 空基线 = 判不出消失。
  const settlingBaseline = settlingBaselineState.sessionId === sessionId
    ? settlingBaselineState
    : EMPTY_SETTLING_BASELINE;
  /** 用户本地主动删除的排队条目(同上:落定判定的输入,必须对 memo 可见)。 */
  const [locallyRemovedQueueClientIds, setLocallyRemovedQueueClientIds] = useState<ReadonlySet<string>>(new Set());
  const [pendingHistoryExpanded, setPendingHistoryExpanded] = useState(false);
  const [pendingInteractionActiveRequestId, setPendingInteractionActiveRequestId] = useState<string | null>(null);
  const [jumpFocusTarget, setJumpFocusTarget] = useState<{
    clientId: string;
    seq: number;
  } | null>(null);
  const jumpToMessage = useCallback((clientId: string) => {
    if (!clientId) return;
    setJumpFocusTarget((current) => ({
      clientId,
      seq: (current?.seq ?? 0) + 1,
    }));
  }, []);
  useEffect(() => {
    setJumpFocusTarget(null);
  }, [sessionId]);
  useEffect(() => {
    if (!jumpFocusTarget) return;
    const timer = setTimeout(() => setJumpFocusTarget(null), 1800);
    return () => clearTimeout(timer);
  }, [jumpFocusTarget]);
  /**
   * 用户主动收起的待处理请求(按 requestId),来自模块级 store。
   *
   * 不能是本组件的 state:契约是「只有该请求被回答 / 撤销才失效」,而离开任务会卸载本页,
   * 组件 state 随之丢失——再进来同一条仍在 pending 的请求又会展开占满屏(#1493 review)。
   * store 按 sessionId 隔离,切换会话不串状态。
   */
  const collapsedPendingRequestIds = useCollapsedPendingRequestIds(sessionId);
  const [pendingPlanViewerState, setPendingPlanViewerState] = useState<MobilePlanViewerState>('half');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSearchIndex, setActiveSearchIndex] = useState(-1);
  const [routeFocusedClientId, setRouteFocusedClientId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [sending, setSending] = useState(false);
  // send() 的同步重入锁:sending state 要等 re-render 提交才可见,主线程卡顿时
  // 连点发送会在同一拍里多次穿过 state 守卫,把同一条消息重复 enqueue(issue #755)。
  // ref 在 send() 同步段立即置位,后续点击当场拦下(同 new.tsx creatingRef /
  // voiceStopInFlightRef 的既有模式)。
  const sendInFlightRef = useRef(false);
  const rawOutboxRecords = useSyncExternalStore(mobileDurableOutbox.subscribe, mobileDurableOutbox.getSnapshot);
  const durableOutboxRecords = useMemo(() => rawOutboxRecords.filter((record) => record.accountId === outboxOwner.accountKey && !isDurableOutboxSettled(record)), [rawOutboxRecords, outboxOwner]);
  const taskOutboxRecords = useMemo(() => durableOutboxRecords
    .filter((r) => r.deviceId === deviceId && r.item.sessionId === sessionId && r.accountId === getMobileAuthOwner().accountKey),
    [durableOutboxRecords, deviceId, sessionId]);
  const failedCreationRecord = useMemo(
    () => taskOutboxRecords.find((r) => r.state === 'failed' && hasUncreatedHostSession(r) && !isDurableCreationDraft(r)) ?? null,
    [taskOutboxRecords],
  );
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
  // Only pre-accept composer continuations belong to this page; delivery belongs to the app.
  const outboxSessionAliveRef = useRef<string | null>(sessionId);
  const [messageListFollowLatestRequestKey, setMessageListFollowLatestRequestKey] = useState(0);
  const [bottomOverlayContentHeight, setBottomOverlayContentHeight] = useState(0);
  // Where the input starts inside the bottom overlay. Status rows and bars
  // above it carry their own surfaces, so the edge blur starts at the input.
  const [composerInputTop, setComposerInputTop] = useState(0);
  const [topOverlayHeight, setTopOverlayHeight] = useState(0);
  const composerResizeDraggingRef = useRef(false);
  const pendingBottomOverlayHeightRef = useRef<number | null>(null);
  const [composerActivityStartedAt, setComposerActivityStartedAt] = useState<number | null>(null);
  const lastPendingPlanRequestIdRef = useRef<string | null>(null);
  const [queueBusy, setQueueBusy] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [messageActionBusy, setMessageActionBusy] = useState<{
    clientId: string;
    kind: MobileMessageActionBusyKind;
  } | null>(null);
  const [forkModelPickerOpen, setForkModelPickerOpen] = useState(false);
  const [pendingCreationModelPickerOpen, setPendingCreationModelPickerOpen] = useState(false);
  const modelCatalogOpen = modelSheetOpen || forkModelPickerOpen || pendingCreationModelPickerOpen;
  const [rewindState, setRewindState] = useState<RewindPreviewState>({ kind: 'idle' });
  // 切 session 时同步(render 阶段)重置回撤确认框 / busy / loading 态并递增「请求代际」。SessionScreen 切
  // session 复用实例、不 remount,这些本地 UI state 不会自动重置,残留会让确认框跨 session 出现且
  // 无法自愈(messageActionBusy 残留还会置灰目标 session 的消息操作栏)。用 React 官方「prop 变化时
  // 调整 state」的 render 阶段模式而非 useEffect:同步生效,既无切换首帧的残留闪帧,也不留「路由已切、
  // passive effect 未跑」的窗口——那个窗口里 in-flight preview/commit 返回会用旧代际误判为未过期,把
  // stale UI 写到当前在屏 session(代际递增同理必须同步,否则请求返回时读到的还是旧代际)。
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
  // 账号级限额快照(`maker:usage:account` 原始返回):账号级数据本身跨会话共享,但
  // 会话 agentKind 不同时语义不同(只对 codex 会话拉取/展示),随 sessionId 一起清。
  const [accountUsage, setAccountUsage] = useState<unknown>(null);
  // Codex app-server 权威额度 + reset credit 快照。单独保留完整 DTO,同时把其中
  // rateLimits 投影到 accountUsage,复用已有窗口 UI 并兼容老被控端只读通道。
  const [codexRateLimits, setCodexRateLimits] = useState<MobileCodexRateLimitsResult | null>(null);
  const [codexResetBusy, setCodexResetBusy] = useState(false);
  // consume 回包丢失时保留本次 UUID;即使面板重新拉取额度,重试也不能换 key。
  const [codexResetRetryKey, setCodexResetRetryKey] = useState<string | null>(null);
  // 账号控制快照的归属会话号；上下文详情缓存由菜单自身管理。
  const contextUsageSessionRef = useRef(sessionId);
  useEffect(() => {
    if (contextUsageSessionRef.current === sessionId) return;
    contextUsageSessionRef.current = sessionId;
    setAccountUsage(null);
    setCodexRateLimits(null);
    setCodexResetBusy(false);
    setCodexResetRetryKey(null);
  }, [sessionId]);
  const [hostCapabilities, setCapabilities] = useState<MobileAgentCapabilities | null>(null);
  // —— 插件引擎(Desktop docs/plans/acp-plugin-bridge.md) ——
  // 插件引擎任务(agent_kind = 'acp')没有内置 Harness 身份：主机级开关沿用被控电脑上报的能力，
  // 模型、思考深度与权限模式换成引擎自己的(pluginEngineSessionCapabilities)。
  const pluginEngineTask = isPluginEngineSessionKind(currentSession?.agentKind);
  const pluginEngineSwitchIntent = currentSession?.pluginEngineSwitchIntent ?? null;
  const currentPluginEngineIsRemote = !!currentSession?.agentDeviceId && currentSession.agentDeviceId !== deviceId;
  const pluginEngineTargetId = pluginEngineExecutionDeviceId(currentSession?.agentDeviceId, pluginEngineSwitchIntent);
  const pluginEngineTargetIsRemote = !!pluginEngineTargetId && pluginEngineTargetId !== deviceId;
  // 与 Desktop 切换准入一致：放开所有非只读、非归档、非 SSH、非 review、非共享访客会话的插件引擎切换。
  const pluginEngineSwitchEligible = !!currentSession && !!deviceId && !isSharedTaskPeer(deviceId)
    // Agent 在另一台电脑的任务照样可以：选插件引擎时 Agent 回到被控电脑(被控端负责换位置)。
    && !currentSession.remoteHostId
    && isPluginEngineSwitchSourceAllowed(currentSession.source)
    && currentSession.status !== 'archived';
  const pluginScreenFocused = useIsFocused();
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
    invoke,
    keepDeviceIds: pluginEngineKeepDeviceIds,
    connectionEpoch,
  });
  const allSessionPluginEnginesRaw = useMemo(
    () => remotePluginEngines.engines.length
      ? [...pluginEngines.engines, ...remotePluginEngines.engines]
      : pluginEngines.engines,
    [pluginEngines.engines, remotePluginEngines.engines],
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
  }
  useEffect(() => () => { historyRequestSeqRef.current += 1; }, []);
  // UI 错误可被任意操作清掉；transport hold 独立锁存所有连接恢复来源，直到当前
  // 设备完成一次权威同步。error 可空：纯 relay / presence 断线未必产生请求错误。
  const [outboxTransportHold, setOutboxTransportHold] = useState<{
    deviceId: string;
    error: string | null;
  } | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  // 会话已读回执的同步门槛 key:`${sessionId}:${connectionEpoch}`,由 syncSession 尾部写入。
  // 与 lastSyncedAt 不同,它按 session + 连接代区分——屏实例复用、原地切 session 时
  // lastSyncedAt 不会归零,不能用来判断「当前会话本次连接已同步」。epoch 经 ref 读取,
  // 避免把 connectionEpoch 加进 syncSession deps 引发额外整窗重拉。
  const [readAckSyncedKey, setReadAckSyncedKey] = useState<string | null>(null);
  const [contentSyncedKey, setContentSyncedKey] = useState<string | null>(null);
  const subscriptionAck = deviceId && sessionId
    ? (getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null)
      : null;
  const contentRecoveryKey = subscriptionAck === null ? null
    : JSON.stringify([deviceId, sessionId, connectionEpoch, subscriptionAck]);
  const contentRecoveryKeyRef = useRef(contentRecoveryKey);
  contentRecoveryKeyRef.current = contentRecoveryKey;
  // interrupted 只依赖 getSession 的权威时间戳；兄弟快照失败不能把这道门永久关住。
  // 已读回执仍继续使用上面的整窗门槛，避免消息未同步就提前清 attention。
  const [sessionMetadataSyncedKey, setSessionMetadataSyncedKey] = useState<string | null>(null);
  const readAckEpochRef = useRef(connectionEpoch);
  readAckEpochRef.current = connectionEpoch;
  // 后台订阅重试不能越过任务/设备/连接代切换，也不能在页面卸载后把已清理的 owner
  // 重新登记回来。render 阶段先发布最新 identity；旧 effect 的 cleanup 只清自己。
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
  // The resident list can reactivate with its previous React props before the
  // route republishes. Check the existing focus authority again at positioning.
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
  // 门槛代号:每次「作废门槛」(原地切 session / liveAttention 上升沿)都递增。
  // sync 尾部只有代号与自己启动时一致才允许落 key——否则 A→B→A 场景下,visit-1
  // 的在途旧 load 会在重置之后用**相同的** `${sessionId}:${connectionEpoch}` 把门槛
  // 重新写开(旧 load 的数据不含离开期间的新内容),抢在本次访问排队的 load 之前
  // 放行回执。代号一变,旧 load 的尾部写入直接作废。
  const readAckGateGenRef = useRef(0);
  // 原地切 session(实例复用)时 render 阶段同步清掉门槛:A→B→A 在同一连接代内,
  // A 上次访问落的 key 仍等于 `${sessionId}:${connectionEpoch}`,若不清,回到 A 会在
  // 新一轮 load() 拉到最新窗口前就凭缓存消息放行回执(离开期间只有轻 topic 在走,
  // 缓存未必含新完成 turn 的内容)。每次切换都强制等本次访问的 sync 重新落 key。
  // A new push visit to the same route must also wait for its new message window.
  const readAckVisitKey = JSON.stringify([deviceId, sessionId, notificationResponse]);
  const [prevReadAckVisitKey, setPrevReadAckVisitKey] = useState(readAckVisitKey);
  if (prevReadAckVisitKey !== readAckVisitKey) {
    setPrevReadAckVisitKey(readAckVisitKey);
    setReadAckSyncedKey(null);
    setSessionMetadataSyncedKey(null);
    setContentSyncedKey(null);
    readAckGateGenRef.current += 1;
  }
  // 远程媒体取件队列:屏实例级缓存 + 同 url 去重 + 并发上限(每次取件都让桌面端
  // 真实上传一次 OSS,列表缩略图懒取件后必须收敛)。deps 经 ref 透传保持队列实例稳定;
  // 队列生命周期 = 单个会话:切 sessionId / 页面卸载时 releaseAll + 补删,
  // 下个会话首次取件再懒建新实例(见下方 sessionId 键控的清理 effect),
  // 上一会话的 OSS 对象不跨会话累积。
  const remoteMediaDepsRef = useRef({ auth, maker });
  // useLayoutEffect 而非 useEffect:子组件(MediaPreview)的取件是被动 effect,
  // 会晚于父层 layout effect、早于父层被动 effect——切会话首批取件必须已看到
  // 新 deps,否则会拿旧 maker/auth 向上一台设备取件。
  useLayoutEffect(() => {
    remoteMediaDepsRef.current = { auth, maker };
  }, [auth, maker]);
  // 图片磁盘缓存(跨会话屏 / 跨启动,全 App 共用一份,见 cachedRemoteMediaQueue):命中直接回
  // 本地 file://,零取件零桌面上传;未命中取件成功后后台落盘。forceRefresh(skipCache)时绕过并覆盖写自愈。
  // 磁盘缓存源键加设备命名空间:缓存跨账号/设备存续,不同被控端可能产生相同的
  // xdt-image:// url 字符串,裸 url 作键会把上一账号/设备的缓存文件当命中返回
  // (隐私 + 内容错乱)。经 ref 读当前 deviceId,队列工厂闭包不依赖它重建。
  const deviceIdRef = useRef(deviceId);
  // 同上:layout effect 保证子组件被动 effect 起跑前命名空间已切到新设备,
  // 首批 lookup/store 不会落进上一设备的键空间。
  useLayoutEffect(() => {
    deviceIdRef.current = deviceId;
  }, [deviceId]);
  // 账号 id 经 deps ref 读(layout effect 已同步刷新)。
  const diskCacheSourceOf = useCallback(
    (url: string) => remoteMediaDiskSource(remoteMediaDepsRef.current.auth.user?.id, deviceIdRef.current, url),
    [],
  );
  const remoteMediaQueueRef = useRef<CachedRemoteMediaQueue | null>(null);
  // 队列工厂:本屏切 sessionId 不重挂载,换会话时旧队列 releaseAll 后必须换全新
  // 实例(released 标志一次性,释放过的队列不再回填缓存)。
  const createRemoteMediaQueue = useCallback(() => createCachedRemoteMediaQueue(() => {
    const deps = remoteMediaDepsRef.current;
    return {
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
  // Increments whenever a startup is superseded (screen unmount / session
  // switch). startVoiceRecording re-checks it after each await so a startup
  // that resumes on a dead screen tears down the resources it acquired
  // (claimed prewarmed ASR connection, controller/mic) instead of leaking them.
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
  }) => Promise<boolean | void>) | null>(null);
  const sendButtonRef = useRef<ViewInstance>(null);
  const composerSendTargetEnabledRef = useRef(false);
  // Match the keyed palette lifetime. Old requests/cleanup retain their old
  // reference and cannot affect command dispatch in the next draft scope.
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
  // palette 点选的 agent-skill 名字(含 sessionId 绑定):保留到下次发送或再次打开
  // palette;sessionId 绑定防止切换会话时旧点选污染新会话的 dispatch。
  // 发送侧在 slashCommands=[] 时仍能区分「点选了 skill」与「直接手输」,确保
  // 点选的 skill 不被白名单拦截误分流到 learn:start。
  const pendingSkillSelectionRef = useRef<{ name: string; sid: string } | null>(null);
  const extraDirBrowseSeqRef = useRef(0);
  const autoRetrySyncStateRef = useRef<{ identity: string; attempt: number } | null>(null);
  const loadedRouteFocusKeyRef = useRef<string | null>(null);
  const appliedRouteFocusKeyRef = useRef<string | null>(null);
  const appliedRouteComposerFocusKeyRef = useRef<string | null>(null);
  const handleChipMenuActionRef = useRef<(key: ChatFileChipMenuActionKey, target: ChatFilePathTarget) => void>(() => {});
  const targetAvailableRef = useRef<boolean | null>(null);
  const targetAvailableDeviceRef = useRef<string | null>(null);
  // 记录已为哪个连接 epoch 触发过 resync;初值 = 首渲染时的 epoch,使首开由 mount effect 单独负责,
  // 这个 epoch effect 只在真正重连(epoch 变化)时再同步,避免首开连环重 sync 导致列表重排跳动。
  const syncedConnectionEpochRef = useRef(connectionEpoch);
  const sessionManagedByHost = useHostManagedSession(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    currentSession,
  );
  // 协同(Orca):+ 面板「协同模式」二级视图 + Lead / Worker 导航。团队真身在被控端。
  // Lead <-> Worker 往返不能用 push:session 路由带 getId,同 id 的 PUSH 会被 StackRouter
  // 「复用 + 移到栈顶」,返回手势就落回 Worker,且每往返一次改写一次栈内 Screen 顺序
  // (Android 白屏)。已在栈里 → dismissTo 回退,不在栈里 → push。理由与不变量见
  // collabSessionNavigation.ts。
  const openCollabSession = useCallback((
    targetSessionId: string,
    target?: { deviceId: string; deviceName?: string | null },
    focusComposer = false,
  ) => {
    if (!deviceId || !targetSessionId) return;
    // 在另一台电脑运行的 Worker 打开那台上的真实任务；其余沿用当前电脑。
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
  // 来源目录在协同 hook 之后才取得(它依赖 Worker 选择器是否打开),经 ref 在提交时读。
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
    // 按区域限定的账号键:Global 与中国大陆版同号不同人,记忆(含完全访问)不能串。
    prefsScope: outboxOwner.accountKey || null,
    connectionEpoch,
    getProviders: () => collabProvidersRef.current,
    // 插件引擎任务同样可以作为协同 Lead（对齐 Desktop PR #13001；旧被控端报错由 describeOrcaError 兜底）。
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
    // 远程供应商：被控电脑声明支持时，Worker 可以像任务一样选其他电脑 / 分享的供应商。
    workerAgentLocationSelectable: capabilities?.supportsOrcaWorkerAgentDevice === true,
    workerModelGroupSelectable: capabilities?.supportsOrcaWorkerModelGroup === true,
    screenFocused: pluginPushRefreshActive,
    canUpdateWorker: capabilities?.supportsOrcaWorkerUpdate === true,
    hasOlderMessages: hasOlderMessages || historyView.snapshot.hasMore,
  });
  const { running: runningModel, pending: pendingModel } = taskModelCatalogRoutes(currentSession, deviceId);
  const composerDeviceProviders = useDeviceProviders(
    deviceId || undefined,
    modelCatalogOpen,
    runningModel?.deviceId === deviceId ? runningModel.route : undefined,
    pendingModel?.deviceId === deviceId ? pendingModel.route : undefined,
  );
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
  // SSH 远端 Lead 的 Worker 只能用远端可路由的来源(与桌面创建 Worker 面板同口径)。
  const collabWorkerProviders = useMemo(
    () => orcaWorkerProvidersForLead(collabDeviceProviders.providers, !!currentSession?.remoteHostId?.trim()),
    [collabDeviceProviders.providers, currentSession?.remoteHostId],
  );
  collabProvidersRef.current = collabDeviceProviders.ready ? collabWorkerProviders : null;
  // Worker 任务打开详情时刷新自身记录(焦点可能已在别处变化)。
  const refreshWorkerSelf = collab.refreshWorkerSelf;
  useEffect(() => {
    if (settingsOpen && collab.isWorker) void refreshWorkerSelf();
  }, [collab.isWorker, refreshWorkerSelf, settingsOpen]);
  // 新建任务页在后台开启协同失败时任务照单任务继续,提示在这里(跳转后的会话页)出现。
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
  // Codex 限额读取 / 重置作用于被控电脑的账号:Agent 在另一台电脑运行时(远程 Agent)这一轮消耗的
  // 是那台的账号,被控电脑的控件与之无关(余量改由任务菜单读那台,见 sessionUsageAccount)。
  const localCodexRateLimitControl = !sessionAgentRunsOnOtherComputer(currentSession)
    && canUseLocalCodexRateLimitControl(currentSession, accountProvider);
  const accountProviderId = currentSession?.providerId ?? 'openai';
  const accountControlScope = `${deviceId}\0${sessionId}\0${accountProviderId}`;
  const accountControlScopeRef = useRef(accountControlScope);
  accountControlScopeRef.current = accountControlScope;
  const [storedAccountControlScope, setStoredAccountControlScope] = useState(accountControlScope);
  // Reset during render, before a menu or reset callback can receive another account's offer.
  // React rerenders this component before committing its children when its own state changes here.
  if (storedAccountControlScope !== accountControlScope) {
    setStoredAccountControlScope(accountControlScope);
    setAccountUsage(null);
    setCodexRateLimits(null);
    setCodexResetBusy(false);
    setCodexResetRetryKey(null);
  }
  const isDeviceAccessRevoked = !!deviceId && revokedDevices.has(deviceId);
  const isSharedTaskAccessRevoked = isDeviceAccessRevoked && isSharedTaskPeer(deviceId);
  // 熔断 open:被控电脑「进程活着但不回包」的半死态;relay status 恒 online,必须单独入参。
  const isDeviceUnresponsive = !!deviceId && unresponsiveDevices.has(deviceId);
  // 熔断已关后残留的 DEVICE_UNRESPONSIVE 错误按陈旧丢弃,且必须一次性解析、
  // 两个消费方共用(review P1):banner 用它,下面的 remoteUnavailableReason 也
  // 用它——否则恢复后横幅消失了,composer 却仍被 stale 快照锁在不可用态,
  // 直到手动同步才解开。
  const connectionError = resolveEffectiveConnectionError(
    isDeviceAccessRevoked ? '[ACCESS_REVOKED] access revoked by target device' : (syncError ?? error),
    isDeviceUnresponsive,
  );
  // 面向 UI 展示的错误过滤掉手机弱网、瞬时断线与熔断无响应，避免打扰用户；
  // 上面的 connectionError 仍完整保留供内部 outbox hold 与自动重试状态机使用。
  const visibleConnectionError = resolveVisibleConnectionError(connectionError, isDeviceUnresponsive);
  // dispatch / Stop 与恢复 edge 共用 Context 内随 connection epoch 重置的三态 verdict，
  // 不再拿跨 epoch 保留的旧 presence 快照作第二份可用性真源。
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
  // 当前 error 比旧 hold 更新：确定性错误出现时必须立即压过旧的断线提示；只有
  // 当前 error 已清空，才继续沿用 hold 等权威同步收口。
  const activeOutboxTransportError = connectionError === null
    ? heldOutboxTransportError
    : screenAutoRecoveringError;
  // 连接阻塞一旦出现就锁存。layout effect 早于下方 passive pump effect，保证同一
  // commit 的状态翻转也先关门；成功 sync 尾是唯一清门位置，失败（含 NOT_FOUND）
  // 都不能拿旧 session 行派发。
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
  // 若 offline→online 被 React 合并进单次 render，旧连接代没有机会先锁存；render
  // 阶段直接比较 epoch / presence edge，挡住本帧 pump。对应 effect 随即锁存 hold
  // 并启动 sync，后续仍只由成功尾解除。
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
  const companionEntry = useRemoteResourceSession(deviceId, deviceName, sessionId,
    currentSession?.id === sessionId && hasRenderedMessages
      && readAckSyncedKey === `${sessionId}:${connectionEpoch}` &&
      // A pre-ACK snapshot may omit replies sent before the subscription took effect.
      contentRecoveryKey !== null && contentSyncedKey === contentRecoveryKey
      && !outboxRecoverySyncHeld && !loading,
    sessionMetadataSyncedKey === `${sessionId}:${connectionEpoch}`
      && (readRouteParam(params.resourceKind) !== 'bot' || currentSession?.source === 'bot'),
    preserveShareForCanonicalRedirect);
  const companionResource = companionEntry.resource;

  // 对齐 Desktop：输入与发送仍可排队，但模型、权限、Plan、停止等需要即时访问
  // 被控端的操作在明确断线时禁用。presence unknown 仍允许，避免旧缓存永久锁死入口。
  const remoteRealtimeControlsUnavailable = status !== 'online'
    || targetAvailableForDispatch === false
    || isDeviceUnresponsive
    || outboxRecoverySyncHeld || !companionEntry.ready;
  const remoteStopUnavailable = remoteRealtimeControlsUnavailable;
  const outboxConnectionState: MobileOutboxConnectionState = {
    relayOnline: status === 'online',
    targetAvailable: targetAvailableForDispatch,
    deviceUnresponsive: isDeviceUnresponsive,
    autoRecoveringError: outboxRecoverySyncHeld || !companionEntry.ready,
    syncInProgress: loading,
  };
  // pumpOutbox 是跨 render 的 async 循环，每轮必须读最新连接态；只捕获某一帧会在
  // 派发第一条期间掉线后继续把后续 FIFO 条目打进已经断开的链路。
  const outboxConnectionStateRef = useRef(outboxConnectionState);
  outboxConnectionStateRef.current = outboxConnectionState;
  const outboxConnectionDispatchBlocked = shouldHoldOutboxDispatchForConnection(
    outboxConnectionState,
  );
  // 待发气泡只对确认对方电脑离线给「连上 XX 后自动发送」；手机自身断网、重连或
  // 熔断探测期保持乐观发送态（静默转圈、点击可取消），不打扰用户。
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
  // 弱网普通断线也要有可见信号(消息流静默停更没有任何提示),经防闪延迟后显示
  const connectionRecoveryError = companionEntry.error ?? activeOutboxTransportError ?? connectionError;
  const bannerError = connectionRecoveryError ?? historyError;
  const bannerRetriesHistory = connectionRecoveryError === null && historyError !== null;
  const contentRecoveryState = contentRecoveryKey !== null
    && contentSyncedKey === contentRecoveryKey
    && readAckSyncedKey === `${sessionId}:${connectionEpoch}`
    && !outboxRecoverySyncHeld
    ? 'recovered' : 'syncing';
  useContentRecoveryDiagnostics(contentRecoveryState, `${deviceId}:${sessionId}`);
  const showConnectionBanner = useShowConnectionBanner(
    status,
    bannerError,
    connectionIssue,
    isDeviceUnresponsive,
  );
  // A cloud companion on its main computer (cloud-companions.md §3.1): like an IM chat, a briefly
  // unreachable computer does not interrupt reading; only a message that cannot get through for a
  // while offers to continue on another computer.
  const cloudHome = useCloudCompanionHome(!!companionResource);
  const cloudHomeActor = cloudHome.supported && companionResource
    ? (cloudHome.actors.find(
          (actor) => actor.kind === 'bot' && actor.externalId === companionResource.ref.id && actor.homeDeviceId === deviceId) ?? null)
      : null;
  const cloudHomeUnreachable = useSustained(!!cloudHomeActor
    && localNetworkStatus !== 'unavailable'
    && isMessageWaitingForCloudHome(durableOutboxRecords, { deviceId, sessionId }, outboxConnectionState));
  const quietConnection = !!cloudHomeActor;
  const hasCurrentSession = currentSession !== null;
  const currentAgentKind = useMemo(
    () => (currentSession ? agentKindForSession(currentSession) : null),
    [currentSession?.agentKind, currentSession?.id],
  );
  // —— 自动化 run「激活即已读」(对齐桌面端 CCAgentSidebarUpper):打开会话读完报告后,
  // 把该会话名下未读 run 在被控端标已读;host 随之广播 read 事件,首页 / 设备列表红点自动清除。
  const scheduleEventSnapshot = useRemoteScheduleEventSnapshot(deviceId);
  const completedRunId = unreadRunIdFromProjection(scheduleEventSnapshot.lastProjection, sessionId);
  // 同一轻量索引同时提供历史失败提示和未读记录；已读不会消除历史失败。
  const scheduleNoticeSource = JSON.stringify([getActiveMobileSessionRealm(), auth.user?.id, deviceId, sessionId]);
  const sessionSourceForSchedule = currentSession?.source;
  const sessionArchivedForSchedule = currentSession?.status === 'archived';
  const [scheduleFailure, setScheduleFailure] = useState<{ source: string; run?: FailedScheduleRunSnapshot;
  } | null>(null);
  // —— 会话未读「真实展示即已读」回执 ——
  // 手机端打开会话且**本次连接代已完成整窗同步**后,驻留满 dwell 把被控端该会话的
  // 未读态(灵动岛 / Dock 角标 / 桌面侧栏红绿点)清掉;被控端清完经 sessions relay
  // 推回 attention=false,手机端列表绿/红点自动收敛。intent 用 'explicit':用户主动点进
  // 会话且最新内容已渲染,等价于桌面「报错 UI 真实展示」,可清 error 未读。触发面:
  //  - 打开 / 重连(connectionEpoch),整窗同步完成且消息已渲染(空拉取不算已读);
  //  - 会话开着时 turn 刚跑完翻未读(liveAttention 翻 true)——用户正注视,补一次回执。
  // 同步门槛(readAckSyncedKey):屏实例复用、原地切 session 时,store 里可能先渲染出
  // 缓存 / 上一窗口的旧消息——只凭 messages.length 就发回执,会把用户尚未看到的新内容
  // 标成已读。sync 尾部记录「哪个 session 在哪个连接代完成过整窗同步」,回执 effect
  // 校验其等于当前 `${sessionId}:${connectionEpoch}` 才起计时;切会话 / 断线重连后都要
  // 等新一轮同步落地。in-flight 旧 sync 写的是旧 sessionId 的 key,不会误放行。
  // liveAttention 回落(true→false,通常是本回执生效后 relay 推回)不重发:lastAckKeyRef
  // 记录本 epoch 已回执过,避免每个 turn 结束多打一次无谓 invoke。key **只在结果落定后**
  // 写入:成功或永久失败(如老被控端 CHANNEL_NOT_ALLOWED,重试无意义)才记;瞬态失败
  // (DEVICE_LINK_TIMEOUT 等)先走 withTransientRemoteRetry 原地退避重试,重试耗尽仍不记
  // key——留给下一次依赖变化(重连 connectionEpoch / liveAttention 翻转)自然补发,
  // 不让一次超时把回执永久吞掉。
  // useFocusEffect 保证仅前台聚焦本会话时计时,驻留期内离开则取消(没看完不算已读)。
  const liveAttention = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.getSessionLiveActivity(sessionId)?.attention === true,
  );
  const companionChat = useHostManagedSession(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
    companionResource?.ref.kind === 'bot' ? { source: 'bot' } : currentSession,
    false,
  );
  const lastAckKeyRef = useRef<string | null>(null);
  const sessionResourceCards = useSessionResourceCards(
    deviceId, deviceName, sessionId, currentSession?.source, remoteSessionRunning,
  );
  // Without a mounted input there is no marker; fall back to the whole bottom layer.
  const composerBackdropTop = sessionResourceCards.blocked ? 0 : composerInputTop;
  // AppState 门槛:锁屏 / 切后台时导航焦点不变,useFocusEffect 的 cleanup 不会跑,
  // 驻留计时器可能在没有真实前台展示的情况下(甚至后台恢复补跑时)发出 explicit
  // 回执。把 AppState 作为回执 effect 的重算信号:离开 active 立刻取消未到期的
  // 计时,回到 active 重新起满一轮 dwell。
  const [appStateActive, setAppStateActive] = useState(getEffectiveAppState() === 'active');
  useSharedTaskAccess(deviceId, sessionId, appStateActive);
  const sharedTaskExit = useLeaveSharedTask({
    deviceId, enabled: settingsOpen && !isSharedTaskAccessRevoked,
    onLeft: () => { setSettingsOpen(false); router.replace('/devices'); },
    onError: (message) => { setSettingsOpen(false); setError(message); },
  });
  useEffect(() => {
    const subscription = subscribeAppForegroundState((nextState) => {
      setAppStateActive(nextState === 'active');
    });
    return () => subscription.remove();
  }, []);
  useFocusEffect(useCallback(() => {
    if (!appStateActive || !deviceId || !sessionId || !remoteHistoryAvailable) return;
    let active = true;
    const isActive = () => active && messageScreenFocusedRef.current && messageAppActiveRef.current;
    const cancel = deferScheduleIndexHydration(() => {
      // An ordinary task has no automation runs to mark read or failures to show. Skip the
      // device-wide index scan when the current index already says this task is unbound.
      if (!sessionMayHaveScheduleRuns(deviceId, sessionId, sessionSourceForSchedule, sessionArchivedForSchedule)) return;
      void withTransientRemoteRetry(() => markSessionScheduleRunsRead(maker, sessionId, deviceId, isActive, {
        archived: sessionArchivedForSchedule,
        onIndex: (index) => setScheduleFailure({ source: scheduleNoticeSource, run: index.get(sessionId)?.latestFailedRun }),
      })).catch(() => undefined);
    });
    return () => { active = false; cancel(); };
  }, [appStateActive, connectionEpoch, deviceId, invoke, maker, remoteHistoryAvailable, scheduleEventSnapshot.sessionIndexVersion, scheduleNoticeSource, sessionArchivedForSchedule, sessionId, sessionSourceForSchedule]));
  useFocusEffect(useCallback(() => {
    if (!appStateActive || !remoteHistoryAvailable || !completedRunId) return;
    void maker.schedule.markRunRead(completedRunId).catch(() => undefined);
  }, [appStateActive, completedRunId, maker, remoteHistoryAvailable]));
  useFocusEffect(
    useCallback(() => {
      if (!appStateActive || !deviceId || !sessionId || !hasRenderedMessages) return undefined;
      if (readAckSyncedKey !== `${sessionId}:${connectionEpoch}`) return undefined;
      const ackKey = `${deviceId}:${sessionId}:${connectionEpoch}`;
      if (!liveAttention && lastAckKeyRef.current === ackKey) return undefined;
      const timer = setTimeout(() => {
        // 门槛代号快照:退避重试期间 liveAttention 上升沿会递增代号——旧回执不得在
        // 重试成功时清掉重试窗口内新完成 turn 的未读,每次尝试前核对,不一致即中止
        // (抛非瞬态标记终止退避);中止后不落 ack key,等新一轮门槛 + dwell 重新回执。
        const gateGenAtFire = readAckGateGenRef.current;
        void withTransientRemoteRetry(() => {
          if (readAckGateGenRef.current !== gateGenAtFire) {
            throw new Error('RECEIPT_SUPERSEDED');
          }
          return maker.clearSessionAttention(sessionId, 'explicit');
        })
          .then(() => {
            if (readAckGateGenRef.current === gateGenAtFire) lastAckKeyRef.current = ackKey;
          })
          .catch((err) => {
            if (String(err).includes('RECEIPT_SUPERSEDED')) return;
            if (!isTransientRemoteError(err)) lastAckKeyRef.current = ackKey;
          });
      }, SESSION_READ_ACK_DWELL_MS);
      return () => clearTimeout(timer);
    }, [appStateActive, connectionEpoch, deviceId, hasRenderedMessages, liveAttention, maker, readAckSyncedKey, sessionId]),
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
  const toggleCollapsedPendingRequest = useCallback((requestId: string) => {
    togglePendingInteractionCollapse(sessionId, requestId);
  }, [sessionId]);
  // 状态与回调成对下发:Panel 的 collapse prop 是整组给或整组不给,只给一半会得到
  // 「显示为收起但点不开」的死界面(#1493 review)。
  const pendingInteractionCollapse = useMemo(
    () => ({ requestIds: collapsedPendingRequestIds, onToggle: toggleCollapsedPendingRequest }),
    [collapsedPendingRequestIds, toggleCollapsedPendingRequest],
  );
  const hasActivePendingInteraction = activePendingInteraction !== null;
  // 只有手机能终结的卡才允许接管输入框。plugin_setup 这类必须回电脑端完成的
  // 请求若也顶掉 composer,用户既处理不了卡、又发不出消息,会话在手机上被彻底
  // 锁死(线上已复现);它们改为贴在输入框上方,聊天不受影响。
  // 判据是整个 pending 集合而非当前查看的卡:队列里还有权限 / 提问 / 计划卡在等
  // 回答时,切到 plugin_setup 只是换了查看对象,不能就此放开 composer 让用户绕过
  // 那张仍待处理的阻塞交互(#530 review P1)。
  const pendingInteractionBlocksComposer = pendingInteractionsBlockRemoteComposer(pending, collapsedPendingRequestIds);
  const remoteUnavailableReason = useMemo(
    () => describeRemoteError(visibleConnectionError),
    [visibleConnectionError, i18nInstance.language],
  );
  // 自动恢复类错误只影响 outbox 派发，不锁 composer；确定性错误（撤权、关闭远程
  // 控制、版本不兼容等）仍按原规则禁发。连接 issue 只对阻塞类问题锁 composer，
  // unstable / replaced 属于自动重连，保持乐观可输入。
  const activeComposerConnectionIssue = status !== 'online' && isBlockingConnectionIssue(connectionIssue)
    ? connectionIssue
    : null;
  const composerRemoteUnavailableReason = activeComposerConnectionIssue
    ? connectionIssueHint(activeComposerConnectionIssue.kind)
    : describeRemoteComposerBlockingError(connectionError);
  // 缓存种入的会话行只是首屏骨架:字段经瘦身/截断(240 字符),不能作为发送参数
  // (buildQueuedTextMessage 会把 workingDir / model / permission 复制进队列请求)。
  const cacheSeededReason = currentSession?.cacheSeeded
    ? t('session.screen.composerSyncing')
    : null;
  // 新建会话乐观管线在途:合成行(pendingLocalCreation)期间会话可能还没在被控端建成,
  // 且首条 enqueue 落定前抢发的消息 sendAtMs 会早于首条、被排到它前面
  // (newSessionCreation.ts 的 sendAtMs 顺序注释)。
  const pendingCreationReason = currentSession?.pendingLocalCreation
    ? t('session.screen.composerCreating')
    : null;
  // 会话尚未建成时，所有远端实时控制都不可用。cacheSeeded 不锁——那种会话在
  // 被控端是存在的，只是本地行还是瘦身缓存。断线门另由
  // remoteRealtimeControlsUnavailable 表达；两者在 canUseRemoteSessionControls
  // 汇合，但不影响 composer 输入和 outbox 排队。
  // 判据与命令式路径共用 isRemoteSessionMissing(见其注释):这里是渲染需要的
  // reactive 形态,send / runControlAction 用读 store 的 Now 形态。
  const sessionSettingsLocked = isRemoteSessionMissing(currentSession);
  // 这两条理由**不再**进 composer 的 readOnlyReason:共享模型会据此把整个输入框换成
  // 「只读模式」卡片,而它们表达的只是「会话参数还没就绪」——每次新建会话都必然经过,
  // 用户看到的是「刚发出消息就变只读」。改为:composer 全程正常,这期间发出的消息压进
  // 本地 outbox(转圈气泡上屏),就绪后由 pumpOutbox 按 FIFO 自动派发(sendAtMs 在
  // dispatch 时才生成,顺序天然正确)。判据见 outboxDispatchBlockedNow。
  // A task that moved to another computer continues there; this copy only reads.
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
  // 卡被回答 / 被撤后清掉它的收起记录,否则同一 requestId 万一复现会直接以收起态出现。
  // 只在 pending 列表**权威**时清:短暂离线会按设计清空这份投影(markDeviceOffline),
  // 那种空列表不代表请求已终结(#1493 review)。prune 无变化时返回原数组,不会自触发。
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
  // A failed chat is handing its composer to the editor. Running creation still
  // keeps the normal composer; stop further edits only during this handoff.
  const canUseComposer = sessionOperationLayout.canUseComposer && !sessionResourceCards.blocked && companionEntry.canCompose
    && creationTask?.status !== 'create-failed'
    && !(creationTask?.attachmentPreview && !taskOutboxRecords.some(r => r.creation));
  // Answer-component buttons run plugin tools on the computer that runs this task.
  const callAnswerPlugin = useCallback<RichPluginCaller>(async (request) => {
    try {
      return await invoke(deviceId, RICH_ANSWER_CALL_CHANNEL, [sessionId, request], { noResultCache: true }) as RichPluginCallResult;
    } catch (error) {
      // An older desktop does not know this channel yet.
      if (/CHANNEL_NOT_ALLOWED/.test(error instanceof Error ? error.message : String(error)))
        return { ok: false, message: t('message.richAnswer.callNeedsDesktopUpdate') };
      throw error;
    }
  }, [deviceId, invoke, sessionId, t]);
  const canUseRemoteSessionControls = canUseComposer
    && !sessionSettingsLocked
    && !remoteRealtimeControlsUnavailable;
  const canConfigureSessionModel = canUseRemoteSessionControls
    && !isSharedTaskPeer(deviceId);
  // 共享模型自造的那两条禁发理由是中文直出,而它会经 composer 与队列行的
  // accessibility hint 读给用户 —— 按 locale 翻译后再用,否则读屏在 en / ja / ko
  // 下念混语(#530 review)。调用方自己传进去的理由(离线 / 只读 / 同步中)已本地化,
  // 此时 key 为 null,原样使用。
  const composerDisabledReasonKey = composerDisabledReasonI18nKey(
    sessionOperationLayout.composerDisabledReasonSource,
  );
  const composerDisabledReason = companionEntry.readOnly ? t('session.presentation.overview.readOnly')
    : !companionEntry.canCompose ? t('shared.syncing') : composerDisabledReasonKey
    ? t(composerDisabledReasonKey)
    : (sessionOperationLayout.composerDisabledReason
      ?? (sessionResourceCards.blocked
        ? (sessionResourceCards.blockedReason ?? t('shared.syncing'))
            : null));
  // inline 队列操作可用性:旧队列弹层由 showQueue 整体隐藏(离线/被撤销、pending
  // interaction 等),inline 化后气泡必须留在消息流里,故改为保留渲染、按同一规则
  // 禁用操作(取消/编辑/插话/重试/恢复),禁用理由沿用 composerDisabledReason。
  // 会话参数未就绪(缓存种入 / 新建在途)时队列行仍只读:取消 / 编辑 / 插队都是打到
  // 被控端队列的 RPC,会话在那边可能还不存在。暂时断线则与 Desktop 一致继续允许
  // 尝试,失败由 runQueueAction 报错,不把连接恢复职责转嫁给用户。
  const queueAvailabilityReason = cacheSeededReason
    ?? pendingCreationReason
    ?? (sessionOperationLayout.showQueue ? null : composerDisabledReason);
  // 代输入在伙伴对话里同样贴在输入框上方:它是一条入口,填写在原生表单里完成。
  const inlineFeedbackInteraction = activePendingKind === 'issue_confirm'
    && activePendingInteraction?.request.remoteConfirmSupported === true
    && !pendingInteractionBlocksComposer;
  const companionInlineInteraction = inlineFeedbackInteraction || (companionChat && pending.length > 0 && !pendingInteractionFullHeight
    && activePendingKind !== 'input_handoff');
  const showMessageHistory = companionInlineInteraction || sessionOperationLayout.messageHistoryMode === 'visible'
    || (sessionOperationLayout.messageHistoryMode === 'collapsed' && pendingHistoryExpanded);
  // 冷开即出壳:session 元信息还没回来,但不是真正不可用(离线/被撤销,看 remoteUnavailableReason)——
  // 立即渲染真壳(标题乐观显示、消息区骨架、输入框可编辑、发送禁用),而不是阻塞式占位。
  const showSyncingShell = sessionOperationLayout.composerSlot === 'missing-session'
    && !remoteUnavailableReason;
  // 无内容且读取结果未知时显示同步占位；已知远端不可用时解释历史未缓存。
  // 成功读取的历史（含恢复的空缓存）可以确认空态，新活动后的旧结果必须等待重读。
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
  // 手机语音只保留官方托管路径,错误引导仅剩系统麦克风权限一条。
  const canStopQueue = !!stopOptionsForProjection(inputProjection)
    && !isQueueEffectivelyPaused(inputProjection)
    && !inputProjection.queueAbortPending;
  const currentTurnStreaming = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.isCurrentReplyStreaming(sessionId, sideChatBoundary),
  );
  // 任务空闲时预先问好要不要换号，点发送时不多等一次往返(provider-groups.md §6.2「任务进行中换号」)。
  useMobileSessionRebalancePrefetch({
    invoke,
    hostDeviceId: deviceId,
    sessionId,
    idle: status === 'online' && !remoteSessionRunning && !currentTurnStreaming,
  });
  const canStopCurrentRun = (remoteSessionRunning || currentTurnStreaming)
    && !inputProjection.queueAbortPending;
  const canStopComposer = canStopQueue || canStopCurrentRun;
  const sessionAgentKind: MobileSessionAgentKind = currentSession
    ? resolveSessionAgentKind(currentSession)
    : 'claude-code';
  const agentSwitchIntent = currentSession?.agentSwitchIntent ?? null;
  const composerDisplayAgentKind = agentSwitchIntent?.targetAgentKind ?? sessionAgentKind;
  // 插件引擎任务没有内置引擎身份：任何内置意图都是换引擎。
  const composerSwitchesAgent = composerDisplayAgentKind !== sessionAgentKind || (pluginEngineTask && !!agentSwitchIntent);
  const sessionAgentSwitchSupported = !!currentSession
    && supportsMobileSessionAgentSwitch(currentSession, capabilities);
  const hostSupportsRemoteModelWindowRebuild = !!deviceId && !isScopedPeer(deviceId) &&
    !currentSession?.remoteHostId && !isProviderShareAgentDeviceId(currentSession?.agentDeviceId) &&
    !(currentSession?.agentDeviceId && sessionAgentKind === 'pi') &&
    capabilities?.supportsRemoteModelWindowRebuild === true;

  const modelSelectionUsesWindowIntent = hostSupportsRemoteModelWindowRebuild && sessionAgentSwitchSupported;
  // Orca 的同引擎模型选择也只登记意图，保留当前执行单元直到下一次发送。
  const orcaModelSelectionUsesIntent = !!currentSession?.orcaRole && sessionAgentSwitchSupported;
  // 远程 Agent:模型列表在被控电脑自己的供应商之外,另列同账号其他电脑上开放了远程调用的供应商
  // (与桌面同一套,2026-10-07 产品裁决)。选另一台电脑的模型 = 下一条消息把 Agent 挪过去;
  // 同一台电脑内换模型直接切。共享任务访客不能换电脑，SSH 不支持切换;
  // 旧被控端不投影 agentDeviceId 字段、也不认换位置参数,这些情况维持原有调用与展示。
  // Orca Lead / 本机 Worker 要被控电脑声明 supportsOrcaAgentRelocation 才能换电脑(旧版会拒绝)；
  // 运行设备 Worker(Lead 在另一台电脑)要声明 supportsOrcaRemoteWorkerAgentRelocation(2026-11-12)。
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
  /** Agent 现在所在的电脑(null = 被控电脑)。 */
  const currentAgentDeviceId = sessionAgentRunsOnOtherComputer(currentSession)
    ? currentSession!.agentDeviceId!
    : null;
  // 不能换位置的 Orca 任务：Agent 已在其他电脑时，仍保留那台电脑的目录供原地选模。
  const orcaRemoteAgentDeviceId = orcaAgentLocationLocked ? currentAgentDeviceId : null;
  /** 下一条消息时 Agent 所在的电脑(挂着换位置的意图就按意图)。 */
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
    // 选择器打开时才读其他电脑;Agent 已在另一台电脑时还要按那台的目录显示模型药丸。
    // 共享任务访客读到的是自己账号的设备,与任务无关,不读。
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
  // `share:<id>` is a virtual catalog owned by the controlled computer; it is
  // not a device-link peer that the phone can open directly.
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
  // 供应商组(provider-groups.md §10):这个任务此刻归哪个组,选择器每次打开问一次被控电脑。归组的任务在组那一项里
  // 选模型 = 留在此刻运行的那台只换模型(不弹换电脑确认);挂着换电脑的意图时下一条消息就不在原处,不按组显示。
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
  // 协同 Worker 的模型选择器:与任务模型列表同一份远程供应商(其他电脑与分享)，Worker 的 Agent
  // 现在选的位置即使掉线也保留。只在 Worker 选择器打开时读。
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
  // Agent 在另一台电脑时,模型 / 来源都属于那台的目录:展示与校验按那份,读不到时按加载中处理。
  const agentCatalogFor = useCallback((agentDeviceId: string | null) => {
    if (!agentDeviceId) return composerDeviceProviders;
    const catalog = remoteAgentCatalogs.find((item) => item.deviceId === agentDeviceId);
    return {
      providers: catalog?.providers ?? EMPTY_PROVIDER_VIEWS,
      modelVisibilityOverrides: catalog?.modelVisibilityOverrides,
      loading: !catalog || catalog.status === 'loading',
      // 读不到那台电脑的目录不等于来源被断开:不报错,药丸退回不带来源的写法。
      error: null,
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
  // 任务菜单的账号余量读 Agent 现在所在那台(远程 Agent):手机直接经 device-link 读它,与读它的
  // 模型目录同一条路;分享来的供应商等读不到,只显示任务价值。任务价值与上下文仍读被控电脑。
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
  /** 菜单上的来源与登录身份:Agent 在另一台电脑时按那台的目录,不借被控电脑的同名来源。 */
  const menuAccountProvider = usageAccount.kind !== 'host'
    ? currentAgentCatalog.loading
        ? undefined
        : currentAgentCatalog.providers.find((provider) => provider.id === currentSession?.providerId,
          )
    : accountProvider;
  const runtimeOptions = useMemo(
    () => currentSession ? buildSessionRuntimeOptions(currentSession, capabilities) : null,
    [capabilities, currentSession],
  );
  // 任务菜单用量卡的模型名:能力目录 / 插件引擎目录 / 供应商目录里的展示名,找不到时由卡片自行兜底(不直接露原始 id)。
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
  // pending intent 只覆盖 composer / selector 的展示，不改 RemoteSession 的真实 DB 字段；
  // main 在下一条消息发送时提交切换，sessions:patched 回流后展示自然交回真实行。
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
  // 插件引擎任务的 capabilities 是引擎自己的；待切到的内置引擎按被控电脑上报的那份(hostCapabilities
  // 读的就是 sessionAgentKind = Claude Code)。
  const composerDisplayCapabilities = !agentSwitchIntent
    ? capabilities
    : agentSwitchIntent.targetAgentKind === sessionAgentKind
    ? (pluginEngineTask ? hostCapabilities : capabilities)
    : alternateCapabilitiesAgentKind === agentSwitchIntent.targetAgentKind
      ? alternateCapabilities
      : null;
  const composerDisplayRuntimeOptions = useMemo(
    () => composerDisplaySession
      ? buildSessionRuntimeOptions(composerDisplaySession, composerDisplayCapabilities)
      : null,
    [composerDisplayCapabilities, composerDisplaySession],
  );
  // 被控端供应商目录 → provider-aware 模型分段(与新建会话页同逻辑;0 供应商回退扁平 modelOptions)。
  // Agent 下一条消息在另一台电脑运行时,模型与来源属于那台的目录。
  const composerModelSections = useMemo(
    () => composerDisplaySession
      ? buildMobileModelSections({
          providers: composerAgentCatalog.providers,
          agentKind: composerDisplayAgentKind,
          selectedModelId: composerDisplaySession.model,
          selectedProviderId: composerDisplaySession.providerId ?? null,
          visibilityOverrides: composerAgentCatalog.modelVisibilityOverrides,
          // 已建会话:实际路由口径(运行中会话跟真实扣费路由,含停用拷贝)。
          existingSessionRoute: true,
        })
      : null,
    [composerAgentCatalog.providers, composerAgentCatalog.modelVisibilityOverrides, composerDisplayAgentKind, composerDisplaySession],
  );
  // 模型列表元信息(单价 / 折扣版 key presence)—— 仅在模型选择器打开时拉取，避免首屏及共享访客无条件发 RPC。
  const modelMetaEnabled = (modelSheetOpen && canConfigureSessionModel) || forkModelPickerOpen || pendingCreationModelPickerOpen;
  const deviceModelPricing = useDeviceModelPricing(deviceId || undefined, modelMetaEnabled);
  const deviceApiKeyStatus = useDeviceApiKeyStatus(deviceId || undefined, modelMetaEnabled);
  const forkPickerAgents = useMemo<readonly AgentKind[]>(() => ['claude-code', 'codex', 'pi'], []);
  const sessionPickerAgents = useMemo<readonly AgentKind[]>(
    () => (sessionAgentSwitchSupported ? forkPickerAgents : pluginEngineTask ? [] : [sessionAgentKind]),
    [forkPickerAgents, pluginEngineTask, sessionAgentKind, sessionAgentSwitchSupported],
  );
  // 会话「非选中模型」effort/fast 的镜像 accessors:乐观写本地镜像 + 双写穿被控端
  // (set-session-model-pref 写真实会话记忆 / apply-new-maker-draft-pref 同步草稿默认,
  // 对齐桌面 CCAgentSessionView 的 device-link 分支;旧被控端 CHANNEL_NOT_ALLOWED 静默降级)。
  // 发送前鉴权提示(对齐 new.tsx 的门禁判定,但不拦截发送:会话内消息走排队,
  // 用户在电脑端配好 key 后可直接「重试发送」,拦死反而丢掉这条恢复路径)。
  const composerAgentAuthHint = useMemo(() => {
    // Agent 在另一台电脑运行:凭证在那台,被控电脑没登录不影响发送。
    // 插件引擎自带登录(由引擎自己的配置管理)，不按内置 Harness 的登录提示。
    if (currentAgentDeviceId || pluginEngineTask || pluginEngineSwitchIntent) return null;
    const verdict = agentAuthGateVerdict({
      providers: composerDeviceProviders.providers,
      loading: composerDeviceProviders.loading,
      error: composerDeviceProviders.error,
      agentKind: sessionAgentKind,
      // 已建会话:suspended 来源计入(停用不打断运行中会话,门禁只看凭证连接态)。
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
  const sessionMirrorAccessors = useMemo(
    () => makeSessionMirrorAccessors(sessionId, (agent, providerId, model, patch) => {
      void maker.setSessionModelPref({ sessionId, agent, providerId, model, ...patch }).catch(() => undefined);
      void maker.applyNewMakerDraftPref({ agent, providerId, modelId: model, active: false, ...patch }).catch(() => undefined);
    }),
    [maker, sessionId],
  );
  useEffect(() => () => clearSessionMirror(sessionId), [sessionId]);
  // 打开选择器时先展示待生效的跨 Harness 配置；setState 更新 agentKind 前，
  // 也不能让当前运行模型覆盖这份 intent。
  const modelSheetUsesIntent = Boolean(
    agentSwitchIntent?.targetAgentKind
      && (agentSwitchIntent.targetAgentKind === modelSheetAgentKind
        || (modelSheetOpen && modelSheetAgentKind === sessionAgentKind)),
  );
  const modelSheetIntent = modelSheetUsesIntent ? agentSwitchIntent : null;
  const modelSheetCapabilities = modelSheetAgentKind === sessionAgentKind
    ? (pluginEngineTask ? hostCapabilities : capabilities)
    : alternateCapabilitiesAgentKind === modelSheetAgentKind
      ? alternateCapabilities
      : null;
  const modelSheetCapabilitiesLoading = modelSheetAgentKind === sessionAgentKind
    ? capabilitiesLoading
    : alternateCapabilitiesLoading;
  const modelSheetCapabilitiesError = modelSheetAgentKind === sessionAgentKind
    ? capabilitiesError
    : alternateCapabilitiesError;
  const modelSheetSelection = currentSession
    ? {
        model: modelSheetIntent ? modelSheetIntent.model : modelSheetAgentKind === sessionAgentKind ? currentSession.model : '',
        providerId: modelSheetIntent ? modelSheetIntent.providerId : modelSheetAgentKind === sessionAgentKind ? (currentSession.providerId ?? null)
            : null,
        effort: modelSheetIntent ? (modelSheetIntent.effort ?? '')
          : modelSheetAgentKind === sessionAgentKind ? currentSession.effort : '',
        fastMode: modelSheetIntent ? (modelSheetIntent.fastMode ?? false)
          : modelSheetAgentKind === sessionAgentKind ? currentSession.fastMode : false,
      }
    : null;
  const modelSheetRuntimeOptions = useMemo(
    () => modelSheetSelection
      ? buildSessionRuntimeOptions(modelSheetSelection, modelSheetCapabilities)
      : null,
    [modelSheetCapabilities, modelSheetSelection],
  );
  // composer 模型药丸(对齐桌面 trigger):当前来源官方 mark + 「模型 · effort」+ Fast 闪电。
  const composerActiveSourceProvider = useMemo(
    () => composerModelSections
      ? (composerModelSections.connected.find((p) => p.id === composerModelSections.activeSourceId) ?? null)
        : null,
    [composerModelSections],
  );
  // 会话持久化的显式来源可能在电脑端被断开。此时不能把 activeSourceId 的默认回退
  // 画成真实来源，否则手机会显示「默认来源 Logo」，发送却仍按已断开的 providerId 路由。
  // provider 列表加载期间不判，避免首帧短暂闪出断开态。
  const composerSelectedSourceDisconnected = useMemo(() => {
    // 已切到待生效的智能路由（pendingSwitch）时，下一条消息会改走新路由，解除旧断开来源的红标与禁发（#15216）。
    if (!composerDisplaySession || currentSession?.modelGroupBinding?.pendingSwitch) return false;
    return isSelectedSourceDisconnected({
      providers: composerAgentCatalog.providers,
      providerId: composerDisplaySession.providerId,
      modelId: composerDisplaySession.model,
      agentKind: composerDisplayAgentKind,
      loading: composerAgentCatalog.loading,
      error: composerAgentCatalog.error,
    });
  }, [
    composerAgentCatalog.error,
    composerAgentCatalog.loading,
    composerAgentCatalog.providers,
    composerDisplaySession,
    composerDisplayAgentKind,
    currentSession?.modelGroupBinding?.pendingSwitch,
  ]);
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
  // 目录还没返回时借用上次查到的可读名(按账号 + 执行电脑 + 来源隔离),不露模型 ID 尾段。
  const catalogModelName = useModelDisplayName(
    composerDisplaySession?.model && (!pluginEngineTask || !!agentSwitchIntent)
      ? {
          deviceId: nextAgentDeviceId ?? deviceId ?? null,
          providerId: composerDisplaySession.providerId ?? null,
          agentKind: composerDisplayAgentKind,
          modelId: composerDisplaySession.model,
        }
      : null,
    composerCatalogModel?.name,
    isModelCatalogPending(composerAgentCatalog),
    composerPillSourceProvider?.id,
  );
  const composerRuntimeSummary = useMemo(
    () => composerDisplaySession && composerDisplayRuntimeOptions
      ? buildComposerRuntimeSummary(composerDisplaySession, composerDisplayRuntimeOptions, catalogModelName)
      : null,
    // effort / 权限标签按 app 语言解析,切换语言时必须重算,否则停留在上一语言。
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
    if (remotePluginEngines.engines.length === 0) return pluginEngines.engines;
    const byDevice = new Map(remoteAgentCatalogs.map((catalog) => [catalog.deviceId, catalog]));
    const keptDevices = new Set(pluginEngineKeepDeviceIds);
    return [
      ...pluginEngines.engines,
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
  }, [pluginEngines.engines, remotePluginEngines.engines, remoteAgentCatalogs, pluginEngineKeepDeviceIds]);
  // 插件引擎(插件引擎任务自己的引擎，或下一条消息要切到的引擎)：药丸写引擎的模型(+ 思考深度)，
  // 图标用插件自己的；已知具体模型名时不前置引擎名，仅有「默认模型」时保留引擎名(对齐桌面)。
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
  const composerPluginEngineDisplay = (() => {
    if (!composerPluginEngine) return null;
    const { engine, modelId, effort, pending } = composerPluginEngine;
    const isDefaultModel = !modelId || modelId === PLUGIN_ENGINE_DEFAULT_MODEL;
    const model = isDefaultModel
      ? t('models.pluginEngines.defaultModel')
      : composerModelLabel(modelId, pluginEngineModelName(engine, modelId));
    const level = resolvePluginEngineEffort(engine, modelId, effort);
    const modelSummary = [model, level ? t(`models.options.effortLevels.${level}`, { defaultValue: level }) : null]
      .filter(Boolean).join(' · ');
    const engineName = engine?.name ?? t('models.pluginEngines.genericName');
    const executionDeviceName = pluginEngineTargetIsRemote
      ? deviceDisplayName(pluginEngineTargetId, remoteAgentCatalogs.find((catalog) => catalog.deviceId === pluginEngineTargetId)?.name)
      : null;
    const sourceName = executionDeviceName ? `${engineName} · ${executionDeviceName}` : engineName;
    return {
      engineName,
      sourceName,
      modelSummary,
      modelOnlySummary: model,
      isDefaultModel,
      pending,
      iconDataUrl: engine?.iconDataUrl ?? null,
    };
  })();
  const composerPreparationIntent = pluginEngineSwitchIntent ?? agentSwitchIntent;
  // 下一条消息时 Agent 所在的另一台电脑名(药丸带远程标记,读屏一并读出);目录在缺名时以 deviceId
  // 兜底,那种情况不读出来。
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
  // 选择器说明里使用被控电脑的展示名，缺名时不显示设备 ID。
  const controlledComputerName = (() => {
    const name = currentSession?.deviceLinkDeviceName?.trim();
    return name && name !== deviceId ? name : null;
  })();
  const paneLayout = useSessionPaneLayout();
  const { selected: wallpaper } = useWallpaper();
  // The controls stay in the safe area. Their backdrop spans the artwork
  // through the landscape phone's side insets.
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
  // Wide nonpersistent windows offer quick switching separately from back navigation.
  // Its width is the same preference as the side column's.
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
  // 父级镜像 overlay 的真实存续期:打开时立即 true,退场动画完成 + native 子树卸载后的
  // onClosed 才 false。它同时保证退场期 TalkBack 背景隔离,以及旋转/收窄退出宽屏时
  // 不会提前卸载 Drawer 而吞掉 pending 导航。
  // iOS 系统导航栏在 RN 内容之上,临时抽屉放进独立窗口(aboveSystemBar)盖住它,系统栏
  // 留在遮罩下原地不动,不随抽屉开合收起。
  // Duo shares the status area with its native toolbar. Its measured height
  // already includes that area; safeArea.top + 44 would count the toolbar twice.
  // With the native toolbar on the side, the content owns its top row and
  // needs breathing room even when UIKit reports no top safe-area inset.
  const sessionHeaderTop = horizontalSystemHeader ? nativeHeaderHeight
    : adaptiveWindow.barEdge !== 'none' ? Math.max(
      floatingTopRow(adaptiveWindow, navigationChrome.target).top,
      insets.top + (paneLayout.persistent ? spacing.lg : 0))
    : insets.top + (paneLayout.persistent ? spacing.lg : 0);
  const topChromeHeight = Math.max(topOverlayHeight,
    horizontalSystemHeader ? nativeHeaderHeight : sessionHeaderTop + navigationChrome.target);
  // The drawer covers that toolbar; put the drawer's own header in the same row instead of
  // below the whole status area.
  const sessionListDrawerTopInset = horizontalSystemHeader
    ? sharedStatusRowDrawerTop(nativeHeaderHeight, insets.top) : undefined;
  // 自愈返回:canGoBack 与真实栈不一致时(reload 恢复深路由 / 重复压栈残留),
  // GO_BACK 会被静默吞掉,生产表现为"点返回永远没反应"——校验兜底见 useGuardedBack。
  const goBackOneLevel = useGuardedBack();
  const { beginSendHandoff, deferSendNavigation } = useSessionSendNavigation(
    JSON.stringify([auth.accountGeneration, deviceId, sessionId]),
  );
  useLayoutEffect(() => {
    deferSendNavigationRef.current = deferSendNavigation;
    return () => {
      if (deferSendNavigationRef.current === deferSendNavigation) deferSendNavigationRef.current = null;
    };
  }, [deferSendNavigation, deferSendNavigationRef]);
  // Android may deliver Back in the same JS turn as the press, before the
  // navigator has committed usePreventRemove. The handoff ref is synchronous.
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => deferSendNavigation(goBackOneLevel));
    return () => sub.remove();
  }, [goBackOneLevel, deferSendNavigation]));
  const deferredGoBackOneLevel = useCallback(() => {
    if (!deferSendNavigation(goBackOneLevel)) goBackOneLevel();
  }, [deferSendNavigation, goBackOneLevel]);
  // 退出宽屏后 layout.drawerWidth 会变 0;退场期间继续用最后一个有效宽度,避免面板几何跳变。
  const { sessionListDrawerOpen, sessionListDrawerOverlayMounted, sessionListDrawerWidthRef, sessionListDrawerClosingRef, pendingDrawerNavigationRef, openSessionListDrawer, closeSessionListDrawer, stackGestureEnabled: drawerAllowsStackGesture, sessionListDrawerFloating, sessionListDrawerMotion, sessionListDrawerPullGesture, queueDrawerNavigation, handleSessionListDrawerClosed } = useConversationTaskDrawer({
    enabled: wideSessionNav.enabled, persistent: paneLayout.persistent, width: wideSessionNav.drawerWidth,
    onSwipeBack: windowDimensions.height > windowDimensions.width && swipeReturnsToSource
      && router.canGoBack() ? deferredGoBackOneLevel : undefined,
  });
  // An annotation canvas in an answer holds the finger; the screen's swipe-back waits meanwhile.
  const [answerGestureLock, setAnswerGestureLock] = useState(false);
  const stackGestureEnabled = drawerAllowsStackGesture && !answerGestureLock;
  const handleDrawerSelectSession = useCallback((item: RemoteSessionListItem) => {
    const targetSession = item.session as RemoteSession;
    const focusClientId = 'searchFocusClientId' in item
      ? (item as { searchFocusClientId?: string }).searchFocusClientId
      : undefined;
    if (targetSession.id === sessionId && !focusClientId && !('searchLocallyCached' in item)) {
      closeSessionListDrawer();
      return;
    }
    // 可达优先,与首页 openSession 同口径:被认领的 stale 会话优先 canonicalDeviceId,
    // 回退物理 id / store 索引。校验先于关闭动画:失败时保持抽屉打开 + Alert 反馈
    // (文案与首页同键)——先关再弹会让 200ms 后的读屏焦点归还从错误弹窗手里抢焦点,
    // 且抽屉留在原地,用户可直接改选别的任务。
    const destination = taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id));
    if (!destination) {
      Alert.alert(t('devices.list.error.sessionDeviceNotFound'));
      return;
    }
    // 不派发 NativeStack REPLACE:它会创建新 route key 并走 Android 原生 Screen 替换，
    // 上次仅延后到抽屉卸载后仍未消除 crash / 白屏。当前 SessionScreen 已完整支持
    // sessionId 原地换代，replaceParams 保持栈与 native Screen 不动，并整包替换 params
    // 以清掉旧任务的 draft / goal / focus 等一次性参数。
    const switchSession = () => queueDrawerNavigation(() => {
      // 必须早于 replaceParams：同一同步段先清 A 的附件与在途上传，再让页面看到 B。
      // 否则上传完成回调会经 optionsRef 的最新闭包把 A 的产物追加进 B 的 composer。
      discardAllPendingUploadsForScopeChange();
      discardSessionComposerAttachmentStateRef.current();
      switchDrawerSessionInPlace(navigation, destination);
    });
    if (!deferSendNavigation(switchSession)) switchSession();
  }, [closeSessionListDrawer, deferSendNavigation, navigation, queueDrawerNavigation, sessionId, t]);
  // 前进导航防连点:快速双击「新建」会把 /sessions/new 压栈两层(返回要退两次),
  // 与首页各入口同一把 guardedPush 锁。
  const guardedPush = useGuardedPush();
  // 电脑侧边栏里手机能打开的入口:插件实时屏幕(如模拟器)，绑定本任务且在运行的。
  const liveScreensFocused = useIsFocused();
  const taskLiveScreens = useTaskLiveScreens(
    deviceId,
    sessionId,
    liveScreensFocused && !!currentSession && currentSession.orcaRole !== 'worker'
      && currentSession.source !== 'side-chat',
  );
  const openTaskLiveScreen = (screen: (typeof taskLiveScreens)[number]) => {
    if (!deviceId) return;
    guardedPush({
      pathname: '/devices/desktop/[deviceId]',
      params: { deviceId, deviceName, liveScreen: liveScreenParam(screen) },
    });
  };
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
  // 诊断任务建在出错任务所在的电脑上，链接不带 device；共享任务的访客读不到原任务，不提供。
  const canDiagnoseError = !!deviceId && !!sessionId && !isSharedTaskPeer(deviceId);
  const handleDiagnoseError = useCallback((source: ErrorDiagnosisSource) => {
    if (!deviceId || !sessionId) return;
    guardedPush({
      pathname: '/sessions/new',
      params: {
        deviceId,
        deviceName,
        deviceExplicit: '1',
        draft: buildErrorDiagnosisPrompt(t, buildMobileSessionDeepLink(sessionId), source),
      },
    });
  }, [deviceId, deviceName, guardedPush, sessionId, t]);
  const handleComposerInputPressIn = useCallback(() => {
    if (voiceRecordingActiveRef.current || voiceState === 'listening') {
      // Tapping the input to stop dictation means the user wants to type.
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
  // Bottom padding the message list needs to clear the composer = the composer's own height only.
  // The keyboard lift is already applied once by ComposerKeyboardAvoidingView,
  // so ALSO adding keyboardBottomInset here double-counted the keyboard and shoved the conversation
  // up (badly visible once the list bottom-anchors its content). Keyboard-closed is unchanged —
  // keyboardBottomInset is 0 then, so this matches the previous value.
  const bottomOverlayHeight = useMemo(
    () => Math.ceil(bottomOverlayContentHeight),
    [bottomOverlayContentHeight],
  );
  // Android 输入区与顶栏一样半透明:整块挂到根浮层盖在常驻消息层上。伙伴对话保持实底。
  const androidFrostedComposer = Platform.OS === 'android' && !companionChat;
  // 浮层不在键盘避让容器里,按容器缩高后的实际高度摆放,输入框才会被键盘照旧顶上去。
  const [keyboardAreaHeight, setKeyboardAreaHeight] = useState<number | null>(null);
  const handleKeyboardAreaLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setKeyboardAreaHeight((current) => (current === next ? current : next));
  }, []);

  const applyComposerDocument = useCallback((
    value: ComposerDocument,
    options?: { persist?: boolean },
  ) => {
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
    if (options?.persist !== false) {
      saveComposerDocumentDraft(sessionId, value);
      // Keep the legacy string mirror during the one-way migration window so
      // older builds do not turn a rich draft into an empty composer.
      saveComposerDraft(sessionId, projected);
    }
  }, [composerDraftSource, sessionId]);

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
    // 排队编辑模式下 composer 内容是临时编辑文本,一律不写草稿库(对所有调用方
    // 生效:键入 / 语音 / 面板插入 / send 的乐观清空与失败恢复)。草稿库全程保留
    // 进入编辑前的原草稿,中途导航离开 / 杀进程后恢复的是用户自己的未发送草稿
    // (PR#709 review P1);退出编辑时 cancelQueueEdit 先清 ref 再回填 stash,
    // 那一拍恢复正常持久化,草稿库与内存重新对齐。
    applyComposerDraft(value, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
  }, [applyComposerDraft]);

  const isCompanionSubpage = companionEntry.readOnly
    || Boolean(companionEntry.threadRootSessionId || companionEntry.threadRootClientId);
  const incomingShareDestinations = useMemo(() => {
    const task = incomingShareDestination(deviceId, sessionId);
    // A topic can receive a task-specific share, but not the companion's main-chat share.
    if (isCompanionSubpage) return [task];
    const resource = incomingShareDestination(deviceId, sessionId, {
      collectionId: readRouteParam(params.resourceCollectionId) ?? '',
      kind: readRouteParam(params.resourceKind) ?? '',
      id: readRouteParam(params.resourceId) ?? '',
    });
    return resource === task ? [task] : [task, resource];
  }, [deviceId, sessionId, isCompanionSubpage, params.resourceCollectionId, params.resourceKind, params.resourceId]);

  useIncomingShareComposer({
    destination: incomingShareDestinations,
    canonicalRedirect: canonicalShareRedirect,
    ready: composerDraftHydrated && canUseComposer && companionEntry.ready
      && !queueEditing && !messageEditing && !queueEditingRef.current && !messageEditingRef.current,
    appendText: (text) =>
      setComposerDraft((current) => [current, text].filter(Boolean).join('\n\n')),
    attachmentCount: attachments.length,
    enqueueUploads, getPendingUploadCount, onError: setAttachmentError,
  });

  // 开始打字（含粘贴）或开始语音输入时请被控端提前启动 Agent，把冷启动藏进输入时间。同一任务 30 秒最多提醒一次；
  // 任务在跑、在排队编辑或旧被控端不支持时什么都不做。
  const lastAgentPrewarmRef = useRef<{ at: number; settings: string } | null>(null);
  const pendingSideChatTypingRef = useRef<string | null>(null);
  const prewarmAgentOnTyping = useCallback(() => {
    if (queueEditingRef.current) return;
    const session = remoteSessionStore.getSessions().find((item) => item.id === sessionId) ?? currentSession;
    if (session?.source === 'side-chat' && session.pendingLocalCreation) {
      pendingSideChatTypingRef.current = sessionId;
      return;
    }
    if (!session?.workingDir || remoteSessionStore.isSessionRunning(sessionId)) return;
    // 插件引擎任务(或待切到插件引擎)不预热：插件引擎由下一条消息启动(与 Desktop 一致)。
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
  }, [currentSession, maker, sessionId]);
  const applyTypedComposerChange = useCallback((value: ComposerDocument) => {
    applyRichComposerChange(value);
    prewarmAgentOnTyping();
  }, [applyRichComposerChange, prewarmAgentOnTyping]);
  const setTypedComposerDraft = useCallback((next: SetStateAction<string>) => {
    setComposerDraft(next);
    prewarmAgentOnTyping();
  }, [prewarmAgentOnTyping, setComposerDraft]);

  const writeVoiceDraft = useComposerVoiceDraftWriter(sessionId, (update: ComposerVoiceDraftUpdate) => {
    applyRichComposerChange(reconcileComposerVoiceDraft(composerDocumentRef.current, update));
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

  // 切会话时清掉上一个会话的排队交互态。
  //
  // 必须跳过首次挂载(实测 P1):React 的提交顺序是「先所有 layout effect,再所有 effect」,
  // 而 settling 的 vanish 检测是 layout effect —— 首帧它已经先记下「进入会话时队列长什么
  // 样」,这里紧接着把落定基线擦成空,首条消息被 drain 时就拿 [] 比 [],判不出
  // 「落定中」,排队气泡凭空消失只剩「正在同步」骨架(新建会话 100% 命中:进入会话页时首条
  // 消息就在队列里;打开已有会话时队列本就是空的,所以看不出来)。
  // 真正切会话才需要清:那时旧会话的队列快照对新会话没有意义。
  const resetForSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (resetForSessionIdRef.current === sessionId) return;
    resetForSessionIdRef.current = sessionId;
    setSessionSearchPendingOpen(false);
    setSettingsOpen(false);
    setQueueSelectedClientId(null);
    // ref 与 state 同步清:解锁已由下方 cleanup effect(旧 sessionId 闭包)在本
    // effect body 之前完成,这里再清 ref 是幂等的,保证两者时刻一致。
    queueEditingRef.current = null;
    setQueueEditing(null);
    // 消息编辑文本从未写入草稿库(persist:false),原草稿天然保留;stash 不跨任务恢复。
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

  // 切会话 / 卸载时收尾上一个会话的排队编辑态:cleanup 闭包持旧 sessionId,
  // best-effort 解锁 + 回收编辑期新增附件(失败无碍,条目被消费/删除时桌面端会
  // 自行清锁)。草稿是 per-session 的,stash 不跨会话恢复;编辑文本从未写入草稿
  // 库(见 setComposerDraft 的编辑态 persist:false),原草稿天然保留。回收函数
  // 声明在组件后段,经 ref 引用避免 TDZ。
  useEffect(() => () => {
    const editing = queueEditingRef.current;
    if (editing) {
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
      // 保存(update-content)在途时,解锁与附件回收都不抢跑:解锁超车会让桌面端
      // 用旧内容抢先派发该行;立即回收则可能删掉桌面端正在物化的 OSS 对象,保存
      // 成功却拿到残缺附件(review P2 两条)。统一排到保存落定之后——保存成功时
      // 这些附件已属于队列条目(id 相同,回收自动跳过)且 OSS 对象已被物化消费,
      // 回收是 no-op;失败时才真正清理。附件快照在此刻捕获:落定回调执行时
      // attachmentsRef 可能已属于新会话。
      const inFlightSave = queueEditSaveInFlightRef.current;
      const scopeExitSnapshot = queueEditScopeExitAttachmentsRef.current;
      if (scopeExitSnapshot?.clientId === editing.clientId) {
        queueEditScopeExitAttachmentsRef.current = null;
      }
      const attachmentsSnapshot = scopeExitSnapshot?.clientId === editing.clientId
        ? scopeExitSnapshot.attachments
        : [...attachmentsRef.current];
      // ref 会在 B 的 effect 中更新成 B session 的实现；延迟回调必须捕获 A 的
      // 资源回收函数值，否则保存落定后会拿 B 的 pendingQueue 判断 A 的附件归属。
      // 这里只回收 A 的附件快照：A 的 pending uploads 已由 replaceParams 前的
      // scope-change 封口清掉，迟到 finalize 绝不能再碰组件级 controller 或 B state。
      const discardQueueEditTransientAttachmentResources =
        discardQueueEditTransientAttachmentResourcesRef.current;
      const finalize = () => {
        discardQueueEditTransientAttachmentResources?.(editing, attachmentsSnapshot);
      };
      if (lockOwner) void releaseQueueEditLockAfter(lockOwner, inFlightSave).catch(() => undefined);
      if (inFlightSave) void inFlightSave.then(finalize, finalize);
      else finalize();
      // 托盘不是 per-session 状态：编辑中切会话时既不能让队列条目的 files 跟进
      // 新任务，也不能把 A 的 stash 恢复到 B。A 的两批附件由统一换代入口回收，
      // 这里仅保持共享托盘为空。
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
    setComposerDraftHydrated(false);
    let cancelled = false;
    const immediateScope = readImmediateComposerDraftScope(sessionId, routeDraft);
    const immediateQuotes = immediateScope.quotes;
    const immediateDocument = immediateScope.document;
    const immediateOrdered = immediateScope.ordered;
    applyComposerDocument(immediateDocument, { persist: false });
    const immediateDocumentSnapshot = immediateDocument;
    // Synchronously consumed quote-store items are already in the first paint.
    // Clear them before the async hydration window so a concurrent user edit
    // cannot append the same quote a second time when Promise.all settles.
    if (immediateQuotes.length > 0) clearQuotes(sessionId);
    // Memory is the source of truth once quotes were synchronously consumed.
    // Skipping storage hydration makes it explicit that hydratedQuotes below
    // can only contain cold-start quotes or quotes arriving after this point.
    const quoteHydration = immediateQuotes.length > 0
      ? Promise.resolve()
      : hydrateQuotes(sessionId);

    void reconcileMobileOutboxDrafts(sessionId).then(() => Promise.all([
      quoteHydration,
      readComposerDocumentDraft(sessionId),
      readComposerDraft(sessionId),
    ])).then(([, storedDocument, storedDraft]) => {
      if (cancelled || appliedRouteDraftRef.current !== key) return;
      const hydratedQuotes = [...getQuotes(sessionId)];
      const fallbackText = storedDraft ?? routeDraft ?? '';
      const ordered = resolveOrderedQuoteDraft(sessionId, fallbackText, hydratedQuotes);
      let nextDocument: ComposerDocument;
      let hydratedQuotesIncluded = false;
      if (storedDocument) {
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
      // User typing during AsyncStorage hydration wins. Newly arrived quote
      // inbox items are still appended to that live document before clearing.
      if (!composerDocumentsEqual(composerDocumentRef.current, immediateDocumentSnapshot)) {
        nextDocument = composerDocumentRef.current;
        for (const quote of hydratedQuotes) {
          nextDocument = appendComposerNode(nextDocument, { type: 'quote', quote });
        }
      }
      clearQuotes(sessionId);
      applyComposerDocument(nextDocument);
      setComposerDraftHydrated(true);
    }).catch((error) => {
      if (cancelled || appliedRouteDraftRef.current !== key) return;
      const message = error instanceof Error ? error.message : String(error);
      // A failed draft handoff must keep send() gated: the composer may still
      // show a message the outbox already owns. Storage failures are different
      // — they are not a pending handoff, and leaving hydrated false blocks
      // every conversation.
      const pendingHandoff = message.includes('COMPOSER_DRAFT_INVALID')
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
      void flushComposerDraftWrites(sessionId);
    };
  }, [activeComposerDraftScopeKey, applyComposerDocument, routeDraft, sessionId]);

  useEffect(() => {
    if (!composerDraftHydrated || quotes.length === 0) return;
    let next = composerDocumentRef.current;
    for (const quote of quotes) next = appendComposerNode(next, { type: 'quote', quote });
    clearQuotes(sessionId);
    applyComposerDocument(next, queueEditingRef.current || messageEditingRef.current ? { persist: false } : undefined);
  }, [applyComposerDocument, composerDraftHydrated, quotes, sessionId]);

  useEffect(() => {
    if (!currentAgentKind || !deviceId) {
      capabilitiesLoadSeqRef.current += 1;
      setCapabilities(null);
      setCapabilitiesLoading(false);
      setCapabilitiesError(null);
      return;
    }
    const seq = ++capabilitiesLoadSeqRef.current;
    let cancelled = false;
    // 能力表按 (设备, agent) 基本不变:缓存命中先画(选择器立即可用、不闪「正在读取
    // 远程运行能力」),后台静默刷新覆盖;miss 才走 loading 态。
    const capabilitiesCacheKey = buildAgentCapabilitiesCacheKey(deviceId, currentAgentKind);
    const generation = getAgentCapabilitiesGeneration(deviceId);
    const unsubscribe = subscribeAgentCapabilities(deviceId, currentAgentKind, (next) => {
      if (cancelled) return;
      setCapabilities(next);
      setCapabilitiesLoading(false);
      setCapabilitiesError(null);
    });
    const cachedCapabilities = getCachedAgentCapabilities(capabilitiesCacheKey);
    if (cachedCapabilities) {
      setCapabilities(cachedCapabilities);
      setCapabilitiesLoading(false);
    } else {
      setCapabilities(null);
      setCapabilitiesLoading(true);
    }
    setCapabilitiesError(null);
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      return maker.getCapabilities(currentAgentKind);
    })
      .then((result) => {
        if (capabilitiesLoadSeqRef.current !== seq) return;
        const normalized = normalizeMobileAgentCapabilities(result);
        if (normalized) {
          // state 只经当前代际 commit 的订阅通知更新；revision 前旧请求晚到不会覆盖新快照。
          commitAgentCapabilities(deviceId, currentAgentKind, generation, normalized, result);
        } else {
          if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) return;
          if (!cachedCapabilities) setCapabilities(null);
          setCapabilitiesError(t('session.common.capabilitiesUnsupported'));
        }
      })
      .catch((err) => {
        if (capabilitiesLoadSeqRef.current !== seq) return;
        if (!isAgentCapabilitiesGenerationCurrent(deviceId, generation)) return;
        // 缓存已画时保留旧能力表,只报错——静默刷新失败不该把可用面板打回空白。
        if (!cachedCapabilities) setCapabilities(null);
        setCapabilitiesError(formatRemoteError(err));
      })
      .finally(() => {
        if (
          capabilitiesLoadSeqRef.current === seq
          && isAgentCapabilitiesGenerationCurrent(deviceId, generation)
        ) setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [currentAgentKind, deviceId, maker, openLink]);

  useEffect(() => {
    if (
      !deviceId
      || !currentSession
      || !capabilities
      || agentSwitchIntent === null
      || supportsMobileSessionAgentSwitch(currentSession, capabilities)
    ) return;
    // 被控端降级到旧版本，或该行后来变成 SSH / Orca 时，不保留本机缓存里的
    // 旧 pending 展示；这些场景没有合法的权威查询 / 应用入口。
    remoteSessionStore.applySessionPatch(deviceId, sessionId, { agentSwitchIntent: null });
  }, [agentSwitchIntent, capabilities, currentSession, deviceId, sessionId]);

  useEffect(() => {
    if (!deviceId || !sessionAgentSwitchSupported) {
      alternateCapabilitiesLoadSeqRef.current += 1;
      setAlternateCapabilities(null);
      setAlternateCapabilitiesAgentKind(null);
      setAlternateCapabilitiesLoading(false);
      setAlternateCapabilitiesError(null);
      return;
    }
    // 三 Agent 不能再用“当前 / 另一侧”的二元缓存。面板打开时跟随正在浏览的
    // agent；面板关闭但已有 pending intent 时继续保有目标 agent 的能力快照。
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
    // 跨 Agent 面板打开前就静默预取另一侧能力；缓存命中时当帧可浏览，miss 才显示
    // loading。与当前 Agent 共用同一代际缓存，登出 / device revision 后不会复活旧快照。
    const cacheKey = buildAgentCapabilitiesCacheKey(modelCapabilitiesDeviceId, targetAgentKind);
    const generation = getAgentCapabilitiesGeneration(modelCapabilitiesDeviceId);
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
    } else {
      setAlternateCapabilities(null);
      setAlternateCapabilitiesLoading(true);
    }
    setAlternateCapabilitiesError(null);
    void withTransientRemoteRetry(async () => {
      await openLink(modelCapabilitiesDeviceId);
      return loadComposerAgentCapabilities(targetAgentKind);
    })
      .then((result) => {
        if (alternateCapabilitiesLoadSeqRef.current !== seq) return;
        const normalized = normalizeMobileAgentCapabilities(result);
        if (normalized) {
          commitAgentCapabilities(modelCapabilitiesDeviceId, targetAgentKind, generation, normalized, result);
        } else {
          if (!isAgentCapabilitiesGenerationCurrent(modelCapabilitiesDeviceId, generation)) return;
          if (!cached) setAlternateCapabilities(null);
          setAlternateCapabilitiesError(t('session.common.capabilitiesUnsupported'));
        }
      })
      .catch((err) => {
        if (alternateCapabilitiesLoadSeqRef.current !== seq) return;
        if (!isAgentCapabilitiesGenerationCurrent(modelCapabilitiesDeviceId, generation)) return;
        if (!cached) setAlternateCapabilities(null);
        setAlternateCapabilitiesError(formatRemoteError(err));
      })
      .finally(() => {
        if (
          alternateCapabilitiesLoadSeqRef.current === seq
          && isAgentCapabilitiesGenerationCurrent(modelCapabilitiesDeviceId, generation)
        ) setAlternateCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [
    agentSwitchIntent?.targetAgentKind,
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
    let cancelled = false;
    // intent 活在 desktop main 内存，不属于 SQLite session 行。进入页面、重连以及
    // getSession 全量对账完成后都回读一次，修复断线期间其它控制端的改选 / 取消。
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      return maker.getSessionAgentSwitchIntent(sessionId);
    })
      .then((result) => {
        if (cancelled || agentSwitchIntentLoadSeqRef.current !== seq) return;
        remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionAgentSwitchIntentPatch(result));
      })
      .catch((err) => {
        // intent 是增强态；短暂离线保留现有镜像，下一连接 epoch / sync 尾自动补读。
        // 落一条 debug:区分不了「瞬时离线可自愈」与「sessionId 非法 / 协议不匹配」等永久性
        // 错误,后者会让镜像长期过期到下次重连才补读——留痕便于排查 device-link 兼容回归。
        console.debug('[agent-switch] getSessionAgentSwitchIntent 读回失败,保留现有镜像', err);
        mobileDebugLog('debug', 'recovery', 'agent switch intent read failed; retaining snapshot', err);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionEpoch, creationBlocksReads, deviceId, lastSyncedAt, maker, openLink, sessionAgentSwitchSupported, sessionId]);

  const syncSession = useCallback(async (syncRun: RemoteSyncRun) => {
    const snapshotStartedAt = Date.now();
    const options = { replaceMessages: syncRun.replaceMessages };
    if (!deviceId || !sessionId || syncRun.isStale()) return;
    if (!remoteHistoryAvailable) { setLoading(false); return; }
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionId);
    const messageAuthorityCurrent = () =>
      remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority);
    if (!messageAuthorityCurrent()) return;
    // 新建会话乐观管线在途(running / create-failed):被控端可能还没有这个会话,
    // getSession 会 NOT_FOUND 报错横幅。统一在这里挡掉全部 load 触发点;管线完成
    // (task 移除)后由下方 effect 触发一轮真正的同步。
    if (shouldBlockSessionSync(sessionId, deviceId)) {
      if (!syncRun.isStale()) setLoading(false);
      return;
    }
    // 已读回执门槛的 epoch 必须在 sync **开始**时捕获:重连时 connectionEpoch 先行推进,
    // 旧连接代的 in-flight load 若在尾部读 ref 的最新值,会把旧窗口数据标成新代已同步,
    // 抢在排队的 resync 之前放行回执。开始时捕获则旧 load 落的是旧代 key,门槛不放行。
    const readAckEpochAtStart = readAckEpochRef.current;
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
    // 门槛代号同理在开始时捕获:切会话 / attention 上升沿会递增代号,启动更早的
    // in-flight load 在尾部发现代号已变,放弃落 key(它的数据不含触发点之后的内容)。
    const readAckGateGenAtStart = readAckGateGenRef.current;
    const fetchSessionMetadata = () => runConnectionScopedSessionMetadataRead(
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
        // A roster link only selects the initial page. Preserve the resolver's
        // task/host checks before publishing authoritative entry metadata.
        if (readRouteParam(params.resourceKind)) {
          const origin = remoteSessionStore.getSessionDeviceId(sessionId);
          if (!sessionMeta || sessionMeta.id !== sessionId
            || (readRouteParam(params.resourceKind) === 'bot' && sessionMeta.source !== 'bot')
            || (origin && origin !== deviceId)) throw new Error(t('devices.resources.noConversation'));
        }
        confirmRestoredSession(deviceId, sessionId);
        remoteSessionStore.upsertDeviceSession(deviceId, deviceName, sessionMeta);
        setSessionMetadataSyncedKey(`${sessionId}:${readAckEpochAtStart}`);
      },
    );
    // 重开判定:store 已有该会话消息 + currentSession(返回再点进,内存没清)→ 走"廉价校验、按
    // updatedAt/_count/消息窗口同步标记决定是否重拉消息";首开(store 无消息)保持 A1 全量并行不回退;
    // replaceMessages(rewind 提交)强制整窗替换。imperative 读 store,避免给 syncSession 加 deps。
    const storedMessagesAtStart = remoteSessionStore.getMessages(sessionId);
    const storedSessionAtStart = remoteSessionStore.getSessions().find((item) => item.id === sessionId) ?? null;
    const isReopen = !options.replaceMessages
      && (historyView.view.getSnapshot().ready || storedMessagesAtStart.length > 0)
      && storedSessionAtStart !== null;
    const prepareLinkAndSubscription = async () => {
      await retryRemoteSyncRead(syncRun, () => openLink(deviceId));
      if (subscriptionRetryIsStale()) return;
      let subscriptionAttemptVersion = syncReopenCoordinator.captureVersion();
      // 订阅重试独立于快照；缓存返回只在下方有限等待 ACK，冷启动不等待。
      // 瞬时 route / ACK 失败时先重开 peer link，不等未来 rehydrate。
      const sessionsReady = sessionsSubscriptionCoordinatorRef.current!.start({
        identity: subscriptionIdentityAtStart,
        isStale: subscriptionRetryIsStale,
        reopenLink: () => syncReopenCoordinator.reopenAfter(subscriptionAttemptVersion),
        subscribe: () => {
          subscriptionAttemptVersion = syncReopenCoordinator.captureVersion();
          return subscribe(`session:${sessionId}`, deviceId, ['sessions']);
        },
      });
      // The focused owner starts the heavy topic independently. Wait only when
      // cached content is already readable; timeout/failure still permits a snapshot.
      // An ACK after the read starts retains the existing recovery follow-up.
      const needsAck = (getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null) === null;
      await waitForCachedSubscription(syncRun, isReopen && needsAck, sessionsReady,
        () => (getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null) !== null);
    };
    const retryRead = <T,>(read: () => Promise<T>): Promise<T> => {
      let failedAtVersion: number | null = null;
      return retryRemoteSyncRead(syncRun, async () => {
        // 首轮复用上面统一完成的 link-open。只有本项真的因瞬态错误重试时才
        // 按失败请求开始时的恢复版本重开：同一旧代的错峰失败会合并；重开后
        // 发出的请求若再次断链，则以新版本触发下一次真正 reopen。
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
      // Capture immediately before every request. Because this helper is invoked inside
      // withTransientRemoteRetry, each retry receives a fresh fence as well.
      const activityEpochAtFetchStart = remoteSessionStore.captureActiveSessionSnapshotEpoch();
      const activeSessions = await maker.listActiveSessions().catch((error) => {
        // A lost response cannot repair a missed completion. Let the shared
        // retry reopen the link, while keeping old hosts without this RPC usable.
        if (isTransientRemoteError(error)) throw error;
        return [];
      });
      return { activeSessions, activityEpochAtFetchStart };
    };
    const fetchProjection = async () => {
      // Capture immediately before every request. Because this helper is invoked inside
      // withTransientRemoteRetry, each retry receives a fresh projection authority fence.
      const authorityEpochAtStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      const projection = await runSessionProjectionSnapshotSingleFlight(
        snapshotScope,
        authorityEpochAtStart,
        () => maker.input.getProjection(sessionId),
      );
      return { projection, authorityEpochAtStart };
    };
    const fetchPendingInteractions = () => runSessionPendingInteractionsSnapshotSingleFlight(
      snapshotScope,
      remoteSessionStore.getPendingInteractions(sessionId),
      () => maker.getPendingInteractions(sessionId),
    );
    if (syncRun.isStale()) return;
    const operationErrorAtSyncStart = operationErrorRef.current;
    setLoading(true);
    try {
      await prepareLinkAndSubscription();
      reportSyncPhase('link-ready');
      if (syncRun.isStale() || !messageAuthorityCurrent()) return;
      // Capture at the first snapshot read, after link-open. An ACK received while
      // opening the link is already covered; it must not force another full batch.
      const ackAtReadStart = getSubscriptionIdentity?.(deviceId, ['sessions', `session:${sessionId}`]) ?? null;
      snapshotScope.subscriptionIdentity = ackAtReadStart;
      const contentKeyAtStart = ackAtReadStart === null ? null
        : JSON.stringify([deviceId, sessionId, readAckEpochAtStart, ackAtReadStart]);
      const isCurrent = () => !syncRun.isStale() && messageAuthorityCurrent();
      const pushRefresh = notificationResponse !== null
        && syncedNotificationResponseRef.current !== notificationResponse;
      let usedHistoryView = false;
      const messageRead = syncSessionMessageWindow({
        historyConfirmation: {
          key: subscriptionIdentityAtStart,
          detailGeneration: messageAuthority.generation,
          generation: readAckGateGenAtStart,
          generationRef: readAckGateGenRef,
          source: () => usedHistoryView ? 'outline' : 'raw',
          commit: setMessageHistoryRead,
        },
        readMetadata: () => retryRead(fetchSessionMetadata),
        isReopen,
        storedSession: storedSessionAtStart,
        eager: !isReopen || pushRefresh || ackAtReadStart !== null || historyView.view.getSnapshot().ready,
        isWindowSynced: (sessionMeta) => remoteSessionStore.isSessionMessageWindowSynced(sessionId, sessionMeta),
        readLatest: async () => {
          if (options.replaceMessages && historyView.view.getSnapshot().ready) historyView.view.reset();
          await historyView.view.refresh(false, ackAtReadStart !== null);
          const viewState = historyView.view.getSnapshot();
          if (!viewState.error && viewState.ready) {
            usedHistoryView = true;
            return { messages: [], limit: 20, reducedByPayloadTooLarge: false };
          }
          if (!isHistoryViewUnavailable(viewState.error)) throw viewState.error;
          const latest = await retryRead(() => listMessagesWithPayloadRetry(
          (limit) => runSessionMessagesSnapshotSingleFlight(
            snapshotScope,
            limit,
            { kind: 'detail', generation: messageAuthority.generation },
            () => maker.listMessages(sessionId, { limit }),
          ),
          isReopen ? REOPEN_MESSAGE_WINDOW_LIMITS : undefined,
        ));
          // 整窗替换不保留旧段，无需补读。
          if (options.replaceMessages) return latest;
          return bridgeLatestMessagePage(latest, {
            needsBridge: (rows, more) =>
              remoteSessionStore.latestMessageWindowNeedsBridge(sessionId, rows, more),
            // 与最新页同一套瞬态重试；仍失败时整轮同步失败，不提交接不上的窗口。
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
          const historyPage: RemoteMessage[] = Array.isArray(history.messages) ? history.messages : [];
          const moreBeyondWindow = shouldKeepOlderMessagesAffordance(history);
          if (options.replaceMessages) {
            remoteSessionStore.setMessages(sessionId, historyPage, { authority: messageAuthority });
          } else {
            remoteSessionStore.setLatestMessageWindow(sessionId, historyPage, {
              authority: messageAuthority,
              moreBeyondWindow,
            });
          }
          // Even failed metadata must not hide pagination for a successful page.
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
      });
      const commitRead = <T,>(phase: string, read: () => Promise<T>, commit: (value: T) => void) => {
        const startedAt = Date.now();
        return runConnectionScopedSessionMetadataRead(() => retryRead(read), isCurrent, (value) => {
          const commitAt = Date.now();
          commit(value);
          reportSyncPhase(phase, { readMs: Math.max(0, commitAt - startedAt), commitMs: Math.max(0, Date.now() - commitAt), outcome: 'applied' });
        }).catch((error) => {
          reportSyncPhase(phase, { readMs: Math.max(0, Date.now() - startedAt), outcome: 'failed' });
          throw error;
        });
      };
      // Only the control/read-receipt barrier waits for all resources. Each response
      // is applied independently, and a changed metadata response starts history
      // immediately rather than waiting for pending/projection/active.
      await waitForIndependentSnapshotReads([
        messageRead.then(() => reportSyncPhase('history-settled')).catch((error) => {
          reportSyncPhase('history', { outcome: 'failed' });
          throw error;
        }),
        commitRead('pending', fetchPendingInteractions, (pendingInteractions) => {
          remoteSessionStore.setPendingInteractions(sessionId, Array.isArray(pendingInteractions) ? pendingInteractions : [], { deviceId });
        }),
        commitRead('projection', fetchProjection, (projectionResult) => {
          remoteSessionStore.setInputProjectionIfCurrent(
            sessionId, projectionResult.projection, projectionResult.authorityEpochAtStart,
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
      // 当前设备的权威 session + projection 同步已完整落定，才解除独立 transport hold。
      // 不在 connectionEpoch 刚推进时提前清，避免同一 commit 的 outbox effect 抢在 resync 前派发。
      setOutboxTransportHold((current) => current?.deviceId === deviceId ? null : current);
      setLastSyncedAt(Date.now());
      setContentSyncedKey(contentKeyAtStart);
      if (contentKeyAtStart !== null && contentRecoveryKeyRef.current === contentKeyAtStart) {
        syncRun.satisfy('subscription-acked');
        reportSyncPhase('complete');
      }
      // 已读回执门槛:本会话在当前连接代完成过整窗同步。sessionId / epoch / 门槛代号
      // 都取 sync 开始时的快照——原地切 session、重连、attention 上升沿之后,启动更早
      // 的 in-flight sync 一律放弃落 key,只有触发点之后启动的 sync 才能重新写开门槛。
      if (readAckGateGenRef.current === readAckGateGenAtStart) {
        setReadAckSyncedKey(`${sessionId}:${readAckEpochAtStart}`);
      }
    } catch (err) {
      if (leavingMissingSession.current) return;
      if (!syncRun.isStale() && messageAuthorityCurrent()) {
        const formatted = formatRemoteError(err);
        setSyncError(formatted);
        // 两类失败都写入 hold 且不能清门：瞬态错误继续自动重试，确定性错误保留
        // 手动同步入口；共享 UI error 被其它操作清掉时也不会变成不可见的永久自锁。
        latchOutboxTransportHold(formatted);
        // Useful siblings have settled; preserve full-sync failure for callers.
        throw err;
      }
    } finally {
      if (!syncRun.isStale() && messageAuthorityCurrent()) setLoading(false);
    }
  }, [deviceId, deviceName, getSubscriptionIdentity, latchOutboxTransportHold, maker, notificationResponse, openLink, params.resourceKind, reopenLink, returnFromMissingSession, leavingMissingSession, remoteHistoryAvailable, sessionId, setError, subscribe, t]);
  // 任一连接恢复身份变化都会让旧读取失去提交资格。否则断线前启动的同步可能在
  // 新 hold 锁存后迟到，并从成功尾误清恢复屏障。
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
  // A growing turn may exceed the projection budget during an automatic refresh.
  // Refill the raw mirror through the same coordinator used by initial/recovery reads.
  useEffect(() => {
    if (!historyView.view.isActive() || !/UNSUPPORTED_CAPABILITY/.test(String(historyView.snapshot.error))) return;
    void requestSync({ reason: 'manual', replaceMessages: true });
  }, [historyView.snapshot.error, historyView.view, requestSync]);
  // A snapshot fetched before the subscription ACK can miss the gap between
  // the two. Reuse the existing coordinator to reconcile after this exact ACK.
  useEffect(() => {
    if (!contentRecoveryKey || status !== 'online') return;
    if (contentSyncedKey === contentRecoveryKey) return;
    if (!messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    void requestSync({ reason: 'subscription-acked', replaceMessages: false });
  }, [contentRecoveryKey, contentSyncedKey, requestSync, status]);
  const load = useCallback(
    () => requestSync({ reason: 'passive-refresh' }),
    [requestSync],
  );
  const pendingSideChatIdRef = useRef<string | null>(null);
  useEffect(() => {
    const wasPending = pendingSideChatIdRef.current === sessionId;
    pendingSideChatIdRef.current = sideChatPending ? sessionId : null;
    if (!wasPending || sideChatPending || !messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    void load();
    if (pendingSideChatTypingRef.current === sessionId) {
      pendingSideChatTypingRef.current = null;
      if (composerDocumentHasContent(composerDocumentRef.current)) prewarmAgentOnTyping();
    }
  }, [sideChatPending, sessionId, load, prewarmAgentOnTyping]);
  useEffect(() => {
    if (messageReloadRevision === 0) return;
    if (handledMessageReloadRevisionRef.current === messageReloadRevision) return;
    if (!messageScreenFocusedRef.current || !messageAppActiveRef.current) return;
    handledMessageReloadRevisionRef.current = messageReloadRevision;
    void load();
  }, [load, messageReloadRevision]);

  /** 恢复路径里装不下的附件:中转对象回收,不留无人认领的已上传对象。 */
  const discardRecoveredAttachments = (attachments: readonly RemoteSerializedAttachment[]) => {
    for (const attachment of attachments) {
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
    }
  };

  /**
   * 把创建失败交还的附件并入 composer 托盘(enqueue-failed 的两条分支共用一条收尾)。
   *
   * 一条草稿只能带 MOBILE_MAX_ATTACHMENTS 个附件,而恢复的可能是 N 条消息的附件之和,
   * 溢出无法避免。取舍顺序:**托盘里已有的**(用户正拿着、屏幕上看得见)> 首条消息 >
   * 后续消息;溢出的回收中转对象 + 明确告知。两条铁律(review P1 收敛检查点):
   *  - 不静默丢:装不下就说出来,绝不无声消失;
   *  - 不删活的:discard 只会落在没进托盘的附件上,不碰用户正在编辑的东西。
   */
  const adoptRecoveredAttachments = (
    firstMessageAttachments: readonly RemoteSerializedAttachment[],
    followUps: readonly MobileOutboxItem[],
  ) => {
    const followUpAttachments = followUps.flatMap(outboxItemAttachments);
    if (firstMessageAttachments.length === 0 && followUpAttachments.length === 0) return;
    const withFirst = mergeAttachmentsWithinLimit(attachmentsRef.current, firstMessageAttachments);
    const withFollowUps = mergeAttachmentsWithinLimit(withFirst.merged, followUpAttachments);
    // 托盘缩略图:恢复的图片带上发送时刻记下的本地预览,否则回到托盘退化成无图 chip
    // (内容在、但用户看不出是哪张图)。
    const previewByAttachmentId: Record<string, string> = {};
    for (const item of followUps) {
      item.attachmentSlots.forEach((slot, index) => {
        const previewUri = item.slotMeta[index]?.previewUri;
        if (slot && previewUri) previewByAttachmentId[slot.id] = previewUri;
      });
    }
    if (Object.keys(previewByAttachmentId).length > 0) {
      // 已有映射优先:同 id 的现有预览是用户此刻正看着的那张。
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

  // 新建会话乐观管线的收口响应:
  //  - running → task 移除(成功):守卫解除,补一轮完整同步(权威 meta / 交互 / projection);
  //  - create-failed:带回草稿与附件并自动返回编辑，不要求用户选择恢复方式;
  //  - enqueue-failed:会话已建成,首条消息文本 / 附件回填 composer,用户走正常发送
  //    (新桌面有 clientId 幂等去重,重复风险已兜)。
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
    onReady: (params) => router.replace({ pathname: '/sessions/new', params: {
      ...params,
      creationError: creationTask?.error ?? t('session.screen.createFailedDefault'),
    } }),
    onError: (err) => setError(t('session.screen.createFailedNotice', { message: formatRemoteError(err) })),
    beforeNavigate: async () => {
      const owner = getMobileAuthOwner();
      if (outboxSessionAliveRef.current !== sessionId) return;
      const notice = hasAttachmentInput()
        ? t('session.screen.pendingAttachmentsNotCarriedBack')
        : attachmentError;
      // Seal native picker/paste callbacks as well as queued uploads. Keep the
      // warning in the existing error state if durable saving needs another try.
      if (notice) setAttachmentError(notice);
      discardAllPendingUploadsForScopeChange();
      const text = draftRef.current;
      const files = [...attachmentsRef.current];
      if (!text && files.length === 0 && !notice) return;
      const dropped = await appendNewSessionEditComposer(sessionId, deviceId, { text, attachments: files, notice, getUploadedSource });
      if (!isMobileAuthOwnerCurrent(owner) || outboxSessionAliveRef.current !== sessionId) return;
      // Ownership changed only after the save succeeded. Unmount cleanup must
      // not delete attachments now owned by the recovered new-task draft.
      releaseUploadedSources(files.map((file) => file.id));
      attachmentsRef.current = [];
      setAttachments([]);
      replaceComposerDraft('');
      discardRecoveredAttachments(dropped);
    },
    stashDraft: prepared => {
      // 创建期间发出的后续消息必须一起带回新建页(review P1):它们此刻在 outbox 里,
      // 而下一行 dismiss 会连同合成会话行一起删掉——会话页 unmount 时 cleanup 会把它们
      // 写进那个已经不存在的会话的草稿,用户在新建页看不到、也再也找不回来。
      // 新建页只有一个首条消息输入框,所以按序拼成文本、附件按 id 去重合并后一起 stash。
      // 上传任务保不住:本页(连同 upload controller)马上要销毁,只能取消
      // 并回收,再把「没能带回多少」告知用户(review P1:静默丢等于偷走内容)。
      const { items: followUps, cancelledUploadCount } = takeOutboxForSession(sessionId, 'cancel');
      if (followUps.length > 0) {
        const { merged, dropped } = mergeAttachmentsWithinLimit(
          prepared.attachments,
          followUps.flatMap(outboxItemAttachments),
        );
        // 装不下的中转对象在这里回收:草稿带不走它们,留着就是没人认领的垃圾。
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
    if (status === null) {
      if (prev === 'running') {
        setError(null);
        void load();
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
        // Creation succeeded: refresh the open page while the outbox recovers the first input.
        void load();
        return;
      }
      // 首条消息没发出,而创建期间用户可能已经发了后续消息(composer 全程可用)。
      //
      // 「首条回输入框 + 后续留在 outbox」是不可恢复的:重试失败的 outbox 条目会把后续
      // 消息发到首条前面,而重发首条又会追加到失败条目之后被挡住,原始顺序无论怎么操作
      // 都拼不回来(review P1)。所以两者必须一起交回 —— 全部按序合并进同一份草稿,
      // 首条在前,用户重发一次即恢复原顺序。
      // 留在本页:在途 / 失败的上传任务交还托盘,继续跑完就落进附件托盘(review P1)。
      const { items: followUps } = takeOutboxForSession(sessionId, 'release-to-tray');
      if (creationTask) {
        // 等待窗口内用户可能已经打了下一段草稿 / 加了新附件——回填不能覆盖(codex review
        // P2)。文本:首条 + 后续消息按序前置到现有草稿之前(引用块与富文本结构由
        // recoverOutboxItemsToComposerDraft 保留);附件走 adoptRecoveredAttachments。
        const restoredText = creationTask.draft.firstMessage;
        const recoverables: MobileRecoverableDraftItem[] = [
          ...(restoredText
            ? [{
                text: restoredText,
                // draft.firstMessage 是发送文本,可能含产品引用 marker:剥离前后不同即说明有。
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
        // task 已被消费(极端竞态):后续消息仍然要回草稿,不能随 outbox 清空蒸发。
        // 附件走同一条收尾(这条分支原先只恢复文本,附件连带丢掉)。
        restoreRecoverableItemsToDraft(sessionId, followUps);
        adoptRecoveredAttachments([], followUps);
      }
      setError(creationTask?.error ?? t('session.screen.firstMessageNotSent'));
      dismissNewSessionCreation(sessionId);
      void load();
    }
  }, [creationTask, deviceId, deviceName, load, navigation, pendingHostCreationStatus, router, sessionId, setComposerDraft]);

  // 排队行里该显示「在途转圈」的 clientId:本页 enqueue 在途的条目,加上新建会话
  // 乐观管线仍在跑(create + 首条 enqueue 都还没确认)时的首条消息——它同样是
  // 「已上屏但没确认发出」,不能画排队 icon。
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

  // 已读回执:liveActivity **签名变化且 attention=true**(会话开着时新 turn 完成翻
  // 未读,或 attention 一直为 true 但内容更新——新 turn 完成会经 completed→running→
  // completed,签名必变,仅凭 false→true 上升沿会漏)时作废同步门槛并触发一轮 load
  // ——turn 终帧可能在重 topic 上丢失 / 延迟,必须等**变化点之后**完成的同步重新落
  // key(reopen 廉价路径也会经远程 getSession 校验缓存是否已含新内容),回执才基于
  // 「已包含本 turn 内容」的窗口发出。attention 回落不触发(那是回执生效后 relay 推回
  // 的收尾)。放在 load 定义之后:effect 依赖里引用 load,先声明会踩 TDZ。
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
    load,
  });

  // 领取其它路由(文件浏览器「发送到会话」等)投递的 composer 附件:会话页在
  // 栈下层保持挂载,返回不会重新 mount,靠 focus 时机领取信箱。
  useFocusEffect(
    useCallback(() => {
      let composerFocusFrame: number | null = null;
      const pending = drainComposerAttachments(sessionId);
      if (pending.length > 0) {
        // 判据与创建失败恢复共用同一个 helper(去重 + 上限 + 溢出显式返回):同一语义
        // 分散实现过三处,其中两处会静默丢弃溢出附件(review 收敛检查点)。
        // 走 ref 而不是 setAttachments 更新器:更新器必须是纯函数,不能顺手把溢出条数
        // 写出来(ref 是本文件既有的同步真源,onUploaded 同样先写 ref 再镜像 state)。
        const { merged, dropped } = mergeAttachmentsWithinLimit(attachmentsRef.current, pending);
        attachmentsRef.current = merged;
        setAttachments(merged);
        // 中转对象的生命周期归投递方(文件浏览器把桌面端文件送进来),这里只负责不静默。
        if (dropped.length > 0) {
          setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS }));
        }
      }
      // 文件浏览器 lightbox 画笔投递的标注提交:交给标注管线烧录 + 上传进托盘
      // (与聊天 lightbox 直发同链路,annotated 标 / 再编辑真相一致)。
      // handler 就位才 drain(review P1):虽然 ref 在首次 render 就已赋值、focus
      // 回调必然晚于它,但这是脆弱的时序耦合——ref 为空时把信箱留到下次 focus,
      // 提交永不静默丢失。
      const annotationsApi = composerAnnotationsRef.current;
      if (annotationsApi) {
        const submissions = drainComposerAnnotationSubmissions(sessionId);
        if (submissions.length > 0) {
          // 串行逐条 await(review P1):并发 void 发起会让多条提交在各自第一个
          // await 之前同步读到同一份"入队前"剩余槎位数,绕过附件上限;串行后
          // 每条都等前一条真正落定(含槎位占用生效)才开始,不再有这个窗口。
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
                // 失败(槽满 / 读源失败 / 烧录失败,Alert 已由标注管线弹出)回投
                // 信箱,下次 focus 重试——用户画的笔迹不静默丢(review P1);
                // 回投一次为限,二次失败视为确定性原因放弃(防每次 focus 反复
                // 弹同一个错)。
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

  // 乐观点亮「加载更早」入口:缓存消息 hydrate 后(messages 已有内容),不等首开那次慢 listMessages(A1,
  // device-link 往返可能数秒)回来,就用已存 session 的 _count.messages 与 in-store 已加载真实条数比较,
  // 立即让入口可见,避免"先拉没反应、慢拉取回来才出现入口、再拉才加载"。仅在历史尚未校正且未完整同步、
  // 入口当前不可见、且 _count 已知且 > 已加载时乐观置 true;A1 / reopen 回来后仍按
  // shouldKeepOlderMessagesAffordance / hasOlderMessagesAfterReopen 校正(:806/:846)。_count 未知不凭空点亮。
  useEffect(() => {
    if (isScheduleDetail) return;
    const currentMessages = latestMessagesRef.current;
    if (messageWindowReconciledRef.current || lastSyncedAt !== null || hasOlderMessages || currentMessages.length === 0) return;
    if (hasOlderMessagesByServerCount(currentSession?._count?.messages, currentMessages)) {
      setHasOlderMessages(true);
    }
  }, [currentSession?._count?.messages, hasOlderMessages, isScheduleDetail, lastSyncedAt, messageStructureToken]);

  // 在线时按 connectionEpoch 去重:每个连接 epoch 只 resync 一次。首开同步由上面的 mount effect 负责
  // (此处 epoch == 初值 → skip);仅在 epoch 变化(真正重连 / 回前台 connectNow→online)时再 resync,
  // 消掉正常首开里 connecting→online + 首次 rehydrate 把 load() 连打多次造成的"开会话跳几次"。
  useEffect(() => {
    if (status !== 'online') return;
    if (syncedConnectionEpochRef.current === connectionEpoch) return;
    latchOutboxTransportHold(null);
    syncedConnectionEpochRef.current = connectionEpoch;
    void load();
  }, [connectionEpoch, latchOutboxTransportHold, load, status]);

  useEffect(() => {
    const sameDevice = targetAvailableDeviceRef.current === deviceId;
    const wasAvailable = sameDevice
      ? targetAvailableRef.current
      : null;
    targetAvailableDeviceRef.current = deviceId ?? null;
    targetAvailableRef.current = targetAvailableForDispatch;
    if (targetAvailableForDispatch === true && wasAvailable !== true && status === 'online') {
      latchOutboxTransportHold(null);
      // 首次进入 / 原地换设备已有 mount effect 负责同步；同设备的 unknown|false→true
      // 是 context 变化废弃旧轮次后的恢复沿，必须补一轮新 identity 的读取。
      if (sameDevice) void load();
    }
  }, [deviceId, latchOutboxTransportHold, load, status, targetAvailableForDispatch]);

  useEffect(() => {
    if (currentSession || !deviceId || !sessionId || loading || status !== 'online') return;
    const timer = setTimeout(() => {
      void load();
    }, 1500);
    return () => clearTimeout(timer);
  }, [currentSession, deviceId, load, loading, sessionId, status]);

  // 熔断恢复沿补全量同步(review P1):connectionError 已按陈旧过滤,恢复后为
  // null,下面按 error 驱动的自动重试不会再触发;而探测关熔断不会给本页任何
  // 其它信号(rehydrate 只补消息/交互,不刷 session 元数据与 lastSyncedAt),
  // cacheSeeded 会话的 composer 会永远停在 syncing。在 open→closed 翻转沿
  // 直接补一次 load;换设备不算恢复沿(路由复用同一挂载实例时)。
  const prevBreakerStateRef = useRef({ deviceId, unresponsive: isDeviceUnresponsive });
  useEffect(() => {
    const prev = prevBreakerStateRef.current;
    prevBreakerStateRef.current = { deviceId, unresponsive: isDeviceUnresponsive };
    if (prev.deviceId !== deviceId) return;
    if (!prev.unresponsive || isDeviceUnresponsive) return;
    if (!deviceId || !sessionId || status !== 'online') return;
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
    // 错误全文不属于 identity：同一次故障可能在 NOT_CONNECTED / INVOKE_TIMEOUT
    // 之间切换，不能因此把退避不断重置回 900ms。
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

  // 监听 error-persisted 脏信号:被控端落库完成后通知控制端,保留了缓存消息但失效了 sync marker。
  // 收到后调 load() → syncSession reopen 路径 → isSessionMessageWindowSynced=false → 整窗刷新,
  // error 行浮现,避免先 delete 消息造成的空白帧。
  const hasPendingRefresh = useSyncExternalStore(
    remoteSessionStore.subscribe,
    () => remoteSessionStore.hasPendingRefresh(sessionId ?? ''),
  );
  useEffect(() => {
    if (!hasPendingRefresh || loading || !deviceId || !sessionId) return;
    remoteSessionStore.consumePendingRefresh(sessionId);
    void load();
  }, [hasPendingRefresh, load, loading, deviceId, sessionId]);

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
  // Sending/queueing drives the composer immediately, but cannot reopen the loaded previous
  // turn before the new user message arrives. Only remote activity drives message grouping.
  const isMessageListStreaming = remoteSessionRunning || currentTurnStreaming;
  // 消息正在交给被控端(已进 outbox、被控端尚未确认)也算活动:sending 在本地写入 outbox
  // 后就落下,而被控端回报运行要一次远程往返,远超下面的去抖窗口,不补这段活动条会
  // 「出现 → 熄灭 → 再出现」。只作用于活动条,不改 isSessionStreaming 的停止 / 横幅语义。
  // 只读本会话的 durable 记录(enqueue 在途即 state=sending):页面级的
  // sendingQueueClientIds 不带会话身份、也不看连接,不能拿来驱动活动条。
  const confirmedUserClientIds = useMemo(() => confirmedHistoryUserClientIds(historyView.snapshot, rawMessages),
    [historyView.snapshot, rawMessages]);
  // 已进被控端队列的消息归队列管,不再算交接。已回流进历史、且后面已有回复(turn 已跑过)
  // 的消息也不算,否则快速 turn 结束后活动条要等后台对账才熄灭。只「已确认」不排除:
  // 被控端先落库用户消息、再跑派发前钩子,这段还没有运行信号。
  const rawHistoryDeviceId = remoteSessionStore.getSessionDeviceId(sessionId);
  const handoffSettledClientIds = useMemo(() => {
    // 活动条可以用同设备已确认的发送和实时终态收尾，待发记录仍等离线历史缓存完成。
    const confirmedOutbox = rawHistoryDeviceId === deviceId ? {
      sessionId,
      clientIds: new Set(taskOutboxRecords.filter((record) => record.historyConfirmed).map((record) => record.item.clientId)),
    } : undefined;
    return new Set([
      ...inputProjection.pendingQueue.map((item) => item.clientId),
      ...repliedHistoryUserClientIds(historyView.snapshot, rawMessages, confirmedOutbox),
    ]);
  }, [inputProjection.pendingQueue, historyView.snapshot, rawMessages, rawHistoryDeviceId, deviceId, sessionId, taskOutboxRecords]);
  const messageHandoffActive = hasActiveOutboxHandoff(
    durableOutboxRecords,
    { deviceId, sessionId },
    outboxConnectionState,
    handoffSettledClientIds,
  );
  // 新建任务的创建管线也走这一行:慢的时候同一行显示阶段,完成后原地接上「思考中」。
  const creationRunning = creationTask?.status === 'running';
  const creationStartedAt = creationRunning ? creationTask.startedAt : null;
  const creationSlowPhase = useSlowSendVisible(creationStartedAt) ? (creationTask?.phase ?? null)
    : null;
  const composerActivitySignal = isSessionStreaming || messageHandoffActive || creationRunning;
  // 活动条信号去抖:composerActivitySignal 由多个来源(sending / 消息交接 / canStopQueue /
  // remoteSessionRunning / currentTurnStreaming)拼成,它们交接时会漏出一两帧空隙
  // ——实测日志里 streaming 1→0→1,活动条跟着闪一下、计时还被重置回 0s。
  // 上升沿立即生效(「跑起来了」要第一时间说),下降沿延后熄灭:真停了这点延迟无感,
  // 交接空隙则被吃掉。换会话立即复位,不让上一会话的粘滞态泄漏过来。
  // 粘滞态绑定它属于哪个会话:切会话若正好落在去抖窗口内,清零要等提交后的 effect 才跑,
  // 新会话首帧会顶着上一个会话残留的「思考中」(review P2)。带上 sessionId 后,渲染阶段
  // 直接判定粘滞态是否属于当前会话,不依赖 effect 的执行时机。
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
  // 自愈 / 供应商组换电脑进行中(错误先不呈现)：输入框上方与消息流里同一个说法，不显示「请求失败」(与桌面一致，
  // docs/product-rules/provider-groups.md §6.1「换电脑期间不报错」)。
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
    // 计时起点跟着去抖后的信号走:否则空隙一过 startedAt 被重置,活动条从 0s 重新数。
    setComposerActivityStartedAt(showComposerActivity ? Date.now() : null);
  }, [showComposerActivity, sessionId]);
  // 新建任务这一轮从新建页点发送时起算:进任务页、电脑开始运行(远端 startedAt 晚于点击)
  // 都不归零,直到活动行熄灭(本轮结束)才放开。按会话绑定:侧栏原地切到别的任务即丢弃,
  // 切回来不会拿旧创建起点续算(同一 SessionScreen 实例复用,review P2)。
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
  // inline 排队区去重集:已回流进消息流的 clientId 不再渲染排队气泡(排队气泡消失的
  // 同帧正式气泡已在流里,视觉上原位变实心,无跳变)。
  const queueHiddenClientIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.clientId) ids.add(message.clientId);
    }
    return ids;
  }, [messages]);
  const inputsThatDidNotDispatch = useMemo(() => new Set([
    ...locallyRemovedQueueClientIds,
    ...(inputProjection.withdrawnQueueClientIds ?? []),
    ...(inputProjection.unsentInputs ?? []).map(({ item }) => item.clientId),
  ]), [locallyRemovedQueueClientIds, inputProjection.withdrawnQueueClientIds, inputProjection.unsentInputs]);
  // 落定中条目跟踪(见 settlingQueueItems 声明处注释):
  // 1) pendingQueue diff——只把「像被派发」的消失当作落定中:drain 恒从队首连续
  //    消费,steer 按 steeringQueueClientIds 标记;两者都不沾的中段消失是远端删除
  //    (桌面端/其它控制端取消),直接放行不渲染转圈幽灵(review P2)。队首的远端
  //    删除无法与派发区分,靠回流判定 + 30s 超时兜底。
  //
  // useLayoutEffect 而非 useEffect(实测 P1):pendingQueue 减少与 settling 建立必须落在
  // 同一帧。用 useEffect 时两者跨帧,中间会漏出「queue=0 settling=0 msgs=0」——首条消息
  // 刚被 drain、消息还没回流,屏幕上气泡凭空消失、只剩「正在同步」骨架,新建会话每次
  // 都能看到。layout effect 在绘制前同步 flush 这次 setState,那一帧不会被用户看见。
  useLayoutEffect(() => {
    // 本帧的 projection 已经推进过基线 → 这次转移处理完了,直接返回(否则 setState 会
    // 让本 effect 依赖再次变化,自激成无限循环)。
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
      current: inputProjection.pendingQueue,
      previousSteeringClientIds: previousSteering,
      currentSteeringClientIds: currentSteering,
      hiddenClientIds: confirmedUserClientIds,
      locallyRemovedClientIds: inputsThatDidNotDispatch,
    });
    const now = Date.now();
    for (const item of vanished) settlingAddedAtRef.current.set(item.clientId, now);
    // 「条目回到队列」(派发失败被塞回队首等)的摘除必须无条件执行,不能只在有
    // 新消失时才跑,否则回归行会以排队气泡 + 落定转圈双份渲染到超时(review P2)。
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
    inputProjection.pendingQueue,
    inputProjection.steeringQueueClientIds,
    inputsThatDidNotDispatch,
    confirmedUserClientIds,
    sessionId,
    setSettlingQueueItems,
    settlingBaseline,
  ]);
  // 永久释放等待状态必须等历史接管；实时回流只通过 queueHiddenClientIds 隐藏本帧
  // 气泡，否则首个旧历史页接管时，实时消息和已清理的气泡会同时缺席。
  const settlingRetired = useCallback(
    (clientId: string) => confirmedUserClientIds.has(clientId)
      || inputsThatDidNotDispatch.has(clientId),
    [inputsThatDidNotDispatch, confirmedUserClientIds],
  );
  // 2) 历史接管 / 本地删除即移除;
  //    同样用 layout effect:跨帧会让「落定转圈气泡 + 已回流正式消息」双显一帧
  //    (实测日志里的 msgs=1 settling=1 那帧),视觉上是同一句话闪成两条。
  //    本地删除也在这里摘:删除标记与队列出队现在都是 state,谁先落地不确定,标记晚
  //    一帧到达时上面那个 effect 可能已经把条目记成落定中了——这里无条件复检,让顺序
  //    不再影响结果(ref 版靠同步写规避,state 版靠自愈)。
  useLayoutEffect(() => {
    setSettlingQueueItems((current) => {
      const next = current.filter((item) => !settlingRetired(item.clientId));
      if (next.length === current.length) return current;
      for (const item of current) {
        if (settlingRetired(item.clientId)) settlingAddedAtRef.current.delete(item.clientId);
      }
      return next;
    });
  }, [setSettlingQueueItems, settlingRetired]);
  // render 阶段现算的落定项:上面那个 layout effect 的 setState 要多走一次 render 才落地
  // (RN 下不保证在绘制前 flush,实测 trace 里 queue=0 settling=0 会先亮一帧),队列减少的
  // 同一帧屏幕上就没有气泡了。这里用同一份纯判定在 render 时直接算出来补上,与 state 版
  // 按 clientId 去重。基线推进后(effect 已把这次转移落进 settlingQueueItems)它自然回到
  // 空集——依赖里列的就是它读的全部输入,不存在「缓存答的是上一次转移」的可能。
  const derivedSettlingItems = useMemo(
    () => computeVanishedQueueItems({
      previous: settlingBaseline.queue,
      current: inputProjection.pendingQueue,
      previousSteeringClientIds: settlingBaseline.steeringClientIds,
      currentSteeringClientIds: new Set(inputProjection.steeringQueueClientIds),
      hiddenClientIds: confirmedUserClientIds,
      locallyRemovedClientIds: inputsThatDidNotDispatch,
    }),
    [
      inputProjection.pendingQueue,
      inputProjection.steeringQueueClientIds,
      inputsThatDidNotDispatch,
      confirmedUserClientIds,
      settlingBaseline,
    ],
  );
  // state 版的落定项也在 render 阶段按「已回流」过滤:等 effect 移除会多亮一帧
  // 「落定气泡 + 正式消息」双显(实测 trace 的 msgs=1 settling=1 那帧),同一句话看着像
  // 出现了两条。渲染口径统一为「render 现算优先,effect 只负责持久化与超时兜底」。
  const settlingItemsForRender = useMemo(
    () => mergeSettlingItems(
      settlingQueueItems.filter((item) => !settlingRetired(item.clientId)),
      derivedSettlingItems,
    ),
    [derivedSettlingItems, settlingQueueItems, settlingRetired],
  );

  // 3) 超时兜底:被 /clear、队首远端删除等消化而永不回流的条目清除,不留幽灵。
  //    正常派发的「出队→落库回流」在 device-link 上通常亚秒到数秒,10s 已是宽裕
  //    上界;线协议今天没有 accepted/draining 信号,队首远端删除的残余幽灵由此
  //    上界压缩到最多 10s(review 讨论过的边界取舍)。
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
  // session-tail-banner「忽略」过的错误行(本地乐观集合;持久化 dismiss 另发,老被控端
  // 降级本视图隐藏)。声明在 renderItems 之前——errorTailClientId 过滤要用;banner 相关
  // 的其余状态与 handler 在下方 queue handler 区。
  const [dismissedTailErrorClientIds, setDismissedTailErrorClientIds] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    setDismissedTailErrorClientIds(new Set());
  }, [sessionId]);
  // 尾部未忽略 error 行由 SessionTailBanner 独家承载,消息流里滤掉对应错误卡
  // (对齐桌面 MessageStream 返回 null);dismissed / 有后续消息时判定不命中,回流照常。
  // 本视图刚点过「忽略」的行同样回流(持久化 dismiss 落库前内存 content 未变,只滤
  // messages 会让 banner 和错误卡同时消失、错误信息无处可见,review P2)。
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
    // Only the enqueue path can reserve a transcript position. A vanished
    // busy queue has no reliable local turn boundary: history and projection
    // can arrive in either order, across any number of committed renders.
    return reconcileOptimisticUserMessages(
      optimisticUserState.sessionId === sessionId ? optimisticUserState.items : [],
      rawMessages, activeIds, confirmedUserClientIds,
    );
  }, [optimisticUserState, sessionId, rawMessages, inputsThatDidNotDispatch,
    sendingQueueClientIds, settlingItemsForRender, confirmedUserClientIds, durableOutboxRecords, deviceId]);
  if (optimisticUserState.sessionId === sessionId && optimisticUsers !== optimisticUserState.items) {
    setOptimisticUserState({ sessionId, items: optimisticUsers });
  }
  const effectiveOptimisticUsers = useMemo(() => mergeAnchoredOutboxOptimisticUsers(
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
  // Adding/removing a user boundary invalidates prefix grouping, even if no host
  // message changed. Do not reuse source indexes after inserting local rows.
  const renderMessageStructureToken = useMemo(() => ({}), [messageStructureToken, effectiveOptimisticUsers]);
  const projectedMessageStructureChangedIndexes = effectiveOptimisticUsers.length > 0 ? undefined : projectedMessageWindow.changedIndexes;
  const oldestLoadedMessageCursor = useMemo(
    () => historyView.snapshot.ready ? historyView.snapshot.nextCursor : oldestMessageCursor(latestMessagesRef.current),
    [messageStructureToken, historyView.snapshot],
  );
  // Only an authoritative pending snapshot can distinguish a live question from
  // an unanswered card left behind by a closed/restarted executor.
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
          messages: projectedMessages,
          messageStructureChangedIndexes: projectedMessageStructureChangedIndexes,
          messageStructureToken: renderMessageStructureToken,
          options: {
            autoResumePending: inputProjection.autoResumePending,
            preserveSourceOrder: effectiveOptimisticUsers.length > 0,
            isSessionStreaming: isMessageListStreaming,
            renderOrphanTaskUpdates: makerTurnRunning,
            sessionId,
            sessionSource: currentSession?.source,
            pendingQuestionIds,
          },
          prefixCache: streamingRenderPrefixRef,
          taskUpdates,
        },
        history: {
          view: historyView.view, snapshot: historyView.snapshot, messages: projectedMessages,
          streaming: isMessageListStreaming, sessionId, sessionSource: currentSession?.source, taskUpdates, pendingQuestionIds,
          pendingHandoff: handoff.pending, staleTail: handoff.tail, localUserClientIds,
        },
        forkOrigin, errorTailClientId, activeErrorClientId, previousRenderState: previousRenderItemsRef.current,
      });
    },
    [pendingQuestionIds, effectiveOptimisticUsers, currentSession?.source, localUserClientIds, renderMessageStructureToken, historyView.snapshot, historyView.view, handoff.pending, handoff.tail, errorTailClientId, activeErrorClientId, forkOrigin, i18nInstance.language, inputProjection.autoResumePending, isMessageListStreaming, makerTurnRunning, messageStructureToken, projectedMessages, projectedMessageStructureChangedIndexes, sessionId, taskUpdates],
  );
  // Search, media and sharing only see durable user rows. Local user boundaries
  // still participate in grouping and in the message list below.
  const renderItems = useMemo(() => optimisticClientIds.size === 0 ? renderWindow.items : renderWindow.items.filter((item) =>
    !(item.type === 'message' && optimisticClientIds.has(item.message.source.clientId))),
  [renderWindow.items, optimisticClientIds]);
  const timelineItems = useMemo(
    () => companionChat
      ? companionProcessItems(renderWindow.items, isMessageListStreaming)
      : isSharedTaskPeer(deviceId)
        ? renderWindow.items
        : attachCompanionStartedTasks(renderWindow.items),
    [companionChat, deviceId, isMessageListStreaming, renderWindow.items],
  );
  const myQuestions = useMemo(
    () => settingsOpen && currentSession?.orcaRole !== 'worker' ? deriveMyQuestions(renderItems) : [],
    [settingsOpen, currentSession?.orcaRole, renderItems],
  );
  const renderItemsStructureKey = useMemo(
    () => ({}),
    [pendingQuestionIds, effectiveOptimisticUsers, historyView.snapshot, errorTailClientId, activeErrorClientId, forkOrigin, i18nInstance.language, inputProjection.autoResumePending, isMessageListStreaming, makerTurnRunning, messageStructureToken, sessionId, taskUpdates],
  );
  // Reconciliation must only use committed rows. Unlike the prefix cache above, a speculative
  // render-item baseline could leak rows from an abandoned render and destabilize tail memoization.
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
  const entryPreviewMismatch = hasSessionEntryPreviewMismatch(
    sessionId,
    remoteSessionStore.getSessionMessagePreview(sessionId),
    currentSession?.preview,
    messages,
    historyView.snapshot,
  );
  // Reopening a cached task performs background validation. Do not make that
  // look like the finished task is running again; show actual recovery/missing content.
  const showSyncingIndicator = localNetworkStatus !== 'unavailable' && !showConnectionBanner && !showCachedHistoryNotice
    && (!hasRenderedMessages || entryPreviewMismatch || outboxRecoverySyncHeld || status === 'connecting')
    && (loading || historyView.snapshot.loading || status === 'connecting' || contentRecoveryState === 'syncing');
  const showSyncingImmediately = showSyncingIndicator && entryPreviewMismatch;
  const diffCount = renderWindow.diffCount;
  const searchHits = useMemo(
    () => searchOpen && searchQuery.trim()
      ? findMobileMessageSearchHits(renderItems, searchQuery)
      : [],
    [renderItems, searchOpen, searchQuery],
  );
  const activeSearchHit = activeSearchIndex >= 0 ? (searchHits[activeSearchIndex] ?? null) : null;
  const routeFocusedItemKey = useMemo(
    () => findMobileRenderItemKeyByClientId(timelineItems, routeFocusedClientId),
    [timelineItems, routeFocusedClientId],
  );
  const jumpFocusedItemKey = useMemo(
    () => findMobileRenderItemKeyByClientId(timelineItems, jumpFocusTarget?.clientId ?? null),
    [timelineItems, jumpFocusTarget?.clientId],
  );
  const focusedMessageItemKey = activeSearchHit?.itemKey ?? jumpFocusedItemKey ?? routeFocusedItemKey;
  const routeFocusKey = routeFocusClientId
    ? `${sessionId}:${routeFocusClientId}:${routeFocusRequestKey ?? 'default'}`
    : null;
  const focusedMessageRequestKey = activeSearchHit
    ? `search:${searchQuery}:${activeSearchIndex}`
    : jumpFocusedItemKey && jumpFocusTarget
      ? `jump:${jumpFocusTarget.seq}:${jumpFocusTarget.clientId}`
      : routeFocusedItemKey && routeFocusKey
        ? `route:${routeFocusKey}`
        : null;
  const prevAskUserFollowUpIndexRef = useRef<ReturnType<typeof buildAskUserFollowUpIndex>>(new Map());
  const askUserFollowUpIndex = useMemo(() => {
    const next = buildAskUserFollowUpIndex(
      projectedMessages,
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
  }, [projectedMessages, inputProjection.pendingQueue]);
  const hasPendingAskUserQuestion = useMemo(
    () => pending.some((item) => item.request.kind === 'ask_user_question'),
    [pending],
  );
  const prevAskUserContextMessagesRef = useRef<ReturnType<typeof toMobileAskQuestionContextMessages>>([]);
  const askUserContextMessages = useMemo(() => {
    // Only project context descriptors when the session actually contains an ask_user
    // card or a pending ask_user_question. Ignore trailing streaming-only assistant
    // deltas when no pending question is active so streaming flushes do not break
    // MessageRenderer's `actions` memo and force all visible history rows to re-render.
    let lastAskUserIndex = -1;
    for (let i = projectedMessages.length - 1; i >= 0; i -= 1) {
      if (projectedMessages[i]?.role === 'ask_user') {
        lastAskUserIndex = i;
        break;
      }
    }
    const prev = prevAskUserContextMessagesRef.current;
    if (lastAskUserIndex === -1 && !hasPendingAskUserQuestion) {
      if (prev.length === 0) return prev;
      const empty: ReturnType<typeof toMobileAskQuestionContextMessages> = [];
      prevAskUserContextMessagesRef.current = empty;
      return empty;
    }
    const relevantMessages = hasPendingAskUserQuestion
      ? projectedMessages
      : projectedMessages.slice(0, lastAskUserIndex + 1);
    const next = toMobileAskQuestionContextMessages(relevantMessages);
    if (prev.length === next.length && prev.every((entry, idx) => entry === next[idx])) {
      return prev;
    }
    prevAskUserContextMessagesRef.current = next;
    return next;
  }, [projectedMessages, hasPendingAskUserQuestion]);
  const getPendingAskSourceTarget = useCallback(
    (item: PendingInteraction) => {
      if (item.request.kind !== 'ask_user_question') return null;
      return findAskQuestionContextTarget(askUserContextMessages, {
        persistId: item.persistId,
        requestId: readRequestId(item),
        questions: normalizeAskQuestions(item.request.questions),
        isPending: true,
      });
    },
    [askUserContextMessages],
  );

  useEffect(() => {
    if (!routeFocusClientId || !routeFocusKey || !deviceId || !sessionId) {
      setRouteFocusedClientId(null);
      loadedRouteFocusKeyRef.current = null;
      appliedRouteFocusKeyRef.current = null;
      return;
    }

    const existingItemKey = findMobileRenderItemKeyByClientId(renderItems, routeFocusClientId);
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
          if (!found && !cancelled) setError(t('session.screen.locateMessageNotFound'));
          return;
        }
        remoteSessionStore.mergeMessages(
          sessionId,
          Array.isArray(list) ? list : [],
          { authority: messageAuthority },
        );
        if (!Array.isArray(list) || list.length === 0) {
          setError(t('session.screen.locateMessageNotFound'));
          return;
        }
        appliedRouteFocusKeyRef.current = routeFocusKey;
        setRouteFocusedClientId(routeFocusClientId);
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
        setError(formatRemoteError(err));
      });

    return () => {
      cancelled = true;
      releasePendingRouteFocusLookup();
    };
  }, [deviceId, maker, messageReloadRevision, renderItems, requestSync, routeFocusClientId, routeFocusKey, sessionId]);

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
    setActiveSearchIndex(searchQuery.trim() && searchHits.length > 0 ? 0 : -1);
  }, [searchQuery, searchHits.length]);

  useEffect(() => {
    setActiveSearchIndex((index) => normalizeMessageSearchIndex(searchHits.length, index));
  }, [searchHits.length]);

  useEffect(() => {
    if (!visualOpenSearch) return;
    setSearchOpen(true);
    if (visualSearchQuery !== null) setSearchQuery(visualSearchQuery);
  }, [visualOpenSearch, visualSearchQuery]);

  const moveSearchHit = useCallback((direction: 'previous' | 'next') => {
    setActiveSearchIndex((index) => nextMessageSearchIndex(searchHits.length, index, direction));
  }, [searchHits.length]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setActiveSearchIndex(-1);
  }, []);

  // 换会话会换队列实例,消费方一律从 ref 实时取,避免闭包捏着已 release 的旧队列。
  const resolveRemoteMedia = useCallback(
    (media: RemoteMediaRequest, opts?: RemoteMediaRequestOptions) =>
      (remoteMediaQueueRef.current ??= createRemoteMediaQueue()).queue.request(media, opts),
    [createRemoteMediaQueue],
  );

  // 查看器关闭只逐出 JS cache。OSS 对象仍可能被同屏其它已挂载行持有,
  // 统一延迟到换会话或页面卸载时删除。
  const releaseRemoteMedia = useCallback((
    sourceUrl: string,
    _media: MobileResolvedRemoteMedia,
  ) => {
    remoteMediaQueueRef.current?.queue.evict(sourceUrl);
  }, []);

  // 全屏查看器的分享:确保拿到本地 file://(磁盘缓存命中或先落盘)再唤起系统分享单。
  // 分享失败静默提示——旧 dev client 未包含 expo-sharing 原生模块时也走这条兜底。
  const shareLightboxImage = useCallback(async (
    media: { kind: 'image' | 'video' | 'audio'; url: string; previewable: boolean;
      },
    displayUri: string,
    mimeType?: string,
    sizeBytes?: number,
  ) => {
    try {
      // direct http 图没有 resolved 记录、mimeType 通常缺失:从 url 扩展名推断,
      // 避免一律按 .jpg 落地导致分享目标按扩展名误判 PNG/WebP/GIF。
      const effectiveMime = mimeType ?? imageMimeFromUrl(displayUri) ?? undefined;
      let localUri = displayUri.startsWith('file://') ? displayUri : null;
      const diskCache = localUri ? null : await sharedRemoteMediaDiskCache().catch(() => null);
      if (!localUri && diskCache) {
        // 与取件落盘共用设备命名空间键:裸 url 键会命中不了既有缓存(白下载),
        // 更会重新引入跨账号/设备串味(裸键写入被下一账号同名 url 命中)。
        const cached = await diskCache.lookup(diskCacheSourceOf(media.url)).catch(() => null);
        if (cached) {
          localUri = cached.uri;
        } else if (displayUri.startsWith('http')) {
          if (media.previewable) {
            // direct http(s) 图不属于桌面媒体取件链路:size 未知(lightbox 只对
            // resolved 桌面媒体有 size),store 进 LRU 只会无谓搅动缓存——超大图
            // 还会先逐出别人的条目再落空。直接走一次性临时文件。
            localUri = await downloadRemoteMediaShareTemp(displayUri, effectiveMime ?? 'image/jpeg');
          } else {
            // 带 sizeBytes:超预算对象 store 直接跳过——不白下载整个对象,也不
            // 冲刷 LRU 里的既有条目(此前无 size 时会先下载、逐出老条目、再被删)。
            await diskCache.store(diskCacheSourceOf(media.url), displayUri, effectiveMime ?? 'image/jpeg', sizeBytes);
            localUri = (await diskCache.lookup(diskCacheSourceOf(media.url)).catch(() => null))?.uri ?? null;
            if (!localUri) {
              // store 被跳过(超预算)/ 落盘失败,lookup 拿不到:绕开 LRU 下到
              // 一次性临时文件,只为本次分享。
              localUri = await downloadRemoteMediaShareTemp(displayUri, effectiveMime ?? 'image/jpeg');
            }
          }
        }
      }
      if (!localUri) throw new Error(t('session.screen.shareNoLocalImage'));
      // 动态 import:expo-sharing 在模块顶层 requireNativeModule('ExpoSharing'),
      // 旧构建(未含该原生模块)静态 import 会直接崩屏;延迟到点击时加载,缺模块走兜底提示。
      const sharing = await import('expo-sharing');
      await sharing.shareAsync(localUri, effectiveMime ? { mimeType: effectiveMime } : undefined);
    } catch {
      Alert.alert(t('session.screen.shareFailedTitle'), t('session.screen.shareUnsupported'));
    }
  }, [diskCacheSourceOf, t]);

  // 换会话与页面卸载共用一套最终清理:本屏切 sessionId 不重挂载,若只在 unmount 清理,
  // 连续浏览多个多图会话会让上一会话的 OSS 对象一路累积。cleanup 在 sessionId
  // 变化与 unmount 时都执行:releaseAll + 补删(fire-and-forget;App 被杀等不触发
  // cleanup 的情况由 OSS 生命周期规则兜底)。队列实例带一次性 released 标志,
  // 下个会话首次取件时由 resolveRemoteMedia 懒创建新实例。
  const releaseRemoteMediaQueue = useCallback(() => {
    // 仍在后台落盘的对象等落盘结束再删,避免 DELETE 抢先把落盘下载打成 404;
    // 磁盘缓存命中的空 ossKey 条目跳过。
    remoteMediaQueueRef.current?.releaseAll();
    remoteMediaQueueRef.current = null;
  }, []);

  useEffect(() => () => {
    releaseRemoteMediaQueue();
  }, [releaseRemoteMediaQueue, sessionId]);

  /** 单调递增的补齐轮次计数器;`latest` 是本屏最新那一轮的序号(旧轮据此自我作废)。 */
  const backfillRunSeqRef = useRef(0);
  const backfillLatestRunSeqRef = useRef(0);
  /**
   * 作废在飞的那一轮补齐:占掉一个序号但不启动任何轮,于是它在下一次 isCancelled 上收手。
   *
   * 走单调序号而不是在 isCancelled 里比"当前会话 id / loadingEarlier 是否变了":那类判据会随
   * 状态摆回而把取消撤销掉(#1210 review 的 P1);序号只增不减,作废是终态。
   */
  const abandonInFlightBackfill = useCallback(() => {
    backfillRunSeqRef.current += 1;
    backfillLatestRunSeqRef.current = backfillRunSeqRef.current;
  }, []);
  // 会话切走、或连接代变化(重连)时作废:用户已经离开的会话不值得继续花翻页请求;换连接后在飞的
  // 请求走的是旧连接,让它早点收手比等它超时干净。
  //
  // 手动「加载更早」的作废**不在这里**:effect 是被动的,而 loadEarlierMessages 在
  // setLoadingEarlier(true) 之后同步就发请求 —— 若自动补齐在这个 effect 跑之前返回,它仍会通过
  // isCancelled、merge 并继续下一页,两条分页流程短暂并发(#1210 review)。所以那条路在手动入口的
  // **同步路径**里直接调 abandonInFlightBackfill。
  useEffect(() => {
    abandonInFlightBackfill();
  }, [abandonInFlightBackfill, sessionId, connectionEpoch]);

  const loadEarlierMessages = useCallback(async () => {
    if (isScheduleDetail) return;
    if (!remoteHistoryAvailable) return;
    if (historyView.snapshot.ready) {
      await historyView.view.refresh(true);
      if (!historyView.view.isActive() || findRemoteHistoryView(deviceId, sessionId) !== historyView.view) return;
      const error = historyView.view.getSnapshot().error;
      if (isHistoryViewUnavailable(error)) {
        setHistoryError(null);
        await requestSync({ reason: 'manual', replaceMessages: true });
        return;
      }
      setHistoryError(error ? formatRemoteError(error) : null);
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
    // 同步作废在飞的自动补齐:两者都按 before 游标翻页,并发只会重复拉取、反复 merge。必须在
    // 发请求**之前**同步做掉,不能只靠依赖 loadingEarlier 的 effect —— 那是被动的,自动补齐可能
    // 在它执行前就返回并继续下一页(#1210 review)。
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
      // 用 mergeEarlierMessages 而不是 mergeMessages:这一页是沿 before 从窗口最旧端**连续**取的,
      // 登记进「已验证连续」区间后,后续满页的最新窗口同步才不会把用户一路翻出来的历史当成来源
      // 不明的缓存丢掉(#1210 review)。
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

  /**
   * 历史窗口空洞的自动补齐(见 `historyWindowGap.ts` 的文件头)。
   *
   * 缓存旧页 + 最新页拼接、断连期间漏收 push,都会让窗口出现"首段 + 尾段"的孤岛,中间几百行
   * 从未加载 —— 手机上看起来就是"中间掉了一大段"。这里在窗口就位后检测最靠尾部的一处跳变,
   * 先花一次 `limit=1` 探测确认服务端两行是否本来就相邻(正常的隔夜会话不该白翻页),确认有洞
   * 才沿 `before` 游标补齐。
   *
   * 后台跑、不阻塞首屏,也不写 `error` / `loadingEarlier`:补齐是静默自愈,失败时渲染层的
   * `HISTORY_GAP_SPLIT_MS` 守卫兜底(不谎报时长),用户仍可用「加载更早」自己往上翻。
   */
  /**
   * 本次访问考察过的空洞,按**结局**分三类 —— 它们的"遗忘条件"和"是否消耗额度"都不同,合成
   * 一个集合会同时踩两个坑(#1210 review):
   *
   *  - `contiguous`:探测确认服务端两行本来就相邻(隔夜等正常停顿)。这是**事实**,与连接状态
   *    无关,所以本次访问内永久跳过;但它一个请求的翻页都没花,**不占额度** —— 否则窗口里
   *    只要有三处正常停顿,更早处的真实缺行就永远排不到探测。
   *  - `backfilled`:真的翻过页(covered / budget / exhausted)。跳过 + **占额度**,额度限制的
   *    正是"一次访问最多翻多少段历史"。
   *  - `failed`:请求异常(断线等)。跳过是为了防抖(messages 每变一次就重试会打成请求风暴),
   *    但**绑在连接代上**:`connectionEpoch` 变化即清空,重连后同一处可以再试。不占额度。
   *    `cancelled` 也归这里 —— 会话切走 / 锚点行被 /clear、rewind 拿掉,都属于"这次没做成"。
   *
   * 检测的跳过表是三者的并集;额度只看 `backfilled`。
   */
  const backfillGapStateRef = useRef<{
    sid: string;
    epoch: number;
    contiguous: Set<string>;
    backfilled: Set<string>;
    failed: Set<string>;
  } | null>(null);
  /**
   * 飞行中的那一轮补齐:会话 id + **单调递增的运行序号**。
   *
   * 为什么必须有 seq、且一切判据都对着它比:所有"当前状态是否仍等于启动时状态"的判据都不可靠,
   * 因为会话 id 会**摆回来** —— A 的补齐在飞时切到 B 再快速切回 A,`sessionId === 'A'` 会重新
   * 成立,于是旧那一轮的取消被撤销、effect 又放行一轮新的 A,同一会话并发翻页;旧轮收尾时还会
   * 按 sid 把新轮的飞行标记误清,继续放行更多轮(#1210 review 的 P1)。seq 只增不减,"我还是不是
   * 本会话最新那一轮"是单调判据,撤销不了。
   *
   * 用 state 而不是 ref 的理由不变:ref 在 `finally` 里改写不触发重渲染,那样本次访问里就不会
   * 再检测下一处空洞,要等新消息或重开会话。互斥仍只按 `sid` 判 —— 别的会话残留的那一轮不连坐
   * 当前会话(它自己会在下一次 isCancelled 上收手)。
   */
  const [backfillInFlightRun, setBackfillInFlightRun] = useState<{ sid: string; seq: number } | null>(null);
  useEffect(() => {
    if (isScheduleDetail) return;
    if (!deviceId || !sessionId) return;
    // 同步门槛必须按 **session + 连接代** 判定,不能用 lastSyncedAt:屏实例复用、原地从会话 A
    // 切到有缓存消息的 B 时,lastSyncedAt 仍是 A 留下的非空值,补齐会在 B 的 listMessages 对账
    // 完成前就基于旧缓存快照动手 —— 而空洞 key 在请求前已记为已考察,那一处从此不再重试
    // (#1210 review)。readAckSyncedKey 正是「本会话在当前连接代完成过整窗同步」这个判据的
    // 既有单一来源(见它的声明处),这里直接复用。
    if (historyView.snapshot.ready) return;
    if (readAckSyncedKey !== `${sessionId}:${connectionEpoch}`) return;
    // 与「加载更早」互斥:两者都按 before 游标翻页,同时跑只会让窗口反复 merge、白拉页。
    // 飞行判定只挡**同一会话**,别的会话残留的那一轮不连坐(见 backfillInFlightRun)。
    if (loading || loadingEarlier || backfillInFlightRun?.sid === sessionId) return;
    // 换会话时整体重置;同一会话内换了连接代只清 failed —— 断线那次不该把这处空洞永久钉死,
    // 重连并重新同步后要能再试(#1210 review)。contiguous / backfilled 是与连接无关的结论,
    // 重连后不必重来。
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
    // 跳过表是三类的并集:contiguous 那种"不 merge、跳变留在窗口里"的结局若不跳过,检测会永远
    // 返回同一处,更早处的真实缺行进不了探测。
    const consideredKeys = new Set<string>([
      ...gapState.contiguous,
      ...gapState.backfilled,
      ...gapState.failed,
    ]);
    // 两道闸各管一件事,都不能省(常量注释里有完整理由):
    //  - 翻页额度只算真花了翻页请求的结局 —— 正常停顿不该把它吃光,否则更早的真实缺行排不到;
    //  - 考察总闸管住探测本身 —— 跨数百天的会话可能有上百处正常停顿,只有翻页额度的话会串行
    //    发出上百次 limit=1 探测。
    if (gapState.backfilled.size >= HISTORY_BACKFILL_MAX_GAPS_PER_VISIT) return;
    if (consideredKeys.size >= HISTORY_GAP_MAX_CONSIDERED_PER_VISIT) return;
    const gap = findHistoryWindowGap(latestMessagesRef.current, consideredKeys);
    if (!gap) return;
    const gapKey = historyWindowGapKey(gap);
    const sessionIdAtStart = sessionId;
    const epochAtStart = connectionEpoch;
    const messageAuthority = remoteSessionStore.captureSessionMessageAuthority(sessionIdAtStart);
    if (!remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)) return;
    // 本轮的身份:单调序号。启动即成为"最新一轮",此前还在飞的那一轮由此自我作废。
    const runSeq = backfillRunSeqRef.current + 1;
    backfillRunSeqRef.current = runSeq;
    backfillLatestRunSeqRef.current = runSeq;
    setBackfillInFlightRun({ sid: sessionIdAtStart, seq: runSeq });
    void backfillHistoryWindowGap(gap, {
      listPage: async (before, limit) => {
        const page = await listMessagesWithPayloadRetry(
          (retryLimit) => maker.listMessages(sessionIdAtStart, { limit: retryLimit, before }),
          // 探测页只要一行,不能沿用默认阶梯(它从 80 起降,第一枪就是满页,探测的成本优势没了);
          // 翻页页照常走默认阶梯,帧超限时要能降级重试,否则大 tool 输出的会话一枪就 failed。
          limit === HISTORY_GAP_PROBE_LIMIT ? [HISTORY_GAP_PROBE_LIMIT] : undefined,
        );
        return Array.isArray(page.messages) ? page.messages : [];
      },
      merge: (rows) => {
        if (rows.length > 0) {
          remoteSessionStore.mergeMessages(sessionIdAtStart, rows, { authority: messageAuthority });
        }
      },
      // 两个收手条件:
      //  - **我不再是最新那一轮** —— 屏幕已经为别的会话(或切回来后的同一会话)起了新的一轮。
      //    判据必须是单调的 seq,不能比"当前会话 id 是否仍等于启动时的":会话切走再切回时后者会
      //    重新成立,取消被撤销、同一会话并发翻页(#1210 review 的 P1)。
      //  - 空洞较新一侧那行已不在窗口里 —— /clear、rewind 或整窗替换把它拿掉了,继续 merge 会
      //    把刚被移除的历史(甚至 clearedAt 之前的消息)塞回窗口。锚点没了就等于这处空洞不存在了。
      isCancelled: () => backfillLatestRunSeqRef.current !== runSeq
        || !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)
        || !remoteSessionStore.getMessages(sessionIdAtStart).some((row) => row.id === gap.newerId),
    }).then((outcome) => {
      // 按结局归类(容器的三类语义见 backfillGapStateRef 的注释)。归类发生在**收尾**而不是发起
      // 前:发起期间的重入由飞行标记挡住,不需要预先占位。切会话 / 换连接代之后落地的旧结局
      // 一律丢弃 —— 它属于上一个容器,写进新容器会污染当前会话的判断。
      // 已被新一轮取代的旧轮不写结论:它看到的窗口已经不是当前的了。
      if (
        backfillLatestRunSeqRef.current !== runSeq
        || !remoteSessionStore.isSessionMessageAuthorityCurrent(messageAuthority)
      ) return;
      const state = backfillGapStateRef.current;
      if (!state || state.sid !== sessionIdAtStart || state.epoch !== epochAtStart) return;
      // cancelled 刻意**不记**:它的两个触发条件本身就不会招来立刻重试 —— 会话切走时当前会话
      // 的检测看的是另一个窗口,回到这个会话时理应重新考察;锚点行被 /clear、rewind 拿掉时那处
      // 跳变也随之消失,检测不会再返回它。记下来只会让"切走再回来"白白丢掉一次自愈机会。
      if (outcome === 'contiguous') state.contiguous.add(gapKey);
      else if (outcome === 'failed') state.failed.add(gapKey);
      else if (outcome !== 'cancelled') state.backfilled.add(gapKey);
    }).finally(() => {
      // 按 **seq** 精确匹配再清:切会话(甚至切回同一会话)后可能已经起了新的一轮,按 sid 比会把
      // 新轮的标记误清、于是又放行一轮,越滚越多(#1210 review 的 P1)。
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

  const canUseSideChats = !!currentSession && !sessionManagedByHost && !currentSession.remoteHostId
    && !isSharedTaskPeer(deviceId) && !['bot', 'review'].includes(currentSession.source ?? '')
    && !currentSession.pendingLocalCreation;
  const readSideChatDraftIds = useCallback(
    (hostIds?: ReadonlySet<string>) => readPendingSideChatIds(deviceId, sessionId, hostIds),
    [deviceId, sessionId],
  );
  const sideChatCount = useSideChatCount({ deviceId, sessionId, maker, owner: outboxOwner,
    enabled: !creationBlocksReads && canUseSideChats && currentSession?.source !== 'side-chat',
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
  const useSideChatPickerFallback = !remoteHistoryAvailable || (!sideChatSummaryAvailable && sideChatCount > 0);
  const openSideChat = useCallback((row: RemoteSession) => {
    if (!messageScreenFocusedRef.current || !isMobileAuthOwnerCurrent(outboxOwner)) return;
    // Native dismissal can finish after the fork. Never put its stale preview
    // back over the acknowledged child or its retry state.
    const cached = row.pendingLocalCreation && remoteSessionStore.getSessions().find(s => s.id === row.id
      && (s.deviceLinkDeviceId === deviceId || s.canonicalDeviceId === deviceId));
    if (!cached) remoteSessionStore.upsertDeviceSession(deviceId, deviceName, row);
    Keyboard.dismiss();
    openCollabSession(row.id, undefined, row.pendingLocalCreation);
  }, [deviceId, deviceName, openCollabSession, outboxOwner]);
  const createSideChat = useCallback(async (quoteText?: string, draft?: ComposerDocument, pickerParent?: RemoteSession): Promise<RemoteSession | null> => {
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
  }, [canUseSideChats, capabilities?.supportsSideChatChildId, cleanupDiscardedSideChat, currentSession, deviceId, deviceName, maker, sessionId, sideChatParent, t]);
  const readSideChatDrafts = useCallback((parent: RemoteSession, hostIds: ReadonlySet<string>) =>
    readPendingSideChats(parent, deviceId, hostIds), [deviceId]);
  const askInSideChat = useCallback((text?: string) => {
    void createSideChat(text).then((child) => {
      if (child && messageScreenFocusedRef.current) openSideChat(child);
    });
  }, [createSideChat, openSideChat]);
  const sideChatMenuTargetRef = useRef({
    canUseSideChats,
    usePickerFallback: useSideChatPickerFallback,
    session: currentSession,
    askInSideChat,
  });
  sideChatMenuTargetRef.current = {
    canUseSideChats,
    usePickerFallback: useSideChatPickerFallback,
    session: currentSession,
    askInSideChat,
  };
  const handleSessionMenuClosed = useCallback(() => {
    const question = pendingQuestionJump.current;
    pendingQuestionJump.current = null;
    if (question && question.sessionId === sessionId && question.deviceId === deviceId) {
      jumpToMessage(question.clientId);
    }
    const action = consumePendingSideChatMenuAction(sideChatMenuPendingRef.current, sideChatMenuTargetRef.current);
    if (action === 'create') {
      sideChatMenuTargetRef.current.askInSideChat();
    } else if (action === 'picker') {
      setSideChatsOpen(true);
    }
    if (sessionSearchPendingOpen) {
      setSessionSearchPendingOpen(false);
      setSearchOpen(true);
    }
  }, [sessionSearchPendingOpen, deviceId, sessionId, jumpToMessage]);
  const selectSlashCommand = useCallback((command: MobileSlashCommand) => {
    // 点选 agent-skill 时记录名字+会话 id:palette 关闭后 slashCommands 被清,发送侧
    // 凭此 ref 识别「用户明确选中的 skill」;sid 绑定防止切换会话后旧点选残留。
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
  const startVoiceRecording = useCallback(async () => {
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
    // 开始语音输入和打字一样，是要发消息的信号。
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
    // The controller THIS startup created. Stale-teardown paths must only touch
    // this one: by the time a superseded continuation resumes, the shared ref
    // may already point at a newer session's live recording. Read through the
    // function where TS cannot see the assignment inside startController.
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
      // The capture backend owns audio-session configuration and teardown.
      // Screen-level Expo mode changes also affect remote desktop PiP.
      // Open the device link in the background: voice dictation writes into the
      // local composer via the cloud ASR proxy and does not need the mobile↔desktop
      // link (only submitting the composed message later does). Awaiting it used
      // to add 0.6–4.4s before the mic could open.
      void openLink(deviceId).catch(() => undefined);
      // Claim the connection prewarmed at pressIn (if any): its credential is
      // already resolved and its ASR WebSocket already connecting, so the
      // handshake overlaps the press gesture instead of following it.
      // 词典快照拉取不进 await:它只影响润色提示的丰富度,拉不到(桌面离线、老版本
      // 被控端)就用上次缓存,绝不为它推迟开麦。本次拉到的内容供下一次润色使用。
      void refreshMobileVoiceDictionary(deviceId, () => maker.getVoiceDictionary());
      const prewarmedVoice = await (takePrewarmedMobileVoiceAsr(deviceId) ?? Promise.resolve(null));
      // 语音历史与词典快照只丰富润色提示,润色请求在开麦之后才构建:本地存储读取
      // 放后台,不再挡在开麦之前;读失败同样不影响录音。
      let localVoiceInputHistory: readonly string[] | undefined;
      void getMobileVoiceInputHistoryForHost(deviceId, prewarmedVoice?.credential.settings?.voiceInputHistory)
        .then((history) => { localVoiceInputHistory = history; }, () => undefined);
      void hydrateMobileVoiceDictionary(deviceId).catch(() => undefined);
      claimedPrewarm = prewarmedVoice;
      const credential = prewarmedVoice?.credential
        ?? createMobileCindyVoiceCredential(deviceId);
      // 官方托管路径:ASR/refine 都经 voice-server 一次性票据,润色 provider
      // 固定 'auto'(服务端 failover)。
      const voiceContext = prewarmedVoice
        ? prewarmedVoice.voiceContext
        : new MobileCindyVoiceRunContext(
          () => auth.getAccessToken(),
          () => auth.refreshAccessToken(),
          auth.apiFetch,
          credential.settings?.language,
          CINDY_MANAGED_REFINER_PROVIDER,
        );
      const audioGate = createMobileSpeakerGate(() => {
        if (voiceStartupSeqRef.current === startupSeq) showVoiceSpeakerFiltered();
      });
      if (voiceStartupSeqRef.current !== startupSeq) {
        // This run never opened the microphone; release only its claimed ASR.
        void prewarmedVoice?.asr.stop().catch(() => undefined);
        return;
      }
      const startController = async () => {
        const initialDraft = draftRef.current;
        const initialDocument = composerDocumentRef.current;
        const input = composerInputRef.current;
        const initialSelection = input?.getSelection(initialDraft)
          ?? { start: initialDraft.length, end: initialDraft.length };
        const controller = createMobileVoiceControllerSession({
          credential,
          // "Recognize my voice": undefined unless enabled, enrolled and the models are on disk.
          audioGate,
          requestedAt,
          ...(prewarmedVoice ? { asr: prewarmedVoice.asr } : {}),
          connectionProvider: (providerId: string) => voiceContext.createAsrConnection(providerId),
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
            writeVoiceDraft({ draft: text, initialDocument, initialSelection, insertionEnd: selection?.end, replacement });
          },
          onStateChanged: (next) => {
            // 旧 controller 的取消可晚于新启动完成,只允许本次启动交接 UI 状态。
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
          // No start cue on mobile: playing a cue via expo-audio during capture
          // re-activates the AVAudioSession and stalls the record tap (see
          // mobileVoiceCue.ts). Only the end cue, which plays after capture
          // stops, is wired.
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
        // Unmounted while controller.start() was in flight: tear down the run
        // that just came up on a dead screen (mic + claimed ASR connection).
        // Only touch the controller THIS startup created — the shared ref may
        // already belong to a newer session's recording.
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
      // A claimed prewarmed connection may not have reached the controller yet
      // (e.g. session construction threw); closing it again after the
      // controller's own teardown is harmless — provider stop is idempotent.
      void claimedPrewarm?.asr.stop().catch(() => undefined);
      if (
        startupSeq === null
        && permissionRequestSeq !== null
        && voicePermissionRequestSeqRef.current !== permissionRequestSeq
      ) return;
      if (startupSeq !== null && voiceStartupSeqRef.current !== startupSeq) {
        // Superseded: tear down only what THIS startup created; the shared ref
        // may already belong to a newer session's recording.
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
    }
  }, [clearVoiceSpeakerFiltered, deviceId, failedVoiceRetry, openLink, prewarmAgentOnTyping, renderItems, showVoiceSpeakerFiltered, t, voiceIsProcessing, voiceState, writeVoiceDraft]);

  const cancelVoiceForAppBackground = useCallback(() => {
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
      // pressIn may have opened a speculative ASR connection without creating
      // a controller yet; backgrounding must not leave that parked connection.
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
      // iOS permission sheets and Control Center can briefly report `inactive`.
      // Android permission sheets can report `background`, but permission
      // resolution has not claimed audio resources and must survive that event.
      if (nextState !== 'background') return;
      cancelVoiceForAppBackground();
    });
    return () => subscription.remove();
  }, [cancelVoiceForAppBackground]);

  // 手势被系统/滚动终止时的撤销:比 app 后台版多一步——同时作废还开着的麦克风
  // 权限请求。后台版必须让权限弹窗存活(见上方 AppState 注释:权限弹窗会短暂
  // 触发 background),手势取消恰相反:首次使用时按下即录会先弹权限,此时
  // startupInFlight/controller 都还是 false,只作废预热不够——权限批准归来后
  // 启动会继续、麦克风开录,而那次按下早已被取消(review P1)。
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
      // Supersede any in-flight startup so its post-await re-checks tear down
      // the resources it acquired for this now-dead screen.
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
      // 语音结束 hold 属于上一个会话的输入现场;切会话时连同迁移基点一并复位,
      // 被 cancel 的 run 迟到的状态回调不会在新会话上误布防。
      // 不依赖旧 controller 的迟到 done 回调来复位新页面。
      setVoiceState('idle');
      setComposerVoiceHoldArmed(false);
      voiceCaretPlacementSeqRef.current += 1;
      setVoiceCaretPlacementPending(false);
      if (controller) void controller.cancel().catch(() => undefined);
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
      // stop() can deliver an empty final transcript through onDraftChanged before
      // resolving. Capture the rich document first so quote/reference atoms survive.
      const documentBeforeStop = composerDocumentRef.current;
      const inputBeforeStop = composerInputRef.current;
      const latestDraft = await controller.stop();
      setVoiceState('done');
      // chat-text-quote:纯引用(无转写文字、无附件)也要发出去——发送按钮在
      // quote-only 时可见,漏了引用会变成「点发送只停了录音、消息没发」。
      const latestDocument = latestDraft.trim()
        ? reconcileComposerProjectedText(composerDocumentRef.current, latestDraft)
        : documentBeforeStop;
      // Keep the caret after the inserted text. The keyboard opens only when the
      // user stopped dictation by tapping the input (same as the new-task page).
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
    }
  }, [attachments.length, t, voiceState]);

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
      const input = composerInputRef.current;
      const initialSelection = input?.getSelection(initialDraft)
        ?? { start: initialDraft.length, end: initialDraft.length };
      const latestDraft = await replayMobileVoiceAudio({
        audio: retained,
        signal: retryAbort.signal,
        credential,
        requestedAt: Date.now(),
        connectionProvider: (providerId: string) => voiceContext.createAsrConnection(providerId),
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
          writeVoiceDraft({ draft: text, initialDocument, initialSelection, insertionEnd: selection?.end, replacement });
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
    }
  }, [auth, clearVoiceSpeakerFiltered, deviceId, failedVoiceRetry, renderItems, setVoiceState, voiceIsProcessing, voiceState, writeVoiceDraft]);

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

  const toggleVoiceRecording = useCallback(() => {
    if (voiceRecordingActiveRef.current || voiceState === 'listening') {
      void finishVoiceRecording();
      return;
    }
    if (voiceState === 'idle' || voiceState === 'done' || voiceState === 'error') {
      void startVoiceRecording();
    }
  }, [finishVoiceRecording, startVoiceRecording, voiceState]);

  // Touch-down of the mic button = start recording (desktop pointerdown 同款,
  // 2026-07-27 定案):按下瞬间起录,开头一个字不丢;松手 <320ms 视为「点击开始」
  // (录音继续),≥320ms(onLongPress 成立)后松手走停止/拖发。预热(audio session
  // + ASR connect)仍在最前,与启动重叠。Skipped when the tap will stop the
  // current recording rather than start a new one.
  const handleVoiceButtonPressIn = useCallback(() => {
    voiceStartedOnPressInRef.current = false;
    if (voiceIsProcessing) return;
    if (voiceRecordingActiveRef.current || voiceState === 'listening') return;
    if (!deviceId || !isMobileRealtimeAudioAvailable()) return;
    warmMobileSpeakerFilter();
    // 托管预热:凭登录态提前拿 voice-server 票据并开 ASR WebSocket。
    prewarmMobileVoiceStart(deviceId, {
      getAccessToken: () => auth.getAccessToken(),
      refreshAccessToken: () => auth.refreshAccessToken(),
      apiFetch: auth.apiFetch,
    });
    // 启动已在途/停止在途时不重复发起,也不把这次按下标成「已起录」——
    // 否则松手的 onPress 会被吞掉,用户失去 toggle 能力。
    if (voiceStartupInFlightRef.current || voiceStopInFlightRef.current) return;
    voiceStartedOnPressInRef.current = true;
    const pendingSeq = ++voiceStartPendingSeqRef.current;
    setVoiceStartPending(true);
    void startVoiceRecording()
      .catch(() => undefined)
      .finally(() => {
        // start() 可早于首段 PCM 返回。已有录音时由 setVoiceState 接续胶囊,
        // 只有未起录的取消/失败才在这里收回,避免 pending → idle → listening 闪烁。
        if (voiceRecordingActiveRef.current) return;
        // 只收自己世代的 pending:切会话后旧启动的收尾不能塌掉新录音的胶囊。
        if (voiceStartPendingSeqRef.current === pendingSeq) setVoiceStartPending(false);
      });
  }, [deviceId, startVoiceRecording, voiceIsProcessing, voiceState]);

  // 掌机模式:长按手柄语音键 = 按住麦克风说话;松手停止,文字留在输入框里,不自动发送。
  // 与触屏长按同一条起录/收尾路径,启动未完成就松手时由 voiceStopAfterStartRef 在起录后收尾。
  useHandheldVoiceKey({
    start: () => {
      voiceSuppressNextPressRef.current = false;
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
    // 已上传中转区的对象移除时 best-effort 回收,避免未发送附件在 OSS 留孤儿(codex review #504)。
    const removed = attachments.find((item) => item.id === id);
    if (removed) discardMobileUploadedAttachment(removed, { getToken: () => auth.getAccessToken() });
    // ref 与 setState 同步镜像(与本文件其它 ref 改动点一致):再编辑替换在
    // onUploaded 里同步走「remove 旧 → append 新」,若只改 state,发送抢在下次
    // render 前读 ref 会把已被替换的旧附件连同新图一起发出(review P2)。
    attachmentsRef.current = attachmentsRef.current.filter((item) => item.id !== id);
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentPreviews((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    // 同步清掉指向该附件的相册映射:悬空的 asset.id → attachment.id 会让同一张图
    // 在面板里第一次点选被「已附加」分支吞掉(只删映射不入待选)。
    setMediaAssetAttachments((current) => {
      const entries = Object.entries(current).filter(([, attachmentId]) => attachmentId !== id);
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
    // 标注附件退场时同步清「矢量笔迹 + 原图副本」的再编辑真相。
    composerAnnotationsRef.current?.forgetAttachment(id);
    releaseUploadedSources([id]);
    setAttachmentError(null);
  }, [attachments, auth]);

  // 圈点标注(聊天 lightbox 发送到对话 / 托盘再编辑)与附件管线的接线。
  const composerAnnotations = useComposerImageAnnotations({
    getAccessToken: () => auth.getAccessToken(),
    enqueueUploads,
    removeAttachment: removeRemoteFileAttachment,
    // pending 计数读 controller 同步真源(getPendingUploadCount)而非 React state:
    // 标注信箱串行 drain 的连续提交只隔 microtask,state commit(macrotask)来不及
    // 生效,读 state 会拿到「入队前」旧值绕过上限(review P1)。
    getRemainingAttachmentSlots: () =>
      MOBILE_MAX_ATTACHMENTS - attachmentsRef.current.length - getPendingUploadCount(),
    getAttachment: (attachmentId) => attachmentsRef.current.find((item) => item.id === attachmentId),
  });
  composerAnnotationsRef.current = composerAnnotations;

  const requestMessageListFollowLatest = useCallback(() => {
    setMessageListFollowLatestRequestKey((key) => key + 1);
  }, []);

  // 拖拽调高进行中 composer 每帧变高，onLayout 也每帧触发；此时冻结 state 更新
  // 避免整页 re-render 风暴，只记录最后一次高度，松手后一次性补同步。
  const handleBottomOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height);
    if (composerResizeDraggingRef.current) {
      pendingBottomOverlayHeightRef.current = nextHeight;
      return;
    }
    pendingBottomOverlayHeightRef.current = null;
    setBottomOverlayContentHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) > 1 ? nextHeight : currentHeight
    );
  }, []);

  const handleComposerInputTopLayout = useCallback((event: LayoutChangeEvent) => {
    const nextTop = Math.floor(event.nativeEvent.layout.y);
    setComposerInputTop((currentTop) =>
        Math.abs(currentTop - nextTop) > 1 ? nextTop : currentTop);
  }, []);

  const handleComposerDragActiveChange = useCallback((active: boolean) => {
    composerResizeDraggingRef.current = active;
    if (active) return;
    const pendingHeight = pendingBottomOverlayHeightRef.current;
    if (pendingHeight === null) return;
    pendingBottomOverlayHeightRef.current = null;
    setBottomOverlayContentHeight((height) => Math.abs(height - pendingHeight) > 1 ? pendingHeight : height);
  }, []);

  // 顶部 chrome(半透明工具栏)是绝对定位浮层:量出实高喂给消息列表做顶部让位
  // (滚到历史最顶端时第一条消息不被工具栏盖住),与 bottomOverlayHeight 同款模式。
  const handleTopOverlayLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.ceil(event.nativeEvent.layout.height);
    setTopOverlayHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) > 1 ? nextHeight : currentHeight
    );
  }, []);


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
        targetSessionId, fresh, expectedAuthorityEpoch, queryRemoteEpoch, accepted ? clientId : undefined,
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
  const { retryOutboxItem: retryStoredOutboxItem, removeOutboxItem } = usePendingOutboxActions({
    deviceId, deviceName, sessionId, router, outboxSessionAliveRef,
    setError, setQueueSelectedClientId, t,
    onDeletedUncreatedSession: deferredGoBackOneLevel,
  });
  const retryOutboxItem = useCallback((clientId: string) => {
    const task = getNewSessionCreationTask(sessionId);
    if (task?.enteredWithAttachments && task.deviceId === deviceId && task.firstMessageClientId === clientId) {
      retryNewSessionCreation(sessionId);
    } else retryStoredOutboxItem(clientId);
  }, [sessionId, deviceId, retryStoredOutboxItem]);
  const outboxLeftVersion = useSyncExternalStore(subscribeOutboxLeftInBackground, getOutboxLeftInBackgroundVersion);
  const outboxDisplayItems = useMemo(() => {
    const head = taskOutboxRecords.findIndex((record) => !isDurableOutboxHandedOff(record));
    const entry = creationTask?.enteredWithAttachments && creationTask.deviceId === deviceId ? creationTask : null;
    const items = taskOutboxRecords.map((record, index) => {
      const item = outboxItems[index]!;
      const first = entry?.firstMessageClientId === item.clientId;
      const timelineAnchor = record.timelineAnchor
        ?? (record.creation ? { firstInSession: true as const } : undefined);
      const ownedByCreationNotice = first
        ? entry.status === 'create-failed'
        : !entry && record.state === 'failed' && hasUncreatedHostSession(record);
      return { ...outboxDisplayItem(first ? { ...item,
        phase: entry.status === 'create-failed' ? 'failed' : 'uploading', enqueueError: entry.error } : item),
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
    return items;
  }, [taskOutboxRecords, outboxItems, outboxLeftVersion, creationTask, deviceId]);

  // Legacy creation tasks have no app-owned first record. Never downgrade durable follow-ups
  // into the old ephemeral draft recovery; new creation tasks use the branch above.
  const takeOutboxForSession = (
    targetSessionId: string, _uploads: 'release-to-tray' | 'cancel',
  ): { items: MobileOutboxItem[]; cancelledUploadCount: number } => {
    if (getCurrentMobileOutboxRecords().some((r) => r.item.sessionId === targetSessionId && r.deviceId === deviceId)) {
      throw new Error(t('session.outbox.restoreFailed'));
    }
    return { items: [], cancelledUploadCount: 0 };
  };

  // 待发送气泡(排队 / 落定 / 本地 outbox)作为消息流末尾的渲染项。
  //
  // 它们过去挂在列表 footer,消息回流时要跨 footer↔data 搬家:位置从「footer 落点」跳到
  // 「列表末项」,空会话时还会被撑满高度的居中同步占位顶到屏幕中间——用户看到的就是
  // 「气泡在中间 → 消失 → 在底部重新出现」。进 data 后与正式消息同容器、同 key,回流即
  // 原地变实(见 pendingSendItems.ts)。只喂给消息列表,不进 renderItems——搜索 / 相册 /
  // diff 计数只认已落库的消息。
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
  const pendingSendItems = useMemo(
    () => {
      // Also prune when the last live message leaves and the capture loop below is empty.
      pruneSentMessageImagePreviews(sentImagePreviewsRef.current, sessionId, livePendingSendClientIds, liveImagePreviewClientIdsRef.current);
      liveImagePreviewClientIdsRef.current = livePendingSendClientIds;
      // Reopened failed/in-flight rows do not trigger the dispatch observer. Seed their
      // slot identities before rendering, then let the authoritative queue override edits.
      for (const item of outboxItems) {
        rememberOutboxImagePreviews(sentImagePreviewsRef.current, sessionId, item, livePendingSendClientIds);
      }
      // Remote/reopened queues have no local send snapshot. Remember identities without
      // fetching pixels so formal history can inherit their open viewer pages too.
      // The authoritative queue wins over a stale settling copy of the same message.
      for (const item of [...settlingItemsForRender, ...inputProjection.pendingQueue,
        ...(inputProjection.unsentInputs ?? []).map(({ item }) => item)]) {
        rememberSentAttachmentPreviews(item.clientId, item.files ?? [], () => null);
      }
      const presentationByClientId = new Map<
        string,
        { actions: MobilePendingSendActions; hint: string | null }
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
        editingClientId: queueEditing?.clientId ?? null,
        steeringClientIds: new Set(inputProjection.steeringQueueClientIds),
        presentationByClientId,
        getImagePreview: getSentImagePreview,
        outboxWaitingFor,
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
      settlingItemsForRender,
    ],
  );
  const messageListItems = useMemo(
    () => mergePendingSendItems(timelineItems, pendingSendItems, optimisticClientIds),
    [timelineItems, pendingSendItems, optimisticClientIds],
  );
  // Receipt and execution are separate facts. Keep the host's interaction,
  // recovery and reconnect presentation ahead of this local hint; do not let
  // a previous turn's unread terminal activity hide preparation for a new send.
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
  const preparationLabel = preparationKey ? t(preparationKey) : null;
  const canLoadEarlierHistory = (historyView.snapshot.ready ? historyView.snapshot.hasMore : hasOlderMessages && messages.length > 0)
    && !isScheduleDetail;
  // A window of only hidden rows (a teammate's scheduled prompts) renders nothing and cannot scroll back:
  // page older history until something shows. See hiddenHistoryChase.ts.
  const chasingHiddenHistory = useHiddenHistoryChase({
    scope: `${auth.accountGeneration}:${deviceId}:${sessionId}`,
    enabled: appStateActive && remoteHistoryAvailable && !isScheduleDetail,
    visibleCount: messageListItems.length,
    canLoadEarlier: canLoadEarlierHistory,
    loading: historyView.snapshot.ready ? historyView.snapshot.loading : loading || loadingEarlier,
    cursor: historyView.snapshot.ready ? historyView.snapshot.nextCursor : oldestLoadedMessageCursor,
  }, () => { void loadEarlierMessages(); });
  // Task links and notifications carry no teammate resource; the cached roster row supplies name and avatar.
  const companionDisplay = useCompanionDisplayResource(deviceId, sessionId, companionResource, companionChat);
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
  const routeCompanionSettings = readRouteParam(params.companionSettings);
  const openedCompanionSettings = useRef('');
  useEffect(() => {
    // Once per arrival: the param stays on the route while the user moves on.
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
  const handleStartCompanionVoiceCall = useCallback(() => {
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
  }, [
    companionChat,
    companionDisplay?.ref.id,
    companionName,
    currentSession?.title,
    deviceId,
    deviceName,
    isVoiceCallActiveElsewhere,
    sessionId,
    t,
  ]);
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
  // One portrait for replies and the composer status. Keyed by the avatar's fields, not the
  // resource object, so unrelated resource refreshes do not re-render every reply row.
  const companionPortrait = useCallback((size: number) => companionAvatarData
    ? (
        <RemoteCompanionAvatar avatar={companionAvatarData} deviceId={deviceId} name={companionName}
      online={companionAvatarOnline} size={size} framed />
      ) : undefined,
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
  // Plugin invocations only depend on user / tool rows. `projectedMessages` is a new array on every
  // streaming flush, so narrow it to those rows (keeping legacy pairing boundaries) and keep the
  // previous array while they are the same objects; otherwise every flush re-pairs tool results
  // and re-stringifies their content.
  const pluginSourceMessages = useStableValue(
    useMemo(() => companionChat ? companionPluginSourceMessages(projectedMessages) : EMPTY_PLUGIN_SOURCE_MESSAGES,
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
  // Hiding progress can change visible rows without changing the underlying stream structure.
  const companionItemsStructureKey = companionChat ? messageListItems.map((item) => item.key).join('\u0000') : null;
  const messageListStructureKey = useMemo(
    () => ({}),
    [pendingSendItems, renderItemsStructureKey, optimisticClientIds, companionItemsStructureKey],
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
    );
  }, [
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
  // 分享图与聊天气泡共用「我的消息气泡颜色」;按偏好 memo,避免每次渲染换新对象重排分享图。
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
  // File context and rich-answer memory must agree even when no workdir/device exists.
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
    setConversationShareBusy(false);
    shareSelectionStore.exit();
  }, [shareImages.cancel]);
  const exportConversationSharePng = useCallback(async () => {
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
          html: buildConversationShareHtml({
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
  }, [shareImages.prepare, allShareableIds, conversationShareColors, conversationShareWidth, mode, shareCharacterSrc, shareLogoSrc]);
  const shareSelectedConversation = useCallback(async () => {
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
    setConversationShareBusy(true);
    try {
      // 成功分享的 PNG 要保留给系统扩展读取；回收更早的产物，限制 cache
      // 目录增长，并不触碰本次尚未生成的文件。
      await cleanupConversationSharePngTemps();
      if (!isShareOperationActive()) return;
      const base64 = await exportConversationSharePng();
      if (!isShareOperationActive()) return;
      localUri = await writeConversationSharePngTemp(base64);
      if (!isShareOperationActive()) return;
      if (!localUri) throw new Error(t('session.screen.shareNoLocalImage'));
      const sharing = await import('expo-sharing');
      if (!isShareOperationActive()) return;
      // 系统面板的 Promise 在关闭后才返回，交接时就收起选择栏。
      // expo-sharing 不区分取消与完成；只有打开失败才恢复原勾选。
      restoreShareSelection = shareSelectionStore.exitForShare();
      await sharing.shareAsync(localUri, { mimeType: 'image/png' });
      // shareAsync 成功后系统扩展仍可能读取该 URL；即使当前操作随即失活，
      // 也必须交给下一次有界清理，不能在 finally 中提前删除。
      shareCompleted = true;
    } catch (error) {
      if (shareOperationSeqRef.current !== operationSeq) return;
      if (restoreShareSelection ? !restoreShareSelection() : !isShareOperationActive()) return;
      console.warn('[conversation-share] failed to generate or open share image', error);
      Alert.alert(t('session.screen.shareFailedTitle'), t('session.screen.shareImageFailed'));
    } finally {
      // shareAsync 返回后，iOS 分享扩展仍可能继续读取该 URL。成功写入的文件留在
      // cache 目录交给下一次有界清理；失败、取消或中途失活则立即删除当前产物。
      if (!shareCompleted && localUri) await deleteConversationSharePngTemp(localUri);
      if (shareOperationSeqRef.current === operationSeq) setConversationShareBusy(false);
    }
  }, [conversationShareBusy, exportConversationSharePng, selectedShareMessages.length, shareSelectionActive, shareSelectionRevision, t]);
  async function send(options: {
    draftOverride?: string;
    documentOverride?: ComposerDocument;
    independentText?: string;
    /** 编辑消息提交流程内部的重发:绕过编辑入口与提交锁。 */
    messageEditResend?: boolean;
  } = {}) {
    const clickedAt = Date.now();
    const independent = options.independentText !== undefined;
    let messageAccepted = false;
    // 编辑提交进行中(回退 → 重发 → 恢复),拒绝其它发送,避免重复发送。
    if (messageEditSubmittingRef.current && !options.messageEditResend) return;
    // A committed outbox item may still own the draft shown during hydration.
    // Do not submit that snapshot before its durable handoff is reconciled.
    if (!composerDraftHydrated) return;
    if (
      !independent && voiceState === 'listening' &&
      options.draftOverride === undefined &&
      options.documentOverride === undefined
    ) {
      Keyboard.dismiss();
      await finishVoiceRecording({ sendAfterTranscribe: true });
      return;
    }
    // 编辑最后一条消息时,发送 = rewind + 重发(语音先收尾,转写结果进入编辑内容)。
    if (!independent && messageEditingRef.current) {
      await submitMessageEdit(options.documentOverride ?? (options.draftOverride === undefined
        ? undefined
        : reconcileComposerProjectedText(composerDocumentRef.current, options.draftOverride)));
      return;
    }
    if (sendInFlightRef.current || sending) return;
    sendInFlightRef.current = true;
    setSending(true);
    const messageWorkLease = remoteSessionStore.acquireSessionMessageWork(sessionId, true);
    const ownerAtSend = getMobileAuthOwner();
    let finishHandoff = !independent && !options.messageEditResend ? beginSendHandoff() : undefined;
    let keepScreenForFeedback = false;
    try {
    let visibleDocument: ComposerDocument | undefined;
    const inputAtSend = composerInputRef.current;
    if (!independent && options.documentOverride === undefined && options.draftOverride === undefined && !inputAtSend) {
      keepScreenForFeedback = true;
      Alert.alert(t('session.screen.operationFailed'), t('session.screen.inputSyncFailed'));
      return;
    }
    if (!independent && options.documentOverride === undefined && options.draftOverride === undefined && inputAtSend?.flushDocument) {
      const queueEditAtFlush = queueEditingRef.current;
      const flushScopeAlive = () => isMobileAuthOwnerCurrent(ownerAtSend)
        && outboxSessionAliveRef.current === sessionId && deviceIdRef.current === deviceId
        && composerInputRef.current === inputAtSend && queueEditingRef.current === queueEditAtFlush;
      try {
        visibleDocument = await inputAtSend.flushDocument(flushScopeAlive);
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
    if (!canUseComposer) {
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
    // 点击发送后先收起输入框与软键盘(与下拉收起同口径)，不等附件准备/上传或网络往返。
    // Android WebView 已在上方 flushDocument 捕获组字快照后再失焦，避免打断组字提交。
    const collapseComposerAfterSend = () => {
      setComposerVoiceHoldArmed(false);
      composerInputRef.current?.blur();
      Keyboard.dismiss();
    };
    const connectionDispatchBlockedAtSend = outboxConnectionBlockedNow();
    invalidateHistoryRecoveryNavigation();
    // 自动恢复中的 error 也是 outbox 的派发门；先清掉会让刚入队的消息在下一帧
    // 立刻撞回断链。真正恢复后的 load / connection epoch 会负责清理并唤醒 pump。
    if (!connectionDispatchBlockedAtSend) setError(null);
    const outboxEligible = !queueEditAtSendStart;
    // 伙伴私聊的待发引用随这条消息写进信封；送达交接后才撤下，失败时保留以便重发。
    const replyQuoteAtSend = outboxEligible && !independent ? (getPendingCompanionReplyQuote(pendingReplyScope) ?? undefined)
          : undefined;
    const uploadsInFlight = outboxEligible && !independent ? getPendingUploadCount() : 0;
    const willHaveAttachments = !independent && (attachmentsRef.current.length > 0 || uploadsInFlight > 0);
    // 编辑重发的是已捕获的原文,不再按命令解释(/side、/goal 等会改道并清空输入框);与桌面
    // 编辑重发直接 sendMessage 同口径。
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
    // Commands, queue edits and attachment preparation keep their own
    // cancellation semantics once the editor has supplied its authoritative text.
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
        // Consume only the submitted command; keep quotes and any newer input.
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
    // A known hidden model requires an explicit choice before consuming the draft or enqueueing.
    const sessionAtSend = readSessionRowNow() ?? currentSession;
    const blockedModel = canConfigureSessionModel && !earlyLocalCommand && !earlyDesktopCommand
      && blockedSessionModelAtSend(sessionAtSend, deviceId, composerDeviceProviders.retainedCatalog, composerDeviceProviders.pendingCatalog,
        remoteRetainedCatalog, remotePendingCatalog);
    if (blockedModel) {
      keepScreenForFeedback = true;
      setError(blockedModel.reason === 'hidden'
        ? t('session.common.modelHiddenReselect', { model: blockedModel.modelId }) : t('models.picker.loadingDefault'));
      // 与手动打开入口一致：面板按「待切换目标 / 当前任务引擎」浏览，才能把已关闭的
      // 原选模型认作当前选择并显示重选提示（#5580）。
      setModelSheetAgentKind(blockedModel.agent);
      setModelSheetOpen(true);
      sendInFlightRef.current = false;
      setSending(false);
      if (options.documentOverride) applyComposerDocument(options.documentOverride);
      else if (options.draftOverride !== undefined) setComposerDraft(options.draftOverride);
      return;
    }
    // 需要远端会话的命令在会话建成且可连接、身份已核对后执行。
    //
    // 命令走的是下方「豁免 outbox」的原路径:/context 直接向被控端取用量、/learn 直接
    // 打蒸馏管线。合成行此刻在被控端还不存在,执行的唯一结果是把草稿消费掉、再糊一张
    // 错误卡。排队也不成立——outbox 的派发动作是「enqueue 一条消息」,命令原样入队
    // agent 只会当普通文本忽略。所以挡住 + 明说:草稿此刻还没被乐观清空(清空在下面
    // 几行),原文留在输入框,连接恢复且任务就绪后可重试。纯本地卡不受影响(判据见
    // commandNeedsRemoteSession)。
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
    // 旧协议 Plan 依赖会话级 permissionMode，不能排在既有本地消息后，也不能在
    // 已知断线时托管给自动恢复。必须在乐观清空和任何 await 前拒绝，原草稿原位保留。
    if (legacyPlanRequiresLiveDispatch && (
      dispatchBlockedAtSend || outboxRef.current.length > 0
    )) {
      sendInFlightRef.current = false;
      setSending(false);
      return;
    }
    if (!independent && !options.messageEditResend) {
      collapseComposerAfterSend();
    }
    const useDurableOutbox = outboxEligible && !earlyLocalCommand && !earlyDesktopCommand && !legacyPlanRequiresLiveDispatch;
    if (!useDurableOutbox && finishHandoff) {
      if (finishHandoff()) return;
      finishHandoff = undefined;
    }
    const outboxClientId = useDurableOutbox ? createOutboxClientId() : undefined;
    const planModeAtSend = runtimeOptions?.planModeSupported === true
      ? (readSessionRowNow() ?? currentSession).planModeEnabled === true
      : undefined;
    // 上一轮已经结束、用户发下一条消息：供应商组里另一个账号的配额明显更该先用时，问要不要换过去
    // (provider-groups.md §6.2「任务进行中换号」，与电脑一致)。只把选择记到任务所在电脑，这条消息照常发出；
    // 前面还有没发出的消息、断线或正在回复时不问。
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
          // Both interactive prompts and auto-switch decisions wait on user input
          // or a remote host RPC. Release any active plain-text handoff hold before
          // waiting, without re-arming sends already released for attachments/placeholders.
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
      // 弹窗或远端换号请求期间离开了这个任务：草稿还没清空，留在原处，不发。
      if (leftBeforeRebalance || outboxSessionAliveRef.current !== sessionId || !isMobileAuthOwnerCurrent(ownerAtSend)) return;
      if (rearmAfterRebalance && !willHaveAttachments && !hasPastePlaceholders()) {
        finishHandoff = beginSendHandoff();
      }
    }
    if (!independent) {
      pendingSkillSelectionRef.current = null;
      dismissPromptRecommendation();
    }
    // 跟桌面一样在真人发送入口取消，不等历史同步或 outbox 回执。
    if (outboxEligible && !earlyLocalCommand && !earlyDesktopCommand) taskAutoArchive.cancelPending(sessionId);
    // 乐观第一拍:点发送立刻清空输入框并跟到底部,不等任何网络往返(enqueue 是
    // device-link 远程调用,弱网下数秒;文字已捕获进 text)。失败时若输入框仍为空
    // 则恢复原文——用户可能在 await 期间又打了字,不能覆盖。
    const documentBeforeSend = documentAtSend;
    // 本地命令只消费命令文本,不消费不可见的 quote atom。其它消息仍整份离开
    // composer。排队编辑不走命令分流,保存时按整条临时文档处理。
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
        // 同一失败可能经过内外两层 catch。只恢复一次，且不能接管已取消/切换的编辑。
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
        // 未清空时保留完整新编辑；已清空时合并提交快照与后续输入。两者都持久保存。
        applyComposerDocument(restoredDocument);
        return;
      }
      // 走持久化写回(setComposerDraft 而非 restoreComposerDraft):乐观清空那拍已把
      // 草稿库删除并打了 cleared 标,只回内存的话 remount 后草稿读到 null、原文丢失
      // (codex review R16)。restoreComposerDraft 的 persist:false 语义只适用于
      // 「从草稿库读出来回填」的初始化路径。
      if (composerDocumentsEqual(composerDocumentRef.current, documentAfterOptimisticClear)) {
        applyComposerDocument(documentBeforeSend);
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
      // 在线旧协议 Plan 的直发路径仍可能在 await 期间断线。用户若已继续输入，
      // 不能用旧草稿覆盖新草稿，也不能把旧消息静默丢掉；按发送顺序前置合并。
      const currentDocument = composerDocumentRef.current;
      const currentSerialized = serializeComposerDocument(currentDocument);
      const recovery = recoverOutboxItemsToComposerDraft([capturedDraftRecoveryItem()], {
        visibleText: composerDocumentProjectedText(currentDocument),
        encodedBody: currentSerialized.text,
        quotes: [],
        document: currentDocument,
      });
      applyComposerDocument(recovery.document);
    };
    let scopeExitDraftRecovered = false;
    const sendScopeStillAlive = () => outboxSessionAliveRef.current === sessionId;
    const recoverCapturedDraftForScopeExit = () => {
      if (independent || scopeExitDraftRecovered || !outboxEligible || useDurableOutbox) return;
      scopeExitDraftRecovered = true;
      // 乐观清空已持久删除 A 草稿；切到 B 后不能再读写共享 composer ref。
      // 直接按捕获的发送快照合并回 A 的草稿库，并保留 A 期间新输入的后续文字。
      restoreRecoverableItemsToDraft(sessionId, [capturedDraftRecoveryItem()]);
    };
    if (!independent && text && !useDurableOutbox
      && composerDocumentsEqual(composerDocumentRef.current, documentBeforeSend)) {
      applyComposerDocument(documentAfterOptimisticClear);
      directDraftCleared = true;
    }
    // A pasted message link is committed to the editor synchronously, while
    // its readable body is fetched from the source device asynchronously.
    // The optimistic clear above preserves the existing "tap sends this
    // snapshot" boundary; await the body on that captured document so a fast
    // send still carries semantic content without consuming later typing.
    const needsRemoteReferenceHydration = documentAtSend.nodes.some(
      (node) => node.type === 'session-link' && !!node.messageClientId && !node.agentText,
    );
    let rearmAfterReferenceHydration = false;
    if (needsRemoteReferenceHydration && finishHandoff) {
      rearmAfterReferenceHydration = true;
      if (finishHandoff()) return;
      finishHandoff = undefined;
    }
    const hydratedDocumentAtSend = await hydrateComposerMessageReferenceBodies(
      documentAtSend,
      resolvePastedSessionLinkLabel,
    );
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
    // 排队编辑保存的编辑态快照:下方 waitForPendingUploads 可能耗时数秒,期间用户
    // 可能点 × 放弃或切换编辑目标——等待结束后以快照与最新 ref 比对,不一致则中止
    // 保存,防止编辑文本被当成一条全新消息发出(PR#709 review P1)。
    requestMessageListFollowLatest();
    const useLocalOutbox = useDurableOutbox;
    if (useLocalOutbox) {
      try {
        // workingDir 校验只对「此刻就能派发」的消息前置:dialogue 会话的工作目录由
        // 被控端在创建时分配,合成行此刻本就为空,而 dispatchOutboxItem 会在真正派发
        // 时重读 store 拿权威值并自行校验。
        if (!dispatchBlockedAtSend && !currentSession.workingDir) {
          keepScreenForFeedback = true;
          setError(t('session.screen.missingWorkingDir'));
          restoreDraftAfterFailure();
          return;
        }
        // 粘贴占位窗口:任务尚未入队、无法划归——只等占位落定(兑现的同步段任务
        // 已入 controller;失败 / 超时 60s 兜底后同样放行,错误 toast 已由占位路径
        // 给出),不等上传本身。等待通常数百 ms(本机剪贴板),极端跨设备剪贴板由
        // 发送按钮转圈承载;等待期间 sendInFlightRef 挡住重入。
        if (!independent && hasPastePlaceholders()) {
          await waitForPastePlaceholdersSettled();
          if (!sendScopeStillAlive()) {
            recoverCapturedDraftForScopeExit();
            return;
          }
        }
        if (!isMobileAuthOwnerCurrent(ownerAtSend)) return;
        const handoff = independent ? null : await beginOutboxAttachmentHandoff();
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
            attachmentOrder: incomingShareSlotOrder([
              ...readyAttachments.map(
                  (attachment) => getUploadedSource(attachment.id)?.incomingShareOrder),
              ...pendingSources.map(({ source }) => source.incomingShareOrder),
            ]),
            claimedUploads: pendingSources.map(({ localId, source }) => ({ localId, failed: false, kind: source.kind, previewUri: source.uri })),
          });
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
          record = {
            version: 1, accountId: ownerAtSend.accountKey, deviceId, item,
            createdAt: clickedAt,
            ...(timelineAnchor ? { timelineAnchor } : {}),
            ...(readRouteParam(params.resourceKind) === 'bot' && readRouteParam(params.resourceCollectionId) && readRouteParam(params.resourceId)
              ? { resourceRef: { collectionId: readRouteParam(params.resourceCollectionId)!, kind: 'bot', id: readRouteParam(params.resourceId)! } } : {}),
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
          noteLocalSend(record.item.clientId);
          const finishBackgroundSend = status === 'online' && holdBackgroundConnection
            && isPendingPlainText(record)
            ? beginOutboxBackgroundSend(record, holdBackgroundConnection, beginBackgroundWork) : undefined;
          try {
            await mobileDurableOutbox.add(record);
          } catch (error) {
            finishBackgroundSend?.();
            throw error;
          }
          committed = true;
          messageAccepted = true;
          mobileDebugLog('debug', 'device-link', 'send saved on phone', {
            client: item.clientId.slice(-8), clickToSavedMs: Date.now() - clickedAt,
          });
          if (replyQuoteAtSend) clearSentCompanionReplyQuote(pendingReplyScope, replyQuoteAtSend);
          handoff?.release(true);
          // A completed old-account write belongs to its ledger. Draft and quote
          // stores now refer to the active account, even for the same session ID.
          if (!isMobileAuthOwnerCurrent(ownerAtSend)) return messageAccepted;
          if (!sendScopeStillAlive()) {
            const stored = readComposerDocumentDraftSync(sessionId);
            if (!independent && stored && composerDocumentsEqual(stored, documentBeforeSend)) {
              saveComposerDraft(sessionId, '');
              saveComposerDocumentDraft(sessionId, emptyComposerDocument());
              clearQuotes(sessionId);
            }
            return messageAccepted;
          }
          if (!independent && composerDocumentsEqual(composerDocumentRef.current, documentBeforeSend)) {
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
        // 本批映射清理(与原发送成功路径同口径):附件已随消息离开 composer 域。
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
        // plan 一次性语义:权限档快照进条目(派发按快照发),chip 立即恢复——
        // 不等附件上传完,与「消息已发出」的乐观语义一致。
        if (permissionModeAtSend === 'plan') {
          const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
          const remembered = prePlanPermissionModeRef.current;
          const restored = remembered && remembered !== 'plan' ? remembered : fallback;
          void maker.setPermissionMode(sessionId, restored).catch(() => undefined);
        }
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        requestMessageListFollowLatest();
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
      // 拍照 / 选图后立刻点发送是常见路径:等在途图片上传落定(乐观托盘)。
      // 有失败就中止发送——错误文案已由上传回调写入 attachmentError,让用户处理。
      const { failedCount } = independent ? { failedCount: 0 } : await waitForPendingUploads();
      if (!sendScopeStillAlive()) {
        recoverCapturedDraftForScopeExit();
        return;
      }
      if (failedCount > 0) {
        restoreDirectSendDraftAfterFailure();
        return;
      }
      // await 之后闭包里的 attachments 是旧值,经 ref 拿含刚落定图片的最新列表。
      const sendAttachments = independent ? [] : attachmentsRef.current;
      // currentSession 同理是等待前的快照:上传等待期间(sending 不锁控制面板)用户
      // 可能已切 model / effort / permission / fast,重读 store 拿最新会话字段,
      // 排队消息与 UI 显示的运行时保持一致(codex review R19)。
      const sessionAtSend = remoteSessionStore.getSessions().find((item) => item.id === sessionId)
        ?? currentSession;
      const hasAttachments = sendAttachments.length > 0;
      if (!text && !hasAttachments) return;
      // 排队消息编辑态:发送按钮语义变为「保存修改」——整条内容(文本+附件)替换回
      // 队列原条目,不入队新消息。保存成功后恢复进入编辑前的草稿与附件托盘。
      // 以 send 起点的快照为准:等待上传期间编辑被取消/切换则中止(取消路径已恢复
      // stash,这里不再动 composer,也绝不落成新消息)。
      const editingQueueItem = queueEditAtSendStart;
      if (editingQueueItem && queueEditingRef.current?.clientId !== editingQueueItem.clientId) {
        return;
      }
      if (editingQueueItem) {
        const original = remoteSessionStore.getInputProjection(sessionId).pendingQueue
          .find((entry) => entry.clientId === editingQueueItem.clientId);
        if (!original) {
          // 条目已被远端发出/删除(vanish effect 与本次点击竞态):原文不可改,放弃保存。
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
        // 引用解析会跨设备等待；期间用户可能切换或放弃编辑，落库前再次确认仍持有同一行。
        // (取消 / 切换路径已按 lock owner 排队释放锁,这里不再直发解锁 RPC。)
        if (queueEditingRef.current?.clientId !== editingQueueItem.clientId) {
          return;
        }
        // 保存必须等加锁落定,并在 update-content / update-text 完成后再解锁。
        // owner 在交给 commitQueueEdit 后由它独占,避免取消 / 卸载重复解锁。
        const currentLockOwner = queueEditLockOwnerRef.current;
        const lockOwner = currentLockOwner?.clientId === editingQueueItem.clientId
          ? currentLockOwner
          : acquireQueueEditLock(null, editingQueueItem.clientId, setQueueEditLock);
        queueEditLockOwnerRef.current = null;
        queueEditSaveOwnerRef.current = lockOwner;
        let lockReady = false;
        let editSaved = false;
        const restoreQueueEditDraftAfterFailure = () => {
          if (queueEditingRef.current?.clientId === editingQueueItem.clientId) {
            restoreDraftAfterFailure();
          }
        };
        const save = (async () => {
          await lockOwner.ready;
          lockReady = true;
          editSaved = await commitQueueEdit(lockOwner, async () => {
            try {
              const projectionEpochAtRequestStart =
                remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
              const projection = await maker.input.updateContent(sessionId, editingQueueItem.clientId, updated);
              rememberSentAttachmentPreviews(editingQueueItem.clientId, sendAttachments,
                (attachment) => attachmentPreviews[attachment.id]);
              applyProjectionIfCurrent(projection, projectionEpochAtRequestStart);
            } catch (err) {
              if (
                isChannelNotAllowedError(err)
                && text.trim().length > 0
                && attachmentIdSetsEqual(original.files, sendAttachments)
                && queuedMessageHasEncodedQuotes(original) === queueEditPreservesEncodedQuotes
              ) {
                // 旧被控端无 update-content:附件与 quote metadata 都不变、文本非空时
                // 才退回 update-text。空文本不降级——旧端 update-text 对空文本静默 no-op,会造成"看似
                // 保存成功、队列还是旧文案"的假成功(review P2)。降级本身失败(弱网两次
                // RPC 之间断连)与其余失败分支对称:先还原编辑文本再抛,不许静默丢字
                // (review P1)。
                try {
                  const projectionEpochAtRequestStart =
                    remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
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
              : acquireQueueEditLock(null, editingQueueItem.clientId, setQueueEditLock);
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
        // 已保存进队列的附件从相册勾选/预览映射摘除(同正常发送路径的差集清理),
        // 否则恢复 stash 后相册面板仍显示"已附加"角标。
        const savedAttachmentIds = new Set(sendAttachments.map((attachment) => attachment.id));
        setMediaAssetAttachments((current) => Object.fromEntries(
          Object.entries(current).filter(([, attachmentId]) => !savedAttachmentIds.has(attachmentId)),
        ));
        setAttachmentPreviews((current) => Object.fromEntries(
          Object.entries(current).filter(([attachmentId]) => !savedAttachmentIds.has(attachmentId)),
        ));
        // 成功:恢复 stash，同时保留等待保存期间继续输入的文档。
        if (queueEditingRef.current?.clientId === editingQueueItem.clientId) {
          finishQueueEditSave();
        }
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        return;
      }
      // 命令判定用 body(不含引用块):带引用时 /context 等本地命令仍生效,且不消费引用。
      const localSystemCommand = hasAttachments ? null : earlyLocalCommand;
      // desktop 命令(/learn)按名字白名单分流;同名 agent-skill 优先让行(对齐桌面
      // dispatch 语义),清单未加载时白名单兜底拦截。
      // slashCommands 在 palette 打开时含已加载清单(同名 skill 让行);palette
      // 关闭时被清为[],退回白名单。例外:用户从 palette 点选了 agent-skill
      // (pendingSkillSelectionRef 有值)时,即使 slashCommands 已清也应让行——
      // 点选意图明确,不应被白名单覆盖。点选后再次打开 palette 或发送后 ref 清零。
      const desktopCommand = hasAttachments ? null : earlyDesktopCommand;
      if (!sessionAtSend.workingDir && !localSystemCommand && !desktopCommand) {
        setError(t('session.screen.missingWorkingDir'));
        restoreDirectSendDraftAfterFailure();
        return;
      }
      if (desktopCommand?.name === 'learn') {
        // /learn 是被控端宿主功能:直调 learn:start(execute-desktop-command 被
        // allowlist 永久禁止),绝不进 agent 队列——原样 enqueue 的话 agent 只会当
        // 普通文本忽略。蒸馏在被控端后台跑,这里以本地系统卡反馈启动结果。
        let cardData: Record<string, unknown>;
        try {
          const { runId } = await maker.learnStart(
            buildLearnStartRequest(desktopCommand.args, sessionId),
          );
          cardData = buildLearnCardData({ runId });
        } catch (err) {
          cardData = buildLearnCardData({ errorMessage: formatRemoteError(err) });
          // 启动失败(LEARN_BUSY / CHANNEL_NOT_ALLOWED 等):恢复草稿供用户重试。
          restoreDraftAfterFailure();
        }
        remoteSessionStore.appendLocalSystemCard(sessionId, 'learn', cardData, undefined, deviceId);
        if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
        // 成功时草稿已在乐观第一拍清空;失败时上方已恢复——两路都跟到底部。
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
        // 草稿已在乐观第一拍清空,这里只需跟到底部。
        requestMessageListFollowLatest();
        return;
      }
      let queued: QueuedRemoteMessage;
      try {
        const queuedDraft = await buildQueuedMessageForEngine(maker, sessionAtSend, text, new Date(), undefined, {
          attachments: sendAttachments,
          quotesEncoded: quotesEncodedAtSend,
          agentReferences: agentReferencesAtSend,
          pastedTextRanges: pastedTextRangesAtSend,
          slashCommandRanges: slashCommandRangesAtSend,
          replyQuote: replyQuoteAtSend,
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
      // 乐观第二拍:附件落定后立即把 queued 追加进本地 projection,消息气泡当帧上屏、
      // 托盘同帧清空;enqueue 成功后用权威 projection 覆盖 reconcile。
      // previews / mediaAssetAttachments 映射保留到成功后再清:它们不入消息体,失败
      // 恢复 attachments 时缩略图能原样回来。
      const projectionBeforeSend = remoteSessionStore.getInputProjection(sessionId);
      noteLocalSend(queued.clientId);
      markQueueItemSending(queued);
      remoteSessionStore.setInputProjectionOptimistically(sessionId, {
        ...projectionBeforeSend,
        sessionId: projectionBeforeSend.sessionId || sessionId,
        pendingQueue: [...projectionBeforeSend.pendingQueue, queued],
      });
      // 排队气泡的图立刻可见(先记预览,再让 projection 变化触发重算)。
      rememberSentAttachmentPreviews(
        queued.clientId,
        sendAttachments,
        (attachment) => attachmentPreviews[attachment.id],
      );
      // 乐观气泡此刻还没有「已入队」这个事实:徽标先给转圈,enqueue 落定后才交给
      // 排队 icon(或随回滚一起消失)。
      const projectionRemoteEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionRemoteEpoch(sessionId);
      if (!independent) {
        setAttachments([]);
        attachmentsRef.current = [];
      }
      // 标注再编辑真相(矢量笔迹 + 原图副本)不在乐观段清:enqueue 失败回滚恢复
      // 托盘后,标注附件必须还能继续编辑/撤销(review P2);成功收尾按本批精确清。
      if (!independent) setAttachmentError(null);
      requestMessageListFollowLatest();
      const projectionEpochAtRequestStart =
        remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
      let enqueueAccepted = false;
      try {
        // 弱网重试:切基站 / 短暂断连时自动补发,不让用户为一次抖动手动重发。
        // 写序边界(codex review P1 + auto-review P1):只有「保证未发出」的
        // NOT_CONNECTED 仅在 inFlight 未置位时允许自动重发——
        // in-flight 被断连批量 reject 的 NOT_CONNECTED 可能已送达(ack 丢失),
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
          projectionRemoteEpochAtRequestStart,
          queued.clientId,
        );
        enqueueAccepted = true;
        if (replyQuoteAtSend) clearSentCompanionReplyQuote(pendingReplyScope, replyQuoteAtSend);
      } catch (err) {
        // 回滚前先分辨「确实没应用」vs「已应用但响应丢了」:优先 refetch 权威
        // projection 判断。只有权威证据能保留乐观气泡；证据不可用时回到现有
        // 可重试失败路径，避免留下没有持久 owner 的永久转圈条目。
        const accepted = await readAuthoritativeEnqueueAcceptance(
          sessionId, queued.clientId, projectionRemoteEpochAtRequestStart,
        );
        enqueueAccepted = accepted;
        if (!accepted) {
          // 回滚:按 clientId 精确摘除乐观气泡(期间 projection 可能已被其他事件更新,
          // 不能整体还原快照),并恢复草稿与附件托盘。
          const current = remoteSessionStore.getInputProjection(sessionId);
          remoteSessionStore.setInputProjectionOptimistically(sessionId, {
            ...current,
            pendingQueue: current.pendingQueue.filter((item) => item.clientId !== queued.clientId),
          });
          // 在线直发一旦开始 enqueue 就不再转入本 PR 的页面 outbox。该 outbox 只
          // 拥有写请求开始前已知要等待的消息；在线失败继续沿用既有收口，避免为
          // 离场回执不确定场景新增跨页 clientId owner。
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
        // 成功、对账认定已入队、回滚 throw 三条路径都算「不再在途」:转圈必须收掉,
        // 否则回滚后集合残留、同 clientId 重发时首帧仍是转圈。
        clearQueueItemSending(queued, enqueueAccepted, projectionBeforeSend);
      }
      // 消息已由 A 路径落定；若等待期间切到 B，只停止旧 continuation，不能再用
      // A 的附件 id / plan 状态去清理 B 的 composer UI。
      messageAccepted = enqueueAccepted;
      // 取消归档属于任务本身,不属于页面:电脑已接收就要做,即使用户已离开这个页面。
      if (enqueueAccepted) void unarchiveSessionAfterSend(sessionId, deviceId, invoke);
      if (!sendScopeStillAlive()) return messageAccepted;
      if (sessionAtSend.permissionMode === 'plan') {
        // 一次性语义(对齐桌面 PR#494 / 产品决策):计划模式只对本条消息生效,发送后
        // 自动恢复进入前的权限档;本条消息通常已按 plan 派发,切换只影响后续消息。
        // best-effort:失败不打断发送流程,chip 会保留、用户可手动退出。
        const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
        const remembered = prePlanPermissionModeRef.current;
        const restored = remembered && remembered !== 'plan' ? remembered : fallback;
        void maker.setPermissionMode(sessionId, restored).catch(() => undefined);
      }
      if (!independent) voiceDictionaryLearningTrackerRef.current?.flush();
      // 只清本次实际发出那批(sendAttachments)的映射:enqueue 在途期间(弱网数秒)
      // composer 全程可交互,期间新落定的附件已写进这两个映射——全量清空会把它们的
      // 托盘缩略图与相册面板勾选角标误清掉,而附件本身还留在 attachments 里随下一条
      // 消息发出,状态与实际不符(codex review R9)。
      const sentAttachmentIds = new Set(sendAttachments.map((attachment) => attachment.id));
      setMediaAssetAttachments((current) => Object.fromEntries(
        Object.entries(current).filter(([, attachmentId]) => !sentAttachmentIds.has(attachmentId)),
      ));
      setAttachmentPreviews((current) => Object.fromEntries(
        Object.entries(current).filter(([attachmentId]) => !sentAttachmentIds.has(attachmentId)),
      ));
      // 标注再编辑真相同口径按本批清(而非全量):在途期间新标注的附件仍可编辑。
      for (const attachmentId of sentAttachmentIds) {
        composerAnnotationsRef.current?.forgetAttachment(attachmentId);
      }
    } catch (err) {
      setError(formatRemoteError(err));
    }
    } finally {
      sendInFlightRef.current = false;
      setSending(false);
      messageWorkLease.release();
      finishHandoff?.(!keepScreenForFeedback);
    }
    return messageAccepted;
  }

  // Keep the latest send available to imperative callers (voice release-to-send, long-press)
  // without mutating a ref during render — update it after commit instead.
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

  const runQueueAction = useCallback(async (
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
  }, [applyProjectionIfCurrent, outboxConnectionDispatchBlocked, queueBusy, sessionId]);

  /**
   * 乐观队列操作(remove / move 这类纯队列变换):先本地改 pendingQueue 当帧给反馈,
   * RPC 返回后用权威 projection 覆盖;失败按 rollback 精确还原(不能整体还原快照——
   * 期间 projection 可能已被其他事件更新)。queueBusy 仍串行化并发操作,只是行内
   * 视觉反馈不再等 device-link 往返。
   */
  const runOptimisticQueueAction = useCallback(async (opts: {
    optimistic: (current: InputProjection) => InputProjection;
    rollback: (current: InputProjection) => InputProjection;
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
    try {
      const result = await opts.action();
      if (typeof result !== 'boolean') {
        applyProjectionIfCurrent(result, projectionEpochAtRequestStart);
      }
    } catch (err) {
      remoteSessionStore.setInputProjectionOptimistically(
        sessionId,
        opts.rollback(remoteSessionStore.getInputProjection(sessionId)),
      );
      setError(formatRemoteError(err));
    } finally {
      setQueueBusy(false);
    }
  }, [applyProjectionIfCurrent, outboxConnectionDispatchBlocked, queueBusy, sessionId]);

  // stop 的视觉状态派生自 run status / projection,只有往返后才变;这里补一个本地
  // pending 态让按钮当帧转圈,消除「点了没反应」的歧义。
  const [stopPending, setStopPending] = useState(false);
  const stopSession = () => {
    if (queueBusy) return;
    if (remoteStopUnavailable) {
      setError(status === 'online'
        ? '[DEVICE_OFFLINE]'
        : '[NOT_CONNECTED]');
      return;
    }
    playHaptic('commit');
    setStopPending(true);
    void runQueueAction(() => maker.input.stop(sessionId, { keepQueue: true, pauseQueue: true }))
      .finally(() => setStopPending(false));
  };

  const pendingImagePreview = useComposerPendingImagePreview({ attachments, previews: attachmentPreviews, pendingUploads, getUploadedAttachmentId });
  const renderComposerControls = ({ composerLayout, composerSendUnavailableReason, composerStopDisabledReason, composerStopDisabled, composerShowInlineStop, composerSendSlotIsStop, composerShowSendButton, composerShowVoiceCallButton, composerSendDisabled, voiceIsListening, voiceIsProcessing, voiceProcessingIndicator, voiceIsBusy, voiceRecordingTimer, composerVoicePlacement }: SessionComposerControlState): SessionComposerControls => {
    composerSendTargetEnabledRef.current = composerShowSendButton && !composerLayout.send.disabled;
    if (!composerShowSendButton) sendButtonFrameRef.current = null;
  // 聚焦卡片形态的底部工具排:[+][模型] …… [语音][停止/发送]。
  // + 号打开 Context 面板(附件 / 计划模式 / 目标模式收在面板内);权限模式入口收进会话设置。
  // 权限模式图标钮(2026-07-29 用户裁决,对齐 Codex,与新建页同位同款):
  // 只显示档位图标,不带文字;危险档(auto / bypass)只染图标色。
  const renderSessionPermissionButton = () => {
    if (isSharedTaskPeer(deviceId)) return null;
    const presentation = permissionPresentation(displayPermissionMode, displayPermissionLabel);
    const accent = presentation.accent !== 'neutral'
      ? permissionAccentColor(presentation.accent, colors)
      : null;
    return (
      <RouteActionButton
        accessibilityLabel={t('models.picker.permissionModeAccessibility', { mode: presentation.label })}
        active={permissionSheetOpen}
        disabled={controlBusy || !canUseRemoteSessionControls}
        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
        onPress={() => {
          setModelSheetOpen(false);
          setPermissionSheetOpen(true);
        }}
        pressInFallback
        style={[
          styles.composerInlineToolButton,
          permissionSheetOpen && styles.composerToolButtonActive,
        ]}
        testID="session.permissionIndicator"
      >
        <presentation.Icon
          color={accent ?? colors.textSecondary}
          size={iconSize.sm}
          strokeWidth={iconStroke.regular}
        />
      </RouteActionButton>
    );
  };

  // 工具条布局:左 = [+][权限][计划 chip][模型];右 = [停止][语音][发送]。
  // 模型放左侧组,不随发送/停止出现而横向跳动。
  const renderComposerToolbar = () => (
    <>
      <ComposerToolbarLeftGroup testID="session.composerToolbarLeft">
        {renderComposerAttachmentButton()}
        {renderSessionPermissionButton()}
        {!isSharedTaskPeer(deviceId) && !sessionManagedByHost && planModeOn ? (
          <PlanModeChip
            disabled={controlBusy || !canUseRemoteSessionControls}
            onExit={() => togglePlanMode(false)}
            testID="session.planModeChip"
          />
        ) : null}
        {composerRuntimeSummary ? (() => {
          // 自定义智能路由持续托管且无待生效的手动切引擎意图时，按钮保留路由名，
          // 落定具体模型后在路由名后追加半角括号 + 次级色极简模型短名（2026-12-02 用户裁决）。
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
                    // 给任务定的档，否则路由默认档(读不到路由时按电脑的回落用中档)；不写「自定义」。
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
            disabled={controlBusy || !canConfigureSessionModel}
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
              // 正常态显示真正生效来源；断开态显示 DB 中的真实来源并使用状态色，
              // 不静默换成 activeSourceId 的默认回退 Logo。
              // 合并供应商路由持续托管时叠路由角标；否则 Agent(下一条消息起)在另一台电脑运行叠远程标记。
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
            ) : null}
            onPress={toggleComposerModelPicker}
            testID="session.composerModelButton"
          />
          );
        })() : null}
      </ComposerToolbarLeftGroup>
      <ComposerToolbarSpacer />
      {/* 工具排右段顺序:[停止任务][语音占位][发送槽]。停止任务在语音左边(对齐桌面),
          语音占位宽度随录音胶囊(红点+计时)展开,把停止任务推开——语音右缘与发送槽
          的邻接关系全程不变。模型在 spacer 左侧,不随右段显隐横向跳动。 */}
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
        busy={voiceIsProcessing}
        disabled={composerLayout.voice.disabled || (!canUseComposer && !voiceIsBusy)}
        // 停止后的短暂收尾期仍禁止操作,但保持录音胶囊原样、不置灰。voice.disabled 在
        // 语音处理中恒为 true,不能拿它判断;只有与语音无关的禁用原因(发送中)才置灰。
        disabledStyle={voiceProcessingIndicator.stopping && !sending ? null : undefined}
        delayLongPress={320}
        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
        // Android retains the original touch target across the recording pill transition.
        pointerEvents={Platform.OS === 'android' ? 'box-only' : undefined}
        onPressIn={handleVoiceButtonPressIn}
        onLongPress={() => {
          voiceLongPressActiveRef.current = true;
          voiceSuppressNextPressRef.current = true;
          measureSendButtonTarget();
          // 录音已在 pressIn 起了;这里只兜 pressIn 守卫路径没起成的边缘
          // (startVoiceRecording 自带重入守卫,重复调用无害)。
          if (!voiceRecordingActiveRef.current) void startVoiceRecording();
        }}
        onPress={() => {
          if (voiceSuppressNextPressRef.current) {
            voiceSuppressNextPressRef.current = false;
            return;
          }
          if (voiceStartedOnPressInRef.current) {
            // 本次按下已在 pressIn 起录:这次松手属于同一手势,不再当作
            // 「再点一下停止」;下一次完整点击才会 toggle 停止。
            voiceStartedOnPressInRef.current = false;
            return;
          }
          toggleVoiceRecording();
        }}
        onPressOut={(event) => {
          if (!voiceLongPressActiveRef.current) return;
          // 长按路径在此收尾,本次按下的生命周期结束;标记同步清掉,
          // 手势取消(onTouchCancel)不再重复处理。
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
          // 手势被系统/滚动打断(responder termination):撤销这次按下误触发的
          // 录音——用户本意是滚动列表,不能留下一个还在采集的麦克风(review P1)。
          // 正常松手(含拖出按钮后松开)不走这里,对齐桌面「pointercancel 才撤销」。
          if (!voiceStartedOnPressInRef.current) return;
          voiceStartedOnPressInRef.current = false;
          cancelVoiceForGestureTermination();
        }}
        style={[
          styles.composerInlineToolButton,
          buttonStyle,
          // 胶囊底色跟随计时内容(含 pressIn 乐观 pending 期),不只 listening——
          // 否则按下瞬间胶囊已展开、底色却要等 ASR 连上才变,闪一次半成品态。
          voiceRecordingTimer.label !== null && styles.composerToolButtonPrimary,
          // 宽度由外框 VoicePillWidthFrame 驱动(录音胶囊展开 / 收回的过渡),按钮撑满外框。
          styles.voicePillFill,
        ]}
        testID="session.voiceButton"
      >
        {voiceProcessingIndicator.showProcessing ? (
          <ActivityIndicator color={colors.textSecondary} size="small" />
        ) : voiceRecordingTimer.label !== null ? (
          // 录音中:胶囊展开为脉冲红点 + 计时(对齐桌面 activeRecording 形态),
          // 点胶囊任意位置停止录音;右缘锚定不动,只向左生长。
          <VoiceRecordingPillContent label={voiceRecordingTimer.label} testID="session.voiceRecordingPill" />
        ) : (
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
      disabled={composerLayout.attachment.disabled || (!canUseComposer && !composerLayout.attachment.active)}
      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
      onPress={() => {
        setModelSheetOpen(false);
        setContextSheetView('main');
        setContextSheetOpen(true);
      }}
      pressInFallback
      style={[
        styles.composerInlineToolButton,
        composerLayout.attachment.active && styles.composerToolButtonActive,
      ]}
      testID="session.attachmentToggleButton"
    >
      <Plus
        color={composerLayout.attachment.active ? colors.textPrimary : colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
    </RouteActionButton>
  );

  // 展开(card)态输入卡内的附件缩略图托盘(对照 Cursor,图片在输入卡里、文字上方)。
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
      removeDisabled={composerLayout.attachment.remove.disabled}
      removeDisabledReason={composerLayout.attachment.remove.disabledReason ?? undefined}
      testIDPrefix="session"
    />
  );

  // 收起态附件徽标(leading 仅在非 card 态渲染);点击聚焦输入框展开完整托盘。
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

  // 收起态把附件 + 号放在输入框左侧，避免用户必须先聚焦才能打开附件面板；
  // 卡片态仍由 renderComposerToolbar() 渲染同一入口。
  const renderComposerCompactLeading = () => (
    <View style={styles.composerCompactLeading}>
      <RouteActionButton
        accessibilityHint={composerLayout.attachment.disabledReason ?? composerSendUnavailableReason ?? undefined}
        accessibilityLabel={composerLayout.attachment.active ? composerLayout.attachment.label : t('session.common.openContextPanel')}
        active={composerLayout.attachment.active}
        disabled={composerLayout.attachment.disabled || (!canUseComposer && !composerLayout.attachment.active)}
        onPress={() => {
          setModelSheetOpen(false);
          setContextSheetView('main');
          setContextSheetOpen(true);
        }}
        style={styles.composerCompactAttachmentHit}
        testID="session.attachmentToggleButton"
      >
        <View
          pointerEvents="none"
          style={[
            styles.composerInlineToolButton,
            composerLayout.attachment.active && styles.composerToolButtonActive,
          ]}
        >
          <Plus
            color={composerLayout.attachment.active ? colors.textPrimary : colors.textSecondary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </View>
      </RouteActionButton>
      {renderComposerCollapsedAttachmentBadge()}
    </View>
  );

  // 停止任务按钮(实心中性方块)。两处使用:语音/发送左边的独立槽(inline)、
  // 发送位顶替(sendSlotIsStop);同一颗按钮的两个宿主位置,样式与行为一致。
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
      ]}
      testID="session.stopButton"
    >
      {stopPending ? (
        <ActivityIndicator color={composerStopDisabled ? colors.textSecondary : colors.ctaText} size="small" />
      ) : (
        <Square
          color={composerStopDisabled ? colors.textSecondary : colors.ctaText}
          // 停止钮实心 Square:10px 填充块语义(非阶梯图标),零描边即语义本身
          // (designTokenDiscipline ALLOWLIST 登记豁免)。
          size={10}
          strokeWidth={0}
          fill={composerStopDisabled ? colors.textSecondary : colors.ctaText}
        />
      )}
    </RouteActionButton>
  );

  // 停止任务次槽:渲染在语音按钮**左边**(对齐桌面 2026-07-25 定案),不夹在
  // 语音与发送之间——右对齐按钮组里语音永远是发送槽的左邻,录音胶囊只向左
  // 生长,「原地再点一下」永远是停止录音,不会误停任务。
  const renderComposerInlineStop = () => composerShowInlineStop ? renderComposerStopButton() : null;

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
          onPress={() => { playHaptic('commit'); void send(); }}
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

  // 简洁态(非卡片)输入行行尾的按钮组:[停止任务][语音占位][发送槽]。
  // 语音按钮本体是 absolute 锚点浮标(右缘 52pt 档),占位 slot 在 flex 流里
  // 为它留出与发送槽相邻的位置,停止任务被推到占位左边,不落进语音的命中带。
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
      toolbar: renderComposerToolbar(),
      leading: renderComposerCompactLeading(),
      trailing: renderComposerTrailingActions(),
      voiceButton: renderComposerVoiceButton,
      attachmentTray: renderComposerAttachmentTray(),
    };
  };

  // Shared by queue receipts and file actions; declared before memoized consumers.
  const [transientNotice, setTransientNotice] = useState<SessionTransientNoticeValue | null>(null);
  const transientNoticeSeqRef = useRef(0);
  const showTransientNotice = useCallback((message: string) => {
    transientNoticeSeqRef.current += 1;
    setTransientNotice({ id: transientNoticeSeqRef.current, message });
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
    void runQueueAction(() => maker.input.resume(sessionId, { resumeExecution: true }));
  };

  const steerQueueItem = useCallback((item: QueuedRemoteMessage) => {
    void runQueueAction(async () => {
      // Projections omit trusted bodies. Prefer fresh source data, while allowing the
      // target to restore its main-owned snapshot when the source is unavailable.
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
      // The boolean ACK can also mean "kept for the next turn" on older hosts.
      // Only a successfully applied snapshot proves it is still queued. A turn
      // boundary can invalidate the query while leaving the old queue visible.
      if (projectionApplied && remoteSessionStore.getInputProjection(sessionId).pendingQueue
        .some((entry) => entry.clientId === item.clientId)) {
        showTransientNotice(t('message.queue.steerQueued'));
      }
      return accepted;
    });
  }, [deviceId, invoke, maker, runQueueAction, sessionId, showTransientNotice, t]);

  const moveQueueItem = useCallback((clientId: string, direction: 'up' | 'down') => {
    // 菜单打开期间队列可能变化：按最新位置重新判断方向和目标。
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
    setQueueSelectedClientId(null);
    void runQueueAction(() => maker.input.move(sessionId, clientId, targetIndex));
  }, [maker, queueAvailabilityReason, queueBusy, runQueueAction, sessionId]);

  const setQueueEditLock = useCallback((clientId: string, locked: boolean) => {
    const projectionEpochAtRequestStart =
      remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
    return maker.input.setEditLock(sessionId, clientId, locked)
      .then((projection) => applyProjectionIfCurrent(projection, projectionEpochAtRequestStart))
      .catch((err) => {
        if (queueEditingRef.current?.clientId === clientId) {
          setError(formatRemoteError(err));
        }
        throw err;
      });
  }, [applyProjectionIfCurrent, maker, sessionId]);

  const removeQueueItem = useCallback((clientId: string) => {
    const before = remoteSessionStore.getInputProjection(sessionId);
    const index = before.pendingQueue.findIndex((item) => item.clientId === clientId);
    const removed = index >= 0 ? before.pendingQueue[index] : undefined;
    // 用户主动删除:标记进 locallyRemoved,settling 跟踪不再把这次出队当成
    // "派发中"渲染幽灵气泡;回滚(删除失败)时撤销标记。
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
      rollback: (current) => {
        setLocallyRemovedQueueClientIds((current) => {
          if (!current.has(clientId)) return current;
          const next = new Set(current);
          next.delete(clientId);
          return next;
        });
        const next = [...current.pendingQueue];
        next.splice(Math.min(index, next.length), 0, removed);
        return { ...current, pendingQueue: next };
      },
      action: () => maker.input.remove(sessionId, clientId),
    });
  }, [maker, runOptimisticQueueAction, runQueueAction, sessionId]);

  /**
   * 回收某次排队编辑期间"新增"的附件(不在 stash、也不是该队列条目自身 files):
   * OSS 中转对象 best-effort 删除 + 预览/相册勾选映射清理,避免 UI 不可达的孤儿
   * 引用。保存/放弃/切换编辑目标/会话切换四条退出路径共用(PR#709 review P1/P2)。
   * 队列条目自身 files 不回收——仍被条目引用,且 enqueue 时已物化为被控端本地
   * 路径,discard 对非 OSS 引用本就是 no-op,双保险。
   */
  const discardQueueEditTransientAttachmentResources = useCallback((
    editing: QueueEditingState,
    attachmentsAtExit: readonly RemoteSerializedAttachment[],
  ) => {
    const stashedIds = new Set(editing.stashedAttachments.map((item) => item.id));
    const entryFileIds = new Set(
      (remoteSessionStore.getInputProjection(sessionId).pendingQueue
        .find((item) => item.clientId === editing.clientId)?.files ?? [])
        .map((item) => item.id),
    );
    const discardedIds = new Set<string>();
    for (const attachment of attachmentsAtExit) {
      if (stashedIds.has(attachment.id) || entryFileIds.has(attachment.id)) continue;
      discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
      discardedIds.add(attachment.id);
    }
    releaseUploadedSources([...discardedIds]);
    return discardedIds;
  }, [auth, sessionId, releaseUploadedSources]);

  const discardQueueEditTransientAttachments = useCallback((
    editing: QueueEditingState,
    attachmentsAtExit: readonly RemoteSerializedAttachment[] = attachmentsRef.current,
  ) => {
    // 同 session 的正常退出要同步丢弃编辑期在途上传：进入编辑有 pendingUploads
    // 为空的门槛，因此此刻的任务必然是编辑期新增。会话切换的迟到 finalize 不走
    // 这里，避免旧 A 回调清掉复用 controller 上 B 刚开始的上传。
    discardAllPendingUploads();
    const discardedIds = discardQueueEditTransientAttachmentResources(editing, attachmentsAtExit);
    if (discardedIds.size > 0) {
      setAttachmentPreviews((current) => Object.fromEntries(
        Object.entries(current).filter(([attachmentId]) => !discardedIds.has(attachmentId)),
      ));
      setMediaAssetAttachments((current) => Object.fromEntries(
        Object.entries(current).filter(([, attachmentId]) => !discardedIds.has(attachmentId)),
      ));
    }
  }, [discardAllPendingUploads, discardQueueEditTransientAttachmentResources]);
  useEffect(() => {
    discardQueueEditTransientAttachmentResourcesRef.current =
      discardQueueEditTransientAttachmentResources;
  }, [discardQueueEditTransientAttachmentResources]);

  // ── 编辑最后一条用户消息(对齐桌面 edit-last-message)──────────────────────
  // 进入编辑零副作用(运行中会先停下当前回复,桌面同款产品决策);发送 = rewind 到本条
  // + 用 composer 里的内容重发;取消原样恢复 stash。

  /** 退出编辑并回填 stash。merge:rewind 已提交但重发没被受理,编辑内容不能丢,原草稿接在后面。 */
  const restoreMessageEditStash = useCallback((editing: MessageEditingState, mode: 'replace' | 'merge') => {
    // 用「有内容」而非投影文字判断:只含引用块的草稿投影文字为空,但不能丢。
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
    // 编辑期新增的附件(不在 stash 里)随放弃一起回收;原消息附件是被控端路径,回收是 no-op。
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
    // 排队消息是针对回退前的旧上下文写的,重发会排到它们后面,顺序错乱;先让用户处理队列。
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
    // 在途上传完成后会追加进当前托盘,会被误算进编辑内容或在放弃时被回收。
    if (getPendingUploadCount() > 0) {
      setError(t('session.messageEdit.uploadsPending'));
      return;
    }
    // 不在这里中断运行中的任务:中断无法恢复,放弃编辑时任务应照常继续;发送时才中断。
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
    setMessageEditing(next);
    setError(null);
    applyComposerDocument(editDocument, { persist: false });
    const files = buildMessageEditAttachments(draft.attachments, `message-edit:${clientId}`);
    attachmentsRef.current = files;
    setAttachments(files);
    setAttachmentError(null);
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(editDocument);
  }, [applyComposerDocument, canUseComposer, deviceId, getPendingUploadCount, sessionId, t]);

  // 静默预览文件回滚影响(桌面编辑框同款提示);运行中会被拒绝,等停下后再跑一次。
  // 失败只是不提示,不阻塞发送。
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

  // 编辑期间会话来了新的用户消息(自动化注入、另一台控制端) → 本条不再是最后一条,
  // 继续发送会把新消息一起回退。直接退出编辑(桌面同款);发送途中由被控端权威校验兜底。
  const latestLoadedUserClientId = useMemo(
    () => findLastUserMessageClientId(messageListItems),
    [messageListItems],
  );
  useEffect(() => {
    const editing = messageEditingRef.current;
    if (!editing || messageEditSubmittingRef.current) return;
    if (latestLoadedUserClientId && latestLoadedUserClientId !== editing.clientId) cancelMessageEdit();
  }, [cancelMessageEdit, latestLoadedUserClientId, messageEditing]);

  // 编辑期间另一台控制端往队列里加了消息 → 与「队列非空不可编辑」同口径,退出编辑。
  // 忽略瞬态 remote-exec-bg 后台命令退出唤醒，避免打断用户正在输入的编辑内容。
  const hasBlockingPendingQueue = useMemo(
    () => inputProjection.pendingQueue.some((entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId)),
    [inputProjection.pendingQueue],
  );
  useEffect(() => {
    if (!messageEditingRef.current || messageEditSubmittingRef.current) return;
    if (hasBlockingPendingQueue) cancelMessageEdit();
  }, [cancelMessageEdit, hasBlockingPendingQueue, messageEditing]);

  /** 页面已不在前台的收尾:按该任务草稿库的现状幂等合并(见 mergeMessageEditDraft)。 */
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
    // 重发用线路名文档(`/cindy-plugin-…:pr`):离场草稿、重发失败恢复也都用它,别名表不随草稿保存。
    const resendDocument = restoreComposerSlashRuntimeAliases(document, editing.slashRuntimeAliases);
    // 空文本 + 无附件的重发会变成「只回退不重发」,那是「回到此处」不是编辑。
    if (!composerDocumentHasContent(document) && attachmentsRef.current.length === 0 && getPendingUploadCount() === 0) {
      return;
    }
    if (
      remoteSessionStore.getInputProjection(sessionId).pendingQueue.some(
        (entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId),
      )
      || outboxRef.current.length > 0
    ) {
      setError(t('session.messageEdit.queueNotEmpty'));
      return;
    }
    // 提交锁覆盖「回退 → 重发 → 恢复草稿」全程;send() 对非内部调用在锁内直接拒绝,
    // 避免等待期间用户再点发送造成重复发送。
    messageEditSubmittingRef.current = true;
    setMessageEditSubmitting(true);
    const lockGeneration = ++messageEditLockGenerationRef.current;
    setError(null);
    // 点击发送后先收起软键盘，不等回退 RPC 与重发完成。
    setComposerVoiceHoldArmed(false);
    composerInputRef.current?.blur();
    Keyboard.dismiss();
    try {
      let updated: Awaited<ReturnType<typeof maker.rewindCommit>>;
      try {
        updated = await commitMessageEditRewind({
          rewindCommit: (opts) => maker.rewindCommit(sessionId, editing.clientId, opts),
          requestStop: () => { void maker.input.stop(sessionId).catch(() => undefined); },
          ...(messageEditingRef.current?.rollbackHint?.kind === 'conversation-only'
            ? { allowFileRestore: false as const }
            : {}),
          stillCurrent,
        });
      } catch (err) {
        // rewind 未发生:保持编辑态(内容不丢),用户可重试或放弃。
        if (stillCurrent()) setError(messageEditErrorText(err) ?? humanizeRemoteError(err));
        return;
      }
      // applySessionPatch 按显式 sessionId 写分片,即使用户已切走也要执行。
      remoteSessionStore.applySessionPatch(deviceId, sessionId, updated);
      if (!stillCurrent()) {
        // 旧回合已在被控端软删,用户在提交途中离开了任务:替代消息与暂存草稿都要落到
        // 该任务自己的草稿里(回来时可见),不能因页面不在前台就丢掉。
        persistMessageEditDraft(sessionId, { stash: editing.stashedDocument, replacement: resendDocument });
        remoteSessionStore.invalidateSessionMessageWindow(sessionId, deviceId);
        return;
      }
      // 先退出编辑态(恢复正常草稿持久化),再按普通发送路径重发 composer 里的内容。
      messageEditSeqRef.current += 1;
      messageEditingRef.current = null;
      setMessageEditing(null);
      // 旧回合已在被控端软删:先让替代消息进入持久发件箱,再刷新消息窗口;
      // 同步只是尽力而为,失败不得打断重发与草稿恢复。
      // send 靠「输入框内容 == 发送文档」判断成功后是否清空,先把输入框换成同一份文档。
      if (resendDocument !== document) {
        composerInputRef.current?.applyDocumentAndSetSelection(
          resendDocument,
          composerDocumentProjectedText(resendDocument).length,
        );
        applyComposerDocument(resendDocument, { persist: false });
      }
      const accepted = await send({ documentOverride: resendDocument, messageEditResend: true });
      await requestSync({ reason: 'rewind-commit', replaceMessages: true }).catch(() => undefined);
      if (outboxSessionAliveRef.current !== sessionId) {
        // 离开任务后 send 已清空该任务的草稿:把暂存草稿写回它自己的存储。
        // 重发没来得及受理时,编辑内容也一并留在该任务草稿里。
        persistMessageEditDraft(sessionId, {
          stash: editing.stashedDocument,
          replacement: accepted === true ? null : resendDocument,
        });
        return;
      }
      // 一律合并:等待期间用户新输入的内容不能被暂存草稿覆盖;重发成功时输入框为空,等价于恢复;
      // 重发没被受理时编辑内容仍在输入框,原草稿接在后面。
      restoreMessageEditStash(editing, 'merge');
    } finally {
      if (messageEditLockGenerationRef.current === lockGeneration) {
        messageEditSubmittingRef.current = false;
        setMessageEditSubmitting(false);
      }
    }
  }

  /**
   * 进入排队消息编辑:把条目的文本/附件载入底部 composer(复用其全部编辑能力),
   * 暂存用户原本的草稿与附件托盘;桌面端同步加编辑锁,期间该条不会被自动派发。
   * 已在编辑另一条时切换目标:沿用最初的 stash(用户真正的草稿),旧条目解锁,
   * 且旧条目编辑期间新增的附件先回收再覆写托盘(否则成为 OSS 孤儿,review P2)。
   */
  const beginQueueEdit = useCallback((item: QueuedRemoteMessage) => {
      if (queueAvailabilityReason || queueBusy) return;
    // 两种编辑态共用 composer,不能并存;消息编辑会在队列出现内容时自行退出(见上方 effect)。
    if (messageEditingRef.current) return;
    // 上一条的保存(update-content)在途时不允许进入/切换编辑:切换路径会立即解锁
    // 旧条目并回收其编辑期附件,与在途 RPC 竞争——桌面端可能用旧内容抢先派发,或
    // OSS 引用在物化完成前被删(review P2)。编辑生命周期的全部入口/出口由此都被
    // in-flight promise 串行化。
    if (queueEditSaveInFlightRef.current) {
      setError(t('session.screen.savingPreviousQueueEdit'));
      return;
    }
    // 托盘里还有在途上传时不进入编辑:上传完成回调会把文件追加进当前托盘,编辑中
    // 落定会把用户的草稿附件误挂到队列条目上、取消时又会被当作编辑期新增而回收
    // (review P1)。等待落定后再编辑,错误文案给出下一步。
    if (pendingUploads.length > 0) {
      setError(t('session.screen.attachmentsUploadingBeforeEdit'));
      return;
    }
    const previous = queueEditingRef.current;
    if (previous?.clientId === item.clientId) return;
    if (previous) {
      discardQueueEditTransientAttachments(previous);
    }
    const textState = createQueueEditTextState(item);
    const next: QueueEditingState = previous
      ? {
          clientId: item.clientId,
          stashedDraft: previous.stashedDraft,
          stashedDocument: previous.stashedDocument,
          stashedAttachments: previous.stashedAttachments,
          textState,
        }
      : {
          clientId: item.clientId,
          stashedDraft: draftRef.current,
          stashedDocument: composerDocumentRef.current,
          stashedAttachments: [...attachmentsRef.current],
          textState,
        };
    queueEditingRef.current = next;
    setQueueEditing(next);
    setQueueSelectedClientId(null);
    applyComposerDocument(textState.document, { persist: false });
    const files = item.files ? [...item.files] : [];
    attachmentsRef.current = files;
    setAttachments(files);
    setAttachmentError(null);
    queueEditLockOwnerRef.current = acquireQueueEditLock(
      queueEditLockOwnerRef.current,
      item.clientId,
      setQueueEditLock,
    );
    composerInputRef.current?.applyDocumentAndSetSelectionToEnd(textState.document);
  }, [applyComposerDocument, discardQueueEditTransientAttachments, pendingUploads.length,
    queueAvailabilityReason, queueBusy, setQueueEditLock, t]);

  const reconnectWaitingComputer = useWaitingComputerRecovery(
    deviceId, waitingSend?.clientId, readDeviceList, recoverWaitingPeer,
  );
  const mutateUnsent = useCallback((mutation: UnsentInputMutation) => {
    const apply = () => {
      if (outboxSessionAliveRef.current !== sessionId || queueAvailabilityReason) return;
      void runQueueAction(() => maker.input.mutateUnsent(sessionId, mutation));
    };
    if (mutation.action === 'retry') apply();
    else Alert.alert(t('session.outbox.deleteConfirmTitle'), t('session.outbox.deleteConfirmBody'), [
      { text: t('session.common.cancel'), style: 'cancel' },
      { text: t('session.common.delete'), style: 'destructive', onPress: apply },
    ]);
  }, [maker, queueAvailabilityReason, runQueueAction, sessionId, t]);
  const pendingSendActions = usePendingSendActions({
    waitingComputerName: deviceName,
    reconnectComputer: waitingSend ? reconnectWaitingComputer : undefined,
    beginQueueEdit, moveQueueItem, queueBusy, queueSelectedClientId,
    removeQueueItem, removeOutboxItem, retryOutboxItem, sessionId,
    mutateUnsent: queueAvailabilityReason ? undefined : mutateUnsent,
    setQueueSelectedClientId, steerQueueItem,
  });

  const exitQueueEdit = useCallback((saved: boolean) => {
    const editing = queueEditingRef.current;
    if (!editing) return;
    // 保存时发送快照已从编辑器清空，此后输入属于下一条草稿；取消则仍丢弃编辑内容。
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
    // Rotate the editor document id now: late IME changes must not overwrite
    // the restored draft while its React update waits for the next frame.
    composerInputRef.current?.applyDocumentAndSetSelection(
      restoredDocument, composerDocumentProjectedText(restoredDocument).length,
    );
    applyComposerDocument(restoredDocument);
    attachmentsRef.current = [...editing.stashedAttachments];
    setAttachments([...editing.stashedAttachments]);
  }, [applyComposerDocument, discardQueueEditTransientAttachments]);

  const cancelQueueEdit = useCallback(() => exitQueueEdit(false), [exitQueueEdit]);
  const finishQueueEditSave = useCallback(() => exitQueueEdit(true), [exitQueueEdit]);

  // 编辑中的条目从队列消失(被远端发出/删除)→ 原文已不可改,自动退出编辑并恢复
  // stash。即便加锁请求仍在途也要排队释放,避免留下孤儿锁。
  useEffect(() => {
    const editing = queueEditing;
    if (!editing) return;
    if (!inputProjection.pendingQueue.some((item) => item.clientId === editing.clientId)) {
      cancelQueueEdit();
    }
  }, [cancelQueueEdit, inputProjection.pendingQueue, queueEditing]);

  const readCurrentRecoveryClientId = useCallback((): string | null => {
    const rec = inputProjection.recovery as { kind?: unknown; clientId?: unknown; item?: { clientId?: unknown } } | null | undefined;
    const rawRecoveryClientId = rec?.kind === 'active-turn' ? rec.item?.clientId : rec?.kind === 'queue-head' ? rec.clientId : undefined;
    return typeof rawRecoveryClientId === 'string' && rawRecoveryClientId.trim().length > 0
      ? rawRecoveryClientId.trim()
      : null;
  }, [inputProjection.recovery]);

  const retryQueueErrorWithRecovery = (capturedRecoveryClientId?: string | null) => {
    if (queueAvailabilityReason || !inputProjection.errorRetryText || isHistoryRecoveryPending()) return;
    const confirmedRecoveryClientId = (
      typeof capturedRecoveryClientId === 'string' || capturedRecoveryClientId === null
        ? capturedRecoveryClientId
        : readCurrentRecoveryClientId()
    ) ?? undefined;
    invalidateHistoryRecoveryNavigation();
    void runQueueAction(() => maker.input.retryLastError(
      sessionId,
      confirmedRecoveryClientId ? { ownerConfirmed: true, confirmedRecoveryClientId } : undefined,
    ));
  };
  // Wrap zero-arg Pressable handler so React Native's GestureResponderEvent is never treated as a recovery clientId.
  const retryQueueError = () => {
    retryQueueErrorWithRecovery();
  };

  const canContinueError = canContinueFailedTurn({
    error: inputProjection.error,
    retryText: inputProjection.errorRetryText,
    running: isSessionStreaming || inputProjection.queueAbortPending
      || !!inputProjection.credentialSwitchWait || inputProjection.pendingQueue.length > 0
      || settlingItemsForRender.length > 0,
    hostCanContinue: inputProjection.errorCanContinue === true,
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
    void runQueueAction(() => maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() }));
  };

  const clearQueueError = () => {
    if (queueAvailabilityReason) return;
    void runQueueAction(() => maker.input.clearError(sessionId));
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

  const handleFollowUpAskUser = useCallback(async (submission: AskUserFollowUpSubmission): Promise<boolean> => {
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
      const steered = shouldSteer
        ? await maker.input.steer(sessionId, queued, { touchUserSend: true })
        : false;
      if (!steered) {
        let projection = await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now() });
        if (projection.queuePaused && inputProjection.queuePaused && !isExecutionPausedLocks(projection.queueInteractionLocks)) {
          projection = await maker.input.resume(sessionId, { resumeExecution: false });
        }
        remoteSessionStore.setInputProjection(sessionId, projection);
      }
      return true;
    } catch (err) {
      setError(formatRemoteError(err));
      return false;
    }
  }, [
    canUseComposer,
    collapsedPendingRequestIds,
    currentSession,
    inputProjection.queuePaused,
    maker,
    pending,
    remoteSessionRunning,
    sessionId,
  ]);

  // --- session-tail-banner:error-tail / interrupted 收尾提示(对齐桌面两套 banner)---
  // dismissedTailErrorClientIds 声明在上方 renderItems 区(errorTailClientId 过滤要用);
  // acked = interrupted 已操作或本窗口内会话跑起来过(对齐桌面「跑起来即熄灭」锁存)。
  //
  // retryHiddenTailClientId:「重试」的短窗口本地隐藏(对齐桌面 errorTailBannerHiddenFor
  // 的完整交棒语义,三轮 review P1 收敛):
  //  - 为什么需要:空闲会话点重试时 coordinator 会立即 drain,enqueue 返回的
  //    pendingQueue 为空,queued 抑制从未生效——第一个接管信号到达前,旧 error 行
  //    仍是尾部,没有本地隐藏会让 banner 重现并允许对同一失败重复续跑;
  //  - 交棒释放(hidden 只覆盖「点击 → 第一个接管信号」的窗口,任一信号到达即释放,
  //    缺一个都会留死锁):
  //     a. 续跑项出现在 pendingQueue → queued 抑制接管;用户随后取消续跑,banner 恢复;
  //     b. 会话跑起来(isSessionStreaming)→ streaming 抑制接管;续跑 turn 若被停止
  //        且未产生新消息,streaming 结束后 banner 恢复;
  //     c. live 错误出现(projection.error,续跑发送在 coordinator 内失败)→ 错误框
  //        接管;用户清除该错误后 banner 恢复,不会两处皆不可见(review P1 第三轮:
  //        只认 a 会在立即 drain + 发送失败且无新 error 行时永久压住 banner)。
  //    合成行落库后旧行不再是尾部,判定自然不命中;本地隐藏按错误行 clientId 归属,
  //    同会话再次以新错误行收尾时不匹配新行,新 banner 正常浮现。
  const [tailInterruptAcked, setTailInterruptAcked] = useState(false);
  const [tailBannerBusy, setTailBannerBusy] = useState(false);
  const [retryHiddenTailClientId, setRetryHiddenTailClientId] = useState<string | null>(null);
  useEffect(() => {
    setTailInterruptAcked(false);
    setTailBannerBusy(false);
    setRetryHiddenTailClientId(null);
  }, [sessionId]);
  // 在途续跑判定同时看 pendingQueue 与 settling 窗口(排队项被 drain 出队、合成行
  // 尚未落库回流的间隙):只看队列会在 settling 间隙让 banner 重现、允许对同一失败
  // 重复续跑(review P1)。该值**同时**是 hidden 释放信号与 resolveSessionTailBanner
  // 的抑制输入(continuationInFlight)——单点判定,两处各算一遍曾造成错位(第五轮)。
  // 用 render 合并后的落定集合(含本帧现算项):否则续跑项被 drain 的那一帧这里会短暂
  // 判成「不在途」,banner 闪回来一下。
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
  // 超时兜底:上面的接管信号都是瞬态观测,跨设备事件流可能整段跳过(续跑在 enqueue
  // 返回前被 drain、又在本视图观测到任何中间态之前结束且未落新行,review P1 第四轮)。
  // 超时无任何信号到达即释放——此时旧 error 若仍是尾部,说明续跑没有产生可见进展,
  // 恢复重试/忽略入口是正确行为;正常路径信号亚秒级到达,不会开重复续跑窗口。
  useEffect(() => {
    if (retryHiddenTailClientId === null) return undefined;
    const timer = setTimeout(() => setRetryHiddenTailClientId(null), TAIL_RETRY_HIDE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [retryHiddenTailClientId]);
  // sessionId 必须在 deps 里(对齐桌面同款注释):running→running 切会话时布尔值不变,
  // 只依赖 isSessionStreaming 会漏掉新会话的锁存,stop 瞬间双时间戳短暂成立会闪横幅。
  useEffect(() => {
    if (isSessionStreaming) setTailInterruptAcked(true);
  }, [sessionId, isSessionStreaming]);
  // banner 的隐藏集合 = 「忽略」集合 ∪ 「重试」短窗口 hidden;消息流错误卡回流的
  // 过滤(errorTailClientId)只看「忽略」集合——重试窗口内错误行保持消息流 null,
  // 对齐桌面「重试后错误行不回流,直到被续跑行挤出尾部」。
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

  // 主按钮(重试 / 继续任务):发隐藏续跑指令(带 [UI_ACTION_TRIGGER] 前缀,消息流
  // 不渲染;排队区显示「继续未完成的任务(系统指令)」遮蔽气泡)。planMode 强制 false:
  // 会话若开着计划模式,隐藏指令会被路由进计划评审而不是立刻续跑(对齐桌面 sendUiTrigger)。
  // error-tail 不做本地乐观隐藏:busy 挡住点击窗口,enqueue 成功后 projection 里的
  // 续跑项接管抑制;这样续跑被取消 / 落库失败时 banner 自动恢复,错误入口不丢(review P1)。
  // errorClientId 为 null 表示中断提示的「继续任务」;否则是对该失败行的重试(尾部提示
  // 或关掉提示后的历史错误卡，两者共用短窗口 hidden 与在途续跑抑制)。
  const sendTailContinuation = useCallback(async (errorClientId: string | null, interrupted: boolean) => {
    const sessionAtSend = currentSession;
    if (tailBannerBusy || !sessionId || isHistoryRecoveryPending()) return;
    if (!sessionAtSend || sessionAtSend.cacheSeeded) {
      setError(t('session.screen.sessionNotSyncedRetry'));
      return;
    }
    invalidateHistoryRecoveryNavigation();
    const prompt = interrupted ? CONTINUE_AFTER_APP_EXIT_PROMPT : CONTINUE_AFTER_ERROR_PROMPT;
    setTailBannerBusy(true);
    // 乐观熄灭:error-tail 走短窗口 hidden(交棒释放见上方声明处注释);interrupted
    // 乐观 acked,「继续」不写 ack RPC(对齐桌面:续跑在排队期丢失时标记必须还在,
    // 重启才会再提示;真正跑起来后 turn 时间戳演进就是权威状态)。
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
  }, [currentSession, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending, maker, sessionId, t, tailBannerBusy]);
  const continueTailBanner = useCallback(async () => {
    const state = tailBannerState;
    if (!state) return;
    await sendTailContinuation(
      state.kind === 'error-tail' ? state.clientId : null,
      state.kind === 'interrupted' || state.continueKind === 'interrupted',
    );
  }, [sendTailContinuation, tailBannerState]);
  // 关掉提示后，仍是任务结尾的临时故障在历史错误卡上保留「重试」(对齐桌面)。
  // 门控与尾部提示相同：实时错误、凭证切换、自动续跑等待、运行中、续跑在途
  // 或刚点过重试时都不显示。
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
  const retryDismissedTailError = useCallback(() => {
    if (retryErrorClientId) void sendTailContinuation(retryErrorClientId, false);
  }, [retryErrorClientId, sendTailContinuation]);

  //「忽略」:error-tail 持久化 dismiss(被控端 merge dismissed:true,重拉不复活),
  // 本地 dismissed 集合乐观熄灭 banner,同时错误卡回流消息流(errorTailClientId 排除
  // dismissed 行,对齐桌面「忽略后错误卡回到消息流」的语义);interrupted 写 ack
  // (被控端补 ended 时间戳,跨重启不再提示)。老被控端无对应 channel → 吞掉降级
  // 为本视图内存隐藏。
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

  /**
   * 控制切换(model / permission / plan / effort / fast):选中态派生自 currentSession,
   * 原本要等 RPC + sessions:patched 回流才动。传 optimisticPatch 时先把本地 session
   * 打上新值当帧反馈(权威 patch 回流后覆盖同值,无跳变);失败按 recover 策略收敛:
   *  - 'rollback'(默认,单 RPC 原子动作):恢复旧值——远端要么全成要么全没动,回滚即真相;
   *  - 'refetch'(多步 RPC 动作):部分成功时远端已经变了,本地回滚会与之脱节(如
   *    setModel 成了、setEffort 挂了,回滚让手机显示旧模型、后续发送按旧字段组装),
   *    改为回读权威会话收敛乐观维度;回读也失败(多半同一网络故障)才退回本地回滚。
   */
  const runControlAction = useCallback(async (
    action: () => Promise<void | boolean>,
    optimisticPatch?: Partial<RemoteSession>,
    opts?: { recover?: 'rollback' | 'refetch'; protectModelSelection?: boolean },
  ) => {
    if (controlBusy) return false;
    // 新建会话在途:会话可能还没在被控端建成,setModel / setPlanMode 这类 RPC 必然
    // 失败并弹错,把「一切正常」的乐观观感打碎。静默忽略(不发 RPC、不写乐观 patch、
    // 不报错),对应入口的按钮同期也是灰的;窗口只有几秒。
    // composer 与发送不受此限:那条路径改走 outbox 排队(见 outboxDispatchBlockedNow)。
    // 按钮与命令式入口共用同一判据：会话未建成或明确断线时都不发 RPC；
    // composer 与普通消息发送不受这个门影响。
    if (!canUseRemoteSessionControls) return false;
    setControlBusy(true);
    // 不要因一次设置尝试清掉仍在恢复中的连接错误,否则会提前放开 outbox 派发门。
    if (!outboxConnectionDispatchBlocked) setError(null);
    let rollbackPatch: Partial<RemoteSession> | null = null;
    let releaseModelWrite: (() => void) | undefined;
    if (optimisticPatch && deviceId && currentSession) {
      if (opts?.protectModelSelection) {
        releaseModelWrite = sessionPendingWrites.track(sessionId, Object.keys(optimisticPatch));
      }
      const rollback: Record<string, unknown> = {};
      for (const key of Object.keys(optimisticPatch)) {
        rollback[key] = currentSession[key as keyof RemoteSession];
      }
      rollbackPatch = rollback as Partial<RemoteSession>;
      remoteSessionStore.applySessionPatch(deviceId, sessionId, optimisticPatch);
    }
    try {
      const applied = await action();
      if (applied === false && rollbackPatch && deviceId) {
        remoteSessionStore.applySessionPatch(deviceId, sessionId, rollbackPatch);
      }
      return applied !== false;
    } catch (err) {
      if (rollbackPatch && optimisticPatch && deviceId) {
        let recovered = false;
        if (opts?.recover === 'refetch') {
          try {
            const readsAgentSwitchIntent = Object.prototype.hasOwnProperty.call(
              optimisticPatch,
              'agentSwitchIntent',
            ) || Object.prototype.hasOwnProperty.call(optimisticPatch, 'pluginEngineSwitchIntent');
            const [fresh, freshAgentSwitchIntent] = await Promise.all([
              maker.getSession(sessionId),
              readsAgentSwitchIntent
                ? maker.getSessionAgentSwitchIntent(sessionId)
                : Promise.resolve(undefined),
            ]);
            const reconcile: Record<string, unknown> = {};
            for (const key of Object.keys(optimisticPatch)) {
              // 两个意图字段一起按 desktop 的权威意图回读。
              if (key === 'agentSwitchIntent' || key === 'pluginEngineSwitchIntent') {
                Object.assign(reconcile, sessionAgentSwitchIntentPatch(freshAgentSwitchIntent));
                continue;
              }
              reconcile[key] = fresh[key as keyof RemoteSession];
            }
            remoteSessionStore.applySessionPatch(deviceId, sessionId, reconcile as Partial<RemoteSession>);
            recovered = true;
          } catch {
            // 回读失败退回本地回滚(下方兜底)。
          }
        }
        if (!recovered) {
          remoteSessionStore.applySessionPatch(deviceId, sessionId, rollbackPatch);
        }
      }
      setError(formatRemoteError(err));
      return false;
    } finally {
      releaseModelWrite?.();
      setControlBusy(false);
    }
  }, [
    controlBusy,
    currentSession,
    deviceId,
    maker,
    outboxConnectionDispatchBlocked,
    sessionId,
    canUseRemoteSessionControls,
  ]);

  const writeSessionAgentSwitchIntent = useCallback(async (
    nextIntent: NonNullable<RemoteSession['agentSwitchIntent']>,
  ): Promise<boolean> => {
    if (!deviceId || controlBusy || isSharedTaskPeer(deviceId)) return false;
    // 会话未建成或明确断线时不写切换意图。这里是全部 agent-switch 写入的唯一出口，
    // 门放在这里而不是各调用点，新增入口不会漏。
    if (!canUseRemoteSessionControls) return false;
    const seq = ++agentSwitchWriteSeqRef.current;
    const previousIntent = normalizeSessionAgentSwitchIntent(
      remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.agentSwitchIntent,
    );
    setControlBusy(true);
    if (!outboxConnectionDispatchBlocked) setError(null);
    const previousPluginEngineIntent =
      remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.pluginEngineSwitchIntent ?? null;
    // 登记内置引擎意图会覆盖 desktop 上挂着的插件引擎意图。
    remoteSessionStore.applySessionPatch(deviceId, sessionId, { agentSwitchIntent: nextIntent, pluginEngineSwitchIntent: null });
    try {
      const result = await maker.switchSessionAgent(
        sessionId,
        nextIntent.targetAgentKind,
        nextIntent.model,
        nextIntent.providerId,
        nextIntent.effort,
        nextIntent.fastMode,
        // 远程 Agent:intent 带位置(null = 改回被控电脑)才发第 7 参;缺省 = 位置不变。
        nextIntent.agentDeviceId !== undefined
          ? { agentDeviceId: nextIntent.agentDeviceId }
          : undefined,
      );
      if (agentSwitchWriteSeqRef.current !== seq) return true;
      // 正常跨引擎写入应返回 deferred。若另一控制端已先完成真实切换，desktop
      // 会把这次调用视为同引擎 no-op；此时立即回读，不能继续显示虚假的 pending chip。
      if (result.deferred !== true) {
        let authoritative: ReturnType<typeof sessionAgentSwitchIntentPatch> = {
          agentSwitchIntent: null, pluginEngineSwitchIntent: null,
        };
        try {
          authoritative = sessionAgentSwitchIntentPatch(await maker.getSessionAgentSwitchIntent(sessionId));
        } catch {
          // 写已成功且 desktop 明确返回非 deferred = 当前已无待切意图；补做列表
          // reseed 让真实 agentKind/model 收敛，不把只读回查失败误报成写失败。
          remoteSessionStore.requestReseed(deviceId);
        }
        if (agentSwitchWriteSeqRef.current === seq) {
          remoteSessionStore.applySessionPatch(deviceId, sessionId, authoritative);
        }
      }
      return true;
    } catch (err) {
      if (agentSwitchWriteSeqRef.current === seq) {
        let authoritative: ReturnType<typeof sessionAgentSwitchIntentPatch> = {
          agentSwitchIntent: previousIntent, pluginEngineSwitchIntent: previousPluginEngineIntent,
        };
        try {
          authoritative = sessionAgentSwitchIntentPatch(await maker.getSessionAgentSwitchIntent(sessionId));
        } catch {
          // 结果未知时回到本次写入前的本地镜像；重连 / sync 尾会再次权威回读。
        }
        if (agentSwitchWriteSeqRef.current === seq) {
          remoteSessionStore.applySessionPatch(deviceId, sessionId, authoritative);
          setError(formatRemoteError(err));
        }
      }
      return false;
    } finally {
      if (agentSwitchWriteSeqRef.current === seq) setControlBusy(false);
    }
  }, [
    controlBusy,
    deviceId,
    maker,
    outboxConnectionDispatchBlocked,
    sessionId,
    canUseRemoteSessionControls,
  ]);

  // Context 面板「计划模式」开关,双路径(#494 迁移):
  //  - 新协议(capabilities.planMode.supported):maker:set-plan-mode 开关一级 flag,
  //    状态读 session.planModeEnabled;一次性消耗由被控端执行(下一 turn 消耗武装态,
  //    plan_mode_changed → planModeEnabled=false 经 sessions:patched 回流),手机端不做本地恢复。
  //  - 老被控端兼容(permissionModes 仍含 'plan'):沿用 permissionMode 切换 + 发送后本地恢复。
  const prePlanPermissionModeRef = useRef<string | null>(null);
  const planModeCapability = runtimeOptions?.planModeSupported === true;
  const legacyPlanSupported = runtimeOptions?.permissionOptions.some((option) => option.id === 'plan') ?? false;
  // 插件引擎按引擎上报的 permissionModes（含 plan）开放计划模式，走 maker:set-plan-mode（与桌面一致）。
  const planModeSupported = planModeCapability || (!pluginEngineTask && legacyPlanSupported);
  const legacyPlanModeOn = currentSession?.permissionMode === 'plan';
  const planModeOn = planModeCapability ? currentSession?.planModeEnabled === true : legacyPlanModeOn;
  const togglePlanMode = useCallback((next: boolean) => {
    // 会话未建成或明确断线时不动权限档；老协议分支还会记录进入前档位，
    // 因此必须在任何本地 mutation 前返回。
    if (!canUseRemoteSessionControls || !currentSession) return;
    if (planModeCapability) {
      void runControlAction(() => maker.setPlanMode(sessionId, next), { planModeEnabled: next });
      return;
    }
    if (next) {
      prePlanPermissionModeRef.current = currentSession.permissionMode ?? null;
      void runControlAction(() => maker.setPermissionMode(sessionId, 'plan'), { permissionMode: 'plan' });
      return;
    }
    const fallback = runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
    const remembered = prePlanPermissionModeRef.current;
    const restored = remembered && remembered !== 'plan' ? remembered : fallback;
    void runControlAction(() => maker.setPermissionMode(sessionId, restored), { permissionMode: restored });
  }, [canUseRemoteSessionControls, currentSession, maker, planModeCapability, runControlAction, runtimeOptions, sessionId]);
  // 权限位置(设置面板下拉)不体现 plan(对齐桌面 PR#494 / Cursor):新协议下 permissionMode
  // 本就与 plan 正交,直接展示;仅老被控端 permissionMode='plan' 时替换为进入前的底层权限档
  // (无记录时回退首个非 plan 档),激活态由 composer 的 PlanModeChip 表达。
  const displayPermissionMode = legacyPlanModeOn
    ? prePlanPermissionModeRef.current && prePlanPermissionModeRef.current !== 'plan'
      ? prePlanPermissionModeRef.current
      : (runtimeOptions?.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask')
    : (currentSession?.permissionMode ?? 'ask');
  // 权限模式独立浮窗(2026-07-29 用户裁决,对齐 Codex 与新建页):composer 左侧图标钮
  // 点开;选择走既有 maker:set-permission-mode 链路。
  const displayPermissionLabel =
    runtimeOptions?.permissionOptions.find((option) => option.id === displayPermissionMode)?.label
      ?? displayPermissionMode;
  const selectSessionPermissionMode = useCallback((mode: string) => {
    void (async () => {
      if (!currentSession) return;
      await runControlAction(
        () => maker.setPermissionMode(sessionId, mode),
        { permissionMode: mode },
      );
    })();
  }, [currentSession, maker, runControlAction, sessionId]);

  // 「已提交、仍在上传」的相册资产:pendingUploads 携带 sourceId(相册来源才有)。
  // 重开面板时这些格子标 busy(spinner + 禁点),onUploaded 落定后自然转为勾选态,
  // 防止上传窗口内同一张照片被再次点选重复入队(codex review R14)。
  const uploadingMediaAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pending of pendingUploads) {
      if (pending.sourceId) ids.add(pending.sourceId);
    }
    return ids;
  }, [pendingUploads]);
  // 点照片是一张、底部「加入对话」是选择圈选中的多张：都同步入队，再关闭面板；
  // 不等待鉴权或上传才占用附件槽位。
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
    // 候选带上选中序号:并发上传谁先传完都按选中顺序进托盘。
    enqueueUploads(contextSheetMediaUploadCandidates(fresh), { token: auth.getAccessToken() });
    const restoreEditing = () => {
      // The sheet hides the keyboard while WebView can retain DOM focus.
      // Release it after dismissal so focus() can open the keyboard again.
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
  // 选择圈多选的待选集：留在面板里，点底部按钮才一起加入；没提交就关掉面板即放弃。
  const mediaSelection = useContextSheetMediaSelection({
    open: contextSheetOpen,
    getRemainingSlots: () => MOBILE_MAX_ATTACHMENTS - attachments.length - getPendingUploadCount(),
    onLimitReached: () => setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS })),
    onChanged: () => setAttachmentError(null),
  });
  // 勾选态按「映射的附件仍在列表里」现算,附件被单独移除 / 发送清空后角标自动消失。
  const selectedMediaAssetIds = useMemo(() => {
    const attachmentIds = new Set(attachments.map((item) => item.id));
    return new Set(
      Object.entries(mediaAssetAttachments)
        .filter(([, attachmentId]) => attachmentIds.has(attachmentId))
        .map(([assetId]) => assetId),
    );
  }, [attachments, mediaAssetAttachments]);
  // composer 托盘图片附件 → 全屏查看器图集(本地 file:// 直接可显示,不走远端取件)。
  // 标注附件点开显示**原图**(叠矢量笔迹,可继续编辑/撤销)而非烧录预览图,
  // 与桌面「矢量是唯一事实源」语义一致;meta 与 attachments 同批落定,依赖足够。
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
    // 依赖具体的稳定回调而非整个 hook 对象:烧录 host 挂载/卸载不应重建图集
    // (images 引用变化会重置 lightbox 里正在画的笔迹,review P1)。
  }, [attachments, attachmentPreviews, composerAnnotations.trayImageSourceUri]);
  // 每次打开允许一次添加；同步门防止收起动画期间连续点按重复入队。
  useEffect(() => {
    if (contextSheetOpen) mediaTapAcceptedRef.current = false;
  }, [contextSheetOpen]);
  // iOS 进页面就静默预取最近照片(仅已授权时),打开 + 面板即刻出图;Android 统一走系统选择器。
  useEffect(() => {
    if (contextSheetMediaLibraryEnabled) {
      void prefetchContextSheetMediaAssets('recent');
    }
  }, [contextSheetMediaLibraryEnabled]);

  // 进入聊天、回前台或连接恢复时读取目标快照，菜单关闭时也能显示状态。
  // push 继续负责增量；打开菜单与动作结束时再读取权威状态。
  const goalStatus = useSessionGoalStatus(sessionId);
  useFocusEffect(useCallback(() => {
    if (creationBlocksReads || !appStateActive || !remoteHistoryAvailable || !deviceId || !sessionId || isSharedTaskPeer(deviceId)) return;
    let cancelled = false;
    void (async () => {
      try {
        const status = await maker.goal.getStatus(sessionId);
        if (!cancelled) remoteSessionStore.setGoalStatus(sessionId, status ?? null);
      } catch (err) {
        // Ordinary status refresh stays quiet; an explicitly opened Goal panel reports capability/connection errors.
        if (!cancelled && contextSheetOpen && contextSheetView === 'goal') {
          setGoalError(humanizeRemoteError(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appStateActive, connectionEpoch, contextSheetOpen, contextSheetView, creationBlocksReads, deviceId, maker, remoteHistoryAvailable, sessionId]));
  // 暂停 / 继续 / 结束目标:先乐观切本地状态镜像(面板当帧反馈,不等往返),
  // RPC 后台;成功回读权威收敛(既有语义)。失败时报错并还原:优先回读权威状态,
  // 回读也失败(离线 / 超时,与 action 同因高概率连败)则还原到乐观前的快照——
  // 不能让「已暂停 / 已结束」的假状态一直挂在面板上(codex review P1)。
  // goalBusy 仍互斥并发点击。
  const runGoalAction = useCallback(async (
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
        // previous 也是 undefined(镜像从未拉取)时保持现值,等面板重开的快照
        // 拉取收敛——setGoalStatus 没有「回到未知」的入参形态。
      }
    } finally {
      setGoalBusy(false);
    }
  }, [goalBusy, goalStatus, maker, sessionId]);
  // 对齐桌面 NewGoalDialog:setGoal 在被控端落目标消息并自动开跑第一轮,创建成功后
  // 关面板、清空 composer(目标默认文字来自 composer,已被吸收为目标)并跟到最新消息。
  const handleSetGoal = useCallback((input: { objective: string; limits?: MobileGoalLimitsInput }) => {
    void (async () => {
      if (goalBusy) return;
      setGoalBusy(true);
      setGoalError(null);
      try {
        // 状态镜像还是 unknown(首次快照未返回 / 拉取失败)时先补一次权威查询,防止把
        // 被控端已有目标静默覆盖;已有目标 → 镜像落库(视图自动切到状态页)并提示。
        // 查询抛错(老被控端无 goal 通道等)沿用下面的显式报错路径。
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
        requestMessageListFollowLatest();
        // 失败接回的恢复载荷一次性消费(独立审核者 P2):成功后清除 state 与路由
        // 参数——否则以后清掉该 Goal 重新挂载表单,仍会用第一次失败时的旧
        // objective/limits;路由参数未消费也会在页面重挂载时再次恢复旧值。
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
  }, [goalBusy, goalStatus, maker, requestMessageListFollowLatest, router, sessionId, setComposerDraft, t]);
  const handlePauseGoal = useCallback(() => {
    void runGoalAction(
      () => maker.goal.pause(sessionId),
      goalStatus ? { ...goalStatus, status: 'paused' } : undefined,
    );
  }, [goalStatus, maker, runGoalAction, sessionId]);
  const handleResumeGoal = useCallback(() => {
    void runGoalAction(
      () => maker.goal.resume(sessionId),
      goalStatus ? { ...goalStatus, status: 'active' } : undefined,
    );
  }, [goalStatus, maker, runGoalAction, sessionId]);
  const handleClearGoal = useCallback(() => {
    void runGoalAction(() => maker.goal.clear(sessionId), null);
  }, [maker, runGoalAction, sessionId]);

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

  const setComposerModel = useCallback(async (args: {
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
      await maker.setModel(sessionId, args.model, args.providerId, args.selection);
      return true;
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
  }, [
    canConfigureSessionModel,
    canStageModelWindowSelection,
    maker,
    modelSheetCapabilities?.supportsModelWindowSwitchGuard,
    sessionAgentKind,
    sessionId,
    showRemoteModelWindowUnsupported,
  ]);

  // 选行 = 原子切「来源 + 模型 + effort + fast」(effort 优先级与桌面同源:该 (来源,模型) 的
  // 会话镜像记忆 → 沿用当前档 → 模型默认;同模型换来源不沿用;fast 按镜像恢复、fastEditable 门控)。
  const selectComposerModelRow = useCallback((row: ProviderModelRow) => {
    setModelSheetOpen(false);
    if (!canUseRemoteSessionControls || !currentSession || !modelSheetSelection) return;
    const next = resolveRowSelection({
      row,
      agentKind: modelSheetAgentKind,
      currentModelId: modelSheetSelection.model,
      currentProviderId: modelSheetSelection.providerId,
      currentEffort: modelSheetSelection.effort,
      hasFastModeCap: modelSheetCapabilities?.hasFastMode === true,
      memory: sessionMirrorAccessors,
    });
    const atomicSelection = modelSheetCapabilities?.supportsModelWindowSwitchGuard === true
      ? { effort: next.effort || null, fastMode: next.fastMode }
      : undefined;
    void (async () => {
      // 这份列表只有被控电脑的目录:Agent 在另一台电脑运行时,选中 = 改回被控电脑运行。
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
        await writeSessionAgentSwitchIntent({
          targetAgentKind: modelSheetAgentKind,
          model: next.model,
          providerId: next.providerId,
          ...(next.effort ? { effort: next.effort } : {}),
          fastMode: next.fastMode,
          ...location,
        });
        return;
      }
      await runControlAction(async () => {
        const applied = await setComposerModel({
          model: next.model,
          providerId: next.providerId,
          targetContextWindow: row.model.contextWindow,
          selection: atomicSelection,
        });
        if (!applied) return false;
        // 新 host 在 SET_MODEL 的 session lock 内落定全部轴，再唤醒重建后的输入队列。
        // 旧 host 不懂 selection，保留原有低压/same/expand 兼容链；90% 缩窗已在上方拒绝。
        if (!atomicSelection && next.effort && next.effort !== modelSheetSelection.effort) {
          await maker.setEffort(sessionId, next.effort);
        }
        // 只按值变化写穿,不做 fastEditable 门控:切到不支持 fast 的模型时
        // resolveRowSelection 已算出 fastMode=false,门控会跳过清零、让服务端残留 true。
        if (!atomicSelection && next.fastMode !== modelSheetSelection.fastMode) {
          await maker.setFastMode(sessionId, next.fastMode);
        }
      }, {
        // 乐观 patch:原子切换的三个维度一次上屏。
        model: next.model,
        providerId: next.providerId,
        ...(next.effort ? { effort: next.effort } : {}),
        fastMode: next.fastMode,
        ...(agentSwitchIntent ? { agentSwitchIntent: null } : {}),
        ...(pluginEngineSwitchIntent ? { pluginEngineSwitchIntent: null } : {}),
        // 旧 host 的兼容 RPC 链可能部分成功；失败时回读权威会话收敛而非本地回滚。
      }, { recover: 'refetch', protectModelSelection: true });
    })();
  }, [
    agentLocationMovable,
    agentSwitchIntent,
    canUseRemoteSessionControls,
    currentSession,
    maker,
    modelSheetAgentKind,
    modelSheetCapabilities,
    modelSheetSelection,
    modelSelectionUsesWindowIntent,
    orcaModelSelectionUsesIntent,
    canStageModelWindowSelection,
    pluginEngineSwitchIntent,
    runControlAction,
    sessionAgentKind,
    sessionId,
    sessionMirrorAccessors,
    setComposerModel,
    writeSessionAgentSwitchIntent,
  ]);
  const selectUnifiedComposerModel = useCallback(async (
    config: MobileModelConfiguration,
    source?: { deviceId: string | null },
  ): Promise<boolean> => {
    if (!canUseRemoteSessionControls || !currentSession || controlBusy) return false;
    // 远程 Agent:这一行来自哪台电脑的目录(null = 被控电脑),能力就按那份目录核对
    // (同 id 模型两台电脑的档位 / Fast 可以不同)。
    const catalogDeviceId = source?.deviceId ?? null;
    const catalogProviders = catalogDeviceId
      ? (remoteAgentCatalogs.find((item) => item.deviceId === catalogDeviceId)?.providers ?? [])
        : composerDeviceProviders.providers;
    const capability = resolveAgentCapability(catalogProviders, config.providerId, config.modelId, config.agent);
    if (!capability) return false;
    const targetCapabilities = normalizeMobileAgentCapabilities(
      await loadComposerAgentCapabilities(config.agent, catalogDeviceId));
    if (!targetCapabilities || deviceIdRef.current !== deviceId) return false;
    if (config.fast && (!capability.supportsFastMode || !targetCapabilities.hasFastMode)) return false;
    // 与任务当前所在电脑不同 = 连 Agent 的运行位置一起换(下一条消息生效);
    // 同一台电脑内换模型直接切。
    const location = resolveAgentLocationPick({
      movable: agentLocationMovable,
      session: currentSession,
      catalogDeviceId,
    });
    if (!location) return false;
    const relocates = location.agentDeviceId !== undefined;
    if (pluginEngineTask) {
      // 插件引擎任务选内置模型（本机或另一台电脑 / 分享）= 换引擎：登记意图，下一条消息带着对话交接过去。
      if (!sessionAgentSwitchSupported) return false;
      const applied = await writeSessionAgentSwitchIntent({
        targetAgentKind: config.agent,
        model: config.modelId,
        providerId: config.providerId,
        ...(config.effort ? { effort: config.effort } : {}),
        fastMode: config.fast,
        ...location,
      });
      if (applied) setModelSheetAgentKind(config.agent);
      return applied;
    }
    if (config.agent !== sessionAgentKind) {
      if (!sessionAgentSwitchSupported) return false;
      const applied = await writeSessionAgentSwitchIntent({targetAgentKind:config.agent,model:config.modelId,
        providerId:config.providerId,effort:config.effort,fastMode:config.fast,...location});
      if (applied) setModelSheetAgentKind(config.agent);
      return applied;
    }
    if (relocates || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent) {
      // 同引擎换电脑或 Orca 换模型均走下一条消息生效的切换意图。
      if (!canStageModelWindowSelection(config.agent, capability.contextWindow,
        targetCapabilities.supportsModelWindowSwitchGuard === true, relocates)) return false;
      const applied = await writeSessionAgentSwitchIntent({
        targetAgentKind: config.agent,
        model: config.modelId,
        providerId: config.providerId,
        ...(config.effort ? { effort: config.effort } : {}),
        fastMode: config.fast,
        ...location,
      });
      if (applied) setModelSheetAgentKind(config.agent);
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
      ...(pluginEngineSwitchIntent ? {pluginEngineSwitchIntent:null} : {})}, { recover: 'refetch', protectModelSelection: true });
    if (applied) setModelSheetAgentKind(config.agent);
    return applied;
  }, [canUseRemoteSessionControls,currentSession,controlBusy,composerDeviceProviders.providers,maker,
    sessionAgentKind,sessionAgentSwitchSupported,agentSwitchIntent,pluginEngineSwitchIntent,writeSessionAgentSwitchIntent,
    runControlAction,setComposerModel,sessionId,deviceId,agentLocationMovable,remoteAgentCatalogs,
    modelSelectionUsesWindowIntent,
    orcaModelSelectionUsesIntent,canStageModelWindowSelection,loadComposerAgentCapabilities,pluginEngineTask]);

  // 选中插件引擎的一行(Desktop docs/plans/acp-plugin-bridge.md)：同一个引擎内换模型 / 思考深度立即
  // 生效(set-model 带 selection；插件引擎没有 Fast)；换到另一个引擎——从内置引擎或别的插件引擎——
  // 与内置引擎之间一样登记意图，下一条消息交接。
  const selectComposerPluginEngine = useCallback(async (
    selection: MobilePluginEngineSelection,
  ): Promise<boolean> => {
    if (!canUseRemoteSessionControls || !currentSession || controlBusy || !deviceId) return false;
    const targetDeviceId = selection.deviceId ?? null;
    const currentDeviceId = currentPluginEngineIsRemote ? (currentSession.agentDeviceId ?? null) : null;
    const sameRunningEngine = pluginEngineTask && isSamePluginEngineChoice(
      { providerId: selection.providerId, deviceId: targetDeviceId },
      { providerId: currentSession.providerId ?? '', deviceId: currentDeviceId },
    );
    if (sameRunningEngine) {
      const effort = selection.effort ?? null;
      return runControlAction(async () => {
        // 选回当前引擎与运行位置 = 撤销挂着的切换(desktop 按同引擎处理，只清意图)。
        if (currentSession.agentSwitchIntent || currentSession.pluginEngineSwitchIntent) {
          await maker.switchSessionAgent(
            sessionId, 'acp', selection.modelId, selection.providerId, effort ?? '', false,
            targetDeviceId !== null || currentPluginEngineIsRemote ? { agentDeviceId: targetDeviceId } : undefined,
          );
        }
        await maker.setModel(sessionId, selection.modelId, undefined, { effort, fastMode: false });
        return true;
      }, {
        model: selection.modelId,
        ...(effort ? { effort } : {}),
        agentSwitchIntent: null,
        pluginEngineSwitchIntent: null,
      }, { recover: 'refetch' });
    }
    if (!pluginEngineSwitchEligible || !sessionAgentSwitchSupported) return false;
    const seq = ++agentSwitchWriteSeqRef.current;
    const previous = {
      agentSwitchIntent: currentSession.agentSwitchIntent ?? null,
      pluginEngineSwitchIntent: currentSession.pluginEngineSwitchIntent ?? null,
    };
    const sendAgentDeviceId = targetDeviceId !== null || currentPluginEngineIsRemote || !!currentSession.agentDeviceId;
    setControlBusy(true);
    remoteSessionStore.applySessionPatch(deviceId, sessionId, {
      agentSwitchIntent: null,
      pluginEngineSwitchIntent: {
        providerId: selection.providerId,
        model: selection.modelId,
        agentDeviceId: targetDeviceId,
        ...(selection.effort ? { effort: selection.effort } : {}),
      },
    });
    try {
      await maker.switchSessionAgent(
        sessionId, 'acp', selection.modelId, selection.providerId, selection.effort ?? '', false,
        sendAgentDeviceId ? { agentDeviceId: targetDeviceId } : undefined);
      return true;
    } catch (err) {
      if (agentSwitchWriteSeqRef.current === seq) {
        let authoritative = previous;
        try {
          authoritative = sessionAgentSwitchIntentPatch(await maker.getSessionAgentSwitchIntent(sessionId));
        } catch {
          // 结果未知时回到本次写入前的本地镜像；重连 / sync 尾会再次权威回读。
        }
        remoteSessionStore.applySessionPatch(deviceId, sessionId, authoritative);
        setError(formatRemoteError(err));
      }
      return false;
    } finally {
      if (agentSwitchWriteSeqRef.current === seq) setControlBusy(false);
    }
  }, [canUseRemoteSessionControls, controlBusy, currentSession, deviceId, maker, pluginEngineSwitchEligible,
    currentPluginEngineIsRemote, pluginEngineTask, runControlAction, sessionAgentSwitchSupported, sessionId]);
  // 模型选择器里的插件引擎：当前选中的是待切到的引擎，或插件引擎任务自己的引擎；插件引擎任务待切到
  // 内置引擎时不选中任何引擎(内置那一行显示为下一条消息的选择)。
  const refreshSessionPluginEngines = useCallback(() => {
    pluginEngines.refresh();
    remotePluginEngines.refresh();
  }, [pluginEngines.refresh, remotePluginEngines.refresh]);
  const composerPluginEngineOptions = useMemo(() => {
    if (!pluginEngineSwitchEligible && !pluginEngineTask) return undefined;
    if (!currentSession || allSessionPluginEngines.length === 0) return undefined;
    const active: MobilePluginEngineSelection | null = pluginEngineSwitchIntent
      ? {
          providerId: pluginEngineSwitchIntent.providerId,
          modelId: pluginEngineSwitchIntent.model,
          ...(isPluginEngineEffort(pluginEngineSwitchIntent.effort) ? { effort: pluginEngineSwitchIntent.effort } : {}),
          ...(pluginEngineTargetIsRemote && pluginEngineTargetId ? { deviceId: pluginEngineTargetId } : {}),
        }
      : pluginEngineTask && !agentSwitchIntent && currentSession.providerId
        ? {
            providerId: currentSession.providerId,
            modelId: currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL,
            ...(isPluginEngineEffort(currentSession.effort) ? { effort: currentSession.effort } : {}),
            ...(currentPluginEngineIsRemote && currentSession.agentDeviceId ? { deviceId: currentSession.agentDeviceId } : {}),
          }
        : null;
    return {
      engines: allSessionPluginEngines,
      active,
      onSelect: selectComposerPluginEngine,
      onOpen: refreshSessionPluginEngines,
    };
  }, [agentSwitchIntent, allSessionPluginEngines, currentPluginEngineIsRemote, currentSession,
    pluginEngineSwitchEligible, pluginEngineSwitchIntent, pluginEngineTask, pluginEngineTargetId,
    pluginEngineTargetIsRemote, refreshSessionPluginEngines, selectComposerPluginEngine]);

  // 模型组与供应商合并路由(model-groups.md §6.3)：普通/伙伴/SSH/目标/Orca/IM 等所有归属被控电脑的任务均可在
  // 任务中间随时切入智能路由并持续托管(发前预检、配额失败自动降级、带图切视觉、缓存过期重选，支持跨位置无缝交接)。
  // 分享来的他人任务不提供；旧电脑读不到模式时整段不出现。
  const sessionModelGroupsEligible = !!currentSession && !!deviceId && !isSharedTaskPeer(deviceId)
    && (!pluginEngineTask || sessionAgentSwitchSupported)
    && currentSession.source !== 'review'
    && currentSession.status !== 'archived';
  const activeSessionModelGroupBinding = sessionModelGroupsEligible
    ? (currentSession?.modelGroupBinding ?? null)
    : null;
  const { payload: sessionHostModelGroupsPayload, unsupported: sessionHostModelGroupsUnsupported } =
    useHostModelGroupsState(deviceId, maker, (sessionModelGroupsEligible && (modelSheetOpen || !!activeSessionModelGroupBinding)) || forkModelPickerOpen || pendingCreationModelPickerOpen);
  const sessionHostModelGroups = sessionHostModelGroupsPayload?.groups ?? null;
  const switchSessionByModelGroup = useCallback(async (
    id: string,
    overrides?: { effort?: string; taskEffort?: true; fast?: boolean | 'ultrafast' },
  ): Promise<boolean> => {
    if (!currentSession || !canUseRemoteSessionControls || controlBusy) return false;
    const deviceAtStart = deviceId;
    const group = sessionHostModelGroups?.find((item) => item.id === id);
    const sshHostId = currentSession.remoteHostId || undefined;
    // SSH 任务限定在主机可用来源；支持跨位置交接的普通任务不锁死旧位置，允许路由在本机/分享/其他电脑间挑选。
    const location = sshHostId
      ? { agentDeviceId: null, sshHostId }
      : (!agentLocationMovable ? { agentDeviceId: nextAgentDeviceId ?? null } : undefined);
    const routeName = group?.name || '';
    const sourceDeviceName = (agentDeviceId: string) =>
      remoteAgentCatalogs.find((catalog) => catalog.deviceId === agentDeviceId)?.name ?? t('models.modelGroups.anotherDevice');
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
      if (deviceIdRef.current === deviceAtStart) {
        showTransientNotice(t('models.modelGroups.picker.switchFailedWhy', { name: routeName, reason: humanizeRemoteError(err) }));
      }
      return false;
    }
    if (deviceIdRef.current !== deviceAtStart) return false;
    if (!result || result.outcome !== 'routed') {
      showTransientNotice(hostModelGroupUnavailableText(result, routeName, t, sourceDeviceName));
      return false;
    }
    // The route is relative to the controlled task's computer, just like
    // selectComposerPluginEngine's comparison of the running engine.
    const currentRoute = {
      agentKind: currentSession.agentKind,
      providerId: currentSession.providerId,
      agentDeviceId: currentPluginEngineIsRemote ? currentSession.agentDeviceId : null,
    };
    if (result.supportsDeferredSessionSelection && !isSameAcpModelRoute(currentRoute, result.route)) {
      const stage = await stageHostSessionModelGroup(maker, sessionId, id, {
        effort: overrides?.effort,
        ...(overrides?.taskEffort ? { taskEffort: true as const } : {}),
        fastMode: overrides?.fast,
        location,
      });
      if (!stage.staged) {
        // 登记被拒绝时说出原因(如任务已删除)；没被拒绝却也没登记上，才是路由此刻用不了。
        showTransientNotice(stage.error !== undefined
          ? t('models.modelGroups.picker.switchFailedWhy', {
              name: result.groupName,
              reason: isHostModelGroupTaskMissing(stage.error)
                ? t('models.modelGroups.picker.taskGone')
                : humanizeRemoteError(stage.error),
            })
          : t('models.modelGroups.picker.switchUnavailable', { name: result.groupName }));
      } else {
        if (typeof maker.getModelGroupSessionBinding === 'function') {
          void maker.getModelGroupSessionBinding(sessionId)
            .then((raw) => {
              if (deviceIdRef.current !== deviceAtStart) return;
              const binding = parseHostModelGroupSessionBinding(raw);
              if (binding) remoteSessionStore.applySessionPatch(deviceAtStart, sessionId, { modelGroupBinding: binding });
            })
            .catch(() => undefined);
        }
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
        })
      : await selectUnifiedComposerModel(
          {
            agent: route.agentKind === 'cc' ? 'claude-code' : route.agentKind,
            modelId: route.model,
            providerId: route.providerId,
            effort: route.effort ?? overrides?.effort ?? '',
            fast: route.fastMode ?? overrides?.fast ?? false,
          },
          route.agentDeviceId ? { deviceId: route.agentDeviceId } : undefined,
        );
    if (!applied) return false;
    // 记下是经哪个路由换的，有界等待绑定落盘，使下一轮发送起立即进入持续托管；显式重选路由时清空任务级思考强度覆盖，
    // 在合并路由行上显式调档（overrides.taskEffort）时保留这次指定的任务级覆盖。
    const bindOptions = overrides?.taskEffort && overrides.effort
      ? { taskEffort: true as const, taskEffortLevel: overrides.effort }
      : { taskEffort: false as const };
    await applyHostModelGroupResult(maker, sessionId, id, result, null, bindOptions);
    showTransientNotice(t('models.modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
    return true;
  }, [currentSession, canUseRemoteSessionControls, controlBusy, sessionHostModelGroups, deviceId, maker, nextAgentDeviceId,
    agentLocationMovable, currentPluginEngineIsRemote, selectComposerPluginEngine, selectUnifiedComposerModel, sessionId, showTransientNotice, t,
    remoteAgentCatalogs]);
  const detachSessionModelGroup = useCallback(async (): Promise<boolean> => {
    if (!sessionId || !deviceId || !canUseRemoteSessionControls || controlBusy) return false;
    const res = await maker.unbindModelGroupSession(sessionId);
    if (res.unbound) {
      remoteSessionStore.applySessionPatch(deviceId, sessionId, { modelGroupBinding: null });
      showTransientNotice(t('models.modelGroups.picker.detached'));
      return true;
    }
    return false;
  }, [sessionId, deviceId, canUseRemoteSessionControls, controlBusy, maker, showTransientNotice, t]);
  const updatePendingRouteDeferredEffort = useCallback((next: string) => {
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
    ).then((ok) => {
      if (ok && deviceIdRef.current === deviceAtStart && typeof maker.getModelGroupSessionBinding === 'function') {
        void maker.getModelGroupSessionBinding(sessionId)
          .then((raw) => {
            if (deviceIdRef.current !== deviceAtStart) return;
            const binding = parseHostModelGroupSessionBinding(raw);
            if (binding) remoteSessionStore.applySessionPatch(deviceAtStart, sessionId, { modelGroupBinding: binding });
          })
          .catch(() => undefined);
      }
      return ok;
    });
  }, [activeSessionModelGroupBinding, deviceId, maker, runControlAction, sessionId]);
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
    for (const candidate of expanded?.candidates ?? []) {
      if (candidate.off) continue;
      if (candidate.agentKind === 'acp') {
        const engine = findPluginEngine(allSessionPluginEngines, candidate.providerId, candidate.agentDeviceId ?? null);
        if (engine) {
          leading = { kind: 'plugin', iconDataUrl: engine.iconDataUrl ?? null };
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
  const activeManagedRouteQuickEffort = useMemo(() => {
    if (
      !activeSessionModelGroupBinding
      || activeSessionModelGroupBinding.isSourceRoute
      || !canConfigureSessionModel
      || composerPreparationIntent
    ) {
      return null;
    }
    const matchedGroup = sessionHostModelGroups?.find((item) => item.id === activeSessionModelGroupBinding.selection.id);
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
    if (activeSessionModelGroupBinding.pendingSwitch) {
      const deferredEffort = activeSessionModelGroupBinding.deferredEffort
        && (customEfforts as readonly string[]).includes(activeSessionModelGroupBinding.deferredEffort)
        ? activeSessionModelGroupBinding.deferredEffort
        : null;
      // 待切换(下一条消息起生效)时与新任务同一口径：写给任务定的档，否则路由默认档；不写「自定义」。
      // 路由列表还没读到时按电脑的回落用中档。
      return buildModelGroupTaskQuickEffort(
        matchedGroup ?? { id: activeSessionModelGroupBinding.selection.id, name: activeSessionModelGroupBinding.routeName, sources: 0 },
        deferredEffort,
        t,
        (next) => {
          if (next) updatePendingRouteDeferredEffort(next);
          else if (deferredEffort) void updatePendingRouteDeferredEffort('');
        },
        t('models.modelGroups.picker.taskEffortHint'),
      );
    }
    if (pluginEngineTask && currentSession) {
      const pluginModel = currentPluginEngine?.models.find((item) => item.id === currentSession.model);
      const efforts = pluginModel?.efforts ?? [];
      if (efforts.length < 2) return null;
      const effort = resolvePluginEngineEffort(currentPluginEngine, currentSession.model, currentSession.effort) ?? efforts[0] ?? '';
      const clampedDefault = clampRouteDefault(
        resolveSettledCandidateDefault({
          agentKind: 'acp',
          providerId: currentSession.providerId,
          model: currentSession.model,
          agentDeviceId: currentSession.agentDeviceId,
        }),
        efforts,
      );
      return {
        efforts,
        effort,
        effortLabel: effort ? t(`models.options.effortLevels.${effort}`, { defaultValue: effort }) : '',
        ...(clampedDefault ? { recommendedEffort: clampedDefault } : {}),
        hint: t('models.modelGroups.picker.taskEffortHint'),
        onChange: (next: string) => {
          const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
          if (!resolvePluginEngineEffort(currentPluginEngine, model, next)) return;
          void runControlAction(async () => {
            await maker.setModel(sessionId, model, undefined, { effort: next, fastMode: false, taskChoice: true });
          }, { effort: next });
        },
      };
    }
    if (!composerDisplaySession) return null;
    const efforts = composerCatalogModel?.efforts?.length
      ? composerCatalogModel.efforts
      : (composerDisplayRuntimeOptions?.effortOptions.map((item) => item.id) ?? []);
    if (efforts.length < 2) return null;
    const effort = composerDisplaySession.effort || efforts[0] || '';
    const clampedDefault = clampRouteDefault(
      resolveSettledCandidateDefault({
        agentKind: composerDisplaySession.agentKind,
        providerId: composerDisplaySession.providerId,
        model: composerDisplaySession.model,
        agentDeviceId: composerDisplaySession.agentDeviceId,
      }),
      efforts,
    );
    return {
      efforts,
      effort,
      effortLabel: effort ? t(`models.options.effortLevels.${effort}`, { defaultValue: effort }) : '',
      ...(clampedDefault ? { recommendedEffort: clampedDefault } : {}),
      hint: t('models.modelGroups.picker.taskEffortHint'),
      onChange: (next: string) => {
        void runControlAction(() => maker.setEffort(sessionId, next, { taskChoice: true }), { effort: next });
      },
    };
  }, [
    activeSessionModelGroupBinding,
    canConfigureSessionModel,
    composerCatalogModel?.efforts,
    composerDisplayRuntimeOptions?.effortOptions,
    composerDisplaySession,
    composerPreparationIntent,
    currentPluginEngine,
    currentSession,
    maker,
    pluginEngineTask,
    runControlAction,
    sessionHostModelGroups,
    sessionHostModelGroupsPayload?.expandedRoutes,
    sessionId,
    t,
    updatePendingRouteDeferredEffort,
  ]);
  const composerEffortShortcut = useMemo<ComposerEffortShortcut | null>(() => {
    if (!canConfigureSessionModel || composerSelectedSourceDisconnected) return null;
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
    const applyBuiltinFast = (next: boolean | 'ultrafast') => {
      if (agentSwitchIntent) {
        return writeSessionAgentSwitchIntent({ ...agentSwitchIntent, fastMode: next });
      }
      if (!pluginEngineTask) {
        return runControlAction(() => maker.setFastMode(sessionId, next), { fastMode: next });
      }
      return false;
    };
    if (activeManagedRouteQuickEffort && activeSessionModelGroupBinding) {
      const routeEffort = activeManagedRouteQuickEffort.effort || null;
      return {
        kind: 'route',
        // 没给任务定档时写路由默认档(effortLabel)，不写「自定义」。
        label: activeManagedRouteQuickEffort.effortLabel || (routeEffort ? labelOf(routeEffort) : ''),
        efforts: activeManagedRouteQuickEffort.efforts,
        effort: routeEffort,
        recommended: activeManagedRouteQuickEffort.recommendedEffort ?? null,
        recommendedLabel: t('models.modelGroups.picker.routeDefault'),
        labelOf,
        onEffortChange: activeManagedRouteQuickEffort.onChange,
        speed: !activeSessionModelGroupBinding.pendingSwitch && !pluginEngineTask && canFastBuiltin
          ? {
              value: composerPillFastOn,
              ultrafast: canUltrafastBuiltin,
              onChange: applyBuiltinFast,
            }
          : null,
        hint: activeManagedRouteQuickEffort.hint ?? null,
        followOption: activeManagedRouteQuickEffort.customOption ?? null,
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
        onEffortChange: updatePendingRouteDeferredEffort,
        hint: t('models.modelGroups.picker.taskEffortHint'),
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
          if (pluginEngineSwitchIntent) {
            return selectComposerPluginEngine({
              providerId: pluginEngineSwitchIntent.providerId,
              modelId: pluginEngineSwitchIntent.model,
              effort: valid,
              ...(pluginEngineTargetIsRemote && pluginEngineTargetId ? { deviceId: pluginEngineTargetId } : {}),
            });
          }
          if (currentSession) {
            const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
            return runControlAction(async () => {
              await maker.setModel(sessionId, model, undefined, { effort: valid, fastMode: false, taskChoice: true });
            }, { effort: valid });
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
      onEffortChange: (next) => {
        if (agentSwitchIntent) {
          return writeSessionAgentSwitchIntent({ ...agentSwitchIntent, effort: next });
        }
        return runControlAction(() => maker.setEffort(sessionId, next, { taskChoice: true }), { effort: next });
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
    maker,
    nextAgentDeviceId,
    pendingMergedSourceInfo,
    pluginEngineSwitchIntent,
    pluginEngineTargetId,
    pluginEngineTargetIsRemote,
    pluginEngineTask,
    runControlAction,
    selectComposerPluginEngine,
    sessionId,
    t,
    updatePendingRouteDeferredEffort,
    writeSessionAgentSwitchIntent,
  ]);
  // 没选中的自定义路由行尾也能调档：挑一档 = 把这个任务换到这条路由，并只给这个任务定这一档。
  const composerModelGroupRowEffort = useMemo(
    () => hostModelGroupRowEffort(
      sessionHostModelGroups ?? null,
      t('models.modelGroups.picker.taskEffortHint'),
      (id, effort) => switchSessionByModelGroup(id, effort ? { effort, taskEffort: true } : undefined),
    ),
    [sessionHostModelGroups, switchSessionByModelGroup, t],
  );
  const composerModelGroupExtra = useMemo(() => ({
    managedMeta: activeSessionModelGroupBinding
      ? {
          routeName: activeSessionModelGroupBinding.parentName ?? activeSessionModelGroupBinding.routeName,
          isSourceRoute: activeSessionModelGroupBinding.isSourceRoute,
        }
      : null,
    onDetach: activeSessionModelGroupBinding ? detachSessionModelGroup : undefined,
    quickEffort: activeManagedRouteQuickEffort,
    ...(canConfigureSessionModel && !composerPreparationIntent ? { rowEffort: composerModelGroupRowEffort } : {}),
    sourceRoutesPayload: sessionHostModelGroupsPayload,
    unsupported: sessionHostModelGroupsUnsupported,
    activeRouteId: activeSessionModelGroupBinding?.selection.id ?? null,
    memberPinned: !activeSessionModelGroupBinding,
    pendingSourceRoute:
      activeSessionModelGroupBinding?.isSourceRoute && activeSessionModelGroupBinding.pendingSwitch
        ? {
            routeId: activeSessionModelGroupBinding.selection.id,
            deferredEffort: activeSessionModelGroupBinding.deferredEffort ?? null,
            ...(activeSessionModelGroupBinding.deferredFastMode
              ? { deferredFastMode: activeSessionModelGroupBinding.deferredFastMode }
              : {}),
          }
        : null,
    onPickMerged: (routeId: string, config: MobileModelConfiguration, opts?: { taskEffort?: true; speedOnly?: true }) => {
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
          ).then((ok) => {
            if (ok && deviceIdRef.current === deviceAtStart && typeof maker.getModelGroupSessionBinding === 'function') {
              void maker.getModelGroupSessionBinding(sessionId)
                .then((raw) => {
                  if (deviceIdRef.current !== deviceAtStart) return;
                  const refreshed = parseHostModelGroupSessionBinding(raw);
                  if (refreshed) remoteSessionStore.applySessionPatch(deviceAtStart, sessionId, { modelGroupBinding: refreshed });
                })
                .catch(() => undefined);
            }
            return ok;
          });
        }
        return runControlAction(
          () => maker.setFastMode(sessionId, config.fast),
          { fastMode: config.fast },
        );
      }
      return switchSessionByModelGroup(routeId, {
        effort: config.effort,
        ...(opts?.taskEffort ? { taskEffort: true as const } : {}),
        fast: config.fast,
      });
    },
  }), [activeManagedRouteQuickEffort, activeSessionModelGroupBinding, canConfigureSessionModel, composerModelGroupRowEffort, composerPreparationIntent, detachSessionModelGroup, deviceId, maker, runControlAction, sessionId, sessionHostModelGroupsPayload, sessionHostModelGroupsUnsupported, switchSessionByModelGroup, updatePendingRouteDeferredEffort]);
  const composerModelGroupOptions = useHostModelGroupPickerOptions(
    sessionModelGroupsEligible ? sessionHostModelGroups : null,
    activeSessionModelGroupBinding?.isSourceRoute ? null : (activeSessionModelGroupBinding?.selection.id ?? null),
    (id) => switchSessionByModelGroup(id),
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
  const sessionModelGroupSwitchOffer = useHostModelGroupSwitchOffer(
    sessionId,
    sessionModelGroupsEligible && canConfigureSessionModel && errorBannerShowing,
    maker,
    `${inputProjection.error ?? ''}:${tailBannerState?.kind === 'error-tail' ? tailBannerState.clientId : ''}:${currentSession?.model ?? ''}:${currentSession?.providerId ?? ''}:${currentSession?.agentDeviceId ?? ''}`,
    providerGroupExhausted,
  );
  const applyModelGroupSwitchOffer = useCallback(async (offer: HostModelGroupSwitchOffer, source: 'queue' | 'tail') => {
    if (!currentSession || !canConfigureSessionModel || controlBusy) return;
    const capturedRecoveryClientId = readCurrentRecoveryClientId();
    const applied = offer.agentKind === 'acp'
      ? await selectComposerPluginEngine({
          providerId: offer.providerId,
          modelId: offer.model,
          ...(offer.agentDeviceId ? { deviceId: offer.agentDeviceId } : {}),
          ...(isPluginEngineEffort(offer.effort) ? { effort: offer.effort } : {}),
        })
      : await selectUnifiedComposerModel(
          {
            agent: offer.agentKind === 'cc' ? 'claude-code' : offer.agentKind,
            modelId: offer.model,
            providerId: offer.providerId,
            effort: offer.effort ?? '',
            fast: offer.fastMode ?? false,
          },
          offer.agentDeviceId ? { deviceId: offer.agentDeviceId } : undefined,
        );
    if (!applied) return;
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
    if (source === 'tail') {
      await continueTailBanner();
    } else if (inputProjection.errorRetryText) {
      retryQueueErrorWithRecovery(capturedRecoveryClientId);
    } else if (canContinueError) {
      continueQueueError();
    }
  }, [currentSession, canConfigureSessionModel, controlBusy, readCurrentRecoveryClientId, selectComposerPluginEngine, selectUnifiedComposerModel, maker, sessionId,
    continueTailBanner, inputProjection.errorRetryText, retryQueueErrorWithRecovery, canContinueError, continueQueueError]);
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
  const formatSwitchOfferLabel = useCallback((offer: HostModelGroupSwitchOffer) => {
    const model = formatHostModelGroupSwitchOfferModel(
      offer,
      t,
      (agentDeviceId) =>
        remoteAgentCatalogs.find((catalog) => catalog.deviceId === agentDeviceId)?.name
        ?? switchOfferRemoteCatalogs.find((catalog) => catalog.deviceId === agentDeviceId)?.name
        ?? t('models.modelGroups.anotherDevice'),
    );
    return t('models.modelGroups.switchOffer.button', {
      model,
      defaultValue: `Switch to ${model}`,
    });
  }, [remoteAgentCatalogs, switchOfferRemoteCatalogs, t]);

  const selectComposerFlatModel = useCallback((option: MobileModelOption) => {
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
    void (async () => {
      // 扁平目录来自被控电脑，选中后 Agent 改回被控电脑运行，来源走默认路由。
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
        await writeSessionAgentSwitchIntent({
          targetAgentKind: sessionAgentKind,
          model: option.id,
          providerId: null,
          ...(next.effort ? { effort: next.effort } : {}),
          fastMode: next.fastMode,
          ...location,
        });
        return;
      }
      await runControlAction(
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
        },
      );
    })();
  }, [agentLocationMovable, agentSwitchIntent, canUseRemoteSessionControls, currentSession, modelSheetAgentKind, modelSheetCapabilities, modelSheetSelection?.effort, modelSheetSelection?.fastMode, modelSelectionUsesWindowIntent, orcaModelSelectionUsesIntent, pluginEngineSwitchIntent, runControlAction, sessionAgentKind, setComposerModel, writeSessionAgentSwitchIntent, canStageModelWindowSelection]);
  const browseComposerModelAgent = useCallback((next: MobileSessionAgentKind) => {
    if (next === modelSheetAgentKind) return true;
    if (next !== sessionAgentKind && !sessionAgentSwitchSupported) return false;
    setModelSheetAgentKind(next);
    return true;
  }, [modelSheetAgentKind, sessionAgentKind, sessionAgentSwitchSupported]);
  const changeComposerSelectedEffort = useCallback((effort: string) => {
    if (!canConfigureSessionModel) return;
    // 跨引擎、换位置、插件引擎切回内置或 Orca 同引擎 intent:改 intent 本身(保留已有位置),
    // 否则 setEffort 的值会在发送时被 intent 里的旧值盖回。
    if (
      (pluginEngineTask || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent || modelSheetAgentKind !== sessionAgentKind || intentChangesAgentLocation(agentSwitchIntent))
      && agentSwitchIntent?.targetAgentKind === modelSheetAgentKind
    ) {
      void writeSessionAgentSwitchIntent({ ...agentSwitchIntent, effort });
      return;
    }
    if (pluginEngineTask) {
      // 插件引擎任务的思考深度随模型一起经 set-model 交给引擎(Desktop 同一条路)；带 taskChoice 以保留托管绑定并记住目标档位。
      if (!agentSwitchIntent && currentSession) {
        const model = currentSession.model || PLUGIN_ENGINE_DEFAULT_MODEL;
        if (!resolvePluginEngineEffort(currentPluginEngine, model, effort)) return;
        void runControlAction(async () => {
          await maker.setModel(sessionId, model, undefined, { effort, fastMode: false, taskChoice: true });
        }, { effort });
      }
      return;
    }
    if (modelSheetAgentKind === sessionAgentKind) {
      void runControlAction(() => maker.setEffort(sessionId, effort, { taskChoice: true }), { effort });
    }
  }, [agentSwitchIntent, canConfigureSessionModel, currentPluginEngine, currentSession, maker, modelSheetAgentKind,
    modelSelectionUsesWindowIntent, orcaModelSelectionUsesIntent, pluginEngineTask, runControlAction, sessionAgentKind,
    sessionId, writeSessionAgentSwitchIntent]);
  const changeComposerSelectedFastMode = useCallback((enabled: boolean | 'ultrafast') => {
    if (!canConfigureSessionModel) return;
    if (
      (pluginEngineTask || modelSelectionUsesWindowIntent || orcaModelSelectionUsesIntent || modelSheetAgentKind !== sessionAgentKind || intentChangesAgentLocation(agentSwitchIntent))
      && agentSwitchIntent?.targetAgentKind === modelSheetAgentKind
    ) {
      void writeSessionAgentSwitchIntent({ ...agentSwitchIntent, fastMode: enabled });
      return;
    }
    // 插件引擎没有 Fast。
    if (modelSheetAgentKind === sessionAgentKind && !pluginEngineTask) {
      void runControlAction(() => maker.setFastMode(sessionId, enabled), { fastMode: enabled });
    }
  }, [agentSwitchIntent, canConfigureSessionModel, maker, modelSheetAgentKind, modelSelectionUsesWindowIntent,
    orcaModelSelectionUsesIntent, pluginEngineTask, runControlAction, sessionAgentKind, sessionId,
    writeSessionAgentSwitchIntent]);
  const toggleComposerModelPicker = useCallback(() => {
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
  }, [agentSwitchIntent, canConfigureSessionModel, modelSheetOpen, sessionAgentKind]);

  // 账号限额按需拉取(会话信息面板打开时):优先走 Codex app-server 权威控制面,
  // 同时拿窗口和 reset credits。老被控端没有新通道时回退既有只读 usage channel;
  // 两条都失败则静默保留当前快照——限额是补充信息,不打断会话操作。
  const refreshAccountUsage = useCallback(async () => {
    if (!localCodexRateLimitControl) {
      setAccountUsage(null);
      setCodexRateLimits(null);
      setCodexResetRetryKey(null);
      return;
    }
    try {
      const snapshot = await maker.getCodexRateLimits(accountProviderId === 'openai' ? undefined : accountProviderId);
      // 迟到结果仍按账号控制快照的会话归属校验。
      if (accountControlScopeRef.current !== accountControlScope) return;
      setCodexRateLimits(snapshot);
      setAccountUsage(snapshot.rateLimits);
    } catch (err) {
      if (accountControlScopeRef.current !== accountControlScope) return;
      // 权威控制面读取失败后只能降级为只读用量；旧 offer / retry key 不得继续可消费。
      setCodexRateLimits(null);
      setCodexResetRetryKey(null);
      if (accountProviderId !== 'openai' || !shouldFallbackToLegacyCodexUsage(err)) {
        // 账号切换期间 legacy cache 仍可能属于旧 workspace；等待下一次权威读取。
        setAccountUsage(null);
        return;
      }
      try {
        const snapshot = await maker.getAccountUsage('codex', accountProviderId === 'openai' ? undefined : accountProviderId);
        if (accountControlScopeRef.current !== accountControlScope) return;
        setAccountUsage(snapshot);
      } catch {
        // 静默:通道不支持 / 网络瞬断都不打扰用户。
      }
    }
  }, [localCodexRateLimitControl, maker, sessionId, accountProviderId, accountControlScope]);

  // reset 只接受 desktop read 签发的 UUID。网络等结果不明的失败保留同一幂等键；
  // Desktop 明确拒绝的 stale offer 则立即作废并刷新，避免反复提交已失效凭证。
  const resetCodexRateLimits = useCallback(async () => {
    const offer = codexRateLimits?.resetOffer;
    const idempotencyKey = codexResetRetryKey ?? offer?.idempotencyKey;
    if (!idempotencyKey || codexResetBusy) return;
    // Offer TTL 只由签发它的 Desktop 时钟判定，避免手机/桌面时钟偏差误杀有效凭证。
    // refresh 已明确换 key 时仍先刷新并要求用户重新确认当前 credit。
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

  const loadExtraDirBrowsePath = useCallback(async (targetPath: string) => {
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
  }, [currentSession, deviceId, maker, openLink]);

  const toggleExtraDirBrowser = useCallback(() => {
    if (!currentSession || currentSession.workspaceKind !== 'project') return;
    const nextOpen = !extraDirBrowseOpen;
    setExtraDirBrowseOpen(nextOpen);
    if (nextOpen) {
      void loadExtraDirBrowsePath(currentSession.workingDir?.trim() || '~');
    }
  }, [currentSession, extraDirBrowseOpen, loadExtraDirBrowsePath]);

  const backToTaskList = useTaskListBack();
  const goBackToHome = companionChat && !companionEntry.threadRootSessionId ? backToTaskList : goBackOneLevel;
  const deferredGoBackToHome = useCallback(() => {
    if (!deferSendNavigation(goBackToHome)) goBackToHome();
  }, [deferSendNavigation, goBackToHome]);
  // Dragging the floating list on to full screen is a way back: the list
  // becomes Home where it is, so this pop skips the slide.
  const [sessionListDrawerDismissingToHome, setSessionListDrawerDismissingToHome] = useState(false);
  // Home, not one step back: a task opened from a teammate's chat sits above it.
  const goHomeFromDrawer = backToTaskList;
  const dismissSessionListDrawerToHome = useCallback(() => {
    if (sessionListDrawerClosingRef.current || pendingDrawerNavigationRef.current) return;
    navigation.setOptions({ animation: 'none' });
    // iOS hosts the drawer inside this route: the pop takes the full-screen
    // list along and Home shows in its place, with no frame of the task between.
    // Android draws it above the routes, so it must unmount before the screen
    // changes, as with every drawer navigation.
    if (Platform.OS !== 'ios') { queueDrawerNavigation(goHomeFromDrawer); return; }
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerDismissingToHome(true);
  }, [goHomeFromDrawer, navigation, queueDrawerNavigation]);
  useEffect(() => {
    if (!sessionListDrawerDismissingToHome) return;
    // One frame after the options commit, so the pop already has no animation.
    const frame = requestAnimationFrame(goHomeFromDrawer);
    return () => cancelAnimationFrame(frame);
  }, [goHomeFromDrawer, sessionListDrawerDismissingToHome]);
  const sessionListDrawerResize = useMemo(() => wideSessionNav.resizeBounds ? {
    bounds: wideSessionNav.resizeBounds,
    onResize: sidebarWidthPreference.setWidth,
    home: { width: windowDimensions.width, open: dismissSessionListDrawerToHome },
  } : undefined, [dismissSessionListDrawerToHome, sidebarWidthPreference.setWidth,
    wideSessionNav.resizeBounds, windowDimensions.width]);

  // chip「打开」:文件 → Quick Look 预览页(带行号),目录 → 文件浏览器定位。
  // 点击与长按菜单的「快速预览 / 打开文件浏览器」共用这一条。
  // workdir 外文件(relPath 为 null)预览页走 absPath 单文件模式(被控端
  // absPath 取件通道,无同目录翻页);workdir 外目录在 chip 层就不点亮,
  // 不会走到这里(canOpenChatPathChip)。
  const openChatPathTarget = useCallback((target: ChatFilePathTarget) => {
    // 伙伴结果卡里的文件属于子任务:按 target.scope 打开,缺省为本会话。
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

  // chip 长按菜单(浮动面板,ContextSheet/模型选择面板同款):target 即开关。
  const [chipMenuTarget, setChipMenuTarget] = useState<ChatFilePathTarget | null>(null);
  const [chipShareBusy, setChipShareBusy] = useState(false);

  // 聊天正文文件 chip 上下文(消息树内 inline chip 经 context 消费,不走多层 prop):
  // stat 走被控端 fs:stat-path(失败由 verdict 层归为 unknown 乐观点亮)。
  // openLink 握手按 context 生命周期收敛为一次:一条长转录可触发上百次 stat,
  // 每次 stat 前都完整握手会以 2 倍往返打满 device-link 通道,把用户操作挤在
  // 队尾(2026-07 线上实捉:整机点按延迟秒级)。任一 stat 失败(多半是链路掉了)
  // 即作废缓存的握手,下一次验证重新握手,断链自愈语义不变。
  // connectionEpoch 在 deps 里确保同 deviceId 断线重连时 memo 重建、linkReady 作废,
  // 避免复用旧 transport epoch 上已 resolve 的握手 promise。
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
            // SSH workdir 外路径不能打被控桌面的本地 fs:stat-path(那是另一台机器);
            // 抛出占位错误让 verdict 层归为 unknown 乐观点亮,点开后由 media:fetch + ssh 取件。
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

  /** chip 菜单「导出 / 分享」:优先复用完整文件缓存，后台复验版本，再交给系统分享单。
   *  workdir 外文件(relPath 为 null)改走被控端 media:fetch 绝对路径取件
   *  (xdt-file://open?path=…,与文件浏览器 gallery / 预览页 absPath 模式同一通道)。 */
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
          { maker, deviceId, openLink, presignGet, stream: false, deleteOssObject },
          target.absPath,
          sshContext,
        );
      } else {
        url = await exportRemoteFileToUrl(
          { maker, deviceId, openLink, presignGet, deleteOssObject },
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
      // 只关本次分享对应的菜单:分享期间用户可能已关闭并长按另一 chip 打开新菜单
      setChipMenuTarget((prev) =>
          prev?.absPath === target.absPath ? null : prev,
        );
    } catch (err) {
      Alert.alert(t('session.screen.shareFailedTitle'), formatRemoteError(err));
    } finally {
      setChipShareBusy(false);
    }
  }, [auth, chipShareBusy, currentSession?.remoteHostId, currentSession?.workingDir, deviceId, maker, openLink, sessionId]);

  /** chip 长按菜单动作分发。除「分享」(异步、行内 busy)外均即时执行并关面板。 */
  const handleChipMenuAction = useCallback((key: ChatFileChipMenuActionKey, target: ChatFilePathTarget) => {
    switch (key) {
      case 'open':
        setChipMenuTarget(null);
        openChatPathTarget(target);
        return;
      case 'revealInBrowser':
        // workdir 外文件没有该菜单项(chatFileChipMenuRows 已裁),这里仅类型收窄。
        if (target.relPath === null) return;
        setChipMenuTarget(null);
        router.push({
          pathname: '/files/[sessionId]',
          params: { sessionId: target.scope?.sessionId ?? sessionId, deviceId, deviceName, relPath: parentRelPath(target.relPath) ?? '' },
        });
        return;
      case 'sendToSession': {
        // 与文件浏览器「发送到会话」同一实现:@ 引用合入 store 草稿(merge 内已
        // 持久化),再走统一 draft setter 同步回本屏 state + draftRef——裸 setState
        // 会漏更 draftRef,语音输入 readCurrentDraft 读到旧值时会覆盖掉 @ 引用。
        // workdir 外文件没有 relPath,@ 引用直接给被控端绝对路径(agent 可消费)。
        // 子任务的相对路径对本会话无意义,改给被控端绝对路径。
        const merged = mergePathIntoComposerDraft(
          sessionId,
          (target.scope ? null : target.relPath) ?? target.absPath,
          target.kind === 'directory' ? 'dir' : 'file',
        );
        const mergedDocument = readComposerDocumentDraftSync(sessionId);
        if (mergedDocument) {
          applyComposerDocument(mergedDocument, { persist: false });
          composerInputRef.current?.applyDocumentAndSetSelectionToEnd(mergedDocument);
        } else {
          applyComposerDraft(merged, { persist: false });
          composerInputRef.current?.applyDocumentAndSetSelectionToEnd(composerDocumentRef.current);
        }
        setChipMenuTarget(null);
        return;
      }
      case 'copyPath':
        // 对齐桌面「复制文件路径」:保留远端原始绝对路径,不换算本机形态。
        // 反馈与文件浏览器一致:成功短暂提示「已复制路径」,失败明确告知(不再静默吞掉)。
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

  // 会话菜单元数据操作(重命名 / 置顶 / 归档 / 删除 / 恢复)乐观写:与首页
  // patchHomeSession 同一写序契约——守卫 / 队列 / 在途登记用 app 级单例
  //(sessionMetaWriteGuard / sessionMetaWriteQueue / sessionPendingWrites),
  // 首页与本页是同组元数据写的两个入口,写序必须跨页面共享(review P1:首页
  // 置顶在退避中,本页取消置顶——实例级守卫感知不到对方,退避恢复后旧写覆盖
  // 新写)。归档、删除共用列表事务；RPC
  // 经共享队列串行出网;成功仅在本笔仍是最新写时用回包对账,失败时最新写整体
  // 还原会话对象(归档 / 删除把行移出了列表,反向 patch 复活不了)、非最新写
  // requestReseed 收敛,并 Alert 提示(人可能已回到首页,会话页 error 条看不见)。
  const { patchSession: patchSessionFromList } = useSessionListActions({ preferredRpcDeviceId: deviceId });
  const patchSessionMeta = useCallback((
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
    // 出网沿用本页路由设备;乐观 patch / 回滚 / reseed 落行真实所在的物理 shard(与首页
    // 同一解析):re-link 后两者可能不同,按路由 id 落 shard 会让归档移行落空、回滚插错 shard。
    const { rpcDeviceId, shardId } = resolveSessionWriteDevices(sessionId, session, deviceId)
      ?? { rpcDeviceId: deviceId, shardId: deviceId };
    // 写序登记、出网链路、对账/回滚全部对齐首页字段级契约(review P1/P2 多轮:守卫
    // 是跨页面单例,粒度必须与首页一致):writeGuardFields 登记(delete/archive 移行
    // 写取代全字段),retryPatchWhileLatest 让位屏障 + preSend 发送点断言 + 瞬时重试,
    // pickWriteFields 字段级对账/回滚。
    const fields = Object.keys(patch);
    const write = sessionMetaWriteGuard.begin(sessionId, writeGuardFields(patch));
    remoteSessionStore.applySessionPatch(shardId, sessionId, patch as Partial<RemoteSession>);
    // 在途登记 + 共享队列:本页写同样遮蔽 push 回流 / 全量对账,并与首页写同字段串行。
    const releasePending = sessionPendingWrites.track(sessionId, fields);
    void (async () => {
      try {
        const updated = await withNewSessionCreationRemoval(sessionId, rpcDeviceId, patch.status,
          () => sessionMetaWriteQueue.enqueue(sessionId, fields, () => retryPatchWhileLatest(
          write.isLatest,
          // preSend:重连等待(最长 1.5s)之后、真正出网之前再查一次让位——本页同
          // 字段连续两次操作时,前笔在等待中被取代不得再发出(review P2)。
          (assertStillLatest) => invoke<RemoteSession>(
            rpcDeviceId,
            'local-db:sessions:patch-meta',
            [sessionId, patch],
            { preSend: assertStillLatest },
          ),
        )), write.isLatest);
        if (updated && write.isLatest()) {
          // 字段级对账 + updatedAt 单调下限(同首页):整对象覆盖会冲掉其它字段
          // 上并发写的乐观值。
          const currentUpdatedAt = remoteSessionStore.getSessions()
            .find((s) => s.id === sessionId)?.updatedAt ?? null;
          remoteSessionStore.applySessionPatch(
            shardId,
            sessionId,
            pickWriteFields(updated, fields, currentUpdatedAt),
          );
          // 与首页成功分支同口径(review P1):在途期间被遮的同字段外部更新可能晚于
          // 本机写落库——回包是旧值,命中遮蔽留痕即 reseed 收敛。
          if (sessionPendingWrites.consumeMaskedPush(sessionId, fields)) {
            remoteSessionStore.requestReseed(shardId);
          }
        }
      } catch (err) {
        if (write.isLatest()) {
          if (fields.includes('status') && isExplicitRemoteNotFoundError(err)) {
            // A cached mobile row can outlive its desktop session. An exact
            // NOT_FOUND proves that the remote row is gone, so retire the
            // local mirror instead of restoring a row that can never sync.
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
            // 归档/删除/恢复失败:行可能已被移出列表,反向 patch 复活不了,整对象
            // 插回原物理 shard。回滚设备名优先取 shard 当前值(同首页 review P2 教训):
            // 用旧 stamp 会把整台设备改名。先释放本笔在途登记:upsertDeviceSession
            // 会挡掉 status 在途、已被乐观移出的行。
            releasePending();
            const shardName = remoteSessionStore.getSessions()
              .find((s) => s.deviceLinkDeviceId === shardId)?.deviceLinkDeviceName
              ?? session.deviceLinkDeviceName
              ?? shardId;
            remoteSessionStore.upsertDeviceSession(shardId, shardName, session);
          } else {
            // 置顶/重命名失败:只还原本笔字段,不整对象覆盖其它字段的并发写。
            const currentUpdatedAt = remoteSessionStore.getSessions()
              .find((s) => s.id === sessionId)?.updatedAt ?? null;
            remoteSessionStore.applySessionPatch(
              shardId,
              sessionId,
              pickWriteFields(session, fields, currentUpdatedAt),
            );
          }
        }
        // 无论是否最新写都 reseed:回滚可能吞并行结果 / 被遮的外部值 / 被让位前笔
        // 污染的快照值(与首页失败分支同口径);离线时 reseed 失败无害。
        remoteSessionStore.requestReseed(shardId);
        Alert.alert(t('session.screen.operationFailed'), humanizeRemoteError(err));
      } finally {
        releasePending();
      }
    })();
  }, [currentSession, deviceId, goBackToHome, invoke, maker, patchSessionFromList, prepareSessionRemovalAdvance, sessionId, sessionSubscriptionIdentity, t]);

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

  const closeSideChatSession = useCallback(async (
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
  }, [
    confirmSideChatClose,
    deviceId,
    deviceName,
    invoke,
    maker,
    prepareSessionRemovalAdvance,
    router,
    sessionId,
    sessionSubscriptionIdentity,
  ]);

  const closeCurrentSideChat = useCallback((onConfirmed?: () => void) => {
    if (!currentSession || !canCloseCurrentSideChat) return;
    const owner = getMobileAuthOwner();
    void closeSideChatSession(currentSession, onConfirmed ? { onConfirmed } : undefined).catch(() => {
      if (isMobileAuthOwnerCurrent(owner)) {
        Alert.alert(t('session.screen.operationFailed'), t('session.sideChat.closeFailed'));
      }
    });
  }, [canCloseCurrentSideChat, closeSideChatSession, currentSession, t]);

  // 插件卡片「立即归档」走与菜单相同的流程;合并后自动归档在离开任务页时进行(与电脑端同一规则)。
  const archiveFromCard = useCallback(() => {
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
  }, [currentSession?.orcaRole, deviceId, invoke, patchSessionMeta, sessionId, sessionSourceForSchedule, t]);
  useTaskAutoArchive({
    session: currentSession?.id === sessionId ? currentSession : null,
    deviceId,
    invoke,
    // 普通任务页才自动收走:主机托管、协同成员、伙伴与侧聊不算(与电脑端一致)。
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
      // 请求往返期间切走 session(甚至切走又切回)或另发起了新请求 → 代际已变,丢弃这个 stale 预览,
      // 别把它画到当前在屏的 session 上。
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
      // 仅当代际未变(仍是本次请求)才清 busy,避免误清切走 / 新发起后的 busy。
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
  }, [auth.getAccessToken, probeFailedOutboxCreationForEdit, deviceId, deviceName, maker, router, sessionId, t]);

  const forkAtMessage = useCallback((clientId: string, draft?: MobileMessageDraft) => {
    if (!deviceId || messageActionBusy) return;
    // 文案走 i18n(与本页其它 Alert 同规):mobile 支持 en / ja / ko,硬编码中文会让
    // 非中文环境看到中文弹窗。四语措辞与 desktop 的 chat.messageActionBar.fork* 对齐。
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

  // 跨电脑来源按宿主记录的设备打开；无前缀的历史来源仍属于当前任务所在设备。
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

  // 群聊来源标签点击:进入对应群聊并定位到发言或话题（对齐桌面 botGroupSourcePath）。
  const openSourceGroup = useCallback((group: { groupId: string; messageId?: string; threadRootId?: string }) => {
    if (isSharedTaskPeer(deviceId)) return;
    const id = group.groupId.trim();
    if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return;
    const uuidRe = /^[0-9a-f-]{36}$/i;
    const messageId = group.messageId?.trim();
    const validMessageId = messageId && uuidRe.test(messageId) ? messageId : undefined;
    const threadRootId = group.threadRootId?.trim();
    const validThreadRootId = validMessageId && threadRootId && uuidRe.test(threadRootId) ? threadRootId : undefined;
    router.push({
      pathname: '/companions/groups/[groupId]',
      params: {
        groupId: id,
        ...(validMessageId ? { messageId: validMessageId } : {}),
        ...(validThreadRootId ? { threadRootId: validThreadRootId } : {}),
      },
    });
  }, [deviceId, router]);

  // 「从手机 / 电脑「X」发送」设备标签点击:打开设备详情。设备清单已加载且不含该设备时
  // 直接提示已移除;清单还没拉到时照常进入详情页,由详情页给出「未找到」。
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

  // 正文里会话深链 chip(xdt-maker://session/<id>[?message=<clientId>])点击:
  // 同会话带锚点 → setParams 原地定位(不 push 同页新栈帧);跨会话 → 反查所属
  // 设备后 push,锚点透传给目标屏的 focusClientId 流程。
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
    // 设备口径与 devices/index openSession 一致:可达优先(canonical → 物理 → 注册表);
    // 列表里没有的(已归档 / 尚未同步)退回深链冻结设备、当前任务所在设备。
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
    // Keep the source route even when the link revisits a task already in the stack.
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

  // 长按/操作条「复制消息链接」:复制带消息锚点的会话深链,可跨端粘贴跳转。
  // 冻结当前任务所在设备:目标归档 / 未同步后,从别的电脑的任务里点开也能找到它。
  const copyMessageLink = useCallback((clientId: string) => {
    if (!sessionId) return;
    void copyMessageText(buildMobileSessionMessageDeepLink(sessionId, clientId, { session: currentSession, deviceId }));
  }, [currentSession, deviceId, sessionId]);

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

  // Read messages through the ref: this callback reaches every row via `actions`, so a
  // `messages` dependency would re-render all visible rows (Markdown included) on every
  // streaming flush. The lookup only needs the list as it is at tap time.
  const addMessageToComposer = useCallback((clientId: string) => {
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
  }, [applyComposerDocument, canUseComposer, currentSession, deviceId, sessionId]);

  const deleteMessage = useCallback((clientId: string) => {
    if (!deviceId || messageActionBusy) return;
    // 运行中能否删由被控端判定:点停止后本地运行态可能晚于被控端收敛,
    // 不能拿它挡住已经停下的任务。被控端拒绝(SESSION_RUNNING)时再提示等回复结束。
    Alert.alert(t('session.screen.deleteMessageTitle'), t('session.screen.deleteMessageBody'), [
      { text: t('session.common.cancel'), style: 'cancel' },
      {
        text: t('session.screen.deleteMessageAction'),
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setMessageActionBusy({ clientId, kind: 'delete' });
            setError(null);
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
              );
            } catch (err) {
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
      // applySessionPatch 按显式 sessionId 写目标 session 的分片,与当前浏览无关,即使用户已切走
      // 也必须执行,否则该 session 的回撤结果丢失——不受下面 guard 影响。
      remoteSessionStore.applySessionPatch(deviceId, sessionId, updated);
      if (rewindRequestSeqRef.current !== seq) {
        // 远端 rewind 已成功，但这个页面代际不再拥有目标会话的消息写权限。
        // 失效内存/磁盘窗口并登记刷新；当前若已切回会自动 load，否则下次打开重拉。
        remoteSessionStore.invalidateSessionMessageWindow(sessionId, deviceId);
        return;
      }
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
  }, [applyComposerDocument, deviceId, maker, messageActionBusy, requestSync, rewindState, sessionId]);

  const pinPermissionActions = activePendingKind === 'permission' && !activePendingCollapsed;
  const expandedPendingSurface = pendingInteractionFullHeight && activePendingKind !== 'issue_confirm';
  const pendingInteractionDock = sessionOperationLayout.composerSlot === 'pending-interaction';
  const dockKeyboardFollow = Platform.OS === 'ios' && composerDock.enabled && nativeComposerFrameAvailable
    && adaptiveWindow.regions.length === 0
    && (sessionOperationLayout.composerSlot === 'editable' || pendingInteractionDock)
    && !shareSelectionActive && !isSharedTaskAccessRevoked;
  const companionHeaderShown = companionChat && !!companionResource && !shareSelectionActive;
  const headerNode = (
    <>
    <Stack.Screen options={{ gestureEnabled: stackGestureEnabled }} />
    {companionHeaderShown ? (
        <>
      {horizontalSystemHeader || adaptiveWindow.barEdge !== 'none' ? null : (
            <Stack.Screen options={COMPANION_NATIVE_HEADER_OPTIONS} />
          )}
      {companionEntry.threadRootSessionId ? (
            <ChatIdentityHeader routeOwnsBackdrop nativeHeader={horizontalSystemHeader}
        testIDPrefix="companion.thread" mark={companionPortrait(32)} title={t('groupChat.thread.title')}
        subtitle={companionName} identityLabel={t('groupChat.thread.title')} onBack={deferredGoBackToHome} />
          ) : (
            <CompanionHeader key={`${auth.accountGeneration}:${deviceId}:${companionResource.ref.id}`}
        nativeHeader={horizontalSystemHeader}
        resource={companionResource} deviceId={deviceId} deviceName={deviceName} online={companionOnline} avatarOnline={companionAvatarOnline}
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
              horizontalSystemHeader={horizontalSystemHeader}
              statusRowReserve={sharedStatusRowTrailingReserve(adaptiveWindow, nativeHeaderHeight)}
              currentSession={currentSession}
              diffCount={diffCount}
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
              messageCount={Math.max(messages.length, currentSession?._count?.messages ?? 0)}
              messageOnly={sessionManagedByHost}
              onBack={sessionListDrawerOverlayMounted ? closeSessionListDrawer : deferredGoBackToHome}
              noticeOverride={currentSession?.source === 'side-chat'
                ? t('session.sideChat.fromMain', { title: sideChatParent?.title || t('session.sideChat.mainTask') }) : undefined}
              onOpenSessionList={!paneLayout.persistent && wideSessionNav.enabled ? openSessionListDrawer : undefined}
              onNewSession={paneLayout.persistent ? handleDrawerNewSession : undefined}
              onOpenFiles={() => {
                if (!currentSession?.workingDir) return;
                guardedPush({
                  pathname: '/files/[sessionId]',
                  params: { sessionId, deviceId, deviceName },
                });
              }}
              onOpenSettings={() => openSessionMenu('menu')}
              onOpenUsage={() => openSessionMenu('info')}
              onTitleDoubleTap={currentSession && !isDeviceAccessRevoked
                && sessionMenuAllowsRename(currentSession, sessionManagedByHost)
                ? () => openSessionMenu('rename')
                : undefined}
              onOpenRemoteDesktop={() => {
                if (!deviceId) return;
                guardedPush({
                  pathname: '/devices/desktop/[deviceId]',
                  params: { deviceId, deviceName },
                });
              }}
              liveScreen={taskLiveScreens[0] ? {
                label: taskLiveScreens[0].name,
                onPress: () => openTaskLiveScreen(taskLiveScreens[0]),
              } : undefined}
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
              onToggleSearch={() => {
                if (searchOpen) closeSearch();
                else setSearchOpen(true);
              }}
              pendingCount={pending.length}
              queueCount={visiblePendingQueue.length}
              queuePaused={(inputProjection ? isQueueEffectivelyPaused(inputProjection) : false) && visiblePendingQueue.length > 0}
              remoteUnavailableReason={remoteUnavailableReason}
              searchOpen={searchOpen}
              title={isDeviceAccessRevoked
                ? t('session.screen.accessRevokedShort')
                : currentSession?.source === 'side-chat' ? t('session.sideChat.title')
                : // 哨兵先过投影再进兜底链:会话头是发出第一句话后停留最久的位置,
                  // 原样显示会把内部哨兵 "New Maker" 摆在标题栏上。
                  projectDraftSessionTitle(currentSession?.title, t('session.menu.unnamedTitle'))
                  || currentSession?.workingDir
                  || (visibleConnectionError ? t('session.screen.sessionNotSynced') : deviceName || t('session.screen.conversationFallback'))
          }
        />
      )}
    </>
  );
  return (
    <GestureDetector gesture={sessionListDrawerPullGesture}>
    <View style={styles.safeArea} testID="session.screen">
      <WallpaperBackdrop />
      <PaneViewportProvider value={detailViewport}>
      <ComposerKeyboardAvoidingView
        keyboard={keyboardState}
        // iOS composer dock: the spacer / lift below follow the keyboard per frame instead.
        enabled={!dockKeyboardFollow}
        // 抽屉开着时把背后内容从读屏树里摘掉:iOS 用 accessibilityElementsHidden
        // (与抽屉侧 accessibilityViewIsModal 配对),Android 用 importantForAccessibility
        // ——后者才对 TalkBack 生效(与 ComposerRichInput 的双平台配对惯例一致)。
        accessibilityElementsHidden={sessionListDrawerOverlayMounted}
        behavior={nativeShellLayout.keyboardAvoidingBehavior}
        importantForAccessibility={sessionListDrawerOverlayMounted ? 'no-hide-descendants' : 'auto'}
        keyboardVerticalOffset={nativeShellLayout.keyboardVerticalOffset}
        style={[styles.keyboard, { marginLeft: paneLayout.detail.x, marginRight: Math.max(0, windowDimensions.width - paneLayout.detail.x - paneLayout.detail.width) }]}
      >
        {Platform.OS === 'ios' ? (
          <SessionHeaderNativeBlur height={topChromeHeight} horizontalOutsets={blurOutsets}
            fadeInside={companionHeaderShown ? CHAT_HEADER_BLUR_FADE_INSIDE : undefined} />
        ) : null}
        <SessionChromeLayer
          hiddenFromAccessibility={sessionListDrawerOverlayMounted}
          left={paneLayout.detail.x}
          viewport={detailViewport}
          width={paneLayout.detail.width}
        >
        <View ref={topOverlayRef} onLayout={handleTopOverlayLayout} pointerEvents="box-none" style={styles.sessionChrome} testID="session.chrome">
          {/* Android 顶栏与首页顶栏同一底:半透明 surface + 模糊,消息从下面滚过时能透出一点。 */}
          {Platform.OS !== 'ios' && !companionChat ? (
            <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="session.chromeFrost">
              <BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />
            </View>
          ) : null}
          {/* iOS chat headers sit on the task header's feathered blur; an opaque band left a hard edge. */}
          <View style={[styles.sessionChromeContent, { paddingTop: sessionHeaderTop }, companionChat && Platform.OS !== 'ios' && { backgroundColor: colors.surface }]}>
            {headerNode}

            {!companionChat && !isSharedTaskAccessRevoked && !isSharedTaskPeer(deviceId) && !currentSession?.orcaRemoteLead && currentSession?.createdBySession ? (
              <SessionOriginBanner
                origin={currentSession.createdBySession}
                hostDeviceId={deviceId}
                onOpenSession={openOriginSession}
              />
            ) : null}

            {cloudHomeActor && cloudHomeUnreachable ? (
              <CloudHomeUnreachableNotice deviceName={deviceName} onSwitch={() => router.push({
                pathname: '/companions/cloud/[actorId]',
                params: { actorId: cloudHomeActor.id, botId: cloudHomeActor.externalId, deviceId, deviceName,
                  title: resolveRemoteText(companionResource!.display.title, i18nInstance.language) },
              })} />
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
                  if (bannerRetriesHistory) void loadEarlierMessages();
                  else void requestSync({ reason: 'manual', replaceMessages: false });
                }}
                status={status}
                recovery={contentRecoveryState}
                variant="inline"
              />
            ) : null}
          </View>
        </View>
        </SessionChromeLayer>
        {sharedTaskExit.dialog}
        <MountOnFirstOpen open={settingsOpen}>{() =>
              currentSession ? (
          <SessionMenuSheet
            openEntries={currentSession && deviceId ? [
              {
                id: 'remoteDesktop',
                label: t('remoteDesktop.title'),
                icon: Monitor,
                onPress: () => {
                  setSettingsOpen(false);
                  guardedPush({ pathname: '/devices/desktop/[deviceId]', params: { deviceId, deviceName } });
                },
              },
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
              ...taskLiveScreens.map((screen) => ({
                id: `screen-${screen.plugin}-${screen.id}`,
                label: screen.name,
                icon: Smartphone,
                onPress: () => {
                  setSettingsOpen(false);
                  openTaskLiveScreen(screen);
                },
              })),
              {
                id: 'files',
                label: t('session.presentation.overview.actions.files.a11y'),
                icon: Folder,
                disabled: !currentSession.workingDir,
                onPress: () => {
                  setSettingsOpen(false);
                  guardedPush({ pathname: '/files/[sessionId]', params: { sessionId, deviceId, deviceName } });
                },
              },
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
                messageReadingPosition(deviceId, sessionId).read()),
              hasOlder: canLoadEarlierHistory,
              loadingEarlier: historyView.snapshot.ready ? historyView.view.isLoadingOlder() : loadingEarlier,
              onLoadEarlier: () => void loadEarlierMessages(),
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
            onDelete={() => patchSessionMeta({ status: 'deleted' })}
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
              // 乐观 patch 让 session.extraDirs 立即反映本次写入:连续增删时下一次操作
              // 基于最新列表计算,不会拿远端回流前的旧值互相覆盖;失败 refetch 收敛回被控端真相。
              () => maker.setExtraDirs(sessionId, dirs),
              { extraDirs: dirs },
              { recover: 'refetch' },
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
                  // 点击即切换计划模式并关面板(产品决策,不做开关);已开启时显示 ✓,再点退出。
                  <ContextSheetRow
                    accessibilityHint={composerSendUnavailableReason ?? undefined}
                    disabled={!canUseRemoteSessionControls || controlBusy}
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
            // goal 接回载荷按 sessionId 归属、渲染时同步过滤(codex review P1):
            // key={sessionId} 重挂载发生在渲染新 sessionId 的瞬间,此时 goalRestore
            // 仍是旧任务的残留值——新表单会先用旧 objective/limits 初始化,换代
            // effect 在 commit 后才清空、晚于那次挂载。渲染时按 sessionId 过滤:
            // 旧任务的值立即失效(不依赖 effect 时序),新表单从 composer 初始化。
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
                loadCapabilities: async (agent) => {
                  const result = normalizeMobileAgentCapabilities(await maker.getCapabilities(agent));
                  if (!result) throw new Error('Capabilities unavailable');
                  return result;
                },
                onSelect: async (config, source) => {
                  const remoteDeviceId = source?.deviceId ?? null;
                  const capabilitiesMaker = remoteDeviceId && !isProviderShareAgentDeviceId(remoteDeviceId)
                    ? createMobileMakerTransport({ deviceId: remoteDeviceId, invoke })
                    : maker;
                  const targetCapabilities = normalizeMobileAgentCapabilities(
                    await capabilitiesMaker.getCapabilities(config.agent).catch(() => null),
                  );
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
              loadCapabilities: async agent => {
                const result = normalizeMobileAgentCapabilities(await maker.getCapabilities(agent));
                if (!result) throw new Error('Capabilities unavailable');
                return result;
              },
              onSelect: async (config, source) => forkRecovery.pick({
                agentKind: config.agent, model: config.modelId, providerId: config.providerId,
                agentDeviceId: source?.deviceId ?? null, effort: config.effort ?? '', fastMode: config.fast,
              }),
              ...(forkModelGroupOptions ? { modelGroups: forkModelGroupOptions } : {}),
              ...(composerPluginEngineOptions ? { pluginEngines: {
                ...composerPluginEngineOptions, active: null,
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
            unified={{
              currentSelection: { agentKind: sessionAgentKind, activeModelId: currentSession.model, selectedProviderId: currentSession.providerId ?? null, selectedEffort: currentSession.effort ?? '', selectedFastMode: currentSession.fastMode ?? false,
                    },
              scope: JSON.stringify([auth.user?.id, deviceId, orcaRemoteAgentDeviceId]),
              catalogDeviceLabel: controlledComputerName || null,
              warningNotice: composerSelectedSourceDisconnected ? t('models.unified.draftSourceUnavailable') : null,
              // 插件引擎任务没有可原地换的内置引擎：被控电脑不支持换引擎时不列内置模型。
              agents: sessionPickerAgents,
              loadCapabilities: async (agent) => {
                const result = normalizeMobileAgentCapabilities(await loadComposerAgentCapabilities(agent));
                if (!result) throw new Error('Capabilities unavailable');
                return result;
              },
              onSelect: selectUnifiedComposerModel,
              ...(composerPluginEngineOptions ? { pluginEngines: composerPluginEngineOptions } : {}),
              ...(composerModelGroupOptions ? { modelGroups: composerModelGroupOptions } : {}),
              // 远程 Agent:其他电脑上开放了远程调用的供应商接在后面,每个供应商一段、标题带电脑名。
              ...(agentLocationMovable || orcaRemoteAgentDeviceId
                ? {
                  remote: {
                    catalogs: modelSheetRemoteCatalogs,
                    selectedDeviceId: nextAgentDeviceId,
                    hostDeviceName: controlledComputerName,
                    // 供应商组:组里其他电脑收进组那一项;归组的任务在组那一项里选模型留在此刻运行的那台。
                    hostDeviceId: deviceId,
                    providerGroup: remoteProviderGroup,
                  },
                }
                : { remote: undefined }),
            }}
            activeModelId={modelSheetSelection.model}
            existingSessionRoute

            activePermissionMode={displayPermissionMode ?? currentSession.permissionMode}
            agentKind={modelSheetAgentKind}
            agentSwitch={sessionAgentSwitchSupported ? {
              browsingAgentKind: modelSheetAgentKind,
              currentAgentKind: sessionAgentKind,
              disabled: controlBusy || !canUseRemoteSessionControls,
              onBrowseAgent: browseComposerModelAgent,
            } : undefined}
            apiKeyStatus={deviceApiKeyStatus}
            capabilities={modelSheetCapabilities}
            disabled={controlBusy || !canUseRemoteSessionControls}
            emptyHint={!orcaRemoteAgentDeviceId && composerDeviceProviders.error && !composerDeviceProviders.unsupported
              ? humanizeRemoteError(composerDeviceProviders.error)
              : (modelSheetCapabilitiesError ?? undefined)
                  }
            flatOptions={orcaRemoteAgentDeviceId ? [] : modelSheetRuntimeOptions.modelOptions}
            providersReady={composerDeviceProviders.ready}
            providersUnsupported={orcaRemoteAgentDeviceId ? false : composerDeviceProviders.unsupported}
            modelVisibilityOverrides={composerDeviceProviders.modelVisibilityOverrides}
            keyboardAvoidingBehavior={nativeShellLayout.keyboardAvoidingBehavior}
            loading={(orcaRemoteAgentDeviceId ? currentAgentCatalog.loading : composerDeviceProviders.loading) || modelSheetCapabilitiesLoading}
            loadingHint={modelSheetCapabilitiesLoading
              ? t('session.screen.readingCapabilities', { agent: mobileAgentLabel(modelSheetAgentKind) })
              : undefined}
            modelMemory={sessionMirrorAccessors}
            onChangeSelectedEffort={changeComposerSelectedEffort}
            onChangeSelectedFastMode={changeComposerSelectedFastMode}
            onClose={() => setModelSheetOpen(false)}
            onSelectFlatModel={selectComposerFlatModel}
            hidePermissionTrigger
            onSelectPermissionMode={selectSessionPermissionMode}
            onSelectProviderRow={selectComposerModelRow}
            permissionDisabled={controlBusy || !canUseRemoteSessionControls}
            permissionOptions={runtimeOptions.permissionOptions}
            pricing={deviceModelPricing}
            providers={orcaRemoteAgentDeviceId ? [] : composerDeviceProviders.providers}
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
          // 协同 Worker 的模型选择:与会话模型浮窗同一套统一模型目录,但只回写 Worker 表单,
          // 不触碰当前任务的模型。iOS 原生 sheet 不能叠开:打开前先收起 + 面板,关闭后再展开。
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
              loadCapabilities: async (agent) => {
                const result = normalizeMobileAgentCapabilities(await collab.workerForm.maker.getCapabilities(agent));
                if (!result) throw new Error('Capabilities unavailable');
                return result;
              },
              onSelect: collab.workerForm.modelPicker.select,
              ...(collab.workerForm.modelPicker.pluginEngines
                ? { pluginEngines: collab.workerForm.modelPicker.pluginEngines }
                : {}),
              modelGroups: collab.workerForm.modelPicker.modelGroups,
              // 远程供应商:其他电脑上开放了远程调用的供应商与分享接在后面(与任务模型列表同一套)，
              // 选中 = Worker 的 Agent 在那台运行。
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
        {/* 权限模式独立浮窗(composer 权限图标钮点开)。两端同一语义:点选先关浮窗,关闭完成后
            再走 maker:set-permission-mode。 */}
        {currentSession && runtimeOptions ? (
          <NativePermissionSheet
            visible={permissionSheetOpen && canUseRemoteSessionControls}
            onClose={() => setPermissionSheetOpen(false)}
            activeMode={displayPermissionMode}
            disabled={controlBusy || !canUseRemoteSessionControls}
            onSelect={selectSessionPermissionMode}
            options={runtimeOptions.permissionOptions}
            testID="session.permissionSheet"
          />
        ) : null}
        {pendingImagePreview.host}
          <ComposerAttachmentPreview
            attachments={attachments}
            images={composerGalleryImages}
            selectedId={composerPreviewAttachmentId}
            annotation={composerAnnotations.trayAnnotation}
            resolveRemoteMedia={resolveRemoteMedia}
            onClose={() => setComposerPreviewAttachmentId(null)}
          />
          {composerAnnotations.host}
        <View style={styles.sessionMainLayer} testID="session.mainLayer">
          {isSharedTaskAccessRevoked ? (
            <ScrollView contentContainerStyle={{ paddingTop: messageListTopOverlayHeight + spacing.lg, paddingHorizontal: spacing.lg }}>
              <SharedTaskEndedState onReturnToTasks={() => router.replace('/devices')} />
            </ScrollView>
          ) : sessionOperationLayout.composerSlot === 'missing-session' && remoteUnavailableReason ? (
            // 会话行尚未到达时保留状态占位；自动恢复类错误不再提供手动同步入口。
            <SessionSyncPlaceholder
              loading={loading}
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

              {/* showSyncingShell:session 还没回来但在同步,消息区先出骨架(走 MessageRenderer 的 loading 态)。 */}
              {showMessageHistory || showSyncingShell ? (
                <RecentMessageHistories
                  key={auth.accountGeneration}
                  activeKey={JSON.stringify([deviceId, sessionId])}
                  ready={topOverlayHeight > 0 && (historyView.snapshot.ready || (!historyView.cacheRestoring && (messageListItems.length > 0 || (!loading && !syncingWhileEmpty))))}
                  // Android 的常驻消息层画在页面之上;顶栏经 SessionChromeLayer 盖在它上面,
                  // 所以消息层从顶部开始绘制,滚动时能透过半透明顶栏看到。
                  topInset={Platform.OS === 'android' ? 0 : messageListTopOverlayHeight}
                  bottomInset={androidFrostedComposer ? 0 : bottomOverlayHeight}
                  interactive={!sessionListDrawerOverlayMounted}>

                <SessionPluginCallProvider value={canUseComposer && !isSharedTaskPeer(deviceId) ? callAnswerPlugin : null}>
                <SessionGestureLockProvider value={setAnswerGestureLock}>
                <SessionQuickSendProvider value={canUseComposer ? quickSendText : null}>
                <ReplyReadAloudContext.Provider value={replyReadAloud}>
                <ChatFilePathContext.Provider value={chatFilePathContextValue}>
                  <SessionMessageHistory sessionId={sessionId} parentIsPi={currentSession?.agentKind === 'pi'}
                    companion={companionChat} companionQuote={companionQuoteOptions}
                    companionThreadOptions={companionThreadOptions} conversationHeader={companionThreadRoot}
                    onOpenCompanionSettings={openCompanionSettings} onCompanionReadThrough={companionChat ? companionEntry.markReadThrough : undefined} companionWorkingLabel={companionWorkGroupLabel}
                    companionAttentionLabel={activePendingKind ? (companionWorkGroupLabel ?? undefined)
                              : undefined}
                    companionAvatar={companionReplyAvatar}
                    companionPluginInvocations={companionPluginInvocations}
                    remoteDeviceId={deviceId}
                    bottomOverlayHeight={bottomOverlayHeight}
                    renderScrollComponent={renderMessageScroll}
                    contentBottomInset={companionInlineInteraction && !inlineFeedbackInteraction && !shareSelectionActive
                      ? spacing.md
                      : nativeComposerFrameAvailable && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive
                      ? bottomOverlayHeight > 0 ? bottomOverlayHeight : MOBILE_MESSAGE_LIST_BOTTOM_PADDING
                                : undefined}
                    topOverlayHeight={messageListTopOverlayHeight}
                    busyAction={messageActionBusy?.kind ?? null}
                    busyClientId={messageActionBusy?.clientId ?? null}
                    canLoadEarlier={canLoadEarlierHistory}
                    emptyTestID="session.messageList.empty"
                    emptyMessage={companionEntry.threadRootSessionId ? t('groupChat.thread.empty') : messageEmptyState.emptyMessage}
                    focusedItemKey={focusedMessageItemKey ?? null}
                    focusedRequestKey={focusedMessageRequestKey}
                    followLatestRequestKey={messageListFollowLatestRequestKey}
                    isSessionStreaming={isSessionStreaming}
                    makerTurnRunning={makerTurnRunning}
                    continuationTurnClientId={inputProjection.continuationTurnClientId}
                    continuationInFlightProjectionCapability={
                      inputProjection.continuationInFlightProjectionCapability
                    }
                    items={messageListItems}
                    itemsStructureKey={messageListStructureKey}
                    readingTail={renderWindow.readingTail}
                    readingTailFresh={readingTailFresh}
                    pendingSend={pendingSendActions}
                    pendingSendGroupKeys={pendingSendGroupKeys}
                    getSentImagePreview={getSentImagePreview}
                    loadingEarlier={historyView.snapshot.ready ? historyView.view.isLoadingOlder() : loadingEarlier}
                    loadEarlierProgressKey={oldestLoadedMessageCursor}
                    onCopyMessageLink={copyMessageLink}
                    onAddMessageToComposer={canUseComposer ? addMessageToComposer : undefined}
                    onSideChatMessage={canUseSideChats && currentSession?.source !== 'side-chat' ? askInSideChat : undefined}
                    onDiagnoseError={canDiagnoseError ? handleDiagnoseError : undefined}
                    retryErrorClientId={retryErrorClientId}
                    onRetryError={retryDismissedTailError}
                    retryErrorBusy={tailBannerBusy}
                    onDeleteMessage={isSharedTaskPeer(deviceId) ? undefined : deleteMessage}
                    onForkMessage={isSharedTaskPeer(deviceId) ? undefined : forkAtMessage}
                    onLoadEarlier={loadEarlierMessages}
                    onLoadToolInput={loadToolInput}
                    onRetryImageDelivery={isSharedTaskPeer(deviceId) ? undefined : retryImageDelivery}
                    onOpenForkOrigin={forkOrigin ? openForkOrigin : undefined}
                    onOpenOriginSession={isSharedTaskPeer(deviceId) ? undefined : openOriginSession}
                    onOpenSourceGroup={isSharedTaskPeer(deviceId) ? undefined : openSourceGroup}
                    // 设备来源标签只标别的设备发来的消息:本机发出的不标。
                    viewerDeviceId={auth.deviceId}
                    onOpenSourceDevice={openSourceDevice}
                    onOpenSessionLink={openSessionLink}
                    onPreviewRewind={isSharedTaskPeer(deviceId) ? undefined : previewRewindAtMessage}
                    onEditMessage={isSharedTaskPeer(deviceId) || !canUseComposer ? undefined : beginMessageEdit}
                    editingMessageClientId={messageEditing?.clientId ?? null}
                    onEnterShareSelection={enterShareSelection}
                    shareSelectionActive={shareSelectionActive}
                    shareSelectionBusy={conversationShareBusy}
                    // chat-text-quote:选中消息文字 → 引用进本会话草稿(截断后写
                    // chatQuoteStore,composer 胶囊即时刷新)。Composer 不可用态不启用;
                    // 回调已 memoize,保持 SelectionQuoteContext value 稳定。
                    onQuoteSelection={canUseComposer ? handleQuoteSelection : undefined}
                    onReadTextFilePreview={maker.fs.readTextFilePreview}
                    onReleaseRemoteMedia={releaseRemoteMedia}
                    onResolveRemoteMedia={resolveRemoteMedia}
                    onFollowUpAskUser={canUseComposer ? handleFollowUpAskUser : undefined}
                    askUserFollowUpIndex={askUserFollowUpIndex}
                    askUserContextMessages={askUserContextMessages}
                    onJumpToMessage={jumpToMessage}
                    onShareImage={shareLightboxImage}
                    imageAnnotation={composerAnnotations.chatAnnotation}
                    queueFooter={
                            <>
                        {companionInlineInteraction && !shareSelectionActive ? (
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
                          onJumpToMessage={jumpToMessage}
                          planViewerState={pendingPlanViewerState} onPlanViewerStateChange={setPendingPlanViewerState}
                          onError={setError}
                        />
                              ) : null}
                        {/* 托管 worktree 被回收或残留未应用快照时的恢复入口(对齐桌面 WorktreeRestoreBanner)。 */}
                        {deviceId && sessionId && !isSharedTaskPeer(deviceId) ? (
                          <WorktreeRestoreBanner
                            deviceId={deviceId}
                            sessionId={sessionId}
                            online={canUseRemoteSessionControls}
                            hasWorktree={Boolean(currentSession?.worktreePath || (currentSession ? sessionWorktreeInfo(currentSession) : null))}
                          />
                        ) : null}
                        {/* error-tail / interrupted 收尾提示:live 错误与队列区互斥
                            (resolveSessionTailBanner 内部已按 projection.error 抑制)。 */}
                        {tailBannerState ? (
                          <SessionTailBanner
                            busy={tailBannerBusy || historyRecoveryBusy}
                            providerId={currentSession?.providerId}
                            providerName={errorProviderName(tailBannerState.kind === 'error-tail' ? tailBannerState.providerId ?? currentSession?.providerId : currentSession?.providerId)}
                            modelGroupSwitchOffer={
                              tailBannerState.kind === 'error-tail' && sessionModelGroupSwitchOffer
                                ? {
                                    label: formatSwitchOfferLabel(sessionModelGroupSwitchOffer),
                                    onPress: () => void applyModelGroupSwitchOffer(sessionModelGroupSwitchOffer, 'tail'),
                                  }
                                : null
                            }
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
                          continuationPending: tailContinuationInFlight,
                          error: !!inputProjection.error, credentialWait: !!inputProjection.credentialSwitchWait,
                          streaming: isSessionStreaming, running: remoteSessionRunning,
                        }) && scheduleFailure?.run ? (
                          <FailedScheduleNotice key={scheduleNoticeSource}
                            source={scheduleNoticeSource} run={scheduleFailure.run}
                            onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined} />
                        ) : null}
                        {/* 队列状态横幅(错误 / 凭证等待 / 停止确认 / 暂停)。待发送气泡
                            不在这里,它们是消息流里的 pending_send 项。 */}
                        <InlineQueueSection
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
                          onRecoverHistory={canRecoverHistory ? () => void recoverReadableHistory() : undefined}
                          sessionSource={currentSession?.source}
                          providerId={currentSession?.providerId}
                          providerName={errorProviderName(currentSession?.providerId)}
                          onClearError={clearQueueError}
                          onCancelUsageLimitWait={cancelUsageLimitWait}
                          onResume={resumeQueue}
                          onRetryError={retryQueueError}
                          onContinueAfterError={canContinueError ? continueQueueError : undefined}
                          onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                          projection={inputProjection}
                          readOnlyReason={queueAvailabilityReason}
                        />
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
                </RecentMessageHistories>
              ) : null}

            </>
          )}
        </View>

        {!isSharedTaskAccessRevoked && nativeComposerFrameAvailable && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive ? (
          <DockKeyboardLift active={dockKeyboardFollow} restingBottom={composerDock.restingBottom} keyboardGap={composerDock.keyboardGap}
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
          // 量出键盘避让容器的实际可用高度,供挂到根浮层的输入区对齐(见 SessionChromeLayer)。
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
          active={dockKeyboardFollow}
          restingBottom={pendingInteractionDock ? 0 : composerDock.restingBottom}
          keyboardGap={pendingInteractionDock ? 0 : composerDock.keyboardGap}
          pointerEvents="box-none"
          testID="session.bottomViewport"
          style={[
            StyleSheet.absoluteFill,
            { zIndex: 10 },
            // Clip the complete touch tree at the usable region, not at the
            // measured composer height. Held cards can extend above the input
            // while neither cards nor oversized inputs can cross a reservation.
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
            // The outer viewport owns reservation clipping; keep the held card
            // attached to its original responder for release/cancel delivery.
            sessionOperationLayout.composerSlot === 'editable' && { overflow: 'visible' },
            adaptiveWindow.regions.length > 0 && {
              maxHeight: composerRegion.height,
            },
            // Bound the whole dock, including the goal bar above the permission card.
            pendingInteractionDock && pinPermissionActions && {
              maxHeight: Math.max(0, composerRegion.y + composerRegion.height
                - Math.max(composerRegion.y, topChromeHeight + spacing.sm)),
            },
            nativeComposerFrameAvailable && sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive
              && styles.sessionBottomFloating,
            shareSelectionActive && { overflow: 'visible' },
            // Region already excludes the keyboard. Its boundary clips only
            // the existing safe-area padding, without lifting the input twice.
            { bottom: adaptiveWindow.regions.length > 0
              ? -insets.bottom : dockKeyboardFollow ? 0 : nativeShellLayout.keyboardBottomInset },
          ]}
          testID="session.bottomLayer"
        >
          {androidFrostedComposer ? (
            // 与顶栏同一底:半透明 surface + 模糊,消息从输入区下面滚过时能透出一点。
            // 从输入框顶部起算:上方的状态胶囊自带底,再垫一层会叠成两层底。
            <View pointerEvents="none" style={[
              StyleSheet.absoluteFill,
              sessionOperationLayout.composerSlot === 'editable' && !shareSelectionActive && { top: composerBackdropTop },
            ]} testID="session.composerFrost">
              <BlurBackdrop intensity={50} overlayColor={colors.surfaceTranslucent} />
            </View>
          ) : null}
          <View
            pointerEvents="box-none"
            style={[
              styles.sessionBottomContent,
              pendingInteractionDock && pinPermissionActions && styles.shrinkToDock,
              // 待处理面板把 safe-area 收进自身 root，让问答 surface 延伸到
              // 屏幕底部且内容仍避开 home indicator；composer 继续由外层留 inset。
              {
                paddingBottom: sessionOperationLayout.composerSlot === 'pending-interaction'
                  ? 0
                  : dockKeyboardFollow
                              ? // Constant resting padding; DockKeyboardLift adds the keyboard part.
                                composerBottomContentPadding(composerDock.restingBottom, 0, spacing.xs)
                  : composerDock.enabled && sessionOperationLayout.composerSlot === 'editable'
                    ? keyboardState.visible
                                  ? // The existing native shell / reservation viewport owns
                                    // keyboard lift. Keep its safe-area compensation once.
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
            contextSheetOpen={contextSheetOpen}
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
          {/*
            手机端终结不了的请求(plugin_setup 等)只贴在输入框上方:能看清电脑端
            在等什么、能取消,但不吃掉 composer —— 否则用户既处理不了这张卡又发不
            出消息。高度按 palette 量级收紧,内容超出走内部滚动。
          */}
          {!shareSelectionActive && !companionInlineInteraction && sessionOperationLayout.pendingInteractionPlacement === 'above-composer' ? (
            <View
              style={[
                styles.pendingInteractionSurface,
                { maxHeight: nativeShellLayout.paletteMaxHeight },
              ]}
              testID="interaction.aboveComposerSurface"
            >
              <ScrollView
                keyboardShouldPersistTaps="handled"
                nestedScrollEnabled
                testID="interaction.aboveComposerScroll"
              >
                {/* 收起的问题与本端不能完成的请求共用输入框上方的位置。
                    InteractionPanel 只给本端可回答的请求显示展开/收起入口。 */}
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
                  onJumpToMessage={jumpToMessage}
                  onError={setError}
                />
              </ScrollView>
            </View>
          ) : null}

          {shareSelectionActive ? null : sessionOperationLayout.composerSlot === 'pending-interaction' ? (
            companionInlineInteraction ? null : (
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
                    // The native control region can be shorter than the screen-derived
                    // sheet height. Keep the pinned footer inside that clipping boundary.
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
                    onJumpToMessage={jumpToMessage}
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
                  onJumpToMessage={jumpToMessage}
                  planViewerState={pendingPlanViewerState}
                  onPlanViewerStateChange={setPendingPlanViewerState}
                  onError={setError}
                />
                </PendingAnswerTrailingInsetContext.Provider>
                </ScrollView>
              )}
            </View>
          )) : (
            <>
              {creationTask?.enteredWithAttachments && creationTask.status === 'create-failed' && (
                <ErrorNotice message={humanizeOutboxFailureError(creationTask.error, deviceName) || t('session.screen.createFailedDefault')} actions={<>
                  <ErrorNoticeAction label={t('session.screen.retry')} onPress={() => retryNewSessionCreation(sessionId)} />
                  <ErrorNoticeAction label={t('session.screen.backToEdit')} onPress={() => {
                    if (creationTask.attachmentPreview && !taskOutboxRecords.some(r => r.creation)) deferredGoBackOneLevel();
                    else returnFailedCreationToEdit();
                  }} />
                </>} />
              )}
              {!creationTask?.enteredWithAttachments && failedCreationRecord && (() => {
                const failureKind = failedCreationRecord.creation?.failureKind
                  ?? classifyOutboxCreationFailure(failedCreationRecord.error ?? '');
                const canFallbackToProjectFolder = Boolean(
                  failedCreationRecord.creation?.worktree && !failedCreationRecord.creation.worktree.fallbackToBaseDir,
                );
                const message = humanizeOutboxFailureError(failedCreationRecord.error, deviceName)
                  || t('session.screen.createFailedDefault');
                const deleteAction = <ErrorNoticeAction
                  label={t('session.common.delete')}
                  onPress={() => removeOutboxItem(failedCreationRecord.item.clientId)}
                  testID="session.creationFailure.delete"
                />;
                if (failedCreationRecord.cancelRequested || isReturningOutboxCreationToEdit(failedCreationRecord)) {
                  const returningToEdit = !failedCreationRecord.cancelRequested;
                  return <ErrorNotice message={message} testID="session.creationFailureNotice" actions={<>
                    <ErrorNoticeAction
                      primary
                      label={t(returningToEdit ? 'session.screen.backToEdit' : 'session.screen.retry')}
                      onPress={returningToEdit ? () => void returnFailedOutboxCreationToEdit()
                        : () => retryStoredOutboxItem(failedCreationRecord.item.clientId)}
                      testID="session.creationFailure.retry"
                    />
                    {returningToEdit && deleteAction}
                  </>} />;
                }
                return (
                  <ErrorNotice
                    message={message}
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
                      <ErrorNoticeAction
                        primary={!(failureKind === 'worktree' && canFallbackToProjectFolder) && failureKind !== 'auth' && failureKind !== 'model' && failureKind !== 'workspace'}
                        label={t('session.screen.retry')}
                        onPress={() => retryStoredOutboxItem(failedCreationRecord.item.clientId)}
                        testID="session.creationFailure.retry"
                      />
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
              {/* 消息区还在「正在同步」占位(新建会话第一帧 / 冷开首屏)时不谈运行状态:
                  「正在同步 + 思考中 + 0s · 0 tokens」三件事同时铺开,反倒像出错,而且
                  紧接着消息落屏时这条又要重排一次。等有内容了再显示活动条。
                  例外:新建任务慢发送时这一行要说明卡在哪一步,不能被同步占位藏掉。
                  判据必须带 messageCount:syncingWhileEmpty 只要 loading 就为真,而收口后
                  还会再来几轮 load(实测日志),只看它会让已有消息的会话反复熄灭活动条。 */}
              {/* 保留活动行的位置：提示出现、切换与结束不改变消息列表底部留白。 */}
              {!companionChat ? (
                <View
                  pointerEvents="box-none"
                  style={[
                    styles.composerActivityFrame,
                    {
                      paddingHorizontal: composerTouchLayout.composerPaddingHorizontal,
                      minHeight: 44,
                    },
                  ]}
                >
                  {(showComposerActivity || pendingRecoveryStatus) && (creationSlowPhase !== null || preparationLabel !== null || !(syncingWhileEmpty && !hasRenderedMessages)) ? (
                    <ComposerActivityStatus
                      availableRegion={composerRegion}
                      key={JSON.stringify([auth.accountGeneration, deviceId, sessionId])}
                      sessionKey={JSON.stringify([auth.accountGeneration, deviceId, sessionId])}
                      reconnectAttempt={remoteSessionRunStatus.reconnectAttempt}
                      pendingRecovery={pendingRecoveryStatus}
                      preparationLabel={preparationLabel}
                      sideTaskRunning={remoteSessionRunStatus.sideTaskRunning}
                      startedAt={composerActivityStartedAtMs}
                      rateStartedAt={remoteSessionRunStatus.startedAt}
                      streaming={isSessionStreaming}
                      tokenUsage={composerActivityTokenUsage}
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
                  ) : null}
                </View>
              ) : null}
              {/* Desktop BotWorkingStatus: a teammate's paced public status stays above the composer,
                  also while the user reads older messages. Interactions carry their own panel. */}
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
                    <MessagesSquare color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    <Text numberOfLines={1} style={styles.queueEditBarText}>{t('session.sideChat.returnMain')}</Text>
                    <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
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
              {/* 协同状态条:Lead 显示 Worker 概况并打开协同面板;本机/跨机 Worker 回到所属 Lead。 */}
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
              {/* 本任务关联的 PR:单行横向卡片条,与协同条同一停靠层,紧贴输入框上方;运行状态行在它上方,
                  出现与消失都不推动卡片条。没有 PR 时不占高度;与菜单里的 PR 入口同一可见范围。
                  键盘弹起或输入区不可用时只收起界面,不打断数据;待处理请求占用输入区或分享选择时整段停靠层不渲染。 */}
              {deviceId && !isSharedTaskPeer(deviceId) && !sessionManagedByHost && currentSession?.orcaRole !== 'worker' ? (
                <SessionPrStrip
                  deviceId={deviceId}
                  enabled={creationScreenFocused && currentSession?.id === sessionId}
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
                    // 保存(updateContent RPC)在途时禁用:此刻放弃会在编辑已派发的
                    // 同时恢复 stash + 解锁,桌面端仍会应用修改,状态与 UI 脱节(review P2)。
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
              {sideChatCount > 0 && sideChatSummaryAvailable ? (
                <Pressable accessibilityRole="button" accessibilityLabel={t('session.sideChat.summary', { count: sideChatCount })}
                  onPress={() => { Keyboard.dismiss(); setModelSheetOpen(false); setSideChatsOpen(true); }}
                  style={({ pressed }) => [styles.queueEditBar,
                    { marginHorizontal: composerTouchLayout.composerPaddingHorizontal },
                    pressed && styles.collabBarPressed]}
                  testID="session.sideChat.bar">
                  <MessagesSquare size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
                  <Text numberOfLines={1} style={styles.queueEditBarText}>{t('session.sideChat.summary', { count: sideChatCount })}</Text>
                  <ChevronRight size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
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
                    canShowVoiceCallButton={canShowVoiceCallButton}
                    dictationBlockedByVoiceCall={isVoiceCallForThisSession || isVoiceCallActiveElsewhere}
                promptRecommendation={promptRecommendation}
                onDismissPromptRecommendation={dismissPromptRecommendation}
                key={activeComposerDraftScopeKey}
                source={composerDraftSource}
                sessionId={sessionId}
                composerInputRef={composerInputRef}
                canUseComposer={canUseComposer}
                canStopComposer={canStopComposer}
                canUseRemoteSessionControls={canUseRemoteSessionControls}
                remoteUnavailableReason={remoteUnavailableReason}
                voiceState={voiceState}
                voiceStartPending={voiceStartPending}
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
                  />
                </>
                        ) : null}
            </>
        )}
          {shareSelectionActive ? (
            <ShareSelectionBar
              busy={conversationShareBusy}
              count={shareSelectionCount}
              onCancel={cancelShareSelection}
              onShare={() => void shareSelectedConversation()}
            />
          ) : null}
          </View>
        </View>
        </DockKeyboardLift>
            )}
        </SessionChromeLayer>
        <DockKeyboardViewportSpacer active={dockKeyboardFollow} />
      </ComposerKeyboardAvoidingView>
      </PaneViewportProvider>

      {Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none' && paneLayout.persistent
        && !shareSelectionActive && !sessionListDrawerOverlayMounted ? (
        <HomeNewTaskButton bottomInset={insets.bottom} onPress={handleDrawerNewSession} />
      ) : null}

      {shareSelectionActive && selectedShareMessages.length > 0 ? (
        <ConversationShareSvg
          key={`${shareImages.revision}-${mode}`}
          allShareableIds={allShareableIds}
          colors={conversationShareColors}
          messages={shareImages.messages}
          ref={conversationShareSvgRef}
          width={conversationShareWidth}
        />
      ) : null}
      <MessageHistoryOverlay>
        <SessionTransientNotice
          notice={transientNotice}
          onDismiss={dismissTransientNotice}
          top={topChromeHeight + spacing.sm}
        />
      </MessageHistoryOverlay>
      <MessageHistoryOverlay>
        {/* The persistent panel belongs to SessionTaskLayout, outside this keyed
            task. Modal drawers keep their exit/navigation lifecycle here. */}
        {!paneLayout.persistent || sessionListDrawerOverlayMounted ? (
        <SessionFloatingDrawer
          overlayMounted={sessionListDrawerOverlayMounted}
          aboveSystemBar={Platform.OS === 'ios'}
          newSessionActionRef={homeNewSessionActionRef}
          newSessionInSystemBar={paneLayout.persistent && Platform.OS === 'ios' && adaptiveWindow.barEdge !== 'none'}
          currentSessionId={sessionId}
          onClose={closeSessionListDrawer}
          onClosed={handleSessionListDrawerClosed}
          runNavigation={queueDrawerNavigation}
          onSelectSession={handleDrawerSelectSession}
          open={sessionListDrawerOpen}
          topInset={sessionListDrawerTopInset}
          retainedHeight={liveScreensFocused && sessionListDrawerFloating && adaptiveWindow.reservedRegionsSupported
            && adaptiveWindow.regularWidth && adaptiveWindow.regions.some(region => region.kind === 'occlusion')
            ? Math.max(1, adaptiveWindow.height - (sessionListDrawerTopInset ?? insets.top)) : undefined}
          width={sessionListDrawerWidthRef.current}
          resize={paneLayout.persistent ? undefined : sessionListDrawerResize}
          motion={sessionListDrawerMotion}
        />
        ) : null}
      </MessageHistoryOverlay>
    </View>
    </GestureDetector>
  );
}

/**
 * 任务顶栏的挂载层。iOS 常驻消息挂在路由里,顶栏原地渲染即可。Android 的常驻消息层由根节点
 * 画在页面之上,顶栏要经 MessageHistoryOverlay 放到它上面(与任务抽屉同一通道),消息才能
 * 从半透明顶栏下面滚过;按详情区的横向位置对齐,抽屉打开时同样从读屏树里摘掉。
 * 底部输入区同理:外框高度取键盘避让容器的实际高度,键盘弹起时输入框照旧被顶上去。
 */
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
  /** 关掉时原地渲染(如伙伴对话的输入区保持实底,不需要盖在消息层上)。 */
  enabled?: boolean;
  /** 外框高度;底部输入区按键盘避让后的可用高度摆放,顶栏不传,由内容撑开。 */
  height?: number;
  hiddenFromAccessibility: boolean;
  left: number;
  viewport: { height: number; width: number; x: number; y: number };
  width: number;
}) {
  if (Platform.OS !== 'android' || !enabled) return <>{children}</>;
  return (
    <MessageHistoryOverlay>
      <View
        importantForAccessibility={hiddenFromAccessibility ? 'no-hide-descendants' : 'auto'}
        pointerEvents="box-none"
        style={{ height, left, position: 'absolute', top: 0, width }}
      >
        {/* 浮层挂在根节点,要把详情区的视口重新提供给顶栏。 */}
        <PaneViewportProvider value={viewport}>{children}</PaneViewportProvider>
      </View>
    </MessageHistoryOverlay>
  );
}

type SessionHeaderIcon = typeof Folder;

function SessionHeaderBar({
  deviceId,
  horizontalSystemHeader,
  statusRowReserve,
  noticeOverride,
  currentSession,
  diffCount,
  isDeviceAccessRevoked,
  sharedTaskEnded = false,
  shareSelectionLeadingInset,
  shareSelectAllNode,
  syncing,
  syncingImmediately,
  messageCount,
  messageOnly,
  onBack,
  onNewSession,
  onOpenSessionList,
  onOpenFiles,
  onOpenSettings,
  onOpenUsage,
  onOpenRemoteDesktop,
  liveScreen,
  automation,
  onTitleDoubleTap,
  onToggleSearch,
  pendingCount,
  queueCount,
  queuePaused,
  remoteUnavailableReason,
  searchOpen,
  title,
}: {
  deviceId: string;
  horizontalSystemHeader: boolean;
  /** Trailing width the native bar leaves to a shared status row (Duo portrait), see sharedStatusRowTrailingReserve. */
  statusRowReserve: number;
  noticeOverride?: string;
  currentSession: RemoteSession | null;
  diffCount: number;
  isDeviceAccessRevoked: boolean;
  sharedTaskEnded?: boolean;
  /** 宽屏下与消息内容列共用的左侧 inset。 */
  shareSelectionLeadingInset: number;
  /** 分享选择模式下替换头部动作区。 */
  shareSelectAllNode?: ReactNode;
  syncing: boolean;
  syncingImmediately: boolean;
  messageCount: number;
  /** Host-managed canonical Sessions expose conversation controls only. */
  messageOnly: boolean;
  onBack(): void;
  onNewSession?: () => void;
  onOpenSessionList?: () => void;
  onOpenFiles(): void;
  onOpenSettings(): void;
  onOpenUsage(): void;
  onOpenRemoteDesktop(): void;
  /**
   * 电脑侧边栏里第一个手机能打开的入口(本任务在运行的模拟器等);有它时占第二个位置,
   * 文件移到「更多 → 打开」。远程桌面始终在最左。
   */
  liveScreen?: { label: string; onPress(): void };
  /** 绑定自动化或由自动化创建时展示可点击入口，跳转该设备的自动化页面。 */
  automation?: { label: string; onPress(): void };
  /** 双击标题直接打开重命名;不可重命名时不传。 */
  onTitleDoubleTap?: () => void;
  onToggleSearch(): void;
  pendingCount: number;
  queueCount: number;
  queuePaused: boolean;
  remoteUnavailableReason?: string | null;
  searchOpen: boolean;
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
      projectKey={hostProjectKey} directory={projectDirectory} title={projectName} deviceName={deviceDisplayName(deviceId)}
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
  const overview = currentSession
    ? summarizeSessionOverview({
        diffCount,
        messageCount,
        pendingCount,
        queueCount,
        queuePaused,
        remoteUnavailableReason,
        searchOpen,
        session: currentSession,
      })
    : null;
  const actionProjection = overview ? projectMobileSessionActions(overview.actions) : null;
  // queue 入口已退役:排队消息 inline 到消息流(InlineQueueSection),不再有独立面板。
  // 两端顶栏右侧同为「远程桌面、文件、更多」;搜索从「更多 → 任务详情」进入(ios-native-design §2、§4)。
  // 协同 Worker 任务在 Lead 的工作区里跑,不单独提供远程桌面 / 文件入口,只留「更多」。
  const workerHeader = currentSession?.orcaRole === 'worker' || currentSession?.source === 'side-chat';
  const headerActions = (actionProjection?.primaryActions ?? [])
    .filter((action) => action.id === 'files');
  const visibleHeaderActions = workerHeader || liveScreen ? [] : headerActions;
  const actionHandlers = {
    files: onOpenFiles,
    queue: () => undefined,
    search: onToggleSearch,
    settings: onOpenSettings,
    usage: onOpenUsage,
  } satisfies Record<SessionActionStripActionId, () => void>;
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
  // Budget the title together with both toolbars and, on Duo portrait, the status area.
  const nativeTitleMaxWidth = sessionNavigationTitleMaxWidth({
    barWidth: headerWindow.width - headerInsets.left - headerInsets.right,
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

  // Let UINavigationBar align controls with the system status area, including Duo portrait.
  if (horizontalSystemHeader) {
    const files = overview?.actions.find((action) => action.id === 'files');
    return <>{projectSettings}<SessionStackHeader projectIcon={projectIcon} titleMaxWidth={nativeTitleMaxWidth}
      title={title} automation={automation}
      tags={isDeviceAccessRevoked ? undefined : currentSession?.tags} onTagsPress={onOpenSettings}
      onTitleDoubleTap={titleDoubleTap} syncing={syncing} syncingImmediately={syncingImmediately} notice={notice}
      available={!!currentSession} detailsOnly={workerHeader}
      filesDisabled={!files || files.disabled} filesDisabledReason={files?.disabledReason}
      onFiles={onOpenFiles} onDetails={onOpenSettings} onDesktop={onOpenRemoteDesktop}
      screen={liveScreen} onBack={onBack} onOpenSessionList={onOpenSessionList} listOnly={listOnly} /></>;
  }

  // 分享选择模式只保留全选；底部关闭按钮负责退出。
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
        <Stack.Screen options={{ headerShown: false }} />
        {shareSelectAllNode}
      </View>
    );
  }
  return (
    <View style={[styles.sessionHeaderBar, nativeHeader && styles.sessionHeaderBarNative]} testID="session.summary">
      {projectSettings}
      <SystemNavigationBack label={t('shared.back')} onPress={onBack} hideBackButton={listOnly} />
      {sessionListButton}
      {systemBack ? (
        <SessionStackActions available={!!currentSession} detailsOnly={workerHeader}
          filesDisabled={!overview?.actions.some((action) => action.id === 'files' && !action.disabled)}
          onFiles={onOpenFiles} onDetails={onOpenSettings} onDesktop={onOpenRemoteDesktop} screen={liveScreen} />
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
      // 双击标题改名;不参与读屏焦点,读屏用户从「任务详情」进入重命名。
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
          desktopLabel={t('remoteDesktop.title')}
          filesLabel={t('session.presentation.overview.actions.files.a11y')}
          moreLabel={t('session.menu.details')}
          files={overview?.actions.find((action) => action.id === 'files')}
          detailsOnly={workerHeader}
          onDetails={onOpenSettings}
          onDesktop={onOpenRemoteDesktop}
          screen={liveScreen}
          onAction={(id) => actionHandlers[id]()}
        />
      ) : (
        <View style={styles.sessionHeaderActions}>
        {workerHeader ? null : (
          <SessionHeaderIconButton
            accessibilityLabel={t('remoteDesktop.title')}
            active={false}
            disabled={!currentSession}
            icon={Monitor}
            onPress={currentSession ? onOpenRemoteDesktop : undefined}
            testID="session.remoteDesktop"
          />
        )}
        {liveScreen && !workerHeader ? (
          <SessionHeaderIconButton
            accessibilityLabel={liveScreen.label}
            active={false}
            disabled={!currentSession}
            icon={Smartphone}
            onPress={currentSession ? liveScreen.onPress : undefined}
            testID="session.liveScreen"
          />
        ) : null}
        {visibleHeaderActions.map((action) => (
          <SessionHeaderIconButton
            accessibilityHint={action.disabledReason ?? undefined}
            accessibilityLabel={action.accessibilityLabel}
            active={action.active}
            attention={action.attention}
            disabled={action.disabled}
            icon={sessionHeaderActionIcon(action.id)}
            key={action.id}
            onPress={action.disabled ? undefined : actionHandlers[action.id]}
            testID={SESSION_ACTION_TEST_IDS[action.id]}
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
  testID,
}: {
  accessibilityHint?: string;
  accessibilityLabel: string;
  active?: boolean;
  attention?: boolean;
  /** 需要外部定位本钮时传入(如三条杠:抽屉关闭后读屏焦点归还锚点)。 */
  buttonRef?: RefObject<ViewInstance | null>;
  disabled?: boolean;
  /** 38×38 可见钮低于 44 触控底线时用它补热区(如左上角三条杠)。 */
  hitSlop?: PressableProps['hitSlop'];
  icon: SessionHeaderIcon;
  onPress?: () => void;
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

function sessionHeaderActionIcon(actionId: SessionActionStripActionId): SessionHeaderIcon {
  if (actionId === 'files') return Folder;
  if (actionId === 'queue') return List;
  if (actionId === 'search') return Search;
  return Ellipsis;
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
  // 协同任务(Lead / Worker 等)显示协同标签,标明其协同身份。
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
  openLink: ReturnType<typeof useDeviceLink>['openLink'];
  shareSelectionActive: boolean;
  nativeShellLayout: ReturnType<typeof buildSessionNativeShellLayout>;
  contextSheetOpen: boolean;
  composerHorizontalInset: number;
  selectSlashCommand: (command: MobileSlashCommand) => void;
  selectComposerPlugin: (plugin: ComposerPlugin, roster: ComposerPlugin[]) => void;
  selectAtResource: (item: MobileAtResourceItem) => void;
}

/** Candidate filtering and remote query effects subscribe beside the editor. */
function SessionComposerPalette({
  source, commandsRef, pendingSkillSelectionRef, canUseComposer, canUseRemoteSessionControls, canUseSideChats,
  currentSession, deviceId, maker, openLink, shareSelectionActive, nativeShellLayout,
  contextSheetOpen, composerHorizontalInset, selectSlashCommand, selectComposerPlugin, selectAtResource,
}: SessionComposerPaletteProps) {
  const { draft } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { t } = useTranslation();
  const [slashCommands, setLocalSlashCommands] = useState<MobileSlashCommand[]>([]);
  const [slashPaletteLoading, setSlashPaletteLoading] = useState(false);
  const [slashPaletteError, setSlashPaletteError] = useState<string | null>(null);
  const [atResources, setAtResources] = useState<MobileAtResourceItem[]>([]);
  const [atPaletteLoading, setAtPaletteLoading] = useState(false);
  const [atPaletteError, setAtPaletteError] = useState<string | null>(null);
  const [atResourcesTruncated, setAtResourcesTruncated] = useState(false);

  const slashLoadSeqRef = useRef(0);
  const atLoadSeqRef = useRef(0);
  const setSlashCommands = useCallback((commands: MobileSlashCommand[]) => {
    commandsRef.current = commands;
    setLocalSlashCommands(commands);
  }, [commandsRef]);
  useEffect(() => () => {
    slashLoadSeqRef.current += 1;
    atLoadSeqRef.current += 1;
  }, []);
  const composerTrigger = useMemo(() => detectComposerTrigger(draft), [draft]);
  const pluginPaletteVisible = useMemo(() => detectComposerPluginTrigger(draft) !== null, [draft]);
  const visibleSlashCommands = useMemo(
    () => canUseComposer && composerTrigger.kind === 'slash'
      ? filterSlashCommands(mergeMobileLocalSlashCommands(mergeMobileGoalCommand(
        canUseSideChats ? mergeMobileSideChatCommand(slashCommands, t('session.sideChat.commandDescription'))
          : slashCommands.filter(
                      (command) => command.kind !== 'desktop' || command.name !== 'side'),
        t('session.common.goalMode'))), composerTrigger.query, 5)
      : [],
    [canUseComposer, canUseSideChats, composerTrigger, slashCommands, t],
  );
  const visibleAtResources = useMemo(
    () => canUseComposer && composerTrigger.kind === 'at'
      ? filterAtResources(atResources, composerTrigger.query, 5)
      : [],
    [atResources, canUseComposer, composerTrigger],
  );

  useEffect(() => {
    if (!canUseRemoteSessionControls || composerTrigger.kind !== 'slash' || !currentSession || !deviceId) {
      slashLoadSeqRef.current += 1;
      setSlashCommands([]);
      setSlashPaletteLoading(false);
      setSlashPaletteError(null);
      return;
    }
    // palette 重新打开:之前的点选意图作废,以本次新选择为准。
    pendingSkillSelectionRef.current = null;
    const seq = ++slashLoadSeqRef.current;
    const isPluginSlash = isPluginEngineSessionKind(currentSession.agentKind);
    const pluginSlashRemote = isPluginSlash && !!currentSession.agentDeviceId;
    const agentKind = isPluginSlash ? ('acp' as const) : agentKindForSession(currentSession);
    const paletteCacheKey = buildComposerPaletteCacheKey(
      deviceId,
      pluginSlashRemote ? 'acp:remote' : agentKind,
      currentSession.workingDir ?? '',
      currentSession.id,
    );
    const cachedCommands = readSlashCommandCache(paletteCacheKey);
    if (cachedCommands) {
      // 任意年龄的缓存先画(重开面板不闪 spinner),后台静默刷新覆盖(规则 7)。
      // loading 必须同时清掉:上一轮无缓存请求可能把它置了 true 还没回来(如切会话 /
      // 切 workdir 时面板未关),不清的话 ComposerPaletteFrame 的 spinner 会盖住刚画的缓存行。
      setSlashCommands([...cachedCommands]);
      setSlashPaletteLoading(false);
    } else {
      setSlashPaletteLoading(true);
    }
    setSlashPaletteError(null);
    void withTransientRemoteRetry(async () => {
      await openLink(deviceId);
      const emptyCommands: Awaited<ReturnType<typeof maker.listAgentCommands>> = { success: true, commands: [] };
      const emptySkills: Awaited<ReturnType<typeof maker.listAgentSkills>> = { success: true, skills: [] };
      const [builtins, skills, desktop] = await Promise.all([
        agentKind === 'acp'
          ? Promise.resolve(emptyCommands)
          : maker.listAgentCommands(agentKind, { sessionId: currentSession.id }),
        pluginSlashRemote
          ? Promise.resolve(emptySkills)
          : maker.listAgentSkills(agentKind, {
              ...(currentSession.workingDir ? { workingDir: currentSession.workingDir } : {}),
              forceReload: false,
              sessionId: currentSession.id,
            }).catch((error: unknown) => {
              if (isPluginSlash) return emptySkills;
              throw error;
            }),
        // desktop 命令是 additive 展示(白名单分流不依赖此清单,清单只参与同名 skill
        // 让行仲裁,见 desktopSlashCommands):拉取失败(含老被控端无此通道)静默降级
        // 为不展示,不能拖垮 builtin/skill 两路。
        maker.listDesktopCommands().catch(
          () => ({ success: false }) satisfies MobileDesktopCommandListResult,
          ),
      ]);
      return { builtins, skills, desktop };
    })
      .then(({ builtins, skills, desktop }) => {
        if (slashLoadSeqRef.current !== seq) return;
        const builtinCommands = builtins.success && Array.isArray(builtins.commands)
          ? builtins.commands
          : [];
        const skillCommands = skills.success && Array.isArray(skills.skills)
          ? skills.skills
          : [];
        const desktopCommands = desktop.success && Array.isArray(desktop.commands)
          ? filterMobileDesktopCommands(desktop.commands)
          : [];
        const merged = mergeSlashCommands(builtinCommands, skillCommands, desktopCommands);
        // 刷新失败(整体或部分)且缓存已画:保留缓存行、不置 error——
        // ComposerPaletteFrame 的 errorText 渲染在 children 之前,会把刚画的缓存
        // 整体盖住,可用面板被错误文案顶掉正是本 PR 要消除的体验(codex review R18)。
        const partialError = !builtins.success ? (builtins.error ?? 'slash command list failed')
          : !skills.success ? (skills.error ?? 'skill list failed')
            : null;
        if (!partialError) {
          setSlashCommands(merged);
          // desktop 命令(kind === 'desktop')不写入共享缓存:缓存被 new.tsx 等
          // 没有 desktop 命令分流逻辑的页面共读,写入会导致它们展示 /learn 但发送
          // 时走普通文本透传给 agent(静默失效)。
          writeSlashCommandCache(paletteCacheKey, merged.filter((c) => c.kind !== 'desktop'));
          setSlashPaletteError(null);
        } else if (!cachedCommands) {
          setSlashCommands(merged);
          setSlashPaletteError(partialError);
        }
      })
      .catch((err) => {
        if (slashLoadSeqRef.current !== seq) return;
        // 同上:缓存已画时保留旧列表且不置 error;无缓存可画才显示错误。
        if (!cachedCommands) {
          setSlashCommands([]);
          setSlashPaletteError(formatRemoteError(err));
        }
      })
      .finally(() => {
        if (slashLoadSeqRef.current === seq) setSlashPaletteLoading(false);
      });
    return () => { slashLoadSeqRef.current += 1; };
  }, [canUseRemoteSessionControls, composerTrigger.kind, currentSession, deviceId, maker, openLink, setSlashCommands, pendingSkillSelectionRef]);

  useEffect(() => {
    if (!canUseRemoteSessionControls || composerTrigger.kind !== 'at' || !currentSession?.workingDir || !deviceId) {
      atLoadSeqRef.current += 1;
      setAtResources([]);
      setAtPaletteLoading(false);
      setAtPaletteError(null);
      setAtResourcesTruncated(false);
      return;
    }
    // 旧行为是把 query 透传远端逐键扫描(每键一次 device-link 往返)。本地渲染层已有
    // filterAtResources 打分过滤,远端逐键只在结果被 cap 截断时才有增量价值,所以:
    //   - 打开面板拉一次全量并写缓存;全量未截断 → 逐键纯本地过滤,零远端流量;
    //   - 截断仓库 → 先画缓存,query 变化 debounce 后带 query 补搜(不进缓存);
    //   - TTL 内重开面板直接命中缓存不重拉。
    const agentKind = agentKindForSession(currentSession);
    const paletteCacheKey = buildComposerPaletteCacheKey(deviceId, agentKind, currentSession.workingDir);
    const query = composerTrigger.query.trim();
    const cachedScan = readAtResourceScanCache(paletteCacheKey);
    if (cachedScan) {
      setAtResources([...cachedScan.result.items]);
      setAtResourcesTruncated(cachedScan.result.truncated);
      setAtPaletteError(null);
      if (cachedScan.fresh && !cachedScan.result.truncated) {
        // 先作废在途请求再早退:切换会话 / workingDir 时上一个 scan 可能仍在天上,
        // 不递增 seq 它就仍匹配当前代,回来会用旧目录的结果覆盖刚画的缓存。
        atLoadSeqRef.current += 1;
        setAtPaletteLoading(false);
        return;
      }
    }
    const remoteQuery = cachedScan?.result.truncated ? query || undefined
      : undefined;
    const seq = ++atLoadSeqRef.current;
    // 缓存已画时 loading 置 false(而非跳过):ComposerPaletteFrame 的 spinner 会整体
    // 顶掉 children,置 true 会把刚画的缓存闪成「读取中」,而上一轮无缓存请求残留的
    // true 不清掉同样会盖住缓存行(与 slash 的缓存命中清 loading 同口径)。
    setAtPaletteLoading(!cachedScan);
    setAtPaletteError(null);
    const timer = setTimeout(() => {
      void withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.scanAtResources(agentKind, {
          workingDir: currentSession.workingDir!,
          cap: 2000,
          query: remoteQuery,
        });
      })
        .then((result) => {
          if (atLoadSeqRef.current !== seq) return;
          if (!result.success) {
            // 缓存已画时保留旧列表且不置 error——ComposerPaletteFrame 的 errorText
            // 渲染在 children 之前,会把刚画的缓存整体盖住(codex review R18);
            // 无缓存可画才清空并显示错误。
            if (!cachedScan) {
              setAtResources([]);
              setAtResourcesTruncated(false);
              setAtPaletteError(result.error ?? 'resource scan failed');
            }
            return;
          }
          const items = Array.isArray(result.items) ? result.items : [];
          const truncated = result.truncated === true;
          setAtResources(items);
          setAtResourcesTruncated(truncated);
          setAtPaletteError(null);
          // 只缓存全量扫描;带 query 的截断补搜是局部结果,不能当全量复用。
          if (!remoteQuery) {
            writeAtResourceScanCache(paletteCacheKey, { items, truncated });
            // 首拉即截断且用户已在输入:全量结果对该 query 的本地过滤不完整,而
            // effect 依赖不含缓存写入、不会自动重跑,这里立即链式补搜一次(不进缓存)。
            if (truncated && query) {
              void withTransientRemoteRetry(async () => {
                await openLink(deviceId);
                return maker.scanAtResources(agentKind, {
                  workingDir: currentSession.workingDir!,
                  cap: 2000,
                  query,
                });
              })
                .then((followup) => {
                  if (atLoadSeqRef.current !== seq) return;
                  if (!followup.success) return; // 补搜失败保留全量结果,不降级
                  setAtResources(Array.isArray(followup.items) ? followup.items : []);
                  setAtResourcesTruncated(followup.truncated === true);
                })
                .catch(() => undefined);
            }
          }
        })
        .catch((err) => {
          if (atLoadSeqRef.current !== seq) return;
          // 同上:缓存已画时不清列表、不置 error;无缓存可画才显示错误。
          if (!cachedScan) {
            setAtResources([]);
            setAtResourcesTruncated(false);
            setAtPaletteError(formatRemoteError(err));
          }
        })
        .finally(() => {
          if (atLoadSeqRef.current === seq) setAtPaletteLoading(false);
        });
    }, query === '' ? 0 : AT_RESOURCE_QUERY_DEBOUNCE_MS);
    return () => { clearTimeout(timer); atLoadSeqRef.current += 1; };
  }, [canUseRemoteSessionControls, composerTrigger, currentSession, deviceId, maker, openLink]);


  return (
    <>
          {!shareSelectionActive && canUseComposer && !isSharedTaskPeer(deviceId) ? (
            <ComposerPluginPalette
              deviceId={deviceId}
              workingDir={currentSession?.workingDir ?? undefined}
              draft={draft}
              enabled={contextSheetOpen || pluginPaletteVisible}
              visible={pluginPaletteVisible}
              horizontalInset={composerHorizontalInset}
              maxHeight={nativeShellLayout.paletteMaxHeight}
              onSelect={selectComposerPlugin}
              testID="session.pluginPalette"
            />
          ) : null}
          {!shareSelectionActive && canUseComposer && composerTrigger.kind === 'slash' ? (
            <ComposerPaletteFrame
              emptyText={t('session.common.noMatchingCommands')}
              errorText={slashPaletteError}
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
            </ComposerPaletteFrame>
          ) : null}

          {!shareSelectionActive && canUseComposer && composerTrigger.kind === 'at' ? (
            <ComposerPaletteFrame
              emptyText={atResourcesTruncated ? t('session.common.keepTypingToNarrow') : t('session.common.noMatchingResources')}
              errorText={atPaletteError}
              loading={atPaletteLoading}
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
            </ComposerPaletteFrame>
          ) : null}


    </>
  );
}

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
  voiceIsListening: boolean;
  voiceIsProcessing: boolean;
  voiceProcessingIndicator: ReturnType<typeof useMobileVoiceProcessingIndicator>;
  voiceIsBusy: boolean;
  voiceRecordingTimer: ReturnType<typeof useMobileVoiceRecordingTimer>;
  composerVoicePlacement: ReturnType<typeof resolveMobileComposerVoiceButtonPlacement> | undefined;
}
interface SessionComposerControls {
  toolbar: ReactNode;
  leading: ReactNode;
  trailing: ReactNode;
  attachmentTray: ReactNode;
  voiceButton: (style?: StyleProp<ViewStyle>) => ReactNode;
}
interface SessionComposerInputProps {
  canShowVoiceCallButton?: boolean;
  /** Hide dictation mic while a mobile voice call holds the native phone audio session. */
  dictationBlockedByVoiceCall?: boolean;
  promptRecommendation?: string | null;
  onDismissPromptRecommendation: () => void;
  source: ComposerDraftSource;
  sessionId: string;
  composerInputRef: RefObject<ComposerRichInputHandle | null>;
  canUseComposer: boolean;
  canStopComposer: boolean;
  canUseRemoteSessionControls: boolean;
  remoteUnavailableReason: string | null;
  composerSendUnavailableReason: string | null;
  voiceState: MobileVoiceState;
  voiceStartPending: boolean;
  voiceCaretPlacementPending: boolean;
  voiceError: string | null;
  /** The voiceprint filter just muted someone else's speech. */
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
  /** Reports where the input itself starts in the bottom overlay (below any recommendation card). */
  onInputTopLayout: (event: LayoutChangeEvent) => void;
  /** 聊天记录往下拖到输入框顶边时接手这次拖动。 */
  composerPullThrough: ComposerPullThroughBridge;
  renderControls: (state: SessionComposerControlState) => SessionComposerControls;
}

/** High-frequency editor, dictation, timer and resize state stops at this boundary. */
function SessionComposerInput({
  canShowVoiceCallButton = false,
  dictationBlockedByVoiceCall = false,
  promptRecommendation,
  onDismissPromptRecommendation,
  source, sessionId, composerInputRef, canUseComposer, canStopComposer, canUseRemoteSessionControls, remoteUnavailableReason, voiceState, voiceStartPending, voiceCaretPlacementPending, voiceError, voiceSpeakerFiltered, canRetryVoice, retryVoiceRecording, composerVoiceHoldArmed, setComposerVoiceHoldArmed, modelSheetOpen, permissionSheetOpen, sending, queueBusy, nativeShellLayout, composerTouchLayout, keyboardState, attachmentError, visualFocusComposer, applyRichComposerChange, setComposerDraft, handleComposerInputPressIn, beginPastePlaceholders, failPastePlaceholders, resolvePastedSessionLinkLabel, openVoiceSettings,
  composerSendUnavailableReason, attachmentCount, pendingUploadCount,
  onPasteImages, onDragActiveChange, onInputTopLayout, composerPullThrough, renderControls,
}: SessionComposerInputProps) {
  const { document: composerDocument, draft } = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { t, i18n: i18nInstance } = useTranslation();
  // 听写覆盖层只认轻点停止:边说边划屏翻看对话时手指常落在输入区上,不能因此掐断听写。
  const voiceDraftTap = useVoiceDraftTapToStop(handleComposerInputPressIn);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const windowDimensions = useAdaptiveWindow();
  const composerDock = useComposerDock();
  const [composerFocused, setComposerFocused] = useState(false);
  const composerPillOpen = useComposerPillOpen(composerDock.enabled && canUseComposer, () => composerInputRef.current?.focus());
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(composerFocused, () => composerInputRef.current?.focus());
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
  // 引用已是 ComposerDocument 内的 atom；排队编辑同样可能只有引用而没有可见
  // 文本，因此必须计入 payload，否则「保存修改」会被错误禁用。
  const composerQuoteCount = composerDocumentQuotes(composerDocument).length;
  // Context 面板是 Modal sheet,不再有内联附件面板 → attachmentPickerOpen 恒 false。
  const composerLayout = useMemo(() => buildSessionComposerLayout({
    attachmentBusy: false,
    // pending(乐观上传中)计入:拍完照 / 选完文件立即可点发送,send() 内部会等落定。
    attachmentCount: attachmentCount + pendingUploadCount,
    attachmentPickerOpen: false,
    // Stop 的可见性跟随真实运行 / 队列状态；断线时只单独禁用交互。
    canStop: canStopComposer,
    draftText: draft,
    queueBusy,
    quoteCount: composerQuoteCount,
    sendUnavailableReason: composerSendUnavailableReason,
    sending,
    voiceState,
  }), [
    attachmentCount,
    pendingUploadCount,
    canStopComposer,
    canUseComposer,
    composerQuoteCount,
    composerSendUnavailableReason,
    draft,
    i18nInstance.language,
    queueBusy,
    sending,
    voiceState,
  ]);
  // 图片粘贴是附件入口：发送期间只保留文字编辑，不接收新的图片或占位。
  // 失败回调始终保留，确保此前已开始的粘贴仍可清理占位。
  const composerImagePasteHandlers = useMemo(() => ({
    onPasteImages: sending ? undefined : onPasteImages,
    onPasteImagesLoading: sending ? undefined : beginPastePlaceholders,
    onPasteImagesLoadFailed: failPastePlaceholders,
  }), [beginPastePlaceholders, failPastePlaceholders, onPasteImages, sending]);
  const compactComposer = composerLayout.density === 'compact';
  // 发送槽双语义(对齐桌面 ChatInput 的主槽判定,voice busy = listening|submitting|refining):
  // 任务执行中且发送不可用、又没有语音在进行时,停止任务顶替发送位;语音一旦开始,
  // 发送键回到发送位(录音期=「结束并发送」,润色期=禁用态占位),停止任务退到
  // 语音按钮**左边**的独立槽。语音按钮由此永远是发送槽的左邻,右缘位置与是否有
  // 草稿/是否录音/任务是否执行全部无关——录音胶囊只向左生长,「原地再点一下」
  // 永远是停止录音,不会误停任务。
  const composerSendSlotIsStop = composerLayout.stop.visible
    && composerLayout.send.disabled
    && !sending
    && !voiceIsBusy
    && !voiceStartPending;
  // 只有确定性不可用(撤权 / 关闭远控等)才禁发送；普通断线与自动恢复状态仍可发，
  // 消息进入本地 outbox 等连接恢复。输入框在两类状态下都保持可编辑与持久化。
  const composerSendDisabled = composerLayout.send.disabled
    || (Platform.OS === 'ios' && !composerLayout.send.visible && !voiceStartPending);
  const composerStopDisabled = composerLayout.stop.disabled || !canUseRemoteSessionControls;
  const composerStopDisabledReason = !canUseRemoteSessionControls
    ? (remoteUnavailableReason ?? t('session.menu.aiRenameOffline'))
    : composerLayout.stop.disabledReason;
  const composerShowInlineStop = composerLayout.stop.visible && !composerSendSlotIsStop && !sending;
  // send.visible 在语音生命周期内恒 true(sessionOperation.ts),这里不再按
  // voiceIsListening 二次过滤——那正是「首段转写落地瞬间发送键冒出来」的跳变源。
  // 乐观 pending 期(state 还是 idle)同样要占住发送槽:否则空草稿按下语音时
  // 胶囊先在 12pt 档展开,listening 一到发送键出现又整体跳到 52pt 档。
  const composerShowSendButton = composerLayout.send.visible || voiceStartPending;
  const composerShowVoiceCallButton = canShowVoiceCallButton
    && !composerSendSlotIsStop
    && !composerShowSendButton
    && !voiceIsBusy
    && !voiceStartPending;
  const composerVoicePlacement = voiceUiAvailable
    ? resolveMobileComposerVoiceButtonPlacement({
      // 行尾有发送、语音通话或占发送位的停止按钮时让位;附件-only(无文字)同样命中。
      hasTrailingAction: composerSendSlotIsStop || composerShowSendButton || composerShowVoiceCallButton,
    })
    : undefined;
  // 录音计时(红点+m:ss 胶囊);pillWidth 同时驱动语音按钮与工具排占位 slot,
  // 胶囊展开时把左邻的停止任务按钮推开,而不是盖住它。expanded 含乐观 pending
  // (按下即展开),counting 只认真实采集(listening)——启动链路(权限弹窗等)
  // 不计入录音时长,pending 期显示静止的 0:00。
  // 停止后 150ms 内保持录音胶囊(仍禁止操作),超过才换处理转圈:快速收尾不闪转圈。
  const voiceProcessingIndicator = useMobileVoiceProcessingIndicator(voiceState);
  const voiceRecordingTimer = useMobileVoiceRecordingTimer({
    expanded: voiceIsListening || voiceStartPending || voiceProcessingIndicator.stopping,
    counting: voiceIsListening,
  });
  const composerEffectiveContentHeight = composerInputContentHeight;
  const voiceDraftShowsListeningPrompt = voiceIsListening && draft.length === 0;
  // 状态行只承载错误信息与声纹过滤提示(错误优先);「正在听 / 转写中」不再占一行,对齐桌面版——
  // 录音状态由输入框内的语音按钮形态(Mic / 红点计时胶囊 / spinner)表达。
  const voiceStatusText = voiceError ?? (voiceSpeakerFiltered ? t('composer.voice.speakerFiltered') : null);
  const voiceStatusVisible = voiceUiAvailable && Boolean(voiceStatusText);

  // 聚焦 / 面板打开 / 语音中呈现卡片形态（输入区全宽 + 底部工具排），其余保持单行简洁态。
  // 注意不看 composerLayout.density：有草稿 / 会话运行中未聚焦时也应收回简洁态，
  // 否则「拖回单行退出激活态」永远收不回去。
  // 语音结束后草稿仍有内容时经 hold 保持展开(一行文字也不收),
  // 不随 voiceIsBusy 归零塌回简洁态。
  const composerVoiceHoldActive = resolveComposerVoiceHoldActive({
    armed: composerVoiceHoldArmed,
    draftText: draft,
  });
  const composerCardActive = (canUseComposer && (composerFocused || composerPillOpen.opening || composerDragOpen))
    || modelSheetOpen
    || permissionSheetOpen
    || voiceStartPending
    || voiceIsBusy
    || composerVoiceHoldActive;
  const recommendationPresentation = usePromptRecommendationVisibility(sessionId, draft, composerCardActive);
  const visibleRecommendation = promptRecommendation && recommendationPresentation.visible
    && !composerQuoteCount && !attachmentCount && !pendingUploadCount
    && canUseComposer && !canStopComposer && !sending && !queueBusy
    && !voiceIsBusy && !voiceStartPending && !modelSheetOpen && !permissionSheetOpen
    ? promptRecommendation : null;
  const acceptRecommendation = useCallback(() => {
    if (!promptRecommendation) return;
    recommendationPresentation.hide();
    setComposerDraft((current) => current ? `${current}\n${promptRecommendation}` : promptRecommendation);
    composerInputRef.current?.focus();
  }, [promptRecommendation, recommendationPresentation.hide, setComposerDraft, composerInputRef]);
  useComposerCardTransition(composerCardActive, keyboardState, modelSheetOpen || permissionSheetOpen);
  const composerChromeHeight = useMemo(() => {
    const statusReserve = voiceStatusVisible
      ? COMPOSER_STATUS_ROW_RESERVED_HEIGHT + COMPOSER_STACK_GAP_HEIGHT
      : 0;
    const rowChrome = composerCardActive
      ? COMPOSER_CARD_ROW_CHROME_HEIGHT
      : COMPOSER_INPUT_ROW_CHROME_HEIGHT;
    // 附件托盘与文字同在卡片里:计入 chrome,文字超出时由输入框自己滚、裁掉上方文字。
    return (
      COMPOSER_VERTICAL_PADDING_HEIGHT + statusReserve + rowChrome + composerAttachmentTrayHeight
    );
  }, [composerAttachmentTrayHeight, composerCardActive, voiceStatusVisible]);
  const composerInputMaxContentHeight = useMemo(() => {
    const availableHeight = nativeShellLayout.composerMaxHeight - composerChromeHeight;
    return Math.min(
      COMPOSER_INPUT_MAX_CONTENT_HEIGHT,
      Math.max(COMPOSER_INPUT_SINGLE_LINE_CONTENT_HEIGHT, availableHeight),
    );
  }, [composerChromeHeight, nativeShellLayout.composerMaxHeight]);
  // 下拉收起 = 退出聚焦激活态(模型浮窗已是独立 Modal,拖拽手势够不到它,无需在此关闭)。
  // 语音结束 hold 态未聚焦,blur 是 no-op,需显式解除 hold 才能收回简洁态。
  const handleComposerSnapToAuto = useCallback(() => {
    setComposerVoiceHoldArmed(false);
    composerInputRef.current?.blur();
  }, []);
  // Installed apps arbitrate grabber/scroll ownership on UI via Gesture.Native.
  // Retain the native scroll switch for Expo Go's PanResponder fallback.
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
  // Only enable shell scrolling when attachments or palettes can overflow.
  const composerShellScrolls = (nativeShellLayout.composerScrollEnabled || composerTrigger.kind !== 'none')
    && composerShellHasScrollableContent;
  const composerResize = useComposerResize({
    autoMaxContentHeight: composerInputMaxContentHeight,
    // 外壳自己要滚（附件 / 候选面板溢出）时卡片上的竖直拖动归外壳，调高只走顶边把手；
    // 收起态往上拖拉开。
    bodyDragEnabled: canUseComposer && (composerCardActive ? !composerShellScrolls : !composerLayout.input.disabled),
    onDragOpenChange: handleComposerDragOpenChange,
    onDragOpenCommit: handleComposerDragOpenCommit,
    // 简洁态一律收到单行(下拉收起和点别处收键盘的结果一致);
    // auto / manual 记忆保留,重新聚焦后恢复。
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
  // manual 高度跨聚焦/失焦、键盘开合保留(用户拖出的高度是显式意图);
  // 唯一自然失效点:草稿清空(发送成功/删光)回 auto,避免空输入框残留定高。
  const composerResizeReset = composerResize.reset;
  useEffect(() => {
    if (draft.length === 0) {
      composerResizeReset();
      // 草稿清空(发送成功/删光)后语音结束 hold 也失去意义,一并解除。
      setComposerVoiceHoldArmed(false);
    }
  }, [draft, composerResizeReset]);
  const composerInputIsMultiline = composerResize.dragging
    || composerResize.mode === 'manual'
    || (draft.length > 0
      && (draft.includes('\n') || composerEffectiveContentHeight > COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD));
  const composerInputVisibleHeight = composerResize.visibleContentHeight;
  const composerInputScrollEnabled = composerResize.scrollEnabled;
  // Native gesture arbitration lets the grabber win without waiting for JS.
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
  const renderComposerInputOverlay = () => voiceIsListening && nativeComposerAvailable ? (
    <Pressable accessibilityLabel={t('session.common.voiceStopRecording')} accessibilityRole="button" onPress={voiceDraftTap.onPress} onTouchStart={voiceDraftTap.onTouchStart} onTouchMove={voiceDraftTap.onTouchMove} onTouchEnd={voiceDraftTap.onTouchEnd} onTouchCancel={voiceDraftTap.onTouchCancel} style={styles.voiceDraftOverlay} testID="session.voiceDraftOverlay" />
  ) : voiceIsListening ? (
    // 「点输入区 = 想打字 → 停止听写」由这层 RN 覆盖层承接。听写期间真正盖在输入区上的
    // 就是它;底下的富文本 WebView 此刻是 hidden(opacity 0),iOS hitTest 会跳过 alpha≈0
    // 的 view,它根本收不到触摸——把停听写挂在 WebView 的 focus / touch 上都不成立
    // (focus 还会被 WKWebView 自己恢复焦点误触发,掐断刚开始的听写)。
    <Pressable
      accessibilityLabel={t('session.common.voiceStopRecording')}
      accessibilityRole="button"
      // 松手才停且只认轻点(见 useVoiceDraftTapToStop):边说边划屏看对话不能掐断听写。
      // onPress 同时是无障碍激活(VoiceOver / TalkBack)的入口。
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

  // 听写期间只滚动覆盖层跟随最新文字,**不碰隐藏编辑器的 caret**(2026-07-28):
  // 旧实现每段转写都把选区挪到末尾,而富文本编辑器的选区操作底层是 WebView
  // 程序化 focus,配合 keyboardDisplayRequiresUserAction={false} 会在点语音的
  // 同时弹出软键盘。#551 之前这个 focus 表现为「听写刚开始就被掐断」(focus 即
  // 停听写),#551 修掉掐断后它幸存为弹键盘。听写中输入框本就隐藏(覆盖层渲染
  // 草稿),caret 无意义;落焦统一放在听写结束点(finishVoiceRecording)。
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


  const controls = renderControls({ composerLayout, composerSendUnavailableReason, composerStopDisabledReason, composerStopDisabled, composerShowInlineStop, composerSendSlotIsStop, composerShowSendButton, composerShowVoiceCallButton, composerSendDisabled, voiceIsListening, voiceIsProcessing, voiceProcessingIndicator, voiceIsBusy, voiceRecordingTimer, composerVoicePlacement });
  return (
    <>
      {visibleRecommendation ? (
        <View style={{ paddingHorizontal: composerTouchLayout.composerPaddingHorizontal }}>
          <PromptRecommendation
            key={`${sessionId}:${visibleRecommendation}`}
            prompt={visibleRecommendation}
            onAccept={acceptRecommendation}
            onDismiss={onDismissPromptRecommendation}
          />
        </View>
      ) : null}
      {/* Zero-height marker: the edge backdrop starts at the input, not at cards above it. */}
      <View onLayout={onInputTopLayout} pointerEvents="none" testID="session.composerInputTop" />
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
                    {canOpenVoiceSettings ? (
                      <RouteActionButton
                        accessibilityLabel={t('session.common.openMicPermission')}
                        hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                        onPress={openVoiceSettings}
                        style={styles.voiceCancelButton}
                        testID="session.voiceSettingsButton"
                      >
                        <Settings color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                      </RouteActionButton>
                    ) : canRetryVoice && voiceError && !voiceIsBusy && !voiceStartPending ? (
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
                {attachmentError ? (
                  <Text style={styles.attachmentErrorText} testID="session.attachmentStatus">
                    {attachmentError}
                  </Text>
                ) : null}
                {/* Keep UIKit's shadow outside the scrolling viewport's rectangular clip. */}
                <ComposerFrame
                  onTouchStart={recommendationPresentation.hide}
                  expanded={composerCardActive}
                  expandToken={composerPillOpen.expandToken}
                  unframed={!nativeComposerFrameAvailable}
                  style={styles.composerScrollFrame}
                >
                {/* 卡片任意处上下拖动调高；文字区先滚动、滚到头才调高（resolveComposerBodyDrag）。 */}

                <View style={[
                  styles.composerSurface,
                  compactComposer && !composerCardActive && styles.composerSurfaceCompact,
                ]}>
                  <ResizableComposerInputRow resize={composerResize}
                    key={sessionId}
                    frameOutside={nativeComposerFrameAvailable}
                    bodyScrollGesture={composerResize.scrollGesture}
                    bodyScrollRef={composerScrollViewRef}
                    bodyScrollTestID="session.composerScroll"
                    bodyScrollEnabled={composerScrollEnabled}
                    collapsedHeight={composerDock.enabled ? composerDock.pillHeight : undefined}
                    onCollapsedPress={composerPillOpen.onCollapsedPress}
                    accessibilityLabel={t('session.screen.composerPlaceholder')}
                    accessibilityHint={composerLayout.input.disabledReason ?? undefined}
                    accessoryAbove={controls.attachmentTray}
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
                    // 听写期间把输入区撑到 44pt 触控目标:命中层盖在 inputFrame 上,
                    // hitSlop 越不过父边界(见常量注释)。
                    inputFrameMinHeight={Platform.OS !== 'ios' && voiceIsListening ? MOBILE_COMPOSER_MIN_TOUCH_TARGET : undefined}
                    inputElement={
                <ComposerRichInput
                        ref={composerInputRef}
                        accessibilityHint={composerLayout.input.disabledReason ?? undefined}
                        accessibilityLabel={t('session.screen.composerPlaceholder')}
                        document={composerDocument}
                        editable={!composerLayout.input.disabled}
                        height={composerInputVisibleHeight}
                        animatedHeight={composerResize.contentHeight}
                        hidden={voiceIsListening && !nativeComposerAvailable}
                        caretHidden={voiceIsListening || voiceCaretPlacementPending}
                        maxHeight={composerResize.inputMaxHeight}
                        opticalPadding={composerCardActive}
                        onBlur={() => {
                          setComposerFocused(false);
                          setComposerVoiceHoldArmed(false);
                        }}
                        onChangeDocument={applyRichComposerChange}
                        onFocus={() => setComposerFocused(true)}
                        onHeightChange={handleComposerRichInputHeight}
                        onScrollEdgeChange={composerResize.setTextScrollEdge}
                        {...composerImagePasteHandlers}
                        placeholder={voiceIsListening ? '' : composerLayout.input.placeholder}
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
                    inputOverlay={renderComposerInputOverlay()}
                    inputStyle={voiceIsListening ? styles.inputVoiceHidden : undefined}
                    inputTestID="session.composerInput"
                    leading={controls.leading}
                    maxHeight={composerResize.inputMaxHeight}
                    multilineShape={!composerCardActive && composerInputIsMultiline}
                    onBlur={() => {
                      setComposerFocused(false);
                      // 失焦收起与「点别处收键盘」同语义:语音结束 hold 一并解除。
                      setComposerVoiceHoldArmed(false);
                    }}
                    onChangeText={setComposerDraft}
                    onContentSizeChange={handleComposerInputContentSizeChange}
                    onFocus={() => {
                      setComposerFocused(true);
                      handleComposerInputPressIn();
                    }}
                    {...composerImagePasteHandlers}
                    onPressIn={handleComposerInputPressIn}
                    placeholder={voiceIsListening ? '' : composerLayout.input.placeholder}
                    placeholderTextColor={colors.textPlaceholder}
                    pullThrough={composerPullThrough}
                    grabberTestID="session.composerResizeGrabber"
                    scrollEnabled={composerInputScrollEnabled}
                    selectionColor={colors.inputCaret}
                    testID="session.composerInputRow"
                    toolbar={controls.toolbar}
                    trailing={composerCardActive ? null : controls.trailing}
                    value={draft}
                    voicePlacement={composerVoicePlacement}
                  />
                </View>
                </ComposerFrame>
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
  const loadEarlierAction = buildSearchLoadEarlierAction({
    hasHits,
    hasOlderMessages,
    loading: loadingEarlier,
    query,
  });
  // 两端同一套计数文案；命中内容直接在原消息处定位，不再重复展示预览（ios-native-design §5）。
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
        {/* 把手仅作视觉暗示(SheetSurface 同款 SheetGrabber);本 ad-hoc 面板不接拖动手势,点背板即可关。 */}
        <SheetGrabber style={styles.adhocSheetGrabber} />
        <View style={styles.adhocSheetHeader}>
          <View style={styles.adhocSheetHeaderText}>
            <Text style={styles.adhocSheetTitle}>{t('session.screen.searchTitle')}</Text>
          </View>
        </View>
        <View style={styles.searchPanel} testID="session.searchPanel">
          {/* 单行搜索框统一胶囊:底色 / 描边 / 高度与首页 HomeSearchBar 对齐(HomeSearchBar 自带筛选钮,这里不需要,故只对齐样式)。 */}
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

function SessionSyncPlaceholder({
  loading,
  onSync,
}: {
  loading: boolean;
  onSync?: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
      <View style={styles.sessionSyncPlaceholder} testID="session.unsyncedState">
      <View style={styles.sessionSyncRow}>
        <Text style={styles.sessionSyncTitle}>{loading ? t('session.screen.syncingSession') : t('session.screen.awaitingSync')}</Text>
        {onSync ? (
          <RouteActionButton
            accessibilityLabel={t('session.screen.resync')}
            disabled={loading}
            hitSlop={7}
            onPress={onSync}
            style={styles.sessionSyncButton}
            testID="session.unsyncedSyncButton"
          >
            {loading ? (
              <ActivityIndicator color={colors.textSecondary} size="small" />
            ) : (
              <RefreshCw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            )}
          </RouteActionButton>
        ) : null}
      </View>
    </View>
  );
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
    // 子 agent 卡的内层也要纳入语音"回复上一条"上下文:最新 assistant 内容可能在子 agent 卡尾部。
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
  /**
   * 按下即生效的兜底(仅安卓启用):平台中途取消手势时 onPress 永不到达(按钮只闪
   * 一下就没了),宽限到期后照样触发。正常松手仍然立即触发。详见 composerPressFallback。
   */
  pressInFallback?: boolean;
  /** responder 被系统/滚动终止时的回调(正常松手不触发);语音按钮用它撤销按下即录。 */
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
    // 仅安卓启用:要修的是安卓中途取消手势;iOS 保持纯松手触发,长按不提前发送。
    enabled: Platform.OS === 'android' && pressInFallback && !interactionDisabled,
    onPress: () => onPress?.(),
  });
  const handlePressIn = useCallback((event: GestureResponderEvent) => {
    pressFallback.beginPress(event.nativeEvent.pageX, event.nativeEvent.pageY);
    onPressIn?.(event);
  }, [onPressIn, pressFallback]);
  const handlePress = useCallback(() => {
    // 兜底已经先执行过动作:正常松手不再重复执行。
    if (pressFallback.finishPress()) return;
    onPress?.();
  }, [onPress, pressFallback]);
  // 漂移撤销必须走 Pressable 的官方 onPressMove 通道:RN 0.86.3 的 Pressable
  // 不解构 onResponderMove(落入 restProps),render 时 {...eventHandlers} 在后
  // 把它整个覆盖——挂 onResponderMove 的 move 处理器在真机上收不到事件,
  // 12pt 漂移兑底形同虚设(划过发送键 300ms 后会误发)。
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
  /** 读屏标签;缺省 = 可见 label(远程 Agent 任务追加 Agent 位置说明)。 */
  accessibilityLabel?: string;
  disabled?: boolean;
  effortTestID?: string;
  errorTone?: boolean;
  icon?: typeof Hand;
  /** Fast 已生效 → label 后缀 Zap 闪电(对齐桌面 trigger)。 */
  fastOn?: boolean | 'ultrafast';
  label: string;
  /** 次级元信息（如自定义智能路由后紧跟的半角括号模型短名），使用次级文字色与常规字重。 */
  secondaryLabel?: string;
  shortcut?: ComposerEffortShortcut | null;
  /** 追加在次级元信息后的主文本后缀（如 ` · 超高`）。 */
  suffixLabel?: string;
  /** 前缀节点(模型药丸传来源官方 mark);与 icon 二选一。 */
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
  outputTokens: reportedOutputTokens,
  generationDurationMs: reportedGenerationDurationMs,
  generationReliable: reportedGenerationReliable,
  tokenSpeed,
  generationActive,
  replyStreaming,
  visible,
  slowSendPhase = null,
}: {
  availableRegion?: LayoutRect;
  sessionKey: string;
  reconnectAttempt: RemoteSessionRunStatus['reconnectAttempt'];
  /** 自愈 / 供应商组换电脑进行中：只显示这一行状态(与消息流里的进行中行同一个说法)。 */
  pendingRecovery?: { label: string; attempt?: number; maxAttempts?: number; recoveryAction?: boolean } | null;
  /** A durable input was accepted but no execution signal has arrived yet. */
  preparationLabel?: string | null;
  sideTaskRunning: boolean;
  startedAt: number | null;
  rateStartedAt?: number | null;
  streaming?: boolean;
  tokenUsage: number;
  outputTokens: number;
  generationDurationMs: number;
  generationReliable: boolean;
  /** Host-measured live tok/s; replaces the usage-counter estimate when present. */
  tokenSpeed?: TokenSpeedSnapshot;
  generationActive: boolean;
  replyStreaming: boolean;
  visible: boolean;
  /** Set once a new task's creation has waited past the slow-send delay. */
  slowSendPhase?: SlowSendPhase | null;
}) {
  // Host speed counts and times generation itself; usage counters stay the fallback.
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

  // Elapsed uses the local fallback. Sampling keeps the raw remote start so a
  // terminal null is not a new turn, and a local send is not the previous rate.
  const samplerStartedAt = rateStartedAt === undefined ? startedAt : rateStartedAt;
  const rateHistory = useRunningTokenRateHistory({
    sessionKey,
    startedAt: samplerStartedAt,
    outputTokens,
    generationDurationMs,
    // The host's own speed measurement stands on its own, and outlives the pill's visibility:
    // the legacy usage-paired flag only covers the counters (it clears when a Claude turn has
    // subagent output), and the card keeps the finished turn's reading.
    generationReliable: (tokenSpeed ? true : generationReliable && visible) && !reconnectAttempt && !sideTaskRunning && !preparationLabel,
    tokenSpeed,
    streaming,
  });

  if (pendingRecovery && (pendingRecovery.recoveryAction || !reconnectAttempt)) {
    // 自愈 / 换电脑进行中：只显示这一行状态，不带耗时与速率(这一轮还没有结局)。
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
  // The pill shows only a live reading; the card keeps the last one.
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
  // The pill shows the speed itself; the details sheet says which reading it is.
  const rateText = rateValue ? t('session.screen.tokenRate', { rate: rateValue }) : null;
  const showUsageMeta = !showElapsedOnly && (Boolean(rateText) || tokenUsage > 0);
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
    : // 发送等待超过阈值时,同一行先说明卡在哪一步;创建完成后回到「思考中」。
      slowSendPhase ? t(`session.new.slowSend.${slowSendPhase}`)
    : replyStreaming && !sideTaskRunning ? t('session.screen.replyStreaming')
    : t('session.screen.thinking');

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
  // 按界面语言本地化(中文「3 分 25 秒」),不再固定输出英文 `3m 25s`。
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

function ComposerPaletteFrame({
  children,
  emptyText,
  errorText,
  loading,
  maxHeight,
  testID,
}: {
  children: ReactNode;
  emptyText: string;
  errorText: string | null;
  loading: boolean;
  maxHeight: number;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const hasRows = Array.isArray(children) ? children.length > 0 : !!children;
  return (
    <View style={[styles.palettePanel, { maxHeight }]} testID={testID}>
      {loading ? (
        <View style={styles.paletteStatusRow}>
          <ActivityIndicator color={colors.textSecondary} />
          <Text style={styles.paletteStatusText}>{t('session.common.paletteLoading')}</Text>
        </View>
      ) : errorText ? (
        <Text style={styles.paletteStatusText}>{errorText}</Text>
      ) : hasRows ? (
        children
      ) : (
        <Text style={styles.paletteStatusText}>{emptyText}</Text>
      )}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: colors.surface },
  keyboard: { flex: 1 },
  sessionChrome: {
    left: 0,
    // Native glass buttons expand past the compact header during a press.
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
  // Same card as the other bars above the composer, so the transcript never shows through.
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
  // 排队消息编辑提示条(composer 上方):✎ + 「正在编辑第 N 条排队消息」 + × 放弃。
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
    // Match the home UINavigationBar's compact row, below the existing safe area.
    // Keep 44pt touch targets; larger text may still grow the row naturally.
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
  // 队列 / 搜索共用的 ad-hoc sheet 面板样式(仅视觉暗示的把手走 SheetSurface 的 SheetGrabber)。
  // ad-hoc 面板的 paddingTop 由把手容器自带(SheetSurface 里由 dragZone 提供)。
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
    // 两钮各 hitSlop 5 扩到 44pt 命中区,间距 ≥10 才不互相重叠。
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
  sessionSyncPlaceholder: {
    flex: 1,
    justifyContent: 'flex-start',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
  },
  sessionSyncRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  sessionSyncTitle: {
    alignSelf: 'center',
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  sessionSyncButton: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    height: 30,
    width: 30,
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
  composerSurface: {
    flexShrink: 1,
    gap: 6,
  },
  composerSurfaceCompact: {
    gap: 0,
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
  composerActivityMetaText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  // 不设 maxWidth 硬上限:模型名尽量显示全,只在工具排空间不足时才收缩截断
  // (flexShrink + 文本 numberOfLines,剩余空间归 toolbarSpacer)。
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
  // 语音按钮撑满 VoicePillWidthFrame,宽度由外框的过渡驱动;裁剪保证展开初段
  // 红点 + 计时尚未装下时不会溢出盖住左邻控件。
  voicePillFill: { overflow: 'hidden', width: '100%' },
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
  // 热区流内就是 44×44,祖先链不再靠负 margin / 溢出子节点。
  // 可见加号仍是 34pt,与文字 / 麦克风共中线。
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
  // 草稿滚动层填满外层触摸区(外层负责「点输入区停听写」,自身 pointerEvents 关闭)。
  voiceDraftScroll: {
    flex: 1,
  },
  // 内边距与真实输入框同源:差一点就会让听写文字与非听写文字左右错位、换行位置不同。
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
  // 草稿层的文本档必须与真实 TextInput 完全一致,否则换行位置错开、超出的行被裁在
  // 框外(见 MOBILE_COMPOSER_DRAFT_TEXT_STYLE)。
  voiceDraftText: {
    color: colors.textPrimary,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  voiceDraftListeningPrompt: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: COMPOSER_INPUT_LINE_HEIGHT,
  },
  // 语音态占位文案渲染的就是普通态 TextInput 的 placeholder,颜色必须同源
  // (placeholderTextColor 也是 textPlaceholder),否则一进语音态这行字会变色。
  voiceDraftListeningText: {
    color: colors.textPlaceholder,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  palettePanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    maxHeight: 260,
    padding: spacing.sm,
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
  paletteStatusRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 40,
  },
  paletteStatusText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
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
