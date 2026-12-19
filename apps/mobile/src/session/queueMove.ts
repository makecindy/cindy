import { isQueueMoveAnchorStaleError, queueMoveAnchor } from '@cindy/maker-shared/queue';
import type { QueueMoveAnchor } from '@cindy/maker-shared/queue';
import type { InputProjection } from '@/session/types';

export interface QueueMoveInput {
  move(sessionId: string, clientId: string, targetIndex: number, anchor?: QueueMoveAnchor): Promise<InputProjection>;
  getProjection(sessionId: string): Promise<InputProjection>;
}

export function moveQueuedInput(
  input: QueueMoveInput,
  sessionId: string,
  clientId: string,
  move: {
    rawTargetIndex: number;
    visibleQueue: readonly { clientId: string }[];
    visibleTargetIndex: number;
  },
): Promise<InputProjection> {
  const anchor = queueMoveAnchor(move.visibleQueue, clientId, move.visibleTargetIndex);
  return input.move(sessionId, clientId, move.rawTargetIndex, anchor).catch((err: unknown) => {
    if (!isQueueMoveAnchorStaleError(err)) throw err;
    return input.getProjection(sessionId);
  });
}
