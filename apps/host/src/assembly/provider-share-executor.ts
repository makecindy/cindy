import type { HostAgentNetShareRoutesInput } from '../agent/wave4/agentNetShareRoutesCore.js';
import { createVaultRouteReader } from '../agent/wave4/providerShareVaultRoutesCore.js';
import {
  createProviderShareExecutorCore, type ProviderExecutorScope,
} from '../agent/wave4/providerShareExecutorCore.js';

export interface HostExecutorScope extends Omit<ProviderExecutorScope, 'routes'> {
  source: HostAgentNetShareRoutesInput;
}

interface BoundScope extends Omit<ProviderExecutorScope, 'routes'> {
  access: { open(check: () => void): Pick<ReturnType<typeof createVaultRouteReader>, 'device' | 'route' | 'pinnedMember' | 'request'> };
}

type Scope = HostExecutorScope | BoundScope;

function open(scope: Scope, check: () => void) {
  const routes = 'access' in scope ? scope.access.open(check) : createVaultRouteReader({
    ...scope.source, check() {
      scope.source.check();
      check();
    },
  });
  if (routes.device() !== scope.device) throw new Error('AGENT_NET_SHARING_HOST_UNAVAILABLE');
  return routes;
}

export function createHostProviderShareExecutor(live: () => Scope | null) {
  let source: Scope | null = null;
  let current: ProviderExecutorScope | null = null;
  return createProviderShareExecutorCore(() => {
    const scope = live();
    if (!scope || !scope.device || ('source' in scope && scope.source.device !== scope.device) || current && source === scope && current.device !== scope.device) {
      source = null;
      current = null;
    } else if (source !== scope) {
      current = {
        device: scope.device,
        capture: (input, action) => scope.capture(input, action),
        enabled: () => scope.enabled(),
        reserve: task => scope.reserve(task),
        relay: route => scope.relay(route),
        routes: check => open(scope, check),
      };
      source = scope;
    }
    return current;
  });
}
