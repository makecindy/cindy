import { captureTaskCopyReceiver } from './assembly/task-copy-receiver.js';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { SETUP_SNAPSHOT_CHANNEL, SETUP_TRANSFER_CHANNEL, COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_FLUSH_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION, COMPANION_CLOUD_TARGETS_CHANNEL, CREATE_SESSION_AND_ENQUEUE_CHANNEL, companionCloudCapsVersion, companionCloudReceiveVersion, isInFlightDeviceLinkError, parseCompanionCloudRemoteActionResult, parseCompanionCloudRemoteTargets } from '@cindy/device-link';
import {
  createDispatchBackedSessionCreateAndEnqueuePorts,
  runSessionCreateAndEnqueue,
} from '../../desktop/src/main/maker-ipc/sessionCreateAndEnqueueCore.js';
import { deleteUnsentSessionRow } from '../../desktop/src/main/localDb/provisionalSessions.js';
import { createMainI18n } from '../../desktop/src/main/i18n.js';
import { companionFailureCode, registerCompanionCloudControl, type CompanionCloudControl } from '../../desktop/src/main/companion-cloud/control.js';
import type { CompanionSwitchOptions } from '../../desktop/src/shared/companionCloud.js';
import type { HostOrca } from './agent/orca.js';
import { completeHostInboxSession, type HostInboxCompletionPorts } from './agent/inbox-completion.js';
import { resolveInboxCompletionIntent } from '../../desktop/src/main/localDb/completeSessionsCore.js';
import { controllerHasTopic, getControllersForTopic } from '../../desktop/src/main/device-link/subscriptions.js';
import type { AccountDeviceDirectory, DeviceDirectoryReadGuard } from './server-api.js';
import { randomUUID } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { holdError, requestHold, runHostRequest, type ProfileHold } from './agent/profile-hold.js';
import { requestPluginOauth, invalidatePluginOauth, supportsRemotePluginOauth } from '../../desktop/src/main/plugin-oauth/runtime.js';
import WebSocket from 'ws';
import { AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL } from '../../desktop/src/shared/agentIsland.js';
import {
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_HISTORY_MESSAGES_CHANNEL, DL_HISTORY_QUERY_CHANNEL, DL_SESSION_HANDOFF_CHANNEL, MACHINE_STATUS_CHANNEL,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, ORCA_REMOTE_WORKER_CAPS_CHANNEL, ORCA_WORKER_PERMISSION_PREFERENCE, ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET, ORCA_MEMBER_WRITE_V1, isOrcaMemberWrite,
  ORCA_EXECUTION_DEVICES_CHANNEL, ORCA_REMOTE_WORKER_MODELS_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_RELEASE_CHANNEL, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  WOL_WAKE_CHANNEL,
  readWolPeerLinkIdentity,
  readInputDeliveryClientIds,
  type InputDeliveryProjection,
  REMOTE_AGENT_CHANNEL, REMOTE_AGENT_PLUGIN_ENGINE_KIND, SESSION_ACTIVITY_CHANNEL, SESSION_DELETE_STATUS_CHANNEL, TASK_ACTIVITY_SNAPSHOT,
  COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_GET_CHANNEL, COMPOSER_DRAFT_LIST_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL,
  projectComposerDraftChangedEventForRemote, projectComposerDraftGetResultForRemote, projectComposerDraftListResultForRemote, projectComposerDraftMutateResultForRemote,
  type ComposerDraftChangedEvent,
  MODEL_FAVORITES_CHANGED,
  PLUGIN_COLLECTION, PLUGIN_ENGINES_CHANGED_CHANNEL, REMOTE_RESOURCE_CHANGED_CHANNEL,
  DeviceLinkClient, DeviceLinkError, RoutedDeviceLinkClient, isProviderSharePeer, isScopedPeer, isSharedTaskPeer, resolveRemoteInvokeTimeoutMs, SSH_ACCESS_ANNOUNCE_CHANNEL,
  PLUGIN_SYNC_CHANNEL,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL, REMOTE_PLUGIN_CATALOG_CHANNEL, REMOTE_PLUGIN_RECEIPT_CHANNEL,
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, PROVIDER_SHARE_RELAY_CAPABILITY, parseProviderSharePeer,
  type DeviceInfo, type DeviceLinkClientOptions, type DeviceLinkConnectionIssue, type DeviceLinkPeerRouteStateChanged, type DeviceView, type InvokePayload, type InvokeResultPayload, type LinkAcceptPayload, type LinkClosePayload, type LinkOpenPayload, type MachineStatus, type PresenceSnapshot,
  REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL,
  SHARED_TASK_CAPABILITY, SHARED_TASK_HOST_CHANNEL,
  parseRemoteResourceManifestRequest, parseRemoteCollectionListRequest, parseRemoteResourceGetRequest, parseRemoteActionInvokeRequest,
  botGroupViewTopic,
} from '@cindy/device-link';
import type { Maker } from '@cindy/maker-core';
import { createRemoteAgentHost, type RemoteAgentHost, type RemoteAgentHostDeps } from '../../desktop/src/main/remote-agent/host/runHost.js';
import { readRemoteAgentLimitsState } from '../../desktop/src/main/remote-agent/host/limitsStore.js';
import {
  createRemotePluginCallService,
  type RemotePluginCallService,
  type RemotePluginCallServiceDeps,
} from '../../desktop/src/main/device-link/remotePluginCallService.js';
import { hostedStartOptions } from '../../desktop/src/main/remote-agent/host/hostedStartOptions.js';
import type { HostBuiltinRemoteHosting } from './agent/remote-agent-builtin-hosting.js';
import type { HostRuntimeSessionCreateOutcome } from './agent/create-runtime-session.js';
import type { SshAccessTarget } from '../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import type { SshTunnelTarget } from '../../desktop/src/main/ssh-access/sshTunnelTarget.js';
import type { WebTunnelTarget } from '../../desktop/src/main/loopback-tunnel/webTunnelTarget.js';
import { createHostWebTunnelTarget, type HostWebTunnelMachine } from './web-tunnel.js';
import { localSshAccess, sshSettingsPublisher } from './agent/wave4/sshAccessCore.js';
import { createHostSshAccessTarget, createHostSshTunnelTarget, runSshAccessCommand, type HostSshAccessMachine } from './ssh-access.js';
import { attachHostPluginSyncLink, type HostPluginSyncLinkHandle } from './plugins/pluginDeviceSyncAssembly.js';
import { captureDeviceShareRecovery, type DeviceShareServices } from './assembly/device-share.js';
import { createDeviceShareGuest } from './agent/wave4/deviceShareGuestCore.js';
import { createDeviceShareOwner } from './agent/wave4/deviceShareOwnerCore.js';
import { agentNetNodeSharingView, createAgentNetNode, type AgentNetNodePorts } from '../../desktop/src/main/device-link/agentNetNode.js';
import { rejoinRemovedDevice } from '../../desktop/src/main/device-link/deviceRejoin.js';
import { AgentNetSessionLinks, RETURN_TRAFFIC_LOG_SCOPE, agentNetSessionLane, outboundOnSession, routeSessionPeers, type PeerLinks } from '@cindy/agent-net';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import {
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import {
  cancelProjectImport,
  dismissProjectImport,
  listProjectImports,
} from '../../desktop/src/main/projectImportCore.js';
import type { TaskTagRequest } from '@cindy/maker-shared';
import { BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND, BOT_GROUP_READ_ONLY_PRIMITIVE } from '@cindy/maker-shared/botGroupChat';
import { MAKER_MEMORY_REMOTE_ACTION } from '@cindy/maker-shared/maker-memory-remote';
import { createInboundDispatch, type InboundDispatchPorts } from '../../desktop/src/main/device-link/dispatch.js';
import type { createScheduleOperations } from '../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { registerDeviceFileBrowser } from './assembly/device-file-browser.js';
import { registerDeviceGitReview } from './assembly/device-git-review.js';
import { assembleDeviceMedia } from './assembly/device-media.js';
import { registerDeviceSessionControls } from './assembly/device-session-controls.js';
import { liveDevicePublication } from './assembly/wave4-contribution-live.js';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { RemoteResourceRegistry, RemoteResourceRegistryError, type RemoteResourceProvider } from '../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { toLegacyUsdModelPricing } from '../../desktop/src/main/maker-ipc/usageHandlers.js';
import { captureMemberWrite, settlePublishedMemberPolicy } from '../../desktop/src/main/device-link/memberWriteFence.js';
import { createDeviceLinkSettingsStore } from '../../desktop/src/main/device-link/settings-store.js';
import { createDesktopOwnedSettings, refuseDesktopOwnedSetting, type HostDeviceLinkSettingsAuthority } from './device-link/desktop-owned-settings.ts';
import { guardHostSettingWrites, type SettingsOwnership } from './device-link/settingsOwnershipCore.ts';
import {
  createAcceptedLinks, createGuardedReadFlights, guardedReadFlightPartition, sameAccountReadFlightKey, type GuardedDeviceRead,
} from './device-link/guarded-read.ts';
import {
  adaptReceivedPeerCatalog,
  captureHostShareRevocation,
  createReceivedCatalogInboundHandler,
  createReceivedCatalogOutboundInvoker,
  type ReceivedCatalogInboundCallback,
  type ReceivedCatalogOutboundOptions,
  type ReceivedShareReadKind,
} from './device-link/receivedCatalogTransportCore.ts';
import { companionImportResource } from './assembly/companion-imports.js';
import { assembleCompanionLiveReader, type CompanionLiveMount } from './assembly/companion-live.js';
import { catalogSendGuard } from './device-link/receivedCatalogDeliveryCore.js';
import { createSharePeerPushRouter, type SharePeerPushSource } from './device-link/sharePeerPushCore.ts';
import { createSharePeerOpenFlights } from './device-link/sharePeerOpenFlightCore.ts';
import { createShareLinks, type ShareGuestOutboundLinkPorts } from './device-link/shareGuestOutboundLinkCore.ts';
import {
  attachReceivedCatalogTransport,
  type ProviderDirectoryServices,
  type ReceivedShareHostSession,
} from './assembly/wiring/provider-directory.js';
import type { CatalogInvoke } from '../../desktop/src/main/device-link/providerShareCommandsCore.js';
import { providerCatalogLinkOpen, type PeerCatalog } from '../../desktop/src/main/device-link/providerShareGuestCore.js';
import {
  DeviceLinkRevocationError, deviceLinkRevocationKey, recordAuthenticatedSharePeerClose, shareHostRevocationTarget,
  type DeviceLinkCloseEpochs, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture, type DeviceLinkRevocationEvidence,
} from '@cindy/maker-shared/device-link-revocation';
import {
  createWolService,
  isWolProfileProxyAuthorizedForAccount,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
} from '../../desktop/src/main/device-link/wolServiceCore.js';
import { createRemoteControlAccess } from '../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createOrcaCatalogAuthority } from '../../desktop/src/main/device-link/orcaCatalogAuthority.js';
import { createAvailabilityPolicy } from '../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import * as botBoundary from '../../desktop/src/main/device-link/remoteBotSessionBoundary.js';
import * as sharedTasks from '../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { admitSharedTaskFsWatchTopics } from '../../desktop/src/main/device-link/sharedTaskFileAccess.js';
import { workerChangeOwner } from './agent/orcaWorkerIndex.js';
import * as broadcastTap from '../../desktop/src/main/device-link/broadcast-tap.js';
import { isExecutionDeviceCandidate } from '../../desktop/src/main/maker-ipc/orcaRemoteWorkers.js';
import {
  registerHostUsageAndPluginChannels,
  type HostComposerPluginsPorts,
  type HostModelCatalogPorts,
  type HostModelFavoritesPorts,
  type HostPluginListPorts,
  type HostSubscriptionAccountsPorts,
  type HostUsagePorts,
} from './device-link-usage-plugins.js';
import type { HostUsageService } from './agent/usage-service.js';
import { PROJECT_ARCHIVE_CHANNEL } from '../../desktop/src/shared/projectArchive.js';
import { runProjectArchive } from '../../desktop/src/main/localDb/projectArchive.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { readMessagesAround } from '../../desktop/src/main/localDb/messagesAroundRead.js';
import { parseNavIndexPageOptions, readSessionNavIndex } from '../../desktop/src/main/localDb/messageNavIndex.js';
import { readBotDirectMessageThread, requireBotDirectMessageThreadArgs } from '../../desktop/src/main/maker-ipc/botDirectMessageThreadRead.js';
import { attachRemoteWorkerModelIdentities } from '../../desktop/src/main/localDb/orcaTeamStore.js';
import { readRemoteSessionDeletionStatus } from '../../desktop/src/main/localDb/remoteSessionDeletionStatus.js';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { TASK_TAG_CHANNEL } from '../../desktop/src/main/localDb/ipc/taskTagService.js';
import { createDeviceHistoryQuery, type DispatchHistoryQuery } from './agent/deviceHistoryQuery.js';
import { createRemoteHistoryHandler } from '../../desktop/src/main/localDb/ipc/history.js';
import { listPluginSessionStatuses } from '../../desktop/src/main/maker-ipc/pluginObserveTasks.js';
import { parseSessionStatusIds, SESSION_STATUS_PROJECTION } from '../../desktop/src/shared/pluginObserve.js';
import { listBotDelegationHistory } from '../../desktop/src/main/maker-ipc/botDelegationHistory.js';
import { projectRemoteBotDelegations } from '../../desktop/src/main/maker-ipc/remoteBotDelegations.js';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { createInteractionProjection, projectInteractionDismissedForRemote } from '../../desktop/src/main/cindy-brain/interactionProjection.js';
import { isValidGhostGrantConfirmDecision } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { RECOVERY_CHECKPOINT_MARKER } from '../../desktop/src/main/maker-ipc/recoveryMarker.js';
import { checkRemoteWorkingDir, remoteWorkingDirRejectionToIpcError } from '../../desktop/src/main/device-link/remote-workdir-guard.js';
import { desktopTransferCodec } from '../../desktop/src/main/device-link/transferCodec.js';
import { clearControllerPlatforms, clearControllerPlatformsExcept, getControllerApp, isDesktopPlatform, setControllerPlatform, supportsRemoteGhostGrantPlatform } from '../../desktop/src/main/device-link/controllerPlatform.js';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import { createHostWebSocketAgent } from './outbound.mjs';
import { MESSAGE_METADATA_REFRESH } from './events.mjs';
import { createDnsFallbackLookup } from '../../desktop/src/main/device-link/dnsFallbackLookup.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.js';
import { MCP_APPS_INVOKE } from '../../desktop/src/shared/mcpApps.js';
import { readAgentSparseProfiles } from '../../desktop/src/main/worktree/agentSparseProfiles.js';
import { readMobileWorktreeBranches } from '../../desktop/src/main/device-link/mobileWorktreeBranches.js';
import { createSharedTaskContextUsageGuard } from '../../desktop/src/main/maker-ipc/sharedTaskContextUsage.js';
import { readRemoteTitle } from '../../desktop/src/main/localDb/remoteTitleCore.ts';
import { deviceLinkInvokeControllerSupports, getDeviceLinkInvokeContext, isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin, readDeviceLinkInvokeSourceDevice, runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import { explicitPorts } from './agent/explicit-ports.js';
import { listDir, mkdirP, statPath } from '../../desktop/src/main/fsBrowse/core.js';
import { requireObject, requireString } from '../../desktop/src/main/utils/ipcValidate.js';
import { createHostSessionActivityTracker, noteHostSessionActivity } from './agent/session-status-activity.js';
import { getHostNewMakerDefaults, getHostNewMakerDefaultsByVendor } from './agent/remote-draft-preferences.js';
import { applyHostNewMakerDraftPref, applyHostNewMakerWorktreePref } from './agent/remote-draft-preferences.js';
import {
  clearHostComposerDraftForLifecycle,
  getHostComposerDraft,
  listHostComposerDrafts,
  mutateHostComposerDraft,
} from './agent/composer-drafts.js';
import { getNewMakerWorktreeBranchPreference, applyNewMakerWorktreeBranchPreference } from './agent/worktree-branch-preferences.js';
import { captureHostTaskWriteAdmission } from './agent/provisional-session-commit.js';
import { readGitSafetySettingsState } from '../../desktop/src/main/maker-host/git-safety-settings-store.js';
import { stampDirectSendSourceDevice } from '../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import type { MainOwnedInputBoundaryStamp } from '../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import { registerMakerSessionSendHandler } from '../../desktop/src/main/maker-ipc/sessionSendHandler.js';
import { registerStopAgentTaskHandler, type StopAgentTaskHandlerDeps } from '../../desktop/src/main/maker-ipc/stopAgentTaskHandler.js';
import type { createPiSubagentControl } from '../../desktop/src/main/maker-ipc/piSubagentControlCore.js';
import { captureHostWorktreeWrite, type HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { registerNewMakerWorktreeBranchPreferenceHandler } from '../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import { registerPrecreatedWorktreeDiscardHandler } from '../../desktop/src/main/maker-ipc/precreatedWorktreeDiscardHandler.js';
import type { IpcHandlerRegistry } from '../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { registerSessionHandoffHandlers } from '../../desktop/src/main/maker-ipc/sessionHandoffCore.js';
import { movedTaskRejection } from '../../desktop/src/main/task-migration/moveFence.js';
import { verifyTaskActionReceiptRemotely } from '../../desktop/src/main/maker-ipc/remoteTaskActionReceipt.js';
import { createRemoteWorkerModelsHandler, type OrcaRemoteWorkerHost, type OrcaRemoteWorkerHostDeps } from '../../desktop/src/main/maker-ipc/orcaRemoteWorkerHost.js';
import type { HostRemoteWorkerRequest } from './agent/orca-remote-worker.js';
import { DEVICE_LINK_PUSH, type DeviceLinkDeviceView } from '../../desktop/src/shared/deviceLinkIpc.js';
import { assertBackgroundLinkAccepted, linkOpenCapabilities } from '../../desktop/src/main/device-link/backgroundLink.js';
import type { CreateWorktreeReq } from '../../desktop/src/main/worktree/types.js';
import { detectCwdReply } from '../../desktop/src/main/worktree/checkoutAdviceCore.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import type { HostSessionAbort } from './agent/session-stop.js';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { MaintenanceDrain } from './maintenance-drain.js';
import { captureReplyIdentity } from './assembly/reply-scope.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
import { createHostRemotePluginManagement } from './plugins/remote-management.js';
import { createRemotePluginDirectTargetTracker } from './plugins/remotePluginUiCore.js';
import type { createHostPluginRuntime } from './plugins/runtime.js';
import { createHostPackageFilePeer } from './plugins/package-file-peer.js';
import { createTelegramRemoteControl, type TelegramRemoteSource } from '../../desktop/src/main/device-link/telegramRemoteControl.js';
import { createTeammatesCollection } from '../../desktop/src/main/localDb/ipc/botRemoteManagementCore.js';
import { createBotRemoteSettingsHost } from '../../desktop/src/main/localDb/ipc/botRemoteSettingsHost.js';
import { createBotGroupSettingsOps, createBotImDiscoveryOps, type BotGroupSettingsOpsDeps } from '../../desktop/src/main/localDb/ipc/botRemoteSettingsOps.js';
import { BOT_SETTINGS_ACTION_ID } from '../../desktop/src/shared/botRemoteSettings.js';
import type { BotSettingsOpHandler } from '../../desktop/src/main/localDb/ipc/botRemoteSettingsHost.js';
import type { createHostDiscord } from './discord.js';
import type { BotImAdoptablePersonalBotsPayload } from '../../desktop/src/shared/botImConnection.js';
import { readHostDeviceInfo, readHostDeviceName as deviceName } from './platform/machine-status.js';
import {
  DEVICE_REMOTE_SETTINGS_VERSION,
  PEER_APP_UPDATE_VERSION,
  normalizeAgentNetReportedName,
  parseDeviceRemoteSettingsRequest,
  parsePeerAppUpdateRequest,
} from '@cindy/device-link';
import { createStorageUsageChannel } from '../../desktop/src/main/instance-runtime/storageUsageChannel.js';
import { createModelGroupsChannel } from '../../desktop/src/main/instance-runtime/modelGroupsChannel.js';
import { createDeviceLinkWorkerCollaboration } from './agent/wave4/workerCollaborationCore.js';
import {
  createTaskMigrationInboundHandler,
  createTaskMigrationOutboundInvoker,
  type InvokeTaskMigration,
  type TaskMigrationInboundAdmission,
  type TaskMigrationInboundHandler,
  type TaskMigrationOutboundOptions,
  type TaskMigrationTimeoutResolver,
} from './device-link/taskCopyTransportCore.ts';
import {
  TaskCopyPeerDiscardError,
  TaskCopyPeerUploadError,
  createHostTaskCopyPeerAttachmentTransport,
  selectTaskCopyFilePeerRequest,
  type TaskCopyPeerAttachmentPolicySnapshot,
  type TaskCopyPeerDiscardReceipt,
  type TaskMigrationDiscardOptions,
  type TaskMigrationUploadOptions,
} from './device-link/taskCopyPeerAttachmentCore.ts';

export {
  TaskCopyPeerDiscardError,
  TaskCopyPeerUploadError,
};
export type {
  InvokeTaskMigration,
  TaskCopyPeerAttachmentPolicySnapshot,
  TaskCopyPeerDiscardReceipt,
  TaskMigrationDiscardOptions,
  TaskMigrationInboundAdmission,
  TaskMigrationInboundHandler,
  TaskMigrationOutboundOptions,
  TaskMigrationTimeoutResolver,
  TaskMigrationUploadOptions,
};

export const HOST_DISPATCH_PORTS_WHILE_HELD = Object.freeze({
  captureMemberNotification: 'unbound',
  captureMemberAccess: 'service-gate',
  sameAccountCapabilities: 'read',
  allowBotGroupViewTopics: 'read',
  supportsOwnedWorkerWorktree: 'refused-at-entry',
  readUsageWidgetSnapshot: 'unbound',
  configureStandbyGuestCleanup: 'unbound',
  prepareShareAvailability: 'unbound',
  readZhipuCodingPlanAccountUsage: 'unbound',
  isRemoteProviderInvocationAllowed: 'unbound',
  mobileBoundByok: 'unbound',
  readKimiCodingAccountUsage: 'unbound',
  readOpenCodeGoAccountUsage: 'unbound',
  executeTaskTags: 'service-gate',
  TASK_TAG_CHANNEL: 'read',
  requestFilePeer: 'refused-at-entry',
  stopFilePeers: 'read',
  requestTaskMigration: 'service-gate',
  delegatedProviderShareGuestAccess: 'unbound',
  locallyProvenProviderShareDelegation: 'unbound',
  delegatedProviderShareLeases: 'unbound',
  invalidateProviderShareDelegation: 'unbound',
  app: 'read',
  remoteDesktop: 'read',
  requestRemoteDesktop: 'refused-at-entry',
  requestAiVirtualDisplay: 'unbound',
  remoteCredentialHost: 'unbound',
  readDeviceLinkSettings: 'read',
  noteControllerAccessAllowed: 'read',
  noteControllerAccessDenied: 'read',
  syncRemoteControlAccessGeneration: 'read',
  requestPluginOauth: 'refused-at-entry',
  invalidatePluginOauth: 'read',
  captureMessageDeleteAccess: 'service-gate',
  dispatchLocalInvoke: 'service-gate',
  receivedCatalogGuard: 'service-gate',
  companionLiveGuard: 'service-gate',
  hasLocalChannel: 'read',
  assertRemoteBotInvocationAllowed: 'read',
  projectRemoteSessionResult: 'read',
  projectRemoteBotPush: 'read',
  hasRemoteBotSessionLookup: 'read',
  setRemoteBotSessionLookup: 'read',
  captureSharedTaskPeer: 'read',
  captureSharedTaskPush: 'read',
  assertSharedTaskInvoke: 'read',
  sharedTaskMetadataTopic: 'read',
  sharedTaskAccessFailure: 'read',
  fetchLocalMediaToOss: 'read',
  MAX_SHARED_TASK_TOPICS: 'read',
  refreshSharedTaskPeer: 'read',
  releaseSharedTaskWatchesOnWorkdirChange: 'read',
  admitSharedTaskFsWatchTopics: 'read',
  transcribeRemoteVoiceInput: 'unbound',
  readTelegramRemoteStatus: 'read',
  setTelegramRemoteOnline: 'refused-at-entry',
  adviseAndRecordVoiceInputDictionaryLearning: 'unbound',
  buildMobileDictionarySnapshot: 'unbound',
  mutateMobileDictionary: 'unbound',
  setBroadcastTapListener: 'read',
  broadcastTap: 'read',
  RECOVERY_CHECKPOINT_MARKER: 'read',
  sanitizeBotAuthorizationMetaForRemote: 'read',
  projectInteractionDismissedForRemote: 'read',
  projectInteractionRequestForRemote: 'read',
  remoteWorkingDirRejectionToIpcError: 'read',
  sshAccessTarget: 'refused-at-entry',
  sshTunnel: 'refused-at-entry',
  webTunnel: 'refused-at-entry',
  remoteVoiceCall: 'unbound',
  remoteTerminal: 'unbound',
  sharedGuestPluginEngineDisplay: 'unbound',
} as const satisfies Record<keyof InboundDispatchPorts, 'read' | 'service-gate' | 'refused-at-entry' | 'unbound'>);
type UnboundDispatchPort = { [K in keyof typeof HOST_DISPATCH_PORTS_WHILE_HELD]:
  (typeof HOST_DISPATCH_PORTS_WHILE_HELD)[K] extends 'unbound' ? K : never }[keyof typeof HOST_DISPATCH_PORTS_WHILE_HELD];

function assertDispatchPortsClassified(ports: object): void {
  const kinds: Record<string, string> = HOST_DISPATCH_PORTS_WHILE_HELD;
  const wrong = Object.entries(ports).filter(([name, value]) => !Object.hasOwn(kinds, name)
    || (kinds[name] === 'unbound') !== (value === undefined)).map(([name]) => name);
  if (wrong.length) throw new Error(`Host dispatch ports without a matching hold class: ${wrong.join(', ')}`);
}
import { normalizeDeviceLinkSetModelWireArgs } from '../../desktop/src/main/maker-ipc/setModelWireArgs.js';
import { createHostShareRevocation } from './device-link/hostShareRevocationCore.js';
import type { HostRemoteDesktop } from './device-link/remoteDesktopCore.js';
import { assertCreateRemoteTargetSupported } from './agent/remoteTargetCore.js';

type ServiceResult = { status: number; body: any };
const TRANSPORT_STATEMENT_WAIT_MS = 2_000;
export interface HostDeviceLinkPorts {
  deviceShare?: { services: DeviceShareServices; endpointDir: string };
  unattended?: boolean;
  remoteDesktop?: Pick<HostRemoteDesktop, 'bind' | 'claimsConnection' | 'mayConnect' | 'request' | 'settingsChanged' | 'signalingLost' | 'stop'>;
  sharePeerPush?: () => SharePeerPushSource | null | undefined;
  providerDirectory?: {
    services: ProviderDirectoryServices;
    link: Parameters<typeof attachReceivedCatalogTransport>[1];
    peerSocket?: DeviceLinkClientOptions['createWebSocket'];
    realm: 'cn' | 'global';
    shareSession?: () => ReceivedShareHostSession | null | undefined;
  };
  dispatchHistoryQuery?: DispatchHistoryQuery;
  settingsAuthority?: HostDeviceLinkSettingsAuthority;
  revocationEvidence?(): DeviceLinkRevocationEvidence | undefined;
  desktopSettings?(store: ReturnType<typeof createDeviceLinkSettingsStore>, closeEpochs: () => DeviceLinkCloseEpochs): {
    store: ReturnType<typeof createDeviceLinkSettingsStore>;
    settings: Pick<ReturnType<typeof createDesktopOwnedSettings>, 'capture' | 'assertCurrent'>;
    ownership?: Pick<SettingsOwnership, 'state' | 'assertHostWritable' | 'hostWrite'>;
  };
  receivedShareHost?(shareId: string): string | null;
  getOrca?(): HostOrca | null;
  remoteWorker?(request: HostRemoteWorkerRequest): OrcaRemoteWorkerHost | null;
  inputDelivery?(id: string, clientIds?: string[], supportsUnsentInputs?: boolean): Promise<InputDeliveryProjection | undefined>;
  hasKnownInput?(id: string, clientId: string): Promise<boolean>;
  profileDir: string;
  piSubagent: ReturnType<typeof createPiSubagentControl> & Pick<StopAgentTaskHandlerDeps, 'getLiveSession'>;
  worktree: HostWorktreeLifecycle;
  getWorktreeProvisioning?: () => Pick<
    import('../../desktop/src/main/worktree/handoffProvisioning.js').HandoffProvisioningService,
    'beginProvisioning' | 'getSnapshot' | 'enforceLockIfBlocked' | 'reconcileForCurrentOwner' | 'retryProvisioning'
  > | null;
  version: string;
  getWsUrl(): string;
  getToken(): Promise<string | null>;
  canRegister(): boolean;
  getRemoteControlAccount?: () => string | null | false;
  telegram?: {
    source(): TelegramRemoteSource | null;
    officialStatus?(): import('../../desktop/src/shared/hookControlIpc.js').OfficialTelegramStatus | undefined;
    listAdoptable(): Promise<BotImAdoptablePersonalBotsPayload>;
  };
  discord?(): Pick<ReturnType<typeof createHostDiscord>, 'readStatus' | 'listChannels' | 'setChannelAccess'> | null;
  refreshToken?(): Promise<void>;
  invoke(path: string, body?: any, context?: { caller?: string; assertCurrent?: () => void }): Promise<ServiceResult>;
  invokeLearn?(channel: string, args: unknown[], assertAuthorized: () => void): Promise<unknown>;
  invokeReceivedCatalogs?: ReceivedCatalogInboundCallback;
  authRealm?(): 'cn' | 'global';
  receivedCatalogTimeoutMs?: number;
  schedules?: ReturnType<typeof createScheduleOperations>;
  botProfiles?: ReturnType<typeof import('./ipc-bindings/bot-profiles.js').createBotProfilesDeviceLinkBindings>;
  inboxCompletion?: HostInboxCompletionPorts;
  readDeviceInfo?(): Promise<DeviceInfo>;
  readMachineStatus?(): Promise<MachineStatus>;
  releaseAuthCaller?(caller: string): void;
  isBusyForProjectArchive(sessionId: string): boolean;
  hasPendingQueuedWork?(sessionId: string): boolean;
  hasQueuedItems?(sessionId: string): boolean;
  withTaskInputSuspended?<T>(sessionIds: string[], work: () => Promise<T>, admit?: () => boolean): Promise<T | undefined>;
  readSessionActivityMeta?(sessionId: string): Promise<{ title: string | null; workingDir: string | null; agentKind: string | null } | null>;
  getHistoryToolName?(sessionId: string, toolUseId: string): string;
  sessionInTurn(sessionId: string, options?: { excludeSettling?: boolean }): boolean;
  hasPendingInteraction(sessionId: string): boolean;
  onProjectTaskStatus(sessionId: string, patch: { status: 'active'; lastTurnInboxPolicy: null } | { status: 'archived' }): void;
  preparePiSkillRuntime(id: string, workingDir: string, route?: { model: string; nextInputChars?: number }): Promise<void>;
  createRuntimeSession(
    input: unknown,
    assertCurrent: () => void,
    onOutcome?: (outcome: HostRuntimeSessionCreateOutcome) => void,
  ): Promise<unknown>;
  closeRuntimeSession(sessionId: string, opts?: unknown): Promise<void>;
  deleteMessage?: (sid: string, cid: string, access: { assert(): void; recheck(): Promise<void> }) => Promise<unknown>;
  atContext: (check: () => void) => Pick<ReturnType<typeof import('./assembly/maker-at-context.js').assembleAtContext>, 'scan' | 'usage'>;
  abortRuntimeSession: HostSessionAbort;
  send(sessionId: string, message: unknown, createOpts?: unknown, sendOpts?: unknown): Promise<unknown>;
  withInputAttempt?<T>(action: () => Promise<T>): Promise<T>;
  captureNewInput?: () => () => void;
  maintenance?: Pick<MaintenanceDrain, 'closed' | 'assertAccepting' | 'invalidate'>;
  assertRemoteInputControlBoundary(sessionId: string, opts: unknown): Promise<MainOwnedInputBoundaryStamp>;
  applySessionModelPreference?: ReturnType<typeof import('../../desktop/src/main/maker-ipc/sessionModelPreferenceCore.js').createSessionPreferenceWriter>;
  setExtraDirs(sessionId: string, dirs: string[]): Promise<string[] | { dirs: string[] } | void>;
  publish?(event: any): void;
  isSessionClaimed(sessionId: string): Promise<boolean>;
  autoTitle?: {
    generateTitle(rawRequest: unknown): Promise<{ title: string | null }>;
    regenerateTitle(rawRequest: unknown): Promise<{ title: string | null }>;
  };
  profileHold?(): ProfileHold | null;
  businessWriteHold?(): ProfileHold | null;
  profileHoldGeneration?(): number;
  requestPluginOauth?(peer: string, raw: unknown): Promise<unknown>;
  invalidatePluginOauth?(peer?: string): void;
  remotePlugins?: {
    runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>;
    transfer?: Pick<Parameters<typeof createHostPackageFilePeer>[0], 'executablePath' | 'iceServers'>;
    publication?: Parameters<typeof createHostRemotePluginManagement>[0]['publication'];
  };
  subscribe(listener: (event: any) => void): () => void;
  availabilityPolicy?: ReturnType<typeof createAvailabilityPolicy>;
  disableShareAvailability(shareId: string): Promise<void>;
  disableAgentNetPool?(shareId: string): Promise<void | 'retained'>;
  assertAvailabilityWritable?(): void;
  createWebSocket?: ConstructorParameters<typeof DeviceLinkClient>[0]['createWebSocket'];
  sessionHandoff?: (isSelfDeviceId: (id: string) => boolean) =>
    Omit<Parameters<typeof registerSessionHandoffHandlers>[1], 'validate' | 'captureAccess'> &
    { readModels: NonNullable<OrcaRemoteWorkerHostDeps['readModels']> };
  mcpApps?: {
    invoke(caller: string, sessionId: string, input: unknown): Promise<unknown>;
    deviceAnswer?: import('./agent/wave4/plugin43/deviceAnswer.js').DeviceAnswerPort;
    answerPluginCall?(caller: string, sessionId: string, raw: unknown): Promise<unknown>;
    releaseCaller(caller: string): Promise<void>;
  };
  usage?: HostUsagePorts;
  usageService?: HostUsageService;
  subscriptionAccounts?: HostSubscriptionAccountsPorts;
  modelCatalog?: HostModelCatalogPorts;
  modelFavorites?: HostModelFavoritesPorts;
  composerPlugins?: HostComposerPluginsPorts;
  pluginList?: HostPluginListPorts;
  agentNet?: Omit<AgentNetNodePorts, 'enabled' | 'current'>;
  officialDeviceLinkFetch?(path: string, opts: { method: 'POST'; body: Record<string, never>; timeoutMs: number }): Promise<unknown>;
  deviceDirectory?(): Promise<readonly string[] | null>;
  listAccountDeviceViews?(guard?: DeviceDirectoryReadGuard): Promise<AccountDeviceDirectory | null>;
  sshAccessMachine?: HostSshAccessMachine;
  webTunnelMachine?: HostWebTunnelMachine;
  remoteAgentPluginEngines?: {
    getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
    isOffered(providerId: string, model?: string): boolean;
    supportsHostToolsOnly(providerId: string): boolean;
    checkHostedReserve: RemoteAgentHostDeps['checkHostedReserve'];
    onAccessChanged?(listener: () => void): () => void;
    managedSkills?(): Promise<Array<{ command: string; dir: string }>>;
  };
  remoteAgentBuiltinHosting?: HostBuiltinRemoteHosting;
  companionEntry?: RemoteResourceProvider & {
    dispose(): void;
    invokeSettingsAction?: ReturnType<typeof import('./agent/companion-entry.js').createHostCompanionEntry>['invokeSettingsAction'];
  };
  groupEntry?: (
    captureAccess: (peer: string, write: boolean) => () => void,
    hasViewer: (groupId?: string) => boolean,
  ) => RemoteResourceProvider & { executionReady?(): boolean; dispose?(): void };
  piKernel?: RemoteResourceProvider;
  makerMemory?: RemoteResourceProvider;
  companionLive?: CompanionLiveMount;
  companionControl?: {
    receiveVersion(): number;
    active(assertAccess: () => void): CompanionCloudControl | null;
    holdGeneration(): number;
    directory(): Promise<readonly DeviceView[]>;
  };
  groupBotSettings?: BotGroupSettingsOpsDeps & {
    isBotVisible(botId: string): Promise<boolean>;
  };
  requestTaskMigration?: TaskMigrationInboundHandler;
  taskMigrationTimeoutMs?: TaskMigrationTimeoutResolver;
  remotePluginCalls?: () => {
    listLocalReadyPluginSnapshots: RemotePluginCallServiceDeps['listLocalReadyPlugins'];
    readRemoteGhostManual: RemotePluginCallServiceDeps['readRemoteGhostManual'];
    executeRemoteGhostCall: RemotePluginCallServiceDeps['executeRemoteGhostCall'];
  } | null;
}

export interface RemotePushChange {
  providerId?: 'anthropic' | 'openai';
  change?: 'usage' | 'load';
}
export type RemotePushChannelListener = (deviceId: string, channel: string, change?: RemotePushChange) => void;

function readGitSafetyWire() {
  const state = readGitSafetySettingsState();
  return {
    mode: state.value.mode,
    autoSnapshotEnabled: state.value.autoSnapshotEnabled,
    autoInitProjectGit: state.value.autoInitProjectGit,
    isCustomized: state.isCustomized,
    defaultMode: state.defaults.mode,
    defaultAutoSnapshotEnabled: state.defaults.autoSnapshotEnabled,
  };
}

const SESSION_BATCH_CHANNEL = 'local-db:sessions:get-many';
const REMOTE_EDITABLE_META = new Set(['status', 'title', 'pinnedAt', 'snoozedUntil', 'inboxHandled', 'discardWorktreeChanges', 'deleteTarget', 'archiveSideChatParentId']);

export function createHostDeviceLink(deps: HostDeviceLinkPorts) {
  const log = createLogger('host-device-link');
  const returnTrafficLog = createLogger(RETURN_TRAFFIC_LOG_SCOPE);
  const rejoinCommand = deps.unattended ? 'cindy-host unattended remote rejoin' : 'cindy-host remote rejoin';
  const serviceLoginHint = 'Disable the boot service before signing in again. Run cindy-host help unattended for instructions.';
  const loginHint = deps.unattended ? serviceLoginHint : 'Sign in with cindy-host login to register an independent Host device.';
  const policy = deps.availabilityPolicy ?? createAvailabilityPolicy(deps.disableShareAvailability, {
    ...(deps.disableAgentNetPool ? { disableAgentNetPool: deps.disableAgentNetPool } : {}),
    ...(deps.assertAvailabilityWritable ? { assertWritable: deps.assertAvailabilityWritable } : {}),
  });
  const desktopOwnsSettings = deps.settingsAuthority === 'desktop';
  const settingsStore = createDeviceLinkSettingsStore({ getUserDataDir: () => deps.profileDir, ...policy, preserveUnreadable: desktopOwnsSettings,
    getRemoteControlAccount: deps.getRemoteControlAccount });
  let sharePeerCloseEpochs: DeviceLinkCloseEpochs = new Map();
  const observedSettings = deps.desktopSettings?.(settingsStore, () => sharePeerCloseEpochs);
  const ownership = desktopOwnsSettings ? undefined : observedSettings?.ownership;
  const observedCommitted = observedSettings && { store: observedSettings.store, ...observedSettings.settings };
  const fixedSettings = !desktopOwnsSettings ? null : observedCommitted ?? createDesktopOwnedSettings(settingsStore, {
    profileDir: deps.profileDir, ownerId: () => (isAppSessionBoundaryPending() ? null : activeOwnerScopeKey()),
    evidence: () => deps.revocationEvidence?.(), closeEpochs: () => sharePeerCloseEpochs,
  });
  const hostOwnsSettings = () => !desktopOwnsSettings && (!ownership || ownership.state() === 'host');
  const committedSettings = () => fixedSettings ?? (hostOwnsSettings() ? null : observedCommitted ?? null);
  const settings = fixedSettings?.store ?? (ownership ? guardHostSettingWrites(settingsStore, ownership) : settingsStore);
  const refuseHostSettingWrite = () => {
    if (desktopOwnsSettings) refuseDesktopOwnedSetting();
    ownership?.assertHostWritable();
  };
  const access = createRemoteControlAccess(settings);
  const registry = createInvokeRegistry();
  const resources = new RemoteResourceRegistry();
  const pending = new Set<Promise<unknown>>();
  const appCallers = new Set<string>();
  function releaseApps(ids: Iterable<string> = appCallers) {
    return Promise.all([...ids].map(async id => {
      appCallers.delete(id);
      deps.releaseAuthCaller?.(`device:${id}`);
      await deps.mcpApps?.releaseCaller(`device:${id}`);
    }));
  }
  function releaseAppsInBackground(ids?: Iterable<string>) {
    const targets = [...(ids ?? appCallers)];
    if (!targets.length) return;
    const work = releaseApps(targets).catch(() => { log.warn('Interactive view controller cleanup failed'); });
    pending.add(work); void work.finally(() => pending.delete(work));
  }
  let closed = false;
  let stopSettled = false;
  let outboundInvokesInFlight = 0;
  let issue: string | null = null;
  let currentConnectionIssue: DeviceLinkConnectionIssue | { kind: 'agent-net-relay-down'; at: number } | null = null;
  let daemonConnectionIssue: DeviceLinkConnectionIssue | { kind: 'agent-net-relay-down'; at: number } | null = null;
  const owner = activeOwnerScopeKey();
  const runtimeOwner = getActiveDataOwnerPushStamp();
  const trackOutboundInvoke = <T>(work: () => Promise<T>): Promise<T> => {
    outboundInvokesInFlight += 1;
    return work().finally(() => { outboundInvokesInFlight -= 1; });
  };
  const current = () => !closed && activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending();
  const assertCurrent = () => { if (!current()) throw new Error('[NOT_FOUND] Host account changed'); };
  const controllerAllowed = (peer: string) => current() && deps.canRegister() && !isScopedPeer(peer)
    && settings.readDeviceLinkSettings().remoteControlEnabled && access.isControllerAccessAllowed(peer);
  const call = async (path: string, body?: any, extraContext?: { assertCurrent?: () => void }) => {
    assertCurrent();
    const source = getDeviceLinkInvokeContext();
    const baseContext = source && !source.sharedTask ? { caller: `device:${source.controllerDeviceId}` } : undefined;
    if (baseContext) appCallers.add(source!.controllerDeviceId);
    const context = extraContext ? { ...baseContext, ...extraContext } : baseContext;
    const result = await deps.invoke(path, body, context);
    assertCurrent();
    if (result.status >= 400) throw new Error(result.body?.message ?? result.body?.error ?? 'Host operation failed');
    return result.body;
  };
  const remoteResourceContext = (channel: string) => {
    assertCurrent();
    const source = getDeviceLinkInvokeContext();
    if (!source || source.channel !== channel || source.sharedTask || isScopedPeer(source.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'An authorized same-account device link is required');
    assertResourceAccess(source.controllerDeviceId);
    return { controllerDeviceId: source.controllerDeviceId };
  };
  const resourceResult = async <T>(run: () => Promise<T>): Promise<T> => {
    let result: T;
    try { result = await run(); }
    catch (error) {
      if (isIpcError(error) && (error.code === 'PERMISSION_DENIED' || error.code === 'PRECONDITION_FAILED')) throw error;
      if (error instanceof RemoteResourceRegistryError && error.code !== 'INTERNAL')
        throwIpcError(error.code, error.message);
      log.warn('remote resource provider failed', { error: error instanceof Error ? error.name : typeof error });
      throwIpcError('INTERNAL', 'Remote resource is unavailable');
    }
    assertCurrent();
    return result;
  };
  const companionControl = deps.companionControl;
  if (companionControl) registerCompanionCloudControl({
    handle(channel, handler) {
      registry.register(channel, args => {
        remoteResourceContext(channel);
        return handler(undefined, ...args);
      });
    },
  }, {
    caps: () => ({
      companionCloud: COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION,
      companionCloudReceive: companionControl.receiveVersion(),
    }),
    control: () => {
      const source = getDeviceLinkInvokeContext();
      if (!source) return null;
      const write = source.channel === COMPANION_CLOUD_HAND_OVER_CHANNEL || source.channel === COMPANION_CLOUD_FLUSH_CHANNEL;
      const access = captureResourceAccess(source.controllerDeviceId, write);
      const generation = companionControl.holdGeneration();
      const assertAccess = () => {
        access();
        if (write && generation !== companionControl.holdGeneration())
          throwIpcError('PRECONDITION_FAILED', 'Companion profile ownership changed');
      };
      assertAccess();
      return companionControl.active(assertAccess);
    },
    inactiveFailure: { ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' },
  });
  registry.register(REMOTE_RESOURCE_MANIFEST_CHANNEL, ([raw]) => {
    const context = remoteResourceContext(REMOTE_RESOURCE_MANIFEST_CHANNEL);
    const request = parseRemoteResourceManifestRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid remote resource manifest request');
    const manifest = resources.manifest(context, request);
    const groupSupported = request.client.primitives.includes(BOT_GROUP_READ_ONLY_PRIMITIVE)
      || (request.client.primitives.includes(BOT_GROUP_EXECUTION_PRIMITIVE) && groupEntry?.executionReady?.());
    return groupEntry && !groupSupported
      ? { ...manifest, collections: manifest.collections.filter(item => item.id !== BOT_GROUP_REMOTE_COLLECTION_ID) }
      : manifest;
  });
  registry.register(REMOTE_RESOURCE_LIST_CHANNEL, ([raw]) => {
    const context = remoteResourceContext(REMOTE_RESOURCE_LIST_CHANNEL);
    const request = parseRemoteCollectionListRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid remote resource list request');
    return resourceResult(() => resources.list(context, request));
  });
  registry.register(REMOTE_RESOURCE_GET_CHANNEL, ([raw]) => {
    const context = remoteResourceContext(REMOTE_RESOURCE_GET_CHANNEL);
    const request = parseRemoteResourceGetRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid remote resource get request');
    return resourceResult(() => resources.get(context, request));
  });
  registry.register(REMOTE_RESOURCE_INVOKE_CHANNEL, ([raw]) => {
    const context = remoteResourceContext(REMOTE_RESOURCE_INVOKE_CHANNEL);
    const request = parseRemoteActionInvokeRequest(raw);
    if (!request) throwIpcError('INVALID_PARAMS', 'Invalid remote resource action request');
    return resourceResult(() => resources.invoke(context, request));
  });
  const invokeLearn = deps.invokeLearn;
  if (invokeLearn) {
    for (const entry of HOST_IPC_FAMILIES.learn) {
      registry.register(entry.channel, async args => {
        const { controllerDeviceId } = remoteResourceContext(entry.channel);
        const assertAuthorized = captureResourceAccess(controllerDeviceId, false);
        assertAuthorized();
        const result = await invokeLearn(entry.channel, args, assertAuthorized);
        assertAuthorized();
        return result;
      });
    }
  }
  const receivedCatalogStops = new Set<() => void>();
  const shareOutboundStops = new Set<() => void>();
  const shareExecutorPeers = new Map<string, string>();
  const sharePeerCloseListeners = new Set<(wirePeer: string) => void>();
  const readReceivedCatalogRegionScope = () => `${catalog.authRealm?.() ?? ''}\0${deps.getWsUrl()}`;
  const directory = deps.providerDirectory;
  const catalog = directory
    ? attachReceivedCatalogTransport(directory.services, directory.link, directory.realm, deps.version, directory.peerSocket, directory.shareSession)
    : deps;
  const invokeReceivedCatalogs = catalog.invokeReceivedCatalogs;
  if (invokeReceivedCatalogs) {
    registry.register(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, createReceivedCatalogInboundHandler({
      invoke: invokeReceivedCatalogs,
      scrubPending: () => client.scrubUnauthorizedPending(),
      remoteResourceContext: () => remoteResourceContext(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL),
      captureResourceAccess: peer => captureResourceAccess(peer, false),
      isOffline: peer => offlineControllers.has(peer),
      connectionIdentity: peer => {
        const connection = client.connectionFor(peer);
        return {
          connection,
          connectionEpoch: connection.getConnectionEpoch(),
          peerLinkGeneration: client.getPeerLinkGeneration(peer),
          inboundLinkEpoch: dispatch.remoteInvokeEpoch(peer),
          closeEpoch: remoteLinkCloseEpochs.get(peer) ?? 0,
        };
      },
      readRegionScope: readReceivedCatalogRegionScope,
      onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
      onInboundPeerReleased: listener => client.onInboundPeerReleased(listener),
      onLinkClosed: listener => {
        remoteLinkCloseListeners.add(listener);
        return () => { remoteLinkCloseListeners.delete(listener); };
      },
      onPeerRouteOffline: listener => client.onPeerRouteStateChanged(change => {
        if (change.state === 'offline') listener(change.deviceId);
      }),
      onStatusNotOnline: listener => client.onStatusChange(status => {
        if (status !== 'online') listener();
      }),
      registerStop: abort => {
        receivedCatalogStops.add(abort);
        return () => { receivedCatalogStops.delete(abort); };
      },
      timeoutMs: deps.receivedCatalogTimeoutMs,
    }));
  }
  const interactions = createInteractionProjection(supportsRemotePluginOauth);
  for (const contract of HOST_CONTRACT_CHANNELS) {
    if (contract.hostPath.startsWith('/api/auth/accounts/')) continue;
    registry.register(contract.desktopChannel, async args => {
      const invoke = async () => {
        if (contract.desktopChannel === MAKER_INVOKE.RESOLVE_INTERACTION) {
          const caller = getDeviceLinkInvokeContext();
          if (typeof args[0] === 'string' && args[0].startsWith('ghost-grant-')) {
            if (caller?.sharedTask) {
              throwIpcError('PERMISSION_DENIED', 'Host file-access confirmations are owner-only');
            }
            if (!isValidGhostGrantConfirmDecision(args[1])) {
              throwIpcError('INVALID_PARAMS', 'invalid ghost grant confirmation decision');
            }
          }
        }
        const result = await call(contract.hostPath, contract.body?.(args) ?? {});
        if (contract.desktopChannel === MAKER_INVOKE.GET_PENDING_INTERACTIONS && Array.isArray(result)) {
          const context = getDeviceLinkInvokeContext();
          const sharedTask = Boolean(context?.sharedTask);
          const filtered = result.filter((entry): entry is Record<string, unknown> & { request: unknown } => {
            if (!entry || typeof entry !== 'object' || !('request' in entry)) return false;
            const kind = ((entry as { request?: unknown }).request as { kind?: unknown } | null)?.kind;
            return !(sharedTask && (kind === 'input_handoff' || kind === 'issue_confirm' || kind === 'ghost_grant_confirm'));
          });
          return interactions.projectPendingInteractionsForRemote(filtered, true, {
            includeGhostGrantPreviews: supportsRemoteGhostGrantPlatform(
              context?.controllerPlatform,
            ),
          });
        }
        return contract.map ? contract.map(result) : result;
      };
      const enqueue = contract.desktopChannel === MAKER_INVOKE.INPUT_ENQUEUE;
      const options = args[2] as { durableDelivery?: unknown; unsentInput?: unknown } | undefined;
      const retainedMutation = contract.desktopChannel === MAKER_INVOKE.INPUT_REMOVE && options?.unsentInput !== undefined;
      const durableCancel = contract.desktopChannel === MAKER_INVOKE.INPUT_REMOVE && options?.durableDelivery === true;
      if (!enqueue && !durableCancel && !retainedMutation) return invoke();
      const workerAssignment = enqueue && (args[1] as { origin?: { kind?: unknown } } | undefined)?.origin?.kind === 'orca';
      const caller = getDeviceLinkInvokeContext();
      if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId)) {
        if (workerAssignment || durableCancel || retainedMutation) throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
        return invoke();
      }
      const assertInputDeliveryAccess = workerAssignment
        ? captureControllerAccess(caller.controllerDeviceId, true)
        : captureResourceAccess(caller.controllerDeviceId, true);
      assertInputDeliveryAccess();
      return runDeviceLinkInvokeContext({ ...caller, assertInputDeliveryAccess,
        ...(workerAssignment ? { assertWorkerAssignmentAccess: assertInputDeliveryAccess } : {}),
      }, invoke);
    });
  }
  registry.register('maker:input:update-text', ([sessionId, clientId, newText, , , opts]) =>
    call('/api/input/update-text', { sessionId, clientId, newText, opts }));
  registry.register('maker:input:set-edit-lock', ([sessionId, clientId, locked, opts]) => {
    if (typeof locked !== 'boolean') throwIpcError('INVALID_PARAMS', 'locked must be a boolean');
    return call('/api/input/set-edit-lock', { sessionId, clientId, locked, opts });
  });
  const readMachineStatus = deps.readMachineStatus;
  if (readMachineStatus) registry.register(MACHINE_STATUS_CHANNEL, () => {
    if (getDeviceLinkInvokeContext()?.sharedTask) throwIpcError('PERMISSION_DENIED', 'not available to shared task guests');
    return readMachineStatus();
  });
  const assertSameAccountHistoryAccess = () => {
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || isScopedPeer(context.controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    if (!botBoundary.hasRemoteBotSessionLookup()) {
      throwIpcError('PRECONDITION_FAILED', 'Task visibility is not ready');
    }
    return context;
  };
  const withSameAccountHistoryRead = async <Result>(
    assertVisible: () => Promise<void>, read: (client: ReturnType<typeof getDbClient>) => Promise<Result>,
  ) => {
    const { controllerDeviceId } = assertSameAccountHistoryAccess();
    const assertAccess = captureResourceAccess(controllerDeviceId, false);
    const snapshot = getCurrentDbClientSnapshot();
    const assertReadCurrent = () => {
      assertAccess();
      if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || snapshot.userId !== getActiveDataOwnerPushStamp().dataOwnerId) {
        throwIpcError('PRECONDITION_FAILED', 'The session database is not ready');
      }
      return snapshot.client;
    };
    assertReadCurrent();
    await assertVisible();
    const result = await read(assertReadCurrent());
    assertReadCurrent();
    await assertVisible();
    assertReadCurrent();
    return result;
  };
  registry.register('maker:bot-delegations:list', async ([sessionId]) => {
    const { controllerDeviceId } = remoteResourceContext('maker:bot-delegations:list');
    const check = captureResourceAccess(controllerDeviceId, false);
    const database = getCurrentDbClientSnapshot();
    if (!database) throwIpcError('PRECONDITION_FAILED', 'Companion database is not ready');
    const assertOwner = () => {
      check();
      if (database !== getCurrentDbClientSnapshot() || database.userId !== getActiveDataOwnerPushStamp().dataOwnerId)
        throwIpcError('OWNER_CHANGED', 'Active account changed');
    };
    assertOwner();
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) throwIpcError('INVALID_PARAMS', 'parentSessionId required');
    const visible = async () => {
      const access = await readRemoteBotSessionAccess(sessionId);
      assertOwner();
      if (access !== 'visible') throwIpcError('NOT_FOUND', 'Session unavailable');
    };
    await visible();
    const result = await listBotDelegationHistory(sessionId, database.client);
    await visible();
    assertOwner();
    return projectRemoteBotDelegations(result);
  });
  const readRemoteHistory = createRemoteHistoryHandler();
  registry.register(DL_HISTORY_MESSAGES_CHANNEL, ([request]) => {
    assertSameAccountHistoryAccess();
    return readRemoteHistory(request);
  });
  registry.register('local-db:messages:around-client-id', ([sessionId, clientId, opts]) => {
    assertSameAccountHistoryAccess();
    return call('/api/messages/around-client-id', { sessionId, clientId, opts });
  });
  registry.register('local-db:messages:around', ([sessionId, messageId, opts]) => {
    const sid = requireString(sessionId, 'sessionId');
    const mid = requireString(messageId, 'messageId');
    return withSameAccountHistoryRead(async () => {
      const visibility = await readRemoteBotSessionAccess(sid, 'session');
      if (visibility === 'missing' || visibility === 'hidden') throwIpcError('NOT_FOUND', 'Session does not exist');
    }, client => readMessagesAround(client, sid, mid, opts));
  });
  registry.register('local-db:messages:nav-index', ([sessionId, opts]) => {
    const sid = requireString(sessionId, 'sessionId');
    const parsedOpts = parseNavIndexPageOptions(opts);
    return withSameAccountHistoryRead(async () => {
      const visibility = await readRemoteBotSessionAccess(sid, 'session');
      if (visibility === 'missing' || visibility === 'hidden') throwIpcError('NOT_FOUND', 'Session does not exist');
    }, client => readSessionNavIndex(sid, parsedOpts, client, { isCurrent: current }));
  });
  registry.register('maker:bot-direct-message-thread:get', ([threadId, viewerBotId]) => {
    const [thread, viewer] = requireBotDirectMessageThreadArgs(threadId, viewerBotId);
    return withSameAccountHistoryRead(async () => {
      if (await readRemoteBotSessionAccess(viewer, 'bot') !== 'visible') throwIpcError('NOT_FOUND', 'Resource does not exist');
    }, client => readBotDirectMessageThread(client.drizzle, thread, viewer, Date.now()));
  });
  registry.register(SESSION_BATCH_CHANNEL, async ([request]) => {
    assertSameAccountHistoryAccess();
    const ids = parseSessionStatusIds(requireObject(request).ids);
    if (!ids) throwIpcError('INVALID_PARAMS', 'Invalid session status ids');
    const sessions = await listPluginSessionStatuses(ids, 'device-link', knownIds => {
      const sessionIds = [...knownIds];
      const flags = activityTracker.getSessionActivityMap(sessionIds);
      for (const id of sessionIds) {
        const tracked = flags.get(id);
        if (tracked?.phase === 'needs-interaction' || (tracked?.phase === 'error' && tracked.attention)) continue;
        if (deps.hasPendingInteraction(id) || deps.getOrca?.()?.pendingConfirmations(id).length) {
          flags.set(id, { phase: 'needs-interaction', attention: true });
        } else if (!tracked && deps.sessionInTurn(id, { excludeSettling: true })) {
          flags.set(id, { phase: 'running', attention: false });
        }
      }
      return flags;
    });
    if (!current()) throwIpcError('PERMISSION_DENIED', 'Host account changed');
    return { sessions };
  });
  registry.register('maker:usage:model-pricing', async () => toLegacyUsdModelPricing(await call('/api/usage/model-pricing', {})));
  const businessWriteHold = deps.businessWriteHold ?? deps.profileHold;
  const assertWritable = (held: ProfileHold | null | undefined) => {
    if (held) throw holdError(held);
  };
  const refuseWhileHeld = () => assertWritable(businessWriteHold?.());
  const refuseControlWhileHeld = () => assertWritable(requestHold(deps.profileHold?.() ?? null));
  const captureDeviceWorktreeWrite = () => captureHostWorktreeWrite({
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    assertWritable: () => { assertCurrent(); refuseWhileHeld(); },
  });
  const withWorktreeReplyIdentity = <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const owner = getActiveDataOwnerPushStamp();
      const sameDatabase = captureReplyIdentity(getCurrentDbClientSnapshot);
      const assertReplyIdentity = () => {
        if (isAppSessionBoundaryPending() || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp()) || !sameDatabase()) {
          throwIpcError('OWNER_CHANGED', 'Worktree request belongs to an inactive account');
        }
        assertCurrent();
      };
      let result: R;
      try {
        result = await run(...args);
      } catch (error) {
        assertReplyIdentity();
        throw error;
      }
      assertReplyIdentity();
      return result;
    };
  if (deps.schedules) {
    for (const [channel, handler] of Object.entries(deps.schedules)) {
      registry.register(channel, async args => {
        const source = getDeviceLinkInvokeContext();
        if (!source || source.sharedTask || isScopedPeer(source.controllerDeviceId))
          throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
        assertCurrent();
        refuseWhileHeld();
        const result = await Reflect.apply(handler, undefined, args);
        assertCurrent();
        return result;
      });
    }
  }
  registry.register('fs:list-dir', async ([arg]) => {
    assertCurrent();
    const obj = requireObject(arg);
    const result = await listDir(requireString(obj.path, 'path'), { canonicalDirectory: obj.canonicalDirectory === true });
    assertCurrent();
    return result;
  });
  registry.register('fs:stat-path', async ([arg]) => {
    assertCurrent();
    const obj = requireObject(arg);
    const result = await statPath(requireString(obj.path, 'path'), obj.canonicalDirectory === true);
    assertCurrent();
    return result;
  });
  registry.register('fs:mkdir-p', async ([arg]) => {
    refuseWhileHeld();
    assertCurrent();
    const obj = requireObject(arg);
    const result = await mkdirP(requireString(obj.path, 'path'));
    assertCurrent();
    return result;
  });
  registry.register(MAKER_INVOKE.SESSION_IN_TURN, ([sessionId]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    return deps.sessionInTurn(sessionId);
  });
  registry.register(MAKER_INVOKE.INPUT_GET_PROJECTION, async ([sessionId, options]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    let deliveryClientIds: string[] | undefined;
    let assertDeliveryAccess: (() => void) | undefined;
    if (deps.inputDelivery) {
      try { deliveryClientIds = readInputDeliveryClientIds(options); }
      catch { throwIpcError('INVALID_PARAMS', 'Invalid deliveryClientIds'); }
      const caller = getDeviceLinkInvokeContext();
      if (deliveryClientIds) assertSameAccountHistoryAccess();
      if (caller && !caller.sharedTask && !isScopedPeer(caller.controllerDeviceId) && botBoundary.hasRemoteBotSessionLookup()) {
        assertDeliveryAccess = captureResourceAccess(caller.controllerDeviceId, false);
        assertDeliveryAccess();
      }
    }
    const projection = await call('/api/input/projection', { sessionId });
    const delivery = assertDeliveryAccess ? await deps.inputDelivery?.(
      sessionId, deliveryClientIds, getDeviceLinkInvokeContext()?.supportsUnsentInputs === true,
    ) : undefined;
    assertCurrent();
    assertDeliveryAccess?.();
    return delivery ? { ...(projection as Record<string, unknown>), ...delivery } : projection;
  });
  registry.register('maker:get-new-maker-defaults', async ([agentKind]) => {
    assertCurrent();
    const kind = requireString(agentKind, 'agentKind');
    if (kind !== 'claude-code' && kind !== 'codex' && kind !== 'pi') {
      throwIpcError('INVALID_PARAMS', 'agentKind must be claude-code, codex or pi');
    }
    const defaults = await getHostNewMakerDefaults(kind);
    assertCurrent();
    return defaults;
  });
  const assertSameAccountDraftCaller = () => {
    const caller = getDeviceLinkInvokeContext();
    if (caller && (caller.sharedTask || isScopedPeer(caller.controllerDeviceId))) {
      throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    }
    return caller;
  };
  registry.register(COMPOSER_DRAFT_GET_CHANNEL, async ([sessionKey]) => {
    assertCurrent();
    const caller = assertSameAccountDraftCaller();
    const result = await getHostComposerDraft(sessionKey);
    assertCurrent();
    return caller ? projectComposerDraftGetResultForRemote(result) : result;
  });
  registry.register(COMPOSER_DRAFT_LIST_CHANNEL, async () => {
    assertCurrent();
    const caller = assertSameAccountDraftCaller();
    const result = await listHostComposerDrafts();
    assertCurrent();
    return caller ? projectComposerDraftListResultForRemote(result) : result;
  });
  registry.register(COMPOSER_DRAFT_MUTATE_CHANNEL, async ([mutation]) => {
    refuseWhileHeld();
    assertCurrent();
    const caller = assertSameAccountDraftCaller();
    const authorize = caller ? captureControllerAccess(caller.controllerDeviceId, true) : assertCurrent;
    const result = await mutateHostComposerDraft(mutation, {
      caller: caller ? 'remote' : 'local',
      sourceDeviceId: caller?.controllerDeviceId,
    }, authorize);
    assertCurrent();
    return caller ? projectComposerDraftMutateResultForRemote(result) : result;
  });
  registry.register(PROJECT_IMPORTS_LIST_CHANNEL, async () => {
    assertCurrent();
    assertSameAccountDraftCaller();
    const result = listProjectImports();
    assertCurrent();
    return result;
  });
  registry.register(PROJECT_IMPORTS_CANCEL_CHANNEL, async ([input]) => {
    refuseWhileHeld();
    assertCurrent();
    assertSameAccountDraftCaller();
    const result = cancelProjectImport(input);
    assertCurrent();
    return result;
  });
  registry.register(PROJECT_IMPORTS_DISMISS_CHANNEL, async ([input]) => {
    refuseWhileHeld();
    assertCurrent();
    assertSameAccountDraftCaller();
    const result = dismissProjectImport(input);
    assertCurrent();
    return result;
  });
  const worktrees = deps.worktree;
  registry.register('worktree:detect-cwd', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    try {
      const result = await worktrees.detect(requireString(body.cwd, 'cwd'));
      assertCurrent();
      return detectCwdReply(result);
    } catch {
      throwIpcError('INTERNAL', 'Worktree directory probe failed');
    }
  });
  registry.register('worktree:list-branches', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    const result = await worktrees.listBranches(baseRepo);
    const remote = await readMobileWorktreeBranches(baseRepo);
    assertCurrent();
    return { ...result, ...remote };
  });
  registry.register('worktree:list-sparse-profiles', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    const baseRepo = requireString(body.baseRepo, 'baseRepo');
    const result = body.includeDetails === true
      ? await readAgentSparseProfiles(baseRepo)
      : await worktrees.listSparseProfiles(baseRepo);
    if ('ok' in result && !result.ok) throwIpcError('INVALID_PARAMS', result.message);
    assertCurrent();
    return result;
  });
  registry.register('worktree:suggest-name', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    const name = await worktrees.suggestName(requireString(body.baseRepo, 'baseRepo'));
    assertCurrent();
    return { name };
  });
  registry.register('worktree:removal-preview', async ([sessionId]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) return { hasWorktree: false, dirty: false };
    const result = await worktrees.getRemovalPreview(sessionId);
    assertCurrent();
    return result;
  });
  registry.register('worktree:create', withWorktreeReplyIdentity(async ([raw]: unknown[]) => {
    refuseWhileHeld();
    assertCurrent();
    const scope = captureDeviceWorktreeWrite();
    const body = requireObject(raw);
    const request: CreateWorktreeReq = {
      sessionId: requireString(body.sessionId, 'sessionId'),
      baseRepo: requireString(body.baseRepo, 'baseRepo'),
      name: requireString(body.name, 'name'),
      sourceBranch: requireString(body.sourceBranch, 'sourceBranch'),
      ...(body.recoveryKey !== undefined ? { recoveryKey: requireString(body.recoveryKey, 'recoveryKey') } : {}),
      ...(body.ephemeral !== undefined ? { ephemeral: body.ephemeral === true } : {}),
      ...(body.onDemand === true ? { onDemand: true, agentKind: requireString(body.agentKind, 'agentKind') } : {}),
      ...(body.sparseProfile !== undefined ? { sparseProfile: requireString(body.sparseProfile, 'sparseProfile') } : {}),
    };
    const context = getDeviceLinkInvokeContext();
    const result = await worktrees.createWorktree(request, {
      awaitFullCheckout: true,
      refreshDefaultSource: !context || isDesktopPlatform(context.controllerPlatform),
      assertWriteAllowed: scope.assertWriteAllowed,
    });
    const refusal = scope.refusal();
    if (refusal && !result.ok) throw refusal.error;
    return result;
  }));
  const ipcRegistry: IpcHandlerRegistry = {
    handle: (channel, handler) => registry.register(channel, args => handler(undefined, ...args)),
  };
  if (deps.piSubagent) {
    registry.register(MAKER_INVOKE.CONTROL_PI_SUBAGENT, ([input]) => {
      refuseWhileHeld();
      assertCurrent();
      return deps.piSubagent.control(input);
    });
    registerStopAgentTaskHandler({ handle: (channel, handler) => registry.register(channel, args => {
      refuseWhileHeld();
      assertCurrent();
      return handler(undefined, ...args);
    }) }, {
      getLiveSession: deps.piSubagent.getLiveSession,
      stopDetachedTask: deps.piSubagent.stopDetachedTask,
    });
  }
  const acceptedLinks = createAcceptedLinks(peer => ({
    connection: client.connectionFor(peer), connectionEpoch: client.connectionFor(peer).getConnectionEpoch(),
    linkGeneration: client.getPeerLinkGeneration(peer),
  }));
  async function performBackgroundLinkOpen(
    peer: string,
    preSend?: () => void,
    isShare?: boolean,
  ): Promise<void> {
    const accepted = await client.openLink(peer, isShare ? providerCatalogLinkOpen(deps.version) : {
      controllerName: deviceName(),
      protocolVersion: 1,
      appVersion: deps.version,
      capabilities: linkOpenCapabilities([CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1], false),
    }, undefined, preSend ? { preSend } : undefined);
    preSend?.();
    assertBackgroundLinkAccepted(accepted, {
      hasOutboundSubscriptions: () => false,
      closeLink: () => client.closeLink(peer, 'user', 'outbound'),
    });
    acceptedLinks.record(peer, accepted.capabilities);
  }
  async function openBackgroundLink(
    peer: string,
    preSend?: () => void,
    shareHostDeviceId?: string,
    shareHostLookup?: (shareId: string) => string | null,
  ): Promise<void> {
    const share = parseProviderSharePeer(peer);
    const resolveShareHost = shareHostLookup ?? catalog.receivedShareHost;
    if (share && (share.role !== 'host' || !preSend || resolveShareHost?.(share.shareId) !== (shareHostDeviceId ?? share.deviceId)))
      throwIpcError('PERMISSION_DENIED', 'Approved provider share required');
    if (share && sharePeerOpens) {
      await sharePeerOpens.open({
        peer,
        shareId: share.shareId,
        shareHostDeviceId: shareHostDeviceId ?? share.deviceId,
        check: preSend!,
        resolveShareHost: shareId => resolveShareHost?.(shareId) ?? null,
      });
      return;
    }
    await performBackgroundLinkOpen(peer, preSend, Boolean(share));
  }

  const receiptLinks = new Map<string, Promise<void>>();
  async function openReceiptLink(peer: string): Promise<void> {
    if (!client.needsLinkRecovery(peer)) return;
    const opening = receiptLinks.get(peer);
    if (opening) return opening;
    const work = openBackgroundLink(peer);
    receiptLinks.set(peer, work);
    try { await work; }
    finally { receiptLinks.delete(peer); }
  }
  const guardedReads = createGuardedReadFlights((peer, preSend, shareHostLookup) => openBackgroundLink(peer, preSend, undefined, shareHostLookup));
  function readCloseEpoch(peer: string): number {
    const share = parseProviderSharePeer(peer);
    if (share?.role !== 'host') return remoteLinkCloseEpochs.get(peer) ?? 0;
    return sharePeerCloseEpochs.get(deviceLinkRevocationKey(shareHostRevocationTarget({ shareId: share.shareId, hostDeviceId: share.deviceId }))) ?? 0;
  }
  async function invokeGuardedDeviceRead(read: GuardedDeviceRead, requireLink?: () => void) {
    deps.maintenance?.assertAccepting();
    const check = () => { read.signal.throwIfAborted(); read.assertCurrent(); };
    const ready = () => { check(); requireLink?.(); };
    check();
    const share = sharePeerOpens ? parseProviderSharePeer(read.peer) : null;
    if (share?.role === 'host') {
      await sharePeerOpens!.open({
        peer: read.peer,
        shareId: share.shareId,
        shareHostDeviceId: share.deviceId,
        signal: read.signal,
        check,
        resolveShareHost: read.shareHostLookup ?? (shareId => catalog.receivedShareHost?.(shareId) ?? null),
      });
    } else if (!client.isLinkReady(read.peer) || client.needsLinkRecovery(read.peer)) {
      const scope = { owner: activeOwnerScopeKey(), holdGeneration: deps.profileHoldGeneration?.(), closeEpoch: readCloseEpoch(read.peer) };
      await guardedReads.join(read.peer, guardedReadFlightPartition(scope, read), read.signal, check, read.shareHostLookup);
    }
    ready();
    const result = await trackOutboundInvoke(() => client.invoke(read.peer, { channel: read.channel, args: read.args },
      resolveRemoteInvokeTimeoutMs(read.channel, read.args, 'desktop'), { preSend: ready, background: true, noResultCache: true }));
    ready();
    return result;
  }
  function sameAccountRevocation(peer: string): { stamp: string; assert(): void } {
    const committed = committedSettings();
    if (!committed) {
      if (!ownership) return { stamp: '', assert() {} };
      return { stamp: '', assert() { if (committedSettings()) throw new DeviceLinkRevocationError({ state: 'unknown', target: ['device', peer], reason: 'evidence-unavailable' }); } };
    }
    const capture = committed.capture(['device', peer]);
    if (capture.state !== 'current') throw new DeviceLinkRevocationError(capture);
    return { stamp: capture.stamp, assert: () => committed.assertCurrent(capture) };
  }
  async function invokeSameAccountRead(peer: string, channel: string, args: unknown[], guard: DeviceDirectoryReadGuard, requireLink?: () => void) {
    const revocation = sameAccountRevocation(peer);
    return invokeGuardedDeviceRead({
      peer, channel, args, signal: guard.signal, revocationStamp: revocation.stamp,
      flightKey: sameAccountReadFlightKey(peer, deps.profileHoldGeneration?.(), access.deviceAccessGeneration(peer), remoteLinkCloseEpochs.get(peer)),
      assertCurrent: () => { guard.assertCurrent(); revocation.assert(); },
    }, requireLink);
  }
  function noteSharePeerClose(src: string, reason: unknown): void {
    const peer = parseProviderSharePeer(src);
    if (peer?.role !== 'host' || !acceptedLinks.has(src)) return;
    const sessionHost = catalog.receivedShareHost?.(peer.shareId) ?? null;
    const directoryHost = 'activeDirectoryShareHost' in catalog ? (catalog.activeDirectoryShareHost?.(peer.shareId) ?? null) : null;
    const matches = (host: string | null) =>
      host !== null && (host === peer.deviceId || shareExecutorPeers.get(src) === host);
    if (reason === 'transport-timeout' || (!matches(sessionHost) && !matches(directoryHost))) return;
    shareExecutorPeers.delete(src);
    acceptedLinks.forget(src);
    sharePeerCloseEpochs = recordAuthenticatedSharePeerClose(sharePeerCloseEpochs,
      { shareId: peer.shareId, hostDeviceId: peer.deviceId }, typeof reason === 'string' ? reason : 'unknown');
    for (const listener of sharePeerCloseListeners) {
      try { listener(src); } catch { }
    }
  }

  function readControlForGuardedRequest() {
    const inspected = settings.inspectDeviceLinkSettings();
    if (inspected.status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'Device control settings are unavailable');
    return inspected.value;
  }

  function captureSameAccountDeviceAccess(peer: string, forRemoteAgent: boolean, readOnly = false) {
    const deviceGeneration = access.deviceAccessGeneration(peer);
    const holdGeneration = deps.profileHoldGeneration?.();
    const linkCloseEpoch = remoteLinkCloseEpochs.get(peer) ?? 0;
    const assertOutbound = () => {
      assertCurrent();
      if (forRemoteAgent) refuseWhileHeld();
      if (!deps.canRegister() || !peer || isScopedPeer(peer) || peer === client.getSelfDeviceId() ||
          (readOnly ? readControlForGuardedRequest() : settings.readDeviceLinkSettings()).disabledControlDeviceIds.includes(peer) ||
          access.deviceAccessGeneration(peer) !== deviceGeneration ||
          (readOnly && (remoteLinkCloseEpochs.get(peer) ?? 0) !== linkCloseEpoch) ||
          (forRemoteAgent && deps.profileHoldGeneration?.() !== holdGeneration))
        throwIpcError('PERMISSION_DENIED', 'Execution computer authorization changed or is unavailable');
    };
    assertOutbound();
    const controlGeneration = access.remoteControlAccessGeneration();
    const connection = client.connectionFor(peer);
    const connectionEpoch = connection.getConnectionEpoch();
    const peerLinkGeneration = client.getPeerLinkGeneration(peer);
    const assertDeliveryCurrent = () => {
      assertCurrent();
      if (!deps.canRegister() || !peer || isScopedPeer(peer) || peer === client.getSelfDeviceId() ||
          readControlForGuardedRequest().disabledControlDeviceIds.includes(peer) ||
          access.remoteControlAccessGeneration() !== controlGeneration ||
          access.deviceAccessGeneration(peer) !== deviceGeneration || !access.isControllerAccessAllowed(peer) ||
          (remoteLinkCloseEpochs.get(peer) ?? 0) !== linkCloseEpoch ||
          client.connectionFor(peer) !== connection || connection.getConnectionEpoch() !== connectionEpoch ||
          client.getPeerLinkGeneration(peer) !== peerLinkGeneration ||
          client.isOutboundExplicitlyClosed(peer))
        throwIpcError('PERMISSION_DENIED', 'Execution computer delivery is no longer authorized');
    };
    return Object.assign(assertOutbound, { assertDeliveryCurrent });
  }

  function invokeSameAccountDevice(...args: Parameters<typeof sendSameAccountRequest>) {
    return trackOutboundInvoke(() => sendSameAccountRequest(...args));
  }
  async function sendSameAccountRequest(
    peer: string,
    channel: string,
    args: unknown[],
    forRemoteAgent: boolean,
    assertRequestCurrent?: () => void,
    noResultCache?: boolean,
    cancelBeforeWrite?: AbortSignal,
    beforeDispatch?: () => void,
    onRequestWritten?: () => void,
    background = true,
  ) {
    deps.maintenance?.assertAccepting();
    const assertOutbound = captureSameAccountDeviceAccess(peer, forRemoteAgent);
    const check = () => { assertOutbound(); assertRequestCurrent?.(); };
    check();
    if (
      (channel === REMOTE_PLUGIN_CALL_INVOKE_CHANNEL || channel === 'local-db:sessions:get')
      && delegatedToDaemon
      && activeDaemonInboundBridge?.invokeOutbound
      && activeDaemonInboundBridge?.openOutboundLink
    ) {
      const bridge = activeDaemonInboundBridge;
      if (cancelBeforeWrite) {
        cancelBeforeWrite.throwIfAborted();
        if (!daemonOutboundLinks.has(peer)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
        }
      } else if (!daemonOutboundLinks.has(peer)) {
        const accepted = await bridge.openOutboundLink!(
          peer,
          {
            controllerName: deviceName(),
            protocolVersion: 1,
            appVersion: deps.version,
            capabilities: linkOpenCapabilities([CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1], false),
          },
          30_000,
          { preSend: check },
        );
        check();
        assertBackgroundLinkAccepted(accepted, {
          hasOutboundSubscriptions: () => false,
          closeLink: () => { daemonOutboundLinks.delete(peer); },
        });
        acceptedLinks.record(peer, accepted.capabilities);
        daemonOutboundLinks.add(peer);
      }
      check();
      let result: InvokeResultPayload;
      try {
        result = await trackOutboundInvoke(() =>
          bridge.invokeOutbound!(
            peer,
            { channel, args },
            resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
            { preSend: check, onRequestWritten },
          ),
        );
      } catch (err) {
        if (err instanceof DeviceLinkError && (err.code === 'LINK_NOT_OPEN' || err.code === 'NOT_CONNECTED')) {
          daemonOutboundLinks.delete(peer);
        }
        throw err;
      }
      return result;
    }
    if (cancelBeforeWrite) {
      cancelBeforeWrite.throwIfAborted();
      if (!client.isLinkReady(peer) || client.needsLinkRecovery(peer)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
      }
    } else if (channel === 'local-db:sessions:get' && (!client.isLinkReady(peer) || client.needsLinkRecovery(peer))) {
      await openBackgroundLink(peer, check);
    } else await openReceiptLink(peer);
    check();
    const result = await client.invoke(peer, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
      { preSend: check, background, noResultCache, cancelBeforeWrite, beforeDispatch, onRequestWritten });
    if (forRemoteAgent && channel === REMOTE_AGENT_CHANNEL && (args[0] as { op?: unknown } | null)?.op === 'poll') check();
    return result;
  }

  function assertPeerAccess(peer: string) {
    assertCurrent();
    if (!controllerAllowed(peer)) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }
  function assertResourceAccess(peer: string) {
    assertCurrent();
    if (!controllerAllowed(peer)) throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
  }
  const invokeCompanionAction: NonNullable<RemoteResourceProvider['invoke']> = (context, request) => {
    const invoke = deps.companionEntry?.invokeSettingsAction;
    if (!invoke) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Unknown buddy action');
    const assertAccess = captureResourceAccess(context.controllerDeviceId, true);
    assertAccess();
    return invoke(context, request, assertAccess);
  };
  const telegram = createTelegramRemoteControl(
    () => current() ? deps.telegram?.source() ?? null : null,
    () => current() ? deps.telegram?.officialStatus?.() : undefined,
  );
  if (deps.telegram || deps.groupBotSettings) {
    const im = deps.telegram;
    const requireDiscord = () => {
      const discord = deps.discord?.();
      if (!discord) throwIpcError('PRECONDITION_FAILED', 'Discord is unavailable');
      return discord;
    };
    const editDiscordChannels: BotSettingsOpHandler = async call => {
      const access = call.args.access;
      if (!access || typeof access !== 'object' || Array.isArray(access))
        throwIpcError('INVALID_PARAMS', 'Invalid Discord channel access');
      const assertAccess = captureControllerAccess(call.controllerDeviceId, true);
      return requireDiscord().setChannelAccess(call.args.connectionId, access, () => {
        call.assertCurrent();
        assertAccess();
      });
    };
    const groupOps = deps.groupBotSettings
      ? createBotGroupSettingsOps(deps.groupBotSettings)
      : {};
    const guardedGroupOps: Partial<Record<keyof typeof groupOps, BotSettingsOpHandler>> = {};
    for (const [op, handler] of Object.entries(groupOps) as Array<[keyof typeof groupOps, BotSettingsOpHandler]>) {
      const isWrite = op === 'groupSettings.set' || op === 'groupSettings.resumeGuests';
      guardedGroupOps[op] = async call => {
        const assertAccess = captureControllerAccess(call.controllerDeviceId, isWrite);
        assertAccess();
        return handler({
          ...call,
          assertCurrent: () => {
            call.assertCurrent();
            assertAccess();
          },
        });
      };
    }
    const management = createBotRemoteSettingsHost({
      owner: () => owner,
      readOfficialTelegram: im?.officialStatus,
      isOwnerCurrent: expected => expected === owner && current(),
      controllerAllowed,
      botVisible: deps.groupBotSettings ? botId => deps.groupBotSettings!.isBotVisible(botId) : async () => false,
      ops: {
        ...(im ? createBotImDiscoveryOps(() => im.listAdoptable()) : {}),
        ...(im && deps.discord ? {
          'channels.im.personalDiscord.status': async () => requireDiscord().readStatus(),
          'channels.im.personalDiscord.listChannels': async call => requireDiscord().listChannels(call.args.connectionId),
          'channels.im.personalDiscord.setChannelAccess': editDiscordChannels,
        } : {}),
        ...guardedGroupOps,
      },
    });
    const collection = createTeammatesCollection({ settings: true,
      create: deps.companionEntry?.collection.actions?.some(action => action.id === 'open-create') === true });
    resources.register({
      collection,
      list: (context, request) => deps.companionEntry?.list(context, request)
        ?? Promise.resolve({ collectionId: collection.id, revision: '', items: [] }),
      ...(deps.companionEntry?.get ? { get: (context, request) => deps.companionEntry!.get!(context, request) } : {}),
      invoke: (context, request) => request.actionId === BOT_SETTINGS_ACTION_ID
        ? management.invoke(context, request) : invokeCompanionAction(context, request),
    });
  } else if (deps.companionEntry) {
    resources.register({ ...deps.companionEntry,
      ...(deps.companionEntry.invokeSettingsAction ? { invoke: invokeCompanionAction } : {}),
    });
  }

  function captureControllerAccess(peer: string, write: boolean, assertAccess = assertPeerAccess) {
    const generation = access.remoteControlAccessGeneration();
    const deviceGeneration = access.deviceAccessGeneration(peer);
    return () => {
      assertAccess(peer);
      if (write) refuseWhileHeld();
      if (access.remoteControlAccessGeneration() !== generation || access.deviceAccessGeneration(peer) !== deviceGeneration)
        throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
    };
  }
  const captureResourceAccess = (peer: string, write: boolean) => captureControllerAccess(peer, write, assertResourceAccess);
  const sessionControls = registerDeviceSessionControls({
    registry, holdGeneration: deps.profileHoldGeneration, controller: remoteResourceContext, captureAccess: captureResourceAccess,
  });
  if (deps.botProfiles) {
    const profiles = deps.botProfiles;
    const bindProfile = (channel: keyof typeof profiles, write: boolean) => async (args: unknown[]) => {
      const { controllerDeviceId } = remoteResourceContext(channel);
      const check = captureResourceAccess(controllerDeviceId, write);
      check();
      const result = await profiles[channel](args, check);
      check();
      return result;
    };
    registry.register('local-db:bots:get', bindProfile('local-db:bots:get', false));
    registry.register('local-db:bots:list', bindProfile('local-db:bots:list', false));
    registry.register('local-db:bots:dm-thread:ensure', bindProfile('local-db:bots:dm-thread:ensure', true));
    registry.register('local-db:bots:dm-thread:list', bindProfile('local-db:bots:dm-thread:list', false));
  }
  const groupEntry = deps.groupEntry?.(captureResourceAccess, groupId => {
    const topic = botGroupViewTopic(groupId);
    return getControllersForTopic(topic).some(peer =>
      controllerHasTopic(peer, topic) && controllerAllowed(peer) && !offlineControllers.has(peer));
  });
  if (groupEntry) resources.register({
    collection: groupEntry.collection,
    async list(context, request) {
      const assertAccess = captureResourceAccess(context.controllerDeviceId, false);
      assertAccess();
      const result = await groupEntry.list(context, request);
      assertAccess();
      return result;
    },
    async get(context, request) {
      const assertAccess = captureResourceAccess(context.controllerDeviceId, false);
      assertAccess();
      if (!groupEntry.get) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Group detail is unavailable');
      const result = await groupEntry.get(context, request);
      assertAccess();
      return result;
    },
    async invoke(context, request) {
      const assertAccess = captureResourceAccess(context.controllerDeviceId, true);
      assertAccess();
      if (!groupEntry.invoke) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Group management is unavailable');
      const result = await groupEntry.invoke(context, request);
      assertAccess();
      return result;
    },
  });
  for (const provider of [deps.piKernel, companionImportResource]) {
    if (!provider) continue;
    resources.register({
      collection: provider.collection,
      async list(context, request) {
        const assertAccess = captureResourceAccess(context.controllerDeviceId, false); assertAccess();
        const result = await provider.list(context, request); assertAccess(); return result;
      },
      ...(provider.get ? { get: async (context: any, request: any) => {
        const assertAccess = captureResourceAccess(context.controllerDeviceId, false); assertAccess();
        const result = await provider.get!(context, request); assertAccess(); return result;
      } } : {}),
      ...(provider.invoke ? { invoke: async (context: any, request: any) => {
        const assertAccess = captureResourceAccess(context.controllerDeviceId, true); assertAccess();
        const result = await provider.invoke!({ ...context, assertWrite: assertAccess }, request); assertAccess(); return result;
      } } : {}),
    });
  }
  if (deps.makerMemory) {
    const provider = deps.makerMemory;
    resources.register({
      collection: provider.collection,
      async list(context, request) {
        const assertAccess = captureResourceAccess(context.controllerDeviceId, false); assertAccess();
        const result = await provider.list(context, request); assertAccess(); return result;
      },
      ...(provider.invoke ? { invoke: async (context, request) => {
        const write = request.actionId === MAKER_MEMORY_REMOTE_ACTION.UPDATE
          || request.actionId === MAKER_MEMORY_REMOTE_ACTION.DELETE;
        const assertAccess = captureResourceAccess(context.controllerDeviceId, write); assertAccess();
        const result = await provider.invoke!(write ? { ...context, assertWrite: assertAccess } : context, request);
        assertAccess();
        return result;
      } } : {}),
    });
  }
  const workerCollaboration = createDeviceLinkWorkerCollaboration({
    profileDir: deps.profileDir,
    getOrca: () => deps.getOrca?.() ?? null,
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    held: () => Boolean(deps.profileHold?.() || deps.businessWriteHold?.()),
    assertCurrent,
    refuseWhileHeld,
    captureControllerAccess: (peer, write) => captureControllerAccess(peer, write),
  });
  registry.register(ORCA_WORKER_ROLES_GET, args => workerCollaboration.workerRolesGet(args));
  registry.register(ORCA_WORKER_ROLES_APPLY, args => workerCollaboration.workerRolesApply(args));
  registry.register('desktop-cmd:run', ([raw]) => workerCollaboration.desktopCmdRun(raw));
  deps.getOrca?.()?.register({
    handle(channel, handler) {
      const project = channel === 'maker:worker:project-context';
      const readOnly = project || channel === ORCA_EXECUTION_DEVICES_CHANNEL || channel === MAKER_INVOKE.WORKER_LIST || channel.startsWith('local-db:orca-workflows:');
      registry.register(channel, async args => {
        const caller = getDeviceLinkInvokeContext();
        if (!caller || caller.sharedTask) throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
        const readPreference = channel === ORCA_WORKER_PERMISSION_PREFERENCE && args.length === 0;
        const checkPeer = captureControllerAccess(caller.controllerDeviceId, !readOnly && !readPreference);
        const assertAccess = () => {
          if (project || isOrcaMemberWrite(channel)) {
            if (!caller.assertOrcaMemberAccess) throwIpcError('PERMISSION_DENIED', 'Missing controller connection');
            caller.assertOrcaMemberAccess();
          }
          checkPeer();
        };
        assertAccess();
        const orca = deps.getOrca?.();
        if (!orca) throwIpcError('PRECONDITION_FAILED', 'Collaboration is unavailable');
        const result = await orca.controllerInvoke(assertAccess, () => handler(undefined, ...args));
        assertAccess();
        return result;
      });
    },
  });
  registry.register(ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, async () => {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'This execution host does not support remote Worker worktrees');
  });
  registry.register(ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, async ([raw]) => {
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'Same-account execution device required');
    const assertAccess = captureControllerAccess(caller.controllerDeviceId, true);
    assertAccess();
    const orca = deps.getOrca?.();
    if (!orca) throwIpcError('PRECONDITION_FAILED', 'Collaboration is unavailable');
    return orca.controllerInvoke(assertAccess, () => orca.handleRemoteWorkerBridge(raw, {
      controllerDeviceId: caller.controllerDeviceId,
    }));
  });
  const handoff = deps.sessionHandoff?.(id => id === client.getSelfDeviceId());
  if (handoff) {
    registerSessionHandoffHandlers(ipcRegistry, {
      ...handoff,
      movedTask: movedTaskRejection,
      captureAccess: (peer, write = true) => {
        assertPeerAccess(peer);
        if (write) refuseWhileHeld();
        const generation = access.remoteControlAccessGeneration();
        const deviceGeneration = access.deviceAccessGeneration(peer);
        return () => {
          assertPeerAccess(peer);
          if (generation !== access.remoteControlAccessGeneration() ||
              deviceGeneration !== access.deviceAccessGeneration(peer)) {
            throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
          }
        };
      },
      validate: (peer, input, assertAccess, explainSourceControlDisabled) => {
        const assertValidationAccess = () => {
          assertAccess?.();
          if (!input.release) {
            refuseWhileHeld();
            deps.maintenance?.assertAccepting();
          }
        };
        assertValidationAccess();
        return verifyTaskActionReceiptRemotely(async () => {
          await openReceiptLink(peer);
          const args = [{ action: 'validate-task-action', ...input }];
          const response = await trackOutboundInvoke(() => client.invoke(peer, { channel: DL_SESSION_HANDOFF_CHANNEL, args },
            resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, args, 'desktop'),
            { preSend: assertValidationAccess, background: true }));
          assertValidationAccess();
          return response;
        }, input.release, explainSourceControlDisabled);
      },
    });
    const readWorkerModels: NonNullable<OrcaRemoteWorkerHostDeps['readModels']> = async request => {
      assertCurrent();
      const agentDeviceId = request.agentDeviceId === 'local' || request.agentDeviceId === client.getSelfDeviceId()
        ? null : request.agentDeviceId;
      if (agentDeviceId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Choose this computer for the Worker Agent');
      const result = await handoff.readModels({ ...request, agentDeviceId });
      assertCurrent();
      return result;
    };
    const bindWorker = deps.remoteWorker;
    if (bindWorker) {
      const routes = [
        [ORCA_REMOTE_WORKER_CAPS_CHANNEL, 'caps', false],
        [ORCA_REMOTE_WORKER_MODELS_CHANNEL, 'models', false],
        [ORCA_REMOTE_WORKER_OPEN_CHANNEL, 'open', true],
        [ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, 'archive', true],
        [ORCA_REMOTE_WORKER_RELEASE_CHANNEL, 'release', true],
      ] as const;
      for (const [channel, method, write] of routes) {
        registry.register(channel, async ([raw]) => {
          const caller = getDeviceLinkInvokeContext();
          if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
            throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
          const assertAccess = captureControllerAccess(caller.controllerDeviceId, write);
          assertAccess();
          let writeStarted = false;
          const receiver = bindWorker({
            caller, assertAccess, onWriteStarted: () => { writeStarted = true; },
            isSelfDeviceId: id => id === client.getSelfDeviceId(), readModels: readWorkerModels,
          });
          if (!receiver) throwIpcError('PRECONDITION_FAILED', 'Worker service is unavailable');
          try {
            const result = method === 'caps' ? receiver.caps() : await receiver[method](raw);
            assertAccess();
            return result;
          } catch (error) {
            if (writeStarted) throw new Error('[DELIVERY_UNKNOWN] Worker update was not confirmed. Check the existing task.');
            throw error;
          }
        });
      }
    } else {
      const models = createRemoteWorkerModelsHandler({ getCaller: getDeviceLinkInvokeContext, readModels: readWorkerModels });
      registry.register(ORCA_REMOTE_WORKER_MODELS_CHANNEL, ([raw]) => models(raw));
    }
  }
  const worktreeCompensationRegistry: IpcHandlerRegistry = {
    handle: (channel, handler) => registry.register(channel, withWorktreeReplyIdentity(async (args: unknown[]) => handler(undefined, ...args))),
  };
  registerPrecreatedWorktreeDiscardHandler(worktreeCompensationRegistry, {
    assertCaller: () => { refuseWhileHeld(); assertCurrent(); },
    captureWriteScope: captureDeviceWorktreeWrite,
    withSessionLock: (sessionId, task) => withSendToSessionLock(sessionId, async () => {
      refuseWhileHeld();
      assertCurrent();
      return task();
    }),
    isSessionClaimed: async sessionId => {
      refuseWhileHeld();
      assertCurrent();
      return deps.isSessionClaimed(sessionId);
    },
    discard: worktrees.discardPrecreatedWorktree,
    discardByRecoveryKey: worktrees.discardPrecreatedWorktreeByRecoveryKey,
    cancel: worktrees.cancelPrecreatedWorktree,
    reclaimFailedCreate: worktrees.reclaimFailedCreate,
  });
  registerMakerSessionSendHandler(ipcRegistry, {
    captureNewInput: deps.captureNewInput,
    sendToAgentAccepted: async (sessionId, message, createOpts, sendOpts) => {
      refuseWhileHeld();
      if (!sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
      const result = await deps.send(sessionId, message, createOpts,
        stampDirectSendSourceDevice(sendOpts, readDeviceLinkInvokeSourceDevice()));
      assertCurrent();
      return result;
    },
    assertRemoteInputControlBoundary: (sessionId, opts) => deps.assertRemoteInputControlBoundary(sessionId, opts),
  });
  registry.register(MAKER_INVOKE.SET_EXTRA_DIRS, async ([sessionId, dirs]) => {
    refuseWhileHeld();
    if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    if (!Array.isArray(dirs)) throwIpcError('INVALID_PARAMS', 'dirs must be an array');
    const result = await deps.setExtraDirs(sessionId, dirs);
    const applied = Array.isArray(result) ? result : result?.dirs;
    if (Array.isArray(applied)) {
      dispatch.markRemoteSettingPersistedInsideHandler(applied);
      return applied;
    }
    return result;
  });
  registry.register(MAKER_INVOKE.SET_EFFORT, ([sessionId, effort, options]) =>
    call('/api/sessions/set-effort', options !== undefined ? { sessionId, effort, options } : { sessionId, effort }));
  registry.register(MAKER_INVOKE.SET_PERMISSION_MODE, ([sessionId, mode]) => call('/api/sessions/set-permission-mode', { sessionId, mode }));
  registry.register(MAKER_INVOKE.SET_PLAN_MODE, ([sessionId, enabled]) => call('/api/sessions/set-plan-mode', { sessionId, enabled }));
  registry.register(MAKER_INVOKE.SET_FAST_MODE, ([sessionId, fastMode]) => call('/api/sessions/set-fast-mode', { sessionId, fastMode }));
  registry.register(MAKER_INVOKE.SET_THINKING_ENABLED, ([sessionId, enabled]) => call('/api/sessions/set-thinking-enabled', { sessionId, enabled }));
  const publishDefaults = async () => {
    deps.publish?.({
      type: 'new_maker_defaults_changed',
      defaults: await getHostNewMakerDefaultsByVendor(),
      ownerStamp: getActiveDataOwnerPushStamp(),
    });
  };
  registry.register(MAKER_INVOKE.SET_SESSION_MODEL_PREF, async ([pref]) => {
    refuseWhileHeld();
    assertCurrent();
    const caller = assertSameAccountDraftCaller();
    if (!caller) throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    if (!deps.applySessionModelPreference) throwIpcError('UNSUPPORTED_CAPABILITY', 'Preference writer unavailable');
    const assertAccess = captureControllerAccess(caller.controllerDeviceId, false);
    await deps.applySessionModelPreference(pref, {
      owner: getActiveDataOwnerPushStamp(), signal: AbortSignal.timeout(10_000), assertAccess,
    });
  });
  registry.register(MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF, async ([pref]) => {
    refuseWhileHeld();
    const result = await applyHostNewMakerDraftPref(pref, refuseWhileHeld);
    assertCurrent();
    await publishDefaults();
    return result;
  });
  registry.register(MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_PREF, async ([pref]) => {
    refuseWhileHeld();
    const result = await applyHostNewMakerWorktreePref(pref, refuseWhileHeld);
    assertCurrent();
    await publishDefaults();
    return result;
  });
  const branchPrefOwnerStamps = new WeakMap<object, ReturnType<typeof getActiveDataOwnerPushStamp>>();
  registerNewMakerWorktreeBranchPreferenceHandler(ipcRegistry, {
    isDeviceLinkInvoke,
    assertTrustedCaller: () => throwIpcError('PERMISSION_DENIED', 'Trusted Cindy caller required'),
    getPreference: async baseRepo => {
      assertCurrent();
      const preference = await getNewMakerWorktreeBranchPreference(baseRepo);
      assertCurrent();
      return preference;
    },
    applyPreference: async input => {
      const ownerStamp = getActiveDataOwnerPushStamp();
      const admission = captureHostTaskWriteAdmission({
        readOwnerStamp: getActiveDataOwnerPushStamp,
        isOwnerBoundaryPending: isAppSessionBoundaryPending,
        profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
        assertWritable: () => { assertCurrent(); refuseWhileHeld(); },
      }, { owner: ownerStamp });
      admission();
      const snapshot = await applyNewMakerWorktreeBranchPreference(input, admission);
      admission();
      assertCurrent();
      branchPrefOwnerStamps.set(snapshot, ownerStamp);
      return snapshot;
    },
    broadcast: (_channel, snapshot) => {
      const ownerStamp = branchPrefOwnerStamps.get(snapshot);
      branchPrefOwnerStamps.delete(snapshot);
      deps.publish?.({
        type: 'new_maker_worktree_branch_changed',
        snapshot,
        ...(ownerStamp ? { ownerStamp } : {}),
      });
    },
  });
  registry.register(MAKER_INVOKE.GIT_SAFETY_GET, () => {
    assertCurrent();
    return readGitSafetyWire();
  });
  const createSessionWithBackfill = async (
    input: unknown,
    scope: ReturnType<typeof captureDeviceWorktreeWrite>,
    onOutcome?: (outcome: HostRuntimeSessionCreateOutcome) => void,
  ) => {
    const body = requireObject(input);
    const requestedId = typeof body.id === 'string' && body.id ? body.id : null;
    const create = async () => {
      scope.assertWriteAllowed();
      const result = await deps.createRuntimeSession(input, scope.assertWriteAllowed, onOutcome) as { sessionId?: unknown };
      if (typeof result?.sessionId === 'string') {
        try { await worktrees.backfillWorktreePath(result.sessionId, scope.assertWriteAllowed); }
        catch (error) { log.warn('Worktree path backfill failed', error); }
      }
      assertCurrent();
      return result;
    };
    return requestedId ? withSendToSessionLock(requestedId, create) : create();
  };
  registry.register('maker:create-session', ([input]) =>
    createSessionWithBackfill(input, captureDeviceWorktreeWrite()));
  const routeI18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  registry.register(CREATE_SESSION_AND_ENQUEUE_CHANNEL, async ([rawRequest]) => {
    const scope = captureDeviceWorktreeWrite();
    let closeCreatedRuntime: (() => Promise<void>) | undefined;
    return runSessionCreateAndEnqueue(
      rawRequest,
      createDispatchBackedSessionCreateAndEnqueuePorts({
        modelGroupNoteText: {
          t: (key, locale) => routeI18n.t(key, locale),
          locale: () => routeI18n.getResolvedMainLocale(),
          locationName: (id, locale) => dispatch.getControllerDisplayName(id) || routeI18n.t('bots.cloud.unknownDevice', locale),
        },
        assertOwnerCurrent: () => {
          assertCurrent();
          scope.assertWriteAllowed();
        },
        getExistingSession: async (sessionId) => {
          const snapshot = await getSessionRowSnapshotStrict(sessionId);
          if (!snapshot) return null;
          if (snapshot.status === 'deleted') {
            return { id: sessionId, status: 'deleted' };
          }
          const detail = await registry.dispatch('local-db:sessions:get', [sessionId]).catch(async (error) => {
            assertCurrent();
            const recheck = await getSessionRowSnapshotStrict(sessionId);
            if (!recheck) return null;
            if (recheck.status === 'deleted') return { id: sessionId, status: 'deleted' };
            throw error;
          });
          return detail && typeof detail === 'object' && !Array.isArray(detail)
            ? (detail as Record<string, unknown> & { id: string })
            : null;
        },
        dispatchLocal: (channel, args) => registry.dispatch(channel, args),
        getWorktreeBranchPref: async (baseRepo) =>
          (await getNewMakerWorktreeBranchPreference(baseRepo)) as Record<string, unknown> | null,
        getWorktreeProvisioning: () => deps.getWorktreeProvisioning?.() ?? null,
        hasAcceptedInput: async (sessionId, clientId) => {
          if (!deps.hasKnownInput) {
            throwIpcError(
              'INTERNAL',
              'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: input queue state unavailable',
            );
          }
          return deps.hasKnownInput(sessionId, clientId);
        },
        hasLiveSessionInput: (sessionId) =>
          deps.sessionInTurn(sessionId) ||
          deps.hasPendingQueuedWork?.(sessionId) === true ||
          deps.hasQueuedItems?.(sessionId) === true,
        createSession: async (opts) => {
          let created: boolean | undefined;
          closeCreatedRuntime = undefined;
          const raw = await createSessionWithBackfill(opts, scope, (outcome) => {
            created = outcome.created;
            closeCreatedRuntime = outcome.closeCreatedRuntime;
          });
          const rec = raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : undefined;
          return {
            sessionId: typeof rec?.sessionId === 'string' && rec.sessionId ? rec.sessionId : String(opts.id ?? ''),
            ...(typeof rec?.agentKind === 'string' && rec.agentKind ? { agentKind: rec.agentKind } : {}),
            ...(typeof rec?.workDir === 'string' && rec.workDir ? { workDir: rec.workDir } : {}),
            ...(rec?.session && typeof rec.session === 'object' && !Array.isArray(rec.session)
              ? { session: rec.session as Record<string, unknown> }
              : {}),
            ...(created !== undefined ? { created } : {}),
          };
        },
        deleteUnsentSession: async (sessionId) => {
          const hasLiveInput = () =>
            deps.sessionInTurn(sessionId) ||
            deps.hasPendingQueuedWork?.(sessionId) === true ||
            deps.hasQueuedItems?.(sessionId) === true;
          return withSendToSessionLock(sessionId, async () => {
            const canRollback = () => {
              assertCurrent();
              scope.assertWriteAllowed();
              return !hasLiveInput();
            };
            if (!canRollback()) return false;
            const executeDelete = async () => {
              const deleted = Boolean(await deleteUnsentSessionRow(
                sessionId,
                undefined,
                () => {
                  assertCurrent();
                  scope.assertWriteAllowed();
                },
                () => !hasLiveInput(),
              ));
              if (deleted && closeCreatedRuntime) {
                const close = closeCreatedRuntime;
                closeCreatedRuntime = undefined;
                try {
                  assertCurrent();
                  scope.assertWriteAllowed();
                  await close();
                } catch (error) {
                  log.warn('Failed to close rolled-back runtime session', { sessionId, error });
                }
              }
              return deleted;
            };
            if (deps.withTaskInputSuspended) {
              return (await deps.withTaskInputSuspended([sessionId], executeDelete, canRollback)) === true;
            }
            return executeDelete();
          });
        },
      }),
    );
  });
  registry.register(MAKER_INVOKE.CLOSE_SESSION, async ([sessionId, opts]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    refuseWhileHeld();
    await deps.closeRuntimeSession(sessionId, opts);
    assertCurrent();
  });
  registry.register(MAKER_INVOKE.SCAN_AT_RESOURCES, ([kind, input]) => {
    const { controllerDeviceId } = remoteResourceContext(MAKER_INVOKE.SCAN_AT_RESOURCES);
    return deps.atContext(captureResourceAccess(controllerDeviceId, false)).scan(kind, input);
  });
  registry.register(MAKER_INVOKE.GET_CONTEXT_USAGE, ([id, options]) => {
    const source = getDeviceLinkInvokeContext();
    if (!source) throwIpcError('PERMISSION_DENIED', 'Device link required');
    const check = source.sharedTask
      ? createSharedTaskContextUsageGuard(source.sharedTask, requireString(id, 'sessionId')).assertCurrent
      : captureControllerAccess(source.controllerDeviceId, true);
    return deps.atContext(() => { assertCurrent(); check(); }).usage(id, !!source.sharedTask || options != null);
  });
  if (deps.deleteMessage) registry.register(MAKER_INVOKE.DELETE_MESSAGE, async ([sid, cid]) => {
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId)) throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    if (typeof sid !== 'string' || !sid || typeof cid !== 'string' || !cid) throwIpcError('INVALID_PARAMS', 'Invalid message');
    const assert = caller.assertMessageDeleteAccess;
    if (!assert) throwIpcError('PERMISSION_DENIED', 'Missing message delete admission');
    const recheck = async () => {
      assert();
      const visibility = await readRemoteBotSessionAccess(sid, 'session');
      if (visibility !== 'ordinary' && visibility !== 'visible') throwIpcError('NOT_FOUND', 'Session does not exist');
      assert();
    };
    await recheck();
    return deps.deleteMessage!(sid, cid, { assert, recheck });
  });
  registry.register(MAKER_INVOKE.ABORT_SESSION, ([sessionId]) => deps.abortRuntimeSession(sessionId));
  registry.register(SESSION_DELETE_STATUS_CHANNEL, async args => {
    assertCurrent();
    const result = await readRemoteSessionDeletionStatus(args);
    assertCurrent();
    return result;
  });
  registry.register('local-db:sessions:patch-meta', async ([id, rawPatch, titleOptions]) => {
    assertCurrent();
    const sessionId = requireString(id, 'id');
    const raw = requireObject(rawPatch, 'patch');
    const completion = resolveInboxCompletionIntent(raw, getDeviceLinkInvokeContext(), deps.inboxCompletion);
    if (completion) {
      const assertController = captureControllerAccess(completion.controllerDeviceId, true, peer => {
        if (!current()) throwIpcError('OWNER_CHANGED', 'Host account changed');
        if (!controllerAllowed(peer)) throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
      });
      const holdGeneration = deps.profileHoldGeneration?.();
      const result = await completeHostInboxSession(sessionId, {
        ...completion.complete,
        assertAccess: () => {
          assertController();
          if (deps.profileHoldGeneration?.() !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Host profile hold changed');
        },
        isBusyForArchive: deps.isBusyForProjectArchive,
        acknowledgeAttention: taskId => activityTracker.acknowledgeRead(
          taskId,
          'explicit',
          undefined,
          { allowUnversionedManualUnread: true },
        ),
        publish: event => deps.publish?.(event),
        schedules: deps.schedules,
      });
      if (!result.ok && result.errorCode === 'OWNER_CHANGED') {
        throwIpcError('OWNER_CHANGED', 'Host account changed before inbox completion');
      }
      if (!result.ok && result.errorCode === 'REMOTE_RESULT_UNKNOWN') {
        throwIpcError('REMOTE_RESULT_UNKNOWN', 'Inbox completion result cannot be confirmed');
      }
      return result;
    }
    for (const key of Object.keys(raw)) {
      if (!REMOTE_EDITABLE_META.has(key)) throwIpcError('INVALID_PARAMS', `field not allowed in patch-meta: ${key}`);
    }
    const { discardWorktreeChanges, deleteTarget, archiveSideChatParentId, ...patch } = raw;
    if ('archiveSideChatParentId' in raw) {
      if (typeof archiveSideChatParentId !== 'string' || !archiveSideChatParentId
        || patch.status !== 'archived' || Object.keys(raw).length !== 2) {
        throwIpcError('INVALID_PARAMS', 'Invalid linked follow-up archive intent');
      }
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Linked side-chat archive is not supported on the Node Host');
    }
    if (discardWorktreeChanges !== undefined) {
      if (discardWorktreeChanges !== true || patch.status !== 'archived') {
        throwIpcError('INVALID_PARAMS', 'discardWorktreeChanges requires status archived');
      }
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Discarding worktree changes on archive is not supported on the Node Host');
    }
    if (deleteTarget !== undefined && ((deleteTarget !== 'side-chat' && deleteTarget !== 'task') || patch.status !== 'deleted')) {
      throwIpcError('INVALID_PARAMS', 'deleteTarget requires status deleted');
    }
    if (patch.status !== undefined && patch.status !== 'active' && patch.status !== 'archived' && patch.status !== 'deleted') {
      throwIpcError('INVALID_PARAMS', `invalid status: ${String(patch.status)}`);
    }
    if (patch.title !== undefined && typeof patch.title !== 'string') {
      throwIpcError('INVALID_PARAMS', 'title must be a string');
    }
    const remoteTitle = readRemoteTitle(patch, titleOptions);
    const update = () => call('/api/sessions/update', { sessionId, patch, ...(deleteTarget ? { deleteTarget } : {}), ...(remoteTitle ? { remoteTitle } : {}) });
    if (patch.status !== 'deleted') return update();
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    const assertSessionDeleteAccess = captureControllerAccess(caller.controllerDeviceId, true);
    assertSessionDeleteAccess();
    return runDeviceLinkInvokeContext({ ...caller, assertSessionDeleteAccess }, update);
  });
  registry.register(PROJECT_ARCHIVE_CHANNEL, ([input]) => {
    if ((input as { operation?: unknown } | null)?.operation === 'apply') refuseWhileHeld();
    return runProjectArchive(input, true, {
      withLock: withSendToSessionLock,
      busy: deps.isBusyForProjectArchive,
      write: async (sessionId, status, beforeWrite, projectGuard) => {
        beforeWrite();
        assertCurrent();
        refuseWhileHeld();
        const client = getDbClient();
        if (status === 'archived') {
          await client.tx('sessions.setTerminalStatus', { sessionId, status, projectGuard });
        } else {
          await client.tx('sessions.setStatus', { sessionIds: [sessionId], status, projectGuard });
        }
        assertCurrent();
        deps.onProjectTaskStatus(sessionId, status === 'active' ? { status, lastTurnInboxPolicy: null } : { status });
      },
    });
  });
  if (deps.autoTitle) {
    const autoTitle = deps.autoTitle;
    registry.register(MAKER_INVOKE.GENERATE_TITLE, async ([rawRequest]) => {
      assertCurrent();
      refuseWhileHeld();
      const result = await autoTitle.generateTitle(rawRequest);
      assertCurrent();
      return result;
    });
    registry.register(MAKER_INVOKE.REGENERATE_TITLE, async ([rawRequest]) => {
      assertCurrent();
      refuseWhileHeld();
      const result = await autoTitle.regenerateTitle(rawRequest);
      assertCurrent();
      return result;
    });
  }
  registry.register(MAKER_INVOKE.SET_MODEL, async ([sessionId, model, wireProviderId, revision, wireSelection]) => {
    const { providerId, selection } = normalizeDeviceLinkSetModelWireArgs(true,
      deviceLinkInvokeControllerSupports(CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1),
      wireProviderId, revision, wireSelection);
    if (selection && typeof selection === 'object' && 'confirmedContextWindow' in selection) {
      throw new Error('[PRECONDITION_FAILED] remote model-window confirmation is unsupported');
    }
    const context = getDeviceLinkInvokeContext();
    if (!context || readDeviceLinkModelSelectionOrigin() !== 'owner') {
      throw new Error('[PRECONDITION_FAILED] remote model selection requires an owner controller');
    }
    if (typeof model !== 'string' || (providerId !== undefined && providerId !== null && typeof providerId !== 'string')) {
      throw new Error('[INVALID_PARAMS] invalid model or provider');
    }
    const assertSessionModelSelectionAccess = captureControllerAccess(context.controllerDeviceId, true);
    assertSessionModelSelectionAccess();
    const result = await runDeviceLinkInvokeContext({ ...context, assertSessionModelSelectionAccess }, () =>
      call('/api/sessions/set-model', { sessionId, model, providerId, revision, selection }));
    if (result && typeof result === 'object') dispatch.markRemoteSettingPersistedInsideHandler(result);
    return result;
  });
  registry.register(MAKER_INVOKE.SWITCH_SESSION_AGENT, ([sessionId, targetAgentKind, model, providerId, effort, fastMode, options, thinking]) => {
    if (options && typeof options === 'object') {
      if ('confirmedContextWindow' in options) {
        throw new Error('[PRECONDITION_FAILED] remote model-window confirmation is unsupported');
      }
      if ('agentDeviceId' in options) {
        assertCreateRemoteTargetSupported({ agentDeviceId: options.agentDeviceId, agentKind: targetAgentKind });
      }
    }
    if (typeof model !== 'string' || !model.trim() ||
        (providerId !== null && providerId !== undefined && typeof providerId !== 'string')) {
      throw new Error('[INVALID_PARAMS] invalid model or provider');
    }
    if (readDeviceLinkModelSelectionOrigin() !== 'owner') {
      throw new Error('[PRECONDITION_FAILED] remote agent switching requires an owner controller');
    }
    return call('/api/sessions/switch-agent', { sessionId, targetAgentKind, model, providerId, effort, fastMode,
      options, thinking });
  });
  registry.register(MAKER_INVOKE.GET_SESSION_AGENT_SWITCH_INTENT, async ([sessionId]) => {
    const intent = await call('/api/sessions/agent-switch-intent', { sessionId });
    if (intent && typeof intent === 'object'
      && (intent as { targetAgentKind?: unknown }).targetAgentKind === 'acp'
      && !deviceLinkInvokeControllerSupports(CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1)) {
      return null;
    }
    return intent;
  });
  registry.register('model-groups:route-note', ([raw]) => {
    refuseWhileHeld();
    if (readDeviceLinkModelSelectionOrigin() !== 'owner') {
      throwIpcError('PRECONDITION_FAILED', 'model group route notes require an owner controller');
    }
    return call('/api/model-groups/route-note', raw ?? {});
  });
  registry.register('maker:session:prewarm', async ([id, input]) => {
    assertCurrent();
    if (readDeviceLinkModelSelectionOrigin() !== 'owner') throw new Error('[PRECONDITION_FAILED] Task owner required');
    const request = input as { purpose?: string; workingDir?: string; pendingPiRoute?: unknown; model?: unknown } | null;
    if (request?.purpose !== 'pi-skill-dispatch') return { accepted: false };
    refuseWhileHeld();
    if (typeof id !== 'string' || !id || typeof request.workingDir !== 'string' || !request.workingDir)
      throw new Error('[INVALID_PARAMS] Session and working directory required');
    const pending = request.pendingPiRoute;
    if ('confirmedContextWindow' in request || (pending && typeof pending === 'object' && 'confirmedContextWindow' in pending)) {
      throw new Error('[PRECONDITION_FAILED] remote model-window confirmation is unsupported');
    }
    if (pending !== undefined && (!pending || typeof pending !== 'object' || Array.isArray(pending)
      || ('agentDeviceId' in pending && pending.agentDeviceId != null)
      || typeof request.model !== 'string' || !request.model)) throw new Error('[INVALID_PARAMS] Unsupported Pi route');
    const nextInputChars = pending && typeof pending === 'object' && 'nextInputChars' in pending
      ? pending.nextInputChars : undefined;
    if (nextInputChars !== undefined && (typeof nextInputChars !== 'number' || !Number.isSafeInteger(nextInputChars) || nextInputChars < 0)) {
      throw new Error('[INVALID_PARAMS] Invalid next input size');
    }
    const route = pending !== undefined
      ? { model: request.model as string, ...(nextInputChars !== undefined ? { nextInputChars } : {}) }
      : undefined;
    await deps.preparePiSkillRuntime(id, request.workingDir, route);
    refuseWhileHeld();
    assertCurrent();
    return { accepted: true, piRuntimePrepared: true, ...(route ? { pendingRouteApplied: true } : {}) };
  });
  if (deps.mcpApps) registry.register(MCP_APPS_INVOKE, async ([sessionId, input]) => {
    refuseWhileHeld();
    const source = getDeviceLinkInvokeContext();
    if (!source || source.sharedTask) throw new Error('[PRECONDITION_FAILED] MCP_APP_OWNER_ONLY');
    if (typeof sessionId !== 'string' || (input && typeof input === 'object' && 'deviceId' in input))
      throw new Error('[INVALID_PARAMS] MCP_APP_INVALID_REQUEST');
    appCallers.add(source.controllerDeviceId);
    return deps.mcpApps!.invoke(`device:${source.controllerDeviceId}`, sessionId, input);
  });
  const invoke = async (channel: string, args: unknown[]) => {
    assertCurrent();
    deps.maintenance?.assertAccepting();
    const run = () => registry.dispatch(channel, args);
    const work = runHostRequest(() => deps.withInputAttempt ? deps.withInputAttempt(run) : run());
    pending.add(work);
    try { const result = await work; assertCurrent(); return result; }
    finally { pending.delete(work); }
  };
  const cancelPluginOauth = deps.invalidatePluginOauth ?? invalidatePluginOauth;
  const tags = { executeTaskTags: (request: TaskTagRequest) =>
    call('/api/task-tags/execute', { request }) };
  let agentNetActive = (): boolean => false;
  const unboundPorts = Object.fromEntries(Object.entries(HOST_DISPATCH_PORTS_WHILE_HELD)
    .filter(([, kind]) => kind === 'unbound').map(([name]) => [name, undefined]));
  let sshAccess: SshAccessTarget | null = null;
  let sshTunnel: SshTunnelTarget | null = null;
  let webTunnel: WebTunnelTarget | null = null;
  const onlinePeers = new Map<string, string | null>();
  const presenceDisabledPeers = new Set<string>();
  const remoteControlEnabledPeers = new Set<string>();
  const remotePluginDirectTargets = createRemotePluginDirectTargetTracker();
  const remotePlugins = deps.remotePlugins;
  let pluginManagement: ReturnType<typeof createHostRemotePluginManagement> | undefined;
  let packagePeer: ReturnType<typeof createHostPackageFilePeer> | undefined;
  let taskCopyPeerAttachments: ReturnType<typeof createHostTaskCopyPeerAttachmentTransport> | null = null;
  let taskCopyInbound: ReturnType<typeof createTaskMigrationInboundHandler> | null = null;
  const taskMigrationActivity = new Set<object>();
  const dispatchPorts = explicitPorts<InboundDispatchPorts>({
    allowBotGroupViewTopics: !!groupEntry,
    supportsOwnedWorkerWorktree: false,
    ...(unboundPorts as Record<UnboundDispatchPort, undefined>),
    captureMemberAccess: (peer, write) => {
      const generation = deps.getOrca?.();
      const check = captureControllerAccess(peer, write);
      const hold = write ? deps.profileHoldGeneration?.() : undefined;
      const assertAccess = () => {
        check();
        if (!generation || deps.getOrca?.() !== generation || (write && deps.profileHoldGeneration?.() !== hold))
          throwIpcError('PRECONDITION_FAILED', 'Member operation ownership changed');
      };
      return write ? captureMemberWrite(peer, assertAccess, settings.readDeviceLinkSettings) : assertAccess;
    },
    sameAccountCapabilities: () => [
      ...(deps.getOrca?.() ? [ORCA_MEMBER_WRITE_V1] : []),
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
      ...(readMachineStatus || agentNetActive() ? [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] : []),
      CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
      DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1,
    ],
    app: { getVersion: () => deps.version },
    ...tags, TASK_TAG_CHANNEL,
    readDeviceLinkSettings: (...args: Parameters<typeof settings.readDeviceLinkSettings>) => {
      const snapshot = settings.readDeviceLinkSettings(...args);
      return { ...snapshot, remoteControlEnabled: current() && snapshot.remoteControlEnabled };
    },
    noteControllerAccessAllowed: access.noteControllerAccessAllowed,
    noteControllerAccessDenied: access.noteControllerAccessDenied,
    readTelegramRemoteStatus: telegram.readTelegramRemoteStatus,
    setTelegramRemoteOnline: async (request, controllerDeviceId) => {
      refuseWhileHeld();
      assertCurrent();
      deps.maintenance?.assertAccepting();
      const work = telegram.setTelegramRemoteOnline(request, () => {
        refuseWhileHeld();
        assertPeerAccess(controllerDeviceId);
      });
      pending.add(work);
      try { return await work; }
      finally { pending.delete(work); }
    },
    syncRemoteControlAccessGeneration: access.syncRemoteControlAccessGeneration,
    captureMessageDeleteAccess(peer) {
      const controllerCurrent = captureControllerAccess(peer, true);
      const hold = deps.profileHoldGeneration?.();
      const sameDatabase = captureReplyIdentity(getCurrentDbClientSnapshot);
      const check = () => {
        controllerCurrent();
        if (hold !== deps.profileHoldGeneration?.() || !sameDatabase())
          throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
      };
      check();
      return check;
    },
    receivedCatalogGuard: catalogSendGuard,
    companionLiveGuard: (peer, result) => companionLive?.sendGuard(peer, result),
    dispatchLocalInvoke: invoke,
    hasLocalChannel: (channel, args) => {
      if (!current()) return undefined;
      if (channel !== SESSION_BATCH_CHANNEL) return registry.has(channel) && sessionControls.offers(channel);
      const request = args?.[0];
      return !!request && typeof request === 'object' && 'projection' in request && request.projection === SESSION_STATUS_PROJECTION;
    },
    assertRemoteBotInvocationAllowed: botBoundary.assertRemoteBotInvocationAllowed,
    projectRemoteSessionResult: botBoundary.projectRemoteSessionResult,
    projectRemoteBotPush: botBoundary.projectRemoteBotPush,
    hasRemoteBotSessionLookup: botBoundary.hasRemoteBotSessionLookup,
    setRemoteBotSessionLookup: botBoundary.setRemoteBotSessionLookup,
    captureSharedTaskPeer: sharedTasks.captureSharedTaskPeer,
    captureSharedTaskPush: sharedTasks.captureSharedTaskPush,
    assertSharedTaskInvoke: sharedTasks.assertSharedTaskInvoke,
    sharedTaskMetadataTopic: sharedTasks.sharedTaskMetadataTopic,
    sharedTaskAccessFailure: sharedTasks.sharedTaskAccessFailure,
    MAX_SHARED_TASK_TOPICS: sharedTasks.MAX_SHARED_TASK_TOPICS,
    refreshSharedTaskPeer: sharedTasks.refreshSharedTaskPeer,
    releaseSharedTaskWatchesOnWorkdirChange: sharedTasks.releaseSharedTaskWatchesOnWorkdirChange,
    admitSharedTaskFsWatchTopics,
    fetchLocalMediaToOss: assembleDeviceMedia({
      access, profileDir: deps.profileDir, hostWriteRefusal: deps.businessWriteHold, inspectDeviceLinkSettings: settings.inspectDeviceLinkSettings,
    }),
    setBroadcastTapListener: broadcastTap.setBroadcastTapListener,
    broadcastTap,
    requestPluginOauth: async (peer: string, raw: unknown) => {
      refuseWhileHeld();
      deps.maintenance?.assertAccepting();
      return (deps.requestPluginOauth ?? requestPluginOauth)(peer, raw);
    },
    invalidatePluginOauth: cancelPluginOauth,
    requestFilePeer: (peer, request) => {
      refuseWhileHeld();
      const action = request && typeof request === 'object' ? (request as { action?: unknown }).action : undefined;
      if (action !== 'close') deps.maintenance?.assertAccepting();
      const taskRequest = taskCopyPeerAttachments
        ? selectTaskCopyFilePeerRequest(request, connection => taskCopyPeerAttachments?.ownsConnection(connection) === true)
        : null;
      if (!taskRequest && !packagePeer) throw new Error('FILE_PEER_UNAVAILABLE');
      const work = taskRequest ? taskCopyPeerAttachments!.request(peer, taskRequest) : packagePeer!.request(peer, request);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    remoteDesktop: {
      stop: async (peer, lockScreen, reason) => { await deps.remoteDesktop?.stop(peer, lockScreen, reason); },
      signalingLost: peer => deps.remoteDesktop?.signalingLost(peer),
    },
    requestRemoteDesktop: async (peer, value) => {
      if (!deps.remoteDesktop) throw new Error('[NOT_SUPPORTED] requestRemoteDesktop is not available on this Host');
      refuseWhileHeld();
      return deps.remoteDesktop.request(peer, value);
    },
    stopFilePeers: peer => {
      packagePeer?.stop(peer);
      taskCopyPeerAttachments?.stop(peer);
      if (pluginManagement) queueMicrotask(() => pluginManagement?.invalidate());
    },
    requestTaskMigration: (raw, check) => {
      if (!taskCopyInbound) throw new Error('MIGRATION_HOST_NOT_READY');
      return taskCopyInbound.handle(raw, check);
    },
    sanitizeBotAuthorizationMetaForRemote: interactions.sanitizeBotAuthorizationMetaForRemote,
    projectInteractionRequestForRemote: interactions.projectInteractionRequestForRemote,
    projectInteractionDismissedForRemote,
    RECOVERY_CHECKPOINT_MARKER, remoteWorkingDirRejectionToIpcError,
    sshAccessTarget: () => (current() ? sshAccess : null),
    webTunnel: () => {
      if (!current() || deps.profileHold?.() || !webTunnel) return null;
      const target = webTunnel;
      if (!deps.maintenance) return target;
      const maintenance = deps.maintenance;
      return {
        ...target,
        handle: (controller, raw) => {
          const action = raw && typeof raw === 'object' ? (raw as { action?: unknown }).action : undefined;
          if (action === 'authorize' || action === 'open') maintenance.assertAccepting();
          return target.handle(controller, raw);
        },
      };
    },
    sshTunnel: () => {
      if (!current() || deps.profileHold?.() || !sshTunnel) return null;
      const target = sshTunnel;
      if (!deps.maintenance) return target;
      const maintenance = deps.maintenance;
      return {
        ...target,
        handle: (controller, raw) => {
          const action = raw && typeof raw === 'object' ? (raw as { action?: unknown }).action : undefined;
          if (action === 'open') maintenance.assertAccepting();
          return target.handle(controller, raw);
        },
      };
    },
  });
  assertDispatchPortsClassified(dispatchPorts);
  const dispatch = createInboundDispatch(dispatchPorts);
  const inboundDispatchPort = Object.freeze({
    captureInboundController: dispatch.captureInboundController,
    remoteInvokeEpoch: dispatch.remoteInvokeEpoch,
  });
  const capturePluginReceipt = (peer: string) => {
    const all = access.remoteControlAccessGeneration();
    const device = access.deviceAccessGeneration(peer);
    const invokeEpoch = dispatch.remoteInvokeEpoch(peer);
    return () => {
      try { assertPeerAccess(peer); } catch { return false; }
      return access.remoteControlAccessGeneration() === all &&
        access.deviceAccessGeneration(peer) === device && dispatch.remoteInvokeEpoch(peer) === invokeEpoch;
    };
  };
  const capturePluginLink = (peer: string) => {
    const visible = capturePluginReceipt(peer);
    const link = dispatch.captureInboundController(peer);
    return () => visible() && link();
  };
  if (remotePlugins) {
    const captureMutation = (peer: string) => {
      const link = capturePluginLink(peer);
      let available: () => void;
      try {
        refuseWhileHeld();
        available = remotePlugins.runtime.captureManagementMutation();
      } catch { return () => false; }
      return () => {
        if (!link()) return false;
        try { refuseWhileHeld(); available(); return true; }
        catch { return false; }
      };
    };
    if (remotePlugins.transfer) packagePeer = createHostPackageFilePeer({
      ...remotePlugins.transfer,
      capture: captureMutation,
      captureReceipt: capturePluginReceipt,
      captureOwner: () => ({ root: ownerScopedUserDataPath('plugin-package-inbox'), current }),
    });
    pluginManagement = createHostRemotePluginManagement({
      runtime: remotePlugins.runtime,
      capture: captureMutation,
      captureLink: capturePluginLink,
      captureReceipt: capturePluginReceipt,
      takePackage: packagePeer?.take,
      publication: remotePlugins.publication ?? liveDevicePublication,
    });
    resources.register(pluginManagement.provider);
  }
  const offPluginAccess = access.onRemoteControlAccessChanged(scope => {
    packagePeer?.stop(scope === 'all' ? undefined : scope.deviceId);
    pluginManagement?.invalidate();
  });
  dispatch.setHistoryToolNameReader(deps.getHistoryToolName ?? (() => ''));
  const hostRemoteSettingsRuntimeId = randomUUID();
  const currentHostOwnerStamp = () => {
    if (!current()) return null;
    const stamp = broadcastTap.getSafeDataOwnerPushStamp();
    if (!stamp?.dataOwnerId) return null;
    return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
  };
  const hostWolService = createWolService({
    getUserDataDir: () => deps.profileDir,
    getAccountScope: () => {
      const owner = currentHostOwnerStamp();
      return owner ? owner.dataOwnerId : null;
    },
    getSelfDeviceId: () => client.getSelfDeviceId() ?? null,
    listAccountDevices: async () => {
      if (!deps.canRegister() || !deps.listAccountDeviceViews) {
        return { devices: [], authoritative: false };
      }
      const result = await deps.listAccountDeviceViews();
      if (!result || !Array.isArray(result.devices)) {
        return { devices: [], authoritative: false };
      }
      const disabled = new Set(settings.readDeviceLinkSettings().disabledControlDeviceIds);
      const selfId = client.getSelfDeviceId();
      const rowAuthoritative = result.partial !== true;
      const accountAuthoritative =
        rowAuthoritative
        && result.encryptedOnly !== true
        && result.accountDirectory !== false;
      const directoryScope = result.accountDirectory !== false ? WOL_OFFICIAL_DIRECTORY_SCOPE : undefined;
      return {
        authoritative: accountAuthoritative,
        ...(directoryScope ? { directoryScope } : {}),
        pruneAuthoritative: accountAuthoritative,
        devices: result.devices.map((device) => ({
          deviceId: device.deviceId,
          online: device.online === true,
          platform: device.platform ?? null,
          ...(rowAuthoritative ? { appVersion: device.appVersion ?? null } : {}),
          remoteControlEnabled: device.remoteControlEnabled === true,
          remoteControlExplicitlyDisabled: rowAuthoritative && device.online === true && device.remoteControlEnabled === false,
          controlEnabled: !disabled.has(device.deviceId),
          isSelf: device.deviceId === selfId,
        })),
      };
    },
    isRemotePowerControlEnabled: () => settings.readDeviceLinkSettings().remotePowerControlEnabled === true,
    isControllerAuthorized: (controllerDeviceId) =>
      !closed
      && current()
      && settings.readDeviceLinkSettings().remoteControlEnabled
      && access.isControllerAccessAllowed(controllerDeviceId),
    isProfileProxyAuthorized: (controllerDeviceId) => {
      if (closed || !current()) return false;
      const currentSettings = settings.readDeviceLinkSettings();
      return isWolProfileProxyAuthorizedForAccount({
        remoteControlEnabled: currentSettings.remoteControlEnabled,
        isControllerAllowed: access.isControllerAccessAllowed(controllerDeviceId),
        trustedByAccount: currentSettings.wolTrustedProxyDeviceIdsByAccount,
        accountScope: currentHostOwnerStamp()?.dataOwnerId ?? null,
        controllerDeviceId,
      });
    },
    invokePeerWol: async (peer, request) => {
      const background = request.op === 'profile' || request.op === 'probe';
      const res = await invokeSameAccountDevice(
        peer,
        WOL_WAKE_CHANNEL,
        [request],
        true,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        background,
      );
      if (res.ok) return res.result;
      throw Object.assign(new Error(res.error.message || res.error.code), { code: res.error.code });
    },
    readPeerLinkIdentity: (peer) => readWolPeerLinkIdentity(client, peer),
  });
  const syncHostWolPeers = () => {
    if (closed || !current() || !deps.canRegister() || !deps.listAccountDeviceViews || !client.getSelfDeviceId()) return;
    void hostWolService.syncOnlinePeers().catch(() => undefined);
  };
  const offWolAccess = access.onRemoteControlAccessChanged((scope) => {
    hostWolService.cancelPendingPowerActions(scope === 'all' ? undefined : { controllerDeviceId: scope.deviceId });
  });
  dispatch.setWolRemoteHandler({
    handle: (raw, controllerDeviceId, context) => {
      assertCurrent();
      deps.maintenance?.assertAccepting();
      return hostWolService.handleRemoteRequest(raw, controllerDeviceId, context);
    },
  });
  dispatch.setDeviceRemoteSettingsRemoteHandler({
    async handle(raw, _controllerDeviceId, assertAccessCurrent) {
      assertAccessCurrent();
      deps.maintenance?.assertAccepting();
      const request = parseDeviceRemoteSettingsRequest(raw);
      if (!request) {
        throw new Error('[CLOUD_SETTINGS_INVALID_RESPONSE] invalid remote settings request');
      }
      const owner = currentHostOwnerStamp();
      if (!owner) {
        throw new Error('[CLOUD_SETTINGS_SCOPE_CHANGED] host owner unavailable');
      }
      if (request.op === 'open') {
        return {
          version: DEVICE_REMOTE_SETTINGS_VERSION,
          runtimeId: hostRemoteSettingsRuntimeId,
          ownerGeneration: owner.ownerGeneration,
          domains: [],
          managementV1: false,
          resourceCpuCores: os.cpus().length,
          runtimeKind: 'host',
        };
      }
      return { ok: false, code: 'UNSUPPORTED_CAPABILITY' };
    },
  });
  dispatch.setPeerAppUpdateRemoteHandler({
    async handle(raw) {
      assertCurrent();
      deps.maintenance?.assertAccepting();
      const request = parsePeerAppUpdateRequest(raw);
      if (!request) {
        throw new Error('[PEER_APP_UPDATE_INVALID] invalid peer app update request');
      }
      if (request.action !== 'status') {
        throw new Error('[PEER_APP_UPDATE_UNSUPPORTED] headless host updates are managed outside the desktop updater');
      }
      let timeZone: string | undefined;
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (typeof tz === 'string' && tz.trim()) timeZone = tz.trim();
      } catch {
      }
      return {
        version: PEER_APP_UPDATE_VERSION,
        state: 'unsupported',
        currentVersion: deps.version,
        platform: process.platform,
        runtimeKind: 'host',
        unattendedInstallSupported: false,
        canManageAutoUpdate: false,
        ...(timeZone ? { timeZone } : {}),
      };
    },
  });
  dispatch.setCloudPrivateInvokeHandler(
    createStorageUsageChannel({
      isInstanceOwner: () => current(),
      owner: currentHostOwnerStamp,
      call: async () => {
        throw new Error('MANAGEMENT_UNAVAILABLE');
      },
      async disk() {
        const volume = await statfs(deps.profileDir);
        return { totalBytes: volume.blocks * volume.bsize, freeBytes: volume.bavail * volume.bsize };
      },
    }),
  );
  const emitScoped = (channel: string, payload: unknown) => {
    if (!current()) return;
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    if (broadcastTap.isDataOwnerBroadcastScopeCurrent(scope)) {
      broadcastTap.tapWindowBroadcast(channel, payload, scope.ownerStamp);
    }
  };
  dispatch.setCloudPrivateInvokeHandler(
    createModelGroupsChannel({
      isInstanceOwner: () => current(),
      owner: currentHostOwnerStamp,
      read: async () => {
        deps.maintenance?.assertAccepting();
        return (await call('/api/model-groups/settings-read')) ?? null;
      },
      async save(update, options) {
        options.assertCurrent();
        deps.maintenance?.assertAccepting();
        const saved = await call(
          '/api/model-groups/settings-save',
          { update, revision: options.expectedRevision },
          { assertCurrent: options.assertCurrent },
        );
        options.assertCurrent();
        return saved;
      },
      changed: () => emitScoped(MAKER_PUSH.PROVIDER_CHANGED, {}),
    }),
  );
  const usageAndPlugins = registerHostUsageAndPluginChannels({
    registry,
    current,
    assertCurrent,
    refuseWhileHeld,
    isProfileHeld: () => Boolean(businessWriteHold?.()),
    isControllerAuthorized: controllerAllowed,
    emitScoped,
    computerLocations: async () => {
      if (!deps.canRegister() || !deps.listAccountDeviceViews) return { status: 'complete', locations: [] };
      try {
        const result = await deps.listAccountDeviceViews();
        if (!result || !Array.isArray(result.devices)) return { status: 'degraded', locations: [] };
        const disabled = new Set(settings.readDeviceLinkSettings().disabledControlDeviceIds);
        const devices: DeviceLinkDeviceView[] = result.devices.map(device => ({
          ...device,
          name: device.name?.trim() || device.selfName?.trim() || device.deviceId.slice(0, 8),
          controlEnabled: !disabled.has(device.deviceId),
          isSelf: device.deviceId === client.getSelfDeviceId(),
        }));
        const locations = devices
          .filter(isExecutionDeviceCandidate)
          .map(device => ({ agentDeviceId: device.deviceId, name: device.name || device.deviceId }));
        return result.partial === true ? { status: 'degraded', locations } : { status: 'complete', locations };
      } catch {
        return { status: 'degraded', locations: [] };
      }
    },
    readComputer: async (peer, channel, invokeArgs, assertOwner) => {
      assertOwner();
      deps.maintenance?.assertAccepting();
      if (!deps.canRegister() || isScopedPeer(peer) || peer === client.getSelfDeviceId()
        || settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(peer)) {
        throwIpcError('PERMISSION_DENIED', 'Model source device is unavailable');
      }
      await openReceiptLink(peer);
      assertOwner();
      return trackOutboundInvoke(() => client.invoke(peer, { channel, args: invokeArgs }, resolveRemoteInvokeTimeoutMs(channel, invokeArgs, 'desktop'), {
        preSend: assertOwner,
        background: true,
      }));
    },
    usage: deps.usage,
    usageService: deps.usageService,
    subscriptionAccounts: deps.subscriptionAccounts,
    modelCatalog: deps.modelCatalog,
    modelFavorites: deps.modelFavorites,
    onModelFavoritesChanged: () => {
      deps.publish?.({
        type: 'plugin_push',
        channel: MODEL_FAVORITES_CHANGED,
        payload: {},
        ownerStamp: getActiveDataOwnerPushStamp(),
      });
    },
    composerPlugins: deps.composerPlugins,
    pluginList: deps.pluginList,
    answerPluginCall: deps.mcpApps?.answerPluginCall,
    deviceAnswer: deps.mcpApps && 'deviceAnswer' in deps.mcpApps ? {
      port: deps.mcpApps.deviceAnswer,
      client: () => client,
      captureLink: capturePluginLink,
      onAccessChanged: access.onRemoteControlAccessChanged,
      captureAccess: peer => captureSameAccountDeviceAccess(peer, true, true),
    } : undefined,
    setRemoteSubscriptionUsageReaders: ({ claude, xai }) => {
      dispatch.setRemoteClaudeSubscriptionUsageReader(claude);
      dispatch.setRemoteXaiSubscriptionUsageReader(xai);
    },
    setRemoteSubscriptionPoolQuotaReader: reader => {
      dispatch.setRemoteSubscriptionPoolQuotaReader(reader);
    },
  });
  const readSessionMetaForActivity = async (sessionId: string) => {
    if (!current()) return null;
    try {
      if (deps.readSessionActivityMeta) return await deps.readSessionActivityMeta(sessionId);
      const row = await call('/api/sessions/get', { sessionId }) as Record<string, unknown> | null;
      if (!row || typeof row !== 'object') return null;
      return {
        title: typeof row.title === 'string' ? row.title : null,
        workingDir: typeof row.workingDir === 'string' ? row.workingDir : null,
        agentKind: typeof row.agentKind === 'string' ? row.agentKind : null,
      };
    } catch {
      return null;
    }
  };
  const readSessionForManualUnread = async (sessionId: string) => {
    if (!current()) return null;
    try {
      const row = await call('/api/sessions/get', { sessionId }) as Record<string, unknown> | null;
      if (row && typeof row === 'object') {
        return {
          status: typeof row.status === 'string' ? row.status : null,
          archivedAt: typeof row.archivedAt === 'number' ? row.archivedAt : null,
          source: typeof row.source === 'string' ? row.source : null,
        };
      }
      if (deps.readSessionActivityMeta) {
        const meta = await deps.readSessionActivityMeta(sessionId);
        return meta ? { status: 'active', archivedAt: null, source: null } : null;
      }
      return null;
    } catch {
      return null;
    }
  };
  const activityTracker = createHostSessionActivityTracker({
    emit: payload => emitScoped(SESSION_ACTIVITY_CHANNEL, payload),
    onForegroundActivityChanged: () => {
      if (!current()) return;
      deps.publish?.({ type: 'plugin_push', channel: AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
        payload: activityTracker.getSessionActivitySnapshots() });
      dispatch.publishHostTaskActivity(() => activityTracker.getForegroundTaskActivity(true));
    },
    sessionExists: async sessionId => Boolean(await readSessionMetaForActivity(sessionId)),
    readSessionForManualUnread,
    manualUnreadStorageScope: () => {
      const ownerId = isAppSessionBoundaryPending() ? null : activeOwnerScopeKey();
      return ownerId && deps.profileDir ? { userDataDir: deps.profileDir, ownerId } : null;
    },
    readSessionMeta: readSessionMetaForActivity,
    hasPendingQueuedWork: deps.hasPendingQueuedWork,
  });
  const attachActivityToRows = (rows: unknown[], includeMissingPublishable = false) => {
    const activityMap = activityTracker.getSessionActivityMap();
    const publishableMap = includeMissingPublishable ? activityTracker.getPublishableActivityMap() : null;
    const seenIds = new Set<string>();
    const enriched = rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      const item = row as Record<string, unknown>;
      if (typeof item.sessionId !== 'string') return row;
      seenIds.add(item.sessionId);
      const held = publishableMap?.get(item.sessionId);
      if (typeof item.activityPhase === 'string' && typeof item.activityAttention === 'boolean') {
        if (held?.phase === 'running'
          && item.activityPhase !== 'running'
          && item.activityPhase !== 'needs-interaction'
          && item.activityAttention !== true) {
          const { activityCompletionToken: _completionToken, ...existing } = item;
          return {
            ...existing,
            activityPhase: 'running',
            activityAttention: false,
            ...(typeof held.currentActionSummary === 'string' && held.currentActionSummary.trim()
              ? { activityCurrentActionSummary: held.currentActionSummary.trim() } : {}),
          };
        }
        return row;
      }
      const baseActivity = activityMap.get(item.sessionId);
      const useHeldRunning = Boolean(
        held?.phase === 'running'
        && baseActivity?.phase !== 'running'
        && baseActivity?.phase !== 'needs-interaction'
        && baseActivity?.attention !== true,
      );
      const activity = useHeldRunning ? held : baseActivity;
      return {
        ...item,
        activityPhase: activity?.phase ?? 'idle',
        activityAttention: activity?.attention ?? false,
        ...(activity?.completionToken ? { activityCompletionToken: activity.completionToken } : {}),
        ...(activity?.lastActivityAtMs !== undefined ? { activityLastActivityAtMs: activity.lastActivityAtMs } : {}),
        ...(typeof activity?.currentActionSummary === 'string' && activity.currentActionSummary.trim()
          ? { activityCurrentActionSummary: activity.currentActionSummary.trim() } : {}),
      };
    });
    if (publishableMap) {
      for (const [sessionId, activity] of publishableMap) {
        if (!sessionId || seenIds.has(sessionId)) continue;
        seenIds.add(sessionId);
        enriched.push({
          sessionId,
          ...(typeof activity.agentKind === 'string' && activity.agentKind ? { agentKind: activity.agentKind } : {}),
          workDir: '',
          capabilities: undefined,
          isTurnRunning: false,
          activityPhase: activity.phase,
          activityAttention: activity.attention,
          ...(activity.completionToken ? { activityCompletionToken: activity.completionToken } : {}),
          ...(activity.lastActivityAtMs !== undefined ? { activityLastActivityAtMs: activity.lastActivityAtMs } : {}),
          ...(typeof activity.currentActionSummary === 'string' && activity.currentActionSummary.trim()
            ? { activityCurrentActionSummary: activity.currentActionSummary.trim() } : {}),
        });
      }
    }
    return enriched;
  };
  registry.register('maker:list-active', async ([options]) => {
    const raw = await call('/api/runtime/sessions', { options });
    if (Array.isArray(raw)) return attachActivityToRows(raw);
    if (raw && typeof raw === 'object' && Array.isArray((raw as { sessions?: unknown }).sessions)) {
      const snapshot = raw as { format?: unknown; sessions: Array<Record<string, unknown>> };
      const caller = readDeviceLinkModelSelectionOrigin() === 'owner' ? getDeviceLinkInvokeContext()?.controllerDeviceId : undefined;
      const sessions = await attachRemoteWorkerModelIdentities(snapshot.sessions, options, caller);
      assertCurrent();
      return { ...snapshot, sessions: attachActivityToRows(sessions, snapshot.format === 'active-sessions-v2') };
    }
    return raw;
  });
  registry.register('local-db:messages:view-intent', ([sessionId, refs]) => {
    assertCurrent();
    requireString(sessionId, 'sessionId');
    if (!Array.isArray(refs) || refs.length > 100) {
      throwIpcError('INVALID_PARAMS', 'Invalid expanded work groups');
    }
    const keys = refs.map((ref) =>
      requireString((ref as { key?: unknown } | null)?.key, 'key').replace(/^(?:running-)?preview-work-/, 'work-'),
    );
    getDeviceLinkInvokeContext()?.historyView?.setExpanded(keys);
  });
  registry.register('notification:clear-session-attention', async ([sessionId, intent, expectedCompletionToken]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) return;
    const token =
      typeof expectedCompletionToken === 'string' && expectedCompletionToken.length > 0 && expectedCompletionToken.length <= 128
        ? expectedCompletionToken
        : undefined;
    await activityTracker.acknowledgeRead(
      sessionId,
      intent === 'explicit' ? 'explicit' : 'passive',
      token,
      { fromRemote: true },
    );
  });
  registry.register('notification:mark-session-unread', async ([sessionId]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) return { marked: false };
    return activityTracker.markManualUnread(sessionId);
  });
  registry.register(TASK_ACTIVITY_SNAPSHOT, () => {
    assertCurrent();
    return activityTracker.getForegroundTaskActivity();
  });
  dispatch.setSessionsSubscribedListener((controllerDeviceId, sessionId) => {
    if (!current()) return;
    dispatch.publishHostTaskActivity(() => activityTracker.getForegroundTaskActivity(), controllerDeviceId);
    activityTracker.replay((payload) => {
      dispatch.pushSessionActivityToController(controllerDeviceId, payload);
    }, sessionId);
  });
  botBoundary.setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);
  dispatch.setRemoteWorkingDirGuard((dir, context) => {
    if (context?.remoteHostId) return { allowed: false, reason: 'unavailable' };
    return checkRemoteWorkingDir(dir);
  });
  const lookup = createDnsFallbackLookup({ log });
  let deviceInfo: DeviceInfo | undefined;
  let deviceInfoReady: Promise<void> | undefined;
  const prepareDeviceInfo = () => deviceInfoReady ??= (deps.readDeviceInfo ?? readHostDeviceInfo)().then(
    info => { deviceInfo = info; },
    () => undefined,
  );
  const readRelayToken = async (connectionIssue: string | null) => {
    if (!current() || !deps.canRegister()) return null;
    if (connectionIssue === 'auth-failed') await deps.refreshToken?.();
    await prepareDeviceInfo();
    return current() && deps.canRegister() ? deps.getToken() : null;
  };
  let announcedDesktop = false;
  let compatibilityIssue: string | null = null;
  const desktopIdentityRefused = () => issue === 'device-removed' || agentNet?.identityRefused() === true
    || (compatibilityIssue === 'device-removed' && agentNet?.active() === true);
  const desktopOffered = () => deps.remoteDesktop !== undefined && current() && !desktopIdentityRefused()
    && settings.readDeviceLinkSettings().remoteDesktopEnabled;
  const announceDesktop = () => announcedDesktop = desktopOffered();
  let sharedTaskCapabilityActive = false;
  let sharedTaskHandlerToken: symbol | null = null;
  let routedClient: RoutedDeviceLinkClient | undefined;
  const relayOptions: DeviceLinkClientOptions = {
    getWsUrl: deps.getWsUrl,
    getToken: () => readRelayToken(issue),
    getHello: () => ({ platform: process.platform, deviceName: normalizeAgentNetReportedName(deviceName()),
      appVersion: deps.version, remoteControlEnabled: current() && settings.readDeviceLinkSettings().remoteControlEnabled,
      remoteDesktopEnabled: announceDesktop(),
      busy: pending.size > 0, deviceInfo,
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY, ...(sharedTaskCapabilityActive ? [SHARED_TASK_CAPABILITY] : [])] }),
    transferCodec: desktopTransferCodec,
    peerResetReadRetry: true,
    timing: { pingIntervalMs: 15_000 },
    logger: log,
    createWebSocket: deps.createWebSocket ?? (async (url, headers) => new WebSocket(url, {
      headers, agent: await createHostWebSocketAgent(url), lookup,
    } as WebSocket.ClientOptions)),
  };
  let deviceShareOwner: ReturnType<typeof createDeviceShareOwner> | null = null;
  const agentNet = deps.agentNet ? createAgentNetNode({ ...deps.agentNet, current,
    authorizeDelegation: async request => request.kind === 'device-share'
      ? deviceShareOwner?.authorize(request) ?? false
      : deps.agentNet?.authorizeDelegation?.(request) ?? false,
    enabled: () => current() && deps.canRegister() && settings.readDeviceLinkSettings().agentNetEnabled === true }) : null;
  if (agentNet) agentNetActive = () => agentNet.active();
  const agentNetSharing = agentNet ? agentNetNodeSharingView(agentNet) : null;
  const deviceShareGuest = agentNet ? createDeviceShareGuest({
    profile: deps.profileDir,
    node: agentNet,
    getHello: relayOptions.getHello,
    recover: () => deps.deviceShare ? captureDeviceShareRecovery(deps.deviceShare.services, captureSharedTaskTransport, deps.deviceShare.endpointDir) : null,
    check: () => {
      assertCurrent();
      refuseWhileHeld();
      if (closed || !deps.canRegister()) throwIpcError('PERMISSION_DENIED', 'Shared device unavailable');
    },
  }) : null;
  if (agentNet) {
    deviceShareOwner = createDeviceShareOwner(deps.profileDir, agentNet, () => {
      assertCurrent();
      refuseWhileHeld();
      if (closed || !agentNet.active() || !deps.canRegister()) {
        throwIpcError('PERMISSION_DENIED', 'Shared device access disabled');
      }
    }, () => settings.readDeviceLinkSettings(),
      () => deps.deviceShare ? captureDeviceShareRecovery(deps.deviceShare.services, captureSharedTaskTransport, deps.deviceShare.endpointDir) : null);
    dispatch.setDeviceShareDispatchHost(deviceShareOwner);
  }
  let canStartOnSession: (peer: string) => boolean = () => false;
  let primaryEncrypted = () => false;
  const compatibility: {
    watch: ((cb: (value: { kind: string } | null) => void) => () => void) | null;
    watchStatus: ((cb: (carriedBy: (id: string) => boolean, status: string) => void) => () => void) | null;
  } = { watch: null, watchStatus: null };
  const client: PeerLinks = agentNet ? agentNetClient(agentNet) : new DeviceLinkClient(relayOptions);
  const linkedShareBinding = Object.freeze({
    onPresenceChanged: (listener: (snap: { deviceId: string; online: boolean }) => void) =>
      client.onPresenceChanged(snap => listener({ deviceId: snap.deviceId, online: snap.online })),
    scopedOptions(): Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> {
      const options: Partial<DeviceLinkClientOptions> = { ...relayOptions };
      delete options.getWsUrl;
      delete options.getToken;
      return options as Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>;
    },
  });
  const orcaCatalogAuthority = createOrcaCatalogAuthority({
    readClient: () => current() ? client : null,
    targetAllowed: deviceId => deps.canRegister() && deviceId !== client.getSelfDeviceId() &&
      !settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
  });
  function agentNetClient(node: NonNullable<typeof agentNet>): PeerLinks {
    let encrypted = false;
    primaryEncrypted = () => encrypted;
    const routed = new RoutedDeviceLinkClient({ ...relayOptions,
      reliablePeerTransport: () => encrypted,
      transportAttestation: node.transportAttestation,
      verifyTransportAttestation: (peer, requestId, proof) => encrypted || node.verifyTransportAttestation(peer, requestId, proof),
      getToken: async () => {
        await Promise.race([node.prepareTransportStatement(), new Promise<void>((resolve) => {
          setTimeout(resolve, TRANSPORT_STATEMENT_WAIT_MS).unref?.();
        })]);
        if (current() && deps.canRegister()) await prepareDeviceInfo();
        return node.active() ? (current() && deps.canRegister() ? 'agent-net-local-node' : null) : relayOptions.getToken();
      },
      createWebSocket: async (url, headers) => {
        encrypted = false;
        const socket = await node.openSocket(deps.agentNet!.subject() ?? '');
        if (socket) { encrypted = true; return socket as unknown as WebSocket; }
        return relayOptions.createWebSocket!(url, headers);
      },
    }, {
      active: () => node.active(),
      useLegacyConnection: () => true,
      options: relayOptions,
    }, {
      active: () => node.active(),
      useForPeer: node.shouldUseLegacyPeer,
      probeForPeer: node.shouldProbeLegacyPeer,
      primaryCapability: 'agent-net-node-v2',
      prefersPrimary: node.prefersPrimary,
      openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
        primary: () => Promise<LinkAcceptPayload>, options?: { preSend?: () => void }): Promise<LinkAcceptPayload> =>
        sessionLinks.openAttested(peer, payload, timeoutMs, primary, options),
      options: { ...relayOptions, transportCapabilities: () => (node.active() ? ['agent-net-node-v2'] : []),
        transportAttestation: (peer, requestId) => (isScopedPeer(peer) ? undefined : node.transportAttestation(peer, requestId)),
        verifyTransportAttestation: node.verifyTransportAttestation,
        getToken: () => readRelayToken(compatibilityIssue) },
    });
    routedClient = routed;
    compatibility.watch = (cb) => routed.onLegacyConnectionIssue(cb);
    compatibility.watchStatus = (cb) => routed.onScopedConnectionStatus((connection, status) => {
      if (connection === routed) return;
      cb((id) => isScopedPeer(id) && (
        routed.connectionFor(id) === connection
        || (status === 'stopped' && routed.connectionFor(id) === routed && routed.getStatus() !== 'online')
      ), status);
    });
    let facade: PeerLinks | null = null;
    const sessionLinks = new AgentNetSessionLinks({
      session: node.session,
      connectionEpoch: (peer): number => (facade ?? routed).connectionFor(peer).getConnectionEpoch(),
      selfDeviceId: () => routed.getSelfDeviceId(),
      transferCodec: desktopTransferCodec,
      path: (peer) => node.route(peer).path,
      rttMs: (peer) => node.route(peer).rttMs,
      onRelayStall: (peer) => node.relayStalled(peer),
      onDirectStall: (peer) => node.directStalled(peer),
      connectedAt: node.connectedAt,
      connect: node.connect,
      agentNetPeer: node.agentNetPeer,
      invokeEpoch: (deviceId) => dispatch.remoteInvokeEpoch(deviceId),
      onReturnTraffic: (line) => returnTrafficLog.info(line),
      log,
    });
    node.useSessions({ laneFor: agentNetSessionLane, handlers: (peer) => sessionLinks.handlers(peer) });
    canStartOnSession = peer => !sessionLinks.ownsOutbound(peer) && outboundOnSession(routed, sessionLinks, peer);
    facade = routeSessionPeers(routed, sessionLinks, log);
    return facade;
  }
  let agentNetWasActive = agentNet?.active() ?? false;
  let remoteAgentHost: RemoteAgentHost | null = null;
  let offRemoteAgentAccess: (() => void) | null = null;
  if (deps.remoteAgentPluginEngines) {
    const pluginHost = deps.remoteAgentPluginEngines;
    const isControllerAuthorized = (controller: string): boolean => {
      if (!current() || isProviderSharePeer(controller)) return false;
      return settings.readDeviceLinkSettings().remoteControlEnabled && access.isControllerAccessAllowed(controller);
    };
    const builtin = deps.remoteAgentBuiltinHosting;
    remoteAgentHost = createRemoteAgentHost({
      readLimits: () => readRemoteAgentLimitsState().value,
      ...(builtin ? {
        ...builtin,
        runtimeSelectionDeviceId: () => (current() && deps.canRegister() ? client.getSelfDeviceId() ?? null : null),
        startHosted: async (input) => {
          refuseWhileHeld();
          assertCurrent();
          return builtin.startHosted(input);
        },
        forkHosted: async (kind, options) => {
          refuseWhileHeld();
          assertCurrent();
          return builtin.forkHosted(kind, options);
        },
      } : {
        isAgentAvailable: () => false,
        startHosted: async () => {
          throw new Error('[REMOTE_AGENT_UNSUPPORTED] Built-in remote agent hosting is not available on Node Host');
        },
        checkHostedReserve: input => pluginHost.checkHostedReserve(input),
      }),
      pluginEngines: {
        canUse: (controller) => !isProviderSharePeer(controller) && isControllerAuthorized(controller),
        supportsHostToolsOnly: providerId => pluginHost.supportsHostToolsOnly(providerId),
        isOffered: (providerId, controller, model) =>
          !isProviderSharePeer(controller)
          && !businessWriteHold?.()
          && isControllerAuthorized(controller)
          && pluginHost.isOffered(providerId, model),
        start: (input) => {
          refuseWhileHeld();
          assertCurrent();
          const maker = pluginHost.getMaker();
          if (!maker) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Agent runtime is unavailable');
          return maker.startHostedAgentSession(REMOTE_AGENT_PLUGIN_ENGINE_KIND, hostedStartOptions(input));
        },
      },
      ...(pluginHost.managedSkills ? { managedSkills: pluginHost.managedSkills } : {}),
      isControllerAuthorized,
      controllerTrust: (controller) => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
      captureOwner: () => broadcastTap.captureDataOwnerBroadcastScope(),
      isOwnerCurrent: (scope) =>
        current() && broadcastTap.isDataOwnerBroadcastScopeCurrent(scope as ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope>),
      runsRoot: path.join(deps.profileDir, 'remote-agent'),
      log,
    });
    const host = remoteAgentHost;
    dispatch.setRemoteAgentHandler({
      handle: async (controller, raw) => {
        assertCurrent();
        const request = raw && typeof raw === 'object' ? raw as { op?: unknown; action?: unknown } : undefined;
        const op = request?.op;
        const textDelivery = op === 'text' && (request?.action === 'read' || request?.action === 'release');
        if (op !== 'poll' && op !== 'push' && op !== 'close' && op !== 'reply' && !textDelivery) deps.maintenance?.assertAccepting();
        if (op !== 'caps' && op !== 'poll' && op !== 'close' && op !== 'reply') refuseWhileHeld();
        return host.handle(controller, raw);
      },
      abortAll: (reason) => { void host.abortAll(reason); },
      abortControllers: (match) => host.abortControllers(match),
      revalidateModelAccess: () => host.revalidateModelAccess(),
      activeControllers: () => host.activeControllers(),
      limitUsage: () => host.limitUsage(),
      turnRunningControllers: () => host.turnRunningControllers(),
    });
    offRemoteAgentAccess = pluginHost.onAccessChanged?.(() => {
      void host.revalidateModelAccess();
    }) ?? null;
  }
  const captureRemoteAgentAccess = (peer: string, readOnly = false) => captureSameAccountDeviceAccess(peer, true, readOnly);
  const deviceFiles = registerDeviceFileBrowser({
    registry, profileDir: deps.profileDir, hostWriteRefusal: deps.businessWriteHold,
    authority: { dispatch, access, controllerAllowed, readDeviceLinkSettings: settings.readDeviceLinkSettings },
    current: () => current() && botBoundary.hasRemoteBotSessionLookup(),
    assertWritable: refuseWhileHeld, holdGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    push: dispatch.pushToTopicSubscribers, inspectDeviceLinkSettings: settings.inspectDeviceLinkSettings,
  });
  const historyQuery = createDeviceHistoryQuery(deviceFiles.transport(client), peer => {
    const controller = dispatch.captureInboundController(peer);
    const catalog = orcaCatalogAuthority.capture()(peer);
    const read = captureRemoteAgentAccess(peer, true);
    const resource = captureResourceAccess(peer, false);
    return () => {
      if (!controller() || !catalog?.() || !botBoundary.hasRemoteBotSessionLookup())
        throwIpcError('PERMISSION_DENIED', 'History controller changed');
      resource();
      read();
      read.assertDeliveryCurrent();
    };
  }, deps.dispatchHistoryQuery);
  registry.register(DL_HISTORY_QUERY_CHANNEL, ([request]) => {
    assertSameAccountHistoryAccess();
    return historyQuery.query(request);
  });
  if (deps.dispatchHistoryQuery) for (const channel of ['maker:rewind:preview', 'maker:rewind:commit']) {
    registry.register(channel, args => {
      assertSameAccountHistoryAccess();
      return historyQuery.query(args);
    });
  }
  const reviewTransport = registerDeviceGitReview({
    registry, transport: historyQuery.transport, deps, dispatch, access, controllerAllowed,
    readDeviceLinkSettings: settings.readDeviceLinkSettings,
    current: () => current() && botBoundary.hasRemoteBotSessionLookup(),
  });
  const unbind = dispatch.wireInboundDispatch(reviewTransport);
  const offlineControllers = new Map<string, { connection: PeerLinks; connectionEpoch: number; linkGeneration: number }>();
  const companionLive = deps.companionLive && assembleCompanionLiveReader({
    registry, captureResourceAccess, connectionFor: peer => client.connectionFor(peer),
    captureInboundController: dispatch.captureInboundController,
    inboundEpoch: dispatch.remoteInvokeEpoch,
    closeEpoch: peer => remoteLinkCloseEpochs.get(peer) ?? 0,
    isOffline: peer => offlineControllers.has(peer),
    scrubPending: () => client.scrubUnauthorizedPending(),
  }, deps.companionLive, activityTracker);
  function noteControllerOffline(deviceId: string, change?: DeviceLinkPeerRouteStateChanged) {
    const connection = client.connectionFor(deviceId);
    const connectionEpoch = connection.getConnectionEpoch();
    const linkGeneration = connection.getPeerLinkGeneration(deviceId);
    if (change && (change.connectionEpoch !== connectionEpoch || change.linkGeneration !== linkGeneration)) return;
    if (current()) offlineControllers.set(deviceId, { connection, connectionEpoch, linkGeneration });
    onlinePeers.delete(deviceId);
    presenceDisabledPeers.delete(deviceId);
    remoteControlEnabledPeers.delete(deviceId);
    remotePluginDirectTargets.noteOffline(deviceId, !delegatedToDaemon && client.hasOfflineDirectPath(deviceId));
    setControllerPlatform(deviceId, null);
    releaseAppsInBackground([deviceId]);
    dispatch.handleControllerOffline(deviceId, change);
    remotePluginCallService.onPeerOffline(deviceId);
  }
  dispatch.setDispatchPresenceOfflineCheck(deviceId => {
    const offline = offlineControllers.get(deviceId);
    if (!offline || !current()) return false;
    const connection = client.connectionFor(deviceId);
    if (offline.connection !== connection || offline.connectionEpoch !== connection.getConnectionEpoch()
      || offline.linkGeneration !== connection.getPeerLinkGeneration(deviceId)) {
      offlineControllers.delete(deviceId);
      return false;
    }
    return !client.hasOfflineDirectPath(deviceId);
  });
  const hasOfflineDirectPath = (deviceId: string): boolean => {
    const carrier = client.connectionFor(deviceId);
    return carrier.hasOfflineDirectPath(deviceId) || (carrier !== client && client.hasOfflineDirectPath(deviceId));
  };
  const offPeerRoute = client.onPeerRouteStateChanged(change => {
    if (change.state === 'offline') noteControllerOffline(change.deviceId, change);
  });
  const offPeerPath = 'onPeerPathChanged' in client && typeof client.onPeerPathChanged === 'function'
    ? client.onPeerPathChanged(({ deviceId, path, reason, superseded }) => {
        if (path !== 'direct' && reason !== 'replaced') remotePluginDirectTargets.forget(deviceId);
        if (path === 'direct' || reason === 'replaced' || superseded || isScopedPeer(deviceId)) return;
        const carrier = client.connectionFor(deviceId);
        if (carrier.getStatus() === 'online') return;
        if (hasOfflineDirectPath(deviceId)) return;
        noteControllerOffline(deviceId);
      })
    : () => {};
  const remoteLinkCloseEpochs = new Map<string, number>();
  const remoteLinkCloseListeners = new Set<(deviceId: string) => void>();
  const pluginSyncRevokedBy = new Set<string>();
  let pluginSync: HostPluginSyncLinkHandle | null = null;
  const remotePushListeners = new Set<RemotePushChannelListener>();
  const notifyRemotePush = (deviceId: string, channel: string, payload?: unknown) => {
    const raw = channel === 'subscription-accounts:changed' && payload && typeof payload === 'object'
      ? payload as Record<string, unknown> : null;
    const change: RemotePushChange | undefined = raw ? {
      ...(raw.providerId === 'anthropic' || raw.providerId === 'openai' ? { providerId: raw.providerId } : {}),
      ...(raw.change === 'usage' || raw.change === 'load' ? { change: raw.change } : {}),
    } : undefined;
    for (const listener of remotePushListeners) {
      try { listener(deviceId, channel, change); } catch { }
    }
  };
  const markPeerRevokedByRemote = (peerId: string): void => {
    daemonOutboundLinks.delete(peerId);
    remotePluginDirectTargets.forget(peerId);
    revokedByRemote.add(peerId);
    remotePluginCallService.onPeerRevoked(peerId);
  };
  const handleRemotePushFrame = (src: string, channel: string, payload: unknown): void => {
    if (!src || !current() || isScopedPeer(src)) return;
    if (channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
      remotePluginCallService.handleCatalogPush(src, payload);
      return;
    }
    if (channel === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
      remotePluginCallService.handleReceiptPush(src, payload);
      return;
    }
    if (channel === DEVICE_LINK_PUSH.ACCESS_REVOKED) {
      markPeerRevokedByRemote(src);
    }
    notifyRemotePush(src, channel, payload);
  };
  const sharePeerPush = createSharePeerPushRouter({
    source: () => deps.sharePeerPush?.(),
    current,
    selfDeviceId: () => client.getSelfDeviceId(),
  });
  const offControllerFrames = client.onFrame(env => {
    if (!env.src || !current()) return;
    if (isScopedPeer(env.src)) {
      if (env.kind === 'link-close') noteSharePeerClose(env.src, (env.payload as { reason?: unknown } | undefined)?.reason);
      else if (env.kind === 'push') {
        sharePeerPush.route({ src: env.src, dst: env.dst, id: env.id, channel: (env.payload as { channel?: unknown } | undefined)?.channel });
      }
      return;
    }
    if (env.kind === 'link-close') {
      const reason = (env.payload as { reason?: unknown } | undefined)?.reason;
      if (reason === 'transport-timeout') return;
      remotePluginDirectTargets.forget(env.src);
      remoteLinkCloseEpochs.set(env.src, (remoteLinkCloseEpochs.get(env.src) ?? 0) + 1);
      if (reason === 'revoked') pluginSyncRevokedBy.add(env.src);
      pluginSync?.peerClosed(env.src);
      for (const listener of remoteLinkCloseListeners) {
        try { listener(env.src); } catch { }
      }
      if (reason === 'revoked') {
        markPeerRevokedByRemote(env.src);
        notifyRemotePush(env.src, DEVICE_LINK_PUSH.ACCESS_REVOKED);
      }
    } else if (env.kind === 'push') {
      const push = env.payload as { channel?: unknown; payload?: unknown } | undefined;
      if (push?.channel === PLUGIN_SYNC_CHANNEL) pluginSync?.receive(env.src, push.payload);
      else if (typeof push?.channel === 'string') handleRemotePushFrame(env.src, push.channel, push.payload);
    }
  });
  function publishHostDeviceLinkStatusChanged() {
    if (!current()) return;
    const status = delegatedToDaemon
      ? (daemonEdgeStatus?.connected ? 'online' : 'connecting')
      : client.getStatus();
    deps.publish?.({ type: 'plugin_push', channel: 'device-link:status-changed',
      payload: { status }, ownerStamp: getActiveDataOwnerPushStamp() });
  }
  const RENDERER_CONNECTION_ISSUE_KINDS = new Set([
    'auth-failed', 'device-removed', 'replaced', 'too-many-connections',
    'version-mismatch', 'unstable', 'agent-net-relay-down',
  ]);
  function daemonRendererConnectionIssue(kind: string | null) {
    if (!kind || !RENDERER_CONNECTION_ISSUE_KINDS.has(kind)) return null;
    return { kind: kind as DeviceLinkConnectionIssue['kind'] | 'agent-net-relay-down', at: Date.now() };
  }
  function effectiveConnectionIssue() {
    return delegatedToDaemon ? daemonConnectionIssue : currentConnectionIssue;
  }
  function publishHostDeviceLinkConnectionIssueIfChanged(
    previous: ReturnType<typeof effectiveConnectionIssue>,
  ) {
    const next = effectiveConnectionIssue();
    if (previous?.kind === next?.kind && previous?.at === next?.at) return;
    if (!current()) return;
    deps.publish?.({ type: 'plugin_push', channel: 'device-link:connection-issue',
      payload: { issue: next }, ownerStamp: getActiveDataOwnerPushStamp() });
  }
  const offStatus = client.onStatusChange(status => {
    if (deps.maintenance?.closed) {
      deps.maintenance.invalidate();
    }
    if (status !== 'online') {
      const keepController = status !== 'stopped' && agentNet?.active()
        ? (id: string) => client.connectionFor(id) !== client
        : undefined;
      const keepRemotePluginPeer = status !== 'stopped'
        ? (id: string) => {
            const carrier = client.connectionFor(id);
            return (carrier !== client && (carrier.getStatus() === 'online' || carrier.hasOfflineDirectPath(id)))
              || client.hasOfflineDirectPath(id);
          }
        : undefined;
      for (const id of onlinePeers.keys()) {
        if (!keepRemotePluginPeer?.(id)) {
          onlinePeers.delete(id);
          presenceDisabledPeers.delete(id);
          remoteControlEnabledPeers.delete(id);
        }
      }
      remotePluginDirectTargets.noteRelayOffline(id => status !== 'stopped' && !delegatedToDaemon && hasOfflineDirectPath(id));
      for (const id of offlineControllers.keys()) {
        if (!keepController?.(id)) offlineControllers.delete(id);
      }
      releaseAppsInBackground(keepController ? [...appCallers].filter(id => !keepController(id)) : undefined);
      dispatch.deactivateAllControllers('relay-disconnected', 'all', keepController);
      clearControllerPlatformsExcept(keepRemotePluginPeer);
      remotePluginCallService.onTransportDisconnected(keepRemotePluginPeer);
    } else {
      dispatch.flushMakerEventBatchesOnReconnect();
      dispatch.flushRemoteInvokeResultOutboxOnReconnect();
      syncHostWolPeers();
    }
    pluginSync?.changed();
    publishHostDeviceLinkStatusChanged();
  });
  const offCompatibilityStatus = compatibility.watchStatus?.((carriedBy, status) => {
    if (status !== 'online') {
      for (const id of onlinePeers.keys()) {
        if (carriedBy(id)) {
          onlinePeers.delete(id);
          presenceDisabledPeers.delete(id);
          remoteControlEnabledPeers.delete(id);
        }
      }
      for (const id of offlineControllers.keys()) {
        if (carriedBy(id)) offlineControllers.delete(id);
      }
      clearControllerPlatformsExcept((id) => !carriedBy(id));
      dispatch.deactivateAllControllers('cross-account-relay-disconnected', 'cross-account', (id) => !carriedBy(id));
    } else {
      dispatch.flushMakerEventBatchesOnReconnect();
      dispatch.flushRemoteInvokeResultOutboxOnReconnect();
    }
  });
  const offScopedStatus = routedClient?.onScopedConnectionStatus((connection, status) => {
    if (connection === routedClient || connection === client || status === 'online') return;
    const keepPeer = (id: string) => client.connectionFor(id) !== connection || connection.hasOfflineDirectPath(id);
    for (const id of onlinePeers.keys()) {
      if (!keepPeer(id)) {
        onlinePeers.delete(id);
        presenceDisabledPeers.delete(id);
        remoteControlEnabledPeers.delete(id);
      }
    }
    remotePluginDirectTargets.noteRelayOffline(keepPeer);
    clearControllerPlatformsExcept(keepPeer);
    remotePluginCallService.onTransportDisconnected(keepPeer);
  });
  let authRecovery: Promise<void> | null = null;
  const offIssue = client.onConnectionIssue(value => {
    const previousConnectionIssue = effectiveConnectionIssue();
    issue = value?.kind ?? null;
    currentConnectionIssue = value;
    publishHostDeviceLinkConnectionIssueIfChanged(previousConnectionIssue);
    if (value?.kind === 'device-removed' && agentNet && primaryEncrypted()) {
      agentNet.noteIdentityRefused('relay closed 4410');
      setTimeout(() => { client.stop(); client.start(); }, 0);
    }
    if (value?.kind === 'device-removed') syncRemoteDesktop(settings.readDeviceLinkSettings());
    if (value?.kind === 'auth-failed' && current() && deps.refreshToken && !authRecovery) {
      if (deps.maintenance?.closed) deps.maintenance.invalidate();
      authRecovery = deps.refreshToken().catch(() => { issue = 'auth-failed'; currentConnectionIssue = { kind: 'auth-failed', at: Date.now() }; }).finally(() => { authRecovery = null; });
    }
  });
  const offCompatibilityIssue = compatibility.watch?.((value) => {
    compatibilityIssue = value?.kind ?? null;
    if (value) log.warn(`compatibility connection issue: ${value.kind}`);
    if (value?.kind === 'device-removed') syncRemoteDesktop(settings.readDeviceLinkSettings());
    if (value?.kind === 'auth-failed' && current() && deps.refreshToken && !authRecovery) {
      if (deps.maintenance?.closed) deps.maintenance.invalidate();
      authRecovery = deps.refreshToken().catch(() => undefined).finally(() => { authRecovery = null; });
    }
  });
  const sameAccountPeerOnlineListeners = new Set<(deviceId: string) => void>();
  const sameAccountPeer = (deviceId: string) => !isScopedPeer(deviceId) && deviceId !== client.getSelfDeviceId();
  const announceSameAccountPeerOnline = (deviceId: string) => {
    if (!current() || !sameAccountPeer(deviceId) || settings.readDeviceLinkSettings().revokedControllers.includes(deviceId)) return;
    for (const listener of [...sameAccountPeerOnlineListeners]) {
      try { listener(deviceId); } catch { }
    }
  };
  const sameAccountPresence = Object.freeze({
    isOnline: (deviceId: string) => current() && sameAccountPeer(deviceId)
      && (onlinePeers.has(deviceId) || client.hasOfflineDirectPath(deviceId)),
    onPeerOnline(listener: (deviceId: string) => void): () => void {
      const entry = (deviceId: string) => listener(deviceId);
      sameAccountPeerOnlineListeners.add(entry);
      return () => { sameAccountPeerOnlineListeners.delete(entry); };
    },
  });
  const handlePeerPresence = (value: PresenceSnapshot): void => {
    if (!isScopedPeer(value.deviceId)) {
      hostWolService.handlePeerPresenceChange(value);
    }
    if (value.online) {
      remotePluginDirectTargets.notePresence(value, !delegatedToDaemon && client.hasOfflineDirectPath(value.deviceId));
      const wasOnline = onlinePeers.has(value.deviceId);
      const wasPresenceDisabled = presenceDisabledPeers.has(value.deviceId);
      onlinePeers.set(value.deviceId, value.platform ?? null);
      offlineControllers.delete(value.deviceId);
      setControllerPlatform(value.deviceId, value.platform ?? null, value.app);
      if (value.deviceName) dispatch.setControllerDisplayName(value.deviceId, value.deviceName);
      if (value.remoteControlEnabled === true) {
        remoteControlEnabledPeers.add(value.deviceId);
      } else {
        remoteControlEnabledPeers.delete(value.deviceId);
      }
      if (value.remoteControlEnabled === false) {
        presenceDisabledPeers.add(value.deviceId);
        daemonOutboundLinks.delete(value.deviceId);
        remotePluginCallService.onPeerControlDisabled(value.deviceId);
      } else {
        presenceDisabledPeers.delete(value.deviceId);
      }
      if (!wasOnline && isDesktopPlatform(value.platform) && !isScopedPeer(value.deviceId)) {
        sshAccess?.peerOnline(value.deviceId);
      }
      if ((!wasOnline || wasPresenceDisabled) && value.remoteControlEnabled !== false && isDesktopPlatform(value.platform) && !isScopedPeer(value.deviceId)) {
        remotePluginCallService.onPeerOnline(value.deviceId);
        syncHostWolPeers();
      }
      if (!wasOnline) announceSameAccountPeerOnline(value.deviceId);
    } else {
      const keepDirect = !isScopedPeer(value.deviceId) && hasOfflineDirectPath(value.deviceId);
      remotePluginDirectTargets.notePresence(value, !delegatedToDaemon && hasOfflineDirectPath(value.deviceId));
      if (keepDirect) return;
      presenceDisabledPeers.delete(value.deviceId);
      remoteControlEnabledPeers.delete(value.deviceId);
      daemonOutboundLinks.delete(value.deviceId);
      noteControllerOffline(value.deviceId);
      pluginSync?.peerClosed(value.deviceId);
    }
  };
  const offPresence = client.onPresenceChanged(handlePeerPresence);
  const subscribeTaskCopyPeerOffline = (listener: (peer: string) => void) => {
    const offRoute = client.onPeerRouteStateChanged(change => {
      if (change.state === 'offline') listener(change.deviceId);
    });
    const offPeerPresence = client.onPresenceChanged(value => {
      if (!value.online) listener(value.deviceId);
    });
    return () => { offRoute(); offPeerPresence(); };
  };
  const subscribeTaskCopyRemoteLinkClosed = (listener: (peer: string) => void) => {
    remoteLinkCloseListeners.add(listener);
    return () => { remoteLinkCloseListeners.delete(listener); };
  };
  const subscribeTaskCopyClientOffline = (listener: () => void) => client.onStatusChange(status => {
    if (status !== 'online') listener();
  });
  const taskCopySettingsReady = () => settings.inspectDeviceLinkSettings().status === 'ready';
  const captureTaskCopyRevocation = fixedSettings || ownership
    ? (peer: string) => {
      const check = sameAccountRevocation(peer);
      return check.assert;
    }
    : undefined;
  taskCopyInbound = createTaskMigrationInboundHandler({
    handler: () => deps.requestTaskMigration ?? captureTaskCopyReceiver(runtime),
    current,
    canRegister: () => deps.canRegister(),
    selfDeviceId: () => client.getSelfDeviceId() ?? null,
    controllerAllowed,
    settingsReady: taskCopySettingsReady,
    remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
    deviceAccessGeneration: peer => access.deviceAccessGeneration(peer),
    ...(captureTaskCopyRevocation ? { captureRevocation: captureTaskCopyRevocation } : {}),
    businessWriteHold: () => businessWriteHold?.() ?? null,
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    isOffline: peer => offlineControllers.has(peer),
    isConnectionOnline: peer => (delegatedToDaemon
      ? daemonEdgeStatus?.connected === true
      : (client.getStatus() === 'online' || client.hasOfflineDirectPath(peer))),
    captureInboundController: peer => dispatch.captureInboundController(peer),
    connectionIdentity: peer => {
      const connection = client.connectionFor(peer);
      return {
        connection,
        connectionEpoch: connection.getConnectionEpoch(),
        peerLinkGeneration: client.getPeerLinkGeneration(peer),
        inboundLinkEpoch: dispatch.remoteInvokeEpoch(peer),
        closeEpoch: remoteLinkCloseEpochs.get(peer) ?? 0,
      };
    },
    onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
    onSettingsChanged: listener => settings.onDeviceLinkSettingChanged(listener),
    onInboundPeerReleased: listener => client.onInboundPeerReleased(listener),
    onPeerOffline: subscribeTaskCopyPeerOffline,
    onRemoteLinkClosed: subscribeTaskCopyRemoteLinkClosed,
    onClientOffline: subscribeTaskCopyClientOffline,
    ...(deps.taskMigrationTimeoutMs ? { resolveTimeoutMs: deps.taskMigrationTimeoutMs } : {}),
  });
  const taskCopyOutbound = createTaskMigrationOutboundInvoker({
    current,
    canRegister: () => deps.canRegister(),
    selfDeviceId: () => client.getSelfDeviceId() ?? null,
    settingsReady: taskCopySettingsReady,
    isTargetDisabled: deviceId => settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
    isControllerAllowed: deviceId => access.isControllerAccessAllowed(deviceId),
    remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
    deviceAccessGeneration: deviceId => access.deviceAccessGeneration(deviceId),
    ...(captureTaskCopyRevocation ? { captureRevocation: captureTaskCopyRevocation } : {}),
    businessWriteHold: () => businessWriteHold?.() ?? null,
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    isConnectionOnline: deviceId => !delegatedToDaemon && (client.getStatus() === 'online' || client.hasOfflineDirectPath(deviceId)),
    isLinkReady: deviceId => client.isLinkReady(deviceId),
    needsLinkRecovery: deviceId => client.needsLinkRecovery(deviceId),
    isOutboundExplicitlyClosed: deviceId => client.isOutboundExplicitlyClosed(deviceId),
    connectionIdentity: deviceId => {
      const connection = client.connectionFor(deviceId);
      return {
        connection,
        connectionEpoch: connection.getConnectionEpoch(),
        peerLinkGeneration: client.getPeerLinkGeneration(deviceId),
        closeEpoch: remoteLinkCloseEpochs.get(deviceId) ?? 0,
      };
    },
    openLink: (deviceId, preSend) => openBackgroundLink(deviceId, preSend),
    invokeRaw: (deviceId, payload, timeoutMs, invokeOptions) => client.invoke(deviceId, payload, timeoutMs, invokeOptions),
    onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
    onSettingsChanged: listener => settings.onDeviceLinkSettingChanged(listener),
    onPeerOffline: subscribeTaskCopyPeerOffline,
    onRemoteLinkClosed: subscribeTaskCopyRemoteLinkClosed,
    onClientOffline: subscribeTaskCopyClientOffline,
    ...(deps.taskMigrationTimeoutMs ? { resolveTimeoutMs: deps.taskMigrationTimeoutMs } : {}),
  });
  taskCopyPeerAttachments = createHostTaskCopyPeerAttachmentTransport({
    current,
    canRegister: () => deps.canRegister(),
    profileDir: deps.profileDir,
    selfDeviceId: () => client.getSelfDeviceId() ?? null,
    settingsReady: taskCopySettingsReady,
    readSettings: () => settings.readDeviceLinkSettings(),
    isControllerAllowed: peer => access.isControllerAccessAllowed(peer),
    remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
    deviceAccessGeneration: peer => access.deviceAccessGeneration(peer),
    ...(captureTaskCopyRevocation ? { captureRevocation: captureTaskCopyRevocation } : {}),
    businessWriteHold: () => businessWriteHold?.() ?? null,
    profileHoldGeneration: () => deps.profileHoldGeneration?.() ?? 0,
    isEncryptedPeerTransport: peer =>
      agentNetActive() && agentNet?.agentNetPeer(peer) === 'online' && !agentNet.shouldUseLegacyPeer(peer),
    isDirectPeerTransport: peer =>
      agentNetActive() && agentNet?.agentNetPeer(peer) === 'online' && agentNet.route(peer).path === 'direct',
    isPeerOffline: peer => offlineControllers.has(peer),
    isConnectionOnline: peer => !delegatedToDaemon && (client.getStatus() === 'online' || client.hasOfflineDirectPath(peer)),
    isLinkReady: peer => client.isLinkReady(peer),
    needsLinkRecovery: peer => client.needsLinkRecovery(peer),
    isOutboundExplicitlyClosed: peer => client.isOutboundExplicitlyClosed(peer),
    captureInboundController: peer => dispatch.captureInboundController(peer),
    connectionIdentity: (peer, inbound) => {
      const connection = client.connectionFor(peer);
      return {
        connection,
        connectionEpoch: connection.getConnectionEpoch(),
        peerLinkGeneration: client.getPeerLinkGeneration(peer),
        ...(inbound ? { inboundLinkEpoch: dispatch.remoteInvokeEpoch(peer) } : {}),
        closeEpoch: remoteLinkCloseEpochs.get(peer) ?? 0,
      };
    },
    openLink: (peer, preSend) => openBackgroundLink(peer, preSend),
    invokeRaw: (deviceId, payload, timeoutMs, invokeOptions) => client.invoke(deviceId, payload, timeoutMs, invokeOptions),
    onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
    onSettingsChanged: listener => settings.onDeviceLinkSettingChanged(listener),
    onInboundPeerReleased: listener => client.onInboundPeerReleased(listener),
    onPeerOffline: subscribeTaskCopyPeerOffline,
    onRemoteLinkClosed: subscribeTaskCopyRemoteLinkClosed,
    onClientOffline: subscribeTaskCopyClientOffline,
  });
  const offEvents = deps.subscribe(event => {
    if (!current()) return;
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    if ((event.type === 'session_changed' || event.type === 'message_created') && event.sessionAction === true
      && (!event.ownerStamp?.dataOwnerId || event.ownerStamp?.dataOwnerId !== scope.ownerStamp?.dataOwnerId
        || event.ownerStamp?.ownerGeneration !== scope.ownerStamp?.ownerGeneration)) return;
    const emit = (channel: string, payload: unknown) => {
      if (current() && broadcastTap.isDataOwnerBroadcastScopeCurrent(scope))
        broadcastTap.tapWindowBroadcast(channel, payload, scope.ownerStamp);
    };
    const id = event.sessionId;
    switch (event.type) {
      case 'orca_worker_changed':
        if (workerChangeOwner(event, scope.ownerStamp)) emit(MAKER_PUSH.ORCA_WORKER_CHANGED, { leadSessionId: id });
        break;
      case 'companion_roster_changed': emit(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'teammates' }); break;
      case 'group_resource_changed': emit(REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        ...(typeof event.groupId === 'string' && event.groupId ? { resourceRefs: [{
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: event.groupId,
        }] } : {}),
      }); break;
      case 'task_tags_changed': emit('local-db:task-tags:changed', event.payload); break;
      case 'plugin_push':
        if (event.channel === RECENT_WORKDIRS_CHANGED_CHANNEL && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)) {
          emit(RECENT_WORKDIRS_CHANGED_CHANNEL, {});
        }
        if (event.channel === PROJECT_IMPORTS_CHANGED_CHANNEL && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)) {
          emit(PROJECT_IMPORTS_CHANGED_CHANNEL, event.payload);
        }
        if (event.channel === PR_REFS_CHANGED_CHANNEL && (event.payload as { pluginTaskPrOnly?: true } | null)?.pluginTaskPrOnly) break;
        if ((event.channel === PR_STATUS_CHANGED_CHANNEL || event.channel === PR_REFS_CHANGED_CHANNEL) && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp) && !businessWriteHold?.()) {
          emit(event.channel, event.payload);
        }
        if ((event.channel === MAKER_PUSH.GOAL_STATUS_CHANGED
          || event.channel === MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED
          || event.channel === MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED) && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp) && !businessWriteHold?.()) {
          emit(event.channel, event.payload);
        }
        if (event.channel === COMPOSER_DRAFT_CHANGED_CHANNEL && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)) {
          const payload = event.payload && typeof event.payload === 'object' && 'draft' in event.payload
            ? projectComposerDraftChangedEventForRemote(event.payload as ComposerDraftChangedEvent)
            : event.payload;
          emit(COMPOSER_DRAFT_CHANGED_CHANNEL, payload);
        }
        if (event.channel === MAKER_PUSH.NEW_MAKER_WORKTREE_BRANCH_CHANGED && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)) {
          emit(event.channel, event.payload);
        }
        if (['ghosts:changed', 'ghosts:runtime-changed', 'ghosts:card-updated', 'ghosts:notify', PLUGIN_ENGINES_CHANGED_CHANNEL].includes(event.channel))
          emit(event.channel, event.payload);
        if (pluginManagement && (event.channel === 'ghosts:changed' || event.channel === 'ghosts:badge')) {
          if (event.channel === 'ghosts:changed') pluginManagement.invalidate();
          emit(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: PLUGIN_COLLECTION });
        }
        break;
      case 'interaction_request':
        emit(MAKER_PUSH.INTERACTION_REQUEST, { sessionId: id, request: event.request });
        break;
      case 'interaction_dismissed': emit(MAKER_PUSH.INTERACTION_DISMISSED, { sessionId: id, requestId: event.requestId,
        reason: event.reason, ...(event.resolvedAs ? { resolvedAs: event.resolvedAs } : {}),
        ...(typeof event.withdrawalReason === 'string' ? { withdrawalReason: event.withdrawalReason } : {}) }); break;
      case 'input_projection': emit(MAKER_PUSH.INPUT_PROJECTION, event.projection); break;
      case 'schedule_event': emit(MAKER_PUSH.SCHEDULE_EVENT, event.event); break;
      case 'message_created':
        if (event[MESSAGE_METADATA_REFRESH] !== true) {
          emit('local-db:messages:created', { sessionId: id, message: event.message });
        }
        break;
      case 'session_model_pref_changed':
        if (scope.ownerStamp && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp))
          emit(MAKER_PUSH.SESSION_MODEL_PREF_CHANGED, event.pref);
        break;
      case 'new_maker_defaults_changed':
        if (!event.ownerStamp || (scope.ownerStamp && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)))
          emit(MAKER_PUSH.NEW_MAKER_DRAFT_CHANGED, event.defaults);
        break;
      case 'new_maker_worktree_branch_changed':
        if (!event.ownerStamp || (scope.ownerStamp && matchesHostIpcOwnerStamp(event.ownerStamp, scope.ownerStamp)))
          emit('maker:new-maker-worktree-branch:changed', event.snapshot);
        break;
      case 'project_aliases_changed':
        emit('local-db:project-aliases:changed', {});
        if (event.catalogChanged === true) emit(RECENT_WORKDIRS_CHANGED_CHANNEL, {});
        break;
      case 'settings_changed':
        if (event.domain === 'sidebar' && scope.ownerStamp
          && matchesHostIpcOwnerStamp(event.projectVisibilityOwner, scope.ownerStamp)) {
          emit(RECENT_WORKDIRS_CHANGED_CHANNEL, {});
        }
        break;
      case 'message_deleted': emit('local-db:messages:deleted', event); break;
      case 'error_persisted': emit('local-db:session:error-persisted', { sessionId: id, persistId: event.persistId }); break;
      case 'subagent_runs_changed': emit('local-db:subagent-runs:changed', event); break;
      case 'session_background_work':
        break;
      case 'session_created':
      case 'session_changed':
        if (event.session) emit('local-db:sessions:created', event.session);
        else if (event.type === 'session_created' || event.action === 'create') {
          void call('/api/sessions/get', { sessionId: id }).then(row => emit('local-db:sessions:created', row)).catch(() => {});
        } else if (event.patch || event.status || event.action === 'delete' || event.action === 'discard_provisional') {
          const patch = event.patch ?? { status: event.status ?? 'deleted' };
          emit('local-db:sessions:patched', { sessionId: id, patch });
          if (id && (patch.status === 'deleted' || event.action === 'delete')) {
            void clearHostComposerDraftForLifecycle(id, 'deleted').catch(() => log.warn('Failed to clear deleted session draft'));
          }
        }
        break;
      default:
        if (id && event.event) emit(MAKER_PUSH.EVENT, { sessionId: id, event: event.event,
          persistId: event.persistId, resolvedContent: event.resolvedContent });
    }
    noteHostSessionActivity(activityTracker, event);
  });
  sshAccess = deps.sshAccessMachine ? createHostSshAccessTarget({
    profileDir: deps.profileDir,
    machine: deps.sshAccessMachine,
    readSettings: () => {
      const { remoteControlEnabled, revokedControllers, sshAccessEnabled } = settings.readDeviceLinkSettings();
      return { remoteControlEnabled, revokedControllers, ...(sshAccessEnabled === undefined ? {} : { sshAccessEnabled }) };
    },
    writeEnabledOverride: async (value, check) => {
      await settings.updateDeviceLinkSetting('sshAccessEnabled', () => {
        assertCurrent();
        refuseControlWhileHeld();
        check?.();
        return value;
      }, undefined, sshSettingsPublisher(deps.profileDir, check));
    },
    onlineDesktopPeers: () => [...onlinePeers].filter(([deviceId, platform]) => isDesktopPlatform(platform) && !isScopedPeer(deviceId)
      && deviceId !== client.getSelfDeviceId()).map(([deviceId]) => deviceId),
    sendAnnounce: (deviceId, payload) => client.sendPush(deviceId, SSH_ACCESS_ANNOUNCE_CHANNEL, payload),
    revokeDevice: revoke,
    deviceName: (deviceId) => dispatch.getControllerDisplayName(deviceId),
    readDeviceDirectory: async () => (current() && deps.deviceDirectory ? deps.deviceDirectory() : null),
    canWrite: () => current() && !deps.profileHold?.(),
  }) : null;
  sshTunnel = sshAccess && deps.sshAccessMachine ? createHostSshTunnelTarget(sshAccess, deps.sshAccessMachine) : null;
  webTunnel = deps.webTunnelMachine ? createHostWebTunnelTarget(deps.webTunnelMachine, peer => (
    agentNetActive() && agentNet?.agentNetPeer(peer) === 'online' && !agentNet.shouldUseLegacyPeer(peer)
      ? agentNet.route(peer).path === 'direct'
      : client.connectionFor(peer).getPeerPath(peer) === 'direct')) : null;
  async function revoke(deviceId: string, check?: () => void) {
    assertCurrent();
    refuseHostSettingWrite();
    if (!deviceId || deviceId.length > 256) throw new Error('Invalid controller device ID');
    return settlePublishedMemberPolicy(
      settings.updateDeviceLinkSetting('revokedControllers', ids => {
        check?.();
        return [...new Set([...ids, deviceId])];
      }, deviceId, sshSettingsPublisher(deps.profileDir, check)),
      () => { access.noteControllerAccessDenied(deviceId); dispatch.purgeRevokedController(deviceId); pluginSync?.peerClosed(deviceId); },
    );
  }
  type HostDaemonBridgePort = Parameters<typeof dispatch.attachDaemonInboundBridge>[0] & {
    openOutboundLink?: (
      targetDeviceId: string,
      payload: LinkOpenPayload,
      timeoutMs?: number,
      options?: { preSend?: () => void },
    ) => Promise<LinkAcceptPayload>;
    invokeOutbound?: (
      targetDeviceId: string,
      payload: InvokePayload,
      timeoutMs?: number,
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => Promise<InvokeResultPayload>;
    currentPresenceSnapshots?: () => PresenceSnapshot[];
  };
  let delegatedToDaemon = false;
  let daemonInboundBridgeAttached = false;
  let activeDaemonInboundBridge: HostDaemonBridgePort | null = null;
  const daemonOutboundLinks = new Set<string>();
  const revokedByRemote = new Set<string>();
  let daemonEdgeStatus: { connected: boolean; issue: string | null } | null = null;
  let lastRemotePluginControlEnabled: boolean | null = null;
  let lastRemotePluginRevoked = new Set<string>();

  const isRemotePluginPeerBaseEligible = (peerId: string): boolean => {
    const localSettings = settings.readDeviceLinkSettings();
    return (
      current()
      && !closed
      && Boolean(deps.remotePluginCalls)
      && !deps.profileHold?.()
      && !isScopedPeer(peerId)
      && peerId !== client.getSelfDeviceId()
      && onlinePeers.has(peerId)
      && isDesktopPlatform(onlinePeers.get(peerId) ?? null)
      && !presenceDisabledPeers.has(peerId)
      && !localSettings.revokedControllers.includes(peerId)
      && !localSettings.disabledControlDeviceIds.includes(peerId)
    );
  };

  const remotePluginCallService: RemotePluginCallService = createRemotePluginCallService({
    getSelfDeviceName: () => deviceName() || undefined,
    getPeerStatus: (peerId) => {
      if (revokedByRemote.has(peerId)) return 'revoked';
      const localSettings = settings.readDeviceLinkSettings();
      if (localSettings.revokedControllers.includes(peerId)) return 'local_revoked';
      if (localSettings.disabledControlDeviceIds.includes(peerId)) return 'local_disabled';
      if (
        !current()
        || closed
        || !deps.remotePluginCalls
        || Boolean(deps.profileHold?.())
        || isScopedPeer(peerId)
        || peerId === client.getSelfDeviceId()
        || !onlinePeers.has(peerId)
      ) {
        return 'offline';
      }
      if (!isDesktopPlatform(onlinePeers.get(peerId) ?? null)) return 'unsupported_platform';
      if (presenceDisabledPeers.has(peerId)) return 'control_disabled';
      return 'eligible';
    },
    isPeerEligible: (peerId) =>
      isRemotePluginPeerBaseEligible(peerId) && !revokedByRemote.has(peerId),
    canRecoverRevokedPeer: (peerId) =>
      revokedByRemote.has(peerId) && isRemotePluginPeerBaseEligible(peerId),
    onPeerRemoteAccessRestored: (peerId) => {
      revokedByRemote.delete(peerId);
    },
    canAcceptInboundFrom: (peerId) => {
      if (!current() || closed || !deps.remotePluginCalls || !deps.canRegister() || deps.profileHold?.() || isScopedPeer(peerId) || peerId === client.getSelfDeviceId()) return false;
      const latest = settings.readDeviceLinkSettings();
      return latest.remoteControlEnabled === true && !latest.revokedControllers.includes(peerId);
    },
    listOnlinePeerIds: () => [...onlinePeers.keys()],
    getPeerDisplayName: (peerId) => dispatch.getControllerDisplayName(peerId) ?? undefined,
    sendPush: (peerId, channel, payload) => {
      if (!deps.remotePluginCalls || deps.profileHold?.()) return;
      if (delegatedToDaemon && activeDaemonInboundBridge) {
        activeDaemonInboundBridge.sendPush(peerId, channel, payload);
        return;
      }
      client.sendPush(peerId, channel, payload);
    },
    invokePeer: async (peerId, channel, args, invokeOptions) => {
      const reply = await invokeSameAccountDevice(
        peerId,
        channel,
        args,
        true,
        invokeOptions?.preSend,
        true,
        undefined,
        undefined,
        invokeOptions?.onRequestWritten,
      );
      if (!reply.ok) {
        const code = reply.error?.code;
        const message = reply.error?.message ?? 'Remote plugin invoke failed';
        if (code && code !== 'IPC_ERROR') {
          throw new DeviceLinkError(code, message);
        }
        throw new Error(message);
      }
      return reply.result;
    },
    listLocalReadyPlugins: async () => {
      const gw = deps.remotePluginCalls?.();
      return gw ? gw.listLocalReadyPluginSnapshots() : [];
    },
    readRemoteGhostManual: async (request) => {
      const gw = deps.remotePluginCalls?.();
      if (!gw) {
        return {
          ok: false,
          manual: [],
          content: '',
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑插件服务尚未就绪。',
        };
      }
      return gw.readRemoteGhostManual(request);
    },
    executeRemoteGhostCall: async (request) => {
      const gw = deps.remotePluginCalls?.();
      if (!gw) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNSUPPORTED',
          message: '目标电脑插件服务尚未就绪。',
        };
      }
      return gw.executeRemoteGhostCall(request);
    },
  });

  registry.register(REMOTE_PLUGIN_CALL_INVOKE_CHANNEL, async ([rawRequest]) => {
    const ctx = getDeviceLinkInvokeContext();
    const callerDeviceId = ctx?.controllerDeviceId;
    if (!callerDeviceId || ctx?.sharedTask || isScopedPeer(callerDeviceId)) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Missing remote caller identity.' };
    }
    assertCurrent();
    refuseWhileHeld();
    return remotePluginCallService.handleInvoke(callerDeviceId, rawRequest);
  });
  const decodeJwtExpMs = (token: string): number | undefined => {
    const parts = token.split('.');
    if (parts.length < 2) return undefined;
    try {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
      return typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 0
        ? claims.exp * 1000
        : undefined;
    } catch {
      return undefined;
    }
  };
  let onDaemonSettingsSync: ((patch: { remoteControlEnabled: boolean; remoteDesktopEnabled: boolean; revokedControllers: string[] }) => void) | null = null;
  const setupWindows = new Map<AbortSignal, {
    pending: number; peers: Map<string, number>; release(): void;
  }>();
  function releaseSetupWindows() {
    for (const window of setupWindows.values()) window.release();
  }
  function holdSetupConnection(signal: AbortSignal, peer: string) {
    signal.throwIfAborted();
    const release = () => {
      signal.removeEventListener('abort', release);
      setupWindows.delete(signal);
      if (!setupWindows.size && !closed && !settings.readDeviceLinkSettings().remoteControlEnabled) client.stop();
    };
    const window = setupWindows.get(signal) ?? { pending: 0, peers: new Map<string, number>(), release };
    if (!setupWindows.has(signal)) {
      setupWindows.set(signal, window);
      signal.addEventListener('abort', release, { once: true });
      client.start();
    }
    window.pending++;
    return (receivedReply: boolean) => {
      if (setupWindows.get(signal) !== window) return;
      if (receivedReply) window.peers.set(peer, Date.now() + 30 * 60_000);
      if (--window.pending === 0 && !window.peers.size) window.release();
    };
  }
  let desktopSettings: string | undefined;
  const syncRemoteDesktop = (value: ReturnType<typeof settings.readDeviceLinkSettings>) => {
    if (!deps.remoteDesktop) return;
    if (client.getStatus() === 'online' && announcedDesktop !== desktopOffered()) {
      client.sendPresence({ remoteDesktopEnabled: announceDesktop() });
    }
    const next = JSON.stringify([value.remoteControlEnabled, value.remoteDesktopEnabled, value.revokedControllers,
      value.agentNetEnabled, value.agentNetOnlyEncrypted, deps.canRegister(), desktopIdentityRefused()]);
    if (next === desktopSettings) return;
    desktopSettings = next;
    deps.remoteDesktop.settingsChanged();
  };
  let activatingControlAccount = false;
  const sync = () => {
    if (!current()) {
      releaseSetupWindows();
      return;
    }
    if (deps.getRemoteControlAccount && deps.canRegister() && !deps.profileHold?.() && hostOwnsSettings() && !activatingControlAccount) {
      activatingControlAccount = true;
      const activation = settings.activateRemoteControlAccount(() => {
        assertCurrent();
        refuseControlWhileHeld();
      });
      void activation.catch(() => { log.warn('Could not publish remote control settings for the active account'); })
        .finally(() => { activatingControlAccount = false; });
    }
    sshAccess?.settingsChanged();
    const value = settings.readDeviceLinkSettings();
    access.syncRemoteControlAccessGeneration();
    const effectiveRemoteControl = value.remoteControlEnabled && deps.canRegister();
    const nextRevoked = new Set(value.revokedControllers);
    if (lastRemotePluginControlEnabled !== null && lastRemotePluginControlEnabled !== effectiveRemoteControl) {
      remotePluginCallService.onRemoteControlChanged(effectiveRemoteControl);
    }
    lastRemotePluginControlEnabled = effectiveRemoteControl;
    for (const id of nextRevoked) {
      if (!lastRemotePluginRevoked.has(id)) remotePluginCallService.onPeerRevoked(id);
    }
    for (const id of lastRemotePluginRevoked) {
      if (!nextRevoked.has(id)) remotePluginCallService.onPeerRestored(id);
    }
    lastRemotePluginRevoked = nextRevoked;
    if (delegatedToDaemon || !deps.canRegister() || value.remoteControlEnabled || issue === 'device-removed') releaseSetupWindows();
    for (const window of setupWindows.values()) {
      for (const [peer, expires] of window.peers) {
        if (expires <= Date.now() || value.disabledControlDeviceIds.includes(peer) || value.revokedControllers.includes(peer) ||
            client.isOutboundExplicitlyClosed(peer)) window.peers.delete(peer);
      }
      if (!window.pending && !window.peers.size) window.release();
    }
    for (const id of value.revokedControllers) {
      dispatch.purgeRevokedController(id);
      pluginSync?.peerClosed(id);
      if (appCallers.has(id)) releaseAppsInBackground([id]);
    }
    if (!value.remotePowerControlEnabled || !value.remoteControlEnabled || !deps.canRegister()) {
      hostWolService.cancelPendingPowerActions();
    }
    syncRemoteDesktop(value);
    onDaemonSettingsSync?.({
      remoteControlEnabled: value.remoteControlEnabled && deps.canRegister(),
      remoteDesktopEnabled: value.remoteControlEnabled && value.remoteDesktopEnabled && deps.canRegister(),
      revokedControllers: [...value.revokedControllers],
    });
    if (delegatedToDaemon) {
      if (!daemonInboundBridgeAttached) {
        dispatch.dropAllControllers(client, 'shutdown');
      } else if (!value.remoteControlEnabled || !deps.canRegister()) {
        dispatch.noteDaemonEdgeOffline();
      }
      client.stop();
      return;
    }
    if (!value.remoteControlEnabled || !deps.canRegister()) {
      dispatch.dropAllControllers(client, 'toggle-off');
      if (!setupWindows.size) {
        client.stop();
        agentNet?.close();
      }
      releaseAppsInBackground();
    } else if (deps.remoteDesktop?.mayConnect() !== false) {
      client.start();
      const agentNetActive = agentNet?.active() ?? false;
      if (agentNetActive !== agentNetWasActive) {
        agentNetWasActive = agentNetActive;
        if (!agentNetActive) agentNet?.close();
        if (deps.maintenance?.closed) deps.maintenance.invalidate();
        client.restartConnection('agent-net-switch');
      }
    }
  };
  const offSettings = settings.onDeviceLinkSettingChanged(sync);
  const poll = setInterval(sync, 2_000); poll.unref();
  deps.remoteDesktop?.bind({
    settings: () => settings.readDeviceLinkSettings(),
    identityRefused: desktopIdentityRefused,
    edgeConfig: () => runtime.buildRemoteDaemonEdgeConfig(true),
    agentNetClient: () => agentNet?.currentMember() ?? null,
    turnOff: async () => {
      if (!settings.readDeviceLinkSettings().remoteDesktopEnabled) return;
      refuseHostSettingWrite();
      await settings.writeDeviceLinkSetting('remoteDesktopEnabled', false);
      sync();
    },
    connect: sync,
  });
  sync();
  function bindSharedTaskHandler(
    handler: ((peer: string, raw: unknown, assertAuthorized: () => void) => Promise<unknown>) | null,
  ): () => void {
    if (!handler || closed) {
      sharedTaskHandlerToken = null;
      sharedTaskCapabilityActive = false;
      registry.remove(SHARED_TASK_HOST_CHANNEL);
      return () => {};
    }
    const token = Symbol();
    sharedTaskHandlerToken = token;
    sharedTaskCapabilityActive = true;
    registry.register(SHARED_TASK_HOST_CHANNEL, async ([raw]) => {
      const origin = getDeviceLinkInvokeContext();
      if (!origin || origin.sharedTask || !origin.controllerDeviceId || isScopedPeer(origin.controllerDeviceId)) {
        throwIpcError('PERMISSION_DENIED', 'Only the sharedTask owner can manage members');
      }
      assertCurrent();
      refuseWhileHeld();
      const guard = captureRemoteAgentAccess(origin.controllerDeviceId, false);
      guard();
      return handler(origin.controllerDeviceId, raw, () => {
        if (closed || sharedTaskHandlerToken !== token) {
          throwIpcError('PRECONDITION_FAILED', 'Shared task handler retired');
        }
        assertCurrent();
        guard();
      });
    });
    return () => {
      if (sharedTaskHandlerToken !== token) return;
      sharedTaskHandlerToken = null;
      sharedTaskCapabilityActive = false;
      registry.remove(SHARED_TASK_HOST_CHANNEL);
    };
  }
  function captureSharedTaskTransport() {
    if (closed || !current()) return null;
    return {
      links: client,
      routed: routedClient,
      dispatch,
      settings,
      getHello: relayOptions.getHello,
      deviceId: () => client.getSelfDeviceId() ?? null,
      generation: () => client.crossAccountConnection().getConnectionEpoch(),
      hasCapability: (capability: string) => client.crossAccountConnection().hasServerCapability(capability),
      isOnline: () => client.crossAccountConnection().getStatus() === 'online',
      networkId: () => (current() && !closed ? agentNet?.currentMember()?.certificate.networkId : undefined),
      encryptedMember: agentNet ? {
        active: () => current() && !closed && agentNet.active(),
        current: () => (current() && !closed ? agentNet.currentMember() : null),
        resolve: async (guard: () => void) => {
          guard();
          assertCurrent();
          if (closed || !agentNet.active()) {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Encrypted sharing member client unavailable');
          }
          const resolved = await agentNet.member();
          guard();
          assertCurrent();
          return resolved;
        },
      } : undefined,
      assertCurrent,
      bindSharedTaskHandler,
      deviceShareOwner,
      deviceShareGuest,
    };
  }
  const sshControllerLife = new AbortController();
  const sshControllerDrains = new Set<() => Promise<void>>();
  void sshAccess?.activate();
  const settingsRevocation = fixedSettings ? { capture: fixedSettings.capture, assertCurrent: fixedSettings.assertCurrent } : ownership ? {
    capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
      return committedSettings()?.capture(target) ?? { state: 'unknown', target, reason: 'evidence-unavailable' };
    },
    assertCurrent(capture: DeviceLinkRevocationCapture) {
      const committed = committedSettings();
      if (!committed) throw new DeviceLinkRevocationError({ state: 'unknown', target: capture.target, reason: 'evidence-unavailable' });
      committed.assertCurrent(capture);
    },
  } : null;
  const hostShareRevocation = createHostShareRevocation({
    settingsReadable: () => settings.inspectDeviceLinkSettings().status === 'ready',
    readDisabledControlDeviceIds: () => settings.readDeviceLinkSettings().disabledControlDeviceIds,
    remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
    deviceAccessGeneration: deviceId => access.deviceAccessGeneration(deviceId),
    readCloseEpoch,
  });
  const pluginSyncOnline = () => !closed && current() && deps.canRegister() && !delegatedToDaemon
    && !deps.profileHold?.() && client.getStatus() === 'online';
  const pluginSyncPeer = (peer: string) => pluginSyncOnline() && !isScopedPeer(peer) && peer !== client.getSelfDeviceId()
    && isDesktopPlatform(onlinePeers.get(peer)) && !settings.readDeviceLinkSettings().revokedControllers.includes(peer);
  pluginSync = attachHostPluginSyncLink({
    self: () => (pluginSyncOnline() ? client.getSelfDeviceId() ?? null : null),
    online: pluginSyncOnline,
    peers: () => [...onlinePeers.keys()].filter(pluginSyncPeer),
    peerName: peer => dispatch.getControllerDisplayName(peer) ?? peer.slice(0, 8),
    eligible: pluginSyncPeer,
    revokedByRemote: peer => pluginSyncRevokedBy.has(peer),
    send: (peer, frame) => {
      if (!pluginSyncPeer(peer)) throw new Error('device link unavailable');
      client.sendPush(peer, PLUGIN_SYNC_CHANNEL, frame);
    },
  });
  function onShareLinkLost(listener: (wirePeer: string | null) => void): () => void {
    const routed = routedClient;
    let carrier = routed?.crossAccountConnection();
    const offStatus = routed ? routed.onScopedConnectionStatus((connection, status) => {
      const previous = carrier;
      carrier = routed.crossAccountConnection();
      if (carrier !== previous || (connection === carrier && status !== 'online')) listener(null);
    }) : client.onStatusChange(status => { if (status !== 'online') listener(null); });
    const offRoute = client.onPeerRouteStateChanged(change => { if (change.state === 'offline') listener(change.deviceId); });
    return () => { offStatus(); offRoute(); };
  }
  const sharePeerOpens = directory?.shareSession ? createSharePeerOpenFlights({
    current,
    canRegister: () => deps.canRegister(),
    ownerScopeKey: activeOwnerScopeKey,
    ownerLifetime: getDataOwnerLifetime,
    readRegionScope: readReceivedCatalogRegionScope,
    profileHoldGeneration: () => deps.profileHoldGeneration?.(),
    isLinkReady: wirePeer => client.isLinkReady(wirePeer),
    needsLinkRecovery: wirePeer => client.needsLinkRecovery(wirePeer),
    isOutboundExplicitlyClosed: wirePeer => client.isOutboundExplicitlyClosed(wirePeer),
    connectionIdentity: wirePeer => {
      const connection = client.connectionFor(wirePeer);
      return {
        connection,
        connectionEpoch: connection.getConnectionEpoch(),
        peerLinkGeneration: client.getPeerLinkGeneration(wirePeer),
        closeEpoch: readCloseEpoch(wirePeer),
      };
    },
    readCloseEpoch,
    captureShareRevocation: (shareId, hostDeviceId, wirePeer) => captureHostShareRevocation({
      committedSettings: committedSettings(),
      readDisabledControlDeviceIds: () => settings.readDeviceLinkSettings().disabledControlDeviceIds,
      remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
      deviceAccessGeneration: deviceId => access.deviceAccessGeneration(deviceId),
      readCloseEpoch,
    }, shareId, hostDeviceId, wirePeer),
    openLink: (wirePeer, preSend) => performBackgroundLinkOpen(wirePeer, preSend, true),
    onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
    onSharePeerClosed: listener => {
      sharePeerCloseListeners.add(listener);
      return () => { sharePeerCloseListeners.delete(listener); };
    },
    onLinkLost: onShareLinkLost,
  }) : null;
  function shareLinkPorts(): ShareGuestOutboundLinkPorts {
    return {
      current,
      canRegister: () => deps.canRegister(),
      ownerScopeKey: activeOwnerScopeKey,
      readRegionScope: readReceivedCatalogRegionScope,
      profileHoldGeneration: () => deps.profileHoldGeneration?.(),
      assertWritable: () => { deps.maintenance?.assertAccepting(); refuseWhileHeld(); },
      receivedShareHost: shareId => catalog.receivedShareHost?.(shareId) ?? null,
      isLinkReady: wirePeer => client.isLinkReady(wirePeer) && (!sharePeerOpens || sharePeerOpens.isLinkAccepted(wirePeer)),
      needsLinkRecovery: wirePeer => client.needsLinkRecovery(wirePeer),
      isOutboundExplicitlyClosed: wirePeer => client.isOutboundExplicitlyClosed(wirePeer),
      connectionIdentity: wirePeer => {
        const connection = client.connectionFor(wirePeer);
        return {
          connection,
          connectionEpoch: connection.getConnectionEpoch(),
          peerLinkGeneration: client.getPeerLinkGeneration(wirePeer),
          closeEpoch: readCloseEpoch(wirePeer),
        };
      },
      captureShareRevocation: (shareId, hostDeviceId, wirePeer) => captureHostShareRevocation({
        committedSettings: committedSettings(),
        readDisabledControlDeviceIds: () => settings.readDeviceLinkSettings().disabledControlDeviceIds,
        remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
        deviceAccessGeneration: deviceId => access.deviceAccessGeneration(deviceId),
        readCloseEpoch,
      }, shareId, hostDeviceId, wirePeer),
      openLink: async (wirePeer, preSend, shareHostDeviceId) => {
        const executor = parseProviderSharePeer(wirePeer);
        if (executor && executor.deviceId !== shareHostDeviceId) shareExecutorPeers.set(wirePeer, shareHostDeviceId);
        await openBackgroundLink(wirePeer, preSend, shareHostDeviceId);
      },
      invoke: (wirePeer, args, guards) => trackOutboundInvoke(() => client.invoke(wirePeer, { channel: REMOTE_AGENT_CHANNEL, args },
        resolveRemoteInvokeTimeoutMs(REMOTE_AGENT_CHANNEL, args, 'desktop'), { ...guards, background: true, noResultCache: true })),
      onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
      onSharePeerClosed: listener => {
        sharePeerCloseListeners.add(listener);
        return () => { sharePeerCloseListeners.delete(listener); };
      },
      onLinkLost: onShareLinkLost,
      registerStop: listener => {
        shareOutboundStops.add(listener);
        return () => { shareOutboundStops.delete(listener); };
      },
    };
  }

  const daemonRelayListeners = new Set<() => void>();
  const runtime = {
    relay: {
      online: () => (delegatedToDaemon ? daemonEdgeStatus?.connected === true : client.getStatus() === 'online'),
      onChanged: (listener: () => void) => {
        const offClient = client.onStatusChange(() => listener());
        daemonRelayListeners.add(listener);
        return () => {
          offClient();
          daemonRelayListeners.delete(listener);
        };
      },
    },
    settings: {
      inspectDeviceLinkSettings: settings.inspectDeviceLinkSettings,
      onDeviceLinkSettingChanged: settings.onDeviceLinkSettingChanged,
    },
    captureLocalSshAccess: localSshAccess(deps.profileDir, sshAccess, () =>
      hostOwnsSettings() && current() && deps.canRegister()),
    captureSharedTaskTransport,
    hasSharedExecution: () => deviceShareOwner?.hasSharedExecution() ?? false,
    async invokeDeviceShare(shareId: string, request: unknown): Promise<unknown> {
      if (!deviceShareGuest) throwIpcError('PRECONDITION_FAILED', 'Shared device unavailable');
      return deviceShareGuest.invoke(shareId, request);
    },
    bindSharedTaskHandler,
    sshController: {
      signal: sshControllerLife.signal,
      onPeerChange(refresh: () => Promise<void>) {
        const presence = client.onPresenceChanged(() => { void refresh(); });
        const configuration = settings.onDeviceLinkSettingChanged(() => { void refresh(); });
        return () => { presence(); configuration(); };
      },
      self: () => current() && deps.canRegister() ? client.getSelfDeviceId() : null,
      changed: (listener: () => void) => client.onStatusChange(listener),
      onDrain(close: () => Promise<void>) {
        assertCurrent();
        sshControllerDrains.add(close);
        return () => { sshControllerDrains.delete(close); };
      },
      peer(id: string) {
        if (!current() || !deps.canRegister() || !id || isScopedPeer(id) || id === client.getSelfDeviceId() ||
            !isDesktopPlatform(onlinePeers.get(id)) || presenceDisabledPeers.has(id) || client.isOutboundExplicitlyClosed(id)) return null;
        return { desktop: true, name: dispatch.getControllerDisplayName(id) ?? undefined };
      },
      guard(id: string) {
        const check = captureSameAccountDeviceAccess(id, true);
        const closedAt = remoteLinkCloseEpochs.get(id) ?? 0;
        const control = access.remoteControlAccessGeneration();
        return () => {
          check();
          if ((remoteLinkCloseEpochs.get(id) ?? 0) !== closedAt || access.remoteControlAccessGeneration() !== control)
            throwIpcError('PERMISSION_DENIED', 'Device SSH authorization retired');
        };
      },
    },
    sshDeviceControlDisabled: (id: string) => !current() || settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(id),
    get settingsRevocation() {
      return ownership && hostOwnsSettings() ? null : settingsRevocation;
    },
    get shareRevocation() {
      return this.settingsRevocation ?? hostShareRevocation;
    },
    peerRegionShare: (shareId: string): boolean | null =>
      ('peerRegionShare' in catalog ? catalog.peerRegionShare?.(shareId) : undefined) ?? null,
    receivedSharesAllowed: (): boolean => 'receivedSharesAllowed' in catalog && catalog.receivedSharesAllowed(),
    readRelaySettings() {
      if (!current()) return null;
      const { agentNetEnabled, agentNetOnlyEncrypted, agentNetChangedBy, agentNetRemoved } = settings.readDeviceLinkSettings();
      return { agentNetEnabled, agentNetOnlyEncrypted, agentNetChangedBy, agentNetRemoved };
    },
    async listCompanionDevices() {
      assertCurrent();
      if (!companionControl || !deps.canRegister()) return [];
      const devices = await companionControl.directory();
      assertCurrent();
      return devices.filter(device => !isScopedPeer(device.deviceId)).map(device => ({
        ...device,
        isSelf: device.deviceId === client.getSelfDeviceId(),
        controlEnabled: access.isControllerAccessAllowed(device.deviceId),
      }));
    },
    async getCompanionReceiveVersion(peer: string) {
      deps.maintenance?.assertAccepting();
      const check = () => { assertPeerAccess(peer); refuseControlWhileHeld(); };
      check();
      await openReceiptLink(peer);
      const response = await trackOutboundInvoke(() => client.invoke(peer, { channel: COMPANION_CLOUD_CAPS_CHANNEL, args: [] },
        resolveRemoteInvokeTimeoutMs(COMPANION_CLOUD_CAPS_CHANNEL, [], 'desktop'), { preSend: check, background: true }));
      check();
      return response.ok ? companionCloudReceiveVersion(response.result) : 0;
    },
    companionHomeLink: {
      async handOver(peer: string, botId: string, target: string, options: CompanionSwitchOptions | undefined,
        assertWritable: () => void, trackReply: (check: () => void) => void) {
        const check = captureSameAccountDeviceAccess(peer, false);
        trackReply(check);
        const beforeSend = () => { check(); assertWritable(); };
        const args = options?.whenBusy ? [botId, target, { whenBusy: options.whenBusy }] : [botId, target];
        let reply;
        try {
          reply = await invokeSameAccountDevice(peer, COMPANION_CLOUD_HAND_OVER_CHANNEL, args, false, beforeSend);
        } catch (error) {
          check();
          if (isInFlightDeviceLinkError(error)) return { ok: false as const, code: 'REMOTE_RESULT_UNKNOWN' as const };
          throw error;
        }
        check();
        if (!reply.ok) return { ok: false as const, code: 'FAILED' as const };
        const result = parseCompanionCloudRemoteActionResult(reply.result);
        return result.ok ? result : { ...result, code: companionFailureCode(result.code) };
      },
      async version(peer: string) {
        const check = captureSameAccountDeviceAccess(peer, false);
        const reply = await invokeSameAccountDevice(peer, COMPANION_CLOUD_CAPS_CHANNEL, [], false, check);
        check();
        return reply.ok ? companionCloudCapsVersion(reply.result) : 0;
      },
      async targets(peer: string, botId?: string) {
        const check = captureSameAccountDeviceAccess(peer, false);
        const reply = await invokeSameAccountDevice(peer, COMPANION_CLOUD_TARGETS_CHANNEL, botId === undefined ? [] : [botId], false, check);
        check();
        if (!reply.ok) throwIpcError('PRECONDITION_FAILED', 'Companion home targets are unavailable');
        return parseCompanionCloudRemoteTargets(reply.result);
      },
    },
    captureOrcaCatalogAuthority: orcaCatalogAuthority.capture,
    getSelfDeviceId: () => client.getSelfDeviceId(),
    inboundDispatch: () => (current() ? inboundDispatchPort : null),
    async listAccountDevices(guard?: DeviceDirectoryReadGuard): Promise<{ devices: DeviceLinkDeviceView[]; accountDirectory?: true }> {
      assertCurrent();
      const holdGeneration = deps.profileHoldGeneration?.();
      const guarded = guard && { signal: guard.signal, assertCurrent() {
        assertCurrent();
        guard.signal.throwIfAborted();
        refuseWhileHeld();
        if (holdGeneration !== deps.profileHoldGeneration?.() || !deps.canRegister())
          throwIpcError('PERMISSION_DENIED', 'The device directory request is no longer current');
        guard.assertCurrent();
      } };
      guarded?.assertCurrent();
      if (!deps.canRegister() || !deps.listAccountDeviceViews)
        throwIpcError('PRECONDITION_FAILED', 'Device directory is unavailable');
      const result = await deps.listAccountDeviceViews(guarded);
      assertCurrent();
      guarded?.assertCurrent();
      if (!result || !Array.isArray(result.devices) || result.partial === true ||
          (guard && (result.encryptedOnly === true || result.accountDirectory === false)))
        throwIpcError('PRECONDITION_FAILED', 'Device directory is incomplete');
      const disabled = new Set((guard ? readControlForGuardedRequest() : settings.readDeviceLinkSettings()).disabledControlDeviceIds);
      return { devices: result.devices.map(device => ({ ...device,
        name: device.name?.trim() || device.selfName?.trim() || device.deviceId.slice(0, 8),
        controlEnabled: !disabled.has(device.deviceId),
        isSelf: device.deviceId === client.getSelfDeviceId(),
      })), ...(result.encryptedOnly !== true && result.accountDirectory !== false && deps.canRegister()
        ? { accountDirectory: true as const } : {}) };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void,
      noResultCache?: boolean, setupWindow?: AbortSignal) {
      if ((channel === SETUP_SNAPSHOT_CHANNEL || channel === SETUP_TRANSFER_CHANNEL) && setupWindow && assertRequestCurrent) {
        deps.maintenance?.assertAccepting();
        const generation = access.remoteControlAccessGeneration();
        const check = () => {
          setupWindow.throwIfAborted();
          if (delegatedToDaemon || issue === 'device-removed' || client.isOutboundExplicitlyClosed(peer) ||
              !access.isControllerAccessAllowed(peer) || access.remoteControlAccessGeneration() !== generation)
            throwIpcError('PERMISSION_DENIED', 'Migration connection is unavailable');
          assertRequestCurrent();
        };
        check();
        return trackOutboundInvoke(async () => {
          const finish = readControlForGuardedRequest().remoteControlEnabled ? undefined : holdSetupConnection(setupWindow, peer);
          let receivedReply = false;
          try {
            if (client.needsLinkRecovery(peer) || (!client.isLinkReady(peer) && !canStartOnSession(peer))) {
              const connection = client.connectionFor(peer);
              try {
                await connection.waitUntilOnline(5_000);
              } catch (error) {
                if (error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED') {
                  setupWindow.throwIfAborted();
                  throwIpcError('SETUP_LOCAL_CONNECTION_UNAVAILABLE', 'This computer could not connect for migration');
                }
                throw error;
              }
            }
            const reply = await sendSameAccountRequest(peer, channel, args, false, check, noResultCache);
            receivedReply = true;
            return reply;
          } finally {
            finish?.(receivedReply);
          }
        });
      }
      return invokeSameAccountDevice(peer, channel, args, false, assertRequestCurrent, noResultCache);
    },
    invokeTaskMigration(deviceId: string, channel: string, args: unknown[], options?: TaskMigrationOutboundOptions) {
      const work = taskCopyOutbound.invoke(deviceId, channel, args, options);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    uploadTaskMigrationFile(deviceId: string, body: Buffer, options: TaskMigrationUploadOptions) {
      if (!taskCopyPeerAttachments) return Promise.reject(new Error('MIGRATION_HOST_NOT_READY'));
      const work = taskCopyPeerAttachments.uploadTaskMigrationFile(deviceId, body, options);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    discardTaskMigrationFile(deviceId: string, ref: string, options: TaskMigrationDiscardOptions) {
      if (!taskCopyPeerAttachments) return Promise.reject(new Error('MIGRATION_HOST_NOT_READY'));
      const work = taskCopyPeerAttachments.discardTaskMigrationFile(deviceId, ref, options);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    discardTaskMigrationFileVerified(deviceId: string, ref: string, options: TaskMigrationDiscardOptions) {
      if (!taskCopyPeerAttachments) return Promise.reject(new Error('MIGRATION_HOST_NOT_READY'));
      const work = taskCopyPeerAttachments.discardTaskMigrationFileVerified(deviceId, ref, options);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    inspectTaskCopyPeerAttachmentPolicy(peerDeviceId: string | null): TaskCopyPeerAttachmentPolicySnapshot {
      if (!taskCopyPeerAttachments) {
        return {
          allowed: false,
          blockedReason: 'settings-unavailable',
          selfHostedRelay: { state: 'unreadable' },
          agentNetEnabled: false,
          agentNetOnlyEncrypted: false,
          encryptedTransportActive: false,
          directTransportActive: false,
          peerPathPreference: null,
        };
      }
      return taskCopyPeerAttachments.inspectPolicy(peerDeviceId);
    },
    isRemotePluginTargetAvailable(peerId: string): boolean {
      const localSettings = settings.readDeviceLinkSettings();
      const directAvailable = !delegatedToDaemon && hasOfflineDirectPath(peerId);
      const directPeer = remotePluginDirectTargets.read(peerId, directAvailable);
      const live = onlinePeers.has(peerId);
      const platform = live ? (onlinePeers.get(peerId) ?? null) : (directPeer?.platform ?? null);
      const app = live ? getControllerApp(peerId) : directPeer?.app;
      if (
        !current() || closed || !deps.canRegister() || Boolean(deps.profileHold?.())
        || isScopedPeer(peerId) || isSharedTaskPeer(peerId) || peerId === client.getSelfDeviceId()
        || !(live || directPeer) || !isDesktopPlatform(platform) || !isCindyApp(app)
        || !(live ? remoteControlEnabledPeers.has(peerId) : Boolean(directPeer?.remoteControlEnabled))
        || presenceDisabledPeers.has(peerId) || revokedByRemote.has(peerId)
        || localSettings.revokedControllers.includes(peerId)
        || localSettings.disabledControlDeviceIds.includes(peerId)
        || client.isOutboundExplicitlyClosed(peerId)
      ) {
        return false;
      }
      if (delegatedToDaemon) {
        return Boolean(
          daemonEdgeStatus?.connected
          && activeDaemonInboundBridge?.invokeOutbound
          && activeDaemonInboundBridge?.openOutboundLink,
        );
      }
      const connection = client.connectionFor(peerId);
      return connection.getStatus() === 'online' || directAvailable;
    },
    getRemoteLinkCloseEpoch: (deviceId: string) => remoteLinkCloseEpochs.get(deviceId) ?? 0,
    onRemoteLinkClosed(listener: (deviceId: string) => void): () => void {
      remoteLinkCloseListeners.add(listener);
      return () => { remoteLinkCloseListeners.delete(listener); };
    },
    onRemotePushChannel(listener: RemotePushChannelListener): () => void {
      remotePushListeners.add(listener);
      return () => { remotePushListeners.delete(listener); };
    },
    invokePluginManagement(peer: string, args: unknown[], guards: { preSend(): void; beforeDispatch?(): void }) {
      return invokeSameAccountDevice(peer, REMOTE_RESOURCE_INVOKE_CHANNEL, args, true, guards.preSend,
        undefined, undefined, guards.beforeDispatch);
    },
    remotePluginCallService,
    notifyRemotePluginCatalogChanged() {
      remotePluginCallService.scheduleLocalCatalogChange();
    },
    captureRemoteAgentAccess,
    invokeGuardedProviderCatalog(peer: string, args: unknown[], guard: DeviceDirectoryReadGuard) {
      return invokeSameAccountRead(peer, 'maker:provider:list', args, guard);
    },
    async invokeGuardedAgentStatus(peer: string, agentKind: string, guard: DeviceDirectoryReadGuard) {
      if (!committedSettings()) throw new DeviceLinkRevocationError({ state: 'unknown', target: ['device', peer], reason: 'evidence-unavailable' });
      return invokeSameAccountRead(peer, 'maker:agent:status', [agentKind, { binaryOnly: true }], guard, () => {
        if (!acceptedLinks.declares(peer, DEVICE_LINK_CAPABILITY_AGENT_STATUS_BINARY_ONLY_V1))
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Read-only agent status is unknown for this link');
      });
    },
    invokeGuardedDeviceRead: (read: GuardedDeviceRead) => invokeGuardedDeviceRead(read),
    createReceivedCatalogInvoke: (options?: ReceivedCatalogOutboundOptions, kind?: ReceivedShareReadKind): CatalogInvoke =>
      createReceivedCatalogOutboundInvoker({
        current,
        canRegister: () => deps.canRegister(),
        ownerScopeKey: activeOwnerScopeKey,
        ownerLifetime: getDataOwnerLifetime,
        authRealm: () => catalog.authRealm?.(),
        readRegionScope: readReceivedCatalogRegionScope,
        profileHoldGeneration: () => deps.profileHoldGeneration?.(),
        receivedShareHost: shareId => catalog.receivedShareHost?.(shareId) ?? null,
        isLinkReady: wirePeer => client.isLinkReady(wirePeer) && (!sharePeerOpens || sharePeerOpens.isLinkAccepted(wirePeer)),
        isOutboundExplicitlyClosed: wirePeer => client.isOutboundExplicitlyClosed(wirePeer),
        connectionIdentity: wirePeer => {
          const connection = client.connectionFor(wirePeer);
          return {
            connection,
            connectionEpoch: connection.getConnectionEpoch(),
            peerLinkGeneration: client.getPeerLinkGeneration(wirePeer),
            closeEpoch: readCloseEpoch(wirePeer),
          };
        },
        readCloseEpoch,
        captureShareRevocation: (shareId, hostDeviceId, wirePeer) => captureHostShareRevocation({
          committedSettings: committedSettings(),
          readDisabledControlDeviceIds: () => settings.readDeviceLinkSettings().disabledControlDeviceIds,
          remoteControlAccessGeneration: () => access.remoteControlAccessGeneration(),
          deviceAccessGeneration: deviceId => access.deviceAccessGeneration(deviceId),
          readCloseEpoch,
        }, shareId, hostDeviceId, wirePeer),
        invokeGuardedDeviceRead,
        onAccessChanged: listener => access.onRemoteControlAccessChanged(listener),
        onSharePeerClosed: listener => {
          sharePeerCloseListeners.add(listener);
          return () => { sharePeerCloseListeners.delete(listener); };
        },
        registerStop: abort => {
          receivedCatalogStops.add(abort);
          return () => { receivedCatalogStops.delete(abort); };
        },
      }, options, kind),
    adaptReceivedPeerCatalog: (peer: PeerCatalog | null, options?: ReceivedCatalogOutboundOptions): PeerCatalog | null =>
      adaptReceivedPeerCatalog(peer, {
        current,
        canRegister: () => deps.canRegister(),
        ownerScopeKey: activeOwnerScopeKey,
        ownerLifetime: getDataOwnerLifetime,
        authRealm: () => catalog.authRealm?.(),
        readRegionScope: readReceivedCatalogRegionScope,
        profileHoldGeneration: () => deps.profileHoldGeneration?.(),
        registerStop: abort => {
          receivedCatalogStops.add(abort);
          return () => { receivedCatalogStops.delete(abort); };
        },
        signal: options?.signal,
        assertAuthorized: options?.assertAuthorized,
        timeoutMs: options?.timeoutMs,
      }),
    guardedReadPartitions: () => guardedReads.partitions(),
    async drainGuardedDeviceReads() {
      await Promise.allSettled([...guardedReads.works(), ...(sharePeerOpens?.works() ?? [])]);
    },
    createShareGuestOutboundLink: () => createShareLinks(shareLinkPorts()).ownerConversation,
    createShareExecutorLink: () => createShareLinks(shareLinkPorts()).executor,
    invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?: () => void; noResultCache?: boolean; cancelBeforeWrite?: AbortSignal }) {
      return invokeSameAccountDevice(peer, channel, args, true, options?.beforeDispatch, options?.noResultCache, options?.cancelBeforeWrite);
    },
    async invokeOrcaWorkerBridge(peer: string, args: unknown[]) {
      deps.maintenance?.assertAccepting();
      const assertOwner = () => {
        assertCurrent();
        if (!deps.canRegister() || isScopedPeer(peer))
          throwIpcError('PERMISSION_DENIED', 'An authorized Lead device is required');
      };
      assertOwner();
      await openReceiptLink(peer);
      assertOwner();
      return trackOutboundInvoke(() => client.invoke(peer, { channel: ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, args },
        resolveRemoteInvokeTimeoutMs(ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, args, 'desktop'),
        { preSend: assertOwner, background: true }));
    },
    getKnownDeviceName: (id: string) => current() ? dispatch.getControllerDisplayName(id) ?? null : null,
    providerShareRuns: {
      limitUsage: () => {
        const host = remoteAgentHost;
        return host && current() ? host.limitUsage() : null;
      },
      activeControllers: (): string[] => (current() ? dispatch.providerShareActiveControllers() : []),
      async revalidateModelAccess(): Promise<void> {
        const host = remoteAgentHost;
        if (host && current()) await host.revalidateModelAccess();
      },
    },
    async abortProviderShareReshare(match: (controller: string) => boolean, reshareKey: string): Promise<void> {
      assertCurrent();
      const host = remoteAgentHost;
      if (!host) return;
      await host.abortReshare(controller => isProviderSharePeer(controller) && match(controller), reshareKey);
    },
    getSessionActivityMap: () => (current() ? activityTracker.getSessionActivityMap() : new Map()),
    getPublishableActivityMap: () => (current() ? activityTracker.getPublishableActivityMap() : new Map()),
    getSessionActivitySnapshot: (sessionId: string) => {
      if (!current()) return null;
      const snapshot = activityTracker.getSessionActivitySnapshots().find(item => item.sessionId === sessionId);
      if (!snapshot) return null;
      return activityTracker.isInboxTurnSilenced(sessionId) ? { ...snapshot, inflightSilenced: true } : snapshot;
    },
    acknowledgeSessionRead: (sessionId: string, intent?: 'passive' | 'explicit', expectedCompletionToken?: string) => (
      current()
        ? activityTracker.acknowledgeRead(
            sessionId,
            intent === 'explicit' ? 'explicit' : 'passive',
            expectedCompletionToken,
            { allowUnversionedManualUnread: true },
          )
        : Promise.resolve()
    ),
    markSessionUnread: (sessionId: string) => (
      current() ? activityTracker.markManualUnread(sessionId) : Promise.resolve({ marked: false })
    ),
    listManualUnreadSessionIds: () => (
      current() ? activityTracker.listManualUnreadSessionIds() : []
    ),
    releaseSilentTurnHold: (sessionId: string) => {
      if (current()) activityTracker.releaseSilentTurnHold(sessionId);
    },
    hasOrcaConfirmationChannel: (id: string) =>
      current() && getControllersForTopic(`session:${id}`).some(peer => {
        try { assertPeerAccess(peer); return !offlineControllers.has(peer); }
        catch { return false; }
      }),
    captureControllerWriteAccess: (peer: string) => {
      if (!current()) return null;
      const holdGeneration = deps.profileHoldGeneration?.() ?? 0;
      const check = captureResourceAccess(peer, true);
      return () => {
        check();
        if ((deps.profileHoldGeneration?.() ?? 0) !== holdGeneration) throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
      };
    },
    canAuthorize: (peer: string) => current() && client.getStatus() === 'online' && deps.canRegister()
      && settings.readDeviceLinkSettings().remoteControlEnabled && !settings.readDeviceLinkSettings().revokedControllers.includes(peer),
    desktopState: () => {
      const s = settings.readDeviceLinkSettings();
      if (!deps.canRegister()) {
        return {
          remoteControlEnabled: false,
          remoteTerminalEnabled: false,
          keepAwake: s.keepAwake,
          ...(s.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
          linkStatus: 'stopped' as const,
          connectionIssue: null,
          standby: false,
          controlledBy: [],
          revokedControllers: [] as string[],
          disabledControlDeviceIds: [] as string[],
          unresponsiveDeviceIds: [] as string[],
        };
      }
      return {
        remoteControlEnabled: s.remoteControlEnabled,
        ...(typeof s.remoteTerminalEnabled === 'boolean' ? { remoteTerminalEnabled: s.remoteTerminalEnabled } : {}),
        keepAwake: s.keepAwake,
        ...(s.remotePowerControlEnabled === true ? { remotePowerControlEnabled: true } : {}),
        linkStatus: delegatedToDaemon
          ? (daemonEdgeStatus?.connected ? 'online' as const : 'connecting' as const)
          : client.getStatus(),
        connectionIssue: effectiveConnectionIssue(),
        standby: false,
        controlledBy: dispatch.getActiveControllers(),
        revokedControllers: s.revokedControllers,
        disabledControlDeviceIds: s.disabledControlDeviceIds,
        unresponsiveDeviceIds: [] as string[],
      };
    },
    state: () => ({ enabled: settings.readDeviceLinkSettings().remoteControlEnabled,
      status: delegatedToDaemon
        ? (daemonEdgeStatus?.connected ? 'online' : 'connecting')
        : client.getStatus(),
      issue: delegatedToDaemon
        ? (deps.canRegister() ? (daemonEdgeStatus?.issue ?? null) : 'host-login-required')
        : (deps.canRegister() ? issue : 'host-login-required'),
      ...(deps.canRegister() && (delegatedToDaemon ? daemonEdgeStatus?.issue : issue) === 'device-removed' && deps.officialDeviceLinkFetch
        ? { hint: `This Host was removed from the account. Run ${rejoinCommand} to bring it back.` } : {}),
      controllers: dispatch.getActiveControllers(),
      ...(agentNet ? { agentNet: { enabled: settings.readDeviceLinkSettings().agentNetEnabled === true, active: agentNet.active(),
        ...(agentNet.active() && compatibilityIssue ? { compatibilityIssue } : {}) } } : {}) }),
    ownsRelayConnection: () => deps.canRegister()
      && (delegatedToDaemon || client.getStatus() !== 'stopped' || deps.remoteDesktop?.claimsConnection() === true),
    dispatchDaemonBusinessInvoke: (src: string, channel: string, args: unknown[]) => {
      deps.maintenance?.assertAccepting();
      return deviceFiles.admit(src, channel, () => dispatch.dispatchDaemonBusinessInvoke(src, channel, args));
    },
    sameAccountCapabilities: () => dispatch.sameAccountCapabilities(),
    agentNetSharingNode: () => agentNetSharing,
    resolveAgentNetPoolMember: async (check: () => void) => {
      check();
      assertCurrent();
      if (!agentNet || closed) return null;
      const live = agentNet.currentMember();
      if (live) return live;
      const resolved = await agentNet.member();
      check();
      assertCurrent();
      return resolved;
    },
    linkedShareBinding: () => agentNet && current() ? linkedShareBinding : null,
    sameAccountPresence: () => (current() ? sameAccountPresence : null),
    handleDaemonInboundLinkAccepted: (link: Parameters<typeof dispatch.noteDaemonInboundLinkAccepted>[0]) => {
      if (delegatedToDaemon && daemonInboundBridgeAttached) dispatch.noteDaemonInboundLinkAccepted(link);
    },
    handleDaemonInboundLinkClosed: (event: {
      srcDeviceId: string;
      connectionEpoch: number;
      linkGeneration: number;
    }) => {
      if (delegatedToDaemon && daemonInboundBridgeAttached) {
        dispatch.noteDaemonInboundLinkClosed(event.srcDeviceId, event.connectionEpoch, event.linkGeneration);
      }
    },
    handleDaemonPeerPresence(snapshot: PresenceSnapshot) {
      if (delegatedToDaemon && daemonInboundBridgeAttached) {
        handlePeerPresence(snapshot);
      }
    },
    handleDaemonRemotePush(event: { srcDeviceId: string; channel: string; payload: unknown; id?: string }) {
      if (!delegatedToDaemon || !daemonInboundBridgeAttached) return;
      if (event.srcDeviceId && isScopedPeer(event.srcDeviceId)) {
        sharePeerPush.route({ src: event.srcDeviceId, id: event.id, channel: event.channel });
        return;
      }
      handleRemotePushFrame(event.srcDeviceId, event.channel, event.payload);
    },
    handleDaemonRemoteLinkClose(event: { srcDeviceId: string; reason?: LinkClosePayload['reason'] }) {
      if (!delegatedToDaemon || !daemonInboundBridgeAttached || !event.srcDeviceId || !current()) return;
      if (isScopedPeer(event.srcDeviceId)) {
        noteSharePeerClose(event.srcDeviceId, event.reason);
        return;
      }
      if (event.reason !== 'transport-timeout') {
        daemonOutboundLinks.delete(event.srcDeviceId);
        remoteLinkCloseEpochs.set(event.srcDeviceId, (remoteLinkCloseEpochs.get(event.srcDeviceId) ?? 0) + 1);
        for (const listener of remoteLinkCloseListeners) {
          try { listener(event.srcDeviceId); } catch { }
        }
      }
      if (event.reason === 'revoked') {
        markPeerRevokedByRemote(event.srcDeviceId);
        notifyRemotePush(event.srcDeviceId, DEVICE_LINK_PUSH.ACCESS_REVOKED);
      }
    },
    setDelegatedToDaemon(
      delegated: boolean,
      settingsSync?: ((patch: { remoteControlEnabled: boolean; remoteDesktopEnabled: boolean; revokedControllers: string[] }) => void) | null,
      inboundBridge?: HostDaemonBridgePort | null,
    ) {
      const previousConnectionIssue = effectiveConnectionIssue();
      if (deps.maintenance?.closed) deps.maintenance.invalidate();
      delegatedToDaemon = delegated;
      pluginSync?.changed();
      onDaemonSettingsSync = delegated ? (settingsSync ?? null) : null;
      dispatch.setRemoteDesktopDelegatedCheck(delegated ? () => true : null);
      if (!delegated || !inboundBridge) {
        daemonInboundBridgeAttached = false;
        activeDaemonInboundBridge = null;
        daemonOutboundLinks.clear();
        dispatch.attachDaemonInboundBridge(null);
      }
      if (!delegated) {
        daemonEdgeStatus = null;
        daemonConnectionIssue = null;
      }
      publishHostDeviceLinkStatusChanged();
      publishHostDeviceLinkConnectionIssueIfChanged(previousConnectionIssue);
      sync();
      if (delegated && inboundBridge) {
        daemonOutboundLinks.clear();
        activeDaemonInboundBridge = inboundBridge;
        dispatch.attachDaemonInboundBridge(inboundBridge);
        daemonInboundBridgeAttached = true;
        for (const snap of inboundBridge.currentPresenceSnapshots?.() ?? []) {
          handlePeerPresence(snap);
        }
      }
    },
    syncRegistrationState() {
      sync();
    },
    setDaemonEdgeStatus(edge: { connected: boolean; issue: string | null }) {
      const previousConnectionIssue = effectiveConnectionIssue();
      const wasConnected = daemonEdgeStatus?.connected === true;
      const previousIssue = daemonEdgeStatus?.issue ?? null;
      daemonEdgeStatus = edge;
      if (edge.issue !== previousIssue) daemonConnectionIssue = daemonRendererConnectionIssue(edge.issue);
      if (deps.maintenance?.closed && wasConnected !== edge.connected) deps.maintenance.invalidate();
      if (delegatedToDaemon && daemonInboundBridgeAttached && wasConnected && !edge.connected) {
        daemonOutboundLinks.clear();
        onlinePeers.clear();
        presenceDisabledPeers.clear();
        remoteControlEnabledPeers.clear();
        remotePluginDirectTargets.clear();
        revokedByRemote.clear();
        dispatch.noteDaemonEdgeOffline();
        remotePluginCallService.onTransportDisconnected();
      }
      publishHostDeviceLinkStatusChanged();
      publishHostDeviceLinkConnectionIssueIfChanged(previousConnectionIssue);
      if (wasConnected !== edge.connected) {
        for (const listener of [...daemonRelayListeners]) {
          try { listener(); } catch { }
        }
      }
    },
    async buildRemoteDaemonEdgeConfig(desktopOnly = false) {
      const renew = daemonEdgeStatus?.issue !== 'device-removed';
      const canSync = () => current() && deps.canRegister() && (!renew || daemonEdgeStatus?.issue !== 'device-removed');
      if (!canSync()) return null;
      const reportedName = normalizeAgentNetReportedName(deviceName());
      const enrolled = await agentNet?.exportEnrolledIdentity(renew).catch(() => null);
      if (enrolled && canSync()) {
        const fallbackToken = desktopOnly ? null : await deps.getToken().catch(() => null);
        if (!canSync()) return null;
        return {
          mode: 'agent-net' as const,
          deviceName: reportedName,
          relayUrl: enrolled.relayUrl,
          certificate: enrolled.certificate,
          rootPublicKey: enrolled.rootPublicKey,
          signingPrivateKey: enrolled.signingPrivateKey,
          transportPrivateKey: enrolled.transportPrivateKey,
          ...(fallbackToken
            ? {
                fallbackWsUrl: deps.getWsUrl(),
                fallbackAuthorizationScheme: 'Bearer' as const,
                fallbackAccessToken: fallbackToken,
                fallbackExpiresAt: decodeJwtExpMs(fallbackToken),
              }
            : {}),
        };
      }
      const accessToken = desktopOnly ? null : await deps.getToken();
      if (!accessToken || !canSync()) return null;
      return {
        mode: 'delegated-relay' as const,
        deviceName: reportedName,
        wsUrl: deps.getWsUrl(),
        accessToken,
        expiresAt: decodeJwtExpMs(accessToken),
      };
    },
    async setEnabled(enabled: boolean) {
      assertCurrent();
      deps.maintenance?.assertAccepting();
      refuseHostSettingWrite();
      if (enabled) refuseControlWhileHeld();
      if (enabled && !deps.canRegister()) throw new Error(loginHint);
      const confirmation = await settlePublishedMemberPolicy(
        settings.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          if (enabled) refuseControlWhileHeld();
          return enabled;
        }),
        sync,
      );
      return { ...this.state(), ...(confirmation && { pending: true }) };
    },
    async setAgentNetEnabled(enabled: boolean) {
      assertCurrent();
      deps.maintenance?.assertAccepting();
      refuseHostSettingWrite();
      refuseControlWhileHeld();
      if (!agentNet) throw new Error('Agent-Net is not available on this Host.');
      const removed = enabled && settings.readDeviceLinkSettings().agentNetEnabled !== true && await agentNet.removedFromAccount();
      assertCurrent();
      const rejoin = removed ? (await this.rejoin({ agentNet: true })).rejoin : undefined;
      assertCurrent();
      await settings.updateDeviceLinkSetting('agentNetEnabled', () => {
        assertCurrent();
        refuseControlWhileHeld();
        return enabled;
      });
      sync(); return { ...this.state(), ...(rejoin ? { rejoin } : {}) };
    },
    async rejoin(options?: { agentNet?: boolean }) {
      try {
        assertCurrent();
        deps.maintenance?.assertAccepting();
        refuseControlWhileHeld();
        if (!deps.canRegister()) throw new Error(loginHint);
        const officialFetch = deps.officialDeviceLinkFetch;
        if (!officialFetch) throw new Error('This Host has no official Device Link service to rejoin.');
        const { agentNet: agentNetOutcome } = await rejoinRemovedDevice({
          selfHostedRelaySelected: () => false,
          officialFetch: (path, opts) => officialFetch(path, opts),
          rejoinAgentNet: async () => (agentNet ? agentNet.rejoin({ force: options?.agentNet === true }) : 'skipped'),
          agentNetRequired: () => false,
          restartConnection: () => sync(),
          assertCurrent,
          warn: (message, error) => log.warn(`${message}: ${error instanceof Error ? error.message : String(error)}`),
        });
        const hint = agentNetOutcome === 'requires-approval'
          ? `Rejoined on Device Link. Agent-Net needs approval. Remove this Host from My Devices on another signed-in device, then run ${rejoinCommand} again.`
          : agentNetOutcome === 'failed'
            ? `Rejoined on Device Link. Agent-Net could not be restored yet; run ${rejoinCommand} again later.`
            : undefined;
        return { ...this.state(), rejoin: { result: 'rejoined' as const, agentNet: agentNetOutcome, ...(hint ? { hint } : {}) } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'DEVICE_REJOIN_UNSUPPORTED') {
          return { ...this.state(), rejoin: { result: 'unsupported' as const,
            hint: 'The Cindy service does not support rejoining yet. ' +
              (deps.unattended ? serviceLoginHint : 'Sign in again with cindy-host login.') } };
        }
        log.warn(`rejoin failed: ${message}`);
        return { ...this.state(), rejoin: { result: 'failed' as const, hint: `Could not rejoin: ${message}` } };
      }
    },
    async revoke(deviceId: string) {
      deps.maintenance?.assertAccepting();
      const confirmation = await revoke(deviceId);
      return { ...this.state(), ...(confirmation && { pending: true }) };
    },
    resolveRemoteAgentClaudeSessionId(sdkSessionId: string): string | null {
      if (closed) return null;
      return remoteAgentHost?.resolveClaudeSessionId(sdkSessionId) ?? null;
    },
    remoteAgentTurnRunningProviders(): string[] {
      if (closed) return [];
      return remoteAgentHost?.turnRunningProviders() ?? [];
    },
    async sshAccess(action: string, body: { publicKey?: unknown; label?: unknown; fingerprint?: unknown }) {
      assertCurrent();
      if (action !== 'ssh-access-status') deps.maintenance?.assertAccepting();
      if (action.startsWith('ssh-access-') && action !== 'ssh-access-status') refuseHostSettingWrite();
      if (!sshAccess) throw new Error('SSH access is not available on this Host');
      return runSshAccessCommand(sshAccess, action, body);
    },
    trackTaskMigrationActivity(admit: boolean): () => void {
      if (admit) {
        try {
          if (closed) throw new Error('closed');
          deps.maintenance?.assertAccepting();
        } catch {
          throw new Error('MIGRATION_HOST_NOT_READY');
        }
      }
      const token = {};
      taskMigrationActivity.add(token);
      return () => { taskMigrationActivity.delete(token); };
    },
    maintenanceActivity(): { ownerStamp: HostIpcOwnerStamp; count: number | null; settled: boolean } {
      if (closed) {
        return stopSettled
          ? { ownerStamp: runtimeOwner, count: taskMigrationActivity.size, settled: !taskMigrationActivity.size }
          : { ownerStamp: runtimeOwner, count: null, settled: false };
      }
      if (
        !current()
        || !matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp())
        || Boolean(deps.profileHold?.())
        || Boolean(businessWriteHold?.())
        || authRecovery !== null
      ) {
        return { ownerStamp: runtimeOwner, count: null, settled: false };
      }
      const remoteActiveExpected = settings.readDeviceLinkSettings().remoteControlEnabled && deps.canRegister();
      if (delegatedToDaemon) {
        if (
          daemonEdgeStatus?.issue === 'revocation-unresolved'
          || (remoteActiveExpected && (!daemonInboundBridgeAttached || daemonEdgeStatus?.connected !== true))
        ) {
          return { ownerStamp: runtimeOwner, count: null, settled: false };
        }
      } else if (remoteActiveExpected) {
        if (client.getStatus() !== 'online' || (agentNet?.active() ?? false) !== agentNetWasActive) {
          return { ownerStamp: runtimeOwner, count: null, settled: false };
        }
      } else if (client.getStatus() !== 'stopped' && (!setupWindows.size || !deps.canRegister())) {
        return { ownerStamp: runtimeOwner, count: null, settled: false };
      }
      const count = dispatch.maintenanceActiveCount()
        + pending.size
        + taskMigrationActivity.size
        + outboundInvokesInFlight
        + receiptLinks.size
        + guardedReads.works().length
        + (sharePeerOpens?.works().length ?? 0)
        + receivedCatalogStops.size
        + (remoteAgentHost?.maintenanceActiveCount() ?? 0)
        + (sshTunnel?.openCount() ?? 0)
        + (webTunnel?.openCount() ?? 0)
        + (packagePeer?.activeCount() ?? 0)
        + (pluginManagement?.activeCount() ?? 0);
      return { ownerStamp: runtimeOwner, count, settled: false };
    },
    async sshAccessSignedOut() {
      await sshAccess?.signedOut();
    },
    async stop() {
      if (closed) return;
      closed = true;
      remotePluginCallService.onAccountChanged();
      sshControllerLife.abort();
      await Promise.allSettled([...sshControllerDrains].map(close => close()));
      companionLive?.dispose();
      sharedTaskHandlerToken = null;
      sharedTaskCapabilityActive = false;
      for (const stopRequest of receivedCatalogStops) {
        try { stopRequest(); } catch { }
      }
      receivedCatalogStops.clear();
      for (const stopShareOutbound of [...shareOutboundStops]) {
        try { stopShareOutbound(); } catch { }
      }
      shareOutboundStops.clear();
      sharePeerOpens?.dispose();
      shareExecutorPeers.clear();
      sharePeerCloseListeners.clear();
      sameAccountPeerOnlineListeners.clear();
      cancelPluginOauth(); sshAccess?.deactivate(); sshTunnel?.dispose(); webTunnel?.closeAll();
      usageAndPlugins.dispose();
      releaseSetupWindows();
      deps.companionEntry?.dispose();
      groupEntry?.dispose?.();
      offPluginAccess();
      pluginManagement?.invalidate();
      offRemoteAgentAccess?.(); offRemoteAgentAccess = null;
      const activeRemoteControllers = (() => {
        try {
          return remoteAgentHost?.activeControllers?.() ?? [];
        } catch {
          return [];
        }
      })();
      dispatch.setRemoteAgentHandler(null);
      dispatch.setDeviceRemoteSettingsRemoteHandler(null);
      offWolAccess();
      dispatch.setWolRemoteHandler(null);
      hostWolService.dispose();
      taskCopyInbound?.dispose();
      taskCopyOutbound.dispose();
      taskCopyPeerAttachments?.dispose();
      dispatch.setPeerAppUpdateRemoteHandler(null);
      dispatch.setCloudPrivateInvokeHandler(null);
      clearInterval(poll); pluginSync?.detach(); pluginSync = null; offSettings(); offEvents(); offPresence(); offPeerRoute(); offPeerPath(); offControllerFrames(); remotePushListeners.clear(); remoteLinkCloseListeners.clear(); remotePluginDirectTargets.clear(); offIssue(); offCompatibilityIssue?.(); offCompatibilityStatus?.(); offStatus(); offScopedStatus?.(); unbind(); historyQuery.dispose();
      offlineControllers.clear(); dispatch.setDispatchPresenceOfflineCheck(null);
      dispatch.setSessionsSubscribedListener(null); dispatch.setHistoryToolNameReader(() => ''); activityTracker.dispose();
      dispatch.setDeviceShareDispatchHost(null);
      deviceShareGuest?.close();
      deviceShareOwner?.close();
      deviceShareOwner = null;
      dispatch.dropAllControllers(client, 'shutdown', activeRemoteControllers); deviceFiles.dispose(); client.stop(); agentNet?.close(); registry.clear(); clearControllerPlatforms();
      await Promise.allSettled([releaseApps(), remoteAgentHost?.dispose()]);
      remoteAgentHost = null;
      await Promise.allSettled([
        ...pending, ...guardedReads.works(), ...(sharePeerOpens?.works() ?? []),
        dispatch.drainInboundExecutions(), packagePeer?.drain(), taskCopyPeerAttachments?.drain(), pluginManagement?.drain(),
      ]);
      botBoundary.setRemoteBotSessionLookup(null);
      stopSettled = true;
    },
  };
  return runtime;
}
