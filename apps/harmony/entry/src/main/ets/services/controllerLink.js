import { PROTOCOL_VERSION, SHARED_TASK_CAPABILITY } from './protocol.generated';

export const CONTROLLER_CAPABILITIES = [SHARED_TASK_CAPABILITY];

// Physical and scoped guest peers negotiate the same mobile controller contract.
export function openControllerLink(client, peer) {
  return client.openLink(peer, {
    controllerName: 'Cindy HarmonyOS',
    protocolVersion: PROTOCOL_VERSION,
    appVersion: '0.1.0',
    capabilities: CONTROLLER_CAPABILITIES,
  });
}
