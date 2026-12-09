import { throwIpcError } from '../utils/ipcValidate.js';

export function requireQueueMoveIndex(index: unknown): number {
  if (typeof index !== 'number' || !Number.isFinite(index)) throwIpcError('INVALID_PARAMS', 'targetIndex required');
  return index;
}

export function readQueueMove(session: unknown, client: unknown, targetIndex: unknown) {
  const index = requireQueueMoveIndex(targetIndex);
  if (typeof session !== 'string' || !session.length) throwIpcError('INVALID_PARAMS', 'sessionId required');
  if (typeof client !== 'string' || !client.length) throwIpcError('INVALID_PARAMS', 'clientId required');
  return { sessionId: session, clientId: client, index };
}
