import { createHostRelayCommandRoutes } from '../../device-link/selfHostedRelayCommandCore.js';
import { registeredHostRelayCommandOwner } from '../self-hosted-relay-owner-wiring.js';

export function wireSelfHostedRelay(host: object) {
  return { selfHostedRelay: createHostRelayCommandRoutes({ owner: () => registeredHostRelayCommandOwner(host) }) };
}
