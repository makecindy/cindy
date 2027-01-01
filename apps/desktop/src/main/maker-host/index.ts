import { prepareProjectCheckout } from '../worktree/projectCheckoutCore.js';
import { broadcastWorktreeChanged } from '../localDb/ipc/sessions.js';
import { applyProjectDirectoriesForTurn, prepareClaudeWorkerProjectDirectories } from '../projectDirectoryRuntime.js';
import { createOneShotUsageRecorder } from '../usage/auxiliaryUsage.js';
import { resetColdCodexMarkerSweep, whenColdCodexMarkerSweepSettled } from './user-prompt-runtime-invalidation.js';
import { attachmentPreservation, attachmentStorageRoots } from './oversized-attachment-recovery.js';
import { createCodexLocalModelSink } from './codexLocalModelSink.js';
import { createSelectableModelsBroadcast } from './selectableModelsBroadcastCore.js';
import { createCodexSpawnConfig, createCodexRoutingSignature } from './codexSpawnConfigCore.js';
import { refreshCodexGatewayRuntime } from './codexGatewayRefresh.js';
import { isReplacedCindyGatewayKey } from '../model-access/gatewayKeyRejection.js';
import { observePluginEngineTurn, refreshInstalledPluginApps } from '../cindy-brain/index.js';
import { readCodexCompactionState } from './compaction-settings-store.js';
import { configureSessionModelInterfaceStorage, sessionModelInterface } from './session-model-interface.js';
import { assertSessionImageInputSupported } from './sessionImageInputCore.js';
import { readPoolExecutionRoute } from '../subscription-accounts/session.js';
import { readGeneratedImageEpoch } from '../cindy-media/generatedImageStorage';
import { readTaskMedia } from '../cindy-media/taskMediaRead.desktop';
import { resolveHelperSurface } from '../mcp-integrations/helperSurface.js';
import { applyBotRuntimeToolPolicy } from './botRuntimeToolPolicy.js';
import { readAgentCapabilityCatalog, type AgentCapabilityQuery } from './agentCapabilityCatalog.js';
import { readAcpSendToSessionHint } from './acpSendToSessionHint.js';
import { listCindyManagedSkills, prepareCindyCodexSkills, markCindyOfficialSkills } from './managed-skills.js';
import { scanLocalCustomizations } from '../skillhub/customizationScanHost';
import { createCompanionImportProvider } from '../bot-import/importProvider.js';
import { COMPANION_CONNECTIONS_MCP_NAME, createCompanionConnectionsProvider, readCompanionConnectionsAvailability } from '../bot-import/connectionProvider.js';
import { resolveCompanionRuntimeEnvironment } from '../bot-import/runtime.js';
import { registerCodexTextOnlyPolicy } from './codex-text-only-policy.js';
import { createLaunchBinaryResolver } from './launch-binary.js';
import { readDisabledSkillPaths } from '../skillhub/activationPreferences';
import { resolveLocalMcpDuplicateChoices } from './mcp-duplicate-preferences.js';
import { cindyMakeManager } from '../cindy-make/manager.js';
import { makeSourceRoot } from '../cindy-make/sourcePaths.js';
import { captureHostPersonalization } from '../host-settings/startup.js';
import { currentPersonalizationRevision } from '../host-settings/personalization.js';
import { clearCodexAccountUsageSnapshot, peekClaudeSubscriptionUsageSnapshot } from '../usageBroadcaster.js';
import { reconcileAsyncQuestionNotPending } from '../messagePersistBroadcaster.desktop.js';

import { createMediaDownloadContext } from '../cindy-media/mediaDownloadApproval.js';
import { setPluginModelPickerAgentProvider, setPluginRouteAgentStatusProvider } from '../cindy-brain/ghostModelPicker.js';
import { isCodexAccountProvider, setCodexAccountRetirement } from './codex-account-auth.desktop.js';
import { withSubscriptionAccounts } from '../subscription-accounts/agent.js';
import { refreshAutoModelGroupRoutes } from '../model-groups/desktopResolver.js';
import { readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { prepareLegacyOpenAiPool } from '../subscription-accounts/openAiPoolMerge.js';
import { onSubscriptionPoolCodexModelsChanged, onSubscriptionPoolClaudeModelsChanged } from '../subscription-accounts/runtime.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT } from '@cindy/maker-core';
import { installPluginEngines } from './acp-host.js';
import { createPluginEngineSkillLister } from './pluginEngineSkills.js';
import { builtinAgentKindOrNull } from './engineKind.js';
import { readCodexThreadStorageReadOnly, prepareCodexResumeSession, resolveCodexThreadStorage, recordCodexThreadLocation } from './codex-thread-storage.js';
import { createSessionArchiveSync, prepareArchiveSessions } from './session-archive-sync.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { pluginEngineStartFastMode } from '../maker-ipc/pluginEnginesIpc.js';
import { readSessionSenderMessageAnchor } from '../maker-ipc/senderMessageAnchor.js';
import { setSessionArchiveSyncRequester } from '../localDb/sessionArchiveSync.js';
import { getActiveAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { remoteCodexProvider } from './ssh-codex-models.js';
import { getActiveAuthRealm, getAuthState } from '../authManager.js';
import { getCustomProvider, updateCustomProviderIfUnchanged } from './custom-provider-store.js';
import { refreshCustomProvidersIntoCatalog } from './createDesktopProviderService.js';
import { hasCodexApiConnections, setCodexApiModelProbe } from './codex-api-model-capabilities.js';
import { acquireWorktreeRuntimeLease, releaseWorktreeRuntimeLease, type WorktreeRuntimeLease } from '../worktree/runtimeLeases';
import { assertPrecreatedSessionNotCancelled } from '../worktree/precreatedCancellation';
import { app, BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  Maker,
  type Session,
  ClaudeCodeAgent,
  CodexAgent,
  configureDefaultImageResizer,
  startReadsLocalStartupUserPrompt,
  type AgentKind,
  type ClaudeCommandGateAdapter,
  type EngineKind,
  type InteractionRequest,
  type AutoReviewDelegate,
  type McpProvider,
} from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import {
  getActiveCatalog,
  getActiveCatalogRevision,
  getLocalCatalogOverridesSnapshot,
  setActiveCatalogChangedListener,
  setDiscoveredCodexModels,
  hasCodexApiModelCapabilities,
  setCodexApiModelCapabilities,
} from './active-catalog.js';
import {
  createCodexModelBackfillCoordinator,
  type CodexBackfillOutcome,
  type CodexModelBackfillCoordinator,
} from './codex-model-backfill.js';
import { unobservedStage, type ReadinessStageObserver } from './readiness-stage-timings.js';
import { createOrcaWorkerBridgeMcpProvider, type OrcaBridgeMcpDeps } from '@cindy/orca-workflow';
import { createWorkerBatchStore, LspServerPool } from '@cindy/mcps';
import { listCustomMcpRuntimeGenerations } from './custom-mcp-store.desktop.js';

import { createMessage } from '../localDb/ipc/messages.js';
import { createCindyMakeMcpProvider } from '../cindy-make/mcpProvider.js';
import { captureMakeHistoryStore } from '../cindy-make/historyOwner.js';
import { captureMakeHistoryCompletion } from '../cindy-make/historyCapture.js';
import { broadcastMakeRemoteChanged } from '../cindy-make/remoteBroadcast.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import {
  collectCindyMakeChanges,
  createCindyMakeCompletionTracker,
} from '../cindy-make/completion.js';
import { isCindyMakeWorktreePath } from '../cindy-make/taskWorkspace.js';
import { runSourceGit } from '../cindy-make/sourceGit.js';
import { createMakeToolchainEnvironment } from '../cindy-make/toolchainEnvironment.js';
import { getMessagesForHistory } from '../localDb/chatHistoryReader.js';
import { readCollabLeadSourceExcerpt } from '../maker-ipc/companionCollabContext.js';
import { getWorkerLink, updateWorkerStatus, getRemoteOrcaSession, listWorkersByLead, getActiveTeamByLead } from '../localDb/orcaTeamStore.js';
import { createOrcaRemoteWorkerBridge } from '../maker-ipc/orcaRemoteWorkerBridge.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { makerStartupGate } from './startup-gate.js';
import { cleanupSessionTempAttachments } from '../maker-ipc/normalizeAttachments.desktop.js';
import { resolveGhostFsSessionSnapshot } from '../maker-ipc/ghostFsSessionSnapshot.js';
import { ghostNativeRecoveryObserver, ghostToolLifecycleControl, listAvailableGhostsForAuthorization } from '../cindy-brain/index.js';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';
import { getActiveInteractionRoute, requestHostInteraction } from '../maker-ipc/interactionRouter.js';
import { createDeviceShareSessionPorts, prepareDeviceShareSession, closeDeviceShareSession } from '../device-link/deviceShareSessionCore.js';
import { deviceShareProfile, invokeDeviceShare } from '../device-link/deviceShareRuntime.js';
import { setAgentAppUpdateSessionHost } from '../agent-app-update/index.js';
import { isAppUpdateOwnerTurn } from '../agent-app-update/callerAuthority.js';
import { markKnownOrcaWorkerSession } from '../maker-ipc/orcaManualInterrupt.js';
import { markOrcaMcpHydratedIfNeeded } from '../maker-ipc/orcaMcpHydrationCache.js';
import { acpOrcaDiscoveryHandoff, appendOrcaDiscoveryPrompt, isLocalAcpOrcaDiscoveryStartup, preparePersistedOrcaSessionStart, reconcileOrcaRemoteWorkerBeforePublish } from '../maker-ipc/orcaSessionStartOptions.js';
import {
  hydrateBotProfileRuntime,
  markBotProfileRuntimeApplied,
  markBotProfileRuntimeFailed,
  type BotProfileRuntimeDeps,
  type BotProfileRuntimeSnapshot,
} from '../maker-ipc/botProfileRuntime.js';
import { collectBotOwnSkillMounts } from '../maker-ipc/botSkillService.js';
import { collectGroupCollaborationSkillMount, isGroupCindyTask } from '../maker-ipc/groupCollaborationSkill.js';
import { buildBotMcpCatalog } from './botMcpCatalog.js';
import { createBotCapabilityService, type BotCapabilityServiceDeps, type BotCapabilityUpdate } from '../maker-ipc/botCapabilityService.js';
import {
  botProfileDir,
  ensureBotContentDirs,
  migrateLegacyBotProfileFolder,
  readBotProfileFolder,
} from '../maker-ipc/botProfileFolder.js';
import { readBotCoreMemorySummary, readBotWorkspaceRules } from '../maker-ipc/botProjectMemory.js';
import { readGroupBotSettingsEntry } from '../maker-ipc/groupBotSettingsStore.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { readBotLinkedProjects } from '../maker-ipc/botLinkedProjectStore.js';
import {
  listBotTeammates,
} from '../localDb/botHistoryScope.js';
import { prepareBotWorkspaceRuntime } from '../maker-ipc/botWorkspaceRuntime.js';
import { broadcastBotRemoteResourceChanged } from '../maker-ipc/botRemoteResourceInvalidation.js';
import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';
import {
  dispatchInterAgentMessage,
  captureRemoteWorkerReportSettlement,
  deliverRemoteWorkerReport,
  captureLocalWorkerReport,
  getOrcaWorkerReportQueue,
  getSessionActiveInputClientIds,
  getSessionInputProvenance,
  hasQueuedWorkerUserInput,
  isActiveInputOwnerAuthored,
  confirmTaskAction,
  isActiveInputAccountScoped,
  isSessionInTurn,
  wireSessionToIpc,
  releaseSessionBindingsForOwnerBoundary,
  recordRemoteReadInterrupted,
  recordRemoteRunEnded,
  clearRemoteReadInterruption,
  reconcilePendingAsyncQuestionNotPending,
} from '../maker-ipc/register.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { readProviderGroupBinding } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { readModelGroupSessionBinding } from '../model-groups/sessionBindings.js';
import { verifiedPluginGroupMember } from '../provider-group/pluginGroupSessionEligibility.js';
import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import { createSubscriptionFastPolicy } from './subscription-fast-policy.js';
import { isSharedGuestTurnActive } from './sharedGuestTurnRegistry.js';
import { getProviderGroupGuestSwitch } from '../provider-group/guestSwitch.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { notifyLocalProvidersChanged } from '../provider-sync/localProviderChanges.js';
import {
  captureRemoteControlTargetAccess,
  getSelfDeviceId,
  captureDesktopSharedTaskCommand,
  openRemoteLink,
  remoteBackgroundInvoke,
  remoteInvoke,
  setProviderShareDirectTargetActiveCheck,
} from '../device-link/index.js';
import { isCrossRegionProviderShareTarget, renewCrossRegionProviderShareLink } from '../device-link/providerShareCrossRegion.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import {
  parseProviderShareAgentDeviceId,
  receivedShareCredentialTrustInfo,
  skipsReceivedShareCredentialConsent,
  trustReceivedShareCredentialConsent,
} from '../device-link/providerShareGuest.js';
import { t } from '../i18n.desktop.js';
import { createAutoReviewAskText } from './autoReviewAskText.js';
import { MACHINE_STATUS_CHANNEL } from '@cindy/device-link';
import { invokeDeviceValue } from '../maker-ipc/orcaRemoteWorkers.js';
import { readOrcaReportRecord } from '../maker-ipc/orcaReportRecord.js';
import { createHistoryRemoteDeps } from '../mcp-integrations/historyDevices.js';
import { WorktreeManager, WorktreePool } from '../worktree/index.js';
import { getReadyBinaryPath, getCachedBinaryStatus } from '../agent-binaries/index.js';
import {
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import {
  desktopClaudeAuthAdapter,
  desktopCodexAuthAdapter,
  getCodexHome,
  readClaudeApiKey,
} from './auth-adapters.js';
import { syncOpenAiMediaAfterCodexAuthChange } from './model-discovery/openai-media.js';
import {
  desktopSessionStorage,
  isCurrentCodexImport,
  readCodexHistoryHasProductPrompt,
  writeCodexHistoryHasProductPrompt,
} from './session-storage.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { guardedOutboundFetch } from './outbound-fetch.desktop.js';
import { captureCodexLocalAuthPolicy, needsClaudeMidConversationSystemFallback, resolveConnectedDefaultProviderIdForModel } from './provider-route.js';
import { resolveSessionCcDebugFile, trackSessionCcDebugFile } from '../logger.js';
import { resetProviderModelAutoRefreshCooldowns } from './provider-model-auto-refresh.js';
import { getThinkingEnabledFromMemory } from './newMakerDefaultsCache.js';
import { registerUsagePricing, registerClaudeRequestStartedAt, clearUsagePricing } from './model-usage-pricing.js';
import { getSessionFastMode } from './session-effort-store.js';
import { createSshDaemonTransport } from './codex-remote-transport.js';
import { getRemoteSshPool, broadcastSilentInstallStatus, ensureRemoteAgentInstalledOrInstall } from '../remote-ssh/index.js';
import {
  getRemoteAgentProxyEnv,
  reconcileCodexAgentProxyEnv,
} from '../remote-ssh/agent-proxy.js';
import {
  createSshPiDaemonTransport,
  createRemotePiFileOps,
  resolveRemotePiBinaryPath,
} from './pi-remote-transport.js';
import { ensurePiManagerInstalled } from './pi-manager-client.js';
import {
  createPiRemoteProviderForwardLease,
  probePiRemoteProviderEndpoint,
} from './pi-remote-provider-forward.js';
import { openCcManagerSession } from './cc-manager-client.js';
import { routeInjectedRemoteMcpApprovalsThroughCindy } from './remote-claude-permission-mode.js';
import { getRemoteClaudeBinaryPath } from '../remote-ssh/cc-manager-install.js';
import {
  createBashConcurrencyHooks,
  mergeClaudeHooks,
} from './claude-hooks/bash-concurrency-hook.js';
import { createReadImageHook } from './claude-hooks/read-image-hook.js';
import { createDesktopInputShellGuardEvaluator } from './claude-hooks/desktop-input-shell-guard-hook.js';
import { createMacosHeadlessChromeShellGuardEvaluator } from './claude-hooks/macos-headless-chrome-shell-guard-hook.js';
import { sharedCodexCommandGate, sharedCommandGate } from './shared-command-gate.js';
import {
  deriveAvailableModels,
  refreshCatalogDerivedModels,
  resolvePiRuntimeModelDescriptor,
  resolvePiGatewayDescriptorProviderId,
} from './catalog-to-descriptors.js';
import { getDesktopProviderModelAccessCatalog } from './subscriptionPoolCatalog.desktop.js';
import { resolveDesktopModelContextProviderId, readStoredSessionContextWindowBudget, resolveConfiguredContextWindow, applySessionContextWindowBudgetToCreateOpts } from './model-context-settings.js';
import { createClaudeModelResolvers, createCodexModelResolvers } from './engineModelResolvers.js';
import { createCodexCapabilityRouting } from './codexCapabilityRouting.js';
import {
  prepareCodexCustomContextCatalog,
  prepareCodexGuestModelCatalog,
  readNativeCodexCatalog, findCodexCatalogModel, nativeCodexFallbackModel, patchCodexModelMaxContextWindow,
} from './codex-custom-context-catalog.js';
import { buildPiAgent, desktopPiAuthAdapter } from './pi-host.js';
import {
  captureLocalPiPackageRuntimeInvalidationSnapshot,
  settleLocalPiPackageRuntimeSnapshot,
  type PiPackageRuntimeInvalidationSnapshot,
} from './pi-package-runtime-invalidation.js';
import { clearChatgptBridgeCredentialCache, getChatgptBridgeAuthForDispatch } from './anthropic-responses-bridge-host.js';
import {
  getDesktopSelectableCatalog,
  getDesktopProviderService,
  reloadActiveCatalogForEndpointChange,
  refreshDiscoveredCodexModels,
  setNativeProviderClaimListener,
} from './createDesktopProviderService.js';
import {
  clearAnthropicDiscoveredModels,
  requestAnthropicModelProbe,
  setAnthropicModelProbe,
} from './model-discovery/anthropic.js';
import {
  buildDesktopClaudeRuntimeConfig,
  desktopCodexRuntimeConfig,
  ensureBundledRipgrepReady,
  getRipgrepBinaryPath,
} from './runtime-configs.js';
import { createDeviceAgentStarter } from '../remote-agent/controller/service.js';
import { createSleepTimeoutGate, isLocalSleepExecution } from '../sleepAware.js';
import type { RemoteExecBackgroundContinuation } from '../remote-agent/controller/backgroundJobWakeup.js';
import {
  clearPluginEngineBackgroundActivity,
  noteExecutorBackgroundCommandWork,
} from './claude-session-background-activity.js';
import { hasActiveSharedTaskTarget } from '../remote-agent/controller/providerShareTaskLocation.js';
import { extractReviewPdfTextInChild } from '../reviewer/reviewPdfProcess.js';
import { disposeRemoteAgentHost, installRemoteAgentHost } from '../remote-agent/host/service.js';
import { disposeLocalAgentHost, installLocalAgentHost } from '../local-agent/service.js';
import {
  getClaudeEndpoint,
  resolveClaudeAgentEndpoint,
  trackClaudeRequestSession,
  setClaudeProxyGatewayKeyReader,
} from './anthropic-compat-proxy-host.js';
import { resolveRemoteClaudeRoute } from './remote-claude-route.js';
import { resolveDesktopClaudeSubagentModelAccess } from './subagent-model-access.js';
import { claudeSubagentUsageBridge } from './claude-subagent-usage-bridge.js';
import { createAutoPermissionReviewer } from './auto-permission-reviewer.js';
import { createToolLoopReviewer } from './tool-loop-reviewer.js';
import { createCustomAutoReviewFallback, requestExplicitUtilityText, requestUtilityText } from '../utility-model/oneShotCandidates.js';
import {
  AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS,
  createAutoReviewModelRouter,
} from './auto-review-model-router.js';
import { ensureCurrentAccountProviderReadiness } from './account-provider-readiness-ensure.js';
import { ACCOUNT_PROVIDER_NOT_READY_CODE } from '../../shared/accountProviderReadiness.js';
import { listBotImConnectionsForBot } from '../im/shared/botImConnectionStore.js';
import { listPersonalChannelsForCompanion } from '../im/shared/personalChannelStore.js';
import { isSharedChannelSession, noteSessionStartAccountIndex } from '../im/shared/channelSessionLanes.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { withholdAccountMemoryIndexInSharedConversation } from './shared-conversation-memory.js';
import {
  getCodexBudgetResponse,
  getCodexLocalRequestBodyLimit,
  hasCodexUpstreamServerError,
  getRejectedCodexDownshiftModel,
  getObservedCodexUpstreamCapacity,
  subscribeCodexUpstreamCapacity,
  armCodexHttpRecovery,
  clearCodexProxyAuthInjection,
  ensureCodexControlPlaneProxyReady,
  ensureCodexCustomContextProxyReady,
  ensureCodexProxyReady,
  getCodexControlPlaneProxyEndpoint,
  getCodexCustomContextProxyEndpoint,
  getCodexProxyAuthInjectionState,
  getCodexProxyEndpoint,
  getObservedCodexSubagentIdentity,
  getCodexThreadUpstreamOrigin,
  isCodexControlPlaneProxyHandleReady,
  isCodexCustomContextProxyHandleReady,
  isCodexProxyHandleReady,
  releaseCodexCustomContextProxy,
  setCodexProxyAuthInjection,
  setCodexProxyGatewayKeyReader,
  setCodexSubagentOAuthReader,
  registerComposed as registerCodexProxyComposed,
  registerChildThread as registerCodexProxyChildThread,
  registerReviewerRouteContext as registerCodexReviewerRouteContext,
  setCodexAppliedCustomProviderRoutes,
  unregister as unregisterCodexProxyPrompt,
} from './codex-proxy-host.desktop.js';
import { createDesktopMcpProviders } from '../mcp-integrations/mcp-providers.js';
import { clearHostToolProviders } from '../mcp-integrations/hostToolCaller.js';
import { appendPluginMarketDiscoveryPolicy, getGhostRosterSnapshot } from '../mcp-integrations/ghost.desktop.js';

const getEngineGhostRosterSnapshot = (ctx: { workingDir?: string }): { prompt: string; visibleCount: number | null } => {
  const snapshot = getGhostRosterSnapshot(ctx);
  return ctx.workingDir?.trim() ? { ...snapshot, prompt: appendPluginMarketDiscoveryPolicy(snapshot.prompt) } : snapshot;
};
const getEngineGhostRosterPrompt = (ctx: { workingDir?: string }): string => getEngineGhostRosterSnapshot(ctx).prompt;
import { STARTUP_GHOST_TOOLS_OWNER_KEY } from '../cindy-brain/startupGhostTool.js';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { isManagedDialogueWorkspace } from '../localDb/dialogueWorkspace.js';
import { getPiExtraSpawnConfig, invalidatePiEnvironment } from '../mcp-integrations/piEnvironment.desktop.js';
import {
  captureKnownFileBefore,
  noteOpaqueTurnChange,
  recordKnownFilePreimage,
} from '../turn-change-set/store.js';
import {
  getBuiltinMcpServerNames,
  registerCustomMcpArrays,
  refreshCustomMcpProviders,
  resetCustomMcpRegistry,
} from '../mcp-integrations/custom-mcp-registry.desktop.js';
import {
  ESSENTIAL_PLUGIN_IDS,
} from './plugins/types.js';
import { cleanupComputerDriverSession } from '../mcp-integrations/computer.desktop.js';
import { createPluginRegistry, resetPluginRegistry } from './plugins/index.js';
import {
  withCodexMcpDiscoveryContext,
  getActiveCodexBridgeInstanceId,
  getActiveCodexBridgeServerNames,
  getCodexExtraSpawnConfig,
  registerCodexMcpThreadContext,
  registerCodexDescendantMcpProbe,
  prepareCodexMcpToolCancellation,
  setCodexEnvironmentShutdownHook,
  unregisterCodexMcpThreadContext,
  closeCodexMcpSessionInstance,
} from '../mcp-integrations/codexEnvironment.desktop.js';
import { REMOTE_ALLOWED_SERVER_NAMES, type CodexHttpBridge } from '../mcp-integrations/codexHttpBridge.desktop.js';
import { setRemoteMcpBridgeTokenRotatedHook } from '../mcp-integrations/remoteMcpBridgeToken.js';
import type { BotToolsetContext } from '../../shared/botRemoteCapabilities.js';
import { isBotToolsetProviderAvailable } from './botToolsetAvailability.js';
import {
  ensureRemoteMcpForward,
  buildRemoteCodexSessionMcpConfig,
  setRemoteMcpForwardRearmedHook,
  stripRemoteCodexMcpConfig,
} from '../remote-ssh/codex-remote-mcp.js';
import {
  prepareCcRemoteQueryMcp,
  CC_MCP_DISABLED_FINGERPRINT,
  readCcAppliedFingerprint,
  writeCcAppliedFingerprint,
} from './cc-remote-mcp.js';
import {
  getRemoteSessionStartEnsure,
  getRemoteCodexLiveTurnChecker,
  setRemoteCcTurnSettledHandler,
  setRemoteCcStaleQuery,
} from './remote-session-start-ensure.js';
import {
  refreshRemoteCodexMcpAfterBridgeRecreate,
  invalidateRemoteCcQueriesForMcpGenerationChange,
  maybeDetachStaleRemoteCcQuery,
} from './remote-codex-mcp-recovery.js';
import {
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
  readDisabledBuiltinPluginIds,
} from '../mcp-integrations/codexBuiltinToolPolicy.js';
import {
  buildCodexProxySpawnArgs,
  CODEX_CINDY_COMPACT_PROVIDER_ID,
  CODEX_GATEWAY_PROVIDER_ID,
  CODEX_SUMMARY_COMPACT_PROVIDER_ID,
  CODEX_OPENAI_COMPACT_PROVIDER_ID,
} from './codex-gateway-config.desktop.js';
import {
  buildCodexCustomProviderArgs,
  deriveCodexCustomProviderRoutes,
  registerCodexScopedCustomProviderRoutes,
  toCodexCustomProviderHostRoutes,
} from './codex-custom-provider-route.js';
import {
  buildCodexSubagentSpawnArgs,
  codexHostUsesSmartSubagentRouting,
  resolveCodexSubagentRoutingProfile,
  type CodexSmartSubagentConfig,
} from './codex-subagent-config.js';
import { restrictCodexRoutesToGuestProvider } from './guest-provider-route-store.js';
import {
  codexSmartSubagentRoutingSignature,
  prepareCodexSmartSubagentConfig,
  selectCodexSmartSubagentCandidates,
  withParentReasoningEffort,
} from './codex-smart-subagent-routing.js';
import { readSubagentModelSettings } from './subagent-model-settings-store.js';
import {
  registerAgentProcess,
  registerCodexProcessRole,
} from '../process-monitor/codex-process-registry.js';
import { getOutboundPathSnapshotFor } from './outbound-proxy-resolver.js';
import { attachAgentsToMakerMemory, createDesktopMakerMemoryManager } from './maker-memory-host.js';
import { createMemoryReviewOneShot } from './memory-review-one-shot.js';
import {
  rehydrateCloseSuppression,
  shouldSkipOnCloseSideEffects,
  withRehydrateCloseSuppressed,
} from './rehydrateCloseSuppression.js';
import {
  freezeSessionProviderAtStart,
  getSessionProvider,
  hydrateSessionProvider,
} from './session-provider-store.js';
import { CodexCredentialModeSwitchBusyError, prepareLocalCodexCredentialModeSwitch } from './codex-credential-switch.js';
import { createOrcaTeamStoreAdapter } from './orcaTeamStoreAdapter.js';
import { broadcastOrcaWorkerChanged } from './orcaWorkerBroadcast.js';
import {
  getDesktopClaudeReadOnlyAllowedTools,
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
} from './mcp-tool-approval-policy.js';
import {
  isDesktopCodexModelsCacheStale,
  mapCodexAppServerModelsToCatalog,
} from './codex-model-discovery.js';
import { codexCatalogVersion } from '../agent-binaries/codexCatalogVersion.js';
import {
  createProjectSkillLinksPrepHandoff,
  prepareSharedProjectSkillLinks,
  type ProjectSkillLinksPrepHandoffToken,
} from './shared-global-skills.js';
import { followReferenceModelPricingAfterProviderChange } from '../usage/referenceModelPricing.js';
import {
  desktopCapabilityRoutingPolicyFor,
  withHostSuppressedSkillPaths,
} from './capability-routing.js';
import {
  prepareCodexBrowserCompanion,
  resolveCodexBrowserCompanionSpawnConfig,
} from './codex-browser-companion.js';
export { withRehydrateCloseSuppressed };

type RemoteCcQuery = Awaited<
  ReturnType<NonNullable<ConstructorParameters<typeof ClaudeCodeAgent>[0]['remoteCcQueryFactory']>>
>;

let _maker: Maker | null = null;
setPluginModelPickerAgentProvider(() => _maker?.listAvailableAgents() ?? []);
setPluginRouteAgentStatusProvider(async (agent) => _maker?.getAgentStatus(agent as AgentKind, { binaryOnly: true }));
let remoteWorkerBridge: ReturnType<typeof createOrcaRemoteWorkerBridge> | null = null;
let workerBridgeProvider: ReturnType<typeof createOrcaWorkerBridgeMcpProvider> | null = null;

export function prepareRestoredOrcaReportAcceptance(sessionId: string) {
  return workerBridgeProvider?.prepareLeadReportAcceptance(sessionId);
}

export function handleRemoteWorkerBridge(
  raw: unknown,
  caller: { controllerDeviceId: string; sharedTask?: unknown } | null,
) {
  if (!remoteWorkerBridge) throwIpcError('PRECONDITION_FAILED', 'worker bridge unavailable');
  return remoteWorkerBridge.handle(raw, caller);
}
const AGENT_APP_UPDATE_TURN_DRAIN_MS = 2 * 60 * 1000;
const pendingBotRuntimeSnapshots = new Map<string, BotProfileRuntimeSnapshot>();
const worktreeRuntimeLeases = new WeakMap<object, WorktreeRuntimeLease>();
const projectSkillLinksPrepHandoff = createProjectSkillLinksPrepHandoff();
const pendingProjectSkillLinksTokens = new WeakMap<object, ProjectSkillLinksPrepHandoffToken>();
let botRuntimeResourcePreflight:
  | ((opts: MakerSessionCreateOpts) => Promise<BotProfileRuntimeSnapshot | null>)
  | null = null;
let _registerPiAgent: (() => boolean) | null = null;
let providerAccessRuntimeRefreshListener: (() => void) | null = null;
let modelContextRuntimeRefreshListener: (() => void) | null = null;
let modelGroupRuntimeRefreshListener: (() => void) | null = null;

export function setModelContextRuntimeRefreshListener(listener: (() => void) | null): void {
  modelContextRuntimeRefreshListener = listener;
}

export function setModelGroupRuntimeRefreshListener(listener: (() => void) | null): void {
  modelGroupRuntimeRefreshListener = listener;
}

export function setProviderAccessRuntimeRefreshListener(listener: (() => void) | null): void {
  providerAccessRuntimeRefreshListener = listener;
}

const requestAutoReviewText = createAutoReviewModelRouter({
  logger: desktopMakerLogger,
  createAuxiliaryFallback: createCustomAutoReviewFallback,
});

let autoReviewContextResolver: AutoReviewDelegate['prepareRequest'];
export function setAutoReviewContextResolver(resolver: AutoReviewDelegate['prepareRequest']): void {
  autoReviewContextResolver = resolver;
}

export const reviewAutoPermissionAction: AutoReviewDelegate = createAutoPermissionReviewer({
  logger: desktopMakerLogger,
  managesRetries: true,
  resolveRequestTimeoutMs: () => AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS,
  requestText: (request, prompt, { signal }) => requestAutoReviewText(prompt, signal, request.sessionId),
  hostAskText: createAutoReviewAskText(t),
});
const reviewToolLoop = createToolLoopReviewer({
  requestText: (prompt, opts) => requestUtilityText(getMaker(), prompt, { ...opts, source: 'tool-loop-review' }),
});

reviewAutoPermissionAction.hasQueuedWorkerUserInput = sessionId => hasQueuedWorkerUserInput(sessionId);
reviewAutoPermissionAction.prepareRequest = async request => {
  if (!autoReviewContextResolver) throw new Error('Authorization context is not ready');
  return autoReviewContextResolver(request);
};

let _codexModelBackfill: CodexModelBackfillCoordinator | null = null;
let _codexApiModelBackfill: CodexModelBackfillCoordinator | null = null;

const broadcastSelectableModels = createSelectableModelsBroadcast({
  refreshCapabilities: () => {
    if (_maker) refreshCatalogDerivedModels(_maker, getDesktopSelectableCatalog());
  },
  refreshModelGroups: () => { modelGroupRuntimeRefreshListener?.(); },
  refreshProviderAccess: () => { providerAccessRuntimeRefreshListener?.(); },
  windows: () => BrowserWindow.getAllWindows(),
  notifyRemote: (channel, payload) => { tapWindowBroadcast(channel, payload); },
  notifyLocalProviders: () => notifyLocalProvidersChanged(),
  refreshReferencePricing: () => followReferenceModelPricingAfterProviderChange(),
  warn: (message, details) => desktopMakerLogger.warn(message, details),
});

export function refreshSelectableModelsAndBroadcast(payload: Record<string, unknown>, remoteVisible = true): void {
  broadcastSelectableModels(payload, remoteVisible);
}

setActiveCatalogChangedListener((revision, remoteVisible) => {
  try {
    refreshSelectableModelsAndBroadcast({ revision }, remoteVisible);
    modelContextRuntimeRefreshListener?.();
  } catch (error) {
    desktopMakerLogger.warn('active catalog capabilities refresh failed', {
      revision,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
});

onSubscriptionPoolCodexModelsChanged(() => {
  refreshSelectableModelsAndBroadcast({ providerId: 'openai' });
  modelContextRuntimeRefreshListener?.();
});
onSubscriptionPoolClaudeModelsChanged(() => {
  refreshSelectableModelsAndBroadcast({ providerId: 'anthropic' });
  modelContextRuntimeRefreshListener?.();
});

setNativeProviderClaimListener(() => {
  resetProviderModelAutoRefreshCooldowns();
  try {
    refreshSelectableModelsAndBroadcast({});
  } catch (error) {
    desktopMakerLogger.warn('native provider claim broadcast failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

export function refreshProviderAccessAfterAuthChange(): void {
  resetProviderModelAutoRefreshCooldowns();
  void reloadActiveCatalogForEndpointChange()
    .then(() => {
      refreshSelectableModelsAndBroadcast({});
    })
    .catch((error) => {
      desktopMakerLogger.warn('provider catalog reload after auth realm change failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  try {
    refreshSelectableModelsAndBroadcast({});
  } catch (error) {
    desktopMakerLogger.warn('provider access refresh after auth change failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
let _codexAgent: CodexAgent | null = null;
let _sessionArchiveSync: ReturnType<typeof createSessionArchiveSync> | null = null;
let _mcpProviders: Partial<Record<AgentKind, McpProvider[]>> = {};
const forcedFreshCcBridgeSessions = new Set<string>();
const staleInvalidatedCcSessions = new Set<string>();
const PI_MCP_FORWARD_PORT_START = 47981;
const REMOTE_AGENT_PDF_TIMEOUT_MS = 30_000;
const REMOTE_AGENT_PDF_MAX_BYTES = 32 * 1024 * 1024;
let _lastBridgeForForcedFresh: CodexHttpBridge | null = null;
let _initialCustomMcpRefresh: Promise<void> | undefined;
type CodexLocalCredentialChangeGuard = Awaited<
  ReturnType<CodexAgent['beginLocalHostCredentialChange']>
>;
let _codexCredentialChangeGuard: CodexLocalCredentialChangeGuard | null = null;

let _beforeLocalCodexSessionStartHook: (() => Promise<boolean>) | null = null;
export function setBeforeLocalCodexSessionStartHook(hook: (() => Promise<boolean>) | null): void {
  _beforeLocalCodexSessionStartHook = hook;
}

let _remoteExecBackgroundContinuation: RemoteExecBackgroundContinuation | null = null;
export function setRemoteExecBackgroundContinuation(
  continuation: RemoteExecBackgroundContinuation | null,
): void {
  _remoteExecBackgroundContinuation = continuation;
}

let _scheduleCodexGatewayKeyRefresh: (() => void) | null = null;
export function setCodexGatewayKeyRefreshHook(hook: () => void): void {
  _scheduleCodexGatewayKeyRefresh = hook;
  hook();
}

export function scheduleCodexGatewayKeyRefresh(): void {
  _scheduleCodexGatewayKeyRefresh?.();
}

export function listCodexGatewayHostKeys(): string[] {
  return _codexAgent?.getLocalHostKeysForCredentialMode('gateway-key') ?? [];
}

export async function refreshCodexGatewayHost(
  targetHostKey: string,
  stillValid: () => Promise<boolean>,
): Promise<void> {
  if (_codexCredentialChangeGuard) throw new CodexCredentialModeSwitchBusyError([]);
  const maker = _maker;
  const agent = _codexAgent;
  if (!maker || !agent) return;
  await refreshCodexGatewayRuntime({ maker, agent, targetHostKey, stillValid, isSessionInTurn,
    isCurrent: () => _maker === maker && _codexAgent === agent });
}

let _resolveBotCapabilityAgentKind: BotCapabilityServiceDeps['resolveBotAgentKind'] | null = null;
let _iMessageGroup: BotCapabilityServiceDeps['iMessageGroup'];
let _readBotConversationConnections: BotCapabilityServiceDeps['readConversationConnections'];
export function setBotConversationConnectionsReader(
  reader: NonNullable<BotCapabilityServiceDeps['readConversationConnections']>,
  iMessageGroup?: BotCapabilityServiceDeps['iMessageGroup'],
): void {
  _readBotConversationConnections = reader;
  _iMessageGroup = iMessageGroup;
}

export function setBotCapabilityAgentKindResolver(
  resolver: BotCapabilityServiceDeps['resolveBotAgentKind'] | null,
): void {
  _resolveBotCapabilityAgentKind = resolver;
}

function detachActiveRemoteCodexSessions(hostId: string, reason: string): void {
  for (const s of _maker?.listActiveSessions() ?? []) {
    if (s.agentKind !== 'codex' || s.remoteHostId !== hostId) continue;
    if (s.isTurnRunning()) continue;
    void s.detach().catch((err) => {
      desktopMakerLogger.warn('remote codex session detach after daemon rebootstrap failed', {
        sessionId: s.id,
        hostId,
        reason,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

function invalidateActiveRemoteCcQueries(opts: { hostId?: string; reason: string }): void {
  invalidateRemoteCcQueriesForMcpGenerationChange(
    {
      listRemoteCcSessions: () =>
        (_maker?.listActiveSessions() ?? []).filter((s) => s.agentKind === 'claude-code'),
      clearFreshMark: (sessionId) => {
        forcedFreshCcBridgeSessions.delete(sessionId);
        staleInvalidatedCcSessions.add(sessionId);
      },
      log: desktopMakerLogger,
    },
    opts,
  );
}

export function handleCodexEnvironmentShutdownForRemote(): void {
  invalidateActiveRemoteCcQueries({ reason: 'bridge-shutdown' });
  const hostIds = new Set<string>();
  for (const s of _maker?.listActiveSessions() ?? []) {
    if (s.remoteHostId && s.agentKind === 'codex') hostIds.add(s.remoteHostId);
  }
  const liveTurnChecker = getRemoteCodexLiveTurnChecker();
  for (const hostId of hostIds) {
    const host = getRemoteSshPool().get(hostId);
    if (host?.getStatus() !== 'ready') continue;
    void stripRemoteCodexMcpConfig(host, {
      hasLiveTurnOnHost: liveTurnChecker ?? undefined,
    })
      .then((result) => {
        if (!result.daemonRebootstrapped) return;
        detachActiveRemoteCodexSessions(hostId, 'bridge-shutdown-strip');
      })
      .catch((err) => {
        desktopMakerLogger.warn('remote codex MCP strip on bridge shutdown failed', {
          hostId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

export async function ensureCodexMcpBridgeStartedForRemote(): Promise<{
  port: number;
  serverNames: string[];
  bridgeInstanceId: string;
  bridge: CodexHttpBridge;
} | null> {
  if (!_mcpProviders.codex) return null;
  try {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: _mcpProviders.codex,
      logger: desktopMakerLogger,
    });
    if (!cfg.bridge) return null;
    if (cfg.bridge !== _lastBridgeForForcedFresh) {
      forcedFreshCcBridgeSessions.clear();
      const isRecreate = _lastBridgeForForcedFresh !== null;
      _lastBridgeForForcedFresh = cfg.bridge;
      if (isRecreate) {
        refreshRemoteCodexMcpAfterBridgeRecreate({
          listRemoteCodexHostIds: () => {
            const ids = new Set<string>();
            for (const s of _maker?.listActiveSessions() ?? []) {
              if (s.remoteHostId && s.agentKind === 'codex') ids.add(s.remoteHostId);
            }
            return [...ids];
          },
          getReadyHost: (hostId) => {
            const host = getRemoteSshPool().get(hostId);
            return host?.getStatus() === 'ready' ? host : null;
          },
          ensureBridgeStarted: ensureCodexMcpBridgeStartedForRemote,
          getLiveTurnChecker: getRemoteCodexLiveTurnChecker,
          isCollabEnabled: () => getPluginRegistry().isEnabled('collab'),
          isMakerMemoryEnabled: () => _maker?.makerMemory?.isEnabled() ?? false,
          detachRemoteCodexSessionsOnHost: (hostId) =>
            detachActiveRemoteCodexSessions(hostId, 'bridge-recreate-rebootstrap'),
          log: desktopMakerLogger,
        });
        invalidateActiveRemoteCcQueries({ reason: 'bridge-recreate' });
      }
    }
    return {
      port: cfg.bridge.port,
      serverNames: cfg.bridgeServerNames,
      bridgeInstanceId: cfg.bridge.instanceId,
      bridge: cfg.bridge,
    };
  } catch (err) {
    desktopMakerLogger.error('ensureCodexMcpBridgeStartedForRemote failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function readCodexRuntimeRoute(): Promise<{
  authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth';
}> {
  const frozenAuthInjection = getCodexProxyAuthInjectionState();
  if (frozenAuthInjection) {
    return { authInjection: frozenAuthInjection };
  }
  const hasOAuth = await desktopCodexAuthAdapter.hasCodexOAuthLogin().catch(() => false);
  return { authInjection: hasOAuth ? 'oauth-bearer' : 'env-key' };
}

async function broadcastCodexRuntimeRoute(): Promise<void> {
  const payload = await readCodexRuntimeRoute();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, payload);
    } catch {
    }
  }
}

let lspPool: LspServerPool | null = null;

function getLspPool(): LspServerPool {
  lspPool ??= new LspServerPool({
    userDataPath: app.getPath('userData'),
    logger: desktopMakerLogger.child('lsp-pool'),
  });
  return lspPool;
}

export function isBotToolsetAvailable(input: BotToolsetContext & { toolsetId: string }): boolean {
  return isBotToolsetProviderAvailable(_mcpProviders[input.agentKind] ?? [], input);
}

export async function listBotRuntimeMcpServers({ agentKind, remoteHostId }: { agentKind: AgentKind; remoteHostId?: string }) {
  return buildBotMcpCatalog({
    agentKind,
    remoteHostId,
    providers: _mcpProviders[agentKind] ?? [],
    builtinNames: getBuiltinMcpServerNames(),
    customServers: await listCustomMcpRuntimeGenerations(),
  });
}

function companionToolAgentKind(kind: EngineKind): AgentKind {
  return kind === 'acp' ? 'pi' : kind;
}

export async function readSessionAcpSendToSessionHint(session: Session, reviewMode?: boolean) {
  const owner = getCurrentDbClientSnapshot();
  return readAcpSendToSessionHint({
    agentKind: session.agentKind,
    providers: (_mcpProviders.pi ?? []).filter(provider => provider.name === 'cindy_helper').map(provider => ({
      ...provider, capability: { title: provider.name, description: '', source: 'builtin' as const },
    })),
    context: { agentKind: 'pi', workingDir: session.workDir, sessionId: session.id,
      sessionInstanceId: session.instanceId, remoteHostId: session.remoteHostId },
    reviewMode,
    hasAcceptedHelper: () => session.hasAcceptedMcpServer('cindy_helper') === true,
    isCurrent: () => !!owner && owner === getCurrentDbClientSnapshot() && !isAppSessionBoundaryPending()
      && _maker?.getSession(session.id) === session && !session.hasStartedClosing(),
  });
}

function createDesktopBotCapabilityService() {
  return createBotCapabilityService({
    getMaker, getPluginRegistry, isBotToolsetAvailable,
    prepareSharedSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
    listMcpServers: (input) => listBotRuntimeMcpServers({
      ...input,
      agentKind: companionToolAgentKind(input.agentKind),
    }),
    markOfficialSkills: markCindyOfficialSkills,
    isOwnerInput: (sessionId: string) =>
      !isSharedGuestTurnActive(sessionId)
      && (isActiveInputOwnerAuthored(sessionId) || isActiveInputAccountScoped(sessionId)),
    confirmGroupAccess: (sessionId, input) => confirmTaskAction(sessionId, 'configure_teammate_imessage_group', input),
    iMessageGroup: async (...args) => {
      if (!_iMessageGroup) throw new Error('HOST_NOT_READY');
      return _iMessageGroup(...args);
    },
    readConversationConnections: async (botId) => {
      if (!_readBotConversationConnections) throw new Error('Bot conversation connections reader is not initialized');
      return _readBotConversationConnections(botId);
    },
    resolveBotAgentKind: async (sessionId, chain) => _resolveBotCapabilityAgentKind?.(sessionId, chain) ?? null,
  });
}

export function listBotCreationCapabilities(input: Parameters<ReturnType<typeof createBotCapabilityService>['forCreation']>[0]) {
  return createDesktopBotCapabilityService().forCreation(input);
}

export function listBotSettingsCapabilities(input: Parameters<ReturnType<typeof createBotCapabilityService>['forSettings']>[0]) {
  return createDesktopBotCapabilityService().forSettings(input);
}

export async function validateBotCapabilityAdditions(update: BotCapabilityUpdate): Promise<void> {
  await createDesktopBotCapabilityService().validateAdditions(update);
}

export function getPluginRegistry() {
  return createPluginRegistry();
}

let makerClientMode = false;
export function setMakerClientMode(active: boolean): void {
  makerClientMode = active;
}
export function isMakerClientMode(): boolean {
  return makerClientMode;
}

export function getMaker(): Maker {
  if (makerClientMode) {
    throw new Error('cindy-host owns the runtime; this process is a client');
  }
  if (!_maker) {
    makerStartupGate.assertComplete();
    const requireBinary = createLaunchBinaryResolver();
    const codexPath = () => requireBinary('codex');
    ensureBundledRipgrepReady();

    configureDefaultImageResizer({
      logger: desktopMakerLogger.child('image-resizer'),
    });

    const makerMemoryManager = createDesktopMakerMemoryManager({
      reviewOneShot: createMemoryReviewOneShot(),
    });

    const makerMemoryProviderDeps = {
      getWorkerBatchStore: createWorkerBatchStore(() => isAppSessionBoundaryPending() ? null : getCurrentDbClientSnapshot()),
      beginProjectImportWait: (id: string) => _maker?.getSession(id)?.beginProjectImportWait(),
      runtimeCapabilities: async (context: import('@cindy/mcps').LiziMcpSessionContext, query: AgentCapabilityQuery) => {
        const session = context.sessionId ? _maker?.getSession(context.sessionId) : undefined;
        if (!session || (context.sessionInstanceId && session.instanceId !== context.sessionInstanceId))
          return { ok: false, errorCode: 'CALLER_UNAVAILABLE' };
        const agentKind = context.agentKind;
        if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi')
          return { ok: false, errorCode: 'UNKNOWN_AGENT' };
        const catalog = await listBotRuntimeMcpServers({ agentKind, remoteHostId: context.remoteHostId });
        const providers = (_mcpProviders[agentKind] ?? []).map((provider) => ({
          ...provider,
          capability: provider.capability ?? {
            title: provider.name, description: '',
            source: catalog.find((entry) => entry.name === provider.name)?.source ?? 'custom',
          },
        }));
        const result = await readAgentCapabilityCatalog(providers,
          { ...context, agentKind, getSessionContext: undefined }, query,
          (provider) => {
            const entry = catalog.find((item) => item.name === provider.name);
            const remoteBridgeMissing = context.remoteHostId && agentKind !== 'pi'
              && entry?.source === 'builtin' && !REMOTE_ALLOWED_SERVER_NAMES.has(provider.name);
            if (entry?.available === false || remoteBridgeMissing) return 'transport-unavailable-for-current-runtime';
            return provider.name === COMPANION_CONNECTIONS_MCP_NAME
              ? readCompanionConnectionsAvailability(context) : null;
          },
          (server) => session.readMcpServerTools(server));
        if (_maker?.getSession(session.id) !== session) return { ok: false, errorCode: 'CALLER_UNAVAILABLE' };
        return { ...result, permission: session.stablePermissionModeState,
          hostCapabilities: Object.fromEntries(Object.entries(session.capabilities)
            .filter(([, value]) => value && typeof value === 'object' && 'supported' in value)),
          hostCapabilitiesNote: '宿主支持的交互能力，不等于有同名 Agent 工具。安装 Cindy 更新须调用 install_app_update，由宿主向用户确认后经内置更新器完成；check_app_update 仅检查更新。' };
      },
      botCapabilities: createDesktopBotCapabilityService(),
      createMediaDownloadContext: (sessionId: string, sessionInstanceId: string) => {
        const session = _maker?.getSession(sessionId);
        if (!session || session.instanceId !== sessionInstanceId) return undefined;
        return createMediaDownloadContext(session, () => _maker?.getSession(sessionId) === session);
      },
      getAppVersion: () => app.getVersion(),
      getMakerMemoryManager: () => makerMemoryManager,
      lspPool: getLspPool(),
      get pluginRegistry() { return createPluginRegistry(); },
      invokeRemote: remoteInvoke,
      getLocalDeviceId: getSelfDeviceId,
      captureRemoteControlTargetAccess,
      captureSharedTaskCommand: captureDesktopSharedTaskCommand,
      machineDirectory: {
        listDevices: async () => (await handleListDevices(deviceDirectoryDeps())).devices,
        listDeviceDirectory: async () => {
          const result = await handleListDevices(deviceDirectoryDeps());
          return {
            devices: result.devices,
            ...(result.stale === true ? { stale: true } : {}),
            ...(result.partial === true ? { partial: true } : {}),
          };
        },
        invokeStatus: (deviceId: string) => invokeDeviceValue(remoteBackgroundInvoke, deviceId, MACHINE_STATUS_CHANNEL, []),
      },
      historyRemote: createHistoryRemoteDeps({
        listDevices: () => handleListDevices(deviceDirectoryDeps()),
        getLocalDeviceId: getSelfDeviceId,
        invoke: remoteInvoke,
        captureAccess: () => {
          const owner = captureDataOwnerBroadcastScope();
          const assertCurrent = () => {
            if (!isDataOwnerBroadcastScopeCurrent(owner)) throw new Error('History owner changed');
          };
          assertCurrent();
          return assertCurrent;
        },
      }),
      isCurrentLocalSessionInstance: (
        sessionId: string,
        sessionInstanceId: string | undefined,
      ) => {
        const session = _maker?.getSession(sessionId);
        return Boolean(sessionInstanceId
          && session
          && session.instanceId === sessionInstanceId
          && session.getStatus() === 'active'
          && !session.remoteHostId);
      },
      isCurrentGrokLoginCaller: (sessionId: string, sessionInstanceId: string) => {
        const session = _maker?.getSession(sessionId);
        return Boolean(session && session.instanceId === sessionInstanceId
          && session.getStatus() === 'active' && !isAppSessionBoundaryPending());
      },
      manageUserQuestions: (
        context: import('@cindy/mcps').LiziMcpSessionContext,
        input: Parameters<import('@cindy/maker-core').Session['manageAsyncUserQuestions']>[0],
      ) => {
        const session = context.sessionId ? _maker?.getSession(context.sessionId) : undefined;
        if (!session || session.instanceId !== context.sessionInstanceId || isAppSessionBoundaryPending()) {
          throw new Error('Question caller is no longer active');
        }
        const result = session.manageAsyncUserQuestions(input);
        if (input.action === 'withdraw' && result.results) {
          for (const item of result.results) {
            if (item.status === 'not_pending') {
              reconcilePendingAsyncQuestionNotPending(session.id, item.request_id);
              reconcileAsyncQuestionNotPending(session.id, item.request_id);
            }
          }
        }
        return result;
      },
      askUserQuestionAsync: (
        context: import('@cindy/mcps').LiziMcpSessionContext,
        questions: Parameters<import('@cindy/maker-core').Session['askUserQuestionAsync']>[0],
      ) => {
        const session = context.sessionId ? _maker?.getSession(context.sessionId) : undefined;
        if (!session || session.instanceId !== context.sessionInstanceId || isAppSessionBoundaryPending()) {
          throw new Error('Question caller is no longer active');
        }
        return session.askUserQuestionAsync(questions);
      },
      isStartupToolSessionCurrent: (sessionId: string, instanceId: string, workdir: string) => {
        const session = _maker?.getSession(sessionId);
        return !!session && session.instanceId === instanceId && session.workDir === workdir &&
          session.getStatus() === 'active' && !session.hasStartedClosing() &&
          !session.remoteHostId && !isAppSessionBoundaryPending();
      },
      getLiveSessionGrantState: (sessionId: string, sessionInstanceId: string) => {
        if (!sessionInstanceId) return null;
        const session = _maker?.getSession(sessionId);
        if (!session || session.instanceId !== sessionInstanceId) return null;
        const snapshot = resolveGhostFsSessionSnapshot((id) => _maker?.getSession(id), sessionId, sessionInstanceId);
        const accountInput = isActiveInputAccountScoped(sessionId);
        return {
          contributionAccountAllowed: async (acceptedOperation = false) => {
            const current = () => !isAppSessionBoundaryPending() && _maker?.getSession(sessionId) === session
              && (acceptedOperation ? accountInput : isActiveInputAccountScoped(sessionId));
            if (!current()) return false;
            const db = getCurrentDbClientSnapshot();
            if (!db) return false;
            const surface = await resolveHelperSurface(db.client, sessionId);
            return surface !== 'restricted' && db === getCurrentDbClientSnapshot()
              && current();
          },
          permissionMode: session.stablePermissionModeState?.mode ?? null,
          remoteHostId: session.remoteHostId,
          isCurrent: () => !!snapshot && !snapshot.planModeEnabled && snapshot.permissionMode !== 'plan'
            && snapshot.isCurrent?.() === true,
          reviewAction: snapshot?.reviewAction,
          autoReviewOwner: session.autoReviewOwner,
        };
      },
      requestHostPermission: async (
        sessionId: string,
        sessionInstanceId: string,
        request: Extract<InteractionRequest, { kind: 'permission' }>,
        signal: AbortSignal,
      ) => {
        const session = _maker?.getSession(sessionId);
        if (!session || session.instanceId !== sessionInstanceId) return null;
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(HOST_CONFIRM_TIMEOUT_MS)]);
        return session.runHostInteraction(request, () =>
          requestHostInteraction(session, request, bounded));
      },
    };
    const liveLocalSession = (sessionId: string, sessionInstanceId: string) => {
      const session = _maker?.getSession(sessionId);
      return session && session.instanceId === sessionInstanceId && session.getStatus() === 'active'
        && !session.remoteHostId ? session : null;
    };
    setAgentAppUpdateSessionHost({
      resolveCaller: ({ sessionId, sessionInstanceId }) => {
        const session = liveLocalSession(sessionId, sessionInstanceId);
        if (!session || isAppSessionBoundaryPending()) return 'unavailable';
        return isAppUpdateOwnerTurn({
          turnRunning: session.isTurnRunning(),
          turnOrigin: session.getCurrentTurnOrigin(),
          route: getActiveInteractionRoute(session),
          ownerAuthoredInput: () =>
            !isSharedGuestTurnActive(sessionId)
            && (isActiveInputOwnerAuthored(sessionId) || isActiveInputAccountScoped(sessionId)),
        }) ? 'owner' : 'not-owner';
      },
      countOtherRunningTasks: (callerSessionId) => (_maker?.listActiveSessions() ?? [])
        .filter((session) => session.id !== callerSessionId
          && (isSessionInTurn(session.id) || session.isTurnRunning())).length,
      requestHostPermission: makerMemoryProviderDeps.requestHostPermission,
      waitForCallerTurnToEnd: async ({ sessionId, sessionInstanceId }) => {
        const deadline = Date.now() + AGENT_APP_UPDATE_TURN_DRAIN_MS;
        while (Date.now() < deadline) {
          const session = liveLocalSession(sessionId, sessionInstanceId);
          if (!session || (!session.isTurnRunning() && !isSessionInTurn(sessionId))) return;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      },
    });
    const orcaTeamStoreAdapter = createOrcaTeamStoreAdapter({
      getWorkerLink,
      updateWorkerStatus,
      markKnownOrcaWorkerSession,
      broadcastOrcaWorkerChanged,
      logger: desktopMakerLogger,
    });
    setCodexEnvironmentShutdownHook(handleCodexEnvironmentShutdownForRemote);
    setRemoteMcpBridgeTokenRotatedHook(() => {
      invalidateActiveRemoteCcQueries({ reason: 'bridge-token-rotated' });
    });
    setRemoteMcpForwardRearmedHook((hostId, remotePort) => {
      desktopMakerLogger.info(
        'remote MCP forward re-armed — invalidating remote CC queries on host',
        {
          hostId,
          remotePort,
        },
      );
      invalidateActiveRemoteCcQueries({ hostId, reason: 'forward-rearmed' });
    });
    setRemoteCcStaleQuery((sessionId) => staleInvalidatedCcSessions.has(sessionId));
    setRemoteCcTurnSettledHandler((sessionId) => {
      maybeDetachStaleRemoteCcQuery(
        {
          getSession: (id) => {
            const s = _maker?.getSession(id);
            return s && s.agentKind === 'claude-code' ? s : null;
          },
          hasStaleMark: (id) => staleInvalidatedCcSessions.has(id),
          log: desktopMakerLogger,
        },
        sessionId,
      );
    });
    const orcaBridgeDeps = {
      getMaker: () => {
        if (!_maker) throw new Error('maker not initialized');
        return _maker;
      },
      logger: desktopMakerLogger,
      persistUserMessage: (sessionId: string, message: { clientId: string; content: string }) =>
        createMessage(sessionId, {
          clientId: message.clientId,
          role: 'user',
          content: message.content,
        }).then(() => undefined),
      wireSession: wireSessionToIpc,
      hydrateSessionRoute: (sessionId: string, providerId: string | null) =>
        hydrateSessionProvider(sessionId, providerId),
      ensureRemoteSessionStart: async (params) => {
        const createOpts: {
          id: string;
          agentKind: typeof params.agentKind;
          remoteHostId: string;
          makerMemoryEnabled?: boolean;
        } = {
          id: params.sessionId,
          agentKind: params.agentKind,
          remoteHostId: params.remoteHostId,
        };
        await getRemoteSessionStartEnsure()?.({ createOpts });
        return { makerMemoryEnabled: createOpts.makerMemoryEnabled === true };
      },
      orcaTeamStore: orcaTeamStoreAdapter,
      forwardRemoteWorkerTool: (ctx, tool, args) => remoteWorkerBridge?.forwardTool(ctx, tool, args) ?? Promise.resolve(null),
      readLeadHistory: async ({ leadSessionId, fromMs, limit, cursor, order }) => {
        let page = await getMessagesForHistory({
          sessionIds: [leadSessionId],
          workdir: null,
          fromMs,
          toMs: null,
          agentKind: null,
          roles: ['user', 'assistant'],
          includeRewound: false,
          limit,
          cursor,
          order,
        });
        if (page.items.length === 0 && !cursor && fromMs === null) {
          const excerpt = await readCollabLeadSourceExcerpt(leadSessionId, limit, order, async (query) => (
            await getMessagesForHistory({
              sessionIds: [query.sessionId],
              workdir: null,
              fromMs: null,
              toMs: query.toMs,
              agentKind: null,
              roles: ['user', 'assistant'],
              includeRewound: false,
              limit: query.limit,
              cursor: null,
              order: 'desc',
            })
          ).items);
          if (excerpt) page = { items: excerpt, nextCursor: null, hasMore: false };
        }
        return {
          items: page.items.map((item) => ({
            id: item.id,
            role: item.role === 'assistant' ? 'assistant' as const : 'user' as const,
            content: item.content,
            agentMeta: item.agentMeta,
            createdAt: item.createdAt,
          })),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        };
      },
      readLeadReport: async ({ leadSessionId, reportId, offset }) => {
        const owner = getCurrentDbClientSnapshot();
        if (!owner || isAppSessionBoundaryPending()) throw new Error('Account data is unavailable');
        const page = await readOrcaReportRecord({ leadSessionId, reportId, offset });
        if (isAppSessionBoundaryPending() || getCurrentDbClientSnapshot() !== owner) {
          throw new Error('Account changed');
        }
        return page ? { ...page } : null;
      },
      dispatchInterAgentMessage,
      captureLocalWorkerReport,
      workerReportQueue: {
        list: (identity) => getOrcaWorkerReportQueue().list(identity),
        update: (params) => getOrcaWorkerReportQueue().update(params),
        cancel: (params) => getOrcaWorkerReportQueue().cancel(params),
        merge: (params) => getOrcaWorkerReportQueue().merge(params),
      },
    } satisfies OrcaBridgeMcpDeps;
    const orcaWorkerBridgeProvider = createOrcaWorkerBridgeMcpProvider(orcaBridgeDeps);
    workerBridgeProvider = orcaWorkerBridgeProvider;
    remoteWorkerBridge = createOrcaRemoteWorkerBridge({
      getOwnerToken: getCurrentDbClientSnapshot,
      readSession: getRemoteOrcaSession,
      listWorkers: listWorkersByLead,
      activeTeamId: async id => (await getActiveTeamByLead(id))?.id ?? null,
      remoteInvoke,
      invokeTool: (ctx, tool, args, reportClientId, onReportRejected, senderMessageClientId) =>
        orcaWorkerBridgeProvider.invokeTool(ctx, tool, args, {
          manageWorkerStatus: false,
          ...(reportClientId ? { reportClientId } : {}),
          ...(senderMessageClientId ? { senderMessageClientId } : {}),
          onReportRejected,
        }),
      deliverReport: (sessionId, ids, send) => deliverRemoteWorkerReport(sessionId, ids, send, result => !result.isError),
      getActiveInputClientIds: getSessionActiveInputClientIds,
      getAcceptedInputProvenance: sessionId => getSessionInputProvenance(sessionId).input,
      resolveReportSenderMessageClientId: (sessionId, candidateClientIds) =>
        readSessionSenderMessageAnchor(getCurrentDbClientSnapshot()?.client.drizzle, sessionId, {
          candidateClientIds, capturedTurnOnly: true,
        }),
      captureReportSettlement: captureRemoteWorkerReportSettlement,
    });
    const cindyMakeCompletionTracker = createCindyMakeCompletionTracker({
      getSession: (sessionId) => _maker?.getSession(sessionId),
      collectFacts: async (sessionId) => {
        const userData = app.getPath('userData');
        const meta = await _maker?.getSessionMeta(sessionId);
        if (!meta?.workDir || !isCindyMakeWorktreePath(userData, meta.workDir)) {
          throw new Error('session working directory is not a Cindy Make worktree');
        }
        const env = await createMakeToolchainEnvironment(userData);
        return cindyMakeManager.withProject(makeSourceRoot(userData), () =>
          collectCindyMakeChanges(
            (args, cwd, indexFile) =>
              runSourceGit(
                { ...env.processEnvironment(), ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) },
                args, cwd, AbortSignal.timeout(60_000),
              ),
            userData,
            meta.workDir,
          ),
        );
      },
      persist: async (sessionId, meta) => {
        const scope = captureDataOwnerBroadcastScope();
        const history = captureMakeHistoryStore();
        const session = await _maker?.getSessionMeta(sessionId);
        if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
        const clientId = randomUUID();
        await createMessage(sessionId, {
          clientId,
          role: 'assistant',
          content: '',
          agentMeta: { cindyMakeCompletion: meta },
        });
        if (isDataOwnerBroadcastScopeCurrent(scope) && session?.workDir)
          captureMakeHistoryCompletion(history, path.basename(session.workDir), clientId, meta);
        broadcastMakeRemoteChanged(sessionId, scope);
      },
      logger: desktopMakerLogger,
    });
    const cindyMakeProvider = createCindyMakeMcpProvider({
      reportCompletion: cindyMakeCompletionTracker.report,
      logger: desktopMakerLogger,
    });

    setClaudeProxyGatewayKeyReader(readClaudeApiKey);
    const claudeMcpProviders = [
      ...createDesktopMcpProviders(makerMemoryProviderDeps),
      createCompanionConnectionsProvider(),
      createCompanionImportProvider(),
      orcaWorkerBridgeProvider,
      cindyMakeProvider,
    ];
    _mcpProviders['claude-code'] = claudeMcpProviders;
    const commandConcurrencyGate = sharedCommandGate();
    const claudeCommandGate: ClaudeCommandGateAdapter = {
      bindQuery: (queryScope) => ({
        hooks: mergeClaudeHooks(
          {
            PreToolUse: [
              {
                matcher: 'Read',
                hooks: [createReadImageHook(desktopMakerLogger)],
              },
            ],
          },
          createBashConcurrencyHooks(commandConcurrencyGate, desktopMakerLogger, {
            beforeAcquireGuards: [
              createDesktopInputShellGuardEvaluator(
                () => getPluginRegistry().isEnabled('computer'),
                desktopMakerLogger,
              ),
              createMacosHeadlessChromeShellGuardEvaluator(desktopMakerLogger),
            ],
            queryScope,
          }),
        ),
        releaseTool: (toolUseId, reason) =>
          commandConcurrencyGate.release(toolUseId, reason, queryScope.scopeId),
        releaseLaunchedTool: (toolUseId, reason) =>
          commandConcurrencyGate.releaseForeground(toolUseId, reason, queryScope.scopeId),
        moveToolToBackground: (toolUseId, reason) =>
          commandConcurrencyGate.moveToBackground(toolUseId, reason, queryScope.scopeId),
        releaseScope: (reason, options) =>
          commandConcurrencyGate.releaseSession(queryScope.scopeId, reason, options),
      }),
    };
    const readRuntimeDisabledSkillPaths = () => withHostSuppressedSkillPaths(readDisabledSkillPaths());
    const desktopPluginEngineSkillLister = createPluginEngineSkillLister({
      listManagedSkills: listCindyManagedSkills,
      scanCustomizations: scanLocalCustomizations,
      readDisabledSkillPaths: readRuntimeDisabledSkillPaths,
    });
    const claudeAgent = new ClaudeCodeAgent({
      resolveLocalMcpDuplicateChoices,
      toolLifecycleControl: ghostToolLifecycleControl,
      nativeRecoveryObserver: ghostNativeRecoveryObserver,
      resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
      getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
      getManagedSkills: listCindyManagedSkills,
      scanLocalCustomizations,
      auth: desktopClaudeAuthAdapter,
      runtimeConfig: Object.assign(buildDesktopClaudeRuntimeConfig(getClaudeEndpoint, resolveClaudeAgentEndpoint), {
        needsClaudeMidConversationSystemFallback,
      }),
      get binaryPath() { return requireBinary('claude-code'); },
      logger: desktopMakerLogger,
      turnChangeCapture: {
        beforeKnownFileWrite: captureKnownFileBefore,
        noteOpaqueWrite: noteOpaqueTurnChange,
      },
      registerLocalAgentProcess: ({ pid, kind, role, sessionId }) =>
        registerAgentProcess(pid, kind, role, sessionId),
      trackClaudeRequestSession,
      reviewAutoPermissionAction,
      toolLoopReviewer: reviewToolLoop,
      resolveCcDebugFile: resolveSessionCcDebugFile,
      trackCcDebugFile: trackSessionCcDebugFile,
      mcpProviders: claudeMcpProviders,
      get capabilityRouting() {
        return desktopCapabilityRoutingPolicyFor(
          listAvailableGhostsForAuthorization().map((ghost) => ({
            id: ghost.manifest.id,
            enabled: ghost.enabled,
          })),
        );
      },
      makerMemory: makerMemoryManager,
      getRemoteAgentFileOps: (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        return createRemotePiFileOps(remoteHost);
      },
      getGhostRosterPrompt: getEngineGhostRosterPrompt,
      claudeAllowedTools: getDesktopClaudeReadOnlyAllowedTools(),
      getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
      getMcpToolApprovalEvidence: getDesktopMcpToolApprovalEvidence,
      resolveClaudeSubagentModelAccess: resolveDesktopClaudeSubagentModelAccess,
      capabilityAdditions: {
        availableModels: deriveAvailableModels(getDesktopSelectableCatalog(), 'claude-code'),
      },
      ...createClaudeModelResolvers({
        getCatalog: getDesktopSelectableCatalog,
        resolveContextProviderId: resolveDesktopModelContextProviderId,
      }),
      claudeCommandGate,
      registerClaudeSubagentTask: (task) => claudeSubagentUsageBridge.registerTask(task),
      getClaudeSubagentTaskUsage: (taskId, sdkId) => claudeSubagentUsageBridge.getTaskUsage(taskId, sdkId),
      resolveRemoteClaudeRoute,
      remoteCcQueryFactory: async ({
        remoteHostId,
        sessionId,
        sessionInstanceId,
        startParams,
        vendorOptions,
        onApprovalRequest,
        onSubagentModelAccessRequest,
        onOAuthRefresh,
        makerMemoryEnabled,
        makerMemoryScopeKey,
        botSession,
      }) => {
        const host = getRemoteSshPool().get(remoteHostId);
        if (host?.getStatus() !== 'ready') {
          throw new Error(`remote ssh host not ready: ${remoteHostId}`);
        }
        const proxyEnv = await getRemoteAgentProxyEnv(host);
        const claudeBinaryPath = await getRemoteClaudeBinaryPath(host);

        const injected = await prepareCcRemoteQueryMcp(
          {
            host,
            sessionId,
            sessionInstanceId,
            workingDir: typeof startParams.cwd === 'string' ? startParams.cwd : '',
            vendorOptions,
            makerMemoryEnabled,
            botSession,
            ...(makerMemoryScopeKey ? { makerMemoryScopeKey } : {}),
          },
          {
            ensureBridgeStarted: ensureCodexMcpBridgeStartedForRemote,
            ensureForward: ensureRemoteMcpForward,
            isCollabEnabled: () => createPluginRegistry().isEnabled('collab'),
            onOptionalInjectionError: (err) => {
              desktopMakerLogger.warn('cc remote MCP injection skipped', {
                remoteHostId,
                sessionId,
                message: err instanceof Error ? err.message : String(err),
              });
            },
          },
        );
        const mcpCleanup = injected.cleanup;
        const mcpNeedsFreshStart = injected.needsFreshStart === true;
        const mcpInjectFingerprint = injected.fingerprint;
        const injectedServerCount = Object.keys(injected.servers).length;
        if (injectedServerCount > 0) {
          const mutableParams = startParams as { mcpServers?: Record<string, unknown> };
          mutableParams.mcpServers = { ...(mutableParams.mcpServers ?? {}), ...injected.servers };
        }

        routeInjectedRemoteMcpApprovalsThroughCindy(startParams, injectedServerCount);

        const ccAppliedFingerprint = readCcAppliedFingerprint(sessionId);
        const ccGenerationDrift =
          mcpInjectFingerprint !== undefined &&
          ccAppliedFingerprint !== null &&
          mcpInjectFingerprint !== ccAppliedFingerprint;
        const ccMissingDesiredStale =
          mcpInjectFingerprint === undefined &&
          ccAppliedFingerprint !== CC_MCP_DISABLED_FINGERPRINT;
        const forceFreshQuery =
          ((injectedServerCount > 0 ||
            mcpNeedsFreshStart ||
            staleInvalidatedCcSessions.has(sessionId)) &&
            !forcedFreshCcBridgeSessions.has(sessionId)) ||
          ccGenerationDrift ||
          ccMissingDesiredStale;

        const startParamsWithProxy = proxyEnv
          ? {
              ...(startParams as Record<string, unknown>),
              env: {
                ...((startParams as { env?: Record<string, string> }).env ?? {}),
                ...proxyEnv,
              },
            }
          : startParams;

        const { remoteQuery, dispose, detach } = await (async () => {
          try {
            return await openCcManagerSession({
              host,
              sessionId,
              startParams: startParamsWithProxy as unknown as Parameters<
                typeof openCcManagerSession
              >[0]['startParams'],
              claudeBinaryPath,
              onApprovalRequest: onApprovalRequest as Parameters<
                typeof openCcManagerSession
              >[0]['onApprovalRequest'],
              onSubagentModelAccessRequest: onSubagentModelAccessRequest as Parameters<
                typeof openCcManagerSession
              >[0]['onSubagentModelAccessRequest'],
              onOAuthRefresh: onOAuthRefresh as Parameters<
                typeof openCcManagerSession
              >[0]['onOAuthRefresh'],
              forceFreshQuery,
            });
          } catch (err) {
            try {
              mcpCleanup();
            } catch {
            }
            throw err;
          }
        })();
        if (forceFreshQuery) {
          forcedFreshCcBridgeSessions.add(sessionId);
          staleInvalidatedCcSessions.delete(sessionId);
        }
        const appliedFingerprintToWrite =
          mcpInjectFingerprint ?? (ccMissingDesiredStale ? CC_MCP_DISABLED_FINGERPRINT : undefined);
        if (appliedFingerprintToWrite) {
          writeCcAppliedFingerprint(sessionId, appliedFingerprintToWrite);
        }

        let mcpCleanedUp = false;
        const cleanupMcpOnce = (): void => {
          if (mcpCleanedUp) return;
          mcpCleanedUp = true;
          try {
            mcpCleanup();
          } catch (err) {
            desktopMakerLogger.warn('cc remote MCP token cleanup failed', {
              sessionId,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        };
        const disposeWithMcpCleanup = async (): Promise<void> => {
          cleanupMcpOnce();
          await dispose();
        };
        const detachWithMcpCleanup = async (): Promise<void> => {
          cleanupMcpOnce();
          await detach();
        };
        const remoteQueryWithDispose = Object.assign(remoteQuery, {
          close: disposeWithMcpCleanup,
          detach: detachWithMcpCleanup,
        });
        return remoteQueryWithDispose as unknown as RemoteCcQuery;
      },
    });
    const codexMcpProviders = [
      ...createDesktopMcpProviders(makerMemoryProviderDeps),
      createCompanionConnectionsProvider(),
      createCompanionImportProvider(),
      orcaWorkerBridgeProvider,
      cindyMakeProvider,
    ];
    _mcpProviders.codex = codexMcpProviders;
    const codexCapabilityRouting = createCodexCapabilityRouting({
      getBridgeServerNames: () => getActiveCodexBridgeServerNames(),
      getDisabledRuntimePluginIds: (workingDir) => getPluginRegistry().getDisabledRuntimePluginIds(workingDir),
    });
    const codexAgent = new CodexAgent({
      codexReconnectSleepGate: createOpts => isLocalSleepExecution({ createOpts }, getSelfDeviceId())
        ? createSleepTimeoutGate('codex-reconnect-watchdog') : undefined,
      nativeRecoveryObserver: ghostNativeRecoveryObserver,
      resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
      getDisabledSkillPaths: readRuntimeDisabledSkillPaths,
      getManagedSkills: listCindyManagedSkills,
      scanLocalCustomizations,
      prepareCodexSkills: prepareCindyCodexSkills,
      auth: desktopCodexAuthAdapter,
      runtimeConfig: desktopCodexRuntimeConfig,
      get binaryPath() { return codexPath(); },
      logger: desktopMakerLogger,
      disableCodexPluginRuntime: true,
      codexCommandGate: sharedCodexCommandGate(),
      registerLocalCodexAppServerProcess: ({ pid, role, child, sessionId }) =>
        registerCodexProcessRole(pid, role, child, sessionId ?? null),
      mcpProviders: codexMcpProviders,
      get capabilityRouting() {
        return codexCapabilityRouting.capabilityRouting();
      },
      resolveCapabilityRouting: codexCapabilityRouting.resolveCapabilityRouting,
      makerMemory: makerMemoryManager,
      getGhostRosterPrompt: getEngineGhostRosterPrompt,
      capabilityAdditions: {
        availableModels: deriveAvailableModels(getDesktopSelectableCatalog(), 'codex'),
      },
      ...createCodexModelResolvers({
        getCatalog: getDesktopSelectableCatalog,
        resolveContextProviderId: resolveDesktopModelContextProviderId,
        getCodexHome,
        getCodexBinaryPath: codexPath,
      }),
      prepareCodexHostToolCatalog: async (modelId, contextWindow) => {
        let catalog = await readNativeCodexCatalog(codexPath(), getCodexHome());
        if (!findCodexCatalogModel(catalog, modelId)) catalog.models.push(nativeCodexFallbackModel(modelId));
        if (contextWindow !== null) catalog = patchCodexModelMaxContextWindow(catalog, modelId, contextWindow);
        const restricted = { ...catalog, models: catalog.models.map(model => ({...model, apply_patch_tool_type: null, supports_search_tool: false})) };
        const directory = ownerScopedUserDataPath('local-agent', 'codex-catalogs');
        await fs.mkdir(directory, {recursive:true});
        const content = JSON.stringify(restricted);
        const target = path.join(directory, `host-tools-only-${createHash('sha256').update(content).digest('hex')}.json`);
        const published = () => fs.readFile(target, 'utf8').then(existing => existing === content, () => false);
        if (await published()) return target;
        const temporary = target + '.' + randomUUID() + '.tmp';
        try { await fs.writeFile(temporary, content, {mode:0o600}); await fs.rename(temporary,target); }
        catch (error) { if (!(await published())) throw error; }
        finally { await fs.rm(temporary,{force:true}); }
        return target;
      },
      resolveCodexLocalAuthPolicy: captureCodexLocalAuthPolicy,
      isCodexAccountProvider,
      isolateCodexAccountSessions: true,
      onCodexLocalModelsListed: createCodexLocalModelSink(refreshCustomProvidersIntoCatalog),
      getOutboundPathFact: ({ threadId }) => {
        if (!threadId) return null;
        const origin = getCodexThreadUpstreamOrigin(threadId);
        return origin ? getOutboundPathSnapshotFor([origin]) : null;
      },
      reviewAutoPermissionAction,
      prepareCodexLocalCredentialModeSwitch: async (ctx) => {
        const maker = _maker;
        if (!maker) throw new Error('Maker is not initialized for Codex credential mode switch');
        await prepareLocalCodexCredentialModeSwitch({
          maker,
          isSessionInTurn,
          hostKey: ctx.hostKey,
          fromMode: ctx.fromMode,
          fromModeEffective: ctx.fromModeEffective,
          toMode: ctx.toMode,
        });
      },
      resolveCodexSubagentRoutingSignature: createCodexRoutingSignature(() =>
        getDesktopProviderService().listProviders({ allowSideEffects: false })),
      prepareCodexExtraSpawnConfig: createCodexSpawnConfig({
        get binaryPath() { return codexPath(); },
        getCodexHome, getCodexExtraSpawnConfig, broadcastCodexRuntimeRoute, readClaudeApiKey, isReplacedCindyGatewayKey, getDesktopSelectableCatalog, resolveDesktopModelContextProviderId,
        hasCodexOAuthLogin: () => desktopCodexAuthAdapter.hasCodexOAuthLogin(),
        listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
        readSubagentOAuth: getChatgptBridgeAuthForDispatch,
        prepareRemote: async (_providers, ctx) => {
        return {
            extraArgs: [],
            extraEnv: {},
            codexProxyActive: false,
            codexBrowserUseAvailable: true,
            buildSessionMcpConfig: (instance: string, session?: { vendorOptions?: Record<string, unknown> }) =>
              buildRemoteCodexSessionMcpConfig(ctx.remoteHostId!, instance, {
                bridgeInstanceId: getActiveCodexBridgeInstanceId(),
                serverNames: getActiveCodexBridgeServerNames() ?? [],
                collabEnabled: createPluginRegistry().isEnabled('collab'),
                makerMemoryEnabled: _maker?.makerMemory?.isEnabled() ?? false,
                vendorOptions: session?.vendorOptions,
              }),
          };

        },
        proxy: { setCodexProxyAuthInjection, setCodexProxyGatewayKeyReader, setCodexSubagentOAuthReader, ensureCodexCustomContextProxyReady, isCodexCustomContextProxyHandleReady, releaseCodexCustomContextProxy, ensureCodexControlPlaneProxyReady, ensureCodexProxyReady, isCodexControlPlaneProxyHandleReady, isCodexProxyHandleReady, getCodexCustomContextProxyEndpoint, getCodexControlPlaneProxyEndpoint, getCodexProxyEndpoint, setCodexAppliedCustomProviderRoutes },
      }),
      withCodexMcpDiscoveryContext: (ctx, run) =>
        withCodexMcpDiscoveryContext({ ...ctx, agentKind: 'codex' }, run),
      registerCodexTextOnlyPolicy,
      resolveDisabledBuiltinPluginIds: (workingDir) =>
        getPluginRegistry().getDisabledRuntimePluginIds(workingDir),
      registerCodexMcpThreadContext: ({
        threadId,
        sessionId,
        sessionInstanceId,
        mcpCallerKind,
        mcpCallerAttested,
        workingDir,
        memoryScopeKey,
        remoteHostId,
        vendorOptions,
        refreshDisabledPolicy,
      }) => {
        const disabledPluginIds =
          readDisabledBuiltinPluginIds(vendorOptions) ??
          getPluginRegistry().getDisabledRuntimePluginIds(workingDir);
        registerCodexMcpThreadContext(threadId, {
          agentKind: 'codex',
          sessionId,
          startupCatalogKey: vendorOptions,
          mcpCallerKind,
          mcpCallerAttested,
          ...(sessionInstanceId ? { sessionInstanceId } : {}),
          workingDir,
          ...(memoryScopeKey ? { memoryScopeKey } : {}),
          ...(remoteHostId ? { remoteHostId } : {}),
          vendorOptions: {
            ...vendorOptions,
            [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: disabledPluginIds,
          },
        }, refreshDisabledPolicy ? { refreshDisabledPolicy: true } : undefined);
      },
      registerCodexDescendantMcpProbe,
      unregisterCodexMcpThreadContext,
      closeCodexMcpSessionInstance,
      prepareCodexMcpToolCancellation,
      prepareCodexResumeSession: prepareCodexResumeSession,
      isCurrentCodexImport: input => isCurrentCodexImport(getCodexHome(), input),
      resolveCodexThreadStorage: resolveCodexThreadStorage,
      getCodexServerCompactionPreference: () => readCodexCompactionState().value.serverEnabled,
      createCodexAuthTokenReader: (providerId) => {
        const owner = getActiveAppSession();
        const authRealm = getActiveAuthRealm();
        const assertOwner = () => {
          const current = getActiveAppSession();
          if (isAppSessionBoundaryPending() || _codexAgent !== codexAgent ||
              getActiveAuthRealm() !== authRealm ||
              current.mode !== owner.mode || current.dataOwnerId !== owner.dataOwnerId) {
            throw new Error('Codex authentication owner changed');
          }
        };
        return async () => {
          assertOwner();
          const ownerScope = activeOwnerScopeKey();
          const state = await desktopCodexAuthAdapter.getState({ credentialMode: 'oauth-bearer', providerId });
          assertOwner();
          if (activeOwnerScopeKey() !== ownerScope) throw new Error('Codex authentication owner changed');
          const credentials = state.authenticated ? desktopCodexAuthAdapter.readOneShotCreds(providerId) : null;
          if (!credentials) throw new Error('Codex account credentials are unavailable');
          return { accessToken: credentials.accessToken, chatgptAccountId: credentials.accountId };
        };
      },
      recordCodexThreadLocation: recordCodexThreadLocation,
      registerCodexSystemPromptForThread: ({
        sessionId,
        threadId,
        text,
        subagentRoute,
        smartSubagentRoutes,
        reasoningEffort,
      }) =>
        registerCodexProxyComposed(sessionId, threadId, text, {
          ...(subagentRoute ? { subagentRoute } : {}),
          ...(smartSubagentRoutes
            ? {
                smartSubagentRoutes: withParentReasoningEffort(
                  smartSubagentRoutes,
                  reasoningEffort !== undefined ? reasoningEffort : null,
                ),
              }
            : {}),
        }),
      getCodexSubagentIdentity: ({ childThreadId }) =>
        getObservedCodexSubagentIdentity(childThreadId),
      getCodexBudgetResponse,
      getCodexLocalRequestBodyLimit,
      hasCodexUpstreamServerError,
      getRejectedCodexDownshiftModel,
      getObservedCodexUpstreamCapacity,
      subscribeCodexUpstreamCapacity,
      armCodexHttpRecovery,
      registerCodexChildThreadForParent: ({ parentThreadId, childThreadId }) => {
        registerCodexProxyChildThread(parentThreadId, childThreadId);
      },
      registerCodexReviewerRouteContext: ({ sessionId, threadId, model }) => {
        registerCodexReviewerRouteContext(sessionId, threadId, model);
      },
      getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
      getMcpToolApprovalEvidence: getDesktopMcpToolApprovalEvidence,
      getRemoteAgentFileOps: (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) throw new Error(`remote SSH host "${remoteHostId}" is not connected`);
        return createRemotePiFileOps(remoteHost);
      },
      getRemoteCodexTransport: (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(
            `remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`,
          );
        }
        if (remoteHost.getStatus() !== 'ready') {
          throw new Error(
            `remote SSH host "${remoteHostId}" is not connected (status=${remoteHost.getStatus()}) — connect it under Settings → Remote first`,
          );
        }
        return createSshDaemonTransport({
          remoteHost,
          logger: desktopMakerLogger,
          beforeDaemonProbe: async () => {
            const reconciled = await reconcileCodexAgentProxyEnv(remoteHost);
            if (reconciled.markerChanged && !reconciled.daemonRestarted) {
              throw new Error(
                'codex daemon survived pkill after agent-proxy env change; refusing to attach the stale daemon (retry or restart the host)',
              );
            }
          },
        });
      },
    });

    _codexAgent = codexAgent;
    setCodexAccountRetirement(async (providerId) => {
      const owner = getActiveAppSession().generation;
      await codexAgent.disposeAccountHosts(providerId);
      if (getActiveAppSession().generation !== owner) return;
      await clearCodexAccountUsageSnapshot(providerId);
      if (getActiveAppSession().generation === owner) refreshSelectableModelsAndBroadcast({ providerId });
    });

    const makerAgents: ConstructorParameters<typeof Maker>[0]['agents'] = {
      'claude-code': withSubscriptionAccounts(claudeAgent, {
        readProviderGroupBinding: id => readProviderGroupBinding(id),
        getState: desktopClaudeAuthAdapter.getState.bind(desktopClaudeAuthAdapter),
        routedAccount: readModelGroupRoutedAccount,
        peekClaudeSubscriptionUsage: peekClaudeSubscriptionUsageSnapshot,
      }),
      codex: withSubscriptionAccounts(codexAgent, {
        readProviderGroupBinding: id => readProviderGroupBinding(id),
        getState: desktopCodexAuthAdapter.getState.bind(desktopCodexAuthAdapter),
        resolveCodexHistoryHome: async threadId => (await readCodexThreadStorageReadOnly(threadId))?.historyHome,
        resolveDefaultProvider: model => model ? resolveConnectedDefaultProviderIdForModel(model, 'codex') : null,
        preparePool: prepareLegacyOpenAiPool,
        routedAccount: readModelGroupRoutedAccount,
      }),
    };
    attachAgentsToMakerMemory(makerMemoryManager, makerAgents);
    if (makerMemoryManager.isEnabled()) {
      void makerMemoryManager.enable();
    }

    desktopCodexAuthAdapter.setOnLogoutSuccess(async () => {
      resetProviderModelAutoRefreshCooldowns('openai');
      resetCodexModelBackfillState();
      await codexAgent.forceDisposeLocalHostForAuthChange('Codex desktop auth logout', { preserveExternalAuth: true });
      clearCodexProxyAuthInjection();
      await broadcastCodexRuntimeRoute();
      invalidatePiEnvironment();
    });
    desktopCodexAuthAdapter.setOnLoginSuccess(async () => {
      resetProviderModelAutoRefreshCooldowns('openai');
      resetCodexModelBackfillState();
      clearChatgptBridgeCredentialCache();
      await codexAgent.forceDisposeLocalHostForAuthChange('Codex desktop auth login', { preserveExternalAuth: true });
      await broadcastCodexRuntimeRoute();
      invalidatePiEnvironment();
    });
    desktopCodexAuthAdapter.setOnOAuthBindingClaimed(async () => {
      resetProviderModelAutoRefreshCooldowns('openai');
      await requestCodexModelBackfill();
      invalidatePiEnvironment();
    });
    desktopCodexAuthAdapter.setOnInvalidatedBroadcast(async (
      reason,
      credentialScope,
      oauthWritesBlocked,
    ) => {
      resetProviderModelAutoRefreshCooldowns('openai');
      resetCodexModelBackfillState();
      try {
        await codexAgent.forceDisposeLocalHostForAuthChange(
          `Codex credential invalidated: ${reason}`,
          { preserveExternalAuth: true, preserveSubscriptionAccounts: true },
        );
        clearChatgptBridgeCredentialCache();
        await refreshDiscoveredCodexModels(false);
      } catch (e) {
        desktopMakerLogger.warn('Codex invalidation catalog cleanup failed', {
          error: e instanceof Error ? e.message : String(e),
        });
      }
      const payload = {
        agentKind: 'codex' as const,
        authenticated: false,
        errorReason: reason,
        credentialScope,
        ...(oauthWritesBlocked ? { oauthWritesBlocked: true } : {}),
      };
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          win.webContents.send(MAKER_PUSH.AUTH_STATE_CHANGED, payload);
        } catch {
        }
      }
      notifyLocalProvidersChanged();
      invalidatePiEnvironment();
    });
    desktopClaudeAuthAdapter.setOnInvalidatedBroadcast((reason) => {
      resetProviderModelAutoRefreshCooldowns('anthropic');
      void clearAnthropicDiscoveredModels().catch(() => {
      });
      const payload = {
        agentKind: 'claude-code' as const,
        authenticated: false,
        errorReason: reason,
      };
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          win.webContents.send(MAKER_PUSH.AUTH_STATE_CHANGED, payload);
        } catch {
        }
      }
      notifyLocalProvidersChanged();
      invalidatePiEnvironment();
    });
    void desktopCodexAuthAdapter.warmUp();

    const piMcpProviders = [
      ...createDesktopMcpProviders(makerMemoryProviderDeps),
      createCompanionConnectionsProvider(),
      createCompanionImportProvider(),
      orcaWorkerBridgeProvider,
      cindyMakeProvider,
    ];
    _mcpProviders.pi = piMcpProviders;
    registerCustomMcpArrays(claudeMcpProviders, codexMcpProviders, piMcpProviders);
    _initialCustomMcpRefresh = refreshCustomMcpProviders().then(() => { refreshInstalledPluginApps(); });

    const pendingPiPackageRuntimeSnapshots: PiPackageRuntimeInvalidationSnapshot[] = [];
    const buildPiAgentForDesktop = () => buildPiAgent({
      toolLifecycleControl: ghostToolLifecycleControl,
      nativeRecoveryObserver: ghostNativeRecoveryObserver,
      logger: desktopMakerLogger,
      turnChangeCapture: {
        beforeKnownFileWrite: captureKnownFileBefore,
        noteOpaqueWrite: noteOpaqueTurnChange,
      },
      registerLocalAgentProcess: ({ pid, kind, role, sessionId }) =>
        registerAgentProcess(pid, kind, role, sessionId),
      reviewAutoPermissionAction,
      capabilityAdditions: {
        availableModels: deriveAvailableModels(getDesktopSelectableCatalog(), 'pi'),
      },
      resolvePiRuntimeModels: () => deriveAvailableModels(getDesktopSelectableCatalog(), 'pi'),
      resolvePiRuntimeModelDescriptor: (providerId, modelId) =>
        resolvePiRuntimeModelDescriptor(getDesktopSelectableCatalog(), providerId, modelId, {
          localOverrides: getLocalCatalogOverridesSnapshot(),
        }),
      resolvePiGatewayModelDescriptor: (providerId, modelId) => {
        return resolvePiRuntimeModelDescriptor(
          getDesktopSelectableCatalog(),
          resolvePiGatewayDescriptorProviderId(providerId),
          modelId,
          { localOverrides: getLocalCatalogOverridesSnapshot() },
        );
      },
      mcpProviders: piMcpProviders,
      makerMemory: makerMemoryManager,
      onPiManagedPackageMutationCommitted: async (phase = 'commit') => {
        const maker = _maker;
        if (!maker) return;
        const snapshot = await captureLocalPiPackageRuntimeInvalidationSnapshot(maker);
        if (phase === 'post-build' && pendingPiPackageRuntimeSnapshots.length > 0) {
          pendingPiPackageRuntimeSnapshots[pendingPiPackageRuntimeSnapshots.length - 1] = snapshot;
        } else {
          pendingPiPackageRuntimeSnapshots.push(snapshot);
        }
      },
      onPiManagedPackageMutationSettled: async (callerSessionId, publishOutcome, createRetirementFailureEvent) => {
        const partial = () => publishOutcome({
          runtimeConvergence: 'partial',
          recoveryAction: 'restart-cindy-to-refresh-packages',
        });
        const maker = _maker;
        const snapshot = pendingPiPackageRuntimeSnapshots.shift();
        if (!maker || !snapshot) {
          partial();
          return;
        }
        await settleLocalPiPackageRuntimeSnapshot(maker, snapshot, callerSessionId, publishOutcome, createRetirementFailureEvent);
      },
      getGhostRosterPrompt: getEngineGhostRosterPrompt,
      getGhostRosterSnapshot: getEngineGhostRosterSnapshot,
      probeRemotePiProviderEndpoint: async (remoteHostId, baseUrl) => {
        const host = getRemoteSshPool().get(remoteHostId);
        if (!host || host.getStatus() !== 'ready') return false;
        return probePiRemoteProviderEndpoint(host, baseUrl);
      },
      getRemotePiTransport: async (
        remoteHostId,
        {
          binaryPath: _localBinaryPath,
          remoteBinaryPath: providedRemoteBinaryPath,
          args,
          cwd,
          env,
          logger,
          sessionId,
          hostProxyForwards,
        },
      ) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        if (remoteHost.getStatus() !== 'ready') {
          throw new Error(`remote SSH host "${remoteHostId}" is not connected (status=${remoteHost.getStatus()}) — connect it under Settings → Remote first`);
        }
        const remoteBinaryPath = providedRemoteBinaryPath ?? await resolveRemotePiBinaryPath(remoteHost);
        await ensurePiManagerInstalled(remoteHost, desktopMakerLogger, (event) => {
          const hostId = remoteHost.id;
          if (event.kind === 'error') {
            broadcastSilentInstallStatus({ hostId, agentKind: 'pi', phase: 'failed', message: event.message });
          } else if (event.kind === 'ready') {
            broadcastSilentInstallStatus({ hostId, agentKind: 'pi', phase: 'done' });
          } else {
            broadcastSilentInstallStatus({
              hostId,
              agentKind: 'pi',
              phase: 'progress',
              eventKind: event.kind === 'install-upload' ? 'install-log' : event.kind,
            });
          }
        });
        const providerForwardLease = createPiRemoteProviderForwardLease(
          (spec) => remoteHost.ensureRemoteForward(spec),
        );
        try {
          for (const spec of hostProxyForwards ?? []) {
            await providerForwardLease.ensure(spec);
          }
        } catch (error) {
          await Promise.allSettled([providerForwardLease.releaseAll()]);
          throw error;
        }
        let transport;
        try {
          transport = createSshPiDaemonTransport({
            remoteHost,
            binaryPath: remoteBinaryPath,
            args,
            cwd,
            env,
            logger,
            daemonSessionId: sessionId ?? undefined,
          });
        } catch (error) {
          await providerForwardLease.releaseAll();
          throw error;
        }
        transport.ensureHostProxyForward = providerForwardLease.ensure;
        if (transport.killRemoteSession) {
          const killRemoteSession = transport.killRemoteSession.bind(transport);
          transport.killRemoteSession = async () => {
            try {
              await killRemoteSession();
            } finally {
              await providerForwardLease.releaseAll();
            }
          };
        } else {
          const close = transport.close.bind(transport);
          transport.close = async (reason?: string) => {
            try {
              await close(reason);
            } finally {
              await providerForwardLease.releaseAll();
            }
          };
        }
        return transport;
      },
      getRemotePiFileOps: (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        return createRemotePiFileOps(remoteHost);
      },
      getRemoteAgentFileOps: (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        return createRemotePiFileOps(remoteHost);
      },
      resolveRemotePiBinaryPath: async (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        return resolveRemotePiBinaryPath(remoteHost);
      },
      remotePiSkipMcpBridge: () => false,
      rewriteRemotePiMcpBridgeUrl: async (remoteHostId, localUrl) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        const u = new URL(localUrl);
        const localPort = u.port;
        if (!localPort || Number.isNaN(Number(localPort)) || Number(localPort) <= 0) {
          throw new Error(`pi bridge URL has no usable port: ${localUrl}`);
        }
        const fwd = await remoteHost.ensureRemoteForward({
          localHost: '127.0.0.1',
          localPort: Number(localPort),
          preferredRemotePort: PI_MCP_FORWARD_PORT_START,
        });
        u.port = String(fwd.remotePort);
        return { url: u.toString(), close: () => void fwd.close() };
      },
      getRemotePiAgentProxyEnv: async (remoteHostId) => {
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) {
          throw new Error(`remote SSH host "${remoteHostId}" not found in pool — connect it first under Settings → Remote`);
        }
        return getRemoteAgentProxyEnv(remoteHost);
      },
    });
    const piAgent = buildPiAgentForDesktop();
    if (piAgent) makerAgents.pi = withSubscriptionAccounts(piAgent, {
      readProviderGroupBinding: id => readProviderGroupBinding(id),
      getState: desktopPiAuthAdapter.getState, preparePool: prepareLegacyOpenAiPool,
      routedAccount: readModelGroupRoutedAccount,
    });

    const buildBotRuntimeDeps = (): BotProfileRuntimeDeps => ({
      getUserName: () => getAuthState().user?.name,
      prepareSharedSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
      listSkills: async ({ agentKind: engineKind, workingDir, remoteHostId }) => {
        if (!_maker) throw new Error('Maker is not ready while hydrating Bot runtime');
        const agentKind = companionToolAgentKind(engineKind);
        const fetchSkills = (forceReload: boolean) => _maker!.listAgentSkills(agentKind, {
          workingDir,
          remoteHostId,
          forceReload,
        });
        const result = agentKind === 'codex' && !remoteHostId && workingDir
          ? await projectSkillLinksPrepHandoff.trackCodexSkillsReload(workingDir, fetchSkills)
          : await fetchSkills(false);
        return markCindyOfficialSkills(result.skills, remoteHostId);
      },
      listMcpServers: (input) => listBotRuntimeMcpServers({
        ...input,
        agentKind: companionToolAgentKind(input.agentKind),
      }),
      listBotImChannels: ({ botId }) => [
        ...new Set([
          ...listBotImConnectionsForBot(botId).map((connection) => connection.channel),
          ...listPersonalChannelsForCompanion(botId),
        ]),
      ],
      listToolsets: async ({ botId, agentKind, workingDir, remoteHostId }) => {
        const registry = getPluginRegistry();
        return Promise.all(
          registry.getPlugins().map(async (plugin) => {
            const state = await registry.getEnableState(plugin.id, workingDir);
            return {
              id: plugin.id,
              name: plugin.name,
              essential: ESSENTIAL_PLUGIN_IDS.has(plugin.id),
              available:
                state.effectiveEnabled &&
                isBotToolsetAvailable({
                  botId,
                  workingDir,
                  agentKind: companionToolAgentKind(agentKind),
                  remoteHostId,
                  toolsetId: plugin.id,
                }),
              version: plugin.version,
            };
          }),
        );
      },
      listOwnSkills: async ({ botId }) => collectBotOwnSkillMounts(botId),
      readProfileFolder: async ({ botId }) => {
        const ownerRoot = ownerScopedUserDataPath();
        const legacyUserDataDir = app.getPath('userData');
        await migrateLegacyBotProfileFolder(ownerRoot, legacyUserDataDir, botId);
        const folder = await readBotProfileFolder(ownerRoot, botId);
        const projectMode = readBotProjectMode(folder.config);
        const [contentWritableDirs, workspaceRules, coreMemorySummary] = await Promise.all([
          ensureBotContentDirs(ownerRoot, botId, legacyUserDataDir),
          readBotWorkspaceRules(ownerRoot, botId),
          readBotCoreMemorySummary(ownerRoot, botId, projectMode),
        ]);
        return {
          homeDir: botProfileDir(ownerRoot, botId),
          contentWritableDirs,
          systemPromptOverride: folder.systemPromptOverride,
          workspaceRules,
          coreMemorySummary,
        };
      },
      readGroupBotSettings: ({ groupId, botId }) =>
        readGroupBotSettingsEntry(groupId, botId, ownerScopedUserDataPath()).settings,
      listLinkedProjectDirs: async ({ botId }) => {
        const linked = await readBotLinkedProjects(ownerScopedUserDataPath(), botId);
        const dirs: string[] = [];
        for (const project of linked) {
          if (project.deviceId) continue;
          if (await fs.stat(project.path).then((value) => value.isDirectory(), () => false)) dirs.push(project.path);
        }
        return dirs;
      },
      readMemoryIndex: async (scopeKey) =>
        (await makerMemoryManager.getStore(scopeKey)).getIndex(),
      listTeammates: (input) => listBotTeammates(input),
      readSkillSource: async ({ path: skillPath, remoteHostId }) => {
        if (!remoteHostId) return fs.readFile(skillPath, 'utf8');
        const remoteHost = getRemoteSshPool().get(remoteHostId);
        if (!remoteHost) throw new Error(`remote SSH host "${remoteHostId}" not found`);
        return createRemotePiFileOps(remoteHost).readFile(skillPath);
      },
      fingerprintSkillSource: async ({ path: skillPath, remoteHostId }) => {
        if (remoteHostId) {
          const remoteHost = getRemoteSshPool().get(remoteHostId);
          if (!remoteHost) throw new Error(`remote SSH host "${remoteHostId}" not found`);
          return createRemotePiFileOps(remoteHost).sha256File(skillPath);
        }
        const hash = createHash('sha256');
        const stream = fsSync.createReadStream(skillPath);
        for await (const chunk of stream) hash.update(chunk);
        return hash.digest('hex');
      },
    });

    setProviderShareDirectTargetActiveCheck(hasActiveSharedTaskTarget);

    const makerInstance = new Maker({
      createOneShotUsageRecorder,
      startupPromptRevision: currentPersonalizationRevision,
      whenColdCodexMarkerSweepSettled: () => whenColdCodexMarkerSweepSettled(),
      agents: makerAgents,
      storage: desktopSessionStorage,
      logger: desktopMakerLogger,
      listFallbackPluginEngineSkills: desktopPluginEngineSkillLister,
      startDeviceAgentSession: createDeviceAgentStarter({
        readImageDeliveryEpoch: readGeneratedImageEpoch,
        onRemoteReadInterrupted: recordRemoteReadInterrupted,
        onRemoteRunEnded: recordRemoteRunEnded,
        onRemoteReadRestored: clearRemoteReadInterruption,
        attachmentPreservation: sessionId => attachmentPreservation(sessionId),
        attachmentStorageRoots: sessionId => attachmentStorageRoots(sessionId),
        ensureWorktreeReady: (sessionId, signal) =>
          WorktreeManager.ensureBackgroundCheckoutReady(sessionId, signal),
        backgroundContinuation: () => _remoteExecBackgroundContinuation,
        backgroundCommandWork: noteExecutorBackgroundCommandWork,
        onRemotePluginEngineReset: clearPluginEngineBackgroundActivity,
        listPluginEngineSkills: desktopPluginEngineSkillLister,
        remoteInvoke: remoteBackgroundInvoke,
        renewSharedProviderLink: (peer) => isCrossRegionProviderShareTarget(peer)
          ? renewCrossRegionProviderShareLink(peer) : openRemoteLink(peer),
        rgPath: getRipgrepBinaryPath,
        codexPath: () => getCachedBinaryStatus('codex').binaryPath ?? undefined,
        mcpProviders: () => _mcpProviders.pi ?? _mcpProviders.codex ?? [],
        prepareMcpBridge: getPiExtraSpawnConfig,
        makerMemory: () => makerMemoryManager,
        canInheritProjectMemory: async sessionId => {
          const db = getCurrentDbClientSnapshot();
          if (!db || isAppSessionBoundaryPending()) return false;
          const surface = await resolveHelperSurface(db.client, sessionId).catch(() => 'restricted');
          return surface === 'default' && db === getCurrentDbClientSnapshot() && !isAppSessionBoundaryPending();
        },
        ghostRosterPrompt: (workingDir) => getEngineGhostRosterPrompt({ workingDir }),
        managedSkills: async (sessionId) => {
          const skills = await listCindyManagedSkills();
          if (!sessionId || !isGroupCindyTask(sessionId)) return skills;
          const mount = await collectGroupCollaborationSkillMount(app.getPath('userData')).catch(() => null);
          return mount ? [{ kind: 'agent-skill', source: 'skill', name: mount.name, path: mount.filePath,
            claudeCommandName: `cindy-group:${mount.name}` }, ...skills] : skills;
        },
        disabledSkillPaths: (kind) => kind === 'pi' ? readDisabledSkillPaths() : readRuntimeDisabledSkillPaths(),
        captureKnownFileBefore,
        noteOpaqueTurnChange,
        extractPdfText: (data, lastPage, maxChars) => extractReviewPdfTextInChild(data, maxChars, {
          timeoutMs: REMOTE_AGENT_PDF_TIMEOUT_MS,
          maxPages: lastPage,
          maxInputBytes: REMOTE_AGENT_PDF_MAX_BYTES,
        }),
        readTaskMedia,
        isGroupAssigned: (sessionId) => {
          const binding = readProviderGroupBinding(sessionId);
          return binding !== null && !isPluginGroupProviderId(binding.providerId);
        },
        isPluginGroupAssigned: async (sessionId, deviceId, providerId) => {
          const binding = readProviderGroupBinding(sessionId);
          if (!binding || !isPluginGroupProviderId(binding.providerId)) return false;
          const owner = activeOwnerScopeKey();
          const row = await getSessionRowSnapshotStrict(sessionId);
          if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending() || row?.agentKind !== 'acp'
            || row.providerId !== providerId || row.agentDeviceId !== deviceId || row.source !== 'desktop' || row.status !== 'active'
            || row.orcaRole || row.orcaRemoteLead || row.remoteHostId || isSessionSharedTaskActive(sessionId)
            || readModelGroupSessionBinding(sessionId, { repair: false })) return false;
          const member = verifiedPluginGroupMember(binding, readProviderGroup(binding.providerId), {
            agentKind: 'acp', providerId, agentDeviceId: deviceId,
            model: row.model ?? null, sdkSessionId: row.sdkSessionId ?? null, remoteHostId: row.remoteHostId ?? null,
          });
          return member?.key === binding.memberKey;
        },
        groupSwitch: getProviderGroupGuestSwitch(),
        isSharedProviderDevice: (deviceId) => parseProviderShareAgentDeviceId(deviceId) !== null,
        webFetch: guardedOutboundFetch,
        sharedProviderCredentialNotice: (ownerName) => ownerName
          ? t('newChat.sharedProviderCredential.descriptionWithOwner').replaceAll('{{name}}', ownerName)
          : t('newChat.sharedProviderCredential.description'),
        skipSharedProviderCredentialConsent: skipsReceivedShareCredentialConsent,
        sharedProviderCredentialTrustInfo: receivedShareCredentialTrustInfo,
        trustSharedProviderCredentialConsent: trustReceivedShareCredentialConsent,
        logger: desktopMakerLogger,
      }),
      makerMemory: makerMemoryManager,
      toolLoopReviewer: reviewToolLoop,
      lifecycleHooks: {
        beforeTurn: async (session, signal, start) => {
          await WorktreeManager.ensureLocalTurnCheckoutReady(session, signal);
          await applyProjectDirectoriesForTurn(session, start);
        },
        assertUserInputSupported: (session, message) => {
          assertSessionImageInputSupported(session, message, {
            getCatalog: () => getDesktopSelectableCatalog(),
            getSessionProvider: (sessionId) => readPoolExecutionRoute(sessionId)?.connectionId ?? getSessionProvider(sessionId),
            resolveContextProviderId: (catalog, agent, providerId, modelId) =>
              resolveDesktopModelContextProviderId(catalog, agent, providerId, modelId),
          });
        },
        prepareStartOptions: async (sessionId, opts) => {
          pendingBotRuntimeSnapshots.delete(sessionId);
          if (opts.agentDeviceId === undefined && !opts.remoteHostId) {
            try {
              const persisted = await desktopSessionStorage.get(sessionId);
              if (persisted?.agentDeviceId) opts.agentDeviceId = persisted.agentDeviceId;
            } catch (error) {
              desktopMakerLogger.warn('session agent device lookup failed; starting the task here', {
                sessionId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          const providerReady = opts.agentKind === 'acp' ? true : await ensureCurrentAccountProviderReadiness();
          if (!providerReady) {
            throw Object.assign(
              new Error(
                `${ACCOUNT_PROVIDER_NOT_READY_CODE}: account provider models are not ready `
                + '(usually not signed in, or an account switch is in flight)',
              ),
              { code: ACCOUNT_PROVIDER_NOT_READY_CODE },
            );
          }
          freezeSessionProviderAtStart(sessionId, opts.providerId);
          if (!opts.hostStartupPreferences && startReadsLocalStartupUserPrompt(opts)) await captureHostPersonalization(opts);
          const interfaceProvider = getActiveCatalog().providers.find(p => p.id === opts.providerId);
          const interfaceKind = builtinAgentKindOrNull(opts.agentKind);
          const interfaceModel = interfaceKind ? interfaceProvider?.models[interfaceKind]?.find(m => m.id === opts.model) : undefined;
          if (interfaceKind && interfaceProvider && interfaceModel) sessionModelInterface(sessionId, interfaceProvider.id, interfaceKind,
            interfaceModel, getActiveCatalog().modelRegistry,
            opts.resumeSessionId ? interfaceProvider.routing[interfaceKind]?.wireProtocol : undefined);

          const fastPolicyKind = builtinAgentKindOrNull(opts.agentKind);
          if (fastPolicyKind && !opts.remoteHostId && !opts.agentDeviceId) {
            opts.fastModePolicy = createSubscriptionFastPolicy(sessionId, () => getSessionProvider(sessionId)
              ?? resolveDesktopModelContextProviderId(getDesktopSelectableCatalog(), fastPolicyKind, null, opts.model));
          }
          await applySessionContextWindowBudgetToCreateOpts(
            sessionId, opts as Parameters<typeof applySessionContextWindowBudgetToCreateOpts>[1],
            getDesktopProviderModelAccessCatalog(),
          );
          await preparePersistedOrcaSessionStart(sessionId, opts as MakerSessionCreateOpts);
          if (opts.vendorOptions && STARTUP_GHOST_TOOLS_OWNER_KEY in opts.vendorOptions) {
            opts.vendorOptions = { ...opts.vendorOptions };
            delete opts.vendorOptions[STARTUP_GHOST_TOOLS_OWNER_KEY];
          }
          const builtinDiscovery = ['claude-code', 'codex', 'pi'].includes(opts.agentKind) && !opts.reviewMode && !opts.vendorOptions?.orcaRole;
          if (opts.agentKind === 'acp' && !opts.agentDeviceId && !opts.deviceHosted && opts.vendorOptions?.orcaRole) {
            acpOrcaDiscoveryHandoff.consume(sessionId);
          }
          const localAcpDiscovery = isLocalAcpOrcaDiscoveryStartup(opts) &&
            (!opts.resumeSessionId || acpOrcaDiscoveryHandoff.hasPending(sessionId));
          const startupToolsEligible =
            ['claude-code', 'codex', 'pi', 'acp'].includes(opts.agentKind) &&
            !opts.reviewMode &&
            !opts.vendorOptions?.orcaRole &&
            !opts.remoteHostId &&
            !opts.agentDeviceId &&
            !opts.deviceHosted;
          if (builtinDiscovery || localAcpDiscovery || startupToolsEligible) {
            const owner = activeOwnerScopeKey();
            const row = await getSessionRowSnapshotStrict(sessionId).catch(error => {
              desktopMakerLogger.warn('Session startup source lookup failed', { sessionId, error: String(error) });
              return undefined;
            });
            if (owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
              if (builtinDiscovery || localAcpDiscovery) {
                appendOrcaDiscoveryPrompt(opts, row, (id, dir) => getPluginRegistry().isEnabled(id, dir), isManagedDialogueWorkspace, sessionId);
              }
              if (startupToolsEligible && row?.source === 'desktop') {
                opts.vendorOptions = { ...opts.vendorOptions, [STARTUP_GHOST_TOOLS_OWNER_KEY]: owner };
              }
            }
          }
          if (opts.agentKind === 'pi' && opts.thinkingEnabled === undefined) {
            const thinkingEnabled = getThinkingEnabledFromMemory(
              opts.agentKind,
              opts.providerId,
              opts.model,
            );
            if (thinkingEnabled !== undefined) opts.thinkingEnabled = thinkingEnabled;
          }
          if (opts.agentKind === 'codex' || opts.agentKind === 'pi') {
            opts.resolveUsagePriceVariant = registerUsagePricing(sessionId, true);
          }
          if (opts.agentKind === 'claude-code') {
            opts.resolveRequestStartedAt = registerClaudeRequestStartedAt(sessionId);
          }
          if (opts.agentKind === 'pi') {
            opts.getPriceVariant = () => (getSessionFastMode(sessionId) ? 'priority' : 'standard');
          }
          const createOpts = opts as MakerSessionCreateOpts;
          createOpts.id ??= sessionId;
          await prepareBotWorkspaceRuntime(createOpts);
          if (!createOpts.remoteHostId && createOpts.workingDir) {
            const lease = await acquireWorktreeRuntimeLease(sessionId, createOpts.workingDir);
            if (lease) worktreeRuntimeLeases.set(opts, lease);
            assertPrecreatedSessionNotCancelled(sessionId);
          }
          await prepareProjectCheckout(sessionId, createOpts, () => {
            if (isAppSessionBoundaryPending()) throw new Error('Account is changing');
          }, broadcastWorktreeChanged);
          let preparedSkillLinksDir: string | null = null;
          if (!createOpts.imProjectQuery?.snapshot && !createOpts.remoteHostId && createOpts.workingDir) {
            const result = await prepareSharedProjectSkillLinks({
              workingDir: createOpts.workingDir,
            });
            preparedSkillLinksDir = createOpts.workingDir;
            if (result.changed) {
              projectSkillLinksPrepHandoff.markCodexReloadNeeded(createOpts.workingDir);
            }
            for (const warning of result.warningsToReport) {
              desktopMakerLogger.warn('shared project skill link warning', {
                workingDir: createOpts.workingDir,
                warning,
              });
            }
          }
          const botRuntimeSnapshot = await hydrateBotProfileRuntime(
            createOpts,
            buildBotRuntimeDeps(),
          );
          if (botRuntimeSnapshot) {
            pendingBotRuntimeSnapshots.set(sessionId, botRuntimeSnapshot);
          }
          let ranAsyncPostLinkPrep = Boolean(botRuntimeSnapshot);
          if (!createOpts.remoteHostId && !createOpts.botRuntimeProfile && isGroupCindyTask(sessionId)) {
            ranAsyncPostLinkPrep = true;
            const mount = await collectGroupCollaborationSkillMount(app.getPath('userData')).catch((error) => {
              desktopMakerLogger.warn('Group collaboration Skill not mounted', { error: String(error) });
              return null;
            });
            if (mount) createOpts.hostSkills = [mount];
          }
          await withholdAccountMemoryIndexInSharedConversation(sessionId, createOpts, {
            isSharedSession: (id) => isSharedChannelSession(id) || isSessionSharedTaskActive(id),
            noteStart: noteSessionStartAccountIndex,
            manager: makerMemoryManager,
            warn: (message, fields) => desktopMakerLogger.warn(message, fields),
          });
          if (botRuntimeSnapshot?.unavailableSkills.length) {
            desktopMakerLogger.warn('Bot configured Skills unavailable for runtime', {
              botId: botRuntimeSnapshot.botId,
              profileVersion: botRuntimeSnapshot.profileVersion,
              agentKind: createOpts.agentKind,
              skills: botRuntimeSnapshot.unavailableSkills,
            });
          }
          applyBotRuntimeToolPolicy(createOpts, botRuntimeSnapshot,
            getPluginRegistry().getDisabledRuntimePluginIds(opts.workingDir),
            _mcpProviders[companionToolAgentKind(createOpts.agentKind)] ?? []);
          await prepareClaudeWorkerProjectDirectories(sessionId, opts);
          const shareOwner = activeOwnerScopeKey();
          await prepareDeviceShareSession(sessionId, opts, createDeviceShareSessionPorts({
            profile: deviceShareProfile(),
            getSession: id => getMaker().getSession(id),
            current: () => shareOwner === activeOwnerScopeKey() && !isAppSessionBoundaryPending(),
            invoke: (shareId, request) => invokeDeviceShare(shareId, request, remoteInvoke),
            request: (session, request, signal) => requestHostInteraction(session, request, signal),
          }));
          if (preparedSkillLinksDir && !ranAsyncPostLinkPrep) {
            pendingProjectSkillLinksTokens.set(
              opts,
              projectSkillLinksPrepHandoff.offerPreparedScan(createOpts.agentKind, preparedSkillLinksDir),
            );
          }
        },
        onBeforeStart: async ({ agentKind, workingDir, remoteHostId }) => {
          const scanAlreadyPrepared = !remoteHostId && workingDir
            ? projectSkillLinksPrepHandoff.consumePreparedScan(agentKind, workingDir)
            : false;
          const restartMayHaveInvalidatedScan = agentKind === 'codex' && !remoteHostId
            && await _beforeLocalCodexSessionStartHook?.();
          if (remoteHostId || !workingDir) return;
          if (!scanAlreadyPrepared || restartMayHaveInvalidatedScan) {
            const result = await prepareSharedProjectSkillLinks({ workingDir });
            if (result.changed) {
              projectSkillLinksPrepHandoff.markCodexReloadNeeded(workingDir);
            }
            for (const warning of result.warningsToReport) {
              desktopMakerLogger.warn('shared project skill link warning', {
                workingDir,
                warning,
              });
            }
          }
          if (agentKind === 'codex') {
            await projectSkillLinksPrepHandoff.ensureCodexSkillsReloaded(workingDir, async () => {
              await codexAgent.listAgentSkills({ workingDir, forceReload: true });
            });
          }
        },
        beforeSessionPublish: async (session, opts) => {
          const options = opts as MakerSessionCreateOpts;
          await reconcileOrcaRemoteWorkerBeforePublish(session.id, options, session);
          markOrcaMcpHydratedIfNeeded(session.id, options);
        },
        onStartSucceeded: async (sessionId, opts) => {
          const pendingToken = pendingProjectSkillLinksTokens.get(opts);
          if (pendingToken) {
            projectSkillLinksPrepHandoff.cancelPreparedScan(pendingToken);
            pendingProjectSkillLinksTokens.delete(opts);
          }
          const createOpts = opts as MakerSessionCreateOpts;
          if (createOpts.vendorOptions?.orcaRemoteWorker !== true) markOrcaMcpHydratedIfNeeded(sessionId, createOpts);
          if (createOpts.orcaRole === 'worker' || createOpts.vendorOptions?.orcaRemoteWorker === true) {
            markKnownOrcaWorkerSession(sessionId);
          }
          const snapshot = pendingBotRuntimeSnapshots.get(sessionId);
          if (snapshot) {
            try {
              const transitioned = await markBotProfileRuntimeApplied(snapshot, id => broadcastBotRemoteResourceChanged(id));
              if (!transitioned) {
                desktopMakerLogger.warn('Bot runtime snapshot was not prepared at success boundary', {
                  sessionId,
                  snapshotId: snapshot.snapshotId,
                });
              }
            } finally {
              pendingBotRuntimeSnapshots.delete(sessionId);
            }
          }
        },
        onStartFailed: async ({ sessionId, options, stage, error, runtimeMayBeAlive }) => {
          closeDeviceShareSession(options);
          const pendingToken = pendingProjectSkillLinksTokens.get(options);
          if (pendingToken) {
            projectSkillLinksPrepHandoff.cancelPreparedScan(pendingToken);
            pendingProjectSkillLinksTokens.delete(options);
          }
          const lease = worktreeRuntimeLeases.get(options);
          if (lease && !runtimeMayBeAlive) {
            await releaseWorktreeRuntimeLease(lease).catch((error) => {
              desktopMakerLogger.warn('worktree runtime lease release postponed', { sessionId, code: (error as NodeJS.ErrnoException).code });
            });
          }
          const snapshot = pendingBotRuntimeSnapshots.get(sessionId);
          if (!snapshot) return;
          try {
            const transitioned = await markBotProfileRuntimeFailed(snapshot, { stage, error }, id => broadcastBotRemoteResourceChanged(id));
            if (!transitioned) {
              desktopMakerLogger.warn('Bot runtime snapshot was not prepared at failure boundary', {
                sessionId,
                snapshotId: snapshot.snapshotId,
                stage,
              });
            }
          } finally {
            pendingBotRuntimeSnapshots.delete(sessionId);
          }
        },
        onStartCleanupSucceeded: async (sessionId, options) => {
          const lease = worktreeRuntimeLeases.get(options);
          if (lease) {
            await releaseWorktreeRuntimeLease(lease).catch((error) => {
              desktopMakerLogger.warn('worktree runtime lease release postponed', { sessionId, code: (error as NodeJS.ErrnoException).code });
            });
          }
        },
        getCodexHistoryHasProductPrompt: (sessionId) => readCodexHistoryHasProductPrompt(sessionId),
        onCodexProductPromptDelivery: async ({ sessionId, historyHasProductPrompt }) => {
          await writeCodexHistoryHasProductPrompt(sessionId, historyHasProductPrompt);
        },
        isTransientCloseRequest: (sessionId) => rehydrateCloseSuppression.isSuppressed(sessionId),
        onClose: async (sessionId, options, close) => {
          closeDeviceShareSession(options);
          const transient = shouldSkipOnCloseSideEffects(
            close,
            rehydrateCloseSuppression.isSuppressed(sessionId),
          );
          clearUsagePricing(sessionId);
          const lease = worktreeRuntimeLeases.get(options);
          if (lease) {
            await releaseWorktreeRuntimeLease(lease).catch((error) => {
              desktopMakerLogger.warn('worktree runtime lease release postponed', { sessionId, code: (error as NodeJS.ErrnoException).code });
            });
          }
          unregisterCodexProxyPrompt(sessionId);
          void cleanupComputerDriverSession(sessionId);
          await rehydrateCloseSuppression.runOnCloseSideEffects(sessionId, async () => {
            await cleanupSessionTempAttachments(sessionId);
            await WorktreePool.releaseWorktree(sessionId).catch(() => undefined);
          }, { skip: transient });
        },
      },
    });
    _maker = makerInstance;
    const baseRecyclePiRuntimeIfResourcesDrifted
      = _maker.recyclePiRuntimeIfResourcesDrifted.bind(_maker);
    _maker.recyclePiRuntimeIfResourcesDrifted = async (session: Session) =>
      withRehydrateCloseSuppressed(session.id, () => baseRecyclePiRuntimeIfResourcesDrifted(session));
    installRemoteAgentHost({
      getTextGenerator: () => requestExplicitUtilityText,
      getMaker: () => getMaker(),
      userDataDir: app.getPath('userData'),
      settleContextWindowBudget: (kind, providerId, model, budget, settleOptions) =>
        resolveConfiguredContextWindow(
          getDesktopProviderModelAccessCatalog(), kind, providerId, model, budget, undefined,
          settleOptions?.guest ? { ignoreHostModelLimit: true } : undefined,
        ),
      refreshModelCatalog: () => refreshAutoModelGroupRoutes(),
      managedSkills: async () => (await listCindyManagedSkills()).flatMap((skill) =>
        skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []),
    });
    installLocalAgentHost(_maker);
    installPluginEngines({
      maker: _maker,
      observeEngineTurn: observePluginEngineTurn,
      logger: desktopMakerLogger,
      appVersion: app.getVersion(),
      mcpProviders: piMcpProviders,
      makerMemory: makerMemoryManager,
      reviewAutoPermissionAction,
      getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
      getMcpToolApprovalEvidence: getDesktopMcpToolApprovalEvidence,
      turnChangeCapture: {
        beforeKnownFileWrite: captureKnownFileBefore,
        recordKnownFilePreimage,
        noteOpaqueWrite: noteOpaqueTurnChange,
      },
      getGhostRosterPrompt: getEngineGhostRosterPrompt,
      listSessionSkills: desktopPluginEngineSkillLister,
      resolveStartFastMode: pluginEngineStartFastMode,
    });
    _maker.onStaleStartupPromptRetired = (session) => {
      if (session.agentKind !== 'codex') return;
      const clearMarker = () => writeCodexHistoryHasProductPrompt(session.id, false);
      return clearMarker()
        .catch(() => new Promise<void>((resolve) => { setTimeout(resolve, 500); }).then(clearMarker))
        .catch((err: unknown) => {
          desktopMakerLogger.child('maker-host').warn(
            'codex cold-recovery marker clear failed after stale-start retirement',
            { sessionId: session.id, error: String(err) },
          );
          throw err;
        });
    };
    botRuntimeResourcePreflight = async (opts) => {
      const preflightOpts = { ...opts };
      return hydrateBotProfileRuntime(preflightOpts, buildBotRuntimeDeps(), {
        persistSnapshot: false,
      });
    };
    _registerPiAgent = () => {
      if (!_maker || _maker.listAvailableAgents().includes('pi')) return false;
      const next = buildPiAgentForDesktop();
      if (!next) return false;
      const registered = _maker.registerAgent('pi', withSubscriptionAccounts(next, {
        readProviderGroupBinding: id => readProviderGroupBinding(id),
        getState: desktopPiAuthAdapter.getState, preparePool: prepareLegacyOpenAiPool,
        routedAccount: readModelGroupRoutedAccount,
      }));
      if (!registered) {
        void next.dispose().catch((error) => {
          desktopMakerLogger.warn('discarding Pi agent after registration race failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return false;
      }
      return true;
    };
    const makerRef = _maker;
    _sessionArchiveSync = createSessionArchiveSync({
      capture: () => {
        const snapshot = getCurrentDbClientSnapshot();
        if (!snapshot) throw new Error('Archive sync database is not ready');
        const owner = activeOwnerScopeKey();
        return { client: snapshot.client, assertCurrent: () => {
          if (_maker !== makerRef || _codexAgent !== codexAgent || isAppSessionBoundaryPending()
            || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== snapshot) {
            throw new Error('Archive sync owner changed');
          }
        } };
      },
      prepare: (rows) => prepareArchiveSessions(rows, id => makerRef.getSession(id)),
      canUseRemote: (id) => getRemoteSshPool().get(id)?.getStatus() === 'ready',
      sync: (input) => codexAgent.syncThreadArchiveState(input),
      release: () => codexAgent.releaseArchiveHosts(),
      warn: (failures, reasons) => desktopMakerLogger.warn('native archive sync deferred', { failures, reasons }),
    });
    const archiveSync = _sessionArchiveSync;
    setSessionArchiveSyncRequester(() => { void archiveSync.request(); });
    void archiveSync.request();
    _codexModelBackfill = createCodexModelBackfillCoordinator({
      hasCodexLogin: () => desktopCodexAuthAdapter.hasCodexOAuthLogin(),
      hasCodexModels: () =>
        (getActiveCatalog().providers.find((p) => p.id === 'openai')?.models.codex?.length ?? 0) >
        0,
      isModelListStale: () => isDesktopCodexModelsCacheStale(codexCatalogVersion()),
      refreshLive: (observePhases) =>
        makerRef.refreshAgentLocalModels('codex', {
          credentialMode: 'oauth-bearer',
          ...(observePhases ? { observePhases } : {}),
        }),
      onApplied: () => refreshSelectableModelsAndBroadcast({}),
      log: desktopMakerLogger,
    });
    void _codexModelBackfill.request();
    let codexApiModelsBinaryPath: string | undefined;
    _codexApiModelBackfill = createCodexModelBackfillCoordinator({
      hasCodexLogin: async () => hasCodexApiConnections(getActiveCatalog()),
      hasCodexModels: hasCodexApiModelCapabilities,
      isModelListStale: async () => codexApiModelsBinaryPath !== getReadyBinaryPath('codex'),
      refreshLive: async () => {
        const owner = getActiveAppSession().generation;
        const binaryPath = getReadyBinaryPath('codex');
        let applied = false;
        const refreshed = await makerRef.refreshAgentLocalModels('codex', {
          credentialMode: 'provider-oauth',
          onModelsListed: models => {
            if (_maker !== makerRef || isAppSessionBoundaryPending()
              || getActiveAppSession().generation !== owner) return;
            codexApiModelsBinaryPath = binaryPath;
            setCodexApiModelCapabilities(mapCodexAppServerModelsToCatalog(models));
            applied = true;
          },
        });
        return refreshed && applied;
      },
      onApplied: () => {},
      log: desktopMakerLogger,
    });
    const apiModelBackfill = _codexApiModelBackfill;
    setCodexApiModelProbe(() => { void apiModelBackfill.request(); });
    void apiModelBackfill.request();
    setAnthropicModelProbe((onSupportedModels, account) =>
      makerRef.refreshAgentLocalModels('claude-code', { onSupportedModels, throwOnError: true,
        ...(account ? { [NATIVE_SUBSCRIPTION_ACCOUNT]: account } : {}) }),
    );
    requestAnthropicModelProbe();
  }
  return _maker;
}

async function settleCodexModelBackfill(
  options?: Parameters<CodexModelBackfillCoordinator['request']>[0],
): Promise<CodexBackfillOutcome | undefined> {
  const coordinator = _codexModelBackfill;
  if (!coordinator) return undefined;
  try {
    const outcome = await coordinator.request(options);
    desktopMakerLogger.debug('codex model backfill request settled', { outcome });
    return outcome;
  } catch (err) {
    desktopMakerLogger.warn('codex model backfill request threw', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 'error';
  }
}

export async function requestCodexModelBackfill(options?: { liveModelsApplied?: boolean }): Promise<void> {
  await settleCodexModelBackfill(options);
}

export function resetCodexModelBackfillState(): void {
  _codexModelBackfill?.reset();
}

export async function requestCodexApiModelBackfill(): Promise<void> {
  const coordinator = _codexApiModelBackfill;
  if (!coordinator) return;
  try {
    const outcome = await coordinator.request();
    desktopMakerLogger.debug('codex api model backfill request settled', { outcome });
  } catch (err) {
    desktopMakerLogger.warn('codex api model backfill request threw', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function resetCodexApiModelBackfillState(): void {
  _codexApiModelBackfill?.reset();
}

export function getMakerIfReady(): Maker | null {
  return _maker;
}

export async function listSshCodexProviders(hostId: string) {
  const owner = getActiveAppSession().generation;
  const remote = getRemoteSshPool().get(hostId);
  if (!remote || remote.getStatus() !== 'ready') throw new Error('SSH host is not connected');
  let changed = false;
  const stop = remote.onStatus((snapshot) => {
    if (snapshot.status !== 'ready') changed = true;
  });
  const assertCurrent = () => {
    if (changed || getActiveAppSession().generation !== owner ||
        getRemoteSshPool().get(hostId) !== remote || remote.getStatus() !== 'ready') {
      throw new Error('SSH model request is stale');
    }
  };
  try {
    await ensureRemoteAgentInstalledOrInstall(hostId, 'codex');
    assertCurrent();
    getMaker();
    const agent = _codexAgent;
    if (!agent) throw new Error('Codex is not ready');
    const models = await agent.listRemoteModels(hostId);
    assertCurrent();
    if (_codexAgent !== agent) throw new Error('Codex runtime changed');
    return [remoteCodexProvider(models)];
  } finally {
    stop();
  }
}

export async function disposeRemoteCodexHostAfterRestart(hostId: string, ownerGeneration: number): Promise<void> {
  if (getActiveAppSession().generation !== ownerGeneration) return;
  await _codexAgent?.disposeRemoteHostAfterRestart(hostId);
}

export function registerPiAgentIfAvailable(): boolean {
  const register = _registerPiAgent;
  if (!register) return false;
  try {
    if (_maker?.listAvailableAgents().includes('pi')) return true;
    const registered = register();
    if (!registered) return false;
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.AGENTS_CHANGED);
      } catch {
      }
    }
    tapWindowBroadcast(MAKER_PUSH.AGENTS_CHANGED, {});
    return true;
  } catch (error) {
    desktopMakerLogger.warn('Pi agent registration after runtime recovery failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function preflightBotRuntimeResources(
  opts: MakerSessionCreateOpts,
): Promise<BotProfileRuntimeSnapshot | null> {
  if (!botRuntimeResourcePreflight) {
    throw new Error('Bot runtime resource preflight is unavailable before Maker initialization');
  }
  return botRuntimeResourcePreflight(opts);
}

export function resetMaker(): void {
  releaseSessionBindingsForOwnerBoundary();
  remoteWorkerBridge = null;
  workerBridgeProvider = null;
  void disposeLocalAgentHost();
  disposeRemoteAgentHost();
  _sessionArchiveSync?.stop();
  _sessionArchiveSync = null;
  setSessionArchiveSyncRequester(null);
  cancelCodexAuthModeChange();
  setCodexAppliedCustomProviderRoutes([]);
  _maker = null;
  resetColdCodexMarkerSweep();
  botRuntimeResourcePreflight = null;
  _registerPiAgent = null;
  _codexAgent = null;
  _mcpProviders = {};
  _codexModelBackfill = null;
  _codexApiModelBackfill?.reset();
  _codexApiModelBackfill = null;
  setCodexApiModelProbe(null);
  setCodexApiModelCapabilities(null);
  setAnthropicModelProbe(null);
  _initialCustomMcpRefresh = undefined;
  clearHostToolProviders();
  resetPluginRegistry();
  resetCustomMcpRegistry();
  invalidatePiEnvironment();
}

export async function waitForInitialCustomMcpRefresh(): Promise<void> {
  await (_initialCustomMcpRefresh ?? Promise.resolve());
}

export async function prepareCodexForAuthModeChange(options: { allLocalHosts?: boolean } = {}): Promise<void> {
  if (_codexCredentialChangeGuard) {
    throw new Error('Codex credential mode change is already in progress');
  }
  const guard = _codexAgent
    ? await _codexAgent.beginLocalHostCredentialChange('Codex desktop auth mode changed', {
      ...options,
      busyError: () => new CodexCredentialModeSwitchBusyError([]),
    })
    : null;
  let prepared = false;
  const maker = _maker;
  try {
    if (maker) {
      try {
        await prepareLocalCodexCredentialModeSwitch({
          maker,
          isSessionInTurn,
        });
      } catch (e) {
        desktopMakerLogger.warn(
          'restartCodexAfterAuthModeChange: soft-close codex sessions failed',
          {
            error: e instanceof Error ? e.message : String(e),
          },
        );
        throw e;
      }
    }
    guard?.assertIdle();
    if (options.allLocalHosts) await guard?.retireActiveHost();
    _codexCredentialChangeGuard = guard;
    prepared = true;
  } finally {
    if (!prepared) {
      guard?.release();
    }
  }
}

export async function prepareCodexForCustomProviderHostChange(): Promise<void> {
  if (_codexCredentialChangeGuard) {
    throw new Error('Codex credential mode change is already in progress');
  }
  const guard = _codexAgent
    ? await _codexAgent.beginLocalHostCredentialChange(
        'Codex custom Provider route or credential changed',
        { allLocalHosts: true, forceRetire: true },
      )
    : null;
  let prepared = false;
  try {
    await guard?.retireActiveHost();
    _codexCredentialChangeGuard = guard;
    prepared = true;
  } finally {
    if (!prepared) {
      guard?.release();
    }
  }
}

export function cancelCodexAuthModeChange(): void {
  const guard = _codexCredentialChangeGuard;
  _codexCredentialChangeGuard = null;
  guard?.release();
}

export async function finalizeCodexAfterAuthModeChange(
  options: { prepareMcpEnvironment?: boolean; observe?: ReadinessStageObserver } = {},
): Promise<void> {
  const observe = options.observe ?? unobservedStage;
  const guard = _codexCredentialChangeGuard;
  const agent = _codexAgent;
  try {
    if (options.prepareMcpEnvironment && _mcpProviders.codex) {
      const mcpProviders = _mcpProviders.codex;
      await observe('codex-environment-start', () =>
        getCodexExtraSpawnConfig({ mcpProviders, logger: desktopMakerLogger }));
    }
  } catch (error) {
    if (_codexCredentialChangeGuard === guard) _codexCredentialChangeGuard = null;
    guard?.release();
    throw error;
  }
  if (_codexCredentialChangeGuard !== guard || _codexAgent !== agent) {
    guard?.release();
    return;
  }
  _codexCredentialChangeGuard = null;
  if (guard || agent) {
    try {
      await observe('codex-host-dispose', async () => {
        if (guard) {
          await guard.finalize();
        } else {
          await agent?.disposeLocalHostForCredentialChange();
        }
      });
      clearCodexProxyAuthInjection();
      await broadcastCodexRuntimeRoute();
    } catch (e) {
      desktopMakerLogger.warn('restartCodexAfterAuthModeChange: dispose threw', {
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  }
  clearChatgptBridgeCredentialCache();
  await observe('codex-model-snapshot', async () => { await refreshDiscoveredCodexModels(); });
  resetCodexModelBackfillState();
  await observe(
    'codex-model-backfill',
    (observePhases) => settleCodexModelBackfill(observePhases ? { observePhases } : undefined),
    { outcome: (outcome) => outcome },
  );
  syncOpenAiMediaAfterCodexAuthChange();
  await broadcastCodexAuthStateChanged();
}

export async function restartCodexAfterAuthModeChange(
  refreshEnvironment?: () => Promise<void | boolean>,
  observe: ReadinessStageObserver = unobservedStage,
): Promise<void> {
  await observe('codex-prepare', () =>
    prepareCodexForAuthModeChange({ allLocalHosts: !!refreshEnvironment }));
  const ownedGuard = _codexCredentialChangeGuard;
  try {
    if (refreshEnvironment) {
      if (await observe('codex-environment-shutdown', refreshEnvironment) === false) return;
    }
    if (_codexCredentialChangeGuard !== ownedGuard) return;
    await finalizeCodexAfterAuthModeChange({ prepareMcpEnvironment: !!refreshEnvironment, observe });
  } finally {
    if (_codexCredentialChangeGuard === ownedGuard) cancelCodexAuthModeChange();
  }
}

export async function broadcastCodexAuthStateChanged(): Promise<void> {
  try {
    const state = await desktopCodexAuthAdapter.getState();
    const payload = { agentKind: 'codex' as const, ...state };
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.AUTH_STATE_CHANGED, payload);
      } catch {
      }
    }
    notifyLocalProvidersChanged();
  } catch (e) {
    desktopMakerLogger.warn('broadcastCodexAuthStateChanged: broadcast state failed', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function broadcastClaudeAuthStateChanged(): Promise<void> {
  try {
    const state = await desktopClaudeAuthAdapter.getState();
    const payload = { agentKind: 'claude-code' as const, ...state };
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.AUTH_STATE_CHANGED, payload);
      } catch {
      }
    }
    notifyLocalProvidersChanged();
  } catch (e) {
    desktopMakerLogger.warn('broadcastClaudeAuthStateChanged: broadcast state failed', {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export function broadcastXaiAuthStateChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.PROVIDER_CHANGED, {});
    } catch {
    }
  }
  notifyLocalProvidersChanged();
}

export async function softCloseCcSessionsForHost(
  hostId: string,
  opts: { onlySessionId?: string } = {},
): Promise<void> {
  const maker = _maker;
  if (!maker) return;
  let liveCc = maker
    .listActiveSessions()
    .filter((s) => s.agentKind === 'claude-code' && s.remoteHostId === hostId);
  if (opts.onlySessionId) {
    liveCc = liveCc.filter((s) => s.id === opts.onlySessionId);
  }
  if (liveCc.length === 0) return;
  desktopMakerLogger.info('softCloseCcSessionsForHost: closing', {
    hostId,
    onlySessionId: opts.onlySessionId,
    count: liveCc.length,
    sessionIds: liveCc.map((s) => s.id),
  });
  for (const s of liveCc) {
    try {
      await withRehydrateCloseSuppressed(s.id, async () => {
        await maker.closeSession(s.id);
      });
    } catch (e) {
      desktopMakerLogger.warn('softCloseCcSessionsForHost: close failed', {
        sessionId: s.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

export async function stopLocalManagedCliRuntime(kind: 'claude-code' | 'codex'): Promise<void> {
  const maker = _maker;
  if (maker) {
    const closeActiveLocal = async (): Promise<void> => {
      const active = maker
        .listActiveSessions()
        .filter((s) => s.agentKind === kind && !s.remoteHostId && !s.agentDeviceId);
      for (const session of active) {
        try {
          await withRehydrateCloseSuppressed(session.id, async () => {
            await maker.closeSession(session.id);
          });
        } catch (e) {
          desktopMakerLogger.warn('stopLocalManagedCliRuntime: close session failed', {
            kind,
            sessionId: session.id,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    };
    await closeActiveLocal();
    try {
      await maker.closeLocalAgentSessionsForEngine(kind);
    } catch (e) {
      desktopMakerLogger.warn('stopLocalManagedCliRuntime: close local app sessions failed', {
        kind,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    await closeActiveLocal();
  }
  if (kind === 'codex' && _codexAgent) {
    try {
      await _codexAgent.disposeAllLocalHosts('Managed Codex CLI uninstalled');
    } catch (e) {
      desktopMakerLogger.warn('stopLocalManagedCliRuntime: dispose codex hosts failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

export async function shutdownLspServerPool(): Promise<void> {
  await lspPool?.shutdown();
  lspPool = null;
}

export { desktopClaudeAuthAdapter, desktopCodexAuthAdapter };

configureSessionModelInterfaceStorage(() => ownerScopedUserDataPath('model-interface-snapshots'));
