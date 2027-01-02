import { createContributionExecutionBridge, isContributionExecutionChannel, type ContributionExecutionSource } from './plugin43/contributionExecutionCore.js';
import type { ContributionAccountPorts } from './plugin43/contributionAccountCore.js';
import { createContributionHandoffSource, isContributionHandoffChannel } from './plugin43/contributionHandoffSourceCore.js';
import { createPluginReviewSource } from './plugin43/reviews.js';
import { createPluginPublisherExecutionCore, isPluginPublisherExecutionChannel,
  type PluginPublisherTransferSource } from './pluginPublisherExecutionCore.js';
import { z } from 'zod';
import { isChatInviteLink } from '../../../../desktop/src/shared/chatInvitation.js';
import { invitePreviewFailure } from '../group-chat-request.js';
import type { PublisherRequester } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { ChatOperationReceipts, createChatRoomOperations, type ChatRoomPorts } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import type { DbMaintenanceSources } from './maintenanceDbSourcesCore.js';
import { createDbWorkspaceMaintenancePorts, createWave4MaintenanceRuntime, type MaintenanceRuntimePorts } from './maintenanceRuntime.js';
import { createHostSessionImportRuntime } from './sessionImportRuntime.js';
import { createChatServerReadsRuntime, type ChatReadsIdentity, type ChatServerReadsPorts } from './chatServerReadsRuntime.js';
import {
  CLOUD_CHAT_SERVER_CHANNELS,
  buildCloudChatIdentity,
  createCloudChatRoomsCore,
  type CloudChatRoomsPorts,
  type CloudChatServerChannel,
} from './cloudChatRoomsCore.js';
import { createCompanionAvatarCore, type CompanionAvatarCorePorts } from './companionAvatarCore.js';
import { readChatActors, readChatMe, type ChatRequest } from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import type { createHostGroupEntry } from '../group-entry.js';
import type { createRoomGrantSource } from './roomGrantSource.js';
import type { createBotGroupReadGrant } from './botGroupReadGrant.js';
import { bindHostBotGroupGet, createHostBotGroupReads, type HostBotGroupReadPorts, type HostBotGroupRoomRead } from '../../assembly/wave4-bot-group-get.js';
import type { Snapshot } from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { createGroupRoomsExecutionRuntime } from './groupRoomsExecutionRuntime.js';
import { createHostPluginContribRuntime, type HostPluginContribPorts } from './pluginContribRuntime.js';
import { createHelpAskRuntime } from './helpAskRuntime.js';
import { createDeviceTrafficCore, isDeviceTrafficChannel, type DeviceTrafficPorts } from './deviceTrafficCore.js';
import { createUserIssuesRuntime } from './userIssuesRuntime.js';
import { createSshPendingRuntime } from './sshPendingRuntime.js';
import { createSshDirectoryLeaseCore, SSH_DRAFT_GIT_CHANNEL } from './sshDirectoryLeaseCore.js';
import { createProjectOperationRuntime, type ProjectOperationPorts } from './projectOperationRuntime.js';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createOfficialBindingControl, type OfficialBindingManager } from '../../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import { listTelegramKnownGroupsForStableBinding } from '../../../../desktop/src/main/hook-control/groupWindow.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { captureRegionalLive, regionalLiveOperations } from '../im-teammate-sources.js';
import type { ImportedImBotPorts } from '../../../../desktop/src/main/bot-import/imBotConnectionsCore.js';
import { createHostTeammateRuntime } from '../im-teammate-runtime.js';
import type { HostLiveTeammateCleanup } from '../companionImCleanupCore.js';
import { createHostImSources } from '../im-host-sources.js';
import { captureImOwnerDatabase } from '../im-personal-sources.js';
import { createOfficialHookSettingsAdapter } from '../official-hook-settings.js';
import { captureHookControl, hookControls } from './hookControlsCore.js';
import { IM_OFFICIAL_CHANNELS } from '../../assembly/im-official.js';
import { adoptContributionOwners, shareHostWindowKey } from '../../assembly/wave4-contribution-live.js';
import { IM_PERSONAL_CHANNELS, IM_PERSONAL_RUNTIME_CHANNELS } from '../../assembly/im-personal.js';
import { IM_TEAMMATE_STAGE5_CHANNELS } from '../../assembly/im-teammate-stage5.js';
import { createImTeammateTransportBridge, type ImTeammateTransportPorts } from './imTeammateTransportBridge.js';
import type { RegionalInputs, RegionalTeamInputs, RegionalTerm } from './imRegionalRuntimeCore.js';
import { openSelectedCindyFile } from './cindyFileImportCore.js';
import { createDeviceLocalRuntime } from './deviceLocalRuntime.js';
import { createMemberControlRuntime } from './memberControlRuntime.js';
import {
  createWorkerCollaborationCore,
  type TaskArchiveHostPorts,
} from './workerCollaborationCore.js';
import type { TaskArchiveDocument } from '../m10/deviceTaskOperations.js';
import { createSessionRecordsRuntime, type LocalRuntimePorts } from './sessionRecordsRuntime.js';
import { createAccountRecordSources } from '../account-record-sources.js';
import { DEVICE_HISTORY_AREAS, isDeviceHistoryChannel } from '../deviceHistoryQuery.js';
import { assembleAccountRecordOperations } from '../../assembly/account-record-operations-stage5.js';
import type { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createSessionRecordExecutionRuntime, type SessionRecordRuntimePorts } from './sessionRecordExecutionRuntime.js';
import { createRemoteOutboxRuntime, isRemoteOutboxChannel } from './remoteOutboxCore.js';
import { createSessionHistoryReads, isSessionHistoryReadChannel, type SessionHistoryReadPorts } from './sessionHistoryReadCore.js';
import { createWritableDirectoryRuntime } from './writableDirectoryRuntime.js';
import type { ProviderAndPreferenceSources } from '../m7/providerAndPreferenceSources.js';
import { createSetupMigrationHost, type SetupHostExecutor, type SetupLink } from './setupMigrationCore.js';
import { VIEWER_RELAY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import { relayViewer } from './viewerRelayCore.js';
import { SETUP_HOST_EXECUTION_CHANNEL } from './setupHostExecutionCore.js';
import { createDeviceSetupSummary, createNodeHookGenerator, createNodeLibraryOverview,
  createNodeRewindCommit, bindProviderAndPreferenceSources } from './nodeAdaptersRuntime.js';
import { createSessionHistoryWrites, isSessionHistoryWriteChannel, type SessionHistoryWritePorts } from './sessionHistoryWriteCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, type KeyObject } from 'node:crypto';
import {
  isCaptureTrafficWindowRole,
  validateCaptureTrafficStreams,
  type CaptureTrafficStreamSpec,
  type CaptureTrafficWindowRole,
} from '@cindy/maker-shared/host-ipc-registry';
import type { HostCaptureTrafficEndorsement, HostWindowEndorsement, createHostConfirmations } from '../../host-confirmations.js';
import { getHostCaptureTrafficBinding, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { listBotImConnections } from '../../../../desktop/src/main/im/shared/botImConnectionStore.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { createAccountRuntime, type AccountRuntimePorts } from './accountRuntime.js';
import { createCloudSshRuntime, type CloudSshRuntimePorts } from './cloudSshRuntime.js';
import { createWave4CredentialsSshBridge } from './credentialsSshBridge.js';
import { cloudLoginHostChannels, createWave4CloudLoginOwner } from './cloudLoginHostCore.js';
import { cloudSettingsSessionChannels } from '../presweep/cloudSettingsSessionOwner.js';
import { createPluginCredentialRuntime } from './pluginCredentialRuntime.js';
import { createIconRuntime, type IconRuntimePorts } from './iconRuntime.js';
import { createHostMarketServiceOwner } from '../../plugins/marketServiceOwner.js';
import type { HostMarketSystemIdleSample } from './marketIdleUpgradeCore.js';
import { createMarketInstallRuntimeCore, isMarketInstallChannel, type MarketInstallOwnerExtras } from './marketInstallRuntimeCore.js';
import { createMarketShareRuntimeCore, isMarketShareChannel } from './marketShareRuntimeCore.js';
import type { PluginMarketInstallProgress } from '../../../../desktop/src/shared/pluginMarket.js';
import { createWallpaperRuntime, type WallpaperRuntimePorts } from './wallpaperRuntime.js';
import { createModelExecutionRuntime, type ExecutionOwnerPorts } from './modelExecutionRuntime.js';
import { createBotCommitRuntime } from './botCommitRuntime.js';
import { createBotProfileUpdateCore, type BotProfileUpdateCorePorts } from './botProfileUpdateCore.js';
import { createBotTopicsRuntime } from './botTopicsRuntime.js';
import { createGroupBotSettingsCore, GROUP_BOT_SETTINGS_CHANNELS, type GroupBotSettingsCorePorts } from './groupBotSettingsCore.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { captureBotResourceRoot, runBotReadState } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { createBotReadStateStorage } from '../../../../desktop/src/main/maker-ipc/botReadStateStorage.js';
import type { BotReadStateChanged } from '../../../../desktop/src/shared/botReadStateStorage.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createSessionWriteRuntime, type SessionWriteRuntimePorts } from './sessionWriteRuntime.js';
import { getActiveAppSession, onAppSessionCommitted } from '../../../../desktop/src/main/appSessionState.js';
import { createDeletionReplyOwner } from '../../ipc/document-lifetime.js';
import { createAccountDeletionCommit } from './accountDeletionCommit.js';
import { realpathSync } from 'node:fs';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { DeviceOpsPorts } from './deviceOpsBridge.js';
import { createAgentTerminationExecutor } from '../../assembly/agent-termination-executor.js';
import { createOrcaWorkerLifecycleCommands } from '../../../../desktop/src/main/maker-ipc/orcaWorkerLifecycleCore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createOfficialAndTeammateRuntime, type ImOwnerPorts } from './officialAndTeammateRuntime.js';
import type { createHostModelAccess } from '../model-access.js';
import { bindGitReviewWriteSource, type GitReviewSourceWrite } from '../m10/gitReviewWriteSource.js';
import type { MediaDocument, createMediaDraftProtector } from './mediaDraftProtector.js';
import { createTaskSharingCore, type TaskSharingPorts } from './taskSharingCore.js';
import { attachTaskCopyReceiver, type TaskCopyReceiverLink } from '../../assembly/task-copy-receiver.js';
import { assembleTaskCopySource } from '../../assembly/task-copy.js';
import type { TaskArrival } from './taskArrivalCore.js';
import type { TaskBindingOwners } from './taskBindingsCore.js';
import type { TaskTurns } from './taskWaitingCore.js';
import { DL_HISTORY_QUERY_CHANNEL, TASK_MIGRATION_LOCAL_CHANNEL } from '@cindy/device-link';
import { taskCopyWindowFailure } from './taskCopyWindowCore.js';

type Request = HostIpcHandlerContext & { readonly wallpaperDownloadId?: string };

export async function receiveHostWindowKey(instanceId: string, parent: NodeJS.Process = process): Promise<KeyObject | undefined> {
  if (parent.env.CINDY_HOST_WINDOW_IPC !== '1') return;
  delete parent.env.CINDY_HOST_WINDOW_IPC;
  if (!parent.connected || !parent.send) return;
  return new Promise(resolve => {
    const timeout = setTimeout(finish, 15_000);
    function finish(key?: KeyObject) {
      clearTimeout(timeout);
      parent.off('disconnect', disconnected);
      parent.off('message', receive);
      resolve(key);
    }
    function disconnected() { finish(); }
    function receive(packet: unknown) {
      if (!packet || typeof packet !== 'object' || !('type' in packet) || packet.type !== 'cindy-window-key-v1') return;
      if (!('instanceId' in packet) || packet.instanceId !== instanceId || !('spki' in packet) ||
          typeof packet.spki !== 'string' || !/^[a-zA-Z0-9_-]{59}$/.test(packet.spki)) return finish();
      try {
        const key = createPublicKey({ key: Buffer.from(packet.spki, 'base64url'), type: 'spki', format: 'der' });
        if (key.asymmetricKeyType !== 'ed25519' ||
            key.export({ type: 'spki', format: 'der' }).toString('base64url') !== packet.spki) return finish();
        finish(key);
      } catch { finish(); }
    }
    parent.once('disconnect', disconnected);
    parent.on('message', receive);
    parent.send!({ type: 'cindy-window-ready-v1', instanceId }, (error: Error | null) => { if (error) finish(); });
  });
}

export function createHostWindowKeyBinding(initial?: KeyObject) {
  let current = initial;
  const listeners = new Set<() => void>();
  return shareHostWindowKey({
    read: () => current,
    bind(key: KeyObject) {
      if (!current?.equals(key)) {
        if (initial) return false;
        current = key;
      }
      for (const listener of [...listeners]) {
        try { listener(); } catch {}
      }
      return true;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
}
type Check = () => void;
type Lease = AdmissionLease & NonNullable<ReturnType<DeviceOpsPorts['admission']>>;
type Rotate = ReturnType<typeof createHostModelAccess>['rotateForOwner'];
type DeviceInputs = Pick<DeviceOpsPorts, 'profileDir' | 'admission' | 'heldReason' | 'orca' | 'maker' | 'git'
  | 'readOwnerStamp' | 'assertWritable' | 'isOwnerBoundaryPending' | 'profileHoldGeneration'>;
type Media = Pick<ReturnType<typeof createMediaDraftProtector>, 'enrollDocument' | 'capture'>;
type Owner = Request['owner'];

export interface Wave4Scope extends RequestDocumentScope {
  readonly document: MediaDocument;
  assertBeforeCommit(): void;
}

type ExternalArea = 'maintenance' | 'im' | 'deviceOps' | 'taskSharing' | 'workerLifecycle' | 'records' | 'accountMarket' | 'chatRooms' | 'sessionTools' | 'sessionHistory' | 'plugins' | 'cloudSsh' | 'credentials' | 'models' | 'wallpaper';
type RequestOperation = (payload: unknown) => Promise<unknown>;
type CaptureOperation = (operation: string, request: Request, scope: Wave4Scope) => RequestOperation | null;

export interface Wave4OwnerSources {
  current(): boolean;
  rotate(scope: Parameters<Rotate>[0]): ReturnType<Rotate>;
  im: ImOwnerPorts;
  batch?: BatchOnePorts;
  second?: BatchTwoPorts;
  third?: BatchThreePorts;
  extensions?: Partial<Record<ExternalArea, CaptureOperation>>;
}

interface OwnerPorts extends DeviceInputs {
  instanceId: string;
  admission(): Lease | null;
  signedOut?: () => Promise<AccountInputs>;
  captureDocument(req: Request, lease: { assertCurrent(): void }): RequestDocumentScope | null;
  sweepDeletedConnections?: (assertCurrent: () => void) => Promise<ReadonlySet<string>>;
}

const IMPORT_TURN_MS = 30_000;

function retired(): never {
  throw new Error('[PRECONDITION_FAILED] Original Host runtime unavailable');
}

type DeletionPorts = Parameters<typeof createDeletionReplyOwner>[0];
export interface DeletionRetirement {
  store: DeletionPorts['store'];
  busy(): boolean;
  handoff(): Promise<void>;
  suspend(account: Parameters<DeletionPorts['suspend']>[0]): ReturnType<DeletionPorts['suspend']> & {
    committed(): void;
    finished(): void;
  };
}
type AccountInputs = Omit<AccountRuntimePorts, 'profileDir' | 'nativeInstance' | 'registeredDocument' |
  'signedOutDocument' | 'admission' | 'profileHoldGeneration' | 'assertWritable'> & { deletion?: DeletionRetirement };
type RoomGrantPrefetch = ReturnType<typeof createRoomGrantSource>;
type RoomGrantPrepared = Awaited<ReturnType<RoomGrantPrefetch>>;
type RoomGrantCloud = Extract<RoomGrantPrepared, { onDispatch: unknown }>;
type RoomGrantMinimal = Pick<RoomGrantPrepared, 'capture' | 'run'> & Partial<Omit<RoomGrantCloud, 'capture' | 'run'>>;
interface WindowBinding {
  send?(channel: string, payload: unknown): void;
  captureRoom?: (...args: Parameters<RoomGrantPrefetch>) => Promise<RoomGrantMinimal>;
  captureGroupRead?: ReturnType<typeof createBotGroupReadGrant>;
  role: 'main' | 'secondary';
  progress?(document: string, event: Parameters<WallpaperRuntimePorts['progress']>[1], downloadId: string): void;
  marketInstallProgress?(document: string, event: PluginMarketInstallProgress): boolean;
  openProviderAction?(check: Check, ...args: Parameters<OfficialBindingManager['openProviderAction']>): Promise<boolean>;
}
interface CaptureTrafficWindowRecord {
  readonly role: CaptureTrafficWindowRole;
  readonly connectionGeneration: number;
  readonly streams: readonly CaptureTrafficStreamSpec[];
  readonly windowKey: string;
  readonly isRetiring: () => boolean;
  readonly wasStreamDisconnectOnly?: () => boolean;
  readonly assertActive?: () => void;
}
const captureTrafficRegistrars = new WeakMap<
  object,
  (registration: DocumentRegistration, endorsement: HostCaptureTrafficEndorsement) => void
>();
export function createWave4CaptureTrafficRegistrar(
  bindConfirmations: ReturnType<typeof createWave4RuntimeOwners>['bindConfirmations'],
) {
  return (registration: DocumentRegistration, endorsement: HostCaptureTrafficEndorsement) => {
    const register = captureTrafficRegistrars.get(bindConfirmations);
    if (!register) retired();
    register(registration, endorsement);
  };
}
export function createWave4WindowRegistrar<T extends WindowBinding = WindowBinding>(
  registerWave4Window: (registration: DocumentRegistration, binding: T) => void,
  capabilities?: (registration: DocumentRegistration) => Omit<T, 'role' | 'progress' | 'marketInstallProgress'>,
) {
  return (registration: DocumentRegistration, endorsement: HostWindowEndorsement) => {
    const { windowRole, sendWallpaperProgress, sendMarketInstallProgress } = endorsement;
    if (windowRole !== 'main' && windowRole !== 'secondary') retired();
    const binding = {
      ...capabilities?.(registration),
      role: windowRole,
      progress: sendWallpaperProgress && ((document: string, progress: Parameters<WallpaperRuntimePorts['progress']>[1], downloadId: string) => {
        if (registration.signal.aborted || registration.document !== document ||
            !sendWallpaperProgress({ downloadId, progress })) retired();
      }),
      marketInstallProgress: sendMarketInstallProgress && ((document: string, progress: PluginMarketInstallProgress) => {
        if (registration.signal.aborted || registration.document !== document) return false;
        return sendMarketInstallProgress(progress);
      }),
    } as T;
    return registerWave4Window(registration, Object.freeze(binding));
  };
}
type Requests = WeakMap<Request, Wave4Scope>;
type Market = Parameters<typeof createHostMarketServiceOwner>[0] & MarketInstallOwnerExtras;
type Model = Omit<Parameters<typeof createModelExecutionRuntime>[0], keyof ExecutionOwnerPorts>;
type Bots = Omit<Parameters<typeof createBotCommitRuntime>[0], keyof ExecutionOwnerPorts> & {
  publishReadState?(payload: BotReadStateChanged): void;
  botUpdate?: Omit<BotProfileUpdateCorePorts, 'profileDir'>;
  groupBotSettings?: Omit<GroupBotSettingsCorePorts, 'profileDir'>;
  topics?: Omit<Parameters<typeof createBotTopicsRuntime>[0], 'profile' | 'lease' | 'holdGeneration' | 'assertWritable'>;
};

export interface BatchOnePorts {
  realm(): string;
  account?: AccountInputs;
  cloud?: Omit<NonNullable<CloudSshRuntimePorts['cloud']>, 'lifetime'>;
  sshAccess?: import('./sshAccessCore.js').CaptureLocalSshAccess;
  ssh?(request: Request): CloudSshRuntimePorts['ssh'];
  plugin?: Parameters<typeof createPluginCredentialRuntime>[0]['runtime'];
  icons?: Pick<IconRuntimePorts, 'guardedFetch' | 'partition'>;
  market?: Market;
  wallpaper?: Pick<WallpaperRuntimePorts, 'source' | 'assertWriterCurrent'>;
  models?: Model;
  records?: Bots;
  sessions?: Pick<SessionWriteRuntimePorts, 'queue' | 'orca' | 'publish'>;
}

type NativeSources = BatchTwoNative & {
  binding?: { assertCurrent(): void; close(): Promise<void> };
  iconBinding?: Pick<ReturnType<typeof createIconRuntime>, 'bind'>;
  icons?: NonNullable<BatchOnePorts['icons']>;
  commitSignedOut?: AccountInputs['commitSignedOut'];
  discovery?: Partial<Model['discovery']>;
  onClaudeModels?: Model['onClaudeModels'];
  marketBackgroundSync?: boolean;
};

const lifecycle = [
  'auth:contact-change:request-current-code', 'auth:contact-change:verify-current-code',
  'auth:contact-change:request-new-code', 'auth:contact-change:confirm', 'auth:contact-change:cancel',
  'auth:qr-handoff:create', 'auth:qr-handoff:state', 'auth:qr-handoff:decide',
  'auth:account-deletion:request-challenge', 'auth:account-deletion:confirm',
] as const;
const models = ['maker:provider:models-refresh', 'maker:provider:models-auto-refresh',
  'maker:provider:models-rediscover', 'model-groups:apply-switch-offer'] as const;
const sshCommands = ['maker:remote-ssh:add', 'maker:remote-ssh:update', 'maker:remote-ssh:remove', 'worktree:generate-name'] as const;

function isReceipt(name: string): name is 'auth:account-deletion:get-status' | 'auth:account-deletion:clear-receipt' {
  return name === 'auth:account-deletion:get-status' || name === 'auth:account-deletion:clear-receipt';
}

function isBatchOneReadOnly(area: ExternalArea, name: string, payload: unknown): boolean {
  if (area !== 'records') return false;
  if (name === 'maker:group-bot-settings:get') return true;
  if (name !== 'maker:bot-read-state') return false;
  const input = Array.isArray(payload) ? payload[0] : payload;
  return !!input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'action')
    && (input as { action?: unknown }).action === 'snapshot';
}

function guestScope(req: Request, registration: DocumentRegistration, verify: Check) {
  if (!req.registerReplyCheck || !req.onReplyFinished || !req.assertCallerAuthorized) return null;
  const finished = new AbortController();
  const signal = AbortSignal.any([req.signal, registration.signal, finished.signal]);
  const check = () => {
    signal.throwIfAborted();
    verify();
    req.assertCallerAuthorized!();
  };
  check();
  req.onReplyFinished(() => finished.abort());
  req.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
  return { registration, signal, assertCurrent: check };
}

interface Receipts {
  committed: WeakMap<Request, Check>;
  connections: WeakMap<Request, AbortSignal>;
}
type Confirmations = ReturnType<typeof createHostConfirmations>;
const confirmDeletion = 'auth:account-deletion:confirm';

function confirmationDocuments(host: Confirmations, receipts: Receipts): Confirmations {
  const bound = new WeakMap<Request, Request>();
  function bind(handle: { bindAuthenticatedRequest(req: Request): boolean }, req: Request, connection: AbortSignal) {
    if (bound.has(req)) retired();
    const view: Request = { ...req, registerReplyCheck: req.registerReplyCheck && (check => {
      req.registerReplyCheck!(() => {
        const receipt = receipts.committed.get(req);
        if (!receipt) return check();
        try { receipt(); return true; } catch { return false; }
      });
    }) };
    if (!handle.bindAuthenticatedRequest(view)) return false;
    bound.set(req, view);
    receipts.connections.set(req, connection);
    return true;
  }
  return {
    ...host,
    connect(...args) {
      const disconnect = host.connect(...args);
      const stream = new AbortController();
      return Object.assign(() => { stream.abort(); disconnect(); }, {
        registerDocument(...args: Parameters<typeof disconnect.registerDocument>) {
          const handle = disconnect.registerDocument(...args);
          if (!handle) return null;
          const window = new AbortController();
          const connection = AbortSignal.any([stream.signal, window.signal]);
          return { ...handle, retire() { window.abort(); handle.retire(); },
            bindAuthenticatedRequest: (req: Request) => bind(handle, req, connection) };
        },
      });
    },
    captureDocument(ctx, read, lease) {
      const view = bound.get(ctx);
      return view ? host.captureDocument(view, read, lease) : null;
    },
  };
}

function accountOwner(input: AccountInputs, ports: OwnerPorts, requests: Requests, signedOut: Receipts, lease: Lease) {
  const confirming = new AsyncLocalStorage<Request>();
  const documents = new WeakMap<DocumentRegistration, DocumentRegistration>();
  const deletionRequests = new WeakSet<Request>();
  let pending: Request | undefined;
  let closing = false;
  const registration = (ctx: Request) => {
    const grant = requests.get(ctx);
    if (!grant) return null;
    const receipt = signedOut.committed.get(ctx);
    if (receipt) receipt();
    else grant.assertCurrent();
    return deletionRequests.has(ctx) ? documents.get(grant.registration) ?? retired() : grant.registration;
  };
  const commit = input.commitSignedOut;
  const runtime = createAccountRuntime({ ...input, nativeInstance: ports.instanceId, profileDir: ports.profileDir,
    registeredDocument: registration, signedOutDocument: registration, admission: ports.admission,
    profileHoldGeneration: ports.profileHoldGeneration, assertWritable: ports.assertWritable,
    commitSignedOut: commit && (account => {
      const req = confirming.getStore() ?? retired();
      const grant = requests.get(req) ?? retired();
      const original = grant.registration;
      const doc = documents.get(original) ?? retired();
      const connection = signedOut.connections.get(req) ?? retired();
      const finished = new AbortController();
      req.onReplyFinished!(() => {
        finished.abort();
        if (pending !== req) return;
        signedOut.committed.delete(req);
        pending = undefined;
        if (closing) runtime.close();
      });
      grant.assertBeforeCommit();
      commit(account);
      finished.signal.throwIfAborted();
      const deliver = () => {
        const owner = ports.readOwnerStamp();
        if (pending !== req || owner.dataOwnerId !== null || owner.ownerGeneration !== account.epoch + 1 ||
            ports.isOwnerBoundaryPending() || ports.admission() !== lease || req.caller !== 'local' ||
            req.nativeHostInstance !== ports.instanceId || req.callerDocument !== doc.document ||
            req.owner.dataOwnerId !== account.id || req.owner.ownerGeneration !== account.epoch ||
            documents.get(original) !== doc || doc.connection !== original.connection) retired();
        req.signal.throwIfAborted();
        connection.throwIfAborted();
        doc.signal.throwIfAborted();
        req.assertCallerAuthorized!();
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      };
      pending = req;
      signedOut.committed.set(req, deliver);
      deliver();
    }),
  });
  const retirement = input.deletion;
  const deletion = retirement && createDeletionReplyOwner({
    ...input, nativeInstance: ports.instanceId, profileDir: ports.profileDir, admission: ports.admission,
    profileHoldGeneration: ports.profileHoldGeneration, assertWritable: ports.assertWritable,
    store: retirement.store,
    registeredDocument(req) {
      const grant = requests.get(req) ?? retired();
      if (pending !== req) grant.assertCurrent();
      return documents.get(grant.registration) ?? null;
    },
    suspend(account) {
      const req = confirming.getStore() ?? retired();
      const grant = requests.get(req) ?? retired();
      grant.assertBeforeCommit();
      if (retirement.busy()) retired();
      const steps = retirement.suspend(account);
      return {
        async drain(check) {
          await steps.drain(check);
          check();
          await retirement.handoff();
          check();
        },
        restore: () => steps.restore(),
        detach() {
          grant.assertBeforeCommit();
          if (pending || steps.detach() !== undefined) retired();
          const off = onAppSessionCommitted(() => {
            off();
            const next = getActiveAppSession();
            if (next.mode !== 'signed-out' || next.dataOwnerId !== null || next.generation !== account.epoch + 1) return;
            pending = req;
            req.onReplyFinished!(() => {
              signedOut.committed.delete(req);
              pending = undefined;
              if (closing) deletion?.close();
              steps.finished();
            });
            steps.committed();
          });
          queueMicrotask(off);
        },
      };
    },
  }, createAccountDeletionCommit);
  async function confirm(req: Request, arg: unknown) {
    const connection = signedOut.connections.get(req) ?? retired();
    const result = await deletion!.confirm(req, arg);
    if (pending === req) {
      const deliver = () => {
        const owner = ports.readOwnerStamp();
        if (pending !== req || ports.admission() !== lease || ports.isOwnerBoundaryPending() ||
            owner.dataOwnerId !== null || owner.ownerGeneration !== req.owner.ownerGeneration + 1) retired();
        req.signal.throwIfAborted();
        connection.throwIfAborted();
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      };
      deliver();
      signedOut.committed.set(req, deliver);
    }
    return result;
  }
  return {
    registerShare: runtime.registerShare,
    invoke(channel: Parameters<typeof runtime.invoke>[0], args: readonly unknown[], req: Request) {
      if (channel === 'auth:account-deletion:request-challenge' || channel === confirmDeletion) {
        const grant = requests.get(req) ?? retired();
        const original = grant.registration;
        const signal = getHostDocumentLifetime(req);
        const prior = documents.get(original);
        if (prior && prior.signal !== signal) retired();
        if (!prior) documents.set(original, { ...original, signal });
        if (deletion) return channel === confirmDeletion
          ? confirming.run(req, () => confirm(req, args[0])) : deletion.requestChallenge(req);
        deletionRequests.add(req);
      }
      const invoke = () => runtime.invoke(channel, args, req);
      return channel === confirmDeletion ? confirming.run(req, invoke) : invoke();
    },
    close() {
      closing = true;
      if (!pending) deletion?.close();
      if (deletion || !pending) runtime.close();
    },
  };
}

function batchOne(input: BatchOnePorts & Pick<NativeSources, 'iconBinding'>, ports: OwnerPorts, lease: Lease, requests: Requests, signedOut: Receipts,
  roles: WeakMap<DocumentRegistration, WindowBinding>, verify: Check, lifetime: AbortSignal) {
  const profile = ports.profileDir;
  const release: Array<() => unknown> = [];
  function once<T>(create: () => T, close?: (value: T) => unknown) {
    let original: T | undefined;
    return () => {
      verify();
      if (!original) {
        const value = create();
        if (close) release.push(() => close(value));
        original = value;
      }
      return original;
    };
  }
  const admission = () => { verify(); return lease; };
  const capture: SessionWriteRuntimePorts['captureDocument'] = (ctx, read, guard) => {
    const scope = requests.get(ctx);
    if (!scope || !guard) return null;
    const check = () => {
      scope.assertCurrent();
      const owner = read();
      if (owner?.dataOwnerId !== ctx.owner.dataOwnerId || owner.ownerGeneration !== ctx.owner.ownerGeneration) retired();
      guard.assertCurrent();
    };
    check();
    ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
    return { ...scope, assertCurrent: check };
  };
  const window = { profileDir: profile, admission, owner: ports.readOwnerStamp, assertWritable: ports.assertWritable,
    profileHoldGeneration: ports.profileHoldGeneration,
    localWindow(ctx: Request) {
      const grant = requests.get(ctx);
      return grant && { document: grant.registration, signal: grant.document.signal, assertCurrent: grant.document.assertCurrent } || null;
    } };
  const execution = { authority: ports, admission, documents: { capture }, realm: input.realm };
  const account = once(() => accountOwner(input.account!, ports, requests, signedOut, lease), x => x.close());
  const cloud = once(() => createWave4CredentialsSshBridge(createCloudSshRuntime({
    window, cloud: { ...input.cloud!, lifetime },
  })), x => x.dispose());
  const cloudLogin = once(() => createWave4CloudLoginOwner({
    window, cloud: { ...input.cloud!, lifetime }, boundaryPending: ports.isOwnerBoundaryPending,
  }), x => x.dispose());
  let ssh: ReturnType<typeof createWave4CredentialsSshBridge> | undefined;
  const reuse = once(() => createPluginCredentialRuntime({ window, runtime: input.plugin! }));
  const icons = once(() => createIconRuntime({ ...input.icons, profile, current() {
    verify();
    const stamp = ports.readOwnerStamp();
    return { owner: stamp.dataOwnerId ?? retired(), ownerGeneration: stamp.ownerGeneration,
      holdGeneration: ports.profileHoldGeneration() };
  } }), x => x.close());
  const market = once(() => {
    const source = input.market!;
    return createHostMarketServiceOwner({
      ...source,
      get plugins() { verify(); return source.plugins; },
      get account() { return source.account; },
      get accountUser() { return source.accountUser; },
      get currentSessionToken() { return source.currentSessionToken; },
      get admission() { return source.admission; },
      get sessionControlAdmission() { return source.sessionControlAdmission; },
    });
  }, x => x.close());
  const marketShare = once(() => {
    const source = input.market!;
    return createMarketShareRuntimeCore({
      profileDir: profile,
      market: {
        ...source,
        get plugins() { verify(); return source.plugins; },
        get account() { return source.account; },
        get accountUser() { return source.accountUser; },
        get currentSessionToken() { return source.currentSessionToken; },
        get admission() { return source.admission; },
        get sessionControlAdmission() { return source.sessionControlAdmission; },
      },
      account: input.account ? () => account() : undefined,
      admission,
      profileHoldGeneration: ports.profileHoldGeneration,
      assertWritable: ports.assertWritable,
      scope: ctx => requests.get(ctx) ?? null,
    });
  }, x => x.close());
  const marketInstall = once(() => {
    const source = input.market!;
    return createMarketInstallRuntimeCore({
      instanceId: ports.instanceId,
      profileDir: profile,
      market: {
        ...source,
        get plugins() { verify(); return source.plugins; },
        get account() { return source.account; },
        get accountUser() { return source.accountUser; },
        get currentSessionToken() { return source.currentSessionToken; },
        get admission() { return source.admission; },
        get sessionControlAdmission() { return source.sessionControlAdmission; },
      },
      authority: ports,
      admission,
      isHeldForDesktop: () => Boolean(ports.heldReason() || source.hostWriteRefusal()),
      scope: ctx => requests.get(ctx) ?? null,
      emitInstallProgress(registration, event) {
        roles.get(registration)?.marketInstallProgress?.(registration.document, event);
      },
      withWriteLock: task => market().withWriteLock(task),
      onInstallSettled(pluginId, runtimeId) {
        if (pluginId) market().resolvePendingIdleUpgrade(pluginId);
        if (runtimeId) market().resolvePendingIdleUpgradeByRuntimeId(runtimeId);
      },
    });
  }, x => x.close());
  const controls = new WeakMap<DocumentRegistration, ReturnType<typeof createSessionWriteRuntime>>();
  function forWindow(registration: DocumentRegistration) {
    let factory = controls.get(registration);
    if (!factory) {
      factory = createSessionWriteRuntime({
        ...input.sessions!, lease: admission, assertWritable: ports.assertWritable,
        holdGeneration: ports.profileHoldGeneration, captureDocument: capture,
        documentRole: id => id === registration.document ? roles.get(registration)?.role ?? null : null,
      });
      controls.set(registration, factory);
    }
    return factory;
  }
  const targets = new Map<string, (event: Parameters<WallpaperRuntimePorts['progress']>[1]) => void>();
  const wallpaper = once(() => createWallpaperRuntime({ ...input.wallpaper!, profile, authority: ports, admission,
    progress(target, event) { (targets.get(target) ?? retired())(event); },
  }), x => { targets.clear(); x.close(); });
  const model = once(() => createModelExecutionRuntime({ ...input.models!, ...execution }), x => x.dispose());
  const bots = once(() => createBotCommitRuntime({ ...input.records!, ...execution }), x => x.dispose());
  const readState = once(() => createBotReadStateStorage({
    currentOwner: () => {
      const stamp = ports.readOwnerStamp();
      return { dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration };
    },
    boundaryPending: () => ports.isOwnerBoundaryPending(),
    ownerRoot: () => ownerScopedPath(profile, ports.readOwnerStamp().dataOwnerId ?? retired(), 'bot-read-state'),
    publish: event => { input.records!.publishReadState?.(event); },
  }), x => x.retire());
  const topics = () => {
    verify();
    return createBotTopicsRuntime({
      ...input.records!.topics!,
      profile,
      lease: admission,
      holdGeneration: ports.profileHoldGeneration,
      assertWritable: ports.assertWritable,
    });
  };
  const profileUpdate = once(() => createBotProfileUpdateCore({
    ...input.records!.botUpdate!,
    profileDir: profile,
  }));
  const groupBotSettings = once(() => createGroupBotSettingsCore({
    ...input.records!.groupBotSettings!,
    profileDir: profile,
  }));

  function bind(area: ExternalArea, name: string, req: Request, grant: Wave4Scope): RequestOperation | null {
    const args = (payload: unknown): unknown[] => Array.isArray(payload) ? payload : payload === undefined ? [] : [payload];
    if (area === 'accountMarket') {
      const auth = isReceipt(name) ? name : lifecycle.find(key => key === name);
      if (auth && input.account) return value => account().invoke(auth, args(value), req);
      if (name === 'plugin-market:cached-server-icon' && (input.icons?.partition || input.iconBinding))
        return value => (input.iconBinding ?? icons()).bind({ assertCurrent: grant.assertCurrent, registerReplyCheck: req.registerReplyCheck }, lease)[name](args(value)[0]);
      if (input.market && name === 'plugin-market:local-icons') return value => market().localIcons(req, args(value)[0]);
      if (input.market && isMarketInstallChannel(name)) return value => marketInstall().invoke(name, req, args(value));
      if (input.market && isMarketShareChannel(name)) return value => marketShare().invoke(name, req, args(value));
      if (input.market && name.startsWith('plugin-market:') && Object.hasOwn(market(), name)) {
        const handler = market()[name as keyof ReturnType<typeof market>];
        return value => Reflect.apply(handler, undefined, [req, ...args(value)]);
      }
    }
    if (area === 'plugins' && name === 'ghosts:reuse-account' && input.plugin) return value => {
      const [id, payload] = args(value);
      if (typeof id !== 'string') retired();
      return reuse()(req, id, payload);
    };
    if (area === 'cloudSsh') {
      if (name === 'ssh-access:request')
        return input.sshAccess?.(req, grant, { admission, holdGeneration: ports.profileHoldGeneration }) ?? null;
      const setting = cloudSettingsSessionChannels.find(key => key === name);
      if (setting && input.cloud) return value => cloud().handlers[setting](args(value), req);
      const login = cloudLoginHostChannels.find(key => key === name);
      if (login && input.cloud) return value => cloudLogin().invoke(login, args(value), req);
      const action = sshCommands.find(key => key === name);
      if (action && input.ssh) return value => {
        if (!ssh) {
          const source = input.ssh!(req) ?? retired();
          ssh = createWave4CredentialsSshBridge(createCloudSshRuntime({ window, ssh: source }));
          release.push(ssh.dispose);
        }
        return ssh.handlers[action](args(value), req);
      };
    }
    if (area === 'wallpaper' && input.wallpaper) {
      const writer = (target = req.callerDocument) => wallpaper().capture({
        ...req, callerDocument: target, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent,
      });
      async function ensure(value: unknown, kind: 'image' | 'video') {
        const registration = grant.registration;
        const { document } = registration;
        const progress = roles.get(registration)?.progress ?? retired();
        const downloadId = req.wallpaperDownloadId ?? retired();
        const target = JSON.stringify([document, downloadId]);
        if (targets.has(target)) retired();
        targets.set(target, event => {
          grant.assertCurrent();
          if (roles.get(registration)?.progress !== progress) retired();
          progress(document, event, downloadId);
        });
        try { return await writer(target).ensure(args(value)[0], kind); }
        finally { targets.delete(target); }
      }
      switch (name) {
        case 'appearance-settings:ensure-wallpaper-image': return value => ensure(value, 'image');
        case 'appearance-settings:ensure-wallpaper-video': return value => ensure(value, 'video');
        case 'appearance-settings:import-wallpaper': return value => writer().importGlobal(args(value)[0]);
        case 'appearance-settings:remove-wallpaper': return () => writer().remove();
        case 'appearance-settings:reset-fields': return value => writer().resetFields(args(value)[0]);
        case 'appearance-settings:select-theme': return value => writer().selectTheme(args(value)[0]);
        case 'companion-wallpapers:import-wallpaper': return value => writer().importCompanion(args(value)[0], args(value)[1]);
        case 'companion-wallpapers:set-patch':
        case 'companion-wallpapers:remove-wallpaper':
        case 'companion-wallpapers:reset':
        case 'companion-wallpapers:delete-entry':
          return value => writer().companion(name.slice('companion-wallpapers:'.length) as Parameters<ReturnType<typeof writer>['companion']>[0],
            args(value)[0], args(value)[1]);
      }
    }
    const command = models.find(key => key === name);
    if (area === 'models' && command && input.models) return value => model().forDocument(req).refresh(command, args(value)[0]);
    if (area === 'records' && input.records) {
      if (name === 'local-db:bots:projects:set') return async value => {
        const [id, project, linked] = args(value);
        if (typeof id !== 'string' || typeof project !== 'string' || typeof linked !== 'boolean') retired();
        const access = await bots().forDocument(req).projectAccess(id);
        return access.set(project, linked, grant.assertBeforeCommit);
      };
      if (name === 'maker:companion-cloud:set-sync') return value => {
        const [id, enabled, options] = args(value);
        if (typeof id !== 'string') retired();
        return bots().forDocument(req).setSync(id, enabled, options);
      };
      if (name === 'maker:bot-read-state') return value => {
        const docLifetime = getHostDocumentLifetime(req);
        const assertWindow = () => {
          const role = roles.get(grant.registration)?.role;
          if (role !== 'main' && role !== 'secondary') {
            throwIpcError('PERMISSION_DENIED', '此操作仅限 Cindy 完整应用窗口');
          }
          docLifetime.throwIfAborted();
          grant.assertCurrent();
        };
        assertWindow();
        req.registerReplyCheck?.(() => {
          try { assertWindow(); return true; } catch { return false; }
        });
        const raw = args(value)[0];
        const request = raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>) }
          : raw;
        const snapshot = !!request && typeof request === 'object'
          && (request as { action?: unknown }).action === 'snapshot';
        return runBotReadState(
          readState(),
          request,
          assertWindow,
          snapshot ? grant.assertCurrent : grant.assertBeforeCommit,
          captureBotResourceRoot(profile),
          grant.assertCurrent,
        );
      };
      if ((name === 'local-db:bots:dm-thread:ensure' || name === 'local-db:bots:dm-thread:list') && input.records.topics) {
        return value => {
          const docLifetime = getHostDocumentLifetime(req);
          const signal = AbortSignal.any([grant.signal, docLifetime]);
          const caller = {
            origin: 'document' as const,
            document: grant.registration,
            signal,
            sharedTask: false as const,
            owner: req.owner,
            assertAuthorized(channel: string) {
              if (channel !== name) retired();
              signal.throwIfAborted();
              grant.assertCurrent();
            },
            registerReplyCheck(check: () => boolean) {
              req.registerReplyCheck?.(() => !signal.aborted && check());
            },
          };
          return topics().capture(caller, name)(args(value)[0]);
        };
      }
      if (name === 'local-db:bots:update' && input.records.botUpdate) {
        return value => {
          const docLifetime = getHostDocumentLifetime(req);
          const signal = AbortSignal.any([grant.signal, docLifetime]);
          return profileUpdate().update(args(value)[0], {
            signal,
            assertDeliveryCurrent() {
              signal.throwIfAborted();
              grant.assertCurrent();
            },
            assertWritable() {
              signal.throwIfAborted();
              grant.assertBeforeCommit();
            },
            registerReplyCheck(check) {
              req.registerReplyCheck?.(() => !signal.aborted && check());
            },
          });
        };
      }
      if (input.records.groupBotSettings && GROUP_BOT_SETTINGS_CHANNELS.some(key => key === name)) {
        return value => {
          const docLifetime = getHostDocumentLifetime(req);
          const signal = AbortSignal.any([grant.signal, docLifetime]);
          const callScope = {
            signal,
            assertDeliveryCurrent() {
              signal.throwIfAborted();
              grant.assertCurrent();
            },
            assertWritable() {
              signal.throwIfAborted();
              grant.assertBeforeCommit();
            },
            registerReplyCheck(check: () => boolean) {
              req.registerReplyCheck?.(() => !signal.aborted && check());
            },
          };
          if (name === 'maker:group-bot-settings:get') return groupBotSettings().get(args(value)[0], callScope);
          if (name === 'maker:group-bot-settings:set') return groupBotSettings().set(args(value)[0], callScope);
          return groupBotSettings().resumeGuests(args(value)[0], callScope);
        };
      }
    }
    if (area === 'sessionTools' && input.sessions) {
      const session = () => forWindow(grant.registration)(req);
      if (name === 'maker:apply-new-maker-worktree-branch-pref') return value => session().applyBranchPreference(args(value)[0]);
      if (name === 'maker:worker-permission-preference') return value => session().workerPermission(args(value)[0]);
      const queue = {
        'maker:input:cancel-usage-limit-wait': 'cancelUsageLimitWait', 'maker:input:clear-session': 'clearSession',
        'maker:input:compact': 'compactInput', 'maker:input:set-interaction-lock': 'setInteractionLock',
        'maker:input:set-edit-lock': 'setEditLock', 'maker:input:update-text': 'updateText', 'maker:input:update-content': 'updateContent',
      } as const;
      if (Object.hasOwn(queue, name)) return value => {
        const controls = session().queue();
        return Reflect.apply(controls[queue[name as keyof typeof queue]], controls, args(value));
      };
    }
    return null;
  }
  return Object.assign(bind, {
    reconcileMarketRemovals(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['reconcileServerRemovals']>[0]) {
      verify();
      if (!input.market) retired();
      return market().reconcileServerRemovals(options);
    },
    startMarketBackgroundSync(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['startBackgroundSync']>[0]) {
      verify();
      if (!input.market) return;
      market().startBackgroundSync(options);
    },
    onMarketWriteAuthorityResumed() {
      if (!input.market) return Promise.resolve(null);
      return market().onWriteAuthorityResumed();
    },
    setupMarketLifecycle(runtime: unknown) {
      verify();
      return input.market ? marketInstall().setupLifecycle(runtime) : null;
    },
    pendingMarketIdleUpgradeCount() {
      if (!input.market) return 0;
      return market().pendingIdleUpgradeCount();
    },
    runMarketIdleUpgradeCheck() {
      if (!input.market) return Promise.resolve();
      return market().runIdleUpgradeCheck();
    },
    notifyMarketIdleGlobalBusyActivity() {
      if (!input.market) return;
      market().notifyIdleGlobalBusyActivity();
    },
    notifyMarketIdleSystemResume() {
      if (!input.market) return;
      market().notifyIdleSystemResume();
    },
    notifyMarketIdleScreenLocked() {
      if (!input.market) return;
      market().notifyIdleScreenLocked();
    },
    recordMarketSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined) {
      if (!input.market) return;
      market().recordSystemIdleSample(sample);
    },
    async close() {
      const results = await Promise.allSettled(release.reverse().map(fn => Promise.resolve().then(fn)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  });
}

type Params<F extends (...args: never[]) => unknown> = Parameters<F>[0];
type Scripts = Params<typeof createNodeHookGenerator>;
type RecordEffects = Omit<SessionRecordRuntimePorts, 'current' | 'busy'>;
type Team = ReturnType<typeof createHostTeammateRuntime>;
type IM = NonNullable<ReturnType<ImOwnerPorts['official']>>;
type Setup = Params<typeof createDeviceSetupSummary>;
type History = Parameters<ReturnType<typeof createSessionRecordExecutionRuntime>>[0];

export type { RegionalInputs };

export interface BatchTwoPorts {
  device(): string | null;
  android: Params<typeof createDeviceLocalRuntime>['android'];
  members: Pick<Params<typeof createMemberControlRuntime>, 'getMaker' | 'getOrca' | 'persistSessionFields' | 'profileHoldReason'>;
  setup: Omit<Setup, 'current'>;
  setupLink?(): SetupLink | null;
  setupPreviewSkills: Parameters<typeof createSetupMigrationHost>[0]['previewSkills'];
  setupExecution?: SetupHostExecutor;
  taskLink?(): TaskCopyReceiverLink | null;
  taskVersion?(): string | undefined;
  drainTaskHistories?(): Promise<void>;
  taskArrival?: TaskArrival;
  taskBindings?(): TaskBindingOwners | null | undefined;
  taskTurns?: TaskTurns;
  plugins: Params<typeof createNodeLibraryOverview>['plugins'];
  engine: Params<typeof createNodeRewindCommit>['engine'];
  history?: Pick<SessionHistoryReadPorts, 'executor' | 'contextRecovery' | 'getMaker'>;
  scripts: Pick<Scripts, 'model' | 'resolveSessionWorkDir' | 'getSessionProvider' | 'listProviders' | 'fallbackDir' | 'pluginSkillProjection'>;
  outbound: ProviderAndPreferenceSources['outbound'];
  captureDeviceAuthority: DeviceOpsPorts['captureDeviceAuthority'];
  records: Pick<SessionRecordRuntimePorts, 'publish' | 'busy'>;
  publish(event: Record<string, unknown>): void;
  credentials: ImTeammateTransportPorts['credentials'];
  official: Pick<Params<typeof createOfficialHookSettingsAdapter>, 'publish' | 'isCompanionShadowed'>;
  personal(name: string, payload: unknown, grant: Wave4Scope): Promise<unknown>;
  listAdoptable(): Promise<unknown>;
  assertImOwner(): void;
  historyWrites?: Pick<SessionHistoryWritePorts, 'executor' | 'contextRecovery' | 'getMaker'>;
  taskArchive?: TaskArchiveHostPorts;
  taskSharing?: Omit<TaskSharingPorts, 'profileDir' | 'admission' | 'profileHoldGeneration' | 'assertWritable' | 'readOwnerStamp' | 'isOwnerBoundaryPending' | 'heldReason' | 'orca' | 'captureDeviceAuthority'>;
}
type BatchTwoNative = {
  localRooms?: Rooms['local'];
  regional?: RegionalInputs;
  effects?: RecordEffects;
  recordFinalization?: ReturnType<typeof import('./recordFinalization.js').createRecordFinalization>;
  recordRecycle?: ReturnType<typeof createHostWorktreeLifecycle>['captureRecordRecycle'];
  restoreWorkspace?: NonNullable<ReturnType<BatchTwoPorts['engine']>>['restoreWorkspace'];
};
const personalControls = ['telegramBot:set-config', 'telegramBot:set-online', 'telegramBot:disconnect',
  'discordBot:set-config', 'discordBot:reconnect', 'discordBot:disconnect', 'feishuBot:clear'];
const imKeys = new Set<string>([...personalControls, ...IM_PERSONAL_CHANNELS.filter(key =>
  !IM_PERSONAL_RUNTIME_CHANNELS.some(other => other === key)), ...IM_TEAMMATE_STAGE5_CHANNELS, ...IM_OFFICIAL_CHANNELS, ...hookControls]);
const historyChannel = DL_HISTORY_QUERY_CHANNEL;
const recordKeys: readonly History[] = [historyChannel, 'local-db:messages:updateContent', 'local-db:sessions:discard-unused',
  'local-db:sessions:patch-meta', 'local-db:sessions:project-archive', 'local-db:sessions:restore-if-archived'];

function batchTwo(input: BatchTwoPorts, native: BatchTwoNative, ports: OwnerPorts, lease: Lease, requests: Requests,
  verify: Check, lifetime: AbortSignal, connection: () => IM | null, windowFor: (scope: Wave4Scope) => WindowBinding | undefined,
  liveDocuments: () => readonly TaskArchiveDocument[]) {
  const profile = ports.profileDir;
  const admission = () => { verify(); return lease; };
  const holdGeneration = ports.profileHoldGeneration;
  const local: LocalRuntimePorts = {
    profile, admission, profileHoldGeneration: holdGeneration, assertWritable: ports.assertWritable,
    captureDocument(ctx, readOwner, guard) {
      const grant = requests.get(ctx);
      if (!grant || !guard) return null;
      const check = () => {
        grant.assertCurrent();
        const stamp = readOwner();
        if (!stamp || stamp.dataOwnerId !== ctx.owner.dataOwnerId || stamp.ownerGeneration !== ctx.owner.ownerGeneration) retired();
        guard.assertCurrent();
      };
      check();
      ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
      return { ...grant, assertCurrent: check };
    },
  };
  let android: ReturnType<typeof createDeviceLocalRuntime> | undefined;
  let team: ReturnType<typeof createMemberControlRuntime> | undefined;
  let drafts: ReturnType<typeof createSessionRecordsRuntime> | undefined;
  let historyWrites: ReturnType<typeof createSessionHistoryWrites> | undefined;
  let historyEngine: { input: ReturnType<BatchTwoPorts['engine']>; engine: ReturnType<BatchTwoPorts['engine']> } | undefined;
  const engine = () => {
    const current = input.engine();
    if (historyEngine?.input !== current) historyEngine = { input: current,
      engine: current && { ...current, restoreWorkspace: current.restoreWorkspace ?? native.restoreWorkspace } };
    return historyEngine.engine;
  };
  let sharing: ReturnType<typeof createTaskSharingCore> | undefined;
  const device = () => android ??= createDeviceLocalRuntime({ ...local, selfDeviceId: input.device, android: input.android });
  const members = () => team ??= createMemberControlRuntime({ ...local, ...input.members });
  const composer = () => drafts ??= createSessionRecordsRuntime(local);
  const collaboration = createWorkerCollaborationCore({
    profileDir: profile,
    profileHoldGeneration: holdGeneration,
    assertWritable: ports.assertWritable,
    readOwnerStamp: ports.readOwnerStamp,
    isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
    admission,
    heldReason: ports.heldReason,
    orca: ports.orca,
    documents: liveDocuments,
    taskArchive: input.taskArchive,
  });
  const taskSharing = () => sharing ??= createTaskSharingCore({
    profileDir: profile,
    admission,
    profileHoldGeneration: holdGeneration,
    assertWritable: ports.assertWritable,
    readOwnerStamp: ports.readOwnerStamp,
    isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
    heldReason: ports.heldReason,
    orca: ports.orca,
    captureDeviceAuthority: input.captureDeviceAuthority,
    ...(input.taskSharing ?? {}),
  });
  const files = bindProviderAndPreferenceSources(() => ({
    sessionControl: { profile: lease.profile, current: admission }, readOwner: ports.readOwnerStamp,
    holdGeneration, outbound: input.outbound,
  }));
  const source = createAccountRecordSources({ profileDir: profile, lease: admission,
    profileHoldGeneration: holdGeneration, assertWritable: ports.assertWritable, publish: input.publish });
  const records = { ...input.records, ...native.effects, current: source.current, busy: input.records.busy };
  const execute = createSessionRecordExecutionRuntime(records);
  let outbox: ReturnType<typeof createRemoteOutboxRuntime> | undefined;
  let historyReads: ReturnType<typeof createSessionHistoryReads> | undefined;
  let writable: ReturnType<typeof createWritableDirectoryRuntime> | undefined;
  const recordRequest = (key: History, req: Request, grant: Wave4Scope, remote = false): Parameters<typeof execute>[1] => ({
    document: grant.registration, origin: remote ? 'device' : 'document',
    signal: grant.signal, registerReplyCheck: check => req.registerReplyCheck!(check),
    sharedTask: false, assertAuthorized(name) { if (key !== name) retired(); grant.assertCurrent(); },
  });
  function finishRemovedTasks(req: Request, grant: Wave4Scope): RequestOperation | null {
    const finalize = native.recordFinalization;
    if (!finalize) return null;
    return value => {
      const args = value as Parameters<ReturnType<typeof finalize>['finishRemoved']>;
      const key = 'local-db:sessions:patch-meta';
      return finalize(key, recordRequest(key, req, grant)).finishRemoved(...args);
    };
  }
  function record(key: History, args: unknown[], req: Request, grant: Wave4Scope, remote: boolean) {
    if ((key === historyChannel) !== remote) retired();
    const request = recordRequest(key, req, grant, remote);
    const captureRecycle = native.recordRecycle;
    const lifecycle = key === 'local-db:sessions:patch-meta' || key === 'local-db:sessions:project-archive' ||
      key === 'local-db:sessions:discard-unused';
    let capture = execute;
    if (lifecycle && !native.recordFinalization && captureRecycle) {
      const recycle = captureRecycle(records, request, key);
      capture = createSessionRecordExecutionRuntime({ ...records, async recycle(id, resources, disposition, check) {
        await recycle.prepare(id, resources, check)?.request(disposition);
      } });
    }
    const target = lifecycle && native.recordFinalization ? native.recordFinalization(key, request) : capture(key, request);
    const actions = assembleAccountRecordOperations(source.current, () => ({
      records: { ...target.records, projectAccess: source.projectAccess,
        assertTopicWriter: retired, ensureTopic: retired, listTopics: retired, updateProfile: retired,
        approveAdditions: retired, generateDraft: retired, generateAvatar: retired },
      shares: { prepareUnlock: retired, cancel: retired, commit: retired, observeCommitted: retired },
      outbox: { now: Date.now, withMediaLock: retired, assertMediaAvailable: retired },
    }));
    return Reflect.apply(actions.attach(target.caller)[key], undefined, args);
  }

  const imScope = new AsyncLocalStorage<Wave4Scope>();
  const active = () => imScope.getStore() ?? retired();
  const writer = () => { verify(); ports.assertWritable(); lease.assertCurrent(); };
  function officialSettings(grant: Wave4Scope) {
    const original = connection() ?? retired();
    const generation = holdGeneration();
    return createOfficialHookSettingsAdapter({ ...input.official, profileDir: profile, admission,
      profileHoldGeneration: holdGeneration, connection() {
        grant.assertCurrent();
        input.assertImOwner();
        if (generation !== holdGeneration() || ports.heldReason()) return original;
        return connection();
      } });
  }
  function openAction(payload: unknown, grant: Wave4Scope) {
    const open = windowFor(grant)?.openProviderAction ?? retired();
    const original = connection() ?? retired();
    const manager = original.officialSettings().manager;
    const check = () => {
      grant.assertBeforeCommit();
      if (windowFor(grant)?.openProviderAction !== open || connection() !== original ||
          original.officialSettings().manager !== manager) retired();
    };
    const target = { ...manager, openProviderAction(...args: Parameters<OfficialBindingManager['openProviderAction']>) {
      check();
      return open(check, ...args);
    } };
    return createOfficialBindingControl({ manager: () => target, captureAccount: () => check,
      listKnownGroups: listTelegramKnownGroupsForStableBinding, userScreenOpener: true }).openAction(payload);
  }
  const publishing = new WeakMap<Wave4Scope, () => () => void>();
  const rollbackable = new WeakMap<Wave4Scope, () => void>();
  let teammate: Team | undefined;
  let skippedDeleted: ReadonlySet<string> = new Set();
  const registrations = new Map<string, { runId: number; grant: Wave4Scope; term: RegionalTerm }>();
  let bound: RegionalTerm | undefined, draining: Promise<void> | undefined;
  function drainRegional(): Promise<void> {
    if (draining) return draining;
    registrations.clear();
    const old = teammate;
    return draining = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([queue, old?.beginBotImRetirement()]);
      await old?.stopBotImConnections();
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      teammate = started = im = bound = undefined;
      skippedDeleted = new Set();
    }).finally(() => { draining = undefined; });
  }
  function captureTerm(term = native.regional?.captureTerm?.()) {
    if (!term) return;
    term.signal.throwIfAborted();
    term.assertCurrent();
    if (draining || (bound && term !== bound)) retired();
    if (!bound) {
      term.onDrain(drainRegional);
      bound = term;
    }
    return term;
  }
  function ensureTeam(starting?: { term: RegionalTerm; input: RegionalTeamInputs; failure?: Error; settled?: boolean }) {
    writer();
    const term = captureTerm(starting?.term);
    if (teammate) return teammate;
    const { transports, runtime, registration } = starting?.input ?? native.regional ?? retired();
    const db = captureImOwnerDatabase();
    const bridge = createImTeammateTransportBridge({ ...transports, credentials: {
      decrypt: value => input.credentials.decrypt(value),
      encrypt(value) {
        const scope = imScope.getStore();
        const recheck = scope && publishing.get(scope)?.();
        const encrypted = input.credentials.encrypt(value);
        recheck?.();
        return encrypted;
      },
    },
      lease: term ? { profile, assertCurrent: term.assertCurrent, assertDeliveryCurrent: term.assertDeliveryCurrent } : lease,
      profileDir: profile, profileHoldGeneration: holdGeneration, signal: term ? AbortSignal.any([lifetime, term.signal]) : lifetime });
    const key = dataOwnerStorageKey(ports.readOwnerStamp().dataOwnerId ?? retired());
    const check = () => { writer(); db.assertOwner(); term?.assertCurrent(); };
    const credentials = createOwnerScopedImSecretStore({
      userDataDir: () => profile, ownerStorageKey: () => { check(); return key; },
      isAvailable: () => { check(); return true; }, readOnlyRecovery: true,
      encrypt(value) { check(); return input.credentials.encrypt(value); },
      decrypt(value) { check(); return input.credentials.decrypt(value); },
    });
    teammate = createHostTeammateRuntime({ ...runtime, credentials: credentials.secrets, activeOwnerScopeKey, isAppSessionBoundaryPending,
      captureWriter: () => check, readBotProfileStatus: db.readBotStatus }, {
      ...bridge,
      create(row, guard) {
        const failed = () => {
          if (starting) starting.failure ??= Error('IM_CONNECTION_START_FAILED ' + row.channel + ' ' + row.id);
        };
        try {
          const transport = bridge.create(row, guard);
          if (starting && !starting.settled) {
            const init = transport.im.init;
            transport.im.init = async () => {
              transport.im.init = init;
              try { await transport.im.init(); } catch (error) { failed(); throw error; }
            };
          }
          return transport;
        } catch (error) { failed(); throw error; }
      },
    }, registration);
    return teammate;
  }
  async function startTeam(term: RegionalTerm, input: RegionalTeamInputs) {
    const startup = { term, input, failure: undefined as Error | undefined, settled: false };
    const instance = ensureTeam(startup);
    started ??= (async () => {
      const skipped = await ports.sweepDeletedConnections?.(() => { writer(); term.assertCurrent(); }) ?? new Set<string>();
      skippedDeleted = skipped;
      await instance.startBotImConnections(skipped);
    })().catch(error => { started = undefined; throw error; });
    await started;
    startup.settled = true;
    term.assertCurrent();
    if (startup.failure) throw startup.failure;
    for (const row of listBotImConnections()) {
      if (skippedDeleted.has(row.id)) continue;
      if (instance.live(row.id)?.kind !== row.channel) throw Error('IM_CONNECTION_MISSING ' + row.channel + ' ' + row.id);
    }
  }
  function registrationStatus(kind: string, status: { runId?: number; status: string }, send: () => void) {
    if (!native.regional?.captureTerm) return send();
    const run = registrations.get(kind);
    if (!run || run.runId !== status.runId) return;
    try { run.grant.assertCurrent(); } catch { return; }
    if (status.status !== 'pending' && status.status !== 'scanned') registrations.delete(kind);
    if (kind === 'wecom') run.term.sendTeamRegistrationStatus?.(run.grant.registration, status);
    send();
  }
  function deliveryTeam() {
    verify();
    const instance = teammate;
    if (!instance) retired();
    return instance;
  }
  function createIm() {
    const original = ports.readOwnerStamp().dataOwnerId ?? retired();
    const delivery = () => { verify(); active().assertCurrent(); };
    const write = () => active().assertBeforeCommit();
    const personal = () => (native.regional ?? retired()).personal;
    return createHostImSources({ admission, holder: () => ({ ownerId: original, holdGeneration: holdGeneration() }) }, {
      assertCurrent: write, assertDeliveryCurrent: delivery,
      listAdoptable: input.listAdoptable, personal: (_provider, name, value) => input.personal(name, value, active()),
      manager: () => (connection() ?? retired()).officialSettings().manager,
      telegramContextId: () => personal().telegramContextId(),
      feishuRegistration: () => personal().feishuRegistration(),
      get authDeps() { return personal().authDeps; },
      pluginEngineName: id => personal().pluginEngineName(id),
      get channel() { return personal().channel; },
      captureCurrent() {
        const instance = ensureTeam();
        return () => {
          if (teammate !== instance) retired();
          instance.assertCurrent();
        };
      },
      captureRollback() {
        const scope = active();
        const checkRollback = rollbackable.get(scope) ?? (() => scope.assertBeforeCommit());
        checkRollback();
        return checkRollback;
      },
      live: id => ensureTeam().live(id),
      liveCommitted: id => deliveryTeam().liveCommitted(id),
      instantiate: (...args) => ensureTeam().instantiate(...args),
      release: (...args) => ensureTeam().release(...args),
      readSecret: key => ensureTeam().readSecret(key),
      removeSecret: (key, guard) => { (guard ?? write)(); ensureTeam().removeSecret(key); },
      broadcast: () => ensureTeam().broadcast(),
      broadcastCommitted: payload => deliveryTeam().broadcastCommitted(payload),
      postForm: (...args) => ensureTeam().postForm(...args),
      getJson: (...args) => ensureTeam().getJson(...args),
      feishuStatus: status => registrationStatus('feishu', status, () => (
        status.status === 'success' ? deliveryTeam().deliverFeishuStatus(status) : ensureTeam().feishuStatus(status)
      )),
      wecomStatus: (owner, status) => registrationStatus('wecom', status, () => (
        status.status === 'success' ? deliveryTeam().deliverWecomStatus(owner, status) : ensureTeam().wecomStatus(owner, status)
      )),
    });
  }
  let im: ReturnType<typeof createIm> | undefined;
  let queue = Promise.resolve();
  function serial<T>(run: () => Promise<T>) {
    const work = queue.then(run);
    queue = work.then(() => {}, () => {});
    return work;
  }
  function enqueue<T>(grant: Wave4Scope, run: () => Promise<T>) {
    return serial(() => {
      grant.assertBeforeCommit();
      return imScope.run(grant, run);
    });
  }
  let started: Promise<void> | undefined;
  function regionalGrant(grant: Wave4Scope): Wave4Scope {
    const term = captureTerm();
    if (!term) return grant;
    return { ...grant, signal: AbortSignal.any([grant.signal, term.signal]),
      assertBeforeCommit() { grant.assertBeforeCommit(); term.assertCurrent(); },
      assertCurrent() { grant.assertCurrent(); term.assertDeliveryCurrent(); } };
  }
  function teammateView(grant: Wave4Scope) {
    grant = regionalGrant(grant);
    grant.assertBeforeCommit();
    const instance = ensureTeam();
    return {
      start() {
        return enqueue(grant, async () => {
          started ??= instance.startBotImConnections().catch(error => { started = undefined; throw error; });
          await started;
          grant.assertCurrent();
        });
      },
      runChange<T>(operation: (check: Check) => Promise<T>) {
        return enqueue(grant, () => instance.runChange(async admit => {
          const check = () => { grant.assertBeforeCommit(); admit(); };
          check();
          const result = await operation(check);
          grant.assertCurrent();
          return result;
        }));
      },
      setWechatCompanionBinding(...[bot, apply, options]: Parameters<Team['setWechatCompanionBinding']>) {
        return enqueue(grant, async () => {
          const result = await instance.setWechatCompanionBinding(bot,
            commit => apply(() => { grant.assertBeforeCommit(); commit(); }), options);
          grant.assertCurrent();
          return result;
        });
      },
    };
  }
  function importedImBot(check: () => void): ImportedImBotPorts {
    const term = captureTerm();
    const instance = ensureTeam();
    const bot = instance.importedBot(() => {
      writer();
      check();
      term?.assertCurrent();
      if (teammate !== instance) retired();
    });
    return { ...bot, add(input, options) {
      let expired = false;
      const shouldProceed = () => {
        if (expired) return false;
        clearTimeout(timer);
        return options.shouldProceed?.() ?? true;
      };
      const { promise, reject } = Promise.withResolvers<never>();
      const timer = setTimeout(() => { expired = true; reject(new Error('IM_CONNECTIONS_BUSY')); }, IMPORT_TURN_MS);
      const added = serial(() => {
        if (expired) retired();
        return bot.add(input, { ...options, shouldProceed });
      });
      return Promise.race([added, promise]).finally(() => clearTimeout(timer));
    } };
  }
  async function registration(kind: string, cancel: boolean, args: unknown[], req: Request, grant: Wave4Scope,
    run: () => Promise<unknown> | unknown) {
    const term = captureTerm() ?? retired();
    let prior = registrations.get(kind);
    if (prior) {
      try { prior.grant.assertBeforeCommit(); }
      catch { registrations.delete(kind); prior = undefined; }
    }
    if (prior && (prior.term !== term || prior.grant.registration !== grant.registration))
      throwIpcError('PERMISSION_DENIED', 'Registration belongs to another document');
    if (cancel) {
      const id = (args[0] as { runId?: unknown } | null)?.runId;
      if (!prior || (id !== undefined && id !== prior.runId)) return { ok: true };
      return run();
    }
    if (kind === 'wecom' && term.canDeliverTeamRegistration && !term.canDeliverTeamRegistration(grant.registration)) {
      throwIpcError('PRECONDITION_FAILED', 'Originating-window regional delivery unavailable');
    }
    const generation = holdGeneration();
    const signal = AbortSignal.any([grant.document.signal, term.signal, req.signal]);
    let registered = false;
    const current = () => {
      if (!registered) return grant.assertCurrent();
      signal.throwIfAborted();
      grant.document.assertCurrent();
      term.assertDeliveryCurrent();
    };
    const assertRegistrationWritable = () => {
      if (!registered) return grant.assertBeforeCommit();
      current();
      term.assertCurrent();
      if (holdGeneration() !== generation) retired();
      writer();
    };
    const background: Wave4Scope = {
      ...grant, signal, assertCurrent: current,
      assertBeforeCommit() {
        assertRegistrationWritable();
        if (registered && registrations.get(kind)?.grant !== background) retired();
      },
    };
    rollbackable.set(background, assertRegistrationWritable);
    const result = await imScope.run(background, run);
    grant.assertCurrent();
    if ((result as { ok?: boolean })?.ok === false) return result;
    const runId = (result as { runId?: number })?.runId;
    if (typeof runId !== 'number' || !Number.isSafeInteger(runId)) retired();
    registered = true;
    registrations.set(kind, { runId, term, grant: background });
    return result;
  }
  function invokeIm(name: string, args: unknown[], ctx: Request, grant: Wave4Scope, req: Request) {
    if (native.regional?.captureTerm && !personalControls.includes(name) && name !== 'botImConnection:list-adoptable' && !name.startsWith('maker:hook-control:')) {
      grant = regionalGrant(grant);
      ctx = { ...ctx, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent };
      if (regionalLiveOperations.has(name)) {
        grant.assertBeforeCommit();
        const instance = ensureTeam();
        const ownerKey = dataOwnerStorageKey(ports.readOwnerStamp().dataOwnerId ?? retired());
        const read = () => {
          grant.assertCurrent();
          if (teammate !== instance || (grant.signal.aborted && !ports.heldReason())) retired();
        };
        const store = createOwnerScopedImSecretStore({
          userDataDir: () => profile, ownerStorageKey: () => { read(); return ownerKey; },
          isAvailable: () => { read(); return true; }, readOnlyRecovery: true,
          encrypt: retired, decrypt(value) { read(); const result = input.credentials.decrypt(value); read(); return result; },
        });
        const pinned = captureRegionalLive(name, args[0], instance, store, grant.assertBeforeCommit, read);
        return enqueue(grant, async () => {
          if (name === 'botImConnection:update-imessage-config') publishing.set(grant, pinned.beforeSave);
          const result = await pinned.run().finally(() => publishing.delete(grant));
          pinned.receipt();
          req.registerReplyCheck!(() => { try { pinned.receipt(); return true; } catch { return false; } });
          return result;
        });
      }
    }
    return enqueue(grant, async () => {
      if (personalControls.includes(name) || name === 'botImConnection:list-adoptable' || name.startsWith('maker:hook-control:')) {
        input.assertImOwner();
        ctx.registerReplyCheck!(() => { try { input.assertImOwner(); grant.assertCurrent(); return true; } catch { return false; } });
      }
      if (personalControls.includes(name)) return input.personal(name, args[0], grant);
      const setting = IM_OFFICIAL_CHANNELS.find(key => key === name);
      if (setting) return officialSettings(grant)[setting](args, ctx);
      if (name === 'maker:hook-control:provider-open-action') return openAction(args[0], grant);
      if (name === 'botImConnection:adopt') return (native.regional ?? retired()).adopt(args[0], grant.assertBeforeCommit, grant.assertCurrent);
      im ??= createIm();
      const binding = im.bindings[name];
      const match = native.regional?.captureTerm && /^botImConnection:(feishu|wecom)-registration-(begin|cancel)$/.exec(name);
      if (match) return registration(match[1], match[2] === 'cancel', args, req, grant, () => binding(args, ctx));
      return binding(args, ctx);
    });
  }
  let number = 0;
  const senders = new WeakMap<DocumentRegistration, number>();
  const migration = createSetupMigrationHost({ profile, holdGeneration, device: input.device, link: input.setupLink,
    previewSkills: wanted => input.setupPreviewSkills(wanted), execute: input.setupExecution });
  const copies = new Set<Promise<unknown>>();
  const copyTask = assembleTaskCopySource(profile, input, holdGeneration, {
    signal: lifetime,
    writable() { verify(); ports.assertWritable(); lease.assertCurrent(); },
    track(job) { copies.add(job); void job.finally(() => copies.delete(job)).catch(() => {}); },
  });
  function senderFor(document: DocumentRegistration) {
    const senderId = senders.get(document) ?? ++number;
    senders.set(document, senderId);
    return senderId;
  }
  function setup(grant: Wave4Scope, ctx: Request) {
    const document = grant.registration;
    const senderId = senderFor(document);
    const actions = createDeviceSetupSummary({ ...input.setup, current(id) {
      grant.assertCurrent();
      if (id !== senderId) return null;
      return { document, profile, authorization: grant, boundaryPending: ports.isOwnerBoundaryPending(),
        owner: ctx.owner.dataOwnerId ?? retired(), ownerGeneration: ctx.owner.ownerGeneration,
        device: input.device() ?? retired(), lease, profileHoldGeneration: holdGeneration() };
    } });
    return { actions, caller: { senderId, document, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent,
      registerReplyCheck: (check: () => boolean) => ctx.registerReplyCheck!(check) } };
  }
  function bind(area: ExternalArea, name: string, req: Request, grant: Wave4Scope, remote: boolean): RequestOperation | null {
    const args = (value: unknown) => Array.isArray(value) ? value : value === undefined ? [] : [value];
    if (area === 'records') {
      if (isRemoteOutboxChannel(name)) return remote ? null : value => (outbox ??= createRemoteOutboxRuntime({ profile, current: source.current }))(
        name, args(value), { document: grant.registration, signal: grant.signal, assertCurrent: grant.assertCurrent,
          registerReplyCheck: check => req.registerReplyCheck?.(check) });
      const key = recordKeys.find(k => k === name);
      if (key) return async value => record(key, args(value), req, grant, remote);
      if (name === 'maker:bot-lifecycle:action') return remote ? null : finishRemovedTasks(req, grant);
      if (name === 'maker:composer-draft:list') return () => composer().list(req);
      if (name === 'maker:composer-draft:mutate') return value => composer().mutate(req, args(value)[0]);
    }
    const ctx = { ...req, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent };
    const historyCall = () => {
      const { document } = grant.registration;
      return { request: remote ? { ...req, callerDocument: document } : req, document, signal: grant.signal,
        assertCurrent: grant.assertCurrent, ...(remote ? { assertWritable: grant.assertBeforeCommit } : {}) };
    };
    const control = area === 'im' && imKeys.has(name) ? hookControls.find(key => key === name) : undefined;
    if (control) return value => enqueue(grant, captureHookControl(control, args(value), ctx, grant, {
      connection, assertOwner: input.assertImOwner, publish: input.publish,
      changeCompanion: payload => officialSettings(grant)['maker:hook-control:set-provider-companion']([payload], ctx),
    }));
    const origin = { admission, holdGeneration, readOwner: ports.readOwnerStamp,
      isDocumentCurrent(id: string) { grant.assertCurrent(); return id === grant.registration.document; } };
    if (area === 'im' && imKeys.has(name)) return value => invokeIm(name, args(value), ctx, grant, req);
    if (area === 'taskSharing' && !remote) {
      switch (name) {
        case 'device-share:manage':
        case 'device-share:prepare-project':
          return value => taskSharing().deviceShareCommand(req, grant, args(value)[0]);
        case 'shared-task:account':
        case 'maker:shared-task':
          return value => taskSharing().sharedTaskCommand(req, grant, name, args(value)[0]);
        case 'maker:session:enable-orca':
          return value => taskSharing().enableOrca(req, grant, args(value)[0], args(value)[1]);
        case 'create-project-from-task:create':
          return value => taskSharing().createProjectFromTask(req, grant, args(value)[0]);
      }
    }
    if (area === 'deviceOps') {
      switch (name) {
        case TASK_MIGRATION_LOCAL_CHANNEL: return remote ? null : value => copyTask(args(value), req, grant).catch(taskCopyWindowFailure);
        case 'cindy-files:open': return value => openSelectedCindyFile(req, grant, args(value)[0]);
        case 'maker:android:status': return () => device().status(req);
        case 'maker:android:prepare-adb': return () => device().prepareAdb(req);
        case 'maker:android:set-adb-path': return value => device().setAdbPath(req, args(value)[0]);
        case 'maker:android:set-default-device': return value => device().setDefaultDevice(req, args(value)[0]);
        case 'task-export-directory:reset': return () => device().resetExportDirectory(req);
        case 'setup-migration:first-run-guide':
        case 'setup-migration:preview': return value => migration(name, args(value), req, grant, senderFor(grant.registration));
        case VIEWER_RELAY_IPC.channel: return !remote && input.setupLink
          ? value => relayViewer(() => input.setupLink?.() ?? null, ctx, args(value), holdGeneration) : null;
        case SETUP_HOST_EXECUTION_CHANNEL: return input.setupExecution
          ? value => migration(name, args(value), req, grant, senderFor(grant.registration)) : null;
        case 'setup-migration:sources': return () => {
          const { actions, caller } = setup(grant, req);
          return actions.sources(caller);
        };
        case 'setup-migration:dismiss': return value => {
          const { actions, caller } = setup(grant, req);
          return actions.dismiss(caller, args(value)[0]);
        };
        case 'task-management:request': return value => collaboration.taskManagement(req, grant, args(value)[0]);
      }
    }
    if (area === 'sessionHistory' && isSessionHistoryWriteChannel(name)) return value => (historyWrites ??= createSessionHistoryWrites({
      profile, admission, readOwner: ports.readOwnerStamp, holdGeneration, engine, publish: input.publish,
      executor: () => input.historyWrites?.executor() ?? null, contextRecovery: () => input.historyWrites?.contextRecovery() ?? null,
      getMaker: () => input.historyWrites?.getMaker() ?? null,
    }))(name, args(value), historyCall());
    if (area === 'workerLifecycle') {
      switch (name) {
        case 'maker:set-extra-dirs': return value => members().setExtraDirs(req, args(value)[0], args(value)[1]);
        case 'maker:session:disable-orca': return value => members().disableOrca(req, args(value)[0]);
        case 'maker:worker:dispatch-ui-assignment': return value => {
          const [lead, worker, task, snapshot, wait] = args(value);
          return members().dispatchAssignment(req, lead, worker, task, snapshot, wait);
        };
        case 'maker:worker-roles:get': return value => collaboration.nativeRoles(req, grant, 'maker:worker-roles:get', args(value));
        case 'maker:worker-roles:apply': return value => collaboration.nativeRoles(req, grant, 'maker:worker-roles:apply', args(value));
        case 'maker:worker:create': return value => collaboration.createWorker(req, grant, args(value)[0]);
        case 'maker:schedule:test-pre-run-hook': return value => collaboration.testPreRunHook(req, grant, args(value)[0]);
        case 'maker:schedule:generate-pre-run-hook': return async value => {
          const payload = args(value)[0];
          const result = await createNodeHookGenerator({ ...input.scripts, ...origin })(payload, ctx);
          if (result && typeof result === 'object' && 'ok' in result && result.ok === true &&
              payload && typeof payload === 'object' && 'targetSessionId' in payload) {
            const generated = result as { command?: unknown; filePath?: unknown; content?: unknown };
            await collaboration.recordGeneratedHook(
              grant,
              (payload as { targetSessionId?: unknown }).targetSessionId,
              generated.command,
              generated.filePath,
              generated.content,
            );
          }
          return result;
        };
      }
    }
    if (area === 'sessionTools' && name === 'maker:set-writable-dirs' && !remote) return value => {
      const [id, dirs] = args(value);
      writable ??= createWritableDirectoryRuntime({ ...local, ...input.members, documentScope: 'connection' });
      return writable.setWritableDirs(req, id, dirs);
    };
    if (area === 'sessionTools' && isSessionHistoryReadChannel(name) && input.history) {
      const history = input.history;
      return value => (historyReads ??= createSessionHistoryReads({ profile, admission, readOwner: ports.readOwnerStamp,
        holdGeneration, getMaker: () => history.getMaker(), executor: () => history.executor(),
        contextRecovery: () => history.contextRecovery() }))(name, args(value), historyCall());
    }
    if (area === 'plugins' && name === 'ghosts:library-overview')
      return value => createNodeLibraryOverview({ ...origin, plugins: input.plugins })(args(value)[0], ctx);
    if (area === 'credentials' && name === 'maker:llamacpp:files') return value => files[name](args(value), ctx);
    return null;
  }
  function teammateCleanup(): HostLiveTeammateCleanup | null {
    const instance = teammate;
    if (!instance) return null;
    return {
      live: id => instance.live(id),
      release: (id, transport, bestEffort) => instance.release(id, transport, bestEffort),
      broadcast: () => instance.broadcast(),
      removeWechatCompanionBinding: (update, isCurrent) => instance.removeWechatCompanionBinding(update, isCurrent),
      ...(native.regional ? {
        switchPersonalReplyTarget: (channel, commit, options) =>
          native.regional!.personal.channel.switchReplyTarget(channel, commit, options),
      } : {}),
    };
  }
  return { bind, teammateView, importedImBot, teammateCleanup, startTeam, readArchiveProtection: collaboration.readArchiveProtection, retireDocument: collaboration.retireDocument, async close() {
    collaboration.close();
    android?.retire();
    team?.retire();
    writable?.retire();
    const drain = drafts?.retire();
    const copyJobs = [...copies].map(job => job.catch(() => {}));
    if (bound) {
      await settleCloseSteps([
        () => queue,
        () => drain,
        () => sharing?.close(),
        ...copyJobs.map(job => () => job),
        () => drainRegional(),
      ]);
      return;
    }
    try {
      await Promise.all([queue, drain, sharing?.close(), ...copyJobs, teammate?.beginBotImRetirement()]);
    } finally { await teammate?.stopBotImConnections(); }
  } };
}

type Rooms = Params<typeof createGroupRoomsExecutionRuntime>;
type Imports = Params<typeof createHostSessionImportRuntime>;
type Project = Omit<ProjectOperationPorts, keyof LocalRuntimePorts>;
type Publisher = ReturnType<typeof createHostPluginContribRuntime>;
type RoomAction = Parameters<ReturnType<typeof createGroupRoomsExecutionRuntime>>[0];

type GroupEntryPort = () => (NonNullable<ReturnType<Rooms['groupEntry']>> & Partial<Pick<
  ReturnType<typeof createHostGroupEntry>,
  'knownPersonalMask' | 'personalList' | 'emitChanged' | 'noteReadState' | 'subscribeRoom' | 'cleanupDetachedRoom'
  | 'cancelMessageEdits' | 'checkRoomLeases' | 'companionCanClaim' | 'retryAttachment'
>>) | null;
type CloudChatGrantChannel = Exclude<CloudChatServerChannel, 'maker:chat-server:status'>;

export interface BatchThreePorts {
  dbMaintenance?: DbMaintenanceSources;
  captureMaintenance(): { assertCurrent(): void; deliver(): void } | null;
  maintenance: Omit<MaintenanceRuntimePorts, 'profile' | 'lease' | 'documentRole'>;
  imports: Omit<Imports, 'admission'>;
  project: Project;
  help: Omit<Params<typeof createHelpAskRuntime>, 'admission' | 'holdGeneration'>;
  issues: Omit<Params<typeof createUserIssuesRuntime>, 'admission' | 'holdGeneration'>;
  ssh: Params<typeof createSshPendingRuntime>;
  plugin: (life: AbortSignal) => HostPluginContribPorts;
  publisherTransfers?: PluginPublisherTransferSource;
  contributionExecution?: ContributionExecutionSource;
  contributionHandoff?: { windowKey(): KeyObject | undefined; onTransfers?: ContributionExecutionSource['onTransfers'] };
  contributionAccount?: ContributionAccountPorts;
  contributionRouteLimit?: number;
  groupEntry: GroupEntryPort;
  groupReads?: Pick<HostBotGroupReadPorts, 'endpoint' | 'chatHistoryStore'>;
  reads: Pick<ChatServerReadsPorts, 'request' | 'log' | 'untitledAttachment'> & {
    shares: ChatServerReadsPorts['shares'] & Partial<CloudChatRoomsPorts['shares']>;
  };
  readIdentity(check: Check, signal: AbortSignal): Promise<ChatReadsIdentity>;
  cloudChat?: {
    ossBaseUrl(): string | null | undefined;
    token(): string | null;
    outboundFetch(url: string, init: RequestInit, beforeDispatch?: () => void): Promise<Response>;
    listCompanionDevices?(): Promise<readonly { deviceId: string; online: boolean }[]>;
    decodeAvatar?: CloudChatRoomsPorts['decodeAvatar'];
    readLocalProfiles: CloudChatRoomsPorts['readLocalProfiles'];
    publishAttachments?(groupId: string, attachments: Record<string, BotGroupAttachment>): void;
  };
  companionAvatar?: Omit<CompanionAvatarCorePorts, 'profileDir'>;
  deviceTraffic?: Pick<DeviceTrafficPorts, 'log'>;
}

const roomCommands: readonly RoomAction[] = [
  'maker:bot-group:continue', 'maker:bot-group:create', 'maker:bot-group:delete',
  'maker:bot-group:plan-continue', 'maker:bot-group:plan-dismiss', 'maker:bot-group:plan-edit',
  'maker:bot-group:plan-retry', 'maker:bot-group:plan-start', 'maker:bot-group:set-members',
  'maker:bot-group:stop', 'maker:bot-group:update', 'maker:chat-server:followThread',
  'maker:chat-server:reply', 'maker:chat-server:reply:v2', 'maker:chat-server:shareToMain',
];
const reads = { thread: 'thread', listThreads: 'listThreads', previewInvite: 'previewInvite', readers: 'readers',
  reactors: 'reactors', 'reactors-page': 'reactorsPage' } as const;
const cloudChatMethods = new Map<CloudChatServerChannel, Exclude<keyof ReturnType<typeof createCloudChatRoomsCore>, never>>([
  ['maker:chat-server:acceptInvite', 'acceptInvite'],
  ['maker:chat-server:createInvite', 'createInvite'],
  ['maker:chat-server:manage', 'manage'],
  ['maker:chat-server:mask', 'mask'],
  ['maker:chat-server:mentions', 'mentions'],
  ['maker:chat-server:ownedBots', 'ownedBots'],
  ['maker:chat-server:react', 'react'],
  ['maker:chat-server:revokeInvite', 'revokeInvite'],
]);
function isCloudChatReadOnly(area: ExternalArea, name: string, payload: unknown): boolean {
  if (area !== 'chatRooms') return false;
  if (name === 'maker:chat-server:status' || name === 'maker:chat-server:ownedBots') return true;
  const record = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown> : null;
  if (name === 'maker:chat-server:mask') return !record || record.action === undefined;
  if (name === 'maker:chat-server:mentions') return !record || record.readIds === undefined;
  if (name === 'maker:companion-avatar:resolve') return !record || record.fetch !== true;
  return false;
}
const projectActions = new Map<string, Exclude<keyof ReturnType<typeof createProjectOperationRuntime>, 'retire'>>([
  ['worktree:checkout', 'checkout'], ['worktree:sync-branch', 'syncBranch'],
  ['maker:project-automation:pending-imports', 'pendingImports'], ['maker:project-automation:reconcile', 'reconcile'],
  ['maker:project-automation:upsert-schedule', 'upsertSchedule'], ['maker:project-automation:remove-schedule', 'removeSchedule'],
]);

const id = z.string().min(1).max(256);
const pluginPage = z.object({ pluginId: id, cursor: z.string().max(4096).optional() }).strict();

function bindContribution(get: () => Publisher, name: string, grant: Wave4Scope): RequestOperation | null {
  const scope = { assertCurrent: grant.assertBeforeCommit, assertDeliveryCurrent: grant.assertCurrent };
  switch (name) {
    case 'plugin-contributions:list': return raw => get().contributions.listMyPlugins(z.object({
      query: z.string().max(200), filter: z.enum(['all', 'pending', 'needs_action', 'published']),
      cursor: z.string().max(4096).optional(),
    }).strict().parse(raw), scope);
    case 'plugin-contributions:detail':
    case 'plugin-contributions:releases': return raw => {
      const { pluginId, cursor } = pluginPage.parse(raw);
      return get().contributions[name === 'plugin-contributions:detail' ? 'myPluginDetail' : 'myPluginReleases'](pluginId, cursor, scope);
    };
    case 'plugin-contributions:submission': return raw => {
      const { pluginId, submissionId } = z.object({ pluginId: id, submissionId: id }).strict().parse(raw);
      return get().contributions.myPluginSubmission(pluginId, submissionId, scope);
    };
    default: return null;
  }
}

function batchThree(input: BatchThreePorts, ports: OwnerPorts, lease: Lease,
  roles: WeakMap<DocumentRegistration, WindowBinding>, verify: Check, life: AbortSignal, native: BatchTwoNative,
  requests: Requests, readCaptureTrafficWindow: (registration: DocumentRegistration) => CaptureTrafficWindowRecord | undefined) {
  const profile = ports.profileDir;
  const admission = () => { verify(); return lease; };
  const holdGeneration = ports.profileHoldGeneration;
  const identity = { admission, holdGeneration };
  const help = createHelpAskRuntime({ ...identity, ...input.help });
  const dismiss = createSshPendingRuntime(input.ssh);
  const sshDirectoryLease = createSshDirectoryLeaseCore({
    ...identity,
    pool: () => input.ssh.remoteSsh.getSshRuntime()?.pool ?? null,
  });
  let issues: ReturnType<typeof createUserIssuesRuntime> | undefined;
  let imports: ReturnType<typeof createHostSessionImportRuntime> | undefined;
  let project: ReturnType<typeof createProjectOperationRuntime> | undefined;
  let plugin: Publisher | undefined;
  let pluginPorts: ReturnType<BatchThreePorts['plugin']> | undefined;
  let reviews: ReturnType<typeof createPluginReviewSource> | undefined;
  let traffic: ReturnType<typeof createDeviceTrafficCore> | undefined;
  const deviceTraffic = () => traffic ??= createDeviceTrafficCore({
    profileDir: profile,
    admission,
    profileHoldGeneration: holdGeneration,
    assertWritable: ports.assertWritable,
    readOwnerStamp: ports.readOwnerStamp,
    isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
    heldReason: ports.heldReason,
    captureReporter(request, transport) {
      const scope = requests.get(request);
      if (!scope) return null;
      scope.assertCurrent();
      const record = readCaptureTrafficWindow(scope.registration);
      if (!record) return null;
      const expectedRole: CaptureTrafficWindowRole = transport === 'file-peer' ? 'capture-files' : 'capture-direct';
      if (record.role !== expectedRole) return null;
      const spec = record.streams.find(item => item.transport === transport);
      if (!spec) return null;
      const binding = getHostCaptureTrafficBinding(request);
      if (
        !binding
        || binding.binding.windowRole !== record.role
        || binding.binding.connectionGeneration !== record.connectionGeneration
        || binding.binding.windowKey !== record.windowKey
      ) {
        return null;
      }
      const stamp = scope.registration.owner;
      if (!stamp.dataOwnerId) return null;
      return {
        owner: stamp.dataOwnerId,
        ownerGeneration: stamp.ownerGeneration,
        transport: spec.transport,
        reporter: spec.reporter,
        generation: spec.generation,
        stream: spec.stream,
        windowMode: transport === 'file-peer' ? 'files' : 'direct',
        windowKey: record.windowKey,
        connectionGeneration: record.connectionGeneration,
        wasStreamDisconnectOnly: record.wasStreamDisconnectOnly,
        get retiring() {
          return record.isRetiring() || binding.isRetiring();
        },
        assertCurrent() {
          scope.assertCurrent();
          record.assertActive?.();
          const live = getHostCaptureTrafficBinding(request);
          if (
            !live
            || live.binding.windowRole !== record.role
            || live.binding.connectionGeneration !== record.connectionGeneration
            || live.binding.windowKey !== record.windowKey
            || readCaptureTrafficWindow(scope.registration) !== record
          ) {
            retired();
          }
        },
      };
    },
    log: input.deviceTraffic?.log ?? { warn() {} },
  });
  const pluginSource = () => pluginPorts ??= input.plugin(life);
  const publisher = () => plugin ??= createHostPluginContribRuntime(pluginSource());
  const reviewLease = { profile: lease.profile, assertCurrent: () => lease.assertCurrent(), assertDeliveryCurrent: verify };
  const executionLease = { ...lease, profile: lease.profile,
    assertCurrent() { verify(); lease.assertCurrent(); }, assertDeliveryCurrent: verify };
  const contributionHandoff = input.contributionHandoff ? createContributionHandoffSource({
    instance: ports.instanceId,
    windowKey: input.contributionHandoff.windowKey,
    onTransfers: input.contributionHandoff.onTransfers,
    owner: ports.readOwnerStamp,
    holdGeneration,
    runtime() {
      if (life.aborted) return null;
      const runtime = publisher();
      return {
        accountKey: () => runtime.prepared.contributionAccountKey(),
        ownerDataDir: () => pluginSource().ownerDataDir(),
        journalFile: () => runtime.contributions.journalFile(),
        drain: () => runtime.drainContributions(),
      };
    },
  }) : null;
  const contributionExecution = createContributionExecutionBridge({
    source: input.contributionExecution ?? contributionHandoff?.source,
    authority: ports,
    admission: () => (life.aborted ? null : executionLease),
    captureDocument: ports.captureDocument,
    runtime: publisher,
    pluginSource,
    life,
    account: input.contributionAccount,
    routeLimit: input.contributionRouteLimit,
    sendWindow(registration, channel, payload) {
      const send = roles.get(registration)?.send;
      if (!send) return false;
      send(channel, payload);
      return true;
    },
  });
  let maintenance: ReturnType<typeof createWave4MaintenanceRuntime> | undefined;
  const windows = new WeakMap<DocumentRegistration, PublisherRequester>();
  type RoomCall = { grant: Wave4Scope; identity?: ChatReadsIdentity; capture?: Rooms['capture']; snapshot?: Snapshot };
  const roomCalls = new AsyncLocalStorage<RoomCall>();
  const registrations = new Map<string, DocumentRegistration>();
  function window(grant: Wave4Scope) {
    grant.assertCurrent();
    return roles.get(grant.registration) ?? retired();
  }
  function requester(grant: Wave4Scope, req: Request): PublisherRequester {
    const { registration, document } = grant;
    const send = window(grant).send ?? retired();
    const original = windows.get(registration);
    const token = getHostDocumentLifetime(req);
    if (original) {
      if (!original.isLive() || original.documentToken() !== token) retired();
      return original;
    }
    const signal = AbortSignal.any([token, document.signal]);
    const sender = {
      id: document.generation,
      isLive() { try { signal.throwIfAborted(); document.assertCurrent(); return roles.get(registration)?.send === send; } catch { return false; } },
      documentToken: () => token,
      send(channel: string, payload: unknown) { signal.throwIfAborted(); document.assertCurrent(); send(channel, payload); },
      watchGone(cancel: Check) { signal.addEventListener('abort', cancel, { once: true }); },
    };
    windows.set(registration, sender);
    return sender;
  }
  const publisherExecution = createPluginPublisherExecutionCore({
    runtime: publisher,
    pluginSource,
    authority: ports,
    lease: executionLease,
    admission: () => (life.aborted ? null : executionLease),
    captureDocument: ports.captureDocument,
    life,
    source: input.publisherTransfers,
    requester,
    sendWindow(registration, channel, payload) {
      const send = roles.get(registration)?.send;
      if (!send) return false;
      send(channel, payload);
      return true;
    },
    captureDismiss(registration) {
      const send = roles.get(registration)?.send;
      return send ? requestId => send('plugin-publisher:confirm', { dismissed: requestId }) : null;
    },
  });
  function documentRole(key: string) {
    const registration = registrations.get(key);
    return registration && !registration.signal.aborted ? roles.get(registration)?.role ?? null : null;
  }
  function maintain() {
    return maintenance ??= createWave4MaintenanceRuntime({ ...input.maintenance, profile, lease: admission, documentRole });
  }
  let scheduled = false;
  function schedule() {
    if (!scheduled && input.maintenance.idleMaintenance() && input.maintenance.tidy.inspectModel && !ports.heldReason()) {
      const service = input.captureMaintenance();
      if (!service) return;
      service.assertCurrent();
      maintain().startTidy();
      scheduled = true;
    }
  }
  const projectRequests = new WeakMap<Request, Wave4Scope>();
  function projects() {
    return project ??= createProjectOperationRuntime({ ...input.project, profile, admission,
      profileHoldGeneration: holdGeneration, assertWritable: ports.assertWritable,
      captureDocument(ctx, read, guard) {
        const scope = projectRequests.get(ctx);
        if (!scope || !guard) return null;
        const check = () => {
          scope.assertCurrent();
          const stamp = read();
          if (stamp?.dataOwnerId !== ctx.owner.dataOwnerId || stamp?.ownerGeneration !== ctx.owner.ownerGeneration) retired();
          guard.assertCurrent();
        };
        check();
        ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
        return { ...scope, assertCurrent: check };
      },
    });
  }
  const sessions = () => imports ??= createHostSessionImportRuntime({ ...input.imports, admission });
  const rooms = () => {
    const grant = roomCalls.getStore()?.grant ?? retired();
    grant.assertCurrent();
    return grant;
  };
  const captureRoom: Rooms['capture'] = (ctx, room) => {
    const grant = rooms();
    const proof = (roomCalls.getStore()?.capture ?? retired())(ctx, room);
    const check = () => { grant.assertCurrent(); proof.assertGrantCurrent(); };
    check();
    return { ...proof, assertGrantCurrent: check, authority: { ...proof.authority,
      assertReadable(id) { check(); proof.authority.assertReadable(id); },
      assertWritable(id) { grant.assertBeforeCommit(); check(); proof.authority.assertWritable(id); },
    } };
  };
  let execute: ReturnType<typeof createGroupRoomsExecutionRuntime> | undefined;
  const commands = () => execute ??= createGroupRoomsExecutionRuntime({
    profile, lease: admission, profileHeld: () => !!ports.heldReason(), holdGeneration, assertWritable: ports.assertWritable,
    groupEntry: input.groupEntry, capture: captureRoom, local: check => (native.localRooms ?? retired())(check),
  });
  const queries = createChatServerReadsRuntime({
    ...input.reads, identity: () => roomCalls.getStore()?.identity ?? null,
    reactorSnapshot: room => {
      const snapshot = roomCalls.getStore()?.snapshot;
      if (snapshot?.room.id !== room) return retired();
      return snapshot;
    },
    session() {
      const connection = input.groupEntry()?.captureConnectionLifetime();
      if (!connection) return null;
      connection.assertCurrent();
      return { owner: ports.readOwnerStamp().dataOwnerId ?? retired(), lease: admission(),
        connection: connection.identity, signal: connection.signal };
    },
  });
  const receipts = new ChatOperationReceipts();
  const fallbackPersonalList = createConversationListState();
  let cloudRooms: ReturnType<typeof createCloudChatRoomsCore> | undefined;
  const ensureCloudRooms = () => cloudRooms ??= createCloudChatRoomsCore({
    request: input.reads.request,
    shares: {
      resolveChatInviteShare: input.reads.shares.resolveChatInviteShare,
      createChatInviteShare: input.reads.shares.createChatInviteShare ?? (() => Promise.reject(new Error('CHAT_UNAVAILABLE'))),
      notifyChatInviteRevoked: input.reads.shares.notifyChatInviteRevoked ?? (() => Promise.resolve()),
      chatInviteShareBase: input.reads.shares.chatInviteShareBase ?? (() => { throw new Error('CHAT_UNAVAILABLE'); }),
    },
    ossBaseUrl: () => input.cloudChat?.ossBaseUrl(),
    token: () => input.cloudChat?.token() ?? null,
    outboundFetch: (url, init, before) => (input.cloudChat?.outboundFetch ?? retired())(url, init, before),
    listCompanionDevices: input.cloudChat?.listCompanionDevices,
    decodeAvatar: input.cloudChat?.decodeAvatar,
    readLocalProfiles: botIds => input.cloudChat?.readLocalProfiles(botIds) ?? Promise.resolve([]),
    companionCanClaim: botId => input.groupEntry()?.companionCanClaim?.(botId) ?? true,
    personalList: () => input.groupEntry()?.personalList?.() ?? fallbackPersonalList,
    retryAttachment: (groupId, mediaId, name, check) => {
      const entry = input.groupEntry();
      return entry?.retryAttachment ? entry.retryAttachment(groupId, mediaId, name, check) : Promise.resolve(null);
    },
    onChanged: groupId => { input.groupEntry()?.emitChanged?.(groupId); },
    onReadStateChanged: (groupId, body, reply, shouldPublish, options) => {
      const entry = input.groupEntry();
      if (entry?.noteReadState) return entry.noteReadState(groupId, body, reply, shouldPublish, options);
      if (!options?.emitOnlyIfChanged && shouldPublish?.() !== false) entry?.emitChanged?.(groupId);
    },
    onAttachmentsChanged: (groupId, attachments) => { input.cloudChat?.publishAttachments?.(groupId, attachments); },
    onCleanupDetachedRoom: async groupId => { await input.groupEntry()?.cleanupDetachedRoom?.(groupId); },
    onCancelMessageEdits: (groupId, messageId) => { input.groupEntry()?.cancelMessageEdits?.(groupId, messageId); },
    onCheckRoomLeases: (groupId, scope) => { input.groupEntry()?.checkRoomLeases?.(groupId, scope); },
    onSubscribeRoom: groupId => { input.groupEntry()?.subscribeRoom?.(groupId); },
    log: input.reads.log,
  });
  let companionAvatar: ReturnType<typeof createCompanionAvatarCore> | undefined;
  const ensureCompanionAvatar = () => companionAvatar ??= createCompanionAvatarCore({
    profileDir: profile,
    ...(input.companionAvatar ?? retired()),
  });
  const previewWarnings = new Map<string, number>();
  function warnPreview(code: string) {
    const now = Date.now();
    if ((previewWarnings.get(code) ?? 0) > now) return;
    previewWarnings.set(code, now + 30_000);
    input.reads.log?.(`Chat invite preview failed during query: ${code}`, code);
  }
  async function readChat(method: typeof reads[keyof typeof reads], ctx: Request, raw: unknown) {
    const grant = rooms();
    const request = z.object({ groupId: z.string().min(1).optional() }).passthrough().parse(raw);
    const room = method === 'previewInvite' ? undefined : request.groupId ?? retired();
    const { authority, assertGrantCurrent } = captureRoom(ctx, room);
    const original = input.groupEntry() ?? retired();
    const connection = original.captureConnectionLifetime() ?? retired();
    const check = () => {
      assertGrantCurrent();
      if (input.groupEntry() !== original || connection.signal !== authority.receiptLifetime) retired();
      connection.assertCurrent();
      authority.assertReadable(room);
    };
    check();
    ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
    if (method === 'previewInvite' && !isChatInviteLink(request.link)) return { ok: false, errorCode: 'INVALID_INPUT' };
    const state = roomCalls.getStore() ?? retired();
    state.identity = await input.readIdentity(() => { check(); grant.assertBeforeCommit(); }, grant.signal);
    check();
    const api = createChatRoomOperations(queries as ChatRoomPorts, authority, receipts);
    const query = api[method] as (input: unknown) => Promise<object>;
    let result: object;
    try { result = await query(request); }
    catch (error) {
      if (method !== 'previewInvite') throw error;
      check();
      return invitePreviewFailure(error, warnPreview);
    }
    check();
    return { ok: true, ...result };
  }
  let groupReads: ReturnType<typeof createHostBotGroupReads> | undefined;
  life.addEventListener('abort', () => groupReads?.dispose(), { once: true });
  const botGroupReads = () => groupReads ??= createHostBotGroupReads({
    groupEntry: input.groupEntry, endpoint: () => input.groupReads?.endpoint() ?? null,
    profileHeld: () => !!ports.heldReason(), profileHoldGeneration: holdGeneration, chatHistoryStore: input.groupReads?.chatHistoryStore,
  });
  const readRoom = (ctx: Request, grant: Wave4Scope): HostBotGroupRoomRead => async (groupId, options, read) => {
    const state = roomCalls.getStore() ?? retired();
    const prefetch = window(grant).captureRoom ?? retired();
    const prepared = await prefetch(ctx, grant, 'maker:bot-group:get', { groupId, options });
    grant.assertBeforeCommit();
    state.capture = prepared.capture;
    state.snapshot = prepared.snapshot;
    return prepared.run(async () => {
      const { authority, assertGrantCurrent } = captureRoom(ctx, groupId);
      const original = input.groupEntry() ?? retired();
      const connection = original.captureConnectionLifetime() ?? retired();
      const check = () => {
        assertGrantCurrent();
        if (input.groupEntry() !== original || connection.signal !== authority.receiptLifetime) retired();
        connection.assertCurrent();
        authority.assertReadable(groupId);
      };
      check();
      ctx.registerReplyCheck!(() => { try { check(); return true; } catch { return false; } });
      const result = await read(check);
      check();
      return result;
    });
  };
  function bind(area: ExternalArea, name: string, req: Request, grant: Wave4Scope): RequestOperation | null {
    const ctx = { ...req, signal: grant.signal, assertCallerAuthorized: grant.assertCurrent };
    if (area === 'chatRooms') {
      if (name === 'maker:chat-server:status') {
        const registered = window(grant);
        const assertWindowCurrent = () => {
          grant.assertCurrent();
          if (roles.get(grant.registration) !== registered) retired();
        };
        req.registerReplyCheck?.(() => { try { assertWindowCurrent(); return true; } catch { return false; } });
        return async () => {
          assertWindowCurrent();
          if (getActiveAppSession().mode !== 'cloud') return { enabled: false, connected: false };
          const entry = input.groupEntry();
          if (!entry) return { enabled: false, connected: false };
          const connection = entry.captureConnectionLifetime();
          const connected = connection !== null && !connection.signal.aborted;
          assertWindowCurrent();
          return {
            enabled: true,
            connected,
            ...(connected && entry.knownPersonalMask?.() ? { personalMask: true } : {}),
          };
        };
      }
      if (name === 'maker:companion-avatar:resolve') {
        const registered = window(grant);
        const assertWindowDelivery = () => {
          grant.assertCurrent();
          if (roles.get(grant.registration) !== registered) retired();
        };
        const assertWindowWritable = () => {
          assertWindowDelivery();
          grant.assertBeforeCommit();
        };
        req.registerReplyCheck?.(() => { try { assertWindowDelivery(); return true; } catch { return false; } });
        return async payload => {
          const docSignal = getHostDocumentLifetime(req);
          const hold = holdGeneration();
          return ensureCompanionAvatar().resolve(payload, {
            key: JSON.stringify([grant.registration.document, grant.document.generation, hold]),
            signal: AbortSignal.any([grant.signal, docSignal]),
            assertDeliveryCurrent: assertWindowDelivery,
            assertWritable: assertWindowWritable,
          });
        };
      }
      const cloudChannel = CLOUD_CHAT_SERVER_CHANNELS.find((key): key is CloudChatGrantChannel =>
        key === name && key !== 'maker:chat-server:status');
      if (cloudChannel) {
        const cloudMethod = cloudChatMethods.get(cloudChannel) ?? retired();
        return async payload => {
          const prefetch = window(grant).captureRoom ?? retired();
          const raw = structuredClone(payload);
          const prepared = await prefetch(ctx, grant, cloudChannel, raw);
          const authority = prepared.authority ?? retired();
          const revision = prepared.revision ?? retired();
          const onDispatch = prepared.onDispatch ?? retired();
          if (prepared.writable !== false) grant.assertBeforeCommit();
          const room = prepared.snapshot?.room.id;
          return prepared.run(async () => {
            const checkRead = () => { grant.signal.throwIfAborted(); authority.assertDeliveryCurrent(room); };
            const api: ChatRequest = (route, method, body, actor) =>
              input.reads.request(route, grant.signal, method, body, actor, checkRead, true, undefined, checkRead);
            const [me, actors] = await Promise.all([readChatMe(api), readChatActors(api)]);
            checkRead();
            const cloudIdentity = buildCloudChatIdentity(me, actors);
            return ensureCloudRooms()[cloudMethod]({
              authority,
              revision,
              signal: grant.signal,
              document: grant.registration.document,
              identity: cloudIdentity,
              snapshot: prepared.snapshot,
              canFinalize() {
                authority.assertDeliveryCurrent(room);
                try {
                  grant.assertBeforeCommit();
                  return !ports.heldReason();
                } catch {
                  return false;
                }
              },
              onDispatch,
            }, raw);
          });
        };
      }
      const command = roomCommands.find(key => key === name);
      const readName = (Object.keys(reads) as Array<keyof typeof reads>).find(key => name === 'maker:chat-server:' + key);
      const method = readName && reads[readName];
      const groupGet = name === 'maker:bot-group:get';
      if (!command && !method && !groupGet) return null;
      return payload => {
        const state: RoomCall = { grant };
        return roomCalls.run(state, async () => {
          const args = structuredClone(Array.isArray(payload) ? payload : [payload]);
          if (groupGet) {
            const capture = window(grant).captureGroupRead ?? retired();
            return bindHostBotGroupGet(botGroupReads(), capture, readRoom(ctx, grant))(ctx, grant, args[0]);
          }
          const prefetch = window(grant).captureRoom ?? retired();
          const channel = command ?? `maker:chat-server:${readName ?? retired()}` as const;
          const prepared = await prefetch(ctx, grant, channel, args[0]);
          grant.assertBeforeCommit();
          state.capture = prepared.capture;
          state.snapshot = prepared.snapshot;
          if (command) return prepared.run(() => commands()(command, args, ctx));
          return prepared.run(() => readChat(method ?? retired(), ctx, args[0]));
        });
      };
    }
    if (area === 'plugins') {
      if (name === 'plugin-contributions:delist' || name === 'plugin-contributions:cancel-review' || name === 'plugin-contributions:mark-review-read' ||
          name === 'plugin-contributions:review-updates' || name === 'plugin-author:review-updates') {
        const review = reviews ??= createPluginReviewSource({ ...pluginSource(), profileDir: profile, runtime: publisher,
          admission: () => { verify(); return reviewLease; }, isHeldForDesktop: () => !!ports.heldReason(),
          profileHoldGeneration: holdGeneration });
        return raw => (review(name, req, grant) ?? retired())(raw);
      }
      if (isPluginPublisherExecutionChannel(name)) return publisherExecution.bind(name, req, grant);
      if (isContributionExecutionChannel(name)) return contributionExecution.bind(name, req, grant);
      if (isContributionHandoffChannel(name)) return contributionHandoff?.bind(name, req) ?? null;
      return bindContribution(publisher, name, grant);
    }
    if (area === 'sessionTools') {
      const action = projectActions.get(name);
      if (action) return value => {
        projectRequests.set(req, grant);
        return projects()[action](req, value);
      };
      if (name === 'maker:help:ask') return value => (help(name, req, grant) ?? retired())(value);
      if (name === 'maker:issues:list-mine') return value =>
        ((issues ??= createUserIssuesRuntime({ ...identity, ...input.issues }))(name, req, grant) ?? retired())(value);
    }
    if (area === 'cloudSsh') {
      if (name === 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade')
        return value => (dismiss(name, req, grant) ?? retired())(value);
      if (name === SSH_DRAFT_GIT_CHANNEL)
        return value => (sshDirectoryLease.bindDraftGit(name, req, grant) ?? retired())(value);
    }
    if (area === 'records') {
      const job = z.object({ requestId: z.string().optional() }).nullish();
      switch (name) {
        case 'local-db:session-import:status': return raw => sessions().status(req, job.parse(raw)?.requestId);
        case 'local-db:session-import:scan': return raw => sessions().scan(req, z.object({ force: z.boolean().optional() }).nullish().parse(raw)?.force);
        case 'local-db:session-import:cancel': return raw => sessions().cancel(req, z.object({ requestId: z.string() }).parse(raw).requestId);
        case 'local-db:session-import:start': return raw => sessions().start(req, z.object({ keys: z.array(z.string()) }).parse(raw).keys);
        case 'local-db:session-import:list-original': return raw =>
          sessions().listOriginal(req, z.object({ providerId: z.string(), cwd: z.string().optional() }).parse(raw));
        case 'local-db:session-import:open-original': return raw =>
          sessions().openOriginal(req, z.object({ providerId: z.string(), id: z.string() }).parse(raw));
        case 'local-db:session-import:relocate': return raw => {
          const { sessionId, workingDir } = z.object({ sessionId: z.string(), workingDir: z.string() }).parse(raw);
          return sessions().relocate(req, sessionId, workingDir);
        };
      }
    }
    if (area === 'maintenance') {
      const access = () => {
        const service = input.captureMaintenance() ?? retired();
        service.assertCurrent();
        req.registerReplyCheck!(() => { try { service.deliver(); return true; } catch { return false; } });
        const { registration } = grant;
        window(grant);
        if (registrations.get(registration.document) !== registration) {
          registrations.set(registration.document, registration);
          registration.signal.addEventListener('abort', () => {
            if (registrations.get(registration.document) === registration) registrations.delete(registration.document);
          }, { once: true });
        }
        return service;
      };
      const call = () => {
        access();
        schedule();
        return maintain().forCall(ctx);
      };
      function workspace(bot?: { id: unknown }) {
        const service = access();
        const {
          getMaker, queueBusy, taskWriteAdmission, captureHome,
          canScheduleWorkspaceMaintenance,
          recycleCredentials, recycleMaintenance, publishWorktreeChanged,
        } = input.dbMaintenance ?? retired();
        const home = bot && captureHome(bot.id, ctx);
        const deliver = () => { grant.assertCurrent(); service.deliver(); home?.deliver(); };
        const writer = {
          ...lease, profile: lease.profile, assertDeliveryCurrent: deliver,
          assertCurrent() { grant.assertBeforeCommit(); service.assertCurrent(); home?.assertCurrent(); },
        };
        return createDbWorkspaceMaintenancePorts({
          profileDir: profile, lease: () => writer, documentRole, taskWriteAdmission, getMaker, queueBusy,
          homes: () => home?.homes ?? null,
          ...(canScheduleWorkspaceMaintenance ? { canSchedule: canScheduleWorkspaceMaintenance } : {}),
          recycleCredentials, recycleMaintenance, publishWorktreeChanged,
        });
      }
      switch (name) {
        case 'worktree-recycle:list': return () => workspace().recycleList(ctx);
        case 'worktree-recycle:control': return raw => workspace().recycleControl(ctx, raw);
        case 'worktree:cleanup-idle': return raw => workspace().cleanupIdle(ctx, raw);
        case 'local-db:maintenance:last-result': return () => workspace().lastResult(ctx);
        case 'local-db:bots:workspace-migration:status': return id => workspace({ id }).status(ctx, id);
        case 'local-db:bots:workspace-migration:cancel': return id => workspace({ id }).cancel(ctx, id);
        case 'worktree:get-auto-cleanup-policy': return async () => call().getPolicy();
        case 'worktree:set-auto-cleanup-policy': return raw => call().setPolicy(raw);
        case 'maker:memory:tidy-status': return () => call().tidyStatus();
        case 'maker:memory:tidy-run': return () => call().tidyRun();
        case 'maker:memory:tidy-run-detail': return raw => call().tidyRunDetail(raw);
        case 'maker:memory:tidy-run-undo': return raw => call().tidyRunUndo(raw);
        case 'maker:memory:tidy-set-cadence': return raw => call().tidyCadence(raw);
        case 'maker:memory:cindy-tidy-status': return () => call().cindyMemoryStatus();
        case 'maker:memory:cindy-tidy-run': return () => call().cindyMemoryRun();
        case 'maker:memory:cindy-tidy-undo': return raw => call().cindyMemoryUndo(raw);
        case 'maker:memory:cindy-tidy-set-enabled': return raw => call().cindyMemoryEnabled(raw);
        case 'maker:turn-change-set:apply': return raw => {
          call();
          return maintain().handlers[name](Array.isArray(raw) ? raw : [raw], ctx);
        };
      }
    }
    if (area === 'deviceOps' && isDeviceTrafficChannel(name)) {
      return raw => {
        const payload = Array.isArray(raw) ? raw[0] : raw;
        return deviceTraffic().report(req, grant, name, payload);
      };
    }
    return null;
  }
  function originalDocument(area: ExternalArea, name: string, req: Request, scope: Wave4Scope) {
    const current = () => {
      scope.assertCurrent();
      getHostDocumentLifetime(req).throwIfAborted();
    };
    const action = bind(area, name, req, { ...scope, assertCurrent: current,
      assertBeforeCommit() { current(); scope.assertBeforeCommit(); } });
    if (!action) return null;
    return async (value: unknown) => {
      current();
      req.registerReplyCheck!(() => { try { current(); return true; } catch { return false; } });
      const result = await action(value);
      current();
      return result;
    };
  }
  return { bind: originalDocument, schedule, publication: contributionExecution.device, contribution: contributionExecution.session, close: () => settleCloseSteps([
    () => maintenance?.retire(), () => publisherExecution.retire(), () => project?.retire(),
    () => imports?.drain(),
    async () => {
      try { await contributionExecution.retire(); }
      finally { await plugin?.dispose(); }
    },
    () => traffic?.close(),
  ]) };
}

function settleStep(step: () => unknown) {
  try { return Promise.resolve(step()); } catch (error) { return Promise.reject(error); }
}

export async function settleCloseSteps(steps: ReadonlyArray<() => unknown>) {
  const done = await Promise.allSettled(steps.map(settleStep));
  for (const result of done) if (result.status === 'rejected') throw result.reason;
}

export async function closeWave4OwnerSlots(
  slots: {
    binding?: { close(): Promise<void> } | null;
    review?: { drain(): Promise<void> } | null;
    im?: { close(): Promise<void> } | null;
    second?: { close(): Promise<void> } | null;
    third?: { close(): Promise<void> } | null;
  },
  calls: Iterable<Promise<unknown>>,
  after: () => Promise<void> | void,
) {
  const results = await Promise.allSettled([
    settleStep(() => slots.binding?.close()),
    settleStep(() => slots.review?.drain()),
    settleStep(() => slots.im?.close()),
    settleStep(() => slots.second?.close()),
    settleStep(() => slots.third?.close()),
    ...calls,
  ]);
  await after();
  for (const result of results.slice(0, 5)) if (result.status === 'rejected') throw result.reason;
}

export function createWave4RuntimeOwners(ports: OwnerPorts) {
  const signedOut: Receipts = { committed: new WeakMap(), connections: new WeakMap() };
  let next = 0;
  let active: ReturnType<typeof attach> | undefined;
  let draining: Promise<void> | undefined;
  let media: Media | undefined;
  let anonymous = new WeakMap<Request, DocumentRegistration>();
  let roles = new WeakMap<DocumentRegistration, WindowBinding>();
  let windows = new Map<string, DocumentRegistration>();
  let captureTrafficWindows = new WeakMap<DocumentRegistration, CaptureTrafficWindowRecord>();
  let captureDocuments = new Map<string, DocumentRegistration>();
  function attach(sources: Wave4OwnerSources | null, epoch: number, originalLease: Lease, originalOwner: Owner) {
    const life = new AbortController();
    const calls = new Set<Promise<unknown>>();
    const requests = new WeakMap<Request, Wave4Scope>();
    const documents = new WeakMap<DocumentRegistration, MediaDocument>();
    const liveDocs = new Map<DocumentRegistration, TaskArchiveDocument>();
    const liveDocuments = () => [...liveDocs.values()];
    let capturedOnce = false;
    let binding: NativeSources['binding'];
    const verify = () => {
      life.signal.throwIfAborted();
      binding?.assertCurrent();
      const owner = ports.readOwnerStamp();
      if (epoch !== next || (sources ? !sources.current() : owner.dataOwnerId !== null) || ports.isOwnerBoundaryPending() ||
          owner.dataOwnerId !== originalOwner.dataOwnerId || owner.ownerGeneration !== originalOwner.ownerGeneration ||
          ports.admission() !== originalLease) retired();
      if (typeof originalLease.assertDeliveryCurrent === 'function') originalLease.assertDeliveryCurrent();
      else originalLease.assertCurrent();
    };
    const deliveryLease = { assertCurrent: verify };
    let documentGeneration = 0;
    const im = sources && createOfficialAndTeammateRuntime(sources.im, verify);
    let inputs: Parameters<typeof batchOne>[0] | undefined = sources?.batch;
    let batch: ReturnType<typeof batchOne> | undefined;
    const extraPorts: BatchTwoNative = {};
    let second: ReturnType<typeof batchTwo> | undefined;
    function mounted() {
      if (!sources?.second) return;
      return second ??= batchTwo(sources.second, extraPorts, ports, originalLease, requests, verify, life.signal, sources.im.official, grant => roles.get(grant.registration), liveDocuments);
    }
    const third = sources?.third && batchThree(sources.third, ports, originalLease, roles, verify, life.signal, extraPorts,
      requests, registration => captureTrafficWindows.get(registration));
    third?.schedule();
    let supplied = false;
    function registerOwnerPorts(owner: Owner, lease: Lease, extra: NativeSources) {
      verify();
      if (!inputs || supplied || capturedOnce || batch || second || (extra.regional && sources?.im.teammateInputs) || lease !== originalLease ||
          owner.dataOwnerId !== originalOwner.dataOwnerId || owner.ownerGeneration !== originalOwner.ownerGeneration) retired();
      extra.binding?.assertCurrent();
      lease.assertCurrent();
      const { models, account } = inputs;
      const discovery = Object.fromEntries(Object.entries(extra.discovery ?? {}).filter(([, value]) => value !== undefined));
      inputs = {
        ...inputs, icons: inputs.icons ?? extra.icons,
        iconBinding: inputs.icons ? undefined : extra.iconBinding,
        account: account && { ...account, commitSignedOut: account.commitSignedOut ?? extra.commitSignedOut },
        models: models && { ...models, discovery: { ...models.discovery, ...discovery },
          onClaudeModels: extra.onClaudeModels ?? models.onClaudeModels },
      };
      Object.assign(extraPorts, { regional: extra.regional, effects: extra.effects, recordRecycle: extra.recordRecycle,
        recordFinalization: extra.recordFinalization, restoreWorkspace: extra.restoreWorkspace, localRooms: extra.localRooms });
      binding = extra.binding;
      if (binding && originalOwner.dataOwnerId && sources?.second) {
        attachTaskCopyReceiver({
          owner: originalOwner.dataOwnerId, profile: originalLease.profile, signal: life.signal, source: sources.second, verify,
          captureWritable() {
            const generation = ports.profileHoldGeneration();
            return () => {
              if (generation !== ports.profileHoldGeneration() || ports.heldReason()) retired();
              ports.assertWritable();
              originalLease.assertCurrent();
            };
          },
          track(job) { calls.add(job); void job.finally(() => calls.delete(job)).catch(() => {}); },
        });
      }
      supplied = true;
      extra.regional?.bindStartup?.((term, input) => {
        verify();
        return (mounted() ?? retired()).startTeam(term, input);
      });
      if (extra.marketBackgroundSync && inputs.market) {
        batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
        try { batch.startMarketBackgroundSync(); } catch {}
      }
    }
    let receipts: Promise<ReturnType<typeof accountOwner>> | undefined;
    function scope(req: Request) {
      verify();
      if (getDeviceLinkInvokeContext() || req.caller !== 'local' || req.nativeHostInstance !== ports.instanceId || !req.callerDocument ||
          !req.assertCallerAuthorized || req.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          req.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      const existing = requests.get(req);
      if (existing) { existing.assertCurrent(); return existing; }
      const guest = !sources && anonymous.get(req);
      const captured = guest ? guestScope(req, guest, verify) : sources && ports.captureDocument(req, deliveryLease);
      if (!captured) return null;
      const registration = captured.registration;
      if (registration.document !== req.callerDocument || registration.owner.dataOwnerId !== originalOwner.dataOwnerId ||
          registration.owner.ownerGeneration !== originalOwner.ownerGeneration) return null;
      let doc = documents.get(registration);
      if (!doc) {
        const signal = AbortSignal.any([life.signal, registration.signal]);
        const generation = ++documentGeneration;
        doc = { owner: originalOwner, documentId: registration.document, identity: registration,
          generation, signal, assertCurrent() { signal.throwIfAborted(); verify(); } };
        documents.set(registration, doc);
        liveDocs.set(registration, { id: registration.document, generation });
        registration.signal.addEventListener('abort', () => {
          liveDocs.delete(registration);
          second?.retireDocument(registration.document);
        }, { once: true });
      }
      const hold = ports.profileHoldGeneration();
      const signal = AbortSignal.any([captured.signal, life.signal]);
      const deliver = () => { signal.throwIfAborted(); verify(); captured.assertCurrent(); };
      const write = () => {
        deliver();
        ports.assertWritable();
        if (ports.profileHoldGeneration() !== hold) retired();
        originalLease.assertCurrent();
      };
      const result = { registration, document: doc, signal, assertCurrent: deliver, assertBeforeCommit: write };
      requests.set(req, result);
      return result;
    }
    const sessionLease = { profile: originalLease.profile, assertCurrent: verify };
    const worktree = ports.git;
    const review = sources && worktree && bindGitReviewWriteSource(() => ({
      sessionControl: { profile: originalLease.profile, current: () => sessionLease },
      heldReason() { originalLease.assertCurrent(); ports.assertWritable(); return ports.heldReason(); },
      holdGeneration: ports.profileHoldGeneration, readOwner: ports.readOwnerStamp,
      isOwnerBoundaryPending: ports.isOwnerBoundaryPending, getWorktree: worktree.getWorktree,
      isTurnRunning(id) {
        const maker = ports.maker();
        if (!maker) retired();
        return worktree.isTurnRunning(id) || maker.getSession(id)?.isTurnRunning() === true;
      },
    }));
    const terminate = createAgentTerminationExecutor<Request>({ profileDir: ports.profileDir,
      admission: ports.admission, captureDocument: req => scope(req)?.assertBeforeCommit ?? null });
    function remoteScope(req: Request, origin: NonNullable<ReturnType<typeof getDeviceLinkInvokeContext>>): Wave4Scope | null {
      const peer = origin.controllerDeviceId;
      const { channel } = origin;
      if (!sources?.second || !peer || origin.sharedTask || !isDeviceHistoryChannel(channel) ||
          !req.registerReplyCheck || !req.assertCallerAuthorized || !req.onReplyFinished || req.caller !== 'local') return null;
      const ended = new AbortController();
      const signal = AbortSignal.any([life.signal, req.signal, ended.signal]);
      const authorize = () => {
        signal.throwIfAborted();
        verify();
        req.assertCallerAuthorized!();
        if (origin.controllerDeviceId !== peer || origin.sharedTask || origin.channel !== channel ||
            req.owner.dataOwnerId !== originalOwner.dataOwnerId || req.owner.ownerGeneration !== originalOwner.ownerGeneration) retired();
      };
      authorize();
      const authority = sources.second.captureDeviceAuthority(peer, 'read', authorize);
      const writer = channel === historyChannel ? authority : sources.second.captureDeviceAuthority(peer, 'write', authorize);
      if (!authority || !writer) return null;
      const check = () => { authorize(); authority.assertDeliveryCurrent(); };
      const generation = ports.profileHoldGeneration();
      const write = () => {
        check();
        if (generation !== ports.profileHoldGeneration() || getDeviceLinkInvokeContext() !== origin) retired();
        writer.check();
        ports.assertWritable();
        originalLease.assertCurrent();
      };
      req.onReplyFinished(() => ended.abort());
      req.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
      const registration = { document: peer, connection: Symbol(), owner: originalOwner, signal };
      return { signal, registration, assertCurrent: check, assertBeforeCommit: write,
        document: { owner: originalOwner, identity: origin, documentId: peer, generation, signal, assertCurrent: check } };
    }
    function capture(req: Request) {
      const origin = getDeviceLinkInvokeContext();
      const grant = origin ? remoteScope(req, origin) : scope(req);
      if (!grant) return null;
      capturedOnce = true;
      const run = async <T>(operation: () => T | Promise<T>, confirm = false, readOnly = false) => {
        const admit = readOnly ? grant.assertCurrent : grant.assertBeforeCommit;
        admit();
        const result = Promise.resolve().then(() => { admit(); return operation(); });
        calls.add(result);
        try {
          const value = await result;
          const receipt = confirm && signedOut.committed.get(req);
          if (receipt) receipt();
          else grant.assertCurrent();
          return value;
        } finally { calls.delete(result); }
      };
      const serviceReceipt = (current: () => boolean) => {
        const deliver = () => { grant.assertCurrent(); if (!current()) retired(); };
        req.registerReplyCheck!(() => { try { deliver(); return true; } catch { return false; } });
        return deliver;
      };
      const worker = (name: 'archive' | 'acknowledgeDone', payload: unknown) => {
        if (origin || !sources) retired();
        const orca = ports.orca(), maker = ports.maker();
        if (!orca || !maker || orca.workerRolesOwnerId !== originalOwner.dataOwnerId) retired();
        const deliver = serviceReceipt(() => ports.orca() === orca && ports.maker() === maker);
        const write = () => { grant.assertBeforeCommit(); deliver(); };
        return run(async () => {
          const result = await createOrcaWorkerLifecycleCommands(orca.workerLifecyclePorts(write, deliver))[name](payload);
          deliver();
          return result;
        });
      };
      const local = () => { if (origin || captureTrafficWindows.has(grant.registration)) retired(); return grant; };
      const denyCapture = () => { if (captureTrafficWindows.has(grant.registration)) retired(); };
      return {
        scope: grant,
        rotate: () => run(() => { denyCapture(); return !origin && sources ? sources.rotate({ signal: grant.signal, assertBeforeCommit: grant.assertBeforeCommit }) : retired(); }),
        git: (channel: GitReviewSourceWrite, payload: unknown) => run(async () => {
          denyCapture();
          if (origin || !review || !worktree || !Object.hasOwn(review.handlers, channel)) retired();
          const original = worktree.getWorktree(), maker = ports.maker();
          if (!maker || !original) retired();
          const deliver = serviceReceipt(() => ports.maker() === maker && worktree.getWorktree() === original);
          const result = await review.handlers[channel]([payload], { ...req, signal: grant.signal, assertCallerAuthorized: deliver });
          deliver();
          return result;
        }),
        terminate: (payload: unknown) => run(() => { denyCapture(); return !origin && sources ? terminate(req, payload, grant.signal) : retired(); }),
        acknowledgeDone: (payload: unknown) => { denyCapture(); return worker('acknowledgeDone', payload); },
        archive: (payload: unknown) => { denyCapture(); return worker('archive', payload); },
        official: () => im?.official(local()) ?? null,
        teammate: () => extraPorts.regional ? mounted()?.teammateView(local()) ?? null : im?.teammate(local()) ?? null,
        captureMedia() {
          grant.assertCurrent();
          if (origin || captureTrafficWindows.has(grant.registration) || !sources || !media) return null;
          media.enrollDocument(grant.document);
          return media.capture(req);
        },
        operation(area: ExternalArea, name: string) {
          grant.assertCurrent();
          if (captureTrafficWindows.has(grant.registration) && (area !== 'deviceOps' || !isDeviceTrafficChannel(name))) {
            return null;
          }
          if (!sources) {
            const open = ports.signedOut;
            if (!open || area !== 'accountMarket' || !isReceipt(name)) return null;
            return () => run(async () => {
              receipts ??= open().then(input => {
                verify();
                return accountOwner(input, ports, requests, signedOut, originalLease);
              }).catch(error => { receipts = undefined; throw error; });
              const account = await receipts;
              grant.assertBeforeCommit();
              return account.invoke(name, [], req);
            });
          }
          if (origin && (origin.channel !== name || !isDeviceHistoryChannel(name) || DEVICE_HISTORY_AREAS[name] !== area)) return null;
          const operation = (!origin && third?.bind(area, name, req, grant)) || mounted()?.bind(area, name, req, grant, !!origin);
          if (operation) return (payload: unknown) => run(() => operation(payload), false, isCloudChatReadOnly(area, name, payload));
          if (origin) return null;
          if (inputs) {
            batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
            const invoke = batch(area, name, req, grant);
            if (invoke) return (payload: unknown) => run(
              () => invoke(payload),
              area === 'accountMarket' && name === confirmDeletion,
              isBatchOneReadOnly(area, name, payload),
            );
          }
          const factory = sources.extensions?.[area];
          const op = factory?.(name, req, grant);
          return op && ((payload: unknown) => run(() => {
            if (sources.extensions?.[area] !== factory) retired();
            return op(payload);
          }));
        },
      };
    }
    return {
      capture,
      registerOwnerPorts,
      importedImBot: (check: () => void) => (mounted() ?? retired()).importedImBot(check),
      teammateCleanup: () => mounted()?.teammateCleanup() ?? null,
      publication: () => (third ? third.publication : null),
      contribution: () => (third ? third.contribution : null),
      reconcileMarketRemovals(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['reconcileServerRemovals']>[0]) {
        verify();
        if (!inputs?.market) retired();
        batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
        return batch.reconcileMarketRemovals(options);
      },
      startMarketBackgroundSync(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['startBackgroundSync']>[0]) {
        verify();
        if (!inputs?.market) return;
        batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
        batch.startMarketBackgroundSync(options);
      },
      onMarketWriteAuthorityResumed() {
        if (!inputs?.market || !batch) return Promise.resolve(null);
        return batch.onMarketWriteAuthorityResumed();
      },
      setupMarketLifecycle(runtime: unknown) {
        verify();
        if (!inputs?.market) return null;
        batch ??= batchOne(inputs, ports, originalLease, requests, signedOut, roles, verify, life.signal);
        return batch.setupMarketLifecycle(runtime);
      },
      pendingMarketIdleUpgradeCount() {
        if (!inputs?.market || !batch) return 0;
        return batch.pendingMarketIdleUpgradeCount();
      },
      runMarketIdleUpgradeCheck() {
        if (!inputs?.market || !batch) return Promise.resolve();
        return batch.runMarketIdleUpgradeCheck();
      },
      notifyMarketIdleGlobalBusyActivity() {
        if (!inputs?.market || !batch) return;
        batch.notifyMarketIdleGlobalBusyActivity();
      },
      notifyMarketIdleSystemResume() {
        if (!inputs?.market || !batch) return;
        batch.notifyMarketIdleSystemResume();
      },
      notifyMarketIdleScreenLocked() {
        if (!inputs?.market || !batch) return;
        batch.notifyMarketIdleScreenLocked();
      },
      recordMarketSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined) {
        if (!inputs?.market || !batch) return;
        batch.recordMarketSystemIdleSample(sample);
      },
      readArchiveProtection() {
        return mounted()?.readArchiveProtection() ?? null;
      },
      async close() {
        life.abort();
        await closeWave4OwnerSlots({ binding, review, im, second, third }, calls, async () => {
          try { await batch?.close(); } finally { (await receipts?.catch(() => undefined))?.close(); }
        });
      },
    };
  }
  function retire() {
    ++next;
    anonymous = new WeakMap();
    roles = new WeakMap();
    windows = new Map();
    captureTrafficWindows = new WeakMap();
    captureDocuments = new Map();
    const prior = active;
    active = undefined;
    if (prior) {
      const closing = prior.close();
      draining = closing;
      const clear = () => { if (draining === closing) draining = undefined; };
      void closing.then(clear, clear);
    }
    return draining ?? Promise.resolve();
  }
  function registerCaptureTrafficWindow(registration: DocumentRegistration, endorsement: HostCaptureTrafficEndorsement) {
    const owner = ports.readOwnerStamp();
    if (!active || !owner.dataOwnerId || owner.dataOwnerId !== registration.owner.dataOwnerId ||
        owner.ownerGeneration !== registration.owner.ownerGeneration || !registration.connection ||
        registration.signal.aborted || roles.has(registration) || windows.has(registration.document) ||
        captureTrafficWindows.has(registration) || captureDocuments.has(registration.document)) retired();
    if (!isCaptureTrafficWindowRole(endorsement.windowRole)) retired();
    const streams = validateCaptureTrafficStreams(endorsement.windowRole, endorsement.streams);
    if (!streams || !Number.isSafeInteger(endorsement.connectionGeneration) || endorsement.connectionGeneration < 1 ||
        typeof endorsement.windowKey !== 'string' || !endorsement.windowKey ||
        typeof endorsement.isRetiring !== 'function') retired();
    const generation = captureDocuments;
    generation.set(registration.document, registration);
    registration.signal.addEventListener('abort', () => {
      if (generation.get(registration.document) === registration) generation.delete(registration.document);
    }, { once: true });
    captureTrafficWindows.set(registration, Object.freeze({
      role: endorsement.windowRole,
      connectionGeneration: endorsement.connectionGeneration,
      streams,
      windowKey: endorsement.windowKey,
      isRetiring: endorsement.isRetiring,
      wasStreamDisconnectOnly: endorsement.wasStreamDisconnectOnly,
      assertActive: endorsement.assertActive,
    }));
  }
  const bindConfirmations = (host: Confirmations) => confirmationDocuments(host, signedOut);
  captureTrafficRegistrars.set(bindConfirmations, registerCaptureTrafficWindow);
  return adoptContributionOwners({
    bindConfirmations,
    async beginStartup() {
      const closing = retire();
      const epoch = next;
      await closing;
      return (sources: Wave4OwnerSources) => {
        if (epoch !== next || active) return;
        const lease = ports.admission();
        if (!lease) return;
        if (lease.profile !== realpathSync.native(ports.profileDir)) retired();
        const owner = ports.readOwnerStamp();
        if (!owner.dataOwnerId) return;
        active = attach(sources, epoch, lease, { ...owner });
      };
    },
    registerOwnerPorts(owner: Owner, lease: Lease, extra: NativeSources) {
      if (!active) retired();
      const registered = active;
      registered.registerOwnerPorts(owner, lease, extra);
      return () => active === registered ? retire() : draining ?? Promise.resolve();
    },
    registerSessionWindow(registration: DocumentRegistration, binding: WindowBinding) {
      const owner = ports.readOwnerStamp();
      if (!active || !owner.dataOwnerId || owner.dataOwnerId !== registration.owner.dataOwnerId ||
          owner.ownerGeneration !== registration.owner.ownerGeneration || !registration.connection ||
          registration.signal.aborted || roles.has(registration) || windows.has(registration.document) ||
          captureTrafficWindows.has(registration) || captureDocuments.has(registration.document)) retired();
      const generation = windows;
      generation.set(registration.document, registration);
      registration.signal.addEventListener('abort', () => {
        if (generation.get(registration.document) === registration) generation.delete(registration.document);
      }, { once: true });
      roles.set(registration, Object.freeze({ ...binding }));
    },
    bindSignedOutRequest(req: Request, registration: DocumentRegistration) {
      const owner = ports.readOwnerStamp();
      if (!ports.signedOut || owner.dataOwnerId !== null || registration.owner.dataOwnerId !== null ||
          owner.ownerGeneration !== registration.owner.ownerGeneration || req.owner.ownerGeneration !== owner.ownerGeneration ||
          req.owner.dataOwnerId !== null || req.caller !== 'local' || req.nativeHostInstance !== ports.instanceId ||
          typeof registration.connection !== 'symbol' || registration.signal.aborted || !registration.document || req.signal.aborted ||
          req.callerDocument !== registration.document || anonymous.has(req) || draining || ports.isOwnerBoundaryPending()) retired();
      const lease = ports.admission();
      if (!lease || lease.profile !== realpathSync.native(ports.profileDir)) retired();
      anonymous.set(req, registration);
      active ??= attach(null, ++next, lease, { ...owner });
    },
    capture(req: Request) { return active?.capture(req) ?? null; },
    importedImBot(check: () => void) { return (active ?? retired()).importedImBot(check); },
    teammateCleanup() { return active?.teammateCleanup() ?? null; },
    reconcileMarketRemovals(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['reconcileServerRemovals']>[0]) {
      if (!active) retired();
      return active.reconcileMarketRemovals(options);
    },
    startMarketBackgroundSync(options?: Parameters<ReturnType<typeof createHostMarketServiceOwner>['startBackgroundSync']>[0]) {
      active?.startMarketBackgroundSync(options);
    },
    onMarketWriteAuthorityResumed() {
      return active?.onMarketWriteAuthorityResumed() ?? Promise.resolve(null);
    },
    setupMarketLifecycle(runtime: unknown) {
      return active?.setupMarketLifecycle(runtime) ?? null;
    },
    pendingMarketIdleUpgradeCount() {
      return active?.pendingMarketIdleUpgradeCount() ?? 0;
    },
    runMarketIdleUpgradeCheck() {
      return active?.runMarketIdleUpgradeCheck() ?? Promise.resolve();
    },
    notifyMarketIdleGlobalBusyActivity() {
      active?.notifyMarketIdleGlobalBusyActivity();
    },
    notifyMarketIdleSystemResume() {
      active?.notifyMarketIdleSystemResume();
    },
    notifyMarketIdleScreenLocked() {
      active?.notifyMarketIdleScreenLocked();
    },
    recordMarketSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined) {
      active?.recordMarketSystemIdleSample(sample);
    },
    devicePublication() { return active?.publication() ?? null; },
    sessionContribution() { return active?.contribution() ?? null; },
    readArchiveProtection() { return active?.readArchiveProtection() ?? null; },
    registerMedia(profile: string, original: Media) {
      if (profile !== ports.profileDir || (media && original !== media)) retired();
      media = original;
    },
    retire,
  });
}
