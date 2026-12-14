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
) {
  const sessionsBeforeReceipt = new Map<string, string>();
  let acceptedRunId: string | undefined;
  return {
    accept(runId: string) {
      acceptedRunId = runId;
      const sessionId = sessionsBeforeReceipt.get(runId);
      sessionsBeforeReceipt.clear();
      if (sessionId) openSession(sessionId);
    },
    onEvent(event: SchedulerEvent) {
      if (event.type !== 'session-bound' || event.scheduleId !== scheduleId || !event.sessionId) return;
      if (acceptedRunId === undefined) {
        sessionsBeforeReceipt.set(event.runId, event.sessionId);
      } else if (event.runId === acceptedRunId) {
        openSession(event.sessionId);
      }
    },
  };
}
