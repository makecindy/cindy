import { COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_FLUSH_CHANNEL, COMPANION_CLOUD_HAND_OVER_CHANNEL,
  COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION, companionCloudReceiveVersion } from '@cindy/device-link';
import { registerCompanionCloudControl, type CompanionCloudControl } from '../../desktop/src/main/companion-cloud/control.js';
import type { HostOrca } from './agent/orca.js';
import { controllerHasTopic, getControllersForTopic } from '../../desktop/src/main/device-link/subscriptions.js';
import { randomUUID } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { holdError, type ProfileHold } from './agent/profile-hold.js';
/** Node assembly of the existing Device Link host. Identity, admission, replay,
 * visibility and revocation remain in the same dispatcher as desktop. */
import { requestPluginOauth, invalidatePluginOauth, supportsRemotePluginOauth } from '../../desktop/src/main/plugin-oauth/runtime.js';
import WebSocket from 'ws';
import { AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL } from '../../desktop/src/shared/agentIsland.js';
import {
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_HISTORY_MESSAGES_CHANNEL, DL_SESSION_HANDOFF_CHANNEL, MACHINE_STATUS_CHANNEL,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, ORCA_REMOTE_WORKER_CAPS_CHANNEL, ORCA_WORKER_PERMISSION_PREFERENCE,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_RELEASE_CHANNEL,
  WOL_WAKE_CHANNEL,
  readWolPeerLinkIdentity,
  readInputDeliveryClientIds,
  type InputDeliveryProjection,
  REMOTE_AGENT_CHANNEL, REMOTE_AGENT_PLUGIN_ENGINE_KIND, SESSION_ACTIVITY_CHANNEL, SESSION_DELETE_STATUS_CHANNEL, TASK_ACTIVITY_SNAPSHOT,
  PLUGIN_COLLECTION, PLUGIN_ENGINES_CHANGED_CHANNEL, REMOTE_RESOURCE_CHANGED_CHANNEL,
  DeviceLinkClient, DeviceLinkError, RoutedDeviceLinkClient, isProviderSharePeer, isScopedPeer, resolveRemoteInvokeTimeoutMs, SSH_ACCESS_ANNOUNCE_CHANNEL,
  type DeviceInfo, type DeviceLinkClientOptions, type DeviceLinkPeerRouteStateChanged, type DeviceView, type LinkAcceptPayload, type MachineStatus,
  REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL,
  parseRemoteResourceManifestRequest, parseRemoteCollectionListRequest, parseRemoteResourceGetRequest, parseRemoteActionInvokeRequest,
  botGroupViewTopic,
} from '@cindy/device-link';
import type { Maker } from '@cindy/maker-core';
import { createRemoteAgentHost, type RemoteAgentHost } from '../../desktop/src/main/remote-agent/host/runHost.js';
import { hostedStartOptions } from '../../desktop/src/main/remote-agent/host/hostedStartOptions.js';
import type { SshAccessTarget } from '../../desktop/src/main/ssh-access/sshAccessTargetCore.js';
import { createHostSshAccessTarget, runSshAccessCommand, type HostSshAccessMachine } from './ssh-access.js';
import { createAgentNetNode, type AgentNetNodePorts } from '../../desktop/src/main/device-link/agentNetNode.js';
import { rejoinRemovedDevice } from '../../desktop/src/main/device-link/deviceRejoin.js';
import { AgentNetSessionLinks, agentNetSessionLane, routeSessionPeers, type PeerLinks } from '@cindy/agent-net';
import { HOST_CONTRACT_CHANNELS } from '@cindy/maker-shared/host-channel-contract';
import type { TaskTagRequest } from '@cindy/maker-shared';
import { BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND, BOT_GROUP_READ_ONLY_PRIMITIVE } from '@cindy/maker-shared/botGroupChat';
import { createInboundDispatch, type InboundDispatchPorts } from '../../desktop/src/main/device-link/dispatch.js';
import { createResumableFileTransferHost } from '../../desktop/src/main/device-link/resumableFileTransferCore.js';
import { createLocalAuthorizedTransferWorkdirValidator } from '../../desktop/src/main/device-link/resumableFileTransferRoots.js';
import type { createScheduleOperations } from '../../desktop/src/main/maker-ipc/scheduleOperationsCore.js';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.js';
import { RemoteResourceRegistry, RemoteResourceRegistryError, type RemoteResourceProvider } from '../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { toLegacyUsdModelPricing } from '../../desktop/src/main/maker-ipc/usageHandlers.js';
import { createDeviceLinkSettingsStore } from '../../desktop/src/main/device-link/settings-store.js';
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
import { getDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { attachRemoteWorkerModelIdentities } from '../../desktop/src/main/localDb/orcaTeamStore.js';
import { readRemoteSessionDeletionStatus } from '../../desktop/src/main/localDb/remoteSessionDeletionStatus.js';
import { withSendToSessionLock } from '../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { TASK_TAG_CHANNEL } from '../../desktop/src/main/localDb/ipc/taskTagService.js';
import { createRemoteHistoryHandler } from '../../desktop/src/main/localDb/ipc/history.js';
import { listPluginSessionStatuses } from '../../desktop/src/main/maker-ipc/pluginObserveTasks.js';
import { parseSessionStatusIds, SESSION_STATUS_PROJECTION } from '../../desktop/src/shared/pluginObserve.js';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from '../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { createInteractionProjection, projectInteractionDismissedForRemote } from '../../desktop/src/main/cindy-brain/interactionProjection.js';
import { isValidGhostGrantConfirmDecision } from '../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { RECOVERY_CHECKPOINT_MARKER } from '../../desktop/src/main/maker-ipc/recoveryMarker.js';
import { checkRemoteWorkingDir, remoteWorkingDirRejectionToIpcError } from '../../desktop/src/main/device-link/remote-workdir-guard.js';
import { desktopTransferCodec } from '../../desktop/src/main/device-link/transferCodec.js';
import { clearControllerPlatforms, clearControllerPlatformsExcept, isDesktopPlatform, setControllerPlatform, supportsRemoteGhostGrantPlatform } from '../../desktop/src/main/device-link/controllerPlatform.js';
import { createHostWebSocketAgent } from './outbound.mjs';
import { MESSAGE_METADATA_REFRESH } from './events.mjs';
import { createDnsFallbackLookup } from '../../desktop/src/main/device-link/dnsFallbackLookup.js';
import { createLogger } from '../../desktop/src/main/logger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../../desktop/src/main/maker-ipc/channels.js';
import { MCP_APPS_INVOKE } from '../../desktop/src/shared/mcpApps.js';
import { deviceLinkInvokeControllerSupports, getDeviceLinkInvokeContext, isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin, readDeviceLinkInvokeSourceDevice, runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.js';
import { explicitPorts } from './agent/explicit-ports.js';
import { listDir, mkdirP, statPath } from '../../desktop/src/main/fsBrowse/core.js';
import { requireObject, requireString } from '../../desktop/src/main/utils/ipcValidate.js';
import { createHostSessionActivityTracker } from './agent/session-status-activity.js';
import { getHostNewMakerDefaults, getHostNewMakerDefaultsByVendor } from './agent/remote-draft-preferences.js';
import { applyHostNewMakerDraftPref, applyHostNewMakerWorktreePref } from './agent/remote-draft-preferences.js';
import { getNewMakerWorktreeBranchPreference, applyNewMakerWorktreeBranchPreference } from './agent/worktree-branch-preferences.js';
import { readGitSafetySettingsState } from '../../desktop/src/main/maker-host/git-safety-settings-store.js';
import { stampDirectSendSourceDevice } from '../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import type { MainOwnedInputBoundaryStamp } from '../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import { registerMakerSessionSendHandler } from '../../desktop/src/main/maker-ipc/sessionSendHandler.js';
import { registerStopAgentTaskHandler, type StopAgentTaskHandlerDeps } from '../../desktop/src/main/maker-ipc/stopAgentTaskHandler.js';
import type { createPiSubagentControl } from '../../desktop/src/main/maker-ipc/piSubagentControlCore.js';
import type { HostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { registerNewMakerWorktreeBranchPreferenceHandler } from '../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import { registerPrecreatedWorktreeDiscardHandler } from '../../desktop/src/main/maker-ipc/precreatedWorktreeDiscardHandler.js';
import type { IpcHandlerRegistry } from '../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { registerSessionHandoffHandlers } from '../../desktop/src/main/maker-ipc/sessionHandoffCore.js';
import { movedTaskRejection } from '../../desktop/src/main/task-migration/moveFence.js';
import { verifyTaskActionReceiptRemotely } from '../../desktop/src/main/maker-ipc/remoteTaskActionReceipt.js';
import { createRemoteWorkerModelsHandler, type OrcaRemoteWorkerHost, type OrcaRemoteWorkerHostDeps } from '../../desktop/src/main/maker-ipc/orcaRemoteWorkerHost.js';
import type { HostRemoteWorkerRequest } from './agent/orca-remote-worker.js';
import type { DeviceLinkDeviceView } from '../../desktop/src/shared/deviceLinkIpc.js';
import { assertBackgroundLinkAccepted, linkOpenCapabilities } from '../../desktop/src/main/device-link/backgroundLink.js';
import type { CreateWorktreeReq } from '../../desktop/src/main/worktree/types.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../desktop/src/shared/ipc-errors.js';
import { createHostRemotePluginManagement } from './plugins/remote-management.js';
import type { createHostPluginRuntime } from './plugins/runtime.js';
import { createHostPackageFilePeer } from './plugins/package-file-peer.js';
import { createTelegramRemoteControl, type TelegramRemoteSource } from '../../desktop/src/main/device-link/telegramRemoteControl.js';
import { createTeammatesCollection } from '../../desktop/src/main/localDb/ipc/botRemoteManagementCore.js';
import { createBotRemoteSettingsHost } from '../../desktop/src/main/localDb/ipc/botRemoteSettingsHost.js';
import { createBotImDiscoveryOps } from '../../desktop/src/main/localDb/ipc/botRemoteSettingsOps.js';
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

/**
 * What each port the Host hands the shared inbound dispatch (dispatch.ts InboundDispatchPorts) can do
 * while a desktop uses this profile (coexistence plan A, reviewer 2026-11-17):
 * - `read`: reads, or changes only this process's memory (controller access generations, the broadcast
 *   tap, pending plugin authorizations); nothing in the profile is written.
 * - `service-gate`: reaches the Host service, whose gate refuses writes while held (service.mjs).
 * - `refused-at-entry`: writes without the service, so refused here (refuseWhileHeld below).
 * - `unbound`: not passed; the dispatcher answers NOT_SUPPORTED or skips it (dispatch.ts `unavailable`).
 * A port that is not listed here, or is bound against its entry, stops the Host device link from
 * starting; the list is pinned in device-link.test.mjs.
 */
export const HOST_DISPATCH_PORTS_WHILE_HELD = Object.freeze({
  sameAccountCapabilities: 'read',
  allowBotGroupViewTopics: 'read',
  readUsageWidgetSnapshot: 'unbound',
  configureStandbyGuestCleanup: 'unbound',
  prepareShareAvailability: 'unbound',
  readZhipuCodingPlanAccountUsage: 'unbound',
  isRemoteProviderInvocationAllowed: 'unbound',
  readKimiCodingAccountUsage: 'unbound',
  readOpenCodeGoAccountUsage: 'unbound',
  // `/api/task-tags/execute`, refused by the service gate while held.
  executeTaskTags: 'service-gate',
  TASK_TAG_CHANNEL: 'read',
  // Only the package inbox, with an authorization check on every staged write.
  requestFilePeer: 'refused-at-entry',
  stopFilePeers: 'read',
  requestTaskMigration: 'unbound',
  delegatedProviderShareGuestAccess: 'unbound',
  locallyProvenProviderShareDelegation: 'unbound',
  delegatedProviderShareLeases: 'unbound',
  invalidateProviderShareDelegation: 'unbound',
  app: 'read',
  remoteDesktop: 'unbound',
  requestRemoteDesktop: 'unbound',
  remoteCredentialHost: 'unbound',
  readDeviceLinkSettings: 'read',
  // remoteControlAccessCore.ts: generation counters and the observed-revocation set, in memory.
  noteControllerAccessAllowed: 'read',
  noteControllerAccessDenied: 'read',
  syncRemoteControlAccessGeneration: 'read',
  requestPluginOauth: 'refused-at-entry',
  // Cancels pending authorizations in memory only (plugin-oauth/runtime.ts invalidatePluginOauth,
  // transactions.ts cancelPeer, authentication.ts invalidate); nothing stored is deleted.
  invalidatePluginOauth: 'read',
  // The invoke registry: contract channels call the service (gated); maker:create-session and
  // MCP_APPS_INVOKE are refused where they are registered.
  dispatchLocalInvoke: 'service-gate',
  hasLocalChannel: 'read',
  assertRemoteBotInvocationAllowed: 'read',
  projectRemoteSessionResult: 'read',
  projectRemoteBotPush: 'read',
  hasRemoteBotSessionLookup: 'read',
  setRemoteBotSessionLookup: 'read',
  // No shared-task host is set on the Host (setSharedTaskDispatchHost), so these answer "unavailable".
  captureSharedTaskPeer: 'read',
  captureSharedTaskPush: 'read',
  assertSharedTaskInvoke: 'read',
  sharedTaskMetadataTopic: 'read',
  sharedTaskAccessFailure: 'read',
  fetchLocalMediaToOss: 'unbound',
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
  // ssh-access.ts: status reads only read; enrolment, withdrawal and every file write are refused while held
  // (the target's canWrite port), because the desktop's own target owns the profile's record and block then.
  sshAccessTarget: 'refused-at-entry',
  remoteVoiceCall: 'unbound',
  remoteTerminal: 'unbound',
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

type ServiceResult = { status: number; body: any };
/** How long a connection waits for this Host's stored Agent-Net identity (the signed transport statement) at most. */
const TRANSPORT_STATEMENT_WAIT_MS = 2_000;
export interface HostDeviceLinkPorts {
  getOrca?(): HostOrca | null;
  remoteWorker?(request: HostRemoteWorkerRequest): OrcaRemoteWorkerHost | null;
  inputDelivery?(id: string, clientIds?: string[], supportsUnsentInputs?: boolean): Promise<InputDeliveryProjection | undefined>;
  profileDir: string;
  piSubagent: ReturnType<typeof createPiSubagentControl> & Pick<StopAgentTaskHandlerDeps, 'getLiveSession'>;
  /** Assembled by Host startup; Device Link only validates and forwards requests. */
  worktree: HostWorktreeLifecycle;
  version: string;
  getWsUrl(): string;
  getToken(): Promise<string | null>;
  canRegister(): boolean;
  telegram?: {
    source(): TelegramRemoteSource | null;
    officialStatus?(): import('../../desktop/src/shared/hookControlIpc.js').OfficialTelegramStatus | undefined;
    listAdoptable(): Promise<BotImAdoptablePersonalBotsPayload>;
  };
  discord?(): Pick<ReturnType<typeof createHostDiscord>, 'readStatus' | 'listChannels' | 'setChannelAccess'> | null;
  refreshToken?(): Promise<void>;
  invoke(path: string, body?: any, context?: { caller: string }): Promise<ServiceResult>;
  schedules?: ReturnType<typeof createScheduleOperations>;
  readMachineStatus?(): Promise<MachineStatus>;
  releaseAuthCaller?(caller: string): void;
  isBusyForProjectArchive(sessionId: string): boolean;
  hasPendingQueuedWork?(sessionId: string): boolean;
  readSessionActivityMeta?(sessionId: string): Promise<{ title: string | null; workingDir: string | null; agentKind: string | null } | null>;
  getHistoryToolName?(sessionId: string, toolUseId: string): string;
  sessionInTurn(sessionId: string, options?: { excludeSettling?: boolean }): boolean;
  hasPendingInteraction(sessionId: string): boolean;
  onProjectTaskStatus(sessionId: string, status: 'active' | 'archived'): void;
  preparePiSkillRuntime(id: string, workingDir: string, route?: { model: string; nextInputChars?: number }): Promise<void>;
  createRuntimeSession(input: unknown): Promise<unknown>;
  closeRuntimeSession(sessionId: string, opts?: unknown): Promise<void>;
  /** The desktop-compatible maker:send transaction (agent/input-queue.mjs). */
  send(sessionId: string, message: unknown, createOpts?: unknown, sendOpts?: unknown): Promise<unknown>;
  /** Captures the current clear boundary and input generation before a direct send. */
  assertRemoteInputControlBoundary(sessionId: string, opts: unknown): Promise<MainOwnedInputBoundaryStamp>;
  /** The desktop-compatible extra-directory grant flow, including validation and rollback. */
  setExtraDirs(sessionId: string, dirs: string[]): Promise<string[] | { dirs: string[] } | void>;
  /** Optional host event hub used to mirror draft and worktree preference changes. */
  publish?(event: any): void;
  /** A precreated Worktree is claimed as soon as its DB row or live runtime exists. */
  isSessionClaimed(sessionId: string): Promise<boolean>;
  autoTitle?: {
    generateTitle(rawRequest: unknown): Promise<{ title: string | null }>;
    regenerateTitle(rawRequest: unknown): Promise<{ title: string | null }>;
  };
  /** Coexistence plan A: the refusal while a desktop uses this profile, or null. */
  profileHold?(): ProfileHold | null;
  /** Host write admission, including owner handoff. Device controls keep their desktop hold policy. */
  businessWriteHold?(): ProfileHold | null;
  profileHoldGeneration?(): number;
  /** The remote plugin OAuth entry; the desktop's plugin-oauth runtime unless a test passes its own. */
  requestPluginOauth?(peer: string, raw: unknown): Promise<unknown>;
  /** Cancels a peer's (or every) pending plugin authorization in memory; the runtime's unless a test passes its own. */
  invalidatePluginOauth?(peer?: string): void;
  remotePlugins?: {
    runtime: Awaited<ReturnType<typeof createHostPluginRuntime>>;
    transfer?: Pick<Parameters<typeof createHostPackageFilePeer>[0], 'executablePath' | 'iceServers'>;
  };
  subscribe(listener: (event: any) => void): () => void;
  // Cloud revocation is required before narrowing a persisted standby grant.
  availabilityPolicy?: ReturnType<typeof createAvailabilityPolicy>;
  disableShareAvailability(shareId: string): Promise<void>;
  createWebSocket?: ConstructorParameters<typeof DeviceLinkClient>[0]['createWebSocket'];
  sessionHandoff?: (isSelfDeviceId: (id: string) => boolean) =>
    Omit<Parameters<typeof registerSessionHandoffHandlers>[1], 'validate' | 'captureAccess'> &
    { readModels: NonNullable<OrcaRemoteWorkerHostDeps['readModels']> };
  mcpApps?: {
    invoke(caller: string, sessionId: string, input: unknown): Promise<unknown>;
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
  /**
   * Agent-Net (docs/agent-net-session-plan.md 阶段 5): this Host's identity and node on the account's official network.
   * Its 「Agent-Net (Beta)」 setting lives in the same settings file as the Desktop's and is off by default; while it is off
   * nothing here changes the Device Link client's behaviour.
   */
  agentNet?: Omit<AgentNetNodePorts, 'enabled' | 'current'>;
  /**
   * The official Device Link REST with this Host's account token, for 「重新加入」 (`POST /api/device-link/rejoin`, deviceRejoin.ts).
   * Absent: `cindy-host remote rejoin` reports that this Host cannot rejoin.
   */
  officialDeviceLinkFetch?(path: string, opts: { method: 'POST'; body: Record<string, never>; timeoutMs: number }): Promise<unknown>;
  /**
   * The account's device ids (the official Device Link device list) for the SSH access target's membership check, read on
   * the shared membership schedule; absent or null: removed devices are only dropped once a list can be read.
   */
  deviceDirectory?(): Promise<readonly string[] | null>;
  /** Fresh same-account directory, used to choose an execution computer. */
  listAccountDeviceViews?(): Promise<{ devices?: DeviceView[]; partial?: boolean; encryptedOnly?: boolean; accountDirectory?: boolean } | null>;
  /**
   * The machine SSH access manages (ssh-access.ts `nodeSshAccessMachine`). Absent: this Host does not offer SSH access
   * (requests answer [SSH_ACCESS_UNAVAILABLE]) and never touches ~/.ssh.
   */
  sshAccessMachine?: HostSshAccessMachine;
  /**
   * Same-account remote plugin-engine hosting (`maker:remote-agent:v1` with `pluginEngines: true`):
   * lets another computer of this account run its tasks on plugin engines this Host opened for remote use.
   */
  remoteAgentPluginEngines?: {
    getMaker(): Pick<Maker, 'startHostedAgentSession'> | null;
    isOffered(providerId: string, model?: string): boolean;
    supportsHostToolsOnly(providerId: string): boolean;
    onAccessChanged?(listener: () => void): () => void;
    managedSkills?(): Promise<Array<{ command: string; dir: string }>>;
  };
  /** Owner-bound Chat Server identity and existing settings actions for local teammates. */
  companionEntry?: RemoteResourceProvider & {
    dispose(): void;
    invokeSettingsAction?: ReturnType<typeof import('./agent/companion-entry.js').createHostCompanionEntry>['invokeSettingsAction'];
  };
  /** Group data and management are assembled by the account owner, never by a controller payload. */
  groupEntry?: (
    captureAccess: (peer: string, write: boolean) => () => void,
    hasViewer: (groupId?: string) => boolean,
  ) => RemoteResourceProvider & { executionReady?(): boolean; dispose?(): void };
  /** Host Pi kernel management, exposed through the existing remote-resource protocol. */
  piKernel?: RemoteResourceProvider;
  companionControl?: {
    receiveVersion(): number;
    active(assertAccess: () => void): CompanionCloudControl | null;
    holdGeneration(): number;
    directory(): Promise<readonly DeviceView[]>;
  };
}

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
  const policy = deps.availabilityPolicy ?? createAvailabilityPolicy(deps.disableShareAvailability);
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => deps.profileDir, ...policy });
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
    const work = releaseApps(ids).catch(() => { log.warn('MCP App controller cleanup failed'); });
    pending.add(work); void work.finally(() => pending.delete(work));
  }
  let closed = false;
  let issue: string | null = null;
  const owner = activeOwnerScopeKey();
  const current = () => !closed && activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending();
  const assertCurrent = () => { if (!current()) throw new Error('[NOT_FOUND] Host account changed'); };
  const controllerAllowed = (peer: string) => current() && deps.canRegister() && !isScopedPeer(peer)
    && settings.readDeviceLinkSettings().remoteControlEnabled && access.isControllerAccessAllowed(peer);
  const call = async (path: string, body?: any) => {
    assertCurrent();
    const source = getDeviceLinkInvokeContext();
    // The dispatcher has already admitted the channel. Authentication mutations
    // remain owner-only and use the actual controller, never a payload identity.
    const context = source && !source.sharedTask ? { caller: `device:${source.controllerDeviceId}` } : undefined;
    if (context) appCallers.add(source!.controllerDeviceId);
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
    mergeSupported: false,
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
  const interactions = createInteractionProjection(supportsRemotePluginOauth);
  for (const contract of HOST_CONTRACT_CHANNELS) {
    // Account switch and in-Host login routes are desktop-window local only (S2: never over device-link).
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
  // The desktop answers `maker:usage:model-pricing` (device-link v1) with the flat USD projection and
  // `-v2` with the native quotes (usageHandlers.ts). Both contract entries share one Host path, which
  // answers v2 for the renderer; v2 is not on the device-link allowlist, so v1 is projected here.
  const assertSameAccountHistoryAccess = () => {
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || isScopedPeer(context.controllerDeviceId)) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    if (!botBoundary.hasRemoteBotSessionLookup()) {
      throwIpcError('PRECONDITION_FAILED', 'Task visibility is not ready');
    }
  };
  const readRemoteHistory = createRemoteHistoryHandler();
  registry.register(DL_HISTORY_MESSAGES_CHANNEL, ([request]) => {
    assertSameAccountHistoryAccess();
    return readRemoteHistory(request);
  });
  registry.register('local-db:messages:around-client-id', ([sessionId, clientId, opts]) => {
    assertSameAccountHistoryAccess();
    return call('/api/messages/around-client-id', { sessionId, clientId, opts });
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
        // Orca owns its permission card until it settles, even if the Agent turn has ended.
        if (deps.hasPendingInteraction(id) || deps.getOrca?.()?.pendingConfirmations(id).length) {
          flags.set(id, { phase: 'needs-interaction', attention: true });
        } else if (!tracked && deps.sessionInTurn(id, { excludeSettling: true })) {
          // An explicit read can clear the terminal while the queue still holds the turn for history writes.
          flags.set(id, { phase: 'running', attention: false });
        }
      }
      return flags;
    });
    if (!current()) throwIpcError('PERMISSION_DENIED', 'Host account changed');
    return { sessions };
  });
  registry.register('maker:usage:model-pricing', async () => toLegacyUsdModelPricing(await call('/api/usage/model-pricing', {})));
  // Coexistence plan A: while a desktop uses this profile, a new task's runtime and a plugin page's
  // calls (they write through the plugin) are refused, as the service refuses other writes.
  const businessWriteHold = deps.businessWriteHold ?? deps.profileHold;
  const assertWritable = (held: ProfileHold | null | undefined) => {
    if (held) throw holdError(held);
  };
  const refuseWhileHeld = () => assertWritable(businessWriteHold?.());
  const refuseControlWhileHeld = () => assertWritable(deps.profileHold?.());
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
  // Project-directory browsing uses the same pure helpers as the desktop. The Device Link
  // allowlist admits these channels only for same-account controllers, and the paths always
  // refer to this Host's filesystem, never the controller's.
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
  // The remote project/draft flow reads the Host-owned persisted mirror. The getter
  // hydrates the shared reader on first use after every Host restart.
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
  const worktrees = deps.worktree;
  registry.register('worktree:detect-cwd', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    try {
      const result = await worktrees.detect(requireString(body.cwd, 'cwd'));
      assertCurrent();
      return result;
    } catch {
      throwIpcError('INTERNAL', 'Worktree directory probe failed');
    }
  });
  registry.register('worktree:list-branches', async ([raw]) => {
    assertCurrent();
    const body = requireObject(raw);
    const result = await worktrees.listBranches(requireString(body.baseRepo, 'baseRepo'));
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
  registry.register('worktree:create', async ([raw]) => {
    refuseWhileHeld();
    assertCurrent();
    const body = requireObject(raw);
    const request: CreateWorktreeReq = {
      sessionId: requireString(body.sessionId, 'sessionId'),
      baseRepo: requireString(body.baseRepo, 'baseRepo'),
      name: requireString(body.name, 'name'),
      sourceBranch: requireString(body.sourceBranch, 'sourceBranch'),
      ...(body.recoveryKey !== undefined ? { recoveryKey: requireString(body.recoveryKey, 'recoveryKey') } : {}),
      ...(body.ephemeral !== undefined ? { ephemeral: body.ephemeral === true } : {}),
    };
    const context = getDeviceLinkInvokeContext();
    const result = await worktrees.createWorktree(request, {
      // The controller starts the task in this directory right after the reply; on the Host nothing
      // else waits for the background checkout, so answer only once the whole tree is written.
      awaitFullCheckout: true,
      // Experience routing only: mobile/unknown controllers keep using their local ref.
      refreshDefaultSource: !context || isDesktopPlatform(context.controllerPlatform),
      assertWriteAllowed: () => { refuseWhileHeld(); assertCurrent(); },
    });
    assertCurrent();
    return result;
  });
  const ipcRegistry: IpcHandlerRegistry = {
    handle: (channel, handler) => registry.register(channel, args => handler(undefined, ...args)),
  };
  // Both the Subagents panel and the message-card stop target this data owner.
  // The shared service owns run/child validation and runner ownership; the
  // transport only admits the authenticated controller and checks profile hold.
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
  // Reverse receipt validation uses the same Device Link client and target as inbound
  // admission. One open per peer, only while a handoff actually needs it.
  const receiptLinks = new Map<string, Promise<void>>();
  async function openReceiptLink(peer: string): Promise<void> {
    if (!client.needsLinkRecovery(peer)) return;
    const opening = receiptLinks.get(peer);
    if (opening) return opening;
    const work = (async () => {
      const accepted = await client.openLink(peer, {
        controllerName: deviceName(),
        protocolVersion: 1,
        appVersion: deps.version,
        capabilities: linkOpenCapabilities([CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1], false),
      });
      assertBackgroundLinkAccepted(accepted, {
        hasOutboundSubscriptions: () => false,
        closeLink: () => client.closeLink(peer, 'user', 'outbound'),
      });
    })();
    receiptLinks.set(peer, work);
    try { await work; }
    finally { receiptLinks.delete(peer); }
  }
  function captureSameAccountDeviceAccess(peer: string, forRemoteAgent: boolean) {
    const deviceGeneration = access.deviceAccessGeneration(peer);
    const holdGeneration = deps.profileHoldGeneration?.();
    const assertOutbound = () => {
      assertCurrent();
      if (forRemoteAgent) refuseWhileHeld();
      if (!deps.canRegister() || !peer || isScopedPeer(peer) || peer === client.getSelfDeviceId() ||
          settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(peer) ||
          access.deviceAccessGeneration(peer) !== deviceGeneration ||
          (forRemoteAgent && deps.profileHoldGeneration?.() !== holdGeneration))
        throwIpcError('PERMISSION_DENIED', 'Execution computer authorization changed or is unavailable');
    };
    assertOutbound();
    return assertOutbound;
  }

  async function invokeSameAccountDevice(peer: string, channel: string, args: unknown[], forRemoteAgent: boolean, assertRequestCurrent?: () => void, noResultCache?: boolean, cancelBeforeWrite?: AbortSignal, beforeDispatch?: () => void) {
    const assertOutbound = captureSameAccountDeviceAccess(peer, forRemoteAgent);
    const check = () => { assertOutbound(); assertRequestCurrent?.(); };
    check();
    if (cancelBeforeWrite) {
      cancelBeforeWrite.throwIfAborted();
      if (!client.isLinkReady(peer) || client.needsLinkRecovery(peer)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
      }
    } else await openReceiptLink(peer);
    check();
    const result = await client.invoke(peer, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
      { preSend: check, background: true, noResultCache, cancelBeforeWrite, beforeDispatch });
    // A poll can contain new requests for files, commands or MCP on this
    // computer. Recheck the same authority before the poller consumes them.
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
  if (deps.telegram) {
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
    const management = createBotRemoteSettingsHost({
      owner: () => owner,
      readOfficialTelegram: im.officialStatus,
      isOwnerCurrent: expected => expected === owner && current(),
      controllerAllowed,
      // Host-wide IM discovery does not require a buddy and never adopts one.
      botVisible: async () => false,
      ops: {
        ...createBotImDiscoveryOps(() => im.listAdoptable()),
        ...(deps.discord ? {
          'channels.im.personalDiscord.status': async () => requireDiscord().readStatus(),
          'channels.im.personalDiscord.listChannels': async call => requireDiscord().listChannels(call.args.connectionId),
          'channels.im.personalDiscord.setChannelAccess': editDiscordChannels,
        } : {}),
      },
    });
    const collection = createTeammatesCollection({ settings: true });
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
  if (deps.piKernel) {
    const provider = deps.piKernel;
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
  deps.getOrca?.()?.register({
    handle(channel, handler) {
      const readOnly = channel === MAKER_INVOKE.WORKER_LIST || channel.startsWith('local-db:orca-workflows:');
      registry.register(channel, async args => {
        const caller = getDeviceLinkInvokeContext();
        if (!caller || caller.sharedTask) throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
        const readPreference = channel === ORCA_WORKER_PERMISSION_PREFERENCE && args.length === 0;
        const assertAccess = captureControllerAccess(caller.controllerDeviceId, !readOnly && !readPreference);
        assertAccess();
        const orca = deps.getOrca?.();
        if (!orca) throwIpcError('PRECONDITION_FAILED', 'Collaboration is unavailable');
        const result = await orca.controllerInvoke(assertAccess, () => handler(undefined, ...args));
        assertAccess();
        return result;
      });
    },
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
      // As on the desktop (register.ts): the sender learns where a moved task continues.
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
          // Releasing an existing receipt changes no task data on this computer.
          // A held profile still refuses new handoffs and validates no delivery.
          if (!input.release) refuseWhileHeld();
        };
        assertValidationAccess();
        return verifyTaskActionReceiptRemotely(async () => {
          await openReceiptLink(peer);
          const args = [{ action: 'validate-task-action', ...input }];
          const response = await client.invoke(peer, { channel: DL_SESSION_HANDOFF_CHANNEL, args },
            resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, args, 'desktop'),
            { preSend: assertValidationAccess, background: true });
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
  registerPrecreatedWorktreeDiscardHandler(ipcRegistry, {
    assertCaller: () => { refuseWhileHeld(); assertCurrent(); },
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
  });
  registerMakerSessionSendHandler(ipcRegistry, {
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
    // The grant transaction exposes metadata internally; the wire contract is the applied subset.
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
  // Both writes reply and push only after the file is replaced (no synchronous I/O on this event loop).
  const publishDefaults = async () => {
    deps.publish?.({ type: 'new_maker_defaults_changed', defaults: await getHostNewMakerDefaultsByVendor() });
  };
  registry.register(MAKER_INVOKE.APPLY_NEW_MAKER_DRAFT_PREF, async ([pref]) => {
    refuseWhileHeld();
    const result = await applyHostNewMakerDraftPref(pref);
    assertCurrent();
    await publishDefaults();
    return result;
  });
  registry.register(MAKER_INVOKE.APPLY_NEW_MAKER_WORKTREE_PREF, async ([pref]) => {
    refuseWhileHeld();
    const result = await applyHostNewMakerWorktreePref(pref);
    assertCurrent();
    await publishDefaults();
    return result;
  });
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
      refuseWhileHeld();
      assertCurrent();
      const snapshot = await applyNewMakerWorktreeBranchPreference(input);
      assertCurrent();
      return snapshot;
    },
    broadcast: (_channel, snapshot) => deps.publish?.({ type: 'new_maker_worktree_branch_changed', snapshot }),
  });
  registry.register(MAKER_INVOKE.GIT_SAFETY_GET, () => {
    assertCurrent();
    return readGitSafetyWire();
  });
  registry.register('maker:create-session', async ([input]) => {
    const body = requireObject(input);
    const requestedId = typeof body.id === 'string' && body.id ? body.id : null;
    const create = async () => {
      refuseWhileHeld();
      assertCurrent();
      const result = await deps.createRuntimeSession(input) as { sessionId?: unknown };
      if (typeof result?.sessionId === 'string') {
        try { await worktrees.backfillWorktreePath(result.sessionId); }
        catch (error) { log.warn('Worktree path backfill failed', error); }
      }
      assertCurrent();
      return result;
    };
    // The precreated flow supplies its id up front. Serialize the DB/runtime
    // claim and path backfill with discard/cancel's final ownership check.
    return requestedId ? withSendToSessionLock(requestedId, create) : create();
  });
  registry.register(MAKER_INVOKE.CLOSE_SESSION, async ([sessionId, opts]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    refuseWhileHeld();
    await deps.closeRuntimeSession(sessionId, opts);
    assertCurrent();
  });
  registry.register(SESSION_DELETE_STATUS_CHANNEL, async args => {
    assertCurrent();
    const result = await readRemoteSessionDeletionStatus(args);
    assertCurrent();
    return result;
  });
  registry.register('local-db:sessions:patch-meta', async ([id, rawPatch]) => {
    assertCurrent();
    const sessionId = requireString(id, 'id');
    const raw = requireObject(rawPatch, 'patch');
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
    const update = () => call('/api/sessions/update', { sessionId, patch, ...(deleteTarget ? { deleteTarget } : {}) });
    if (patch.status !== 'deleted') return update();
    const caller = getDeviceLinkInvokeContext();
    if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'Same-account controller required');
    const assertSessionDeleteAccess = captureControllerAccess(caller.controllerDeviceId, true);
    assertSessionDeleteAccess();
    return runDeviceLinkInvokeContext({ ...caller, assertSessionDeleteAccess }, update);
  });
  registry.register(PROJECT_ARCHIVE_CHANNEL, ([input]) => {
    // The preview is a read. Like project-info writes at the service boundary,
    // apply is refused on entry and rechecked at the write boundary after waiting.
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
        deps.onProjectTaskStatus(sessionId, status);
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
      if ('agentDeviceId' in options) throw new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support remote execution');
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
    const work = registry.dispatch(channel, args);
    pending.add(work);
    try { const result = await work; assertCurrent(); return result; }
    finally { pending.delete(work); }
  };
  const cancelPluginOauth = deps.invalidatePluginOauth ?? invalidatePluginOauth;
  const tags = { executeTaskTags: (request: TaskTagRequest) =>
    call('/api/task-tags/execute', { request }) };
  /** This Host runs on Agent-Net right now (set once the node exists, below). */
  let agentNetActive = (): boolean => false;
  const unboundPorts = Object.fromEntries(Object.entries(HOST_DISPATCH_PORTS_WHILE_HELD)
    .filter(([, kind]) => kind === 'unbound').map(([name]) => [name, undefined]));
  /** 「允许我的其他设备 SSH 到这台电脑」 (ssh-access.ts), created once the connection exists below. */
  let sshAccess: SshAccessTarget | null = null;
  /** Online peers and their self-reported platform, for SSH access announcements. */
  const onlinePeers = new Map<string, string | null>();
  const presenceDisabledPeers = new Set<string>();
  const remotePlugins = deps.remotePlugins;
  let pluginManagement: ReturnType<typeof createHostRemotePluginManagement> | undefined;
  let packagePeer: ReturnType<typeof createHostPackageFilePeer> | undefined;
  const dispatchPorts = explicitPorts<InboundDispatchPorts>({
    allowBotGroupViewTopics: !!groupEntry,
    ...(unboundPorts as Record<UnboundDispatchPort, undefined>),
    // A machine status read opens a background link even on the ordinary relay.
    // The shared dispatcher already keeps this link out of the controlled state.
    sameAccountCapabilities: () => [
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
      ...(readMachineStatus || agentNetActive() ? [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1] : []),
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
      const work = telegram.setTelegramRemoteOnline(request, () => {
        refuseWhileHeld();
        assertPeerAccess(controllerDeviceId);
      });
      pending.add(work);
      try { return await work; }
      finally { pending.delete(work); }
    },
    syncRemoteControlAccessGeneration: access.syncRemoteControlAccessGeneration,
    dispatchLocalInvoke: invoke,
    // Registration above is synchronous, before either link starts. A retiring owner
    // leaves the verdict unknown, including for a late request after stop clears the registry.
    hasLocalChannel: (channel, args) => {
      if (!current()) return undefined;
      if (channel !== SESSION_BATCH_CHANNEL) return registry.has(channel);
      // Older controllers fall back to single-session GETs on CHANNEL_NOT_ALLOWED for an array request.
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
    setBroadcastTapListener: broadcastTap.setBroadcastTapListener,
    broadcastTap,
    // A remote plugin authorization writes the plugin's sign-in on this computer: refused while a
    // desktop uses this profile, as the service refuses other writes (the dispatcher handles this
    // channel itself, PLUGIN_OAUTH_CHANNEL, so the service gate does not see it).
    requestPluginOauth: async (peer: string, raw: unknown) => {
      refuseWhileHeld();
      return (deps.requestPluginOauth ?? requestPluginOauth)(peer, raw);
    },
    invalidatePluginOauth: cancelPluginOauth,
    requestFilePeer: (peer, request) => {
      refuseWhileHeld();
      if (!packagePeer) throw new Error('FILE_PEER_UNAVAILABLE');
      const work = packagePeer.request(peer, request);
      pending.add(work);
      void work.then(() => pending.delete(work), () => pending.delete(work));
      return work;
    },
    stopFilePeers: peer => {
      packagePeer?.stop(peer);
      // Check after the dispatcher finishes retiring its accepted links.
      if (pluginManagement) queueMicrotask(() => pluginManagement?.invalidate());
    },
    sanitizeBotAuthorizationMetaForRemote: interactions.sanitizeBotAuthorizationMetaForRemote,
    projectInteractionRequestForRemote: interactions.projectInteractionRequestForRemote,
    projectInteractionDismissedForRemote,
    RECOVERY_CHECKPOINT_MARKER, remoteWorkingDirRejectionToIpcError,
    sshAccessTarget: () => (current() ? sshAccess : null),
  });
  assertDispatchPortsClassified(dispatchPorts);
  const dispatch = createInboundDispatch(dispatchPorts);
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
          // A partial list keeps rows remembered from the last complete one; their version may be older.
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
      const res = await invokeSameAccountDevice(peer, WOL_WAKE_CHANNEL, [request], true, undefined, true);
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
      return hostWolService.handleRemoteRequest(raw, controllerDeviceId, context);
    },
  });
  dispatch.setDeviceRemoteSettingsRemoteHandler({
    async handle(raw, _controllerDeviceId, assertAccessCurrent) {
      assertAccessCurrent();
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
  let delegatedToDaemon = false;
  let daemonInboundBridgeAttached = false;
  let daemonEdgeStatus: { connected: boolean; issue: string | null; selfDeviceId: string | null } | null = null;
  const getEffectiveSelfDeviceId = (): string | null => {
    if (!current() || !deps.canRegister()) return null;
    if (delegatedToDaemon) {
      if (!daemonInboundBridgeAttached || !daemonEdgeStatus?.connected) return null;
      const daemonSelfId = daemonEdgeStatus.selfDeviceId;
      return typeof daemonSelfId === 'string' && daemonSelfId.trim()
        ? daemonSelfId.trim()
        : null;
    }
    return client.getSelfDeviceId() ?? null;
  };
  const isHostTransferAccessCurrent = () => current() && deps.canRegister();
  const hostResumableTransfer = createResumableFileTransferHost({
    captureOwner: () => ({
      ownerKey: activeOwnerScopeKey(),
      stagingRoot: ownerScopedUserDataPath('resumable-transfers'),
      receiveRoot: path.join(deps.profileDir, 'received-files'),
      current: isHostTransferAccessCurrent,
    }),
    validateWorkdir: createLocalAuthorizedTransferWorkdirValidator({
      getSelfDeviceId: getEffectiveSelfDeviceId,
    }),
  });
  dispatch.setResumableFileTransferRemoteHandler({
    handle: (raw, controllerDeviceId, assertAccessCurrent) => {
      const assertHostAccessCurrent = () => {
        if (!isHostTransferAccessCurrent()) {
          throw new Error('FILE_TRANSFER_DENIED');
        }
        assertAccessCurrent();
      };
      assertHostAccessCurrent();
      return hostResumableTransfer.handle(controllerDeviceId, raw, assertHostAccessCurrent);
    },
    revokePeer: (controllerDeviceId) => hostResumableTransfer.revokePeer(controllerDeviceId),
  });
  dispatch.setPeerAppUpdateRemoteHandler({
    async handle(raw) {
      assertCurrent();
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
        // Ignore unavailable Intl timezone.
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
  const usageAndPlugins = registerHostUsageAndPluginChannels({
    registry,
    current,
    assertCurrent,
    refuseWhileHeld,
    isProfileHeld: () => Boolean(businessWriteHold?.()),
    isControllerAuthorized: controllerAllowed,
    emitScoped,
    defaultCatalogLocations: async () => {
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
    defaultCatalogInvoke: async (peer, channel, invokeArgs, assertOwner) => {
      assertOwner();
      if (!deps.canRegister() || isScopedPeer(peer) || peer === client.getSelfDeviceId()
        || settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(peer)) {
        throwIpcError('PERMISSION_DENIED', 'Model source device is unavailable');
      }
      await openReceiptLink(peer);
      assertOwner();
      return client.invoke(peer, { channel, args: invokeArgs }, resolveRemoteInvokeTimeoutMs(channel, invokeArgs, 'desktop'), {
        preSend: assertOwner,
        background: true,
      });
    },
    usage: deps.usage,
    usageService: deps.usageService,
    subscriptionAccounts: deps.subscriptionAccounts,
    modelCatalog: deps.modelCatalog,
    modelFavorites: deps.modelFavorites,
    composerPlugins: deps.composerPlugins,
    pluginList: deps.pluginList,
    answerPluginCall: deps.mcpApps?.answerPluginCall,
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
  const activityTracker = createHostSessionActivityTracker({
    emit: payload => emitScoped(SESSION_ACTIVITY_CHANNEL, payload),
    onForegroundActivityChanged: () => {
      if (!current()) return;
      deps.publish?.({ type: 'plugin_push', channel: AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
        payload: activityTracker.getSessionActivitySnapshots() });
      dispatch.publishHostTaskActivity(() => activityTracker.getForegroundTaskActivity(true));
    },
    sessionExists: async sessionId => Boolean(await readSessionMetaForActivity(sessionId)),
    readSessionMeta: readSessionMetaForActivity,
    hasPendingQueuedWork: deps.hasPendingQueuedWork,
  });
  const attachActivityToRows = (rows: unknown[]) => {
    const activityMap = activityTracker.getSessionActivityMap();
    return rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      const item = row as Record<string, unknown>;
      if (typeof item.sessionId !== 'string') return row;
      if (typeof item.activityPhase === 'string' && typeof item.activityAttention === 'boolean') return row;
      const activity = activityMap.get(item.sessionId);
      return {
        ...item,
        activityPhase: activity?.phase ?? 'idle',
        activityAttention: activity?.attention ?? false,
      };
    });
  };
  registry.register('maker:list-active', async ([options]) => {
    const raw = await call('/api/runtime/sessions', { options });
    if (Array.isArray(raw)) return attachActivityToRows(raw);
    if (raw && typeof raw === 'object' && Array.isArray((raw as { sessions?: unknown }).sessions)) {
      const snapshot = raw as { format?: unknown; sessions: Array<Record<string, unknown>> };
      const caller = readDeviceLinkModelSelectionOrigin() === 'owner' ? getDeviceLinkInvokeContext()?.controllerDeviceId : undefined;
      const sessions = await attachRemoteWorkerModelIdentities(snapshot.sessions, options, caller);
      assertCurrent();
      return { ...snapshot, sessions: attachActivityToRows(sessions) };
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
      requireString((ref as { key?: unknown } | null)?.key, 'key').replace(/^preview-work-/, 'work-'),
    );
    getDeviceLinkInvokeContext()?.historyView?.setExpanded(keys);
  });
  registry.register('notification:clear-session-attention', async ([sessionId, intent]) => {
    assertCurrent();
    if (typeof sessionId !== 'string' || !sessionId) return;
    await activityTracker.acknowledgeRead(sessionId, intent === 'explicit' ? 'explicit' : 'passive');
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
    // SSH needs its own endpoint authority and cannot fall through to local IO.
    if (context?.remoteHostId) return { allowed: false, reason: 'unavailable' };
    return checkRemoteWorkingDir(dir);
  });
  const lookup = createDnsFallbackLookup({ log });
  let deviceInfo: DeviceInfo | undefined;
  let deviceInfoReady: Promise<void> | undefined;
  const prepareDeviceInfo = () => deviceInfoReady ??= readHostDeviceInfo().then(
    info => { deviceInfo = info; },
    () => undefined, // The directory accepts hello without these optional facts.
  );
  const readRelayToken = async (connectionIssue: string | null) => {
    if (!current() || !deps.canRegister()) return null;
    if (connectionIssue === 'auth-failed') await deps.refreshToken?.();
    await prepareDeviceInfo();
    return current() && deps.canRegister() ? deps.getToken() : null;
  };
  const relayOptions: DeviceLinkClientOptions = {
    getWsUrl: deps.getWsUrl,
    getToken: () => readRelayToken(issue),
    getHello: () => ({ platform: process.platform, deviceName: normalizeAgentNetReportedName(deviceName()),
      appVersion: deps.version, remoteControlEnabled: current() && settings.readDeviceLinkSettings().remoteControlEnabled,
      remoteDesktopEnabled: false,
      busy: pending.size > 0, capabilities: [], deviceInfo }),
    transferCodec: desktopTransferCodec,
    peerResetReadRetry: true,
    timing: { pingIntervalMs: 15_000 },
    logger: log,
    createWebSocket: deps.createWebSocket ?? (async (url, headers) => new WebSocket(url, {
      headers, agent: await createHostWebSocketAgent(url), lookup,
    } as WebSocket.ClientOptions)),
  };
  const agentNet = deps.agentNet ? createAgentNetNode({ ...deps.agentNet, current,
    enabled: () => current() && settings.readDeviceLinkSettings().agentNetEnabled === true }) : null;
  if (agentNet) agentNetActive = () => agentNet.active();
  /** The main connection is this Host's Agent-Net node right now (set by `agentNetClient`). */
  let primaryEncrypted = () => false;
  /** The compatibility connection's last problem (Agent-Net on): its 401 refreshes the token as the main connection's does. */
  let compatibilityIssue: string | null = null;
  const compatibility: { watch: ((cb: (value: { kind: string } | null) => void) => () => void) | null } = { watch: null };
  const client: PeerLinks = agentNet ? agentNetClient(agentNet) : new DeviceLinkClient(relayOptions);
  const orcaCatalogAuthority = createOrcaCatalogAuthority({
    readClient: () => current() ? client : null,
    targetAllowed: deviceId => deps.canRegister() && deviceId !== client.getSelfDeviceId() &&
      !settings.readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
  });
  /**
   * The same assembly as the Desktop (apps/desktop/src/main/device-link/index.ts): while Agent-Net is on, the main
   * connection is this Host's Agent-Net node and devices that are not on Agent-Net keep reaching it over the Device Link
   * relay (the legacy route, with the same signed statement of this Host's Agent-Net mode); devices that also run the
   * session layer reach it on sessions. While it is off, the main connection is the relay exactly as before.
   */
  function agentNetClient(node: NonNullable<typeof agentNet>): PeerLinks {
    let encrypted = false;
    primaryEncrypted = () => encrypted;
    const routed = new RoutedDeviceLinkClient({ ...relayOptions,
      reliablePeerTransport: () => encrypted,
      // Off, the main connection is the relay: once this Host has joined Agent-Net its peers know it and accept a relay
      // link only with its signed statement that it is off (the Desktop signs on or off alike), so it signs here too.
      transportAttestation: node.transportAttestation,
      verifyTransportAttestation: (peer, requestId, proof) => encrypted || node.verifyTransportAttestation(peer, requestId, proof),
      getToken: async () => {
        // Bounded: a credential store that hangs (a keyring prompting nobody) must not hold the relay connection; the
        // statement it reads is for peers that know this Host from Agent-Net, a later connection still signs it.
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
    }, undefined, {
      active: () => node.active(),
      useForPeer: node.shouldUseLegacyPeer,
      probeForPeer: node.shouldProbeLegacyPeer,
      primaryCapability: 'agent-net-node-v2',
      prefersPrimary: node.prefersPrimary,
      openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
        primary: () => Promise<LinkAcceptPayload>): Promise<LinkAcceptPayload> => sessionLinks.openAttested(peer, payload, timeoutMs, primary),
      options: { ...relayOptions, transportCapabilities: () => (node.active() ? ['agent-net-node-v2'] : []),
        transportAttestation: node.transportAttestation, verifyTransportAttestation: node.verifyTransportAttestation,
        // Its own rejection decides its refresh (`issue` is the main connection's, which runs on the node with no token).
        getToken: () => readRelayToken(compatibilityIssue) },
    });
    compatibility.watch = (cb) => routed.onLegacyConnectionIssue(cb);
    let facade: PeerLinks | null = null;
    const sessionLinks = new AgentNetSessionLinks({
      session: node.session,
      connectionEpoch: (peer): number => (facade ?? routed).connectionFor(peer).getConnectionEpoch(),
      selfDeviceId: () => routed.getSelfDeviceId(),
      transferCodec: desktopTransferCodec,
      path: (peer) => node.route(peer).path,
      rttMs: (peer) => node.route(peer).rttMs,
      onRelayStall: (peer) => node.relayStalled(peer),
      connectedAt: node.connectedAt,
      connect: node.connect,
      agentNetPeer: node.agentNetPeer,
      // 链路回复带上这台的请求去重记忆是哪一份，控制端断线后据此判断能不能用原请求号再发（packages/agent-net/src/session/sessionLinks.ts）。
      invokeEpoch: (deviceId) => dispatch.remoteInvokeEpoch(deviceId),
      log,
    });
    node.useSessions({ laneFor: agentNetSessionLane, handlers: (peer) => sessionLinks.handlers(peer) });
    facade = routeSessionPeers(routed, sessionLinks, log);
    return facade;
  }
  // Turning Agent-Net on or off reconnects the main connection: it is opened on the node or on the relay accordingly.
  let agentNetWasActive = agentNet?.active() ?? false;
  let remoteAgentHost: RemoteAgentHost | null = null;
  let offRemoteAgentAccess: (() => void) | null = null;
  if (deps.remoteAgentPluginEngines) {
    const pluginHost = deps.remoteAgentPluginEngines;
    const isControllerAuthorized = (controller: string): boolean => {
      if (!current() || isProviderSharePeer(controller)) return false;
      return settings.readDeviceLinkSettings().remoteControlEnabled && access.isControllerAccessAllowed(controller);
    };
    remoteAgentHost = createRemoteAgentHost({
      // Node Host hosts same-account plugin engines; built-in remote agent hosting stays off until M3.
      isAgentAvailable: () => false,
      startHosted: async () => {
        throw new Error('[REMOTE_AGENT_UNSUPPORTED] Built-in remote agent hosting is not available on Node Host');
      },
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
        const op = raw && typeof raw === 'object' ? (raw as { op?: unknown }).op : undefined;
        // Let read-only probes, polls, closes and replies for an already running turn drain while held.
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
  const unbind = dispatch.wireInboundDispatch(client);
  const offlineControllers = new Map<string, { connection: PeerLinks; connectionEpoch: number; linkGeneration: number }>();
  function noteControllerOffline(deviceId: string, change?: DeviceLinkPeerRouteStateChanged) {
    const connection = client.connectionFor(deviceId);
    const connectionEpoch = connection.getConnectionEpoch();
    const linkGeneration = connection.getPeerLinkGeneration(deviceId);
    if (change && (change.connectionEpoch !== connectionEpoch || change.linkGeneration !== linkGeneration)) return;
    // An owner boundary forbids recording an outbox gate for the next owner,
    // but does not defer cleanup of the controller that just went offline.
    if (current()) offlineControllers.set(deviceId, { connection, connectionEpoch, linkGeneration });
    onlinePeers.delete(deviceId);
    presenceDisabledPeers.delete(deviceId);
    setControllerPlatform(deviceId, null);
    releaseAppsInBackground([deviceId]);
    dispatch.handleControllerOffline(deviceId, change);
  }
  // Presence is incremental. An offline observation only applies to the
  // connection and peer link that supplied it. The shared dispatcher keeps
  // the peer's outbox and uses a directed flush when it opens a new link.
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
  const offPeerRoute = client.onPeerRouteStateChanged(change => {
    if (change.state === 'offline') noteControllerOffline(change.deviceId, change);
  });
  const offStatus = client.onStatusChange(status => {
    if (status !== 'online') {
      // Like the Desktop: while Agent-Net is on, controllers carried by another connection (phones and older Desktops on the
      // Device Link relay, cross-account peers on their own) are outside the main connection's fault; 2026-11-17 review: an
      // Agent-Net drop logged every phone out of this Host. Off, every controller as before.
      const keepController = agentNet?.active() ? (id: string) => client.connectionFor(id) !== client : undefined;
      // SSH announcements still target desktop peers carried by another live connection.
      for (const id of onlinePeers.keys()) {
        if (!keepController?.(id)) {
          onlinePeers.delete(id);
          presenceDisabledPeers.delete(id);
        }
      }
      for (const id of offlineControllers.keys()) {
        if (!keepController?.(id)) offlineControllers.delete(id);
      }
      releaseAppsInBackground(keepController ? [...appCallers].filter(id => !keepController(id)) : undefined);
      dispatch.deactivateAllControllers('relay-disconnected', 'all', keepController);
      clearControllerPlatformsExcept(keepController);
    } else {
      dispatch.flushMakerEventBatchesOnReconnect();
      dispatch.flushRemoteInvokeResultOutboxOnReconnect();
      syncHostWolPeers();
    }
  });
  let authRecovery: Promise<void> | null = null;
  const offIssue = client.onConnectionIssue(value => {
    issue = value?.kind ?? null;
    // "Removed" from the Agent-Net node is Agent-Net refusing this Host's identity (revoked there), not Device Link's answer: run on
    // the Device Link relay, which decides by itself (as the Desktop, index.ts).
    if (value?.kind === 'device-removed' && agentNet && primaryEncrypted()) {
      agentNet.noteIdentityRefused('relay closed 4410');
      setTimeout(() => { client.stop(); client.start(); }, 0);
    }
    if (value?.kind === 'auth-failed' && current() && deps.refreshToken && !authRecovery) {
      authRecovery = deps.refreshToken().catch(() => { issue = 'auth-failed'; }).finally(() => { authRecovery = null; });
    }
  });
  // Agent-Net on: the compatibility connection (phones and older Desktops) reports its own problems; a 401 there refreshes the
  // token too, and `cindy-host remote status` shows it (2026-11-17: neither happened, phones stayed away without a reason).
  const offCompatibilityIssue = compatibility.watch?.((value) => {
    compatibilityIssue = value?.kind ?? null;
    if (value) log.warn(`compatibility connection issue: ${value.kind}`);
    if (value?.kind === 'auth-failed' && current() && deps.refreshToken && !authRecovery) {
      authRecovery = deps.refreshToken().catch(() => undefined).finally(() => { authRecovery = null; });
    }
  });
  const offPresence = client.onPresenceChanged(value => {
    if (!isScopedPeer(value.deviceId)) {
      hostWolService.handlePeerPresenceChange(value);
    }
    if (value.online) {
      const wasOnline = onlinePeers.has(value.deviceId);
      const wasPresenceDisabled = presenceDisabledPeers.has(value.deviceId);
      onlinePeers.set(value.deviceId, value.platform ?? null);
      offlineControllers.delete(value.deviceId);
      setControllerPlatform(value.deviceId, value.platform ?? null);
      if (value.deviceName) dispatch.setControllerDisplayName(value.deviceId, value.deviceName);
      if (value.remoteControlEnabled === false) {
        presenceDisabledPeers.add(value.deviceId);
      } else {
        presenceDisabledPeers.delete(value.deviceId);
      }
      if (!wasOnline && isDesktopPlatform(value.platform) && !isScopedPeer(value.deviceId)) {
        sshAccess?.peerOnline(value.deviceId);
      }
      if ((!wasOnline || wasPresenceDisabled) && value.remoteControlEnabled !== false && isDesktopPlatform(value.platform) && !isScopedPeer(value.deviceId)) {
        syncHostWolPeers();
      }
    } else {
      presenceDisabledPeers.delete(value.deviceId);
      noteControllerOffline(value.deviceId);
    }
  });
  const offEvents = deps.subscribe(event => {
    if (!current()) return;
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    const emit = (channel: string, payload: unknown) => {
      if (current() && broadcastTap.isDataOwnerBroadcastScopeCurrent(scope))
        broadcastTap.tapWindowBroadcast(channel, payload, scope.ownerStamp);
    };
    const id = event.sessionId;
    switch (event.type) {
      case 'orca_worker_changed': emit(MAKER_PUSH.ORCA_WORKER_CHANGED, { leadSessionId: id }); break;
      case 'companion_roster_changed': emit(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'teammates' }); break;
      case 'group_resource_changed': emit(REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        ...(typeof event.groupId === 'string' && event.groupId ? { resourceRefs: [{
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: event.groupId,
        }] } : {}),
      }); break;
      case 'task_tags_changed': emit('local-db:task-tags:changed', event.payload); break;
      case 'plugin_push':
        if (['ghosts:changed', 'ghosts:runtime-changed', 'ghosts:card-updated', 'ghosts:notify', PLUGIN_ENGINES_CHANGED_CHANNEL].includes(event.channel))
          emit(event.channel, event.payload);
        if (pluginManagement && event.channel === 'ghosts:changed')
          emit(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: PLUGIN_COLLECTION });
        break;
      case 'interaction_request':
        emit(MAKER_PUSH.INTERACTION_REQUEST, { sessionId: id, request: event.request });
        // The file confirmation bridge supplies the pending flag directly.
        if (event.request?.kind === 'ghost_grant_confirm') return;
        if (event.request?.kind === 'plugin_setup' && event.request.terminal === true) {
          activityTracker.handleEvent({ type: 'interaction_dismissed', sessionId: id, requestId: event.request.requestId });
          return;
        }
        break;
      case 'interaction_dismissed': emit(MAKER_PUSH.INTERACTION_DISMISSED, { sessionId: id, requestId: event.requestId,
        reason: event.reason, ...(event.resolvedAs ? { resolvedAs: event.resolvedAs } : {}) }); break;
      case 'input_projection': emit(MAKER_PUSH.INPUT_PROJECTION, event.projection); break;
      case 'schedule_event': emit(MAKER_PUSH.SCHEDULE_EVENT, event.event); break;
      case 'message_created':
        // Existing user rows can consume a pending reply's position on older controllers.
        if (event[MESSAGE_METADATA_REFRESH] !== true) {
          emit('local-db:messages:created', { sessionId: id, message: event.message });
        }
        break;
      case 'new_maker_defaults_changed':
        emit(MAKER_PUSH.NEW_MAKER_DRAFT_CHANGED, event.defaults);
        break;
      case 'new_maker_worktree_branch_changed':
        emit('maker:new-maker-worktree-branch:changed', event.snapshot);
        break;
      case 'project_aliases_changed':
        emit('local-db:project-aliases:changed', {});
        if (event.catalogChanged === true) emit('local-db:recent-workdirs:changed', {});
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
          emit('local-db:sessions:patched', { sessionId: id, patch: event.patch ?? { status: event.status ?? 'deleted' } });
        }
        break;
      default:
        if (id && event.event) emit(MAKER_PUSH.EVENT, { sessionId: id, event: event.event,
          persistId: event.persistId, resolvedContent: event.resolvedContent });
    }
    activityTracker.handleEvent(event);
  });
  sshAccess = deps.sshAccessMachine ? createHostSshAccessTarget({
    profileDir: deps.profileDir,
    machine: deps.sshAccessMachine,
    readSettings: () => {
      const { remoteControlEnabled, revokedControllers, sshAccessEnabled } = settings.readDeviceLinkSettings();
      return { remoteControlEnabled, revokedControllers, ...(sshAccessEnabled === undefined ? {} : { sshAccessEnabled }) };
    },
    writeEnabledOverride: async (value) => {
      await settings.updateDeviceLinkSetting('sshAccessEnabled', () => {
        assertCurrent();
        refuseControlWhileHeld();
        return value;
      });
    },
    onlineDesktopPeers: () => [...onlinePeers].filter(([deviceId, platform]) => isDesktopPlatform(platform) && !isScopedPeer(deviceId)
      && deviceId !== client.getSelfDeviceId()).map(([deviceId]) => deviceId),
    sendAnnounce: (deviceId, payload) => client.sendPush(deviceId, SSH_ACCESS_ANNOUNCE_CHANNEL, payload),
    revokeDevice: async (deviceId) => { await revoke(deviceId); },
    deviceName: (deviceId) => dispatch.getControllerDisplayName(deviceId),
    readDeviceDirectory: async () => (current() && deps.deviceDirectory ? deps.deviceDirectory() : null),
    canWrite: () => current() && !deps.profileHold?.(),
  }) : null;
  /** The per-device revoke shared by `cindy-host remote revoke` and the SSH access device rows. */
  async function revoke(deviceId: string) {
    assertCurrent();
    if (!deviceId || deviceId.length > 256) throw new Error('Invalid controller device ID');
    await settings.updateDeviceLinkSetting('revokedControllers', ids => [...new Set([...ids, deviceId])]);
    access.noteControllerAccessDenied(deviceId); dispatch.purgeRevokedController(deviceId);
  }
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
  const sync = () => {
    if (!current()) return;
    sshAccess?.settingsChanged();
    const value = settings.readDeviceLinkSettings();
    access.syncRemoteControlAccessGeneration();
    for (const id of value.revokedControllers) {
      dispatch.purgeRevokedController(id);
      if (appCallers.has(id)) releaseAppsInBackground([id]);
    }
    if (!value.remotePowerControlEnabled || !value.remoteControlEnabled || !deps.canRegister()) {
      hostWolService.cancelPendingPowerActions();
    }
    onDaemonSettingsSync?.({
      remoteControlEnabled: value.remoteControlEnabled && deps.canRegister(),
      remoteDesktopEnabled: value.remoteControlEnabled && value.remoteDesktopEnabled && deps.canRegister(),
      revokedControllers: [...value.revokedControllers],
    });
    if (delegatedToDaemon) {
      // Single-owner invariant: while the independent Remote Daemon owns this
      // device's external Device Link connection, keep Host's embedded client stopped.
      if (!daemonInboundBridgeAttached) {
        dispatch.dropAllControllers(client, 'shutdown');
      } else if (!value.remoteControlEnabled || !deps.canRegister()) {
        dispatch.noteDaemonEdgeOffline();
      }
      client.stop();
      return;
    }
    if (!value.remoteControlEnabled || !deps.canRegister()) {
      dispatch.dropAllControllers(client, 'toggle-off'); client.stop();
      releaseAppsInBackground();
    } else {
      client.start();
      const agentNetActive = agentNet?.active() ?? false;
      if (agentNetActive !== agentNetWasActive) {
        agentNetWasActive = agentNetActive;
        if (!agentNetActive) agentNet?.close();
        client.restartConnection('agent-net-switch');
      }
    }
  };
  const offSettings = settings.onDeviceLinkSettingChanged(sync);
  // External local edits share the same settings file, just as desktop does.
  const poll = setInterval(sync, 2_000); poll.unref();
  sync();
  // Rewrites this profile's SSH keys for the signed-in owner and clears the cloud boot gate (a cloud guest's sshd reads
  // only that file); runs whether or not remote control is on, since off means the file must be empty.
  void sshAccess?.activate();
  return {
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
      const check = () => { assertPeerAccess(peer); refuseControlWhileHeld(); };
      check();
      await openReceiptLink(peer);
      const response = await client.invoke(peer, { channel: COMPANION_CLOUD_CAPS_CHANNEL, args: [] },
        resolveRemoteInvokeTimeoutMs(COMPANION_CLOUD_CAPS_CHANNEL, [], 'desktop'), { preSend: check, background: true });
      check();
      return response.ok ? companionCloudReceiveVersion(response.result) : 0;
    },
    captureOrcaCatalogAuthority: orcaCatalogAuthority.capture,
    getSelfDeviceId: () => client.getSelfDeviceId(),
    async listAccountDevices(): Promise<{ devices: DeviceLinkDeviceView[] }> {
      assertCurrent();
      if (!deps.canRegister() || !deps.listAccountDeviceViews)
        throwIpcError('PRECONDITION_FAILED', 'Device directory is unavailable');
      const result = await deps.listAccountDeviceViews();
      assertCurrent();
      if (!result || !Array.isArray(result.devices) || result.partial === true)
        throwIpcError('PRECONDITION_FAILED', 'Device directory is incomplete');
      const disabled = new Set(settings.readDeviceLinkSettings().disabledControlDeviceIds);
      return { devices: result.devices.map(device => ({ ...device,
        name: device.name?.trim() || device.selfName?.trim() || device.deviceId.slice(0, 8),
        controlEnabled: !disabled.has(device.deviceId),
        isSelf: device.deviceId === client.getSelfDeviceId(),
      })) };
    },
    async invokeRemoteWorker(peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void) {
      return invokeSameAccountDevice(peer, channel, args, false, assertRequestCurrent);
    },
    invokePluginManagement(peer: string, args: unknown[], guards: { preSend(): void; beforeDispatch?(): void }) {
      return invokeSameAccountDevice(peer, REMOTE_RESOURCE_INVOKE_CHANNEL, args, true, guards.preSend,
        undefined, undefined, guards.beforeDispatch);
    },
    captureRemoteAgentAccess: (peer: string) => captureSameAccountDeviceAccess(peer, true),
    invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?: () => void; noResultCache?: boolean; cancelBeforeWrite?: AbortSignal }) {
      return invokeSameAccountDevice(peer, channel, args, true, options?.beforeDispatch, options?.noResultCache, options?.cancelBeforeWrite);
    },
    async invokeOrcaWorkerBridge(peer: string, args: unknown[]) {
      const assertOwner = () => {
        assertCurrent();
        if (!deps.canRegister() || isScopedPeer(peer))
          throwIpcError('PERMISSION_DENIED', 'An authorized Lead device is required');
      };
      assertOwner();
      await openReceiptLink(peer);
      assertOwner();
      return client.invoke(peer, { channel: ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, args },
        resolveRemoteInvokeTimeoutMs(ORCA_REMOTE_WORKER_BRIDGE_CHANNEL, args, 'desktop'),
        { preSend: assertOwner, background: true });
    },
    getKnownDeviceName: (id: string) => current() ? dispatch.getControllerDisplayName(id) ?? null : null,
    getSessionActivityMap: () => (current() ? activityTracker.getSessionActivityMap() : new Map()),
    getSessionActivitySnapshot: (sessionId: string) =>
      current() ? activityTracker.getSessionActivitySnapshots().find(item => item.sessionId === sessionId) ?? null : null,
    acknowledgeSessionRead: (sessionId: string, intent?: 'passive' | 'explicit') => (
      current() ? activityTracker.acknowledgeRead(sessionId, intent === 'explicit' ? 'explicit' : 'passive') : Promise.resolve()
    ),
    releaseSilentTurnHold: (sessionId: string) => {
      if (current()) activityTracker.releaseSilentTurnHold(sessionId);
    },
    hasOrcaConfirmationChannel: (id: string) =>
      current() && getControllersForTopic(`session:${id}`).some(peer => {
        try { assertPeerAccess(peer); return !offlineControllers.has(peer); }
        catch { return false; }
      }),
    canAuthorize: (peer: string) => current() && client.getStatus() === 'online' && deps.canRegister()
      && settings.readDeviceLinkSettings().remoteControlEnabled && !settings.readDeviceLinkSettings().revokedControllers.includes(peer),
    state: () => ({ enabled: settings.readDeviceLinkSettings().remoteControlEnabled,
      status: delegatedToDaemon
        ? (daemonEdgeStatus?.connected ? 'online' : 'connecting')
        : client.getStatus(),
      issue: delegatedToDaemon
        ? (deps.canRegister() ? (daemonEdgeStatus?.issue ?? null) : 'host-login-required')
        : (deps.canRegister() ? issue : 'host-login-required'),
      ...(deps.canRegister() && (delegatedToDaemon ? daemonEdgeStatus?.issue : issue) === 'device-removed' && deps.officialDeviceLinkFetch
        ? { hint: 'This Host was removed from the account. Run cindy-host remote rejoin to bring it back.' } : {}),
      controllers: dispatch.getActiveControllers(),
      ...(agentNet ? { agentNet: { enabled: settings.readDeviceLinkSettings().agentNetEnabled === true, active: agentNet.active(),
        ...(agentNet.active() && compatibilityIssue ? { compatibilityIssue } : {}) } } : {}) }),
    dispatchDaemonBusinessInvoke: (src: string, channel: string, args: unknown[]) =>
      dispatch.dispatchDaemonBusinessInvoke(src, channel, args),
    sameAccountCapabilities: () => dispatch.sameAccountCapabilities(),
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
    setDelegatedToDaemon(
      delegated: boolean,
      settingsSync?: ((patch: { remoteControlEnabled: boolean; remoteDesktopEnabled: boolean; revokedControllers: string[] }) => void) | null,
      inboundBridge?: Parameters<typeof dispatch.attachDaemonInboundBridge>[0],
    ) {
      delegatedToDaemon = delegated;
      onDaemonSettingsSync = delegated ? (settingsSync ?? null) : null;
      dispatch.setRemoteDesktopDelegatedCheck(delegated ? () => true : null);
      if (!delegated || !inboundBridge) {
        daemonInboundBridgeAttached = false;
        dispatch.attachDaemonInboundBridge(null);
      }
      if (!delegated) daemonEdgeStatus = null;
      sync();
      if (delegated && inboundBridge) {
        dispatch.attachDaemonInboundBridge(inboundBridge);
        daemonInboundBridgeAttached = true;
      }
    },
    setDaemonEdgeStatus(edge: { connected: boolean; issue: string | null; selfDeviceId?: string | null }) {
      const wasConnected = daemonEdgeStatus?.connected === true;
      daemonEdgeStatus = {
        connected: edge.connected,
        issue: edge.issue,
        selfDeviceId: edge.selfDeviceId ?? null,
      };
      if (delegatedToDaemon && daemonInboundBridgeAttached && wasConnected && !edge.connected) {
        dispatch.noteDaemonEdgeOffline();
      }
    },
    async buildRemoteDaemonEdgeConfig() {
      const renew = daemonEdgeStatus?.issue !== 'device-removed';
      const canSync = () => current() && deps.canRegister() && (!renew || daemonEdgeStatus?.issue !== 'device-removed');
      if (!canSync()) return null;
      const reportedName = normalizeAgentNetReportedName(deviceName());
      const enrolled = await agentNet?.exportEnrolledIdentity(renew).catch(() => null);
      if (enrolled && canSync()) {
        const fallbackToken = await deps.getToken().catch(() => null);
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
      const accessToken = await deps.getToken();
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
      // Turning remote control on writes the profile's device-link settings outside the service gate, so it
      // refuses a held profile as setAgentNetEnabled does: at entry and again inside the settings lock.
      // Turning it off keeps its current path (disable and revoke under a hold are decided separately).
      if (enabled) refuseControlWhileHeld();
      if (enabled && !deps.canRegister()) throw new Error('Sign in with cindy-host login to register an independent Host device.');
      if (enabled) {
        await settings.updateDeviceLinkSetting('remoteControlEnabled', () => {
          assertCurrent();
          refuseControlWhileHeld();
          return true;
        });
      } else await settings.writeDeviceLinkSetting('remoteControlEnabled', false);
      sync(); return this.state();
    },
    /**
     * This Host's 「Agent-Net (Beta)」 setting (off by default); the main connection follows it right away. Turning it on when the
     * official service says this Host was removed from the account first runs `rejoin` below (2026-11-26: a removed device must be
     * able to come back; signing in again restores only Device Link), then turns it on whatever that answered — a Host refused
     * by Agent-Net runs on the Device Link relay. The rejoin outcome and its hint come back as `rejoin`.
     */
    async setAgentNetEnabled(enabled: boolean) {
      assertCurrent();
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
    /**
     * 「重新加入」 (`cindy-host remote rejoin`): this Host was removed from the account in Cindy and comes back without signing in
     * again (the user's decision, 2026-11-23), in the Desktop's order (deviceRejoin.ts): the Device Link registration, then
     * Agent-Net, then only this Host's own connection. Every outcome comes back as `rejoin` with a hint for the command line,
     * which does not receive thrown messages from the control channel.
     */
    async rejoin(options?: { agentNet?: boolean }) {
      try {
        assertCurrent();
        refuseControlWhileHeld();
        if (!deps.canRegister()) throw new Error('Sign in with cindy-host login to register an independent Host device.');
        const officialFetch = deps.officialDeviceLinkFetch;
        if (!officialFetch) throw new Error('This Host has no official Device Link service to rejoin.');
        const { agentNet: agentNetOutcome } = await rejoinRemovedDevice({
          // This launcher stays on the account's official service (agentNetNode.ts scope).
          selfHostedRelaySelected: () => false,
          officialFetch: (path, opts) => officialFetch(path, opts),
          rejoinAgentNet: async () => (agentNet ? agentNet.rejoin({ force: options?.agentNet === true }) : 'skipped'),
          // A refused Agent-Net identity always falls back to the Device Link relay on this launcher (agentNetNode.ts `refusedFor`).
          agentNetRequired: () => false,
          // Only the main connection stopped itself on 4410; sync starts it again while remote control is on, and leaves
          // the connections of tasks shared from other accounts running (start is a no-op for those).
          restartConnection: () => sync(),
          // The Host's account may change while the requests are in flight: stop before touching the next one.
          assertCurrent,
          warn: (message, error) => log.warn(`${message}: ${error instanceof Error ? error.message : String(error)}`),
        });
        return { ...this.state(), rejoin: { result: 'rejoined' as const, agentNet: agentNetOutcome,
          ...(agentNetOutcome === 'failed'
            ? { hint: 'Rejoined on Device Link. Agent-Net could not be restored yet; run cindy-host remote rejoin again later.' } : {}) } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // An older Cindy service has no rejoin endpoint: signing in again is the way back there, as before.
        if (message === 'DEVICE_REJOIN_UNSUPPORTED') {
          return { ...this.state(), rejoin: { result: 'unsupported' as const,
            hint: 'The Cindy service does not support rejoining yet. Sign in again with cindy-host login.' } };
        }
        log.warn(`rejoin failed: ${message}`);
        return { ...this.state(), rejoin: { result: 'failed' as const, hint: `Could not rejoin: ${message}` } };
      }
    },
    async revoke(deviceId: string) {
      await revoke(deviceId);
      return this.state();
    },
    /** `cindy-host remote ssh-access …` / `ssh-key …` (ssh-access.ts runSshAccessCommand). */
    async sshAccess(action: string, body: { publicKey?: unknown; label?: unknown; fingerprint?: unknown }) {
      assertCurrent();
      if (!sshAccess) throw new Error('SSH access is not available on this Host');
      return runSshAccessCommand(sshAccess, action, body);
    },
    /** Sign-out: this profile's SSH keys leave the authorized keys file before the owner runtime goes away. */
    async sshAccessSignedOut() {
      await sshAccess?.signedOut();
    },
    async stop() {
      if (closed) return;
      closed = true; cancelPluginOauth(); sshAccess?.deactivate();
      usageAndPlugins.dispose();
      deps.companionEntry?.dispose();
      groupEntry?.dispose?.();
      offPluginAccess();
      pluginManagement?.invalidate();
      offRemoteAgentAccess?.(); offRemoteAgentAccess = null;
      // Snapshot active remote-agent controllers before closing inbound admission so
      // `dropAllControllers('shutdown')` still prioritizes live task peers over idle links.
      const activeRemoteControllers = (() => {
        try {
          return remoteAgentHost?.activeControllers?.() ?? [];
        } catch {
          return [];
        }
      })();
      dispatch.setRemoteAgentHandler(null);
      dispatch.setDeviceRemoteSettingsRemoteHandler(null);
      dispatch.setResumableFileTransferRemoteHandler(null);
      await hostResumableTransfer.dispose().catch(() => {});
      offWolAccess();
      dispatch.setWolRemoteHandler(null);
      hostWolService.dispose();
      dispatch.setPeerAppUpdateRemoteHandler(null);
      dispatch.setCloudPrivateInvokeHandler(null);
      clearInterval(poll); offSettings(); offEvents(); offPresence(); offPeerRoute(); offIssue(); offCompatibilityIssue?.(); offStatus(); unbind();
      offlineControllers.clear(); dispatch.setDispatchPresenceOfflineCheck(null);
      dispatch.setSessionsSubscribedListener(null); dispatch.setHistoryToolNameReader(() => ''); activityTracker.dispose();
      dispatch.dropAllControllers(client, 'shutdown', activeRemoteControllers); client.stop(); agentNet?.close(); registry.clear(); clearControllerPlatforms();
      await Promise.allSettled([releaseApps(), remoteAgentHost?.dispose()]);
      remoteAgentHost = null;
      // Admission is closed before waiting; no handler may write after storage closes.
      await Promise.allSettled([
        ...pending, dispatch.drainInboundExecutions(), packagePeer?.drain(), pluginManagement?.drain(),
      ]);
      botBoundary.setRemoteBotSessionLookup(null);
    },
  };
}
