import { getRemoteFileBrowser } from '../file-browser/remote-deps.js';
import { ensureRemoteHostReady, getRemoteSshPool } from '../remote-ssh/index.js';
import { defaultScopeResolverDeps } from './scopeResolver.js';
import {
  type RemoteFileBrowser,
  type SshReviewBackendDeps,
  withSessionReviewExecution as withSessionReviewExecutionWith,
} from './sshReviewBackendCore.js';

export {
  __sshReviewBackendTesting,
  assertReadOnlyRemoteGitArgs,
  buildRemoteGitCommand,
  createSshPreviewReaderDeps,
  type SshPreviewReaderDeps,
  type SshReviewBackendDeps,
  type SshReviewHost,
} from './sshReviewBackendCore.js';

function defaultDeps(): SshReviewBackendDeps {
  return {
    getSessionRow: defaultScopeResolverDeps().getSessionRow,
    ensureHostReady: ensureRemoteHostReady,
    getHost: (hostId) => {
      const host = getRemoteSshPool().get(hostId);
      if (!host) throw new Error('SSH review host is not available');
      return host;
    },
    getFileBrowser: () => getRemoteFileBrowser() as RemoteFileBrowser,
  };
}

export function withSessionReviewExecution<T>(
  sessionId: string,
  task: () => Promise<T>,
  deps: SshReviewBackendDeps = defaultDeps(),
): Promise<T> {
  return withSessionReviewExecutionWith(sessionId, task, deps);
}
