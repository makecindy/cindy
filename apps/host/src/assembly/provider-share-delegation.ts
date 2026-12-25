import {
  createShareDelegationCore, type DelegationScope,
} from '../agent/wave4/providerShareDelegationCore.js';

export function createHostShareDelegation(live: () => DelegationScope | null) {
  return createShareDelegationCore(live);
}
