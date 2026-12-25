import type { ProviderShareOwnerViewSources } from '../../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { ProviderPartyUsageStore } from '../../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ShareOwnerHandle } from './providerShareLifecycleCore.js';

export type ProviderShareOwnerState = Omit<ProviderShareOwnerViewSources, 'pricing'> & {
  markActive(ms: number): void;
};

type OwnerHandle = Pick<ShareOwnerHandle, 'complete' | 'usage' | 'markActive'>;

export interface ProviderShareOwnerStateSources {
  lifecycle(): { owner(): OwnerHandle | null } | null;
  partyUsage(): ProviderPartyUsageStore;
  activeControllers(): Iterable<string>;
  memberNotes(): Record<string, string>;
  reshares: ProviderShareOwnerViewSources['reshares'];
  memberTokenLimit: ProviderShareOwnerViewSources['memberTokenLimit'];
  approvals: Pick<ProviderShareOwnerViewSources, 'quietRequestIds' | 'watchedRequests'>;
  knownDeviceName(deviceId: string): string | null | undefined;
  lastKnownDeviceNames(): Readonly<Record<string, string>>;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createProviderShareOwnerState(sources: ProviderShareOwnerStateSources) {
  let last: { owner: OwnerHandle | null; party: ProviderPartyUsageStore; state: ProviderShareOwnerState } | undefined;

  function build(owner: OwnerHandle | null, party: ProviderPartyUsageStore): ProviderShareOwnerState {
    const complete = () => owner?.complete() ?? null;
    const running = () => complete() !== null;
    return {
      running,
      ownedShares: () => complete() ?? unavailable('Provider share roster is not ready'),
      usageStore: () => {
        if (!owner || !running()) return null;
        return (owner.usage() ?? unavailable('Provider share usage is not ready')) as ProviderShareUsageStore;
      },
      partyUsage: () => {
        if (sources.partyUsage() !== party) unavailable('Provider share scope changed');
        return party;
      },
      reshares: () => sources.reshares(),
      memberNotes: () => sources.memberNotes(),
      activeControllers: () => sources.activeControllers(),
      memberTokenLimit: (providerId, memberId) => sources.memberTokenLimit(providerId, memberId),
      quietRequestIds: () => sources.approvals.quietRequestIds(),
      watchedRequests: () => sources.approvals.watchedRequests(),
      deviceName: deviceId => {
        const known = sources.knownDeviceName(deviceId);
        if (known !== null && known !== undefined) return known;
        const names = sources.lastKnownDeviceNames();
        return Object.hasOwn(names, deviceId) ? names[deviceId] ?? null : null;
      },
      markActive: ms => owner?.markActive(ms),
    };
  }

  return {
    share(): ProviderShareOwnerState | null {
      const lifecycle = sources.lifecycle();
      if (!lifecycle) return null;
      const owner = lifecycle.owner();
      const party = sources.partyUsage();
      if (!last || last.owner !== owner || last.party !== party) last = { owner, party, state: build(owner, party) };
      return last.state;
    },
  };
}
