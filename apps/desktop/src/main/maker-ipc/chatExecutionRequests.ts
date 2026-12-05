import { randomUUID } from 'node:crypto';
import { chatExecutionOperationId, type ChatExecutionRef } from './chatExecutionLifecycle.js';

export function chatExecutionClaimBody(executorId: string, directRoomClaim: boolean, executionId?: string) {
  return { operationId: randomUUID(), executorId, accessPolicyVersion: 1, planVersion: 1,
    ...(directRoomClaim ? { directRoomVersion: 1 } : {}), ...(executionId ? { executionId } : {}) };
}

export function chatExecutionUpdateBody(execution: ChatExecutionRef, executorId: string, action: string,
  extra: Record<string, unknown> = {}) {
  // A heartbeat renews the current lease; a terminal update retains its stable operation ID.
  return { operationId: action === 'heartbeat' ? randomUUID() : chatExecutionOperationId(execution, action),
    executorId, epoch: execution.epoch, action, ...extra };
}

export const ordinaryExecution = (execution: { trigger?: unknown; trigger_type?: string | null }) => execution.trigger === undefined && execution.trigger_type == null;
