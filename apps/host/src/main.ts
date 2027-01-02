import './boot-env.js';
import './boot-settings.js';
import './boot-cli.js';
import { deleteProjectAlias } from '../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import { releaseDeviceShareBinding } from '../../desktop/src/main/device-link/deviceShareBindingCore.js';
import { createDeviceShareSessionPorts } from '../../desktop/src/main/device-link/deviceShareSessionCore.js';
import { currentUnattended, serviceStatus } from './unattended/cli.ts';
import { assertUnattendedDesktopIdle } from './unattended/desktop.js';
import { createHostOfficialModelPages } from './plugins/official-model-pages.js';
import { createMigrationProgress } from './assembly/migration-progress.js';
import { finishHostShutdown, MAC_SHUTDOWN_CUT_REQUESTS_MS } from './finish-host-shutdown.ts';
import { trackAgentProcesses } from './agent/agent-process-shutdown.ts';
import {
  WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
  wireHostWindowsShutdown,
} from './assembly/windows-shutdown.ts';
import { runReplacementStopCommand } from './assembly/host-replacement-stop.ts';
import { startLinuxInstallWatch } from './agent/linuxInstallWatchCore.ts';
import { remoteEdgeHandoffAllowed, type HostStopIntent, type HostStopOwner } from './agent/hostStopCore.ts';
import { managedCutoverExitCode } from '../../desktop/src/main/profileHandoverRecoveryCore.js';
import { recordManagedCutoverRestart } from './agent/cutoverRestartDiagnosticCore.js';
import { hostFeishuCompanionPorts } from './feishu-companion-routes.js';
import { confirmCloudGuestWhenOnline, readCloudGuest } from '@cindy/auth-client/linux-cloud';
import { createCloudGuestBinding } from './cloud-guest-binding.js';
import {
  CLOUD_GUEST_RETRY_MS,
  createCloudGuestCommandController,
  createCloudGuestCommands,
  matchesCloudGuestToken,
  type CloudGuestIdentity,
} from './cloud-guest-commands.js';
import { resolveAutomaticProjectIcon } from '../../desktop/src/main/projectAutomaticIcon.js';
import { assembleProjectAliases } from './assembly/project-aliases.js';
import { readProjectIconImage, readProjectInfo } from '../../desktop/src/main/projectInfoCore.js';
import { bindHostProfileServices } from './agent/profile-services.js';
import { reconcileDeletedTaskViewState } from '../../desktop/src/main/mcp-apps/viewStateStore.js';
import { clientMigrationContract } from './client-migration-contract.mjs';
import { runLegacyPluginMigrationPreflight } from './plugins/legacy-approvals.js';
import { createRightSidebarTabsService } from '../../desktop/src/main/localDb/ipc/rightSidebarTabs.js';
import { createHostPlatformTools } from './platform/tools.js';
import { readHostDeviceName, readHostMachineStatus } from './platform/machine-status.js';
import { createHostCodexRuntime, createHostSubscriptionFastPolicies } from './agent/codex-runtime.js';
import type { EngineKind } from '@cindy/maker-core';
import { resolveMemoryScopeKey } from '@cindy/maker-core';
import { createMakerMemoryEntriesService } from '../../desktop/src/main/maker-ipc/makerMemoryEntriesService.js';
import { createMakerMemoryRemoteProvider } from '../../desktop/src/main/maker-ipc/makerMemoryRemoteResource.js';
import { createClaudeTaskLookup, createHostClaudeProxyRuntime } from './agent/claude-proxy-runtime.js';
import { createRuntimeModelRequestProxyPolicy } from '../../desktop/src/main/maker-ipc/runtimeModelRequestCore.js';
import { readRuntimePluginSettings } from '../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import type { createAvailabilityPolicy } from '../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  createHostAvailabilityRevocation,
  createHostLegacyShareAvailabilityDisabler,
  type HostLegacyShareAvailabilityDisableOptions,
} from './assembly/agent-net-pool-revoke.js';
import { configureWindowsDirectoryPin } from '../../desktop/src/main/utils/pinnedDirectory.js';
import { configureWindowsAtomicRename } from '../../desktop/src/main/windowsAtomicRename.js';
import { isDefinitiveRefreshError } from '../../desktop/src/main/authRefreshError.js';
import type { HostStartFailureReason } from '../../desktop/src/shared/hostStartFailure.js';
import {
  classifyHostStartFailure, classifyHostStartFailureDetail, HostAccountMismatchError, HostSignInRequiredError, readTemporarySignInFailure,
} from './start-failure.js';
import { isUndecryptableCredentialError } from '../../desktop/src/main/authSafeStorageHealth.js';
import { AuthRefreshBackoff } from '../../desktop/src/main/authRefreshBackoff.js';
import { AUTH_ACCOUNT_VAULT_LOCK_FILE } from '../../desktop/src/main/authRefreshCommit.js';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.js';
import { resolveSessionExecutionSelection } from '../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { buildLocalProviderRoutingContext } from '../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import { configureProvisionalSessions, deleteUnsentSessionRow, isProvisionalSession, forgetProvisionalSession, removeEmptyDialogueDir, sweepLeftoverProvisionalSessions } from '../../desktop/src/main/localDb/provisionalSessions.js';
import { commitProvisionalSession, discardProvisionalSessionRow } from '../../desktop/src/main/localDb/sessionDraftLifecycle.js';
import { createRosterChanged, listGhostRoster, projectGhostRoster } from './plugins/roster-changed.ts';
import { createAccountLeaveGuard } from '../../desktop/src/main/device-link/accountLeaveCore.js';
import { activeOwnerScopeKey, beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { getRemoteControlAccountForSession } from '../../desktop/src/main/device-link/settings-store.js';
import { workdirProbeHostClient } from '../../desktop/src/main/workdir-probe-host/index.js';
import { mapMembershipToAuthUser, type User as AccountUser } from '../../desktop/src/shared/authUser.js';
import { resolveAccountUser as readHostAccountUser } from './auth/resolve-account-user.js';
import {
  ACCOUNT_BOUNDARY_REFRESH_GRACE_MS,
  authRefreshGraceMsForStop,
  createAuthRefreshAbortControl,
  settleAuthRefreshFlightForBoundary,
  shutdownRequestGraceMsForStop,
} from './auth/refresh-shutdown.js';
import { AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.js';
import { createHostEdgeRetirement } from './agent/remote-daemon-revocation.js';
import { createHostDeviceLink } from './device-link.js';
import { REMOTE_DAEMON_UPSTREAM_SUPERSEDED } from '../../remote-daemon/src/protocol.js';
import {
  attachHostToRemoteDaemon,
  isHostRemoteDaemonOptIn,
  type AttachedHostRemoteDaemonBridge,
} from './remote-daemon-bridge.js';
import { createHostCompanionEntry } from './agent/companion-entry.js';
import type { MaintenanceHolderRetirer } from './assembly/maintenance-drain.js';
import {
  assembleWorkspaceMaintenanceSupervision,
  bootWorkspaceMaintenanceSupervision,
} from './assembly/workspace-maintenance-supervision.js';
import { createHostRelaunchActivity, isSettledWithoutAgentGraph } from './relaunch-activity.js';
import { describeRelaunchTurns } from '../../desktop/src/main/relaunchTurnFacts.js';
import {
  clearClaudeSessionBackgroundActivity, getClaudeSessionBackgroundActivity, listActiveClaudeBackgroundActivitySessions,
} from '../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { hasActivePiSubagentRuns, hasActivePiSubagentRunsSync } from '@cindy/maker-core/pi-subagent-runs';
import { createGroupAvatarUploader } from './agent/wave4/cloudChatRoomsCore.js';
import { createHostGroupEntry } from './agent/group-entry.js';
import { readHostCompanionDirectory } from './agent/companion-directory.js';
import { createHostGroupChatRequest } from './agent/group-chat-request.js';
import { createHostAccountPreferenceRequest, createHostProviderSync, createHostProviderUse, type HostProviderUse } from './agent/provider-sync.js';
import { createHostPeerInbox, hostPeerInboxRoute, type HostPeerInbox } from './agent/peer-inbox.js';
import { PEER_INBOX_LOCAL_STATE_FILE } from '../../desktop/src/main/peer-inbox/peerInboxLocalStateCore.js';
import { bindPeerInboxTurnOutcome } from '../../desktop/src/main/peer-inbox/peerInboxTurn.js';
import { PEER_INBOX_CHANGED_CHANNEL } from '../../desktop/src/shared/peerInbox.js';
import { hostProviderKeySources } from './assembly/provider-key-sources.js';
import { PROVIDER_USE_CHANGED_CHANNEL } from '../../desktop/src/shared/providerUseView.js';
import { createBusinessSessionId } from '../../desktop/src/main/sessionIds.js';
import { applyProviderUseLocally } from '../../desktop/src/main/provider-sync/localProviderUseApply.js';
import { createAccountPreferenceChanges } from '../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { createHostGroupToolAuthority } from './agent/group-execution-local.js';
import { createHostGroupTaskTool } from './agent/group-task-tool.js';
import { readSessionSenderMessageAnchor, setSessionSenderAnchorCandidateReader } from '../../desktop/src/main/maker-ipc/senderMessageAnchor.js';
import { chatErrorDiagnostic } from '../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { getSelectedNewMakerRoute } from '../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { parseTurnInboxPolicy } from '@cindy/maker-shared/live-task-priority';
import { isModelSelectableForNewRoute, isModelVisible, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { createHostCompanionAssembly, createHostCompanionUserInput, createHostSessionReader, holdHostCompanionProfile, subscribeHostCompanionAuth } from './agent/companion-assembly.js';
import { assembleHostCompanionImCleanup } from './assembly/companion-im-cleanup.js';
import { publishRemovedTasks } from './agent/companion-removal.js';
import { companionMcpProviders, createHostCompanionRecovery } from './assembly/companion-imports.js';
import { recoverHostCompanionInvitations, type CompanionProfileIpcPorts } from './ipc-bindings/companion-profile.js';
import { restoreServicePath } from './service-path.js';
import { resolveCompanionRuntimeEnvironment } from './agent/companion-connections.js';
import { createHostCompanionStart } from './agent/companion-start.js';
import { closeImportedConnections } from '../../desktop/src/main/bot-import/connections.js';
import { disposeBotSkillRuntimeCache } from '../../desktop/src/main/maker-ipc/botSkillRuntimeCache.js';
import { createHostCompanionProjectNamer, type HostCompanionProfilePorts } from './agent/companion-local.js';
import { createCompanionProjectIo } from '../../desktop/src/main/companion-cloud/projectHostCore.js';
import { prepareBotProjectWorkspace } from '../../desktop/src/main/maker-ipc/botProjectMode.js';
import { createBotModelChainStore } from '../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import {
  REMOTE_DESKTOP_ICE_CONFIG_PATH,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, resolveDesktopIceServers,
  remoteDesktopVideoIcePath, resolveDesktopVideoIceConfig,
} from '@cindy/device-link';
import { uploadPublicAsset } from '../../desktop/src/main/ossPublicUpload.js';
import { nodeSshAccessMachine } from './ssh-access.js';
import { nodeWebTunnelMachine } from './web-tunnel.js';
import { AGENT_NET_UDP_PORT_ENV, parseAgentNetUdpPort } from '../../desktop/src/main/device-link/agentNetStunDiscovery.js';
import { createHostSessionHandoff } from './agent/session-handoff.js';
import { createHostSessionControl } from './agent/session-control.js';
import { createHostService } from './service.mjs';
import { createHostWriteAdmission, createProfileHoldNotifier, holdError, runHostRequest } from './agent/profile-hold.js';
import { hostSessionRowPorts } from './assembly/maker-session-lifecycle.js';
import { createHostRuntimeSession, throwHostEngineUnavailable, type HostRuntimeSessionCreatePorts } from './agent/create-runtime-session.js';
import {
  createHostProfileCoexistenceMonitor, createHostProfileHoldInput, createDesktopScanner, HOST_PROFILE_IN_USE_BY_DESKTOP, HostProfileInUseError,
  type CoexistenceMonitor, type CoexistenceState,
} from './agent/profile-coexistence.js';
import { assertHostTaskExecutionSupported } from './agent/send-preflight.js';
import { assertCreateRemoteTargetSupported } from './agent/remoteTargetCore.js';
import { createHostTaskCreate } from './agent/taskCreateCore.js';
import { createDedicatedScheduleSessionProvisioner } from '../../desktop/src/main/maker-ipc/dedicatedScheduleSession.js';
import { setTaskResponsibility } from '../../desktop/src/main/maker-ipc/botTaskResponsibility.js';
import { assertTaskActionCurrent } from '../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
import { explicitPorts } from './agent/explicit-ports.js';
import { createSkillProjectionBoundaryObserver, readSkillProjectionBoundaryStatus } from './agent/skill-projection-boundary.js';
import {
  reconcileHostSkillProjectionOwner,
  refuseSkillProjectionOwnerCommit,
  sweepOwnerSkillProjectionsAtLogout,
} from './agent/skill-projection-owner.js';
import { readGhostSkillProjectionBoundaryState } from '../../desktop/src/main/authBoundaryQuarantine.ts';
import { readStoredActiveAccountFromVault } from '../../desktop/src/main/authAccountVaultCore.ts';
import { createHostAccountSwitcher } from './auth/account-switch.ts';
import { createHostLoginFlow } from './auth/login-flow.ts';
import { resolveHostStartupOwner } from './auth/startup-owner.ts';
import { createStartupRetry } from './auth/startup-retry.ts';
import {
  hasLocalModeTransition, isHostOwnerReady, isHostRuntimeLivenessOpen, LOCAL_PROFILE_DATA_OWNER_ID, persistHostSessionMode, readsLocalStartup,
  verifyPersistedCloudOwner,
} from './auth/local-mode.ts';
import { assembleHostGuestAdoption } from './assembly/guest-adoption.ts';
import { createLocalModeCutover } from './agent/m8/localModeCutover.ts';
import { createHostAdoptedDeviceIdentity } from './assembly/adopted-device-identity.js';
import { createHostSharedGlobalSkills } from './agent/shared-global-skills.js';
import { createHostAgentSkillList } from './agent/agent-skills.js';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import fsPromises, { readFile } from 'node:fs/promises';
import { withRehydrateCloseSuppressed } from '../../desktop/src/main/maker-host/rehydrateCloseSuppression.js';
import { getManagedWorktreeBasePath } from '../../desktop/src/shared/managedWorktreePaths.js';
import { getWorktreeAutoCleanupPolicy } from '../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { startIdleWorktreeMaintenance } from '../../desktop/src/main/mcp-integrations/idleImWorktrees.js';
import { scheduleReplyOrigins } from '../../desktop/src/main/scheduler-host/replyOriginFilesCore.js';
import { startBotCanonicalRotationMaintenance } from '../../desktop/src/main/localDb/ipc/botCanonicalRotationCore.js';
import { hasActiveHookBinding } from '../../desktop/src/main/hook-control/inboxBinding.js';
import { worktreeMaintenancePolicyStore } from './agent/maintenance/worktreeMaintenanceCore.js';
import { createHibernateTaskWorktreeService, type HibernateTaskWorktreePorts } from '../../desktop/src/main/mcp-integrations/hibernateTaskWorktreeCore.js';
import WebSocket from 'ws';
import { createHostWebSocketAgent, hostOutbound } from './outbound.mjs';
import { DownloadError } from '../../desktop/src/main/downloader/types.js';
import { createDownloader } from '../../desktop/src/main/downloader/service.js';
import { getDefaultVoiceInputSettings } from '../../desktop/src/shared/voiceInputData.ts';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../desktop/src/shared/appearanceSettings.ts';
import { createDefaultLayout } from '../../desktop/src/shared/layoutTree.ts';

import { createHash, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { hasAgentNetRuntimeAssets, hostRuntimeLayout, hostSavedTeamsToolsEnabled } from './runtime-layout.mjs';
import { createHostServerApi, requestAccountDeviceDirectory, type DeviceDirectoryReadGuard } from './server-api.js';
import { createHostEnterpriseQuotaReader, HOST_USAGE_CLAUDE_ACCOUNT_CHANGED } from './agent/enterprise-quota.js';
import {
  CODEX_POOL_RESET_PREFIX,
  createHostDefaultClaudeSubscriptionUsagePort,
  readDefaultSubscriptionPoolUsage,
  readDefaultSubscriptionPoolView,
  readDefaultSubscriptionSessionAccount,
  readDefaultSubscriptionUsage,
  readHostBoundSubscriptionReserveHold,
  resolveHostPooledCodexResetAccount,
} from './device-link-usage-plugins.js';
import { createHostUsageService, type HostUsageService } from './agent/usage-service.js';
import {
  createPeerUsageSync,
  peerUsageCacheFilePath,
  readPeerUsageCacheFile,
  withPeerUsageAccessGate,
  writePeerUsageCacheFile,
} from '../../desktop/src/main/usage/peerUsageSync.js';
import { getCurrentDbClientUserId } from '../../desktop/src/main/localDb/client/current.js';
import { createBotDmThreadToolCallbacks } from '../../desktop/src/main/localDb/botDmThreadToolCore.js';
import { createBotPermissionSync } from '../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { isSharedGuestTurnActive } from '../../desktop/src/main/maker-host/sharedGuestTurnRegistry.js';
import { resolveHelperSurface } from '../../desktop/src/main/mcp-integrations/helperSurface.js';
import {
  configureProviderShareGuestPrefs,
  dropProviderShareGuestPrefsReadCache,
  invalidateProviderShareGuestPrefsCache,
  isProviderShareCredentialConsentSkipped,
} from '../../desktop/src/main/device-link/providerShareGuestPrefs.js';
import { MODEL_FAVORITES_CHANGED } from '@cindy/device-link';
import { MODEL_PRICING_CHANGED_CHANNEL } from '../../desktop/src/main/usage/modelPricingCore.js';
import { notifyUsagePricingChanged } from '../../desktop/src/main/usage/pricingChanges.js';
import { getReferenceModelPricing, REFERENCE_MODEL_PRICING_CHANGED_CHANNEL } from '../../desktop/src/main/usage/referenceModelPricingCore.js';
import { readProviderOrder } from '../../desktop/src/main/maker-host/provider-order-store.js';
import { clearModelVisibilityMirror, getModelVisibilityMirrorSnapshot, getModelVisibilityOverride } from '../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { clearClaudeSessionRoutes, onClaudeSessionRouteChange } from '../../desktop/src/main/maker-host/claude-session-route-registry.js';
import { createSessionPreferenceWriter } from '../../desktop/src/main/maker-ipc/sessionModelPreferenceCore.js';
import { getHostComposerDraft, configureHostComposerDraftWrites, drainHostComposerDrafts, publishHostComposerDraftChanges } from './agent/composer-drafts.js';
import { createHostRemoteAttachmentAssembly } from './assembly/remote-attachments.js';
import { assembleHostRemoteDesktop } from './assembly/remote-desktop.js';
import { remoteDesktopCloseLimitMsForStop } from './device-link/remoteDesktopCore.js';
import { createHostExitWrites } from './assembly/host-exit-writes.js';
import { createRemoteProviderAccessStore } from '../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { createClaudeSubscriptionUsageReader } from '../../desktop/src/main/usage/claudeSubscriptionUsageRefresh.js';
import { parseClaudeOAuthUsageResponse } from '../../desktop/src/shared/claudeSubscriptionUsage.js';
import { hasClaudeNativeLogin } from '../../desktop/src/main/maker-host/claude-native-auth.js';
import { peekClaudeCliLoginStatus } from '../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { createXaiSubscriptionUsageReader, readXaiUsageCredentials } from '../../desktop/src/main/usage/xaiSubscriptionUsageRefresh.js';
import {
  fetchXaiSubscriptionUsageSnapshot,
  XaiSubscriptionUsageRateLimitedError,
  XaiSubscriptionUsageUnauthorizedError,
} from '../../desktop/src/main/usage/xaiSubscriptionUsage.js';
import { isXaiSubscriptionProviderId } from '../../desktop/src/main/maker-host/subscription-account-kind.js';
import type { XaiSubscriptionUsageSnapshot } from '../../desktop/src/shared/xaiSubscriptionUsage.js';
import {
  broadcastSubscriptionAccountUsage,
  clearClaudeSubscriptionUsageSnapshot,
  clearXaiSubscriptionUsageSnapshot,
  peekClaudeSubscriptionUsageSnapshot,
  peekCodexAccountUsageSnapshot,
  readClaudeSubscriptionUsageSnapshot,
  readXaiSubscriptionUsageSnapshot,
  recordClaudeSubscriptionUsageSnapshot,
  recordXaiSubscriptionUsageSnapshot,
} from '../../desktop/src/main/usageBroadcasterCore.js';
import { accessTokenRefreshDelayMs, decodeAccessTokenOrgSlug } from '../../desktop/src/main/authTokenClaims.js';
import { parseGhostSetupInteractionCommand } from '../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.js';
import { openSystemBrowser, openHostBrowser } from './browser-open.mjs';
import { formatImCliFailure } from './im-cli-errors.mjs';

import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { getDbClient, setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { waitForRetainedDbClient } from '../../desktop/src/main/localDb/client/pendingOperations.ts';
import { loadAgentInputQueueSnapshotState, saveAgentInputQueueSnapshot, getPersistedInputClientIds, readPersistedInputReceiptStates, hasAnyPersistedSessionMessage, listResumableQueuedSessionIds, hasPendingStartupQueueError } from '../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { getSessionRowSnapshot } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { parseOrcaRemoteLead } from '../../desktop/src/shared/orcaRemoteWorker.js';
import { StartupQueuedInputResumeRunner } from '../../desktop/src/main/maker-ipc/startupQueuedInputResume.js';
import { createStartupResumeCore, hostStartupResumePorts } from './agent/startupResumeCore.js';
import { createStartupResumeDispatcher, startupResumeQueuePorts, type StartupResumeInputQueue } from './agent/startupResumeDispatcher.js';
import { createHostPeerCollabRecovery } from './agent/orcaPeerCollabRecovery.js';
import { readCompanionFailoverSnapshot } from '../../desktop/src/main/localDb/companionFailoverSnapshot.js';
import { isSessionSharedTaskActive } from '../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createUsageLimitRecoveryStore, USAGE_LIMIT_WAITS_FILENAME } from '../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';
import { createNetworkRecoveryStore, NETWORK_RECOVERY_WAITS_FILENAME } from '../../desktop/src/main/maker-ipc/networkRecoveryStore.js';
import { markGoalTurnEndedDurable, markSessionTurnStartedDurable, markSessionTurnEndedDurable, ackSessionTurnEndedDurable,
  hasAssistantProgressAfterMessage, getRecoveryContextSnapshot, setOnSessionTurnEndedPersisted, recordSessionTurnInboxPolicy,
} from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { setHistoryWorkPageReader } from '../../desktop/src/main/device-link/historyViewPush.ts';
import { ensureSessionFlagRegistryLoaded } from '../../desktop/src/main/localDb/sessionFlagRegistry.ts';
import { readSessionExtraDirsFromDb, readSessionWritableDirsFromDb } from '../../desktop/src/main/maker-host/session-storage.js';
import { createHostSessionDirectories, createLegacyHostExtraDirs } from './assembly/session-control.js';
import { withScheduleTemplate } from './assembly/maintenance-schedule-mount.js';
import { createHostPrFollow } from './assembly/schedule-pr-follow.js';
import { hostScheduleNotifications } from './assembly/schedule-notifications.js';
import { createMaintenanceServices, type ReceiverPorts } from './assembly/maintenance-services.js';
import { createModelServices } from './assembly/model-services.js';
import { isValidGhostId } from '../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart, resolveInstalledGhost, resolvePluginInstanceQuery } from '../../desktop/src/shared/pluginIdentity.js';
import { createHostGroupExecutionBinder, startHostProductionOwnerWithLocalGroupRooms } from './assembly/wave4-group-rooms-local-startup.js';
import { createWave4RuntimeOwners, createHostWindowKeyBinding, receiveHostWindowKey } from './agent/wave4/runtimeOwners.js';
import { createWave4ConfirmationsWiring, type Wave4ConfirmationsWiring } from './assembly/wave4-plugin-confirmations-window.js';
import { createHostPluginTaskControls } from './assembly/plugin-task-controls.js';
import { imRegionalProductionFor } from './assembly/im-regional-production.js';
import { createWave4Wiring } from './assembly/wave4-wiring.js';
import { createLiveRuntimePorts, createModelOperationScope, createSessionControlAdmission, type SharedWiringServices } from './assembly/wiring/services.js';

import { createHostProviderGroupCutover } from './assembly/provider-group/provider-group-cutover.js';
import type { HostProviderGroupRecoveryQueue } from './assembly/provider-group/provider-group-recovery.js';
import { bundledHarnessBinary, createHostHarnessBinaries, HOST_HARNESS_KINDS, resolveHarnessBinaryPath } from './agent/harness-binary.js';
import { openOwnerDatabase, OwnerDatabaseError } from '../../desktop/src/main/localDb/startupCore.js';
import { assembleMakerBinaryVersion } from './assembly/maker-binary-version.js';
import { discoverHostOwner, resolveHostDataDir, resolveHostRegion, resolveHostAppDataDir } from './profile-path.mjs';
import { captureCutoverStartup, startHostProfileCutover } from './agent/production-cutover.js';
import { observeProfileLoss } from './agent/profile-loss.js';
import { acquireHostRuntimeLease, acquireHostServiceLease, type HostRuntimeLease } from './runtime-lock.js';
import { publishHostEndpoint, readHostProcessStatus, requestHostStop, requestHostRemote } from './control.mjs';
import { readMacLoginSessionId } from '../../desktop/src/main/macLoginSessionCore.js';
import { readAdoptedSessionState } from './credentials/session.mjs';
import { hostAccountVaultLock, HostRefreshCommitError, HostRefreshDeferredError, HostSessionMissingError } from './auth/refresh.mjs';
import { createAccountDeletionRetirement } from './agent/wave4/accountDeletionRetirementCore.js';
import { configureHostOwner, readClaudeSubscriptionState } from './agent/claude-auth.mjs';
import { attachAgentsToMakerMemory, refreshHostMakerMemorySettings, type createHostMemoryManager } from './agent/memory.js';
import { createHostMemoryReceipts } from './agent/memory-receipts.js';
import { createHostAgentGraph } from './agent/runtime.js';
import { createHostPiKernelManager, createHostPiKernelProvider } from './agent/pi-kernel.js';
import { createHostReviewContextResolver } from './agent/review-context.js';
import { createOrcaWorkerApprovalContext, readOrcaWorkerApprovalInput } from '../../desktop/src/main/maker-ipc/orcaWorkerApprovalContext.js';
import { createOrcaLeadReviewContext } from '../../desktop/src/main/maker-ipc/orcaLeadReviewContext.js';
import { createHostGitSnapshot, type HostGitSnapshot } from './agent/git-snapshot.js';
import { removeTurnChangeSetsForSession } from '../../desktop/src/main/turn-change-set/store.js';
import { removeSessionModelInterface } from '../../desktop/src/main/maker-host/session-model-interface.js';
import { cleanExpiredSessionImageTransfers } from '../../desktop/src/main/cindy-media/sessionImageTransferCore.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { reconcileSavepointRefsForDeletedSessions } from '../../desktop/src/main/git-snapshot/savepointCleanup.js';
import { createHostMcpRuntime } from './agent/mcp-runtime.js';
import { describeModelCatalog } from '../../desktop/src/main/model-groups/modelCatalog.js';
import { hostCatalogContext } from './agent/catalog.js';
import { getHostOrcaSavedTeamsService } from './assembly/orca-saved-teams.js';
import { getHostOrcaPeerCollabSettingsService } from './assembly/orca-peer-collab.js';
import { createTaskActionConfirmation } from '../../desktop/src/main/maker-ipc/taskActionConfirmation.js';
import { captureHostSavedTeamsAccountInput, createHostOrcaMcp } from './agent/orca-mcp.js';
import { admitDispatchedPluginEngineTarget, admitPluginEngineSession } from '../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { onProviderDisableChange, readModelDisableOverrides } from '../../desktop/src/main/maker-host/model-disable-store.js';
import { readProviderRunLocation } from '../../desktop/src/main/maker-host/provider-run-location-store.js';
import { listPluginEngineViews, listPluginEngineViewsForAdmission, onPluginEnginesChanged, refreshPluginEngineModelsForAdmission } from '../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { createHostOrca, type HostOrca } from './agent/orca.js';
import { createHostRemoteWorker } from './agent/orca-remote-worker.js';
import { bindOrcaTeamStoreOutput, getRemoteOrcaSession } from '../../desktop/src/main/localDb/orcaTeamStore.js';
import { createOrcaRemoteWorkerForwarder } from '../../desktop/src/main/maker-ipc/orcaRemoteWorkerBridge.js';
import { compactHostToolResults } from './agent/toolResultCompactionCore.js';
import { createHostAgentAuth } from './agent/auth-service.js';
import { startMemoryLog } from '../../desktop/src/main/process-monitor/memory-log.js';
import { startHostProcessPriority } from './agent/process-priority.js';
import { createLogger, getCurrentMainLogPath, getLogDir, getLogStreamHealth, initLogger, sealLogsForExit, setCcDebugTailingEnabled } from '../../desktop/src/main/logger.js';
import { readHostMainLogTail, readPluginRuntimeDiagnostics } from '../../desktop/src/main/diagnostics/hostDiagnosticsCore.js';
import { reapCodexToolTreesSync } from '../../desktop/src/main/codex-tool-tree-reaper.js';
import { SKILLHUB_LOCAL_STATE_CHANGED, SKILLHUB_PUBLISH_PROGRESS } from '@cindy/maker-shared/host-channel-contract';
import { REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { deriveSkillhubIdentityPolicy } from '../../desktop/src/shared/skillhubIdentityPolicy.js';
import { createSkillhubHostIpcRoute } from './skills/skillhub-ipc-route.js';
import { createSkillhubMarketFetcher } from './skills/skillhub-ipc-service.js';
import { createHostGoalDefaults, createHostGoalRuntime, startupResumeGoalPorts } from './agent/goal-runtime.js';
import { BUILTIN_API_KEY_SILENT_CHANNELS } from './ipc-bindings/builtin-api-key.js';
import { connectAssembledGitWatch, resumeAssembledGitWatches } from './assembly/git-github.js';
import { workerChangeOwner } from './agent/orcaWorkerIndex.js';
import { requiresNativeOwnerEvent } from './assembly/native-owner-events.js';
import { assembleProjectSearch } from './assembly/project-search.js';
import { wireHostRelayOwner } from './assembly/self-hosted-relay-owner-wiring.js';
import { assembleWindowTerminal } from './assembly/window-terminal.js';
import { createSkillhubPackageUpload } from './skills/skillhub-publication.js';
import { createHostIpcBindings } from './ipc-bindings/index.js';
import { createHostProfile } from './ipc-bindings/profile.js';
import { assembleDatabaseSizeWarning } from './assembly/database-size-warning.js';
import { assembleAtContext } from './assembly/maker-at-context.js';
import { hostAssemblySources } from './assembly/wiring/index.js';
import { createHostAssemblyContext } from './assembly/context.js';
import { createHostReplyScopes } from './assembly/manifest.js';
import { createProviderSettingsQueues } from './ipc-bindings/provider-custom.js';
import { migrateAssembledBotResources } from './assembly/bot-resources.js';
import { createHostCompanionCloudReadPort } from './ipc-bindings/companion-cloud.js';
import { assembleMakerMemorySettings } from './assembly/maker-memory-settings.js';
import { invokeHostLearnFromDevice, learnRuntimeFor } from './assembly/learn.js';
import { settingsObservationRuntimeFor } from './assembly/device-link-settings-observation-runtime.js';
import { createHostRemoteCompanionCreator } from './assembly/companion-profile.js';
import { createBotProfilesDeviceLinkBindings, createBotProfilesWebReads, createHostBotProfiles } from './ipc-bindings/bot-profiles.js';
import { createHostMemoryStatusReader } from './ipc-bindings/maker-memory.js';
import {
  readBoundPluginEngineReserveHold,
  readPluginEnginePoolSnapshot,
  readPluginEngineSessionAccountSnapshot,
} from '../../desktop/src/main/plugin-engine-accounts/runtime.js';
import { readInheritedAutoReservePercent, requireInheritedAutoReservePercent } from '../../desktop/src/main/device-link/providerShareReserveRuntime.js';
import { readHostSessionContextWindowRoute } from './ipc-bindings/maker-context-window.js';
import { readHostRemoteContextWindowCatalog } from './assembly/wiring/provider-directory.js';
import { createHostBotGroupOutboxRuntime } from './ipc-bindings/maker-bot-group-outbox-runtime.js';
import { sessionCanRead } from '../../desktop/src/main/cindy-media/ledger.js';
import { hostBlobStore } from './media-store.js';
import { readHostModelVisibility } from './ipc-bindings/model-visibility.js';
import { readImProjectionProviders as readImProviders } from './ipc-bindings/im-projection-providers.js';
import { createHostImDefaultSettingsPrepare } from './ipc-bindings/bot-im-settings.js';
import { getImOrchestrator } from '../../desktop/src/main/im/shared/orchestrator.js';
import { createHostMcpHarnessRefresher } from './ipc-bindings/maker-mcp.js';
import { projectHostAuthState } from './auth-state.js';
import { createHostModelAccess } from './agent/model-access.js';
import { createHostUsagePricing } from './agent/usage-pricing.ts';
import { createHostProviderPartyUsage } from './agent/provider-party-usage.js';
import { createHostUsageRecording } from './agent/usage-recording.ts';
import { createHostAnalyticsPreferenceNotifier, isHostProfileWriteBlocked, wireHostCompanyTokenReporting } from './assembly/company-token-reporting.ts';
import { MODEL_ACCESS_STATUS_CHANNEL } from '../../desktop/src/shared/modelAccess.js';
import { createProviderCatalog } from './agent/providers.mjs';
import { closeCliProxyBridge } from '../../desktop/src/main/maker-host/cli-proxy-bridge.js';
import { getActiveCatalog, getActiveCustomProviderConfigs, getXdGatewayModels, isXdGatewayPaymentRequiredRoute, markXdGatewayModelAccessUnknown, setXdGatewayModels } from '../../desktop/src/main/maker-host/active-catalog.js';
import { cindyAiAccountName } from '../../desktop/src/shared/cindyAiPresentation.js';
import { createHostAuxiliaryModels, hostOneshotCredentials } from './agent/auxiliary-models.js';
import {
  setClaudeBackgroundActivityBroadcaster,
  setClaudeBackgroundCommandWorkBroadcaster,
  setPluginEngineBackgroundWorkListener,
} from '../../desktop/src/main/maker-host/claude-session-background-activity.js';
import { buildModelsSyncRequest, parseModelsSyncPayload, withModelsSyncOverallDeadline } from '../../desktop/src/main/model-access/modelsSyncRefresh.js';
import { applyUsdCnyRate } from '../../desktop/src/shared/usdCnyRate.js';
import { createHostProviderConfig } from './agent/provider-config.js';
import { createProviderRouteResolver } from './agent/provider-credentials.mjs';
import { createHostHistoryReader, dismissHostErrorMessage, readHostHistoryView, readHostSessionActivityMeta, readHostWorkDetails, readMessagesList, readMessagesAroundClientId } from './agent/history.js';
import { requireString } from '../../desktop/src/main/utils/ipcValidate.js';
import { reportLoginCommandFailure, runLoginCommand } from './login-cli.mjs';
import { readOrCreateApiToken } from './api-token.mjs';
import { accountVaultKey, CindyAuthClient } from '@cindy/auth-client';
import { readAuthAccountVaultFromStore, listSavedAccountsFromVault } from '../../desktop/src/main/authAccountVaultCore.js';
import { hostAuthFetch } from './auth-fetch.mjs';
import type { Effort, McpProvider, PermissionMode, Session } from '@cindy/maker-core';
import { isBotToolsetProviderAvailable } from '../../desktop/src/main/maker-host/botToolsetAvailability.js';
import { codexWorkspaceIdFromTokens, readChatgptIdTokenClaims } from '../../desktop/src/main/maker-host/codex-auth-identity.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../desktop/src/shared/pluginEngines.js';
import { createRequire } from 'node:module';
import { createModelMarketEndpointReader, readAuthEndpoints } from './auth/endpoints.mjs';
import { HostCrossRegionPersonalAccountError, hostPackageRegion } from './auth/region-policy.js';
import { logoutHostSession } from './auth/logout.mjs';
import { listInstalledPlugins } from './plugins.mjs';
import { createHostGhostManager } from './plugins-installed.ts';
import { initializeHostPluginRemoteAuthorization } from './plugins/remote-authorization.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { createOfficialAuthorizationOpener } from './official-authorization.js';
import { resolveHostOfficialAccount } from './official-account-identity.js';
import { createPersistedInboxBinding, registerPersistedInboxBinding } from '../../desktop/src/main/hook-control/persistedInboxBinding.js';
import { dialogueWorkspaceRoots } from '../../desktop/src/main/dialogue-workspace-settings.js';
import { hostAppContext } from './plugins/app-context.js';
import { createHostPluginRuntime } from './plugins/runtime.js';
import { createHostPluginAccountPost } from './plugins/accountPost.js';
import { mountHostPluginEvents } from './assembly/plugin-events.js';
import { createHostPluginAutomationAccounts } from './assembly/plugin-automation-account.js';
import { createHostPluginOneshotTextPorts } from './assembly/plugin-oneshot-text.js';
import { createHostPluginCindyImagePorts } from './assembly/plugin-cindy-images.js';
import { createHostPluginCindyTextModelPorts } from './assembly/plugin-cindy-text-models.js';
import { createHostPluginCindySearchPorts } from './assembly/plugin-cindy-search.js';
import { createHostPluginCindyVideoPorts } from './assembly/plugin-cindy-videos.js';
import { createHostChromiumRuntime, type HostChromiumReadiness } from './plugins/chromium-readiness.js';
import { createHostPluginEngines } from './plugins/plugin-engines.js';
import { createHostBuiltinRemoteHosting } from './agent/remote-agent-builtin-hosting.js';
import { createHostPluginGateway } from './plugins/gateway.js';
import { createHostRemotePluginUi } from './plugins/remotePluginUiCore.js';
import { assertGhostComposerOwner, createHostGhostsIpcService } from './plugins/ghosts-ipc-service.js';
import { assertSavedRemotePluginTaskRouteUnchanged } from './agent/plugin-task-route.js';
import { isPluginTaskAgentDeviceId } from '../../desktop/src/shared/pluginTasks.js';
import { createHostAuxiliaryModelChain } from './agent/auxiliary-model-chain.js';
import { createHostPluginMarketFetcher, createHostPluginMarketReads } from './plugins/plugin-market-reads.js';
import { PluginMarketApi } from '../../desktop/src/main/plugin-market/api.js';
import { ServerApiError } from '../../desktop/src/main/serverApiClient.js';
import { getPluginHarnessRegistry } from '../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { pluginEngineModelsOf, pluginEngineSettingsOf } from '../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { isPluginEngineKind } from '../../desktop/src/shared/pluginEngines.js';
import type { createHostToolService } from './agent/host-tools.js';
import { createHostDiagnosticsCallbacks } from './agent/host-diagnostics.js';
import type { createHostConfirmations } from './host-confirmations.js';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { createHostMcpDuplicateChoices } from './agent/mcp-duplicate-choices.js';
import { toolAutoReviewAction } from '@cindy/maker-core';
import { GhostGrantConfirmBridge } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { getGhostCard, listGhostCardsBySession, listTaskPrCards } from '../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.js';
import { listActiveSessions, listRunningSessions } from './sessions.mjs';
import {
  readProfileSettings,
  writeAppearanceSettingsPatch,
  writeLayout,
} from './profile-settings.mjs';
import { applyAppShortcutChange } from './app-shortcuts-change.js';
import { applySidebarSettingsChange } from './sidebar-settings-change.js';
import { createHostByokCodexRefresher, createHostByokRuntime, type HostByokRuntime } from './agent/byok-runtime.js';
import { isExternalOrganizationByokUser } from '../../desktop/src/main/model-access/organizationManaged.js';
import { createCredentialStore } from './credentials/store.mjs';
import { adoptDesktopCredentialKey } from './credentials/desktop-key.js';
import { createHostServer } from './server.mjs';
import { createHostSshRuntime } from './ssh/runtime.js';
import { createHostIpcLogger } from './ipc-bindings/remote-ssh.js';
import { wireLlamaCppLifecycle } from './assembly/wiring/llama-cpp/lifecycle.js';
import { createPlatformClientBridge } from './platform/client-bridge.js';
import { createSnapshotProcess } from './snapshot-process.mjs';
import { configureGhostSnapshotProcess, stopGuardedGhostSnapshotWrites } from '../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.js';
import { createChatHandler } from './chat.mjs';
import { createOwnerBoundaryStop, runOwnerBoundary } from './agent/owner-boundary.ts';
import { createEventHub } from './events.mjs';
import { createTaskTagService } from '../../desktop/src/main/localDb/ipc/taskTagService.js';
import { executeConversationSearch } from '../../desktop/src/main/localDb/ipc/search.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../../desktop/src/main/device-link/broadcast-tap.js';
import { createInputQueue } from './agent/input-queue.mjs';
import { createHostScheduler } from './agent/scheduler.js';
import { hostPluginEventSources } from './agent/pluginEventSources.js';
import { bindHostScheduleChanged } from './agent/schedule-changed.js';
import { hostSchedulerWorkingDirectoryPorts } from './agent/working-directory.js';
import { createHostScheduleAgentLocation } from './agent/scheduler-agent-location.js';
import { createHostTaskAgentLocation } from './agent/agent-location.js';
import { sessionLeavingShare, type ShareTaskRoute, type ShareTaskSessionChange, type ShareTaskTurnScope } from './agent/shareTaskLeaseCore.js';
import { createHostSharedModelSource } from './assembly/shared-model-source.js';
import { createHostSharedModelGroupPort, withPlacesReturned } from './assembly/shared-model-tasks.js';
import { createHostSchedulerScriptBroker } from './agent/scheduler-script-broker.js';
import { createHostSessionActivity } from './agent/session-activity.ts';
import { readClaudeIdleMinutesFrom } from '../../desktop/src/main/maker-host/claudeIdleReleaseSettingsCore.js';
import { readHostCollaborationSettings } from '../../desktop/src/main/maker-host/collaborationSettingsCore.js';
import { createHostAgentHandoffPending } from './agent/handoff-pending.ts';
import { createHostTaskRuntimePlugins } from './agent/task-runtime-plugins.js';
import {
  setGhostToolApprovalResolver,
  setRemoteGhostToolApprovalResolver,
} from '../../desktop/src/main/maker-host/mcp-tool-approval-policy.js';
import { RemoteGhostCallTracker } from '../../desktop/src/main/cindy-brain/remoteGhostCallBase.js';
import { warmRuntimePluginSettings } from '../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import { bindHostSessionRuntimeHooks, createHostRuntimeSelection, hostRuntimeSelectionQueueHooks } from './agent/runtime-selection.ts';
import { getSessionPathAuthorizer, setSessionPathAuthorizer, type SessionPathAuthorizer } from '@cindy/mcps';
import { createHostBuiltinDocsProvider } from './assembly/builtin-docs.js';
import { createHostBuiltinSshProvider } from './assembly/builtin-ssh.js';
import { assertNoSshSessionReferences } from './assembly/ssh-local-references.js';
import { ensureHostSshManagement } from './assembly/wiring/remote-ssh.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { ContextRecoveryKind } from './agent/context-recovery.ts';
import { createHostContextRecoveryWiring } from './agent/context-recovery-wiring.ts';
import { lockSessionRoute } from './agent/session-route-lock.mjs';
import { listPiRuntimePaletteCommands, mergePiPackageCommands, shouldListPiPackageCommands } from '../../desktop/src/shared/piPackages.js';
import { createHostSessionUpdate, type SessionUpdateOptions } from './agent/session-update.ts';
import { createHostSessionMovePorts, createRecentWorkdirsChangedPush } from './agent/session-move.ts';
import { createHostTouchUserSend } from './agent/touch-user-send.ts';
import { setLiveCcSessionBridge } from '../../desktop/src/main/maker-host/claude-transcript-relocation.ts';
import { bindTaskRestoreRetention, createHostTaskRestore } from './agent/task-restore.ts';
import { bindHostUiText } from './ui-text.ts';
import { createHostGeneratedImages } from './agent/generated-images.ts';
import {
  drainGeneratedImageRecovery,
  reconcileGeneratedImageRecovery,
  recoverGeneratedImagesForHistory,
} from '../../desktop/src/main/cindy-media/generatedImageRecovery.js';
import { createShutdownDrainRegistry } from './agent/shutdownDrainCore.js';
import { bindHostProjectIconRuntime } from './project-icon.ts';
import { createUserInputEnqueue } from './agent/user-input.ts';
import { resolveSessionReferencesWithPorts } from '../../desktop/src/main/maker-ipc/sessionReferenceResolverCore.ts';
import { readSwitchOptionsAgentDeviceId, readSwitchOptionsConfirmedContextWindow } from '../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';
import { setSessionRouteLockImplementation, withSessionRouteLock } from '../../desktop/src/main/localDb/sessionRouteLock.ts';
import { configureBotCanonicalReplacementCoordinator } from '../../desktop/src/main/maker-ipc/botCanonicalReplacementCoordinator.js';
import { configureBotModelSelectionCoordinator, createBotModelSelectionCoordinator } from '../../desktop/src/main/maker-ipc/botModelSelectionCoordinator.js';
import { acquireSendToSessionLock, withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { createHostWorktreeLifecycle, type HostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { wireHelperSessionTools } from './assembly/helper-session-tools.js';
import { setSessionActivityProvisioningLookup, setSessionActivityTurnRunningLookup } from '../../desktop/src/main/maker-ipc/sessionActivityProjection.js';
import { createHandoffProvisioningService, type HandoffProvisioningService } from '../../desktop/src/main/worktree/handoffProvisioning.js';
import { shouldUseMultibox } from '../../desktop/src/main/worktree/multibox.js';
import { startMultiboxAutoUpdate, stopMultiboxAutoUpdate } from '../../desktop/src/main/worktree/multiboxAutoUpdate.js';
import { isWorktreeCreationQueueBusy } from '../../desktop/src/main/worktree/worktreeConcurrency.js';
import { promoteProjectQuery } from '../../desktop/src/main/hook-control/promoteProjectQuery.js';
import { prepareHandoffWorktree } from '../../desktop/src/main/maker-ipc/handoffWorktree.js';
import { hostHandoffSourceResolvers } from './agent/handoff-source-resolvers.js';
import { getForSession, getMultiboxEnvForWorkingDir, listAll, revParseCommit } from '../../desktop/src/main/worktree/WorktreeManager.js';
import { readRecycleRecord } from '../../desktop/src/main/worktree/recycleJournal.js';
import { shouldKeepSilentDispatchOpen, type QuietArchiveAttempt } from '../../desktop/src/main/scheduler-host/quietRunArchiveCore.js';
import { createHostQuietRunArchive } from './agent/scheduler-quiet-archive.js';
import { requireBuiltinAgentKind } from '../../desktop/src/main/maker-host/engineKind.ts';
import { createInteractionBroker } from './agent/interactions.mjs';
import { wireAsyncUserQuestions } from './assembly/async-user-questions.js';
import { createHostSchedulerScriptUsage } from './assembly/scheduler-script-usage.js';
import { hostChatAttachments } from './media-store.js';
import { messageToCamel, sessionToCamel } from '../../desktop/src/main/localDb/mapper.ts';
import { readHostSessionList, readHostSession } from './session-reads.js';
import { createHostMessageStore, createHostMessageRecovery, imClaimPersistence } from './message-store.js';
import { hostReviewPdf } from './assembly/review/pdf.js';
import { createHostAttachments } from './attachments.js';
import { createSubagentReadService } from '../../desktop/src/main/localDb/ipc/subagentReadService.js';
import { createHostPiSubagentControl } from './agent/pi-subagent-control.js';
import { registerPiUserDataMarkers, registerUserDataMarkers } from '../../desktop/src/main/process-monitor/agent-scan.js';
import { configureUserDataDir, configureAppDataDir, getAppDataDir, getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { botProfiles, botProfileVersions, messages as messageTable, sessions as sessionTable } from '../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { createGroupBotSettingsService } from '../../desktop/src/main/maker-ipc/groupBotSettingsStore.js';
import { listVisibleRegisteredProjectPaths, validateGroupProjectDir } from '../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import {
  extractGroupBotProfileFallback,
  groupBotModelRoute,
  groupBotModelRouteOverrideOf,
  type GroupBotSettingsEntry,
} from '../../desktop/src/shared/groupBotSettings.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected } from '../../desktop/src/main/model-groups/store.js';
import { botModelGroupPreviewOptions, isDeletedCustomRoute, modelGroupCandidateRoute } from '../../desktop/src/main/model-groups/botRoutes.js';
import { modelGroupsConfigForRemote } from '../../desktop/src/shared/modelGroups.js';
import { describeHostOutboundProxy, describeOutboundProxyLine, startHostSystemProxySettings, stopHostSystemProxySettings, useHostManualProxySettings } from './outbound-proxy.ts';
import { warmHostSystemCaInBackground } from './tls-system-ca.ts';
import { and, eq, isNull } from 'drizzle-orm';
import { projectHistoryView } from '@cindy/maker-shared/message-window';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, createHostProvisionalSessionCommit } from './agent/provisional-session-commit.js';
import { setBotSkillMigrationWriteAdmission } from '../../desktop/src/main/maker-ipc/botSkillMigrationAdmission.js';
import { createHostMessageTurn } from './assembly/maker-message-turn.js';
import { createHostSessionStop } from './assembly/maker-session-stop.js';
import { createHostAutoTitle } from './agent/auto-title.ts';
import { createHostTaskSummary } from './agent/task-summary.ts';
import { createHostModelGroups } from './agent/model-groups.ts';
import { installTaskTitleWriter } from '../../desktop/src/main/maker-ipc/createdTaskTitles.js';
import { initializeHostTelegramRuntime, type createHostTelegramRuntime } from './telegram-runtime.js';
import type { ImControlScope } from './im-control.js';
import { HOOK_CONTROL_EVENT } from '../../desktop/src/shared/hookControlIpc.js';
import { HOST_IM_STATUS_INVALIDATED } from '../../desktop/src/shared/imClientControl.js';
import { runTelegramCommand } from './telegram-cli.mjs';
import { runFeishuCommand } from './feishu-cli.mjs';
import { runDiscordCommand } from './discord-cli.mjs';
import { formatUnknownCommand } from './cli-help.ts';
import { runProvidersCommand } from './providers-cli.ts';
import { imAttachmentsRoot, removeImSessionAttachmentDirs } from '../../desktop/src/main/im/shared/inboundFileStaging.js';

const DEFAULT_VOICE_INPUT_SETTINGS = getDefaultVoiceInputSettings();
configureGhostSnapshotProcess(createSnapshotProcess);
const VALID_EFFORTS: Record<string, true> = {
  minimal: true, low: true, medium: true, high: true, xhigh: true, max: true, ultra: true, persistent: true,
};
const VALID_PERMISSION_MODES: Record<string, true> = {
  ask: true, default: true, acceptEdits: true, plan: true, auto: true, bypassPermissions: true,
};
function parseEffort(value: unknown): Effort | undefined {
  if (typeof value !== 'string' || VALID_EFFORTS[value] !== true) return undefined;
  return value as Effort;
}
function parsePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== 'string' || VALID_PERMISSION_MODES[value] !== true) return undefined;
  return value as PermissionMode;
}

const unattended = currentUnattended();
const command = process.argv[2];

async function parseRemoteCommand(command: string, rest: string[]): Promise<{ action: string; deviceId?: string; extra?: Record<string, string> }> {
  const fail = () => { throw new Error("Invalid remote command. Run 'cindy-host help remote' for usage."); };
  if (['status', 'enable', 'disable', 'revoke', 'agent-net-on', 'agent-net-off', 'rejoin'].includes(command)) return { action: command, deviceId: rest[0] };
  if (command === 'ssh-access') {
    const sub = rest[0] ?? 'status';
    return ['status', 'on', 'off', 'default'].includes(sub) ? { action: `ssh-access-${sub}` } : fail();
  }
  if (command === 'ssh-key' && rest[0] === 'add' && rest[1]) {
    const text = await readFile(rest[1], 'utf8').catch(() => { throw new Error(`Cannot read ${rest[1]}`); });
    if (text.length > 4096 || /PRIVATE KEY/.test(text)) throw new Error('Pass the public key (.pub) file, a single ssh-ed25519 line');
    return { action: 'ssh-key-add', extra: { publicKey: text, ...(rest[2] ? { label: rest.slice(2).join(' ') } : {}) } };
  }
  if (command === 'ssh-key' && rest[0] === 'remove' && rest[1]) return { action: 'ssh-key-remove', extra: { fingerprint: rest[1] } };
  return fail();
}

async function readStatusSkillProjectionBoundary(processStatus: { running: boolean | null; runtime?: { skillProjectionBoundary?: string } }) {
  if (processStatus.running) return processStatus.runtime?.skillProjectionBoundary ?? null;
  const dataDir = resolveHostDataDir();
  let owner = process.env.CINDY_HOST_OWNER?.trim() || null;
  if (!owner) {
    try {
      const store = await createCredentialStore({
        userDataDir: dataDir,
        keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
      });
      owner = readStoredActiveAccountFromVault(store)?.ownerId ?? null;
    } catch {
      owner = null;
    }
  }
  if (!owner) owner = discoverHostOwner(dataDir).ownerId;
  if (!owner) return null;
  configureUserDataDir(dataDir);
  return readSkillProjectionBoundaryStatus(owner);
}

const serving = command === undefined || command === 'serve';
const startProxy = () => startHostSystemProxySettings().catch((error: unknown) => {
  console.warn('[host] system proxy warmup failed:', error instanceof Error ? error.name : 'UnknownError');
});
let proxyWarmup = command === 'login' || command === 'pi' ? startProxy() : undefined;
if (serving) useHostManualProxySettings();
if (serving || proxyWarmup) {
  void warmHostSystemCaInBackground().catch((error: unknown) => {
    console.warn('[host] system CA warmup failed:', error instanceof Error ? error.name : 'UnknownError');
  });
}
if (command === 'providers') {
  process.exitCode = await runProvidersCommand(resolveHostDataDir(), process.argv.slice(3), {
    stdout: text => console.log(text),
    stderr: text => console.error(text),
  });
} else if (command === 'unattended' && unattended) {
  const status = await serviceStatus(unattended);
  console.log(JSON.stringify(status, null, 2));
  if (!status.ready) process.exitCode = 1;
} else if (command === 'open') {
  try {
    await openHostBrowser(resolveHostDataDir());
    console.log('Opened Cindy Host in your browser.');
  } catch (error) {
    console.error(`cindy-host open failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (command === 'status') {
  try {
    const login = await readAdoptedSessionState({
      userDataDir: resolveHostDataDir(),
      keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
    }).catch((error: unknown) => (isUndecryptableCredentialError(error)
      ? { authenticated: null, realm: null, signInUnreadable: true }
      : { authenticated: null, realm: null, credentialStoreUnavailable: true }));
    const processStatus = await readHostProcessStatus(resolveHostDataDir());
    const state = { ...login, ...processStatus,
      skillProjectionBoundary: await readStatusSkillProjectionBoundary(processStatus) };
    const json = process.argv.includes('--json');
    if (json) {
      console.log(JSON.stringify(state));
    } else {
      console.log(`authenticated: ${state.authenticated}`);
      console.log(`realm: ${state.realm ?? 'none'}`);
      console.log(`running: ${state.running === null ? 'unreachable' : state.running}`);
      if ('region' in state && state.region) console.log(`region: ${state.region}`);
      if (state.baseUrl) console.log(`address: ${state.baseUrl}`);
      if ('outboundProxy' in state && state.outboundProxy) console.log(`outbound proxy: ${describeOutboundProxyLine(state.outboundProxy)}`);
      if ('legacyPluginApprovals' in state) {
        const report = state.legacyPluginApprovals;
        console.log(`legacy plugins missing approval receipts: ${report ? report.count : 'unchecked'}`);
        for (const id of report?.installIds ?? []) console.log(`  ${id}`);
      }
      if ('pluginChromium' in state && state.pluginChromium)
        console.log(state.pluginChromium.available ? 'Chromium sandbox: ready' : state.pluginChromium.message);
      if (state.error) console.error(state.error);
      if (state.authenticated && (state.skillProjectionBoundary === 'missing-or-invalid' || state.skillProjectionBoundary === 'other-owner')) {
        console.log('Run cindy-host login again to finish setting up this account\'s Skills.');
      }
      if ('signInUnreadable' in login) console.error('Saved sign-in cannot be read. Your local data is intact; sign in again with Cindy or cindy-host login.');
      if ('credentialStoreUnavailable' in login) console.error('Credential store is unavailable; unlock it to inspect sign-in status.');
    }
  } catch (error) {
    console.error(`cindy-host status failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (command === 'pi') {
  try {
    await proxyWarmup;
    const dataDir = resolveHostDataDir();
    const cliPi = await resolveHarnessBinaryPath('pi', {
      userDataDir: dataDir,
      bundledCandidates: [bundledHarnessBinary('pi', hostRuntimeLayout().harnessRoot)],
    });
    const manager = createHostPiKernelManager(dataDir, { officialBaseUrl: process.env.XDT_CDN_BASE_URL, current: () => cliPi.binaryPath ?? undefined });
    const action = process.argv[3] ?? 'status';
    const json = process.argv.includes('--json');
    if (action === 'status') {
      const state = await manager.state();
      console.log(json ? JSON.stringify(state) : `current: ${state.currentVersion ?? 'not installed'}\nrestart required: ${state.restartRequired}`);
    } else if (action === 'check') {
      const state = await manager.check();
      console.log(JSON.stringify(state));
    } else if (action === 'install') {
      const sourceArg = process.argv.find(arg => arg.startsWith('--source='))?.slice('--source='.length);
      const versionArg = process.argv.find(arg => arg.startsWith('--version='))?.slice('--version='.length);
      if ((sourceArg !== 'official' && sourceArg !== 'upstream') || !versionArg || !/^\d+\.\d+\.\d+$/.test(versionArg))
        throw new Error('Usage: cindy-host pi install --source=official|upstream --version=<semver>');
      const version = await manager.install({ source: sourceArg, version: versionArg });
      console.log(json ? JSON.stringify({ version, restartRequired: true }) : `installed: ${version}\nrestart required: true`);
    } else throw new Error('Usage: cindy-host pi [status|check|install --source=official|upstream --version=<semver>]');
  } catch (error) {
    console.error(`cindy-host pi failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (command === 'migration-preflight') {
  try {
    process.exitCode = await runLegacyPluginMigrationPreflight(process.argv.slice(3));
  } catch (error) {
    console.error(`cindy-host migration-preflight failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (command === 'stop') {
  try {
    const replacementExit = await runReplacementStopCommand(process.argv.slice(3));
    if (replacementExit !== null) process.exitCode = replacementExit;
    else {
      const result = await requestHostStop(resolveHostDataDir());
      console.log(result.stopping ? 'Cindy Host is stopping.' : 'Cindy Host is not running.');
    }
  } catch (error) {
    console.error(`cindy-host stop failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
 } else if (command === 'remote') {
  try {
    const command = process.argv[3] ?? 'status';
    const { action, deviceId, extra } = await parseRemoteCommand(command, process.argv.slice(4));
    const result = await requestHostRemote(resolveHostDataDir(), action, deviceId, extra);
    console.log(JSON.stringify(result, null, 2));
    const rejoin = action === 'rejoin' || action === 'agent-net-on'
      ? (result as { rejoin?: { result?: unknown; hint?: unknown } }).rejoin : undefined;
    if (rejoin && typeof rejoin.hint === 'string') (rejoin.result === 'rejoined' ? console.log : console.error)(rejoin.hint);
    if (action === 'rejoin' && rejoin && rejoin.result !== 'rejoined') process.exitCode = 1;
  } catch (error) {
    console.error(`cindy-host remote failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (command === 'telegram') {
  try {
    const result = await runTelegramCommand(resolveHostDataDir(), process.argv.slice(3));
    if (result !== null) console.log(JSON.stringify(result, null, 2));
    if (result?.saveErrorStatus || result?.saveTimedOut || result?.status?.kind === 'error') process.exitCode = 1;
  } catch (error) {
    console.error(`Telegram: ${error instanceof Error ? error.message : 'Command failed'}`);
    process.exitCode = 1;
  }
} else if (command === 'feishu') {
  try {
    const result = await runFeishuCommand(resolveHostDataDir(), process.argv.slice(3));
    if (result !== null) console.log(JSON.stringify(result, null, 2));
    if (result?.status?.kind === 'error') process.exitCode = 1;
  } catch (error) {
    console.error(formatImCliFailure(error, process.argv[3] === 'official'
      ? 'Official Feishu command failed. Query local status before retrying.'
      : 'Feishu command failed. Check local Host status and try again.'));
    process.exitCode = 1;
  }
} else if (command === 'discord') {
  try {
    const result = await runDiscordCommand(resolveHostDataDir(), process.argv.slice(3));
    if (result !== null) console.log(JSON.stringify(result, null, 2));
    if (result?.saveErrorStatus || result?.status?.kind === 'error' ||
      (process.argv[3] === 'connect' && result?.status?.kind !== 'connected')) process.exitCode = 1;
  } catch (error) {
    console.error(formatImCliFailure(error, process.argv[3] === 'official'
      ? 'Official Discord command failed. Use an interactive terminal for connect and run discord official list to check status.'
      : 'Discord command failed. Verify the command and check the local Host status.'));
    process.exitCode = 1;
  }
} else if (command === 'login') {
  try {
    await proxyWarmup;
    if (unattended) await assertUnattendedDesktopIdle(unattended);
    await runLoginCommand(process.argv.slice(3));
  } catch (error) {
    process.exitCode = reportLoginCommandFailure(error);
  }
} else if (command !== undefined && command !== 'serve') {
  console.error(formatUnknownCommand(command));
  process.exitCode = 2;
} else {
const PORT = Number(process.env.CINDY_HOST_PORT ?? '3456');
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error('CINDY_HOST_PORT must be a valid port');
const servicePath = restoreServicePath();
const profileDir = resolveHostDataDir();
configureUserDataDir(profileDir);
if (unattended) await assertUnattendedDesktopIdle(unattended);
if (unattended && !(await readAdoptedSessionState({ userDataDir: profileDir })).authenticated)
  throw new Error('Sign in to the unattended Host before enabling the service. See cindy-host help unattended.');
registerUserDataMarkers(profileDir);
registerPiUserDataMarkers(profileDir);
configureAppDataDir(resolveHostAppDataDir());
configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
refuseSkillProjectionOwnerCommit();
bindHostUiText();
bindHostProjectIconRuntime();
configureWindowsDirectoryPin(hostRuntimeLayout().directoryPinBinary);
configureWindowsAtomicRename({
  packagedBinary: hostRuntimeLayout().atomicRenameBinary ?? undefined,
  sourceFile: hostRuntimeLayout().atomicRenameSource ?? undefined,
  cacheDir: path.join(profileDir, 'windows-atomic-rename'),
});
const managedPhase = process.argv.some(arg => arg.startsWith('--managed-handover='))
  ? await (await import('../../desktop/src/main/profileHandoverLauncher.js')).managedServe(hostRuntimeLayout(),
    resolveHostAppDataDir(), resolveHostRegion(), profileDir, (await import('./agent/retirement-coordinator.js')).localWriterBoot,
    key => adoptDesktopCredentialKey(profileDir, key), async (profile, hostOwned) =>
      (await import('./agent/profileCheckCore.js')).checkSharedProfile(profile, hostOwned))
  : undefined;
const cutoverStartup = managedPhase && process.platform === 'win32'
  ? await captureCutoverStartup(profileDir, true, { enabled: true })
  : await captureCutoverStartup(profileDir, process.argv.includes('--handover-to-host'));
const maintenanceBootstrap = await bootWorkspaceMaintenanceSupervision();
mkdirSync(profileDir, { recursive: true, mode: 0o700 });
const serviceLease = acquireHostServiceLease(profileDir);
if (!serviceLease.held) throw new Error(`Cindy Host profile is busy (${serviceLease.reason}). Use status or stop for this profile.`);
const runtime: RuntimeState = { state: 'uninitialized', owner: null, storage: 'unopened' };
let queueHeldForDesktop: (() => boolean) | undefined;
let cutoverSignal: AbortSignal | undefined;
const isHostProfileHeldSync = (): boolean =>
  cutoverSignal?.aborted === true || queueHeldForDesktop?.() === true || (runtime.state === 'blocked' && runtime.coexistence?.state === 'desktop-running');
const profileOccupancy = await startHostProfileCutover(profileDir, cutoverStartup,
  process.env.CINDY_HOST_DRIZZLE_DIR?.trim() || hostRuntimeLayout().drizzleDir, isHostProfileHeldSync, serviceLease.release, unattended ? serviceLease : undefined).catch((error: unknown) => {
    const exitCode = managedCutoverExitCode(managedPhase, error);
    if (exitCode !== undefined) {
      if (exitCode === 75) {
        try {
          recordManagedCutoverRestart(resolveHostAppDataDir(), resolveHostRegion(), profileDir, managedPhase, error);
        } catch {}
      }
      process.exit(exitCode);
    }
    throw error;
  });
const runtimeAdmission = profileOccupancy.runtimeAdmission;
if (managedPhase === 'preflight') {
  profileOccupancy.release();
  serviceLease.release();
  process.exit(1);
}
cutoverSignal = profileOccupancy.signal;
proxyWarmup = startProxy();
const hostDeviceIdentity = createHostAdoptedDeviceIdentity({
  admission: profileOccupancy.admission,
  cutoverSignal,
  isProfileHeldSync: isHostProfileHeldSync,
  profileDir: resolveHostDataDir,
  syncDeviceLinkRegistration: () => deviceLink?.syncRegistrationState(),
});
initLogger({ userDataDir: profileDir, isPackaged: true, logDir: path.join(profileDir, 'logs') });
setCcDebugTailingEnabled(process.env.XDT_CC_DEBUG_NET === '1');
const instanceId = maintenanceBootstrap.instanceId;
let closeCutoverSocket: (() => void) | undefined;
let removeEndpoint: (() => void) | undefined;
const releaseService = () => {
  try { closeCutoverSocket?.(); removeEndpoint?.(); }
  finally { try { profileOccupancy.release(); } finally { serviceLease.release(); } }
};
process.once('exit', releaseService);
const layout = hostRuntimeLayout();
const macLoginSessionPromise = layout.packaged && managedPhase ? readMacLoginSessionId() : Promise.resolve(null);
const pluginChromium = createHostChromiumRuntime(layout);
let chromiumReadiness: HostChromiumReadiness | undefined;

interface RuntimeState {
  state: 'uninitialized' | 'awaiting-guest-adoption' | 'ready' | 'error' | 'blocked';
  owner: string | null;
  storage: 'unopened' | 'ready' | 'error';
  agents?: string[];
  agentLane?: string;
  detail?: string;
  coexistence?: { state: CoexistenceState['state'] | 'waiting-for-turns'; desktops: number[] };
  unavailable?: HostStartFailureReason | null;
  unavailableMultipleAccounts?: boolean;
}

const observeSkillProjectionBoundary = createSkillProjectionBoundaryObserver(createLogger('host-skill-projection'));
const sharedGlobalSkills = createHostSharedGlobalSkills({
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  bundledSystemSkillsRoot: () => hostRuntimeLayout().systemSkillsDir,
});

const harnessBinaries = createHostHarnessBinaries({
  userDataDir: () => resolveHostDataDir(),
  harnessRoot: () => layout.harnessRoot,
  onUnavailable: (kind, error) => hostLog.warn('harness binary unavailable', { kind, error }),
});

function tryLaunchHarnessPath(kind: 'claude-code' | 'codex'): string | null {
  try {
    return harnessBinaries.launchPath(kind);
  } catch {
    return null;
  }
}

function warnIfNoAgentBinaries(binaries: Record<string, string | boolean | null>) {
  if (Object.values(binaries).some(Boolean)) return;
  hostLog.warn('No Agent engines are available. Install an engine and restart Cindy.', { missing: Object.keys(binaries) });
}

const profileInUseMessage = () => `${HOST_PROFILE_IN_USE_BY_DESKTOP}: ${
  createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t('logic.errors.hostProfileInUseByDesktop')}`;
const profileInUseAtStartMessage = () => createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale])
  .t('logic.errors.hostProfileInUseByDesktopAtStart');
let coexistenceMonitor: CoexistenceMonitor | null = null;
const profileHolds = createProfileHoldNotifier();
let resumeGeneratedImageRecovery: () => Promise<void>;
let telegramPausing: Promise<void> | null = null;
const profileWritableListeners = new Set<() => void>();
const notifyProfileWritable = () => { for (const listener of profileWritableListeners) listener(); };

async function startProfileCoexistence(dataDir: string, scan: () => Promise<number[]>): Promise<void> {
  coexistenceMonitor?.stop();
  const monitor = createHostProfileCoexistenceMonitor({
    scan, registryDir: path.join(dataDir, '.dev-instances'), log: hostLog,
    message: profileInUseMessage(), isCurrent: () => coexistenceMonitor === monitor,
    holdHandoff: transition => withNativeSkillHandoff(transition, 'profile'),
    input: createHostProfileHoldInput({
      queue: { isHeldForDesktop: () => inputQueue.isHeldForDesktop(), releaseDesktopHold: () => inputQueue.releaseDesktopHold() },
      hold: message => {
        if (holdHostCompanionProfile({ holdForDesktop: inputQueue.holdForDesktop, isHeldForDesktop: inputQueue.isHeldForDesktop },
          message, () => {
            byokProjection?.notifyWriteAuthorityLost();
            groupEntry?.stopExecution();
            companionAssembly?.hold();
            hostPeerInbox?.release();
          })) {
          hostWorktreeProvisioning?.onOwnerChanged();
          void hostLearn.retire();
        }
      },
      holds: profileHolds,
      afterHold() {
        hostAvailabilityRevocation?.pause();
        hostDeviceIdentity.syncIfAdopted();
        telegramPausing ??= telegram?.pause()
          .catch(() => hostLog.warn('Telegram shutdown during profile hold failed'))
          .finally(() => { telegramPausing = null; }) ?? null;
      },
      async mayRelease() {
        await telegramPausing;
        return !agentGraph?.piPackages.store.hasActiveMutation();
      },
    }),
    reconcileWorktreesAfterRelease: () => hostWorktreeProvisioning?.reconcileForCurrentOwner(),
    getPlugins: () => plugins, refreshPlugins: () => pluginGateway?.refresh(),
    setState: state => { runtime.coexistence = state; },
    onInputReleased() {
      resumeAssembledGitWatches(hostAssemblyContext);
      hostLearn.recover();
      publishMemorySettingsChanged();
      void agentGraph?.refreshNativeMemoryAfterHold().catch(error => hostLog.warn('native memory reapply postponed', { error }));
      refreshCompanionRuntime?.();
      resumeCompanionInvitations();
      usageRecording.onProfileReleased();
      recoverNativeSkillUninstalls?.(getActiveDataOwnerPushStamp(), instanceId).catch(reportSkillRecoveryError);
      modelAccess?.resumeAfterProfileHold();
      byokProjection?.resumeAfterProfileHold();
      recoverSkillInstalls?.(getActiveDataOwnerPushStamp()).catch(reportSkillRecoveryError);
      notifyProfileWritable();
      hostPeerInbox?.noteChanged();
      void migrateAssembledBotResources(hostAssemblyContext).catch(reportSkillRecoveryError);
      void flushPendingDefaultClaudeInvalidation?.();
      void flushPendingDefaultXaiInvalidation?.();
      void resumeGeneratedImageRecovery();
      void telegram?.start();
      if (!telegram) flushScheduleNotifications();
      void orca?.restoreReportQueues();
      startupResume.resumeAfterHold();
      hostDeviceIdentity.syncIfAdopted();
      hostAvailabilityRevocation?.trigger();
      void peerCollabRecovery.runIfReady('release');
      hostLog.info('the desktop left this profile; sends are accepted again');
    },
  });
  coexistenceMonitor = monitor;
  runtime.coexistence = { state: 'clear', desktops: [] };
  monitor.start();
  await monitor.scanNow();
}

type HostAccountRead = AccountUser & { readonly authEpoch: number; readonly sequence: number };

function readTrackedAccountUser(
  realm: 'cn' | 'global',
  endpoints: ReturnType<typeof readAuthEndpoints>,
  expectedOwner: string | null,
  epoch: number,
  signal: AbortSignal,
  inFlightSignal: AbortSignal,
): Promise<HostAccountRead | null> {
  return readHostAccountUser({
    realm, epoch, baseUrl: endpoints.authApiBaseUrl, expectedOwner, profile: resolveHostDataDir, packageRegion: hostPackageRegion,
    adoptedDesktopIdentity: () => hostDeviceIdentity.isAdoptedDesktopProfile,
    assertWritable: hostDeviceIdentity.assertAdoptedWritable,
    stale: () => authClosed || epoch !== authRefreshEpoch,
    dispatchProfile: () => hostProfile.dispatchProjection(),
    clearAccount: () => { account = { authenticated: false, realm: null }; },
    mismatch: () => new HostAccountMismatchError(),
    setToken(token) {
      currentSessionToken = token;
      if (process.platform === 'linux' && endpoints.modelAccessApiBaseUrl) startCloudGuestCommands();
    },
    setDevice(id, canRegister) {
      currentDeviceId = id;
      hostDeviceIdentity.setResolvedDevice(canRegister);
    },
    signal,
    inFlightSignal,
    fetch: hostAuthFetch,
  });
}

async function resolveAccountUser(
  expectedOwner: string | null = runtime.owner,
  epoch = authRefreshEpoch,
): Promise<HostAccountRead | null> {
  if (shuttingDown || authClosed || epoch !== authRefreshEpoch) return null;
  const realm = (account.realm ?? resolveHostRegion()) as 'cn' | 'global';
  const endpoints = readAuthEndpoints(realm);
  return authRefreshControl.track(({ signal, inFlightSignal }) =>
    readTrackedAccountUser(realm, endpoints, expectedOwner, epoch, signal, inFlightSignal));
}

function adoptAuthenticatedAccount(
  user: AccountUser, sequence: number, realm: typeof account.realm, source: 'auth' | 'session',
): boolean {
  return hostProfile.adoptProjection(user, sequence, profile => {
    const previous = accountUser;
    const shown = profile ?? (previous?.id === user.id ? previous : user);
    accountUser = { ...user, name: shown.name, avatar: shown.avatar };
    account = { authenticated: true, realm };
    refreshByokOwner();
  }, source);
}

function adoptAccountRead({ authEpoch: epoch, sequence, ...user }: HostAccountRead, realm: typeof account.realm): boolean {
  if (authClosed || epoch !== authRefreshEpoch) return false;
  return adoptAuthenticatedAccount(user, sequence, realm, 'auth');
}

let accountUser: AccountUser | null = null;

let currentSessionToken: string | null = null;
let currentDeviceId: string | null = null;
let deviceLink: ReturnType<typeof createHostDeviceLink> | null = null;
const hasSharedExecution = () => deviceLink?.hasSharedExecution() ?? false;
const accountLeave = createAccountLeaveGuard(activeOwnerScopeKey, hasSharedExecution, () => loginFlow.epoch());

function releaseSharedWorkspace(id: string) {
  if (isAppSessionBoundaryPending()) return;
  void releaseDeviceShareBinding(ownerScopedUserDataPath(), id, async (shareId, command) =>
    deviceLink?.invokeDeviceShare(shareId, command), deleteProjectAlias).catch(() => hostLog.warn('Shared workspace cleanup unavailable'));
}
const hostRemoteAttachments = createHostRemoteAttachmentAssembly({
  captureRemoteControllerAccess: peer => deviceLink?.captureControllerWriteAccess(peer) ?? null,
});
let remoteDaemonBridge: AttachedHostRemoteDaemonBridge | null = null;
const publishRemoteDesktop = (permissionsNeeded = false) => {
  if (hostRemoteDesktop) eventHub.publish({ type: 'plugin_push', channel: REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL,
    payload: { ...hostRemoteDesktop.state(), permissionsNeeded }, ownerStamp: getActiveDataOwnerPushStamp() });
};
const hostRemoteDesktop = assembleHostRemoteDesktop({
  instanceId, profileDir, appDataDir: resolveHostAppDataDir(), region: resolveHostRegion(),
  release: { packaged: layout.packaged, version: layout.version, root: path.resolve(layout.configDir, '../..') },
  adopted: !!profileOccupancy.admission, unattended: !!unattended,
  get held() { return isHostProfileHeldSync(); },
  get settled() { return startupSettled; },
  get signedIn() { return account.authenticated && !authClosed && hostDeviceIdentity.isRemoteIdentityReady() ? this.leaving : null; },
  get leaving() {
    return accountUser && currentDeviceId && currentSessionToken
      ? { userId: accountUser.id, deviceId: currentDeviceId, token: currentSessionToken, realm: account.realm === 'cn' ? 'cn' as const : 'global' as const } : null;
  },
  get platformClient() { return platformClient; },
  request: (route, options) => serverApi(route, options),
  fetch: (url, init) => hostOutbound.outboundFetch(url, init),
  activityChanged: () => publishRemoteDesktop(),
  permissionsNeeded: () => publishRemoteDesktop(true),
});
const edgeRetirement = createHostEdgeRetirement(profileDir, message => hostLog.warn(message));
let daemonEpoch = 0;
let daemonOwner: string | null = null;
let attachingDaemon: { epoch: number; restarting: AttachedHostRemoteDaemonBridge | null } | null = null;

let retiringDaemon: ReturnType<typeof edgeRetirement.retire> | undefined;
async function retireRemoteDaemon(reason: 'logout' | 'account-switch' | 'user') {
  maintenanceLifecycle.onBoundary();
  const desktopRevoked = reason !== 'user' && startupSettled ? hostRemoteDesktop?.revoke() : undefined;
  daemonEpoch++;
  const bridge = remoteDaemonBridge;
  remoteDaemonBridge = null;
  daemonOwner = null;
  if (desktopRevoked) await desktopRevoked;
  if (!bridge) return retiringDaemon;
  retiringDaemon = edgeRetirement.retire(bridge, reason);
  try { return await retiringDaemon; } finally { retiringDaemon = undefined; }
}

async function syncHostRemoteDaemonEdgeConfig(): Promise<void> {
  const bridge = remoteDaemonBridge;
  const link = deviceLink;
  const owner = activeOwner;
  const deviceId = currentDeviceId;
  const isCurrent = () => bridge?.client.isConnected === true && bridge === remoteDaemonBridge &&
    link === deviceLink && owner === activeOwner && owner === daemonOwner && deviceId === currentDeviceId &&
    !shuttingDown && !authClosed && !isAppSessionBoundaryPending() && account.authenticated && hostDeviceIdentity.isRemoteIdentityReady();
  if (!link || !isCurrent()) return;
  const config = await link.buildRemoteDaemonEdgeConfig().catch(() => null);
  if (config && isCurrent()) {
    bridge?.syncEdgeConfig(config);
  }
}

async function maybeAttachHostRemoteDaemon(restartingBridge: AttachedHostRemoteDaemonBridge | null = null): Promise<void> {
  if (unattended || !isHostRemoteDaemonOptIn() || !deviceLink) return;
  const activeDeviceLink = deviceLink;
  const epoch = daemonEpoch;
  const ownerAtAttach = activeOwner;
  const live = () => !retiringDaemon && epoch === daemonEpoch && activeOwner === ownerAtAttach && !authClosed &&
    !shuttingDown && !isAppSessionBoundaryPending() && deviceLink === activeDeviceLink;
  const isCurrent = () => live() &&
    remoteDaemonBridge === restartingBridge;
  if (!isCurrent() || (attachingDaemon?.epoch === epoch && attachingDaemon.restarting === restartingBridge)) return;
  const attempt = { epoch, restarting: restartingBridge };
  attachingDaemon = attempt;
  maintenanceLifecycle.onBoundary();
  try {
    let attached: AttachedHostRemoteDaemonBridge | null = null;
    attached = await attachHostToRemoteDaemon({
      hostVersion: layout.version,
      capabilities: activeDeviceLink.sameAccountCapabilities(),
      ...(restartingBridge ? { restart: { previousInstanceId: restartingBridge.instanceId, isCurrent } } : {}),
      onInvoke: async (src, channel, args) => {
        if (!attached || remoteDaemonBridge !== attached || !live()) throw new Error('DAEMON_OWNER_UNAVAILABLE');
        return activeDeviceLink.dispatchDaemonBusinessInvoke(src, channel, args);
      },
      onInboundLinkAccepted: (link) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.handleDaemonInboundLinkAccepted(link);
        }
      },
      onInboundLinkClosed: (event) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.handleDaemonInboundLinkClosed(event);
        }
      },
      onPeerPresence: (snapshot) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.handleDaemonPeerPresence(snapshot);
        }
      },
      onRemotePush: (event) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.handleDaemonRemotePush(event);
        }
      },
      onRemoteLinkClose: (event) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.handleDaemonRemoteLinkClose(event);
        }
      },
      loadDesktopVideoIce: async (peerDeviceId) => {
        const owner = activeOwner;
        const realm = (account.realm ?? resolveHostRegion()) as 'cn' | 'global';
        const baseUrl = readAuthEndpoints(realm).deviceLinkApiBaseUrl;
        const isAttached = () => attached !== null && remoteDaemonBridge === attached &&
          live() && owner === activeOwner && account.authenticated;
        if (!baseUrl || !isAttached()) return { kind: 'stun' };
        const ice = await resolveDesktopVideoIceConfig(() => serverApi(
          peerDeviceId.startsWith('web:') ? REMOTE_DESKTOP_ICE_CONFIG_PATH : remoteDesktopVideoIcePath(peerDeviceId),
          { baseUrl, timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS, cache: 'no-store', redactErrorDetails: true },
        ));
        return isAttached() ? ice : { kind: 'stun' };
      },
      onEdgeStateChanged: (edge) => {
        if (attached && remoteDaemonBridge === attached && live()) {
          activeDeviceLink.setDaemonEdgeStatus({ connected: edge.connected, issue: edge.issue });
        }
      },
      onDisconnected: (reason) => {
        if (!attached || remoteDaemonBridge !== attached || deviceLink !== activeDeviceLink) return;
        activeDeviceLink.setDaemonEdgeStatus({ connected: false, issue: null });
        if (reason === 'daemon-shutdown') {
          void maybeAttachHostRemoteDaemon(attached);
        } else {
          remoteDaemonBridge = null;
          activeDeviceLink.setDelegatedToDaemon(reason === REMOTE_DAEMON_UPSTREAM_SUPERSEDED, null, null);
        }
      },
    });
    if (!isCurrent()) {
      attached?.dispose();
      return;
    }
    if (!attached) {
      if (restartingBridge) {
        remoteDaemonBridge = null;
        activeDeviceLink.setDelegatedToDaemon(false, null, null);
      }
      return;
    }
    if (!await edgeRetirement.reconcile(attached, isCurrent) || !isCurrent() || !attached.client.isConnected) {
      attached.dispose();
      if (isCurrent()) {
        remoteDaemonBridge = null;
        activeDeviceLink.setDelegatedToDaemon(true, null, null);
        activeDeviceLink.setDaemonEdgeStatus({ connected: false, issue: 'revocation-unresolved' });
      }
      return;
    }
    daemonOwner = ownerAtAttach;
    remoteDaemonBridge = attached;
    const currentBridge = attached;
    const edge = attached.client.currentEdgeState;
    if (edge) activeDeviceLink.setDaemonEdgeStatus({ connected: edge.connected, issue: edge.issue });
    activeDeviceLink.setDelegatedToDaemon(
      true,
      (patch) => { if (live() && remoteDaemonBridge === currentBridge) currentBridge.syncSettings(patch); },
      {
        isOnline: () =>
          live() && remoteDaemonBridge === currentBridge &&
          currentBridge.client.isConnected &&
          currentBridge.client.currentEdgeState?.connected === true,
        getConnectionEpoch: () => currentBridge.client.currentConnectionEpoch,
        getPeerLinkGeneration: (peer) => currentBridge.client.getInboundLinkGeneration(peer),
        sendPush: (dst, channel, payload, guard, ownerStamp) =>
          currentBridge.sendPush(dst, channel, payload, guard, ownerStamp),
        openOutboundLink: (targetDeviceId, payload, timeoutMs, openOptions) =>
          currentBridge.openOutboundLink(targetDeviceId, payload, timeoutMs, openOptions),
        invokeOutbound: (targetDeviceId, payload, timeoutMs, invokeOptions) =>
          currentBridge.invokeOutbound(targetDeviceId, payload, timeoutMs, invokeOptions),
        currentPresenceSnapshots: () => currentBridge.currentPresenceSnapshots(),
      },
    );
    for (const link of currentBridge.client.currentInboundLinks) {
      activeDeviceLink.handleDaemonInboundLinkAccepted(link);
    }
    if (attachingDaemon === attempt) attachingDaemon = null;
    await syncHostRemoteDaemonEdgeConfig();
  } finally {
    if (attachingDaemon === attempt) attachingDaemon = null;
  }
}
let telegram: Awaited<ReturnType<typeof createHostTelegramRuntime>> | null = null;
registerPersistedInboxBinding(createPersistedInboxBinding(() => {
  if (!getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()) return null;
  const scope = telegram?.officialInboxScope();
  return scope && scope.root === ownerScopedUserDataPath() ? scope : null;
}, dialogueWorkspaceRoots, createLogger('host-inbox')));
let companionAssembly: ReturnType<typeof createHostCompanionAssembly> | null = null;
let ownerCredentials: Awaited<ReturnType<typeof createCredentialStore>> | null = null;
let groupEntry: ReturnType<typeof createHostGroupEntry> | null = null;
let groupTaskHandoff: ReturnType<typeof createHostSessionHandoff> | null = null;
let refreshCompanionRuntime: ((authChanged?: boolean) => void) | undefined;
let unsubscribeCompanionAuth: (() => void) | undefined;
function stopCompanionRuntime() {
  groupEntry?.stopExecution();
  companionAssembly?.stop();
}

let activeOwner: string | null = null;
let closeStorage: (() => Promise<void>) | null = null;
let sessionStorage: OwnerSessionStorage | null = null;
let runtimeLease: HostRuntimeLease | null = null;
let refreshTimer: NodeJS.Timeout | null = null;

let authClosed = false;
let logoutInFlight = false;
let authRefreshFlight: Promise<boolean> | null = null;
let authRefreshEpoch = 0;
const authRefreshControl = createAuthRefreshAbortControl({
  isClosed: () => shuttingDown || authClosed,
});
const authRefreshBackoff = new AuthRefreshBackoff();
async function refreshAuthSession(options?: { serverRejectedToken?: boolean }): Promise<boolean> {
  if (authClosed || getActiveAppSession().mode === 'local') return false;
  const epoch = authRefreshEpoch;
  if (options?.serverRejectedToken && authRefreshBackoff.serverRejectedToken(epoch))
    armAuthRefreshTimer(epoch, authRefreshBackoff.runtimeRemaining(epoch));
  if (authRefreshFlight) return authRefreshFlight;
  if (authRefreshBackoff.runtimeRemaining(epoch) > 0) return false;
  clearAuthRefreshTimer();
  authRefreshBackoff.startRuntimeAttempt(epoch);
  authRefreshFlight = performAuthRefresh().finally(() => { authRefreshFlight = null; });
  return authRefreshFlight;
}
function clearAuthRefreshTimer(): void {
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
}
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DUE_ACCESS_TOKEN_RENEWAL_DELAY_MS = 60_000;
function scheduleAuthRefresh(epoch = authRefreshEpoch): void {
  if (authClosed || epoch !== authRefreshEpoch) return;
  authRefreshBackoff.clear();
  clearAuthRefreshTimer();
  if (!currentSessionToken) return;
  let delay: number;
  try { delay = accessTokenRefreshDelayMs(currentSessionToken, Date.now()); } catch { return; }
  if (!Number.isFinite(delay)) return;
  armAuthRefreshTimer(epoch, delay > 0 ? delay : DUE_ACCESS_TOKEN_RENEWAL_DELAY_MS);
}
function deferAuthRefresh(epoch: number, error: unknown): void {
  if (authClosed || epoch !== authRefreshEpoch) return;
  const deferred = error instanceof HostRefreshDeferredError ? error : null;
  const delay = authRefreshBackoff.defer(epoch, deferred?.retryAt, deferred?.networkFailure ?? false);
  armAuthRefreshTimer(epoch, delay);
}
function armAuthRefreshTimer(epoch: number, delay: number): void {
  clearAuthRefreshTimer();
  const due = Date.now() + delay;
  const fire = () => {
    refreshTimer = null;
    if (authClosed || epoch !== authRefreshEpoch) return;
    const remaining = Math.max(due - Date.now(), authRefreshBackoff.runtimeRemaining(epoch));
    if (remaining > 0) { refreshTimer = setTimeout(fire, Math.min(remaining, MAX_TIMER_DELAY_MS)); refreshTimer.unref(); return; }
    void refreshAuthSession();
  };
  refreshTimer = setTimeout(fire, Math.min(delay, MAX_TIMER_DELAY_MS));
  refreshTimer.unref();
}
async function performAuthRefresh(): Promise<boolean> {
  if (authClosed || getActiveAppSession().mode === 'local') return false;
  const epoch = authRefreshEpoch;
  try {
    const user = await resolveAccountUser(runtime.owner, epoch);
    if (authClosed || epoch !== authRefreshEpoch || getActiveAppSession().mode === 'local') return false;
    if (user) {
      if (adoptAccountRead(user, account.realm ?? resolveHostRegion())) {
        eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
      }
      scheduleAuthRefresh(epoch);
      void syncHostRemoteDaemonEdgeConfig();
      return true;
    }
    deferAuthRefresh(epoch, null);
    return false;
  } catch (error) {
    if (error instanceof HostRefreshCommitError) {
      console.warn('[host] auth refresh token write failed:', error.message);
      if (shuttingDown) throw error;
    }
    if (authClosed || epoch !== authRefreshEpoch || getActiveAppSession().mode === 'local') return false;
    if (isDefinitiveRefreshError(error) || error instanceof HostSessionMissingError || error instanceof HostCrossRegionPersonalAccountError) {
      void invalidateHostSession('account-unavailable').catch(error => {
        console.warn('[host] expired-account cleanup failed:', error instanceof Error ? error.message : 'cleanup failed');
      });
    } else deferAuthRefresh(epoch, error);
    console.warn('[host] auth refresh failed:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

let invalidation: Promise<void> | null = null;
let deletionFlight: ReturnType<typeof createAccountDeletionRetirement> | undefined;
function invalidateHostSession(_reason: string): Promise<void> {
  if (invalidation) return invalidation;
  const deleted = deletionFlight?.committed === true;
  if (!deleted && authClosed) return Promise.resolve();
  const targetEpoch = authRefreshEpoch;
  const targetGeneration = getActiveAppSession().generation;
  const targetActive = () => (deleted
    ? deletionFlight?.committed === true
    : !authClosed && authRefreshEpoch === targetEpoch)
    && getActiveAppSession().generation === targetGeneration;
  let release = () => {};
  let applied = false;
  let ran = false;
  const finishInvalidation = () => {
    if (!applied) return;
    applied = false;
    if (!deleted) commitVolatileAppSession('signed-out', null, true);
    release();
    runtime.state = 'uninitialized'; runtime.owner = null; runtime.storage = 'unopened';
    if (!deleted) runtime.detail = 'Sign-in expired. Stop the Host, sign in again, then start it.';
    eventHub.clear();
  };
  invalidation = runOwnerBoundary(ownerBoundary, {
    shouldRun: targetActive,
    beforeDispose: async () => {
      applied = true;
      ran = true;
      server.freezeOwnerRequests();
      authClosed = true;
      cloudGuestCommands.stop();
      endAuthRefreshes();
      release = await beginHostOwnerHandoff();
      if (deleted) loginFlow.dispose();
      await retireRemoteDaemon('logout');
      if (deleted) await deviceLink?.sshAccessSignedOut().catch(() => undefined);
      else account = { authenticated: false, realm: account.realm, error: 'Sign in again with cindy-host login' };
      currentSessionToken = null;
      hostDeviceIdentity.clearRemoteIdentity();
      await Promise.resolve();
      const requestsDrained = server.pauseOwnerRequests();
      fileConfirmation.cleanupAll('session_closed');
      plugins?.authorization.bridge.cleanupAll('session_closed');
      stopPluginAuthorization?.(); stopPluginAuthorization = null;
      offRemotePluginSetupChange?.(); offRemotePluginSetupChange = null;
      plugins?.authorization.cancelPending();
      asyncQuestions.clear();
      interactionBroker.dispose();
      await pluginGateway?.host.reset();
      await requestsDrained;
    },
    dispose: async () => {
      try { await disposeOwnerRuntime(); }
      finally { finishInvalidation(); }
    },
  }).then(({ errors }) => {
    finishInvalidation();
    if (errors.length) throw errors[0];
    if (ran && deleted && !shuttingDown) {
      runtime.unavailable = null;
      runtime.unavailableMultipleAccounts = false;
      server.resumeOwnerRequests();
      eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
    }
  }).finally(() => {
    finishInvalidation();
    if (deleted) deletionFlight?.finishInvalidation();
    invalidation = null;
  });
  return invalidation;
}
const serverApi = createHostServerApi({
  token: () => currentSessionToken, refresh: refreshAuthSession,
  invalidate: invalidateHostSession, locale: () => Intl.DateTimeFormat().resolvedOptions().locale,
});
const pluginAutomationAccount = createHostPluginAutomationAccounts({ request: serverApi, state: () => ({ realm: account.realm, authenticated: account.authenticated, closed: authClosed, identityReady: hostDeviceIdentity.isRemoteIdentityReady(), deviceId: currentDeviceId }) });
const cloudGuestCommandLog = createLogger('cloud-guest-commands');
let lastCloudGuestEndpointWarnAt = -Infinity;
const readCloudGuestModelAccessBaseUrl = (realm?: 'cn' | 'global' | null): string | null => {
  try {
    return readAuthEndpoints((realm ?? account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl ?? null;
  } catch {
    const now = Date.now();
    if (now - lastCloudGuestEndpointWarnAt >= CLOUD_GUEST_RETRY_MS) {
      lastCloudGuestEndpointWarnAt = now;
      cloudGuestCommandLog.warn('cloud_guest_commands.unavailable', 'code=endpoints_unavailable');
    }
    return null;
  }
};
const readCloudGuestTarget = (guest: CloudGuestIdentity): { baseUrl: string; token: string } | null => {
  if (authClosed || shuttingDown || isAppSessionBoundaryPending()) return null;
  const baseUrl = readCloudGuestModelAccessBaseUrl();
  const token = currentSessionToken;
  if (!baseUrl || !matchesCloudGuestToken(token, guest)) return null;
  return { baseUrl, token: token! };
};
const cloudGuestCommands = createCloudGuestCommandController({
  readGuest: readCloudGuest,
  isReady: guest => readCloudGuestTarget(guest) !== null,
  createRunner: guest => {
    const route = '/api/model-access/personal/cloud-computer/host-commands';
    const post = (suffix: string, body: unknown) => {
      const target = readCloudGuestTarget(guest);
      if (!target) return Promise.reject(new Error('CLOUD_GUEST_ACCOUNT_MISMATCH'));
      const assertCurrent = () => {
        const current = readCloudGuestTarget(guest);
        if (!current || current.token !== target.token || current.baseUrl !== target.baseUrl) {
          throw new Error('CLOUD_GUEST_ACCOUNT_MISMATCH');
        }
      };
      return serverApi(route + suffix, {
        baseUrl: target.baseUrl,
        token: target.token,
        method: 'POST',
        body,
        timeoutMs: 15_000,
        cache: 'no-store',
        redactErrorDetails: true,
        skipAutoRefresh: true,
        skipSessionInvalidation: true,
        authAdmission: () => false,
        beforeHop: assertCurrent,
        beforeDispatch: assertCurrent,
        expectedErrors: [{ status: 403 }, { status: 404 }],
      });
    };
    return createCloudGuestCommands({
      dir: path.join(os.homedir(), '.local', 'state', 'cindy-cloud', guest.requestId, 'commands'),
      ready: () => readCloudGuestTarget(guest) !== null,
      take: () => post('/take', {}),
      report: (id, report) => post(`/${id}/result`, report),
      log: cloudGuestCommandLog,
    });
  },
  log: cloudGuestCommandLog,
});
function startCloudGuestCommands(): void {
  if (authClosed || shuttingDown) return;
  cloudGuestCommands.start();
}

function endAuthRefreshes(graceMs = ACCOUNT_BOUNDARY_REFRESH_GRACE_MS): void {
  authRefreshEpoch += 1;
  authRefreshControl.abort(authRefreshFlight || authRefreshControl.hasActive() ? graceMs : 0);
  if (!shuttingDown && !authClosed) {
    authRefreshControl.reopen();
  }
  clearAuthRefreshTimer();
  authRefreshBackoff.clear();
}
function waitAuthRefreshFlightForBoundary(
  context: string,
  flight: Promise<boolean> | null = authRefreshFlight,
): Promise<void> {
  return settleAuthRefreshFlightForBoundary(flight, error => {
    hostLog.warn('[host] auth refresh settled after boundary change', {
      context,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
let claudeState: Record<string, unknown> | null = null;
let claudeStartupProbe: { owner: string; done: Promise<void> } | undefined;
let agentGraph: ReturnType<typeof createHostAgentGraph> | null = null;
let currentMcpProviders: McpProvider[] = [];
let taskRuntimePlugins: ReturnType<typeof createHostTaskRuntimePlugins> | null = null;
let offMakerSessionClosed: (() => void) | null = null;
let offOrcaLedgerSessionClosed: (() => void) | null = null;
let gitSnapshot: HostGitSnapshot | null = null;
const hostLog = createLogger('host');
const reportProfileLoss = observeProfileLoss(cutoverSignal, loss => hostLog.warn('profile ownership lost', loss));
const companionLog = createLogger('host-companion');
const providerSyncLog = createLogger('host-provider-sync');
let hostProviderUse: HostProviderUse | null = null;
let hostPeerInbox: HostPeerInbox | null = null;
const groupLog = createLogger('host-group');
const groupI18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
const hostGroupTools = createHostGroupToolAuthority(groupI18n.t);
let providerConfig: ReturnType<typeof createHostProviderConfig> | null = null;
let codexRuntime: ReturnType<typeof createHostCodexRuntime> | null = null;
let activeCodexAvailable = false;
let claudeProxy: ReturnType<typeof createHostClaudeProxyRuntime> | null = null;
let orca: HostOrca | null = null;
let mcpRuntime: ReturnType<typeof createHostMcpRuntime> | null = null;
let agentAuth: ReturnType<typeof createHostAgentAuth> | null = null;
const broadcastReferenceModelPricingChanged = () => {
  notifyUsagePricingChanged();
  eventHub.publish({
    type: 'plugin_push',
    channel: REFERENCE_MODEL_PRICING_CHANGED_CHANNEL,
    payload: getReferenceModelPricing({
      providers: agentGraph?.modelContext.getSelectableCatalog().providers,
    }),
  });
};
const usagePricing = createHostUsagePricing({
  profileDir,
  modelAccessApiBaseUrl: () => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
  onModelPricingChanged: pricing => eventHub.publish({
    type: 'plugin_push',
    channel: MODEL_PRICING_CHANGED_CHANNEL,
    payload: pricing,
  }),
  onLedgerCurrencyChanged: broadcastReferenceModelPricingChanged,
});
const ownerBackgroundDrain = createShutdownDrainRegistry();
let hostPeerUsageSyncDrain: (() => Promise<void>) | null = null;
ownerBackgroundDrain.register(() => usagePricing.drain());
ownerBackgroundDrain.register(() => drainGeneratedImageRecovery({ abortNetwork: true }));
ownerBackgroundDrain.register(() => hostPeerUsageSyncDrain?.());
let flushPendingDefaultClaudeInvalidation: (() => Promise<void>) | null = null;
let flushPendingDefaultXaiInvalidation: (() => Promise<void>) | null = null;
const partyUsage = createHostProviderPartyUsage({
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  holdGeneration: () => inputQueue.profileHoldGeneration(),
  selfDeviceId: () => currentDeviceId,
  bindingOf: sessionId => hostProviderBindings.readProviderGroupBinding(sessionId),
});
profileWritableListeners.add(() => { void partyUsage.flush(); });
const usageRecording = createHostUsageRecording({
  pricing: usagePricing,
  isOpenAiSubscriptionProviderId: id => providerConfig?.codexAccounts.isOpenAiSubscriptionProviderId(id) ?? false,
  readGatewayKey: () => currentGateway()?.credential ?? null,
  loadDeviceProviders: async deviceId => readRemoteContextWindowCatalog(deviceId),
  codexProxyAuthInjection: () => codexRuntime?.proxy.getCodexProxyAuthInjection() ?? 'env-key',
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  recordPartyUsage: partyUsage.recordSession,
  onUsagePush: (channel, payload, ownerStamp) => eventHub.publish({
    type: 'plugin_push',
    channel,
    payload,
    ...(ownerStamp !== undefined ? { ownerStamp } : {}),
  }),
});
const listProviders = createProviderCatalog({
  readProviders: (connected, onByokUnavailable) => providerConfig?.publicViews(connected, { onByokUnavailable }) ?? Promise.resolve([]),
  readProviderOrder,
  readModelVisibilityOverrides: providers => getModelVisibilityMirrorSnapshot(providers, true),
  readDisabledProviders: () => readModelDisableOverrides().disabledProviders ?? {},
  readHiddenProviders: () => readModelDisableOverrides().hiddenProviders ?? {},
  applyModels: (models: Parameters<typeof setXdGatewayModels>[0], options: Parameters<typeof setXdGatewayModels>[1]) => {
    setXdGatewayModels(models, options);
    agentGraph?.refreshModels();
  },
  markModelsUnknown: () => markXdGatewayModelAccessUnknown(),
  readModels: () => getXdGatewayModels(),
  fetchModels: async () => {
    const baseUrl = readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl;
    if (!baseUrl) throw new Error('Model access endpoint is unavailable');
    const request = buildModelsSyncRequest(baseUrl);
    const payload = await withModelsSyncOverallDeadline(serverApi(request.path, { ...request.options, redactErrorDetails: true }));
    const parsed = parseModelsSyncPayload(payload);
    if (!parsed.ok) throw new Error('HOST_MODEL_ACCESS_INVALID_RESPONSE');
    return { models: parsed.models, exchangeRate: parsed.exchangeRate };
  },
  readOwner: () => ({ ...getActiveAppSession(), pending: isAppSessionBoundaryPending() }),
  readHoldGeneration: () => inputQueue.profileHoldGeneration(),
  applyExchangeRate(rate) {
    if (rate && typeof rate === 'object' && 'rate' in rate && 'publishedAt' in rate)
      applyUsdCnyRate({ rate: rate.rate, publishedAt: rate.publishedAt });
  },
  applyPricedModels: (models, ownerId, options) => { usagePricing.replaceGatewayModelPricing(models, ownerId, options); },
  trackModelsSync: sync => usagePricing.trackGatewayModelPricingSync(sync),
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
});
let stopPluginAuthorization: (() => void) | null = null;
let offRemotePluginSetupChange: (() => void) | null = null;
let hostSsh: ReturnType<typeof createHostSshRuntime> | null = null;
const localModels = wireLlamaCppLifecycle(() => hostWiringServices);
let platformClient: ReturnType<typeof createPlatformClientBridge> | null = null;
let platformTools: ReturnType<typeof createHostPlatformTools> | null = null;
let builtinDocsProvider: ReturnType<typeof createHostBuiltinDocsProvider> | null = null;
let builtinSshProvider: ReturnType<typeof createHostBuiltinSshProvider> | null = null;
let activeSessionPathAuthorizer: SessionPathAuthorizer | null = null;
function publishGhostRoster(ghosts: Awaited<ReturnType<NonNullable<typeof plugins>['list']>>) {
  eventHub.publish({ type: 'plugin_push', channel: 'ghosts:changed', payload: { ghosts: projectGhostRoster(ghosts) },
    ownerStamp: getActiveDataOwnerPushStamp() });
}
let plugins: Awaited<ReturnType<typeof createHostPluginRuntime>> | null = null;
let pluginEngines: ReturnType<typeof createHostPluginEngines> | null = null;
let pluginGateway: ReturnType<typeof createHostPluginGateway> | null = null;
let ownerMcpDuplicates: ReturnType<typeof createHostMcpDuplicateChoices> | null = null;
let readBotModelSelectionForMcp: ((
  config: Record<string, unknown>,
) => Promise<{ chain: import('../../desktop/src/shared/botModelChain.js').BotModelRoute[]; followsCindyDefault: boolean }>) | null = null;
let pluginManager: ReturnType<typeof createHostGhostManager> | null = null;
let hostTools: ReturnType<typeof createHostToolService> | null = null;
let hostConfirmations: ReturnType<typeof createHostConfirmations> | null = null;
let wave4Confirmations: Wave4ConfirmationsWiring | null = null;
const nativeEventConnections = new Set<symbol>();
let availabilityPolicy: ReturnType<typeof createAvailabilityPolicy> | null = null;
let hostAvailabilityRevocation: ReturnType<typeof createHostAvailabilityRevocation> | null = null;
let remoteProviderAccessStore: ReturnType<typeof createRemoteProviderAccessStore> | null = null;
let hostUsageService: HostUsageService | null = null;
let disposeHostUsageRuntime: (() => void) | null = null;
let offClaudeSessionRouteChange: (() => void) | null = null;
let byokProjection: HostByokRuntime | null = null;
function refreshByokOwner() {
  const user = account.authenticated ? accountUser : null;
  const owner = getActiveDataOwnerPushStamp();
  if (user && user.id === owner.dataOwnerId && isExternalOrganizationByokUser(user)) {
    if (byokProjection?.setOwner(user.id, account.realm, user.orgId, owner.ownerGeneration)) {
      byokProjection.syncBackground();
    }
  } else byokProjection?.setOwner(null, null, null, owner.ownerGeneration);
}
const modelOperation = createModelOperationScope();
let receiverPorts: ReceiverPorts | null = null;
let modelAccess: ReturnType<typeof createHostModelAccess> | null = null;
const currentGateway = () => modelAccess?.gateway.credential && modelAccess.gateway.endpoint ? modelAccess.gateway : null;

const botModelChainStore = createBotModelChainStore({
  isDeletedRoute: id => isDeletedCustomRoute(id, readModelGroupsConfigForSelected()),
  legacyUserDataDir: () => profileDir,
  readProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
  availableAgents: () => new Set((agentGraph?.agents ?? []).map(kind => kind === 'claude-code' ? 'cc' : kind)),
  modelVisibilityOverride: readHostModelVisibility,
  log: hostLog,
});
let makerMemory: ReturnType<typeof createHostMemoryManager> | null = null;
const memoryReceipts = createHostMemoryReceipts();
let account: { authenticated: boolean; realm: string | null; error?: string } = { authenticated: false, realm: null };

const migrationProgress = createMigrationProgress();

let ownerDatabaseEpoch = 0;
function openHostOwnerDatabase(ownerId: string) {
  return openOwnerDatabase({
    admission: profileOccupancy.admission ?? undefined,
    userDataDir: resolveHostDataDir(),
    ownerId,
    isPackaged: false,
    drizzleDir: process.env.CINDY_HOST_DRIZZLE_DIR?.trim() || layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim()
      || layout.sqliteVecPath,
    ...maintenanceSupervision.openDatabasePorts(ownerId),
  });
}
let ensureRuntimeInFlight = 0;
async function runEnsureRuntime(
  ownerId: string,
  options?: { readonly skipGuestAdoptionPrepare?: boolean; readonly startup?: boolean },
): Promise<void> {
  ensureRuntimeInFlight += 1;
  try {
    await ensureRuntime(ownerId, options);
  } finally {
    ensureRuntimeInFlight -= 1;
  }
}
async function ensureRuntime(
  ownerId: string,
  options?: { readonly skipGuestAdoptionPrepare?: boolean; readonly startup?: boolean },
): Promise<void> {
  if (activeOwner !== null) {
    if (activeOwner === ownerId) return;
    throw new Error('owner switch is not supported while the host is running');
  }
  const dataDir = resolveHostDataDir();
  const lease = acquireHostRuntimeLease(dataDir, ownerId);
  if (!lease.held) {
    runtime.state = 'blocked';
    runtime.owner = ownerId;
    runtime.storage = 'unopened';
    runtime.detail = `runtime lease unavailable (${lease.reason}): another cindy-host owns this profile`;
    throw new OwnerDatabaseError('DB_SCHEMA_LOCKED', runtime.detail);
  }
  runtimeLease = lease;

  const scanProfile = createDesktopScanner(dataDir);
  let desktops: number[];
  try {
    desktops = await scanProfile((round, elapsedMs, result) => {
      if (round > 1 || result === 'unknown' || result === 'deadline') {
        hostLog.info('startup desktop identity check', { round, elapsedMs, result });
      }
    });
  }
  catch (error) {
    runtimeLease = null; lease.release();
    runtime.state = 'blocked'; runtime.owner = ownerId; runtime.storage = 'unopened';
    runtime.coexistence = { state: 'desktop-running', desktops: [] };
    runtime.detail = `cannot tell whether a Cindy desktop app uses this profile (${(error as NodeJS.ErrnoException)?.code ?? 'unreadable'}); quit it and start cindy-host again`;
    throw new HostProfileInUseError(runtime.detail);
  }
  if (desktops.length) {
    runtimeLease = null; lease.release();
    runtime.state = 'blocked'; runtime.owner = ownerId; runtime.storage = 'unopened';
    runtime.coexistence = { state: 'desktop-running', desktops };
    runtime.detail = `a Cindy desktop app (pid ${desktops.join(', ')}) is running on this profile; quit it and start cindy-host again`;
    throw new HostProfileInUseError(runtime.detail);
  }

  const localOwner = ownerId === LOCAL_PROFILE_DATA_OWNER_ID;
  if (!currentSessionToken && !localOwner) {
    const state = await readAdoptedSessionState({
      userDataDir: dataDir,
      keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
      log: (level, message, fields) => hostLog[level](message, fields),
    });
    account = { authenticated: false, realm: state.realm };
    if (!state.authenticated) throw new HostSignInRequiredError();
    if (state.authenticated) {
      const user = await resolveAccountUser(ownerId);
      if (!user || !adoptAccountRead(user, state.realm)) {
        throw new Error('Unable to verify the signed-in Host account');
      }
    }
  }

  if (!localOwner) configureHostOwner({ userDataDir: dataDir, ownerId });
  else if (getActiveAppSession().dataOwnerId !== ownerId) configureHostOwner({ userDataDir: dataDir, ownerId, mode: 'local' });
  observeSkillProjectionBoundary(ownerId);
  const { realm } = account;
  const generation = getActiveDataOwnerPushStamp().ownerGeneration;
  const initialHoldGeneration = inputQueue.profileHoldGeneration();
  const current = () => !shuttingDown && (localOwner
    ? getActiveAppSession().mode === 'local'
    : !authClosed && account.authenticated && account.realm === realm && accountUser?.id === ownerId)
    && !isAppSessionBoundaryPending() && getActiveDataOwnerPushStamp().ownerGeneration === generation;
  if (!localOwner && !options?.skipGuestAdoptionPrepare) {
    const assertAdoptionWritable = () => {
      if (shuttingDown || authClosed || isAppSessionBoundaryPending()) {
        throw new OwnerDatabaseError('DB_INIT_FAILED', 'host owner session changed during local profile adoption');
      }
      if (inputQueue.isHeldForDesktop() || inputQueue.profileHoldGeneration() !== initialHoldGeneration) {
        throw new HostProfileInUseError('profile held by desktop during local profile adoption');
      }
      if (getActiveDataOwnerPushStamp().ownerGeneration !== generation) {
        throw new OwnerDatabaseError('DB_INIT_FAILED', 'host owner generation changed during local profile adoption');
      }
      if (profileOccupancy.admission) {
        profileOccupancy.admission.assertCurrent();
        if (realpathSync.native(dataDir) !== profileOccupancy.admission.profile) {
          throw new HostProfileInUseError('profile admission mismatch during local profile adoption');
        }
      }
    };
    const prepared = await hostGuestAdoption.prepareCloudOwner(ownerId, assertAdoptionWritable, options);
    if (prepared.kind === 'decision-required') {
      runtimeLease = null;
      lease.release();
      runtime.state = 'awaiting-guest-adoption';
      runtime.owner = ownerId;
      runtime.storage = 'unopened';
      runtime.unavailable = null;
      return;
    }
    if (prepared.kind === 'failed') {
      hostLog.warn('local profile adoption failed; blocking cloud database open', {
        ownerId,
        error: prepared.message,
      });
      throw new OwnerDatabaseError('DB_INIT_FAILED', prepared.message);
    }
  }
  const openDb = () => openHostOwnerDatabase(ownerId);
  const opened = !startupSettled && (realm || localOwner) && current()
    ? await migrationProgress.open({
      owner: ownerId,
      realm: localOwner ? null : realm,
      generation,
      userDataDir: dataDir,
    }, current, openDb) : await openDb();
  ownerDatabaseEpoch++;
  const client = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  });
  try { imClaimPersistence(client.drizzle).recover(); }
  catch { hostLog.warn('IM claim reconciliation deferred'); }
  sessionStorage = new OwnerSessionStorage({ db: () => client });
  setCurrentDbClient(client, ownerId);
  setHistoryWorkPageReader((sid, onShape) => hostHistoryReader.page(sid, undefined, true, { workLines: true, onShape }));
  await ensureSessionFlagRegistryLoaded();
  activeOwner = ownerId;
  await reconcileDeletedTaskViewState(client, () => activeOwner === ownerId);
  closeStorage = async () => {
    setHistoryWorkPageReader(null);
    clearCurrentDbClient(client);
    await waitForRetainedDbClient(client);
    await client.dispose();
  };
  configureProvisionalSessions(dataDir, { onSwept: sessionId => eventHub.publish({ type: 'session_changed', action: 'delete', sessionId }) });
  await sweepLeftoverProvisionalSessions();
  await hostWorktreeProvisioning?.reconcileForCurrentOwner().catch(error =>
    hostLog.warn('worktree provisioning reconcile failed', { error }));
  if (!shuttingDown) {
    ownerBackgroundDrain.reset();
    usagePricing.open();
    generatedImages.open();
  }
  sharedGlobalSkills.open();
  botDirectory.open();
  void sharedGlobalSkills.ensureSharedGlobalSkills();
  void ownerBackgroundDrain.track(signal => reconcileSavepointRefsForDeletedSessions({ signal })).catch(error =>
    hostLog.warn('savepoint reconcile postponed', { error: error instanceof Error ? error.message : String(error) }));
  void ownerBackgroundDrain.track(signal => reconcileGeneratedImageRecovery(signal)).catch(() =>
    hostLog.warn('native image cleanup reconciliation deferred'));
  usageRecording.open();
  void ownerBackgroundDrain.track(signal =>
    usagePricing.prewarmModelPricing().then(() => (signal.aborted ? undefined : usageRecording.retryPending(signal)))).catch(error =>
    hostLog.warn('model pricing prewarm failed', { error: error instanceof Error ? error.message : String(error) }));
  runtime.owner = ownerId;
  runtime.storage = 'ready';
  delete runtime.detail;

  const pluginOwner = activeOwnerScopeKey();
  const completeLiveStartup = liveRuntime.beginStartup();
  const completeWave4Startup = await wave4.beginStartup();
  const startupLease = runtimeAdmission;
  const databaseEpoch = ownerDatabaseEpoch;
  const originalDatabase = getCurrentDbClientSnapshot();
  const credentials = await createCredentialStore({ userDataDir: dataDir,
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined });
  ownerCredentials = credentials;
  const harnessBinaryAvailability = await harnessBinaries.resolve();
  warnIfNoAgentBinaries(harnessBinaryAvailability);
  providerConfig = createHostProviderConfig({ profileDir: dataDir, ownerId, credentials,
    readByokDisplayProviders: async onUnavailable => { refreshByokOwner(); return byokProjection?.getDisplayProviders(onUnavailable) ?? []; },
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
    gatewayConnected: () => Boolean(currentGateway()),
    getRemoteProviderInvocationEnabled: id => remoteProviderAccessStore?.isRemoteProviderInvocationAllowed(id) ?? false,
    getCodexBinary: () => tryLaunchHarnessPath('codex'),
    getClaudeBinary: () => tryLaunchHarnessPath('claude-code'),
    getPiBinary: () => harnessBinaryAvailability.pi,
    publish: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload }),
    openExternal: async url => { await openSystemBrowser(url); } });
  await providerConfig.loadCatalog({
    baseUrl: readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
    url: process.env.XDT_MODELS_URL, localPath: process.env.XDT_MODELS_PATH,
    disableFetch: process.env.XDT_DISABLE_MODELS_FETCH === '1',
  });
  hostAvailabilityRevocation?.stop();
  hostAvailabilityRevocation = createHostAvailabilityRevocation({
    profile: dataDir,
    owner: () => (activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending() && account.authenticated && accountUser?.id === ownerId ? ownerId : null),
    deviceId: () => (activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending() && account.authenticated && accountUser?.id === ownerId ? currentDeviceId : null),
    codec: () => (activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending() ? ownerCredentials : null),
    authApiBaseUrl: () => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').authApiBaseUrl,
    serverApi,
    outboundFetch: hostOutbound.outboundFetch,
    disableShareAvailability,
    assertWritable: assertHostIpcWritable,
    holdGeneration: () => inputQueue.profileHoldGeneration(),
    runScoped: runHostRequest,
    canRun: () => !shuttingDown && !isAppSessionBoundaryPending() && !hostWriteRefusal() && !inputQueue.isHeldForDesktop()
      && activeOwnerScopeKey() === pluginOwner && account.authenticated && accountUser?.id === ownerId && Boolean(currentDeviceId),
    captureOwner: () => () => !shuttingDown && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === pluginOwner
      && account.authenticated && accountUser?.id === ownerId,
    deviceLink: () => deviceLink,
    warn: (message, details) => hostLog.warn(message, details),
  });
  availabilityPolicy = hostAvailabilityRevocation.policy;
  remoteProviderAccessStore = createRemoteProviderAccessStore({
    withAvailabilityPolicyMutation: (providerId, work) =>
      availabilityPolicy!.withAvailabilityPolicyMutation(providerId, async () => {
        if (activeOwnerScopeKey() !== pluginOwner || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'Host account changed');
        }
        assertHostIpcWritable();
        return work();
      }),
  });
  const refreshByokCodex = createHostByokCodexRefresher({
    getCodexHostChange: () => agentGraph?.codexCustomProviderHostChange ?? null,
    assertWritable: assertHostIpcWritable,
    isCurrent: () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending(),
  });
  byokProjection = createHostByokRuntime({
    ownerId,
    credentials,
    profileMode: profileOccupancy.admission ? 'exclusive' : 'shared',
    serverApi,
    modelAccessApiBaseUrl: () => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    profileHoldReason: () => inputQueue.profileHoldReason(),
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
    assertWritable: assertHostIpcWritable,
    beforeDispatch: () => modelOperation.current(),
    onCatalogChanged: () => {
      if (activeOwnerScopeKey() !== pluginOwner || isAppSessionBoundaryPending()) return;
      agentGraph?.refreshModels();
      hostProviderSettings.broadcastProviderChanged();
    },
    onPricingChanged: () => {
      if (activeOwnerScopeKey() !== pluginOwner || isAppSessionBoundaryPending()) return;
      broadcastReferenceModelPricingChanged();
    },
    onCodexRoutesChanged: refreshByokCodex,
    onCindyAutoModelsChanged: () => { listProviders.invalidateModelsCache(); },
  });
  refreshByokOwner();
  const providerSecrets = providerConfig.builtinStore;
  const modelKeyWriter = providerConfig.builtinApiKeyWriter(ownerId);
  modelAccess = createHostModelAccess({ ownerId, region: (account.realm ?? resolveHostRegion()) as 'cn' | 'global',
    cloudAuthenticated: !localOwner,
    readKey: () => providerSecrets.get('xd'),
    writeKey: value => {
      const check = modelOperation.current();
      if (!check) return providerSecrets.set('xd', value);
      modelKeyWriter.store('xd', value, () => { check(); modelKeyWriter.assertCurrent(); });
      return true;
    },
    request: (route, method, signal) => {
      const baseUrl = readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl;
      if (!baseUrl) throw new Error('Model access endpoint is unavailable');
      const beforeDispatch = modelOperation.current();
      return serverApi(route, { baseUrl, method, signal, redactErrorDetails: true, beforeDispatch,
        authAdmission: beforeDispatch && (() => { beforeDispatch(); return true; }) });
    },
    publish: status => {
      eventHub.publish({ type: 'plugin_push', channel: MODEL_ACCESS_STATUS_CHANNEL, payload: status,
        ownerStamp: getActiveDataOwnerPushStamp() });
      listProviders.noteCredentialStatus(status);
      plugins?.noteModelAccessChanged();
    },
    onKeyChanged: () => agentGraph?.gatewayRestart.schedule(),
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  });
  const originalModelAccess = modelAccess;
  const webhookBase = readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').webhookApiBaseUrl;
  receiverPorts = webhookBase ? { ownerRoot: ownerScopedPath(dataDir, ownerId), credentials, logger: hostLog,
    options: { local: false, remote: {
      baseUrl: () => webhookBase, isSignedIn: () => account.authenticated && activeOwnerScopeKey() === pluginOwner,
      getAccessToken: async () => currentSessionToken, refreshAccessToken: refreshAuthSession,
      socketOptions: async url => ({ agent: await createHostWebSocketAgent(url) }),
      fetch: (url, init, check) => hostOutbound.outboundFetch(url, init, check), logger: hostLog, ...hostPrFollow.receiverPorts,
    } },
  } : null;
  await modelAccess.start();
  const ownerPluginManager: ReturnType<typeof createHostGhostManager> = createHostGhostManager({ userDataDir: dataDir, ownerId, log: hostLog,
    onUninstallSourceState: async (fromPart, context) => {
      const current = plugins;
      if (current?.manager !== ownerPluginManager || activeOwnerScopeKey() !== pluginOwner)
        throw new Error('Plugin account cleanup is unavailable');
      return current.cleanupUninstalledSource(fromPart, context);
    },
    onChanged: ghosts => {
      if (activeOwnerScopeKey() !== pluginOwner || isAppSessionBoundaryPending()) return;
      if (inputQueue.isHeldForDesktop() || plugins?.pluginPauseFailure()) return;
      publishGhostRoster(ghosts);
      void plugins?.reconcile().then(() => pluginGateway?.refresh())
        .catch(error => console.warn('[host] plugin reconciliation failed:', error.message));
    },
  });
  pluginManager = ownerPluginManager;
  const toolOwnerCurrent = () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending();
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const ownerOrca = createHostOrca({
    captureNewWork: maintenance.captureAdmission,
    profileDir: dataDir, ownerDir: ownerScopedPath(dataDir, ownerId), current: toolOwnerCurrent,
    getMaker: () => agentGraph?.maker, input: inputQueue, selection: runtimeSelection,
    modelGroups: hostModelGroups.sessionStart,
    assertProviderExecutionSupported,
    readProviderViews: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
    readClaudeApiKey: () => currentGateway()?.credential ?? null,
    admitPluginEngine: async input => admitDispatchedPluginEngineTarget(input, await listPluginEngineViewsForAdmission(input.providerId, input.model), readModelDisableOverrides()),
    selfDeviceId: () => currentDeviceId,
    remoteInvoke: async (peer, channel, args, assertRequestCurrent) => {
      if (!deviceLink) throw new Error('[DEVICE_LINK_NOT_CONNECTED] Worker execution computer is unavailable');
      return deviceLink.invokeRemoteWorker(peer, channel, args, assertRequestCurrent);
    },
    listDevices: async () => {
      if (!deviceLink) throw new Error('[DEVICE_LINK_NOT_CONNECTED] Device directory is unavailable');
      return deviceLink.listAccountDevices();
    },
    hasConfirmationChannel: id => deviceLink?.hasOrcaConfirmationChannel(id) === true,
    readOwnerStamp: readSessionOwnerStamp,
    t: i18n.t, publish: event => eventHub.publish(event),
  });
  await ownerOrca.initialize();
  orca = ownerOrca;
  const orcaWorkerApproval = createOrcaWorkerApprovalContext({
    readInput: id => readOrcaWorkerApprovalInput(
      toolOwnerCurrent() && inputQueue.canSettleTurnControls() && inputQueue.isActiveInputAccountScoped(id)
        ? getCurrentDbClientSnapshot() : null,
      agentGraph?.maker.getSession(id),
      inputQueue.acceptedInputProvenance(id), inputQueue.activeInputClientIds(id),
    ),
    captureTargetScope: () => deviceLink?.captureOrcaCatalogAuthority() ?? (() => null),
  });
  const orcaMcp = createHostOrcaMcp({
    orca: ownerOrca,
    approval: orcaWorkerApproval,
    ...(hostSavedTeamsToolsEnabled(layout, process.env.VITE_CINDY_ORCA_TEAM_MODE) ? { savedTeams: {
      service: () => getHostOrcaSavedTeamsService(hostAssemblyContext),
      captureAccountInput: (id, instance) => captureHostSavedTeamsAccountInput({
        current: toolOwnerCurrent,
        input: {
          acceptedInputProvenance: sessionId => inputQueue.acceptedInputProvenance(sessionId),
          activeGroupInput: sessionId => inputQueue.activeGroupInput(sessionId),
          canSettleTurnControls: () => inputQueue.canSettleTurnControls(),
          isActiveInputAccountScoped: sessionId => inputQueue.isActiveInputAccountScoped(sessionId),
        },
        readSessionInstance: sessionId => agentGraph?.maker.getSession(sessionId)?.instanceId,
        groupTools: hostGroupTools,
      }, id, instance),
      confirmDelete: (id: string, target: { id: string; name: string; revision: number }, signal?: AbortSignal) =>
        createTaskActionConfirmation({ getSession: sessionId => agentGraph?.maker.getSession(sessionId), t: i18n.t })(
          id, 'delete_saved_team', { saved_team_id: target.id, name: target.name, expected_revision: target.revision },
          { server: 'cindy_orca' }, signal),
    } } : {}),
    readSessionActivity: async id => deviceLink?.getSessionActivitySnapshot(id) ?? null,
    getMaker: () => { if (!agentGraph) throw new Error('Agent runtime is unavailable'); return agentGraph.maker; },
    readProviderViews: async snapshotOnly => snapshotOnly
      ? providerConfig?.publicViewsReadOnly(Boolean(currentGateway())) ?? []
      : (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
    selection: runtimeSelection,
    persistUserMessage: async (id, message) => { await insertSessionMessage(id, { ...message, role: 'user' }); },
    wireSession: session => inputQueue.startPorts().bindSession(session.id, session),
    forwardRemoteWorkerTool: createOrcaRemoteWorkerForwarder({
      getOwnerToken: getCurrentDbClientSnapshot,
      readSession: getRemoteOrcaSession,
      getActiveInputClientIds: id => inputQueue.activeInputClientIds(id),
      getAcceptedInputProvenance: id => inputQueue.acceptedInputProvenance(id),
      resolveReportSenderMessageClientId: (id, candidateClientIds) =>
        readSessionSenderMessageAnchor(getCurrentDbClientSnapshot()?.client.drizzle, id, {
          candidateClientIds, capturedTurnOnly: true,
        }),
      remoteInvoke: async (peer, _channel, args) => {
        if (!deviceLink) throw new Error('Lead connection is unavailable');
        return deviceLink.invokeOrcaWorkerBridge(peer, args);
      },
    }),
  });
  setSessionSenderAnchorCandidateReader(id => [
    ...inputQueue.activeInputClientIds(id).slice(-1),
    inputQueue.acceptedInputProvenance(id)?.retrySourceClientId,
  ]);
  ownerOrca.bindRemoteWorkerBridge((ctx, tool, args, reportClientId, onReportRejected, senderMessageClientId) =>
    orcaMcp.bridge.invokeTool(ctx, tool, args, { manageWorkerStatus: false,
      ...(reportClientId ? { reportClientId } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
      onReportRejected }));
  const remoteGhostCallTracker = new RemoteGhostCallTracker();
  const wiredConfirmations = createWave4ConfirmationsWiring({
    current: toolOwnerCurrent,
    bindConfirmations: wave4.bindConfirmations,
    registerSessionWindow: wave4.registerSessionWindow,
    groupRooms: {
      profile: dataDir,
      realm: () => account.realm ?? resolveHostRegion(),
      admission: () => runtimeAdmission,
      groupEntry: () => groupEntry,
    },
    admission: taskWriteAdmission,
    lease: () => sessionControlAdmission?.current() ?? runtimeAdmission,
    readOwnerStamp: readSessionOwnerStamp,
    platform: () => platformClient,
    drafts: sessionDraftPorts,
    isRemoteCallActive: (id, callId) =>
      remoteGhostCallTracker.isRemoteExecution(
        id,
        callId,
        (ghostId, localCallId) => {
          const sig = plugins?.dispatcher.getPendingCallSignal(ghostId, localCallId);
          return Boolean(sig && !sig.aborted);
        },
      ),
    log: hostLog,
  });
  const { confirmations } = wiredConfirmations;
  wave4Confirmations = wiredConfirmations;
  hostConfirmations = confirmations;
  const readLocalHostPluginDiagnostics = (pluginId?: string) => readPluginRuntimeDiagnostics({
    runtime: 'host',
    getAppVersion: () => layout.version,
    getLogDir,
    getCurrentMainLogPath,
    getMainLogHealth: () => getLogStreamHealth().main,
    listInstalledGhosts: () => plugins?.manager.list() ?? [],
    getNodeDiagnostics: () => plugins?.node.getDiagnosticsSnapshot() ?? null,
    getRuntimeStates: () => plugins?.runtimeStates().states ?? {},
  }, pluginId);
  const readLocalHostLogs = (options?: Parameters<typeof readHostMainLogTail>[1]) =>
    readHostMainLogTail({ getLogDir }, options);
  const isSessionWaitingOrPendingSync = (sessionId: string) =>
    inputQueue.hasPendingQueuedWork(sessionId)
    || interactionBroker.hasPending(sessionId)
    || fileConfirmation.pendingSnapshots(sessionId).length > 0
    || (plugins?.authorization.bridge.pendingSnapshots(sessionId).length ?? 0) > 0;
  const hibernation: HibernateTaskWorktreePorts = {
    fsOps: fsPromises,
    withAccountContext: async (_callerSessionId, run) => {
      const clientSnapshot = getCurrentDbClientSnapshot();
      const holdGen = inputQueue.profileHoldGeneration();
      const assertCurrent = () => {
        if (!toolOwnerCurrent() || !clientSnapshot || getCurrentDbClientSnapshot() !== clientSnapshot) {
          throwIpcError('OWNER_CHANGED', 'Host account changed.');
        }
        const held = inputQueue.profileHoldReason();
        if (held) throw holdError(held);
        if (inputQueue.profileHoldGeneration() !== holdGen) {
          throwIpcError('PRECONDITION_FAILED', 'Host profile hold changed during worktree hibernation.');
        }
      };
      try {
        assertCurrent();
        return await run({ client: clientSnapshot!.client, ownerId, assertCurrent });
      } catch (error) {
        if (isIpcError(error)) return { ok: false, errorCode: error.code, message: error.message };
        throw error;
      }
    },
    getScheduler: () => hostScheduler.getSchedulerIfInitialized(),
    getWorktreeForSession: (sessionId) =>
      (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(dataDir)).getForSession(
        sessionId,
        getActiveDataOwnerPushStamp(),
        getCurrentDbClientSnapshot(),
      ),
    isSessionBusy: (sessionId) => isHostTaskBusyForArchive(sessionId),
    isSessionWaitingOrPending: async (sessionId) => isSessionWaitingOrPendingSync(sessionId),
    isSessionSharedTaskActive: (sessionId) => isSessionSharedTaskActive(sessionId),
    hasLiveRuntime: (sessionId) => Boolean(agentGraph?.maker.getSession(sessionId)),
    quiesceIdleRuntime: async (sessionId) => {
      const maker = agentGraph?.maker;
      const live = maker?.getSession(sessionId);
      if (!maker || !live) return;
      await withRehydrateCloseSuppressed(sessionId, () =>
        maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true }),
      );
      if (!maker.getSession(sessionId)) interactions.detach(sessionId, 'session_closed');
    },
    hibernateWorktree: (meta, params) =>
      (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(dataDir)).hibernate(meta, {
        ...params,
        isSessionRuntimeAlive: (id) => Boolean(agentGraph?.maker.getSession(id)),
      }),
    onWorktreeChanged: (sessionId) => {
      if (!toolOwnerCurrent()) return;
      eventHub.publish({
        type: 'plugin_push',
        channel: 'worktree:changed',
        payload: { sessionId },
        ownerStamp: getActiveDataOwnerPushStamp(),
      });
    },
  };
  hostTools = profileServices.tools({ profileDir: dataDir, ownerId,
    assertNewWork: maintenance.assertAccepting,
    hasFeishuConnection: () => telegram?.hasFeishuConnection() === true,
    sessionControl: hostSessionControl,
    isSessionCallerBlocked: id => !inputQueue.isActiveInputAccountScoped(id) || isSessionSharedTaskActive(id),
    botDmThreads: createBotDmThreadToolCallbacks({
      capture(context) {
        const id = context.sessionId;
        if (!id) return;
        const input = inputQueue.acceptedInputProvenance(id)?.clientId;
        const admit = captureHostTaskWriteAdmission(taskWriteAdmission);
        const current = () => toolOwnerCurrent() && Boolean(input) &&
          inputQueue.acceptedInputProvenance(id)?.clientId === input && inputQueue.isActiveInputAccountScoped(id) &&
          agentGraph?.maker.getSession(id)?.instanceId === context.sessionInstanceId &&
          !isSessionSharedTaskActive(id) && !isSharedGuestTurnActive(id);
        if (!current()) return;
        return {
          assertOwnerCurrent() { if (!toolOwnerCurrent()) throw new Error('Private conversation owner changed'); },
          assertCurrent() {
            admit();
            if (!current()) throw new Error('Private conversation caller changed');
          },
        };
      },
      createPorts: guard => ({
        ...createBotPermissionSync({
          getMakerIfReady: () => agentGraph?.maker ?? null,
          broadcastSessionPatched: (sessionId, patch) => eventHub.publish({ type: 'session_changed', sessionId, patch }),
        }, { guard }),
        userDataDir: ownerScopedPath(dataDir, ownerId),
        readPrimaryRoute: config => botModelChainStore.readEffectiveBotPrimaryRoute(config),
        onAnchor: message => eventHub.publish({ type: 'message_created', sessionId: message.sessionId, messageId: message.id, message }),
        onCreated: id => sessionDraftPorts.emitSessionCreated(id),
      }),
    }),
    companionHistory: {
      getRuntime: (botId) => companionAssembly?.runtime()?.historyRuntime(botId) ?? null,
      isCallerBlocked: id => !inputQueue.isActiveInputAccountScoped(id) || isSessionSharedTaskActive(id),
      authorizeGroupOwner: (id, botId) => {
        const input = inputQueue.activeGroupInput(id);
        return input ? hostGroupTools.authorizeOwnerAction(id, input, botId) : Promise.resolve(null);
      },
    },
    hostDiagnostics: createHostDiagnosticsCallbacks({
      current: toolOwnerCurrent,
      deviceId: () => currentDeviceId,
      readPluginStatus: readLocalHostPluginDiagnostics,
      readLogs: readLocalHostLogs,
    }),
    withInputAttempt: maintenance.withInputAttempt,
    groupTasks: createHostGroupTaskTool({
      activeInput: inputQueue.activeGroupInput, provenance: inputQueue.acceptedInputProvenance,
      isActiveInputAccountScoped: inputQueue.isActiveInputAccountScoped,
      isTaskCardOpener: (id, target) => groupEntry?.isTaskCardOpener(id, target) === true,
      handoff: () => groupTaskHandoff, authority: hostGroupTools, deviceId: () => currentDeviceId,
      readSource: async id => sessionStorage?.get(id),
      authorizeOrdinarySessionSend: (target, caller) =>
        orca ? orca.peerCollabHub.authorizeOrdinarySessionSend(target, caller) : Promise.resolve({ allowed: true as const }),
    }),
    listActiveSessionIds: () => {
      const running = [...listHostInTurnSessionIds(), ...inputQueue.listSessionsPreparingHandoffFirstInput()];
      return hostWorktreeProvisioning?.listRunningAndProvisioningSessionIds(running) ?? running;
    },
    hibernateTaskWorktree: createHibernateTaskWorktreeService(hibernation),
    sessionTools: wireHelperSessionTools({
      isSharedGuestTurnActive,
      isSessionSharedTaskActive,
      activeInputClientIds: id => inputQueue.activeInputClientIds(id),
      isActiveInputAccountScoped: id => inputQueue.isActiveInputAccountScoped(id),
      updateSession: (sessionId, patch, options, assertWriteAllowed, onWriteDispatched) =>
        serverDeps.updateSession(sessionId, patch, options, assertWriteAllowed, onWriteDispatched),
      whenTurnErrorPersisted: (sid, cid) => inputQueue.whenTurnErrorPersisted(sid, cid),
      isBusyForArchive: isHostTaskBusyForArchive,
      readArchiveProtection: () => wave4.readArchiveProtection(),
      acknowledgeSessionRead: taskId => deviceLink?.acknowledgeSessionRead(taskId, 'explicit') ?? Promise.resolve(),
      publish: event => eventHub.publish(event),
      schedules: hostScheduler.operations,
      captureMaintenance: wiredMaintenance.capture,
      isWaitingOrPending: isSessionWaitingOrPendingSync,
      isSessionRunning: id => inputQueue.isTurnRunning(id) || agentGraph?.maker.getSession(id)?.isTurnRunning() === true,
      onManualTitleWrite: id => hostAutoTitle.markManuallyRenamed(id),
      executeTaskTags: taskTags.executeTaskTags,
      worktree: {
        lifecycle: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(dataDir),
        onChanged: sessionId => hibernation.onWorktreeChanged(sessionId),
      },
    }),
    groupChat: {
      getService: () => groupEntry?.agentTools,
      pluginMarket: {
        async lookup(id) {
          const { results } = await pluginMarketApi.resolve([{ key: '0', pluginId: id }]);
          const row = results[0];
          return row?.status === 'available' && row.plugin.id === id ? { scope: row.plugin.scope, name: row.plugin.name } : null;
        },
      },
      avatar: {
        getSession: id => agentGraph?.maker.getSession(id), t: i18n.t,
        async authorize(id) {
          const input = inputQueue.activeGroupInput(id);
          if (!input || !inputQueue.isActiveInputAccountScoped(id) || isSessionSharedTaskActive(id)) throw hostGroupTools.deny();
          return hostGroupTools.authorizeOwnerAction(id, input);
        },
        media: hostBlobStore,
        canRead: (id, hash) => sessionCanRead(hash, id, getDbClient().drizzle),
      },
      authorizeGroupLane: async sessionId => {
        const input = inputQueue.activeGroupInput(sessionId);
        if (!input) throw hostGroupTools.deny();
        return hostGroupTools.authorizeOwnerAction(sessionId, input);
      },
      readLiveGroupSource: sessionId => {
        const input = inputQueue.activeGroupInput(sessionId);
        return input ? hostGroupTools.readOwnerSource(sessionId, input) : undefined;
      },
    },
    deviceId: () => currentDeviceId ?? 'local',
    onProjectsChanged: catalogChanged => eventHub.publish({ type: 'project_aliases_changed', catalogChanged }),
    owner: () => ({ dataOwnerId: getActiveAppSession().dataOwnerId, ownerGeneration: getActiveAppSession().generation }),
    taskModels: async params => {
      const id = params.callerSessionId;
      const canRead = () => id && toolOwnerCurrent() && inputQueue.isActiveInputAccountScoped(id) && !isSessionSharedTaskActive(id);
      if (!id || !canRead()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task unavailable' };
      const result = await orcaMcp.listTaskModels(params);
      if (!result.ok || !params.overview) return result;
      const selfDeviceId = currentDeviceId ?? undefined;
      const local = !params.executionDeviceId || params.executionDeviceId === 'local' || params.executionDeviceId === selfDeviceId;
      const context = local ? await hostCatalogContext(params.overview, id,
        await providerConfig?.publicViewsReadOnly(Boolean(currentGateway())) ?? [], hostUsageService?.cachedEnterpriseQuota(),
        { claude: peekClaudeSubscriptionUsageSnapshot, codex: peekCodexAccountUsageSnapshot }) : undefined;
      if (!id || !canRead()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Task unavailable' };
      return { ok: true, overview: describeModelCatalog(params, result, context, selfDeviceId) };
    },
    current: toolOwnerCurrent, orca: orcaMcp.deps, getGhost: id => plugins?.getGhost(id) ?? null,
    getHostToolGhost: id => plugins?.getHostToolGhost(id) ?? null,
    onActionAdmitted: id => plugins?.recordPluginCall(id, 'interaction'),
    files: () => { if (!plugins) throw new Error('UNSUPPORTED_CAPABILITY'); return plugins.fsSlot; },
    storage: () => { if (!plugins) throw new Error('UNSUPPORTED_CAPABILITY'); return plugins.storage; },
    getSession: id => agentGraph?.maker.getSession(id), confirmations: hostConfirmations, t: i18n.t,
    scheduler: hostScheduler.mcp, learn: hostLearn.tools,
    turnNotification: {
      setCurrentTurnNotification: ({ sessionId, mode }) => inputQueue.setCurrentTurnNotification(sessionId, mode),
    },
    asyncQuestions: asyncQuestions.tools,
    subscriptionUsage: {
      isCallerBlocked: id => isSharedGuestTurnActive(id) || isSessionSharedTaskActive(id) || inputQueue.isActiveInputGuestScoped(id),
      readLocal: readDefaultSubscriptionUsage,
      readSessionAccount: (providerId, query) => readDefaultSubscriptionSessionAccount(providerId, query, { localView: true }),
      scriptUsage: () => createHostSchedulerScriptUsage({
        deviceLink: () => deviceLink,
        held: () => inputQueue.isHeldForDesktop(),
        holdGeneration: () => inputQueue.profileHoldGeneration(),
        selfDeviceId: () => currentDeviceId,
      }),
      link: () => deviceLink,
    },
    getPluginPendingCallLookup: () => plugins?.dispatcher ?? null,
    taskActions: {
      input: id => inputQueue.taskActionInput(id),
    },
    imChannels: {
      holdGeneration: () => inputQueue.profileHoldGeneration(),
      getInputState: id => inputQueue.taskActionInput(id),
      isActiveInputAccountScoped: id => inputQueue.isActiveInputAccountScoped(id),
      isSharedGuestTurnActive,
      isSessionSharedTaskActive,
      authorizePath: request => pluginGateway?.authorizeSessionPath(request)
        ?? Promise.resolve({ allowed: false, reason: 'Host plugin gateway is unavailable.' }),
      getPersonalDiscordIm: check => telegram?.personalDiscordIm?.(check) ?? null,
    },
    imOutbound: {
      officialConnection: () => telegram?.officialFeishuSettings() ?? null,
      slackBridge: () => null,
      peerInbox: () => hostPeerInbox?.inbox() ?? null,
      outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    },
  });
  maintenanceLifecycle.registerHostTerminal(hostTools.terminal, getActiveDataOwnerPushStamp());
  chromiumReadiness = await pluginChromium.probe();
  plugins = await createHostPluginRuntime({ maintenance, profileDir: dataDir, ownerId, manager: pluginManager, credentials,
    oneshotText: createHostPluginOneshotTextPorts({ graph: () => agentGraph, modelAccess: () => modelAccess,
      modelGroups: () => hostModelGroups, auxiliaryModels: () => hostAuxiliaryModels }),
    cindyImages: createHostPluginCindyImagePorts({ modelAccess: () => modelAccess,
      holdGeneration: () => inputQueue.profileHoldGeneration(), assertWritable: () => assertHostIpcWritable() }),
    cindyVideos: createHostPluginCindyVideoPorts({ gatewayMedia: sessionControlAdmission ? () => modelServices.gatewayMedia : undefined, modelAccess: () => modelAccess,
      holdGeneration: () => inputQueue.profileHoldGeneration(), assertWritable: () => assertHostIpcWritable() }),
    cindyTextModels: createHostPluginCindyTextModelPorts({ graph: () => agentGraph, gatewayMedia: () => modelServices.gatewayMedia, modelAccess: () => modelAccess, auxiliaryModels: () => hostAuxiliaryModels, readCustomProviderKey: (providerId, agentKind) => providerConfig?.readKey(providerId, agentKind) ?? null, pricing: () => usagePricing.getGatewayModelPricing(), holdGeneration: () => inputQueue.profileHoldGeneration(), assertWritable: () => assertHostIpcWritable() }),
    cindySearch: createHostPluginCindySearchPorts({ gatewayMedia: () => modelServices.gatewayMedia, modelAccess: () => modelAccess,
      holdGeneration: () => inputQueue.profileHoldGeneration(), assertWritable: () => assertHostIpcWritable() }),
    agentTaskHandoff: () => groupTaskHandoff,
    chromium: chromiumReadiness, chromiumExecutable: pluginChromium.executablePath ?? undefined,
    taskControls: createHostPluginTaskControls({ sessionControl: () => hostSessionControl, pendingSwitch: id => runtimeSelection.pendingSwitches.get(id), runtimeProfiles: id => runtimeSelection.readSessionRuntimeProfiles(id), updateSession: () => serverDeps.updateSession }),
    modelRouteSources: () => ({
      localViews: () => providerConfig?.publicViews(Boolean(currentGateway()?.credential)) ?? Promise.resolve([]),
      localAgents: () => agentGraph?.maker.listAvailableAgents() ?? [],
    }),
    isProfileHeld: () => Boolean(hostWriteRefusal()),
    assertWritable: assertHostIpcWritable,
    hostToolRequest: hostTools.request, onPluginStopped: hostTools.stopPlugin,
    hostVersion: layout.version,
    catalogServicesForCapabilities: hostTools.catalogServicesForCapabilities,
    hasScheduler: hostTools.hasScheduler,
    hasModelRegistry: hostTools.hasModelRegistry,
    onTaskRevealed: (sessionId, time, status) => {
      eventHub.publish({ type: 'session_changed', sessionId, patch: { hiddenAt: null, updatedAt: time } });
      eventHub.publish({
        type: 'session_changed',
        action: 'create',
        sessionId,
        ...(status !== 'active' ? { includeArchived: true } : {}),
      });
    },
    getLoginEmail: () => accountUser?.email ?? null,
    getUser: () => accountUser,
    account: {
      hasLogin: () => Boolean(currentSessionToken && account.authenticated),
      endpoint: service => {
        const value = readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global')[service];
        if (!value) throw new Error('Plugin authorization service endpoint is unavailable');
        return value;
      },
      post: createHostPluginAccountPost({ request: serverApi,
        endpoint: service => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global')[service] }),
      openExternal: async url => { await openSystemBrowser(url); },
    },
    getSession: id => agentGraph?.maker.getSession(id),
    automationAccount: pluginAutomationAccount,
    confirmConnectionHost: (id, label, host) => {
      const ghost = plugins?.getGhost(id);
      if (!ghost) return Promise.resolve(false);
      const name = ghost.manifest.name;
      return confirmations.confirm({
        ghostId: id, ghostName: name, ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        body: `${i18n.t('settings.ghosts.connections.confirmMessage').replaceAll('{{name}}', name).replaceAll('{{host}}', host)}\n\n`
          + i18n.t('settings.ghosts.connections.confirmDetail').replaceAll('{{label}}', label),
        confirmText: i18n.t('settings.ghosts.connections.confirmAllow'),
        cancelText: i18n.t('settings.ghosts.connections.confirmCancel'),
        danger: false,
      });
    },
    requestFileConfirmation: (id, payload) => fileConfirmation.request(id, payload),
    hasPendingFileConfirmation: id => fileConfirmation.hasPendingForGhost(id),
    invalidateFileConfirmations: id => fileConfirmation.invalidate(id),
    pluginWindowPrompts: wiredConfirmations.pluginWindowPrompts, pipeInteractions: interactions,
    deviceLink: () => deviceLink,
    appContext: () => hostAppContext({ region: resolveHostRegion(), locale: Intl.DateTimeFormat().resolvedOptions().locale,
      authenticated: account.authenticated, user: accountUser,
      boundaryPending: isAppSessionBoundaryPending(), session: getActiveAppSession() }),
    publish: (channel, payload, ownerStamp) => {
      if (channel === MAKER_PUSH.INTERACTION_REQUEST || channel === MAKER_PUSH.INTERACTION_DISMISSED) {
        eventHub.publish({ ...(payload as Record<string, unknown>),
          type: channel === MAKER_PUSH.INTERACTION_REQUEST ? 'interaction_request' : 'interaction_dismissed' });
      } else {
        if (channel === 'ghosts:changed' || channel.startsWith('ghosts:setup:')) {
          deviceLink?.notifyRemotePluginCatalogChanged();
        }
        eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp });
      }
    },
  });
  maintenanceLifecycle.registerPluginRuntime(plugins, getActiveDataOwnerPushStamp());
  const held = inputQueue.profileHoldReason();
  if (held) plugins.pauseForDesktop(held);
  pluginEngines = createHostPluginEngines({
    availabilityPolicy: availabilityPolicy!,
    remoteAccessStore: remoteProviderAccessStore!,
    publish: (channel, payload, ownerStamp) => eventHub.publish({ type: 'plugin_push', channel, payload, ...(ownerStamp && { ownerStamp }) }),
  });

  if (!plugins.pluginPauseFailure() && pluginManager.hasPendingMutationRecovery()) await pluginManager.retryInterruptedMutationsAfterDbReady();

  const pluginRuntime = plugins;
  const gatewayOwnerStamp = getActiveDataOwnerPushStamp();
  pluginGateway = createHostPluginGateway({ maintenance, runtime: pluginRuntime, profileDir: dataDir, ownerId,
    version: layout.version, credentials, fileConfirmation,
    openExternal: async url => { await openSystemBrowser(url); },
    onProfileHold: listener => profileHolds.subscribe(listener),
    onCustomMcpChanged: () => { if (pluginRuntime.current()) broadcastMcpChanged(gatewayOwnerStamp); },
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
    assertWritable: () => assertHostIpcWritable(),
    getSession: id => agentGraph?.maker.getSession(id),
    restoreSession: (id, check) => inputQueue.restoreSession(id, check),
    remotePluginUi: createHostRemotePluginUi({
      link: () => deviceLink,
      canUseDeviceLink: () => account.authenticated && !isAppSessionBoundaryPending(),
      isCurrent: () => pluginRuntime.current(),
    }),
    remotePlugins: {
      tracker: remoteGhostCallTracker,
      getService: () => deviceLink?.remotePluginCallService ?? null,
      captureCaller: context => {
        if (!context?.sessionId || !context?.sessionInstanceId) {
          return {
            allowed: false,
            assertCurrent: () => {
              throwIpcError('PERMISSION_DENIED', '当前任务身份不可用，无法访问同账号其他电脑上的插件。');
            },
          };
        }
        const id = context.sessionId;
        const inputId = inputQueue.acceptedInputProvenance(id)?.clientId;
        const groupInput = inputQueue.activeGroupInput(id);
        const capturedBoundary = inputQueue.taskActionInput(id).boundary;
        const check = (): boolean => {
          const liveInput = inputQueue.taskActionInput(id);
          const ownerInteractive = liveInput.ownerInput || (Boolean(groupInput) && Boolean(hostGroupTools.readOwnerSource(id, groupInput!)));
          return (
            toolOwnerCurrent()
            && Boolean(inputId)
            && inputQueue.acceptedInputProvenance(id)?.clientId === inputId
            && liveInput.boundary === capturedBoundary
            && inputQueue.activeGroupInput(id) === groupInput
            && (!groupInput || Boolean(hostGroupTools.readOwnerSource(id, groupInput)))
            && ownerInteractive
            && inputQueue.canSettleTurnControls()
            && inputQueue.isActiveInputAccountScoped(id)
            && !isSessionSharedTaskActive(id)
            && !isSharedGuestTurnActive(id)
            && agentGraph?.maker.getSession(id)?.instanceId === context.sessionInstanceId
          );
        };
        const allowed = check();
        return {
          allowed,
          assertCurrent: () => {
            if (!allowed || !check()) {
              throwIpcError('PERMISSION_DENIED', '当前任务或账号权限已变化，禁止调用同账号其他电脑上的插件。');
            }
          },
        };
      },
    },
    pluginDevices: {
      getLocalDeviceId: () => currentDeviceId ?? 'local',
      deviceLabel: id => deviceLink?.getKnownDeviceName(id) ?? id,
      captureCaller: context => {
        const id = context.sessionId!;
        const inputId = inputQueue.acceptedInputProvenance(id)?.clientId;
        const groupInput = inputQueue.activeGroupInput(id);
        return () => {
          if (!toolOwnerCurrent() || !inputId || inputQueue.acceptedInputProvenance(id)?.clientId !== inputId ||
              inputQueue.activeGroupInput(id) !== groupInput ||
              (groupInput && !hostGroupTools.readOwnerSource(id, groupInput)) ||
              !inputQueue.canSettleTurnControls() || !inputQueue.isActiveInputAccountScoped(id) ||
              agentGraph?.maker.getSession(id)?.instanceId !== context.sessionInstanceId) {
            throwIpcError('PERMISSION_DENIED', 'Plugin management requires the account owner’s task input');
          }
        };
      },
      captureTarget: id => {
        if (!deviceLink) throwIpcError('PRECONDITION_FAILED', 'Device Link is unavailable');
        return deviceLink.captureRemoteAgentAccess(id);
      },
      invoke: (id, _channel, args, guards) => {
        if (!deviceLink) throwIpcError('PRECONDITION_FAILED', 'Device Link is unavailable');
        return deviceLink.invokePluginManagement(id, args, guards);
      },
      async withAccountAccess(sessionId, work) {
        const database = getCurrentDbClientSnapshot();
        if (!sessionId || !database || await resolveHelperSurface(database.client, sessionId) === 'restricted' ||
            database !== getCurrentDbClientSnapshot()) {
          throwIpcError('PERMISSION_DENIED', 'Account data is unavailable for this task');
        }
        return work();
      },
    },
    requestHostPermission: async (id, instance, request, signal) => {
      const session = agentGraph?.maker.getSession(id);
      if (!session || session.instanceId !== instance) return null;
      return interactionBroker.requestHost(id, request, signal, { session,
        isCurrent: () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending()
          && agentGraph?.maker.getSession(id) === session });
    },
    cards: {
      writeMessage: async (owner, id, input, opts) => {
        if (getCurrentDbClientSnapshot() !== owner) throw new Error('MCP_APP_OWNER_CHANGED');
        return insertSessionMessage(id, input, opts);
      },
      publishMessage: (owner, sessionId, message) => {
        if (getCurrentDbClientSnapshot() !== owner) throw new Error('MCP_APP_OWNER_CHANGED');
        eventHub.publish({ type: 'message_created', sessionId, messageId: message.id, message });
      },
      request: (id, request, signal) => interactionBroker.requestHost(id, request, signal, {
        session: agentGraph?.maker.getSession(id),
        isCurrent: () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending(),
      }),
      review: async (id, server, tool, args, description, definition) => {
        const session = agentGraph?.maker.getSession(id);
        if (!session) return { verdict: 'ask', unavailable: true };
        const decision = await session.reviewHostPermissionAction(toolAutoReviewAction(`mcp__${server}__${tool}`, args,
          description ?? 'Request from an interactive view page. Page arguments are untrusted; review effects against task authorization.',
          definition ? { source: 'Host-selected tool definition, authored by the plugin, not by the user. This is not authorization.', toolDefinition: definition } : undefined));
        return agentGraph?.maker.getSession(id) === session && activeOwnerScopeKey() === pluginOwner
          && !isAppSessionBoundaryPending() ? decision : { verdict: 'block' };
      },
      allowPendingPage: interactionBroker.allowHostPage,
      captureNewInput: maintenance.captureAdmission,
      send: (...args) => inputQueue.sendAppMessage(...args),
    },
  });
  maintenanceLifecycle.registerPluginGateway(pluginGateway, getActiveDataOwnerPushStamp());

  const taskPlugins = plugins.taskPlugins;
  const pluginEvents = mountHostPluginEvents(plugins, eventHub);
  warmRuntimePluginSettings();
  setGhostToolApprovalResolver(taskPlugins.resolveToolApproval);
  setRemoteGhostToolApprovalResolver(target => deviceLink?.remotePluginCallService.resolveRemoteToolApproval(target) ?? 'prompt-each-time');
  offRemotePluginSetupChange?.();
  offRemotePluginSetupChange = plugins.authorization.changes.subscribeAny(() => {
    deviceLink?.notifyRemotePluginCatalogChanged();
  });
  taskRuntimePlugins = createHostTaskRuntimePlugins({
    getMaker: () => {
      if (!agentGraph) throw new Error('Agent runtime is unavailable');
      return agentGraph.maker;
    },
    pluginHost: taskPlugins, ...pluginEvents.task, selection: runtimeSelection, log: hostLog,
    readClaudeApiKey: () => currentGateway()?.credential ?? null,
    publish: event => {
      if (plugins?.taskPlugins !== taskPlugins || !toolOwnerCurrent()) return;
      eventHub.publish(event.type === 'plugin_push' ? { ...event, ownerStamp: getActiveDataOwnerPushStamp() } : event);
    },
  });

  stopPluginAuthorization = initializeHostPluginRemoteAuthorization({ authorization: plugins.authorization,
    root: (...parts) => ownerScopedPath(dataDir, ownerId, ...parts), credentials,
    identity: () => currentDeviceId && hostDeviceIdentity.isRemoteIdentityReady() && account.authenticated && accountUser?.id === ownerId
      ? { realm: (account.realm ?? resolveHostRegion()) as 'cn' | 'global', membershipId: ownerId, deviceId: currentDeviceId } : null,
    available: peer => deviceLink?.canAuthorize(peer) ?? false,
  });

  platformClient = createPlatformClientBridge({ ...localModels.start(), assertCurrent: plugins.assertCurrent, ownerId, profileDir: profileOccupancy.clientRegistry(dataDir),
    uploadRoots: async id => {
      const meta = await agentGraph?.maker.getSessionMeta(id);
      return meta?.workDir && !meta.remoteHostId ? [meta.workDir] : [];
    },
  });
  hostSsh = createHostSshRuntime({
    profileDir: dataDir,
    owner: getActiveDataOwnerPushStamp,
    db: getCurrentDbClientSnapshot,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHold: inputQueue.profileHoldReason,
    holdGeneration: inputQueue.profileHoldGeneration,
    requestWindow: platformClient.requestSshWindow,
    logger: hostLog,
  }, {
    profileDir: dataDir, homeDir: os.homedir(), logger: hostLog,
    deviceRecord: ownerScopedPath(dataDir, ownerId, 'ssh-device-access.json'),
    controlDisabled: id => deviceLink?.sshDeviceControlDisabled(id) ?? true,
    maker: () => agentGraph?.maker, busy: id => inputQueue.isTurnRunning(id),
    gateway: currentGateway, bundle: layout.sshManagerBundles,
    publish: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: getActiveDataOwnerPushStamp() }),
  });
  platformTools = createHostPlatformTools({ profileDir: dataDir, client: platformClient,
    assertCurrent: plugins.assertCurrent,
    secretIo: providerConfig.recipeSecretIo,
    browserExtensions: plugins.browserExtensions,
    uploadRoots: async id => {
      const meta = await agentGraph?.maker.getSessionMeta(id);
      return meta?.workDir && !meta.remoteHostId ? [meta.workDir] : [];
    },
  });
  const gatewayForPathAuth = pluginGateway;
  const isSharedGuestCaller = (id: string | undefined) =>
    Boolean(id && (isSessionSharedTaskActive(id) || isSharedGuestTurnActive(id)));
  const isBuiltinCallerBlocked = (id: string | undefined) =>
    Boolean(id && (!inputQueue.isActiveInputAccountScoped(id) || isSessionSharedTaskActive(id)));
  const sessionPathAuthorizer: SessionPathAuthorizer = async (request) => {
    if (!toolOwnerCurrent() || pluginGateway !== gatewayForPathAuth) {
      return { allowed: false, reason: '账号状态已变化，不能授权工作目录外路径。' };
    }
    if (isBuiltinCallerBlocked(request.sessionId)) {
      return { allowed: false, reason: '当前会话无权访问工作目录外路径。' };
    }
    const holdGen = inputQueue.profileHoldGeneration();
    if (request.operation === 'write' && inputQueue.isHeldForDesktop()) {
      return { allowed: false, reason: '当前资料已交由桌面端接管，暂时不能写入工作目录外路径。' };
    }
    const auth = await gatewayForPathAuth.authorizeSessionPath(request);
    if (!auth.allowed) return auth;
    const innerCurrent = auth.isCurrent;
    const isCurrent = () =>
      toolOwnerCurrent()
      && pluginGateway === gatewayForPathAuth
      && !isBuiltinCallerBlocked(request.sessionId)
      && (request.operation !== 'write' || (!inputQueue.isHeldForDesktop() && inputQueue.profileHoldGeneration() === holdGen))
      && innerCurrent?.() !== false;
    if (!isCurrent()) {
      return { allowed: false, reason: '任务权限或资料状态已变化，这次越界路径授权已失效。' };
    }
    return { allowed: true, isCurrent };
  };
  activeSessionPathAuthorizer = sessionPathAuthorizer;
  setSessionPathAuthorizer(sessionPathAuthorizer);
  const docsProvider = createHostBuiltinDocsProvider({
    current: toolOwnerCurrent,
    profileHold: inputQueue.profileHoldReason,
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    onProfileHold: listener => profileHolds.subscribe(listener),
    isSharedGuest: isSharedGuestCaller,
    isCallerBlocked: isBuiltinCallerBlocked,
    platformClient: () => platformClient,
  });
  const sshProvider = createHostBuiltinSshProvider({
    profileDir: dataDir,
    current: toolOwnerCurrent,
    profileHold: inputQueue.profileHoldReason,
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    onProfileHold: listener => profileHolds.subscribe(listener),
    isSharedGuest: isSharedGuestCaller,
    isCallerBlocked: isBuiltinCallerBlocked,
    getSshRuntime: () => hostSsh,
    ensureManagement: () => ensureHostSshManagement({ hostSsh, ownerBoundary, sessionControlAdmission }, assertHostIpcWritable),
    admission: () => sessionControlAdmission?.current() ?? profileOccupancy.admission,
    taskWriteAdmission,
    noSessionReferences: id => assertNoSshSessionReferences(getCurrentDbClientSnapshot(), id,
      () => throwIpcError('OWNER_CHANGED', 'The local database changed')),
  });
  builtinDocsProvider = docsProvider;
  builtinSshProvider = sshProvider;
  ownerBoundary.onStop(() => {
    if (activeSessionPathAuthorizer === sessionPathAuthorizer && getSessionPathAuthorizer() === sessionPathAuthorizer) {
      setSessionPathAuthorizer(undefined);
    }
    docsProvider.close();
    sshProvider.close();
  });
  hostTools.providers.push(...platformTools.providers);
  hostTools.providers.push(...builtinDocsProvider.providers, ...builtinSshProvider.providers);
  hostTools.services.replace(hostTools.providers);

  const hasClaudeBinary = harnessBinaryAvailability['claude-code'];
  const hasCodexBinary = harnessBinaryAvailability.codex;
  const piBinary = harnessBinaryAvailability.pi;
  {
    const gateway = modelAccess!.gateway;
    let memoryReview: ReturnType<ReturnType<typeof createHostAgentGraph>['autoReview']['memoryReview']> | undefined;
    const memory = profileServices.memory({ userDataDir: dataDir, ownerId, review: {
      isOneShotRouteDisabled: agent => memoryReview?.isOneShotRouteDisabled(agent) ?? Promise.resolve(true),
      reviewOneShot: (...args) => memoryReview?.reviewOneShot(...args) ?? Promise.resolve(null),
    } });
    makerMemory = memory.manager;
    mcpRuntime = createHostMcpRuntime({ appServerIds: pluginGateway.appServerIds,
      getRemoteMcpBridgeToken: providerConfig.remoteBridgeToken });
    const hostModelRequestPolicy = createRuntimeModelRequestProxyPolicy({
      control: () => taskPlugins.getGhostRuntimePluginControl(),
      readSettings: (sessionId) => readRuntimePluginSettings(sessionId),
      diagnose: (stage, reason) => hostLog.info('model request plugin diagnostic', { stage, reason }),
    });
    if (hasCodexBinary) {
      activeCodexAvailable = true;
      codexRuntime = createHostCodexRuntime({ profileDir: dataDir, binaryPath: () => harnessBinaries.launchPath('codex'),
      sshCodex: hostSsh.codex,
      config: providerConfig, modelAccess: modelAccess!, groupStorage: { groups: hostProviderGroups, bindings: hostProviderBindings }, mcp: mcpRuntime,
      publish: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload }),
      isProfileHeld: () => inputQueue.isHeldForDesktop(),
      runtimeModelRequestPolicy: hostModelRequestPolicy,
    });
    }
    if (hasClaudeBinary || piBinary) {
      claudeProxy = createHostClaudeProxyRuntime({ profileDir: dataDir,
        gateway: () => modelAccess?.gateway ?? null,
        fastRequestPolicy: codexRuntime?.fastRequestPolicy ?? fastPoliciesWithoutCodex.requestPolicy,
        runtimeModelRequestPolicy: hostModelRequestPolicy,
        isOpenAiSubscriptionProviderId: id => providerConfig?.codexAccounts.isOpenAiSubscriptionProviderId(id) ?? false,
        subscriptions: codexRuntime?.subscriptions ?? null,
        resolveTaskId: createClaudeTaskLookup({
          activeTasks: () => agentGraph?.maker.listActiveSessions() ?? [],
          hostedTask: sdkSessionId => deviceLink?.resolveRemoteAgentClaudeSessionId(sdkSessionId),
        }),
      });
      await claudeProxy.ready();
    }
    const gatewayOwner = pluginGateway;
    const mcpProviders = await pluginGateway.prepareMcpProviders([...hostTools.providers, ...memory.providers({
      readsAccountHistory: hostTools.readsAccountHistory,
      deviceId: () => currentDeviceId ?? '',
      searchProviders: taskPlugins.searchGhostRuntimeMemories,
      beginWrite: memoryReceipts.beginWrite,
      beginRead: memoryReceipts.beginRead,
    }), orcaMcp.bridge, ...companionMcpProviders, pluginGateway.provider]);
    currentMcpProviders = mcpProviders;
    ownerMcpDuplicates = createHostMcpDuplicateChoices(pluginGateway.customMcp, {
      assertWritable: () => assertHostIpcWritable(),
    });
    refreshHostMakerMemorySettings(makerMemory, dataDir, ownerId);
    agentGraph = createHostAgentGraph({
      onWorktreeChanged: hibernation.onWorktreeChanged,
      llamaCppPreflight: localModels.forGraph(),
      deviceLink: () => deviceLink,
      deviceShareSession: createDeviceShareSessionPorts({
        profile: ownerScopedPath(dataDir, ownerId),
        getSession: id => agentGraph?.maker.getSession(id),
        current: () => activeOwnerScopeKey() === pluginOwner && !isAppSessionBoundaryPending(),
        async invoke(shareId, request) {
          if (!deviceLink) throw new Error('DEVICE_SHARE_UNAVAILABLE');
          return deviceLink.invokeDeviceShare(shareId, request);
        },
        request: (session, request, signal, isCurrent) =>
          interactionBroker.requestHost(session.id, request, signal, { session, isCurrent }),
      }),
      sharedModels: {
        source: sharedModelSource,
        realm: hostAccountRealm,
        writable: () => account.authenticated && !isAppSessionBoundaryPending() && !hostWriteRefusal(),
        held: () => inputQueue.isHeldForDesktop(),
        holdGeneration: () => inputQueue.profileHoldGeneration(),
        credentialConsentSkipped: (shareId) => {
          if (!account.authenticated || isAppSessionBoundaryPending()) return false;
          dropProviderShareGuestPrefsReadCache();
          return isProviderShareCredentialConsentSkipped(shareId);
        },
        canInheritProjectMemory: async (sessionId) => {
          const db = getCurrentDbClientSnapshot();
          if (!db || isAppSessionBoundaryPending()) return false;
          const surface = await resolveHelperSurface(db.client, sessionId).catch(() => 'restricted');
          return surface === 'default' && db === getCurrentDbClientSnapshot() && !isAppSessionBoundaryPending();
        },
      },
      readProviderGroupBinding: id => hostProviderBindings.readProviderGroupBinding(id),
      isProviderGroupTask,
      ...providerGroupCutover.graphPorts,
      appVersion: layout.version,
      onSessionClose: (id, close) => {
        if (!close.transient && (close.reason === 'requested' || close.reason === 'unexpected'))
          taskRuntimePlugins?.forgetSession(id);
        return platformTools?.closeSession(id);
      },
      toolLifecycleControl: taskPlugins.ghostToolLifecycleControl, ...pluginEvents.engine,
      codexRuntime,
      fastPolicies: hostFastPolicies(),
      sshCodex: hostSsh.codex,
      claudeProxy,
      providerConfig,
      mcpRuntime,
      resolveSessionEnvironment: resolveCompanionRuntimeEnvironment,
      servicePath,
      companion: createHostCompanionStart({
        getMaker: () => {
          if (!agentGraph) throw new Error('Companion runtime is unavailable');
          return agentGraph.maker;
        },
        getUserName: () => accountUser?.name,
        prepareSharedSkills: () => sharedGlobalSkills.ensureSharedGlobalSkills(),
        memoryIndex: async scope => (await memory.manager.getStore(scope)).getIndex(),
        providers: () => mcpProviders,
        managedSkills: gatewayOwner.managedSkills,
        builtinNames: gatewayOwner.customMcp.getBuiltinMcpServerNames,
        customServers: gatewayOwner.customMcp.listRuntimeGenerations,
        authority: botId => companionAssembly?.runtime()?.canRun(botId) === true,
        groupLaneAdmission: id => inputQueue.groupLaneAdmission(id),
        reconcile: (botId, check) => {
          const local = companionAssembly?.local();
          if (!local) throw new Error('Companion runtime is unavailable');
          return local.reconcile(botId, check);
        },
      }),
      orca: ownerOrca,
      readSessionForRun,
      isSessionInTurn: (id: string) => inputQueue.isTurnRunning(id),
      hasQueuedWorkerUserInput: id => inputQueue.hasQueuedWorkerUserInput(id),
      wakeSession: (id: string, reason: string) => inputQueue.wakeSession(id, reason),
      isProfileHeld: () => inputQueue.isHeldForDesktop(),
      profileHoldGeneration: inputQueue.profileHoldGeneration,
      assertWritable: () => {
        if (isAppSessionBoundaryPending()) {
          throwIpcError('OWNER_CHANGED', 'Active account is switching');
        }
        assertHostIpcWritable();
      },
      onNativeModelsChanged: providerId => {
        if (isAppSessionBoundaryPending()) return;
        const stamp = getActiveDataOwnerPushStamp();
        eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: { providerId }, ownerStamp: stamp });
        tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, { providerId }, stamp);
      },
      onPiPackagesChanged: () => {
        if (isAppSessionBoundaryPending()) return;
        const stamp = getActiveDataOwnerPushStamp();
        eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.PI_PACKAGES_CHANGED, payload: undefined, ownerStamp: stamp });
        tapWindowBroadcast(MAKER_PUSH.PI_PACKAGES_CHANGED, undefined, stamp);
      },
      ensureProviderCatalog: () => listProviders({ gateway: currentGateway(), ownerId: runtime.owner }),
      getGhostRosterPrompt: pluginGateway.rosterPrompt,
      observeEngineTurn: id => {
        const owner = plugins;
        return owner?.current() ? source => {
          if (owner === plugins && owner.current()) owner.recordPluginCall(id, 'engine-turn', source);
        } : undefined;
      },
      readInstalledPlugins: pluginGateway.installedPlugins,
      resolveLocalMcpDuplicateChoices: ownerMcpDuplicates.resolveLocalMcpDuplicateChoices,
      getManagedSkills: pluginGateway.managedSkills,
      resolveProviderRoute: createProviderRouteResolver({
        catalog: () => listProviders({ gateway, ownerId }),
        store: credentials,
        ownerId,
      }),
      binaryPath: hasClaudeBinary ? () => harnessBinaries.launchPath('claude-code') : null,
      codexBinaryPath: hasCodexBinary ? () => harnessBinaries.launchPath('codex') : undefined,
      piBinaryPath: piBinary ?? undefined,
      piKernelOfficialBaseUrl: process.env.XDT_CDN_BASE_URL,
      storage: sessionStorage,
      gateway,
      makerMemory,
      reportGatewayKeyRejected: key => modelAccess?.reportRejectedKey(key),
      readAuthRealm: () => account.realm,
      sharedGlobalSkills,
      expandRouteRef: hostModelGroups.expandAuxiliaryRouteRef,
      auxiliary: hostAuxiliaryModels,
      subagentRouteMembers: hostModelGroups.subagentRouteMembers,
      mcpProviders: mcpProviders,
      userDataDir: dataDir,
    });
    memoryReview = agentGraph.autoReview.memoryReview(memory.profileHold);
    agentGraph.autoReview.setContextResolver(createHostReviewContextResolver({
      acceptedInput: (id: string) => inputQueue.acceptedInputProvenance(id),
      orcaWorkerApproval,
      reviewOrcaLead: createOrcaLeadReviewContext({
        getOwner: () => toolOwnerCurrent() ? getCurrentDbClientSnapshot() : null,
        getSession: id => agentGraph?.maker.getSession(id),
        drainLeadHistory: id => inputQueue.drainHistory(id),
      }),
    }));
    attachAgentsToMakerMemory(makerMemory, agentGraph.instances);
    offMakerSessionClosed = runtimeSelection.attachMaker(agentGraph.maker);
    offOrcaLedgerSessionClosed = agentGraph.maker.on(event => {
      if (event.type === 'session:closed') ownerOrca.team.forgetSessionMemoryState(event.sessionId);
    });
    gitSnapshot = createHostGitSnapshot(agentGraph.maker);
    agentAuth = createHostAgentAuth({ maker: agentGraph.maker, nativeModels: providerConfig.nativeModelDiscovery, readApiKey: () => gateway?.credential ?? null,
      publish: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload }) });
    if (makerMemory.isEnabled()) await makerMemory.enable();
    runtime.agents = [...agentGraph.maker.listAvailableAgents()];
    runtime.agentLane = currentGateway() ? 'gateway-key' : 'claude-subscription';
    inputQueue.startIdleRelease();
  }
  if (hasClaudeBinary) {
    const ownerSession = activeOwnerScopeKey();
    const done = readClaudeSubscriptionState({ binary: () => tryLaunchHarnessPath('claude-code'), env: { PATH: process.env.PATH } })
      .then((state) => { if (activeOwnerScopeKey() === ownerSession) claudeState = state; })
      .catch((error: unknown) => {
        if (activeOwnerScopeKey() === ownerSession) claudeState = { error: error instanceof Error ? error.message : String(error) };
      })
      .finally(() => { if (claudeStartupProbe?.done === done) claudeStartupProbe = undefined; });
    claudeStartupProbe = { owner: ownerSession, done };
  }
  await plugins.reconcile();
  if (agentGraph) runtime.agents = [...agentGraph.maker.listAvailableAgents()];
  await pluginGateway.refresh();
  await startProfileCoexistence(dataDir, scanProfile);
  notifyProfileWritable();
  if (agentGraph) {
    const schedulerOwner = client;
    const startScheduler = async (): Promise<void> => {
      if (getCurrentDbClientSnapshot()?.client !== schedulerOwner || !agentGraph) return;
      if (isAppSessionBoundaryPending()) {
        const retry = setTimeout(() => { void startScheduler(); }, 250);
        retry.unref();
        return;
      }
      try {
        await hostScheduler.start({
          maker: agentGraph.maker,
          getDb: () => {
            if (getCurrentDbClientSnapshot()?.client !== client) throw new Error('Host account changed');
            return client.drizzle;
          },
          beforeDispatchUserTurn: async (id, signal) => {
            signal?.throwIfAborted();
            await inputQueue.beginHostTurn(id);
          },
          onUndispatchedUserTurn: id => {
            void inputQueue.cancelUndispatchedHostTurn(id).catch((error: unknown) =>
              hostLog.warn('scheduled task cancellation settlement failed', { sessionId: id, error }));
          },
          ...hostPrFollow.schedulerDeps,
        });
        if (runtime.state === 'ready' && !inputQueue.isHeldForDesktop() && (!telegram || telegram.isIngressOpen())) {
          flushScheduleNotifications();
        }
      } catch (error) {
        hostLog.warn('scheduler startup failed; Host remains available', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (getCurrentDbClientSnapshot()?.client !== schedulerOwner) return;
        await hostScheduler.stop().catch((stopError: unknown) => hostLog.warn('scheduler startup cleanup failed', {
          error: stopError instanceof Error ? stopError.message : String(stopError),
        }));
      }
    };
    await providerGroupCutover.ownerReady();
    await startScheduler();
    if (getCurrentDbClientSnapshot()?.client === schedulerOwner && agentGraph) {
      startupQueuedResumeRunner?.cancel();
      const resumeScope = activeOwnerScopeKey();
      const isCurrent = () =>
        getCurrentDbClientSnapshot()?.client === schedulerOwner &&
        agentGraph !== null &&
        activeOwnerScopeKey() === resumeScope &&
        !isAppSessionBoundaryPending() &&
        isHostRuntimeLivenessOpen({ localOwner, authClosed, shuttingDown }) &&
        !inputQueue.isHeldForDesktop();
      const runner = new StartupQueuedInputResumeRunner({
        isCurrent,
        listCandidateSessionIds: listResumableQueuedSessionIds,
        ensureQueueRestored: async (sessionId) => {
          await inputQueue.ensureQueueRestored(sessionId);
        },
        isEligible: async (sessionId) => {
          if (!isCurrent() || inputQueue.isTurnRunning(sessionId)) return false;
          const row = await getSessionRowSnapshot(sessionId);
          if (!row || row.status !== 'active' || !row.workingDir) return false;
          if (typeof row.activeTurnStartedAt === 'number' && row.activeTurnStartedAt > (row.lastTurnEndedAt ?? 0)) {
            return false;
          }
          if (row.orcaRole === 'worker' || !!parseOrcaRemoteLead(row.orcaRemoteLead)) return false;
          return !(await hasPendingStartupQueueError(sessionId)) && isCurrent()
            && !startupUsageLimitWaits.blocksStartupQueueResume(sessionId)
            && !startupNetworkWaits.blocksStartupQueueResume(sessionId);
        },
        resumeSessionQueue: (sessionId) => inputQueue.resumeRestoredQueueForStartup(sessionId),
        setTimer: (fn, delayMs) => {
          const timer = setTimeout(fn, delayMs);
          timer.unref?.();
          return timer;
        },
        clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: (message, fields) => hostLog.info(message, fields),
      });
      startupQueuedResumeRunner = runner;
      void runner.run().then(async () => {
        if (isCurrent()) {
          await peerCollabRecovery.runIfReady('startup');
        }
      }).catch((error: unknown) => {
        hostLog.warn('startup queued input auto-resume failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }
  void hostModelGroups.refresh();
  const telegramOwner = getCurrentDbClientSnapshot();
  const telegramGraph = agentGraph;
  const telegramStorage = sessionStorage;
  if (telegramOwner && telegramGraph) {
    const stamp = activeOwnerScopeKey();
    const telegramCurrent = () => getCurrentDbClientSnapshot() === telegramOwner && agentGraph === telegramGraph
      && activeOwnerScopeKey() === stamp && !isAppSessionBoundaryPending()
      && isHostRuntimeLivenessOpen({ localOwner, authClosed, shuttingDown });
    const officialIdentity = currentDeviceId;
    const officialCurrent = () => telegramCurrent() && hostDeviceIdentity.isRemoteIdentityReady() && currentDeviceId === officialIdentity;
    let officialEndpoints: ReturnType<typeof readAuthEndpoints> | undefined;
    const readOfficialEndpoints = () => officialEndpoints ??=
      readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global');
    const officialLease = sessionControlAdmission?.current();
    const officialAccount = resolveHostOfficialAccount(ownerId, Boolean(officialLease));
    if (!officialAccount) console.warn('[host] official IM channels are unavailable: this Host does not know its package region.');
    telegram = await initializeHostTelegramRuntime({
      profileDir: dataDir, ownerId, credentials, owner: telegramOwner,
      ownerRoot: ownerScopedPath(dataDir, ownerId), maker: telegramGraph.maker, input: inputQueue,
      selection: runtimeSelection, autoReview: telegramGraph.autoReview, interactions,
      feishuCompanions: hostFeishuCompanionPorts(() => companionAssembly,
        (config, override) => botModelChainStore.readEffectiveBotPrimaryRoute(config, undefined, { override })),
      onIngressReady: flushScheduleNotifications,
      isCurrent: telegramCurrent,
      taskDefaults: { owner: getActiveDataOwnerPushStamp, read: (signal, register) => platformClient?.readImTaskDefaults(signal, register) },
      onStatusInvalidated: provider => {
        if (telegramCurrent()) eventHub.publish({
          type: 'plugin_push', channel: HOST_IM_STATUS_INVALIDATED, ownerStamp: getActiveDataOwnerPushStamp(), payload: { provider },
        });
      },
      assertWritable() {
        const held = inputQueue.profileHoldReason();
        if (held) throw holdError(held);
      },
      listProviders: async withSideEffects => withSideEffects
        ? (await listProviders({ gateway: currentGateway(), ownerId })).providers
        : providerConfig?.publicViews(Boolean(currentGateway())) ?? [],
      listPluginEngineViews: () => pluginEngines?.list() ?? [],
      listPluginEngineViewsForAdmission: async (providerId, model) => pluginEngines ? listPluginEngineViewsForAdmission(providerId, model) : [],
      readGatewayKey: () => currentGateway()?.credential ?? null,
      pendingHandoff, createMessage: insertSessionMessage,
      sessionCreated: sessionDraftPorts.emitSessionCreated,
      publish: event => eventHub.publish(event),
      ...(telegramStorage && officialIdentity && officialAccount && { official: {
        admission: officialLease ?? undefined,
        isCurrent: officialCurrent,
        onStatusChanged: view => eventHub.publish({
          type: 'plugin_push', channel: HOOK_CONTROL_EVENT.STATUS_CHANGED,
          ownerStamp: getActiveDataOwnerPushStamp(), payload: view,
        }),
        ...officialAccount,
        openAuthorization: createOfficialAuthorizationOpener({
          isCurrent: officialCurrent, hasDesktop: () => server.hasNativeClient(),
          ownerStamp: getActiveDataOwnerPushStamp, publish: event => eventHub.publish(event),
          hint: message => console.warn(message),
        }),
        getSlackUrl: () => readOfficialEndpoints().slackHookWsUrl ?? '',
        getXUrl: () => readOfficialEndpoints().xHookWsUrl ?? '',
        getTelegramUrl: () => readOfficialEndpoints().telegramHookWsUrl ?? '',
        getFeishuUrl: () => readOfficialEndpoints().feishuHookWsUrl ?? '',
        getDiscordUrl: () => readOfficialEndpoints().discordHookWsUrl ?? '',
        getWecomUrl: () => readOfficialEndpoints().wecomHookWsUrl ?? '',
        getDingtalkUrl: () => readOfficialEndpoints().dingtalkHookWsUrl ?? '',
        getTaptapUrl: () => readOfficialEndpoints().taptapHookWsUrl ?? '',
        getAuthToken: async () => officialCurrent() ? currentSessionToken : null,
        refreshAuthToken: async () => officialCurrent() && await refreshAuthSession({ serverRejectedToken: true }) && officialCurrent(),
        deviceInfo: () => ({ deviceId: officialIdentity, deviceName: readHostDeviceName() }),
        createDraft: draft => telegramStorage.create(draft),
        touchUserSendInDb: touchUserSend,
        isBusyForArchive: isHostTaskBusyForArchive,
        ensureImWorktreeReady: async (id: string, dir: string) => {
          if (!dir.trim() || !officialCurrent()) return false;
          if (getManagedWorktreeBasePath(path.resolve(dir).replaceAll('\\', '/'))) {
            return await ensureHostManagedWorktreeReady(id, dir) === 'ready';
          }
          return (await ensureHostAttachedWorktreeReady(id, dir)).status === 'ready';
        },
        readHiddenProjects: () => currentProfileSettings().sidebar.hiddenProjectKeys,
        worktree: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(dataDir),
        subscribeProjectsChanged: notify => eventHub.subscribe((event: Record<string, unknown>) => {
          if (event.type === 'project_aliases_changed' ||
              (event.type === 'settings_changed' && event.domain === 'sidebar') ||
              (event.type === 'plugin_push' && event.channel === 'local-db:recent-workdirs:changed')) notify();
        }),
      } }),
    }, hostLog);
  }
  initHostUsageRuntime(pluginOwner);
  offClaudeSessionRouteChange?.();
  offClaudeSessionRouteChange = onClaudeSessionRouteChange((sessionId, route) => {
    if (activeOwnerScopeKey() !== pluginOwner || isAppSessionBoundaryPending()) return;
    eventHub.publish({
      type: 'plugin_push',
      channel: MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED,
      payload: { sessionId, route },
    });
  });
  if (!inputQueue.isHeldForDesktop()) await migrateAssembledBotResources(hostAssemblyContext).catch(reportSkillRecoveryError);
  runtime.state = 'ready';
  void providerConfig.nativeModelDiscovery.resume();
  hostCompanyTokenReporting.refresh();
  hostLearn.recover();
  recoverNativeSkillUninstalls?.(getActiveDataOwnerPushStamp(), instanceId).catch(reportSkillRecoveryError);
  recoverSkillInstalls?.(getActiveDataOwnerPushStamp()).catch(reportSkillRecoveryError);
  runtime.unavailable = null;
  runtime.unavailableMultipleAccounts = false;
  await telegram?.start();
  if (agentGraph && toolOwnerCurrent()) {
    if (!telegram) flushScheduleNotifications();
    void ownerOrca.restoreReportQueues();
    stopIdleImMaintenance?.();
    stopBotCanonicalRotation?.();
    const originalPlugins = plugins;
    currentProtection = id => !originalPlugins || originalPlugins !== plugins || projectWorktreeProtected(id);
    const cleanupPolicy = worktreeMaintenancePolicyStore(dataDir);
    stopIdleImMaintenance = startIdleWorktreeMaintenance(() => {
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || !toolOwnerCurrent()) return null;
      return {
        client: snapshot.client,
        hibernation,
        assertCurrent() {
          if (!toolOwnerCurrent() || getCurrentDbClientSnapshot() !== snapshot) throw new Error('Account changed');
          assertHostIpcWritable();
        },
        hasBinding: (id, location) => hasActiveHookBinding(id, location),
        projectProtected: projectWorktreeProtected,
        hasDraft: async id => (await getHostComposerDraft(id)).draft !== null,
        policy: () => getWorktreeAutoCleanupPolicy(cleanupPolicy),
      };
    });
    stopBotCanonicalRotation = startBotCanonicalRotationMaintenance(() => {
      const holdGeneration = inputQueue.profileHoldGeneration();
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || !toolOwnerCurrent()) return null;
      const assertCurrent = () => {
        if (!toolOwnerCurrent() || getCurrentDbClientSnapshot() !== snapshot) throw new Error('Account changed');
        if (inputQueue.profileHoldGeneration() !== holdGeneration) throw new Error('Profile hold changed');
        assertHostIpcWritable();
      };
      return {
        pendingHandoff,
        ensureQueueRestored: id => inputQueue.schedulerQueue().ensureQueueRestored(id),
        hasPendingInput: id => inputQueue.schedulerQueue().hasPendingInput(id),
        getScheduleReplyOrigins: () => scheduleReplyOrigins,
        onScheduleChanged: scheduleId => hostScheduler.getSchedulerIfInitialized()?.emit('changed', { type: 'changed', scheduleId }),
        client: snapshot.client,
        assertCurrent,
        assertWritable: assertCurrent,
        closeSession: companionProfilePorts.closeSession,
        onSessionPatched: (sessionId, patch) => eventHub.publish({ type: 'session_changed', sessionId, patch }),
        onBotProfileChanged: botId => publishCompanionProfileChanged(botId, 'updated'),
        hasDraft: async id => (await getHostComposerDraft(id)).draft !== null,
        log: companionProfilePorts.log,
      };
    }, {
      log: companionProfilePorts.log,
      readSettings: async () => (await readHostCollaborationSettings(profileDir)).botRotation,
    });
  }
  const accountEpoch = getActiveDataOwnerPushStamp().ownerGeneration;
  const accountRealm = account.realm;
  const originalRuntimeCurrent = () => isHostRuntimeLivenessOpen({ localOwner, authClosed, shuttingDown }) && toolOwnerCurrent()
    && runtime.state === 'ready' && activeOwner === ownerId && !!originalDatabase && originalDatabase.userId === ownerId
    && originalDatabase.client === client && originalDatabase === getCurrentDbClientSnapshot();
  const wave4Current = () => originalRuntimeCurrent() && account.realm === accountRealm && ownerDatabaseEpoch === databaseEpoch
    && modelAccess === originalModelAccess;
  productionOwner = startHostProductionOwnerWithLocalGroupRooms(completeWave4Startup, {
    current: wave4Current,
    ...wave4Wiring.startupSources({
      current: wave4Current, layout, credentials, modelAccess: originalModelAccess, config: providerConfig,
      modelGroups: hostModelGroups, fallback: runtimeSelection.maybeApplySessionRuntimeFallback,
      observeControl: runtimeSelection.broadcastBindingProjection, invalidateBot: publishCompanionProfileChanged,
      auxiliary: hostAuxiliaryModels, members: { ...sessionDirectoryPorts, getOrca: () => orca },
      plugins: () => plugins, deviceLink: () => deviceLink,
      market: pluginMarketApi, refresh: refreshAuthSession, invalidate: invalidateHostSession,
      groupEntry: () => groupEntry, idleMaintenance: () => stopIdleImMaintenance ?? null,
      background: getClaudeSessionBackgroundActivity, getScheduler: hostScheduler.getSchedulerIfInitialized,
      sessionCreated: sessionDraftPorts.emitSessionCreated,
      codexAuthInjection: () => codexRuntime?.proxy.getCodexProxyAuthInjectionState() ?? null,
    }),
    rotate(scope) {
      const assertBeforeCommit = () => {
        scope.assertBeforeCommit();
        if (modelAccess !== originalModelAccess) throwIpcError('PRECONDITION_FAILED', 'Model service retired');
        modelKeyWriter.assertCurrent();
      };
      return modelOperation.run(assertBeforeCommit, () =>
        originalModelAccess.rotateForOwner({ signal: scope.signal, assertBeforeCommit }, modelKeyWriter));
    },
    im: { official: captureOfficialIm },
  }, {
    ownerId, accountEpoch, accountRealm, fallbackRegion: resolveHostRegion, startupLease, originalDatabase,
    originalGraph: agentGraph, readCurrent: () => ({ graph: agentGraph, lease: runtimeAdmission }),
    queue: inputQueue as Pick<typeof taskWriteAdmission, 'profileHoldGeneration'>,
    worktrees: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(dataDir),
    assertWritable: assertHostIpcWritable, registerWave4OwnerPorts: wave4.registerOwnerPorts, captureWave4: wave4.capture,
    onCompensationError: error => hostLog.error('Rewind compensation failed', { error }),
    iconPartition: { credentials, outbound: hostOutbound.guardedOutboundFetch },
    orca: ownerOrca, drainHistories: inputQueue.drainHistories, closeRuntime: inputQueue.closeRuntime,
    disposeSession: async (id, options) => {
      const owner = activeOwnerScopeKey();
      const result = await inputQueue.disposeSession(id, options);
      if (options.deleted && owner === activeOwnerScopeKey()) releaseSharedWorkspace(id);
      return result;
    },
    clearSessionIntent: id => runtimeSelection.clearIntent(id),
    pinned: hostTaskSummary.pinned, markManuallyRenamed: id => hostAutoTitle.markManuallyRenamed(id),
    acknowledgeSessionRead: (id, intent) => deviceLink?.acknowledgeSessionRead(id, intent),
    regional: hostRegionalIm.startOwner({ credentials, current: wave4Current })?.regional,
  }, {
    translate: groupI18n.t,
    log: groupLog,
    deviceId: () => currentDeviceId,
    bindExecution: () => bindGroupExecution,
  });
  completeLiveStartup({ credentials, accountSnapshot: () => {
    if (accountUser?.id !== ownerId || !account.authenticated || account.realm !== accountRealm ||
      (accountRealm !== 'cn' && accountRealm !== 'global') || getActiveDataOwnerPushStamp().ownerGeneration !== accountEpoch)
      throwIpcError('PRECONDITION_FAILED', 'Account changed');
    return { owner: ownerId, generation: accountEpoch, realm: accountRealm, passportId: accountUser.passportId,
      savedAccounts: listSavedAccountsFromVault(readAuthAccountVaultFromStore(credentials),
        accountVaultKey(accountRealm, ownerId), !hostWriteRefusal() && !accountSwitcher.isBusy()) };
  }, current: originalRuntimeCurrent });
  selfHostedRelayOwner.bindOwnerRuntime({ credentials, current: originalRuntimeCurrent });
  if (localOwner) startupResume.start();
  resumeCompanionInvitations();
}

function projectWorktreeProtected(id: string) {
  return inputQueue.hasPendingQueuedWork(id) || interactionBroker.hasPending(id)
    || fileConfirmation.pendingSnapshots(id).length > 0 || (plugins?.authorization.bridge.pendingSnapshots(id).length ?? 0) > 0;
}

const { maintenance, lifecycle: maintenanceLifecycle, supervision: maintenanceSupervision } = assembleWorkspaceMaintenanceSupervision({
  supervision: {
    bootstrap: maintenanceBootstrap,
    profileDir,
    readOwnerStamp: () => readSessionOwnerStamp(),
    isAuthClosed: () => authClosed,
    stopThisInstance: () => stop(),
  },
  readScope: () => ({
    ownerStamp: getActiveDataOwnerPushStamp(),
    sessionMode: getActiveAppSession().mode,
    boundaryPending: isAppSessionBoundaryPending(),
    profileHeld: Boolean(hostWriteRefusal()) || inputQueue.isHeldForDesktop(),
    runtimeReady: runtime.state === 'ready',
    startupSettled,
    shuttingDown,
  }),
  isRemoteDaemonTransitioning: () => attachingDaemon !== null || retiringDaemon !== undefined,
  onSessionInvalidated: onAppSessionInvalidated,
  onProfileHold: profileHolds.subscribe,
  baseSources: {
    turn: () => agentGraph ? inputQueue.maintenanceTurns(listHostInTurnSessionIds()) : null,
    'queue-write': () => inputQueue.maintenanceWrites(),
    interaction: () => interactionBroker.blockingPendingCount(),
    scheduler: () => hostScheduler.maintenanceActiveCount(),
    background: () => {
      if (!agentGraph) return null;
      const sessions = new Set(listActiveClaudeBackgroundActivitySessions());
      for (const session of agentGraph.maker.listActiveSessions()) {
        if (session.listBackgroundTasks().length) sessions.add(session.id);
      }
      return sessions.size;
    },
    pi: () => hasActivePiSubagentRunsSync(path.join(resolveHostDataDir(), 'pi-agent-home'), { hostPid: process.pid }) ? null : 0,
    collaboration: () => orca?.maintenanceStarts() ?? null,
  },
  confirmations: {
    orca: () => orca?.maintenanceConfirmationCount() ?? 0,
    files: () => fileConfirmation.pendingSnapshots().length,
    plugins: () => plugins?.authorization.bridge.pendingSnapshots().length ?? 0,
  },
  wakeQueues: () => inputQueue.wakeAfterMaintenance(),
});

const eventHub = createEventHub();
const stopComposerDraftPush = publishHostComposerDraftChanges(event => eventHub.publish(event));
const projectSearch = assembleProjectSearch({
  currentOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
  held: () => inputQueue.isHeldForDesktop(),
  onHold: profileHolds.subscribe,
  session: getSessionRowSnapshot,
  localDevice: id => id === 'local' || id === currentDeviceId,
  binary: () => {
    if (!agentGraph) throw new Error('Host agent runtime unavailable');
    return agentGraph.getRipgrepBinaryPath();
  },
  logger: hostLog,
});
eventHub.subscribe(maintenance.onHostEvent);
const cloudGuestBinding = process.platform === 'linux' ? createCloudGuestBinding(() => {
  if (!deviceLink || !hostDeviceIdentity.isRemoteIdentityReady() || !account.authenticated || authClosed || shuttingDown ||
    isAppSessionBoundaryPending() || isHostProfileHeldSync() || accountUser?.membershipKind !== 'org') return null;
  const session = getActiveAppSession();
  return {
    runtime, databaseOwner: getCurrentDbClientSnapshot()?.userId,
    sessionOwner: session.mode === 'cloud' ? session.dataOwnerId : null,
    accountOwner: accountUser.id, realm: account.realm, deviceId: currentDeviceId,
    link: deviceLink, token: currentSessionToken,
  };
}, (realm, access, signal) => {
  confirmCloudGuestWhenOnline(() => readAuthEndpoints(realm).modelAccessApiBaseUrl ?? '', access, hostAuthFetch, signal);
}) : null;
if (cloudGuestBinding) {
  eventHub.subscribe(cloudGuestBinding.onEvent);
  profileWritableListeners.add(cloudGuestBinding.check);
}
const windowTerminalAssembly = assembleWindowTerminal({
  profileDir,
  assertNewWork: maintenance.assertAccepting,
  readOwnerStamp: getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  isHeldForDesktop: () => inputQueue.isHeldForDesktop(),
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  environmentForCwd: getMultiboxEnvForWorkingDir,
  publish: event => eventHub.publish(event),
});
maintenanceLifecycle.setWindowTerminal(windowTerminalAssembly.windowTerminal.service);
eventHub.subscribe((event: { type?: string }) => {
  if (event.type !== 'auth_changed') return;
  hostProviderUse?.resumed(false);
  hostPeerInbox?.noteChanged();
  hostAvailabilityRevocation?.trigger();
});
profileWritableListeners.add(() => {
  hostProviderUse?.resumed(false);
  hostPeerInbox?.noteChanged();
  void providerConfig?.nativeModelDiscovery.onProfileWritable();
});
profileHolds.subscribe(() => {
  if (inputQueue.isHeldForDesktop()) providerConfig?.nativeModelDiscovery.pauseForHold();
});
const taskTags = createTaskTagService({
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  broadcastSessionPatched: (sessionId, patch, scope) => {
    if (scope && !isDataOwnerBroadcastScopeCurrent(scope)) return;
    eventHub.publish({ type: 'session_changed', sessionId, patch });
  },
  tapWindowBroadcast: (_channel, payload, ownerStamp) => {
    eventHub.publish({ type: 'task_tags_changed', payload, ownerStamp });
  },
});
const sessionDraftPorts = {
  emitSessionCreated: (sessionId: string) => eventHub.publish({ type: 'session_changed', action: 'create', sessionId }),
  emitSessionListChangedLocally: (sessionId: string) => eventHub.publish({ type: 'session_changed', action: 'delete', sessionId }),
  notifyPluginSessionCreated: (input: { sessionId: string; workdir?: string }) => eventHub.publish({ type: 'session_created', ...input }),
};
setOnSessionTurnEndedPersisted(
  (sessionId, patch, capturedScope) => {
    if (capturedScope && !isDataOwnerBroadcastScopeCurrent(capturedScope as ReturnType<typeof captureDataOwnerBroadcastScope>)) return;
    eventHub.publish({ type: 'session_changed', sessionId, patch });
  },
  captureDataOwnerBroadcastScope,
);
setSessionOpeningModelAdmission(async body => {
  if (isPluginEngineKind(body.agentKind)) {
    if (!body.agentDeviceId && !body.remoteHostId) await refreshPluginEngineModelsForAdmission(body.providerId, body.model);
    return admitPluginEngineSession(
      body,
      getPluginHarnessRegistry().list(),
      pluginEngineModelsOf,
      pluginEngineSettingsOf,
      undefined,
      readModelDisableOverrides(),
    );
  }
  const kind = body.agentKind === 'cc' ? 'claude-code' : body.agentKind;
  const snapshot = await listProviders({ gateway: currentGateway(), ownerId: runtime.owner });
  const execution = resolveSessionExecutionSelection({
    selection: body,
    availableAgents: agentGraph?.agents ?? [],
    availableModels: snapshot.providers.flatMap(provider => kind ? provider.models[kind] ?? [] : []),
    providerRouting: buildLocalProviderRoutingContext(snapshot.providers),
    hasCindyAiApiKey: currentGateway() !== null,
  });
  return { ...body, ...execution, effort: execution.effort ?? '',
    agentKind: execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind };
});
const providerGroupCutover = createHostProviderGroupCutover({
  queue: () => inputQueue as unknown as HostProviderGroupRecoveryQueue,
  getSession: id => agentGraph?.maker.getSession(id),
  usageWaits: () => startupUsageLimitWaits,
  usage: () => hostUsageService,
  deviceLink: () => deviceLink,
  goal: () => hostGoal,
  companionShadow: () => hostCompanionShadow(),
  surfaced: (sessionId, detail) => { eventHub.publish({ type: 'auto_resume_error_surfaced', sessionId, detail }); },
  log: hostLog,
});
const { groups: hostProviderGroups, bindings: hostProviderBindings } = providerGroupCutover.storage;
const fastPoliciesWithoutCodex = createHostSubscriptionFastPolicies({ groups: hostProviderGroups, bindings: hostProviderBindings });
const hostFastPolicies = () => codexRuntime?.fastPolicies ?? fastPoliciesWithoutCodex.policies;
const { assertProviderExecutionSupported, isProviderGroupTask } = providerGroupCutover;
const readSessionForRun = createHostSessionReader(botId => companionAssembly?.runtime()?.canRun(botId) === true,
  id => !!inputQueue.groupLaneAdmission(id));
const interactionBroker = createInteractionBroker({
  hub: eventHub,
  onPendingInteraction: (sessionId: string) => inputQueue.wakePresetSilentTurnForInteraction(sessionId),
  onBlockingInteractionResolved: (sessionId: string) => inputQueue.onInteractionResolved(sessionId),
});
const asyncQuestions = wireAsyncUserQuestions({
  isReady: () => runtime.state === 'ready',
  isBoundaryPending: isAppSessionBoundaryPending,
  getInputQueue: () => inputQueue,
  getSession: id => agentGraph?.maker.getSession(id),
  interactionBroker,
  attachments: {
    ingestChatImageBuffer: params => hostChatAttachments.ingestChatImageBuffer(params),
    ingestChatImageFromPath: params => hostChatAttachments.ingestChatImageFromPath(params),
    onPersistFailure: info => hostLog.warn('Failed to persist ask_user_question image attachment', info),
  },
});
const fileConfirmation = new GhostGrantConfirmBridge({
  broadcast: (channel, payload) => eventHub.publish({
    ...(payload as Record<string, unknown>),
    type: channel === MAKER_PUSH.INTERACTION_REQUEST ? 'interaction_request' : 'interaction_dismissed',
  }),
});
const interactions = {
  ...interactionBroker,
  hasPendingBlocking: (sessionId: string) => interactionBroker.hasPendingBlocking(sessionId)
    || (orca?.pendingConfirmations(sessionId)?.length ?? 0) > 0
    || fileConfirmation.pendingSnapshots(sessionId).length > 0
    || (plugins?.authorization.bridge.pendingSnapshots(sessionId)?.length ?? 0) > 0,
  pending: (sessionId: string) => [...interactionBroker.pending(sessionId),
    ...(orca?.pendingConfirmations(sessionId) ?? []).map(({ request }) => ({ requestId: request.requestId, request })),
    ...fileConfirmation.pendingSnapshots(sessionId).map(({ request }) => ({ requestId: request.requestId, request })),
    ...(plugins?.authorization.bridge.pendingSnapshots(sessionId) ?? []).map(({ request }) => ({ requestId: request.requestId, request }))],
  respond: async (
    sessionId: string | null,
    requestId: string,
    decision: unknown,
    origin?: { trustedLocalRenderer?: boolean; remote?: boolean },
  ) => {
    const orcaDecision = orca?.respond(sessionId, requestId, decision);
    if (orcaDecision !== undefined) return orcaDecision;
    const pending = fileConfirmation.pendingSnapshots().find(item => item.request.requestId === requestId);
    if (pending) return (!sessionId || sessionId === pending.sessionId) && !isAppSessionBoundaryPending()
      && fileConfirmation.resolve(requestId, decision);
    const setup = plugins?.authorization.bridge.pendingSnapshots().find(item => item.request.requestId === requestId);
    if (setup) {
      const command = parseGhostSetupInteractionCommand(decision);
      return Boolean(command && (!sessionId || sessionId === setup.sessionId) && !isAppSessionBoundaryPending()
        && plugins?.authorization.bridge.resolve(requestId, command));
    }
    const asyncResult = await asyncQuestions.respondIfAsyncQuestion({
      sessionId,
      requestId,
      decision,
      trustedLocalRenderer: origin?.trustedLocalRenderer === true,
      remote: origin?.remote === true,
    });
    if (asyncResult !== null) return asyncResult.accepted;
    return interactionBroker.respond(sessionId, requestId, decision);
  },
  detach: (id: string, reason?: string) => {
    orca?.detach(id);
    fileConfirmation.cleanupForSession(id, 'session_aborted');
    plugins?.authorization.bridge.cleanupForSession(id, 'session_aborted');
    interactionBroker.detach(id, reason);
  },
  cancelHostWaits: (id: string) => {
    orca?.detach(id);
    fileConfirmation.cleanupForSession(id, 'session_aborted');
    plugins?.authorization.bridge.cleanupForSession(id, 'session_aborted');
  },
};
const hostHasPendingInteraction = (id: string) => interactionBroker.hasPending(id)
  || fileConfirmation.pendingSnapshots(id).length > 0
  || (plugins?.authorization.bridge.pendingSnapshots(id).length ?? 0) > 0;
const insertSessionMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot,
  publish: (event: unknown) => {
    eventHub.publish(event);
    const message = event as { type?: string; sessionId?: string; message?: { role?: string } };
    if (message?.type === 'message_created' && message.sessionId && ['assistant', 'user'].includes(message.message?.role ?? ''))
      companionAssembly?.runtime()?.onMessage(message.sessionId);
  },
});
const generatedImages = createHostGeneratedImages({
  createMessage: (sessionId, body, opts) => insertSessionMessage(sessionId, body, opts),
  publish: (event: unknown) => eventHub.publish(event),
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  isClosing: () => ownerBackgroundDrain.closing,
  registerProfileRelease: resumeRecovery => { resumeGeneratedImageRecovery = resumeRecovery; },
});

const messageRecovery = createHostMessageRecovery({ getOwner: getCurrentDbClientSnapshot,
  publish: (event: unknown) => eventHub.publish(event) });

setSessionRouteLockImplementation(withSendToSessionLock);
bindTaskRestoreRetention();
const taskRestore = createHostTaskRestore({ getOwner: getCurrentDbClientSnapshot,
  isHeldForDesktop: () => inputQueue.isHeldForDesktop(),
  publish: event => eventHub.publish(event) });

const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot,
  publish: event => eventHub.publish(event), log: createLogger('agent-handoff-pending') });
const OPEN_CONTEXT_RECOVERY_KINDS: ReadonlySet<ContextRecoveryKind> = new Set(['context-overflow']);
const contextRecovery = createHostContextRecoveryWiring({
  openKinds: OPEN_CONTEXT_RECOVERY_KINDS,
  getGraph: () => agentGraph,
  persistMessage: (...args) => insertSessionMessage(...args),
  publish: event => eventHub.publish(event),
  pendingHandoff,
  log: createLogger('context-recovery'),
  rehydrateColdPiRuntimeForWindowVerification: sessionId => runtimeSelection.rehydrateColdPiRuntimeForWindowVerification(sessionId),
});
const isSessionTurnPendingCompletion = (id: string): boolean => agentGraph?.maker.getSession(id)?.isTurnRunning() === true
  || inputQueue.isTurnRunning(id) || inputQueue.isTurnRecovering(id);
const hostAutoTitle = createHostAutoTitle({
  getAutoReview: () => agentGraph?.autoReview ?? null,
  getMaker: () => agentGraph?.maker ?? null,
  profileHoldReason: () => inputQueue.profileHoldReason(),
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  hasEnabledUserMessageHookGhost: () => Boolean(plugins?.taskPlugins.hasEnabledUserMessageHookGhost()),
  drainHistories: () => inputQueue.drainHistories(),
  isSessionTurnPendingCompletion,
  publish: event => eventHub.publish(event),
});
eventHub.subscribe(hostAutoTitle.observe);
installTaskTitleWriter(hostAutoTitle.createdTaskTitleWriter);
const hostTaskSummary = createHostTaskSummary({
  getAutoReview: () => agentGraph?.autoReview ?? null,
  getMaker: () => agentGraph?.maker ?? null,
  profileHoldReason: () => inputQueue.profileHoldReason(),
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  isSessionTurnPendingCompletion,
  publish: event => eventHub.publish(event),
});
const hostModelGroups = createHostModelGroups({
  listProviderViews: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
  listLocalAgents: () => agentGraph?.agents ?? [],
  runningSessions: () => agentGraph?.maker.listActiveSessions().filter(session => session.isTurnRunning()) ?? [],
  readPricing: async () => ({
    gateway: await usagePricing.getGatewayModelPricing().catch(() => null),
    reference: usagePricing.readReferenceModelPricing(),
  }),
  createDbMessage: (sessionId, body) => insertSessionMessage(sessionId, body),
  hasLiveSession: id => !!agentGraph?.maker.getSession(id),
  rebuildForAccountChange: async (id, assertCurrent) => {
    const recovery = inputQueue.contextRecoveryRollover();
    if (!recovery || inputQueue.isTurnRunning(id)) throwIpcError('PRECONDITION_FAILED', 'Session recovery is unavailable');
    await recovery.prepareNativeSessionRecovery(id, 'retain-route', assertCurrent, undefined,
      { accountSelection: true, replay: inputQueue.accountSelectionReplay(id) });
  },
  readPendingSessionTarget: (sessionId) => runtimeSelection.readPendingTarget(sessionId),
  markPendingModelGroupPick: (sessionId, pickedKey) => runtimeSelection.markPendingModelGroupPick(sessionId, pickedKey),
  onBindingChanged: (sessionId) => runtimeSelection.broadcastBindingProjection(sessionId),
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  providerUseFor: (providerId, agentDeviceId) => hostProviderUse?.decisionFor(providerId, agentDeviceId) ?? null,
});
botModelChainStore.setBotModelGroupPreview(async (id, options) => {
  const pick = await hostModelGroups.pickModelGroupRoute(id, botModelGroupPreviewOptions(options));
  return pick && modelGroupCandidateRoute(pick.route, id, pick.route.effort);
});
let hostWorktreeLifecycle: HostWorktreeLifecycle | null = null;
let hostWorktreeProvisioning: HandoffProvisioningService | null = null;

const touchUserSend = createHostTouchUserSend({
  getOwner: getCurrentDbClientSnapshot,
  publish: event => eventHub.publish(event),
  broadcastRecentWorkdirsChanged: createRecentWorkdirsChangedPush(event => eventHub.publish(event)),
});
const ensureHostManagedWorktreeReady = (sessionId: string, workingDir: string) =>
  (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir)).ensureReadyForSend(sessionId, workingDir, {
    owner: getActiveDataOwnerPushStamp(),
    client: getCurrentDbClientSnapshot(),
    assertWritable: assertHostIpcWritable,
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  });
const ensureHostAttachedWorktreeReady = (sessionId: string, workingDir: string) =>
  (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir)).ensureAttachedReadyForSend(sessionId, workingDir, {
    owner: getActiveDataOwnerPushStamp(),
    client: getCurrentDbClientSnapshot(),
    assertWritable: assertHostIpcWritable,
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  });
const sessionControlAdmission = createSessionControlAdmission(runtimeAdmission,
  () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
const inputQueue = createInputQueue({
  ...providerGroupCutover.queuePorts,
  getLocalDeviceId: () => currentDeviceId,
  sessionControlAdmission,
  restoreManagedWorktree: ensureHostManagedWorktreeReady,
  maintenance,
  ensureAttachedWorktreeReady: ensureHostAttachedWorktreeReady,
  memoryReceipts,
  onTurnDone: hostTaskSummary.turnDone,
  onSessionCleared: (sessionId: string) => { companionAssembly?.runtime()?.onMessage(sessionId); },
  beforeProfileReopen: () => {
    hostPrFollow.writesReopening();
    const ownerId = getActiveAppSession().dataOwnerId;
    if (makerMemory && ownerId) refreshHostMakerMemorySettings(makerMemory, profileDir, ownerId);
  },
  beforeGoalStop: (id: string) => hostGoal.beforeStop(id),
  goalInputIdle: (id: string) => { hostGoal.inputIdle(id); hostPrFollow.sessionIdle(id); },
  retireGoals: () => { hostGoal.retire(); },
  isLearnRevisionIsolated: (id: string) => hostLearn.isRevisionIsolated(id),
  assertLearnRevisionSendAvailable: (id: string) => hostLearn.assertRevisionSendAvailable(id),
  supportsDeviceAgent: true,
  renewSharedModelTask: (route: ShareTaskRoute, turn: ShareTaskTurnScope) => {
    if (!agentGraph?.sharedModelTasks) throw new Error('Agent runtime is not ready');
    return agentGraph.sharedModelTasks.renew(route, turn);
  },
  isWorktreeProvisioningBlocked: (id: string) => hostWorktreeProvisioning?.isBlocked(id) ?? false,
  resumeInterruptedScheduleRun: (id: string, enqueue: Parameters<typeof hostScheduler.resumeInterruptedScheduleRun>[1]) =>
    hostScheduler.resumeInterruptedScheduleRun(id, enqueue),
  getOrca: () => orca,
  isOrcaPeerCollabEnabled: () => getHostOrcaPeerCollabSettingsService(profileDir).isEffectiveEnabled(),
  checkTurnProvider: (session: Session) => agentGraph?.checkTurnProvider(session),
  readModelGroupAutoSwitchMode: hostModelGroups.readAutoSwitchMode,
  onModelGroupSessionAttached: hostModelGroups.sessionStart.attach,
  onModelGroupDispatched: hostModelGroups.sessionStart.dispatched,
  getTaskRuntimePlugins: () => taskRuntimePlugins,
  prepareDeviceLinkAutoTitle: (sessionId: string, queued: any) => hostAutoTitle.prepareDeviceLinkAutoTitle(sessionId, queued),
  getOwner: getCurrentDbClientSnapshot,
  readOwnerStamp: getActiveDataOwnerPushStamp,
  usage: usageRecording,
  touchSessionActivity: createHostSessionActivity({ getOwner: getCurrentDbClientSnapshot, publish: event => eventHub.publish(event) }),
  ...hostRuntimeSelectionQueueHooks(() => runtimeSelection, {
    isSessionRestarting: (id: string) =>
      (agentGraph?.gatewayRestart.isSessionRestarting(id) ?? false)
      || (agentGraph?.deferredCodexRestart.isSessionRestarting(id) ?? false),
    afterTurnSettled: (sessionId: string) => {
      if (!inputQueue.isTurnRunning(sessionId)) {
        platformTools?.browser.clearEmbeddedBrowserMarksForSession(sessionId);
      }
      agentGraph?.gatewayRestart.onSessionSettled();
      agentGraph?.deferredCodexRestart.onSessionSettled();
      void hostSsh?.management?.afterTurnSettled().catch(() => {});
    },
  }),
  restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend,
  promoteProjectQuery: (id: string, signal?: AbortSignal, requestedDir?: string): Promise<string | undefined> => {
    if (!agentGraph) throw new Error('Agent runtime is not ready');
    const generation = inputQueue.profileHoldGeneration();
    const lifecycle = () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir());
    return promoteProjectQuery(id, signal, {
      requestedDir, maker: agentGraph.maker, pending: pendingHandoff, routeHeld: true,
      assertCurrent() {
        assertHostIpcWritable();
        if (generation !== inputQueue.profileHoldGeneration()) throw new Error('Host profile changed');
      },
      worktree: assertWriteAllowed => ({
        getForSession, listAll, resolveCommit: revParseCommit, ...hostHandoffSourceResolvers,
        detectCwd: lifecycle().detect, listBranches: lifecycle().listBranches, suggestName: lifecycle().suggestName,
        createWorktree: (req, opts) => lifecycle().createWorktree(req, {
          ...opts, awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed,
        }),
      }),
      discard: (directory, guards) => lifecycle().discardPrecreatedWorktree(id, directory, guards),
      activated: patch => {
        inputQueue.updateQueuedWorkingDir(id, patch.workingDir);
        eventHub.publish({ type: 'session_changed', action: 'update', sessionId: id, patch });
      },
    });
  },
  resolveSessionReferences: (refs: Parameters<typeof resolveSessionReferencesWithPorts>[1], options: Parameters<typeof resolveSessionReferencesWithPorts>[2]) =>
    resolveSessionReferencesWithPorts({
      getSelfDeviceId: () => currentDeviceId ?? '',
      invokeRemote: async () => ({ ok: false, error: { code: 'NOT_CONNECTED', message: 'Host has no Device Link' } }),
    } as Parameters<typeof resolveSessionReferencesWithPorts>[0], refs, options),
  readClaudeIdleMinutes: () => readClaudeIdleMinutesFrom(profileDir),
  readOrcaWorkerIdleMinutes: async () => (await readHostCollaborationSettings(profileDir)).workerIdleReleaseMinutes,
  hasPendingOrcaWorkerReport: (sessionId: string) => orca?.team.hasPendingWorkerReport(sessionId) === true,
  publishOrcaWorkerChanged: (leadSessionId: string) => orca?.publishWorkerChanged(leadSessionId),
  pendingHandoff,
  ...contextRecovery,
  createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => createHostAttachments({
    getOwner: getCurrentDbClientSnapshot, assertCurrent, remoteAttachments: hostRemoteAttachments.attachmentsPort,
  }),
  interactions,
  bindAsyncQuestionDispatcher: (session: Session) => asyncQuestions.bindSession(session),
  getMaker: () => {
    if (!agentGraph) throw new Error('agent runtime is not ready');
    return agentGraph.maker;
  },
  getGitSnapshot: () => gitSnapshot,
  hub: eventHub,
  reportAgentCindyGatewayKeyRejected: () => modelAccess?.reportCurrentKeyRejected(),
  readSession: readSessionForRun,
  groupCardsActive: () => groupEntry?.executionReady() === true,
  onGroupTerminal: (terminal: Parameters<NonNullable<typeof groupEntry>['settleLaneTurn']>[0]) => {
    void groupEntry?.settleLaneTurn(terminal)?.catch(error => groupLog.warn('Host group terminal failed', chatErrorDiagnostic(error)));
    void productionOwner?.settleLocalGroupTurn?.(terminal).catch(error => groupLog.warn('Host local group terminal failed', chatErrorDiagnostic(error)));
  },
  mayStartCompanionDispatch: (id: string) => companionAssembly?.mayDispatch(id) !== false,
  assertProviderExecutionSupported,
  readSessionExtraDirs: readSessionExtraDirsFromDb,
  readSessionWritableDirs: readSessionWritableDirsFromDb,
  readMcpAppModelContext: async (id: string) => (await pluginGateway?.modelContext(id))
    ?? { text: '', async assertCurrent() {}, consume() {} },
  ackInterruptedTurnDispatched: ackSessionTurnEndedDurable,
  ...messageRecovery,
  persistMessage: insertSessionMessage,
  deliverCodexGeneratedImage: generatedImages.deliverCodexGeneratedImage,
  persistQueueSnapshot: saveAgentInputQueueSnapshot,
  loadQueueSnapshot: loadAgentInputQueueSnapshotState,
  getPersistedClientIds: getPersistedInputClientIds,
  readPersistedInputReceipts: readPersistedInputReceiptStates,
  hasAnyPersistedMessage: hasAnyPersistedSessionMessage,
  markStarted: markSessionTurnStartedDurable,
  markEnded: (sessionId: string, endedAt: number, assertAdmission?: () => void, assertUndispatchedCurrent?: () => void) => assertAdmission
    ? markGoalTurnEndedDurable(sessionId, endedAt, assertAdmission)
    : markSessionTurnEndedDurable(sessionId, endedAt, assertUndispatchedCurrent),
  hasAssistantProgressAfter: hasAssistantProgressAfterMessage,
  getRecoveryContextSnapshot,
  loadClearBoundary: async (sessionId: string) => {
    const [row] = await getDbClient().drizzle.select({ clearedAt: sessionTable.clearedAt })
      .from(sessionTable).where(eq(sessionTable.id, sessionId)).limit(1);
    if (!row) throw new Error('session not found');
    return row.clearedAt;
  },
  touchUserSend,
  getScheduler: () => hostScheduler.mcp.getScheduler(),
  onQuietSilentTurnArchive: (
    sessionId: string,
    policy: { startedAtMs: number; priorArchivedAt?: number | null; priorHeldClientIds?: ReadonlySet<string> },
    _turnToken: string,
    excludeRunId?: string,
    attempt?: QuietArchiveAttempt,
  ) => {
    const owner = getCurrentDbClientSnapshot();
    const ownerScope = activeOwnerScopeKey();
    const archive = createHostQuietRunArchive({
      assertOwner: () => {
        if (!owner || getCurrentDbClientSnapshot() !== owner || activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending()) {
          throw new Error('The Host account is not ready');
        }
      },
      isProfileHeld: () => inputQueue.isHeldForDesktop(),
      getLiveSession: id => agentGraph?.maker.getSession(id),
      lastUserActionAt: id => inputQueue.schedulerQueue().getLastUserActionAt(id),
      priorHeldClientIds: policy.priorHeldClientIds,
      isBusy: id => inputQueue.schedulerQueue().isSessionBusy(id, policy.priorHeldClientIds),
      hasPendingInput: id => inputQueue.schedulerQueue().hasPendingInput(id, policy.priorHeldClientIds),
      hasInflightScheduledRun: (id, excludeRunId) => hostScheduler.hasInflightRunForSession(id, excludeRunId),
      flushQueueSnapshots: id => inputQueue.flushQueueSnapshots(id),
      shouldKeepOpen: shouldKeepSilentDispatchOpen,
      publish: (id, archivedAt) => eventHub.publish({
        type: 'session_changed', action: 'update', sessionId: id, status: 'archived',
        patch: { status: 'archived', archivedAt: archivedAt === null ? null : new Date(archivedAt).toISOString(),
          snoozedAt: null, snoozedUntil: null },
      }),
    });
    const writableAttempt = attempt && {
      ...attempt,
      isCurrent: () => attempt.isCurrent() && !inputQueue.isHeldForDesktop(),
    };
    void archive.archiveIfUntouched(sessionId, policy.startedAtMs, policy.priorArchivedAt ?? null, excludeRunId, writableAttempt)
      .catch((error: unknown) => {
        hostLog.warn('host quiet silent-turn archive failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        attempt?.finish();
        deviceLink?.releaseSilentTurnHold(sessionId);
      });
  },
  onPresetSilentTurnNotified: (sessionId: string) => {
    void touchUserSend(sessionId).catch(() => undefined);
  },
  recordTurnInboxPolicy: (sessionId: string, policy: unknown) => {
    void recordSessionTurnInboxPolicy(sessionId, parseTurnInboxPolicy(policy));
  },
  onSilentTurnSettled: (sessionId: string) => {
    deviceLink?.releaseSilentTurnHold(sessionId);
  },
  sent: (sessionId: string) => commitProvisionalSession(sessionId, sessionDraftPorts),
});
queueHeldForDesktop = () => inputQueue.isHeldForDesktop();
eventHub.subscribe((event: { type?: string; sessionId?: unknown }) => {
  const sessionId = event.sessionId;
  if (event.type === 'interaction_dismissed' && typeof sessionId === 'string') {
    queueMicrotask(() => inputQueue.refreshTailRecovery(sessionId));
  }
});
const scheduleAgentLocation = createHostScheduleAgentLocation(() => deviceLink);
const hostAccountRealm = () => account.realm === 'cn' || account.realm === 'global' ? account.realm : null;
const sharedModelSource = createHostSharedModelSource({
  serverApi,
  account: () => account,
  deviceId: () => currentDeviceId,
  deviceLink: () => deviceLink,
  passportId: () => accountUser?.passportId,
  holdGeneration: () => inputQueue.profileHoldGeneration(),
  isProfileHeld: () => inputQueue.isHeldForDesktop(),
  onProfileHold: profileHolds.subscribe,
  warn: code => hostLog.warn('shared model source degraded', { code }),
});
const sharedModelGroupPort = createHostSharedModelGroupPort(() => agentGraph?.sharedModelTasks);
const taskAgentLocation = createHostTaskAgentLocation(scheduleAgentLocation, sharedModelSource.location);
eventHub.subscribe((event: ShareTaskSessionChange) => {
  const sessionId = sessionLeavingShare(event);
  if (sessionId !== null) agentGraph?.sharedModelTasks?.release(sessionId);
});
function readPluginSkillProjection(check?: () => void): SharedWiringServices['pluginSkillProjection'] {
  if (isAppSessionBoundaryPending() || !pluginManager) return undefined;
  const ownerScope = activeOwnerScopeKey();
  const manager = pluginManager;
  try {
    check?.();
    return {
      skillsRoot: path.join(manager.approvalStateRoot(), 'agent-skills', 'skills'),
      resolveStoragePart: (identity) => {
        if (
          isAppSessionBoundaryPending() ||
          activeOwnerScopeKey() !== ownerScope ||
          pluginManager !== manager
        ) {
          return null;
        }
        try {
          check?.();
          return manager.resolveConfirmedSkillProjectionStoragePart(identity);
        } catch {
          return null;
        }
      },
    };
  } catch {
    return undefined;
  }
}
const publishScheduleEvent: Parameters<typeof createHostScheduler>[0]['publish'] = event => {
  if (isAppSessionBoundaryPending()) return;
  const stamp = getActiveDataOwnerPushStamp();
  if (!stamp.dataOwnerId) return;
  eventHub.publish({ type: 'schedule_event', event, ownerStamp: stamp });
};
const flushScheduleNotifications = () => {
  void hostScheduler.flushPendingNotifications().catch((error: unknown) =>
    hostLog.warn('pending schedule notification flush failed', { error }));
};
bindHostScheduleChanged(publishScheduleEvent);
const hostScheduler = createHostScheduler({
  maintenance, automationAccount: pluginAutomationAccount,
  agentLocation: scheduleAgentLocation,
  pluginCheck: {
    readiness: id => plugins?.controlPointReadiness(id) ?? null,
    screen: (...args) => {
      if (!plugins) throw new Error('Host plugin runtime not ready');
      return plugins.taskPlugins.screenGhostControlPoint(...args);
    },
    resolve: id => {
      if (!plugins) throw new Error('Host plugin runtime not ready');
      return plugins.taskPlugins.resolveGhostControlPointPlugin('will-schedule-run', id);
    },
  },
  profileHold: inputQueue.profileHoldReason,
  profileHoldGeneration: inputQueue.profileHoldGeneration,
  workingDirectory: hostSchedulerWorkingDirectoryPorts(() => inputQueue.workingDirectoryRecovery()),
  getGroupChatService: () => groupEntry?.agentTools,
  listScheduleGroupRooms: async () => await groupEntry?.listScheduleGroupRooms() ?? [],
  notifications: () => hostScheduleNotifications(hostAssemblyContext, () => telegram, () => runtime.state !== 'ready'),
  githubEventsHealthy: url => wiredMaintenance.githubEventsHealthy(url),
  resolvePluginSkillProjection: readPluginSkillProjection,
  pluginEventSources: async () => hostPluginEventSources(plugins),
  webhookStatus: schedule => wiredMaintenance.capture()?.webhookStatus(schedule) ?? null,
  provisionDedicatedSession: createDedicatedScheduleSessionProvisioner({
    captureBotCreation: async (_sourceSessionId, botId, assertOwner) => {
      assertOwner();
      const root = ownerScopedUserDataPath();
      return async (sessionId) => {
        assertOwner();
        await setTaskResponsibility(root, botId, sessionId, true, assertOwner, { created: true });
      };
    },
    captureOwner: () => {
      const owner = getCurrentDbClientSnapshot();
      const ownerScope = activeOwnerScopeKey();
      const generation = inputQueue.profileHoldGeneration();
      return () => {
        if (
          !owner ||
          getCurrentDbClientSnapshot() !== owner ||
          activeOwnerScopeKey() !== ownerScope ||
          isAppSessionBoundaryPending()
        ) {
          throw new Error('The Host account is not ready');
        }
        const held = inputQueue.profileHoldReason();
        if (held) throw holdError(held);
        if (generation !== inputQueue.profileHoldGeneration()) {
          throw new Error('Host profile ownership changed');
        }
      };
    },
    assertActionCurrent: () => assertTaskActionCurrent(),
    readRecycleRecord: (worktreePath, sessionId) => readRecycleRecord(worktreePath, sessionId),
    assertSourceAllowed: (row) => {
      try {
        assertHostTaskExecutionSupported({ ...row, botId: null }, false, false);
        assertProviderExecutionSupported(row.id, row.providerId);
      } catch (error) {
        if (isIpcError(error) || (error instanceof Error && error.message.startsWith('[UNSUPPORTED_CAPABILITY]'))) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            message.startsWith('[UNSUPPORTED_CAPABILITY]') ? message : `[UNSUPPORTED_CAPABILITY] ${message}`,
          );
        }
        throw error;
      }
    },
    worktree: {
      getForSession,
      listAll,
      detectCwd: (cwd) => (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir())).detect(cwd),
      listBranches: (repo) => (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir())).listBranches(repo),
      suggestName: (repo) => (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir())).suggestName(repo),
      resolveCommit: revParseCommit,
      ...hostHandoffSourceResolvers,
      createWorktree: (req) =>
        (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir())).createWorktree(req, {
          awaitFullCheckout: true,
        }),
    },
    discardWorktree: async (sessionId, worktreePath) => {
      await (hostWorktreeLifecycle ??= createHostWorktreeLifecycle(resolveHostDataDir())).discardPrecreatedWorktree(
        sessionId,
        worktreePath,
      );
    },
    modelGroupStart: {
      prepare: (...args) => hostModelGroups.sessionStart.prepare(...args),
      attach: (...args) => { hostModelGroups.sessionStart.attach(...args); },
      readSourceBinding: (...args) => hostModelGroups.readActiveBinding(...args),
    },
    broadcastCreated: (sessionId) => sessionDraftPorts.emitSessionCreated(sessionId),
  }),
  teammateProjects: {
    async readModelChain(config) {
      const companion = companionAssembly?.local();
      if (!companion) throwIpcError('PRECONDITION_FAILED', 'Companion runtime is not ready');
      return companion.readEffectiveBotModelChain(config);
    },
    captureHome: async botId => (await companionAssembly?.runtime()?.captureScheduleHome(botId)) ?? null,
  },
  restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend,
  getManagedWorktreeReadinessForSession: ensureHostManagedWorktreeReady,
  ensureAttachedWorktreeReadyForSession: ensureHostAttachedWorktreeReady,
  scriptBroker: createHostSchedulerScriptBroker({
    plugins: () => plugins,
    restoreArchivedSessionForSend: taskRestore.restoreArchivedSessionForSend,
    listProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
    usage: {
      deviceLink: () => deviceLink, held: () => inputQueue.isHeldForDesktop(),
      holdGeneration: () => inputQueue.profileHoldGeneration(), selfDeviceId: () => currentDeviceId,
    },
  }),
  modelGroupStart: hostModelGroups.sessionStart,
  resolveBoundModelGroup: (request) => hostModelGroups.resolveBoundScheduleModelGroup(request),
  commitBoundModelGroupDecision: (decisionId) => hostModelGroups.commitTurnRoutePick(decisionId),
  remoteSourceName: (agentDeviceId) => deviceLink?.getKnownDeviceName(agentDeviceId) ?? null,
  applyPiModelSelectionUnderLock: (assertSelectionCurrent, id, model, providerId, previousRoute, options) =>
    runtimeSelection.imSessionControl.applyPiImModelSelectionUnderLock(id, model, providerId, previousRoute, {
      ...options, assertSelectionCurrent,
    }),
  readAutoReviewHistory: id => inputQueue.readAutoReviewHistory(id),
  prepareBoundTaskForSend: (...args) => runtimeSelection.prepareBoundScheduleForSend(...args),
  boundModel: () => runtimeSelection,
  recoverBoundModelGroup: (...args) => runtimeSelection.recoverBoundScheduleModelGroup(...args),
  quietArchive: {
    getLiveSession: id => agentGraph?.maker.getSession(id),
    lastUserActionAt: id => inputQueue.schedulerQueue().getLastUserActionAt(id),
    isBusy: id => inputQueue.schedulerQueue().isSessionBusy(id),
    hasPendingInput: id => inputQueue.schedulerQueue().hasPendingInput(id),
    flushQueueSnapshots: id => inputQueue.flushQueueSnapshots(id),
    shouldKeepOpen: shouldKeepSilentDispatchOpen,
    publish: (id, archivedAt) => eventHub.publish({
      type: 'session_changed', action: 'update', sessionId: id, status: 'archived',
      patch: { status: 'archived', archivedAt: archivedAt === null ? null : new Date(archivedAt).toISOString(),
        snoozedAt: null, snoozedUntil: null },
    }),
    publishDeleted: id => eventHub.publish({
      type: 'session_changed', action: 'update', sessionId: id, status: 'deleted',
      patch: { status: 'deleted', archivedAt: null, snoozedAt: null, snoozedUntil: null },
    }),
    afterDeleteUnused: async id => {
      await inputQueue.disposeSession(id, { deleted: true }).catch(() => undefined);
      runtimeSelection.clearIntent(id);
      forgetProvisionalSession(id);
    },
  },
  schedulerQueue: inputQueue.schedulerQueue,
  agents: () => agentGraph?.agents ?? [],
  async listProviders() {
    return (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers;
  },
  async bootstrapSession(options, signal, assertOwner) {
    const graph = agentGraph;
    if (!graph) throwHostEngineUnavailable(false);
    const assertCurrent = () => {
      signal?.throwIfAborted();
      assertOwner?.();
      if (agentGraph !== graph) throw new Error('Host account changed');
    };
    assertCurrent();
    if (!options.agentDeviceId) {
      assertProviderExecutionSupported(options.id ?? '', options.providerId);
      await runtimeSelection.admitLocalRoute(options);
    }
    assertCurrent();
    const session = await (taskRuntimePlugins
      ? taskRuntimePlugins.createSessionWithRuntimePlugins({ ...options }, signal)
      : graph.maker.createSession(options, signal));
    assertCurrent();
    return session;
  },
  onSessionCreated: sessionDraftPorts.emitSessionCreated,
  broadcastSessionPatched: (sessionId, patch) => eventHub.publish({ type: 'session_changed', sessionId, patch }),
  publish: publishScheduleEvent,
  logger: createLogger('scheduler-host'),
  createMessage: insertSessionMessage,
  rewindPersistedUserMessageAfterClear: messageRecovery.rewindPersistedUserMessageAfterClear,
  touchUserSendInDb: touchUserSend,
  wireSessionToIpc: session => { if (session) inputQueue.wireHostSession(session); },
  isSessionInTurn: inputQueue.isTurnRunning,
  noteSilentStopUserSend: inputQueue.noteSilentStopUserSend,
  onSilentStopSettled: inputQueue.onSilentStopSettled,
  agentHandoffPending: pendingHandoff,
});
bindOrcaTeamStoreOutput({
  broadcastSessionPatch: (sessionId, patch) => eventHub.publish({ type: 'session_changed', sessionId, patch }),
  compactSessionToolResults: input => compactHostToolResults({ ...input, drainWrites: () => inputQueue.drainHistories() },
    () => captureHostTaskWriteAdmission(taskWriteAdmission)),
});
configureBotCanonicalReplacementCoordinator((id, operation) => withSendToSessionLock(id, async () => {
  if (inputQueue.schedulerQueue().isSessionBusy(id) || inputQueue.isTurnRunning(id) || inputQueue.hasPendingQueuedWork(id))
    throwIpcError('SESSION_RUNNING', 'Companion task is still running');
  return operation();
}));
configureBotModelSelectionCoordinator(createBotModelSelectionCoordinator({
  acquireSessionLock: acquireSendToSessionLock,
  cancelRecovery: () => {},
  invalidate: () => {},
}));

let startupQueuedResumeRunner: StartupQueuedInputResumeRunner | null = null;
const startupUsageLimitWaits = createUsageLimitRecoveryStore({
  filePath: () => ownerScopedUserDataPath(USAGE_LIMIT_WAITS_FILENAME),
  scopeKey: activeOwnerScopeKey,
  log: hostLog,
});
const startupNetworkWaits = createNetworkRecoveryStore({
  filePath: () => ownerScopedUserDataPath(NETWORK_RECOVERY_WAITS_FILENAME),
  scopeKey: activeOwnerScopeKey,
  log: hostLog,
});
const hostCompanionShadow = (): ((botId: string) => boolean) | null => companionAssembly?.runtime()?.shadowCheck() ?? null;
const startupConnectivityProbeUrl = (): string | null => {
  let endpoints: ReturnType<typeof readAuthEndpoints>;
  try {
    endpoints = readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global');
  } catch {
    return null;
  }
  for (const base of [endpoints.authApiBaseUrl, endpoints.cdnBaseUrl]) {
    try {
      if (base) return new URL(base).origin;
    } catch {}
  }
  return null;
};
let startupResumeDeclared = false;
const startupResume = createStartupResumeCore(hostStartupResumePorts({
  dispatcher: createStartupResumeDispatcher({
    ...startupResumeQueuePorts(inputQueue as unknown as StartupResumeInputQueue),
    readRow: getSessionRowSnapshot,
    networkWaits: () => startupNetworkWaits,
    usageLimitWaits: () => startupUsageLimitWaits,
    isSharedTaskActive: isSessionSharedTaskActive,
    ...startupResumeGoalPorts(() => hostGoal),
    companionShadow: hostCompanionShadow,
    readCompanion: readCompanionFailoverSnapshot,
    readQueue: async id => (await loadAgentInputQueueSnapshotState(id, { repair: false })).items,
    scope: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    probeUrl: startupConnectivityProbeUrl,
    fetch: (url, init) => hostOutbound.outboundFetch(url, init),
    log: (message, fields) => hostLog.info(message, fields),
  }),
  profileDir, version: layout.version,
  isHeld: () => inputQueue.isHeldForDesktop(), holdGeneration: () => inputQueue.profileHoldGeneration(),
  isDeclared: () => startupResumeDeclared,
  isReady: () => startupQueuedResumeRunner !== null && runtime.state === 'ready',
  hasDeviceLink: () => deviceLink !== null,
  companionShadow: hostCompanionShadow,
  async waitForCompanionShadow() {
    const companion = companionAssembly?.runtime();
    if (!companion) return null;
    await companion.refresh();
    return companionAssembly?.runtime() === companion && companion.ready() ? companion.shadowCheck() : null;
  },
  publish: event => eventHub.publish(event), log: hostLog,
}));
const declareStartupResume = (): void => {
  if (startupResumeDeclared) return;
  startupResumeDeclared = true;
  startupResume.start();
};
const peerCollabRecovery = createHostPeerCollabRecovery({
  isCurrent: () =>
    getCurrentDbClientSnapshot() !== null
    && agentGraph !== null
    && !isAppSessionBoundaryPending()
    && isHostRuntimeLivenessOpen({
      localOwner: activeOwner === LOCAL_PROFILE_DATA_OWNER_ID,
      authClosed,
      shuttingDown,
    })
    && orca !== null,
  scopeKey: activeOwnerScopeKey,
  holdGeneration: () => inputQueue.profileHoldGeneration(),
  isHeld: () => inputQueue.isHeldForDesktop(),
  isEnabled: () => orca?.peerCollabHub.isEnabled() === true,
  recover: async () => {
    await orca?.peerCollabHub.recoverPeerCollabOnStartup();
  },
  logWarn: (message, fields) => hostLog.warn(message, fields),
});

const ownerBoundary = createOwnerBoundaryStop({ beginStop: () => {
  liveRuntime.retire(); stopWave4Ingress();
  retireMaintenance();
  hostConfirmations?.retireDocuments();
  migrationProgress.finish();
  projectSearch.reset();
  windowTerminalAssembly.windowTerminal.service.disposeScoped();
  void selfHostedRelayOwner.retire();
  startupQueuedResumeRunner?.cancel();
  startupQueuedResumeRunner = null;
  startupResume.cancel();
  peerCollabRecovery.reset();
  stopCompanionRuntime();
  hostScheduler.beginStop();
  telegram?.stopIngress();
  inputQueue.beginStop();
  void hostLearn.retire();
} });
const hostHistoryReader = createHostHistoryReader({
  running: id => inputQueue.isTurnRunning(id),
  live: id => inputQueue.liveHistory(id),
});

const enqueueUserInput = createUserInputEnqueue({
  getOwner: getCurrentDbClientSnapshot,
  enqueue: createHostCompanionUserInput({
    readSession: readSessionForRun,
    runtime: () => companionAssembly?.runtime() ?? null,
    enqueue: inputQueue.enqueue,
  }),
});

const runtimeSelection = createHostRuntimeSelection({
  ...providerGroupCutover.selectionPorts,
  llamaCppPreflight: localModels.preflight,
  agentLocation: taskAgentLocation,
  describeAgentDevice: agentDeviceId => agentDeviceId === null ? readHostDeviceName() : deviceLink?.getKnownDeviceName(agentDeviceId) ?? null,
  getMaker: () => {
    if (!agentGraph) throw new Error('agent runtime is not ready');
    return agentGraph.maker;
  },
  getMakerIfReady: () => agentGraph?.maker ?? null,
  publish: event => eventHub.publish(event),
  readOwnerStamp: getActiveDataOwnerPushStamp,
  cancelWorktreeProvisioning: sessionId => hostWorktreeProvisioning?.cancelProvisioning(sessionId),
  createDbMessage: (sessionId, body) => insertSessionMessage(sessionId, body),
  pendingHandoff,
  listProviderViews: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
  getSshCodex: () => hostSsh?.codex,
  userDataDir: profileDir,
  resolveConfiguredContextWindow: (...args) => {
    if (!agentGraph) throw new Error('agent runtime is not ready');
    return agentGraph.modelWindow.resolveConfiguredContextWindow(...args);
  },
  readStoredSessionContextWindowBudget: sessionId => {
    if (!agentGraph) throw new Error('agent runtime is not ready');
    return agentGraph.modelWindow.readStoredSessionContextWindowBudget(sessionId);
  },
  contextWindowBudgetChangesEffectiveWindow: input => {
    if (!agentGraph) throw new Error('agent runtime is not ready');
    return agentGraph.modelWindow.contextWindowBudgetChangesEffectiveWindow(input);
  },
  getContextWindowCatalog: () => agentGraph?.modelContext.getRoutingCatalog() ?? getActiveCatalog(),
  codexProxyAuthInjectionState: () => codexRuntime?.proxy.getCodexProxyAuthInjectionState() ?? null,
  inputQueue: inputQueue as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
  readProviderGroupBinding: sessionId => hostProviderBindings.readProviderGroupBinding(sessionId),
  readProviderGroup: providerId => hostProviderGroups.readProviderGroup(providerId),
  modelGroups: hostModelGroups,
  log: createLogger('runtime-selection'),
});
function readRemoteContextWindowCatalog(deviceId: string) {
  if (!deviceLink) throw new Error('Device Link is unavailable');
  return readHostRemoteContextWindowCatalog(hostWiringServices, deviceLink, deviceId);
}
function warnRemoteContextWindowCatalogError(sessionId: string, error: unknown) {
  hostLog.warn('remote context window catalog read failed', {
    sessionId,
    error: error instanceof Error ? error.message : String(error),
  });
}
const hostSessionControl = createHostSessionControl({
  input: inputQueue,
  runtime: runtimeSelection,
  getMaker: () => agentGraph?.maker ?? null,
  getLiveActivity: id => deviceLink?.getSessionActivitySnapshot(id) ?? null,
  isSelfDeviceId: id => id === currentDeviceId,
  getKnownDeviceName: id => deviceLink?.getKnownDeviceName(id) ?? null,
  readProviderGroupBinding: id => hostProviderBindings.readProviderGroupBinding(id),
  readSessionContextWindow: async id => {
    if (!agentGraph) throwIpcError('PRECONDITION_FAILED', 'Host agent runtime is not ready');
    const graph = agentGraph;
    const route = await readHostSessionContextWindowRoute(
      id,
      null,
      input => graph.modelWindow.resolveSessionContextWindowBounds(input),
      {
        readCatalog: readRemoteContextWindowCatalog,
        onError: error => warnRemoteContextWindowCatalogError(id, error),
      },
    );
    if (!route) return null;
    return route;
  },
  commitSessionContextWindowBudget: async ({ sessionId, budget, beforeMutation }) => {
    await runtimeSelection.assertReviewSettingsUnlocked(sessionId);
    await beforeMutation();
    await serverDeps.updateSession(sessionId, { contextWindowBudget: budget });
  },
  detachSessionModelGroup: async (id, beforeMutation) =>
    (await hostModelGroups.handlers.unbindSession({ sessionId: id }, undefined, beforeMutation)).unbound,
  authorizeSessionQueueRead: (id, caller) =>
    orca ? orca.peerCollabHub.authorizeSessionQueueRead(id, caller) : Promise.resolve({ allowed: true as const }),
  assertLocalOrcaExecution: async (id, row) => {
    if (!orca) throw new Error('Collaboration runtime is unavailable');
    await orca.assertLocalExecution(id, row);
  },
});
bindHostSessionRuntimeHooks(runtimeSelection);

const subagentReads = createSubagentReadService({
  locateCodexChild: async (parent, child) => codexRuntime?.codexHistory.locateCodexChild(parent, child),
  getUserDataDir,
  isBoundaryPending: () => runtime.state !== 'ready',
  activeOwnerScopeKey: () => {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throw new Error('DbClient not ready');
    return `${owner.userId}:${owner.clientEpoch}`;
  },
  enqueueSessionWrite: (sessionId, label, write) => inputQueue.enqueueDurableWrite(sessionId, label, write),
  isParentPiSessionLive: sessionId => runtime.state === 'ready'
    && agentGraph?.maker.getSession(sessionId)?.agentKind === 'pi',
});
const piSubagentControl = createHostPiSubagentControl({
  getUserDataDir,
  getLiveSession: sessionId => agentGraph?.maker.getSession(sessionId),
  currentOwner: () => getCurrentDbClientSnapshot(),
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  profileHoldReason: () => inputQueue.profileHoldReason(),
  runtimeReady: () => runtime.state === 'ready',
  boundaryPending: () => isAppSessionBoundaryPending(),
});

const apiToken = readOrCreateApiToken(resolveHostDataDir());
const webDir = process.env.CINDY_HOST_WEB_DIR?.trim()
  || layout.webDir;
function hostProfileInput() {
  return { dataDir: resolveHostDataDir(), ownerId: runtime.owner ?? null };
}

function currentProfileSettings() {
  return readProfileSettings(hostProfileInput());
}

async function writeProfileAppearance(patch: unknown) {
  const owner = runtime.owner ?? null;
  const generation = inputQueue.profileHoldGeneration();
  const applied = await writeAppearanceSettingsPatch(
    hostProfileInput(),
    patch && typeof patch === 'object' ? (patch as Record<string, unknown>) : {},
    () => {
      assertHostIpcWritable();
      if ((runtime.owner ?? null) !== owner || generation !== inputQueue.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
      }
    },
  );
  eventHub.publish({ type: 'appearance_changed', appearance: applied });
  eventHub.publish({ type: 'settings_changed', domain: 'appearance', value: applied });
  return applied;
}

let recoverNativeSkillUninstalls: ReturnType<typeof import('./skills/skillhub-uninstall.js').createSkillhubUninstall>['recover'] | undefined;
let nativeSkillHandoff: ReturnType<typeof import('./skills/skillhub-uninstall.js').createSkillhubUninstall>['handoff'] | undefined;
let nativeSkillDraining: ReturnType<typeof import('./skills/skillhub-uninstall.js').createSkillhubUninstall>['isDraining'] | undefined;
let recoverSkillInstalls: ReturnType<typeof import('./skills/skillhub-install.js').createSkillhubInstall>['recover'] | undefined;
let drainSkillInstalls: (() => Promise<void>) | undefined;
const downloadSkillPackage = createDownloader();
async function withNativeSkillHandoff<T>(transition: () => T, kind: 'owner' | 'profile' = 'owner'): Promise<T> {
  const stopWriters = async () => { await Promise.all([stopGuardedGhostSnapshotWrites(), drainSkillInstalls?.(), drainHostComposerDrafts(), localModels.drain()]); };
  if (nativeSkillHandoff) return nativeSkillHandoff(kind, transition, stopWriters);
  await stopWriters();
  return transition();
}
async function beginHostOwnerHandoff(): Promise<() => void> {
  return withPlacesReturned(agentGraph?.sharedModelTasks, 'handoff', async () => {
    const release = beginAppSessionBoundary();
    try {
      await withNativeSkillHandoff(() => {});
      return release;
    } catch (error) {
      release();
      throw error;
    }
  });
}
const reportSkillRecoveryError = () => hostLog.warn('Skill install or uninstall recovery remains pending');

const sessionDirectoryPorts: Parameters<typeof createLegacyHostExtraDirs>[0] = {
  getMaker: () => agentGraph?.maker,
  profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
  profileHoldReason: () => inputQueue.profileHoldReason(),
  persistSessionFields: (id, patch, beforeDirectoryCommit) => runtimeSelection.persistSessionFields(id, patch, { beforeDirectoryCommit }),
};
const setLegacySessionExtraDirs = sessionControlAdmission
  ? createHostSessionDirectories({ ...sessionDirectoryPorts, admission: sessionControlAdmission }).setExtraDirs
  : createLegacyHostExtraDirs(sessionDirectoryPorts);

const hostGoal = createHostGoalRuntime({
  admission: sessionControlAdmission,
  assertStandaloneWrite: profileOccupancy.admission === null ? () => assertHostIpcWritable() : undefined,
  input: {
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    profileHoldReason: inputQueue.profileHoldReason,
    isTurnRunning: inputQueue.isTurnRunning,
    goalInputBlocked: inputQueue.goalInputBlocked,
    schedulerQueue: inputQueue.schedulerQueue,
    restoreSession: inputQueue.restoreSession,
    withGoalTurn: inputQueue.withGoalTurn,
    stop: inputQueue.stop,
  },
  getOwner: getCurrentDbClientSnapshot,
  ownerStamp: getActiveDataOwnerPushStamp,
  isReady: () => runtime.state === 'ready' && !!agentGraph && !isAppSessionBoundaryPending(),
  getSession: id => agentGraph?.maker.getSession(id),
  pendingHandoff,
  getDefaults: createHostGoalDefaults(profileDir, createLogger('goal-settings-store')),
  insertMessage: insertSessionMessage,
  publish: (payload, ownerStamp) => eventHub.publish({
    type: 'plugin_push', channel: MAKER_PUSH.GOAL_STATUS_CHANGED, payload, ownerStamp,
  }),
  logger: createLogger('goal-host'),
});

const hostAuxiliaryModels = createHostAuxiliaryModels({
  userDataDir: profileDir,
  expandRouteRef: routeId => hostModelGroups.expandAuxiliaryRouteRef(routeId),
  refreshModelGroups: () => hostModelGroups.refresh(),
  getCatalog: () => agentGraph?.modelContext.getSelectableCatalog() ?? getActiveCatalog(),
  readModelDisableOverrides: () => readModelDisableOverrides(),
  readProviderOrder: () => readProviderOrder(),
  credentials: hostOneshotCredentials({
    profileDir, providerConfig: () => providerConfig, hasCindyAiGateway: () => currentGateway() !== null,
    isHeld: () => inputQueue.isHeldForDesktop(),
  }),

  isCindyAiPaymentRequired: (model, agentKind) => isXdGatewayPaymentRequiredRoute(model, agentKind as Parameters<typeof isXdGatewayPaymentRequiredRoute>[1]),
  cindyAiProviderName: () => cindyAiAccountName(account.authenticated ? accountUser : null, groupI18n.t),
  owner: { scopeKey: activeOwnerScopeKey, pushStamp: getActiveDataOwnerPushStamp, boundaryPending: isAppSessionBoundaryPending },
  hold: { reason: () => inputQueue.profileHoldReason(), generation: () => inputQueue.profileHoldGeneration() },
  agent: () => agentGraph ? { oneShot: agentGraph.autoReview.oneShot, maker: agentGraph.maker } : null,
  publish: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload }),
  log: createLogger('auxiliary-models'),
});

const ipcLog = createLogger('host-ipc');
const pluginMarketRealm = () => account.realm === 'cn' || account.realm === 'global' ? account.realm : resolveHostRegion();
const pluginMarketBaseUrl = () => {
  try {
    const realm = pluginMarketRealm();
    return readAuthEndpoints(realm).pluginApiBaseUrl ?? '';
  } catch { return ''; }
};
const pluginMarketApi = new PluginMarketApi(
  createHostPluginMarketFetcher(serverApi, pluginMarketBaseUrl),
  () => layout.version,
  pluginMarketBaseUrl,
);
const officialModelPages = createHostOfficialModelPages({
  request: serverApi, endpoint: createModelMarketEndpointReader(pluginMarketRealm, layout.configDir),
  ownerKey: () => JSON.stringify([getActiveDataOwnerPushStamp(), account.authenticated, isAppSessionBoundaryPending()]),
});
const pluginMarketReads = createHostPluginMarketReads({
  api: pluginMarketApi,
  endpoint: pluginMarketBaseUrl,
  token: () => currentSessionToken,
  owner: () => {
    const stamp = getActiveDataOwnerPushStamp();
    return { mode: account.authenticated ? 'cloud' : 'local', dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration };
  },
  assertCurrent: () => {
    if (isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'The active account is changing');
  },
});
const readImProjectionProviders = () => readImProviders({
  listProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
  warn: (message, meta) => ipcLog.warn(message, meta),
});
const { reason: hostWriteRefusal, assertWritable: assertHostIpcWritable } = createHostWriteAdmission(
  inputQueue.profileHoldReason, () => nativeSkillDraining?.('owner') ?? false,
);
const hostAuxiliaryModelChain = createHostAuxiliaryModelChain({ userDataDir: profileDir });
const ghostsIpcService = createHostGhostsIpcService({
  getMaker: () => agentGraph?.maker ?? null,
  getPlugins: () => plugins,
  getOwnerId: () => runtime.owner ?? null,
  getProvisionIdentity: () => (account.authenticated && accountUser
    ? { userId: accountUser.id, email: accountUser.email }
    : null),
  getBuiltinGhostsDir: () => layout.builtinGhostsDir,
  getAuxiliaryModelLabel: () => hostAuxiliaryModelChain.chain.getEffectiveAuxiliaryModelLabel(),
  assertWritable: assertHostIpcWritable,
  isOwnerCurrent: ingress => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  },
  isOwnerBoundaryPending: isAppSessionBoundaryPending,
  validateTaskConfig: async (config, previous) => {
    if (isPluginTaskAgentDeviceId(config.agentDeviceId)) {
      assertSavedRemotePluginTaskRouteUnchanged(previous, config);
      return;
    }
    if (!config.agentKind) return;
    if (config.agentKind === 'acp') {
      if (!config.providerId) return;
      admitPluginEngineSession(
        config,
        getPluginHarnessRegistry().list(),
        pluginEngineModelsOf,
        pluginEngineSettingsOf,
        undefined,
        readModelDisableOverrides(),
      );
      return;
    }
    if (!config.model) return;
    const kind = config.agentKind === 'cc' ? 'claude-code' : config.agentKind;
    const snapshot = await listProviders({ gateway: currentGateway(), ownerId: runtime.owner });
    resolveSessionExecutionSelection({
      selection: config,
      availableAgents: agentGraph?.agents ?? [],
      availableModels: snapshot.providers.flatMap(provider => provider.models[kind] ?? []),
      providerRouting: buildLocalProviderRoutingContext(snapshot.providers),
      hasCindyAiApiKey: currentGateway() !== null,
    });
  },
  publishPush: (channel, payload, ownerStamp) => {
    eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp });
  },
});

const taskWriteAdmission = {
  readOwnerStamp: getActiveDataOwnerPushStamp,
  isOwnerBoundaryPending: isAppSessionBoundaryPending,
  profileHoldGeneration: inputQueue.profileHoldGeneration,
  assertWritable: assertHostIpcWritable,
};
const skillhubMarketFetch = createSkillhubMarketFetcher(serverApi, () =>
  readAuthEndpoints(account.realm === 'cn' || account.realm === 'global' ? account.realm : resolveHostRegion()).cindySkillHubApiBaseUrl);
const applySessionModelPreference = createSessionPreferenceWriter(
  request => captureHostTaskWriteAdmission(taskWriteAdmission, request),
  async (operation, signal) => {
    const platform = platformClient?.status();
    if (!platformClient || !platform?.attached || platform.paused) throwIpcError('PRECONDITION_FAILED', 'Preference window unavailable');
    return platformClient.call(operation, { signal });
  },
  (pref, ownerStamp) => eventHub.publish({ type: 'session_model_pref_changed', pref, ownerStamp }),
  owner => assertHostTaskOwner(taskWriteAdmission, owner),
);
configureHostComposerDraftWrites(() => captureHostTaskWriteAdmission(taskWriteAdmission));
setBotSkillMigrationWriteAdmission(() => captureHostTaskWriteAdmission(taskWriteAdmission));
const hostSessionStop = createHostSessionStop({
  admission: taskWriteAdmission,
  maker: () => agentGraph?.maker,
  queue: {
    abortSession: (id, assertAuthority) => inputQueue.abortSession(id, assertAuthority),
    hasRunningTurns: () => inputQueue.hasRunningTurns(),
    isTurnRunning: id => inputQueue.isTurnRunning(id),
    isTurnRecovering: id => inputQueue.isTurnRecovering(id),
    isTurnSettling: id => inputQueue.isTurnSettling(id),
    isTurnContinuationPending: id => inputQueue.isTurnContinuationPending(id),
    hasPendingQueuedWork: id => inputQueue.hasPendingQueuedWork(id),
    hasQueuedItems: id => inputQueue.hasQueuedItems(id),
    resetAutoResumeForExplicitStop: id => inputQueue.resetAutoResumeForExplicitStop(id),
    pauseGoalForExplicitStop: id => inputQueue.pauseGoalForExplicitStop(id),
    withTaskInputSuspended: (ids, work, admit) => inputQueue.withTaskInputSuspended(ids, work, admit),
  },
  isProvisional: isProvisionalSession,
  hasPendingInteraction: hostHasPendingInteraction,
  hasBackgroundActivity: getClaudeSessionBackgroundActivity,
  clearBackgroundActivity: clearClaudeSessionBackgroundActivity,
  captureInteractionCleanup: id => {
    const detach = interactionBroker.captureDetach(id, 'session_closed');
    const detachOrca = orca?.captureDetach(id);
    const cleanupFileConfirmation = fileConfirmation.captureCleanupForSession(id, 'session_aborted');
    const cleanupSetup = plugins?.authorization.bridge.captureCleanupForSession(id, 'session_aborted');
    return () => {
      detachOrca?.();
      if (!detach()) return;
      cleanupFileConfirmation();
      cleanupSetup?.();
    };
  },
  captureCurrent: () => {
    const owner = activeOwnerScopeKey();
    return () => {
      assertHostIpcWritable();
      if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) throw new Error('[NOT_FOUND] Host account changed');
    };
  },
  drafts: sessionDraftPorts,
  forgetRuntimeIntent: id => runtimeSelection.clearIntent(id),
});
const messageTurn = createHostMessageTurn({
  admission: taskWriteAdmission, stop: hostSessionStop, pending: pendingHandoff, log: hostLog,
  getLive: id => agentGraph?.maker.getSession(id), drain: () => inputQueue.drainHistories(),
  suspend: (id, work) => inputQueue.withTaskInputSuspended([id], work),
  window: async (id, route) => agentGraph?.contextRecovery.resolveHandoffWindow(id, route) ?? null,
  publish: event => eventHub.publish(event),
});
profileWritableListeners.add(messageTurn.sweep);
const commitClientProvisionalSession = createHostProvisionalSessionCommit({
  ...taskWriteAdmission,
  drafts: sessionDraftPorts,
});
function publishMemorySettingsChanged() {
  const owner = getActiveDataOwnerPushStamp();
  if (owner.dataOwnerId && !isAppSessionBoundaryPending()) {
    eventHub.publish({ type: 'settings_changed', domain: 'memory', value: owner });
  }
}

let ensureHostCompanionExecutionAuthority: CompanionProfileIpcPorts['ensureExecutionAuthority'] = async () => {
  throw new Error('Host companion runtime is not ready');
};

const companionProfilePorts: Omit<HostCompanionProfilePorts, 'onChanged'> & {
  readProviderViews: () => Promise<ProviderView[]>;
  ensureExecutionAuthority: CompanionProfileIpcPorts['ensureExecutionAuthority'];
} = {
  profileDir,
  readEffectiveBotModelChain: botModelChainStore.readEffectiveBotModelChain,
  readProviderViews: () => providerConfig?.publicViewsReadOnly(Boolean(currentGateway())) ?? Promise.resolve([]),
  ensureExecutionAuthority: (...args) => ensureHostCompanionExecutionAuthority(...args),
  async validateTaskModel(route) {
    if (route.harness === 'acp') return false;
    const { providers } = await listProviders({ gateway: currentGateway(), ownerId: runtime.owner });
    return providers.some(provider => provider.id === route.providerId && provider.connected
      && (provider.models[route.harness === 'claude' ? 'claude-code' : route.harness] ?? []).some(model => model.id === route.model));
  },
  closeSession: inputQueue.closeRuntime,
  onProjectAliasesChanged: () => eventHub.publish({ type: 'project_aliases_changed' }),
  log: companionLog,
};
function isHostCompanionModelVisible(provider: ProviderView, agent: AgentKind, modelId: string): boolean {
  const model = provider.models[agent]?.find(candidate => candidate.id === modelId);
  return !!model && isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
    && isModelVisible(getModelVisibilityOverride(agent, provider.id, model.id), model.defaultEnabled);
}
const publishCompanionProfileChanged = (botId: string, change: 'created' | 'updated' = 'updated') => {
  eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.BOT_PROFILE_CHANGED,
    payload: { botId, change }, ownerStamp: getActiveDataOwnerPushStamp() });
  eventHub.publish({ type: 'companion_roster_changed' });
};
const botDirectory = createHostBotProfiles({
  ...companionProfilePorts,
  canProvision: () => runtime.state === 'ready' && account.authenticated && !authClosed && !shuttingDown && !isHostProfileHeldSync(),
  holdGeneration: inputQueue.profileHoldGeneration,
  isTurnRunning: inputQueue.isTurnRunning,
  onChanged(id) {
    publishCompanionProfileChanged(id, 'created');
    companionAssembly?.refresh();
  },
  warnProviderProjection(error) {
    ipcLog.warn('provider projection unavailable while reading companion directory', { error: String(error) });
  },
});

const hostBotGroupOutbox = createHostBotGroupOutboxRuntime({
  currentOwner: () => {
    const owner = getActiveAppSession();
    return { dataOwnerId: owner.dataOwnerId, generation: owner.generation };
  },
  boundaryPending: isAppSessionBoundaryPending,
  holdGeneration: inputQueue.profileHoldGeneration,
  isProfileHeld: () => isHostProfileHeldSync(),
  assertWritable: () => {
    assertHostIpcWritable();
    if (isHostProfileHeldSync()) throw holdError('HOST_PROFILE_IN_USE_BY_DESKTOP: Profile is held');
  },
  ownerRoot: () => ownerScopedUserDataPath('bot-group-outbox'),
  db: () => getDbClient(),
  parseBlobUrl: hostBlobStore.parseBlobUrl,
  groupEntry: () => groupEntry,
  publish: event => eventHub.publish({ type: 'plugin_push', channel: 'maker:bot-group:outbox-changed', payload: event,
    ownerStamp: getActiveDataOwnerPushStamp() }),
});

const hostProviderSettings = {
  providerSettingsQueues: createProviderSettingsQueues(),
  listProviderViews: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
  withAvailabilityPolicyMutation: <T>(providerId: string | undefined, run: () => Promise<T>): Promise<T> => {
    if (!availabilityPolicy) {
      throwIpcError('PRECONDITION_FAILED', 'Host runtime is not ready');
    }
    return availabilityPolicy.withAvailabilityPolicyMutation(providerId, run);
  },
  stageClearRemoteProviderAccess: (providerId: string): (() => boolean) => {
    if (!remoteProviderAccessStore) {
      throwIpcError('PRECONDITION_FAILED', 'Host runtime is not ready');
    }
    return remoteProviderAccessStore.stageRemoteProviderAccessClear(providerId);
  },
  broadcastProviderChanged: () => {
    eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {} });
    tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, getActiveDataOwnerPushStamp());
  },
  broadcastReferenceModelPricingChanged,
};
const readSessionOwnerStamp = () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp();
const hostProfile = createHostProfile({
  ...taskWriteAdmission,
  account() {
    if (!account.authenticated || !accountUser || !currentSessionToken || authClosed || shuttingDown) return null;
    const endpoints = readAuthEndpoints(account.realm === 'cn' ? 'cn' : account.realm === 'global' ? 'global' : resolveHostRegion());
    return { authEpoch: authRefreshEpoch, id: accountUser.id, name: accountUser.name, avatar: accountUser.avatar,
      token: currentSessionToken, authBaseUrl: endpoints.authApiBaseUrl, ossBaseUrl: endpoints.ossApiBaseUrl };
  },
  fetch: (url, init, beforeDispatch) => hostOutbound.outboundFetch(url, init, beforeDispatch),
  applyProfile({ id, name, avatar }) {
    if (!accountUser || accountUser.id !== id) return;
    accountUser = { ...accountUser, name, avatar };
    eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
  },
  invalidateAccount: () => { void invalidateHostSession('account-unavailable'); },
});
const ownerLocations = { profileDir, homeDir: os.homedir(), appDataDir: getAppDataDir(), getAccountUser: hostProfile.readAccount };
const canPublishSkillhub = () => account.authenticated && !!accountUser && !!currentSessionToken;
const companionCloudReads = createHostCompanionCloudReadPort({
  runtime: () => companionAssembly?.cloudReads() ?? null,
  readAuthority: () => companionAssembly?.readAuthority(),
  captureWriteReplyScope: () => companionAssembly?.captureWriteReplyScope() ?? (() => false),
  assertWritable: assertHostIpcWritable,
  readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
  holdGeneration: taskWriteAdmission.profileHoldGeneration,
});
function runtimeCreatePorts(): HostRuntimeSessionCreatePorts {
  return explicitPorts<HostRuntimeSessionCreatePorts>({
    serverDeps,
    getAgentGraph: () => agentGraph,
    isPiSelectionInvalid: harnessBinaries.isPiSelectionInvalid,
    assertProviderExecutionSupported,
    admitLocalRoute: opts => runtimeSelection.admitLocalRoute(opts),
    prepareDeviceAgentAccess: agentDeviceId => taskAgentLocation.prepareAccess(agentDeviceId),
    ...hostSessionRowPorts(),
  });
}

const liveRuntime = createLiveRuntimePorts({
  lease: () => runtimeAdmission, holdGeneration: inputQueue.profileHoldGeneration,
  assertWritable: assertHostIpcWritable, device: () => deviceLink, memory: () => makerMemory, gateway: () => pluginGateway,
  pluginRevision(id, namespace) {
    const roster = plugins?.readOnlyRoster();
    if (!roster) return null;
    const resolve = isValidGhostId(id) ? resolveInstalledGhost : resolvePluginInstanceQuery;
    const target = resolve(roster.ghosts, id, namespace);
    if (target.status !== 'unique') return null;
    const key = installedGhostStoragePart(target.ghost);
    const ghost = roster.lookup(key);
    return ghost?.enabled && ghost.approval.state === 'approved' ? JSON.stringify([key, ghost.approval.revision]) : null;
  },
  protection: () => stopIdleImMaintenance && plugins ? currentProtection : null,
});
let currentProtection: ((id: string) => boolean) | null = null;
const wiredMaintenance = createMaintenanceServices({
  scheduler: hostScheduler, current: () => sessionControlAdmission?.current() ?? null,
  holdGeneration: inputQueue.profileHoldGeneration, assertWritable: assertHostIpcWritable,
  provisioning: () => hostWorktreeProvisioning, receiver: () => receiverPorts,
  catchUpPullRequests: isCurrent => hostPrFollow.catchUp(isCurrent),
});
function captureOfficialIm() {
  const lease = sessionControlAdmission?.current();
  return lease && telegram ? telegram.captureOfficialConnection(lease) : null;
}
deletionFlight = createAccountDeletionRetirement({
  shuttingDown: () => shuttingDown, authClosed: () => authClosed, invalidating: () => !!invalidation,
  loggingOut: () => logoutInFlight, loginSealed: () => loginFlow.isCommitSealed(),
  runningTurns: () => inputQueue.hasRunningTurns() || hasSharedExecution(), user: () => accountUser, realm: () => account.realm,
  clearTimer: clearAuthRefreshTimer, cancelLogin: () => loginFlow.cancel(),
  refresh: () => authRefreshFlight, scheduleRefresh: scheduleAuthRefresh,
  signOut(realm) {
    authClosed = true;
    cloudGuestCommands.stop();
    hostDeviceIdentity.clearRemoteIdentity();
    currentSessionToken = null;
    accountUser = null;
    account = { authenticated: false, realm };
    endAuthRefreshes();
  },
  cleanup() {
    void invalidateHostSession('account-deleted').catch(() => hostLog.warn('Deletion cleanup incomplete'));
  },
});
const wave4Wiring = createWave4Wiring(() => hostWiringServices, {
  currentDeviceId: () => currentDeviceId,
  resolveFallbackDeviceId: hostDeviceIdentity.resolveProfileDeviceId,
  keyringApplication: () => process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
  withRefreshFlight(_original, renew) {
    if (!authRefreshFlight) {
      authRefreshFlight = authRefreshControl.track(signals => renew(signals))
        .finally(() => { authRefreshFlight = null; });
    }
    return authRefreshFlight;
  },
  publishAccessToken(_original, token) { currentSessionToken = token; },
  profile: {
    dispatchProjection: () => hostProfile.dispatchProjection(),
    publish: (original, me, sequence) => adoptAuthenticatedAccount({
      ...mapMembershipToAuthUser(me.membership, me.passportId), orgSlug: accountUser?.orgSlug ?? null,
    }, sequence, original.realm, 'auth'),
  },
  deletion: { suspend: deletionFlight.suspend, busy: () => accountSwitcher.isBusy(), handoff: () => withNativeSkillHandoff(() => {}) },
});
const hostCompanionImCleanup = assembleHostCompanionImCleanup({
  credentials: () => ownerCredentials, officialSettingsFile: () => telegram?.officialInboxScope()?.settingsFile,
  officialAdmission: () => sessionControlAdmission?.current() ?? null, officialSettings: () => captureOfficialIm()?.officialSettings() ?? null,
  liveTeammate: () => wave4.teammateCleanup(), isCloudConfirmedDeleted: id => companionAssembly?.runtime()?.isConfirmedDeleted(id) ?? Promise.resolve(false),
  publishPluginPush: (channel, payload) => eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: getActiveDataOwnerPushStamp() }), log: companionLog,
});

const wave4 = createWave4RuntimeOwners({
  signedOut: wave4Wiring.signedOut,
  ...taskWriteAdmission, profileDir, instanceId,
  admission: () => runtimeAdmission,
  heldReason: hostWriteRefusal,
  captureDocument: (req, lease) => hostConfirmations?.captureDocument(req, readSessionOwnerStamp, lease) ?? null,
  sweepDeletedConnections: hostCompanionImCleanup.sweepDeletedConnections,
  orca: () => orca, maker: () => agentGraph?.maker ?? null,
  git: { isTurnRunning: inputQueue.isTurnRunning,
    getWorktree: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir) },
});
let productionOwner: ReturnType<typeof startHostProductionOwnerWithLocalGroupRooms>;
const hostCompanionCanClaim = (botId: string) => companionAssembly?.runtime()?.canRun(botId) === true;
const bindGroupExecution = createHostGroupExecutionBinder({
  input: {
    dispatchGroup: inputQueue.dispatchGroup, isGroupInputLive: inputQueue.isGroupInputLive,
    hasQueuedItems: inputQueue.hasQueuedItems,
    stopGroupInput: inputQueue.stopGroupInput, closeRuntime: inputQueue.closeRuntime,
  },
  maker: () => agentGraph?.maker ?? null,
  worktree: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir),
  requestUtilityText: (prompt, opts) => {
    const graph = agentGraph;
    if (!graph) throw new Error('HOST_NOT_READY');
    return graph.autoReview.oneShot.requestUtilityText(graph.maker, prompt, { ...opts, source: 'group-planning' });
  },
  companionCanClaim: hostCompanionCanClaim,
  readPrimaryRoute: botModelChainStore.readEffectiveBotPrimaryRoute,
  authority: hostGroupTools, translate: groupI18n.t, log: groupLog,
  sessionCreated: sessionDraftPorts.emitSessionCreated,
  sessionPatched: (sessionId, patch, ownerStamp) => eventHub.publish({
    type: 'session_changed', sessionId, patch, ...(ownerStamp && { ownerStamp, sessionAction: true }),
  }),
  pendingInteraction: id => (interactions.pending(id)?.length ?? 0) > 0,
  acknowledgeAttention: async id => { await deviceLink?.acknowledgeSessionRead(id, 'explicit'); },
  readLocalActivity: hostSessionControl.readLocalActivity,
  activeOwnerScopeKey,
  readAgents: () => agentGraph?.agents ?? [],
  readProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
});
function stopWave4Ingress() {
  productionOwner = undefined;
  void wave4.retire().catch(error => hostLog.warn('Owner runtime retirement failed', { error }));
}
const retireMaintenance = () => { void wiredMaintenance.retire().catch(error => hostLog.warn('receiver retirement failed', { error })); };
const releaseMaintenanceOwner = onAppSessionInvalidated(() => {
  invalidateProviderShareGuestPrefsCache();
  liveRuntime.retire(); stopWave4Ingress(); retireMaintenance();
  deletionFlight?.invalidateDocuments(() => hostConfirmations?.retireDocuments());
});
const releaseMaintenanceHold = profileHolds.subscribe(retireMaintenance);
const modelServices = createModelServices({ maintenance: wiredMaintenance, operation: modelOperation, modelAccess: () => modelAccess, pricing: usagePricing });
const hostMemorySettings = assembleMakerMemorySettings({
  taskWriteAdmission,
  profileDir,
  onChanged: publishMemorySettingsChanged,
  getGraph: () => agentGraph,
  getManager: () => makerMemory,
});
const broadcastMcpChanged = (ownerStamp: HostIpcOwnerStamp) => {
  eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.MCP_CHANGED, payload: {}, ownerStamp });
  tapWindowBroadcast(MAKER_PUSH.MCP_CHANGED, {}, ownerStamp);
};
const refreshMcpHarnesses = createHostMcpHarnessRefresher({
  getCodexRefresher: () => {
    const graph = agentGraph;
    return graph ? reason => graph.refreshCodexMcpEnvironment(reason) : null;
  },
  getMcpRuntime: () => mcpRuntime,
  syncLiveSessionsMcp: reason => agentGraph
    ? agentGraph.maker.syncLiveSessionsMcp({ reason })
    : Promise.resolve(),
  isOwnerCurrent: ingress => {
    if (isAppSessionBoundaryPending()) return false;
    const current = getActiveDataOwnerPushStamp();
    return current.dataOwnerId === ingress.dataOwnerId
      && current.ownerGeneration === ingress.ownerGeneration;
  },
});
const analyticsPreferenceChanges = createHostAnalyticsPreferenceNotifier();
const hostWiringServices: Parameters<typeof hostAssemblySources>[0] & SharedWiringServices = {
  readCompanionRoute: async config => (await botModelChainStore.readEffectiveBotModelChain(config))[0] ?? null,
  ...liveRuntime.ports,
  broadcastMcpChanged, refreshMcpHarnesses, setupPluginLifecycle: wave4.setupMarketLifecycle,
  hostMemorySettings: hostMemorySettings.memorySettings,
  llamaCppOwner: localModels.current,
  registerWave4OwnerPorts: wave4.registerOwnerPorts,
  registerWave4Window: wave4.registerSessionWindow, bindWave4SignedOutRequest: wave4.bindSignedOutRequest,
  hostCompanionImCleanup, servicePath,
  captureOfficialIm, importedImBot: wave4.importedImBot, resumeCompanionImports: () => resumeCompanionInvitations(),
  captureWave4: wave4.capture, registerWave4Media: wave4.registerMedia,
  captureMaintenance: wiredMaintenance.capture,
  get pluginSkillProjection() {
    const captured = wiredMaintenance.capture();
    return captured ? readPluginSkillProjection(captured.assertCurrent) : undefined;
  },
  captureDocument(context) {
    const lease = sessionControlAdmission?.current();
    return lease && !hostWriteRefusal() ? hostConfirmations?.captureDocument(context, readSessionOwnerStamp, lease) ?? null : null;
  },
  get targetedConfirmations() { return wiredMaintenance.capture() ? hostConfirmations : null; },
  get ownerConfirmations() { return hostConfirmations; },
  get modelAccessSync() { return modelServices.modelAccessSync(); },
  gatewayMedia: modelServices.gatewayMedia,
  admission: runtimeAdmission, documentScope: null, sessionControlAdmission,
  applySessionModelPreference, assertHostIpcWritable, canPublishSkillhub, companionCloudReads, companionProfilePorts,
  companionAutomations: {
    automationLoader: () => hostScheduler.companionAutomationLoader(),
    automationScheduler: () => hostScheduler.companionAutomationScheduler(),
  },
  currentGateway, eventHub, generatedImages, ghostsIpcService, hostAutoTitle, hostAuxiliaryModels,
  hostGoal, hostLog, hostModelGroups, hostProfile, hostProviderBindings, hostProviderGroups,
  hostProviderSettings, hostSessionStop, hostTaskSummary, hostWriteRefusal, inputQueue,
  peerInbox: () => hostPeerInbox?.inbox() ?? null, providerUse: () => hostProviderUse,
  insertSessionMessage, interactionBroker, isHostCompanionModelVisible, layout, listProviders,
  maintenanceBridge: maintenanceSupervision.bridge, databaseMaintenanceSupervision: maintenanceSupervision.databaseMaintenance,
  memberCatalogAccess: () => deviceLink?.captureOrcaCatalogAuthority(),
  deviceLink: () => deviceLink, hostRemoteDesktop,
  messageTurn, onAnalyticsPreferenceChanged: analyticsPreferenceChanges.notify, ownerBoundary, ownerLocations, pendingHandoff, piSubagentControl, profileDir,
  profileHolds, profileWritableListeners, projectAuthState, publishCompanionProfileChanged,
  readSessionForRun, readSessionOwnerStamp, refreshByokOwner, runtime, runtimeCreatePorts, runtimeSelection, serverApi,
  sessionDraftPorts, skillhubMarketFetch, startupResume, taskWriteAdmission,
  get account() { return account; },
  get accountUser() { return accountUser; },
  get agentGraph() { return agentGraph; },
  get byokProjection() { return byokProjection; },
  get claudeStartupProbe() { return claudeStartupProbe; },
  get companionAssembly() { return companionAssembly; },
  get currentDeviceId() { return currentDeviceId; },
  resolveFallbackDeviceId: hostDeviceIdentity.resolveProfileDeviceId,
  get currentSessionToken() { return currentSessionToken; },
  get groupEntry() { return groupEntry; },
  get hostSsh() { return hostSsh; },
  get hostUsageService() { return hostUsageService; },
  get mcpProviders() { return currentMcpProviders; },
  get orca() { return orca; },
  get setupBrowser() { return platformTools?.browser ?? null; },
  get platformClient() { return platformClient; },
  get pluginGateway() { return pluginGateway; },
  get plugins() { return plugins; },
  get pluginWindowPrompts() { return wave4Confirmations?.pluginWindowPrompts ?? null; },
  get providerConfig() { return providerConfig; },
  get recoverSkillInstalls() { return recoverSkillInstalls; },
  get telegram() { return telegram; },
  getWorktreeLifecycle: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir),
};
const hostAssemblyContext = createHostAssemblyContext(hostAssemblySources(hostWiringServices));
const hostExitWrites = createHostExitWrites({
  closeLocalAgent: () => hostAssemblyContext.localAgent.closeForExit(),
  warn: (unfinished, reason) => hostLog.warn('profile writers left open at exit', { unfinished, reason }),
});
const selfHostedRelayOwner = wireHostRelayOwner(hostWiringServices,
  { isHeldForDesktop: () => inputQueue.isHeldForDesktop(), profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
    relaySettings: () => deviceLink?.readRelaySettings() ?? null });
const hostLearn = learnRuntimeFor(hostAssemblyContext);
const hostPrFollow = createHostPrFollow(hostAssemblyContext, { scheduler: hostScheduler, isSessionBusy: inputQueue.isTurnRunning, log: hostLog });
const hostSettingsObservation = settingsObservationRuntimeFor(hostWiringServices, instanceId);
const hostRegionalIm = imRegionalProductionFor(hostAssemblyContext);
const resumeCompanionInvitations = createHostCompanionRecovery({ profileDir, profile: () => hostAssemblyContext.companionProfile, servicePath,
  im: hostRegionalIm, isReady: () => runtime.state === 'ready' && account.authenticated && !authClosed && !hostWriteRefusal() });
providerGroupCutover.start(hostWiringServices, {
  deviceLink: () => deviceLink,
  codexRuntime: () => codexRuntime,
  fastPolicies: hostFastPolicies,
  remoteProviderAccess: () => remoteProviderAccessStore,
  remoteModelAccess: () => pluginEngines?.remoteModelAccess,
  hostUsageService: () => hostUsageService,
  goal: () => hostGoal,
  companionShadow: hostCompanionShadow,
  runtimeSelection: () => runtimeSelection,
  withAvailabilityPolicyMutation: hostProviderSettings.withAvailabilityPolicyMutation,
  shareExecution: () => sharedModelGroupPort,
});
const ipcRoute = createSkillhubHostIpcRoute({
  deletionReplies: true,
  instanceId,
  silentChannels: BUILTIN_API_KEY_SILENT_CHANNELS,
  captureReplyScope: createHostReplyScopes(hostAssemblyContext),
  bindings: createHostIpcBindings({
    getBuiltinApiKeyPresence: () => providerConfig?.hasBuiltinApiKey,
    builtinApiKeyWrites: {
      ...taskWriteAdmission,
      getBuiltinApiKeyWriter: ownerId => providerConfig?.builtinApiKeyWriter(ownerId),
      onBuiltinApiKeyChanged: ownerStamp => {
        eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.PROVIDER_CHANGED, payload: {}, ownerStamp });
        tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, ownerStamp);
      },
    },
    cloudComputer: {
      ...taskWriteAdmission,
      request: serverApi,
      token: () => currentSessionToken,
      baseUrl: () => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
    },
    ownerLocations,
    readDesktopGroups: () => groupEntry?.listDesktopGroups(),
    hiddenChatGroups: (input, ctx) => groupEntry?.hiddenChatGroups(input, ctx),
    ...assembleMakerBinaryVersion({
      binaries: harnessBinaries,
      isRuntimeReady: () => runtime.state === 'ready' && agentGraph !== null,
      profileDir,
    }),
    memoryEntries: {
      ...taskWriteAdmission,
      getManager: () => makerMemory,
      profileHold: () => inputQueue.profileHoldReason(),
    },
    ...hostMemorySettings,
    getWorktree: () => hostWorktreeLifecycle ??= createHostWorktreeLifecycle(profileDir),
    listWorktreeProvisioning: () => hostWorktreeProvisioning?.listSnapshots() ?? [],
    taskProjections: {
      ...taskWriteAdmission,
      commitProvisional: commitClientProvisionalSession,
      runAutoTitle: hostAutoTitle.runAutoTitle,
      isTurnRunning: inputQueue.isTurnRunning,
      isTurnContinuationPending: inputQueue.isTurnContinuationPending,
      isLiveTurnRunning: inputQueue.isLiveTurnRunning,
      capturePiSkillPreparation: inputQueue.capturePiSkillPreparation,
      preparePiSkillRuntime: inputQueue.preparePiSkillRuntime,
    },
    botDirectory,
    botGroupOutbox: hostBotGroupOutbox.botGroupOutbox,
    skillhub: {
      readCloudUserId: () => account.authenticated ? accountUser?.id ?? null : null,
      prepareSharedSkills: () => sharedGlobalSkills.ensureSharedGlobalSkills(),
      registerUninstallRecovery: recovery => { recoverNativeSkillUninstalls = recovery; },
      registerUninstallHandoff: (handoff, draining) => { nativeSkillHandoff = handoff; nativeSkillDraining = draining; },
      getProjectSkillMaker: () => agentGraph?.maker,
      registerInstallRecovery: (recovery, drain) => { recoverSkillInstalls = recovery; drainSkillInstalls = drain; },
      installProgress: ({ document, owner }, progress) => eventHub.publishNativeProgress({ document, ownerStamp: owner, progress }),
      installDownload: (options, check) => downloadSkillPackage({ ...options,
        request: (url, init) => hostOutbound.guardedOutboundFetch(url, { ...init, credentials: 'omit' }, () => {
          try { check(); }
          catch { throw new DownloadError('URL_POLICY', 'Skill download authorization changed'); }
        }) }),
      onUninstallRecoveryError: reportSkillRecoveryError,
      getMaker: () => {
        if (!agentGraph) throwIpcError('PRECONDITION_FAILED', 'Agent runtime is not ready');
        return agentGraph.maker;
      },
      getManagedSkillRoots: () => pluginManager?.managedRootDirs() ?? [],
      verifySkillSnapshot: expected => plugins?.verifySkillSnapshot(expected) ?? Promise.resolve(false),
      assertWritable: assertHostIpcWritable,
      profileHoldGeneration: inputQueue.profileHoldGeneration,
      onLocalStateChanged: ownerStamp => eventHub.publish({ type: 'plugin_push',
        channel: SKILLHUB_LOCAL_STATE_CHANGED, payload: {}, ownerStamp }),
      publication: {
        owner: () => ({
          id: getActiveDataOwnerPushStamp().dataOwnerId,
          authorId: accountUser?.membershipKind === 'org'
            ? accountUser.orgSlug ?? accountUser.id
            : accountUser?.id ?? '',
        }),
        memberId: () => accountUser?.id ?? null,
        ownerType: () => accountUser?.membershipKind === 'org' ? 'organization' : 'personal',
        canPublish: canPublishSkillhub,
        policy: () => deriveSkillhubIdentityPolicy(accountUser),
        upload: createSkillhubPackageUpload(hostOutbound.guardedOutboundFetch, assertHostIpcWritable),
        onProfileHold: profileHolds.subscribe,
        onProgress: (ownerStamp, payload) => eventHub.publish({ type: 'plugin_push',
          channel: SKILLHUB_PUBLISH_PROGRESS, ownerStamp, payload }),
      },
      onUsageRefreshed: ownerStamp => eventHub.publish({ type: 'plugin_push',
        channel: 'skillhub:usage-analytics-refreshed', payload: {}, ownerStamp }),
      fetch: skillhubMarketFetch,
    },
    pluginMarket: {
      reads: pluginMarketReads,
      pages: officialModelPages,
      owner: () => {
        const stamp = getActiveDataOwnerPushStamp();
        return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
      },
      isBoundaryPending: isAppSessionBoundaryPending,
    },
    getLiveSession: id => agentGraph?.maker.getSession(id),
    getContextLiveSession: id => agentGraph?.maker.getSession(id),
    ...assembleDatabaseSizeWarning(profileDir, runtime, () =>
      eventHub.publish({ type: 'plugin_push', channel: 'database-size-warning:changed', payload: undefined })),
    getBotModelChain: () => botModelChainStore,
    getImProjectionPorts: async () => ({
      providers: await readImProjectionProviders(),
      visibilityOverride: readHostModelVisibility,
      capabilitySupported: agent => {
        try { return agentGraph?.maker.getCapabilities(agent).turnPermissionPolicy?.supported.supported === true; }
        catch { return false; }
      },
    }),
    prepareImDefaultSettingsChange: createHostImDefaultSettingsPrepare({
      readOrchestratorConfig: channel => getImOrchestrator(channel)?.adapter.config,
      getDbClient,
      log: hostLog,
    }),
    profileHoldGeneration: () => inputQueue.profileHoldGeneration(),
    capturePushStamp: () => captureDataOwnerBroadcastScope().ownerStamp,
    broadcastBotReadStateChanged: (payload, ownerStamp) => eventHub.publish({
      type: 'plugin_push',
      channel: 'local-db:bots:read-state:changed',
      payload,
      ...(ownerStamp ? { ownerStamp } : {}),
    }),
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    isOwnerCurrent: ingress => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    assertWritable: assertHostIpcWritable,
    getCodexHome: () => path.join(profileDir, 'codex-home'),
    getCodexBinaryPath: () => (activeCodexAvailable ? tryLaunchHarnessPath('codex') : null),
    readAgentMemoryStatus: createHostMemoryStatusReader({
      getRuntime: () => runtime.state === 'ready' ? agentGraph ?? null : null,
      hasMemoryManager: () => Boolean(makerMemory),
    }),
    readSession: (providerId, query) => readDefaultSubscriptionSessionAccount(providerId, query, { localView: true }),
    readPluginEngineSession: readPluginEngineSessionAccountSnapshot,
    readUsage: readDefaultSubscriptionUsage,
    readPool: (providerId, options) => readDefaultSubscriptionPoolView(providerId, {
      ...options, readTask: id => agentGraph?.maker.getSessionMeta(id),
    }),
    readPluginEnginePool: readPluginEnginePoolSnapshot,
    getSelectableCatalog: () => agentGraph?.modelContext.getSelectableCatalog() ?? getActiveCatalog(),
    resolveContextWindowBounds: input => {
      if (!agentGraph) throwIpcError('PRECONDITION_FAILED', 'Host agent runtime is not ready');
      return agentGraph.modelWindow.resolveSessionContextWindowBounds(input);
    },
    readRemoteContextWindowCatalog,
    onRemoteContextWindowCatalogError: warnRemoteContextWindowCatalogError,
    assertReviewSettingsUnlocked: sessionId => runtimeSelection.assertReviewSettingsUnlocked(sessionId),
    updateSessionContextWindowBudget: async (sessionId, budget) => {
      await serverDeps.updateSession(sessionId, { contextWindowBudget: budget });
    },
    refreshContextSettings: targets => runtimeSelection.refreshContextSettings(
      targets,
      (model, agent) => agentGraph?.modelContext.resolveContextProviderId(getActiveCatalog(), agent, null, model) ?? null,
    ),
    ...hostProviderSettings,
    listProviderIds: () => getActiveCatalog().providers.map(provider => provider.id),
    setRemoteProviderInvocationEnabled: async (providerId, enabled) => {
      if (!remoteProviderAccessStore) {
        throwIpcError('PRECONDITION_FAILED', 'Host runtime is not ready');
      }
      await remoteProviderAccessStore.setRemoteProviderInvocationEnabled(providerId, enabled);
    },
    refreshCustomProviders: async () => {
      await providerConfig?.list();
    },
    hasCodexRuntime: () => Boolean(agentGraph?.codex),
    applyCodexSpawnConfigChangeWithRestart: (persist, stillValid) => {
      if (!agentGraph) {
        throwIpcError('PRECONDITION_FAILED', 'Host agent runtime is not ready');
      }
      return agentGraph.applyCodexSpawnConfigChangeWithRestart(persist, stillValid);
    },
    broadcastModelFavoritesChanged: () => {
      const ownerStamp = getActiveDataOwnerPushStamp();
      eventHub.publish({ type: 'plugin_push', channel: MODEL_FAVORITES_CHANGED, payload: {}, ownerStamp });
      tapWindowBroadcast(MODEL_FAVORITES_CHANGED, {}, ownerStamp);
    },
    getUsageService: () => hostUsageService,
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    getBrowserRuntime: () => platformTools?.browser ?? null,
    getCustomMcp: () => pluginGateway?.customMcp ?? null,
    getMcpDuplicates: () => ownerMcpDuplicates,
    getMcpProviders: () => currentMcpProviders,
    readEffectiveBotModelSelection: config => readBotModelSelectionForMcp
      ? readBotModelSelectionForMcp(config)
      : Promise.resolve({ chain: [], followsCindyDefault: false }),
    pickModelGroupRoute: (groupId, options) => hostModelGroups.pickModelGroupRoute(groupId, options),
    getPendingSwitchIntent: sessionId => runtimeSelection.getPendingSwitchIntent(sessionId),
    getBotLiveSession: sessionId => agentGraph?.maker.getSession(sessionId),
    broadcastMcpChanged,
    refreshMcpHarnesses,
    getPiPackages: () => agentGraph?.piPackages ?? null,
    getScheduleGhosts: () => plugins,
    getScheduleOperations: access => access === 'write'
      ? hostScheduler.localWriteOperations
      : hostScheduler.localOperations,
    isBotToolsetAvailable: input => isBotToolsetProviderAvailable(currentMcpProviders, input),
    invalidatePiEnvironment: () => mcpRuntime?.invalidatePiEnvironment(),
    refreshCodexMcpEnvironment: reason =>
      agentGraph ? agentGraph.refreshCodexMcpEnvironment(reason) : Promise.resolve({ codexMcpRefreshed: true }),
    syncLiveSessionsMcp: reason => agentGraph
      ? agentGraph.maker.syncLiveSessionsMcp({ reason })
      : Promise.resolve(),
    getGhostSetupInteractionBridge: () => plugins?.authorization.bridge ?? null,
    getWorkerPermissionSeed: () => orca,
  }, hostAssemblyContext),
  readOwnerStamp: getActiveDataOwnerPushStamp,
  isOwnerBoundaryPending: isAppSessionBoundaryPending,
  allowOwnerDrainSettlement: () => nativeSkillDraining?.('owner') ?? false,
  assertWritable: assertHostIpcWritable,
  log: createHostIpcLogger(ipcLog),
});

setClaudeBackgroundActivityBroadcaster((payload) => {
  eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_BACKGROUND_ACTIVITY_CHANGED, payload });
});
setClaudeBackgroundCommandWorkBroadcaster((payload) => {
  eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.SESSION_BACKGROUND_WORK_CHANGED, payload });
});
setPluginEngineBackgroundWorkListener((sessionId, active, options) => {
  eventHub.publish({
    type: 'session_background_work',
    sessionId,
    active,
    turnStarting: options.turnStarting,
  });
});

const sessionMove = createHostSessionMovePorts({
  profileDir,
  getMakerIfReady: () => agentGraph?.maker ?? null,
  isTurnRunning: (id: string) => inputQueue.isTurnRunning(id),
  closeRuntime: (id: string) => inputQueue.closeRuntime(id),
  publish: event => eventHub.publish(event),
});
setLiveCcSessionBridge(sessionMove.liveCcSessionBridge);

const profileServices = bindHostProfileServices({
  profileHoldReason: inputQueue.profileHoldReason,
  profileHoldGeneration: inputQueue.profileHoldGeneration,
});
const runtimePluginSettings = profileServices.plugins({
  maker: { getSessionMeta: id => {
    if (!agentGraph) throw new Error('Host runtime not ready');
    return agentGraph.maker.getSessionMeta(id);
  } },
  selection: runtimeSelection,
  resolveGhostControlPointPlugin: (point, id) => {
    if (!plugins) throw new Error('Host plugin runtime not ready');
    return plugins.taskPlugins.resolveGhostControlPointPlugin(point, id);
  },
  publish: event => eventHub.publish(event),
});
const isHostTaskBusyForArchive = hostSessionStop.busy.forArchive;

const listHostInTurnSessionIds = (): string[] => {
  const ids = new Set<string>(inputQueue.listRunningTurnSessionIds());
  if (agentGraph) {
    for (const session of agentGraph.maker.listActiveSessions()) {
      if (session.isTurnRunning()) ids.add(session.id);
    }
  }
  return [...ids];
};

const hostRelaunchActivity = createHostRelaunchActivity({
  resolveSources: () => ({
    anySessionInTurn: hostSessionStop.anySessionInTurn,
    listClaudeBackgroundSessions: () => listActiveClaudeBackgroundActivitySessions(),
    anyGhostSessionBusy: () => plugins?.anySessionBusy() ?? false,
    anyBackgroundBashRunning: () => {
      if (!agentGraph) {
        return !isSettledWithoutAgentGraph({
          startupSettled,
          shuttingDown,
          hasAgentGraph: false,
          ensureRuntimeInFlight: ensureRuntimeInFlight > 0,
          guestAdoptionBusy: hostGuestAdoption.isBusy(),
          localRuntimePending,
          boundaryPending: isAppSessionBoundaryPending(),
          accountSwitchBusy: accountSwitcher.isBusy(),
          loginCommitSealed: loginFlow.isCommitSealed(),
          invalidating: Boolean(invalidation),
          logoutInFlight,
          authRefreshInFlight: Boolean(authRefreshFlight),
          startupRetryInFlight: startupRetry.isRunning(),
          deletionBusy: Boolean(deletionFlight?.busy),
        });
      }
      return agentGraph.maker.listActiveSessions().some(session => session.listBackgroundTasks().length > 0);
    },
    anyCindySlotJobRunning: () => plugins?.anyCindyRequestRunning() ?? false,
    anyPiSubagentRunning: () => hasActivePiSubagentRunsSync(
      path.join(resolveHostDataDir(), 'pi-agent-home'),
      { hostPid: process.pid },
    ),
    anySchedulerRunRunning: () => hostScheduler.hasRunningRuns(),
  }),
  listInTurnSessionIds: listHostInTurnSessionIds,
  describeTurns: () => describeRelaunchTurns(listHostInTurnSessionIds),
  readPiActivityForBanner: () => hasActivePiSubagentRuns(
    path.join(resolveHostDataDir(), 'pi-agent-home'),
    { hostPid: process.pid },
  ),
  logInfo: (message, fields) => hostLog.info(message, fields),
});

const serverDeps = {
  migrationProgress, ownsRelayConnection: () => deviceLink?.ownsRelayConnection() === true, isStartupSettled: () => startupSettled, isStartupRetrying: () => startupRetry.isRunning(),
  bots: createBotProfilesWebReads({ botDirectory, owner: getActiveDataOwnerPushStamp }),
  runtimePluginSettings,
  relaunchActivity: hostRelaunchActivity,
  pluginChromium: () => chromiumReadiness,
  legacyPluginApprovals: () => plugins?.legacyPluginApprovals() ?? null,
  ipcRoute,
  requiresNativeOwnerEvent, workerChangeOwner,
  readSessionOwnerStamp,
  connectProjectSearch: projectSearch.connect,
  officialModelPages,
  connectGitWatch: (stream: string, owner: HostIpcOwnerStamp) => connectAssembledGitWatch(hostAssemblyContext, stream, owner),
  authorizeLogout: (body: unknown, source?: AbortSignal) => {
    accountLeave.start('logout', body, source);
    if (deletionFlight?.committed || accountSwitcher.isBusy()) throw Object.assign(new Error('AUTH_FLOW_SUPERSEDED'), { code: 'AUTH_FLOW_SUPERSEDED' });
  },
  beginOwnerBoundaryStop: () => {
    const release = ownerBoundary.begin();
    logoutInFlight = true;
    return () => { logoutInFlight = false; release(); };
  },
  isNativeSkillDraining: () => nativeSkillDraining?.() ?? false,
  profileHold: hostWriteRefusal,
  profileHoldGeneration: inputQueue.profileHoldGeneration,
  readOwnerStamp: getActiveDataOwnerPushStamp,
  browserBackend: (handler: keyof NonNullable<typeof platformTools>['browserSettings'], payload: unknown) => {
    if (!platformTools) throw new Error('HOST_RUNTIME_NOT_READY');
    return platformTools.browserSettings[handler](undefined, payload);
  },
  executeTaskTags: taskTags.executeTaskTags,
  searchConversations: executeConversationSearch,
  rightSidebarTabs: createRightSidebarTabsService({
    getDb: () => getDbClient().drizzle,
    changed: sessionId => { eventHub.publish({ type: 'right_sidebar_tabs_changed', sessionId }); },
  }),
  projectSearch,
  ...windowTerminalAssembly,
  instanceId,
  isOwnerReady: () => isHostOwnerReady({
    runtimeState: runtime.state,
    runtimeOwner: runtime.owner,
    activeOwner,
    authenticated: account.authenticated,
    sessionMode: getActiveAppSession().mode,
    boundaryPending: isAppSessionBoundaryPending(),
  }),
  isCleanlySignedOutIdle: () =>
    startupSettled
    && !shuttingDown
    && !account.authenticated
    && getActiveAppSession().mode === 'signed-out'
    && !localRuntimePending
    && !agentGraph
    && runtime.state !== 'ready'
    && !runtime.unavailable
    && !isAppSessionBoundaryPending()
    && !accountSwitcher.isBusy()
    && !loginFlow.isCommitSealed()
    && !invalidation,
  ownerUnavailableReason: () => (!runtime.unavailable ? null
    : runtime.unavailable === HOST_PROFILE_IN_USE_BY_DESKTOP
      ? { reason: runtime.unavailable, message: profileInUseAtStartMessage() }
      : { reason: runtime.unavailable }),
  ensureLocalDbReady: (
    input: { readonly ownerId: string; readonly guestAdoption?: import('../../desktop/src/shared/guestAdoption.js').GuestAdoptionRequest },
    onProgress?: (progress: import('./auth/hostGuestAdoptionCore.ts').HostGuestAdoptionProgressEvent) => void,
  ) => hostGuestAdoption.ensureReadyForClient(input.ownerId, input.guestAdoption, onProgress),
  onClientAttachment: (supportsGuestAdoption: boolean) => hostGuestAdoption.onClientAttachment(supportsGuestAdoption),
  onNativeClientChanged: (connected: boolean) => hostGuestAdoption.onNativeClientChanged(connected),
  claimStop: (intent: HostStopIntent) => hostStop.claimStop(intent),
  subagentRuns: subagentReads,
  token: apiToken,
  shimPath: layout.shimPath,
  shimPrebuilt: layout.packaged,
  bootValues: () => {
    const profile = currentProfileSettings();
    return {
      appVersion: layout.version,
      platform: process.platform,
      osRelease: os.release(),
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      voiceInput: profile.voiceInput,
      harness: harnessBinaries.status(),
      auth: account.authenticated && accountUser
        ? { user: accountUser, ownerId: runtime.owner, realm: account.realm }
        : {},
      appearance: profile.appearance,
      layout: profile.layout,
      sidebar: profile.sidebar,
      analytics: profile.analytics,
      appShortcuts: profile.appShortcuts,
    };
  },
  profile: async () => currentProfileSettings(),
  settings: {
    setAppearance: async (patch: unknown) => writeProfileAppearance(patch),
    resetAppearance: async () => writeProfileAppearance({ ...DEFAULT_APPEARANCE_SETTINGS }),
    setLayout: async (layout: unknown) => {
      const applied = writeLayout(hostProfileInput(), layout);
      eventHub.publish({ type: 'settings_changed', domain: 'layout', value: applied });
      return applied;
    },
    resetLayout: async () => {
      const applied = writeLayout(hostProfileInput(), createDefaultLayout());
      eventHub.publish({ type: 'settings_changed', domain: 'layout', value: applied });
      return applied;
    },
    setSidebar: (value: unknown) => applySidebarSettingsChange(value, event => eventHub.publish(event)),
    setShortcuts: async (change: unknown) => {
      const applied = await applyAppShortcutChange(hostProfileInput(), change);
      eventHub.publish({ type: 'settings_changed', domain: 'shortcuts', value: applied });
      return applied;
    },
  },
  webDir: () => (existsSync(path.join(webDir, 'index.html')) ? webDir : null),
  probe: async () => ({
    status: 'ok',
    service: 'cindy-host',
    clientProtocol: 1,
    clientHandoffReady: clientMigrationContract.ready,
    instanceId,
    pid: process.pid,
    region: resolveHostRegion(),
    dataDir: resolveHostDataDir(),
    outboundProxy: describeHostOutboundProxy(),
    runtime: activeOwner === null
      ? runtime
      : { ...runtime, skillProjectionBoundary: observeSkillProjectionBoundary(activeOwner) },
    remote: deviceLink?.state() ?? { enabled: false, status: 'offline' },
    account,
    harness: await harnessBinaries.readStatus(),
    claude: claudeState,
    maker: agentGraph ? { agents: agentGraph.agents } : null,
    sessions: sessionStorage ? (await listActiveSessions(sessionStorage)).length : null,
  }),
  me: async () => ({
    owner: runtime.owner,
    authenticated: account.authenticated,
    realm: account.realm,
    user: accountUser,
  }),
  getAuthState: readSettledAuthState,
  agentAuthState: async (kind: 'claude-code' | 'codex' | 'pi') => {
    if (!HOST_HARNESS_KINDS.includes(kind)) throw new Error('Invalid agent kind');
    if (!agentGraph?.instances[kind]) return { authenticated: false, errorReason: 'runtime_unavailable' };
    return agentGraph.maker.getAgentAuthState(kind);
  },
  agentStatus: async (kind: 'claude-code' | 'codex' | 'pi', binaryOnly = false) => {
    if (!HOST_HARNESS_KINDS.includes(kind)) throw new Error('Invalid agent kind');
    return (binaryOnly ? agentGraph?.maker.getAgentStatus(kind, { binaryOnly: true }) : agentGraph?.maker.getAgentStatus(kind))
      ?? { binaryReady: false, binaryPath: null, authReady: false };
  },
  agentAuthInvoke: (channel: string, args: unknown[], caller: string) => {
    if (!agentAuth) throw new Error('Agent runtime is unavailable');
    return agentAuth.invoke(channel, args, caller);
  },
  releaseAuthCaller: (caller: string) => { agentAuth?.releaseCaller(caller); hostConfirmations?.cancelCaller(caller); },
  connectController(caller: string, send: Parameters<NonNullable<typeof hostConfirmations>['connect']>[1]) {
    const disconnect = hostConfirmations?.connect(caller, send);
    if (caller !== `local-api:${instanceId}`) return () => disconnect?.();
    const connection = Symbol();
    nativeEventConnections.add(connection);
    return Object.assign(() => {
      if (nativeEventConnections.delete(connection)) disconnect?.();
    }, { registerDocument(document: string, sendToDocument: typeof send) {
      const owner = readSessionOwnerStamp();
      return owner && nativeEventConnections.has(connection)
        ? disconnect?.registerDocument(document, owner, sendToDocument) ?? null : null;
    } });
  },
  resolvePluginConfirmation: (caller: string, kind: 'confirm' | 'install', requestId: string, confirmed: boolean) =>
    hostConfirmations?.resolve(caller, kind, requestId, confirmed) ?? false,
  cancelPendingAuth: async () => {
    agentAuth?.close();
    await providerConfig?.cancelLogins();
  },
  listRunningSessions: (options: unknown) => listRunningSessions(
    agentGraph?.maker,
    options,
    deviceLink ? () => deviceLink!.getSessionActivityMap() : undefined,
    () => hostWorktreeProvisioning?.listSnapshots() ?? [],
    deviceLink ? () => deviceLink!.getPublishableActivityMap() : undefined,
  ),
  refreshAuth: async () => {
    if (startupRetry.nudge()) {
      const state = await readSettledAuthState();
      return { ok: state.authenticated, ...state };
    }
    const ok = await refreshAuthSession();
    return { ok, ...projectAuthState() };
  },
  authAccounts: {
    loginEpoch: () => loginFlow.epoch(),
    list: async (input?: Parameters<typeof accountLeave.preview>[0], source?: AbortSignal) => {
      if (input?.leaveAction !== undefined) return accountLeave.preview(input, source);
      await startup.catch(() => undefined);
      return accountSwitcher.listAccounts();
    },
    sync: async () => {
      await startup.catch(() => undefined);
      return accountSwitcher.syncAccounts();
    },
    switchAccount: (input: { accountKey?: unknown; interruptConfirmed?: boolean }, source?: AbortSignal) => {
      const checkSharedExecution = accountLeave.start('switch', input, source, input.accountKey);
      return withStartupRetryHeld(() => accountSwitcher.switchAccount({
        checkSharedExecution,
        accountKey: input.accountKey,
        interruptConfirmed: input.interruptConfirmed,
      }));
    },
    beginAdd: async (input?: unknown, source?: AbortSignal) => {
      const epoch = loginFlow.epoch();
      const check = accountLeave.start('add-account', input, source);
      await startup.catch(() => undefined);
      if (epoch !== loginFlow.epoch()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      return loginFlow.begin(check);
    },
    dispatchLoginAction: async (action: unknown, source?: AbortSignal) => {
      const epoch = loginFlow.epoch();
      if (!loginFlow.acceptsDocument(source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      await startup.catch(() => undefined);
      if (epoch !== loginFlow.epoch()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      return loginFlow.dispatchAction(action, source);
    },
    getLoginState: async (source?: AbortSignal) => {
      const epoch = loginFlow.epoch();
      if (!loginFlow.acceptsDocument(source)) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      await startup.catch(() => undefined);
      if (epoch !== loginFlow.epoch()) return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      return loginFlow.getState(source);
    },
    getCaptchaChallengeUrl: () => loginFlow.getCaptchaChallengeUrl(),
    cancelAdd: (source?: AbortSignal) => loginFlow.cancelForDocument(source, accountLeave.cancelAdd),
  },
  logout: async () => {
    await withStartupRetryHeld(async () => {
      if (deletionFlight?.committed === true) throwIpcError('PRECONDITION_FAILED', 'Account deletion in progress');
      logoutInFlight = true;
    });
    liveRuntime.retire(); stopWave4Ingress();
    authClosed = true;
    cloudGuestCommands.stop();
    loginFlow.cancel();
    await accountSwitcher.waitForIdle();
    authClosed = true;
    loginFlow.dispose();
    const outgoingOwner = activeOwner;
    const heldAtLogout = inputQueue.isHeldForDesktop();
    const outgoingUser = accountUser;
    let loggedOut = false;
    const releaseBoundary = await beginHostOwnerHandoff();
    try {
      const { result, errors } = await runOwnerBoundary(ownerBoundary, {
        beforeDispose: async () => {
          const receipt = await retireRemoteDaemon('logout');
          await deviceLink?.sshAccessSignedOut().catch(() => undefined);
          await waitAuthRefreshFlightForBoundary('logout');
          if (receipt?.status === 'failed') throw new Error('Remote daemon revocation failed');
        },
        dispose: disposeOwnerRuntime,
        afterDispose: async () => {
          const realm = (account.realm ?? resolveHostRegion()) as 'cn' | 'global';
          const endpoints = readAuthEndpoints(realm);
          const store = await createCredentialStore({
            userDataDir: resolveHostDataDir(),
            keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
          });
          const client = new CindyAuthClient({
            baseUrl: endpoints.authApiBaseUrl,
            region: realm,
            deviceId: hostDeviceIdentity.resolveSessionDeviceId(store.read(AUTH_SESSION_KEY)),
            clientType: 'desktop',
            fetch: (input, init) => hostAuthFetch(input, init),
          });
          const signedOut = await withCrossProcessLock(
            path.join(resolveHostDataDir(), AUTH_ACCOUNT_VAULT_LOCK_FILE),
            { label: 'auth-account-vault', waitMs: 5000 },
            async (lock) => {
              if (!lock.held) throw new Error('Saved account credentials are busy; retry logout');
              return logoutHostSession({
                store, ownerId: outgoingUser?.id, passportId: outgoingUser?.passportId,
                refresh: (token) => client.refresh(token),
                logout: (accessToken) => client.logout(accessToken),
              });
            },
          );
          loggedOut = true;
          return signedOut;
        },
      });
      if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Logout did not complete cleanly');
      return result;
    } finally {
      try {
        if (loggedOut && outgoingOwner) {
          await sweepOwnerSkillProjectionsAtLogout({ userDataDir: resolveHostDataDir(), ownerId: outgoingOwner,
            isProfileHeld: () => heldAtLogout, warn: (message, fields) => hostLog.warn(message, fields) });
        }
      }
      finally {
        logoutInFlight = false;
        if (loggedOut) {
          runtime.unavailable = null;
          runtime.unavailableMultipleAccounts = false;
        }
        commitVolatileAppSession('signed-out', null, true);
        releaseBoundary();
        eventHub.clear();
        eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
      }
    }
  },
  listSessions: async (body?: Record<string, unknown>) => {
    if (!sessionStorage) return [];
    void hostTaskSummary.sessionsListed();
    return readHostSessionList(getDbClient().drizzle, body);
  },
  readProjectInfo,
  readProjectIconImage,
  resolveAutomaticProjectIcon,
  updateProjectInfo: profileServices.project({
    platform: () => platformClient,
    changed: catalogChanged => eventHub.publish({ type: 'project_aliases_changed', catalogChanged }),
  }),
  ...assembleProjectAliases(() => eventHub.publish({ type: 'project_aliases_changed' })),
  listRecentWorkdirs: async () => {
    const { listRecentWorkdirs } = await import('../../desktop/src/main/localDb/ipc/recentWorkdirsCore.ts');
    return listRecentWorkdirs();
  },
  interruptedPending: async () => {
    const { listInterruptedPendingRows } = await import('../../desktop/src/main/localDb/sessionActiveTurn.ts');
    return (await listInterruptedPendingRows({ includeBotTasks: false })).map((row) => row.sessionId);
  },
  errorTailPending: async () => {
    const { listErrorTailPendingSessionIds } = await import('../../desktop/src/main/localDb/sessionActiveTurn.ts');
    return listErrorTailPendingSessionIds();
  },
  interruptedCandidates: () => startupResume.candidates(),
  updateSession: (() => {
    const run = createHostSessionUpdate({
      isBusyForArchive: isHostTaskBusyForArchive,
      restoreTaskToActive: taskRestore.restoreTaskToActive,
      publish: event => eventHub.publish(event),
      setModel: (...args) => runtimeSelection.setModel(...args),
      persistSessionFields: (sessionId, patch) => runtimeSelection.persistSessionFields(sessionId, patch),
      move: sessionMove.move,
      onManualTitleWrite: sessionId => hostAutoTitle.markManuallyRenamed(sessionId),
      onPinned: hostTaskSummary.pinned,
      onSoftDelete: async (sessionId, owner) => {
        await inputQueue.disposeSession(sessionId, { deleted: true });
        if (getCurrentDbClientSnapshot() !== owner) return;
        releaseSharedWorkspace(sessionId);
        runtimeSelection.clearIntent(sessionId);
        void recoverGeneratedImagesForHistory(sessionId).catch(() => undefined);
        try { removeSessionModelInterface(sessionId); } catch (error) {
          hostLog.warn('session interface snapshot cleanup failed', { sessionId, error: String(error) });
        }
        void removeTurnChangeSetsForSession(sessionId).catch(error =>
          hostLog.warn('turn change-set cleanup failed', { sessionId, err: error instanceof Error ? error.message : String(error) }));
        forgetProvisionalSession(sessionId);
      },
    });
    return (sessionId: string, patch: Record<string, unknown>, options?: SessionUpdateOptions,
      assertRemote?: () => void, onWriteDispatched?: () => void) => {
      const owner = activeOwnerScopeKey();
      return run(sessionId, patch, options, () => {
        assertRemote?.();
        const held = inputQueue.profileHoldReason();
        if (held) throw holdError(held);
        if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()) throwIpcError('NOT_FOUND', 'Host account changed');
      }, onWriteDispatched);
    };
  })(),
  setSessionModel: (sessionId: string, model: unknown, providerId: unknown, revision: unknown, selection: unknown) =>
    runtimeSelection.setModel(sessionId, model, providerId, revision, selection),
  setSessionEffort: (sessionId: unknown, effort: unknown, options?: unknown) => runtimeSelection.setEffort(sessionId, effort, options),
  setSessionFastMode: (sessionId: unknown, requestedSpeed: unknown) => runtimeSelection.setFastMode(sessionId, requestedSpeed),
  setSessionThinkingEnabled: (sessionId: unknown, enabled: unknown) => runtimeSelection.setThinkingEnabled(sessionId, enabled),
  setSessionPermissionMode: (sessionId: unknown, mode: unknown) => runtimeSelection.setPermissionMode(sessionId, mode),
  setSessionPlanMode: (sessionId: unknown, enabled: unknown) => runtimeSelection.setPlanMode(sessionId, enabled),
  switchSessionAgent: async (
    sessionId: string,
    targetAgentKind: string,
    model: string,
    providerId: string | null,
    effort?: unknown,
    fastMode?: unknown,
    options?: unknown,
    thinking?: unknown,
  ) => {
    const confirmedContextWindow = readSwitchOptionsConfirmedContextWindow(options);
    const agentDeviceId = readSwitchOptionsAgentDeviceId(options);
    assertCreateRemoteTargetSupported({ agentDeviceId, agentKind: targetAgentKind });
    return runtimeSelection.switchAgent({
      sessionId, targetAgentKind, model, providerId, effort, fastMode,
      ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
      ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
      thinking,
    });
  },
  getSessionAgentSwitchIntent: (sessionId: string) => runtimeSelection.readIntent(sessionId),
  autoTitle: (input: { sessionId?: unknown; text?: unknown; isUserText?: unknown; agentKind?: unknown }) =>
    hostAutoTitle.runAutoTitle(input),
  getSession: async (sessionId: string, ordinaryOnly?: boolean) => {
    return readHostSession(getDbClient().drizzle, sessionId, ordinaryOnly);
  },
  deleteSession: lockSessionRoute(async (sessionId: string) => {
    if (!sessionStorage) throw new Error('agent runtime is not ready');
    const attachmentRoot = imAttachmentsRoot();
    const existing = await sessionStorage.get(sessionId);
    if (!existing) return { deleted: false, sessionId };
    await inputQueue.disposeSession(sessionId);
    runtimeSelection.clearIntent(sessionId);
    await sessionStorage.delete(sessionId);
    void hostExitWrites.hold(removeImSessionAttachmentDirs(sessionId, attachmentRoot)).catch(() => {
      hostLog.warn('IM attachment cleanup failed', { sessionId });
    });
    void recoverGeneratedImagesForHistory(sessionId).catch(() => undefined);
    cleanupSessionRuntimeForTerminalStatus(sessionId, 'deleted');
    try { removeSessionModelInterface(sessionId); } catch (error) {
      hostLog.warn('session interface snapshot cleanup failed', { sessionId, error: String(error) });
    }
    void removeTurnChangeSetsForSession(sessionId).catch(error =>
      hostLog.warn('turn change-set cleanup failed', { sessionId, err: error instanceof Error ? error.message : String(error) }));
    forgetProvisionalSession(sessionId);
    eventHub.publish({ type: 'session_changed', action: 'delete', sessionId, status: 'deleted' });
    return { deleted: true, sessionId };
  }),
  discardProvisionalSession: lockSessionRoute(async (sessionId: string) => {
    if (!isProvisionalSession(sessionId)) {
      return { discarded: false, remaining: Boolean(await sessionStorage?.get(sessionId)) };
    }
    await inputQueue.disposeSession(sessionId);
    runtimeSelection.clearIntent(sessionId);
    const discarded = await discardProvisionalSessionRow(sessionId, sessionDraftPorts);
    return { discarded, remaining: Boolean(await sessionStorage?.get(sessionId)) };
  }),
  commitProvisionalSession: commitClientProvisionalSession,
  createSession: createHostTaskCreate({
    getAgentGraph: () => agentGraph, hasStorage: () => Boolean(sessionStorage), isOwnerReady: () => runtime.state === 'ready',
    isPiSelectionInvalid: harnessBinaries.isPiSelectionInvalid, userDataDir: profileDir,
    notifyPluginSessionCreated: sessionDraftPorts.notifyPluginSessionCreated, publish: event => { eventHub.publish(event); },
  }),
  chat: createChatHandler({
    readSession: (id: string) => sessionStorage?.get(id),
    profileHold: inputQueue.profileHoldReason,
    createSession: (body: Record<string, unknown>) => serverDeps.createSession(body),
    enqueue: enqueueUserInput,
    inputStatus: (id: string, clientId: string) => inputQueue.inputStatus(id, clientId),
    events: eventHub,
    defaultModel: process.env.CINDY_HOST_MODEL?.trim(),
    onBoundaryStop: ownerBoundary.onStop,
  }),
  providers: () => listProviders({ gateway: currentGateway(), ownerId: runtime.owner }),
  modelVisibilityClaim: () => ({
    dataOwnerId: runtime.owner,
    ownerGeneration: getActiveAppSession().generation,
    canWriteOwnerScoped: Boolean(runtime.owner),
    claimed: Boolean(runtime.owner),
    claimedByOtherOwner: false,
    canInitialize: false,
    profileOrigin: 'existing',
  }),
  modelAccess: () => modelAccess?.sync.getStatus() ?? { state: 'idle', source: null, endpoint: null, accountTier: null },
  retryModelAccess: () => {
    if (!modelAccess) throw new Error('Model access is not initialized');
    return modelAccess.retry();
  },
  codexRuntimeRoute: () => {
    if (!codexRuntime) throw new Error('Codex runtime is not available');
    return codexRuntime.readRoute();
  },
  modelPricing: () => usagePricing.getGatewayModelPricing(),
  referenceModelPricing: () => usagePricing.readReferenceModelPricing({
    providers: agentGraph?.modelContext.getSelectableCatalog().providers,
  }),
  modelGroups: hostModelGroups.handlers,
  agents: () => agentGraph?.maker.listAvailableAgents() ?? [],
  pluginEngines: {
    list: () => pluginEngines?.list() ?? [],
    refresh: (targetGhostId?: unknown) => pluginEngines?.refresh(targetGhostId),
    usage: (key: unknown, task?: unknown) => pluginEngines?.usage(key, task) ?? null,
    setRemoteUse: (input: unknown) => {
      if (!pluginEngines) throw new Error('Plugin engines are not ready');
      return pluginEngines.setRemoteUse(input);
    },
    setPrefs: (input: unknown) => {
      if (!pluginEngines) throw new Error('Plugin engines are not ready');
      return pluginEngines.setPrefs(input);
    },
  },
  events: eventHub,
  input: {
    ...inputQueue,
    enqueue: enqueueUserInput,
    projection: (sessionId: string) => inputQueue.getProjection(sessionId),
  },
  interactions,
  bindAsyncQuestionDispatcher: (session: Session) => asyncQuestions.bindSession(session),
  agentCommands: async (input: { agentKind?: string; sessionId?: string }) => {
    const rawKind = String(input.agentKind ?? '');
    if (rawKind === 'acp') return { success: false, error: "Agent 'acp' is not registered" };
    const kind = rawKind === 'codex' ? 'codex' : rawKind === 'pi' ? 'pi' : 'claude-code';
    const graph = agentGraph;
    const agent = graph?.instances?.[kind];
    if (!graph || !agent) return { success: false, error: `Agent '${kind}' is not registered` };
    const builtins = agent.listAgentCommands();
    if (kind !== 'pi' || !input.sessionId) return { success: true, commands: builtins };
    const owner = getCurrentDbClientSnapshot();
    const meta = await sessionStorage?.get(input.sessionId);
    if (graph !== agentGraph || owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending())
      throw new Error('Host account changed');
    if (!meta) throw new Error('session not found');
    if (!shouldListPiPackageCommands(kind, true, meta)) return { success: true, commands: builtins };
    const manifest = graph.maker.getSessionRuntimeCapabilities(input.sessionId);
    const extra = manifest?.status === 'loaded'
      ? listPiRuntimePaletteCommands(manifest.commands, manifest.authorizedSlashCommandNames ?? manifest.managedPackageCommandNames) : [];
    return { success: true, commands: mergePiPackageCommands(kind, builtins, extra), runtimeStatus: manifest?.status ?? 'pending' };
  },
  agentSkills: createHostAgentSkillList({
    maker: () => agentGraph?.maker ?? null,
    hasAgent: kind => Boolean(agentGraph?.hasEngine(kind)),
    readStoredWorkDir: async (sessionId) => {
      const stored = await sessionStorage?.get(sessionId);
      return { found: Boolean(stored), workDir: stored?.workDir };
    },
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    ensureSharedGlobalSkills: () => sharedGlobalSkills.ensureSharedGlobalSkills(),
  }),
  capabilities: async (agentKind: string) => {
    const requested = requireBuiltinAgentKind(agentKind as EngineKind, 'Host model capabilities');
    const kind = requested === 'codex' ? 'codex' : requested === 'pi' ? 'pi' : 'claude-code';
    const baseCaps = agentGraph?.capabilitiesByAgent?.[kind];
    if (!baseCaps) throw new Error(`Agent '${kind}' is not registered`);
    const providerSnapshot = await listProviders({ gateway: currentGateway(), ownerId: runtime.owner });
    const allModelsForAgent = providerSnapshot.providers.flatMap((provider) => provider.models?.[kind] ?? []);
    const seen = new Set<string>();
    const availableModels = [];
    for (const model of allModelsForAgent) {
      if (!seen.has(model.id)) {
        seen.add(model.id);
        availableModels.push({
          id: model.id,
          displayName: model.name ?? model.id,
          contextWindow: model.contextWindow ?? 0,
          efforts: model.efforts ?? [],
          defaultEffort: model.defaultEffort ?? null,
          supportsFastMode: model.supportsFastMode,
          supportsImageInput: model.supportsImageInput,
          supportsToolCalls: model.supportsToolCalls,
        });
      }
    }
    return {
      agentKind,
      ...baseCaps,
      availableModels,
      capabilities: { ...baseCaps, availableModels },
      supportsSessionAgentSwitch: true,
      supportsModelWindowSwitchGuard: true,
      supportsSessionAgentSwitchCas: true,
      supportsRemoteModelWindowRebuild: kind === 'claude-code' || kind === 'pi',
      supportsOrcaWorkerPermissionMode: orca !== null,
      supportsOrcaWorkerUpdate: orca !== null,
      supportsOrcaWorkerModelGroup: orca !== null,
      ...hostScheduler.capabilities(),
    };
  },
  createMessage: insertSessionMessage,
  estimatedSessionValue: async (sessionId: string) => {
    const rows = await getDbClient().drizzle.select().from(sessionTable)
      .where(eq(sessionTable.id, sessionId)).limit(1);
    const row = rows[0];
    if (!row) throw new Error('session not found');
    return { totalValueUsd: row.totalCostUsd, entries: [] };
  },
  historyView: async (sessionId: string, before?: string | null, opts?: unknown) => {
    return readHostHistoryView(hostHistoryReader, sessionId, before, opts);
  },
  workDetails: async (sessionId: string, ref: unknown, after?: string | null) => {
    return readHostWorkDetails(hostHistoryReader, sessionId, ref, after);
  },
  ackInterrupted: async (sessionId: unknown) => {
    const sid = requireString(sessionId, 'id');
    await ackSessionTurnEndedDurable(sid);
    return { ok: true };
  },
  clearSessionAttention: async (sessionId: unknown, intent?: unknown, expectedCompletionToken?: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return { ok: true };
    const token =
      typeof expectedCompletionToken === 'string' && expectedCompletionToken.length > 0 && expectedCompletionToken.length <= 128
        ? expectedCompletionToken
        : undefined;
    await deviceLink?.acknowledgeSessionRead(sessionId, intent === 'explicit' ? 'explicit' : 'passive', token);
    return { ok: true };
  },
  markSessionUnread: async (sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return { marked: false };
    return (await deviceLink?.markSessionUnread(sessionId)) ?? { marked: false };
  },
  listManualUnread: async () => deviceLink?.listManualUnreadSessionIds() ?? [],
  dismissError: async (sessionId: unknown, clientId: unknown) => {
    return dismissHostErrorMessage(
      sessionId,
      clientId,
      (message) => {
        eventHub.publish({ type: 'message_created', sessionId: message.sessionId, messageId: message.id, message });
      },
      (sid, cid) => inputQueue.whenTurnErrorPersisted(sid, cid),
    );
  },
  messagesAroundClientId: readMessagesAroundClientId,
  messagesList: async (sessionId: string, limit?: number, before?: string | null) => {
    return readMessagesList(sessionId, { limit: limit ?? 200, before: before ?? undefined });
  },
  history: async (sessionId: string, limit: number) => {
    return readMessagesList(sessionId, { limit });
  },
  turnChangeSets: async (sessionId: string) => {
    const { listTurnChangeSets } = await import('../../desktop/src/main/turn-change-set/store.ts');
    return listTurnChangeSets(sessionId);
  },
  ghosts: () => listGhostRoster(plugins),
  ghostRosterChanged: createRosterChanged({ owner: getActiveDataOwnerPushStamp, runtime: () => pluginGateway ? plugins : null,
    held: () => inputQueue.isHeldForDesktop(), publish: publishGhostRoster, refresh: ghosts => pluginGateway?.refresh(ghosts) }),
  ghostMirrors: () => ({ ownerStamp: getActiveDataOwnerPushStamp(), ...ghostsIpcService.readMirrorsSnapshot() }),
  ghostComposerList: async (workingDir?: unknown, requested?: { ownerId?: unknown; ownerGeneration?: unknown }) => {
    const at = getActiveDataOwnerPushStamp();
    assertGhostComposerOwner(requested, at);
    const result = ghostsIpcService.listComposerGhosts(workingDir);
    assertGhostComposerOwner(requested, getActiveDataOwnerPushStamp());
    return result;
  },
  pluginRuntimeStates: () => plugins?.runtimeStates() ?? { states: {} },
  getPluginCard: async (callId: string) => ({ card: await getGhostCard(callId) }),
  listPluginCards: async (sessionId: unknown) => typeof sessionId === 'string'
    ? { cards: await listGhostCardsBySession(sessionId) } : listTaskPrCards(sessionId),
  setPluginEnabled: (id: string, enabled: boolean, approval?: string) => {
    if (!plugins) throw new Error('Plugin runtime is not ready');
    return plugins.setEnabled(id, enabled, approval);
  },
  listPlugins: () => (runtime.owner
    ? listInstalledPlugins(resolveHostDataDir(), runtime.owner)
    : { plugins: [], namespace: 'canonical', legacyNamespacePresent: false }),
};

function projectAuthState() {
  const session = getActiveAppSession();
  const local = session.mode === 'local';
  return projectHostAuthState({ account, accountUser, owner: local ? session.dataOwnerId : runtime.owner,
    ...(local ? { mode: 'local' as const } : {}),
    generation: session.generation, deviceId: currentDeviceId,
    accountDeletionRestored: hostAssemblyContext.accountRestoredNotice.readAuthStateProjection(),
    unavailable: runtime.unavailable
      ? (runtime.unavailable === 'HOST_SIGN_IN_UNREADABLE' && runtime.unavailableMultipleAccounts
        ? { reason: runtime.unavailable, hasMultipleAccounts: true }
        : runtime.unavailable)
      : null });
}

async function readSettledAuthState() {
  const current = projectAuthState();
  if (startupRetry.isRunning() && current.hostUnavailable) return current;
  await startup;
  return projectAuthState();
}

let stopIdleImMaintenance: ReturnType<typeof startIdleWorktreeMaintenance> | undefined;
let stopBotCanonicalRotation: (() => void) | undefined;

let endAgentProcesses: (() => Promise<void>) | undefined;
function disposeOwnerRuntime(): Promise<void> {
  return maintenanceLifecycle.runDisposal(disposeOwnerRuntimeWithMaintenance);
}

async function disposeOwnerRuntimeWithMaintenance(retireMaintenanceHolder: MaintenanceHolderRetirer): Promise<void> {
  liveRuntime.retire();
  const retiring = productionOwner;
  productionOwner = undefined;
  await (retiring?.dispose() ?? wave4.retire());
  currentProtection = null;
  stopIdleImMaintenance?.();
  stopIdleImMaintenance = undefined;
  stopBotCanonicalRotation?.();
  stopBotCanonicalRotation = undefined;
  projectSearch.reset();
  windowTerminalAssembly.windowTerminal.service.disposeScoped();
  await selfHostedRelayOwner.releaseOwnerRuntime();
  ghostsIpcService.onOwnerChanged();
  refreshCompanionRuntime = undefined;
  const retiringAvailabilityRevocation = hostAvailabilityRevocation;
  hostAvailabilityRevocation = null;
  retiringAvailabilityRevocation?.stop();
  unsubscribeCompanionAuth?.();
  unsubscribeCompanionAuth = undefined;
  stopCompanionRuntime();
  companionAssembly = null;
  hostProviderUse?.stop();
  hostProviderUse = null;
  hostPeerInbox?.dispose();
  hostPeerInbox = null;
  groupEntry = null;
  groupTaskHandoff = null;
  hostWorktreeProvisioning?.onOwnerChanged();
  stopMultiboxAutoUpdate();
  const remote = await withPlacesReturned(agentGraph?.sharedModelTasks, 'close', () => {
    const link = deviceLink;
    deviceLink = null;
    return link;
  });
  hostSettingsObservation.retire();
  retireMaintenanceHolder('deviceLink');
  hostRemoteAttachments.clearDeviceLinkTransfer();
  hostDeviceIdentity.clearRemoteIdentity();
  cloudGuestCommands.stop();
  endAuthRefreshes();
  ownerBackgroundDrain.beginDrain();
  hostCompanyTokenReporting.refresh();
  coexistenceMonitor?.stop(); coexistenceMonitor = null; runtime.coexistence = undefined;
  hostCompanyTokenReporting.suspend();
  const errors: unknown[] = [];
  const attempt = async (operation: () => unknown) => {
    try { await operation(); } catch (error) { errors.push(error); }
  };
  try {
    startupQueuedResumeRunner?.cancel();
    startupQueuedResumeRunner = null;
    startupResume.cancel();
    peerCollabRecovery.reset();
    receiverPorts = null;
    await attempt(wiredMaintenance.retire);
    await attempt(() => hostRegionalIm.closeOwner());
    await attempt(() => hostScheduler.stop());
    await attempt(() => hostLearn.retire());
    const drainingOrca = orca?.close();
    orca = null;
    const closingConnections = closeImportedConnections();
    fileConfirmation.cleanupAll('session_closed');
    wave4Confirmations?.close();
    if (!wave4Confirmations) hostConfirmations?.close();
    if (activeSessionPathAuthorizer && getSessionPathAuthorizer() === activeSessionPathAuthorizer) {
      setSessionPathAuthorizer(undefined);
    }
    activeSessionPathAuthorizer = null;
    const closingBuiltinDocs = builtinDocsProvider?.close();
    builtinDocsProvider = null;
    builtinSshProvider?.close();
    builtinSshProvider = null;
    await attempt(() => closingBuiltinDocs);
    hostTools?.close();
    retireMaintenanceHolder('hostTerminal');
    stopPluginAuthorization?.(); stopPluginAuthorization = null;
    asyncQuestions.clear();
    interactionBroker.dispose();
    await attempt(() => agentAuth?.close());
    await attempt(() => modelAccess?.close());
    byokProjection?.close();
    agentGraph?.gatewayRestart.clear();
    agentGraph?.deferredCodexRestart.clear();
    offClaudeSessionRouteChange?.(); offClaudeSessionRouteChange = null;
    clearClaudeSessionRoutes();
    disposeHostUsageRuntime?.(); disposeHostUsageRuntime = null;
    hostUsageService = null;
    clearModelVisibilityMirror();
    agentGraph?.disposePluginEngines();
    pluginEngines?.dispose(); pluginEngines = null;
    await attempt(() => providerConfig?.close());
    taskRuntimePlugins = null;
    setGhostToolApprovalResolver(null);
    setRemoteGhostToolApprovalResolver(null);
    offRemotePluginSetupChange?.(); offRemotePluginSetupChange = null;
    const stopPlugins = plugins?.close();
    const stopApps = pluginGateway?.close();
    retireMaintenanceHolder('pluginRuntime', 'pluginGateway');
    const drainedPlugins = stopPlugins?.then(() => {}, error => { errors.push(error); });
    const drainedApps = stopApps?.then(() => {}, error => { errors.push(error); });
    await attempt(() => remote?.stop());
    await attempt(() => telegram?.close());
    telegram = null;
    platformClient?.close();
    await attempt(localModels.close);
    await attempt(() => hostSsh?.close());
    hostSsh = null;
    await attempt(() => drainingOrca);
    await attempt(() => closingConnections);
    await attempt(() => providerGroupCutover.beforeOwnerChange());
    await attempt(() => inputQueue.dispose());
    const endingAgents = endAgentProcesses?.();
    endingAgents?.catch(() => {});
    await attempt(() => (agentGraph?.maker as { shutdown?: () => Promise<void> } | undefined)?.shutdown?.());
    await attempt(() => inputQueue.drainHistories());
    await attempt(() => agentGraph?.piPackages.close());
    await attempt(() => codexRuntime?.close());
    await attempt(() => claudeProxy?.close());
    await attempt(() => endingAgents);
    await attempt(() => mcpRuntime?.close());
    platformClient?.close(); platformClient = null;
    await attempt(() => platformTools?.close());
    await attempt(closeCliProxyBridge);
    await attempt(() => makerMemory?.dispose());
    await attempt(() => drainedPlugins);
    await attempt(() => drainedApps);
    pluginManager?.disposeNotificationIndex();
    await attempt(() => retiringAvailabilityRevocation?.whenIdle());
    await attempt(() => usageRecording.drain());
    await attempt(() => ownerBackgroundDrain.drain());
    await attempt(() => partyUsage.flush());
    await attempt(() => botDirectory.drain());
    await attempt(() => sharedGlobalSkills.drain());
    await attempt(disposeBotSkillRuntimeCache);
    await attempt(() => providerGroupCutover.retire());
    await attempt(() => closeStorage?.());
  } finally {
    platformTools = null;
    builtinDocsProvider = null;
    builtinSshProvider = null;
    if (activeSessionPathAuthorizer && getSessionPathAuthorizer() === activeSessionPathAuthorizer) {
      setSessionPathAuthorizer(undefined);
    }
    activeSessionPathAuthorizer = null;
    plugins = null;
    pluginEngines = null;
    pluginGateway = null;
    ownerMcpDuplicates = null;
    pluginManager = null;
    hostTools = null;
    hostConfirmations = null;
    wave4Confirmations = null;
    offMakerSessionClosed?.();
    offMakerSessionClosed = null;
    offOrcaLedgerSessionClosed?.();
    offOrcaLedgerSessionClosed = null;
    agentGraph = null;
    currentMcpProviders = [];
    gitSnapshot = null;
    mcpRuntime = null;
    codexRuntime = null;
    activeCodexAvailable = false;
    claudeProxy = null;
    providerConfig = null;
    ownerCredentials = null;
    agentAuth = null;
    modelAccess = null;
    byokProjection?.close();
    byokProjection = null;
    availabilityPolicy = null;
    remoteProviderAccessStore = null;
    hostUsageService = null;
    disposeHostUsageRuntime = null;
    hostPeerUsageSyncDrain = null;
    offClaudeSessionRouteChange = null;
    makerMemory = null;
    closeStorage = null;
    sessionStorage = null;
    activeOwner = null;
    accountUser = null;
    currentSessionToken = null;
    currentDeviceId = null;
    claudeState = null;
    claudeStartupProbe = undefined;
    hostModelGroups.resetForOwner();
    account = { authenticated: false, realm: account.realm };
    await attempt(() => runtimeLease?.release());
    runtimeLease = null;
    runtime.state = 'uninitialized';
    runtime.storage = 'unopened';
    runtime.owner = null;
    hostGuestAdoption.reset();
  }
  if (errors.length) throw new AggregateError(errors, 'Owner runtime cleanup failed');
}
let startup: Promise<void> = Promise.resolve();
let startupSettled = false;
let startSavedAccount = (): Promise<void> => startup;
let startRetryAt: number | undefined;
const startupRetry = createStartupRetry({
  start: async () => {
    authClosed = false;
    await startSavedAccount();
    if (runtime.state === 'error' || runtime.state === 'blocked') authClosed = true;
  },
  wanted: () => runtime.state === 'error' && runtime.unavailable === 'HOST_SIGN_IN_SERVICE_UNREACHABLE' && !shuttingDown,
  busy: () => accountSwitcher.isBusy() || isAppSessionBoundaryPending(),
  retryAt: () => startRetryAt,
  readState: projectAuthState,
  onStateChanged: () => { eventHub.publish({ type: 'auth_changed', ...projectAuthState() }); },
});
function retryStartWhenReachable(retryAt?: number): void {
  startRetryAt = retryAt;
  authClosed = true;
  startupRetry.arm();
}
async function withStartupRetryHeld<T>(change: () => Promise<T>): Promise<T> {
  const release = startupRetry.hold();
  try {
    await startup.catch(() => undefined);
    return await change();
  } finally { release(); }
}

const hostGuestAdoption = assembleHostGuestAdoption({
  getUserDataDir: resolveHostDataDir, isUnattended: () => Boolean(unattended), server: () => server,
  waitForStartup: () => startup, isShuttingDown: () => shuttingDown, isAuthClosed: () => authClosed,
  setAuthClosed: (closed) => { authClosed = closed; }, isBoundaryPending: isAppSessionBoundaryPending,
  isAuthenticated: () => account.authenticated, getAccountUserId: () => accountUser?.id ?? null,
  getActiveOwner: () => activeOwner, runtime, isSessionStorageOpen: () => sessionStorage !== null,
  isHeldForDesktop: () => inputQueue.isHeldForDesktop(), getProfileAdmission: () => profileOccupancy.admission,
  getOwnerGeneration: () => getActiveDataOwnerPushStamp().ownerGeneration,
  getHoldGeneration: () => inputQueue.profileHoldGeneration(),
  captureAuth: () => ({ user: accountUser, token: currentSessionToken, deviceId: currentDeviceId, realm: account.realm }),
  restoreAuth: (saved) => {
    accountUser = saved.user as typeof accountUser; currentSessionToken = saved.token;
    currentDeviceId = saved.deviceId; account = { authenticated: true, realm: saved.realm }; authClosed = false;
  },
  ensureRuntimeForAdoption: (ownerId) => runEnsureRuntime(ownerId, { skipGuestAdoptionPrepare: true }),
  startDeviceLink, attachRemoteDaemon: () => { void maybeAttachHostRemoteDaemon(); },
  hasRemoteDaemon: () => Boolean(remoteDaemonBridge),
  startRemoteWorkers: () => orca?.startRemoteWorkers() ?? Promise.resolve(),
  scheduleAuthRefresh, startLinuxCloudGuestCommands: startCloudGuestCommands,
  stopCloudGuestCommands: () => cloudGuestCommands.stop(), endAuthRefreshes,
  retireRemoteDaemon: () => retireRemoteDaemon('account-switch'),
  signOutSshAccess: () => deviceLink?.sshAccessSignedOut() ?? Promise.resolve(),
  cleanupPendingConfirmations: () => {
    fileConfirmation.cleanupAll('session_closed');
    plugins?.authorization.bridge.cleanupAll('session_closed');
  },
  waitAuthRefreshFlight: () => waitAuthRefreshFlightForBoundary('guest-adoption'),
  recoverSkills: () => {
    hostLearn.recover();
    recoverNativeSkillUninstalls?.(getActiveDataOwnerPushStamp(), instanceId).catch(reportSkillRecoveryError);
    recoverSkillInstalls?.(getActiveDataOwnerPushStamp()).catch(reportSkillRecoveryError);
  },
  beginHandoff: beginHostOwnerHandoff, runBoundary: steps => runOwnerBoundary(ownerBoundary, steps),
  disposeRuntime: disposeOwnerRuntime, prepareDefaultBot: () => { void botDirectory.prepareDefault(); }, log: hostLog,
});

const createHostAuthClient = (realm: 'cn' | 'global') => {
  const endpoints = readAuthEndpoints(realm);
  return new CindyAuthClient({
    baseUrl: endpoints.authApiBaseUrl,
    region: realm,
    deviceId: hostDeviceIdentity.resolveProfileDeviceId(),
    clientType: 'desktop',
    fetch: (input, init) => hostAuthFetch(input, init),
  });
};

const checkHostProfileHeldForAuth = async (): Promise<boolean> => {
  if (hostDeviceIdentity.isAuthHeldByAdoptionLoss()) return true;
  if (isHostProfileHeldSync()) return true;
  if (coexistenceMonitor !== null) {
    return runtime.coexistence?.state === 'desktop-running';
  }
  try {
    const desktops = await createDesktopScanner(resolveHostDataDir())();
    if (desktops.length > 0) {
      runtime.coexistence = { state: 'desktop-running', desktops };
      return true;
    }
    runtime.coexistence = { state: 'clear', desktops: [] };
    return false;
  } catch {
    runtime.coexistence = { state: 'desktop-running', desktops: [] };
    return true;
  }
};

const accountSwitcher = createHostAccountSwitcher({
  userDataDir: resolveHostDataDir(),
  packageRegion: hostPackageRegion(),
  getDeviceId: hostDeviceIdentity.resolveProfileDeviceId,
  openStore: () => createCredentialStore({
    userDataDir: resolveHostDataDir(),
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
  }),
  withVaultLock: hostAccountVaultLock(resolveHostDataDir()),
  createAuthClient: createHostAuthClient,
  isProfileHeld: checkHostProfileHeldForAuth,
  isLogoutInFlight: () => logoutInFlight || !!deletionFlight?.busy,
  isLoginCommitSealed: () => loginFlow.isCommitSealed(),
  hasActiveRuntime: () => activeOwner !== null || runtime.state === 'awaiting-guest-adoption',
  hasRunningTurns: () => inputQueue.hasRunningTurns(),
  hasSharedExecution,
  getCurrentAccount: () => {
    const owner = activeOwner ?? (runtime.state === 'awaiting-guest-adoption' ? runtime.owner : null);
    return owner && (account.realm === 'cn' || account.realm === 'global')
      ? { ownerId: owner, realm: account.realm }
      : null;
  },
  readProjectionBoundaryState: () => {
    configureUserDataDir(resolveHostDataDir());
    return readGhostSkillProjectionBoundaryState();
  },
  runBoundary: async (steps) => {
    let disposed = false;
    let releaseBoundary = () => {};
    const boundarySteps = {
      ...steps,
      beforeDispose: async () => {
        disposed = true;
        server.freezeOwnerRequests();
        authClosed = true;
        cloudGuestCommands.stop();
        endAuthRefreshes();
        releaseBoundary = await beginHostOwnerHandoff();
        return steps.beforeDispose?.();
      },
    };
    try {
      return await runOwnerBoundary(ownerBoundary, boundarySteps);
    } finally {
      releaseBoundary();
      if (disposed && !isAppSessionBoundaryPending() && runtime.state === 'ready') {
        hostLearn.recover();
        recoverNativeSkillUninstalls?.(getActiveDataOwnerPushStamp(), instanceId).catch(reportSkillRecoveryError);
        recoverSkillInstalls?.(getActiveDataOwnerPushStamp()).catch(reportSkillRecoveryError);
      }
    }
  },
  withAppSessionBoundary: async (task) => {
    const releaseBoundary = await beginHostOwnerHandoff();
    try {
      return await task();
    } finally {
      releaseBoundary();
      if (!isAppSessionBoundaryPending() && runtime.state === 'ready') {
        if (!remoteDaemonBridge && account.authenticated) void maybeAttachHostRemoteDaemon();
        hostLearn.recover();
        recoverNativeSkillUninstalls?.(getActiveDataOwnerPushStamp(), instanceId).catch(reportSkillRecoveryError);
        recoverSkillInstalls?.(getActiveDataOwnerPushStamp()).catch(reportSkillRecoveryError);
      }
    }
  },
  resumeOwnerRequests: () => server.resumeOwnerRequests(),
  beforeDispose: async () => {
    await retireRemoteDaemon('account-switch');
    await deviceLink?.sshAccessSignedOut().catch(() => undefined);
    const requestsDrained = server.pauseOwnerRequests();
    fileConfirmation.cleanupAll('session_closed');
    plugins?.authorization.bridge.cleanupAll('session_closed');
    stopPluginAuthorization?.();
    stopPluginAuthorization = null;
    offRemotePluginSetupChange?.();
    offRemotePluginSetupChange = null;
    plugins?.authorization.cancelPending();
    asyncQuestions.clear();
    interactionBroker.dispose();
    await pluginGateway?.host.reset();
    await requestsDrained;
    await waitAuthRefreshFlightForBoundary('account-switch');
    if (invalidation) await invalidation.catch(() => undefined);
  },
  disposeRuntime: disposeOwnerRuntime,
  activateRuntime: async ({ ownerId, realm, pair }) => {
    authClosed = true;
    cloudGuestCommands.stop();
    endAuthRefreshes();
    await waitAuthRefreshFlightForBoundary('account-activate');
    if (invalidation) await invalidation.catch(() => undefined);
    authClosed = false;
    currentSessionToken = pair.accessToken;
    currentDeviceId = hostDeviceIdentity.activateAccountDevice();
    const user = { ...mapMembershipToAuthUser(pair.membership), orgSlug: decodeAccessTokenOrgSlug(pair.accessToken) };
    adoptAuthenticatedAccount(user, hostProfile.dispatchProjection(), realm, 'session');
    await runEnsureRuntime(ownerId);
    if (runtime.state !== 'ready') return;
    startDeviceLink();
    void maybeAttachHostRemoteDaemon();
    void orca?.startRemoteWorkers().catch(error =>
      console.warn('[host] Orca remote Worker restore deferred:', error instanceof Error ? error.message : String(error)));
    scheduleAuthRefresh();
    if (process.platform === 'linux') {
      startCloudGuestCommands();
    }
  },
  reopenPreviousRuntime: async ({ ownerId, realm }) => {
    authClosed = false;
    account = { authenticated: false, realm };
    await runEnsureRuntime(ownerId);
    if (runtime.state !== 'ready') return;
    startDeviceLink();
    void maybeAttachHostRemoteDaemon();
    void orca?.startRemoteWorkers().catch(error =>
      console.warn('[host] Orca remote Worker restore deferred:', error instanceof Error ? error.message : String(error)));
    scheduleAuthRefresh();
  },
  commitVolatileCloud: (ownerId) => commitVolatileAppSession('cloud', ownerId, true),
  persistCloudSessionMode: () => persistHostSessionMode(
    resolveHostDataDir(),
    localAdmission,
    'cloud',
    () => {
      if (shuttingDown || inputQueue.isHeldForDesktop()) {
        throw new HostProfileInUseError('profile held by desktop');
      }
      assertHostIpcWritable();
    },
  ),
  enterErrorState: (reason, retryAt) => {
    authClosed = true;
    cloudGuestCommands.stop();
    endAuthRefreshes();
    commitVolatileAppSession('signed-out', null, true);
    runtime.state = 'error';
    runtime.detail = reason;
    runtime.unavailable = reason;
    runtime.unavailableMultipleAccounts = false;
    if (reason === 'HOST_SIGN_IN_SERVICE_UNREACHABLE') retryStartWhenReachable(retryAt);
  },
  clearUnavailable: () => { runtime.unavailable = null; runtime.unavailableMultipleAccounts = false; },
  clearEvents: () => eventHub.clear(),
  publishAuthChanged: () => {
    eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
    void hostBotGroupOutbox.recoverReceipts();
  },
  log: (level, message, fields) => hostLog[level](message, fields),
});

const loginFlow = createHostLoginFlow({
  buildRegion: hostPackageRegion(),
  isProfileHeld: checkHostProfileHeldForAuth,
  createAuthClient: createHostAuthClient,
  getEndpoints: (realm) => readAuthEndpoints(realm),
  openBrowser: (url) => openSystemBrowser(url),
  completeLogin: (input) => withStartupRetryHeld(() => accountSwitcher.adoptCompletedLogin(input)),
  restoredNotice: hostAssemblyContext.accountRestoredNotice.loginHook(),
  log: (level, message, fields) => hostLog[level](message, fields),
});

let localRuntimePending = false;
function startLocalRuntime(): void {
  startup = startup.catch(() => undefined).then(async () => {
    if (shuttingDown || getActiveAppSession().mode !== 'local') return;
    try { await runEnsureRuntime(LOCAL_PROFILE_DATA_OWNER_ID); }
    catch (error) {
      try { await disposeOwnerRuntime(); } catch { hostLog.warn('Local runtime cleanup deferred'); }
      runtime.state = 'error';
      runtime.detail = error instanceof Error ? error.message : String(error);
      hostLog.warn('Local runtime start failed', { detail: runtime.detail });
    }
    eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
  });
}
const localAdmission = profileOccupancy.admission;
const localModeCutover = localAdmission ? createLocalModeCutover({
  instanceId, profile: localAdmission.profile, boundary: ownerBoundary, admission: () => localAdmission,
  holdGeneration: () => inputQueue.profileHoldGeneration(),
  assertWritable: () => assertHostIpcWritable(),
  snapshot: () => {
    const { mode, dataOwnerId, generation } = getActiveAppSession();
    return { mode, owner: dataOwnerId, generation, dbEpoch: ownerDatabaseEpoch };
  },
  async beginHostOwnerHandoff() {
    const release = await beginHostOwnerHandoff();
    return () => {
      server.resumeOwnerRequests();
      release();
      if (localRuntimePending) { localRuntimePending = false; startLocalRuntime(); }
    };
  },
  async drain(check) {
    check();
    const drained = server.pauseOwnerRequests();
    fileConfirmation.cleanupAll('session_closed');
    await drained;
    check();
  },
  async closeRuntime(check) {
    check();
    authClosed = true;
    cloudGuestCommands.stop();
    endAuthRefreshes();
    loginFlow.cancel();
    await retireRemoteDaemon('account-switch');
    await deviceLink?.sshAccessSignedOut().catch(() => undefined);
    await waitAuthRefreshFlightForBoundary('local-mode-close');
    await disposeOwnerRuntime();
  },
  async prepare(target, _directory, check) {
    check();
    if (target.mode !== 'local') return;
    const opened = await openHostOwnerDatabase(LOCAL_PROFILE_DATA_OWNER_ID);
    opened.db.close();
    check();
  },
  async verifyCloudOwner(owner, reason) {
    if (account.authenticated && accountUser?.id === owner && activeOwner === owner) return;
    if (reason !== 'recover') throwIpcError('PRECONDITION_FAILED', 'Signed-in account changed');
    await verifyPersistedCloudOwner(owner, {
      readStore: () => createCredentialStore({ userDataDir: resolveHostDataDir(),
        keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined }),
      resolveAccountUser: async (expectedOwner, realm) => {
        if (shuttingDown) return null;
        authClosed = true;
        endAuthRefreshes();
        await waitAuthRefreshFlightForBoundary('local-mode-verify');
        if (shuttingDown) return null;
        authClosed = false;
        account = { authenticated: false, realm };
        return resolveAccountUser(expectedOwner);
      },
    });
  },
  async retireCloudSession(_owner, check) {
    const store = await createCredentialStore({ userDataDir: resolveHostDataDir(),
      keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined });
    await hostAccountVaultLock(resolveHostDataDir())(async () => { check(); store.remove(AUTH_SESSION_KEY); });
  },
  confirmNewLocalProfile: () => true,
  publish(target) {
    configureHostOwner({ userDataDir: resolveHostDataDir(), ownerId: target.owner, mode: target.mode });
    if (target.mode === 'cloud' && !shuttingDown) authClosed = false;
    account = { authenticated: false, realm: null };
    accountUser = null;
    currentSessionToken = null;
    runtime.unavailable = null;
    runtime.unavailableMultipleAccounts = false;
    runtime.detail = target.mode === 'signed-out' ? 'no signed-in session' : undefined;
    localRuntimePending = target.mode === 'local' && startupSettled;
    eventHub.publish({ type: 'auth_changed', ...projectAuthState() });
  },
  state: () => projectAuthState(),
}) : null;

let macLoginSession: string | null = null;
async function resolveHostMacLoginSession(): Promise<string> {
  macLoginSession = await macLoginSessionPromise;
  return macLoginSession ?? '';
}
const service = createHostService(serverDeps);
const windowKey = createHostWindowKeyBinding(maintenanceSupervision.nativeWindowKey(await receiveHostWindowKey(instanceId)));
const server = createHostServer({ ...serverDeps, service, nativeWindowPublicKey: windowKey.read, ...maintenanceSupervision.serverHooks(),
  loginSession: () => macLoginSession,
  bindNativeWindowKey: (key: KeyObject) => windowKey.bind(key),
  platformClient: () => platformClient, declareStartupResume,
  regionalHandover: hostRegionalIm.attachServer(instanceId, windowKey),
  ...(localModeCutover ? { localMode: { ...localModeCutover.localMode,
    enterLocal: (check: () => void) => withStartupRetryHeld(() => localModeCutover.localMode.enterLocal(check)) } } : {}),
  telegramControl: (body: Record<string, unknown>, scope: ImControlScope) => {
    if (!telegram) throwIpcError('PRECONDITION_FAILED', 'Telegram is unavailable');
    return telegram.control(body, scope);
  },
  feishuControl: (body: Record<string, unknown>, scope: ImControlScope) => {
    if (!telegram) throwIpcError('PRECONDITION_FAILED', 'Feishu is unavailable');
    return telegram.feishuControl(body, scope);
  },
  discordControl: (body: Record<string, unknown>, scope: ImControlScope) => {
    if (!telegram) throwIpcError('PRECONDITION_FAILED', 'Discord is unavailable');
    return telegram.discordControl(body, scope);
  },
  remoteControl: async (action: string, body: { deviceId?: string; publicKey?: unknown; label?: unknown; fingerprint?: unknown }) => {
    if (!deviceLink) throw new Error('Sign in and start the Host runtime first');
    if (action === 'status') return deviceLink.state();
    if (action === 'enable' || action === 'disable') return deviceLink.setEnabled(action === 'enable');
    if (action === 'revoke') return deviceLink.revoke(body.deviceId ?? '');
    if (action === 'agent-net-on' || action === 'agent-net-off') return deviceLink.setAgentNetEnabled(action === 'agent-net-on');
    if (action === 'rejoin') return deviceLink.rejoin();
    if (action.startsWith('ssh-access-') || action.startsWith('ssh-key-')) return deviceLink.sshAccess(action, body);
    throw new Error('Unknown remote control command');
  },
});

async function readDeviceLinkDeviceIds(realm: 'cn' | 'global' = account.realm === 'cn' ? 'cn' : 'global'): Promise<string[] | null> {
  const listed = await readDeviceLinkDeviceViews(realm);
  return Array.isArray(listed?.devices)
    ? listed.devices.map(device => device?.deviceId).filter((id): id is string => typeof id === 'string') : null;
}

async function readDeviceLinkDeviceViews(realm: 'cn' | 'global', guard?: DeviceDirectoryReadGuard) {
  const baseUrl = readAuthEndpoints(realm).deviceLinkApiBaseUrl;
  if (!baseUrl || !account.authenticated) return null;
  return requestAccountDeviceDirectory(serverApi, baseUrl, guard);
}

function hostAgentNetPorts(): Parameters<typeof createHostDeviceLink>[0]['agentNet'] {
  const realm = account.realm === 'cn' ? 'cn' : 'global';
  const base = readAuthEndpoints(realm).agentNetApiBaseUrl ?? null;
  if (!base) return undefined;
  const agentNetLog = createLogger('agent-net');
  if (!hasAgentNetRuntimeAssets(layout)) {
    agentNetLog.warn('agent-net runtime assets missing in source checkout; run "pnpm --filter @cindy/agent-net prepare-core" to enable agent-net; falling back to Device Link');
    return undefined;
  }
  let store: Promise<Awaited<ReturnType<typeof createCredentialStore>>> | null = null;
  const credentials = () => (store ??= createCredentialStore({ userDataDir: resolveHostDataDir(),
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined }).catch((error: unknown) => { store = null; throw error; }));
  let core: Promise<WebAssembly.Module> | null = null;
  const fixedUdpPort = parseAgentNetUdpPort(process.env[AGENT_NET_UDP_PORT_ENV], agentNetLog);
  const expectedOwnerScope = activeOwnerScopeKey();
  const agentNetIdentity = hostDeviceIdentity.createAgentNetIdentityPorts({
    realm,
    base,
    credentials,
    getSubject: () => accountUser?.id ?? null,
    isOwnerWritable: (subject) =>
      !shuttingDown
      && !authClosed
      && !isAppSessionBoundaryPending()
      && account.realm === realm
      && accountUser?.id === subject
      && activeOwner === subject
      && activeOwnerScopeKey() === expectedOwnerScope,
  });
  return {
    base: () => base,
    subject: () => accountUser?.id ?? null,
    deviceId: () => currentDeviceId,
    deviceName: readHostDeviceName,
    bindPort: () => fixedUdpPort,
    readSecret: async key => (await credentials()).read(key),
    writeSecret: async (key, value) => { assertHostIpcWritable(); (await credentials()).write(key, value, assertHostIpcWritable); },
    ...agentNetIdentity,
    enroll: (url, body) => serverApi('/api/agent-net/enroll', { baseUrl: url, method: 'POST', body, timeoutMs: 10_000, cache: 'no-store',
      beforeDispatch: assertHostIpcWritable, authAdmission: () => { assertHostIpcWritable(); return true; },
      logLabel: '/api/agent-net/enroll', redactErrorDetails: true, allowedRedactedErrorCodes: ['DEVICE_REENROLLMENT_REQUIRES_APPROVAL'] }),
    fetch: (input, init) => hostOutbound.outboundFetch(input, init),
    createWebSocket: async (url, options) => new WebSocket(url, { ...options, agent: await createHostWebSocketAgent(url) }),
    workerFile: () => (existsSync(layout.agentNetWorker) ? layout.agentNetWorker : null),
    coreModule: () => (core ??= readFile(layout.agentNetCore).then(bytes => WebAssembly.compile(bytes))
      .catch((error) => { core = null; throw error; })),
    deviceLinkDeviceIds: () => readDeviceLinkDeviceIds(realm),
    log: agentNetLog,
  };
}

function initHostUsageRuntime(ownerScope: string): void {
  disposeHostUsageRuntime?.();
  disposeHostUsageRuntime = null;
  const previousPeerUsageSyncDrain = hostPeerUsageSyncDrain;
  hostPeerUsageSyncDrain = null;
  if (previousPeerUsageSyncDrain) void previousPeerUsageSyncDrain();
  hostUsageService = null;

  async function readHostCodexAccountIdentity(providerId?: string): Promise<{ email: string | null; accountId: string | null }> {
    const id = providerId ?? 'openai';
    const pooled = id.startsWith(CODEX_POOL_RESET_PREFIX) ? resolveHostPooledCodexResetAccount(id) : null;
    const home = pooled
      ? pooled.directory
      : id === 'openai'
        ? path.join(profileDir, 'codex-home')
        : providerConfig?.codexAccounts.codexAccountHome(id);
    if (!home) return { email: null, accountId: null };
    try {
      const parsed = JSON.parse(await readFile(path.join(home, 'auth.json'), 'utf8')) as {
        tokens?: { id_token?: unknown; access_token?: unknown; account_id?: unknown };
      };
      const tokens = parsed?.tokens;
      if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token) {
        return { email: null, accountId: null };
      }
      const idToken = typeof tokens.id_token === 'string' ? tokens.id_token : tokens.access_token;
      const claims = readChatgptIdTokenClaims(idToken) as { email?: unknown } | null;
      const email = typeof claims?.email === 'string' && claims.email.includes('@') ? claims.email : null;
      const accountId = codexWorkspaceIdFromTokens(tokens);
      return { email, accountId };
    } catch {
      return { email: null, accountId: null };
    }
  }
  const isOwnerCurrent = () => activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending();
  const enterpriseQuota = createHostEnterpriseQuotaReader({
    isOrgAccount: () => Boolean(account.authenticated && accountUser?.membershipKind === 'org' && runtime.owner),
    modelAccessApiBaseUrl: () => readAuthEndpoints((account.realm ?? resolveHostRegion()) as 'cn' | 'global').modelAccessApiBaseUrl,
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    fetchQuota: (baseUrl) => serverApi('/api/model-access/quota', { baseUrl, timeoutMs: 8000, redactErrorDetails: true }),
    onChanged: payload => {
      if (!isOwnerCurrent()) return;
      eventHub.publish({ type: 'plugin_push', channel: HOST_USAGE_CLAUDE_ACCOUNT_CHANGED, payload });
    },
  });
  const currentClaudeAccountFingerprint = (): string | null => {
    const email = peekClaudeCliLoginStatus()?.email;
    return email ? createHash('sha256').update(`claude-usage:${email}`).digest('hex').slice(0, 16) : null;
  };
  let defaultClaudeUsagePort: ReturnType<typeof createHostDefaultClaudeSubscriptionUsagePort> | null = null;
  const claudeSubscriptionReader = createClaudeSubscriptionUsageReader({
    readAccount: () => (!inputQueue.isHeldForDesktop() && hasClaudeNativeLogin()
      ? currentClaudeAccountFingerprint() ?? ''
      : null),
    fetchSnapshot: async () => {
      if (inputQueue.isHeldForDesktop()) throw new Error('Profile held by Desktop');
      const usage = await providerConfig?.claudeNative.readClaudeCliPlanUsage();
      if (!usage) return 'empty';
      const snapshot = parseClaudeOAuthUsageResponse(usage.rateLimits, Date.now());
      if (!snapshot) throw new Error('claude get_usage returned unrecognized rate_limits');
      const subscriptionType = usage.subscriptionType ?? peekClaudeCliLoginStatus()?.subscriptionType;
      const planTier = peekClaudeCliLoginStatus()?.planTier;
      const planDisplayName = peekClaudeCliLoginStatus()?.planDisplayName ?? null;
      return {
        ...snapshot,
        ...(subscriptionType ? { subscriptionType } : {}),
        ...(planTier ? { planTier } : {}),
        planDisplayName,
      };
    },
    recordSnapshot: (snapshot) => {
      if (inputQueue.isHeldForDesktop()) return Promise.resolve();
      defaultClaudeUsagePort?.noteRecorded();
      return recordClaudeSubscriptionUsageSnapshot(snapshot);
    },
    clearSnapshot: () =>
      inputQueue.isHeldForDesktop() ? Promise.resolve() : clearClaudeSubscriptionUsageSnapshot(),
    readCachedSnapshot: () => readClaudeSubscriptionUsageSnapshot(),
    now: () => Date.now(),
    onRefreshError: (err) => {
      hostLog.warn('Claude subscription usage refresh failed', { error: err instanceof Error ? err.message : String(err) });
    },
  });
  defaultClaudeUsagePort = createHostDefaultClaudeSubscriptionUsagePort({
    activeOwnerScopeKey,
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    hasClaudeNativeLogin,
    currentAccountFingerprint: currentClaudeAccountFingerprint,
    readCachedSnapshot: () => readClaudeSubscriptionUsageSnapshot(),
    readLive: (options) => claudeSubscriptionReader.read(options),
    syncForCredentialChange: () => claudeSubscriptionReader.syncForCredentialChange(),
    markActivity: () => claudeSubscriptionReader.markActivity(),
    triggerRefresh: (options) => claudeSubscriptionReader.triggerRefresh(options),
  });
  flushPendingDefaultClaudeInvalidation = () => defaultClaudeUsagePort!.syncIfAccountChanged();
  const peekXaiAccessToken = (providerId: string): string | null => (
    providerConfig?.grok.hasGrokOAuthLogin(providerId)
      ? (providerConfig.grok.peekGrokAccessToken(providerId) ?? null)
      : null
  );
  let lastDefaultXaiOwner = activeOwnerScopeKey();
  let lastDefaultXaiToken: string | null | undefined;
  let defaultXaiInvalidationPending = false;
  const xaiSubscriptionReader = createXaiSubscriptionUsageReader({
    hasCredentials: () => !inputQueue.isHeldForDesktop() && Boolean(providerConfig?.grok.hasGrokOAuthLogin('xai')),
    loginGeneration: () => inputQueue.isHeldForDesktop() ? null : providerConfig?.grok.getGrokOAuthCredentialGeneration('xai') ?? null,
    readCredentials: async (options) => {
      if (inputQueue.isHeldForDesktop() || !providerConfig?.grok.hasGrokOAuthLogin('xai')) return null;
      try {
        return await readXaiUsageCredentials(providerConfig.grok, 'xai', options);
      } catch {
        return null;
      }
    },
    fetchSnapshot: (credentials) =>
      fetchXaiSubscriptionUsageSnapshot({
        accessToken: credentials.accessToken,
        fetchFn: hostOutbound.outboundFetch,
      }),
    recordSnapshot: (snapshot) => {
      if (inputQueue.isHeldForDesktop()) return Promise.resolve();
      lastDefaultXaiOwner = activeOwnerScopeKey();
      lastDefaultXaiToken = peekXaiAccessToken('xai');
      return recordXaiSubscriptionUsageSnapshot(snapshot);
    },
    clearSnapshot: () =>
      inputQueue.isHeldForDesktop() ? Promise.resolve() : clearXaiSubscriptionUsageSnapshot(),
    readCachedSnapshot: () => readXaiSubscriptionUsageSnapshot(),
    now: () => Date.now(),
    isUnauthorizedError: (err) => err instanceof XaiSubscriptionUsageUnauthorizedError,
    isRateLimitedError: (err) => err instanceof XaiSubscriptionUsageRateLimitedError,
    onRefreshError: (err) => {
      hostLog.warn('xAI subscription usage refresh failed', { error: err instanceof Error ? err.message : String(err) });
    },
  });
  const syncDefaultXaiIfTokenChanged = async () => {
    const currentOwner = activeOwnerScopeKey();
    const currentToken = peekXaiAccessToken('xai');
    const ownerChanged = currentOwner !== lastDefaultXaiOwner;
    const tokenChanged = lastDefaultXaiToken !== undefined && currentToken !== lastDefaultXaiToken;
    if (ownerChanged || tokenChanged) {
      defaultXaiInvalidationPending = true;
    }
    if (defaultXaiInvalidationPending) {
      if (inputQueue.isHeldForDesktop()) return;
      lastDefaultXaiOwner = currentOwner;
      lastDefaultXaiToken = currentToken;
      defaultXaiInvalidationPending = false;
      await xaiSubscriptionReader.syncForCredentialChange().catch(() => {});
      return;
    }
    lastDefaultXaiOwner = currentOwner;
    lastDefaultXaiToken = currentToken;
  };
  flushPendingDefaultXaiInvalidation = () => syncDefaultXaiIfTokenChanged();
  const independentXaiReaders = new Map<string, {
    reader: ReturnType<typeof createXaiSubscriptionUsageReader>;
    peekCached: () => XaiSubscriptionUsageSnapshot | null;
    invalidateForCredentialChange: () => Promise<void>;
    syncIfTokenChanged: () => Promise<void>;
  }>();
  const getIndependentXaiReader = (providerId: string) => {
    const scope = activeOwnerScopeKey();
    const key = `${scope}:${providerId}`;
    const existing = independentXaiReaders.get(key);
    if (existing) return existing;
    const isCurrentOwner = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope;
    let cached: XaiSubscriptionUsageSnapshot | null = null;
    let cachedToken: string | null = peekXaiAccessToken(providerId);
    const record = async (value: XaiSubscriptionUsageSnapshot | null) => {
      if (!isCurrentOwner() || inputQueue.isHeldForDesktop()) return;
      cached = value;
      cachedToken = peekXaiAccessToken(providerId);
      broadcastSubscriptionAccountUsage(providerId, value);
    };
    const reader = createXaiSubscriptionUsageReader({
      hasCredentials: () =>
        isCurrentOwner() && !inputQueue.isHeldForDesktop() && Boolean(providerConfig?.grok.hasGrokOAuthLogin(providerId)),
      loginGeneration: () => !isCurrentOwner() || inputQueue.isHeldForDesktop()
        ? null : providerConfig?.grok.getGrokOAuthCredentialGeneration(providerId) ?? null,
      readCredentials: async (options) => {
        if (!isCurrentOwner() || inputQueue.isHeldForDesktop() || !providerConfig?.grok.hasGrokOAuthLogin(providerId)) {
          return null;
        }
        try {
          const credentials = await readXaiUsageCredentials(providerConfig.grok, providerId, options);
          return isCurrentOwner() ? credentials : null;
        } catch {
          return null;
        }
      },
      fetchSnapshot: (credentials) =>
        fetchXaiSubscriptionUsageSnapshot({
          accessToken: credentials.accessToken,
          fetchFn: hostOutbound.outboundFetch,
        }),
      recordSnapshot: record,
      clearSnapshot: () => record(null),
      readCachedSnapshot: async () => (isCurrentOwner() ? cached : null),
      now: () => Date.now(),
      isUnauthorizedError: (err) => err instanceof XaiSubscriptionUsageUnauthorizedError,
      isRateLimitedError: (err) => err instanceof XaiSubscriptionUsageRateLimitedError,
      onRefreshError: (err) => {
        hostLog.warn('xAI subscription usage refresh failed', {
          providerId,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });
    const invalidateForCredentialChange = async () => {
      cached = null;
      cachedToken = peekXaiAccessToken(providerId);
      if (!inputQueue.isHeldForDesktop() && isCurrentOwner()) {
        await reader.syncForCredentialChange().catch(() => {});
      }
    };
    const syncIfTokenChanged = async () => {
      const currentToken = peekXaiAccessToken(providerId);
      if (currentToken !== cachedToken) {
        await invalidateForCredentialChange();
      }
    };
    const entry = {
      reader,
      peekCached: () => {
        if (!providerConfig?.grok.hasGrokOAuthLogin(providerId)) return null;
        const currentToken = peekXaiAccessToken(providerId);
        if (!isCurrentOwner() || currentToken !== cachedToken) return null;
        return cached;
      },
      invalidateForCredentialChange,
      syncIfTokenChanged,
    };
    independentXaiReaders.set(key, entry);
    return entry;
  };
  const offUsageEvents = eventHub.subscribe((event: { type?: string; channel?: string; payload?: { providerId?: unknown } }) => {
    if (event.type === 'auth_changed') {
      const currentOwner = activeOwnerScopeKey();
      if (currentOwner !== lastDefaultXaiOwner) {
        independentXaiReaders.clear();
      } else {
        for (const entry of independentXaiReaders.values()) {
          void entry.syncIfTokenChanged();
        }
      }
      void defaultClaudeUsagePort!.syncIfAccountChanged();
      void syncDefaultXaiIfTokenChanged();
      return;
    }
    if (event.type === 'provider_changed' || event.channel === MAKER_PUSH.PROVIDER_CHANGED) {
      const changedId = typeof event.payload?.providerId === 'string' ? event.payload.providerId : undefined;
      if (!changedId || changedId === 'anthropic') {
        void defaultClaudeUsagePort!.syncIfAccountChanged();
      }
      if (!changedId || changedId === 'xai') {
        void syncDefaultXaiIfTokenChanged();
      }
      if (!changedId) {
        for (const entry of independentXaiReaders.values()) {
          void entry.syncIfTokenChanged();
        }
      } else {
        const entry = independentXaiReaders.get(`${activeOwnerScopeKey()}:${changedId}`);
        if (entry) void entry.syncIfTokenChanged();
      }
    }
  });
  usageRecording.bindQuotaRefreshers({
    triggerClaudeAccountUsageRefresh: (force) => enterpriseQuota.triggerRefresh(force),
    triggerClaudeSubscriptionUsageRefresh: (providerId, options) =>
      defaultClaudeUsagePort!.triggerRefresh(providerId, options),
    triggerXaiSubscriptionUsageRefresh: (providerId, options) => {
      if (inputQueue.isHeldForDesktop()) return;
      const source = options?.source ?? 'turn';
      const refreshOpts = source === 'manual' ? { manual: true } : { activity: source === 'turn' };
      if (!providerId || providerId === 'xai') {
        void syncDefaultXaiIfTokenChanged().then(() => {
          if (!inputQueue.isHeldForDesktop()) xaiSubscriptionReader.triggerRefresh(refreshOpts);
        });
        return;
      }
      if (!isXaiSubscriptionProviderId(providerId) && !providerConfig?.grok.hasGrokOAuthLogin(providerId)) return;
      const entry = getIndependentXaiReader(providerId);
      void entry.syncIfTokenChanged().then(() => {
        if (!inputQueue.isHeldForDesktop()) entry.reader.triggerRefresh(refreshOpts);
      });
    },
  });
  const assertOwnerCurrent = () => {
    if (!isOwnerCurrent()) {
      throwIpcError('PERMISSION_DENIED', 'Host account changed');
    }
  };
  const hostPeerUsageSync = createPeerUsageSync(
    withPeerUsageAccessGate(
      () => {
        if (!isOwnerCurrent() || !deviceLink) {
          throw new Error('Device Link is unavailable');
        }
      },
      {
        userId: getCurrentDbClientUserId,
        selfDeviceId: () => deviceLink?.getSelfDeviceId() ?? currentDeviceId,
        listDevices: async () => {
          if (!deviceLink) throw new Error('Device Link is unavailable');
          return deviceLink.listAccountDevices();
        },
        invoke: async (deviceId, channel, args) => {
          if (!deviceLink) {
            return { ok: false, error: { code: 'PRECONDITION_FAILED', message: 'Device Link is unavailable' } };
          }
          try {
            return await deviceLink.invokeRemoteWorker(deviceId, channel, args);
          } catch (err) {
            return {
              ok: false,
              error: {
                code: isIpcError(err) ? err.code : 'INTERNAL',
                message: err instanceof Error ? err.message : String(err),
              },
            };
          }
        },
        readCache: (userId) => readPeerUsageCacheFile(peerUsageCacheFilePath(profileDir, userId)),
        writeCache: async (userId, contents) => {
          if (shuttingDown || ownerBackgroundDrain.closing || !isOwnerCurrent() || inputQueue.isHeldForDesktop()) {
            return false;
          }
          return writePeerUsageCacheFile(peerUsageCacheFilePath(profileDir, userId), contents);
        },
        now: () => Date.now(),
      },
    ),
  );
  hostPeerUsageSyncDrain = () => hostPeerUsageSync.drain();
  hostUsageService = createHostUsageService({
    current: isOwnerCurrent,
    assertCurrent: assertOwnerCurrent,
    refuseWhileHeld: assertHostIpcWritable,
    isProfileHeld: () => inputQueue.isHeldForDesktop(),
    emitScoped: (channel, payload) => {
      if (!isOwnerCurrent()) return;
      const stamp = getActiveDataOwnerPushStamp();
      eventHub.publish({ type: 'plugin_push', channel, payload });
      tapWindowBroadcast(channel, payload, stamp);
    },
    readSubscriptionPoolUsage: readDefaultSubscriptionPoolUsage,
    usage: {
      readApiKey: () => currentGateway()?.credential ?? null,
      readClaudeAccountUsageSnapshot: () => enterpriseQuota.readSnapshot(),
      peekClaudeAccountUsageSnapshot: () => enterpriseQuota.peekSnapshot(),
      readClaudeAccountQuotaClear: () => enterpriseQuota.readQuotaClear(),
      triggerClaudeAccountUsageRefresh: (force) => enterpriseQuota.triggerRefresh(force),
      readClaudeSubscriptionUsageSnapshot: (providerId, options) =>
        defaultClaudeUsagePort!.readSnapshot(providerId, options),
      readXaiSubscriptionUsageSnapshot: async (providerId, options) => {
        if (!providerId || providerId === 'xai') {
          const currentOwner = activeOwnerScopeKey();
          const currentToken = peekXaiAccessToken('xai');
          if (lastDefaultXaiToken === undefined) {
            lastDefaultXaiOwner = currentOwner;
            lastDefaultXaiToken = currentToken;
          }
          if (options?.cacheOnly === true) {
            if (
              !providerConfig?.grok.hasGrokOAuthLogin('xai')
              || defaultXaiInvalidationPending
              || currentOwner !== lastDefaultXaiOwner
              || currentToken !== lastDefaultXaiToken
            ) {
              if (currentOwner !== lastDefaultXaiOwner || currentToken !== lastDefaultXaiToken) {
                defaultXaiInvalidationPending = true;
              }
              return null;
            }
            return inputQueue.isHeldForDesktop()
              ? readXaiSubscriptionUsageSnapshot()
              : xaiSubscriptionReader.read({ cacheOnly: true });
          }
          if (inputQueue.isHeldForDesktop()) {
            if (defaultXaiInvalidationPending || currentOwner !== lastDefaultXaiOwner || currentToken !== lastDefaultXaiToken) {
              defaultXaiInvalidationPending = true;
              return null;
            }
            return options?.fresh === true ? null : readXaiSubscriptionUsageSnapshot();
          }
          await syncDefaultXaiIfTokenChanged();
          return xaiSubscriptionReader.read();
        }
        if (!isXaiSubscriptionProviderId(providerId) && !providerConfig?.grok.hasGrokOAuthLogin(providerId)) {
          return null;
        }
        const entry = getIndependentXaiReader(providerId);
        if (options?.cacheOnly === true) {
          return entry.peekCached();
        }
        if (inputQueue.isHeldForDesktop()) {
          return options?.fresh === true ? null : entry.peekCached();
        }
        await entry.syncIfTokenChanged();
        return entry.reader.read();
      },
      codexRateLimits: {
        readRateLimits: (providerId) => {
          if (!agentGraph) throw new Error('Agent runtime is unavailable');
          const read = () => agentGraph!.maker.readAgentAccountRateLimits('codex', providerId);
          return providerId && providerId !== 'openai'
            ? read()
            : agentGraph.verifyCodexRecoveryWithAccountRpc(read);
        },
        consumeResetCredit: (params, providerId) => {
          if (!agentGraph) throw new Error('Agent runtime is unavailable');
          return agentGraph.maker.consumeAgentAccountRateLimitResetCredit('codex', params, providerId);
        },
        readAccountIdentity: (providerId) => readHostCodexAccountIdentity(providerId),
        isOpenAiSubscriptionProviderId: (id) => id === 'openai' || (providerConfig?.codexAccounts.isCodexAccountProvider(id) ?? false),
      },
      readGatewayModelPricing: () => usagePricing.getGatewayModelPricing(),
      readReferenceModelPricing: () => usagePricing.readReferenceModelPricing({
        providers: agentGraph?.modelContext.getSelectableCatalog().providers,
      }),
      isModelPricingRefreshInFlight: () => usagePricing.isModelPricingRefreshInFlight(),
      getUsageCatalog: () => agentGraph?.modelContext.getSelectableCatalog() ?? getActiveCatalog(),
      readSelfDeviceId: () => deviceLink?.getSelfDeviceId() ?? currentDeviceId,
      getPeerUsageSync: () => hostPeerUsageSync,
      profileDir,
      getUserId: getCurrentDbClientUserId,
    },
  });
  disposeHostUsageRuntime = () => {
    offUsageEvents();
    independentXaiReaders.clear();
    flushPendingDefaultClaudeInvalidation = null;
    flushPendingDefaultXaiInvalidation = null;
    usageRecording.bindQuotaRefreshers({});
  };
}

function startDeviceLink(): void {
  if (deviceLink) return;
  const realm = (account.realm ?? resolveHostRegion()) as 'cn' | 'global';
  const endpoint = readAuthEndpoints(realm).deviceLinkApiBaseUrl;
  if (!endpoint) throw new Error('The endpoint manifest does not contain a Device Link relay');
  hostRemoteAttachments.bindDeviceLinkTransfer({ endpoint, serverApi });
  const worktree = hostWorktreeLifecycle ?? (hostWorktreeLifecycle = createHostWorktreeLifecycle(profileDir));
  if (!hostWorktreeProvisioning) {
    hostWorktreeProvisioning = createHandoffProvisioningService({
      getUserDataDir: () => profileDir,
      getOwnerScopeKey: () => getActiveAppSession().dataOwnerId,
      captureOwnerToken: () => getCurrentDbClientSnapshot(),
      isOwnerTokenCurrent: (token) =>
        token !== null &&
        getCurrentDbClientSnapshot() === token &&
        !isAppSessionBoundaryPending() &&
        !inputQueue.profileHoldReason(),
      readSessionLifecycle: async (sessionId) => {
        const [row] = await getDbClient()
          .drizzle.select({ status: sessionTable.status, workingDir: sessionTable.workingDir, worktreePath: sessionTable.worktreePath })
          .from(sessionTable)
          .where(eq(sessionTable.id, sessionId))
          .limit(1);
        if (!row) return { state: 'missing' };
        if (row.status === 'deleted' || row.status === 'archived') return { state: 'terminal' };
        return {
          state: 'active',
          boundWorktreePath: row.worktreePath && row.workingDir === row.worktreePath ? row.worktreePath : null,
        };
      },
      getRegisteredWorktree: (sessionId) => getForSession(sessionId),
      bindWorktreeToSession: async (sessionId, meta, assertCurrent) => {
        await withSessionRouteLock(sessionId, async () => {
          assertCurrent?.();
          const client = getDbClient();
          if (assertCurrent && !client.drizzleWithPreSend) throwIpcError('PRECONDITION_FAILED', 'Guarded worktree binding is unavailable');
          const db = assertCurrent ? client.drizzleWithPreSend!(assertCurrent) : client.drizzle;
          await db.update(sessionTable)
            .set({ workingDir: meta.path, worktreePath: meta.path, updatedAt: Date.now() })
            .where(and(eq(sessionTable.id, sessionId), eq(sessionTable.status, 'active')))
            .run();
        });
      },
      updateQueuedWorkingDir: (sessionId, worktreePath) => {
        inputQueue.updateQueuedWorkingDir(sessionId, worktreePath);
      },
      setProvisioningLock: (sessionId, locked) => {
        inputQueue.setWorktreeProvisioningLock(sessionId, locked);
      },
      createWorktree: ({ sessionId, workingDir, sourceRef, onDemand, agentKind, sparseProfile, signal, onStageChange, onProgress, onNameSelected, assertWriteAllowed: assertLease }) => {
        const owner = getCurrentDbClientSnapshot();
        const holdGen = inputQueue.profileHoldGeneration();
        const assertWriteAllowed = () => {
          assertLease?.();
          if (!owner || getCurrentDbClientSnapshot() !== owner || isAppSessionBoundaryPending()) {
            throwIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
          }
          const held = inputQueue.profileHoldReason();
          if (held) throw holdError(held);
          if (holdGen !== inputQueue.profileHoldGeneration()) {
            throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
          }
        };
        return prepareHandoffWorktree(
          {
            getForSession,
            listAll,
            detectCwd: worktree.detect,
            listBranches: worktree.listBranches,
            suggestName: worktree.suggestName,
            createId: () => sessionId,
            ...hostHandoffSourceResolvers,
            createWorktree: (request, opts) =>
              worktree.createWorktree(request, {
                awaitFullCheckout: true,
                assertWriteAllowed,
                ...(opts?.signal ? { signal: opts.signal } : {}),
                ...(opts?.onStageChange ? { onStageChange: opts.onStageChange } : {}),
                ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
              }),
          },
          undefined,
          workingDir,
          {
            ...(sourceRef ? { sourceRef } : {}),
            ...(onDemand ? { onDemand: true, agentKind } : {}),
            ...(sparseProfile ? { sparseProfile } : {}),
            signal,
            onStageChange,
            onProgress,
            onNameSelected,
          },
        );
      },
      discardOrphanWorktree: async (sessionId, worktreePath, assertLease) => {
        await worktree.discardPrecreatedWorktree(sessionId, worktreePath, {
          assertWriteAllowed: assertLease,
          canRemove: async () => !inputQueue.profileHoldReason(),
        });
      },
      isQueueBusy: async (baseRepo) =>
        isWorktreeCreationQueueBusy(baseRepo, await shouldUseMultibox(baseRepo, { purpose: 'create' })),
      onWorktreeBound: (sessionId, meta) => {
        eventHub.publish({
          type: 'session_changed',
          sessionId,
          patch: { workingDir: meta.path, worktreePath: meta.path },
        });
      },
    });
    setSessionActivityProvisioningLookup(hostWorktreeProvisioning.getSnapshot);
    void hostWorktreeProvisioning.reconcileForCurrentOwner().catch(error =>
      hostLog.warn('worktree provisioning reconcile failed', { error }));
  }
  setSessionActivityTurnRunningLookup(inputQueue.isTurnRunning);
  if (!inputQueue.profileHoldReason()) {
    void hostExitWrites.hold(worktree.reconcilePendingSafeDirectoryCleanups()).catch(error =>
      hostLog.warn('deferred Worktree safe.directory cleanup failed', { error }));
    startMultiboxAutoUpdate({
      getStateDir: () => profileDir,
      isReady: () => !inputQueue.profileHoldReason(),
    });
  }
  const chatRealm = () => (account.realm ?? resolveHostRegion()) as 'cn' | 'global';
  const manifests = new Map<'cn' | 'global', ReturnType<typeof readAuthEndpoints>>();
  const chatEndpoints = (realm: 'cn' | 'global') => {
    const known = manifests.get(realm) ?? readAuthEndpoints(realm);
    manifests.set(realm, known);
    return known;
  };
  const chatEndpoint = () => chatEndpoints(chatRealm()).chatApiBaseUrl;
  const chatRequest = createHostGroupChatRequest({ endpoint: chatEndpoint, serverApi });
  ensureHostCompanionExecutionAuthority = async (botId, displayName, assertCurrent) => {
    const endpoint = chatEndpoint();
    if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
    const signal = AbortSignal.timeout(10_000);
    const actors = await chatRequest(endpoint, '/actors', signal, 'GET', undefined, undefined, assertCurrent, true);
    assertCurrent();
    if (!Array.isArray(actors)) throw new Error('COMPANION_AUTHORITY_UNAVAILABLE');
    if (!actors.some(actor => actor?.kind === 'bot' && actor.externalId === botId)) {
      await chatRequest(endpoint, '/actors', signal, 'POST',
        { operationId: randomUUID(), kind: 'bot', externalId: botId, name: displayName || '伙伴' },
        undefined, assertCurrent);
    }
    assertCurrent();
    if (!companionAssembly?.runtime()) companionAssembly?.refresh();
    const home = await companionAssembly?.runtime()?.captureInvitationHome(botId, assertCurrent);
    assertCurrent();
    if (!home) throw new Error('COMPANION_AUTHORITY_UNAVAILABLE');
    home.assertCurrent();
  };
  const accountPreferenceChanges = createAccountPreferenceChanges({
    onListenerError: () => hostLog.warn('account preference change listener failed'),
  });
  const providerSyncFacts = () => ({
    owner: activeOwnerScopeKey(), realm: chatRealm(), endpoint: chatEndpoint(), deviceId: currentDeviceId,
    signedIn: hostDeviceIdentity.isRemoteIdentityReady() && account.authenticated && !authClosed && !isAppSessionBoundaryPending(),
    appVersion: layout.version,
  });
  const providerSync = createHostProviderSync({
    facts: providerSyncFacts,
    request: (...args) => chatRequest(...args),
    assertWritable: () => assertHostIpcWritable(),
    log: providerSyncLog,
  });
  accountPreferenceChanges.subscribe(key => {
    providerUse.notifyPreferenceChanged(key);
    providerSync.notifyPreferenceChanged(key);
  });
  hostProviderUse?.stop();
  const providerUse = hostProviderUse = createHostProviderUse({
    sync: providerSync,
    facts: providerSyncFacts,
    request: (...args) => chatRequest(...args),
    assertWritable: () => assertHostIpcWritable(),
    deviceName: () => readHostDeviceName(),
    localProviders: {
      ready: () => providerConfig !== null && !inputQueue.isHeldForDesktop(),
      providers: async () => {
        const config = providerConfig;
        if (!config) throw new Error('HOST_NOT_READY');
        return config.publicViewsReadOnly(Boolean(currentGateway()?.credential));
      },
      customConfigs: () => getActiveCustomProviderConfigs(),
      pluginEngines: () => listPluginEngineViews(),
      runLocation: id => readProviderRunLocation(id),
      remoteAllowed: id => remoteProviderAccessStore?.isRemoteProviderInvocationAllowed(id) === true,
    },
    local: {
      async apply(fact, choice) {
        assertHostIpcWritable();
        await applyProviderUseLocally(fact, choice, (providerId, work) =>
          hostProviderSettings.withAvailabilityPolicyMutation(providerId, work));
        hostProviderSettings.broadcastProviderChanged();
      },
      remoteAllowed: fact => remoteProviderAccessStore?.isRemoteProviderInvocationAllowed(fact.localId) === true,
      remoteInUse: fact => deviceLink?.remoteAgentTurnRunningProviders().includes(fact.localId) === true,
      remoteDepended: fact => {
        if (hostProviderGroups.readProviderGroup(fact.localId) !== null) return true;
        for (const group of Object.values(hostProviderGroups.listProviderGroups())) {
          if ((group.localAccountIds ?? []).includes(fact.localId)) return true;
          if (group.members.some(member => member.kind === 'local' && member.providerId === fact.localId)) return true;
        }
        return false;
      },
      async setRemoteAllowed(fact, enabled) {
        assertHostIpcWritable();
        if (!remoteProviderAccessStore) throw new Error('HOST_NOT_READY');
        await remoteProviderAccessStore.setRemoteProviderInvocationEnabled(fact.localId, enabled);
      },
    },
    keys: {
      codec: {
        available: () => ownerCredentials !== null,
        encrypt: plaintext => (ownerCredentials ?? throwIpcError('PRECONDITION_FAILED', 'Secure storage is not ready')).encrypt(plaintext),
        decrypt: ciphertext => (ownerCredentials ?? throwIpcError('PRECONDITION_FAILED', 'Secure storage is not ready')).decrypt(ciphertext),
      },
      sources: hostProviderKeySources(hostWiringServices, {
        ready: () => providerConfig !== null && !inputQueue.isHeldForDesktop(),
        assertWritable: () => assertHostIpcWritable(),
      }),
      link: {
        isOnline: id => deviceLink?.sameAccountPresence()?.isOnline(id) === true,
        canBeAsked: () => deviceLink?.acceptsRemoteControl() === true,
        invoke: async (id, channel, args) => await (deviceLink ?? throwIpcError('PRECONDITION_FAILED', 'Device link is not ready'))
          .invokeRemoteWorker(id, channel, args),
      },
    },
    onLocalChange(listener) {
      const offs = [
        eventHub.subscribe((event: { channel?: string }) => {
          if (event.channel === MAKER_PUSH.PROVIDER_CHANGED || event.channel === MAKER_PUSH.AUTH_STATE_CHANGED) listener();
        }),
        onProviderDisableChange(() => listener()),
        onPluginEnginesChanged(listener),
        hostProviderGroups.onProviderGroupChanged(() => listener()),
        remoteProviderAccessStore?.onRemoteProviderAccessChanged(() => listener()),
      ];
      return () => { for (const off of offs) off?.(); };
    },
    onViewChanged() {
      eventHub.publish({
        type: 'plugin_push', channel: PROVIDER_USE_CHANGED_CHANNEL, payload: {}, ownerStamp: getActiveDataOwnerPushStamp(),
      });
      hostProviderSettings.broadcastProviderChanged();
    },
    log: providerSyncLog,
  });
  providerUse.start();
  hostPeerInbox?.dispose();
  const peerInbox = hostPeerInbox = createHostPeerInbox({
    ready: () => providerSyncFacts().signedIn && agentGraph !== null && !hostWriteRefusal() && !inputQueue.isHeldForDesktop(),
    request: createHostAccountPreferenceRequest({ endpoint: chatEndpoint, request: (...args) => chatRequest(...args) }),
    subscribePreferenceChanges: listener => accountPreferenceChanges.subscribe(listener),
    bindTurnOutcome: bindPeerInboxTurnOutcome,
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    ownerKey: activeOwnerScopeKey,
    localStateFile: () => ownerScopedUserDataPath(PEER_INBOX_LOCAL_STATE_FILE),
    deviceName: () => readHostDeviceName(),
    defaultRoute: () => hostPeerInboxRoute(getSelectedNewMakerRoute(activeOwnerScopeKey())),
    taskTitle: name => groupI18n.t('peerInbox.taskTitle').replace('{{name}}', name),
    createTask: async (input, assertCurrent) => { await createHostRuntimeSession(runtimeCreatePorts(), input, { assertCurrent }); },
    async discardTask(sessionId, assertCurrent) {
      const deleted = await deleteUnsentSessionRow(sessionId, undefined, assertCurrent);
      if (!deleted) return;
      assertCurrent();
      removeEmptyDialogueDir(sessionId, deleted.workingDir ?? undefined);
      sessionDraftPorts.emitSessionListChangedLocally(sessionId);
    },
    enqueue: (sessionId, item, handoff, assertCurrent) => inputQueue.enqueuePeerInbox(sessionId, item, handoff, assertCurrent),
    async hasPendingInput(sessionId, messageId, clientId, assertCurrent) {
      const row = await getSessionRowSnapshot(sessionId);
      assertCurrent();
      if (row?.status !== 'active' || row.remoteHostId) return false;
      return inputQueue.hasPendingPeerInboxInput(sessionId, messageId, clientId, assertCurrent);
    },
    isSessionUsable: async sessionId => {
      const row = await getSessionRowSnapshot(sessionId);
      return row?.status === 'active' && !row.remoteHostId;
    },
    publishChanged: () => eventHub.publish({
      type: 'plugin_push', channel: PEER_INBOX_CHANGED_CHANNEL, payload: null, ownerStamp: getActiveDataOwnerPushStamp(),
    }),
    createId: createBusinessSessionId,
    warn: message => hostLog.warn(message),
  });
  const companionEntry = createHostCompanionEntry({
    selfDeviceId: () => hostDeviceIdentity.isRemoteIdentityReady() ? currentDeviceId : null,
    projectAutomationRestoreIssues: id => companionAssembly?.runtime()?.projectAutomationRestoreIssues(id),
    deleteCompanion(...args) {
      const active = companionAssembly?.runtime();
      if (!active) throwIpcError('PRECONDITION_FAILED', 'Buddy service is unavailable');
      return active.deleteHere(...args);
    },
    async setPinned(botId, pinned, assertAccess) {
      const local = companionAssembly?.local();
      if (!local) throwIpcError('PRECONDITION_FAILED', 'Buddy service is unavailable');
      const pinnedAt = await local.setPinned(botId, pinned, assertAccess);
      eventHub.publish({ type: 'companion_roster_changed' });
      return pinnedAt;
    },
    ...createHostRemoteCompanionCreator({
      route: ipcRoute, instance: instanceId, owner: getActiveDataOwnerPushStamp,
      rosterChanged: () => eventHub.publish({ type: 'companion_roster_changed' }),
    }),
    resumeCompanionInvitation(botId) {
      void servicePath
        .then(() => (runtime.state === 'ready' && account.authenticated && !authClosed && !hostWriteRefusal()
          ? recoverHostCompanionInvitations(profileDir, hostAssemblyContext.companionProfile, botId)
          : undefined))
        .catch(error => companionLog.warn('companion invitation recovery postponed',
          { error: error instanceof Error ? error.name : typeof error }));
    },
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    profileHeld: inputQueue.isHeldForDesktop,
    request(route, signal) {
      const endpoint = chatEndpoint();
      if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
      return chatRequest(endpoint, route, signal);
    },
  });
  readBotModelSelectionForMcp = config => botModelChainStore.readEffectiveBotModelSelection(config);
  const { onProjectAliasesChanged } = companionProfilePorts;
  companionAssembly = createHostCompanionAssembly({
    facts: () => ({
      owner: activeOwnerScopeKey(), realm: chatRealm(), endpoint: chatEndpoint(), device: currentDeviceId,
      snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: hostDeviceIdentity.isRemoteIdentityReady(), authenticated: account.authenticated, authClosed,
      graphReady: agentGraph !== null, runtimeReady: runtime.state === 'ready', boundaryPending: isAppSessionBoundaryPending(),
    }),
    input: {
      enqueueCompanion: inputQueue.enqueueCompanion, stopCompanion: inputQueue.stopCompanion,
      isTurnRunning: inputQueue.isTurnRunning, isTurnRecovering: inputQueue.isTurnRecovering,
      hasPendingQueuedWork: inputQueue.hasPendingQueuedWork, rebuildCompanionContext: inputQueue.rebuildCompanionContext,
      applyCompanionClearBoundary: inputQueue.applyCompanionClearBoundary,
      closeRuntime: inputQueue.closeRuntime, withTaskInputSuspended: inputQueue.withTaskInputSuspended, wakeSession: inputQueue.wakeSession,
      profileHoldGeneration: inputQueue.profileHoldGeneration, isHeldForDesktop: inputQueue.isHeldForDesktop,
    },
    entry: companionEntry,
    request: (scope, ...args) => chatRequest(scope.endpoint, ...args),
    token: () => currentSessionToken,
    refreshToken: () => refreshAuthSession({ serverRejectedToken: true }),
    openSocket: async url => new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 1024 * 1024,
      agent: await createHostWebSocketAgent(url.href) }),
    local: ({ snapshot }, current) => ({
      ...companionProfilePorts,
      servicePath,
      listMcpServers: async () => await pluginGateway?.customMcp.listRegistrableCustomMcpServers() ?? [],
      projectIo: createCompanionProjectIo({
        async prepareProject(botId, assertCurrent) {
          const [profile] = await snapshot.client.drizzle.select({ name: botProfiles.displayName })
            .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
          const assertOwner = () => {
            assertCurrent();
            if (!current()) throw new Error('OWNER_CHANGED');
          };
          assertOwner();
          if (!profile) throw new Error('OWNER_CHANGED');
          return (await prepareBotProjectWorkspace({ botId, displayName: profile.name, ownerRoot: ownerScopedUserDataPath() },
            createHostCompanionProjectNamer({ client: snapshot.client, assertCurrent: assertOwner }, onProjectAliasesChanged))).workingDir;
        },
        loader: hostScheduler.companionAutomationLoader,
        scheduler: hostScheduler.companionAutomationScheduler,
      }),
      memory: () => makerMemory,
      remoteControlEnabled: () => deviceLink?.state().enabled === true,
      deleteProjectSchedules: hostScheduler.deleteCompanionProjectSchedules,
      migrateProjectSchedules: hostScheduler.migrateCompanionProjectSchedules,
      onRetiredTasksChanged: publishRemovedTasks(eventHub.publish),
      cleanupIm: hostCompanionImCleanup.cleanupForBot,
      onSessionCreated: sessionDraftPorts.emitSessionCreated,
      insertHistory: (id, body, fence, expectedClearBoundaryMs) =>
        insertSessionMessage(id, body, { expectedClearBoundaryMs, assertCommit: fence.assertCurrent }),
    }),
    coordination: {
      listDevices: async () => await deviceLink?.listCompanionDevices() ?? [],
      receiveVersion: async id => await deviceLink?.getCompanionReceiveVersion(id) ?? 0,
      homeLink: {
        version: async id => await deviceLink?.companionHomeLink.version(id) ?? 0,
        targets: async (id, botId) => {
          const link = deviceLink?.companionHomeLink;
          if (!link) throwIpcError('PRECONDITION_FAILED', 'Companion home is unavailable');
          return link.targets(id, botId);
        },
      },
      async uploadAvatar(image, assertCurrent, settle) {
        await settle?.();
        assertCurrent();
        const base = chatEndpoints(chatRealm()).ossApiBaseUrl;
        if (!base) throw new Error('AVATAR_UPLOAD_FAILED');
        const result = await uploadPublicAsset({
          getBaseUrl: () => base, getToken: () => currentSessionToken,
          fetchImpl: async (url, init) => {
            await settle?.();
            assertCurrent();
            return hostOutbound.outboundFetch(url, init);
          },
        }, { scene: 'avatar', contentType: image.mimeType, body: image.buffer });
        if (!result.ok) throw new Error('AVATAR_UPLOAD_FAILED');
        return result.publicUrl;
      },
    },
    handOver: (...args) => {
      const link = deviceLink?.companionHomeLink;
      if (!link) throwIpcError('PRECONDITION_FAILED', 'Companion home is unavailable');
      return link.handOver(...args);
    },
    supportsProjectAutomation: hostScheduler.supportsProjectAutomation,
    onProfileChanged: publishCompanionProfileChanged,
    hasResidualIm: hostCompanionImCleanup.hasResidualIm,
    changed() {
      eventHub.publish({ type: 'companion_roster_changed' });
      eventHub.publish({ type: 'plugin_push', channel: 'maker:companion-cloud:changed',
        payload: null, ownerStamp: getActiveDataOwnerPushStamp() });
      groupEntry?.refreshExecution();
    },
    accountPreferenceChanged: key => accountPreferenceChanges.notify(key),
    peerInboxChanged: () => peerInbox.noteChanged(),
    accountChangesResumed: missed => {
      providerUse.resumed(missed);
      peerInbox.noteChanged();
    },
    log: companionLog,
  });
  const refreshCompanionAndDirectory = (authChanged?: boolean) => {
    companionAssembly?.refresh(authChanged);
    if (!hostGuestAdoption.shouldDeferDefaultBot(activeOwner)) void botDirectory.prepareDefault();
  };
  refreshCompanionRuntime = authChanged => {
    refreshCompanionAndDirectory(authChanged);
    groupEntry?.refreshExecution();
    void hostBotGroupOutbox.recoverReceipts();
  };
  const sessionHandoff = (isSelfDeviceId: (id: string) => boolean) => createHostSessionHandoff({
    assertNewWork: maintenance.assertAccepting,
    input: inputQueue, worktree, provisioning: hostWorktreeProvisioning ?? undefined, isSelfDeviceId, assertProviderExecutionSupported,
    modelGroupStart: hostModelGroups.sessionStart,
    captureCompanionDelivery: async botId => (await companionAssembly?.runtime()?.captureHome(botId))?.assertCurrent ?? null,
    sessionControl: hostSessionControl,
    hostDiagnostics: {
      getPluginRuntimeStatus: (pluginId) => readPluginRuntimeDiagnostics({
        runtime: 'host',
        getAppVersion: () => layout.version,
        getLogDir,
        getCurrentMainLogPath,
        getMainLogHealth: () => getLogStreamHealth().main,
        listInstalledGhosts: () => plugins?.manager.list() ?? [],
        getNodeDiagnostics: () => plugins?.node.getDiagnosticsSnapshot() ?? null,
        getRuntimeStates: () => plugins?.runtimeStates().states ?? {},
      }, pluginId),
      readHostLogs: (options) => readHostMainLogTail({ getLogDir }, options),
    },
    readProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
    agents: () => agentGraph?.agents ?? [],
    hasCindyAiApiKey: () => currentGateway() !== null,
    broadcastCreated: sessionDraftPorts.emitSessionCreated,
  });
  groupTaskHandoff = sessionHandoff(id => id === currentDeviceId);
  const isHostBotProfileVisible = async (botId: string) => {
    if (!(await companionEntry.verifyLocalHome(botId))) return false;
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return false;
    const [profile] = await snapshot.client.drizzle
      .select({ hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    return Boolean(profile && isBotVisibleRemotely(profile));
  };
  const hostGroupBotSettings = createGroupBotSettingsService({
    ownerRoot: () => ownerScopedUserDataPath(),
    getGroupProjectDir: async (groupId) => groupEntry?.readProjectDir(groupId) ?? null,
    listVisibleProjectPaths: async () => {
      const listed = await listVisibleRegisteredProjectPaths().catch(() => ({ ok: false as const, paths: [] as string[] }));
      return listed.ok ? listed.paths : [];
    },
    validateProjectDir: validateGroupProjectDir,
    readBotProfileFallback: async (botId) => {
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot) return undefined;
      const [profile] = await snapshot.client.drizzle
        .select({ currentVersion: botProfiles.currentVersion, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
        .from(botProfiles)
        .where(eq(botProfiles.id, botId))
        .limit(1);
      if (!profile || !isBotVisibleRemotely(profile)) return undefined;
      const [version] = await snapshot.client.drizzle.select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
        .from(botProfileVersions)
        .where(and(eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, profile.currentVersion)))
        .limit(1);
      let parsed: Record<string, unknown> = {};
      if (version?.capabilitiesJson) {
        try {
          const raw = JSON.parse(version.capabilitiesJson);
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
        } catch {
          return undefined;
        }
      }
      const primary = await botModelChainStore.readEffectiveBotPrimaryRoute(parsed).catch(() => null);
      return extractGroupBotProfileFallback(primary ? { ...parsed, modelChain: [primary] } : parsed);
    },
    readModelGroups: () => modelGroupsConfigForRemote(readModelGroupsConfig()),
    fillModelGroupRoute: async (route) => {
      const filled = await botModelChainStore
        .readEffectiveBotPrimaryRoute({ modelChainOverride: [groupBotModelRoute(route)] })
        .catch(() => null);
      return filled ? groupBotModelRouteOverrideOf(filled) : route;
    },
  });
  const remoteAgentBuiltinHosting = createHostBuiltinRemoteHosting({
    getOneShot: () => agentGraph?.autoReview.oneShot,
    textAdmission: {
      holdGeneration: inputQueue.profileHoldGeneration,
      assertAccepting: () => maintenance.assertAccepting(),
      assertWritable: assertHostIpcWritable,
    },
    getMaker: () => agentGraph?.maker ?? null,
    readProviders: async () => (await listProviders({ gateway: currentGateway(), ownerId: runtime.owner })).providers,
    isRemoteProviderInvocationAllowed: id => remoteProviderAccessStore?.isRemoteProviderInvocationAllowed(id) ?? false,
    modelAccess: () => pluginEngines?.remoteModelAccess ?? null,
    partyUsage,
    readInheritedReserve: readInheritedAutoReservePercent,
    requireInheritedReserve: id => requireInheritedAutoReservePercent(id, () => hostModelGroups.refresh()),
    readBoundSubscriptionBelowReserve: readHostBoundSubscriptionReserveHold,
    readBoundPluginEngineBelowReserve: readBoundPluginEngineReserveHold,
    piAgentHome: () => path.join(resolveHostDataDir(), 'pi-agent-home'),
    settleContextWindowBudget: (kind, providerId, model, budget, settleOptions) =>
      agentGraph?.modelWindow.resolveConfiguredContextWindow(
        getActiveCatalog(), kind, providerId, model, budget, undefined,
        settleOptions?.guest ? { ignoreHostModelLimit: true } : undefined,
      ) ?? null,
    createFastModePolicy: (sessionId, providerId, requireGroupPolicy) =>
      hostFastPolicies().createSubscriptionFastPolicy(sessionId, providerId, requireGroupPolicy),
    ...providerGroupCutover.hostingPorts,
  });
  deviceLink = hostSettingsObservation.start(hook => createHostDeviceLink({
    ...hook,
    providerListingAllowed: (requesterDeviceId, providerId) =>
      hostProviderUse?.listingAllowed(requesterDeviceId, providerId) ?? true,
    providerKeys: () => hostProviderUse?.keys ?? null,
    unattended: !!unattended,
    remoteDesktop: hostRemoteDesktop,
    maintenance,
    remotePluginCalls: () => pluginGateway,
    deviceShare: { services: hostWiringServices, endpointDir: layout.configDir },
    providerDirectory: { services: hostWiringServices, link: () => deviceLink, realm, shareSession: () => sharedModelSource.directorySession },
    modelCatalog: sharedModelSource.modelCatalog,
    ...providerGroupCutover.linkPorts,
    dispatchHistoryQuery: productionOwner?.dispatchHistoryQuery,
    invokeLearn: (channel, args, assertAuthorized) =>
      invokeHostLearnFromDevice(ipcRoute, instanceId, getActiveDataOwnerPushStamp(), channel, args, assertAuthorized),
    companionEntry,
    companionLive: { services: hostWiringServices, entry: companionEntry, pending: interactions.pending },
    groupEntry: (captureAccess, hasViewer) => (groupEntry = createHostGroupEntry({
      uploadGroupAvatar: createGroupAvatarUploader({
        ossBaseUrl: () => chatEndpoints(chatRealm()).ossApiBaseUrl,
        token: () => currentSessionToken,
        outboundFetch: (url, init, check) => hostOutbound.outboundFetch(url, init, check),
      }),
      captureAccess,
      hasViewer,
      hasDesktopViewer: () => nativeEventConnections.size > 0,
      untitledAttachment: () => groupI18n.t('bots.groupChat.files.untitled'),
      translate: key => groupI18n.t(key),
      profileHoldGeneration: inputQueue.profileHoldGeneration,
      profileHeld: inputQueue.isHeldForDesktop,
      endpoint: chatEndpoint,
      token: () => currentSessionToken,
      openSocket: async url => new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 1024 * 1024,
        agent: await createHostWebSocketAgent(url.href) }),
      subscribeAuth: listener => eventHub.subscribe((event: { type?: string }) => {
        if (event.type === 'auth_changed') listener();
      }),
      request(route, signal, ...options) {
        const endpoint = chatEndpoint();
        if (!endpoint) throw new Error('CHAT_ENDPOINT_UNAVAILABLE');
        return chatRequest(endpoint, route, signal, ...options);
      },
      changed: groupId => eventHub.publish({
        type: 'group_resource_changed', groupId, ownerStamp: captureDataOwnerBroadcastScope().ownerStamp,
      }),
      execution: {
        deviceId: () => hostDeviceIdentity.isRemoteIdentityReady() && account.authenticated && !authClosed && agentGraph && runtime.state === 'ready'
          ? currentDeviceId : null,
        companionCanClaim: hostCompanionCanClaim,
        log: error => groupLog.warn('Host group executor unavailable', error),
        bind: bindGroupExecution,
      },
    })),
    companionControl: {
      receiveVersion: () => companionAssembly?.receiveVersion() ?? 0,
      active: access => companionAssembly?.runtime()?.control(access) ?? null,
      holdGeneration: inputQueue.profileHoldGeneration,
      directory: () => readHostCompanionDirectory(serverApi, endpoint),
    },
    groupBotSettings: {
      isBotVisible: isHostBotProfileVisible,
      async list(groupId, assertCurrent) {
        const all = hostGroupBotSettings.list(groupId);
        const visible: Record<string, GroupBotSettingsEntry> = {};
        for (const [botId, entry] of Object.entries(all)) {
          if (await isHostBotProfileVisible(botId)) {
            visible[botId] = entry;
          }
          assertCurrent();
        }
        return visible;
      },
      get: (groupId, botId, assertCurrent) => hostGroupBotSettings.get(groupId, botId, assertCurrent),
      set: (groupId, botId, patch, assertCurrent) => hostGroupBotSettings.set(groupId, botId, patch, assertCurrent),
      resumeGuests: (groupId, botId, assertCurrent) => hostGroupBotSettings.resumeGuests(groupId, botId, assertCurrent),
    },
    sessionHandoff,
    telegram: {
      source: () => telegram?.source() ?? null,
      officialStatus: () => telegram?.officialStatus(),
      listAdoptable: () => telegram?.listAdoptable() ?? Promise.resolve({ bots: [] }),
    },
    discord: () => telegram?.discordRemote() ?? null,
    getOrca: () => orca,
    remoteWorker: request => orca && agentGraph ? createHostRemoteWorker({
      maker: agentGraph.maker,
      input: inputQueue, modelGroups: hostModelGroups.sessionStart, assertProviderExecutionSupported,
      admitLocalRoute: runtimeSelection.admitLocalRoute,
      publish: event => eventHub.publish(event),
    }, request) : null,
    inputDelivery: inputQueue.inputDelivery,
    hasKnownInput: inputQueue.hasKnownInput,
    getWorktreeProvisioning: () => hostWorktreeProvisioning,
    piSubagent: piSubagentControl,
    piKernel: agentGraph ? createHostPiKernelProvider({
      manager: agentGraph.piKernel,
      assertRead: () => { if (!agentGraph) throw new Error('Pi kernel unavailable'); },
      assertWrite: () => { if (!agentGraph) throw new Error('Pi kernel unavailable'); },
    }) : undefined,
    makerMemory: createMakerMemoryRemoteProvider((context, write) => {
      const ownerScope = activeOwnerScopeKey();
      const db = getCurrentDbClientSnapshot();
      const assertCurrent = () => {
        const held = inputQueue.profileHoldReason();
        if (held) throw holdError(held);
        if (write) context.assertWrite?.();
        if (
          isAppSessionBoundaryPending()
          || activeOwnerScopeKey() !== ownerScope
          || db !== getCurrentDbClientSnapshot()
        ) {
          throwIpcError('OWNER_CHANGED', 'Active memory entries account changed');
        }
      };
      assertCurrent();
      return createMakerMemoryEntriesService({
        getManager: () => {
          assertCurrent();
          if (!makerMemory) throwIpcError('MAKER_MEMORY_NOT_READY', 'maker memory not initialized');
          return makerMemory;
        },
        resolveTaskScopeKey: async (workingDir, remoteHostId) => {
          assertCurrent();
          return makerMemory?.memoryScopesFor(await resolveMemoryScopeKey(workingDir, remoteHostId)).project ?? null;
        },
        captureOwner: () => ({ assertCurrent }),
      });
    }),
    profileDir, worktree, version: layout.version,
    mcpApps: pluginGateway ?? undefined,
    usageService: hostUsageService ?? undefined,
    subscriptionAccounts: {
      isPluginEngineRemoteOffered: (providerId, model) => Boolean(
        pluginEngines
        && !pluginEngines.remoteUse.isPluginEngineModelTurnedOff(providerId, model)
        && pluginEngines.remoteUse.isPluginEngineOfferedRemotely(providerId)
        && pluginEngines.remoteModelAccess.allows(providerId, model ?? PLUGIN_ENGINE_DEFAULT_MODEL),
      ),
    },
    composerPlugins: plugins ? { listAvailableGhosts: () => plugins!.listAvailableGhosts() } : undefined,
    pluginList: {
      isBotToolsetAvailable: (input) => isBotToolsetProviderAvailable(currentMcpProviders, input),
    },
    remotePlugins: plugins ? {
      runtime: plugins,
      transfer: chromiumReadiness?.available && pluginChromium.executablePath ? {
        executablePath: pluginChromium.executablePath,
        iceServers: () => resolveDesktopIceServers(() => serverApi(REMOTE_DESKTOP_ICE_CONFIG_PATH, {
          baseUrl: endpoint, timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
          cache: 'no-store', redactErrorDetails: true,
        })),
      } : undefined,
    } : undefined,
    autoTitle: {
      generateTitle: rawRequest => hostAutoTitle.generateTitle(rawRequest),
      regenerateTitle: rawRequest => hostAutoTitle.regenerateTitle(rawRequest),
    },
    releaseAuthCaller: caller => agentAuth?.releaseCaller(caller),
    getWsUrl: () => endpoint.replace(/^https:/, 'wss:') + '/api/device-link/ws',
    getToken: async () => currentSessionToken,
    refreshToken: async () => { await refreshAuthSession(); },
    canRegister: () => hostDeviceIdentity.isRemoteIdentityReady() && account.authenticated && !authClosed && !logoutInFlight,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    agentNet: hostAgentNetPorts(),
    deviceDirectory: () => readDeviceLinkDeviceIds(),
    listAccountDeviceViews: guard => readDeviceLinkDeviceViews(realm, guard),
    sshAccessMachine: nodeSshAccessMachine(),
    webTunnelMachine: nodeWebTunnelMachine(),
    officialDeviceLinkFetch: (route, opts) => serverApi(route, { ...opts, baseUrl: endpoint, cache: 'no-store', redactErrorDetails: true }),
    invoke: service, subscribe: eventHub.subscribe,
    schedules: withScheduleTemplate(hostScheduler.operations, wiredMaintenance.capture),
    botProfiles: createBotProfilesDeviceLinkBindings({
      botDirectory,
      captureWrite: () => captureHostTaskWriteAdmission(taskWriteAdmission),
      captureHome: async id => (await companionAssembly?.runtime()?.captureHome(id))?.assertCurrent ?? null,
      createPorts: guard => ({
        ...createBotPermissionSync({
          getMakerIfReady: () => agentGraph?.maker ?? null,
          broadcastSessionPatched: (sessionId, patch) => eventHub.publish({ type: 'session_changed', sessionId, patch }),
        }, { guard }),
        userDataDir: ownerScopedUserDataPath(),
        readPrimaryRoute: config => botModelChainStore.readEffectiveBotPrimaryRoute(config),
        onCreated: id => sessionDraftPorts.emitSessionCreated(id),
      }),
      isTurnRunning: inputQueue.isTurnRunning,
    }),
    inboxCompletion: {
      patch: (id, patch, assertCommit, onWriteDispatched, options) => serverDeps.updateSession(id, patch, options, assertCommit, onWriteDispatched),
      waitForError: (sid, cid) => inputQueue.whenTurnErrorPersisted(sid, cid),
    },
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    readMachineStatus: () => readHostMachineStatus(() =>
      agentGraph?.maker.listActiveSessions().filter(session => session.isTurnRunning()).length ?? 0),
    hasPendingQueuedWork: id => inputQueue.hasPendingQueuedWork(id),
    hasQueuedItems: id => inputQueue.hasQueuedItems(id),
    readSessionActivityMeta: readHostSessionActivityMeta,
    getHistoryToolName: (id, toolUseId) => inputQueue.getHistoryToolName(id, toolUseId),
    isBusyForProjectArchive: isHostTaskBusyForArchive,
    sessionInTurn: (id, options) => inputQueue.isTurnRecovering(id) || (
      !(options?.excludeSettling && inputQueue.isTurnSettling(id))
      && (inputQueue.isTurnRunning(id) || agentGraph?.maker.getSession(id)?.isTurnRunning() === true)
    ),
    hasPendingInteraction: hostHasPendingInteraction,
    deleteMessage: (sid, cid, access) => messageTurn.erase(sid, cid, undefined, access),
    atContext: check => assembleAtContext(hostAssemblyContext, undefined, check),
    abortRuntimeSession: (id, assertAuthority) => inputQueue.abortSession(id, assertAuthority),
    closeRuntimeSession: (id, rawOpts) => hostSessionStop.close(id, rawOpts),
    onProjectTaskStatus: (sessionId, patch) => {
      eventHub.publish({ type: 'session_changed', sessionId, status: patch.status, patch });
    },
    preparePiSkillRuntime: (id, workingDir, route) => {
      const assertPreparationCurrent = inputQueue.capturePiSkillPreparation(id);
      return inputQueue.preparePiSkillRuntime(id, workingDir, {
        assertPreparationCurrent,
        ...(route ? { applyPendingOwnerSelection: true, expectedPiModel: route.model, nextInputChars: route.nextInputChars } : {}),
      });
    },
    profileHold: inputQueue.profileHoldReason,
    businessWriteHold: hostWriteRefusal,
    isSessionClaimed: async sessionId => {
      if (agentGraph?.maker.getSession(sessionId)) return true;
      const [row] = await getDbClient().drizzle.select({ id: sessionTable.id })
        .from(sessionTable).where(eq(sessionTable.id, sessionId)).limit(1);
      return !!row;
    },
    createRuntimeSession: async (input, check) => {
      if (!companionAssembly?.runtime()) await hostProviderUse?.refreshBeforeTask();
      return createHostRuntimeSession(runtimeCreatePorts(), input, { assertCurrent: check }, true);
    },
    send: (sessionId, message, createOpts, sendOpts) => inputQueue.send(sessionId, message, createOpts, sendOpts),
    withInputAttempt: maintenance.withInputAttempt,
    captureNewInput: maintenance.captureAdmission,
    assertRemoteInputControlBoundary: (sessionId, opts) => inputQueue.assertRemoteInputControlBoundary(sessionId, opts),
    applySessionModelPreference,
    setExtraDirs: setLegacySessionExtraDirs,
    publish: event => eventHub.publish(event),
    availabilityPolicy: availabilityPolicy ?? undefined,
    disableShareAvailability,
    disableAgentNetPool: hostAvailabilityRevocation?.disableAgentNetPool,
    assertAvailabilityWritable: assertHostIpcWritable,
    remoteAgentPluginEngines: {
      getMaker: () => agentGraph?.maker ?? null,
      supportsHostToolsOnly: providerId => pluginEngines?.remoteUse.supportsPluginEngineHostToolsOnly(providerId) === true,
      isOffered: (providerId, model) => Boolean(
        pluginEngines
        && !pluginEngines.remoteUse.isPluginEngineModelTurnedOff(providerId, model)
        && pluginEngines.remoteUse.isPluginEngineOfferedRemotely(providerId)
        && (model === undefined || pluginEngines.remoteModelAccess.allows(providerId, model)),
      ),
      checkHostedReserve: input => remoteAgentBuiltinHosting.checkHostedReserve(input),
      onAccessChanged: listener => pluginEngines?.onAccessChanged(listener) ?? (() => {}),
      managedSkills: async () => (await plugins?.listManagedSkills() ?? []).flatMap(skill =>
        skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []),
    },
    remoteAgentBuiltinHosting,
  }));
  hostRemoteAttachments.observeAccessChanges([
    deviceLink.settings.onDeviceLinkSettingChanged,
    deviceLink.relay.onChanged,
  ]);
  maintenanceLifecycle.registerDeviceLink(deviceLink, getActiveDataOwnerPushStamp());
  cloudGuestBinding?.check();
  unsubscribeCompanionAuth = subscribeHostCompanionAuth(eventHub, refreshCompanionAndDirectory);
  refreshCompanionRuntime?.();
  startupResume.start();
  hostAvailabilityRevocation?.attachDeviceLink(deviceLink);
}

function disableShareAvailability(shareId: string, options?: HostLegacyShareAvailabilityDisableOptions): Promise<void> {
  return createHostLegacyShareAvailabilityDisabler({
    serverApi,
    deviceLinkApiBaseUrl: () => readAuthEndpoints(account.realm === 'cn' ? 'cn' : 'global').deviceLinkApiBaseUrl,
    activeOwnerScopeKey,
    isAppSessionBoundaryPending,
    assertWritable: assertHostIpcWritable,
  })(shareId, options);
}

server.on('error', (error) => {
  console.error(`cindy-host failed to listen: ${error.message}`);
  process.exitCode = 1;
  stop();
});

server.listen(PORT, '127.0.0.1', async () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Host listener address is unavailable');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    if (profileOccupancy.admission || unattended) {
      closeCutoverSocket = await profileOccupancy.listen({ instanceId, baseUrl, pid: process.pid }, apiToken, reason => {
        reportProfileLoss(reason);
        stop();
      });
      if (shuttingDown) { closeCutoverSocket(); return; }
    }
    removeEndpoint = publishHostEndpoint(profileDir, baseUrl, instanceId, process.pid, undefined, await resolveHostMacLoginSession());
  } catch (error) {
    console.error('cindy-host discovery failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    stop();
    return;
  }
  console.log(`cindy-host listening on ${baseUrl}`);
  process.stdout.write(`cindy-host listening on ${baseUrl}\n`);
  let signInLost = false;
  const openSavedAccount = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await proxyWarmup;
    if (shuttingDown) return;
    let owner = process.env.CINDY_HOST_OWNER?.trim() || null;
    const dataDir = resolveHostDataDir();
    if (localModeCutover && localAdmission && hasLocalModeTransition(localAdmission.profile)) await localModeCutover.recover();
    const startLocal = !!localAdmission && readsLocalStartup(dataDir, localAdmission);
    const resolved = await resolveHostStartupOwner({
      ...(startLocal && localAdmission ? { localAdmission } : {}),
      explicitOwner: owner ?? undefined,
      userDataDir: dataDir,
      readAdoptedSessionState: () => readAdoptedSessionState({
        userDataDir: dataDir,
        keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
        log: (level, message, fields) => hostLog[level](message, fields),
      }),
      setAccountRealm: (realm) => { account = { authenticated: false, realm }; },
      resolveAccountUser: (expectedOwner) => resolveAccountUser(expectedOwner),
      scanDesktops: () => createDesktopScanner(dataDir)(),
      configureDirs: () => {
        configureUserDataDir(dataDir);
        configureAppDataDir(resolveHostAppDataDir());
      },
      reconcileOwner: reconcileHostSkillProjectionOwner,
    });
    if (shuttingDown) return;
    if (resolved.mode === 'signed-out') {
      signInLost = true;
      runtime.state = 'uninitialized';
      runtime.unavailable = null;
      warnIfNoAgentBinaries(await (harnessBinaries.readStatus?.() ?? harnessBinaries.status()));
      runtime.detail = resolved.reason;
      return;
    }
    if (resolved.mode === 'blocked') {
      runtime.state = 'blocked';
      runtime.owner = null;
      runtime.storage = 'unopened';
      runtime.coexistence = { state: 'desktop-running', desktops: resolved.desktops };
      runtime.detail = resolved.scanErrorCode
        ? `cannot tell whether a Cindy desktop app uses this profile (${resolved.scanErrorCode}); quit it and start cindy-host again`
        : `${HOST_PROFILE_IN_USE_BY_DESKTOP}: Cindy desktop is using this profile (pid ${resolved.desktops.join(', ')}); quit it and start cindy-host again`;
      throw new HostProfileInUseError(runtime.detail);
    }
    if (accountSwitcher.isBusy() || isAppSessionBoundaryPending()) return;
    owner = resolved.ownerId;
    if (resolved.mode === 'session' && !adoptAccountRead(resolved.user, resolved.realm)) {
      throw new Error('Unable to adopt the signed-in Host account');
    }
    await runEnsureRuntime(owner, { startup: true });
    if (resolved.mode === 'local' || runtime.state !== 'ready') return;
    startDeviceLink();
    void maybeAttachHostRemoteDaemon();
    void orca?.startRemoteWorkers().catch(error =>
      console.warn('[host] Orca remote Worker restore deferred:', error instanceof Error ? error.message : String(error)));
    if (account.authenticated) { scheduleAuthRefresh(); return; }
    const state = await readAdoptedSessionState({
      userDataDir: dataDir,
      keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
      log: (level, message, fields) => hostLog[level](message, fields),
    });
    account = { authenticated: false, realm: state.realm };
    if (state.authenticated) await refreshAuthSession();
  };
  const reportFailedStart = async (error: unknown) => {
    const blocked = runtime.state === 'blocked';
    try { await retireRemoteDaemon('logout'); await disposeOwnerRuntime(); }
    catch (cleanupError) { console.error('cindy-host startup cleanup failed:', cleanupError); }
    finally { commitVolatileAppSession('signed-out', null, !startupRetry.isRunning()); }
    runtime.state = blocked ? 'blocked' : 'error';
    runtime.detail = error instanceof Error ? error.message : String(error);
    const classified = classifyHostStartFailureDetail(error);
    signInLost = !blocked && classified === null;
    runtime.unavailable = classified?.reason ?? null;
    runtime.unavailableMultipleAccounts = classified?.hasMultipleAccounts === true;
    console.error('cindy-host initialization failed:', runtime.detail);
    if (!shuttingDown && runtime.unavailable === 'HOST_SIGN_IN_SERVICE_UNREACHABLE') {
      const temporary = readTemporarySignInFailure(error);
      if (unattended && !temporary?.answered) {
        process.exitCode = 1;
        stop();
      } else retryStartWhenReachable(temporary?.retryAt);
    }
  };
  startSavedAccount = () => {
    startupSettled = signInLost = false;
    startup = openSavedAccount().catch(reportFailedStart).finally(() => {
      startupSettled = true;
      void (signInLost && !isHostProfileHeldSync() ? hostRemoteDesktop?.revoke() : hostRemoteDesktop?.start());
      migrationProgress.finish();
    });
    return startup;
  };
  void ownerBackgroundDrain.track(signal => cleanExpiredSessionImageTransfers(resolveHostDataDir(), { signal }))
    .catch(() => hostLog.warn('Image transfer cleanup deferred'));
  void startSavedAccount();
});

const processPriority = startHostProcessPriority();
const stopMemoryLog = startMemoryLog({
  memoryUsage: () => process.memoryUsage(),
  log: createLogger('memory-usage'),
  intervalMs: 10 * 60_000,
});
let shuttingDown = false;
const hostCompanyTokenReporting = wireHostCompanyTokenReporting({
  profileDir, fetch: hostAuthFetch, projectAuthState, getAccessToken: () => currentSessionToken,
  getRealm: () => account.realm, isAuthClosed: () => authClosed, isShuttingDown: () => shuttingDown,
  isProfileHeld: () => isHostProfileWriteBlocked({
    holdReason: inputQueue.profileHoldReason(),
    coexistenceState: runtime.coexistence?.state,
    monitorActive: coexistenceMonitor !== null,
  }), refreshAuth: refreshAuthSession,
  eventHub, profileHolds, profileWritableListeners, subscribePreference: analyticsPreferenceChanges.subscribe,
});
let linuxInstallWatch: ReturnType<typeof startLinuxInstallWatch> | undefined;
const runDrain = (owner: HostStopOwner): Promise<void> => {
  if (shuttingDown) return Promise.resolve();
  const upgradeBridge = remoteEdgeHandoffAllowed(owner, { authClosed, authenticated: account.authenticated,
    identityReady: hostDeviceIdentity.isRemoteIdentityReady(), boundaryPending: isAppSessionBoundaryPending(),
    ownershipLost: cutoverSignal?.aborted === true }) ? remoteDaemonBridge : null;
  shuttingDown = true;
  startupRetry.stop();
  const remoteDesktopClosed = hostRemoteDesktop?.close(remoteDesktopCloseLimitMsForStop(owner));
  remoteDesktopClosed?.catch(() => {});
  hostGuestAdoption.dispose();
  hostCompanyTokenReporting.dispose();
  cloudGuestCommands.stop();
  linuxInstallWatch?.dispose();
  maintenanceLifecycle.onBoundary();
  stopMemoryLog();
  processPriority.stop();
  authClosed = true;
  loginFlow.dispose();
  hostAssemblyContext.accountRestoredNotice.dispose();
  const waitingForSignIn = Boolean(authRefreshFlight || authRefreshControl.hasActive());
  const pendingAuthRefresh = authRefreshFlight;
  pendingAuthRefresh?.catch(() => undefined);
  endAuthRefreshes(authRefreshGraceMsForStop(owner));
  ownerBackgroundDrain.beginDrain();
  let releaseOwnerBoundary = () => {};
  const shutdownAfterUsage = () => finishHostShutdown(ownerBoundary, server, {
    requestGraceMs: shutdownRequestGraceMsForStop(owner, {
      waitingForSignIn,
      windowsShutdownGraceMs: WINDOWS_SHUTDOWN_REQUEST_GRACE_MS,
    }),
    cutRequestsAfterMs: owner.source === 'sigterm' && process.platform === 'darwin' ? MAC_SHUTDOWN_CUT_REQUESTS_MS : undefined,
    handoff: () => beginHostOwnerHandoff().then(release => { releaseOwnerBoundary = release; }),
    prepare: async errors => {
      if (upgradeBridge && remoteDaemonBridge === upgradeBridge && cutoverSignal?.aborted !== true &&
          edgeRetirement.handoff(upgradeBridge, layout.version, daemonOwner, activeOwner)) {
        remoteDaemonBridge = null;
      } else if ((await retireRemoteDaemon('user'))?.status === 'failed') {
        errors.push(new Error('Remote daemon revocation failed'));
      }
      const settled = await Promise.allSettled([
        startup,
        remoteDesktopClosed,
        waitAuthRefreshFlightForBoundary('shutdown', pendingAuthRefresh ?? authRefreshFlight),
        hostReviewPdf.dispose(),
        builtinDocsProvider?.close(),
      ]);
      errors.push(...settled.filter(result => result.status === 'rejected').map(result => result.reason));
    },
    dispose: async () => {
      if (process.platform !== 'win32') {
        const tracking = trackAgentProcesses();
        await tracking.catch(() => {});
        endAgentProcesses = async () => (await tracking)();
      }
      try { reapCodexToolTreesSync(); }
      catch (error) { console.error('cindy-host codex tool tree reap failed:', error instanceof Error ? error.message : String(error)); }
      const exitWritesFinished = hostExitWrites.close(remoteDesktopCloseLimitMsForStop(owner));
      const errors: unknown[] = [];
      for (const close of [disposeOwnerRuntime, providerGroupCutover.close, exitWritesFinished]) {
        try { await close(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Host runtime cleanup failed');
    },
    stopProxy: async () => {
      try { await profileOccupancy.drainClients(stopHostSystemProxySettings); } finally { await sealLogsForExit(); }
    },
    closeResources() {
      commitVolatileAppSession('signed-out', null, true);
      releaseMaintenanceOwner();
      releaseMaintenanceHold();
      void selfHostedRelayOwner.dispose();
      maintenanceLifecycle.dispose();
      hostRegionalIm.disposeListeners();
      sessionControlAdmission?.dispose();
      stopComposerDraftPush();
      releaseOwnerBoundary();
      hostModelGroups.dispose();
      hostBotGroupOutbox.dispose();
      workdirProbeHostClient.dispose();
      authRefreshControl.dispose();
      runtimeLease?.release();
    },
    releaseService: cutoverSignal ? () => {} : releaseService,
  });
  return (async () => {
    await Promise.all([plugins?.flushPluginCalls().catch(() => undefined), hostRemoteDesktop?.unlockEnded()]);
    return shutdownAfterUsage();
  })();
};
const hostStop = wireHostWindowsShutdown({
  target: process,
  ownership: cutoverSignal,
  directoryPinBinary: layout.directoryPinBinary,
  profileOccupancy,
  removeEndpoint: () => { removeEndpoint?.(); },
  releaseService,
  runDrain,
  onAfterClose: async () => {
    await linuxInstallWatch?.cleanupAutostartIfUninstalled();
    hostExitWrites.endProcessIfLeftOpen();
  },
});
const stop = hostStop.stop;
if (!shuttingDown) {
  linuxInstallWatch = startLinuxInstallWatch({
    packaged: layout.packaged, managed: managedPhase === 'start', scriptPath: process.argv[1],
    hasDesktopClient: () => server.hasNativeClient(), onUninstall: stop, log: hostLog,
  });
}
}
