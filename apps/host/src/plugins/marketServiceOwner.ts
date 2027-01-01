import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isValidPluginResourceId, parsePutMyPluginReview, parsePutMyPluginReviewResponse, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { pendingUpdateForGhost } from '../../../desktop/src/main/plugin-market/pendingUpdateCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { GHOST_INSTALL_MANIFEST_MAX_BYTES, isSafeGhostRelativePath } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { parseCustomMarketPluginId, type PluginMarketItem, type PluginMarketLocalIconRequest,
  type PluginReviewTarget } from '../../../desktop/src/shared/pluginMarket.js';
import { readBuiltinSeededIds, readBuiltinSeedVersion, seedIsNewerThanStore } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { installedMarketManifestIdentity, verifyInstalledMarketManifest } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { installedGhostMatchingMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { PluginMarketLedger, pluginMarketLedgerRevision } from '../../../desktop/src/main/plugin-market/ledger.js';
import { PluginMarketApi, type Fetcher } from '../../../desktop/src/main/plugin-market/api.js';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.js';
import { marketPackageReads } from '../../../desktop/src/main/plugin-market/stage5MarketShareCore.js';
import { discoveredPackageReads, MARKETPLACE_MANIFEST_PATHS } from '../../../desktop/src/main/plugin-market/sources/discover.js';
import { marketCloneSlug, readOnlyMarketSources } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import type { PluginMarketSnapshotOptions } from '../../../desktop/src/main/plugin-market/service.js';
import type { PluginMarketRateLimitEvent } from '../../../desktop/src/main/plugin-market/rateLimit.js';
import { PluginMarketService } from '../../../desktop/src/main/plugin-market/service.js';
import { runMarketOperation } from '../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import type { SharedWiringServices } from '../assembly/wiring/services.js';
import type { PluginsServices } from '../assembly/wiring/plugins.js';
import { createIconRuntime } from '../agent/wave4/iconRuntime.js';
import type { HostMarketIdleUpgradePorts, HostMarketSystemIdleSample } from '../agent/wave4/marketIdleUpgradeCore.js';
import { createHostMarketRemovalRuntime } from '../agent/wave4/marketRemovalReconcileCore.js';
import {
  MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
  MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
} from '../../../../packages/maker-shared/src/hostMarketInstallProtocol.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import { createModelMarketEndpointReader } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { marketSeedRoots } from '../plugins-installed.js';
import { createHostPluginMarketFetcher } from './plugin-market-reads.js';

const MAX_ICON_PROOFS = 8192;

type FullRuntime = NonNullable<PluginsServices['plugins']>;
type Runtime = Pick<FullRuntime,
  'manager' | 'root' | 'ownerId' | 'current' | 'assertPluginAvailable' | 'profileDir' | 'isAvailableForSessionReadOnly'> & {
  readonly uninstall?: FullRuntime['uninstall'];
  readonly acquireMutationLease?: FullRuntime['acquireMutationLease'];
  readonly updateLocalPackage?: FullRuntime['updateLocalPackage'];
  readonly isPluginBusy?: FullRuntime['isPluginBusy'];
  readonly readPluginLastActivityAt?: FullRuntime['readPluginLastActivityAt'];
  readonly readPluginLastAutonomousActivityAt?: FullRuntime['readPluginLastAutonomousActivityAt'];
  readonly reconcileAfterMarketChange?: FullRuntime['reconcileAfterMarketChange'];
  readonly onResumeAfterDesktop?: FullRuntime['onResumeAfterDesktop'];
  readonly publish?: FullRuntime['publish'];
  readonly identity?: FullRuntime['identity'];
};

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
  readonly publish?: (channel: string, payload: unknown) => void;
  readonly urlOptions?: () => PluginObjectUrlOptions | undefined;
  readonly downloadFetch?: typeof fetch;
  readonly idleUpgrade?: HostMarketIdleUpgradePorts;
}

type ReviewInput = Parameters<PluginMarketService['putMyReview']>[1];

interface Request {
  readonly signal: AbortSignal;
  readonly runtime: Runtime;
  readonly installed: ReturnType<typeof roster>;
  check(): void;
  deliver(): void;
  write?: { path: string; kind: 'review'; verifyInstallation(): void } | { path: string; kind: 'feedback' };
  readonly lease: Lease;
  verifyIcons?: () => void;
  attempted: boolean;
  completed: boolean;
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

function physicalStamp(file: string, directory: boolean) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) changed();
  return [realpathSync.native(file), String(stat.dev), String(stat.ino), directory ? null : String(stat.ctimeNs)];
}

function sourceProjection(runtime: Runtime, icons: PluginMarketLocalIconRequest[]) {
  const names = new Set(icons.map(icon => parseCustomMarketPluginId(icon.pluginId)?.marketName));
  const file = runtime.root('plugin-market', 'sources.v1.json');
  const root = physicalStamp(runtime.root('plugin-market'), true);
  const stamp = physicalStamp(file, false) ?? physicalStamp(file + '.bak', false);
  const sources = new MarketSourceStore(file).list({ repair: false }).filter(config => names.has(config.name));
  return JSON.stringify([root, stamp, sources.map(config => {
    if (config.source.type === 'local') return [config, physicalStamp(config.source.path, true)];
    const slug = marketCloneSlug(config.name, config.source);
    const slot = physicalStamp(runtime.root('plugin-market', 'sources', slug), true);
    const pointer = runtime.root('plugin-market', 'sources', slug, 'current');
    return [config, slot, physicalStamp(pointer, false) ?? physicalStamp(pointer + '.bak', false)];
  })]);
}

async function pinIconFiles(call: Request, icons: PluginMarketLocalIconRequest[]) {
  const files = new Map<string, () => void>();
  const indexes = new WeakMap<object, () => void>();
  const sources = readOnlyMarketSources(call.runtime.root('plugin-market'), call.check, root => {
    const reader = marketPackageReads(root, call.deliver);
    const tracked = {
      ...reader,
      async read(file: string, limit: number) {
        const data = await reader.read(file, limit);
        const selected = MARKETPLACE_MANIFEST_PATHS.find(name => file.endsWith(path.sep + path.normalize(name)));
        if (selected) {
          const opened = data.stat;
          const marketRoot = file.slice(0, -path.normalize(selected).length);
          indexes.set(tracked, () => {
            if (MARKETPLACE_MANIFEST_PATHS.find(name => existsSync(path.join(marketRoot, name))) !== selected) changed();
            const stat = reader.file(file);
            if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.ctimeNs !== opened.ctimeNs) changed();
          });
        }
        return data;
      },
    };
    return tracked;
  });
  const groups = Map.groupBy(icons, icon => parseCustomMarketPluginId(icon.pluginId)?.marketName);
  for (const [name, entries] of groups) {
    if (!name) continue;
    try {
      await sources.withDiscoveredSource(name, async ({ result }) => {
        if (!result.ok) return;
        for (const { pluginId } of entries) {
          const id = parseCustomMarketPluginId(pluginId)?.ghostId;
          const plugin = result.marketplace.plugins.find(candidate => candidate.ghostId === id);
          if (!plugin || !isSafeGhostRelativePath(plugin.manifest.icon)) continue;
          const reads = discoveredPackageReads.get(plugin) ?? changed();
          const file = path.join(plugin.dir, plugin.manifest.icon);
          const manifest = path.join(plugin.dir, 'ghost.json');
          const checkIndex = indexes.get(reads) ?? changed();
          const stamp = () => [manifest, file].map(target => {
            const stat = reads.file(target);
            return [stat.dev, stat.ino, stat.ctimeNs].join(':');
          }).join('/');
          try {
            const original = stamp();
            files.set(pluginId, () => {
              checkIndex();
              if (stamp() !== original) changed();
            });
          } catch { call.check(); }
        }
      });
    } catch (error) {
      call.check();
      if (isIpcError(error) && error.code === 'PRECONDITION_FAILED') throw error;
    }
  }
  return files;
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
    const write = method === 'PUT' ? call.write : undefined;
    if (method === 'PUT') {
      if (!write || path !== write.path || mode !== 'cloud' || !options.token ||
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
      skipAutoRefresh: Boolean(write) || !authenticated,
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
          if (write.kind === 'review') write.verifyInstallation();
        }
        options.beforeDispatch?.();
        call.check();
        dispatched = true;
      },
    };
    const result = await transport<T>(path, settings);
    if (!dispatched) changed();
    if (write?.kind === 'review') {
      parsePutMyPluginReviewResponse(result);
      call.completed = true;
    }
    call.deliver();
    return result;
  };
}

function createCatalog(ports: MarketPorts, identity: Identity, request: () => Request, writes: { tail: Promise<void> }) {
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
    call.write = {
      kind: 'review', path: '/api/plugins/' + encodeURIComponent(pluginId) + '/reviews/mine',
      verifyInstallation() {
        if (installation(pluginId, version).proof !== proof) changed();
      },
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

  const projections = new Map<string, string>();

  function projection(installed: Request['installed']) {
    const rows = installed.map(ghost => [installedGhostStoragePart(ghost), ghost.dir, physicalStamp(ghost.dir, true),
      ghost.manifest, ghost.approval, ghost.enabled, ghost.installedPackageSha256]);
    return createHash('sha256').update(JSON.stringify([revision(runtime), rows, ledger.read().installations])).digest('hex');
  }

  async function project<T extends PluginMarketItem | { items: PluginMarketItem[] }>(result: Promise<T>) {
    const page = await result;
    const items: PluginMarketItem[] = 'pluginId' in page ? [page] : page.items;
    const keys = items.flatMap(item => item.customIconKey ? [item.customIconKey] : []);
    if (keys.length) {
      const call = request();
      call.check();
      const proof = projection(call.installed);
      for (const key of keys) {
        projections.set(key, proof);
        if (projections.size > MAX_ICON_PROOFS) projections.delete(projections.keys().next().value!);
      }
    }
    return page;
  }

  async function localIcons(icons: PluginMarketLocalIconRequest[]) {
    const call = request();
    call.check();
    const proof = projection(call.installed);
    const sources = sourceProjection(runtime, icons);
    for (const { expectedIconKey } of icons) {
      const issued = projections.get(expectedIconKey);
      if (issued && issued !== proof) changed();
    }
    const files = await pinIconFiles(call, icons);
    call.check();
    const results = await service.localIcons(icons);
    const checks = results.filter(result => result.status === 'loaded').map(result => {
      if (projections.get(result.expectedIconKey) !== proof) changed();
      return files.get(result.pluginId) ?? changed();
    });
    call.verifyIcons = () => {
      if (sourceProjection(runtime, icons) !== sources || projection(roster(runtime)) !== proof) changed();
      for (const check of checks) check();
    };
    call.completed = true;
    return results;
  }
  let removal: ReturnType<typeof createHostMarketRemovalRuntime> | undefined;
  let backgroundCheck: (() => void) | null = null;
  let closed = false;
  const closeAbort = new AbortController();

  function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const next = writes.tail.then(() => {
      if (closed) changed();
      return task();
    });
    writes.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  function backgroundTransport(): Fetcher {
    const transport = createHostPluginMarketFetcher(ports.serverApi, endpoint);
    return async <T>(path: string, options: Parameters<Fetcher>[1]) => {
      const check = backgroundCheck ?? changed;
      check();
      const method = options.method ?? 'GET';
      if (method !== 'GET' && !(method === 'POST' && path.split('?')[0] === '/api/plugins/resolve')) {
        changed();
      }
      let token: string | null = null;
      let dispatched = false;
      const authenticated = mode === 'cloud' && options.token !== null;
      const settings = {
        ...options,
        signal: options.signal ? AbortSignal.any([closeAbort.signal, options.signal]) : closeAbort.signal,
        redirect: 'error' as const,
        token: authenticated ? undefined : null,
        skipAutoRefresh: !authenticated,
        skipSessionInvalidation: true,
        transientGatewayRetries: 0 as const,
        authAdmission() {
          check();
          return authenticated && token === ports.currentSessionToken;
        },
        beforeHop(base: string) {
          check();
          if (base !== serverRoot) changed();
          options.beforeHop?.(base);
          token = ports.currentSessionToken;
        },
        beforeDispatch() {
          check();
          if (token !== ports.currentSessionToken) changed();
          options.beforeDispatch?.();
          check();
          dispatched = true;
        },
      };
      const result = await transport<T>(path, settings);
      if (!dispatched) changed();
      return result;
    };
  }

  function assertBackgroundDelivery(lease: Lease, session: Lease): void {
    if (closed) changed();
    const profile = realpathSync.native(ports.profileDir);
    if (ports.admission !== lease || lease.profile !== profile || session.profile !== profile ||
        session !== ports.sessionControlAdmission?.current()) changed();
    const next = captureIdentity(ports, endpoint);
    if (next.runtime !== runtime || next.manager !== manager || next.key !== identity.key) changed();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
    if (!ports.inputQueue.profileHoldReason()) {
      session.assertCurrent();
      runtime.assertPluginAvailable();
    }
    const refusal = ports.hostWriteRefusal();
    if (refusal && (typeof refusal !== 'string' || refusal !== ports.inputQueue.profileHoldReason())) changed();
  }

  function captureBackgroundWriteCheck() {
    const lease = ports.admission ?? changed();
    const session = ports.sessionControlAdmission?.current() ?? changed();
    const holdGeneration = ports.inputQueue.profileHoldGeneration();
    const checkWrite = () => {
      assertBackgroundDelivery(lease, session);
      lease.assertCurrent();
      session.assertCurrent();
      runtime.assertPluginAvailable();
      if (ports.hostWriteRefusal() || ports.inputQueue.profileHoldReason() ||
          holdGeneration !== ports.inputQueue.profileHoldGeneration()) changed();
    };
    const previous = backgroundCheck;
    backgroundCheck = checkWrite;
    return {
      check: checkWrite,
      wasHoldChanged: () => Boolean(ports.hostWriteRefusal() || ports.inputQueue.profileHoldReason() ||
        holdGeneration !== ports.inputQueue.profileHoldGeneration()),
      release() {
        if (backgroundCheck === checkWrite) backgroundCheck = previous;
      },
    };
  }

  function ensureRemovalRuntime() {
    if (closed) changed();
    if (!removal) {
      if (typeof runtime.uninstall !== 'function') changed();
      const uninstall = runtime.uninstall.bind(runtime);
      const urlOptions = ports.urlOptions ?? (() => {
        if (ports.layout.packaged) return undefined;
        try {
          return { developmentObjectOrigin: new URL(serverRoot).origin };
        } catch {
          return undefined;
        }
      });
      removal = createHostMarketRemovalRuntime({
        runtime: { ...runtime, uninstall },
        ledger,
        owner: Object.freeze({ dataOwnerId, ownerGeneration: generation }),
        endpoint,
        version: () => ports.layout.version,
        locale: locale.getResolvedMainLocale,
        fetcher: backgroundTransport(),
        authState: () => ({
          mode,
          dataOwnerId,
          ownerGeneration: generation,
          isAuthenticated: ports.account.authenticated,
          user: ports.accountUser,
        }),
        accessToken: () => ports.currentSessionToken,
        assertDeliveryCurrent() {
          if (closed) changed();
          const lease = ports.admission ?? changed();
          const session = ports.sessionControlAdmission?.current() ?? changed();
          assertBackgroundDelivery(lease, session);
        },
        assertWritable() {
          const check = backgroundCheck;
          if (check) {
            check();
            return;
          }
          const lease = ports.admission ?? changed();
          const session = ports.sessionControlAdmission?.current() ?? changed();
          assertBackgroundDelivery(lease, session);
          lease.assertCurrent();
          session.assertCurrent();
          runtime.assertPluginAvailable();
          if (ports.hostWriteRefusal() || ports.inputQueue.profileHoldReason()) changed();
        },
        isWriteHeld: () => Boolean(ports.hostWriteRefusal() || ports.inputQueue.profileHoldReason()),
        captureWriteCheck: captureBackgroundWriteCheck,
        idleUpgrade: ports.idleUpgrade,
        urlOptions,
        downloadFetch: ports.downloadFetch,
        withWriteLock,
        onRemovalNoticeAvailable: () => {
          if (closed) return;
          ports.publish?.(MARKET_REMOVAL_NOTICE_PUSH_CHANNEL, undefined);
        },
        onUpdateConsentHoldsChanged: () => {
          if (closed) return;
          ports.publish?.(MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL, undefined);
        },
      });
    }
    return removal;
  }

  async function reconcileServerRemovals(options: {
    trigger?: PluginMarketSnapshotOptions['trigger'];
    legacyCatalog?: boolean;
    onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
  } = {}) {
    const runtimeRemoval = ensureRemovalRuntime();
    return runtimeRemoval.reconcileServerRemovals(options);
  }

  function consumeRemovalNotice(assertWritable: () => void, assertDelivery: () => void) {
    return ensureRemovalRuntime().consumeRemovalNotice(assertWritable, assertDelivery);
  }

  function hasPendingRemovalNotice(): boolean {
    return removal?.hasPendingRemovalNotice() ?? false;
  }

  function hasPendingResumeSync(): boolean {
    return removal?.hasPendingResumeSync() ?? false;
  }

  function onWriteAuthorityResumed() {
    return removal?.onWriteAuthorityResumed() ?? Promise.resolve(null);
  }

  function startBackgroundSync(options: {
    scopeKey?: string;
    periodicBaseMs?: number;
    periodicJitterMs?: number;
    legacyCatalog?: boolean;
    initialTrigger?: Parameters<ReturnType<typeof createHostMarketRemovalRuntime>['startBackgroundSync']>[0]['initialTrigger'];
  } = {}) {
    ensureRemovalRuntime().startBackgroundSync({
      scopeKey: options.scopeKey ?? identity.key,
      periodicBaseMs: options.periodicBaseMs,
      periodicJitterMs: options.periodicJitterMs,
      legacyCatalog: options.legacyCatalog,
      initialTrigger: options.initialTrigger,
    });
  }

  function pendingIdleUpgradeCount(): number {
    return removal?.pendingIdleUpgradeCount() ?? 0;
  }

  function runIdleUpgradeCheck(): Promise<void> {
    return removal?.runIdleUpgradeCheck() ?? Promise.resolve();
  }

  function notifyIdleGlobalBusyActivity(): void {
    removal?.notifyIdleGlobalBusyActivity();
  }

  function notifyIdleSystemResume(): void {
    removal?.notifyIdleSystemResume();
  }

  function notifyIdleScreenLocked(): void {
    removal?.notifyIdleScreenLocked();
  }

  function recordSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined): void {
    removal?.recordSystemIdleSample(sample);
  }

  function notifyPluginEngineIdle(runtimeId: string): void {
    removal?.notifyPluginEngineIdle(runtimeId);
  }

  function resolvePendingIdleUpgrade(pluginId: string): void {
    removal?.resolvePendingIdleUpgrade(pluginId);
  }

  function resolvePendingIdleUpgradeByRuntimeId(runtimeId: string): void {
    removal?.resolvePendingIdleUpgradeByRuntimeId(runtimeId);
  }

  async function close(): Promise<void> {
    if (closed) {
      await writes.tail;
      return;
    }
    closed = true;
    closeAbort.abort();
    backgroundCheck = null;
    removal?.close();
    removal = undefined;
    await writes.tail;
  }

  return {
    identity, service, put, project, localIcons,
    withWriteLock, reconcileServerRemovals, consumeRemovalNotice, hasPendingRemovalNotice,
    hasPendingResumeSync, onWriteAuthorityResumed, startBackgroundSync,
    pendingIdleUpgradeCount, runIdleUpgradeCheck, notifyIdleGlobalBusyActivity,
    notifyIdleSystemResume, notifyIdleScreenLocked, recordSystemIdleSample,
    notifyPluginEngineIdle, resolvePendingIdleUpgrade, resolvePendingIdleUpgradeByRuntimeId,
    close,
  };
}

export function createHostMarketServiceOwner(ports: MarketPorts) {
  const requests = new AsyncLocalStorage<Request>();
  const endpoint = createModelMarketEndpointReader(() => realmOf(ports), ports.layout.configDir);
  const writes = { tail: Promise.resolve() };
  let closed = false;
  let active: ReturnType<typeof createCatalog> | undefined;
  const icons = createIconRuntime({
    profile: ports.profileDir,
    current() {
      const { dataOwnerId, generation } = getActiveAppSession();
      return { owner: dataOwnerId ?? changed(), ownerGeneration: generation, holdGeneration: ports.inputQueue.profileHoldGeneration() };
    },
  });

  function ensureActiveCatalog(identity: Identity) {
    if (closed) changed();
    if (!active || active.identity.runtime !== identity.runtime || active.identity.manager !== identity.manager || active.identity.key !== identity.key) {
      void active?.close();
      active = createCatalog(ports, identity, () => requests.getStore() ?? changed(), writes);
    }
    return active;
  }

  function capture(ctx: HostIpcHandlerContext, options: { pinRevision?: boolean; rejectDeviceLink?: boolean } = {}) {
    if (options.rejectDeviceLink && getDeviceLinkInvokeContext()) {
      throwIpcError('PERMISSION_DENIED', 'Native window required');
    }
    const pinRevision = options.pinRevision !== false;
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
    const session: Lease = ports.sessionControlAdmission?.current() ?? changed();
    const profile = realpathSync.native(ports.profileDir);
    const holdGeneration = ports.inputQueue.profileHoldGeneration();
    const originalRevision = revision(runtime);
    const current = () => {
      if (signal.aborted || ctx.callerDocument !== doc || getHostDocumentLifetime(ctx) !== lifetime ||
          ctx.owner.dataOwnerId !== dataOwnerId || ctx.owner.ownerGeneration !== generation ||
          lease !== ports.admission || lease.profile !== profile || session.profile !== profile ||
          session !== ports.sessionControlAdmission?.current() || (pinRevision && revision(runtime) !== originalRevision)) changed();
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
    const catalog = ensureActiveCatalog(identity);
    const call: Request = {
      runtime,
      installed,
      lease,
      signal,
      attempted: false,
      completed: false,
      check() {
        if (active !== catalog) changed();
        strict();
      },
      deliver() {
        if (!call.completed || !lease.assertDeliveryCurrent) return call.check();
        if (active !== catalog) changed();
        current();
        lease.assertDeliveryCurrent();
        if (!ports.inputQueue.profileHoldReason()) {
          session.assertCurrent();
          runtime.assertPluginAvailable();
        } else if (call.verifyIcons) {
          if (session.assertDeliveryCurrent) session.assertDeliveryCurrent();
          else session.assertCurrent();
        }
        const refusal = ports.hostWriteRefusal();
        if (refusal && (typeof refusal !== 'string' || refusal !== ports.inputQueue.profileHoldReason())) changed();
      },
    };
    const reply = () => {
      call.deliver();
      if (call.verifyIcons) {
        call.verifyIcons();
        call.deliver();
      }
    };
    ctx.registerReplyCheck(() => {
      try {
        reply();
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
      assertReply: reply,
    };
    return { call, catalog, authority };
  }

  type Catalog = ReturnType<typeof createCatalog>;
  function bindWith<A extends unknown[], R>(
    options: { pinRevision?: boolean; rejectDeviceLink?: boolean },
    invoke: (catalog: Catalog, ...args: A) => Promise<R>,
  ) {
    return async (ctx: HostIpcHandlerContext, ...args: A): Promise<R> => {
      try {
        const { call, catalog, authority } = capture(ctx, options);
        return await requests.run(call, () => runMarketOperation(authority, () => invoke(catalog, ...args)));
      } catch (error) {
        const mapped = pluginMarketIpcError(error);
        throwIpcError(isIpcError(mapped) ? mapped.code : 'INTERNAL', 'Plugin market operation failed');
      }
    };
  }
  function bind<A extends unknown[], R>(invoke: (catalog: Catalog, ...args: A) => Promise<R>) {
    return bindWith({}, invoke);
  }
  return {
    localIcons: bind(({ localIcons }, raw: unknown) => {
      const call = requests.getStore() ?? changed();
      return icons.bind({ assertCurrent: call.deliver }, call.lease, localIcons)['plugin-market:local-icons'](raw);
    }),
    'plugin-market:consume-removal-notice': bindWith({ pinRevision: false, rejectDeviceLink: true }, ({ consumeRemovalNotice }) => {
      const call = requests.getStore() ?? changed();
      return consumeRemovalNotice(call.check, () => {
        call.completed = true;
        call.deliver();
      });
    }),
    'plugin-market:snapshot': bind(({ service, project }) => project(service.snapshot({ discoveryOnly: true }))),
    'plugin-market:pending-updates': bindWith({ rejectDeviceLink: true }, async () => {
      const call = requests.getStore() ?? changed();
      return call.installed.flatMap(ghost => pendingUpdateForGhost(ghost) ?? []);
    }),
    'plugin-market:query': bind(({ service, project }, ...args: Parameters<PluginMarketService['query']>) => project(service.query(...args))),
    'plugin-market:recommendations': bind(({ service }, ids?: unknown) => service.recommendations(ids, 'public')),
    'plugin-market:organization-previews': bind(({ service }, ids: string[]) => service.groupPreviews(ids)),
    'plugin-market:public-previews': bind(({ service }, ids: string[]) => service.groupPreviews(ids, 'public')),
    'plugin-market:lookup': bind(({ service, project }, ids: string[]) => project(service.lookup(ids))),
    'plugin-market:detail': bind((
      { service, project },
      pluginId: string,
      options?: { includeReadme?: boolean; includeUpdates?: boolean },
    ) => project(service.detail(pluginId, {
      includeReadme: options?.includeReadme !== false,
      includeUpdates: options?.includeUpdates === true,
    }))),
    'plugin-market:feedback': bind(({ service }, ...args: Parameters<PluginMarketService['feedback']>) => service.feedback(...args)),
    'plugin-market:feedback-write': bind(async ({ service }, target: PluginReviewTarget | null, input: unknown) => {
      const call = requests.getStore() ?? changed();
      const pluginId = target?.pluginId ?? (input && typeof input === 'object' && 'pluginId' in input && typeof input.pluginId === 'string' ? input.pluginId : '');
      call.write = { kind: 'feedback', path: '/api/plugins/' + encodeURIComponent(pluginId) + '/reviews/feedback' };
      const applied = await service.writeFeedback(target, input);
      call.completed = true;
      call.deliver();
      return applied;
    }),
    'plugin-market:review-target': bind(({ service }, ...args: Parameters<PluginMarketService['reviewTarget']>) => service.reviewTarget(...args)),
    'plugin-market:reviews': bind(({ service }, ...args: Parameters<PluginMarketService['reviews']>) => service.reviews(...args)),
    'plugin-market:reviews:v2': bind(({ service }, ...args: Parameters<PluginMarketService['reviews']>) => service.reviews(...args)),
    'plugin-market:reviews:v3': bind(({ service }, ...args: Parameters<PluginMarketService['reviewsV3']>) => service.reviewsV3(...args)),
    'plugin-market:reviews:v4': bind(({ service }, ...args: Parameters<PluginMarketService['reviewsV4']>) => service.reviewsV4(...args)),
    'plugin-market:my-review': bind(({ service }, target: PluginReviewTarget) => service.myReview(target)),
    'plugin-market:put-my-review': bind(({ put }, target: PluginReviewTarget, input: ReviewInput) => put(target, input)),
    reconcileServerRemovals(options?: Parameters<Catalog['reconcileServerRemovals']>[0]) {
      const identity = captureIdentity(ports, endpoint);
      return ensureActiveCatalog(identity).reconcileServerRemovals(options);
    },
    startBackgroundSync(options?: Parameters<Catalog['startBackgroundSync']>[0]) {
      const identity = captureIdentity(ports, endpoint);
      ensureActiveCatalog(identity).startBackgroundSync(options);
    },
    hasPendingRemovalNotice() {
      return active?.hasPendingRemovalNotice() ?? false;
    },
    hasPendingResumeSync() {
      return active?.hasPendingResumeSync() ?? false;
    },
    onWriteAuthorityResumed() {
      return active?.onWriteAuthorityResumed() ?? Promise.resolve(null);
    },
    pendingIdleUpgradeCount() {
      return active?.pendingIdleUpgradeCount() ?? 0;
    },
    runIdleUpgradeCheck() {
      return active?.runIdleUpgradeCheck() ?? Promise.resolve();
    },
    notifyIdleGlobalBusyActivity() {
      active?.notifyIdleGlobalBusyActivity();
    },
    notifyIdleSystemResume() {
      active?.notifyIdleSystemResume();
    },
    notifyIdleScreenLocked() {
      active?.notifyIdleScreenLocked();
    },
    recordSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined) {
      active?.recordSystemIdleSample(sample);
    },
    notifyPluginEngineIdle(runtimeId: string) {
      active?.notifyPluginEngineIdle(runtimeId);
    },
    resolvePendingIdleUpgrade(pluginId: string) {
      active?.resolvePendingIdleUpgrade(pluginId);
    },
    resolvePendingIdleUpgradeByRuntimeId(runtimeId: string) {
      active?.resolvePendingIdleUpgradeByRuntimeId(runtimeId);
    },
    withWriteLock<T>(task: () => Promise<T>): Promise<T> {
      const identity = captureIdentity(ports, endpoint);
      return ensureActiveCatalog(identity).withWriteLock(task);
    },
    close() {
      closed = true;
      const closing = active?.close();
      active = undefined;
      return closing ?? writes.tail;
    },
  };
}
