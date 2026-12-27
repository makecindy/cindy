import { createProviderShareApi, ProviderShareScopeChangedError, type ProviderShareApi } from '@cindy/device-link';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { sameAgentNetShareOrigin, type createHostAgentNetShareRoutes, type HostProviderShareAliasExtras } from './agentNetShareRoutesCore.js';
import type { VaultCheck } from './providerShareVaultCore.js';

type Action = 'approve' | 'create-link';

export class ShareVaultAliasPendingError extends Error {
  readonly code = 'SHARE_VAULT_ALIAS_PENDING';
  readonly serverApplied = true;
  readonly retryable = false;
  readonly action: Action;

  constructor(action: Action) {
    super('Server applied the change. Refresh owned shares before continuing.');
    this.action = action;
  }
}

interface OwnerPost {
  before: VaultCheck;
  settlement: VaultCheck;
  service(): AgentNetSharingRoute | null;
  open(check: VaultCheck): Pick<ReturnType<typeof createHostAgentNetShareRoutes>, 'request'>;
  extras: HostProviderShareAliasExtras;
  onPending?(error: ShareVaultAliasPendingError): void;
}

export function createVaultOwnerPost(input: OwnerPost) {
  let claimed = false;
  let sent = false;
  let applied: Action | undefined;
  let member: { target: AgentNetSharingRoute; id: string; status: string } | undefined;
  let origin: AgentNetSharingRoute | undefined;
  const external = input.extras.captureScope?.();

  function check() {
    if (external && !external.isCurrent()) throw new ProviderShareScopeChangedError();
    if (origin) {
      const service = input.service();
      if (!service || !sameAgentNetShareOrigin(service, origin)) throw new ProviderShareScopeChangedError();
    }
    if (!sent) return input.before();
    input.settlement();
  }

  function captureScope() {
    input.before();
    check();
    return { isCurrent() {
      try { check(); return true; } catch { return false; }
    } };
  }

  function scoped(target: AgentNetSharingRoute, fallback: ProviderShareApi): ProviderShareApi {
    async function post<T>(run: (api: ProviderShareApi) => Promise<T>, action?: Action): Promise<T> {
      if (claimed) throw new ProviderShareScopeChangedError();
      claimed = true;
      if (action === 'create-link') origin = { ...target };
      const routes = input.open(check);
      const api = createProviderShareApi({
        captureScope,
        async request(path, options) {
          if (!options.isCurrent()) throw new ProviderShareScopeChangedError();
          try {
            return await routes.request(target, path, options, () => {
              if (sent || options.method !== 'POST') throw new ProviderShareScopeChangedError();
              check();
              sent = true;
            });
          } catch (error) { input.extras.failed(error); }
        },
      });
      const result = await run(api);
      check();
      applied = action;
      return result;
    }
    return {
      ...fallback,
      createLink: input => post(api => api.createLink(input), 'create-link'),
      approve: id => post(api => api.approve(id), 'approve'),
      reject: id => post(api => api.reject(id)),
      revokeLink: id => post(api => api.revokeLink(id)),
      async setMember(id, action) {
        const result = await post(api => api.setMember(id, action));
        if (result.memberId !== id) throw new ProviderShareScopeChangedError();
        member = { target, id, status: result.status };
        return result;
      },
    };
  }

  function publish<T>(write: () => T) {
    if (!applied) return write();
    check();
    try { return write(); }
    catch {
      check();
      const error = new ShareVaultAliasPendingError(applied);
      input.onPending?.(error);
      throw error;
    }
  }

  function wrap(base: ProviderShareAliasPorts): ProviderShareAliasPorts {
    return {
      ...base,
      captureScope,
      scoped: route => scoped(route, base.scoped(route)),
      captureMemberCommit(id, target) {
        input.before();
        if (!target || !input.extras.captureMemberCommit) return base.captureMemberCommit(id, target);
        const commit = input.extras.captureMemberCommit(id, target);
        return status => {
          check();
          if (member?.target !== target || member.id !== id || member.status !== status) throw new ProviderShareScopeChangedError();
          member = undefined;
          return commit(status);
        };
      },
      route: id => publish(() => base.route(id)),
      rememberHost: (id, route) => publish(() => base.rememberHost(id, route)),
      rememberAliases: (route, aliases) => {
        publish(() => base.rememberAliases(route, aliases));
        applied = undefined;
      },
    };
  }

  return wrap;
}
