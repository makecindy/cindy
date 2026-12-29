interface UnknownScheduleRun {
  confirmation?: AbortController;
}

export function createScheduleRunRetryConfirmation() {
  const unknownRuns = new Map<string, UnknownScheduleRun>();

  return {
    markUnknown(scheduleId: string) {
      unknownRuns.get(scheduleId)?.confirmation?.abort();
      unknownRuns.set(scheduleId, {});
    },
    needsConfirmation(scheduleId: string) {
      return unknownRuns.has(scheduleId);
    },
    async confirm(scheduleId: string, ask: (signal: AbortSignal) => Promise<boolean>) {
      const unknownRun = unknownRuns.get(scheduleId);
      if (!unknownRun || unknownRun.confirmation) return null;

      const controller = new AbortController();
      unknownRun.confirmation = controller;
      const isCurrent = () => unknownRuns.get(scheduleId) === unknownRun;
      try {
        const confirmed = await ask(controller.signal);
        if (!confirmed || !isCurrent()) return null;
        return {
          isCurrent,
          markResolved() {
            if (isCurrent()) unknownRuns.delete(scheduleId);
          },
        };
      } finally {
        unknownRun.confirmation = undefined;
      }
    },
    clear() {
      for (const run of unknownRuns.values()) run.confirmation?.abort();
      unknownRuns.clear();
    },
  };
}
