import { MAX_PROVIDER_SHARE_QUOTA_ACCOUNTS } from '../../shared/providerShareInsights.js';
import type {
  ProviderShareQuotaAccount,
  ProviderShareQuotaAccountResult,
} from '../../shared/providerShareInsights.js';
import {
  MAX_SUBSCRIPTION_ACCOUNTS,
} from '../../shared/subscriptionAccounts.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getAuthState } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { readPluginEnginePrefs } from '../maker-host/plugin-engine-prefs-store.js';
import { readPluginEnginePoolAccountUsages } from '../plugin-engine-accounts/runtime.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { invokeProviderManagement } from '../provider-group/managementClient.js';
import { readProviderGroup } from '../provider-group/store.js';
import { readSubscriptionPoolAccountUsages } from '../subscription-accounts/runtime.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import {
  readClaudeAccountUsageSnapshot,
  readClaudeAccountQuotaClear,
  triggerClaudeAccountUsageRefresh,
} from '../usage/claudeAccountUsage.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  readClaudeSubscriptionUsageSnapshotForDeviceLink,
  readXaiSubscriptionUsageSnapshotForDeviceLink,
  readCodexRateLimitsForHost,
} from '../maker-ipc/usage.js';
import { remoteBackgroundInvoke } from './index.js';
import {
  createProviderShareQuotaAccounts,
  emptyProviderShareQuotaAccount,
  PROVIDER_SHARE_QUOTA_UNAVAILABLE_CACHE_MS,
  sanitizeProviderShareQuotaWindowModels,
} from './providerShareQuotaAccountCore.js';

const GROUP_FRESH_MS = 15_000;
const empty = emptyProviderShareQuotaAccount;
const sanitizeWindowModels = sanitizeProviderShareQuotaWindowModels;

const quotaAccounts = createProviderShareQuotaAccounts({
  captureManagement: () => captureProviderManagementScope(),
  scopeKey: () => JSON.stringify([activeOwnerScopeKey(),
    getClientEndpoint('deviceLinkApiBaseUrl'), getClientEndpoint('modelAccessApiBaseUrl')]),
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  pluginEngineSuspended: (key) => readPluginEnginePrefs(key).suspended === true,
  pluginEnginePoolUsages: (providerId) => readPluginEnginePoolAccountUsages(providerId),
  subscriptionPoolUsages: (providerId) => readSubscriptionPoolAccountUsages(providerId),
  claudeSubscriptionUsage: (...input) => readClaudeSubscriptionUsageSnapshotForDeviceLink(...input),
  xaiSubscriptionUsage: (providerId) => readXaiSubscriptionUsageSnapshotForDeviceLink(providerId),
  codexRateLimits: (providerId) => readCodexRateLimitsForHost(providerId),
  personalCloudMember: () => {
    const auth = getAuthState();
    return auth.mode === 'cloud' && auth.user?.membershipKind === 'personal';
  },
  creditUsage: () => serverApiFetch<unknown>('/api/model-access/credit-usage', {
    timeoutMs: 20_000,
    redactErrorDetails: true,
    baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
  }),
  refreshClaudeAccountUsage: (force) => triggerClaudeAccountUsageRefresh(force),
  claudeAccountUsage: () => readClaudeAccountUsageSnapshot(),
  claudeAccountQuotaClear: () => readClaudeAccountQuotaClear(),
  now: () => Date.now(),
});

export function readProviderShareQuotaAccount(providerId: string): Promise<ProviderShareQuotaAccount> {
  return quotaAccounts.account(providerId);
}

export function readProviderShareQuotaAccounts(providerId: string): Promise<ProviderShareQuotaAccount[]> {
  return quotaAccounts.accounts(providerId);
}

function readShareGroup(providerId: string) {
  return pluginEngineKeyFromProviderId(providerId) ? null : readProviderGroup(providerId);
}

async function readGroupQuota(providerId: string) {
  const assertCurrent = captureProviderManagementScope();
  const group = readShareGroup(providerId);
  if (!group) {
    const accounts = await readProviderShareQuotaAccounts(providerId);
    return { group: accounts.length > 1, partial: false, accounts };
  }
  const accounts: ProviderShareQuotaAccount[] = [];
  const ownMembers = group.members.filter((member) => member.kind !== 'share');
  for (let offset = 0; offset < ownMembers.length; offset += 3) {
    assertCurrent();
    accounts.push(
      ...(await Promise.all(
        ownMembers.slice(offset, offset + 3).map(async (member) => {
          if (member.kind === 'local' || !member.agentDeviceId)
            return readProviderShareQuotaAccounts(member.providerId);
          try {
            const raw = (await invokeProviderManagement(
              remoteBackgroundInvoke,
              member.agentDeviceId,
              {
                action: 'manage-share',
                command: { action: 'quota-account', providerId: member.providerId },
              },
            )) as ProviderShareQuotaAccountResult;
            return Array.isArray(raw?.accounts) && raw.accounts.length > 0
              ? raw.accounts.slice(0, MAX_SUBSCRIPTION_ACCOUNTS).map(sanitizeQuotaAccount)
              : [sanitizeQuotaAccount(raw)];
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            return [
              empty(
                /UNSUPPORTED_CAPABILITY|CHANNEL_NOT_ALLOWED/.test(message)
                  ? 'needs-update'
                  : /OFFLINE|NOT_CONNECTED|LINK_NOT_OPEN/.test(message)
                    ? 'offline'
                    : 'unavailable',
              ),
            ];
          }
        }),
      )).flat(),
    );
  }
  assertCurrent();
  if (JSON.stringify(group) !== JSON.stringify(readShareGroup(providerId)))
    throwIpcError('PRECONDITION_FAILED', 'Provider group changed');
  return {
    group: true,
    partial:
      ownMembers.length !== group.members.length ||
      accounts.length > MAX_PROVIDER_SHARE_QUOTA_ACCOUNTS,
    accounts: accounts.slice(0, MAX_PROVIDER_SHARE_QUOTA_ACCOUNTS),
  };
}

export function readProviderShareQuotaAccountResult(providerId: string): Promise<ProviderShareQuotaAccountResult> {
  return quotaAccounts.result(providerId);
}

function sanitizeQuotaAccount(raw: ProviderShareQuotaAccount): ProviderShareQuotaAccount {
  if (
    !raw ||
    !['ready', 'unsupported', 'unavailable', 'offline', 'needs-update', 'unlimited'].includes(
      raw.state,
    ) ||
    !Array.isArray(raw.windows)
  )
    return empty('unavailable');
  const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  const balance = raw.balance;
  return {
    state: raw.state,
    updatedAt: finite(raw.updatedAt) ? raw.updatedAt : null,
    windows: raw.windows
      .slice(0, 32)
      .filter(
        (window) =>
          window &&
          ['session', 'week', 'scoped'].includes(window.kind) &&
          finite(window.remainingPercent),
      )
      .map((window) => {
        const models = sanitizeWindowModels(window.models);
        return {
          kind: window.kind,
          label: typeof window.label === 'string' ? window.label.slice(0, 128) : null,
          remainingPercent: Math.min(100, Math.max(0, window.remainingPercent)),
          resetsAt: finite(window.resetsAt) ? window.resetsAt : null,
          windowMinutes: finite(window.windowMinutes) ? window.windowMinutes : null,
          ...(models !== undefined ? { models } : {}),
        };
      }),
    balance:
      balance && finite(balance.remaining) && ['USD', 'CNY'].includes(balance.currency)
        ? {
            remaining: balance.remaining,
            total: finite(balance.total) ? balance.total : null,
            currency: balance.currency,
            resetsAt: finite(balance.resetsAt) ? balance.resetsAt : null,
            pools: Array.isArray(balance.pools)
              ? balance.pools
                  .slice(0, 3)
                  .filter(
                    (pool) =>
                      pool &&
                      ['plan', 'purchased', 'promotional'].includes(pool.kind) &&
                      finite(pool.remaining),
                  )
                  .map((pool) => ({
                    kind: pool.kind,
                    remaining: pool.remaining,
                    total: finite(pool.total) ? pool.total : null,
                  }))
              : [],
          }
        : null,
  };
}

export async function readProviderShareQuota(providerId: string) {
  const scope = quotaAccounts.captureScope();
  const { assertCurrent } = scope;
  const config = JSON.stringify(readShareGroup(providerId));
  const key = JSON.stringify([providerId, config]);
  const { value: result } = await quotaAccounts.reader.read(
    {
      ...scope,
      freshForMs: GROUP_FRESH_MS,
      validForMs: GROUP_FRESH_MS,
      remainingTrustMs: (value) =>
        (value as { accounts: ProviderShareQuotaAccount[] }).accounts.some(
          (account) => account.state === 'unavailable',
        )
          ? PROVIDER_SHARE_QUOTA_UNAVAILABLE_CACHE_MS
          : GROUP_FRESH_MS,
    },
    `group:${key}`,
    () => readGroupQuota(providerId),
  ).catch((error) => {
    assertCurrent();
    throw error;
  });
  assertCurrent();
  if (config !== JSON.stringify(readShareGroup(providerId)))
    throwIpcError('PRECONDITION_FAILED', 'Provider group changed');
  return result;
}
