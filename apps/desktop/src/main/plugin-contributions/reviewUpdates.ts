import crypto from 'node:crypto';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { createPluginAuthorApi, pluginAuthorOrganizationScope } from '../plugin-author/host.js';
import { ContributionApi } from './api.js';
import { assertContributionOwner, contributionAccountKey, contributionOwnerKey } from './prepared.js';
import { createReviewReadStateCore } from './reviewReadStateCore.js';

export const { reviewUpdates, organizationReviewUpdates, markReviewRead } = createReviewReadStateCore({
  publicApi: () => new ContributionApi(),
  teamApi: createPluginAuthorApi,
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
