import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { User } from '../../../../desktop/src/shared/authUser.js';
import { ORGANIZATION_REVIEW_ID_PREFIX, type OrganizationReviewSnapshot } from '../../../../desktop/src/shared/pluginAuthor.js';
import type { ContributionTransferView, PluginReviewUpdate } from '../../../../desktop/src/shared/pluginContributions.js';
import type { ActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import type { GhostManager } from '../../../../desktop/src/main/cindy-brain/GhostManager.js';
import type { ConnectionTokenProvider } from '../../../../desktop/src/main/cindy-brain/connectionTokenProvider.js';
import type { PluginMarketApi } from '../../../../desktop/src/main/plugin-market/api.js';
import { createServerApiClient, RequestNotSentError, ServerApiError, type ApiFetchOptions } from '../../../../desktop/src/main/serverApiClient.js';
import { PluginAuthorApi } from '../../../../desktop/src/main/plugin-author/api.js';
import { ContributionApiCore, type ContributionApiPorts } from '../../../../desktop/src/main/plugin-contributions/apiCore.js';
import type { ContributionRequestScope } from '../../../../desktop/src/main/plugin-contributions/contributionPrepareCore.js';
import { createContributionQueryCore } from '../../../../desktop/src/main/plugin-contributions/contributionQueryCore.js';
import { createPreparedContributionStore } from '../../../../desktop/src/main/plugin-contributions/preparedCore.js';
import { createContributionReviewUpdates } from '../../../../desktop/src/main/plugin-contributions/reviewUpdatesCore.js';
import { createContributionsRuntime, type ContributionRuntimeScope } from '../../../../desktop/src/main/plugin-contributions/contributionsRuntimeCore.js';
import { PluginPublisherApiCore } from '../../../../desktop/src/main/plugin-publisher/apiCore.js';
import { createPutLocalFile, type PutDispatcherResolver } from '../../../../desktop/src/main/plugin-publisher/putObjectCore.js';
import { createPluginPublisherRuntime } from '../../../../desktop/src/main/plugin-publisher/publisherRuntimeCore.js';
import { authorReviewOrganizationLease } from './authorReviewIdentityCore.js';
import { HOST_EXECUTOR_CONTRIBUTION_WRITERS } from './plugin43/contributionHandoffReceiptCore.js';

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

type AuthorReviewWaiter = {
  write(): void;
  deliver(): void;
  paused(): boolean;
  signal: AbortSignal;
};

type AuthorReviewContext = {
  write(): void;
  deliver(): void;
  paused(): boolean;
  signal: AbortSignal;
  responses: Map<string, unknown>;
  projecting: boolean;
};

type AuthorReviewFlight = {
  waiters: Set<AuthorReviewWaiter>;
  rejectedWaiters: Set<AuthorReviewWaiter>;
  controller: AbortController;
  request: AuthorReviewContext;
  cancelled: boolean;
  reconcileSignal(): void;
  task: Promise<OrganizationReviewSnapshot>;
  settled: Promise<void>;
};

type HeldRequest = { waiters: Set<{ scope: ContributionRuntimeScope }>; paused: boolean; projecting: boolean; blocked: boolean;
  responses: Map<string, unknown>; marker?: { pluginId: string; key: string; file?: string } };

function deliverable(scope: ContributionRuntimeScope): void {
  if (typeof scope.assertDeliveryCurrent === 'function') scope.assertDeliveryCurrent();
  else scope.assertCurrent();
}

function anyWaiter(request: HeldRequest, check: (scope: ContributionRuntimeScope) => void): void {
  let failure: unknown;
  for (const { scope } of request.waiters) {
    try { check(scope); return; }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
  throwIpcError('CONNECTION_CANCELLED', 'Contribution document changed');
}

function pause(request: HeldRequest): boolean {
  if (!request.paused) {
    try { anyWaiter(request, scope => scope.assertCurrent()); return false; }
    catch {}
  }
  return request.paused = true;
}

function dispatch(request: HeldRequest | undefined, method?: string): void {
  if (!request) return;
  try { anyWaiter(request, scope => scope.assertCurrent()); }
  catch (error) {
    if ((method ?? 'GET').toUpperCase() === 'GET') request.blocked = true;
    throw error;
  }
}

const heldRequest = (waiter: { scope: ContributionRuntimeScope }, marker?: HeldRequest['marker']): HeldRequest =>
  ({ waiters: new Set([waiter]), paused: false, projecting: false, blocked: false, responses: new Map(), marker });

const deliveryScope = (scope: ContributionRuntimeScope, assertCurrent: () => void): ContributionRuntimeScope =>
  ({ assertCurrent, ...(scope.refresh && { refresh: () => scope.refresh!() }) });

function readsMarker(file: string, pluginId: string, key: string): boolean {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { const value = JSON.parse(fs.readFileSync(fd, 'utf8')); return Object.hasOwn(value.read, pluginId) && value.read[pluginId] === key; }
    finally { fs.closeSync(fd); }
  } catch { return false; }
}

function abortError(signal: AbortSignal): unknown {
  try { signal.throwIfAborted(); }
  catch (error) { return error; }
  return new DOMException('This operation was aborted', 'AbortError');
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(abortError(signal));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', handleAbort); resolve(value); },
      error => { signal.removeEventListener('abort', handleAbort); reject(error); },
    );
  });
}

const MAX_PREPARE_ERROR_CAUSE_DEPTH = 4;
const MAX_PREPARE_AGGREGATE_ERRORS = 32;

const PRE_CONNECT_TRANSPORT_ERROR_CODES = new Set<string>([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'EAI_FAIL',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

const CHROMIUM_PRE_CONNECT_ERRORS = new Set<string>([
  'net::ERR_INTERNET_DISCONNECTED',
  'net::ERR_NAME_NOT_RESOLVED',
  'net::ERR_CONNECTION_REFUSED',
  'net::ERR_ADDRESS_UNREACHABLE',
  'net::ERR_NETWORK_ACCESS_DENIED',
  'net::ERR_CERT_COMMON_NAME_INVALID',
  'net::ERR_CERT_DATE_INVALID',
  'net::ERR_CERT_AUTHORITY_INVALID',
]);

function isPrepareNotSentError(error: unknown, depth = 0): boolean {
  if (error instanceof RequestNotSentError) return true;
  if (error === null || typeof error !== 'object') return false;
  try {
    const value = error as { code?: unknown; errno?: unknown; syscall?: unknown; cause?: unknown };
    const code = typeof value.code === 'string' ? value.code : typeof value.errno === 'string' ? value.errno : undefined;
    if (code && (PRE_CONNECT_TRANSPORT_ERROR_CODES.has(code) || (code === 'ETIMEDOUT' && value.syscall === 'connect'))) {
      return true;
    }
    if (error instanceof Error && CHROMIUM_PRE_CONNECT_ERRORS.has(error.message)) {
      return true;
    }
    if (depth >= MAX_PREPARE_ERROR_CAUSE_DEPTH) return false;
    if (error instanceof AggregateError && Array.isArray(error.errors) && error.errors.length > 0) {
      return error.errors.length <= MAX_PREPARE_AGGREGATE_ERRORS &&
        error.errors.every(entry => isPrepareNotSentError(entry, depth + 1));
    }
    if (value.cause !== undefined) {
      return isPrepareNotSentError(value.cause, depth + 1);
    }
  } catch {
    return false;
  }
  return false;
}

type SubmissionDispatchHooks = {
  prepare(): () => void;
  commit(): void;
};

export function createHostPluginContribRuntime(ports: HostPluginContribPorts) {
  const reviewing = new AsyncLocalStorage<AuthorReviewContext>();
  const held = new AsyncLocalStorage<HeldRequest>();
  const submissionSignals = new AsyncLocalStorage<AbortSignal>();
  const submissionDispatchHooks = new AsyncLocalStorage<SubmissionDispatchHooks>();
  const flights = new Map<string, AuthorReviewFlight>();
  const reviewFlights = new Map<string, { request: HeldRequest; task: Promise<PluginReviewUpdate[]> }>();
  const pending = new Set<Promise<unknown>>();
  const activeSubmissions = new Map<string, PromiseWithResolvers<void>>();
  const submissionControllers = new Map<string, { controller: AbortController; owner: string }>();
  const pendingReleases = new Set<Promise<void>>();
  let closed = false;
  const withSubmissionSignal = (signal?: AbortSignal | null) => {
    const submission = submissionSignals.getStore();
    if (!submission) return signal ?? undefined;
    return signal ? AbortSignal.any([signal, submission]) : submission;
  };
  const serverFetch = createServerApiClient({
    fetch(input, init) {
      reviewing.getStore()?.write();
      dispatch(held.getStore(), init?.method);
      const signal = withSubmissionSignal(init?.signal);
      if (signal?.aborted) {
        return Promise.reject(new RequestNotSentError(abortError(signal)));
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      let rejectPrepare: (() => void) | undefined;
      if (method === 'POST') {
        const urlStr = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        try {
          const pathname = new URL(urlStr).pathname;
          if (pathname.endsWith('/api/plugin-contributions/prepare')) {
            rejectPrepare = submissionDispatchHooks.getStore()?.prepare();
          }
          if (/\/api\/plugin-contributions\/operations\/[^/]+\/commit$/.test(pathname)) submissionDispatchHooks.getStore()?.commit();
        } catch {}
      }
      const requestInit = signal ? { ...init, signal } : init;
      if (!rejectPrepare) return ports.fetch(input, requestInit);
      const clearPrepare = rejectPrepare;
      let responsePromise: Promise<Response>;
      try {
        responsePromise = ports.fetch(input, requestInit);
      } catch (error) {
        if (isPrepareNotSentError(error)) clearPrepare();
        throw error;
      }
      return responsePromise.then(
        response => {
          if (response.status >= 400 && response.status < 500 && response.status !== 408) {
            clearPrepare();
          }
          return response;
        },
        error => {
          if (isPrepareNotSentError(error)) clearPrepare();
          throw error;
        },
      );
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
  const authorReviewLease = () => {
    const state = ports.auth.state();
    return authorReviewOrganizationLease({
      boundaryPending: ports.boundaryPending(),
      isAuthenticated: state.isAuthenticated,
      user: state.user,
      ownerScopeKey: ports.ownerScopeKey(),
      realm: ports.auth.realm(),
    });
  };
  const organizationScope = () => {
    const lease = authorReviewLease();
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

  function settleSubmission(id: string): void {
    const waiter = activeSubmissions.get(id);
    if (waiter) {
      activeSubmissions.delete(id);
      waiter.resolve();
    }
    submissionControllers.delete(id);
  }

  function releasePreparedContribution(id: string): Promise<void> {
    const work = prepared.releasePreparedContribution(id);
    const settled = work.then(() => undefined, () => undefined).finally(() => {
      pendingReleases.delete(settled);
      settleSubmission(id);
    });
    pendingReleases.add(settled);
    return work;
  }

  const trackedPrepared = { ...prepared, releasePreparedContribution };

  const apiPorts: ContributionApiPorts = {
    ownerKey: prepared.contributionOwnerKey,
    assertOwner: prepared.assertContributionOwner,
    endpoint: ports.pluginEndpoint,
    authEndpoint: ports.authEndpoint,
    accessToken: ports.auth.accessToken,
    user: () => ports.auth.state().user,
    issuerFetch(url, init) {
      dispatch(held.getStore());
      const signal = withSubmissionSignal(init.signal);
      if (signal?.aborted) return Promise.reject(abortError(signal));
      return ports.fetch(url, signal ? { ...init, signal } : init);
    },
    async serverFetch<T>(route: string, options: ApiFetchOptions): Promise<T> {
      const request = held.getStore();
      const reading = (options.method ?? 'GET') === 'GET';
      if (request?.projecting) {
        if (!reading || !request.responses.has(route)) throwIpcError('PRECONDITION_FAILED', 'Review snapshot unavailable');
        return request.responses.get(route) as T;
      }
      const submission = submissionSignals.getStore();
      const merged = submission
        ? { ...options, signal: options.signal ? AbortSignal.any([options.signal, submission]) : submission }
        : options;
      const result = await serverFetch<T>(route, merged);
      if (request && reading) request.responses.set(route, result);
      return result;
    },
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
      if (!request) {
        const pending = held.getStore();
        return ports.passive() || (!!pending && pause(pending));
      }
      request.deliver();
      if (request.projecting) return true;
      if (request.paused()) throw new PausedReviewSync(request.responses);
      request.write();
      return ports.passive();
    },
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    reviewReadFile(name) {
      const file = contributionPath(name);
      const marker = held.getStore()?.marker;
      if (marker && marker.file === undefined) {
        marker.file = !marker.pluginId.startsWith(ORGANIZATION_REVIEW_ID_PREFIX) ? file : file + '.org-' +
          crypto.createHash('sha256').update(JSON.stringify(organizationScope()?.id ?? null)).digest('hex');
      }
      return file;
    },
  });

  async function reviewUpdates(scope?: ContributionRuntimeScope) {
    if (!scope) return reviews.reviewUpdates();
    scope.assertCurrent();
    const owner = prepared.contributionOwnerKey();
    const waiter = { scope };
    let flight = reviewFlights.get(owner);
    if (flight) flight.request.waiters.add(waiter);
    else {
      const request = heldRequest(waiter);
      const view: ContributionRuntimeScope = {
        assertCurrent: () => void pause(request),
        async refresh() {
          for (const { scope: item } of request.waiters) {
            try { item.assertCurrent(); } catch { continue; }
            if (item.refresh) return item.refresh();
          }
          return false;
        },
      };
      const run = async () => {
        const updates = await held.run(request, () => reviews.reviewUpdates(view));
        if (request.blocked) throwIpcError('PRECONDITION_FAILED', 'Review snapshot unavailable');
        return updates;
      };
      const created = {
        request,
        task: (async () => {
          try { return await run(); }
          catch (error) {
            if (!request.paused) throw error;
            request.projecting = true;
            return run();
          }
        })().finally(() => { if (reviewFlights.get(owner) === created) reviewFlights.delete(owner); }),
      };
      reviewFlights.set(owner, created);
      flight = created;
    }
    try {
      const updates = await flight.task;
      deliverable(scope);
      return updates;
    } finally { flight.request.waiters.delete(waiter); }
  }

  async function markReviewRead(pluginId: string, key: string, scope?: ContributionRuntimeScope) {
    if (!scope) return reviews.markReviewRead(pluginId, key);
    scope.assertCurrent();
    const request = heldRequest({ scope }, { pluginId, key });
    try { return await held.run(request, () => reviews.markReviewRead(pluginId, key, deliveryScope(scope, () => pause(request)))); }
    catch (error) {
      const { file } = request.marker!;
      if (!request.paused || !file || !readsMarker(file, pluginId, key)) throw error;
      deliverable(scope);
    }
  }

  async function authorReviewUpdates(scope: AuthorReviewScope) {
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Contribution runtime disposed');
    const original = authorReviewLease();
    const session = { ...ports.session() };
    const root = ports.ownerDataDir();
    const endpoint = ports.pluginEndpoint();
    const generation = scope.profileHoldGeneration();
    const signal = scope.signal;
    const sharedIdentity = () => {
      const now = ports.session();
      if (closed || !original || original !== authorReviewLease() || endpoint !== ports.pluginEndpoint() ||
          session.mode !== 'cloud' || now.mode !== session.mode || now.generation !== session.generation ||
          !session.dataOwnerId || now.dataOwnerId !== session.dataOwnerId || ports.ownerDataDir() !== root)
        throwIpcError('OWNER_CHANGED', 'Original organization review unavailable');
    };
    const identity = () => {
      signal.throwIfAborted();
      if (scope.signal !== signal) throwIpcError('OWNER_CHANGED', 'Original organization review unavailable');
      sharedIdentity();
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
    const key = JSON.stringify([original, session.mode, session.generation, session.dataOwnerId, root, endpoint]);
    const waiter: AuthorReviewWaiter = { write, deliver, paused, signal };
    for (;;) {
      let flight = flights.get(key);
      if (flight) {
        if (flight.cancelled || flight.controller.signal.aborted || flight.request.projecting) {
          await awaitWithSignal(flight.settled, signal);
          write();
          continue;
        }
        flight.waiters.add(waiter);
      } else {
        const waiters = new Set<AuthorReviewWaiter>([waiter]);
        const rejectedWaiters = new Set<AuthorReviewWaiter>();
        const controller = new AbortController();
        const created: AuthorReviewFlight = {
          waiters,
          rejectedWaiters,
          controller,
          cancelled: false,
          reconcileSignal() {
            if (waiters.size === 0 || [...waiters].every(item => item.signal.aborted)) {
              created.cancelled = true;
              controller.abort();
            }
          },
          request: {
            write() {
              sharedIdentity();
              if (ports.passive()) throwIpcError('PRECONDITION_FAILED', 'Organization review writer changed');
              let failure: unknown;
              let hasFailure = false;
              for (const item of waiters) {
                try { item.write(); return; }
                catch (error) { rejectedWaiters.add(item); failure = error; hasFailure = true; }
              }
              created.cancelled = true;
              controller.abort();
              if (hasFailure) throw failure;
              throwIpcError('CONNECTION_CANCELLED', 'Organization review caller retired');
            },
            deliver() {
              sharedIdentity();
              let failure: unknown;
              let hasFailure = false;
              for (const item of waiters) {
                try { item.deliver(); return; }
                catch (error) { rejectedWaiters.add(item); failure = error; hasFailure = true; }
              }
              created.cancelled = true;
              controller.abort();
              if (hasFailure) throw failure;
              throwIpcError('CONNECTION_CANCELLED', 'Organization review caller retired');
            },
            paused() {
              let deliverablePaused = false;
              for (const item of waiters) {
                try { item.write(); return false; }
                catch {
                  try {
                    item.deliver();
                    if (item.paused()) deliverablePaused = true;
                  } catch {}
                }
              }
              return deliverablePaused;
            },
            signal: controller.signal,
            responses: new Map<string, unknown>(),
            projecting: false,
          },
          task: undefined as never,
          settled: undefined as never,
        };
        created.task = (async () => {
          try {
            return await reviewing.run(created.request, async () => {
              await Promise.resolve();
              created.request.write();
              try {
                return await reviews.organizationReviewUpdates();
              } catch (error) {
                created.request.deliver();
                if (!(error instanceof PausedReviewSync)) throw error;
                created.request.projecting = true;
                created.request.responses = error.responses;
                return reviews.organizationReviewUpdates();
              }
            });
          } finally {
            if (flights.get(key) === created) flights.delete(key);
          }
        })();
        created.settled = created.task.then(() => undefined, () => undefined);
        flights.set(key, created);
        pending.add(created.settled);
        void created.settled.finally(() => pending.delete(created.settled));
        flight = created;
      }
      try {
        const result = await awaitWithSignal(flight.task, signal, () => {
          flight.waiters.delete(waiter);
          flight.reconcileSignal();
        });
        deliver();
        return result;
      } catch (error) {
        if (flight.cancelled && !signal.aborted && !flight.rejectedWaiters.has(waiter)) {
          write();
          await awaitWithSignal(flight.settled, signal);
          write();
          continue;
        }
        throw error;
      } finally {
        flight.waiters.delete(waiter);
      }
    }
  }

  const putFile = createPutLocalFile(ports.putDispatcher);

  const contributions = createContributionsRuntime({
    api,
    prepared: trackedPrepared,
    manager: ports.manager,
    contributionPath,
    ledgerPath,
    passive: ports.passive,
    endpoint: ports.pluginEndpoint,
    development: ports.development,
    writers: HOST_EXECUTOR_CONTRIBUTION_WRITERS,
    putLocalFile: putFile,
    isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
    clientVersion: ports.appVersion,
    uploadLog: ports.log,
    queryTransport: {
      auth: { getAccessToken: ports.auth.accessToken, refresh: ports.auth.refresh, invalidateSession: ports.auth.invalidateSession },
      locale: ports.locale,
      log: ports.log,
    },
    outboundFetch: (url, init) => ports.fetch(url, init),
    watch({ authChanged, quit }) {
      ports.auth.onChange(() => {
        authChanged();
        for (const { controller, owner } of submissionControllers.values()) {
          try { prepared.assertContributionOwner(owner); }
          catch { controller.abort(); }
        }
      });
      quitHandlers.push(() => {
        for (const { controller } of submissionControllers.values()) controller.abort();
        quit();
      });
    },
  });

  async function submitContribution(
    preparedId: string,
    assertCaller?: () => Promise<void>,
    scope?: ContributionRuntimeScope,
    hooks?: {
      onPreAdmissionReject?: () => void;
      onPrepareDispatch?: () => void;
      onPrepareRejected?: () => void;
      onCommitDispatch?: () => void;
      onSettled?: (operation: ContributionTransferView['operation']) => void;
    },
  ) {
    if (closed) throwIpcError('PRECONDITION_FAILED', 'Contribution runtime disposed');
    if (activeSubmissions.has(preparedId)) {
      return contributions.submitContribution(preparedId, assertCaller, scope);
    }
    const owner = prepared.getPreparedContribution(preparedId).owner;
    const waiter = Promise.withResolvers<void>();
    const controller = new AbortController();
    activeSubmissions.set(preparedId, waiter);
    submissionControllers.set(preparedId, { controller, owner });
    const guardedCaller = async () => {
      prepared.assertContributionOwner(owner);
      if (controller.signal.aborted) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
      await assertCaller?.();
      prepared.assertContributionOwner(owner);
      if (controller.signal.aborted) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
    };
    let prepareAttempt = 0;
    const dispatchHooks: SubmissionDispatchHooks = {
      prepare() {
        const attempt = ++prepareAttempt;
        hooks?.onPrepareDispatch?.();
        return () => {
          if (attempt === prepareAttempt) hooks?.onPrepareRejected?.();
        };
      },
      commit: hooks?.onCommitDispatch ?? (() => {}),
    };
    try {
      const view = await submissionSignals.run(controller.signal, () =>
        submissionDispatchHooks.run(dispatchHooks, () =>
          contributions.submitContribution(preparedId, guardedCaller, scope, hooks?.onSettled)));
      if (view.localId !== preparedId) settleSubmission(preparedId);
      return view;
    } catch (error) {
      hooks?.onPreAdmissionReject?.();
      settleSubmission(preparedId);
      throw error;
    }
  }

  function cancelContribution(id: string): void {
    const active = submissionControllers.get(id);
    let cancelledActive = false;
    if (active) {
      prepared.assertContributionOwner(active.owner);
      active.controller.abort();
      cancelledActive = true;
    }
    try {
      contributions.cancelContribution(id);
    } catch (error) {
      if (!cancelledActive) throw error;
    }
  }

  function abortAllSubmissions(): void {
    for (const { controller } of submissionControllers.values()) controller.abort();
    contributions.abortAllSubmissions();
  }

  function abortForeignSubmissions(): void {
    contributions.abortForeignSubmissions();
    for (const { controller, owner } of submissionControllers.values()) {
      try { prepared.assertContributionOwner(owner); }
      catch { controller.abort(); }
    }
  }

  async function drainContributions(): Promise<void> {
    while (activeSubmissions.size > 0 || pendingReleases.size > 0) {
      const snapshot = [
        ...[...activeSubmissions.values()].map(item => item.promise),
        ...pendingReleases,
      ];
      await Promise.allSettled(snapshot);
    }
  }

  async function cancelPluginReview(pluginId: string, release: { releaseId: string; sha256: string; revision: string },
    assertCaller?: () => Promise<void>, scope?: ContributionRuntimeScope) {
    if (!scope) return contributions.cancelPluginReview(pluginId, release, assertCaller);
    return (await writableQueries(scope, assertCaller)).cancelPluginReview(pluginId, release);
  }

  async function delistPlugin(input: Parameters<typeof contributions.delistPlugin>[0],
    assertCaller?: () => Promise<void>, scope?: ContributionRuntimeScope) {
    if (!scope) return contributions.delistPlugin(input, assertCaller);
    return (await writableQueries(scope, assertCaller)).delistPlugin(input);
  }

  async function writableQueries(scope: ContributionRuntimeScope, assertCaller?: () => Promise<void>) {
    const writable = () => {
      scope.assertCurrent();
      if (ports.passive()) throwIpcError('PRECONDITION_FAILED', 'Use the active Cindy instance for publishing');
    };
    writable();
    const client = api(assertCaller, deliveryScope(scope, () => deliverable(scope)));
    const authorize = async (renew?: boolean) => {
      writable();
      await assertCaller?.();
      const authorization = await client.authorize(renew);
      await assertCaller?.();
      return authorization;
    };
    const { subject } = await authorize();
    return createContributionQueryCore({
      strict: {
        subject,
        signal: new AbortController().signal,
        assertDispatch(token) {
          writable();
          if (ports.auth.accessToken() !== token) throwIpcError('OWNER_CHANGED', 'Contribution account changed');
        },
      },
      authorize,
      assertCurrent: client.assertCurrent,
      assertWritableInstance: writable,
      intentDirectory: () => contributionPath('cancel-review'),
      installation: () => ({ state: 'unavailable' }),
      clientVersion: ports.appVersion(),
      transport: {
        auth: { getAccessToken: ports.auth.accessToken, refresh: ports.auth.refresh, invalidateSession: ports.auth.invalidateSession },
        locale: ports.locale,
        log: ports.log,
        async outboundFetch(url, init, beforeDispatch) {
          await assertCaller?.();
          beforeDispatch();
          return ports.fetch(url, init);
        },
      },
    });
  }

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
    for (const { controller } of submissionControllers.values()) controller.abort();
    for (const handler of quitHandlers.splice(0)) handler();
    await drainContributions();
    const [drained] = await Promise.allSettled([prepared.dispose(), ...pending]);
    await drainContributions();
    reviewing.disable();
    if (drained.status === 'rejected') throw drained.reason;
    for (const handler of quitHandlers.splice(0)) handler();
  }

  return { api, prepared: trackedPrepared, reviews: { ...reviews, organizationReviewUpdates: authorReviewUpdates, reviewUpdates, markReviewRead },
    authorReviewUpdates, contributions: { ...contributions, submitContribution, cancelContribution, abortAllSubmissions, abortForeignSubmissions, cancelPluginReview, delistPlugin },
    publisher, drainContributions, dispose };
}

export type HostPluginContribRuntime = ReturnType<typeof createHostPluginContribRuntime>;
