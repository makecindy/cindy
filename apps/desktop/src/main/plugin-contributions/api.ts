import type { ContributionRequestScope } from './contributionPrepareCore.js';
import { app, net } from 'electron';
import { getAccessToken, getActiveAuthRealm, getAuthState } from '../authManager.js';
import { getClientEndpoint, getClientEndpointForRealm } from '../clientEndpointsService.js';
import { ServerApiError, serverApiFetch } from '../serverApiClient.desktop.js';
import { assertContributionOwner, contributionOwnerKey } from './prepared.js';
import { ContributionApiCore, type ContributionApiPorts } from './apiCore.js';

const desktopContributionApiPorts: ContributionApiPorts = {
  ownerKey: () => contributionOwnerKey(),
  assertOwner: owner => assertContributionOwner(owner),
  endpoint: () => getClientEndpoint('pluginApiBaseUrl'),
  authEndpoint: () => getClientEndpointForRealm(getActiveAuthRealm(), 'authApiBaseUrl'),
  accessToken: () => getAccessToken(),
  user: () => getAuthState().user,
  issuerFetch: (url, init) => net.fetch(url, init),
  serverFetch: (path, options) => serverApiFetch(path, options),
  isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
  appVersion: () => app.getVersion(),
};

export class ContributionApi extends ContributionApiCore {
  constructor(assertCaller?: () => Promise<void>, scope?: ContributionRequestScope) {
    super(desktopContributionApiPorts, assertCaller, scope);
  }
}
