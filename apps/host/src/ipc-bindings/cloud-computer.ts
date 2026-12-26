import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  createCloudComputerApi,
  type CloudComputerFetch,
} from '../../../desktop/src/main/device-link/cloudComputerApi.js';
import { RequestNotSentError, ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type {
  CloudComputerListResult, CloudComputerMachine, CloudComputerPowerResult, CloudComputerReconnectResult,
  CloudHostUpdateOperation, CloudHostUpdateResult, CloudHostUpdateStatusResult,
} from '../../../desktop/src/shared/cloudComputer.js';
import {
  captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps,
} from '../agent/provisional-session-commit.js';
import type { createHostServerApi } from '../server-api.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type CloudComputerEntry = {
  enabled: boolean;
  membershipId?: string;
  organizationId?: string;
  url?: string;
  canAdd?: boolean;
  computer?: { status: string } | null;
};

export interface CloudComputerDeps {
  cloudComputer: HostTaskWriteAdmissionDeps & {
    request: ReturnType<typeof createHostServerApi>;
    baseUrl(): string | undefined;
    token(): string | null;
  };
}

function projectEntry(raw: unknown): CloudComputerEntry {
  if (!raw || typeof raw !== 'object') return { enabled: false };
  const { enabled, membershipId, organizationId, url, canAdd, computer } = raw as Partial<CloudComputerEntry>;
  return {
    enabled: enabled === true,
    ...(typeof membershipId === 'string' && { membershipId }),
    ...(typeof organizationId === 'string' && { organizationId }),
    ...(typeof url === 'string' && { url }),
    ...(typeof canAdd === 'boolean' && { canAdd }),
    ...(computer === null ? { computer } : typeof computer?.status === 'string'
      ? { computer: { status: computer.status } }
      : {}),
  };
}

export function cloudComputerIpcBindings({ cloudComputer: deps }: CloudComputerDeps): Record<string, HostIpcBinding> {
  function api(ctx: HostIpcHandlerContext, write = false) {
    function assertOwner() {
      ctx.signal.throwIfAborted();
      if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(ctx.owner, deps.readOwnerStamp())) {
        throw createIpcError('OWNER_CHANGED', 'Active account changed');
      }
    }
    const assertDispatch = write ? captureHostTaskWriteAdmission(deps, ctx) : assertOwner;
    const fetchApi: CloudComputerFetch = async (path, options) => {
      assertOwner();
      const token = ctx.owner.dataOwnerId ? deps.token() : null;
      if (!token) throw createIpcError('ACCOUNT_REAUTH_REQUIRED', 'Sign in to the Host to access cloud computers');
      try {
        return await deps.request(path, {
          ...options, token, signal: ctx.signal,
          skipAutoRefresh: true, skipSessionInvalidation: true,
          beforeDispatch: assertDispatch,
        });
      } catch (error) {
        if (error instanceof RequestNotSentError) {
          if (isIpcError(error.cause) || ctx.signal.aborted) throw error.cause;
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        if (error instanceof ServerApiError && error.statusCode === 401) {
          throw createIpcError('ACCOUNT_REAUTH_REQUIRED', 'The Host account session needs to be renewed');
        }
        throw error;
      }
    };
    return createCloudComputerApi(fetchApi, () => {
      const endpoint = deps.baseUrl();
      if (!endpoint) throw createIpcError('UNSUPPORTED_CAPABILITY', 'Model Access is unavailable for the Host account');
      return endpoint;
    });
  }

  async function write(action: () => Promise<unknown>) {
    try {
      return await action();
    } catch (error) {
      if ((error instanceof ServerApiError && (error.statusCode === 0
        || (error.statusCode >= 200 && error.statusCode < 300) || error.statusCode >= 500))
        || (isIpcError(error) && error.code === 'INTERNAL')) {
        throw createIpcError('RESULT_UNKNOWN', 'The cloud computer action may have run');
      }
      throw error;
    }
  }

  return {
    'device-link:cloud-computer-entry': async (_args, ctx) => projectEntry(await api(ctx).entry()),
    'device-link:cloud-computer-list': (_args, ctx) => api(ctx).list(),
    'device-link:cloud-computer-restored-model': ([former], ctx) => api(ctx).restoredModel(former),
    'device-link:cloud-computer-power': ([payload], ctx) => write(() => api(ctx, true).power(payload)),
    'device-link:cloud-computer-reconnect': ([payload], ctx) =>
      write(() => api(ctx, true).reconnect((payload as { computerId: string }).computerId)),
    'device-link:cloud-computer-host-update-status': ([payload], ctx) =>
      api(ctx).hostUpdateStatus((payload as { computerId: string }).computerId),
    'device-link:cloud-computer-host-update': ([payload], ctx) =>
      write(() => api(ctx, true).requestHostUpdate(payload)),
  };
}

type MachinePart<K extends keyof CloudComputerMachine> = ResultFields<NonNullable<CloudComputerMachine[K]>>;

export const CLOUD_COMPUTER_RESULT_FIELDS = {
  'device-link:cloud-computer-entry': {
    result: {
      enabled: 'required', membershipId: 'optional', organizationId: 'optional', url: 'optional',
      canAdd: 'optional', computer: 'optional',
    } satisfies ResultFields<CloudComputerEntry>,
    'result.computer': { status: 'required' } satisfies ResultFields<NonNullable<CloudComputerEntry['computer']>>,
  },
  'device-link:cloud-computer-restored-model': {
    result: { deviceId: 'required' } satisfies ResultFields<{ deviceId: string | null }>,
  },
  'device-link:cloud-computer-list': {
    result: {
      supported: 'required', machines: 'required', maxComputers: 'required', deliveryMode: 'optional',
    } satisfies ResultFields<CloudComputerListResult>,
    'result.machines[]': {
      id: 'required', computerId: 'optional', deviceId: 'optional', name: 'optional', runtime: 'required',
      region: 'required', location: 'optional', timeZone: 'optional', specs: 'optional',
      monthlyPrice: 'required', priceCurrency: 'required', provisionalPrice: 'optional', createdAt: 'optional',
      status: 'required', power: 'optional', billing: 'optional', reinstallActions: 'optional', reconnect: 'optional',
    } satisfies ResultFields<CloudComputerMachine>,
    'result.machines[].location': {
      id: 'required', name: 'optional', nameZh: 'optional', country: 'optional', area: 'optional', timeZone: 'optional',
    } satisfies MachinePart<'location'>,
    'result.machines[].specs': {
      cpu: 'required', ramGb: 'required', diskGb: 'required', transferGb: 'required', publicIpv4: 'required',
      publicIpv6: 'optional', bandwidthMbps: 'optional', billingPolicy: 'optional', runningHourlyUsd: 'optional',
      stoppedHourlyUsd: 'optional',
    } satisfies MachinePart<'specs'>,
    'result.machines[].power': {
      state: 'required', revision: 'required', failed: 'required', companyFunded: 'required',
    } satisfies MachinePart<'power'>,
    'result.machines[].billing': {
      autoRenew: 'required', ceiling: 'required', revision: 'required', termEnd: 'required',
      renewalPrice: 'required', lastStatus: 'required', lastCompanyPaid: 'required',
    } satisfies MachinePart<'billing'>,
    'result.machines[].reconnect': { expiresAt: 'required' } satisfies MachinePart<'reconnect'>,
  },
  'device-link:cloud-computer-power': {
    result: { id: 'required', status: 'required' } satisfies ResultFields<CloudComputerPowerResult>,
  },
  'device-link:cloud-computer-reconnect': {
    result: { expiresAt: 'required' } satisfies ResultFields<CloudComputerReconnectResult>,
  },
  'device-link:cloud-computer-host-update-status': {
    result: {
      supported: 'required', available: 'required', reason: 'required', latest: 'required', operation: 'required',
    } satisfies ResultFields<CloudHostUpdateStatusResult>,
    'result.latest': { version: 'required' } satisfies ResultFields<NonNullable<CloudHostUpdateStatusResult['latest']>>,
    'result.operation': {
      id: 'required', status: 'required', fromVersion: 'required', toVersion: 'required', message: 'required',
      requestedAt: 'required', finishedAt: 'required',
    } satisfies ResultFields<CloudHostUpdateOperation>,
  },
  'device-link:cloud-computer-host-update': {
    result: { id: 'required', status: 'required' } satisfies ResultFields<CloudHostUpdateResult>,
  },
} as const satisfies HostIpcResultFields;
