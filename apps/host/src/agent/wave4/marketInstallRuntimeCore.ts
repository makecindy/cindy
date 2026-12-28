import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import type { GhostInstallConsentOutcome, GhostInstallConsentPrompt } from '../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { markGhostRecommendationInstalled } from '../../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { PluginMarketApi, type Fetcher } from '../../../../desktop/src/main/plugin-market/api.js';
import { pendingUpdateForGhost } from '../../../../desktop/src/main/plugin-market/pendingUpdateCore.js';
import { pluginMarketIpcError } from '../../../../desktop/src/main/plugin-market/ipcError.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { GhostInstallConsentRequest } from '../../../../desktop/src/shared/ghostInstallConsent.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginMarketInstallProgress, PluginMarketInstallResult } from '../../../../desktop/src/shared/pluginMarket.js';
import { createHostPluginLifecycle } from '../../assembly/plugin-lifecycle-stage5.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createModelMarketEndpointReader, readAuthEndpoints } from '../../auth/endpoints.mjs';
import type { createHostConfirmations } from '../../host-confirmations.js';
import type { HostIpcHandlerContext as BindingContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { hostOutbound } from '../../outbound.mjs';
import { createHostPluginMarketFetcher } from '../../plugins/plugin-market-reads.js';
import type { createHostMarketServiceOwner } from '../../plugins/marketServiceOwner.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createMarketReceiverSource } from './plugin43/marketReceiver.js';
import { createMarketTicketRuntime } from './plugin43/marketTicket.js';
import { createPluginOriginSource } from './plugin43/origin.js';

export function marketInstallReply(result: PluginMarketInstallResult) {
  const { approvedSessionBadges: _, ...ghost } = result.ghost;
  return { ...result, ghost };
}

export const MARKET_INSTALL_RUNTIME_CHANNELS = [
  'plugin-market:install',
  'plugin-market:install-local-share',
] as const;

export type MarketInstallRuntimeChannel = typeof MARKET_INSTALL_RUNTIME_CHANNELS[number];

const MARKET_INSTALL_CHANNEL_SET = new Set<string>(MARKET_INSTALL_RUNTIME_CHANNELS);

export function isMarketInstallChannel(channel: string): channel is MarketInstallRuntimeChannel {
  return MARKET_INSTALL_CHANNEL_SET.has(channel);
}

type FullRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type MarketOwnerPorts = Parameters<typeof createHostMarketServiceOwner>[0];
type Confirmations = Pick<
  ReturnType<typeof createHostConfirmations>,
  'confirmDocument' | 'installDocument' | 'installDocumentOutcome'
>;

export interface MarketInstallOwnerExtras {
  readonly builtinGhostsDir?: string;
  readonly hostLog?: Parameters<typeof createHostPluginLifecycle>[0]['log'];
  readonly readTargetedConfirmations?: () => Confirmations | null;
  readonly markInstalled?: (owner: HostIpcOwnerStamp, instanceId: string) => void;
  readonly localShareTempRoot?: string;
  readonly localShareRevision?: () => string;
  readonly accountEmail?: () => string | null;
}

export interface MarketInstallRuntimePorts {
  readonly instanceId: string;
  readonly profileDir: string;
  readonly market: MarketOwnerPorts & MarketInstallOwnerExtras;
  readonly authority: HostTaskWriteAdmissionDeps;
  readonly admission: () => Lease;
  readonly isHeldForDesktop: () => boolean;
  readonly scope: (request: BindingContext) => (RequestDocumentScope & { assertBeforeCommit(): void }) | null;
  readonly emitInstallProgress: (registration: DocumentRegistration, event: PluginMarketInstallProgress) => void;
  readonly withWriteLock: <T>(task: () => Promise<T>) => Promise<T>;
  readonly onInstallSettled?: (pluginId: string | null, runtimeId: string | null) => void;
}

export type SetupMarketLifecycle = Pick<ReturnType<typeof createHostPluginLifecycle>, 'addSource' | 'installMarket'>;

const silentLog: Parameters<typeof createHostPluginLifecycle>[0]['log'] = {
  info() {},
  warn() {},
};

function unavailable(message = 'Market installation service unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function asFullRuntime(value: MarketOwnerPorts['plugins']): FullRuntime | null {
  if (!value || typeof (value as Partial<FullRuntime>).updateLocalPackage !== 'function'
    || typeof (value as Partial<FullRuntime>).marketUser !== 'function') {
    return null;
  }
  return value as FullRuntime;
}

export type HostMarketAccessPorts = Pick<MarketOwnerPorts & MarketInstallOwnerExtras,
  'account' | 'layout' | 'serverApi' | 'currentSessionToken' | 'urlOptions' | 'downloadFetch'>;

export function createHostMarketAccess(market: HostMarketAccessPorts, endpoint: string, signal: () => AbortSignal,
  assertLive: () => void, assertWritable: () => void) {
  const serverRoot = endpoint.replace(/\/+$/, '');
  const parsed = new URL(serverRoot);
  if (parsed.username || parsed.password || parsed.search || parsed.hash
    || (parsed.protocol !== 'https:' && (market.layout.packaged || parsed.protocol !== 'http:'
      || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) {
    unavailable('Invalid plugin market endpoint');
  }
  const urlOptions = market.urlOptions?.() ?? (market.layout.packaged ? undefined : { developmentObjectOrigin: parsed.origin });
  const transport = createHostPluginMarketFetcher(market.serverApi, () => serverRoot);
  const fetcher: Fetcher = async (route, options) => {
    const activeSignal = signal();
    activeSignal.throwIfAborted();
    assertLive();
    const session = getActiveAppSession();
    const authenticated = session.mode === 'cloud' && options.token !== null;
    return transport(route, {
      ...options,
      signal: options.signal ? AbortSignal.any([activeSignal, options.signal]) : activeSignal,
      redirect: 'error',
      token: authenticated ? market.currentSessionToken : null,
      skipAutoRefresh: true,
      skipSessionInvalidation: true,
      transientGatewayRetries: 0,
    });
  };
  const api = new PluginMarketApi(fetcher, () => market.layout.version, () => serverRoot, undefined, undefined, () => urlOptions);
  const downloadFetch: typeof fetch = market.downloadFetch
    ?? ((url, init) => hostOutbound.outboundFetch(String(url), { ...init, credentials: 'omit', redirect: 'error' }, assertWritable));
  return { api, endpoint: () => serverRoot, fetch: downloadFetch, urlOptions };
}

export function createMarketInstallRuntimeCore(ports: MarketInstallRuntimePorts) {
  const { market } = ports;
  const profile = realpathSync.native(ports.profileDir);
  const tempRoot = realpathSync.native(market.localShareTempRoot ?? tmpdir());
  const readEndpoint = createModelMarketEndpointReader(
    () => market.account.realm ?? resolveHostRegion(),
    market.layout.configDir,
  );
  const initialLease = ports.admission();
  const initialRuntime = asFullRuntime(market.plugins) ?? unavailable();
  const initialDb = getCurrentDbClientSnapshot() ?? unavailable();
  const owner = Object.freeze({ ...getActiveDataOwnerPushStamp() });
  if (!owner.dataOwnerId || initialRuntime.ownerId !== owner.dataOwnerId
    || initialDb.userId !== owner.dataOwnerId || initialLease.profile !== profile) {
    unavailable();
  }

  let closed = false;
  const ownerAbort = new AbortController();
  const capturedScopes = new WeakMap<HostIpcHandlerContext, RequestDocumentScope & { assertBeforeCommit(): void }>();

  function deliverLease(): void {
    if (typeof initialLease.assertDeliveryCurrent === 'function') initialLease.assertDeliveryCurrent();
    else initialLease.assertCurrent();
  }

  function assertOwnerLive(): void {
    if (closed) unavailable();
    if (ports.admission() !== initialLease || asFullRuntime(market.plugins) !== initialRuntime || !initialRuntime.current()
      || getCurrentDbClientSnapshot() !== initialDb || isAppSessionBoundaryPending()
      || ports.authority.isOwnerBoundaryPending()
      || !matchesHostIpcOwnerStamp(owner, getActiveDataOwnerPushStamp())
      || !matchesHostIpcOwnerStamp(owner, ports.authority.readOwnerStamp())
      || realpathSync.native(ports.profileDir) !== profile
      || realpathSync.native(getUserDataDir()) !== profile) {
      unavailable();
    }
    deliverLease();
  }

  function assertOwnerWritable(): void {
    assertOwnerLive();
    ports.authority.assertWritable();
    if (ports.isHeldForDesktop()) unavailable('Profile is held for desktop');
    initialLease.assertCurrent();
  }

  const normalizedLease = {
    profile,
    assertCurrent: () => initialLease.assertCurrent(),
    assertDeliveryCurrent: deliverLease,
  };

  function captureScope(request: HostIpcHandlerContext): (RequestDocumentScope & { assertBeforeCommit(): void }) | null {
    const existing = capturedScopes.get(request);
    if (existing) {
      existing.assertCurrent();
      return existing;
    }
    if (request.caller !== 'local' || request.nativeHostInstance !== ports.instanceId
      || !request.callerDocument || !request.assertCallerAuthorized || !request.registerReplyCheck
      || !request.onReplyFinished || getDeviceLinkInvokeContext()) {
      return null;
    }
    const base = ports.scope(request);
    if (!base) return null;
    const life = getHostDocumentLifetime(request);
    const hold = ports.authority.profileHoldGeneration();
    const admit = captureHostTaskWriteAdmission(ports.authority, { owner, signal: request.signal });
    const { registration } = base;
    const signal = AbortSignal.any([request.signal, life, base.signal, registration.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertOwnerLive();
      if (getHostDocumentLifetime(request) !== life
        || registration.document !== request.callerDocument
        || !matchesHostIpcOwnerStamp(owner, registration.owner)
        || !matchesHostIpcOwnerStamp(owner, request.owner)) {
        unavailable();
      }
      request.assertCallerAuthorized!();
      base.assertCurrent();
    };
    const assertBeforeCommit = () => {
      assertCurrent();
      base.assertBeforeCommit();
      admit();
      if (ports.isHeldForDesktop() || ports.authority.profileHoldGeneration() !== hold) {
        unavailable('Profile write authority revoked');
      }
      initialLease.assertCurrent();
    };
    assertCurrent();
    const scope = { registration, signal, assertCurrent, assertBeforeCommit };
    capturedScopes.set(request, scope);
    return scope;
  }

  const originSource = createPluginOriginSource({
    instanceId: ports.instanceId,
    profileDir: ports.profileDir,
    readOwnerStamp: ports.authority.readOwnerStamp,
    profileHoldGeneration: ports.authority.profileHoldGeneration,
    isHeldForDesktop: ports.isHeldForDesktop,
    isOwnerBoundaryPending: ports.authority.isOwnerBoundaryPending,
    admission: () => {
      assertOwnerLive();
      return normalizedLease;
    },
    scope: captureScope,
    targetedConfirmations: () => market.readTargetedConfirmations?.() ?? null,
  });

  const lifecycle = createHostPluginLifecycle({
    runtime: initialRuntime,
    log: market.hostLog ?? silentLog,
    packaged: market.layout.packaged,
    seedRoots: () => market.builtinGhostsDir
      ? ['official', 'xd'].map(kind => join(market.builtinGhostsDir!, kind))
      : [],
    provisionIdentity: () => {
      const user = market.account.authenticated ? market.accountUser : null;
      if (!user || user.id !== initialRuntime.ownerId) return null;
      return { userId: user.id, email: market.accountEmail?.() ?? null };
    },
    admission: () => ({
      profile,
      assertCurrent: assertOwnerWritable,
      assertDeliveryCurrent: assertOwnerLive,
    }),
  });

  function marketAccess(_runtime: FullRuntime, foregroundSignal: AbortSignal) {
    let deferredBackground = false;
    const access = createHostMarketAccess(market, readEndpoint(), () => deferredBackground
      ? ownerAbort.signal
      : AbortSignal.any([ownerAbort.signal, foregroundSignal]), assertOwnerLive, assertOwnerWritable);
    return { ...access, enterDeferredBackground() { deferredBackground = true; } };
  }

  const activeAccess = new WeakMap<AbortSignal, () => void>();
  const runTicketInstall = createMarketTicketRuntime({
    admission: ports.authority,
    lease: () => {
      assertOwnerLive();
      return normalizedLease;
    },
    plugins: () => {
      assertOwnerLive();
      return initialRuntime;
    },
    lifecycle: () => lifecycle,
    captureDocument(caller, reply) {
      const scope = captureScope(caller);
      if (!scope) return null;
      const check = () => {
        scope.assertCurrent();
        reply.assertCurrent();
      };
      check();
      return { registration: scope.registration, signal: scope.signal, assertCurrent: check };
    },
    access(runtime, signal) {
      const created = marketAccess(runtime, signal);
      activeAccess.set(signal, created.enterDeferredBackground);
      return created;
    },
    prompt(scope) {
      const confirmations = market.readTargetedConfirmations?.() ?? unavailable('Plugin confirmation bridge unavailable');
      let prompted = false;
      const ask = async (payload: Omit<GhostInstallConsentRequest, 'requestId'>): Promise<GhostInstallConsentOutcome> => {
        scope.assertCurrent();
        assertOwnerWritable();
        if (payload.allowAlwaysForForge) {
          throwIpcError('INVALID_PARAMS', 'Forge always-allow option is forbidden for market installations');
        }
        if (prompted) throwIpcError('PRECONDITION_FAILED', 'Duplicate plugin install confirmation prompt');
        prompted = true;
        const outcome = await confirmations.installDocumentOutcome(scope, payload, { allowDefer: true });
        scope.assertCurrent();
        assertOwnerWritable();
        if (outcome !== true && outcome !== false && outcome !== 'defer') {
          throwIpcError('INVALID_PARAMS', 'Invalid market install confirmation outcome');
        }
        return outcome;
      };
      const fn: GhostInstallConsentPrompt = async payload => (await ask(payload)) === true;
      fn.uiCapabilityApproval = true;
      fn.composerPetApproval = true;
      fn.requestOutcome = ask;
      return fn;
    },
    progress(scope, event) {
      scope.assertCurrent();
      ports.emitInstallProgress(scope.registration, event);
    },
    deferredProgress(scope, event) {
      assertOwnerLive();
      if (scope.registration.signal.aborted || !matchesHostIpcOwnerStamp(owner, scope.registration.owner)) {
        unavailable('Original market window closed');
      }
      ports.emitInstallProgress(scope.registration, event);
    },
    markInstalled(stamp, instanceId) {
      assertOwnerWritable();
      if (market.markInstalled) {
        market.markInstalled(stamp, instanceId);
        return;
      }
      try {
        markGhostRecommendationInstalled(instanceId);
      } catch {}
    },
  });

  const captureLocalShare = createMarketReceiverSource({
    profileDir: ports.profileDir,
    tempRoot,
    packaged: market.layout.packaged,
    version: market.layout.version,
    origin: originSource,
    admission: () => {
      assertOwnerLive();
      return normalizedLease;
    },
    lifecycle: () => lifecycle,
    cloud() {
      const session = getActiveAppSession();
      const user = market.accountUser;
      const token = market.currentSessionToken;
      const realm = market.account.realm === 'cn' || market.account.realm === 'global'
        ? market.account.realm
        : resolveHostRegion();
      if (session.mode !== 'cloud' || !market.account.authenticated || !user?.id || !token || user.id !== session.dataOwnerId) {
        return null;
      }
      const revision = market.localShareRevision?.() ?? `${session.dataOwnerId}:${session.generation}:${realm}`;
      return { userId: user.id, realm, revision, token };
    },
    endpoint() {
      const realm = market.account.realm === 'cn' || market.account.realm === 'global'
        ? market.account.realm
        : resolveHostRegion();
      const overrideDir = process.env.CINDY_HOST_ENDPOINT_DIR?.trim() || market.layout.configDir;
      const urls = readAuthEndpoints(realm, overrideDir);
      return { realm, plugin: (urls.pluginApiBaseUrl ?? '').replace(/\/+$/, '') };
    },
    profileHoldGeneration: ports.authority.profileHoldGeneration,
    isHeldForDesktop: ports.isHeldForDesktop,
    request: market.serverApi,
  });

  async function install(ctx: HostIpcHandlerContext, pluginId: string, selection: unknown): Promise<PluginMarketInstallResult> {
    if (ctx.nativeHostInstance !== ports.instanceId) unavailable();
    const guard = captureScope(ctx) ?? unavailable();
    guard.assertBeforeCommit();
    try {
      return await ports.withWriteLock(async () => {
        guard.assertBeforeCommit();
        const result = await runTicketInstall(ctx, pluginId, selection);
        if (!result.deferred || pendingUpdateForGhost(result.ghost)?.pluginId !== pluginId) {
          ports.onInstallSettled?.(pluginId, installedGhostStoragePart(result.ghost));
          if (result.deferred) activeAccess.get(guard.signal)?.();
        }
        guard.assertCurrent();
        return result;
      });
    } catch (error) {
      if (isIpcError(error)) throw error;
      const mapped = pluginMarketIpcError(error);
      throwIpcError(isIpcError(mapped) ? mapped.code : 'INTERNAL', 'Plugin market installation failed');
    }
  }

  async function installLocalShare(
    ctx: HostIpcHandlerContext,
    snapshotId: string,
    expected: unknown,
  ): Promise<{ ghost: InstalledGhost }> {
    const bound = captureLocalShare(ctx);
    try {
      return await ports.withWriteLock(async () => {
        const result = await bound([snapshotId, expected]);
        ports.onInstallSettled?.(null, installedGhostStoragePart(result.ghost));
        return result;
      });
    } catch (error) {
      if (isIpcError(error)) throw error;
      const mapped = pluginMarketIpcError(error);
      throwIpcError(isIpcError(mapped) ? mapped.code : 'INTERNAL', 'Local share plugin installation failed');
    }
  }

  function setupLifecycle(runtime: unknown): SetupMarketLifecycle | null {
    if (closed || runtime !== initialRuntime || !initialRuntime.current()) return null;
    return {
      addSource: (input, peer) => lifecycle.addSource(input, peer),
      installMarket: (pluginId, selection, prompt, access) => ports.withWriteLock(async () => {
        const result = await lifecycle.installMarket(pluginId, selection, prompt, access);
        ports.onInstallSettled?.(pluginId, installedGhostStoragePart(result.ghost));
        return result;
      }),
    };
  }

  return {
    setupLifecycle,
    async invoke(channel: MarketInstallRuntimeChannel, request: HostIpcHandlerContext, args: readonly unknown[]): Promise<unknown> {
      switch (channel) {
        case 'plugin-market:install': {
          const [pluginId, selection] = args;
          if (typeof pluginId !== 'string' || !pluginId) {
            throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
          }
          return marketInstallReply(await install(request, pluginId, selection));
        }
        case 'plugin-market:install-local-share': {
          const [snapshotId, expected] = args;
          if (typeof snapshotId !== 'string' || !snapshotId) {
            throwIpcError('INVALID_PARAMS', 'Invalid local share snapshot ID');
          }
          return marketInstallReply(await installLocalShare(request, snapshotId, expected));
        }
      }
    },
    close() {
      closed = true;
      ownerAbort.abort();
    },
  };
}
