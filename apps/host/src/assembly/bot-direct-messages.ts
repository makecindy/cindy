import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { BotDirectMessageItem, BotDirectMessageThreadView } from '@cindy/maker-shared/botDirectMessage';
import {
  readBotDirectMessageThread, requireBotDirectMessageThreadArgs,
} from '../../../desktop/src/main/maker-ipc/botDirectMessageThreadRead.js';
import { ownerClient } from '../ipc-bindings/session-reads.js';
import type { ResultFields } from '../ipc-bindings/index.js';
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
      'result|0.thread': { id: 'required', botAId: 'required', botAName: 'required', botBId: 'required', botBName: 'required',
        status: 'required', closeReason: 'required', messageCount: 'required', maxMessages: 'required', createdAt: 'required',
        updatedAt: 'required', closedAt: 'required', messages: 'required' } satisfies ResultFields<BotDirectMessageThreadView>,
      'result|0.thread.messages[]': { id: 'required', sequence: 'required', senderBotId: 'required', senderBotName: 'required',
        recipientBotId: 'required', recipientBotName: 'required', content: 'required', createdAt: 'required' } satisfies ResultFields<BotDirectMessageItem>,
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
