import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { AgentInputSendOpts, AgentInputSendResult } from './agent-input-coordinator.js';
import { queuedSendClientIds, retainQueuedBatchCallbacks } from './queuedTurnBatch.js';
import { runAcceptedCallback, runAcceptedRollback, type AcceptedCallbackLogger } from './acceptedCallbackRunner.js';

export interface QueuedAcceptedCallbackContext {
  recovered?: boolean;
  permissionMode?: string;
  planMode?: boolean;
}

interface QueuedAcceptedCallback {
  accepted: (context?: QueuedAcceptedCallbackContext) => void | Promise<void>;
  rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>;
  commit?: () => void | Promise<void>;
  didRun: boolean;
}

export function createQueuedAcceptedCallbacks(log?: AcceptedCallbackLogger) {
  const callbacks = new Map<string, QueuedAcceptedCallback>();

  const registerOwned = (
    clientId: string,
    accepted: (context?: QueuedAcceptedCallbackContext) => void | Promise<void>,
    rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ): (() => void) => {
    const callback: QueuedAcceptedCallback = { accepted, rollback, commit, didRun: false };
    callbacks.set(clientId, callback);
    return () => {
      if (callbacks.get(clientId) === callback) callbacks.delete(clientId);
    };
  };

  const register = (
    clientId: string, accepted: (context?: QueuedAcceptedCallbackContext) => void | Promise<void>,
    rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ): void => { registerOwned(clientId, accepted, rollback, commit); };

  const rollback = async (
    sessionId: string,
    clientId: string | undefined,
    retain = false,
  ): Promise<void> => {
    if (!clientId) return;
    const callback = callbacks.get(clientId);
    if (!callback?.didRun) return;
    if (retain) callback.didRun = false;
    else callbacks.delete(clientId);
    await runAcceptedRollback(callback.rollback, sessionId, clientId, log);
  };

  const settle = async (
    sessionId: string,
    sendOpts: AgentInputSendOpts,
    result: AgentInputSendResult,
  ): Promise<void> => {
    const clientIds = queuedSendClientIds(sendOpts);
    for (const clientId of [...clientIds].reverse()) {
      const callback = callbacks.get(clientId);
      if (!callback) continue;
      if (result.kind === 'session-dispatch' && result.dispatched) {
        callbacks.delete(clientId);
        if (callback.didRun) await runAcceptedCallback(callback.commit, sessionId, clientId, log);
      } else if (callback.didRun) {
        if (retainQueuedBatchCallbacks(sendOpts)) callback.didRun = false;
        else callbacks.delete(clientId);
        const reason = result.kind === 'session-dispatch' && result.reason === 'cancelled-before-dispatch'
          ? result.reason : undefined;
        await runAcceptedRollback(() => callback.rollback?.(reason), sessionId, clientId, log);
      }
    }
  };

  const run = (
    sessionId: string,
    item: AgentInputQueuedMessage,
    recoverySourceClientId?: string,
  ): Promise<void> | undefined => {
    let recoveredFromClientId = false;
    if (!callbacks.has(item.clientId) && recoverySourceClientId) {
      const original = callbacks.get(recoverySourceClientId);
      if (original && !original.didRun) {
        callbacks.delete(recoverySourceClientId);
        callbacks.set(item.clientId, original);
        recoveredFromClientId = true;
      }
    }
    const callback = callbacks.get(item.clientId);
    if (!callback) return undefined;
    callback.didRun = true;
    const recovered = item.autoResume === true || recoveredFromClientId;
    const context: QueuedAcceptedCallbackContext = {
      ...(recovered ? { recovered: true } : {}),
      ...(item.createOpts?.permissionMode !== undefined ? { permissionMode: item.createOpts.permissionMode } : {}),
      ...(item.createOpts?.planMode !== undefined ? { planMode: item.createOpts.planMode } : {}),
    };
    return runAcceptedCallback(() => callback.accepted(context), sessionId, item.clientId, log);
  };

  const discard = (clientId: string): void => {
    callbacks.delete(clientId);
  };

  return { register, registerOwned, rollback, settle, run, discard, has: (id: string) => callbacks.has(id) };
}
