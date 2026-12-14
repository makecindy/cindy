import type { SchedulerEvent } from '@cindy/maker-scheduler';
import { extractIpcError } from '../../../../shared/ipcError';

export async function startSidebarScheduleRun(
  startRun: () => Promise<{ runId: string }>,
  runNow: () => Promise<{ runId: string }>,
): Promise<{ runId: string }> {
  try {
    return await startRun();
  } catch (error) {
    const ipc = extractIpcError(error);
    if (
      ipc?.code === 'UNSUPPORTED_CAPABILITY'
      && ipc.message === 'Capability maker:schedule:run-now:v2 is not supported in host client mode'
    ) return runNow();
    throw error;
  }
}

export function createScheduleRunBinding(
  scheduleId: string,
  openSession: (sessionId: string) => void,
  onLegacyFired: () => void,
) {
  const sessionsBeforeReceipt = new Map<string, string>();
  let acceptedRunId: string | undefined;
  let legacyEvents = false;
  return {
    enableLegacyEvents() {
      legacyEvents = true;
      sessionsBeforeReceipt.clear();
    },
    accept(runId: string): 'finished' | 'waiting-for-session' {
      if (legacyEvents) return 'finished';
      acceptedRunId = runId;
      const sessionId = sessionsBeforeReceipt.get(runId);
      sessionsBeforeReceipt.clear();
      if (!sessionId) return 'waiting-for-session';
      openSession(sessionId);
      return 'finished';
    },
    onEvent(event: SchedulerEvent) {
      if (!('scheduleId' in event) || event.scheduleId !== scheduleId) return;
      if (legacyEvents && event.type === 'fired') {
        acceptedRunId = event.runId;
        onLegacyFired();
        return;
      }
      if (event.type !== 'session-bound' || !event.sessionId) return;
      if (event.runId === acceptedRunId) {
        openSession(event.sessionId);
      } else if (acceptedRunId === undefined && !legacyEvents) {
        sessionsBeforeReceipt.set(event.runId, event.sessionId);
      }
    },
  };
}
