import { createSetSessionHidden } from './sessionHiddenCore.js';
import { notifyAgentIslandSessionPatch } from '../agentIslandSessionPatch.js';
import { broadcastSessionPatched } from './sessions.js';
import { emitSessionCreated } from './sessionCreatedBroadcast.js';

export const setSessionHidden = createSetSessionHidden((sessionId, hidden, time, status) => {
  if (hidden) {
    broadcastSessionPatched(sessionId, { hiddenAt: time });
    notifyAgentIslandSessionPatch(sessionId, { hiddenAt: time });
  } else {
    broadcastSessionPatched(sessionId, { hiddenAt: null, updatedAt: time });
    if (status !== 'active') emitSessionCreated(sessionId, { includeArchived: true });
    else emitSessionCreated(sessionId);
  }
});
