import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isProviderDisabled, type ProviderView } from '@cindy/model-providers';
import { createProviderModelRefreshCoordinator } from '../../../../desktop/src/main/maker-host/provider-model-auto-refresh.js';
import { getProviderRouteCredentialRevision } from '../../../../desktop/src/main/maker-host/provider-route.js';
import { isBuiltinRefreshableProviderId } from '../../../../desktop/src/shared/providerModelRefresh.js';
import { isManagedLocalProviderId } from '../../../../desktop/src/shared/localModelRuntime.js';
import { getHostModelAccessStore, readModelDisableOverrides } from '../../../../desktop/src/main/maker-host/model-disable-store.js';
import { readCreatedSubscriptionProvidersIfReadable, resolveSubscriptionPoolProvider } from '../../../../desktop/src/main/subscription-accounts/placement.js';
import { readOpenAiLegacyAccountsIfReadable } from '../../../../desktop/src/main/subscription-accounts/store.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { createHostModelRefreshSources } from '../provider-refresh-sources.js';
import type { HostModelGroups } from '../model-groups.js';
import type { createHostModelAccess } from '../model-access.js';
import type { BuiltinApiKeyWriter } from '../provider-config.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';

type Capture = ReturnType<typeof createHostModelRefreshSources>;
type Execution = ReturnType<Parameters<typeof createHostModelRefreshSources>[1]>;
type Context = Parameters<typeof createHostModelRefreshSources>[0];
type Access = Pick<ReturnType<typeof createHostModelAccess>, 'gateway' | 'rotateForOwner'>;

export interface OwnerRefreshPorts extends Pick<Execution, 'maker' | 'subscription' | 'prepareCodexRediscovery' | 'fallback'> {
  modelAccess: Access;
  listProviders(options: CredentialsRotationScope & { ownerId: string; gateway: { endpoint: string; credential: string } | null; force?: boolean }): Promise<{ providers: ProviderView[]; error?: string }>;
  modelGroups: Pick<HostModelGroups, 'projectBinding'> & { handlers: Pick<HostModelGroups['handlers'], 'switchOffer'> };
  readRecovery: Execution['offers']['readRecovery'];
  projection: Omit<Execution['projection'], 'projectModelGroupBinding'>;
  refreshProvider(id: 'anthropic' | 'openai' | 'xai', scope: CredentialsRotationScope): Promise<void>;
  refreshCustomProvider?(id: string, scope: CredentialsRotationScope): Promise<boolean | void>;
  refreshCatalog?(scope: CredentialsRotationScope): ReturnType<NonNullable<Execution['refresh']['refreshCatalog']>>;
  onCodexModels(id: string, models: Parameters<Execution['onCodexModels']>[1], scope: CredentialsRotationScope): Promise<void>;
  onClaudeModels: Execution['onClaudeModels'];
}

function canAutoRefreshStandaloneCodex(id: string): boolean {
  return !isProviderDisabled(readModelDisableOverrides(), id) && !getHostModelAccessStore().isUnreadable()
    && readOpenAiLegacyAccountsIfReadable() !== null && readCreatedSubscriptionProvidersIfReadable() !== null
    && !resolveSubscriptionPoolProvider(id);
}

export function createOwnerRefreshBridge(context: Context, ownerId: string, ports: OwnerRefreshPorts,
  writer: BuiltinApiKeyWriter) {
  const log = createLogger('host-provider-refresh');
  const active = new Map<string, AbortController>();
  const refreshing = new Set<AbortSignal>();
  const rediscovering = new Set<AbortSignal>();
  const revisions = new Map<string, number>();
  const unscoped = (): never => { throw new Error('A provider request scope is required'); };
  const coordinator = createProviderModelRefreshCoordinator({ listProviders: unscoped, refreshProvider: unscoped, now: Date.now, log });
  function claim(id: string, parent: AbortSignal) {
    parent.throwIfAborted();
    if (typeof id !== 'string' || !id || id.length > 256) throw new Error('Invalid provider');
    const previous = active.get(id);
    const controller = new AbortController();
    active.set(id, controller);
    if (previous) {
      if (refreshing.has(previous.signal)) coordinator.resetCooldowns(id);
      previous.abort();
    }
    return AbortSignal.any([controller.signal, parent]);
  }
  async function refresh(command: Parameters<Capture>[0], input: unknown, caller: HostIpcHandlerContext, reply: () => void) {
    const auto = command === 'maker:provider:models-auto-refresh';
    const previous = auto ? new Map(active) : null;
    const named = typeof input === 'string' && (command === 'maker:provider:models-rediscover' ||
      (command === 'maker:provider:models-refresh' && isBuiltinRefreshableProviderId(input)));
    const signal = named ? claim(input, caller.signal) : caller.signal;
    const children = new Map<string, AbortSignal>();
    const owned = new Set<AbortSignal>();
    const markRefreshing = (id: string) => {
      const token = active.get(id)!.signal;
      refreshing.add(token);
      owned.add(token);
    };
    if (named && isBuiltinRefreshableProviderId(input)) markRefreshing(input);
    const rediscovery = named && !isBuiltinRefreshableProviderId(input) ? active.get(input)!.signal : null;
    if (rediscovery) rediscovering.add(rediscovery);
    const standalone = new Map<string, AbortController | undefined>();
    const custom = new Set<string>();
    function claimChild(id: string) {
      const child = claim(id, signal);
      children.set(id, child);
      markRefreshing(id);
      return child;
    }
    const capture = createHostModelRefreshSources(context, (_owner, check) => {
      let listedXd: { error?: string } | null = null;
      const scope = (child = signal): CredentialsRotationScope => ({ signal: child, assertBeforeCommit() { child.throwIfAborted(); check(); } });
      const catalog = (force: boolean, child: AbortSignal) => {
        const { endpoint, credential } = ports.modelAccess.gateway;
        const gateway = endpoint && credential ? { endpoint, credential } : null;
        return ports.listProviders({ ownerId, gateway, force, ...scope(child) });
      };
      return {
        ...ports, coordinator,
        offers: { readOffer: (sessionId, hint) => ports.modelGroups.handlers.switchOffer({ sessionId, ...hint }, check),
          readRecovery: ports.readRecovery },
        projection: {
          ...ports.projection,
          projectModelGroupBinding: (sessionId, target) => ({
            modelGroupBinding: ports.modelGroups.projectBinding(sessionId, target),
            modelGroupCurrentBinding: null,
          }),
        },
        assertStandaloneCodexEligible(id) {
          if (canAutoRefreshStandaloneCodex(id)) return;
          coordinator.resetCooldowns(id);
          throw new Error('Provider automatic refresh unavailable');
        },
        claimStandaloneCodex(id) {
          if (active.get(id) !== standalone.get(id)) throw new Error('Provider refresh superseded');
          const retired = active.get(id)?.signal;
          if (retired) refreshing.delete(retired);
          const child = claim(id, signal);
          markRefreshing(id);
          return child;
        },
        onCodexModels: (id, models) => ports.onCodexModels(id, models, scope()),
        refresh: {
          async listProviders() {
            if (previous && active.get('xd') !== previous.get('xd')) throw new Error('Provider refresh superseded');
            const result = await catalog(false, claimChild('xd'));
            check();
            listedXd = result;
            const { providers } = result;
            for (const provider of providers) {
              const id = provider.subscriptionAccountPool ?? provider.subscriptionPool ?? provider.id;
              if (!provider.connected || !isBuiltinRefreshableProviderId(id) || children.has(id)) continue;
              if (previous && active.get(id) !== previous.get(id)) continue;
              claimChild(id);
            }
            for (const { id, connected, source, auth } of providers) {
              if (!connected || source !== 'user' || auth?.native !== 'codex' || children.has(id)
                || !canAutoRefreshStandaloneCodex(id)) continue;
              const pending = active.get(id)?.signal;
              if (pending && rediscovering.has(pending)) continue;
              const revision = getProviderRouteCredentialRevision(id);
              if (revisions.has(id) && revisions.get(id) !== revision) {
                if (pending && refreshing.has(pending)) claim(id, signal);
                else coordinator.resetCooldowns(id);
              }
              revisions.set(id, revision);
              standalone.set(id, active.get(id));
            }
            for (const provider of providers) {
              if (!provider.connected || provider.suspended || provider.source !== 'user'
                || provider.auth?.native || provider.subscriptionAccountPool || provider.subscriptionPool
                || children.has(provider.id)) continue;
              const method = provider.auth?.method;
              if (method !== 'apiKey' && method !== 'none') continue;
              if (isBuiltinRefreshableProviderId(provider.id) || isManagedLocalProviderId(provider.id)) continue;
              if (previous && active.get(provider.id) !== previous.get(provider.id)) continue;
              claimChild(provider.id);
              custom.add(provider.id);
            }
            return providers.filter(p => standalone.has(p.id) || custom.has(p.id) ||
              children.has(p.subscriptionAccountPool ?? p.subscriptionPool ?? p.id));
          },
          async refreshProvider(id) {
            const guard = scope(children.get(id));
            guard.assertBeforeCommit();
            if (id === 'xd') {
              const listed = listedXd;
              listedXd = null;
              const result = listed ?? await catalog(true, guard.signal);
              guard.signal.throwIfAborted();
              if (result.error) throw new Error(result.error);
            } else {
              await ports.refreshProvider(id, guard);
            }
            guard.signal.throwIfAborted();
          },
          ...(ports.refreshCustomProvider ? {
            async refreshCustomProvider(id: string, assertCurrent: () => void) {
              const guard = scope(children.get(id));
              const assertRefresh = () => { guard.assertBeforeCommit(); assertCurrent(); };
              assertRefresh();
              const applied = await ports.refreshCustomProvider!(id, { ...guard, assertBeforeCommit: assertRefresh });
              assertRefresh();
              return applied;
            },
          } : {}),
          refreshCatalog: ports.refreshCatalog && (() => ports.refreshCatalog!(scope())),
        },
      };
    }, log);
    const assertStandaloneAuthorized = () => { signal.throwIfAborted(); reply(); };
    const deliver = () => { for (const child of children.values()) child.throwIfAborted(); assertStandaloneAuthorized(); };
    caller.registerReplyCheck?.(() => { try { deliver(); return true; } catch { return false; } });
    try {
      return await capture(command, input, { owner: caller.owner, remote: false, signal, assertAuthorized: deliver, assertStandaloneAuthorized })();
    } finally {
      for (const token of owned) refreshing.delete(token);
      if (rediscovery) rediscovering.delete(rediscovery);
    }
  }
  return { claim, refresh, rotate: (scope: CredentialsRotationScope) => ports.modelAccess.rotateForOwner(scope, writer) };
}
