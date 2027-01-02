import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { PluginEngineSessionAccountQuery, SubscriptionProvider, SubscriptionSessionAccountQuery } from '../../../desktop/src/shared/subscriptionAccounts.js';
import {
  isPluginEngineProviderIdShape,
  isSubscriptionPoolProviderIdShape,
  isSubscriptionProvider,
} from '../../../desktop/src/shared/subscriptionAccounts.js';
import {
  parseReserveGrant,
  parseSubscriptionAccountCommand,
  parseSubscriptionSessionAccountQuery,
} from '../../../desktop/src/main/subscription-accounts/commands.js';
import { grantReserveForRequest } from '../../../desktop/src/main/subscription-accounts/reserveGrantCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isHostSubscriptionAccountChange } from '../agent/subscriptionAccountCommandsCore.js';
import { throwSubscriptionAccountError } from '../agent/subscriptionAccountErrorsCore.js';
import { activeHostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface MakerSubscriptionAccountsDeps {
  readSession(provider: SubscriptionProvider, query: SubscriptionSessionAccountQuery): Promise<unknown>;
  readPluginEngineSession(providerId: string, query: PluginEngineSessionAccountQuery): unknown;
  readUsage(providerId?: string): Promise<unknown>;
  readPool(providerId: string, options: { taskId?: string; previewDefault?: boolean; localView?: boolean }): Promise<unknown>;
  readPluginEnginePool(providerId: string, taskId?: string): unknown;
  assertWritable(): void;
}

function readFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
}

function withoutAccountReserve(result: unknown): unknown {
  if (!result || typeof result !== 'object' || !('accountReserve' in result)) return result;
  const { accountReserve: _accountReserve, ...view } = result;
  return view;
}

export function makerSubscriptionAccountsIpcBindings(
  deps: MakerSubscriptionAccountsDeps,
): Record<string, HostIpcBinding> {
  const current = {
    'maker:subscription-accounts:v2': async ([raw]) => {
      const value = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw as Record<string, unknown> : null;
      if (!value) throwIpcError('INVALID_PARAMS', 'Invalid subscription account request');

      try {
        const grant = parseReserveGrant(value);
        if (grant) return grantReserveForRequest(grant.taskId);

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
        if (isHostSubscriptionAccountChange(command) && !isPluginEngineProviderIdShape(command.providerId)) {
          if (command.action !== 'cancel') deps.assertWritable();
          const accounts = activeHostSubscriptionAccounts();
          if (!accounts) throwIpcError('PRECONDITION_FAILED', 'Subscription accounts are not ready');
          const shown = await accounts.change(command).catch((error: unknown) =>
            throwSubscriptionAccountError(error, command.action, command.providerId, true));
          return await deps.readPool(shown, { localView: true });
        }
        if (command.action !== 'read' && command.action !== 'preview') {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'This subscription account change is unavailable on Node Host');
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
  } satisfies Record<string, HostIpcBinding>;
  return {
    ...current,
    'maker:subscription-accounts': async args =>
      withoutAccountReserve(await current['maker:subscription-accounts:v2'](args)),
  };
}

const RESULT_FIELDS = {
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
} as const;

export const MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:subscription-accounts': RESULT_FIELDS,
  'maker:subscription-accounts:v2': {
    ...RESULT_FIELDS,
    'result|2': { ...RESULT_FIELDS['result|2'], accountReserve: 'optional' },
    'result|3': { granted: 'required', untilMs: 'required' },
  },
};
