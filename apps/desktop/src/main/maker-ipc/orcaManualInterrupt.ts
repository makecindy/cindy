export type OrcaManualInterruptReason = 'input_stop' | 'abort_session' | 'lead_interrupt';

export interface OrcaManualInterruptMark {
  markedAt: number;
  reason: OrcaManualInterruptReason;
}

export const ORCA_MANUAL_INTERRUPT_TTL_MS = 10 * 60 * 1000;

const manualInterrupts = new Map<string, OrcaManualInterruptMark>();
const knownOrcaWorkerSessionIds = new Set<string>();

export function markManualInterrupt(
  sessionId: string,
  reason: OrcaManualInterruptReason,
  now = Date.now(),
): void {
  clearExpiredManualInterrupts(now);
  if (manualInterrupts.get(sessionId)?.reason === 'lead_interrupt' && reason !== 'lead_interrupt') {
    return;
  }
  manualInterrupts.set(sessionId, { markedAt: now, reason });
}

export function getManualInterrupt(
  sessionId: string,
  now = Date.now(),
): OrcaManualInterruptMark | null {
  clearExpiredManualInterrupts(now);
  return manualInterrupts.get(sessionId) ?? null;
}

export function clearManualInterrupt(sessionId: string): void {
  manualInterrupts.delete(sessionId);
}

export function restoreManualInterrupt(
  sessionId: string,
  mark: OrcaManualInterruptMark,
): void {
  manualInterrupts.set(sessionId, mark);
}

export function clearExpiredManualInterrupts(now = Date.now()): number {
  let cleared = 0;
  for (const [sessionId, mark] of manualInterrupts) {
    if (now - mark.markedAt <= ORCA_MANUAL_INTERRUPT_TTL_MS) continue;
    manualInterrupts.delete(sessionId);
    cleared += 1;
  }
  return cleared;
}

export function markKnownOrcaWorkerSession(sessionId: string): void {
  knownOrcaWorkerSessionIds.add(sessionId);
}

export function forgetKnownOrcaWorkerSession(sessionId: string): void {
  knownOrcaWorkerSessionIds.delete(sessionId);
  clearManualInterrupt(sessionId);
}

export function isKnownOrcaWorkerSession(sessionId: string): boolean {
  return knownOrcaWorkerSessionIds.has(sessionId);
}

export function clearOrcaManualInterruptTestingState(): void {
  manualInterrupts.clear();
  knownOrcaWorkerSessionIds.clear();
}
