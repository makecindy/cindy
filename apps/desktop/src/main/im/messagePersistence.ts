import { createId } from '@paralleldrive/cuid2';
import { createMessage, patchMessageAgentMeta, broadcastMessageAgentMetaUpdate } from '../localDb/ipc/messages';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop';
import { createImUserMessagePersistence } from './messagePersistenceCore.js';

export { buildPersistedUserContent } from './messagePersistenceCore.js';
export const persistUserMessage = createImUserMessagePersistence({
  createMessage: (...args) => createMessage(...args),
  patchMessageAgentMeta: (...args) => patchMessageAgentMeta(...args),
  broadcastMessageAgentMetaUpdate: (...args) => broadcastMessageAgentMetaUpdate(...args),
  enqueueDurableWrite: (_sessionId, ...args) => enqueueDurableWrite(...args),
});

/** A local notice is neither an external send nor an Agent completion. */
export async function persistChannelDeliveryFailure(sessionId: string, text: string): Promise<void> {
  await enqueueDurableWrite('im-delivery-unconfirmed', async () => {
    await createMessage(sessionId, { clientId: createId(), role: 'assistant', content: text,
      agentMeta: { imDelivery: { state: 'unconfirmed', channel: 'feishu' } } });
  });
}
