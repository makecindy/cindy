export interface RelaunchBusyActivitySources {
  anySessionInTurn: () => boolean;
  listClaudeBackgroundSessions: () => readonly string[];
  anyGhostSessionBusy: () => boolean;
  anyBackgroundBashRunning: () => boolean;
  anyCindySlotJobRunning: () => boolean;
  anyPiSubagentRunning: () => boolean;
  anySchedulerRunRunning: () => Promise<boolean>;
  anyNonResumableSchedulerRunRunning?: () => Promise<boolean>;
}

export interface RelaunchScheduleSessionStorage {
  hasRunningRuns: () => Promise<boolean>;
  listRunningRunSessionIds?: () => Promise<Array<string | null>>;
}

export async function readNonResumableScheduleBusy(
  storage: RelaunchScheduleSessionStorage | null,
  inTurnSessionIds: readonly string[],
): Promise<boolean> {
  if (!storage) return false;
  if (!storage.listRunningRunSessionIds) {
    return storage.hasRunningRuns();
  }
  const runningSessionIds = await storage.listRunningRunSessionIds();
  if (runningSessionIds.length === 0) return false;
  const inTurn = new Set<string>();
  for (const id of inTurnSessionIds) {
    if (typeof id === 'string' && id.length > 0) inTurn.add(id);
  }
  return runningSessionIds.some((sessionId) => !sessionId || !inTurn.has(sessionId));
}

export interface RelaunchBusyActivity {
  busy: boolean;
  reasons: string[];
}

function readSyncRelaunchActivitySources(
  sources: RelaunchBusyActivitySources,
  options?: { skipPiSubagent?: boolean },
): string[] {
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
  if (!options?.skipPiSubagent) {
    probe('pi-subagent', () => sources.anyPiSubagentRunning());
  }
  return hits;
}

export async function evaluateRelaunchBusyActivity(
  sources: RelaunchBusyActivitySources,
): Promise<RelaunchBusyActivity> {
  const firstPass = readSyncRelaunchActivitySources(sources);
  if (firstPass.length > 0) return { busy: true, reasons: firstPass };

  const reasons: string[] = [];
  try {
    if (await sources.anySchedulerRunRunning()) reasons.push('scheduler-run-running');
  } catch {
    reasons.push('scheduler-run-probe-failed');
  }

  reasons.push(...readSyncRelaunchActivitySources(sources));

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
  let hasNonResumableBackgroundWork = result.reasons.some(
    (reason) => reason !== 'session-in-turn' && reason !== 'scheduler-run-running',
  );
  if (!hasNonResumableBackgroundWork) {
    const checkScheduler = sources.anyNonResumableSchedulerRunRunning ?? sources.anySchedulerRunRunning;
    try {
      hasNonResumableBackgroundWork = await checkScheduler();
    } catch {
      hasNonResumableBackgroundWork = true;
    }
  }
  if (activeTaskCount === 0 && !hasNonResumableBackgroundWork) {
    const recheck = await evaluateRelaunchBusyActivity(sources);
    if (!recheck.busy) {
      return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
    }
    let recheckNonResumable = recheck.reasons.some(
      (reason) => reason !== 'session-in-turn' && reason !== 'scheduler-run-running',
    );
    if (!recheckNonResumable && recheck.reasons.includes('scheduler-run-running')) {
      const checkScheduler = sources.anyNonResumableSchedulerRunRunning ?? sources.anySchedulerRunRunning;
      try {
        recheckNonResumable = await checkScheduler();
      } catch {
        recheckNonResumable = true;
      }
    }
    return {
      busy: true,
      hasNonResumableBackgroundWork: recheckNonResumable,
    };
  }
  return {
    busy: true,
    ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
    hasNonResumableBackgroundWork,
  };
}

export interface UnattendedRelaunchBusyActivitySources extends RelaunchBusyActivitySources {
  anyUnattendedSessionBlocker: () => boolean;
  anyPiSubagentRunningAsync?: () => Promise<boolean>;
}

export async function evaluateUnattendedRelaunchBusyActivity(
  sources: UnattendedRelaunchBusyActivitySources,
): Promise<RelaunchBusyActivity> {
  const probeUnattendedBlocker = (): string[] => {
    try {
      return sources.anyUnattendedSessionBlocker() ? ['unattended-session-blocker'] : [];
    } catch {
      return ['unattended-session-blocker-probe-failed'];
    }
  };

  const blockerFirstPass = probeUnattendedBlocker();
  if (blockerFirstPass.length > 0) return { busy: true, reasons: blockerFirstPass };

  const useAsyncPi = Boolean(sources.anyPiSubagentRunningAsync);
  const syncFirstPass = readSyncRelaunchActivitySources(sources, { skipPiSubagent: useAsyncPi });
  if (syncFirstPass.length > 0) return { busy: true, reasons: syncFirstPass };

  if (sources.anyPiSubagentRunningAsync) {
    try {
      if (await sources.anyPiSubagentRunningAsync()) return { busy: true, reasons: ['pi-subagent'] };
    } catch {
      return { busy: true, reasons: ['pi-subagent-probe-failed'] };
    }
  }

  try {
    if (await sources.anySchedulerRunRunning()) return { busy: true, reasons: ['scheduler-run-running'] };
  } catch {
    return { busy: true, reasons: ['scheduler-run-probe-failed'] };
  }

  const finalSyncReasons = [
    ...probeUnattendedBlocker(),
    ...readSyncRelaunchActivitySources(sources, { skipPiSubagent: useAsyncPi }),
  ];
  return { busy: finalSyncReasons.length > 0, reasons: finalSyncReasons };
}
