import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  readBotDirectMessageThread, requireBotDirectMessageThreadArgs,
} from '../../../desktop/src/main/maker-ipc/botDirectMessageThreadRead.js';
import { ownerClient } from '../ipc-bindings/session-reads.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const THREAD_GET = 'maker:bot-direct-message-thread:get';

export const botDirectMessagesAssembly = {
  family: 'bot-direct-messages',
  replyChannels: [THREAD_GET],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: {
    [THREAD_GET]: {
      'result|0': { ok: 'required', thread: 'required' },
      'result|1': { ok: 'required', errorCode: 'required', message: 'required' },
    },
  },
  bind: () => ({
    [THREAD_GET]: ([threadId, viewerBotId], request) => {
      const [thread, viewer] = requireBotDirectMessageThreadArgs(threadId, viewerBotId);
      return readBotDirectMessageThread(ownerClient(request).drizzle, thread, viewer, Date.now());
    },
  }),
} satisfies HostFamilyAssembly;
