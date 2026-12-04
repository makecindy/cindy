import { observeCollectionLazy } from './collection-context';

/** Actual coordinator mutations, independent of opt-in OTel. No content or retained queue map. */
export function observeInputQueueTiming(
  ownerSessionId: string,
  clientId: string,
  phase: 'enqueued' | 'dequeued',
): void {
  observeCollectionLazy('input.queue', 'D12', () => ({
    attributes: { ownerSessionId, clientId, phase, boundary: 'coordinator-queue-mutation' },
  }));
}
