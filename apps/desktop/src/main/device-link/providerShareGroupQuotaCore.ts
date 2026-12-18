import { scrubSharedQuotaLabel } from '@cindy/device-link';
import { MAX_PROVIDER_SHARE_QUOTA_ACCOUNTS, PROVIDER_SHARE_CAPACITY_TIER } from '../../shared/providerShareInsights.js';
import type {
  ProviderShareQuotaAccount,
  ProviderShareQuotaAccountResult,
} from '../../shared/providerShareInsights.js';
import {
  MAX_SUBSCRIPTION_ACCOUNTS,
} from '../../shared/subscriptionAccounts.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  type ProviderShareQuotaAccounts,
  emptyProviderShareQuotaAccount as empty,
  PROVIDER_SHARE_QUOTA_UNAVAILABLE_CACHE_MS,
  sanitizeProviderShareQuotaWindowModels as sanitizeWindowModels,
} from './providerShareQuotaAccountCore.js';

const GROUP_FRESH_MS = 15_000;

export interface ProviderShareGroupQuotaSources {
  quotaAccounts: Pick<ProviderShareQuotaAccounts, 'accounts' | 'captureScope' | 'reader'>;
  readGroup(providerId: string): Pick<ProviderGroupConfig, 'members'> | null;
  remoteAccounts(deviceId: string, providerId: string): Promise<ProviderShareQuotaAccountResult>;
  pluginEngineQuotaConfig?(providerId: string): string;
  isPluginEngineQuotaConfigCompatible?(before: string, after: string): boolean;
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
    ...(typeof raw.capacityTier === 'string' && PROVIDER_SHARE_CAPACITY_TIER.test(raw.capacityTier) ? { capacityTier: raw.capacityTier } : {}),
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
          label: scrubSharedQuotaLabel(window.label),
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

export function createProviderShareGroupQuotaReader(sources: ProviderShareGroupQuotaSources) {
  const { quotaAccounts } = sources;
  function readShareGroup(providerId: string) {
    return pluginEngineKeyFromProviderId(providerId) ? null : sources.readGroup(providerId);
  }

  function readQuotaConfigKey(providerId: string): string {
    if (pluginEngineKeyFromProviderId(providerId) && sources.pluginEngineQuotaConfig) {
      return sources.pluginEngineQuotaConfig(providerId);
    }
    return JSON.stringify(readShareGroup(providerId));
  }

  function isQuotaConfigCompatible(providerId: string, before: string, after: string): boolean {
    if (before === after) return true;
    if (!pluginEngineKeyFromProviderId(providerId)) return false;
    return sources.isPluginEngineQuotaConfigCompatible?.(before, after) ?? false;
  }

  async function readGroupQuota(providerId: string, assertCurrent: () => void) {
    assertCurrent();
    const group = readShareGroup(providerId);
    if (!group) {
      const accounts = await quotaAccounts.accounts(providerId);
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
              return quotaAccounts.accounts(member.providerId);
            try {
              const raw = await sources.remoteAccounts(member.agentDeviceId, member.providerId);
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

  return async function readProviderShareQuota(providerId: string) {
    const scope = quotaAccounts.captureScope();
    const { assertCurrent } = scope;
    const config = readQuotaConfigKey(providerId);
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
      () => readGroupQuota(providerId, assertCurrent),
    ).catch((error) => {
      assertCurrent();
      throw error;
    });
    assertCurrent();
    if (!isQuotaConfigCompatible(providerId, config, readQuotaConfigKey(providerId)))
      throwIpcError('PRECONDITION_FAILED', 'Provider group changed');
    return result;
  };
}
