import { createIpcError } from '../../shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { withLocalProviderGroupAccounts } from '../../shared/providerGroup.js';
import {
  activeOwnerScopeKey,
  getDataOwnerLifetime,
  isAppSessionBoundaryPending,
  onAppSessionCommitted,
  onAppSessionInvalidated,
} from '../appSessionState.js';
import { getActiveAuthRealm, getAuthState, getDeviceId, onAuthStateChange } from '../authManager.js';
import * as pluginHarnesses from '../cindy-brain/pluginHarnesses.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { buildConsolePageUrl } from '../consoleHandoff.js';
import { createLogger } from '../logger.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { isPluginEngineOfferedToGuests } from '../maker-host/pluginEngineRemoteUse.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { readProviderGroup } from '../provider-group/store.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import * as providerPartyUsageStore from '../usage/providerPartyUsageStore.js';
import { agentNetAllowsLegacy } from './agentNetRuntime.js';
import { deviceName } from './deviceName.js';
import {
  createProviderShareCustodyService,
  PROVIDER_SHARE_CUSTODY_ERROR_CODES,
  type ProviderShareCustodyService,
} from './providerShareCustodyCore.js';
import { markProviderShareHostActive, refreshProviderShareHost } from './providerShareHost.js';
import { readProviderShareQuotaAccounts } from './providerShareQuota.js';
import * as providerShareUsageStore from './providerShareUsageStore.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';

const log = createLogger('provider-share:custody');

const ALLOWED_CUSTODY_ERROR_CODES = [...PROVIDER_SHARE_CUSTODY_ERROR_CODES];

function isAuthenticatedOrgMember(): boolean {
  const auth = getAuthState();
  return auth.mode === 'cloud'
    && auth.isAuthenticated
    && auth.user?.membershipKind === 'org'
    && !isAppSessionBoundaryPending();
}

function custodyScopeKey(): string {
  return JSON.stringify([
    activeOwnerScopeKey(),
    getDataOwnerLifetime(),
    getActiveAuthRealm(),
    getClientEndpoint('authApiBaseUrl'),
    getDeviceId() ?? '',
  ]);
}

async function custodyAuthFetch(
  path: string,
  options: { method: 'GET' | 'PUT'; body?: unknown; timeoutMs?: number },
): Promise<unknown> {
  const scope = custodyScopeKey();
  const baseUrl = getClientEndpoint('authApiBaseUrl');
  const scopeChanged = () => createIpcError('PRECONDITION_FAILED', 'Provider share custody scope changed');
  const isCurrent = () => isAuthenticatedOrgMember()
    && custodyScopeKey() === scope
    && getClientEndpoint('authApiBaseUrl') === baseUrl;
  const assertCurrent = () => {
    if (!isCurrent()) throw scopeChanged();
  };
  assertCurrent();
  const controller = new AbortController();
  const abortNow = () => {
    if (!controller.signal.aborted) {
      controller.abort(scopeChanged());
    }
  };
  const abortIfStale = () => {
    if (!controller.signal.aborted && !isCurrent()) {
      controller.abort(scopeChanged());
    }
  };
  const unsubInvalidated = onAppSessionInvalidated(abortNow);
  const unsubCommitted = onAppSessionCommitted(abortIfStale);
  const unsubAuth = onAuthStateChange(abortIfStale);
  try {
    const result = await serverApiFetch<unknown>(path, {
      method: options.method,
      ...(options.body !== undefined ? { body: options.body } : {}),
      baseUrl: () => {
        assertCurrent();
        return baseUrl;
      },
      beforeHop: (hopBaseUrl) => {
        if (hopBaseUrl !== baseUrl) throw scopeChanged();
        assertCurrent();
      },
      beforeDispatch: () => assertCurrent(),
      signal: controller.signal,
      timeoutMs: options.timeoutMs ?? 15_000,
      cache: 'no-store',
      logLabel: path.startsWith('/api/me/provider-shares/custody/')
        ? '/api/me/provider-shares/custody/:custodyId/quota'
        : path,
      redactErrorDetails: true,
      allowedRedactedErrorCodes: ALLOWED_CUSTODY_ERROR_CODES,
    });
    assertCurrent();
    return result;
  } finally {
    unsubInvalidated();
    unsubCommitted();
    unsubAuth();
  }
}

let activityUnsubscribes: Array<() => void> = [];
let activeService: ProviderShareCustodyService | null = null;

export function createDesktopProviderShareCustodyService(deps: {
  requireRunning(): void;
  ownedChanged(): void;
}): ProviderShareCustodyService {
  const service = createProviderShareCustodyService({
    isOrgMember: isAuthenticatedOrgMember,
    isBoundaryPending: () => isAppSessionBoundaryPending(),
    legacyAllowed: () => {
      try { return agentNetAllowsLegacy(); } catch { return false; }
    },
    scopeKey: custodyScopeKey,
    readiness: {
      requireRunning: deps.requireRunning,
      remoteControlEnabled: () => readDeviceLinkSettings().remoteControlEnabled,
      remoteInvocationAllowed: (providerId) => isRemoteProviderInvocationAllowed(providerId),
      pluginEngineOffered: (providerId) => isPluginEngineOfferedToGuests(providerId),
      pluginEngineView: (providerId) => listPluginEngineViews().find((item) => item.providerId === providerId),
      listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
      deviceId: () => getDeviceId(),
    },
    deviceName: () => deviceName(),
    fetchCustodyList: () => custodyAuthFetch('/api/me/provider-shares/custody', { method: 'GET' }),
    putCustody: (body) => custodyAuthFetch('/api/me/provider-shares/custody', { method: 'PUT', body }),
    putQuota: (custodyId, snapshot) => custodyAuthFetch(
      `/api/me/provider-shares/custody/${encodeURIComponent(custodyId)}/quota`,
      { method: 'PUT', body: snapshot, timeoutMs: 20_000 },
    ),
    readLocalQuotaAccounts: (providerId, options) => readProviderShareQuotaAccounts(providerId, options),
    readLocalGroupMemberProviderIds: (providerId) => {
      if (pluginEngineKeyFromProviderId(providerId)) return null;
      const group = readProviderGroup(providerId);
      if (!group) return null;
      return withLocalProviderGroupAccounts(group, providerId)
        .members
        .filter((member) => member.kind === 'local')
        .map((member) => member.providerId);
    },
    resolveConsoleUrl: (consoleUrlPath) => {
      try {
        return buildConsolePageUrl(getClientEndpoint('authApiBaseUrl'), consoleUrlPath);
      } catch {
        return Promise.resolve(null);
      }
    },
    markShareHostActive: () => markProviderShareHostActive(),
    refreshShareHost: (reason) => refreshProviderShareHost(reason),
    ownedChanged: deps.ownedChanged,
    logWarn: (message, meta) => log.warn(message, meta),
  });
  activeService = service;
  return service;
}

function subscribeOptional(register: () => (() => void) | undefined, subs: Array<() => void>): void {
  try {
    const off = register();
    if (typeof off === 'function') subs.push(off);
  } catch {
  }
}

export function startDesktopProviderShareCustody(service: ProviderShareCustodyService): void {
  stopDesktopProviderShareCustody(service);
  const subs: Array<() => void> = [];
  subscribeOptional(() => providerPartyUsageStore.onProviderPartyUsageRecorded?.((providerId) => service.recordActivity(providerId)), subs);
  subscribeOptional(() => providerShareUsageStore.onProviderShareUsageRecorded?.((providerId) => service.recordActivity(providerId)), subs);
  subscribeOptional(() => pluginHarnesses.onPluginHarnessActivity?.((engineKey) => service.recordActivity(engineKey)), subs);
  activityUnsubscribes = subs;
  service.start();
}

export function stopDesktopProviderShareCustody(service: ProviderShareCustodyService): void {
  for (const unsubscribe of activityUnsubscribes) {
    try { unsubscribe(); } catch { }
  }
  activityUnsubscribes = [];
  service.stop();
}

export function isProviderEverHostedInCustody(providerId: string): boolean {
  return activeService?.isEverHosted(providerId) === true;
}
