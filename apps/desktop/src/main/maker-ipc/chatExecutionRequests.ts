import { randomUUID } from 'node:crypto';

export function chatExecutionClaimBody(executorId: string, directRoomClaim: boolean, executionId?: string) {
  return { operationId: randomUUID(), executorId, accessPolicyVersion: 1, planVersion: 1,
    ...(directRoomClaim ? { directRoomVersion: 1 } : {}), ...(executionId ? { executionId } : {}) };
}

export function chatExecutionUpdateBody(execution: { id: string; epoch: number }, executorId: string, action: string,
  extra: Record<string, unknown> = {}) {
  // A heartbeat renews the current lease; a terminal update retains its stable operation ID.
  return { operationId: action === 'heartbeat' ? randomUUID() : `chat:${execution.id}:${execution.epoch}:${action}`,
    executorId, epoch: execution.epoch, action, ...extra };
}
