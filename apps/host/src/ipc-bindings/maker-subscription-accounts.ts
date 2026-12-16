import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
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
  readPool(providerId: string, options: {
    taskId?: string;
    previewDefault?: boolean;
    localView?: boolean;
    includeSessionSharing?: boolean;
  }): Promise<unknown>;
  readPluginEnginePool(providerId: string, taskId?: string, includeSessionSharing?: boolean): unknown;
}

function readFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read subscription accounts');
}

export function makerSubscriptionAccountsIpcBindings(
  deps: MakerSubscriptionAccountsDeps,
): Record<string, HostIpcBinding> {
  const handle = async ([raw]: readonly unknown[], includeSessionSharing: boolean) => {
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

        const command = parseSubscriptionAccountCommand(value, true, includeSessionSharing);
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
          return deps.readPluginEnginePool(command.providerId, command.taskId, includeSessionSharing);
        }
        return await deps.readPool(command.providerId, command.action === 'preview'
          ? { previewDefault: true, localView: true, includeSessionSharing }
          : { taskId: command.taskId, localView: true, includeSessionSharing });
      } catch (error) {
        readFailure(error);
      }
  };
  return {
    'maker:subscription-accounts': args => handle(args, false),
    'maker:subscription-accounts:v2': args => handle(args, true),
  };
}

const MAKER_SUBSCRIPTION_ACCOUNTS_BASE_RESULT_FIELDS = {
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
  'maker:subscription-accounts': MAKER_SUBSCRIPTION_ACCOUNTS_BASE_RESULT_FIELDS,
  'maker:subscription-accounts:v2': {
    ...MAKER_SUBSCRIPTION_ACCOUNTS_BASE_RESULT_FIELDS,
    'result|2': {
      ...MAKER_SUBSCRIPTION_ACCOUNTS_BASE_RESULT_FIELDS['result|2'],
      sessionSharing: 'optional',
    },
    'result|2.sessionSharing': {
      outbound: 'required', inbound: 'required', outboundSupported: 'required', inboundSupported: 'required',
      effectiveOutbound: 'optional', fallbackReason: 'optional',
    },
  },
};
