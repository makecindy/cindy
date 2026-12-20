import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { configureMediaModelServerAccess } from './mediaModelsCore.js';

configureMediaModelServerAccess({
  serverApiFetch: (path, options) => serverApiFetch(path, options),
  get ServerApiError() { return ServerApiError; },
  modelAccessApiBaseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
});

export * from './mediaModelsCore.js';
