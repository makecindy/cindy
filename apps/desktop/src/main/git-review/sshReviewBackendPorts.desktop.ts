/**
 * Desktop assembly for SSH workspace review ports (`sshReviewBackendPorts.ts`).
 *
 * Each port forwards at call time (architecture-invariants §5) so Desktop tests
 * mocking `remote-ssh` or `file-browser/remote-deps` remain effective.
 */

import { getRemoteFileBrowser } from '../file-browser/remote-deps.js';
import { ensureRemoteHostReady, getRemoteSshPool } from '../remote-ssh/index.js';
import {
  configureSshReviewPlatformPorts,
  type RemoteFileBrowser,
} from './sshReviewBackendPorts.js';

configureSshReviewPlatformPorts({
  ensureHostReady: (...args) => ensureRemoteHostReady(...args),
  getHost: (hostId) => {
    const host = getRemoteSshPool().get(hostId);
    if (!host) throw new Error('SSH review host is not available');
    return host;
  },
  getFileBrowser: () => getRemoteFileBrowser() as RemoteFileBrowser,
});
