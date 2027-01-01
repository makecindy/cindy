import type { User } from '../../shared/authUser.js';
import type { ActiveAppSession } from '../appSessionState.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { PublisherAudienceContext, PublisherAudienceHint } from '../../shared/pluginPublisher.js';
import type { ContributionInstallationBinding } from '../../shared/pluginContributions.js';
import type { GhostManager } from '../cindy-brain/GhostManager.js';
import type { ConnectionTokenProvider } from '../cindy-brain/connectionTokenProvider.js';
import type { PluginAuthorApi, AuthorFetch } from '../plugin-author/api.js';
import type { PluginMarketApi } from '../plugin-market/api.js';
import type { PreparedContributionStore } from '../plugin-contributions/preparedCore.js';
import type { PluginPublisherApiCore, PluginPublisherApiDeps } from './apiCore.js';
import type { createPutLocalFile } from './putObjectCore.js';
import { startInstalledPublish, installedPublishNetwork, captureInstalledPublisher } from './startInstalledPublishCore.js';
import { loadPublisherAudienceContext, normalizeAudienceHint } from './audienceContext.js';
import { PluginPublisherConfirmBridge, type MobileConfirmTarget } from './confirmBridge.js';
import {
  createPluginPublisherOrchestrator,
  type PluginPublisherOrchestrator,
  type PluginPublisherSourceBinding,
} from './orchestrator.js';
import { PLUGIN_MEMBER_PUBLISHER_GHOST_ID, type PluginPublisherIdentity, type PluginPublisherProgress } from './types.js';

const ORG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PLUGIN_PUBLISHER_PROGRESS_CHANNEL = 'plugin-publisher:progress';
export const PLUGIN_PUBLISHER_CONFIRM_CHANNEL = 'plugin-publisher:confirm';

export interface PublisherRequester {
  readonly id: number;
  isLive(): boolean;
  send(channel: string, payload: unknown): void;
  watchGone(cancel: () => void): void;
  documentToken(): unknown;
}

export interface PublisherRuntimeScope {
  assertCurrent(): void;
}

export interface PluginPublisherRuntimePorts {
  authState(): { isAuthenticated: boolean; user: User | null };
  onAuthStateChange(listener: () => void): void;
  refresh(): Promise<unknown>;
  ownerStamp(): DataOwnerPushStamp;
  appSession?(): ActiveAppSession;
  boundaryPending(): boolean;
  marketApi(): Pick<PluginMarketApi, 'catalog'>;
  tokenProvider(): Pick<ConnectionTokenProvider, 'getToken' | 'invalidate'>;
  inspectPackage: GhostManager['inspect'];
  isReservedSlug(id: string): boolean;
  broadcast(channel: string, payload: unknown): number;
  onQuit(handler: () => void): void;
  authorApi(): PluginAuthorApi;
  createApi(deps: PluginPublisherApiDeps): PluginPublisherApiCore;
  putFile: ReturnType<typeof createPutLocalFile>;
  clientVersion(): string;
  installed: {
    fetch: AuthorFetch;
    pluginBaseUrl(): string;
    authBaseUrl(): string;
    organizationLease(): string | null;
  };
  prepared: Pick<PreparedContributionStore,
    | 'readContributionInstallation'
    | 'prepareInstalledContribution'
    | 'getPreparedContribution'
    | 'releasePreparedContribution'>;
  log: { info(message: string): void; warn(message: string, meta?: Record<string, unknown>): void };
}

export function publisherAudience(orgSlug: string | null): string {
  if (!orgSlug || !ORG_SLUG_RE.test(orgSlug)) throw new Error('无法确认发布组织 namespace，请刷新登录后重试');
  return `${orgSlug}:${PLUGIN_MEMBER_PUBLISHER_GHOST_ID}`;
}

function publisherIdentityKey(identity: PluginPublisherIdentity | null): string {
  return identity ? `${identity.membershipId}:${identity.orgSlug}` : '';
}

export function createPluginPublisherRuntime(ports: PluginPublisherRuntimePorts) {
  const confirmBridge = new PluginPublisherConfirmBridge();
  const trackedConfirmRequesters = new WeakMap<PublisherRequester, { generation: number }>();
  let orchestratorSingleton: PluginPublisherOrchestrator | null = null;
  let quitHooked = false;
  let authHooked = false;
  let resolvedMarketIdentity: { contextKey: string; orgSlug: string } | null = null;

  function publisherIdentityContextKey(): string | null {
    const state = ports.authState();
    const user = state.isAuthenticated ? state.user : null;
    if (!user || user.membershipKind !== 'org' || !user.orgId) return null;
    const owner = ports.ownerStamp();
    return JSON.stringify([user.id, user.orgId, owner.dataOwnerId, owner.ownerGeneration]);
  }

  function currentPublisherIdentity(): PluginPublisherIdentity | null {
    const state = ports.authState();
    const user = state.isAuthenticated ? state.user : null;
    if (!user || user.membershipKind !== 'org') return null;
    if (user.orgSlug != null && !ORG_SLUG_RE.test(user.orgSlug)) return null;
    const contextKey = publisherIdentityContextKey();
    const marketOrgSlug = contextKey !== null && resolvedMarketIdentity?.contextKey === contextKey
      ? resolvedMarketIdentity.orgSlug : null;
    return {
      membershipId: user.id,
      orgSlug: user.orgSlug ?? marketOrgSlug,
      orgName: user.orgName,
    };
  }

  function currentPublishTargets(): Array<'organization' | 'public'> | null {
    const state = ports.authState();
    const user = state.isAuthenticated ? state.user : null;
    if (!user) return null;
    if (user.membershipKind === 'personal') return ['public'];
    if (user.membershipKind === 'org' && currentPublisherIdentity()) return ['organization', 'public'];
    return null;
  }

  async function resolvePublisherIdentity(): Promise<PluginPublisherIdentity | null> {
    const identity = currentPublisherIdentity();
    if (!identity || identity.orgSlug !== null) return identity;
    const contextKey = publisherIdentityContextKey();
    const organizationId = ports.authState().user?.orgId;
    if (contextKey === null || !organizationId) return identity;
    await ports.refresh();
    if (publisherIdentityContextKey() !== contextKey) return null;
    const refreshed = currentPublisherIdentity();
    if (!refreshed || refreshed.membershipId !== identity.membershipId) return null;
    if (refreshed.orgSlug !== null) return refreshed;
    try {
      const { currentOrganization } = await ports.marketApi().catalog({ scope: 'public', limit: 1, counts: false });
      if (publisherIdentityContextKey() !== contextKey) return null;
      const current = currentPublisherIdentity();
      if (!current || current.membershipId !== identity.membershipId) return null;
      if (current.orgSlug !== null) return current;
      if (currentOrganization?.organizationId !== organizationId ||
          !currentOrganization.orgSlug || !ORG_SLUG_RE.test(currentOrganization.orgSlug)) return current;
      resolvedMarketIdentity = { contextKey, orgSlug: currentOrganization.orgSlug };
      return { ...current, orgSlug: currentOrganization.orgSlug };
    } catch {
      return publisherIdentityContextKey() === contextKey ? currentPublisherIdentity() : null;
    }
  }

  function createPluginPublisherApi(): PluginPublisherApiCore {
    return ports.createApi({
      getClientVersion: () => ports.clientVersion(),
      async getToken() {
        const identity = await resolvePublisherIdentity();
        if (!identity?.orgSlug) throw new Error('无法确认发布组织身份，请刷新登录后重试');
        return ports.tokenProvider().getToken({
          membershipId: identity.membershipId,
          audience: publisherAudience(identity.orgSlug),
        });
      },
      invalidateToken() {
        const identity = currentPublisherIdentity();
        if (!identity?.orgSlug) return;
        ports.tokenProvider().invalidate({
          membershipId: identity.membershipId,
          audience: publisherAudience(identity.orgSlug),
        });
      },
    });
  }

  function trackPublisherConfirmRequester(requester: PublisherRequester): void {
    if (trackedConfirmRequesters.has(requester)) return;
    const stamp = { generation: 0 };
    trackedConfirmRequesters.set(requester, stamp);
    const requesterId = requester.id;
    requester.watchGone(() => { stamp.generation++; confirmBridge.cancelRequester(requesterId); });
  }

  function readOwnedPublisherTransfer(id: string, owner: Parameters<PluginPublisherOrchestrator['snapshotForOwner']>[1]) {
    return orchestratorSingleton?.snapshotForOwner(id, owner) ?? null;
  }

  function cancelAll(): void {
    orchestratorSingleton?.abortAll();
    confirmBridge.cancelAll();
  }

  function getPluginPublisherOrchestrator(): PluginPublisherOrchestrator {
    if (!orchestratorSingleton) {
      orchestratorSingleton = createPluginPublisherOrchestrator({
        api: createPluginPublisherApi(),
        identity: resolvePublisherIdentity,
        putFile: ports.putFile,
        ...(ports.appSession ? { owner: ports.appSession } : {}),
        async inspectPackage(filePath) {
          const inspected = await ports.inspectPackage(filePath);
          if ('rejection' in inspected) {
            ports.log.warn('plugin publish inspect rejected', { code: inspected.rejection.code });
            throw new Error(`插件包无法发布：${inspected.rejection.reason}`);
          }
          if (ports.isReservedSlug(inspected.canonicalManifest.id)) {
            throw new Error('该插件 id 不可发布');
          }
          return {
            ghostId: inspected.canonicalManifest.id,
            name: inspected.canonicalManifest.name,
            version: inspected.canonicalManifest.version,
          };
        },
        confirm(facts, signal, audience) {
          const ownerStamp = ports.ownerStamp();
          return confirmBridge.request(
            0,
            facts,
            ownerStamp,
            (request) => {
              return ports.broadcast(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, request) > 0;
            },
            signal,
            audience,
          );
        },
        audienceContext(input, signal) {
          return loadPublisherAudienceContext({ api: ports.authorApi() }, input, signal);
        },
        onProgress(progress: PluginPublisherProgress) {
          ports.broadcast(PLUGIN_PUBLISHER_PROGRESS_CHANNEL, progress);
        },
      });
      if (!quitHooked) {
        quitHooked = true;
        ports.onQuit(cancelAll);
      }
      if (!authHooked) {
        authHooked = true;
        let lastIdentity = currentPublisherIdentity();
        let lastContextKey = publisherIdentityContextKey();
        ports.onAuthStateChange(() => {
          const nextIdentity = currentPublisherIdentity();
          const nextContextKey = publisherIdentityContextKey();
          const contextChanged = nextContextKey !== lastContextKey;
          if (!contextChanged && publisherIdentityKey(nextIdentity) === publisherIdentityKey(lastIdentity)) return;
          const namespaceEnriched = !contextChanged && lastIdentity?.orgSlug === null &&
            nextIdentity?.orgSlug != null && nextIdentity.membershipId === lastIdentity.membershipId;
          lastIdentity = nextIdentity;
          lastContextKey = nextContextKey;
          if (namespaceEnriched) return;
          resolvedMarketIdentity = null;
          cancelAll();
        });
      }
    }
    return orchestratorSingleton;
  }

  async function confirmVisibilityChange(
    ghostId: string, audience: Extract<PublisherAudienceContext, { kind: 'editable' }>, signal: AbortSignal,
  ) {
    const identity = currentPublisherIdentity();
    if (!identity || ports.boundaryPending() || signal.aborted) return { confirmed: false };
    getPluginPublisherOrchestrator();
    let id: string | undefined;
    try {
      return await confirmBridge.request(0, {
        kind: 'visibility', ghostId, orgSlug: identity.orgSlug ?? '', orgName: identity.orgName,
      }, ports.ownerStamp(), request => {
        id = request.requestId;
        return ports.broadcast(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, request) > 0;
      }, signal, audience);
    } finally {
      if (id) ports.broadcast(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, { dismissed: id });
    }
  }

  function startPluginPublish(
    filePath: string,
    requester: PublisherRequester | null = null,
    sourceBinding?: PluginPublisherSourceBinding,
    audienceHint?: PublisherAudienceHint,
    task?: { isCurrent(): boolean; mobile(owner: DataOwnerPushStamp): MobileConfirmTarget },
  ) {
    const identity = currentPublisherIdentity();
    if (!identity) {
      throw new Error('需要组织身份才能发布插件');
    }
    ports.log.info('plugin publish started');
    return getPluginPublisherOrchestrator().start(filePath, {
      ...(sourceBinding ? { sourceBinding } : {}),
      ...(audienceHint ? { audienceHint } : {}),
      confirm: (facts, signal, audience) => {
        if (task && !task.isCurrent()) return Promise.resolve({ confirmed: false });
        const hasAudience = (audience?.kind === 'editable' && !audience.isNew) ||
          (audience?.kind === 'locked' && audience.reason === 'legacyRoles');
        if (hasAudience && !sourceBinding?.preparedAudience && !audienceHint?.mode && !normalizeAudienceHint(audienceHint)) {
          sourceBinding?.assertCurrent?.();
          return Promise.resolve({ confirmed: !signal.aborted && (!requester || requester.isLive()) });
        }
        const ownerStamp = ports.ownerStamp();
        const requesterId = requester && requester.isLive() ? requester.id : 0;
        if (requester && requester.isLive()) trackPublisherConfirmRequester(requester);
        return confirmBridge.request(
          requesterId,
          facts,
          ownerStamp,
          (request) => {
            sourceBinding?.assertCurrent?.();
            if (requester && requester.isLive()) {
              requester.send(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, request);
              return true;
            }
            if (sourceBinding?.assertCurrent && !sourceBinding.preparedAudience) return false;
            return ports.broadcast(PLUGIN_PUBLISHER_CONFIRM_CHANNEL, request) > 0;
          },
          signal,
          audience,
          task?.mobile(ownerStamp),
        );
      },
    });
  }

  async function startInstalledPluginPublish(
    instanceId: string,
    expected: ContributionInstallationBinding | undefined,
    requester: PublisherRequester,
    scope?: PublisherRuntimeScope,
    progress?: (progress: PluginPublisherProgress) => void,
  ) {
    scope?.assertCurrent();
    const captured = captureInstalledPublisher({
      publisher: currentPublisherIdentity, owner: publisherIdentityContextKey, pending: ports.boundaryPending,
      document: () => {
        trackPublisherConfirmRequester(requester);
        const generation = trackedConfirmRequesters.get(requester)!.generation, frame = requester.documentToken();
        return () => requester.isLive() && requester.documentToken() === frame && trackedConfirmRequesters.get(requester)?.generation === generation;
      },
    });
    const { publisher, orgSlug } = captured;
    const assertCurrent = scope
      ? () => { scope.assertCurrent(); captured.assertCurrent(); }
      : captured.assertCurrent;
    return startInstalledPublish({
      instanceId, expected, assertCurrent,
      sourceKind: (id, binding) => ports.prepared.readContributionInstallation(id, binding).source.kind,
      prepare: (id, binding) => ports.prepared.prepareInstalledContribution(id, 'manual', binding, assertCurrent),
      pin: id => {
        const entry = ports.prepared.getPreparedContribution(id);
        entry.pinned = true;
        return entry.filePath;
      },
      start: (file, binding) => startPluginPublish(file, requester, { ...binding, ...(progress ? { onProgress: progress } : {}), network: installedPublishNetwork(assertCurrent, publisher, {
        fetch: ports.installed.fetch, pluginBaseUrl: ports.installed.pluginBaseUrl, authBaseUrl: ports.installed.authBaseUrl,
        clientVersion: () => ports.clientVersion(), ownerKey: () => ports.installed.organizationLease(),
        audience: publisherAudience(orgSlug), publisher: deps => ports.createApi(deps),
      }) }),
      release: ports.prepared.releasePreparedContribution,
    });
  }

  return {
    confirmBridge,
    confirmVisibilityChange,
    currentPublisherIdentity,
    currentPublishTargets,
    createPluginPublisherApi,
    trackPublisherConfirmRequester,
    readOwnedPublisherTransfer,
    getPluginPublisherOrchestrator,
    startPluginPublish,
    startInstalledPluginPublish,
    cancelAll,
  };
}

export type PluginPublisherRuntime = ReturnType<typeof createPluginPublisherRuntime>;
