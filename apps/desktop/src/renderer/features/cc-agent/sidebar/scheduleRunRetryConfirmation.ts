export function createScheduleRunRetryConfirmation() {
  const unknownRuns = new Map<string, AbortController | null>();

  return {
    markUnknown(scheduleId: string) {
      if (!unknownRuns.has(scheduleId)) unknownRuns.set(scheduleId, null);
    },
    markResolved(scheduleId: string) {
      unknownRuns.get(scheduleId)?.abort();
      unknownRuns.delete(scheduleId);
    },
    needsConfirmation(scheduleId: string) {
      return unknownRuns.has(scheduleId);
    },
    async confirm(scheduleId: string, ask: (signal: AbortSignal) => Promise<boolean>) {
      if (unknownRuns.get(scheduleId) !== null) return false;

      const controller = new AbortController();
      unknownRuns.set(scheduleId, controller);
      try {
        const confirmed = await ask(controller.signal);
        return confirmed && !controller.signal.aborted;
      } finally {
        if (unknownRuns.get(scheduleId) === controller) unknownRuns.set(scheduleId, null);
      }
    },
    clear() {
      for (const controller of unknownRuns.values()) controller?.abort();
      unknownRuns.clear();
    },
  };
}
