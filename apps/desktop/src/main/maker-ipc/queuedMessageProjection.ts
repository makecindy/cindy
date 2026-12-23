import type { AgentSendToSessionHint, AgentSessionReadHint } from '@cindy/maker-shared/agent-input-projection';
import type { AgentInputMakerMessage } from '../../shared/agentInputQueue.js';

export const QUEUED_MESSAGE_PROJECTION = Symbol('queued-message-projection');
export type QueuedMessageProjection = (hints: {
  sendToSession?: AgentSendToSessionHint;
  sessionRead?: AgentSessionReadHint;
}) => { message: AgentInputMakerMessage; agentFacingWireContent: AgentInputMakerMessage };
