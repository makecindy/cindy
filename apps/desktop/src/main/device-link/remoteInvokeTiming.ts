export type WorkdirReadStage = 'workdirRows' | 'workdirSessions' | 'workdirStat';
export type GroupListReadStage = 'groupListSync' | 'groupListRooms' | 'groupListSummaries';

export class RemoteInvokeTiming {
  readonly stages: Partial<Record<'authorizeBefore' | 'handler' | 'authorizeAfter' | 'persist' | 'project' | 'decorate' | WorkdirReadStage | GroupListReadStage, number>> = {};

  activeStage: keyof RemoteInvokeTiming['stages'] | undefined;

  constructor(private readonly now: () => number = () => performance.now()) {}

  async measure<T>(stage: keyof RemoteInvokeTiming['stages'], work: () => T | Promise<T>): Promise<T> {
    const started = this.now();
    const previous = this.activeStage;
    this.activeStage = stage;
    try {
      return await work();
    } finally {
      this.activeStage = previous;
      this.stages[stage] = (this.stages[stage] ?? 0) + Math.round(Math.max(0, this.now() - started));
    }
  }
}

export function observeRemoteInvoke(
  timing: RemoteInvokeTiming,
  report: (fields: Record<string, unknown>) => void,
  now: () => number = () => performance.now(),
  intendedHoldMs = 0,
): () => void {
  const started = now();
  const emit = (outcome: 'waiting' | 'settled') => {
    try { report({ outcome, executionMs: Math.round(Math.max(0, now() - started)),
      activeStage: timing.activeStage ?? null, stagesMs: { ...timing.stages } }); }
    catch { }
  };
  const timer = setTimeout(() => emit('waiting'), 5_000 + intendedHoldMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
    if (now() - started >= 1_000 + intendedHoldMs) emit('settled');
  };
}
