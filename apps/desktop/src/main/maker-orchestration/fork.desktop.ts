import { remoteBackgroundInvoke } from '../device-link/index.js';
import { getMaker } from '../maker-host/index.js';
import { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import {
  authorizeSharedTaskExecutor, authorizeSharedTaskHistory, releaseSharedTaskAuthorization,
} from '../remote-agent/controller/providerShareTaskLocation.js';
import { createForkOrchestration } from './fork.js';

export { listSideChats } from './side-chat-list.js';

export const { prepareSessionForkAtMessage, createSideChat, forkSessionAtMessage, forkSessionStripEncrypted } = createForkOrchestration({
  getMaker: () => getMaker(),
  resolveHandoffWindow: (sessionId, route) => resolveDesktopHandoffWindow(sessionId, route),
  sharedTask: {
    authorizeHistory: (...args) => authorizeSharedTaskHistory(...args),
    authorizeExecutor: (...args) => authorizeSharedTaskExecutor(...args),
    release: (...args) => releaseSharedTaskAuthorization(...args),
    invoke: (...args) => remoteBackgroundInvoke(...args),
  },
});
