import { projectionContainsInput, type InputDeliveryReceipt } from '@cindy/device-link';
import type { AgentInputProjection } from '../../shared/agentInputQueue.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { isDbTransportOutcomeUnknown } from '../localDb/client/DbTransport.js';

const LOCAL_RECEIPT_DEADLINE_MS = 2_000;

interface LocalInputReceiptScope {
  clientId: string;
  isCurrent(): boolean;
  isKnown(): boolean;
  getProjection(): AgentInputProjection;
  readReceipts(): Promise<InputDeliveryReceipt[]>;
}

async function readReceiptsWithinDeadline(scope: LocalInputReceiptScope): Promise<InputDeliveryReceipt[]> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      scope.readReceipts(),
      new Promise<InputDeliveryReceipt[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), LOCAL_RECEIPT_DEADLINE_MS);
      }),
    ]);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

export function withLocalInputEnqueueReceipt<Args extends unknown[]>(
  enqueue: (attempt: { scope?: LocalInputReceiptScope; enqueueStarted: boolean }, ...args: Args) => Promise<AgentInputProjection>,
): (...args: Args) => Promise<AgentInputProjection> {
  return async (...args) => {
    const attempt: { scope?: LocalInputReceiptScope; enqueueStarted: boolean } = { enqueueStarted: false };
    try {
      return await enqueue(attempt, ...args);
    } catch (error) {
      const scope = attempt.scope;
      if (!scope || !isDbTransportOutcomeUnknown(error)) throw error;
      const { clientId } = scope;
      const unconfirmed = createIpcError('INTERNAL', 'LOCAL_INPUT_DELIVERY_UNCONFIRMED');
      if (!scope.isCurrent()) throw unconfirmed;
      const findLiveInput = (projection: AgentInputProjection) =>
        !projection.withdrawnQueueClientIds?.includes(clientId) && projectionContainsInput(projection, clientId);
      const projection = scope.getProjection();
      if (findLiveInput(projection)) return projection;
      const receipts = await readReceiptsWithinDeadline(scope);
      if (!scope.isCurrent()) throw unconfirmed;
      const latest = scope.getProjection();
      const receipt = receipts.find(row => row.clientId === clientId);
      if (latest.withdrawnQueueClientIds?.includes(clientId) || receipt?.state === 'removed') throw unconfirmed;
      if (findLiveInput(latest) || receipt?.state === 'accepted' || receipt?.state === 'pending') return latest;
      if (receipt?.state === 'unknown' && !attempt.enqueueStarted && !scope.isKnown()) {
        throw createIpcError('INTERNAL', 'LOCAL_INPUT_NOT_QUEUED');
      }
      throw unconfirmed;
    }
  };
}
