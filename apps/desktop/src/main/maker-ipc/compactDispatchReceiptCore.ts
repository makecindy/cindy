import type { AgentInputSendResult } from './agent-input-coordinator.js';

export function compactDispatchReceipt(result: AgentInputSendResult) {
  if (result.kind === 'session-dispatch' && result.dispatched) return { state: 'dispatched' } as const;
  if (result.kind === 'host-send' && result.code === 'COMPACT_NOOP') {
    return { state: 'noop', message: result.message } as const;
  }
  if (result.kind === 'host-send' && result.code === 'SESSION_RUNNING') {
    return { state: 'waiting', message: `${result.code}: ${result.message}` } as const;
  }
  const reason = result.kind === 'host-send' ? result.code : result.reason;
  return { state: 'refused', message: `${reason}: ${result.message}`, failure: result } as const;
}

export function isSessionRunningError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'SESSION_RUNNING') return true;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.startsWith('SESSION_RUNNING:') || message.startsWith('[SESSION_RUNNING]'))
  );
}

export function compactDispatchException(error: unknown, message: string, sendStarted: boolean) {
  if (isSessionRunningError(error)) return { state: 'waiting', message } as const;
  return { state: sendStarted ? 'unknown' : 'refused', message } as const;
}
