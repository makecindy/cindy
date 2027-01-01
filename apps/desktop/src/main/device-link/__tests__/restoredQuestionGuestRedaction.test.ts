import { expect, it } from 'vitest';
import { redactInputProjectionForSharedGuest } from '../sharedTaskMessageOrigin.js';

it('keeps the restored question ids and batch away from shared-task guests', () => {
  const owner = { sessionId: 's1', pendingQueue: [], restoredQuestionClientIds: ['card-1'], restoredQuestionBatch: 'batch-1' };
  expect(redactInputProjectionForSharedGuest(owner)).toEqual({ sessionId: 's1', pendingQueue: [] });
  const plain = { sessionId: 's1', pendingQueue: [] };
  expect(redactInputProjectionForSharedGuest(plain)).toBe(plain);
});
