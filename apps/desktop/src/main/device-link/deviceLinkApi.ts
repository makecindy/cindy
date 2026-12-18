import { ServerApiError, type ApiFetchOptions } from '../serverApiClient.js';
import { isAgentNetOnlyRelay, type ActiveSelfHostedRelay } from './selfHostedRelayRouting.js';
import {
  currentDirectoryThrottleOwner,
  directoryRetryDeadline,
  recordDirectoryRetryDeadline,
} from './directoryThrottle.js';
import { beginDeviceDirectoryMutation, waitForDeviceDirectoryBackfill } from './deviceDirectoryMutationFence.js';

export interface DeviceLinkApiPorts {
  getClientEndpoint(key: 'deviceLinkApiBaseUrl'): string;
  serverApiFetch: ReturnType<typeof import('../serverApiClient.js').createServerApiClient>;
  activeSelfHostedRelay(): ActiveSelfHostedRelay | null;
  readCurrentDeviceDirectory: typeof import('./agentNetDeviceDirectory.js').readCurrentDeviceDirectory;
  legacyDeviceView: typeof import('./agentNetDeviceDirectory.js').projectAgentNetDevice;
  managementScopeKey(): string;
  prepareAgentNetRuntime(): Promise<Pick<typeof import('./agentNetRuntime.js'), 'agentNetClientForRelay' | 'currentAgentNetClient' | 'agentNetSelectionKey' | 'agentNetRequiresEncryption'
    | 'officialDeviceRemovalClient' | 'agentNetNoteDeviceRemoved'>>;
  prepareOwnerScope(): Promise<Pick<typeof import('../appSessionState.js'), 'activeOwnerScopeKey' | 'isAppSessionBoundaryPending'>>;
  prepareRelayConfig(): Promise<Pick<typeof import('./selfHostedRelayConfig.js'), 'readRelaySecrets'>>;
}

export function createOfficialDeviceLinkApiFetch({ getClientEndpoint, serverApiFetch }: Pick<DeviceLinkApiPorts, 'getClientEndpoint' | 'serverApiFetch'>) {
  return function officialDeviceLinkApiFetch<T>(
    apiPath: string,
    opts: Omit<ApiFetchOptions, 'baseUrl' | 'token' | 'authorization'> = {},
  ): Promise<T> {
    return serverApiFetch<T>(apiPath, { ...opts, baseUrl: () => getClientEndpoint('deviceLinkApiBaseUrl') });
  };
}

export function createDeviceLinkApi(ports: DeviceLinkApiPorts) {
const { getClientEndpoint, serverApiFetch, activeSelfHostedRelay, readCurrentDeviceDirectory, legacyDeviceView } = ports;
const officialDeviceLinkApiFetch = createOfficialDeviceLinkApiFetch(ports);

async function agentNetOnlyFetch<T>(relay: ActiveSelfHostedRelay, apiPath: string, method: string, body: unknown, assertRoute: () => void, signal?: AbortSignal): Promise<T> {
  const { agentNetClientForRelay } = await ports.prepareAgentNetRuntime();
  const { activeOwnerScopeKey, isAppSessionBoundaryPending } = await ports.prepareOwnerScope();
  assertRoute();
  const scope = activeOwnerScopeKey();
  const assertCurrent = () => { assertRoute(); if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('DEVICE_LINK_SCOPE_CHANGED'); };
  const api = agentNetClientForRelay(relay.relayId, relay.baseUrl);
  if (api.rootPublicKey !== relay.ownerPublicKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  if (apiPath === '/api/device-link/devices' && method === 'GET') {
    const directory = await api.directory(signal);
    assertCurrent();
    return { devices: directory.map((device) => legacyDeviceView(device, relay.deviceId)) } as T;
  }
  const device = /^\/api\/device-link\/devices\/([^/?#]+)$/.exec(apiPath);
  if (device && (method === 'PATCH' || method === 'DELETE')) {
    const result = await api.request(method, '/devices/' + device[1], method === 'PATCH' ? body : undefined);
    assertCurrent();
    return result as T;
  }
  throw new Error('DEVICE_LINK_API_UNAVAILABLE_ON_AGENT_NET');
}

const DEVICE_DIRECTORY_PATH = '/api/device-link/devices';

function throttledDirectoryRead<T>(
  baseUrl: string,
  read: (extra: { beforeHop: (hopBaseUrl: string) => void }) => Promise<T>,
): Promise<T> {
  const owner = currentDirectoryThrottleOwner();
  const throttleError = (scope: string): ServerApiError | null => {
    const throttledUntil = directoryRetryDeadline(currentDirectoryThrottleOwner(), scope);
    if (throttledUntil <= Date.now()) return null;
    return new ServerApiError('UNAVAILABLE', 429, '设备目录限流退避中', throttledUntil, scope);
  };
  const early = throttleError(baseUrl);
  if (early) return Promise.reject(early);
  return read({
    beforeHop: (hopBaseUrl: string): void => {
      const throttled = throttleError(hopBaseUrl);
      if (throttled) throw throttled;
    },
  }).catch((error: unknown) => {
    const retryAt = (error as { retryAt?: unknown } | null | undefined)?.retryAt;
    if (typeof retryAt === 'number' && Number.isFinite(retryAt) && currentDirectoryThrottleOwner() === owner) {
      const servedBaseUrl = (error as { servedBaseUrl?: unknown } | null | undefined)?.servedBaseUrl;
      const scope = typeof servedBaseUrl === 'string' && servedBaseUrl !== '' ? servedBaseUrl : baseUrl;
      recordDirectoryRetryDeadline(owner, scope, retryAt);
    }
    throw error;
  });
}

function resolveDeviceLinkApiBase(): string {
  return activeSelfHostedRelay()?.baseUrl ?? officialDeviceLinkApiBase();
}

function officialDeviceLinkApiBase(): string {
  return getClientEndpoint('deviceLinkApiBaseUrl');
}

function officialDeviceListFetch<T>(opts: Omit<ApiFetchOptions, 'baseUrl' | 'token' | 'authorization'> = {}): Promise<T> {
  const base = officialDeviceLinkApiBase();
  return throttledDirectoryRead(base, (extra) => officialDeviceLinkApiFetch<T>(DEVICE_DIRECTORY_PATH, { ...opts, ...extra }));
}

async function deviceLinkApiFetch<T>(
  apiPath: string,
  opts: Omit<ApiFetchOptions, 'baseUrl' | 'token' | 'authorization'> = {},
): Promise<T> {
  const relay = activeSelfHostedRelay();
  if (!relay) {
    if (apiPath === DEVICE_DIRECTORY_PATH && (opts.method ?? 'GET') === 'GET') {
      const base = officialDeviceLinkApiBase();
      return readCurrentDeviceDirectory(
        () => throttledDirectoryRead(base, (extra) => officialDeviceLinkApiFetch(apiPath, { ...opts, ...extra })),
        () => {
          if (activeSelfHostedRelay() || officialDeviceLinkApiBase() !== base) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
        },
        opts.signal,
      ) as Promise<T>;
    }
    const device = /^\/api\/device-link\/devices\/([^/?#]+)$/.exec(apiPath);
    if (device && (opts.method === 'PATCH' || opts.method === 'DELETE')) {
      const target = decodeURIComponent(device[1]);
      const endMutation = beginDeviceDirectoryMutation(target);
      try {
      const base = officialDeviceLinkApiBase();
      const managementScope = ports.managementScopeKey();
      const { activeOwnerScopeKey, isAppSessionBoundaryPending } = await ports.prepareOwnerScope();
      const scope = activeOwnerScopeKey();
      const assertOwner = () => {
        if (managementScope !== ports.managementScopeKey() || activeSelfHostedRelay() || officialDeviceLinkApiBase() !== base
          || scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
      };
      assertOwner();
      const runtime = await ports.prepareAgentNetRuntime();
      assertOwner();
      const selection = runtime.agentNetSelectionKey();
      const assertCurrent = () => {
        opts.signal?.throwIfAborted();
        assertOwner();
        if (selection !== runtime.agentNetSelectionKey()) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
      };
      assertCurrent();
      const api = runtime.currentAgentNetClient()
        ?? (opts.method === 'DELETE' ? await runtime.officialDeviceRemovalClient() : null);
      assertCurrent();
      if (!api && runtime.agentNetRequiresEncryption()) throw new Error('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
      let deleteEncryptedMember = false;
      if (api) {
        const directory = await api.directory();
        assertCurrent();
        if (directory.some(d => d.certificate.deviceId === target)) {
          if (opts.method === 'DELETE') {
            deleteEncryptedMember = true;
          } else {
            await waitForDeviceDirectoryBackfill(target);
            assertCurrent();
            await api.request('PATCH', '/devices/' + encodeURIComponent(target), opts.body);
            assertCurrent();
          }
        }
      }
      assertCurrent();
      let result: T;
      try {
        result = await serverApiFetch<T>(apiPath, {
          ...opts,
          baseUrl: () => { assertCurrent(); return base; },
        });
      } catch (error) {
        assertCurrent();
        if (!api || !deleteEncryptedMember || !(error instanceof ServerApiError)
          || error.statusCode !== 404 || error.code !== 'NOT_FOUND') throw error;
        await waitForDeviceDirectoryBackfill(target);
        assertCurrent();
        const removed = await api.request('DELETE', '/devices/' + encodeURIComponent(target), undefined);
        assertCurrent();
        return removed as T;
      }
      assertCurrent();
      const deletion = result as { deviceId?: unknown; deleted?: unknown } | null;
      if (api && deleteEncryptedMember && deletion?.deleted === true && deletion.deviceId === target) {
        await waitForDeviceDirectoryBackfill(target);
        assertCurrent();
        await api.request('DELETE', '/devices/' + encodeURIComponent(target), undefined);
        assertCurrent();
      }
      if (opts.method === 'DELETE' && deletion?.deleted === true && deletion.deviceId === target) runtime.agentNetNoteDeviceRemoved(target);
      return result;
      } finally {
        endMutation();
      }
    }
    return officialDeviceLinkApiFetch<T>(apiPath, opts);
  }
  const routeKey = (value: typeof relay | null) => value && JSON.stringify([value.relayId, value.baseUrl, value.deviceId, value.credential, value.scopeKey]);
  const selected = routeKey(relay);
  const assertRoute = () => { if (selected !== routeKey(activeSelfHostedRelay())) throw new Error('DEVICE_LINK_SCOPE_CHANGED'); };
  if (isAgentNetOnlyRelay(relay)) return agentNetOnlyFetch<T>(relay, apiPath, opts.method ?? 'GET', opts.body, assertRoute, opts.signal);
  if (apiPath === DEVICE_DIRECTORY_PATH && (opts.method ?? 'GET') === 'GET') {
    return readCurrentDeviceDirectory(
      () => throttledDirectoryRead(relay.baseUrl, (extra) => serverApiFetch(apiPath, {
        ...opts, ...extra, baseUrl: relay.baseUrl, authorization: `CindyRelay ${relay.credential}`,
        skipAutoRefresh: true, skipSessionInvalidation: true,
      })),
      assertRoute,
      opts.signal,
    ) as Promise<T>;
  }
  const device = /^\/api\/device-link\/devices\/([^/?#]+)$/.exec(apiPath);
  const endMutation = device && ['DELETE', 'PATCH'].includes(opts.method ?? 'GET')
    ? beginDeviceDirectoryMutation(decodeURIComponent(device[1]))
    : null;
  try {
  if (device && ['DELETE', 'PATCH'].includes(opts.method ?? 'GET')) {
    const { readRelaySecrets } = await ports.prepareRelayConfig();
    assertRoute();
    if (readRelaySecrets(relay.relayId)?.agentNet) {
    const { agentNetClientForRelay } = await ports.prepareAgentNetRuntime();
    const { activeOwnerScopeKey, isAppSessionBoundaryPending } = await ports.prepareOwnerScope();
    assertRoute();
    const scope = activeOwnerScopeKey();
    const assertCurrent = () => { assertRoute(); if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('DEVICE_LINK_SCOPE_CHANGED'); };
    assertCurrent();
    const api = agentNetClientForRelay(relay.relayId, relay.baseUrl);
    if (api.rootPublicKey !== relay.ownerPublicKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
    const target = decodeURIComponent(device[1]);
    const directory = await api.directory();
    assertCurrent();
    if (directory.some((d) => d.certificate.deviceId === target)) {
      await waitForDeviceDirectoryBackfill(target);
      assertCurrent();
      await api.request(opts.method!, '/devices/' + encodeURIComponent(target), opts.method === 'PATCH' ? opts.body : undefined);
      assertCurrent();
    }
    }
  }
  assertRoute();
  return await serverApiFetch<T>(apiPath, {
    ...opts,
    baseUrl: relay.baseUrl,
    authorization: `CindyRelay ${relay.credential}`,
    skipAutoRefresh: true,
    skipSessionInvalidation: true,
  });
  } finally {
    endMutation?.();
  }
}

return { resolveDeviceLinkApiBase, officialDeviceLinkApiBase, officialDeviceLinkApiFetch, officialDeviceListFetch, deviceLinkApiFetch };
}
