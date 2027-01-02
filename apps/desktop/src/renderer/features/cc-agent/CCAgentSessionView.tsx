import type { TurnStopTrigger } from '@cindy/maker-shared/turn-end';
import { useSessionMessageNavigation } from './hooks/useSessionMessageNavigation';
import { SessionHistorySearch } from './SessionHistorySearch';
import { isAcpInlineMediaLimit } from '../../../shared/inputError';
import { manualQueueMergeRunLengths } from '../../../shared/manualQueueMerge';
import { queueDispatchRow } from '../../../shared/agentInputQueue';
import { sendReviewMessage, useReviewSender } from '../right-sidebar/plugins/review/reviewSender';
import { SessionRightSidebarRegistration } from './SessionRightSidebarRegistration';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { useInCompanionSplitPane, useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { useProjectInfo } from './hooks/useProjectInfo';
import { SessionProjectSettingsDialog } from './sidebar/SessionProjectMenuButton';
import { getLiveErrorMessageClientId, type ChatMessage } from '@/lib/makerChatStore';
import { usePendingToolRoute } from '@/lib/toolFailureRecovery';
import { isReroutedSwitch } from './lib/reroutedFailedTurn';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { findDismissedErrorTailMessage, findErrorTailMessage, hasSavedPiInterruptedReply, isLocalPiExecution } from '@/lib/errorTailMessage';
import { PendingQueueBubble } from '@/components/chat/PendingQueueBubble';
import { findStopIndex } from '@/components/new-chat/pendingQueueHold';
import { findLatestEditableQueuedMessage } from '@/components/new-chat/pendingQueueRowPresentation';
import { McpAppPermissionPrompt } from '@/components/chat/McpAppPermissionPrompt';
import { PluginUiEnablePrompt } from '@/components/new-chat/PluginUiEnablePrompt';
import { McpSetupPrompt, useMcpSetupRequest } from '@/components/new-chat/McpSetupPrompt';
import { deviceDisplayName } from '@/lib/deviceName';
import { VoiceCallComposerSlot } from '../bots/voice/GlobalVoiceCall';
import { readVoiceCallConfiguration } from '../bots/voice/voiceConfiguration';
import { sendVoiceCallCommand, useVoiceCallSummary } from '../bots/voice/voiceCallStore';
import { visibleVoiceCallMessages } from '../bots/voice/VoiceCallTranscript';
import { useMessageReadAloud } from '../bots/voice/useMessageReadAloud';
import { MessageReadAloudContext } from '@/components/chat/MessageReadAloudContext';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { remoteAppNotRunningI18nKey } from '../../../shared/remoteAppNotRunning';
import { workingDirEquals } from '../../../shared/workingDir';
import { shouldShowFailedScheduleNotice } from '@cindy/maker-shared/schedule-model';
import { useQuestionDecisionInFlight } from '@/lib/questionDecisionsInFlight';
import {
  hasBlockingQueueInteractionLock,
  isExecutionPausedLocks,
  isHiddenPendingQueueClientId,
  isQueueEffectivelyPaused,
  mapVisibleQueueTargetIndex,
} from '@cindy/maker-shared/queue';
import { codexCompactProxyLimit } from '@cindy/maker-shared/context-overflow-error';
import { canContinueFailedTurn } from '@cindy/maker-shared/synthetic-trigger';

import {
  Profiler,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { CSSProperties, ReactNode, Ref } from 'react';
import { Navigate, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import {
  getProvisionalDraftTaskId,
  subscribeProvisionalDraftTaskId,
} from './lib/provisionalDraftTaskId';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { parseSessionPluginEngineDisplay, parseSessionRemoteModelDisplay } from '@cindy/maker-shared';
import {
  GOOGLE_GEMINI_MARK_DATA_URL,
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityProviderId,
} from '@cindy/maker-shared/branding';
import { CindyMakeSessionGate } from './CindyMakeSessionGate';
import { PluginSessionContent } from './PluginSessionContent';
import { SessionRouteOriginGate } from './SessionRouteOriginGate';
import { usePluginSkillSetup } from './pluginSkillSetup';
import { useBotIslandVisibleSession } from '@/features/bots/useBotIslandVisibleSession';
import { MainChatDecisionReminder } from '@/features/bots/MainChatDecisionReminder';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../shared/agentKindConversion';
import { isPluginEngineEffort, isPluginEngineKind, isPluginEngineSwitchSourceAllowed, pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId, type PluginEngineEffort } from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import {
  findPluginEngine,
  requestPluginEnginesRefresh,
  useDevicesPluginEngines,
  usePluginEngineIdentity,
  usePluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  controlledPluginEngineSources,
  isSamePluginEngineChoice,
  pluginEngineModelName,
  remotePluginEngineChoices,
  resolvePluginEngineFastMode,
  resolvePluginEngineSessionSwitchEffort,
  resolvePluginEngineSessionSwitchFastMode,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import {
  usePluginEngineChoiceLabel,
  type PluginEngineSessionPickerProps,
  type PluginEnginesPickerProps,
} from '@/components/new-chat/PluginEnginesSection';
import { useTranslation } from 'react-i18next';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { pluginContextUsage } from './lib/pluginContextUsage';
import { makeEntryNewMakerRouteState } from './lib/newMakerRouteState';
import { NEW_TASK_ROUTE } from './lib/newTaskEntry';
import {
  buildErrorDiagnosisPrompt,
  prefillErrorDiagnosisDraft,
  type ErrorDiagnosisSource,
} from '@/lib/errorDiagnosisPrompt';
import { compactAndRecoverCompanionSession } from './companionRequestTooLargeRecovery';
import {
  formatModelRecoveryAction,
  formatModelSourceSwitch,
  isCodexResumeNotReadyProjectionError,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import {
  ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
  isClaudeSessionOwnerRefusedError,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';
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
import {
  connectedProvidersForAgent,
  EFFORT_VALUES,
  providerOffersModel,
} from '@cindy/model-providers';
import type { SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '@/hooks/useProportionalWidth';
import { useSubagentRunStatusSnapshot } from '@/hooks/useSubagentRunStatusIndex';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  Brain,
  CircleDashed,
  CornerUpLeft,
  Monitor,
  Square,
  X,
} from 'lucide-react';

import { cn, basename } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { createRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import { Spinner } from '@/components/ui/spinner';
import { setRemoteReceiptDisplayReady } from '@/lib/sessionAttentionStore';
import { shortSessionId } from '@/lib/sessionId';
import { isQuotaExhaustedErrorMessage } from '@/utils/quotaError';
import { isOverloadErrorMessage } from '@/utils/overloadError';
import type { CollabWorkerKind } from '@/components/new-chat/ExtraDirsButton';
import { ChatInput, type SessionModelPick } from '@/components/new-chat/ChatInput';
import { TaskComposerPet } from '@/cindy-brain/ComposerPetSlot';
import { PluginUiSlot, PluginUiWorkdirButton, usePluginUiHas, usePluginComposerSnapshotSubscribers } from '@/cindy-brain/PluginUiContributions';
import {
  SessionSubscriptionAccountProvider,
  sessionSubscriptionPoolProvider,
} from '@/components/new-chat/SessionSubscriptionAccount';
import {
  bindModelGroupSession,
  deviceLinkNameSources,
  stageSessionModelGroup,
  isModelGroupSwitchOfferCurrent,
  modelGroupLocationNameFrom,
  resolveModelGroup,
  unbindModelGroupSession,
  useModelGroups,
  useModelGroupSwitchOffer,
} from '@/features/model-groups/modelGroupsClient';
import { modelGroupSwitchFailedText, modelGroupSwitchUnavailableText } from '@/features/model-groups/modelGroupSwitchFailure';
import { TaskMixedBalanceScope } from '@/features/model-groups/TaskMixedBalance';
import {
  bindDeviceModelGroupSession,
  stageDeviceSessionModelGroup,
  resolveDeviceModelGroup,
  unbindDeviceModelGroupSession,
  useDeviceModelGroups,
} from '@/features/model-groups/remoteModelGroups';
import {
  beginAgentSwitchOperation,
  hasPendingAgentSendDispatch,
  hasPendingAgentSwitchOperation,
  subscribeAgentSwitchPending,
} from '@/lib/agentSwitchCoordinator';
import { modelGroupSwitchOfferModelLabel } from '../../../shared/modelGroupRouteNoteText';
import { findModelGroupRoute, type ModelGroupSelection } from '../../../shared/modelGroups';
import { usageModelSelection } from '../../../shared/usageModelLabel';
import { CindyMakeComposerMask } from '@/components/cindy-make/CindyMakeComposerMask';
import {
  getCindyMakeTestRecovery,
  getCindyMakeComposerPhase,
  getCindyMakePendingTest,
  getCindyMakePreparation,
} from '@/lib/cindyMakeComposer';
import { CindyMakeTestCard } from '@/components/cindy-make/CindyMakeTestCard';
import { SessionResourceCards } from '@/features/device-link/SessionResourceCards';
import { useSessionResourceCards } from '@/features/device-link/useSessionResourceCards';
import { CindyMakeEditingActions } from '@/components/cindy-make/CindyMakeEditingActions';
import { useCindyMakeEditing } from '@/components/cindy-make/useCindyMakeEditing';
import { useCindyMakeState } from '@/lib/cindyMakeState';
import { resolveLearnDesktopCommandFeedback } from '@/features/learn/desktopCommandFeedback';
import {
  openSideChatTab, sideChatRestoreUnavailableKey, sideChatUnavailableKey, watchSideChatTabs,
} from '@/features/right-sidebar/lib/openSideChatTab';
import { GoalIndicator } from '@/components/new-chat/GoalIndicator';
import { PinnedPlanPanel } from '@/components/new-chat/PinnedPlanPanel';
import { sessionsStore } from '@/lib/sessionsStore';
import { useClaudeSessionOwnerRecovery } from './hooks/useClaudeSessionOwnerRecovery';
import { useSessionDwellPrewarm } from './hooks/useSessionDwellPrewarm';
import { useStopOrcaCollab } from './hooks/useStopOrcaCollab';
import { useWorkerProjection, useWorkerProjectionOwner } from './hooks/workerProjectionStore';
import type { CreateWorkerForm } from './CreateWorkerPopover';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { requestNewWorkerWhenPanelVisible } from './lib/newWorkerShortcut';
import { leadModelDefaultFromSession } from '@/state/workerCreationPrefs';
import { createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel } from './workerLabel';
import { getRemoteDraftDefaults } from './remoteDraftDefaultsCache';
import { setModelWithWindowConfirmation } from './lib/modelWindowConfirmation';
import { TakeoverMask } from '@/components/new-chat/TakeoverMask';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { IssueConfirmCard } from './IssueConfirmCard';
import { RenameSessionsConfirmCard } from './RenameSessionsConfirmCard';
import { GhostGrantConfirmCard } from './GhostGrantConfirmCard';
import { InputHandoffCard } from '@/features/input-handoff/InputHandoffCard';
import { RemoteDesktopConfirmationNotice } from './RemoteDesktopConfirmationNotice';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { toAskQuestionContextMessages } from '@/components/chat/AskUserQuestionBubble';
import { findAskQuestionContextTarget } from '@cindy/maker-shared/interaction';
import type { VoiceQuestionTarget } from '@/components/new-chat/voiceQuestionSelection';
import { PluginSetupPrompt } from '@/components/new-chat/PluginSetupPrompt';
import { PlanReviewCards } from '@/components/new-chat/PlanReviewCards';
import { InteractionPromptHost } from '@/components/interaction-portal';
import { BrandLoadingMark } from '@/components/branding/BrandLoadingMark';
import { useInitialPaint } from '@/hooks/useInitialPaint';
import { RetainedSessionMessageStreams } from './RetainedSessionMessageStreams';
import { useInViewport } from '@/hooks/useInViewport';
import {
  MessageStream,
  RENDER_WINDOW_INITIAL_ITEMS,
  type InlinePlanVisibility,
} from '@/components/chat/MessageStream';
import {
  readSendFollowCancelGeneration,
  tryRequestFollowLatest,
} from '@/components/chat/autoFollowIntent';
import { useComposerOverlayMetrics } from './useComposerOverlayMetrics';
import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import {
  shareSelectionStore,
  useShareSelectionActive,
} from '@/components/chat/shareSelectionStore';
import { ErrorBanner } from '@/components/chat/ErrorBanner';
import { registerForegroundSession } from '@/lib/providerUpstreamErrorToast';
import { useSharedTaskRecovery } from '@/hooks/useSharedTaskRecovery';
import {
  ErrorTailErrorBanner,
  InterruptedTurnBanner,
} from '@/components/chat/InterruptedTurnBanner';
import { UnreadFailedScheduleBanner } from '@/components/chat/UnreadFailedScheduleBanner';
import { TaskLiveScreenNotices } from '@/features/remote-desktop/TaskLiveScreenButtons';
import { useReadFailedScheduleRuns } from '@/features/scheduler/hooks/useReadFailedScheduleRuns';
import { useAutomationScheduleSessionInfo } from './hooks/useAutomationScheduleSessionIndex';
import {
  formatScheduleReadSyncError,
  markScheduleRunsReadAndSync,
} from '../scheduler/lib/scheduleRunReadSync';
import { countWorkingBashTasks, useBackgroundBashTasks, type RunningBashTask } from '@/hooks/useBackgroundBashTasks';
import { BackgroundCommandsPopover } from './BackgroundCommandsPopover';
import { useSessionBackgroundActivity } from '@/hooks/useSessionBackgroundActivity';
import { useBackgroundCommandWorkSessionIds } from '@/lib/sessionBackgroundActivityStore';
import { useRemoteSessionBackgroundTasks } from '@/hooks/useRemoteSessionBackgroundTasks';
import { workflowAgentVisualState } from '@/features/right-sidebar/plugins/background-tasks/workflowProgressModel';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import {
  APP_EXIT_INTERRUPTED_REASON,
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '../../../shared/interruptedTurn';
import { CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON } from '../../../shared/claudeGatewayError';
import { refreshPendingAlerts, useInterruptedAskClientId } from '@/hooks/usePendingAlertAttention';
import { CredentialSwitchWaitBanner } from '@/components/chat/CredentialSwitchWaitBanner';
import { UpgradeBanner } from '@/components/chat/UpgradeBanner';
import { SessionRecapCard } from '@/components/chat/SessionRecapCard';
import { WorktreeBaseStaleBanner } from '@/components/chat/WorktreeBaseStaleBanner';
import { WorktreeCheckoutNotice } from '@/components/chat/WorktreeCheckoutNotice';
import { WorktreeDependenciesBanner } from '@/components/chat/WorktreeDependenciesBanner';
import { WorktreeRestoreBanner } from '@/components/chat/WorktreeRestoreBanner';
import { TaskMoveBanner } from './TaskMoveBanner';
import { ConnectProviderBanner } from '@/components/onboarding/ConnectProviderBanner';
import { Tip } from '@/components/ui/tooltip';
import { RunningTokenCount } from './RunningTokenCount';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useSilentEncryptedRetry } from '@/hooks/useSilentEncryptedRetry';
import { PluginEngineUsageChip } from '@/components/status/PluginEngineUsageChip';
import { TodaySpendChip } from '@/components/status/TodaySpendChip';
import { WorktreeStorageChip } from '@/components/status/WorktreeStorageChip';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { groupingWorktreeBaseRepo } from '@cindy/maker-shared/worktree-paths';
import type { SessionQuotaRoutingContext } from '@/components/status/useSessionQuotaInsights';
import { ContextCapacityRing, formatTokenCount, getModelContextWindow } from '@/components/status/ContextCapacityRing';
import { TopRightChipStack, TopRightChipStackProvider } from '@/components/chat/TopRightChipStack';
import { DiffPanelContainer } from '@/components/diff-panel/DiffPanelShell';
import { ChatDisplaySnapshotProvider } from '@/components/chat/ChatDisplaySnapshotContext';
import { useCCAgentChat, useLiveChatHeavySnapshot, useLiveSessionTelemetry } from '@/hooks/useCCAgentChat';
import { ackErrorAlertHandled } from '@/lib/errorAlertAck';
import { useAttachments } from '@/hooks/useAttachments';
import { useCCSessionActions, useCCSessionById } from '@/hooks/useCCSessions';
import { SessionContentHeaderRegistration } from './SessionContentHeader';
import { LinkedSideChatOrigin } from './LinkedSideChatOrigin';
import { resolveSessionInterruptCandidate } from './sessionInterruptBannerModel';
import { useSessionBinding } from '@/hooks/useSessionBinding';
import { useVendorAuthGate } from '@/hooks/useVendorAuthGate';
import { useProviders } from '@/hooks/useProviders';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { chatEligibleSourcesForModel, getModel } from '@cindy/model-providers';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { canAccessBillingSettings } from '@/components/settings/billingVisibility';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useSelectableDevices, deviceLinkDisplayName } from '@/hooks/useControllableDevices';
import { canShowRemotePluginStatus } from './remotePluginStatus';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  controlledTaskAgentLocationReadable,
  controlledTaskReadableShareIds,
  controlledTaskSupportsAgentLocation,
  selectControlledTaskAgentDevices,
} from '@/lib/controlledTaskAgentLocation';
import { resolveUsageAccountLocation } from '@/lib/usageAccountLocation';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { pluginGroupContinueErrorId, usePluginGroupContinueOffer } from '@/features/provider-group/PluginGroupContinueOffer';
import { offerSessionRebalance, useSessionRebalancePrefetch } from '@/features/provider-group/sessionRebalancePrompt';
import {
  canExposeWritableDirsChange,
  resolveManualCompactChannel,
  useAgentCapabilities,
} from '@/hooks/useAgentCapabilities';
import { SHADOWED_COMPANION_INPUT_MESSAGE } from '../../../shared/companionCloud';
import { RejectedCompanionSessionBanner } from '@/features/bots/CompanionShadowBanner';
import { refreshCompanionCloud } from '@/features/bots/companionCloudStore';
import { useLiveErrorSourceProvider } from '@/hooks/useLiveErrorSourceProvider';
import { resolveFastSupported, resolveProviderModelContextWindow } from '@/lib/providerModels';
import { useRemoteSessionSync } from '@/features/cc-agent/hooks/useRemoteSessionSync';
import { getRemoteResourcePeerEpoch } from '@/features/device-link/remoteResourceCollectionCooldown';
import {
  createSessionScopedRequestGuard,
  type SessionScopedRequestGuard,
} from './sessionScopedRequestGuard';
import {
  useDeviceLinkConnectionIssue,
  useRemoteSessionConnection,
} from '@/features/cc-agent/hooks/useRemoteSessionConnection';
import { useTurnElapsed } from './hooks/useTurnElapsed';
import { useSessionTurnActiveTruth } from '@/features/cc-agent/hooks/useSessionTurnActiveTruth';
import { useHistoryRecoveryNavigation } from '@/features/cc-agent/hooks/useHistoryRecoveryNavigation';
import { REMOTE_LOADING_DELAY_MS, useRemoteSessionLoading } from '@/features/cc-agent/hooks/useRemoteSessionLoading';
import { RemoteSessionBanner } from './RemoteSessionBanner';
import { AuxiliaryModelHealthBanner } from './AuxiliaryModelHealthBanner';
import { WorkingDirectoryTip } from './WorkingDirectoryTip';
import { TaskEditorButton } from './TaskEditorButton';
import { useRemoteSessionExit } from './hooks/useRemoteSessionExit';
import { useClearSessionRouteIntent, useDeletedSessionExit } from './lib/sessionRemovalNavigation';
import { RemoteSessionLoading } from './RemoteSessionLoading';
import { TaskActionBar } from './TaskActionBar';
import {
  commandsForHelpCard,
  findSelectedWindowCollision,
  loadAllCommands,
  desktopCommandSupportsAttachments,
  dispatchCommand,
  leadingSlashInvocation,
  PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
  rebaseInlineRangesAfterSlashCommandRewrite,
  reconcilePiRuntimeCommandForDispatch,
  reconcilePiRuntimeCommandForSessionDispatch,
  rewriteAgentSkillInvocationForDispatch,
  rewriteBuiltInSkillDraftForSend,
  type UnifiedCommand,
} from '@/lib/slashCommands';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useRunningIndicatorPreference } from '@/hooks/useRunningIndicatorPreference';
import * as sessionService from '@/lib/sessionService';
import { emitRefresh } from '@/lib/sessionsBus';
import type { Session } from '@/lib/ccAgent.types';
import { isSecondaryWindow, useIsSecondaryWindowWaitingForAssignment } from '@/lib/secondaryWindow';
import { useRemoteSubagentPoll } from '@/features/right-sidebar/plugins/subagents/remoteSubagentPoll';
import { toast } from '@/lib/toast';
import { RestoredQuestionsBar } from '@/components/chat/RestoredQuestionsBar';
import { settleQueuedSteerWatch, watchQueuedSteer } from './lib/queuedSteerFeedback';
import {
  buildCreateOptsForCurrentSession,
  builtinAgentSwitchIntent,
  createRecoveredRemoteOptimisticFailureHandler,
  getRemoteHistoryView,
  pluginEngineAgentSwitchIntent,
  remoteErrorMessageForBanner,
  makerChatStore,
  type AgentTaskUpdate,
  type MessageDeliveryMode,
  type QueuedMessage,
} from '@/lib/makerChatStore';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { LiveCompanionAvatar, type LiveCompanionAvatarCompanion } from '@/features/bots/animated-avatar/LiveCompanionAvatar';
import { useBotProfiles } from '@/features/bots/botStore';
import { BotSessionContentHeaderRegistration } from '@/features/bots/BotSessionContentHeader';
import { BotOpeningPending } from '@/features/bots/BotOpeningPending';
import {
  botComposerPlaceholderKey,
  isBotOpeningPending,
  resolveBotChatIdentity,
  type BotChatBinding,
  isCompanionMainChat,
} from '@/features/bots/botChatPresentation';
import { isCurrentSubagentRunsChange } from '@/features/right-sidebar/plugins/subagents/subagentChangeFence';
import { startSubagentTabDiscovery } from './subagentTabDiscovery';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { BotChatQuoteProvider, type BotChatQuoteValue } from '@/features/bots/botChatQuoteContext';
import { BotChatQuoteComposerPreview } from '@/features/bots/BotChatQuoteViews';
import { clearSentBotReplyQuote, getPendingBotReplyQuote, setPendingBotReplyQuote, usePendingBotReplyQuote } from '@/features/bots/botDmQuote';
import { useBotReplyTargetPreference } from '@/features/bots/useBotReplyTargetPreference';
import {
  mergeCloudPrependMessages,
  resolveCompanionCloudScrollbackBotId,
  useCompanionCloudScrollback,
} from '@/features/bots/useCompanionCloudScrollback';
import { getMakerMemoryEnabled } from '@/lib/memorySettingsStore';
import {
  formatWorktreeCreationProgress,
  useWorktreeCreation,
  worktreeCreationStore,
} from '@/lib/worktreeCreationStore';
import { resolveCreationStatusFooterMode } from './lib/creationStatusFooter';
import {
  composerWorkingDirPath,
  formatWorktreeChipText,
  useTaskInfoWorktree,
} from '@/features/cc-agent/sidebar/sessionWorktreeInfo';
import {
  getSessionRouteOwnerId,
  isOrcaLeadSession,
  isOrcaWorkerSession,
  isOrcaWorkerHistory,
  isArchivedOrcaWorkerSession,
  orcaWorkerSessionRoute,
  resolveSessionRoute,
} from '@/lib/orcaSessionIdentity';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { SessionQuickSendProvider, type SessionQuickSend } from '@/components/chat/SessionQuickSendContext';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import type { AttachedFile, ComposerBotMention, MentionedResource } from '@/lib/fileTypes';
import { serializeAttachedFiles } from '@/lib/messageAttachmentPayload';
import { startReviewOnDevice } from '@/lib/startReviewOnDevice';
import {
  isQueueComposerEditCurrent,
  queueMessageToComposerEditDraft,
  rebaseQueueComposerEditContentAfterSlashCommandRewrite,
  type QueueComposerEditState,
} from '@/lib/queueComposerEdit';
import {
  beginQueueComposerEditSession,
  completeQueueComposerEditSession,
  discardQueueComposerEditSession,
  getQueueComposerEdit,
  getQueueComposerEditSaving,
  isQueueComposerEditSaving,
  setQueueComposerEditSaving,
  subscribeQueueComposerEdit,
} from '@/lib/queueComposerEditStore';
import type { SerializedComposerContent } from '@/components/new-chat/composerContentSerialization';
import { parseUserContent, type PastedTextRange, type SlashCommandRange } from '@/lib/imageRef';
import { createLogger } from '@/lib/logger';
import { subscribeWorkLouderCodexAction } from '@/lib/workLouderCodexActions';
import {
  copyCurrentTaskMarkdown,
  forkCurrentTaskFromKeyboard,
} from '@/lib/workLouderCodexTaskActions';
import { useSessionHardwareTaskActions } from './lib/sessionHardwareTaskActions';
import { useGhostCardTaskArchive } from './hooks/useGhostCardTaskArchive';
import { isRemoteSessionWriteBlocked } from './lib/remoteSessionWriteGuard';
import { getModelById, getDefaultModelForVendor } from '@/lib/modelDefinitions';
import { resolveContextWindowCatalogRoute, resolveDisplayContextWindow } from '@/lib/contextWindow';
import { resolveSessionContextWindow } from '../../../shared/sessionContextWindow';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime';
import {
  formatRecentOutputTokenRate,
  formatRunningTokenCount,
  resolveRunningUsageMeta,
} from './lib/runningTokenUsage';
import { RunningTokenRatePopover, useRunningTokenRateHistory } from './RunningTokenRatePopover';
import type { TokenSpeedSnapshot } from './lib/runningTokenRateHistory';
import { matchNavigationCommandName, matchWindowSlashCommandName, tryHandleNavigationCommand } from '@/lib/navigationCommands';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { extractIpcError } from '@/utils/ipcError';
import { listActiveRunsForSession } from '@/features/learn/useLearnRun';
import { subscribeLearnEvents } from '@/features/learn/learnTransport';
import { getUserPrompt } from '@/lib/userPromptStore';
import { makerApiForSticky } from '@/lib/makerTransport';
import {
  consumePending,
  consumePendingGoal,
  deliverRecoverableHandoff,
  takeRecoverableHandoffPayload,
  type RecoverableHandoffKind,
} from '@/state/pendingFirstMessage';
import {
  clearDraftAndNotify as clearComposerDraftAndNotify,
  flushDraft as flushComposerDraft,
  getDraft as getComposerDraft,
  saveDraft as saveComposerDraft,
  getDraftPresence as getComposerDraftPresence,
  plainTextToTiptapDoc,
  restoreRemoteOptimisticDraft,
  watchRemoteComposerDraft,
  type BuiltInSkillDraftIntent,
  clearComposerVoiceDictation,
  hasComposerVoiceDictation,
} from '@/lib/composerDraftStore';
import { hasPendingRemoteCreation } from '@/lib/desktopRemoteOutbox';
import { useLastLocalWorkingDir } from '@/state/lastWorkingDir';
import { consumeComposerMentionDrop, isComposerAttachmentDrag } from '@/lib/composerDrop';
import { hasSplitGroupSessionType } from './splitGroupDnd';
import { splitGroupStore } from './splitGroupStore';
import {
  attachGhostMediaToSession,
  getGhostMediaHandoverFromDataTransfer,
} from '@/cindy-brain/ghostMediaHandover';
import { isGlobalDropIntercepted } from '@/lib/globalDropIntercept';
import {
  classifyUnclassifiedDroppedItems,
  getDroppedFileItems,
  type DroppedFileItems,
} from '@/lib/fileDrop';
import { getCollaborationStartErrorMessage, hasWorkerProjectFields } from './collaborationErrors';
import { useCollabProjectPolicy } from './hooks/useCollabProjectPolicy';
import { resolveCollabEntryPolicy, resolveRemoteFirstTeamDevice } from './collabEntryPolicy';
import { consumePendingRemoteCollab } from './remoteCollabHandoff';
import { startNewTaskTeam } from './startNewTaskTeam';
import { canShowOrcaLeadComposerTeam, OrcaLeadComposerTeam } from './OrcaLeadComposerTeam';
import { OrcaTeamEnableDialog, useOrcaTeamEnableRun, type OrcaTeamFirstRequest } from './OrcaTeamEnableDialog';
import { OrcaTeamCardActionsContext } from './OrcaTeamEnableChatCard';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { createOrcaEnableRequest } from './orcaMemberCreation';
import { submitSingleOrcaEnable } from './singleOrcaEnable';
import {
  dispatchDeferredUiAssignment,
  getRecoverableAppendedUiAssignments,
  getRecoverableDeferredUiAssignment,
  getDeferredUiAssignmentRevision,
  subscribeDeferredUiAssignments,
  type DeferredUiAssignment,
} from './deferredUiAssignment';
import { shouldFallbackVendorModel } from './lib/vendorModelFallback';
import { hasTurnResponse, localizeAgentStatus, remoteResponsePendingStatus, statusAgentLocation } from './lib/localizeAgentStatus';
import {
  hasUnpausedQueuedInput,
  resolveComposerBackgroundWork,
  resolveComposerRuntimeStatus,
} from './lib/queuedInputStatus';
import { getStartingInputClientId, hasStartingTerminal, useStartingSessionIds } from '@/lib/sessionStartingStore';
import { resolveRunningIndicatorPhase } from './lib/runningIndicatorPhase';
import { RunningIndicator } from './RunningIndicator';
import { RunningText, runningTextClass, useIndicatorAccent } from './RunningStatusText';
import { findActiveReconnect } from '@/lib/autoResumePresentation';
import { createSessionRefreshSequence } from './lib/sessionRefreshSequence';
import { hasInlineOverloadRetry } from './lib/inlineRetryError';
import { createSessionSnapshotPatchBuffer } from './lib/sessionSnapshotPatchBuffer';
import { readPanelCollapsedRecord } from '@/layout/collapsePrefs';
import {
  normalizeOrcaDisplayAgentKind,
  orcaAgentLabel,
  orcaVendorForAgentKind,
} from './lib/orcaAgentDisplay';
import {
  shouldRevealOrcaWorkersAfterPaint,
  shouldRevealOrcaWorkersBeforeFirstPaint,
} from './lib/orcaPassiveReveal';
import { revealOrcaWorkersWithRetry, withOrcaTabLifecycle } from './lib/orcaWorkersRevealRetry';
import { nextCollabEnabledEdge, type CollabEnabledBaseline } from './lib/collabEnabledEdge';
import {
  closeOrcaWorkersTabAfterTeamEnd,
  ensureOrcaWorkersTab,
  revealOrcaWorkersTab,
} from '@/features/right-sidebar/plugins/orca-workers/actions';
import {
  useRemoteProjectSessionById,
  useRemoteSessionDeviceId,
  useStickyRemoteSessionDeviceId,
  remoteProjectsStore,
} from '@/features/device-link/remoteProjectsStore';
import {
  isRemoteSessionActivityActive,
  useRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  makeMirrorAccessors,
  replaceScope,
  clearScope,
  type RemoteModelMemorySnapshot,
} from '@/state/deviceLinkModelMirror';
import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import {
  ackInterruptedTurnFor,
  goalApiFor,
  makerApiFor,
  makerApiForDevice,
  orcaWorkflowsFor,
  prewarmSessionOnDevice,
} from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useTaskBotMentions } from './hooks/useTaskBotMentions';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import {
  SessionNavigationModeProvider,
  useSessionNavigationIntent,
  useSessionNavigationMode,
  type SessionNavigationIntentReporter,
  type SessionNavigationMode,
} from './embeddedSessionNavigation';
import {
  parseConversationSearchJump,
  type ConversationSearchJump,
} from '../../../shared/conversationSearchJump';

const log = createLogger('CCAgentSessionView');
const SUBAGENT_TAB_REGISTER_ONLY = {
  focusTab: false,
  revealSidebar: false,
  userInitiated: false,
} as const;
const perfLog = createLogger('perf/session-switch');
const onStreamProfile = (
  _id: string,
  phase: 'mount' | 'update' | 'nested-update',
  actualDuration: number,
): void => {
  if (actualDuration >= 50) {
    perfLog.debug(`stream:profile phase=${phase} actual=${Math.round(actualDuration)}ms`);
  }
};

interface HandoffFromState {
  kind: 'handoff';
  dispatcherSessionId: string;
  dispatcherTitle?: string | null;
}

interface OrcaWorkersRevealState {
  leadSessionId: string | null;
  focusWorkerSessionId: string | null;
}

function parseHandoffState(state: unknown): HandoffFromState | null {
  if (!state || typeof state !== 'object') return null;
  const from = (state as { from?: unknown }).from;
  if (!from || typeof from !== 'object') return null;
  const candidate = from as {
    kind?: unknown;
    dispatcherSessionId?: unknown;
    dispatcherTitle?: unknown;
  };
  if (candidate.kind !== 'handoff') return null;
  if (typeof candidate.dispatcherSessionId !== 'string' || !candidate.dispatcherSessionId) {
    return null;
  }
  return {
    kind: 'handoff',
    dispatcherSessionId: candidate.dispatcherSessionId,
    dispatcherTitle:
      typeof candidate.dispatcherTitle === 'string' ? candidate.dispatcherTitle : null,
  };
}

function parseSearchJumpState(state: unknown): ConversationSearchJump | null {
  if (!state || typeof state !== 'object') return null;
  return parseConversationSearchJump((state as { searchJump?: unknown }).searchJump);
}

function parseOrcaWorkersRevealState(state: unknown): OrcaWorkersRevealState | null {
  if (!state || typeof state !== 'object') return null;
  const candidate = (state as { orcaWorkersReveal?: unknown }).orcaWorkersReveal;
  if (!candidate || typeof candidate !== 'object') return null;
  const focusWorkerSessionId = (candidate as { focusWorkerSessionId?: unknown })
    .focusWorkerSessionId;
  const leadSessionId = (candidate as { leadSessionId?: unknown }).leadSessionId;
  return {
    leadSessionId: typeof leadSessionId === 'string' && leadSessionId ? leadSessionId : null,
    focusWorkerSessionId:
      typeof focusWorkerSessionId === 'string' && focusWorkerSessionId
        ? focusWorkerSessionId
        : null,
  };
}

interface PluginEngineSwitchOptions {
  alreadyLocked?: boolean;
  fastMode?: boolean | 'ultrafast';
  onFailure?: (reason: string) => void;
  onSwitchStaged?: (revision: number) => void;
  onSelectionApplied?: () => void;
}

interface CCAgentSessionViewProps {
  messageStreamHeader?: ReactNode;
  sessionIdProp?: string;
  sessionSnapshotProp?: Session | null;
  routeOwner?: boolean;
  compact?: boolean;
  orcaMode?: boolean;
  compactToolbar?: boolean;
  embeddedDetail?: boolean;
  hideRuntimeControls?: boolean;
  showRsbToggle?: boolean;
  viewVisible?: boolean;
  chatRealtime?: boolean;
  searchJumpProp?: ConversationSearchJump | null;
  onSearchJumpConsumed?: () => void;
  navigationMode?: SessionNavigationMode;
  onSessionNavigate?: SessionNavigationIntentReporter;
  sidebarTargetSessionId?: string;
  disableAutofocus?: boolean;
  focusComposerOnOpen?: boolean;
  shortcutFocusKey?: string;
  readOnly?: boolean;
  botMentions?: readonly ComposerBotMention[];
  botIdentity?: BotChatBinding;
  botInvitationStage?: string;
  botUnreadBoundaryAt?: number | null;
  onBotReadThrough?: (at: number, savedAt: number, finishedAt: number, confirmShown?: () => boolean) => void;
  draftKeyProp?: string;
  awaitingSessionCreation?: boolean;
  creationFailed?: boolean;
  onPendingSendStateChange?: (queued: boolean) => boolean;
  onPendingDraftSettled?: () => void;
}

function findLatestWorkflowTask(
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>,
): AgentTaskUpdate | undefined {
  let latest: AgentTaskUpdate | undefined;
  let latestTs = Number.NEGATIVE_INFINITY;
  const seen = new Set<AgentTaskUpdate>();
  for (const update of taskUpdates.values()) {
    if (update.taskType !== 'local_workflow' || seen.has(update)) continue;
    seen.add(update);
    const raw = update.updatedAt ?? update.createdAt;
    const parsed = raw ? Date.parse(raw) : Number.NaN;
    const ts = Number.isFinite(parsed) ? parsed : 0;
    if (ts >= latestTs) {
      latest = update;
      latestTs = ts;
    }
  }
  return latest;
}

function summarizeRunningWorkflow(taskUpdates: ReadonlyMap<string, AgentTaskUpdate>): {
  done: number;
  total: number;
} | null {
  let workflow: AgentTaskUpdate | undefined;
  let latestTs = Number.NEGATIVE_INFINITY;
  const seen = new Set<AgentTaskUpdate>();
  for (const update of taskUpdates.values()) {
    if (update.taskType !== 'local_workflow' || update.status !== 'running' || seen.has(update))
      continue;
    seen.add(update);
    const timestamp = Date.parse(update.updatedAt ?? update.createdAt ?? '');
    if ((Number.isFinite(timestamp) ? timestamp : 0) >= latestTs) {
      workflow = update;
      latestTs = Number.isFinite(timestamp) ? timestamp : 0;
    }
  }
  if (!workflow) return null;
  const agents = (workflow.workflowProgress ?? []).filter(
    (entry) => entry.type === 'workflow_agent',
  );
  if (agents.length === 0) return { done: 0, total: 0 };
  return {
    done: agents.filter((entry) => {
      const visual = workflowAgentVisualState(entry.state);
      return visual === 'done' || visual === 'failed';
    }).length,
    total: agents.length,
  };
}

const EMPTY_UNREAD_FAILED_RUN_IDS: string[] = [];

export async function applyDirectoryGrantUpdate(input: {
  next: string[];
  previous: string[];
  activate: (dirs: string[]) => Promise<unknown>;
  refresh: () => Promise<void>;
}): Promise<string[]> {
  const accepted = await input.activate(input.next);
  if (!Array.isArray(accepted) || !accepted.every((dir) => typeof dir === 'string')) {
    await input.refresh();
    return input.previous;
  }
  const applied = accepted;
  await input.refresh();
  return applied;
}

type WritableDirRemovalLane = {
  accepted: string[];
  observed: string[];
  pending: number;
  tail: Promise<void>;
};

function sameDirectories(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((dir, index) => dir === right[index]);
}

export function createWritableDirRemovalQueue() {
  const lanes = new Map<string, WritableDirRemovalLane>();

  const getLane = (sessionId: string, observed: string[]): WritableDirRemovalLane => {
    let lane = lanes.get(sessionId);
    if (!lane) {
      lane = {
        accepted: [...observed],
        observed: [...observed],
        pending: 0,
        tail: Promise.resolve(),
      };
      lanes.set(sessionId, lane);
    } else if (lane.pending === 0 && !sameDirectories(lane.observed, observed)) {
      lane.accepted = [...observed];
      lane.observed = [...observed];
    }
    return lane;
  };

  const update = (
    sessionId: string,
    observed: string[],
    apply: (previous: string[]) => Promise<string[]>,
  ) => {
    const lane = getLane(sessionId, observed);
    lane.pending += 1;
    const operation = lane.tail.then(async () => {
      const accepted = await apply([...lane.accepted]);
      lane.accepted = [...accepted];
      return accepted;
    });
    lane.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation.finally(() => {
      lane.pending -= 1;
    });
  };

  return {
    update,
    remove(input: {
      sessionId: string;
      path: string;
      observed: string[];
      apply: (next: string[], previous: string[]) => Promise<string[]>;
    }): Promise<string[]> {
      return update(input.sessionId, input.observed, (previous) => {
        const next = previous.filter((dir) => dir !== input.path);
        return sameDirectories(previous, next) ? Promise.resolve(previous) : input.apply(next, previous);
      });
    },
  };
}

const EMPTY_STRING_ARRAY: string[] = [];

type SessionMessageStreamProps = React.ComponentProps<typeof MessageStream> & {
  switchView?: 'task' | 'collaboration';
  liveSessionId?: string;
  liveChatRealtime?: boolean;
  sideChatCreatedAt?: string;
  firstMessagePreview?: ChatMessage;
  deferredCreationOptimisticMessage?: ChatMessage;
  pendingQueueLength?: number;
  prependMessages?: readonly ChatMessage[];
};

function computeSideChatVisibleMessages(
  rawMessages: ChatMessage[],
  sideChatCreatedAt: string | undefined,
  firstMessagePreview: ChatMessage | undefined,
  deferredCreationOptimisticMessage: ChatMessage | undefined,
  pendingQueueLength: number,
): ChatMessage[] {
  const sideChatBoundaryMs = sideChatCreatedAt ? new Date(sideChatCreatedAt).getTime() : undefined;
  const visible = sideChatBoundaryMs !== undefined
    ? rawMessages.filter(message => new Date(message.createdAt ?? sideChatCreatedAt!).getTime() >= sideChatBoundaryMs)
    : rawMessages;
  if (deferredCreationOptimisticMessage && !visible.some(m => m.role === 'user') && pendingQueueLength === 0) {
    const optimisticMs = new Date(deferredCreationOptimisticMessage.createdAt ?? 0).getTime();
    const clamped = sideChatBoundaryMs !== undefined && optimisticMs < sideChatBoundaryMs
      ? { ...deferredCreationOptimisticMessage, createdAt: sideChatCreatedAt }
      : deferredCreationOptimisticMessage;
    return [clamped, ...visible];
  }
  if (
    !sideChatCreatedAt &&
    firstMessagePreview &&
    !visible.some(m => m.clientId === firstMessagePreview.clientId) &&
    ((!visible.some(m => m.role === 'user') && pendingQueueLength === 0) ||
      visible.every(m => m.isPendingPersist))
  ) {
    return [
      firstMessagePreview.isPendingPersist ? firstMessagePreview : { ...firstMessagePreview, isPendingPersist: true },
      ...visible,
    ];
  }
  return visible;
}

export function SessionMessageStream({
  switchView,
  liveSessionId,
  liveChatRealtime = true,
  sideChatCreatedAt,
  firstMessagePreview,
  deferredCreationOptimisticMessage,
  pendingQueueLength = 0,
  prependMessages,
  messages: fallbackMessages,
  taskUpdates: fallbackTaskUpdates,
  ...restProps
}: SessionMessageStreamProps) {
  const liveHeavy = useLiveChatHeavySnapshot(liveSessionId, liveChatRealtime);
  const rawMessages = liveSessionId ? liveHeavy.messages : fallbackMessages;
  const liveTaskUpdates = liveSessionId ? (liveHeavy.taskUpdates ?? fallbackTaskUpdates) : fallbackTaskUpdates;
  const liveTimelineMessages = useMemo(() => {
    const base = !liveSessionId
      ? fallbackMessages
      : visibleVoiceCallMessages(
        computeSideChatVisibleMessages(
          rawMessages,
          sideChatCreatedAt,
          firstMessagePreview,
          deferredCreationOptimisticMessage,
          pendingQueueLength,
        ),
        restProps.activeVoiceCallId ?? null,
      );
    return prependMessages?.length
      ? mergeCloudPrependMessages(prependMessages, base, restProps.historyClearedAtMs ?? null)
      : base;
  }, [
    liveSessionId,
    fallbackMessages,
    rawMessages,
    sideChatCreatedAt,
    firstMessagePreview,
    deferredCreationOptimisticMessage,
    pendingQueueLength,
    restProps.activeVoiceCallId,
    prependMessages,
    restProps.historyClearedAtMs,
  ]);
  const longHistory = !!restProps.hasMoreMessages || liveTimelineMessages.length >= RENDER_WINDOW_INITIAL_ITEMS;
  const prioritizeViewport = restProps.historyLoaded &&
    (switchView === 'collaboration' || (switchView === 'task' && longHistory));
  const ready = useInitialPaint(() =>
    !restProps.historyLoaded
      ? !!restProps.hasMoreMessages
      : prioritizeViewport || liveTimelineMessages.length >= RENDER_WINDOW_INITIAL_ITEMS * 3,
  );
  if (ready) {
    return (
      <MessageStream
        {...restProps}
        wallpaperViewport
        prioritizeViewport={prioritizeViewport}
        messages={liveTimelineMessages}
        includeCloudScrollback={!!prependMessages?.length || restProps.simplifiedBotConversation}
        taskUpdates={liveTaskUpdates}
      />
    );
  }
  return <div className="flex h-full items-center justify-center"><BrandLoadingMark /></div>;
}

function LocalHistoryLoading({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const subscribe = useCallback((notify: () => void) => makerChatStore.subscribe(sessionId, notify), [sessionId]);
  const loading = useSyncExternalStore(subscribe, () => makerChatStore.isInitialHistoryLoading(sessionId));
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(false);
    if (!loading) return;
    const timer = setTimeout(() => setVisible(true), REMOTE_LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loading]);
  if (!visible || !loading) return null;
  return <div role="status" className="pointer-events-none absolute inset-0 z-raised flex items-center justify-center gap-2 text-13 text-[var(--text-secondary)]">
    <Spinner size={14} />{t('ccAgent.common.loading')}
  </div>;
}

const carriedCompanionCollabSourceByLead = new Map<
  string,
  { sessionId: string; companionName: string; messageCount: number }
>();

function rememberCarriedCompanionCollabSource(
  leadSessionId: string,
  source: { sessionId: string; companionName: string; messageCount: number },
): void {
  carriedCompanionCollabSourceByLead.set(leadSessionId, source);
  if (carriedCompanionCollabSourceByLead.size > 50) {
    const oldest = carriedCompanionCollabSourceByLead.keys().next().value;
    if (oldest) carriedCompanionCollabSourceByLead.delete(oldest);
  }
}

export function CCAgentSessionView(props: CCAgentSessionViewProps) {
  const { sessionId } = useParams<{ sessionId: string }>();
  const inheritedNavigationMode = useSessionNavigationMode();
  const effectiveNavigationMode = props.navigationMode ?? inheritedNavigationMode;
  const provisionalDraftId = useSyncExternalStore(subscribeProvisionalDraftTaskId, getProvisionalDraftTaskId);
  const hasLocalCreationPreview = useSyncExternalStore(
    sessionsStore.subscribe,
    () => Boolean(sessionsStore.getCreationPreview(sessionId)),
  );
  const location = useLocation();
  const jump = props.searchJumpProp !== undefined ? props.searchJumpProp : parseSearchJumpState(location.state);
  if (!props.sessionIdProp && sessionId && sessionId === provisionalDraftId && !hasLocalCreationPreview) {
    return <Navigate to={NEW_TASK_ROUTE} state={makeEntryNewMakerRouteState()} replace />;
  }
  return (
    <SessionRouteOriginGate sessionId={props.sessionIdProp ?? sessionId}
      ownsWindowRoute={effectiveNavigationMode === 'route-owner'}>
      <CindyMakeSessionGate
        sessionId={props.sessionIdProp ?? sessionId}
        sessionSnapshot={props.sessionSnapshotProp}
        viewVisible={props.viewVisible !== false}
        renderPage={jump ? undefined : (session) => <PluginSessionContent
          key={JSON.stringify([session.deviceLinkDeviceId, session.id])}
          session={session} ownsRoute={props.routeOwner ?? !props.sessionIdProp}
          visible={props.viewVisible !== false} />}
      >
        <CCAgentSessionContent {...props} />
      </CindyMakeSessionGate>
    </SessionRouteOriginGate>
  );
}

function useSubagentRunsPresent(
  sessionId: string | undefined,
  remoteDeviceId: string | undefined,
  awaitingCreation: boolean,
  ownsWindowRoute: boolean,
  visible: boolean,
) {
  const waiting = useIsSecondaryWindowWaitingForAssignment();
  const viewVisible = visible && !waiting;
  const poll = useRemoteSubagentPoll(waiting ? undefined : remoteDeviceId, sessionId);
  const [sessionOwningSubagentRuns, setSessionOwningSubagentRuns] = useState<string | null>(null);
  const subagentRunsPresent = Boolean(sessionId) && sessionOwningSubagentRuns === sessionId;

  useEffect(() => {
    if (awaitingCreation || !ownsWindowRoute || !viewVisible || !sessionId) return;
    const requestOwner = getDataOwnerGeneration();
    return startSubagentTabDiscovery({
      sessionId,
      deviceId: remoteDeviceId ?? null,
      listLocal: () => window.electronAPI.localDb.subagentRuns.list({ sessionId }),
      remotePoll: poll.current,
      listRemote: async (deviceId, scheduling) =>
        (await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:subagent-runs:list', [
          { sessionId },
        ], scheduling)) as SubagentRunsListResponse,
      subscribeLocalChanges: (onChanged) =>
        window.electronAPI.localDb.subagentRuns.onChanged((payload, ownerStamp) => {
          if (!isCurrentSubagentRunsChange(payload, ownerStamp, sessionId)) return;
          onChanged();
        }),
      subscribeRemoteChanges: (onChanged) =>
        window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
          if (push.deviceId !== remoteDeviceId || push.channel !== 'local-db:subagent-runs:changed') return;
          if ((push.payload as { sessionId?: unknown } | null)?.sessionId !== sessionId) return;
          if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
          onChanged();
        }),
      registerTab: () => openSubagentsTab(sessionId, SUBAGENT_TAB_REGISTER_ONLY),
      isRequestOwnerCurrent: () => isDataOwnerGenerationCurrent(requestOwner),
      deferInitialDiscovery: true,
      onPresenceChange: (present) => setSessionOwningSubagentRuns(present ? sessionId : null),
    });
  }, [awaitingCreation, ownsWindowRoute, remoteDeviceId, sessionId, viewVisible]);
  return subagentRunsPresent;
}

function CCAgentSessionContent({
  messageStreamHeader,
  sessionIdProp,
  sessionSnapshotProp,
  routeOwner,
  compact,
  orcaMode,
  compactToolbar = false,
  embeddedDetail = false,
  hideRuntimeControls = false,
  showRsbToggle = false,
  viewVisible = true,
  chatRealtime = true,
  searchJumpProp,
  onSearchJumpConsumed,
  navigationMode: navigationModeProp,
  onSessionNavigate: onSessionNavigateProp,
  sidebarTargetSessionId,
  disableAutofocus = false,
  focusComposerOnOpen = false,
  shortcutFocusKey,
  readOnly: readOnlyProp = false,
  botMentions,
  botIdentity,
  botInvitationStage,
  botUnreadBoundaryAt,
  onBotReadThrough,
  draftKeyProp,
  awaitingSessionCreation = false,
  creationFailed = false,
  onPendingSendStateChange,
  onPendingDraftSettled,
}: CCAgentSessionViewProps = {}) {
  const inheritedNavigationMode = useSessionNavigationMode();
  const inheritedSessionNavigate = useSessionNavigationIntent();
  const navigationMode = navigationModeProp ?? inheritedNavigationMode;
  const onSessionNavigate = onSessionNavigateProp ?? inheritedSessionNavigate ?? undefined;
  const { t, i18n } = useTranslation();
  const uiLocale = i18n.resolvedLanguage ?? i18n.language;
  const hasWorkdirMenu = usePluginUiHas('workdir.menu');
  const composerSnapshotSubscribers = usePluginComposerSnapshotSubscribers();
  const hasComposerHeader = usePluginUiHas('composer.header');
  const [composerHeaderTarget, setComposerHeaderTarget] = useState<HTMLDivElement | null>(null);
  const { sessionId: paramSessionId } = useParams<{ sessionId: string }>();
  const sessionId = sessionIdProp ?? paramSessionId;
  const botChatIdentity = resolveBotChatIdentity(botIdentity, sessionId);
  const localCreationPreview = useSyncExternalStore(sessionsStore.subscribe, () => sessionsStore.getCreationPreview(sessionId));
  const remoteCreationPreview = useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    remoteProjectsStore.getCreationPreview(sessionId));
  const creationPreview = localCreationPreview ?? remoteCreationPreview;
  const localTaskStartingPreview =
    !!localCreationPreview &&
    !localCreationPreview.editAfterFailure &&
    localCreationPreview.kind !== 'worktree';
  const [showDelayedLocalCreationStatus, setShowDelayedLocalCreationStatus] = useState(false);
  useEffect(() => {
    if (!localTaskStartingPreview) {
      setShowDelayedLocalCreationStatus(false);
      return;
    }
    const timer = setTimeout(() => setShowDelayedLocalCreationStatus(true), 280);
    return () => clearTimeout(timer);
  }, [localTaskStartingPreview, sessionId]);
  const showCreationStatusFooter =
    !!creationPreview &&
    !creationPreview.editAfterFailure &&
    (!localTaskStartingPreview || showDelayedLocalCreationStatus);
  const awaitingCreation = (!!creationPreview && !creationPreview.handedOff)
    || awaitingSessionCreation
    || creationFailed;
  const confirmedSessionId = awaitingCreation ? undefined : sessionId;
  const navigate = useNavigate();
  const paneFocused = useSplitPaneFocus();
  const inCompanionSplitPane = useInCompanionSplitPane();
  const ownsWindowRoute = paneFocused && navigationMode === 'route-owner';
  const canNavigateSession = ownsWindowRoute || navigationMode === 'split-pane';
  const sessionNavigationVersionRef = useRef(0);
  useEffect(
    () => () => {
      sessionNavigationVersionRef.current += 1;
    },
    [navigationMode, sessionId],
  );
  const location = useLocation();
  useEffect(() => {
    if (!window.electronAPI?.ghosts?.onSetupNavigate) return;
    return window.electronAPI.ghosts.onSetupNavigate((payload) => {
      if (!viewVisible || !sessionId || payload.sessionId !== sessionId) return;
      if (payload.target === 'plugin_settings') {
        navigate(`/plugins?ghost=${encodeURIComponent(payload.ghostId)}`);
        return;
      }
      navigate('/settings?tab=providers');
    });
  }, [navigate, sessionId, viewVisible]);

  const outletContext = useOutletContext<{
    rightSidebarCollapsed?: boolean;
    onToggleRightSidebar?: () => void;
    rightSidebarSide?: 'left' | 'right';
    setRightSidebarAvailable?: (available: boolean) => void;
    setRightSidebarSessionId?: (
      sessionId: string | null,
      opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean; subagentsAvailable?: boolean; partnerScope?: boolean },
    ) => void;
    setRightSidebarWorkdir?: (
      workdir: string,
      remoteHostId?: string | null,
      deviceLinkDeviceId?: string | null,
    ) => void;
  } | null>();
  const rightSidebarSide = outletContext?.rightSidebarSide ?? 'right';
  const setRightSidebarAvailable = outletContext?.setRightSidebarAvailable;
  const setRightSidebarSessionId = outletContext?.setRightSidebarSessionId;
  const setRightSidebarWorkdir = outletContext?.setRightSidebarWorkdir;
  const { enabled: silentEncryptedRetryEnabled } = useSilentEncryptedRetry();
  const navState = location.state as { from?: string; sourceSessionId?: unknown } | null;
  const cameFromAutomations = navState?.from === 'automations';
  const reviewSourceSessionId =
    navState?.from === 'review-source' && typeof navState.sourceSessionId === 'string'
      ? navState.sourceSessionId
      : null;
  const handoffFrom = useMemo(() => parseHandoffState(location.state), [location.state]);
  const locationSearchJump = useMemo(() => parseSearchJumpState(location.state), [location.state]);
  const searchJump = searchJumpProp !== undefined ? searchJumpProp : locationSearchJump;
  const orcaWorkersReveal = useMemo(() => {
    const reveal = parseOrcaWorkersRevealState(location.state);
    return reveal?.leadSessionId && reveal.leadSessionId !== sessionId ? null : reveal;
  }, [location.state, sessionId]);
  const clearRouteIntent = useClearSessionRouteIntent();
  const clearSearchJumpState = useCallback(() => {
    if (searchJumpProp !== undefined) {
      onSearchJumpConsumed?.();
      return;
    }
    clearRouteIntent(location.search, { searchJump: undefined });
  }, [clearRouteIntent, location.search, onSearchJumpConsumed, searchJumpProp]);
  const [handoffPillDismissed, setHandoffPillDismissed] = useState(false);
  useEffect(() => {
    setHandoffPillDismissed(false);
  }, [sessionId]);
  const isCompactRail = compact ?? location.pathname.startsWith('/cc-agent/files/');
  const isOrcaMode = orcaMode ?? location.pathname.startsWith('/cc-agent/orca/');
  const isPrimarySessionView = routeOwner ?? (!sessionIdProp && !isCompactRail && !isOrcaMode);
  const ownsRoute = paneFocused && isPrimarySessionView;
  const ownsHardwareTaskActions =
    paneFocused &&
    (ownsRoute ||
      (Boolean(sessionId) &&
        viewVisible &&
        navigationMode !== 'sidebar-embedded' &&
        navigationMode !== 'split-pane'));
  const isMac = window.electronAPI?.platform === 'darwin';
  const showTaskActionBar = !isMac && ownsRoute && !botChatIdentity && !compactToolbar && !inCompanionSplitPane;
  const {
    containerRef,
    messageWidth,
    inputWidth,
    inputPad,
    isCompact,
    getMessageWidth,
  } = useProportionalWidth(STANDARD_CHAT_MESSAGE_WIDTH, {
    compact: isCompactRail,
  });
  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!viewVisible || !sessionId || !element) return;
    return registerForegroundSession(sessionId, element);
  }, [containerRef, sessionId, viewVisible]);
  const localSessionFromList = useCCSessionById(sessionId);
  const { patchLocal: patchLocalSession } = useCCSessionActions();

  const [serverSession, setServerSession] = useState<Session | null>(null);
  const [, bumpSessionPatchVersion] = useState(0);
  const sessionRefreshSequenceRef = useRef(createSessionRefreshSequence());
  const sessionSnapshotPatchBufferRef = useRef(createSessionSnapshotPatchBuffer<Session>());
  useLayoutEffect(() => {
    sessionRefreshSequenceRef.current.setSession(sessionId ?? null);
    sessionSnapshotPatchBufferRef.current.setSession(sessionId ?? null);
  }, [sessionId]);
  const remoteSessionFromList = useRemoteProjectSessionById(sessionId);
  const getSessionDeviceId = remoteProjectsStore.getSessionDeviceId;
  const sessionFromList = sessionId
    ? (localSessionFromList ?? remoteSessionFromList ?? null)
    : null;
  const currentServerSession = serverSession?.id === sessionId ? serverSession : null;
  const currentServerSessionRef = useRef<Session | null>(null);
  useLayoutEffect(() => {
    currentServerSessionRef.current = currentServerSession;
    if (currentServerSession && sessionId) {
      sessionSnapshotPatchBufferRef.current.acknowledgeCommitted(sessionId, currentServerSession);
    }
  }, [currentServerSession, sessionId]);
  const sessionBase = currentServerSession ?? sessionFromList ?? creationPreview?.row
    ?? (sessionSnapshotProp?.id === sessionId ? sessionSnapshotProp : null);
  const session =
    sessionId && sessionBase
      ? sessionSnapshotPatchBufferRef.current.merge(sessionId, sessionBase)
      : null;
  const readOnly = readOnlyProp || !!session?.taskMove || session?.status === 'deleted' || (!!session && isOrcaWorkerHistory(session));
  const isOrcaLeadSessionView = session?.orcaRole === 'lead';

  const voiceCall = useVoiceCallSummary();
  const voiceQuestionBridge = useRef<VoiceQuestionTarget | null>(null);
  const companionSettingsOpen = new URLSearchParams(location.search).get('settings') === '1';
  const openVoiceSettings = useCallback(() => {
    if (!botChatIdentity || botChatIdentity.deviceId) {
      navigate('/settings?tab=voice-input');
      return;
    }
    const search = new URLSearchParams(location.search);
    search.set('settings', '1');
    search.set('settingsPage', 'voice');
    navigate(`${location.pathname}?${search.toString()}`);
  }, [botChatIdentity, location.pathname, location.search, navigate]);
  const botAvatarId = botChatIdentity?.id;
  const botAvatarName = botChatIdentity?.name;
  const botAvatarValue = botChatIdentity?.avatar;
  const botAvatarColor = botChatIdentity?.avatarColor;
  const botAvatarDeviceId = botChatIdentity?.deviceId;
  const botCompanionIdentity = useMemo<LiveCompanionAvatarCompanion | null>(
    () => (botAvatarId
      ? {
          id: botAvatarId,
          deviceId: botAvatarDeviceId,
          name: botAvatarName ?? '',
          avatar: botAvatarValue,
          avatarColor: botAvatarColor,
        }
      : null),
    [botAvatarId, botAvatarName, botAvatarValue, botAvatarColor, botAvatarDeviceId],
  );
  const botAssistantAvatar = useMemo(
    () => (botCompanionIdentity ? <BotAvatar bot={botCompanionIdentity} size="sm" /> : null),
    [botCompanionIdentity],
  );

  const worktreeCreation = useWorktreeCreation(sessionId);
  const creationStatusFooterMode = resolveCreationStatusFooterMode({
    showCreationStatusFooter,
    localCreationPreviewKind: localCreationPreview?.kind,
    worktreeCreation,
  });
  const officialWorktree = useWorktreeForSession(sessionId);
  const registeredWorktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  const readOnlySnapshot = Boolean(
    registeredWorktree?.pendingCommit && session &&
    workingDirEquals(session.workingDir, registeredWorktree.path, { windows: window.electronAPI?.platform === 'win32' }) &&
    !session.deviceLinkDeviceId && !session.remoteHostId && !session.agentDeviceId && !session.orcaRole &&
    session.source !== 'bot' && session.source !== 'review' &&
    ['cc', 'codex', 'pi'].includes(session.agentKind ?? ''),
  );
  const liveWorktree = useTaskInfoWorktree(
    session ?? {
      id: sessionId ?? '',
      workingDir: null,
      worktreePath: null,
      deviceLinkDeviceId: undefined,
      remoteHostId: undefined,
    },
    Boolean(session) && !awaitingCreation,
    { observeTelemetry: true },
  );
  const isRemoteWorktreeSession = Boolean(session?.deviceLinkDeviceId || session?.remoteHostId);

  useEffect(() => {
    const refreshSequence = sessionRefreshSequenceRef.current;
    setServerSession(null);
    if (!confirmedSessionId) return;
    if (getSessionDeviceId(confirmedSessionId)) return;
    const requestSequence = refreshSequence.begin(confirmedSessionId);
    if (requestSequence === null) return;
    sessionService
      .get(confirmedSessionId)
      .then((s) => {
        if (!refreshSequence.isLatest(confirmedSessionId, requestSequence)) return;
        setServerSession(sessionSnapshotPatchBufferRef.current.merge(confirmedSessionId, s));
      })
      .catch(() => {});
    return () => {
      refreshSequence.invalidate(confirmedSessionId);
    };
  }, [confirmedSessionId]);

  const wasRemoteSessionRef = useRef(false);
  const lastRemoteSessionIdRef = useRef<string | undefined>(undefined);
  const storeRemoteDeviceId = useRemoteSessionDeviceId(sessionId);
  if (lastRemoteSessionIdRef.current !== sessionId) {
    lastRemoteSessionIdRef.current = sessionId;
    wasRemoteSessionRef.current = false;
  }
  const remoteDeviceId = useStickyRemoteSessionDeviceId(sessionId);
  const botLiveAssistantAvatar = useMemo(
    () => (botCompanionIdentity ? (
      <LiveCompanionAvatar
        companion={botCompanionIdentity}
        sessionId={sessionId}
        remoteDeviceId={remoteDeviceId}
        visible={viewVisible}
        size="sm"
      />
    ) : null),
    [botCompanionIdentity, sessionId, remoteDeviceId, viewVisible],
  );
  const localTaskComposer = !!confirmedSessionId && session?.id === confirmedSessionId &&
    !remoteDeviceId && !session.remoteHostId && !session.deviceLinkDeviceId;
  const voiceTargetDeviceId = remoteDeviceId ?? botChatIdentity?.deviceId ?? undefined;
  const voiceCallMatchesSession =
    voiceCall.sessionId === sessionId &&
    (voiceCall.deviceId ?? null) === (voiceTargetDeviceId ?? null);
  const voiceModeOpen = voiceCall.open && voiceCallMatchesSession;
  const activeVoiceCallId = voiceCallMatchesSession ? voiceCall.callId : null;
  const sessionBinding = useSessionBinding(
    remoteDeviceId ? undefined : sessionId,
    hideRuntimeControls && currentServerSession?.source === 'bot' ? currentServerSession.imAttached : undefined,
  );
  const rightSidebarDeviceLinkDeviceId =
    remoteDeviceId ?? session?.deviceLinkDeviceId ?? (session ? null : undefined);
  const composerBotMentions = useTaskBotMentions(
    rightSidebarDeviceLinkDeviceId,
    session?.remoteHostId,
    botMentions,
  );
  const sideChatUnavailable = sideChatUnavailableKey(session, rightSidebarDeviceLinkDeviceId);
  const sideChatRestoreUnavailable = sideChatRestoreUnavailableKey(session, rightSidebarDeviceLinkDeviceId);
  const sideChatBlockedKey = sideChatUnavailable
    ?? (canNavigateSession ? null : 'chat.sideChat.mainTaskOnly');
  const canRestoreSideChats = canNavigateSession && !readOnly
    && (sideChatRestoreUnavailable === null || sideChatRestoreUnavailable === 'chat.sideChat.archivedTask');
  useEffect(() => {
    if (!sessionId || !canRestoreSideChats) return;
    return watchSideChatTabs(sessionId);
  }, [sessionId, canRestoreSideChats, rightSidebarDeviceLinkDeviceId, session?.deviceLinkConnectionStatus]);
  const { index: subagentRunStatuses, complete: subagentRunsLoaded } = useSubagentRunStatusSnapshot({
    sessionId: confirmedSessionId,
    deviceId: rightSidebarDeviceLinkDeviceId,
    enabled: !awaitingCreation && rightSidebarDeviceLinkDeviceId !== undefined,
  });

  const subagentRunsPresent = useSubagentRunsPresent(
    sessionId, remoteDeviceId, awaitingCreation, ownsWindowRoute, viewVisible,
  );

  useEffect(() => {
    if (!viewVisible || !remoteDeviceId || !sessionId || !remoteProjectsStore.getCreationPreview(sessionId)) return;
    const subscription = createRemoteSessionSubscription(remoteDeviceId, sessionId);
    void subscription.subscribe().catch(() => undefined);
    return subscription.release;
  }, [viewVisible, remoteDeviceId, sessionId]);
  const remoteSync = useRemoteSessionSync(
    viewVisible ? confirmedSessionId : undefined,
    viewVisible ? remoteDeviceId : undefined,
  );
  const remoteConn = useRemoteSessionConnection(remoteDeviceId);
  const remoteLinkIssue = useDeviceLinkConnectionIssue(!!remoteDeviceId, remoteDeviceId);
  const remoteSessionUnavailable = remoteConn === 'reconnecting' || remoteConn === 'host-offline' || remoteConn === 'identity-untrusted';
  const remoteWritesBlocked = awaitingCreation || remoteSessionUnavailable || isRemoteSessionWriteBlocked(session);
  const showRemoteWriteBlockedToast = useCallback(() => {
    toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
  }, [t]);
  const { togglePin, archive } = useSessionHardwareTaskActions({
    session,
    remoteWritesBlocked,
    onRemoteWriteBlocked: showRemoteWriteBlockedToast,
    patchLocal: patchLocalSession,
  });
  useGhostCardTaskArchive({ session, archive, remoteWritesBlocked, autoArchive: !isOrcaMode && !botChatIdentity });
  const remoteSessionActivity = useRemoteSessionActivity(sessionId ?? '', remoteDeviceId);
  const remoteTurnActive = isRemoteSessionActivityActive(remoteSessionActivity);

  const remoteModelMemoryScopeKey = remoteDeviceId && sessionId ? `session:${sessionId}` : null;

  useEffect(() => {
    if (!remoteDeviceId || !remoteModelMemoryScopeKey || isSharedTaskPeer(remoteDeviceId)) return;
    const deviceId = remoteDeviceId;
    const scopeKey = remoteModelMemoryScopeKey;
    const agent = dbToMakerAgentKind(session?.agentKind);
    const vendorSlot = agent === 'claude-code' ? 'claudeCode' : agent;
    let cancelled = false;

    const applySnapshot = (snapshot: RemoteModelMemorySnapshot | undefined) => {
      if (!cancelled) replaceScope(scopeKey, snapshot);
    };

    const cachedDefaults = getRemoteDraftDefaults(deviceId, agent);
    if (cachedDefaults?.providerModelMemory !== undefined) {
      applySnapshot(cachedDefaults.providerModelMemory);
    }

    if (!awaitingCreation) {
      window.electronAPI.deviceLink
        .invoke(deviceId, 'maker:get-new-maker-defaults', [agent])
        .then((value) => {
          const defaults = value as { providerModelMemory?: RemoteModelMemorySnapshot } | null;
          applySnapshot(defaults?.providerModelMemory);
        })
        .catch(() => {
        });
    }

    const off = window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
      if (push.deviceId !== deviceId || push.channel !== 'maker:new-maker-draft:changed') return;
      if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
      const payload = push.payload as Record<
        string,
        { providerModelMemory?: RemoteModelMemorySnapshot } | undefined
      > | null;
      applySnapshot(payload?.[vendorSlot]?.providerModelMemory);
    });

    return () => {
      cancelled = true;
      off();
      clearScope(scopeKey);
    };
  }, [remoteDeviceId, remoteModelMemoryScopeKey, session?.agentKind, awaitingCreation]);

  const remoteModelMemoryOverride = useMemo<ModelMemoryAccessors | undefined>(() => {
    if (!remoteDeviceId || !remoteModelMemoryScopeKey) return undefined;
    const deviceId = remoteDeviceId;
    return makeMirrorAccessors(remoteModelMemoryScopeKey, (agent, providerId, model, patch) => {
      window.electronAPI.deviceLink
        .invoke(deviceId, 'maker:apply-new-maker-draft-pref', [
          {
            agent,
            providerId,
            modelId: model,
            active: false,
            ...(patch.markModelChoice !== undefined
              ? { markModelChoice: patch.markModelChoice }
              : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
            ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
          },
        ])
        .catch(() => {
        });
    });
  }, [remoteDeviceId, remoteModelMemoryScopeKey]);

  const exitDeletedSession = useDeletedSessionExit();
  useRemoteSessionExit({
    sessionId,
    storeRemoteDeviceId,
    remoteDeviceId,
    mirroredSession: sessionFromList,
    remoteConn,
    ownsWindowRoute,
    onDeleted: exitDeletedSession,
    onToastEnded: () => {
      toast.warning(t('settings.devices.toast.remoteSessionEnded'));
    },
    onExit: () => {
      navigate('/cc-agent', { replace: true });
    },
    onIgnoredByEmbeddedView: (ignoredSessionId) => {
      log.info('remote session exit ignored by embedded sidebar view', { sessionId: ignoredSessionId });
    },
  });

  useEffect(() => {
    if (!sessionId) return;
    const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
    if (!sessionsPush) return;
    const refreshSequence = sessionRefreshSequenceRef.current;
    const unsub = sessionsPush.onPatched(({ sessionId: patchedId, patch }, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      if (patchedId !== sessionId || !refreshSequence.isCurrentSession(patchedId)) return;
      const patchBuffer = sessionSnapshotPatchBufferRef.current;
      patchBuffer.stage(patchedId, patch);
      const fullSnapshot = currentServerSessionRef.current;
      if (fullSnapshot) {
        refreshSequence.invalidate(patchedId);
        setServerSession((prev) =>
          patchBuffer.merge(patchedId, prev?.id === patchedId ? prev : fullSnapshot),
        );
      } else {
        bumpSessionPatchVersion((version) => version + 1);
        setServerSession((prev) =>
          prev?.id === patchedId ? patchBuffer.merge(patchedId, prev) : prev,
        );
      }
      makerChatStore.mirrorSessionFields(patchedId, patch);
    });
    return unsub;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    if (session?.status === 'deleted') {
      makerChatStore.purgeSession(sessionId);
      splitGroupStore.removeSession(sessionId);
      exitDeletedSession({ sessionId, ownsWindowRoute });
      if (!ownsWindowRoute) {
        log.info('deleted session navigation ignored by embedded sidebar view', { sessionId });
      }
    }
  }, [session?.status, sessionId, exitDeletedSession, ownsWindowRoute]);
  const vendorAuthGate = useVendorAuthGate();
  const { confirm: confirmSessionAction } = useConfirmDialog();
  const [workerRouteChecked, setWorkerRouteChecked] = useState<string | null>(null);

  const sideChatCreatedAt = session?.source === 'side-chat' || session?.sideChatPromoted ? session.createdAt : undefined;
  const searchBoundary = sideChatCreatedAt ? Date.parse(sideChatCreatedAt) : undefined;
  const isBotSearch = Boolean(botChatIdentity);
  const locateCloudMessageRef = useRef<((clientId: string) => Promise<boolean>) | null>(null);
  const locateCloudMessage = useCallback(
    (clientId: string) => locateCloudMessageRef.current?.(clientId) ?? Promise.resolve(false),
    [],
  );
  const {
    focusedMessageTarget,
    locateFocusMessage,
    readingLocation,
    resumeTimeline,
    loadFollowingMessages,
    exitReadingLocation,
    locateNavRailTarget,
    jumpToSearchHit,
  } =
    useSessionMessageNavigation(sessionId, session?.clearedAt, searchBoundary, isBotSearch, {
      locateCloudMessage,
    });

  useEffect(() => {
    if (!sessionId || !searchJump) return;
    if (ownsWindowRoute && !session) return;
    if (ownsWindowRoute && !isOrcaMode && !isCompactRail && session
      && isOrcaWorkerSession(session) && !isArchivedOrcaWorkerSession(session) && workerRouteChecked !== location.key) return;
    if (searchJump.sessionId !== sessionId) {
      if (!session) return;
      if (!isOrcaMode && !isOrcaLeadSessionView && ownsWindowRoute) {
        clearSearchJumpState();
      }
      return;
    }
    return jumpToSearchHit(searchJump, clearSearchJumpState);
  }, [
    clearSearchJumpState,
    isOrcaLeadSessionView,
    isOrcaMode,
    isCompactRail,
    location.key,
    ownsWindowRoute,
    jumpToSearchHit,
    searchJump,
    session,
    sessionId,
    workerRouteChecked,
  ]);

  useEffect(() => {
    if (!ownsWindowRoute || !session || !sessionId || isOrcaMode || isCompactRail) return;
    if (!isOrcaWorkerSession(session) || isArchivedOrcaWorkerSession(session)) return;
    let cancelled = false;
    void orcaWorkflowsFor(session.id)
      .getByWorkerSession(session.id)
      .then((workflow) => {
        if (cancelled) return;
        if (workflow) {
          navigate(orcaWorkerSessionRoute(workflow.leadSessionId, sessionId, location.search), {
            replace: true,
            state: location.state,
          });
        } else {
          setWorkerRouteChecked(location.key);
        }
      })
      .catch(() => { if (!cancelled) setWorkerRouteChecked(location.key); });
    return () => {
      cancelled = true;
    };
  }, [isOrcaMode, isCompactRail, location.key, location.search, location.state, navigate, ownsWindowRoute, session, sessionId]);

  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const projectInfo = useProjectInfo(session?.deviceLinkDeviceId ?? null);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);

  const queueComposerEditDeviceId = remoteDeviceId ?? null;
  const subscribeCurrentQueueComposerEdit = useCallback(
    (listener: () => void) => subscribeQueueComposerEdit(sessionId, listener),
    [sessionId],
  );
  const getCurrentQueueComposerEdit = useCallback(
    () => getQueueComposerEdit(sessionId, queueComposerEditDeviceId),
    [queueComposerEditDeviceId, sessionId],
  );
  const activeQueueComposerEdit = useSyncExternalStore(
    subscribeCurrentQueueComposerEdit,
    getCurrentQueueComposerEdit,
    getCurrentQueueComposerEdit,
  );
  const getCurrentQueueComposerEditSaving = useCallback(
    () => getQueueComposerEditSaving(sessionId, queueComposerEditDeviceId),
    [queueComposerEditDeviceId, sessionId],
  );
  const queueComposerEditSaving = useSyncExternalStore(
    subscribeCurrentQueueComposerEdit,
    getCurrentQueueComposerEditSaving,
    getCurrentQueueComposerEditSaving,
  );
  const queueComposerEditRef = useRef(activeQueueComposerEdit);
  queueComposerEditRef.current = activeQueueComposerEdit;
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  const queueComposerEditSavingRef = useRef(false);
  const composerDraftKey = activeQueueComposerEdit?.draftKey ?? draftKeyProp ?? sessionId;
  const { mode: authMode, user: authUser, dataOwnerId, dataOwnerGeneration, deviceId: selfDeviceId } = useAuth();
  useEffect(() => {
    if (!viewVisible || !remoteDeviceId || !sessionId || activeQueueComposerEdit || draftKeyProp) return;
    return watchRemoteComposerDraft(remoteDeviceId, sessionId);
  }, [remoteDeviceId, sessionId, activeQueueComposerEdit, draftKeyProp, viewVisible, dataOwnerGeneration]);
  const attachmentState = useAttachments(confirmedSessionId ?? sidebarTargetSessionId ?? sessionId, composerDraftKey);
  const isCurrentQueueComposerEdit = useCallback(
    (edit: QueueComposerEditState) =>
      isQueueComposerEditCurrent(queueComposerEditRef.current, currentSessionIdRef.current, edit),
    [],
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);
  const resetFullAreaDragState = useCallback(() => {
    dragCounterRef.current = 0;
    setIsDragOver(false);
  }, []);

  const [overlayEl, setOverlayEl] = useState<HTMLDivElement | null>(null);
  const overlayRef = useCallback((node: HTMLDivElement | null) => {
    setOverlayEl(node);
  }, []);
  const { overlayHeight, bottomCenterClearanceOffset } = useComposerOverlayMetrics(overlayEl);
  const [inlinePlanVisibilityState, setInlinePlanVisibilityState] = useState<{
    sessionId: string | undefined;
    value: InlinePlanVisibility | null;
  }>({ sessionId, value: null });
  const inlinePlanVisibility =
    inlinePlanVisibilityState.sessionId === sessionId ? inlinePlanVisibilityState.value : null;
  const handleInlinePlanVisibilityChange = useCallback(
    (value: InlinePlanVisibility | null) => {
      setInlinePlanVisibilityState((current) => {
        if (
          current.sessionId === sessionId &&
          current.value?.key === value?.key &&
          current.value?.visible === value?.visible
        ) {
          return current;
        }
        if (current.sessionId === sessionId && current.value === null && value === null) {
          return current;
        }
        return { sessionId, value };
      });
    },
    [sessionId],
  );

  const handleOpenWorkingDir = useCallback(async () => {
    const wd = composerWorkingDirPath({
      workingDir: session?.workingDir,
      liveWorktree,
      isRemote: isRemoteWorktreeSession,
    });
    if (!wd) return;
    if (isRemoteWorktreeSession) return;
    try {
      const result = await window.electronAPI.openPath(wd);
      if (shouldShowOpenPathError(result)) toast.error(result.error || t('ccAgent.common.openFolderFailed'));
    } catch (err) {
      log.error('[open workingDir]', err);
      toast.error(t('ccAgent.common.openFolderFailed'));
    }
  }, [session?.workingDir, isRemoteWorktreeSession, liveWorktree, t]);

  const handleNavigateWorktreeSession = useCallback(
    async (targetSession: Session) => {
      if (!ownsWindowRoute || targetSession.id === sessionId) return;
      const target = await resolveSessionRoute(targetSession.id, targetSession);
      navigate(target);
    },
    [navigate, ownsWindowRoute, sessionId],
  );

  const handleReturnToDispatcher = useCallback(() => {
    if (!ownsWindowRoute) {
      log.info('handoff return ignored by embedded sidebar view', { sessionId });
      return;
    }
    const dispatcherSessionId = handoffFrom?.dispatcherSessionId;
    if (!dispatcherSessionId) return;
    void resolveSessionRoute(dispatcherSessionId).then((target) => {
      navigate(target);
    });
  }, [handoffFrom?.dispatcherSessionId, navigate, ownsWindowRoute, sessionId]);

  const isLocalUserSend = useCallback(
    (clientId: string) =>
      sessionId ? makerChatStore.isLocalSentUserMessage(sessionId, clientId) : false,
    [sessionId],
  );
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const requestFollowLatest = useCallback(
    (sourceSessionId: string | null | undefined, startGeneration: number) => {
      tryRequestFollowLatest({
        sourceSessionId,
        currentSessionId: sessionIdRef.current,
        startGeneration,
      });
    },
    [],
  );

  const handleOpenForkOrigin = useCallback(() => {
    if (!canNavigateSession) {
      log.info('fork origin navigation ignored by embedded sidebar view', { sessionId });
      return;
    }
    if (!session?.parentSessionId || !session.forkedAtMessageId) return;
    const parentSessionId = session.parentSessionId;
    const forkedAtMessageId = session.forkedAtMessageId;
    const navigationRequestVersion = ++sessionNavigationVersionRef.current;
    void resolveSessionRoute(parentSessionId).then((target) => {
      if (sessionNavigationVersionRef.current !== navigationRequestVersion) return;
      onSessionNavigate?.(parentSessionId, getSessionRouteOwnerId(target) ?? parentSessionId);
      navigate(target, {
        state: {
          searchJump: {
            kind: 'conversation-search',
            sessionId: parentSessionId,
            messageId: forkedAtMessageId,
            messageIdKind: 'clientId',
            messageClientId: forkedAtMessageId,
          },
        },
      });
    });
  }, [
    canNavigateSession,
    navigate,
    onSessionNavigate,
    session?.forkedAtMessageId,
    session?.parentSessionId,
    sessionId,
  ]);

  const forkOrigin = useMemo(
    () =>
      canNavigateSession && session?.parentSessionId && session.forkedAtMessageId
        ? {
            parentSessionId: session.parentSessionId,
            forkedAtMessageId: session.forkedAtMessageId,
            forkedSessionCreatedAt: session.createdAt,
          }
        : null,
    [canNavigateSession, session?.createdAt, session?.forkedAtMessageId, session?.parentSessionId],
  );

  const allCommandsRef = useRef<UnifiedCommand[]>([]);
  const allCommandsReuseKeyRef = useRef('');
  const allCommandsSessionIdRef = useRef(session?.id);
  const isRemoteSession = !!session?.remoteHostId;
  const reviewPageRef = useRef({ connected: true });
  const [commandConnection, setCommandConnection] = useState<number>();
  useLayoutEffect(() => {
    if (allCommandsSessionIdRef.current === session?.id) return;
    allCommandsSessionIdRef.current = session?.id;
    allCommandsRef.current = [];
    allCommandsReuseKeyRef.current = '';
  }, [session?.id]);
  useLayoutEffect(() => {
    reviewPageRef.current = { connected: reviewPageRef.current.connected };
  }, [sessionId, dataOwnerGeneration]);
  useLayoutEffect(() => {
    let previous: number | undefined;
    const stop = window.electronAPI?.hostClientMode && !remoteDeviceId && window.electronAPI.hostConnection?.onStateChanged(state => {
      const connection = state.status === 'connected' ? state.connection : -1;
      if (connection === previous) return;
      previous = connection;
      reviewPageRef.current = { connected: connection !== -1 };
      setCommandConnection(connection);
    });
    return () => { reviewPageRef.current = { connected: false }; if (stop) stop(); };
  }, [remoteDeviceId]);
  useEffect(() => {
    let cancelled = false;
    const expectedSessionId = session?.id;
    const agentKind = dbToMakerAgentKind(session?.agentKind);
    const wd = session?.workingDir;
    const pluginEngineCommands = isPluginEngineKind(session?.agentKind);
    const reuseKey =
      !window.electronAPI?.hostClientMode && !!session && !awaitingCreation
        ? JSON.stringify([
            dataOwnerId ?? null,
            dataOwnerGeneration,
            remoteDeviceId ?? null,
            agentKind,
            wd ?? null,
            isRemoteSession,
            pluginEngineCommands,
          ])
        : '';
    if (!reuseKey || allCommandsReuseKeyRef.current !== reuseKey) {
      allCommandsRef.current = [];
      allCommandsReuseKeyRef.current = reuseKey;
    }
    if (awaitingCreation || (!remoteDeviceId && commandConnection === -1)) return;
    loadAllCommands(
      agentKind,
      wd,
      {
        contextReady: !!session,
        skipAgentSkills: isRemoteSession,
        ...(pluginEngineCommands ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
        sessionId: session?.id,
        allowManagedPiPackagePreview: !isRemoteSession,
      },
      remoteDeviceId,
    )
      .then((cmds) => {
        if (!cancelled && allCommandsSessionIdRef.current === expectedSessionId) {
          allCommandsRef.current = cmds;
          allCommandsReuseKeyRef.current = reuseKey;
        }
      })
      .catch(() => {
        if (!cancelled && allCommandsSessionIdRef.current === expectedSessionId) {
          allCommandsRef.current = [];
          allCommandsReuseKeyRef.current = '';
        }
      });
    return () => {
      cancelled = true;
    };
  }, [awaitingCreation, session?.id, session?.agentKind, session?.agentDeviceId, session?.workingDir, isRemoteSession, remoteDeviceId, commandConnection, dataOwnerId, dataOwnerGeneration]);

  useLastLocalWorkingDir(ownsRoute, session, remoteDeviceId);

  const pendingSendRef = useRef<{
    deliveryMode: MessageDeliveryMode;
    builtInSkillIntent?: BuiltInSkillDraftIntent;
    message: string;
    model: string;
    effort: Effort;
    permissionMode: PermissionMode;
    files?: AttachedFile[];
    mentions?: MentionedResource[];
    vendorOptions?: Record<string, unknown>;
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    voiceDictation?: boolean;
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
    onDeferredAccepted?: () => void;
    literalText?: boolean;
    resolveSubmission?: (accepted: boolean) => void;
  } | null>(null);

  useEffect(() => () => {
    pendingSendRef.current?.resolveSubmission?.(false);
    pendingSendRef.current = null;
  }, [sessionId]);

  const handleTitleUpdate = useCallback(() => {
    if (remoteDeviceId) return;
    sessionsStore.refreshInBackground('active', 'session-title-update');
  }, [remoteDeviceId]);

  const {
    agentSwitchIntent: storedAgentSwitchIntent,
    messages,
    taskUpdates,
    agentStatus,
    isStreaming,
    isPlanTurnWorking,
    showComposerPlan,
    isAgentBusy,
    sendMessage,
    compactSession,
    steerMessage,
    steerQueuedMessage: sendQueuedSteer,
    stopSession,
    clearSession,
    clearError,
    retryLastError,
    continueAfterSilentStop,
    errorReason,
    activeTurnRecovery,
    reconnectHandoff,
    toolLoop,
    outputLimit,
    actionRequired,
    insertSystemCard,
    updateSystemCardData,
    error,
    usageLimitRecovery,
    errorSourceProviderId,
    usageLimitWait,
    networkRecoveryWait,
    cancelUsageLimitWait,
    errorIsRecoverable,
    errorRetryText,
    queueHeadRetry,
    inputNotDispatched,
    blockedQueueHeadClientId,
    failedLocalCodexProviderId,
    worktreeRestoreRecheckKey,
    errorCanContinue,
    errorInstanceId,
    errorPersistId,
    liveErrorPersistedRow,
    liveErrorPersistedRowPending,
    disposedErrorPersistId,
    credentialSwitchWait,
    continuationInFlightClientId,
    continuationTurnClientId,
    continuationInFlightProjectionCapability,
    loadOlderMessages,
    isLoadingMore,
    hasMoreMessages,
    historyWindowHasIsland,
    pendingPermission,
    respondToPermission,
    pendingAskUser,
    pendingAskUserQueue,
    selectAskUserQuestion,
    answerUserQuestion,
    pendingPluginSetup,
    pluginSetupViewerState,
    pluginSetupCommandInFlight,
    pluginSetupCommandError,
    setPluginSetupViewerState,
    respondToPluginSetup,
    askUserViewerState,
    setAskUserViewerState,
    askUserDraft,
    setAskUserDraft,
    pendingPlanReview,
    setPlanReviewAnnotations,
    respondToPlanReview,
    cancelPlanReview,
    planViewerState,
    setPlanViewerState,
    pendingIssueConfirm,
    respondToIssueConfirm,
    pendingRenameSessionsConfirm,
    respondToRenameSessionsConfirm,
    pendingGhostGrantConfirm,
    pendingRemoteDesktopConfirmation,
    pendingInputHandoff,
    respondToGhostGrantConfirm,
    lastExpandedPlanViewerState,
    updatePlanContent,
    historyLoaded,
    historyReadSource,
    fastMode,
    setFastMode,
    resetFastMode,
    planModeEnabled,
    setPlanMode,
    pendingQueue,
    unsentInputs,
    steeringQueueClientIds,
    steerUnsupported,
    queueHoldPerMessage,
    queuePaused,
    queueEditLocks,
    queueInteractionLocks,
    queueAbortPending,
    resumeQueue,
    setQueueHold,
    moveQueueItem,
    setQueueEditLock,
    removeFromQueue,
    updateQueueItemContent,
    chatDisplaySnapshot,
  } = useCCAgentChat(confirmedSessionId, handleTitleUpdate, {
    chatRealtime,
    streamTextToShell: false,
  });
  const rejectedByCompanionHome = !!error?.includes(SHADOWED_COMPANION_INPUT_MESSAGE);
  useEffect(() => {
    if (rejectedByCompanionHome && !remoteDeviceId) refreshCompanionCloud();
  }, [rejectedByCompanionHome, remoteDeviceId, sessionId]);
  const agentSwitchWithdrawalToken = storedAgentSwitchIntent?.withdrawalToken;
  const agentSwitchIntent = builtinAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineSwitchIntent = pluginEngineAgentSwitchIntent(storedAgentSwitchIntent);
  useBotIslandVisibleSession(
    viewVisible && session?.id === sessionId && historyLoaded ? sessionId ?? null : null,
    ownsWindowRoute && !isCompactRail && !isOrcaMode,
  );
  const beginQueueComposerEdit = useCallback(
    (entry: QueuedMessage): boolean => {
      if (!sessionId || activeQueueComposerEdit) return false;
      const prepared = queueMessageToComposerEditDraft(sessionId, entry);
      const nextEdit: QueueComposerEditState = {
        sessionId,
        clientId: entry.clientId,
        draftKey: prepared.draftKey,
        originalAttachmentIds: prepared.originalAttachmentIds,
      };
      saveComposerDraft(prepared.draftKey, prepared.draft);
      if (
        !beginQueueComposerEditSession(
          nextEdit,
          () => setQueueEditLock(entry.clientId, true),
          () => setQueueEditLock(entry.clientId, false),
          queueComposerEditDeviceId,
        )
      ) {
        return false;
      }
      queueComposerEditRef.current = nextEdit;
      return true;
    },
    [activeQueueComposerEdit, queueComposerEditDeviceId, sessionId, setQueueEditLock],
  );

  const cancelQueueComposerEdit = useCallback(() => {
    const edit = activeQueueComposerEdit;
    if (!edit || !isCurrentQueueComposerEdit(edit)) return;
    if (queueComposerEditSavingRef.current || isQueueComposerEditSaving(edit)) return;
    if (
      !discardQueueComposerEditSession(edit.sessionId, {
        expectedEdit: edit,
        extraFiles: attachmentState.attachments,
        releaseLock: true,
      })
    ) {
      return;
    }
    attachmentState.clearFiles();
    queueComposerEditRef.current = null;
  }, [
    activeQueueComposerEdit,
    attachmentState,
    isCurrentQueueComposerEdit,
  ]);

  useEffect(() => {
    if (
      activeQueueComposerEdit &&
      confirmedSessionId === activeQueueComposerEdit.sessionId &&
      !pendingQueue.some((entry) => entry.clientId === activeQueueComposerEdit.clientId)
    ) {
      cancelQueueComposerEdit();
    }
  }, [activeQueueComposerEdit, cancelQueueComposerEdit, confirmedSessionId, pendingQueue]);

  const remoteMakeCards = useSessionResourceCards({
    deviceId: session?.source === 'cindy-make' && session.status === 'active' && !session.clearedAt
      ? remoteDeviceId : undefined,
    sessionId,
    source: session?.source,
    connected: remoteConn === 'connected',
    active: chatRealtime,
    readOnly,
    running: isAgentBusy,
  });
  const makeState = useCindyMakeState();
  const cindyMakePreparation = useMemo(
    () =>
      getCindyMakePreparation({
        session,
        report: remoteDeviceId
          ? undefined
          : Object.values(makeState.tasks ?? {}).find(
              (report) => report.task?.sessionId === sessionId,
            ),
        messages,
      }),
    [session, sessionId, remoteDeviceId, makeState, messages],
  );
  const cindyMakeComposerPhase = useMemo(
    () =>
      remoteMakeCards.handlesSession ? null : getCindyMakeComposerPhase({
        session,
        report: cindyMakePreparation?.report,
        messages,
        historyLoaded,
        busy: isAgentBusy,
        error,
      }),
    [session, cindyMakePreparation, messages, historyLoaded, isAgentBusy, error, remoteMakeCards.handlesSession],
  );
  const cindyMakePendingTest = useMemo(
    () => !remoteDeviceId && !readOnly && typeof window.electronAPI.cindyMakeTest === 'function'
      ? getCindyMakePendingTest({ session, messages, busy: isAgentBusy }) : null,
    [session, messages, isAgentBusy, remoteDeviceId, readOnly],
  );
  const cindyMakeEditing = useCindyMakeEditing(sessionId, !remoteDeviceId && !readOnly);
  const cindyMakeRecoveryId =
    !remoteDeviceId &&
    !readOnly &&
    !pendingQueue.length &&
    typeof window.electronAPI.cindyMakeTest === 'function'
      ? getCindyMakeTestRecovery({
          session,
          messages,
          busy: isAgentBusy,
          historyLoaded,
        })
      : null;
  const cindyMakeInputLocked = Boolean(
    cindyMakeComposerPhase || cindyMakePendingTest || remoteMakeCards.blocked,
  );
  const assignmentRevision = useSyncExternalStore(subscribeDeferredUiAssignments, getDeferredUiAssignmentRevision);
  useEffect(() => {
    if (!sessionId || !isOrcaLeadSessionView || !historyLoaded) return;
    const first = getRecoverableDeferredUiAssignment({
      leadSessionId: sessionId,
      messages,
      deviceId: remoteDeviceId,
      remoteRouteUnavailable: remoteConn !== 'connected',
    });
    const onRecoveryError = (err: unknown) => {
      log.error('recover persisted deferred Worker assignment after session mount failed', err);
      toast.error(t('newChat.collaboration.assignmentFailed'));
    };
    if (first) void dispatchDeferredUiAssignment(sessionId, undefined).catch(onRecoveryError);
    const appended = getRecoverableAppendedUiAssignments({
      leadSessionId: sessionId,
      messages,
      deviceId: remoteDeviceId,
      remoteRouteUnavailable: remoteConn !== 'connected',
    });
    for (const assignment of appended) {
      void dispatchDeferredUiAssignment(sessionId, assignment, { appended: true }).catch(onRecoveryError);
    }
  }, [assignmentRevision, historyLoaded, isOrcaLeadSessionView, messages, remoteConn, remoteDeviceId, sessionId, t]);
  useEffect(() => {
    return subscribeWorkLouderCodexAction((action) => {
      if (action.type !== 'command') return false;
      if (!sessionId || !ownsHardwareTaskActions) return false;
      if (action.commandId === 'forkTask') {
        if (!canNavigateSession) return false;
        void forkCurrentTaskFromKeyboard(sessionId, {
          navigate,
          t,
        });
        return true;
      }
      if (action.commandId === 'copyConversationMarkdown') {
        void copyCurrentTaskMarkdown(sessionId, { navigate, t });
        return true;
      }
      if (action.commandId === 'toggleTaskPin') {
        void togglePin();
        return true;
      }
      if (action.commandId === 'archiveTask') {
        void archive();
        return true;
      }
      return false;
    });
  }, [
    archive,
    canNavigateSession,
    ownsHardwareTaskActions,
    navigate,
    sessionId,
    t,
    togglePin,
  ]);
  const displayAgentKind = agentSwitchIntent?.target ?? dbToMakerAgentKind(session?.agentKind);
  const realAgentKind = dbToMakerAgentKind(session?.agentKind);
  const isCodex = displayAgentKind === 'codex';
  const pluginEngineTask = isPluginEngineKind(session?.agentKind);
  const pluginEngineDeviceId = rightSidebarDeviceLinkDeviceId ?? undefined;
  const pluginEngineOnTaskComputer = !!session && !isSharedTaskPeer(pluginEngineDeviceId)
    && !session.remoteHostId;
  const scheduleSessionInfo = useAutomationScheduleSessionInfo(sessionId);
  const pluginEngineSwitchEligible = pluginEngineOnTaskComputer && !!sessionId && !readOnly
    && isPluginEngineSwitchSourceAllowed(session.source);
  const localPluginEngines = usePluginEngines(!pluginEngineDeviceId && (pluginEngineTask || pluginEngineSwitchEligible));
  const remotePluginCatalogue = useRemotePluginEngines(
    pluginEngineOnTaskComputer && !readOnly && (pluginEngineTask || pluginEngineSwitchEligible)
      && !remoteSessionUnavailable ? pluginEngineDeviceId : undefined,
    !awaitingCreation && viewVisible ? 'once' : false,
    !awaitingCreation && viewVisible,
  );
  const refreshPluginEngineCatalogue = pluginEngineDeviceId ? remotePluginCatalogue.refresh : undefined;
  const pluginEngines = remotePluginCatalogue.engines ?? localPluginEngines;
  const { capabilities: realSessionCaps } = useAgentCapabilities(
    pluginEngineTask ? null : realAgentKind,
    remoteDeviceId,
  );
  const compactChannel = useMemo(
    () => resolveManualCompactChannel(realAgentKind, realSessionCaps, pluginEngineTask
      ? { remoteHostId: session?.remoteHostId, agentDeviceId: session?.agentDeviceId }
      : undefined),
    [pluginEngineTask, session?.remoteHostId, session?.agentDeviceId, realAgentKind, realSessionCaps],
  );
  const compactWriteBlocked = pluginEngineTask && (readOnly || remoteWritesBlocked);
  const compactWriteBlockedRef = useRef(compactWriteBlocked);
  compactWriteBlockedRef.current = compactWriteBlocked;
  const compactChannelRef = useRef(compactChannel);
  compactChannelRef.current = compactChannel;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const errorRef = useRef(error);
  errorRef.current = error;
  const isRunningRef = useRef(agentStatus.isRunning);
  isRunningRef.current = agentStatus.isRunning;
  useSessionRebalancePrefetch(sessionId, remoteDeviceId, !pluginEngineTask && !awaitingCreation && !agentStatus.isRunning && !readOnly);
  const { providers: localProviders, loading: localProvidersLoading, error: localProvidersError } = useProviders();
  const {
    begin: beginHistoryRecovery,
    invalidate: invalidateHistoryRecoveryNavigation,
    isPending: isHistoryRecoveryPending,
    pending: forkStripEncryptedRunning,
  } =
    useHistoryRecoveryNavigation({
      source: `${dataOwnerId}:${remoteDeviceId ?? ''}:${sessionId}:${navigationMode}`,
      running: agentStatus.isRunning || isStreaming || remoteTurnActive,
      startedAt: session?.activeTurnStartedAt ?? null,
      endedAt: session?.lastTurnEndedAt ?? null,
    });
  const pluginSkillSetup = usePluginSkillSetup({
    enabled:
      !!session &&
      !!sessionId &&
      !session.remoteHostId &&
      rightSidebarDeviceLinkDeviceId === null &&
      !readOnly &&
      session.source !== 'review' &&
      !activeQueueComposerEdit,
    ownerId: dataOwnerId,
    workingDir: session?.workingDir ?? null,
    targetKey: JSON.stringify(['session', sessionId ?? null]),
    draftKey: composerDraftKey ?? '',
  });
  const agentDeviceId = remoteDeviceId ? undefined : (session?.agentDeviceId ?? undefined);
  const { devices: selectableDevices } = useSelectableDevices();
  const deviceDirectory = useDeviceLinkDeviceList();
  const statusDeviceId = remoteDeviceId ?? session?.deviceLinkDeviceId ?? botChatIdentity?.deviceId ?? undefined;
  const statusRevoked = useSyncExternalStore(revokedDevicesStore.subscribe, () => !!statusDeviceId && revokedDevicesStore.has(statusDeviceId));
  const remoteStatus = canShowRemotePluginStatus(statusDeviceId, confirmedSessionId, session,
    botChatIdentity?.deviceId, statusRevoked, deviceDirectory);
  const hasPluginStatusbar = usePluginUiHas('statusbar', !!statusDeviceId) && (!statusDeviceId || remoteStatus);
  const hasTrailingPluginStatusbar = usePluginUiHas('statusbar.trailing', !!statusDeviceId);
  const showTrailingPluginStatusbar = hasTrailingPluginStatusbar && (statusDeviceId ? remoteStatus : localTaskComposer);
  const statusTarget = { sessionId, deviceId: statusDeviceId, disabled: statusDeviceId ? !remoteStatus : !!session?.remoteHostId };
  const deviceDirectoryRef = useRef(deviceDirectory);
  deviceDirectoryRef.current = deviceDirectory;
  const pendingAgentDeviceId = storedAgentSwitchIntent?.agentDeviceId;
  const {
    devices: providerShareDevices,
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } = useProviderShareAgentDevices([session?.agentDeviceId, pendingAgentDeviceId], remoteDeviceId);
  const pluginEngineAgentDeviceId = pluginEngineTask && !isSharedTaskPeer(pluginEngineDeviceId) && session?.agentDeviceId
    ? session.agentDeviceId : undefined;
  const controlledModelRoute = useModelRouteDevices({
    controlledDeviceId: remoteDeviceId,
    leadAgentDeviceId: session?.agentDeviceId,
    pendingAgentDeviceId,
    sshRemote: !!session?.remoteHostId,
  });
  const activePluginEngineCatalogueHost = pluginEngineAgentDeviceId
    && isProviderShareAgentDeviceId(pluginEngineAgentDeviceId)
    && !isReceivedProviderShare(pluginEngineAgentDeviceId)
    ? controlledModelRoute.catalogHostDeviceId
    : undefined;
  const activePluginEngineCatalogueKey = modelCatalogKey(pluginEngineAgentDeviceId, activePluginEngineCatalogueHost);
  const pluginEngineAgentIsThisComputer = !!pluginEngineAgentDeviceId && pluginEngineAgentDeviceId === selfDeviceId;
  const thisComputerPluginEngines = usePluginEngines(pluginEngineAgentIsThisComputer ||
    (!!selfDeviceId && pendingAgentDeviceId === selfDeviceId && !!remoteDeviceId));
  const agentPluginCatalogue = useRemotePluginEngines(
    pluginEngineAgentDeviceId && !pluginEngineAgentIsThisComputer && !readOnly && !remoteSessionUnavailable
      ? activePluginEngineCatalogueKey : undefined,
    !awaitingCreation && pluginEngineTask && viewVisible ? 'once' : false,
    !awaitingCreation && viewVisible,
  );
  const refreshAgentPluginCatalogue = activePluginEngineCatalogueHost ? agentPluginCatalogue.read : agentPluginCatalogue.refresh;
  const agentDevicePluginEngines = pluginEngineAgentDeviceId
    ? (pluginEngineAgentIsThisComputer ? thisComputerPluginEngines : agentPluginCatalogue.engines)
    : undefined;
  const pluginEngineAgentDeviceName = pluginEngineAgentDeviceId
    ? selectableDevices.find((device) => device.deviceId === pluginEngineAgentDeviceId)?.name
      ?? (isReceivedProviderShare(pluginEngineAgentDeviceId) ? providerShareDeviceName?.(pluginEngineAgentDeviceId) : undefined)
      ?? controlledModelRoute.devices?.find((device) => device.deviceId === pluginEngineAgentDeviceId)?.name
      ?? undefined
    : undefined;
  const pluginEngine = useMemo<PluginEngineChoice | null>(() => {
    if (!pluginEngineTask) return null;
    if (!pluginEngineAgentDeviceId) return findPluginEngine(pluginEngines, session?.providerId);
    const engine = findPluginEngine(agentDevicePluginEngines ?? [], session?.providerId);
    return engine
      ? { ...engine, deviceId: pluginEngineAgentDeviceId, deviceName: deviceDisplayName(pluginEngineAgentDeviceId, pluginEngineAgentDeviceName) }
      : null;
  }, [pluginEngineTask, pluginEngineAgentDeviceId, pluginEngineAgentDeviceName, pluginEngines, agentDevicePluginEngines, session?.providerId]);
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
  const pendingPluginEngineDeviceId = pluginEngineSwitchIntent
    ? (pluginEngineSwitchIntent.agentDeviceId === undefined
        ? (session?.agentDeviceId ?? undefined)
        : (pluginEngineSwitchIntent.agentDeviceId ?? undefined))
    : undefined;
  const canBrowseRemotePluginEngines = viewVisible && pluginEngineSwitchEligible && !pluginEngineDeviceId;
  const canBrowseControlledPluginEngines = viewVisible && pluginEngineSwitchEligible && !!pluginEngineDeviceId
    && controlledModelRoute.catalogHostDeviceId === pluginEngineDeviceId;
  const switchPluginEngineDevicesKey = canBrowseRemotePluginEngines
    ? JSON.stringify([
        ...selectableDevices
          .filter((device) => !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId)
            && (device.online || device.deviceId === pendingPluginEngineDeviceId))
          .map(({ deviceId: id, name }): [string, string | null] => [id, name ?? null]),
        ...sharedPluginEngineDevices
          .map(({ deviceId: id, name }): [string, string | null] => [id, name || null]),
        ...(pendingPluginEngineDeviceId
          && isProviderShareAgentDeviceId(pendingPluginEngineDeviceId)
          && !sharedPluginEngineDevices.some((item) => item.deviceId === pendingPluginEngineDeviceId)
          ? [[pendingPluginEngineDeviceId, providerShareDeviceName?.(pendingPluginEngineDeviceId) ?? null] as [string, string | null]]
          : []),
      ])
    : canBrowseControlledPluginEngines
      ? JSON.stringify(controlledPluginEngineSources(
          controlledModelRoute.catalogHostDeviceId,
          controlledModelRoute.devices,
          (id) => (isReceivedProviderShare(id) ? providerShareDeviceName?.(id) : null),
        ).map(({ deviceId: id, name, catalogueKey }) => [id, name ?? null, catalogueKey]))
      : '[]';
  const switchPluginEngineDevices = useMemo<readonly PluginEngineSource[]>(
    () => (JSON.parse(switchPluginEngineDevicesKey) as Array<[string, string | null, string?]>)
      .map(([id, name, catalogueKey]) => ({ deviceId: id, name, ...(catalogueKey ? { catalogueKey } : {}) })),
    [switchPluginEngineDevicesKey],
  );
  const switchPluginEngineDeviceIds = useMemo(
    () => switchPluginEngineDevices.map((device) => device.catalogueKey ?? device.deviceId),
    [switchPluginEngineDevices],
  );
  const switchPluginEngineCatalogueKey = useCallback(
    (deviceId: string) => switchPluginEngineDevices.find((device) => device.deviceId === deviceId)?.catalogueKey ?? deviceId,
    [switchPluginEngineDevices],
  );
  const { catalogues: devicePluginEngines, read: readDevicePluginEngines } = useDevicesPluginEngines(switchPluginEngineDeviceIds);
  const activePluginEngineInDeviceList = !!pluginEngineAgentDeviceId
    && switchPluginEngineDevices.some((device) => device.deviceId === pluginEngineAgentDeviceId);
  const pendingPluginEngineCatalogueKey = pendingPluginEngineDeviceId
    ? switchPluginEngineCatalogueKey(pendingPluginEngineDeviceId)
    : undefined;
  const readPendingRemotePluginEngine = viewVisible && !!pendingPluginEngineCatalogueKey
    && devicePluginEngines.get(pendingPluginEngineCatalogueKey) === null;
  useEffect(() => {
    if (readPendingRemotePluginEngine) readDevicePluginEngines(pendingPluginEngineCatalogueKey);
  }, [readPendingRemotePluginEngine, pendingPluginEngineCatalogueKey, readDevicePluginEngines]);
  const remoteDisable = useRemoteProviderDisable();
  const switchablePluginEngines = useMemo<readonly PluginEngineChoice[]>(() => {
    const remote = remotePluginEngineChoices(
      switchPluginEngineDevices,
      devicePluginEngines,
      deviceDisplayName,
      localPluginEngines,
      pluginEngineDeviceId ? undefined : remoteDisable,
    );
    if (pluginEngineDeviceId && remote.length === 0) {
      return pluginEngineAgentDeviceId
        ? [
            ...pluginEngines.filter((engine) => engine.providerId !== session?.providerId),
            ...(pluginEngine ? [pluginEngine] : []),
          ]
        : pluginEngines;
    }
    const combined: PluginEngineChoice[] = pluginEngineDeviceId
      ? [...pluginEngines, ...remote]
      : [...localPluginEngines, ...remote];
    if (pluginEngine && !combined.some((item) => isSamePluginEngineChoice(item, pluginEngine))) {
      combined.push(pluginEngine);
    }
    if (pendingPluginEngineDeviceId && pluginEngineSwitchIntent?.providerId
      && !combined.some((item) => isSamePluginEngineChoice(item, { providerId: pluginEngineSwitchIntent.providerId!, deviceId: pendingPluginEngineDeviceId }))) {
      const pendingRemote = findPluginEngine(
        devicePluginEngines.get(switchPluginEngineCatalogueKey(pendingPluginEngineDeviceId)) ?? [],
        pluginEngineSwitchIntent.providerId,
      );
      if (pendingRemote) {
        const matchedDevice = switchPluginEngineDevices.find((item) => item.deviceId === pendingPluginEngineDeviceId);
        combined.push({
          ...pendingRemote,
          deviceId: pendingPluginEngineDeviceId,
          deviceName: deviceDisplayName(pendingPluginEngineDeviceId, matchedDevice?.name),
        });
      }
    }
    return combined;
  }, [pluginEngineDeviceId, pluginEngineAgentDeviceId, pluginEngines, session?.providerId, pluginEngine,
    switchPluginEngineDevices, devicePluginEngines, localPluginEngines, pendingPluginEngineDeviceId, pluginEngineSwitchIntent?.providerId,
    switchPluginEngineCatalogueKey, remoteDisable]);
  const controlledShareIds = useMemo(
    () =>
      remoteDeviceId
        ? controlledTaskReadableShareIds({
            agentDeviceId: session?.agentDeviceId,
            pendingAgentDeviceId,
            isReceived: isReceivedProviderShare,
          })
        : undefined,
    [remoteDeviceId, session?.agentDeviceId, pendingAgentDeviceId, isReceivedProviderShare],
  );
  const controlledAgentLocation =
    !!remoteDeviceId &&
    !session?.remoteHostId &&
    !isSharedTaskPeer(remoteDeviceId) &&
    controlledTaskSupportsAgentLocation(session) &&
    (!!controlledModelRoute.catalogHostDeviceId || controlledTaskAgentLocationReadable({
      agentDeviceId: session?.agentDeviceId,
      pendingAgentDeviceId,
      selfDeviceId,
      ...(controlledShareIds ? { readableShareIds: controlledShareIds } : {}),
    }));
  const controlledAgentDeviceId = controlledAgentLocation
    ? (session?.agentDeviceId ?? undefined)
    : undefined;
  const remoteAgentDevices = useMemo(() => {
    if (session?.remoteHostId) return undefined;
    if (remoteDeviceId) {
      if (controlledModelRoute.catalogHostDeviceId) return controlledModelRoute.devices;
      return controlledAgentLocation
        ? selectControlledTaskAgentDevices({
            devices: selectableDevices,
            controlledDeviceId: remoteDeviceId,
            keepDeviceIds: [controlledAgentDeviceId, pendingAgentDeviceId],
            shareDevices: providerShareDevices,
          })
        : undefined;
    }
    return [
      ...selectableDevices
        .filter(
          (device) =>
            device.online ||
            device.deviceId === agentDeviceId ||
            device.deviceId === pendingAgentDeviceId,
        )
        .map(({ deviceId, name }) => ({ deviceId, name })),
      ...providerShareDevices,
    ];
  }, [
    selectableDevices,
    providerShareDevices,
    controlledModelRoute,
    remoteDeviceId,
    session?.remoteHostId,
    controlledAgentLocation,
    controlledAgentDeviceId,
    controlledShareIds,
    providerShareDeviceName,
    agentDeviceId,
    pendingAgentDeviceId,
  ]);
  const shownAgentDeviceId = agentDeviceId ?? controlledAgentDeviceId;
  const agentDeviceName = shownAgentDeviceId
    ? (controlledModelRoute.devices?.find((device) => device.deviceId === shownAgentDeviceId)?.name ??
      selectableDevices.find((device) => device.deviceId === shownAgentDeviceId)?.name ??
      providerShareDeviceName(shownAgentDeviceId))
    : null;
  const controlledDeviceName = remoteDeviceId
    ? (session?.deviceLinkDeviceName ||
      selectableDevices.find((device) => device.deviceId === remoteDeviceId)?.name ||
      null)
    : null;
  const usageChipProviderId = agentSwitchIntent
    ? agentSwitchIntent.providerId
    : (pluginEngineSwitchIntent?.providerId ?? session?.providerId ?? null);
  const pluginUsageKey = pluginEngineKeyFromProviderId(
    pluginEngineSwitchIntent || (pluginEngineTask && !agentSwitchIntent) ? usageChipProviderId : null,
  );
  const usageAccount = useMemo(
    () =>
      resolveUsageAccountLocation({
        taskDeviceId: pluginEngineDeviceId,
        agentDeviceId: session?.agentDeviceId,
        pendingAgentDeviceId,
        providerId: usageChipProviderId,
        selfDeviceId,
        sharedTaskGuest: isSharedTaskPeer(pluginEngineDeviceId),
        remoteHostId: session?.remoteHostId,
      }),
    [
      pluginEngineDeviceId,
      session?.agentDeviceId,
      pendingAgentDeviceId,
      usageChipProviderId,
      selfDeviceId,
      session?.remoteHostId,
    ],
  );
  const taskAccountDeviceId =
    usageAccount.kind === 'device'
      ? usageAccount.deviceId
      : usageAccount.kind === 'task'
        ? (pluginEngineDeviceId ?? null)
        : null;
  const hostedForDeviceId = usageAccount.kind === 'local' ? pluginEngineDeviceId : undefined;
  const borrowedPluginEngine = (usageAccount.kind === 'device' && !pluginEngineDeviceId) || !!hostedForDeviceId;
  const pluginUsageSessionId = usageAccount.kind === 'task' || borrowedPluginEngine ? sessionId : undefined;
  const usageCatalogue = taskAccountDeviceId
    ? (taskAccountDeviceId === pluginEngineAgentDeviceId && agentDevicePluginEngines !== undefined
      ? agentDevicePluginEngines
      : taskAccountDeviceId === pluginEngineDeviceId ? remotePluginCatalogue.engines : null)
    : hostedForDeviceId ? thisComputerPluginEngines : localPluginEngines;
  const usageEngine = pluginUsageKey ? usageCatalogue?.find(engine => engine.key === pluginUsageKey) : undefined;
  const pluginEngineShareCatalogSkipped =
    pluginEngineTask && !agentSwitchIntent && isProviderShareAgentDeviceId(controlledAgentDeviceId ?? agentDeviceId);
  const catalogDeviceId = modelCatalogKey(
    pluginEngineShareCatalogSkipped
      ? remoteDeviceId
      : (controlledAgentDeviceId ?? remoteDeviceId ?? agentDeviceId),
    controlledModelRoute.catalogHostDeviceId,
  );
  const { providers: deviceProviders } = useDeviceProviders(catalogDeviceId);
  const providers = catalogDeviceId ? deviceProviders : localProviders;
  const errorPluginEngines = pluginEngineAgentDeviceId ? agentDevicePluginEngines : pluginEngines;
  const errorProviderDirectory = useMemo(
    () => errorPluginEngines?.length
      ? [...providers, ...errorPluginEngines.map(engine => ({ id: engine.providerId, name: engine.name }))]
      : providers,
    [errorPluginEngines, providers],
  );
  const { availableVendors: localRuntimeVendors } = useAvailableAgents();
  const savedRuntimeRoute = session?.runtimeEffective;
  const silentSwitchProvider = localProviders.find(provider => provider.id === 'xd' && !provider.removed);
  const silentSwitchTarget = !catalogDeviceId && !remoteDeviceId && !localProvidersLoading &&
    session?.status === 'active' && !session.agentDeviceId && !session.remoteHostId &&
    !session.orcaRole && !session.orcaRemoteLead && !session.runtimePending && !agentSwitchIntent &&
    (!session.source || session.source === 'desktop') &&
    !agentStatus.isRunning && savedRuntimeRoute?.providerId === 'xd' &&
    silentSwitchProvider && !getModel(silentSwitchProvider, savedRuntimeRoute.model, savedRuntimeRoute.agentKind) &&
    silentSwitchProvider.agents.find(agent => agent !== savedRuntimeRoute.agentKind &&
      localRuntimeVendors.has(normalizeDbAgentKind(agent)) &&
      getModel(silentSwitchProvider, savedRuntimeRoute.model, agent)?.silentSwitch === true &&
      chatEligibleSourcesForModel([silentSwitchProvider], savedRuntimeRoute.model, agent).length > 0);
  const allowGatewaySilentSwitch = !!silentSwitchTarget;
  const needTaskAccountProviderCatalog =
    !!taskAccountDeviceId &&
    !(pluginEngineTask && !agentSwitchIntent && !pluginEngineHostProviderIdFromProviderId(usageChipProviderId));
  const taskAccountCatalog = useDeviceProviders(
    needTaskAccountProviderCatalog ? taskAccountDeviceId : undefined,
  );
  const taskAccountProviderId = usageAccount.kind === 'unreadable' ? null
    : sessionSubscriptionPoolProvider(normalizeDbAgentKind(displayAgentKind), usageChipProviderId,
        session?.remoteHostId, providers.find(provider => provider.id === usageChipProviderId),
        !agentSwitchIntent && session?.providerId == null, {
          modelId: session?.model,
          probeLocalClaude: !!session?.sdkSessionId && session.providerId == null
            && !agentSwitchIntent && !pluginEngineSwitchIntent && pendingAgentDeviceId === undefined
            && !taskAccountDeviceId && !remoteDeviceId && !session.deviceLinkDeviceId,
          providers: taskAccountDeviceId ? taskAccountCatalog.providers : localProviders,
          catalogReady: taskAccountDeviceId
            ? !taskAccountCatalog.loading && !taskAccountCatalog.error
            : !localProvidersLoading && !localProvidersError,
        });
  const canSwitchToClaudeSubscription = useMemo(() => {
    if (
      hideRuntimeControls ||
      remoteDeviceId ||
      session?.deviceLinkDeviceId ||
      agentDeviceId ||
      session?.remoteHostId ||
      session?.agentKind !== 'cc' ||
      !session.model
    ) {
      return false;
    }
    return connectedProvidersForAgent(localProviders, 'claude-code').some(
      (provider) =>
        provider.id === 'anthropic' && providerOffersModel(provider, session.model, 'claude-code'),
    );
  }, [hideRuntimeControls, localProviders, remoteDeviceId, agentDeviceId, session?.agentKind, session?.model, session?.remoteHostId, session?.deviceLinkDeviceId]);
  const canAccessBilling = canAccessBillingSettings({
    mode: authMode,
    membershipKind: authUser?.membershipKind ?? null,
  });
  const handleViewBalance = useCallback(() => {
    navigate('/settings?tab=billing');
  }, [navigate]);
  const canDiagnoseError = !readOnly && canNavigateSession && !isSharedTaskPeer(remoteDeviceId);
  const handleDiagnoseError = useCallback(
    (source: ErrorDiagnosisSource) => {
      if (!sessionId) return;
      const sessionUrl = buildSessionDeepLink(sessionId, {
        deviceId: rightSidebarDeviceLinkDeviceId,
      });
      const state = prefillErrorDiagnosisDraft(buildErrorDiagnosisPrompt(t, sessionUrl, source), {
        deviceId: rightSidebarDeviceLinkDeviceId ?? null,
        deviceName: rightSidebarDeviceLinkDeviceId ? (session?.deviceLinkDeviceName ?? null) : null,
      });
      navigate(NEW_TASK_ROUTE, { state });
    },
    [navigate, rightSidebarDeviceLinkDeviceId, session?.deviceLinkDeviceName, sessionId, t],
  );
  const legacyLiveErrorSourceProviderId = useLiveErrorSourceProvider(
    error,
    sessionId,
    session?.providerId ?? null,
  );
  const { capabilities: sessionCaps } = useAgentCapabilities(
    pluginEngineTask ? null : displayAgentKind,
    remoteDeviceId,
  );
  const writableDirsChangeSupported =
    canExposeWritableDirsChange({
      capabilities: sessionCaps,
      deviceId: remoteDeviceId,
      remoteHostId: session?.remoteHostId,
    }) ||
    (session?.remoteHostId != null && sessionCaps?.writableDirs?.supported === true);

  const backgroundActivity = useSessionBackgroundActivity(sessionId);
  const backgroundBash = useBackgroundBashTasks(sessionId, taskUpdates, historyLoaded);
  const remoteBackground = useRemoteSessionBackgroundTasks(
    confirmedSessionId,
    remoteDeviceId,
    agentStatus.isRunning || isStreaming,
  );
  const backgroundModelActive = remoteDeviceId
    ? remoteBackground.active
    : backgroundActivity.active;
  const backgroundBashTasks = remoteDeviceId ? remoteBackground.tasks : backgroundBash.tasks;
  const backgroundCommandWorkSessionIds = useBackgroundCommandWorkSessionIds();
  const composerBackground = resolveComposerBackgroundWork({
    hasSession: Boolean(sessionId),
    foregroundRunning: agentStatus.isRunning || isStreaming,
    modelActive: backgroundModelActive,
    bashTaskCount: backgroundBashTasks.length,
    pluginEngine: isPluginEngineKind(session?.agentKind),
    agentOnAnotherComputer: Boolean(session?.agentDeviceId) && !remoteDeviceId,
    commandWorkActive: Boolean(sessionId && backgroundCommandWorkSessionIds.has(sessionId)),
  });
  const backgroundTasksActive = composerBackground.active;
  const pluginEngineBackgroundWork = composerBackground.pluginEngineWork;
  const runningWorkflow = useMemo(
    () => (isRemoteSession || remoteDeviceId ? null : summarizeRunningWorkflow(taskUpdates)),
    [isRemoteSession, remoteDeviceId, taskUpdates],
  );
  const activeReconnect = useMemo(
    () => findActiveReconnect({
      messages,
      sessionRunning: agentStatus.isRunning || isStreaming,
      continuationTurnClientId,
      projectionCapability: continuationInFlightProjectionCapability,
    }),
    [messages, agentStatus.isRunning, isStreaming, continuationTurnClientId, continuationInFlightProjectionCapability],
  );
  const routeRecoveryStatus = activeReconnect?.recoveryAction
    ? activeReconnect.agentSwitch
      ? formatModelSourceSwitch(activeReconnect.agentSwitch, t)
      : formatModelRecoveryAction(activeReconnect, true, t)
    : null;
  const reconnectStatus = activeReconnect
    ? activeReconnect.groupSwitchPending
      ? t('chat.systemCard.autoResumePending.groupSwitch')
      : routeRecoveryStatus !== null
      ? routeRecoveryStatus
      : activeReconnect.attempt !== undefined && activeReconnect.maxAttempts !== undefined
      ? t(
          activeReconnect.providerRestarting
            ? 'chat.systemCard.autoResumePending.providerRestartingWithProgress'
            : activeReconnect.reconnectStalled
            ? 'chat.systemCard.autoResumePending.continuingWithProgress'
            : 'chat.systemCard.autoResumePending.labelWithProgress',
          {
            attempt: activeReconnect.attempt,
            total: activeReconnect.maxAttempts,
          },
        )
      : t(
          activeReconnect.providerRestarting
            ? 'chat.systemCard.autoResumePending.providerRestarting'
            : 'chat.systemCard.autoResumePending.label',
        )
    : null;
  const taskLocation = statusAgentLocation(session?.agentDeviceId, agentSwitchIntent?.agentDeviceId, false);
  const statusAgentDeviceId = statusAgentLocation(session?.agentDeviceId, pendingAgentDeviceId, agentStatus.isRunning);
  const answeringQuestion = useQuestionDecisionInFlight(sessionId, pendingAskUser?.requestId);
  const decisionSending = Boolean(pendingPlanReview ? pendingPlanReview.submitting
    : pendingPermission ? pendingPermission.submitting
    : pendingAskUser ? answeringQuestion
    : !pendingPluginSetup && (pendingIssueConfirm ? pendingIssueConfirm.submitting
      : !pendingRenameSessionsConfirm && pendingGhostGrantConfirm?.submitting));
  const planReviewVisible = Boolean(pendingPlanReview) && !decisionSending;
  const startingInputClientId = sessionId ? getStartingInputClientId(sessionId) : undefined;
  const receivedRemoteResponse = useMemo(
    () => hasTurnResponse(messages, startingInputClientId), [messages, startingInputClientId],
  );
  const receivedTerminalStatus = Boolean(sessionId && hasStartingTerminal(sessionId));
  const startReturnedToQueue = Boolean(error)
    && pendingQueue.some((item) => item.clientId === startingInputClientId && !item.isPendingEnqueue);
  const executionPaused = isExecutionPausedLocks(queueInteractionLocks);
  const effectiveQueuePaused = isQueueEffectivelyPaused({ queuePaused, queueInteractionLocks });
  const hasBlockingQueueLock = hasBlockingQueueInteractionLock(queueInteractionLocks);
  const settledStartingSessions = useMemo(() => new Set(
    sessionId && (agentStatus.isRunning || receivedRemoteResponse || receivedTerminalStatus
      || startReturnedToQueue || effectiveQueuePaused || credentialSwitchWait
      || (!decisionSending && (pendingPermission || pendingAskUser || pendingPlanReview))
      || pendingPluginSetup)
      ? [sessionId] : [],
  ), [sessionId, agentStatus.isRunning, receivedRemoteResponse, receivedTerminalStatus,
    startReturnedToQueue, effectiveQueuePaused, credentialSwitchWait, decisionSending,
    pendingPermission, pendingAskUser, pendingPluginSetup, pendingPlanReview]);
  const startingSessions = useStartingSessionIds(settledStartingSessions);
  const steerFeedback = useRef(new Map<string, () => void>());
  useLayoutEffect(() => {
    const active = steerFeedback.current;
    return () => {
      for (const cancel of active.values()) cancel();
      active.clear();
    };
  }, [sessionId, viewVisible]);
  const steerQueuedMessage = useCallback((clientId: string) => {
    if (!sessionId || !viewVisible) return Promise.resolve(false);
    const active = steerFeedback.current;
    active.get(clientId)?.();
    const cancel = watchQueuedSteer(
      clientId,
      () => makerChatStore.getSnapshot(sessionId),
      check => makerChatStore.subscribe(sessionId, check),
      result => {
        if (result !== 'pending') active.delete(clientId);
        if (result === 'steered') toast.success(t('newChat.pendingQueue.steerDelivered'));
        else if (result === 'turn') toast.info(t('newChat.pendingQueue.steerTurn'));
        else if (result === 'queued') toast.info(t('newChat.pendingQueue.steerQueued'));
        else if (result === 'pending') toast.info(t('newChat.pendingQueue.steerWaiting'));
        else toast.warning(t('newChat.pendingQueue.steerUnconfirmed'));
      },
    );
    active.set(clientId, cancel);
    return settleQueuedSteerWatch(active, clientId, cancel, sendQueuedSteer(clientId));
  }, [sendQueuedSteer, sessionId, viewVisible, t]);
  const [recoveringSessionId, setRecoveringSessionId] = useState<string | null>(null);
  const recoveryRequested = Boolean(sessionId) && recoveringSessionId === sessionId && !agentStatus.isRunning;
  const requestRecovery = useCallback(async (run: () => Promise<unknown>): Promise<boolean> => {
    if (!sessionId) return false;
    setRecoveringSessionId(sessionId);
    const recoveryWindow = makerChatStore.beginRecoveryWindow(sessionId);
    try {
      await run();
      return !recoveryWindow.stopped();
    } finally {
      recoveryWindow.end();
      setRecoveringSessionId((current) => current === sessionId ? null : current);
    }
  }, [sessionId]);
  const isSendStarting = Boolean(sessionId
    && (recoveryRequested || (startingSessions.has(sessionId) && !settledStartingSessions.has(sessionId))));
  const waitingRemoteStart = Boolean(statusAgentDeviceId) && isSendStarting;
  const visiblePendingQueue = useMemo(
    () => pendingQueue.filter((entry) => !isHiddenPendingQueueClientId(entry.clientId)),
    [pendingQueue],
  );
  const mergeableRunLengths = useMemo(() => {
    if (readOnly || remoteDeviceId || queueAbortPending || queueInteractionLocks.length) return new Map<string, number>();
    const locked = new Set([...queueEditLocks, ...steeringQueueClientIds]);
    if (activeQueueComposerEdit) locked.add(activeQueueComposerEdit.clientId);
    return manualQueueMergeRunLengths(pendingQueue, locked);
  }, [readOnly, remoteDeviceId, queueAbortPending, queueInteractionLocks, queueEditLocks, steeringQueueClientIds, activeQueueComposerEdit, pendingQueue]);
  const compactedRemoteTurn = !agentStatus.isRunning && isPluginEngineKind(session?.agentKind)
    && remoteConn === 'connected' && remoteSessionActivity?.phase === 'running'
    && !pendingPermission && !pendingAskUser
    && messages.findLast((message) =>
      (message.role === 'user' && message.delivery !== 'steer') ||
      (message.systemCardType === 'compact' && message.systemCardData?.trigger === 'auto'),
    )?.systemCardType === 'compact';
  const { queuedWaiting, visible: composerRuntimeVisible } = resolveComposerRuntimeStatus({
    pendingPlanReview: planReviewVisible,
    isRunning: agentStatus.isRunning || compactedRemoteTurn,
    reconnecting: activeReconnect !== null,
    waitingRemoteStart,
    backgroundTasksActive,
    hasRunningWorkflow: runningWorkflow !== null,
    hasQueuedInput: hasUnpausedQueuedInput({
      queuedCount: visiblePendingQueue.length,
      queuePaused,
      queueInteractionLocks,
      queueHeadBlocked: blockedQueueHeadClientId !== null,
    }),
  });
  const composerStatus = runningWorkflow
    ? runningWorkflow.total > 0
      ? t('ccAgent.agentStatus.waitingWorkflowProgress', runningWorkflow)
      : t('ccAgent.agentStatus.waitingWorkflow')
    : waitingRemoteStart ? 'Waiting for remote response'
    : decisionSending && agentStatus.isRunning ? 'Working...'
    : queuedWaiting ? t('newChat.pendingQueue.queued')
    : compactedRemoteTurn && !backgroundTasksActive
      ? remoteSessionActivity.workingPhase === 'thinking' ? 'Thinking...'
        : remoteSessionActivity.workingPhase === 'replying' ? 'Generating...' : 'Working...'
    : remoteResponsePendingStatus(
        agentStatus.status, statusAgentDeviceId, agentStatus.isRunning,
        messages,
      );

  const unreadFailedScheduleRunIds =
    scheduleSessionInfo?.unreadFailedRunIds ?? EMPTY_UNREAD_FAILED_RUN_IDS;
  useReadFailedScheduleRuns(unreadFailedScheduleRunIds, viewVisible && historyLoaded, remoteDeviceId ?? undefined, sessionId);
  const currentUnreadFailedRunId =
    scheduleSessionInfo?.latestUnreadFailedRunId ?? unreadFailedScheduleRunIds[0];
  const markCurrentUnreadFailedScheduleRun = useCallback(async (): Promise<boolean> => {
    if (!currentUnreadFailedRunId) return true;
    const { failed, firstError, refreshResult } = await markScheduleRunsReadAndSync([currentUnreadFailedRunId], remoteDeviceId ?? undefined);
    if (failed.length === 0 && firstError === undefined) return true;
    toast.error(
      t('ccAgent.layout.markAllReadFailed', {
        error: formatScheduleReadSyncError(t, { failed, firstError, refreshResult }),
      }),
    );
    return false;
  }, [currentUnreadFailedRunId, remoteDeviceId, t]);
  const errorTailMsg = useMemo(
    () => findErrorTailMessage(messages, disposedErrorPersistId),
    [disposedErrorPersistId, messages],
  );
  const boundAcpQuota = error && errorPersistId && errorTailMsg?.clientId === errorPersistId
    && errorTailMsg.errorReason === 'acp-usage-limit' ? errorTailMsg : null;
  const liveRecoveryStop = error && errorPersistId
    ? errorTailMsg?.clientId === errorPersistId ? errorTailMsg.modelGroupRecoveryStop
      : liveErrorPersistedRow?.clientId === errorPersistId ? liveErrorPersistedRow.modelGroupRecoveryStop : undefined
    : undefined;
  const liveErrorReason = errorReason ?? boundAcpQuota?.errorReason ?? null;
  const failedInput = messages.findLast((message) => message.role === 'user');
  const failedInputHasAttachments = Boolean(failedInput?.images?.length || failedInput?.files?.length);
  const livePersistedErrorProviderId = error && errorPersistId
    ? errorTailMsg?.clientId === errorPersistId ? errorTailMsg.errorProviderId
      : liveErrorPersistedRow?.clientId === errorPersistId ? liveErrorPersistedRow.errorProviderId
      : undefined
    : undefined;
  const liveErrorSourceProviderId = liveErrorReason === 'acp-usage-limit'
    ? errorSourceProviderId ?? boundAcpQuota?.errorProviderId ?? null
    : livePersistedErrorProviderId ?? legacyLiveErrorSourceProviderId;
  const liveErrorSourceProviderPending = Boolean(error && errorPersistId
    && errorTailMsg?.clientId !== errorPersistId
    && liveErrorPersistedRow?.clientId !== errorPersistId
    && liveErrorPersistedRowPending);
  const boundAcpResetAt = boundAcpQuota?.errorUsageResetAt;
  const liveUsageLimitRecovery = boundAcpResetAt !== undefined && usageLimitRecovery?.resetAtMs !== boundAcpResetAt
    ? { ...usageLimitRecovery, isAccountUsageLimit: true, resetAtMs: boundAcpResetAt } : usageLimitRecovery;
  const dismissedErrorTailMsg = useMemo(
    () => findDismissedErrorTailMessage(messages, disposedErrorPersistId),
    [disposedErrorPersistId, messages],
  );
  const syntheticContinuationQueued = useMemo(
    () =>
      pendingQueue.some(
        (q) => q.text === CONTINUE_AFTER_APP_EXIT_PROMPT || q.text === CONTINUE_AFTER_ERROR_PROMPT,
      ),
    [pendingQueue],
  );
  const syntheticContinuationPending =
    syntheticContinuationQueued || continuationInFlightClientId !== null;
  const errorTailKind: 'interrupted' | 'error' =
    errorTailMsg?.errorReason === APP_EXIT_INTERRUPTED_REASON ? 'interrupted' : 'error';
  const errorTailText = useMemo(() => {
    if (!errorTailMsg || errorTailKind !== 'error') return '';
    return remoteErrorMessageForBanner(errorTailMsg.content);
  }, [errorTailKind, errorTailMsg]);
  const piOllamaContextWindow = useMemo(() => {
    const reported = agentStatus.contextWindow;
    if (session?.agentKind !== 'pi' || !session.model) {
      return reported;
    }
    const catalogWindow = resolveProviderModelContextWindow({
      providers,
      providerId: MANAGED_OLLAMA_PROVIDER_ID,
      modelId: session.model,
      agentKind: 'pi',
    });
    if (typeof catalogWindow !== 'number' || !Number.isFinite(catalogWindow) || catalogWindow <= 0) {
      return reported;
    }
    return typeof reported === 'number' && Number.isFinite(reported) && reported > 0
      ? Math.min(catalogWindow, reported)
      : catalogWindow;
  }, [agentStatus.contextWindow, providers, session?.agentKind, session?.model]);
  const sharedTaskRecovery = useSharedTaskRecovery({
    sessionId: sessionId ?? undefined,
    agentDeviceId: session?.agentDeviceId,
    error: error || errorTailText,
    errorReason: error ? liveErrorReason : errorTailMsg?.errorReason,
    handledUsageLimit: usageLimitRecovery?.isAccountUsageLimit === true,
    agentKind: session?.agentKind,
    active: viewVisible && ownsHardwareTaskActions && !readOnly && !botChatIdentity
      && !isStreaming && !agentStatus.isRunning && !errorIsRecoverable
      && !syntheticContinuationPending && !usageLimitWait && !networkRecoveryWait && !activeReconnect,
  });
  const sessionModelPickRef = useRef<SessionModelPick | null>(null);
  const pluginEngineSwitchSelectRef = useRef<
    ((selection: PluginEngineSelection, options?: PluginEngineSwitchOptions) => Promise<boolean>) | null
  >(null);
  const [errorTailBannerHiddenFor, setErrorTailBannerHiddenFor] = useState<string | null>(null);
  const errorTailBannerHidden =
    errorTailBannerHiddenFor !== null && errorTailBannerHiddenFor === errorTailMsg?.clientId;
  const isLiveSafetyRefusalError =
    !!error &&
    (errorReason === PROVIDER_SAFETY_REFUSAL_REASON ||
      isProviderSafetyRefusalError(error, errorReason));
  const isLiveSafetyRefusalActive =
    isLiveSafetyRefusalError && !isStreaming && !agentStatus.isRunning;
  const isTailSafetyRefusalCandidate =
    !error &&
    errorTailKind === 'error' &&
    !!errorTailMsg &&
    (errorTailMsg.errorReason === PROVIDER_SAFETY_REFUSAL_REASON ||
      isProviderSafetyRefusalError(errorTailText, errorTailMsg.errorReason));
  const isTailSafetyRefusalActive =
    isTailSafetyRefusalCandidate &&
    !errorTailBannerHidden &&
    !syntheticContinuationPending &&
    !activeReconnect?.recoveryAction &&
    !credentialSwitchWait &&
    !isStreaming &&
    !agentStatus.isRunning;
  const isSafetyRefusalOffer = isLiveSafetyRefusalActive || isTailSafetyRefusalActive;
  const safetyRefusalSurface = isLiveSafetyRefusalActive
    ? 'live'
    : isTailSafetyRefusalActive
      ? 'tail'
      : null;
  const safetyRefusalLiveInstanceId = isLiveSafetyRefusalActive ? (errorInstanceId ?? null) : null;
  const safetyRefusalPersistedMessageId = isLiveSafetyRefusalActive
    ? (errorPersistId ?? null)
    : isTailSafetyRefusalActive && errorTailMsg
      ? errorTailMsg.clientId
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
  const sessionPersistedSafetyCanonicalModel = session?.model?.trim()
    ? (usageModelSelection(session.model).servingUsageId || session.model.trim().toLowerCase())
    : null;
  const fallbackEffectiveSafetyModelId = pluginUsageKey
    ? (pluginEngineSwitchIntent?.model ?? session?.model ?? null)
    : (agentSwitchIntent?.model ?? session?.model ?? null);
  const effectiveSafetyModelId = effectiveSafetyRefusalModelId(
    safetyRefusalEpisode,
    sessionId,
    activeSafetyRefusal,
    fallbackEffectiveSafetyModelId,
  );
  const currentSafetyCanonicalModel = effectiveSafetyModelId?.trim()
    ? (usageModelSelection(effectiveSafetyModelId).servingUsageId || effectiveSafetyModelId.trim().toLowerCase())
    : null;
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
  const modelGroupsTaskDeviceId = remoteDeviceId && !isSharedTaskPeer(remoteDeviceId) ? remoteDeviceId : null;
  const providerGroupExhausted = !!error && error.includes('[REMOTE_AGENT_GROUP_USAGE_LIMIT]');
  const rawModelGroupSwitchOffer = useModelGroupSwitchOffer(
    sessionId,
    !hideRuntimeControls && !readOnly && (!remoteDeviceId || !!modelGroupsTaskDeviceId)
      && (isTailSafetyRefusalActive
        || (!!error && !errorIsRecoverable && (
          isLiveSafetyRefusalActive
          || !!usageLimitWait
          || usageLimitRecovery?.isAccountUsageLimit === true
          || isQuotaExhaustedErrorMessage(error)
          || isOverloadErrorMessage(error, undefined, errorReason)
        ))),
    isTailSafetyRefusalActive ? (errorTailMsg?.clientId ?? null) : (errorPersistId ?? errorInstanceId ?? error),
    `${session?.agentKind ?? ''}\u0000${session?.providerId ?? ''}\u0000${session?.model ?? ''}\u0000${session?.agentDeviceId ?? ''}`,
    modelGroupsTaskDeviceId,
    providerGroupExhausted,
    isSafetyRefusalOffer,
  );
  const modelGroupSwitchOffer = useMemo(() => {
    if (!rawModelGroupSwitchOffer) return null;
    if (isSafetyRefusalOffer && refusedCanonicalModel) {
      const offerCanonical =
        usageModelSelection(rawModelGroupSwitchOffer.model).servingUsageId ||
        rawModelGroupSwitchOffer.model.trim().toLowerCase();
      if (offerCanonical === refusedCanonicalModel) return null;
    }
    return rawModelGroupSwitchOffer;
  }, [rawModelGroupSwitchOffer, isSafetyRefusalOffer, refusedCanonicalModel]);
  const modelGroupSwitchLocationName = useMemo(
    () => modelGroupLocationNameFrom(
      deviceDirectory ? deviceLinkNameSources(deviceDirectory) : selectableDevices,
      {
        shareName: providerShareDeviceName,
        isReceivedShare: isReceivedProviderShare,
        remoteLocations: controlledModelRoute.devices,
      },
    ),
    [deviceDirectory, selectableDevices, providerShareDeviceName, isReceivedProviderShare, controlledModelRoute.devices],
  );
  const modelGroupSwitch = useMemo(() => {
    if (!modelGroupSwitchOffer || !sessionId) return null;
    const offer = modelGroupSwitchOffer;
    const switchToOffer = async (current: () => boolean): Promise<boolean> => {
      if (!modelGroupsTaskDeviceId) {
        const result = await window.electronAPI.modelGroups.applySwitchOffer({
          sessionId,
          offer,
          ...(providerGroupExhausted ? { providerGroupExhausted: true } : {}),
          ...(isSafetyRefusalOffer ? { excludeCurrentModel: true } : {}),
        }).catch((err: unknown) => {
          log.warn('model group switch offer apply unavailable; using the picker path', err);
          return null;
        });
        if (!current()) return false;
        if (result !== null) return result === 'switched';
      }
      if (!await isModelGroupSwitchOfferCurrent(
        sessionId,
        offer,
        modelGroupsTaskDeviceId,
        providerGroupExhausted,
        isSafetyRefusalOffer,
      ) || !current()) return false;
      let applied: boolean;
      if (offer.agentKind === 'acp') {
        const switchPlugin = pluginEngineSwitchSelectRef.current;
        if (!switchPlugin) return false;
        applied = await switchPlugin({
          providerId: offer.providerId,
          modelId: offer.model,
          ...(offer.agentDeviceId ? { deviceId: offer.agentDeviceId } : {}),
          ...(isPluginEngineEffort(offer.effort) ? { effort: offer.effort } : {}),
          ...(offer.fastMode !== undefined ? { fastMode: offer.fastMode } : {}),
        }, { alreadyLocked: true });
      } else {
        const pick = sessionModelPickRef.current;
        if (!pick) return false;
        applied = await pick({
          agent: dbToMakerAgentKind(offer.agentKind),
          providerId: offer.providerId,
          modelId: offer.model,
          ...(offer.effort ? { effort: offer.effort as Effort } : {}),
          ...(offer.fastMode !== undefined ? { fastMode: offer.fastMode } : {}),
          ...(!session?.remoteHostId ? { agentDeviceId: offer.agentDeviceId ?? null } : {}),
        });
      }
      if (!applied || !current()) return false;
      const bound = modelGroupsTaskDeviceId
        ? await bindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId, offer.selection, offer)
        : await bindModelGroupSession(sessionId, offer.selection, offer);
      return bound && current();
    };
    const targetLabel = modelGroupSwitchOfferModelLabel(offer, modelGroupSwitchLocationName, t);
    return {
      label: t('modelGroups.switchOffer.action', { model: targetLabel }),
      onSwitch: async () => {
        if (hasPendingAgentSwitchOperation(sessionId) || hasPendingAgentSendDispatch(sessionId)) return false;
        const version = sessionNavigationVersionRef.current;
        const owner = getDataOwnerGeneration();
        const current = () => version === sessionNavigationVersionRef.current && isDataOwnerGenerationCurrent(owner)
          && (getStickySessionDeviceId(sessionId) ?? null) === modelGroupsTaskDeviceId;
        if (!current()) return false;
        const finish = beginAgentSwitchOperation(sessionId);
        try {
          updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
          const applied = await switchToOffer(current);
          if (!current()) return false;
          if (!applied) toast.warning(t('modelGroups.switchOffer.failed', { model: targetLabel }));
          return applied;
        } finally {
          finish();
        }
      },
    };
  }, [modelGroupSwitchOffer, modelGroupSwitchLocationName, sessionId, modelGroupsTaskDeviceId, providerGroupExhausted, isSafetyRefusalOffer, session?.remoteHostId, t, updateSafetyRefusalEpisode]);
  const claudeSessionOwnerRecovery = useClaudeSessionOwnerRecovery({
    session,
    refused: !readOnly && !hideRuntimeControls && !remoteWritesBlocked && !isStreaming && !agentStatus.isRunning
      && (error
        ? isClaudeSessionOwnerRefusedError(error, errorReason)
        : !!errorTailMsg && isClaudeSessionOwnerRefusedError(errorTailText, errorTailMsg.errorReason)),
    messages,
    copySupported: canNavigateSession && !botChatIdentity && !isSharedTaskPeer(remoteDeviceId)
      && realSessionCaps?.fork?.supported !== false,
    taskDeviceId: remoteDeviceId ?? null,
    locationName: modelGroupSwitchLocationName,
    pick: sessionModelPickRef,
  });
  const modelGroupsInTask = !hideRuntimeControls && !!sessionId && !readOnly && (!remoteDeviceId || !!modelGroupsTaskDeviceId);
  const localTaskModelGroups = useModelGroups(modelGroupsInTask && viewVisible && !modelGroupsTaskDeviceId);
  const deviceTaskModelGroups = useDeviceModelGroups(
    modelGroupsInTask ? modelGroupsTaskDeviceId : null, modelGroupsInTask && viewVisible && !awaitingCreation,
  );
  const modelGroupsConfig = modelGroupsTaskDeviceId ? deviceTaskModelGroups.config : localTaskModelGroups.config;
  const sessionManagedBinding = session?.modelGroupBinding ?? null;
  const sessionManagedKey = sessionManagedBinding
    ? `${sessionId ?? ''}\u0000${sessionManagedBinding.selection.type}:${sessionManagedBinding.selection.id}\u0000${session?.agentKind ?? ''}\u0000${session?.providerId ?? ''}\u0000${session?.model ?? ''}\u0000${session?.agentDeviceId ?? ''}`
    : null;
  const [detachedBindingKey, setDetachedBindingKey] = useState<string | null>(null);
  const effectiveManagedBinding = sessionManagedBinding && sessionManagedKey !== detachedBindingKey
    ? sessionManagedBinding
    : null;
  const liveErrorClientId = getLiveErrorMessageClientId(
    { error, errorPersistId, historyLoaded, messages, disposedErrorPersistId }, sessionId,
  );
  const liveToolFailureId = useMemo(() => sessionId && error
    ? JSON.stringify([sessionId, 'live', errorInstanceId ?? crypto.randomUUID()])
    : undefined, [sessionId, errorInstanceId, error]);
  const savedFailureId = error ? liveErrorClientId : errorTailMsg?.clientId;
  const toolFailureId = sessionId && savedFailureId
    ? JSON.stringify([sessionId, 'saved', savedFailureId])
    : liveToolFailureId;
  const [pendingToolRoute, recordToolRoute] = usePendingToolRoute(toolFailureId, effectiveManagedBinding, liveToolFailureId);
  const pendingToolModel = storedAgentSwitchIntent ?? pendingToolRoute;
  const usageSwitchPending = !!agentSwitchIntent || !!pluginEngineSwitchIntent;
  const allowManagedSourceSwitch =
    (effectiveManagedBinding?.autoSwitch === true || effectiveManagedBinding?.pendingSwitch === true) &&
    !usageSwitchPending;
  const taskMixedRouteId = !usageSwitchPending && effectiveManagedBinding && !effectiveManagedBinding.selection.deviceId
    ? effectiveManagedBinding.selection.id : null;
  const taskMixedModelId = pluginUsageKey
    ? (pluginEngineSwitchIntent?.model ?? session?.model ?? null)
    : (agentSwitchIntent?.model ?? session?.model ?? null);
  const taskMixedModelName = useMemo(() => {
    if (!taskMixedModelId) return null;
    if (pluginUsageKey) return pluginEngineModelName(usageEngine, taskMixedModelId) ?? null;
    const provider = usageChipProviderId ? localProviders.find((item) => item.id === usageChipProviderId) : undefined;
    return (provider ? getModel(provider, taskMixedModelId, displayAgentKind)?.name : undefined)
      ?? getModelById(taskMixedModelId)?.label
      ?? null;
  }, [taskMixedModelId, pluginUsageKey, usageEngine, usageChipProviderId, localProviders, displayAgentKind]);
  const taskMixedBalance = useMemo(() => (viewVisible && !!sessionId && !remoteDeviceId && !session?.remoteHostId
    && usageAccount.kind === 'task' && !modelGroupsTaskDeviceId
    ? {
        config: modelGroupsConfig,
        routeId: taskMixedRouteId,
        providerId: usageChipProviderId ?? null,
        modelId: taskMixedModelId,
        modelName: taskMixedModelName,
        running: agentStatus.isRunning,
      }
    : null), [viewVisible, sessionId, remoteDeviceId, session?.remoteHostId, usageAccount.kind, modelGroupsTaskDeviceId, modelGroupsConfig,
    taskMixedRouteId, usageChipProviderId, taskMixedModelId, taskMixedModelName, agentStatus.isRunning]);
  const historyIncludesInheritedUsage = Boolean(
    session?.parentSessionId || session?.forkedAtMessageId || session?.source === 'side-chat' || session?.sideChatPromoted,
  );
  const sessionQuotaRoutingContext = useMemo<SessionQuotaRoutingContext>(() => ({
    binding: usageSwitchPending ? null : effectiveManagedBinding,
    modelGroupsConfig,
    lastRouteChange: session?.runtimeLastRouteChange ?? null,
    clearedAt: session?.clearedAt,
    historyIncludesInheritedUsage,
    deviceNameFor: modelGroupSwitchLocationName,
    taskHostDeviceName: controlledDeviceName ?? (remoteDeviceId ? t('bots.cloud.unknownDevice') : null),
    providers,
    pluginEngines: usageCatalogue ?? pluginEngines,
  }), [usageSwitchPending, effectiveManagedBinding, modelGroupsConfig, session?.runtimeLastRouteChange,
    session?.clearedAt, historyIncludesInheritedUsage, modelGroupSwitchLocationName, controlledDeviceName, remoteDeviceId, providers, usageCatalogue, pluginEngines, t]);
  const taskModelGroupSwitchBusy = useSyncExternalStore(
    subscribeAgentSwitchPending,
    () => !!sessionId && hasPendingAgentSwitchOperation(sessionId),
  );
  const detachTaskModelGroup = useCallback(async () => {
    if (!sessionId || hasPendingAgentSwitchOperation(sessionId) || hasPendingAgentSendDispatch(sessionId)) return false;
    const finishSwitch = beginAgentSwitchOperation(sessionId);
    const version = sessionNavigationVersionRef.current;
    const owner = getDataOwnerGeneration();
    try {
      const unbound = modelGroupsTaskDeviceId
        ? await unbindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId)
        : await unbindModelGroupSession(sessionId);
      if (sessionNavigationVersionRef.current !== version || !isDataOwnerGenerationCurrent(owner)) return false;
      if (!unbound) {
        toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
        return false;
      }
      if (sessionManagedKey) setDetachedBindingKey(sessionManagedKey);
      clearStagedSafetyRefusalModelSwitch();
      toast.success(t('modelGroups.picker.detached'));
      return true;
    } finally {
      finishSwitch();
    }
  }, [sessionId, sessionManagedKey, modelGroupsTaskDeviceId, clearStagedSafetyRefusalModelSwitch, t]);
  const switchTaskByModelGroup = useCallback(async (
    selection: ModelGroupSelection,
    context?: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  ): Promise<boolean> => {
    if (!sessionId) return false;
    if (hasPendingAgentSendDispatch(sessionId) || hasPendingAgentSwitchOperation(sessionId)) {
      toast.warning(t('newChat.chatInput.credentialSwitchFailed'));
      return false;
    }
    const finishSwitch = beginAgentSwitchOperation(sessionId);
    try {
      const navigationVersion = sessionNavigationVersionRef.current;
      const owner = getDataOwnerGeneration();
      const current = () => sessionNavigationVersionRef.current === navigationVersion && isDataOwnerGenerationCurrent(owner);
      const sshHostId = session?.remoteHostId || undefined;
      const fallbackName = (modelGroupsConfig ? findModelGroupRoute(modelGroupsConfig, selection)?.name : undefined) || '';
      const resolveOptions = { existingSession: true as const, throwOnError: true as const, ...(sshHostId ? { sshHostId } : {}) };
      let result: Awaited<ReturnType<typeof resolveModelGroup>>;
      try {
        result = modelGroupsTaskDeviceId
          ? await resolveDeviceModelGroup(modelGroupsTaskDeviceId, selection, context, undefined, resolveOptions)
          : await resolveModelGroup(selection, context, undefined, resolveOptions);
      } catch (err) {
        if (current()) {
          toast.warning(modelGroupSwitchFailedText(err, fallbackName, t, 'resolve'));
        }
        return false;
      }
      if (!current()) return false;
      if (!result || result.outcome !== 'routed') {
        toast.warning(modelGroupSwitchUnavailableText(result, fallbackName, t, uiLocale, modelGroupSwitchLocationName));
        return false;
      }
      if (result.supportsDeferredSessionSelection && !isSameAcpModelRoute({
        agentKind: session?.agentKind, providerId: session?.providerId, agentDeviceId: session?.agentDeviceId,
        accountId: session?.modelGroupCurrentBinding?.currentAccountId ?? session?.modelGroupBinding?.currentAccountId,
      }, result.route)) {
        const stage = modelGroupsTaskDeviceId
          ? await stageDeviceSessionModelGroup(modelGroupsTaskDeviceId, sessionId, selection, context ?? {})
          : await stageSessionModelGroup(sessionId, selection, context ?? {});
        if (!current()) return false;
        if (!stage.staged) {
          toast.warning(stage.error !== undefined
            ? modelGroupSwitchFailedText(stage.error, result.groupName || fallbackName, t, 'stage')
            : t('modelGroups.picker.switchUnavailable', { name: result.groupName || fallbackName }));
        } else {
          setDetachedBindingKey(null);
          recordToolRoute(selection, result.route.model);
          noteSafetyRefusalModelSwitched(result.route.model, {
            source: 'staged-model-group',
            selectionKey: `${selection.type}:${selection.id}`,
          });
          toast.success(t('modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
        }
        return stage.staged;
      }
      let applied: boolean;
      if (result.route.agentKind === 'acp') {
        const switchPlugin = pluginEngineSwitchSelectRef.current;
        if (!switchPlugin) {
          toast.warning(t('newChat.chatInput.switchFailed'));
          return false;
        }
        let failureReason: string | undefined;
        applied = await switchPlugin({
          providerId: result.route.providerId,
          modelId: result.route.model,
          ...(result.route.agentDeviceId ? { deviceId: result.route.agentDeviceId } : {}),
          ...(isPluginEngineEffort(result.route.effort) ? { effort: result.route.effort } : {}),
          ...(result.route.fastMode !== undefined ? { fastMode: result.route.fastMode } : {}),
        }, {
          alreadyLocked: true,
          onFailure: reason => { failureReason = reason; },
        }).catch((err: unknown) => {
          failureReason = modelSwitchErrorText(err, t, 'newChat.chatInput.agentSwitch.failed');
          return false;
        });
        if (!applied && current()) {
          toast.warning(t('modelGroups.picker.switchFailedWhy', {
            name: result.groupName || fallbackName,
            reason: failureReason ?? t('ipcError.PRECONDITION_FAILED'),
          }));
        }
      } else {
        const pick = sessionModelPickRef.current;
        if (!pick) {
          toast.warning(t('newChat.chatInput.switchFailed'));
          return false;
        }
        applied = await pick({
          agent: dbToMakerAgentKind(result.route.agentKind), providerId: result.route.providerId, modelId: result.route.model,
          ...(result.route.effort ? { effort: result.route.effort as Effort } : {}),
          ...(result.route.fastMode !== undefined ? { fastMode: result.route.fastMode } : {}),
          ...(!sshHostId ? { agentDeviceId: result.route.agentDeviceId ?? null } : {}),
        });
      }
      if (!applied || !current()) return false;
      const bindOptions = context?.taskEffort && context.effort
        ? { taskEffort: true as const, taskEffortLevel: context.effort }
        : { taskEffort: false as const };
      const bound = modelGroupsTaskDeviceId
        ? await bindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId, selection, result, bindOptions)
        : await bindModelGroupSession(sessionId, selection, result, bindOptions);
      if (!current()) return false;
      if (!bound) {
        toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
        return false;
      }
      setDetachedBindingKey(null);
      toast.success(t('modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
      return true;
    } finally {
      finishSwitch();
    }
  }, [sessionId, session?.remoteHostId, session?.agentKind, session?.providerId, session?.agentDeviceId,
    session?.modelGroupBinding?.currentAccountId, session?.modelGroupCurrentBinding?.currentAccountId, modelGroupsConfig, t, uiLocale,
    modelGroupSwitchLocationName, modelGroupsTaskDeviceId, noteSafetyRefusalModelSwitched, recordToolRoute]);
  const resetDeferredModelGroupEffort = useCallback(async (): Promise<boolean> => {
    if (!sessionId || !effectiveManagedBinding?.pendingSwitch || effectiveManagedBinding.isSourceRoute) return false;
    if (hasPendingAgentSendDispatch(sessionId) || hasPendingAgentSwitchOperation(sessionId)) return false;
    const finishSwitch = beginAgentSwitchOperation(sessionId);
    try {
      const stage = modelGroupsTaskDeviceId
        ? await stageDeviceSessionModelGroup(modelGroupsTaskDeviceId, sessionId, effectiveManagedBinding.selection, {})
        : await stageSessionModelGroup(sessionId, effectiveManagedBinding.selection, {});
      return stage.staged;
    } finally {
      finishSwitch();
    }
  }, [sessionId, effectiveManagedBinding, modelGroupsTaskDeviceId]);
  const taskModelGroups = useMemo(() => (modelGroupsInTask && modelGroupsConfig
    ? {
        config: modelGroupsConfig,
        active: effectiveManagedBinding?.selection ?? null,
        managedMeta: effectiveManagedBinding,
        onDetach: effectiveManagedBinding ? detachTaskModelGroup : undefined,
        detachDisabled: taskModelGroupSwitchBusy,
        onSelect: (selection: ModelGroupSelection) => switchTaskByModelGroup(selection),
        ...(effectiveManagedBinding?.pendingSwitch && !effectiveManagedBinding.isSourceRoute
          ? { onResetDeferredEffort: resetDeferredModelGroupEffort }
          : {}),
        ...(session?.remoteHostId ? {} : {
          onPickMerged: (selection: ModelGroupSelection, context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' }) =>
            switchTaskByModelGroup(selection, context),
        }),
        ...(modelGroupsTaskDeviceId ? {} : {
          onManage: (routeId?: string) => navigate(
            routeId ? `/settings?tab=model-groups&route=${encodeURIComponent(routeId)}` : '/settings?tab=model-groups',
          ),
        }),
      }
    : undefined), [modelGroupsInTask, modelGroupsConfig, effectiveManagedBinding, detachTaskModelGroup, taskModelGroupSwitchBusy, switchTaskByModelGroup, resetDeferredModelGroupEffort, session?.remoteHostId, navigate, modelGroupsTaskDeviceId]);
  const rebuildClaudeSubscriptionSessionBeforeRetry = useCallback(
    async (reason: string | null | undefined): Promise<void> => {
      if (
        !sessionId ||
        session?.agentKind !== 'cc' ||
        reason !== CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON
      ) {
        return;
      }
      await makerApiFor(sessionId).closeSession(sessionId, { preserveWorkspace: true });
    },
    [session?.agentKind, sessionId],
  );
  useEffect(() => {
    if (syntheticContinuationPending && errorTailBannerHiddenFor !== null) {
      setErrorTailBannerHiddenFor(null);
    }
  }, [syntheticContinuationPending, errorTailBannerHiddenFor]);
  const continueAfterErrorRow = useCallback(async (row: ChatMessage) => {
    if (!sessionId || isHistoryRecoveryPending()) return;
    const rowKind = row.errorReason === APP_EXIT_INTERRUPTED_REASON ? 'interrupted' : 'error';
    invalidateHistoryRecoveryNavigation();
    setErrorTailBannerHiddenFor(row.clientId);
    try {
      const continued = await requestRecovery(async () => {
        await rebuildClaudeSubscriptionSessionBeforeRetry(rowKind === 'error' ? row.errorReason : null);
        await makerChatStore.sendUiTrigger(
          sessionId,
          rowKind === 'interrupted'
            ? CONTINUE_AFTER_APP_EXIT_PROMPT
            : CONTINUE_AFTER_ERROR_PROMPT,
        );
      });
      if (!continued) {
        setErrorTailBannerHiddenFor(null);
        return;
      }
      if (!remoteDeviceId) ackErrorAlertHandled(sessionId);
      await markCurrentUnreadFailedScheduleRun();
    } catch (err) {
      setErrorTailBannerHiddenFor(null);
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [
    invalidateHistoryRecoveryNavigation,
    isHistoryRecoveryPending,
    markCurrentUnreadFailedScheduleRun,
    rebuildClaudeSubscriptionSessionBeforeRetry,
    requestRecovery,
    sessionId,
  ]);
  const handleErrorTailContinue = useCallback(async () => {
    if (errorTailMsg) await continueAfterErrorRow(errorTailMsg);
  }, [continueAfterErrorRow, errorTailMsg]);
  const handleDismissedErrorRetry = useCallback(async () => {
    if (dismissedErrorTailMsg) await continueAfterErrorRow(dismissedErrorTailMsg);
  }, [continueAfterErrorRow, dismissedErrorTailMsg]);
  const handleErrorTailDismiss = useCallback(() => {
    if (!sessionId || !errorTailMsg) return;
    void markCurrentUnreadFailedScheduleRun().then((marked) => {
      if (!marked) return;
      return makerChatStore
        .dismissErrorTailMessage(sessionId, errorTailMsg.clientId)
        .then((persisted) => {
          if (persisted && remoteDeviceId) ackErrorAlertHandled(sessionId);
          return refreshPendingAlerts();
        });
    });
  }, [errorTailMsg, markCurrentUnreadFailedScheduleRun, remoteDeviceId, sessionId]);
  const [sessionInterruptAcked, setSessionInterruptAcked] = useState(false);
  const turnActiveDeviceId = remoteDeviceId ?? session?.deviceLinkDeviceId ?? null;
  useEffect(() => {
    setSessionInterruptAcked(false);
  }, [sessionId, turnActiveDeviceId, session?.interruptedTurnStartedAt]);
  useEffect(() => {
    if (syntheticContinuationPending && sessionInterruptAcked) {
      setSessionInterruptAcked(false);
    }
  }, [syntheticContinuationPending, sessionInterruptAcked]);
  const activeTurnStartedAt = session?.activeTurnStartedAt ?? null;
  const mainTurnActiveForSession = useSessionTurnActiveTruth({
    session,
    deviceId: turnActiveDeviceId,
    online: remoteConn === 'local' || remoteConn === 'connected',
  });
  useEffect(() => {
    if (agentStatus.isRunning || remoteTurnActive || mainTurnActiveForSession === true) setSessionInterruptAcked(true);
  }, [sessionId, agentStatus.isRunning, remoteTurnActive, mainTurnActiveForSession]);
  const interruptedFromSession = resolveSessionInterruptCandidate({
    acked: sessionInterruptAcked,
    remoteTurnActive,
    mainTurnActive: mainTurnActiveForSession,
    session,
  });
  const settledSubagentTurn = useMemo(() => {
    if (!subagentRunsLoaded || !historyLoaded || !session || session.id !== confirmedSessionId ||
      agentStatus.isRunning || remoteTurnActive || session.autoContinuePending) return undefined;
    if (interruptedFromSession && activeTurnStartedAt) return { interruptedSince: activeTurnStartedAt };
    const endedAt = session.lastTurnEndedAt;
    return endedAt && endedAt >= (activeTurnStartedAt ?? 0) ? { endedAt } : undefined;
  }, [subagentRunsLoaded, historyLoaded, session?.id, confirmedSessionId, agentStatus.isRunning,
    remoteTurnActive, session?.autoContinuePending, interruptedFromSession, activeTurnStartedAt, session?.lastTurnEndedAt]);
  const interruptedAwaitingAskClientId = useInterruptedAskClientId(
    interruptedFromSession && !turnActiveDeviceId ? sessionId : undefined,
  );
  useEffect(() => {
    if (sessionId && session && !interruptedFromSession && !hideRuntimeControls) refreshPendingAlerts();
  }, [sessionId, session, interruptedFromSession, hideRuntimeControls]);
  const prevSyntheticPendingRef = useRef<{ sessionId: string | undefined; pending: boolean }>({
    sessionId: undefined,
    pending: false,
  });
  const alertStillPresentRef = useRef(false);
  alertStillPresentRef.current = Boolean(errorTailMsg) || interruptedFromSession;
  useEffect(() => {
    const prev = prevSyntheticPendingRef.current;
    prevSyntheticPendingRef.current = { sessionId, pending: syntheticContinuationPending };
    if (prev.sessionId !== sessionId) return;
    const was = prev.pending;
    if (!was || syntheticContinuationPending) return;
    if (remoteDeviceId && sessionId && !alertStillPresentRef.current) {
      ackErrorAlertHandled(sessionId);
    }
    void refreshPendingAlerts();
  }, [syntheticContinuationPending, remoteDeviceId, sessionId]);
  const handleSessionInterruptContinue = useCallback(async () => {
    if (!sessionId) return;
    setSessionInterruptAcked(true);
    try {
      const continued = await requestRecovery(() => makerChatStore.sendUiTrigger(sessionId, CONTINUE_AFTER_APP_EXIT_PROMPT));
      if (!continued) {
        setSessionInterruptAcked(false);
        return;
      }
      if (!remoteDeviceId) ackErrorAlertHandled(sessionId);
      await markCurrentUnreadFailedScheduleRun();
    } catch (err) {
      setSessionInterruptAcked(false);
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [markCurrentUnreadFailedScheduleRun, remoteDeviceId, requestRecovery, sessionId]);
  const handleSessionInterruptDismiss = useCallback(() => {
    if (!sessionId) return;
    void markCurrentUnreadFailedScheduleRun().then((marked) => {
      if (!marked) return;
      setSessionInterruptAcked(true);
      return ackInterruptedTurnFor(sessionId)
        .then(() => {
          if (remoteDeviceId) ackErrorAlertHandled(sessionId);
        })
        .catch((err) => {
          setSessionInterruptAcked(false);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    });
  }, [markCurrentUnreadFailedScheduleRun, remoteDeviceId, sessionId]);
  const showRemoteConnectionNotice =
    remoteSync.suspectStall ||
    remoteSync.syncHalted ||
    remoteSync.appNotRunning ||
    remoteConn === 'reconnecting' ||
    remoteConn === 'identity-untrusted' ||
    remoteConn === 'host-offline' ||
    remoteConn === 'degraded' ||
    remoteLinkIssue?.kind === 'unstable';
  const remoteLoading = useRemoteSessionLoading({
    sessionId,
    remoteDeviceId,
    historyLoaded: historyLoaded || !!creationPreview,
    contentSyncing: !creationPreview && remoteSync.contentState === 'syncing',
    hasMessages: !!creationPreview || messages.length > 0 || pendingQueue.length > 0,
    connectionNotice: showRemoteConnectionNotice,
    hasTaskHeader: ownsRoute && !!session && !botChatIdentity,
  });
  const { contentState, contentConnection, recheckContent } = remoteSync;
  const reportReadThrough = useCallback((at: number, savedAt: number, finishedAt: number, shown?: ChatMessage) => {
    const confirmShown = () => {
      if (!sessionId || !remoteDeviceId || !shown || contentState === 'syncing') return false;
      if (contentConnection !== getRemoteResourcePeerEpoch(remoteDeviceId)) {
        recheckContent();
        return false;
      }
      const received = makerChatStore.getSnapshot(sessionId).messages.findLast((row) => row.clientId === shown.clientId);
      const pageReadAt = getRemoteHistoryView(sessionId)?.latestReadOkStartedAt() ?? 0;
      return !received || received.content === shown.content
        || pageReadAt > (makerChatStore.getLastInboundEventAt(sessionId) ?? 0);
    };
    onBotReadThrough?.(at, savedAt, finishedAt, remoteDeviceId && savedAt > finishedAt ? confirmShown : undefined);
  }, [contentConnection, contentState, onBotReadThrough, recheckContent, remoteDeviceId, sessionId]);
  useEffect(() => {
    if (!sessionId || !remoteDeviceId || !historyLoaded || !viewVisible) return undefined;
    setRemoteReceiptDisplayReady(sessionId, true);
    void makerChatStore.reconcileRemoteMessages(sessionId).catch(() => undefined);
    return () => setRemoteReceiptDisplayReady(sessionId, false);
  }, [historyLoaded, remoteDeviceId, sessionId, viewVisible]);
  const worktreePreparing =
    worktreeCreation?.status === 'creating' ||
    worktreeCreation?.status === 'handing-off-first-input' ||
    (worktreeCreation?.status === 'failed' && worktreeCreation.canRetry === true);

  const [remoteHandoffPreparingSessionIds, setRemoteHandoffPreparingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const remoteHandoffPreparing = !!sessionId && remoteHandoffPreparingSessionIds.has(sessionId);
  const setRemoteHandoffPreparing = useCallback((targetSessionId: string | null, preparing: boolean) => {
    if (!targetSessionId) return;
    setRemoteHandoffPreparingSessionIds((prev) => {
      if (prev.has(targetSessionId) === preparing) return prev;
      const next = new Set(prev);
      if (preparing) next.add(targetSessionId);
      else next.delete(targetSessionId);
      return next;
    });
  }, []);
  const sessionHandoffPreparing = worktreePreparing || remoteHandoffPreparing || !!creationPreview;

  useEffect(() => {
    if (!sessionId) return;
    setPluginSetupViewerState('expanded');
  }, [sessionId, setAskUserViewerState, setPluginSetupViewerState]);

  const getHelpCommandsSnapshot = useCallback(async (forceReload = false): Promise<UnifiedCommand[]> => {
    const cached = allCommandsSessionIdRef.current === session?.id ? allCommandsRef.current : [];
    if (!forceReload && cached.length > 0) return cached;
    const agentKind = dbToMakerAgentKind(session?.agentKind);
    const pluginEngineCommands = isPluginEngineKind(session?.agentKind);
    try {
      const commands = await loadAllCommands(
        agentKind,
        session?.workingDir,
        {
          skipAgentSkills: isRemoteSession,
          ...(pluginEngineCommands ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
          sessionId: session?.id,
          ...(forceReload ? { forceReload } : {}),
        },
        remoteDeviceId,
      );
      return allCommandsSessionIdRef.current === session?.id ? commands : [];
    } catch {
      return [];
    }
  }, [session?.id, session?.agentKind, session?.agentDeviceId, session?.workingDir, isRemoteSession, remoteDeviceId]);

  const insertHelpCard = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    const commands = await getHelpCommandsSnapshot();
    if (!isDataOwnerGenerationCurrent(owner)) return;
    insertSystemCard('help', {
      commands: commandsForHelpCard(commands),
    });
  }, [getHelpCommandsSnapshot, insertSystemCard]);

  const taskUpdatesRef = useRef(taskUpdates);
  useEffect(() => {
    taskUpdatesRef.current = taskUpdates;
  }, [taskUpdates]);

  useEffect(() => {
    if (!window.electronAPI?.maker?.onDesktopCommandTriggered) return;
    const unsub = window.electronAPI.maker.onDesktopCommandTriggered((payload) => {
      if (readOnly || !isDataOwnerPushCurrent(payload.ownerStamp)) return;
      if (payload.sessionId && payload.sessionId !== sessionId) return;
      if (payload.command === 'help') {
        void insertHelpCard();
        return;
      }
      if (payload.command === 'clear') {
        clearSession();
        return;
      }
      if (payload.command === 'side') {
        if (!sessionId || sideChatBlockedKey) {
          toast.info(t(sideChatBlockedKey ?? 'chat.sideChat.mainTaskOnly'));
          return;
        }
        void openSideChatTab(sessionId, { prompt: payload.args });
        return;
      }
      if (payload.command === 'cmd') {
        insertSystemCard('cmd', (payload.result ?? {}) as Record<string, unknown>);
        return;
      }
      if (payload.command === 'goal') {
        if (payload.error === 'goal-usage') {
          toast.warning(t('goal.toast.usage'));
        } else if (payload.error === 'goal-no-session') {
          toast.warning(t('goal.toast.noSession'));
        } else if (payload.error === 'goal-failed') {
          toast.error(t('goal.toast.failed'));
        } else if (payload.error === 'remote-unsupported') {
          toast.warning(t('commands.toast.remoteUnsupported'));
        } else if (payload.goalAction === 'set') {
          toast.success(t('goal.toast.set'));
        } else if (payload.goalAction === 'cleared') {
          toast.success(t('goal.toast.cleared'));
        }
        return;
      }
      if (payload.command === 'learn') {
        const feedback = resolveLearnDesktopCommandFeedback(payload);
        if (feedback?.kind === 'toast') {
          toast[feedback.level](t(feedback.i18nKey));
        } else if (feedback?.kind === 'insert-card') {
          insertSystemCard('learn', { runId: feedback.runId });
        }
        return;
      }
      if (payload.command === 'workflows') {
        if (!sessionId) return;
        const latest = findLatestWorkflowTask(taskUpdatesRef.current);
        void settleUserSidebarOpen(openBackgroundTasksTab(sessionId, latest ? { focusTaskId: latest.taskId } : {}));
        return;
      }
    });
    return unsub;
  }, [clearSession, insertHelpCard, insertSystemCard, readOnly, sessionId, session?.source, canNavigateSession, sideChatBlockedKey, navigate, t]);

  const [collabWorker, setCollabWorker] = useState<CollabWorkerKind>('codex');
  const [enableBusy, setEnableBusy] = useState(false);
  const [requestEnableOrcaMember] = useState(createOrcaEnableRequest);
  const [createWorkerOpen, setCreateWorkerOpen] = useState<boolean | 'single'>(false);
  const collabEnabled = isOrcaLeadSessionView;
  const showOrcaLeadIdentityBar = ownsRoute && collabEnabled;
  const leadAgentKind = normalizeOrcaDisplayAgentKind(session?.agentKind);
  const leadVendor = orcaVendorForAgentKind(leadAgentKind);
  const leadPluginIdentity = usePluginEngineIdentity(
    leadAgentKind === 'acp' ? session?.providerId : null,
    session?.agentDeviceId || remoteDeviceId || undefined,
  );
  const allBotProfiles = useBotProfiles();
  const leadCompanionId = session?.companion?.id ?? null;
  const leadCompanion = useMemo(
    () => (leadCompanionId ? allBotProfiles.find((bot) => bot.id === leadCompanionId) ?? null : null),
    [allBotProfiles, leadCompanionId],
  );
  const leadPaneLabel = leadCompanion
    ? t('orca.split.leadCompanionLabel', { name: leadCompanion.name })
    : t('orca.split.leadLabel', {
        agent: orcaAgentLabel(leadAgentKind, leadPluginIdentity.name),
      });
  const carriedSourceContext = useMemo(() => {
    const raw = (location.state as {
      carriedSourceContext?: { sessionId?: unknown; companionName?: unknown; messageCount?: unknown };
    } | null)?.carriedSourceContext;
    if (raw && typeof raw.sessionId === 'string' && raw.sessionId) {
      return {
        sessionId: raw.sessionId,
        companionName: typeof raw.companionName === 'string' ? raw.companionName : leadCompanion?.name ?? '',
        messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : 0,
      };
    }
    return sessionId ? (carriedCompanionCollabSourceByLead.get(sessionId) ?? null) : null;
  }, [leadCompanion?.name, location.state, sessionId]);
  const companionLaunchContext = useMemo(() => {
    if (!botChatIdentity) return null;
    const extractTiptapText = (node: { text?: string; content?: Array<{ text?: string; content?: unknown[] }> } | null | undefined): string => {
      if (!node) return '';
      if (typeof node.text === 'string') return node.text;
      if (!Array.isArray(node.content)) return '';
      return node.content
        .map((child) => extractTiptapText(child as { text?: string; content?: Array<{ text?: string; content?: unknown[] }> }))
        .filter(Boolean)
        .join('\n');
    };
    const conversationMessages = messages.filter(
      (msg) => (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && msg.content.trim().length > 0,
    );
    let latestTopic: string | null = null;
    for (let i = conversationMessages.length - 1; i >= 0; i -= 1) {
      const msg = conversationMessages[i];
      if (msg.role !== 'user') continue;
      const firstLine = msg.content
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine) {
        latestTopic = firstLine.replace(/\s+/g, ' ').slice(0, 48);
        break;
      }
    }
    const draftDoc = createWorkerOpen && composerDraftKey ? getComposerDraft(composerDraftKey)?.text : null;
    const initialDraft = extractTiptapText(draftDoc as { text?: string; content?: Array<{ text?: string; content?: unknown[] }> } | null).trim();
    return {
      companionName: botChatIdentity.name,
      messageCount: Math.min(conversationMessages.length, 10),
      latestTopic,
      initialDraft,
    };
  }, [botChatIdentity, composerDraftKey, createWorkerOpen, messages]);
  const collabSessionId = sessionId;
  const teamProgressViewId = useId();
  const {
    run: teamEnableRun,
    blockingRun: blockingTeamEnableRun,
    viewing: viewingTeamEnableRun,
    suppressPassiveReveal: suppressPassiveOrcaWorkersReveal,
  } = useOrcaTeamEnableRun(collabSessionId, teamProgressViewId, rightSidebarDeviceLinkDeviceId);
  const passiveOrcaWorkersRevealSessionRef = useRef<string | null>(null);
  const routeWorkerHint = useMemo(() => {
    const params = new URLSearchParams(location.search);
    const raw = params.get('worker');
    return {
      hasWorkerParam: params.has('worker'),
      workerSessionId: raw && raw !== 'new' ? raw : null,
    };
  }, [location.search]);
  const hasWorkerSearchJump = Boolean(
    searchJump?.sessionId && sessionId && searchJump.sessionId !== sessionId,
  );
  const hasExplicitOrcaWorkersReveal =
    routeWorkerHint.hasWorkerParam || !!orcaWorkersReveal || hasWorkerSearchJump;
  const rightSidebarCollapsedRecord = sessionId
    ? readPanelCollapsedRecord('right-tabs', { sessionId })
    : null;
  const shouldFirstFrameRevealOrcaWorkers = shouldRevealOrcaWorkersBeforeFirstPaint({
    collabEnabled,
    suppressPassiveReveal: suppressPassiveOrcaWorkersReveal,
    ownsRoute,
    isCompactRail,
    hasExplicitReveal: hasExplicitOrcaWorkersReveal,
    collapsedRecord: rightSidebarCollapsedRecord,
    hasSynchronousSessionIdentity: sessionFromList?.orcaRole === 'lead',
  });
  useEffect(() => {
    if (!ownsRoute || !collabEnabled || isCompactRail || !sessionId) return;
    const shouldRevealForMissingCollapsedRecord =
      passiveOrcaWorkersRevealSessionRef.current !== sessionId &&
      shouldRevealOrcaWorkersAfterPaint({
        collabEnabled,
        suppressPassiveReveal: suppressPassiveOrcaWorkersReveal,
        ownsRoute,
        isCompactRail,
        hasExplicitReveal: hasExplicitOrcaWorkersReveal,
        collapsedRecord: rightSidebarCollapsedRecord,
      });
    const shouldPassiveRevealWorkersTab =
      shouldFirstFrameRevealOrcaWorkers || shouldRevealForMissingCollapsedRecord;
    if (shouldPassiveRevealWorkersTab) {
      passiveOrcaWorkersRevealSessionRef.current = sessionId;
    }
    const shouldRevealWorkersTab = hasExplicitOrcaWorkersReveal || shouldPassiveRevealWorkersTab;
    if (suppressPassiveOrcaWorkersReveal && !shouldRevealWorkersTab) return;
    const focusWorkerSessionId = hasExplicitOrcaWorkersReveal
      ? routeWorkerHint.hasWorkerParam
        ? routeWorkerHint.workerSessionId
        : (orcaWorkersReveal?.focusWorkerSessionId ??
          (hasWorkerSearchJump ? (searchJump?.sessionId ?? null) : null))
      : null;
    const workerSearchJump =
      focusWorkerSessionId && searchJump?.sessionId === focusWorkerSessionId
        ? searchJump
        : undefined;
    let cancelled = false;
    let retryTimer: number | null = null;
    const clearConsumedIntent = () => {
      if (!routeWorkerHint.hasWorkerParam && !orcaWorkersReveal && !workerSearchJump) return;
      const params = new URLSearchParams(location.search);
      params.delete('worker');
      params.delete('workerAgent');
      clearRouteIntent(params.toString(), {
        orcaWorkersReveal: undefined,
        ...(workerSearchJump ? { searchJump: undefined } : {}),
      });
    };
    const runAction = async (attempt = 0): Promise<void> => {
      const routeResult = shouldRevealWorkersTab
        ? await revealOrcaWorkersTab(sessionId, {
            focusWorkerSessionId,
            ...(workerSearchJump ? { searchJump: workerSearchJump } : {}),
            ...(shouldFirstFrameRevealOrcaWorkers ? { animate: false } : {}),
          })
        : await ensureOrcaWorkersTab(sessionId).then(() => 'attached' as const);
      if (cancelled) return;
      if (routeResult === 'stale-context' && shouldRevealWorkersTab) {
        if (attempt >= 20) {
          log.warn('orca workers reveal context did not converge', { sessionId });
          return;
        }
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          void runAction(attempt + 1).catch((err) => {
            log.warn('ensure/reveal orca workers tab failed', err);
          });
        }, 50);
        return;
      }
      if (routeResult !== 'attached' && routeResult !== 'routed') return;
      clearConsumedIntent();
    };
    void runAction().catch((err) => {
      log.warn('ensure/reveal orca workers tab failed', err);
    });
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [
    clearRouteIntent,
    collabEnabled,
    hasExplicitOrcaWorkersReveal,
    hasWorkerSearchJump,
    isCompactRail,
    location.search,
    orcaWorkersReveal,
    ownsRoute,
    rightSidebarCollapsedRecord,
    routeWorkerHint.hasWorkerParam,
    routeWorkerHint.workerSessionId,
    searchJump,
    sessionId,
    shouldFirstFrameRevealOrcaWorkers,
    suppressPassiveOrcaWorkersReveal,
  ]);
  const collabWorkspaceKind = session?.workspaceKind;
  const collabEntry = resolveCollabEntryPolicy({
    workspaceKind: collabWorkspaceKind,
    workingDir: session?.workingDir,
    orcaRole: session?.orcaRole,
    orcaRemoteWorker: !!session?.orcaRemoteLead,
    remoteHostId: session?.remoteHostId,
    deviceLinkDeviceId: remoteDeviceId,
  });
  const canStartCollabFromBotChat = Boolean(
    botChatIdentity && !readOnly && !remoteDeviceId && !session?.remoteHostId,
  );
  const collabPolicyEligible =
    !orcaMode && (!botChatIdentity || canStartCollabFromBotChat) && collabEntry.eligible;
  const collabPolicy = useCollabProjectPolicy(session?.workingDir, collabPolicyEligible, {
    workspaceKind: collabWorkspaceKind,
    skipQuery: collabEntry.skipProjectQuery,
    deviceId: collabEntry.policyDeviceId ?? null,
  });
  const allowCollabToggle = !orcaMode && collabPolicyEligible;
  const collabProjectionLeadId = collabEnabled ? collabSessionId : undefined;
  useWorkerProjectionOwner(collabProjectionLeadId);
  const collabWorkerProjection = useWorkerProjection(collabProjectionLeadId);
  const showLeadTeamEntry = canShowOrcaLeadComposerTeam(session, rightSidebarDeviceLinkDeviceId,
    (isPrimarySessionView || (isOrcaMode && showRsbToggle)) && viewVisible
      && !readOnly && !remoteSessionUnavailable && !awaitingCreation
      && session?.id === collabSessionId);
  useEffect(() => {
    if (!collabProjectionLeadId) return;
    const activeWorker = collabWorkerProjection.workers[0];
    if (!activeWorker) return;
    const normalizedKind = normalizeDbAgentKind(activeWorker.agent);
    setCollabWorker(normalizedKind === 'cc' ? 'cc' : 'codex');
  }, [collabProjectionLeadId, collabWorkerProjection.workers]);

  const prevCollabEnabledRef = useRef<(CollabEnabledBaseline & {
    deviceId: string | undefined;
    ownerId: string | null;
    ownerGeneration: number;
  }) | null>(null);
  const knownCollabEnabled = session?.id === collabSessionId ? collabEnabled : null;
  const hasRemoteNonLeadProjection = !!remoteSessionFromList
    && remoteSessionFromList.deviceLinkDeviceId === remoteDeviceId && remoteSessionFromList.orcaRole !== 'lead';
  useEffect(() => {
    const previous = prevCollabEnabledRef.current;
    const { baseline, edge } = nextCollabEnabledEdge(
      previous,
      collabSessionId,
      knownCollabEnabled,
    );
    prevCollabEnabledRef.current = baseline === previous ? previous : baseline && {
      ...baseline, deviceId: remoteDeviceId, ownerId: dataOwnerId, ownerGeneration: dataOwnerGeneration,
    };
    if (!collabSessionId) return;
    if (knownCollabEnabled === false && isDataOwnerGenerationCurrent({ dataOwnerId, generation: dataOwnerGeneration })) {
      if (edge === 'disabled' && previous?.deviceId === remoteDeviceId
        && previous?.ownerId === dataOwnerId && previous?.ownerGeneration === dataOwnerGeneration) {
        orcaTeamEnableRuns.confirmTeamEnd(collabSessionId, remoteDeviceId);
      }
      if (remoteDeviceId && ownsRoute && hasRemoteNonLeadProjection) {
        orcaTeamEnableRuns.acknowledgeRemoteTeamEndProjection(collabSessionId, remoteDeviceId);
      }
    }
    if (!edge || isCompactRail) return;

    if (edge === 'enabled') {
      if (remoteDeviceId && (orcaTeamEnableRuns.tracksRemoteFirstEnable(collabSessionId, remoteDeviceId)
        || suppressPassiveOrcaWorkersReveal)) return;
      void revealOrcaWorkersTab(collabSessionId).catch((err) => {
        log.warn('revealOrcaWorkersTab after external enable failed', err);
      });
      return;
    }

    if (edge === 'disabled') {
      void closeOrcaWorkersTabAfterTeamEnd(collabSessionId).catch((err) => {
        log.warn('closeOrcaWorkersTabAfterTeamEnd failed', err);
      });
      if (isOrcaMode && ownsWindowRoute) {
        navigate(`/cc-agent/${collabSessionId}`, { replace: true });
      }
    }
  }, [collabSessionId, dataOwnerGeneration, dataOwnerId, hasRemoteNonLeadProjection, isCompactRail, isOrcaMode, knownCollabEnabled,
    navigate, ownsRoute, ownsWindowRoute, remoteDeviceId, suppressPassiveOrcaWorkersReveal]);

  const { requestStop: requestStopCollab } = useStopOrcaCollab({
    leadSessionId: collabSessionId,
    navigateOnSuccess: orcaMode && !isCompactRail,
  });

  const companionEnable = useMemo(() => botChatIdentity ? {
    botId: botChatIdentity.id,
    defaultContinueTask: t('orca.createWorker.companionDefaultContinueTask', { name: botChatIdentity.name }),
    fallbackTitle: t('orca.createWorker.companionLeadDefaultTitle', { name: botChatIdentity.name }),
    latestTopic: companionLaunchContext?.latestTopic,
    sourceSession: session,
  } : undefined, [botChatIdentity, companionLaunchContext?.latestTopic, session, t]);

  const finishOrcaEnabled = useCallback(async (
    form: CreateWorkerForm, createdLeadId: string, remoteProject = false, orcaDeviceId?: string,
  ) => {
    if (botChatIdentity) {
      sessionsStore.refreshInBackground('active', 'orca-companion-enabled');
      if (!isCompactRail) {
        void revealOrcaWorkersWithRetry({
          reveal: () => revealOrcaWorkersTab(createdLeadId),
        }).catch((err) => {
          log.warn('revealOrcaWorkersTab failed after companion collab launch', err);
        });
      }
      const carriedSource =
        collabSessionId && form.carrySourceContext !== false && companionLaunchContext && companionLaunchContext.messageCount > 0
          ? {
              sessionId: collabSessionId,
              companionName: botChatIdentity.name,
              messageCount: companionLaunchContext.messageCount,
            }
          : null;
      if (carriedSource) {
        rememberCarriedCompanionCollabSource(createdLeadId, carriedSource);
      }
      navigate(
        `/cc-agent/${createdLeadId}`,
        carriedSource ? { state: { carriedSourceContext: carriedSource } } : undefined,
      );
      return;
    }
    if (remoteProject) setCreateWorkerOpen(false);
    sessionsStore.refreshInBackground('active', 'orca-enabled');
    if (orcaDeviceId) await refreshRemoteDeviceSessions(orcaDeviceId);
  }, [botChatIdentity, collabSessionId, companionLaunchContext, isCompactRail, navigate]);

  useEffect(() => {
    if (canNavigateSession && paneFocused && viewVisible && collabSessionId) {
      orcaTeamEnableRuns.presentNewTaskRun(collabSessionId, teamProgressViewId);
    }
  }, [canNavigateSession, collabSessionId, paneFocused, teamEnableRun, teamProgressViewId, viewVisible]);

  const collabEnableEligible = allowCollabToggle && !enableBusy && !collabEnabled && !readOnly
    && session?.status === 'active' && session.id === collabSessionId;
  const remoteTeamDeviceId = resolveRemoteFirstTeamDevice({
    session, sessionId: collabSessionId, deviceId: remoteDeviceId,
    mappedDeviceId: localSessionFromList ? undefined : storeRemoteDeviceId, writeBlocked: remoteWritesBlocked,
    companionChat: !!botChatIdentity, hostClientMode: !!window.electronAPI?.hostClientMode,
  });
  const teamEnableEligible = collabEnableEligible && isOrcaTeamModeEnabled()
    && (remoteTeamDeviceId ? collabPolicy.enabled && !collabPolicy.loading && !collabPolicy.unavailable
      : !remoteDeviceId && !session?.deviceLinkDeviceId && !window.electronAPI?.hostClientMode);
  const mountedTeamLead = useRef(collabSessionId);
  mountedTeamLead.current = collabSessionId;
  useEffect(() => {
    mountedTeamLead.current = collabSessionId;
    return () => { mountedTeamLead.current = undefined; };
  }, [collabSessionId]);
  const enableTeamFirst = useCallback<OrcaTeamFirstRequest>(request =>
    requestEnableOrcaMember({ ...request, companion: companionEnable }), [companionEnable, requestEnableOrcaMember]);
  const visibleOrcaLead = viewVisible && paneFocused && !readOnly && !remoteWritesBlocked && !isCompactRail
    ? JSON.stringify([dataOwnerId, dataOwnerGeneration, remoteDeviceId, collabSessionId]) : null;
  const currentOrcaLead = useRef(visibleOrcaLead);
  useLayoutEffect(() => {
    currentOrcaLead.current = visibleOrcaLead;
    return () => { currentOrcaLead.current = null; };
  }, [visibleOrcaLead]);
  const openVerifiedRemoteTeam = async (leadId: string, deviceId: string) => {
    const owner = getDataOwnerGeneration();
    const isCurrent = () => visibleOrcaLead !== null && currentOrcaLead.current === visibleOrcaLead
      && owner.dataOwnerId === dataOwnerId && owner.generation === dataOwnerGeneration
      && isDataOwnerGenerationCurrent(owner) && leadId === collabSessionId
      && deviceId === remoteDeviceId && deviceId === getStickySessionDeviceId(leadId);
    if (!isCurrent()) return;
    try {
      await revealOrcaWorkersWithRetry({ reveal: () => isCurrent() ? revealOrcaWorkersTab(leadId) : Promise.resolve('stale-context') });
    } catch (error) {
      log.warn('Could not open the verified remote team', error);
    }
  };
  const onTeamFirstCreated = (result: { leadSessionId: string }, form: CreateWorkerForm) => {
    if (remoteDeviceId) {
      void openVerifiedRemoteTeam(result.leadSessionId, remoteDeviceId);
      return;
    }
    if (mountedTeamLead.current !== collabSessionId) {
      sessionsStore.refreshInBackground('active', 'orca-team-first-created-unmounted');
      return;
    }
    setCollabWorker(normalizeDbAgentKind(form.agent) === 'cc' ? 'cc' : 'codex');
    void finishOrcaEnabled(form, result.leadSessionId);
  };
  const openCollaborationDialog = () => {
    if (blockingTeamEnableRun) {
      orcaTeamEnableRuns.view(blockingTeamEnableRun, teamProgressViewId);
    } else {
      if (viewingTeamEnableRun) orcaTeamEnableRuns.background(teamProgressViewId);
      setCreateWorkerOpen(true);
    }
  };

  const requestEnableCollab = useCallback(
    async (form: CreateWorkerForm) => {
      if (!collabSessionId || enableBusy) return;
      const previousWorker = collabWorker;
      const orcaDeviceId = getStickySessionDeviceId(collabSessionId);
      const remoteProject = !!orcaDeviceId && hasWorkerProjectFields(form);
      const owner = getDataOwnerGeneration();
      const suggestionRequest = requestWorkerLabelSuggestions([form.role]);
      const suggestions = suggestionRequest ? await suggestionRequest : undefined;
      if (mountedTeamLead.current !== collabSessionId || !isDataOwnerGenerationCurrent(owner)) return;
      await submitSingleOrcaEnable({
        leadSessionId: collabSessionId,
        form,
        remoteProject,
        remoteDevice: Boolean(remoteDeviceId),
        t,
        enable: beforeRequest => requestEnableOrcaMember({
          leadSessionId: collabSessionId,
          deviceId: orcaDeviceId,
          form,
          label: createWorkerLabel(workerRoleForLabel(form.role, suggestions), []),
          companion: companionEnable,
        }, beforeRequest),
        revealWorkers: !isCompactRail && !companionEnable ? () => revealOrcaWorkersTab(collabSessionId) : undefined,
        closeWorkers: () => closeOrcaWorkersTabAfterTeamEnd(collabSessionId),
        setBusy: setEnableBusy,
        selectWorker: () => {
          const normalizedWorker = normalizeDbAgentKind(form.agent);
          setCollabWorker(normalizedWorker === 'cc' ? 'cc' : 'codex');
        },
        restoreWorker: () => setCollabWorker(previousWorker),
        closeDialog: () => setCreateWorkerOpen(false),
        onEnabled: createdLeadId => {
          if (botChatIdentity && composerDraftKey && companionLaunchContext?.initialDraft) {
            clearComposerDraftAndNotify(composerDraftKey, { reason: 'sent' });
          }
          return finishOrcaEnabled(form, createdLeadId, remoteProject, orcaDeviceId);
        },
      });
    },
    [botChatIdentity, collabSessionId, collabWorker, companionEnable, companionLaunchContext?.initialDraft, composerDraftKey, enableBusy, finishOrcaEnabled, isCompactRail, remoteDeviceId, requestEnableOrcaMember, t],
  );

  const refreshServerSession = useCallback(async () => {
    if (!sessionId) return;
    const refreshSequence = sessionRefreshSequenceRef.current;
    const requestSequence = refreshSequence.begin(sessionId);
    if (requestSequence === null) return;
    try {
      const refreshed = await sessionService.get(sessionId);
      if (refreshSequence.isLatest(sessionId, requestSequence)) {
        setServerSession(sessionSnapshotPatchBufferRef.current.merge(sessionId, refreshed));
      }
    } catch {
    }
  }, [sessionId]);

  const handleFolderPickerOpenChange = useCallback((open: boolean) => {
    setFolderPickerOpen(open);
    if (!open) {
      pendingSendRef.current?.resolveSubmission?.(false);
      pendingSendRef.current = null;
    }
  }, []);

  const handleModelDidChange = useCallback(
    (newModelId: string) => {
      noteSafetyRefusalModelSwitched(newModelId);
      refreshServerSession();
      const m = getModelById(newModelId, remoteDeviceId);
      if (sessionId) {
        makerChatStore.setContextWindow(sessionId, m?.contextWindow);
      }
      const supportsFast = resolveFastSupported({
        deviceId: remoteDeviceId,
        deviceProviders,
        localProviders,
        capabilities: sessionCaps,
        providerId: session?.providerId ?? null,
        modelId: newModelId,
        agentKind: dbToMakerAgentKind(session?.agentKind),
      });
      if (!supportsFast) {
        const currentFastMode = sessionId ? makerChatStore.getSnapshot(sessionId).fastMode : false;
        if (currentFastMode) {
          resetFastMode();
          toast.warning(t('ccAgent.layout.modelSwitchedFastModeOff'));
        }
      }
    },
    [
      sessionId,
      remoteDeviceId,
      deviceProviders,
      localProviders,
      sessionCaps,
      session?.providerId,
      session?.agentKind,
      resetFastMode,
      refreshServerSession,
      noteSafetyRefusalModelSwitched,
      t,
    ],
  );

  const handlePluginEngineModelSelect = useCallback(
    async (
      modelId: string,
      effort?: string,
      expectedRevision?: number,
      options?: PluginEngineSwitchOptions & { taskChoice?: true },
    ): Promise<boolean> => {
      if (!sessionId || !session?.providerId || !pluginEngineOnTaskComputer || readOnly || remoteWritesBlocked) return false;
      if (hasPendingAgentSendDispatch(sessionId) || (!options?.alreadyLocked && hasPendingAgentSwitchOperation(sessionId))) return false;
      const finish = options?.alreadyLocked ? undefined : beginAgentSwitchOperation(sessionId);
      try {
        const api = pluginEngineDeviceId ? makerApiForDevice(pluginEngineDeviceId) : makerApiFor(sessionId);
        const result = await api.setModel(
          sessionId,
          modelId,
          session.providerId,
          expectedRevision,
          {
            effort: (effort || null) as Effort | null,
            fastMode: options?.fastMode ?? resolvePluginEngineFastMode(pluginEngine, modelId, session.fastMode),
            ...(options?.taskChoice ? { taskChoice: true as const } : {}),
          },
        );
        if (result?.superseded) return false;
        options?.onSelectionApplied?.();
        noteSafetyRefusalModelSwitched(modelId);
        if (!pluginEngineDeviceId) void refreshServerSession();
        return true;
      } catch (err) {
        log.warn('plugin engine set-model failed', err);
        const message = modelSwitchErrorText(err, t, 'newChat.pluginEngines.modelChangeFailed');
        if (options?.onFailure) {
          options.onFailure(message);
        } else {
          toast.error(message);
        }
        return false;
      } finally {
        finish?.();
      }
    },
    [sessionId, session?.providerId, session?.fastMode, pluginEngine, pluginEngineOnTaskComputer, readOnly, remoteWritesBlocked,
      pluginEngineDeviceId, refreshServerSession, noteSafetyRefusalModelSwitched, t],
  );
  const handlePluginEngineSpeedSelect = useCallback(
    async (nextFastMode: FastMode): Promise<boolean> => {
      if (!sessionId || !pluginEngineOnTaskComputer || readOnly || remoteWritesBlocked) return false;
      if (hasPendingAgentSendDispatch(sessionId) || hasPendingAgentSwitchOperation(sessionId)) return false;
      const finish = beginAgentSwitchOperation(sessionId);
      try {
        const api = pluginEngineDeviceId ? makerApiForDevice(pluginEngineDeviceId) : makerApiFor(sessionId);
        await api.setFastMode(sessionId, nextFastMode);
        if (!pluginEngineDeviceId) void refreshServerSession();
        return true;
      } catch (err) {
        log.warn('plugin engine set-speed failed', err);
        toast.error(modelSwitchErrorText(err, t, 'newChat.pluginEngines.speedChangeFailed'));
        return false;
      } finally {
        finish();
      }
    },
    [sessionId, pluginEngineOnTaskComputer, readOnly, remoteWritesBlocked, pluginEngineDeviceId, refreshServerSession, t],
  );
  const handlePluginEngineEffortSelect = useCallback(
    (effort: PluginEngineEffort): Promise<boolean> =>
      handlePluginEngineModelSelect(
        session?.model || PLUGIN_ENGINE_DEFAULT_MODEL,
        effort,
        undefined,
        { taskChoice: true },
      ),
    [handlePluginEngineModelSelect, session?.model],
  );
  const byokBindingRemoved = (errorReason ?? errorTailMsg?.errorReason ?? dismissedErrorTailMsg?.errorReason)
    === ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON;
  const sharedPluginEngineDisplay = useMemo(
    () => (!pluginEngine && pluginEngineTask && isSharedTaskPeer(pluginEngineDeviceId)
      ? parseSessionPluginEngineDisplay(session?.pluginEngineDisplay)
      : null),
    [pluginEngine, pluginEngineTask, pluginEngineDeviceId, session?.pluginEngineDisplay],
  );
  const sharedRemoteModelDisplay = useMemo(
    () => (!pluginEngineTask && isSharedTaskPeer(pluginEngineDeviceId)
      ? parseSessionRemoteModelDisplay(session?.remoteModelDisplay)
      : null),
    [pluginEngineTask, pluginEngineDeviceId, session?.remoteModelDisplay],
  );
  const pluginEngineSessionPicker = useMemo<PluginEngineSessionPickerProps | undefined>(
    () => {
      if (!pluginEngineTask || !session) return undefined;
      const sharedGuestSession = isSharedTaskPeer(pluginEngineDeviceId);
      const isSharedAntigravity = !pluginEngine && sharedGuestSession
        && (sharedPluginEngineDisplay?.harnessBrand === 'antigravity' || isAntigravityProviderId(session.providerId));
      const fallbackEngineName = sharedPluginEngineDisplay?.engineName
        ?? (isSharedAntigravity ? GOOGLE_GEMINI_PROVIDER_NAME : null);
      const fallbackIconDataUrl = isSharedAntigravity
        ? GOOGLE_GEMINI_MARK_DATA_URL
        : (sharedPluginEngineDisplay?.iconDataUrl ?? null);
      return {
        providerId: session.providerId ?? '',
        agentDeviceId: sharedGuestSession ? null : (session.agentDeviceId ?? null),
        engine: pluginEngine,
        engineName: pluginEngine
          ? pluginEngineChoiceLabel(pluginEngine)
          : (fallbackEngineName ?? t('newChat.pluginEngines.genericName')),
        modelId: session.model || PLUGIN_ENGINE_DEFAULT_MODEL,
        ...(sharedPluginEngineDisplay?.modelName ? { modelName: sharedPluginEngineDisplay.modelName } : {}),
        ...(fallbackIconDataUrl ? { iconDataUrl: fallbackIconDataUrl } : {}),
        ...(sharedPluginEngineDisplay?.effort ? { resolvedEffort: sharedPluginEngineDisplay.effort } : {}),
        effort: session.effort,
        fastMode: session.fastMode ?? false,
        speedConfigurable: true,
        bindingRemoved: byokBindingRemoved,
        onSelectModel: (modelId, effort, fastMode, options) => handlePluginEngineModelSelect(
          modelId,
          effort,
          undefined,
          fastMode === undefined && !options?.onSelectionApplied
            ? undefined
            : {
                ...(fastMode === undefined ? {} : { fastMode }),
                ...(options?.onSelectionApplied ? { onSelectionApplied: options.onSelectionApplied } : {}),
              },
        ),
        onSelectEffort: handlePluginEngineEffortSelect,
        onSelectSpeed: handlePluginEngineSpeedSelect,
        readCatalogue: pluginEngineAgentDeviceId
          ? (pluginEngineAgentIsThisComputer ? undefined : refreshAgentPluginCatalogue)
          : refreshPluginEngineCatalogue,
        catalogueUnknown: pluginEngineAgentDeviceId
          ? agentDevicePluginEngines === null
          : !!pluginEngineDeviceId && remotePluginCatalogue.engines === null,
      };
    },
    [pluginEngineTask, session, pluginEngine, pluginEngineChoiceLabel, handlePluginEngineModelSelect, byokBindingRemoved,
      handlePluginEngineEffortSelect, handlePluginEngineSpeedSelect, refreshPluginEngineCatalogue,
      pluginEngineDeviceId, remotePluginCatalogue.engines, pluginEngineAgentDeviceId, pluginEngineAgentIsThisComputer,
      refreshAgentPluginCatalogue, agentDevicePluginEngines, sharedPluginEngineDisplay, t],
  );

  const runningSessionPluginEngineChoice = useMemo<PluginEnginesPickerProps['active']>(() => {
    if (!pluginEngineTask || !session?.providerId) return null;
    return {
      providerId: session.providerId,
      ...(pluginEngineAgentDeviceId ? { deviceId: pluginEngineAgentDeviceId } : {}),
      modelId: session.model || PLUGIN_ENGINE_DEFAULT_MODEL,
      ...(isPluginEngineEffort(session.effort) ? { effort: session.effort } : {}),
      ...(session.fastMode ? { fastMode: session.fastMode } : {}),
    };
  }, [session, pluginEngineTask, pluginEngineAgentDeviceId]);

  const activeSessionPluginEngineChoice = useMemo<PluginEnginesPickerProps['active']>(() => {
    if (!session) return null;
    const intentDeviceId = pluginEngineSwitchIntent
      ? (pluginEngineSwitchIntent.agentDeviceId === undefined ? (session.agentDeviceId ?? null) : pluginEngineSwitchIntent.agentDeviceId)
      : null;
    if (pluginEngineSwitchIntent?.providerId) {
      return {
        providerId: pluginEngineSwitchIntent.providerId,
        ...(intentDeviceId ? { deviceId: intentDeviceId } : {}),
        modelId: pluginEngineSwitchIntent.model,
        ...(isPluginEngineEffort(pluginEngineSwitchIntent.effort) ? { effort: pluginEngineSwitchIntent.effort } : {}),
        ...(pluginEngineSwitchIntent.fastMode ? { fastMode: pluginEngineSwitchIntent.fastMode } : {}),
      };
    }
    return agentSwitchIntent ? null : runningSessionPluginEngineChoice;
  }, [session, pluginEngineSwitchIntent, agentSwitchIntent, runningSessionPluginEngineChoice]);

  const handlePluginEngineSwitchSelect = useCallback(async (
    selection: PluginEngineSelection,
    options?: PluginEngineSwitchOptions,
  ): Promise<boolean> => {
    if (!sessionId || !session || !pluginEngineSwitchEligible || remoteWritesBlocked) {
      if (remoteWritesBlocked) options?.onFailure?.(t('ccAgent.remoteSession.actionsUnavailable'));
      return false;
    }
    if (hasPendingAgentSendDispatch(sessionId) || (!options?.alreadyLocked && hasPendingAgentSwitchOperation(sessionId))) return false;
    const finishSwitch = options?.alreadyLocked ? null : beginAgentSwitchOperation(sessionId);
    const targetEngine = switchablePluginEngines.find((item) => isSamePluginEngineChoice(item, selection));
    const resolvedEffort = resolvePluginEngineSessionSwitchEffort(
      selection,
      targetEngine,
      runningSessionPluginEngineChoice,
      activeSessionPluginEngineChoice,
    );
    const resolvedFastMode = resolvePluginEngineSessionSwitchFastMode(
      selection,
      targetEngine,
      runningSessionPluginEngineChoice,
      activeSessionPluginEngineChoice,
    );
    const switchTo = () => {
      const api = pluginEngineDeviceId ? makerApiForDevice(pluginEngineDeviceId) : makerApiFor(sessionId);
      return api.switchSessionAgent(
        sessionId, 'acp', selection.modelId, selection.providerId, resolvedEffort ?? '', resolvedFastMode,
        pluginEngineDeviceId && !selection.deviceId && !pluginEngineAgentDeviceId
          ? undefined : { agentDeviceId: selection.deviceId ?? null },
      );
    };
    try {
      if (pluginEngineTask && selection.providerId === session.providerId
        && (selection.deviceId ?? null) === (pluginEngineAgentDeviceId ?? null)) {
        let revision: number | undefined;
        if (makerChatStore.getAgentSwitchIntent(sessionId)) {
          const result = await switchTo();
          if (result.sameEngineSuperseded) return false;
          revision = result.sameEngineRevision;
          if (!pluginEngineDeviceId) makerChatStore.clearAgentSwitchIntent(sessionId);
        }
        return await handlePluginEngineModelSelect(selection.modelId, resolvedEffort, revision, { ...options, fastMode: resolvedFastMode, alreadyLocked: true });
      }
      const switchResult = await switchTo();
      if (switchResult.sameEngineSuperseded) return false;
      if (switchResult.deferred && switchResult.pendingSwitchRevision !== undefined) {
        options?.onSwitchStaged?.(switchResult.pendingSwitchRevision);
      } else if (switchResult.switched && !switchResult.deferred) {
        options?.onSelectionApplied?.();
      }
      noteSafetyRefusalModelSwitched(selection.modelId);
      if (makerChatStore.getSnapshot(sessionId).agentStatus.isRunning) {
        toast.success(t('newChat.chatInput.agentSwitch.deferred', {
          agent: targetEngine ? pluginEngineChoiceLabel(targetEngine) : t('newChat.pluginEngines.genericName'),
          model: targetEngine?.models.find((item) => item.id === selection.modelId)?.displayName
            ?? t('newChat.pluginEngines.defaultModel'),
        }), { duration: 4000 });
      }
      return true;
    } catch (err) {
      const reason = options?.onFailure || extractIpcError(err)
        ? modelSwitchErrorText(err, t, 'newChat.chatInput.agentSwitch.failed')
        : err instanceof Error && err.message ? err.message : t('newChat.chatInput.agentSwitch.failed');
      (options?.onFailure ?? toast.error)(reason);
      return false;
    } finally {
      finishSwitch?.();
    }
  }, [sessionId, session, pluginEngineSwitchEligible, remoteWritesBlocked, pluginEngineDeviceId,
    pluginEngineTask, runningSessionPluginEngineChoice, activeSessionPluginEngineChoice, pluginEngineAgentDeviceId, switchablePluginEngines,
    pluginEngineChoiceLabel, handlePluginEngineModelSelect, noteSafetyRefusalModelSwitched, t]);
  pluginEngineSwitchSelectRef.current = handlePluginEngineSwitchSelect;
  const hasLocalSessionPluginEnginesRef = useRef(false);
  hasLocalSessionPluginEnginesRef.current = localPluginEngines.length > 0;
  const readSessionPluginEngines = useCallback(() => {
    if (pluginEngineDeviceId) {
      refreshPluginEngineCatalogue?.();
      if (pluginEngineAgentDeviceId && !pluginEngineAgentIsThisComputer) refreshAgentPluginCatalogue();
      readDevicePluginEngines();
      return;
    }
    if (hasLocalSessionPluginEnginesRef.current) requestPluginEnginesRefresh();
    readDevicePluginEngines();
    if (pluginEngineAgentDeviceId && !pluginEngineAgentIsThisComputer && !activePluginEngineInDeviceList) {
      refreshAgentPluginCatalogue();
    }
  }, [pluginEngineDeviceId, refreshPluginEngineCatalogue, pluginEngineAgentDeviceId, pluginEngineAgentIsThisComputer,
    refreshAgentPluginCatalogue, readDevicePluginEngines, activePluginEngineInDeviceList]);
  const pluginEngineSwitchPicker = useMemo<PluginEnginesPickerProps | undefined>(() => {
    if (!pluginEngineSwitchEligible || !session
      || (!pluginEngineTask && !pluginEngineDeviceId && switchablePluginEngines.length === 0 && switchPluginEngineDevices.length === 0)) {
      return undefined;
    }
    return {
      engines: switchablePluginEngines,
      active: activeSessionPluginEngineChoice,
      running: runningSessionPluginEngineChoice,
      speedConfigurable: true,
      onSelect: handlePluginEngineSwitchSelect,
      onSelectSpeed: handlePluginEngineSpeedSelect,
      readCatalogue: readSessionPluginEngines,
    };
  }, [pluginEngineSwitchEligible, pluginEngineDeviceId, switchablePluginEngines, switchPluginEngineDevices.length,
    session, activeSessionPluginEngineChoice, runningSessionPluginEngineChoice, pluginEngineTask,
    handlePluginEngineSwitchSelect, handlePluginEngineSpeedSelect, readSessionPluginEngines]);

  const handleEffortDidChange = useCallback(
    (newEffort: Effort, sourceSessionId?: string, sourceRemoteDeviceId?: string) => {
      const targetSessionId = sourceSessionId ?? sessionId;
      const refreshSequence = sessionRefreshSequenceRef.current;
      if (!targetSessionId || !refreshSequence.isCurrentSession(targetSessionId)) return;
      if (sourceRemoteDeviceId || getSessionDeviceId(targetSessionId)) return;
      const patchBuffer = sessionSnapshotPatchBufferRef.current;
      patchBuffer.stage(targetSessionId, { effort: newEffort });
      const fullSnapshot = currentServerSessionRef.current;
      if (fullSnapshot) {
        refreshSequence.invalidate(targetSessionId);
        setServerSession((prev) =>
          patchBuffer.merge(targetSessionId, prev?.id === targetSessionId ? prev : fullSnapshot),
        );
      } else {
        bumpSessionPatchVersion((version) => version + 1);
        setServerSession((prev) =>
          prev?.id === targetSessionId ? patchBuffer.merge(targetSessionId, prev) : prev,
        );
      }
    },
    [sessionId],
  );

  const handlePermissionModeDidChange = useCallback(() => {
    refreshServerSession();
  }, [refreshServerSession]);

  const handleExtraDirsChange = useCallback(
    async (next: string[]) => {
      if (!sessionId) return;
      try {
        await applyDirectoryGrantUpdate({
          next,
          previous: session?.extraDirs ?? [],
          activate: (dirs) => makerApiFor(sessionId).setExtraDirs(sessionId, dirs),
          refresh: refreshServerSession,
        });
      } catch (err) {
        log.warn('extraDirs update failed', err);
        toast.error(t('ccAgent.layout.extraDirsSaveFailed'));
      }
    },
    [sessionId, session?.extraDirs, refreshServerSession, t],
  );

  const writableDirRemovalQueueRef = useRef<ReturnType<
    typeof createWritableDirRemovalQueue
  > | null>(null);
  const writableDirRemovalQueue = (writableDirRemovalQueueRef.current ??=
    createWritableDirRemovalQueue());
  const handleWritableDirsChange = useCallback(
    async (next: string[]) => {
      if (!sessionId) return;
      try {
        await writableDirRemovalQueue.update(sessionId, session?.writableDirs ?? [], (previous) =>
          applyDirectoryGrantUpdate({
            next,
            previous,
            activate: (dirs) => makerApiFor(sessionId).setWritableDirs(sessionId, dirs),
            refresh: refreshServerSession,
          }),
        );
      } catch (err) {
        log.warn('writableDirs update failed', err);
        toast.error(t('ccAgent.layout.extraDirsSaveFailed'));
        return;
      }
    },
    [sessionId, session?.writableDirs, refreshServerSession, t, writableDirRemovalQueue],
  );

  const handleWritableDirRemove = useCallback(
    async (path: string) => {
      if (!sessionId) return;
      try {
        await writableDirRemovalQueue.remove({
          sessionId,
          path,
          observed: session?.writableDirs ?? [],
          apply: (next, previous) =>
            applyDirectoryGrantUpdate({
              next,
              previous,
              activate: (dirs) => makerApiFor(sessionId).setWritableDirs(sessionId, dirs),
              refresh: refreshServerSession,
            }),
        });
      } catch (err) {
        log.warn('writableDirs removal failed', err);
        toast.error(t('ccAgent.layout.extraDirsSaveFailed'));
      }
    },
    [sessionId, session?.writableDirs, refreshServerSession, t, writableDirRemovalQueue],
  );

  const pendingIssueFilesRef = useRef<AttachedFile[] | undefined>(undefined);

  const preparePiRuntimeForDispatch = useCallback(async (
    workingDir: string | null | undefined = session?.workingDir,
    model = session?.model,
    effort = session?.effort,
    permissionMode = session?.permissionMode,
    pendingPiRoute?: { agentDeviceId?: string | null; nextInputChars: number },
  ) => {
    if (!sessionId || !workingDir || !model || !permissionMode
      || (!pendingPiRoute && dbToMakerAgentKind(session?.agentKind) !== 'pi')) return;
    const request = {
      ...buildCreateOptsForCurrentSession(sessionId, model, effort ?? '', permissionMode, workingDir),
      purpose: 'pi-skill-dispatch',
      ...(pendingPiRoute ? { pendingPiRoute } : {}),
    };
    try {
      const result = remoteDeviceId
        ? await prewarmSessionOnDevice(remoteDeviceId, sessionId, request)
        : await window.electronAPI.maker.prewarmSession?.(sessionId, request);
      const receipt = result as { piRuntimePrepared?: true; pendingRouteApplied?: true } | undefined;
      if (!receipt?.piRuntimePrepared || (pendingPiRoute && !receipt.pendingRouteApplied)) throw new Error(t('richAnswer.sendFailed'));
    } catch (error) {
      const detail = extractIpcError(error)?.message ?? (error instanceof Error ? error.message : String(error));
      toast.error(detail || t('richAnswer.sendFailed'));
      throw error;
    }
  }, [sessionId, session?.workingDir, session?.model, session?.effort,
    session?.permissionMode, session?.agentKind, remoteDeviceId, t]);

  const maybeDispatchDesktopSlashCommand = useCallback(
    async (
      message: string,
      files?: AttachedFile[],
      options?: {
        captureReviewAction?: (sourceSessionId: string) => string | null;
        onLocalClearResolved?: (localClear: boolean) => void;
        allowDesktopDispatch?: boolean;
        builtInSkillIntent?: BuiltInSkillDraftIntent;
        selectedSlashCommand?: UnifiedCommand;
        piRuntimeRetryDelaysMs?: readonly number[];
        workingDirOverride?: string;
        preparePiRuntime?: () => Promise<void>;
        pendingRoute?: NonNullable<typeof agentSwitchIntent>;
      },
    ): Promise<{ handled: boolean; accepted: boolean; message: string }> => {
      const agentKind = options?.pendingRoute?.target ?? dbToMakerAgentKind(session?.agentKind);
      if (options?.builtInSkillIntent) {
        const owner = getDataOwnerGeneration();
        const rewritten = await rewriteBuiltInSkillDraftForSend({
          message,
          intent: options.builtInSkillIntent,
          agentKind,
          workingDir: options.workingDirOverride ?? session?.workingDir,
          deviceId: remoteDeviceId,
          remoteHostId: session?.remoteHostId,
        });
        if (!isDataOwnerGenerationCurrent(owner)) return { handled: true, accepted: false, message };
        if (rewritten === null) {
          toast.error(t('settings.ghosts.page.creatorUnavailable'));
          return { handled: true, accepted: false, message };
        }
        return { handled: false, accepted: false, message: rewritten };
      }
      if (window.electronAPI?.hostClientMode && options?.selectedSlashCommand) {
        const name = matchWindowSlashCommandName(message);
        const owner = getDataOwnerGeneration();
        const commands = name ? await getHelpCommandsSnapshot(true) : [];
        const selected = name && findSelectedWindowCollision(name, options.selectedSlashCommand, commands);
        if (!selected || !isDataOwnerGenerationCurrent(owner)) {
          return { handled: true, accepted: false, message };
        }
        return { handled: false, accepted: false, message: rewriteAgentSkillInvocationForDispatch(message, selected) };
      }
      const slashMatch = message.match(/^\/(\S+)(?:\s+(.*))?$/s);
      const leading =
        !slashMatch && agentKind === 'pi' ? leadingSlashInvocation(message) : undefined;
      if (!slashMatch && !leading) return { handled: false, accepted: false, message };
      const cmdName = (slashMatch?.[1] ?? leading!.name).toLowerCase();
      if (!CINDY_MAKE_ENABLED && (cmdName === 'cindy-make' || cmdName === 'cindy-make-doctor')) {
        return { handled: true, accepted: false, message };
      }
      const args = slashMatch?.[2] ?? '';
      const allowDesktopDispatch = options?.allowDesktopDispatch ?? true;
      const workingDir = options?.workingDirOverride ?? session?.workingDir;
      const cached = allCommandsSessionIdRef.current === sessionId ? allCommandsRef.current : [];
      const review = cmdName === 'review' && allowDesktopDispatch && window.electronAPI?.hostClientMode && !remoteDeviceId && !isRemoteSession
        ? { owner: getDataOwnerGeneration(), page: reviewPageRef.current } : null;
      const commands = review
        ? !review.page.connected ? null : await loadAllCommands(agentKind, workingDir, { sessionId, requireReviewAvailability: true }).catch(() => null)
        : options?.pendingRoute
        ? await loadAllCommands(agentKind, workingDir, { skipAgentSkills: isRemoteSession, forceReload: true }, remoteDeviceId)
        : options?.workingDirOverride
        ? []
        : cached.length > 0
          ? cached
          : await getHelpCommandsSnapshot();
      if (!commands) {
        toast.error(t('hostConnection.keepDraft'));
        return { handled: true, accepted: false, message };
      }
      let runtimeCatalogSettled = false;
      let readTargetRuntime = !options?.pendingRoute;
      const reconcileParams = {
        agentKind,
        sessionId: session?.id,
        commandName: cmdName,
        commands,
        reload: () =>
          loadAllCommands(
            agentKind,
            workingDir,
            {
              skipAgentSkills: isRemoteSession,
              sessionId: readTargetRuntime ? session?.id : undefined,
              forceReload: true,
              onPiRuntimeStatus: status => { runtimeCatalogSettled = status === 'loaded'; },
            },
            remoteDeviceId,
          ),
      };
      const reconciled = options?.piRuntimeRetryDelaysMs
        ? await reconcilePiRuntimeCommandForSessionDispatch({
            ...reconcileParams,
            prepareMissing: Boolean(options.workingDirOverride),
            onCatalogUnavailable: () => {
              const detail = t('richAnswer.sendFailed');
              toast.error(detail);
              throw new Error(detail);
            },
            runtimeCatalogSettled: () => runtimeCatalogSettled,
            prepareRuntime: async () => {
              await (options.preparePiRuntime ?? (() => preparePiRuntimeForDispatch(workingDir)))();
              readTargetRuntime = true;
            },
            retryDelaysMs: options.piRuntimeRetryDelaysMs,
          })
        : await reconcilePiRuntimeCommandForDispatch(reconcileParams);
      if (review && (review.page !== reviewPageRef.current || !isDataOwnerGenerationCurrent(review.owner))) return { handled: true, accepted: false, message };
      if (!options?.pendingRoute && (review || reconciled.commands !== commands)
        && allCommandsSessionIdRef.current === sessionId) {
        allCommandsRef.current = reconciled.commands;
      }
      const hit = reconciled.command;
      if (hit?.kind !== 'desktop') {
        if (hit && cmdName === 'clear') options?.onLocalClearResolved?.(false);
        return {
          handled: false,
          accepted: false,
          message: rewriteAgentSkillInvocationForDispatch(message, hit),
        };
      }
      if (!slashMatch) return { handled: false, accepted: false, message };
      if (!allowDesktopDispatch) return { handled: false, accepted: false, message };
      if (files && files.length > 0 && !desktopCommandSupportsAttachments(hit.name)) {
        if (hit.name === 'clear') options?.onLocalClearResolved?.(false);
        toast.warning(t('commands.toast.attachmentsUnsupported', { command: hit.name }));
        return { handled: true, accepted: false, message };
      }
      if (hit.name === 'clear' && !remoteDeviceId && !isRemoteSession) {
        options?.onLocalClearResolved?.(true);
        const owner = { dataOwnerId, generation: dataOwnerGeneration };
        if (!sessionId || session?.id !== sessionId || readOnly || window.electronAPI?.hostClientMode
          || !isDataOwnerGenerationCurrent(owner) || getStickySessionDeviceId(sessionId)) {
          return { handled: true, accepted: false, message };
        }
        try {
          await makerChatStore.clearSession(sessionId);
          return { handled: true, accepted: isDataOwnerGenerationCurrent(owner), message };
        } catch {
          if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ipcError.INTERNAL'));
          return { handled: true, accepted: false, message };
        }
      }
      if (hit.name === 'side') {
        if (!sessionId || sideChatBlockedKey) {
          toast.info(t(sideChatBlockedKey ?? 'chat.sideChat.mainTaskOnly'));
          return { handled: true, accepted: false, message };
        }
        const accepted = await openSideChatTab(sessionId, {
          prompt: args,
          attachments: files,
        });
        return { handled: true, accepted, message };
      }
      if (hit.name === 'review') {
        if (!sessionId) return { handled: true, accepted: false, message };
        if (session?.remoteHostId) {
          toast.warning(t('review.toast.remoteUnsupported'));
          return { handled: true, accepted: false, message };
        }
        if (agentDeviceId) {
          toast.warning(t('review.toast.agentDeviceUnsupported'));
          return { handled: true, accepted: false, message };
        }
        const attachments = files?.length ? serializeAttachedFiles(files) : undefined;
        try {
          const captureReviewAction = rightSidebarDeviceLinkDeviceId === null ? options?.captureReviewAction : undefined;
          const reviewActionId = captureReviewAction?.(sessionId);
          if (captureReviewAction && !reviewActionId) return { handled: true, accepted: false, message };
          const request = {
            sourceSessionId: sessionId,
            ...(reviewActionId ? { reviewActionId } : {}),
            ...(args.trim() ? { focus: args.trim() } : {}),
            ...(attachments?.length ? { attachments } : {}),
          };
          await startReviewOnDevice(request, rightSidebarDeviceLinkDeviceId);
          return { handled: true, accepted: true, message };
        } catch (err) {
          const ipcError = extractIpcError(err);
          if (ipcError?.code === 'MUTATION_CANCELLED') return { handled: true, accepted: false, message };
          if (ipcError?.code === 'RESULT_UNKNOWN') {
            toast.info(t('review.toast.acceptanceUnconfirmed'));
            return { handled: true, accepted: false, message };
          }
          toast.error(
            ipcError
              ? t('review.toast.failed')
              : err instanceof Error
                ? err.message
                : t('review.toast.failed'),
          );
          return { handled: true, accepted: false, message };
        }
      }
      if (hit.name === 'issue') {
        pendingIssueFilesRef.current = files && files.length > 0 ? files : undefined;
      }
      const dispatchResult = await dispatchCommand(hit, {
        ...(sessionId ? { sessionId } : {}),
        ...(workingDir ? { workingDir } : {}),
        ...(args ? { args } : {}),
        ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}),
        ...(session?.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      });
      if (dispatchResult?.outcome === 'handled-locally' && !dispatchResult.accepted) {
        if (hit.name === 'issue') pendingIssueFilesRef.current = undefined;
        if (dispatchResult.threw) {
          const ipcError = extractIpcError(dispatchResult.error);
          if (ipcError?.code !== 'OWNER_CHANGED') {
            toast.error(
              ipcError?.code === 'INVALID_PARAMS'
                ? t('ipcError.INVALID_PARAMS')
                : t('ipcError.INTERNAL'),
            );
          }
        }
        return { handled: true, accepted: false, message };
      }
      return { handled: true, accepted: true, message };
    },
    [
      preparePiRuntimeForDispatch,
      getHelpCommandsSnapshot,
      dataOwnerId,
      dataOwnerGeneration,
      readOnly,
      isRemoteSession,
      agentDeviceId,
      session?.agentKind,
      session?.remoteHostId,
      session?.id,
      session?.workingDir,
      sessionId,
      remoteDeviceId,
      rightSidebarDeviceLinkDeviceId,
      canNavigateSession,
      session?.source,
      sideChatBlockedKey,
      navigate,
      t,
    ],
  );

  const submitQueueComposerEdit = useCallback(
    async (clientId: string, content: SerializedComposerContent, files: AttachedFile[]) => {
      const edit = activeQueueComposerEdit;
      if (
        !edit ||
        edit.clientId !== clientId ||
        queueComposerEditSavingRef.current ||
        isQueueComposerEditSaving(edit)
      ) {
        return false;
      }
      setQueueComposerEditSaving(edit, true);
      queueComposerEditSavingRef.current = true;
      let rowDisappeared = false;
      let updateSucceeded = false;
      try {
        const slashDispatch = await maybeDispatchDesktopSlashCommand(content.text, files, {
          allowDesktopDispatch: false,
          piRuntimeRetryDelaysMs: PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
        });
        const contentForSave = rebaseQueueComposerEditContentAfterSlashCommandRewrite(
          content,
          slashDispatch.message,
        );
        const updated = await updateQueueItemContent(clientId, {
          confirmAttachmentEdit: async associations => (await confirmSessionAction({
            title: t('newChat.pendingQueue.confirmAttachmentEdit'),
            description: associations.length
              ? [t('newChat.pendingQueue.checkAttachmentGroups'), ...associations].join('\n\n')
              : t('newChat.pendingQueue.attachToWholeEdit'),
            confirmText: t('common.save'),
            textClassName: 'whitespace-pre-wrap break-words',
          })) && isCurrentQueueComposerEdit(edit),
          content: contentForSave,
          files,
          ...(hasComposerVoiceDictation(edit.draftKey) ? { voiceDictation: true } : {}),
        });
        if (!updated) {
          rowDisappeared = !makerChatStore
            .getSnapshot(edit.sessionId)
            .pendingQueue.some((entry) => entry.clientId === clientId);
          return false;
        }
        updateSucceeded = true;
        clearComposerDraftAndNotify(edit.draftKey, { reason: 'sent' });
        completeQueueComposerEditSession(edit);
        if (!isCurrentQueueComposerEdit(edit)) return true;
        attachmentState.clearFiles();
        queueComposerEditRef.current = null;
        return true;
      } finally {
        queueComposerEditSavingRef.current = false;
        setQueueComposerEditSaving(edit, false);
        if (!updateSucceeded && rowDisappeared) {
          queueMicrotask(() => {
            if (isCurrentQueueComposerEdit(edit)) {
              cancelQueueComposerEdit();
              return;
            }
            discardQueueComposerEditSession(edit.sessionId, {
              expectedEdit: edit,
              extraFiles: files,
              releaseLock: true,
              ignoreSaving: true,
            });
          });
        }
      }
    },
    [
      confirmSessionAction,
      t,
      activeQueueComposerEdit,
      attachmentState,
      cancelQueueComposerEdit,
      isCurrentQueueComposerEdit,
      maybeDispatchDesktopSlashCommand,
      updateQueueItemContent,
    ],
  );

  const handleWorkingDirChange = useCallback(
    (newDir: string | null) => {
      refreshServerSession();

      const pending = pendingSendRef.current;
      if (!newDir || !pending) return;
      pendingSendRef.current = null;
      void (async () => {
        try {
          const slashDispatch = pending.literalText
            ? { handled: false, accepted: false, message: pending.message }
            : await maybeDispatchDesktopSlashCommand(
                pending.message,
                pending.files,
                {
                  piRuntimeRetryDelaysMs: PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
                  workingDirOverride: newDir,
                  builtInSkillIntent: pending.builtInSkillIntent,
                  pendingRoute: pending.deliveryMode !== 'steer' ? agentSwitchIntent ?? undefined : undefined,
                  preparePiRuntime: async () => {
                    if (sessionId && session?.status === 'archived') {
                      await sessionService.setStatus(sessionId, 'active', remoteDeviceId
                        ? { kind: 'device-link', deviceId: remoteDeviceId } : { kind: 'local' });
                      emitRefresh();
                    }
                    await preparePiRuntimeForDispatch(newDir, pending.model, pending.effort, pending.permissionMode,
                      pending.deliveryMode !== 'steer' && agentSwitchIntent?.target === 'pi'
                        ? { agentDeviceId: agentSwitchIntent.agentDeviceId, nextInputChars: pending.message.length + 'skill:'.length }
                        : undefined);
                  },
                },
              );
          if (slashDispatch.handled) {
            pending.resolveSubmission?.(slashDispatch.accepted);
            if (slashDispatch.accepted) {
              pending.onDeferredAccepted?.();
              const resumedSessionId = sessionId;
              if (resumedSessionId) {
                requestFollowLatest(
                  resumedSessionId,
                  readSendFollowCancelGeneration(resumedSessionId),
                );
                void dispatchDeferredUiAssignment(resumedSessionId, undefined, {
                  waitForLeadHistory: false,
                }).catch((err) => {
                  log.error('recover deferred Worker assignment after slash command failed', err);
                  toast.error(t('newChat.collaboration.assignmentFailed'));
                });
              }
            }
            return;
          }

          const pendingAgentReferences = pending.agentReferences
            ? rebaseInlineRangesAfterSlashCommandRewrite(
                pending.agentReferences,
                pending.message,
                slashDispatch.message,
              )
            : undefined;
          const pendingPastedTextRanges = pending.pastedTextRanges
            ? rebaseInlineRangesAfterSlashCommandRewrite(
                pending.pastedTextRanges,
                pending.message,
                slashDispatch.message,
              )
            : undefined;
          const pendingSlashCommandRanges =
            pending.slashCommandRanges !== undefined
              ? rebaseInlineRangesAfterSlashCommandRewrite(
                  pending.slashCommandRanges,
                  pending.message,
                  slashDispatch.message,
                )
              : undefined;
          const dispatch = pending.deliveryMode === 'steer' ? steerMessage : sendMessage;
          const followStartGeneration = readSendFollowCancelGeneration(sessionId);
          requestFollowLatest(sessionId, followStartGeneration);
          const accepted = await dispatch(
            slashDispatch.message,
            pending.model,
            pending.effort,
            pending.permissionMode,
            newDir,
            pending.files,
            pending.mentions,
            pending.quotesEncoded ||
              pending.voiceDictation ||
              pending.vendorOptions !== undefined ||
              pendingAgentReferences?.length ||
              pendingPastedTextRanges?.length ||
              pendingSlashCommandRanges !== undefined ||
              pending.onRemoteOptimisticFailure !== undefined ||
              pending.onDeferredAccepted !== undefined
              ? {
                  ...(pending.vendorOptions ? { vendorOptions: pending.vendorOptions } : {}),
                  ...(pending.quotesEncoded ? { quotesEncoded: true } : {}),
                  ...(pending.voiceDictation ? { voiceDictation: true } : {}),
                  ...(pendingAgentReferences?.length
                    ? { agentReferences: pendingAgentReferences }
                    : {}),
                  ...(pendingPastedTextRanges?.length
                    ? { pastedTextRanges: pendingPastedTextRanges }
                    : {}),
                  ...(pendingSlashCommandRanges !== undefined
                    ? { slashCommandRanges: pendingSlashCommandRanges }
                    : {}),
                  ...(pending.onRemoteOptimisticFailure
                    ? { onRemoteOptimisticFailure: pending.onRemoteOptimisticFailure }
                    : {}),
                  ...(pending.onDeferredAccepted
                    ? { onDeferredAccepted: pending.onDeferredAccepted }
                    : {}),
                }
              : undefined,
          );
          pending.resolveSubmission?.(accepted);
          if (accepted) {
            pending.onDeferredAccepted?.();
            const resumedSessionId = sessionId;
            if (resumedSessionId) {
              void dispatchDeferredUiAssignment(resumedSessionId, undefined).catch((err) => {
                log.error('recover deferred Worker assignment after user message failed', err);
                toast.error(t('newChat.collaboration.assignmentFailed'));
              });
            }
          }
        } catch (error) {
          pending.resolveSubmission?.(false);
          log.warn(
            'pending send after working directory selection failed:',
            error instanceof Error ? error.message : String(error),
          );
        }
      })();
    },
    [
      maybeDispatchDesktopSlashCommand,
      preparePiRuntimeForDispatch,
      refreshServerSession,
      remoteDeviceId,
      agentSwitchIntent,
      session?.status,
      session?.agentKind,
      session?.orcaRole,
      sessionId,
      requestFollowLatest,
      sendMessage,
      steerMessage,
    ],
  );

  const maybeShowContextUsage = useCallback(
    async (message: string): Promise<boolean> => {
      if (!/^\/context\s*$/i.test(message.trim())) return false;
      if (!sessionId) {
        insertSystemCard('context', { usage: null });
        return true;
      }
      if (session?.agentKind === 'codex') {
        insertSystemCard('context', {
          usage: null,
          error: t('chat.systemCard.context.unsupportedAgent', { agent: 'Codex' }),
        });
        return true;
      }
      if (isPluginEngineKind(session?.agentKind)) {
        const snapshotWindow = agentStatus.contextWindow;
        const snapshotTokens = agentStatus.contextTokens;
        const cardClientId = insertSystemCard('context', { usage: undefined });
        if (!cardClientId) return true;
        void makerApiFor(sessionId)
          .getContextUsage(sessionId, undefined)
          .then((usage) => {
            updateSystemCardData(cardClientId, {
              usage: pluginContextUsage(usage, snapshotTokens, snapshotWindow, session?.model ?? ''),
            });
          })
          .catch(() => {
            const usage = pluginContextUsage(null, snapshotTokens, snapshotWindow, session?.model ?? '');
            if (usage) {
              updateSystemCardData(cardClientId, { usage });
              return;
            }
            updateSystemCardData(cardClientId, {
              usage: null,
              error: t('chat.systemCard.context.unsupportedAgent', {
                agent: pluginEngine?.name ?? t('newChat.pluginEngines.genericName'),
              }),
            });
          });
        return true;
      }
      const createOpts = session?.workingDir
        ? {
            agentKind: session.agentKind === 'pi' ? ('pi' as const) : ('claude-code' as const),
            workingDir: session.workingDir,
            model: session.model,
            orcaRole: session.orcaRole ?? null,
            effort: session.effort,
            fastMode,
            permissionMode: session.permissionMode,
            userPrompt: getUserPrompt(),
            ...(remoteDeviceId ? {} : { makerMemoryEnabled: getMakerMemoryEnabled() }),
            extraDirs: session.extraDirs ?? [],
            writableDirs: session.writableDirs ?? [],
            displayReasoning: 'summarized' as const,
            ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
            ...(session.sdkSessionId ? { resumeSessionId: session.sdkSessionId } : {}),
          }
        : undefined;
      const cardClientId = insertSystemCard('context', { usage: undefined });
      if (!cardClientId) return true;
      void makerApiFor(sessionId)
        .getContextUsage(sessionId, createOpts)
        .then((usage) => {
          updateSystemCardData(cardClientId, { usage });
        })
        .catch((err) => {
          const ipcError = extractIpcError(err);
          const remoteAppNotRunning = remoteAppNotRunningI18nKey(err);
          updateSystemCardData(cardClientId, {
            usage: null,
            error: remoteAppNotRunning ? t(remoteAppNotRunning) : ipcError?.message || (err instanceof Error ? err.message : String(err)),
          });
        });
      return true;
    },
    [agentStatus.contextTokens, agentStatus.contextWindow, fastMode, insertSystemCard, remoteDeviceId, session, sessionId, t, updateSystemCardData, pluginEngine?.name],
  );

  type DeferredCreationSend = {
    message: string;
    model: string;
    effort: Effort;
    permissionMode: PermissionMode;
    files?: AttachedFile[];
    mentions?: MentionedResource[];
    opts?: {
      deliveryMode?: MessageDeliveryMode;
      providerId?: string | null;
      baselineRecovery?: boolean;
      managedSourceRecovery?: boolean;
      literalText?: boolean;
      independent?: boolean;
      beforeEnqueue?: () => Promise<boolean>;
      onInputCreated?: (clientId: string) => void;
      builtInSkillIntent?: BuiltInSkillDraftIntent;
      quotesEncoded?: boolean;
      agentReferences?: AgentInputReference[];
      voiceDictation?: boolean;
      pastedTextRanges?: PastedTextRange[];
      slashCommandRanges?: SlashCommandRange[];
      onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
      onDeferredAccepted?: () => void;
      annotationBurnFailure?: 'abort';
      firstMessageIdentity?: { clientId: string; createdAt: string };
    };
    optimisticMessage: ChatMessage;
    restoreDraft: () => void;
  };
  const [deferredCreationSend, setDeferredCreationSend] = useState<DeferredCreationSend | null>(null);
  const deferredCreationSendRef = useRef<DeferredCreationSend | null>(null);
  const deferredCreationSendDispatchingRef = useRef(false);
  const typedWhileAwaitingCreationRef = useRef(false);

  useSessionDwellPrewarm({
    sessionId: confirmedSessionId,
    session,
    remoteDeviceId,
    viewVisible,
    paneFocused,
    readOnly,
    cindyMakeInputLocked,
    worktreePreparing,
    awaitingCreation,
  });

  const handleComposerTyping = useCallback(() => {
    if (readOnly || cindyMakeInputLocked || worktreePreparing) return;
    if (awaitingCreation) {
      typedWhileAwaitingCreationRef.current = true;
      return;
    }
    if (!confirmedSessionId || !session?.workingDir) return;
    makerChatStore.prewarmSession(
      confirmedSessionId,
      session.model,
      session.effort,
      session.permissionMode,
      session.workingDir,
    );
  }, [awaitingCreation, cindyMakeInputLocked, confirmedSessionId, readOnly, session, worktreePreparing]);

  useEffect(() => {
    if (awaitingCreation || worktreePreparing || !confirmedSessionId || !session?.workingDir || readOnly || cindyMakeInputLocked) return;
    if (!typedWhileAwaitingCreationRef.current || deferredCreationSendRef.current) return;
    typedWhileAwaitingCreationRef.current = false;
    makerChatStore.prewarmSession(
      confirmedSessionId,
      session.model,
      session.effort,
      session.permissionMode,
      session.workingDir,
    );
  }, [awaitingCreation, cindyMakeInputLocked, confirmedSessionId, readOnly, session, worktreePreparing]);

  const handleSend = useCallback(
    async (
      message: string,
      model: string,
      effort: Effort,
      permissionMode: PermissionMode,
      files?: AttachedFile[],
      mentions?: MentionedResource[],
      opts?: {
        deliveryMode?: MessageDeliveryMode;
        providerId?: string | null;
        baselineRecovery?: boolean;
        managedSourceRecovery?: boolean;
        literalText?: boolean;
        independent?: boolean;
        onRemoteAccepted?: () => void;
        onRemoteCleared?: (delivered: boolean) => void;
        onRemoteInputRejected?: () => void;
        beforeEnqueue?: () => Promise<boolean>;
        onInputCreated?: (clientId: string) => void;
        builtInSkillIntent?: BuiltInSkillDraftIntent;
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        voiceDictation?: boolean;
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
        onDeferredAccepted?: () => void;
        onLocalClearResolved?: (localClear: boolean) => void;
        annotationBurnFailure?: 'abort';
        selectedSlashCommand?: UnifiedCommand;
        captureReviewAction?: (sourceSessionId: string) => string | null;
        firstMessageIdentity?: { clientId: string; createdAt: string };
      },
    ) => {
      if (readOnly) return false;
      if (sessionHandoffPreparing) return false;
      if (cindyMakeInputLocked) return false;
      if (creationFailed) return false;
      if (awaitingSessionCreation) {
        if (remoteDeviceId && sessionId && hasPendingRemoteCreation(sessionId)) {
          const pendingWorkingDir =
            session?.workingDir ?? remoteProjectsStore.getCreationPreview(sessionId)?.row.workingDir ?? '';
          const accepted = await sendMessage(
            message,
            model,
            effort,
            permissionMode,
            pendingWorkingDir,
            files,
            mentions,
            opts,
          );
          if (accepted) {
            typedWhileAwaitingCreationRef.current = false;
            opts?.onDeferredAccepted?.();
          }
          return accepted;
        }
        if (deferredCreationSendRef.current || onPendingSendStateChange?.(true) === false) return false;
        const owner = getDataOwnerGeneration();
        const nowIso = new Date().toISOString();
        const attachmentPayload = buildUserMessageAttachmentPayload(files, remoteDeviceId);
        const optimisticMessage: ChatMessage = {
          clientId: crypto.randomUUID(),
          role: 'user',
          content: message,
          createdAt: nowIso,
          isPendingPersist: true,
          ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
          ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
          ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
          ...(opts?.slashCommandRanges !== undefined ? { slashCommandRanges: opts.slashCommandRanges } : {}),
          ...(attachmentPayload.imageAttachments?.length ? { images: attachmentPayload.imageAttachments } : {}),
          ...(attachmentPayload.fileAttachments?.length ? { files: attachmentPayload.fileAttachments } : {}),
        };
        const queued: DeferredCreationSend = {
          message,
          model,
          effort,
          permissionMode,
          files,
          mentions,
          opts,
          optimisticMessage,
          restoreDraft: () => {
            if (!isDataOwnerGenerationCurrent(owner) || !composerDraftKey
              || onPendingSendStateChange?.(false) === false) return;
            restoreRemoteOptimisticDraft(composerDraftKey, {
              clientId: optimisticMessage.clientId,
              text: plainTextToTiptapDoc(message),
              builtInSkillIntent: opts?.builtInSkillIntent,
              attachments: files ?? [],
              browserComments: [],
            });
          },
        };
        deferredCreationSendRef.current = queued;
        typedWhileAwaitingCreationRef.current = false;
        setDeferredCreationSend(queued);
        return true;
      }
      invalidateHistoryRecoveryNavigation();
      const deliveryMode = opts?.deliveryMode ?? 'queue';
      const originalMessage = message;
      const clientCommand = window.electronAPI?.hostClientMode && !opts?.literalText
        ? matchWindowSlashCommandName(message) : null;
      let selectedAgentCommand: UnifiedCommand | undefined;
      const selection = opts?.selectedSlashCommand;
      const selectedCollision = selection && selection.kind !== 'desktop' &&
        selection.name.toLowerCase() === clientCommand ? selection : undefined;
      if (clientCommand && (clientCommand === 'help' || selectedCollision)) {
        const owner = getDataOwnerGeneration();
        const commands = await getHelpCommandsSnapshot(!!selectedCollision);
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        selectedAgentCommand = findSelectedWindowCollision(clientCommand, selectedCollision, commands);
        if (clientCommand === 'help' && !selectedAgentCommand) {
          if (files && files.length > 0 && !desktopCommandSupportsAttachments('help')) {
            toast.warning(t('commands.toast.attachmentsUnsupported', { command: 'help' }));
            return false;
          }
          insertSystemCard('help', { commands: commandsForHelpCard(commands) });
          const ready = commands.some((command) => command.kind === 'desktop' && command.name === 'help');
          if (ready) opts?.onDeferredAccepted?.();
          return ready;
        }
      }
      const navigationCommandName =
        !opts?.literalText && !selectedAgentCommand ? matchNavigationCommandName(message) : null;
      if (
        navigationCommandName &&
        files &&
        files.length > 0 &&
        !desktopCommandSupportsAttachments(navigationCommandName)
      ) {
        toast.warning(t('commands.toast.attachmentsUnsupported', { command: navigationCommandName }));
        return false;
      }
      const navigationRequestVersion = navigationCommandName
        ? ++sessionNavigationVersionRef.current
        : null;
      if (
        !opts?.literalText && !selectedAgentCommand &&
        (await tryHandleNavigationCommand(message, {
          navigate,
          t,
          allowNavigation: canNavigateSession,
          onSessionNavigate: navigationMode === 'split-pane' ? onSessionNavigate : undefined,
          isNavigationCurrent:
            navigationRequestVersion === null
              ? undefined
              : () => sessionNavigationVersionRef.current === navigationRequestVersion,
        }))
      ) {
        return;
      }

      if (!opts?.literalText && deliveryMode !== 'steer' && /^\/context\s*$/i.test(message.trim())) {
        if (files && files.length > 0 && !desktopCommandSupportsAttachments('context')) {
          toast.warning(t('commands.toast.attachmentsUnsupported', { command: 'context' }));
          return false;
        }
        if (await maybeShowContextUsage(message)) {
          return;
        }
      }

      const acpCompactMatch =
        pluginEngineTask && !opts?.literalText && deliveryMode !== 'steer' && compactChannelRef.current === 'compact-session'
          ? message.trim().match(/^\/compact(?:\s+(.*))?$/s)
          : null;
      if (acpCompactMatch) {
        if (!sessionId || isRunningRef.current) {
          toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
          return false;
        }
        const instructions = acpCompactMatch[1]?.trim();
        try {
          const result = await makerApiForSticky(sessionId).compactSession(
            sessionId,
            instructions || undefined,
          );
          if (result?.noop) toast.info(t('ccAgent.sidebar.sessionMenu.compactNothing'));
          else if (result) toast.success(t('ccAgent.sidebar.sessionMenu.compactSuccess'));
          else toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
          return !!result;
        } catch (err) {
          log.warn('ACP /compact failed', err);
          toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
          return false;
        }
      }

      const botNewMatch =
        !opts?.literalText && deliveryMode !== 'steer' && sessionRef.current?.source === 'bot'
          ? message.match(/^\/new(?:\s+(.*))?$/s)
          : null;
      if (botNewMatch) {
        const instructions = botNewMatch[1]?.trim();
        if (realAgentKind === 'claude-code') {
          message = `/compact${instructions ? ` ${instructions}` : ''}`;
        } else if (compactChannelRef.current === 'compact-session') {
          if (!sessionId || isRunningRef.current) {
            toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
            return false;
          }
          try {
            const result = await makerApiForSticky(sessionId).compactSession(
              sessionId,
              instructions || undefined,
            );
            if (result?.noop) toast.info(t('ccAgent.sidebar.sessionMenu.compactNothing'));
            else if (result) toast.success(t('ccAgent.sidebar.sessionMenu.compactSuccess'));
            else toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
            return !!result;
          } catch (err) {
            log.warn('Bot /new compact-session failed', err);
            toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
            return false;
          }
        } else {
          toast.info(t('bots.codexAutomaticCompact'));
          return true;
        }
      }

      const needsActiveSession = Symbol('archived Pi skill preparation');
      const pendingRoute = deliveryMode === 'steer' ? undefined : agentSwitchIntent ?? undefined;
      const dispatchSlash = async (deferPreparation: boolean) => {
        const slashDispatch = selectedAgentCommand
          ? { handled: false, accepted: false, message: rewriteAgentSkillInvocationForDispatch(message, selectedAgentCommand) }
          : opts?.literalText || opts?.builtInSkillIntent
          ? { handled: false, accepted: false, message }
          : await maybeDispatchDesktopSlashCommand(message, files, {
              captureReviewAction: opts?.captureReviewAction,
              onLocalClearResolved: opts?.onLocalClearResolved,
              piRuntimeRetryDelaysMs: PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
              pendingRoute,
              preparePiRuntime: () => {
                if (deferPreparation) throw needsActiveSession;
                return preparePiRuntimeForDispatch(session?.workingDir, model, effort, permissionMode,
                  pendingRoute?.target === 'pi'
                    ? { agentDeviceId: pendingRoute.agentDeviceId, nextInputChars: message.length + 'skill:'.length }
                    : undefined);
              },
            });
        if (slashDispatch.handled) {
          if (slashDispatch.accepted) {
            opts?.onDeferredAccepted?.();
            if (sessionId) {
              requestFollowLatest(sessionId, readSendFollowCancelGeneration(sessionId));
              void dispatchDeferredUiAssignment(sessionId, undefined, {
                waitForLeadHistory: false,
              }).catch((err) => {
                log.error('recover deferred Worker assignment after slash command failed', err);
                toast.error(t('newChat.collaboration.assignmentFailed'));
              });
            }
          }
          return { accepted: slashDispatch.accepted };
        }
        message = slashDispatch.message;
        if (message !== originalMessage && opts) {
          opts = {
            ...opts,
            ...(opts.agentReferences
              ? {
                  agentReferences: rebaseInlineRangesAfterSlashCommandRewrite(
                    opts.agentReferences,
                    originalMessage,
                    message,
                  ),
                }
              : {}),
            ...(opts.pastedTextRanges
              ? {
                  pastedTextRanges: rebaseInlineRangesAfterSlashCommandRewrite(
                    opts.pastedTextRanges,
                    originalMessage,
                    message,
                  ),
                }
              : {}),
            ...(opts.slashCommandRanges !== undefined
              ? {
                  slashCommandRanges: rebaseInlineRangesAfterSlashCommandRewrite(
                    opts.slashCommandRanges,
                    originalMessage,
                    message,
                  ),
                }
              : {}),
          };
        }
        return null;
      };
      let deferredSkill = false;
      try {
        const dispatched = await dispatchSlash(session?.status === 'archived' || pendingRoute?.target === 'pi');
        if (dispatched) return dispatched.accepted;
      } catch (err) {
        if (err !== needsActiveSession) throw err;
        deferredSkill = true;
      }

      const recoveringBaseline = opts?.baselineRecovery === true && session?.runtimeEffective &&
        !session.runtimePending && !agentSwitchIntent &&
        model === session.runtimeEffective.model && displayAgentKind === session.runtimeEffective.agentKind &&
        (opts.providerId ?? null) === (session.runtimeEffective.providerId ?? null) &&
        ((session.source === 'bot' && session.runtimeBaselineRecoveryPending === true) ||
          (allowGatewaySilentSwitch && deliveryMode !== 'steer' && !isRunningRef.current));
      const managedPendingSwitch = effectiveManagedBinding?.pendingSwitch === true && !usageSwitchPending;
      const managedHostRoute = managedPendingSwitch && session?.runtimePending
        ? session.runtimePending.profile
        : session?.runtimeEffective;
      const managedNextTurn = (opts?.managedSourceRecovery === true || managedPendingSwitch) &&
        allowManagedSourceSwitch && deliveryMode !== 'steer' && !!session &&
        (!session.runtimePending || managedPendingSwitch) &&
        model === (managedHostRoute?.model ?? session.model) &&
        displayAgentKind === (managedHostRoute?.agentKind ?? dbToMakerAgentKind(session.agentKind)) &&
        (opts?.providerId ?? null) === (managedHostRoute
          ? managedHostRoute.providerId ?? null : session.providerId ?? null);
      const authAgentKind = deliveryMode === 'steer' ? dbToMakerAgentKind(session?.agentKind) : displayAgentKind;
      const authVendor = authAgentKind === 'pi' ? 'pi' : authAgentKind === 'codex' ? 'codex' : 'cc';
      const authCatalogDeviceId = deliveryMode !== 'steer' && agentSwitchIntent?.agentDeviceId !== undefined
        ? modelCatalogKey(agentSwitchIntent.agentDeviceId ?? undefined, controlledModelRoute.catalogHostDeviceId)
        : catalogDeviceId;
      const pluginEngineRoute = deliveryMode === 'steer'
        ? pluginEngineTask
        : (pluginEngineTask && !agentSwitchIntent) || !!pluginEngineSwitchIntent;
      const assignedDeviceRoute = deliveryMode !== 'steer' &&
        !!session?.agentDeviceId && session.agentDeviceId === authCatalogDeviceId &&
        !agentSwitchIntent && !session.runtimePending && !session.remoteHostId &&
        dbToMakerAgentKind(session.agentKind) === authAgentKind &&
        model === session.model && (opts?.providerId ?? null) === (session.providerId ?? null);
      const passesVendorAuthGate = async () => pluginEngineRoute || managedNextTurn || (await vendorAuthGate.checkAndConfirm(authVendor, {
        ...(authCatalogDeviceId ? { deviceId: authCatalogDeviceId } : {}),
        existingSessionRoute: true,
        ...(assignedDeviceRoute && authVendor === 'codex' ? { allowRemoteRestartWait: true } : {}),
        ...(assignedDeviceRoute && session?.sdkSessionId && session.providerId &&
          session.status === 'active' && session.source === 'desktop' && !session.orcaRole
          ? { checkRestoredModel: true } : {}),
        ...(session?.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      })).proceed;
      const deferVendorAuthGate = Boolean(session?.workingDir) && !opts?.builtInSkillIntent &&
        deliveryMode !== 'steer' && session?.status !== 'archived' && !deferredSkill;
      if (!remoteDeviceId && !recoveringBaseline && !deferVendorAuthGate) {
        if (!(await passesVendorAuthGate())) return false;
      }
      const vendorAuthBeforeEnqueue =
        !remoteDeviceId && !recoveringBaseline && deferVendorAuthGate ? passesVendorAuthGate : undefined;

      if (opts?.beforeEnqueue && !(await opts.beforeEnqueue())) return false;
      if (folderPickerOpen) return false;

      const orcaLeadVendorOptions =
        sessionId && session !== null && isOrcaLeadSession(session)
          ? { vendorOptions: { orcaRole: 'lead', orcaLeadSessionId: sessionId } }
          : undefined;

      if (!session?.workingDir) {
        opts?.onLocalClearResolved?.(false);
        let resolveSubmission: ((accepted: boolean) => void) | undefined;
        const submission = opts?.independent
          ? new Promise<boolean>((resolve) => { resolveSubmission = resolve; })
          : false;
        pendingSendRef.current = {
          deliveryMode,
          builtInSkillIntent: opts?.builtInSkillIntent,
          literalText: opts?.literalText,
          resolveSubmission,
          message,
          model,
          effort,
          permissionMode,
          files,
          mentions,
          ...orcaLeadVendorOptions,
          ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
          ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
          ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
          ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
          ...(opts?.slashCommandRanges !== undefined
            ? { slashCommandRanges: opts.slashCommandRanges }
            : {}),
          ...(opts?.onRemoteOptimisticFailure
            ? { onRemoteOptimisticFailure: opts.onRemoteOptimisticFailure }
            : {}),
          ...(opts?.onDeferredAccepted ? { onDeferredAccepted: opts.onDeferredAccepted } : {}),
        };
        setFolderPickerOpen(true);
        return submission;
      }

      if (deferredSkill && sessionId && session?.status === 'archived') {
        await sessionService.setStatus(sessionId, 'active', remoteDeviceId
          ? { kind: 'device-link', deviceId: remoteDeviceId } : { kind: 'local' });
        emitRefresh();
      }

      if (deferredSkill) {
        const dispatched = await dispatchSlash(false);
        if (dispatched) return dispatched.accepted;
      }
      if (opts?.builtInSkillIntent) {
        const finalDispatch = await maybeDispatchDesktopSlashCommand(message, files, {
          builtInSkillIntent: opts.builtInSkillIntent,
        });
        if (finalDispatch.handled) return finalDispatch.accepted;
        const rebase = <T extends { start: number; end: number }>(ranges: readonly T[] | undefined) =>
          ranges
            ? rebaseInlineRangesAfterSlashCommandRewrite(ranges, message, finalDispatch.message)
            : undefined;
        opts = {
          ...opts,
          agentReferences: rebase(opts.agentReferences),
          pastedTextRanges: rebase(opts.pastedTextRanges),
          slashCommandRanges: rebase(opts.slashCommandRanges),
        };
        message = finalDispatch.message;
      }

      let recordRebalance: ((clientId: string) => Promise<void>) | undefined;
      if (deliveryMode !== 'steer' && sessionId && !isRunningRef.current) {
        recordRebalance = await offerSessionRebalance({
          sessionId,
          ...(remoteDeviceId ? { hostDeviceId: remoteDeviceId } : {}),
          confirm: confirmSessionAction,
          t,
        });
      }

      let rebalanceClientId: string | undefined;
      const replyQuote = botChatIdentity && !opts?.independent ? getPendingBotReplyQuote(sessionId) : null;
      const callerBeforeEnqueue = opts?.beforeEnqueue;
      const sendOptions = {
        ...(replyQuote ? { replyQuote } : {}),
        ...(opts?.onRemoteAccepted ? { onRemoteAccepted: opts.onRemoteAccepted } : {}),
        ...(opts?.onRemoteCleared ? { onRemoteCleared: opts.onRemoteCleared } : {}),
        ...(opts?.onRemoteInputRejected ? { onRemoteInputRejected: opts.onRemoteInputRejected } : {}),
        beforeEnqueue: vendorAuthBeforeEnqueue || recordRebalance ? async () => {
          if (vendorAuthBeforeEnqueue && !(await vendorAuthBeforeEnqueue())) return false;
          if (callerBeforeEnqueue && !(await callerBeforeEnqueue())) return false;
          if (recordRebalance && rebalanceClientId) await recordRebalance(rebalanceClientId);
          return true;
        } : callerBeforeEnqueue,
        onInputCreated: recordRebalance ? (clientId: string) => {
          rebalanceClientId = clientId;
          opts?.onInputCreated?.(clientId);
        } : opts?.onInputCreated,
        ...orcaLeadVendorOptions,
        ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
        ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
        ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
        ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
        ...(opts?.slashCommandRanges !== undefined
          ? { slashCommandRanges: opts.slashCommandRanges }
          : {}),
        ...(opts?.onRemoteOptimisticFailure
          ? { onRemoteOptimisticFailure: opts.onRemoteOptimisticFailure }
          : {}),
        ...(opts?.onDeferredAccepted ? { onDeferredAccepted: opts.onDeferredAccepted } : {}),
        ...(opts?.annotationBurnFailure
          ? { annotationBurnFailure: opts.annotationBurnFailure }
          : {}),
        ...(opts?.firstMessageIdentity
          ? { firstMessageIdentity: opts.firstMessageIdentity }
          : {}),
      };
      const followStartGeneration = readSendFollowCancelGeneration(sessionId);
      if (sessionId) requestFollowLatest(sessionId, followStartGeneration);
      const dispatch = deliveryMode === 'steer' ? steerMessage : sendMessage;
      const accepted = await dispatch(
        message,
        model,
        effort,
        permissionMode,
        session.workingDir,
        files,
        mentions,
        sendOptions,
      );
      if (accepted && sessionId && session.status === 'archived') {
        emitRefresh();
        void refreshServerSession();
      }
      if (accepted && sessionId && replyQuote) clearSentBotReplyQuote(sessionId, replyQuote);
      return accepted;
    },
    [
      maybeDispatchDesktopSlashCommand,
      getHelpCommandsSnapshot,
      insertSystemCard,
      preparePiRuntimeForDispatch,
      maybeShowContextUsage,
      invalidateHistoryRecoveryNavigation,
      folderPickerOpen,
      isCodex,
      canNavigateSession,
      navigationMode,
      onSessionNavigate,
      refreshServerSession,
      sendMessage,
      steerMessage,
      requestFollowLatest,
      navigate,
      session,
      sessionId,
      readOnly,
      t,
      vendorAuthGate,
      displayAgentKind,
      agentSwitchIntent,
      pluginEngineSwitchIntent,
      confirmSessionAction,
      remoteDeviceId,
      catalogDeviceId,
      controlledModelRoute.catalogHostDeviceId,
      allowGatewaySilentSwitch,
      allowManagedSourceSwitch,
      effectiveManagedBinding?.pendingSwitch,
      usageSwitchPending,
      sessionHandoffPreparing,
      cindyMakeInputLocked,
      botChatIdentity,
      awaitingSessionCreation,
      composerDraftKey,
      creationFailed,
      onPendingSendStateChange,
    ],
  );

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  useEffect(() => {
    const queued = deferredCreationSendRef.current;
    if (!queued) return;
    if (creationFailed) {
      deferredCreationSendRef.current = null;
      deferredCreationSendDispatchingRef.current = false;
      setDeferredCreationSend(null);
      queued.restoreDraft();
      return;
    }
    if (awaitingSessionCreation || !confirmedSessionId || !session || deferredCreationSendDispatchingRef.current) {
      return;
    }
    deferredCreationSendDispatchingRef.current = true;
    const queuedCreatedAt = queued.optimisticMessage.createdAt ?? new Date().toISOString();
    const effectiveCreatedAt =
      session.createdAt && new Date(queuedCreatedAt).getTime() < new Date(session.createdAt).getTime()
        ? session.createdAt
        : queuedCreatedAt;
    void handleSendRef
      .current(
        queued.message,
        session.model || queued.model,
        (session.effort as Effort) || queued.effort,
        (session.permissionMode as PermissionMode) || queued.permissionMode,
        queued.files,
        queued.mentions,
        {
          ...queued.opts,
          firstMessageIdentity: {
            clientId: queued.optimisticMessage.clientId,
            createdAt: effectiveCreatedAt,
          },
        },
      )
      .then((accepted) => {
        if (accepted === false) queued.restoreDraft();
      })
      .catch(() => queued.restoreDraft())
      .finally(() => {
        if (deferredCreationSendRef.current === queued) {
          deferredCreationSendRef.current = null;
          setDeferredCreationSend(null);
          onPendingSendStateChange?.(false);
        }
        deferredCreationSendDispatchingRef.current = false;
      });
  }, [
    awaitingSessionCreation,
    confirmedSessionId,
    creationFailed,
    deferredCreationSend,
    onPendingSendStateChange,
    session,
  ]);

  useEffect(() => () => {
    const queued = deferredCreationSendRef.current;
    if (queued && !deferredCreationSendDispatchingRef.current) queued.restoreDraft();
  }, []);

  const voiceTargetDeviceAllowed =
    !voiceTargetDeviceId ||
    (!isScopedPeer(voiceTargetDeviceId) &&
      (!botChatIdentity?.deviceId ||
        !remoteDeviceId ||
        botChatIdentity.deviceId === remoteDeviceId));
  const voiceSurfaceAvailable = Boolean(
    sessionId &&
    voiceTargetDeviceAllowed &&
    !session?.remoteHostId &&
    !readOnly &&
    ownsRoute &&
    viewVisible,
  );
  const voiceModeAvailable = voiceSurfaceAvailable && !companionSettingsOpen;
  const voiceModeBlocked = Boolean(pendingPermission || pendingPlanReview
    || pendingPluginSetup || pendingIssueConfirm || pendingRenameSessionsConfirm
    || pendingGhostGrantConfirm || pendingRemoteDesktopConfirmation || pendingInputHandoff || sessionBinding.attached || sessionBinding.unavailable
    || remoteHandoffPreparing || cindyMakeInputLocked || effectiveQueuePaused
    || (voiceTargetDeviceId && (awaitingCreation || remoteSessionUnavailable)));
  const voicePageBlocked = remoteHandoffPreparing || cindyMakeInputLocked;
  const voiceQuestionVisible = voiceSurfaceAvailable && !voiceModeBlocked && !companionSettingsOpen && !isSecondaryWindow();
  const messageReadAloud = useMessageReadAloud({
    botId: botChatIdentity?.id,
    sessionId: sessionId ?? '',
    enabled: !voiceTargetDeviceId && voiceModeAvailable && Boolean(botChatIdentity || session?.status === 'active'),
    voiceModeOpen: voiceCall.open,
  });
  const sessionVoiceTargetName = session?.title?.trim() || 'Cindy';
  const sessionVoiceProjectName =
    !botChatIdentity && session?.workspaceKind !== 'dialogue'
      ? (session?.projectDir || session?.workingDir || '').split(/[\\/]/).filter(Boolean).pop()
      : undefined;
  const voiceTargetDeviceName =
    controlledDeviceName ?? botChatIdentity?.deviceName ?? undefined;
  const voiceEntryRef = useRef({
    sessionId,
    available: voiceModeAvailable,
    bot: botChatIdentity,
    deviceId: voiceTargetDeviceId,
    deviceName: voiceTargetDeviceName,
    taskName: sessionVoiceTargetName,
    projectName: sessionVoiceProjectName,
  });
  voiceEntryRef.current = {
    sessionId,
    available: voiceModeAvailable,
    bot: botChatIdentity,
    deviceId: voiceTargetDeviceId,
    deviceName: voiceTargetDeviceName,
    taskName: sessionVoiceTargetName,
    projectName: sessionVoiceProjectName,
  };
  const startVoiceMode = useCallback(() => {
    const target = sessionId;
    const entry = () => voiceEntryRef.current;
    const isCurrent = () => entry().sessionId === target && entry().available;
    void messageReadAloud.stopForVoiceMode().then(async (current) => {
      const { bot, deviceId, deviceName, taskName, projectName } = entry();
      if (!current || !isCurrent() || !target) return;
      if (!deviceId) {
        const voice = window.electronAPI.voiceConversation;
        const configured = await readVoiceCallConfiguration(voice, bot?.id).then(
          ({ selection }) => Boolean(selection),
          () => true,
        );
        if (!isCurrent()) return;
        if (!configured) {
          openVoiceSettings();
          return;
        }
      }
      const callTarget = bot
        ? {
            id: bot.id,
            name: bot.name,
            ...(deviceId ? { deviceId } : {}),
            ...(deviceId && deviceName ? { deviceName } : {}),
            templateId: bot.templateId,
            avatar: bot.avatar,
            avatarColor: bot.avatarColor,
          }
        : {
            id: '',
            kind: 'session' as const,
            name: taskName,
            ...(deviceId ? { deviceId } : {}),
            ...(deviceId && deviceName ? { deviceName } : {}),
            ...(projectName && projectName !== taskName ? { projectName } : {}),
          };
      const started = await sendVoiceCallCommand({
        type: 'start',
        sessionId: target,
        bot: callTarget,
      }).catch(() => false);
      if (!started) toast.warning(t('bots.voiceMode.errors.busy'));
    });
  }, [sessionId, messageReadAloud.stopForVoiceMode, openVoiceSettings, t]);

  const handleStopSession = useCallback((trigger: TurnStopTrigger) => {
    if (remoteSessionUnavailable) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    stopSession(trigger);
  }, [remoteSessionUnavailable, stopSession, t]);

  useEffect(() => {
    if (!window.electronAPI?.maker?.onDesktopCommandTriggered) return;
    const unsub = window.electronAPI.maker.onDesktopCommandTriggered((payload) => {
      if (readOnly) return;
      if (payload.command !== 'issue') return;
      if (!payload.sessionId || payload.sessionId !== sessionId || !session) return;
      const details = payload.args?.trim()
        ? t('issueAgent.command.detailsPrefix', { details: payload.args.trim() })
        : '';
      const issueFiles = pendingIssueFilesRef.current;
      pendingIssueFilesRef.current = undefined;
      void handleSend(
        t('issueAgent.command.instruction', { details }),
        session.model,
        session.effort as Effort,
        session.permissionMode as PermissionMode,
        issueFiles,
      );
    });
    return unsub;
  }, [handleSend, readOnly, session, sessionId, t]);

  const { confirm: confirmDialog } = useConfirmDialog();
  const compactRequestGuardRef = useRef<SessionScopedRequestGuard | null>(null);
  if (!compactRequestGuardRef.current) {
    compactRequestGuardRef.current = createSessionScopedRequestGuard();
  }
  const compactRequestGuard = compactRequestGuardRef.current;
  const [pendingContextCompactions, setPendingContextCompactions] = useState<ReadonlySet<string>>(() => new Set());
  const contextCompactionPending = !!sessionId && pendingContextCompactions.has(sessionId);
  useLayoutEffect(() => {
    const committedSessionId = sessionId ?? null;
    compactRequestGuard.setCurrentSession(committedSessionId);
    return () => {
      if (committedSessionId && compactRequestGuard.isCurrent(committedSessionId)) {
        compactRequestGuard.setCurrentSession(null);
      }
    };
  }, [compactRequestGuard, sessionId]);
  const handleCompactRequest = useCallback(async () => {
    const sourceSession = session;
    if (!sourceSession || contextCompactionPending) return;
    const sourceSessionId = sourceSession.id;
    const sourceCompactChannel = compactChannel;
    if (sourceCompactChannel === null) return;
    if (sourceCompactChannel === 'claude-input' && !sourceSession.workingDir) return;
    const begun = compactRequestGuard.tryBegin(sourceSessionId);
    if (!begun) return;
    try {
      const contextWindow = resolveDisplayContextWindow({
        sdkContextWindow: agentStatus.contextWindow,
        verifiedContextWindow: resolveSessionContextWindow({ providers }, sourceSession),
        modelContextWindow: getModelContextWindow(
          sourceSession.model,
          sourceSession.agentKind ?? 'cc',
          catalogDeviceId,
        ),
      });
      const used = Math.min(agentStatus.contextTokens, contextWindow || Infinity);
      const pct = contextWindow > 0 ? Math.round((used / contextWindow) * 100) : 0;
      const ok = await confirmDialog({
        title: t('ccAgent.layout.contextRing.confirmTitle'),
        description: t('ccAgent.layout.contextRing.confirmDescription', {
          used: formatTokenCount(used),
          total: formatTokenCount(contextWindow),
          pct,
        }),
        confirmText: t('ccAgent.layout.contextRing.confirmAction'),
        cancelText: t('ccAgent.layout.contextRing.confirmCancel'),
      });
      if (!ok || compactWriteBlockedRef.current || !compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
      const channelNow = compactChannelRef.current;
      if (channelNow === null) return;
      if (channelNow === 'compact-session' && isRunningRef.current) return;
      if (channelNow === 'compact-session') {
        const maker = makerApiForSticky(sourceSessionId);
        setPendingContextCompactions((pending) => new Set(pending).add(sourceSessionId));
        try {
          const result = await maker.compactSession(sourceSessionId);
          if (!compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
          if (result?.noop) {
            toast.info(t('ccAgent.sidebar.sessionMenu.compactNothing'));
          } else if (result) {
            toast.success(t('ccAgent.sidebar.sessionMenu.compactSuccess'));
          } else {
            toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
          }
        } catch (err) {
          if (!compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
          log.warn('context ring compact-session failed', err);
          toast.warning(t(extractIpcError(err)?.code === 'NOT_FOUND'
            ? 'ccAgent.sidebar.sessionMenu.compactResumeFirst'
            : 'ccAgent.sidebar.sessionMenu.compactFailed'));
        } finally {
          setPendingContextCompactions((pending) => {
            const next = new Set(pending);
            next.delete(sourceSessionId);
            return next;
          });
        }
        return;
      }
      if (channelNow !== 'claude-input') return;
      const sessionNow = sessionRef.current;
      if (!sessionNow?.workingDir) return;
      await compactSession(
        sessionNow.model,
        sessionNow.effort as Effort,
        sessionNow.permissionMode as PermissionMode,
        sessionNow.workingDir,
      );
    } finally {
      begun.release();
    }
  }, [
    agentStatus.contextTokens,
    agentStatus.contextWindow,
    compactChannel,
    compactRequestGuard,
    compactSession,
    confirmDialog,
    contextCompactionPending,
    providers,
    catalogDeviceId,
    session,
    t,
  ]);

  const handleCompactAndRecover = useCallback((source: 'live' | 'tail') =>
    compactAndRecoverCompanionSession({
      source,
      session: sessionRef.current,
      remoteDeviceId,
      isRunning: isRunningRef.current,
      liveError: errorRef.current,
      tailErrorClientId: errorTailMsg?.clientId,
      guard: compactRequestGuard,
      compactSession: (id) => makerApiForSticky(id).compactSession(id),
      getCurrentLiveError: () => errorRef.current,
      clearLiveError: async () => { await clearError(); },
      hideTailError: setErrorTailBannerHiddenFor,
      toast,
      log,
      t,
    }), [clearError, compactRequestGuard, errorTailMsg?.clientId, remoteDeviceId, t]);
  const handleLiveCompactAndRecover = useCallback(
    () => handleCompactAndRecover('live'),
    [handleCompactAndRecover],
  );
  const handleTailCompactAndRecover = useCallback(
    () => handleCompactAndRecover('tail'),
    [handleCompactAndRecover],
  );

  const handleBeforeVoiceInputStart = useCallback(async () => {
    if (cindyMakeInputLocked) return false;
    const { proceed } = await vendorAuthGate.checkAndConfirm('codex', { purpose: 'voice-input' });
    return proceed;
  }, [vendorAuthGate, cindyMakeInputLocked]);

  const failedModelPickerRecoveryRef = useRef<{
    nonce: number;
    sessionId: string;
    recoveryClientId: string;
  } | null>(null);
  useEffect(() => {
    failedModelPickerRecoveryRef.current = null;
    return () => {
      failedModelPickerRecoveryRef.current = null;
    };
  }, [sessionId]);
  const getCurrentRecoveryClientId = useCallback((): string | null => {
    const rec = sessionId ? makerChatStore.getSnapshot(sessionId).inputRecovery : null;
    const raw = rec?.kind === 'active-turn'
      ? rec.item.clientId
      : rec?.kind === 'queue-head'
        ? rec.clientId
        : null;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }, [sessionId]);

  const handleOpenFailedModelPicker = useCallback(() => {
    const recoveryClientId = getCurrentRecoveryClientId();
    const nonce = sharedTaskRecovery.openModelPicker();
    failedModelPickerRecoveryRef.current = sessionId && recoveryClientId
      ? { nonce, sessionId, recoveryClientId }
      : null;
  }, [getCurrentRecoveryClientId, sessionId, sharedTaskRecovery]);

  const clearFailedModelPickerRecoveryIfIdle = useCallback((info?: {
    hasPendingSelection?: boolean;
    requestNonce?: number;
  }) => {
    if (info?.hasPendingSelection || (sessionId && hasPendingAgentSwitchOperation(sessionId))) return;
    const pending = failedModelPickerRecoveryRef.current;
    if (!pending) return;
    if (info?.requestNonce !== undefined && pending.nonce !== info.requestNonce) return;
    failedModelPickerRecoveryRef.current = null;
  }, [sessionId]);

  const handleRetry = useCallback((_retryText?: string, capturedRecoveryClientId?: string | null) => {
    if (isHistoryRecoveryPending()) return;
    const confirmedRecoveryClientId = (capturedRecoveryClientId !== undefined
      ? capturedRecoveryClientId
      : getCurrentRecoveryClientId()) ?? undefined;
    invalidateHistoryRecoveryNavigation();
    void requestRecovery(async () => {
      await rebuildClaudeSubscriptionSessionBeforeRetry(errorReason);
      await retryLastError(confirmedRecoveryClientId);
    }).catch((error) => {
      log.warn('retryLastError failed', error);
      toast.error(t('newChat.remoteOutbox.other'));
    });
  }, [errorReason, getCurrentRecoveryClientId, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending, rebuildClaudeSubscriptionSessionBeforeRetry, requestRecovery, retryLastError, t]);

  const reroutedFailedTurn = activeTurnRecovery && session?.id === sessionId
    && isReroutedSwitch(storedAgentSwitchIntent, session);

  const handleModelPickerSelectionApplied = useCallback(async (options?: {
    requestNonce?: number;
    expectedSwitchRevision?: number;
    directSelectionApplied?: boolean;
  }) => {
    const pending = failedModelPickerRecoveryRef.current;
    if (!pending || options?.requestNonce === undefined || pending.nonce !== options.requestNonce) return;
    failedModelPickerRecoveryRef.current = null;
    const hasConfirmedSwitch =
      options.expectedSwitchRevision !== undefined || options.directSelectionApplied === true;
    if (!sessionId || pending.sessionId !== sessionId || isSafetyRefusalOffer || isHistoryRecoveryPending()
      || !hasConfirmedSwitch) return;
    if (getCurrentRecoveryClientId() !== pending.recoveryClientId) return;
    invalidateHistoryRecoveryNavigation();
    await rebuildClaudeSubscriptionSessionBeforeRetry(errorReason);
    if (getCurrentRecoveryClientId() !== pending.recoveryClientId) return;
    const recovery = makerChatStore.getSnapshot(sessionId).inputRecovery;
    if (options.expectedSwitchRevision !== undefined) {
      if (recovery?.kind !== 'queue-head') return;
      await retryLastError(pending.recoveryClientId, {
        expectedQueueHeadClientId: pending.recoveryClientId,
        expectedSwitchRevision: options.expectedSwitchRevision,
      });
    } else {
      if (recovery?.kind !== 'queue-head' && recovery?.kind !== 'active-turn') return;
      await retryLastError(pending.recoveryClientId);
    }
  }, [errorReason, getCurrentRecoveryClientId, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending, isSafetyRefusalOffer, rebuildClaudeSubscriptionSessionBeforeRetry, retryLastError, sessionId]);

  const handleSwitchToClaudeSubscription = useCallback(async (): Promise<void> => {
    if (!sessionId || !session || !canSwitchToClaudeSubscription) return;
    const rec = makerChatStore.getSnapshot(sessionId).inputRecovery;
    const confirmedRecoveryClientId = rec?.kind === 'active-turn'
      ? rec.item.clientId
      : rec?.kind === 'queue-head'
        ? rec.clientId
        : undefined;
    const model = session.model;
    const previousProviderId = session.providerId ?? null;
    const retryEffort =
      typeof session.effort === 'string' &&
      (EFFORT_VALUES as readonly string[]).includes(session.effort)
        ? session.effort
        : null;
    const switched = await setModelWithWindowConfirmation({
      invoke: (confirmedContextWindow) =>
        window.electronAPI.maker.setModel(
          sessionId,
          model,
          'anthropic',
          undefined,
          confirmedContextWindow
            ? ({
                effort: retryEffort,
                fastMode,
                confirmedContextWindow,
              } as { effort: string; fastMode: boolean | 'ultrafast' })
            : undefined,
        ),
      onWindowRebuild: () => toast.warning(t('newChat.chatInput.modelSwitchContextGuard.condensedToast'), { duration: 4000 }),
    });
    if (!switched) return;
    if (switched === 'applied') {
      try {
        await sessionService.update(sessionId, {
          model,
          providerId: 'anthropic',
        });
      } catch (error) {
        await window.electronAPI.maker
          .setModel(sessionId, model, previousProviderId)
          .catch((rollbackError) => {
            log.warn('Claude subscription recovery rollback failed', rollbackError);
          });
        throw error;
      }
    }

    await refreshServerSession();
    await retryLastError(confirmedRecoveryClientId);
  }, [
    canSwitchToClaudeSubscription,
    fastMode,
    refreshServerSession,
    retryLastError,
    session,
    sessionId,
    t,
  ]);

  const handleSilentStopContinue = useCallback(() => {
    void requestRecovery(continueAfterSilentStop).catch(() => {
      toast.error(t('newChat.remoteOutbox.other'));
    });
  }, [continueAfterSilentStop, requestRecovery, t]);

  const continueWithText = localTaskComposer && pluginEngineTask && session.source === 'desktop' &&
    !session.agentDeviceId && !window.electronAPI?.hostClientMode && !queueHeadRetry && !inputNotDispatched &&
    isAcpInlineMediaLimit(error, errorReason);
  const continueAfterCompact = localTaskComposer && session?.agentKind === 'codex' && session.source === 'desktop'
    && !session.agentDeviceId && !queueHeadRetry && !inputNotDispatched && !liveErrorReason
    && !!error && !!codexCompactProxyLimit(error);
  const canContinueError = canContinueFailedTurn({
    error,
    retryText: continueWithText || continueAfterCompact ? null : errorRetryText,
    running: isAgentBusy || errorIsRecoverable || !!credentialSwitchWait || syntheticContinuationPending,
    hostCanContinue: errorCanContinue === true || ((continueWithText || continueAfterCompact) && Boolean(errorRetryText)),
  });
  const handleContinueAfterError = useCallback(async () => {
    if (!sessionId || !canContinueError || isHistoryRecoveryPending()) return;
    invalidateHistoryRecoveryNavigation();
    await requestRecovery(async () => {
      await rebuildClaudeSubscriptionSessionBeforeRetry(errorReason);
      await makerChatStore.sendUiTrigger(sessionId, CONTINUE_AFTER_ERROR_PROMPT);
    });
  }, [canContinueError, errorReason, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending,
    rebuildClaudeSubscriptionSessionBeforeRetry, requestRecovery, sessionId]);

  const handleDismissError = useCallback(() => {
    if (sessionId) ackErrorAlertHandled(sessionId);
    void markCurrentUnreadFailedScheduleRun();
    void clearError().then(() => refreshPendingAlerts());
  }, [clearError, markCurrentUnreadFailedScheduleRun, sessionId]);

  const handleForkStripEncrypted = useCallback(async () => {
    if (!sessionId || session?.agentKind !== 'codex' ||
      isSharedTaskPeer(getSessionDeviceId(sessionId))) return;
    if (!canNavigateSession) {
      log.info('encrypted-session fork ignored by embedded sidebar view', { sessionId });
      return;
    }
    const recovery = beginHistoryRecovery();
    if (!recovery) return;
    const forkStripNavigationVersion = ++sessionNavigationVersionRef.current;
    try {
      const newSession = await sessionService.forkStripEncrypted(sessionId);
      await refreshServerSession();
      const deviceId = getSessionDeviceId(sessionId);
      if (deviceId) await refreshRemoteDeviceSessions(deviceId);
      if (sessionNavigationVersionRef.current !== forkStripNavigationVersion || !recovery.isCurrent()) return;
      onSessionNavigate?.(newSession.id, newSession.id);
      navigate(`/cc-agent/${newSession.id}`);
    } catch (err) {
      const ipcError = extractIpcError(err);
      const detail = ipcError?.message || (err instanceof Error ? err.message : String(err));
      toast.error(
        isCodexResumeNotReadyProjectionError(detail)
          ? t('chat.errorBanner.codexResumeNotReady')
          : ipcError?.code === 'FORK_UNSUPPORTED_HISTORY'
            ? t('chat.userMessage.forkErrors.unsupportedHistory')
            : detail,
      );
    } finally {
      recovery.release();
    }
  }, [
    canNavigateSession,
    beginHistoryRecovery,
    navigate,
    onSessionNavigate,
    refreshServerSession,
    session?.agentKind,
    sessionId,
    t,
  ]);

  const sessionAgentKind = session?.agentKind;
  const sessionModel = session?.model;
  const sessionProviderId = session?.providerId;
  useEffect(() => {
    if (readOnly) return;
    if (!sessionAgentKind || !sessionModel || !sessionId) return;
    if (isPluginEngineKind(sessionAgentKind)) return;
    const agent = dbToMakerAgentKind(sessionAgentKind);
    if (!shouldFallbackVendorModel(providers, sessionModel, agent, {
      providerId: sessionProviderId,
      hasSwitchIntent: agentSwitchIntent != null,
      isRemote: Boolean(
        isRemoteSession || remoteDeviceId || agentDeviceId || getSessionDeviceId(sessionId),
      ),
    })) return;
    const defaultModel = getDefaultModelForVendor(
      agent === 'pi' ? 'pi' : agent === 'codex' ? 'codex' : 'cc',
    );
    sessionService
      .update(sessionId, { model: defaultModel.id })
      .then(() => refreshServerSession())
      .catch((err) => log.warn('vendor fallback patch failed:', err));
  }, [
    agentSwitchIntent,
    isRemoteSession,
    providers,
    refreshServerSession,
    remoteDeviceId,
    agentDeviceId,
    sessionAgentKind,
    sessionId,
    sessionModel,
    sessionProviderId,
    readOnly,
  ]);

  const handoffRestoredRef = useRef<string | null>(null);
  const restoreRecoverableHandoff = useCallback(
    (kind: RecoverableHandoffKind) => {
      if (!sessionId) return;
      if (worktreeCreationStore.get(sessionId)?.status === 'handing-off-first-input') return;
      const restoreKey = `${sessionId}:${kind}`;
      if (handoffRestoredRef.current === restoreKey) return;
      if (getComposerDraftPresence(sessionId)) return;
      const payload = takeRecoverableHandoffPayload(sessionId, kind);
      if (payload === null) return;
      handoffRestoredRef.current = restoreKey;
      clearComposerVoiceDictation(sessionId);
      saveComposerDraft(sessionId, {
        text: payload.draft?.text ?? plainTextToTiptapDoc(payload.text),
        attachments: payload.draft?.attachments ?? [],
        ...(payload.draft?.browserComments?.length ? { browserComments: payload.draft.browserComments } : {}),
        builtInSkillIntent: payload.builtInSkillIntent,
      });
      toast.info(
        kind === 'goal'
          ? t('newChat.collaboration.handoffRecoveredGoal')
          : t('newChat.collaboration.handoffRecoveredMessage'),
      );
    },
    [sessionId, t],
  );

  const pendingConsumedRef = useRef(false);
  useEffect(() => {
    if (
      awaitingCreation ||
      creationPreview?.dispatching ||
      worktreeCreation?.status === 'creating' ||
      worktreeCreation?.status === 'handing-off-first-input' ||
      !sessionId ||
      !historyLoaded ||
      !session
    ) return;
    const workingDir = session.workingDir;
    if (!workingDir) return;
    if (pendingConsumedRef.current) return;
    const pending = consumePending(sessionId);
    if (!pending) {
      restoreRecoverableHandoff('message');
      if (creationPreview?.handedOff) {
        remoteProjectsStore.clearPendingFirstSend(sessionId);
        remoteProjectsStore.clearPendingTitlePreview(sessionId);
        remoteProjectsStore.clearCreationPreview(sessionId);
      }
      return;
    }
    pendingConsumedRef.current = true;
    if (creationPreview) remoteProjectsStore.setCreationPreview({ ...creationPreview, dispatching: true });
    const handoffOwner = getDataOwnerGeneration();
    const newTaskTeam = pending.newTaskTeam ?? pending.remoteCollab?.team;
    const firstMessageIdentity = pending.firstMessageIdentity ?? (creationPreview
      ? { clientId: creationPreview.message.clientId, createdAt: creationPreview.row.createdAt } : undefined);
    const localTeamHandoff = !!pending.newTaskTeam && !remoteDeviceId;
    void (async () => {
      let sentFirstMessage = false;
      let deferredUiAssignment = pending.deferredUiAssignment;
      const holdComposer = !!(pending.remoteCollab || newTaskTeam);
      const releaseLocalTeamHandoff = localTeamHandoff ? worktreeCreationStore.holdFirstInputHandoff(sessionId) : undefined;
      if (holdComposer) setRemoteHandoffPreparing(sessionId, true);
      const restorePendingHandoff = async (requireBuiltInSkillIntent: boolean) => {
        if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
        if (requireBuiltInSkillIntent && !pending.builtInSkillIntent) return;
        const hasText = pending.text.trim().length > 0;
        const hasFiles = (pending.files?.length ?? 0) > 0;
        if (!pending.builtInSkillIntent && !hasText && !hasFiles) return;
        flushComposerDraft(sessionId);
        restoreRemoteOptimisticDraft(sessionId, {
          clientId: pending.builtInSkillIntent
            ? `pending-built-in:${pending.createdAt}`
            : `pending-handoff:${pending.createdAt}`,
          text: pending.builtInSkillIntent || hasText ? plainTextToTiptapDoc(pending.text) : null,
          ...(pending.builtInSkillIntent ? { builtInSkillIntent: pending.builtInSkillIntent } : {}),
          attachments: pending.files ?? [],
          browserComments: [],
        });
        await deliverRecoverableHandoff(sessionId, () => true);
      };
      try {
        if (newTaskTeam) {
          const team = await startNewTaskTeam(sessionId, newTaskTeam, pending.text, {
            deviceId: pending.remoteCollab?.deviceId, firstMessageIdentity,
          });
          if (team && isDataOwnerGenerationCurrent(handoffOwner)) {
            void revealOrcaWorkersTab(sessionId).catch(err => log.warn('Could not reveal the new team', err));
          }
        } else if (pending.remoteCollab?.options) {
          const remoteCollab = await consumePendingRemoteCollab(pending.remoteCollab, {
            leadSessionId: sessionId,
            logTag: 'pending first message',
            onFailed: (err) =>
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  remoteDevice: true,
                  continueAsSingleSession: true,
                  executionDeviceName: deviceLinkDisplayName(
                    deviceDirectoryRef.current,
                    pending.remoteCollab?.options?.executionDeviceId,
                  ),
                }),
              ),
            onAssignmentUnconfirmed: () => toast.error(t('newChat.collaboration.assignmentFailed')),
          });
          if (remoteCollab.ok) {
            deferredUiAssignment = remoteCollab.deferredUiAssignment;
            sessionsStore.refreshInBackground('active', 'pending-first-message-collab');
            void revealOrcaWorkersTab(sessionId).catch((revealErr) => {
              log.warn('revealOrcaWorkersTab after pending collab failed', revealErr);
            });
          }
        }
        if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
        let pendingText = pending.text;
        const slashDispatch = await maybeDispatchDesktopSlashCommand(pending.text, pending.files, {
          builtInSkillIntent: pending.builtInSkillIntent,
          selectedSlashCommand: pending.selectedSlashCommand,
          piRuntimeRetryDelaysMs: PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
        });
        if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
        pendingText = slashDispatch.message;
        if (slashDispatch.handled) {
          if (newTaskTeam || pending.teamLeadInputPending) orcaTeamEnableRuns.captureLeadInputRejection(sessionId)?.();
          if (!slashDispatch.accepted) {
            restoreRemoteOptimisticDraft(sessionId, {
              clientId: `pending-review:${pending.createdAt}`,
              text: pending.recoveryDraftDoc ?? plainTextToTiptapDoc(pending.text),
              builtInSkillIntent: pending.builtInSkillIntent,
              attachments: pending.files ?? [],
              browserComments: pending.browserComments ?? [],
            });
          }
          await deliverRecoverableHandoff(sessionId, () => true);
          if (slashDispatch.accepted && !newTaskTeam) {
            void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment, {
              waitForLeadHistory: false,
            }).catch((err) => {
              log.error('deferred Worker assignment after slash command failed', err);
              toast.error(t('newChat.collaboration.assignmentFailed'));
            });
          } else if (deferredUiAssignment) {
            toast.error(t('newChat.collaboration.assignmentFailed'));
          }
          return;
        }
        const pendingAgentReferences = pending.agentReferences
          ? rebaseInlineRangesAfterSlashCommandRewrite(
              pending.agentReferences,
              pending.text,
              pendingText,
            )
          : undefined;
        const pendingPastedTextRanges = pending.pastedTextRanges
          ? rebaseInlineRangesAfterSlashCommandRewrite(
              pending.pastedTextRanges,
              pending.text,
              pendingText,
            )
          : undefined;
        const pendingSlashCommandRanges =
          pending.slashCommandRanges !== undefined
            ? rebaseInlineRangesAfterSlashCommandRewrite(
                pending.slashCommandRanges,
                pending.text,
                pendingText,
              )
            : undefined;
        const followStartGeneration = readSendFollowCancelGeneration(sessionId);
        requestFollowLatest(sessionId, followStartGeneration);
        const acceptTeamLeadInput = newTaskTeam ? orcaTeamEnableRuns.captureLeadInputAcceptance(sessionId) : undefined;
        const rejectTeamLeadInput = newTaskTeam
          ? orcaTeamEnableRuns.captureLeadInputRejection(sessionId)
          : undefined;
        const dispatchRemoteDeferredUiAssignment =
          !newTaskTeam && remoteDeviceId && deferredUiAssignment
            ? () => {
                if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
                void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch((err) => {
                  log.error('deferred Worker assignment after first message failed', err);
                  toast.error(t('newChat.collaboration.assignmentFailed'));
                });
              }
            : undefined;
        const onRemoteAccepted =
          remoteDeviceId ? (acceptTeamLeadInput ?? dispatchRemoteDeferredUiAssignment) : undefined;
        const onRemoteFirstMessageFailure = remoteDeviceId
          ? createRecoveredRemoteOptimisticFailureHandler(
              sessionId,
              pending.text,
              pending.files,
              () => {
                remoteProjectsStore.clearPendingTitlePreview(sessionId);
                remoteProjectsStore.clearPendingFirstSend(sessionId);
              },
              pending.builtInSkillIntent
                ? { builtInSkillIntent: pending.builtInSkillIntent }
                : undefined,
            )
          : undefined;
        const delivered = await deliverRecoverableHandoff(sessionId, () =>
          sendMessage(
            pendingText,
            session.model,
            session.effort as Effort,
            session.permissionMode as PermissionMode,
            workingDir,
            pending.files,
            pending.mentions,
            onRemoteAccepted || rejectTeamLeadInput || onRemoteFirstMessageFailure || firstMessageIdentity || pending.vendorOptions ||
              pending.quotesEncoded ||
              pending.voiceDictation ||
              pendingAgentReferences?.length ||
              pendingPastedTextRanges?.length ||
              pendingSlashCommandRanges !== undefined
              ? {
                  ...(onRemoteAccepted ? { onRemoteAccepted } : {}),
                  ...(rejectTeamLeadInput && localTeamHandoff ? { onLocalInputRejected: rejectTeamLeadInput } : {}),
                  ...(rejectTeamLeadInput && remoteDeviceId ? { onRemoteInputRejected: rejectTeamLeadInput } : {}),
                  ...(onRemoteFirstMessageFailure ? { onRemoteOptimisticFailure: onRemoteFirstMessageFailure } : {}),
                  ...(firstMessageIdentity ? { firstMessageIdentity } : {}),
                  ...(pending.vendorOptions ? { vendorOptions: pending.vendorOptions } : {}),
                  ...(pending.quotesEncoded ? { quotesEncoded: true } : {}),
                  ...(pending.voiceDictation ? { voiceDictation: true } : {}),
                  ...(pendingAgentReferences?.length
                    ? { agentReferences: pendingAgentReferences }
                    : {}),
                  ...(pendingPastedTextRanges?.length
                    ? { pastedTextRanges: pendingPastedTextRanges }
                    : {}),
                  ...(pendingSlashCommandRanges !== undefined
                    ? { slashCommandRanges: pendingSlashCommandRanges }
                    : {}),
                }
              : undefined,
          ),
        );
        if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
        sentFirstMessage = delivered;
        if (delivered) {
          if (newTaskTeam) {
            if (!remoteDeviceId) acceptTeamLeadInput?.();
          } else if (!dispatchRemoteDeferredUiAssignment) {
            void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch((err) => {
              log.error('deferred Worker assignment after first message failed', err);
              toast.error(t('newChat.collaboration.assignmentFailed'));
            });
          }
        } else {
          await restorePendingHandoff(false);
          if (deferredUiAssignment) toast.error(t('newChat.collaboration.assignmentFailed'));
        }
      } catch (err) {
        await restorePendingHandoff(true);
        throw err;
      } finally {
        if (holdComposer) setRemoteHandoffPreparing(sessionId, false);
        releaseLocalTeamHandoff?.();
        if (localTeamHandoff && !sentFirstMessage && isDataOwnerGenerationCurrent(handoffOwner)) {
          restoreRecoverableHandoff('message');
        }
        if (creationPreview?.handedOff && isDataOwnerGenerationCurrent(handoffOwner)) {
          if (!sentFirstMessage) {
            remoteProjectsStore.clearPendingTitlePreview(sessionId);
            remoteProjectsStore.clearPendingFirstSend(sessionId);
          }
          remoteProjectsStore.clearCreationPreview(sessionId);
        }
      }
    })();
  }, [
    awaitingCreation, creationPreview, historyLoaded, remoteDeviceId,
    maybeDispatchDesktopSlashCommand,
    restoreRecoverableHandoff,
    requestFollowLatest,
    sendMessage,
    session,
    sessionId,
    worktreeCreation?.status,
  ]);

  const pendingGoalConsumedRef = useRef(false);
  useEffect(() => {
    if (!sessionId || !historyLoaded) return;
    if (pendingGoalConsumedRef.current) return;
    const pendingGoal = consumePendingGoal(sessionId);
    if (!pendingGoal) {
      restoreRecoverableHandoff('goal');
      return;
    }
    pendingGoalConsumedRef.current = true;
    const handoffOwner = getDataOwnerGeneration();
    void (async () => {
      let deferredUiAssignment: DeferredUiAssignment | undefined;
      const deviceId = getStickySessionDeviceId(sessionId);
      const goalSubscription = deviceId
        ? createRemoteSessionSubscription(deviceId, sessionId)
        : null;
      setRemoteHandoffPreparing(sessionId, true);
      const releaseGoalHandoff = worktreeCreationStore.holdFirstInputHandoff(sessionId);
      try {
        if (goalSubscription) {
          await goalSubscription.subscribe({ reuse: true });
        }
        if (pendingGoal.remoteCollab?.team) {
          if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
          const team = await startNewTaskTeam(sessionId, pendingGoal.remoteCollab.team, pendingGoal.objective, {
            deviceId: pendingGoal.remoteCollab.deviceId, goalInputBeforeMs: pendingGoal.createdAt,
          });
          if (!isDataOwnerGenerationCurrent(handoffOwner)) return;
          if (team && isDataOwnerGenerationCurrent(handoffOwner)) {
            void revealOrcaWorkersTab(sessionId).catch(err => log.warn('Could not reveal the new team', err));
          }
        } else if (pendingGoal.remoteCollab) {
          const remoteCollab = await consumePendingRemoteCollab(pendingGoal.remoteCollab, {
            leadSessionId: sessionId,
            logTag: 'pending goal',
            onFailed: (err) =>
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  remoteDevice: true,
                  continueAsSingleSession: true,
                  executionDeviceName: deviceLinkDisplayName(
                    deviceDirectoryRef.current,
                    pendingGoal.remoteCollab?.options?.executionDeviceId,
                  ),
                }),
              ),
            onAssignmentUnconfirmed: () => toast.error(t('newChat.collaboration.assignmentFailed')),
          });
          if (remoteCollab.ok) {
            deferredUiAssignment = remoteCollab.deferredUiAssignment;
            sessionsStore.refreshInBackground('active', 'pending-goal-collab');
            void revealOrcaWorkersTab(sessionId).catch((revealErr) => {
              log.warn('revealOrcaWorkersTab after pending goal collab failed', revealErr);
            });
          }
        }
        const acceptTeamLeadInput = pendingGoal.remoteCollab?.team ? orcaTeamEnableRuns.captureLeadInputAcceptance(sessionId) : undefined;
        const delivered = await deliverRecoverableHandoff(sessionId, async () => {
          await goalApiFor(sessionId).setGoal({
            sessionId,
            objective: pendingGoal.objective,
            limits: pendingGoal.limits,
          });
          return true;
        });
        if (delivered) {
          if (pendingGoal.remoteCollab?.team) {
            acceptTeamLeadInput?.();
          } else void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch((err) => {
            log.error('deferred Worker assignment after goal failed', err);
            toast.error(t('newChat.collaboration.assignmentFailed'));
          });
        }
        toast.success(t('goal.toast.set'));
      } catch (err) {
        log.warn('pending goal setGoal failed:', err);
        toast.error(t('goal.toast.failed'));
        if (deferredUiAssignment) {
          toast.error(t('newChat.collaboration.assignmentFailed'));
        }
      } finally {
        setRemoteHandoffPreparing(sessionId, false);
        releaseGoalHandoff();
        goalSubscription?.release();
      }
    })();
  }, [historyLoaded, restoreRecoverableHandoff, sessionId, t, worktreeCreation?.status]);

  const learnCardsRestoredRef = useRef<string | null>(null);
  const learnRestoreKey = sessionId ? `${sessionId}:${remoteDeviceId ?? ''}` : null;
  useEffect(() => {
    if (!sessionId || !historyLoaded || !learnRestoreKey || hideRuntimeControls) return;
    if (learnCardsRestoredRef.current === learnRestoreKey) return;
    let cancelled = false;
    void (async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (cancelled) return;
        const { ready, runs } = await listActiveRunsForSession(sessionId);
        if (ready) {
          if (cancelled) return;
          learnCardsRestoredRef.current = learnRestoreKey;
          for (const run of runs) {
            insertSystemCard('learn', { runId: run.runId });
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [historyLoaded, insertSystemCard, sessionId, learnRestoreKey, hideRuntimeControls]);

  useEffect(() => {
    if (!sessionId || hideRuntimeControls) return;
    const off = subscribeLearnEvents(sessionId, (payload) => {
      if (payload.type !== 'state-changed') return;
      if (payload.run.sessionId !== sessionId && payload.run.originSessionId !== sessionId) return;
      insertSystemCard('learn', { runId: payload.run.runId });
      if (payload.run.status === 'awaiting-review') {
        makerChatStore.moveLearnCardToEnd(sessionId, payload.run.runId);
      }
    });
    return off;
  }, [insertSystemCard, sessionId, hideRuntimeControls]);

  useEffect(() => {
    pendingConsumedRef.current = false;
    pendingGoalConsumedRef.current = false;
  }, [sessionId]);

  const recoveryPending = recoveryRequested || syntheticContinuationPending || !!activeReconnect?.recoveryAction;
  const showErrorTailBanner = !readOnly && !!errorTailMsg && !errorTailBannerHidden
    && !recoveryPending && !error && !credentialSwitchWait
    && !isStreaming && !agentStatus.isRunning && !!sessionId;
  const showLiveErrorBanner = !readOnly && !!error && !recoveryRequested && !hasInlineOverloadRetry({
    error, errorReason, isRecoverable: errorIsRecoverable, messages, continuationTurnClientId,
  });
  const liveBannerErrorClientId = showLiveErrorBanner ? liveErrorClientId : null;
  const providerGroupSwitch = usePluginGroupContinueOffer({
    sessionId,
    hostDeviceId: remoteDeviceId,
    errorId: pluginGroupContinueErrorId({
      pluginEngineTask,
      tailErrorId: errorTailMsg?.clientId,
      tailInterrupted: errorTailKind === 'interrupted',
      showTail: showErrorTailBanner,
      liveErrorId: liveBannerErrorClientId,
      liveStopped: showLiveErrorBanner && !errorIsRecoverable && !errorTailBannerHidden
        && !recoveryPending && !credentialSwitchWait && !networkRecoveryWait
        && !isStreaming && !agentStatus.isRunning,
    }),
    onContinue: handleErrorTailContinue,
  });

  const stagedSafetySelectionKey = effectiveManagedBinding?.pendingSwitch
    ? `${effectiveManagedBinding.selection.type}:${effectiveManagedBinding.selection.id}`
    : null;
  const triggerPendingSafetySwitchRetry = useCallback(() => {
    const episode = safetyRefusalEpisodeRef.current;
    if (!episode || !sessionId || episode.sessionId !== sessionId || !episode.pendingAutoRetry) {
      return false;
    }
    const active = activeSafetyRefusalRef.current;
    if (!active) {
      updateSafetyRefusalEpisode(() => null);
      return false;
    }
    if (hasPendingAgentSwitchOperation(sessionId)) return false;
    const latestModelId = effectiveSafetyRefusalModelId(
      episode,
      sessionId,
      active,
      fallbackEffectiveSafetyModelIdRef.current,
    );
    const latestCanonical = latestModelId?.trim()
      ? (usageModelSelection(latestModelId).servingUsageId || latestModelId.trim().toLowerCase())
      : null;
    if (!hasSwitchedSafetyRefusalModel(episode, sessionId, active, latestCanonical)) {
      return false;
    }
    const pending = episode.pendingAutoRetry;
    updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
    if (active.surface === 'live') {
      if (errorRetryText) {
        handleRetry(errorRetryText, pending.capturedRecoveryClientId ?? getCurrentRecoveryClientId());
      } else if (canContinueError) {
        void handleContinueAfterError();
      }
    } else {
      void handleErrorTailContinue();
    }
    return true;
  }, [
    sessionId,
    updateSafetyRefusalEpisode,
    errorRetryText,
    canContinueError,
    getCurrentRecoveryClientId,
    handleRetry,
    handleContinueAfterError,
    handleErrorTailContinue,
  ]);
  useEffect(() => {
    updateSafetyRefusalEpisode((prev) =>
      syncSafetyRefusalEpisode(prev, {
        sessionId,
        active: activeSafetyRefusal,
        persistedCanonicalModel: sessionPersistedSafetyCanonicalModel,
        stagedSelectionKey: stagedSafetySelectionKey,
        isBusyOrRunning:
          taskModelGroupSwitchBusy ||
          isStreaming ||
          agentStatus.isRunning ||
          (!!sessionId && hasPendingAgentSendDispatch(sessionId)),
      }),
    );
  }, [
    sessionId,
    activeSafetyRefusal,
    sessionPersistedSafetyCanonicalModel,
    stagedSafetySelectionKey,
    taskModelGroupSwitchBusy,
    isStreaming,
    agentStatus.isRunning,
    updateSafetyRefusalEpisode,
  ]);
  useEffect(() => {
    if (!activeSafetyRefusal || taskModelGroupSwitchBusy) return;
    triggerPendingSafetySwitchRetry();
  }, [
    activeSafetyRefusal,
    safetyRefusalEpisode,
    currentSafetyCanonicalModel,
    refusedCanonicalModel,
    taskModelGroupSwitchBusy,
    triggerPendingSafetySwitchRetry,
  ]);
  const handleModelPickerIdleClose = useCallback((info?: {
    hasPendingSelection?: boolean;
    requestNonce?: number;
  }) => {
    clearFailedModelPickerRecoveryIfIdle(info);
    if (triggerPendingSafetySwitchRetry()) return;
    if (info?.hasPendingSelection || (sessionId && hasPendingAgentSwitchOperation(sessionId))) return;
    updateSafetyRefusalEpisode(disarmSafetyRefusalAutoRetry);
  }, [clearFailedModelPickerRecoveryIfIdle, sessionId, triggerPendingSafetySwitchRetry, updateSafetyRefusalEpisode]);
  const canSwitchModelForSafetyRefusal =
    !hideRuntimeControls && !readOnly && !remoteWritesBlocked && session?.source !== 'review';
  const handleLiveSwitchModelAndRetry = useCallback(() => {
    const active = activeSafetyRefusalRef.current;
    if (!sessionId || !active || !canSwitchModelForSafetyRefusal) return;
    failedModelPickerRecoveryRef.current = null;
    updateSafetyRefusalEpisode((prev) =>
      armSafetyRefusalAutoRetry(prev, {
        sessionId,
        active,
        fallbackRefusedCanonicalModel: sessionPersistedSafetyCanonicalModelRef.current,
        capturedRecoveryClientId: getCurrentRecoveryClientId(),
      }),
    );
    sharedTaskRecovery.openModelPicker();
  }, [sessionId, canSwitchModelForSafetyRefusal, updateSafetyRefusalEpisode, getCurrentRecoveryClientId, sharedTaskRecovery]);
  const handleTailSwitchModelAndRetry = useCallback(() => {
    const active = activeSafetyRefusalRef.current;
    if (!sessionId || !active || !canSwitchModelForSafetyRefusal) return;
    failedModelPickerRecoveryRef.current = null;
    updateSafetyRefusalEpisode((prev) =>
      armSafetyRefusalAutoRetry(prev, {
        sessionId,
        active,
        fallbackRefusedCanonicalModel: sessionPersistedSafetyCanonicalModelRef.current,
        capturedRecoveryClientId: null,
      }),
    );
    sharedTaskRecovery.openModelPicker();
  }, [sessionId, canSwitchModelForSafetyRefusal, updateSafetyRefusalEpisode, sharedTaskRecovery]);

  if (!CINDY_MAKE_ENABLED && isCindyMakeSource(session?.source)) {
    return <Navigate to="/cc-agent" replace />;
  }

  const composerDir = composerWorkingDirPath({
    workingDir: session?.workingDir,
    liveWorktree,
    isRemote: isRemoteWorktreeSession,
  });
  const workingDirLabel = !session?.workingDir
    ? '\u00A0'
    : session.workspaceKind === 'dialogue'
      ? `${t('ccAgent.layout.dialogueLabel')} ${basename(session.workingDir).slice(0, 8)}`
      : liveWorktree
        ? formatWorktreeChipText(liveWorktree)
        : basename(composerDir ?? session.workingDir);
  const worktreeStorageBaseRepo =
    !isRemoteWorktreeSession &&
    !remoteDeviceId &&
    !session?.remoteHostId &&
    session?.workspaceKind !== 'dialogue'
      ? (officialWorktree?.baseRepo ??
          (liveWorktree ? (groupingWorktreeBaseRepo(liveWorktree.path) ?? liveWorktree.path) : composerDir))
      : null;
  const worktreeStorageRunning = Boolean(
    isAgentBusy ||
    waitingRemoteStart ||
    activeReconnect !== null ||
    backgroundTasksActive ||
    runningWorkflow !== null ||
    remoteTurnActive ||
    syntheticContinuationPending ||
    mainTurnActiveForSession === true ||
    credentialSwitchWait ||
    usageLimitWait ||
    networkRecoveryWait,
  );
  const worktreeSessionClearedAtMs = session?.clearedAt ? Date.parse(session.clearedAt) : 0;
  const worktreeSessionHasUnclosedTurn = Boolean(
    activeTurnStartedAt &&
    activeTurnStartedAt > (session?.lastTurnEndedAt ?? 0) &&
    activeTurnStartedAt > (Number.isFinite(worktreeSessionClearedAtMs) ? worktreeSessionClearedAtMs : 0),
  );
  const worktreeArchiveStatusPending = Boolean(
    (worktreeSessionHasUnclosedTurn && mainTurnActiveForSession === null) ||
    (session?.worktreePath && !liveWorktree),
  );

  const workingDirChipContent = (
    <>
      <Monitor size={12} className="shrink-0 text-[var(--workingdir-icon)]" />
      <span className="block min-w-0 truncate text-12 font-medium leading-none text-[var(--workingdir-text)]">
        {workingDirLabel}
      </span>
    </>
  );

  const shareSelectionActive = useShareSelectionActive(sessionId);
  const shareSelectionBlocked =
    Boolean(sessionBinding.attached || sessionBinding.unavailable) ||
    worktreePreparing ||
    cindyMakeInputLocked ||
    Boolean(
      pendingPlanReview ||
      pendingPermission ||
      pendingAskUser ||
      pendingPluginSetup ||
      pendingIssueConfirm ||
      pendingRenameSessionsConfirm ||
      pendingGhostGrantConfirm ||
      pendingRemoteDesktopConfirmation,
    );
  useEffect(() => {
    if (shareSelectionActive && shareSelectionBlocked) shareSelectionStore.exit();
  }, [shareSelectionActive, shareSelectionBlocked]);
  useEffect(() => {
    shareSelectionStore.exitIfNotSession(sessionId);
  }, [sessionId]);

  const firstMessagePreview = creationPreview?.message ?? (worktreeCreation?.status === 'creating' ? worktreeCreation.message : undefined);
  const sideChatMessages = useMemo(
    () => computeSideChatVisibleMessages(
      messages,
      sideChatCreatedAt,
      firstMessagePreview,
      deferredCreationSend?.optimisticMessage,
      pendingQueue.length,
    ),
    [firstMessagePreview, deferredCreationSend, messages, pendingQueue.length, sideChatCreatedAt],
  );
  const { settleFilePickerDraft } = attachmentState;
  const pendingDraftSettledRef = useRef(false);
  useEffect(() => {
    if (pendingDraftSettledRef.current) return;
    if (!draftKeyProp || !onPendingDraftSettled || awaitingCreation || !confirmedSessionId) return;
    if (deferredCreationSendRef.current) return;
    const hasSentUserMessage = sideChatMessages.some(m => m.role === 'user') || pendingQueue.length > 0;
    if (!hasSentUserMessage) return;
    if (getComposerDraftPresence(draftKeyProp)) return;
    pendingDraftSettledRef.current = true;
    settleFilePickerDraft(draftKeyProp, confirmedSessionId);
    onPendingDraftSettled();
  }, [awaitingCreation, confirmedSessionId, draftKeyProp, onPendingDraftSettled, pendingQueue.length, settleFilePickerDraft, sideChatMessages]);
  const timelineMessages = useMemo(
    () => visibleVoiceCallMessages(sideChatMessages, activeVoiceCallId),
    [sideChatMessages, activeVoiceCallId],
  );
  const { enabled: showBotReplyTargets } = useBotReplyTargetPreference();
  const confirmedSessionIdRef = useRef(confirmedSessionId);
  confirmedSessionIdRef.current = confirmedSessionId;
  const quoteMessagesRef = useRef(timelineMessages);
  quoteMessagesRef.current = timelineMessages;
  const getQuoteMessage = useCallback(
    (clientId: string) => {
      const sid = confirmedSessionIdRef.current;
      const liveHit = sid
        ? makerChatStore.getSnapshot(sid).messages.find((message) => message.clientId === clientId)
        : undefined;
      return liveHit ?? quoteMessagesRef.current.find((message) => message.clientId === clientId);
    },
    [],
  );
  const botQuoteOwnerName = t('bots.dmThread.you');
  const botQuoteCompanionName = botChatIdentity?.name ?? '';
  const botQuoteNames = useMemo(
    () => ({ owner: botQuoteOwnerName, companion: botQuoteCompanionName }),
    [botQuoteOwnerName, botQuoteCompanionName],
  );
  const pendingReplyQuote = usePendingBotReplyQuote(botChatIdentity && !readOnly ? sessionId : null);
  const botChatQuote = useMemo<BotChatQuoteValue | null>(() => botChatIdentity && sessionId ? {
    sessionId,
    names: botQuoteNames,
    getMessage: getQuoteMessage,
    isFirstReplyFor: (assistantClientId, replyToClientId) => {
      const rows = quoteMessagesRef.current;
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index]!;
        if (row.role === 'assistant' && row.replyToClientId === replyToClientId) return row.clientId === assistantClientId;
      }
      return false;
    },
    showReplyTargets: showBotReplyTargets,
    quote: (quote) => { if (!readOnly) setPendingBotReplyQuote(sessionId, quote); },
    locate: (clientId) => requestChatTaskFocus(sessionId, clientId),
  } : null, [botChatIdentity, botQuoteNames, getQuoteMessage, readOnly, sessionId, showBotReplyTargets]);
  const openVoiceTask = useCallback((clientId: string) => {
    if (sessionId) requestChatTaskFocus(sessionId, clientId);
  }, [sessionId]);
  const pendingMessages = useMemo(() => [
    ...(unsentInputs ?? []).map(({ item, receivedAt }) => ({
      ...item.chatMessage,
      unsentInputReceivedAt: receivedAt ?? Date.parse(item.chatMessage.createdAt ?? ''),
    })),
    ...pendingQueue.map((entry) => entry.chatMessage),
  ], [pendingQueue, unsentInputs]);
  const queueStopIndex = findStopIndex(visiblePendingQueue, queueHoldPerMessage);
  const canEditLatestQueuedMessageFromComposer =
    Boolean(sessionId) &&
    !activeQueueComposerEdit &&
    !queueComposerEditSaving &&
    !readOnly &&
    !queueAbortPending &&
    !sessionHandoffPreparing &&
    !remoteHandoffPreparing &&
    session?.source !== 'review' &&
    !creationFailed &&
    !deferredCreationSend &&
    !pendingReplyQuote &&
    !sessionBinding.attached &&
    !(sessionBinding.unavailable && !remoteDeviceId);
  const latestEditableQueuedMessage = useMemo(
    () =>
      canEditLatestQueuedMessageFromComposer
        ? findLatestEditableQueuedMessage(visiblePendingQueue, {
            steeringClientIds: steeringQueueClientIds,
            editLocks: queueEditLocks,
            interactionLocks: queueInteractionLocks,
            readOnly: readOnly || queueAbortPending,
            editingClientId: null,
          })
        : null,
    [
      canEditLatestQueuedMessageFromComposer,
      queueAbortPending,
      queueEditLocks,
      queueInteractionLocks,
      readOnly,
      steeringQueueClientIds,
      visiblePendingQueue,
    ],
  );
  const editLatestQueuedMessage = useCallback(() => {
    if (!latestEditableQueuedMessage) return false;
    return beginQueueComposerEdit(latestEditableQueuedMessage);
  }, [beginQueueComposerEdit, latestEditableQueuedMessage]);
  const missingWorkdirClientId = blockedQueueHeadClientId ?? (
    !remoteDeviceId && queueHeadRetry && worktreeRestoreRecheckKey
      ? queueDispatchRow(pendingQueue, queueHoldPerMessage)?.clientId
      : undefined
  );
  const pendingQueueClientIds = useMemo(() => pendingQueue.map((entry) => entry.clientId), [pendingQueue]);
  const pendingAskUserRequestIds = useMemo(() => {
    if (!pendingAskUserQueue || pendingAskUserQueue.length === 0) return undefined;
    return new Set(pendingAskUserQueue.map((question) => question.requestId));
  }, [pendingAskUserQueue]);
  const pendingAskSourceTarget = useMemo(() => {
    if (!pendingAskUser) return null;
    return findAskQuestionContextTarget(toAskQuestionContextMessages(timelineMessages), {
      persistId: pendingAskUser.persistId,
      requestId: pendingAskUser.requestId,
      questions: pendingAskUser.questions,
      isPending: true,
      hasUnloadedOlderHistory: hasMoreMessages,
      allowPendingAnchorTarget: false,
    });
  }, [pendingAskUser, timelineMessages, hasMoreMessages]);
  const handleJumpToPendingAskSource = useCallback(
    (clientId: string) => {
      const resolveAskAnchor =
        pendingAskUser
        && pendingAskSourceTarget?.resolveAroundAnchor
        && pendingAskSourceTarget.clientId === clientId
          ? {
              persistId: pendingAskUser.persistId,
              requestId: pendingAskUser.requestId,
              questions: pendingAskUser.questions,
            }
          : undefined;
      locateFocusMessage(clientId, resolveAskAnchor ? { resolveAskAnchor } : undefined);
    },
    [locateFocusMessage, pendingAskSourceTarget, pendingAskUser],
  );
  const renderPendingMessage = (message: ChatMessage, pluginUi: import('@/cindy-brain/PluginUiContributions').PluginUiMessageCandidates) => {
    const retained = unsentInputs?.find(({ item }) => item.clientId === message.clientId);
    const visibleIndex = visiblePendingQueue.findIndex((entry) => entry.clientId === message.clientId);
    let entry: QueuedMessage | undefined = visiblePendingQueue[visibleIndex];
    if (retained) {
      const { images, files } = parseUserContent(retained.item.persistedContent);
      entry = { ...retained.item, chatMessage: {
        ...retained.item.chatMessage,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
      }, remoteDelivery: { state: 'failed' } };
    }
    const mutate = (action: 'retry' | 'delete') => {
      if (!sessionId || !retained) return;
      void makerChatStore.mutateUnsentInput(sessionId, { action, clientId: retained.item.clientId, generation: retained.generation })
        .catch(() => toast.error(t('newChat.remoteOutbox.other')));
    };
    const currentRetryRoute = pluginEngineSwitchIntent ?? agentSwitchIntent ?? session;
    const hideRetryDelivery = retained?.retryBlockedByByokBinding === true
      && (!currentRetryRoute || (currentRetryRoute.model === retained.item.createOpts.model
        && (currentRetryRoute.providerId ?? null) === (retained.item.createOpts.providerId ?? null)));
    const mergeCount = mergeableRunLengths.get(message.clientId) ?? 0;
    return entry ? <PendingQueueBubble pluginUi={pluginUi} entry={entry} sessionId={sessionId} viewerAccountId={authUser?.id ?? null} index={visibleIndex} count={visiblePendingQueue.length}
      mergeCount={retained ? 0 : mergeCount} onMerge={all => {
        const ids = visiblePendingQueue.slice(visibleIndex + 1 - (all ? mergeCount : 2), visibleIndex + 1).map(item => item.clientId);
        if (sessionId) void makerChatStore.mergeQueueItems(sessionId, ids)
          .catch(() => toast.error(t('newChat.pendingQueue.mergeUnavailable')));
      }}
      stopIndex={queueStopIndex} holdPerMessage={queueHoldPerMessage} onHold={setQueueHold}
      onReleaseHold={(clientId) => setQueueHold(null, queueHoldPerMessage ? clientId : undefined)}
      editingClientId={activeQueueComposerEdit?.clientId ?? null}
      steeringClientIds={steeringQueueClientIds} editLocks={queueEditLocks} interactionLocks={queueInteractionLocks}
      readOnly={readOnly || queueAbortPending}
      retainedUnsent={!!retained} hideRetryDelivery={hideRetryDelivery ||
        (!!botChatIdentity && !retained && !remoteDeviceId && entry.remoteDelivery?.state === 'unconfirmed')}
      missingWorkdirClientId={retained ? undefined : missingWorkdirClientId}
      simplifiedBotConversation={Boolean(botChatIdentity)} localSend={isLocalUserSend(entry.clientId)}
      editShortcut={!retained && latestEditableQueuedMessage?.clientId === entry.clientId ? '↑' : undefined}
      onEdit={beginQueueComposerEdit}
      onSteer={steerUnsupported ? undefined : steerQueuedMessage} onRemove={removeFromQueue}
      onMove={(clientId, visibleTargetIndex) => {
        moveQueueItem(clientId, mapVisibleQueueTargetIndex(pendingQueue, visiblePendingQueue, visibleTargetIndex));
      }}
      onRetryDelivery={(clientId) => {
        if (retained) mutate('retry');
        else if (sessionId) void makerChatStore.retryRemotePendingMessage(sessionId, clientId);
      }}
      onDiscardDelivery={(clientId, delivery) => {
        if (retained) mutate('delete');
        else if (sessionId) makerChatStore.discardRemotePendingMessage(sessionId, clientId, delivery);
      }}
    /> : null;
  };
  const bannerErrorClientId = showLiveErrorBanner
    ? liveBannerErrorClientId
    : showErrorTailBanner ? errorTailMsg!.clientId : null;
  const retryErrorClientId = !readOnly && !!sessionId && !!dismissedErrorTailMsg
    && dismissedErrorTailMsg.errorReason !== APP_EXIT_INTERRUPTED_REASON
    && dismissedErrorTailMsg.errorReason !== ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON
    && errorTailBannerHiddenFor !== dismissedErrorTailMsg.clientId
    && !recoveryPending && !error && !credentialSwitchWait
    && !isStreaming && !agentStatus.isRunning
    ? dismissedErrorTailMsg.clientId
    : null;
  const composerBlocked = !decisionSending && !isSharedTaskPeer(remoteDeviceId ?? '') && (pendingPlanReview ||
    pendingPermission ||
    (pendingAskUser && askUserViewerState !== 'minimized') ||
    pendingPluginSetup ||
    (pendingIssueConfirm && !remoteDeviceId) ||
    pendingRenameSessionsConfirm ||
    (pendingGhostGrantConfirm && !remoteDeviceId));
  const takeoverMask = sessionId && (sessionBinding.attached || (sessionBinding.unavailable && !remoteDeviceId)) ? (
    <TakeoverMask
      sessionId={sessionId}
      channel={sessionBinding.identity?.channel ?? 'feishu'}
      userId={sessionBinding.identity?.userId ?? null}
      displayName={sessionBinding.displayName}
      unavailable={sessionBinding.unavailable}
      onAlreadyDetached={sessionBinding.refresh}
    />
  ) : null;
  const petScope = localTaskComposer && viewVisible && sessionId && composerDraftKey === sessionId && !getSessionDeviceId(sessionId) &&
    (composerBlocked || (!takeoverMask && !remoteMakeCards.blocked && !cindyMakeComposerPhase && !cindyMakePendingTest && !shareSelectionActive))
    ? sessionId : null;
  const petWaiting = composerBlocked || (!decisionSending && (pendingAskUser || pendingIssueConfirm || pendingGhostGrantConfirm)) ||
    pendingRemoteDesktopConfirmation || pendingInputHandoff || waitingRemoteStart || queuedWaiting ||
    credentialSwitchWait || usageLimitWait || networkRecoveryWait;
  const reselectFailedModel = !composerBlocked && !hideRuntimeControls && !readOnly && !remoteWritesBlocked
    && !sessionBinding.unavailable && !sessionHandoffPreparing && !awaitingSessionCreation && !creationFailed
    && !activeQueueComposerEdit && session?.source !== 'review'
    && !remoteMakeCards.blocked && !cindyMakeComposerPhase && !cindyMakePendingTest && !shareSelectionActive
    ? handleOpenFailedModelPicker : undefined;
  const takeoverPicker = Boolean(takeoverMask && reselectFailedModel && sharedTaskRecovery.modelPickerRequest);
  const showSavedPiInterruptedReplies = isLocalPiExecution(session ?? undefined, rightSidebarDeviceLinkDeviceId);
  const savedInterruptedReply = showSavedPiInterruptedReplies && bannerErrorClientId !== null
    && (!showLiveErrorBanner || bannerErrorClientId === errorPersistId)
    && hasSavedPiInterruptedReply(messages, messages.find(message => message.clientId === bannerErrorClientId)
      ?? (liveErrorPersistedRow?.clientId === bannerErrorClientId ? liveErrorPersistedRow : undefined));
  const queueNotices = <>
            {rejectedByCompanionHome && sessionId && !remoteDeviceId && !botChatIdentity && !readOnly
              ? <RejectedCompanionSessionBanner sessionId={sessionId} /> : null}
            {credentialSwitchWait && !error && (
              <CredentialSwitchWaitBanner
                sessionId={sessionId}
                blockedBySessionIds={credentialSwitchWait.blockedBySessionIds}
                onCancel={(() => {
                  const cancelId = credentialSwitchWait.clientId ?? queueDispatchRow(pendingQueue, queueHoldPerMessage)?.clientId;
                  return cancelId ? () => removeFromQueue(cancelId) : undefined;
                })()}
                style={{ width: '100%' }}
                className="py-1"
              />
            )}

            {showErrorTailBanner && (errorTailKind === 'interrupted' ? (
                <InterruptedTurnBanner
                  onContinue={handleErrorTailContinue}
                  onDismiss={handleErrorTailDismiss}
                  style={{ width: '100%' }}
                />
              ) : (
                <ErrorTailErrorBanner
                  failureId={toolFailureId}
                  pendingModelSwitch={pendingToolModel}
                  onReselectFailedModel={reselectFailedModel}
                  onSwitchModelAndRetry={canSwitchModelForSafetyRefusal ? handleTailSwitchModelAndRetry : undefined}
                  modelSwitchedSinceRefusal={modelSwitchedSinceRefusal}
                  onChooseComputer={sharedTaskRecovery.askAgain}
                  modelGroupSwitch={isTailSafetyRefusalCandidate ? modelGroupSwitch : claudeSessionOwnerRecovery.switchBack}
                  onContinueInCopy={claudeSessionOwnerRecovery.continueInCopy}
                  providerGroupSwitch={providerGroupSwitch}
                  errorText={errorTailText}
                  savedInterruptedReply={savedInterruptedReply}
                  failedInputHasAttachments={failedInputHasAttachments}
                  dismissOnEscape={viewVisible && ownsHardwareTaskActions}
                  errorReason={errorTailMsg?.errorReason}
                  errorCreatedAt={errorTailMsg?.createdAt}
                  usageResetAt={errorTailMsg?.errorUsageResetAt}
                  reconnectHandoff={errorTailMsg?.reconnectHandoff}
                  modelGroupRecoveryStop={errorTailMsg?.modelGroupRecoveryStop}
                  toolLoop={errorTailMsg?.toolLoop}
                  outputLimit={errorTailMsg?.outputLimit}
                  actionRequired={errorTailMsg?.actionRequired}
                  onContinue={handleErrorTailContinue}
                  onCompactAndRecover={handleTailCompactAndRecover}
                  onDismiss={handleErrorTailDismiss}
                  onSilentStopContinue={handleSilentStopContinue}
                  agentKind={session?.agentKind}
                  remoteHostId={session?.remoteHostId ?? undefined}
                  deviceLinkDeviceId={remoteDeviceId}
                agentDeviceId={session?.agentDeviceId}
                  modelId={session?.model}
                  pendingModelId={storedAgentSwitchIntent?.model}
                  providerId={session?.providerId}
                  contextTokens={agentStatus.contextTokens}
                  contextWindow={piOllamaContextWindow}
                  sessionSource={session?.source}
                  onViewBalance={canAccessBilling ? handleViewBalance : undefined}
                  errorSourceProviderId={errorTailMsg?.errorProviderId ?? null}
                  errorSourceProviderName={findPluginEngine(errorPluginEngines ?? [], errorTailMsg?.errorProviderId)?.name}
                  onSwitchToClaudeSubscription={
                    canSwitchToClaudeSubscription ? handleSwitchToClaudeSubscription : undefined
                  }
                  silentEncryptedRetryEnabled={silentEncryptedRetryEnabled}
                  onForkStripEncrypted={
                    !readOnly && canNavigateSession && !isSharedTaskPeer(remoteDeviceId) ? handleForkStripEncrypted : undefined
                  }
                  forkStripEncryptedRunning={forkStripEncryptedRunning}
                  onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                  style={{ width: '100%' }}
                />
              ))}

            {!readOnly &&
              !errorTailMsg &&
              interruptedFromSession &&
              !recoveryPending &&
              !interruptedAwaitingAskClientId &&
              !error &&
              !credentialSwitchWait &&
              !isStreaming &&
              !agentStatus.isRunning &&
              sessionId && (
                <InterruptedTurnBanner
                  onContinue={handleSessionInterruptContinue}
                  onDismiss={handleSessionInterruptDismiss}
                  style={{ width: '100%' }}
                />
              )}

            {!readOnly && sessionId && (
              <TaskLiveScreenNotices sessionId={sessionId} style={{ width: '100%' }} className="py-1" />
            )}

            {sessionId && scheduleSessionInfo?.latestFailedRun && shouldShowFailedScheduleNotice({
              latestFailedRun: scheduleSessionInfo.hasFailedRun ? scheduleSessionInfo.latestFailedRun : null,
              userSendAt: session?.id === sessionId ? session?.userSendAt : undefined,
              activeTurnStartedAt: session?.id === sessionId ? session?.activeTurnStartedAt : undefined,
              lastTurnEndedAt: session?.id === sessionId ? session?.lastTurnEndedAt : undefined,
              readOnly, tailError: !!errorTailMsg, interrupted: !!interruptedFromSession,
              continuationPending: recoveryPending, error: !!error,
              credentialWait: !!credentialSwitchWait, streaming: isStreaming, running: agentStatus.isRunning,
            }) && (
                <UnreadFailedScheduleBanner
                  key={sessionId}
                  dataOwnerId={dataOwnerId}
                  sessionId={sessionId}
                  latestFailedRun={scheduleSessionInfo.latestFailedRun}
                  remote={rightSidebarDeviceLinkDeviceId !== null}
                  allowAiResolve={canDiagnoseError}
                  onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                  style={{ width: '100%' }}
                  className="py-1"
                />
              )}

            {showLiveErrorBanner && (
              <ErrorBanner
                onReselectFailedModel={reselectFailedModel}
                onSwitchModelAndRetry={canSwitchModelForSafetyRefusal ? handleLiveSwitchModelAndRetry : undefined}
                modelSwitchedSinceRefusal={modelSwitchedSinceRefusal}
                onChooseComputer={sharedTaskRecovery.askAgain}
                onResendAfterReroute={reroutedFailedTurn ? handleRetry : undefined}
                error={error}
                failureId={toolFailureId}
                pendingModelSwitch={pendingToolModel}
                savedInterruptedReply={savedInterruptedReply}
                failedInputHasAttachments={failedInputHasAttachments}
                dismissOnEscape={viewVisible && ownsHardwareTaskActions}
                errorReason={liveErrorReason}
                reconnectHandoff={reconnectHandoff}
                modelGroupRecoveryStop={liveRecoveryStop}
                toolLoop={toolLoop}
                outputLimit={outputLimit}
                actionRequired={actionRequired}
                isRecoverable={errorIsRecoverable}
                retryText={errorRetryText}
                queuedSendRecovery={queueHeadRetry && !remoteDeviceId}
                inputNotDispatched={inputNotDispatched}
                failedLocalCodexProviderId={failedLocalCodexProviderId}
                onRetry={handleRetry}
                onCompactAndRecover={handleLiveCompactAndRecover}
                getRecoveryClientId={getCurrentRecoveryClientId}
                onContinueAfterError={canContinueError ? handleContinueAfterError : undefined}
                onSilentStopContinue={handleSilentStopContinue}
                usageLimitWait={usageLimitWait}
                networkRecoveryWait={networkRecoveryWait}
                onCancelUsageLimitWait={cancelUsageLimitWait}
                usageLimitRecovery={liveUsageLimitRecovery}
                modelGroupSwitch={claudeSessionOwnerRecovery.switchBack ?? modelGroupSwitch}
                onContinueInCopy={claudeSessionOwnerRecovery.continueInCopy}
                providerGroupSwitch={providerGroupSwitch}
                onCancel={handleDismissError}
                agentKind={session?.agentKind}
                remoteHostId={session?.remoteHostId ?? undefined}
                deviceLinkDeviceId={remoteDeviceId}
                agentDeviceId={session?.agentDeviceId}
                modelId={session?.model}
                pendingModelId={storedAgentSwitchIntent?.model}
                providerId={session?.providerId}
                contextTokens={agentStatus.contextTokens}
                contextWindow={piOllamaContextWindow}
                sessionSource={session?.source}
                onSwitchToClaudeSubscription={
                  canSwitchToClaudeSubscription ? handleSwitchToClaudeSubscription : undefined
                }
                onViewBalance={canAccessBilling ? handleViewBalance : undefined}
                errorSourceProviderId={liveErrorSourceProviderId}
                errorSourceProviderPending={liveErrorSourceProviderPending}
                errorSourceProviderName={findPluginEngine(errorPluginEngines ?? [], liveErrorSourceProviderId)?.name}
                silentEncryptedRetryEnabled={silentEncryptedRetryEnabled}
                onForkStripEncrypted={
                  !readOnly && canNavigateSession && !isSharedTaskPeer(remoteDeviceId) ? handleForkStripEncrypted : undefined
                }
                forkStripEncryptedRunning={forkStripEncryptedRunning}
                onDiagnose={canDiagnoseError ? handleDiagnoseError : undefined}
                style={{ width: '100%' }}
              />
            )}

  </>;
  const initialCreationKeyRef = useRef<{ draftId: string; settledId?: string } | null>(
    awaitingSessionCreation && sessionId ? { draftId: sessionId } : null,
  );
  if (
    initialCreationKeyRef.current &&
    !awaitingSessionCreation &&
    !initialCreationKeyRef.current.settledId &&
    sessionId &&
    sessionId !== initialCreationKeyRef.current.draftId
  ) {
    initialCreationKeyRef.current.settledId = sessionId;
  }
  const messageStreamKey =
    initialCreationKeyRef.current &&
    (sessionId === initialCreationKeyRef.current.draftId ||
      sessionId === initialCreationKeyRef.current.settledId)
      ? initialCreationKeyRef.current.draftId
      : sessionId;

  const handleAskInSideChat = useCallback(
    (quote: string): Promise<boolean> =>
      sessionId ? openSideChatTab(sessionId, { quote }) : Promise.resolve(false),
    [openSideChatTab, sessionId],
  );
  const { agentDeviceId: contextAgentDeviceId, catalogDeviceId: contextCatalogDeviceId } = resolveContextWindowCatalogRoute({
    taskDeviceId: remoteDeviceId,
    agentDeviceId: taskLocation,
    remoteHostId: session?.remoteHostId,
    controlledAgentLocation,
    catalogHostDeviceId: controlledModelRoute.catalogHostDeviceId,
  });
  const pendingContextCatalog = useDeviceProviders(
    contextCatalogDeviceId && contextCatalogDeviceId !== catalogDeviceId ? contextCatalogDeviceId : undefined,
  );
  const providersContextValue = useMemo(() => ({
    providers: contextCatalogDeviceId === null ? []
      : contextCatalogDeviceId === catalogDeviceId ? providers
      : contextCatalogDeviceId ? pendingContextCatalog.providers : localProviders,
  }), [contextCatalogDeviceId, catalogDeviceId, providers, pendingContextCatalog.providers, localProviders]);
  const pendingMcpSetup = useMcpSetupRequest(sessionId ?? null, !remoteDeviceId && !readOnly);
  const teamCardActionsEnabled = viewVisible && !readOnly && !remoteWritesBlocked;
  const teamCardActions = useMemo(
    () => teamCardActionsEnabled ? { viewId: teamProgressViewId } : null,
    [teamCardActionsEnabled, teamProgressViewId],
  );
  const switchingTask = viewVisible && confirmedSessionId && !firstMessagePreview && !botChatIdentity &&
    !sideChatCreatedAt && !searchJump && !focusedMessageTarget && !hasExplicitOrcaWorkersReveal &&
    readingLocation?.sessionId !== sessionId;
  const embeddedWorker = navigationMode === 'sidebar-embedded' && isOrcaMode && !remoteDeviceId;
  const historyClearedAtMs = session?.clearedAt ? Date.parse(session.clearedAt) : null;
  const cloudScrollbackBotId = resolveCompanionCloudScrollbackBotId({
    botChatIdentity,
    session,
    companionStatus: leadCompanion?.status,
    remoteDeviceId,
    readOnly,
    sideChatCreatedAt,
  });
  const cloudScrollback = useCompanionCloudScrollback({
    enabled: cloudScrollbackBotId !== null,
    botId: cloudScrollbackBotId,
    sessionId: confirmedSessionId,
    localHasMore: hasMoreMessages,
    clearedAtMs: historyClearedAtMs !== null && Number.isFinite(historyClearedAtMs) ? historyClearedAtMs : null,
  });
  locateCloudMessageRef.current = cloudScrollback.loadUntilMessage;
  const handleLoadMoreMessages = useCallback(
    async (automatic?: boolean) => {
      if (hasMoreMessages) {
        const localResult = await loadOlderMessages(automatic);
        if (cloudScrollback.eligible && cloudScrollback.localPrunedBefore !== undefined && confirmedSessionId) {
          let oldestLocalMs: number | null = null;
          for (const msg of makerChatStore.getSnapshot(confirmedSessionId).messages) {
            const parsedMs = msg.createdAt ? Date.parse(msg.createdAt) : Number.NaN;
            if (Number.isFinite(parsedMs) && (oldestLocalMs === null || parsedMs < oldestLocalMs)) {
              oldestLocalMs = parsedMs;
            }
          }
          if (oldestLocalMs !== null && oldestLocalMs < cloudScrollback.localPrunedBefore) {
            await cloudScrollback.loadUpToTime(oldestLocalMs);
          }
        }
        return localResult;
      }
      return cloudScrollback.loadMore();
    },
    [
      hasMoreMessages,
      loadOlderMessages,
      confirmedSessionId,
      cloudScrollback.eligible,
      cloudScrollback.localPrunedBefore,
      cloudScrollback.loadUpToTime,
      cloudScrollback.loadMore,
    ],
  );
  const effectiveHasMoreMessages = hasMoreMessages || cloudScrollback.hasMoreCloud;
  const effectiveIsLoadingMore = isLoadingMore || cloudScrollback.loading;
  const cloudOfflineHeader = cloudScrollback.offlineNotice ? (
    <div
      role="status"
      data-testid="companion-cloud-scrollback-notice"
      className="flex flex-wrap items-center justify-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-1.5 text-12 leading-[1.45] text-[var(--text-secondary)]"
    >
      <span>{t('bots.cloud.earlierOfflineNote')}</span>
      <button
        type="button"
        onClick={() => void cloudScrollback.retry()}
        className="inline-flex min-h-8 items-center rounded px-2 text-12 font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-fast,150ms)] ease-[var(--motion-ease-move)] motion-reduce:transition-none hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-default)]"
      >
        {t('bots.cloud.reload')}
      </button>
    </div>
  ) : null;
  const effectiveMessageStreamHeader = cloudOfflineHeader || messageStreamHeader ? (
    <>
      {cloudOfflineHeader}
      {messageStreamHeader}
    </>
  ) : undefined;
  const streamInstanceKey = JSON.stringify([rightSidebarDeviceLinkDeviceId ?? null, messageStreamKey]);
  const showKeepCurrentModel = storedAgentSwitchIntent?.preparation === 'failed'
    || (queuePaused && visiblePendingQueue.length > 0 && !queueAbortPending
      && !remoteWritesBlocked && !session?.remoteHostId && !session?.agentDeviceId);
  const sessionStreamProps: SessionMessageStreamProps = {
    switchView: switchingTask && (ownsRoute || embeddedWorker)
      ? (isOrcaLeadSessionView || embeddedWorker ? 'collaboration' : 'task')
      : undefined,
    readingLocation: readingLocation?.sessionId === sessionId ? readingLocation : null,
    onResumeTimeline: resumeTimeline,
    onLoadFollowingMessages: loadFollowingMessages,
    onExitReadingLocation: exitReadingLocation,
    onLocateNavTarget: locateNavRailTarget,
    liveSessionId: confirmedSessionId,
    liveChatRealtime: chatRealtime,
    sideChatCreatedAt,
    firstMessagePreview,
    deferredCreationOptimisticMessage: deferredCreationSend?.optimisticMessage,
    pendingQueueLength: pendingQueue.length,
    prependMessages: cloudScrollback.messages,
    pendingMessages,
    renderPendingMessage,
    header: effectiveMessageStreamHeader,
    footer: <>
      {queueNotices}
      {sessionId && !remoteDeviceId && !readOnly && showKeepCurrentModel && agentSwitchWithdrawalToken && (
        <Button
          type="button"
          size="sm"
          tone="quiet"
          compact
          onClick={() => {
            const owner = getDataOwnerGeneration();
            void window.electronAPI.maker.withdrawFailedAgentSwitch(sessionId, agentSwitchWithdrawalToken).catch(() => {
              if (isDataOwnerGenerationCurrent(owner)) toast.error(t('ipcError.INTERNAL'));
            });
          }}
        >
          {t('newChat.chatInput.agentSwitch.keepCurrentModel')}
        </Button>
      )}
      {queueAbortPending && <div role="status" className="flex min-h-8 items-center gap-2 text-12 text-[var(--text-secondary)]"><Spinner size={14} />{t('newChat.pendingQueue.stopping')}</div>}
      {effectiveQueuePaused && visiblePendingQueue.length > 0 && !queueAbortPending && <div className="flex items-center justify-between gap-2 py-2 text-12 text-[var(--text-secondary)]">
        <span>{t(queuePaused ? 'newChat.pendingQueue.pausedFooter' : 'newChat.pendingQueue.executionPausedFooter')}</span>
        <button
          type="button"
          disabled={readOnly || hasBlockingQueueLock}
          onClick={resumeQueue}
          className="min-h-8 rounded-lg px-2 enabled:hover:bg-[var(--surface-hover)] disabled:cursor-default disabled:opacity-50"
        >
          {t('newChat.pendingQueue.resumeAction')}
        </button>
      </div>}
      {steerUnsupported && visiblePendingQueue.length > 0 && agentStatus.isRunning && !effectiveQueuePaused && !queueAbortPending && (
        <div role="status" className="flex min-h-8 items-center py-2 text-12 text-[var(--text-secondary)]">
          {t('newChat.pendingQueue.steerUnsupportedNotice')}
        </div>
      )}
      {pendingMcpSetup ? <McpSetupPrompt key={pendingMcpSetup.requestId} request={pendingMcpSetup} teammate={!!botChatIdentity} /> : null}
    </>,
    sessionId,
    quoteDraftKey: draftKeyProp ? composerDraftKey : undefined,
    sessionTitle: session?.title ?? null,
    agentKind: session?.agentKind,
    remoteHostId: session?.remoteHostId ?? null,
    ownerDeviceId: rightSidebarDeviceLinkDeviceId,
    viewerAccountId: authUser?.id ?? null,
    catalogDeviceId: controlledAgentDeviceId ?? remoteDeviceId ?? agentDeviceId ?? selfDeviceId,
    errorProviderDirectory,
    sessionSource: session?.source,
    canConfigureAutoReview: Boolean(session) && !readOnly && !remoteDeviceId && !session?.remoteHostId && !session?.agentDeviceId,
    canOpenPluginSettings: Boolean(session) && !readOnly && !remoteDeviceId && !session?.remoteHostId && !session?.agentDeviceId,
    readOnly: readOnly || remoteWritesBlocked,
    onDiagnoseError: canDiagnoseError ? handleDiagnoseError : undefined,
    workingDir: session?.workingDir ?? '',
    assistantAvatar: botAssistantAvatar,
    liveAssistantAvatar: botLiveAssistantAvatar,
    simplifiedBotConversation: Boolean(botChatIdentity),
    foldsSilentTurns: isCompanionMainChat(botChatIdentity),
    botUnreadBoundaryAt: botChatIdentity ? botUnreadBoundaryAt : null,
    onBotReadThrough: viewVisible && onBotReadThrough ? reportReadThrough : undefined,
    messages: timelineMessages,
    activeErrorClientId: bannerErrorClientId,
    retryErrorClientId,
    onRetryError: handleDismissedErrorRetry,
    onViewBalance: canAccessBilling ? handleViewBalance : undefined,
    onReselectFailedModel: !isStreaming && !agentStatus.isRunning ? reselectFailedModel : undefined,
    showSavedPiInterruptedReplies,
    activeVoiceCallId,
    historyVisibleAfter: sideChatCreatedAt ? new Date(sideChatCreatedAt).getTime() : undefined,
    onAskInSideChat: !readOnly && sessionId && !sideChatBlockedKey
      ? handleAskInSideChat : undefined,
    cindyMakeSessionId: session?.source === 'cindy-make' ? sessionId : undefined,
    cindyMakeCompletionInComposer: session?.source === 'cindy-make' && (remoteMakeCards.supported || (!remoteDeviceId && !readOnly && typeof window.electronAPI.cindyMakeTest === 'function')),
    historyLoaded: historyLoaded || !!firstMessagePreview || awaitingSessionCreation || creationFailed,
    historyReadSource,
    historyCleared: Boolean(session?.clearedAt),
    historyClearedAtMs: session?.clearedAt ? Date.parse(session.clearedAt) : null,
    taskUpdates,
    subagentRunStatuses,
    settledSubagentTurn,
    isSessionStreaming: isStreaming || pluginEngineBackgroundWork,
    isPlanTurnWorking,
    continuationTurnClientId,
    continuationInFlightProjectionCapability,
    onLoadMore: handleLoadMoreMessages,
    isLoadingMore: effectiveIsLoadingMore,
    hasMoreMessages: effectiveHasMoreMessages,
    hasMoreLocalMessages: hasMoreMessages,
    historyWindowHasIsland,
    bottomPadding: overlayHeight,
    bottomCenterClearanceOffset,
    contentWidth: messageWidth,
    getContentWidth: getMessageWidth,
    focusMessageClientId: focusedMessageTarget?.clientId ?? null,
    focusMessageRequestId: focusedMessageTarget?.requestId ?? 0,
    onJumpToMessage: locateFocusMessage,
    reopenAskClientId: interruptedAwaitingAskClientId,
    pendingQueueClientIds,
    pendingAskUserRequestIds,
    forkOrigin: sideChatCreatedAt ? undefined : forkOrigin,
    onOpenForkOrigin: handleOpenForkOrigin,
    isLocalUserSend,
    ownsHardwareScrollActions: ownsHardwareTaskActions,
    onInlinePlanVisibilityChange: handleInlinePlanVisibilityChange,
  };
  const messageStreamEl = (
    <OrcaTeamCardActionsContext.Provider value={teamCardActions}>
    <BotChatQuoteProvider value={botChatQuote}>
    <MessageReadAloudContext.Provider value={messageReadAloud.value}>
    <RetainedSessionMessageStreams
      activeKey={streamInstanceKey}
      sessionId={sessionId}
      retainable={Boolean(sessionId && !awaitingSessionCreation && !creationFailed && !remoteDeviceId && !rightSidebarDeviceLinkDeviceId && !embeddedWorker)}
      streamProps={sessionStreamProps}
      renderStream={(props) => <SessionMessageStream {...props} />}
    />
    </MessageReadAloudContext.Provider>
    </BotChatQuoteProvider>
    </OrcaTeamCardActionsContext.Provider>
  );

  const allowReviewSend = ownsRoute && viewVisible && sessionId && session?.id === sessionId &&
    session.workingDir && !readOnly && !isSharedTaskPeer(rightSidebarDeviceLinkDeviceId ?? '') &&
    !remoteWritesBlocked && !remoteHandoffPreparing && !sessionHandoffPreparing && !awaitingSessionCreation &&
    !worktreePreparing && !creationFailed && !deferredCreationSend && !activeQueueComposerEdit &&
    !composerBlocked && !takeoverMask && !remoteMakeCards.blocked && !cindyMakeInputLocked &&
    !shareSelectionActive && session.source !== 'review';
  useReviewSender(sessionId ?? '', rightSidebarDeviceLinkDeviceId ?? null, allowReviewSend && session
    ? async (text, current) => {
      const device = rightSidebarDeviceLinkDeviceId ?? null;
      const beforeEnqueue = async () => current() && (getStickySessionDeviceId(session.id) ?? null) === device;
      if (!await beforeEnqueue()) return false;
      return sendReviewMessage(!!device, receipt => handleSend(
        text, session.model, session.effort as Effort, session.permissionMode as PermissionMode,
        undefined, undefined, {
          literalText: true, independent: true, slashCommandRanges: [], beforeEnqueue,
          providerId: session.providerId, ...receipt,
        },
      ));
    } : null);

  const quickSend = useMemo<SessionQuickSend>(() => ({
    send: async (text, options) => {
      if (!session) return false;
      return (await handleSend(text, session.model, session.effort as Effort, session.permissionMode as PermissionMode, undefined, undefined, { ...options, ...(options?.literalText ? { slashCommandRanges: [] } : {}) })) !== false;
    },
    callPlugin: async (request) => {
      if (!session) return { ok: false, message: '' };
      if (!remoteDeviceId) return window.electronAPI.maker.answerPluginCall(session.id, request);
      try {
        return await window.electronAPI.deviceLink.invoke(remoteDeviceId, RICH_ANSWER_CALL_CHANNEL, [session.id, request]) as RichPluginCallResult;
      } catch (error) {
        if (/CHANNEL_NOT_ALLOWED/.test(error instanceof Error ? error.message : String(error)))
          return { ok: false, message: t('richAnswer.callNeedsDesktopUpdate') };
        throw error;
      }
    },
  }), [handleSend, session, remoteDeviceId, t]);
  const messageStreamWithQuickSend = (
    <SessionQuickSendProvider value={readOnly || cindyMakeInputLocked ? null : quickSend}>{messageStreamEl}</SessionQuickSendProvider>
  );

  const originDeviceId = rightSidebarDeviceLinkDeviceId ?? null;
  const originAccessAvailable = !readOnly && !remoteSessionUnavailable && !isSharedTaskPeer(originDeviceId ?? '');
  const showComposerHeader = hasComposerHeader && !session?.remoteHostId && !originDeviceId;
  const composerCenter = (
    <>
      <PinnedPlanPanel
        sessionId={sessionId ?? null}
        messages={sideChatMessages}
        animated={isPlanTurnWorking}
        streaming={isStreaming}
        width={inputWidth}
        inlinePlanVisibility={inlinePlanVisibility}
        taskHistoryMayBeIncomplete={!historyLoaded || hasMoreMessages || historyWindowHasIsland}
        visible={showComposerPlan}
        className="mb-0"
      />
    </>
  );

  const content = (
    <>
      <SessionRightSidebarRegistration
        ownsRoute={ownsRoute}
        readOnly={readOnlyProp || !!session?.taskMove}
        sessionId={sessionId}
        workdir={session?.workingDir ?? ''}
        remoteHostId={session?.remoteHostId ?? null}
        deviceLinkDeviceId={rightSidebarDeviceLinkDeviceId}
        subagentsAvailable={session ? (session.agentKind === 'pi' && !session.remoteHostId) || subagentRunsPresent : undefined}
        initialCollapsed={shouldFirstFrameRevealOrcaWorkers ? false : undefined}
        writeInitialCollapsedRecord={shouldFirstFrameRevealOrcaWorkers}
        partnerScope={Boolean(botChatIdentity)}
        setAvailable={setRightSidebarAvailable}
        setSessionId={setRightSidebarSessionId}
        setWorkdir={setRightSidebarWorkdir}
      />
      <section
        className="relative flex h-full w-full flex-col bg-content-area"
        data-pet-bounds=""
        data-plugin-ui-task={!session?.remoteHostId && !session?.deviceLinkDeviceId ? sessionId : undefined}
        aria-label={t('ccAgent.layout.chatDropAreaAria')}
        onDragEnter={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer) || hasSplitGroupSessionType(e.dataTransfer.types)) return;
          e.preventDefault();
          e.stopPropagation();
          if (cindyMakeInputLocked) return;
          dragCounterRef.current += 1;
          if (dragCounterRef.current === 1) setIsDragOver(true);
        }}
        onDragOver={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer) || hasSplitGroupSessionType(e.dataTransfer.types)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = cindyMakeInputLocked ? 'none' : 'copy';
        }}
        onDragLeave={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer) || hasSplitGroupSessionType(e.dataTransfer.types)) return;
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current -= 1;
          if (dragCounterRef.current === 0) setIsDragOver(false);
        }}
        onDrop={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer) || hasSplitGroupSessionType(e.dataTransfer.types)) return;
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current = 0;
          setIsDragOver(false);
          if (cindyMakeInputLocked) return;
          if (isGlobalDropIntercepted(e.nativeEvent)) return;
          if (
            consumeComposerMentionDrop(e.dataTransfer, {
              addFileMention: attachmentState.addFileMention,
              addFolderPath: attachmentState.addFolderPath,
            })
          ) {
            return;
          }
          const ghostMediaUri = getGhostMediaHandoverFromDataTransfer(e.dataTransfer);
          if (ghostMediaUri) {
            if (sessionId) void attachGhostMediaToSession(ghostMediaUri, sessionId, t);
            return;
          }
          const attachDroppedItems = (items: Pick<DroppedFileItems, 'files' | 'directories'>) => {
            for (const directory of items.directories) {
              let folderPath = '';
              try {
                folderPath = window.electronAPI.getFilePath(directory);
              } catch {
              }
              if (folderPath) attachmentState.addFolderPath(folderPath, directory);
            }
            if (items.files.length > 0) attachmentState.addFiles(items.files);
          };
          const droppedItems = getDroppedFileItems(e.dataTransfer);
          attachDroppedItems(droppedItems);
          if (droppedItems.unclassified.length > 0) {
            void classifyUnclassifiedDroppedItems(droppedItems.unclassified, {
              getFilePath: (file) => window.electronAPI.getFilePath(file),
              classifyPath: (path) =>
                window.electronAPI.localDb.sessionShare.classifyPath({ path }),
            }).then(attachDroppedItems);
          }
        }}
      >
        {ownsRoute && session ? (
          botChatIdentity ? (
            <BotSessionContentHeaderRegistration bot={botChatIdentity} />
          ) : (
            <SessionContentHeaderRegistration
              session={session}
              remoteSessionUnavailable={remoteSessionUnavailable}
              remoteSyncing={remoteLoading === 'syncing'}
              readOnly={readOnly}
            />
          )
        ) : null}
        {showTaskActionBar && <TaskActionBar syncing={remoteLoading === 'inline-syncing'} />}
        {ownsRoute && session?.sideChatPromoted && (
          <LinkedSideChatOrigin
            key={JSON.stringify([session.id, session.parentSessionId, originDeviceId, originAccessAvailable])}
            childId={session.id}
            parentId={session.parentSessionId ?? null}
            deviceId={originDeviceId}
            parentAccessAvailable={originAccessAvailable}
            archived={session.status !== 'active'}
          />
        )}
        {showOrcaLeadIdentityBar && (
          <div className="flex h-8 shrink-0 select-none items-center justify-between gap-2 border-b border-border/40 px-3 text-11 font-medium leading-none text-muted-foreground">
            <span className="min-w-0 flex flex-1 items-center gap-1.5 truncate">
              {leadCompanion ? (
                <BotAvatar bot={leadCompanion} size="xs" className="h-[18px] w-[18px] text-10" />
              ) : (
                <VendorIcon
                  vendor={leadVendor}
                  size={leadVendor === 'cc' ? 14 : 13}
                  className="text-current"
                  iconDataUrl={leadAgentKind === 'acp' ? leadPluginIdentity.iconDataUrl : undefined}
                />
              )}
              <span className="min-w-0 truncate">{leadPaneLabel}</span>
            </span>
            {leadCompanion && carriedSourceContext && (
              <button
                type="button"
                onClick={() => navigate(`/cc-agent/${carriedSourceContext.sessionId}`)}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-normal text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
              >
                <span>{t('orca.split.carriedSourceContextBadge')}</span>
                <span aria-hidden>↗</span>
              </button>
            )}
          </div>
        )}

        {remoteSync.suspectStall ? (
          <RemoteSessionBanner
            status={remoteSync.appNotRunning ? 'app-not-running' : 'suspect-stall'}
            onResync={remoteSync.resync}
            onFinalize={remoteSync.forceFinalize}
          />
        ) : showRemoteConnectionNotice ? (
          <RemoteSessionBanner
            status={
              remoteLinkIssue?.kind === 'unstable'
                ? 'reconnecting'
                : remoteConn === 'identity-untrusted'
                  ? 'identity-untrusted'
                  : remoteConn === 'host-offline'
                    ? 'host-offline'
                    : remoteConn === 'degraded'
                      ? 'degraded'
                      : remoteConn === 'reconnecting'
                        ? 'reconnecting'
                        : remoteSync.appNotRunning
                          ? 'app-not-running'
                          : 'sync-halted'
            }
            issue={remoteLinkIssue}
            onResync={remoteSync.resync}
            onOpenSettings={() => navigate('/settings?tab=remote-control')}
          />
        ) : null}

        {creationPreview?.editAfterFailure && <div role="alert" className="flex items-center justify-center gap-2 text-13 text-muted-foreground">
          {creationPreview.failureMessage ?? t('ccAgent.draft.createSessionFailed')}
          <Button variant="secondary" onClick={creationPreview.editAfterFailure}>{t('ccAgent.draft.directoryRecovery.edit')}</Button>
        </div>}
        {remoteLoading === 'loading' && <RemoteSessionLoading />}
        {sessionId && !remoteDeviceId && !botChatIdentity && !firstMessagePreview && !historyLoaded && !messages.length && !pendingQueue.length && (
          <LocalHistoryLoading key={sessionId} sessionId={sessionId} />
        )}
        {!showTaskActionBar && remoteLoading === 'inline-syncing' && (
          <RemoteSessionLoading
            compact
            reserveCornerActions={ownsRoute && !compactToolbar && !inCompanionSplitPane}
          />
        )}

        {isDragOver && (
          <div
            className="pointer-events-none absolute inset-0 z-float"
            style={{
              backgroundColor: 'var(--drop-overlay-bg)',
              border: '2px dashed var(--drop-overlay-border)',
            }}
          />
        )}

        {ownsWindowRoute && handoffFrom && !handoffPillDismissed && (
          <div className="shrink-0 px-4 pt-3">
            <div className="mx-auto" style={{ maxWidth: messageWidth ?? 880 }}>
              <HandoffSourcePill
                dispatcherSessionId={handoffFrom.dispatcherSessionId}
                dispatcherTitle={handoffFrom.dispatcherTitle}
                onReturn={handleReturnToDispatcher}
                onDismiss={() => setHandoffPillDismissed(true)}
              />
            </div>
          </div>
        )}

        {viewVisible && sessionId && !remoteDeviceId && !isRemoteWorktreeSession && <AuxiliaryModelHealthBanner sessionId={sessionId} />}

        <DiffPanelContainer
          className="wallpaper-message-viewport relative min-h-0 flex-1"
          data-plugin-ui-element="messages"
          data-plugin-ui-selection-task={viewVisible && localTaskComposer ? confirmedSessionId : undefined}
        >
          {import.meta.env.DEV ? (
            <Profiler id="message-stream" onRender={onStreamProfile}>
              {messageStreamWithQuickSend}
            </Profiler>
          ) : (
            messageStreamWithQuickSend
          )}
          {botChatIdentity && isBotOpeningPending({ invitationStage: botInvitationStage, historyLoaded, messageCount: messages.length }) ? (
            <BotOpeningPending name={botChatIdentity.name} bottomInset={overlayHeight} />
          ) : null}
        </DiffPanelContainer>

        <div
          ref={overlayRef}
          style={{ left: inputPad, right: inputPad }}
          className="pointer-events-none absolute bottom-0 flex flex-col items-center"
        >
          <div className="pointer-events-none h-8 w-full">
            <div className="wallpaper-composer-fade h-full w-full bg-gradient-to-t from-[hsl(var(--content-area))] to-transparent" />
          </div>

          <div className="wallpaper-composer-zone pointer-events-auto flex w-full flex-col items-center bg-[hsl(var(--content-area))] pb-5">
            <div
              className="mx-auto grid grid-cols-1 grid-rows-1 items-center"
              style={{ width: inputWidth }}
            >
              {!planReviewVisible ? (
                <SessionRunningStatusBar
                  key={sessionId}
                  liveSessionId={confirmedSessionId}
                  agentKind={session?.agentKind}
                  waitingRemoteStart={waitingRemoteStart}
                  sessionKey={sessionId ?? null}
                  clockDeviceId={turnActiveDeviceId}
                  clockOnline={viewVisible && (remoteConn === 'local' || remoteConn === 'connected')}
                  lastStartedAt={agentStatus.lastStartedAt ?? null}
                  endedAt={session?.id === sessionId ? session?.lastTurnEndedAt ?? null : null}
                  status={composerStatus}
                  reconnectStatus={reconnectStatus}
                  preparing={waitingRemoteStart || queuedWaiting}
                  queuedWaiting={queuedWaiting}
                  startedAt={waitingRemoteStart ? null : agentStatus.startedAt}
                  visible={composerRuntimeVisible}
                  inputWidth={inputWidth}
                  sideTaskRunning={agentStatus.sideTaskRunning ?? false}
                  backgroundTasksRunning={backgroundTasksActive}
                  backgroundPluginEngine={composerBackground.continuingWork}
                  workflowStatus={runningWorkflow ? composerStatus : undefined}
                  backgroundBashOnlyCount={
                    backgroundModelActive ? 0 : backgroundBashTasks.length
                  }
                  backgroundBashWorkCount={
                    backgroundModelActive ? 0 : countWorkingBashTasks(backgroundBashTasks)
                  }
                  backgroundStopping={
                    backgroundActivity.stopping ||
                    backgroundBash.stopping ||
                    remoteBackground.stopping
                  }
                  suppressDone={showLiveErrorBanner || showErrorTailBanner}
                  suppressContent={planReviewVisible || errorReason === 'unexecuted-tool-markup'}
                  viewVisible={viewVisible}
                  backgroundCommands={
                    sessionId && !backgroundModelActive && backgroundBashTasks.length > 0
                      ? { sessionId, tasks: backgroundBashTasks }
                      : undefined
                  }
                  onStopBackgroundTasks={() => {
                    if (remoteDeviceId) void remoteBackground.stopAll();
                    else if (backgroundActivity.active || composerBackground.executorWork) void backgroundActivity.stopAll();
                    else void backgroundBash.stopAll();
                  }}
                  rightLeadingSlot={null}
                  centeredSlot={composerCenter}
                  composerHeaderRef={showComposerHeader ? setComposerHeaderTarget : undefined}
                  className="col-start-1 row-start-1"
                />
              ) : <ComposerCenterGroup>{composerCenter}</ComposerCenterGroup>}
            </div>

            {viewVisible && activeReconnect?.providerGuidance && (
              <div role="status" className="text-12 text-muted-foreground" style={{ width: inputWidth }}>
                {activeReconnect.providerGuidance}
              </div>
            )}

            {viewVisible && !readOnly && sessionId && localTaskComposer && !botChatIdentity && !session?.agentDeviceId && (
              <SessionRecapCard
                sessionId={sessionId}
                ownerKey={dataOwnerGeneration}
                active={historyLoaded}
                busy={(isStreaming || agentStatus.isRunning) && !pendingAskUser && !pendingPlanReview}
                style={{ width: inputWidth }}
              />
            )}

            {viewVisible && session && !readOnlyProp && (
              <TaskMoveBanner session={session} style={{ width: inputWidth }} />
            )}

            {viewVisible && !readOnly && sessionId && localTaskComposer && !session?.agentDeviceId && (
              <WorktreeCheckoutNotice
                sessionId={sessionId}
                style={{ width: inputWidth }}
                canRequestCheckout={readOnlySnapshot && !pluginEngineTask &&
                  (session?.agentKind === 'codex' || session?.agentKind === 'cc') &&
                  !composerBlocked && !takeoverMask && !activeQueueComposerEdit && !cindyMakeInputLocked &&
                  !shareSelectionActive && !isAgentBusy}
              />
            )}

            {viewVisible && !readOnly && sessionId && localTaskComposer && !session?.agentDeviceId && (
              <WorktreeBaseStaleBanner
                key={sessionId}
                sessionId={sessionId}
                busy={isStreaming || agentStatus.isRunning}
                style={{ width: inputWidth }}
              />
            )}

            {viewVisible && !readOnly && sessionId && localTaskComposer && !session?.agentDeviceId && (
              <WorktreeDependenciesBanner sessionId={sessionId} style={{ width: inputWidth }} />
            )}

            {viewVisible && !readOnly && sessionId && rightSidebarDeviceLinkDeviceId !== undefined && !isStreaming && !agentStatus.isRunning && (
              <WorktreeRestoreBanner
                key={JSON.stringify([rightSidebarDeviceLinkDeviceId, sessionId])}
                deviceId={rightSidebarDeviceLinkDeviceId}
                online={rightSidebarDeviceLinkDeviceId === null || remoteConn === 'connected'}
                sessionId={sessionId}
                recheckKey={worktreeRestoreRecheckKey}
                style={{ width: inputWidth }}
              />
            )}

            {(session?.agentKind === 'cc' || session?.agentKind === 'pi') &&
              session?.remoteHostId && (
                <UpgradeBanner
                  hostId={session.remoteHostId}
                  agent={session.agentKind === 'pi' ? 'pi' : 'cc'}
                  sessionId={session.id}
                  style={{ width: inputWidth }}
                  className="py-1"
                />
              )}

            <ConnectProviderBanner
              style={{ width: inputWidth }}
              className="py-1"
              remote={!!remoteDeviceId || !!session?.remoteHostId || !!(
                pendingAgentDeviceId !== undefined ? pendingAgentDeviceId : agentDeviceId
              )}
            />

            <div
              className="relative mx-auto flex flex-col items-center gap-2.5"
              style={{ width: inputWidth }}
              data-chat-composer-stack
            >
              {viewVisible && !readOnly && sessionId && botChatIdentity?.canonicalChat === true ? (
                <MainChatDecisionReminder key={sessionId} bot={botChatIdentity} sessionId={sessionId} />
              ) : null}
              {!readOnly && sessionId && <McpAppPermissionPrompt sessionId={sessionId} floating />}
              {!hideRuntimeControls && !readOnly && !session?.remoteHostId && (
                <PluginUiEnablePrompt key={`${sessionId}:${remoteDeviceId ?? agentDeviceId ?? 'local'}`} deviceId={remoteDeviceId ?? agentDeviceId ?? undefined} />
              )}
              <div className="contents" data-plugin-ui-keep-visible>
              <InteractionPromptHost
                hasInteraction={
                  !!(
                    pendingPlanReview ||
                    pendingPermission ||
                    pendingAskUser ||
                    pendingPluginSetup ||
                    pendingIssueConfirm ||
                    pendingRenameSessionsConfirm ||
                    pendingGhostGrantConfirm ||
                    pendingRemoteDesktopConfirmation ||
                    pendingInputHandoff
                  )
                }
                placeholder={decisionSending ? null :
                  <div className="w-full rounded-xl border border-dashed border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))] px-4 py-3 text-center text-12 text-[var(--cmd-palette-item-meta)]">
                    {t('ccAgent.layout.waitForReply')}
                  </div>
                }
              >
                <div className={decisionSending ? 'hidden' : 'contents'}>
                {isSharedTaskPeer(remoteDeviceId ?? '') &&
                !pendingPlanReview && !pendingPermission && !pendingAskUser &&
                (pendingPluginSetup || pendingIssueConfirm || pendingRenameSessionsConfirm || pendingGhostGrantConfirm || pendingRemoteDesktopConfirmation) ? (
                  <div className="space-y-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 text-[var(--text-primary)]">
                    <p className="text-13 text-[var(--text-secondary)]">{t('sharedTask.waitingHost')}</p>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-13">{JSON.stringify(pendingPluginSetup ?? pendingIssueConfirm ?? pendingRenameSessionsConfirm ?? pendingGhostGrantConfirm ?? pendingRemoteDesktopConfirmation, null, 2)}</pre>
                  </div>
                ) : pendingPlanReview ? (
                  <PlanReviewCards
                    key={sessionId}
                    pending={pendingPlanReview}
                    onAnnotationsChange={setPlanReviewAnnotations}
                    viewerState={planViewerState}
                    workingDir={session?.workingDir ?? ''}
                    lastExpandedState={lastExpandedPlanViewerState}
                    onStateChange={setPlanViewerState}
                    onPlanContentChange={updatePlanContent}
                    onCancel={cancelPlanReview}
                    onRespond={respondToPlanReview}
                    keyboardShortcutsEnabled={ownsHardwareTaskActions && !decisionSending}
                    inputDeviceActionsEnabled={ownsHardwareTaskActions && !decisionSending}
                  />
                ) : pendingPermission ? (
                  <PermissionPrompt
                    permission={pendingPermission}
                    allowPersistentGrant={!remoteDeviceId || (!isSharedTaskPeer(remoteDeviceId) && !isScopedPeer(remoteDeviceId))}
                    keyboardShortcutsEnabled={ownsHardwareTaskActions && !decisionSending}
                    inputDeviceActionsEnabled={ownsHardwareTaskActions && !decisionSending}
                    companion={botChatIdentity}
                    onRespond={respondToPermission}
                  />
                ) : pendingAskUser ? (
                  <AskUserQuestionPrompt
                    keyboardShortcutsEnabled={ownsHardwareTaskActions && !decisionSending}
                    voiceBridge={voiceModeOpen && voiceQuestionVisible && !decisionSending ? voiceQuestionBridge : undefined}
                    voiceShortcutPreferred={isOrcaLeadSessionView}
                    hostVisible={viewVisible && !decisionSending}
                    allowImageAttachments={!remoteDeviceId && !session?.remoteHostId}
                    sessionId={sessionId}
                    workingDir={session?.workingDir ?? ''}
                    remoteHostId={session?.remoteHostId}
                    pending={pendingAskUser}
                    pendingQuestions={pendingAskUserQueue}
                    onSelectQuestion={selectAskUserQuestion}
                    sourceContextTarget={pendingAskSourceTarget}
                    onJumpToMessage={handleJumpToPendingAskSource}
                    onAnswer={answerUserQuestion}
                    viewerState={askUserViewerState}
                    onViewerStateChange={setAskUserViewerState}
                    draft={askUserDraft}
                    onDraftChange={setAskUserDraft}
                  />
                ) : pendingPluginSetup ? (
                  <PluginSetupPrompt
                    pending={pendingPluginSetup}
                    remoteDeviceId={remoteDeviceId ?? undefined}
                    viewerState={pluginSetupViewerState}
                    commandInFlight={pluginSetupCommandInFlight}
                    commandError={pluginSetupCommandError}
                    remote={!!remoteDeviceId}
                    onViewerStateChange={setPluginSetupViewerState}
                    onCommand={respondToPluginSetup}
                  />
                ) : pendingIssueConfirm && sessionId ? (
                  <IssueConfirmCard
                    key={`${sessionId}:${pendingIssueConfirm.requestId}`}
                    sessionId={sessionId}
                    pending={pendingIssueConfirm}
                    onRespond={respondToIssueConfirm}
                  />
                ) : pendingRenameSessionsConfirm ? (
                  <RenameSessionsConfirmCard
                    keyboardShortcutsEnabled={ownsHardwareTaskActions}
                    pending={pendingRenameSessionsConfirm}
                    onRespond={respondToRenameSessionsConfirm}
                  />
                ) : pendingGhostGrantConfirm ? (
                  <GhostGrantConfirmCard
                    key={pendingGhostGrantConfirm.requestId}
                    pending={pendingGhostGrantConfirm}
                    onRespond={respondToGhostGrantConfirm}
                    readOnly={readOnly}
                    sshTask={isRemoteSession}
                    shortcutsEnabled={!readOnly && viewVisible && ownsHardwareTaskActions && !decisionSending}
                  />
                ) : pendingInputHandoff && sessionId && !isSharedTaskPeer(remoteDeviceId ?? '') ? (
                  <InputHandoffCard
                    key={pendingInputHandoff.requestId}
                    sessionId={sessionId}
                    snapshot={pendingInputHandoff}
                    remote={!!remoteDeviceId}
                  />
                ) : pendingRemoteDesktopConfirmation ? (
                  <RemoteDesktopConfirmationNotice
                    key={pendingRemoteDesktopConfirmation.requestId}
                  />
                ) : null}
                </div>
              </InteractionPromptHost>
              </div>
              {sessionId && !remoteDeviceId && !readOnly ? (
                <RestoredQuestionsBar sessionId={sessionId} liveQuestionActive={Boolean(pendingAskUser || pendingPermission || pendingPlanReview)} />
              ) : null}
              {!hideRuntimeControls && !isSharedTaskPeer(remoteDeviceId ?? '') && !session?.taskMove && <GoalIndicator sessionId={sessionId} />}
              {voiceSurfaceAvailable && sessionId ? (
                <VoiceCallComposerSlot sessionId={sessionId} questionBridge={voiceQuestionVisible ? voiceQuestionBridge : undefined} blocked={voicePageBlocked} openTask={openVoiceTask} />
              ) : null}
              <TaskComposerPet scope={petScope} activity={petWaiting ? 'waiting' : isAgentBusy ? 'running' : error ? 'failed' : 'idle'}>
              {composerBlocked ? null : takeoverMask && !takeoverPicker ? takeoverMask : remoteMakeCards.blocked ? (
                <SessionResourceCards state={remoteMakeCards} />
              ) : cindyMakeComposerPhase ? (
                <CindyMakeComposerMask
                  phase={cindyMakeComposerPhase}
                  report={cindyMakePreparation?.report}
                  request={cindyMakePreparation?.request}
                  readOnly={readOnly || Boolean(remoteDeviceId)}
                />
              ) : cindyMakePendingTest && sessionId ? (
                <CindyMakeTestCard
                  key={cindyMakePendingTest.completionId}
                  sessionId={sessionId}
                  completionId={cindyMakePendingTest.completionId}
                  meta={cindyMakePendingTest.meta}
                  onContinue={() =>
                    cindyMakeEditing.continueEditing(cindyMakePendingTest.completionId)
                  }
                />
              ) : shareSelectionActive && sessionId ? (
                <ShareSelectionBar
                  sessionId={sessionId}
                  barWidth={inputWidth}
                  getContentWidth={getMessageWidth}
                />
              ) : (
                <>
                {takeoverMask}
                {projectSettingsOpen && session && (
                  <SessionProjectSettingsDialog key={session.id} session={session}
                    onClose={() => setProjectSettingsOpen(false)} />
                )}
                <ChatInput
                  onOpenProjectSettings={(projectInfo?.settingsVersion ?? 0) >= 6 && session?.workspaceKind === 'project' &&
                    !isSharedTaskPeer(session.deviceLinkDeviceId ?? '')
                    ? () => setProjectSettingsOpen(true) : undefined}
                  sessionModelPickRef={sessionModelPickRef}
                  {...(taskModelGroups ? { modelGroups: taskModelGroups } : {})}
                  readModelGroupDevices={modelGroupsInTask && viewVisible && modelGroupsTaskDeviceId ? deviceTaskModelGroups.read : undefined}
                  key={takeoverPicker ? 'takeover-picker' : 'composer'}
                  modelPickerOnly={takeoverPicker}
                  onModelPickerSelectionApplied={handleModelPickerSelectionApplied}
                  modelPickerRequest={sharedTaskRecovery.modelPickerRequest}
                  onModelPickerRequestConsumed={takeoverPicker ? undefined : sharedTaskRecovery.consumeModelPickerRequest}
                  onModelPickerIdleClose={takeoverPicker
                    ? (info) => {
                        clearFailedModelPickerRecoveryIfIdle(info);
                        sharedTaskRecovery.consumeModelPickerRequest(sharedTaskRecovery.modelPickerRequest);
                      }
                    : handleModelPickerIdleClose}
                  topSlot={cindyMakeRecoveryId && session ? (
                    <CindyMakeEditingActions
                      key={`${session.id}:${cindyMakeRecoveryId}`}
                      sessionId={session.id}
                      messageId={cindyMakeRecoveryId}
                    />
                  ) : pendingReplyQuote && sessionId ? (
                    <BotChatQuoteComposerPreview sessionId={sessionId} quote={pendingReplyQuote}
                      getMessage={getQuoteMessage} names={botQuoteNames} />
                  ) : remoteMakeCards.handlesSession ? <SessionResourceCards state={remoteMakeCards} /> : undefined}
                  shortcutFocusKey={viewVisible && paneFocused ? shortcutFocusKey : undefined}
                  focusRequest={pendingReplyQuote}
                  showBuddyNewHint={botChatIdentity?.canonicalChat === true}
                  buddy={botChatIdentity ?? undefined}
                  onSend={handleSend}
                  onComposerTyping={handleComposerTyping}
                  onBeforeVoiceInputStart={handleBeforeVoiceInputStart}
                  onStartVoiceConversation={voiceModeAvailable ? startVoiceMode : undefined}
                  voiceConversationDisabled={voiceModeBlocked || voiceCall.open}
                  voiceConversationDisabledReason={
                    voiceCall.open && !voiceModeOpen && voiceCall.botName
                      ? t('bots.voiceMode.inCallWith', { name: voiceCall.botName })
                      : voiceTargetDeviceId && remoteSessionUnavailable
                        ? t('ccAgent.remoteSession.actionsUnavailable')
                        : undefined
                  }
                  voiceConversationActive={voiceModeOpen}
                  sessionId={sessionId}
                  awaitingCreation={awaitingCreation}
                  pluginComposerSnapshot={composerSnapshotSubscribers && localTaskComposer && viewVisible && paneFocused && !readOnly
                    && session.source !== 'review'
                    ? { subscribers: composerSnapshotSubscribers, contextTokens: agentStatus.contextTokens } : undefined}
                  composerHeaderTarget={showComposerHeader && !(voiceModeOpen && voiceSurfaceAvailable) ? composerHeaderTarget : null}
                  ownsHardwareComposerActions={ownsHardwareTaskActions}
                  runtimeAgentKind={session && !pluginEngineTask ? dbToMakerAgentKind(session.agentKind) : null}
                  {...(pluginEngineSessionPicker ? { pluginEngineSession: pluginEngineSessionPicker } : {})}
                  {...(sharedRemoteModelDisplay ? { sharedRemoteModelDisplay } : {})}
                  {...(pluginEngineSwitchPicker ? { pluginEngines: pluginEngineSwitchPicker } : {})}
                  runtimeEffective={session?.runtimeEffective}
                  allowManagedSourceSwitch={allowManagedSourceSwitch}
                  allowBaselineRecovery={allowGatewaySilentSwitch ||
                    (session?.source === 'bot' && session.runtimeBaselineRecoveryPending === true)}
                  silentSwitchTarget={silentSwitchTarget || undefined}
                  baselineEffort={session?.runtimeBaseline?.effort ?? null}
                  runtimePending={session?.runtimePending}
                  sessionOrcaRole={session ? (session.orcaRole ?? null) : undefined}
                  sessionOrcaRemoteWorker={!!session?.orcaRemoteLead}
                  initialWorkingDir={session?.workingDir}
                  remoteHostId={session?.remoteHostId ?? null}
                  deviceLinkDeviceId={rightSidebarDeviceLinkDeviceId}
                  deviceLinkDeviceName={controlledDeviceName}
                  agentDeviceId={session?.agentDeviceId ?? null}
                  agentDeviceName={agentDeviceName}
                  {...(remoteAgentDevices ? { remoteAgentDevices } : {})}
                  catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
                  modelMemoryOverride={remoteModelMemoryOverride}
                  initialModel={session?.model}
                  initialProviderId={session?.providerId ?? null}
                  initialEffort={session?.effort}
                  initialPermissionMode={session?.permissionMode}
                  readOnlySnapshot={readOnlySnapshot && !pluginEngineTask}
                  localAppToolPolicy={session?.localAppToolPolicy}
                  planModeEnabled={planModeEnabled}
                  onPlanModeChange={
                    pluginEngineTask
                      ? (pluginEngine?.permissionModes?.some((mode) => mode.id === 'plan') ? setPlanMode : undefined)
                      : setPlanMode
                  }
                  pluginSkillSetup={pluginSkillSetup}
                  fastMode={fastMode}
                  onFastModeChange={pluginEngineTask ? undefined : setFastMode}
                  onWorkingDirChange={handleWorkingDirChange}
                  isStreaming={isStreaming}
                  isAgentBusy={isAgentBusy}
                  isSendStarting={isSendStarting}
                  manualCompacting={agentStatus.isRunning && agentStatus.manualCompact === true}
                  onStop={handleStopSession}
                  pendingQueue={pendingQueue}
                  queuePaused={queuePaused}
                  queueHoldPerMessage={queueHoldPerMessage}
                  sendBlocked={sessionHandoffPreparing || creationFailed || Boolean(deferredCreationSend) || queueComposerEditSaving}
                  disabled={readOnly || remoteHandoffPreparing || session?.source === 'review' || queueComposerEditSaving}
                  settingsLocked={
                    readOnly || sessionHandoffPreparing || awaitingSessionCreation || creationFailed || session?.source === 'review' || Boolean(activeQueueComposerEdit)
                  }
                  queueEditingClientId={activeQueueComposerEdit?.clientId ?? null}
                  queueEditSaving={queueComposerEditSaving}
                  onQueueEditSubmit={submitQueueComposerEdit}
                  onQueueEditCancel={cancelQueueComposerEdit}
                  onEditLatestQueuedMessage={takeoverPicker ? undefined : editLatestQueuedMessage}
                  onQueueSteer={steerUnsupported || executionPaused ? undefined : steerQueuedMessage}
                  steeringQueueClientIds={steeringQueueClientIds}
                  completedReplyRevision={viewVisible && session?.id === sessionId && session?.lastTurnEndedAt
                    && (session.activeTurnStartedAt ?? 0) < session.lastTurnEndedAt
                    && sideChatMessages.findLast(m => m.role === 'user' || m.role === 'assistant' || m.role === 'error')?.role === 'assistant'
                    ? session.lastTurnEndedAt : null}
                  messages={sideChatMessages}
                  placeholder={
                    botChatIdentity
                      ? t(botChatIdentity.deviceId ? 'bots.devicePicker.remotePlaceholder' : botComposerPlaceholderKey(botChatIdentity.name), {
                          name: botChatIdentity.name,
                          device: deviceDisplayName(botChatIdentity.deviceId ?? '', botChatIdentity.deviceName),
                        })
                      : t('ccAgent.layout.chatPlaceholder')
                  }
                  folderPickerOpen={folderPickerOpen}
                  onFolderPickerOpenChange={handleFolderPickerOpenChange}
                  showFolderPicker={folderPickerOpen}
                  onModelDidChange={handleModelDidChange}
                  onEffortDidChange={handleEffortDidChange}
                  onPermissionModeDidChange={handlePermissionModeDidChange}
                  attachmentState={attachmentState}
                  draftKey={composerDraftKey}
                  externalDragOver={isDragOver}
                  onComposerDropHandled={resetFullAreaDragState}
                  vendorKey={normalizeDbAgentKind(displayAgentKind)}
                  extraDirs={session?.extraDirs ?? EMPTY_STRING_ARRAY}
                  onExtraDirsChange={handleExtraDirsChange}
                  writableDirs={session?.writableDirs ?? EMPTY_STRING_ARRAY}
                  writableGrantScope={sessionId}
                  onWritableDirsChange={
                    writableDirsChangeSupported ? handleWritableDirsChange : undefined
                  }
                  onWritableDirRemove={
                    writableDirsChangeSupported ? handleWritableDirRemove : undefined
                  }
                  compactToolbar={compactToolbar}
                  denseToolbar={isCompactRail || embeddedDetail}
                  disableAutofocus={(isCompactRail && !focusComposerOnOpen) || disableAutofocus || !paneFocused}
                  focusOnStorageKeyChange={ownsRoute || focusComposerOnOpen}
                  focusOnOpen={focusComposerOnOpen && !disableAutofocus && paneFocused}
                  leadTeamEntry={showLeadTeamEntry && collabSessionId && rightSidebarDeviceLinkDeviceId !== undefined ? (
                    <OrcaLeadComposerTeam
                      key={JSON.stringify([collabSessionId, rightSidebarDeviceLinkDeviceId])}
                      leadSessionId={collabSessionId}
                      leadTitle={session?.title || leadPaneLabel}
                      deviceId={rightSidebarDeviceLinkDeviceId}
                      sshRemote={!!session?.remoteHostId}
                      roster={collabWorkerProjection}
                      leadModel={leadModelDefaultFromSession(session)}
                      leadPermissionMode={session?.permissionMode}
                      leadAgentDeviceId={agentDeviceId ?? controlledAgentDeviceId ?? null}
                      actualLeadAgentDeviceId={session?.agentDeviceId ?? null}
                      remoteAgentDevices={remoteAgentDevices}
                      catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
                      excludeBotId={leadCompanion?.id ?? null}
                    />
                  ) : undefined}
                  collaboration={
                    (allowCollabToggle || (orcaMode && collabEnabled))
                      ? {
                          enabled: collabEnabled,
                          worker: collabWorker,
                          onChange: (next) => {
                            if (collabEnabled && !next.enabled) {
                              void requestStopCollab();
                              return;
                            }
                            if (!collabEnabled && next.enabled) {
                              if (enableBusy) return;
                              setCollabWorker(next.worker);
                              openCollaborationDialog();
                              return;
                            }
                          },
                          onOpenDetails: () => {
                            if (enableBusy) return;
                            openCollaborationDialog();
                          },
                          onOpenTeamProgress: teamEnableRun ? () => orcaTeamEnableRuns.view(teamEnableRun, teamProgressViewId) : undefined,
                          onDisabledActivate: collabPolicy.unavailable
                            ? () => {
                                if (enableBusy) return;
                                void collabPolicy.refresh().then((policy) => {
                                  if (policy.enabled && !policy.unavailable) {
                                    openCollaborationDialog();
                                  }
                                });
                              }
                            : undefined,
                          disabled:
                            !collabEnabled && (collabPolicy.loading || !collabPolicy.enabled),
                          disabledReason: !collabEnabled
                            ? collabPolicy.loading
                              ? t('newChat.collaboration.loadingHint')
                              : collabPolicy.unsupported
                                ? t('newChat.collaboration.unsupportedRemoteHint')
                                : collabPolicy.unavailable || !collabPolicy.enabled
                                  ? t(
                                      collabPolicy.unavailable
                                        ? 'newChat.collaboration.unavailableHint'
                                        : 'newChat.collaboration.disabledHint',
                                    )
                                  : undefined
                            : undefined,
                        }
                      : undefined
                  }
                  botMentions={composerBotMentions}
                  hideRuntimeControls={hideRuntimeControls}
                />
                </>
              )}
              </TaskComposerPet>

              {!botChatIdentity ? (
                <div
                  className={cn(
                    'mt-1.5 flex w-full items-center justify-between gap-3 px-1',
                    !showCreationStatusFooter && !session?.workingDir && !worktreeCreation
                      && !hasPluginStatusbar && !showTrailingPluginStatusbar && 'invisible',
                  )}
                >
                  {creationStatusFooterMode === 'preview-status' ? (
                    <span role="status" className="inline-flex items-center gap-1.5 text-12 text-muted-foreground">
                      <Spinner size={12} />
                      {localCreationPreview?.kind === 'worktree'
                        ? t('ccAgent.layout.worktreeCreating')
                        : t('goal.newGoalDialog.starting')}
                    </span>
                  ) : creationStatusFooterMode === 'worktree-progress' && worktreeCreation?.status === 'creating' ? (
                    <div role="status" className="flex min-w-0 items-center gap-1.5">
                      <Spinner size={12} className="text-[var(--workingdir-icon)]" />
                      <span className="block min-w-0 truncate text-12 font-medium leading-none text-[var(--workingdir-text)]">
                        {t('ccAgent.layout.worktreeCreating', '正在创建 worktree')}
                        {worktreeCreation.name ? (
                          <>
                            {' '}
                            <code className="font-mono text-11 text-[var(--text-tertiary)]">
                              {worktreeCreation.name}
                            </code>
                          </>
                        ) : null}
                        {(() => {
                          const progressLabel = formatWorktreeCreationProgress(worktreeCreation.progress, t);
                          return progressLabel ? (
                            <span className="ml-1.5 font-normal tabular-nums text-[var(--text-tertiary)]">
                              · {progressLabel}
                            </span>
                          ) : null;
                        })()}
                      </span>
                    </div>
                  ) : worktreeCreation?.status === 'failed' ? (
                    <Tip text={worktreeCreation.error} mono side="top">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <AlertCircle
                          size={12}
                          className="shrink-0 text-[var(--error-fg)]"
                        />
                        <span className="block min-w-0 truncate text-12 font-medium leading-none text-[var(--error-fg)]">
                          {t('ccAgent.layout.worktreeFailed', 'Worktree 创建失败')}
                          {worktreeCreation.error ? ` — ${worktreeCreation.error}` : ''}
                        </span>
                        {worktreeCreation.canRetry && sessionId ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void window.electronAPI?.worktreeRetryProvisioning?.(sessionId);
                            }}
                            className="shrink-0 rounded-full px-1.5 py-0.5 text-11 font-medium text-[var(--error-fg)] transition-colors hover:bg-foreground/10"
                          >
                            {t('commonUi.retry', '重试')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (sessionId) worktreeCreationStore.clear(sessionId);
                            }}
                            className="shrink-0 rounded-full p-0.5 transition-colors hover:bg-foreground/10"
                            aria-label={t('common.dismiss', 'Dismiss')}
                          >
                            <X size={10} className="text-[color-mix(in_srgb,var(--error-fg)_70%,transparent)]" />
                          </button>
                        )}
                      </div>
                    </Tip>
                  ) : (
                    <div className="flex min-w-0 items-center gap-2">
                      {hasWorkdirMenu && sessionId && composerDir && !isRemoteWorktreeSession && !remoteDeviceId ? (
                        <PluginUiWorkdirButton key={JSON.stringify([sessionId, composerDir])}
                          sessionId={sessionId} path={composerDir} onOpenDirectory={handleOpenWorkingDir}>
                          {workingDirChipContent}
                        </PluginUiWorkdirButton>
                      ) : (
                        <WorkingDirectoryTip
                          path={composerDir}
                          deviceId={remoteDeviceId ?? session?.deviceLinkDeviceId}
                          deviceName={session?.deviceLinkDeviceName}
                          remoteHostId={session?.remoteHostId}
                        >
                          {isRemoteWorktreeSession ? (
                            <div className="flex min-w-0 items-center gap-1.5">
                              {workingDirChipContent}
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left transition-opacity active:opacity-60"
                              onClick={handleOpenWorkingDir}
                              aria-label={t('ccAgent.layout.openWorkingDirAria')}
                            >
                              {workingDirChipContent}
                            </button>
                          )}
                        </WorkingDirectoryTip>
                      )}
                      {!awaitingCreation && !worktreePreparing && !(session?.worktreePath && !liveWorktree) && (
                        <TaskEditorButton
                          ownerId={dataOwnerId}
                          directory={composerDir}
                          remote={isRemoteWorktreeSession || Boolean(remoteDeviceId)}
                        />
                      )}
                      {worktreeStorageBaseRepo && (
                        <WorktreeStorageChip
                          baseRepo={worktreeStorageBaseRepo}
                          isWorktreeSession={Boolean(liveWorktree)}
                          currentWorktreePath={liveWorktree?.path ?? null}
                          currentSessionId={sessionId ?? null}
                          isRunning={worktreeStorageRunning}
                          archiveStatusPending={worktreeArchiveStatusPending}
                          enabled={viewVisible && !awaitingCreation}
                          onOpenCurrentDir={handleOpenWorkingDir}
                          onNavigateSession={ownsWindowRoute ? handleNavigateWorktreeSession : undefined}
                        />
                      )}
                    </div>
                  )}

                  {hasPluginStatusbar && (
                    <div className="min-w-0 flex-1 overflow-x-auto">
                      <div className="w-max">
                        <PluginUiSlot position="statusbar" {...statusTarget} />
                      </div>
                    </div>
                  )}

                  <div className={cn('flex max-w-full items-center gap-3', showTrailingPluginStatusbar && 'ml-auto')}>
                    {showTrailingPluginStatusbar && <PluginUiSlot key={sessionId} position="statusbar.trailing" {...statusTarget} />}
                    {session?.usedProjectContext && (
                      <Tip text={t('ccAgent.layout.projectContextLoaded')} side="top">
                        <Brain
                          size={14}
                          strokeWidth={1.75}
                          className="shrink-0 -translate-y-px text-foreground/70"
                          aria-label={t('ccAgent.layout.projectContextLoaded')}
                        />
                      </Tip>
                    )}
                    <TaskMixedBalanceScope source={taskMixedBalance}>{(mixedBalance) => (<>
                    {pluginUsageKey && viewVisible && !awaitingCreation && !session?.remoteHostId && !isSharedTaskPeer(pluginEngineDeviceId)
                      && !(taskAccountDeviceId === remoteDeviceId && remoteSessionUnavailable)
                      && usageAccount.kind !== 'unreadable' && (usageEngine?.reportsUsage || !usageCatalogue) && (
                      <PluginEngineUsageChip key={JSON.stringify([dataOwnerGeneration, taskAccountDeviceId, pluginUsageKey, pluginUsageSessionId, borrowedPluginEngine, hostedForDeviceId])}
                        visible={viewVisible}
                        engineKey={pluginUsageKey} name={usageEngine?.name} deviceId={taskAccountDeviceId}
                        providerId={usageChipProviderId}
                        modelId={pluginEngineSwitchIntent?.model ?? session?.model ?? null}
                        modelName={pluginEngineModelName(usageEngine, pluginEngineSwitchIntent?.model ?? session?.model ?? '') ?? null}
                        running={agentStatus.isRunning} hosted={borrowedPluginEngine} sessionId={pluginUsageSessionId ?? undefined}
                        hostedForDeviceId={hostedForDeviceId}
                        taskSessionId={confirmedSessionId}
                        sessionInitialMoney={session?.totalMoney ?? null}
                        sessionInitialCostUsd={session?.totalCostUsd ?? null}
                        sessionInitialUsdApproximate={session?.totalCostUsdIsApproximate}
                        sessionInitialTokens={session?.totalTokenUsage ?? null}
                        routingContext={sessionQuotaRoutingContext}
                        mixedBalance={mixedBalance} />
                    )}
                    {!pluginUsageKey && (!pluginEngineTask || agentSwitchIntent) && (
                      <TodaySpendChip
                        visible={viewVisible}
                        vendorKey={normalizeDbAgentKind(displayAgentKind)}
                        modelId={agentSwitchIntent?.model ?? session?.model ?? null}
                        modelName={taskMixedModelName}
                        providerId={usageChipProviderId}
                        sessionId={confirmedSessionId}
                        sessionInitialMoney={session?.totalMoney ?? null}
                        sessionInitialCostUsd={session?.totalCostUsd ?? null}
                        sessionInitialUsdApproximate={session?.totalCostUsdIsApproximate}
                        sessionInitialTokens={session?.totalTokenUsage ?? null}
                        remoteHostId={session?.remoteHostId ?? null}
                        deviceLinkDeviceId={remoteDeviceId ?? null}
                        usageAccount={usageAccount}
                        mixedBalance={mixedBalance}
                        routingContext={sessionQuotaRoutingContext}
                      />
                    )}
                    </>)}</TaskMixedBalanceScope>
                    {contextCompactionPending && (
                      <span role="status" className="shrink-0 text-12 text-muted-foreground">
                        {t('ccAgent.sidebar.sessionMenu.compacting')}
                      </span>
                    )}
                    <ContextCapacityRing
                      visible={viewVisible}
                      reportedOnly={pluginEngineTask}
                      isRunning={agentStatus.isRunning}
                      sessionId={confirmedSessionId}
                      useSavedTaskRoute={!agentSwitchIntent && !remoteDeviceId && !contextAgentDeviceId && !session?.remoteHostId}
                      providerId={agentSwitchIntent ? agentSwitchIntent.providerId : session?.providerId}
                      providers={providersContextValue}
                      agentDeviceId={contextAgentDeviceId}
                      disabled={readOnly || !session}
                      contextTokens={agentStatus.contextTokens}
                      model={agentSwitchIntent?.model ?? session?.model ?? ''}
                      vendorKey={normalizeDbAgentKind(displayAgentKind)}
                      sdkContextWindow={agentStatus.contextWindow}
                      verifiedContextWindow={pluginEngineTask || contextAgentDeviceId ? undefined : resolveSessionContextWindow(
                        providersContextValue,
                        {
                          agentKind: normalizeDbAgentKind(displayAgentKind),
                          model: agentSwitchIntent?.model ?? session?.model,
                          providerId: agentSwitchIntent
                            ? agentSwitchIntent.providerId
                            : session?.providerId,
                        },
                      )}
                      deviceId={remoteDeviceId}
                      remoteHostId={session?.remoteHostId ?? null}
                      onCompact={
                        !readOnly &&
                        !compactWriteBlocked &&
                        !contextCompactionPending &&
                        compactChannel !== null &&
                        !(compactChannel === 'compact-session' && !!session?.remoteHostId) &&
                        session != null &&
                        agentStatus.contextTokens > 0 &&
                        !(compactChannel === 'compact-session' && agentStatus.isRunning)
                          ? handleCompactRequest
                          : undefined
                      }
                    />
                  </div>
                </div>
              ) : (
                <>
                  <PluginUiSlot position="statusbar" {...statusTarget} />
                  {remoteStatus && showTrailingPluginStatusbar && <PluginUiSlot position="statusbar.trailing" {...statusTarget} />}
                </>
              )}
            </div>
          </div>
        </div>

        <TopRightChipStack>
          {!isMac &&
            (ownsRoute || showRsbToggle) &&
            rightSidebarSide === 'right' && <div aria-hidden className="h-7 w-7 shrink-0" />}
        </TopRightChipStack>
      </section>
    </>
  );

  return (
    <div
      ref={containerRef}
      className={cn('relative h-full w-full', isCompact && 'chat-rail-compact')}
    >
      {viewVisible && paneFocused && sessionId && navigationMode !== 'sidebar-embedded' && (
        <SessionHistorySearch key={sessionId} sessionId={sessionId}
          fromMsInclusive={sideChatCreatedAt ? Date.parse(sideChatCreatedAt) : undefined}
          historyRevision={isStreaming ? undefined : timelineMessages}
          botConversation={Boolean(botChatIdentity)} />
      )}
      <SessionNavigationModeProvider
        mode={navigationMode}
        onSessionNavigate={onSessionNavigate}
        sidebarTargetSessionId={sidebarTargetSessionId}
        sidebarPanelHostSessionId={
          ownsRoute || navigationMode === 'split-pane' ? sessionId : undefined
        }
      >
        <ChatDisplaySnapshotProvider value={chatDisplaySnapshot}>
          <SessionSubscriptionAccountProvider
            providerId={taskAccountProviderId}
            routeProviderId={usageChipProviderId}
            deviceId={taskAccountDeviceId}
            sessionId={confirmedSessionId}
            nativeSessionId={session?.sdkSessionId}
            refreshKey={agentStatus.isRunning}
            viewVisible={viewVisible}
          >
            <TopRightChipStackProvider>{content}</TopRightChipStackProvider>
          </SessionSubscriptionAccountProvider>
        </ChatDisplaySnapshotProvider>
      </SessionNavigationModeProvider>
      <OrcaTeamEnableDialog
        viewId={teamProgressViewId}
        viewVisible={viewVisible}
        eligible={teamEnableEligible}
        remoteTeamDeviceId={remoteTeamDeviceId}
        leadName={botChatIdentity?.name || leadPaneLabel}
        taskTitle={session?.title && !isDefaultDraftSessionTitle(session.title) ? session.title : undefined}
        onSwitchToSingle={(activeLeadId) => {
          if (!activeLeadId) {
            if (collabEnableEligible && collabPolicy.enabled && !collabPolicy.loading) {
              setCreateWorkerOpen('single');
            }
            return;
          }
          const owner = getDataOwnerGeneration();
          const isCurrent = () => mountedTeamLead.current === collabSessionId && isDataOwnerGenerationCurrent(owner);
          void revealOrcaWorkersTab(activeLeadId).then(route => {
            if (route === 'attached' && isCurrent()) return requestNewWorkerWhenPanelVisible(activeLeadId, isCurrent);
          }).catch(error => log.warn('Could not open the single Worker form', error));
        }}
        enableFirst={enableTeamFirst}
        onFirstCreated={onTeamFirstCreated}
        onOpenVerifiedTeam={openVerifiedRemoteTeam}
        companionDraftKey={botChatIdentity ? composerDraftKey ?? undefined : undefined}
        leadSessionId={collabSessionId ?? undefined}
        favoritesContext={session && session.id === collabSessionId ? {
          leadSessionId: session.id,
          leadHostDeviceId: remoteDeviceId ?? session.deviceLinkDeviceId ?? undefined,
          leadIsOnCurrentComputer: !remoteDeviceId && !session.deviceLinkDeviceId,
          sshRemote: !!session.remoteHostId,
        } : undefined}
        open={Boolean(createWorkerOpen)}
        openInSingleMode={createWorkerOpen === 'single'}
        onClose={() => setCreateWorkerOpen(false)}
        onCreate={form => {
          if (!collabSessionId) return;
          const owner = getDataOwnerGeneration();
          return withOrcaTabLifecycle(collabSessionId, 'enable', async () => {
            if (isDataOwnerGenerationCurrent(owner)) await requestEnableCollab(form);
          });
        }}
        title={
          botChatIdentity
            ? t('orca.createWorker.enableBotCollabTitle', { name: botChatIdentity.name })
            : t('orca.createWorker.enableCollabTitle')
        }
        description={
          botChatIdentity
            ? t('orca.createWorker.enableBotCollabDescription', { name: botChatIdentity.name })
            : t('orca.createWorker.enableCollabDescription')
        }
        submitLabel={t('orca.createWorker.enableCollabSubmit')}
        excludeBotId={botChatIdentity?.id ?? leadCompanion?.id ?? null}
        companionLaunchContext={companionLaunchContext}
        requireWorkerPermissionModeSupport
        deviceId={remoteDeviceId}
        sshRemote={!!session?.remoteHostId}
        executionDevicesEnabled={
          !!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId)
          && !session.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')
        }
        projectSelectionEnabled={!!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId) && !session.remoteHostId}
        leadAgentDeviceId={agentDeviceId ?? controlledAgentDeviceId ?? null}
        actualLeadAgentDeviceId={session ? (session.remoteHostId ? null : (session.agentDeviceId ?? null)) : 'unknown'}
        remoteAgentDevices={remoteAgentDevices}
        catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
        pluginEnginesEnabled={Boolean(remoteDeviceId || (session && !session.deviceLinkDeviceId)) && !session?.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')}
        leadPermissionMode={session?.permissionMode}
        leadModel={leadModelDefaultFromSession(session)}
      />

      {ownsWindowRoute && cameFromAutomations && (
        <button
          type="button"
          onClick={() => navigate('/cc-agent/scheduled')}
          aria-label={t('ccAgent.layout.backToAutomations')}
          className={cn(
            'absolute left-[14px] top-[14px] z-page-top inline-flex items-center justify-center',
            'text-[var(--settings-section-desc)] transition-colors hover:text-foreground',
          )}
        >
          <ArrowLeft size={18} strokeWidth={2} />
        </button>
      )}
      {ownsWindowRoute && !cameFromAutomations && reviewSourceSessionId && (
        <button
          type="button"
          onClick={() => navigate(`/cc-agent/${reviewSourceSessionId}`)}
          aria-label={t('ccAgent.layout.backToReviewSource')}
          title={t('ccAgent.layout.backToReviewSource')}
          className={cn(
            'absolute left-[14px] top-[14px] z-page-top inline-flex items-center justify-center',
            'text-[var(--settings-section-desc)] transition-colors hover:text-foreground',
          )}
        >
          <ArrowLeft size={18} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

function HandoffSourcePill({
  dispatcherSessionId,
  dispatcherTitle,
  onReturn,
  onDismiss,
}: {
  dispatcherSessionId: string;
  dispatcherTitle?: string | null;
  onReturn: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const label = dispatcherTitle?.trim() || shortSessionId(dispatcherSessionId);

  return (
    <div
      className={cn(
        'flex h-10 w-full items-center rounded-xl border border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))]',
        'text-13 leading-none text-muted-foreground',
      )}
    >
      <button
        type="button"
        onClick={onReturn}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left',
          'transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground',
        )}
      >
        <CornerUpLeft size={14} strokeWidth={2} className="shrink-0" />
        <span className="min-w-0 truncate">
          {t('ccAgent.handoff.pill.fromDispatcher', { title: label })}
        </span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('ccAgent.handoff.pill.dismissAria')}
        className={cn(
          'mr-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
          'text-muted-foreground transition-colors hover:bg-[var(--cmd-palette-bg)] hover:text-foreground',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground',
        )}
      >
        <X size={14} strokeWidth={2} />
      </button>
    </div>
  );
}

const STATUS_BAR_FADE_MS = 400;

function ComposerCenterGroup({ children }: { children: ReactNode }) {
  return <div data-composer-center-group="true"
    className="pointer-events-none relative z-raised col-span-full row-start-1 flex max-w-full -translate-y-1 items-center justify-center gap-2 empty:hidden group-has-[[data-header-control]:not(:empty)]/composer-status:translate-y-0">
    {children}
  </div>;
}

type SessionRunningStatusBarProps = Omit<
  React.ComponentProps<typeof RunningStatusBar>,
  'tokenUsage' | 'outputTokens' | 'generationDurationMs' | 'generationReliable' | 'tokenSpeed'
> & {
  liveSessionId?: string;
  waitingRemoteStart: boolean;
};

function SessionRunningStatusBar({
  liveSessionId,
  waitingRemoteStart,
  ...restProps
}: SessionRunningStatusBarProps) {
  const telemetry = useLiveSessionTelemetry(liveSessionId, restProps.viewVisible !== false);
  return (
    <RunningStatusBar
      {...restProps}
      tokenUsage={waitingRemoteStart ? 0 : telemetry.tokenUsage}
      outputTokens={waitingRemoteStart ? 0 : telemetry.outputTokens ?? 0}
      generationDurationMs={waitingRemoteStart ? 0 : telemetry.generationDurationMs ?? 0}
      generationReliable={!waitingRemoteStart && (telemetry.generationReliable ?? true)}
      tokenSpeed={waitingRemoteStart ? undefined : telemetry.tokenSpeed}
    />
  );
}

export function RunningStatusBar({
  status,
  preparing = false,
  queuedWaiting = false,
  reconnectStatus = null,
  agentKind,
  tokenUsage,
  outputTokens = 0,
  generationDurationMs = 0,
  generationReliable = true,
  tokenSpeed,
  startedAt,
  visible,
  inputWidth,
  sideTaskRunning = false,
  backgroundTasksRunning = false,
  backgroundPluginEngine = false,
  workflowStatus,
  backgroundBashOnlyCount = 0,
  backgroundBashWorkCount = backgroundBashOnlyCount,
  backgroundStopping = false,
  onStopBackgroundTasks,
  backgroundCommands,
  rightLeadingSlot = null,
  centeredSlot,
  composerHeaderRef,
  suppressContent: suppressStatus = false,
  suppressDone = false,
  viewVisible: viewVisibleProp = true,
  sessionKey = null,
  clockDeviceId = null,
  clockOnline = true,
  lastStartedAt = null,
  endedAt = null,
  className,
}: {
  status: string;
  preparing?: boolean;
  queuedWaiting?: boolean;
  reconnectStatus?: string | null;
  agentKind?: string | null;
  tokenUsage: number;
  outputTokens?: number;
  generationDurationMs?: number;
  generationReliable?: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
  startedAt: number | null;
  visible: boolean;
  inputWidth?: CSSProperties['width'];
  sideTaskRunning?: boolean;
  backgroundTasksRunning?: boolean;
  backgroundPluginEngine?: boolean;
  workflowStatus?: string;
  backgroundBashOnlyCount?: number;
  backgroundBashWorkCount?: number;
  backgroundStopping?: boolean;
  onStopBackgroundTasks?: () => void;
  backgroundCommands?: { sessionId: string; tasks: readonly RunningBashTask[] };
  rightLeadingSlot?: ReactNode;
  centeredSlot?: ReactNode;
  composerHeaderRef?: Ref<HTMLDivElement>;
  suppressContent?: boolean;
  suppressDone?: boolean;
  viewVisible?: boolean;
  sessionKey?: string | null;
  clockDeviceId?: string | null;
  clockOnline?: boolean;
  lastStartedAt?: number | null;
  endedAt?: number | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const { style: indicatorStyle } = useRunningIndicatorPreference();
  const shimmerText = indicatorStyle === 'sparkle';
  const indicatorAccent = useIndicatorAccent(indicatorStyle);
  const [showContent, setShowContent] = useState(visible);
  const [fading, setFading] = useState(false);
  const [ratePanelPinned, setRatePanelPinned] = useState(false);
  const reconnecting = reconnectStatus !== null;
  useEffect(() => {
    if (reconnecting || preparing) setRatePanelPinned(false);
  }, [reconnecting, preparing]);

  useEffect(() => {
    if (visible) {
      setShowContent(true);
      setFading(false);
    } else {
      const lingerTimer = setTimeout(() => setFading(true), 1000);
      const hideTimer = setTimeout(() => setShowContent(false), 1000 + STATUS_BAR_FADE_MS);
      return () => {
        clearTimeout(lingerTimer);
        clearTimeout(hideTimer);
      };
    }
  }, [visible]);

  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const inViewport = useInViewport(rowEl);
  const viewVisible = viewVisibleProp && inViewport;
  const isDone = status === 'Done' && !reconnecting && !sideTaskRunning && !backgroundTasksRunning;
  const suppressContent = suppressStatus || (suppressDone && isDone);
  const isHidden = suppressContent || (!showContent && !visible);
  const elapsed = useTurnElapsed({
    sessionId: sessionKey,
    deviceId: clockDeviceId,
    enabled: clockOnline && !preparing && (!isHidden || ratePanelPinned)
      && !backgroundTasksRunning && !workflowStatus && !sideTaskRunning,
    turnKey: startedAt ?? lastStartedAt,
    running: startedAt !== null,
    endedAt: startedAt === null ? endedAt : null,
  });
  const workflowWaiting = workflowStatus !== undefined;

  const displayStatus =
    reconnectStatus ??
    workflowStatus ??
    (backgroundTasksRunning
      ? backgroundBashOnlyCount > 0
        ? backgroundBashWorkCount > 0
          ? t('chat.backgroundActivity.bashWorkStatus', { count: backgroundBashWorkCount })
          : t('chat.backgroundActivity.bashServiceStatus', { count: backgroundBashOnlyCount })
        : backgroundPluginEngine
          ? agentKind === 'acp' && resolveRunningIndicatorPhase({ status }) === 'background'
            ? localizeAgentStatus(status, t)
            : t('chat.backgroundActivity.pluginEngineStatus')
          : t('chat.backgroundActivity.status')
      : localizeAgentStatus(status, t));
  const backgroundServiceOnly =
    backgroundTasksRunning && backgroundBashOnlyCount > 0 && backgroundBashWorkCount === 0;
  const statusActive = !isHidden && viewVisible && !isDone && visible && !reconnecting && !queuedWaiting && !backgroundServiceOnly;
  const showDone = !isHidden && isDone;
  const textState = statusActive ? 'active' : showDone ? 'done' : null;

  const elapsedText = elapsed === null ? null : formatSessionDuration(Math.floor(elapsed / 1000) * 1000, t, {
    minimumSeconds: 0,
    alwaysShowRemainder: true,
  });

  const [shimmerCycle, setShimmerCycle] = useState(0);
  const shimmerPlayingRef = useRef(false);
  const shimmerPendingRef = useRef(false);
  const handleShimmerEnd = useCallback(() => {
    shimmerPlayingRef.current = false;
    if (shimmerPendingRef.current) {
      shimmerPendingRef.current = false;
      shimmerPlayingRef.current = true;
      setShimmerCycle((n) => n + 1);
    }
  }, []);
  useEffect(() => {
    if (!visible || !viewVisible || suppressContent || reducedMotion || reconnecting || queuedWaiting || !shimmerText) {
      shimmerPlayingRef.current = false;
      shimmerPendingRef.current = false;
      return;
    }
    if (shimmerPlayingRef.current) {
      shimmerPendingRef.current = true;
      return;
    }
    shimmerPlayingRef.current = true;
    setShimmerCycle((n) => n + 1);
  }, [
    visible,
    viewVisible,
    suppressContent,
    reducedMotion,
    reconnecting,
    queuedWaiting,
    shimmerText,
    status,
    tokenUsage,
    outputTokens,
    generationDurationMs,
  ]);

  const rateOutputTokens = tokenSpeed?.tokens ?? outputTokens;
  const rateDurationMs = tokenSpeed?.elapsedMs ?? generationDurationMs;
  const rateReliable = tokenSpeed ? true : generationReliable;
  const displayTokens = tokenUsage > 0
    ? tokenUsage
    : tokenSpeed?.streaming && rateOutputTokens > 0
      ? rateOutputTokens
      : 0;
  const tokenCountText = t('chat.runningStatus.tokenCount', {
    tokens: formatRunningTokenCount(displayTokens),
  });
  const tokenCountHint = agentKind === 'cc' && tokenUsage > 0
    ? t('chat.runningStatus.claudeTokenCountHint')
    : undefined;
  const rateHistory = useRunningTokenRateHistory({
    sessionKey,
    startedAt,
    outputTokens,
    generationDurationMs,
    tokenSpeed,
    generationReliable:
      rateReliable &&
      !reconnecting &&
      !sideTaskRunning &&
      !backgroundTasksRunning &&
      !workflowWaiting,
  });
  const latestRate = rateHistory.latestRate;
  const liveRate = rateHistory.latestRateFresh ? latestRate : null;
  const usageMeta = resolveRunningUsageMeta({
    outputTokens: rateOutputTokens,
    generationDurationMs: rateDurationMs,
    generationReliable: rateReliable,
    tokenUsage: Math.max(tokenUsage, displayTokens),
    latestRate: liveRate,
  });
  const latestRateText = latestRate !== null ? formatRecentOutputTokenRate(latestRate) : null;
  const liveRateText = liveRate !== null ? formatRecentOutputTokenRate(liveRate) : null;
  const showRate = tokenSpeed?.measurement || !tokenSpeed || (tokenSpeed.streaming && tokenSpeed.rate > 0);
  const rateText = !isHidden && !reconnecting && usageMeta.kind === 'rate' && showRate && liveRateText !== null
    ? t('chat.runningStatus.tokenRate', { rate: liveRateText })
    : null;
  const averageRate = tokenSpeed?.measurement
    ? tokenSpeed.measurement.average === null ? null : formatRecentOutputTokenRate(tokenSpeed.measurement.average)
    : usageMeta.kind === 'rate' ? usageMeta.rate : null;

  const fadeStyle: CSSProperties = {
    visibility: isHidden ? 'hidden' : 'visible',
    opacity: isHidden ? 0 : fading ? 0 : 1,
    transition: isHidden ? 'none' : `opacity ${STATUS_BAR_FADE_MS}ms ease-out`,
    pointerEvents: isHidden ? 'none' : 'auto',
  };
  const showRatePanel =
    !reconnecting &&
    (ratePanelPinned ||
      (!workflowWaiting &&
        !sideTaskRunning &&
        !backgroundTasksRunning &&
        (elapsedText !== null || displayTokens > 0) && usageMeta.kind === 'rate'));
  const statusLabelContent = (
    <>
      {reconnecting ? (
        <Spinner size={14} />
      ) :
      queuedWaiting && !isDone ? (
        <CircleDashed size={14} className="shrink-0 -translate-y-px" strokeWidth={1.75} />
      ) : (
        <RunningIndicator
          variant={indicatorStyle}
          phase={isDone ? 'done' : resolveRunningIndicatorPhase({ status, workflowWaiting, backgroundTasksRunning })}
          reducedMotion={reducedMotion || isHidden || !viewVisible || (!isDone && backgroundServiceOnly)}
        />
      )}
      <span
        key={shimmerCycle}
        onAnimationEnd={handleShimmerEnd}
        data-running-status-text
        data-pet-status={displayStatus === t('ccAgent.agentStatus.waitingRemoteResponse') ? 'waiting'
          : displayStatus === t('ccAgent.agentStatus.working') ? 'working' : 'other'}
        className={cn(
          'truncate text-13 font-medium',
          statusActive && shimmerText && 'status-bar-shimmer',
          textState && runningTextClass(indicatorStyle, textState),
        )}
      >
        <RunningText style={indicatorStyle} state={textState} text={displayStatus} />
      </span>
    </>
  );
  const backgroundCommandsTrigger =
    backgroundCommands &&
    backgroundCommands.tasks.length > 0 &&
    backgroundTasksRunning &&
    backgroundBashOnlyCount > 0 &&
    !reconnecting &&
    !isHidden
      ? backgroundCommands
      : null;
  const showRuntime = Boolean(rightLeadingSlot) || (!suppressContent && (!isHidden || ratePanelPinned));
  if (!showRuntime && !centeredSlot && !composerHeaderRef) return null;

  return (
    <div
      ref={setRowEl}
      data-composer-status-row
      className={cn(
        'group/composer-status mx-auto grid select-none grid-cols-[minmax(0,1fr)_auto] items-center',
        'has-[[data-header-control]:not(:empty)]:flex has-[[data-header-control]:not(:empty)]:gap-2',
        className,
      )}
      style={{ width: inputWidth }}
    >
      {showRuntime && <div
        className={cn(
          'col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 py-1.5 pl-2 group-has-[[data-header-control]:not(:empty)]/composer-status:max-w-[40%]',
          isHidden && 'group-has-[[data-header-control]:not(:empty)]/composer-status:hidden',
          (reconnecting || statusActive) && 'text-[var(--status-bar-accent)]',
          showDone && shimmerText && 'status-bar-done',
        )}
        style={textState && indicatorAccent ? { ...fadeStyle, ...indicatorAccent } : fadeStyle}
        aria-hidden={isHidden}
        data-running-status-label
      >
        {backgroundCommandsTrigger ? (
          <BackgroundCommandsPopover
            sessionId={backgroundCommandsTrigger.sessionId}
            tasks={backgroundCommandsTrigger.tasks}
          >
            {statusLabelContent}
          </BackgroundCommandsPopover>
        ) : statusLabelContent}
      </div>}
      {centeredSlot && <ComposerCenterGroup>{centeredSlot}</ComposerCenterGroup>}
      {composerHeaderRef && <div ref={composerHeaderRef}
        className="hidden min-w-7 flex-1 has-[[data-header-control]:not(:empty)]:block" />}
      {showRuntime && <div className="col-start-2 row-start-1 flex min-w-0 items-center justify-self-end gap-2 py-1.5 pr-2 group-has-[[data-header-control]:not(:empty)]/composer-status:shrink-0">
        {rightLeadingSlot}
        {(!suppressContent && (!preparing || backgroundTasksRunning) && (!isHidden || ratePanelPinned)) && (
          <div
            data-running-status-meta="true"
            className="flex min-w-0 items-center gap-1.5"
            style={ratePanelPinned ? undefined : fadeStyle}
            aria-hidden={isHidden && !ratePanelPinned}
          >
            {!preparing && showRatePanel && (
              <RunningTokenRatePopover
                elapsedText={elapsedText}
                rate={latestRateText}
                rateText={
                  workflowWaiting ||
                  sideTaskRunning ||
                  backgroundTasksRunning ||
                  (elapsedText !== null && tokenSpeed && !tokenSpeed.streaming && !tokenSpeed.measurement)
                    ? null
                    : (elapsedText === null ? null : rateText) ?? (displayTokens > 0 ? tokenCountText : null)
                }
                isTokenCount={
                  usageMeta.kind === 'tokens' ||
                  (usageMeta.kind === 'rate' && (rateText === null || elapsedText === null) && displayTokens > 0)
                }
                tokenUsage={displayTokens}
                tokenCountHint={tokenCountHint}
                averageRate={averageRate}
                outputTokens={tokenSpeed?.totalOutputTokens ?? rateOutputTokens}
                history={rateHistory}
                onPinnedChange={setRatePanelPinned}
              />
            )}
            {backgroundTasksRunning ? (
              <button
                type="button"
                onClick={onStopBackgroundTasks}
                disabled={backgroundStopping || !onStopBackgroundTasks}
                className={cn(
                  'flex shrink-0 items-center gap-1 text-13 font-medium',
                  'text-[var(--text-primary)] hover:opacity-70 transition-opacity',
                  'disabled:opacity-50 disabled:cursor-not-allowed',
                )}
                title={t(
                  backgroundBashOnlyCount > 0
                    ? 'chat.backgroundActivity.stopBashTitle'
                    : 'chat.backgroundActivity.stopAllTitle',
                )}
              >
                <Square size={12} />
                {backgroundStopping
                  ? t('chat.backgroundActivity.stopping')
                  : t('chat.backgroundActivity.stopAll')}
              </button>
            ) : preparing || workflowWaiting || showRatePanel ? null : (
              <>
                {elapsedText && <span className="text-13 font-medium text-[var(--status-bar-meta)]">{elapsedText}</span>}
                {!reconnecting && !sideTaskRunning && usageMeta.kind !== 'none' && (
                  <>
                    {elapsedText && <span className="text-13 font-medium text-[var(--status-bar-meta)]">&middot;</span>}
                    <ArrowDown size={13} className="shrink-0 text-[var(--status-bar-meta)]" />
                    <Tip text={tokenCountHint} contentClassName="max-w-72 break-normal">
                      <span
                        className="text-13 font-medium text-[var(--status-bar-meta)]"
                        aria-description={tokenCountHint}
                        tabIndex={tokenCountHint ? 0 : undefined}
                      >
                        <RunningTokenCount tokenUsage={tokenUsage} />
                      </span>
                    </Tip>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>}
    </div>
  );
}

import { isScopedPeer, isSharedTaskPeer } from '@cindy/device-link';
