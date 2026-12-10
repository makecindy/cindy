import type { DispatchOrcaInterAgentMessageResult } from './orcaInterAgentDispatcher';

interface WorkerReportTarget {
  workerId: string;
  leadSessionId: string;
}

type RecordDelivery = (result?: DispatchOrcaInterAgentMessageResult) => void;

export function createOrcaScheduledReportObserver() {
  const runs = new Map<string, {
    target: WorkerReportTarget;
    inFlight: number;
    acceptedOrUnknown: boolean;
  }>();

  return {
    watch(runId: string, target: WorkerReportTarget) {
      const run = { target, inFlight: 0, acceptedOrUnknown: false };
      runs.set(runId, run);
      return {
        hasReport: () => run.inFlight > 0 || run.acceptedOrUnknown,
        dispose: () => {
          if (runs.get(runId) === run) runs.delete(runId);
        },
      };
    },
    begin(target: WorkerReportTarget): RecordDelivery | undefined {
      if (!runs.size) return;
      const observed = [...runs.entries()].filter(([, run]) =>
        run.target.workerId === target.workerId && run.target.leadSessionId === target.leadSessionId);
      if (!observed.length) return;
      for (const [, run] of observed) run.inFlight++;
      return (result) => {
        const acceptedOrUnknown = !result || result.ok ||
          (result.dispatchOutcome.kind === 'host-send' && result.dispatchOutcome.code === 'DELIVERY_UNKNOWN');
        for (const [runId, run] of observed) {
          if (runs.get(runId) !== run) continue;
          run.inFlight--;
          run.acceptedOrUnknown ||= acceptedOrUnknown;
        }
      };
    },
  };
}

export const orcaScheduledReportObserver = createOrcaScheduledReportObserver();

export function observeWorkerReportDelivery(
  begin: () => RecordDelivery | undefined,
  dispatch: () => Promise<DispatchOrcaInterAgentMessageResult>,
  log: { warn(message: string, error: unknown): void },
): Promise<DispatchOrcaInterAgentMessageResult> {
  let record: RecordDelivery | undefined;
  try {
    record = begin();
  } catch (error) {
    log.warn('Could not start observing Worker report for a scheduled run', error);
  }
  if (!record) return dispatch();

  const finish = (result?: DispatchOrcaInterAgentMessageResult): void => {
    try {
      record(result);
    } catch (error) {
      log.warn('Could not record Worker report for a scheduled run', error);
    }
  };

  try {
    const delivery = dispatch();
    void delivery.then(finish, () => finish());
    return delivery;
  } catch (error) {
    finish();
    throw error;
  }
}
