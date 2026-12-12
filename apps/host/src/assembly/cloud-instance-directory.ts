import { peekCommittedAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { hostOutbound } from '../outbound.mjs';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { createCloudInstanceControl } from '../../../desktop/src/main/cloud-settings-client/instanceControl.js';
import { createCloudInstanceOnboarding } from '../../../desktop/src/main/cloud-settings-client/onboarding.js';
import { createCloudClientHttp, CloudClientError, type CloudClientFetch, type CloudClientIdentity } from '../../../desktop/src/main/cloud-settings-client/transport.js';
import { cloudBusyMessage } from '../../../desktop/src/shared/cloudSettingsErrors.js';
import { cloudInstanceTargetSchema, type CloudInstanceView, type CloudMaintenanceView, type CloudMaintenanceCalendar, type CloudUpgradeOperation } from '../../../desktop/src/shared/cloudInstanceControl.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';

const access = 'cloud-settings-client:instance-access';
const list = 'cloud-settings-client:instance-list';
const read = 'cloud-settings-client:instance-read';

export interface DirectorySession {
  owner: string;
  generation: number;
  realm: 'cn' | 'global';
  device: string;
  token: string;
}
export interface DirectoryPorts {
  session(): DirectorySession | null;
  endpoint(realm: DirectorySession['realm']): string | undefined;
}
export function cloudDirectoryPorts(snapshot: () => {
  authenticated: boolean; realm: string | null; accountOwner: string | null; runtimeOwner: string | null;
  token: string | null; device: string | null;
}): DirectoryPorts {
  return {
    session() {
      const s = peekCommittedAppSession();
      if (isAppSessionBoundaryPending() || s?.mode !== 'cloud' || !s.dataOwnerId) return null;
      const a = snapshot();
      if (!a.authenticated || a.accountOwner !== s.dataOwnerId || a.runtimeOwner !== s.dataOwnerId
        || !a.token || !a.device || (a.realm !== 'cn' && a.realm !== 'global')) return null;
      return { owner: s.dataOwnerId, generation: s.generation, realm: a.realm, device: a.device, token: a.token };
    },
    endpoint(realm) {
      try { return readAuthEndpoints(realm).cloudInstanceApiBaseUrl; }
      catch { return undefined; }
    },
  };
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly readAccountSnapshot?: Parameters<typeof cloudDirectoryPorts>[0]; }
}

export function bindCloudDirectory(
  ports: DirectoryPorts | undefined,
  fetcher: CloudClientFetch = hostOutbound.outboundFetch,
): Record<string, HostIpcBinding> {
  const identity = (): (CloudClientIdentity & { owner: string }) | null => {
    if (!ports) return null;
    const session = ports.session();
    if (!session) return null;
    const baseUrl = ports.endpoint(session.realm);
    if (!baseUrl) return null;
    const { owner, generation, realm, device, token: accessToken } = session;
    return { owner, key: JSON.stringify([owner, generation, realm, device, baseUrl]), generation, baseUrl, accessToken };
  };
  const deps = { identity, http: createCloudClientHttp({ guardedFetch: fetcher }) };
  const directory = createCloudInstanceOnboarding(deps);
  const instances = createCloudInstanceControl(deps);
  let callerId = 0;
  type Caller = Parameters<typeof directory.list>[0];
  const bind = (channel: string, invoke: (caller: Caller, input: unknown) => Promise<unknown>): HostIpcBinding => async ([input], request) => {
    request.signal.throwIfAborted();
    const original = identity();
    if (!original) {
      const session = ports?.session();
      const code = channel === access && session ? 'CLOUD_SETTINGS_UNSUPPORTED' : 'CLOUD_SETTINGS_SCOPE_CHANGED';
      throw createIpcError(code, 'Cloud instance directory is unavailable');
    }
    const current = () => request.owner.dataOwnerId === original.owner && request.owner.ownerGeneration === original.generation
      && identity()?.key === original.key;
    const assertCurrent = () => {
      request.signal.throwIfAborted();
      if (!current()) throw createIpcError('CLOUD_SETTINGS_SCOPE_CHANGED', 'Cloud instance account changed');
    };
    assertCurrent();
    request.registerReplyCheck?.(current);
    const caller = { id: ++callerId, assertCurrent };
    const cancel = () => { directory.invalidate(caller.id); instances.invalidate(caller.id); };
    request.signal.addEventListener('abort', cancel, { once: true });
    try {
      const value = await invoke(caller, input);
      assertCurrent();
      return value;
    } catch (error) {
      assertCurrent();
      if (error instanceof CloudClientError) throw createIpcError(error.code,
        error.code === 'CLOUD_SETTINGS_BUSY' ? cloudBusyMessage(error.retryAfterMs) : error.code);
      if (isIpcError(error)) throw error;
      throw createIpcError('CLOUD_SETTINGS_UNAVAILABLE', 'Cloud settings request failed');
    } finally {
      request.signal.removeEventListener('abort', cancel);
    }
  };
  return {
    [access]: bind(access, directory.access),
    [list]: bind(list, directory.list),
    [read]: bind(read, (caller, input) => {
      const target = cloudInstanceTargetSchema.safeParse(input);
      if (!target.success) throw createIpcError('INVALID_PARAMS', 'Invalid cloud settings request');
      return instances.read(caller, target.data.deviceId);
    }),
  };
}

const calendar = { timezone: 'required', windows: 'required' } as const satisfies ResultFields<CloudMaintenanceCalendar>;
const windowFields = { id: 'required', weekdays: 'required', startLocal: 'required', endLocal: 'required' } as const satisfies ResultFields<CloudMaintenanceCalendar['windows'][number]>;
function fields(p: string): HostIpcResultFields[string] {
  return {
    [p]: { instanceId: 'required', deviceId: 'required', name: 'required', nameSequence: 'required', ordinal: 'required',
      desiredState: 'required', runtimeState: 'required', ready: 'required', loginRequired: 'optional', loginWakeSupported: 'optional',
      version: 'required', imageId: 'required', updateAvailable: 'required', latestVersion: 'required', upgradeState: 'required',
      observedAtMs: 'required', maintenance: 'required', manualUpgrade: 'optional', upgradeOperation: 'optional',
      resourceChanging: 'optional' } satisfies ResultFields<CloudInstanceView>,
    [p + '.upgradeOperation']: { operationId: 'required', phase: 'required', active: 'required', updatedAtMs: 'required' } satisfies ResultFields<CloudUpgradeOperation>,
    [p + '.maintenance']: { instanceId: 'required', revision: 'required', defaultsRevision: 'required', autoUpdate: 'required',
      raw: 'required', effective: 'required', executionMode: 'required', nextEligibleAtMs: 'required', serverTimeMs: 'required', windows: 'required' } satisfies ResultFields<CloudMaintenanceView>,
    [p + '.maintenance.raw']: { policyMode: 'required', calendar: 'required', scheduledTaskPolicy: 'required', pausedUntilMs: 'required' } satisfies ResultFields<CloudMaintenanceView['raw']>,
    [p + '.maintenance.effective']: { calendar: 'required', source: 'required' } satisfies ResultFields<CloudMaintenanceView['effective']>,
    [p + '.maintenance.raw.calendar']: calendar, [p + '.maintenance.effective.calendar']: calendar,
    [p + '.maintenance.raw.calendar.windows[]']: windowFields, [p + '.maintenance.effective.calendar.windows[]']: windowFields,
    [p + '.maintenance.windows[]']: { startAtMs: 'required', endAtMs: 'required', timezone: 'required', skipped: 'required' } satisfies ResultFields<CloudMaintenanceView['windows'][number]>,
  };
}

export const cloudInstanceDirectoryFamily = {
  family: 'cloud-instance-directory',
  ports: { readAccountSnapshot: 'lazy' },
  bind(ctx) {
    const readAccountSnapshot = ctx.readAccountSnapshot;
    return bindCloudDirectory(readAccountSnapshot && cloudDirectoryPorts(readAccountSnapshot));
  },
  resultFields: { [access]: { result: { schemaVersion: 'required', allowed: 'required' } }, [list]: fields('result[]'), [read]: fields('result') },
} satisfies HostFamilyAssembly;
