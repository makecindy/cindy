import { getAppCapabilities } from '../appCapabilities.js';
import { createLogger } from '../logger.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { reportCindyGatewayKeyRejected } from '../model-access/gatewayKeyRejection.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { createCindyProxySearchService, type CindyProxySearchService } from './cindyProxySearch.js';

const log = createLogger('search');
let service: CindyProxySearchService | null = null;

export function getCindyProxySearchService(): CindyProxySearchService {
  service ??= createCindyProxySearchService({
    getBaseUrl: () => effectiveXdGatewayBaseUrl(),
    getApiKey: () =>
      getAppCapabilities().canUseCindyGateway ? getProviderSecretStore().get('xd') : null,
    fetchImpl: outboundFetch,
    onKeyRejected: reportCindyGatewayKeyRejected,
    log,
  });
  return service;
}
