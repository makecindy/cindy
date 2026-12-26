import { getAppCapabilities } from '../appCapabilities.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { isXdGatewayProviderReadyWith } from './cindyMediaCatalogConfigCore.js';

export function isXdGatewayProviderReady(providerId: string): boolean {
  return isXdGatewayProviderReadyWith(providerId, {
    get canUseCindyGateway() { return getAppCapabilities().canUseCindyGateway; },
    baseUrl: () => effectiveXdGatewayBaseUrl(),
  });
}
