import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { parseProviderAccountUsage, parseProviderAccountUsageQuery, type ProviderAccountQuotaResult } from '../../../desktop/src/shared/providerAccountQuota.js';
import type { PluginEngineSessionAccountQuery, SubscriptionProvider, SubscriptionSessionAccountQuery } from '../../../desktop/src/shared/subscriptionAccounts.js';
import {
  isPluginEngineProviderIdShape,
  isSubscriptionPoolProviderIdShape,
  isSubscriptionProvider,
} from '../../../desktop/src/shared/subscriptionAccounts.js';
import {
  parseSubscriptionAccountCommand,
  parseSubscriptionSessionAccountQuery,
} from '../../../desktop/src/main/subscription-accounts/commands.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface MakerSubscriptionAccountsDeps {
  readSession(provider: SubscriptionProvider, query: SubscriptionSessionAccountQuery): Promise<unknown>;
  readPluginEngineSession(providerId: string, query: PluginEngineSessionAccountQuery): unknown;
  readUsage(providerId?: string): Promise<unknown>;
  readProviderAccountUsage(providerId?: string): Promise<ProviderAccountQuotaResult>;
  readPool(providerId: string, options: { taskId?: string; previewDefault?: boolean; localView?: boolean }): Promise<unknown>;
  readPluginEnginePool(providerId: string, taskId?: string): unknown;
}

function readFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
}

export function makerSubscriptionAccountsIpcBindings(
  deps: MakerSubscriptionAccountsDeps,
): Record<string, HostIpcBinding> {
  return {
    'maker:provider-account-usage': async ([raw]) => {
      const query = parseProviderAccountUsageQuery(raw);
      if (!query) throwIpcError('INVALID_PARAMS', 'Invalid provider quota query');
      try {
        const result = parseProviderAccountUsage(await deps.readProviderAccountUsage(query.providerId), query.providerId);
        if (!result) throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
        return result;
      } catch (error) {
        readFailure(error);
      }
    },
    'maker:subscription-accounts': async ([raw]) => {
      const value = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Record<string, unknown> : null;
      if (!value) throwIpcError('INVALID_PARAMS', 'Invalid subscription account request');

      try {
        const session = parseSubscriptionSessionAccountQuery(value);
        if (session) {
          if (isPluginEngineProviderIdShape(session.providerId)) {
            return deps.readPluginEngineSession(session.providerId, session as PluginEngineSessionAccountQuery);
          }
          return await deps.readSession(session.providerId, session as SubscriptionSessionAccountQuery);
        }

        if (value.action === 'usage') {
          const providerId = value.providerId;
          if (
            !Object.keys(value).every(key => key === 'action' || key === 'providerId')
            || (providerId !== undefined && !isSubscriptionPoolProviderIdShape(providerId))
          ) {
            throwIpcError('INVALID_PARAMS', 'Invalid subscription usage query');
          }
          return await deps.readUsage(providerId);
        }

        if (
          value.action === 'discover-logins'
          || value.action === 'pick-login'
          || value.action === 'attach-login'
        ) {
          if (!isSubscriptionProvider(value.providerId)) {
            throwIpcError('INVALID_PARAMS', 'Invalid provider');
          }
          throwIpcError(
            'UNSUPPORTED_CAPABILITY',
            'Existing subscription login discovery or attachment is unavailable on Node Host',
          );
        }

        const command = parseSubscriptionAccountCommand(value, true);
        if (command.action !== 'read' && command.action !== 'preview') {
          throwIpcError(
            'UNSUPPORTED_CAPABILITY',
            'Subscription account changes are unavailable on Node Host',
          );
        }
        if (isPluginEngineProviderIdShape(command.providerId)) {
          if (command.action !== 'read') {
            throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine account preview is unavailable on Node Host');
          }
          return deps.readPluginEnginePool(command.providerId, command.taskId);
        }
        return await deps.readPool(command.providerId, command.action === 'preview'
          ? { previewDefault: true, localView: true } : { taskId: command.taskId, localView: true });
      } catch (error) {
        readFailure(error);
      }
    },
  };
}

export const MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:provider-account-usage': {
    result: { status: 'required', accounts: 'required' },
    'result.accounts[]': {
      providerId: 'required', accountId: 'optional', status: 'required', updatedAtMs: 'required',
      windows: 'required', balances: 'required', quotaBalances: 'optional', unlimitedResetsAtMs: 'optional',
      credits: 'required', creditsUnlimited: 'required', prepaidUsd: 'required',
    },
    'result.accounts[].windows[]': {
      kind: 'required', label: 'required', models: 'optional', usedPercent: 'required',
      windowMinutes: 'required', resetsAtMs: 'required', expiresAtMs: 'optional', allowance: 'optional',
    },
    'result.accounts[].windows[].allowance': { remaining: 'required', total: 'required', unit: 'required' },
    'result.accounts[].balances[]': { currency: 'required', amount: 'required' },
    'result.accounts[].quotaBalances[]': {
      unit: 'required', remaining: 'required', total: 'required', resetsAtMs: 'required', expiresAtMs: 'optional',
    },
  },
  'maker:subscription-accounts': {
    'result|0': {
      providerId: 'required', state: 'required', replacementProviderId: 'optional',
      routeProviderId: 'optional', switchAvailable: 'optional', account: 'optional',
    },
    'result|0.account': {
      kind: 'optional', isDefault: 'required', number: 'required', identity: 'optional',
      plan: 'optional', planTier: 'optional', planDisplayName: 'optional', planType: 'optional',
      paused: 'required', status: 'required', usage: 'optional', usageUpdatedAt: 'optional',
      blocked: 'optional', switchAvailable: 'optional', ownerProviderId: 'optional',
    },
    'result|1': { scope: 'required', accounts: 'required' },
    'result|2': {
      providerId: 'required', kind: 'optional', configured: 'required', strategy: 'required',
      boundAccountId: 'optional', accounts: 'required', defaultAdded: 'optional', pluginEngine: 'optional',
    },
    'result|2.pluginEngine': { engineKey: 'required', methods: 'required', separate: 'optional', statusReadOnly: 'optional' },
  },
};
