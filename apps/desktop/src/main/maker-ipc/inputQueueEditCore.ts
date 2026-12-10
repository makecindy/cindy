import { readQueueMoveAnchor, type QueueMoveAnchor } from '@cindy/maker-shared/queue';
import { throwIpcError } from '../utils/ipcValidate.js';

export function requireQueueMoveIndex(index: unknown): number {
  if (typeof index !== 'number' || !Number.isFinite(index)) throwIpcError('INVALID_PARAMS', 'targetIndex required');
  return index;
}

export function requireQueueMoveAnchor(opts: unknown): QueueMoveAnchor | undefined {
  const anchor = readQueueMoveAnchor(opts);
  if (anchor === 'invalid') throwIpcError('INVALID_PARAMS', 'beforeClientId or afterClientId must be a single clientId');
  return anchor;
}

export function readQueueMove(session: unknown, client: unknown, targetIndex: unknown, opts?: unknown) {
  const index = requireQueueMoveIndex(targetIndex);
  const anchor = requireQueueMoveAnchor(opts);
  if (typeof session !== 'string' || !session.length) throwIpcError('INVALID_PARAMS', 'sessionId required');
  if (typeof client !== 'string' || !client.length) throwIpcError('INVALID_PARAMS', 'clientId required');
  return { sessionId: session, clientId: client, index, anchor };
}
