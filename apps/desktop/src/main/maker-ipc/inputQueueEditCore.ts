import { readQueueHoldReleaseTarget, readQueueMoveAnchor, type QueueMoveAnchor } from '@cindy/maker-shared/queue';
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

export function requireQueueHoldReleaseClientId(opts: unknown): string | undefined {
  const target = readQueueHoldReleaseTarget(opts);
  if (target === 'invalid') throwIpcError('INVALID_PARAMS', 'releaseClientId must be a single clientId');
  return target?.releaseClientId;
}

export function readQueueMove(session: unknown, client: unknown, targetIndex: unknown) {
  const index = requireQueueMoveIndex(targetIndex);
  if (typeof session !== 'string' || !session.length) throwIpcError('INVALID_PARAMS', 'sessionId required');
  if (typeof client !== 'string' || !client.length) throwIpcError('INVALID_PARAMS', 'clientId required');
  return { sessionId: session, clientId: client, index };
}

export function readQueueMerge(session: unknown, ids: unknown) {
  if (typeof session !== 'string' || !session.length) throwIpcError('INVALID_PARAMS', 'sessionId required');
  if (!Array.isArray(ids) || ids.length < 2) throwIpcError('INVALID_PARAMS', 'Expected adjacent queue items');
  const seen = new Set<string>();
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    if (!Object.hasOwn(ids, index) || typeof id !== 'string' || !id || seen.has(id)) throwIpcError('INVALID_PARAMS', 'Expected distinct client IDs');
    seen.add(id);
  }
  return { sessionId: session, clientIds: [...seen] };
}
