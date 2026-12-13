import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isValidPluginResourceId, parsePutMyPluginReview, parsePutMyPluginReviewResponse } from '@cindy/plugin-protocol';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginReviewTarget } from '../../../desktop/src/shared/pluginMarket.js';
import { readBuiltinSeededIds, readBuiltinSeedVersion, seedIsNewerThanStore } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { installedMarketManifestIdentity, verifyInstalledMarketManifest } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { installedGhostMatchingMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { PluginMarketLedger, pluginMarketLedgerRevision } from '../../../desktop/src/main/plugin-market/ledger.js';
import { PluginMarketApi, type Fetcher } from '../../../desktop/src/main/plugin-market/api.js';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.js';
import { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
import { runMarketOperation } from '../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import type { SharedWiringServices } from '../assembly/wiring/services.js';
import type { PluginsServices } from '../assembly/wiring/plugins.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import { createModelMarketEndpointReader } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { marketSeedRoots } from '../plugins-installed.js';
import { createHostPluginMarketFetcher } from './plugin-market-reads.js';

type Runtime = Pick<NonNullable<PluginsServices['plugins']>,
  'manager' | 'root' | 'ownerId' | 'current' | 'assertPluginAvailable' | 'profileDir' | 'isAvailableForSessionReadOnly'>;

interface Lease {
  readonly profile: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

interface MarketPorts extends Pick<SharedWiringServices,
  'profileDir' | 'sessionControlAdmission' | 'hostWriteRefusal' | 'serverApi' | 'account'> {
  readonly admission: Lease | null;
  readonly plugins: Runtime | null;
  readonly accountUser: Pick<NonNullable<SharedWiringServices['accountUser']>, 'id' | 'membershipKind' | 'orgId' | 'orgSlug'> | null;
  readonly layout: Pick<PluginsServices['layout'], 'configDir' | 'version' | 'packaged'>;
  readonly currentSessionToken: string | null;
  readonly inputQueue: { profileHoldGeneration(): number; profileHoldReason(): unknown };
}

type ReviewInput = Parameters<PluginMarketService['putMyReview']>[1];

interface Request {
  readonly signal: AbortSignal;
  readonly runtime: Runtime;
  readonly installed: ReturnType<typeof roster>;
  check(): void;
  deliver(): void;
  verifyInstallation?: (path: string) => void;
  attempted: boolean;
  committed: boolean;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'The original Plugin market request is no longer current');
}

function notInstalled(): never {
  throwIpcError('PLUGIN_NOT_INSTALLED', 'Plugin has no matching market installation');
}

function ownerKey({ mode, dataOwnerId, generation }: ReturnType<typeof getActiveAppSession>) {
  return JSON.stringify([mode, dataOwnerId, generation]);
}

function revision(runtime: Runtime) {
  return JSON.stringify([runtime.manager.installationRevision(), pluginMarketLedgerRevision()]);
}

function roster(runtime: Runtime) {
  return runtime.manager.readUninstallRoster() ?? changed();
}

function realmOf(ports: MarketPorts) {
  const region = ports.account.realm ?? resolveHostRegion();
  if (region !== 'cn' && region !== 'global') changed();
  return region;
}

function captureIdentity(ports: MarketPorts, endpoint: () => string) {
  const runtime = ports.plugins ?? changed();
  const session = getActiveAppSession();
  const { mode, dataOwnerId, generation } = session;
  const realm = realmOf(ports);
  const serverRoot = endpoint().replace(/\/+$/, '');
  if (!serverRoot || !dataOwnerId || mode === 'signed-out' || isAppSessionBoundaryPending() ||
      !runtime.current() || runtime.ownerId !== dataOwnerId ||
      runtime.profileDir !== ports.profileDir || getUserDataDir() !== ports.profileDir ||
      runtime.root('plugin-market') !== ownerScopedUserDataPath('plugin-market')) changed();
  const url = new URL(serverRoot);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) changed();
  const user = ports.accountUser;
  if (mode === 'cloud' && (!ports.account.authenticated || user?.id !== dataOwnerId || !ports.currentSessionToken)) changed();
  if (mode === 'local' && (ports.account.authenticated || user || ports.currentSessionToken)) changed();
  const owner = ownerKey(session);
  const key = JSON.stringify([ports.profileDir, owner, realm, serverRoot, user?.membershipKind, user?.orgId, user?.orgSlug]);
  return {
    runtime,
    manager: runtime.manager,
    key,
    owner,
    mode,
    dataOwnerId,
    generation,
    realm,
    serverRoot,
  };
}

type Identity = ReturnType<typeof captureIdentity>;

function marketTransport(ports: MarketPorts, identity: Identity, request: () => Request): Fetcher {
  const { runtime, mode, serverRoot } = identity;
  const transport = createHostPluginMarketFetcher(ports.serverApi, () => serverRoot);
  return async <T>(path: string, options: Parameters<Fetcher>[1]) => {
    const call = request();
    if (call.runtime !== runtime || call.attempted) changed();
    call.check();
    const method = options.method ?? 'GET';
    const write = method === 'PUT';
    if (write) {
      if (!call.verifyInstallation || mode !== 'cloud' || !options.token ||
          options.token !== ports.currentSessionToken) changed();
      call.attempted = true;
    } else if (method !== 'GET' && !(method === 'POST' && path.split('?')[0] === '/api/plugins/resolve')) {
      changed();
    }
    let token: string | null = null;
    let dispatched = false;
    const authenticated = mode === 'cloud' && options.token !== null;
    const settings = {
      ...options,
      signal: options.signal ? AbortSignal.any([call.signal, options.signal]) : call.signal,
      redirect: 'error' as const,
      token: write ? options.token : authenticated ? undefined : null,
      skipAutoRefresh: write || !authenticated,
      skipSessionInvalidation: true,
      transientGatewayRetries: 0 as const,
      authAdmission() {
        call.check();
        return !write && authenticated && token === ports.currentSessionToken;
      },
      beforeHop(base: string) {
        call.check();
        if (base !== serverRoot) changed();
        options.beforeHop?.(base);
        token = ports.currentSessionToken;
      },
      beforeDispatch() {
        call.check();
        if (token !== ports.currentSessionToken) changed();
        if (write) {
          if (dispatched || options.token !== token) changed();
          call.verifyInstallation!(path);
        }
        options.beforeDispatch?.();
        call.check();
        dispatched = true;
      },
    };
    const result = await transport<T>(path, settings);
    if (!dispatched) changed();
    if (write) {
      parsePutMyPluginReviewResponse(result);
      call.committed = true;
    }
    call.deliver();
    return result;
  };
}

function createCatalog(ports: MarketPorts, identity: Identity, request: () => Request) {
  const { runtime, manager, mode, dataOwnerId, generation, serverRoot } = identity;
  const endpoint = () => serverRoot;
  const api = new PluginMarketApi(marketTransport(ports, identity, request), () => ports.layout.version, endpoint);
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const locale = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const service = new PluginMarketService(api, ledger, undefined, undefined, {
    endpoint,
    getAuthState: () => ({
      mode,
      dataOwnerId,
      ownerGeneration: generation,
      isAuthenticated: ports.account.authenticated,
      user: ports.accountUser,
    }),
    getAccessToken: () => ports.currentSessionToken,
    locale: locale.getResolvedMainLocale,
    getGhostManager: () => manager,
    readInitializedGhostUninstallRoster: () => request().installed,
    isGhostAvailableForActiveSession: id => runtime.isAvailableForSessionReadOnly(id, request().installed),
    builtinSeedYieldsToStoreVersion(id, storeVersion) {
      try {
        if (!readBuiltinSeededIds(runtime.root('cindy-brain')).includes(id)) return false;
      } catch {
        return false;
      }
      const seed = readBuiltinSeedVersion([...marketSeedRoots(manager)], id);
      return seed === null || !seedIsNewerThanStore(seed, storeVersion);
    },
    defaultInstallSubject(session) {
      request().check();
      if (session.mode !== mode || session.dataOwnerId !== dataOwnerId || session.generation !== generation) changed();
      return dataOwnerId;
    },
  });

  function installation(pluginId: string, version: string) {
    const records = Object.values(ledger.read().installations).filter(row =>
      row.installed && row.pluginId === pluginId && (row.source === 'market' || row.source === 'legacy-adopted') &&
      (!row.serverRoot || row.serverRoot === serverRoot));
    if (records.length !== 1) notInstalled();
    const record = records[0]!;
    const ghost = installedGhostMatchingMarketPlugin(record, roster(runtime)) ?? notInstalled();
    if (ghost.manifest.version !== version) notInstalled();
    const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!snapshot.ok || !verifyInstalledMarketManifest(record, installedMarketManifestIdentity(snapshot.snapshot))) {
      notInstalled();
    }
    return {
      proof: JSON.stringify([
        record, installedGhostStoragePart(ghost), ghost.dir, ghost.approval, snapshot.snapshot.rawManifestSha256,
      ]),
      releaseId: record.version === version ? record.releaseId : undefined,
    };
  }

  async function put(target: PluginReviewTarget, input: ReviewInput) {
    const call = request();
    if (mode !== 'cloud') throwIpcError('PERMISSION_DENIED', 'Sign in to review');
    const { pluginId, ownerKey: targetOwner, serverRoot: targetRoot } = target;
    if (!isValidPluginResourceId(pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
    if (targetRoot !== serverRoot || targetOwner !== createHash('sha256').update(identity.owner).digest('hex')) changed();
    let draft;
    try {
      draft = parsePutMyPluginReview({
        anonymous: input.anonymous,
        stars: input.stars,
        text: input.text,
        installedVersion: 'pending',
      });
    } catch {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin review');
    }
    const current = await service.reviewTarget({ pluginId });
    call.check();
    if (current.ownerKey !== targetOwner || current.serverRoot !== targetRoot || current.pluginId !== pluginId) changed();
    const version = current.installedVersion ?? notInstalled();
    const { proof, releaseId } = installation(pluginId, version);
    const token = ports.currentSessionToken ?? changed();
    call.verifyInstallation = path => {
      if (path !== '/api/plugins/' + encodeURIComponent(pluginId) + '/reviews/mine') changed();
      if (installation(pluginId, version).proof !== proof) changed();
    };
    return api.putMyReview(pluginId, {
      anonymous: draft.anonymous, stars: draft.stars, text: draft.text,
      installedVersion: version, ...(releaseId ? { installedReleaseId: releaseId } : {}),
    }, {
      token,
      assertCurrent() {
        if (ports.currentSessionToken !== token) changed();
        call.deliver();
      },
    });
  }

  return { identity, service, put };
}

export function createHostMarketServiceOwner(ports: MarketPorts) {
  const requests = new AsyncLocalStorage<Request>();
  const endpoint = createModelMarketEndpointReader(() => realmOf(ports), ports.layout.configDir);
  let active: ReturnType<typeof createCatalog> | undefined;

  function capture(ctx: HostIpcHandlerContext) {
    const doc = ctx.callerDocument;
    if (ctx.caller !== 'local' || !doc || !ctx.assertCallerAuthorized ||
        !ctx.registerReplyCheck || !ctx.onReplyFinished) changed();
    ctx.assertCallerAuthorized();
    const lifetime = getHostDocumentLifetime(ctx);
    const finished = new AbortController();
    const signal = AbortSignal.any([lifetime, ctx.signal, finished.signal]);
    ctx.onReplyFinished(() => finished.abort());
    const identity = captureIdentity(ports, endpoint);
    const { runtime, manager, owner, dataOwnerId, generation, serverRoot, realm, key } = identity;
    const lease = ports.admission ?? changed();
    const session = ports.sessionControlAdmission?.current() ?? changed();
    const profile = realpathSync.native(ports.profileDir);
    const holdGeneration = ports.inputQueue.profileHoldGeneration();
    const originalRevision = revision(runtime);
    const current = () => {
      if (signal.aborted || ctx.callerDocument !== doc || getHostDocumentLifetime(ctx) !== lifetime ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== generation ||
          lease !== ports.admission || lease.profile !== profile || session.profile !== profile ||
          session !== ports.sessionControlAdmission?.current() || revision(runtime) !== originalRevision) changed();
      ctx.assertCallerAuthorized!();
      const next = captureIdentity(ports, endpoint);
      if (next.runtime !== runtime || next.manager !== manager || next.key !== key) changed();
    };
    const strict = () => {
      current();
      lease.assertCurrent();
      session.assertCurrent();
      runtime.assertPluginAvailable();
      if (ports.hostWriteRefusal() || ports.inputQueue.profileHoldReason() ||
          holdGeneration !== ports.inputQueue.profileHoldGeneration()) changed();
    };
    strict();
    const installed = roster(runtime);
    strict();
    if (!active || active.identity.runtime !== runtime || active.identity.manager !== manager || active.identity.key !== key) {
      active = createCatalog(ports, identity, () => requests.getStore() ?? changed());
    }
    const catalog = active;
    const call: Request = {
      runtime,
      installed,
      signal,
      attempted: false,
      committed: false,
      check() {
        if (active !== catalog) changed();
        strict();
      },
      deliver() {
        if (!call.committed || !lease.assertDeliveryCurrent) return call.check();
        if (active !== catalog) changed();
        current();
        lease.assertDeliveryCurrent();
        if (!ports.inputQueue.profileHoldReason()) {
          session.assertCurrent();
          runtime.assertPluginAvailable();
        }
        const refusal = ports.hostWriteRefusal();
        if (refusal && (typeof refusal !== 'string' || refusal !== ports.inputQueue.profileHoldReason())) changed();
      },
    };
    ctx.registerReplyCheck(() => {
      try {
        call.deliver();
        return true;
      } catch {
        return false;
      }
    });
    const authority = {
      scope: () => ({
        owner,
        serverRoot,
        realm,
        document: doc,
        revision: originalRevision,
        holdGeneration,
      }),
      assertCurrent: call.check,
      assertReply: call.deliver,
    };
    return { call, catalog, authority };
  }

  type Catalog = ReturnType<typeof createCatalog>;
  function bind<A extends unknown[], R>(invoke: (catalog: Catalog, ...args: A) => Promise<R>) {
    return async (ctx: HostIpcHandlerContext, ...args: A): Promise<R> => {
      try {
        const { call, catalog, authority } = capture(ctx);
        return await requests.run(call, () => runMarketOperation(authority, () => invoke(catalog, ...args)));
      } catch (error) {
        const mapped = pluginMarketIpcError(error);
        throwIpcError(isIpcError(mapped) ? mapped.code : 'INTERNAL', 'Plugin market operation failed');
      }
    };
  }
  return {
    'plugin-market:snapshot': bind(({ service }) => service.snapshot({ discoveryOnly: true })),
    'plugin-market:query': bind(({ service }, ...args: Parameters<PluginMarketService['query']>) => service.query(...args)),
    'plugin-market:recommendations': bind(({ service }, ids?: unknown) => service.recommendations(ids, 'public')),
    'plugin-market:lookup': bind(({ service }, ids: string[]) => service.lookup(ids)),
    'plugin-market:detail': bind((
      { service },
      pluginId: string,
      options?: { includeReadme?: boolean; includeUpdates?: boolean },
    ) => service.detail(pluginId, {
      includeReadme: options?.includeReadme !== false,
      includeUpdates: options?.includeUpdates === true,
    })),
    'plugin-market:review-target': bind(({ service }, ...args: Parameters<PluginMarketService['reviewTarget']>) => service.reviewTarget(...args)),
    'plugin-market:reviews': bind(({ service }, ...args: Parameters<PluginMarketService['reviews']>) => service.reviews(...args)),
    'plugin-market:my-review': bind(({ service }, target: PluginReviewTarget) => service.myReview(target)),
    'plugin-market:put-my-review': bind(({ put }, target: PluginReviewTarget, input: ReviewInput) => put(target, input)),
  };
}
