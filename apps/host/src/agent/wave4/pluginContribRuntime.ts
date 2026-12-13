import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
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
import { createContributionsRuntime, type ContributionRuntimeScope } from '../../../../desktop/src/main/plugin-contributions/contributionsRuntimeCore.js';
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

export interface AuthorReviewScope extends ContributionRuntimeScope {
  signal: AbortSignal;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
}

class PausedReviewSync extends Error {
  constructor(readonly responses: Map<string, unknown>) { super('Review sync paused'); }
}

export function createHostPluginContribRuntime(ports: HostPluginContribPorts) {
  const reviewing = new AsyncLocalStorage<{
    write(): void;
    deliver(): void;
    paused(): boolean;
    signal: AbortSignal;
    responses: Map<string, unknown>;
    projecting: boolean;
  }>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const serverFetch = createServerApiClient({
    fetch(input, init) {
      reviewing.getStore()?.write();
      return ports.fetch(input, init);
    },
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
    async authorFetch<T>(route: string, options: ApiFetchOptions): Promise<T> {
      const request = reviewing.getStore();
      if (!request) return serverFetch<T>(route, options);
      request.deliver();
      if (request.projecting) {
        if (options.method !== 'GET' || !request.responses.has(route))
          throwIpcError('PRECONDITION_FAILED', 'Review snapshot unavailable');
        return request.responses.get(route) as T;
      }
      request.write();
      const result = await serverFetch<T>(route, {
        ...options, signal: request.signal, redirect: 'error', skipAutoRefresh: true, skipSessionInvalidation: true,
        beforeHop(base) { options.beforeHop?.(base); request.write(); },
        beforeDispatch: request.write,
      });
      request.deliver();
      if (route.endsWith('/changes') || route.endsWith('/review-reads')) request.responses.set(route, result);
      return result;
    },
    clientVersion: ports.appVersion,
    pluginBaseUrl: ports.pluginEndpoint,
    authBaseUrl: ports.authEndpoint,
    organizationScope,
    ownerKey: prepared.contributionOwnerKey,
    assertOwner(owner) {
      prepared.assertContributionOwner(owner);
      reviewing.getStore()?.deliver();
    },
    accountKey: prepared.contributionAccountKey,
    passive() {
      const request = reviewing.getStore();
      if (!request) return ports.passive();
      request.deliver();
      if (request.projecting) return true;
      if (request.paused()) throw new PausedReviewSync(request.responses);
      request.write();
      return ports.passive();
    },
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    reviewReadFile: contributionPath,
  });

  async function authorReviewUpdates(scope: AuthorReviewScope) {
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Contribution runtime disposed');
    const original = organizationLease();
    const session = { ...ports.session() };
    const root = ports.ownerDataDir();
    const endpoint = ports.pluginEndpoint();
    const generation = scope.profileHoldGeneration();
    const signal = scope.signal;
    const identity = () => {
      signal.throwIfAborted();
      const now = ports.session();
      if (closed || scope.signal !== signal || !original || original !== organizationLease() || endpoint !== ports.pluginEndpoint() ||
          session.mode !== 'cloud' || now.mode !== session.mode || now.generation !== session.generation ||
          !session.dataOwnerId || now.dataOwnerId !== session.dataOwnerId || ports.ownerDataDir() !== root)
        throwIpcError('OWNER_CHANGED', 'Original organization review unavailable');
    };
    const paused = () => scope.isHeldForDesktop() || generation !== scope.profileHoldGeneration();
    const write = () => {
      identity();
      scope.assertCurrent();
      if (paused() || ports.passive()) throwIpcError('PRECONDITION_FAILED', 'Organization review writer changed');
    };
    const deliver = () => {
      identity();
      if (typeof scope.assertDeliveryCurrent === 'function') scope.assertDeliveryCurrent();
      else write();
    };
    write();
    const request = { write, deliver, paused, signal, responses: new Map<string, unknown>(), projecting: false };
    const task = reviewing.run(request, async () => {
      await Promise.resolve();
      write();
      try {
        return await reviews.organizationReviewUpdates();
      } catch (error) {
        deliver();
        if (!(error instanceof PausedReviewSync)) throw error;
        request.projecting = true;
        request.responses = error.responses;
        return reviews.organizationReviewUpdates();
      }
    });
    pending.add(task);
    try {
      const result = await task;
      deliver();
      return result;
    } finally { pending.delete(task); }
  }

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
    closed = true;
    for (const handler of quitHandlers.splice(0)) handler();
    const [drained] = await Promise.allSettled([prepared.dispose(), ...pending]);
    reviewing.disable();
    if (drained.status === 'rejected') throw drained.reason;
    for (const handler of quitHandlers.splice(0)) handler();
  }

  return { api, prepared, reviews: { ...reviews, organizationReviewUpdates: authorReviewUpdates },
    authorReviewUpdates, contributions, publisher, dispose };
}

export type HostPluginContribRuntime = ReturnType<typeof createHostPluginContribRuntime>;
