import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { app } from 'electron';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { ServerApiError, serverApiFetch } from '../serverApiClient.desktop.js';
import { createPluginAuthorApi, pluginAuthorOrganizationScope } from '../plugin-author/host.js';
import { ContributionApi } from './api.js';
import { assertContributionOwner, contributionAccountKey, contributionOwnerKey } from './prepared.js';
import { createContributionReviewUpdates } from './reviewUpdatesCore.js';

export const { reviewUpdates, organizationReviewUpdates, markReviewRead } = createContributionReviewUpdates({
  publicApi: scope => new ContributionApi(undefined, scope),
  authorFetch: (route, options) => serverApiFetch(route, options),
  defaultTeamApi: () => createPluginAuthorApi(),
  clientVersion: () => app.getVersion(),
  pluginBaseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
  authBaseUrl: () => getClientEndpoint('authApiBaseUrl'),
  organizationScope: () => pluginAuthorOrganizationScope(),
  ownerKey: () => contributionOwnerKey(),
  assertOwner: owner => assertContributionOwner(owner),
  accountKey: () => contributionAccountKey(),
  passive: () => isPassiveSharedUserDataInstance(),
  isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
  reviewReadFile: name => ownerScopedUserDataPath('plugin-contributions', name),
});
