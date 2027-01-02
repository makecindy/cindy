import { isDeepStrictEqual } from 'node:util';
import { GhostOauthAccountManager } from '../../../desktop/src/main/cindy-brain/ghostOauthAccounts.js';
import { GhostConnectionManager } from '../../../desktop/src/main/cindy-brain/ghostConnections.js';
import { createGhostReuseAccount } from '../../../desktop/src/main/cindy-brain/ghostReuseAccountCore.js';
import { GhostSavedCredentialManager } from '../../../desktop/src/main/cindy-brain/ghostSavedCredentials.js';
import { GhostSetupChangeBus } from '../../../desktop/src/main/cindy-brain/ghostSetupChangeBus.js';
import { GhostSetupCoordinator } from '../../../desktop/src/main/cindy-brain/ghostSetupCoordinator.js';
import { GhostSetupInteractionBridge } from '../../../desktop/src/main/cindy-brain/ghostSetupInteractionBridge.js';
import { withGhostOauthMutationLock } from '../../../desktop/src/main/cindy-brain/ghostOauthMutationLock.js';
import { cancelActiveGhostOauthFlow } from '../../../desktop/src/main/cindy-brain/ghostOauthFlow.js';
import { createGhostOauthBrokerClient, RELAYED_BROKER_ERROR_CODES } from '../../../desktop/src/main/cindy-brain/ghostOauthBroker.js';
import { ghostOauthReconnectHintsFor } from '../../../desktop/src/main/cindy-brain/ghostOauthReconnectHints.js';
import { parseOauthConnectSecretKey } from '../../../desktop/src/main/cindy-brain/ghostSetupStatus.js';
import { mapGhostOauthConnectError } from '../../../desktop/src/main/cindy-brain/ghostOauthSetupError.js';
import { executeGhostSetupInlineSubmission } from '../../../desktop/src/main/cindy-brain/ghostSetupInlineExecutorCore.js';
import { executeGhostSetupConnectionSubmission } from '../../../desktop/src/main/cindy-brain/ghostSetupConnectionExecutor.js';
import { assessPluginSetup, pluginSetupProbes, pluginOauthReauthSuggestion } from '../../../desktop/src/main/cindy-brain/pluginSetupService.js';
import { createGhostVisibility } from '../../../desktop/src/main/cindy-brain/ghostVisibility.js';
import { isGhostDisabledForWorkdir } from '../../../desktop/src/main/cindy-brain/ghostWorkdirPrefs.js';
import { toolNotFoundMessage } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { GhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import type { createHostPluginSecrets } from './secrets.js';
import type { createHostPluginIdentity } from './identity.js';
import { getRemoteOauthContext } from '../../../desktop/src/main/plugin-oauth/context.js';
import { ConnectionTokenProvider, connectionTokenRequestFor, type IssuedConnectionToken } from '../../../desktop/src/main/cindy-brain/connectionTokenProvider.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { hostOutbound } from '../outbound.mjs';
import { projectGhostRoster } from './roster-changed.js';
import { heldCredentialError, holdCredentialFetch } from '../agent/held-credentials.js';

export interface PluginAccountPorts {
  hasLogin(): boolean;
  post(service: 'oauthBrokerApiBaseUrl' | 'authApiBaseUrl', path: string, body: Record<string, unknown>, allowedErrorCodes?: readonly string[]): Promise<unknown>;
  endpoint(service: 'oauthBrokerApiBaseUrl'): string;
  openExternal(url: string): Promise<void>;
}

export function createHostPluginAuthorization(options: {
  owner: string;
  root(...parts: string[]): string;
  current(): boolean;
  assertCurrent(): void;
  getGhost(id: string): InstalledGhost | null;
  list(): InstalledGhost[];
  secret: ReturnType<typeof createHostPluginSecrets>;
  kv: GhostKvStore;
  identity: ReturnType<typeof createHostPluginIdentity>;
  account: PluginAccountPorts;
  publish(channel: string, payload: unknown): void;
  signal: AbortSignal;
  isProfileHeld?(): boolean;
}) {
  const { owner, root, current, assertCurrent, getGhost, secret, identity, account } = options;
  const held = () => options.isProfileHeld?.() === true;
  const heldWhat = 'this plugin sign-in is not renewed';
  const log = createLogger('host-plugin-auth');
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const changes = new GhostSetupChangeBus(log);
  const changed = (id: string, source: 'oauth' | 'secret' | 'connection', ref?: string) => {
    assertCurrent(); changes.emit(id, { source, ref });
    options.publish('ghosts:changed', { ghosts: projectGhostRoster(options.list()) });
  };
  const target = (id: string) => {
    const ghost = getGhost(id);
    return ghost ? installedGhostMutationTargetToken(ghost, owner) : null;
  };
  let inFlightOps = 0;
  async function trackOp<T>(work: () => Promise<T>): Promise<T> {
    inFlightOps += 1;
    try { return await work(); }
    finally { inFlightOps -= 1; }
  }
  function withMutationLock<T>(id: string, task: () => Promise<T> | T): Promise<T> {
    assertCurrent();
    return trackOp(() => withGhostOauthMutationLock(owner, id, root('ghost-install-state', '.oauth-locks', `${id}.lock`), () => {
      assertCurrent(); return task();
    }));
  }
  const approvedSource = (id: string, ghost: InstalledGhost | null) => ghost?.enabled && ghost.approval?.state === 'approved'
    ? { instanceKey: id, name: ghost.manifest.name, manifest: ghost.manifest } : null;
  const connectionSource = (id: string) => approvedSource(id, current() ? getGhost(id) : null);
  const connectionSources = () => !current() ? [] : options.list().flatMap(installed => {
    const instanceKey = installedGhostStoragePart(installed);
    const source = connectionSource(instanceKey);
    return source ? [source] : [];
  });
  const brokerPublicUrl = (path: string) => `${account.endpoint('oauthBrokerApiBaseUrl').replace(/\/+$/, '')}${path}`;
  const oauth = new GhostOauthAccountManager({
    connectionSources, connectionSource,
    vault: { read: secret.readGhostSecret, readStrict: secret.readGhostSecretStrict,
      store: (...args) => (held() ? false : secret.storeGhostSecret(...args)),
      remove: (...args) => { if (!held()) secret.removeGhostSecret(...args); } },
    fetchImpl: holdCredentialFetch((url: Parameters<typeof fetch>[0], init?: RequestInit) => hostOutbound.outboundFetch(url, { ...init,
      signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), options.signal]) }), held, heldWhat),
    fetchAvatarHop: (url, init) => hostOutbound.guardedOutboundFetch(url, { ...init, credentials: 'omit',
      signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), options.signal]) }, assertCurrent),
    openExternal: url => { assertCurrent(); return account.openExternal(url); },
    broker: createGhostOauthBrokerClient({
      hasLoginToken: account.hasLogin,
      apiPost: (path, body) => {
        assertCurrent();
        if (held()) throw heldCredentialError(heldWhat);
        return account.post('oauthBrokerApiBaseUrl', path, body, RELAYED_BROKER_ERROR_CODES);
      }, logger: log,
    }),
    resolveBrokerPublicUrl: brokerPublicUrl,
    captureConnectTarget: target,
    isConnectTargetCurrent: (id, key, decl, expected) => {
      if (!current() || (expected !== undefined && (target(id) === null || target(id) !== expected))) return false;
      const fresh = getGhost(id)?.manifest.network?.secrets?.find(item => item.key === key && item.source === 'oauth')?.oauth;
      return fresh !== undefined && isDeepStrictEqual(fresh, decl);
    },
    withMutationLock,
    isTokenBrokerAuthorized: identity.brokerAuthorized,
    reconnectHints: () => current() ? ghostOauthReconnectHintsFor(root()) : null,
    onAccountConnected: ({ ghostId, secretKey }) => changed(ghostId, 'oauth', secretKey),
    onAccountStatusChanged: ({ ghostId, secretKey }) => changed(ghostId, 'oauth', secretKey), logger: log,
  });
  const oauthReadOnly = (roster: {
    lookup(id: string): InstalledGhost | null;
    readFacts<T>(run: () => T): T;
  }, sources?: () => ReturnType<typeof connectionSources>) => {
    const { lookup } = roster;
    const refused = () => { throw new Error('Read-only OAuth view'); };
    const view = new GhostOauthAccountManager({
      connectionSources: sources,
      connectionSource: id => approvedSource(id, current() ? lookup(id) : null),
      vault: { read: secret.readGhostSecret, store: () => false, remove: () => {} },
      fetchImpl: refused as unknown as typeof fetch,
      openExternal: refused,
      resolveBrokerPublicUrl: brokerPublicUrl,
      isTokenBrokerAuthorized: (id, brokerSlug) => roster.readFacts(() => identity.brokerAuthorizedReadOnly(id, lookup, brokerSlug)),
      logger: log,
    });
    return {
      listReusableAccounts: view.listReusableAccounts.bind(view),
      listAccounts: (id: string, key: string, decl?: Parameters<typeof view.listAccounts>[2]) => view.listAccounts(id, key, decl),
      clientConfigured: (id: string, key: string, decl?: Parameters<typeof view.clientConfigured>[2]) => view.clientConfigured(id, key, decl),
    };
  };
  const connections = new GhostConnectionManager({ vault: {
    read: secret.readGhostSecret, readStrict: secret.readGhostSecretStrict, store: secret.storeGhostSecret, remove: secret.removeGhostSecret,
    revision: secret.revision,
    readTail: secret.readGhostSecretTail,
  } });
  const connectionTokens = new ConnectionTokenProvider({ issue: async (audience, context) => {
    assertCurrent();
    const request = connectionTokenRequestFor(audience, context);
    const result = await account.post('authApiBaseUrl', request.path, request.body, request.allowedErrorCodes);
    assertCurrent(); return result as IssuedConnectionToken;
  } });
  const stores = { secretSaved: secret.ghostSecretSaved, oauth, connections, kv: options.kv };
  const assess = (id: string) => {
    assertCurrent(); const ghost = getGhost(id);
    if (!ghost) throw new Error('PLUGIN_SETUP_UNAVAILABLE');
    const storeId = installedGhostStoragePart(ghost);
    return assessPluginSetup({ manifest: ghost.manifest, probes: pluginSetupProbes(stores, storeId, ghost.manifest),
      revision: changes.currentRevision(storeId),
      reauthSuggestion: () => pluginOauthReauthSuggestion(oauth, storeId, ghost.manifest),
    });
  };
  const bridge = new GhostSetupInteractionBridge({ broadcast: options.publish, logger: log });
  const visibility = createGhostVisibility(i18n.t);
  const coordinator = new GhostSetupCoordinator({
    getTargetToken: target, remoteConnection: true, changeBus: changes, bridge, assess,
    resolveStoreId: id => { const ghost = getGhost(id); return ghost ? installedGhostStoragePart(ghost) : id; },
    validateTarget: (id, tool, workingDir) => {
      const ghost = getGhost(id);
      if (!ghost) return { ok: false, errorCode: 'GHOST_NOT_FOUND', message: i18n.t('newChat.pluginSetup.targetNotFound') };
      const result = visibility.classifyInstalledGhostVisibility(ghost, workingDir ?? null, {
        listGhosts: options.list, findInstalledInstance: id => getGhost(id) ?? undefined,
        isAvailableForActiveSession: () => current(), isDisabledForWorkdir: isGhostDisabledForWorkdir,
      });
      if (!result.ok) return result;
      if (tool && !result.ghost.manifest.tools?.some(item => item.name === tool))
        return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: toolNotFoundMessage(id, tool, result.ghost.manifest) };
      return { ok: true };
    },
    getGhostIdentity: id => {
      const ghost = getGhost(id);
      return ghost ? { id: installedGhostStoragePart(ghost), name: ghost.manifest.name,
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}) } : null;
    },
    executeAction: async args => trackOp(async () => {
      assertCurrent(); args.assertCurrent?.();
      const ghost = getGhost(args.ghostId);
      if (!ghost) return { ok: false, errorCode: 'TARGET_UNAVAILABLE' };
      if (args.action.kind !== 'oauth_connect') return { ok: false, errorCode: 'TARGET_UNAVAILABLE' };
      const key = parseOauthConnectSecretKey(args.action.id);
      const decl = ghost.manifest.network?.secrets?.find(item => item.key === key && item.source === 'oauth')?.oauth;
      if (!key || !decl) return { ok: false, errorCode: 'ACTION_STALE' };
      const remote = getRemoteOauthContext(); remote?.assertCurrent();
      const result = await oauth.connectAccount(installedGhostStoragePart(ghost), key, decl, {
        deliveryHosts: ghost.manifest.network?.hosts, remote,
        assertCurrent: () => { assertCurrent(); args.assertCurrent?.(); },
      });
      remote?.finish(result.ok);
      return result.ok ? { ok: true } : { ok: false, errorCode: mapGhostOauthConnectError(result.error) };
    }),
    executeInlineAction: async args => trackOp(async () => {
      assertCurrent();
      return executeGhostSetupInlineSubmission({ translate: i18n.t, getAssessment: assess,
        getManifest: id => getGhost(id)?.manifest ?? null,
        storeSecret: (...secretArgs) => (held() ? false : secret.storeGhostSecret(...secretArgs)),
        emitChange: (id, key) => changed(id, 'secret', key), logger: log }, args);
    }),
    timeoutMessage: () => i18n.t('newChat.pluginSetup.timeout'),
    cancelledMessage: () => i18n.t('newChat.pluginSetup.cancelled'), logger: log,
  });
  let savedCredentials: GhostSavedCredentialManager | undefined;
  function savedCredentialManager(): GhostSavedCredentialManager {
    return savedCredentials ??= new GhostSavedCredentialManager({
      vault: { read: secret.readGhostSecret, readStrict: secret.readGhostSecretStrict,
        store: secret.storeGhostSecret, remove: secret.removeGhostSecret },
      connections, connectionSources, connectionSource, captureTarget: target,
      withMutationLock,
    });
  }
  return {
    oauth, oauthReadOnly, connections, connectionTokens, changes, target, assess, bridge, coordinator, withMutationLock, i18n,
    reuseCredential(id: string, payload: unknown, write: () => void, deliver: () => void) {
      return trackOp(async () => {
        let committed = false;
        function check() {
          assertCurrent();
          options.signal.throwIfAborted();
          if (committed) return deliver();
          write();
          if (held()) throw new Error('PLUGIN_PROFILE_HELD');
        }
        check();
        const ghost = getGhost(id);
        if (!ghost || installedGhostStoragePart(ghost) !== id) throw new Error('PLUGIN_INSTANCE_CHANGED');
        const reuse = createGhostReuseAccount({
          find: getGhost, requireAvailable: check, withLock: withMutationLock,
          saved: {
            async reuse(...args) {
              const result = await savedCredentialManager().reuse(...args);
              committed = result.ok;
              return result;
            },
            disconnect(...args) {
              check();
              const result = savedCredentialManager().disconnect(...args);
              committed = result.ok;
              return result;
            },
          },
          oauth: {
            async reuseAccount(...args) {
              const result = await oauth.reuseAccount(...args);
              committed = result.ok;
              return result;
            },
            listAccounts: oauth.listAccounts.bind(oauth),
            disconnectAccount(...args) {
              check();
              committed = oauth.disconnectAccount(...args);
              return committed;
            },
          },
          notify(instance, change) { deliver(); changed(instance, change.source, change.ref); },
        });
        const result = await reuse(id, payload, check);
        deliver();
        return result;
      });
    },
    reuseViews(roster: Parameters<typeof oauthReadOnly>[0], ids: string[]) {
      const source = (id: string) => approvedSource(id, roster.lookup(id));
      const sources = () => ids.flatMap(id => source(id) ?? []);
      const refused = (): never => { throw new Error('Read-only credential view'); };
      const vault = { read: secret.readGhostSecret, store: refused, remove: refused };
      const saved = new GhostSavedCredentialManager({ vault, connectionSource: source, connectionSources: sources,
        connections: new GhostConnectionManager({ vault: { ...vault, readTail: () => null } }),
        captureTarget: refused, withMutationLock: refused,
      });
      return { saved, oauth: oauthReadOnly(roster, sources) };
    },
    changed,
    resolveSavedCredential(id: string, key: string) {
      return savedCredentialManager().resolve(id, key);
    },
    async cleanupSourceReferences(from: string, check?: () => void, to: string | null = null) {
      await withMutationLock(from, () => check?.());
      check?.();
      const targets = secret.listGhostAccountReferenceKeys(options.list().map(installedGhostStoragePart));
      await savedCredentialManager().relocateSourceReferences(from, to, targets);
      check?.();
      await oauth.relocateSourceReferences(from, to, targets);
    },
    bindConnection(args: { ghostId: string; actionId: string; onCommitted(): void }) {
      const ghost = getGhost(args.ghostId); if (!ghost) return null;
      const id = installedGhostStoragePart(ghost);
      const expectedTarget = target(id); const expectedManifest = JSON.stringify(ghost.manifest);
      return (value: import('@cindy/device-link').PluginConnectionInput) => {
        if (!current() || !expectedTarget || target(id) !== expectedTarget) return false;
        return executeGhostSetupConnectionSubmission({ getAssessment: assess,
          getManifest: key => getGhost(key)?.manifest ?? null, manager: connections,
          emitChange: (key, ref) => changed(key, 'connection', ref),
        }, { ...args, ghostId: id, value, expectedManifest });
      };
    },
    async reconcile(ghost: InstalledGhost) {
      const id = installedGhostStoragePart(ghost);
      await withMutationLock(id, () => oauth.reconcileAccountsForInstalledManifestWithResult(ghost.manifest, id));
    },
    cancelPending() {
      bridge.cleanupAll('session_closed'); cancelActiveGhostOauthFlow(); connectionTokens.clearAll();
    },
    activeCount: () => inFlightOps + oauth.activeCount(),
    async close() {
      this.cancelPending();
      await coordinator.waitForActionsIdle();
    },
  };
}
