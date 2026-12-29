import { getAppCapabilities } from '../appCapabilities.js';
import { effectiveXdGatewayBaseUrl } from './effectiveEndpoint.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { reportCindyGatewayKeyRejected } from './gatewayKeyRejection.js';
import { resolveGatewayConnectionWith, type GatewayConnectionPorts } from './gatewayConnectionCore.js';

export { GatewayConnectionError } from './gatewayConnectionCore.js';

const desktopPorts: GatewayConnectionPorts = {
  canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
  baseUrl: () => effectiveXdGatewayBaseUrl(),
  apiKey: () => getProviderSecretStore().get('xd'),
  reportRejectedKey: apiKey => reportCindyGatewayKeyRejected(apiKey),
};

export function resolveGatewayConnection(providerId: string): ReturnType<typeof resolveGatewayConnectionWith> {
  return resolveGatewayConnectionWith(desktopPorts, providerId);
}
