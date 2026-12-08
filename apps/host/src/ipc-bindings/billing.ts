import {
  HOST_IPC_FAMILIES, matchesHostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  createBillingOperations, type BillingServerChannel, type BillingServerFetch,
} from '../../../desktop/src/main/billing/billingCore.js';
import { createCreditUsageRateLimitFetch } from '../../../desktop/src/main/model-access/creditUsageRateLimit.js';
import { RequestNotSentError, ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { createHostServerApi } from '../server-api.js';
import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';

export interface HostBillingPorts extends HostTaskWriteAdmissionDeps {
  readonly request: ReturnType<typeof createHostServerApi>;
  readonly token: () => string | null;
  readonly membershipKind: () => string | null | undefined;
  readonly baseUrl: () => string | undefined;
  readonly shareBaseUrl: () => string | undefined;
  readonly now: () => number;
}

export function billingIpcBindings(ports: HostBillingPorts | undefined): Record<string, HostIpcBinding> {
  const paymentHistoryFallbacks = new Map<string, number>();
  const limited = ports && createCreditUsageRateLimitFetch(ports.request, () => {
    if (ports.isOwnerBoundaryPending()) return null;
    const stamp = ports.readOwnerStamp();
    return stamp.dataOwnerId ? { owner: stamp.dataOwnerId, generation: stamp.ownerGeneration } : null;
  });

  function bind(channel: BillingServerChannel, write: boolean): HostIpcBinding {
    return async ([payload], ctx: HostIpcHandlerContext) => {
      if (!ports || !limited) throw createIpcError('UNSUPPORTED_CAPABILITY', 'Billing is unavailable on this Host');
      const beforeDispatch = write ? captureHostTaskWriteAdmission(ports, ctx) : undefined;
      if (!ctx.owner.dataOwnerId || !ports.token()) {
        throw createIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to the Host to use billing');
      }
      if (ports.membershipKind() !== 'personal') {
        throw createIpcError('PERMISSION_DENIED', 'Billing is only available to personal accounts.');
      }
      const baseUrl = ports.baseUrl();
      if (!baseUrl) throw createIpcError('UNSUPPORTED_CAPABILITY', 'Billing is unavailable for the Host account');
      const shareBaseUrl = ports.shareBaseUrl() ?? '';
      let refused: RequestNotSentError | undefined;
      let unauthorized = false;
      const fetch: BillingServerFetch = async (path, options) => {
        ctx.signal.throwIfAborted();
        if (ports.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(ctx.owner, ports.readOwnerStamp())) {
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        try {
          return await limited(path, {
            ...options, ...(beforeDispatch && { beforeDispatch, transientGatewayRetries: 0 }),
            signal: ctx.signal, skipAutoRefresh: true, skipSessionInvalidation: true,
          });
        } catch (error) {
          if (error instanceof RequestNotSentError) refused = error;
          if (error instanceof ServerApiError && error.statusCode === 401) unauthorized = true;
          throw error;
        }
      };
      const { requests } = createBillingOperations({
        fetch, getBaseUrl: () => baseUrl, getShareBaseUrl: () => shareBaseUrl,
        now: ports.now, paymentHistoryFallbacks,
      });
      try {
        return await requests[channel](payload);
      } catch (error) {
        if (refused) throw refused.cause ?? refused;
        if (unauthorized && !ctx.signal.aborted) {
          throw createIpcError('ACCOUNT_REAUTH_REQUIRED', 'The Host account session needs to be renewed');
        }
        throw error;
      }
    };
  }

  return Object.fromEntries((HOST_IPC_FAMILIES.billing ?? [])
    .map(entry => [entry.channel, bind(entry.channel as BillingServerChannel, entry.access === 'write')]));
}
