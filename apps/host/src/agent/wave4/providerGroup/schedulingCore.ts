import type { ProviderGroupCoolingRecovery, ProviderGroupPersistedCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import type { ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';

type Scheduling = Pick<ProviderGroupRuntimePorts,
  'onSubscriptionAccountsChanged' | 'readSubscriptionPoolScheduling' | 'readSubscriptionPoolModelAvailability'
  | 'prepareGroup' | 'writeCooling' | 'captureShareRecovery'>;
type AccountsListener = Parameters<Scheduling['onSubscriptionAccountsChanged']>[0];
export type ProviderGroupShareRecovery = (agentDeviceIds: readonly string[]) => Promise<void>;

export interface ProviderGroupSchedulingSources {
  onSubscriptionAccountsChanged(listener: AccountsListener): () => void;
  prepareGroup(providerId: string, check: () => void): Promise<void>;
  writeCooling(value: ProviderGroupPersistedCooling, check: () => void, recovered?: ProviderGroupCoolingRecovery): Promise<void>;
}

export interface ProviderGroupSchedulingOwner {
  readonly lifetime: AbortSignal;
  live(): boolean;
  check(): void;
  shareRecovery(): ProviderGroupShareRecovery | null;
  coolingWriteFailed(): void;
}

export function createProviderGroupScheduling(sources: ProviderGroupSchedulingSources, owner: ProviderGroupSchedulingOwner): Scheduling {
  return {
    onSubscriptionAccountsChanged(listener) {
      if (!owner.live()) return () => {};
      const off = sources.onSubscriptionAccountsChanged((...event) => { if (owner.live()) listener(...event); });
      owner.lifetime.addEventListener('abort', off, { once: true });
      return () => { owner.lifetime.removeEventListener('abort', off); off(); };
    },
    readSubscriptionPoolScheduling: async () => null,
    readSubscriptionPoolModelAvailability: async () => null,
    async prepareGroup(providerId) {
      owner.check();
      await sources.prepareGroup(providerId, owner.check);
      owner.check();
    },
    writeCooling(value, recovered) {
      if (!owner.live()) return;
      void sources.writeCooling(value, owner.check, recovered).catch(() => {
        if (owner.live()) owner.coolingWriteFailed();
      });
    },
    captureShareRecovery() {
      const recover = owner.live() ? owner.shareRecovery() : null;
      return async agentDeviceIds => {
        if (recover && owner.live()) await recover(agentDeviceIds);
      };
    },
  };
}
