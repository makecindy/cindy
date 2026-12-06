import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import type { AgentInputSendOpts, AgentInputSendResult } from './agent-input-coordinator.js';
import { queuedSendClientIds, retainQueuedBatchCallbacks } from './queuedTurnBatch.js';
import { runAcceptedCallback, runAcceptedRollback, type AcceptedCallbackLogger } from './acceptedCallbackRunner.js';

/** queued 消息的 accepted 副作用状态，用于派发失败时只回滚已经执行过的副作用。 */
interface QueuedAcceptedCallback {
  accepted: () => void | Promise<void>;
  rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>;
  commit?: () => void | Promise<void>;
  didRun: boolean;
}

/** One callback lifecycle for scheduled and inter-agent queued delivery. */
export function createQueuedAcceptedCallbacks(log?: AcceptedCallbackLogger) {
  const callbacks = new Map<string, QueuedAcceptedCallback>();

  const registerOwned = (
    clientId: string,
    accepted: () => void | Promise<void>,
    rollback?: (reason?: 'cancelled-before-dispatch') => void | Promise<void>,
    commit?: () => void | Promise<void>,
  ): (() => void) => {
    const callback: QueuedAcceptedCallback = { accepted, rollback, commit, didRun: false };
    callbacks.set(clientId, callback);
    // Admission owns only this registration; a later replacement has its own lifecycle.
    return () => {
      if (callbacks.get(clientId) === callback) callbacks.delete(clientId);
    };
  };

  /** Preserve the existing void registration API for other queue callers. */
  const register = (
    clientId: string, accepted: () => void | Promise<void>,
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
    // Provisional side effects nest in dispatch order. Unwind in reverse so
    // failure restores the pre-batch state rather than an intermediate member.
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
    // The scheduler bridge verifies the session/run owner before transferring
    // an unaccepted callback to its coordinator-owned automatic replacement.
    if (!callbacks.has(item.clientId) && recoverySourceClientId) {
      const original = callbacks.get(recoverySourceClientId);
      if (original && !original.didRun) {
        callbacks.delete(recoverySourceClientId);
        callbacks.set(item.clientId, original);
      }
    }
    const callback = callbacks.get(item.clientId);
    if (!callback) return undefined;
    callback.didRun = true;
    return runAcceptedCallback(callback.accepted, sessionId, item.clientId, log);
  };

  const discard = (clientId: string): void => {
    callbacks.delete(clientId);
  };

  return { register, registerOwned, rollback, settle, run, discard, has: (id: string) => callbacks.has(id) };
}
