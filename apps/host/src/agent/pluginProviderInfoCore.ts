import type { ProviderView } from '@cindy/model-providers';
import type { GhostProviderInfoRequest } from '@cindy/plugin-protocol';
import {
  readProviderInfo, type ProviderInfoOverview, type ProviderInfoPorts,
} from '../../../desktop/src/main/cindy-brain/providerInfoReadCore.js';
import type { ProviderInfoReading } from '../../../desktop/src/main/cindy-brain/providerInfoSlot.js';
import { peekClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { MENUBAR_BALANCE_SOURCE_ID } from '../../../desktop/src/main/menubar/collect.js';
import { menubarRouteInputs } from '../../../desktop/src/main/menubar/routing.js';
import { readModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { apiKeyPoolMember } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountProviderId, resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { readSessionBoundSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/taskAccount.js';
import { subscriptionUsageFingerprint } from '../../../desktop/src/main/subscription-accounts/usageFingerprint.js';
import { readStoredAccountUsage, readStoredLegacyAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { organizationQuotaBalance, type ClaudeAccountUsageSnapshot } from '../../../desktop/src/main/usage/organizationAccountUsageCore.js';
import { userDataPath } from '../../../desktop/src/main/userDataPath.js';
import type { SubscriptionAccountUsage, SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { readDefaultSubscriptionPoolView, storedUsageToAccountUsage } from '../device-link-usage-plugins.js';

export interface HostProviderInfoSources {
  deviceId(): string | null | undefined;
  listProviders(): Promise<readonly ProviderView[]>;
  organizationQuota(): ClaudeAccountUsageSnapshot | null;
}

export const HOST_PROVIDER_INFO_NOTES = {
  sources: '线路判断与桌面共用 providerInfoReadCore，这里只接 Host 已有的只读记录：供应商列表、订阅池视图、保存的用量、分组设置和组织额度。',
  notReady: '供应商配置还没就绪时不提供端口，插件得到 HOST_NOT_READY，不会把未就绪误报成找不到供应商。',
  connected: '是否已连接以 Host 自己的供应商列表为准。',
  account: 'Host 的任务只用默认登录，不会切到订阅池里的其他账号，所以只回答默认登录的额度。选中的是其他账号时额度不可用。',
  login: '保存的用量带有账号标识。只有与当前登录一致才使用，换过登录后不会报出上一个账号的额度。没有标识的记录无法核对，也不用。Codex 的标识来自供应商列表已在读的同一份登录状态，这里只取标识。',
  engines: '插件引擎只看已有状态。过期时不触发检查。',
  gaps: 'Host 目前没有其他电脑的额度缓存、收到的分享、个人余额、按量余额和可核对的 xAI 额度，也不维护额度大小估算。对应结果为未知、不可用或不返回。',
} as const;

let currentSources: () => HostProviderInfoSources | null = () => null;

export function bindHostProviderInfo(source: () => HostProviderInfoSources | null): void {
  currentSources = source;
}

export function hostProviderInfo(): ((query: GhostProviderInfoRequest) => Promise<ProviderInfoReading | null>) | undefined {
  const sources = currentSources();
  return sources ? query => readProviderInfo(query, hostPorts(sources)) : undefined;
}

function overview(sources: HostProviderInfoSources): ProviderInfoOverview {
  const balance = organizationQuotaBalance(sources.organizationQuota());
  return { input: {
    sources: balance ? [{ kind: 'balance', id: MENUBAR_BALANCE_SOURCE_ID, logoSvg: '', burnPerDay: null, ...balance }] : [],
    routes: menubarRouteInputs(readModelGroupsConfig(), { providers: [], pluginEngines: [], modelName: () => null }),
  } };
}

function connectedPool(providerId: string) {
  const ref = resolveSubscriptionPoolProvider(providerId);
  const pool = ref && readPool(ref.kind);
  return pool && !(pool.disconnected && ref.providerId === ref.kind) ? ref : null;
}

async function readAccounts(providerId: string) {
  return connectedPool(providerId)
    ? (await readDefaultSubscriptionPoolView(providerId, { localView: true })).accounts : null;
}

function ownsDefaultLogin(kind: SubscriptionProvider, providerId: string): boolean {
  if (accountProviderId(kind, 'default') !== providerId) return false;
  const pool = readPool(kind);
  return !pool || pool.accounts.some(account => account.id === 'default') && !(pool.disconnected && providerId === kind);
}

async function loginFingerprint(kind: SubscriptionProvider): Promise<string | undefined> {
  return kind === 'openai'
    ? (await readCodexLocalAuthPreview(userDataPath('codex-home'))).accountKey
    : subscriptionUsageFingerprint(kind, { identity: peekClaudeCliLoginStatus()?.email });
}

async function readLoginUsage(kind: SubscriptionProvider): Promise<SubscriptionAccountUsage | null> {
  const legacyKeys = [kind === 'openai' ? 'codex' : 'claude-code'];
  const saved = [
    await readStoredAccountUsage(kind, 'default', legacyKeys),
    await readStoredLegacyAccountUsage(kind, 'default', legacyKeys),
  ];
  const fingerprint = await loginFingerprint(kind);
  const observedAt = (item: Record<string, unknown>) => Number(item.updatedAt) || 0;
  const [latest] = saved.filter(item => item !== null)
    .filter(item => fingerprint !== undefined && item.accountFingerprint === fingerprint)
    .sort((left, right) => observedAt(right) - observedAt(left));
  return storedUsageToAccountUsage(kind, latest) ?? null;
}

function hostPorts(sources: HostProviderInfoSources): ProviderInfoPorts {
  return {
    deviceId: sources.deviceId,
    overview: () => overview(sources),
    shares: null,
    listProviders: sources.listProviders,
    pluginEngines: () => listPluginEngineViews({ cachedOnly: true }),
    savedCapacity: false,
    payAsYouGo: accountId => apiKeyPoolMember(accountId) !== undefined,
    boundAccount: readSessionBoundSubscriptionAccount,
    async poolSources(providerId) {
      const accounts = await readAccounts(providerId);
      return accounts?.map(account => ({
        id: account.id,
        usable: !account.paused && (account.status === 'ready' || account.status === 'limited'),
        ...(account.apiKey ? { apiConnectionId: account.apiKey.connectionId } : {}),
      })) ?? null;
    },
    async poolUsage(providerId, accountId) {
      const kind = accountId === 'default' && resolveSubscriptionPoolProvider(providerId)?.kind;
      return kind && ownsDefaultLogin(kind, providerId) ? readLoginUsage(kind) : null;
    },
    codexUsage: async () => null,
    claudeUsage: async () => null,
    xaiUsage: async () => null,
    meteredUsage: () => null,
  };
}
