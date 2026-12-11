import { markLatestAgentHandoffConsumed } from '../localDb/ipc/messages.js';
import { createLogger } from '../logger.js';
import { createAgentHandoffPending } from './agentHandoffPending.js';

const log = createLogger('agent-handoff-pending');

export const agentHandoffPending = createAgentHandoffPending({
  markLatestAgentHandoffConsumed: (sessionId) => markLatestAgentHandoffConsumed(sessionId),
  log,
});
