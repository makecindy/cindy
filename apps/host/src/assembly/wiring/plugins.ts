import { join } from 'node:path';
import type { WorktreesServices } from './worktrees.js';
import type { createHostAgentHandoffPending } from '../../agent/handoff-pending.ts';
import type { createHostGhostsIpcService } from '../../plugins/ghosts-ipc-service.js';
import type { hostRuntimeLayout } from '../../runtime-layout.mjs';
import type { createSkillhubMarketFetcher } from '../../skills/skillhub-ipc-service.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../../desktop/src/main/device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.ts';
import { getNewTaskDraftSelection } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { admitLocalPluginEngineSwitchTarget } from '../../../../desktop/src/main/maker-ipc/pluginEngineLocalAdmission.js';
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
import type { createHostPluginGateway } from '../../plugins/gateway.js';
import { throwMcpAppFailure } from '../../../../desktop/src/main/mcp-apps/ipcFailure.js';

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

type PluginGateway = ReturnType<typeof createHostPluginGateway>;

export interface PluginsServices extends Pick<SharedWiringServices,
  'account' | 'accountUser' | 'agentGraph' | 'currentGateway'
  | 'inputQueue' | 'insertSessionMessage' | 'listProviders'
  | 'hostLog' | 'hostWriteRefusal' | 'runtime' | 'serverApi' | 'taskWriteAdmission' | 'captureWave4' | 'captureDocument' | 'targetedConfirmations'
>, Pick<WorktreesServices, 'plugins'> {
  readonly canPublishSkillhub: () => boolean;
  readonly ghostsIpcService: ReturnType<typeof createHostGhostsIpcService>;
  readonly layout: ReturnType<typeof hostRuntimeLayout>;
  readonly pendingHandoff: ReturnType<typeof createHostAgentHandoffPending>;
  readonly pluginGateway?: Pick<PluginGateway, 'customMcp' | 'windowApps'> | null;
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

export type PluginUiServices = { readonly pluginGateway?: Pick<PluginGateway, 'windowApps'> | null } & Pick<SharedWiringServices, 'captureDocument' | 'targetedConfirmations' | 'hostWriteRefusal'> & Pick<WorktreesServices, 'plugins'>;

function pluginUiUnavailable(code = 'MCP_APP_VIEW_UNAVAILABLE'): never {
  return throwIpcError('PRECONDITION_FAILED', code);
}

function capturePluginUiWindow(s: PluginUiServices, request: HostIpcHandlerContext, sideWindow = false) {
  if (request.caller !== 'local' || !request.nativeHostInstance || !request.callerDocument ||
      !request.registerReplyCheck || getDeviceLinkInvokeContext()) pluginUiUnavailable();
  const runtime = s.plugins;
  const broker = s.targetedConfirmations;
  if (!runtime?.current() || !broker?.sendPluginUiToDocument) pluginUiUnavailable();
  const scope = s.captureDocument(request) ?? pluginUiUnavailable();
  const { registration } = scope;
  const accepted = () => broker.acceptsPluginUi(registration) || (sideWindow && broker.documentConnectionId(registration) !== null);
  if (registration.document !== request.callerDocument || !accepted()) pluginUiUnavailable();
  const assertCurrent = () => {
    if (registration.signal.aborted || s.plugins !== runtime || !runtime.current() || s.targetedConfirmations !== broker ||
        !accepted()) pluginUiUnavailable();
  };
  scope.assertCurrent();
  assertCurrent();
  return { runtime, broker, registration, assertCurrent };
}

export function createPluginDraftCheck(s: PluginUiServices) {
  return function checkPluginDraft(args: readonly unknown[], request: HostIpcHandlerContext) {
    if (s.hostWriteRefusal()) pluginUiUnavailable('MCP_APP_HOST_BUSY');
    const { runtime, registration, assertCurrent } = capturePluginUiWindow(s, request);
    assertCurrent();
    return runtime.nativeUi.checkDraft(registration, args);
  };
}

export function createPluginUiSubscriber(s: PluginUiServices) {
  return function subscribePluginUi(args: readonly unknown[], request: HostIpcHandlerContext, supportsDraftAppend: boolean) {
    const { runtime, broker, registration, assertCurrent } = capturePluginUiWindow(s, request);
    const document: PluginNativeUiDocument = {
      key: registration, owner: registration.owner, signal: registration.signal, assertCurrent,
      send: (epoch, updates) => broker.sendPluginUiToDocument(registration, { epoch, updates }),
    };
    const body = args[0] as { epoch?: unknown; entries?: unknown } | null;
    return runtime.nativeUi.subscribe(document, body?.epoch, body?.entries, supportsDraftAppend);
  };
}

export function createPluginUiAppInvoker(s: PluginUiServices) {
  return async function invokePluginUiApp(args: readonly unknown[], request: HostIpcHandlerContext): Promise<unknown> {
    if (s.hostWriteRefusal()) pluginUiUnavailable('MCP_APP_HOST_BUSY');
    const { action, sideWindow } = args[0] as { action: string; sideWindow: boolean };
    const { broker, registration, assertCurrent } = capturePluginUiWindow(s, request, sideWindow);
    const apps = s.pluginGateway?.windowApps ?? pluginUiUnavailable();
    try {
      return await apps.invoke({ key: registration, signal: registration.signal, assertCurrent,
        send: (channel, payload) => broker.sendPromptToDocument(registration, channel, payload) }, args[0]);
    } catch (error) {
      if (action === 'poll' && s.hostWriteRefusal()) pluginUiUnavailable('MCP_APP_HOST_BUSY');
      throwMcpAppFailure(error);
    }
  };
}

export function wirePlugins(ports: PluginsServices) {
  return {
    pluginLifecycleEnvironment: pluginLifecycleEnvironment(ports),
    canPublishSkillhub: ports.canPublishSkillhub,
    captureCachedServerIconOperation: (request: Parameters<PluginsServices['captureWave4']>[0]) =>
      ports.captureWave4(request)?.operation('accountMarket', 'plugin-market:cached-server-icon') ?? null,
    learn: {
      readOwnerStamp: ports.taskWriteAdmission.readOwnerStamp, isOwnerBoundaryPending: ports.taskWriteAdmission.isOwnerBoundaryPending,
      profileHoldGeneration: ports.taskWriteAdmission.profileHoldGeneration,
      getDatabase: getCurrentDbClientSnapshot, inputQueue: ports.inputQueue, maker: () => ports.agentGraph?.maker ?? null,
      isReady: () => ports.runtime.state === 'ready' && !!ports.agentGraph, isEnabled: isCindyLearnSkillEnabled,
      listProviders: ports.listProviders, readGateway: ports.currentGateway,
      readOwnerScopeKey: activeOwnerScopeKey, readDraft: getNewTaskDraftSelection,
      admitPluginEngine: admitLocalPluginEngineSwitchTarget,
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
    checkPluginDraft: createPluginDraftCheck(ports),
    subscribePluginUi: createPluginUiSubscriber(ports),
    invokePluginUiApp: createPluginUiAppInvoker(ports),
  } satisfies Partial<HostAssemblySources>;
}
