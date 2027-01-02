import fs from 'node:fs';
import { inArray } from 'drizzle-orm';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import type { GatewayMediaServices } from '../../agent/wave4/modelServicesCore.js';
import { parseClientEndpointManifest } from '@cindy/maker-shared/client-endpoints';
import { isModelSelectableForNewRoute } from '@cindy/model-providers';
import { SESSION_IMPORT_PROGRESS_CHANNEL } from '../../../../desktop/src/shared/sessionImport.js';
import { activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { requireAppCapability } from '../../../../desktop/src/main/appCapabilities.js';
import { getSelectedNewMakerRoute } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { isReservedConnectionPluginSlug } from '../../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import {
  getRemoteArchiveProtection,
  onRemoteArchiveProtectionRelaxed,
} from '../../../../desktop/src/main/device-link/subscriptions.js';
import { getHostProtectedComposerDraftSessionKeysSync } from '../../agent/composer-drafts.js';
import { resolveClaudeProjectsRoot } from '../../../../desktop/src/main/session-import/sources/claude.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { createChatInviteShares } from '../../../../desktop/src/main/maker-ipc/chatInviteSharesCore.js';
import { createSqliteChatHistoryStore } from '../../../../desktop/src/main/maker-ipc/chatHistoryStore.js';
import {
  attachmentPlaceholder, chatAttachmentName, chatGroupCapabilities, chatId, createChatGroupProjection,
  groupAssistantId, readChatActors, readChatMe, type ChatRequest,
} from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { readTeammateProjectMode } from '../../../../desktop/src/main/maker-ipc/botWorkspaceRuntime.js';
import { groupBotModelRoute, groupBotModelRouteOverrideOf } from '../../../../desktop/src/shared/groupBotSettings.js';
import { ownTeammateProjectPrimaryModel, readOwnTeammateProject } from '../../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { resolveTeammateScheduleModel } from '../../../../desktop/src/main/scheduler-host/teammateScheduleModel.js';
import { createHostGroupChatRequest } from '../../agent/group-chat-request.js';
import { createHostSessionMovePorts } from '../../agent/session-move.js';
import type { hostRuntimeLayout } from '../../runtime-layout.mjs';
import path from 'node:path';
import { HOOK_CONTROL_EVENT } from '../../../../desktop/src/shared/hookControlIpc.js';
import { companionHomes, inactiveCompanionCopyIds, isCompanionShadowed } from '../../../../desktop/src/main/companion-cloud/homes.js';
import { getSessionRowSnapshot } from '../../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getSessionProvider } from '../../../../desktop/src/main/maker-host/session-provider-store.js';
import type { ImServices } from './im.js';
import type { HostAuxiliaryModels } from '../../agent/auxiliary-models.js';
import { homedir, tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { loadCatalogWithSource } from '@cindy/model-providers';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { resolveHelperSurface } from '../../../../desktop/src/main/mcp-integrations/helperSurface.js';
import { isClaudeSubscriptionProviderId } from '../../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { getActiveCatalog, getActiveCatalogRevision, setActiveCatalog, setDiscoveredCodexModels } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { prepareStandaloneCodexRediscovery } from '../../agent/wave4/standaloneCodexRediscovery.js';
import { mapCodexAppServerModelsToCatalog } from '../../../../desktop/src/main/maker-host/codexModelMapping.js';
import { readHostDeviceName } from '../../platform/machine-status.js';
import { hostAuthFetch } from '../../auth-fetch.mjs';
import { hostOutbound } from '../../outbound.mjs';
import { createHostSharedTaskNetworkPorts } from '../../agent/wave4/sharedTaskSelectionCore.js';
import { readSharedTaskQueueItem } from '../../agent/sharedTaskInputCore.js';
import { taskArrival } from '../../agent/wave4/taskArrivalCore.js';
import { taskTurns } from '../../agent/wave4/taskWaitingCore.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { hostPackageRegion } from '../../auth/region-policy.js';
import { readProfileSettings, resetAppearanceSettingsFields, updateAppearanceSettingsAtomic } from '../../profile-settings.mjs';
import { getHostThemeWallpaperUrls, setHostThemeAppearanceProjection } from '../../../../desktop/src/main/attachedAppearanceCore.js';
import { captureHostTaskWriteAdmission } from '../../agent/provisional-session-commit.js';
import { wireRemoteSsh } from './remote-ssh.js';
import { canScheduleWorkspaceMaintenance } from './workspace-maintenance.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import type { BotReadStateChanged } from '../../../../desktop/src/shared/botReadStateStorage.js';
import { MakerMemoryManager, type McpProvider } from '@cindy/maker-core';
import { getOrCreateHostDeviceId } from '../../auth/device-identity.mjs';
import type { BotProfileUpdateCorePorts, HostCustomMcpCatalogPort } from '../../agent/wave4/botProfileUpdateCore.js';
import { setPluginTransferRoutes } from './plugins.js';
import { PLUGIN_PUBLISHER_PROGRESS_CHANNEL } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { parseAnswerPluginCall } from '../../../../desktop/src/main/mcp-apps/answerPluginCall.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { createCredentialStore } from '../../credentials/store.mjs';
import type { createHostDeviceLink } from '../../device-link.js';
import type { createHostPluginGateway } from '../../plugins/gateway.js';
import { createMediaTransfer, DirectMediaRouteState, type MediaTransferPorts } from '../../../../desktop/src/main/device-link/mediaTransfer.js';
import { hostBlobStore, hostMediaIngest } from '../../media-store.js';
import { createHostRemoteAvatarTransport } from '../../agent/wave4/companionAvatarCore.js';
import { createDbMaintenanceSources, type DbMaintenanceSourceDeps } from '../../agent/wave4/maintenanceDbSourcesCore.js';
import type { BatchOnePorts, BatchTwoPorts, BatchThreePorts, createWave4RuntimeOwners } from '../../agent/wave4/runtimeOwners.js';
import { hostWindowKey } from '../wave4-contribution-live.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { createMaintenanceServices } from '../maintenance-services.js';
import { taskBindingOwners, type TaskBindingSources } from '../task-bindings.js';
import type { HostPluginWindowPrompts } from '../../agent/wave4/pluginConfirmationsCore.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import type { createHostModelAccess } from '../../agent/model-access.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { RequestDocumentScope } from '../request-document.js';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { createLogger } from '../../../../desktop/src/main/logger.js';
import type { User as AccountUser } from '../../../../desktop/src/shared/authUser.js';
import { createMainI18n } from '../../../../desktop/src/main/i18n.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createInputQueue } from '../../agent/input-queue.mjs';
import type { createOwnerBoundaryStop } from '../../agent/owner-boundary.ts';
import type { createHostWriteAdmission, createProfileHoldNotifier } from '../../agent/profile-hold.js';
import type { createProviderCatalog } from '../../agent/providers.mjs';
import type { createHostAgentGraph } from '../../agent/runtime.js';
import type { SessionControlAdmission } from '../../agent/session-control-admission.js';
import type { createEventHub } from '../../events.mjs';
import type { createHostMessageStore } from '../../message-store.js';
import type { createHostServerApi } from '../../server-api.js';
import type { createHostSshRuntime } from '../../ssh/runtime.js';
import type { HostAssemblySources } from '../context.js';
import { createSetupHostExecution, hostSetupExecutionSources } from '../setup-host-execution.js';
import { assertNoSshSessionReferences, releasedSshLaunchFence } from '../ssh-local-references.js';
import { hostSetupTransfer, type SetupTransferServices } from '../setup-transfer.js';
import { hostSetupOwnerSettingsGroups } from '../setup-settings-groups.js';
import type { MakerMemorySettingsDeps } from '../../ipc-bindings/maker-memory-settings.js';
import { hostScheduleGap, hostScheduleGapMessage } from '../../agent/hostScheduleGapCore.js';


type LivePorts = ReturnType<typeof createLiveRuntimePorts>['ports'];
export interface SharedWiringServices extends LivePorts {
  readonly setupBrowser: import('../../agent/wave4/setupBrowserSettingsCore.js').SetupBrowser | null;
  captureWave4: ReturnType<typeof createWave4RuntimeOwners>['capture'];
  registerWave4OwnerPorts?: ReturnType<typeof createWave4RuntimeOwners>['registerOwnerPorts'];
  registerWave4Window?: ReturnType<typeof createWave4RuntimeOwners>['registerSessionWindow'];
  bindWave4SignedOutRequest?: ReturnType<typeof createWave4RuntimeOwners>['bindSignedOutRequest'];
  registerWave4Media: ReturnType<typeof createWave4RuntimeOwners>['registerMedia'];
  captureOfficialIm(): ReturnType<Awaited<ReturnType<typeof import('../../telegram-runtime.js').createHostTelegramRuntime>>['captureOfficialConnection']>;
  readonly pluginSkillProjection: import('../../../../desktop/src/main/scheduler-host/hookCommandCore.js').PluginSkillProjectionRemapTarget | undefined;
  readonly captureMaintenance: ReturnType<typeof createMaintenanceServices>['capture'];
  captureDocument(context: HostIpcHandlerContext): RequestDocumentScope | null;
  readonly targetedConfirmations: Pick<
    ReturnType<typeof createHostConfirmations>,
    'confirmDocument' | 'installDocument' | 'installDocumentOutcome' | 'captureDocument' | 'sendPromptToDocument' | 'documentConnectionId' | 'documentWindowRole' | 'selectPromptDocument' | 'selectMainPromptDocument' | 'sendToDocument'
    | 'sendPluginUiToDocument' | 'acceptsPluginUi'
  > & Partial<Pick<ReturnType<typeof createHostConfirmations>, 'assertEndorsed' | 'canSendToDocument' | 'captureDocuments' | 'captureWindowSet'>> | null;
  readonly maintenanceBridge?: import('../../agent/wave4/hostMaintenanceBootstrapCore.js').HostMaintenanceBridge;
  readonly ownerConfirmations?: Pick<
    ReturnType<typeof createHostConfirmations>,
    'captureDocument' | 'sendToDocument'
  > & Partial<Pick<ReturnType<typeof createHostConfirmations>, 'canSendToDocument'>> | null;
  readonly requireRegionalHandover?: () => boolean;
  readonly databaseMaintenanceSupervision?: import('./database-maintenance.js').DatabaseMaintenanceSupervision;
  readonly pluginWindowPrompts?: HostPluginWindowPrompts | null;
  readonly modelAccessSync: Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'> | null;
  readonly gatewayMedia?: GatewayMediaServices;
  readonly resolveFallbackDeviceId?: () => string;
  readonly account: { authenticated: boolean; realm: string | null };
  readonly accountUser: AccountUser | null;
  readonly admission: AdmissionLease | null;
  readonly agentGraph: ReturnType<typeof createHostAgentGraph> | null;
  readonly currentGateway: NonNullable<HostAssemblySources['learn']>['readGateway'];
  readonly documentScope: { readonly signal: AbortSignal; assertCurrent(): void } | null;
  readonly eventHub: ReturnType<typeof createEventHub>;
  readonly hostLog: ReturnType<typeof createLogger>;
  readonly hostSsh: ReturnType<typeof createHostSshRuntime> | null;
  readonly broadcastMcpChanged?: (owner: import('@cindy/maker-shared/host-ipc-registry').HostIpcOwnerStamp) => void;
  readonly refreshMcpHarnesses?: (owner: import('@cindy/maker-shared/host-ipc-registry').HostIpcOwnerStamp) => Promise<void>;
  readonly setupPluginLifecycle?: (runtime: unknown) => import('../../agent/wave4/marketInstallRuntimeCore.js').SetupMarketLifecycle | null;
  readonly hostWriteRefusal: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly inputQueue: ReturnType<typeof createInputQueue>;
  readonly insertSessionMessage: ReturnType<typeof createHostMessageStore>;
  readonly listProviders: ReturnType<typeof createProviderCatalog>;
  readonly ownerBoundary: ReturnType<typeof createOwnerBoundaryStop>;
  readonly profileDir: string;
  readonly profileHolds: ReturnType<typeof createProfileHoldNotifier>;
  readonly readSessionOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly runtime: HostAssemblySources['runtime'] & { readonly state: string };
  readonly serverApi: ReturnType<typeof createHostServerApi>;
  readonly skillhubMarketFetch?: (ctx: { signal: AbortSignal }) => import('../../../../desktop/src/main/skillhub/marketService.js').SkillhubMarketFetcher;
  readonly sessionControlAdmission: SessionControlAdmission | undefined;
  readonly taskWriteAdmission: HostAssemblySources['localDbAdmission'];
  readonly hostMemorySettings?: MakerMemorySettingsDeps['memorySettings'];
}

type SessionLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { assertDeliveryCurrent?(): void };

export function createSessionControlAdmission(
  lease: Pick<AdmissionLease, 'profile' | 'assertCurrent'> & { assertDeliveryCurrent?(): void } | null | undefined,
  readOwner: () => HostIpcOwnerStamp | null,
  onInvalidated: (listener: () => void) => () => void,
): (SessionControlAdmission & { dispose(): void }) | undefined {
  if (!lease) return undefined;
  let epoch: { readonly key: string; readonly lease: SessionLease } | null = null;
  let closed = false;
  const ownerKey = () => {
    const owner = readOwner();
    return owner?.dataOwnerId ? `${owner.ownerGeneration}\u0000${owner.dataOwnerId}` : null;
  };
  const stopListening = onInvalidated(() => { epoch = null; });
  return {
    profile: lease.profile,
    dispose() {
      closed = true;
      epoch = null;
      stopListening();
    },
    current() {
      const key = closed ? null : ownerKey();
      if (key === null) return epoch = null;
      if (epoch?.key === key) return epoch.lease;
      const checkOwner = () => {
        if (epoch?.lease !== issued || ownerKey() !== key) {
          if (epoch?.lease === issued) epoch = null;
          throwIpcError('PRECONDITION_FAILED', 'Session writer lease retired');
        }
      };
      const issued: SessionLease = {
        profile: lease.profile,
        assertCurrent() {
          checkOwner();
          lease.assertCurrent();
        },
        assertDeliveryCurrent() {
          checkOwner();
          if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else lease.assertCurrent();
        },
      };
      epoch = { key, lease: issued };
      return issued;
    },
  };
}

export function createModelOperationScope() {
  const operation = new AsyncLocalStorage<() => void>();
  return {
    current: () => operation.getStore(),
    run<T>(check: () => void, task: () => T) { return operation.run(check, task); },
    capture(sync: Pick<ReturnType<typeof createHostModelAccess>['sync'], 'rotate'>, check: () => void, deliver: () => void = check) {
      return { async rotate() {
        check();
        const result = await operation.run(check, () => sync.rotate());
        deliver();
        return result;
      } };
    },
  };
}

type Check = () => void;
type Credentials = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'encrypt' | 'decrypt' | 'read' | 'write' | 'remove'>;
type KeyGrant = { key: string; authorize(key: string, operation: 'read' | 'write' | 'remove'): void };
type Gateway = Pick<ReturnType<typeof createHostPluginGateway>, 'answerPluginCall'>;
type DeviceLink = ReturnType<typeof createHostDeviceLink>;
type Link = Pick<DeviceLink, 'captureOrcaCatalogAuthority'> & {
  captureLocalSshAccess?: DeviceLink['captureLocalSshAccess'];
  captureRemoteAgentAccess(...args: Parameters<DeviceLink['captureRemoteAgentAccess']>): Check & { assertDeliveryCurrent?: Check };
} & Partial<Pick<DeviceLink,
  'sshController' | 'sshDeviceControlDisabled' | 'invokeRemoteWorker' | 'onRemoteLinkClosed' |
  'canAuthorize' | 'getRemoteLinkCloseEpoch' | 'invokeRemoteAgent' | 'listAccountDevices' | 'invokeGuardedProviderCatalog'>>;
type Memory = Pick<MakerMemoryManager, 'getStore' | 'resetAll'>;
type Store = NonNullable<Awaited<ReturnType<Memory['getStore']>>>;
type RuntimeBinding = { credentials: Credentials; current(): boolean; accountSnapshot?(): {
  owner: string; generation: number; realm: string; passportId?: string | null;
  savedAccounts: ReturnType<typeof import('../../../../desktop/src/main/authAccountVaultCore.js').listSavedAccountsFromVault>;
} };

export function createLiveRuntimePorts(source: {
  lease(): { assertCurrent(): void; assertDeliveryCurrent(): void } | null;
  holdGeneration(): number; assertWritable(): void;
  device(): Link | null; memory(): Memory | null; gateway(): Gateway | null;
  pluginRevision(plugin: string, namespace?: string): string | null;
  protection(): ((id: string) => boolean) | null;
}) {
  let binding: RuntimeBinding | null = null;
  let generation = 0;
  function retire() { binding = null; generation++; }
  function beginStartup() {
    retire();
    const epoch = generation;
    return (ready: RuntimeBinding) => {
      if (epoch === generation) binding = ready;
    };
  }
  function capture<T>(read: () => T | null, authorize: Check, requireWritable = true) {
    const ready = binding;
    const epoch = generation;
    const lease = source.lease();
    if (!ready || !lease) return null;
    const instance = read();
    if (!instance) return null;
    const hold = source.holdGeneration();
    const deliver = () => {
      if (generation !== epoch || ready !== binding || !ready.current() || lease !== source.lease() || read() !== instance)
        throwIpcError('PRECONDITION_FAILED', 'Host service retired');
      lease.assertDeliveryCurrent();
      authorize();
    };
    const check = () => {
      deliver();
      if (source.holdGeneration() !== hold) throwIpcError('PRECONDITION_FAILED', 'Profile writer changed');
      if (requireWritable) {
        lease.assertCurrent();
        source.assertWritable();
      }
    };
    try { check(); } catch { return null; }
    return { instance, deliver, check, sameHold: () => source.holdGeneration() === hold };
  }
  function captureOwnerCredentials(grant: 'codec', authorize: Check): Pick<Credentials, 'encrypt' | 'decrypt'> | null;
  function captureOwnerCredentials(grant: KeyGrant & { access: 'read' }, authorize: Check): { read(): string | null } | null;
  function captureOwnerCredentials(grant: KeyGrant & { access: 'write' }, authorize: Check): {
    read(): string | null; write(value: string): void; remove(): void;
  } | null;
  function captureOwnerCredentials(grant: 'codec' | (KeyGrant & { access: 'read' | 'write' }), authorize: Check) {
    const c = capture(() => binding?.credentials ?? null, authorize);
    if (!c) return null;
    if (grant === 'codec') {
      const apply = (method: 'encrypt' | 'decrypt', value: string) => {
        c.deliver();
        const result = c.instance[method](value);
        c.deliver();
        return result;
      };
      return { encrypt: (v: string) => apply('encrypt', v), decrypt: (v: string) => apply('decrypt', v) };
    }
    const { key, authorize: allow } = grant;
    const read = () => {
      c.deliver(); allow(key, 'read');
      const value = c.instance.read(key);
      c.deliver(); allow(key, 'read');
      return value;
    };
    if (grant.access === 'read') return { read };
    return {
      read,
      write(value: string) {
        const admit = () => { c.check(); allow(key, 'write'); };
        admit(); c.instance.write(key, value, admit); c.deliver(); allow(key, 'write');
      },
      remove() {
        const admit = () => { c.check(); allow(key, 'remove'); };
        admit(); c.instance.remove(key, admit); c.deliver(); allow(key, 'remove');
      },
    };
  }
  function captureOwnerDecrypt(authorize: Check): Pick<Credentials, 'decrypt'> | null {
    const c = capture(() => binding?.credentials ?? null, authorize, false);
    if (!c) return null;
    return {
      decrypt(value: string) {
        c.check();
        const result = c.instance.decrypt(value);
        c.check();
        return result;
      },
    };
  }
  const captureLocalSshAccess: DeviceLink['captureLocalSshAccess'] = (request, scope, authority) => {
    const link = capture(source.device, scope.assertCurrent);
    if (!link?.instance.captureLocalSshAccess) return null;
    return link.instance.captureLocalSshAccess(request, {
      ...scope, assertCurrent: link.deliver,
      assertBeforeCommit() { link.check(); scope.assertBeforeCommit(); },
    }, authority);
  };
  return { retire, beginStartup, ports: {
    captureLocalSshAccess,
    captureSshController() {
      const captured = capture(source.device, () => {});
      if (!captured) return null;
      const { sshController, sshDeviceControlDisabled, invokeRemoteWorker, onRemoteLinkClosed } = captured.instance;
      if (!sshController || !sshDeviceControlDisabled || !invokeRemoteWorker || !onRemoteLinkClosed) return null;
      return { link: sshController, current: captured.deliver, sshDeviceControlDisabled, invokeRemoteWorker, onRemoteLinkClosed };
    },
    captureOwnerCredentials,
    captureOwnerDecrypt,
    captureAccountSnapshot(authorize: Check) {
      const c = capture(() => binding?.accountSnapshot ?? null, authorize);
      return c && (() => { c.deliver(); const snapshot = c.instance(); c.deliver(); return snapshot; });
    },
    captureDeviceAuthority(peer: string, access: 'read' | 'write', authorize: Check) {
      const origin = getDeviceLinkInvokeContext();
      if (access === 'write' && (!origin || origin.controllerDeviceId !== peer || origin.sharedTask)) return null;
      const c = capture(source.device, authorize);
      if (!c) return null;
      const catalog = c.instance.captureOrcaCatalogAuthority()(peer);
      if (!catalog?.()) return null;
      const guard = c.instance.captureRemoteAgentAccess(peer, access === 'read');
      const checkConnection = () => {
        if (!catalog() || (access === 'write' && origin !== getDeviceLinkInvokeContext()))
          throwIpcError('PERMISSION_DENIED', 'Original device connection retired');
      };
      const check = () => {
        c.check();
        checkConnection();
        guard();
      };
      const assertDeliveryCurrent = () => {
        c.deliver();
        checkConnection();
        if (typeof guard.assertDeliveryCurrent !== 'function') return check();
        guard.assertDeliveryCurrent();
      };
      check();
      return { check, assertDeliveryCurrent, catalogCurrent() { try { check(); return true; } catch { return false; } } };
    },
    captureMakerMemory(directory: string, authorize: (operation: 'read' | 'update' | 'reset', path?: string, opening?: boolean) => void) {
      const c = capture(source.memory, () => {});
      if (!c) return null;
      const guard = (operation: 'read' | 'update' | 'reset') => (path?: string, opening?: boolean) => {
        c.check();
        authorize(operation, path, opening);
        c.check();
      };
      const store = () => c.instance.getStore(directory, { skipDisabledCheck: true, createIfMissing: false });
      return {
        async read(filename: string) {
          const original = await MakerMemoryManager.withRequestAdmission(guard('read'), store);
          const deliverRead = (path?: string) => { c.deliver(); authorize('read', path); };
          const result = original && await MakerMemoryManager.withRequestAdmission(deliverRead, () => original.read(filename));
          c.deliver(); authorize('read'); return result;
        },
        async update(filename: string, revision: string, changes: Parameters<Store['update']>[2]) {
          const result = await MakerMemoryManager.withRequestAdmission(guard('update'), async () => {
            const original = await store();
            if (!original) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory store unavailable');
            guard('update')();
            return original.update(filename, revision, changes, () => {
              if (!c.sameHold()) { c.deliver(); authorize('update'); return false; }
              guard('update')();
              return true;
            });
          });
          c.deliver(); authorize('update'); return result;
        },
        async resetAll() {
          const admit = guard('reset');
          admit();
          const result = await c.instance.resetAll(admit);
          c.deliver(); authorize('reset'); return result;
        },
      };
    },
    capturePluginAnswer(caller: string, session: string, request: unknown, authorize: NonNullable<Parameters<Gateway['answerPluginCall']>[3]>) {
      const c = capture(source.gateway, () => {});
      if (!c) return null;
      try { authorize(); } catch { return null; }
      const input = parseAnswerPluginCall(request);
      if (!input) return null;
      const original = structuredClone(input);
      const revision = source.pluginRevision(original.plugin, original.namespace);
      if (!revision) return null;
      const assertRevision = () => {
        if (source.pluginRevision(original.plugin, original.namespace) !== revision)
          throwIpcError('PRECONDITION_FAILED', 'Plugin approval changed');
      };
      const check = (confirmed?: Parameters<typeof authorize>[0]) => {
        c.check(); assertRevision(); authorize(confirmed);
      };
      const receipt = authorize.receipt;
      type Origin = NonNullable<typeof receipt>['taskOrigin'];
      let origin: Origin;
      let originResolved = false;
      const scoped = Object.assign(check, { receipt: receipt && {
        get taskOrigin(): Origin {
          if (originResolved) return origin;
          originResolved = true;
          const value = receipt.taskOrigin;
          origin = value && { ...value, check };
          return origin;
        },
        get committed() { return receipt.committed; },
        set committed(value: boolean) { receipt.committed = value; },
        assertTarget: (instance: string, revision: string) => { check(); receipt.assertTarget(instance, revision); },
        ...(receipt.assertDeliveryCurrent && { assertDeliveryCurrent(confirmed?: Parameters<typeof authorize>[0]) {
          c.deliver(); assertRevision(); receipt.assertDeliveryCurrent!(confirmed);
        } }),
      } });
      return () => { check(); return c.instance.answerPluginCall(caller, session, original, scoped); };
    },
    readPluginInteractionSources() {
      return { device: source.device(), gateway: source.gateway() };
    },
    captureWorktreeProtection() {
      const c = capture(source.protection, () => {});
      return c && ((id: string) => {
        try { c.check(); return c.instance(id) !== false; } catch { return true; }
      });
    },
  } };
}

type BatchAccount = NonNullable<BatchOnePorts['account']>;
type BatchModels = NonNullable<BatchOnePorts['models']>;
type BatchSource = SharedWiringServices & Omit<NonNullable<BatchOnePorts['market']>, 'inputQueue'> & {
  readonly currentDeviceId: string | null;
  readonly companionAssembly: ReturnType<NonNullable<BatchOnePorts['records']>['companion']>;
  readonly companionProfilePorts?: {
    readonly readEffectiveBotModelChain: BotProfileUpdateCorePorts['readEffectiveBotModelChain'];
    readonly validateTaskModel: BotProfileUpdateCorePorts['validateTaskModel'];
    readonly closeSession: BotProfileUpdateCorePorts['closeSession'];
    readonly onProjectAliasesChanged: BotProfileUpdateCorePorts['onProjectAliasesChanged'];
    readonly log: BotProfileUpdateCorePorts['log'];
  };
  readonly hostAutoTitle?: HostAssemblySources['titlePrompt'] & {
    readonly createdTaskTitleWriter?: {
      refine(sessionId: string, subject: string, creation?: { initialTitle?: string }): Promise<string | null>;
    };
  };
  readonly publishCompanionProfileChanged?: (botId: string, change?: 'created' | 'updated') => void;
  readonly pluginGateway?: { readonly customMcp: HostCustomMcpCatalogPort } | null;
  readonly mcpProviders?: readonly McpProvider[];
  readonly orca: ReturnType<NonNullable<BatchOnePorts['sessions']>['orca']>;
  readonly plugins: ReturnType<NonNullable<BatchOnePorts['plugin']>>;
  readonly hostSessionStop?: { readonly busy?: { forIdleClose(id: string): boolean } };
  readonly interactionBroker?: {
    findPending?(requestId: string): {
      sessionId: string;
      kind: string;
      toolName?: string;
      suggestions?: unknown[];
      hostOwnedConfirmation?: boolean;
    } | undefined;
  };
};

function missing(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Original Host service unavailable');
}

export function batchAccount(services: BatchSource, store: BatchAccount['store'], deviceId: BatchAccount['deviceId'],
  auth: Pick<BatchAccount, 'withRefreshFlight' | 'profile' | 'publishAccessToken' | 'commitSignedOut'>): BatchAccount {
  return {
    ...auth, store, buildRegion: hostPackageRegion(), deviceId, deviceName: readHostDeviceName,
    configDir: services.layout.configDir, authFetch: (url, init) => hostAuthFetch(url, init),
    logWarn: message => services.hostLog.warn(message),
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = services.taskWriteAdmission.readOwnerStamp();
      const { realm, authenticated } = services.account;
      if (!id && !authenticated) return { id, epoch, realm: realm === 'cn' || realm === 'global' ? realm : hostPackageRegion(), passportId: null };
      const user = services.accountUser;
      if (!authenticated || !user || user.id !== id || (realm !== 'cn' && realm !== 'global')) missing();
      return { id, epoch, realm, passportId: user.passportId ?? null };
    },
    accessToken(account) {
      if (!services.account.authenticated || services.accountUser?.id !== account.id ||
          services.accountUser.passportId !== account.passportId || services.account.realm !== account.realm) missing();
      return services.currentSessionToken || missing();
    },
  };
}

function batchWallpaper(s: BatchSource, realm: () => 'cn' | 'global', current: () => boolean): NonNullable<BatchOnePorts['wallpaper']> {
  const input = { dataDir: s.profileDir, ownerId: s.runtime.owner ?? null };
  const check = () => { if (!current() || input.ownerId !== s.runtime.owner) missing(); };
  const snapshotOf = () => {
    check();
    const snapshot = readProfileSettings(input);
    if (snapshot.sources.appearance.status === 'invalid') missing();
    return snapshot;
  };
  const read = () => snapshotOf().appearance;
  return {
    assertWriterCurrent: check,
    source: { mode: 'host', temp: tmpdir(), guardedFetch: hostOutbound.guardedOutboundFetch,
      cdn: () => readAuthEndpoints(realm(), s.layout.configDir).cdnBaseUrl,
      appearance: {
        read, referencedWallpapers() {
          const value = read();
          return [value.customWallpaperUrl, value.customWallpaperFallbackUrl, ...getHostThemeWallpaperUrls(s.profileDir)]
            .filter((url): url is string => !!url);
        },
        resetFields(fields, assertWritable) {
          return resetAppearanceSettingsFields(input, fields, () => {
            check();
            assertWritable();
          });
        },
        setThemeProjection(defaults) {
          setHostThemeAppearanceProjection(s.profileDir, defaults);
        },
        updateAtomic(update, options) {
          return updateAppearanceSettingsAtomic(input, update, () => {
            check();
            options?.assertWritable?.();
          });
        },
      },
    },
  };
}

export function batchOneSources(s: BatchSource, source: {
  current(): boolean;
  account: BatchAccount;
  modelAccess: BatchModels['modelAccess'];
  config: BatchModels['config'];
  modelGroups: BatchModels['modelGroups'];
  fallback: BatchModels['runtimeSelection']['fallback'];
  observeControl: BatchModels['projection']['observeControl'];
  invalidateBot(id: string): void;
  deviceLink?: () => ({
    getSelfDeviceId?(): string | null;
    inboundDispatch?(): ReturnType<NonNullable<NonNullable<BatchOnePorts['records']>['topics']>['inboundDispatch']>;
  }) | null | undefined;
  groupEntry?: () => ({ readProjectDir?(groupId: string): string | null }) | null | undefined;
  discovery?: Partial<BatchModels['discovery']>;
  onClaudeModels?: BatchModels['onClaudeModels'];
  icons?: BatchOnePorts['icons'];
}): BatchOnePorts {
  const realm = () => s.account.realm === 'cn' || s.account.realm === 'global' ? s.account.realm : hostPackageRegion();
  const originalQueue = s.inputQueue;
  type Queue = NonNullable<ReturnType<NonNullable<BatchOnePorts['sessions']>['queue']>>;
  const queue: Queue = { sessionControls: writer =>
    originalQueue.sessionControls(writer) };
  const publish = (channel: string, payload: unknown) => {
    if (!source.current()) missing();
    s.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: s.taskWriteAdmission.readOwnerStamp() });
  };
  const builtinGhostsDir = (s.layout as { builtinGhostsDir?: string } | undefined)?.builtinGhostsDir;
  const market: NonNullable<BatchOnePorts['market']> = {
    profileDir: s.profileDir, admission: s.admission, sessionControlAdmission: s.sessionControlAdmission,
    layout: s.layout, hostWriteRefusal: s.hostWriteRefusal, serverApi: s.serverApi,
    get plugins() { return s.plugins; }, get account() { return s.account; },
    get accountUser() { return s.accountUser; }, get currentSessionToken() { return s.currentSessionToken; },
    inputQueue: { profileHoldGeneration: () => originalQueue.profileHoldGeneration(),
      profileHoldReason: () => originalQueue.profileHoldReason() },
    publish,
    idleUpgrade: {
      readSyncGlobalBusy: activityOnly =>
        isAppSessionBoundaryPending()
        || s.taskWriteAdmission.isOwnerBoundaryPending()
        || Boolean(s.hostWriteRefusal() || originalQueue.profileHoldReason())
        || (!activityOnly && (originalQueue.hasRunningTurns()
          || Boolean(s.agentGraph?.maker.listActiveSessions().some(session => session.isTurnRunning())))),
    },
    ...(typeof builtinGhostsDir === 'string' ? { builtinGhostsDir } : {}),
    hostLog: s.hostLog,
    readTargetedConfirmations: () => s.targetedConfirmations,
    accountEmail: () => s.accountUser?.email ?? null,
  };
  const graph = s.agentGraph;
  const token = () => s.currentSessionToken;
  const ssh = wireRemoteSsh(s);
  const database = getCurrentDbClientSnapshot();
  const nativeDiscovery = (source.config as {
    nativeModelDiscovery?: Pick<import('../native-model-discovery.js').HostNativeModelDiscovery,
      'noteClaudeModels' | 'noteCodexModels' | 'discoverAnthropicScoped'>;
  } | undefined)?.nativeModelDiscovery;
  const xaiDiscovery = (source.config as {
    xaiModelDiscovery?: Pick<import('../../agent/wave4/xaiModelDiscovery.js').HostXaiModelDiscovery, 'discoverScoped'>;
  } | undefined)?.xaiModelDiscovery;
  const mediaDiscovery = (source.config as {
    mediaModelDiscovery?: Pick<import('../../agent/wave4/mediaModelDiscovery.js').HostMediaModelDiscovery,
      'discoverXaiMediaScoped' | 'discoverOpenAiMediaScoped'>;
  } | undefined)?.mediaModelDiscovery;
  const profilePorts = s.companionProfilePorts;
  const botUpdate: NonNullable<BatchOnePorts['records']>['botUpdate'] = profilePorts && {
    readEffectiveBotModelChain: profilePorts.readEffectiveBotModelChain,
    validateTaskModel: profilePorts.validateTaskModel,
    closeSession: profilePorts.closeSession,
    onProjectAliasesChanged: profilePorts.onProjectAliasesChanged,
    log: profilePorts.log,
    getMaker: () => (source.current() ? s.agentGraph?.maker ?? null : null),
    getCustomMcp: () => (source.current() ? s.pluginGateway?.customMcp ?? null : null),
    getMcpProviders: () => (source.current() ? s.mcpProviders ?? [] : []),
    isTurnRunning: id => originalQueue.isTurnRunning(id),
    broadcastSessionPatched: (sessionId, patch) => {
      if (!source.current()) missing();
      s.eventHub.publish({ type: 'session_changed', sessionId, patch, ownerStamp: getActiveDataOwnerPushStamp() });
    },
    refreshCompanionResources: sessionId => {
      if (source.current()) originalQueue.refreshCompanionResources(sessionId);
    },
    onChanged: (botId, change) => {
      if (!source.current()) missing();
      if (s.publishCompanionProfileChanged) s.publishCompanionProfileChanged(botId, change);
      else source.invalidateBot(botId);
      s.companionAssembly?.refresh();
    },
  };
  const groupBotSettings: NonNullable<BatchOnePorts['records']>['groupBotSettings'] = profilePorts && {
    getGroupProjectDir: async groupId => {
      if (!source.current()) missing();
      return source.groupEntry?.()?.readProjectDir?.(groupId) ?? null;
    },
    readEffectiveBotModelChain: profilePorts.readEffectiveBotModelChain,
    fillModelGroupRoute: async route => {
      if (!source.current()) missing();
      const [filled] = await profilePorts
        .readEffectiveBotModelChain({ modelChainOverride: [groupBotModelRoute(route)] })
        .catch(() => []);
      return filled ? groupBotModelRouteOverrideOf(filled) : route;
    },
  };
  let localDeviceId: string | undefined;
  const localIdentity = Object.freeze({
    getSelfDeviceId: () =>
      s.currentDeviceId ?? (s.resolveFallbackDeviceId ? s.resolveFallbackDeviceId() : (localDeviceId ??= getOrCreateHostDeviceId(s.profileDir))),
  });
  const topicExecutor = Object.freeze({
    autoResumeHistory: () => ({
      flushAssistantSamplingMetadata: (sessionId: string, check?: () => void) =>
        originalQueue.flushAssistantSamplingMetadata(sessionId, check),
    }),
  });
  const topics: NonNullable<BatchOnePorts['records']>['topics'] = profilePorts && {
    getMakerIfReady: () => (source.current() ? s.agentGraph?.maker ?? null : null),
    broadcastSessionPatched: (sessionId, patch) => {
      if (!source.current()) missing();
      s.eventHub.publish({ type: 'session_changed', sessionId, patch, ownerStamp: getActiveDataOwnerPushStamp() });
    },
    readPrimaryRoute: async config => {
      if (!source.current()) missing();
      return (await profilePorts.readEffectiveBotModelChain(config))[0] ?? null;
    },
    onCreatedTopic: (id, subject, initialTitle) => {
      if (!source.current()) missing();
      void s.hostAutoTitle?.createdTaskTitleWriter?.refine(id, subject, { initialTitle });
    },
    executor: () => (source.current() && s.inputQueue === originalQueue ? topicExecutor : null),
    deviceLink: () => {
      if (!source.current()) return null;
      const link = source.deviceLink?.();
      if (link && typeof link.getSelfDeviceId === 'function' && link.getSelfDeviceId()) {
        return link as { getSelfDeviceId(): string | null };
      }
      return localIdentity;
    },
    inboundDispatch: () => (source.current() ? source.deviceLink?.()?.inboundDispatch?.() ?? null : null),
  };
  return {
    realm, market, account: source.account,
    icons: source.icons, plugin: () => s.plugins,
    sessions: { queue: () => s.inputQueue === originalQueue ? queue : null, orca: () => s.orca, publish },
    records: {
      companion: () => s.companionAssembly,
      publish,
      publishReadState: (event: BotReadStateChanged) => publish(MAKER_PUSH.BOT_READ_STATE_CHANGED, event),
      invalidateBot: source.invalidateBot,
      botUpdate,
      groupBotSettings,
      topics,
    },
    wallpaper: batchWallpaper(s, realm, source.current),
    cloud: {
      configDir: s.layout.configDir, outboundFetch: hostOutbound.outboundFetch,
      committed() {
        const userId = s.accountUser?.id, deviceId = s.currentDeviceId, region = s.account.realm, accessToken = token();
        if (!source.current() || !s.account.authenticated || !userId || !deviceId || !accessToken ||
            (region !== 'cn' && region !== 'global')) return null;
        return { userId, deviceId, realm: region, accessToken };
      },
    },
    sshAccess: s.captureLocalSshAccess,
    ssh(request) {
      const { runtime } = ssh.sshManagement(request);
      const management = runtime.management ?? missing();
      return {
        active: () => s.hostSsh === runtime && runtime.management === management && source.current()
          ? { runtime: management, pool: runtime.pool } : null,
        directory: { profileDir: s.profileDir, homeDir: homedir(), captureWriteAdmission() {
          return captureHostTaskWriteAdmission(s.taskWriteAdmission, { owner: s.taskWriteAdmission.readOwnerStamp() });
        }, captureLaunchFence: releasedSshLaunchFence },
        noSessionReferences: id => assertNoSshSessionReferences(database, id, missing),
        async loadModel() {
          if (!graph || graph !== s.agentGraph) missing();
          return ({ prompt, ...options }) => graph.autoReview.oneShot.requestUtilityText(graph.maker, prompt,
            { ...options, source: 'worktree-name' });
        },
      };
    },
    models: graph ? {
      agentGraph: graph, config: source.config, modelAccess: source.modelAccess,
      modelGroups: source.modelGroups, runtimeSelection: { fallback: source.fallback },
      listProviders: options => s.listProviders(options), readRecovery: id => s.inputQueue.projection(id).recovery,
      projection: { observeControl: source.observeControl,
        broadcastSessionPatched: (sessionId, patch) => s.eventHub.publish({ type: 'session_changed', sessionId, patch }) },
      subscription: id => isClaudeSubscriptionProviderId(id) ? 'anthropic'
        : id === 'openai' || getActiveCatalog().providers.some(p => p.id === id && p.auth.native === 'codex') ? 'openai' : null,
      prepareCodexRediscovery: (id, admit) => prepareStandaloneCodexRediscovery(source.config, id, admit),
      onClaudeModels: (id, models) => {
        if (source.onClaudeModels) return source.onClaudeModels(id, models);
        if (!nativeDiscovery) missing();
        nativeDiscovery.noteClaudeModels(id, models);
      },
      async prepareCodexModels(id, models) {
        if (id !== 'openai') missing();
        if (nativeDiscovery) return () => { nativeDiscovery.noteCodexModels(models); };
        const mapped = mapCodexAppServerModelsToCatalog(models);
        return () => setDiscoveredCodexModels(mapped, { source: 'list' });
      },
      discovery: {
        anthropic: scope => source.discovery?.anthropic ? source.discovery.anthropic(scope)
          : nativeDiscovery ? nativeDiscovery.discoverAnthropicScoped(scope) : missing(),
        xai: scope => source.discovery?.xai ? source.discovery.xai(scope)
          : xaiDiscovery ? xaiDiscovery.discoverScoped(scope) : missing(),
        openaiMedia: scope => source.discovery?.openaiMedia ? source.discovery.openaiMedia(scope)
          : mediaDiscovery ? mediaDiscovery.discoverOpenAiMediaScoped(scope) : missing(),
        xaiMedia: scope => source.discovery?.xaiMedia ? source.discovery.xaiMedia(scope)
          : mediaDiscovery ? mediaDiscovery.discoverXaiMediaScoped(scope) : missing(),
      },
      async catalog(scope) {
        const result = await loadCatalogWithSource({
          baseUrl: readAuthEndpoints(realm(), s.layout.configDir).modelAccessApiBaseUrl,
          url: process.env.XDT_MODELS_URL, localPath: process.env.XDT_MODELS_PATH,
          disableFetch: process.env.XDT_DISABLE_MODELS_FETCH === '1',
        }, {
          readFile: file => readFile(file, 'utf8'),
          async fetchText(url, timeout) {
            const response = await hostOutbound.outboundFetch(url, {
              redirect: 'error', signal: AbortSignal.any([scope.signal, AbortSignal.timeout(timeout)]),
              headers: { 'cache-control': 'no-cache' },
            }, scope.assertBeforeCommit);
            if (!response.ok) missing();
            return response.text();
          },
        });
        if (result.source !== 'local' && result.source !== 'remote') missing();
        return () => {
          const before = getActiveCatalogRevision();
          setActiveCatalog(result.catalog, result);
          return { changed: before !== getActiveCatalogRevision() };
        };
      },
    } : undefined,
  };
}

export function batchTwoSources(s: BatchSource & Pick<ImServices, 'telegram'> & SetupTransferServices & TaskBindingSources & {
  readonly pendingHandoff?: { clear(sessionId: string): void };
  readonly hostSessionStop?: {
    readonly busy?: {
      readonly forArchive?: (sessionId: string) => boolean;
      readonly forIdleClose?: (sessionId: string) => boolean;
    };
  };
}, source: {
  current(): boolean;
  credentials: BatchTwoPorts['credentials'];
  config: NonNullable<ReturnType<BatchTwoPorts['scripts']['model']>>['providerConfig'];
  plugins: BatchTwoPorts['plugins'];
  appPath: string;
  auxiliary: HostAuxiliaryModels;
  members: BatchTwoPorts['members'];
  setupLink?: BatchTwoPorts['setupLink'];
  taskLink?: BatchTwoPorts['taskLink'];
  listCompanionDevices: BatchTwoPorts['setup']['listCompanionDevices'];
  captureSharedTaskTransport?: () => ReturnType<ReturnType<typeof createHostDeviceLink>['captureSharedTaskTransport']>;
  configDir?: string;
}): BatchTwoPorts {
  const { agentGraph: graph, inputQueue: queue, telegram, currentDeviceId: device, plugins, profileDir } = s;
  const check = () => {
    if (!source.current() || s.agentGraph !== graph || s.inputQueue !== queue) missing();
  };
  const publish = (event: Record<string, unknown>) => {
    check();
    s.eventHub.publish({ ...event, ownerStamp: s.taskWriteAdmission.readOwnerStamp() });
  };
  const getMaker = () => { check(); return graph?.maker ?? missing(); };
  const taskBindings = taskBindingOwners(s, check);
  const model = graph && { userDataDir: profileDir, getMaker, providerConfig: source.config,
    gateway: s.currentGateway(), auxiliary: source.auxiliary, logger: s.hostLog };
  const busy = (id: string) => queue.isTurnRunning(id) || queue.hasPendingQueuedWork(id)
    || !!getMaker().getSession(id)?.isTurnRunning();
  const engine: ReturnType<BatchTwoPorts['engine']> = graph && {
    getMaker,
    assertWritable(session, id) {
      check();
      s.taskWriteAdmission.assertWritable();
      const live = getMaker().getSession(id);
      if (queue.isTurnRunning(id) || live?.isTurnRunning() || queue.hasPendingQueuedWork(id) && !queue.isRewindActive(id))
        throwIpcError('SESSION_RUNNING', 'Rewind requires an idle task');
      if (live !== session && (live || session?.getStatus() !== 'closed')) missing();
    },
    drain: () => queue.drainHistories(),
    async publish(session, ids, deliver) {
      s.pendingHandoff?.clear(session.id);
      queue.pauseGoalForExplicitStop(session.id)?.catch(() => {});
      deliver();
      if (ids.length) publish({ type: 'message_deleted', sessionId: session.id, clientId: ids[0], clientIds: ids });
    },
  };
  const setupSources = hostSetupExecutionSources(s, {
    maker: () => { check(); return graph?.maker; },
    managedRoots: () => {
      check();
      if (plugins !== s.plugins) missing();
      return plugins?.manager.managedRootDirs() ?? [];
    },
    prepare: () => { check(); return graph?.ensureSharedGlobalSkills(); },
  });
  function original() {
    check();
    if (!telegram || s.telegram !== telegram) missing();
    return telegram;
  }
  return {
    device() { check(); return s.currentDeviceId === device ? device : null; },
    captureDeviceAuthority: (peer, access, authorize) => s.captureDeviceAuthority(peer, access, authorize),
    members: source.members,
    records: { busy, publish: (sessionId, patch) => publish({ type: 'session_changed', sessionId, patch }) },
    credentials: source.credentials, publish,
    android: { getPath: name => name === 'temp' ? tmpdir() : homedir(), probe: null,
      getAppPath: () => source.appPath,
      resourcesPath: () => s.layout.packaged ? path.dirname(s.layout.configDir) : undefined,
      outboundFetch: (url, init, authorize) => hostOutbound.outboundFetch(url, init, authorize) },
    setupLink: source.setupLink,
    setupPreviewSkills: wanted => setupSources.previewSkills(wanted),
    setupExecution: createSetupHostExecution({
      ...setupSources,
      transfer: hostSetupTransfer(s, () => source.config),
      ownerSettingsGroups: execution => hostSetupOwnerSettingsGroups(execution,
        { memory: s.hostMemorySettings, auxiliary: source.auxiliary }),
    }),
    taskLink: source.taskLink, taskVersion: () => s.layout.version,
    drainTaskHistories() { check(); return queue.drainHistories(); },
    taskArrival: taskArrival(queue, check, readHostDeviceName, taskBindings),
    taskBindings,
    taskTurns: taskTurns(queue, () => { check(); return graph?.maker; }),
    setup: { listCompanionDevices: source.listCompanionDevices, checklistItemDone: item => item.done ?? null },
    plugins: () => plugins && plugins === s.plugins ? source.plugins() : null,
    engine: () => { check(); return engine; },
    history: graph ? {
      getMaker: () => { check(); return graph.maker; },
      executor: () => { check(); return queue.historyExecutor(); },
      contextRecovery: () => { check(); return graph.contextRecovery; },
    } : undefined,
    scripts: {
      model: () => { check(); return model; },
      resolveSessionWorkDir: async id => (await getSessionRowSnapshot(id))?.workingDir ?? undefined,
      getSessionProvider, listProviders: async () => (await s.listProviders({ gateway: s.currentGateway(), ownerId: s.runtime.owner })).providers,
      fallbackDir: () => path.join(profileDir, 'schedule-hooks'), pluginSkillProjection: () => s.pluginSkillProjection,
    },
    outbound: (url, init, authorize) => hostOutbound.outboundFetch(url, init, authorize),
    official: { isCompanionShadowed, publish: payload =>
      publish({ type: 'plugin_push', channel: HOOK_CONTROL_EVENT.STATUS_CHANGED, payload }) },
    assertImOwner: original, listAdoptable: () => original().listAdoptable(),
    historyWrites: graph ? {
      getMaker: () => { check(); return graph.maker; },
      executor: () => { check(); return queue.historyExecutor(); },
      contextRecovery: () => { check(); return graph.contextRecovery; },
    } : undefined,
    taskArchive: {
      runtime() {
        const stopBusy = s.hostSessionStop?.busy;
        if (!source.current() || s.agentGraph !== graph || s.inputQueue !== queue ||
            typeof stopBusy?.forArchive !== 'function' || typeof stopBusy?.forIdleClose !== 'function') {
          return null;
        }
        const isRunning = (id: string) => stopBusy.forArchive!(id);
        const isProtected = (id: string) => stopBusy.forIdleClose!(id);
        return {
          busy: isRunning,
          waiting: id => !isRunning(id) && isProtected(id),
          pending: async id => isRunning(id) || isProtected(id),
        };
      },
      remoteProtection: () => getRemoteArchiveProtection(),
      hostDrafts: () => getHostProtectedComposerDraftSessionKeysSync(),
      onRemoteProtectionRelaxed: listener => onRemoteArchiveProtectionRelaxed(listener),
      canRun: () => Boolean(s.layout?.packaged) || process.env.XDT_SCHEDULER_PASSIVE !== '1',
      publish,
      warn: message => s.hostLog.warn(message),
    },
    taskSharing: {
      sessionBusy: () => s.hostSessionStop?.busy?.forIdleClose ?? null,
      moveSession: createHostSessionMovePorts({
        profileDir,
        getMakerIfReady: () => s.agentGraph?.maker ?? null,
        isTurnRunning: id => s.inputQueue.isTurnRunning(id),
        closeRuntime: id => s.inputQueue.closeRuntime(id),
        publish: event => s.eventHub.publish(event),
      }).move,
      publishSessionUpdated: (sessionId, patch, status, ownerStamp) => {
        s.eventHub.publish({ type: 'session_changed', action: 'update', sessionId, patch, status, ownerStamp });
      },
      publishProjectAliasesChanged: ownerStamp => {
        s.eventHub.publish({ type: 'plugin_push', channel: 'local-db:project-aliases:changed', payload: undefined, ownerStamp });
      },
      warn: (message, meta) => s.hostLog.warn(message, meta),
      sharedTasks: {
        deviceId: () => { check(); return s.currentDeviceId === device ? device : null; },
        realm: () => s.account.realm === 'cn' || s.account.realm === 'global' ? s.account.realm : hostPackageRegion(),
        credentials: authorize => s.captureOwnerCredentials?.('codec', authorize) ?? null,
        transport: () => source.captureSharedTaskTransport?.() ?? null,
        network: createHostSharedTaskNetworkPorts({
          profileDir,
          current: source.current,
          account: () => s.account,
          accountUser: () => s.accountUser,
          runtimeOwner: () => s.runtime.owner,
          deviceId: () => (s.currentDeviceId === device ? device : null),
          hasExplicitDeviceId: () => device !== undefined || s.currentDeviceId !== undefined,
          endpointDir: () => source.configDir ?? (process.env.CINDY_HOST_ENDPOINT_DIR?.trim() || s.layout?.configDir),
          transport: () => source.captureSharedTaskTransport?.() ?? null,
          credentials: authorize => s.captureOwnerCredentials?.('codec', authorize) ?? null,
          serverApi: s.serverApi,
        }),
        queue: (sessionId, clientId) => readSharedTaskQueueItem(queue?.projection?.(sessionId)?.pendingQueue, sessionId, clientId),
        interaction: requestId => {
          const match = s.interactionBroker?.findPending?.(requestId);
          if (!match) return undefined;
          const kind = match.kind;
          if (kind !== 'permission' && kind !== 'ask_user_question' && kind !== 'plan_review') return undefined;
          return {
            sessionId: match.sessionId,
            kind,
            ...(typeof match.toolName === 'string' ? { toolName: match.toolName } : {}),
            ...(Array.isArray(match.suggestions) ? { suggestions: match.suggestions } : {}),
            ...(match.hostOwnedConfirmation === true ? { hostOwnedConfirmation: true } : {}),
          };
        },
        changed: id => publish({ type: 'plugin_push', channel: 'shared-task:changed', payload: { sharedTaskId: id } }),
        refreshFailed: error => s.hostLog.warn('shared task refresh failed', { error: error instanceof Error ? error.message : String(error) }),
      },
    },
    async personal(name, payload, grant) {
      const runtime = original();
      const scope = { nativeClient: true, assertWritable() { grant.assertBeforeCommit(); original(); },
        assertDelivery() { grant.assertCurrent(); original(); } };
      scope.assertWritable();
      grant.signal.throwIfAborted();
      const data = (payload ?? {}) as Record<string, unknown>;
      const connect = { action: 'connect', token: data.token, ownerUserId: data.ownerUserId };
      async function control() {
        switch (name) {
          case 'telegramBot:set-config': return runtime.control(connect, scope);
          case 'telegramBot:set-online':
            if (typeof data.online !== 'boolean') throwIpcError('INVALID_PARAMS', 'Online flag required');
            return runtime.control({ action: data.online ? 'online' : 'offline' }, scope);
          case 'telegramBot:disconnect': return runtime.control({ action: 'remove' }, scope);
          case 'feishuBot:clear': return runtime.feishuControl({ action: 'remove' }, scope);
          case 'discordBot:set-config': return runtime.discordControl(connect, scope);
          case 'discordBot:disconnect': return runtime.discordControl({ action: 'remove' }, scope);
          case 'discordBot:reconnect': return runtime.discordControl({ action: 'reconnect' }, scope);
          default: return missing();
        }
      }
      const result = await control();
      scope.assertDelivery();
      return result;
    },
  };
}

function sessionImportPin(profile: string, current: () => boolean, write: () => void): BatchThreePorts['imports']['pinImport'] {
  const profileIdentity = fs.lstatSync(profile, { bigint: true });
  const importsRoot = ownerScopedUserDataPath('session-imports');
  function assertProfile() {
    const stat = fs.lstatSync(profile, { bigint: true });
    if (!current() || !stat.isDirectory() || !stat.ino || stat.dev !== profileIdentity.dev || stat.ino !== profileIdentity.ino ||
        importsRoot !== ownerScopedUserDataPath('session-imports')) missing();
  }
  return function pinImport(directory) {
    assertProfile();
    if (directory !== profile) missing();
    const root = path.dirname(importsRoot);
    const lock = path.join(root, 'project-operation-locks');
    for (const dir of [path.dirname(root), root, lock]) {
      const base = pinDirectory(profile, path.dirname(dir), { allowChildChanges: true });
      try {
        const file = path.join(base.path, path.basename(dir));
        if (!fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })) {
          assertProfile();
          write();
          try { fs.mkdirSync(file, { mode: 0o700 }); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
        }
        if (!fs.lstatSync(file, { bigint: true }).isDirectory()) missing();
      } finally { base.close(); }
    }
    const directories = new Map([[lock, pinDirectory(profile, lock, { allowChildChanges: true })]]);
    function verify() {
      assertProfile();
      for (const [name, pin] of directories) {
        const current = fs.lstatSync(name, { bigint: true });
        if (!current.isDirectory() || !current.ino || current.dev !== pin.stat.dev || current.ino !== pin.stat.ino) missing();
      }
    }
    return { identity: profileIdentity.dev + ':' + profileIdentity.ino, assertCurrent: verify, pathFor(file) {
      verify();
      if (!path.isAbsolute(file) || path.resolve(file) !== file) missing();
      const relative = (root: string) => path.relative(root, file).split(path.sep).join('/');
      const receipt = relative(importsRoot);
      const codex = relative(path.join(profile, 'codex-home'));
      const pi = relative(path.join(profile, 'pi-agent-home', 'sessions', 'imported'));
      const claude = relative(resolveClaudeProjectsRoot());
      if (receipt !== '' && !/^[\w-]+\.json$/.test(receipt) &&
          !/^(?:state_\d+\.sqlite|session_index\.jsonl|sessions|(?:archived_sessions|sessions)\/(?:[\w-]+\/)*[\w.-]+\.jsonl)$/.test(codex) &&
          !/^[0-9a-f-]{36}\.jsonl$/.test(pi) && !/^[^./][^/]*\/[0-9a-f-]{36}(?:\.jsonl|\/.+)$/.test(claude)) missing();
      let parent = path.dirname(file);
      while (!fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })) parent = path.dirname(parent);
      const pin = directories.get(parent) ?? pinDirectory(path.parse(parent).root, parent, { allowChildChanges: true });
      directories.set(parent, pin);
      const anchored = path.join(pin.path, path.relative(parent, file));
      if (fs.lstatSync(anchored, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) missing();
      verify();
      return anchored;
    }, close() { for (const pin of directories.values()) pin.close(); directories.clear(); } };
  };
}

export function batchThreeSources(s: BatchSource, source: {
  layout: ReturnType<typeof hostRuntimeLayout>;
  current(): boolean;
  credentials?: DbMaintenanceSourceDeps['credentials'];
  recycleMaintenance?: DbMaintenanceSourceDeps['recycleMaintenance'];
  plugins(): Awaited<ReturnType<typeof createHostPluginRuntime>> | null;
  market: ReturnType<ReturnType<BatchThreePorts['plugin']>['marketApi']>;
  deviceLink?(): {
    listCompanionDevices?: () => Promise<readonly { deviceId: string; online: boolean }[]>;
    invokeRemoteWorker?: (peer: string, channel: string, args: unknown[], check?: () => void) => Promise<{
      ok: boolean; result?: unknown; error?: { code?: string; message?: string };
    }>;
    getRemoteLinkCloseEpoch?: (deviceId: string) => number;
  } | null | undefined;
  refresh(): Promise<boolean>;
  invalidate(reason: string): Promise<void>;
  groupEntry: BatchThreePorts['groupEntry'];
  idleMaintenance: BatchThreePorts['maintenance']['idleMaintenance'];
  background: BatchThreePorts['maintenance']['hasBackgroundActivity'];
  getScheduler: BatchThreePorts['project']['getScheduler'];
  sessionCreated: BatchThreePorts['imports']['sessionCreated'];
  codexAuthInjection: BatchThreePorts['imports']['codexAuthInjection'];
}): BatchThreePorts {
  const realm = () => s.account.realm === 'cn' || s.account.realm === 'global' ? s.account.realm : hostPackageRegion();
  const endpoints = () => readAuthEndpoints(realm(), source.layout.configDir);
  const endpoint = () => endpoints().chatApiBaseUrl;
  const send = createHostGroupChatRequest({ endpoint, serverApi: s.serverApi });
  const request: BatchThreePorts['reads']['request'] = (route, signal, ...args) =>
    send(endpoint() ?? missing(), route, signal, ...args);
  const token = () => source.current() ? s.currentSessionToken : null;
  const shares = createChatInviteShares({
    endpoint: () => endpoints().shareBaseUrl ?? missing(), packaged: () => source.layout.packaged, region: hostPackageRegion,
    account: () => ({ mode: getActiveAppSession().mode, user: s.accountUser, ownerGeneration: getActiveAppSession().generation }),
    realm, token, refresh: source.refresh, fetch: (url, init) => hostOutbound.outboundFetch(url, init),
  });
  const maker = () => s.agentGraph?.maker ?? null;
  const listProviders = async () => (await s.listProviders({ gateway: s.currentGateway(), ownerId: s.runtime.owner })).providers;
  const dbMaintenance = createDbMaintenanceSources({
    current: source.current,
    realm,
    taskWriteAdmission: s.taskWriteAdmission,
    agentGraph: () => s.agentGraph,
    inputQueue: () => s.inputQueue,
    background: source.background,
    companionAssembly: () => s.companionAssembly,
    canScheduleWorkspaceMaintenance: () => canScheduleWorkspaceMaintenance(s),
    credentials: source.credentials,
    recycleMaintenance: source.recycleMaintenance,
    publishWorktreeChanged: () => {
      if (!source.current()) missing();
      s.eventHub.publish({
        type: 'plugin_push',
        channel: 'worktree:changed',
        payload: { sessionId: '' },
        ownerStamp: getActiveDataOwnerPushStamp(),
      });
    },
  });
  const untitledAttachment = () => 'Attachment';
  const mediaRoute = new DirectMediaRouteState(() => Date.now());
  const readLocalProfiles = async (botIds: string[]) => (
    botIds.length ? getDbClient().drizzle.select({
      id: botProfiles.id, status: botProfiles.status, avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor, displayName: botProfiles.displayName, description: botProfiles.description,
    }).from(botProfiles).where(inArray(botProfiles.id, [...new Set(botIds)])).all() : []
  );
  return {
    dbMaintenance, captureMaintenance: s.captureMaintenance,
    cloudChat: {
      ossBaseUrl: () => endpoints().ossApiBaseUrl,
      token,
      outboundFetch: (url, init, beforeDispatch) => hostOutbound.outboundFetch(url, init, beforeDispatch),
      listCompanionDevices: async () => await source.deviceLink?.()?.listCompanionDevices?.() ?? [],
      readLocalProfiles,
      publishAttachments(groupId, attachments) {
        if (!source.current()) return;
        s.eventHub.publish({
          type: 'plugin_push',
          channel: 'maker:bot-group:attachments-changed',
          payload: { groupId, attachments },
          ownerStamp: getActiveDataOwnerPushStamp(),
        });
      },
    },
    companionAvatar: {
      blobStore: hostBlobStore,
      ingestMedia: hostMediaIngest.ingestMedia,
      outboundFetch: hostOutbound.guardedOutboundFetch,
      remoteTransport() {
        if (!source.current() || !s.account.authenticated || isAppSessionBoundaryPending()) return null;
        const session = getActiveAppSession();
        const ownerScope = activeOwnerScopeKey();
        const accountUserId = s.accountUser?.id ?? null;
        const link = source.deviceLink?.();
        const deviceLinkBase = endpoints().deviceLinkApiBaseUrl;
        if (session.mode !== 'cloud' || !session.dataOwnerId || !accountUserId || accountUserId !== session.dataOwnerId
          || !link?.invokeRemoteWorker || typeof link.getRemoteLinkCloseEpoch !== 'function' || !deviceLinkBase) {
          return null;
        }
        const assertTransport = (extra?: () => void, signal?: AbortSignal) => {
          signal?.throwIfAborted();
          requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
          if (!source.current() || !s.account.authenticated || isAppSessionBoundaryPending()) {
            throwIpcError('PERMISSION_DENIED', 'Device Link capability unavailable');
          }
          if (s.hostWriteRefusal()) {
            throwIpcError('PRECONDITION_FAILED', 'Host write held');
          }
          const latest = getActiveAppSession();
          if (latest.mode !== 'cloud' || latest.dataOwnerId !== session.dataOwnerId
            || latest.generation !== session.generation || activeOwnerScopeKey() !== ownerScope
            || s.accountUser?.id !== accountUserId) {
            throwIpcError('OWNER_CHANGED', 'Original account session retired');
          }
          if (source.deviceLink?.() !== link || endpoints().deviceLinkApiBaseUrl !== deviceLinkBase) {
            throwIpcError('PRECONDITION_FAILED', 'Device Link transport retired');
          }
          extra?.();
        };
        const transferScope = new AsyncLocalStorage<{ check: () => void; signal?: AbortSignal }>();
        const scopedCheck = () => {
          const op = transferScope.getStore();
          if (!op) throwIpcError('PRECONDITION_FAILED', 'Missing media transfer authority scope');
          assertTransport(op.check, op.signal);
        };
        const combineSignal = (inner?: AbortSignal | null) => {
          const outer = transferScope.getStore()?.signal;
          return outer && inner ? AbortSignal.any([outer, inner]) : outer ?? inner ?? undefined;
        };
        const apiFetch: MediaTransferPorts['deviceLinkApiFetch'] = <T>(
          apiPath: string,
          opts?: Parameters<MediaTransferPorts['deviceLinkApiFetch']>[1],
        ) => {
          scopedCheck();
          const hop = (resolvedBase: string) => { scopedCheck(); opts?.beforeHop?.(resolvedBase); };
          const dispatch = () => { scopedCheck(); opts?.beforeDispatch?.(); };
          return s.serverApi<T>(apiPath, {
            ...opts,
            baseUrl: () => { scopedCheck(); return deviceLinkBase; },
            cache: 'no-store',
            redactErrorDetails: true,
            signal: combineSignal(opts?.signal),
            beforeHop: hop,
            beforeDispatch: dispatch,
            authAdmission: () => { try { scopedCheck(); return true; } catch { return false; } },
          });
        };
        const transfer = createMediaTransfer({
          fetch: (url, init) => {
            scopedCheck();
            return hostOutbound.outboundFetch(
              url,
              { ...init, signal: combineSignal(init?.signal) },
              scopedCheck,
            );
          },
          uploadFetch: async () => { throwIpcError('UNSUPPORTED_CAPABILITY', 'Companion avatar transport is download-only'); },
          deviceLinkApiFetch: apiFetch,
          officialDeviceLinkApiFetch: apiFetch,
          requireAppCapability: (capability, message) => {
            scopedCheck();
            requireAppCapability(capability, message);
          },
          mediaRouteForUpload: () => mediaRoute,
        });
        return createHostRemoteAvatarTransport({
          invokeRemoteWorker: (peer, channel, args, check) => {
            const guarded = () => assertTransport(check);
            guarded();
            return link.invokeRemoteWorker!(peer, channel, args, guarded);
          },
          getRemoteLinkCloseEpoch: link.getRemoteLinkCloseEpoch.bind(link),
          openMediaStream: (ossKey, check, signal) => transferScope.run({ check, signal }, () => {
            scopedCheck();
            return transfer.openMediaStream(ossKey, undefined, combineSignal(signal));
          }),
          removeRemote: (ossKey, check, signal) => transferScope.run({ check, signal }, () => {
            scopedCheck();
            return transfer.removeRemote(ossKey, scopedCheck);
          }),
        });
      },
    },
    maintenance: {
      heldReason: s.hostWriteRefusal, queue: {
        profileHoldGeneration: s.inputQueue.profileHoldGeneration, isTurnRunning: s.inputQueue.isTurnRunning,
        isTurnRecovering: s.inputQueue.isTurnRecovering,
      }, agent: maker,
      hasBackgroundActivity: source.background, idleMaintenance: source.idleMaintenance,
      tidy: {
        getMaker: maker, log: s.hostLog, demotedBotIds: () => inactiveCompanionCopyIds(companionHomes.snapshot()),
        sessionPatched: (sessionId, patch) => s.eventHub.publish({ type: 'session_changed', sessionId, patch, ownerStamp: getActiveDataOwnerPushStamp() }),
        async inspectModel() {
          const available = (await listProviders()).filter(p => p.connected).flatMap(p =>
            (['claude-code', 'codex', 'pi'] as const).flatMap(kind => (p.models[kind] ?? [])
              .filter(model => isModelSelectableForNewRoute(model, { userProvider: p.source === 'user' }))
              .map(model => ({ route: { harness: kind === 'claude-code' ? 'claude' as const : kind, providerId: p.id, model: model.id, effort: '', fastMode: false } }))));
          return { current: getSelectedNewMakerRoute(activeOwnerScopeKey()) ?? null, available };
        },
      },
    },
    imports: {
      profileDir: s.profileDir, lockRoot: ownerScopedUserDataPath('project-operation-locks'),
      probeEntry: source.layout.sessionImportProbe, pinImport: sessionImportPin(s.profileDir, source.current, s.taskWriteAdmission.assertWritable),
      hostWriteRefusal: s.hostWriteRefusal, profileHoldReason: s.inputQueue.profileHoldReason,
      profileHoldGeneration: s.inputQueue.profileHoldGeneration, listProviders, maker,
      codexAuthInjection: source.codexAuthInjection, sessionCreated: source.sessionCreated,
      sendProgress: (payload, ownerStamp) => s.eventHub.publish({ type: 'plugin_push', channel: SESSION_IMPORT_PROGRESS_CHANNEL, payload, ownerStamp }),
    },
    project: {
      logger: s.hostLog, getScheduler: source.getScheduler, supportsDesktopNotification: false,
      listActiveSessions: () => (maker() ?? missing()).listActiveSessions(),
      getSessionMeta: id => (maker() ?? missing()).getSessionMeta(id),
      isSessionInTurn: s.inputQueue.isTurnRunning, hasPendingQueuedWork: s.inputQueue.hasPendingQueuedWork,
      getClaudeSessionBackgroundActivity: source.background,
      async validateSchedule(input, config) {
        const project = await readOwnTeammateProject(input.workingDir);
        if (!project?.botId || !await readTeammateProjectMode(project.botId)) missing();
        const inherited = await resolveTeammateScheduleModel(input, {
          follows: async () => config.followTeammateModel === true, isOwnProject: async () => true,
          primaryModel: dir => ownTeammateProjectPrimaryModel(dir, config =>
            (s.companionAssembly?.local() ?? missing()).readEffectiveBotModelChain(config)),
        });
        const gap = hostScheduleGap({ ...input, ...inherited, source: 'project' }, { agentLocation: false, primaryHost: false });
        if (gap) throwIpcError('INVALID_PARAMS', hostScheduleGapMessage(gap,
          createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t));
      },
    },
    groupEntry: source.groupEntry,
    groupReads: {
      endpoint,
      chatHistoryStore(url, human, reader, current) {
        const owner = getCurrentDbClientSnapshot();
        if (!owner) missing();
        return createSqliteChatHistoryStore(owner.client, url, human, reader, current);
      },
    },
    reads: { request, shares, log: message => s.hostLog.warn(message), untitledAttachment },
    async readIdentity(check, signal) {
      const api: ChatRequest = (route, method, body, actor) => request(route, signal, method, body, actor, check, true, undefined, check);
      const [me, actors] = await Promise.all([readChatMe(api), readChatActors(api)]);
      check();
      const self = chatId.parse(me.actor.id);
      const directory = new Map(actors.filter(actor => actor && chatId.safeParse(actor.id).success).map(actor => [actor.id, actor]));
      const botId = (id: string) => {
        const actor = directory.get(id);
        return actor?.kind === 'bot' ? actor.externalId || undefined : undefined;
      };
      const ids = [...new Set([...directory.keys()].flatMap(id => botId(id) ?? []))];
      const profiles = new Map((ids.length ? getDbClient().drizzle.select({
        id: botProfiles.id, avatar: botProfiles.avatar, avatarColor: botProfiles.avatarColor, status: botProfiles.status,
        displayName: botProfiles.displayName, description: botProfiles.description,
      }).from(botProfiles).where(inArray(botProfiles.id, ids)).all() : []).map(row => [row.id, row]));
      const capabilities = chatGroupCapabilities(me);
      const projection = createChatGroupProjection({
        localBot: id => profiles.get(botId(id) ?? ''),
        supportsTopicRename: () => capabilities.supportsTopicRename === true,
        selfId: () => self, selfDeviceId: () => me.deviceId ?? null, assistantActorId: () => groupAssistantId(me),
        canChooseAssistantComputer: () => me.capabilities?.groupAssistantDevice === 1, botId,
        actorHome: id => directory.get(id)?.homeDeviceId, attachmentName: block => chatAttachmentName(block, untitledAttachment),
        attachment: (_room, mediaId, name) => attachmentPlaceholder(mediaId, name),
      });
      return { self, projection, capabilities, localBotId: botId };
    },
    plugin: life => ({
      fetch: (url, init) => hostOutbound.outboundFetch(url, init), putDispatcher: hostOutbound.resolveOutboundDispatcher,
      ownerDataDir: () => ownerScopedUserDataPath(), tempDir: tmpdir, appVersion: () => source.layout.version,
      development: () => !source.layout.packaged, pluginEndpoint: () => endpoints().pluginApiBaseUrl ?? missing(),
      authEndpoint: () => endpoints().authApiBaseUrl, locale: () => Intl.DateTimeFormat().resolvedOptions().locale,
      auth: {
        state: () => ({ isAuthenticated: s.account.authenticated, user: s.accountUser }), realm, accessToken: token,
        refresh: source.refresh, invalidateSession: source.invalidate,
        onChange(listener) {
          life.throwIfAborted();
          const off = s.eventHub.subscribe((event: { type: string }) => { if (event.type === 'auth_changed') listener(); });
          life.addEventListener('abort', () => { off(); }, { once: true });
        },
      },
      session: getActiveAppSession, ownerScopeKey: activeOwnerScopeKey, boundaryPending: isAppSessionBoundaryPending,
      passive: () => life.aborted || !source.current() || !!s.hostWriteRefusal(),
      manager() {
        const { manager } = source.plugins() ?? missing();
        return { list: () => manager.listReadOnly(), inspect: manager.inspect.bind(manager),
          approvedInstallEvidence: manager.approvedInstallEvidence.bind(manager),
          assertContributionReadAvailable: manager.assertContributionReadAvailable.bind(manager) };
      },
      tokenProvider: () => (source.plugins() ?? missing()).authorization.connectionTokens,
      marketApi: () => source.market, isReservedSlug: isReservedConnectionPluginSlug, log: s.hostLog,
      broadcast(channel, payload) {
        if (channel === PLUGIN_PUBLISHER_PROGRESS_CHANNEL || life.aborted || !source.current() || s.hostWriteRefusal()) return 0;
        return s.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: getActiveDataOwnerPushStamp() }) ? 1 : 0;
      },
    }),
    publisherTransfers: {
      onTransfers(transfers) {
        setPluginTransferRoutes(s, transfers);
      },
    },
    contributionHandoff: {
      windowKey: hostWindowKey,
      onTransfers(transfers) {
        setPluginTransferRoutes(s, transfers, 'contribution');
      },
    },
    contributionAccount: {
      boundaryPending: isAppSessionBoundaryPending,
      session: id => s.agentGraph?.maker.getSession(id),
      accountScoped: id => s.inputQueue.isActiveInputAccountScoped(id) === true,
      database: getCurrentDbClientSnapshot,
      helperSurface: resolveHelperSurface,
    },
    help: { maker, autoReview: () => s.agentGraph?.autoReview ?? null },
    ssh: wireRemoteSsh(s),
    issues: {
      plugins: source.plugins, serverApi: s.serverApi,
      platformBaseUrl() {
        const file = path.join(source.layout.configDir, realm() === 'cn' ? 'endpoint.json' : 'endpoint.global.json');
        const manifest = parseClientEndpointManifest(fs.readFileSync(file, 'utf8'));
        return manifest.ok ? manifest.endpoints.githubApiBaseUrl : missing();
      },
    },
    deviceTraffic: {
      log: s.hostLog,
    },
  };
}
