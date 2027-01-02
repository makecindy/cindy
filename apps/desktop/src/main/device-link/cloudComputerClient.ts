import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { createCloudComputerApi, type CloudComputerFetch } from './cloudComputerApi.js';

export type { CloudComputerFetch } from './cloudComputerApi.js';

export function createCloudComputerClient(deps: {
  fetchApi?: CloudComputerFetch;
  baseUrl?: () => string;
} = {}) {
  return createCloudComputerApi(
    deps.fetchApi ?? ((...args) => serverApiFetch(...args)),
    deps.baseUrl ?? (() => getClientEndpoint('modelAccessApiBaseUrl')),
  );
}

export const desktopCloudComputerClient = createCloudComputerClient();
