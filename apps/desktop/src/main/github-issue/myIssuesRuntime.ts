import type { MyIssuesSnapshot } from '../../shared/myIssues.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService';
import { getSharedGhCliTokenSource } from '../git-context/ghCliTokenSource.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { serverApiFetch } from '../serverApiClient.desktop';
import { ghostSecretSaved } from '../secrets/providerSecretStore';
import { getSharedGithubUserSubmitterDeps } from './cindyGithubGhostDeps.js';
import { MyIssuesService } from './myIssuesService.js';
import { createMyIssuesRuntimeDeps } from './myIssuesRuntimeCore.js';
import { listSubmittedIssues } from './submittedIssueLedger.js';
import { readMyIssuesSnapshot, writeMyIssuesSnapshot } from './myIssuesSnapshotStore.js';

let serviceInstance: MyIssuesService | null = null;

export function getMyIssuesService(): MyIssuesService {
  if (!serviceInstance) {
    serviceInstance = new MyIssuesService({
      ...createMyIssuesRuntimeDeps({
        canUseAccountServices: () => getAppCapabilities().canUseCindyAccountServices,
        platformBaseUrl: () => getClientEndpoint('githubApiBaseUrl'),
        requestPlatform: (path, init) => serverApiFetch<unknown>(path, init),
        ghostDeps: getSharedGithubUserSubmitterDeps,
        ghostSecretSaved,
        readGhCliToken: () => getSharedGhCliTokenSource().readToken(),
        fetch: outboundFetch,
        readLedger: listSubmittedIssues,
      }),
      writeSnapshot: writeMyIssuesSnapshot,
      readScope: activeOwnerScopeKey,
    });
  }
  return serviceInstance;
}

export function getMyIssuesSnapshot(): MyIssuesSnapshot | null {
  return readMyIssuesSnapshot();
}

export function invalidateMyIssuesCache(): void {
  serviceInstance?.invalidate();
}
