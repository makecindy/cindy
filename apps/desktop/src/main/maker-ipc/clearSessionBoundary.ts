import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';

const sessionWrites = new Map<string, number | 'handover'>();

function sessionWriteKey(sessionId: string) {
  return `${getCurrentDbClientSnapshot()?.clientEpoch}:${sessionId}`;
}

export function isSessionClearInProgress(sessionId: string): boolean {
  return typeof sessionWrites.get(sessionWriteKey(sessionId)) === 'number';
}

export function tryBeginSessionWrite(sessionId: string, operation: 'clear' | 'handover') {
  const key = sessionWriteKey(sessionId);
  const current = sessionWrites.get(key);
  if (current === 'handover' || (operation === 'handover' && current !== undefined)) return null;
  sessionWrites.set(key, operation === 'handover' ? operation : (current ?? 0) + 1);
  return () => {
    const remaining = sessionWrites.get(key);
    if (typeof remaining === 'number' && remaining > 1) sessionWrites.set(key, remaining - 1);
    else sessionWrites.delete(key);
  };
}

export function resolveClearSessionBoundary(params: {
  clearedAt?: string;
  isRemoteInvoke: boolean;
  nowMs?: number;
}): string | number {
  const nowMs = params.nowMs ?? Date.now();
  if (params.isRemoteInvoke) {
    return nowMs;
  }
  return params.clearedAt ?? nowMs;
}
