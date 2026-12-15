import { app } from 'electron';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { getAuthState, getActiveAuthRealm } from '../authManager.js';
import { getGhostManager } from '../cindy-brain/index.js';
import { onQuit } from '../lifecycle.js';
import { createPreparedContributionStore } from './preparedCore.js';

export type { PreparedEntry } from './preparedCore.js';

export const {
  contributionAccountKey,
  contributionOwnerKey,
  assertContributionOwner,
  readContributionInstallation,
  prepareInstalledContribution,
  getPreparedContribution,
  assertPreparedInstallation,
  assertPreparedContent,
  releasePreparedContribution,
  releaseAllPreparedContributions,
} = createPreparedContributionStore({
  authState: () => getAuthState(),
  authRealm: () => getActiveAuthRealm(),
  session: () => getActiveAppSession(),
  boundaryPending: () => isAppSessionBoundaryPending(),
  ownerScopeKey: () => activeOwnerScopeKey(),
  ledgerPath: () => ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
  manager: () => getGhostManager(),
  tempDir: () => app.getPath('temp'),
});

onQuit('plugin-contribution-previews', releaseAllPreparedContributions, 'async');
