import type { ScheduleRunPhase } from '../types.js';

export const LEGAL_PHASE_TRANSITIONS: Readonly<
  Record<ScheduleRunPhase, readonly ScheduleRunPhase[]>
> = Object.freeze({
  claiming: ['persisting'],
  loading: ['persisting'],
  persisting: ['precheck', 'running', 'finalizing'],
  precheck: ['running', 'cancelling', 'finalizing'],
  running: ['queued', 'finalizing'],
  queued: ['running', 'cancelling', 'finalizing'],
  cancelling: ['finalizing'],
  finalizing: [],
});

export function isLegalPhaseTransition(from: ScheduleRunPhase, to: ScheduleRunPhase): boolean {
  if (from === to) return true;
  return (LEGAL_PHASE_TRANSITIONS[from] ?? []).includes(to);
}
