import { join } from 'node:path';
import { readMarketUpdateAttention } from '../../plugins/marketServiceOwner.js';
import type { WorktreesServices } from './worktrees.js';
import type { createHostAgentHandoffPending } from '../../agent/handoff-pending.ts';
import type { createHostGhostsIpcService } from '../../plugins/ghosts-ipc-service.js';
import type { hostRuntimeLayout } from '../../runtime-layout.mjs';
import type { createSkillhubMarketFetcher } from '../../skills/skillhub-ipc-service.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../../desktop/src/main/device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.ts';
import { readModelDisableOverrides } from '../../../../desktop/src/main/maker-host/model-disable-store.js';
import { getNewTaskDraftSelection } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { listPluginEngineViews } from '../../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { isCindyLearnSkillEnabled } from '../../../../desktop/src/main/skillhub/activationPreferences.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { PluginTransferReader } from '../../agent/wave4/plugin43/transfers.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { PluginNativeUiDocument } from '../../plugins/pluginNativeUiCore.js';

type PluginTransferRole = 'publisher' | 'contribution';
const pluginTransferSlots = new WeakMap<object, Map<PluginTransferRole, PluginTransferReader>>();

function transferSlotFor(services: object) {
  let slot = pluginTransferSlots.get(services);
  if (!slot) {
    slot = new Map();
    pluginTransferSlots.set(services, slot);
  }
  return slot;
}

export function setPluginTransferRoutes(
  services: object, transfers: PluginTransferReader | null, role: PluginTransferRole = 'publisher',
): void {
  const slot = transferSlotFor(services);
  if (transfers) slot.set(role, transfers);
  else slot.delete(role);
}

const TRANSFER_METHOD_ROLES = {
  'plugin.publisherStatus': 'publisher',
  'plugin.contributionStatus': 'contribution',
} as const satisfies Record<Parameters<PluginTransferReader['owns']>[0], PluginTransferRole>;

export function pluginTransferRoutes(services: object): PluginTransferReader | undefined {
  const slot = transferSlotFor(services);
  if (slot.size === 0) return undefined;
  const owner = (method: Parameters<PluginTransferReader['owns']>[0]) => {
    const reader = slot.get(TRANSFER_METHOD_ROLES[method]);
    return reader?.owns(method) ? reader : undefined;
  };
  return {
    owns: method => Boolean(owner(method)),
    readTransfer: (method, id, ctx) => (owner(method) ?? missingTransferOwner()).readTransfer(method, id, ctx),
  };
}

function missingTransferOwner(): never {
  throw new Error('No plugin transfer executor owns this method');
}

export interface PluginsServices extends Pick<SharedWiringServices,
  'account' | 'accountUser' | 'agentGraph' | 'currentGateway'
  | 'inputQueue' | 'insertSessionMessage' | 'listProviders'
  | 'hostLog' | 'runtime' | 'serverApi' | 'taskWriteAdmission' | 'captureWave4' | 'captureDocument' | 'targetedConfirmations'
>, Pick<WorktreesServices, 'plugins'> {
  readonly canPublishSkillhub: () => boolean;
  readonly ghostsIpcService: ReturnType<typeof createHostGhostsIpcService>;
  readonly layout: ReturnType<typeof hostRuntimeLayout>;
  readonly pendingHandoff: ReturnType<typeof createHostAgentHandoffPending>;
  readonly recoverSkillInstalls: NonNullable<HostAssemblySources['learn']>['recoverInstalls'] | undefined;
  readonly sessionDraftPorts: NonNullable<HostAssemblySources['learn']>['sessions'];
  readonly skillhubMarketFetch: ReturnType<typeof createSkillhubMarketFetcher>;
}

export function pluginLifecycleEnvironment(ports: Pick<PluginsServices, 'plugins' | 'hostLog' | 'layout' | 'account' | 'accountUser'>) {
  return () => {
    const runtime = ports.plugins;
    if (!runtime) return null;
    return {
      runtime, log: ports.hostLog, packaged: ports.layout.packaged,
      seedRoots: () => ['official', 'xd'].map(kind => join(ports.layout.builtinGhostsDir, kind)),
      provisionIdentity: () => {
        const user = ports.account.authenticated ? ports.accountUser : null;
        return user?.id === runtime.ownerId ? { userId: user.id, email: user.email } : null;
      },
    };
  };
}

export type PluginUiServices = Pick<SharedWiringServices, 'captureDocument' | 'targetedConfirmations'> & Pick<WorktreesServices, 'plugins'>;

function pluginUiUnavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'MCP_APP_VIEW_UNAVAILABLE');
}

export function createPluginUiSubscriber(s: PluginUiServices) {
  return function subscribePluginUi(args: readonly unknown[], request: HostIpcHandlerContext) {
    if (request.caller !== 'local' || !request.nativeHostInstance || !request.callerDocument ||
        !request.registerReplyCheck || getDeviceLinkInvokeContext()) pluginUiUnavailable();
    const runtime = s.plugins;
    const broker = s.targetedConfirmations;
    if (!runtime?.current() || !broker?.sendPluginUiToDocument) pluginUiUnavailable();
    const scope = s.captureDocument(request) ?? pluginUiUnavailable();
    const { registration } = scope;
    if (registration.document !== request.callerDocument || !broker.acceptsPluginUi(registration)) pluginUiUnavailable();
    const document: PluginNativeUiDocument = {
      key: registration, owner: registration.owner, signal: registration.signal,
      assertCurrent() {
        if (registration.signal.aborted || s.plugins !== runtime || !runtime.current() || s.targetedConfirmations !== broker ||
            !broker.acceptsPluginUi(registration)) pluginUiUnavailable();
      },
      send: (epoch, updates) => broker.sendPluginUiToDocument(registration, { epoch, updates }),
    };
    scope.assertCurrent();
    document.assertCurrent();
    const body = args[0] as { epoch?: unknown; entries?: unknown } | null;
    return runtime.nativeUi.subscribe(document, body?.epoch, body?.entries);
  };
}

export function wirePlugins(ports: PluginsServices) {
  return {
    pluginLifecycleEnvironment: pluginLifecycleEnvironment(ports),
    canPublishSkillhub: ports.canPublishSkillhub,
    listUpdateAttention: () => readMarketUpdateAttention(ports.plugins),
    captureCachedServerIconOperation: (request: Parameters<PluginsServices['captureWave4']>[0]) =>
      ports.captureWave4(request)?.operation('accountMarket', 'plugin-market:cached-server-icon') ?? null,
    learn: {
      readOwnerStamp: ports.taskWriteAdmission.readOwnerStamp, isOwnerBoundaryPending: ports.taskWriteAdmission.isOwnerBoundaryPending,
      profileHoldGeneration: ports.taskWriteAdmission.profileHoldGeneration,
      getDatabase: getCurrentDbClientSnapshot, inputQueue: ports.inputQueue, maker: () => ports.agentGraph?.maker ?? null,
      isReady: () => ports.runtime.state === 'ready' && !!ports.agentGraph, isEnabled: isCindyLearnSkillEnabled,
      listProviders: ports.listProviders, readGateway: ports.currentGateway,
      readOwnerScopeKey: activeOwnerScopeKey, readDraft: getNewTaskDraftSelection,
      listPluginEngines: listPluginEngineViews, readModelDisableOverrides,
      market: ports.skillhubMarketFetch, pendingHandoff: ports.pendingHandoff, insertMessage: ports.insertSessionMessage,
      sessions: ports.sessionDraftPorts,
      recoverInstalls: owner => ports.recoverSkillInstalls?.(owner), broadcastWindow: tapWindowBroadcast,
    },
    pluginAuthor: {
      fetch: ports.serverApi,
      pluginBaseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').pluginApiBaseUrl ?? '',
      authBaseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').authApiBaseUrl,
      clientVersion: () => ports.layout.version,
      ownerKey: () => {
        if (isAppSessionBoundaryPending()) return null;
        const user = ports.account.authenticated ? ports.accountUser : null;
        if (!user || user.membershipKind !== 'org' || !user.orgId) return null;
        return JSON.stringify([activeOwnerScopeKey(), ports.account.realm ?? resolveHostRegion(), user.id, user.orgId]);
      },
      get transfers() {
        return pluginTransferRoutes(ports);
      },
    },
    getGhostsIpcService: () => ports.ghostsIpcService,
    subscribePluginUi: createPluginUiSubscriber(ports),
  } satisfies Partial<HostAssemblySources>;
}
