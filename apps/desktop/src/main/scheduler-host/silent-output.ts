import type { AgentEvent, SendOrigin } from '@cindy/maker-core';
import type { Schedule } from '@cindy/maker-scheduler';

let silencedRunProbe: ((runId: string) => boolean) | null = null;
let appCompletionSilencedRunProbe: ((runId: string) => boolean) | null = null;

export function setSilencedRunProbe(probe: ((runId: string) => boolean) | null): void {
  silencedRunProbe = probe;
}

export function setAppCompletionSilencedRunProbe(probe: ((runId: string) => boolean) | null): void {
  appCompletionSilencedRunProbe = probe;
}
export function isSilencedSchedulerTurn(origin: SendOrigin | undefined): boolean {
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.runId === 'string' &&
    silencedRunProbe?.(origin.runId) === true
  );
}

export function isAppCompletionSilencedSchedulerTurn(origin: SendOrigin | undefined): boolean {
  if (isSilencedSchedulerTurn(origin)) return true;
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.runId === 'string' &&
    appCompletionSilencedRunProbe?.(origin.runId) === true
  );
}
export function hidesScheduledTranscript(
  schedule: Pick<Schedule, 'source' | 'silentWhenIdle'> & Partial<Pick<Schedule, 'id'>>,
): boolean {
  return schedule.source === 'bot' && schedule.silentWhenIdle === true && !schedule.id?.startsWith('routine-');
}

const quietRuns = new Map<string, string>();
const visibleRuns = new Set<string>();

export function beginQuietScheduledOutput(scheduleId: string, runId: string): () => void {
  quietRuns.set(runId, scheduleId);
  return () => {
    if (quietRuns.get(runId) === scheduleId) quietRuns.delete(runId);
    visibleRuns.delete(runId);
  };
}

export function revealScheduledOutput(origin: SendOrigin | undefined): void {
  if (origin?.kind === 'scheduler' && origin.runId
    && quietRuns.get(origin.runId) === origin.scheduleId) visibleRuns.add(origin.runId);
}

export function hasVisibleScheduledOutput(runId: string): boolean {
  return visibleRuns.has(runId);
}

export function isQuietScheduledOutput(event: AgentEvent): boolean {
  const origin = event.turnOrigin;
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.runId === 'string' &&
    !visibleRuns.has(origin.runId) &&
    quietRuns.get(origin.runId) === origin.scheduleId
  );
}

export function projectQuietScheduledOutput(event: AgentEvent): AgentEvent | null {
  if (!isQuietScheduledOutput(event)) return event;
  switch (event.type) {
    case 'text':
    case 'thinking':
    case 'tool_use':
    case 'tool_result':
    case 'tool_result_full':
    case 'image':
    case 'agent_task_update':
      return null;
    case 'done': {
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      return { ...event, data: { ...data, result: '', finalText: '' } };
    }
    default:
      return event;
  }
}
