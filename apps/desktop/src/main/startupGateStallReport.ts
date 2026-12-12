import {
  formatStartupGateStallSnapshot,
  parseStartupGateStallSnapshot,
} from '../shared/startupGateStall';

const MAX_REPORTS_PER_PROCESS = 3;

export interface StartupGateStallReporterDeps {
  isMainWindowTopFrame: (event: unknown) => boolean;
  warn: (message: string) => void;
}

export function createStartupGateStallReporter(
  deps: StartupGateStallReporterDeps,
): (event: unknown, payload: unknown) => void {
  let reports = 0;
  return (event, payload) => {
    if (reports >= MAX_REPORTS_PER_PROCESS) return;
    if (!deps.isMainWindowTopFrame(event)) return;
    const snapshot = parseStartupGateStallSnapshot(payload);
    if (!snapshot) return;
    reports += 1;
    deps.warn(
      `startup gate held for ${Math.round(snapshot.waitingMs / 1000)}s ` +
        `(renderer up ${Math.round(snapshot.elapsedMs / 1000)}s): ` +
        formatStartupGateStallSnapshot(snapshot),
    );
  };
}
