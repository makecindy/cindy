import {
  createProviderShareGroupRelayCore, type ShareGroupRelayPorts,
} from '../agent/wave4/providerShareGroupRelayCore.js';

export function createHostShareGroupRelay(ports: ShareGroupRelayPorts) {
  return createProviderShareGroupRelayCore(ports);
}
