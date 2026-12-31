import { buildProviderShareLink } from '@cindy/device-link';
import { deviceName } from '../../../desktop/src/main/device-link/deviceName.js';
import type { ProviderShareWatchedRequest } from '../../../desktop/src/main/device-link/providerShareHost.js';
import { readOwnedMemberTokenLimitStatus } from '../../../desktop/src/main/device-link/providerShareMemberTokenLimitCore.js';
import { providerShareVisibility } from '../../../desktop/src/main/device-link/providerShareVisibility.js';
import type { ProviderView } from '@cindy/model-providers';
import { readRemoteAgentLimitsState } from '../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { isXaiSubscriptionProviderId } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { PluginEngineView } from '../../../desktop/src/shared/pluginEngines.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import type { RemoteAgentLimitUsage } from '../../../desktop/src/shared/remoteAgentLimits.js';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.js';
import type { HostEnterpriseQuotaReader } from '../agent/enterprise-quota.js';
import type { createHostProviderConfig } from '../agent/provider-config.js';
import type { HostUsageService } from '../agent/usage-service.js';
import type { ShareGateWriter } from '../agent/wave4/providerShareOwnerGateCore.js';
import type { ProviderShareOwnerStateSources } from '../agent/wave4/providerShareOwnerStateLocalCore.js';
import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.js';
import type { SharePolicyAuthority } from '../agent/wave4/providerSharePolicyInputsCore.js';
import { createShareQuotaLogins, type ShareQuotaLoginSources } from '../agent/wave4/providerShareQuotaLoginCore.js';
import type { createHostDeviceLink } from '../device-link.js';
import type { createHostServerApi } from '../server-api.js';
import { createHostShareAttribution, type HostShareAttributionDeps, type HostShareAttributionPolicyInputs } from './provider-share-attribution.js';
import type { wireHostShares } from './provider-share-command.js';
import type { HostProviderShareEvents } from './provider-share-events.js';
import { createHostProviderShareOwnerGate } from './provider-share-owner-gate.js';
import { createHostProviderShareOwnerState } from './provider-share-owner-state.js';

export const HOST_PROVIDER_SHARE_LOCAL_PORTS_NOTES = {
  sources: '模块级的真实存储在这里直接接（成员备注、转分享记录、免打扰窗口、远程模型权限、运行限额）；需要进程实例的来源列为必填端口，由切换单传入，不给默认值。',
  session: '分享会话由参数传入：session 给当前挂接的分享命令，events 给挂在同一会话上的那一个事件实例。属主视图的生命周期、免打扰请求、关注请求、本人用量和属主变更推送都只读它们，没接上或会话已结束时报不可用，不另建会话或状态，也不用空值顶上；属主变更推送是写后通知，会话已摘时不推，也不让已落盘的写报错，与桌面一致。设备链路没起时在跑来宾按空列表算，与桌面一致。',
  sessionHooks: '快速策略的读写与保存后的通知、已收分享的额度与用量由必填的 sessionHooks 提供，即分享会话附属装配的结果：底下是同一份存储和同一个会话，推送、分组通知和同区跨区分流都在那边，这里不另写一份。',
  management: '属主写与转分享经同一个属主闸门，每个写闸只建一份；停转分享运行先过闸门的「决定已保存」检查，再经设备链路的转调口核对属主当前。免打扰窗口与成员备注不另传给事件实例：两边读写的都是闸门配置的那份属主作用域文件。',
  pending: 'onPending 不另推：服务端已生效而本机别名没写成时，withOwnerPost 收尾会刷新属主名单，名单一变，事件实例按名单指纹推一次 OWNED_CHANGED；这里再推，同一次变更就会推两次。',
  quota: '额度动作的登录事实与池用量来自订阅账号事实来源，请求时按需取；事实来源实例为必填端口，必须与分组调度共用同一个。xAI 的登录服务与落盘登录都取自同一份 provider 配置：grok 在一份配置里始终是同一个对象，换了配置就算换过登录；落盘登录用严格读取，读不出时报错，额度按不可用处理。held、holdGeneration 必须与分享会话取同一来源。',
  runHost: 'get-run-limits 与运行限额读写的运行主机取设备链路转调口的 limitUsage；设备链路没起、远程运行主机没建或换了账号时报不可用。同一个转调口始终给同一个运行主机对象，读写前后的身份核对才对得上。',
  reads: 'reads 是两个只读动作的数据来源，形状按 H3 的 ProviderShareStandaloneReadSources；那份合同还没进底座，这里不另立合同，切换单接 H3 时由类型检查核对。',
} as const;

const log = createLogger('provider-share:local-ports');

type DeviceLink = ReturnType<typeof createHostDeviceLink>;
type WireDeps = Parameters<typeof wireHostShares>[0];
type WireInputs = Parameters<typeof wireHostShares>[1];
type Management = ReturnType<NonNullable<WireInputs['management']>>;
type OwnerLifecycle = NonNullable<ReturnType<ProviderShareOwnerStateSources['lifecycle']>>;
type AttributionInput = Pick<HostShareAttributionDeps, 'writer' | 'usage' | 'grant' | 'holdGeneration' | 'isProfileHeld'>;
type Catalog = { providers: ReadonlyArray<{ id: string; models?: Record<string, ReadonlyArray<{ id: string; disabled?: boolean }> | undefined> }> };

type ProviderConfig = Pick<ReturnType<typeof createHostProviderConfig>, 'grok' | 'readStoredXaiLogin'>;

export type HostShareLocalPortsEvents = Pick<HostProviderShareEvents, 'quietRequestIds' | 'watchedRequests'> & {
  reshare: Pick<HostProviderShareEvents['reshare'], 'changed'>;
};

export interface HostShareLocalPortsSources {
  session(): { lifecycle: OwnerLifecycle } | null;
  events(): HostShareLocalPortsEvents | null;
  deviceLink(): Pick<DeviceLink, 'state' | 'getKnownDeviceName' | 'providerShareRuns' | 'abortProviderShareReshare'> | null;
  lastKnownDeviceNames(): Readonly<Record<string, string>>;
  selfDeviceId(): string | null;
  endpoints(): { authApiBaseUrl: string; deviceLinkApiBaseUrl: string; modelAccessApiBaseUrl: string };
  invitationApp(): 'cindy' | 'cindycn' | 'cindydev';
  listProviders(options: { allowSideEffects: false }): Promise<readonly ProviderView[]>;
  catalog(): Catalog;
  pluginEngines: {
    list(): readonly PluginEngineView[];
    listForAdmission(target: { selection: 'all'; providerId: string }): Promise<readonly PluginEngineView[]>;
    remoteUse: { isPluginEngineOfferedToGuests(providerId: string): boolean };
    remoteModelAccess: HostShareAttributionPolicyInputs['remoteModelAccess'];
  };
  remoteInvocationAllowed(providerId: string): boolean;
  shareLinkAllowed?(providerId: string): boolean;
  beforeShareLink?(providerId: string, loadRoute: () => Promise<void>): Promise<void>;
  pricing: { getGatewayModelPricing(): Promise<ModelPricingCatalog | null> };
  usageService(): Pick<HostUsageService, 'readCodexRateLimits'> & HostShareAttributionPolicyInputs['usageService'] | null;
  enterpriseQuota: Pick<HostEnterpriseQuotaReader, 'readSnapshot' | 'readQuotaClear' | 'triggerRefresh'>;
  accountKind(): 'personal' | 'org' | null;
  serverApi: ReturnType<typeof createHostServerApi>;
  accountFacts: ShareQuotaLoginSources['facts'];
  providerConfig(): ProviderConfig | null;
  readProviderGroup(providerId: string): ProviderGroupConfig | null;
  owner(): string;
  held(): boolean;
  holdGeneration(): number;
  pushes: { providerChanged(): void; catalogChanged(providerId: string): void };
  sessionHooks: {
    ownerView: Required<Pick<NonNullable<WireDeps['ownerView']>, 'fastPolicy' | 'fastPolicyChanged'>>;
    guestRead: NonNullable<WireDeps['guestRead']>;
  };
}

const LOOPBACK_CONSOLE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function resolveHostConsoleUrl(authBaseUrl: string, consoleUrlPath: string): string | null {
  try {
    const auth = new URL(authBaseUrl);
    if (auth.username || auth.password) return null;
    if (auth.protocol !== 'https:' && !(auth.protocol === 'http:' && LOOPBACK_CONSOLE_HOSTS.has(auth.hostname.toLowerCase()))) return null;
    if (!consoleUrlPath.startsWith('/') || consoleUrlPath.startsWith('//')) return null;
    return new URL(`/console${consoleUrlPath}`, auth.origin).href;
  } catch {
    return null;
  }
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createHostProviderShareLocalPorts(sources: HostShareLocalPortsSources) {
  const logins = createShareQuotaLogins({
    facts: sources.accountFacts,
    owner: () => sources.owner(),
    held: () => sources.held(),
    holdGeneration: () => sources.holdGeneration(),
    resolve: providerId => resolveSubscriptionPoolProvider(providerId),
    xai: {
      owns: isXaiSubscriptionProviderId,
      login: () => sources.providerConfig()?.grok ?? null,
      stored: providerId => sources.providerConfig()?.readStoredXaiLogin(providerId) ?? null,
    },
  });
  const events = () => session() && sources.events() || unavailable('Provider sharing is not ready on this computer');
  const session = () => sources.session()?.lifecycle ?? null;
  const runs = () => sources.deviceLink()?.providerShareRuns ?? null;
  const runHosts = new WeakMap<object, { limitUsage(): RemoteAgentLimitUsage }>();
  function runHost() {
    const live = runs();
    if (!live?.limitUsage()) return null;
    let host = runHosts.get(live);
    if (!host) {
      host = { limitUsage: () => live.limitUsage() ?? unavailable('Remote tasks are unavailable on this computer') };
      runHosts.set(live, host);
    }
    return host;
  }
  const ownedChanged = () => { sources.events()?.reshare.changed(); };
  let attributed: { policy: NonNullable<ReturnType<typeof createHostShareAttribution>['policy']>; authority: SharePolicyAuthority } | null = null;
  let ownerParty: ProviderShareOwnerStateSources['partyUsage'] | null = null;

  const ownerState = createHostProviderShareOwnerState({
    lifecycle: session,
    activeControllers: () => runs()?.activeControllers() ?? [],
    partyUsage: () => (ownerParty ?? unavailable('Provider sharing is not ready on this computer'))(),
    memberTokenLimit(providerId, memberId) {
      const bound = attributed;
      if (!bound?.authority.lifecycle()) return null;
      return readOwnedMemberTokenLimitStatus(providerId, memberId, {
        readLimit: (provider, member) => sources.pluginEngines.remoteModelAccess.read(provider, member).memberTokenLimit,
        readStatus: (provider, member) => bound.policy.policy.members().tokenLimitStatus(provider, member),
      });
    },
    approvals: {
      quietRequestIds: () => events().quietRequestIds(),
      watchedRequests: () => events().watchedRequests(),
    },
    deviceNames: {
      known: deviceId => sources.deviceLink()?.getKnownDeviceName(deviceId) ?? null,
      lastKnown: () => sources.lastKnownDeviceNames(),
    },
    pricing: sources.pricing,
  });

  const link = {
    remoteControlEnabled: () => sources.deviceLink()?.state().enabled === true,
    remoteInvocationAllowed: (providerId: string) => sources.remoteInvocationAllowed(providerId),
    pluginEngineOffered: (providerId: string) => sources.pluginEngines.remoteUse.isPluginEngineOfferedToGuests(providerId),
    pluginEngineView: (providerId: string) => sources.pluginEngines.list().find(view => view.providerId === providerId),
    listProviders: () => sources.listProviders({ allowSideEffects: false }),
    deviceId: () => sources.selfDeviceId(),
    linkFor: (invitation: string) => buildProviderShareLink(invitation, sources.endpoints().deviceLinkApiBaseUrl, sources.invitationApp()),
  };

  const share = {
    ownerView: {
      share: ownerState.share,
      gatewayPricing: ownerState.gatewayPricing,
      listProviders: link.listProviders,
      ...sources.sessionHooks.ownerView,
    },
    ownerWrite: {
      authEndpoint: () => sources.endpoints().authApiBaseUrl,
      deviceId: () => sources.selfDeviceId(),
      link: { ...link, remoteInvocationAllowed: sources.shareLinkAllowed ?? link.remoteInvocationAllowed },
      ...(sources.beforeShareLink ? { beforeCreate: sources.beforeShareLink } : {}),
    },
    guestRequest: {
      authApiBaseUrl: () => sources.endpoints().authApiBaseUrl,
    },
    reshare: { warn: (message, detail) => { log.warn(message, detail); } },
    custody: {
      isOrgMember: () => sources.accountKind() === 'org',
      authEndpoint: () => sources.endpoints().authApiBaseUrl,
      serverApi: sources.serverApi,
      readiness: {
        remoteControlEnabled: link.remoteControlEnabled,
        remoteInvocationAllowed: link.remoteInvocationAllowed,
        pluginEngineOffered: link.pluginEngineOffered,
        pluginEngineView: link.pluginEngineView,
        listProviders: link.listProviders,
        deviceId: link.deviceId,
      },
      deviceName: () => deviceName(),
      readProviderGroup: sources.readProviderGroup,
      resolveConsoleUrl: async consoleUrlPath => resolveHostConsoleUrl(sources.endpoints().authApiBaseUrl, consoleUrlPath),
      ownedChanged,
      warn: (message, detail) => { log.warn(message, detail); },
    },
    guestRead: sources.sessionHooks.guestRead,
  } satisfies Pick<WireDeps, 'ownerView' | 'ownerWrite' | 'guestRequest' | 'reshare' | 'custody' | 'guestRead'>;

  function policyInputs(authority: SharePolicyAuthority): HostShareAttributionPolicyInputs {
    const endpoints = () => sources.endpoints();
    const usageService = () => sources.usageService() ?? unavailable('Provider usage is unavailable on this computer');
    return {
      lifecycle: () => authority.lifecycle(),
      capture: () => authority.capture(),
      remoteModelAccess: sources.pluginEngines.remoteModelAccess,
      runHost,
      providers: { listProviders: options => sources.listProviders(options) },
      pluginEngines: providerId => sources.pluginEngines.listForAdmission({ selection: 'all', providerId }),
      modelAvailable(providerId, model) {
        const provider = sources.catalog().providers.find(item => item.id === providerId);
        return Object.values(provider?.models ?? {}).some(models => models?.some(item => item.id === model && !item.disabled));
      },
      async revalidateRemoteModelAccess(assertCurrent) {
        assertCurrent();
        await runs()?.revalidateModelAccess();
        assertCurrent();
      },
      ownedChanged,
      catalogChanged: providerId => sources.pushes.catalogChanged(providerId),
      providerChanged: () => sources.pushes.providerChanged(),
      usageService: {
        readClaudeSubscription: (...args) => usageService().readClaudeSubscription(...args),
        readCodexRateLimits: (...args) => usageService().readCodexRateLimits(...args),
        readXaiSubscription: (...args) => usageService().readXaiSubscription(...args),
      },
      enterpriseQuota: sources.enterpriseQuota,
      serverApi: sources.serverApi,
      accountKind: () => sources.accountKind(),
      modelAccessApiBaseUrl: () => endpoints().modelAccessApiBaseUrl,
      deviceLinkApiBaseUrl: () => endpoints().deviceLinkApiBaseUrl,
      quotaGeneration: logins.quotaGeneration,
      prepareLogin: logins.prepareLogin,
      standaloneLogin: logins.standaloneLogin,
      subscriptionLogin: logins.subscriptionLogin,
      subscriptionUsage: logins.subscriptionUsage,
    };
  }

  function attribution(base: Omit<HostShareAttributionDeps, keyof AttributionInput | 'policy'>) {
    return (input: AttributionInput, authority: SharePolicyAuthority) => {
      const created = createHostShareAttribution({ ...base, ...input, policy: policyInputs(authority) });
      ownerParty = created.ownerState.partyUsage;
      if (created.policy) attributed = { policy: created.policy, authority };
      return created;
    };
  }

  const gates = new WeakMap<ShareGateWriter, Management>();
  function management(writer: ShareGateWriter): Management {
    const existing = gates.get(writer);
    if (existing) return existing;
    const { gate } = createHostProviderShareOwnerGate({
      writer,
      abortRuns: async (match, key) => { await sources.deviceLink()?.abortProviderShareReshare(match, key); },
    });
    const created: Management = {
      gate,
      onPending: () => undefined,
      create: input => createProviderShareOwnerWriteLocal(input),
    };
    gates.set(writer, created);
    return created;
  }

  const reads = {
    visibility: providerShareVisibility,
    limits: { read: readRemoteAgentLimitsState },
    runHost,
  };

  return {
    share,
    attribution,
    management,
    reads,
    close: () => logins.close(),
  };
}

export type HostProviderShareLocalPorts = ReturnType<typeof createHostProviderShareLocalPorts>;
