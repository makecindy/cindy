import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { isHostClientMode } from '../host-client-mode.js';
import { isProviderGroupHostOwned } from './providerGroupCutoverCore.js';

export function isDesktopProviderGroupHostOwned(): boolean {
  return isProviderGroupHostOwned(isHostClientMode(), HOST_IPC_ENTRIES);
}
