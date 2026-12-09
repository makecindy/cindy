Warning: truncated output (original token count: 322950)
... 243221 bytes omitted ...

import { createTaskCompletionDeliveryHost, type TaskCompletionDeliveryHost } from './taskCompletionDeliveryHost.js';
import { setRoutineResultDispatch } from '../routines/deliveryDispatch.js';
import { McpSetupBridge } from './mcpSetupBridge.js';
import type { McpSetupProposal, McpSetupRequest } from '../../shared/mcpSetup.js';
import { outboundFetch } from '../maker-host/outbound-fetch.js';
import { assertSessionCreationCurrent, currentSessionCreationSignal } from '../localDb/sessionRuntimeCleanup.js';
import { pagePermissionGrants } from '../mcp-apps/pagePermissions.js';
import { setPluginPageToolRunner } from '../mcp-integrations/plugin-app-registry.js';
import { getCindyGhostsMcpDeps } from '../mcp-integrations/ghost.js';
import { pluginAppResult } from '../mcp-apps/pluginCards.js';
import { restorePluginPageSession } from '../mcp-apps/pluginPageCall.js';
import { resumeInterruptedScheduleRun } from '../scheduler-host/index.js';
import { readTaskDeliveryNote } from '../bot-autonomy/hub.js';
import { setVoiceTaskDispatch, setVoiceCallMemoryReader } from '../voice-conversation/taskBridge.js';
import { buildBotMemoryScopeKey, SessionCreationCleanupPendingError } from '@cindy/maker-core';
import { createOrcaWorkerProjectHandlers } from './orcaWorkerProjectHandlers';
import { getTeamByWorkerSession } from '../localDb/orcaTeamStore';
import { readWorkerProjectContext, createWorkerWorktree, rememberWorkerProject, probeWorkerProject, resolveWorkerWorktreeSourceSelection, getWorkerOwnedWorktree } from './orcaWorkerProject';
import type { WorkerWorktreeRequest } from '../../shared/orca-worker-project';
import { captureAgentRequest as captureRequest, ownerChannelInputEvidence, type CapturedAgentRequest } from './forwardedRequest.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { FORWARDED_REQUEST_RECEIPT, verifiedOwnerRequestText, type AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import { configureBotTodoDispatch, settleBotTodoForSession } from './botTodoAccess.js';
import { createBotTodoDispatch } from './botTodoDispatch.js';
import {
  scheduleBotRemoteResourceChangedForDelegation,
  scheduleBotRemoteResourceChangedForFollowedSession,
} from './botRemoteResourceInvalidation.js';
import { assertBotTaskCoordination, classifySessionMessagePurpose, coordinationInput } from './botTaskCoordination.js';
import type { BotTaskCoordination, SessionMessagePurpose } from '../../shared/botTaskCoordination.js';
import { openSession, setSessionOpeningModelAdmission } from '../localDb/sessionOpening.js';
import { createPluginTaskReviewResolver } from './pluginTaskReviewContext.js';
import { createPluginTargetReviewLoader } from '../cindy-brain/pluginTargetReview.js';
import { isPluginTaskPermissionAllowed, assertPluginTaskResult, createPluginTaskService, PluginTaskError, type PluginTaskService } from './pluginTaskService.js';
import { resolvePluginWorkerDirectory } from './pluginWorkerDirectory.js';
import { PluginWriteAccessGate } from './pluginWriteAccessGate.js';
import { pluginWorkerCompletedAt } from './pluginWorkerCompletion.js';
import { createPluginTaskStore } from './pluginTaskStore.js';
import { createPluginBackgroundTaskHandlers, revealAllPluginHiddenTasks } from './pluginHiddenTasks.js';
import { setSessionHidden } from '../localDb/ipc/sessionHidden.js';
import { isSessionHiddenSync, isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry.js';
import { notifyAgentIslandBotGroupChanged } from '../localDb/agentIslandSessionPatch.js';
import { ghostDeclaresHiddenTasks } from '../../shared/ghost.js';
import { controlOwnedSessionExecution, isSameSessionExecution, withdrawOwnedSessionInputs } from './sessionExecutionOwnership.js';
import {
  showMobilePluginTaskPermission,
  setPluginTaskHandler,
  setPluginTargetAdapter,
  setPluginObserveAdapter,
  assertPluginTargetQueuedDelivery,
  getPluginTaskSourceSessionId,
  setPluginTaskUninstaller,
  setPluginTaskRelocator,
  pluginTargetAuthorizationRevision,
  pluginDelegationAuthorizationRevision,
  isPluginTaskAuthorized,
  getPluginTaskDefaults,
  getPluginTaskInstallRevision,
  pluginTaskAuthorizationRevision,
  preparePluginInvocation,
  acceptPluginInvocation,
} from '../cindy-brain/index.js';
import { listPluginTargetCandidates, resolvePluginTargetSession } from './pluginTargetCandidates.js';
import { assertPluginObservableTask, listPluginObserveTasks } from './pluginObserveTasks.js';
import { createPluginTargetStore } from './pluginTargetStore.js';
import { collectPluginAttachmentPayloadTexts, withPluginMessageAttachments } from '../cindy-media/pluginMessageAttachments.js';
import { isPluginTaskPermissionMode, type PluginTaskRoute, type PluginTaskRequest } from '../../shared/pluginTasks.js';
import { buildPluginMessage } from '../../shared/pluginMessage.js';
import { createHash as pluginTaskConfigHash } from 'node:crypto';
import { finishCompanionEnvironmentRemoval } from '../bot-import/runtime.js';
import { setImportProbeConfirmation } from '../bot-import/probeAuthorization.js';
import { requestHostInteraction, allowHostPagePermission } from './interactionRouter.js';
import { registerMcpAppsIpc } from '../mcp-apps/ipc.js';
import { createAppMessageSender } from '../mcp-apps/messageSender.js';
import { MCP_APP_MESSAGE_GUARD, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { mcpAppModelContext } from '../mcp-apps/runtime.js';
import { prepareCompanionImportDeletion } from '../bot-import/host.js';
import { createBotMessageTransport } from './botMessageTransport.js';
import { MANAGED_LLAMACPP_PROVIDER_ID, llamaCppModelPreset, llamaCppMaxContextSize } from '../../shared/llamaCpp.js';
import { getManagedLlamaCppService } from '../local-model-runtime/llamaCppService.js';
import { ensureManagedLlamaCppProvider } from '../local-model-runtime/managedLlamaCppProvider.js';
import { setBotRemoteMessageService } from './botRemoteMessageReceiver.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { configureBotAutonomyHost, getBotAutonomyGlance, noteBotAutonomyInputProjection } from '../bot-autonomy/hub.js';
import { getHostSourceDevice, getSelfDeviceId, remoteBackgroundInvoke, remoteInvoke as invokeBotPeer } from '../device-link/index.js';
import { readDeviceProviderViews, readRemoteProviderRoute } from '../remote-agent/controller/deviceCatalog.js';
import { checkDeviceRoute } from '../remote-agent/controller/deviceRouteCheck.js';
import { cancelPendingRemoteStart } from '../remote-agent/controller/startRemote.js';
import { createNativeHistoryRelocator } from '../remote-agent/controller/relocateNativeHistory.js';
import { forgetCredentialGrants } from '../remote-agent/executor/credentialGrants.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  isProviderGroupReleased,
  listRemoteProviderGroupBindings,
  markProviderGroupReleased,
  readProviderGroupBinding,
  writeProviderGroupBinding,
} from '../provider-group/bindings.js';
import { getProviderGroupGuestSwitch } from '../provider-group/guestSwitch.js';
import { liveDirectGuestSession } from '../remote-agent/controller/service.js';
import { currentProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import { recordSessionProviderPartyUsage } from './sessionProviderPartyUsage.js';
import { createProviderGroupLeaseReporter, type ProviderGroupLeaseReporter } from '../provider-group/leaseReporter.js';
import { ensureProviderGroupUsageReporter, notifyProviderGroupUsage } from '../provider-group/usageReportRuntime.js';
import { PROVIDER_GROUP_USAGE_ENSURE_INTERVAL_MS, PROVIDER_GROUP_USAGE_STARTUP_DELAY_MS } from '../provider-group/usageReporter.js';
import {
  getProviderGroupDirectory,
  getProviderGroupApplicationLoad,
  setProviderGroupApplicationLoadListener,
  getProviderGroupRemoteClient,
  getProviderGroupRemoteGroups,
  getProviderGroupRouter,
  setProviderGroupLocalLoad,
  setProviderGroupClaudeUsageReader,
  setProviderGroupCodexUsageReader,
  setProviderGroupSessionGroupReader,
  setProviderGroupSessionRebalance,
  setProviderGroupTurnProbe,
} from '../provider-group/runtime.js';
import { readProviderGroupAutoRebalance, writeProviderGroupAutoRebalance } from '../provider-group/sessionPrefs.js';
import { countProviderRunningTurns, type ProviderLocalLoadRoute } from '../provider-group/localLoad.js';
import { remoteAgentHostRunningProviders, resolveRemoteAgentHostClaudeSessionId } from '../remote-agent/host/service.js';
import {
  createProviderGroupService,
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  type ProviderGroupRoute,
  type ProviderGroupService,
  type ProviderGroupSessionRow,
  type ProviderGroupStartContext,
  type ProviderGroupTurnErrorHooks,
} from '../provider-group/service.js';
import { createProviderGroupHeldRecovery, createProviderGroupHeldTurnErrors } from '../provider-group/heldTurnErrors.js';
import { createProviderGroupHeldWorkerTerminals } from '../provider-group/heldWorkerTerminals.js';
import { providerGroupSwitchCause } from '../provider-group/failurePolicy.js';
import { listProviderGroups, readProviderGroup } from '../provider-group/store.js';
import { providerGroupReshare } from '../provider-group/reshareRuntime.js';
import {
  isRemoteProviderInvocationAllowed,
  setRemoteProviderInvocationEnabled,
} from '../maker-host/remote-provider-access-store.js';
import { registerModelFavoritesSync } from './modelFavoritesSync.js';
import { advanceRuntimeRecoveryNotice } from '../im/shared/runtimeRecoveryNotice.js';
import { removeBotImConnectionsForBot } from '../im/shared/botImConnectionRuntime.js';
import { configureBotImLaneRuntime } from '../im/shared/botImLaneRuntime.js';
import { markImSessionManualRouteOverride } from '../im/shared/manualRouteOverride.js';
import { configureAppDefaultModelSelection, inspectAppDefaultModel } from './appDefaultModelControl.js';
import type { BuiltinApiKeyBridgeDeps } from '../secrets/builtinApiKeyBridge.js';
import { setBotInvitationWelcomeDispatch } from './botInvitation.js';
import { createQueuedDispatchReceipts } from './queuedDispatchReceipts.js';
import { discardQueuedInvitationWelcomes } from './queuedInvitationWelcome.js';
import type { TurnUsageContext } from './turnUsageContext.js';
import { retainProviderPresentationAfterAuthChange } from '../maker-host/provider-presentation-store.js';
import { registerPluginListHandler } from './pluginListHandler.js';
import { initializeBotAuthorizationHost } from './botAuthorizationHost.js';
import { resolveBotAuthorizationDelivery, buildBotAuthorizationContinuation, commitBotAuthorizationInput, type BotAuthorizationInputGuard, getBotAuthorizationService } from './botAuthorizationService.js';
import { registerSessionSetModelHandler } from './sessionSetModelHandler.js';
import { refreshSubscriptionAccountModels } from '../maker-host/subscription-account-models.js';
import { syncSubscriptionAccountUsage } from '../usage/subscriptionAccountUsage.js';
import { clearXaiRateLimitSnapshot } from '../usageBroadcaster.js';
import { subscriptionAccountKind, subscriptionAccountState, loginSubscriptionAccount, logoutSubscriptionAccount, cancelSubscriptionAccountLogin, removeSubscriptionAccountCredentialsReversibly } from '../maker-host/subscription-account-auth.js';
import { isCodexAccountProvider, codexAccountState, codexAccountLoginName, loginCodexAccount, logoutCodexAccount, cancelCodexAccountLogin, removeCodexAccountCredentialsReversibly, retireCodexAccount } from '../maker-host/codex-account-auth.js';
import { projectRemoteBotDelegations } from './remoteBotDelegations.js';
/**
 * registerMakerIpc — 把 Maker Core 的能力暴露为 maker:* IPC channel。
 *
 * 设计：
 * - 单 maker 实例服务所有 BrowserWindow（Maker 是进程级单例）
 * - 事件流转发：每个 session 启动事件 forward loop，主动 push 到所有 window
 * - permission 流：renderer 收到 permission-request 后，调用 resolve-permission 回信
 *   （本轮 ClaudeAgent adapter 暂未接通到 SDK canUseTool，详见 claude-code-agent.ts 的 warn）
 *
 * 老的 cc-agent:* / codex:* IPC handler 完全不动，新链路与老链路并行。
 */

import { readCodexContextWindowInfo } from '../maker-host/codex-context-window.js';
import { readSshCodexModelList, assertSshCodexModel, isVerifiedSshCodexResume } from '../remote-ssh/codex-model-list.js';
import { prepareCodexCustomContextCatalog } from '../maker-host/codex-custom-context-catalog.js';
import { inferProviderIdForModel } from '../maker-host/provider-route.js';
import { bindGroupFastPolicy } from '../provider-group/fastPolicyRuntime.js';
import { resolveConfiguredContextWindow, contextWindowBudgetChangesEffectiveWindow, resolveDesktopModelContextProviderId, resolveSessionContextWindowBounds, readStoredSessionContextWindowBudget, applySessionContextWindowBudgetToCreateOpts } from '../maker-host/model-context-settings.js';
import { isSessionContextWindowBudgetCustomized, readSessionContextWindowBudget } from '../maker-host/session-context-budget-store.js';
import { MAX_CONTEXT_WINDOW_BUDGET, MIN_CONTEXT_WINDOW_BUDGET } from '../../shared/sessionContextWindowBudget.js';
import { getCodexHome } from '../maker-host/auth-adapters.js';
import { getCachedBinaryStatus } from '../agent-binaries/index.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  canHostControlPiSubagentRun,
  controlPiSubagentRuns,
  isPiSubagentTerminal,
  listPiSubagentRuns,
  piSubagentRunRoot,
} from '@cindy/maker-core/pi-subagent-runs';
import {
  PI_CACHE_RECOVERY_EXPECTATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT,
  INHERITED_CAPABILITY_SELECTION, MAIN_OWNED_SEND_CONTEXT, TurnDispatchRejectedError,
} from '@cindy/maker-core';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, readAutoReviewUserText, restoreAutoReviewSteerIntent, restoreAutoReviewUserIntent } from './autoReviewUserIntent.js';
import type {
  AgentEvent,
  AgentKind,
  Effort,
  ContextUsageData,
  InteractionDecision,
  InteractionRequest,
  MainOwnedSendContext,
  Maker,
  PermissionMode,
  SendOrigin,
  Session,
  SessionSendOptions,
  SessionSendResult,
  UserMessage,
} from '@cindy/maker-core';
import {
  actualSourceIdForModel,
  effectiveSourceIdForModel,
  isModelSelectableForNewRoute,
  buildUserProvider,
  mergeDiscoveredRuntimeModels,
  findCatalogModel,
  storedCustomProviderId,
  isLocalOnlyProviderForAgent,
  isOrganizationManagedProvider,
  supportsSubscriptionFastPolicy,
  type ProviderView,
} from '@cindy/model-providers';
import { createId } from '@paralleldrive/cuid2';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { normalizeOrcaWorkerLabel } from '@cindy/maker-shared/orca-team';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import {
  isProductTurnCompletionTailEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import {
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
  readInputDeliveryClientIds,
} from '@cindy/device-link';
import { and, asc, desc, eq, gte, inArray, isNull, like, lt, or, sql } from 'drizzle-orm';
import { applyScheduledModelSelection, createScheduledModelScope, createScheduledModelSelectionResolver, writeScheduledModelBaselineIfProfileCurrent, ScheduledModelSelectionBusyError, type ScheduledModelSelection, type ScheduledModelSelectionLease } from './scheduledModelSelection';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { recordTurnModelChange, type TurnModelIdentity } from './turnModelChange';
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { accessChatDisplayCache } from './chatDisplayCache.js';
import { accessBotGroupOutbox } from './botGroupOutboxStorage.js';
import {
  activeOwnerScopeKey,
  onAppSessionInvalidated,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirs.js';
import { resolveSessionProject } from '../mcp-integrations/projectManagement.js';
import { isRetainableProjectSession } from '../../shared/sessionSource.js';
import { initializePluginOauthCards } from '../plugin-oauth/cards.js';
import { currentOauthIdentityScope, loadOauthSigningKey } from '../plugin-oauth/desktopIdentity.js';
import { readDeviceLinkSettings, readLastKnownDeviceNames } from '../device-link/settings-store.js';
import { getDeviceLinkStatus, getMobileNotifyGeneration, sendMobileBotGroupNotify, sendMobileSessionNotify } from '../device-link/index.js';
import type { AgentMeta, Session as RendererSession } from '../../renderer/lib/ccAgent.types';
import {
  deriveAutoTitleSeed,
  isAutomaticInputOriginKind,
  normalizeAgentInputClearBoundaryMs,
  serializeSessionReferencePayload,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  HOST_ONLY_AGENT_PREFIX,
  type AgentInputClearBoundaryOpts,
  type AgentInputCreateOpts,
  type AgentInputQueuedMessage,
  type AgentInputSessionRef,
  type AgentInputSessionReferenceContext,
} from '../../shared/agentInputQueue.js';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { normalizeWorkingDirForProjectSettings } from '../../shared/workingDir.js';

import {
  applyWithVerifiedModelWindow,
  buildDeferredRuntimeSelectionProfile,
  nextDeferredModelWindowRetry,
  planUserRuntimeModelSwitch,
  shouldSkipColdPiWindowRehydration,
} from '../../shared/runtimeModelSwitchGate.js';
import type { DesktopCommandContext } from '../commands/index.js';
import { getDesktopCommandRegistry } from '../commands/index.js';
import {
  initGithubIssueSubmit,
  IssueConfirmBridge,
  type IssueConfirmInteractionSnapshot,
} from '../github-issue/index.js';
import {
  initGhostGrantConfirmBridge,
  type GhostGrantConfirmInteractionSnapshot,
} from '../cindy-brain/ghostGrantConfirmBridge.js';
import { createFeishuDesktopConfirmNotifier } from '../im/desktopConfirmNoticeWiring.js';
import { buildInputHandoffNoticeText } from '../im/desktopConfirmNotice.js';
import { sendInputHandoffChannelNotice, notifyInputHandoffOnce, forgetInputHandoffNotice } from '../im/shared/inputHandoffChannelNotice.js';
import { bindingStore } from '../im/binding.js';
import { isHeadlessGhostSetupTurn } from '../mcp-integrations/ghostSetupInteractionSurface.js';
import {
  initGhostSetupInteractionBridge,
  parseGhostSetupInteractionCommand,
  parseGhostSetupInlineSubmitRequest,
  projectPendingInteractionsForRemote,
  type GhostSetupInteractionResponseTarget,
  type GhostSetupInteractionSnapshot,
} from '../cindy-brain/ghostSetupInteractionBridge.js';
import { initGhostSetupCoordinator } from '../cindy-brain/ghostSetupCoordinator.js';
import { classifyGhostVisibility } from '../cindy-brain/ghostVisibility.js';
import { resolveSafe as resolveCindyMediaUrl } from '../cindy-media/blobStore.js';
import { companionAvatarCache } from '../companion-cloud/avatarCacheHost.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { removeRefs as removeMediaRefs } from '../cindy-media/ledger.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { toolNotFoundMessage } from '../cindy-brain/pipeDispatcher.js';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';
import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';
import {
  executeGhostSetupAction,
  executeGhostSetupInlineAction,
  bindGhostSetupConnectionAction,
  findGhostForInstanceId,
  ghostInstallMutationTargetFor,
  getGhostManager,
  getGhostPipeDispatcher,
  getGhostSetupAssessment,
  remotePluginSettings,
  isGhostAvailableForActiveSession,
} from '../cindy-brain/index.js';
import {
  hasDeliveryNamespace,
  installedGhostStoragePart,
} from '../../shared/pluginIdentity.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererEvent,
} from '../security/trustedAppRenderer.js';
import {
  initRenameSessionsConfirm,
  RenameSessionsConfirmBridge,
  type RenameSessionsConfirmInteractionSnapshot,
} from '../session-title-rename/index.js';
import {
  clearUserBrowserMarksForSession,
  getBrowserAvailability,
  openBrowserForLogin,
} from '../mcp-integrations/browser.js';
import { readComputerStatusForSettings, type ComputerStatusRequest } from './computerStatusHandler.js';
import { isBrowserOpenForLoginError } from '../../shared/browserBackend.js';
import {
  getActiveCodexBridgeInstanceId,
  getActiveCodexBridgeServerNames,
  shutdownCodexEnvironment,
} from '../mcp-integrations/codexEnvironment.js';
import { invalidatePiEnvironment } from '../mcp-integrations/piEnvironment.js';
import { REMOTE_MEMORY_SERVER_NAME, REMOTE_BOT_HELPER_SERVER_NAME } from '../mcp-integrations/codexHttpBridge.js';
import { getRemoteMcpBridgeToken } from '../mcp-integrations/remoteMcpBridgeToken.js';
import {
  checkComputerDriverUpdate,
  cancelComputerDriverPermissionGrant,
  getComputerDriverAppBundlePath,
  getComputerDriverAppIcon,
  getComputerDriverStatus,
  grantComputerDriverPermissions,
  installComputerDriver,
  listComputerWindowsForAtMention,
  pauseComputerDriverPermissionProbe,
  updateComputerDriver,
} from '../mcp-integrations/computer.js';
import { getRsbBrowserBridge } from '../rsb-browser-bridge/index.js';
import {
  closeComputerPermissionGuideWindow,
  finishComputerPermissionAppDrag,
  getComputerPermissionGuideStatus,
  openComputerPermissionPaneForStatus,
  isComputerPermissionGuideWebContents,
  refreshComputerPermissionGuideWindow,
  seedOpenedPermissionPane,
  showComputerPermissionGuideWindow,
  startComputerPermissionAppDrag,
} from '../computer-permission-guide/window.js';
import { parseComputerPermissionGrantRequest } from '../computer-permission-guide/request.js';
import { shouldUseComputerPermissionGuide } from './computerPermissionGuideEligibility.js';
import {
  resolveSessionQueueCounts,
  type SessionQueueInspectionEntry,
} from './sessionQueueInspection.js';
import {
  createSessionControlService,
  sessionQueueOriginForDispatcher,
} from './sessionControlService.js';
import {
  createQueueReorderAdapter,
  type SessionQueueMoveResult,
  type SessionQueueSteerResult,
} from './sessionQueueControl.js';
import {
  createSessionBindingLifecycle,
  createSessionCloseTeardown,
  finalizeSessionClose,
  runSessionCloseCleanup,
} from './sessionBindingLifecycle.js';
import { readCanonicalSessionActivity } from './sessionActivityProjection.js';
import {
  listAtBrowserTabs,
  parseAtContextCatalogRequest,
  readAtDesktopWindows,
  resolveAtBrowserTabSessionId,
} from './atContextCatalog.js';
import {
  finalizeAtProjectAgentResources,
  listAtProjectAgentResources,
  supportsAtProjectAgentResources,
} from './atAgentCatalog.js';
import * as imageCacheStore from '../imageCacheStore.js';
import * as cindyChatAttachments from '../cindy-media/chatAttachments.js';
import { materializeSshRemoteMedia } from '../file-browser/ssh-media.js';
import { readGeneratedImageFile, MAX_GENERATED_IMAGE_BYTES } from '../cindy-media/generatedMedia.js';
import { createGeneratedImageDelivery } from '../cindy-media/generatedImageDelivery.js';
import { authorizeSharedTaskHistory, liveSharedTaskTarget } from '../remote-agent/controller/providerShareTaskLocation.js';
import { resolveRemoteAgentTarget } from '../device-link/providerShareGuest.js';
import { setGeneratedImageRecovery } from '../cindy-media/generatedImageRecovery.js';
import {
  getCurrentDbClientSnapshot,
  getDbClient,
  isDbClientNotReadyError,
  tryGetDbClient,
} from '../localDb/client/current.js';
import { createBotRuntimeRestoreCoordinator } from './botRuntimeRestore.js';
import { createWorkingDirectoryRecovery, isUnavailableFilesystemError } from './workingDirectoryRecovery.js';
import { createWorkingDirectoryPreflight } from './workingDirectoryPreflight.js';
import { allocateDialogueRecoveryWorkspace, findDialogueRecoveryWorkspace, requiredDialogueRecoveryRoot } from './dialogueRecoveryWorkspace.js';
import { workdirDiagnosticContext, workdirDiagnosticErrorCode } from '../workdirDiagnostics.js';
import { statWorkingDirectory, mkdirWorkingDirectory, realpathWorkingDirectory, findSimilarWorkingDirectory } from '../workdir-probe-host/index.js';
import { getMessagesForHistory } from '../localDb/chatHistoryReader.js';
import {
  awaitAgentInputQueueSnapshotPersistence as awaitQueuedSnapshotWrite,
  loadAgentInputQueueSnapshot,
  loadAgentInputQueueSnapshotCounts,
  saveAgentInputQueueSnapshot,
  saveCancelledInputDelivery,
  readInputDeliveryReceipts,
  hasInputDeliveryCancellation,
} from '../localDb/agentInputQueueSnapshots.js';
import {
  ensureDialogueWorkspaceDir,
  dialogueWorkspaceRoots,
  isManagedDialogueWorkspace,
} from '../localDb/dialogueWorkspace.js';
import {
  broadcastMessageRow,
  broadcastMessageAgentMetaUpdate,
  broadcastMessageDeleted,
  commitContextRebuild,
  commitMessageDeletion,
  createMessage as createDbMessage,
  findLatestContextRebuildMeta,
  rewindPersistedUserMessageAfterClear,
  findParkedEngineSession,
  getMessageDeletionTarget,
  listMessagesForAgentHandoff,
  findLatestUserMessageForRebuild,
  patchMessageAgentMeta,
  readPiUserEntry,
  supersedeRetriedUserTurn,
  updateMessageContent,
} from '../localDb/ipc/messages.js';
import { invalidateWorkersByLeadSingleFlight } from '../localDb/ipc/orcaWorkerListSingleFlight.js';
import { messageToCamel, setSessionRuntimeProjector } from '../localDb/mapper.js';
import { visibleMessageText, visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure.js';
import { buildReviewPrompt } from '../reviewer/reviewPrompt.js';
import { resolveReviewScope, withSessionReviewWorkspace } from '../git-review/scopeResolver.js';
import { selectReviewWorkspace, shouldSelectReviewWorkspace } from '../reviewer/reviewWorkspaceSelection.js';
import {
  additionalReviewRepositoriesAreCurrent,
  loadAdditionalReviewRepositories,
  resolveReviewRepoRoot,
  type LoadedReviewRepository,
  type SkippedReviewRepository,
} from '../reviewer/reviewAdditionalRepositories.js';
import {
  listReviewHistoricalAttachments,
  loadReviewEvidence,
  readReviewContextFingerprint,
  reviewBranchBaselineIsCurrent,
  reviewWorkspaceFingerprintIsCurrent,
  resolveReviewArtifactPath,
  SensitiveReviewPathError,
} from '../reviewer/reviewEvidence.js';
import {
  authorizeReviewExplicitArtifacts,
  ReviewArtifactAuthorizationError,
  type ReviewArtifactConfirmationItem,
} from '../reviewer/reviewArtifactAuthorization.js';
import { confirmReviewArtifacts } from '../reviewer/confirmReviewArtifacts.js';
import { configureOutboundReviewPreparation } from './reviewOutboundInput.js';
import { assertRemoteBotInvocationAllowed } from '../device-link/remoteBotSessionBoundary.js';
import {
  cleanupOrphanedReviewArtifactSnapshots,
  prepareStableReviewArtifactSnapshots,
} from '../reviewer/reviewArtifactSnapshot.js';
import {
  fingerprintReviewArtifacts,
  ReviewArtifactFingerprintChangedError,
  ReviewArtifactFingerprintLimitError,
} from '../reviewer/reviewArtifactFingerprint.js';
import { reviewChangeSetContentPaths, usableReviewChangeSet } from '../reviewer/reviewEvidenceSafety.js';
import { enforceReviewCreateOptions } from '../reviewer/reviewSessionPolicy.js';
import { reviewSourceIdentityMatches } from '../reviewer/reviewSourceIdentity.js';
import { buildReviewSessionTitle } from '../reviewer/reviewSessionTitle.js';
import { buildReviewFollowUpMessage, buildReviewInputSummary } from '../reviewer/reviewFollowUp.js';
import { listSessionTouchedDirsLive } from '../git-context/sessionDirResolver.js';
import {
  readReviewRunFromAgentMeta,
  type ReviewRunMeta,
  type ReviewRunOwner,
} from '../../shared/reviewRun.js';
import {
  createRetryableReviewInitialization,
  hasReviewOwnerProcessEnded,
  shouldFailInterruptedReview,
} from '../reviewer/reviewRunRecovery.js';
import {
  startReviewOwnerLiveness,
  type ReviewOwnerLivenessHandle,
} from '../reviewer/reviewOwnerLiveness.js';
import {
  discardInvalidReviewSourceLease,
  readPersistedReviewSourceLease,
  releaseReviewSourceLease,
  tryAcquireReviewSourceLease,
} from '../reviewer/reviewSourceLease.js';

import { broadcastSubagentRunsChanged } from '../localDb/ipc/subagentRuns.js';
import { resolveGhostFsSessionSnapshot } from './ghostFsSessionSnapshot.js';
import { clearSubagentObservationRewindState } from '../subagentObservationRewindFence.js';
import {
  applyAgentSwitchToSessionRow,
  applyAgentSwitchResumeFallbackAtomically,
  broadcastSessionPatched,
  setSessionStatusPatchedListener,
  touchSessionActivityInDb,
  captureSessionRecycleScope,
  clearSessionContextInDb,
  createSessionRemoteHostIdReader,
  getSessionRowSnapshot,
  getSessionFsSnapshot,
  getSessionRowSnapshotStrict,
  commitProvisionalSession,
  discardProvisionalSessionRow,
  persistSessionFields,
  recycleSessionWorktreeForStatusChange,
  restoreArchivedSessionForSend,
  scheduleWorktreeRecycleForStatusChange,
  setSessionRuntimeCleanup,
} from '../localDb/ipc/sessions.js';
// sidebar-card-mode: turn-done 后刷新列表预览,并按需生成置顶卡片摘要

import {
  addOrUpdateWorker,
  archiveSingleWorkerSession,
  archiveWorkersByTeam,
  createActiveTeam,
  getActiveTeamByLead,
  getSessionOrcaRole,
  getWorkerLink,
  isActiveWorkerStatus,
  isOrphanedTeamInit,
  listWorkersByLead,
  markTeamEnded,
  markWorkersStatusByTeam,
  markWorkerIdleIfStatus,
  restoreWorkerDoneIfIdle,
  reconcileInactiveTeamWorkersForLead,
  releaseWorkerCreationReservation,
  removeWorker,
  renewWorkerCreationReservation,
  reserveWorkerCreation,
  setRemoteWorkerStatusProvider,
  setSessionOrcaRole,
  setWorkerFocus,
  updateWorkerIdentity,
  updateWorkerStatus,
} from '../localDb/orcaTeamStore.js';
import {
  botLifecycleEvents,
  botProfileVersions,
  botProfiles,
  botSessionLinks,
  messages,
  orcaTeams,
  orcaWorkers,
  orcaWorkerCreationReservations,
  sessions,
  schedules,
} from '../localDb/schema.js';
import { nextBotModelRoute, normalizeBotModelChain, type BotModelRoute } from '../../shared/botModelChain.js';
import { createBotModelRouteApplier, createBotModelRouteReconciler } from './botModelRouteReconciler.js';
import {
  cindyAutoRouteToFollow,
  followMovedCindyAutoRoutes,
  stagedCindyAutoSwitch,
} from './cindyAutoRouteFollow.js';
import { readEffectiveBotModelChain, readEffectiveBotModelSelection } from '../maker-host/bot-model-chain-settings-store.js';
import {
  isOrcaWorkerPermissionMode,
  type OrcaWorkerPermissionMode,
} from '../../shared/orca-worker-permission-mode.js';
import { t } from '../i18n.js';
import { createLogger } from '../logger.js';
import { createColdPiRehydrationForWindowVerification, classifyColdPiRehydrationOutcome } from './coldPiRehydration.js';
import { ColdPiRehydrationError, logColdPiRehydrationFailure, reportColdPiRehydrationFailure } from './coldPiRehydrationFailure.js';
import {
  desktopClaudeAuthAdapter,
  desktopCodexAuthAdapter,
  readClaudeApiKey,
} from '../maker-host/auth-adapters.js';
import { prepareSharedProjectSkillLinks } from '../maker-host/shared-global-skills.js';
import {
  activeCindyBuiltInAgentSkills,
  builtInSkillDescriptors,
} from '../maker-host/built-in-skills.js';
import { isCindySkillEnabled, readDisabledSkillPaths, skillActivationKey } from '../skillhub/activationPreferences.js';
import {
  parseDirectLearnInvocation,
  canGrantUnqualifiedClaudeLearnInvocation,
  type CindyLearnInvocationGrant,
} from '../learn-host/invocationGrant.js';
import { ensurePiManagerInstalled } from '../maker-host/pi-manager-client.js';
import {
  setRemoteCodexLiveTurnChecker,
  setRemoteSessionStartEnsure,
  getRemoteCcTurnSettledHandler,
  getRemoteCcStaleQuery,
} from '../maker-host/remote-session-start-ensure.js';
import { getCodexProxyAuthInjectionState } from '../maker-host/codex-proxy-host.js';
import {
  readCollaborationSettings,
  readCollaborationSettingsState,
  resetCollaborationSettings,
  writeCollaborationSetting,
} from '../maker-host/collaboration-settings-store.js';
import {
  readAgentResourceSettingsState,
  resetAgentResourceSettings,
  writeAgentResourceSetting,
} from '../maker-host/agent-resource-settings-store.js';
import { createAgentResourceSettingsIpc } from './agent-resource-settings-ipc.js';
import {
  createBotDelegationService,
  discardDelegationQueuedInputs,
  hasExplicitSessionTaskModel,
  type BotDelegationService,
} from './botDelegationService.js';
import { createBotSessionTaskRouteBridge } from './botSessionTaskRouteBridge.js';
import {
  createBotDirectMessageService,
  type BotDirectMessageService,
} from './botDirectMessageService.js';
import { createBotGroupChatService, settleBotGroupLaneTerminal, type BotGroupChatService, type BotGroupChatServiceDeps, type BotGroupLaneTerminal } from './botGroupChatService.js';
import { settleClosedBotGroupTurn, settleUndispatchedBotGroupTurn } from './botGroupRuntimeFailure.js';
import { withChatServer } from './chatServer.js';
import { createSqliteChatHistoryStore } from './chatHistoryStore.js';
import { showDesktopChatMessage, getDesktopNotificationsEnabled } from '../notificationService.js';
import { companionHomes, isCompanionShadowed } from '../companion-cloud/homes.js';
import { createCompanionCloudHost } from '../companion-cloud/host.js';
import { activeCompanionCloud } from '../companion-cloud/runtime.js';
import { companionCloudView } from '../companion-cloud/view.js';
import type { CompanionCloudActionResult, CompanionCloudFailureCode, CompanionHomeChoices, CompanionMergeResult, CompanionSwitchOptions } from '../../shared/companionCloud.js';
import { createBotGroupPlanDecider } from './botGroupPlanDecider.js';
import { botGroupMembersVisibleRemotely, registerBotGroupRemoteResourceProvider } from './botGroupRemoteResourceProvider.js';
import { broadcastBotGroupRemoteResourceChanged } from './botGroupRemoteResourceInvalidation.js';
import { getBotGroupStepNotificationBody, getInputHandoffNotificationBody } from '../sessionNotificationCopy.js';
import { readSessionTitle } from '../im/shared/controlProjects.js';
import { readSessionNotificationPreview } from '../localDb/sessionNotificationPreview.js';
import { createBotGroupWorkDir } from './botGroupWorkDir.js';
import { createBotGroupAttachmentStore } from './botGroupAttachments.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { getEffectiveAuxiliaryModelChainSnapshot, getEffectiveAuxiliaryModelRefs } from '../utility-model/resolveAuxiliaryModelChain.js';
import { auxiliaryChainSessionCandidates, pluginTaskRouteAttempts, pluginTaskSelectionIsOpen } from './pluginTaskDefaultRoute.js';
import { validateExistingLocalProjectDirectory } from '../mcp-integrations/createProject.js';
import { gitExec } from '../worktree/gitExec.js';
import { BOT_GROUP_CLIENT_ID_PREFIX } from '../../shared/botGroupChat.js';
import { syncBotLanePermission, syncBotLinkedLanePermissions } from './botPermissionSync.js';
import { ensureBotGroupLaneSession } from '../localDb/ipc/bots.js';
import { restartBotRuntime } from './botRuntimeRestart.js';
import { registerBotLifecycleHandlers } from './botLifecycleService.js';
import { isSessionPermissionMode, persistPermissionModeWithoutRuntime } from './sessionPermissionPersistence.js';
import { withSessionPermissionChange } from './sessionPermissionChange.js';
import { withBotPermissionChange } from './botPermissionDispatch.js';
import { updateBotRoutineLifecycle, readRoutineLaneModel } from '../routines/service.js';
import {
  createBotCompactRuntimeRefreshCoordinator,
  prepareBotCapabilityEpochBeforeSend,
  refreshBotRuntimeAfterModelSelection,
  replaceBotRuntimeAfterPreflight,
  type BotCompactBoundary,
  type BotCompactRuntimeRefreshOutcome,
  type BotCompactRuntimeSession,
} from './botCompactRuntimeRefresh.js';
import {
  pruneWithdrawnWorkingMemoryForSession,
  pruneWorkingMemoryForSession,
} from './botWorkingMemory.js';
import { listBotRecallSessionIds } from '../localDb/botHistoryScope.js';
import { createWireNoteMemory } from './wireNoteMemory.js';
import { isBotCanonicalReplacementBusy } from './botCanonicalReplacementGuard.js';
import { configureBotCanonicalReplacementCoordinator } from './botCanonicalReplacementCoordinator.js';
import { configureBotModelSelectionCoordinator, createBotModelSelectionCoordinator } from './botModelSelectionCoordinator.js';
import { botSessionInputBlockReason, isShadowedCompanionSession, SHADOWED_COMPANION_INPUT_MESSAGE } from './botSessionInputGuard.js';
import { configureBotRuntimeEpochRefreshRequest } from './botRuntimeEpochRefreshSignal.js';
import { createGitSnapshotCoordinator } from '../maker-host/git-snapshot-host.js';
import {
  cancelCodexAuthModeChange,
  ensureCodexMcpBridgeStartedForRemote,
  finalizeCodexAfterAuthModeChange,
  getMaker,
  handleRemoteWorkerBridge,
  listCodexGatewayHostKeys,
  refreshCodexGatewayHost,
  setCodexGatewayKeyRefreshHook,
  listSshCodexProviders,
  disposeRemoteCodexHostAfterRestart,
  getMakerIfReady,
  getPluginRegistry,
  isBotToolsetAvailable,
  listBotRuntimeMcpServers,
  preflightBotRuntimeResources,
  prepareCodexForAuthModeChange,
  prepareCodexForCustomProviderHostChange,
  restartCodexAfterAuthModeChange,
  setBeforeLocalCodexSessionStartHook,
  setBotCapabilityAgentKindResolver,
  setModelContextRuntimeRefreshListener,
  setAutoReviewContextResolver,
} from '../maker-host/index.js';
import {
  readMemorySettingsState,
  resetMemorySettings,
  type MemorySettings,
  writeMemorySetting,
} from '../maker-host/memory-settings-store.js';
import { GLOBAL_PLUGIN_IDS } from '../maker-host/plugins/types.js';
import {
  assertCollabProjectEnabled,
  resolveLocalCollabPolicyWorkingDir,
} from './collabProjectPolicy.js';
import type { GitSnapshotCoordinator } from '../git-snapshot/gitSnapshotCoordinator.js';
import {
  getRemoteNewMakerDefaults,
  getRemoteNewMakerDefaultsByVendor,
  getWorkerDefaultsFromNewMaker,
  getWorkerCreationSelection,
  getSelectedNewMakerRoute,
  getWorkerPermissionModeFromCreationPrefs,
  type ProviderModelMemorySnapshot,
  syncNewMakerDraftCache,
  setProviderModelMemoryCache,
  setThinkingEnabledInMemory,
  setWorkerCreationPrefsCache,
} from '../maker-host/newMakerDefaultsCache.js';
import {
  applyNewMakerWorktreeBranchPreference,
  getNewMakerWorktreeBranchPreference,
} from '../maker-host/newMakerWorktreeBranchPreferenceCache.js';
import {
  rehydrateCloseSuppression,
  withRehydrateCloseSuppressed,
} from '../maker-host/rehydrateCloseSuppression.js';
import { handleCloseSessionRequest } from './closeSessionRequest.js';
import {
  createOrcaIdleReleaseWatcher,
  ORCA_IDLE_RELEASE_STATUSES,
  type OrcaIdleReleaseWatcher,
} from './orcaIdleReleaseWatcher.js';
import { createOrcaWorkerResumeScheduler } from './orcaWorkerResumeScheduler.js';
import {
  createPiIdleReleaseWatcher,
  piIdleReleaseCandidateWhere,
  piIdleReleaseIdleSince,
  DEFAULT_PI_IDLE_RELEASE_MINUTES,
  type PiIdleReleaseWatcher,
} from './piIdleReleaseWatcher.js';
import {
  ackSessionTurnEndedDurable,
  hasAssistantProgressAfterMessage,
  getRecoveryContextSnapshot,
  markSessionTurnEnded,
  markSessionTurnEndedAfterBarrier,
} from '../localDb/sessionActiveTurn.js';
import {
  assertDesktopSendDispatched,
  createHostSendFailure,
  observeFireAndForgetSendOutcome,
  toDesktopSessionDispatchOutcome,
} from '../maker-host/send-outcome.js';
import {
  markSessionUsedProjectContext,
  readSessionExtraDirsFromDb,
  readSessionWritableDirsFromDb,
  readSessionWorkingDirFromDb,
  readSessionWorkingDirRow,
  listVisibleActiveSessionDirectoryGrants,
} from '../maker-host/session-storage.js';
import { libraryExtraDirSyncTargets } from './libraryExtraDirSyncTargets.js';
import {
  captureDeferredTurnError,
  clearSessionPersistState,
  clearSessionThinkingSnapshots,
  consumeLastAssistantPersistId,
  consumeLastTopLevelAssistantPersistId,
  drainPersistQueue,
  enqueueDurableWrite,
  flushAssistantBlock,
  flushOrphanToolResults,
  getLastAssistantTranscriptUuid,
  getSessionDbAgentKind,
  getSessionTextSnapshot,
  markAssistantTurnFailed,
  noteSessionAgentKind,
  noteSessionClearBoundary,
  onInteractionMessage,
  onInteractionResolved,
  clearCodexPlanRowsForSession,
  sealAssistantBlockForLateFinal,
  markAutoResumeOutcome,
  onTurnErrorEvent,
  persistDeferredTurnError,
  prepareSyntheticToolEventForBroadcast,
  redactToolInputForUntrustedBoundary,
  resetTurnPersistState,
  saveTurnStartedAtForDeferred,
  type DeferredTurnErrorRow,
} from '../messagePersistBroadcaster.js';
import { ensureCcManagerInstalledOrInstall } from '../remote-ssh/cc-manager-install.js';
import {
  ensureRemoteCodexMcpBridge,
  hasPendingRemoteMcpDrift,
} from '../remote-ssh/codex-remote-mcp.js';
import {
  hasPendingAgentProxyReconcile,
  reconcileCodexAgentProxyEnv,
  setAgentProxyLiveTurnChecker,
} from '../remote-ssh/agent-proxy.js';
import {
  ensureRemoteAgentInstalledOrInstall,
  ensureRemoteHostReady,
  getRemoteSshPool,
  broadcastSilentInstallStatus,
  probeRemoteWorkingDirectory,
} from '../remote-ssh/index.js';
import { recordSessionContextSnapshot } from '../sessionSpendBroadcaster.js';

import { broadcastReferenceModelPricing } from '../usage/referenceModelPricing.js';
import {
  clearModelPriceOverride,
  stageProviderModelPriceOverridesClear,
  readModelPriceOverrideView,
  setModelPriceOverride,
} from '../usage/modelPriceOverrideStore.js';
import { ClaudeOutputLagTimingGuard, type ModelUsageCumulative } from '../usage/modelUsageDelta.js';

import { type RegionalMoney } from '../../shared/regionalMoney.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';
import {
  listPiRuntimePaletteCommands,
  mergePiPackageCommands,
  shouldListPiPackageCommands,
  type PiPackageMutationRequest,
} from '../../shared/piPackages.js';
import {
  listManagedPiPromptCommands,
  listPiPackages,
  mutatePiPackage,
  onPiPackagesChanged,
  piPackageMutationFailureCategory,
  piPackageMutationMayHaveChangedState,
  type PiPackageRuntimeInvalidationPhase,
} from '../maker-host/pi-package-store.js';
import {
  invalidateLocalPiPackageRuntimes,
  invalidateLocalPiPackageRuntimesForObservedChange,
} from '../maker-host/pi-package-runtime-invalidation.js';
import {
  issuePiPackageMutationGrant,
  piPackageMutationNeedsGrant,
} from '../maker-host/pi-package-mutation-grant.js';
import { onCodexAutoResetRestored, readXaiSubscriptionUsageSnapshotForDeviceLink, readClaudeSubscriptionUsageSnapshotForDeviceLink, readCodexAccountUsageSnapshotWithWebRefresh, readCodexRateLimitsForHost } from './usage.js';
import { requireEnum, requireObject, throwIpcError } from '../utils/ipcValidate.js';
import { applyPersistedCindyMakeMarker } from './cindyMakeSessionStart.js';
import { assertCindyMakeEnabled, assertCindyMakeSessionAvailable } from '../cindy-make/featureGate.js';
import { CINDY_MAKE_SESSION_SOURCE } from '../../shared/cindyMakeSession.js';
import { cindyMakeManager } from '../cindy-make/manager.js';
import { assertCindyMakeWorkspace, withCindyMakeProjectUse } from '../cindy-make/projectAccess.js';
import { isCindyMakeWorktreePath, isCindyMakeManagedWorktreePath } from '../cindy-make/sourcePaths.js';
import { assertCindyMakeTaskReady, configureCindyMakeTaskSender, CINDY_MAKE_TASK_DISPATCH } from '../cindy-make/taskRuntime.js';
import {
  finishUpstreamMergeTurn,
  interruptUpstreamMergeTurn,
  prepareUpstreamMergeTurn,
} from '../cindy-make/upstreamMergeRuntime.js';
import { isIpcError, type IpcErrorCode } from '../../shared/ipc-errors.js';
import { piPackageCommandDiagnostic } from '../maker-host/pi-package-diagnostic.js';
import {
  runPiPackageListIpcBoundary,
  runPiPackageMutationIpcBoundary,
} from './piPackageMutationIpc.js';
import { dbToMakerAgentKind, makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import { normalizeSessionContextWindowBoundsRoute } from '../../shared/sessionContextWindowBounds.js';
import { readWorkflowProgressForSession } from '../workflow-progress/reader.js';
import { readSessionBackgroundTaskOutputTail } from '../background-task-output/reader.js';
import { AgentInputCoordinator, markManualSchedulerContinuation } from './agent-input-coordinator.js';
import { bindSilentStopContinuationGeneration } from './silentStopContinuationBinding.js';
import { notePromptPredictionSessionStopped } from './promptPredictionStopLedger.js';
import {
  estimateReferenceTokens,
  MAX_REFERENCE_MESSAGES,
  MAX_REFERENCE_TOKENS,
  MAX_SESSION_REFERENCES,
  resolveSessionReferences,
} from './sessionReferenceResolver.js';
import { registerAndroidAutomationHandlers } from './androidHandlers.js';
import { MAKER_INVOKE, MAKER_PUSH, MAKER_SEND } from './channels.js';
import type { CollabDispatchOutcome } from './collabSendOutcome.js';
import {
  AcceptedCallbackDispatchCancelled,
  runAcceptedCallback,
} from './acceptedCallbackRunner.js';
import { GroupToolAuthorizationError } from './botGroupToolAuthorization.js';
import { createElectronIpcHandlerRegistry } from './electronIpcRegistry.js';
import { refreshCodexMcpEnvironment } from './codexMcpRefresh.js';

import {
  excludeDirectoryGrantConflictsWithSlots,
  extraDirsForRuntime,
  directoryGrantsForRuntime,
  libraryRootForRuntime,
  isLibraryExtraDirSlot,
  libraryExtraDirSlot,
  libraryRootFromSlot,
  splitExtraDirSlots,
  validateExtraDirs,
} from './extraDirsValidator.js';
import {
  applyRemoteDirectoryGrantUpdate,
  isPersistedDirectoryGrantSubset,
} from './remoteDirectoryGrantUpdate.js';
import { consumeWritableDirectoryPickerGrants } from './writableDirectoryPickerGrant.js';
import {
  prepareHandoffWorktree,
  shouldRecycleHandoffWorktreeOnFailure,
} from './handoffWorktree.js';
import { validateHandoffWorkingDir } from './handoffWorkingDir.js';
import { registerProjectPluginPolicyHandlers } from './projectPluginPolicyHandlers.js';
import { registerLocalModelHandlers } from '../local-model-runtime/ipc.js';
import { ensureManagedOllamaReadyForSession } from '../local-model-runtime/preflight.js';
import {
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
  TurnChangeSetActionError,
  applyTurnChangeSetAction,
  beginTurnChangeSet,
  clearPendingTurnChangeSets,
  finalizeTurnChangeSet,
  getTurnChangeSets,
  listTurnChangeSets,
  noteTurnDiffEvent,
  normalizeTurnChangeSetWorkspaceKey,
  waitForTurnChangeSetSeal,
} from '../turn-change-set/store.js';
import { registerPrecreatedWorktreeDiscardHandler } from './precreatedWorktreeDiscardHandler.js';
import { registerNewMakerWorktreePreferenceHandler } from './newMakerWorktreePreferenceHandler.js';
import { registerNewMakerWorktreeBranchPreferenceHandler } from './newMakerWorktreeBranchPreferenceHandler.js';
import {
  resolveFreshSourceBranch,
  getManagedWorktreeReadinessForSession,
  WorktreeManager as worktreeManager,
  worktreeStore,
} from '../worktree/index.js';
import type { WorktreeMeta } from '../worktree/types.js';
import {
  createOrcaInterAgentDispatcher,
  type DispatchOrcaInterAgentMessageParams,
  type DispatchOrcaInterAgentMessageResult,
  type OrcaInterAgentDispatcher,
  type OrcaInterAgentMessageSource,
} from './orcaInterAgentDispatcher.js';
import { resolveOrcaImageAttachmentInput } from './orcaImageAttachments.js';
import { OrcaWorkerPermissionConfirmBridge } from './orcaWorkerPermissionConfirmBridge.js';
import { assertTaskActionCurrent, captureTaskActionGuard, bindTaskActionInput, hasTaskActionAuthorization, taskActionInputGuard, taskActionPrincipal, settleTaskActionInput, TaskActionAuthorizationError, type TaskActionDeliveryGuard, type TaskActionConfirmation } from './taskActionAuthorization.js';
import {
  getOrcaWorkspaceInfoReadOnly,
  getOrcaWorkerDiagnosticStatusReadOnly,
  readOrcaWorkerOutputReadOnly,
} from './orcaDiagnostics.js';
import { readLatestWorkerTurnError } from './orcaTurnErrorQuery.js';
import { startOrcaTeamWithPermissionGate } from './orcaStartTeamPermissionGate.js';
import { createWorkerCreationPrefsSyncHandler } from './workerCreationPrefsSyncHandler.js';
import {
  containsManagedAttachment,
  createMakerSendTransaction,
  prepareDirectoryGrantsForBootstrap,
  stampTrustedDeviceLinkQueuedOrigin,
  stampTrustedDesktopQueuedOrigin,
  TRUSTED_DESKTOP_QUEUE_ORIGIN,
} from './makerSendTransaction.js';
import { createAgentPrewarmer, isAgentPrewarmEligible } from './agentPrewarm.js';
import { isProvisionalSession } from '../localDb/provisionalSessions.js';
import { findLatestAssistantTranscriptUuid } from './latestAssistantTranscriptUuid.js';
import {
  installDesktopInteractionHandler,
  installInteractionLifecycleObserver,
  noteInteractionRouteSteer,
} from './interactionRouter.js';
import { createSharedPermission, type SharedPermission } from './sharedPermission';
import { registerMakerMessageDeleteHandler } from './messageDeleteHandler.js';
import {
  cleanupOrphanedTempAttachments,
  cleanupSessionTempAttachments,
  configureTempAttachmentOwner,
  normalizeUserMessage,
  materializeDirectSendOssAttachments,
  materializeQueuedOssAttachmentsDeferred,
  collectQueuedAttachmentRefs,
} from './normalizeAttachments.js';
import { QueuedAttachmentOwnershipRegistry } from './queuedAttachmentOwnership.js';
import { prepareRemoteReviewAttachments } from './reviewRemoteInput.js';
import { AGENT_ISLAND_DISPLAY_CONFIG } from '../agent-island/displayConfig.js';
import {
  shouldClearAgentIslandSessionForOrcaWorker,
  shouldNotifyAgentIslandForSession as shouldNotifyAgentIslandForSessionByPolicy,
} from '../agent-island/notificationPolicy.js';
import { getAgentIslandService } from '../agent-island/service.js';
import { createOrcaLifecycleService, ORCA_WORKER_READY_MESSAGE } from './orcaLifecycleService.js';
import { buildUiAssignmentInitialTask } from './orcaUiAssignment.js';
import {
  createOrcaUiAssignmentDispatchClaims,
  createOrcaUiAssignmentHistoryGate,
} from './orcaUiAssignmentHistoryGate.js';
import { orcaModelDiscoveryFailure, throwOrcaServiceFailure } from './orcaServiceFailure.js';
import {
  captureOrcaDeliveryBaselines,
  createOrcaTeamService,
  evaluateOrcaDeliveryScope,
  findFocusTargetWorker,
  type InterruptWorkerResult,
  type ListWorkerQueuedMessagesResult,
  type MergeWorkerQueuedMessagesResult,
  type MoveWorkerQueuedMessageResult,
  type OrcaTeamService,
  type OrcaWorkerEffort,
  type SendToWorkerResult,
  type SteerWorkerQueuedMessageResult,
  type WorkerQueuedMessageControlResult,
  type WorkerTerminalTurnCapture,
} from './orcaTeamService.js';
import {
  agentDeviceCatalogFailure,
  createOrcaWorkerCreationService,
  pickWorkerAgentDeviceId,
} from './orcaWorkerCreationService.js';
import {
  resolveSendToSessionExecutionConfig,
  type SendToSessionExecutionOverrides,
} from './sendToSessionExecutionConfig.js';
import { registerOrcaWorkerControlHandlers } from './orcaWorkerControlHandlers.js';
import {
  clearOrcaMcpHydrated,
  isOrcaMcpHydrated,
  knownNonOrcaSessionIds,
  markOrcaMcpHydratedIfNeeded,
  markKnownNonOrcaIfApplicable,
} from './orcaMcpHydrationCache.js';
import {
  applyOrcaInstructions,
  synthesizeOrcaVendorOptionsFromDb,
} from './orcaSessionStartOptions.js';
import {
  clearManualInterrupt,
  forgetKnownOrcaWorkerSession,
  getManualInterrupt,
  isKnownOrcaWorkerSession,
  markKnownOrcaWorkerSession,
  markManualInterrupt,
  restoreManualInterrupt,
} from './orcaManualInterrupt.js';
import { tryInjectProjectContext } from './projectContextInject.js';
import { registerMakerSessionCreateHandler } from './sessionCreateHandler.js';
import {
  createOrcaRemoteWorkerHost,
  createOrcaRemoteWorkerSessionOpener,
  registerOrcaRemoteWorkerHandlers,
} from './orcaRemoteWorkerHost.js';
import { createOrcaRemoteWorkers, invokeDeviceValue, type OrcaRemoteWorkers } from './orcaRemoteWorkers.js';
import { listWorkerAgentLocations, readWorkerAgentLocations } from './workerAgentLocations.js';
import { createControlledModelCatalogReader } from './controlledModelCatalog.js';
import { CONTROLLED_MODEL_CATALOG_CHANNEL } from '../../shared/controlledModelCatalog.js';
import {
  ORCA_EXECUTION_DEVICES_CHANNEL,
  ORCA_REMOTE_WORKER_BRIDGE_CHANNEL,
  COMPANION_CLOUD_CAPS_CHANNEL,
  COMPANION_CLOUD_FLUSH_CHANNEL,
  COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_MERGE_CHANNEL,
  COMPANION_CLOUD_RECEIVE_VERSION,
  COMPANION_CLOUD_TARGETS_CHANNEL,
  COMPANION_CLOUD_VERSION,
  companionCloudCapsVersion,
  parseCompanionCloudRemoteActionResult,
  parseCompanionCloudRemoteTargets,
} from '@cindy/device-link';
import { INPUT_HANDOFF_LOCAL_CHANNEL, INPUT_HANDOFF_LOCAL_PICTURE_CHANNEL, type InputHandoffHolder, type InputHandoffSnapshot } from '@cindy/device-link';
import { getInputHandoffService, initInputHandoffService } from '../input-handoff/service.js';
import { closeInputHandoffAskpass, initInputHandoffAskpass } from '../input-handoff/askpass/index.js';
import { resolveGithubAuthRecovery } from '../input-handoff/askpass/githubRecoveryHost.js';
import { onQuit } from '../lifecycle.js';
import { isInputHandoffDisabledForSession } from '../input-handoff/botPolicy.js';
import { createMacHandoffDriver, readPictureQr } from '../input-handoff/macDriver.js';
import { supportsRemotePluginOauth } from '../plugin-oauth/runtime.js';
import {
  parseOrcaRemoteLead,
  serializeOrcaRemoteLead,
  type OrcaRemoteLead,
} from '../../shared/orcaRemoteWorker.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  isUserPendingAgentSwitchIntent,
  performSessionAgentSwitch,
  projectPendingAgentSwitchIntent,
  registerMakerSessionAgentSwitchHandler,
  relocateForFreshStart,
  settleSystemRouteSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps,
  type PendingAgentSwitchIntent,
} from './sessionAgentSwitchHandler.js';
import { pendingHarnessRuntimeMutation, setSessionRuntimeHarness } from './sessionRuntimeHarnessSelection.js';
import {
  COMPANION_SESSION_IDS_LIMIT,
  buildHandoffText,
  extractAgentIslandPromptText,
  extractPlainText,
  prependNoteToWireUserMessage,
  prependHandoffToUserMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import { sanitizeSourceName } from '@cindy/maker-shared/message-source';
import { registerSessionHandoffIpc } from './sessionHandoffIpc.js';
import {
  installLocalAgentVisibleSessionHost,
  hasLocalAgentVisibleRuntime,
  takeOverLocalAgentVisibleSession,
} from '../local-agent/visibleSessions.js';
import { ingestChatImageFromPath } from '../cindy-media/chatAttachments.js';
import { UI_ACTION_TRIGGER_PREFIX, CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import {
  createContextOverflowRollover,
  canContinueContextRecovery,
  hasModelWindowContextToProtect,
  isContextOverflowErrorData,
  isOversizedHistoryErrorData,
  isPiPromptRpcTimeoutError,
  lookupVerifiedContextWindow,
  persistedUserContentToWireMessage,
  type ModelWindowSwitchPreparationResult,
} from './contextOverflowRollover.js';
import {
  classifyCodexHistoryOversized,
  reserveCodexForkCleanup,
} from '../maker-host/codex-local-sessions.js';
import {
  readPiNativeCompatOverride,
  recordPiNativeCompatOverride,
} from '../maker-host/pi-native-compat-overrides-store.js';
import { readCodexThreadStorageReadOnly } from '../maker-host/codex-thread-storage.js';
import { hydrateQueuedAgentReferences } from './agentInputReferences.js';
import { agentHandoffPending } from './agentHandoffPendingSingleton.js';
import {
  getSessionLastLiveUsage,
  rememberSessionLastLiveUsage,
} from './sessionLastLiveUsage.js';
import { clearSealedCodexPlanState, readCodexPlanState } from '../localDb/codexPlanState.js';
import { buildCompletedPlanGuardNote, buildPlanReconcileNote } from './planReconcile.js';
import { peekGoalInactiveNote } from '../goal-host/inactiveNote.js';
import { readReplyQuoteNote, REPLY_QUOTE_SOURCE_CONTENT } from './chatReplyQuoteNote.js';
import { readBotDmThreadContextNote } from './botDmThreadContext.js';
import { readTurnUsageResetAt } from '../goal-host/usageLimit.js';
import {
  readAccountUsageLimit,
  readRemoteAccountUsageLimit,
  claudeAccountUsageLimit,
  codexAccountUsageLimit,
  sessionUsesOtherMachineAccount,
  subscriptionFamilyOf,
} from '../usage/accountUsageLimit.js';
import { UsageLimitAutoResume } from './usageLimitAutoResume.js';
import { createUsageLimitRecoveryStore, type SavedUsageLimitWait } from './usageLimitRecoveryStore.js';
import { type MakerSessionCreateOpts, withCreateSessionStderr } from './sessionRequest.js';
import { persistAndHydrateSessionProvider } from './sessionProviderBootstrap.js';
import { registerMakerSessionSendHandler } from './sessionSendHandler.js';
import {
  registerReviewStartHandler,
  ReviewPreconditionError,
  type ReviewFailureReason,
} from './reviewStartHandler.js';
import { registerStopAgentTaskHandler } from './stopAgentTaskHandler.js';
import { registerStopSessionBackgroundTasksHandler } from './stopSessionBackgroundTasksHandler.js';
import { registerProviderHandlers } from './providerHandlers.js';
import { readModelImageInputOverride, writeModelImageInputOverride } from '../maker-host/model-catalog-override-store.js';
import { createLocalCliScanDeps, scanLocalCliAuth } from './localCliDetect.js';
import { registerMcpHandlers } from './mcpHandlers.js';
import {
  getBuiltinMcpServerNames,
  refreshCustomMcpProviders,
} from '../mcp-integrations/custom-mcp-registry.js';
import {
  getDesktopProviderService,
  getDesktopSelectableCatalog,
  refreshActiveCatalogFromSource,
  refreshCustomProvidersIntoCatalog,
  syncLocalCatalogOverridesIntoActiveCatalog,
} from '../maker-host/createDesktopProviderService.js';
import {
  deviceAvailableModels,
  deviceWorkerRoutingContext,
  localAvailableModels,
  readOrcaWorkerProviderRoutingContext,
  sshCodexWorkerRoutingContext,
} from './orcaProviderRoutingContext.js';
import {
  clearSessionProvider,
  getSessionProvider,
  hasSessionProvider,
  hydrateSessionProvider,
  normalizeSessionProviderId,
  setSessionProvider,
} from '../maker-host/session-provider-store.js';
import { getActiveCatalog, setDiscoveredProviderModels } from '../maker-host/active-catalog.js';
import { createSubscriptionFastPolicy } from '../maker-host/subscription-fast-policy.js';
import { DEFAULT_MODEL_COMPACTION_PCT, modelCompactionTarget } from '../../shared/modelContextLimit.js';
import { resolveVerifiedContextWindow, resolveModelDefaultContextWindow } from '../maker-host/catalog-to-descriptors.js';
import {
  isModelContextLimitCustomized,
  readModelContextLimit,
  readModelCompactionPct,
  stageProviderModelCompactionClear,
  resolveModelCompactionPct,
  writeModelCompactionWithRefresh,
  writeModelContextLimitsWithRefresh,
} from '../maker-host/model-context-limit-store.js';
import { refreshAnthropicModelsFromProbe } from '../maker-host/model-discovery/anthropic.js';
import { refreshOpenAiMediaModels } from '../maker-host/model-discovery/openai-media.js';
import { refreshXaiMediaModels } from '../maker-host/model-discovery/xai-media.js';
import { testProviderConnection } from '../maker-host/provider-diagnostics.js';
import {
  readProviderAccountUsage,
  setAccountUsageKeyReader,
  setAccountUsageOAuthReader,
  invalidateKimiAccountUsage,
  setAccountUsageFetch,
  setAccountUsageOwnerStampReader,
  setAccountUsageProviderReader,
} from '../maker-host/provider-account-usage.js';
import { fetchProviderModels, fetchSavedOAuthProviderModels } from '../maker-host/provider-model-fetch.js';
import { detectProviderDeployment } from '../maker-host/provider-detection.js';
import {
  beginProviderRouteMutation,
  setPendingCredentialSwitchReader,
} from '../maker-host/provider-route.js';
import { refreshXaiModelsFromHttp } from '../maker-host/model-discovery/xai.js';
import { refreshBuiltinProviderModels, refreshModelsWithCatalog } from '../maker-host/provider-model-refresh.js';
import {
  configureProviderModelAutoRefresh,
  refreshProviderModelsManually,
  requestProviderModelAutoRefresh,
} from '../maker-host/provider-model-auto-refresh.js';
import { setProviderUpstreamErrorBroadcaster } from '../maker-host/provider-upstream-error-observer.js';
import {
  createClaudeAutoPermissionFallbackCoordinator,
  setClaudeAutoClassifierUnavailableListener,
} from '../maker-host/claude-auto-permission-fallback.js';
import {
  cancelGenericOAuthLogin,
  deriveModelsDiscoveryUrl,
  discoverGenericOAuthModels,
  logoutGenericOAuth,
  removeGenericOAuthCredentialsReversibly,
  runGenericOAuthLogin,
  readCachedGenericOAuthAccessToken,
  refreshGenericOAuthIfNeeded,
} from '../maker-host/generic-oauth.js';
import {
  revokeCodexAccountUltrafast,
  getCustomProvider,
  mergeDiscoveredModelsIntoConfig,
  updateCustomProviderIfUnchanged,
} from '../maker-host/custom-provider-store.js';
import {
  readCustomProviderHeadersForMutation,
  readCustomProviderKey,
  readCustomProviderKeyForMutation,
  removeCustomProviderHeaders,
  removeCustomProviderKey,
  storeCustomProviderHeaders,
  storeCustomProviderKey,
} from '../secrets/providerSecretStore.js';
import { reportCindyGatewayKeyRejectedForCurrentKey } from '../model-access/gatewayKeyRejection.js';
import { isGatewayProxyTokenRecoveryErrorEventForProvider } from './gatewayProxyTokenRecovery.js';
import {
  getSessionEffort,
  getSessionFastMode,
  setSessionEffort,
  setSessionFastMode,
} from '../maker-host/session-effort-store.js';
import { readSessionRuntimeFallbackSettings } from '../maker-host/session-runtime-fallback-store.js';
import {
  getModelVisibilityMirrorSnapshot,
  syncModelVisibilityMirrorForOwner,
  waitForModelVisibilityMirror,
} from '../maker-host/model-visibility-mirror.js';
import {
  clearProviderDisableOverrides,
  setModelsDisabled,
  setProviderDisabled,
  stageProviderDisableOverridesClear,
} from '../maker-host/model-disable-store.js';
import { readProviderOrder, setProviderOrder } from '../maker-host/provider-order-store.js';
import {
  describeModelRouteRejection,
  resolveCurrentSetModelProviderId,
  resolveExclusiveSetModelReroute,
  resolveSetModelGuardProviderId,
} from '../maker-host/model-route-guard.js';
import {
  pinExclusiveSessionProvider,
  resolveLenientSessionRoute,
  resolveScheduledModelSelectionLive,
  shouldApplyExclusiveProviderRerouteLive,
  verdictForModelRoute,
} from '../maker-host/model-route-guard-live.js';
import {
  setClaudeProxyOwnerBoundaryPendingChecker,
  setClaudeProxyOwnerScopeKeyReader,
  setClaudeProxySessionIdResolver,
} from '../maker-host/anthropic-compat-proxy-host.js';
import {
  clearClaudeSessionBackgroundActivity,
  getClaudeSessionBackgroundActivity,
  listActiveClaudeBackgroundActivitySessions,
  noteClaudeSessionTurnState,
  setClaudeBackgroundActivityBroadcaster,
} from '../maker-host/claude-session-background-activity.js';

import { setLiveCcSessionBridge } from '../maker-host/claude-transcript-relocation.js';
import {
  CredentialModeSwitchBusyError,
  isCredentialModeSwitchBusyError,
  isLocalSessionBusy,
} from '../maker-host/codex-credential-switch.js';
import {
  applyRuntimeSetModelChange,
  refreshActiveModelContextSettings,
  closeRejectedRuntimeAndRestoreControlStores,
  isRemoteModelSwitchRouteChangeError,
} from './runtimeSetModel.js';
import { patchSessionMetaInDb, updateSessionInDb } from '../localDb/ipc/sessions.js';
import { codexThreadTransferSourcePredicate, commitCodexThreadTransfer, relinkCodexProviderThread } from './codexProviderThreadRelink.js';
import {
  codexCustomProviderConfigSignature,
  hasCodexAppliedCustomProviderCapability,
} from '../maker-host/codex-custom-provider-route.js';
import {
  applyRuntimeSelectionAxesWithRecovery,
  commitRuntimeAxisAfterPersistence,
  isSupportedRuntimeEffort,
  resolveRetainedRuntimeEffort,
} from './runtimeSelectionAxes.js';
import { runSchedulerQueuedPreparation } from './schedulerQueuedPreparation.js';
import {
  acceptSessionRuntimeAxisMutation,
  acceptSessionRuntimeMutation,
  cancelPendingSessionRuntimeMutation,
  captureSessionRuntimeControlOwnerEpoch,
  clearSessionRuntimeControlState,
  deferSessionRuntimeAxisMutation,
  getPendingSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot,
  projectSessionRuntimeControl,
  isPendingSessionRuntimeRouteExplicit,
  mergeSessionRuntimeProfilePatch,
  pickSessionRuntimeFallback,
  recordFailedSessionRuntimeFallbackCandidate,
  recordRecoveredSessionRuntimeMutation,
  recordRecoveredSessionRuntimeAxisMutation,
  recordUserSessionRuntimeAxisMutation,
  recordUserSessionRuntimeMutation,
  resolveCompatibleSessionRuntimeEffort,
  resolveCompatibleSessionRuntimeAxisPatch,
  resolveSessionRuntimeAxes,
  resolveSessionRuntimeRefreshEffort,
  sessionRuntimeGenerationMatches,
  sessionRuntimeControlOwnerEpochMatches,
  settlePendingSessionRuntimeMutation,
  type SessionRuntimeMutationSource,
  type SessionRuntimeAxisPatch,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';
import { applyRuntimeEffortWithRecovery } from './runtimeSetEffort.js';
import { normalizeDeviceLinkSetModelWireArgs } from './setModelWireArgs.js';
import { PendingCredentialSwitchService, type PendingCredentialSwitchDeps } from './pendingCredentialSwitch.js';
import {
  DeferredCodexRestartService,
  runMemoryChangeWithCodexRestart,
  type MemoryChangeParts,
} from './deferredCodexRestart.js';
import { GatewayCodexRestartService } from './gatewayCodexRestart.js';
import {
  createDeferredRestartSettledWake,
  createDeferredRestartQueueGate,
} from './deferredRestartQueueWiring.js';
import {
  collectInTurnSessionIds,
  hasAnySessionInTurn,
  isSessionTurnDispatchBoundaryBusy,
  isTerminalTurnErrorEvent,
  SessionTurnActivityTracker,
  SessionListActivityTracker,
} from './sessionTurnActivityTracker.js';
import { SilentStopTurnLeaseGate, SessionTurnLeaseTracker } from './sessionTurnLease.js';
import { ProductTurnUsageTargetTracker, ProductTurnWallClockTracker } from './turnWallClock.js';
import { resolveClearSessionBoundary } from './clearSessionBoundary.js';
import {
  assertAgentCommandListIpcCaller,
  toAgentCommandListFailure,
} from './agentCommandListIpcBoundary.js';
import {
  assertAgentSkillListIpcCaller,
  toAgentSkillListFailure,
} from './agentSkillListIpcBoundary.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
} from '../device-link/broadcast-tap.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { setBusyProbe as setDeviceLinkBusyProbe } from '../device-link/index.js';
import {
  markRemoteSettingPersistedInsideHandler,
  setSessionTextSnapshotReader,
  setRemoteTurnChangeAction,
  setRemoteReviewInputGuard as setDeviceLinkRemoteReviewInputGuard,
  setRemoteWorkingDirGuard as setDeviceLinkRemoteWorkingDirGuard,
  setRemoteSettingsPersist as setDeviceLinkRemoteSettingsPersist,
  setRemoteXaiSubscriptionUsageReader as setDeviceLinkRemoteXaiSubscriptionUsageReader,
  setRemoteClaudeSubscriptionUsageReader as setDeviceLinkRemoteClaudeSubscriptionUsageReader,
} from '../device-link/dispatch.js';
import {
  deviceLinkInvokeControllerSupports,
  getDeviceLinkInvokeContext,
  isDeviceLinkInvoke,
  isMobileControllerInvoke,
  readDeviceLinkInvokeSourceDevice,
  runOutsideDeviceLinkInvokeContext,
} from '../device-link/invoke-context.js';
import { beginRemoteSendTrace } from '../device-link/remoteSendTrace.js';
import { stampSharedTaskInput } from './sharedTaskInput.js';
import { createSharedTaskContextUsageGuard } from './sharedTaskContextUsage.js';
import { createSharedTaskSettingGuard } from './sharedTaskSetting.js';
import { assertSharedTaskInteractionResolveCurrent, isSessionSharedTaskActive, setSharedTaskInteractionReader, setSharedTaskQueueReader } from '../device-link/sharedTaskDispatch.js';

function captureSharedTaskSettingGuard(sessionId: string) {
  const context = getDeviceLinkInvokeContext();
  return createSharedTaskSettingGuard(context?.sharedTask, sessionId, context?.sharedTaskSetting ?? { admitted: false });
}
import {
  attachMainOwnedInputBoundary,
  buildClientEnvironmentNote,
  shouldPrependMobileClientPromptNote,
  stampDirectSendSourceDevice,
  stripMainOnlySendOpts,
  stampMobileClientOrigin,
  type MainOwnedInputBoundaryStamp,
} from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote, readWireSourceDevice } from './messageSourceNote.js';
import { SIDE_CHAT_CONTEXT } from './sideChatContext.js';
import { getMainClassicalStyle, getResolvedMainLocale } from '../i18n.js';
import {
  buildUiLanguageErrorNote,
  readClaimedClassicalStyle,
  readClaimedUiLanguage,
  stampTurnUiLanguage,
  turnClassicalStyleFromSendOpts,
  turnUiLanguageFromSendOpts,
} from './uiLanguageErrorNote.js';
import {
  assertResolveInteractionOrigin,
  isPluginSetupInteractionDecision,
} from './interactionResolveOrigin.js';
import { createRemoteWorkingDirGuard } from '../device-link/remote-workdir-guard.js';
import { assertReviewSessionExternalInputAllowed } from '../reviewer/reviewSessionInputPolicy.js';
import { createWorkerTurnStartSequencer } from './workerTurnStartSequencer.js';
import { createBusinessSessionId } from '../sessionIds.js';
import { forkSessionAtMessage } from '../maker-orchestration/fork.js';
import {
  isSessionAutoTitleEligible,
  registerSessionAutoTitleHooks,
  scheduleSessionAutoTitle,
} from './sessionAutoTitle.js';
import { SILENT_STOP_RESUME_PROMPT, SilentStopAutoResumeGuard } from './silentStopAutoResume.js';
import {
  publishUiContinuation,
  publishUiSessionIntervention,
  publishUiTurnDispatching,
  publishUiTurnUndispatched,
} from './uiContinuationSignal.js';
import { channelTurnSourceFor, noteChannelTurnSource } from './channelTurnSignal.js';
import { readSilentStopAutoResumeSettings } from '../maker-host/silent-stop-auto-resume-store.js';
import {
  AutoResumeBookkeeping,
  type OrcaSuppressedTerminal,
  type SuppressedTurnError,
  type SuppressedTurnErrorOwner,
} from './autoResumeBookkeeping.js';
import {
  InterruptedTurnAutoResumeGuard,
  isAcceptedTurnContinuationOnlyReason,
  isAutoResumeUserMessage,
  isInterruptedTurnError,
  shouldPreserveWaitingContinuationOnlyAutoResume,
  shouldPreserveRuntimeFallbackAutoResume,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import { readInterruptedTurnAutoResumeSettings } from '../maker-host/interrupted-turn-auto-resume-store.js';
import {
  isBotCandidateUnavailable,
  canResumeAfterRuntimeFallback,
  type RuntimeFallbackResult,
} from './botCandidateRecovery.js';

import {
  broadcastGhostMessageBlocked,
  broadcastGhostMessageRewritten,
  createGhostSessionTap,
  getGhostFsSlot,
  hasEnabledUserMessageHookGhost,
  screenGhostUserMessage,
  setGhostAgentTurnRunner,
  setGhostSessionRevealer,
  setGhostErrandRunner,
  setGhostWorkspaceSessionService,
  setGhostLibraryExtraDirSync,
  setGhostAgentModelLocationSources,
  getFocusedGhostSessionId,
  notifyGhostSessionEvent,
  getInstalledGhostName,
} from '../cindy-brain/index.js';
import {
  clampPluginTaskPermissionMode,
  setPluginTaskConfigValidator,
  writePluginTaskConfig,
  readGhostErrandSessionId,
  writeGhostErrandSessionId,
} from '../cindy-brain/pluginTaskPrefsStore.js';
import { isGhostPickedDir } from '../cindy-brain/pickGrantsStore.js';
import {
  resolveGhostUserHookModel,
  withGhostUserHookModel,
} from '../cindy-brain/subscriptionGateway.js';
import { createSessionExecutionResolver, resolveSessionExecutionSelection } from './sessionExecutionSelection.js';
import { createGhostErrandRunner } from './ghostErrandRunner.js';
import {
  createPluginTaskSession,
  createPluginDraftSession,
  findActiveSessionByWorkdir,
} from '../localDb/ipc/pluginWorkspaceSessions.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { openMainWindowSession } from '../deepLink.js';
import { handleSessionEvent, type SessionEventDependencies } from './sessionEventPipeline.js';
import {
  createDeferredProductTurnFailureGate,
  createProductTurnFailureFinalizer,
  type ProductTurnFailureOwner,
} from './productTurnFailureOwner.js';
import { installSessionTurnObserver } from './sessionTurnObserver.js';

const log = createLogger('maker-ipc');
const workdirLog = createLogger('workdir-diagnostics');
const workingDirectoryRecovery = createWorkingDirectoryRecovery({ stat: statWorkingDirectory, mkdir: mkdirWorkingDirectory, realpath: realpathWorkingDirectory, requiredRoot: requiredDialogueRecoveryRoot, findFallback: findDialogueRecoveryWorkspace }, allocateDialogueRecoveryWorkspace, workdirLog);

function localModelWindowSwitchErrorCode(code: IpcErrorCode): IpcErrorCode {
  return isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code;
}

async function prepareProjectSkillLinksFailSoft(workingDir: unknown): Promise<boolean> {
  // Slash/@ palettes are read-only device-link surfaces. Their remote invokes must not
  // create or remove compatibility links in the controlled project's filesystem.
  if (isDeviceLinkInvoke() || typeof workingDir !== 'string' || !workingDir) return false;
  try {
    const result = await prepareSharedProjectSkillLinks({ workingDir });
    for (const warning of result.warnings) {
      log.warn('shared project skill link warning', { workingDir, warning });
    }
    return result.changed;
  } catch (err) {
    log.warn('prepare shared project skill links failed', {
      workingDir,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
const workerTurnStartSequencer = createWorkerTurnStartSequencer(log);
// session event wiring 是模块级函数；service 在 registerMakerIpc 内构造后注入给事件回调。
let orcaTeamServiceForEvents: OrcaTeamService | null = null;
// 协同远端 Worker 的宿主装配；bootstrapSession 据此拒绝在本机启动远端 Worker 的代理任务。
let orcaRemoteWorkersForHost: OrcaRemoteWorkers | null = null;
// silent-stop 自动续跑守卫(决策语义与防死循环不变量见 silentStopAutoResume.ts 文件头)。
// 纯内存、app 级单例:额度按 sessionId 记账,kill switch 每次决策时现读(改配置即生效)。
const silentStopAutoResumeGuard = new SilentStopAutoResumeGuard({
  isEnabled: () => readSilentStopAutoResumeSettings().enabled,
  log: {
    debug: (message, meta) => log.debug(message, meta),
    warn: (message, meta) => log.warn(message, meta),
  },
});
// 中断自动续跑守卫(上游把已有产出的 turn 打断 → 自动替用户点一次「继续」)。
// 与 silent-stop 那份**额度独立记账**,理由见 interruptedTurnAutoResume.ts 文件头。
const interruptedTurnAutoResumeGuard = new InterruptedTurnAutoResumeGuard({
  isEnabled: () =>
    readInterruptedTurnAutoResumeSettings().enabled || readSessionRuntimeFallbackSettings().enabled,
  log: {
    debug: (message, meta) => log.debug(message, meta),
    warn: (message, meta) => log.warn(message, meta),
  },
});
let settlePendingSessionRuntimeControlHolder: ((sessionId: string, reason: string) => void) | null =
  null;

/**
 * 目标模式是否在管这个会话(active / usageLimited 时由 goal-host 自己等额度重置)。
 * setter 注入避免 register↔goal-host 环;bootstrap 接上 GoalController。
 */
let goalOwnsUsageLimitProbe: ((sessionId: string) => Promise<boolean>) | null = null;
export function setGoalOwnsUsageLimitProbe(
  probe: ((sessionId: string) => Promise<boolean>) | null,
): void {
  goalOwnsUsageLimitProbe = probe;
}

async function isUsageLimitAutoResumeEligible(sessionId: string): Promise<boolean> {
  return isAutomaticContinueEligible(sessionId, { allowOrcaWorker: false });
}

/**
 * 供应商组自动换电脑是否接管这次失败：与额度恢复后自动继续同一套排除，只是协同 Worker 也可以换——
 * 换到组里另一台马上续上这一轮、结果照常回报 Lead，与普通任务一致；「等几小时后自动继续」仍交给 Lead。
 */
async function isProviderGroupFailoverEligible(sessionId: string): Promise<boolean> {
  return isAutomaticContinueEligible(sessionId, { allowOrcaWorker: true });
}

async function isAutomaticContinueEligible(
  sessionId: string,
  options: { allowOrcaWorker: boolean },
): Promise<boolean> {
  if (agentInputCoordinatorHolder?.isExecutionPaused(sessionId)) return false;
  const row = await getSessionRowSnapshot(sessionId);
  // Orca worker 的失败已桥给 Lead 重新安排;伙伴有自己的候选链与群聊编排,都不在这里续跑。
  if (!row || (row.orcaRole === 'worker' && !options.allowOrcaWorker) || row.source === 'bot') return false;
  // 共享中的任务撞上限额不自动等待(Dash 2026-10-08):访客可能已影响本任务,等待期间撤权后
  // 到点续跑不安全,交给房主手动处理。报错时与到点时都复核。
  if (isSessionSharedTaskActive(sessionId)) return false;
  return !(await goalOwnsUsageLimitProbe?.(sessionId).catch(() => false));
}

/**
 * 会话当前实际在跑的来源与模型:临时切换(set_session_runtime)或自动降级的运行时覆盖优先,
 * 否则用会话保存的选择。分模型额度必须按实际运行的模型匹配。
 */
export function resolveSessionRuntimeRoute(
  sessionId: string,
  agentKind: string,
  saved: { providerId?: string | null; model?: string | null } | null,
): { providerId: string | null; modelId: string | null } {
  const override = getSessionRuntimeControlSnapshot(sessionId).effectiveOverride;
  if (override && override.agentKind === agentKind) {
    return { providerId: override.providerId ?? null, modelId: override.model ?? null };
  }
  return {
    providerId: getSessionProvider(sessionId) ?? saved?.providerId ?? null,
    modelId: saved?.model ?? null,
  };
}

/**
 * 会话所用账号的重置时刻:结构化错误 → 实际账号的用量窗口 → 报错原文。
 * 只服务订阅账号:API key / Coding Plan / 网关等来源的普通 429 即使带 Retry-After,也不是
 * 周期额度耗尽,按产品规则只报错不等待。
 */
async function resolveSessionUsageResetAt(
  sessionId: string,
  signals: InterruptedTurnErrorSignals,
): Promise<number | null> {
  // A pending model/location switch has not updated the saved route yet. The group's
  // verified result is authoritative, including an unknown reset; never read the old account.
  if (signals.providerGroupUsageLimit) return signals.providerGroupUsageLimit.resetAtMs;
  const row = await getSessionRowSnapshot(sessionId);
  const agentKind = row?.agentKind ? dbToMakerAgentKind(row.agentKind) : null;
  if (!row || !agentKind) return null;
  const { providerId, modelId } = resolveSessionRuntimeRoute(sessionId, agentKind, row);
  let family = subscriptionFamilyOf(agentKind, providerId);
  if (!family && row.agentDeviceId && !row.remoteHostId && providerId) {
    const views = await readDeviceProviderViews(remoteBackgroundInvoke, row.agentDeviceId);
    family = views.find(view => view.id === providerId)?.auth.native ?? null;
  }
  if (!family) return null;
  // SSH 远程会话 / 远程 Agent 的报错用那台机器的本地时间:不带时区的钟点不按本机时区理解。
  const otherMachineAccount = sessionUsesOtherMachineAccount(row);
  const fromError = readTurnUsageResetAt(signals, Date.now(), {
    localTimeZoneTrusted: !otherMachineAccount,
  });
  if (fromError !== null && signals.usageResetAt !== undefined) return fromError;
  // Ask the actual account for its dated windows before relying on a text-only clock.
  // SSH has no account-usage RPC; never substitute a local account there.
  try {
    const scope = activeOwnerScopeKey();
    const limit = row.remoteHostId ? null : row.agentDeviceId && providerId
      ? await readRemoteAccountUsageLimit({ deviceId: row.agentDeviceId, providerId, family, agentKind, modelId },
        (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args, {
          preSend: () => { if (scope !== activeOwnerScopeKey()) throw new Error('Account changed'); },
        }))
      : family === 'claude'
        ? claudeAccountUsageLimit(await readClaudeSubscriptionUsageSnapshotForDeviceLink(providerId ?? undefined, { fresh: true }), modelId)
        : family === 'codex'
          ? codexAccountUsageLimit(await readCodexAccountUsageSnapshotWithWebRefresh(providerId ?? undefined, { fresh: true }), { agentKind, modelId })
          : await readAccountUsageLimit(agentKind, providerId, modelId);
    if (scope !== activeOwnerScopeKey()) return null;
    if (limit?.limited && limit.resetAtMs !== null) return limit.resetAtMs;
  } catch (error) {
    log.info('usage reset lookup unavailable; retaining provider error hint', { sessionId, error: String(error) });
  }
  return fromError;
}

// 普通任务撞上账号限额:照常报错，保存等待并在额度重置后自动继续。
// coordinator 是可变绑定,必须懒读。
const usageLimitRecoveryStore = createUsageLimitRecoveryStore({
  filePath: () => ownerScopedUserDataPath('usage-limit-waits.json'),
  scopeKey: activeOwnerScopeKey,
  log,
});
const savedUsageLimitWaits = new Map<string, { token: number; record: SavedUsageLimitWait }>();
let usageLimitRecoverySuspended = false;

function usageLimitSavedRoute(row: Awaited<ReturnType<typeof getSessionRowSnapshot>>): string {
  return JSON.stringify([row?.agentKind, row?.providerId, row?.model, row?.agentDeviceId, row?.remoteHostId]);
}

async function isSavedUsageLimitWaitValid(record: SavedUsageLimitWait): Promise<boolean> {
  const row = await getSessionRowSnapshot(record.sessionId);
  if (!row || row.status !== 'active' || (row.clearedAt ?? 0) >= record.savedAt ||
    (row.userSendAt ?? 0) > record.savedAt || usageLimitSavedRoute(row) !== record.route) return false;
  const origin = record.item.origin;
  if (origin?.kind === 'scheduler') {
    const [schedule] = await getDbClient().drizzle.select({ status: schedules.status })
      .from(schedules).where(eq(schedules.id, origin.scheduleId)).limit(1);
    if (!schedule || schedule.status !== 'active') return false;
  }
  return true;
}

function forgetSavedUsageLimitWait(sessionId: string): void {
  if (usageLimitRecoverySuspended) return;
  const pending = savedUsageLimitWaits.get(sessionId);
  if (!pending) return;
  savedUsageLimitWaits.delete(sessionId);
  void usageLimitRecoveryStore.take(sessionId, pending.record.id).catch(error =>
    log.warn('could not cancel saved usage-limit wait', { sessionId, error: String(error) }));
}

/** Called before scheduler/Maker teardown; shutdown is not a user's cancellation. */
export function suspendUsageLimitWaits(): void {
  usageLimitRecoverySuspended = true;
  usageLimitAutoResume.suspend();
  for (const [sessionId, pending] of savedUsageLimitWaits) agentInputCoordinatorHolder?.unloadUsageLimitRecovery(sessionId, pending.token);
  savedUsageLimitWaits.clear();
}

export async function flushUsageLimitWaits(): Promise<void> { await usageLimitRecoveryStore.flush(); }

export async function reconcileScheduledUsageLimitWaits(scheduleId: string): Promise<void> {
  const scope = activeOwnerScopeKey();
  for (const [sessionId, pending] of savedUsageLimitWaits) {
    if (pending.record.item.origin?.kind !== 'scheduler' || pending.record.item.origin.scheduleId !== scheduleId) continue;
    const valid = await isSavedUsageLimitWaitValid(pending.record);
    if (usageLimitRecoverySuspended || scope !== activeOwnerScopeKey()) return;
    if (!valid && savedUsageLimitWaits.get(sessionId) === pending) {
      agentInputCoordinatorHolder?.cancelUsageLimitWait(sessionId, pending.token);
    }
  }
}

/** Reuse the saved wait owner; a fresh-session schedule must not bypass it after restart. */
export async function findSchedulerUsageLimitWait(scheduleId: string): Promise<string | null> {
  const scope = activeOwnerScopeKey();
  for (const [sessionId, pending] of savedUsageLimitWaits) {
    if (pending.record.item.origin?.kind !== 'scheduler' || pending.record.item.origin.scheduleId !== scheduleId) continue;
    const valid = await isSavedUsageLimitWaitValid(pending.record);
    if (usageLimitRecoverySuspended || scope !== activeOwnerScopeKey()) return null;
    if (valid && savedUsageLimitWaits.get(sessionId) === pending &&
      agentInputCoordinatorHolder?.leaseUsageLimitRecovery(sessionId, pending.token)) return sessionId;
  }
  return null;
}

async function restoreSavedUsageLimitWait(sessionId: string): Promise<void> {
  const coordinator = agentInputCoordinatorHolder;
  if (!coordinator || usageLimitRecoverySuspended || savedUsageLimitWaits.has(sessionId) ||
    (!app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1')) return;
  const record = usageLimitRecoveryStore.readAll().find(wait => wait.sessionId === sessionId);
  if (!record) return;
  const scope = activeOwnerScopeKey();
  const generation = coordinator.getGeneration(sessionId);
  const valid = await isSavedUsageLimitWaitValid(record) && await isUsageLimitAutoResumeEligible(sessionId);
  if (scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended) return;
  if (!valid) { await usageLimitRecoveryStore.take(sessionId, record.id); return; }
  const pending = { token: 0, record };
  savedUsageLimitWaits.set(sessionId, pending);
  const token = coordinator.restoreUsageLimitRecovery(sessionId, record, generation);
  if (token === null) { forgetSavedUsageLimitWait(sessionId); return; }
  pending.token = token;
  if (!usageLimitAutoResume.restore(sessionId, token, record.resumeAt, record.attempts, record.groupQuota === true)) {
    coordinator.cancelUsageLimitWait(sessionId, token);
  }
}

/** Run after account/DB readiness, before scheduler ticks. Passive instances only display state. */
export async function restoreUsageLimitWaits(): Promise<void> {
  if (!agentInputCoordinatorHolder || (!app.isPackaged && process.env.XDT_SCHEDULER_PASSIVE === '1')) return;
  usageLimitRecoverySuspended = false;
  const scope = activeOwnerScopeKey();
  for (const record of usageLimitRecoveryStore.readAll()) {
    if (scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended) return;
    await agentInputCoordinatorHolder.ensureQueueRestored(record.sessionId);
    await restoreSavedUsageLimitWait(record.sessionId);
  }
}

const usageLimitAutoResume = new UsageLimitAutoResume({
  now: () => Date.now(),
  random: () => Math.random(),
  setTimer: (fn, delayMs) => {
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return timer;
  },
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  isEligible: isUsageLimitAutoResumeEligible,
  resolveResetAt: resolveSessionUsageResetAt,
  arm: (sessionId, token, resumeAt) =>
    agentInputCoordinatorHolder?.armUsageLimitWait(sessionId, token, resumeAt) ?? false,
  isCurrent: (sessionId, token) =>
    !usageLimitRecoverySuspended && (agentInputCoordinatorHolder?.isUsageLimitWaitCurrent(sessionId, token) ?? false),
  saveWait: async (sessionId, token, resumeAt, attempts, groupQuota) => {
    const scope = activeOwnerScopeKey();
    const snapshot = agentInputCoordinatorHolder?.snapshotUsageLimitRecovery(sessionId, token);
    if (!snapshot || usageLimitRecoverySuspended) return false;
    const row = await getSessionRowSnapshot(sessionId);
    if (!row || scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended ||
      !agentInputCoordinatorHolder?.isUsageLimitWaitCurrent(sessionId, token)) return false;
    const prior = savedUsageLimitWaits.get(sessionId);
    const record: SavedUsageLimitWait = { ...snapshot, sessionId, resumeAt, attempts, groupQuota,
      id: prior?.token === token ? prior.record.id : randomUUID(),
      savedAt: prior?.token === token ? prior.record.savedAt : Date.now(), route: usageLimitSavedRoute(row) };
    savedUsageLimitWaits.set(sessionId, { token, record });
    if (!await usageLimitRecoveryStore.save(record, () => scope === activeOwnerScopeKey() &&
      !usageLimitRecoverySuspended && agentInputCoordinatorHolder?.isUsageLimitWaitCurrent(sessionId, token) === true)) return false;
    if (scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended) return false;
    if (!agentInputCoordinatorHolder?.isUsageLimitWaitCurrent(sessionId, token)) {
      await usageLimitRecoveryStore.take(sessionId, record.id);
      return false;
    }
    return true;
  },
  cancel: (sessionId, token) => {
    agentInputCoordinatorHolder?.cancelUsageLimitWait(sessionId, token);
  },
  continueSession: async (sessionId, token, info) => {
    const scope = activeOwnerScopeKey();
    const saved = savedUsageLimitWaits.get(sessionId);
    if (saved?.token !== token || !await isSavedUsageLimitWaitValid(saved.record) ||
      scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended) return 'superseded';
    const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
    if (pending?.usageLimitToken === token) {
      const listeners = schedulerAutoResumeFailureListeners.get(schedulerAutoResumeRunKey(sessionId, pending.runId));
      for (const listener of listeners ?? []) {
        if (listener.quotaWait?.resume() === false) return 'capacity-wait';
      }
    }
    if (!await usageLimitRecoveryStore.take(sessionId, saved.record.id)) return 'superseded';
    if (scope !== activeOwnerScopeKey() || usageLimitRecoverySuspended) return 'superseded';
    savedUsageLimitWaits.delete(sessionId);
    return agentInputCoordinatorHolder
      ? agentInputCoordinatorHolder.continueAfterUsageLimitReset(sessionId, token, info)
      : 'superseded';
  },
  log: (message, fields) => log.info(message, fields),
});

/** Used by ordinary and goal waits; never substitutes this computer's quota for an SSH/remote agent. */
export async function hasRestoredCodexQuota(sessionId: string, expectedProvider: string): Promise<boolean> {
  const row = await getSessionRowSnapshot(sessionId);
  if (!row || sessionUsesOtherMachineAccount(row)) return false;
  const kind = row.agentKind ? dbToMakerAgentKind(row.agentKind) : null;
  if (!kind) return false;
  const route = resolveSessionRuntimeRoute(sessionId, kind, row);
  const providerId = route.providerId ?? (kind === 'codex' ? 'openai' : null);
  if (providerId !== expectedProvider) return false;
  const limit = await readAccountUsageLimit(kind, route.providerId, route.modelId);
  return limit != null && !limit.limited;
}
onCodexAutoResetRestored(providerId => usageLimitAutoResume.resumeRestored(id => hasRestoredCodexQuota(id, providerId)));

// Schedule 不另建重试状态机：真正的恢复仍由 AgentInputCoordinator +
// AutoResumeBookkeeping 独占。这里仅把「这一轮 scheduler run 已被普通自动续跑接管」
// 和「最终仍失败」桥给 runner，让同一个 run 继续等待或正确失败。
const pendingSchedulerAutoResumeRunBySession = new Map<
  string,
  { runId: string; attemptToken: number; usageLimitToken?: number; retryClientId?: string }
>();
interface SchedulerRecoveryListener {
  failed(): void;
  quotaWait?: { start(): void; resume(): boolean };
}
const schedulerAutoResumeFailureListeners = new Map<string, Set<SchedulerRecoveryListener>>();

function schedulerAutoResumeRunKey(sessionId: string, runId: string): string {
  return JSON.stringify([sessionId, runId]);
}

function beginSchedulerAutoResume(sessionId: string, runId: string, attemptToken: number): void {
  pendingSchedulerAutoResumeRunBySession.set(sessionId, { runId, attemptToken });
}

function clearSchedulerAutoResumePending(
  sessionId: string,
  runId: string,
  attemptToken?: number,
): void {
  const current = pendingSchedulerAutoResumeRunBySession.get(sessionId);
  if (
    current?.runId === runId &&
    (attemptToken === undefined || current.attemptToken === attemptToken)
  ) {
    pendingSchedulerAutoResumeRunBySession.delete(sessionId);
  }
}

function notifySchedulerAutoResumeFailed(
  sessionId: string,
  runId: string,
  attemptToken?: number,
): void {
  const current = pendingSchedulerAutoResumeRunBySession.get(sessionId);
  if (
    current?.runId !== runId ||
    (attemptToken !== undefined && current.attemptToken !== attemptToken)
  ) {
    return;
  }
  clearSchedulerAutoResumePending(sessionId, runId, attemptToken);
  const listeners = schedulerAutoResumeFailureListeners.get(
    schedulerAutoResumeRunKey(sessionId, runId),
  );
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener.failed();
    } catch {
      // Runner listener failures must not break chat recovery cleanup.
    }
  }
}

function failPendingSchedulerAutoResume(sessionId: string, attemptToken?: number): void {
  const current = pendingSchedulerAutoResumeRunBySession.get(sessionId);
  if (!current || (attemptToken !== undefined && current.attemptToken !== attemptToken)) return;
  notifySchedulerAutoResumeFailed(sessionId, current.runId, attemptToken);
}

/** Quota waits use the same run waiter; no second scheduler timer or replay queue. */
function finishSchedulerUsageLimitWait(sessionId: string, token: number): void {
  const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
  if (pending?.usageLimitToken !== token) return;
  notifySchedulerAutoResumeFailed(sessionId, pending.runId, pending.attemptToken);
  usageLimitAutoResume.clear(sessionId);
  agentInputCoordinatorHolder?.releaseScheduledUsageLimitRecovery(sessionId, pending.runId, pending.retryClientId);
}

export function isSchedulerAutoResumePending(sessionId: string, runId: string): boolean {
  return pendingSchedulerAutoResumeRunBySession.get(sessionId)?.runId === runId;
}

export function onSchedulerAutoResumeFailed(
  sessionId: string,
  runId: string,
  listener: () => void,
  quotaWait?: SchedulerRecoveryListener['quotaWait'],
): () => void {
  const key = schedulerAutoResumeRunKey(sessionId, runId);
  let listeners = schedulerAutoResumeFailureListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    schedulerAutoResumeFailureListeners.set(key, listeners);
  }
  const entry = { failed: listener, quotaWait };
  listeners.add(entry);
  return () => {
    listeners!.delete(entry);
    if (listeners!.size === 0) schedulerAutoResumeFailureListeners.delete(key);
  };
}

/** Schedule pause/delete：只撤销仍属于该 run 的普通聊天自动续跑。 */
export function cancelSchedulerAutoResume(sessionId: string, runId: string): boolean {
  if (!isSchedulerAutoResumePending(sessionId, runId)) return false;
  const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
  if (pending?.usageLimitToken !== undefined) {
    finishSchedulerUsageLimitWait(sessionId, pending.usageLimitToken);
    return true;
  }
  // teardown 是既有唯一生命周期出口：撤退避、清 coordinator 接管与隐藏续跑、
  // 结算活动行并通知 runner。runId 校验防止迟到的旧 abort 误杀新 run。
  autoResumeBookkeeping.teardown(sessionId);
  return true;
}

/**
 * 先压住的 Orca Worker 终态(自愈或供应商组换电脑期间)最终确定不救时，用当初的 capture 恰好一次收口
 * Worker 状态与 auto-bridge(把异常终止回报给 Lead)。
 */
function settleDeferredOrcaWorkerTerminal(sessionId: string, payload: OrcaSuppressedTerminal): void {
  orcaTeamServiceForEvents?.noteWorkerProductTerminal(payload.capture as WorkerTerminalTurnCapture | undefined);
  void (async () => {
    try {
      await workerTurnStartSequencer.waitForStart(sessionId);
      await orcaTeamServiceForEvents?.handleWorkerTerminalTurn({
        sessionId,
        status: payload.status,
        finalText: payload.finalText,
        diagnostic: payload.diagnostic,
        capture: payload.capture as WorkerTerminalTurnCapture | undefined,
      });
    } catch {
      /* non-fatal */
    }
  })();
}

/** 恢复最终放出失败时，按原终态的 Session/代次结算产品调用，不得中断替换后的新一轮。 */
function settleDeferredProductTurnFailure(sessionId: string): void {
  deferredProductTurnFailureGate.settle(
    sessionId,
    isCurrentProductTurnFailureOwner,
    (owner) => {
      void interruptProductTurn(sessionId, owner).catch(() =>
        log.warn('Could not interrupt product turn follow-up'));
    },
  );
}

function settleDeferredBotGroupTerminal(terminal: BotGroupLaneTerminal): void {
  if (!botGroupChatServiceHolder) return;
  void settleBotGroupLaneTerminal(botGroupChatServiceHolder, terminal, drainPersistQueue).catch(() =>
    log.warn('Bot group recovery failure settlement failed'));
}

/**
 * 中断自愈的每会话簿记(压住的错误详情 / 待确认的重连记录 / 退避排期)。
 *
 * 状态与生命周期不变量都在 `autoResumeBookkeeping.ts`(有单测);这里只注入副作用:
 * 落库、结果回填、守卫额度回滚、清 coordinator 接管态。
 */
const autoResumeBookkeeping = new AutoResumeBookkeeping({
  // agentMeta 传 null:补落时原事件已不在手上(接管决策可能发生在延后结算路径、或退避
  // 3–20 秒之后),onTurnErrorEvent 无 agentMeta 时按 register 记录的 turnDedupId 做多窗
  // dedup(saveTurnStartedAtForDeferred 已在压住那一刻存好 turn 开始时刻)。
  persistSuppressedError: (sessionId, detail) => onTurnErrorEvent(sessionId, detail, null),
  surfaceSuppressedError: (sessionId, detail) => {
    surfaceSuppressedAutoResumeErrorInAgentIsland(sessionId, detail);
    settleDeferredProductTurnFailure(sessionId);
  },
  // L3：auto-resume 放弃后，用当初压住的 capture 恰好一次收口 Orca status / auto-bridge。
  // L2 flush/discard 不会走到这里，避免「还在重试却已经把异常终止桥给 Lead」。
  finalizeOrcaSuppressedTerminal: settleDeferredOrcaWorkerTerminal,
  finalizeBotGroupSuppressedTerminal: settleDeferredBotGroupTerminal,
  markOutcome: (sessionId, clientId, outcome) => {
    void markAutoResumeOutcome(sessionId, clientId, outcome);
  },
  rollbackGuardPendingResume: (sessionId, attemptToken) => {
    if (typeof attemptToken === 'number') {
      interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, attemptToken);
    }
  },
  // holder 是可变绑定,必须懒读(模块初始化时 coordinator 还没建)。
  abandonTakeover: (sessionId, message, attemptToken) =>
    agentInputCoordinatorHolder?.abandonAutoResume(sessionId, message, attemptToken),
  onAutoResumeFailed: (sessionId, attemptToken) =>
    failPendingSchedulerAutoResume(sessionId, attemptToken),
  log: (message, fields) => log.debug(message, fields),
});

/**
 * 供应商组自动换电脑期间先不呈现的那次失败(provider-group/heldTurnErrors.ts)：error 行暂存在这里，换成了丢掉，
 * 没换成补落并放出横幅与 Agent Island 提醒。
 */
const providerGroupHeldErrors = createProviderGroupHeldTurnErrors<DeferredTurnErrorRow>({
  // 暂存那一刻(仍在失败那一轮里)取好补落要用的一切；补落只写这一行，不碰那时正在进行的一轮，
  // 按出错的时刻排序：换电脑途中用户发了新消息，补落的错误卡仍排在那条消息之前。
  capture: (sessionId, data, agentMeta) =>
    captureDeferredTurnError(
      sessionId,
      data as { message?: unknown; reason?: unknown; sdkError?: unknown; toolLoop?: unknown } | null,
      (agentMeta ?? null) as AgentMeta | null,
    ),
  persist: (sessionId, row) => {
    persistDeferredTurnError(sessionId, row);
  },
  surface: (sessionId, detail) => surfaceSuppressedAutoResumeErrorInAgentIsland(sessionId, detail),
  settleFailure: settleDeferredProductTurnFailure,
  // holder 是可变绑定,必须懒读。
  releaseHold: (sessionId, holdId) =>
    agentInputCoordinatorHolder?.releaseProviderGroupSwitchHold(sessionId, holdId) ?? false,
  ownerKey: () => activeOwnerScopeKey(),
  log: (message, meta) => log.info(message, meta),
});

/**
 * 协同 Worker 在换电脑期间先不回报给 Lead 的那次终态(provider-group/heldWorkerTerminals.ts)：换成了丢掉，由续跑那一轮
 * 照常回报结果；没换成才把这次异常终止回报给 Lead。群专线的终态也沿用同一次登记结算，
 * 避免异步资格检查拒绝接管后群轮次一直等待。与 providerGroupHeldErrors 按同一次登记结算。
 */
const providerGroupHeldTerminals = createProviderGroupHeldWorkerTerminals<{
  orcaTerminal: OrcaSuppressedTerminal | null;
  groupTerminal: BotGroupLaneTerminal | null;
}>({
  deliver: (sessionId, terminal) => {
    if (terminal.orcaTerminal) settleDeferredOrcaWorkerTerminal(sessionId, terminal.orcaTerminal);
    if (terminal.groupTerminal) settleDeferredBotGroupTerminal(terminal.groupTerminal);
  },
  ownerKey: () => activeOwnerScopeKey(),
  log: (message, meta) => log.info(message, meta),
});

/** Queued handoffs keep their original product/Worker receipts until vendor dispatch. */
const {
  discard: discardProviderGroupHeld,
  release: releaseProviderGroupHeld,
  settleContinuation: settleProviderGroupContinuation,
  hasPendingContinuation: hasPendingProviderGroupContinuation,
} = createProviderGroupHeldRecovery({
  errors: providerGroupHeldErrors,
  terminals: providerGroupHeldTerminals,
  settleFailure: settleDeferredProductTurnFailure,
  ownerKey: () => activeOwnerScopeKey(),
});

/** 换电脑这一趟久久没有结局(交接卡住等)时不再瞒着：先把错误放出来，换成了照常续跑。 */
const PROVIDER_GROUP_SWITCH_HOLD_MAX_MS = 3 * 60_000;

/**
 * Continuation-only auto-retry is scheduled against the current runtime
 * Session, but stall abort recovery, terminal-error drain, or a Codex
 * interrupt ACK failure may close/rebuild that exact instance before the
 * backoff timer fires. Bind the lease to the instance, not only sessionId:
 * a replacement Session can otherwise inherit a late close callback.
 *
 * Only `unexpected` closes preserve the lease. User-requested close/stop
 * still cancel via teardown.
 */
const pendingContinuationOnlyAutoResumeRebuilds = new WeakMap<Session, number>();
const pendingSessionRuntimeFallbackRebuilds = new WeakMap<Session, number>();

/**
 * 用户明确停止会话时统一撤销两类自动续跑与它们的退避簿记。
 *
 * 这个边界必须早于 live Session 查询：owner 切换期间可能暂时拿不到 Session，
 * 但已经排期的 timer / scheduler takeover 仍然存在，不能因此漏清后原地复活。
 */
function resetAutomaticRecoveryForExplicitStop(sessionId: string): void {
  mcpSetupBridge.cleanupForSession(sessionId);
  silentStopAutoResumeGuard.noteSessionReset(sessionId);
  interruptedTurnAutoResumeGuard.noteSessionReset(sessionId);
  autoResumeBookkeeping.teardown(sessionId);
  deferredProductTurnFailureGate.clearSession(sessionId);
}

function autoResumeAttemptToken(item: AgentInputQueuedMessage): number | null {
  // 额度重置后的续跑不走中断自愈记账,它的 sessionTotal(0)不是令牌。
  if (item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON) return null;
  const value = item.autoResumeInfo?.sessionTotal;
  return item.autoResume === true && typeof value === 'number' ? value : null;
}

/** 持久化 user row 的 agentMeta 归属；不要把它与 AgentEvent 的 runtime token 混用。 */
function autoResumeAttemptTokenFromAgentMeta(agentMeta: unknown): number | null {
  if (!agentMeta || typeof agentMeta !== 'object') return null;
  const info = (agentMeta as { autoResumeInfo?: unknown }).autoResumeInfo;
  if (!info || typeof info !== 'object') return null;
  const value = (info as { sessionTotal?: unknown }).sessionTotal;
  return typeof value === 'number' ? value : null;
}

function settleUndispatchedAutoResumeOutcome(
  sessionId: string,
  item: AgentInputQueuedMessage,
  attemptToken: number,
): boolean {
  // markOutcome 复用 durable-write 队列；持久化中取消时，failed patch 会排在
  // 正在进行的 user row insert 后面，不会出现先 patch、后 insert 的窗口。
  return autoResumeBookkeeping.settleOutcomeForClient(
    sessionId,
    attemptToken,
    item.clientId,
    'failed',
  );
}

/**
 * 自动续跑项在 vendor dispatch 前被丢弃：恢复 coordinator 的原 recovery，补落被压住的
 * error，并回滚 guard 的 pendingResume。用户已接手 / clearSession 时 coordinator 会返回
 * false，此时只补历史、不重新弹横幅。
 */
function settleUndispatchedInterruptedAutoResume(
  sessionId: string,
  item: AgentInputQueuedMessage,
): boolean {
  // 额度重置后的自动继续不走中断自愈记账(sessionTotal 刻意为 0),只需恢复原错误与手动重试入口。
  if (item.autoResume === true && item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON) {
    agentInputCoordinatorHolder?.restoreAutoResumeRecovery(sessionId, item.clientId, null);
    const pending = pendingSchedulerAutoResumeRunBySession.get(sessionId);
    if (pending?.usageLimitToken !== undefined && pending.retryClientId === item.clientId) {
      finishSchedulerUsageLimitWait(sessionId, pending.usageLimitToken);
    }
    // 供应商组换电脑后的续跑没派出去：协同 Worker 的这次异常终止回报给 Lead。
    settleProviderGroupContinuation(sessionId, false);
    return false;
  }
  const attemptToken = autoResumeAttemptToken(item);
  if (attemptToken === null) return false;
  const ownsAttempt = autoResumeBookkeeping.hasPendingLifecycleForClient(
    sessionId,
    attemptToken,
    item.clientId,
  );
  const restored =
    agentInputCoordinatorHolder?.restoreAutoResumeRecovery(
      sessionId,
      item.clientId,
      attemptToken,
    ) === true;
  settleUndispatchedAutoResumeOutcome(sessionId, item, attemptToken);
  if (!ownsAttempt) return false;
  interruptedTurnAutoResumeGuard.noteResumeSendFailed(sessionId, attemptToken);
  autoResumeBookkeeping.finalizeSuppressedError(sessionId, attemptToken, {
    surfaceBanner: restored,
  });
  return true;
}

/**
 * 非 renderer 发送路径(scheduler runner / hook runner)调用:给 silent-stop
 * 守卫充值自动续跑额度。renderer 发送走 createMakerSendTransaction 内部已充值,
 * 但 scheduler/hook 直接 session.send,必须额外调这里。
 */
export function noteSilentStopUserSend(sessionId: string): void {
  silentStopAutoResumeGuard.noteUserSend(sessionId);
}

/**
 * 非 renderer 中止路径(IM `!stop` 等)调用。历史名称保留给现有调用方；实际必须
 * 同时撤掉 silent-stop、中断续跑及退避簿记，保证所有明确 Stop 入口同一语义。
 */
export function noteSilentStopSessionReset(sessionId: string): void {
  resetAutomaticRecoveryForExplicitStop(sessionId);
}

/** 统一明确停止的实现(coordinator 就绪后由注册流程装上)。 */
let explicitStopImpl: ((sessionId: string) => Promise<void>) | null = null;

/**
 * 用户明确喊停的统一入口 —— 与桌面 Stop 同一套清理, 顺序固定:
 *   1. 撤自动续跑与退避簿记(resetAutomaticRecoveryForExplicitStop);
 *   2. 取消上下文溢出恢复;
 *   3. 发起 Goal 暂停(同步摘掉 listener / timer, 落盘与中止并行);
 *   4. coordinator.stop: 撤已排期续跑、清队列、中止当前一轮(唯一的一次 abort)并清理
 *      待决交互;
 *   5. 等 Goal 落盘与队列快照落盘。Goal 落盘失败在中止**之后**才抛 INTERNAL —— 与桌面
 *      Stop 同一顺序, 存储错误不能挡住用户的喊停。
 *
 * 外部渠道(个人 IM `/stop`、官方 hook `task.cancel`)与伙伴群聊 / 委派的停止都走这里,
 * 不再各自拼一份(见 docs/dev-rules/im-turn-flow.md 不变量 9)。调用方不要再自己
 * `session.abort()` —— 重复中止会向 vendor 发两次 interrupt。
 *
 * 注册前(启动早期 / 单测)退回最小语义: 撤自动续跑 + 暂停 Goal + 中止当前一轮。
 */
export async function stopSessionTurnExplicitly(sessionId: string): Promise<void> {
  if (explicitStopImpl) {
    await explicitStopImpl(sessionId);
    return;
  }
  resetAutomaticRecoveryForExplicitStop(sessionId);
  const goalPause = pauseGoalBeforeExplicitStop(sessionId);
  await Promise.all([goalPause, getMaker().getSession(sessionId)?.abort()]);
}

/**
 * silent-stop 决策结果通知:scheduler/hook runner 等 in-process 监听方无法从
 * session.onEvent 收到合成的 settle 信号,通过本回调获知非续跑决策已做出,
 * 以便结束被 silentStop done 挂起的 turnFinished promise。
 * 回调参数 settled=true 表示该 session 的 silent-stop done 已 settle(不再续跑)。
 */
type SilentStopSettledCb = (
  sessionId: string,
  reason: 'exhausted' | 'skip' | 'send-failed',
) => void;
const silentStopSettledListeners = new Map<string, Set<SilentStopSettledCb>>();

export function onSilentStopSettled(sessionId: string, cb: SilentStopSettledCb): () => void {
  let set = silentStopSettledListeners.get(sessionId);
  if (!set) {
    set = new Set();
    silentStopSettledListeners.set(sessionId, set);
  }
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (set!.size === 0) silentStopSettledListeners.delete(sessionId);
  };
}

function fireSilentStopSettled(
  sessionId: string,
  reason: 'exhausted' | 'skip' | 'send-failed',
): void {
  const set = silentStopSettledListeners.get(sessionId);
  if (set) {
    for (const cb of set) {
      try {
        cb(sessionId, reason);
      } catch {
        /* swallow */
      }
    }
  }
}

const COLLABORATION_SETTING_KEYS = [
  'workerSoftLimit',
  'workerHardLimit',
  'workerIdleReleaseMinutes',
] as const;
type CollaborationSettingKey = (typeof COLLABORATION_SETTING_KEYS)[number];
const COLLABORATION_WORKER_LIMIT_MAX = 20;
const COLLABORATION_IDLE_RELEASE_MAX_MINUTES = 120;

function isCollaborationSettingKey(key: unknown): key is CollaborationSettingKey {
  return typeof key === 'string' && (COLLABORATION_SETTING_KEYS as readonly string[]).includes(key);
}

function requireInteger(value: unknown, key: CollaborationSettingKey): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throwIpcError('INVALID_PARAMS', `${key} must be an integer`);
  }
  return value;
}

function validateCollaborationSettingValue(key: CollaborationSettingKey, value: unknown): number {
  const next = requireInteger(value, key);
  const current = readCollaborationSettings();
  if (key === 'workerIdleReleaseMinutes') {
    if (next < 0) throwIpcError('INVALID_PARAMS', `${key} must be >= 0`);
    if (next > COLLABORATION_IDLE_RELEASE_MAX_MINUTES) {
      throwIpcError(
        'INVALID_PARAMS',
        `${key} must be <= ${COLLABORATION_IDLE_RELEASE_MAX_MINUTES}`,
      );
    }
    return next;
  }

  if (next < 1) throwIpcError('INVALID_PARAMS', `${key} must be >= 1`);
  if (next > COLLABORATION_WORKER_LIMIT_MAX) {
    throwIpcError('INVALID_PARAMS', `${key} must be <= ${COLLABORATION_WORKER_LIMIT_MAX}`);
  }
  if (key === 'workerSoftLimit' && next > current.workerHardLimit) {
    throwIpcError('INVALID_PARAMS', 'workerSoftLimit must be <= workerHardLimit');
  }
  if (key === 'workerHardLimit' && next < current.workerSoftLimit) {
    throwIpcError('INVALID_PARAMS', 'workerHardLimit must be >= workerSoftLimit');
  }
  return next;
}

function collaborationSettingsWire() {
  const state = readCollaborationSettingsState();
  return {
    ...state.value,
    isCustomized: state.isCustomized,
    customizedKeys: state.customizedKeys,
    defaults: state.defaults,
  };
}

// agent-resource-settings 的 key 白名单/校验/wire 组装已抽到
// agent-resource-settings-ipc.ts(可注入依赖免 Electron 直测,含 sender 校验、
// 逐 key 校验、存储失败转 INTERNAL 的全套测试)。这里只保留 adapter 接线。
const agentResourceSettingsIpc = createAgentResourceSettingsIpc({
  assertTrustedSender: (event) =>
    assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]),
  readState: readAgentResourceSettingsState,
  write: writeAgentResourceSetting,
  reset: resetAgentResourceSettings,
});

function memorySettingsWire() {
  const state = readMemorySettingsState();
  return {
    ...state.value,
    isCustomized: state.isCustomized,
    customizedKeys: state.customizedKeys,
    defaults: state.defaults,
  };
}

// native memory 的运行时应用按 agent 拆开:Claude 的 setMemory 是纯内存覆盖
// (per-session spawn,不碰 Codex shared host),任何路径都立即应用;Codex 的
// setMemory 会 RPC 热更新 live host,busy 时延迟到会话空闲后(见
// applyMemoryChangeWithCodexRestart 的 persist / applyRuntime 拆分)。

/**
 * Memory 设置变更统一走这里:能立即软重启 Codex 就重启;本地 Codex 会话 busy
 * 时**不再 fail-closed 拒绝**(2026-07-23 实报:任务跑着时关记忆直接弹
 * CREDENTIAL_SWITCH_BUSY 裸错误)—— persist 部分照常落盘,live host 的 runtime
 * 热推与软重启登记到 DeferredCodexRestartService,全部空闲后自动补做;返回
 * codexRestartDeferred 供 UI 提示生效时机。非 busy 的 prepare 失败(并发凭证
 * 切换 / close 异常)包装成结构化 IPC error 上抛、不提交设置 —— 不把内部报错
 * 文本裸曝给 renderer(review P1 2026-07-23)。执行体见
 * runMemoryChangeWithCodexRestart。
 */
/**
 * Maker Memory 开关翻转后的 codex bridge 失效 (review R1 P2)。cindy_memory
 * provider 的 isEnabled 在 bridge 启动时冻结 (codexEnvironment doStart 快照
 * provider 集合), 不重建的话老 bridge 缺/多 cindy_memory server — 远端 CC
 * 会出现 prompt 注入了 memory rules 但工具面没有 server 的失配, codex 远端
 * 漂移判定永不收敛。与 contacts / 全局插件开关同机制:best-effort shutdown,
 * 下一次使用 lazy 重建出与新开关一致的 bridge;远端失效与重注入由
 * shutdownCodexEnvironment 的既有 hook 链自愈。调用方须放在 applyRuntime
 * (prepare 已停 app-server / 延迟路径全员空闲) 满足「先停 app-server 再关
 * bridge」的顺序约束, 并用翻转守卫包住 (同值调用不白杀 bridge)。失败只记
 * warn — 设置已落盘, 旧 bridge 的失配窗口由下一次 bridge 重建收敛。
 */
async function shutdownAgentMcpEnvironmentsBestEffort(reason: string): Promise<void> {
  // Codex 与 Pi 各有一个懒启动的 MCP bridge 单例,server 集合在 doStart 时冻结。MCP /
  // contacts / memory 开关变更后两者都要 invalidate,否则新会话仍连到旧 bridge:被禁用的
  // 工具没被真正撤销、新启用的工具不可用(Pi 侧 codex review P1)。best-effort:失败只 warn,
  // 下一次使用 lazy 重建出与新开关一致的 bridge。
  try {
    await shutdownCodexEnvironment();
  } catch (err) {
    log.warn(`shutdownCodexEnvironment on ${reason} failed — cached bridge still stale`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Pi 用 generation lease：活动会话继续使用旧桥，新会话立即重建到新配置。
  invalidatePiEnvironment();
}

async function applyMemoryChangeWithCodexRestart<T extends object>(
  parts: MemoryChangeParts<T>,
): Promise<T & { codexRestartDeferred: boolean }> {
  // 本次变更若覆盖了一个 pending 登记,被门挡住的会话队列必须在 clear 后补
  // 唤醒(门谓词变 false 不会自己触发 drain)。名单此刻采集 —— clear 发生在
  // prepare 关掉全部会话之后,那时已经采不到(review P1 2026-07-23)。
  const gatedSessionIds = deferredCodexRestartHolder?.listGatedSessionIds() ?? [];
  return runMemoryChangeWithCodexRestart(
    {
      prepare: async () => {
        try {
          await prepareCodexForAuthModeChange({ allLocalHosts: true });
        } catch (err) {
          // busy 原样透传 —— 执行体靠它分流延迟路径;其余是真实故障,编码后上抛。
          if (isCredentialModeSwitchBusyError(err)) throw err;
          throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
        }
      },
      finalize: () => finalizeCodexAfterAuthModeChange({ prepareMcpEnvironment: true }),
      cancel: cancelCodexAuthModeChange,
      scheduleDeferredRestart: (reason, applyRuntime) => {
        deferredCodexRestartHolder?.schedule(reason, applyRuntime);
      },
      clearDeferredRestart: () => {
        deferredCodexRestartHolder?.clear();
        for (const sessionId of gatedSessionIds) {
          agentInputCoordinatorHolder?.wakeSession(sessionId, 'deferred-codex-restart-superseded');
        }
      },
      takePendingApplyRuntime: () => deferredCodexRestartHolder?.takePendingApplyRuntime() ?? null,
      logger: log,
    },
    parts,
  );
}

/**
 * 子代理 spawn 配置(`-c agents.*`)变更的统一执行体:复用 Memory 设置的
 * 「能立即软重启就重启,busy 就延迟到全部本地 Codex 会话空闲」链路。子代理配置
 * 自身没有 native 热推维度(唯一杠杆是重启后新 spawn 现读 store),applyRuntime
 * 有意缺省 —— 跨设置域接续由基础设施原子完成,不在这里快照(peek-then-schedule
 * 会被 prepare 的 await 窗口打断,盖掉窗口内 Memory 新登记的回调,review 第 2 轮):
 * busy 路径 service.schedule 对缺省回调做 preserve;立即路径执行体经
 * takePendingApplyRuntime 把排队工作原地补执行后再重启。
 * 调用方(bootstrap-electron 的 SET/RESET)负责先判定变更是否触及 spawn 注入键。
 */
export async function applyCodexSpawnConfigChangeWithRestart<T extends object>(
  persist: () => Promise<T>,
  stillValid?: () => boolean,
): Promise<T & { codexRestartDeferred: boolean }> {
  return applyMemoryChangeWithCodexRestart({
    persist,
    reason: 'subagent-spawn-config-change',
    stillValid,
  });
}

// ─── Sessions push helpers ────────────────────────────────────────────────
// maker-ipc 会话创建路径与 scheduler-host 共享此导出，统一走 emitSessionCreated。
// renderer sessionsStore.onCreated 收到后 forceRefreshAll 重拉所有桶。
export function broadcastSessionCreated(sessionId: string): void {
  emitSessionCreated(sessionId);
}

/**
 * interrupted-turn-resume:turn 收尾打标的唯一实现点。统一规则:「ended 时间戳
 * 定格于逻辑收尾时刻,写入在 persist queue 排空之后」——
 *  - 定格:延后写期间用户若已启动新 turn,新 started 更晚,不被本写伪装成已结束
 *    (MAX 守卫兜回退)。
 *  - drain 后写:本 turn 已入队的持久化(assistant flush / orphan tool_result /
 *    error 行)durable 之前 ended 不落库;进程在此窗口退出时,重启仍满足
 *    startedAt > endedAt,由中断提示兜底,尾部输出 / 错误行不会静默丢失。
 *  - quit freeze 判定在调用时刻而非 drain 完成时刻(markSessionTurnEndedAfterBarrier
 *    内部保证):done 已到、drain 期间 ⌘Q 的已完成 turn 不会因 freeze 丢 ended
 *    而误报中断(review P2);shutdown close 触发的收尾在调用时刻已冻结,照样被挡。
 * done / terminal error / status idle 三条收尾路径都必须走这里,不要在任何
 * 收尾分支直接调 markSessionTurnEnded(时序类 review 反馈已三次命中此点,
 * 2026-07-06 收敛为单点)。
 */
function markTurnEndedAfterPersistDrain(sessionId: string): void {
  markSessionTurnEndedAfterBarrier(sessionId, drainPersistQueue());
}

// ─── Orca collab service holder ───────────────────────────────────────────
// 让其它 main 模块(典型: mcp-integrations/mcp-providers 的 cindy_helper
// control deps)能 deferred 拿到 Orca / handoff 业务函数引用。
//
// 时序: maker-host 在 app 启动早期就构造 mcp-providers (那时 holder 还是 null
// — 仅闭包捕获 holder 引用); 真正调用工具时 registerMakerIpc 早已执行完毕
// 给 holder 赋值, requireOrcaCollabService() 能拿到 ready 的 service。
type SendToSessionCreateDefaults = {
  agentKind: AgentKind;
  model: string;
  providerId?: string | null;
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  fastMode?: boolean | 'ultrafast';
  workingDir: string;
  workspaceKind?: 'project' | 'dialogue';
  projectDir?: string | null;
  permissionMode?: 'ask' | 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions';
};

type SendToSessionInternalResult =
  | {
      ok: true;
      /** 目标 session 的 business id。create 分支回传新建 id;jump 分支回显入参 id。 */
      targetSessionId: string;
      agentKind: AgentKind;
      /** created = 本次新建并投递;resumed = 既有 session 被唤醒;already-active = 已在线直送;queued = 目标繁忙时进入输入队列。 */
      wakeKind: 'resumed' | 'already-active' | 'created' | 'queued';
      targetTitle: string | null;
      targetLastUserSendAt: string | null;
      /** jump 排队时的可寻址句柄；直发 / create 时省略。 */
      queuedMessageId?: string;
      /** create + useWorktree 成功时为新 session 的 worktree 绝对路径;其余情况 undefined。 */
      worktreePath?: string | null;
      projectDir?: string | null;
      workspaceKind?: 'project' | 'dialogue';
      workingDir?: string;
      model?: string;
      effort?: SendToSessionCreateDefaults['effort'] | null;
      fastMode?: boolean | 'ultrafast';
      providerId?: string | null;
    }
  | {
      ok: false;
      errorCode:
        | 'INVALID_ARGS'
        | 'NOT_FOUND'
        | 'ARCHIVED'
        | 'DELETED'
        | 'BUSY'
        | 'AGENT_NOT_READY'
        | 'UNSUPPORTED_CAPABILITY'
        | 'BUDGET_MODEL_REQUIRES_API_MODE'
        | 'PROVIDER_ROUTE_UNAVAILABLE'
        // create 分支专用:dispatcher 无 session 上下文时无法继承配置新建。
        | 'LEAD_NOT_SUPPORTED'
        // create + useWorktree 专用:workingDir 不是 git 仓库 / git 未装 / worktree 创建失败。
        // 显式要隔离却拿不到时硬报,不静默降级成共享工作树(调用方自行决定是否去掉参数重试)。
        | 'WORKTREE_UNAVAILABLE'
        | 'INTERNAL';
      message: string;
    };

/** 暴露给 xdt-helper MCP provider 的协同控制面，必须复用 IPC 同源业务路径。 */
interface OrcaCollabService {
  listSessionQueue: (
    sessionId: string,
  ) => Promise<
    | { ok: true; messages: SessionQueueInspectionEntry[] }
    | { ok: false; errorCode: 'NOT_FOUND' | 'HOST_NOT_READY' | 'INTERNAL'; message: string }
  >;
  listSessionQueuedCounts: (
    sessionIds: string[],
  ) => Promise<
    | { ok: true; counts: Record<string, number> }
    | { ok: false; errorCode: 'HOST_NOT_READY' | 'INTERNAL'; message: string }
  >;
  updateSessionQueuedMessage: (params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
    message: string;
  }) => Promise<
    | { ok: true; queuedMessageId: string }
    | {
        ok: false;
        errorCode:
          | 'NOT_FOUND'
          | 'QUEUED_MESSAGE_NOT_FOUND'
          | 'MESSAGE_CONSUMING'
          | 'NOT_AUTHORIZED'
          | 'INVALID_ARGS'
          | 'HOST_NOT_READY'
          | 'INTERNAL';
        message: string;
      }
  >;
  cancelSessionQueuedMessage: (params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
  }) => Promise<
    | { ok: true; queuedMessageId: string }
    | {
        ok: false;
        errorCode:
          | 'NOT_FOUND'
          | 'QUEUED_MESSAGE_NOT_FOUND'
          | 'MESSAGE_CONSUMING'
          | 'NOT_AUTHORIZED'
          | 'INVALID_ARGS'
          | 'HOST_NOT_READY'
          | 'INTERNAL';
        message: string;
      }
  >;
  steerSessionQueuedMessage: (params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
  }) => Promise<
    SessionQueueSteerResult | { ok: false; errorCode: 'NOT_FOUND' | 'HOST_NOT_READY' | 'INTERNAL'; message: string }
  >;
  moveSessionQueuedMessage: (params: {
    callerSessionId: string;
    targetSessionId: string;
    queuedMessageId: string;
    position: number;
  }) => Promise<
    SessionQueueMoveResult | { ok: false; errorCode: 'NOT_FOUND' | 'HOST_NOT_READY' | 'INTERNAL'; message: string }
  >;
  steerSession: (params: {
    callerSessionId: string;
    targetSessionId: string;
    message: string;
  }) => Promise<
    | { ok: true; queuedMessageId: string }
    | {
        ok: false;
        errorCode:
          | 'NOT_FOUND'
          | 'NO_ACTIVE_TURN'
          | 'UNSUPPORTED_CAPABILITY'
          | 'INPUT_LOCKED'
          | 'DELIVERY_FAILED'
          | 'HOST_NOT_READY'
          | 'INTERNAL';
        message: string;
      }
  >;
  stopSessionTurn: (params: { targetSessionId: string }) => Promise<
    | {
        ok: true;
        status: 'no-active-turn' | 'waiting-for-safe-point' | 'requested' | 'unconfirmed';
        turnGeneration?: number;
        reason?: string;
      }
    | {
        ok: false;
        errorCode: 'NOT_FOUND' | 'UNSUPPORTED_CAPABILITY' | 'HOST_NOT_READY' | 'INTERNAL';
        message: string;
      }
  >;
  getSessionRuntime: (params: {
    targetSessionId: string;
  }) => Promise<
    | { ok: true; runtime: import('./sessionControlService.js').SessionRuntimeDetails }
    | { ok: false; errorCode: 'NOT_FOUND' | 'HOST_NOT_READY' | 'INTERNAL'; message: string }
  >;
  setSessionRuntime: (params: {
    targetSessionId: string;
    expectedGeneration?: number;
    patch: {
      harness?: AgentKind;
      model?: string;
      providerId?: string | null;
      effort?: import('@cindy/maker-core').Effort;
      fastMode?: boolean | 'ultrafast';
    };
  }) => Promise<
    | {
        ok: true;
        status: 'applied' | 'deferred';
        effectiveBoundary?: 'next_send';
        generation: number;
        effectiveProfile: SessionRuntimeProfile;
        pendingMutation: ReturnType<typeof getPendingSessionRuntimeMutation>;
      }
    | {
        ok: false;
        errorCode:
          | 'NOT_FOUND'
          | 'CONFLICT'
          | 'INVALID_ARGS'
          | 'ROUTE_UNAVAILABLE'
          | 'HOST_NOT_READY'
          | 'INTERNAL';
        message: string;
      }
  >;
  sendToSession: (params: {
    /** Host-only script follow-up; preserves target authorization without treating script text as consent. */
    readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
    /** Host-generated stable delivery ID for a script retry, not model-supplied metadata. */
    deliveryClientId?: string;
    messagePurpose?: SessionMessagePurpose;
    /** 省略 → create 新 session;提供 → jump 到该既有 session。 */
    targetSessionId?: string;
    message: string;
    /** 调用方(dispatcher)自身 session id,create 分支据此继承配置;未绑定 session ctx 时为 undefined。 */
    dispatcherSessionId?: string;
    /** create 分支可选标题;省略则用消息首行兜底。 */
    title?: string;
    /** create 分支可选:true = 为新 session 预建独立 git worktree 并以其为 workingDir(jump 忽略)。 */
    useWorktree?: boolean;
    projectDir?: string | null;
    /** create 分支可选:新 session 的工作目录覆盖(绝对路径,须已存在;jump 忽略)。#811 */
    workingDir?: string;
    /** create 分支可选:显式执行配置；未提供的字段继续继承 dispatcher。jump 忽略。 */
    execution?: SendToSessionExecutionOverrides;
    /** Host-owned create defaults for non-session callers such as scheduler script tasks. */
    createDefaults?: SendToSessionCreateDefaults;
  }) => Promise<SendToSessionInternalResult>;
  enableOrca: (
    leadSessionId: string,
    opts: EnableOrcaOptions,
  ) => Promise<{
    teamId: string;
    workerSessionId: string;
    workerId: string;
    dispatched: boolean;
    uiAssignmentSnapshotBeforeMs: number;
    workerPermissionMode: OrcaWorkerPermissionMode;
    dispatchOutcome?: CollabDispatchOutcome;
  }>;
  disableOrca: (leadSessionId: string) => Promise<{ ok: true }>;
  /** start_team 只建立 team，不隐式创建 worker。 */
  startTeam: (params: {
    leadSessionId: string;
    workerPermissionMode?: OrcaWorkerPermissionMode;
  }) => Promise<
    | { ok: true; teamId: string; workerPermissionMode: OrcaWorkerPermissionMode; reused?: boolean }
    | { ok: false; errorCode: string; message: string }
  >;
  createWorker: (params: {
    /** Host-only marker set at the MCP adapter; never accepted from its schema. */
    useCreationPrefs?: boolean;
    leadSessionId: string;
    role: string;
    agent?: AgentKind;
    model?: string;
    providerId?: string;
    effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
    fast?: boolean | 'ultrafast';
    workerPermissionMode?: OrcaWorkerPermissionMode;
    label: string;
    workingDir?: string;
    worktree?: { sourceBranch?: string };
    initialTask?: string;
    initialTaskImages?: string[];
    executionDeviceId?: string;
    /** Worker 的 Agent 所在位置；语义见 OrcaWorkerCreateParams.agentDeviceId。 */
    agentDeviceId?: string | null;
  }) => Promise<
    | {
        ok: true;
        worktreeSource?: import('../../shared/orca-worker-project').WorkerWorktreeSourceSelection;
        resolved?: Extract<import('./orcaWorkerCreationService').OrcaWorkerCreationResult, { ok: true }>['resolved'];
        defaults?: import('./orcaWorkerDefaults').WorkerDefaultsResolution;
        executionDeviceId?: string;
        workerId: string;
        workerSessionId: string;
        workingDir?: string;
        worktree?: { path: string; branch: string };
        softLimitExceeded?: boolean;
        dispatched?: boolean;
        dispatchOutcome?: CollabDispatchOutcome;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  createWorkerFromTask: (params: {
    leadSessionId: string;
    task: string;
    agentKind: AgentKind;
  }) => Promise<
    | {
        ok: true;
        workerId: string;
        workerSessionId: string;
        label: string;
        softLimitExceeded?: boolean;
        dispatched?: boolean;
        dispatchOutcome?: CollabDispatchOutcome;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  listWorkers: (params: { leadSessionId: string }) => Promise<
    | {
        ok: true;
        workers: Array<{
          workerId: string;
          sessionId: string;
          role: string;
          agent: AgentKind;
          model: string;
          effort: string | null;
          label: string | null;
          status: string;
          focused: boolean;
          idleSince: string | null;
        }>;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  getWorkspaceInfo: (params: { leadSessionId: string }) => Promise<
    | {
        ok: true;
        workflow: { workflow_id: string; lead_session_id: string; status: string } | null;
        ui_capacity: number;
        worker_count: number;
        workers: Array<{
          worker_id: string;
          session_id: string;
          status: string;
          session_status: string;
          idle_ms: number | null;
          restored_from_storage: boolean;
          is_working: boolean;
          will_queue: boolean;
          queued_count: number;
          queue_paused: boolean;
          label: string | null;
          role: string;
          agent_kind: AgentKind;
          model: string;
          effort: string | null;
          focused: boolean;
          working_dir: string;
          owns_worktree: boolean;
          worktree?: { path: string; branch: string };
          execution_device?: {
            device_id: string;
            device_name: string | null;
            reachable: boolean | null;
          };
        }>;
        execution_devices?: Array<{
          device_id: string;
          name: string;
          platform: string | null;
          supported: boolean;
        }>;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  getWorkerStatus: (params: { leadSessionId: string; workerId: string }) => Promise<
    | {
        ok: true;
        worker_id: string;
        session_id: string;
        status: string;
        session_status: string;
        idle_ms: number | null;
        restored_from_storage: boolean;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  readWorker: (params: { leadSessionId: string; workerId: string }) => Promise<
    | {
        ok: true;
        worker_id: string;
        session_id: string;
        status: string;
        session_status: string;
        result: string;
        /** Worker 本轮 turn 的 terminal error 摘要(已脱敏);本轮没失败时为 null。 */
        turnError: {
          message: string;
          reason?: string;
          sdkError?: string;
          toolLoop?: string;
          createdAt: string;
        } | null;
      }
    | { ok: false; errorCode: string; message: string }
  >;
  switchFocus: (params: {
    leadSessionId: string;
    workerIdOrLabel: string;
  }) => Promise<{ ok: true; workerId: string } | { ok: false; errorCode: string; message: string }>;
  // sendToWorker 的语义跟 sendToSession 的 create 分支完全不同 — worker 派活
  // 永远投递到既有 worker session，绝不创建新 session。holder 只暴露 service
  // 边界的窄契约，避免 sendToSession 的 create 模式漏进 worker 派活语义。
  sendToWorker: (params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
    delivery?: 'queue' | 'steer';
    imagePaths?: string[];
  }) => Promise<SendToWorkerResult>;
  interruptWorker: (params: {
    callerLeadSessionId: string;
    targetSessionId: string;
    message: string;
  }) => Promise<InterruptWorkerResult>;
  // 排队消息控制:只作用于 lead 自己发出的 orca 排队条目,归属校验与 send/idle/archive 同一套 resolveWorkerRef。
  listWorkerQueuedMessages: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
  }) => Promise<ListWorkerQueuedMessagesResult>;
  steerWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
  }) => Promise<SteerWorkerQueuedMessageResult>;
  moveWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef?: string;
    queuedMessageId: string;
    position: number;
  }) => Promise<MoveWorkerQueuedMessageResult>;
  updateWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
    message: string;
  }) => Promise<WorkerQueuedMessageControlResult>;
  cancelWorkerQueuedMessage: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageId: string;
  }) => Promise<WorkerQueuedMessageControlResult>;
  mergeWorkerQueuedMessages: (params: {
    callerLeadSessionId: string;
    workerRef: string;
    queuedMessageIds: string[];
    message: string;
  }) => Promise<MergeWorkerQueuedMessagesResult>;
  idleWorker: (params: {
    callerLeadSessionId: string;
    workerId: string;
    expectedStatus?: 'done';
  }) => Promise<
    { ok: true; workerId?: string } | { ok: false; errorCode: string; message: string }
  >;
  endTeam: (params: {
    leadSessionId: string;
  }) => Promise<{ ok: true } | { ok: false; errorCode: string; message: string }>;
  archiveWorker: (params: {
    callerLeadSessionId: string;
    workerId: string;
  }) => Promise<
    { ok: true; workerId?: string } | { ok: false; errorCode: string; message: string }
  >;
  updateWorker: (params: {
    callerLeadSessionId: string;
    workerId: string;
    role?: string;
    label?: string;
  }) => Promise<
    | { ok: true; workerId: string; role: string; label: string | null }
    | { ok: false; errorCode: string; message: string }
  >;
  listAvailableModels: (params: {
    agent?: AgentKind;
    callerSessionId?: string;
    /** Worker task/model discovery is owned by this execution computer. */
    executionDeviceId?: string;
    /** 列哪里的模型：缺省 = Lead 所在位置；null = 任务所在电脑；string = 那台电脑或分享。 */
    agentDeviceId?: string | null;
  }) => Promise<
    | {
        ok: true;
        /** 本次列出的位置(null = 任务所在电脑)。 */
        agentDeviceId?: string | null;
        /** 可以放 Worker Agent 的其他位置(同账号电脑与收到的分享)。 */
        locations?: Array<{ agentDeviceId: string; name: string }>;
        codex?: Array<{
          id: string;
          label: string;
          providers?: Array<{ id: string; name: string }>;
          defaultProviderId?: string | null;
        }>;
        claude_code?: Array<{
          id: string;
          label: string;
          providers?: Array<{ id: string; name: string }>;
          defaultProviderId?: string | null;
        }>;
        pi?: Array<{
          id: string;
          label: string;
          providers?: Array<{ id: string; name: string }>;
          defaultProviderId?: string | null;
        }>;
      }
    | { ok: false; errorCode: string; message: string }
  >;
}

interface EnableOrcaOptions {
  workerAgent: AgentKind;
  delegateTask?: string;
  role?: string;
  label?: string;
  model?: string;
  effort?: OrcaWorkerEffort;
  fast?: boolean | 'ultrafast';
  /** 显式选定的模型来源;语义见 OrcaWorkerCreateParams.providerId。 */
  providerId?: string | null;
  /** Worker 创建默认权限；缺省沿用当前偏好，显式值会更新偏好。 */
  workerPermissionMode?: OrcaWorkerPermissionMode;
  /** 新建 Lead 专用：先建 Worker，等首条 Lead 输入 accepted 且可查询后再派任务。 */
  deferDelegateTask?: boolean;
  /** 首个 Worker 放到同账号另一台电脑运行；缺省 = 本机。 */
  executionDeviceId?: string;
  /** 运行设备上的工作目录；缺省由那台分配。只在指定运行设备时生效。 */
  workingDir?: string;
  /** 首个 Worker 的 Agent 所在位置(远程供应商)；语义见 OrcaWorkerCreateParams.agentDeviceId。 */
  agentDeviceId?: string | null;
  worktree?: WorkerWorktreeRequest;
}

let orcaCollabServiceHolder: OrcaCollabService | null = null;
let botDelegationServiceHolder: BotDelegationService | null = null;
let taskCompletionDeliveryHolder: TaskCompletionDeliveryHost | null = null;
let taskCompletionDeliveryScope: string | null = null;
function taskCompletionDeliveryForOwner(): TaskCompletionDeliveryHost | null {
  if (isAppSessionBoundaryPending()) return null;
  const scope = activeOwnerScopeKey();
  if (!taskCompletionDeliveryHolder || taskCompletionDeliveryScope !== scope) {
    taskCompletionDeliveryHolder?.dispose();
    taskCompletionDeliveryScope = scope;
    taskCompletionDeliveryHolder = createTaskCompletionDeliveryHost(input => botGroupChatServiceHolder
      ? botGroupChatServiceHolder.postCompanionTaskMessage(input)
      : Promise.resolve({ ok: false, errorCode: 'GROUP_CHANNEL_UNAVAILABLE', retryable: true }));
    void taskCompletionDeliveryHolder.restore().catch(() => log.warn('Task delivery restore deferred'));
  }
  return taskCompletionDeliveryHolder;
}
let botDirectMessageServiceHolder: BotDirectMessageService | null = null;
let botGroupChatServiceHolder: BotGroupChatService | null = null;
/**
 * Settle a pending account / endpoint switch before using the companion runtime: the lazy Chat
 * Server wrapper rebinds only when touched. (The home registry itself is owner-scoped.)
 */
function settleCompanionOwner(): void { void botGroupChatServiceHolder?.chatServer; }
let unsubscribeCompanionCloudBroadcast: (() => void) | null = null;
/** What a companion that arrived on this computer could not keep (shown once in its chat). */
const companionArrivalNotices = (botId: string) => activeCompanionCloud()?.arrivalNotices(botId) ?? [];
const listCompanionDevices = async () => (await handleListDevices(deviceDirectoryDeps())).devices;
/** Cloud-companion version of another computer's Cindy; 0 when it is old or cannot be reached. */
async function companionCloudPeerVersion(deviceId: string): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      invokeDeviceValue(invokeBotPeer, deviceId, COMPANION_CLOUD_CAPS_CHANNEL, []),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('[INVOKE_TIMEOUT] caps probe timed out')), 5_000); }),
    ]);
    return companionCloudCapsVersion(value);
  } catch { return 0; } finally { clearTimeout(timer); }
}
const COMPANION_FAILURE_CODES: ReadonlySet<CompanionCloudFailureCode> = new Set<CompanionCloudFailureCode>(
  ['HOME_CONFLICT', 'OFFLINE', 'NOT_ENABLED', 'FAILED', 'TARGET_UNAVAILABLE', 'BUSY', 'HOME_OUTDATED', 'PAUSED']);
/** Kept and merged Cindy ids from a request (local IPC or another computer). */
function companionMergeIds(keepBotId: unknown, fromBotIds: unknown): { keep: string; from: string[] } {
  if (typeof keepBotId !== 'string' || !keepBotId || keepBotId.length > 200) throwIpcError('INVALID_PARAMS', 'keepBotId required');
  if (!Array.isArray(fromBotIds) || !fromBotIds.length || fromBotIds.length > 20
    || fromBotIds.some(id => typeof id !== 'string' || !id || id.length > 200)) throwIpcError('INVALID_PARAMS', 'fromBotIds required');
  return { keep: keepBotId, from: [...new Set(fromBotIds as string[])].filter(id => id !== keepBotId) };
}
/** A merge answered by another computer; anything malformed is a plain failure. */
function companionMergeResult(value: unknown): CompanionMergeResult {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const count = (key: string) => typeof record[key] === 'number' && Number.isFinite(record[key]) ? record[key] as number : 0;
  if (record.ok === true) return { ok: true, merged: count('merged'), messages: count('messages'), memories: count('memories'), skills: count('skills'),
    renamed: Array.isArray(record.renamed) ? record.renamed.filter((name): name is string => typeof name === 'string').slice(0, 200) : [] };
  return { ok: false, code: companionFailureCode(typeof record.code === 'string' ? record.code : 'FAILED') };
}
/** What a move does while the companion is still working; anything else is the default (fail as busy). */
function companionSwitchOptions(value: unknown): CompanionSwitchOptions | undefined {
  const whenBusy = value && typeof value === 'object' ? (value as { whenBusy?: unknown }).whenBusy : undefined;
  return whenBusy === 'wait' || whenBusy === 'stop' ? { whenBusy } : undefined;
}
/** A failure code answered by another computer; unknown codes (newer versions) are plain failures. */
function companionFailureCode(code: string): CompanionCloudFailureCode {
  return COMPANION_FAILURE_CODES.has(code as CompanionCloudFailureCode) ? code as CompanionCloudFailureCode : 'FAILED';
}

const botRuntimeRestoreCoordinator = createBotRuntimeRestoreCoordinator({
  readDbIdentity: () => {
    const snapshot = getCurrentDbClientSnapshot();
    return snapshot
      ? { userId: snapshot.userId, clientEpoch: snapshot.clientEpoch }
      : null;
  },
  readServices: () => ({
    directMessages: botDirectMessageServiceHolder,
    delegation: botDelegationServiceHolder,
  }),
  log,
});

export function restoreBotRuntimeForCurrentOwner(): Promise<boolean> {
  return botRuntimeRestoreCoordinator.restoreCurrentOwner();
}

/** 按当前账号恢复协同远端 Worker 的轮询；数据库未就绪时跳过，由接管后的调用补上。 */
export async function restoreOrcaRemoteWorkersForCurrentOwner(): Promise<void> {
  const remote = orcaRemoteWorkersForHost;
  if (!remote || !tryGetDbClient()) return;
  await remote.start().catch((err) =>
    log.warn('orca remote workers: restore failed', {
      err: err instanceof Error ? err.message : String(err),
    }),
  );
}

/** 账号边界：停掉上一账号远端 Worker 的轮询与补发，避免写进下一个账号的数据库。 */
export function stopOrcaRemoteWorkersForOwnerBoundary(): void {
  orcaRemoteWorkersForHost?.stop();
}

export function captureRemoteWorkerReportSettlement(
  sessionId: string, reportedInputClientIds: readonly string[],
): () => Promise<void> {
  return orcaRemoteWorkersForHost?.captureReportSettlement(sessionId, reportedInputClientIds)
    ?? (async () => {});
}

function markWorkerManualInterruptIfKnown(
  sessionId: string,
  reason: 'input_stop' | 'abort_session',
): boolean {
  if (!isKnownOrcaWorkerSession(sessionId)) return false;
  markManualInterrupt(sessionId, reason);
  return true;
}

export type {
  DispatchOrcaInterAgentMessageParams,
  DispatchOrcaInterAgentMessageResult,
  OrcaInterAgentMessageSource,
};

type DispatchOrcaInterAgentMessage = (
  params: DispatchOrcaInterAgentMessageParams,
) => Promise<DispatchOrcaInterAgentMessageResult>;

let dispatchInterAgentMessageHolder: DispatchOrcaInterAgentMessage | null = null;

/** Local/SSH sessions settle reports without completing the Worker turn. */
export function captureLocalWorkerReport(sessionId: string): (accepted: boolean) => Promise<void> {
  if (!orcaTeamServiceForEvents) throw new Error('Orca team service is not initialized');
  return orcaTeamServiceForEvents.captureLocalWorkerReport(sessionId);
}

export async function dispatchInterAgentMessage(
  params: DispatchOrcaInterAgentMessageParams,
): Promise<DispatchOrcaInterAgentMessageResult> {
  const dispatch = dispatchInterAgentMessageHolder;
  if (!dispatch) {
    return {
      ok: false,
      dispatchOutcome: {
        ...createHostSendFailure(
          'SEND_FAILED',
          'orca inter-agent dispatch service not initialized',
        ),
        source: params.meta.source,
        context: params.meta.context,
      },
    };
  }
  return dispatch(params);
}

/** 模块级 idle watcher；停止后不再持有可能已经失效的 maker 引用。 */
let idleReleaseWatcher: OrcaIdleReleaseWatcher | null = null;

/** 模块级 pi 普通会话 idle watcher；与 Orca watcher 同一生命周期。 */
let piIdleReleaseWatcher: PiIdleReleaseWatcher | null = null;

/**
 * 取 Orca collab service, ready 前返 null。registerMakerIpc 执行完成后 holder
 * 被赋值, 之前调本函数会拿到 null —— 调用方 (典型: mcp-providers.ts 的 control
 * 回调) 应当把 null 翻译成业务错误码 (如 HOST_NOT_READY) 返给 LLM, 而不是抛
 * raw Error 让 LLM 看到一串 internal message。
 *
 * 之所以保留 null 而非抛错: LLM 通常在 session 已创建后才调工具, 那时 holder
 * 早已 ready; 但万一 wiring 改了 / 启动顺序变了, null 的边沿能在 mcp-providers
 * 那层精确翻译, 比抛 Error 友好。
 */
export function tryGetOrcaCollabService(): OrcaCollabService | null {
  return orcaCollabServiceHolder;
}

export function tryGetBotDelegationService(): BotDelegationService | null {
  return botDelegationServiceHolder;
}

export function tryGetBotDirectMessageService(): BotDirectMessageService | null {
  return botDirectMessageServiceHolder;
}

function createBridgeWorkerLabel(task: string): string {
  const suffix = createId().slice(0, 6).toLowerCase();
  const base = task
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const maxBaseLength = 32 - suffix.length - 1;
  const prefix = base.slice(0, maxBaseLength).replace(/-+$/g, '') || 'worker';
  const label = `${prefix}-${suffix}`;
  const normalized = normalizeOrcaWorkerLabel(label);
  return normalized.ok ? normalized.value : `worker-${suffix}`;
}

/** 停止 idle watcher setInterval (app quit 时调, maker 可能已 shutdown)。 */
export function stopOrcaIdleWatcher(): void {
  idleReleaseWatcher?.stop();
  idleReleaseWatcher = null;
}

/** 停止 pi 普通会话 idle watcher (app quit 时调, maker 可能已 shutdown)。 */
export function stopPiIdleReleaseWatcher(): void {
  piIdleReleaseWatcher?.stop();
  piIdleReleaseWatcher = null;
}

function requireAgentKind(value: unknown): AgentKind {
  if (value === 'claude-code' || value === 'codex' || value === 'pi') return value;
  throwIpcError('INVALID_PARAMS', 'agentKind required');
}

type IpcUserMessage =
  string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };

async function prepareUserMessageForAgent(
  sessionId: string,
  message: unknown,
  logPrefix: 'send' | 'steer',
): Promise<IpcUserMessage> {
  const msg = message as IpcUserMessage;
  // 归一化 image/file 块到真实 fs path (xdt-image:// 反查、F6 base64 落临时文件、
  // clipboard:// 占位丢弃), 让 maker-core 收到的 path 一律可 fs.readFile。
  //
  // send 与 steer 必须共用这一层：插话是投递模式，不是缩水版内容类型。
  // 过去队列 bug 的根源就是 busy/idle 两条路径各自拼消息，导致附件、mention、
  // 持久化内容不同步；这里把 main 边界也收敛成同一个 helper。
  const normalized = await normalizeUserMessage(sessionId, msg);
  const sentImageUrls = imageCacheStore.collectSessionImageUrls(msg);
  if (sentImageUrls.length > 0) {
    const mark = await imageCacheStore.markFilesCommitted(sentImageUrls);
    if (mark.errors > 0) {
      log.warn(`${logPrefix}: mark image cache committed had errors`, {
        sessionId,
        imageCount: sentImageUrls.length,
        marked: mark.marked,
        skipped: mark.skipped,
        errors: mark.errors,
      });
    }
  }
  // cindy-media 晋升必须跟 durable user message 同步发生(createMessage 的
  // commitMessageMediaRefs)。这里仍可能在消息行落库前被 /clear 或 steer 取消；
  // 若提前挂 session-attachment 粗引用，取消路径没有 owner token 可补偿，清空后
  // 会把无主 blob 永久 pin 在 session 上。排队物化的本地副本由自身 ownership
  // registry 管理；直接发送则交给 durable message writer 在 row 成功后挂账。
  return normalized as IpcUserMessage;
}

function summarizeIpcUserMessage(message: IpcUserMessage): Record<string, unknown> {
  if (typeof message === 'string') {
    return { contentType: 'string', textLen: message.length };
  }
  const content = message.content;
  if (typeof content === 'string') {
    return { contentType: 'string', textLen: content.length };
  }
  let textLen = 0;
  let imageCount = 0;
  let fileCount = 0;
  let mentionCount = 0;
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') textLen += block.text.length;
    else if (block.type === 'image') imageCount += 1;
    else if (block.type === 'file') fileCount += 1;
    else if (block.type === 'mention') mentionCount += 1;
  }
  return {
    contentType: 'blocks',
    blockCount: content.length,
    textLen,
    imageCount,
    fileCount,
    mentionCount,
  };
}

/**
 * 待解决的 interaction 请求(permission/ask/plan 三合一)—— 用 promise 跨 IPC 边界。
 * key: requestId, value: resolver + owning session. ask/plan intentionally do
 * not use a timeout because they represent explicit product decisions, not a
 * transient permission prompt.
 */
const PERMISSION_INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;

interface PendingInteractionEntry {
  sharedPermission?: import('./sharedPermission').SharedPermission;
  sessionId: string;
  kind: InteractionRequest['kind'];
  resolve: (decision: InteractionDecision) => void;
  /**
   * 原始 InteractionRequest —— 留着是为了 feishu 接管时能"重发"卡片到飞书,
   * 以及 GET_PENDING_INTERACTIONS 快照重建(新窗口/重连/刷新打开会话时重建面板)。
   */
  request: InteractionRequest;
  /**
   * ask_user / plan_review 落库消息的 persistId(permission 无)。快照重建时回传给
   * renderer,让重建出的 pending 复用同一条消息(按 requestId 去重,不产生重复气泡)。
   */
  persistId?: string;
  timeoutId?: ReturnType<typeof setTimeout>;
  timeoutDeadlineAt?: number;
  timeoutRemainingMs?: number;
  /** IM owns presentation/timeouts; Host retains the execution and cancellation boundary. */
  migrated?: boolean;
  deferredDecision?: InteractionDecision;
}

const pendingInteractionResolvers = new Map<string, PendingInteractionEntry>();

/**
 * submit_github_issue 工具的提交前确认桥(kind='issue_confirm')。独立于
 * pendingInteractionResolvers —— 那套 map 只服务 agent 发起的 InteractionRequest
 * 闭合 union,且 feishu /ctr 接管会整体搬走;issue 确认卡只在 desktop 出现,
 * 超时/会话清理由桥自己兜底。复用同一对 INTERACTION_REQUEST / RESOLVE_INTERACTION
 * channel,renderer 按 kind 分发。
 */
// 桌面专属确认卡的 IM 侧提示(#926):卡片仍只在桌面出现(设计边界不动),
// 但飞书绑定会话的用户会即时收到「去桌面确认」的文字提示,不再默等到超时。
const desktopConfirmImNotifier = createFeishuDesktopConfirmNotifier();

const issueConfirmBridge = new IssueConfirmBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
  logger: log,
  onDesktopOnlyConfirmPending: (sessionId) =>
    desktopConfirmImNotifier(sessionId, '「提交 GitHub issue」的确认卡'),
});

const mcpSetupBridge = new McpSetupBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
});
onAppSessionInvalidated(() => mcpSetupBridge.cleanupAll());

export function requestMcpSetupForSession(
  sessionId: string, sessionInstanceId: string, proposal: McpSetupProposal,
) {
  const owner = activeOwnerScopeKey();
  return mcpSetupBridge.request(sessionId, proposal, () =>
    !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner &&
    getMakerIfReady()?.getSession(sessionId)?.instanceId === sessionInstanceId);
}

const renameSessionsConfirmBridge = new RenameSessionsConfirmBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
  logger: log,
  onDesktopOnlyConfirmPending: (sessionId) =>
    desktopConfirmImNotifier(sessionId, '「批量重命名任务」的确认卡'),
});

const orcaWorkerPermissionConfirmBridge = new OrcaWorkerPermissionConfirmBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
  logger: log,
});

const taskActionConfirmBridge = new OrcaWorkerPermissionConfirmBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
  logger: log,
});

export async function confirmTaskAction(
  sessionId: string, tool: string, args: unknown, context?: TaskActionConfirmation,
): Promise<boolean> {
  const session = getMakerIfReady()?.getSession(sessionId);
  if (!session) return false;
  const controller = new AbortController();
  const unsubscribe = session.onStatusChange(status => {
    if (status !== 'active') controller.abort();
  });
  const input = structuredClone(context?.details ? { action: args, ...context.details } : args) as Record<string, unknown>;
  const description = t(context?.risk ? `taskActionConfirmation.${context.risk}` : 'taskActionConfirmation.once');
  const request: Extract<InteractionRequest, { kind: 'permission' }> = {
    kind: 'permission', requestId: randomUUID(),
    title: t('taskActionConfirmation.title'),
    // Generic tool previews are shortened. The owner must see the complete
    // command, child request or standing instructions here, including on remote cards.
    description: context?.risk
      ? `${description}\n\n${JSON.stringify(input, null, 2)}` : description,
    toolName: `mcp__${context?.server ?? 'cindy_helper'}__${tool}`,
    input,
    metadata: { hostOwnedConfirmation: 'task_action' },
  };
  try {
    // Publish the ordinary waiting/permission lifecycle before awaiting a decision.
    // Desktop, remote phone and IM resolve the same pending request, never a retry.
    const result = await session.runHostInteraction(request,
      () => requestHostInteraction(session, request, controller.signal));
    return result.kind === 'permission' && result.behavior === 'allow';
  } finally {
    unsubscribe();
  }
}

/** Snapshot the actual child request after the delegation service checks its owner. */
export async function captureTaskActionPermissionRequest(sessionId: string, taskId: string) {
  const task = await botDelegationServiceHolder?.getSessionTask(sessionId, taskId);
  if (!task?.ok || !task.task.session_id || !task.task.pendingInteraction) return null;
  const childId = task.task.session_id;
  const requestId = task.task.pendingInteraction.requestId;
  const pending = getPendingInteractionsForSession(childId).find(entry => entry.request.requestId === requestId);
  if (!pending || (pending.request.kind !== 'permission' && pending.request.kind !== 'plan_review')) return null;
  const request = structuredClone(pending.request);
  const signature = JSON.stringify(request);
  const child = getMakerIfReady()?.getSession(childId);
  return {
    details: { task: { id: taskId, title: task.task.title }, request },
    assertCurrent() {
      const current = getPendingInteractionsForSession(childId).find(entry => entry.request.requestId === requestId);
      if (getMakerIfReady()?.getSession(childId) !== child || !current || JSON.stringify(current.request) !== signature)
        throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    },
  };
}

/**
 * ghost_call 过户 workdir 外文件的确认桥(kind='ghost_grant_confirm')。
 * 单例挂在 cindy-brain 模块里(ghost.ts 经 getGhostGrantConfirmBridge 消费),
 * 这里只负责注入 broadcast;pending 语义与 issue 确认卡一致。
 */
const ghostGrantConfirmBridge = initGhostGrantConfirmBridge({
  broadcast: (channel, payload) => broadcastToAllWindows(channel, payload),
  logger: log,
  onDesktopOnlyConfirmPending: (sessionId) =>
    desktopConfirmImNotifier(sessionId, '「插件文件授权」的确认卡'),
});

const ghostSetupInteractionBridge = initGhostSetupInteractionBridge({
  broadcast: (channel, payload) => {
    broadcastToAllWindows(channel, payload);
    const value = payload as {
      sessionId?: unknown;
      requestId?: unknown;
      request?: GhostSetupInteractionSnapshot;
    };
    if (typeof value.sessionId !== 'string') return;
    // Setup waits are part of hasPendingAgentInteractionForSession, but bypass the router.
    // Refresh after the coordinator marks a terminal snapshot complete (before its UI grace).
    botGroupChatServiceHolder?.refreshPendingInteraction(value.sessionId);
    if (channel === MAKER_PUSH.INTERACTION_REQUEST && value.request?.kind === 'plugin_setup') {
      if (!shouldNotifyAgentIslandForSession(value.sessionId)) return;
      if (value.request.terminal === true) {
        // The Renderer keeps the terminal snapshot for its short visual
        // grace, while Agent Island must stop treating it as attention now.
        getAgentIslandService()?.handleInteractionDismissed(
          value.sessionId,
          value.request.requestId,
        );
        return;
      }
      const activeStep = value.request.steps.find(
        (step) => step.phase !== 'satisfied' && step.phase !== 'cancelled',
      );
      getAgentIslandService()?.handlePluginSetupInteraction(
        value.sessionId,
        value.request.requestId,
        activeStep?.title ??
          t('newChat.pluginSetup.title').replace('{{name}}', value.request.ghost.name),
      );
      return;
    }
    if (channel === MAKER_PUSH.INTERACTION_DISMISSED && typeof value.requestId === 'string') {
      getAgentIslandService()?.handleInteractionDismissed(value.sessionId, value.requestId);
    }
  },
  logger: log,
});

/**
 * 代输入 (input handoff). Like Desktop-only confirmations these are Host-owned
 * waits: they never block a later user turn and are not turn-idle zombies.
 * Broadcasts carry step structure only; owner values never leave the
 * trusted local channel or the signed v3 exchange.
 */
/** Who is answering: this Desktop, or the server-verified controller device. */
function inputHandoffActor(): InputHandoffHolder {
  const context = getDeviceLinkInvokeContext();
  if (!context) return { local: true };
  return { deviceId: context.controllerDeviceId };
}
function describeInputHandoffDevice(deviceId: string): Omit<InputHandoffHolder, 'local' | 'deviceId'> {
  const source = readDeviceLinkInvokeSourceDevice();
  const name = (source?.deviceId === deviceId ? source.name : undefined) ?? readLastKnownDeviceNames()[deviceId];
  return {
    ...(name ? { name: name.slice(0, 60) } : {}),
    ...(source?.deviceId === deviceId ? { platform: source.platform } : {}),
  };
}
const inputHandoffImNotifier = createFeishuDesktopConfirmNotifier(buildInputHandoffNoticeText);
/**
 * Tell the owner a screen is waiting, wherever they are. The phone push is
 * sent from main (not the renderer) so an unattended desktop with Cindy
 * focused still alerts, and each new screen alerts again. The body is fixed
 * copy: no screen contents, no purpose text, never a value.
 */
function notifyInputHandoffOwner(sessionId: string, snapshot: InputHandoffSnapshot): void {
  // 「消息免打扰」任务不提醒主人:这一行的 IM 指引(渠道内一行 / 飞书兜底)与
  // 手机推送都不发。推送侧另有同一道门,这里同时收掉 IM 一侧。
  if (isSessionNotificationsMutedSync(sessionId)) return;
  const generation = getMobileNotifyGeneration();
  const ownerScope = captureDataOwnerBroadcastScope();
  const titleRead = readSessionTitle(sessionId);
  // Register before any await: Renderer can race both lookup and handoff completion.
  void notifyInputHandoffOnce(sessionId, snapshot.requestId, async () => {
    const title = await titleRead;
    if (!isDataOwnerBroadcastScopeCurrent(ownerScope) || isSessionNotificationsMutedSync(sessionId)) return true;
    if (sendInputHandoffChannelNotice(sessionId, buildInputHandoffNoticeText(title), log)) return true;
    return inputHandoffImNotifier(sessionId, title);
  }, () => isDataOwnerBroadcastScopeCurrent(ownerScope))
    .catch(err => log.warn('[input-handoff] owner IM notice failed (non-fatal)', err));
  void (async () => {
    try {
      const [title, preview] = await Promise.all([
        titleRead,
        readSessionNotificationPreview(sessionId, false).catch(() => undefined),
      ]);
      // Preserve main's send-time mute check after the asynchronous reads.
      if (isSessionNotificationsMutedSync(sessionId)) return;
      sendMobileSessionNotify({
        sessionId,
        title: preview?.teammateName ?? title,
        kind: 'needs-reply',
        fallbackBody: getInputHandoffNotificationBody(),
        eventId: `input-handoff:${snapshot.requestId}:${snapshot.stepNumber}`,
        generation,
        ...(preview?.teammateBotId ? { teammateBotId: preview.teammateBotId } : {}),
        ...(preview?.teammateAvatar ? { teammateAvatar: preview.teammateAvatar } : {}),
      });
    } catch (err) {
      log.warn('[input-handoff] owner push failed (non-fatal)', err);
    }
  })();
}
let inputHandoffContinuation:
  | ((sessionId: string, requestId: string, message: string) => Promise<void>)
  | null = null;
initInputHandoffService({
  broadcast: (channel, payload) => {
    broadcastToAllWindows(channel, payload);
    const value = payload as { sessionId?: unknown; requestId?: unknown; request?: InputHandoffSnapshot };
    if (typeof value.sessionId !== 'string') return;
    if (channel === MAKER_PUSH.INTERACTION_REQUEST && value.request?.kind === 'input_handoff') {
      if (!shouldNotifyAgentIslandForSession(value.sessionId)) return;
      if (value.request.terminal === true) {
        getAgentIslandService()?.handleInteractionDismissed(value.sessionId, value.request.requestId);
        return;
      }
      getAgentIslandService()?.handlePluginSetupInteraction(
        value.sessionId,
        value.request.requestId,
        value.request.purpose,
        'input_handoff',
      );
      return;
    }
    if (channel === MAKER_PUSH.INTERACTION_DISMISSED && typeof value.requestId === 'string') {
      getAgentIslandService()?.handleInteractionDismissed(value.sessionId, value.requestId);
    }
  },
  createDriver: () => (process.platform === 'darwin' ? createMacHandoffDriver() : null),
  ...(process.platform === 'darwin' ? { qrFromPicture: readPictureQr } : {}),
  hostPid: process.pid,
  remoteInputAvailable: supportsRemotePluginOauth,
  // A live view of just the window rides remote desktop, so only where the owner allowed it.
  liveViewAvailable: () => {
    if (process.platform !== 'darwin') return false;
    const settings = readDeviceLinkSettings();
    return settings.remoteControlEnabled && settings.remoteDesktopEnabled;
  },
  notifyOwner: (sessionId, snapshot) => notifyInputHandoffOwner(sessionId, snapshot),
  describeDevice: describeInputHandoffDevice,
  onClosed: (sessionId, requestId) => {
    forgetInputHandoffNotice(sessionId, requestId);
  },
  continueAgent: async (sessionId, requestId, message) => {
    if (!inputHandoffContinuation) throw new Error('INPUT_HANDOFF_CONTINUATION_UNAVAILABLE');
    await inputHandoffContinuation(sessionId, requestId, message);
  },
  logger: log,
});
// sudo / ssh / git password prompts in the owner's local tasks become one-step 代输入 cards.
initInputHandoffAskpass({
  getAuthRecovery: resolveGithubAuthRecovery,
  startTerminalPrompt: (request) => getInputHandoffService()?.startTerminalPrompt(request) ?? { ok: false },
  isDisabledForSession: isInputHandoffDisabledForSession,
  logger: log,
});
onQuit('input-handoff-askpass', closeInputHandoffAskpass, 'async');

initGhostSetupCoordinator({
  getTargetToken: ghostInstallMutationTargetFor,
  remoteConnection: true,
  changeBus: getGhostSetupChangeBus(),
  bridge: ghostSetupInteractionBridge,
  resolveStoreId: (ghostId) => {
    const ghost = findGhostForInstanceId(ghostId);
    return ghost ? installedGhostStoragePart(ghost) : ghostId;
  },
  assess: (ghostId) => getGhostSetupAssessment(ghostId),
  validateTarget: (ghostId, tool, workingDir) => {
    // Coordinator 的 UI 只消费 TARGET_UNAVAILABLE 状态；这里的 message 会随
    // ensureReady 结果回到模型，因此与 ghost_info / ghost_call 共用同一口径。
    const instance = findGhostForInstanceId(ghostId);
    const visibility = classifyGhostVisibility(
      instance?.manifest.id ?? ghostId,
      workingDir ?? null,
      {
        listGhosts: () => getGhostManager().list(),
        isAvailableForActiveSession: isGhostAvailableForActiveSession,
        isDisabledForWorkdir: isGhostDisabledForWorkdir,
      },
      instance && hasDeliveryNamespace(instance) ? instance.namespace : undefined,
    );
    if (!visibility.ok) return visibility;
    const ghost = visibility.ghost;
    if (tool && !(ghost.manifest.tools ?? []).some((candidate) => candidate.name === tool)) {
      return {
        ok: false,
        errorCode: 'TOOL_NOT_FOUND',
        message: toolNotFoundMessage(ghostId, tool, ghost.manifest.tools),
      };
    }
    return { ok: true };
  },
  getGhostIdentity: (ghostId) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return null;
    return {
      id: installedGhostStoragePart(ghost),
      name: ghost.manifest.name,
      ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
    };
  },
  executeAction: ({ sessionId, ghostId, action, responseTarget, assertCurrent }) =>
    executeGhostSetupAction({
      sessionId,
      ghostId,
      action,
      assertCurrent,
      ...(responseTarget ? { responseTarget } : {}),
    }),
  executeInlineAction: executeGhostSetupInlineAction,
  timeoutMessage: () => t('newChat.pluginSetup.timeout'),
  cancelledMessage: () => t('newChat.pluginSetup.cancelled'),
  logger: log,
});

initializePluginOauthCards({
  settings: remotePluginSettings,
  bindConnection: bindGhostSetupConnectionAction,
  identity: currentOauthIdentityScope,
  loadKey: loadOauthSigningKey,
  bridge: ghostSetupInteractionBridge,
  bots: getBotAuthorizationService,
  inputHandoff: getInputHandoffService,
  owner: () => currentOauthIdentityScope() ? activeOwnerScopeKey() : null,
  available: peer => {
    const settings = readDeviceLinkSettings();
    return getDeviceLinkStatus() === 'online' && settings.remoteControlEnabled && !settings.revokedControllers.includes(peer);
  },
});

function clearPendingInteraction(requestId: string): PendingInteractionEntry | null {
  const entry = pendingInteractionResolvers.get(requestId);
  if (!entry) return null;
  pendingInteractionResolvers.delete(requestId);
  if (entry.timeoutId) clearTimeout(entry.timeoutId);
  return entry;
}

/** Permission safety time counts only while its owning task can accept input. */
function schedulePendingPermissionTimeout(requestId: string, entry: PendingInteractionEntry): void {
  if (entry.migrated || entry.sharedPermission || entry.kind !== 'permission' || entry.timeoutId !== undefined
    || pendingInteractionResolvers.get(requestId) !== entry
    || agentInputCoordinatorHolder?.isExecutionPaused(entry.sessionId)) return;
  const remaining = entry.timeoutRemainingMs ?? PERMISSION_INTERACTION_TIMEOUT_MS;
  entry.timeoutDeadlineAt = Date.now() + remaining;
  entry.timeoutId = setTimeout(() => {
    if (pendingInteractionResolvers.get(requestId) !== entry) return;
    entry.timeoutId = undefined;
    entry.timeoutRemainingMs = 0;
    entry.timeoutDeadlineAt = undefined;
    // Also guard an already-due callback at the pause boundary.
    if (agentInputCoordinatorHolder?.isExecutionPaused(entry.sessionId)) return;
    const pending = clearPendingInteraction(requestId);
    if (!pending) return;
    handleAgentIslandInteractionDismissed(entry.sessionId, requestId);
    pending.resolve({ kind: 'permission', behavior: 'deny', reason: 'timeout' });
    dismissRendererInteraction(pending, requestId, 'timeout', 'deny');
  }, remaining);
}

function setPendingInteractionTimeoutsPaused(sessionId: string, paused: boolean): string[] {
  const applied: string[] = [];
  for (const [requestId, entry] of pendingInteractionResolvers) {
    if (entry.sessionId !== sessionId) continue;
    if (!paused && entry.deferredDecision) {
      if (resolvePendingInteraction(requestId, entry.deferredDecision, !!entry.sharedPermission)) applied.push(requestId);
      continue;
    }
    if (entry.kind !== 'permission') continue;
    if (paused) {
      if (entry.timeoutId === undefined) continue;
      clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
      entry.timeoutRemainingMs = Math.max(0, (entry.timeoutDeadlineAt ?? Date.now()) - Date.now());
      entry.timeoutDeadlineAt = undefined;
    } else {
      schedulePendingPermissionTimeout(requestId, entry);
    }
  }
  return applied;
}

type RecoverableInteractionSnapshot =
  | InteractionRequest
  | GhostSetupInteractionSnapshot
  | IssueConfirmInteractionSnapshot
  | RenameSessionsConfirmInteractionSnapshot
  | GhostGrantConfirmInteractionSnapshot
  | InputHandoffSnapshot
  | McpSetupRequest;

type PendingInteractionSnapshotEntry = {
  request: RecoverableInteractionSnapshot;
  persistId?: string;
};

/**
 * 快照:某会话当前所有挂起的 agent interaction 与 Host-owned 确认卡。
 * 供 renderer 在「打开 / 重连 / 刷新」会话时重建可操作面板 —— pending 状态原本只由实时
 * INTERACTION_REQUEST push 设置,后加入的窗口会错过那条 push,靠这个查询补回。
 * 纯内存读;O(N) 其中 N = 全局挂起交互数(极小)。
 */
function getPendingInteractionsForSession(sessionId: string): PendingInteractionSnapshotEntry[] {
  const out: PendingInteractionSnapshotEntry[] = [];
  for (const entry of pendingInteractionResolvers.values()) {
    if (entry.sessionId === sessionId && !entry.migrated)
      out.push({ request: entry.request, persistId: entry.persistId });
  }
  out.push(
    ...mcpSetupBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...issueConfirmBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...renameSessionsConfirmBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...taskActionConfirmBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...orcaWorkerPermissionConfirmBridge
      .pendingSnapshots(sessionId)
      .map(({ request }) => ({ request })),
    ...ghostGrantConfirmBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...ghostSetupInteractionBridge.pendingSnapshots(sessionId).map(({ request }) => ({ request })),
    ...(getInputHandoffService()?.pendingSnapshots(sessionId) ?? []).map(({ request }) => ({ request })),
  );
  return out;
}

// 伙伴自主跟进：状态表读「等你的那句话」只取请求本身（不含 persistId 等宿主内部字段）。
configureBotAutonomyHost({
  readSessionExecution: (id) => {
    const session = getMakerIfReady()?.getSession(id);
    return session ? { instanceId: session.instanceId, generation: session.getTurnGeneration() } : null;
  },
  hasTaskDeliveryOrigin: id => taskCompletionDeliveryForOwner()?.hasOrigin(id) ?? Promise.resolve(false),
  restoreTaskDeliveries: () => { taskCompletionDeliveryForOwner(); },
  noteTaskDelivery: (id, execution, final) => getMakerIfReady()?.getSession(id)?.isTurnRunning() === true
    && (taskCompletionDeliveryForOwner()?.report(id, execution, final) ?? false),
  isCompletionHandledByTeammate: async (sessionId, botId, execution) =>
    await taskCompletionDeliveryForOwner()?.handles(sessionId) || (await botDelegationServiceHolder
    ?.isCompletionHandledByTeammate(sessionId, { pendingForBotId: botId, execution }) ?? null),
  getPendingInteractions: (sessionId) => getPendingInteractionsForSession(sessionId).map((entry) => entry.request),
});

/**
 * Agent-owned interactions are queue/zombie boundaries. Desktop-only confirms
 * are Host tool waiters: they are recoverable UI state, but must not block a
 * later user turn or be cleared by turn-idle reconciliation.
 */
function hasPendingAgentInteractionForSession(sessionId: string): boolean {
  return (
    Array.from(pendingInteractionResolvers.values()).some(
      (entry) => entry.sessionId === sessionId,
    ) || ghostSetupInteractionBridge.pendingSnapshots(sessionId).length > 0
  );
}

type BotCompactRuntimeRefreshHandler = (
  session: BotCompactRuntimeSession,
  boundary: BotCompactBoundary,
) => Promise<BotCompactRuntimeRefreshOutcome>;

/**
 * `wireSessionToIpc` is module-scoped because IM adapters and scheduler paths
 * create Sessions outside the renderer IPC handler.  The real refresh routine
 * needs the register-time Maker/bootstrap closure, so keep one narrow holder
 * and let the instance-scoped coordinator own all compact settle signals.
 */
let botCompactRuntimeRefreshHandler: BotCompactRuntimeRefreshHandler | null = null;
/**
 * 逐轮环境说明(界面语言 / 客户端设备 / 个人版制作说明)的去重记忆:同一原生上下文里内容
 * 没变就不重复前置。原生压缩边界、`/clear`、换窗重建后整体重发一次(见 wireNoteMemory.ts)。
 */
const wireNoteMemory = createWireNoteMemory();
const botCompactRuntimeRefreshCoordinator = createBotCompactRuntimeRefreshCoordinator({
  hasPendingInteraction: hasPendingAgentInteractionForSession,
  refresh: (session, boundary) =>
    botCompactRuntimeRefreshHandler?.(session, boundary) ?? Promise.resolve('deferred'),
  onError: (sessionId, error) => {
    log.warn('Bot compact runtime refresh failed; lazy resume remains available', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  },
});

function attemptBotCompactRuntimeRefresh(session: WiredSession, trigger: string): void {
  if (!botCompactRuntimeRefreshCoordinator.hasPending(session.id)) return;
  void botCompactRuntimeRefreshCoordinator.attempt(session).then((outcome) => {
    if (outcome === 'refreshed') {
      log.info('Bot compact runtime refreshed at idle boundary', {
        sessionId: session.id,
        trigger,
      });
    }
  });
}

function isPendingDesktopOnlyConfirmation(requestId: string): boolean {
  return (
    mcpSetupBridge.has(requestId) ||
    issueConfirmBridge.pendingSnapshots().some(({ request }) => request.requestId === requestId) ||
    renameSessionsConfirmBridge
      .pendingSnapshots()
      .some(({ request }) => request.requestId === requestId) ||
    ghostGrantConfirmBridge
      .pendingSnapshots()
      .some(({ request }) => request.requestId === requestId)
  );
}

function dismissRendererInteraction(
  entry: PendingInteractionEntry,
  requestId: string,
  reason: string,
  resolvedAs: 'allow' | 'deny',
  decision?: unknown,
): void {
  // reason==='resolved'(被某一端答了)时,把 ask/plan 的决策内容(answers / behavior+reason)一并广播,
  // 让没发起回答的那些端(被控端自己 + 其它控制端)live 渲染出与答题端一致的「已回答」卡片,而不是
  // 只能标 expired(过去只带 requestId,对端无从知道选了什么)。其它 reason(timeout / mode_changed /
  // session_closed 等真·放弃)不带 decision,仍走原 expired 语义。permission 无 chat 卡片,也不带。
  const carryDecision =
    reason === 'resolved' && (entry.kind === 'ask_user_question' || entry.kind === 'plan_review');
  broadcastToAllWindows(MAKER_PUSH.INTERACTION_DISMISSED, {
    sessionId: entry.sessionId,
    requestId,
    reason,
    resolvedAs,
    ...(carryDecision ? { decision } : {}),
  });
}

function persistInteractionDecision(
  sessionId: string,
  persistId: string | undefined,
  kind: PendingInteractionEntry['kind'],
  request: RecoverableInteractionSnapshot,
  decision: InteractionDecision | Record<string, unknown>,
): void {
  if (kind !== 'ask_user_question' && kind !== 'plan_review') return;
  onInteractionResolved(
    sessionId,
    persistId,
    kind,
    request as {
      requestId?: unknown;
      questions?: unknown;
      plan?: unknown;
      planFilePath?: unknown;
    },
    decision as Record<string, unknown>,
  );
}

/** Keep IM answers provisional in the same pause boundary as Desktop answers. */
function bindSharedPermission(requestId: string, entry: PendingInteractionEntry, shared: SharedPermission): void {
  entry.sharedPermission = shared;
  const originalResolve = entry.resolve;
  entry.resolve = (decision) => {
    shared.settle(decision);
    originalResolve(shared.decision ?? decision);
  };
  shared.decide = (decision) => {
    if (decision.kind !== 'permission' || shared.decision || entry.deferredDecision
      || pendingInteractionResolvers.get(requestId) !== entry) return false;
    if (agentInputCoordinatorHolder?.isExecutionPaused(entry.sessionId)) {
      entry.deferredDecision = decision;
      return true;
    }
    return shared.settle(decision);
  };
  void shared.result.then((decision) => {
    if (pendingInteractionResolvers.get(requestId) === entry) {
      resolvePendingInteraction(requestId, decision, true);
    }
  });
}

/** Host cancellation is final even while user answers are held by execution-pause. */
function cancelPendingInteraction(requestId: string, decision: InteractionDecision): boolean {
  const entry = pendingInteractionResolvers.get(requestId);
  if (!entry) return false;
  if (entry.sharedPermission) {
    entry.sharedPermission.settle(decision);
    decision = entry.sharedPermission.decision ?? decision;
  }
  // Use the same final-decision path as SharedPermission, never the paused answer gate.
  return resolvePendingInteraction(requestId, decision, true);
}

/** Narrow detached-workbench action: the Bot's live glance must still own this exact local permission. */
export function allowBotWorkbenchPendingPermission(botId: string, sessionId: string, requestId: string): { accepted: boolean } {
  const row = getBotAutonomyGlance(botId, undefined, false).waiting.find((item) =>
    item.deviceId === null && item.sessionId === sessionId &&
    item.requestId === requestId && item.waitingFor === 'permission');
  const pending = pendingInteractionResolvers.get(requestId);
  if (!row || !pending || pending.sessionId !== sessionId || pending.kind !== 'permission' ||
      pending.request.kind !== 'permission' || pending.request.requestId !== requestId) {
    return { accepted: false };
  }
  return { accepted: resolvePendingInteraction(requestId, { kind: 'permission', behavior: 'allow' }) };
}

function resolvePendingInteraction(requestId: string, decision: InteractionDecision, fromShared = false): boolean {
  const resolver = pendingInteractionResolvers.get(requestId);
  if (!resolver || (!fromShared && agentInputCoordinatorHolder?.isExecutionPaused(resolver.sessionId))) return false;
  if (resolver.sharedPermission && !fromShared) return resolver.sharedPermission.decide(decision);
  clearPendingInteraction(requestId);
  handleAgentIslandInteractionDismissed(resolver.sessionId, requestId);
  resolver.resolve(decision);
  // 广播「已解决」让**所有其它 renderer**(被控端自己的窗口 + 其它控制端 + 多窗口)收敛清面板。
  // 多端镜像下同一交互面板可能同时开在多处,只有发起方乐观本地清了 —— 不广播则其它方卡住。
  const resolvedAs =
    decision.kind === 'permission' && decision.behavior === 'allow' ? 'allow' : 'deny';
  dismissRendererInteraction(resolver, requestId, 'resolved', resolvedAs, decision);
  // 交互曾是队列 drain 的 busy 门(hasPendingInteraction)。只在「不会带外启动
  // 后续 turn」的 resolve 上唤醒:plan_review 的批准/反馈会由 agent 带外自动发起
  // 实施/修订 turn(runPlanReviewFlow),resolve 瞬间该 turn 尚未 registered、
  // isTurnRunning 仍为假,此时唤醒会让排队消息抢跑相撞(bot review P2)——它们的
  // 后续 turn 完成时自有 done wake。判定分支必须与 codex runPlanReviewFlow 的
  // 「dismissed || 无反馈 → 不发 turn」保持镜像;claude 的取消发生在 turn 内,
  // 此处唤醒撞上 isTurnRunning 门为 no-op,turn 结束由 done wake 兜底。
  const plannedNoFollowUpTurn =
    resolver.kind === 'plan_review' &&
    decision.kind === 'plan_review' &&
    decision.behavior === 'deny' &&
    (decision.dismissed === true ||
      !(typeof decision.reason === 'string' && decision.reason.trim().length > 0));
  const askUserNoFollowUpTurn =
    resolver.kind === 'ask_user_question' &&
    (decision.kind !== 'ask_user_question' || decision.dismissed === true);
  if (plannedNoFollowUpTurn || askUserNoFollowUpTurn) {
    agentInputCoordinatorHolder?.onInteractionResolved(resolver.sessionId);
  }
  persistInteractionDecision(
    resolver.sessionId,
    resolver.persistId,
    resolver.kind,
    resolver.request,
    decision,
  );
  // (Option B)ask_user_question 答完 → 即时改写该会话的 goal 目标(仅首轮澄清,controller 内 guard)。
  // 连同本次问题(含选项)一并交出,让 controller 用确定性标记甄别这是不是"目标澄清问题"。
  if (
    resolver.kind === 'ask_user_question' &&
    decision.kind === 'ask_user_question' &&
    goalAskAnswerObserver
  ) {
    try {
      const questions = (resolver.request as { questions?: AskUserQuestions }).questions ?? [];
      goalAskAnswerObserver(resolver.sessionId, decision.answers ?? {}, questions);
    } catch (e) {
      log.warn('goalAskAnswerObserver threw', { sessionId: resolver.sessionId, error: String(e) });
    }
  }
  return true;
}

function resolvePendingPermissionFromAgentIsland(
  requestId: string,
  decision: Extract<InteractionDecision, { kind: 'permission' }>,
): boolean {
  const resolver = pendingInteractionResolvers.get(requestId);
  if (resolver?.kind !== 'permission') return false;
  return resolvePendingInteraction(requestId, decision);
}

function isPermissionInteractionDecision(
  value: unknown,
): value is Extract<InteractionDecision, { kind: 'permission' }> {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'permission',
  );
}

function defaultDecisionForPending(
  kind: InteractionRequest['kind'],
  reason: string,
): InteractionDecision {
  if (kind === 'ask_user_question') {
    return { kind: 'ask_user_question', answers: {}, dismissed: true };
  }
  if (kind === 'plan_review') {
    // dismissed: 系统性 deny(session_closed / session_aborted / 超时清理等),
    // reason 是系统代码 —— Codex plan 修订循环据此不把它当用户反馈发修订 turn。
    return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
  }
  return { kind, behavior: 'deny', reason } as InteractionDecision;
}

function cleanupPendingAgentInteractionsForSession(sessionId: string, reason: string): void {
  const entries = Array.from(pendingInteractionResolvers.entries()).filter(
    ([, entry]) => entry.sessionId === sessionId,
  );
  for (const [requestId, entry] of entries) {
    clearPendingInteraction(requestId);
    handleAgentIslandInteractionDismissed(sessionId, requestId);
    const decision = defaultDecisionForPending(entry.kind, reason);
    entry.resolve(decision);
    persistInteractionDecision(sessionId, entry.persistId, entry.kind, entry.request, decision);
    dismissRendererInteraction(entry, requestId, reason, 'deny');
  }
  ghostSetupInteractionBridge.cleanupForSession(
    sessionId,
    reason === 'session_closed' ? 'session_closed' : 'session_aborted',
  );
}

function cleanupPendingInteractionsForSession(sessionId: string, reason: string): void {
  mcpSetupBridge.cleanupForSession(sessionId);
  cleanupPendingAgentInteractionsForSession(sessionId, reason);
  taskActionConfirmBridge.cleanupForSession(sessionId, reason === 'session_closed' ? 'session_closed' : 'session_aborted');
  // Desktop-only 确认只跟随真实会话终止/中止清理。权威 NO_ACTIVE_TURN 的
  // turn-idle reconcile 只处理 Agent-owned 僵尸，不能取消仍有效的 Host 工具等待。
  issueConfirmBridge.cleanupForSession(
    sessionId,
    reason === 'session_closed' ? 'session_closed' : 'session_aborted',
  );
  renameSessionsConfirmBridge.cleanupForSession(
    sessionId,
    reason === 'session_closed' ? 'session_closed' : 'session_aborted',
  );
  orcaWorkerPermissionConfirmBridge.cleanupForSession(
    sessionId,
    reason === 'session_closed' ? 'session_closed' : 'session_aborted',
  );
  ghostGrantConfirmBridge.cleanupForSession(
    sessionId,
    reason === 'session_closed' ? 'session_closed' : 'session_aborted',
  );
  // 代输入 follows the same real close/abort boundary; silent, no continuation.
  getInputHandoffService()?.cleanupForSession(sessionId);
  // fs 槽 workdir 写确认的会话级记忆只在会话真正关闭时清(防 Set 无界增长)。
  // 本函数在 session_aborted(用户点停止)等瞬态也会被调,那些场景确认卡该收、
  // 但"同目录本会话免弹"的记忆要保住——否则用户每
  // 次 Stop 后同目录又要重新点一遍允许,与卡片文案承诺不符(review P2)。
  if (reason === 'session_closed') {
    pagePermissionGrants.clearSession(sessionId);
    getGhostFsSlot().cleanupForSession(sessionId);
  }
}

/**
 * 接管进行中的会话时,把待确认交互交给 IM 呈现。
 * 权限保留 Desktop 面板并共用一次决定;问答和计划沿用原有 UI 迁移规则。
 * 执行的取消、暂停与恢复仍由 Desktop 管理。
 */
export function takePendingInteractionsForSession(sessionId: string): Array<{
  sharedPermission?: SharedPermission;
  requestId: string;
  request: InteractionRequest;
  resolve: (decision: InteractionDecision) => void;
}> {
  const entries = Array.from(pendingInteractionResolvers.entries()).filter(
    ([, entry]) => entry.sessionId === sessionId && !entry.migrated && !entry.sharedPermission,
  );
  const taken: Array<{
    sharedPermission?: SharedPermission;
    requestId: string;
    request: InteractionRequest;
    resolve: (decision: InteractionDecision) => void;
  }> = [];
  for (const [requestId, entry] of entries) {
    if (entry.kind === 'permission') {
      if (entry.timeoutId) clearTimeout(entry.timeoutId);
      entry.timeoutId = undefined;
      const shared = createSharedPermission();
      bindSharedPermission(requestId, entry, shared);
      taken.push({ requestId, request: entry.request, resolve: shared.decide, sharedPermission: shared });
      continue;
    }
    // Transfer the UI, never the raw engine resolver. Keep cancellation and pause
    // ownership here even after the IM registry consumes its one-shot answer.
    if (entry.timeoutId) clearTimeout(entry.timeoutId);
    entry.timeoutId = undefined;
    entry.migrated = true;
    taken.push({ requestId, request: entry.request, resolve: decision => {
      if (pendingInteractionResolvers.get(requestId) !== entry || entry.deferredDecision) return;
      if (agentInputCoordinatorHolder?.isExecutionPaused(sessionId)) {
        entry.deferredDecision = decision;
        return;
      }
      resolvePendingInteraction(requestId, decision);
    } });
    handleAgentIslandInteractionDismissed(entry.sessionId, requestId);
    // resolvedAs 省略 — renderer 行 1537 默认 'deny', UI 上只是关掉对话框,
    // 跟我们这里"搬走"语义一致(没真选 allow/deny)。
    broadcastToAllWindows(MAKER_PUSH.INTERACTION_DISMISSED, {
      sessionId: entry.sessionId,
      requestId,
      reason: 'migrated_to_feishu',
    });
  }
  return taken;
}

type WiredSession = NonNullable<ReturnType<Maker['getSession']>>;

/**
 * Monotonic logical-turn generation used by direct abort reconciliation.
 * Session ids survive owner-boundary replacement, so the Session object alone
 * is not enough to reject a late retry for a newer turn on the same instance.
 */
const sessionTurnBoundaryGenerationById = new Map<string, number>();

interface DirectAbortReconcileBoundary {
  session: WiredSession;
  generation: number;
  turnId: string | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

/** One direct ABORT_SESSION retry chain per session; a newer abort supersedes the old one. */
const directAbortReconcileBoundaries = new Map<string, DirectAbortReconcileBoundary>();
const DIRECT_ABORT_RECONCILE_RETRY_DELAY_MS = 250;

function currentSessionTurnBoundaryGeneration(sessionId: string): number {
  return sessionTurnBoundaryGenerationById.get(sessionId) ?? 0;
}

function advanceSessionTurnBoundaryGeneration(sessionId: string): number {
  const next = currentSessionTurnBoundaryGeneration(sessionId) + 1;
  sessionTurnBoundaryGenerationById.set(sessionId, next);
  return next;
}

function cancelDirectAbortReconciliation(
  sessionId: string,
  expected?: DirectAbortReconcileBoundary,
): void {
  const boundary = directAbortReconcileBoundaries.get(sessionId);
  if (!boundary || (expected && boundary !== expected)) return;
  if (boundary.retryTimer) clearTimeout(boundary.retryTimer);
  boundary.retryTimer = null;
  directAbortReconcileBoundaries.delete(sessionId);
}

/**
 * Capture only the exact direct-abort owner that a provider-driven close is
 * about to tear down. Ordinary closes and stale owner/turn generations must
 * not wake a paused Goal after their routing identity has been discarded.
 */
function getDirectAbortBoundaryForClosingSession(
  sessionId: string,
  session: WiredSession,
): DirectAbortReconcileBoundary | null {
  const boundary = directAbortReconcileBoundaries.get(sessionId);
  if (!boundary || boundary.session !== session) return null;
  if (currentSessionTurnBoundaryGeneration(sessionId) !== boundary.generation) return null;
  return boundary;
}

/**
 * SDK result 事件的 total_cost_usd 是 session 累计 (不是 per-turn) ——
 * 老 vendor/claude/usageExtractor.ts:72-74 也确认过。要算"这一 turn 花了多少"
 * 就要拿这次累计减上次累计。这里 per-session 记一下上次报上来的累计值。
 * close-session 时清掉, 避免长跑下来 leak。
 */
const lastReportedCostUsdBySession = new Map<string, number>();

/**
 * Claude done 事件 modelUsage 的 per-session 累计快照 (与 lastReportedCostUsdBySession
 * 同语义 — SDK 报的是子进程内累计, 写 daily_model_usage 前要 delta 化)。
 * close-session 时清掉。
 */
const lastReportedModelUsageBySession = new Map<string, Map<string, ModelUsageCumulative>>();

/**
 * Codex done 事件不带 model id。done 时读取 sessions.model 会被用户中途切模型污染,
 * 所以正常路径在 turn start(status:isRunning true) 时立刻点查并缓存本轮 promise;
 * 这里只作为缺失 start 事件时的兜底。
 */
async function readSessionModelForUsage(sessionId: string): Promise<string> {
  try {
    const row = await getDbClient()
      .drizzle.select({ model: sessions.model })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    return row?.model || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 本轮实际模型快照。key=sessionId, value=turn start 时启动的 model 读取 promise。
 * 只在第一次 isRunning:true 时写入,避免后续 progress status 在用户切模型后覆盖本轮归因。
 */
const turnModelPromiseBySession = new Map<string, Promise<string>>();
/** Billing identity and Pi tariff captured at product-turn start. */
const turnUsageContextBySession = new Map<string, TurnUsageContext>();

/**
 * Zero-value marker for a future subscription turn that was deliberately not
 * priceable. daily_model_usage has no money-kind column, so approximate=true
 * distinguishes this from legacy zero rows that history may still estimate.
 */
function unpricedSubscriptionValueMarker(): RegionalMoney {
  return {
    amount: 0,
    currency: currentLedgerCurrency(),
    approximate: true,
    kind: 'value-estimate',
    estimateReasons: ['subscription-value', 'reference-price'],
  };
}
/**
 * claude/codex 失败 turn 的记账交接: is_error 收尾时 terminal error 事件先到,
 * 边界块在 error 上就 consume 掉本轮 assistant persistId;配对的 done 稍后才进
 * usage 分支 —— 不交接的话 per-message 花费/用量明细在失败 turn 上丢失
 * (日/会话总额不受影响,PR #485 review)。turn start 清残留,防错配到下一轮。
 */
const pendingFailedTurnAssistantPersistId = new Map<string, string>();
/**
 * 已按某个预算值重建过活实例的会话：并发通知（双窗口/连点）会带着**同一个终值**进来，
 * 没有这层去重就会对同一值连续冷重建两次。会话关闭（含删除/归档/取消切换）时清理 ——
 * 否则条目常驻内存，且「关掉期间改了预算、重开后再改回旧值」会被旧条目挡掉一次。
 * 模块级而非闭包内：会话关闭的清理在 registerMakerIpc 之外。
 */
const appliedContextWindowBudgets = new Map<string, number | null>();

/**
 * 已登记、但还没真正落到活实例的预算重建意图。
 *
 * 只在这条集合里重放（发送边界），而不是「dedup 缺失就重放」：任务启动时
 * `applySessionContextWindowBudgetToCreateOpts` 已把偏好预算带给引擎，此时 dedup 里
 * 还没有条目，靠「缺失」判断会误判窗口变化，把刚配置好的实例再关一次
 * （首条直发多等一次冷启动；Greptile P2，2026-10-24）。
 */
const pendingSessionContextWindowBudgetReconciles = new Set<string>();

/**
 * 跟踪每个 session 的逻辑 turn 与后台节流 keepalive。外部 running guard
 * 通过 isSessionInTurn 查询真实 busy；mainWindow 后台节流订阅 keepalive 聚合状态。
 *
 * 来源:
 *   - status event 带 isRunning:true → set true
 *   - status event 带 isRunning:false (turn done) → event broadcast 后立即结束逻辑 turn，
 *     同时保留短 keepalive grace 给 renderer 收尾
 *   - done event → 同上，兜底 status 漏发
 *   - 终止型 error event → 同上，兜底终止型 error 漏发 status/done
 *   - close-session → delete
 *
 * 可重试 error event 不清 idle：Codex retry-loop 会先把可重试 auth error 暴露给 UI，
 * daemon 仍可能在 retry；只有 isTerminalTurnErrorEvent(event) 为 true 才结束 turn。
 *
 * 注意: isSessionInTurn 是 turn-level (单轮 SDK 调用) 语义，不同于
 * Session.getStatus() 的 lifecycle (active/closed)，也不同于 terminal 后短暂保留的
 * background-throttling keepalive。
 */
// per-session send/route 锁本体(含 30s 泄漏告警 + 5min 强制 bail 的 watchdog)已抽到
// sendToSessionLock.ts 以便单测;此处保留 re-export 与 map 引用以维持既有导入面。
import {
  acquireSendToSessionLock,
  hasSendToSessionLock,
  sendToSessionLocks,
  trackSendToSessionLockRun,
  withSendToSessionLock,
  withSessionRestartLock,
  waitForSendToSessionLock,
  assertSessionNotRestarting,
} from './sendToSessionLock.js';
export { acquireSendToSessionLock, hasSendToSessionLock, withSendToSessionLock };

export interface ApplyDirectoryGrantsOptions {
  remote: boolean;
  senderId?: number;
  /** extraDirs: requested 只含 library 槽(可空=撤槽),用户目录在锁内从 DB 现读。 */
  replaceLibrarySlot?: boolean;
}

/**
 * extraDirs / writableDirs 授权内部入口。IPC 与 library 静默注入共用。
 * extraDirs 轴不走 picker;writableDirs 仍消费 picker grant。
 */
export function applyDirectoryGrants(
  axis: 'extraDirs' | 'writableDirs',
  sessionId: string,
  requestedDirs: string[],
  options: ApplyDirectoryGrantsOptions,
): Promise<string[] | void> {
  return withSendToSessionLock(sessionId, async () => {
    const [sourceRow] = await getDbClient()
      .drizzle.select({ source: sessions.source })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (sourceRow?.source === 'review') {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task');
    }
    const maker = getMaker();
    const sess = maker.getSession(sessionId);
    const supported = axis === 'extraDirs'
      ? sess?.capabilities.extraDirs.supported
      : sess?.capabilities.writableDirs?.supported;
    const label = axis === 'extraDirs' ? 'set-extra-dirs' : 'set-writable-dirs';
    if (sess && !supported) {
      log.debug(`${label}: agent capability=false, no-op`, {
        sessionId,
        agentKind: sess.agentKind,
      });
      return;
    }
    const persistOnly = !sess;
    const workDir = persistOnly
      ? (await readSessionWorkingDirFromDb(sessionId) ?? undefined)
      : (sess.workDir || undefined);
    let dirsToApply = requestedDirs;
    if (axis === 'extraDirs') {
      const persisted = await readSessionExtraDirsFromDb(sessionId);
      const { user: dbUser, library: dbLibrary } = splitExtraDirSlots(persisted);
      if (options.replaceLibrarySlot) {
        const { library } = splitExtraDirSlots(requestedDirs);
        dirsToApply = [...dbUser, ...library];
      } else {
        const { user } = splitExtraDirSlots(requestedDirs);
        dirsToApply = [...user, ...dbLibrary];
      }
    }
    const result = await applyRemoteDirectoryGrantUpdate(axis, dirsToApply, {
      setExtraDirs: persistOnly
        ? async () => {}
        : (dirs) => sess.setExtraDirs(extraDirsForRuntime(dirs), libraryRootForRuntime(dirs)),
      setWritableDirs: persistOnly
        ? async () => {}
        : (dirs) => sess.setWritableDirs(dirs),
    }, {
      validate: async (requested) => {
        if (axis !== 'extraDirs') {
          return validateExtraDirs(requested, workDir);
        }
        const { user, library } = splitExtraDirSlots(requested);
        const userResult = await validateExtraDirs(user, workDir);
        const libraryValid: string[] = [];
    …162152 tokens truncated…rrupt product turn after deferred recovery failure'),
          );
        },
        { data: errData, meta: agentMeta },
      );
      getAgentIslandService()?.resolveDeferredRemoteAuthRetryError(sid);
      return persistId;
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_REMOVE,
    async (_e, sessionId: unknown, clientId: unknown, opts?: unknown) => {
      const sid = requireSessionId(sessionId);
      await assertRemoteInputControlBoundary(sid, isDeviceLinkInvoke(), opts);
      const cid = requireClientId(clientId);
      const durable = !!opts && typeof opts === 'object' && (opts as { durableDelivery?: unknown }).durableDelivery === true;
      const before = inputCoordinator.getProjection(sid);
      if (durable && (before.steeringQueueClientIds.includes(cid)
        || (!before.pendingQueue.some((item) => item.clientId === cid)
          && inputCoordinator.hasKnownClientId(sid, cid)))) {
        // Once drain or steer owns the item, removal cannot cancel its in-flight persistence.
        // Never insert a tombstone in front of that user row.
        return { ...before, inputDeliveryCancelled: false };
      }
      // Register the intent and remove synchronously before drain can take a pending item.
      const cancellation = durable ? saveCancelledInputDelivery(sid, cid) : undefined;
      const result = inputCoordinator.remove(sid, cid);
      const inputDeliveryCancelled = await cancellation;
      await awaitAgentInputQueueSnapshotPersistence(sid);
      if (!inputCoordinator.hasPendingQueuedWork(sid)) {
        getAgentIslandService()?.notifyQueueEmptied(sid);
      }
      return durable ? { ...result, inputDeliveryCancelled: inputDeliveryCancelled === true } : result;
    },
  );

  /**
   * 排队消息被编辑时按**编辑者**所在设备重新盖章:改写后的正文出自这次编辑的设备,原条目的
   * 设备 / 手机来源(以及插件来源)不再属实。与入队同一套盖章,wire 自报一律不生效;
   * 设备与平台在 IPC 边界的 invoke context 里读,回调执行时不再依赖 async context。
   */
  function readQueuedEditorProvenance(): {
    sourceDevice: ReturnType<typeof readDeviceLinkInvokeSourceDevice>;
    isMobile: boolean;
  } {
    return { sourceDevice: readDeviceLinkInvokeSourceDevice(), isMobile: isMobileControllerInvoke() };
  }
  function stampQueuedEditProvenance(
    sessionId: string,
    updated: AgentInputQueuedMessage,
    remote: boolean,
    editor: ReturnType<typeof readQueuedEditorProvenance>,
  ): AgentInputQueuedMessage {
    // Only the authenticated owner's edit renews authorization. Guest edits and
    // tool edits retain the original grant; neither can turn attribution into consent.
    if (!getDeviceLinkInvokeContext()?.sharedTask && taskActionInputGuard(sessionId, updated)) {
      const owner = captureDataOwnerBroadcastScope();
      const generation = inputCoordinator.getGeneration(sessionId);
      bindTaskActionInput(sessionId, updated, async () => {
        if (!isDataOwnerBroadcastScopeCurrent(owner)
          || !inputCoordinator.isGenerationCurrent(sessionId, generation))
          throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      });
    }
    return stampTrustedDeviceLinkQueuedOrigin(
      stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, editor.isMobile), remote, true),
      remote,
      editor.sourceDevice,
    );
  }

  ipcMain.handle(
    MAKER_INVOKE.INPUT_UPDATE_TEXT,
    async (
      event,
      sessionId: unknown,
      clientId: unknown,
      newText: unknown,
      sessionRefs?: unknown,
      trustedContexts?: unknown,
      opts?: unknown,
    ) => {
      if (typeof newText !== 'string') throwIpcError('INVALID_PARAMS', 'newText required');
      const refs = requireSessionRefs(sessionRefs);
      const remote = isDeviceLinkInvoke();
      const sid = requireSessionId(sessionId);
      const cid = requireClientId(clientId);
      if (!remote) assertTrustedAppRendererEvent(event);
      await assertRemoteInputControlBoundary(sid, remote, opts);
      const contexts = remote ? requireTrustedReferenceContexts(refs, trustedContexts) : undefined;
      if (remote && (refs?.length ?? 0) > 0 && !contexts) {
        throwIpcError(
          'SESSION_REFERENCE_UNAVAILABLE',
          'remote session references were not resolved by the controller',
        );
      }
      const editor = readQueuedEditorProvenance();
      return inputCoordinator.updateText(
        sid,
        cid,
        newText,
        refs,
        contexts,
        remote,
        (updated) => stampQueuedEditProvenance(sid, updated, remote, editor),
      );
    },
  );

  // 与 enqueue/steer 同一套物化:远程编辑保存的新附件可能是 OSS 引用,入队前物化成本地文件。
  ipcMain.handle(
    MAKER_INVOKE.INPUT_UPDATE_CONTENT,
    async (event, sessionId: unknown, clientId: unknown, item: unknown, opts?: unknown) => {
      const sid = requireSessionId(sessionId);
      const cid = requireClientId(clientId);
      const remote = isDeviceLinkInvoke();
      if (!remote) assertTrustedAppRendererEvent(event);
      const clearBoundaryPrecondition = readRemoteInputClearBoundaryPrecondition(opts);
      await assertRemoteInputControlBoundary(sid, remote, opts);
      const inputGeneration = inputCoordinator.getGeneration(sid);
      const isCurrentInputGeneration = () =>
        inputCoordinator.isGenerationCurrent(sid, inputGeneration);
      const assertCurrentInputGeneration = () => {
        if (isCurrentInputGeneration()) return;
        throwIpcError(
          'PRECONDITION_FAILED',
          'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded',
        );
      };
      // 与 enqueue/steer 对称:附件物化和引用水合都会跨 await。clear 期间启动的
      // 编辑必须只返回新投影,不能把旧 clientId 的内容写进清空后的队列。
      if (remote) {
        const row = await getInputSessionRow(sid);
        inputCoordinator.observeClearBoundary(sid, row.clearedAt);
        assertRemoteInputClearNotInFlight(sid, true);
        assertExpectedRemoteInputClearBoundary(sid, clearBoundaryPrecondition, row);
      }
      if (!isCurrentInputGeneration()) return inputCoordinator.getProjection(sid);
      const parsed = requireQueuedMessage(item);
      if (parsed.clientId !== cid) {
        throwIpcError('INVALID_PARAMS', 'queued.clientId must match clientId');
      }
      // Do not download/materialise an edit for a row that has already left the
      // pending queue.  The row can disappear while the async preparation is in
      // flight as well; updateContentWithResult below handles that second race.
      if (!inputCoordinator.hasPendingQueueItem(sid, cid)) {
        return inputCoordinator.getProjection(sid);
      }
      const materialized = await materializeQueuedOssAttachmentsDeferred(sid, parsed);
      const attachmentOwnerId = registerQueuedAttachmentOwnership(
        sid,
        cid,
        materialized.cleanupLocalMaterialization,
        {
          cleanupAfterDurable: materialized.cleanupAfterAcceptance,
          parts: materialized.materializedParts,
        },
      );
      let acceptedByCoordinator = false;
      try {
        const queuedWithAttachments = materialized.item as AgentInputQueuedMessage;
        assertCurrentInputGeneration();
        const queued = stampTurnUiLanguage(
          await hydrateQueuedAgentReferences(queuedWithAttachments, {
            isSessionTurnRunning: (targetSessionId) =>
              getMakerIfReady()?.getSession(targetSessionId)?.isTurnRunning() ?? false,
          }),
          {
            remote,
            claimed: readClaimedUiLanguage(item),
            fallback: getResolvedMainLocale(),
            claimedClassicalStyle: readClaimedClassicalStyle(item),
            fallbackClassicalStyle: getMainClassicalStyle(),
          },
        );
        assertCurrentInputGeneration();
        // 旧 device-link update-content 调用没有 side-channel sessionRefs；显式
        // 传空数组，避免 updateQueuedMessageContent 从完整文本重新解析控制端坐标。
        const update =
          remote && parsed.sessionRefs === undefined ? { ...queued, sessionRefs: [] } : queued;
        if (remote) {
          const row = await getInputSessionRow(sid);
          inputCoordinator.observeClearBoundary(sid, row.clearedAt);
          assertRemoteInputClearNotInFlight(sid, true);
          assertExpectedRemoteInputClearBoundary(sid, clearBoundaryPrecondition, row);
        }
        assertCurrentInputGeneration();
        const editor = readQueuedEditorProvenance();
        const result = inputCoordinator.updateContentWithResult(
          sid,
          cid,
          update,
          (updated) => stampQueuedEditProvenance(sid, updated, remote, editor),
        );
        acceptedByCoordinator = result.updated;
        if (result.updated) {
          // The replacement supersedes older local materialisations owned by
          // this clientId, except media it still carries: an edit that keeps an
          // attachment creates no new copy, so the existing owner must survive
          // or the queued item would point at a deleted blob. Release only the
          // owners whose media the edit dropped.
          const replacementRefs = collectQueuedAttachmentRefs(update);
          const survivingOwnerId = queuedAttachmentOwnership.retainReferencedOwners(
            sid,
            cid,
            attachmentOwnerId,
            (ref) => replacementRefs.has(ref),
          );
          if (survivingOwnerId) {
            queuedAttachmentOwnership.activateCurrentOwner(sid, cid, survivingOwnerId);
          } else {
            // The replacement carries none of the owned media; nothing stays current.
            queuedAttachmentOwnership.restoreCurrentOwner(sid, cid, null);
          }
          discardQueuedAttachmentOwnership(sid, cid, { keepCurrentOwner: true });
          markQueuedAttachmentDurableAfterSnapshot(sid, cid, survivingOwnerId);
        } else {
          await materialized.cleanupBeforeAcceptance?.();
          if (attachmentOwnerId) {
            await discardSpecificQueuedAttachmentOwnership(sid, cid, attachmentOwnerId);
          }
        }
        return result.projection;
      } catch (err) {
        if (!acceptedByCoordinator) await materialized.cleanupBeforeAcceptance?.();
        else markQueuedAttachmentDurableAfterSnapshot(sid, cid, attachmentOwnerId);
        if (attachmentOwnerId && !acceptedByCoordinator) {
          await discardSpecificQueuedAttachmentOwnership(sid, cid, attachmentOwnerId);
        }
        throw err;
      }
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_MOVE,
    async (_e, sessionId: unknown, clientId: unknown, targetIndex: unknown, opts?: unknown) => {
      if (typeof targetIndex !== 'number' || !Number.isFinite(targetIndex)) {
        throwIpcError('INVALID_PARAMS', 'targetIndex required');
      }
      const sid = requireSessionId(sessionId);
      await assertRemoteInputControlBoundary(sid, isDeviceLinkInvoke(), opts);
      return inputCoordinator.move(sid, requireClientId(clientId), targetIndex);
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_SET_EXPANDED,
    async (_e, sessionId: unknown, expanded: unknown, opts?: unknown) => {
      const sid = requireSessionId(sessionId);
      await assertRemoteInputControlBoundary(sid, isDeviceLinkInvoke(), opts);
      return inputCoordinator.setExpanded(sid, expanded === true);
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_SET_INTERACTION_LOCK,
    async (_e, sessionId: unknown, lockId: unknown, locked: unknown, opts?: unknown) => {
      const sid = requireSessionId(sessionId);
      await assertRemoteInputControlBoundary(sid, isDeviceLinkInvoke(), opts);
      return inputCoordinator.setInteractionLock(sid, requireClientId(lockId), locked === true);
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_SET_EDIT_LOCK,
    async (_e, sessionId: unknown, clientId: unknown, locked: unknown, opts?: unknown) => {
      const sid = requireSessionId(sessionId);
      await assertRemoteInputControlBoundary(sid, isDeviceLinkInvoke(), opts);
      return inputCoordinator.setEditLock(sid, requireClientId(clientId), locked === true);
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.INPUT_CLEAR_SESSION,
    async (_e, sessionId: unknown, clearedAt: unknown) => {
      if (
        clearedAt !== undefined &&
        (typeof clearedAt !== 'string' || !Number.isFinite(new Date(clearedAt).getTime()))
      ) {
        throwIpcError('INVALID_PARAMS', 'clearedAt must be an ISO timestamp');
      }
      const sid = requireSessionId(sessionId);
      await assertReviewExternalInputAllowed(sid);
      // Fence remote content-bearing controls for the whole clear lifecycle,
      // including the DB await below.  Local clear is gated too so a remote
      // controller cannot enter the same sealing window through another peer.
      beginRemoteInputClearGate(sid);
      try {
        const remoteInvoke = isDeviceLinkInvoke();
        const clearBoundary = resolveClearSessionBoundary({
          clearedAt: typeof clearedAt === 'string' ? clearedAt : undefined,
          isRemoteInvoke: remoteInvoke,
        });
        const projection = inputCoordinator.clearSession(sid, clearBoundary);
        cindyMakeManager.cancelTasksForSession(sid);
        workingDirectoryRecovery.discard(sid);
        resetAutomaticRecoveryForExplicitStop(sid);
        // 丢弃缓存的待注入交接 / fork 来源标记:它们是按 clear 之前的历史算出来的,
        // DB 侧的 cleared_at 抑制拦不住已经落进 registry 内存的那一份(首发被拒后
        // 缓存仍在),下次 send 会把旧血缘灌进用户刚显式清空的上下文。
        //
        // 用 invalidate(留 null 墓碑)而不是 clear(删条目):删条目会让后续 send 回落到
        // DB 重建,把旧交接捞回来再缓存住。墓碑同步生效,窗口内的 send 立刻拿到 null;
        // clear 纪元则要等下面 cleared_at 落库之后才推进。
        agentHandoffPending.invalidate(sid);
        // 清空后的原生上下文没看过任何环境说明:下一轮整体重发。
        wireNoteMemory.reset(sid);
        getAgentIslandService()?.notifyQueueEmptied(sid);
        // 清上下文后,active 目标失去其依据(objective 引用的内容已被抹掉)→ 一并清除目标。
        goalClearObserver?.(sid);
        // cleared_at 在 handler 内**同步**落库,本地与远程同一口径。
        //
        // 过去本地路径只靠 renderer 事后 fire-and-forget 写这一列,于是 handler 返回到那次
        // 写入落库之间有个窗口:此刻启动的引擎切换 / 消息删除会读到**尚未标记 clear**的
        // DB 历史,却又拿到 clear 之后的纪元——纪元校验因此形同虚设,基于已清空历史算出的
        // 交接会盖掉刚立的墓碑。在这里同步写掉,那个窗口就不存在了;renderer 之后若再写一次
        // 也是同值幂等。
        const clearBoundaryMs =
          typeof clearBoundary === 'number' ? clearBoundary : new Date(clearBoundary).getTime();
        try {
          await clearSessionContextInDb(sid, clearBoundaryMs);
          // cleared_at 落库后,清空前产生的伙伴工作记忆条目一并持久清掉(与 rewind / 删除
          // 同一失效模式);失败不影响 clear,渲染时按 cleared_at 的统一过滤仍兜底。
          await pruneWithdrawnWorkingMemoryForSession(sid, ownerScopedUserDataPath()).catch(() => 0);
        } catch (err) {
          // The in-memory fence is still authoritative for this process. Keep
          // /clear remains a local cleanup action even when persistence fails;
          // surface the failure in logs, and
          // let the next input/projection boundary retry the durable token.
          log.error('clear session context persist failed', {
            sessionId: sid,
            remoteInvoke,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        return projection;
      } finally {
        // 落库尝试结束后封边界:重立墓碑(清掉这段 await 里用 clear 前纪元挤进来的那份)
        // + 推进纪元(挡住后面才写回的那批)。顺序不可颠倒,理由见 sealClearBoundary 注释。
        agentHandoffPending.sealClearBoundary(sid);
        endRemoteInputClearGate(sid);
      }
    },
  );

  ipcMain.handle(MAKER_INVOKE.ABORT_SESSION, async (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    markWorkerManualInterruptIfKnown(sessionId, 'abort_session');
    resetAutomaticRecoveryForExplicitStop(sessionId);
    // 调用本身先同步撤销 Goal 续跑资格；paused 落库与 vendor abort 并行。
    const goalPause = pauseGoalBeforeExplicitStop(sessionId);
    const sess = getStableSessionForTurnBoundary(sessionId);
    if (!sess) {
      await goalPause;
      return;
    }
    handleAgentIslandSessionStopped(sess);
    const directAbortBoundary = beginDirectAbortReconciliation(sessionId, sess);
    // Attach the rejection handler immediately: Goal storage can fail while a slow
    // vendor abort is still settling, and that failure must not become unhandled.
    const goalPauseResult = goalPause.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let abortFailed = false;
    let abortError: unknown;
    try {
      await sess.abort();
    } catch (error) {
      abortFailed = true;
      abortError = error;
    } finally {
      // The stable lookup may still be inside an owner-boundary transition;
      // reconciliation owns its own safe live-state lookup and must run even
      // when the abort promise rejects or the Session reports a late idle.
      try {
        reconcileDirectAbortBoundary(sessionId, directAbortBoundary, 'direct-abort');
      } finally {
        cleanupPendingInteractionsForSession(sessionId, 'session_aborted');
      }
    }
    const settledGoalPause = await goalPauseResult;
    if (abortFailed) {
      if (!settledGoalPause.ok) {
        log.error('goal pause persistence also failed after session abort failure', {
          sessionId,
          error:
            settledGoalPause.error instanceof Error
              ? settledGoalPause.error.message
              : String(settledGoalPause.error),
        });
      }
      throw abortError;
    }
    if (!settledGoalPause.ok) throw settledGoalPause.error;
  });

  ipcMain.handle(MAKER_INVOKE.CLOSE_SESSION, async (_e, sessionId: unknown, opts?: unknown) => {
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    // F6 fallback 临时文件 + worktree 清理走 Maker.lifecycleHooks.onClose
    // (在 maker-host/index.ts 注入), Maker 在 status==='closed' 时自动调,
    // 同时覆盖"主动 closeSession"和"内部异常关闭"两条路径。
    // opts.preserveWorkspace=true(/clear、鉴权重连等软重启)时抑制这些重副作用,
    // 业务体与选项解析见 closeSessionRequest.ts。
    await withSendToSessionLock(sessionId, () =>
      handleCloseSessionRequest(
        {
          closeSession: (sid) => maker.closeSession(sid),
          withRehydrateCloseSuppressed,
          cleanupPendingInteractions: (sid) =>
            cleanupPendingInteractionsForSession(sid, 'session_closed'),
        },
        sessionId,
        opts,
      ),
    );
  });

  ipcMain.handle(MAKER_INVOKE.LIST_ACTIVE, (_event, options?: unknown) => {
    const activityService = getAgentIslandService();
    const activityById = new Map(activityService?.getSessionActivitySnapshots()
      .map((activity) => [activity.sessionId, activity] as const) ?? []);
    const sessions = maker.listActiveSessions().map((s) => {
      const activity = activityById.get(s.id);
      return {
        sessionId: s.id,
        agentKind: s.agentKind,
        workDir: s.workDir,
        capabilities: s.capabilities,
        isTurnRunning: s.isTurnRunning(),
        ...(activityService ? {
          activityPhase: activity?.phase ?? 'idle',
          activityAttention: activity?.attention ?? false,
        } : {}),
      };
    });
    // Only an opted-in controller may treat an absent runtime as idle. Legacy
    // callers keep the array response and its original absence semantics.
    if (options && typeof options === 'object' && !Array.isArray(options)
      && (options as Record<string, unknown>).summary === true
      && (options as Record<string, unknown>).snapshotVersion === 2) {
      return { format: 'active-sessions-v2', sessions };
    }
    return sessions;
  });

  ipcMain.handle(
    MAKER_INVOKE.RESOLVE_INTERACTION,
    async (event, requestId: unknown, decision: unknown) => {
      if (typeof requestId !== 'string') throwIpcError('INVALID_PARAMS', 'requestId required');
      if (
        isPluginSetupInteractionDecision(decision) &&
        !parseGhostSetupInteractionCommand(decision)
      ) {
        throwIpcError('INVALID_PARAMS', 'invalid plugin setup decision');
      }
      // permission / ask / plan and setup cancellation remain remotely
      // resolvable. Host-owned setup side effects and Desktop-only confirmations
      // may only originate from the trusted local Desktop.
      assertResolveInteractionOrigin(decision, isPendingDesktopOnlyConfirmation(requestId));
      const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
      if (sharedTask) {
        // The initial dispatch check may be separated from this handler by an
        // async DB admission. Recheck membership and pending-request ownership
        // immediately before resolving so a revoked guest cannot win the race.
        assertSharedTaskInteractionResolveCurrent(sharedTask, [requestId, decision]);
      }
      let pluginSetupResponseTarget: GhostSetupInteractionResponseTarget | undefined;
      if (isPluginSetupInteractionDecision(decision) && !isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event);
        if (decision.action === 'run_action') {
          // Electron's real sender identity stays outside the untrusted command
          // payload and is carried only through the Host-owned action path.
          pluginSetupResponseTarget = event.sender;
        }
      }
      if (resolvePendingInteraction(requestId, decision as InteractionDecision)) {
        return { accepted: true };
      }
      if (isPermissionInteractionDecision(decision)) {
        handleAgentIslandInteractionDismissedByRequestId(requestId);
      }
      // agent interaction 没命中 → 可能是 issue 确认卡(kind='issue_confirm',
      // pending 在 issueConfirmBridge 自己的 map 里)或批量改名确认卡。
      // 三边都 miss 才告警。
      if (mcpSetupBridge.has(requestId)) {
        assertTrustedAppRendererEvent(event);
        return { accepted: mcpSetupBridge.resolve(requestId, decision) };
      }
      if (issueConfirmBridge.resolve(requestId, decision)) return { accepted: true };
      if (renameSessionsConfirmBridge.resolve(requestId, decision)) return { accepted: true };
      if (!sharedTask && taskActionConfirmBridge.resolveFromIpc(requestId, decision, {
        isDeviceLink: isDeviceLinkInvoke(),
        assertTrustedSender: () => assertTrustedAppRendererEvent(event),
      })) return { accepted: true };
      if (
        orcaWorkerPermissionConfirmBridge.resolveFromIpc(requestId, decision, {
          isDeviceLink: isDeviceLinkInvoke(),
          assertTrustedSender: () => assertTrustedAppRendererEvent(event),
        })
      ) {
        return { accepted: true };
      }
      if (ghostGrantConfirmBridge.resolve(requestId, decision)) return { accepted: true };
      if (ghostSetupInteractionBridge.resolve(requestId, decision, pluginSetupResponseTarget)) {
        return { accepted: true };
      }
      if (await getBotAuthorizationService()?.resolve(requestId, decision, pluginSetupResponseTarget)) return { accepted: true };
      // 代输入: value-less decisions only (hand back / cancel / stay / refresh).
      // Values never use this generic channel; see INPUT_HANDOFF_LOCAL_CHANNEL.
      if (!sharedTask && getInputHandoffService()?.resolve(requestId, decision, inputHandoffActor())) return { accepted: true };
      log.warn('resolve-interaction: no pending resolver (likely already dismissed/timed out)', {
        requestId,
      });
      return { accepted: false };
    },
  );

  ipcMain.handle(MAKER_INVOKE.PLUGIN_SETUP_SUBMIT_INLINE, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const request = parseGhostSetupInlineSubmitRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'invalid plugin setup submission');
    const { requestId, ...submit } = request;
    if (!ghostSetupInteractionBridge.submitInline(requestId, submit) && !(await getBotAuthorizationService()?.submit(requestId, submit))) {
      throwIpcError('INVALID_PARAMS', 'plugin setup interaction is not pending');
    }
  });

  // 快照:打开/重连/刷新会话时,renderer 拉当前挂起交互重建面板(本机 + device-link 远程共用)。
  ipcMain.handle(MAKER_INVOKE.GET_PENDING_INTERACTIONS, (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return [];
    let pending = getPendingInteractionsForSession(sessionId);
    // Shared-task guests never see the owner's input handoff.
    if (getDeviceLinkInvokeContext()?.sharedTask)
      pending = pending.filter(({ request }) => request.kind !== 'input_handoff');
    return projectPendingInteractionsForRemote(pending, isDeviceLinkInvoke());
  });

  /**
   * 代输入 values: Cindy's own trusted top-level renderer only. Never on the
   * device-link allowlist; remote devices use the signed v3 exchange instead.
   * The payload is never logged, persisted or echoed back.
   */
  ipcMain.handle(INPUT_HANDOFF_LOCAL_CHANNEL, async (event, requestId: unknown, submission: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'input handoff values must be entered on this Desktop');
    assertTrustedAppRendererEvent(event);
    if (typeof requestId !== 'string' || !requestId) throwIpcError('INVALID_PARAMS', 'requestId required');
    return { accepted: (await getInputHandoffService()?.submit(requestId, submission)) ?? false };
  });

  /** 代输入 screenshot step on this computer: shown in Cindy's own window only, never pushed or stored. */
  ipcMain.handle(INPUT_HANDOFF_LOCAL_PICTURE_CHANNEL, (event, requestId: unknown, revision: unknown) => {
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'input handoff pictures stay on this Desktop');
    assertTrustedAppRendererEvent(event);
    if (typeof requestId !== 'string' || !requestId || !Number.isSafeInteger(revision))
      throwIpcError('INVALID_PARAMS', 'requestId and revision required');
    return getInputHandoffService()?.picture(requestId, revision as number) ?? null;
  });

  // ── 运行时切换 (Stage 2 B) ───────────────────────────────────────────────
  // session 不存在(被 close / 还没 send 创建出来)就 no-op 不报错, 让 renderer
  // 可以乐观调用 (UI 更新先行, IPC 失败也不会回滚 UI, 老 agentManager 同语义)。

  /**
   * Agent 在另一台电脑上运行的任务：模型目录、来源、思考档与上下文窗口都属于那台电脑，本机目录
   * 不参与校验，由那台的 Agent 在切换时裁决(不认识的模型直接报错，任务保持原模型)。点选仍先
   * 记成意图、在发送时于同一把会话锁里落地，与本机任务一致。
   */
  const applyAgentDeviceRuntimeSelection = async (input: {
    sessionId: string;
    model: string;
    providerId: unknown;
    atomicSelection: { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast' } | undefined;
    /** 渲染端按那台的目录确认过的目标上下文窗口(换到更小窗口的模型时)。 */
    confirmedContextWindow?: number;
    internalOptions: InternalRuntimeSelectionOptions;
    runtimeStatus: {
      orcaRole: string | null;
      agentKind: string;
      providerId: string | null;
      effort: string | null;
      fastMode: boolean | 'ultrafast';
      agentDeviceId: string | null;
    };
    assertRuntimeOwnerCurrent(): void;
    assertSharedTaskCurrent: { admit(): void };
    supersededByOwnerBoundary(): boolean;
  }): ReturnType<typeof applySessionRuntimeSelection> => {
    const {
      sessionId, model, providerId, atomicSelection, internalOptions, runtimeStatus,
      assertRuntimeOwnerCurrent, assertSharedTaskCurrent, supersededByOwnerBoundary,
    } = input;
    let targetContextWindow = typeof input.confirmedContextWindow === 'number' && input.confirmedContextWindow > 0
      ? input.confirmedContextWindow
      : undefined;
    const currentProviderId = hasSessionProvider(sessionId)
      ? getSessionProvider(sessionId)
      : runtimeStatus.providerId?.trim() || null;
    const pendingSelection = agentSwitchPending.get(sessionId);
    const targetProviderId =
      typeof providerId === 'string' || providerId === null
        ? (normalizeSessionProviderId(providerId) ?? null)
        : internalOptions.source === 'user' && pendingSelection?.sameAgentSelection
          ? (pendingSelection.providerId ?? null)
          : currentProviderId;
    const targetEffort = atomicSelection
      ? atomicSelection.effort
      : ((runtimeStatus.effort ?? null) as SessionRuntimeProfile['effort']);
    const targetFastMode = atomicSelection?.fastMode ?? runtimeStatus.fastMode;
    const agentKind = dbToMakerAgentKind(runtimeStatus.agentKind as 'cc' | 'codex' | 'pi');
    if (internalOptions.source === 'user' && !internalOptions.applyingUserSelectionOnSend) {
      assertRuntimeOwnerCurrent();
      assertSharedTaskCurrent.admit();
      // 那台的目录里没有这个模型(例如控制端列的是任务所在电脑的目录)：现在就拒绝，
      // 不登记一个发送时必然失败、之后每次发送都重试的意图。
      if (runtimeStatus.agentDeviceId) {
        await assertAgentDeviceRouteUsable(runtimeStatus.agentDeviceId, agentKind, model, targetProviderId);
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      }
      const intent = {
        ...(internalOptions.runtimeSource ? { runtimeSource: internalOptions.runtimeSource } : {}),
        ...(internalOptions.configStaged === true ? { configStaged: true } : {}),
        sameAgentSelection: true,
        targetAgentKind: agentKind,
        model,
        providerId: targetProviderId,
        effort: targetEffort ?? undefined,
        fastMode: targetFastMode,
        ...(targetContextWindow ? { confirmedContextWindow: targetContextWindow } : {}),
      };
      agentSwitchPending.set(sessionId, intent);
      agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
      wakeSessionInputAfterCredentialSwitch(sessionId);
      const response = { deferred: true, superseded: false, pendingUntilSend: true };
      if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
      return response;
    }
    if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
    const orcaSelectionOnSend = !!runtimeStatus.orcaRole && internalOptions.source === 'user' &&
      internalOptions.applyingUserSelectionOnSend === true;
    if (orcaSelectionOnSend && runtimeStatus.agentDeviceId) {
      // Selection-time metadata may be absent or stale after a queued turn. Read
      // the execution computer again; an acknowledgement is not window metadata.
      const providers = await readUsableAgentDeviceProviders(
        runtimeStatus.agentDeviceId, agentKind, model, targetProviderId,
      );
      if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
      assertRuntimeOwnerCurrent();
      targetContextWindow = resolveVerifiedContextWindow({ providers }, agentKind, targetProviderId, model) ?? undefined;
    }
    let live = maker.getSession(sessionId);
    if (live && isSessionInTurn(sessionId)) {
      // 自动跟随(渠道默认 / 回退)在回合中不改；用户的选择由发送边界在回合外落地。
      if (internalOptions.source !== 'user') return { deferred: false, superseded: true };
      throwIpcError('PRECONDITION_FAILED', 'the agent is still working; change the model after this turn');
    }
    // 换到上下文更小的模型：与本机任务同一套保护——占用超过目标窗口的安全线时先把对话交接
    // 成摘要、关掉当前会话，下一次发送按新模型重新开始。Orca 发送前重读目标窗口，
    // 只有本机确认的具体窗口仍匹配时才允许重建，冷恢复也经过同一保护。
    let rebuiltForWindow = false;
    if (orcaSelectionOnSend && targetContextWindow && !contextOverflowRolloverHolder) {
      throwIpcError('PRECONDITION_FAILED', 'model window switch protection is unavailable; runtime selection was not changed');
    }
    if ((live || orcaSelectionOnSend) && targetContextWindow && contextOverflowRolloverHolder) {
      const prepared = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
        contextWindow: targetContextWindow,
        recheckTargetPressure: true,
        confirmedTargetPressure: orcaSelectionOnSend
          ? input.confirmedContextWindow === targetContextWindow
          : internalOptions.applyingUserSelectionOnSend === true,
        assertCanCommit: () => {
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
        },
      });
      if (prepared === 'busy') {
        throwIpcError('PRECONDITION_FAILED', 'the agent is still working; change the model after this turn');
      }
      if (prepared === 'confirmation-required') {
        return { deferred: false, superseded: false, contextWindowConfirmationRequired: targetContextWindow };
      }
      if (orcaSelectionOnSend && prepared !== 'not-needed' && prepared !== 'rebuilt') {
        throwIpcError('PRECONDITION_FAILED', 'model window switch could not be verified; runtime selection was not changed');
      }
      if (orcaSelectionOnSend) {
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
        assertRuntimeOwnerCurrent();
      }
      rebuiltForWindow = prepared === 'rebuilt';
      // Cold Pi verification can attach a runtime; use that handle for setModel.
      if (orcaSelectionOnSend && !rebuiltForWindow) live = maker.getSession(sessionId);
    }
    if (live && !rebuiltForWindow) {
      // 那台的 Agent 认为需要换进程(跨来源等)时关掉本次连接，下一次发送按新路由重新启动
      // 并接上原来的对话；否则直接在那台的会话里切换。
      const rebuild = await live.requiresModelSwitchRebuild?.(model, { providerId: targetProviderId }) ?? false;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      assertRuntimeOwnerCurrent();
      // Remote preflight may outlive guest membership. Admit only once the first
      // mutation starts; a window rebuild admits earlier via assertCanCommit.
      assertSharedTaskCurrent.admit();
      if (rebuild) {
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
      } else {
        await live.setModel?.(model, {
          providerId: targetProviderId,
          ...(targetEffort ? { effort: targetEffort } : {}),
        });
        if (atomicSelection) await live.setFastMode?.(targetFastMode);
      }
    }
    // A cold runtime can reach persistence without setModel or a window rebuild.
    assertRuntimeOwnerCurrent();
    assertSharedTaskCurrent.admit();
    setSessionProvider(sessionId, targetProviderId);
    if (atomicSelection) {
      setSessionEffort(sessionId, targetEffort);
      setSessionFastMode(sessionId, targetFastMode);
    }
    const patch: Record<string, unknown> = { model, providerId: targetProviderId };
    if (atomicSelection) {
      if (targetEffort !== null) patch.effort = targetEffort;
      patch.fastMode = targetFastMode;
    }
    await persistSessionFields(sessionId, patch);
    if (internalOptions.source === 'user' && !internalOptions.configStaged) {
      await updateScheduledPreference(sessionId, null);
    }
    if (!internalOptions.applyingUserSelectionOnSend) {
      agentSwitchPending.clear(sessionId);
      broadcastSessionPatched(sessionId, { agentSwitchIntent: null, agentSwitchIntentCanceled: true });
    }
    const profile: SessionRuntimeProfile = {
      agentKind,
      agentDeviceId: runtimeStatus.agentDeviceId,
      model,
      providerId: targetProviderId,
      effort: targetEffort ?? (getSessionEffort(sessionId) as SessionRuntimeProfile['effort']) ?? null,
      fastMode: targetFastMode,
    };
    const generation = internalOptions.source === 'user'
      ? recordUserSessionRuntimeMutation(sessionId)
      : acceptSessionRuntimeMutation({
          sessionId,
          source: internalOptions.source,
          previousProfile: internalOptions.previousProfile,
          deferred: false,
          profile,
        });
    wakeSessionInputAfterCredentialSwitch(sessionId);
    await broadcastSessionRuntimeProjection(sessionId, internalOptions.source === 'user' ? profile : undefined)
      .catch((error) => {
        log.debug('agent-device runtime projection broadcast failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return { deferred: false, superseded: false, generation, effectiveProviderId: targetProviderId };
  };

  const handleSetModel = async (
    sessionId: unknown,
    model: unknown,
    providerId: unknown,
    expectedAgentSwitchRevision: unknown,
    selection: unknown,
    internalOptions: InternalRuntimeSelectionOptions,
  ): ReturnType<typeof applySessionRuntimeSelection> => {
    if (typeof sessionId !== 'string' || typeof model !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId + model required');
    }
    const normalizedWireArgs =
      internalOptions.source === 'user'
        ? normalizeDeviceLinkSetModelWireArgs(
            isDeviceLinkInvoke(),
            deviceLinkInvokeControllerSupports(
              CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
            ),
            providerId,
            expectedAgentSwitchRevision,
            selection,
          )
        : { providerId, expectedAgentSwitchRevision, selection };
    providerId = normalizedWireArgs.providerId;
    expectedAgentSwitchRevision = normalizedWireArgs.expectedAgentSwitchRevision;
    selection = normalizedWireArgs.selection;
    if (providerId !== undefined && providerId !== null && typeof providerId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'providerId must be string, null, or undefined');
    }
    if (
      expectedAgentSwitchRevision !== undefined &&
      (typeof expectedAgentSwitchRevision !== 'number' ||
        !Number.isSafeInteger(expectedAgentSwitchRevision) ||
        expectedAgentSwitchRevision < 0)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedAgentSwitchRevision must be a non-negative integer');
    }
    const confirmedContextWindow = (selection as { confirmedContextWindow?: unknown } | undefined)
      ?.confirmedContextWindow;
    const selectionEffort = (selection as { effort?: unknown } | undefined)?.effort;
    const selectionThinking = (selection as { thinking?: unknown } | undefined)?.thinking;
    if (selectionThinking !== undefined && typeof selectionThinking !== 'boolean') {
      // 与 SWITCH_SESSION_AGENT 同口径：非 boolean 的 thinking 当作「未提供」，不让
      // 历史/异常客户端的多余字段把整次模型切换打成 INVALID_PARAMS。
      delete (selection as { thinking?: unknown }).thinking;
    }
    if (
      selection !== undefined &&
      (selection === null ||
        typeof selection !== 'object' ||
        Array.isArray(selection) ||
        (!isSupportedRuntimeEffort(selectionEffort) &&
          selectionEffort !== null) ||
        (typeof (selection as { fastMode?: unknown }).fastMode !== 'boolean' &&
          (selection as { fastMode?: unknown }).fastMode !== 'ultrafast'))
    ) {
      throwIpcError('INVALID_PARAMS', 'selection must contain effort + fastMode');
    }
    if (
      confirmedContextWindow !== undefined &&
      (typeof confirmedContextWindow !== 'number' ||
        !Number.isSafeInteger(confirmedContextWindow) ||
        confirmedContextWindow <= 0)
    ) {
      throwIpcError('INVALID_PARAMS', 'confirmedContextWindow must be a positive integer');
    }
    if (isDeviceLinkInvoke() && confirmedContextWindow !== undefined) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'remote model-window confirmation is unsupported; runtime selection was not changed',
      );
    }
    let atomicSelection = selection as
      { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast'; thinking?: boolean } | undefined;
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const assertSharedTaskCurrent = internalOptions.pendingSelectionAccess ?? captureSharedTaskSettingGuard(sessionId);
    const assertRuntimeOwnerCurrent = (): void => {
      assertSharedTaskCurrent();
      internalOptions.assertSelectionCurrent?.();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime selection; request dropped',
        );
      }
    };
    const supersededByOwnerBoundary = (): boolean => {
      assertSharedTaskCurrent();
      if (sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return false;
      if (internalOptions.source === 'user') {
        assertRuntimeOwnerCurrent();
      }
      return true;
    };
    // 与 send 事务共用 session 锁:发送时刻执行的跨引擎切换必须先落定,
    // 后到的 SET_MODEL 才能写 route。否则切换 DB await 恢复后会用旧 provider
    // 覆盖用户刚选的新 route，形成 DB 与进程内路由分叉。
    const applyLocked = async () => {
      await assertReviewSettingsUnlocked(sessionId, true);
      if (supersededByOwnerBoundary()) {
        return { deferred: false, superseded: true };
      }
      // 归档/删除写入与本 handler 共用 session route lock。归档后仍允许用户
      // 暂存下一次发送的选择，但不得应用 runtime 或允许自动更新重建 override。
      // 删除任务始终拒绝；暂存意图留到发送前先恢复任务再应用。
      const [runtimeStatus] = await getDbClient()
        .drizzle.select({
          status: sessions.status,
          orcaRole: sessions.orcaRole,
          orcaRemoteLead: sessions.orcaRemoteLead,
          agentKind: sessions.agentKind,
          remoteHostId: sessions.remoteHostId,
          agentDeviceId: sessions.agentDeviceId,
          sdkSessionId: sessions.sdkSessionId,
          model: sessions.model,
          providerId: sessions.providerId,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
          updatedAt: sessions.updatedAt,
          workingDir: sessions.workingDir,
          contextTokens: sessions.contextTokens,
          contextWindow: sessions.contextWindow,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!runtimeStatus) {
        return { deferred: false, superseded: true };
      }
      const canStageArchivedSelection = runtimeStatus.status === 'archived' &&
        internalOptions.source === 'user' && !internalOptions.applyingUserSelectionOnSend;
      if (runtimeStatus.status !== 'active' && !canStageArchivedSelection) {
        if (internalOptions.source === 'user') {
          throwIpcError(
            'PRECONDITION_FAILED',
            'archived or deleted task cannot change runtime selection',
          );
        }
        return { deferred: false, superseded: true };
      }
      if (
        internalOptions.source !== 'user' &&
        !canApplyAutomaticRuntimeSelection(sessionId, internalOptions.expectedGeneration)
      ) {
        return { deferred: false, superseded: true };
      }
      const routeExplicit = internalOptions.routeExplicit !== false;
      // 同引擎重选是 switch ack 后的第二段写入。另一控制端若在两段之间更新（含
      // set→clear ABA），修订号已变化：旧 SET_MODEL 必须在任何 route/DB 副作用前让位。
      if (
        typeof expectedAgentSwitchRevision === 'number' &&
        agentSwitchPending.revision?.(sessionId) !== expectedAgentSwitchRevision
      ) {
        return { deferred: false, superseded: true };
      }
      if (runtimeStatus.agentDeviceId && !runtimeStatus.remoteHostId) {
        return applyAgentDeviceRuntimeSelection({
          sessionId, model, providerId, atomicSelection, internalOptions, runtimeStatus,
          assertRuntimeOwnerCurrent, assertSharedTaskCurrent, supersededByOwnerBoundary,
          ...(typeof confirmedContextWindow === 'number' ? { confirmedContextWindow } : {}),
        });
      }
      // 停用轴准入(PR #744 review;第十二轮移入锁内):切换模型是一次新的路由选择,
      // 不得切到用户停用的模型 / 来源(本机选择器已过滤,但本 channel 在 device-link
      // allowlist 内,老控制端可直接点名)。裁决必须在拿到会话锁**之后**执行 ——
      // 排队等待期间目标可能刚被停用,而同凭证族的变更即时生效、不经 deferred 收口
      // 的重裁决,锁前裁决结果可能已过期。会话当前正用着的停用模型不受影响,这里只
      // 拦「切过去」;隐式来源的原生默认落点被停用而有启用替代拷贝时,以显式来源
      // 落地(与 bootstrapSession 同语义)。agentKind 读不到(会话行缺失等)时不拦。
      // DB 存的是 'cc' | 'codex'(messages.agent_kind 口径),目录侧是 AgentKind。
      const requestedProviderId = normalizeSessionProviderId(
        typeof providerId === 'string' || providerId === null
          ? providerId
          : internalOptions.source === 'user' && agentSwitchPending.get(sessionId)?.sameAgentSelection
            ? agentSwitchPending.get(sessionId)?.providerId
            : undefined,
      );
      let persistedProviderId: string | null = null;
      let persistedProviderKnown = true;
      // 「目标 provider」(requestedProviderId,用户要切去的来源)与「源会话 provider」
      // (会话当前路由,窗口评估要用)是两个独立事实。冷会话内存未 hydrate 时,即使
      // 本次请求显式携带了目标 provider,也必须先从 DB 恢复源 provider —— 否则
      // currentProviderId 为 null,源模型窗口按全局 modelId 反查,同名模型跨
      // provider 时解析不确定(fail-closed),冷会话带历史切换渠道会误报
      // MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN(#3996)。目标 provider 只参与目标
      // 模型解析与最终提交,不覆盖源窗口解析所需身份。
      if (!hasSessionProvider(sessionId)) {
        try {
          const db = getDbClient().drizzle;
          const [row] = await db
            .select({ providerId: sessions.providerId })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .limit(1);
          persistedProviderId = row?.providerId?.trim() || null;
          hydrateSessionProvider(sessionId, persistedProviderId);
        } catch (err) {
          persistedProviderKnown = false;
          log.debug('set-model persisted provider lookup failed (non-fatal)', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const currentProviderId = internalOptions.previousPiRoute
        ? internalOptions.previousPiRoute.providerId
        : resolveCurrentSetModelProviderId(
            hasSessionProvider(sessionId),
            getSessionProvider(sessionId),
            persistedProviderId,
          );
      const guardProviderId = resolveSetModelGuardProviderId(
        requestedProviderId,
        currentProviderId,
      );
      let effectiveProviderId = requestedProviderId;
      const sshCodexProviders = runtimeStatus.remoteHostId && runtimeStatus.agentKind === 'codex'
        ? await readSshCodexModelList({ id: runtimeStatus.remoteHostId }, listSshCodexProviders)
        : null;
      // Route-only refreshes preserve the current axes. A cleared store can mean a
      // fixed-effort model, so normalize the NOT NULL row against the SOURCE model
      // before using it; the requested target must not revive its historical rank.
      const currentRuntimeProfile = getSessionRuntimeControlSnapshot(sessionId).effectiveOverride;
      const currentLiveSession = maker.getSession(sessionId);
      const currentAgentKind = currentLiveSession?.agentKind ?? dbToMakerAgentKind(runtimeStatus.agentKind);
      const currentModelId = currentLiveSession?.model ?? internalOptions.previousPiRoute?.model ?? runtimeStatus.model;
      const runtimeProviders = sshCodexProviders ?? await getDesktopProviderService().listProviders({
        allowSideEffects: false,
        catalog: getActiveCatalog(),
      });
      const currentSourceId = currentProviderId ?? actualSourceIdForModel(
        runtimeProviders, null, currentModelId, currentAgentKind,
      );
      const currentEffort = currentRuntimeProfile
        ? currentRuntimeProfile.effort
        : resolveSessionRuntimeRefreshEffort({
            model: findCatalogModel(runtimeProviders.find(p => p.id === currentSourceId),
              currentModelId, currentAgentKind, { exact: true }) ?? null,
            storedEffort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
            persistedEffort: runtimeStatus.effort ?? null,
          });
      if (sshCodexProviders) {
        assertSshCodexModel(sshCodexProviders, model, guardProviderId);
      } else if (routeExplicit) {
        const dbAgentKind = getSessionDbAgentKind(sessionId);
        if (dbAgentKind) {
          // 停用轴准入只依赖目标路由(guard = 显式目标 ?? 恢复出的源),与源 provider
          // 的 DB 查询成败无关 —— 查询失败只能放弃独占 pin 重裁决,不能跳过准入。
          const reroute = await assertModelRouteUsable(
            dbToMakerAgentKind(dbAgentKind),
            model,
            guardProviderId,
          );
          effectiveProviderId = resolveExclusiveSetModelReroute(
            requestedProviderId,
            currentProviderId,
            reroute,
            persistedProviderKnown,
            getActiveCatalog().providers,
          );
        }
      }
      if (runtimeStatus.remoteHostId) {
        const targetId = effectiveProviderId === undefined ? currentProviderId : effectiveProviderId;
        const target = (sshCodexProviders ?? getActiveCatalog().providers).find((provider) => provider.id === targetId);
        if (target && isLocalOnlyProviderForAgent(target, dbToMakerAgentKind(runtimeStatus.agentKind))) {
          throwIpcError('INVALID_PARAMS', 'This provider requires local execution');
        }
      }
      if (atomicSelection) {
        const meta = await maker.getSessionMeta(sessionId);
        const runtimeAgentKind =
          maker.getSession(sessionId)?.agentKind ??
          (getSessionDbAgentKind(sessionId)
            ? dbToMakerAgentKind(getSessionDbAgentKind(sessionId))
            : meta?.agentKind);
        if (!runtimeAgentKind) {
          throwIpcError('INVALID_PARAMS', `session ${sessionId} has no runtime agent`);
        }
        const selectedProviderId =
          effectiveProviderId === null
            ? null
            : (normalizeSessionProviderId(effectiveProviderId) ?? currentProviderId);
        const actualProviderId =
          selectedProviderId ??
          effectiveSourceIdForModel(runtimeProviders, null, model, runtimeAgentKind);
        const provider = runtimeProviders.find((candidate) => candidate.id === actualProviderId);
        const catalogModel = findCatalogModel(provider, model, runtimeAgentKind, {
          exact: true,
        });
        if ((!provider?.connected && routeExplicit) || !catalogModel) {
          throwIpcError(
            'INVALID_PARAMS',
            `model "${model}" is unavailable from provider "${actualProviderId ?? 'default'}"`,
          );
        }
        // Null means unspecified: resolve the target model's default/first effort
        // before staging or applying the selection, including queued-send replay.
        const axes = resolveSessionRuntimeAxes({
          model: catalogModel,
          effort: atomicSelection.effort,
          fastMode: atomicSelection.fastMode,
          // 配置跟随(IM 渠道默认跟随 / 伙伴模型对齐)带的是**任务已有的**档位/Fast
          // (Fast 根本不在渠道默认里), 不是用户对目标模型的显式能力选择 —— 目标模型
          // 不支持时应收敛而不是拒, 否则任务会在每条消息上反复失败、永远跟不过去
          // (PR #5155 review P2)。用户 picker 选择仍按显式校验。
          effortExplicit:
            (internalOptions.source === 'user' && internalOptions.configStaged !== true) ||
            internalOptions.effortExplicit === true,
          fastExplicit:
            (internalOptions.source === 'user' && internalOptions.configStaged !== true) ||
            internalOptions.fastExplicit === true,
          allowFixedEffortPlaceholder: internalOptions.source === 'user',
        });
        if (!axes.ok && axes.reason === 'effort-unavailable') {
          throwIpcError(
            'INVALID_PARAMS',
            `effort "${atomicSelection.effort}" is unavailable for model "${model}"`,
          );
        }
        if (!axes.ok) {
          throwIpcError('INVALID_PARAMS', `Fast is unavailable for model "${model}"`);
        }
        const retainedThinking = atomicSelection.thinking;
        atomicSelection = {
          effort: axes.effort,
          fastMode: axes.fastMode,
          ...(retainedThinking !== undefined ? { thinking: retainedThinking } : {}),
        };
      }
      // A picker click records intent only. Keep the persisted route and native binding
      // authoritative until a real send holds this same lock and consumes the final choice.
      if (internalOptions.source === 'user' && !internalOptions.applyingUserSelectionOnSend &&
          (!runtimeStatus.remoteHostId || canStageArchivedSelection)) {
        if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        clearPendingCredentialSwitchForSession(sessionId, { wake: false });
        const previousIntent = agentSwitchPending.get(sessionId);
        const selectedProviderId = effectiveProviderId === undefined ? currentProviderId : effectiveProviderId;
        const acknowledgedWindow = confirmedContextWindow ?? (
          previousIntent?.sameAgentSelection && previousIntent.model === model &&
          previousIntent.targetAgentKind === dbToMakerAgentKind(runtimeStatus.agentKind) &&
          previousIntent.providerId === selectedProviderId ? previousIntent.confirmedContextWindow : undefined);
        const intent = {
          ...(internalOptions.runtimeSource ? { runtimeSource: internalOptions.runtimeSource } : {}),
          ...(internalOptions.configStaged === true ? { configStaged: true } : {}),
          sameAgentSelection: true,
          targetAgentKind: dbToMakerAgentKind(runtimeStatus.agentKind),
          model,
          providerId: effectiveProviderId === undefined ? currentProviderId : effectiveProviderId,
          effort: atomicSelection ? atomicSelection.effort ?? undefined : runtimeStatus.effort ?? undefined,
          fastMode: atomicSelection?.fastMode ?? runtimeStatus.fastMode,
          ...(atomicSelection?.thinking !== undefined ? { thinking: atomicSelection.thinking } : {}),
          ...(acknowledgedWindow !== undefined ? { confirmedContextWindow: acknowledgedWindow } : {}),
        };
        agentSwitchPending.set(sessionId, intent);
        agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(intent));
        wakeSessionInputAfterCredentialSwitch(sessionId);
        const response = { deferred: true, superseded: false, pendingUntilSend: true };
        // Dispatch must not persist a selection over the source route outside this lock.
        if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
        return response;
      }
      const axisPatch: SessionRuntimeAxisPatch = {
        ...(internalOptions.effortExplicit === true && atomicSelection
          ? { effort: atomicSelection.effort }
          : {}),
        ...(internalOptions.fastExplicit === true && atomicSelection
          ? { fastMode: atomicSelection.fastMode }
          : {}),
      };
      const pendingAxisPatch = routeExplicit
        ? axisPatch
        : await resolvePendingRuntimeAxisPatch(sessionId, axisPatch);
      const deferLockedSelection = async () => {
        const meta = await maker.getSessionMeta(sessionId);
        if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
        if (!meta) return { deferred: false, superseded: true };
        if (supersededByOwnerBoundary()) {
          return { deferred: false, superseded: true };
        }
        assertSharedTaskCurrent.admit();
        const generation = routeExplicit
          ? acceptSessionRuntimeMutation({
              sessionId,
              source: internalOptions.source === 'fallback' ? 'fallback' : 'agent',
              previousProfile: internalOptions.previousProfile,
              deferred: true,
              // 回合中延期同样要记住思考意图：结算时 settleSelection 会把它回放给
              // runtime，否则 Pi 收不到 thinkingEnabled，上一个模型的 off 会原样漂给新
              // 模型（原症状）。
              ...(atomicSelection?.thinking !== undefined
                ? { thinking: atomicSelection.thinking }
                : {}),
              profile: buildDeferredRuntimeSelectionProfile({
                agentKind: maker.getSession(sessionId)?.agentKind ?? meta.agentKind,
                model,
                providerId:
                  effectiveProviderId === undefined
                    ? getSessionProvider(sessionId)
                    : (normalizeSessionProviderId(effectiveProviderId) ?? null),
                atomicSelection,
                currentEffort,
                currentFastMode: getSessionFastMode(sessionId),
              }),
            })
          : deferSessionRuntimeAxisMutation({
              sessionId,
              source: internalOptions.source === 'fallback' ? 'fallback' : 'agent',
              effectiveProfile: internalOptions.effectiveProfile ?? {
                agentKind: maker.getSession(sessionId)?.agentKind ?? meta.agentKind,
                model,
                providerId: currentProviderId,
                effort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
                fastMode: getSessionFastMode(sessionId),
              },
              pendingPatch: pendingAxisPatch,
              ...(atomicSelection?.thinking !== undefined
                ? { thinking: atomicSelection.thinking }
                : {}),
            });
        // A later accepted route supersedes an earlier context-only rebuild.
        if (routeExplicit && getPendingCredentialSwitchTarget(sessionId)?.forceSessionRebuild) {
          clearPendingCredentialSwitchForSession(sessionId, { wake: false });
        }
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('deferred session runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return {
          deferred: true,
          superseded: false,
          generation,
          effectiveProviderId: effectiveProviderId === undefined
            ? currentProviderId : normalizeSessionProviderId(effectiveProviderId) ?? null,
        };
      };
      // 远端回合中不能 live 改 turn:登记选择,回合结束后再生效,不再 PRECONDITION 丢掉。
      if (runtimeStatus.remoteHostId && isSessionInTurn(sessionId)) {
        return deferLockedSelection();
      }
      if (internalOptions.deferWhileRunning && isSessionInTurn(sessionId)) {
        return deferLockedSelection();
      }
      if (internalOptions.previousPiRoute && !maker.getSession(sessionId)) {
        // Renderer may have persisted the deferred target before a Pi turn exited.
        // Restore the captured source identity for the cold window transaction.
        setSessionProvider(sessionId, internalOptions.previousPiRoute.providerId);
      }
      const previousRuntime = {
        hadProviderRoute: hasSessionProvider(sessionId),
        providerId: getSessionProvider(sessionId),
        effort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
        fastMode: getSessionFastMode(sessionId),
        pendingCredentialSwitch: pendingCredentialSwitchHolder?.get(sessionId),
        hadLiveSession: maker.getSession(sessionId) !== undefined,
      };
      let liveSessionBeforeRouteChange = maker.getSession(sessionId);
      let rehydratedColdPiRuntime: typeof liveSessionBeforeRouteChange = undefined;
      // 冷 Pi 但没做活进程窗口核验（本轮新增：目标窗口对已知占用有余量、压力预检证明
      // 核实不可能改变结论，于是跳过了冷启动核实）：目标 route 照常落定，由下一次发送
      // 按目标窗口懒创建；apply 之后的终态活进程核验必须同步跳过，否则只会换成
      // 'Pi target runtime could not be verified'。
      let coldPiRouteWithoutLiveWindowCheck = false;
      const targetProviderId =
        effectiveProviderId === undefined
          ? (previousRuntime.pendingCredentialSwitch?.providerId ?? currentProviderId)
          : (normalizeSessionProviderId(effectiveProviderId) ?? null);
      // Codex can resume the same native thread with a new provider. Reconnect the
      // runtime when credentials change; do not fork or rewrite indexed history.
      // Rejected opaque compaction is recovered only after an actual upstream failure.
      const rebuildLiveOrcaWorker =
        routeExplicit &&
        runtimeStatus.orcaRole === 'worker' &&
        liveSessionBeforeRouteChange !== undefined &&
        (liveSessionBeforeRouteChange.model !== model || currentProviderId !== targetProviderId);
      const restoreControlStores = () => {
        if (previousRuntime.hadProviderRoute) {
          setSessionProvider(sessionId, previousRuntime.providerId);
        } else {
          clearSessionProvider(sessionId);
        }
        setSessionEffort(sessionId, previousRuntime.effort);
        setSessionFastMode(sessionId, previousRuntime.fastMode);
      };
      const closeRejectedPiRuntime = (reason: string): Promise<void> =>
        closeRejectedRuntimeAndRestoreControlStores({
          closeRuntime: () =>
            withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId)),
          restoreControlStores,
          reportCloseError: (error) => {
            log.warn('failed to close Pi after rejected final-window selection', {
              sessionId,
              reason,
              error: error instanceof Error ? error.message : String(error),
            });
          },
          assertRuntimeClosed: () => {
            if (maker.getSession(sessionId)) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'rejected Pi runtime could not be closed; runtime selection was not changed',
              );
            }
          },
        });
      const persistedSessionMeta = liveSessionBeforeRouteChange
        ? null
        : await maker.getSessionMeta(sessionId);
      const runtimeAgentKind =
        liveSessionBeforeRouteChange?.agentKind ??
        (getSessionDbAgentKind(sessionId)
          ? dbToMakerAgentKind(getSessionDbAgentKind(sessionId))
          : persistedSessionMeta?.agentKind);
      const targetRouteProviderId = targetProviderId;
      let currentRuntimeModel = liveSessionBeforeRouteChange?.model ??
        internalOptions.previousPiRoute?.model ?? persistedSessionMeta?.model;
      let runtimeRouteChanged =
        currentRuntimeModel !== undefined &&
        (currentRuntimeModel !== model || currentProviderId !== targetRouteProviderId);
      // 任务级窗口预算（用户显式值，null = 跟随默认）：切模/校验统一按目标路由
      // 重新收敛（min(预算, 目标路由模型级上限, 目录物理上限)），否则预算会被目录
      // 默认值顶掉或被目标窗口校验抹平。**必须在任何 Pi 分支之前读**：冷 Pi 预检拿
      // 「目标窗口对已知占用有余量」当跳过冷启动核实的依据，而运行期真正会应用的
      // 是含预算的窗口；用不带预算的目录默认大窗去比，占用再高也显得有余量，缩窗
      // 交接 / 二次确认就被整条绕过（Greptile P1，2026-09-22）。上游新增的
      // piConfigurationRefresh 预演路径同样共用这个值。
      const sessionContextWindowBudget = await readStoredSessionContextWindowBudget(sessionId);
      const piConfigurationRefresh = runtimeAgentKind === 'pi' && internalOptions.refreshPiConfiguration === true;
      const piPreview = runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh) && liveSessionBeforeRouteChange
        ? await liveSessionBeforeRouteChange.previewModelSwitch?.(model, {
            providerId: targetRouteProviderId,
          })
        : undefined;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      if (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh) && liveSessionBeforeRouteChange) {
        if (!piPreview || piPreview.action === 'unavailable') {
          throwIpcError(
            'PRECONDITION_FAILED',
            piPreview?.reason ?? 'Pi target route cannot be previewed; runtime selection was not changed',
          );
        }
      }
      if (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh)) {
        if (isSessionInTurn(sessionId)) {
          return deferLockedSelection();
        }
        if (!liveSessionBeforeRouteChange && !runtimeStatus.sdkSessionId) {
          // There is no native history to inspect or retire. The next send will
          // create Pi directly with the target route and an empty context.
          coldPiRouteWithoutLiveWindowCheck = true;
        }
        if (!liveSessionBeforeRouteChange && runtimeStatus.remoteHostId && runtimeStatus.sdkSessionId) {
          throwIpcError(
            localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
            'cold remote Pi runtime cannot verify the target window; runtime selection was not changed',
          );
        }
        if (!liveSessionBeforeRouteChange && runtimeStatus.sdkSessionId) {
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          // 冷启动核实(2~3s)只在它可能改变决策时才做：目标窗口对**已知占用**已到
          // danger/overflow 才可能需要缩窗交接 / 二次确认；有余量时任何「当前窗口」
          // 读数都不会触发交接（见 assessRuntimeModelSwitchGate 的 fail-open 矩阵），
          // 让用户白等一次 Pi 冷启动就是纯卡顿（2026-09-21 实报）。
          // 占用取 runtime **关闭时固化的 live 读数**（sessionLastLiveUsage），
          // 不读 sessions.context_tokens：后者只在 turn 正常收尾时落库，中断 / 崩溃
          // 后可能低报真实占用，拿它证明「目标还有余量」会绕过缩窗交接
          // （Greptile P1，2026-09-21）；进程重启 / 硬杀后没有缓存时自动回退到核实。
          // 无原生会话的冷 Pi 也不在本预检范围内（维持既有 fail-closed 语义）。
          // 目标窗口与后面的 resolveWindowForRoute 同源（都带任务预算），否则
          // 「有余量」是对默认大窗说的，实际生效的小预算窗早已进 danger/overflow。
          const coldPiLastLiveUsage = getSessionLastLiveUsage(sessionId);
          const coldPiTargetContextWindow = lookupVerifiedContextWindow(
            (_agentKind, modelId, pid) =>
              resolveConfiguredContextWindow(
                getActiveCatalog(), 'pi', pid, modelId, sessionContextWindowBudget,
              ),
            model,
            targetRouteProviderId,
            'pi',
          );
          const skipColdPiWindowVerification =
            !!runtimeStatus.sdkSessionId &&
            shouldSkipColdPiWindowRehydration({
              contextTokens: coldPiLastLiveUsage?.contextTokens ?? null,
              targetContextWindow: coldPiTargetContextWindow,
            });
          if (skipColdPiWindowVerification) {
            coldPiRouteWithoutLiveWindowCheck = true;
            log.info('set-model: skipped cold Pi window verification', {
              sessionId,
              reason: 'target-window-has-headroom',
              contextTokens: coldPiLastLiveUsage?.contextTokens ?? null,
              contextWindow: coldPiLastLiveUsage?.contextWindow ?? null,
              capturedAtMs: coldPiLastLiveUsage?.capturedAtMs ?? null,
              targetContextWindow: coldPiTargetContextWindow,
              sessionContextWindowBudget,
              fromModel: currentRuntimeModel ?? null,
              toModel: model,
              currentProviderId,
              nextProviderId: targetRouteProviderId,
            });
          } else {
            // 原始失败原因必须留下来（#5508）：同一条冷路径每次重试都会再失败，
            // 没有类别与原因就无法区分会话行缺失、工作目录丢失还是 bootstrap 失败。
            // 完整原因只进 Main 日志；IPC 错误只带类别与脱敏概述，错误码与 fail-closed 不变。
            const coldPiFailureContext = {
              sessionId,
              fromModel: currentRuntimeModel ?? null,
              toModel: model,
              currentProviderId,
              nextProviderId: targetRouteProviderId,
            };
            let coldPiRehydrationFailed = false;
            try {
              await rehydrateColdPiRuntimeForWindowVerification(sessionId);
            } catch (error) {
              // 恢复失败不再阻断切模（存量 BYOM 路由死锁修复，2026-10-10）：核实是护栏
              // 不是闸门。存量路由已死（provider 被删/不再提供该模型）时 bootstrap 按
              // fail-closed 语义必然失败；若据此拒绝切模，用户既发不出去也切不走，
              // 会话永久卡死。这里降级为「无当前窗口读数」继续：闸门矩阵对未知窗口
              // fail-open 放行热切，目标路由由下一次发送懒创建；届时 bootstrap 失败
              // 会带真实原因浮现。完整原因仍进 Main 日志（#5508）。
              logColdPiRehydrationFailure({ log }, coldPiFailureContext, error);
              coldPiRehydrationFailed = true;
              coldPiRouteWithoutLiveWindowCheck = true;
            }
            liveSessionBeforeRouteChange = maker.getSession(sessionId);
            // 落点分支表见 classifyColdPiRehydrationOutcome：只有「bootstrap 声称成功
            // 却没有活会话」这种非降级形状保留原 fail-closed 出口。
            const coldPiRehydrationOutcome = classifyColdPiRehydrationOutcome({
              rehydrationFailed: coldPiRehydrationFailed,
              liveAfterBootstrap: liveSessionBeforeRouteChange !== undefined,
            });
            if (coldPiRehydrationOutcome === 'fail-closed') {
              reportColdPiRehydrationFailure(
                {
                  log,
                  throwIpcError,
                  errorCode: localModelWindowSwitchErrorCode('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'),
                },
                coldPiFailureContext,
                new ColdPiRehydrationError('runtime-not-live', 'rehydrated Pi runtime is not live after bootstrap'),
              );
            }
            if (coldPiRehydrationOutcome === 'verified' && liveSessionBeforeRouteChange) {
              rehydratedColdPiRuntime = liveSessionBeforeRouteChange;
              currentRuntimeModel = liveSessionBeforeRouteChange.model;
              runtimeRouteChanged =
                currentRuntimeModel !== model || currentProviderId !== targetRouteProviderId;
            }
          }
        }
      }
      let targetContextWindow: number | undefined;
      let verifiedCurrentWindow: number | undefined;
      /** 目录侧（已按当前路由 + 预算收敛）的当前窗口；Pi 未上报 live 窗口时拿它做比较基准。 */
      let budgetCompareWindow: number | undefined;
      let modelWindowContextNeedsProtection = false;
      let modelWindowRebuilt = false;
      const resolveWindowForRoute = (
        agentKind: AgentKind,
        routeModelId: string,
        pid: string | null,
      ): number | null => resolveConfiguredContextWindow(
        getActiveCatalog(), agentKind, pid, routeModelId, sessionContextWindowBudget,
      );
      if (runtimeAgentKind && (runtimeRouteChanged || piConfigurationRefresh || confirmedContextWindow !== undefined)) {
        const resolveRouteWindow = (_agentKind: string, modelId: string, pid: string | null) =>
          // SSH Codex 路由用上游新增的 SSH provider 快照解析（那边保持上游语义、不跟任务预算走）；
          // 其余路由与冷 Pi 预检共用 resolveWindowForRoute —— 含任务预算的同一支收敛。
          sshCodexProviders
            ? resolveVerifiedContextWindow({ providers: sshCodexProviders }, runtimeAgentKind, pid ?? 'openai', modelId)
            : resolveWindowForRoute(runtimeAgentKind, modelId, pid);
        const catalogTargetWindow = lookupVerifiedContextWindow(
          resolveRouteWindow,
          model,
          targetRouteProviderId,
          runtimeAgentKind,
        );
        const verifiedTargetWindow =
          runtimeAgentKind === 'pi' && piPreview?.windowVerified === true &&
          typeof piPreview.targetContextWindow === 'number' && piPreview.targetContextWindow > 0
            ? catalogTargetWindow === null
              ? piPreview.targetContextWindow
              : Math.min(piPreview.targetContextWindow, catalogTargetWindow)
            : catalogTargetWindow;
        const catalogCurrentWindow =
          lookupVerifiedContextWindow(
            resolveRouteWindow,
            currentRuntimeModel,
            currentProviderId,
            runtimeAgentKind,
          ) ?? undefined;
        const liveCurrentWindow = liveSessionBeforeRouteChange?.getUsageSnapshot?.().contextWindow;
        // Pi 的有效窗口只能相信运行时上报值；其它引擎的缩窗闸门只接受目录核实值。
        verifiedCurrentWindow =
          runtimeAgentKind === 'pi'
            ? typeof liveCurrentWindow === 'number' &&
              Number.isFinite(liveCurrentWindow) &&
              liveCurrentWindow > 0
              ? liveCurrentWindow
              : undefined
            : catalogCurrentWindow;
        // 切模必须重建的**比较基准**：优先取被验证的当前窗口，其次取「运行时上报/目录收敛出的
        // 有效窗口」，再退到「同一收敛函数解出的当前路由窗口」（与建 live env 用的是同一个
        // resolveWindowForRoute，因此未核实但声明了 max 的路由也解得出）。
        // 三者都不可知时**不**强制重建（fail-safe）：否那么 undefined 恒不等会把无辜的同窗切模
        // 也变成一次破坏性重建；预算本身的应用走 applier 通道，不依赖这里的判定。
        const resolvedCurrentWindow = currentRuntimeModel
          ? resolveWindowForRoute(runtimeAgentKind, currentRuntimeModel, currentProviderId ?? null)
          : null;
        // 「目标窗口相对当前窗口是否变窄」用**含预算**的同一支收敛来比（resolveRouteWindow
        // 已按目标路由 + 任务预算解析）。预算比目录默认更小时，缩窗交接/二次确认必须
        // 按预算后的真实目标窗判定；用不带预算的目录默认去比会漏掉一次必要的重建
        // （Greptile P1 的同族口径）。
        budgetCompareWindow = verifiedCurrentWindow
          ?? (typeof resolvedCurrentWindow === 'number' && Number.isFinite(resolvedCurrentWindow)
            && resolvedCurrentWindow > 0
            ? resolvedCurrentWindow
            : undefined);
        const targetDoesNotShrink =
          typeof verifiedCurrentWindow === 'number' &&
          typeof verifiedTargetWindow === 'number' &&
          verifiedTargetWindow >= verifiedCurrentWindow;
        // Materialized/user-provider catalog windows can be display-only fallbacks.
        // A destructive native-context rebuild may use only a route-verified window.
        targetContextWindow = verifiedTargetWindow ?? undefined;
        if (
          confirmedContextWindow !== undefined &&
          runtimeAgentKind !== 'pi' &&
          confirmedContextWindow !== targetContextWindow
        ) {
          throwIpcError(
            isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : 'INVALID_PARAMS',
            'confirmedContextWindow does not match the verified target window',
          );
        }
        // A remote Pi confirmation may name the smaller window verified by the
        // previous final get_state. Re-run the catalog-window preflight first;
        // only the next final Pi verification may consume that confirmation.
        if (!isDeviceLinkInvoke() && runtimeAgentKind === 'pi' &&
            !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead)) {
          targetContextWindow = confirmedContextWindow ?? targetContextWindow;
        }
        const persistedContextTokens =
          typeof runtimeStatus.contextTokens === 'number' &&
          Number.isFinite(runtimeStatus.contextTokens) &&
          runtimeStatus.contextTokens >= 0
            ? runtimeStatus.contextTokens
            : null;
        const liveContextTokens = liveSessionBeforeRouteChange?.getUsageSnapshot?.().contextTokens;
        const verifiedLiveContextTokens =
          typeof liveContextTokens === 'number' && Number.isFinite(liveContextTokens)
            ? liveContextTokens
            : null;
        const liveUsageIsAuthoritative =
          verifiedLiveContextTokens !== null &&
          (verifiedLiveContextTokens > 0 || persistedContextTokens === 0);
        const contextTokensKnown = liveUsageIsAuthoritative || persistedContextTokens !== null;
        const contextTokens = liveUsageIsAuthoritative
          ? verifiedLiveContextTokens
          : (persistedContextTokens ?? 0);
        modelWindowContextNeedsProtection = hasModelWindowContextToProtect(
          contextTokensKnown,
          contextTokens,
        );
        const modelSwitchPlan = planUserRuntimeModelSwitch({
          agentKind: runtimeAgentKind ?? 'claude-code',
          model,
          providerId: targetRouteProviderId ?? null,
          currentFastMode: getSessionFastMode(sessionId),
          gate: {
            inTurn: isSessionInTurn(sessionId),
            isRemote: !!runtimeStatus.remoteHostId ||
              (!internalOptions.applyingUserSelectionOnSend && isDeviceLinkInvoke()),
            agentKind: runtimeAgentKind,
            runtimeRouteChanged: runtimeRouteChanged || piConfigurationRefresh,
            verifiedTargetWindow,
            verifiedCurrentWindow,
            contextTokensKnown,
            contextTokens,
          },
          ...(atomicSelection ? { selection: atomicSelection } : {}),
        });
        if (modelSwitchPlan.outcome === 'defer') {
          return deferLockedSelection();
        }
        if (modelSwitchPlan.outcome === 'reject') {
          throwIpcError(
            localModelWindowSwitchErrorCode('MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'),
            'remote model-window rebuild is unsupported; runtime selection was not changed',
          );
        }
        if (
          !modelSwitchPlan.skipRebuild &&
          typeof targetContextWindow === 'number' &&
          targetContextWindow > 0 &&
          !targetDoesNotShrink
        ) {
          if (!contextOverflowRolloverHolder) {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_PROTECTION_UNAVAILABLE'),
              'model window switch protection is unavailable; runtime selection was not changed',
            );
          }
          let pendingClearedForWindowRebuild = false;
          let confirmationContextTokens: number | undefined;
          let preparation: ModelWindowSwitchPreparationResult;
          try {
            preparation = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
              contextWindow: targetContextWindow!,
              recheckTargetPressure: true,
              confirmedTargetPressure:
                (internalOptions.source === 'user' && internalOptions.applyingUserSelectionOnSend === true &&
                  !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead)) ||
                (!isDeviceLinkInvoke() && confirmedContextWindow === targetContextWindow),
              onConfirmationRequired: (contextTokens) => {
                confirmationContextTokens = contextTokens;
              },
              assertCanCommit: () => { assertRuntimeOwnerCurrent(); assertSharedTaskCurrent.admit(); },
              beforeClose: () => {
                if (!internalOptions.applyingPiCredentialPending) {
                  clearPendingCredentialSwitchForSession(sessionId, { wake: false });
                  pendingClearedForWindowRebuild = true;
                }
              },
            });
          } catch (error) {
            if (
              pendingClearedForWindowRebuild &&
              sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)
            ) {
              if (previousRuntime.pendingCredentialSwitch) {
                pendingCredentialSwitchHolder?.register(
                  sessionId,
                  previousRuntime.pendingCredentialSwitch,
                );
              } else {
                wakeSessionInputAfterCredentialSwitch(sessionId);
              }
            }
            throw error;
          }
          if (preparation === 'confirmation-required') {
            if (!previousRuntime.hadLiveSession && maker.getSession(sessionId)) {
              await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
            }
            restoreControlStores();
            if (isDeviceLinkInvoke()) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'remote model-window confirmation is unsupported; runtime selection was not changed',
              );
            }
            if (!confirmationContextTokens || confirmationContextTokens <= 0) {
              throwIpcError(
                localModelWindowSwitchErrorCode('MODEL_CONTEXT_USAGE_UNKNOWN'),
                'verified model-window confirmation usage is unavailable',
              );
            }
            return {
              deferred: false,
              superseded: false,
              contextWindowConfirmationRequired: targetContextWindow,
              contextTokensForConfirmation: confirmationContextTokens,
            };
          }
          if (preparation === 'busy') {
            return deferLockedSelection();
          }
          if (preparation === 'remote-unsupported') {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'),
              'this remote task cannot safely rebuild context for the smaller model window',
            );
          }
          if (preparation === 'unknown-context') {
            if (!previousRuntime.hadLiveSession && maker.getSession(sessionId)) {
              await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
            }
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'),
              'current context window is unknown; runtime selection was not changed',
            );
          }
          if (preparation === 'in-flight') {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_PREPARATION_IN_PROGRESS'),
              'context preparation is already running; retry the model switch after it finishes',
            );
          }
          assertRuntimeOwnerCurrent();
          modelWindowRebuilt = preparation === 'rebuilt';
          if (
            modelWindowRebuilt &&
            effectiveProviderId === undefined &&
            previousRuntime.pendingCredentialSwitch
          ) {
            // beforeClose deliberately cleared the stale pending record so it
            // cannot finalize against the retiring native session. Preserve its
            // provider intent as an explicit route for this accepted switch.
            effectiveProviderId = targetRouteProviderId;
          }
        }
      }
      const reconcileRetainedLiveProfile = async (): Promise<void> => {
        const retainedSession = maker.getSession(sessionId);
        if (!retainedSession || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          return;
        }
        const retainedProviderId =
          effectiveProviderId === undefined
            ? (previousRuntime.providerId ?? null)
            : (normalizeSessionProviderId(effectiveProviderId) ?? null);
        let targetModelHasFixedEffort = atomicSelection?.effort === null;
        if (!targetModelHasFixedEffort) {
          try {
            const retainedProviders = await getDesktopProviderService().listProviders({
              allowSideEffects: false,
              catalog: getActiveCatalog(),
            });
            const actualRetainedProviderId =
              retainedProviderId ??
              effectiveSourceIdForModel(
                retainedProviders,
                null,
                retainedSession.model,
                retainedSession.agentKind,
              );
            const retainedProvider = retainedProviders.find(
              (provider) => provider.id === actualRetainedProviderId,
            );
            targetModelHasFixedEffort =
              findCatalogModel(retainedProvider, retainedSession.model, retainedSession.agentKind, {
                exact: true,
              })?.efforts.length === 0;
          } catch (error) {
            log.debug('retained runtime model capability lookup failed', {
              sessionId,
              model: retainedSession.model,
              providerId: retainedProviderId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          return;
        }
        const retainedProfile: SessionRuntimeProfile = {
          agentKind: retainedSession.agentKind,
          model: retainedSession.model,
          providerId: retainedProviderId,
          effort: resolveRetainedRuntimeEffort({
            targetModelHasFixedEffort,
            requestedEffort: atomicSelection?.effort,
            liveEffort: retainedSession.getEffort(),
            previousEffort: previousRuntime.effort,
          }),
          fastMode: retainedSession.getFastMode() ?? previousRuntime.fastMode,
        };
        if (effectiveProviderId !== undefined) {
          setSessionProvider(sessionId, retainedProfile.providerId);
        }
        setSessionEffort(sessionId, retainedProfile.effort);
        setSessionFastMode(sessionId, retainedProfile.fastMode);
        if (!internalOptions.applyingPiCredentialPending) pendingCredentialSwitchHolder?.clear(sessionId);
        if (internalOptions.source === 'user') {
          recordRecoveredSessionRuntimeMutation(sessionId, retainedProfile);
        } else if (!routeExplicit) {
          recordRecoveredSessionRuntimeAxisMutation(sessionId, retainedProfile);
        } else {
          acceptSessionRuntimeMutation({
            sessionId,
            source: internalOptions.source,
            previousProfile: internalOptions.previousProfile,
            profile: retainedProfile,
            deferred: false,
          });
        }
        if (!internalOptions.applyingUserSelectionOnSend) {
          agentSwitchPending.clear(sessionId);
          broadcastSessionPatched(sessionId, {
            agentSwitchIntent: null,
            agentSwitchIntentCanceled: true,
          });
        }
        wakeSessionInputAfterCredentialSwitch(sessionId);
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('recovered runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      };
      try {
        const transferDb = getCurrentDbClientSnapshot();
        const transferOwner = captureDataOwnerBroadcastScope();
        // A completed, owner-fenced window handoff may have already replaced the
        // native thread during this same locked selection.
        const transferStatus = modelWindowRebuilt && runtimeAgentKind === 'codex'
          ? (await transferDb!.client.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1))[0]
          : runtimeStatus;
        assertRuntimeOwnerCurrent();
        if (!transferStatus || transferStatus.status !== 'active') {
          throw new Error('Codex writer transfer task changed');
        }
        const transferMeta = runtimeAgentKind === 'codex' ? await maker.getSessionMeta(sessionId) : null;
        const transferTarget = {
          sessionId,
          model,
          providerId: targetRouteProviderId,
          remoteHostId: transferStatus.remoteHostId ?? undefined,
          ...(transferMeta?.reviewMode ? { reviewMode: true as const } : {}),
        };
        const canTransferThread = routeExplicit && runtimeAgentKind === 'codex' &&
          !transferStatus.remoteHostId && !!transferStatus.sdkSessionId;
        const assertTransferOwner = () => {
          assertRuntimeOwnerCurrent();
          if (!transferDb || !isDataOwnerBroadcastScopeCurrent(transferOwner) ||
              getCurrentDbClientSnapshot()?.clientEpoch !== transferDb.clientEpoch) {
            throw new Error('Codex writer transfer owner changed');
          }
        };
        const relinkCodexThread = async () => {
          assertTransferOwner();
          const sourceSnapshot = { ...transferStatus, id: sessionId };
          const sourcePredicate = codexThreadTransferSourcePredicate(sourceSnapshot);
          const transferred = await relinkCodexProviderThread({
            readSource: async () => {
              assertTransferOwner();
              const [source] = await transferDb!.client.drizzle.select({ id: sessions.id })
                .from(sessions).where(sourcePredicate).limit(1);
              assertTransferOwner();
              if (!source) throw new Error('Codex writer transfer source changed');
              return {
                sdkSessionId: transferStatus.sdkSessionId,
                model: transferStatus.model ?? currentRuntimeModel ?? model,
                providerId: transferStatus.providerId,
                effort: transferStatus.effort,
                fastMode: transferStatus.fastMode,
                workingDir: transferStatus.workingDir,
              };
            },
            needsFork: async (threadId) => {
              assertTransferOwner();
              return maker.requiresCodexThreadHostTransfer({ ...transferTarget, threadId });
            },
            fork: async ({ sourceSdkSessionId, workingDir }) => {
              assertTransferOwner();
              // Native fork never rewrites source history. The core owns the one-shot
              // writer exit barrier; use the destination route, even if old auth expired.
              return maker.forkSdkSession('codex', {
                sourceSdkSessionId, workingDir, model,
                upToMessageId: undefined,
                providerId: targetRouteProviderId,
                stripEncryptedReasoning: false,
              });
            },
            commit: async ({ newSdkSessionId, target }) => {
              assertTransferOwner();
              return commitCodexThreadTransfer(transferDb!.client, sourceSnapshot, {
                sdkSessionId: newSdkSessionId,
                model: target.model,
                providerId: target.providerId,
                ...(target.effort !== null && isSupportedRuntimeEffort(target.effort) ? { effort: target.effort } : {}),
                fastMode: target.fastMode,
                ...(modelWindowRebuilt && targetContextWindow ? { contextWindow: targetContextWindow } : {}),
              });
            },
          }, {
            sessionId,
            target: {
              model, providerId: targetRouteProviderId,
              effort: atomicSelection ? atomicSelection.effort : transferStatus.effort,
              fastMode: atomicSelection ? atomicSelection.fastMode : transferStatus.fastMode,
            },
          });
          assertTransferOwner();
          if (transferred) {
            try {
              broadcastSessionPatched(sessionId, {
                sdkSessionId: transferred.newSdkSessionId,
                model, providerId: targetRouteProviderId,
              }, transferOwner);
            } catch (error) {
              log.warn('Codex writer transfer projection failed after commit', {
                sessionId, error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        };
        assertRuntimeOwnerCurrent();
        const result: Awaited<ReturnType<typeof applyRuntimeSetModelChange>> = routeExplicit
          ? await applyRuntimeSetModelChange({
              maker,
              beforeMutation: internalOptions.beforeMutation,
              admit: () => { assertRuntimeOwnerCurrent(); assertSharedTaskCurrent.admit(); },
              sessionId,
              model,
              providerId: effectiveProviderId,
              ...(piConfigurationRefresh ? { refreshPiConfiguration: true } : {}),
              ...(canTransferThread ? {
                requiresCodexThreadRelink: () => maker.requiresCodexThreadHostTransfer({
                  ...transferTarget, threadId: transferStatus.sdkSessionId!,
                }),
                relinkCodexThread,
              } : {}),
              ...(atomicSelection?.effort
                ? {
                    effort: atomicSelection.effort as
                      'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra',
                  }
                : {}),
              // Pi 切模后不重置 thinking level：把 renderer 记录的目标模型思考开关
              // 意图交给 runtime，由 Pi 按目标模型能力快照收敛（否则上一个模型的
              // off/旧档位会漂移给新模型）。非 Pi 引擎忽略该参数。
              ...(runtimeAgentKind === 'pi' && atomicSelection?.thinking !== undefined
                ? { thinkingEnabled: atomicSelection.thinking }
                : {}),
              forceSessionRebuild:
                rebuildLiveOrcaWorker ||
                (atomicSelection?.effort === null && runtimeAgentKind !== 'pi') ||
                // 任务级预算：目标路由的**收敛后**窗口与当前不同就必须重建。
                // 引擎侧的 requiresModelSwitchRebuild 在预算模式下对任意目标模型都返回
                // 「预算 == live env」（它只知道当前预算），探测不到这次失配；
                // 若不在这里拦截，热切后 CC 子进程 env 仍停在旧窗口（如预算 300K 切到
                // 200K 上限的模型），压缩线会越过目标窗口。
                // Pi 的 live 窗口只信运行时上报；未上报时依次用「运行时/目录收敛出的有效窗口」
                // 与「当前路由的收敛值」做比较基准；三者都不可知时按 fail-closed 处理（无法证明
                // 「当前窗口 == 目标窗口」就重建）—— 否则第 1 轮的洞（CC env 停在过大窗口、
                // 压缩线越过目标窗口）会在这条窄路径上复发；误重建的代价只是一次冷重建。
                // **Pi 例外**（Greptile P1，2026-10-17）：Pi 的预算生效方式不同 —— 走
                // compaction.reserveTokens（热切时 set_compaction_reserve_tokens 实时改 + 切后
                // 重载 fail-closed），引擎自己的 requiresModelSwitchRebuild（window 比较）已会把
                // 需要的重建标出来。预算变化时 Pi 的重建需求由引擎分支自己报。
                // 注意：不要在这里给 Pi 注入 assertSessionCloseSupported 之类的「无条件拒绝
                // 重建」预判 —— 上游已把 Pi 运行时退役判定交回 apply/gate（retiredRuntime），
                // 宿主侧预判会把「跨来源切模」在远程发送边界直接打死（0.1.111 实测死锁）。
                (runtimeAgentKind !== 'pi' &&
                  sessionContextWindowBudget !== null &&
                  targetContextWindow !== undefined &&
                  targetContextWindow !== budgetCompareWindow),
              // 任务级预算：路由变了且已有显式预算时，把按**目标路由**重新收敛后的
              // 窗口随热切下发给引擎（否则引擎会继续沿用旧模型的收敛值）。
              ...(sessionContextWindowBudget !== null && targetContextWindow !== undefined
                ? { contextWindowBudget: targetContextWindow }
                : {}),
              isSessionInTurn,
              registerPendingCredentialSwitch: registerPendingCredentialSwitchForSession,
              clearPendingCredentialSwitch: internalOptions.applyingPiCredentialPending
                ? () => {}
                : atomicSelection ||
                (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))
                ? (pendingSessionId) =>
                    clearPendingCredentialSwitchForSession(pendingSessionId, { wake: false })
                : clearPendingCredentialSwitchForSession,
              // Worker rebuild must publish the accepted runtime profile before queued input
              // can lazy-create the replacement execution unit.
              ...(!rebuildLiveOrcaWorker && !atomicSelection &&
                !(runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))
                ? { wakeSessionInputQueue: wakeSessionInputAfterCredentialSwitch }
                : {}),
              getPendingCredentialSwitch: getPendingCredentialSwitchTarget,
              // 解析隐式来源的凭证家族,精确判定是否跨远端压缩身份边界(见
              // shouldCloseSessionForCredentialSwitch.codexAuthInjection)。
              codexAuthInjection: getCodexProxyAuthInjectionState(),
              logger: log,
            })
          : { status: 'applied' };
        // deferred = 会话自己在跑,选择已登记、turn 结束自动生效。renderer 据此提示
        // "任务结束后生效"而不是当成已即时切换。
        const response = {
          deferred: result.status === 'deferred',
          superseded: false,
        };
        if (supersededByOwnerBoundary()) {
          return { deferred: false, superseded: true };
        }
        if (result.persistedRoute === true && isDeviceLinkInvoke()) {
          markRemoteSettingPersistedInsideHandler(response);
        }
        const piSessionAfterRouteChange = maker.getSession(sessionId);
        if (
          runtimeAgentKind === 'pi' &&
          (runtimeRouteChanged || piConfigurationRefresh) &&
          result.status !== 'deferred' &&
          result.retiredRuntime !== true &&
          !modelWindowRebuilt &&
          !coldPiRouteWithoutLiveWindowCheck
        ) {
          if (!piSessionAfterRouteChange) {
            restoreControlStores();
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
              'Pi target runtime could not be verified; runtime selection was not accepted',
            );
          }
          const reportedPiWindow = piSessionAfterRouteChange.getUsageSnapshot?.().contextWindow;
          if (typeof reportedPiWindow !== 'number' || !Number.isFinite(reportedPiWindow) || reportedPiWindow <= 0) {
            await closeRejectedPiRuntime('final context window was not verified');
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
              'Pi did not expose its verified final context window; runtime selection was not accepted',
            );
          }
          // Pi reports the configured native budget, which may exceed the route
          // ceiling. Final verification must not undo the history safety cap.
          const verifiedPiWindow = resolveWindowForRoute('pi', model, targetRouteProviderId);
          const finalPiWindow = verifiedPiWindow === null
            ? reportedPiWindow : Math.min(reportedPiWindow, verifiedPiWindow);
          targetContextWindow = finalPiWindow;
          if (
            modelWindowContextNeedsProtection &&
            typeof verifiedCurrentWindow === 'number' &&
            finalPiWindow < verifiedCurrentWindow!
          ) {
            if (!contextOverflowRolloverHolder) {
              await closeRejectedPiRuntime('model-window protection was unavailable');
              throwIpcError(
                localModelWindowSwitchErrorCode('MODEL_WINDOW_PROTECTION_UNAVAILABLE'),
                'model window switch protection is unavailable; runtime selection was not changed',
              );
            }
            let finalPressureContextTokens: number | undefined;
            let finalPreparation: ModelWindowSwitchPreparationResult;
            try {
              finalPreparation = await contextOverflowRolloverHolder.prepareModelWindowSwitch(
                sessionId,
                {
                  contextWindow: finalPiWindow,
                  recheckTargetPressure: true,
                  confirmedTargetPressure:
                    (internalOptions.source === 'user' && internalOptions.applyingUserSelectionOnSend === true &&
                      !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead)) ||
                    (!isDeviceLinkInvoke() && confirmedContextWindow === finalPiWindow),
                  onConfirmationRequired: (contextTokens) => {
                    finalPressureContextTokens = contextTokens;
                  },
                  assertCanCommit: assertRuntimeOwnerCurrent,
                },
              );
            } catch (error) {
              await closeRejectedPiRuntime('final-window preparation threw');
              throw error;
            }
            if (finalPreparation === 'confirmation-required') {
              assertRuntimeOwnerCurrent();
              await closeRejectedPiRuntime('final-window confirmation was required');
              if (isDeviceLinkInvoke()) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  'remote model-window confirmation is unsupported; runtime selection was not changed',
                );
              }
              return {
                ...response,
                contextWindowConfirmationRequired: finalPiWindow,
                contextTokensForConfirmation: finalPressureContextTokens,
              };
            }
            if (finalPreparation === 'rebuilt') {
              modelWindowRebuilt = true;
              targetContextWindow = finalPiWindow;
            } else if (finalPreparation !== 'not-needed') {
              await closeRejectedPiRuntime(`final-window preparation returned ${finalPreparation}`);
              const finalPreparationCode =
                finalPreparation === 'remote-unsupported'
                  ? 'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'
                  : finalPreparation === 'busy'
                    ? 'MODEL_SWITCH_TASK_RUNNING'
                    : finalPreparation === 'in-flight'
                      ? 'MODEL_WINDOW_PREPARATION_IN_PROGRESS'
                      : 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN';
              throwIpcError(
                localModelWindowSwitchErrorCode(finalPreparationCode),
                finalPreparation === 'remote-unsupported'
                  ? 'remote model-window rebuild is unsupported; runtime selection was not changed'
                  : `Pi final-window context preparation failed: ${finalPreparation}`,
              );
            }
          }
        }
        if (atomicSelection) {
          const selectionToCommit = atomicSelection;
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          // model/provider/effort/fast 是一次选择快照，必须在同一把 session 锁内收敛。
          // applyRuntimeSetModelChange 可能 close + wake；若 effort/fast 留给 renderer
          // 后续独立调用，queue drain 会用新 model + 旧偏好重建，跨控制端时还会发生
          // 旧请求尾写覆盖新选择。
          const commitControlStores = () => {
            setSessionEffort(sessionId, selectionToCommit.effort);
            setSessionFastMode(sessionId, selectionToCommit.fastMode);
          };
          const sess = maker.getSession(sessionId);
          if (
            sess &&
            result.status !== 'deferred' &&
            !pendingCredentialSwitchHolder?.has(sessionId)
          ) {
            await applyRuntimeSelectionAxesWithRecovery({
              session: sess,
              effort: selectionToCommit.effort,
              fastMode: selectionToCommit.fastMode,
              applyEffort:
                runtimeAgentKind !== 'pi' &&
                (routeExplicit || internalOptions.effortExplicit === true),
              applyFastMode: routeExplicit || internalOptions.fastExplicit === true,
              assertCanCommit: assertRuntimeOwnerCurrent,
              commitControlStores,
              restoreControlStores,
              terminateSession: () =>
                withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId)),
              recoverLiveProfileAfterTerminationFailure: reconcileRetainedLiveProfile,
            });
          } else {
            commitControlStores();
          }
        }
        if (
          result.persistedRoute !== true &&
          (modelWindowRebuilt ||
            (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh)) ||
            (internalOptions.source === 'user' && (isDeviceLinkInvoke() || atomicSelection)))
        ) {
          // device-link 的通用持久化原本发生在 handler 返回、session 锁释放之后；
          // 本地 renderer 的 sessionService.update 也有同一窗口。凡携带 selection 的
          // 新调用都由 host 在解锁前一次落定全部字段。
          const patch: Record<string, unknown> = { model };
          if (effectiveProviderId !== undefined) {
            patch.providerId = normalizeSessionProviderId(
              typeof effectiveProviderId === 'string' ? effectiveProviderId : null,
            );
          }
          if (atomicSelection) {
            // 固定 effort 模型(efforts.length === 0)的运行时语义是 effort: null,
            // 但 sessions.effort 列是 NOT NULL —— 运行时能力与持久化表示在此分离:
            // DB patch 省略该字段,行内保留旧模型的历史合法值;内存 store(上面
            // commitControlStores / setSessionEffort)照常清为 null,重启后按目标
            // 模型能力重新归一化。不写 ''/"none" 等枚举外值,不改 schema。
            if (atomicSelection.effort !== null) {
              patch.effort = atomicSelection.effort;
            }
            patch.fastMode = atomicSelection.fastMode;
          }
          if (modelWindowRebuilt && targetContextWindow) {
            patch.contextWindow = targetContextWindow;
          }
          const routeProjectionOwnerScope = captureDataOwnerBroadcastScope();
          try {
            assertRuntimeOwnerCurrent();
            assertSharedTaskCurrent.admit();
            await persistSessionFields(sessionId, patch);
          } catch (persistenceError) {
            // The live route and host stores are applied before SQLite so the
            // harness can switch atomically. If SQLite rejects, unwind every
            // in-memory side effect while generation/effectiveOverride still
            // describe the old profile.
            if (!internalOptions.applyingPiCredentialPending) pendingCredentialSwitchHolder?.clear(sessionId);
            restoreControlStores();
            let recoveryError: unknown;
            const shouldCloseRuntimeAfterPersistenceFailure =
              (result.status !== 'deferred' && previousRuntime.hadLiveSession) ||
              rehydratedColdPiRuntime !== undefined;
            if (
              shouldCloseRuntimeAfterPersistenceFailure &&
              maker.getSession(sessionId)
            ) {
              try {
                await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
              } catch (error) {
                recoveryError = error;
              }
            }
            if (previousRuntime.pendingCredentialSwitch) {
              pendingCredentialSwitchHolder?.register(
                sessionId,
                previousRuntime.pendingCredentialSwitch,
              );
            } else if (!recoveryError && !internalOptions.applyingPiCredentialPending) {
              wakeSessionInputAfterCredentialSwitch(sessionId);
            }
            if (recoveryError) {
              await reconcileRetainedLiveProfile();
              throw new AggregateError(
                [persistenceError, recoveryError],
                'runtime selection persistence and session recovery both failed',
              );
            }
            throw persistenceError;
          }
          if (modelWindowRebuilt && targetContextWindow) {
            // commitRebuild first projects zero usage against the still-authoritative
            // source route. Publish the accepted final window only after its route
            // persistence succeeds, keeping rollback projections on the source window.
            broadcastSessionPatched(
              sessionId,
              {
                contextTokens: 0,
                contextWindow: targetContextWindow,
              },
              routeProjectionOwnerScope,
            );
          }
          if (isDeviceLinkInvoke()) {
            // dispatch 继续兼容最小/旧 handler 的锁外回流；标记本结果避免重复写。
            markRemoteSettingPersistedInsideHandler(response);
          }
        }
        if (!internalOptions.applyingUserSelectionOnSend) {
          agentSwitchPending.clear(sessionId);
          broadcastSessionPatched(sessionId, {
            agentSwitchIntent: null,
            agentSwitchIntentCanceled: true,
          });
        }
        if (supersededByOwnerBoundary()) {
          return { deferred: false, superseded: true };
        }
        let generation: number;
        if (internalOptions.source === 'user') {
          if (!internalOptions.configStaged) await updateScheduledPreference(sessionId, null);
          generation = recordUserSessionRuntimeMutation(sessionId);
        } else if (internalOptions.applyingPendingGeneration !== undefined) {
          if (!response.deferred) {
            settlePendingSessionRuntimeMutation(
              sessionId,
              internalOptions.applyingPendingGeneration,
            );
          }
          generation = getSessionRuntimeControlSnapshot(sessionId).generation;
        } else if (!routeExplicit) {
          const meta = await maker.getSessionMeta(sessionId);
          generation = acceptSessionRuntimeAxisMutation({
            sessionId,
            source: internalOptions.source,
            profile: buildDeferredRuntimeSelectionProfile({
              agentKind: maker.getSession(sessionId)?.agentKind ?? meta?.agentKind ?? 'claude-code',
              model,
              providerId: getSessionProvider(sessionId),
              atomicSelection,
              currentEffort,
              currentFastMode: previousRuntime.fastMode,
            }),
            pendingPatch: pendingAxisPatch,
          });
        } else {
          const meta = await maker.getSessionMeta(sessionId);
          generation = acceptSessionRuntimeMutation({
            sessionId,
            source: internalOptions.source,
            previousProfile: internalOptions.previousProfile,
            deferred: response.deferred,
            ...(atomicSelection?.thinking !== undefined
              ? { thinking: atomicSelection.thinking }
              : {}),
            profile: buildDeferredRuntimeSelectionProfile({
              agentKind: maker.getSession(sessionId)?.agentKind ?? meta?.agentKind ?? 'claude-code',
              model,
              providerId:
                effectiveProviderId === undefined
                  ? getSessionProvider(sessionId)
                  : (normalizeSessionProviderId(effectiveProviderId) ?? null),
              atomicSelection,
              currentEffort,
              currentFastMode: getSessionFastMode(sessionId),
            }),
          });
        }
        if (!internalOptions.applyingPiCredentialPending && (rebuildLiveOrcaWorker || modelWindowRebuilt || atomicSelection ||
          (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))) && !response.deferred) {
          wakeSessionInputAfterCredentialSwitch(sessionId);
        }
        if (!response.deferred) {
          try {
            const currentAgentKind =
              maker.getSession(sessionId)?.agentKind ??
              dbToMakerAgentKind(getSessionDbAgentKind(sessionId));
            const verifiedWindow = lookupVerifiedContextWindow(
              (agentKind, modelId, pid) =>
                resolveWindowForRoute(dbToMakerAgentKind(agentKind), modelId, pid),
              model,
              targetRouteProviderId,
              currentAgentKind,
            );
            const piRuntimeWindow = maker.getSession(sessionId)?.getUsageSnapshot?.().contextWindow;
            const snapshotWindow =
              currentAgentKind === 'pi'
                ? typeof piRuntimeWindow === 'number' && piRuntimeWindow > 0
                  ? piRuntimeWindow
                  : null
                : verifiedWindow;
            if (snapshotWindow) {
              const [usage] = await getDbClient()
                .drizzle.select({ contextTokens: sessions.contextTokens })
                .from(sessions)
                .where(eq(sessions.id, sessionId))
                .limit(1);
              await recordSessionContextSnapshot(
                sessionId,
                usage?.contextTokens ?? 0,
                snapshotWindow,
              );
            }
          } catch (error) {
            log.debug('runtime model context snapshot refresh failed', {
              sessionId,
              model,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const projectionMeta = await maker.getSessionMeta(sessionId);
        const userBaselineOverride =
          internalOptions.source === 'user'
            ? buildDeferredRuntimeSelectionProfile({
                agentKind:
                  maker.getSession(sessionId)?.agentKind ??
                  projectionMeta?.agentKind ??
                  'claude-code',
                model,
                providerId:
                  effectiveProviderId === undefined
                    ? getSessionProvider(sessionId)
                    : (normalizeSessionProviderId(effectiveProviderId) ?? null),
                atomicSelection,
                currentEffort,
                currentFastMode: getSessionFastMode(sessionId),
              })
            : undefined;
        await broadcastSessionRuntimeProjection(sessionId, userBaselineOverride).catch((error) => {
          log.debug('session runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        // Preserve object identity so a device-link in-lock persistence mark remains visible
        // to dispatch and cannot be followed by a stale lock-free route write.
        return Object.assign(response, {
          generation,
          effectiveProviderId: effectiveProviderId === undefined
            ? currentProviderId : normalizeSessionProviderId(effectiveProviderId) ?? null,
        });
      } catch (err) {
        // Atomic calls suppress applyRuntimeSetModelChange's early wake. If a later step
        // rejects after clearing an older pending switch, release the queue on the still-
        // authoritative profile; a restored/new pending gate will conservatively block it.
        if (atomicSelection) {
          wakeSessionInputAfterCredentialSwitch(sessionId);
        }
        if (err instanceof CredentialModeSwitchBusyError) {
          // 兜底(正常路径 busy 已转 deferred):切模型撞上凭证切换忙,独立 code,
          // renderer toast 走 ipcError.CREDENTIAL_SWITCH_BUSY 专属文案。
          throwIpcError('CREDENTIAL_SWITCH_BUSY', err.message);
        }
        throw err;
      }
    };
    return internalOptions.sessionLockHeld ? applyLocked() : withSendToSessionLock(sessionId, applyLocked);
  };
  applyPiModelSettingsRefresh = async (sessionId, model, providerId) => {
    const generation = getSessionRuntimeControlSnapshot(sessionId).generation;
    const result = await handleSetModel(sessionId, model, providerId, undefined, undefined, {
      source: 'agent', sessionLockHeld: true, applyingUserSelectionOnSend: true,
      expectedGeneration: generation, refreshPiConfiguration: true,
    });
    if (result.contextWindowConfirmationRequired) {
      throw new Error('Pi model settings need a smaller context window; confirm the switch before continuing');
    }
  };
  applyPiPendingSelection = async (sessionId, target, resolved, isCurrent) => {
    const assertPendingCurrent = () => {
      if (!isCurrent() || !target.ownerEpoch ||
          !sessionRuntimeControlOwnerEpochMatches(target.ownerEpoch)) {
        throw new Error('Pi pending model switch was superseded or its account changed');
      }
    };
    assertPendingCurrent();
    const result = await handleSetModel(sessionId, resolved.model, resolved.providerId,
      undefined, undefined, {
        source: target.selectionSource ?? 'user', applyingUserSelectionOnSend: true,
        applyingPiCredentialPending: true, refreshPiConfiguration: true,
        ...(target.previousRoute ? { previousPiRoute: target.previousRoute } : {}),
        assertSelectionCurrent: assertPendingCurrent,
      });
    if (result.superseded) throw new Error('Pi pending model switch was superseded');
    if (result.contextWindowConfirmationRequired) {
      throw new Error('Pi model switch needs confirmation for its smaller context window');
    }
    return result.deferred ? 'deferred' : 'applied';
  };
  applyPiImModelSelectionHolder = async (sessionId, model, providerId, previousRoute, options) => {
    const result = await handleSetModel(sessionId, model, providerId, undefined, undefined, {
      source: options?.source ?? 'user', sessionLockHeld: true, applyingUserSelectionOnSend: true,
      ...(previousRoute ? { previousPiRoute: previousRoute } : {}),
      ...(options?.refreshPiConfiguration ? { refreshPiConfiguration: true } : {}),
    });
    if (result.superseded) throw new Error('Pi model selection was superseded');
    if (result.contextWindowConfirmationRequired) {
      throw new Error('Pi model selection needs confirmation for its smaller context window');
    }
    return {
      status: result.deferred ? 'deferred' : 'applied',
      generation: result.generation,
      effectiveProviderId: result.effectiveProviderId,
    };
  };
  applySessionRuntimeSelection = (sessionId, model, providerId, selection, options) =>
    handleSetModel(sessionId, model, providerId, undefined, selection, options);
  registerSessionSetModelHandler(makerSessionRegistry, {
    isDeviceLinkInvoke,
    assertTrustedSender: (event) => assertTrustedAppRendererEvent(
      event as Parameters<typeof assertTrustedAppRendererEvent>[0],
    ),
    apply: (sessionId, model, providerId, revision, selection) => {
      // 用户动手换模型或来源即视为接手:在进入切换(含等锁、重建会话)之前就撤销额度等待,
      // 不让到点的续跑抢在切换期间派发。切换失败时错误与手动重试仍在,不恢复等待。
      if (typeof sessionId === 'string') {
        usageLimitAutoResume.noteUserAction(sessionId);
        providerGroupService?.noteUserAction(sessionId);
        agentInputCoordinatorHolder?.cancelUsageLimitWait(sessionId);
      }
      return handleSetModel(sessionId, model, providerId, revision, selection, { source: 'user' });
    },
  });

  const recoverRemoteRuntimeAxisPersistence = async (
    sessionId: string,
    previousProfile: SessionRuntimeProfile,
    patch: Pick<Partial<SessionRuntimeProfile>, 'effort' | 'fastMode'>,
    runtimeOwnerEpoch: string,
  ): Promise<void> => {
    if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;
    try {
      await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
    } catch (recoveryError) {
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return;
      const retainedSession = maker.getSession(sessionId);
      if (retainedSession) {
        const retainedProfile: SessionRuntimeProfile = {
          ...previousProfile,
          agentKind: retainedSession.agentKind,
          model: retainedSession.model,
          ...patch,
        };
        if (patch.effort !== undefined) {
          setSessionEffort(sessionId, patch.effort);
        }
        if (patch.fastMode !== undefined) {
          setSessionFastMode(sessionId, patch.fastMode);
        }
        recordRecoveredSessionRuntimeAxisMutation(sessionId, retainedProfile);
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('recovered runtime axis projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      throw recoveryError;
    }
  };

  // Called under the existing send lock after owner/shared-task admission.
  // Keep the selected route intact: cross-engine/device intents must not pass
  // through SET_MODEL, which would reinterpret them as the current harness.
  const stagePendingUserRuntimeAxis = async (
    sessionId: string,
    intent: PendingAgentSwitchIntent,
    patch: Pick<PendingAgentSwitchIntent, 'effort' | 'fastMode'>,
    assertCurrent: () => void,
  ) => {
    let updated = { ...intent, ...patch };
    const row = await agentSwitchDeps.getSessionRow(sessionId);
    if (!row) throwIpcError('PRECONDITION_FAILED', 'session is unavailable during runtime axis update');
    const targetDeviceId = intent.targetAgentDeviceId === undefined
      ? row.agentDeviceId : intent.targetAgentDeviceId;
    // Local same-engine selection already validates in SET_MODEL. Its remote
    // branch only checks route availability, so admit its axes here as well.
    if (!intent.sameAgentSelection || targetDeviceId) {
      const providers = targetDeviceId
        ? await readUsableAgentDeviceProviders(targetDeviceId, intent.targetAgentKind, intent.model, intent.providerId ?? null)
        : await getDesktopProviderService().listProviders({ allowSideEffects: false, catalog: getActiveCatalog() });
      const providerId = intent.providerId ?? effectiveSourceIdForModel(providers, null, intent.model, intent.targetAgentKind);
      const provider = providers.find(candidate => candidate.id === providerId);
      const model = findCatalogModel(provider, intent.model, intent.targetAgentKind, { exact: true });
      if (!provider?.connected || !model) {
        throwIpcError('INVALID_PARAMS', `model "${intent.model}" is unavailable from provider "${providerId ?? 'default'}"`);
      }
      const axes = resolveSessionRuntimeAxes({
        model,
        effort: (updated.effort ?? null) as SessionRuntimeProfile['effort'],
        fastMode: updated.fastMode ?? false,
        effortExplicit: patch.effort !== undefined,
        fastExplicit: patch.fastMode !== undefined,
        allowFixedEffortPlaceholder: true,
      });
      if (!axes.ok) {
        throwIpcError('INVALID_PARAMS', axes.reason === 'effort-unavailable'
          ? `effort "${patch.effort}" is unavailable for model "${intent.model}"`
          : `Fast is unavailable for model "${intent.model}"`);
      }
      updated = { ...updated, effort: axes.effort ?? undefined, fastMode: axes.fastMode };
    }
    // Row/catalog reads can cross an account/shared-task ownership change.
    assertCurrent();
    // Recovery is a post-commit tail: its target route already owns the DB
    // fields and the next bootstrap reads them. The tail itself only repairs
    // the resume boundary/handoff, so it cannot consume newly staged axes.
    if (intent.resumeFallbackRecovery) {
      await persistSessionFields(sessionId, { effort: updated.effort, fastMode: updated.fastMode });
      assertCurrent();
    }
    if (intent.sameAgentSelection) {
      return agentSwitchDeps.selectSameAgentModel!(sessionId, updated, false);
    }
    agentSwitchPending.set(sessionId, updated);
    agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectPendingAgentSwitchIntent(updated));
    wakeSessionInputAfterCredentialSwitch(sessionId);
    return { deferred: true, pendingUntilSend: true };
  };

  ipcMain.handle(MAKER_INVOKE.SET_EFFORT, async (event, sessionId: unknown, effort: unknown) => {
    // 轮 24-I3 HIGH:会话变更型 IPC 统一 sender 校验(对齐 SET_PERMISSION_MODE)——
    // 任意 WebView/受污染页面不得修改活会话偏好。device-link 远程控制端已授权。
    if (!isDeviceLinkInvoke()) {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    if (typeof sessionId !== 'string' || typeof effort !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId + effort required');
    }
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
    const assertOwnerCurrent = () => {
      assertSharedTaskCurrent();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime effort update; request dropped',
        );
      }
    };
    const remoteInvoke = isDeviceLinkInvoke();
    const remoteResponse = remoteInvoke ? {} : undefined;
    const persistEffort = async () => {
      assertOwnerCurrent();
      assertSharedTaskCurrent.admit();
      await persistSessionFields(sessionId, { effort });
      await updateScheduledPreference(sessionId, { effort: effort as ScheduledModelSelection['effort'] });
      if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
    };
    const applyEffort = async () => {
      const [runtimeStatus] = await getDbClient()
        .drizzle.select({ status: sessions.status })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!runtimeStatus) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.status !== 'active' && runtimeStatus.status !== 'archived') {
        throwIpcError(
          'PRECONDITION_FAILED',
          'deleted task cannot change runtime effort',
        );
      }
      const userIntent = agentSwitchPending.get(sessionId);
      if (isUserPendingAgentSwitchIntent(userIntent)) {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const result = await stagePendingUserRuntimeAxis(sessionId, userIntent, { effort }, assertOwnerCurrent);
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse ?? result;
      }
      if (await updateSavedScheduledAxis(sessionId, { effort: effort as ScheduledModelSelection['effort'] }, () => {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
      })) {
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
        return remoteResponse;
      }
      if (runtimeStatus.status === 'archived') {
        // Main owns both local and remote commits; Renderer must not write a
        // target axis onto the old route while an intent is still pending.
        await persistEffort();
        return remoteResponse;
      }
      const livePatch: SessionRuntimeAxisPatch = {
        effort: effort as SessionRuntimeProfile['effort'],
      };
      const pendingPatch = await resolvePendingRuntimeAxisPatch(sessionId, livePatch);
      const commitEffort = () => {
        recordUserSessionRuntimeAxisMutation(sessionId, livePatch, pendingPatch);
        // 记下会话 effort:responses-bridge 模型(chatgpt/ / xai/)的 effort 无法经请求体流到 bridge,
        // 由 compat-proxy 路由决策从这里读出、闭包进订阅直连 handler 的 prefs(不影响 session 是否在跑)。
        setSessionEffort(sessionId, effort);
      };
      const sess = maker.getSession(sessionId);
      if (!sess) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-effort: session not found, no-op', { sessionId });
        return remoteResponse;
      }
      // 有 pending 凭证切换 = 本会话的 model/effort 变更已整体延迟到 turn 结束重建:
      // 跳过对仍在跑的旧 turn 的 runtime 推送(与 renderer 本地分支的 deferred 守卫同因,
      // 这里是唯一 choke point,同时覆盖 device-link 远程入口;review P2 2026-07-04)。
      // 本地与设备互联均由此 handler 等待落盘，重建时再应用。
      if (pendingCredentialSwitchHolder?.has(sessionId)) {
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
        });
        log.debug('set-effort: skipped live push (pending credential switch)', { sessionId });
        return remoteResponse;
      }
      try {
        const previousProfile = (await readSessionRuntimeProfiles(sessionId))?.effective;
        const result = await applyRuntimeEffortWithRecovery({
          applyRuntime: () => {
            assertOwnerCurrent();
            assertSharedTaskCurrent.admit();
            return sess.setEffort(
              effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra',
            );
          },
          // 远程 Agent 正在跑一轮、那台只是回得慢：不当场关(会把这一轮杀掉，且不是那台电脑的问题，供应商组也
          // 不会换电脑)，这一轮结束后再按已落库的档位重建(provider-groups.md §6.1「本机的操作不打断进行中的远程一轮」)。
          terminateSession: async () => {
            if (sess.agentDeviceId && sess.isTurnRunning()) {
              await maker.closeSessionIfCurrent(sess, 'runtime-refresh', { afterCurrentTurn: true });
              return;
            }
            await maker.closeSession(sessionId);
          },
        });
        if (result === 'session-terminated') {
          log.warn('set-effort: timed-out runtime session terminated for lazy rebuild', {
            sessionId,
          });
        }
        await commitRuntimeAxisAfterPersistence({
          persist: persistEffort,
          commit: commitEffort,
          assertCanCommit: assertOwnerCurrent,
          ...(result === 'applied' && previousProfile
            ? {
                recoverAfterPersistenceFailure: () =>
                  recoverRemoteRuntimeAxisPersistence(
                    sessionId,
                    previousProfile,
                    { effort: effort as SessionRuntimeProfile['effort'] },
                    runtimeOwnerEpoch,
                  ),
              }
            : {}),
        });
        return remoteResponse;
      } catch (error) {
        if (isIpcError(error)) throw error;
        log.warn('set-effort runtime update failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'Runtime effort update failed');
      }
    };
    return withSendToSessionLock(sessionId, async () => {
      await assertReviewSettingsUnlocked(sessionId);
      assertOwnerCurrent();
      try {
        return await applyEffort();
      } finally {
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('set-effort runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  });

  ipcMain.handle(
    MAKER_INVOKE.SET_CONTEXT_WINDOW_BUDGET,
    async (event, sessionId: unknown, budget: unknown) => {
      // 会话变更型 IPC 统一 sender 校验（对齐 SET_PLAN_MODE）；device-link 远程
      // 控制端已由 remoteControlEnabled + revoke + allowlist 授权。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      if (
        budget !== null &&
        (typeof budget !== 'number' ||
          !Number.isFinite(budget) ||
          !Number.isInteger(budget) ||
          budget < MIN_CONTEXT_WINDOW_BUDGET ||
          budget > MAX_CONTEXT_WINDOW_BUDGET)
      ) {
        // 非法值不能静默收敛：normalize 会把 <1000 变成 null（等于静默清掉用户预算）、
        // 把超大值静默夹到上限，调用方却收到成功回包。宁可选边拒绝。
        throwIpcError(
          'INVALID_PARAMS',
          `context window budget must be null or an integer within [${MIN_CONTEXT_WINDOW_BUDGET}, ${MAX_CONTEXT_WINDOW_BUDGET}]`,
        );
      }
      await assertReviewSettingsUnlocked(sessionId);
      // 走唯一写入链路：落库 + sessions:patched 镜像 + 运行时应用钩子都在
      // updateSessionInDb 里，不另起平行写入。
      await updateSessionInDb(sessionId, { contextWindowBudget: budget });
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.GET_CONTEXT_WINDOW_BOUNDS,
    async (event, sessionId: unknown, route: unknown) => {
      // 只读查询：不写库、不动活实例，因此不需要 review 设置锁；sender 校验与其它会话型
      // IPC 一致（device-link 远程控制端已由 remoteControlEnabled + revoke + allowlist 授权）。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      // 调用方可携带**界面上正在显示的路由**：延迟切换（同一引擎换模型/来源，发送边界
      // 才落库）期间 DB 行还是旧路由，按旧行回答会让档位表与 chip 显示值一起停在旧模型上。
      // 没携带（老调用方/畸形值）则退回会话行，与旧行为逐字节一致。
      const requestedRoute = normalizeSessionContextWindowBoundsRoute(route);
      const [row] = await getDbClient()
        .drizzle.select({
          agentKind: sessions.agentKind,
          model: sessions.model,
          providerId: sessions.providerId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      const agent = requestedRoute
        ? requestedRoute.agent!
        : dbToMakerAgentKind(row?.agentKind);
      // 携带路由时整份照用（含 providerId: null = 未显式指定，由目录隐式解析）；
      // 不带时保留内存态覆盖优先（deferred 切来源期间 DB 还没落）。
      const providerId = requestedRoute
        ? (requestedRoute.providerId ?? null)
        : (getSessionProvider(sessionId) ?? row?.providerId ?? null);
      const modelId = requestedRoute?.model ?? row?.model ?? null;
      if (!modelId) return null;
      // 事实来自**本机**（被控端）目录与该路由的模型级上限，与运行期收敛同一套口径。
      // 任务档位（用户显式设过的原始预算）与边界同源返回：档位表要标出当前选中的那一档，
      // 而它是 main 侧偏好文件里的条目，远程调用方拿不到被控端的库。
      return resolveSessionContextWindowBounds({
        catalog: getActiveCatalog(),
        agent,
        providerId,
        modelId,
        budget: readSessionContextWindowBudget(sessionId),
        budgetCustomized: isSessionContextWindowBudgetCustomized(sessionId),
      });
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.SET_PERMISSION_MODE,
    async (event, sessionId: unknown, mode: unknown) => {
      // 轮 40-w4-t6 CRITICAL:切到 bypassPermissions 是高风险授权 —— 本地 raw IPC
      // 必须来自受信顶层 renderer(UI 的 Full access 确认在 ChatInput 侧), 否则
      // 任意 WebView/Ghost 可绕过确认直切 Full access(Pi 热读权限文件立即放行)。
      // device-link 远程控制端已由 remoteControlEnabled + revoke + allowlist 授权,
      // 按既有契约放行。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || typeof mode !== 'string') {
        throwIpcError('INVALID_PARAMS', 'sessionId + mode required');
      }
      if (!isSessionPermissionMode(mode)) {
        throwIpcError('INVALID_PARAMS', 'invalid permission mode');
      }
      const snapshot = getCurrentDbClientSnapshot();
      const remote = isDeviceLinkInvoke();
      const assertOwnerCurrent = () => {
        if (!snapshot || snapshot !== getCurrentDbClientSnapshot()) {
          throwIpcError('PRECONDITION_FAILED', 'Account changed during permission update');
        }
      };
      return withBotPermissionChange(sessionId, () => withSessionPermissionChange(sessionId, async () => {
        assertOwnerCurrent();
        await assertReviewSettingsUnlocked(sessionId);
        assertOwnerCurrent();
        const [row] = await snapshot!.client.drizzle.select({permissionMode: sessions.permissionMode})
          .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        assertOwnerCurrent();
        if (!row) throwIpcError('NOT_FOUND', 'session not found');
        const sess = maker.getSession(sessionId);
        let runtimeChanged = false;
        try {
          if (sess) {
            await sess.setPermissionMode(mode as PermissionMode);
            runtimeChanged = true;
          }
          assertOwnerCurrent();
          const saved = await snapshot!.client.tx('bots.persistSessionPermission', {sessionId, mode});
          if (!saved.updated) throwIpcError('NOT_FOUND', 'session not found');
          assertOwnerCurrent();
        } catch (error) {
          // Keep recovery inside the same permission operation so it cannot
          // overwrite a later user choice. Never recover into a new account.
          if (runtimeChanged && sess && snapshot === getCurrentDbClientSnapshot()) {
            await sess.setPermissionMode(row.permissionMode as PermissionMode).catch((rollbackError) => {
              log.warn('permission runtime rollback failed', {sessionId, error: String(rollbackError)});
            });
          }
          throw error;
        }
        // 分享供应商的「本任务总是允许」随权限档变化失效；Agent 实例被回收时执行器收不到这次切换。
        if (row.permissionMode !== mode) forgetCredentialGrants(sessionId);
        broadcastSessionPatched(sessionId, { permissionMode: mode });
        await syncBotLinkedLanePermissions(sessionId);
        if (remote) {
          const result = {};
          markRemoteSettingPersistedInsideHandler(result);
          return result;
        }
        return true;
      }));
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.SET_PLAN_MODE,
    async (event, sessionId: unknown, enabled: unknown) => {
      // 轮 24-I3 HIGH:会话变更型 IPC 统一 sender 校验(对齐 SET_PERMISSION_MODE)。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
      }
      const snapshot = getCurrentDbClientSnapshot();
      const remote = isDeviceLinkInvoke();
      const assertOwnerCurrent = () => {
        if (!snapshot || snapshot !== getCurrentDbClientSnapshot())
          throwIpcError('PRECONDITION_FAILED', 'Account changed during Plan update');
      };
      return withSessionPermissionChange(sessionId, async () => {
        assertOwnerCurrent();
        await assertReviewSettingsUnlocked(sessionId);
        assertOwnerCurrent();
        const [row] = await snapshot!.client.drizzle.select({planModeEnabled: sessions.planModeEnabled})
          .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        assertOwnerCurrent();
        if (!row) throwIpcError('NOT_FOUND', 'session not found');
        const sess = maker.getSession(sessionId);
        try {
          if (sess) await sess.setPlanMode(enabled);
          assertOwnerCurrent();
          if (maker.getSession(sessionId) !== sess) throwIpcError('PRECONDITION_FAILED', 'Session changed during Plan update');
          await persistSessionFields(sessionId, {planModeEnabled: enabled});
          assertOwnerCurrent();
        } catch (error) {
          // A provider may change its runtime before rejecting. Preserve the
          // existing best-effort recovery, inside this same complete commit.
          if (sess && snapshot === getCurrentDbClientSnapshot() && maker.getSession(sessionId) === sess) {
            await sess.setPlanMode(!!row.planModeEnabled).catch((rollbackError) => {
              log.warn('Plan runtime rollback failed', {sessionId, error: String(rollbackError)});
            });
          }
          throw error;
        }
        // 计划模式同属权限档：分享供应商的「本任务总是允许」随之失效(同上)。
        if (!!row.planModeEnabled !== enabled) forgetCredentialGrants(sessionId);
        if (remote) {
          const result = {};
          markRemoteSettingPersistedInsideHandler(result);
          return result;
        }
      });
    },
  );


  ipcMain.handle(MAKER_INVOKE.EXPORT_SESSION_HTML, async (e, sessionId: unknown) => {
    // 会弹原生保存对话框并把会话内容落盘:必须来自受信顶层页面,不能让辅助窗口 /
    // WebView / 子 frame 经隐藏入口导出敏感会话(codex review)。导出非 device-link
    // 通道(主机端原生对话框),故无条件校验。
    assertTrustedAppRendererEvent(e as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const sess = maker.getSession(sessionId);
    if (!sess) {
      log.debug('export-session-html: session not found, no-op', { sessionId });
      return null;
    }
    if (!sess.capabilities.sessionHtmlExport?.supported) {
      // agent 不支持导出(CC/Codex):调用方应先按 capabilities 隐藏入口,这里兜底 no-op。
      log.debug('export-session-html: agent does not support export, no-op', {
        sessionId,
        agentKind: sess.agentKind,
      });
      return null;
    }
    // 主进程弹原生保存对话框选落盘位置(renderer 只发起,不碰文件系统)。
    const parent =
      BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined;
    const defaultPath = path.join(app.getPath('documents'), 'cindy-session.html');
    const picked = await dialog.showSaveDialog(parent!, {
      title: t('ccAgent.sidebar.sessionMenu.exportHtml'),
      defaultPath,
      filters: [{ name: 'HTML', extensions: ['html'] }],
    });
    if (picked.canceled || !picked.filePath) return null;
    const written = await sess.exportSessionHtml(picked.filePath);
    // 导出完成后在文件管理器中高亮该文件(与常见「导出并显示」体验一致)。
    shell.showItemInFolder(written);
    return written;
  });

  ipcMain.handle(
    MAKER_INVOKE.COMPACT_SESSION,
    async (event, sessionId: unknown, instructions: unknown) => {
      // 会启动 Agent turn、产生模型费用:非 device-link 的本机调用必须来自受信顶层页面,
      // 不能让辅助窗口 / WebView / 子 frame 经隐藏入口触发(codex review)。device-link
      // 走独立鉴权通道,按既有 dual 模式放行。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      if (instructions !== undefined && typeof instructions !== 'string') {
        throwIpcError('INVALID_PARAMS', 'instructions must be a string when provided');
      }
      const sess = maker.getSession(sessionId);
      if (!sess) {
        log.debug('compact-session: session not found, no-op', { sessionId });
        return null;
      }
      if (!sess.capabilities.manualCompact?.supported) {
        // 调用方应先按 capabilities 隐藏入口,这里兜底 no-op。
        log.debug('compact-session: agent does not support manual compact, no-op', {
          sessionId,
          agentKind: sess.agentKind,
        });
        return null;
      }
      return sess.compactSession(instructions);
    },
  );

  /**
   * 会话树是历史浏览入口，不能要求用户先发一条消息把旧 Pi 会话唤醒。
   * 这里按持久化元数据恢复同一原生 session；Maker.createSession 自带 per-id singleflight。
   */
  async function getOrResumeSessionTreeSession(sessionId: string) {
    const live = maker.getSession(sessionId);
    if (live) return live;
    const meta = await maker.getSessionMeta(sessionId).catch(() => null);
    if (!meta || meta.agentKind !== 'pi') return null;
    const db = getDbClient().drizzle;
    const [row] = await db
      .select({
        providerId: sessions.providerId,
        effort: sessions.effort,
        fastMode: sessions.fastMode,
        permissionMode: sessions.permissionMode,
        remoteHostId: sessions.remoteHostId,
        orcaRole: sessions.orcaRole,
        status: sessions.status,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row) return null;
    // 轮 40-w3 MEDIUM:会话树是历史浏览入口, lazy resume 会**复活**会话
    // (重建 desktop 内存 session + 远端 daemon session)。已归档/软删除的
    // 会话必须保持死态 —— 只允许 active 会话被懒恢复, 否则「查看会话树」
    // 这个只读动作会让产品持久态(归档/删除)与运行态(活跃进程)分叉。
    if (row.status !== 'active') {
      log.debug('session-tree: skip lazy resume for non-active session', {
        sessionId,
        status: row.status,
      });
      return null;
    }
    const createOpts = buildCreateOptsWithStderr({
      id: sessionId,
      agentKind: 'pi',
      workingDir: meta.workDir,
      model: meta.model,
      // providerId=null 是显式的 Cindy 默认路由；undefined 才允许 Pi 按同名模型
      // 反查原生 BYOM。会话树懒恢复必须原样保留 DB 的三态契约。
      providerId: row.providerId,
      resumeSessionId: meta.sdkSessionId,
      effort: row.effort as CreateOpts['effort'],
      fastMode: (row.fastMode ?? false),
      permissionMode: permissionModeOrAsk(row.permissionMode),
      title: meta.title,
      remoteHostId: row.remoteHostId ?? undefined,
      orcaRole: row.orcaRole as CreateOpts['orcaRole'],
    });
    const workDirReady = await checkWorkDirExists(
      sessionId,
      createOpts.workingDir,
      createOpts.agentKind,
      createOpts.remoteHostId,
    );
    if (!workDirReady) return null;
    await synthesizeOrcaVendorOptionsFromDb(sessionId, createOpts);
    const extraDirs = await readSessionExtraDirsFromDb(sessionId).catch(() => []);
    if (extraDirs.length > 0) Object.assign(createOpts, directoryGrantsForRuntime(extraDirs));
    const writableDirs = await readSessionWritableDirsFromDb(sessionId).catch(() => []);
    if (writableDirs.length > 0) createOpts.writableDirs = writableDirs;
    await ensureRemoteReadyForSessionStart({ createOpts });
    const { session: resumed } = await bootstrapSession(createOpts);
    await markOrcaRoleIfNeeded(resumed.id, createOpts.orcaRole);
    log.info('session-tree: lazily resumed Pi session', {
      sessionId,
      sdkSessionId: meta.sdkSessionId ?? null,
    });
    return resumed;
  }

  ipcMain.handle(MAKER_INVOKE.GET_SESSION_TREE, async (event, sessionId: unknown) => {
    // getOrResumeSessionTreeSession 会 lazy resume(spawn Agent)→ 有副作用。非
    // device-link 本机调用须受信顶层页面(codex review);device-link 独立鉴权,放行。
    if (!isDeviceLinkInvoke()) {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const sess = await getOrResumeSessionTreeSession(sessionId);
    if (!sess || !sess.capabilities.sessionTree?.supported) return null;
    return sess.getSessionTree();
  });

  ipcMain.handle(
    MAKER_INVOKE.NAVIGATE_SESSION_TREE,
    async (event, sessionId: unknown, entryId: unknown, options: unknown) => {
      // 改写原生分支 + SQLite 投影、可触发 summarize Agent turn:非 device-link 本机
      // 调用须受信顶层页面(codex review);device-link 独立鉴权,按既有 dual 模式放行。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || !sessionId || typeof entryId !== 'string' || !entryId) {
        throwIpcError('INVALID_PARAMS', 'sessionId + entryId required');
      }
      const rawOptions = options == null ? {} : options;
      if (typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
        throwIpcError('INVALID_PARAMS', 'options must be an object');
      }
      const parsed = rawOptions as Record<string, unknown>;
      if (parsed.summarize !== undefined && typeof parsed.summarize !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'summarize must be boolean');
      }
      if (
        parsed.customInstructions !== undefined &&
        typeof parsed.customInstructions !== 'string'
      ) {
        throwIpcError('INVALID_PARAMS', 'customInstructions must be string');
      }
      const sess = await getOrResumeSessionTreeSession(sessionId);
      if (!sess || !sess.capabilities.sessionTree?.supported) return null;
      // 整个「原生分支导航 → 捕获 result.messages → session.treeRehydrate 重建 SQLite」窗口
      // 必须与 maker:send 走同一把 per-session 锁(acquireSendToSessionLock)。否则另一窗口 /
      // device-link 在 navigate 捕获 result.messages 之后、rehydrate 之前发一个 turn:Pi 把它
      // 收进活动 JSONL,而 rehydrate 用导航前捕获的旧 result.messages 重建库,这条新 turn 就
      // 在 JSONL 里有、SQLite 里被旧快照覆盖/隐藏(hiddenClientIds 只修复 Renderer 删除广播,
      // 修不了 JSONL 与 DB 的这处分叉,codex review P1)。summarize turn 是 Pi 内部 RPC,不经
      // maker:send IPC,故不与本锁重入。
      const { result, hiddenClientIds, now } = await withSendToSessionLock(sessionId, async () => {
        const result = await sess.navigateSessionTree(entryId, {
          summarize: parsed.summarize === true,
          ...(typeof parsed.customInstructions === 'string'
            ? { customInstructions: parsed.customInstructions }
            : {}),
        });
        const now = Date.now();
        // hiddenClientIds 由重投影事务原子返回:它是隐藏动作发生那一刻的完整可见集。
        const { hiddenClientIds } = await getDbClient().tx('session.treeRehydrate', {
          sessionId,
          now,
          contextTokens: result.contextTokens,
          contextWindow: result.contextWindow,
          messages: result.messages.map((message) => ({
            id: createId(),
            clientId: message.clientId,
            role: message.role,
            content: JSON.stringify(message.content),
            toolUseId: message.toolUseId ?? null,
            agentMeta: message.agentMeta ? JSON.stringify(message.agentMeta) : null,
            agentKind: 'pi',
            createdAt: message.createdAt,
          })),
        });
        return { result, hiddenClientIds, now };
      });
      clearSessionThinkingSnapshots(sessionId);
      resetTurnPersistState(sessionId);

      // 多窗口与 device-link 控制端先清旧投影，再按 DB 真相补当前活动路径。
      if (hiddenClientIds.length > 0) {
        broadcastMessageDeleted({
          sessionId,
          clientId: hiddenClientIds[0],
          clientIds: hiddenClientIds,
        });
      }
      const visibleRows = await getDbClient()
        .drizzle.select()
        .from(messages)
        .where(and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt)))
        .orderBy(messages.createdAt);
      for (const row of visibleRows) broadcastMessageRow(sessionId, messageToCamel(row));
      broadcastSessionPatched(sessionId, {
        clearedAt: null,
        contextTokens: result.contextTokens,
        contextWindow: result.contextWindow,
        updatedAt: new Date(now).toISOString(),
        _count: { messages: visibleRows.length },
      });
      return {
        tree: result.tree,
        draftText: result.draftText,
        cancelled: result.cancelled === true,
      };
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.SET_FAST_MODE,
    async (event, sessionId: unknown, requestedSpeed: unknown) => {
      // 轮 24-I3 HIGH:会话变更型 IPC 统一 sender 校验(对齐 SET_PERMISSION_MODE)。
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || (typeof requestedSpeed !== 'boolean' && requestedSpeed !== 'ultrafast')) {
        throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
      }
      let enabled: boolean | 'ultrafast' = requestedSpeed;
      const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
      const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
      const assertOwnerCurrent = () => {
        assertSharedTaskCurrent();
        if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          throwIpcError(
            'PRECONDITION_FAILED',
            'app session changed during runtime Fast mode update; request dropped',
          );
        }
      };
      const remoteInvoke = isDeviceLinkInvoke();
      const remoteResponse = remoteInvoke ? {} : undefined;
      const persistFastMode = async () => {
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
        await persistSessionFields(sessionId, { fastMode: enabled });
        await updateScheduledPreference(sessionId, { fastMode: enabled });
        if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
      };
      const applyFastMode = async () => {
        const [runtimeStatus] = await getDbClient()
          .drizzle.select({ status: sessions.status })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!runtimeStatus) {
          if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
          return remoteResponse;
        }
        if (runtimeStatus.status !== 'active' && runtimeStatus.status !== 'archived') {
          throwIpcError(
            'PRECONDITION_FAILED',
            'deleted task cannot change runtime Fast mode',
          );
        }
        const userIntent = agentSwitchPending.get(sessionId);
        const fastProfile = (await readSessionRuntimeProfiles(sessionId))?.effective;
        assertOwnerCurrent();
        const subscriptionForbidsFast = !fastProfile?.agentDeviceId && !createSubscriptionFastPolicy(sessionId,
          () => fastProfile?.providerId ?? getSessionProvider(sessionId)).isAllowed();
        if (subscriptionForbidsFast) enabled = false;
        if (enabled === 'ultrafast') {
          const profiles = await readSessionRuntimeProfiles(sessionId);
          const profile = isUserPendingAgentSwitchIntent(userIntent)
            ? { ...userIntent, agentKind: userIntent.targetAgentKind,
                agentDeviceId: userIntent.targetAgentDeviceId === undefined
                  ? profiles?.baseline.agentDeviceId : userIntent.targetAgentDeviceId }
            : profiles?.pendingMutation?.profile ?? profiles?.effective;
          const providers = profile?.agentDeviceId
            ? await readUsableAgentDeviceProviders(profile.agentDeviceId, profile.agentKind, profile.model, profile.providerId ?? null)
            : await getDesktopProviderService().listProviders({
                allowSideEffects: false, catalog: getActiveCatalog(),
              });
          const providerId = profile?.providerId ?? (profile
            ? effectiveSourceIdForModel(providers, null, profile.model, profile.agentKind) : null);
          const model = profile ? findCatalogModel(providers.find(p => p.id === providerId),
            profile.model, profile.agentKind, { exact: true }) : null;
          if (profile?.agentKind !== 'codex' || model?.supportsUltrafastMode !== true) {
            throwIpcError('PRECONDITION_FAILED', 'Ultrafast is unavailable for the selected account and model');
          }
          assertOwnerCurrent();
        }
        if (isUserPendingAgentSwitchIntent(userIntent)) {
          assertOwnerCurrent();
          assertSharedTaskCurrent.admit();
          const result = await stagePendingUserRuntimeAxis(sessionId, userIntent, { fastMode: enabled }, assertOwnerCurrent);
          if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
          return remoteResponse ?? result;
        }
        if (await updateSavedScheduledAxis(sessionId, { fastMode: enabled }, () => {
          assertOwnerCurrent();
          assertSharedTaskCurrent.admit();
        })) {
          if (remoteResponse) markRemoteSettingPersistedInsideHandler(remoteResponse);
          return remoteResponse;
        }
        if (runtimeStatus.status === 'archived') {
          await persistFastMode();
          return remoteResponse;
        }
        const livePatch: SessionRuntimeAxisPatch = { fastMode: enabled };
        const pendingPatch = await resolvePendingRuntimeAxisPatch(sessionId, livePatch);
        const commitFastMode = () => {
          recordUserSessionRuntimeAxisMutation(sessionId, livePatch, pendingPatch);
          // 记下会话 Fast 态:responses-bridge 模型(chatgpt/ 前缀)的 fast 无法经请求体流到 bridge,
          // 由 compat-proxy 路由决策从这里读出、闭包进订阅直连 handler 的 prefs(与 SET_EFFORT 的 effort 同机制)。
          setSessionFastMode(sessionId, enabled);
        };
        const sess = maker.getSession(sessionId);
        if (!sess) {
          await commitRuntimeAxisAfterPersistence({
            persist: persistFastMode,
            commit: commitFastMode,
            assertCanCommit: assertOwnerCurrent,
          });
          log.debug('set-fast-mode: session not found, no-op', { sessionId });
          return remoteResponse;
        }
        // An explicit enable after relaxation must reach the policy wrapper as
        // well as native Claude, otherwise its request suppression stays latched.
        // Custom API connections retain their existing persistence-only path.
        const claudeSubscription = sess.agentKind === 'claude-code' && !fastProfile?.agentDeviceId &&
          supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(
            provider => provider.id === (fastProfile?.providerId ?? getSessionProvider(sessionId)),
          ));
        if (sess.agentKind !== 'codex' && sess.agentKind !== 'pi' && !claudeSubscription) {
          await commitRuntimeAxisAfterPersistence({
            persist: persistFastMode,
            commit: commitFastMode,
            assertCanCommit: assertOwnerCurrent,
          });
          log.debug('set-fast-mode: agent does not implement fast mode, no-op', {
            sessionId,
            agentKind: sess.agentKind,
          });
          return remoteResponse;
        }
        // 同 set-effort:pending 凭证切换期间不触碰仍在跑的旧 turn,持久化走各自 DB 路径。
        if (pendingCredentialSwitchHolder?.has(sessionId)) {
          await commitRuntimeAxisAfterPersistence({
            persist: persistFastMode,
            commit: commitFastMode,
            assertCanCommit: assertOwnerCurrent,
          });
          log.debug('set-fast-mode: skipped live push (pending credential switch)', { sessionId });
          return remoteResponse;
        }
        const previousProfile = (await readSessionRuntimeProfiles(sessionId))?.effective;
        assertOwnerCurrent();
        assertSharedTaskCurrent.admit();
        await sess.setFastMode(enabled);
        enabled = sess.getFastMode() ?? enabled;
        livePatch.fastMode = enabled;
        pendingPatch.fastMode = enabled;
        await commitRuntimeAxisAfterPersistence({
          persist: persistFastMode,
          commit: commitFastMode,
          assertCanCommit: assertOwnerCurrent,
          ...(previousProfile
            ? {
                recoverAfterPersistenceFailure: () =>
                  recoverRemoteRuntimeAxisPersistence(
                    sessionId,
                    previousProfile,
                    { fastMode: enabled },
                    runtimeOwnerEpoch,
                  ),
              }
            : {}),
        });
        return remoteResponse;
      };
      return withSendToSessionLock(sessionId, async () => {
        await assertReviewSettingsUnlocked(sessionId);
        assertOwnerCurrent();
        try {
          return await applyFastMode();
        } finally {
          await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
            log.debug('set-fast-mode runtime projection broadcast failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      });
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.SET_THINKING_ENABLED,
    async (event, sessionId: unknown, enabled: unknown) => {
      if (!isDeviceLinkInvoke()) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string' || typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'sessionId + enabled required');
      }
      const assertSharedTaskCurrent = captureSharedTaskSettingGuard(sessionId);
      await assertReviewSettingsUnlocked(sessionId);
      assertSharedTaskCurrent();
      const sess = maker.getSession(sessionId);
      if (!sess) return;
      assertSharedTaskCurrent.admit();
      await sess.setThinkingEnabled(enabled);
    },
  );

  // 两类目录授权均在同一 session 锁内完成校验、运行时应用与持久化。
  // session 不在 / capability 不支持都 no-op, 不抛错 — 跟 setModel 容错语义一致。
  ipcMain.handle(MAKER_INVOKE.SET_EXTRA_DIRS, async (event, sessionId: unknown, dirs: unknown) => {
    // 轮 24-I3 HIGH:SET_EXTRA_DIRS 会扩展 agent 的文件可见面(任意已存在绝对目录
    // 加入额外可读范围)—— 必须 sender 校验, 否则受污染页面可扩大文件访问。
    const deviceLinkInvoke = isDeviceLinkInvoke();
    if (!deviceLinkInvoke) {
      assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    }
    if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
    if (!Array.isArray(dirs)) throwIpcError('INVALID_PARAMS', 'dirs must be string[]');
    const requested = (dirs as string[]).filter((dir) => typeof dir === 'string' && !isLibraryExtraDirSlot(dir));
    return applyDirectoryGrants('extraDirs', sessionId, requested, {
      remote: deviceLinkInvoke,
      ...(!deviceLinkInvoke ? { senderId: event.sender.id } : {}),
    });
  });

  ipcMain.handle(
    MAKER_INVOKE.SET_WRITABLE_DIRS,
    async (event, sessionId: unknown, dirs: unknown) => {
      const deviceLinkInvoke = isDeviceLinkInvoke();
      if (!deviceLinkInvoke) {
        assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
      }
      if (typeof sessionId !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
      if (!Array.isArray(dirs)) throwIpcError('INVALID_PARAMS', 'dirs must be string[]');
      return applyDirectoryGrants('writableDirs', sessionId, dirs as string[], {
        remote: deviceLinkInvoke,
        ...(!deviceLinkInvoke ? { senderId: event.sender.id } : {}),
      });
    },
  );

  // ── Memory 控制 ────────────────────────────────────────────────────────
  // 透传到 maker.{getAgentMemoryStatus, setAgentMemory, resetAgentMemory},
  // 真实落地在 BaseAgent 子类 (Claude / Codex)。renderer 拿到 status 渲染 toggle,
  // setMemory 后按 result.effective ('immediate' | 'next-session') 决定是否提示
  // "新会话生效"; reset 前必走 confirm dialog (UI 层负责)。
  ipcMain.handle(MAKER_INVOKE.MEMORY_GET, async (_e, agentKind: unknown) => {
    if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
      throwIpcError(
        'INVALID_PARAMS',
        `agentKind required (claude-code | codex | pi), got ${String(agentKind)}`,
      );
    }
    return maker.getAgentMemoryStatus(agentKind);
  });

  ipcMain.handle(MAKER_INVOKE.MEMORY_SET, async (_e, agentKind: unknown, enabled: unknown) => {
    if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
      throwIpcError(
        'INVALID_PARAMS',
        `agentKind required (claude-code | codex | pi), got ${String(agentKind)}`,
      );
    }
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enabled required (boolean)');
    }
    log.info('memory:set', { agentKind, enabled });
    const result = await maker.setAgentMemory(agentKind, enabled);
    // 持久化用户意图: 重启后 runtime-configs.ts 会从 store 读这个值注入 agent。
    // 写盘失败不阻塞 — 当前 session 已经 setMemory 成功, 只是下次重启会回默认。
    let settingsState = readMemorySettingsState();
    try {
      const settingKey = agentKind === 'claude-code' ? 'claudeCode' : agentKind;
      settingsState = writeMemorySetting(settingKey, enabled);
    } catch (err) {
      log.warn('memory:set persistence failed (in-session change still applied)', {
        agentKind,
        enabled,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ...result,
      isCustomized: settingsState.isCustomized,
      customizedKeys: settingsState.customizedKeys,
      defaults: settingsState.defaults,
    };
  });

  ipcMain.handle(MAKER_INVOKE.MEMORY_RESET, async (_e, agentKind: unknown) => {
    if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
      throwIpcError(
        'INVALID_PARAMS',
        `agentKind required (claude-code | codex | pi), got ${String(agentKind)}`,
      );
    }
    log.info('memory:reset', { agentKind });
    return maker.resetAgentMemory(agentKind);
  });

  ipcMain.handle(MAKER_INVOKE.MAKER_MEMORY_SET_ENABLED, async (_e, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enabled required (boolean)');
    }
    const makerMemory = maker.makerMemory;
    if (!makerMemory) {
      throwIpcError('MAKER_MEMORY_NOT_READY', 'maker memory not initialized');
    }
    log.info('maker-memory:set-enabled', { enabled });
    // persist / applyRuntime 拆分:settings 落盘 + manager 状态翻转立即做(新会话
    // 立刻按新值注入);native setMemory 的 live-host RPC 热推放 applyRuntime ——
    // Codex busy 的延迟路径把它挪到所有会话空闲后执行,不 mid-turn 热更正在跑的
    // 任务(review P1 2026-07-23)。
    const wasEnabled = makerMemory.isEnabled();
    let persistedSettings: MemorySettings | null = null;
    return applyMemoryChangeWithCodexRestart({
      persist: async () => {
        // Persist before changing the manager. A failed maker:false write must reject the toggle
        // instead of presenting an opt-out that silently disappears after restart.
        const settingsState = writeMemorySetting('maker', enabled, { preserveDefault: enabled });
        persistedSettings = settingsState.value;
        const result = enabled
          ? await makerMemory.enable({ skipAgentSync: true })
          : await makerMemory.disable();
        // Claude 的原生覆盖立即应用(纯内存,不碰 busy 的 Codex host)——
        // 延迟路径下新建 Claude 会话也要立刻符合最新设置(review P1 2026-07-23)。
        if (enabled) {
          await makerMemory.syncNativeAgentsOff(['claude-code']);
        } else if (!settingsState.value.maker) {
          await maker.setAgentMemory('claude-code', settingsState.value.claudeCode);
        }
        return {
          ...result,
          isCustomized: settingsState.isCustomized,
          customizedKeys: settingsState.customizedKeys,
          defaults: settingsState.defaults,
        };
      },
      applyRuntime: async () => {
        if (enabled) {
          await makerMemory.syncNativeAgentsOff(['codex']);
        } else if (persistedSettings && !persistedSettings.maker) {
          await maker.setAgentMemory('codex', persistedSettings.codex);
        }
        // 开关翻转 ⇒ 重建 codex bridge, 理由与约束见
        // shutdownAgentMcpEnvironmentsBestEffort 文档 (review R1 P2)。
        if (wasEnabled !== enabled) {
          await shutdownAgentMcpEnvironmentsBestEffort('maker-memory toggle');
        }
      },
    });
  });

  // MEMORY_GET_SETTINGS 故意不在这里注册 —— renderer/index.tsx 在 React mount
  // 之前 (远早于 splash 完成) 就会调一次, 所以挂在 bootstrap-electron 的早期
  // registerIpcHandlers() 里, 见那里的注释。
  ipcMain.handle(MAKER_INVOKE.MEMORY_RESET_SETTINGS, async () => {
    // 同 MAKER_MEMORY_SET_ENABLED 的 persist / applyRuntime 拆分。
    const wasMakerEnabled = maker.makerMemory?.isEnabled() ?? false;
    let resetSettings_: MemorySettings | null = null;
    return applyMemoryChangeWithCodexRestart({
      persist: async () => {
        const settings = resetMemorySettings();
        resetSettings_ = settings;
        if (maker.makerMemory) {
          if (settings.maker) {
            await maker.makerMemory.enable({ skipAgentSync: true });
          } else {
            await maker.makerMemory.disable();
          }
        }
        // Claude 立即应用,同 MAKER_MEMORY_SET_ENABLED 的拆分理由。
        if (settings.maker) {
          await maker.makerMemory?.syncNativeAgentsOff(['claude-code']);
        } else {
          await maker.setAgentMemory('claude-code', settings.claudeCode);
        }
        // Pi 的自动记忆以 Cindy Memory 为存储层，不参与“启用 Cindy 时关闭原生记忆”联动；
        // reset 仍要把存活 Pi runtime 的独立开关恢复成默认值。
        if (maker.listAvailableAgents().includes('pi')) {
          await maker.setAgentMemory('pi', settings.pi);
        }
        return memorySettingsWire();
      },
      applyRuntime: async () => {
        if (!resetSettings_) return;
        if (resetSettings_.maker) {
          await maker.makerMemory?.syncNativeAgentsOff(['codex']);
        } else {
          await maker.setAgentMemory('codex', resetSettings_.codex);
        }
        // maker 开关随 reset 翻转时同样要重建 codex bridge — 见
        // shutdownAgentMcpEnvironmentsBestEffort 文档 (review R1 P2)。
        if (wasMakerEnabled !== resetSettings_.maker) {
          await shutdownAgentMcpEnvironmentsBestEffort('memory settings reset');
        }
      },
    });
  });

  ipcMain.handle(MAKER_INVOKE.MAKER_MEMORY_RESET, async () => {
    if (!maker.makerMemory) {
      throwIpcError('MAKER_MEMORY_NOT_READY', 'maker memory not initialized');
    }
    log.info('maker-memory:reset');
    return maker.makerMemory.resetAll();
  });

  // 占位：MetaAgent 入口
  ipcMain.handle(MAKER_INVOKE.RUN, () => {
    throwIpcError('INTERNAL', `${MAKER_INVOKE.RUN} reserved for future MetaAgent feature`);
  });

  // ── Plugin system (Phase 1) ──────────────────────────────────────────────
  registerPluginListHandler(createElectronIpcHandlerRegistry(), {
    getPluginRegistry,
    isBotToolsetAvailable,
    assertBotQuery: (event) => {
      if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event as Parameters<typeof assertTrustedAppRendererEvent>[0]);
    },
  });

  // Read one plugin's enable state by id. Unlike PLUGINS_LIST this does NOT skip
  // hidden (HOSTED_ELSEWHERE) plugins, so a dedicated Settings section (e.g.
  // 「电脑使用」for `browser`) can read its real project-override state.
  ipcMain.handle(
    MAKER_INVOKE.PLUGINS_GET_STATE,
    async (_e, id: unknown, workingDir: unknown, workspaceKind: unknown) => {
      if (typeof id !== 'string') {
        throwIpcError('INVALID_PARAMS', 'id (string) required');
      }
      const wd = typeof workingDir === 'string' ? workingDir : undefined;
      // collab 的 app 托管 dialogue cwd 只读取用户/全局级；显式真实目录仍读取项目覆盖。
      // 这里与 mutation 最终授权共用「dialogue kind + Main 可信路径」判据，device-link
      // 隧道到被控端后也由被控端自己的 dialogue root 解析，Renderer 无需知道或猜 userData。
      const policyWorkingDir =
        id === 'collab' && wd !== undefined
          ? resolveLocalCollabPolicyWorkingDir(
              wd,
              typeof workspaceKind === 'string' ? workspaceKind : null,
              (candidate) =>
                isManagedDialogueWorkspace(candidate),
            )
          : wd;
      const state = await getPluginRegistry().getEnableState(id, policyWorkingDir);
      const acceptedWorkspaceKind =
        id === 'collab' && (workspaceKind === 'project' || workspaceKind === 'dialogue')
          ? workspaceKind
          : undefined;
      // 远端控制端不能只靠 channel 存在判断 dialogue 协同：旧被控端也已有这个 channel，
      // 但它会忽略第三个参数，且最终授权不接受 dialogue。回显被 Main 接受的 kind 作为
      // 同一次只读查询的向后兼容握手；旧端缺字段，新端即可 fail-closed。
      return acceptedWorkspaceKind
        ? { ...state, collabWorkspaceKind: acceptedWorkspaceKind }
        : state;
    },
  );

  ipcMain.handle(MAKER_INVOKE.PLUGINS_SET_ENABLED, async (_e, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'id (string) + enabled (boolean) required');
    }
    const ok = await getPluginRegistry().setEnabled(id, enabled);
    if (!ok) {
      throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
    }
    // Ordinary plugins are user defaults: existing sessions keep their frozen
    // policy and only new sessions observe changes, so no shared environment
    // refresh is needed.
    if (!GLOBAL_PLUGIN_IDS.has(id) && id !== 'browser') {
      return { codexMcpRefreshed: true };
    }
    // Machine-wide tools keep their existing lifecycle. The preference is
    // already durable at this point, so refresh best-effort; a busy turn must
    // keep using the existing bridge and must not turn a successful save into
    // an IPC failure. Renderer surfaces the deferred state explicitly.
    return refreshCodexMcpEnvironment({
      restartCodex: restartCodexAfterAuthModeChange,
      shutdownCodexEnvironment,
      onDeferred: () =>
        deferredCodexRestartHolder?.schedule('Codex Browser capability routing changed'),
      logger: log,
    });
  });

  ipcMain.handle(MAKER_INVOKE.PLUGINS_CLEAR_ENABLED, async (_e, id: unknown) => {
    if (typeof id !== 'string') {
      throwIpcError('INVALID_PARAMS', 'id (string) required');
    }
    const ok = await getPluginRegistry().clearEnabled(id);
    if (!ok) {
      throwIpcError('PERMISSION_DENIED', `Cannot modify essential plugin: ${id}`);
    }
    if (!GLOBAL_PLUGIN_IDS.has(id) && id !== 'browser') {
      return { codexMcpRefreshed: true };
    }
    return refreshCodexMcpEnvironment({
      restartCodex: restartCodexAfterAuthModeChange,
      shutdownCodexEnvironment,
      onDeferred: () =>
        deferredCodexRestartHolder?.schedule('Codex Browser capability routing changed'),
      logger: log,
    });
  });

  registerProjectPluginPolicyHandlers(createElectronIpcHandlerRegistry(), { getPluginRegistry });

  // ── Android automation (Settings →「电脑使用」) ──────────────────────────
  registerAndroidAutomationHandlers(createElectronIpcHandlerRegistry());

  // ── Browser automation (Settings →「电脑使用」) ───────────────────────────
  // Probe local browser detection. Drives the detection status + download
  // guidance UI; only inspects (never launches a browser).
  ipcMain.handle(MAKER_INVOKE.BROWSER_STATUS, async () => {
    try {
      return await getBrowserAvailability();
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
  });

  // Launch the headed automation browser + open a blank tab so the user logs in once.
  ipcMain.handle(MAKER_INVOKE.BROWSER_OPEN_FOR_LOGIN, async () => {
    try {
      await openBrowserForLogin();
      return { launched: true };
    } catch (err) {
      if (isBrowserOpenForLoginError(err)) {
        throwIpcError(err.code, err.code);
      }
      log.warn('browser.openForLogin failed', err);
      throwIpcError('INTERNAL', 'Failed to open the agent browser.');
    }
  });

  // ── Local desktop computer-use (Settings →「电脑使用」) ─────────────────
  // Probe the installed CuaDriver used by the phase-one Computer Use runtime.
  ipcMain.handle(
    MAKER_INVOKE.COMPUTER_STATUS,
    async (
      _event,
      options?: ComputerStatusRequest,
    ) => {
      try {
        return await readComputerStatusForSettings(options, {
          getStatus: getComputerDriverStatus,
          refreshPermissionGuide: refreshComputerPermissionGuideWindow,
        });
      } catch (err) {
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
    },
  );

  ipcMain.handle(MAKER_INVOKE.COMPUTER_INSTALL_DRIVER, async () => {
    try {
      return await installComputerDriver();
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
  });

  ipcMain.handle(MAKER_INVOKE.COMPUTER_GRANT_PERMISSIONS, async (_event, payload?: unknown) => {
    assertTrustedAppRendererEvent(_event);
    const options = parseComputerPermissionGrantRequest(payload);
    if (!options) {
      throwIpcError('INVALID_PARAMS', 'Invalid Computer Use permission request');
    }
    const shouldShowGuide = shouldUseComputerPermissionGuide({
      platform: process.platform,
      showGuide: options.showGuide,
      appBundlePath: getComputerDriverAppBundlePath(),
    });
    try {
      // Permission snapshots are mutable TCC state and cannot be accepted from
      // Renderer. Re-establish the state in Main immediately before guide side
      // effects, bypassing both daemon and probe caches.
      const initialStatus = shouldShowGuide
        ? await getComputerDriverStatus({
            forcePermissionProbe: true,
            freshPermissionProbe: true,
            bypassPermissionProbeCache: true,
          })
        : undefined;
      if (shouldShowGuide) {
        if (!initialStatus) throw new Error('Computer Use permission guide status unavailable');
        if (options.openedPaneUrl) {
          seedOpenedPermissionPane(options.openedPaneUrl);
        }
        await openComputerPermissionPaneForStatus(initialStatus);
        // Phase one keeps CuaDriver as the real permission/runtime identity.
        // The new guide wraps its existing grant flow without introducing a
        // second Computer Use.app entry in macOS privacy settings.
        await pauseComputerDriverPermissionProbe();
        await showComputerPermissionGuideWindow(
          BrowserWindow.fromWebContents(_event.sender),
          initialStatus,
        );
      }
      return await grantComputerDriverPermissions(initialStatus);
    } catch (err) {
      if (shouldShowGuide) closeComputerPermissionGuideWindow();
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
  });

  // 查询型:授权引导弹窗的 CuaDriver 图标。取不到时 renderer 降级用通用图标。
  ipcMain.handle(MAKER_INVOKE.COMPUTER_DRIVER_ICON, async () => {
    return { iconDataUrl: await getComputerDriverAppIcon() };
  });

  ipcMain.handle(MAKER_INVOKE.COMPUTER_PERMISSION_GUIDE_STATUS, async (_event) => {
    const status = getComputerPermissionGuideStatus(_event.sender);
    if (!status) {
      throwIpcError('PRECONDITION_FAILED', 'Computer Use permission guide is not active');
    }
    return status;
  });

  ipcMain.on(
    MAKER_SEND.COMPUTER_PERMISSION_APP_DRAG_START,
    (_event, payload?: { iconDataUrl?: unknown }) => {
      startComputerPermissionAppDrag(_event.sender, payload?.iconDataUrl);
    },
  );

  ipcMain.handle(
    MAKER_INVOKE.COMPUTER_PERMISSION_APP_DRAG_END,
    async (_event, payload?: { didCopy?: unknown }) => {
      return finishComputerPermissionAppDrag(_event.sender, payload?.didCopy);
    },
  );

  // 命令型:取消在途授权流程。幂等,无在途 grant 时 no-op。
  ipcMain.handle(MAKER_INVOKE.COMPUTER_CANCEL_PERMISSION_GRANT, async (_event) => {
    const cancelledFromGuide = isComputerPermissionGuideWebContents(_event.sender);
    if (!cancelledFromGuide) {
      assertTrustedAppRendererEvent(_event);
    }
    cancelComputerDriverPermissionGrant();
    closeComputerPermissionGuideWindow();
    if (cancelledFromGuide) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send(MAKER_PUSH.COMPUTER_PERMISSION_GUIDE_CANCELLED);
        }
      }
    }
    return { cancelled: true };
  });

  // 查询型:失败通过 checkStatus 返回，保留已知版本供页面显示和重试。
  ipcMain.handle(MAKER_INVOKE.COMPUTER_CHECK_UPDATE, async (_event, options?: { force?: boolean }) => {
    try {
      return await checkComputerDriverUpdate(undefined, { force: options?.force === true });
    } catch (err) {
      throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
    }
  });

  // 更新执行:in-flight 托管在 main,设置窗口关闭安装照常跑完;重开面板
  // 再调用会 join 同一个安装 Promise,不会重复安装。下载进度经广播推给
  // 所有窗口(join 的调用方天然共享同一份进度流)。
  ipcMain.handle(
    MAKER_INVOKE.COMPUTER_UPDATE_DRIVER,
    async (_event, opts?: { joinOnly?: boolean }) => {
      try {
        return await updateComputerDriver(
          (progress) => {
            for (const win of BrowserWindow.getAllWindows()) {
              if (!win.isDestroyed()) {
                win.webContents.send('computer-driver-update-progress', progress);
              }
            }
          },
          { joinOnly: opts?.joinOnly === true },
        );
      } catch (err) {
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
    },
  );

  // ── Plugin hub (Phase 2) ──────────────────────────────────────────────────

  log.info('maker:* IPC handlers registered');
}

const generatedImageDelivery = createGeneratedImageDelivery({
  invoke: remoteBackgroundInvoke,
  liveSharedTaskTarget,
  resolveSharedOwnerTarget: async (ownerRoute) => resolveRemoteAgentTarget(ownerRoute),
  authorizeSharedTaskHistory: async (sessionId, ownerRoute) => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new Error('REMOTE_SOURCE_REQUIRED');
    const [session] = await snapshot.client.drizzle.select({ model: sessions.model })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('SCOPE_CHANGED');
    if (!session) throw new Error('REMOTE_SOURCE_REQUIRED');
    const authorized = await authorizeSharedTaskHistory(ownerRoute, sessionId, 'codex', session.model);
    if (getCurrentDbClientSnapshot() !== snapshot) throw new Error('SCOPE_CHANGED');
    // Pin legacy O as well, so a later direct assignment cannot move an old image's source.
    return resolveRemoteAgentTarget(authorized.target);
  },
  publish: (sessionId, event, persistId, resolvedContent) => {
    broadcastToAllWindows(MAKER_PUSH.EVENT, { sessionId, event, persistId, resolvedContent }, captureDataOwnerBroadcastScope());
  },
  readSource: async (_sessionId, image, session) => {
    if (image.pathOrigin === 'remote-agent') throw new Error('REMOTE_SOURCE_REQUIRED');
    if (session.remoteHostId) {
      if (!image.path || !session.workingDir) throw new Error('REMOTE_SOURCE_REQUIRED');
      const result = await materializeSshRemoteMedia({ remoteHostId: session.remoteHostId, workdir: session.workingDir },
        `xdt-file://?path=${encodeURIComponent(image.path)}`, undefined, { maxBytes: MAX_GENERATED_IMAGE_BYTES });
      if (!result.ok) throw new Error('REMOTE_SOURCE_REQUIRED');
      return readGeneratedImageFile(result.cachePath);
    }
    const managed = image.url?.startsWith('cindy-media://') ? resolveCindyMediaUrl(image.url)
      : image.url?.startsWith('xdt-image://') ? imageCacheStore.resolveSafe(image.url) : undefined;
    if (managed) {
      try { return await readGeneratedImageFile(managed.absPath); }
      catch (error) { if (!image.path) throw error; }
    }
    const source = image.path;
    if (!source) throw new Error('MEDIA_SOURCE_MISSING');
    return readGeneratedImageFile(source);
  },
});
setGeneratedImageRecovery((sessionId) => generatedImageDelivery.recover(sessionId), () => generatedImageDelivery.reconcile());

async function broadcastCodexImageAsToolResult(sessionId: string, event: AgentEvent): Promise<void> {
  try { await generatedImageDelivery.deliver(sessionId, event); }
  catch { log.warn('Codex generated image delivery could not be persisted', { sessionId }); }
}

function broadcastSyntheticToolEvent(
  sessionId: string,
  event: AgentEvent & { type: 'tool_use' | 'tool_result' | 'tool_result_full' },
): void {
  const prepared = prepareSyntheticToolEventForBroadcast(
    sessionId,
    { type: event.type, data: event.data },
    (event.agentMeta as AgentMeta | null | undefined) ?? null,
  );
  broadcastToAllWindows(MAKER_PUSH.EVENT, {
    sessionId,
    event,
    persistId: prepared.persistId,
    resolvedContent: prepared.resolvedContent,
  });
}


/**
 * 用户在 session 跑到一半把工作目录删了 / 重命名了，之后继续 send 会让 SDK 在
 * spawn cwd 时炸出乱七八糟的 ENOENT，banner 上是裸错误栈很难看。这里负责本地
 * workdir probe；如果传入 live session，可以额外广播兼容 error event。SEND 调用方
 * 负责在 dispatch 前返回 host-send failure，让队列和气泡按未派发状态回滚。
 *
 * agentSource 为了让 reducer / 事件类型对齐，老 session 没法准确知道 source 时
 * 走 'claude-code' 兜底；banner 不在乎 source，只显示 message。
 */
const checkWorkDirExists = createWorkingDirectoryPreflight({
  workingDirectoryRecovery,
  statWorkingDirectory,
  readBoundWorkingDir: async (sessionId) => {
    const liveWorkingDir = getMakerIfReady()?.getSession(sessionId)?.workDir || null;
    const persistedWorkingDir = await readSessionWorkingDirFromDb(sessionId).catch(() => null);
    return [liveWorkingDir, persistedWorkingDir];
  },
  getUserDataPath: () => app.getPath('userData'),
  isCindyMakeWorktreePath: isCindyMakeManagedWorktreePath,
  assertCindyMakeWorkspace,
  getManagedWorktreeBasePath,
  getManagedWorktreeReadinessForSession,
  findSimilarDirOnDisk,
  listActiveSessions: () => getMaker().listActiveSessions(),
  emitWorkDirMissingError,
  workdirLog,
  log,
});
/**
 * ENOENT 兜底:扫一下 parent 目录,找一个 trim/大小写 后等于目标 basename 的真实条目。
 * 命中的最典型场景是 macOS Finder 里目录名末尾带了不可见空格,而 sessions.ts 写库时
 * 做了 .trim() 把空格砍了 —— DB 里存的路径在磁盘上不存在,但同名带空格的目录是存在的。
 * 普通诊断失败返回 null；文件系统不可用交给 recovery 的统一 fallback。
 */
async function findSimilarDirOnDisk(workingDir: string): Promise<string | null> {
  return findSimilarWorkingDirectory(workingDir).catch((error) => {
    if (isUnavailableFilesystemError(error)) throw error;
    return null;
  });
}

function emitWorkDirMissingError(
  sessionId: string,
  workingDir: string,
  agentSource: AgentKind,
  reason: 'not-exist' | 'not-dir',
  similarPath?: string | null,
): void {
  const base =
    reason === 'not-dir'
      ? `工作目录已不是文件夹, 无法继续: ${workingDir}`
      : `工作目录已不存在, 无法继续: ${workingDir}`;
  // JSON.stringify 把路径用引号包起来,末尾空格 / 不可见字符在引号里肉眼可见。
  const hint = similarPath
    ? ` — 注意: 磁盘上有同名但不完全一致的目录 ${JSON.stringify(similarPath)} (可能末尾带空格或大小写不同),建议在 Finder 重命名后重新选择目录。`
    : '';
  const message = base + hint;
  log.warn('send aborted: workdir missing', {
    sessionId,
    workingDir,
    reason,
    similarPath: similarPath ?? undefined,
  });
  broadcastToAllWindows(MAKER_PUSH.EVENT, {
    sessionId,
    event: { type: 'error', data: { message }, source: agentSource } satisfies AgentEvent,
  });
}

function redactEventForRenderer(event: AgentEvent): AgentEvent {
  // These are main/maker-core lifecycle fields, not renderer data. Keep them on the main-side
  // event used for bookkeeping but never expose them through the raw renderer channel.
  const rendererEvent = { ...event };
  delete rendererEvent.turnAttemptToken;
  delete rendererEvent.backgroundTurnStartedAt;
  delete rendererEvent.sessionTurnGeneration;
  delete rendererEvent.sessionInstanceId;
  delete rendererEvent.runtimeRecovery;
  if (!event.data || typeof event.data !== 'object') return rendererEvent;

  const data = event.data as Record<string, unknown>;
  const safeData = { ...data };
  let changed = false;
  if ('processMedia' in safeData) {
    delete safeData.processMedia;
    changed = true;
  }
  if (
    typeof safeData.toolName === 'string' &&
    Object.prototype.hasOwnProperty.call(safeData, 'input')
  ) {
    const redactedInput = redactToolInputForUntrustedBoundary(safeData.toolName, safeData.input);
    if (redactedInput !== safeData.input) {
      safeData.input = redactedInput;
      changed = true;
    }
  }
  // Main consumes this Cindy-owned durable projection marker before the event
  // crosses renderer/device-link boundaries. Live task-card payloads therefore
  // keep their existing wire shape and older mobile clients need no upgrade.
  if (event.type === 'agent_task_update') {
    for (const key of [
      'subagentObservation',
      'subagentParentContext',
      'returnedResult',
      'returnedResultEmpty',
      'returnedResultTruncated',
    ]) {
      if (!(key in safeData)) continue;
      delete safeData[key];
      changed = true;
    }
  }
  for (const key of ['message', 'sdkError'] as const) {
    if (typeof safeData[key] === 'string') {
      const redacted = redactSensitiveText(safeData[key]);
      if (redacted !== safeData[key]) {
        safeData[key] = redacted;
        changed = true;
      }
    }
  }

  if (event.type === 'done' && safeData.raw && typeof safeData.raw === 'object') {
    const raw = { ...(safeData.raw as Record<string, unknown>) };
    if (raw.error && typeof raw.error === 'object') {
      const error = { ...(raw.error as Record<string, unknown>) };
      for (const key of ['message', 'detail', 'sdkError', 'additionalDetails'] as const) {
        if (typeof error[key] === 'string') {
          const redacted = redactSensitiveText(error[key]);
          if (redacted !== error[key]) {
            error[key] = redacted;
            changed = true;
          }
        }
      }
      raw.error = error;
    }
    safeData.raw = raw;
  }

  return changed ? ({ ...rendererEvent, data: safeData } as AgentEvent) : rendererEvent;
}

function broadcastToAllWindows(
  channel: string,
  payload: unknown,
  ownerScope?: ReturnType<typeof captureDataOwnerBroadcastScope>,
): void {
  if (ownerScope && !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
  const ownerStamp = ownerScope ? ownerScope.ownerStamp : getActiveDataOwnerPushStamp();
  if (
    channel === MAKER_PUSH.ORCA_WORKER_CHANGED &&
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { leadSessionId?: unknown }).leadSessionId === 'string'
  ) {
    invalidateWorkersByLeadSingleFlight((payload as { leadSessionId: string }).leadSessionId);
  }
  // device-link 被控端旁路:命中转发白名单且存在控制链路时,把事件转发给控制端
  // (无 link 时 O(1) no-op,不进 maker-core 热路径成本)
  // 旁路永远不能反向阻断本机生命周期。owner boundary 切换期间远端链路
  // 可能暂不可用；如果异常冒泡，Session 的 status/terminal listener 会在
  // 清理前中止，最终留下 tracker busy + 死进程，所有后续消息永久排队。
  try {
    if (ownerStamp === undefined) tapWindowBroadcast(channel, payload);
    else tapWindowBroadcast(channel, payload, ownerStamp);
  } catch (err) {
    log.warn('device-link broadcast tap failed; keeping local broadcast alive', {
      channel,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (ownerStamp === undefined) win.webContents.send(channel, payload);
      else win.webContents.send(channel, payload, ownerStamp);
    } catch (e) {
      log.warn(`broadcast to window failed: ${String(e)}`);
    }
  }
}

/**
 * device-link:被控端「当前 New Maker 草稿」任意变化(newMakerDraft 选中态 / providerModelMemory
 * 列表态)→ 把 per-vendor 解析结果(含 providerModelMemory 全量)转发给订阅的控制端,刷新远程草稿
 * 显示镜像。只走 tap(转发控制端),**不** webContents.send 本地窗口 —— 被控端是真相、不自镜像。
 * 无控制者订阅时 tap 近似 no-op(O(1))。SYNC_NEW_MAKER_DRAFT / SYNC_PROVIDER_MODEL_MEMORY 共用。
 *
 * 合并(coalesce):一次用户动作可能同时改 newMakerDraft 与 providerModelMemory,两个 SYNC handler
 * 各调一次本函数 → 用 setTimeout(0) 把同一突发内的多次调用并成一次 fan-out(全量快照幂等,延迟一个
 * 计时 tick 对低频草稿变更无感),避免重复转发整张快照。
 */
let draftChangedScheduled = false;
function broadcastNewMakerDraftChanged(): void {
  if (draftChangedScheduled) return;
  draftChangedScheduled = true;
  setTimeout(() => {
    draftChangedScheduled = false;
    tapWindowBroadcast(MAKER_PUSH.NEW_MAKER_DRAFT_CHANGED, getRemoteNewMakerDefaultsByVendor());
  }, 0);
}
