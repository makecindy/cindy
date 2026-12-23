import path from 'node:path';
import type { PluginObjectUrlOptions, PluginRecommendationPublishers } from '@cindy/plugin-protocol';
import { getActiveAppSession, isAppSessionBoundaryPending, type ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { readBuiltinSeededIds, readBuiltinSeedVersion, seedIsNewerThanStore } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import type { GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import type { RemotePluginManagementDeps } from '../../../desktop/src/main/cindy-brain/remotePluginManagement.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { PluginMarketApi, type Fetcher } from '../../../desktop/src/main/plugin-market/api.js';
import { pluginMarketIpcError } from '../../../desktop/src/main/plugin-market/ipcError.js';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.js';
import { ownerMarketSources } from '../../../desktop/src/main/plugin-market/marketLifecycleCore.js';
import { installedGhostMatchingMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { PluginMarketService, type PluginMarketInstallContext } from '../../../desktop/src/main/plugin-market/service.js';
import { runMarketOperation } from '../../../desktop/src/main/plugin-market/stage5MarketCatalogCore.js';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { User as AccountUser } from '../../../desktop/src/shared/authUser.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { evaluateGhostInstallConsent, type GhostInstallConsentRequest } from '../../../desktop/src/shared/ghostInstallConsent.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginMarketDetail, PluginMarketInstallOptions, PluginMarketInstallResult, PluginMarketPage, PluginMarketQuery } from '../../../desktop/src/shared/pluginMarket.js';
import { hostOutbound } from '../outbound.mjs';
import { marketSeedRoots } from '../plugins-installed.js';
import { installReviewedMarketPlugin, type MarketInstallAccess } from './market-install.js';
import { createHostPluginMarketFetcher, type HostPluginMarketRequest } from './plugin-market-reads.js';
import type { createHostPluginRuntime } from './runtime.js';
import { configureHostPluginSourceArchive } from './source-archive.js';

type FullRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

export interface HostHeadlessPluginMarketPorts {
  runtime(): FullRuntime | null;
  serverApi: HostPluginMarketRequest;
  downloadFetch?: typeof fetch;
  endpoint(): string;
  version(): string;
  packaged(): boolean;
  account(): { authenticated: boolean; realm: string | null };
  accountUser(): Pick<AccountUser, 'id' | 'membershipKind' | 'orgId' | 'orgSlug'> | null;
  currentSessionToken(): string | null;
  assertWritable(): void;
  onAfterMutation?(): Promise<void> | void;
  urlOptions?(): PluginObjectUrlOptions | undefined;
  log: { info?(message: string, data?: object): void; warn(message: string, data?: object): void };
  installReviewed?: typeof installReviewedMarketPlugin;
  sourceArchiveConfigured?: boolean;
}

export interface HostPluginSummary {
  instanceId: string;
  ghostId: string;
  namespace: string | null;
  name: string;
  version: string;
  enabled: boolean;
  approvalState: InstalledGhost['approval']['state'];
  approvalRevision: string | null;
  source: InstalledGhost['installationSource'] | null;
}

export interface HostPluginControlScope {
  assertWritable(): void;
}

function projectInstalledPlugin(ghost: InstalledGhost): HostPluginSummary {
  return {
    instanceId: installedGhostStoragePart(ghost),
    ghostId: ghost.manifest.id,
    namespace: ghost.namespace ?? null,
    name: ghost.manifest.name,
    version: ghost.manifest.version,
    enabled: ghost.enabled,
    approvalState: ghost.approval.state,
    approvalRevision: ghost.approval.state === 'approved' ? ghost.approval.revision : null,
    source: ghost.installationSource ?? null,
  };
}

function unavailable(message = 'Plugin market service is unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function requireStringField(value: unknown, field: string, maxLength = 1024): string {
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', `Invalid ${field}`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) throwIpcError('INVALID_PARAMS', `Invalid ${field}`);
  return trimmed;
}

function optionalStringField(value: unknown, field: string, maxLength = 1024): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireStringField(value, field, maxLength);
}

function validateMarketEndpoint(rawEndpoint: string, packaged: boolean): { serverRoot: string; parsed: URL } {
  const serverRoot = rawEndpoint.replace(/\/+$/, '');
  if (!serverRoot) unavailable('Plugin market endpoint is not configured');
  let parsed: URL;
  try {
    parsed = new URL(serverRoot);
  } catch {
    unavailable('Invalid plugin market endpoint');
  }
  const localDevHttp = !packaged && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== 'https:' && !localDevHttp)) {
    unavailable('Invalid plugin market endpoint');
  }
  return { serverRoot, parsed };
}

function findInstalledTarget(ghosts: readonly InstalledGhost[], identifier: string): InstalledGhost {
  const byInstance = ghosts.find(ghost => installedGhostStoragePart(ghost) === identifier);
  if (byInstance) return byInstance;
  const byGhostId = ghosts.filter(ghost => ghost.manifest.id === identifier);
  if (byGhostId.length === 1) return byGhostId[0]!;
  if (byGhostId.length > 1) throwIpcError('INVALID_PARAMS', 'Multiple installed plugins match this ID; use the exact instance ID');
  throwIpcError('NOT_FOUND', 'Plugin is not installed');
}

export function createHostHeadlessPluginMarket(ports: HostHeadlessPluginMarketPorts) {
  const locale = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const archiveConfigured = new WeakSet<FullRuntime>();
  let writeTail = Promise.resolve();

  function withWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const next = writeTail.then(task);
    writeTail = next.then(() => undefined, () => undefined);
    return next;
  }

  function captureScope(options: { write?: boolean; extraCheck?: () => void } = {}) {
    const runtime = ports.runtime() ?? unavailable('Plugin runtime is not ready');
    const owner = getActiveAppSession();
    if ((owner.mode !== 'cloud' && owner.mode !== 'local') || !owner.dataOwnerId || isAppSessionBoundaryPending()) {
      unavailable('Active account session is required');
    }
    if (!runtime.current() || runtime.ownerId !== owner.dataOwnerId) {
      unavailable('Plugin runtime owner changed');
    }
    const { serverRoot, parsed } = validateMarketEndpoint(ports.endpoint(), ports.packaged());
    const user = ports.accountUser();
    const acct = ports.account();
    if (owner.mode === 'cloud' && (!acct.authenticated || user?.id !== owner.dataOwnerId || !ports.currentSessionToken())) {
      unavailable('Cloud account sign-in is required');
    }
    const checkRead = () => {
      const now = getActiveAppSession();
      if (isAppSessionBoundaryPending() || now.mode !== owner.mode || now.dataOwnerId !== owner.dataOwnerId
          || now.generation !== owner.generation || ports.runtime() !== runtime || !runtime.current()) {
        unavailable('The active account changed during the plugin market operation');
      }
      if (ports.endpoint().replace(/\/+$/, '') !== serverRoot) {
        unavailable('Plugin market endpoint changed');
      }
      options.extraCheck?.();
    };
    const checkWrite = () => {
      checkRead();
      ports.assertWritable();
      runtime.assertPluginAvailable();
    };
    if (options.write) checkWrite();
    else checkRead();
    return { runtime, owner, serverRoot, parsed, user, acct, checkRead, checkWrite };
  }

  function createApi(
    owner: ActiveAppSession,
    serverRoot: string,
    check: () => void,
    signal?: AbortSignal,
    urlOptions?: PluginObjectUrlOptions,
  ): PluginMarketApi {
    const transport = createHostPluginMarketFetcher(ports.serverApi, () => serverRoot);
    const fetcher: Fetcher = async (route, options) => {
      signal?.throwIfAborted();
      check();
      const authenticated = owner.mode === 'cloud' && options.token !== null;
      return transport(route, {
        ...options,
        signal: signal ? (options.signal ? AbortSignal.any([signal, options.signal]) : signal) : options.signal,
        redirect: 'error',
        token: authenticated ? undefined : null,
        skipAutoRefresh: !authenticated,
        skipSessionInvalidation: true,
        transientGatewayRetries: 0,
      });
    };
    return new PluginMarketApi(fetcher, ports.version, () => serverRoot, undefined, undefined, () => urlOptions);
  }

  function createService(scope: ReturnType<typeof captureScope>): PluginMarketService {
    const { runtime, owner, serverRoot, checkRead } = scope;
    const api = createApi(owner, serverRoot, checkRead);
    const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
    const sourceStore = new MarketSourceStore(runtime.root('plugin-market', 'sources.v1.json'), checkRead);
    return new PluginMarketService(api, ledger, sourceStore, undefined, {
      endpoint: () => serverRoot,
      getAuthState: () => ({
        mode: owner.mode,
        dataOwnerId: owner.dataOwnerId,
        ownerGeneration: owner.generation,
        isAuthenticated: ports.account().authenticated,
        user: ports.accountUser(),
      }),
      getAccessToken: ports.currentSessionToken,
      locale: locale.getResolvedMainLocale,
      getGhostManager: () => runtime.manager,
      readInitializedGhostUninstallRoster: () => runtime.manager.readUninstallRoster() ?? runtime.manager.listReadOnly(),
      isGhostAvailableForActiveSession: id => runtime.isAvailableForSessionReadOnly(id, runtime.manager.listReadOnly()),
      builtinSeedYieldsToStoreVersion(id, storeVersion) {
        try {
          if (!readBuiltinSeededIds(runtime.root('cindy-brain')).includes(id)) return false;
        } catch {
          return false;
        }
        const seed = readBuiltinSeedVersion([...marketSeedRoots(runtime.manager)], id);
        return seed === null || !seedIsNewerThanStore(seed, storeVersion);
      },
      defaultInstallSubject(session) {
        checkRead();
        if (session.mode !== owner.mode || session.dataOwnerId !== owner.dataOwnerId || session.generation !== owner.generation) {
          unavailable('The active account changed during the plugin market operation');
        }
        return owner.dataOwnerId!;
      },
    });
  }

  async function runInstall(
    pluginId: string,
    selection: PluginMarketInstallOptions,
    options: {
      initiator: 'user' | 'agent';
      prompt: GhostInstallConsentPrompt;
      assertCurrent?: () => void;
      assertScope?: () => void;
      signal?: AbortSignal;
    },
  ): Promise<PluginMarketInstallResult> {
    const checkCaller = () => {
      options.assertScope?.();
      options.assertCurrent?.();
    };
    return withWriteLock(async () => {
      const scope = captureScope({ write: true, extraCheck: checkCaller });
      const { runtime, owner, serverRoot, parsed, checkRead, checkWrite } = scope;
      if (ports.sourceArchiveConfigured !== true && !archiveConfigured.has(runtime)) {
        configureHostPluginSourceArchive(runtime, () => ({
          check: () => captureScope({ write: true }).checkWrite(),
        }));
        archiveConfigured.add(runtime);
      }
      const urlOptions = ports.urlOptions?.() ?? (ports.packaged() ? undefined : { developmentObjectOrigin: parsed.origin });
      const api = createApi(owner, serverRoot, checkWrite, options.signal, urlOptions);
      const downloadFetch: typeof fetch = ports.downloadFetch
        ?? ((url, init) => hostOutbound.outboundFetch(String(url), { ...init, credentials: 'omit', redirect: 'error' }, checkWrite));
      const marketDir = runtime.root('plugin-market');
      const sources = ownerMarketSources(marketDir, new MarketSourceStore(path.join(marketDir, 'sources.v1.json'), checkWrite), checkWrite);
      const access: MarketInstallAccess = {
        api,
        endpoint: () => serverRoot,
        fetch: downloadFetch,
        initiator: options.initiator,
        urlOptions,
        signal: options.signal,
        assertWritable: checkWrite,
        assertDelivery: checkRead,
      };
      const installImpl = ports.installReviewed ?? installReviewedMarketPlugin;
      const result = await installImpl(runtime, owner, checkWrite, sources, pluginId, selection, options.prompt, access, ports.log);
      if (!result.deferred) {
        try {
          runtime.manager.notifyRosterChanged();
        } catch {
          ports.log.warn('plugin roster change notification unavailable after market install');
        }
        try {
          await runtime.reconcileAfterMarketChange();
        } catch {
          ports.log.warn('plugin runtime reconciliation failed after market install');
        }
        try {
          await ports.onAfterMutation?.();
        } catch {
          ports.log.warn('plugin gateway refresh failed after market install');
        }
      }
      return result;
    });
  }

  function mapMarketError(error: unknown): never {
    if (isIpcError(error)) throw error;
    const mapped = pluginMarketIpcError(error);
    throwIpcError(isIpcError(mapped) ? mapped.code : 'INTERNAL', 'Plugin market operation failed');
  }

  function runMarketRead<T>(
    scope: ReturnType<typeof captureScope>,
    run: (service: PluginMarketService) => Promise<T>,
  ): Promise<T> {
    const ownerKey = JSON.stringify([scope.owner.mode, scope.owner.dataOwnerId, scope.owner.generation]);
    const initialRealm = scope.acct.realm ?? '';
    return runMarketOperation({
      scope: () => {
        const now = getActiveAppSession();
        return {
          owner: JSON.stringify([now.mode, now.dataOwnerId, now.generation]),
          holdGeneration: null,
          realm: ports.account().realm ?? initialRealm,
          serverRoot: ports.endpoint().replace(/\/+$/, ''),
          document: `headless-host:${ownerKey}`,
        };
      },
      assertCurrent: scope.checkRead,
    }, () => run(createService(scope)));
  }

  const agentMarket: Pick<PluginMarketService, 'query' | 'detail' | 'install'> = {
    async query(input: PluginMarketQuery = {}): Promise<PluginMarketPage> {
      try {
        const scope = captureScope();
        return await runMarketRead(scope, service => service.query(input));
      } catch (error) {
        mapMarketError(error);
      }
    },
    async detail(
      pluginId: string,
      options?: { includeReadme?: boolean; includeUpdates?: boolean; usage?: 'none' | 'week' },
    ): Promise<PluginMarketDetail> {
      try {
        const scope = captureScope();
        return await runMarketRead(scope, service => service.detail(pluginId, options));
      } catch (error) {
        mapMarketError(error);
      }
    },
    async install(
      pluginId: string,
      options: PluginMarketInstallOptions,
      context: PluginMarketInstallContext,
    ): Promise<PluginMarketInstallResult> {
      try {
        return await runInstall(pluginId, options, {
          initiator: context.consent.initiator,
          prompt: context.consent.prompt,
          assertCurrent: context.assertCurrent,
          assertScope: context.assertScope,
        });
      } catch (error) {
        mapMarketError(error);
      }
    },
  };

  const remoteMarket: NonNullable<RemotePluginManagementDeps['market']> = {
    async snapshot(legacyCatalog?: boolean) {
      const scope = captureScope();
      return runMarketRead(scope, service => service.snapshot({ discoveryOnly: true, legacyCatalog }));
    },
    async query(input: PluginMarketQuery) {
      const scope = captureScope();
      return runMarketRead(scope, service => service.query(input));
    },
    async recommendations(publishers: PluginRecommendationPublishers) {
      const scope = captureScope();
      return runMarketRead(scope, service => service.recommendations(publishers, 'public'));
    },
    async detail(pluginId: string) {
      const scope = captureScope();
      return runMarketRead(scope, service => service.detail(pluginId, { includeReadme: true, includeUpdates: true }));
    },
    async install(pluginId, options, prompt, assertCurrent, assertScope) {
      return runInstall(pluginId, options, {
        initiator: 'user',
        prompt,
        assertCurrent,
        assertScope,
      });
    },
  };

  async function control(body: Record<string, unknown>, scope: HostPluginControlScope): Promise<Record<string, unknown>> {
    const action = requireStringField(body.action, 'action', 32);
    if (action === 'list') {
      const runtime = ports.runtime() ?? unavailable('Plugin runtime is not ready');
      const ghosts = await runtime.list();
      return {
        plugins: ghosts.map(projectInstalledPlugin),
      };
    }
    if (action === 'search') {
      const query = requireStringField(body.query, 'query', 100);
      const page = await agentMarket.query({ query, limit: 20, counts: false });
      return {
        items: page.items.map(item => ({
          pluginId: item.pluginId,
          releaseId: item.releaseId,
          ghostId: item.ghostId,
          namespace: item.namespace ?? null,
          name: item.name,
          version: item.version,
          author: item.author,
          scope: item.scope,
          installState: item.installState,
          enabled: item.enabled,
          description: item.description,
        })),
        hasMore: page.nextCursor !== null,
        unavailableReason: page.unavailableReason,
        organizationAccessError: page.organizationAccessError ?? null,
      };
    }
    if (action === 'install') {
      scope.assertWritable();
      const pluginId = requireStringField(body.pluginId, 'pluginId', 1024);
      const requestedReleaseId = optionalStringField(body.releaseId, 'releaseId', 1024);
      const confirmed = body.confirmed === true;
      const runtime = ports.runtime() ?? unavailable('Plugin runtime is not ready');
      const detail = await agentMarket.detail(pluginId, { includeReadme: false, includeUpdates: false, usage: 'none' });
      scope.assertWritable();
      if (requestedReleaseId && detail.releaseId !== requestedReleaseId) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
      }
      const existing = installedGhostMatchingMarketPlugin(
        { ghostId: detail.ghostId, namespace: detail.namespace, scope: detail.scope },
        runtime.manager.listReadOnly(),
      );
      if (existing && detail.installState === 'installed') {
        return {
          status: 'already-installed',
          plugin: projectInstalledPlugin(existing),
        };
      }
      const consentFacts = evaluateGhostInstallConsent(existing, detail.manifest);
      if (!confirmed) {
        const permissions = consentFacts
          ? (consentFacts.kind === 'install' ? consentFacts.permissions : consentFacts.added)
          : [];
        return {
          status: 'confirmation-required',
          plugin: {
            pluginId: detail.pluginId,
            releaseId: detail.releaseId,
            ghostId: detail.ghostId,
            namespace: detail.namespace ?? null,
            name: detail.name,
            version: detail.version,
            author: detail.author,
            scope: detail.scope,
          },
          operation: existing ? 'update' : 'install',
          permissions: permissions.map(item => ({
            key: item.key,
            labelKey: item.labelKey,
            detail: item.detail ?? null,
          })),
        };
      }
      const prompt: GhostInstallConsentPrompt = async (request: Omit<GhostInstallConsentRequest, 'requestId'>) => {
        scope.assertWritable();
        return request.facts.ghostId === detail.ghostId && request.facts.version === detail.version;
      };
      const result = await runInstall(
        detail.pluginId,
        {
          expectedReleaseId: detail.releaseId,
          expectedManifest: detail.manifest,
          ...(existing ? { expectedInstalledApproval: ghostInstallApprovalToken(existing.approval) } : {}),
          allowSourceReplacement: false,
        },
        {
          initiator: 'user',
          prompt,
          assertCurrent: scope.assertWritable,
        },
      );
      return {
        status: existing ? 'updated' : 'installed',
        deferred: result.deferred === true,
        plugin: projectInstalledPlugin(result.ghost),
      };
    }
    if (action === 'enable' || action === 'disable') {
      scope.assertWritable();
      const instanceId = requireStringField(body.instanceId, 'instanceId', 256);
      const runtime = ports.runtime() ?? unavailable('Plugin runtime is not ready');
      return withWriteLock(async () => {
        scope.assertWritable();
        const target = findInstalledTarget(runtime.manager.listReadOnly(), instanceId);
        const storagePart = installedGhostStoragePart(target);
        const enabled = action === 'enable';
        await runtime.setEnabled(storagePart, enabled, ghostInstallApprovalToken(target.approval), scope.assertWritable);
        await runtime.reconcileAfterMarketChange();
        await ports.onAfterMutation?.();
        const updated = findInstalledTarget(runtime.manager.listReadOnly(), storagePart);
        return {
          status: enabled ? 'enabled' : 'disabled',
          plugin: projectInstalledPlugin(updated),
        };
      });
    }
    throwIpcError('INVALID_PARAMS', `Unknown plugins control action: ${action}`);
  }

  return {
    agentMarket,
    remoteMarket,
    control,
  };
}
