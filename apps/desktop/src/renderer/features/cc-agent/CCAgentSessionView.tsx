import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { useInCompanionSplitPane, useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { useProjectInfo } from './hooks/useProjectInfo';
import { SessionProjectSettingsDialog } from './sidebar/SessionProjectMenuButton';
import { acquireQueueEditLock, releaseQueueEditLock, type QueueEditLockOwner } from '@/components/new-chat/pendingQueueLocks';
import { getLiveErrorMessageClientId, type ChatMessage } from '@/lib/makerChatStore';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { findDismissedErrorTailMessage, findErrorTailMessage } from '@/lib/errorTailMessage';
import { PendingQueueBubble } from '@/components/chat/PendingQueueBubble';
import { findStopIndex } from '@/components/new-chat/pendingQueueHold';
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
import { shouldShowFailedScheduleNotice } from '@cindy/maker-shared/schedule-model';
import {
  hasBlockingQueueInteractionLock,
  isExecutionPausedLocks,
  isHiddenPendingQueueClientId,
  isQueueEffectivelyPaused,
  mapVisibleQueueTargetIndex,
} from '@cindy/maker-shared/queue';
import { canContinueFailedTurn } from '@cindy/maker-shared/synthetic-trigger';
/**
 * CCAgentSessionView
 * ---------------------------------------------------------------------------
 * Session view for `/cc-agent/:sessionId`.
 *
 * 单一布局: MessageStream (空 / 有消息) + 底部 ChatInput + StatusBar。
 * 历史上曾有"空 session → NewChatView (logo + 居中输入框)"分支, 2026-05 已移除 ——
 * 实际命中场景几乎只有 draft route 跳转过程中的一两帧闪烁, 反而成了 UX 噪音;
 * 真正能创建 worktree session 的入口已经收敛到 NewMakerDraftRoute /cc-agent/new。
 *
 * F-CHAT-1: Message sending flow
 * F-SDK-3:  Running Status Bar data display
 * F-FP-5:   workingDir read-only display
 */

import {
  Profiler,
  useCallback,
  useEffect,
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
import { CindyMakeSessionGate } from './CindyMakeSessionGate';
import { PluginSessionContent } from './PluginSessionContent';
import { SessionRouteOriginGate } from './SessionRouteOriginGate';
import { usePluginSkillSetup } from './pluginSkillSetup';
import { useBotIslandVisibleSession } from '@/features/bots/useBotIslandVisibleSession';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../shared/agentKindConversion';
import { isPluginEngineEffort, isPluginEngineKind, isPluginEngineSwitchSourceAllowed, pluginEngineKeyFromProviderId, type PluginEngineEffort } from '../../../shared/pluginEngines';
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
  resolvePluginEngineSessionSwitchEffort,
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
import {
  buildErrorDiagnosisPrompt,
  prefillErrorDiagnosisDraft,
  type ErrorDiagnosisSource,
} from '@/lib/errorDiagnosisPrompt';
import {
  formatModelRecoveryAction,
  formatModelSourceSwitch,
  isCodexResumeNotReadyProjectionError,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import {
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';
import {
  connectedProvidersForAgent,
  EFFORT_VALUES,
  providerOffersModel,
} from '@cindy/model-providers';
import type { SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '@/hooks/useProportionalWidth';
import { useSubagentRunStatusIndex } from '@/hooks/useSubagentRunStatusIndex';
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
import { PluginUiSlot, PluginUiWorkdirButton, usePluginUiHas } from '@/cindy-brain/PluginUiContributions';
import {
  SessionSubscriptionAccountProvider,
  sessionSubscriptionPoolProvider,
} from '@/components/new-chat/SessionSubscriptionAccount';
import {
  bindModelGroupSession,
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
import { openSideChatTab, sideChatUnavailableKey, watchSideChatTabs } from '@/features/right-sidebar/lib/openSideChatTab';
import { GoalIndicator } from '@/components/new-chat/GoalIndicator';
import { PinnedPlanPanel } from '@/components/new-chat/PinnedPlanPanel';
import { sessionsStore } from '@/lib/sessionsStore';
import { useStopOrcaCollab } from './hooks/useStopOrcaCollab';
import { useWorkerProjection, useWorkerProjectionOwner } from './hooks/workerProjectionStore';
import {
  CreateWorkerPopover,
  type CreateWorkerForm,
} from './CreateWorkerPopover';
import { leadModelDefaultFromSession } from '@/state/workerCreationPrefs';
import { createWorkerLabel } from './workerLabel';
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
import { PlanViewerCard } from '@/components/new-chat/PlanViewerCard';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import { InteractionPromptHost } from '@/components/interaction-portal';
import { BrandLoadingMark } from '@/components/branding/BrandLoadingMark';
import { useInitialPaint } from '@/hooks/useInitialPaint';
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
import { markScheduleRunsReadAndSync } from '../scheduler/lib/scheduleRunReadSync';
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
import { refreshPendingAlerts } from '@/hooks/usePendingAlertAttention';
import { CredentialSwitchWaitBanner } from '@/components/chat/CredentialSwitchWaitBanner';
import { UpgradeBanner } from '@/components/chat/UpgradeBanner';
import { WorktreeRestoreBanner } from '@/components/chat/WorktreeRestoreBanner';
import { TaskMoveBanner } from './TaskMoveBanner';
import { ConnectProviderBanner } from '@/components/onboarding/ConnectProviderBanner';
import { Tip } from '@/components/ui/tooltip';
import { RunningTokenCount } from './RunningTokenCount';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useSilentEncryptedRetry } from '@/hooks/useSilentEncryptedRetry';
import { PluginEngineUsageChip } from '@/components/status/PluginEngineUsageChip';
import { TodaySpendChip } from '@/components/status/TodaySpendChip';
import type { SessionQuotaRoutingContext } from '@/components/status/useSessionQuotaInsights';
import { ContextCapacityRing, formatTokenCount, getModelContextWindow } from '@/components/status/ContextCapacityRing';
import { TopRightChipStack, TopRightChipStackProvider } from '@/components/chat/TopRightChipStack';
import { DiffPanelContainer } from '@/components/diff-panel/DiffPanelShell';
import { ChatDisplaySnapshotProvider } from '@/components/chat/ChatDisplaySnapshotContext';
import { useCCAgentChat, useLiveChatHeavySnapshot } from '@/hooks/useCCAgentChat';
import { ackErrorAlertHandled } from '@/lib/errorAlertAck';
import { cleanupRemovedCachedImage, useAttachments } from '@/hooks/useAttachments';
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
import { useSelectableDevices } from '@/hooks/useControllableDevices';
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
import { resolveFastSupported } from '@/lib/providerModels';
import { useRemoteSessionSync } from '@/features/cc-agent/hooks/useRemoteSessionSync';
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
import { useRemoteSessionExit } from './hooks/useRemoteSessionExit';
import { RemoteSessionLoading } from './RemoteSessionLoading';
import {
  commandsForHelpCard,
  findSelectedWindowCollision,
  loadAllCommands,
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
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { toast } from '@/lib/toast';
import {
  buildCreateOptsForCurrentSession,
  builtinAgentSwitchIntent,
  pluginEngineAgentSwitchIntent,
  remoteErrorMessageForBanner,
  makerChatStore,
  type AgentTaskUpdate,
  type MessageDeliveryMode,
  type QueuedMessage,
} from '@/lib/makerChatStore';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { useBotProfiles } from '@/features/bots/botStore';
import { BotSessionContentHeaderRegistration } from '@/features/bots/BotSessionContentHeader';
import { BotOpeningPending } from '@/features/bots/BotOpeningPending';
import {
  botComposerPlaceholderKey,
  isBotOpeningPending,
  resolveBotChatIdentity,
  type BotChatBinding,
} from '@/features/bots/botChatPresentation';
import { isCurrentSubagentRunsChange } from '@/features/right-sidebar/plugins/subagents/subagentChangeFence';
import { startSubagentTabDiscovery } from './subagentTabDiscovery';
import {
  hasChatTaskFocusTarget,
  requestChatTaskFocus,
  subscribeChatTaskFocus,
} from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { BotChatQuoteProvider, type BotChatQuoteValue } from '@/features/bots/botChatQuoteContext';
import { BotChatQuoteComposerPreview } from '@/features/bots/BotChatQuoteViews';
import { clearSentBotReplyQuote, getPendingBotReplyQuote, setPendingBotReplyQuote, usePendingBotReplyQuote } from '@/features/bots/botDmQuote';
import { useBotReplyTargetPreference } from '@/features/bots/useBotReplyTargetPreference';
import { canFocusWithoutJumpLoad } from '@/lib/searchJumpTargeting';
import { getMakerMemoryEnabled } from '@/lib/memorySettingsStore';
import {
  formatWorktreeCreationProgress,
  useWorktreeCreation,
  worktreeCreationStore,
} from '@/lib/worktreeCreationStore';
import {
  composerWorkingDirPath,
  formatWorktreeChipText,
  useTaskInfoWorktree,
} from '@/features/cc-agent/sidebar/sessionWorktreeInfo';
import {
  getSessionRouteOwnerId,
  isOrcaLeadSession,
  isOrcaWorkerSession,
  orcaWorkerSessionRoute,
  resolveSessionRoute,
} from '@/lib/orcaSessionIdentity';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { SessionQuickSendProvider, type SessionQuickSend } from '@/components/chat/SessionQuickSendContext';
import { RICH_ANSWER_CALL_CHANNEL, type RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import type { AttachedFile, ComposerBotMention, MentionedResource } from '@/lib/fileTypes';
import { serializeAttachedFiles } from '@/lib/messageAttachmentPayload';
import { startReviewOnDevice } from '@/lib/startReviewOnDevice';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import {
  isQueueComposerEditCurrent,
  queueMessageToComposerEditDraft,
  rebaseQueueComposerEditContentAfterSlashCommandRewrite,
  type QueueComposerEditState,
} from '@/lib/queueComposerEdit';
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
import { resolveDisplayContextWindow } from '@/lib/contextWindow';
import { resolveSessionContextWindow } from '../../../shared/sessionContextWindow';
import {
  formatRecentOutputTokenRate,
  formatRunningTokenCount,
  resolveRunningUsageMeta,
} from './lib/runningTokenUsage';
import { RunningTokenRatePopover, useRunningTokenRateHistory } from './RunningTokenRatePopover';
import type { TokenSpeedSnapshot } from './lib/runningTokenRateHistory';
import { matchNavigationCommandName, matchWindowSlashCommandName, tryHandleNavigationCommand } from '@/lib/navigationCommands';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { listActiveRunsForSession } from '@/features/learn/useLearnRun';
import { subscribeLearnEvents } from '@/features/learn/learnTransport';
import { getUserPrompt } from '@/lib/userPromptStore';
import { QueueSteerAllButton } from '@/components/new-chat/QueueSteerAllButton';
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
  discardDraft as discardComposerDraft,
  getDraft as getComposerDraft,
  saveDraft as saveComposerDraft,
  getDraftPresence as getComposerDraftPresence,
  plainTextToTiptapDoc,
  restoreRemoteOptimisticDraft,
  type BuiltInSkillDraftIntent,
} from '@/lib/composerDraftStore';
import { setLastWorkingDir } from '@/state/lastWorkingDir';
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
import { getCollaborationStartErrorMessage, hasWorkerProjectFields, remoteWorkerProjectFailure, workerAgentDeviceErrorMessage } from './collaborationErrors';
import { useCollabProjectPolicy } from './hooks/useCollabProjectPolicy';
import { resolveCollabEntryPolicy } from './collabEntryPolicy';
import { consumePendingRemoteCollab, enableRemoteCollabForSession } from './remoteCollabHandoff';
import {
  dispatchDeferredUiAssignment,
  getRecoverableDeferredUiAssignment,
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
import { didOpenOrcaWorkersTab, revealOrcaWorkersWithRetry, withOrcaTabLifecycle } from './lib/orcaWorkersRevealRetry';
import { nextCollabEnabledEdge, type CollabEnabledBaseline } from './lib/collabEnabledEdge';
import {
  closeOrcaWorkersTabAfterTeamEnd,
  ensureOrcaWorkersTab,
  revealOrcaWorkersTab,
} from '@/features/right-sidebar/plugins/orca-workers/actions';
// device-link 跨设备远程控制:远程会话的元数据来自 remoteProjectsStore(本地 DB 没有)。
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
// 完整对等:context-usage / extra-dirs / orca 等会话级操作按 sessionId 来源路由
// (本机走本地 maker,远程 device-link 会话走隧道)。
import {
  ackInterruptedTurnFor,
  goalApiFor,
  makerApiFor,
  makerApiForDevice,
  orcaWorkflowsFor,
} from '@/lib/makerTransport';
// 协同 mutation 的归属取粘滞值:瞬断窗口内误判本机会在控制端建出/销毁 team,
// 而入口本身是按粘滞 remoteDeviceId 渲染的。
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { useTaskBotMentions } from './hooks/useTaskBotMentions';
// fork / orca 在被控端建新 session 后,navigate 前先把该设备会话列表重拉进 store(避免 404 破窗)。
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
/**
 * 子代理页签只登记、不抢占。
 *
 * 子代理在对话流里已经有自己的卡片,右栏再自动弹出会把同一件事讲两遍,还会抢走
 * 用户当时正在看的东西。入口保持可发现即可,展开留给用户点卡片或点右栏开关。
 * 两条登记路径(历史挂载 / 首个实时子代理)共用这一份参数,避免其中一条被单独改回
 * 自动展开。
 */
const SUBAGENT_TAB_REGISTER_ONLY = {
  focusTab: false,
  revealSidebar: false,
  userInitiated: false,
} as const;
// perf-baseline(与 MessageStream / sidebar 的 perf/session-switch 探针同通道):
// stream:profile 记录 MessageStream 子树每次 ≥50ms 的 React commit(phase +
// actualDuration),与 perf/interaction 的 longtask 时长对齐即可判定长任务
// 是消耗在 React 渲染内还是渲染外(store 监听器 / 布局等)。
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

interface CCAgentSessionViewProps {
  /** Topic root and reply divider, inside the existing message scroller. */
  messageStreamHeader?: ReactNode;
  sessionIdProp?: string;
  /** Host-read metadata for an embedded remote task intentionally absent from task lists. */
  sessionSnapshotProp?: Session | null;
  /**
   * 显式声明内嵌实例是否接管当前窗口路由的 header / 右栏主权。默认不传时沿用
   * 历史判据：只有无 sessionIdProp 的全屏路由实例拥有主权。SplitGroup 用它在
   * 多个常驻会话 pane 之间转移主权，避免切活动 pane 时卸载重挂聊天视图。
   */
  routeOwner?: boolean;
  compact?: boolean;
  orcaMode?: boolean;
  /**
   * 工具行采用紧凑布局 (flex-wrap 兜底)。
   * 之前从 orcaMode 派生 — 但 OrcaSplitView 的 toggle layout 下 pane 是满宽的,
   * 不需要 wrap;只有真正分屏 (split layout) 才需要。所以独立成 prop,
   * 由 OrcaSplitView 按 layout 决定是否传 true,与 orcaMode (路由/可见性语义)
   * 解耦。
   */
  compactToolbar?: boolean;
  hideRuntimeControls?: boolean;
  /**
   * 在非 ownsRoute 实例中也显示右栏开关按钮(Windows)。
   * 由 OrcaSplitView 传给 lead 实例,解决协同模式下 ownsRoute=false 导致
   * RSB toggle 不显示的问题。Mac 端由 MainLayout 浮层处理,不受此影响。
   */
  showRsbToggle?: boolean;
  /**
   * 本视图当前是否真实可见(挂载 ≠ 可见)。workdir 文件页的聊天 rail 折叠时
   * 视图仍挂载但宽度为 0。默认 true。
   * 注:红点不再依赖它 —— 展示与否都不影响「告警未处理」的判定(2026-07 统一);
   * 仍用于远程回执的 display-ready 门槛与其它按可见性收敛的逻辑。
   */
  viewVisible?: boolean;
  /**
   * 重型聊天流是否实时消费 makerChatStore snapshot。隐藏的 Orca worker pane
   * 仍 keep-alive，但这里传 false 避免每批 text delta 触发 Markdown/MessageStream。
   */
  chatRealtime?: boolean;
  /** RSB 协同 tab 注入的消息定位意图；detached 子窗不能依赖主窗 location.state。 */
  searchJumpProp?: ConversationSearchJump | null;
  onSearchJumpConsumed?: () => void;
  /** sidebar 子窗口内嵌视图不拥有 router，所有“打开其它会话”入口必须禁用。 */
  navigationMode?: SessionNavigationMode;
  /** split-pane 内部跳转前上报目标任务，让宿主替换发起跳转的 pane。 */
  onSessionNavigate?: SessionNavigationIntentReporter;
  /** 内嵌聊天触发侧栏动作时使用的可见 RSB bucket；消息身份仍由 sessionIdProp 决定。 */
  sidebarTargetSessionId?: string;
  /** 禁止该常驻视图在挂载时抢占键盘焦点（例如非 owner 的分屏 pane）。 */
  disableAutofocus?: boolean;
  /** 打开就是为了输入的紧凑视图（伙伴私聊话题面板）：照常把焦点放进输入框。 */
  focusComposerOnOpen?: boolean;
  shortcutFocusKey?: string;
  /** 历史回查只读视图：保留消息流与上下文，但不允许发送或修改 Session。 */
  readOnly?: boolean;
  /** Bot 路由提供的其它持久 Bot，交给标准输入框作为结构化委派目标。 */
  botMentions?: readonly ComposerBotMention[];
  /**
   * 本对话所属的伙伴身份（仅 Bot 路由传）。传入即把这个聊天当成「跟 TA 聊天」渲染：
   * 顶栏换成伙伴 lockup、assistant 气泡挂 TA 的头像、输入框使用伙伴称呼，保留标准权限入口。
   * 调用方须先验证持久归属并绑定 sessionId；运行快照不决定伙伴界面身份。
   */
  botIdentity?: BotChatBinding;
  /** The teammate's invitation stage (canonical chat only); `welcome` shows the first-hello wait while the chat is empty. */
  botInvitationStage?: string;
  /** Entry-time read boundary for a Bot chat; preserved after the live read position advances. */
  botUnreadBoundaryAt?: number | null;
  onBotReadThrough?: (at: number) => void;
  /** Stable composer draft key kept across optimistic side-chat creation -> ready. */
  draftKeyProp?: string;
  /** True while an optimistic side-chat fork is still running on the host. */
  awaitingSessionCreation?: boolean;
  /** True when optimistic side-chat creation failed and the tab stayed open with user input. */
  creationFailed?: boolean;
  /** Tracks the queued first message. Returns false if its tab is no longer live. */
  onPendingSendStateChange?: (queued: boolean) => boolean;
  /** Called once the first real message is sent after optimistic creation, so the tab can switch back to canonical sessionId draftKey. */
  onPendingDraftSettled?: () => void;
}

/**
 * 右栏「在场」声明器 —— 仅由「拥有当前路由的全屏聊天视图」条件挂载（见 ownsRoute
 * 判据，语义与 SessionContentHeaderRegistration 完全对称）。挂载 → 声明右栏在场，
 * MainLayout 渲染右栏面板；卸载（切走 / 退化成内嵌实例）→ 撤销在场，面板卸载，
 * 不会在 doc 模式等界面卡在展开态且无入口关闭。
 *
 * 为什么用条件挂载组件而非在 CCAgentSessionView 里无条件跑 effect：
 * CCAgentSessionView 会被多处内嵌复用（doc rail / 协同 worker 面板），无条件跑会
 * 让内嵌实例反复 true/false 抖动、或在内嵌实例上误声明在场。条件渲染本组件 =
 * 条件执行声明，卸载时自动撤销。用 useLayoutEffect 与槽位注册（feature-context）
 * 同步阶段语义一致，避免一帧闪烁。
 */
function RightSidebarAvailabilityRegistration({
  declare,
}: {
  declare: (available: boolean) => void;
}) {
  useLayoutEffect(() => {
    declare(true);
    return () => declare(false);
  }, [declare]);
  return null;
}

/**
 * 推当前 sessionId 给 MainLayout(Shell 据此从 store 拉对应桶持久化 tab 列表)。
 * 与 RightSidebarAvailabilityRegistration 同条件挂(ownsRoute 主实例),unmount 时
 * 推 null 让 Shell 退回空状态;sessionId 变化时 effect 重跑 declare 新值。
 */
function RightSidebarSessionIdRegistration({
  sessionId,
  subagentsAvailable,
  initialCollapsed,
  writeInitialCollapsedRecord = false,
  declare,
}: {
  sessionId: string;
  subagentsAvailable?: boolean;
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  declare: (
    sessionId: string | null,
    opts?: {
      initialCollapsed?: boolean;
      writeInitialCollapsedRecord?: boolean;
      subagentsAvailable?: boolean;
    },
  ) => void;
}) {
  useLayoutEffect(() => {
    declare(sessionId, { initialCollapsed, writeInitialCollapsedRecord, subagentsAvailable });
    return () => declare(null);
  }, [sessionId, subagentsAvailable, initialCollapsed, writeInitialCollapsedRecord, declare]);
  return null;
}

/**
 * 同 RightSidebarSessionIdRegistration 形态;推当前 session 的 workingDir 给 MainLayout,
 * Shell 注入 plugin ctx,file-browser plugin 据此驱动文件树 / 内容预览。
 * workdir 为空(remote session / 刚加载尚未解析)时推空串,plugin 自己判断渲染占位。
 */
function RightSidebarWorkdirRegistration({
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  declare,
}: {
  workdir: string;
  /** 非空 = SSH remote 会话(workdir 为远端路径);plugin 据此走远端 file-service。 */
  remoteHostId: string | null;
  /** device-link 会话归属：null = 已确认本机，undefined = 尚未解析。 */
  deviceLinkDeviceId?: string | null;
  declare: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}) {
  useLayoutEffect(() => {
    declare(workdir, remoteHostId, deviceLinkDeviceId);
    return () => declare('', null, undefined);
  }, [workdir, remoteHostId, deviceLinkDeviceId, declare]);
  return null;
}

/**
 * /workflows:从任务表挑最近的 local_workflow 任务。taskUpdates 里同一任务按
 * taskId / parentToolUseId 存多个别名键(指向同一 merged 对象),先按引用去重,
 * 再取 updatedAt/createdAt 最新的一个;时间缺失按 0 参与比较(平局取遍历靠后者)。
 */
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
    // No live runtime/capability means there is no validated subset to persist.
    // Keep the previous DB/UI truth instead of turning an unverified request
    // into a grant that only appears after restart.
    await input.refresh();
    return input.previous;
  }
  const applied = accepted;
  // Main validates, applies, persists, and rolls back under one session lock.
  // Renderer only refreshes the returned accepted subset; it never performs a second DB write.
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

/**
 * Order writable directory edits by the last runtime-accepted grant set, including re-additions.
 * ChatInput reports the removed path (rather than another render-time array snapshot),
 * so two quick removals from [A, B] become [B] then [] instead of [B] and stale [A].
 */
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
      // A committed DB/remote projection supersedes the last renderer snapshot. Do not
      // overwrite accepted state merely because an unrelated render repeated the old prop.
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
  liveSessionId?: string;
  liveChatRealtime?: boolean;
  sideChatCreatedAt?: string;
  firstMessagePreview?: ChatMessage;
  deferredCreationOptimisticMessage?: ChatMessage;
  pendingQueueLength?: number;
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
  if (!sideChatCreatedAt && firstMessagePreview && !visible.some(m => m.role === 'user') && pendingQueueLength === 0) {
    return [
      firstMessagePreview.isPendingPersist ? firstMessagePreview : { ...firstMessagePreview, isPendingPersist: true },
      ...visible,
    ];
  }
  return visible;
}

function SessionMessageStream({
  liveSessionId,
  liveChatRealtime = true,
  sideChatCreatedAt,
  firstMessagePreview,
  deferredCreationOptimisticMessage,
  pendingQueueLength = 0,
  messages: fallbackMessages,
  taskUpdates: fallbackTaskUpdates,
  ...restProps
}: SessionMessageStreamProps) {
  const liveHeavy = useLiveChatHeavySnapshot(liveSessionId, liveChatRealtime);
  const rawMessages = liveSessionId ? liveHeavy.messages : fallbackMessages;
  const liveTaskUpdates = liveSessionId ? (liveHeavy.taskUpdates ?? fallbackTaskUpdates) : fallbackTaskUpdates;
  const liveTimelineMessages = useMemo(() => {
    if (!liveSessionId) return fallbackMessages;
    const sideVisible = computeSideChatVisibleMessages(
      rawMessages,
      sideChatCreatedAt,
      firstMessagePreview,
      deferredCreationOptimisticMessage,
      pendingQueueLength,
    );
    return visibleVoiceCallMessages(sideVisible, restProps.activeVoiceCallId ?? null);
  }, [
    liveSessionId,
    fallbackMessages,
    rawMessages,
    sideChatCreatedAt,
    firstMessagePreview,
    deferredCreationOptimisticMessage,
    pendingQueueLength,
    restProps.activeVoiceCallId,
  ]);
  const ready = useInitialPaint(() =>
    !restProps.historyLoaded
      ? !!restProps.hasMoreMessages
      : liveTimelineMessages.length >= RENDER_WINDOW_INITIAL_ITEMS * 3,
  );
  if (ready) {
    return (
      <MessageStream
        {...restProps}
        messages={liveTimelineMessages}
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
  // 新建页里还没发送的任务从任何入口(侧栏、搜索、深链)打开都回到新建页继续编辑:
  // 工作区、协同等草稿选项只在新建页上有。已进入乐观发送交接(存在本地 creationPreview)时
  // 不得再重定向回新建页。
  if (!props.sessionIdProp && sessionId && sessionId === provisionalDraftId && !hasLocalCreationPreview) {
    return <Navigate to="/cc-agent/new" replace />;
  }
  return (
    <SessionRouteOriginGate sessionId={props.sessionIdProp ?? sessionId}
      ownsWindowRoute={effectiveNavigationMode === 'route-owner'}>
      <CindyMakeSessionGate
        sessionId={props.sessionIdProp ?? sessionId}
        sessionSnapshot={props.sessionSnapshotProp}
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

function CCAgentSessionContent({
  messageStreamHeader,
  sessionIdProp,
  sessionSnapshotProp,
  routeOwner,
  compact,
  orcaMode,
  compactToolbar = false,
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
  const hasPluginStatusbar = usePluginUiHas('statusbar');
  const hasComposerHeader = usePluginUiHas('composer.header');
  const [composerHeaderTarget, setComposerHeaderTarget] = useState<HTMLDivElement | null>(null);
  const { sessionId: paramSessionId } = useParams<{ sessionId: string }>();
  const sessionId = sessionIdProp ?? paramSessionId;
  const botChatIdentity = resolveBotChatIdentity(botIdentity, sessionId);
  const localCreationPreview = useSyncExternalStore(sessionsStore.subscribe, () => sessionsStore.getCreationPreview(sessionId));
  const remoteCreationPreview = useSyncExternalStore(remoteProjectsStore.subscribe, () =>
    remoteProjectsStore.getCreationPreview(sessionId));
  const creationPreview = localCreationPreview ?? remoteCreationPreview;
  // 普通本机任务乐观秒切通常在 <200ms 内完成：延迟 280ms 再显示左下角「正在启动…」，
  // 避免正常创建闪一下 spinner；本机 worktree 检出与远程创建仍立即提示。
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
      // The session view owns the card even when it is embedded in a workdir
      // rail or Orca worker pane. Route parsing cannot identify those surfaces.
      if (!viewVisible || !sessionId || payload.sessionId !== sessionId) return;
      if (payload.target === 'plugin_settings') {
        navigate(`/plugins?ghost=${encodeURIComponent(payload.ghostId)}`);
        return;
      }
      navigate('/settings?tab=providers');
    });
  }, [navigate, sessionId, viewVisible]);

  // MainLayout 经 Outlet context 下发右栏相关能力(二级路由由 CCAgentFeatureLayout
  // 透传,否则这里会断链拿不到):
  //   - rightSidebarCollapsed:折叠态,用于 useProportionalWidth 的 compact 判定;
  //     真无 Outlet 祖先时兜底 true(折叠态)。
  //   - onToggleRightSidebar:右栏开关点击回调(切换折叠 + 展开时设宽=主区域一半)。
  //   - setRightSidebarAvailable:声明右栏「在场」——只有路由主实例(全屏聊天视图)
  //     该声明,MainLayout 据此渲染右栏面板。
  // 嵌入实例(OrcaSplitView / workdir-browse rail)经同一条透传链读到这些值,但因
  // 下方 ownsRoute 判据为 false,既不渲染开关也不声明在场。
  const outletContext = useOutletContext<{
    rightSidebarCollapsed?: boolean;
    onToggleRightSidebar?: () => void;
    rightSidebarSide?: 'left' | 'right';
    setRightSidebarAvailable?: (available: boolean) => void;
    setRightSidebarSessionId?: (
      sessionId: string | null,
      opts?: { initialCollapsed?: boolean; writeInitialCollapsedRecord?: boolean },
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
  // 从 Automations 的 RunHistoryCard 跳过来的 navigate 会带 state.from='automations'，
  // 在聊天区左上角显示一个返回按钮；点别的 session 入口（不带 state）时按钮自然消失。
  const navState = location.state as { from?: string; sourceSessionId?: unknown } | null;
  const cameFromAutomations = navState?.from === 'automations';
  // /review 审查任务不在任务列表里,从来源任务的审查卡片进入时带上来源 id,
  // 左上角给出回到来源任务的返回按钮(侧栏收起时这是唯一的回路)。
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
  const [focusedMessageTarget, setFocusedMessageTarget] = useState<{
    clientId: string;
    requestId: number;
  } | null>(null);
  const requestFocusMessage = useCallback((clientId: string) => {
    setFocusedMessageTarget((current) => ({
      clientId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  }, []);
  const clearSearchJumpState = useCallback(() => {
    if (searchJumpProp !== undefined) {
      onSearchJumpConsumed?.();
      return;
    }
    navigate(`${location.pathname}${location.search}`, {
      replace: true,
      state: {
        ...((location.state as Record<string, unknown> | null) ?? {}),
        searchJump: undefined,
      },
    });
  }, [
    location.pathname,
    location.search,
    location.state,
    navigate,
    onSearchJumpConsumed,
    searchJumpProp,
  ]);
  const [handoffPillDismissed, setHandoffPillDismissed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId 是会话切换重置触发器。
  useEffect(() => {
    setHandoffPillDismissed(false);
    setFocusedMessageTarget(null);
  }, [sessionId]);
  // workdir-browse 模式 (右侧 chat rail) 用 compact: true,padding 收到 10/0,
  // 让窄 rail 里的消息和输入框尽量铺满。
  const isCompactRail = compact ?? location.pathname.startsWith('/cc-agent/files/');
  const isOrcaMode = orcaMode ?? location.pathname.startsWith('/cc-agent/orca/');
  // 路由主实例判据(与 SessionContentHeaderRegistration 同款):默认只有全屏路由
  // 实例拥有右栏 / header 主权。SplitGroup 的常驻 pane 可用 routeOwner 显式转移
  // 主权；其它内嵌复用实例(doc rail / Orca worker)不传，行为保持不变。
  const ownsRoute = paneFocused && (routeOwner ?? (!sessionIdProp && !isCompactRail && !isOrcaMode));
  // Header/right-sidebar ownership is narrower than hardware task actions.
  // A visible file-browse rail is still the open task, even when it is compact.
  // Split panes stay mounted together; only the route-owning pane may consume
  // hardware commands. The compact files rail is not a split pane.
  const ownsHardwareTaskActions =
    paneFocused &&
    (ownsRoute ||
      (Boolean(sessionId) &&
        viewVisible &&
        navigationMode !== 'sidebar-embedded' &&
        navigationMode !== 'split-pane'));
  const isMac = window.electronAPI?.platform === 'darwin';
  // messageWidth：消息流容器宽度（视觉边距 50px / compact 20px）
  // inputWidth：ChatInput / 状态栏 / workingDir 行的宽度（视觉边距 40px / compact 10px）
  // doc rail 内嵌场景(isCompactRail)恒 compact;主会话不显式传 compact,由 hook
  // 自身按实测容器宽 `< AUTO_COMPACT_THRESHOLD`(700px)自动切 compact——右栏打开
  // 把主区压到阈值之下时, padding 50→20 平滑收紧,不臃肿。
  // 历史 caveat(已不再适用):早期尝试过按 `rightSidebarCollapsed` 布尔即时切 compact,
  // 右栏 250ms transition 期间 parent 还是 stale 宽度,messageWidth 先扩出去顶过
  // parent → mx-auto 失效 → padding 被压成 0 → 视觉上消息"先顶到最左再缩回来"。
  // 现在的方案由 hook 内 ResizeObserver 直接更新继承 CSS 宽度变量；React 只在
  // compact 阈值跨越时切换一次。这里继续只传 isCompactRail,不要再叠
  // rightSidebarCollapsed 进来。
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
  const { refreshSessions, patchLocal: patchLocalSession } = useCCSessionActions();
  // /ctr 接管态: attached=true 时把 ChatInput 替换为 TakeoverMask, 防止 desktop
  // 用户跟 IM 端 race; permission/ask/plan 三个 prompt 不替换 — 它们是 SDK 反向触
  // 发, 飞书那边的 setInteractionListener 会接管, 这里渲染保持兜底视觉一致
  // (实际接管期间 desktop renderer 收不到 INTERACTION_REQUEST 广播)。

  // ---------------------------------------------------------------------------
  // Session data: always fetch from server on sessionId change (requirement 1).
  // sessionFromList provides instant rendering from cache while server responds.
  // ---------------------------------------------------------------------------
  const [serverSession, setServerSession] = useState<Session | null>(null);
  const [, bumpSessionPatchVersion] = useState(0);
  const sessionRefreshSequenceRef = useRef(createSessionRefreshSequence());
  const sessionSnapshotPatchBufferRef = useRef(createSessionSnapshotPatchBuffer<Session>());
  // commit 阶段同步切 scope：中断 render 不得提前丢弃旧 session 的在途状态；layout effect
  // 又会先于 fetch / push 的 passive effect 执行，旧异步闭包在新视图提交后仍无法污染它。
  useLayoutEffect(() => {
    sessionRefreshSequenceRef.current.setSession(sessionId ?? null);
    sessionSnapshotPatchBufferRef.current.setSession(sessionId ?? null);
  }, [sessionId]);
  // device-link:远程会话不在本地 DB,按 sessionId 精准订阅 remoteProjectsStore，
  // 避免无关远端任务更新触发整个会话视图重渲染。
  const remoteSessionFromList = useRemoteProjectSessionById(sessionId);
  const getSessionDeviceId = remoteProjectsStore.getSessionDeviceId;
  const sessionFromList = sessionId
    ? (localSessionFromList ?? remoteSessionFromList ?? null)
    : null;
  // 切 session 后 effect 才清 state；同步按 id 过滤，避免旧 serverSession 污染新视图或作为 patch base。
  const currentServerSession = serverSession?.id === sessionId ? serverSession : null;
  const currentServerSessionRef = useRef<Session | null>(null);
  useLayoutEffect(() => {
    currentServerSessionRef.current = currentServerSession;
    if (currentServerSession && sessionId) {
      // merge 在 render 中保持纯读取；只在对应完整 snapshot 确实提交后确认该 revision。
      sessionSnapshotPatchBufferRef.current.acknowledgeCommitted(sessionId, currentServerSession);
    }
  }, [currentServerSession, sessionId]);
  // Prefer server-fetched data; fall back to cached list for instant first paint。初始 GET
  // 尚未到达时，暂存 patch 也覆盖到 list snapshot 上，但不把不完整 list 提升为 serverSession。
  // 远程会话 currentServerSession 恒为 null(下方 effect 跳过本地 get),故走 sessionFromList。
  const sessionBase = currentServerSession ?? sessionFromList ?? creationPreview?.row
    ?? (sessionSnapshotProp?.id === sessionId ? sessionSnapshotProp : null);
  const session =
    sessionId && sessionBase
      ? sessionSnapshotPatchBufferRef.current.merge(sessionId, sessionBase)
      : null;
  // Moving to, or continued on, another computer: this copy takes no input (the host enforces it).
  const readOnly = readOnlyProp || !!session?.taskMove;
  const isOrcaLeadSessionView = session?.orcaRole === 'lead';
  useEffect(() => {
    if (!sessionId || !session || !canNavigateSession || readOnly
      || ['side-chat', 'bot', 'review'].includes(session.source ?? '')) return;
    return watchSideChatTabs(sessionId);
  }, [sessionId, session?.id, session?.source, session?.deviceLinkDeviceId, session?.deviceLinkConnectionStatus, canNavigateSession, readOnly]);

  // Bot route gates have already checked durable ownership. The async runtime
  // snapshot may be absent during load/reconnect; it must never change the skin.
  // The call is app-wide; this page only tells whether it belongs to this task.
  const voiceCall = useVoiceCallSummary();
  const voiceModeOpen = voiceCall.open && voiceCall.sessionId === sessionId;
  const activeVoiceCallId = voiceCall.sessionId === sessionId ? voiceCall.callId : null;
  const voiceQuestionBridge = useRef<VoiceQuestionTarget | null>(null);
  const companionSettingsOpen = new URLSearchParams(location.search).get('settings') === '1';
  const openVoiceSettings = useCallback(() => {
    if (!botChatIdentity) {
      navigate('/settings?tab=voice-input');
      return;
    }
    const search = new URLSearchParams(location.search);
    search.set('settings', '1');
    search.set('settingsPage', 'voice');
    navigate(`${location.pathname}?${search.toString()}`);
  }, [botChatIdentity, location.pathname, location.search, navigate]);
  // assistant 气泡左侧的伙伴头像。节点在整场对话里是同一个,memo 住让 MessageItem
  // 的 memo 比较仍然成立(否则每帧新节点 = 全流重渲染)。仅依赖头像渲染字段，避免
  // BotSessionView 验证完成切换 canonicalChat 时打穿整条消息流的 memo。
  const hasBotAvatar = Boolean(botChatIdentity);
  const botAvatarId = botChatIdentity?.id;
  const botAvatarName = botChatIdentity?.name;
  const botAvatarValue = botChatIdentity?.avatar;
  const botAvatarColor = botChatIdentity?.avatarColor;
  const botAvatarDeviceId = botChatIdentity?.deviceId;
  const botAssistantAvatar = useMemo(
    () => (botChatIdentity ? <BotAvatar bot={botChatIdentity} size="sm" /> : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BotAvatar only reads avatar identity fields
    [hasBotAvatar, botAvatarId, botAvatarName, botAvatarValue, botAvatarColor, botAvatarDeviceId],
  );

  // worktree-parallel-sessions:订阅当前 session 的 worktree 创建态(creating/failed)。
  // 触发源:NewMakerDraftRoute 的 worktree 异步创建路径。
  // 没有创建态时返回 undefined,workingDir chip 行走原 Monitor+basename 显示分支。
  const worktreeCreation = useWorktreeCreation(sessionId);
  // worktree meta:当前 session 跑在某个 worktree 里时返回 { baseRepo, name, branch, path };
  // 否则 null。workingDir chip 用这个把显示从单一 "feat-button-ui" 升级成
  // "xdt-maker (feat-button-ui)",一眼看出这是 baseRepo xdt-maker 上的 worktree。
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

  // Fetch fresh session data from server whenever confirmedSessionId changes.
  useEffect(() => {
    const refreshSequence = sessionRefreshSequenceRef.current;
    setServerSession(null); // reset so stale data from previous session doesn't linger
    if (!confirmedSessionId) return;
    // device-link 远程会话:跳过本地 DB get(会 404),元数据走 remoteProjectsStore。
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

  // device-link streaming tier:进入远程会话时订阅该会话的 `session:<id>` topic → 被控端把该会话
  // 的实时流(heavy:maker:event/status/input/interaction/messages)经 push 流回 makerChatStore,
  // 并触发被控端"正在被控"横幅(订阅 session:<id> = 活跃控制)。离开 / 切走时取消订阅(停推流 + 清
  // 横幅)。listing tier 只订阅 'sessions'(列表,不开横幅),故只有真正打开会话才让对方看到被控。
  // 解析当前会话所属远程设备 id。store 有 origin 时取 store 值(随 store 变化更新,useMemo 让同设备
  // 返回同一字符串,避免下游 effect 无谓重跑)。
  const wasRemoteSessionRef = useRef(false);
  const lastRemoteSessionIdRef = useRef<string | undefined>(undefined);
  const storeRemoteDeviceId = useRemoteSessionDeviceId(sessionId);
  // 切会话:在 render 阶段同步重置"曾是远程会话"标记(不靠 effect,避免新会话首帧误判)。
  if (lastRemoteSessionIdRef.current !== sessionId) {
    lastRemoteSessionIdRef.current = sessionId;
    wasRemoteSessionRef.current = false;
  }
  // 粘滞:本机 relay 瞬时重连会 clear() 掉镜像(含当前会话 origin)。此时回退到最后已知 deviceId,
  // 让当前远程会话在重连窗口内不被判成"已结束"——视图保留、RemoteSessionBanner 显示「重连中」、
  // 同步引擎仍绑定该设备(relay 回 online 自动重订阅 + 对账),子组件继续按远程处理。
  //
  // 走共享的 stickySessionOrigin,而不是本视图自己记一份 ref(greptile P1):那份模块级缓存
  // 正是 makerApiForSticky 等消费方读的同一份,而它只在被查询时预热。视图各记各的,会出现
  // 「视图这份热了、模块那份还是冷的」—— 用户在**首次开启协同之前**撞上 relay 瞬断,
  // makerApiForSticky 就会退回本机,在控制端建出 team。一份缓存,不会有两份各自预热的问题。
  const remoteDeviceId = useStickyRemoteSessionDeviceId(sessionId);
  const sessionBinding = useSessionBinding(remoteDeviceId ? undefined : sessionId);
  // 右栏本地-only 能力需要区分三态：字符串=远端、null=已确认本机、undefined=归属尚未解析。
  // 冷启动 / bootstrap 竞态期间宁可暂时禁用系统文件打开，也不能把被控端 file:// 交给控制端。
  const rightSidebarDeviceLinkDeviceId =
    remoteDeviceId ?? session?.deviceLinkDeviceId ?? (session ? null : undefined);
  const composerBotMentions = useTaskBotMentions(
    rightSidebarDeviceLinkDeviceId,
    session?.remoteHostId,
    botMentions,
  );
  // Every side chat entry uses the sidebar menu's gate, with the resolved origin
  // so shared-task guests fail it before the list snapshot carries it (#9136).
  // null = available; otherwise the reason shown by /side.
  const sideChatBlockedKey = sideChatUnavailableKey(session, rightSidebarDeviceLinkDeviceId)
    ?? (canNavigateSession ? null : 'chat.sideChat.mainTaskOnly');
  // Durable Subagent status for the chat cards. Wait until ownership resolves:
  // an unresolved task must not read this machine's store for a remote task.
  const subagentRunStatuses = useSubagentRunStatusIndex({
    sessionId,
    deviceId: rightSidebarDeviceLinkDeviceId,
    enabled: rightSidebarDeviceLinkDeviceId !== undefined,
  });

  /**
   * Does this task own visible Subagent runs?
   *
   * The entry used to be decided by the parent's *current* harness, which is
   * not what owns the children. Switching a Pi task to Claude Code or Codex
   * leaves its detached runners going — they hold credentials and write the
   * workspace, and `stopAgentTaskHandler` keeps a path to stop them — while the
   * sidebar tab that monitors them and offers the per-child stop disappeared
   * the moment the harness changed.
   */
  const [sessionOwningSubagentRuns, setSessionOwningSubagentRuns] = useState<string | null>(null);
  // Keyed by the session it was observed for, so navigating to another task
  // cannot inherit the previous one's answer while its own read is still out.
  const subagentRunsPresent = Boolean(sessionId) && sessionOwningSubagentRuns === sessionId;

  // A task that has Subagents owns one durable Subagent tab. Both on history
  // mount and on the first live child we only ensure the tab exists — never
  // stealing OS focus, replacing an already-active tab, or opening the sidebar.
  //
  // Not gated on `agentKind`: discovery decides by what is actually on disk. It
  // registers nothing for a task with no visible runs, so widening the gate costs a
  // non-Pi task one list read (plus a session-filtered change subscription) and
  // opens no tab.
  //
  // The durable truth lives on the data-owning device, so a device-link task
  // must discover through `deviceLink.invoke`: the controller's own DB has no
  // row for it and answers `unsupported`, which used to leave the tab
  // unregistered forever even though the panel itself already reads remotely.
  // This effect sits below `remoteDeviceId` because it depends on it.
  useEffect(() => {
    if (awaitingCreation || !ownsWindowRoute || !viewVisible || !sessionId) return;
    const requestOwner = getDataOwnerGeneration();
    return startSubagentTabDiscovery({
      sessionId,
      deviceId: remoteDeviceId ?? null,
      listLocal: () => window.electronAPI.localDb.subagentRuns.list({ sessionId }),
      listRemote: async (deviceId) =>
        (await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:subagent-runs:list', [
          { sessionId },
        ])) as SubagentRunsListResponse,
      // The same predicate the panel uses, and deliberately not a local copy of
      // it. This one used to drop `runId === null`, which is exactly the
      // *whole-session invalidation* a `/clear` or a rewind past the Subagent's
      // start emits: the records go away and nothing here noticed, so a task
      // that switched to Claude Code or Codex kept declaring an entry whose
      // runs no longer existed. `sessionId` is always a real id on that
      // payload — only `runId` is nullable — so the scoping is unchanged.
      subscribeLocalChanges: (onChanged) =>
        window.electronAPI.localDb.subagentRuns.onChanged((payload, ownerStamp) => {
          if (!isCurrentSubagentRunsChange(payload, ownerStamp, sessionId)) return;
          onChanged();
        }),
      // The data-owning device forwards its own change push over the link (session
      // topic); discovery only listens once that Host's list reply declared it.
      subscribeRemoteChanges: (onChanged) =>
        window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
          if (push.deviceId !== remoteDeviceId || push.channel !== 'local-db:subagent-runs:changed') return;
          if ((push.payload as { sessionId?: unknown } | null)?.sessionId !== sessionId) return;
          if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
          onChanged();
        }),
      registerTab: () => openSubagentsTab(sessionId, SUBAGENT_TAB_REGISTER_ONLY),
      isRequestOwnerCurrent: () => isDataOwnerGenerationCurrent(requestOwner),
      onPresenceChange: (present) => setSessionOwningSubagentRuns(present ? sessionId : null),
    });
  }, [awaitingCreation, ownsWindowRoute, remoteDeviceId, sessionId, viewVisible]);

  // device-link 远程会话:重 topic 订阅(含 WS 重连 / 被控端回在线时重建)+ 消息对账触发
  // (重连 / presence / turn 结束 / 窗口聚焦 / 手动)。修「控制端丢消息」—— 以被控端为准重新同步。
  // 本机会话(remoteDeviceId 为 undefined)整体 no-op。resync 供连接 banner 的「重新同步」按钮用。
  useEffect(() => {
    if (!viewVisible || !remoteDeviceId || !sessionId || !remoteProjectsStore.getCreationPreview(sessionId)) return;
    // Hold the early topic until this view leaves. The regular sync engine can
    // acquire the same ACK when creation completes without an unsubscribe gap.
    const subscription = createRemoteSessionSubscription(remoteDeviceId, sessionId);
    void subscription.subscribe().catch(() => undefined);
    return subscription.release;
  }, [viewVisible, remoteDeviceId, sessionId]);
  const remoteSync = useRemoteSessionSync(
    viewVisible ? confirmedSessionId : undefined,
    viewVisible ? remoteDeviceId : undefined,
  );
  // 远程会话连接健康(本机断链重连中 / 被控端离线)→ 顶部 banner 提示 + 手动重新同步。
  const remoteConn = useRemoteSessionConnection(remoteDeviceId);
  const remoteLinkIssue = useDeviceLinkConnectionIssue(!!remoteDeviceId, remoteDeviceId);
  const remoteSessionUnavailable = remoteConn === 'reconnecting' || remoteConn === 'host-offline';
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
  // 插件卡片上的归档任务按钮,以及 PR 合并后「看过并离开」的自动归档(只在普通任务页,
  // Orca 分屏里的成员任务和伙伴会话不自动收走)。
  useGhostCardTaskArchive({ session, archive, remoteWritesBlocked, autoArchive: !isOrcaMode && !botChatIdentity });
  // 列表级 activity 在重 topic 的 maker status 之前就可用。远程 turn 正在执行 / 等待
  // 交互时,session 行天然是 startedAt > endedAt,不能把这个正常在飞窗口误判成
  // 「应用退出中断」。直接门控首帧,再锁存本次视图,避免 activity 终态与 ended patch
  // 先后到达时横幅闪现。
  const remoteSessionActivity = useRemoteSessionActivity(sessionId ?? '', remoteDeviceId);
  const remoteTurnActive = isRemoteSessionActivityActive(remoteSessionActivity);

  // device-link 远程会话:非选中行镜像**被控端自己的全局模型预设**。先 pull 一次,再订阅
  // NEW_MAKER_DRAFT_CHANGED 全量回流;本地控制端只显示 / 乐观更新镜像,绝不污染自己的预设。
  // 选中模型仍走远程 session 的 DB/runtime live 值,所以其它对话改同一模型预设时不会覆盖它。
  const remoteModelMemoryScopeKey = remoteDeviceId && sessionId ? `session:${sessionId}` : null;

  useEffect(() => {
    if (!remoteDeviceId || !remoteModelMemoryScopeKey) return;
    const deviceId = remoteDeviceId;
    const scopeKey = remoteModelMemoryScopeKey;
    const agent = dbToMakerAgentKind(session?.agentKind);
    const vendorSlot = agent === 'claude-code' ? 'claudeCode' : agent;
    let cancelled = false;

    const applySnapshot = (snapshot: RemoteModelMemorySnapshot | undefined) => {
      if (!cancelled) replaceScope(scopeKey, snapshot);
    };

    window.electronAPI.deviceLink
      .invoke(deviceId, 'maker:get-new-maker-defaults', [agent])
      .then((value) => {
        const defaults = value as { providerModelMemory?: RemoteModelMemorySnapshot } | null;
        applySnapshot(defaults?.providerModelMemory);
      })
      .catch(() => {
        // 旧版被控端无该 channel / 离线:保持空镜像,非选中行回落模型默认。
      });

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
  }, [remoteDeviceId, remoteModelMemoryScopeKey, session?.agentKind]);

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
          // 旧版被控端 / 离线时仍保留控制端乐观镜像,不回退写本机预设。
        });
    });
  }, [remoteDeviceId, remoteModelMemoryScopeKey]);

  // device-link 边界:正在查看的远程会话 origin 从 remoteProjectsStore 消失时按真实来因决定去留
  // (整库 clear/HMR/重连不退回也不误报;设备明确 removeDevice 且 ownsWindowRoute 时提示并退回)。
  useRemoteSessionExit({
    sessionId,
    storeRemoteDeviceId,
    remoteDeviceId,
    mirroredSession: sessionFromList,
    remoteConn,
    ownsWindowRoute,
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

  // F-COLLAB / 通用 stale 修复: serverSession 只在 sessionId 变化时拉一次, 之后
  // 永不更新; 而 `session = serverSession ?? sessionFromList`, serverSession 一旦
  // 拉到就永远盖过 sessionFromList。这导致 main 端 broadcast 的 session patch
  // (典型: setSessionOrcaRole 改 orcaRole='lead', 或 archive 改 status) 即便 store
  // 端 patchLocal 已经响应, CCAgentSessionView 内的 serverSession 仍是初次快照,
  // collabEnabled 等派生状态不会重算 → MCP team 工具触发
  // 后 ChatInput pill / orcaMode effect 等都不响应。
  //
  // 修法: 订阅 sessions:patched 事件, 对应 sessionId 的 patch 同步合并到
  // serverSession。手动 toggle 路径不依赖本 effect (它走 navigate 触发 remount
  // 重拉 serverSession), MCP / 飞书等外部触发路径必须靠这条响应链。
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
        // 已有完整 snapshot：patch 比在途 GET 更新，失效旧 GET 后合并全部暂存字段。
        refreshSequence.invalidate(patchedId);
        setServerSession((prev) =>
          patchBuffer.merge(patchedId, prev?.id === patchedId ? prev : fullSnapshot),
        );
      } else {
        // 初始 GET 是当前唯一完整 row，不能因 list snapshot 中途出现而失效。先让派生
        // session 显示暂存 patch；若 GET 已 setState 尚未 render，functional update 也能合并。
        bumpSessionPatchVersion((version) => version + 1);
        setServerSession((prev) =>
          prev?.id === patchedId ? patchBuffer.merge(patchedId, prev) : prev,
        );
      }
      // 被控端本机:控制端远程切的 fastMode 经 persistSessionFields 广播到这里 → 镜像进 chat
      // in-memory,让本机打开的 fast 开关也即时跟随(以被控端为准;幂等,不碰本机乐观路径)。
      makerChatStore.mirrorSessionFields(patchedId, patch);
    });
    return unsub;
  }, [sessionId]);

  // 本机打开中的会话被外部(典型:控制端远程删除)置为 deleted → 主动退出该视图。
  // 否则会停留在已删会话里、还能继续发消息把它"写活"。仅对 deleted 强制退出;archived
  // 保持可浏览(与本机归档后仍可看 + 发消息自动恢复的既有语义一致)。本机自删走 navigate
  // 后视图已卸载,不会触发本 effect。
  useEffect(() => {
    if (!sessionId) return;
    if (session?.status === 'deleted') {
      makerChatStore.purgeSession(sessionId);
      // 分屏树同步收敛：已删任务的 pane 立即塌缩，持久化布局不再保留死节点；
      // 嵌入 pane 靠这一步退出（下方 return 不导航），owner 导航后也不会恢复它。
      splitGroupStore.removeSession(sessionId);
      if (!ownsWindowRoute) {
        log.info('deleted session navigation ignored by embedded sidebar view', { sessionId });
        return;
      }
      navigate('/cc-agent', { replace: true });
    }
  }, [session?.status, sessionId, navigate, ownsWindowRoute]);
  const vendorAuthGate = useVendorAuthGate();
  const { confirm: confirmRebalance } = useConfirmDialog();
  const [workerRouteChecked, setWorkerRouteChecked] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId || !searchJump) return;
    if (ownsWindowRoute && !session) return;
    // The route owner hands Worker jumps to the Lead sidebar. Do not consume
    // the anchor in this temporary view while its workflow read is in flight.
    if (ownsWindowRoute && !isOrcaMode && !isCompactRail && session
      && isOrcaWorkerSession(session) && workerRouteChecked !== location.key) return;
    if (searchJump.sessionId !== sessionId) {
      if (!session) return;
      // 仅路由主权实例回收「跳转目标 ≠ 当前会话」的陈旧状态：分屏的嵌入 pane
      // sessionId 固定，跨会话跳转时它们天然不匹配，若也清理会把 owner 正在
      // 消费的跳转取消掉（异步 loadAround 被 cleanup 置为 cancelled）。
      if (!isOrcaMode && !isOrcaLeadSessionView && ownsWindowRoute) {
        clearSearchJumpState();
      }
      return;
    }
    let cancelled = false;
    const currentState = makerChatStore.getSnapshot(sessionId);
    // "目标已在 messages 里"不等于"窗口连续覆盖到它":先前一次补齐失败的跳转会把目标以
    // 孤岛形式 merge 进窗口(它与已加载的尾部之间隔着没加载的历史)。这时若直接 focus 就
    // 返回,store 侧的自愈补齐永远不会被触发,中间缺失一直修不回来(#676 review)。
    // 判定逻辑抽在 canFocusWithoutJumpLoad,由 searchJumpTargeting.test.ts 直接覆盖。
    if (canFocusWithoutJumpLoad(currentState, searchJump.messageClientId)) {
      requestFocusMessage(searchJump.messageClientId);
      clearSearchJumpState();
      return;
    }
    // 加载失败(取不到权威行 / 请求 reject)时的收口:目标只要**此刻**还渲染在窗口里,就直接
    // focus 它、不报错 —— 导航到一行已经在屏上的消息根本不需要网络(被控端临时离线时
    // invokeRemote 会 reject)。孤岛标记保留,留给下一次跳转再试修复。
    //
    // 必须查**实时**快照,不能用进 effect 时捕获的布尔值:请求飞行期间远程权威重建可能已经把
    // 那一行移除(并 bump 代际,正是 loadAround 返回 null 的原因之一),那时照旧 focus 一个已
    // 不存在的 clientId 会白吞掉这次跳转 —— 既不导航也不报错,MessageStream 还会在后续每次
    // 渲染里线性扫描这个找不到的 id(#676 review codex P1 + copilot)。
    const targetStillInWindow = (): boolean =>
      makerChatStore
        .getSnapshot(sessionId)
        .messages.some((message) => message.clientId === searchJump.messageClientId);
    const finishWithFallback = (): void => {
      if (targetStillInWindow()) {
        requestFocusMessage(searchJump.messageClientId);
      } else {
        toast.error(t('ccAgent.search.jumpFailed'));
      }
      clearSearchJumpState();
    };
    const loadAround =
      searchJump.messageIdKind === 'clientId'
        ? makerChatStore.loadAroundMessageClientId
        : makerChatStore.loadAroundMessage;
    void loadAround(sessionId, searchJump.messageId, { radius: 60 })
      .then((message) => {
        if (cancelled) return;
        if (message) {
          requestFocusMessage(message.clientId);
          clearSearchJumpState();
          return;
        }
        finishWithFallback();
      })
      .catch((err) => {
        if (!cancelled) {
          log.warn('Failed to load search hit context:', err);
          finishWithFallback();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    clearSearchJumpState,
    isOrcaLeadSessionView,
    isOrcaMode,
    isCompactRail,
    location.key,
    ownsWindowRoute,
    requestFocusMessage,
    searchJump,
    session,
    sessionId,
    t,
    workerRouteChecked,
  ]);

  // 后台任务面板行点击 → 聊天流定位对应任务卡:sessionId 匹配当前会话才消费;
  // 消息不在已加载窗口时先 loadAround 补上下文再定位(与搜索跳转同一收口)。
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const unsubscribe = subscribeChatTaskFocus((focusSessionId, clientId) => {
      if (cancelled || focusSessionId !== sessionId) return;
      if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
        requestFocusMessage(clientId);
        return;
      }
      void makerChatStore
        .loadAroundMessageClientId(sessionId, clientId, { radius: 60 })
        .then((message) => {
          if (cancelled) return;
          if (message || hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            requestFocusMessage(message?.clientId ?? clientId);
            return;
          }
          toast.error(t('ccAgent.search.jumpFailed'));
        })
        .catch((err) => {
          if (cancelled) return;
          if (hasChatTaskFocusTarget(makerChatStore.getSnapshot(sessionId), clientId)) {
            requestFocusMessage(clientId);
            return;
          }
          log.warn('Failed to load chat task focus context:', err);
          toast.error(t('ccAgent.search.jumpFailed'));
        });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [requestFocusMessage, sessionId, t]);

  // 选中一个 Worker session 时,如果当前是普通单 session 路由,自动跳到 Lead
  // 普通路由并用 worker query 作为协同 tab 的初始 hint。doc 模式 (`/cc-agent/files/...`) 下不跳——doc 应该一直
  // 是 doc,Worker session 就在 chat rail 里正常渲染。
  useEffect(() => {
    if (!ownsWindowRoute || !session || !sessionId || isOrcaMode || isCompactRail) return;
    if (!isOrcaWorkerSession(session)) return;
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

  // F2: controlled folder picker open state
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const projectInfo = useProjectInfo(session?.deviceLinkDeviceId ?? null);
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);

  // ── Full-area drag-and-drop (F-FI-1 enhancement) ──
  // Attachments are managed here so the entire content area can act as a drop zone.
  // image-local-cache: pass sessionId so addFiles/addClipboardImage can cache
  // images into userData/cc-agent/images/{sessionId}/ via IPC.
  const [queueComposerEdit, setQueueComposerEdit] = useState<QueueComposerEditState | null>(null);
  const activeQueueComposerEdit =
    queueComposerEdit?.sessionId === sessionId ? queueComposerEdit : null;
  const queueComposerEditRef = useRef(queueComposerEdit);
  queueComposerEditRef.current = queueComposerEdit;
  const currentSessionIdRef = useRef(sessionId);
  currentSessionIdRef.current = sessionId;
  const queueComposerEditSavingRef = useRef(false);
  const queueComposerEditCleanupRef = useRef<{
    edit: QueueComposerEditState;
    files: readonly AttachedFile[];
  } | null>(null);
  const composerDraftKey = activeQueueComposerEdit?.draftKey ?? draftKeyProp ?? sessionId;
  const attachmentState = useAttachments(confirmedSessionId ?? sidebarTargetSessionId ?? sessionId, composerDraftKey);
  const queueComposerEditAttachmentsRef = useRef<readonly AttachedFile[]>([]);
  queueComposerEditAttachmentsRef.current = attachmentState.attachments;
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

  // ── Dynamic overlay height for MessageStream bottom padding ──
  // Callback ref: defensive against overlay DOM swap (e.g. Plan Viewer expand
  // mounts a different wrapper). A plain `useRef` + `useEffect([])` would leave
  // the observer bound to the dead node → stale `overlayHeight` → wrong
  // `bottomPadding` → MessageStream pins to the wrong "bottom".
  // A setState-based callback ref re-runs the observer effect on every node swap.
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

  // F-FP-5: 点击 workingDir → 在系统文件管理器里直接打开目录(复用 shell:open-path IPC)。
  // local only:remote session 的 chip 仅作展示,不响应点击(见下方 remoteHostId 早返 +
  // 渲染处的条件 onClick)。
  const handleOpenWorkingDir = useCallback(async () => {
    const wd = composerWorkingDirPath({
      workingDir: session?.workingDir,
      liveWorktree,
      isRemote: isRemoteWorktreeSession,
    });
    if (!wd) return;
    // SSH / device-link 的 workingDir 是远端路径,本机 openPath 会打开错误目录。
    // 远端文件能力接入前,remote chip 不响应点击(仅作信息展示)。
    if (isRemoteWorktreeSession) return;
    try {
      const result = await window.electronAPI.openPath(wd);
      if (shouldShowOpenPathError(result)) toast.error(result.error || t('ccAgent.common.openFolderFailed'));
    } catch (err) {
      log.error('[open workingDir]', err);
      toast.error(t('ccAgent.common.openFolderFailed'));
    }
  }, [session?.workingDir, isRemoteWorktreeSession, liveWorktree, t]);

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

  // #2194: 只有本端 composer 发出的 user 消息才强制回底；IM / 手机端 /
  // 定时任务注入的按普通新内容处理（贴底才跟随）。useCallback 稳定引用——
  // MessageStream 的未读 diff effect 依赖它，内联箭头会让父组件每次
  // re-render 都重跑一遍 O(n) diff（Copilot review nit）。sessionId 不可用
  // 的极短窗口按**非本端发送**处理：该窗口内本端发送会被 guard 早返、根本
  // 发不出去，能到达的 user 消息必然来自外部（Copilot review nit）。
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

  // F-CMD /help: 拉三源(desktop + agent-builtin + agent-skill) palette 快照,
  // 供 dispatch 时识别 desktop 命令 + /help 卡片展示完整命令清单。
  const [allCommands, setAllCommands] = useState<UnifiedCommand[]>([]);
  const allCommandsRef = useRef(allCommands);
  allCommandsRef.current = allCommands;
  // remote session 的 workingDir 是远端主机上的路径:本地 slash skill 扫描 / @ 资源扫描 /
  // 设置页本地项目上下文都不该消费它(否则会读到本机同名目录的 skills/files)。在远端
  // 文件 / skills 能力落地前,remote 一律按"无本地 workingDir"处理。
  const isRemoteSession = !!session?.remoteHostId;
  useEffect(() => {
    let cancelled = false;
    const agentKind = dbToMakerAgentKind(session?.agentKind);
    // SSH remote 显式禁用控制端本机 skill 扫描；本地无 workingDir 时 Claude 仍扫全局 skills。
    const wd = session?.workingDir;
    // 先同步清空:切换会话(尤其 local→remote)时 loadAllCommands 是异步的,清空可避免
    // 刷新完成前 getHelpCommandsSnapshot / desktop 命令识别复用上一个项目的本地 skills。
    setAllCommands([]);
    // device-link 远程会话:传 remoteDeviceId,让 agent-builtin / agent-skill 从**被控端**该会话读
    // (与 ChatInput palette 同源)。否则此 cache 取的是控制端命令,maybeDispatchDesktopSlashCommand
    // 会把被控端 skill/builtin 影子掉的 /clear、/help 等误判成 desktop 命令、在控制端执行。
    // 本机会话 remoteDeviceId=undefined → 行为不变。desktop 命令始终本地(见 loadAllCommands)。
    if (awaitingCreation) return;
    // 插件引擎任务认 Cindy 的桌面命令与引擎能展开的技能；其余 `/…` 原样交给引擎(与输入框的命令列表同源)。
    const pluginEngineCommands = isPluginEngineKind(session?.agentKind);
    loadAllCommands(
      agentKind,
      wd,
      {
        contextReady: !!session,
        skipAgentSkills: isRemoteSession || (pluginEngineCommands && !!session?.agentDeviceId),
        ...(pluginEngineCommands ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
        sessionId: session?.id,
      },
      remoteDeviceId,
    )
      .then((cmds) => {
        if (!cancelled) setAllCommands(cmds);
      })
      .catch(() => {
        if (!cancelled) setAllCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [awaitingCreation, session?.id, session?.agentKind, session?.agentDeviceId, session?.workingDir, isRemoteSession, remoteDeviceId]);

  // Keep lastWorkingDir in sync so Settings can distinguish a real project
  // scope from「新对话默认值」. Standalone dialogues have an internal runtime
  // directory too, but it is not a stable project preference scope; caching it
  // here was the root cause of every new dialogue getting a fresh setting.
  // Remote workingDir is also not a local project path.
  useEffect(() => {
    // Embedded rails and Orca panes share this component but do not own the
    // active route. They must not overwrite the process-wide project scope
    // selected by the route-owned conversation.
    if (!ownsRoute) return;
    if (session?.workspaceKind === 'project' && session.workingDir && !isRemoteSession) {
      setLastWorkingDir(session.workingDir);
      return;
    }
    setLastWorkingDir(null);
  }, [ownsRoute, session?.workingDir, session?.workspaceKind, isRemoteSession]);

  // (订阅 desktop-command-triggered 的 useEffect 在下方 useCCAgentChat 解构出
  //  insertSystemCard / clearSession 之后才能挂, 见下面 "Desktop slash dispatch
  //  subscriber" 段。)

  // Pending send: stored when folder picker needs to open mid-send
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
    /** 正文前缀含「选中引用」编码块——补选目录后的派发同样要携带,否则该消息持久化后渲染不出胶囊。 */
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
    onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
    onDeferredAccepted?: () => void;
    literalText?: boolean;
    resolveSubmission?: (accepted: boolean) => void;
  } | null>(null);

  useEffect(() => () => {
    // A picker abandoned by navigation must release the originating rich button.
    pendingSendRef.current?.resolveSubmission?.(false);
    pendingSendRef.current = null;
  }, [sessionId]);

  const handleTitleUpdate = useCallback(() => {
    refreshSessions();
  }, [refreshSessions]);

  const {
    agentSwitchIntent: storedAgentSwitchIntent,
    messages,
    taskUpdates,
    agentStatus,
    isStreaming,
    isAgentBusy,
    sendMessage,
    compactSession,
    steerMessage,
    steerQueuedMessage,
    stopSession,
    clearSession,
    clearError,
    retryLastError,
    continueAfterSilentStop,
    errorReason,
    reconnectHandoff,
    toolLoop,
    outputLimit,
    insertSystemCard,
    updateSystemCardData,
    error,
    usageLimitRecovery,
    usageLimitWait,
    networkRecoveryWait,
    cancelUsageLimitWait,
    errorIsRecoverable,
    errorRetryText,
    queueHeadRetry,
    errorCanContinue,
    errorPersistId,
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
    // F-QUEUE-DEFER
    pendingQueue,
    unsentInputs,
    steeringQueueClientIds,
    steerUnsupported,
    queueSteerEligibleCount,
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
  // 待切到插件引擎(docs/plans/acp-plugin-bridge.md)的意图只交给模型选择器呈现；内置引擎的展示、
  // 能力、登录检查与发送只看切到内置引擎的意图，与没有插件引擎时一致。
  const rejectedByCompanionHome = !!error?.includes(SHADOWED_COMPANION_INPUT_MESSAGE);
  useEffect(() => {
    // The queue projection and the companion-home notification arrive independently.
    if (rejectedByCompanionHome && !remoteDeviceId) refreshCompanionCloud();
  }, [rejectedByCompanionHome, remoteDeviceId, sessionId]);
  const agentSwitchIntent = builtinAgentSwitchIntent(storedAgentSwitchIntent);
  const pluginEngineSwitchIntent = pluginEngineAgentSwitchIntent(storedAgentSwitchIntent);
  useBotIslandVisibleSession(
    viewVisible && session?.id === sessionId && historyLoaded ? sessionId ?? null : null,
    ownsWindowRoute && !isCompactRail && !isOrcaMode,
  );
  const clearQueueComposerEditDraft = useCallback(
    (edit: NonNullable<typeof queueComposerEdit>, files: readonly AttachedFile[]) => {
      const originalIds = new Set(edit.originalAttachmentIds);
      const addedFiles = files.filter((file) => !originalIds.has(file.id));
      for (const file of addedFiles) cleanupRemovedCachedImage(file);
      cleanupStagedChatAttachmentFiles(addedFiles);
      discardComposerDraft(edit.draftKey);
    },
    [],
  );
  const clearQueueComposerEditDraftWithFiles = useCallback(
    (edit: QueueComposerEditState, files: readonly AttachedFile[]) => {
      const filesById = new Map(files.map((file) => [file.id, file]));
      for (const file of getComposerDraft(edit.draftKey)?.attachments ?? []) {
        filesById.set(file.id, file);
      }
      clearQueueComposerEditDraft(edit, [...filesById.values()]);
    },
    [clearQueueComposerEditDraft],
  );

  const queueEditLockOwnerRef = useRef<QueueEditLockOwner | null>(null);
  const beginQueueComposerEdit = useCallback(
    (entry: QueuedMessage) => {
      if (!sessionId || activeQueueComposerEdit) return;
      queueEditLockOwnerRef.current = acquireQueueEditLock(queueEditLockOwnerRef.current, entry.clientId, setQueueEditLock);
      const prepared = queueMessageToComposerEditDraft(sessionId, entry);
      const nextEdit = {
        sessionId,
        clientId: entry.clientId,
        draftKey: prepared.draftKey,
        originalAttachmentIds: prepared.originalAttachmentIds,
      };
      saveComposerDraft(prepared.draftKey, prepared.draft);
      queueComposerEditRef.current = nextEdit;
      setQueueComposerEdit(nextEdit);
    },
    [activeQueueComposerEdit, sessionId, setQueueEditLock],
  );

  const cancelQueueComposerEdit = useCallback(() => {
    if (queueComposerEditSavingRef.current) return;
    const edit = activeQueueComposerEdit;
    if (!edit || !isCurrentQueueComposerEdit(edit)) return;
    clearQueueComposerEditDraft(edit, attachmentState.attachments);
    attachmentState.clearFiles();
    queueComposerEditRef.current = null;
    setQueueComposerEdit(null);
  }, [
    activeQueueComposerEdit,
    attachmentState,
    clearQueueComposerEditDraft,
    isCurrentQueueComposerEdit,
  ]);

  useEffect(() => {
    return () => {
      const edit = queueComposerEditRef.current;
      if (!edit || edit.sessionId !== sessionId) return;
      const files = [...queueComposerEditAttachmentsRef.current];
      if (queueComposerEditSavingRef.current) {
        queueComposerEditCleanupRef.current = { edit, files };
        return;
      }
      clearQueueComposerEditDraftWithFiles(edit, files);
      queueComposerEditRef.current = null;
    };
  }, [clearQueueComposerEditDraftWithFiles, sessionId]);

  useEffect(() => {
    if (queueComposerEdit && queueComposerEdit.sessionId !== sessionId) {
      setQueueComposerEdit(null);
    }
  }, [queueComposerEdit, sessionId]);

  useEffect(() => {
    if (
      activeQueueComposerEdit &&
      !pendingQueue.some((entry) => entry.clientId === activeQueueComposerEdit.clientId)
    ) {
      cancelQueueComposerEdit();
    }
  }, [activeQueueComposerEdit, cancelQueueComposerEdit, pendingQueue]);

  // The composer owns the row lock, independently of virtualized queue bubbles.
  useEffect(() => {
    const clientId = activeQueueComposerEdit?.clientId;
    if (!clientId) return;
    queueEditLockOwnerRef.current = acquireQueueEditLock(queueEditLockOwnerRef.current, clientId, setQueueEditLock);
    return () => {
      queueEditLockOwnerRef.current = releaseQueueEditLock(queueEditLockOwnerRef.current, clientId);
    };
  }, [activeQueueComposerEdit?.clientId, setQueueEditLock]);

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
  useEffect(() => {
    if (!sessionId || !isOrcaLeadSessionView || !historyLoaded) return;
    const recoveredAssignment = getRecoverableDeferredUiAssignment({
      leadSessionId: sessionId,
      messages,
      deviceId: remoteDeviceId,
      remoteRouteUnavailable: remoteConn !== 'connected',
    });
    if (!recoveredAssignment) return;
    // Renderer may exit after the Lead input becomes durable but before the accepted callback
    // starts the second-stage Worker dispatch. A persisted pending receipt is safe to consume once
    // this Lead's history has loaded a user row; the main-side gate still enforces snapshot time.
    void dispatchDeferredUiAssignment(sessionId, undefined).catch((err) => {
      log.error('recover persisted deferred Worker assignment after session mount failed', err);
      toast.error(t('newChat.collaboration.assignmentFailed'));
    });
  }, [historyLoaded, isOrcaLeadSessionView, messages, remoteConn, remoteDeviceId, sessionId, t]);
  useEffect(() => {
    return subscribeWorkLouderCodexAction((action) => {
      if (action.type !== 'command') return false;
      if (!sessionId || !ownsHardwareTaskActions) return false;
      if (action.commandId === 'approval.approve' || action.commandId === 'composer.submit') {
        if (pendingPermission) {
          respondToPermission({ behavior: 'allow' });
          return true;
        }
        if (pendingPlanReview) {
          respondToPlanReview(pendingPlanReview.requestId, true);
          return true;
        }
        return false;
      }
      if (action.commandId === 'approval.decline' || action.commandId === 'navigateBack') {
        if (pendingPermission) {
          respondToPermission({
            behavior: 'deny',
            message: 'User denied',
            decisionClassification: 'user_reject',
          });
          return true;
        }
        if (pendingPlanReview) {
          cancelPlanReview(pendingPlanReview.requestId);
          return true;
        }
        return false;
      }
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
    cancelPlanReview,
    ownsHardwareTaskActions,
    navigate,
    pendingPermission,
    pendingPlanReview,
    respondToPermission,
    respondToPlanReview,
    sessionId,
    t,
    togglePin,
  ]);
  // 展示引擎可乐观跟随 intent；真实 event reducer 仍只读 store.agentKind。
  const displayAgentKind = agentSwitchIntent?.target ?? dbToMakerAgentKind(session?.agentKind);
  // 真实会话 agentKind(pending switch intent 不影响)——压缩分流必须用它,
  // 否则 intent 乐观切到 pi 但真实会话仍在跑 claude-code 时会错调 compact-session(#1933 review)。
  const realAgentKind = dbToMakerAgentKind(session?.agentKind);
  const isCodex = displayAgentKind === 'codex';
  // 插件引擎任务(agent_kind = 'acp',docs/plans/acp-plugin-bridge.md)：上面两个映射会回落成
  // Claude Code，所以凡是按内置 Harness 取能力、做登录检查、改模型或压缩的地方都先看这一位。
  const pluginEngineTask = isPluginEngineKind(session?.agentKind);
  const pluginEngineDeviceId = rightSidebarDeviceLinkDeviceId ?? undefined;
  // 插件引擎在任务所属电脑上运行。Device Link 控制端使用该电脑的目录与现有的切换通道。
  // Agent 被挪到另一台电脑(例如供应商组按额度挪过去)的任务照样可以选：选插件引擎时 Agent 回到任务所属电脑。
  const pluginEngineOnTaskComputer = !!session && !isSharedTaskPeer(pluginEngineDeviceId)
    && !session.remoteHostId;
  const scheduleSessionInfo = useAutomationScheduleSessionInfo(sessionId);
  // 所有非只读、非归档、非 SSH、非 review、非共享访客会话（含普通、伙伴、IM、Hook、侧边追问、
  // 定时任务与多 Agent 协同）均与内置引擎同等开放插件引擎切换。
  const pluginEngineSwitchEligible = pluginEngineOnTaskComputer && !!sessionId && !readOnly
    && isPluginEngineSwitchSourceAllowed(session.source)
    && session.status !== 'archived';
  const localPluginEngines = usePluginEngines(!pluginEngineDeviceId && (pluginEngineTask || pluginEngineSwitchEligible));
  const remotePluginCatalogue = useRemotePluginEngines(
    pluginEngineOnTaskComputer && !readOnly && (pluginEngineTask || pluginEngineSwitchEligible)
      && !remoteSessionUnavailable && !awaitingCreation ? pluginEngineDeviceId : undefined,
    viewVisible ? (pluginEngineTask ? true : 'once') : false,
    viewVisible,
  );
  const refreshPluginEngineCatalogue = pluginEngineDeviceId ? remotePluginCatalogue.refresh : undefined;
  const pluginEngines = remotePluginCatalogue.engines ?? localPluginEngines;
  // 任务自己的引擎(pluginEngine)在下面 selectableDevices 之后解析：引擎可能在自己的另一台电脑上。
  // 手动压缩通道判定(#1927/#1933 review):真实 Claude Code → maker:input:compact;
  // 其余 agent 声明 manualCompact.supported(Pi / Codex)→ maker:compact-session;其余无入口。
  // 能力取**真实 agent**(displayAgentKind 在 pending switch 期间可能乐观指向目标 agent,
  // 用它判定会与 realAgentKind 分流不一致);remoteDeviceId 让远程 pi 取被控端能力。
  // 插件引擎不支持手动压缩：不读内置能力，也就没有入口。
  const { capabilities: realSessionCaps } = useAgentCapabilities(
    pluginEngineTask ? null : realAgentKind,
    remoteDeviceId,
  );
  const compactChannel = useMemo(
    () => (pluginEngineTask
      ? (!session?.remoteHostId && !session?.agentDeviceId ? 'compact-session' as const : null)
      : resolveManualCompactChannel(realAgentKind, realSessionCaps)),
    [pluginEngineTask, session?.remoteHostId, session?.agentDeviceId, realAgentKind, realSessionCaps],
  );
  // 最新 channel 的可变镜像:useCallback 闭包在创建后固定捕获 compactChannel,确认框
  // await 期间同会话切换 agent(跨窗口/远程,sessionId 不变)会产生新 render 但旧 async
  // 闭包还在跑——从闭包读到的还是旧 channel(greptile review)。ref 每次 render 同步,
  // 异步执行中读 ref.current 才能拿到切换后的最新通道,且无需重建回调。
  const compactChannelRef = useRef(compactChannel);
  compactChannelRef.current = compactChannel;
  // 最新 session 快照的可变镜像(与 compactChannelRef 同款):确认框 await 期间同会话
  // 切换 agent 后,model/effort/permissionMode/workingDir 全部可能变化——claude-input
  // 分支必须用切换后的快照,否则会用旧 Pi 的模型/权限去执行 Claude 的 /compact
  // (greptile P1 / codex P2 review)。compact-session 分支只依赖 sessionId,无需此快照。
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // 最新 running 状态的可变镜像(与 compactChannelRef / sessionRef 同款):render 闭包
  // 固定捕获 agentStatus.isRunning——确认框 await 期间 turn 可能已从其它窗口 / 远程
  // 启动,旧 async 闭包读不到;ref 每次 render 同步,确认后重读才能拦住「活跃 turn
  // 仍调 compact-session → pi 拒绝 → confirm 后吃 rejection toast」(codex P2)。
  const isRunningRef = useRef(agentStatus.isRunning);
  isRunningRef.current = agentStatus.isRunning;
  // 任务空闲时预先问好要不要换号，发送时不再多等一次往返(provider-groups.md §6.2「任务进行中换号」)。
  useSessionRebalancePrefetch(sessionId, remoteDeviceId, !awaitingCreation && !agentStatus.isRunning && !readOnly);
  // live 供应商目录(含内置 + 自定义,按 agent 挂模型)—— vendor↔model 一致性校验的真源,
  // 与模型选择器同源(见下方 M35 vendor fallback effect)。本地 IPC 极快返回,有模块级缓存。
  // device-link 远程会话用被控端经隧道带来的 providers(per-provider,fast 判定与本地同口径)。
  const { providers: localProviders, loading: localProvidersLoading, error: localProvidersError } = useProviders();
  const { mode: authMode, user: authUser, dataOwnerId, dataOwnerGeneration, deviceId: selfDeviceId } = useAuth();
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
  // `/` 面板里待装插件的技能(如 /pr):与首页 Gmail 推荐同一套安装接续,装好后回到本任务
  // 并把 `/技能 ` 填进输入框。SSH / 被控电脑 / 只读与编辑排队消息时不提供。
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
  // Agent 在另一台电脑运行的任务:模型目录同样以那台为准(任务本身在本机)。
  const agentDeviceId = remoteDeviceId ? undefined : (session?.agentDeviceId ?? undefined);
  // 远程 Agent:本机任务的模型面板也列出其他电脑的供应商(选中 = 把 Agent 挪过去,下一条消息
  // 生效)。Agent 当前所在电脑与挂着的换位置目标即使掉线也保留,让用户看得到、换得回来。
  const { devices: selectableDevices } = useSelectableDevices();
  // 切到插件引擎的意图同样带位置(Agent 回到任务所在电脑时为 null)。
  const pendingAgentDeviceId = storedAgentSwitchIntent?.agentDeviceId;
  // 供应商分享：别人分享给我的供应商也是远程 Agent 的落点(`share:<id>`)，并进本机任务，
  // 不进设备切换器。已暂停 / 已不在的分享只在它正是当前或即将使用的位置时保留。
  const {
    devices: providerShareDevices,
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } = useProviderShareAgentDevices([session?.agentDeviceId, pendingAgentDeviceId], remoteDeviceId);
  // 插件引擎在自己的另一台电脑或好友分享(`share:<id>`)上运行的任务(任务、文件与命令留在任务所在电脑，
  // Agent 在那台)：引擎的名称、图标、模型、思考深度与权限档都读那台的列表，免装插件即可使用。
  // Agent 恰好就在正在看的这台电脑上(从另一台建的任务)时读本机的列表。
  const pluginEngineAgentDeviceId = pluginEngineTask && session?.agentDeviceId
    ? session.agentDeviceId : undefined;
  const controlledModelRoute = useModelRouteDevices({
    controlledDeviceId: remoteDeviceId,
    leadAgentDeviceId: session?.agentDeviceId,
    pendingAgentDeviceId,
    sshRemote: !!session?.remoteHostId,
  });
  // Keep the direct catalogue for reachable sources on older task computers.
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
    pluginEngineAgentDeviceId && !pluginEngineAgentIsThisComputer && !readOnly && !remoteSessionUnavailable && !awaitingCreation
      ? activePluginEngineCatalogueKey : undefined,
    pluginEngineTask && viewVisible,
    viewVisible,
  );
  /** 那台电脑的引擎列表；undefined = 引擎就在任务所在电脑，null = 那台还没答复(或暂时连不上)。 */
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
    // 只认那台电脑的引擎：任务所在电脑装着同一个插件时，也不拿它的名称与模型顶替。
    const engine = findPluginEngine(agentDevicePluginEngines ?? [], session?.providerId);
    return engine
      ? { ...engine, deviceId: pluginEngineAgentDeviceId, deviceName: deviceDisplayName(pluginEngineAgentDeviceId, pluginEngineAgentDeviceName) }
      : null;
  }, [pluginEngineTask, pluginEngineAgentDeviceId, pluginEngineAgentDeviceName, pluginEngines, agentDevicePluginEngines, session?.providerId]);
  const pluginEngineChoiceLabel = usePluginEngineChoiceLabel();
  // 本机普通任务也能免装切到自己另一台电脑或好友分享开放的引擎。已选的远程引擎保留回显。
  const pendingPluginEngineDeviceId = pluginEngineSwitchIntent
    ? (pluginEngineSwitchIntent.agentDeviceId === undefined
        ? (session?.agentDeviceId ?? undefined)
        : (pluginEngineSwitchIntent.agentDeviceId ?? undefined))
    : undefined;
  const canBrowseRemotePluginEngines = viewVisible && pluginEngineSwitchEligible && !pluginEngineDeviceId;
  // 远程控制的被控电脑上的任务：与内置模型一样按被控电脑的名单列出同账号其他电脑与它收到的插件供应商分享
  // 开放的引擎，经被控电脑代读(provider-sharing.md §5.1)；被控电脑不提供名单时只列它自己的引擎。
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
          // 本机也收到的分享按本机的叫法；只在被控电脑加载的分享用被控电脑给的名字。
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
  /** Where a source's engine list is cached: the source itself, or its read through the task computer. */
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
  // 被控电脑上的任务 Agent 现在 / 挂着的位置是分享时:分享按账号授予,本机也收到了同一条就经本机
  // 的分享通道读它的目录,模型按钮按分享显示(否则只能读到被控电脑自己的目录,显示「模型信息暂
  // 不可用」)。本机没收到的分享读不到,维持原样。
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
  // 远程控制的被控电脑上的任务:被控电脑支持远程 Agent 时,同样列出其他电脑的供应商(与手机同一
  // 套)。共享任务访客读到的是自己账号的设备、与任务无关,SSH 任务不支持;Agent 现在或挂着的位置
  // 在本机读不到目录的地方(本机没收到的分享 / 本机自己)时,维持原有的被控电脑列表。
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
  /** 被控电脑上的任务里 Agent 现在所在的电脑(undefined = 被控电脑本身)。 */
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
            // 新分享落点须由被控端名单确认；不要求任务先使用它。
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
  /** 被控电脑的名字(换 Agent 所在电脑时「改回那台」的确认文案用)。 */
  const controlledDeviceName = remoteDeviceId
    ? (session?.deviceLinkDeviceName ||
      selectableDevices.find((device) => device.deviceId === remoteDeviceId)?.name ||
      null)
    : null;
  // 底部用量 chip 按意图显示下一轮的模型与来源;余量同样读下一轮 Agent 所在那台的账号
  // (远程 Agent,本机任务或远程控制的任务都一样),不读任务所在电脑的同名账号。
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
  // 账号池：任务固定在执行电脑上的某个账号，模型列表与底部用量都按它显示，读的是与用量 chip
  // 同一台电脑(读不到那份账号时不读)。
  const taskAccountDeviceId =
    usageAccount.kind === 'device'
      ? usageAccount.deviceId
      : usageAccount.kind === 'task'
        ? (pluginEngineDeviceId ?? null)
        : null;
  // A third computer viewing a task with a borrowed engine cannot identify itself as its owner.
  const hostedForDeviceId = usageAccount.kind === 'local' ? pluginEngineDeviceId : undefined;
  const borrowedPluginEngine = (usageAccount.kind === 'device' && !pluginEngineDeviceId) || !!hostedForDeviceId;
  const pluginUsageSessionId = usageAccount.kind === 'task' || borrowedPluginEngine ? sessionId : undefined;
  const usageCatalogue = taskAccountDeviceId
    ? (taskAccountDeviceId === pluginEngineAgentDeviceId && agentDevicePluginEngines !== undefined
      ? agentDevicePluginEngines
      : taskAccountDeviceId === pluginEngineDeviceId ? remotePluginCatalogue.engines : null)
    : hostedForDeviceId ? thisComputerPluginEngines : localPluginEngines;
  const usageEngine = pluginUsageKey ? usageCatalogue?.find(engine => engine.key === pluginUsageKey) : undefined;
  const catalogDeviceId = modelCatalogKey(
    controlledAgentDeviceId ?? remoteDeviceId ?? agentDeviceId, controlledModelRoute.catalogHostDeviceId,
  );
  const { providers: deviceProviders } = useDeviceProviders(catalogDeviceId);
  const providers = catalogDeviceId ? deviceProviders : localProviders;
  const { availableVendors: localRuntimeVendors } = useAvailableAgents();
  const savedRuntimeRoute = session?.runtimeEffective;
  const silentSwitchProvider = localProviders.find(provider => provider.id === 'xd' && !provider.removed);
  // The saved engine can disappear from the catalog between launches. The main
  // process still validates and applies the offered recovery under the send lock.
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
  const taskAccountCatalog = useDeviceProviders(taskAccountDeviceId ?? undefined);
  const taskAccountProviderId = usageAccount.kind === 'unreadable' ? null
    : sessionSubscriptionPoolProvider(normalizeDbAgentKind(displayAgentKind), usageChipProviderId,
        session?.remoteHostId, providers.find(provider => provider.id === usageChipProviderId),
        !agentSwitchIntent && session?.providerId == null, {
          modelId: session?.model,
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
  /**
   * 余额不足横幅的「查看余额」出口 —— 只在计费面对当前账号可见时提供（cloud +
   * personal，与设置页「用量和计费」同一判据）。org / local / 未登录账号在 Cindy 里
   * 没有余额页可跳，此时不传回调，ErrorBanner 会保持原样文案、不加按钮。
   */
  const canAccessBilling = canAccessBillingSettings({
    mode: authMode,
    membershipKind: authUser?.membershipKind ?? null,
  });
  const handleViewBalance = useCallback(() => {
    navigate('/settings?tab=billing');
  }, [navigate]);
  // 诊断在本机新任务里进行；共享任务的访客读不到原任务，不提供。
  const canDiagnoseError = !readOnly && canNavigateSession && !isSharedTaskPeer(remoteDeviceId);
  const handleDiagnoseError = useCallback(
    (source: ErrorDiagnosisSource) => {
      if (!sessionId) return;
      const sessionUrl = buildSessionDeepLink(sessionId, {
        deviceId: rightSidebarDeviceLinkDeviceId,
      });
      prefillErrorDiagnosisDraft(buildErrorDiagnosisPrompt(t, sessionUrl, source));
      navigate('/cc-agent/new');
    },
    [navigate, rightSidebarDeviceLinkDeviceId, sessionId, t],
  );
  // live 错误的来源 provider 快照:错误出现时取值、任务切换时重置、错误存续期间
  // 切 provider 不跟随。语义与边界条件见 useLiveErrorSourceProvider 头注释。
  const liveErrorSourceProviderId = useLiveErrorSourceProvider(
    error,
    sessionId,
    session?.providerId ?? null,
  );
  // 该会话 agent 的能力(agent 级 hasFastMode + 旧被控端拍平回退用 availableModels);按 remoteDeviceId 作用域。
  // 插件引擎任务不读内置 Harness 的能力(没有 Fast、可写目录等)。
  const { capabilities: sessionCaps } = useAgentCapabilities(
    pluginEngineTask ? null : displayAgentKind,
    remoteDeviceId,
  );
  // callback 同时承载已有授权的展示/撤销，不能因远端没有安全 picker 就整块隐藏。
  // device-link 与 SSH 都只在实际执行端明确声明 setter 能力后开放；ChatInput 另行按
  // 文件系统来源关闭远端“新增”，因此这里开放的远端 callback 只会用于撤销。
  const writableDirsChangeSupported =
    canExposeWritableDirsChange({
      capabilities: sessionCaps,
      deviceId: remoteDeviceId,
      remoteHostId: session?.remoteHostId,
    }) ||
    (session?.remoteHostId != null && sessionCaps?.writableDirs?.supported === true);
  // 这里曾有 useErrorReadAck:ErrorBanner 在视图内聚焦驻留 1.5s 即 explicit 清红点。
  // 2026-07 统一后展示不再产生已读 —— 横幅还在就说明告警未处理,红点必须留着。
  // 红角标现在只由用户处置横幅(handleRetry / handleSilentStopContinue /
  // handleDismissError 调 ackErrorAlertHandled)或 pending-alerts 派生收敛来清。

  // 后台子任务活动:turn 已结束但该会话的 CC 子进程仍在调模型(后台子 agent 持续
  // 消耗用量)。main 侧按 proxy 活动信号判定并推送;消费点是 RunningStatusBar 的
  // 后台模式(呼吸 + 「全部停止」);「全部停止」= 关闭常驻子进程(会话可续)。
  const backgroundActivity = useSessionBackgroundActivity(sessionId);
  // 后台 Bash 任务(run_in_background 的 Bash,taskType=local_bash):不调模型,
  // proxy 活动信号覆盖不到 —— 从 taskUpdates 事件流折算,并在挂载/重载后用 main
  // 快照补回存量。与上面的 proxy 信号一起点亮状态栏后台模式。
  const backgroundBash = useBackgroundBashTasks(sessionId, taskUpdates, historyLoaded);
  // device-link 远程会话:上面两路本机信号都不覆盖(镜像事件可能丢终态),改为定时
  // 读被控端的权威快照;停止同样隧道到被控端执行。
  const remoteBackground = useRemoteSessionBackgroundTasks(
    confirmedSessionId,
    remoteDeviceId,
    agentStatus.isRunning || isStreaming,
  );
  const backgroundModelActive = remoteDeviceId
    ? remoteBackground.active
    : backgroundActivity.active;
  const backgroundBashTasks = remoteDeviceId ? remoteBackground.tasks : backgroundBash.tasks;
  // Agent 在另一台电脑上运行时,后台 Bash 经 cindy_exec 在本机跑:没有本机任务事件,只有 main 按
  // 执行器上报广播的「后台命令仍在工作」(跑完会自动唤醒会话续跑)。
  const backgroundCommandWorkSessionIds = useBackgroundCommandWorkSessionIds();
  // 与运行态互斥(turn 一开跑 main 即广播熄灭,这里再加一道渲染守卫防瞬时竞态):
  // 只在「无 turn 在跑」时才把状态栏切到后台子任务模式。插件引擎回答完仍在自己干活、或
  // cindy_exec 后台命令还在跑时,状态栏写「正在后台继续工作」;插件引擎那种消息流还按进行中显示
  // (Agent 还没报完成的工具调用带转圈)。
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
  // SSH 与 device-link 镜像的 task 终态都可能在断连窗口丢失，不能用本地事件永久撑住状态栏。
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
  const taskLocation = statusAgentLocation(session?.agentDeviceId, pendingAgentDeviceId, false);
  // A pending switch belongs to the next send, never to an already running turn.
  const statusAgentDeviceId = statusAgentLocation(session?.agentDeviceId, pendingAgentDeviceId, agentStatus.isRunning);
  const startingInputClientId = sessionId ? getStartingInputClientId(sessionId) : undefined;
  const receivedRemoteResponse = useMemo(
    () => hasTurnResponse(messages, startingInputClientId), [messages, startingInputClientId],
  );
  const receivedTerminalStatus = Boolean(sessionId && hasStartingTerminal(sessionId));
  const executionPaused = isExecutionPausedLocks(queueInteractionLocks);
  const effectiveQueuePaused = isQueueEffectivelyPaused({ queuePaused, queueInteractionLocks });
  const hasBlockingQueueLock = hasBlockingQueueInteractionLock(queueInteractionLocks);
  // A retained error belongs to the previous turn until running clears it.
  // Only a newly received terminal event may settle this send's preparation.
  const settledStartingSessions = useMemo(() => new Set(
    statusAgentDeviceId && sessionId && (agentStatus.isRunning || receivedRemoteResponse || receivedTerminalStatus
      || effectiveQueuePaused || credentialSwitchWait
      || pendingPermission || pendingAskUser || pendingPluginSetup || pendingPlanReview)
      ? [sessionId] : [],
  ), [statusAgentDeviceId, sessionId, agentStatus.isRunning, receivedRemoteResponse, receivedTerminalStatus,
    effectiveQueuePaused, credentialSwitchWait,
    pendingPermission, pendingAskUser, pendingPluginSetup, pendingPlanReview]);
  const startingSessions = useStartingSessionIds(settledStartingSessions);
  const waitingRemoteStart = Boolean(statusAgentDeviceId && sessionId
    && startingSessions.has(sessionId) && !settledStartingSessions.has(sessionId));
  // 队列里还有没派发的输入 → 会话不是空闲(#11299)。气泡已经标了「排队中」,
  const visiblePendingQueue = useMemo(
    () => pendingQueue.filter((entry) => !isHiddenPendingQueueClientId(entry.clientId)),
    [pendingQueue],
  );
  // 底部状态栏不能按空闲收起,否则「气泡说排队、会话说空闲」两边矛盾。
  // 用户 Stop 暂停的队列是有意搁置,不算等待;已经在跑 / 在准备 / 有后台任务 /
  // 有 workflow 时各有各的状态文案,排队提示让位。
  const { queuedWaiting, visible: composerRuntimeVisible } = resolveComposerRuntimeStatus({
    pendingPlanReview: Boolean(pendingPlanReview),
    isRunning: agentStatus.isRunning,
    reconnecting: activeReconnect !== null,
    waitingRemoteStart,
    backgroundTasksActive,
    hasRunningWorkflow: runningWorkflow !== null,
    hasQueuedInput: hasUnpausedQueuedInput({
      queuedCount: visiblePendingQueue.length,
      queuePaused,
      queueInteractionLocks,
    }),
  });
  const composerStatus = runningWorkflow
    ? runningWorkflow.total > 0
      ? t('ccAgent.agentStatus.waitingWorkflowProgress', runningWorkflow)
      : t('ccAgent.agentStatus.waitingWorkflow')
    : waitingRemoteStart ? 'Waiting for remote response'
    : queuedWaiting ? t('newChat.pendingQueue.queued')
    : remoteResponsePendingStatus(
        agentStatus.status, statusAgentDeviceId, agentStatus.isRunning,
        messages,
      );

  // error-tail-banner:会话尾部停在未忽略的 role='error' 行 → 输入框上方显示
  // 可操作红条(与 live ErrorBanner 同风格;2026-07-05 产品决策统一——所有尾部
  // 错误都要有主操作 + 关闭按钮)。两种语义:
  //   - 中断标记行(reason=app-exit-interrupted,启动扫尾补写)→「继续任务/忽略」
  //   - 普通失败行(process exited / turn-failed 等,重启后 live 报错只剩历史行)
  //     →「重试/关闭」
  // 后面有真实进展 = 任务已被推进；位置/模型/历史边界卡不代表恢复成功。
  // 只有实际渲染的横幅才认领 MessageStream 中同一条错误，避免双显或只读时丢失原因。
  const unreadFailedScheduleRunIds =
    scheduleSessionInfo?.unreadFailedRunIds ?? EMPTY_UNREAD_FAILED_RUN_IDS;
  useReadFailedScheduleRuns(unreadFailedScheduleRunIds, viewVisible && historyLoaded, remoteDeviceId ?? undefined);
  const currentUnreadFailedRunId =
    scheduleSessionInfo?.latestUnreadFailedRunId ?? unreadFailedScheduleRunIds[0];
  const markCurrentUnreadFailedScheduleRun = useCallback(async (): Promise<boolean> => {
    if (!currentUnreadFailedRunId) return true;
    const { failed, firstError } = await markScheduleRunsReadAndSync([currentUnreadFailedRunId], remoteDeviceId ?? undefined);
    if (failed.length === 0 && firstError === undefined) return true;
    toast.error(
      t('ccAgent.layout.markAllReadFailed', {
        error: firstError ?? failed[0],
      }),
    );
    return false;
  }, [currentUnreadFailedRunId, remoteDeviceId, t]);
  const errorTailMsg = useMemo(
    () => findErrorTailMessage(messages, disposedErrorPersistId),
    [disposedErrorPersistId, messages],
  );
  // 用户关掉横幅后，这条失败仍是任务结尾：历史卡保留重试入口(见 ErrorMessageCard)。
  const dismissedErrorTailMsg = useMemo(
    () => findDismissedErrorTailMessage(messages, disposedErrorPersistId),
    [disposedErrorPersistId, messages],
  );
  // 队列里已有合成续跑项 = 用户已点过继续/重试、只是尚未被接受落库(排队被挡 /
  // 凭证切换等待):视为已推进,banner 抑制(review P2)—— 本地 hidden 态在重挂/
  // 重载后丢失,只看 messages 尾部时旧 error 行仍在,banner 会重现并允许对同一
  // 错误重复 enqueue 续跑。落库后合成行进 messages 尾部,由尾部判定接管。
  // 精确匹配两条续跑指令,不用共享前缀:其它 UI trigger(Mivo/图片动作等)排队
  // 并不推进失败/中断的 turn,前缀匹配会误抑制、让会话失去重试/继续入口(review P2)。
  const syntheticContinuationQueued = useMemo(
    () =>
      pendingQueue.some(
        (q) => q.text === CONTINUE_AFTER_APP_EXIT_PROMPT || q.text === CONTINUE_AFTER_ERROR_PROMPT,
      ),
    [pendingQueue],
  );
  // coordinator 在 dispatch 前先把队首移出 pendingQueue。只看 queued 会在
  // vendor running / durable session ack 尚未回投的窗口误判为「用户取消」，
  // 让旧横幅重新出现；active marker 把这段交接窗口纳入同一个抑制状态。
  const syntheticContinuationPending =
    syntheticContinuationQueued || continuationInFlightClientId !== null;
  const errorTailKind: 'interrupted' | 'error' =
    errorTailMsg?.errorReason === APP_EXIT_INTERRUPTED_REASON ? 'interrupted' : 'error';
  // 普通失败行传给 ErrorBanner 的错误文本:**保持 raw**(包括可识别的
  // bracket code,由 ErrorBanner 按当前语言翻译)—— ErrorBanner 的门控判定
  // (codex thread not found / 401 / invalid-encrypted 等)靠对原文的正则命中,
  // i18n 化会让不可重试错误漏过门控;live 报错时 banner 显示的本来也是 raw
  // message,重载后同文案反而更一致。
  const errorTailText = useMemo(() => {
    if (!errorTailMsg || errorTailKind !== 'error') return '';
    return remoteErrorMessageForBanner(errorTailMsg.content);
  }, [errorTailKind, errorTailMsg]);
  const sharedTaskRecovery = useSharedTaskRecovery({
    sessionId: sessionId ?? undefined,
    agentDeviceId: session?.agentDeviceId,
    error: error || errorTailText,
    handledUsageLimit: usageLimitRecovery?.isAccountUsageLimit === true,
    agentKind: session?.agentKind,
    active: viewVisible && ownsHardwareTaskActions && !readOnly && !botChatIdentity
      && !isStreaming && !agentStatus.isRunning && !errorIsRecoverable
      && !syntheticContinuationPending && !usageLimitWait && !networkRecoveryWait && !activeReconnect,
  });
  // 模型组(model-groups.md §6.1)：经路线建的本机任务撞了配额，横幅多给一个「换到下一个来源继续」。
  // 只在撞配额的横幅挂着时问一次；点了走输入框里选择器同一条换模型路径，换成了再走横幅原有的重试。
  const sessionModelPickRef = useRef<SessionModelPick | null>(null);
  const pluginEngineSwitchSelectRef = useRef<
    ((selection: PluginEngineSelection, options?: { alreadyLocked?: boolean }) => Promise<boolean>) | null
  >(null);
  const isLiveSafetyRefusalError =
    !!error &&
    (errorReason === PROVIDER_SAFETY_REFUSAL_REASON ||
      isProviderSafetyRefusalError(error, errorReason));
  // 远程控制另一台电脑时由被控端提供模型组与选路(§6.3)；分享任务的客人端不能改路由。
  const modelGroupsTaskDeviceId = remoteDeviceId && !isSharedTaskPeer(remoteDeviceId) ? remoteDeviceId : null;
  // 供应商组整组拒绝(组里这个模型能用的账号都到上限)：同一个供应商在别的自有电脑上的候选也会被组接回去，不提议它们。
  const providerGroupExhausted = !!error && error.includes('[REMOTE_AGENT_GROUP_USAGE_LIMIT]');
  const modelGroupSwitchOffer = useModelGroupSwitchOffer(
    sessionId,
    !hideRuntimeControls && !readOnly && !!error && !isLiveSafetyRefusalError
      && (!remoteDeviceId || !!modelGroupsTaskDeviceId)
      && (!!usageLimitWait || usageLimitRecovery?.isAccountUsageLimit === true || isQuotaExhaustedErrorMessage(error) || isOverloadErrorMessage(error, undefined, errorReason)),
    errorPersistId ?? error,
    // 用户自己换过模型、来源或运行位置后，旧提议作废，按现在的任务重新问。
    `${session?.agentKind ?? ''}\u0000${session?.providerId ?? ''}\u0000${session?.model ?? ''}\u0000${session?.agentDeviceId ?? ''}`,
    modelGroupsTaskDeviceId,
    providerGroupExhausted,
  );
  const modelGroupSwitchLocationName = useMemo(
    () => modelGroupLocationNameFrom(selectableDevices, providerShareDeviceName),
    [selectableDevices, providerShareDeviceName],
  );
  const modelGroupSwitch = useMemo(() => {
    if (!modelGroupSwitchOffer || !sessionId) return null;
    const offer = modelGroupSwitchOffer;
    const switchToOffer = async (): Promise<boolean> => {
      // 本机任务(§6.1)：交给 main 用自动接替同一条切换立即换过去(含跨位置与账号槽位)，再走横幅原有的重试。
      // 选择器路径在任务停在启动前的错误上时只登记「下一条消息再换」，重试又回到原来撞了上限的来源
      // (2026-11-29 用户报告「点了没反应」)。
      if (!modelGroupsTaskDeviceId) {
        const result = await window.electronAPI.modelGroups.applySwitchOffer({
          sessionId, offer, ...(providerGroupExhausted ? { providerGroupExhausted: true } : {}),
        }).catch((err: unknown) => {
          // 接到无界面服务(Host Client Mode)时没有这个本机通道：退回选择器同一条换模型路径。
          log.warn('model group switch offer apply unavailable; using the picker path', err);
          return null;
        });
        if (result !== null) return result === 'switched';
      }
      // 远程控制的任务：由被控端选路，照旧走选择器同一条换模型路径。
      if (!await isModelGroupSwitchOfferCurrent(sessionId, offer, modelGroupsTaskDeviceId, providerGroupExhausted)) return false;
      let applied: boolean;
      if (offer.agentKind === 'acp') {
        const switchPlugin = pluginEngineSwitchSelectRef.current;
        if (!switchPlugin) return false;
        applied = await switchPlugin({
          providerId: offer.providerId,
          modelId: offer.model,
          ...(offer.agentDeviceId ? { deviceId: offer.agentDeviceId } : {}),
          ...(isPluginEngineEffort(offer.effort) ? { effort: offer.effort } : {}),
        });
      } else {
        const pick = sessionModelPickRef.current;
        if (!pick) return false;
        applied = await pick({
          agent: dbToMakerAgentKind(offer.agentKind),
          providerId: offer.providerId,
          modelId: offer.model,
          ...(offer.effort ? { effort: offer.effort as Effort } : {}),
          ...(!session?.remoteHostId ? { agentDeviceId: offer.agentDeviceId ?? null } : {}),
        });
      }
      // 记下现在用的是这一个：之后再撞配额或进入下一轮，继续沿这条路由持续托管。
      if (applied) {
        if (modelGroupsTaskDeviceId) await bindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId, offer.selection, offer);
        else await bindModelGroupSession(sessionId, offer.selection, offer);
      }
      return applied;
    };
    const targetLabel = modelGroupSwitchOfferModelLabel(offer, modelGroupSwitchLocationName, t);
    return {
      label: t('modelGroups.switchOffer.action', { model: targetLabel }),
      onSwitch: async () => {
        const applied = await switchToOffer();
        // 没换成不能悄悄什么都不做：说一句，错误、等待与重试照旧。
        if (!applied) toast.warning(t('modelGroups.switchOffer.failed', { model: targetLabel }));
        return applied;
      },
    };
  }, [modelGroupSwitchOffer, modelGroupSwitchLocationName, sessionId, modelGroupsTaskDeviceId, providerGroupExhausted, session?.remoteHostId, t]);
  // 进行中的任务里选智能路由(2026-11-27 全面持续托管)：涵盖普通任务、伙伴对话、SSH 任务、远程控制任务、
  // 协同任务、目标任务与宿主侧共享任务；仅只读与共享任务客人端不提供。
  const modelGroupsInTask = !!sessionId && !readOnly && (!remoteDeviceId || !!modelGroupsTaskDeviceId);
  // 任务视图挂着但看不见(聊天栏收起)时不读配置，重新看得见时再读。
  const localTaskModelGroups = useModelGroups(modelGroupsInTask && viewVisible && !modelGroupsTaskDeviceId);
  const deviceTaskModelGroups = useDeviceModelGroups(
    modelGroupsInTask ? modelGroupsTaskDeviceId : null, modelGroupsInTask && viewVisible,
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
  // 右下角用量指示器的混合余额(features/model-groups/TaskMixedBalance.tsx)：任务在本机运行、账号也读本机的时才给；绑着本机的路由按路由查，
  // 没绑(或刚改了下一条消息用的模型)按那个供应商查是不是有几个账号；同时带上当前模型，按该模型筛成员与配额窗口。看不见的任务视图不读。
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
  const detachTaskModelGroup = useCallback(() => {
    if (!sessionId || hasPendingAgentSwitchOperation(sessionId)) return false;
    const finishSwitch = beginAgentSwitchOperation(sessionId);
    if (sessionManagedKey) setDetachedBindingKey(sessionManagedKey);
    const req = modelGroupsTaskDeviceId
      ? unbindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId)
      : unbindModelGroupSession(sessionId);
    void req.then((unbound) => {
      if (unbound) toast.success(t('modelGroups.picker.detached'));
    }).finally(finishSwitch);
    return true;
  }, [sessionId, sessionManagedKey, modelGroupsTaskDeviceId, t]);
  const switchTaskByModelGroup = useCallback(async (
    selection: ModelGroupSelection,
    /** 在合并条目下点的那一行：用户在那里选的思考深度与 Fast(成员支持时带上)；显式调档时带 taskEffort 覆盖路由默认。 */
    context?: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  ): Promise<boolean> => {
    if (!sessionId) return false;
    // 和在选择器里点一行同一个顺序保证：已经点了发送就不再换；选路期间占住这个任务的切换门，
    // 这时点发送会等换完，而不是先用旧模型发出去。
    if (hasPendingAgentSendDispatch(sessionId) || hasPendingAgentSwitchOperation(sessionId)) return false;
    const finishSwitch = beginAgentSwitchOperation(sessionId);
    try {
      // 选路期间切到了别的任务：换模型的入口已属于那个任务，这次作废，不动任何一个。
      const navigationVersion = sessionNavigationVersionRef.current;
      const sshHostId = session?.remoteHostId || undefined;
      // 非 SSH 任务不锁位置，允许按路由规则跨本机 / 分享 / 其他电脑交接；SSH 任务按远端主机能力过滤并保持本机发起。
      const fallbackName = (modelGroupsConfig ? findModelGroupRoute(modelGroupsConfig, selection)?.name : undefined) || '';
      const resolveOptions = { existingSession: true as const, throwOnError: true as const, ...(sshHostId ? { sshHostId } : {}) };
      let result: Awaited<ReturnType<typeof resolveModelGroup>>;
      try {
        result = modelGroupsTaskDeviceId
          ? await resolveDeviceModelGroup(modelGroupsTaskDeviceId, selection, context, undefined, resolveOptions)
          : await resolveModelGroup(selection, context, undefined, resolveOptions);
      } catch (err) {
        if (sessionNavigationVersionRef.current === navigationVersion) {
          toast.warning(modelGroupSwitchFailedText(err, fallbackName, t, 'resolve'));
        }
        return false;
      }
      if (sessionNavigationVersionRef.current !== navigationVersion) return false;
      if (!result || result.outcome !== 'routed') {
        toast.warning(modelGroupSwitchUnavailableText(result, fallbackName, t, uiLocale, modelGroupSwitchLocationName));
        return false;
      }
      if (result.supportsDeferredSessionSelection && !isSameAcpModelRoute({
        agentKind: session?.agentKind, providerId: session?.providerId, agentDeviceId: session?.agentDeviceId,
      }, result.route)) {
        const stage = modelGroupsTaskDeviceId
          ? await stageDeviceSessionModelGroup(modelGroupsTaskDeviceId, sessionId, selection, context ?? {})
          : await stageSessionModelGroup(sessionId, selection, context ?? {});
        if (!stage.staged) {
          // 登记被拒绝时说出原因(如任务已删除)；没被拒绝却也没登记上，才是路由此刻用不了。
          toast.warning(stage.error !== undefined
            ? modelGroupSwitchFailedText(stage.error, result.groupName || fallbackName, t, 'stage')
            : t('modelGroups.picker.switchUnavailable', { name: result.groupName || fallbackName }));
        } else {
          setDetachedBindingKey(null);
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
        applied = await switchPlugin({
          providerId: result.route.providerId,
          modelId: result.route.model,
          ...(result.route.agentDeviceId ? { deviceId: result.route.agentDeviceId } : {}),
          ...(isPluginEngineEffort(result.route.effort) ? { effort: result.route.effort } : {}),
        }, { alreadyLocked: true });
      } else {
        const pick = sessionModelPickRef.current;
        if (!pick) {
          toast.warning(t('newChat.chatInput.switchFailed'));
          return false;
        }
        applied = await pick({
          agent: dbToMakerAgentKind(result.route.agentKind), providerId: result.route.providerId, modelId: result.route.model,
          // 模式指定了推理强度 / Fast 且选中的模型支持时一起换(选路时已按目录核对过)。
          ...(result.route.effort ? { effort: result.route.effort as Effort } : {}),
          ...(result.route.fastMode !== undefined ? { fastMode: result.route.fastMode } : {}),
          ...(!sshHostId ? { agentDeviceId: result.route.agentDeviceId ?? null } : {}),
        });
      }
      if (!applied) return false;
      setDetachedBindingKey(null);
      // 记下是经哪个智能路由切入的：之后每轮按该路由持续托管(预检、图片切视觉、缓存过期重评、故障接替)。
      // 用户从选择器主动选路由（含重选同一路由）时显式清掉旧的任务级思考强度覆盖，恢复路由默认；
      // 在合并路由行上显式调整思考强度（context.taskEffort）时保留这次指定的任务级覆盖。
      const bindOptions = context?.taskEffort && context.effort
        ? { taskEffort: true as const, taskEffortLevel: context.effort }
        : { taskEffort: false as const };
      if (modelGroupsTaskDeviceId) await bindDeviceModelGroupSession(modelGroupsTaskDeviceId, sessionId, selection, result, bindOptions);
      else await bindModelGroupSession(sessionId, selection, result, bindOptions);
      toast.success(t('modelGroups.picker.switched', { name: result.groupName, model: `${result.modelName} · ${result.sourceName}` }));
      return true;
    } finally {
      finishSwitch();
    }
  }, [sessionId, session?.remoteHostId, session?.agentKind, session?.providerId, session?.agentDeviceId, modelGroupsConfig, t, uiLocale,
    modelGroupSwitchLocationName, modelGroupsTaskDeviceId]);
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
        // 合并整个供应商的路由也像一个供应商列出来(SSH 除外)：点其中一个模型 = 按这条路由挑成员换过去并纳入持续托管。
        ...(session?.remoteHostId ? {} : {
          onPickMerged: (selection: ModelGroupSelection, context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' }) =>
            switchTaskByModelGroup(selection, context),
        }),
        // 管理入口只在本机：另一台电脑的模式在那台上改。
        ...(modelGroupsTaskDeviceId ? {} : {
          onManage: (routeId?: string) => navigate(
            routeId ? `/settings?tab=model-groups&route=${encodeURIComponent(routeId)}` : '/settings?tab=model-groups',
          ),
        }),
      }
    : undefined), [modelGroupsInTask, modelGroupsConfig, effectiveManagedBinding, detachTaskModelGroup, taskModelGroupSwitchBusy, switchTaskByModelGroup, resetDeferredModelGroupEffort, session?.remoteHostId, navigate, modelGroupsTaskDeviceId]);
  // 本地隐藏态:点主按钮后立即隐藏,不等新消息入流(视觉连续性,规则 7)。
  // 「忽略/关闭」走 store 的乐观 errorDismissed 更新,无需本地态。
  // 按错误行 clientId 归属(不是 sessionId,review P2):续跑后同一会话再次以
  // **新的**错误行收尾时,hidden 态不匹配新行,新红条正常浮现。
  const [errorTailBannerHiddenFor, setErrorTailBannerHiddenFor] = useState<string | null>(null);
  const errorTailBannerHidden =
    errorTailBannerHiddenFor !== null && errorTailBannerHiddenFor === errorTailMsg?.clientId;
  /**
   * Claude Code captures the subscription token and plan metadata when its process is spawned.
   * Settings auth changes only affect future sessions, so a subscription-plan retry must first
   * use the existing soft-close path; the next dispatch then lazy-creates Claude with fresh auth.
   * preserveWorkspace keeps this recovery from triggering worktree cleanup, and makerApiFor
   * keeps the same behavior for device-link sessions.
   */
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
  // 抑制交棒(review P2):本地 hidden 态只服务「点击 → enqueue 被接受」的短窗口;
  // 合成续跑项进入队列或 coordinator dispatch 边界后就释放 hidden 态，由
  // main projection 接管抑制。排队项被取消 / dispatch 前被 Ghost block 时，
  // queued 与 in-flight 都消失，旧 error 行的 banner 立即恢复；成功派发则由
  // 合成消息落库与 session/running 状态继续接管。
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
      // 隐藏的英文续跑指令([UI_ACTION_TRIGGER] 前缀,消息流不渲染)——用户视角
      // 就是任务继续跑了。transcript 里已有原任务与(可能的)部分进展,模型自查
      // 进度接着做。send 失败恢复红条让用户能重试。
      await rebuildClaudeSubscriptionSessionBeforeRetry(rowKind === 'error' ? row.errorReason : null);
      await makerChatStore.sendUiTrigger(
        sessionId,
        rowKind === 'interrupted'
          ? CONTINUE_AFTER_APP_EXIT_PROMPT
          : CONTINUE_AFTER_ERROR_PROMPT,
      );
      // sendUiTrigger 在 enqueue 成功后就 resolve,续跑消息**还没落库** —— 此刻重算
      // 仍会把原 error 行判为尾行并保留红点,而 syntheticContinuationPending 已经把
      // 横幅隐藏了(排队被暂停 / 阻塞时可能持续很久)。所以先临时清点让两者一致;
      // 排队项被取消或拒绝时,下方的 effect 会在 pending 落回 false 时重算恢复
      // (PR #879 review P1)。
      // 本机会话才清:远程会话的红点靠隧道回执清被控端,而本机库里没有它的行,
      // 重算恢复不了 —— 那条腿延后到 pending 落回 false 且横幅确实消失后再 ack。
      if (!remoteDeviceId) ackErrorAlertHandled(sessionId);
      // 只清当前这次失败 run。整组历史仍走组菜单。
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
      // store 乐观置 errorDismissed(banner 即刻熄灭、切会话回来不复现)+ 持久化
      // (main 侧 merge dismissed:true,不丢 sdkError 等原字段)。落库失败会回滚乐观态。
      // 必须**等落库完成**再重算:dismiss 落库无广播,而告警查询是纯 DB 读,
      // 抢在写入前读会仍判定告警存在 —— 横幅已熄灭、红点却卡住。
      return makerChatStore
        .dismissErrorTailMessage(sessionId, errorTailMsg.clientId)
        .then((persisted) => {
          // device-link 远程会话:dismiss 经隧道写到**被控端** DB,控制端本机库里没有
          // 这个会话的行,派生腿查不到、也从未认领它 —— 必须显式 ack(explicit 清本机
          // 角标 + 隧道回执清被控端未读)。删掉展示型 ack 后这是唯一的清除路径。
          // **只在落库成功时 ack**:隧道写失败时 store 已回滚乐观态、横幅重新出现,
          // 此时清红点会再造成「横幅在、红点没」(PR #879 review P1)。
          // 本机会话由下面的重算收敛,不重复 ack。
          if (persisted && remoteDeviceId) ackErrorAlertHandled(sessionId);
          return refreshPendingAlerts();
        });
    });
  }, [errorTailMsg, markCurrentUnreadFailedScheduleRun, remoteDeviceId, sessionId]);
  // interrupted-turn-resume(简化版):「疑似中断」由 session 行的双时间戳驱动
  // (startedAt > endedAt 且未被 /clear 越过,见 sessionActiveTurn.ts 文件头),
  // 不再依赖持久化中断消息行。判定是打开会话时的一次性快照:本窗口 turn 一旦
  // 跑起来(isRunning)或用户已操作(继续/忽略)即永久熄灭,不追 DB 实时状态。
  // 旧版本插入的中断行仍走上面的 errorTailMsg 行判定(优先),两者互斥渲染。
  const [sessionInterruptAcked, setSessionInterruptAcked] = useState(false);
  useEffect(() => {
    setSessionInterruptAcked(false);
  }, [sessionId]);
  // 与 errorTailBannerHiddenFor 相同的抑制交棒：点击后的本地 latch 只覆盖
  // enqueue 可见前的短窗口。续跑项进入队列或 coordinator dispatch 边界后由
  // main projection 抑制横幅；此时释放 latch，用户取消 / dispatch 前拦截后
  // marker 消失，旧中断横幅会立即恢复。
  useEffect(() => {
    if (syntheticContinuationPending && sessionInterruptAcked) {
      setSessionInterruptAcked(false);
    }
  }, [syntheticContinuationPending, sessionInterruptAcked]);
  // 运行态真值回填(#4513):向数据所属设备查权威运行态,远程会话问被控端、链路恢复时
  // 重查;null=未确认,不把双时间戳候选当中断证据。返回值已按 sessionId 过滤(见 hook 头注释)。
  const activeTurnStartedAt = session?.activeTurnStartedAt ?? null;
  const turnActiveDeviceId = remoteDeviceId ?? session?.deviceLinkDeviceId ?? null;
  const mainTurnActiveForSession = useSessionTurnActiveTruth({
    sessionId,
    activeTurnStartedAt,
    deviceId: turnActiveDeviceId,
    online: remoteConn === 'local' || remoteConn === 'connected',
  });
  // sessionId 必须在 deps 里:running→running 切会话时 isRunning 布尔值不变(true→true),
  // 只依赖它会漏掉新会话的"跑起来即熄灭"锁存——上面的 reset effect 把 acked 清成 false 后
  // 没人再置回。此时切入时拉的 session 快照天然 startedAt > endedAt(turn 在飞,ended 未写),
  // 用户点 stop 的瞬间 isRunning 落 false、ended 落库广播还没到,双时间戳判定短暂成立,
  // 「应用退出中断」横幅会闪现一帧(假阳性)。带上 sessionId 让每次切换后按新会话当前
  // isRunning 重新锁存。mainTurnActiveForSession === true 同样锁存(同会话真值回填,见上)。
  useEffect(() => {
    if (agentStatus.isRunning || remoteTurnActive || mainTurnActiveForSession === true) setSessionInterruptAcked(true);
  }, [sessionId, agentStatus.isRunning, remoteTurnActive, mainTurnActiveForSession]);
  const interruptedFromSession = useMemo(
    () =>
      resolveSessionInterruptCandidate({
        acked: sessionInterruptAcked,
        remoteTurnActive,
        mainTurnActive: mainTurnActiveForSession,
        activeTurnStartedAt,
        lastTurnEndedAt: session?.lastTurnEndedAt ?? null,
        clearedAtMs: session?.clearedAt ? Date.parse(session.clearedAt) : null,
      }),
    [
      activeTurnStartedAt,
      session?.lastTurnEndedAt,
      session?.clearedAt,
      sessionInterruptAcked,
      remoteTurnActive,
      mainTurnActiveForSession,
    ],
  );
  // 打开会话且中断判定不成立(peer 已忽略 / 续跑已完成 / 用户已操作)时重算告警:
  // 红点是 pending-alerts 的派生,这里只触发重查,由差分决定清不清 —— 不直接清点,
  // 否则会抹掉同一会话上仍未处理的错误尾行告警。
  useEffect(() => {
    if (sessionId && session && !interruptedFromSession) refreshPendingAlerts();
  }, [sessionId, session, interruptedFromSession]);
  // 排队中的续跑项消失(dispatch 成功 → 消息落库,或被取消 / 被拒绝 → 原横幅重现)
  // 时重算告警:两种结局都需要重新对账 —— 成功时原 error 已不是尾行、红点该灭;
  // 取消时告警仍在、红点该回来(本机会话的点在 enqueue 成功时被临时清掉了)。
  // 只在挂起状态由 true 落回 false 的边沿触发,不在挂起期间反复重算。
  // 边沿状态必须**连 sessionId 一起记**:本组件在会话间复用,若只记布尔值,「A 有排队项
  // (true)→ 切到 B(false)」会被误判成 A 的完成边沿,进而对 B 发 ack / 远程回执,
  // 清掉用户从未处置的 B 的红点(PR #879 review P1)。
  const prevSyntheticPendingRef = useRef<{ sessionId: string | undefined; pending: boolean }>({
    sessionId: undefined,
    pending: false,
  });
  // 边沿处理要读「横幅此刻是否还在」,但把这些值写进 deps 会让 effect 在挂起期间反复
  // 重跑;用 ref 持有最新值,effect 只由挂起状态驱动。
  const alertStillPresentRef = useRef(false);
  alertStillPresentRef.current = Boolean(errorTailMsg) || interruptedFromSession;
  useEffect(() => {
    const prev = prevSyntheticPendingRef.current;
    prevSyntheticPendingRef.current = { sessionId, pending: syntheticContinuationPending };
    // 跨会话不构成边沿:上一次记录属于别的会话,直接重新定基。
    if (prev.sessionId !== sessionId) return;
    const was = prev.pending;
    if (!was || syntheticContinuationPending) return;
    // 远程会话的 ack 延后到这里:本机库里没有它的行,重算无法恢复红点,所以必须先
    // 确认横幅**真的消失了**(dispatch 成功、续跑已落库)才发隧道回执;若横幅重现
    // (排队被取消 / 拒绝)就什么都不做,红点原样留着与横幅一致(review P1)。
    if (remoteDeviceId && sessionId && !alertStillPresentRef.current) {
      ackErrorAlertHandled(sessionId);
    }
    void refreshPendingAlerts();
  }, [syntheticContinuationPending, remoteDeviceId, sessionId]);
  const handleSessionInterruptContinue = useCallback(async () => {
    if (!sessionId) return;
    setSessionInterruptAcked(true);
    try {
      // main 侧把续跑项插到队首；durable ack 延后到 vendor dispatch 成功后，
      // 避免排队取消 / cancelled-before-dispatch 时旧中断提示被提前抹掉。
      // 续跑 turn 真正启动时会写更新的 started；若再次被 app 退出打断，仍会产生新提示。
      // 本视图先靠内存 acked 即时熄灭，peer 视图靠 dispatch 后的 ack 广播收敛。
      await makerChatStore.sendUiTrigger(sessionId, CONTINUE_AFTER_APP_EXIT_PROMPT);
      // 同 handleErrorTailContinue:enqueue 成功但续跑还没落库、durable ack 也要等
      // dispatch 成功,而横幅已隐藏 —— 先临时清点保持一致,排队被取消时由 pending
      // 落回 false 的 effect 重算恢复。远程会话同样延后(见那里的说明)。
      if (!remoteDeviceId) ackErrorAlertHandled(sessionId);
      await markCurrentUnreadFailedScheduleRun();
    } catch (err) {
      setSessionInterruptAcked(false);
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [markCurrentUnreadFailedScheduleRun, remoteDeviceId, sessionId]);
  const handleSessionInterruptDismiss = useCallback(() => {
    if (!sessionId) return;
    void markCurrentUnreadFailedScheduleRun().then((marked) => {
      if (!marked) return;
      setSessionInterruptAcked(true);
      return ackInterruptedTurnFor(sessionId)
        .then(() => {
          // 远程会话同 handleErrorTailDismiss:ack 落的是被控端 DB,控制端本机库里没有
          // 这个会话,派生腿管不到它的红点 —— 显式 ack。本机会话靠 ended 落库广播的
          // sessions:patched(lastTurnEndedAt)收敛,不重复 ack。
          if (remoteDeviceId) ackErrorAlertHandled(sessionId);
        })
        .catch((err) => {
          // 落库失败(典型:device-link 断连时忽略远程中断)必须复位闩锁 —— 否则横幅
          // 永久隐藏而中断并未被确认,红点还挂着,用户不离开再重进就没法重试
          // (PR #879 review P1)。与 handleSessionInterruptContinue 的失败处理一致。
          setSessionInterruptAcked(false);
          toast.error(err instanceof Error ? err.message : String(err));
        });
    });
  }, [markCurrentUnreadFailedScheduleRun, remoteDeviceId, sessionId]);
  const showRemoteConnectionNotice =
    remoteSync.suspectStall ||
    remoteConn === 'reconnecting' ||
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
  // 远程回执「真实展示」放行 + 本次访问的新鲜度对账。放行表示「视图挂载、真实可见
  // (viewVisible:rail 收起 / Orca 面板隐藏时为 false,挂载 ≠ 看得见)且历史已渲染」;
  // 回执真正发出还要求入队之后有一轮 sync 成功完成(sessionAttentionStore 的同步代数
  // 门槛)。historyLoaded 落地时触发一轮对账,正是给本次访问期间入队的回执提供新鲜代:
  // 复访(缓存残留)、首拉完成、以及对账失败后 focus / 重连 / turn-end 驱动的后续对账,
  // 都经同一代数机制自然收敛,无需在视图里区分场景。visible 翻 false 时收回放行,
  // 期间到达的回执重新挂起,重新可见后放行。
  useEffect(() => {
    if (!sessionId || !remoteDeviceId || !historyLoaded || !viewVisible) return undefined;
    setRemoteReceiptDisplayReady(sessionId, true);
    void makerChatStore.reconcileRemoteMessages(sessionId).catch(() => undefined);
    return () => setRemoteReceiptDisplayReady(sessionId, false);
  }, [historyLoaded, remoteDeviceId, sessionId, viewVisible]);
  const worktreePreparing =
    worktreeCreation?.status === 'creating' ||
    (worktreeCreation?.status === 'failed' && worktreeCreation.canRetry === true);

  // device-link 远程草稿的交接要等隧道往返(见下方 pending 消费):开协同要等被控端起
  // Worker,起目标另有 subscribe 与 setGoal —— 每一段都可能走到 30s 超时。期间会话看起来
  // 是空的,用户很容易以为没发出去而再打一条:那条会先进 Lead,草稿提交的首条反而排到它
  // 后面,消息顺序倒置,首轮还可能在协同尚未就绪时跑掉(codex review P2 ×2)。
  // 所以按 worktree 创建同款处理:交接**全程**锁住发送,而不只是开协同那一段。
  //
  // 命名刻意不叫 remoteCollabPreparing —— 它现在覆盖的是整条远程交接(含没开协同的
  // 起目标路径),叫 collab 会让下一个人以为只在开协同时为真。
  // 与 worktreePreparing 合成一个 sessionHandoffPreparing,下游只读这一个值,避免两个
  // "会话正在准备"的判据各自接一半闸门。
  const [remoteHandoffPreparing, setRemoteHandoffPreparing] = useState(false);
  const sessionHandoffPreparing = worktreePreparing || remoteHandoffPreparing || !!creationPreview;

  // ---------------------------------------------------------------------------
  // Preserve each task's question editor state when switching tasks.
  useEffect(() => {
    if (!sessionId) return;
    setPluginSetupViewerState('expanded');
  }, [sessionId, setAskUserViewerState, setPluginSetupViewerState]);

  // ── F-DIFF-1: Session-wide change panel ──
  // Aggregate diffs once at this level and pass to both the toggle (for the
  // ── Desktop slash dispatch subscriber ─────────────────────────────────
  // 订阅 main 端 DesktopCommandRegistry execute 后的"做 UI 动作"广播 ——
  // /help → insertSystemCard('help', ...); /clear → clearSession()。
  // 命令"主权"在 main(决定 /help /clear 是不是 desktop 命令), renderer 只负责
  // 落实 UI 副作用; 这是 palette refactor 的核心约束: desktop commands 走 main 派发。
  // 必须放在 useCCAgentChat 解构之后, 才能拿到 insertSystemCard / clearSession。
  const getHelpCommandsSnapshot = useCallback(async (forceReload = false): Promise<UnifiedCommand[]> => {
    const cached = allCommandsRef.current;
    if (!forceReload && cached.length > 0) return cached;
    const agentKind = dbToMakerAgentKind(session?.agentKind);
    const pluginEngineCommands = isPluginEngineKind(session?.agentKind);
    try {
      // device-link 远程会话同源:传 remoteDeviceId,fallback 快照也从被控端读(见上方 cache effect 说明)。
      return await loadAllCommands(
        agentKind,
        session?.workingDir,
        {
          skipAgentSkills: isRemoteSession || (pluginEngineCommands && !!session?.agentDeviceId),
          ...(pluginEngineCommands ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
          sessionId: session?.id,
          ...(forceReload ? { forceReload } : {}),
        },
        remoteDeviceId,
      );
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

  // /workflows 要在命令 handler 里读"当下"的任务表;走 ref 镜像,避免 taskUpdates
  // 高频变化把 IPC 命令监听反复重订阅。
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
        // /cmd 的执行结果由 main 端在 payload.result 里送来; renderer 透传给 CmdCard
        // 渲染。result 缺失只可能是 main 端代码出 bug, 这里防御性 fallback。
        insertSystemCard('cmd', (payload.result ?? {}) as Record<string, unknown>);
        return;
      }
      if (payload.command === 'goal') {
        // /goal 成功(set/cleared)的可视反馈由 GoalIndicator(状态 push 驱动)承担,
        // 这里只 toast 用法 / 错误,以及一条轻量成功提示。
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
        // Agent Skill 成功路径不会发 Desktop payload；SSH / Skill 查询失败时仍会回退
        // 到 Desktop 命令。保留回退的错误提示，并用 runId 补上可能早于订阅到达的状态卡。
        const feedback = resolveLearnDesktopCommandFeedback(payload);
        if (feedback?.kind === 'toast') {
          toast[feedback.level](t(feedback.i18nKey));
        } else if (feedback?.kind === 'insert-card') {
          insertSystemCard('learn', { runId: feedback.runId });
        }
        return;
      }
      if (payload.command === 'workflows') {
        // workflow 的主视图在右栏「后台任务」面板:有 live workflow 任务则打开面板
        // 并定位其详情;没有(如重载后任务表已清空)也打开面板列表 —— 列表基于消息
        // 扫描,历史 workflow 行仍可见,比 toast「暂无」更符合命令语义。数据/展现
        // 全在本地,不回 SDK(原生 /workflows 在非交互 SDK 模式下不可用)。
        if (!sessionId) return;
        const latest = findLatestWorkflowTask(taskUpdatesRef.current);
        void openBackgroundTasksTab(sessionId, latest ? { focusTaskId: latest.taskId } : {});
        return;
      }
      // 'issue' 命令由下方独立 effect 处理(需要 handleSend,其声明在本 effect 之后)。
    });
    return unsub;
  }, [clearSession, insertHelpCard, insertSystemCard, readOnly, sessionId, session?.source, canNavigateSession, sideChatBlockedKey, navigate, t]);

  // F-COLLAB: 协同模式真实状态。enabled 来自 session.orcaRole === 'lead';
  // worker(显示用)从 active workflow 的 Worker session 列表查到 agentKind。
  // 切换协同走 IPC enableOrca / disableOrca,失败时 toast。
  const [collabWorker, setCollabWorker] = useState<CollabWorkerKind>('codex');
  // enableBusy 只盖"开启协同"路径;关闭走 useStopOrcaCollab hook 自己管 busy。
  const [enableBusy, setEnableBusy] = useState(false);
  const [createWorkerOpen, setCreateWorkerOpen] = useState(false);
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
    ownsRoute,
    isCompactRail,
    hasExplicitReveal: hasExplicitOrcaWorkersReveal,
    collapsedRecord: rightSidebarCollapsedRecord,
    hasSynchronousSessionIdentity: sessionFromList?.orcaRole === 'lead',
  });
  // 从 sidebar / deep-link 直接进 lead session 时, URL 停在 /cc-agent/<id>
  // 普通路由。检测到 lead session 已在协同时,自动确保右侧栏「协同」tab 存在。
  // worker deep link / 旧 /orca shim 带来的 ?worker= 在这里一次性翻译成 tab state,
  // 再清掉 URL 参数,主路由保持干净。
  // 新建 Maker 时 route state 的 orcaWorkersReveal 也在这里消费:必须等新会话成为
  // 当前右侧栏会话后再 reveal,否则 detached 子窗口只会写后台 collapsed 存档,不会开窗。
  // 被动切入普通 Orca Lead 路由时,如果该 session 从未记录过右栏折叠态,自动 reveal 一次:
  // 旧四栏时代开启的协同会话没有 right-sidebar-collapsed:<sessionId> 记录,切入时应展开协同 tab。
  // 已记录为开/关都尊重用户历史,只 ensure tab 存在,不抢 active tab。
  // doc rail (isCompactRail) 不在这里打开,由 WorkdirBrowseRoute 的 toggle 布局接管。
  useEffect(() => {
    if (!ownsRoute || !collabEnabled || isCompactRail || !sessionId) return;
    const shouldRevealForMissingCollapsedRecord =
      passiveOrcaWorkersRevealSessionRef.current !== sessionId &&
      shouldRevealOrcaWorkersAfterPaint({
        collabEnabled,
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
      const nextSearch = params.toString();
      navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ''}`, {
        replace: true,
        state: {
          ...((location.state as Record<string, unknown> | null) ?? {}),
          orcaWorkersReveal: undefined,
          ...(workerSearchJump ? { searchJump: undefined } : {}),
        },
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
      // route state 已属于目标 Lead，但 MainLayout→main 的 context IPC 可能晚一个事件循环。
      // stale 时保留 intent 并短暂重试；成功后才 CAS 式清 URL/state，避免 detached 丢 hint。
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
    collabEnabled,
    hasExplicitOrcaWorkersReveal,
    hasWorkerSearchJump,
    isCompactRail,
    location.pathname,
    location.search,
    location.state,
    navigate,
    orcaWorkersReveal,
    ownsRoute,
    rightSidebarCollapsedRecord,
    routeWorkerHint.hasWorkerParam,
    routeWorkerHint.workerSessionId,
    searchJump,
    sessionId,
    shouldFirstFrameRevealOrcaWorkers,
  ]);
  // Lead 允许 Claude / Codex 项目会话走 toggle,判定与新建草稿共用
  // resolveCollabEntryPolicy(issue #1170:两处各写一份判据,同一个 device-link 项目在
  // 草稿里没入口、进会话页又冒出来)。Codex 的 MCP bridge 通过 threadId -> business
  // sessionId 映射在工具调用时恢复 per-session ctx;SSH 远端会话 (codex / cc) 经
  // remote-forward 直连本机 MCP bridge、worker 创建继承 remoteHostId;device-link 会话的
  // Lead / Worker / team 真身都在被控端,enableOrca 与团队读写经隧道路由过去 ——
  // 三类都已接通,不再按 agent 或远端形态限流。
  // 注意:doc rail (isCompactRail) 也允许显示协同菜单项 —— WorkdirBrowseRoute 已经
  // 针对 Lead session 接入了 OrcaSplitView toggle 布局,普通 session 必须能从
  // ChatInput「+」菜单启用协同变成 Lead,否则 doc 模式下首次开启入口完全没有。
  const collabWorkspaceKind = session?.workspaceKind;
  const collabEntry = resolveCollabEntryPolicy({
    workspaceKind: collabWorkspaceKind,
    workingDir: session?.workingDir,
    orcaRole: session?.orcaRole,
    orcaRemoteWorker: !!session?.orcaRemoteLead,
    remoteHostId: session?.remoteHostId,
    // 粘滞归属:relay 瞬时重连清空注册表的窗口内不把远程会话误判成本机 —— 误判会让
    // 协同策略退回查控制端本机,读到的是另一台机器的开关。
    deviceLinkDeviceId: remoteDeviceId,
  });
  // 本地活跃的伙伴主对话允许从「+」拉起一条由该伙伴作为 Lead 的独立协同任务，
  // 原主聊天保持干净，底层完全复用标准 Orca 协同。
  const canStartCollabFromBotChat = Boolean(
    botChatIdentity && !readOnly && !remoteDeviceId && !session?.remoteHostId,
  );
  const collabPolicyEligible =
    !orcaMode && (!botChatIdentity || canStartCollabFromBotChat) && collabEntry.eligible;
  const collabPolicy = useCollabProjectPolicy(session?.workingDir, collabPolicyEligible, {
    workspaceKind: collabWorkspaceKind,
    // SSH 远端会话的 workingDir 是远端主机路径, 跳过项目级查询; 用户级/全局级 collab
    // 开关仍生效 (与 main 侧 remote 分支同口径)。
    skipQuery: collabEntry.skipProjectQuery,
    // device-link 会话:项目级开关的真相在被控端(那里 enable-orca 是本地会话, 走的正是
    // 本机项目级分支)。控制端拿被控端的路径查自己本机只会读到自己的用户级开关, 可能与
    // 被控端 main 的授权相反 —— 于是入口看着能点、真开时被拒(issue #1170)。
    deviceId: collabEntry.policyDeviceId ?? null,
  });
  const allowCollabToggle = !orcaMode && collabPolicyEligible;
  // 把 sessionId 抽出来给 useEffect 用 (linter 偏好稳定的标量依赖)
  const collabSessionId = sessionId;
  const collabProjectionLeadId = collabEnabled ? collabSessionId : undefined;
  useWorkerProjectionOwner(collabProjectionLeadId);
  const collabWorkerProjection = useWorkerProjection(collabProjectionLeadId);
  useEffect(() => {
    if (!collabProjectionLeadId) return;
    const activeWorker = collabWorkerProjection.workers[0]; // MVP: 假设最多 1 个 active Worker
    if (!activeWorker) return;
    // orca worker 创建面未开 pi;万一读到脏值也按 codex 收敛,不撑开 toggle 契约。
    const normalizedKind = normalizeDbAgentKind(activeWorker.agent);
    setCollabWorker(normalizedKind === 'cc' ? 'cc' : 'codex');
  }, [collabProjectionLeadId, collabWorkerProjection.workers]);

  // F-COLLAB: "外部触发" 协同状态变化时自动打开协同 tab (典型场景: MCP team
  // 工具, 未来也覆盖飞书等其它入口)。
  //
  // 手动 toggle 路径 (requestEnableCollab / useStopOrcaCollab) 自己已经
  // 同步打开 tab, effect 触发时 addOrFocusSingletonTab 会幂等聚焦已有 tab。
  // 用 ref 跟踪 prevCollabEnabled 只在边沿触发;已处于协同中的会话 mount 时由上方
  // 常驻 tab effect 打开协同 tab,这里不重复处理。
  // 基线带 sessionId:切任务时视图实例复用，换任务只记基线不触发；任务数据未就绪
  // (session 为空或还是上一个任务的)按未知处理，见 nextCollabEnabledEdge。
  // doc rail (isCompactRail) 完全跳过 — WorkdirBrowseRoute 已经按 orcaRole reactive
  // 自动切到 OrcaSplitView toggle 布局, 不需要 router-level navigate。
  const prevCollabEnabledRef = useRef<CollabEnabledBaseline | null>(null);
  const knownCollabEnabled = session?.id === collabSessionId ? collabEnabled : null;
  useEffect(() => {
    const { baseline, edge } = nextCollabEnabledEdge(
      prevCollabEnabledRef.current,
      collabSessionId,
      knownCollabEnabled,
    );
    prevCollabEnabledRef.current = baseline;
    if (!edge) return;
    if (isCompactRail) return;
    if (!collabSessionId) return;

    // false → true 边沿:外部 MCP/team 刚开启协同，属于新的显式意图；即使该会话
    // 历史上收起过右栏，也应重新展开并聚焦协同 tab。mount 与切任务时只记基线，不会走到这里。
    if (edge === 'enabled') {
      void revealOrcaWorkersTab(collabSessionId).catch((err) => {
        log.warn('revealOrcaWorkersTab after external enable failed', err);
      });
      return;
    }

    // true → false 边沿:关闭协同 tab;兼容 /orca 路由仍在场时, navigate 回单 session 路由。
    if (edge === 'disabled') {
      void closeOrcaWorkersTabAfterTeamEnd(collabSessionId).catch((err) => {
        log.warn('closeOrcaWorkersTabAfterTeamEnd failed', err);
      });
      if (isOrcaMode && ownsWindowRoute) {
        navigate(`/cc-agent/${collabSessionId}`, { replace: true });
      }
    }
  }, [collabSessionId, isCompactRail, isOrcaMode, knownCollabEnabled, navigate, ownsWindowRoute]);

  // F-COLLAB: 关闭协同复用 useStopOrcaCollab hook(与 OrcaWorkflowRoute Worker pane × 同一份逻辑)。
  // navigate 触发条件:仅兼容 orca route 仍在场时需要跳回单 session 路由。
  // doc 模式 (isCompactRail=true) 下 OrcaSplitView 把 Lead pane 渲染为
  // <CCAgentSessionView ... orcaMode compact />,orcaMode 这里只是表"在 split-pane 里"的语义标,
  // 不能当 navigate 判据 —— 否则用户在 doc rail 的「+」菜单关闭协同会跳出 doc 模式。
  // disableOrca 后 lead.orcaRole 被清掉,WorkdirBrowseRoute 的 isOrcaLeadSession 自动 fallback
  // 到单 CCAgentSessionView,留在 doc 模式即可。
  const { requestStop: requestStopCollab } = useStopOrcaCollab({
    leadSessionId: collabSessionId,
    navigateOnSuccess: orcaMode && !isCompactRail,
  });

  // F-COLLAB: 开启协同 = 调 enableOrca IPC + (普通路由)打开右侧栏协同 tab。
  // doc 模式 (isCompactRail) 下不 navigate —— 留在 /cc-agent/files/<leadId>,
  // sessionsStore.forceRefresh 后 lead.orcaRole 翻成 'lead',WorkdirBrowseRoute 的
  // isOrcaLeadSession 检测到自动把 chat rail 切到 OrcaSplitView toggle 布局。
  // OrcaSplitView 没拿到 ?worker= 时会 fallback 用 listWorkersByLead 的第一个 worker
  // (MVP 假设最多 1 个 active Worker),所以 doc 模式不需要往 URL 写 worker search param。
  const requestEnableCollab = useCallback(
    async (form: CreateWorkerForm) => {
      if (!collabSessionId || enableBusy) return;
      setEnableBusy(true);
      const previousWorker = collabWorker;
      const orcaDeviceId = getStickySessionDeviceId(collabSessionId);
      const remoteProject = !!orcaDeviceId && hasWorkerProjectFields(form);
      let workersTabOpened = false;
      const launchingFromBotChat = Boolean(botChatIdentity);
      const revealWorkersTab = !isCompactRail && !launchingFromBotChat
        ? revealOrcaWorkersWithRetry({
            reveal: () => revealOrcaWorkersTab(collabSessionId),
          })
            .then((routeResult) => {
              workersTabOpened = didOpenOrcaWorkersTab(routeResult);
              if (routeResult === 'stale-context') {
                log.warn('revealOrcaWorkersTab remained stale after bounded retries', {
                  sessionId: collabSessionId,
                });
              }
            })
            .catch((err) => {
              log.warn('revealOrcaWorkersTab failed before enableOrca', err);
            })
        : Promise.resolve();
      try {
        const workerAgent = form.agent;
        const normalizedWorker = normalizeDbAgentKind(workerAgent);
        setCollabWorker(normalizedWorker === 'cc' ? 'cc' : 'codex');
        if (!remoteProject) setCreateWorkerOpen(false);
        // 粘滞归属(codex review P2):入口与协同策略查询都按粘滞 remoteDeviceId 指向被控端,
        // mutation 必须同口径 —— 非粘滞的 makerApiFor 在 relay 瞬断窗口内会退回本机
        // enableOrca,在**控制端**建出一个 team(本机恰有同 id 会话时还会操作错对象)。
        const enableOptions = {
          workerAgent,
          role: form.role,
          label: createWorkerLabel(form.role, []),
          ...(form.botId ? { botId: form.botId } : {}),
          model: form.model,
          ...(form.modelGroup ? { modelGroup: form.modelGroup } : {}),
          effort: form.effort as
            'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | undefined,
          fast: form.fast,
          // null(未显式选来源)不传字段:IPC 侧只认非空 string 为显式来源。
          providerId: form.providerId ?? undefined,
          delegateTask: form.initialTask || undefined,
          workerPermissionMode: form.workerPermissionMode,
          ...(form.executionDeviceId
            ? {
                executionDeviceId: form.executionDeviceId,
              }
            : {}),
          ...(form.workingDir !== undefined ? {workingDir: form.workingDir} : {}),
          ...(form.worktree ? {worktree: form.worktree} : {}),
          ...(form.projectPath ? {projectPath: form.projectPath} : {}),
          // 首个 Worker 的 Agent 所在电脑(远程供应商)；面板只在任务所在电脑支持时才带。
          ...(form.agentDeviceId !== undefined ? { agentDeviceId: form.agentDeviceId } : {}),
        };
        if (launchingFromBotChat && botChatIdentity) {
          const defaultContinuePrompt = t('orca.createWorker.companionDefaultContinueTask', {
            name: botChatIdentity.name,
          });
          const trimmedTask = form.initialTask.trim();
          const leadTitle =
            (trimmedTask && trimmedTask !== defaultContinuePrompt
              ? trimmedTask.replace(/\s+/g, ' ').slice(0, 48)
              : companionLaunchContext?.latestTopic)
            || t('orca.createWorker.companionLeadDefaultTitle', { name: botChatIdentity.name });
          const createdLead = await sessionService.create({
            title: leadTitle,
            ...(!form.executionDeviceId && form.workingDir ? { workingDir: form.workingDir, workspaceKind: 'project' as const } : {
              ...(session?.workingDir ? { workingDir: session.workingDir } : {}),
              workspaceKind:
                session?.workspaceKind === 'project'
                || Boolean(session?.workingDir && teammateFolderOfProjectPath(session.workingDir))
                  ? 'project' as const
                  : 'dialogue' as const,
            }),
            agentKind: session?.agentKind,
            model: session?.model,
            effort: session?.effort,
            permissionMode: session?.permissionMode,
            fastMode: session?.fastMode,
            providerId: session?.providerId ?? undefined,
            agentDeviceId: session?.agentDeviceId ?? undefined,
          });
          try {
            await window.electronAPI.maker.enableOrca(createdLead.id, {
              ...enableOptions,
              leadBotId: botChatIdentity.id,
              sourceSessionId: collabSessionId,
              carrySourceContext: form.carrySourceContext !== false,
            });
          } catch (enableErr) {
            await sessionService.setStatus(createdLead.id, 'archived').catch(() => undefined);
            throw enableErr;
          }
          if (composerDraftKey && companionLaunchContext?.initialDraft) {
            clearComposerDraftAndNotify(composerDraftKey);
          }
          void sessionsStore.forceRefresh('active');
          if (!isCompactRail) {
            void revealOrcaWorkersWithRetry({
              reveal: () => revealOrcaWorkersTab(createdLead.id),
            }).catch((err) => {
              log.warn('revealOrcaWorkersTab failed after companion collab launch', err);
            });
          }
          const carriedSource =
            form.carrySourceContext !== false && companionLaunchContext && companionLaunchContext.messageCount > 0
              ? {
                  sessionId: collabSessionId,
                  companionName: botChatIdentity.name,
                  messageCount: companionLaunchContext.messageCount,
                }
              : null;
          if (carriedSource) {
            rememberCarriedCompanionCollabSource(createdLead.id, carriedSource);
          }
          navigate(
            `/cc-agent/${createdLead.id}`,
            carriedSource ? { state: { carriedSourceContext: carriedSource } } : undefined,
          );
          return;
        }
        if (orcaDeviceId) {
          await enableRemoteCollabForSession({
            deviceId: orcaDeviceId,
            leadSessionId: collabSessionId,
            options: enableOptions,
            logTag: 'session enable collab',
          });
        } else {
          await window.electronAPI.maker.enableOrca(collabSessionId, enableOptions);
        }
        if (remoteProject) setCreateWorkerOpen(false);
        void sessionsStore.forceRefresh('active');
        // 远程会话:enableOrca 在被控端起了 worker session,先把该设备会话列表重拉进 store
        // (注册 worker sessionId),否则 orca split 视图按 ?worker= 加载会 404。
        // 归属同样取粘滞值:上面这次 enableOrca 已经按粘滞路由发到了被控端,这里若用非粘滞
        // 判定会在瞬断窗口内解析成 undefined、跳过回流,worker 永远进不了控制端注册表。
        if (orcaDeviceId) await refreshRemoteDeviceSessions(orcaDeviceId);
        await revealWorkersTab;
      } catch (err) {
        await revealWorkersTab;
        if (workersTabOpened) {
          void closeOrcaWorkersTabAfterTeamEnd(collabSessionId).catch((closeErr) => {
            log.warn('rollback closeOrcaWorkersTabAfterTeamEnd failed', closeErr);
          });
        }
        setCollabWorker(previousWorker);
        log.error('enableOrca failed', err);
        if (remoteProject && remoteWorkerProjectFailure(err, form)) throw err;
        if (remoteProject) setCreateWorkerOpen(false);
        toast.error(
          (form.agentDeviceId && workerAgentDeviceErrorMessage(err, t))
            || getCollaborationStartErrorMessage(err, t, {
              remoteDevice: Boolean(remoteDeviceId),
            }),
        );
      } finally {
        setEnableBusy(false);
      }
    },
    [botChatIdentity, collabSessionId, collabWorker, companionLaunchContext, composerDraftKey, enableBusy, isCompactRail, navigate, remoteDeviceId, session?.agentKind, session?.effort, session?.fastMode, session?.model, session?.permissionMode, session?.providerId, session?.workingDir, session?.workspaceKind, t],
  );

  // "本次会话改动文件列表"已迁移到 RSB review tab(单一入口),原 SessionDiffPanel
  // 的 session-switch 重置 + Ctrl/Cmd+Shift+D 切换快捷键随之删除。若日后需要"跳到
  // review tab"的快捷键,应做成 RSB 的统一 tab 焦点切换,不在本变更范围内。

  // Refresh local serverSession after a mutation (model/effort/workingDir change).
  // 只更新本视图的 serverSession，绝不再"顺手 patch sidebar":
  // 服务端 GET 拿到的 row 可能落后于刚刚 emitPatch 的乐观值（典型场景：
  // handleWorkingDirChange 先 refreshServerSession 再 sendMessage —— 后者
  // 同步 emit { userSendAt: now } 到 sidebar，几十 ms 后 GET 回来的 row 还
  // 是 userSendAt: null，整段 spread 当 patch 派发会把 sidebar 已设的
  // userSendAt 擦回 null，session 被错判为草稿。
  // sidebar 关心的字段（workingDir / userSendAt / title）有各自的精确 emit
  // 路径，不需要这里的全量同步。
  const refreshServerSession = useCallback(async () => {
    if (!sessionId) return;
    const refreshSequence = sessionRefreshSequenceRef.current;
    const requestSequence = refreshSequence.begin(sessionId);
    // 旧 session 的异步 mutation 可能在切换视图后才调用这里；不要让它取消当前 GET。
    if (requestSequence === null) return;
    try {
      const refreshed = await sessionService.get(sessionId);
      if (refreshSequence.isLatest(sessionId, requestSequence)) {
        setServerSession(sessionSnapshotPatchBufferRef.current.merge(sessionId, refreshed));
      }
    } catch {
      // 保留当前 snapshot；后续 patch 或 refresh 仍可收敛。
    }
  }, [sessionId]);

  const handleFolderPickerOpenChange = useCallback((open: boolean) => {
    setFolderPickerOpen(open);
    // If user closed the popover without selecting, clear pending send
    if (!open) {
      pendingSendRef.current?.resolveSubmission?.(false);
      pendingSendRef.current = null;
    }
  }, []);

  // F3: Model switch linkage — 切到不支持 Fast Mode 的模型时自动关闭。
  // Called AFTER server persist succeeds (ChatInput handles the server-first flow).
  // 是否支持来自 capabilities.hasFastMode + availableModels[].supportsFastMode, renderer 不再 startsWith 解析 id。
  const handleModelDidChange = useCallback(
    (newModelId: string) => {
      refreshServerSession();
      // contextWindow 仍取被控端能力(非 per-provider 概念)。
      const m = getModelById(newModelId, remoteDeviceId);
      if (sessionId) {
        makerChatStore.setContextWindow(sessionId, m?.contextWindow);
      }
      // fast 支持判定走统一 helper(per-provider,本地 + device-link 同口径);providerId 取该会话选中来源
      // (session.providerId,device-link 下镜像自被控端持久化值)。切到不支持 fast 的 (来源,模型) → 关掉。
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
      t,
    ],
  );

  // 同引擎换模型走任务所属电脑。带当前 providerId，由主进程核对所选模型仍属于此引擎。
  const handlePluginEngineModelSelect = useCallback(
    async (
      modelId: string,
      effort?: string,
      expectedRevision?: number,
      options?: { taskChoice?: true },
    ): Promise<boolean> => {
      if (!sessionId || !session?.providerId || !pluginEngineOnTaskComputer || readOnly || remoteWritesBlocked) return false;
      try {
        const api = pluginEngineDeviceId ? makerApiForDevice(pluginEngineDeviceId) : makerApiFor(sessionId);
        const result = await api.setModel(
          sessionId,
          modelId,
          session.providerId,
          expectedRevision,
          {
            effort: (effort || null) as Effort | null,
            fastMode: false,
            ...(options?.taskChoice ? { taskChoice: true as const } : {}),
          },
        );
        if (result?.superseded) return false;
        // Device Link publishes the authoritative task patch from the controlled computer.
        if (!pluginEngineDeviceId) void refreshServerSession();
        return true;
      } catch (err) {
        log.warn('plugin engine set-model failed', err);
        toast.error(t('newChat.pluginEngines.modelChangeFailed'));
        return false;
      }
    },
    [sessionId, session?.providerId, pluginEngineOnTaskComputer, readOnly, remoteWritesBlocked,
      pluginEngineDeviceId, refreshServerSession, t],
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
  const pluginEngineSessionPicker = useMemo<PluginEngineSessionPickerProps | undefined>(
    () =>
      pluginEngineTask && session
        ? {
            providerId: session.providerId ?? '',
            agentDeviceId: session.agentDeviceId ?? null,
            engine: pluginEngine,
            // 引擎在另一台电脑上时名字带着电脑名(与模型面板里那台电脑的来源同一写法)。
            engineName: pluginEngine ? pluginEngineChoiceLabel(pluginEngine) : t('newChat.pluginEngines.genericName'),
            modelId: session.model || PLUGIN_ENGINE_DEFAULT_MODEL,
            effort: session.effort,
            onSelectModel: handlePluginEngineModelSelect,
            onSelectEffort: handlePluginEngineEffortSelect,
            // 引擎在另一台电脑上：打开模型菜单时请那台重报模型并复读列表；就在这台时沿用本机的刷新。
            readCatalogue: pluginEngineAgentDeviceId
              ? (pluginEngineAgentIsThisComputer ? undefined : refreshAgentPluginCatalogue)
              : refreshPluginEngineCatalogue,
            catalogueUnknown: pluginEngineAgentDeviceId
              ? agentDevicePluginEngines === null
              : !!pluginEngineDeviceId && remotePluginCatalogue.engines === null,
          }
        : undefined,
    [pluginEngineTask, session, pluginEngine, pluginEngineChoiceLabel, handlePluginEngineModelSelect,
      handlePluginEngineEffortSelect, refreshPluginEngineCatalogue,
      pluginEngineDeviceId, remotePluginCatalogue.engines, pluginEngineAgentDeviceId, pluginEngineAgentIsThisComputer,
      refreshAgentPluginCatalogue, agentDevicePluginEngines, t],
  );

  const runningSessionPluginEngineChoice = useMemo<PluginEnginesPickerProps['active']>(() => {
    if (!pluginEngineTask || !session?.providerId) return null;
    return {
      providerId: session.providerId,
      ...(pluginEngineAgentDeviceId ? { deviceId: pluginEngineAgentDeviceId } : {}),
      modelId: session.model || PLUGIN_ENGINE_DEFAULT_MODEL,
      ...(isPluginEngineEffort(session.effort) ? { effort: session.effort } : {}),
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
      };
    }
    return agentSwitchIntent ? null : runningSessionPluginEngineChoice;
  }, [session, pluginEngineSwitchIntent, agentSwitchIntent, runningSessionPluginEngineChoice]);

  // 任务里选中插件引擎的一行(docs/plans/acp-plugin-bridge.md)：同一个引擎内换模型立即生效(上面的
  // set-model)；换到另一个引擎——从内置引擎或别的插件引擎——与内置引擎之间的切换一样登记意图，
  // 下一条消息发送时带着对话交接过去。和在选择器里点一行同一个顺序保证：已经点了发送就不再换。
  const handlePluginEngineSwitchSelect = useCallback(async (
    selection: PluginEngineSelection,
    options?: { alreadyLocked?: boolean },
  ): Promise<boolean> => {
    if (!sessionId || !session || !pluginEngineSwitchEligible || remoteWritesBlocked) return false;
    if (hasPendingAgentSendDispatch(sessionId) || (!options?.alreadyLocked && hasPendingAgentSwitchOperation(sessionId))) return false;
    const finishSwitch = options?.alreadyLocked ? null : beginAgentSwitchOperation(sessionId);
    const targetEngine = switchablePluginEngines.find((item) => isSamePluginEngineChoice(item, selection));
    const resolvedEffort = resolvePluginEngineSessionSwitchEffort(
      selection,
      targetEngine,
      runningSessionPluginEngineChoice,
      activeSessionPluginEngineChoice,
    );
    const api = pluginEngineDeviceId ? makerApiForDevice(pluginEngineDeviceId) : makerApiFor(sessionId);
    // 被控电脑上的任务：它自己的引擎不点名位置(沿用原行为)；被控电脑名单里另一台电脑或分享的引擎带上位置。
    const switchTo = () => api.switchSessionAgent(
      sessionId, 'acp', selection.modelId, selection.providerId, resolvedEffort ?? '', false,
      pluginEngineDeviceId && !selection.deviceId && !pluginEngineAgentDeviceId
        ? undefined : { agentDeviceId: selection.deviceId ?? null },
    );
    try {
      if (pluginEngineTask && selection.providerId === session.providerId
        && (selection.deviceId ?? null) === (pluginEngineAgentDeviceId ?? null)) {
        // 选回当前引擎 = 撤销已登记的切换(主进程按同引擎处理，只清意图)，再按普通换模型处理。
        let revision: number | undefined;
        if (makerChatStore.getAgentSwitchIntent(sessionId)) {
          const result = await switchTo();
          if (result.sameEngineSuperseded) return false;
          revision = result.sameEngineRevision;
          if (!pluginEngineDeviceId) makerChatStore.clearAgentSwitchIntent(sessionId);
        }
        return await handlePluginEngineModelSelect(selection.modelId, resolvedEffort, revision);
      }
      // 主进程先广播意图(sessions:patched)再回包，选择器随广播显示「下条：」。
      await switchTo();
      if (makerChatStore.getSnapshot(sessionId).agentStatus.isRunning) {
        toast.success(t('newChat.chatInput.agentSwitch.deferred', {
          agent: targetEngine ? pluginEngineChoiceLabel(targetEngine) : t('newChat.pluginEngines.genericName'),
          model: targetEngine?.models.find((item) => item.id === selection.modelId)?.displayName
            ?? t('newChat.pluginEngines.defaultModel'),
        }), { duration: 4000 });
      }
      return true;
    } catch (err) {
      // 插件停用、卸载或不可用时主进程给出的说明直接展示；带错误码的按既有文案。
      toast.error(extractIpcError(err)
        ? t(mapIpcErrorToI18nKey(err, { fallback: 'newChat.chatInput.agentSwitch.failed' }))
        : err instanceof Error && err.message ? err.message : t('newChat.chatInput.agentSwitch.failed'));
      return false;
    } finally {
      finishSwitch?.();
    }
  }, [sessionId, session, pluginEngineSwitchEligible, remoteWritesBlocked, pluginEngineDeviceId,
    pluginEngineTask, runningSessionPluginEngineChoice, activeSessionPluginEngineChoice, pluginEngineAgentDeviceId, switchablePluginEngines,
    pluginEngineChoiceLabel, handlePluginEngineModelSelect, t]);
  pluginEngineSwitchSelectRef.current = handlePluginEngineSwitchSelect;
  // 打开模型选择器时：本机已装插件引擎请插件重报模型，同时读取同账号其他电脑开放的引擎(与新建任务一致)。
  // 引用必须稳定——选择器在这个函数变化时重读，列表读回又会让下面的 picker 重算，不稳定就成了打开期间的循环读取。
  const hasLocalSessionPluginEnginesRef = useRef(false);
  hasLocalSessionPluginEnginesRef.current = localPluginEngines.length > 0;
  const readSessionPluginEngines = useCallback(() => {
    if (pluginEngineDeviceId) {
      refreshPluginEngineCatalogue?.();
      if (pluginEngineAgentDeviceId && !pluginEngineAgentIsThisComputer) refreshAgentPluginCatalogue();
      // 被控电脑名单里其他来源的列表(经被控电脑代读)；没有名单时这里什么都不读。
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
  // 选择器列出本机及同账号其他电脑与分享开放的插件引擎：
  // 当前选中的是待切到的引擎，或任务自己的引擎；待切到内置引擎时不选中任何插件引擎。
  const pluginEngineSwitchPicker = useMemo<PluginEnginesPickerProps | undefined>(() => {
    if (!pluginEngineSwitchEligible || !session
      || (!pluginEngineTask && !pluginEngineDeviceId && switchablePluginEngines.length === 0 && switchPluginEngineDevices.length === 0)) {
      return undefined;
    }
    return {
      engines: switchablePluginEngines,
      active: activeSessionPluginEngineChoice,
      running: runningSessionPluginEngineChoice,
      onSelect: handlePluginEngineSwitchSelect,
      readCatalogue: readSessionPluginEngines,
    };
  }, [pluginEngineSwitchEligible, pluginEngineDeviceId, switchablePluginEngines, switchPluginEngineDevices.length,
    session, activeSessionPluginEngineChoice, runningSessionPluginEngineChoice, pluginEngineTask,
    handlePluginEngineSwitchSelect, readSessionPluginEngines]);

  // effort 已在 ChatInput 中落库成功；直接 merge 确切值回 SSoT，避免额外 GET
  // 读取到旧快照后把菜单选中态反向覆盖。ChatInput 不维护第二条 local state。
  const handleEffortDidChange = useCallback(
    (newEffort: Effort, sourceSessionId?: string, sourceRemoteDeviceId?: string) => {
      const targetSessionId = sourceSessionId ?? sessionId;
      const refreshSequence = sessionRefreshSequenceRef.current;
      // callback 自身也可能来自旧 render；必须对照最新 committed view 的当前 scope，
      // 不能只比较旧闭包里的 sessionId。
      if (!targetSessionId || !refreshSequence.isCurrentSession(targetSessionId)) return;
      // 远程会话由被控端 sessions:patched 镜像收敛；优先信任操作开始时捕获的稳定
      // device scope，relay origin 短暂缺失时也不能创建会盖住 remote store 的本地快照。
      if (sourceRemoteDeviceId || getSessionDeviceId(targetSessionId)) return;
      const patchBuffer = sessionSnapshotPatchBufferRef.current;
      patchBuffer.stage(targetSessionId, { effort: newEffort });
      const fullSnapshot = currentServerSessionRef.current;
      if (fullSnapshot) {
        // 已有完整 snapshot 时，任何在途 GET 都早于这个已确认写入，先失效再精确 merge。
        refreshSequence.invalidate(targetSessionId);
        setServerSession((prev) =>
          patchBuffer.merge(targetSessionId, prev?.id === targetSessionId ? prev : fullSnapshot),
        );
      } else {
        // 初始 GET 是唯一完整 row；保留请求并用暂存 effort 覆盖当前 list 派生值。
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

  // ─── Extra reference dirs(中途增删) ──────────────────────────────────────
  // Main 在 session 锁内校验、应用、持久化并回滚；renderer 只刷新它返回的实际子集。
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

  // /issue 命令的 composer 附件不随命令 payload 走 main IPC 往返 —— AttachedFile 是
  // renderer 层类型(与 render/main 解耦一致),且发送后 composer 会 clearFiles。故在
  // dispatch 前于 renderer 侧快照,待 main 广播 DESKTOP_COMMAND_TRIGGERED 回流时取用。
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
        ? await window.electronAPI.deviceLink.invoke(remoteDeviceId, 'maker:session:prewarm', [sessionId, request])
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
        // Recheck the identity after handoff/collaboration/authentication waits.
        // Never feed its alias back through the generic name-based dispatcher.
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
      const cached = allCommandsRef.current;
      // A newly selected project changes command ownership, so do not let a
      // pre-selection global hit suppress the forced project catalog refresh.
      const commands = options?.pendingRoute
        ? await loadAllCommands(agentKind, workingDir, { skipAgentSkills: isRemoteSession, forceReload: true }, remoteDeviceId)
        : options?.workingDirOverride
        ? []
        : cached.length > 0
          ? cached
          : await getHelpCommandsSnapshot();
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
      if (!options?.pendingRoute && reconciled.commands !== commands) {
        allCommandsRef.current = reconciled.commands;
        setAllCommands(reconciled.commands);
      }
      const hit = reconciled.command;
      if (hit?.kind !== 'desktop') {
        return {
          handled: false,
          accepted: false,
          message: rewriteAgentSkillInvocationForDispatch(message, hit),
        };
      }
      // Desktop commands stay `^/` only. A whitespace-prefixed `/help` is not a dispatch.
      if (!slashMatch) return { handled: false, accepted: false, message };
      if (!allowDesktopDispatch) return { handled: false, accepted: false, message };
      // Await child creation in the composer's send transaction. The UI push
      // cannot acknowledge success or carry this invocation's attachments.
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
      // Review is handed to Main immediately with this invocation's serialized
      // attachments. It must not depend on this React view remaining mounted,
      // nor share a mutable attachment ref with a later command.
      if (hit.name === 'review') {
        if (!sessionId) return { handled: true, accepted: false, message };
        if (session?.remoteHostId) {
          // SSH workspaces still have no Review transport. Device-link tasks
          // use the controlled Desktop's local Review lifecycle below.
          toast.warning(t('review.toast.remoteUnsupported'));
          return { handled: true, accepted: false, message };
        }
        if (agentDeviceId) {
          // Agent 在另一台电脑运行：审查任务暂不能在那台以只读方式运行。
          toast.warning(t('review.toast.agentDeviceUnsupported'));
          return { handled: true, accepted: false, message };
        }
        const attachments = files?.length ? serializeAttachedFiles(files) : undefined;
        try {
          const request = {
            sourceSessionId: sessionId,
            ...(args.trim() ? { focus: args.trim() } : {}),
            ...(attachments?.length ? { attachments } : {}),
          };
          await startReviewOnDevice(request, rightSidebarDeviceLinkDeviceId);
          return { handled: true, accepted: true, message };
        } catch (err) {
          const ipcError = extractIpcError(err);
          if (ipcError?.code === 'MUTATION_CANCELLED') return { handled: true, accepted: false, message };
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
      // 仅 /issue 需要携带附件:snapshot 到 ref,DESKTOP_COMMAND_TRIGGERED 回流时消费。
      // 其它 desktop 命令(/help /clear /cmd ...)不涉及附件,不写 ref。
      if (hit.name === 'issue') {
        pendingIssueFilesRef.current = files && files.length > 0 ? files : undefined;
      }
      // device-link 远程会话:带上归属设备 id,main 侧 /goal /learn /cmd 据此把业务体
      // 经隧道路由到被控端执行(纯 UI 命令忽略该字段)。用视图的粘滞 remoteDeviceId
      // 而非现读快照:origin 注入 / 重连窗口内快照为 undefined,会误走本机路径
      // (/cmd 拿被控端路径本机 spawn、/goal /learn 在本机产生副作用;Codex review #548)。
      void dispatchCommand(hit, {
        ...(sessionId ? { sessionId } : {}),
        ...(workingDir ? { workingDir } : {}),
        ...(args ? { args } : {}),
        ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}),
        ...(session?.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      });
      return { handled: true, accepted: true, message };
    },
    [
      preparePiRuntimeForDispatch,
      getHelpCommandsSnapshot,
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
      if (!edit || edit.clientId !== clientId || queueComposerEditSavingRef.current) return false;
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
        const updated = await updateQueueItemContent(clientId, { content: contentForSave, files });
        if (!updated) {
          rowDisappeared = !makerChatStore
            .getSnapshot(edit.sessionId)
            .pendingQueue.some((entry) => entry.clientId === clientId);
          return false;
        }
        updateSucceeded = true;
        clearComposerDraftAndNotify(edit.draftKey);
        if (!isCurrentQueueComposerEdit(edit)) return true;
        attachmentState.clearFiles();
        queueComposerEditRef.current = null;
        setQueueComposerEdit(null);
        return true;
      } finally {
        queueComposerEditSavingRef.current = false;
        const pendingCleanup =
          queueComposerEditCleanupRef.current?.edit.draftKey === edit.draftKey
            ? queueComposerEditCleanupRef.current
            : null;
        if (pendingCleanup) queueComposerEditCleanupRef.current = null;
        if (!updateSucceeded && pendingCleanup) {
          queueMicrotask(() =>
            clearQueueComposerEditDraftWithFiles(edit, [...pendingCleanup.files, ...files]),
          );
        } else if (rowDisappeared && !pendingCleanup) {
          queueMicrotask(() => {
            if (isCurrentQueueComposerEdit(edit)) {
              cancelQueueComposerEdit();
              return;
            }
            clearQueueComposerEditDraftWithFiles(edit, files);
          });
        }
      }
    },
    [
      activeQueueComposerEdit,
      attachmentState,
      cancelQueueComposerEdit,
      clearQueueComposerEditDraftWithFiles,
      isCurrentQueueComposerEdit,
      maybeDispatchDesktopSlashCommand,
      updateQueueItemContent,
    ],
  );

  const handleWorkingDirChange = useCallback(
    (newDir: string | null) => {
      // ChatInput already persists workingDir to server; we just refresh our local copy.
      refreshServerSession();

      // Auto-continue: if there's a pending send and a valid dir was selected, execute step ③.
      // The first slash reconciliation ran before this directory existed, so refresh again with
      // the selected project before dispatching and keep inline metadata aligned with any alias rewrite.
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
              pending.vendorOptions !== undefined ||
              pendingAgentReferences?.length ||
              pendingPastedTextRanges?.length ||
              pendingSlashCommandRanges !== undefined ||
              pending.onRemoteOptimisticFailure !== undefined ||
              pending.onDeferredAccepted !== undefined
              ? {
                  ...(pending.vendorOptions ? { vendorOptions: pending.vendorOptions } : {}),
                  ...(pending.quotesEncoded ? { quotesEncoded: true } : {}),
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
      // 插件引擎：实时 usage_update 已带回上下文窗口时直接查 live 会话或用当前快照展示，不拿内置引擎的 createOpts 去冷启动。
      if (isPluginEngineKind(session?.agentKind)) {
        const snapshotWindow = agentStatus.contextWindow;
        const snapshotTokens = agentStatus.contextTokens;
        const cardClientId = insertSystemCard('context', { usage: undefined });
        if (!cardClientId) return true;
        void makerApiFor(sessionId)
          .getContextUsage(sessionId, undefined)
          .then((usage) => {
            updateSystemCardData(cardClientId, { usage });
          })
          .catch(() => {
            if (snapshotWindow > 0) {
              updateSystemCardData(cardClientId, {
                usage: {
                  categories: [],
                  totalTokens: snapshotTokens,
                  maxTokens: snapshotWindow,
                  rawMaxTokens: snapshotWindow,
                  percentage: Math.min(100, (snapshotTokens / snapshotWindow) * 100),
                  gridRows: [],
                  model: session?.model ?? '',
                  memoryFiles: [],
                  mcpTools: [],
                  agents: [],
                  isAutoCompactEnabled: true,
                  apiUsage: null,
                },
              });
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
            // device-link executes on the target desktop, so let that runtime
            // own the setting. SSH remote follows the controller's global
            // setting like local sessions (memory scoped per hostId+remote
            // path on this machine, see maker-core buildMemoryScopeKey).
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
          updateSystemCardData(cardClientId, {
            usage: null,
            error: ipcError?.message || (err instanceof Error ? err.message : String(err)),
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

  // 开始输入（打字、粘贴、开始语音输入）时提前启动 Agent，把冷启动藏进输入时间（本机与远程任务相同）。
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

  // If the user started typing while an optimistic side-chat fork was still in
  // flight, prewarm the child runtime the moment its real session id arrives.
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
        beforeEnqueue?: () => Promise<boolean>;
        onInputCreated?: (clientId: string) => void;
        builtInSkillIntent?: BuiltInSkillDraftIntent;
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        onRemoteOptimisticFailure?: (clientId: string, error?: unknown) => void;
        onDeferredAccepted?: () => void;
        annotationBurnFailure?: 'abort';
        selectedSlashCommand?: UnifiedCommand;
        firstMessageIdentity?: { clientId: string; createdAt: string };
      },
    ) => {
      if (readOnly) return false;
      if (sessionHandoffPreparing) return false;
      if (cindyMakeInputLocked) return false;
      if (creationFailed) return false;
      if (awaitingSessionCreation) {
        if (deferredCreationSendRef.current || onPendingSendStateChange?.(true) === false) return false;
        const owner = getDataOwnerGeneration();
        const nowIso = new Date().toISOString();
        const attachmentPayload = buildUserMessageAttachmentPayload(files);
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
        // A cached palette entry can outlive the Skill it would dispatch.
        const commands = await getHelpCommandsSnapshot(!!selectedCollision);
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        selectedAgentCommand = findSelectedWindowCollision(clientCommand, selectedCollision, commands);
        if (clientCommand === 'help' && !selectedAgentCommand) {
          insertSystemCard('help', { commands: commandsForHelpCard(commands) });
          const ready = commands.some((command) => command.kind === 'desktop' && command.name === 'help');
          if (ready) opts?.onDeferredAccepted?.();
          return ready;
        }
      }
      // Local navigation is a UI action, independent of model-input delivery.
      const navigationRequestVersion =
        !opts?.literalText && !selectedAgentCommand && matchNavigationCommandName(message)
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

      if (!opts?.literalText && deliveryMode !== 'steer' && (await maybeShowContextUsage(message))) {
        return;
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

      // Hermes-compatible Bot lifecycle: `/new` inside the fixed canonical
      // task means "compact and keep this Bot task", never "silently create a
      // replacement Session". Claude accepts /compact as an agent command;
      // Pi exposes a native compact RPC because its slash input is escaped;
      // Codex only supports upstream automatic compaction, so keep the task
      // intact and explain that it manages compaction automatically.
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

      // ── Slash command dispatch (palette refactor) ──
      // 三源 palette 命中:
      //   - desktop 命令(/help /clear ...) → executeDesktopCommand IPC,
      //     main 端 registry 跑 execute(), 副作用通过 DESKTOP_COMMAND_TRIGGERED
      //     广播回 renderer (上面 useEffect 订阅), 不发给 agent。
      //   - agent-builtin / agent-skill / 没命中任何已知命令 → 走默认 send,
      //     原文(含前导 `/`)直接送 agent, 由 SDK 自己识别 (/compact 等)。
      // Pure Desktop commands do not activate an archived task. Defer only a
      // runtime-dependent Skill until the ordinary send gates have admitted it.
      const needsActiveSession = Symbol('archived Pi skill preparation');
      const pendingRoute = deliveryMode === 'steer' ? undefined : agentSwitchIntent ?? undefined;
      const dispatchSlash = async (deferPreparation: boolean) => {
        const slashDispatch = selectedAgentCommand
          ? { handled: false, accepted: false, message: rewriteAgentSkillInvocationForDispatch(message, selectedAgentCommand) }
          : opts?.literalText || opts?.builtInSkillIntent
          ? { handled: false, accepted: false, message }
          : await maybeDispatchDesktopSlashCommand(message, files, {
              // Command ownership is resolved here after loading the catalog;
              // the composer's delivery preference applies only to model input.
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
            // Desktop commands can wait in Main long enough for draft hydration to
            // restore the click-time command. Re-consume only that snapshot after
            // acceptance; the callback preserves anything typed in the meantime.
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

      // ① 本机会话维持既有 readiness gate。device-link 已建任务不把视图生命周期内
      // 的认证弹窗/导航闭包塞进 outbox：弱网时先建立稳定 clientId 的本地乐观消息，
      // 重连后由被控端 enqueue / steer 路径做权威校验。这样离开任务后旧 outbox 也不会
      // 再弹出旧页面的认证对话框或导航回旧路由。
      const recoveringBaseline = opts?.baselineRecovery === true && session?.runtimeEffective &&
        !session.runtimePending && !agentSwitchIntent &&
        model === session.runtimeEffective.model && displayAgentKind === session.runtimeEffective.agentKind &&
        (opts.providerId ?? null) === (session.runtimeEffective.providerId ?? null) &&
        ((session.source === 'bot' && session.runtimeBaselineRecoveryPending === true) ||
          (allowGatewaySilentSwitch && deliveryMode !== 'steer' && !isRunningRef.current));
      // A managed next turn may choose a different vendor. Checking the previous
      // vendor here would reject the message before the host can evaluate that route.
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
      // Steer joins the current turn; only the next send applies a location switch.
      // null explicitly selects local execution.
      const authCatalogDeviceId = deliveryMode !== 'steer' && agentSwitchIntent?.agentDeviceId !== undefined
        ? modelCatalogKey(agentSwitchIntent.agentDeviceId ?? undefined, controlledModelRoute.catalogHostDeviceId)
        : catalogDeviceId;
      // 插件引擎自带登录与模型(由引擎自己的配置管理)，不经内置 Harness 的登录检查：插件引擎任务
      // (待切到内置引擎时照常检查目标引擎)与待切到插件引擎的发送都跳过。
      const pluginEngineRoute = deliveryMode === 'steer'
        ? pluginEngineTask
        : (pluginEngineTask && !agentSwitchIntent) || !!pluginEngineSwitchIntent;
      const passesVendorAuthGate = async () => pluginEngineRoute || managedNextTurn || (await vendorAuthGate.checkAndConfirm(authVendor, {
        ...(authCatalogDeviceId ? { deviceId: authCatalogDeviceId } : {}),
        // 已建会话:suspended 来源计入(停用不打断运行中会话,门禁只看凭证连接态,
        // PR #744 review 第十七轮)。
        existingSessionRoute: true,
        // SSH 任务在远端主机运行;只有此时才带上主机,其余调用保持原参数。
        ...(session?.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
      })).proceed;
      // 输入框在点击时就已清空。普通发送把这项检查交给 store 的 beforeEnqueue:
      // 气泡先上屏,和清空同一帧出现,不再等这次主进程往返;不通过时 store 按
      // clientId 撤回气泡、返回 false,输入框原样恢复草稿。还没选目录(走目录选择
      // 续发)、本地插话和内置技能分派不经过 store 的乐观插入,仍在这里先查。
      // 归档任务也先查,避免认证拒绝后仍留下自动取消归档的副作用。
      const deferVendorAuthGate = Boolean(session?.workingDir) && !opts?.builtInSkillIntent &&
        deliveryMode !== 'steer' && session?.status !== 'archived' && !deferredSkill;
      if (!remoteDeviceId && !recoveringBaseline && !deferVendorAuthGate) {
        if (!(await passesVendorAuthGate())) return false;
      }
      const vendorAuthBeforeEnqueue =
        !remoteDeviceId && !recoveringBaseline && deferVendorAuthGate ? passesVendorAuthGate : undefined;

      if (opts?.beforeEnqueue && !(await opts.beforeEnqueue())) return false;
      // Popover open → prevent re-entry
      if (folderPickerOpen) return false;

      const orcaLeadVendorOptions =
        sessionId && session !== null && isOrcaLeadSession(session)
          ? { vendorOptions: { orcaRole: 'lead', orcaLeadSessionId: sessionId } }
          : undefined;

      // ② Working directory check
      if (!session?.workingDir) {
        // Composer sends keep their existing deferred callback contract. A rich
        // submission awaits acceptance so its receipt cannot disagree with dispatch.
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

      // ③ Auto-unarchive: 在 archived session 中发消息视为"激活"——状态先落库到
      //    active，sidebar cell 立刻翻新（不再显示 Archive icon、菜单回到标准三件套）。
      //
      //    注意：ChatInput 现在会 await onSend，再根据 `result === false` 决定是否
      //    清空输入框；这个门禁失败或目录缺失时返回 false，就能保留用户已输入内容。
      //    这里仍采取"乐观本地翻状态 + 后台 PATCH + 广播 refresh"：
      //      a) 立刻 setServerSession + patchLocal → 本视图瞬时更新
      //      b) sessionService.update(...) 后台持久化
      //      c) PATCH 成功后 emitRefresh()，让 sidebar 那个独立 useCCSessions 实例重拉
      //         —— patchLocal 是 hook 实例级 state 不跨实例，sidebar filter='active'
      //         的列表里压根没这条 archived session，emitPatch 也无效，必须 refresh。
      if (sessionId && session?.status === 'archived') {
        if (deferredSkill) {
          await sessionService.setStatus(sessionId, 'active', remoteDeviceId
            ? { kind: 'device-link', deviceId: remoteDeviceId } : { kind: 'local' });
          emitRefresh();
        }
        setServerSession((prev) => (prev ? { ...prev, status: 'active' } : prev));
        patchLocalSession(sessionId, { status: 'active' });
        if (!deferredSkill) sessionService
          .setStatus(sessionId, 'active')
          .then(() => emitRefresh())
          .catch((err) => {
            log.error('[auto-unarchive on send]', err);
            // 不回滚 message 已在路上；下次 refresh 由服务端真值兜底
          });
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

      // 上一轮已经结束、用户发下一条消息：供应商组里另一个账号的配额明显更该先用时，问用户要不要换过去
      // (provider-groups.md §6.2「任务进行中换号」)。只记下用户的选择，这条消息无论换不换都照常发出。
      let recordRebalance: ((clientId: string) => Promise<void>) | undefined;
      if (deliveryMode !== 'steer' && sessionId && !isRunningRef.current) {
        recordRebalance = await offerSessionRebalance({
          sessionId,
          ...(remoteDeviceId ? { hostDeviceId: remoteDeviceId } : {}),
          confirm: confirmRebalance,
          t,
        });
      }

      // ④ Execute send — effort + permissionMode came straight from ChatInput (fresh value)
      let rebalanceClientId: string | undefined;
      // 伙伴私聊引用回复:点发送时的待发引用随这条消息一起落库,送出后从输入框上方撤下。
      const replyQuote = botChatIdentity && !opts?.independent ? getPendingBotReplyQuote(sessionId) : null;
      const callerBeforeEnqueue = opts?.beforeEnqueue;
      const sendOptions = {
        ...(replyQuote ? { replyQuote } : {}),
        // 顺序:供应商检查 → 调用方钩子 → 记录换号选择(只有确定发出才记)。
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
        ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
        ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
        ...(opts?.slashCommandRanges !== undefined
          ? { slashCommandRanges: opts.slashCommandRanges }
          : {}),
        ...(opts?.onRemoteOptimisticFailure
          ? { onRemoteOptimisticFailure: opts.onRemoteOptimisticFailure }
          : {}),
        ...(opts?.onDeferredAccepted ? { onDeferredAccepted: opts.onDeferredAccepted } : {}),
        // 输入框在返回 false 时会原样恢复草稿:标注烧录失败可安全中止(见 SendMessageOpts)。
        ...(opts?.annotationBurnFailure
          ? { annotationBurnFailure: opts.annotationBurnFailure }
          : {}),
        ...(opts?.firstMessageIdentity
          ? { firstMessageIdentity: opts.firstMessageIdentity }
          : {}),
      };
      if (deliveryMode === 'steer') {
        const followStartGeneration = readSendFollowCancelGeneration(sessionId);
        if (sessionId) requestFollowLatest(sessionId, followStartGeneration);
        const accepted = await steerMessage(
          message,
          model,
          effort,
          permissionMode,
          session.workingDir,
          files,
          mentions,
          sendOptions,
        );
        if (accepted && sessionId && replyQuote) clearSentBotReplyQuote(sessionId, replyQuote);
        if (accepted && sessionId) {
          void dispatchDeferredUiAssignment(sessionId, undefined).catch((err) => {
            log.error('recover deferred Worker assignment after user message failed', err);
            toast.error(t('newChat.collaboration.assignmentFailed'));
          });
        }
        return accepted;
      }
      const followStartGeneration = readSendFollowCancelGeneration(sessionId);
      if (sessionId) requestFollowLatest(sessionId, followStartGeneration);
      const accepted = await sendMessage(
        message,
        model,
        effort,
        permissionMode,
        session.workingDir,
        files,
        mentions,
        sendOptions,
      );
      if (accepted && sessionId && replyQuote) clearSentBotReplyQuote(sessionId, replyQuote);
      if (accepted && sessionId) {
        void dispatchDeferredUiAssignment(sessionId, undefined).catch((err) => {
          log.error('recover deferred Worker assignment after user message failed', err);
          toast.error(t('newChat.collaboration.assignmentFailed'));
        });
      }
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
      patchLocalSession,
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
      confirmRebalance,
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

  const voiceSurfaceAvailable = Boolean(
    sessionId &&
    (!botChatIdentity || !botChatIdentity.deviceId) &&
    !remoteDeviceId &&
    !session?.remoteHostId &&
    !readOnly &&
    ownsRoute &&
    viewVisible,
  );
  const voiceModeAvailable = voiceSurfaceAvailable && !companionSettingsOpen;
  const voiceModeBlocked = Boolean(pendingPermission || pendingPlanReview
    || pendingPluginSetup || pendingIssueConfirm || pendingRenameSessionsConfirm
    || pendingGhostGrantConfirm || pendingRemoteDesktopConfirmation || pendingInputHandoff || sessionBinding.attached || sessionBinding.unavailable
    || remoteHandoffPreparing || cindyMakeInputLocked || effectiveQueuePaused);
  // The host reads these live through the composer slot, so a pause cannot be undone by Resume.
  const voicePageBlocked = remoteHandoffPreparing || cindyMakeInputLocked;
  // A settings drawer or a secondary window can cover the card: then it takes no spoken answer.
  const voiceQuestionVisible = voiceSurfaceAvailable && !voiceModeBlocked && !companionSettingsOpen && !isSecondaryWindow();
  const messageReadAloud = useMessageReadAloud({
    botId: botChatIdentity?.id,
    sessionId: sessionId ?? '',
    enabled: voiceModeAvailable && Boolean(botChatIdentity || session?.status === 'active'),
    voiceModeOpen: voiceCall.open,
  });
  const sessionVoiceTargetName = session?.title?.trim() || 'Cindy';
  const sessionVoiceProjectName =
    !botChatIdentity && session?.workspaceKind !== 'dialogue'
      ? (session?.projectDir || session?.workingDir || '').split(/[\\/]/).filter(Boolean).pop()
      : undefined;
  const voiceEntryRef = useRef({
    sessionId,
    available: voiceModeAvailable,
    bot: botChatIdentity,
    taskName: sessionVoiceTargetName,
    projectName: sessionVoiceProjectName,
  });
  voiceEntryRef.current = {
    sessionId,
    available: voiceModeAvailable,
    bot: botChatIdentity,
    taskName: sessionVoiceTargetName,
    projectName: sessionVoiceProjectName,
  };
  const startVoiceMode = useCallback(() => {
    const target = sessionId;
    const entry = () => voiceEntryRef.current;
    const isCurrent = () => entry().sessionId === target && entry().available;
    // Release message playback before the host starts its exclusive voice lease.
    void messageReadAloud.stopForVoiceMode().then(async (current) => {
      const { bot, taskName, projectName } = entry();
      if (!current || !isCurrent() || !target) return;
      const voice = window.electronAPI.voiceConversation;
      // Missing configuration opens settings here, not in a possibly hidden main window.
      const configured = await readVoiceCallConfiguration(voice, bot?.id).then(
        ({ selection }) => Boolean(selection),
        // The host re-reads these and reports a failed read on the toolbar.
        () => true,
      );
      if (!isCurrent()) return;
      if (!configured) {
        openVoiceSettings();
        return;
      }
      const callTarget = bot
        ? {
            id: bot.id,
            name: bot.name,
            templateId: bot.templateId,
            avatar: bot.avatar,
            avatarColor: bot.avatarColor,
          }
        : {
            id: '',
            kind: 'session' as const,
            name: taskName,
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

  const handleStopSession = useCallback(() => {
    if (remoteSessionUnavailable) {
      toast.warning(t('ccAgent.remoteSession.actionsUnavailable'));
      return;
    }
    stopSession();
  }, [remoteSessionUnavailable, stopSession, t]);

  // ── Context ring click → confirm → silent compact ──
  // 仅 Claude 会话开放(codex 协议没有手动 compact 入口,见 codex/translator.ts
  // contextCompaction 注释)。确认后走 main 侧 silent compact intent:不插入用户
  // `/compact` 气泡,只等待 SDK 的 compact_boundary 事件渲染分割线。
  // /issue → 向当前会话注入整理指令,由 agent 对话式收集细节后调 submit_github_issue
  // 工具提交(提交前 main 弹确认卡片)。独立于上面的 desktop 命令 effect:它依赖
  // handleSend(声明在前一个 effect 之后),且守卫更严 —— 必须精确命中本视图的
  // sessionId,防止多视图(orca split / 多窗口)同时挂载时重复发送。
  useEffect(() => {
    if (!window.electronAPI?.maker?.onDesktopCommandTriggered) return;
    const unsub = window.electronAPI.maker.onDesktopCommandTriggered((payload) => {
      if (readOnly) return;
      if (payload.command !== 'issue') return;
      if (!payload.sessionId || payload.sessionId !== sessionId || !session) return;
      const details = payload.args?.trim()
        ? t('issueAgent.command.detailsPrefix', { details: payload.args.trim() })
        : '';
      // 取回该 /issue 命令 dispatch 前 snapshot 的 composer 附件,连同整理指令一起
      // 发给 agent(取用即清,避免污染下一次 /issue)。见 pendingIssueFilesRef 定义处。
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
  // 防双击重入:ConfirmDialogProvider 是队列语义,弹窗 mount 前的连续点击会入队
  // 多个 confirm,逐个确认就会发多次 compact 请求。锁按 sessionId 隔离:A 的长请求不
  // 阻塞切换后的 B，A 的迟到 finally 也不能清掉 B 的锁。
  const compactRequestGuardRef = useRef<SessionScopedRequestGuard | null>(null);
  if (!compactRequestGuardRef.current) {
    compactRequestGuardRef.current = createSessionScopedRequestGuard();
  }
  const compactRequestGuard = compactRequestGuardRef.current;
  // commit 阶段切换当前会话:中断 render 不应提前作废旧视图请求；layout effect 又早于用户
  // 交互与异步回调。setup 也要重写 sessionId，确保 React StrictMode 的 setup→cleanup→setup
  // 重放后不会停在 null。
  useLayoutEffect(() => {
    const committedSessionId = sessionId ?? null;
    compactRequestGuard.setCurrentSession(committedSessionId);
    return () => {
      // session 变更 / 路由离开 / 登出后旧请求的确认结果与迟到响应立即失效。
      if (committedSessionId && compactRequestGuard.isCurrent(committedSessionId)) {
        compactRequestGuard.setCurrentSession(null);
      }
    };
  }, [compactRequestGuard, sessionId]);
  const handleCompactRequest = useCallback(async () => {
    const sourceSession = session;
    if (!sourceSession) return;
    // 必须在第一个 await 前捕获 scope/channel。确认框打开期间路由切换时，旧闭包不得
    // 从可变 ref 读取到新 sessionId 后把旧请求误认成当前请求。
    const sourceSessionId = sourceSession.id;
    const sourceCompactChannel = compactChannel;
    // 无通道(Codex 等)不弹确认框;workingDir 只对 claude-input 是硬前提——
    // compact-session(pi 原生压缩)不依赖 workingDir,不能被它挡掉(copilot review)。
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
          remoteDeviceId,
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
      // 代校验:sessionId 当前 + 请求代一致——切走再切回(换代)后旧请求不再生效
      // (greptile P1:否则旧确认结果/迟到 toast 会在重新进入的视图里弹)。
      if (!ok || !compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
      // 确认框打开期间，同一会话可能已在其它窗口 / 远程控制器被切换 agent(sessionId
      // 不变):捕获的 sourceCompactChannel 已过期。必须读**最新** channel —— 从
      // compactChannelRef.current 取(useCallback 闭包固定捕获旧值,重新 render 也不影响
      // 正在 await 的旧 async 函数;ref 每次 render 同步,这里拿到的是切换后的通道)。
      // 否则 Pi→Claude 会静默 null、Claude→Pi 会误走 claude 专用通道(codex P1 / greptile)。
      const channelNow = compactChannelRef.current;
      if (channelNow === null) return;
      // 确认框期间 turn 可能已从其它窗口 / 远程启动:render 时的 isRunning 守卫已失效,
      // 重读最新 running——活跃 turn 的 pi 会拒绝压缩,直接放弃,避免 confirm 后吃
      // rejection toast(codex P2)。claude-input 保留旧行为。
      if (channelNow === 'compact-session' && isRunningRef.current) return;
      if (channelNow === 'compact-session') {
        // capability-aware 通道(pi 原生 compact):本地 IPC / device-link 隧道均可路由。
        // 用粘滞归属(makerApiForSticky)——relay 瞬时重连清空 origin 的窗口内仍隧道到
        // 被控端,不退回控制端本机(本机无该 live 会话,固定调本机必 null 静默失败,
        // greptile P1)。claude-code 分支继续走 inputCoordinator,不在此通道内。
        // pi 原生压缩不依赖 workingDir,这里不再校验(copilot review)。
        const maker = makerApiForSticky(sourceSessionId);
        try {
          const result = await maker.compactSession(sourceSessionId);
          // 在途期间切换会话 / 登出 / 切回(换代):旧响应不得在当前视图弹 toast。
          if (!compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
          if (result?.noop) {
            // 良性:上下文太小,无可压缩内容。信息性提示,不是失败。
            toast.info(t('ccAgent.sidebar.sessionMenu.compactNothing'));
          } else if (result) {
            toast.success(t('ccAgent.sidebar.sessionMenu.compactSuccess'));
          } else {
            // Older device-link hosts may still return null for an unavailable handle.
            toast.warning(t('ccAgent.sidebar.sessionMenu.compactFailed'));
          }
        } catch (err) {
          if (!compactRequestGuard.isCurrent(sourceSessionId, begun.epoch)) return;
          // 失败给可理解提示,不泄漏裸 IPC 错误。
          log.warn('context ring compact-session failed', err);
          toast.warning(t(extractIpcError(err)?.code === 'NOT_FOUND'
            ? 'ccAgent.sidebar.sessionMenu.compactResumeFirst'
            : 'ccAgent.sidebar.sessionMenu.compactFailed'));
        }
        return;
      }
      // 真实 Claude Code:输入协调器的 maker:input:compact(旧行为不变)。
      if (channelNow !== 'claude-input') return;
      // 参数必须用**最新** session 快照(与 channel 同源):同会话切换 agent 后
      // model/effort/permissionMode/workingDir 已变化,旧快照会按错误配置执行压缩,
      // 且旧快照 workingDir 缺失时会在用户确认后静默放弃(greptile P1 / codex P2)。
      const sessionNow = sessionRef.current;
      if (!sessionNow?.workingDir) return; // claude 通道硬前提:输入协调器需要工作目录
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
    providers,
    remoteDeviceId,
    session,
    t,
  ]);

  const handleBeforeVoiceInputStart = useCallback(async () => {
    if (cindyMakeInputLocked) return false;
    const { proceed } = await vendorAuthGate.checkAndConfirm('codex', { purpose: 'voice-input' });
    return proceed;
  }, [vendorAuthGate, cindyMakeInputLocked]);

  // M32: Retry — ErrorBanner 的 retryText 现在只是兼容展示值。真正的
  // recovery target 由 main coordinator 持有，避免把已发出的文本重新走普通
  // send 路径并排到队尾。
  // interrupted-turn-resume:main 判定失败 turn 已有 assistant 产出时,会用隐藏的
  // 规范化续跑指令(CONTINUE_AFTER_ERROR_PROMPT)替代重发原文;零产出仍重发原文。
  // 判定与文案都在 main(规则 9),renderer 只发意图。
  // Retry / silent-stop 继续都**不在这里 ack 红点**(PR #879 review P1):点击时就清点
  // 会在恢复失败(retry 被拒 / 续跑入队失败)时留下
  // 「横幅还在、红点没了」,而 live-only 的错误没有任何重算能把它恢复。
  // 成功路径已经有更可靠的收敛点:turn 真正跑起来 → store 清掉终止错误 →
  // useSessionRunningStatus 在 running 上升沿把 orphan 的 error 角标 explicit 清掉。
  // 失败路径则天然保留红点,与仍在展示的横幅一致。
  const getCurrentRecoveryClientId = useCallback((): string | null => {
    const rec = sessionId ? makerChatStore.getSnapshot(sessionId).inputRecovery : null;
    const raw = rec?.kind === 'active-turn'
      ? rec.item.clientId
      : rec?.kind === 'queue-head'
        ? rec.clientId
        : null;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }, [sessionId]);

  const handleRetry = useCallback((_retryText?: string, capturedRecoveryClientId?: string | null) => {
    if (isHistoryRecoveryPending()) return;
    const confirmedRecoveryClientId = (capturedRecoveryClientId !== undefined
      ? capturedRecoveryClientId
      : getCurrentRecoveryClientId()) ?? undefined;
    invalidateHistoryRecoveryNavigation();
    void rebuildClaudeSubscriptionSessionBeforeRetry(errorReason)
      .then(() => retryLastError(confirmedRecoveryClientId))
      .catch((error) => {
        log.warn('retryLastError failed', error);
      });
  }, [errorReason, getCurrentRecoveryClientId, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending, rebuildClaudeSubscriptionSessionBeforeRetry, retryLastError]);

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
        // runtime route 已先切换；若持久化失败就回滚，避免当前进程与 DB 对同一会话
        // 产生两个 provider 真源。确认后的原子重试已由 Main 持久化，不走此分支。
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
    continueAfterSilentStop();
  }, [continueAfterSilentStop]);

  const canContinueError = canContinueFailedTurn({
    error,
    retryText: errorRetryText,
    running: isAgentBusy || errorIsRecoverable || !!credentialSwitchWait || syntheticContinuationPending,
    hostCanContinue: errorCanContinue === true,
  });
  const handleContinueAfterError = useCallback(async () => {
    if (!sessionId || !canContinueError || isHistoryRecoveryPending()) return;
    invalidateHistoryRecoveryNavigation();
    await rebuildClaudeSubscriptionSessionBeforeRetry(errorReason);
    await makerChatStore.sendUiTrigger(sessionId, CONTINUE_AFTER_ERROR_PROMPT);
  }, [canContinueError, errorReason, invalidateHistoryRecoveryNavigation, isHistoryRecoveryPending,
    rebuildClaudeSubscriptionSessionBeforeRetry, sessionId]);

  // 点击 Cancel 关闭报错 banner 同样是处置(用户选择不管它了)。
  // 同步标读失败的定时 run 并等待 error 行 dismissed 落库后再重算告警，与尾部横幅一致。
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
      // 远程会话:新会话在被控端,先重拉该设备会话列表注册新 sessionId 再 navigate(否则 404)。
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

  // M35: Vendor fallback —— 仅修复未绑定 provider、且没有切换意图的历史行。
  // 回退到该 vendor 的默认模型。守的是「绕过模型选择器写入 session.model」的脏数据路径
  // (历史 DB 行 / 上古 model id),选择器主动选择的 happy path 由 provider 逻辑自己保证一致。
  //
  // 判定走 **live provider 目录(useProviders,按 agent 维度)**,与选择器同源 —— 不再走
  // maker-core 冻结快照(getModelsForVendor / getModelById)。后者把 cc/codex 压平 + first-wins
  // 去重、且不含自定义供应商,造成两类误判:
  //   - `gpt-5.4` 等两端同名 id 被 cc 抢走 → 在 codex 会话里误判跨 vendor;
  //   - 自定义(mimo 等)codex 模型冻结表里没有 → 误判非法 → reset 成 gpt(本次修复的 bug)。
  // 判定语义见 shouldFallbackVendorModel:仅当 model 明确属于另一 vendor 才回退;两端都不认识
  // (别名 / 脏数据 / 目录未加载的瞬间)一律不动,避免 load race 误杀。cc / codex 统一这一套。
  const sessionAgentKind = session?.agentKind;
  const sessionModel = session?.model;
  const sessionProviderId = session?.providerId;
  useEffect(() => {
    if (readOnly) return;
    if (!sessionAgentKind || !sessionModel || !sessionId) return;
    // 插件引擎任务的模型是引擎自己的取值，不在任何内置目录里：绝不按内置目录"纠正"成 Claude 默认模型。
    if (isPluginEngineKind(sessionAgentKind)) return;
    // device-link 远程会话:vendor↔model 一致性由被控端权威保证。控制端不能替它"纠正"——
    // 远程模型可能只存在于被控端(本地目录查不到 → 误判跨 vendor),且本地 DB 没有该会话行,
    // sessionService.update 会写错 / refreshServerSession 对远程是 no-op。直接跳过(规则:host 为准)。
    const agent = dbToMakerAgentKind(sessionAgentKind);
    if (!shouldFallbackVendorModel(providers, sessionModel, agent, {
      providerId: sessionProviderId,
      hasSwitchIntent: agentSwitchIntent != null,
      // Agent 在另一台电脑运行时模型同样以那台为准，本机不替它纠正。
      isRemote: Boolean(
        isRemoteSession || remoteDeviceId || agentDeviceId || getSessionDeviceId(sessionId),
      ),
    })) return;
    // 用三值化后的 agent 映射选默认模型:Pi 会话必须回退到 Pi 目录默认,而不是被
    // `isCodex ? 'codex' : 'cc'` 误写成 CC 首选(可能是更贵的 Opus)(codex review)。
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

  // 远程协同交接被 app 关闭打断时的兜底:把上次没能发出去的正文回填到输入框。
  // 只回填、不自动补发(理由见 pendingFirstMessage 的「可恢复副本」注释)。
  // 内存里还有 pending 时不该走这里 —— 那是正常交接,由下面的消费逻辑负责。
  const handoffRestoredRef = useRef<string | null>(null);
  const restoreRecoverableHandoff = useCallback(
    (kind: RecoverableHandoffKind) => {
      if (!sessionId) return;
      const restoreKey = `${sessionId}:${kind}`;
      if (handoffRestoredRef.current === restoreKey) return;
      // 输入框已经有内容时不动它:用户自己敲的东西优先级永远高于恢复。
      // 此时**不取走**副本,留给下一次输入框为空时再回填 —— 宁可晚一点恢复,
      // 也不能为了恢复把用户正在写的东西覆盖掉。
      if (getComposerDraftPresence(sessionId)) return;
      const payload = takeRecoverableHandoffPayload(sessionId, kind);
      if (payload === null) return;
      handoffRestoredRef.current = restoreKey;
      // 非 silent:挂载中的 ChatInput 要靠这次 notify 把正文 setContent 进编辑器
      // (与 rewind / fork 预填同一条既有通道)。
      saveComposerDraft(sessionId, {
        text: plainTextToTiptapDoc(payload.text),
        attachments: [],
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

  // delayed-create:device-link 远程草稿的协同 / 斜杠命令首条,以及本机斜杠命令首条(含 Pi 空白
  // 前缀),把内容登记在 pending 里,等 session 完全 hydrate 后再由 maybeDispatchDesktopSlashCommand /
  // sendMessage 消费。本机与远程的普通文本已在草稿路由发出。一次性消费 + ref guard,防
  // StrictMode 双 mount / 重渲染时重复发送。
  const pendingConsumedRef = useRef(false);
  useEffect(() => {
    if (awaitingCreation || creationPreview?.dispatching || !sessionId || !historyLoaded || !session) return;
    const workingDir = session.workingDir;
    if (!workingDir) return;
    if (pendingConsumedRef.current) return;
    const pending = consumePending(sessionId);
    if (!pending) {
      // 内存里没有 pending:可能本来就没有,也可能上次协同等待期间 app 被关掉了。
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
    void (async () => {
      let sentFirstMessage = false;
      let deferredUiAssignment = pending.deferredUiAssignment;
      // device-link 草稿开了协同:先把协同开起来,再发首轮 —— 否则 Lead 的第一个 turn
      // 拿不到 cindy_orca 工具。等待放在这里而不是 draft route,是为了不让「对端会话已
      // 建好、用户输入还只在内存里」的窗口跟着一次可能 30s 的隧道往返一起变长(见
      // remoteCollabHandoff 文件头)。开不起来时如实提示并照单会话继续。
      // 副本已在草稿路由登记 pending 的同一刻落下(见那里的注释),这里不再重复落 ——
      // 落在这里等于要求 effect 先跑起来,而这条 effect 要等 historyLoaded。
      //
      // 锁要覆盖**整条交接**(消费 pending → 首轮发出),不能只包住开协同那段 await:
      // 解锁后到 sendMessage 之间还有一次 await(命令派发),那个窗口里用户补发的消息
      // 会抢在草稿提交的首条之前。远程交接才上锁 —— 本机交接没有远程等待。
      const holdComposer = !!pending.remoteCollab;
      if (holdComposer) setRemoteHandoffPreparing(true);
      const restoreBuiltInHandoff = async () => {
        if (!pending.builtInSkillIntent || !isDataOwnerGenerationCurrent(handoffOwner)) return;
        restoreRemoteOptimisticDraft(sessionId, {
          clientId: `pending-built-in:${pending.createdAt}`,
          text: plainTextToTiptapDoc(pending.text),
          builtInSkillIntent: pending.builtInSkillIntent,
          attachments: pending.files ?? [],
          browserComments: [],
        });
        await deliverRecoverableHandoff(sessionId, () => true);
      };
      try {
        if (pending.remoteCollab) {
          const remoteCollab = await consumePendingRemoteCollab(pending.remoteCollab, {
            leadSessionId: sessionId,
            logTag: 'pending first message',
            onFailed: (err) =>
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  remoteDevice: true,
                  continueAsSingleSession: true,
                }),
              ),
            onAssignmentUnconfirmed: () => toast.error(t('newChat.collaboration.assignmentFailed')),
          });
          if (remoteCollab.ok) {
            deferredUiAssignment = remoteCollab.deferredUiAssignment;
            void sessionsStore.forceRefresh('active');
            void revealOrcaWorkersTab(sessionId).catch((revealErr) => {
              log.warn('revealOrcaWorkersTab after pending collab failed', revealErr);
            });
          }
        }
        // 三处交接统一走 deliverRecoverableHandoff:交付成功才丢副本,
        // resolve false / 抛错都保留(见该函数注释)。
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
          if (!slashDispatch.accepted) {
            // NewMaker 已把源草稿移交并清空；Main 没受理 `/review` 时，把正文和附件
            // 一起放回新会话输入框。复用失败发送的 FIFO 恢复器，避免覆盖用户在
            // IPC 等待期间已经输入的新内容。恢复成功后 composer/draft 已成为新的
            // 可靠归宿，旧交接副本必须消费，避免下次空输入框再次恢复过期命令。
            restoreRemoteOptimisticDraft(sessionId, {
              clientId: `pending-review:${pending.createdAt}`,
              text: plainTextToTiptapDoc(pending.text),
              builtInSkillIntent: pending.builtInSkillIntent,
              attachments: pending.files ?? [],
              browserComments: [],
            });
          }
          await deliverRecoverableHandoff(sessionId, () => true);
          if (slashDispatch.accepted) {
            void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment, {
              // Desktop slash commands are consumed by their own handlers and intentionally do
              // not create a normal Lead user-history row. The command's accepted result is the
              // ordering boundary for the independent Worker assignment.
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
        // 必须 await:sendMessage 在设备离线 / 访问被撤销 / 远端 enqueue 拒绝时不抛错,
        // 而是 resolve false —— 不等它就丢副本,正文会从界面和磁盘上一起消失(codex P1)。
        const followStartGeneration = readSendFollowCancelGeneration(sessionId);
        requestFollowLatest(sessionId, followStartGeneration);
        const delivered = await deliverRecoverableHandoff(sessionId, () =>
          sendMessage(
            pendingText,
            session.model,
            session.effort as Effort,
            session.permissionMode as PermissionMode,
            workingDir,
            pending.files,
            pending.mentions,
            creationPreview || pending.vendorOptions ||
              pending.quotesEncoded ||
              pendingAgentReferences?.length ||
              pendingPastedTextRanges?.length ||
              pendingSlashCommandRanges !== undefined
              ? {
                  ...(creationPreview ? { firstMessageIdentity: { clientId: creationPreview.message.clientId, createdAt: creationPreview.row.createdAt } } : {}),
                  ...(pending.vendorOptions ? { vendorOptions: pending.vendorOptions } : {}),
                  ...(pending.quotesEncoded ? { quotesEncoded: true } : {}),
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
          void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch((err) => {
            log.error('deferred Worker assignment after first message failed', err);
            toast.error(t('newChat.collaboration.assignmentFailed'));
          });
        } else {
          await restoreBuiltInHandoff();
          if (deferredUiAssignment) toast.error(t('newChat.collaboration.assignmentFailed'));
        }
      } catch (err) {
        await restoreBuiltInHandoff();
        throw err;
      } finally {
        if (holdComposer) setRemoteHandoffPreparing(false);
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
    awaitingCreation, creationPreview, historyLoaded,
    maybeDispatchDesktopSlashCommand,
    restoreRecoverableHandoff,
    requestFollowLatest,
    sendMessage,
    session,
    sessionId,
  ]);

  // 远程草稿「新建目标」交接:draft route 只建会话 + 登记 pendingGoal,goal 首轮
  // 在这里起(机制说明见 pendingFirstMessage.ts)。视图引擎的 subscribeHeavy 是
  // fire-and-forget,mount ≠ 被控端已注册订阅 —— 消费前再显式 await 一次
  // deviceLink.subscribe(session:<id>)拿注册 ack(refcount 按 windowId 记集合,
  // 同窗口重复 subscribe 幂等且「总是转发」,await 到 resolve 即被控端登记完成;
  // 不配对 unsubscribe —— 订阅生命周期归视图引擎,拆多了会把它的订阅一起退掉),
  // 之后才起 goal 首轮,首条 maker:event/status 推送必有订阅者(Codex review #548 ×2)。
  // goalApiFor 按会话来源路由,本机会话无订阅语义直接 setGoal。
  const pendingGoalConsumedRef = useRef(false);
  useEffect(() => {
    if (!sessionId || !historyLoaded) return;
    if (pendingGoalConsumedRef.current) return;
    const pendingGoal = consumePendingGoal(sessionId);
    if (!pendingGoal) {
      // 与首条消息同款兜底:上次目标没起成(app 被关 / setGoal 失败)时把目标正文捞回来。
      restoreRecoverableHandoff('goal');
      return;
    }
    pendingGoalConsumedRef.current = true;
    void (async () => {
      let deferredUiAssignment: DeferredUiAssignment | undefined;
      // 锁必须覆盖**从消费 pendingGoal 到 setGoal 结束**的全程,不能只包住开协同那段:
      // 前面的 subscribe 与后面的 setGoal 同样是隧道 invoke、同样可能走到 30s 超时,
      // 锁在它们之外的话,这两个窗口里用户补发的消息会抢在目标首轮之前跑
      // (codex P2 第四轮)。pendingGoal 只有远程草稿会登记,所以无条件上锁。
      setRemoteHandoffPreparing(true);
      const deviceId = getStickySessionDeviceId(sessionId);
      const goalSubscription = deviceId
        ? createRemoteSessionSubscription(deviceId, sessionId)
        : null;
      try {
        // 归属必须走**粘滞**解析:relay 瞬断会 clear 掉 remoteProjectsStore 的注册表,
        // 非粘滞版此刻返回 undefined → 跳过订阅;而下面的 goalApiFor 走的是粘滞归属,
        // setGoal 照样发到被控端 —— 于是目标首轮的 maker:event/status 推送落在
        // 没有订阅者的窗口里(greptile P1)。这里用托管租约复用并确认 ACK,
        // 结束后在 finally 释放:视图仍在时由 useRemoteSessionSync 继续持有,
        // 若用户中途离开则自动退订,不再永久泄漏 session:<id>。
        if (goalSubscription) {
          await goalSubscription.subscribe({ reuse: true });
        }
        // 与首条消息同款:目标首轮同样要排在协同之后(见上方 pending 消费的注释)。
        if (pendingGoal.remoteCollab) {
          const remoteCollab = await consumePendingRemoteCollab(pendingGoal.remoteCollab, {
            leadSessionId: sessionId,
            logTag: 'pending goal',
            onFailed: (err) =>
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  remoteDevice: true,
                  continueAsSingleSession: true,
                }),
              ),
            onAssignmentUnconfirmed: () => toast.error(t('newChat.collaboration.assignmentFailed')),
          });
          if (remoteCollab.ok) {
            deferredUiAssignment = remoteCollab.deferredUiAssignment;
            void sessionsStore.forceRefresh('active');
            void revealOrcaWorkersTab(sessionId).catch((revealErr) => {
              log.warn('revealOrcaWorkersTab after pending goal collab failed', revealErr);
            });
          }
        }
        // 与首条消息同一条路:交付成功才丢副本。setGoal 失败会抛错,
        // deliver 里 forget 根本执行不到,副本自然保留 —— 目标正文是用户敲的,
        // 留着下次进本会话回填,比只弹一句"失败"更有用。
        const delivered = await deliverRecoverableHandoff(sessionId, async () => {
          await goalApiFor(sessionId).setGoal({
            sessionId,
            objective: pendingGoal.objective,
            limits: pendingGoal.limits,
          });
          return true;
        });
        if (delivered) {
          void dispatchDeferredUiAssignment(sessionId, deferredUiAssignment).catch((err) => {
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
        setRemoteHandoffPreparing(false);
        goalSubscription?.release();
      }
    })();
  }, [historyLoaded, restoreRecoverableHandoff, sessionId, t]);

  // learn 状态卡恢复:卡片是 ephemeral(不落库),app 重启后从 learn:list-runs
  // 把仍活跃(进行中 / 待审查)且与本会话相关的 run 重新插卡。注意 makerChatStore
  // 是模块级常驻的 —— 本视图卸载重挂(切去 SkillHub 再回来)时旧卡仍在 store 里,
  // 去重由 insertSystemCard 的 learn/runId 幂等保证。启动期 learn-host 可能尚未
  // 就绪(ready=false)—— 有界重试而非视为"无 run",否则空响应会永久抑制恢复
  // (Codex review 修正)。
  const learnCardsRestoredRef = useRef<string | null>(null);
  // guard key 带上归属设备:远程会话在 origin 注入前跑过一次(路由到本机、天然查不到
  // run)不该永久抑制恢复 —— 注入后 key 变化重跑,按被控端 learn-host 再对账一次。
  const learnRestoreKey = sessionId ? `${sessionId}:${remoteDeviceId ?? ''}` : null;
  useEffect(() => {
    if (!sessionId || !historyLoaded || !learnRestoreKey) return;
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
  }, [historyLoaded, insertSystemCard, sessionId, learnRestoreKey]);

  // Agent Skill 路径由首个属于本会话的状态事件插入卡片；Desktop 回退路径也会
  // 用 learnRunId 幂等补卡。提案就绪 / 每轮修订刷新时再把卡片移到消息流末尾，
  // 避免蒸馏长输出把「查看提案」入口留在顶部。
  useEffect(() => {
    if (!sessionId) return;
    // subscribeLearnEvents:本机走 learn:event IPC;device-link 远程会话经
    // onRemotePush 消费被控端转发的同名事件(learnTransport 内路由)。
    const off = subscribeLearnEvents(sessionId, (payload) => {
      if (payload.type !== 'state-changed') return;
      if (payload.run.sessionId !== sessionId && payload.run.originSessionId !== sessionId) return;
      insertSystemCard('learn', { runId: payload.run.runId });
      if (payload.run.status === 'awaiting-review') {
        makerChatStore.moveLearnCardToEnd(sessionId, payload.run.runId);
      }
    });
    return off;
  }, [insertSystemCard, sessionId]);

  // session 切换时 reset consumed guard(切到别的 session 后再回来,理论上 pending
  // 已被消费过、Map 也清掉了,但 ref 复用一份是为了 guard 可重入)。
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId 是会话切换重置触发器。
  useEffect(() => {
    pendingConsumedRef.current = false;
    pendingGoalConsumedRef.current = false;
  }, [sessionId]);

  // ── Single layout: ChatView ──
  // 之前还有一条"空 session → NewChatView (logo + 居中输入框)"分支(由
  // isFirstMessage && historyLoaded && !hasMessages 触发), 2026-05 已移除:
  //   - 实际命中场景几乎只有 draft route 跳转过程中 setPending → navigate → mount
  //     这一两帧的闪烁,反而成了 UX 噪音(用户看到"tabs → 没 tabs → 消息流"的三段)
  //   - worktree 创建入口已经收敛到 NewMakerDraftRoute (/cc-agent/new),session 内
  //     原本由 WorktreeChipsRow 提供的"在空 session 上开 worktree"路径几乎没人走
  //   - /clear 之后留在空 ChatView 已经在用,体验没问题,本来就跟"空 session"等价
  // 现在所有空消息流/有消息流都走同一套布局(全高 scroll container + sticky bottom
  // overlay),自然消除 view 翻转带来的 layout shift。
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
  const workingDirChipContent = (
    <>
      <Monitor size={12} className="shrink-0 text-[var(--workingdir-icon)]" />
      {/* Dialogue-mode workdir basename is a UUID; render as
          "<dialogueLabel> <first-8-chars>" so the chip carries
          semantic meaning while keeping inter-session distinguishability.
          Full path stays in the hover tip.
          Worktree-mode: 官方与识别出的非官方都走 repo (worktree) 两段式,
          例如 "cindy (steady-goodall)"。完整路径仍在 hover tip 里。 */}
      <span className="block min-w-0 truncate text-12 font-medium leading-none text-[var(--workingdir-text)]">
        {workingDirLabel}
      </span>
    </>
  );

  // ── 分享为图片:选择模式 ──
  // 底部操作条与 ChatInput 互斥(挑消息时不该还能发消息),所以状态在这里读一次,
  // 供下方输入区的 ternary 链分流。
  const shareSelectionActive = useShareSelectionActive(sessionId);
  // 输入区被更高优先级的态占走(远程接管 / 会话准备中 / 任何 pending 交互)时,
  // 底部操作条会随之卸载 —— 那样用户就失去了退出选择模式的入口(Esc 监听在条上)。
  // 所以这些态一出现就主动退出:分享是轻量的一次性动作,重新点一次即可。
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
  // 切会话不保留选择态(分享没有跨会话恢复语义)。
  useEffect(() => {
    shareSelectionStore.exitIfNotSession(sessionId);
  }, [sessionId]);

  // MessageStream 提成变量:perf/session-switch 的 <Profiler> 是纯诊断,只在 DEV
  // 包裹(见下方渲染处),生产直接渲染此 el,不引入多余 Profiler fiber。
  const sideChatCreatedAt = session?.source === 'side-chat' || session?.sideChatPromoted ? session.createdAt : undefined;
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
  // Once the first message has landed on the real forked child and the pending
  // draft is empty, hand draft ownership back to the canonical sessionId so
  // quote-to-chat and drag-drop use the child's normal key on Turn 2+.
  const pendingDraftSettledRef = useRef(false);
  useEffect(() => {
    if (pendingDraftSettledRef.current) return;
    if (!draftKeyProp || !onPendingDraftSettled || awaitingCreation || !confirmedSessionId) return;
    if (deferredCreationSendRef.current) return;
    const hasSentUserMessage = sideChatMessages.some(m => m.role === 'user') || pendingQueue.length > 0;
    if (!hasSentUserMessage) return;
    if (getComposerDraftPresence(draftKeyProp)) return;
    pendingDraftSettledRef.current = true;
    onPendingDraftSettled();
  }, [awaitingCreation, confirmedSessionId, draftKeyProp, onPendingDraftSettled, pendingQueue.length, sideChatMessages]);
  const timelineMessages = useMemo(
    () => visibleVoiceCallMessages(sideChatMessages, activeVoiceCallId),
    [sideChatMessages, activeVoiceCallId],
  );
  // 伙伴私聊的引用回复与「回复对应的消息」(cindy-bots-runtime.md):气泡经稳定读取函数找原消息，
  // 流式输出不会让每个气泡跟着重渲染。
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
    // The turn's last loaded reply carries the marker, so it shows once per turn.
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
  // 停点下标必须与气泡的 index 同一投影(visible):气泡下标经过隐藏条目
  // (已回答的异步问题、后台唤醒)过滤,拿完整队列算会错位 —— 停点行认不出
  // 「继续发送」,菜单还把后面的行错标成暂停。
  const queueStopIndex = findStopIndex(visiblePendingQueue);
  const pendingQueueClientIds = useMemo(() => pendingQueue.map((entry) => entry.clientId), [pendingQueue]);
  const pendingAskSourceTarget = useMemo(() => {
    if (!pendingAskUser) return null;
    return findAskQuestionContextTarget(toAskQuestionContextMessages(timelineMessages), {
      persistId: pendingAskUser.persistId,
      requestId: pendingAskUser.requestId,
      questions: pendingAskUser.questions,
      isPending: true,
    });
  }, [pendingAskUser, timelineMessages]);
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
    return entry ? <PendingQueueBubble pluginUi={pluginUi} entry={entry} sessionId={sessionId} index={visibleIndex} count={visiblePendingQueue.length}
      stopIndex={queueStopIndex} onHold={setQueueHold} onReleaseHold={() => setQueueHold(null)}
      editingClientId={activeQueueComposerEdit?.clientId ?? null}
      steeringClientIds={steeringQueueClientIds} editLocks={queueEditLocks} interactionLocks={queueInteractionLocks}
      readOnly={readOnly || queueAbortPending}
      retainedUnsent={!!retained}
      simplifiedBotConversation={Boolean(botChatIdentity)} localSend={isLocalUserSend(entry.clientId)} onEdit={beginQueueComposerEdit}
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
  const recoveryPending = syntheticContinuationPending || !!activeReconnect?.recoveryAction;
  const showErrorTailBanner = !readOnly && !!errorTailMsg && !errorTailBannerHidden
    && !recoveryPending && !error && !credentialSwitchWait
    && !isStreaming && !agentStatus.isRunning && !!sessionId;
  const showLiveErrorBanner = !readOnly && !!error && !hasInlineOverloadRetry({
    error, errorReason, isRecoverable: errorIsRecoverable, messages, continuationTurnClientId,
  });
  const bannerErrorClientId = showLiveErrorBanner
    ? getLiveErrorMessageClientId({ error, errorPersistId, historyLoaded, messages, disposedErrorPersistId })
    : showErrorTailBanner ? errorTailMsg!.clientId : null;
  // 与尾部横幅同一组门控：只在任务空闲、没有其它错误或续跑占位时给关掉横幅的结尾失败留重试。
  const retryErrorClientId = !readOnly && !!sessionId && !!dismissedErrorTailMsg
    && dismissedErrorTailMsg.errorReason !== APP_EXIT_INTERRUPTED_REASON
    && errorTailBannerHiddenFor !== dismissedErrorTailMsg.clientId
    && !recoveryPending && !error && !credentialSwitchWait
    && !isStreaming && !agentStatus.isRunning
    ? dismissedErrorTailMsg.clientId
    : null;
  const reselectFailedModel = !readOnly && !remoteWritesBlocked && session?.source !== 'review'
    ? sharedTaskRecovery.openModelPicker : undefined;
  const queueNotices = <>
            {rejectedByCompanionHome && sessionId && !remoteDeviceId && !botChatIdentity && !readOnly
              ? <RejectedCompanionSessionBanner sessionId={sessionId} /> : null}
            {/* Error display.
              - agentKind 传到 ErrorBanner 让 codex 401 / Missing bearer 不仅在远端
                能 hide Retry (走 syncCodexAuth 引导), 本地 codex session 401 也能
                hide Retry + 显本地 fix 文案 (避免 retry 撞同样的 auth retry-loop)。
              - remoteHostId / deviceLinkDeviceId 始终标记真实执行端，避免控制端本机
                认证恢复入口误处理远端错误；SSH 同步按钮仍由 agentKind='codex' 单独门控。 */}
            {/* 凭证切换等待(非错误):消息保留在队首,挡路的本地 Codex 任务结束后
              main 自动重发;取消 = 删除队首消息。与下方 ErrorBanner 互斥渲染——
              等待态由 main 权威维护,error 为空。 */}
            {credentialSwitchWait && !error && (
              <CredentialSwitchWaitBanner
                sessionId={sessionId}
                blockedBySessionIds={credentialSwitchWait.blockedBySessionIds}
                onCancel={(() => {
                  // 取消目标 = 等待中的那条消息(clientId 绑定);老被控端缺省时回落队首。
                  const cancelId = credentialSwitchWait.clientId ?? pendingQueue[0]?.clientId;
                  return cancelId ? () => removeFromQueue(cancelId) : undefined;
                })()}
                style={{ width: '100%' }}
                className="py-1"
              />
            )}

            {/* error-tail-banner:会话尾部错误行的可操作提示 —— 互斥渲染
              (live error / 凭证等待优先);会话跑起来即隐藏。两种语义:
              - 中断标记行 → InterruptedTurnBanner(继续任务/忽略);
              - 普通失败行 → 直接复用 ErrorBanner(review P2):它已内置
                thread not found / 401 / invalid-encrypted 等不可重试错误的
                Retry 门控与恢复路径(同步登录态 / fork 剥离),此前的简化红条
                一律显示重试会把用户带进同样的失败循环。onRetry 忽略 retryText
                (typed token),发隐藏续跑指令;onCancel = dismiss 持久化。 */}
            {showErrorTailBanner && (errorTailKind === 'interrupted' ? (
                <InterruptedTurnBanner
                  onContinue={handleErrorTailContinue}
                  onDismiss={handleErrorTailDismiss}
                  style={{ width: '100%' }}
                />
              ) : (
                <ErrorTailErrorBanner
                  onReselectFailedModel={reselectFailedModel}
                  onChooseComputer={sharedTaskRecovery.askAgain}
                  errorText={errorTailText}
                  dismissOnEscape={viewVisible && ownsHardwareTaskActions}
                  errorReason={errorTailMsg?.errorReason}
                  errorCreatedAt={errorTailMsg?.createdAt}
                  reconnectHandoff={errorTailMsg?.reconnectHandoff}
                  toolLoop={errorTailMsg?.toolLoop}
                  outputLimit={errorTailMsg?.outputLimit}
                  onContinue={handleErrorTailContinue}
                  onDismiss={handleErrorTailDismiss}
                  onSilentStopContinue={handleSilentStopContinue}
                  agentKind={session?.agentKind}
                  remoteHostId={session?.remoteHostId ?? undefined}
                  deviceLinkDeviceId={remoteDeviceId}
                agentDeviceId={session?.agentDeviceId}
                  modelId={session?.model}
                  providerId={session?.providerId}
                  sessionSource={session?.source}
                  onViewBalance={canAccessBilling ? handleViewBalance : undefined}
                  errorSourceProviderId={errorTailMsg?.errorProviderId ?? null}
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

            {/* interrupted-turn-resume(简化版):session 双时间戳驱动的中断提示。
              历史中断行(上方 errorTailMsg 判定)优先;互斥条件与 error-tail 同款。 */}
            {!readOnly &&
              !errorTailMsg &&
              interruptedFromSession &&
              !recoveryPending &&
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

            {/* 只隐藏已有同一错误活动行的过载重试；认证、额度等操作入口照常保留。 */}
            {showLiveErrorBanner && (
              <ErrorBanner
                onReselectFailedModel={reselectFailedModel}
                onChooseComputer={sharedTaskRecovery.askAgain}
                error={error}
                dismissOnEscape={viewVisible && ownsHardwareTaskActions}
                errorReason={errorReason}
                reconnectHandoff={reconnectHandoff}
                toolLoop={toolLoop}
                outputLimit={outputLimit}
                isRecoverable={errorIsRecoverable}
                retryText={errorRetryText}
                queuedSendRecovery={queueHeadRetry && !remoteDeviceId}
                onRetry={handleRetry}
                getRecoveryClientId={getCurrentRecoveryClientId}
                onContinueAfterError={canContinueError ? handleContinueAfterError : undefined}
                onSilentStopContinue={handleSilentStopContinue}
                usageLimitWait={usageLimitWait}
                networkRecoveryWait={networkRecoveryWait}
                onCancelUsageLimitWait={cancelUsageLimitWait}
                usageLimitRecovery={usageLimitRecovery}
                modelGroupSwitch={modelGroupSwitch}
                onCancel={handleDismissError}
                agentKind={session?.agentKind}
                remoteHostId={session?.remoteHostId ?? undefined}
                deviceLinkDeviceId={remoteDeviceId}
                agentDeviceId={session?.agentDeviceId}
                modelId={session?.model}
                providerId={session?.providerId}
                sessionSource={session?.source}
                onSwitchToClaudeSubscription={
                  canSwitchToClaudeSubscription ? handleSwitchToClaudeSubscription : undefined
                }
                onViewBalance={canAccessBilling ? handleViewBalance : undefined}
                errorSourceProviderId={liveErrorSourceProviderId}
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
  // 侧聊在创建完成前先挂载在临时 draftKey 上,创建落地后 sessionId 切到真实子会话 ID。
  // 跨这次单向交接保持 SessionMessageStream 挂载不变,避免用户在乐观气泡里打开编辑框
  // 等待落库时因 key 变化被卸载而丢失编辑内容;后续若切换到其他会话仍按 sessionId 重挂。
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
  const providersContextValue = useMemo(() => ({ providers }), [providers]);
  const pendingMcpSetup = useMcpSetupRequest(sessionId ?? null, !remoteDeviceId && !readOnly);
  const [queueSteerRetainedSession, setQueueSteerRetainedSession] = useState<string | null>(null);
  const queueSteerAvailable = queueSteerEligibleCount >= 2 && visiblePendingQueue.filter(row => row.origin?.kind === 'session').length >= 2 && !readOnly && !remoteWritesBlocked && !steerUnsupported && !effectiveQueuePaused && !hasBlockingQueueLock && !queueAbortPending;
  const messageStreamEl = (
    <BotChatQuoteProvider value={botChatQuote}>
    <MessageReadAloudContext.Provider value={messageReadAloud.value}>
    <SessionMessageStream
      liveSessionId={confirmedSessionId}
      liveChatRealtime={chatRealtime}
      sideChatCreatedAt={sideChatCreatedAt}
      firstMessagePreview={firstMessagePreview}
      deferredCreationOptimisticMessage={deferredCreationSend?.optimisticMessage}
      pendingQueueLength={pendingQueue.length}
      pendingMessages={pendingMessages}
      renderPendingMessage={renderPendingMessage}
      header={messageStreamHeader}
      footer={<>
        {queueNotices}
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
        {sessionId && (queueSteerAvailable || queueSteerRetainedSession === sessionId) && (
          <QueueSteerAllButton key={sessionId} sessionId={sessionId} queue={visiblePendingQueue} available={queueSteerAvailable} permissionMode={session?.permissionMode} onRetain={(running) => setQueueSteerRetainedSession((current) => running ? sessionId : current === sessionId ? null : current)} />
        )}
        {steerUnsupported && visiblePendingQueue.length > 0 && agentStatus.isRunning && !effectiveQueuePaused && !queueAbortPending && (
          <div role="status" className="flex min-h-8 items-center py-2 text-12 text-[var(--text-secondary)]">
            {t('newChat.pendingQueue.steerUnsupportedNotice')}
          </div>
        )}
        {pendingMcpSetup ? <McpSetupPrompt key={pendingMcpSetup.requestId} request={pendingMcpSetup} teammate={!!botChatIdentity} /> : null}
      </>}
      key={JSON.stringify([rightSidebarDeviceLinkDeviceId ?? null, messageStreamKey])}
      sessionId={sessionId}
      quoteDraftKey={draftKeyProp ? composerDraftKey : undefined}
      sessionTitle={session?.title ?? null}
      // 透传 agentKind 让 UserMessage 能按 capabilities.fork / rewind 决定
      // 消息下方 Fork / Rewind icon 的显示 (Codex rewind=false → 隐藏)。
      agentKind={session?.agentKind}
      remoteHostId={session?.remoteHostId ?? null}
      ownerDeviceId={rightSidebarDeviceLinkDeviceId}
      errorProviderDirectory={providers}
      sessionSource={session?.source}
      canConfigureAutoReview={Boolean(session) && !readOnly && !remoteDeviceId && !session?.remoteHostId && !session?.agentDeviceId}
      readOnly={readOnly || remoteWritesBlocked}
      onDiagnoseError={canDiagnoseError ? handleDiagnoseError : undefined}
      // text-lightbox-trigger-extension F1/F2: cwd flows from session
      // owner down through MessageStream → AssistantMessage / UserMessage.
      // The spec guarantees `session.workingDir` is set; `?? ''` is purely
      // a TS-narrowing fallback, never expected to fire at runtime.
      workingDir={session?.workingDir ?? ''}
      // 伙伴对话:assistant 气泡挂 TA 的头像(普通任务传 null,渲染完全不变)。
      assistantAvatar={botAssistantAvatar}
      simplifiedBotConversation={Boolean(botChatIdentity)}
      botUnreadBoundaryAt={botChatIdentity ? botUnreadBoundaryAt : null}
      onBotReadThrough={viewVisible ? onBotReadThrough : undefined}
      messages={timelineMessages}
      activeErrorClientId={bannerErrorClientId}
      retryErrorClientId={retryErrorClientId}
      onRetryError={handleDismissedErrorRetry}
      activeVoiceCallId={activeVoiceCallId}
      historyVisibleAfter={sideChatCreatedAt ? new Date(sideChatCreatedAt).getTime() : undefined}
      onAskInSideChat={!readOnly && sessionId && !sideChatBlockedKey
        ? handleAskInSideChat : undefined}
      cindyMakeSessionId={session?.source === 'cindy-make' ? sessionId : undefined}
      cindyMakeCompletionInComposer={session?.source === 'cindy-make' && (remoteMakeCards.supported || (!remoteDeviceId && !readOnly && typeof window.electronAPI.cindyMakeTest === 'function'))}
      historyLoaded={historyLoaded || !!firstMessagePreview || awaitingSessionCreation || creationFailed}
      historyReadSource={historyReadSource}
      historyCleared={Boolean(session?.clearedAt)}
      taskUpdates={taskUpdates}
      subagentRunStatuses={subagentRunStatuses}
      isSessionStreaming={isStreaming || pluginEngineBackgroundWork}
      continuationTurnClientId={continuationTurnClientId}
      continuationInFlightProjectionCapability={continuationInFlightProjectionCapability}
      onLoadMore={loadOlderMessages}
      isLoadingMore={isLoadingMore}
      hasMoreMessages={hasMoreMessages}
      historyWindowHasIsland={historyWindowHasIsland}
      bottomPadding={overlayHeight}
      bottomCenterClearanceOffset={bottomCenterClearanceOffset}
      contentWidth={messageWidth}
      getContentWidth={getMessageWidth}
      focusMessageClientId={focusedMessageTarget?.clientId ?? null}
      focusMessageRequestId={focusedMessageTarget?.requestId ?? 0}
      onJumpToMessage={requestFocusMessage}
      pendingQueueClientIds={pendingQueueClientIds}
      forkOrigin={sideChatCreatedAt ? undefined : forkOrigin}
      onOpenForkOrigin={handleOpenForkOrigin}
      isLocalUserSend={isLocalUserSend}
      ownsHardwareScrollActions={ownsHardwareTaskActions}
      onInlinePlanVisibilityChange={handleInlinePlanVisibilityChange}
    />
    </MessageReadAloudContext.Provider>
    </BotChatQuoteProvider>
  );

  // Message-level controls (e.g. a Market teammate's starter buttons) send through this session's own path.
  const quickSend = useMemo<SessionQuickSend>(() => ({
    send: async (text, options) => {
      if (!session) return false;
      return (await handleSend(text, session.model, session.effort as Effort, session.permissionMode as PermissionMode, undefined, undefined, { ...options, ...(options?.literalText ? { slashCommandRanges: [] } : {}) })) !== false;
    },
    // Component buttons run plugin tools on the computer that runs this task.
    callPlugin: async (request) => {
      if (!session) return { ok: false, message: '' };
      if (!remoteDeviceId) return window.electronAPI.maker.answerPluginCall(session.id, request);
      try {
        return await window.electronAPI.deviceLink.invoke(remoteDeviceId, RICH_ANSWER_CALL_CHANNEL, [session.id, request]) as RichPluginCallResult;
      } catch (error) {
        // The computer running this task has an older Cindy without this channel.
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
        animated={isStreaming}
        streaming={isStreaming}
        width={inputWidth}
        inlinePlanVisibility={inlinePlanVisibility}
        taskHistoryMayBeIncomplete={!historyLoaded || hasMoreMessages || historyWindowHasIsland}
        visible={!(pendingPlanReview || pendingPermission || pendingAskUser || pendingPluginSetup ||
          pendingIssueConfirm || pendingRenameSessionsConfirm || pendingGhostGrantConfirm ||
          pendingRemoteDesktopConfirmation || pendingInputHandoff)}
        className="mb-0"
      />
    </>
  );

  const content = (
    // Layout: single scroll container (full height) + sticky input overlay at bottom.
    // FP-7: when the Plan Viewer is expanded/edit, the viewer needs to occupy
    // the full bottom region — we disable pointer-events-none on the overlay
    // in that case so the card catches scroll/click events without a wrapper
    // swap that would flash the layout.
    <>
      {/* 右栏在场声明：与上方 header 注册同一「主实例」判据。仅全屏聊天视图声明，
          内嵌实例不声明（否则会在 doc rail / 协同面板上误开右栏）。 */}
      {ownsRoute && !readOnly && setRightSidebarAvailable && (
        <RightSidebarAvailabilityRegistration declare={setRightSidebarAvailable} />
      )}
      {ownsRoute && !readOnly && sessionId && setRightSidebarSessionId && (
        <RightSidebarSessionIdRegistration
          sessionId={sessionId}
          // A local Pi task always offers the tab, as before. A task that is no
          // longer on Pi keeps offering it for exactly as long as its durable
          // runs exist — terminal ones included, matching what a Pi task shows
          // — and stops once cleanup has removed them. `undefined` while the
          // session is unresolved stays untouched: the shell reads that as
          // "not known yet", not as "unavailable".
          //
          // `remoteHostId` mirrors the capability gate rather than adding one:
          // `agents/pi` computes `remote` as `Boolean(opts.remoteHostId)` and
          // skips installing the durable Subagent extension and runner for such
          // a session, so an SSH-hosted Pi task can never produce a run. Without
          // this the harness alone opened a tab that stays empty forever and
          // whose controls address the *local* filesystem, not the remote host.
          // This is not SSH-hosted Subagent support — that needs the wire
          // protocol to own the run files end-to-end and is out of scope here;
          // this only stops advertising an entry the capability gate disabled.
          //
          // `subagentRunsPresent` is deliberately left ungated: device-link is
          // a supported path and discovers through `listRemote`, while an SSH
          // task has no deviceId (`remoteHostId` and `deviceLinkDeviceId` are
          // separate fields) so its local list is always empty and presence
          // always false — it cannot leak back in through this branch.
          subagentsAvailable={
            session
              ? (session.agentKind === 'pi' && !session.remoteHostId) || subagentRunsPresent
              : undefined
          }
          initialCollapsed={shouldFirstFrameRevealOrcaWorkers ? false : undefined}
          writeInitialCollapsedRecord={shouldFirstFrameRevealOrcaWorkers}
          declare={setRightSidebarSessionId}
        />
      )}
      {/* workdir 透 plugin ctx;remote session 一并携带 remoteHostId(文件浏览经
          main 路由到远端 file-service,不再推空串禁用)。session 还没解析时
          workingDir 为 undefined → 推空串走兜底,不阻塞渲染。 */}
      {ownsRoute && !readOnly && setRightSidebarWorkdir && (
        <RightSidebarWorkdirRegistration
          workdir={session?.workingDir ?? ''}
          remoteHostId={session?.remoteHostId ?? null}
          deviceLinkDeviceId={rightSidebarDeviceLinkDeviceId}
          declare={setRightSidebarWorkdir}
        />
      )}
      <section
        className="relative flex h-full w-full flex-col bg-content-area"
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
          // .cindy / .cshare 已被窗口级 capture 接管(装入 / 导入链路),
          // 只清理拖拽 UI 状态,不当附件消费。
          if (isGlobalDropIntercepted(e.nativeEvent)) return;
          if (
            consumeComposerMentionDrop(e.dataTransfer, {
              addFileMention: attachmentState.addFileMention,
              addFolderPath: attachmentState.addFolderPath,
            })
          ) {
            return;
          }
          // 意识面板拖来的产物(cindy-ghost:// 媒体地址,不带 files):落在聊天区
          // 任意位置都算数,与 ChatInput 自己的 onDrop 同一条引渡链路——
          // main 验归属后图片落图片附件、视频落路径引用的 file 附件(托盘可见)。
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
                /* ignore */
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
        {/* ContentHeader 注入：仅 ownsRoute 实例注册。普通路由仍由历史判据获得主权；
            SplitGroup 则把主权交给活动 pane，非活动 pane 不覆盖 header。 */}
        {ownsRoute && session ? (
          // 伙伴对话不是用户经营的任务:它拿的是「跟谁说话 + 进 TA 的设置」,
          // 不是重命名/置顶/归档/导出那一套任务菜单。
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

        {/* device-link 远程会话状态 banner:断链重连 / 被控离线 / 通路不稳定(degraded,弱网熔断)
          时提示 + 重新同步(以被控端为准重拉对账)。suspect-stall(链路在线但本轮久未更新且核实
          不到被控端)优先 —— 它可能在 connected 时触发,额外给「结束本轮」手动收尾。
          unstable 描述跨连接抖动,即使此刻 online 也要展示。connected / local 且无 stall 时不渲染。 */}
        {remoteSync.suspectStall ? (
          <RemoteSessionBanner
            status="suspect-stall"
            onResync={remoteSync.resync}
            onFinalize={remoteSync.forceFinalize}
          />
        ) : showRemoteConnectionNotice ? (
          <RemoteSessionBanner
            status={
              remoteLinkIssue?.kind === 'unstable'
                ? 'reconnecting'
                : remoteConn === 'host-offline'
                  ? 'host-offline'
                  : remoteConn === 'degraded'
                    ? 'degraded'
                    : 'reconnecting'
            }
            issue={remoteLinkIssue}
            onResync={remoteSync.resync}
          />
        ) : null}

        {/* 远程会话首屏:等被控端经隧道返回历史/元数据期间的 loading(仅远程、延迟防闪)。 */}
        {creationPreview?.editAfterFailure && <div role="alert" className="flex items-center justify-center gap-2 text-13 text-muted-foreground">
          {t('ccAgent.draft.createSessionFailed')}
          <Button variant="secondary" onClick={creationPreview.editAfterFailure}>{t('ccAgent.draft.directoryRecovery.edit')}</Button>
        </div>}
        {remoteLoading === 'loading' && <RemoteSessionLoading />}
        {sessionId && !remoteDeviceId && !botChatIdentity && !firstMessagePreview && !historyLoaded && !messages.length && !pendingQueue.length && (
          <LocalHistoryLoading key={sessionId} sessionId={sessionId} />
        )}
        {/* Split panes have their own header row above the chat content, so
            only the window-level chat has to clear the floating corner actions. */}
        {remoteLoading === 'inline-syncing' && (
          <RemoteSessionLoading
            compact
            reserveCornerActions={ownsRoute && !compactToolbar && !inCompanionSplitPane}
          />
        )}

        {/* Full-area drop overlay.
          Keep the event-capture surface for the whole chat area, but leave the
          actual hint UI to ChatInput so the copy sits inside the composer card
          instead of floating over old messages. */}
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

        {/* 辅助模型运行状态提示放在会话工具栏/标题之后、消息流之前，不打断当前对话。 */}
        {viewVisible && sessionId && !remoteDeviceId && !isRemoteWorktreeSession && <AuxiliaryModelHealthBanner sessionId={sessionId} />}

        {/* Scroll container — full height, bottom padding reserves space for input overlay.
           key={sessionId}: force a full remount on session switch so scroll state,
           refs, and ResizeObservers are fresh — guarantees per-session isolation. */}
        <DiffPanelContainer
          className="wallpaper-message-viewport relative min-h-0 flex-1"
          data-plugin-ui-element="messages"
          style={{ '--wallpaper-composer-height': `${overlayHeight}px` } as CSSProperties}
        >
          {/* perf/session-switch 探针纯诊断:仅 DEV 用 Profiler 量 MessageStream commit,
            生产直接渲染 el(见上方 messageStreamEl),不引入多余 Profiler fiber。 */}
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

        {/* Input overlay — sticky at bottom with gradient fade.
           左右 padding 由 useProportionalWidth.inputPad 计算:默认 40,compact
           rail 为 0。inputWidth = messageWidth + 20,每侧多 10px,正好填满 overlay。 */}
        <div
          ref={overlayRef}
          style={{ left: inputPad, right: inputPad }}
          className="pointer-events-none absolute bottom-0 flex flex-col items-center"
        >
          {/* Gradient mask: transparent → content-area */}
          <div className="pointer-events-none h-8 w-full">
            <div className="wallpaper-composer-fade h-full w-full bg-gradient-to-t from-[hsl(var(--content-area))] to-transparent" />
          </div>

          {/* Solid background zone */}
          <div className="wallpaper-composer-zone pointer-events-auto flex w-full flex-col items-center bg-[hsl(var(--content-area))] pb-5">
            {/* 状态与输入区按钮共用一行。按钮由下方 ChatInput 持有，行内位置不随运行态切换。 */}
            <div
              className="mx-auto grid grid-cols-1 grid-rows-1 items-center"
              style={{ width: inputWidth }}
            >
              {!pendingPlanReview ? (
                <RunningStatusBar
                  key={sessionId}
                  sessionKey={sessionId ?? null}
                  clockDeviceId={turnActiveDeviceId}
                  clockOnline={viewVisible && (remoteConn === 'local' || remoteConn === 'connected')}
                  lastStartedAt={agentStatus.lastStartedAt ?? null}
                  endedAt={session?.id === sessionId ? session?.lastTurnEndedAt ?? null : null}
                  status={composerStatus}
                  reconnectStatus={reconnectStatus}
                  preparing={waitingRemoteStart || queuedWaiting}
                  queuedWaiting={queuedWaiting}
                  tokenUsage={waitingRemoteStart ? 0 : agentStatus.tokenUsage}
                  outputTokens={waitingRemoteStart ? 0 : agentStatus.outputTokens ?? 0}
                  generationDurationMs={waitingRemoteStart ? 0 : agentStatus.generationDurationMs ?? 0}
                  generationReliable={!waitingRemoteStart && (agentStatus.generationReliable ?? true)}
                  tokenSpeed={waitingRemoteStart ? undefined : agentStatus.tokenSpeed}
                  startedAt={waitingRemoteStart ? null : agentStatus.startedAt}
                  visible={composerRuntimeVisible}
                  inputWidth={inputWidth}
                  sideTaskRunning={agentStatus.sideTaskRunning ?? false}
                  backgroundTasksRunning={backgroundTasksActive}
                  backgroundPluginEngine={composerBackground.continuingWork}
                  workflowStatus={runningWorkflow ? composerStatus : undefined}
                  // 仅后台 Bash 在跑(无模型调用)时换专属文案 + 温和停止语义:
                  // 逐任务 stopTask,不关常驻子进程。proxy 信号在时维持原语义
                  // (关子进程止损,bash 任务随之终止,无需再逐个停)。
                  backgroundBashOnlyCount={
                    backgroundModelActive ? 0 : backgroundBashTasks.length
                  }
                  // 其中仍在工作(会自己结束)的命令数;只剩长驻服务时换成静态的服务文案。
                  backgroundBashWorkCount={
                    backgroundModelActive ? 0 : countWorkingBashTasks(backgroundBashTasks)
                  }
                  backgroundStopping={
                    backgroundActivity.stopping ||
                    backgroundBash.stopping ||
                    remoteBackground.stopping
                  }
                  suppressContent={Boolean(pendingPlanReview) || errorReason === 'unexecuted-tool-markup'}
                  viewVisible={viewVisible}
                  backgroundCommands={
                    sessionId && !backgroundModelActive && backgroundBashTasks.length > 0
                      ? { sessionId, tasks: backgroundBashTasks }
                      : undefined
                  }
                  onStopBackgroundTasks={() => {
                    if (remoteDeviceId) void remoteBackground.stopAll();
                    // cindy_exec 后台命令没有逐个停止的本机任务:与插件引擎一样关闭任务进程,执行器随之
                    // 结束这些命令(任务可继续)。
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

            {/* worktree 恢复横幅(P1):worktree 已被回收(目录缺失、分支还在)时
              提供一键恢复。组件自查 restore-status,非 restorable 自渲染 null;
              与 error/streaming 互斥条件从轻——目录缺失是持续状态,不依赖错误出现。 */}
            {viewVisible && session && !readOnlyProp && (
              <TaskMoveBanner session={session} style={{ width: inputWidth }} />
            )}

            {viewVisible && !readOnly && sessionId && rightSidebarDeviceLinkDeviceId !== undefined && !isStreaming && !agentStatus.isRunning && (
              <WorktreeRestoreBanner
                key={JSON.stringify([rightSidebarDeviceLinkDeviceId, sessionId])}
                deviceId={rightSidebarDeviceLinkDeviceId}
                online={rightSidebarDeviceLinkDeviceId === null || remoteConn === 'connected'}
                sessionId={sessionId}
                style={{ width: inputWidth }}
              />
            )}

            {/* cc-mgr / pi-manager 升级提示 — cc 与 pi remote session (agentKind +
              remoteHostId 在场)。轮 22:pi 复用同一 banner 通道(store 按 hostId +
              agent 区分 pending)。内部会订阅 ccMgrUpgradeStore, 该 host 无 pending
              时自渲染 null (零开销)。sessionId 传给 banner 用于 U3 — 升级完成后
              自动重发该 session 的 last user message。 */}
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

            {/* 零可用模型引导条:与首屏引导卡共享判定与 dismiss(useProviderOnboarding),
              按下一轮 Agent 执行位置判断，本机连接状态不用于远程任务。 */}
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
              {!readOnly && sessionId && <McpAppPermissionPrompt sessionId={sessionId} floating />}
              {!readOnly && !session?.remoteHostId && (
                <PluginUiEnablePrompt key={`${sessionId}:${remoteDeviceId ?? agentDeviceId ?? 'local'}`} deviceId={remoteDeviceId ?? agentDeviceId ?? undefined} />
              )}
              {/* FP-7 / F-PERM-2 / F7.4: mutually exclusive prompts.
                 Plan review takes precedence — the SDK won't interleave it with
                 other tool calls, but explicit priority guards against layout
                 races during state transitions.

                 InteractionPromptHost: 普通模式下行为不变(直接 inline 渲染)。
                 当外部 (workdir-browse 等窄 rail 场景) 挂了 InteractionPromptSlot
                 时,卡片会被 portal 出去,这里就显占位。 */}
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
                placeholder={
                  <div className="w-full rounded-xl border border-dashed border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))] px-4 py-3 text-center text-12 text-[var(--cmd-palette-item-meta)]">
                    {t('ccAgent.layout.waitForReply')}
                  </div>
                }
              >
                {isSharedTaskPeer(remoteDeviceId ?? '') &&
                !pendingPlanReview && !pendingPermission && !pendingAskUser &&
                (pendingPluginSetup || pendingIssueConfirm || pendingRenameSessionsConfirm || pendingGhostGrantConfirm || pendingRemoteDesktopConfirmation) ? (
                  <div className="space-y-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4 text-[var(--text-primary)]">
                    <p className="text-13 text-[var(--text-secondary)]">{t('sharedTask.waitingHost')}</p>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-13">{JSON.stringify(pendingPluginSetup ?? pendingIssueConfirm ?? pendingRenameSessionsConfirm ?? pendingGhostGrantConfirm ?? pendingRemoteDesktopConfirmation, null, 2)}</pre>
                  </div>
                ) : pendingPlanReview ? (
                  <>
                    <PlanViewerCard
                      pending={pendingPlanReview}
                      viewerState={planViewerState}
                      workingDir={session?.workingDir ?? ''}
                      lastExpandedState={lastExpandedPlanViewerState}
                      onStateChange={setPlanViewerState}
                      onPlanContentChange={updatePlanContent}
                      onCancel={() => cancelPlanReview(pendingPlanReview.requestId)}
                    />
                    <PlanActionCard
                      keyboardShortcutsEnabled={ownsHardwareTaskActions}
                      requestId={pendingPlanReview.requestId}
                      onRespond={respondToPlanReview}
                      onCancel={cancelPlanReview}
                    />
                  </>
                ) : pendingPermission ? (
                  <PermissionPrompt
                    permission={pendingPermission}
                    keyboardShortcutsEnabled={ownsHardwareTaskActions}
                    companion={botChatIdentity}
                    onRespond={respondToPermission}
                  />
                ) : pendingAskUser ? (
                  <AskUserQuestionPrompt
                    keyboardShortcutsEnabled={ownsHardwareTaskActions}
                    voiceBridge={voiceModeOpen && voiceQuestionVisible ? voiceQuestionBridge : undefined}
                    voiceShortcutPreferred={isOrcaLeadSessionView}
                    hostVisible={viewVisible}
                    allowImageAttachments={!remoteDeviceId && !session?.remoteHostId}
                    sessionId={sessionId}
                    workingDir={session?.workingDir ?? ''}
                    remoteHostId={session?.remoteHostId}
                    pending={pendingAskUser}
                    pendingQuestions={pendingAskUserQueue}
                    onSelectQuestion={selectAskUserQuestion}
                    sourceContextTarget={pendingAskSourceTarget}
                    onJumpToMessage={requestFocusMessage}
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
                    shortcutsEnabled={!readOnly && viewVisible && ownsHardwareTaskActions}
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
              </InteractionPromptHost>
              </div>
              {/* 会话内 /goal 进行中状态条(composer 上方);无 goal 时返回 null 不占位。
                  A task moving or moved to another computer took its goal along: nothing to act on here. */}
              {!isSharedTaskPeer(remoteDeviceId ?? '') && !session?.taskMove && <GoalIndicator sessionId={sessionId} />}
              {/* Only the compact bar reserves composer space; its transcript is a
                  dismissible popover, so expansion does not move the main timeline. */}
              {voiceSurfaceAvailable && sessionId ? (
                <VoiceCallComposerSlot sessionId={sessionId} questionBridge={voiceQuestionVisible ? voiceQuestionBridge : undefined} blocked={voicePageBlocked} openTask={openVoiceTask} />
              ) : null}
              {/* 互斥:控制端能终结的 pending interaction 会接管 composer；
                 Desktop-only 只读确认只能提示等待，必须保留 ChatInput，避免控制端
                 既处理不了确认又无法继续发送或排队消息。
                 优先级 (高 → 低):
                   1. attached (远程接管中)  → TakeoverMask  (90px)
                   2. Cindy Make 准备 → 完整准备卡；开始修改后恢复普通输入
                   4. 默认                    → ChatInput
                 Cindy Make 沿用输入框的背景与边框，准备详情限高滚动；
                 工作区准备期间仍可编辑草稿。 */}
              {!isSharedTaskPeer(remoteDeviceId ?? '') && (pendingPlanReview ||
              pendingPermission ||
              (pendingAskUser && askUserViewerState !== 'minimized') ||
              pendingPluginSetup ||
              (pendingIssueConfirm && !remoteDeviceId) ||
              pendingRenameSessionsConfirm ||
              (pendingGhostGrantConfirm && !remoteDeviceId)) ? null : (sessionBinding.attached || (sessionBinding.unavailable && !remoteDeviceId)) && sessionId ? (
                <TakeoverMask
                  sessionId={sessionId}
                  channel={sessionBinding.identity?.channel ?? 'feishu'}
                  userId={sessionBinding.identity?.userId ?? null}
                  displayName={sessionBinding.displayName}
                  unavailable={sessionBinding.unavailable}
                />
              ) : remoteMakeCards.blocked ? (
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
                  modelPickerRequest={sharedTaskRecovery.modelPickerRequest}
                  onModelPickerRequestConsumed={sharedTaskRecovery.consumeModelPickerRequest}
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
                  // Picking 「回复」 brings the caret here, ready to type the reply.
                  shortcutFocusKey={viewVisible && paneFocused ? shortcutFocusKey : undefined}
                  focusRequest={pendingReplyQuote}
                  showBuddyNewHint={botChatIdentity?.canonicalChat === true}
                  buddy={botChatIdentity ?? undefined}
                  onSend={handleSend}
                  onComposerTyping={handleComposerTyping}
                  onBeforeVoiceInputStart={handleBeforeVoiceInputStart}
                  onStartVoiceConversation={voiceModeAvailable ? startVoiceMode : undefined}
                  voiceConversationDisabled={voiceModeBlocked || voiceCall.open}
                  voiceConversationDisabledReason={voiceCall.open && !voiceModeOpen && voiceCall.botName ? t('bots.voiceMode.inCallWith', { name: voiceCall.botName }) : undefined}
                  voiceConversationActive={voiceModeOpen}
                  sessionId={sessionId}
                  composerHeaderTarget={showComposerHeader && !(voiceModeOpen && voiceSurfaceAvailable) ? composerHeaderTarget : null}
                  ownsHardwareComposerActions={ownsHardwareTaskActions}
                  // session=null 是冷启动 / 直链 GET 尚未回流的合法首帧；显式传 null，
                  // 让 ChatInput 暂不显示 Agent 身份，不能跟随 displayAgentKind 的 cc 回退。
                  // 插件引擎任务没有内置 Harness 身份：同样传 null，身份由 pluginEngineSession 给出。
                  runtimeAgentKind={session && !pluginEngineTask ? dbToMakerAgentKind(session.agentKind) : null}
                  {...(pluginEngineSessionPicker ? { pluginEngineSession: pluginEngineSessionPicker } : {})}
                  {...(pluginEngineSwitchPicker ? { pluginEngines: pluginEngineSwitchPicker } : {})}
                  runtimeEffective={session?.runtimeEffective}
                  allowManagedSourceSwitch={allowManagedSourceSwitch}
                  allowBaselineRecovery={allowGatewaySilentSwitch ||
                    (session?.source === 'bot' && session.runtimeBaselineRecoveryPending === true)}
                  silentSwitchTarget={silentSwitchTarget || undefined}
                  baselineEffort={session?.runtimeBaseline?.effort ?? null}
                  runtimePending={session?.runtimePending}
                  // session 未加载时保留 undefined 未知态；Orca 原地切换与换电脑分别门控。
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
                  planModeEnabled={planModeEnabled}
                  // 插件引擎按其上报的 permissionModes（含 plan）开放计划模式；仍无 Fast。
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
                  manualCompacting={agentStatus.isRunning && agentStatus.manualCompact === true}
                  onStop={handleStopSession}
                  pendingQueue={pendingQueue}
                  queuePaused={queuePaused}
                  sendBlocked={sessionHandoffPreparing || creationFailed || Boolean(deferredCreationSend)}
                  disabled={readOnly || remoteHandoffPreparing || session?.source === 'review'}
                  settingsLocked={
                    readOnly || sessionHandoffPreparing || awaitingSessionCreation || creationFailed || session?.source === 'review' || Boolean(activeQueueComposerEdit)
                  }
                  queueEditingClientId={activeQueueComposerEdit?.clientId ?? null}
                  onQueueEditSubmit={submitQueueComposerEdit}
                  onQueueEditCancel={cancelQueueComposerEdit}
                  // Without same-turn input (or while execution-paused), Enter and Cmd/Ctrl+Enter both queue and the send tip offers no steer.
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
                  // doc rail (isCompactRail) 宽度受限 + 拖宽上限,工具行需要把字号/控件压一档。
                  denseToolbar={isCompactRail}
                  // doc 模式右栏:不抢焦点,避免 TipTap contenteditable 激活
                  // Windows 中文 IME 后,Ctrl+Shift+F 等组合键被 OS 层吞掉。
                  // 详见 ChatInput 的 disableAutofocus prop 注释。
                  disableAutofocus={(isCompactRail && !focusComposerOnOpen) || disableAutofocus || !paneFocused}
                  focusOnStorageKeyChange={ownsRoute || focusComposerOnOpen}
                  // F-COLLAB:「+」菜单里的协同模式项。普通 Lead 的项目/对话会话都渲染,
                  // 项目级与用户级策略范围由 collabEntry 决定;只排除 Worker 子会话
                  // (worker 自己不能再开协同)。
                  // orcaMode 路由下也保留显示 — ON 态菜单项本身就是
                  // 关闭按钮 (点击触发 onChange({enabled:false}),走 requestStopCollab)。
                  collaboration={
                    (allowCollabToggle || (orcaMode && collabEnabled))
                      ? {
                          enabled: collabEnabled,
                          worker: collabWorker,
                          onChange: (next) => {
                            // enableBusy 只盖 enable;关闭走 hook 自己的 busy 重入保护。
                            if (collabEnabled && !next.enabled) {
                              void requestStopCollab();
                              return;
                            }
                            if (!collabEnabled && next.enabled) {
                              if (enableBusy) return;
                              setCollabWorker(next.worker);
                              setCreateWorkerOpen(true);
                              return;
                            }
                            // 同态切 worker 选择目前先不支持(需销毁重建 Worker),
                            // mvp 先吃掉这条事件,后续可加 "切换 Worker" 流程。
                          },
                          onOpenDetails: () => {
                            if (enableBusy) return;
                            setCreateWorkerOpen(true);
                          },
                          onDisabledActivate: collabPolicy.unavailable
                            ? () => {
                                if (enableBusy) return;
                                void collabPolicy.refresh().then((policy) => {
                                  if (policy.enabled && !policy.unavailable) {
                                    setCreateWorkerOpen(true);
                                  }
                                });
                              }
                            : undefined,
                          disabled:
                            !collabEnabled && (collabPolicy.loading || !collabPolicy.enabled),
                          // unsupported(被控端版本过旧、没有 maker:plugins:get-state)
                          // 排在 unavailable 之前:它是确定性的不支持,给「稍后重试」是
                          // 误导,上面的 onDisabledActivate 也只挂在 unavailable 上。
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

              {/* F-FP-5: workingDir — always rendered to prevent layout shift
                worktree-parallel-sessions:worktree 创建过程的反馈(creating/failed)
                也复用这一行 inline 显示,替换原 Monitor+basename chip。完成后 store
                自动 clear,UI 回到正常显示。设计参考用户反馈"把这部分的体验逻辑放到
                chatinput 底部 显示 work dir 的地方"——不再在 chat stream 插 SystemCard。 */}
              {!botChatIdentity ? (
                <div
                  className={cn(
                    'mt-1.5 flex w-full items-center justify-between gap-3 px-1',
                    !showCreationStatusFooter && !session?.workingDir && !worktreeCreation && !hasPluginStatusbar && 'invisible',
                  )}
                >
                  {/* Left: workingDir — 点击在系统文件管理器中打开;
                  click 区域宽度与文本一致(不拉伸到整行) */}
                  {showCreationStatusFooter ? (
                    <span role="status" className="inline-flex items-center gap-1.5 text-12 text-muted-foreground">
                      <Spinner size={12} />
                      {localCreationPreview?.kind === 'worktree'
                        ? t('ccAgent.layout.worktreeCreating')
                        : t('goal.newGoalDialog.starting')}
                    </span>
                  ) : worktreeCreation?.status === 'creating' ? (
                    <div className="flex min-w-0 items-center gap-1.5">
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
                  ) : hasWorkdirMenu && sessionId && composerDir && !isRemoteWorktreeSession && !remoteDeviceId ? (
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

                  {hasPluginStatusbar && (
                    <div className="min-w-0 flex-1 overflow-x-auto">
                      <div className="w-max">
                        <PluginUiSlot position="statusbar" sessionId={sessionId} disabled={!!session?.remoteHostId || !!session?.deviceLinkDeviceId} />
                      </div>
                    </div>
                  )}

                  {/* Right: quota segments may wrap before the context indicator. */}
                  <div className="flex min-w-0 max-w-full items-center gap-3">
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
                    {/* 路由或有几个账号的供应商：指示器写成员的平均余额，由这里读好交进去(TaskMixedBalance.tsx)。 */}
                    <TaskMixedBalanceScope source={taskMixedBalance}>{(mixedBalance) => (<>
                    {pluginUsageKey && viewVisible && !session?.remoteHostId && !isSharedTaskPeer(pluginEngineDeviceId)
                      && !(taskAccountDeviceId === remoteDeviceId && remoteSessionUnavailable)
                      && usageAccount.kind !== 'unreadable' && (usageEngine?.reportsUsage || !usageCatalogue) && (
                      <PluginEngineUsageChip key={JSON.stringify([dataOwnerGeneration, taskAccountDeviceId, pluginUsageKey, pluginUsageSessionId, borrowedPluginEngine, hostedForDeviceId])}
                        engineKey={pluginUsageKey} name={usageEngine?.name} deviceId={taskAccountDeviceId}
                        providerId={usageChipProviderId}
                        modelId={pluginEngineSwitchIntent?.model ?? session?.model ?? null}
                        modelName={pluginEngineModelName(usageEngine, pluginEngineSwitchIntent?.model ?? session?.model ?? '') ?? null}
                        running={agentStatus.isRunning} hosted={borrowedPluginEngine} sessionId={pluginUsageSessionId ?? undefined}
                        hostedForDeviceId={hostedForDeviceId}
                        taskSessionId={sessionId}
                        sessionInitialMoney={session?.totalMoney ?? null}
                        sessionInitialCostUsd={session?.totalCostUsd ?? null}
                        sessionInitialUsdApproximate={session?.totalCostUsdIsApproximate}
                        sessionInitialTokens={session?.totalTokenUsage ?? null}
                        routingContext={sessionQuotaRoutingContext}
                        mixedBalance={mixedBalance} />
                    )}
                    {!pluginUsageKey && (!pluginEngineTask || agentSwitchIntent) && (
                      <TodaySpendChip
                        vendorKey={normalizeDbAgentKind(displayAgentKind)}
                        modelId={agentSwitchIntent?.model ?? session?.model ?? null}
                        modelName={taskMixedModelName}
                        providerId={usageChipProviderId}
                        sessionId={sessionId}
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
                    <ContextCapacityRing
                      visible={viewVisible}
                      reportedOnly={pluginEngineTask}
                      isRunning={agentStatus.isRunning}
                      sessionId={sessionId}
                      providerId={agentSwitchIntent ? agentSwitchIntent.providerId : session?.providerId}
                      providers={providersContextValue}
                      disabled={readOnly || !session}
                      contextTokens={agentStatus.contextTokens}
                      model={agentSwitchIntent?.model ?? session?.model ?? ''}
                      vendorKey={normalizeDbAgentKind(displayAgentKind)}
                      sdkContextWindow={agentStatus.contextWindow}
                      // 插件引擎的上下文窗口只来自它上报的用量(sdkContextWindow)，不查内置目录。
                      verifiedContextWindow={pluginEngineTask ? undefined : resolveSessionContextWindow(
                        { providers },
                        {
                          agentKind: normalizeDbAgentKind(displayAgentKind),
                          model: agentSwitchIntent?.model ?? session?.model,
                          providerId: agentSwitchIntent
                            ? agentSwitchIntent.providerId
                            : session?.providerId,
                        },
                      )}
                      deviceId={remoteDeviceId}
                      onCompact={
                        // 按 agent 能力分流(#1927/#1933 review):claude-code 走 inputCoordinator,
                        // 其余声明 manualCompact.supported(Pi / Codex)走 compact-session 通道;
                        // SSH 远程会话
                        // (remoteHostId)无 compact-session 路由 → 不开放(与 SessionContentHeader
                        // 压缩菜单仅本地/device-link 一致);device-link 远程 pi 走隧道,照常开放。
                        // pi 回合运行中会拒绝压缩 → compact-session 通道在 running 时禁用
                        // (与 SessionContentHeader 的 runningSessionIds 一致,codex P1);
                        // claude-input 保留旧行为(turn 中可走 inputCoordinator)。
                        !readOnly &&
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
                <PluginUiSlot position="statusbar" sessionId={sessionId} disabled={!!session?.remoteHostId || !!session?.deviceLinkDeviceId} />
              )}
            </div>
          </div>
        </div>

        {/* TopRightChipStack:聊天视图右上 chip 浮层。
          Windows 固定侧栏入口与远程桌面入口由 MainLayout 承载；任一入口位于右侧时
          在本栈第一行保留等尺寸占位，面板展开后也不遮住消息跳转等 portal chip。
          MessageStream 内部的 PrevMessageJumpChip 通过 portal 挂入同一栈,自然落到下一行。
          "本次会话改动文件列表"已迁移到 RSB review tab,不再保留浮动按钮 + 滑入抽屉。 */}
        <TopRightChipStack>
          {!isMac &&
            (ownsRoute || showRsbToggle) &&
            rightSidebarSide === 'right' && <div aria-hidden className="h-7 w-7 shrink-0" />}
        </TopRightChipStack>
      </section>
    </>
  );

  return (
    // isCompact 由 useProportionalWidth 按 effective compact 暴露:doc rail 恒 true,
    // 主消息流在容器宽 <AUTO_COMPACT_THRESHOLD 时为 true、回到宽态时回 false。
    // 挂 `chat-rail-compact` 让字号与 padding 同步缩放——doc rail 外层(OrcaSplitView /
    // WorkdirBrowseRoute)本身也挂这个类,主会话内层再挂一层是冗余但无害(CSS 规则幂等)。
    <div
      ref={containerRef}
      className={cn('relative h-full w-full', isCompact && 'chat-rail-compact')}
    >
      {/* TopRightChipStackProvider 必须包住 MessageStream(消费 slot 的后代)
          与 TopRightChipStack(提供 slot 的容器)二者的共同祖先,context 才
          能流到。content 内同时包含两者,所以包在外层即可。 */}
      <SessionNavigationModeProvider
        mode={navigationMode}
        onSessionNavigate={onSessionNavigate}
        sidebarTargetSessionId={sidebarTargetSessionId}
        // 路由主实例的 bucket 当前可见；可见 split pane 会在点击前先接管路由，
        // 因而自己的 bucket 对本次面板动作同样可达。其它内嵌实例(worker 面板 /
        // 文件浏览窄 rail / Orca split)仍传 undefined，让入口安全降级。
        sidebarPanelHostSessionId={
          ownsRoute || navigationMode === 'split-pane' ? sessionId : undefined
        }
      >
        <ChatDisplaySnapshotProvider value={chatDisplaySnapshot}>
          {/* 模型列表与底部用量共用：任务实际在用的订阅账号。 */}
          <SessionSubscriptionAccountProvider
            providerId={taskAccountProviderId}
            routeProviderId={usageChipProviderId}
            deviceId={taskAccountDeviceId}
            sessionId={sessionId}
            nativeSessionId={session?.sdkSessionId}
            refreshKey={agentStatus.isRunning}
          >
            <TopRightChipStackProvider>{content}</TopRightChipStackProvider>
          </SessionSubscriptionAccountProvider>
        </ChatDisplaySnapshotProvider>
      </SessionNavigationModeProvider>
      <CreateWorkerPopover
        leadSessionId={collabSessionId ?? undefined}
        open={createWorkerOpen}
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
        // SSH 远程 Lead:worker 在远端 spawn,模型清单按 SSH 口径过滤(订阅直连 /
        // openai-chat 桥接 Codex 只挂在本地 proxy),与 main 侧 remote-worker
        // guard 同规则(codex review R28)。
        sshRemote={!!session?.remoteHostId}
        // Lead 的 Agent 位置独立于 Worker 的工作电脑；SSH Lead 仍沿用原限制。
        executionDevicesEnabled={
          !!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId)
          && !session.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')
        }
        projectSelectionEnabled={!!session && Boolean(remoteDeviceId || !session.deviceLinkDeviceId)}
        // Worker 的 Agent 默认跟 Lead 的 Agent 所在电脑(远程供应商)，模型目录也先按那台读；
        // 面板里列出与输入框同一份其他电脑 / 分享的供应商，可以换到本机或别处。
        leadAgentDeviceId={agentDeviceId ?? controlledAgentDeviceId ?? null}
        actualLeadAgentDeviceId={session ? (session.remoteHostId ? null : (session.agentDeviceId ?? null)) : 'unknown'}
        remoteAgentDevices={remoteAgentDevices}
        catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
        // 本机与 Device Link 远端 Lead 的首个 Worker 均可选插件引擎；未解析、SSH 与共享访客关闭。
        pluginEnginesEnabled={Boolean(remoteDeviceId || (session && !session.deviceLinkDeviceId)) && !session?.remoteHostId && !isSharedTaskPeer(remoteDeviceId ?? '')}
        leadPermissionMode={session?.permissionMode}
        leadModel={leadModelDefaultFromSession(session)}
      />

      {/* 来自 Automations 的入口浮动返回按钮：固定在聊天区左上角，
          上下随 MessageStream 滚动也不动；click 回 /cc-agent/scheduled。
          z-40：在拖拽 overlay (z-50) 之下，在普通内容之上。 */}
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

// ---------------------------------------------------------------------------
// RunningStatusBar
// ---------------------------------------------------------------------------

const STATUS_BAR_FADE_MS = 400;

function ComposerCenterGroup({ children }: { children: ReactNode }) {
  return <div data-composer-center-group="true"
    className="pointer-events-none relative z-raised col-span-full row-start-1 flex max-w-full -translate-y-1 items-center justify-center gap-2 empty:hidden group-has-[[data-header-control]:not(:empty)]/composer-status:translate-y-0">
    {children}
  </div>;
}

export function RunningStatusBar({
  status,
  preparing = false,
  queuedWaiting = false,
  reconnectStatus = null,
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
  suppressContent = false,
  viewVisible: viewVisibleProp = true,
  sessionKey = null,
  clockDeviceId = null,
  clockOnline = true,
  lastStartedAt = null,
  endedAt = null,
  className,
}: {
  status: string;
  /**
   * 本轮还没有可归属的运行时指标:远端发送仍在准备,或会话正在等队列里的消息被派发。
   * 这两种情况下 elapsed / token 都是上一轮的残留,必须一起收起。
   */
  preparing?: boolean;
  /** 队列里还有没派发的消息:状态栏说明在等什么,并换用「等待」图标(不是运行中的转圈)。 */
  queuedWaiting?: boolean;
  /** Same pending row / continuation owner as the message stream; overrides stale agent status. */
  reconnectStatus?: string | null;
  tokenUsage: number;
  outputTokens?: number;
  generationDurationMs?: number;
  generationReliable?: boolean;
  /** Host-measured live tok/s; replaces the usage-counter estimate when present. */
  tokenSpeed?: TokenSpeedSnapshot;
  startedAt: number | null;
  visible: boolean;
  inputWidth?: CSSProperties['width'];
  /**
   * 当前是否处于 side-task (mivo MJ 按钮等不走 LLM 的后台任务) 运行态。
   * true 时隐藏右侧的 elapsed · rate 行 —— mivo 不消耗 token, 显示上一轮
   * 残留数字会误导用户。"Done" check icon 也不显示 (sideTaskRunning 期间永远
   * 把 status 当成进行中, 即便 status 文案恰好是 "Done")。
   */
  sideTaskRunning?: boolean;
  /**
   * 后台子任务模式:turn 已结束但该会话 CC 子进程仍在调模型(后台子 agent 持续
   * 消耗用量)。true 时状态栏保持点亮:左段换后台阶段的状态动画 + 后台运行文案(shimmer
   * 呼吸沿用),右段把 elapsed / tokens 换成「全部停止」入口 —— 上一轮的残留计时 /
   * 计数在此语义下都是误导信息。替代原独立横幅(2026-07-13 假停止治理)。
   */
  backgroundTasksRunning?: boolean;
  /**
   * 后台模式是 Agent 自己接着干活(不是子任务):插件引擎回答完仍在工作,或 Agent 在另一台电脑上
   * 运行时经 cindy_exec 在本机起的后台命令还在跑(跑完会自动续跑)。左段换成「正在后台继续工作」
   * 文案,停止语义不变(关闭任务进程,任务可继续)。
   */
  backgroundPluginEngine?: boolean;
  /** 本机 Workflow 在运行时的专属状态文案；保留后台停止语义，但优先解释等待进度。 */
  workflowStatus?: string;
  /**
   * 后台模式细分:>0 表示当前只有后台 Bash 任务在跑(无模型调用)。左段换
   * 「后台任务运行中(N 个)」文案,「全部停止」tooltip 换成逐任务停止语义
   * (不关常驻子进程)。0 = 维持原「仍在调模型」文案与止损语义。
   */
  backgroundBashOnlyCount?: number;
  /**
   * backgroundBashOnlyCount 里仍在工作的命令数(跑测试、构建等会自己结束的命令)。>0 用
   * 「正在后台工作」文案并保留呼吸;为 0 说明只剩长驻服务(本地预览服务等),任务已做完,
   * 换成静态的「后台服务运行中」。缺省 = 全部按工作算。
   */
  backgroundBashWorkCount?: number;
  /** 全停请求在飞(按钮禁用,防连点)。 */
  backgroundStopping?: boolean;
  /** 「全部停止」入口(关闭常驻 CC 子进程,会话可续)。 */
  onStopBackgroundTasks?: () => void;
  /**
   * 仍在运行的后台命令(只有后台命令在跑、没有模型调用时由调用方给出)。给出时状态文字可点,
   * 弹出「后台命令」浮层查看每条命令的说明、输出与单独停止。
   */
  backgroundCommands?: { sessionId: string; tasks: readonly RunningBashTask[] };
  /** 独立于运行态淡出的右侧前置槽位；折叠后的被控呼吸灯固定在 token 统计左侧。 */
  rightLeadingSlot?: ReactNode;
  centeredSlot?: ReactNode;
  /** Stable portal host for the existing composer's header controls, including during idle. */
  composerHeaderRef?: Ref<HTMLDivElement>;
  /** 交互卡接管 composer 时立即隐藏旧运行文案/token，只保留折叠呼吸灯。 */
  suppressContent?: boolean;
  /** 会话视图是否可见(rail 收起等入口);面板撑满等没上报的隐藏,由状态栏自己的视口检测兜住。 */
  viewVisible?: boolean;
  /** 会话身份：速度历史按它做进程内缓存，切任务再切回图表不清零。 */
  sessionKey?: string | null;
  clockDeviceId?: string | null;
  clockOnline?: boolean;
  lastStartedAt?: number | null;
  endedAt?: number | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  // 设置 → 外观 → 回复动效 → 状态动画:左侧图标按样式与运行阶段换动作,文字配色见 RunningStatusText。
  // 文字的 cadenced 呼吸只在闪光下保留;光球 / 像素猫自己的动画已足够醒目。
  const { style: indicatorStyle } = useRunningIndicatorPreference();
  const shimmerText = indicatorStyle === 'sparkle';
  const indicatorAccent = useIndicatorAccent(indicatorStyle);
  // `showContent` controls whether real content is rendered. During the short
  // linger/fade window we keep the row's height stable; once it is fully idle the
  // component returns null below so the composer does not retain an empty line.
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
      // Linger 1s at full opacity, then fade, then swap to placeholder
      const lingerTimer = setTimeout(() => setFading(true), 1000);
      const hideTimer = setTimeout(() => setShowContent(false), 1000 + STATUS_BAR_FADE_MS);
      return () => {
        clearTimeout(lingerTimer);
        clearTimeout(hideTimer);
      };
    }
  }, [visible]);

  // 不可见(rail 收起、面板撑满、被 0 宽容器裁掉)时图标和文字动画一并停:既看入口上报,也看自己是否真在视口。
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  const inViewport = useInViewport(rowEl);
  const viewVisible = viewVisibleProp && inViewport;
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

  // side-task / 后台子任务运行中永远当成进行态 (即便上一轮 LLM 留下的 status 文案
  // 是 "Done", 此时任务还在跑, 显示 ✓ 完成图标会让用户以为已经做完)。
  const isDone = status === 'Done' && !reconnecting && !sideTaskRunning && !backgroundTasksRunning;
  // 后台子任务模式的左段文案:上一轮残留的 status(多半是 "Done")在此语义下是
  // 误导信息,整体替换为后台运行提示。仅后台 Bash 时用带数量的专属文案 ——
  // 「模型用量仍在消耗」对不调模型的 bash 任务是错误陈述。
  const displayStatus =
    reconnectStatus ??
    workflowStatus ??
    (backgroundTasksRunning
      ? backgroundBashOnlyCount > 0
        ? backgroundBashWorkCount > 0
          ? t('chat.backgroundActivity.bashWorkStatus', { count: backgroundBashWorkCount })
          : t('chat.backgroundActivity.bashServiceStatus', { count: backgroundBashOnlyCount })
        : backgroundPluginEngine
          ? t('chat.backgroundActivity.pluginEngineStatus')
          : t('chat.backgroundActivity.status')
      : localizeAgentStatus(status, t));
  // 只剩长驻服务:任务已经做完,不再呼吸,免得看起来还在干活。
  const backgroundServiceOnly =
    backgroundTasksRunning && backgroundBashOnlyCount > 0 && backgroundBashWorkCount === 0;
  // 运行中且不是「只剩长驻服务」:文字取强调色,闪光模式下按产出呼吸。
  // 压缩上下文 / 后台子任务的区分(F-COMPACT-1)由状态动画按阶段换动作表达。
  const statusActive = !isHidden && viewVisible && !isDone && visible && !reconnecting && !queuedWaiting && !backgroundServiceOnly;
  // 完成那一刻(隐藏时一律摘动画类,见左段 className 注释)。
  const showDone = !isHidden && isDone;
  const textState = statusActive ? 'active' : showDone ? 'done' : null;

  const elapsedText = elapsed === null ? null : formatSessionDuration(Math.floor(elapsed / 1000) * 1000, t, {
    minimumSeconds: 0,
    alwaysShowRemainder: true,
  });

  // Cadenced shimmer(DESIGN.md §14.4):status-shimmer 已是一次性动画,这里在
  // 每次真实动静(状态文案变化 / token 计数推进)时通过 key 重挂载触发一次呼吸。
  // 播放期间到达的动静只置 pending,onAnimationEnd 再连播一次 —— 产出密集时是
  // 连续呼吸(节奏 = 动画时长),静默期(长 thinking / 等待工具)常亮不动。
  // 视觉语义从「固定心跳 = 在运行」变为「呼吸 = 正在产出」;也让运行指示
  // 不再依赖 infinite 循环。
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
    // suppressContent、会话视图不可见或 reduced-motion 期间 shimmer 类/动画被摘，
    // onAnimationEnd 不会到来。立即清零播放态，确保运行期关闭减弱动效后
    // 下一次真实动静能重新触发呼吸，不必等 visible 先变 false。
    if (!visible || !viewVisible || suppressContent || reducedMotion || reconnecting || queuedWaiting || !shimmerText) {
      // 运行结束把播放态清零,下一轮 turn 的首次动静立即触发而不是误判在播。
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

  // Host speed counts and times generation itself; usage counters stay the fallback.
  const rateOutputTokens = tokenSpeed?.tokens ?? outputTokens;
  const rateDurationMs = tokenSpeed?.elapsedMs ?? generationDurationMs;
  const rateReliable = tokenSpeed ? true : generationReliable;
  const displayTokens = tokenUsage > 0
    ? tokenUsage
    : tokenSpeed?.streaming && rateOutputTokens > 0
      ? rateOutputTokens
      : 0;
  // Keep authoritative text for the accessible popover label. Interpolation
  // belongs to the displayed counter leaf, so rate-only/hidden rows do no RAF work.
  const tokenCountText = t('chat.runningStatus.tokenCount', {
    tokens: formatRunningTokenCount(displayTokens),
  });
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
  // The panel shows the turn's last reading at any age; the status bar only a live one.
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

  // 淡入淡出/隐藏占位样式 —— 同时作用于左(状态)、右(elapsed/tokens)两段。
  // visibility:hidden 只隐藏不收高,让 linger / fade 阶段稳定;淡出结束后整个
  // RunningStatusBar 才收起为 null。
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
  // 状态动画 + 状态文案。只剩后台命令在跑时整段包成浮层触发器,其余情况原样渲染。
  const statusLabelContent = (
    <>
      {reconnecting ? (
        <Spinner size={14} />
      ) : // 队列里还有没派发的消息:静止虚线环,与「正在处理」区分开 ——
      // 一个在等,一个在干活(#11299)。等待时不放状态动画。
      queuedWaiting && !isDone ? (
        <CircleDashed size={14} className="shrink-0 -translate-y-px" strokeWidth={1.75} />
      ) : (
        // 状态动画:图标回答「现在在干嘛」,后台子任务优先于残留的 compact 文案(见
        // resolveRunningIndicatorPhase);完成时由同一个动画收尾(闪光对勾 / 光球提亮后停下 / 猫眯眼)。
        // 只剩长驻服务时停在静态画面(任务已做完,不再像在干活)。
        <RunningIndicator
          variant={indicatorStyle}
          phase={isDone ? 'done' : resolveRunningIndicatorPhase({ status, workflowWaiting, backgroundTasksRunning })}
          reducedMotion={reducedMotion || isHidden || !viewVisible || (!isDone && backgroundServiceOnly)}
        />
      )}
      <span
        // cadenced shimmer 只挂在文字上:key 重挂载 = 重播一次呼吸(见上方 shimmerCycle 说明)。
        // 图标自己在动,不跟着重挂载,否则星星 / canvas / 猫每次产出都会从头开始。
        key={shimmerCycle}
        onAnimationEnd={handleShimmerEnd}
        data-running-status-text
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
  // Keep the composer anchor and the plan mounted across turns, while an idle
  // row with no controls takes up no space. A pinned rate panel retains its anchor.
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
          // min-w-0(非 shrink-0):让内部 status span 的 truncate 真正生效 —— status 可变长
          // (turn-start 带用户名 / tool 进度长串),窄宽时左段截断而非把右段顶出界。
          'col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 py-1.5 pl-2 group-has-[[data-header-control]:not(:empty)]/composer-status:max-w-[40%]',
          isHidden && 'group-has-[[data-header-control]:not(:empty)]/composer-status:hidden',
          (reconnecting || statusActive) && 'text-[var(--status-bar-accent)]',
          // 隐藏时一律摘动画类:动画即便 visibility:hidden 不画也照算样式/合成层，
          // 长期累积会复刻 0f8fa84 那次 breathing 在 :root 的内存泄漏。
          // 完成:闪光整段取强调色,对勾自己淡入;光球 / 猫在自己的动画里收尾。整段不缩放——
          // 段落很宽,以中心缩放会让图标往左一跳。
          showDone && shimmerText && 'status-bar-done',
        )}
        // 闪光 / 点阵颜色改写 --status-bar-accent:图标、文字、呼吸与完成都取这个变量,一处生效。
        style={textState && indicatorAccent ? { ...fadeStyle, ...indicatorAccent } : fadeStyle}
        aria-hidden={isHidden}
        data-running-status-label
      >
        {backgroundCommandsTrigger ? (
          // 只有后台命令在跑时,状态文字本身就是「查看后台命令」入口(浮层见 BackgroundCommandsPopover)。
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
      {/* 右侧先放不随运行态淡出的被控呼吸灯,再放 elapsed / · / arrow-down / tokens。
          side-task (mivo 等) 运行时只显示 elapsed, 不带 token 行 —— 这类任务不
          走 LLM, 显示残留 token 计数会误导用户以为也耗了 token。 */}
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
                averageRate={averageRate}
                outputTokens={tokenSpeed?.totalOutputTokens ?? rateOutputTokens}
                history={rateHistory}
                onPinnedChange={setRatePanelPinned}
              />
            )}
            {backgroundTasksRunning ? (
              // 后台子任务模式:elapsed 是上一轮 turn 的残留计时、tokens 是残留计数,
              // 都不成立 —— 整段换成「全部停止」入口(原横幅唯一操作,横幅已删)。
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
                    <span className="text-13 font-medium text-[var(--status-bar-meta)]">
                      <RunningTokenCount tokenUsage={tokenUsage} />
                    </span>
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

import { isSharedTaskPeer } from '@cindy/device-link';
