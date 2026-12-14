import type { AccountProviderReadinessBarrier } from '../maker-host/account-provider-readiness-barrier.js';

export interface LocalProvidersLoadedPorts {
  barrier: Pick<AccountProviderReadinessBarrier, 'hasAdoptableSameOwner' | 'isDiscoveryComplete' | 'waitForScope'>;
  scope(): string;
  boundaryPending(): boolean;
}

export function createLocalProvidersLoaded(ports: LocalProvidersLoadedPorts): () => Promise<boolean> {
  const loaded = (scope: string) =>
    !ports.boundaryPending()
    && ports.scope() === scope
    && ports.barrier.hasAdoptableSameOwner(scope)
    && ports.barrier.isDiscoveryComplete();
  return async () => {
    const scope = ports.scope();
    if (loaded(scope)) return true;
    await ports.barrier.waitForScope(scope);
    return loaded(scope);
  };
}
