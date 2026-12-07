export interface RelaunchBusyActivitySources {
  anySessionInTurn: () => boolean;
  listClaudeBackgroundSessions: () => readonly string[];
  anyGhostSessionBusy: () => boolean;
  anyBackgroundBashRunning: () => boolean;
  anyCindySlotJobRunning: () => boolean;
  anyPiSubagentRunning: () => boolean;
  anySchedulerRunRunning: () => Promise<boolean>;
}

export interface RelaunchBusyActivity {
  busy: boolean;
  reasons: string[];
}

export async function evaluateRelaunchBusyActivity(
  sources: RelaunchBusyActivitySources,
): Promise<RelaunchBusyActivity> {
  const readSyncSources = (): string[] => {
    const hits: string[] = [];
    const probe = (label: string, read: () => boolean): void => {
      try {
        if (read()) hits.push(label);
      } catch {
        hits.push(`${label}-probe-failed`);
      }
    };
    probe('session-in-turn', () => sources.anySessionInTurn());
    probe('claude-background-activity', () => sources.listClaudeBackgroundSessions().length > 0);
    probe('ghost-background-activity', () => sources.anyGhostSessionBusy());
    probe('background-bash', () => sources.anyBackgroundBashRunning());
    probe('cindy-slot-async-job', () => sources.anyCindySlotJobRunning());
    probe('pi-subagent', () => sources.anyPiSubagentRunning());
    return hits;
  };

  const firstPass = readSyncSources();
  if (firstPass.length > 0) return { busy: true, reasons: firstPass };

  const reasons: string[] = [];
  try {
    if (await sources.anySchedulerRunRunning()) reasons.push('scheduler-run-running');
  } catch {
    reasons.push('scheduler-run-probe-failed');
  }

  reasons.push(...readSyncSources());

  return { busy: reasons.length > 0, reasons };
}

export interface RelaunchActivityStatus {
  busy: boolean;
  activeTaskCount?: number;
  hasNonResumableBackgroundWork?: boolean;
}

export async function evaluateRelaunchActivityStatus(
  sources: RelaunchBusyActivitySources,
  listInTurnSessionIds?: () => readonly string[],
): Promise<RelaunchActivityStatus> {
  const result = await evaluateRelaunchBusyActivity(sources);
  if (!result.busy) {
    return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
  }
  let activeTaskCount: number | undefined;
  if (!result.reasons.includes('session-in-turn-probe-failed') && listInTurnSessionIds) {
    try {
      const unique = new Set<string>();
      for (const id of listInTurnSessionIds()) {
        if (typeof id === 'string' && id.length > 0) unique.add(id);
      }
      activeTaskCount = unique.size;
    } catch {
      activeTaskCount = undefined;
    }
  }
  let hasNonResumableBackgroundWork = result.reasons.some((reason) => reason !== 'session-in-turn');
  if (!hasNonResumableBackgroundWork) {
    try {
      hasNonResumableBackgroundWork = await sources.anySchedulerRunRunning();
    } catch {
      hasNonResumableBackgroundWork = true;
    }
  }
  if (activeTaskCount === 0 && !hasNonResumableBackgroundWork) {
    const recheck = await evaluateRelaunchBusyActivity(sources);
    if (!recheck.busy) {
      return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
    }
    return {
      busy: true,
      hasNonResumableBackgroundWork: recheck.reasons.some((reason) => reason !== 'session-in-turn'),
    };
  }
  return {
    busy: true,
    ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
    hasNonResumableBackgroundWork,
  };
}
