import { WebSocket } from 'ws';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { listPluginEngineViewsForAdmission } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import type { User as AccountUser } from '../../../desktop/src/shared/authUser.js';
import type { createHostCodexRuntime } from '../agent/codex-runtime.js';
import type { createHostModelGroups } from '../agent/model-groups.js';
import type { createHostAgentGraph } from '../agent/runtime.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { hostPackageRegion } from '../auth/region-policy.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import { createHostWebSocketAgent, hostOutbound } from '../outbound.mjs';
import { readHostDeviceName } from '../platform/machine-status.js';
import { createHostProviderShareCutover, type HostProviderShareCutover, type HostProviderShareCutoverDeps } from './provider-share-cutover.js';
import type { HostShareAccess } from './provider-share-deletion.js';
import { attachProviderShareDirectory } from './wiring/provider-directory.js';
import { attachProviderShareEntry } from './wiring/provider-share.js';
import type { SharedWiringServices } from './wiring/services.js';

export const HOST_PROVIDER_SHARE_CUTOVER_PRODUCTION_NOTES = {
  role: '分享切换的生产接线。固定来源（账号、端点、目录、推送、网络）在这里取自 Host 共享服务，main.ts 只交出随账号重建的那几个实例和建链路的函数。',
  prerequisites: '排在分组切换之后。groupOwner 取分组切换（provider-group-cutover）的进程级属主，在第一次 begin() 之前就已建好；合同没登记分组通道时它是 null，分享不会启动。',
  catalog: '保存和查询共享范围前，按目标供应商刷新一次账号动态模型目录，与桌面一致；插件引擎还没建好或已经收走时按没有这个引擎处理。',
} as const;

type Deps = HostProviderShareCutoverDeps;
type PluginEngines = Omit<NonNullable<ReturnType<Deps['pluginEngines']>>, 'listForAdmission'>;

export type HostProviderShareCutoverServices = Deps['directoryServices'] & Omit<Deps['boundaryServices'], 'inputQueue'> & Pick<SharedWiringServices,
  'currentGateway' | 'inputQueue' | 'listProviders' | 'profileDir' | 'runtime' | 'serverApi' | 'sessionControlAdmission'> & {
  readonly accountUser: AccountUser | null;
  readonly agentGraph: ReturnType<typeof createHostAgentGraph> | null;
  readonly eventHub: SharedWiringServices['eventHub'];
  readonly hostModelGroups: Pick<ReturnType<typeof createHostModelGroups>, 'refresh'>;
  readonly hostProviderBindings: Pick<Deps, 'readProviderGroupBinding'>;
  readonly hostProviderGroups: { readProviderGroup: Deps['readGroup'] };
  readonly layout: { readonly version: string };
  readonly providerConfig: ReturnType<Deps['providerConfig']>;
};

export interface HostProviderShareCutoverRuntime extends Pick<Deps,
  'availabilityPolicy' | 'buildLink' | 'credentials' | 'deviceLink' | 'enterpriseQuota' | 'groupOwner' | 'onDesktopSettingsCommitted' | 'onSharingChanged' | 'pricing' | 'usageService'> {
  fastPolicies(): Pick<ReturnType<typeof createHostCodexRuntime>['fastPolicies'], 'createSubscriptionFastPolicy'>;
  confirmations(): Pick<ReturnType<typeof createHostConfirmations>, 'captureDocument'> | null;
  pluginEngines(): PluginEngines | null;
  remoteAccess(): HostShareAccess & { isRemoteProviderInvocationAllowed(providerId: string): boolean; remoteProviderAccessEpoch(providerId: string): string } | null;
}

const openSocket = async (url: string, options: { headers?: Record<string, string> } = {}) =>
  new WebSocket(url, { ...options, agent: await createHostWebSocketAgent(url) });

export function wireHostProviderShareCutover(services: HostProviderShareCutoverServices, runtime: HostProviderShareCutoverRuntime): HostProviderShareCutover {
  const { inputQueue, profileDir } = services;

  function announce(payload: { providerId?: string }): void {
    const ownerStamp = getActiveDataOwnerPushStamp();
    services.eventHub.publish({ type: 'plugin_push', channel: MAKER_PUSH.PROVIDER_CHANGED, payload, ownerStamp });
    tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, payload, ownerStamp);
  }

  const cutover = createHostProviderShareCutover({
    profile: profileDir,
    userDataDir: profileDir,
    sessionControl: services.sessionControlAdmission,
    captureDocument: (caller, owner, delivery) => runtime.confirmations()?.captureDocument(caller, owner, delivery) ?? null,
    directoryServices: services,
    boundaryServices: {
      profileDir,
      get account() { return services.account; },
      get currentDeviceId() { return services.currentDeviceId; },
      eventHub: services.eventHub,
      profileHolds: services.profileHolds,
      profileWritableListeners: services.profileWritableListeners,
      inputQueue: {
        isHeldForDesktop: () => Boolean(inputQueue.isHeldForDesktop()),
        profileHoldGeneration: () => Number(inputQueue.profileHoldGeneration()),
      },
    },
    onDesktopSettingsCommitted: runtime.onDesktopSettingsCommitted,
    onWritable(listener) {
      services.profileWritableListeners.add(listener);
      return () => { services.profileWritableListeners.delete(listener); };
    },
    publish(event) {
      services.eventHub.publish(event);
      tapWindowBroadcast(event.channel, event.payload, event.ownerStamp);
    },
    deviceLink: runtime.deviceLink,
    buildLink: runtime.buildLink,
    groupOwner: runtime.groupOwner,
    ...(runtime.onSharingChanged ? { onSharingChanged: runtime.onSharingChanged } : {}),
    realm: () => (services.account.realm === 'cn' || services.account.realm === 'global' ? services.account.realm : null),
    selfDeviceId: () => services.currentDeviceId,
    userId: () => services.accountUser?.id ?? null,
    displayName: readHostDeviceName,
    appVersion: () => services.layout.version,
    invitationApp: () => (hostPackageRegion() === 'cn' ? 'cindycn' : 'cindy'),
    accountKind: () => (services.accountUser ? services.accountUser.membershipKind === 'org' ? 'org' : 'personal' : null),
    endpoints(realm) {
      const found = readAuthEndpoints(realm);
      return {
        authApiBaseUrl: found.authApiBaseUrl ?? '',
        deviceLinkApiBaseUrl: found.deviceLinkApiBaseUrl ?? '',
        modelAccessApiBaseUrl: found.modelAccessApiBaseUrl ?? '',
        agentNetApiBaseUrl: found.agentNetApiBaseUrl ?? null,
      };
    },
    serverApi: services.serverApi,
    listProviders: async () => (await services.listProviders({ gateway: services.currentGateway(), ownerId: services.runtime.owner })).providers,
    catalog: () => services.agentGraph?.modelContext.getSelectableCatalog() ?? getActiveCatalog(),
    pluginEngines() {
      const engines = runtime.pluginEngines();
      return engines && {
        list: () => engines.list(),
        listForAdmission: async target => runtime.pluginEngines() === engines ? listPluginEngineViewsForAdmission(target) : [],
        remoteUse: engines.remoteUse,
        remoteModelAccess: engines.remoteModelAccess,
      };
    },
    remoteInvocationAllowed: id => runtime.remoteAccess()?.isRemoteProviderInvocationAllowed(id) ?? false,
    remoteProviderEpoch: id => runtime.remoteAccess()?.remoteProviderAccessEpoch(id) ?? '',
    shareAccess: runtime.remoteAccess,
    pricing: runtime.pricing,
    usageService: runtime.usageService,
    enterpriseQuota: runtime.enterpriseQuota,
    providerConfig: () => services.providerConfig,
    maker: () => services.agentGraph?.maker ?? null,
    credentials: runtime.credentials,
    availabilityPolicy: runtime.availabilityPolicy,
    refreshModelCatalog: () => services.hostModelGroups.refresh(),
    readGroup: providerId => services.hostProviderGroups.readProviderGroup(providerId),
    readProviderGroupBinding: id => services.hostProviderBindings.readProviderGroupBinding(id),
    createFastModePolicy: (sessionId, providerId, requireGroupPolicy) =>
      runtime.fastPolicies().createSubscriptionFastPolicy(sessionId, providerId, requireGroupPolicy),
    pushes: { providerChanged: () => announce({}), catalogChanged: providerId => announce({ providerId }) },
    fetch: (input, init) => hostOutbound.outboundFetch(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init),
    createWebSocket: (url, headers) => openSocket(url, { headers }),
    createVaultWebSocket: openSocket,
    peerSocket: (url, headers) => openSocket(url, { headers }),
  });
  attachProviderShareEntry(services, cutover.entry);
  attachProviderShareDirectory(services, cutover.directory);
  return cutover;
}

export function ownedDeviceLink(link: { stop(): Promise<void> }, current: () => unknown, release: () => void, retire: () => void) {
  let stopped = false;
  return {
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      try {
        if (current() === link) release();
        retire();
      } finally {
        await link.stop();
      }
    },
  };
}
