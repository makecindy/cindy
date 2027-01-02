import { desktopCatalogContext } from '../model-groups/catalogDesktop.js';
import { describeModelCatalog } from '../model-groups/modelCatalog.js';
import { dialogueWorkspaceRoots } from '../localDb/dialogueWorkspace.js';
import { admitOrcaSavedTeamsTask, createOrcaSavedTeamsToolPort, createSavedTeamWorkerPlacementReader } from '../maker-ipc/orcaSavedTeamsTools.js';
import { getDesktopOrcaSavedTeamsService, supportsDesktopOrcaSavedTeamsTools } from '../maker-ipc/orcaSavedTeamsIpc.desktop.js';
import { getActiveTeamByLead, listWorkersByLead, orcaTeamRosterNotes } from '../localDb/orcaTeamStore.js';
import { captureFeishuPlanOwner } from '../scheduler-host/feishuDelivery.js';
import {
  captureCindyGroupPlanOwner,
  resolveActiveCompanionBotIdForSession,
} from '../scheduler-host/cindyGroupDelivery.js';
import { hasScheduledCardDelivery, runFeishuCard } from '../im/feishu/personalCards.js';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import { createProjectToolCallbacks, type ProjectToolPorts } from './projectToolCallbacks.js';
import { resolveAutomaticProjectIcon } from '../projectAutomaticIcon.desktop.js';
import { readSubscriptionSessionAccount, readSubscriptionUsage } from '../subscription-accounts/runtime.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../shared/subscriptionAccounts.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { getSessionRuntimeControlSnapshot } from '../maker-ipc/sessionRuntimeControl.js';
import { listPluginEngineViews, listPluginEngineViewsForAdmission, pluginEngineDescriptors } from '../maker-ipc/pluginEnginesIpc.js';
import { isDisallowedPluginEngineDeviceId } from '../maker-ipc/pluginEngineSessionAdmission.js';
import { readDeviceProviderCatalog } from '../remote-agent/controller/deviceCatalog.js';
import { readRemotePluginEngines } from '../remote-agent/controller/deviceCatalog.desktop.js';
import { readSessionQuota } from './sessionQuota.js';
import { createSessionToolCatalogExecutor } from '../maker-ipc/sessionToolCatalog.js';
import { updateProjectInfo } from '../localDb/ipc/projectAliases.js';
import { deviceName } from '../device-link/deviceName';
import { randomUUID } from 'node:crypto';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { gateBuiltinMcpProviders } from './provider-gate.js';
import { isFrozenMcpServerAllowed } from './codexBuiltinToolPolicy.js';
import { createIMessageMcpServer } from './imessageMcpServer';
import { resolveIMessageLaneScope } from '../im/imessage/laneScope';
import { createDiscordMcpServer } from './discordMcpServer';
import { DiscordOperationError } from '@cindy/im';
import { createTerminalToolExecutor } from '../terminal/terminalToolAccess.js';
import { createFileToolExecutor } from '../cindy-brain/fileToolAccess.js';
import { getActiveOwnerPluginSkillProjection, getGhostFsSlot, getGhostStorageService } from '../cindy-brain/index.js';
import { createStorageToolExecutor } from '../cindy-brain/storageToolAccess.js';
import { getDesktopHostTerminalService } from '../terminal/terminalService.desktop.js';
import { getDefaultShellPref } from '../terminal/terminalPrefsStore.js';
import { findGhostForInstanceId, getPendingGhostCallSessionIds, ghostEventSourceCandidates, getGhostManager, getGhostNodeRuntimeBroker, getGhostRuntimeStates, isGhostAvailableForActiveSession, loadGhostFirstPartyFactsForGhost } from '../cindy-brain/index.js';
import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';
import { isOfficialSlackPluginActiveForWorkdir } from '../cindy-brain/ghostTrustedPublicSlackTarget.js';
import { searchGhostRuntimeMemories } from '../cindy-brain/index.js';
import { getPiKernelManager } from '../agent-binaries/index.js';
import { PiKernelError } from '../agent-binaries/pi-kernel-manager.js';
import { manageAppSettings } from '../app-settings/sections.js';
import { importThemePackageFromTask } from '../local-themes/agent.js';
import { manageAppModels } from '../app-settings/models.js';
import { runProviderReadRequest } from './providerReadTools.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { createDesktopHostDevicesReader, isHostDevicesSessionBlocked, type HostDeviceDirectorySnapshot } from './historyDevices.js';
import { setRemotePluginCallerGuard } from '../device-link/remotePluginCallService.js';
import { runProviderSharingRequest } from './providerSharingTools.js';
import { runProviderSettingsRequest } from './providerSettingsTools.js';
import { handleProviderManagementRequest } from '../provider-group/management.js';
import { providerGroupReshare } from '../provider-group/reshareRuntime.js';
import { executeProviderShareManagementCommand, readReceivedProviderShareQuota } from '../device-link/providerShareRuntime.js';
import { findReceivedShare, providerShareAccessEpoch } from '../device-link/providerShareGuest.js';
import { createProviderGroupCommandDeps, executeProviderGroupCommand } from '../provider-group/ipc.js';
import { invokeProviderManagement } from '../provider-group/managementClient.js';
import { getSelfDeviceId, remoteInvoke } from '../device-link/index.js';
import { desktopWolService } from '../device-link/wolService.desktop.js';
import { classifyOrigin } from '../input-handoff/originPolicy.js';
import { inspectAppDefaultModel, changeAppDefaultModel } from '../maker-ipc/appDefaultModelControl.js';
import { hostname } from 'node:os';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { listMachines, type MachineDirectoryDeps } from '../machines/directory.js';
import { readLocalMachineStatus } from '../machines/localStatus.js';
import { SSH_STATUS_COMMAND } from '../machines/sshStatus.js';
import { callGithubHelper } from '../git-context/githubToolRouting';
import { GITHUB_READ_CHANNEL } from '../../shared/githubReadInvoke.js';
import { getDeviceId } from '../authManager.js';
import { movedTaskRejection } from '../task-migration/moveFence.js';
import { readDeviceLinkSettings, readLastKnownDeviceNames } from '../device-link/settings-store.desktop.js';
import { aiVirtualDisplay } from '../ai-virtual-display/index.js';
import { setTaskActionLeaseTransport } from '../maker-ipc/remoteTaskActionReceipt.js';
import { createBotDmThreadToolCallbacks } from '../localDb/botDmThreadToolCore.js';
import { createBotPermissionSync } from '../maker-ipc/botPermissionSyncCore.js';
import { getMakerIfReady } from '../maker-host/index.js';
import { readEffectiveBotPrimaryRoute } from '../maker-host/bot-model-chain-settings-store.js';
import { broadcastMessageRow } from '../localDb/ipc/messages.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { isHostClientMode } from '../host-client-mode.js';
import { buildHistorySessionDeepLink } from '../deepLink.js';
import { activeCompanionCloud } from '../companion-cloud/runtime.js';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { executeTaskTags } from '../localDb/ipc/taskTags.js';
import { getPluginMarketService } from '../plugin-market/service.js';
import { resolveHelperSurface } from './helperSurface.js';
import { readSessionSenderMessageAnchor } from '../maker-ipc/senderMessageAnchor.js';
import { createProject } from './createProject.js';
import { createMoveSession } from './moveSession.js';
import { createTaskWorktreeHost } from './createTaskWorktree.js';
import { createHibernateTaskWorktreeHost } from './hibernateTaskWorktree.js';
import { createDedicatedScheduleSessionProvisioner } from '../maker-ipc/dedicatedScheduleSession.js';
import { readRecycleRecord } from '../worktree/recycleJournal.js';
import { WorktreeManager } from '../worktree/index.js';
import { handoffSourceResolvers } from '../maker-ipc/handoffSourceResolvers.js';
import { broadcastSessionCreated } from '../im/shared/sessionBroadcast.js';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';
import { sessionImportCallbacks } from '../session-import/agentTools.js';
import { createDesktopSessionShareCallbacks } from '../session-share/sessionShareTools.desktop.js';
import { renameProject, removeProject, readCurrentSessionProject } from './projectManagement.js';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { botProfileDir } from '../maker-ipc/botProfileFolder.js';
import { previewWorkspaceMove, requestWorkspaceMove, workspaceMoveStatus, cancelWorkspaceMove } from '../workspace-migration/service.js';
import type { createBotCapabilityService } from '../maker-ipc/botCapabilityService.js';
import { join as pathJoin } from 'node:path';
import { homedir } from 'node:os';
import { app } from 'electron';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';

import {
  createLiziMcpProviders,
  createSendToSessionCreateBreaker,
  createSendToSessionCreateDeduplicator,
  isProviderSettingsWrite,
  resolveLiziMcpSessionContext,
  setSessionPathAuthorizer,
  type LiziMcpProvider,
  type LiziMcpSessionContext,
  type LspServerPool,
  type XdtHelperMcpDeps,
  type SshHostSnapshotLike,
} from '@cindy/mcps';
import type { OrcaMcpDeps } from '@cindy/mcps';
import type { Schedule } from '@cindy/maker-scheduler';
import { createCindyGhostsMcpServer } from 'cindy-tools';
import type { MakerMemoryManager } from '@cindy/maker-core';
import {
  authorizeDesktopSessionPath,
  getCindyGhostsMcpDeps,
  type GhostGrantLiveSessionState,
  type CindyGhostsHostDeps,
} from './ghost.desktop.js';
import { createGroupHistoryMcpServer } from './groupHistoryMcpServer.js';
import { readGroupHistoryImage } from '../im/shared/groupHistoryImages.desktop.js';
import {
  createImOutboundCallerAuthorizer,
  createImOutboundMcpServer,
  IM_OUTBOUND_CAPABILITY,
} from './imOutboundMcpServer.js';
import { feishuOutboundPlacementOf } from './feishuOutboundPlacementCore.js';
import { createDesktopImOutboundAdapter } from './imOutboundAdapters.desktop.js';
import { readDesktopPeerInbox } from '../peer-inbox/peerInbox.desktop.js';
import { createPeerOutbound } from '../peer-inbox/peerInboxOutboundCore.js';
import { compressInlineImage } from './inlineImageCompressor.js';
import { createTelegramBotMcpServer } from './telegramBotMcpServer.js';
import { renderHtmlToPdf } from '../doc-tools/htmlPdfRenderer.js';
import { renderHtmlScreenshot } from '../doc-tools/htmlScreenshotRenderer.js';
import { writeDocsOutput } from '../doc-tools/docsOutputWriter.js';
import { readXlsxSheet } from '../doc-tools/readSheetProcess.js';
import { inspectPdf } from '../doc-tools/pdfInspector.js';
import { getAndroidMcpDeps } from './android.js';
import { getBrowserMcpDeps } from './browser.desktop.js';
import { getComputerMcpDeps } from './computer.desktop.js';
import { discordIm, feishuIm, wechatIm } from '../im';
import { directDeliveryFile, prepareDirectDelivery } from '../im/imessage/directDelivery';
import { getBotFeishuTransport, getBotIMessageDirectTarget, getBotIMessageLaneTarget } from '../im/shared/botImConnectionRuntime';
import { createFeishuTransportResolver } from './feishuTransportRouting';
import { readChannelToolScope, readFeishuReplyFileScope } from '../im/shared/channelToolScope';
import { hasImChannelVendorOptions } from '../../shared/botImConnection.js';
import { sendFeishuSessionNotification } from '../im/feishu/notificationOrigin';
import { getRemoteFileBrowser } from '../file-browser/remote-deps.js';
import { slackShareJournal } from '../hook-control/slackShareReceipt.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { getSlackToolBridge } from '../hook-control/slackToolBridge.js';
import { createLogger, getCurrentMainLogPath, getLogDir, getLogStreamHealth } from '../logger.js';
import { readHostMainLogTail, readPluginRuntimeDiagnostics } from '../diagnostics/hostDiagnosticsCore.js';
import { createAgentAppUpdateCallbacks } from '../agent-app-update/index.js';
import { getScheduler } from '../scheduler-host/index.desktop.js';
import { getScheduleWebhookHost, scheduleWebhookReceiver } from '../scheduler-host/webhook/runtime.js';
import { installHookScript, stabilizeHookCommand } from '../scheduler-host/hook-script-generator.js';
import { assertPreRunHookCommandSyntax } from '../scheduler-host/pre-run-hook.js';
import { searchSessionsWithBotScope } from '../maker-host/session-search.js';
import { readLspModeSettings } from '../maker-host/lsp-mode-store.js';
import {
  tryGetBotDirectMessageService,
  tryGetBotGroupChatService,
  tryGetOrcaCollabService,
  readLocalTaskQueuePaused,
  getHandoffProvisioningService,
  captureRemotePluginTaskOpener,
  isSessionInTurn,
  listActiveHandoffSessionIds,
  getTaskActionInputState,
  getSessionInputProvenance,
  isActiveInputAccountScoped,
  getTaskActionSession,
  resolveSessionRuntimeRoute,
  confirmTaskAction,
  requestMcpSetupForSession,
  requestPhoneDiagnosticLogs,
  enqueueSchedulerPrompt,
  awaitSchedulerQueueSnapshotPersistence,
  ensureGoalInputReady,
  isGoalInputBlocked,
  isSessionTurnPendingCompletion,
  onSessionDispatchIdle,
} from '../maker-ipc/register.js';
import { onQuit } from '../lifecycle.js';
import { createBackgroundCommandService, type BackgroundCommandService } from '../maker-host/background-commands.js';
import { inlineDeliveryId } from '../maker-host/backgroundCommandReceipts.js';
import { createBackgroundCommandRetirement } from '../maker-host/background-command-retirement.js';
import { createBotProfile } from '../localDb/ipc/bots.js';
import { readTeammateDirectory } from '../localDb/teammateDirectory.js';
import { readDesktopHistoryAttachment } from './historyAttachment.desktop.js';
import { submitGithubIssueForSession } from '../github-issue/index.js';
import {
  isDbClientNotReadyError,
  getDbClient,
  tryGetDbClient,
  getCurrentDbClientSnapshot,
} from '../localDb/client/current.js';
import {
  listBotSkillsForSession,
  saveBotSkillForSession,
} from '../maker-ipc/botSkillService.js';
import { beginTeammateTaskCreation } from '../maker-ipc/teammateRefusalReceipt.js';
import { captureBotCreatedTaskResponsibility } from '../maker-ipc/botTaskCreation.js';
import { runBotProjectsTool } from '../maker-ipc/botLinkedProjects.js';
import { createTaskDigestReader } from './taskDigest.js';
import { createDesktopTaskDigestDeps } from './taskDigestHost.js';
import { createDispatchedTasksReader } from './dispatchedTasksHost.js';
import { createCanonicalSessionActivityBatchReader } from '../maker-ipc/sessionActivityProjection.js';
import { createTaskToolCallAuthorizer } from '../maker-ipc/taskToolCallAuthorizer.js';
import { archiveSessionsSafely, isTaskBusyForArchive } from '../task-management/service.js';
import { createHistoryToolCallbacks } from './historyToolCallbacks.js';
import { authorizePluginHostToolCall, getPluginHostToolCaller, hostServiceCatalog, setHostToolProviders } from './hostToolCaller.js';
import { createHostServiceToolExecutor } from '../cindy-brain/hostServiceCatalog.js';
import { createDesktopTaskActionAuthorizer } from '../maker-ipc/taskActionHost.js';
import { forkTaskAtMessage } from '../maker-ipc/fork.js';
import { commitTaskRewind } from '../maker-ipc/rewind.js';
import { parseBlobUrl, readFile as readAvatarBlob, resolveSafe as resolveMediaSafe } from '../cindy-media/blobStore.desktop.js';
import { directAttachmentTargetResolver, summarizeDirectGroupAttachments } from '../maker-ipc/chatServerGroupAttachmentsCore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { authorizeGroupAvatar, authorizeGroupTool, readGroupToolSource, reportGroupTaskCreated } from '../maker-ipc/botGroupToolAuthorization.js';
import { parseSessionCreatedBy, resolveDispatchGroupOrigin } from '../../shared/sessionOrigin.js';
import { createGroupChatToolCallbacks } from './groupChatToolCallbacks.js';
import { groupReplyFollowPort } from '../maker-ipc/groupReplyFollows.desktop.js';
import { createSharedTaskTools, type SharedTaskCallerAccess } from './sharedTaskTools.js';
import { createSharedTaskProgressReader } from './sharedTaskProgress.js';
import { createSharedTaskDelivery } from './sharedTaskDelivery.js';
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
  captureTaskActionGuard,
  isTaskActionAdmittedByReceiptRoute,
  TaskActionAuthorizationError,
  taskActionRevocationCode,
} from '../maker-ipc/taskActionAuthorization.js';
import {
  getSessionRowSnapshot,
  getSessionRowSnapshotStrict,
  autoRenameSessionTitleInDb,
  patchSessionMetaInDb,
  renameSessionTitlesInDb,
  setSessionsStatusInDb,
  setSessionsSnoozeInDb,
} from '../localDb/ipc/sessions.js';
import { getInputHandoffService } from '../input-handoff/service.js';
import { isInputHandoffDisabledForSession } from '../input-handoff/botPolicy.js';
import { readHandoffPicture } from '../input-handoff/pictureRef.js';
import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import type { PluginRegistry } from '../maker-host/plugins/plugin-registry.js';
import { BUILTIN_LIZI_MCP_IDS } from '../maker-host/plugins/builtin-plugins.js';
import {
  type ChatHistoryReaderDeps,
} from './remoteChatHistory.js';
import { selectVisiblePluginSessionStatusIds } from '../localDb/sessionVisibility.js';
import { SESSION_STATUS_PROJECTION } from '../../shared/pluginObserve.js';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema.js';
import { readInputDeliveryReceipts } from '../localDb/agentInputQueueSnapshots.js';
import { createSchedulerRemoteDeps } from './schedulerDevices.js';
import { withScheduleReplyOrigin } from '../scheduler-host/replyOrigin';
import { channelReplyRequestFor } from '../maker-ipc/channelTurnSignal';
import { captureSessionAgentRequest } from '../maker-ipc/register';
import { verifiedReplyInput } from '../im/shared/replyInput';
import { withRemotePluginTaskCreation } from '../maker-ipc/remotePluginTaskReturn.js';
import { createRemoteSessionHandoff, type ReplyAccessBlock, type TaskMovedTo } from './sessionHandoffRemote.js';
import { probeInheritedRemoteAcpCreation } from '../maker-ipc/remoteSessionCreation.js';
import { createRemoteSessionControl } from './sessionControlRemote.js';
import { createRemoteHostDiagnostics } from './hostDiagnosticsRemote.js';
import { runSubscriptionUsageRequest } from './subscriptionUsageRemote.js';
import { isSessionProjectMutedSync } from '../projectNotificationMuteStore.js';
import { createDesktopCompleteSessionsHandler, createDesktopOpenSessionHandler } from './sessionInboxControl.desktop.js';
import { createRemoteSessionsPatcher, createRemoteSessionsSnoozeSetter, createRemoteSessionsStatusSetter, remoteSessionMutationFailure } from './sessionStatusRemote.js';
import { DeviceLinkError, DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';
import { createAiVirtualDisplayToolCallbacks } from './aiVirtualDisplayCallbacks.js';
import { createDesktopTeammateManagementCallbacks } from './teammateManagement.js';

import { readSessionDelegationDepth } from '../maker-ipc/sessionDelegationDepthCore.js';
import { readAgentResourceSettings } from '../maker-host/agent-resource-settings-store.js';

let desktopSendToSessionCreateDeduplicator: ReturnType<typeof createSendToSessionCreateDeduplicator> | null = null;
function getDesktopSendToSessionCreateDeduplicator() {
  if (!desktopSendToSessionCreateDeduplicator) {
    desktopSendToSessionCreateDeduplicator = createSendToSessionCreateDeduplicator({
      getScopeKey: () => activeOwnerScopeKey(),
    });
  }
  return desktopSendToSessionCreateDeduplicator;
}

let desktopSendToSessionCreateBreaker: ReturnType<typeof createSendToSessionCreateBreaker> | null = null;
function getDesktopSendToSessionCreateBreaker() {
  if (!desktopSendToSessionCreateBreaker) {
    const breakerLogger = createLogger('mcp/cindy_helper:create-breaker');
    desktopSendToSessionCreateBreaker = createSendToSessionCreateBreaker({
      getScopeKey: () => activeOwnerScopeKey(),
      listActiveSessionIds: () => listActiveHandoffSessionIds(),
      readDelegationDepth: (sessionId, maxHops) => {
        const db = isAppSessionBoundaryPending() ? null : tryGetDbClient();
        return readSessionDelegationDepth(db, sessionId, maxHops);
      },
      limits: {
        maxDelegationDepth: () => readAgentResourceSettings().maxDelegationDepth,
      },
      onCheckDegraded: (event) => breakerLogger.warn('send_to_session create circuit breaker check degraded', { ...event }),
      onTripped: (event) => {
        breakerLogger.warn('send_to_session create circuit breaker tripped', {
          reason: event.reason,
          callerKey: event.callerKey,
          current: event.current,
          limit: event.limit,
          isLocalTarget: event.isLocalTarget,
          ...(event.retryAfterSeconds !== undefined ? { retryAfterSeconds: event.retryAfterSeconds } : {}),
        });
      },
    });
  }
  return desktopSendToSessionCreateBreaker;
}
import { asWechatIlinkError } from '@cindy/wechat-ilink';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { isCindyLearnSkillEnabled } from '../skillhub/activationPreferences.js';
import { botLearningTracker } from '../maker-ipc/botLearningTracker.js';
import { assertSharedGuestMemoryAllowed } from '../maker-host/sharedGuestMemoryGuard.js';
import { guardSharedTaskDispatch, runAgentDispatchAsOwner, sharedTaskGuestsMayDelegate } from './sharedTaskDispatchGuard.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import { getLearnController } from '../learn-host/index.js';
import { HELP_KNOWLEDGE } from '../maker-ipc/helpKnowledge.generated.js';
import { consumeLearnInvocationGrant } from '../learn-host/invocationGrant.js';
import { createSkillhubAgentTools } from '../skillhub/agentTools.js';
import { startGrokDeviceLogin, grokDeviceLoginStatus, cancelGrokDeviceLogin } from '../maker-host/grok-device-login-service.js';
import { refreshAutoModelGroupRoutes } from '../model-groups/desktopResolver.js';
import { getActiveModelGroupBindingReader, getModelGroupStartBridge } from '../model-groups/startBridge.js';

export interface DesktopMcpProvidersDeps {
  getWorkerBatchStore?: OrcaMcpDeps['getWorkerBatchStore'];
  beginProjectImportWait?: ProjectToolPorts['beginProjectImportWait'];
  askUserQuestionAsync?: XdtHelperMcpDeps['askUserQuestionAsync'];
  manageUserQuestions?: XdtHelperMcpDeps['manageUserQuestions'];
  runtimeCapabilities?: XdtHelperMcpDeps['runtimeCapabilities'];
  botCapabilities: Pick<ReturnType<typeof createBotCapabilityService>, 'list' | 'select'> &
    Partial<Pick<ReturnType<typeof createBotCapabilityService>, 'models' | 'setDefaultModel' | 'forSettings' | 'validateAdditions'>>;
  createMediaDownloadContext?: CindyGhostsHostDeps['createMediaDownloadContext'];
  isStartupToolSessionCurrent?: CindyGhostsHostDeps['isStartupToolSessionCurrent'];
  getAppVersion?: () => string;
  getMakerMemoryManager: () => MakerMemoryManager;
  lspPool: LspServerPool;
  readonly pluginRegistry: PluginRegistry;
  invokeRemote: (
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void; beforeDispatch?: () => void },
  ) => ReturnType<NonNullable<ChatHistoryReaderDeps['invokeRemote']>>;
  historyRemote?: import('@cindy/mcps').HistoryRemoteDeps;
  getLocalDeviceId?: () => string | null;
  captureRemoteControlTargetAccess?: (deviceId: string) => () => void;
  captureSharedTaskCommand?: (sessionId: string, assertCurrent: () => void) => (command: import('@cindy/device-link').SharedTaskHostCommand) => Promise<unknown>;
  machineDirectory?: Pick<MachineDirectoryDeps, 'listDevices' | 'invokeStatus'> & {
    listDeviceDirectory?: () => Promise<HostDeviceDirectorySnapshot>;
  };
  getLiveSessionGrantState?: (
    sessionId: string,
    sessionInstanceId: string,
  ) => GhostGrantLiveSessionState | null;
  requestHostPermission?: CindyGhostsHostDeps['requestHostPermission'];
  isCurrentLocalSessionInstance?: (
    sessionId: string,
    sessionInstanceId: string | undefined,
  ) => boolean;
  isCurrentGrokLoginCaller?: (sessionId: string, sessionInstanceId: string) => boolean;
}

function readFeishuTurnScope(
  session: { sessionId?: string; sessionInstanceId?: string } | undefined,
) {
  const scope = readChannelToolScope({
    sessionId: session?.sessionId,
    sessionInstanceId: session?.sessionInstanceId,
  });
  return scope?.channel === 'feishu' && 'im' in scope ? scope : null;
}

const replyAccessPrompted = new Set<string>();

const feishuTransportFor = createFeishuTransportResolver({
  readTurnScope: readFeishuTurnScope,
  getCompanionTransport: getBotFeishuTransport,
  personalIm: feishuIm,
});

const loadGitContextIpc = () => import('../git-context/ipc.js');

let backgroundCommandService: BackgroundCommandService | undefined;
let backgroundCommandServiceDb: ReturnType<typeof getCurrentDbClientSnapshot>;
let backgroundCommandServiceOwner: string | undefined;
let backgroundCommandQuitHookRegistered = false;
let backgroundCommandQuitting = false;
const backgroundCommandRetirement = createBackgroundCommandRetirement(createLogger('mcp/background-commands'));

function getBackgroundCommandService(): BackgroundCommandService {
  const db = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  if (backgroundCommandServiceDb !== db || backgroundCommandServiceOwner !== owner) resetBackgroundCommandService();
  if (!backgroundCommandService) {
    const logDir = ownerScopedUserDataPath('background-commands');
    backgroundCommandServiceDb = db;
    backgroundCommandServiceOwner = owner;
    const assertCurrent = () => {
      if (isAppSessionBoundaryPending() || !db || db !== getCurrentDbClientSnapshot() || owner !== activeOwnerScopeKey()) {
        throw new Error('Account changed');
      }
    };
    backgroundCommandService = createBackgroundCommandService({
      reportDelivery: {
        ready: ensureGoalInputReady,
        busy: sessionId => isSessionInTurn(sessionId) || isSessionTurnPendingCompletion(sessionId) || isGoalInputBlocked(sessionId),
        onIdle: onSessionDispatchIdle,
      },
      resolveLogDir: () => logDir,
      windowsProcessJobAddon: process.platform === 'win32' ? (app.isPackaged
        ? pathJoin(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
        : pathJoin(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node')) : undefined,
      posixScopeLauncher: process.platform !== 'win32' ? (app.isPackaged
        ? pathJoin(process.resourcesPath, 'posix-scope-launcher', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')
        : pathJoin(app.getAppPath(), 'native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')) : undefined,
      logger: createLogger('mcp/background-commands'),
      hasDelivered: async (sessionId, deliveryId) => {
        assertCurrent();
        const [receipt] = await readInputDeliveryReceipts(sessionId, [deliveryId], { readOnly: true });
        assertCurrent();
        if (receipt.state !== 'unknown') return true;
        const results = await db!.client.drizzle.select({ content: messages.content }).from(messages)
          .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'tool_result'),
            sql`instr(${messages.content}, ${deliveryId}) > 0`));
        assertCurrent();
        return results.some(row => inlineDeliveryId(row.content) === deliveryId);
      },
      enqueueReport: async (req) => {
        assertCurrent();
        const result = await enqueueSchedulerPrompt(req);
        assertCurrent();
        if (!('retry' in result)) {
          await awaitSchedulerQueueSnapshotPersistence(req.sessionId);
          assertCurrent();
          req.onSnapshotPersisted?.();
        }
        return result;
      },
    });
  }
  if (!backgroundCommandQuitHookRegistered) {
    backgroundCommandQuitHookRegistered = true;
    onQuit('background-commands', async () => {
      backgroundCommandQuitting = true;
      await backgroundCommandRetirement.shutdown(backgroundCommandService);
    }, 'async');
  }
  return backgroundCommandService;
}

export function resetBackgroundCommandService(): void {
  const service = backgroundCommandService;
  backgroundCommandService = undefined;
  backgroundCommandServiceDb = null;
  backgroundCommandServiceOwner = undefined;
  if (service) backgroundCommandRetirement.retire(service);
}

export function createDesktopMcpProviders(deps: DesktopMcpProvidersDeps): LiziMcpProvider[] {
  if (!backgroundCommandQuitting && !isAppSessionBoundaryPending() && tryGetDbClient()) getBackgroundCommandService();
  setSessionPathAuthorizer((request) =>
    authorizeDesktopSessionPath(request, deps.getLiveSessionGrantState),
  );
  const admitInputHandoff = async (context: { sessionId?: string; sessionInstanceId?: string }) => {
    if (!context.sessionId || !deps.isCurrentLocalSessionInstance?.(context.sessionId, context.sessionInstanceId))
      return { ok: false as const, errorCode: 'NO_SESSION_CONTEXT', message: 'This task is no longer current.' };
    const service = getInputHandoffService();
    if (!service) return { ok: false as const, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: 'Input handoff is not ready yet.' };
    if (await isInputHandoffDisabledForSession(context.sessionId).catch(() => true))
      return {
        ok: false as const,
        errorCode: 'DISABLED_BY_OWNER',
        message: 'The user turned off input handoff for this buddy. Tell the user what is still needed instead.',
      };
    const row = await getSessionRowSnapshot(context.sessionId).catch(() => null);
    return { ok: true as const, service, sessionId: context.sessionId, requester: row?.title?.trim().slice(0, 120) };
  };
  let redactSshText: ((snapshot: SshHostSnapshotLike, text: string) => string) | undefined;
  let remoteSshModule: Promise<typeof import('../remote-ssh/index.js')> | null = null;
  const loadRemoteSsh = async () => {
    remoteSshModule ??= import('../remote-ssh/index.js').catch((error) => {
      remoteSshModule = null;
      throw error;
    });
    const remoteSsh = await remoteSshModule;
    redactSshText = (snapshot, text) =>
      remoteSsh.redactSshSensitiveText(snapshot.config, text);
    return remoteSsh;
  };

  function wrap<Args extends unknown[], R>(fn: (svc: NonNullable<ReturnType<typeof tryGetOrcaCollabService>>, ...args: Args) => Promise<R>): (...args: Args) => Promise<R> {
    return async (...args) => {
      const s = tryGetOrcaCollabService();
      if (!s) return { ok: false, errorCode: 'HOST_NOT_READY' as const, message: 'orca collab service not initialized' } as R;
      try { return await fn(s, ...args); }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const moved = /\b(TASK_MOVED|TASK_MOVING):/.exec(message)?.[1];
        const errorCode = moved ?? (isDbClientNotReadyError(err) ? 'HOST_NOT_READY' : 'INTERNAL');
        return { ok: false, errorCode, message } as R;
      }
    };
  }

  const withReplyAccessPrompt = <T extends { ok: boolean; replyAccess?: ReplyAccessBlock }>(
    result: T,
    sessionId: string | undefined,
    deviceId: string,
  ): T & { replyAccessPrompt?: true } => {
    if (!result.replyAccess) return result;
    if (!result.ok) return { ...result, replyAccessPrompt: true };
    if (!sessionId) return result;
    const key = JSON.stringify([sessionId, deviceId]);
    if (replyAccessPrompted.has(key)) return result;
    if (replyAccessPrompted.size >= 1024) replyAccessPrompted.clear();
    replyAccessPrompted.add(key);
    return { ...result, replyAccessPrompt: true };
  };
  const replyAccessReceipt = (result: { replyAccess?: ReplyAccessBlock; replyAccessPrompt?: true }) =>
    result.replyAccess
      ? { replyAccess: result.replyAccess, ...(result.replyAccessPrompt ? { replyAccessPrompt: true as const } : {}) }
      : {};
  const inboundAccessBlock = (deviceId: string): ReplyAccessBlock | null => {
    const settings = readDeviceLinkSettings();
    if (!settings.remoteControlEnabled) return 'remote-control';
    return settings.revokedControllers.includes(deviceId) ? 'controller-revoked' : null;
  };
  if (deps.historyRemote) {
    setTaskActionLeaseTransport((deviceId, request) =>
      deps.invokeRemote(deviceId, DL_SESSION_HANDOFF_CHANNEL, [request]));
  }
  const remoteSessionHandoff = deps.historyRemote
    ? createRemoteSessionHandoff({
        captureRequest: async (id, text, target) => (await import('../maker-ipc/register.js')).captureSessionAgentRequest(id, text, target),
        captureAccess: deps.historyRemote.captureAccess,
        inboundAccessBlock,
        invoke: deps.invokeRemote,
      })
    : null;
  const remoteHandoffSender = async (dispatcherSessionId: string | undefined, purpose?: 'create') => {
    if (!dispatcherSessionId) {
      const plugin = getPluginHostToolCaller();
      if (!plugin) throw new Error('NO_SESSION_CONTEXT');
      return { kind: 'plugin' as const, pluginId: plugin.caller.pluginId };
    }
    const dbClient = tryGetDbClient();
    const [[row], [botRow], messageClientId] = await Promise.all([
      dbClient
        ? dbClient.drizzle.select({ title: sessions.title, createdBySession: sessions.createdBySession }).from(sessions)
          .where(eq(sessions.id, dispatcherSessionId)).limit(1).catch(() => [])
        : Promise.resolve([]),
      dbClient
        ? dbClient.drizzle.select({ botId: botSessionLinks.botId, botName: botProfiles.displayName, role: botSessionLinks.role })
          .from(botSessionLinks)
          .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
          .where(and(
            eq(botSessionLinks.sessionId, dispatcherSessionId),
            isNull(botSessionLinks.archivedAt),
            inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
            ne(botProfiles.status, 'deleting'),
          ))
          .limit(1).catch(() => [])
        : Promise.resolve([]),
      readSessionSenderMessageAnchor(dbClient?.drizzle, dispatcherSessionId),
    ]);
    const inheritedOrigin = parseSessionCreatedBy(row?.createdBySession ?? null);
    const botId = botRow?.botId ?? undefined;
    const botName = botId ? (botRow?.botName || botId) : undefined;
    const sourceGroup = !botId || purpose === 'create' ? readGroupToolSource(dispatcherSessionId) : undefined;
    return {
      sessionId: dispatcherSessionId,
      ...(row?.title ? { title: row.title } : {}),
      ...(botId ? { botId, ...(botName ? { botName } : {}) } : {}),
      ...(botRow?.role === 'group' ? { sessionRole: 'group' as const } : {}),
      ...resolveDispatchGroupOrigin(botId, sourceGroup, inheritedOrigin),
      ...(messageClientId ? { messageClientId } : {}),
    };
  };
  const movedReceipt = (movedTo: TaskMovedTo) => ({
    targetSessionId: movedTo.deviceId === getDeviceId() ? movedTo.sessionId : `${movedTo.deviceId}::${movedTo.sessionId}`,
    ...(movedTo.deviceName ? { deviceName: movedTo.deviceName } : {}),
  });
  type MovedDeliveryRequest = { message: string; delivery?: 'queue' | 'steer'; dispatcherSessionId?: string; silent?: boolean };
  const deliverLocallyAfterMove = async (
    targetSessionId: string,
    request: MovedDeliveryRequest,
  ) => {
    const svc = tryGetOrcaCollabService();
    if (!svc) return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: 'orca collab service not initialized' };
    try {
      const local = await svc.sendToSession({ targetSessionId, message: request.message,
        ...(request.delivery === 'steer' ? { delivery: 'steer' as const } : {}),
        dispatcherSessionId: request.dispatcherSessionId, ...(request.silent === true ? { silent: true } : {}) }, true);
      if (!local.ok) return local;
      if (local.wakeKind === 'created' || local.wakeKind === 'provisioning')
        return { ok: false as const, errorCode: 'DELIVERY_UNKNOWN' as const, message: 'Unexpected creation receipt for an existing task.' };
      return {
        ok: true as const,
        agentKind: local.agentKind,
        wakeKind: local.wakeKind,
        targetTitle: local.targetTitle,
        targetLastUserSendAt: local.targetLastUserSendAt,
        ...(local.queuedMessageId ? { queuedMessageId: local.queuedMessageId } : {}),
        ...(local.steerFallbackReason ? { steerFallbackReason: local.steerFallbackReason } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isIpcError(err) && err.code === 'PRECONDITION_FAILED') {
        if (message.startsWith('[PRECONDITION_FAILED] TASK_MOVED:'))
          return movedTaskRejection(targetSessionId) ?? { ok: false as const, errorCode: 'TASK_MOVED' as const, message };
        if (message.startsWith('[PRECONDITION_FAILED] TASK_MOVING:'))
          return { ok: false as const, errorCode: 'TASK_MOVING' as const, message };
      }
      return { ok: false as const, errorCode: 'INTERNAL' as const, message };
    }
  };
  const MAX_TASK_MOVE_HOPS = 3;
  const deliverToMovedTask = async (first: TaskMovedTo, request: MovedDeliveryRequest) => {
    let target = first;
    for (let hop = 1; ; hop++) {
      const result = target.deviceId === getDeviceId()
        ? movedTaskRejection(target.sessionId) ?? await deliverLocallyAfterMove(target.sessionId, request)
        : remoteSessionHandoff
          ? await remoteSessionHandoff({ deviceId: target.deviceId, sessionId: target.sessionId }, {
              message: request.message,
              ...(request.delivery === 'steer' ? { delivery: 'steer' as const } : {}),
              sender: () => remoteHandoffSender(request.dispatcherSessionId),
              ...(request.silent === true ? { silent: true } : {}),
            })
          : { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED' as const, message: 'This host cannot send to a task on another computer.' };
      if (!result.ok && result.errorCode === 'TASK_MOVED') {
        const next = 'movedTo' in result ? result.movedTo : undefined;
        if (!next || hop >= MAX_TASK_MOVE_HOPS) return { ...result, movedTo: next };
        target = next;
      } else {
        return { ...result, movedTo: target };
      }
    }
  };
  const reportGroupTaskResumed = async (
    dispatcherSessionId: string | undefined,
    target: { deviceId: string | null; sessionId: string },
    title: string,
    silent: boolean | undefined,
  ) => {
    if (!dispatcherSessionId || target.sessionId === dispatcherSessionId) return;
    const source = readGroupToolSource(dispatcherSessionId);
    if (!source) return;
    const local = target.deviceId === null || target.deviceId === getDeviceId();
    try {
      const owner = getCurrentDbClientSnapshot();
      if (!owner) return;
      let ordinary = false;
      if (local) {
        const rows = await selectVisiblePluginSessionStatusIds(owner.client.drizzle, [target.sessionId]);
        ordinary = rows.length > 0;
      } else if (target.deviceId && deps.historyRemote) {
        const assertAccess = deps.historyRemote.captureAccess();
        const response = await deps.invokeRemote(target.deviceId, 'local-db:sessions:get-many',
          [{ projection: SESSION_STATUS_PROJECTION, ids: [target.sessionId] }], { preSend: assertAccess });
        assertAccess();
        const rows = response.ok ? (response.result as { sessions?: unknown })?.sessions : undefined;
        ordinary = Array.isArray(rows) && rows.some(row => row?.id === target.sessionId);
      }
      if (!ordinary || getCurrentDbClientSnapshot() !== owner || readGroupToolSource(dispatcherSessionId) !== source) return;
      reportGroupTaskCreated(dispatcherSessionId, { taskId: target.sessionId, deviceId: local ? null : target.deviceId,
        title, resumed: true, ...(silent === true ? { silent: true } : {}) });
    } catch {
      return;
    }
  };

  const remoteSessionControl = deps.historyRemote
    ? createRemoteSessionControl({
        captureRequest: async (id, text, target) => (await import('../maker-ipc/register.js')).captureSessionAgentRequest(id, text, target),
        captureAccess: deps.historyRemote.captureAccess,
        resolveSender: remoteHandoffSender,
        inboundAccessBlock,
        invoke: deps.invokeRemote,
      })
    : null;
  const remoteHostDiagnostics = deps.historyRemote
    ? createRemoteHostDiagnostics({
        captureAccess: deps.historyRemote.captureAccess,
        invoke: deps.invokeRemote,
      })
    : null;
  const splitControlTarget = (
    raw: string,
  ): { ok: true; remote: false; sessionId: string } | { ok: true; remote: true; deviceId: string; sessionId: string } | { ok: false; message: string } => {
    const trimmed = raw.trim();
    const parts = trimmed.split('::');
    if (!trimmed || parts.length > 2 || parts.some((part) => !part)) {
      return { ok: false, message: 'session_id 格式无效：本机传任务 ID，跨电脑传 deviceId::sessionId。' };
    }
    if (parts.length === 1) return { ok: true, remote: false, sessionId: trimmed };
    const [deviceId, sessionId] = parts as [string, string];
    if (deviceId === 'local' || deviceId === getDeviceId()) {
      return { ok: true, remote: false, sessionId };
    }
    return { ok: true, remote: true, deviceId, sessionId };
  };
  const runRemoteControl = async <T>(
    callerSessionId: string | undefined,
    fn: (remote: NonNullable<typeof remoteSessionControl>) => Promise<T>,
    unknownErrorCode?: 'REMOTE_RESULT_UNKNOWN' | 'DELIVERY_UNKNOWN',
  ): Promise<T> => {
    if (!remoteSessionControl) {
      return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: '当前宿主不支持跨电脑任务控制。' } as T;
    }
    let settledResult: T | undefined;
    try {
      return await withAccountDataAccess(callerSessionId, async () => {
        settledResult = await fn(remoteSessionControl);
        return settledResult;
      });
    } catch (error) {
      if (settledResult !== undefined && unknownErrorCode) {
        const res = settledResult as { ok?: unknown; errorCode?: unknown };
        if (res.ok === true || res.errorCode === 'REMOTE_RESULT_UNKNOWN' || res.errorCode === 'DELIVERY_UNKNOWN') {
          return {
            ok: false,
            errorCode: unknownErrorCode,
            message: unknownErrorCode === 'DELIVERY_UNKNOWN'
              ? '账号或会话状态已变化，无法确认插话结果；重发前请先核对目标任务。'
              : '账号或会话状态已变化，无法确认远端操作结果；请先核对目标任务状态再决定是否重试。',
          } as T;
        }
        return settledResult;
      }
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        errorCode: /Account data is unavailable/.test(msg) ? 'NOT_AUTHORIZED' : 'HOST_NOT_READY',
        message: msg,
      } as T;
    }
  };

  const readDispatchedTasks = createDispatchedTasksReader({
    createActivityReader: (persisted) => createCanonicalSessionActivityBatchReader(persisted),
    readCachedPrs: async (sessionId) => (await loadGitContextIpc()).readCachedSessionPrStatuses(sessionId),
  });

  const readTaskDigest = createTaskDigestReader(createDesktopTaskDigestDeps({
    invokeRemote: deps.invokeRemote,
    ...(deps.historyRemote ? { listDevices: deps.historyRemote.listDevices } : {}),
    getSessionRuntime: async (sessionId) => {
      const svc = tryGetOrcaCollabService();
      return svc ? svc.getLocalSessionRuntime({ targetSessionId: sessionId }) : { ok: false as const };
    },
    readPersistedRouteChange: async (sessionId) =>
      (await import('../localDb/agentSwitchRows.js')).readLatestAgentSwitchAttribution(sessionId),
    listSessionQueuedCounts: async (sessionIds) => {
      const svc = tryGetOrcaCollabService();
      return svc ? svc.listSessionQueuedCounts(sessionIds) : { ok: false as const };
    },
    readLocalQueuePaused: readLocalTaskQueuePaused,
    readRemoteRuntime: (deviceId, sessionId, callerSessionId) =>
      runRemoteControl(callerSessionId, remote => remote.getSessionRuntime(deviceId, sessionId)),
    readWorktreeProvisioning: (sessionId) => {
      return getHandoffProvisioningService()?.getSnapshot(sessionId) ?? null;
    },
    readSessionPrStatuses: async (sessionId) =>
      (await loadGitContextIpc()).readSessionPrStatuses(sessionId),
    readRuntimeFacts: async (sessionId) => {
      const [{ getMakerIfReady }, { getSessionLastLiveUsage }] = await Promise.all([
        import('../maker-host/index.js'),
        import('../maker-ipc/sessionLastLiveUsage.js'),
      ]);
      const session = getMakerIfReady()?.getSession(sessionId);
      const pick = (usage: { contextTokens: number; contextWindow: number } | null | undefined) =>
        usage ? { contextTokens: usage.contextTokens, contextWindow: usage.contextWindow } : null;
      const live = pick(session?.getUsageSnapshot());
      const closed = pick(getSessionLastLiveUsage(sessionId));
      const terminal = session?.getObservedCurrentTurnTerminal();
      return {
        live,
        closed,
        terminalError: terminal?.kind === 'error'
          ? {
            ...(terminal.message ? { message: terminal.message } : {}),
            ...(terminal.sdkError ? { sdkError: terminal.sdkError } : {}),
            ...(terminal.codexErrorInfo ? { codexErrorInfo: terminal.codexErrorInfo } : {}),
            ...(typeof terminal.errorStatus === 'number' ? { errorStatus: terminal.errorStatus } : {}),
          }
          : null,
      };
    },
  }));

  const remoteSessionId = (sessionId: string, device?: string): string => {
    if (!device || device === 'local') return sessionId;
    const separator = sessionId.indexOf('::');
    if (separator < 0) return sessionId;
    const prefix = sessionId.slice(0, separator);
    const localId = sessionId.slice(separator + 2);
    return prefix === device && localId ? localId : sessionId;
  };

  const resolveHookSessionWorkDir = async (sessionId: string, device?: string) => {
    if (device && device !== 'local') {
      if (!deps.historyRemote) throw new Error('SCHEDULE_DEFINITION_UNAVAILABLE');
      let assertAccess: (() => void) | undefined;
      try {
        assertAccess = deps.historyRemote.captureAccess();
        const response = await deps.invokeRemote(
          device,
          'local-db:sessions:get',
          [remoteSessionId(sessionId, device)],
          { preSend: assertAccess },
        );
        assertAccess();
        if (!response.ok) {
          const code = response.error && typeof response.error === 'object' && 'code' in response.error
            ? String((response.error as { code?: unknown }).code ?? '') : '';
          if (code === 'NOT_FOUND') return undefined;
          throw new Error('SCHEDULE_DEFINITION_UNAVAILABLE');
        }
        const row = response.result && typeof response.result === 'object' && !Array.isArray(response.result)
          ? response.result as { workingDir?: unknown }
          : null;
        return typeof row?.workingDir === 'string' && row.workingDir.trim() ? row.workingDir : undefined;
      } catch (error) {
        if (error instanceof Error && error.message === 'SCHEDULE_DEFINITION_UNAVAILABLE') throw error;
        throw new Error('SCHEDULE_DEFINITION_UNAVAILABLE');
      }
    }
    try {
      const { getMaker } = await import('../maker-host/index.js');
      const meta = await getMaker().getSessionMeta(sessionId);
      return meta?.workDir?.trim() ? meta.workDir : undefined;
    } catch {
      return undefined;
    }
  };

  const authorizeTaskToolCall = createTaskToolCallAuthorizer({
    authorizePluginCall: authorizePluginHostToolCall,
    getDb: () => (isAppSessionBoundaryPending() ? null : tryGetDbClient()),
    isScopeCurrent: (db) => !isAppSessionBoundaryPending() && db === tryGetDbClient(),
    authorizeAction: createDesktopTaskActionAuthorizer({
      getUiLocale: getResolvedMainLocale,
      sharedTaskGuestsMayDelegate,
      input: getTaskActionInputState, getSession: getTaskActionSession, confirm: confirmTaskAction,
      summarizeDirectGroupAttachments: (sessionId, thread, args) =>
        summarizeDirectGroupAttachments(sessionId, thread, args, {
          blobStore: {
            parseBlobUrl: url => parseBlobUrl(url),
            readFile: url => readAvatarBlob(url),
            resolveSafe: url => resolveMediaSafe(url),
          },
          resolveTarget: directAttachmentTargetResolver({
            getService: () => tryGetBotGroupChatService()?.agentTools,
            withAccountDataAccess,
            authorizeGroupLane: (id, botId) => authorizeGroupTool(id, botId, 'owner-action'),
            readLiveGroupSource: id => readGroupToolSource(id),
          }),
        }),
    }),
  });
  const botReadsAccountHistory = async (sessionId: string | undefined): Promise<boolean> => {
    if (!sessionId && getPluginHostToolCaller()) return true;
    return (await authorizeTaskToolCall({ sessionId, server: 'cindy_helper', tool: 'history', args: {} })).ok;
  };

  const sessionShare = createDesktopSessionShareCallbacks();
  const hasAccountScopedInput = (sessionId: string, lane: ReturnType<typeof readChannelToolScope>): boolean =>
    !isSharedGuestTurnActive(sessionId) && (lane?.requesterIsOwner ?? isActiveInputAccountScoped(sessionId));
  const sharedTaskCallerAccess: SharedTaskCallerAccess = {
    caller: context => {
      const sessionId = context.sessionId ?? '';
      const session = getTaskActionSession(sessionId);
      const input = getTaskActionInputState(sessionId);
      const lane = readChannelToolScope({ sessionId, sessionInstanceId: context.sessionInstanceId });
      return {
        key: JSON.stringify([activeOwnerScopeKey(), getCurrentDbClientSnapshot()?.clientEpoch, input.key, input.boundary,
          lane?.channel, lane?.botId, lane?.chatId, lane?.inputClientId,
          session?.stablePermissionModeState, session?.stablePlanModeState]),
        accountScoped: hasAccountScopedInput(sessionId, lane),
        current: !isAppSessionBoundaryPending() && !!tryGetDbClient() &&
          !!context.sessionInstanceId && session?.instanceId === context.sessionInstanceId &&
          input.permission?.isCurrent?.() === true,
        planMode: input.permission?.planModeEnabled !== false || input.permission?.permissionMode === 'plan',
      };
    },
    captureGroupAccess: async context => {
      const [link] = await getDbClient().drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
        .from(botSessionLinks).where(eq(botSessionLinks.sessionId, context.sessionId!)).limit(1);
      return link?.role === 'group' ? authorizeGroupTool(context.sessionId!, link.botId, 'owner-action') : null;
    },
  };
  const withAccountDataAccess = async <T>(sessionId: string | undefined, operation: (assertCurrent: () => Promise<void>) => Promise<T>): Promise<T> => {
    const dbClient = tryGetDbClient();
    const plugin = !sessionId ? getPluginHostToolCaller() : undefined;
    if (!dbClient || (!sessionId && !plugin)) throw new Error('Account data caller unavailable');
    const assertDbCurrent = () => {
      if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient()) throw new Error('Account changed');
    };
    const assertAccess = async () => {
      plugin?.assertCurrent();
      assertDbCurrent();
      if (sessionId) {
        if (await resolveHelperSurface(dbClient, sessionId) === 'restricted')
          throw new Error('Account data is unavailable for this task');
        assertDbCurrent();
      }
    };
    if (sessionId) await assertAccess();
    else assertDbCurrent();
    const result = await operation(assertAccess);
    await assertAccess();
    return result;
  };

  const writeHostOutput: typeof writeDocsOutput = (input) => {
    const plugin = getPluginHostToolCaller();
    if (!plugin) return writeDocsOutput(input);
    const current = input.isCurrent;
    return writeDocsOutput({
      ...input,
      isCurrent: () => {
        try { plugin.assertCurrent(); return current?.() !== false; } catch { return false; }
      },
    });
  };

  const providers = createLiziMcpProviders({
    enabled: BUILTIN_LIZI_MCP_IDS,
    android: getAndroidMcpDeps({
      isAndroidAutomationEnabled: (context) =>
        context?.agentKind === 'codex' || deps.pluginRegistry.isEnabled('android'),
    }),
    browser: {
      ...getBrowserMcpDeps(),
      renderHtmlScreenshot,
      writeRenderOutput: writeHostOutput,
      pluginMarketSearchAvailable: (ctx) => isFrozenMcpServerAllowed(ctx?.vendorOptions, 'cindy'),
    },
    computer: getComputerMcpDeps({
      isComputerUseEnabled: (context) =>
        context?.agentKind === 'codex' || deps.pluginRegistry.isEnabled('computer'),
    }),
    feishuBot: {
      readReplyFileScope: (session) => readFeishuReplyFileScope(session),
      interactiveCard: runFeishuCard,
      hasScheduledCardDelivery: (session) => Boolean(
        session.sessionId &&
        deps.isCurrentLocalSessionInstance?.(session.sessionId, session.sessionInstanceId) &&
        hasScheduledCardDelivery(session)
      ),
      readLaneScope: (session) => {
        const scope = readFeishuTurnScope(session);
        if (!scope) return null;
        return {
          im: scope.im,
          laneUserId: scope.laneUserId,
          chatId: scope.chatId,
          threadId: scope.threadId,
          chatKind: scope.chatKind,
          requesterIsOwner: scope.requesterIsOwner,
          triggerMessageId: scope.triggerMessageId,
          companion: scope.companion,
        };
      },
      getOwnerOpenId: async (session) => {
        const { im, assertCurrent } = await feishuTransportFor(session);
        assertCurrent();
        return im.getOwnerOpenId();
      },
      sendFile: async (chatId: string, absPath: string, displayName?: string, session?) => {
        try {
          const { im, assertCurrent } = await feishuTransportFor(session, chatId);
          assertCurrent();
          return await im.sendFile(chatId, absPath, displayName);
        } catch (err) {
          createLogger('mcp/cindy_feishu_bot').warn(
            'sendFile failed target=...%s detail=%s',
            chatId.slice(-8),
            err instanceof Error ? err.message : String(err),
          );
          return { ok: false, reason: 'SEND_FAIL' };
        }
      },
      sendMessage: async (chatId, markdown, notificationSessionId, session) => {
        try {
          const { im, assertCurrent } = await feishuTransportFor(session, chatId);
          assertCurrent();
          if (im === feishuIm && notificationSessionId && chatId === feishuIm.getOwnerOpenId()) {
            const { messageId, sessionLinked } = await sendFeishuSessionNotification(
              feishuIm, notificationSessionId, markdown,
            );
            return { ok: true, messageId, sessionLinked };
          }
          const { messageId } = await im.sendMarkdownText(chatId, markdown);
          return { ok: true, messageId };
        } catch (err) {
          const r = (err as { response?: { data?: { code?: number; msg?: string }; status?: number } }).response;
          const detail = r
            ? `status=${r.status ?? 'n/a'} code=${r.data?.code ?? '?'} msg=${r.data?.msg ?? '?'}`
            : err instanceof Error
              ? err.message
              : String(err);
          createLogger('mcp/cindy_feishu_bot').warn(
            'sendMessage failed target=...%s detail=%s',
            chatId.slice(-8),
            detail,
          );
          return { ok: false, reason: 'SEND_FAIL' };
        }
      },
      logger: createLogger('mcp/cindy_feishu_bot'),
    },
    wechatBot: {
      getActivePeerIdForSession: (sessionId) =>
        wechatIm.getActivePeerIdForSession(sessionId),
      getMostRecentPeerId: () => wechatIm.getMostRecentPeerId(),
      sendMessage: async (peerId, text) => {
        try {
          const { messageId } = await wechatIm.sendText(peerId, text);
          return { ok: true, messageId };
        } catch (error) {
          const safe = asWechatIlinkError(error);
          const reason = safe.code === 'SEND_REJECTED'
            ? safe.ret === undefined ? 'SEND_REJECTED' : `SEND_REJECTED:${safe.ret}`
            : 'SEND_FAIL';
          const detail = safe.code === 'SEND_REJECTED'
            ? reason
            : (error instanceof Error ? error.message : String(error));
          createLogger('mcp/cindy_wechat').warn(
            'sendMessage failed target=...%s detail=%s',
            peerId.slice(-8),
            detail,
          );
          return { ok: false, reason };
        }
      },
      sendFile: async (peerId, absPath, displayName) => {
        const result = await wechatIm.sendFile(peerId, absPath, displayName);
        if (!result.ok) {
          createLogger('mcp/cindy_wechat').warn(
            'sendFile failed target=...%s reason=%s',
            peerId.slice(-8),
            result.reason ?? 'unknown',
          );
        }
        return result;
      },
      logger: createLogger('mcp/cindy_wechat'),
    },
    slackHook: {
      outboundFetch,
      remoteFile: {
        inspect: (host, workdir, file, beforeSend) => getRemoteFileBrowser().request(host, 'inspectSlackFile', { workdir, file }, { beforeSend }),
        post: async (host, workdir, file, snapshot, url, beforeSend) => {
          await getRemoteFileBrowser().request(host, 'postSlackFile', { workdir, file, snapshot, url }, { beforeSend });
        },
      },
      captureFileAction: context => {
        const caller = sharedTaskCallerAccess.caller(context);
        const sessionId = context.sessionId ?? '';
        const accepted = getSessionInputProvenance(sessionId).input;
        const lane = readChannelToolScope({ sessionId, sessionInstanceId: context.sessionInstanceId });
        const original = accepted?.retrySourceClientId ?? accepted?.delegatedRequest?.clientId ??
          (accepted?.autoResume ? undefined : accepted?.clientId) ?? (lane?.requesterIsOwner ? lane.inputClientId : undefined);
        const journal = original && caller.current && caller.accountScoped
          ? slackShareJournal(ownerScopedUserDataPath('slack-file-receipts'), sessionId, original) : undefined;
        return { key: caller.key, journal, current: () => {
          const live = sharedTaskCallerAccess.caller(context);
          return live.key === caller.key && live.current && live.accountScoped && !live.planMode;
        } };
      },
      compressInlineImage,
      withAccountDataAccess,
      getBridge: () => getSlackToolBridge(),
      isSupersededByPlugin: (workingDir) => {
        try {
          return isOfficialSlackPluginActiveForWorkdir({
            ghosts: getGhostManager().list(),
            workingDir,
            loadFacts: (part) => loadGhostFirstPartyFactsForGhost(part, 'runtime'),
            isAvailableForActiveSession: isGhostAvailableForActiveSession,
            isDisabledForWorkdir: isGhostDisabledForWorkdir,
          });
        } catch {
          return false;
        }
      },
      logger: createLogger('mcp/cindy_slack'),
    },
    scheduler: {
      withReplyOrigin: async (sessionId, work) => {
        const lane = readChannelToolScope({ sessionId, sessionInstanceId: getTaskActionSession(sessionId)?.instanceId });
        const topicInput = lane?.channel === 'feishu' && lane.threadId ? { clientId: lane.inputClientId } : undefined;
        const captured = await captureSessionAgentRequest(sessionId, '', { sessionId });
        const request = await verifiedReplyInput(channelReplyRequestFor(captured.autoReviewUserText));
        return withScheduleReplyOrigin({ targetSessionId: sessionId,
          ...(request?.sessionId === sessionId ? { request } : {}) }, work, topicInput);
      },
      getSessionProject: readCurrentSessionProject,
      provisionDedicatedSession: createDedicatedScheduleSessionProvisioner({
        captureBotCreation: (sourceSessionId) => captureBotCreatedTaskResponsibility(sourceSessionId),
        captureOwner: () => {
          const owner = getCurrentDbClientSnapshot();
          const ownerScope = activeOwnerScopeKey();
          return () => {
            if (
              !owner ||
              getCurrentDbClientSnapshot() !== owner ||
              activeOwnerScopeKey() !== ownerScope ||
              isAppSessionBoundaryPending()
            ) {
              throw new Error('Active account changed');
            }
          };
        },
        assertActionCurrent: () => assertTaskActionCurrent(),
        readRecycleRecord: (worktreePath, sessionId) => readRecycleRecord(worktreePath, sessionId),
        worktree: {
          getForSession: WorktreeManager.getForSession,
          listAll: WorktreeManager.listAll,
          detectCwd: WorktreeManager.detectCwd,
          suggestName: WorktreeManager.suggestName,
          listBranches: WorktreeManager.listBranches,
          resolveCommit: WorktreeManager.revParseCommit,
          createWorktree: (req, opts) => WorktreeManager.createWorktree(req, {
            ...opts,
            awaitFullCheckout: true,
          }),
          ...handoffSourceResolvers,
        },
        discardWorktree: async (sessionId) => {
          await WorktreeManager.removeWorktreeForSession(sessionId);
        },
        modelGroupStart: {
          prepare: (...args) => getModelGroupStartBridge()?.prepare(...args) ?? Promise.resolve(null),
          attach: (...args) => { getModelGroupStartBridge()?.attach(...args); },
          readSourceBinding: (...args) => getActiveModelGroupBindingReader()?.(...args) ?? Promise.resolve(null),
        },
        broadcastCreated: broadcastSessionCreated,
      }),
      withAccountDataAccess,
      captureFeishuDeliveryOwner: captureFeishuPlanOwner,
      captureCindyGroupDeliveryOwner: context =>
        captureCindyGroupPlanOwner(context, {
          getService: () => tryGetBotGroupChatService()?.agentTools,
          readLiveGroupSource: sessionId => readGroupToolSource(sessionId),
          getInputState: sessionId => getTaskActionInputState(sessionId),
          getSessionInstanceId: sessionId => getTaskActionSession(sessionId)?.instanceId,
        }),
      resolveCallerCompanionBotId: resolveActiveCompanionBotIdForSession,
      isWechatCaller: context => {
        const sessionInstanceId = context.sessionInstanceId
          ?? (context.sessionId ? getTaskActionSession(context.sessionId)?.instanceId : undefined);
        return readChannelToolScope({ sessionId: context.sessionId, sessionInstanceId })?.channel === 'wechat';
      },
      authorizeCall: authorizeTaskToolCall,
      getScheduler: () => getScheduler(),
      getLocalDeviceId: deps.getLocalDeviceId,
      getApprovedScheduleGuard: () => getPluginHostToolCaller()?.scheduleGuard,
      getPluginPendingCallSessionIds: (pluginId) =>
        getPendingGhostCallSessionIds(pluginId, getPluginHostToolCaller()?.callId),
      ...(deps.historyRemote
        ? {
            remote: createSchedulerRemoteDeps({
              translate: t,
              listDevices: deps.historyRemote.listDevices,
              captureAccess: deps.historyRemote.captureAccess,
              captureInvocationGuard: () => getPluginHostToolCaller()?.assertCurrent,
              invoke: deps.invokeRemote,
            }),
          }
        : {}),
      webhookStatus: (schedule) => getScheduleWebhookHost()?.status(schedule) ?? null,
      webhookReceiver: scheduleWebhookReceiver,
      pluginEventSources: async () => ghostEventSourceCandidates(),
      webhookManagement: {
        list: async () => {
          const host = getScheduleWebhookHost();
          if (!host) throw new Error('scheduler not started');
          return host.accountOverview();
        },
        release: async (id) => {
          const host = getScheduleWebhookHost();
          if (!host) throw new Error('scheduler not started');
          await assertTaskActionCurrent();
          await host.releaseEndpoint(id);
        },
        restore: async (id) => {
          const host = getScheduleWebhookHost();
          const schedule = await getScheduler().get(id);
          if (!host) throw new Error('scheduler not started');
          if (!schedule) throw new Error('Schedule not found');
          await assertTaskActionCurrent();
          await host.restoreEndpoint(schedule);
        },
      },
      hookScript: {
        isSessionAgentOnOtherDevice: async (sessionId) => {
          const row = await getSessionRowSnapshot(sessionId);
          return !!row?.agentDeviceId && !row.remoteHostId;
        },
        resolveSessionWorkDir: resolveHookSessionWorkDir,
        stabilizeCommand: async ({ command, workingDir }) => {
          await assertPreRunHookCommandSyntax(command);
          return stabilizeHookCommand(
            command,
            workingDir,
            undefined,
            undefined,
            getActiveOwnerPluginSkillProjection(),
          );
        },
        install: async (input) => {
          const [{ getMaker }, { app }] = await Promise.all([
            import('../maker-host/index.js'),
            import('electron'),
          ]);
          await assertTaskActionCurrent();
          let maker = null;
          try {
            maker = getMaker();
          } catch {
            maker = null;
          }
          return installHookScript(
            {
              maker,
              fallbackDir: pathJoin(app.getPath('userData'), 'schedule-hooks'),
              logger: createLogger('mcp/cindy_scheduler:hook-script'),
              requestText: async (...args) => (await import('../utility-model/oneShotCandidates.js')).requestUtilityText(...args),
            },
            input,
          );
        },
      },
      listModels: wrap(async (s, params) => {
        const result = await s.listAvailableModels(params);
        if (!result.ok) return result;
        if (params.agentDeviceId) {
          if (params.agent || isDisallowedPluginEngineDeviceId(params.agentDeviceId)) return result;
          const remoteEngines = await readRemotePluginEngines(params.agentDeviceId).catch(() => []);
          const pluginEngines = pluginEngineDescriptors(remoteEngines);
          return pluginEngines.length > 0 ? { ...result, pluginEngines } : result;
        }
        return result;
      }),
      logger: createLogger('mcp/cindy_scheduler'),
    },
    ssh: {
      getPool: async () => (await loadRemoteSsh()).getRemoteSshPoolHydrated(),
      ensureReady: async (id: string) =>
        (await loadRemoteSsh()).ensureRemoteHostReady(id),
      addHost: async (input) => {
        await (await loadRemoteSsh()).addRemoteSshHost(input);
      },
      listHosts: async () => (await loadRemoteSsh()).listRemoteSshHostsForAgent(),
      updateHost: async (input) => (await (await loadRemoteSsh()).updateRemoteSshHost(input, { patch: true })).host,
      removeHost: async (id) => { await (await loadRemoteSsh()).removeRemoteSshHost({ id }); },
      reloadConfig: async () => {
        const result = await (await loadRemoteSsh()).reloadRemoteSshConfig();
        return { diagnostic: result.diagnostic?.kind ?? null, warningCount: result.warningCount };
      },
      redactSensitiveText: (snapshot, text) => {
        if (!redactSshText) throw new Error('SSH redactor is not initialized');
        return redactSshText(snapshot, text);
      },
      logger: createLogger('mcp/cindy_ssh'),
    },
    memory: {
      withAccountDataAccess: (sessionId, operation) => withAccountDataAccess(sessionId, async (assertCurrent) => {
        assertSharedGuestMemoryAllowed(sessionId);
        return operation(async () => {
          assertSharedGuestMemoryAllowed(sessionId);
          await assertCurrent();
        });
      }),
      getManager: deps.getMakerMemoryManager,
      searchProviders: searchGhostRuntimeMemories,
      beginWrite: (context) => {
        const saved = botLearningTracker.capture(context?.sessionId ?? '');
        return receipt => saved({ ...receipt, kind: 'memory' });
      },
      beginRead: (context) => botLearningTracker.captureRead(context?.sessionId ?? ''),
      searchSessions: async (query, opts = {}) => {
        const dbClient = tryGetDbClient();
        if (!dbClient || isAppSessionBoundaryPending() || !opts.callerSessionId)
          throw new Error('Task history caller unavailable');
        if (await resolveHelperSurface(dbClient, opts.callerSessionId) === 'restricted')
          throw new Error('Task history search is unavailable for this task');
        if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
          throw new Error('Task history caller unavailable');
        const hits = await searchSessionsWithBotScope(query, opts, {
          botAccountWide: await botReadsAccountHistory(opts.callerSessionId),
        });
        if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
          throw new Error('Task history caller unavailable');
        if (await resolveHelperSurface(dbClient, opts.callerSessionId) === 'restricted')
          throw new Error('Task history search is unavailable for this task');
        if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient())
          throw new Error('Task history caller unavailable');
        return hits;
      },
      logger: createLogger('mcp/cindy_memory'),
    },
    lsp: {
      pool: deps.lspPool,
      logger: createLogger('mcp/cindy_lsp'),
      isUserEnabled: () => readLspModeSettings().enabled,
    },
    docs: {
      logger: createLogger('mcp/cindy_docs'),
      writeDocsOutput: writeHostOutput,
      renderHtmlToPdf,
      inspectPdf,
      readXlsxSheet,
    },
    xdtHelper: {
      sessionToolCatalog: { call: (context, request) => withAccountDataAccess(context.sessionId, assertCurrent =>
        createSessionToolCatalogExecutor({
          getSession: async id => getTaskActionSession(id),
          pluginCall: getPluginHostToolCaller, getGhost: findGhostForInstanceId,
        })(request, assertCurrent)) },
      subscriptionUsage: {
        read: (context, providerId, device) => withAccountDataAccess(context.sessionId, async assertCurrent => {
          const plugin = !context.sessionId ? getPluginHostToolCaller() : undefined;
          const owner = activeOwnerScopeKey();
          const assertSync = () => {
            plugin?.assertCurrent();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_SCOPE_CHANGED');
          };
          const normalizedDevice = device === getDeviceId() ? 'local' : device;
          return runSubscriptionUsageRequest(
            { providerId, device: normalizedDevice },
            {
              local: readSubscriptionUsage,
              ...(deps.historyRemote
                ? {
                    remote: (deviceId, payload, preSend) => {
                      const assertRemoteAccess = deps.historyRemote!.captureAccess();
                      return deps.invokeRemote(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [payload], {
                        preSend: () => {
                          assertRemoteAccess();
                          preSend();
                        },
                      });
                    },
                  }
                : {}),
            },
            assertCurrent,
            assertSync,
          );
        }),
        readSession: (context, sessionId) => withAccountDataAccess(context.sessionId, async assertCurrent => {
          const preSend = captureTaskActionSyncGuard();
          return readSessionQuota(sessionId, {
            readRoute: async id => {
              const row = await getSessionRowSnapshotStrict(id);
              if (!row || isPluginEngineKind(row.agentKind)) return null;
              const kind = dbToMakerAgentKind(row.agentKind);
              const override = getSessionRuntimeControlSnapshot(id).effectiveOverride;
              if (override && (override.agentKind !== kind
                || (override.agentDeviceId ?? null) !== (row.agentDeviceId ?? null))) return null;
              const { providerId, modelId } = resolveSessionRuntimeRoute(id, kind, row);
              return {
                providerId, modelId,
                deviceId: row.agentDeviceId === getDeviceId() ? null : row.agentDeviceId ?? null,
                remoteHostId: row.remoteHostId ?? null, nativeSessionId: row.sdkSessionId ?? null,
              };
            },
            readLocal: query => readSubscriptionSessionAccount(query.providerId, query),
            readRemote: async (deviceId, query) => {
              const response = await deps.invokeRemote(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [query], { preSend });
              return response.ok ? response.result : null;
            },
            readShare: async shareId => findReceivedShare(shareId)?.providerId === 'xd'
              ? readReceivedProviderShareQuota(shareId).catch(() => null) : null,
            shareAccessEpoch: providerShareAccessEpoch,
            resolveSubscription: async (providerId, deviceId) => {
              if (!deviceId) return resolveSubscriptionPoolProvider(providerId)?.kind ?? null;
              const catalog = await readDeviceProviderCatalog(
                (id, channel, args) => deps.invokeRemote(id, channel, args, { preSend }), deviceId,
              ).catch(() => null);
              const view = !catalog?.stale ? catalog?.views.find(provider => provider.id === providerId) : undefined;
              return view?.subscriptionAccountPool ?? view?.subscriptionPool ?? null;
            },
          }, assertCurrent);
        }),
      },
      hostServices: createHostServiceToolExecutor(hostServiceCatalog, {
        pluginCall: getPluginHostToolCaller,
        getGhost: findGhostForInstanceId,
        listDevices: (() => {
          const isSharedSessionBlocked = (sessionId: string) => {
            const lane = readChannelToolScope({
              sessionId,
              sessionInstanceId: getTaskActionSession(sessionId)?.instanceId,
            });
            return isHostDevicesSessionBlocked({
              sharedTaskActive: isSessionSharedTaskActive(sessionId),
              sharedGuestTurnActive: isSharedGuestTurnActive(sessionId),
              accountScopedInput: hasAccountScopedInput(sessionId, lane) && isActiveInputAccountScoped(sessionId),
              channelRequesterIsOwner: lane?.requesterIsOwner,
            });
          };
          setRemotePluginCallerGuard((context) => {
            if (getPluginHostToolCaller() || !context?.sessionId || !context?.sessionInstanceId) {
              return {
                allowed: false,
                assertCurrent: () => {
                  throw createIpcError('PERMISSION_DENIED', '当前任务身份不可用，无法访问同账号其他电脑上的插件。');
                },
              };
            }
            const sessionId = context.sessionId;
            const sessionInstanceId = context.sessionInstanceId;
            const callerCtx = {
              sessionId,
              sessionInstanceId,
              workingDir: '',
              agentKind: 'codex' as const,
            };
            const captured = sharedTaskCallerAccess.caller(callerCtx);
            const hasOwnerInteractiveInput = (): boolean => {
              const inputState = getTaskActionInputState(sessionId);
              if (inputState.ownerInput) return true;
              const lane = readChannelToolScope({ sessionId, sessionInstanceId });
              return lane?.requesterIsOwner === true;
            };
            const check = (): boolean => {
              if (getPluginHostToolCaller()) return false;
              const live = sharedTaskCallerAccess.caller(callerCtx);
              return (
                captured.accountScoped
                && captured.current
                && live.accountScoped
                && live.current
                && live.key === captured.key
                && hasOwnerInteractiveInput()
                && !isSharedSessionBlocked(sessionId)
              );
            };
            const allowed = check();
            return {
              allowed,
              assertCurrent: () => {
                if (!allowed || !check()) {
                  throw createIpcError('PERMISSION_DENIED', '当前任务或账号权限已变化，禁止调用同账号其他电脑上的插件。');
                }
              },
            };
          });
          return createDesktopHostDevicesReader({
            withAccountDataAccess,
            isSharedSessionBlocked,
            canUseDeviceLink: () => getAppCapabilities().canUseDeviceLink,
            isBoundaryPending: isAppSessionBoundaryPending,
            listDeviceDirectory: deps.machineDirectory?.listDeviceDirectory,
            listDevices: deps.machineDirectory?.listDevices,
            captureRemoteAccess: deps.historyRemote?.captureAccess,
          });
        })(),
      }),
      hostDiagnostics: {
        getPluginRuntimeStatus: async ({ device, pluginId }, context) => {
          if (getPluginHostToolCaller()) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: '插件不能读取其他插件的运行态诊断。' };
          }
          return withAccountDataAccess(context.sessionId, async (assertCurrent) => {
            await assertCurrent();
            const targetDevice = device?.trim();
            if (targetDevice && targetDevice !== 'local' && targetDevice !== getDeviceId()) {
              if (!remoteHostDiagnostics) {
                return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: '当前宿主不支持跨电脑只读诊断。', scope: 'remote', deviceId: targetDevice };
              }
              const res = await remoteHostDiagnostics.getPluginRuntimeStatus(targetDevice, pluginId);
              await assertCurrent();
              return res;
            }
            const res = await readPluginRuntimeDiagnostics({
              runtime: 'desktop',
              getAppVersion: () => app.getVersion(),
              getLogDir,
              getCurrentMainLogPath,
              getMainLogHealth: () => getLogStreamHealth().main,
              listInstalledGhosts: () => getGhostManager().list(),
              getNodeDiagnostics: () => getGhostNodeRuntimeBroker().getDiagnosticsSnapshot(),
              getRuntimeStates: getGhostRuntimeStates,
            }, pluginId);
            await assertCurrent();
            return { ...res, scope: 'local' };
          });
        },
        readHostLogs: async ({ device, date, lines, query, scope, level }, context) => {
          if (getPluginHostToolCaller()) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: '插件不能读取宿主主日志。' };
          }
          return withAccountDataAccess(context.sessionId, async (assertCurrent) => {
            await assertCurrent();
            const targetDevice = device?.trim();
            const logOptions = {
              ...(date !== undefined ? { date } : {}),
              ...(lines !== undefined ? { lines } : {}),
              ...(query !== undefined ? { query } : {}),
              ...(scope !== undefined ? { scope } : {}),
              ...(level !== undefined ? { level } : {}),
            };
            if (targetDevice && targetDevice !== 'local' && targetDevice !== getDeviceId()) {
              if (!remoteHostDiagnostics) {
                return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: '当前宿主不支持跨电脑只读诊断。', scope: 'remote', deviceId: targetDevice };
              }
              const res = await remoteHostDiagnostics.readHostLogs(targetDevice, logOptions);
              await assertCurrent();
              return res;
            }
            const res = await readHostMainLogTail({ getLogDir }, logOptions);
            await assertCurrent();
            return { ...res, scope: 'local' };
          });
        },
      },
      files: createFileToolExecutor(getGhostFsSlot, getPluginHostToolCaller),
      storage: createStorageToolExecutor(getGhostStorageService, getPluginHostToolCaller),
      terminal: createTerminalToolExecutor({ service: getDesktopHostTerminalService(), owner: getActiveDataOwnerPushStamp,
        pending: isAppSessionBoundaryPending, pluginCall: getPluginHostToolCaller, getGhost: findGhostForInstanceId,
        getSession: getTaskActionSession, pluginDirectory: id => ownerScopedUserDataPath('ghost-fs', id), defaultShell: getDefaultShellPref,
        startJob: request => {
          if (backgroundCommandQuitting || isAppSessionBoundaryPending() || !tryGetDbClient() ||
            !deps.isCurrentLocalSessionInstance?.(request.sessionId, request.sessionInstanceId)) {
            throw new Error('STALE_CALLER');
          }
          return getBackgroundCommandService().start(request);
        },
      }),
      github: { call: (sessionId, method, args) => withAccountDataAccess(sessionId, async () => {
        const plugin = !sessionId ? getPluginHostToolCaller() : undefined;
        const historyRemote = deps.historyRemote;
        return callGithubHelper(method, args, {
          sessionId,
          plugin: plugin && { id: plugin.caller.pluginId, assertCurrent: plugin.assertCurrent },
        }, {
          deviceId: getDeviceId(),
          invokeRemote: historyRemote && (async (device, payload) => {
            const assertAccess = historyRemote.captureAccess();
            const reply = await deps.invokeRemote(device, GITHUB_READ_CHANNEL, [payload], {
              preSend: () => { assertAccess(); plugin?.assertCurrent(); },
            });
            assertAccess();
            return reply;
          }),
        });
      }) },
      getSessionProject: readCurrentSessionProject,
      runtimeCapabilities: deps.runtimeCapabilities,
      productHelpDocs: HELP_KNOWLEDGE,
      appUpdate: createAgentAppUpdateCallbacks((sessionId, sessionInstanceId) =>
        deps.isCurrentLocalSessionInstance?.(sessionId, sessionInstanceId) === true),
      logger: createLogger('mcp/cindy_helper'),
      phoneDiagnostics: (context, purpose) => {
        if (!context.sessionId || !deps.isCurrentLocalSessionInstance?.(context.sessionId, context.sessionInstanceId))
          return { ok: false, errorCode: 'PHONE_UNAVAILABLE', message: 'No current local task. Ask the user to export logs from Settings → Developer → Debug logs.' };
        return requestPhoneDiagnosticLogs(context.sessionId, purpose);
      },
      inputHandoff: process.platform !== 'darwin' ? undefined : {
        start: async (context, request) => {
          const ready = await admitInputHandoff(context);
          if (!ready.ok) return ready;
          const problem = await ready.service.checkTarget(request.target).catch(() => null);
          if (problem) return { ok: false, ...problem };
          const result = ready.service.start({
            sessionId: ready.sessionId,
            purpose: request.purpose,
            ...(request.note ? { note: request.note } : {}),
            ...(ready.requester ? { requester: ready.requester } : {}),
            target: request.target,
            ...(request.fields ? { fields: request.fields } : {}),
            ...(request.completeWhen ? { completeWhen: request.completeWhen } : {}),
            ...(request.timeoutMinutes ? { timeoutMinutes: request.timeoutMinutes } : {}),
          });
          return result.ok ? { ok: true, requestId: result.requestId } : result;
        },
        startImage: async (context, request) => {
          const ready = await admitInputHandoff(context);
          if (!ready.ok) return ready;
          const picture = await readHandoffPicture(request.image, context.workingDir, (absPath) => authorizeDesktopSessionPath({
            sessionId: ready.sessionId,
            sessionInstanceId: context.sessionInstanceId,
            workingDir: context.workingDir ?? '',
            path: absPath,
            toolName: 'cindy_helper.request_input_handoff',
            operation: 'read',
          }, deps.getLiveSessionGrantState));
          if (!picture.ok) return picture;
          const result = await ready.service.startImageQr({
            sessionId: ready.sessionId,
            purpose: request.purpose,
            ...(request.note ? { note: request.note } : {}),
            ...(ready.requester ? { requester: ready.requester } : {}),
            image: picture.bytes,
            ...(request.timeoutMinutes ? { timeoutMinutes: request.timeoutMinutes } : {}),
          });
          picture.bytes.fill(0);
          return result.ok ? { ok: true, requestId: result.requestId } : result;
        },
      },
      grokLogin: {
        start: async (context) => {
          if (!context.sessionId || !context.sessionInstanceId
            || !deps.isCurrentGrokLoginCaller?.(context.sessionId, context.sessionInstanceId))
            throw new Error('Stale Grok login caller');
          return startGrokDeviceLogin();
        },
        status: async (context) => {
          if (!context.sessionId || !context.sessionInstanceId
            || !deps.isCurrentGrokLoginCaller?.(context.sessionId, context.sessionInstanceId))
            throw new Error('Stale Grok login caller');
          return grokDeviceLoginStatus();
        },
        cancel: async (context) => {
          if (!context.sessionId || !context.sessionInstanceId
            || !deps.isCurrentGrokLoginCaller?.(context.sessionId, context.sessionInstanceId))
            throw new Error('Stale Grok login caller');
          return cancelGrokDeviceLogin();
        },
      },
      sessionTags: async (callerSessionId, request) => {
        const plugin = getPluginHostToolCaller();
        const result = await executeTaskTags(request, { sessionId: callerSessionId }, plugin?.assertCurrent);
        return ['update', 'delete'].includes(request.action) ? { ...result, sessions: [] } : result;
      },
      ...createProjectToolCallbacks({
        beginProjectImportWait: deps.beginProjectImportWait,
        deviceId: () => getDeviceId(),
        withAccountDataAccess: (sessionId, operation) => {
          const dbClient = tryGetDbClient();
          const plugin = !sessionId ? getPluginHostToolCaller() : undefined;
          return withAccountDataAccess(sessionId, assertCurrent => operation(assertCurrent, () => {
            plugin?.assertCurrent();
            if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient()) throw new Error('Account changed');
          }));
        },
        invokeRemote: (...args) => deps.invokeRemote(...args),
        local: {
          createProject: (...args) => createProject(...args),
          renameProject: (...args) => renameProject(...args),
          removeProject: (...args) => removeProject(...args),
          updateProjectInfo: (...args) => updateProjectInfo(...args),
          resolveAutomaticProjectIcon: (...args) => resolveAutomaticProjectIcon(...args),
        },
      }),
      moveSession: createMoveSession(isSessionInTurn),
      createTaskWorktree: createTaskWorktreeHost(),
      hibernateTaskWorktree: createHibernateTaskWorktreeHost(),
      groupChat: createGroupChatToolCallbacks({
        getService: () => tryGetBotGroupChatService()?.agentTools,
        pluginMarket: {
          async lookup(id) {
            const item = await getPluginMarketService().detail(id, { usage: 'none' });
            return item.pluginId === id && item.sourceType === 'server' ? { scope: item.scope, name: item.name } : null;
          },
        },
        withAccountDataAccess: (id, operation) => withAccountDataAccess(id, operation),
        authorizeGroupLane: (sessionId, botId) => authorizeGroupTool(sessionId, botId, 'owner-action'),
        readLiveGroupSource: sessionId => readGroupToolSource(sessionId),
        replyFollows: groupReplyFollowPort,
        avatar: {
          getSession: getTaskActionSession, t,
          async authorize(id) {
            const input = getSessionInputProvenance(id).input;
            if (!input || !isActiveInputAccountScoped(id)) throw new Error('GROUP_AUTHORIZATION_REQUIRED');
            return authorizeGroupAvatar(id, input.retrySourceClientId ?? input.clientId);
          },
          media: { parseBlobUrl, readFile: readAvatarBlob },
          canRead: (id, hash) => sessionCanRead(hash, id, getDbClient().drizzle),
        },
      }),
      authorizeSkillLearning: async (request, context) => {
        if (!isCindyLearnSkillEnabled()) {
          return {
            ok: false,
            errorCode: 'SKILL_DISABLED',
            message: 'Cindy Learn is disabled in Local Skills.',
          };
        }
        if (!getLearnController()) {
          return {
            ok: false,
            errorCode: 'HOST_NOT_READY',
            message: 'Cindy Learn is not ready yet.',
          };
        }
        const sessionInstanceId = context.sessionInstanceId;
        if (
          !sessionInstanceId
          || !deps.isCurrentLocalSessionInstance?.(request.callerSessionId, sessionInstanceId)
        ) {
          return {
            ok: false,
            errorCode: 'USER_REQUEST_REQUIRED',
            message: 'Cindy Learn is not authorized for this task instance.',
          };
        }
        const authorization = await consumeLearnInvocationGrant(request, sessionInstanceId);
        return authorization.ok
          ? { ok: true, sessionInstanceId }
          : authorization;
      },
      skillLearning: async ({
        callerSessionId,
        input,
        sourceKind,
        hubSlug,
        hubCatalogScope,
      }, authorization) => {
        try {
          if (!isCindyLearnSkillEnabled()) {
            return {
              ok: false,
              errorCode: 'SKILL_DISABLED',
              message: 'Cindy Learn is disabled in Local Skills.',
            };
          }
          const controller = getLearnController();
          if (!controller) {
            return {
              ok: false,
              errorCode: 'HOST_NOT_READY',
              message: 'Cindy Learn is not ready yet.',
            };
          }
          if (!deps.isCurrentLocalSessionInstance?.(
            callerSessionId,
            authorization.sessionInstanceId,
          )) {
            return {
              ok: false,
              errorCode: 'USER_REQUEST_REQUIRED',
              message: 'Cindy Learn is not authorized for this task instance.',
            };
          }
          const { runId } = await controller.startLearn({
            input,
            sourceKind,
            originSessionId: callerSessionId,
            ...(hubSlug ? { hubSlug } : {}),
            ...(hubCatalogScope ? { hubCatalogScope } : {}),
          });
          return { ok: true, runId };
        } catch (err) {
          const rawCode = (err as { code?: unknown })?.code;
          const errorCode =
            typeof rawCode === 'string'
            && ['LEARN_BUSY', 'LEARN_INVALID_STATE', 'INVALID_PARAMS', 'NOT_FOUND'].includes(rawCode)
              ? rawCode
              : 'INTERNAL';
          return {
            ok: false,
            errorCode,
            message: err instanceof Error ? err.message : 'Failed to start Cindy Learn.',
          };
        }
      },
      authorizeCall: authorizeTaskToolCall,
      resolveSurface: async ({ sessionId }) => {
        const dbClient = tryGetDbClient();
        if (!dbClient || isAppSessionBoundaryPending()) return 'restricted';
        const surface = await resolveHelperSurface(dbClient, sessionId);
        if (isAppSessionBoundaryPending() || dbClient !== tryGetDbClient()) return 'restricted';
        return surface;
      },
      sessionQueue: {
        readExpiredSessionInput: async (id, clientId, senderId) => {
          const service = tryGetOrcaCollabService();
          if (!service) throw new Error('Session queue is unavailable');
          return service.readExpiredSessionInput(id, clientId, senderId);
        },
        listSessionQueue: async (sessionId: string, callerSessionId?: string) => {
          const target = splitControlTarget(sessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(callerSessionId, (remote) =>
              remote.listSessionQueue(target.deviceId, target.sessionId)) as ReturnType<NonNullable<XdtHelperMcpDeps['sessionQueue']>['listSessionQueue']>;
          }
          return callerSessionId !== undefined
            ? wrap((service, id: string, caller: string) => service.listSessionQueue(id, caller))(target.sessionId, callerSessionId)
            : wrap((service, id: string) => service.listSessionQueue(id))(target.sessionId);
        },
        listSessionQueuedCounts: wrap((service, sessionIds: string[]) =>
          service.listSessionQueuedCounts(sessionIds)),
      },
      sessionControl: {
        controlSession: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.controlSession({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                action: params.action,
                instructions: params.instructions,
              }), 'REMOTE_RESULT_UNKNOWN');
          }
          return wrap((service, p: { targetSessionId: string; action: 'pause' | 'resume' | 'retry' | 'compact'; instructions?: string }) =>
            service.controlSession(p))({ targetSessionId: target.sessionId, action: params.action, ...(params.instructions !== undefined ? { instructions: params.instructions } : {}) });
        },
        updateQueuedMessage: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.updateQueuedMessage({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                queuedMessageId: params.queuedMessageId,
                message: params.message,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['updateQueuedMessage']>;
          }
          return wrap((service, p: typeof params) => service.updateSessionQueuedMessage(p))({ ...params, targetSessionId: target.sessionId });
        },
        cancelQueuedMessage: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.cancelQueuedMessage({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                queuedMessageId: params.queuedMessageId,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['cancelQueuedMessage']>;
          }
          return wrap((service, p: typeof params) => service.cancelSessionQueuedMessage(p))({ ...params, targetSessionId: target.sessionId });
        },
        steerQueuedMessage: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.steerQueuedMessage({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                queuedMessageId: params.queuedMessageId,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['steerQueuedMessage']>;
          }
          return wrap((service, p: typeof params) => service.steerSessionQueuedMessage(p))({ ...params, targetSessionId: target.sessionId });
        },
        moveQueuedMessage: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.moveQueuedMessage({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                queuedMessageId: params.queuedMessageId,
                position: params.position,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['moveQueuedMessage']>;
          }
          return wrap((service, p: typeof params) => service.moveSessionQueuedMessage(p))({ ...params, targetSessionId: target.sessionId });
        },
        holdQueuedMessage: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.holdQueuedMessage({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                callerSessionId: params.callerSessionId,
                queuedMessageId: params.queuedMessageId,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['holdQueuedMessage']>;
          }
          return wrap((service, p: typeof params) => service.holdSessionQueuedMessage(p))({ ...params, targetSessionId: target.sessionId });
        },
        releaseQueueHold: wrap((service, params) => service.releaseSessionQueueHold(params)),
        steerSession: async (params) => {
          type SteerResult = Awaited<ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['steerSession']>>;
          type SteerAttempt =
            | { ok: true; queuedMessageId: string }
            | { ok: false; errorCode: string; message: string; data?: Record<string, unknown>; movedTo?: TaskMovedTo };
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          const steerRemote = (deviceId: string, sessionId: string) =>
            runRemoteControl(params.callerSessionId, (remote) =>
              remote.steerSession({
                deviceId,
                sessionId,
                callerSessionId: params.callerSessionId,
                message: params.message,
              }), 'DELIVERY_UNKNOWN') as Promise<SteerAttempt>;
          const steerLocal = (sessionId: string) =>
            wrap((service, p: typeof params) => service.steerSession(p))({ ...params, targetSessionId: sessionId }) as Promise<SteerAttempt>;
          let next: TaskMovedTo | undefined;
          let result: SteerAttempt;
          if (target.remote) {
            result = await steerRemote(target.deviceId, target.sessionId);
            if (!result.ok && result.errorCode === 'TASK_MOVED') next = result.movedTo;
          } else {
            const moved = movedTaskRejection(target.sessionId);
            if (!moved) return (await steerLocal(target.sessionId)) as SteerResult;
            result = moved;
            next = moved.movedTo;
          }
          let followed: TaskMovedTo | undefined;
          for (let hop = 1; next && hop <= MAX_TASK_MOVE_HOPS; hop++) {
            followed = next;
            next = undefined;
            if (followed.deviceId === getDeviceId()) {
              const moved = movedTaskRejection(followed.sessionId);
              if (moved) {
                result = moved;
                next = moved.movedTo;
                continue;
              }
              result = await steerLocal(followed.sessionId);
              break;
            }
            result = await steerRemote(followed.deviceId, followed.sessionId);
            if (!result.ok && result.errorCode === 'TASK_MOVED') next = result.movedTo;
          }
          if (!followed) return result as SteerResult;
          const settled = result.ok ? result : { ok: false as const, errorCode: result.errorCode, message: result.message,
            ...(result.data ? { data: result.data } : {}) };
          return { ...settled, movedTo: movedReceipt(followed) } as SteerResult;
        },
        stopSessionTurn: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.stopSessionTurn(target.deviceId, target.sessionId), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['stopSessionTurn']>;
          }
          return wrap((service, p: { targetSessionId: string }) => service.stopSessionTurn(p))({ targetSessionId: target.sessionId });
        },
        getSessionRuntime: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.getSessionRuntime(target.deviceId, target.sessionId)) as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['getSessionRuntime']>;
          }
          return wrap((service, p: { targetSessionId: string }) => service.getLocalSessionRuntime(p))({ targetSessionId: target.sessionId });
        },
        getSessionContextWindow: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.getSessionContextWindow(target.deviceId, target.sessionId)) as ReturnType<NonNullable<NonNullable<XdtHelperMcpDeps['sessionControl']>['getSessionContextWindow']>>;
          }
          return wrap((service, p: { targetSessionId: string }) => service.getSessionContextWindow(p))({ targetSessionId: target.sessionId });
        },
        setSessionContextWindow: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.setSessionContextWindow({ deviceId: target.deviceId, sessionId: target.sessionId, window: params.window }),
              'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<NonNullable<XdtHelperMcpDeps['sessionControl']>['setSessionContextWindow']>>;
          }
          return wrap((service, p: { targetSessionId: string; window: typeof params.window }) => service.setSessionContextWindow(p))({
            targetSessionId: target.sessionId,
            window: params.window,
          });
        },
        setSessionRuntime: async (params) => {
          const target = splitControlTarget(params.targetSessionId);
          if (!target.ok) return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: target.message };
          if (target.remote) {
            return runRemoteControl(params.callerSessionId, (remote) =>
              remote.setSessionRuntime({
                deviceId: target.deviceId,
                sessionId: target.sessionId,
                expectedGeneration: params.expectedGeneration,
                patch: params.patch,
              }), 'REMOTE_RESULT_UNKNOWN') as ReturnType<NonNullable<XdtHelperMcpDeps['sessionControl']>['setSessionRuntime']>;
          }
          return wrap((service, p: { targetSessionId: string; expectedGeneration?: number; patch: typeof params.patch }) =>
            service.setSessionRuntime(p))({
            targetSessionId: target.sessionId,
            expectedGeneration: params.expectedGeneration,
            patch: params.patch,
          });
        },
      },
      setCurrentSessionTitle: async ({ sessionId, title, mode }) => {
        if (!tryGetDbClient()) {
          return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
        }
        try {
          if (mode === 'auto') {
            return await autoRenameSessionTitleInDb(sessionId, title);
          }
          const updated = await patchSessionMetaInDb(sessionId, { title });
          return { ok: true, sessionId: updated.id, title: updated.title ?? title };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isIpcError(err) && err.code === 'NOT_FOUND') {
            return { ok: false, errorCode: err.code, message };
          }
          return { ok: false, errorCode: 'INTERNAL', message };
        }
      },
      askUserQuestionAsync: deps.askUserQuestionAsync,
      manageUserQuestions: deps.manageUserQuestions,
      sessionImport: sessionImportCallbacks,
      sessionShare: {
        export: (params, context) => withAccountDataAccess(context.sessionId, () => sessionShare.export(params, context)),
        import: (params, context) => withAccountDataAccess(context.sessionId, () => sessionShare.import(params, context)),
      },
      renameSessions: async ({ changes, dryRun }) => {
        if (!tryGetDbClient()) {
          return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
        }
        try {
          const preSend = getPluginHostToolCaller()?.assertCurrent;
          const renamed = await renameSessionTitlesInDb(changes, dryRun, assertTaskActionCurrent, preSend);
          return { ok: true, changes: renamed };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isIpcError(err)) {
            if (err.code === 'NOT_FOUND' || err.code === 'PRECONDITION_FAILED') {
              return { ok: false, errorCode: err.code, message };
            }
            if (err.code === 'INVALID_PARAMS') {
              return { ok: false, errorCode: 'INVALID_ARGS', message };
            }
          }
          return { ok: false, errorCode: 'INTERNAL', message };
        }
      },
      setRemoteSessionsStatus: deps.historyRemote
        ? createRemoteSessionsStatusSetter({ captureAccess: deps.historyRemote.captureAccess, invoke: deps.invokeRemote })
        : undefined,
      deleteSession: ({ sessionId, callerSessionId }) => withAccountDataAccess(callerSessionId, async assertCurrent => {
        await assertTaskActionCurrent();
        await assertCurrent();
        const split = sessionId.indexOf('::');
        if (split > 0) {
          if (!deps.historyRemote) return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task control is unavailable.' };
          const setRemoteStatus = createRemoteSessionsStatusSetter({
            captureAccess: deps.historyRemote.captureAccess,
            captureTargetAccess: deps.captureRemoteControlTargetAccess,
            invoke: deps.invokeRemote,
          });
          const result = await setRemoteStatus({
            deviceId: sessionId.slice(0, split), sessionIds: [sessionId.slice(split + 2)], status: 'deleted',
          });
          return result.ok ? { ok: true as const, sessionId, status: 'deleted' as const } : result;
        }
        try {
          const guard = captureTaskActionSyncGuard();
          const row = await getSessionRowSnapshotStrict(sessionId);
          await assertCurrent();
          await patchSessionMetaInDb(sessionId, {
            status: 'deleted', ...(row?.sideChatPromoted && { deleteTarget: 'task' as const }),
          }, { beforeWrite: guard });
          return { ok: true as const, sessionId, status: 'deleted' as const };
        } catch (error) {
          return { ok: false as const, errorCode: isIpcError(error) ? error.code : 'INTERNAL', message: error instanceof Error ? error.message : 'Task deletion failed.' };
        }
      }),
      sessionHistory: params => withAccountDataAccess(params.callerSessionId, async assertCurrent => {
        await assertTaskActionCurrent();
        await assertCurrent();
        const split = params.sessionId.indexOf('::');
        const remote = split > 0;
        try {
          let result: { id: string };
          const forkRequest = params.kind === 'fork' && params.requestId ? {
            version: 1 as const, action: params.checkResult ? 'status' as const : 'create' as const,
            requestId: params.requestId, sourceSessionId: remote ? params.sessionId.slice(split + 2) : params.sessionId,
            messageClientId: params.messageClientId, ...(params.target ? { target: params.target } : {}),
          } : undefined;
          if (forkRequest) {
            let receipt;
            if (remote) {
              if (!deps.historyRemote) return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task control is unavailable.' };
              const access = deps.historyRemote.captureAccess();
              const action = captureTaskActionSyncGuard();
              const response = await deps.invokeRemote(params.sessionId.slice(0, split), MAKER_INVOKE.FORK,
                [forkRequest], { preSend: () => { access(); action?.(); } });
              await assertCurrent();
              if (!response.ok) return { ok: false as const, ...remoteSessionMutationFailure(response.error.code, response.error.message) };
              receipt = response.result as import('@cindy/maker-shared/fork-request').ForkReceipt<{ id: string }>;
            } else receipt = await forkTaskAtMessage(params.sessionId, params.messageClientId, forkRequest);
            if (!receipt || receipt.state !== 'complete' || !receipt.session) {
              const terminalFailure = receipt?.state === 'failed' || receipt?.state === 'not-sent';
              return {
                ok: false as const, errorCode: terminalFailure ? 'FORK_FAILED' : 'REMOTE_RESULT_UNKNOWN',
                message: terminalFailure
                  ? `Fork request ${params.requestId}: ${receipt.state}. No child task was created; you may retry with a new request_id.`
                  : `Fork request ${params.requestId}: ${receipt?.state ?? 'unsupported'}. Query the same request_id; do not resend a native write with a new ID.`,
              };
            }
            return { ok: true as const, sessionId: remote ? `${params.sessionId.slice(0, split)}::${receipt.session.id}` : receipt.session.id,
              forkOutcome: receipt.outcome };
          }
          if (remote) {
            if (!deps.historyRemote) return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task control is unavailable.' };
            const access = deps.historyRemote.captureAccess();
            const action = captureTaskActionSyncGuard();
            const response = await deps.invokeRemote(params.sessionId.slice(0, split),
              params.kind === 'fork' ? MAKER_INVOKE.FORK : MAKER_INVOKE.REWIND_COMMIT,
              [params.sessionId.slice(split + 2), params.messageClientId, ...(params.kind === 'rewind'
                ? [{ stopIfRunning: params.stopIfRunning, allowFileRestore: params.allowFileRestore }] : [])],
              { preSend: () => { access(); action?.(); } });
            await assertCurrent();
            if (!response.ok) return { ok: false as const, ...remoteSessionMutationFailure(response.error.code, response.error.message) };
            const row = response.result as { id?: unknown } | null;
            if (!row || typeof row.id !== 'string' || (params.kind === 'rewind' && row.id !== params.sessionId.slice(split + 2)))
              return { ok: false as const, ...remoteSessionMutationFailure('UNKNOWN', '') };
            result = { id: `${params.sessionId.slice(0, split)}::${row.id}` };
          } else {
            result = params.kind === 'fork'
              ? await forkTaskAtMessage(params.sessionId, params.messageClientId)
              : await commitTaskRewind(params.sessionId, params.messageClientId,
                { stopIfRunning: params.stopIfRunning, allowFileRestore: params.allowFileRestore });
          }
          return { ok: true as const, sessionId: result.id };
        } catch (error) {
          if (remote) return { ok: false as const, ...remoteSessionMutationFailure(error instanceof DeviceLinkError ? error.code : 'IPC_ERROR',
            error instanceof Error ? error.message : '', error instanceof DeviceLinkError && !error.inFlight) };
          const code = (error as { code?: unknown }).code;
          return { ok: false as const, errorCode: typeof code === 'string' ? code : 'INTERNAL', message: error instanceof Error ? error.message : 'Task history operation failed.' };
        }
      }),
      setSessionsStatus: async ({ sessionIds, status, onlyIfSafe }) => {
        if (!tryGetDbClient()) {
          return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
        }
        try {
          if (status === 'archived' && onlyIfSafe) {
            const { changed, skipped } = await archiveSessionsSafely(sessionIds, {
              beforeMutation: assertTaskActionCurrent,
            });
            return { ok: true, changed, skipped };
          }
          const changed = await setSessionsStatusInDb(sessionIds, status, {
            isBusyForArchive: isTaskBusyForArchive,
            beforeMutation: assertTaskActionCurrent,
          });
          return { ok: true, changed };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isIpcError(err)) {
            if (err.code === 'NOT_FOUND' || err.code === 'PRECONDITION_FAILED') {
              return { ok: false, errorCode: err.code, message };
            }
          }
          return { ok: false, errorCode: 'INTERNAL', message };
        }
      },
      setSessionsPinned: async ({ deviceId, sessionIds, pinned }) => {
        const changed: { sessionId: string }[] = [];
        const fail = (index: number, errorCode: string, message: string) => ({
          ok: false as const, errorCode, message, changed, failedSessionId: sessionIds[index],
          remainingSessionIds: sessionIds.slice(index + 1),
        });
        if (deviceId) {
          if (!deps.historyRemote) return fail(0, 'REMOTE_UNSUPPORTED', '当前宿主不支持远程置顶。');
          const patch = createRemoteSessionsPatcher({ captureAccess: deps.historyRemote.captureAccess, invoke: deps.invokeRemote });
          return patch(deviceId, sessionIds, { pinnedAt: pinned ? new Date().toISOString() : null });
        }
        const db = getCurrentDbClientSnapshot();
        if (!db || isAppSessionBoundaryPending()) return fail(0, 'HOST_NOT_READY', 'localDb not ready');
        const owner = activeOwnerScopeKey();
        const checkAction = captureTaskActionSyncGuard();
        const beforeWrite = () => {
          if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== db) {
            throw createIpcError('PRECONDITION_FAILED', '账号或数据库已切换，当前项及后续项未执行。');
          }
          checkAction?.();
        };
        for (const [index, sessionId] of sessionIds.entries()) {
          try {
            await assertTaskActionCurrent();
            beforeWrite();
            const row = await patchSessionMetaInDb(sessionId, { pinnedAt: pinned ? new Date().toISOString() : null }, { beforeWrite });
            if ((row.pinnedAt != null) !== pinned) return fail(index, 'PRECONDITION_FAILED', '目标任务的置顶状态已再次变化。');
            changed.push({ sessionId });
          } catch (error) {
            const code = isIpcError(error) ? error.code : taskActionRevocationCode(error) ?? 'INTERNAL';
            return fail(index, code, error instanceof Error ? error.message : String(error));
          }
        }
        return { ok: true, changed };
      },
      setSessionsSnooze: async ({ sessionIds, snoozedUntil }) => {
        if (!tryGetDbClient()) {
          return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready', changed: [] };
        }
        const codeOf = (err: unknown) => isIpcError(err) && ['NOT_FOUND', 'PRECONDITION_FAILED', 'INVALID_PARAMS'].includes(err.code)
          ? (err.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : err.code) : 'INTERNAL';
        try {
          const guard = captureTaskActionSyncGuard();
          const { changed, error } = await setSessionsSnoozeInDb(sessionIds, snoozedUntil, assertTaskActionCurrent, guard);
          if (!error) return { ok: true, changed };
          const index = sessionIds.indexOf(error.sessionId);
          return {
            ok: false, errorCode: codeOf(error.cause), changed,
            message: error.cause instanceof Error ? error.cause.message : String(error.cause),
            failedSessionId: error.sessionId, remainingSessionIds: sessionIds.slice(index + 1),
          };
        } catch (err) {
          return { ok: false, errorCode: codeOf(err), message: err instanceof Error ? err.message : String(err), changed: [] };
        }
      },
      setRemoteSessionsSnooze: deps.historyRemote
        ? createRemoteSessionsSnoozeSetter({ captureAccess: deps.historyRemote.captureAccess, invoke: deps.invokeRemote })
        : undefined,
      completeSessions: createDesktopCompleteSessionsHandler({
        historyRemote: deps.historyRemote,
        invokeRemote: deps.invokeRemote,
        withAccountDataAccess,
      }),
      openSession: createDesktopOpenSessionHandler({
        historyRemote: deps.historyRemote,
        invokeRemote: deps.invokeRemote,
        withAccountDataAccess,
      }),
      isLocalTaskDevice: device => device === getDeviceId() || device === getSelfDeviceId(),
      taskModelSnapshot: async (context, device, provider) => {
        const id = context.sessionId;
        const denied = { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Catalog unavailable' } as const;
        if (!id || context.hostCaller || getPluginHostToolCaller()) return denied;
        const captured = sharedTaskCallerAccess.caller(context);
        const current = () => {
          const live = sharedTaskCallerAccess.caller(context);
          return live.key === captured.key && live.current && live.accountScoped && isActiveInputAccountScoped(id)
            && !isSessionSharedTaskActive(id);
        };
        if (!current()) return denied;
        return withAccountDataAccess(id, async assertCurrent => {
          const row = await getSessionRowSnapshotStrict(id);
          if (!row || row.status !== 'active' || row.source === 'plugin' || row.source === 'plugin-page'
            || row.source === 'shared' || row.remoteHostId || !current()) return denied;
          const group = await sharedTaskCallerAccess.captureGroupAccess(context);
          await assertCurrent();
          group?.assertCurrent();
          const service = tryGetOrcaCollabService();
          if (!service || !current()) return denied;
          const result = await service.listAvailableModels({
            callerSessionId: id, executionDeviceId: device, agentDeviceId: provider === 'local' ? null : provider,
            snapshotOnly: true, omitLocations: true, includeHostRoutedPluginEngines: true,
          });
          await assertCurrent();
          group?.assertCurrent();
          if (!current()) return denied;
          if (!result.ok) return result;
          const callerPluginProviderId = isPluginEngineKind(row.agentKind) && row.providerId?.trim()
            ? row.providerId.trim()
            : undefined;
          return callerPluginProviderId ? { ...result, callerPluginProviderId } : result;
        });
      },
      listAvailableModels: async params => {
        const id = params.callerSessionId;
        if (id && isSessionSharedTaskActive(id))
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
        return withAccountDataAccess(id, async assertCurrent => {
          const svc = tryGetOrcaCollabService();
          if (!svc) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Model catalog is not ready' };
          const { overview, ...query } = params;
          const request = {
            ...query,
            includeHostRoutedPluginEngines: Boolean(id && !getPluginHostToolCaller()),
          };
          if (!overview) return svc.listAvailableModels(request);
          const canRead = () => id && !getPluginHostToolCaller() && !isSessionSharedTaskActive(id)
            && !isSharedGuestTurnActive(id) && isActiveInputAccountScoped(id)
            && readChannelToolScope({ sessionId: id, sessionInstanceId: getTaskActionSession(id)?.instanceId })?.requesterIsOwner !== false;
          const caller = id && await getSessionRowSnapshotStrict(id);
          if (!id || !caller || caller.status !== 'active' || caller.source === 'plugin' || caller.source === 'plugin-page'
            || caller.source === 'shared' || caller.remoteHostId || !canRead()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Account data unavailable' };
          const result = await svc.listAvailableModels({ ...request, snapshotOnly: true });
          if (!result.ok) return result;
          await assertCurrent();
          const selfDeviceId = getDeviceId();
          const local = !params.executionDeviceId || params.executionDeviceId === 'local' || params.executionDeviceId === selfDeviceId;
          const context = local ? await desktopCatalogContext(overview, id, result.locations ?? []) : undefined;
          await assertCurrent();
          if (!canRead()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Account data unavailable' };
          return { ok: true, overview: describeModelCatalog(params, result, context, selfDeviceId) };
        });
      },
      sessionUrl: (sessionId) => buildHistorySessionDeepLink(sessionId, getDeviceId()),
      ...(remoteSessionHandoff
        ? {
            sendToRemoteSession: guardSharedTaskDispatch(params => params.dispatcherSessionId, async ({ deviceId, sessionId, message, delivery, dispatcherSessionId, silent }) => {
              const first = await remoteSessionHandoff({ deviceId, sessionId }, {
                message,
                ...(delivery === 'steer' ? { delivery: 'steer' as const } : {}),
                sender: () => remoteHandoffSender(dispatcherSessionId),
                ...(silent === true ? { silent: true } : {}),
              });
              const result = !first.ok && first.errorCode === 'TASK_MOVED' && first.movedTo
                ? await deliverToMovedTask(first.movedTo, { message, delivery, dispatcherSessionId, silent })
                : first;
              const { movedTo, ...settled } = 'movedTo' in result ? result : { ...result, movedTo: undefined };
              const outcome = withReplyAccessPrompt(settled, dispatcherSessionId, movedTo?.deviceId ?? deviceId);
              const moved = movedTo ? { movedTo: movedReceipt(movedTo) } : {};
              if (!outcome.ok) return { ...outcome, ...moved };
              if (outcome.wakeKind === 'created') return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Unexpected creation receipt for an existing task.', ...moved };
              await reportGroupTaskResumed(dispatcherSessionId, movedTo ?? { deviceId, sessionId },
                outcome.targetTitle || normalizeAutoTitle(message), silent);
              return { ...outcome, wakeKind: outcome.wakeKind, ...moved };
            }),
          }
        : {}),
      turnNotification: {
        setCurrentTurnNotification: ({ sessionId, mode }) => {
          const svc = tryGetOrcaCollabService();
          if (!svc) {
            return { ok: false, errorCode: 'HOST_NOT_READY', message: 'session service not initialized' };
          }
          return svc.setCurrentTurnNotification({ sessionId, mode });
        },
      },
      sendToSharedTask: runAgentDispatchAsOwner(params => params.context.sessionId,
        createSharedTaskDelivery({ ...sharedTaskCallerAccess, invoke: deps.invokeRemote, assertActionCurrent: assertTaskActionCurrent })),
      supportsFileHandoff: true,
      sendToSessionCreateDeduplicator: getDesktopSendToSessionCreateDeduplicator(),
      sendToSessionCreateBreaker: getDesktopSendToSessionCreateBreaker(),
      sendToSession: guardSharedTaskDispatch(params => params.dispatcherSessionId, async ({
        filePaths,
        expiresAtMs,
        device,
        targetSessionId,
        message,
        delivery,
        dispatcherSessionId,
        title,
        useWorktree,
        baseRef,
        sparseProfile,
        workingDir,
        projectDir,
        agentKind,
        model,
        providerId,
        modelGroup,
        effort,
        fast,
        agentDeviceId,
        silent,
        signal,
        onLocalSessionAllocationChanged,
      }) => {
        if (signal?.aborted) {
          return { ok: false, errorCode: 'REQUEST_CANCELLED', message: 'Task creation cancelled by caller.' };
        }
        if (!targetSessionId && device && device !== 'local' && device !== getDeviceId()) {
          const checkedBaseRef = checkWorktreeBaseRefArg(baseRef, useWorktree);
          if (!checkedBaseRef.ok) return { ok: false, errorCode: 'INVALID_ARGS', message: checkedBaseRef.message };
          if (
            modelGroup !== undefined
            && (agentKind !== undefined || model !== undefined || providerId !== undefined || agentDeviceId !== undefined)
          ) {
            return {
              ok: false,
              errorCode: 'INVALID_ARGS',
              message: 'model_group 不能与 agent_kind / model / provider_id / provider_device_id 同时提供。',
            };
          }
          if (providerId !== undefined && agentKind !== 'acp')
            return { ok: false, errorCode: 'INVALID_ARGS', message: 'provider_id 仅支持本机供应商连接；远程新建任务时仅用于插件引擎(agent_kind="acp")。' };
          if (agentKind === 'acp') {
            if (!providerId || !pluginEngineKeyFromProviderId(providerId)) {
              return {
                ok: false,
                errorCode: 'INVALID_ARGS',
                message: 'agent_kind "acp" requires provider_id (acp-plugin:...) from list_available_models plugin_engines',
              };
            }
          }
          if (!remoteSessionHandoff || !dispatcherSessionId)
            return { ok: false, errorCode: 'REMOTE_UNSUPPORTED', message: 'Remote task creation is unavailable in this host.' };
          const id = randomUUID();
          const qualifiedId = `${device}::${id}`;
          let recordCreation: Awaited<ReturnType<typeof captureBotCreatedTaskResponsibility>> = null;
          const openedByPlugin = captureRemotePluginTaskOpener(dispatcherSessionId);
          const hasExplicitRemoteRoute = agentKind !== undefined || model !== undefined
            || providerId !== undefined || modelGroup !== undefined || agentDeviceId !== undefined;
          let sourceRow: {
            permissionMode: string;
            agentKind: string;
            providerId: string | null;
            model: string;
            effort: string | null;
          } | undefined;
          const create = () => remoteSessionHandoff({ deviceId: device, sessionId: id }, {
            message, sender: () => remoteHandoffSender(dispatcherSessionId, 'create'),
            ...(silent === true ? { silent: true } : {}),
            create: async () => {
              if (isSessionSharedTaskActive(dispatcherSessionId)) throw new Error('Shared tasks cannot create remote tasks');
              const [source] = await getDbClient().drizzle.select({
                permissionMode: sessions.permissionMode,
                agentKind: sessions.agentKind,
                providerId: sessions.providerId,
                model: sessions.model,
                effort: sessions.effort,
              }).from(sessions).where(eq(sessions.id, dispatcherSessionId)).limit(1);
              if (!source) throw new Error('Source task is unavailable');
              sourceRow = source;
              recordCreation = await captureBotCreatedTaskResponsibility(dispatcherSessionId, { remoteDeviceId: device });
              return { title: title?.trim() || undefined, projectDir, workingDir,
                useWorktree, ...(baseRef !== undefined ? { baseRef } : {}),
                ...(sparseProfile !== undefined ? { sparseProfile } : {}),
                ...(modelGroup !== undefined ? { modelGroup } : {}),
                agentKind, ...(agentKind === 'acp' && providerId ? { providerId } : {}), model, effort, fast, agentDeviceId,
                permissionMode: permissionModeOrAsk(source.permissionMode) };
            },
            ...(!hasExplicitRemoteRoute ? {
              resolveInheritedAcpCreation: () => probeInheritedRemoteAcpCreation({
                source: sourceRow,
                overrides: { agentKind, model, providerId, modelGroup, agentDeviceId, effort, fast },
                readRemotePluginEngines: async ({ snapshotOnly }) => {
                  const service = tryGetOrcaCollabService();
                  if (!service) return { ok: false };
                  return service.listAvailableModels({
                    callerSessionId: dispatcherSessionId,
                    executionDeviceId: device,
                    agentDeviceId: null,
                    agent: 'acp',
                    ...(snapshotOnly ? { snapshotOnly: true, omitLocations: true } : {}),
                  });
                },
              }),
            } : {}),
          });
          const result = withReplyAccessPrompt(await withRemotePluginTaskCreation(qualifiedId, openedByPlugin, create), dispatcherSessionId, device);
          if (!result.ok) return { ok: false, errorCode: result.errorCode, message: result.message,
            ...replyAccessReceipt(result),
            ...(['DELIVERY_UNKNOWN', 'CREATED_NOT_DELIVERED'].includes(result.errorCode)
              ? { recoverySessionId: qualifiedId, message: `${result.message} Recovery target_session_id: ${qualifiedId}. Do not repeat create.` } : {}) };
          const accepted = {
            ...result,
            ...(result.worktreeStatus === 'provisioning'
              ? { wakeKind: 'provisioning' as const, worktreeStatus: 'provisioning' as const }
              : {}),
            targetSessionId: qualifiedId,
            targetDeviceId: device,
            ...(result.agentDeviceId !== undefined ? { providerDeviceId: result.agentDeviceId } : {}),
          };
          reportGroupTaskCreated(dispatcherSessionId, {
            taskId: id,
            deviceId: device,
            title: result.targetTitle || title?.trim() || normalizeAutoTitle(message),
            ...(silent === true ? { silent: true } : {}),
          });
          if (recordCreation) {
            try { await (recordCreation as (sessionId: string) => Promise<void>)(qualifiedId); }
            catch { return { ...accepted, responsibilityRecorded: false }; }
          }
          return accepted;
        }
        const moved = targetSessionId ? movedTaskRejection(targetSessionId) : null;
        if (moved) {
          if (filePaths?.length) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
            message: 'File handoffs require an existing task on this computer; moved tasks are not supported.' };
          if (!moved.movedTo) return { ok: false, errorCode: moved.errorCode, message: moved.message };
          if (expiresAtMs !== undefined)
            return { ok: false, errorCode: moved.errorCode, message: `${moved.message} expires_at only applies to tasks on this computer.`,
              movedTo: movedReceipt(moved.movedTo) };
          if (isTaskActionAdmittedByReceiptRoute())
            return { ok: false, errorCode: moved.errorCode, message: `${moved.message} This reply was admitted only as a receipt to the dispatching task on this computer, so it was not forwarded to the new location. Send it to the new target_session_id if it should still go there; that send uses the normal task permission.`,
              movedTo: movedReceipt(moved.movedTo) };
          const delivered = await deliverToMovedTask(moved.movedTo, { message, delivery, dispatcherSessionId, silent });
          const result = withReplyAccessPrompt(delivered, dispatcherSessionId, delivered.movedTo?.deviceId ?? moved.movedTo.deviceId);
          if (!result.ok) return { ok: false, errorCode: result.errorCode, message: result.message,
            ...(result.movedTo ? { movedTo: movedReceipt(result.movedTo) } : {}),
            ...replyAccessReceipt(result as { replyAccess?: ReplyAccessBlock; replyAccessPrompt?: true }) };
          const receipt = movedReceipt(result.movedTo);
          if (result.wakeKind === 'created')
            return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Unexpected creation receipt for an existing task.', movedTo: receipt };
          await reportGroupTaskResumed(dispatcherSessionId, result.movedTo, result.targetTitle || normalizeAutoTitle(message), silent);
          return {
            ok: true,
            targetSessionId: receipt.targetSessionId,
            ...(result.movedTo.deviceId !== getDeviceId() ? { targetDeviceId: result.movedTo.deviceId } : {}),
            agentKind: result.agentKind,
            wakeKind: result.wakeKind,
            ...(result.queuedMessageId ? { queuedMessageId: result.queuedMessageId } : {}),
            ...(result.steerFallbackReason ? { steerFallbackReason: result.steerFallbackReason } : {}),
            targetTitle: result.targetTitle,
            targetLastUserSendAt: result.targetLastUserSendAt,
            movedTo: receipt,
            ...replyAccessReceipt(result as { replyAccess?: ReplyAccessBlock; replyAccessPrompt?: true }),
          };
        }
        const svc = tryGetOrcaCollabService();
        if (!svc) {
          return { ok: false, errorCode: 'HOST_NOT_READY', message: 'orca collab service not initialized' };
        }
        let finishCreation: (() => void) | undefined;
        try {
          const hasExecutionOverrides =
            agentKind !== undefined
            || model !== undefined
            || providerId !== undefined
            || effort !== undefined
            || fast !== undefined;
          const recordCreation = targetSessionId ? null : await captureBotCreatedTaskResponsibility(dispatcherSessionId);
          if (signal?.aborted) {
            return { ok: false, errorCode: 'REQUEST_CANCELLED', message: 'Task creation cancelled by caller.' };
          }
          const result = await svc.sendToSession({
            sourceFiles: filePaths,
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
            targetSessionId,
            message,
            ...(targetSessionId && delivery === 'steer' ? { delivery: 'steer' as const } : {}),
            dispatcherSessionId,
            title,
            useWorktree,
            ...(baseRef !== undefined ? { baseRef } : {}),
            ...(sparseProfile !== undefined ? { sparseProfile } : {}),
            workingDir,
            projectDir,
            ...(hasExecutionOverrides
              ? {
                  execution: {
                    agentKind,
                    model,
                    ...(providerId !== undefined ? { providerId } : {}),
                    effort,
                    fastMode: fast,
                  },
                }
              : {}),
            ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
            ...(modelGroup !== undefined ? { modelGroup } : {}),
            ...(silent === true ? { silent: true } : {}),
            ...(signal ? { signal } : {}),
            ...(onLocalSessionAllocationChanged ? { onLocalSessionAllocationChanged } : {}),
          }, true, recordCreation ? (childId) => {
            finishCreation = beginTeammateTaskCreation(childId);
          } : undefined);
          const localCreated = result.ok && (result.wakeKind === 'created' || result.wakeKind === 'provisioning');
          if (localCreated && dispatcherSessionId) {
            reportGroupTaskCreated(dispatcherSessionId, {
              taskId: result.targetSessionId,
              deviceId: null,
              title: result.targetTitle || title?.trim() || normalizeAutoTitle(message),
              ...(silent === true ? { silent: true } : {}),
            });
          } else if (result.ok && targetSessionId) {
            await reportGroupTaskResumed(dispatcherSessionId, { sessionId: result.targetSessionId, deviceId: null },
              result.targetTitle || normalizeAutoTitle(message), silent);
          }
          if (localCreated && recordCreation) {
            try { await recordCreation(result.targetSessionId); }
            catch { return { ...result, responsibilityRecorded: false }; }
          }
          return result;
        } catch (err) {
          const errorCode = err instanceof TaskActionAuthorizationError ? err.code : 'INTERNAL';
          return { ok: false, errorCode, message: err instanceof Error ? err.message : String(err) };
        } finally {
          finishCreation?.();
        }
      }),
      botMessaging: {
        sendToUser: async (params) => {
          const svc = tryGetBotDirectMessageService();
          if (!svc) return { ok: false, errorCode: 'HOST_NOT_READY', message: t('groupTools.privateUnavailable') };
          return svc.sendToUser(params);
        },
        listAgents: async ({ callerSessionId }) => {
          if (isSessionSharedTaskActive(callerSessionId)) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
          const svc = tryGetBotDirectMessageService();
          if (!svc) return { ok: false, errorCode: 'HOST_NOT_READY', message: 'Buddy service is not ready' };
          return svc.listAgents(callerSessionId);
        },
      },
      botDmThreads: createBotDmThreadToolCallbacks({
        capture(context) {
          const id = context.sessionId;
          if (!id) return;
          const owner = activeOwnerScopeKey();
          const input = getTaskActionInputState(id);
          const ownerCurrent = () => !isHostClientMode() && !isAppSessionBoundaryPending() && owner === activeOwnerScopeKey();
          const current = () => {
            const live = getTaskActionInputState(id);
            return ownerCurrent() && live.key === input.key && live.boundary === input.boundary &&
              getTaskActionSession(id)?.instanceId === context.sessionInstanceId && isActiveInputAccountScoped(id) &&
              !isSessionSharedTaskActive(id) && !isSharedGuestTurnActive(id);
          };
          if (!current()) return;
          return {
            assertOwnerCurrent() { if (!ownerCurrent()) throw new Error('Private conversation owner changed'); },
            assertCurrent() { if (!current()) throw new Error('Private conversation caller changed'); },
          };
        },
        createPorts: guard => ({
          ...createBotPermissionSync({ getMakerIfReady: () => getMakerIfReady(), broadcastSessionPatched }, { guard }),
          userDataDir: ownerScopedUserDataPath(),
          readPrimaryRoute: config => readEffectiveBotPrimaryRoute(config),
          onAnchor: message => broadcastMessageRow(message.sessionId, message),
          onCreated: id => emitSessionCreated(id),
        }),
      }),
      ...(deps.machineDirectory ? { machines: {
        requestRemoteControl: async ({ callerSessionId, deviceId, purpose }: { callerSessionId: string; deviceId: string; purpose: string }) => {
          if (isSessionSharedTaskActive(callerSessionId) || isAppSessionBoundaryPending()) {
            return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Not available in this task' };
          }
          const { requestRemoteControlConsent } = await import('../device-link/index.js');
          const status = await requestRemoteControlConsent(deviceId, purpose);
          return { ok: true as const, status };
        },
        wakeMachine: async ({ callerSessionId, deviceId }: { callerSessionId: string; deviceId: string }) => {
          if (isSessionSharedTaskActive(callerSessionId) || isAppSessionBoundaryPending()) {
            return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Not available in this task' };
          }
          const result = await desktopWolService.wakeTargetFromController(deviceId);
          if (!result.ok) {
            return { ok: false as const, errorCode: result.errorCode, message: result.message };
          }
          return {
            ok: true as const,
            status: result.reply.alreadyOnline ? ('already_online' as const) : ('sent' as const),
            proxyDeviceId: result.reply.proxyDeviceId,
            packetsSent: result.reply.packetsSent,
          };
        },
        list: async ({ callerSessionId }: { callerSessionId: string }) => {
          if (isSessionSharedTaskActive(callerSessionId)) {
            return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
          }
          let sshConfigProblem: string | null = null;
          const machines = await listMachines({
            ...deps.machineDirectory!,
            getWolStatus: (devices, totalBudgetMs) =>
              desktopWolService
                .getControllerStatusSnapshot(
                  devices,
                  typeof totalBudgetMs === 'number'
                    ? { probeTimeoutMs: Math.min(3_000, totalBudgetMs), totalTimeoutMs: totalBudgetMs }
                    : undefined,
                )
                .catch(() => null),
            readLocal: readLocalMachineStatus,
            selfName: () => hostname(),
            listSsh: async () => {
              const remoteSsh = await loadRemoteSsh();
              const pool = await remoteSsh.getRemoteSshPoolHydrated();
              sshConfigProblem = remoteSsh.remoteSshConfigProblem();
              return pool.list().map(({ config, status }) => ({
                kind: 'ssh' as const, id: config.id, hostname: config.hostname, port: config.port, user: config.user, connection: status,
                ...(config.hostKeyAlias ? { hostKeyAlias: config.hostKeyAlias } : {}),
              }));
            },
            sshConfigProblem: () => sshConfigProblem,
            isSshKeyKnown: async (hostname, port, hostKeyAlias) => (await loadRemoteSsh()).isRemoteHostKeyKnown(hostname, port, hostKeyAlias),
            readSsh: async (id, options) => {
              const remoteSsh = await loadRemoteSsh();
              await remoteSsh.ensureRemoteHostReady(id, options);
              const remote = (await remoteSsh.getRemoteSshPoolHydrated()).get(id);
              if (!remote) throw new Error('[SSH_HOST_NOT_FOUND]');
              return (await remote.exec(SSH_STATUS_COMMAND, { timeoutMs: 8_000, label: `list_machines(${id})`, maxOutputBytes: 64 * 1024 })).stdout;
            },
          });
          return { ok: true as const, machines };
        },
      } } : {}),
      aiVirtualDisplay: createAiVirtualDisplayToolCallbacks({
        localService: aiVirtualDisplay,
        getLocalDeviceId: deps.getLocalDeviceId,
        isSessionSharedTaskActive,
        isAppSessionBoundaryPending,
        activeOwnerScopeKey,
        assertTaskActionCurrent,
        captureTaskActionSyncGuard,
        invokeRemote: deps.invokeRemote,
        captureRemoteControlTargetAccess: deps.captureRemoteControlTargetAccess,
      }),
      teammateHome: {
        get: async ({ callerSessionId, teammateId }) => {
          if (isSessionSharedTaskActive(callerSessionId)) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
          }
          const lane = readChannelToolScope({
            sessionId: callerSessionId,
            sessionInstanceId: getTaskActionSession(callerSessionId)?.instanceId,
          });
          if (lane && !lane.requesterIsOwner) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available for non-owner channel input' };
          }
          const runtime = activeCompanionCloud();
          if (!runtime) return { ok: false, errorCode: 'NOT_ENABLED', message: 'Cloud companions are not available on this server' };
          const choices = await runtime.homeChoices(teammateId);
          if (choices.reason === 'NOT_FOUND') return { ok: false, errorCode: 'NOT_FOUND', message: 'No such buddy in this account' };
          return { ok: true, teammateId, mode: choices.mode, ...(choices.reason ? { reason: choices.reason } : {}),
            home: choices.homeDeviceId ? { deviceId: choices.homeDeviceId, name: choices.homeName ?? '', isSelf: choices.mode === 'local' } : null,
            choices: choices.targets.map(target => ({ deviceId: target.deviceId, name: target.name, isSelf: target.isSelf === true })) };
        },
        move: async ({ callerSessionId, teammateId, targetDeviceId, whenBusy }) => {
          if (isSessionSharedTaskActive(callerSessionId)) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
          }
          const lane = readChannelToolScope({
            sessionId: callerSessionId,
            sessionInstanceId: getTaskActionSession(callerSessionId)?.instanceId,
          });
          if (lane && !lane.requesterIsOwner) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available for non-owner channel input' };
          }
          const db = tryGetDbClient();
          if (db) {
            const [callerLink] = await db.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
              .from(botSessionLinks).where(eq(botSessionLinks.sessionId, callerSessionId)).limit(1);
            if (callerLink?.role === 'group') {
              await authorizeGroupTool(callerSessionId, callerLink.botId, 'owner-action');
            }
          }
          await assertTaskActionCurrent();
          const runtime = activeCompanionCloud();
          if (!runtime) return { ok: false, errorCode: 'NOT_ENABLED', message: 'Cloud companions are not available on this server' };
          const result = await runtime.switchHome(teammateId, targetDeviceId, whenBusy ? { whenBusy } : undefined);
          if (result.ok) return { ok: true, teammateId, homeDeviceId: targetDeviceId };
          if (result.code === 'FAILED' && result.handOverFailure === 'HOME_NOT_READY') {
            return { ok: false, errorCode: result.handOverFailure, message: 'The buddy is not ready to move on its main computer. Open Cindy on that computer and check the buddy in the companions list. Retry the move once the original chat accepts messages.' };
          }
          if (result.code === 'SKILL_TARGET_OUTDATED') {
            const skill = result.oversizedSkill;
            const reason = skill ? `Skill "${skill.slug}" has a ${skill.bodyBytes}-byte body, above the target's 64 KiB limit.` : "A skill exceeds the target's 64 KiB limit.";
            return { ok: false, errorCode: result.code, message: `${reason} The buddy is still on its original computer. Update Cindy on the target computer and retry.` };
          }
          return { ok: false, errorCode: result.code, message: `The buddy did not move (${result.code})` };
        },
      },
      teammateManagement: createDesktopTeammateManagementCallbacks({
        withAccountDataAccess,
        isSharedTask: isSessionSharedTaskActive,
        isCurrentLocalSessionInstance: deps.isCurrentLocalSessionInstance,
        forSettingsCapabilities: deps.botCapabilities.forSettings,
        validateCapabilityAdditions: deps.botCapabilities.validateAdditions,
      }),
      workspaceMigration: {
        run: (request, signal) => withAccountDataAccess(request.callerSessionId, async assertAccess => {
          const db = getDbClient();
          const owner = activeOwnerScopeKey();
          const root = ownerScopedUserDataPath();
          const actionGuard = captureTaskActionSyncGuard();
          let assertGroupCurrent: (() => void) | undefined;
          const assertCurrent = () => {
            signal?.throwIfAborted();
            actionGuard?.();
            assertGroupCurrent?.();
            const lane = readChannelToolScope({ sessionId: request.callerSessionId, sessionInstanceId: request.callerSessionInstanceId });
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || db !== tryGetDbClient()
              || isSessionSharedTaskActive(request.callerSessionId) || (lane && !lane.requesterIsOwner)
              || !deps.isCurrentLocalSessionInstance?.(request.callerSessionId, request.callerSessionInstanceId)) {
              throw new Error('WORKSPACE_MIGRATION_CALLER_CHANGED_OR_RESTRICTED');
            }
          };
          assertCurrent();
          const [profile] = await db.drizzle.select({ status: botProfiles.status }).from(botProfiles)
            .where(eq(botProfiles.id, request.teammateId)).limit(1);
          if (!profile || profile.status === 'deleting') throw new Error('BUDDY_NOT_FOUND');
          const [callerLink] = await db.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
            .from(botSessionLinks).where(eq(botSessionLinks.sessionId, request.callerSessionId)).limit(1);
          if (callerLink?.role === 'group') {
            const group = await authorizeGroupTool(request.callerSessionId, callerLink.botId, 'owner-action');
            assertGroupCurrent = group.assertCurrent;
          }
          if (request.action === 'preview' || request.action === 'request') {
            const cloud = activeCompanionCloud();
            if (cloud && (await cloud.homeChoices(request.teammateId)).mode !== 'local') throw new Error('BUDDY_WORKSPACE_IS_ON_ANOTHER_COMPUTER');
          }
          await assertAccess();
          assertCurrent();
          if (request.action === 'request' || request.action === 'cancel') await assertTaskActionCurrent();
          if (request.action === 'request') return requestWorkspaceMove(root, request.teammateId, request.target!, assertCurrent, signal);
          if (request.action === 'cancel') return cancelWorkspaceMove(root, request.teammateId, assertCurrent);
          const result = request.action === 'preview'
            ? await previewWorkspaceMove(root, request.teammateId, request.target!, signal)
            : await workspaceMoveStatus(root, request.teammateId);
          assertCurrent();
          return result;
        }),
      },
      botProfiles: {
        create: async ({ callerSessionId, callerSessionInstanceId, name, description, identitySource }) => {
          if (!tryGetDbClient()) {
            return { ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready' };
          }
          if (isSessionSharedTaskActive(callerSessionId)) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: '共享任务不支持创建伙伴' };
          }
          const lane = readChannelToolScope({
            sessionId: callerSessionId,
            ...(callerSessionInstanceId ? { sessionInstanceId: callerSessionInstanceId } : {}),
          });
          if (lane && !lane.requesterIsOwner) {
            return { ok: false, errorCode: 'PERMISSION_DENIED', message: '非账号本人发起的外部渠道会话无权创建伙伴' };
          }
          if (
            callerSessionInstanceId &&
            deps.isCurrentLocalSessionInstance &&
            !deps.isCurrentLocalSessionInstance(callerSessionId, callerSessionInstanceId)
          ) {
            return { ok: false, errorCode: 'PRECONDITION_FAILED', message: '当前任务实例已切换，请重试' };
          }
          try {
            return await withAccountDataAccess(callerSessionId, async (assertCurrent) => {
              const db = getDbClient();
              const [callerLink] = await db.drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
                .from(botSessionLinks).where(eq(botSessionLinks.sessionId, callerSessionId)).limit(1);
              await assertCurrent();
              if (callerLink?.role === 'group') {
                await authorizeGroupTool(callerSessionId, callerLink.botId, 'owner-action');
              }
              await assertTaskActionCurrent();
              await assertCurrent();
              const profile = await createBotProfile({
                name,
                description,
                identitySource,
                prepareInvitation: true,
              });
              await assertCurrent();
              return {
                ok: true as const,
                bot: { id: profile.id, name: profile.name, description: profile.description },
              };
            });
          } catch (err) {
            return {
              ok: false,
              errorCode: isIpcError(err) && err.code === 'INVALID_PARAMS' ? 'INVALID_ARGS' : 'INTERNAL',
              message: err instanceof Error ? err.message : String(err),
            };
          }
        },
      },
      modelSettings: {
        call: ({ callerSessionId, ...input }, signal) => withAccountDataAccess(callerSessionId, async (assertCurrent) => {
          const guard = async () => {
            await assertCurrent();
            if (input.operation === 'set' || input.operation === 'provider' || input.operation === 'connection' ||
                (input.operation === 'mediaGuide' && (input.change.action === 'save' || input.change.action === 'clear')) ||
                (input.operation === 'customRoutes' && input.change.action !== 'list' && input.change.action !== 'get')) await assertTaskActionCurrent();
          };
          return manageAppModels(input, guard, async (name, endpoints, lifetime) => {
            await guard();
            if (await isInputHandoffDisabledForSession(callerSessionId)) throw new Error('DISABLED_BY_OWNER');
            await guard();
            const service = getInputHandoffService();
            if (!service) throw new Error('SECRET_INPUT_UNAVAILABLE');
            return new Promise<string | null>((resolve, reject) => {
              const started = service.startHostSecretPrompt({
                sessionId: callerSessionId,
                ...lifetime,
                step: {
                  purpose: `${name.slice(0, 128)} · API key${endpoints[1] ? ` · ${new URL(endpoints[1]).origin}` : ''}`,
                  source: { app: 'Cindy', ...classifyOrigin(endpoints[0], true) },
                  controls: [{ id: 'answer', kind: 'text', label: 'API key', contentType: 'password' }],
                },
                answer: resolve,
              });
              if (!started.ok) reject(new Error(started.errorCode));
            });
          }, signal, {
            refresh: () => refreshAutoModelGroupRoutes({ requireLocalCatalog: true }),
            pluginEngines: (selection) => selection === 'all'
              ? listPluginEngineViewsForAdmission({ selection: 'all' })
              : selection
                ? listPluginEngineViewsForAdmission({ selection })
                : listPluginEngineViews(),
          });
        }),
      },
      providerReads: {
        call: ({ callerSessionId, ...input }) => withAccountDataAccess(callerSessionId, async () => {
          const plugin = !callerSessionId ? getPluginHostToolCaller() : undefined;
          const owner = activeOwnerScopeKey();
          const assertCurrent = () => {
            plugin?.assertCurrent();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_SCOPE_CHANGED');
          };
          return runProviderReadRequest({ ...input, device: input.device === getDeviceId() ? 'local' : input.device }, {
            local: async (request, guard) => {
              if (request.action === 'manage-share') {
                guard();
                return executeProviderShareManagementCommand(request.command);
              }
              guard();
              return executeProviderGroupCommand(createProviderGroupCommandDeps(), request.command);
            },
            remote: async (device, request, guard) => {
              guard();
              return invokeProviderManagement((target, channel, args, options) =>
                deps.invokeRemote(target, channel, args, { ...options, preSend: () => { guard(); options?.preSend?.(); } }),
              device, request);
            },
          }, assertCurrent, Boolean(plugin));
        }),
      },
      providerSharing: {
        call: ({ callerSessionId, ...input }) => withAccountDataAccess(callerSessionId, async assertAccess => {
          const write = input.action === 'status' || input.action === 'set-models';
          await assertAccess();
          if (write) await assertTaskActionCurrent();
          const actionGuard = write ? captureTaskActionSyncGuard() : undefined;
          const plugin = !callerSessionId ? getPluginHostToolCaller() : undefined;
          const owner = activeOwnerScopeKey();
          const assertCurrent = () => {
            plugin?.assertCurrent();
            actionGuard?.();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_SCOPE_CHANGED');
          };
          return runProviderSharingRequest({ ...input, device: input.device === getDeviceId() ? 'local' : input.device }, {
            command: executeProviderShareManagementCommand,
            remote: (device, command, guard) => invokeProviderManagement(
              (target, channel, args, options) => remoteInvoke(target, channel, args, { ...options,
                preSend: () => { guard(); options?.preSend?.(); } }),
              device, { action: 'manage-share', command }),
          }, assertCurrent);
        }),
      },
      providerSettings: {
        call: ({ callerSessionId, ...input }) => withAccountDataAccess(callerSessionId, async assertAccess => {
          const write = isProviderSettingsWrite(input);
          await assertAccess();
          if (write) await assertTaskActionCurrent();
          const actionGuard = write ? captureTaskActionSyncGuard() : undefined;
          const plugin = !callerSessionId ? getPluginHostToolCaller() : undefined;
          const owner = activeOwnerScopeKey();
          const assertCurrent = () => {
            plugin?.assertCurrent();
            actionGuard?.();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_SCOPE_CHANGED');
          };
          return runProviderSettingsRequest({ ...input, device: input.device === getDeviceId() ? 'local' : input.device }, {
            local: async (request, guard) => {
              return (await handleProviderManagementRequest(request, {
                assertCaller: guard,
                onGroupChanged: () => providerGroupReshare.kick('group'),
              })).result;
            },
            remote: (device, request, guard) => invokeProviderManagement(
              (target, channel, args, options) => remoteInvoke(target, channel, args, { ...options,
                preSend: () => { guard(); options?.preSend?.(); } }),
              device, request),
          }, assertCurrent, Boolean(plugin));
        }),
      },
      piRuntime: {
        call: (callerSessionId, input) => withAccountDataAccess(callerSessionId, async assertCurrent => {
          await assertCurrent();
          const manager = getPiKernelManager();
          try {
            if (input.install) {
              await assertTaskActionCurrent();
              await manager.install(input.install);
            }
            const state = await (input.check ? manager.check() : manager.state());
            await assertCurrent();
            return { ...state, scope: 'local-managed-pi', runningProcesses: 'unchanged' };
          } catch (error) {
            return { ok: false, errorCode: error instanceof PiKernelError ? error.reason : 'PI_RUNTIME_FAILED',
              message: 'Pi 操作未确认完成；请重新读取版本和状态。' };
          }
        }),
      },
      themePackages: {
        import: (context, filePath) => withAccountDataAccess(context.sessionId, async assertCurrent => {
          const sessionId = context.sessionId;
          if (!sessionId) throw new Error('Task caller unavailable');
          const assertAction = captureTaskActionSyncGuard();
          const assertCaller = async () => {
            await assertCurrent();
            await assertTaskActionCurrent();
            if (!deps.isCurrentLocalSessionInstance?.(sessionId, context.sessionInstanceId)) throw new Error('Task instance changed');
          };
          return importThemePackageFromTask({ filePath, workingDir: context.workingDir ?? '' }, {
            assertCurrent: assertCaller,
            assertCurrentSync: () => {
              assertAction?.();
              if (!deps.isCurrentLocalSessionInstance?.(sessionId, context.sessionInstanceId)) throw new Error('Task instance changed');
            },
            authorizePath: absolutePath => authorizeDesktopSessionPath({
              sessionId, sessionInstanceId: context.sessionInstanceId, workingDir: context.workingDir ?? '',
              path: absolutePath, toolName: 'cindy_helper.import_theme_package', operation: 'read',
            }, deps.getLiveSessionGrantState),
          });
        }),
      },
      appSettings: {
        navigationDeviceId: () => getDeviceId(),
        navigationDeviceName: () => deviceName(),
        call: ({ callerSessionId, ...input }) => withAccountDataAccess(callerSessionId, async (assertCurrent) => {
          return manageAppSettings(input, async () => {
            await assertCurrent();
            if (input.operation === 'update' || input.operation === 'reset') await assertTaskActionCurrent();
          });
        }),
      },
      appModels: {
        models: ({ callerSessionId, agentDeviceId }) => {
          const dbClient = tryGetDbClient();
          const owner = activeOwnerScopeKey();
          const plugin = !callerSessionId ? getPluginHostToolCaller() : undefined;
          const preSend = () => {
            plugin?.assertCurrent();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || dbClient !== tryGetDbClient()) {
              throw new Error('Account changed');
            }
          };
          return withAccountDataAccess(callerSessionId, async (assertCurrent) => {
            const surface = callerSessionId ? await resolveHelperSurface(tryGetDbClient()!, callerSessionId) : 'default';
            if (callerSessionId && (surface === 'bot' || surface === 'bot-main')) {
              if (!deps.botCapabilities.models) throw new Error('HOST_NOT_READY');
              return deps.botCapabilities.models({ callerSessionId, ...(agentDeviceId !== undefined ? { agentDeviceId } : {}), preSend });
            }
            await assertCurrent();
            return {
              ok: true as const,
              ...await inspectAppDefaultModel({ agentDeviceId, includeLocations: true, includeCustomRoutes: true, preSend }),
            };
          });
        },
        setDefaultModel: ({ callerSessionId, id, effort, fastMode }) => {
          const dbClient = tryGetDbClient();
          const owner = activeOwnerScopeKey();
          const plugin = !callerSessionId ? getPluginHostToolCaller() : undefined;
          const actionGuard = captureTaskActionSyncGuard();
          const preSend = () => {
            plugin?.assertCurrent();
            actionGuard?.();
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || dbClient !== tryGetDbClient()) {
              throw new Error('Account changed');
            }
          };
          return withAccountDataAccess(callerSessionId, async (assertCurrent) => {
            const surface = callerSessionId ? await resolveHelperSurface(tryGetDbClient()!, callerSessionId) : 'default';
            if (callerSessionId && (surface === 'bot' || surface === 'bot-main')) {
              if (!deps.botCapabilities.setDefaultModel) throw new Error('HOST_NOT_READY');
              return deps.botCapabilities.setDefaultModel({ callerSessionId, id, effort, fastMode, preSend });
            }
            await assertCurrent();
            await assertTaskActionCurrent();
            const result = await changeAppDefaultModel(id, effort, async () => {
              await assertCurrent();
              await assertTaskActionCurrent();
              if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('OWNER_SCOPE_CHANGED');
            }, fastMode, preSend);
            return { ok: true as const, ...result };
          });
        },
      },
      botCapabilities: deps.botCapabilities,
      botSkills: {
        save: async (params) => {
          const saved = botLearningTracker.capture(params.callerSessionId);
          const result = await saveBotSkillForSession(params);
          if (result.ok) saved({ kind: 'skill', key: result.skill.slug, title: result.skill.name,
            action: result.created ? 'created' : 'updated' });
          return result;
        },
        list: (params) => listBotSkillsForSession(params),
      },
      teammateProjects: runBotProjectsTool,
      skillhub: createSkillhubAgentTools({
        isCurrentSession: (context) => !!context.sessionId
          && deps.isCurrentLocalSessionInstance?.(context.sessionId, context.sessionInstanceId) === true,
        authorizePath: (request) => authorizeDesktopSessionPath(request, deps.getLiveSessionGrantState),
      }),
      history: (() => {
        const baseHistory = createHistoryToolCallbacks({
          authorizeCall: authorizeTaskToolCall,
          invokeRemote: deps.invokeRemote,
          companionCloud: {
            getDb: () => (isAppSessionBoundaryPending() ? null : tryGetDbClient()),
            isScopeCurrent: (db) => !isAppSessionBoundaryPending() && db === tryGetDbClient(),
            getRuntime: (botId) => {
              const runtime = activeCompanionCloud();
              return botId && runtime?.isLocalOnly(botId) ? null : runtime;
            },
            isCallerBlocked: (callerSessionId) => {
              if (isSessionSharedTaskActive(callerSessionId)) return true;
              const lane = readChannelToolScope({
                sessionId: callerSessionId,
                sessionInstanceId: getTaskActionSession(callerSessionId)?.instanceId,
              });
              return !hasAccountScopedInput(callerSessionId, lane);
            },
            authorizeGroupOwner: (callerSessionId, botId) => authorizeGroupTool(callerSessionId, botId, 'owner-action'),
          },
          taskInbox: {
            createActivityReader: (persisted, rows) => {
              const terminalErrors = new Map(rows.map((row) => [row.id, row.terminalErrorAt]));
              return createCanonicalSessionActivityBatchReader(persisted, async (sessionId) => {
                const createdAt = terminalErrors.get(sessionId);
                return createdAt == null ? undefined : { status: 'error', createdAt };
              });
            },
            getLiveSession: getTaskActionSession,
            isProjectMuted: isSessionProjectMutedSync,
            listQueuedCounts: async (sessionIds) => {
              const svc = tryGetOrcaCollabService();
              const res = svc ? await svc.listSessionQueuedCounts(sessionIds) : null;
              return res?.ok ? res.counts : null;
            },
            getUserDataDir: () => ownerScopedUserDataPath(),
          },
        });
        return {
          ...baseHistory,
          readSharedTaskProgress: createSharedTaskProgressReader({ ...sharedTaskCallerAccess, invoke: deps.invokeRemote }),
          readSessionAttachment: (args, context) => withAccountDataAccess(context?.sessionId, async assertCurrent => {
            const result = await readDesktopHistoryAttachment(args, context);
            await assertCurrent();
            return result;
          }),
          listTeammates: (args, callerSessionId) => withAccountDataAccess(callerSessionId, async assertCurrent => {
            const page = await readTeammateDirectory(args);
            await assertCurrent();
            return { ok: true as const, page };
          }),
          sessionUrl: (sessionId) => buildHistorySessionDeepLink(sessionId, getDeviceId()),
          remote: deps.historyRemote,
          taskDigest: async (args) => {
            try { return await readTaskDigest(args); }
            catch (err) { const msg = err instanceof Error ? err.message : String(err); const errorCode = isDbClientNotReadyError(err) ? 'HOST_NOT_READY' : 'INTERNAL'; return { ok: false, errorCode, message: msg }; }
          },
          listDispatchedTasks: async (args) => {
            try {
              return await withAccountDataAccess(args.callerSessionId, async assertCurrent => {
                const result = await readDispatchedTasks(args);
                await assertCurrent();
                return result;
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const errorCode = /Account data is unavailable/.test(message) ? 'NOT_AUTHORIZED'
                : isDbClientNotReadyError(err) || /Account (changed|data caller)/.test(message) ? 'HOST_NOT_READY' : 'INTERNAL';
              return { ok: false, errorCode, message };
            }
          },
        };
      })(),
      githubIssue: (req) => submitGithubIssueForSession(req),
      mcpSetup: (context, proposal) => requestMcpSetupForSession(
        context.sessionId!, context.sessionInstanceId!, proposal),
      ...(deps.captureSharedTaskCommand ? { sharedTask: createSharedTaskTools({
        ...sharedTaskCallerAccess,
        assertActionCurrent: assertTaskActionCurrent,
        captureCommand: deps.captureSharedTaskCommand,
      }) } : {}),
    },
    orca: {
      captureRosterReceipt: id => orcaTeamRosterNotes.captureReceipt(id),
      getWorkerBatchStore: deps.getWorkerBatchStore,
      requiresActiveBatchTurn: () => captureTaskActionGuard() !== undefined,
      isSavedTeamsSupported: supportsDesktopOrcaSavedTeamsTools,
      savedTeams: createOrcaSavedTeamsToolPort({
        service: getDesktopOrcaSavedTeamsService,
        readActiveTeam: getActiveTeamByLead,
        readWorkers: listWorkersByLead,
        readWorkerPlacement: createSavedTeamWorkerPlacementReader({
          readSession: getSessionRowSnapshotStrict, readWorktree: WorktreeManager.getForSession,
          listWorktrees: WorktreeManager.listAll, dialogueRoots: dialogueWorkspaceRoots,
        }),
        confirmDelete: (id, target, signal) => confirmTaskAction(id, 'delete_saved_team',
          { saved_team_id: target.id, name: target.name, expected_revision: target.revision }, { server: 'cindy_orca' }, signal),
        async admit(context) {
          const id = context.sessionId;
          const db = tryGetDbClient();
          const owner = activeOwnerScopeKey();
          const instance = context.sessionInstanceId;
          const input = getTaskActionInputState(id);
          if (!db || isAppSessionBoundaryPending()) return;
          return admitOrcaSavedTeamsTask({
            isAccountInputCurrent() {
              const current = getTaskActionInputState(id);
              return Boolean(instance && getTaskActionSession(id)?.instanceId === instance &&
                current.key === input.key && current.boundary === input.boundary &&
                isActiveInputAccountScoped(id) && !isSharedGuestTurnActive(id));
            },
            assertOwner() {
              if (isAppSessionBoundaryPending() || db !== tryGetDbClient() || owner !== activeOwnerScopeKey())
                throw new Error('Saved teams owner changed');
            },
            readTask: () => getSessionRowSnapshotStrict(id),
            captureGroupAccess: () => sharedTaskCallerAccess.captureGroupAccess(context),
            async assertTaskAllowed() {
              if (await resolveHelperSurface(db, id) === 'restricted') throw new Error('Task cannot access account data');
            },
          });
        },
      }),
      authorizeCall: authorizeTaskToolCall,
      approveSavedTeamBatch: wrap((s, params) => s.approveSavedTeamBatch(params)),
      startTeam: wrap((s, params) => s.startTeam(params)),
      createWorker: wrap((s, params) => s.createWorker(params)),
      listWorkers: wrap((s, params) => s.listWorkers(params)),
      switchFocus: wrap((s, params) => s.switchFocus(params)),
      sendToWorker: wrap(
        (
          s,
          params: {
            callerLeadSessionId: string;
            targetSessionId: string;
            message: string;
            delivery?: 'queue' | 'steer';
            images?: string[];
          },
        ) => {
          const { images, ...rest } = params;
          return s.sendToWorker({ ...rest, ...(images ? { imagePaths: images } : {}) });
        },
      ),
      interruptWorker: wrap((s, params) => s.interruptWorker(params)),
      listWorkerQueuedMessages: wrap((s, params) => s.listWorkerQueuedMessages(params)),
      updateWorkerQueuedMessage: wrap((s, params) => s.updateWorkerQueuedMessage(params)),
      cancelWorkerQueuedMessage: wrap((s, params) => s.cancelWorkerQueuedMessage(params)),
      mergeWorkerQueuedMessages: wrap((s, params) => s.mergeWorkerQueuedMessages(params)),
      steerWorkerQueuedMessage: wrap((s, params) => s.steerWorkerQueuedMessage(params)),
      moveWorkerQueuedMessage: wrap((s, params) => s.moveWorkerQueuedMessage(params)),
      holdWorkerQueuedMessage: wrap((s, params) => s.holdWorkerQueuedMessage(params)),
      releaseOwnQueueHold: wrap((s, params) => s.releaseOwnQueueHold(params)),
      idleWorker: wrap((s, params) => s.idleWorker(params)),
      endTeam: wrap((s, params) => s.endTeam(params)),
      archiveWorker: wrap((s, params) => s.archiveWorker(params)),
      updateWorker: wrap((s, params) => s.updateWorker(params)),
      setWorkerRuntime: wrap((s, params) => s.setWorkerRuntime(params)),
      listAvailableModels: wrap((s, params) => (s.workerApprovalCatalog?.(s) ?? s).listAvailableModels(params)),
      getWorkspaceInfo: wrap((s, params) => (s.workerApprovalCatalog?.(s) ?? s).getWorkspaceInfo(params)),
      getWorkerStatus: wrap((s, params) => s.getWorkerStatus(params)),
      readWorker: wrap((s, params) => s.readWorker(params)),
      readReport: wrap(async (s, params) => {
        try {
          return await withAccountDataAccess(params.leadSessionId, async (assertCurrent) => {
            const result = await s.readReport(params);
            await assertCurrent();
            return result;
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const errorCode = /Account data is unavailable/.test(message)
            ? 'PERMISSION_DENIED' as const
            : isDbClientNotReadyError(err) || /Account (changed|data caller)/.test(message)
              ? 'HOST_NOT_READY' as const
              : 'INTERNAL' as const;
          return { ok: false as const, errorCode, message };
        }
      }),
    } as OrcaMcpDeps,
  });

  const gated = gateBuiltinMcpProviders(providers, () => deps.pluginRegistry);

  gated.push({
    name: 'cindy_group_history',
    isEnabled: () => true,
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_group_history',
      instance: createGroupHistoryMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        readImage: readGroupHistoryImage,
      }),
    }),
  });

  gated.push({
    name: 'cindy_imessage',
    isEnabled: ctx => hasImChannelVendorOptions(ctx.vendorOptions, 'imessage')
      || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir),
    toClaudeSdkConfig: ctx => ({ type: 'sdk', name: 'cindy_imessage',
      instance: createIMessageMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        sendDirectDelivery: async (context, targetSessionId, text) => {
          const db = tryGetDbClient();
          const session = context.sessionId;
          if (!db || !session || !context.sessionInstanceId) throw new Error('OWNER_INPUT_REQUIRED');
          const owner = activeOwnerScopeKey();
          const initialInput = getTaskActionInputState(session);
          const assertCurrent = () => {
            const input = getTaskActionInputState(session);
            const subject = resolveHostExecutionSubject({
              accountScopeActive: input.ownerInput || input.accountScoped === true,
              outlet: 'companion',
              sessionId: session,
              sharedTaskGuest: isSharedGuestTurnActive(session),
            });
            if (isAppSessionBoundaryPending() || owner !== activeOwnerScopeKey() || db !== tryGetDbClient() ||
                readChannelToolScope(context) !== null ||
                !evaluateCapabilityPolicy(subject, 'imessageDirect').allowed ||
                input.boundary !== initialInput.boundary || input.key !== initialInput.key ||
                getTaskActionSession(session)?.instanceId !== context.sessionInstanceId) {
              throw new Error('OWNER_INPUT_REQUIRED');
            }
          };
          assertCurrent();
          const link = await db.queryOne<{ botId: string; role: string; routeKey: string | null }>(
            `SELECT src.bot_id AS botId, dest.role, dest.route_key AS routeKey FROM bot_session_links src
             JOIN bot_profiles p ON p.id = src.bot_id AND p.status = 'active'
             JOIN bot_session_links dest ON dest.bot_id = p.id AND dest.archived_at IS NULL
             JOIN sessions s ON s.id = dest.session_id AND s.status = 'active' AND s.source = 'bot'
             WHERE src.session_id = ? AND src.role = 'canonical' AND src.archived_at IS NULL
             AND dest.session_id = ? AND dest.role IN ('canonical', 'channel')`, [session, targetSessionId]);
          assertCurrent();
          if (!link || (link.role === 'channel' && !link.routeKey)) throw new Error('PRIVATE_CHAT_NOT_CONNECTED');
          const target = getBotIMessageDirectTarget(link.botId, link.role === 'canonical' ? null : link.routeKey);
          if (!target) throw new Error('PRIVATE_CHAT_NOT_CONNECTED');
          const file = directDeliveryFile(link.botId, target.connection, target.origin, target.chat);
          const record = prepareDirectDelivery(file, text);
          const receipt = await target.im.sendDirectDelivery(target.chat, text, record.requestId);
          assertCurrent();
          return receipt;
        },
        laneScope: (context) => resolveIMessageLaneScope(context, {
          session: getTaskActionSession,
          input: id => getTaskActionInputState(id),
          channelLink: async id => (await tryGetDbClient()?.queryOne<{ botId: string; routeKey: string | null }>(
            `SELECT l.bot_id AS botId, l.route_key AS routeKey FROM bot_session_links l
             JOIN bot_profiles p ON p.id = l.bot_id AND p.status = 'active'
             JOIN sessions s ON s.id = l.session_id AND s.status = 'active' AND s.source = 'bot'
             WHERE l.session_id = ? AND l.role = 'channel' AND l.archived_at IS NULL`, [id])) ?? null,
          target: getBotIMessageLaneTarget,
          boundary: () => isAppSessionBoundaryPending() ? Symbol('pending') : `${activeOwnerScopeKey()}`,
          isSharedGuest: isSharedGuestTurnActive,
        }),
      }) }),
  });

  gated.push({
    name: 'cindy_discord',
    capability: { title: 'Discord', description: 'Use the already configured Discord bot: allowed channels and threads, history, search, messages, reactions and attachments.', source: 'builtin', discovery: { tool: 'list_tools' } },
    isEnabled: () => true,
    toClaudeSdkConfig: ctx => ({ type: 'sdk', name: 'cindy_discord', instance: createDiscordMcpServer({
      getSessionContext: () => resolveLiziMcpSessionContext(ctx),
      personalAccess: async context => {
        const db = tryGetDbClient();
        const owner = activeOwnerScopeKey();
        const sessionId = context.sessionId;
        if (!db || !sessionId || !context.sessionInstanceId) throw new DiscordOperationError('DISCORD_CALLER_UNAVAILABLE');
        const input = getTaskActionInputState(sessionId);
        const initialScope = readChannelToolScope(context);
        const assertBoundary = () => {
          const liveInput = getTaskActionInputState(sessionId);
          if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner || db !== tryGetDbClient() ||
              getTaskActionSession(sessionId)?.instanceId !== context.sessionInstanceId ||
              liveInput.boundary !== input.boundary || liveInput.key !== input.key ||
              readChannelToolScope(context) !== initialScope) {
            throw new DiscordOperationError('DISCORD_CALLER_CHANGED');
          }
        };
        const assertCurrent = () => {
          assertBoundary();
          if (isSharedGuestTurnActive(sessionId)) {
            throw new DiscordOperationError('DISCORD_CALLER_CHANGED');
          }
          if (initialScope) {
            if (!initialScope.requesterIsOwner) {
              throw new DiscordOperationError('DISCORD_CALLER_CHANGED');
            }
            if (initialScope.assertCurrent) {
              try {
                initialScope.assertCurrent();
              } catch {
                throw new DiscordOperationError('DISCORD_CALLER_CHANGED');
              }
            }
          } else if (!isActiveInputAccountScoped(sessionId)) {
            throw new DiscordOperationError('DISCORD_CALLER_CHANGED');
          }
        };
        assertBoundary();
        const row = await db.queryOne<{
          source: string;
          status: string;
          botId: string | null;
          botRole: string | null;
          botRouteKey: string | null;
          botArchivedAt: number | null;
          botStatus: string | null;
        }>(
          'SELECT s.source, s.status, b.bot_id AS botId, b.role AS botRole, b.route_key AS botRouteKey, b.archived_at AS botArchivedAt, bp.status AS botStatus FROM sessions s LEFT JOIN bot_session_links b ON b.session_id = s.id LEFT JOIN bot_profiles bp ON bp.id = b.bot_id WHERE s.id = ? LIMIT 1',
          [sessionId],
        );
        assertBoundary();
        const inactiveBotLink = Boolean(
          row?.botId && (row.botArchivedAt != null || (row.botStatus != null && row.botStatus !== 'active')),
        );
        const subject = resolveHostExecutionSubject({
          accountScopeActive:
            Boolean(row)
            && !inactiveBotLink
            && (initialScope !== null ? initialScope.requesterIsOwner : isActiveInputAccountScoped(sessionId)),
          outlet: row?.botId || initialScope?.companion === true
            ? 'companion'
            : initialScope !== null
              ? 'im-owner'
              : row?.source === 'scheduler'
                ? 'scheduler'
                : 'desktop',
          sessionId,
          botId: row?.botId ?? null,
          botLinkRole: row?.botRole ?? null,
          botRouteKey: row?.botRouteKey ?? null,
          channelNonOwner: initialScope !== null && !initialScope.requesterIsOwner,
          channelGuest: row?.source === 'x',
          sharedTaskGuest: row?.source === 'shared' || isSharedGuestTurnActive(sessionId),
        });
        if (!row || !evaluateCapabilityPolicy(subject, 'discordPersonal', { sessionStatus: row.status }).allowed) {
          throw new DiscordOperationError('DISCORD_TRIGGER_TRANSPORT_REQUIRED');
        }
        assertCurrent();
        return { im: discordIm, assertCurrent };
      },
      authorizeFile: async (context, file) => (await authorizeDesktopSessionPath({
        sessionId: context.sessionId, sessionInstanceId: context.sessionInstanceId,
        workingDir: context.workingDir ?? '', remoteHostId: context.remoteHostId,
        path: file, toolName: 'cindy_discord.send_file', operation: 'read',
      }, deps.getLiveSessionGrantState)).allowed,
    }) }),
  });

  const desktopImOutboundAdapter = createDesktopImOutboundAdapter(outboundFetch);
  const peerOutbound = createPeerOutbound(readDesktopPeerInbox);
  gated.push({
    name: 'cindy_im',
    capability: IM_OUTBOUND_CAPABILITY,
    isEnabled: () => true,
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_im',
      instance: createImOutboundMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        adapter: desktopImOutboundAdapter,
        peer: peerOutbound,
        authorizeCaller: createImOutboundCallerAuthorizer({
          getDb: tryGetDbClient,
          getActiveAccountScopeKey: activeOwnerScopeKey,
          isAppSessionBoundaryPending,
          getSessionInstanceId: (sessionId) => getTaskActionSession(sessionId)?.instanceId,
          getInputState: getTaskActionInputState,
          readChannelScope: (context) => readChannelToolScope(context),
          resolveFeishuPlacement: (context) => feishuOutboundPlacementOf(readChannelToolScope(context)),
          isSharedGuestTurnActive,
          isActiveInputAccountScoped,
          loadSessionRow: async (db, sessionId) =>
            (await db.queryOne<{
              source: string;
              status: string;
              botId: string | null;
              botRole: string | null;
              botRouteKey: string | null;
              botArchivedAt: number | null;
              botStatus: string | null;
            }>(
              `SELECT s.source, s.status, b.bot_id AS botId, b.role AS botRole, b.route_key AS botRouteKey, b.archived_at AS botArchivedAt, bp.status AS botStatus
               FROM sessions s
               LEFT JOIN bot_session_links b ON b.session_id = s.id
               LEFT JOIN bot_profiles bp ON bp.id = b.bot_id
               WHERE s.id = ? LIMIT 1`,
              [sessionId],
            )) ?? null,
        }),
        authorizeFile: async (context, file) =>
          (
            await authorizeDesktopSessionPath(
              {
                sessionId: context.sessionId,
                sessionInstanceId: context.sessionInstanceId,
                workingDir: context.workingDir ?? '',
                remoteHostId: context.remoteHostId,
                path: file,
                toolName: 'cindy_im.send_file',
                operation: 'read',
              },
              deps.getLiveSessionGrantState,
            )
          ).allowed,
      }),
    }),
  });

  gated.push({
    name: 'cindy_telegram_bot',
    isEnabled: (ctx) =>
      hasImChannelVendorOptions(ctx.vendorOptions, 'telegram')
      || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir),
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy_telegram_bot',
      instance: createTelegramBotMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
      }),
    }),
  });

  gated.push({
    name: 'cindy',
    capability: {
      title: 'Plugins and media', description: 'Discover installed plugins, their tools, accounts and media capabilities.',
      source: 'builtin', discovery: { tool: 'ghost_list' },
    },
    isEnabled: () => true,
    toClaudeSdkConfig: (ctx) => ({
      type: 'sdk',
      name: 'cindy',
      instance: createCindyGhostsMcpServer({
        ...getCindyGhostsMcpDeps(ctx, {
          pluginMarket: getPluginMarketService(),
          ...(deps.captureRemoteControlTargetAccess ? { pluginDevices: {
            getLocalDeviceId: getDeviceId,
            deviceLabel: id => readLastKnownDeviceNames()[id] ?? id,
            captureCaller: context => {
              const captured = sharedTaskCallerAccess.caller(context);
              return () => {
                const live = sharedTaskCallerAccess.caller(context);
                if (!captured.accountScoped || !captured.current || !live.accountScoped ||
                    !live.current || live.key !== captured.key) {
                  throw createIpcError('PERMISSION_DENIED', 'Plugin management requires the account owner’s task input');
                }
              };
            },
            captureTarget: deps.captureRemoteControlTargetAccess,
            invoke: deps.invokeRemote,
            withAccountAccess: (sessionId, work) => withAccountDataAccess(sessionId, work),
          } } : {}),
          getAppVersion: deps.getAppVersion,
          getLiveSessionGrantState: deps.getLiveSessionGrantState,
          requestHostPermission: deps.requestHostPermission,
          createMediaDownloadContext: deps.createMediaDownloadContext,
          isStartupToolSessionCurrent: deps.isStartupToolSessionCurrent,
        }),
        progressiveDisclosure: ctx.agentKind === 'codex',
      }),
    }),
  });

  setHostToolProviders(gated, getActiveDataOwnerPushStamp());
  return gated;
}
