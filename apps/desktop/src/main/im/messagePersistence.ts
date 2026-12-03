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
