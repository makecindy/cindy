import { getAppCapabilities } from '../appCapabilities.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';

export function isXdGatewayProviderReady(providerId: string): boolean {
  if (providerId !== 'xd') return true;
  return getAppCapabilities().canUseCindyGateway && effectiveXdGatewayBaseUrl().trim() !== '';
}
