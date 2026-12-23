import {
  createHostAgentNetShareRoutes, type HostAgentNetShareRoutesInput,
} from '../agent/wave4/agentNetShareRoutesCore.js';
import {
  createProviderShareExecutorCore, type ProviderExecutorScope,
} from '../agent/wave4/providerShareExecutorCore.js';

export interface HostExecutorScope extends Omit<ProviderExecutorScope, 'routes'> {
  source: HostAgentNetShareRoutesInput;
}

export function createHostProviderShareExecutor(live: () => HostExecutorScope | null) {
  let source: HostExecutorScope | null = null;
  let current: ProviderExecutorScope | null = null;
  return createProviderShareExecutorCore(() => {
    const scope = live();
    if (!scope || !scope.device || scope.source.device !== scope.device || current && source === scope && current.device !== scope.device) {
      source = null;
      current = null;
    } else if (source !== scope) {
      current = {
        device: scope.device,
        capture: (input, action) => scope.capture(input, action),
        enabled: () => scope.enabled(),
        reserve: task => scope.reserve(task),
        relay: route => scope.relay(route),
        routes: check => createHostAgentNetShareRoutes({ ...scope.source, check() {
          scope.source.check();
          check();
        } }),
      };
      source = scope;
    }
    return current;
  });
}
