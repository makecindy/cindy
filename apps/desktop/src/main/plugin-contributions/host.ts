import crypto from 'node:crypto';
import path from 'node:path';
import { app, net } from 'electron';
import * as auth from '../authManager.js';
import { getResolvedMainLocale } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance, onAuthStateChange } from '../authManager.js';
import { getGhostManager } from '../cindy-brain/index.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { onQuit } from '../lifecycle.js';
import { putLocalFile } from '../plugin-publisher/putObject.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { ContributionApi } from './api.js';
import { createContributionsRuntime } from './contributionsRuntimeCore.js';
import { createContributionHandoffClient } from './contributionHandoffClientCore.js';
import { contributionAccountDigest, contributionProfileDigest } from './contributionHandoffProofCore.js';
import { createContributionWriterHandoff } from './contributionWriterHandoffCore.js';
import { createContributionHostExit } from './contributionHostExitCore.js';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import {
  isProcessAliveStrict,
  isProfileLockFreeSync,
  physicalDirectoryScope,
  readEndpointFileSafe,
} from '../hostAttachConsistencyCore.js';
import {
  assertContributionOwner,
  assertPreparedInstallation,
  assertPreparedContent,
  contributionAccountKey,
  getPreparedContribution,
  prepareInstalledContribution,
  releasePreparedContribution,
  readContributionInstallation,
} from './prepared.js';

const writerHandoff = createContributionWriterHandoff({
  markerFile: () => path.join(app.getPath('userData'), 'plugin-contributions', 'writer-handoff.v1.json'),
  journalFile: () => runtime.journalFile(),
  now: () => Date.now(),
  randomId: () => crypto.randomUUID(),
  host: createContributionHostExit({
    profile: () => resolveAttachedServiceProfile(app.getPath('userData')),
    scope: physicalDirectoryScope,
    endpoint: readEndpointFileSafe,
    pidAlive: isProcessAliveStrict,
    lockFree: isProfileLockFreeSync,
  }),
});

const runtime = createContributionsRuntime({
  api: (assertCaller, scope) => new ContributionApi(assertCaller, scope),
  prepared: {
    assertContributionOwner: owner => assertContributionOwner(owner),
    assertPreparedInstallation: entry => assertPreparedInstallation(entry),
    assertPreparedContent: entry => assertPreparedContent(entry),
    contributionAccountKey: () => contributionAccountKey(),
    getPreparedContribution: id => getPreparedContribution(id),
    prepareInstalledContribution: (id, source, expected, assertCurrent) => prepareInstalledContribution(id, source, expected, assertCurrent),
    releasePreparedContribution: id => releasePreparedContribution(id),
    readContributionInstallation: (id, expected) => readContributionInstallation(id, expected),
  },
  manager: () => getGhostManager(),
  contributionPath: name => ownerScopedUserDataPath('plugin-contributions', name),
  ledgerPath: () => ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
  passive: () => isPassiveSharedUserDataInstance(),
  endpoint: () => getClientEndpoint('pluginApiBaseUrl'),
  development: () => !app.isPackaged,
  writers: writerHandoff,
  putLocalFile: (handle, options) => putLocalFile(handle, options),
  isServerApiError: (error): error is ServerApiError => error instanceof ServerApiError,
  clientVersion: () => app.getVersion(),
  uploadLog: createLogger('plugin-contributions:upload'),
  queryTransport: { auth, locale: getResolvedMainLocale, log: createLogger('plugin-contributions') },
  outboundFetch: (url, init) => net.fetch(url instanceof URL ? url.href : url, init),
  watch({ authChanged, quit }) {
    onAuthStateChange(authChanged);
    onQuit('plugin-contributions', quit, 'sync');
  },
});

export const {
  mapContributionError,
  prepareContribution,
  submitContribution,
  contributionTransferStatus,
  cancelContribution,
  listMyPlugins,
  myPluginDetail,
  setPluginAnonymity,
  myPluginSubmission,
  myPluginReleases,
  readReviews,
  markReviewRead,
  replyToReview,
  delistPlugin,
  cancelPluginReview,
  myPluginReviewTarget,
} = runtime;

export const contributionWriterHandoff = writerHandoff;
export const contributionHandoffClient = createContributionHandoffClient({
  writers: writerHandoff,
  account: () => ({
    accountDigest: contributionAccountDigest(contributionAccountKey()),
    profile: contributionProfileDigest(ownerScopedUserDataPath()),
  }),
});

export function discardContribution(preparedId: string): Promise<void> {
  return runtime.discardContribution(preparedId);
}
