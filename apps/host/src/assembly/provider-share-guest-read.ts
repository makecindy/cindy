import type { ProviderShareGuestInvoke } from '../../../desktop/src/main/device-link/providerShareGuestReadCore.js';
import type { HostReceivedShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import { createProviderShareGuestReadLocal } from '../agent/wave4/providerShareGuestReadLocalCore.js';

export interface HostGuestShareReadsDeps {
  receivedShares(): HostReceivedShareAccess | null;
  invokeShare?(): ProviderShareGuestInvoke | null;
  writable(): void;
  assertCurrent(): void;
}

export function createHostGuestShareReads(deps: HostGuestShareReadsDeps) {
  return createProviderShareGuestReadLocal({
    receivedShares: () => deps.receivedShares(),
    ...(deps.invokeShare ? { invokeShare: () => deps.invokeShare!() } : {}),
    writable: () => deps.writable(),
    assertCurrent: () => deps.assertCurrent(),
  });
}
