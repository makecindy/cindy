type LogLike = {
  warn(message: string, fields?: Record<string, unknown>): void;
};

export interface WorkerTurnStartSequencer {
  start(sessionId: string, run: () => Promise<void>): void;
  waitForStart(sessionId: string): Promise<void>;
}

export function createWorkerTurnStartSequencer(log: LogLike): WorkerTurnStartSequencer {
  const inFlightBySession = new Map<string, Set<Promise<void>>>();

  return {
    start(sessionId, run) {
      const promise = run().catch((err) => {
        log.warn('orca worker turn start status update failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
      });
      let starts = inFlightBySession.get(sessionId);
      if (!starts) {
        starts = new Set();
        inFlightBySession.set(sessionId, starts);
      }
      starts.add(promise);
      void promise.finally(() => {
        starts.delete(promise);
        if (starts.size === 0) inFlightBySession.delete(sessionId);
      });
    },
    async waitForStart(sessionId) {
      const starts = inFlightBySession.get(sessionId);
      if (starts) await Promise.all(starts);
    },
  };
}
