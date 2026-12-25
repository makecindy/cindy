import type { Schedule, ScheduleRun, SchedulerInflightRunPolicy } from '@cindy/maker-scheduler';
import type { PrCheckDiagnosis, ScheduleMissingPlugin } from '@cindy/maker-shared/schedule-model';

export interface ScheduleSidebarIndexRun {
  runId: string;
  scheduleId: string;
  scheduleName: string;
  scheduleStatus: Schedule['status'];
  scheduleSource?: Schedule['source'];
  nextFireAt?: number;
  workingDir?: string;
  projectConfigId?: string;
  sessionId?: string;
  status: ScheduleRun['status'];
  readAt?: number;
  firedAt?: number;
  finishedAt?: number;
  canSwitchPluginEngine?: true;
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  preRunBlocked?: true;
  preRunTransientQuiet?: true;
  errorMsg?: string;
  failureRecovered?: boolean;
  missingPlugin?: ScheduleMissingPlugin;
  precheckContext?: unknown;
  prCheckDiagnosis?: PrCheckDiagnosis;
}

export interface ScheduleSidebarIndexSnapshot {
  runs: ScheduleSidebarIndexRun[];
  inflightRunIds: string[];
  inflightPolicies: SchedulerInflightRunPolicy[];
}

export function findLatestSidebarIndexRunForSession(
  runs: readonly ScheduleSidebarIndexRun[],
  sessionId: string,
): ScheduleSidebarIndexRun | undefined {
  let latest: ScheduleSidebarIndexRun | undefined;
  for (const run of runs) {
    if (run.sessionId !== sessionId) continue;
    const firedAt = run.firedAt ?? Number.NEGATIVE_INFINITY;
    const latestFiredAt = latest?.firedAt ?? Number.NEGATIVE_INFINITY;
    if (
      latest === undefined ||
      firedAt > latestFiredAt ||
      (firedAt === latestFiredAt && run.runId > latest.runId)
    ) {
      latest = run;
    }
  }
  return latest;
}

export async function loadScheduleSidebarIndexSnapshot(): Promise<ScheduleSidebarIndexSnapshot> {
  const raw = (await window.electronAPI.maker.schedule.listSidebarIndexRuns()) as
    | ScheduleSidebarIndexSnapshot
    | undefined;
  return {
    runs: raw?.runs ?? [],
    inflightRunIds: raw?.inflightRunIds ?? [],
    inflightPolicies: raw?.inflightPolicies ?? [],
  };
}

export async function loadScheduleSidebarIndexRuns(): Promise<ScheduleSidebarIndexRun[]> {
  return (await loadScheduleSidebarIndexSnapshot()).runs;
}
