import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { PluginPublisherApiCore, type PluginPublisherApiDeps } from './apiCore.js';

export {
  createUnknownFailureCodeReporter,
  PluginPublisherApiError,
  UNKNOWN_FAILURE_CODE_REPORT_LIMIT,
  type PluginPublisherApiDeps,
  type PluginPublisherFetch,
  type UnknownFailureCodeReporter,
} from './apiCore.js';

export class PluginPublisherApi extends PluginPublisherApiCore {
  constructor(deps: PluginPublisherApiDeps) {
    super(deps, (path, opts) =>
      serverApiFetch(path, {
        ...opts,
        baseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
      }));
  }
}
