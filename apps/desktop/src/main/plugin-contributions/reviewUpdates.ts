import crypto from 'node:crypto';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { app } from 'electron';
import { PluginAuthorApi } from '../plugin-author/api.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { ServerApiError, serverApiFetch } from '../serverApiClient.desktop.js';
import { createPluginAuthorApi, pluginAuthorOrganizationScope } from '../plugin-author/host.js';
import { ContributionApi } from './api.js';
import { assertContributionOwner, contributionAccountKey, contributionOwnerKey } from './prepared.js';
import { createReviewReadStateCore } from './reviewReadStateCore.js';

export const { reviewUpdates, organizationReviewUpdates, markReviewRead } = createReviewReadStateCore({
  publicApi: scope => new ContributionApi(undefined, scope),
  teamApi: scope => scope ? new PluginAuthorApi({
    fetch: (route, options) => serverApiFetch(route, {
      ...options, skipAutoRefresh: true, skipSessionInvalidation: true, redirect: 'error',
      beforeHop(base) { scope.assertCurrent(); options?.beforeHop?.(base); },
    }),
    clientVersion: () => app.getVersion(),
    pluginBaseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
    authBaseUrl: () => getClientEndpoint('authApiBaseUrl'),
    ownerKey: () => pluginAuthorOrganizationScope()?.lease ?? null,
  }) : createPluginAuthorApi(),
  ownerKey: contributionOwnerKey,
  assertOwner: assertContributionOwner,
  organizationScope: pluginAuthorOrganizationScope,
  passive: isPassiveSharedUserDataInstance,
  serverStatus: error => error instanceof ServerApiError ? error.statusCode : undefined,
  file() {
    const account = crypto.createHash('sha256').update(contributionAccountKey()).digest('hex');
    return ownerScopedUserDataPath('plugin-contributions', `review-read-${account}.v1.json`);
  },
});
