import path from 'node:path';
import type { User } from '../../../../desktop/src/shared/authUser.js';
import type { ActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import type { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import type { ConnectionTokenProvider } from '../../../../desktop/src/main/cindy-brain/connectionTokenProvider.js';
import type { PluginMarketApi } from '../../../../desktop/src/main/plugin-market/api.js';
import { createServerApiClient, ServerApiError, type ApiFetchOptions } from '../../../../desktop/src/main/serverApiClient.js';
import { PluginAuthorApi } from '../../../../desktop/src/main/plugin-author/api.js';
import { ContributionApiCore, type ContributionApiPorts } from '../../../../desktop/src/main/plugin-contributions/apiCore.js';
import type { ContributionRequestScope } from '../../../../desktop/src/main/plugin-contributions/contributionPrepareCore.js';
import { createPreparedContributionStore } from '../../../../desktop/src/main/plugin-contributions/preparedCore.js';
import { createContributionReviewUpdates } from '../../../../desktop/src/main/plugin-contributions/reviewUpdatesCore.js';
import { createContributionsRuntime } from '../../../../desktop/src/main/plugin-contributions/contributionsRuntimeCore.js';
import { PluginPublisherApiCore } from '../../../../desktop/src/main/plugin-publisher/apiCore.js';
import { createPutLocalFile, type PutDispatcherResolver } from '../../../../desktop/src/main/plugin-publisher/putObjectCore.js';
import { createPluginPublisherRuntime } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';

export interface HostPluginContribLog {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface HostPluginContribPorts {
  fetch: typeof globalThis.fetch;
  putDispatcher: PutDispatcherResolver;
  ownerDataDir(): string;
  tempDir(): string;
  appVersion(): string;
  development(): boolean;
  pluginEndpoint(): string;
  authEndpoint(): string;
  locale(): string;
  auth: {
    state(): { isAuthenticated: boolean; user: User | null };
    realm(): string;
    accessToken(): string | null;
    refresh(): Promise<boolean>;
    invalidateSession(reason: string): Promise<void>;
    onChange(listener: () => void): void;
  };
  session(): ActiveAppSession;
  boundaryPending(): boolean;
  ownerScopeKey(): string;
  passive(): boolean;
  manager(): Pick<GhostManager, 'list' | 'inspect' | 'assertContributionReadAvailable' | 'approvedInstallEvidence'>;
  tokenProvider(): Pick<ConnectionTokenProvider, 'getToken' | 'invalidate'>;
  marketApi(): Pick<PluginMarketApi, 'catalog'>;
  isReservedSlug(id: string): boolean;
  broadcast(channel: string, payload: unknown): number;
  log: HostPluginContribLog;
}

export function createHostPluginContribRuntime(ports: HostPluginContribPorts) {
  const serverFetch = createServerApiClient({
    fetch: ports.fetch,
    locale: ports.locale,
    auth: { getAccessToken: ports.auth.accessToken, refresh: ports.auth.refresh, invalidateSession: ports.auth.invalidateSession },
    log: ports.log,
  });
  const quitHandlers: Array<() => void> = [];
  const contributionPath = (name: string) => path.join(ports.ownerDataDir(), 'plugin-contributions', name);
  const ledgerPath = () => path.join(ports.ownerDataDir(), 'plugin-market', 'ledger.v1.json');
  const organizationLease = () => {
    if (ports.boundaryPending()) return null;
    const state = ports.auth.state();
    const user = state.isAuthenticated ? state.user : null;
    if (!user || user.membershipKind !== 'org' || !user.orgId) return null;
    return JSON.stringify([ports.ownerScopeKey(), ports.auth.realm(), user.id, user.orgId]);
  };
  const organizationScope = () => {
    const lease = organizationLease();
    const orgId = ports.auth.state().user?.orgId;
    return lease && orgId ? { id: orgId, lease } : null;
  };

  const prepared = createPreparedContributionStore({
    authState: ports.auth.state,
    authRealm: ports.auth.realm,
    session: ports.session,
    boundaryPending: ports.boundaryPending,
    ownerScopeKey: ports.ownerScopeKey,
    ledgerPath,
    manager: ports.manager,
    tempDir: ports.tempDir,
  });

  const apiPorts: ContributionApiPorts = {
    ownerKey: prepared.contributionOwnerKey,
    assertOwner: prepared.assertContributionOwner,
    endpoint: ports.pluginEndpoint,
    authEndpoint: ports.authEndpoint,
    accessToken: ports.auth.accessToken,
    user: () => ports.auth.state().user,
    issuerFetch: (url, init) => ports.fetch(url, init),
    serverFetch: <T>(route: string, options: ApiFetchOptions) => serverFetch<T>(route, options),
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    appVersion: ports.appVersion,
  };
  const api = (assertCaller?: () => Promise<void>, scope?: ContributionRequestScope) =>
    new ContributionApiCore(apiPorts, assertCaller, scope);

  const reviews = createContributionReviewUpdates({
    publicApi: scope => api(undefined, scope),
    authorFetch: (route, options) => serverFetch(route, options),
    clientVersion: ports.appVersion,
    pluginBaseUrl: ports.pluginEndpoint,
    authBaseUrl: ports.authEndpoint,
    organizationScope,
    ownerKey: prepared.contributionOwnerKey,
    assertOwner: prepared.assertContributionOwner,
    accountKey: prepared.contributionAccountKey,
    passive: ports.passive,
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    reviewReadFile: contributionPath,
  });

  const putFile = createPutLocalFile(ports.putDispatcher);

  const contributions = createContributionsRuntime({
    api,
    prepared,
    manager: ports.manager,
    contributionPath,
    ledgerPath,
    passive: ports.passive,
    endpoint: ports.pluginEndpoint,
    development: ports.development,
    putLocalFile: putFile,
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    clientVersion: ports.appVersion,
    queryTransport: {
      auth: { getAccessToken: ports.auth.accessToken, refresh: ports.auth.refresh, invalidateSession: ports.auth.invalidateSession },
      locale: ports.locale,
      log: ports.log,
    },
    outboundFetch: (url, init) => ports.fetch(url, init),
    watch({ authChanged, quit }) {
      ports.auth.onChange(authChanged);
      quitHandlers.push(quit);
    },
  });

  const authorApi = () => new PluginAuthorApi({
    fetch: (route, options) => serverFetch(route, options),
    pluginBaseUrl: ports.pluginEndpoint,
    authBaseUrl: ports.authEndpoint,
    clientVersion: ports.appVersion,
    ownerKey: organizationLease,
  });

  const publisher = createPluginPublisherRuntime({
    authState: ports.auth.state,
    onAuthStateChange: ports.auth.onChange,
    refresh: ports.auth.refresh,
    ownerStamp: () => {
      const session = ports.session();
      return { dataOwnerId: session.dataOwnerId, ownerGeneration: session.generation };
    },
    appSession: ports.session,
    boundaryPending: ports.boundaryPending,
    marketApi: ports.marketApi,
    tokenProvider: ports.tokenProvider,
    inspectPackage: (filePath, manifestSource) => ports.manager().inspect(filePath, manifestSource),
    isReservedSlug: ports.isReservedSlug,
    broadcast: ports.broadcast,
    onQuit: handler => { quitHandlers.push(handler); },
    authorApi,
    createApi: deps => new PluginPublisherApiCore(deps, (route, options) =>
      serverFetch(route, { ...options, baseUrl: ports.pluginEndpoint })),
    putFile,
    clientVersion: ports.appVersion,
    installed: {
      fetch: (route, options) => serverFetch(route, options),
      pluginBaseUrl: ports.pluginEndpoint,
      authBaseUrl: ports.authEndpoint,
      organizationLease,
    },
    prepared,
    log: ports.log,
  });

  async function dispose(): Promise<void> {
    for (const handler of quitHandlers.splice(0)) handler();
    await prepared.dispose();
    for (const handler of quitHandlers.splice(0)) handler();
  }

  return { api, prepared, reviews, contributions, publisher, dispose };
}

export type HostPluginContribRuntime = ReturnType<typeof createHostPluginContribRuntime>;
