import os from 'node:os';

import {
  AGENT_PREWARM_MAX_WARM,
  AGENT_PREWARM_MAX_WARM_CAP,
  AGENT_PREWARM_SESSION_SOURCES,
  isAgentPrewarmEligible,
  resolveAgentPrewarmMaxWarm as resolvePrewarmMaxWarmForBytes,
  type AgentPrewarmSessionRow,
} from '../../shared/agentPrewarmPolicy.js';

export {
  AGENT_PREWARM_MAX_WARM,
  AGENT_PREWARM_MAX_WARM_CAP,
  AGENT_PREWARM_SESSION_SOURCES,
  isAgentPrewarmEligible,
  type AgentPrewarmSessionRow,
};

export function resolveAgentPrewarmMaxWarm(totalMemBytes: number = os.totalmem()): number {
  return resolvePrewarmMaxWarmForBytes(totalMemBytes);
}

export const AGENT_PREWARM_IDLE_MS = 10 * 60_000;

export type AgentPrewarmOutcome = 'started' | 'warm' | 'skipped';

export interface AgentPrewarmDeps {
  start(sessionId: string, createOpts: unknown): Promise<boolean>;
  isLive(sessionId: string): boolean;
  closeIfUnused(sessionId: string, stillUnused: () => boolean): Promise<void>;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export function createAgentPrewarmer(
  deps: AgentPrewarmDeps,
  opts: { maxWarm?: number; idleMs?: number; totalMemBytes?: number } = {},
) {
  interface StartingRun {
    promise: Promise<AgentPrewarmOutcome>;
    epoch: number;
    takenOver: boolean;
    reclaimOnSkip: boolean;
  }

  const maxWarm = opts.maxWarm ?? resolveAgentPrewarmMaxWarm(opts.totalMemBytes);
  const idleMs = opts.idleMs ?? AGENT_PREWARM_IDLE_MS;
  let epoch = 0;
  const warm = new Map<string, unknown>();
  const starting = new Map<string, StartingRun>();
  const staleStarting = new Map<string, Set<StartingRun>>();
  const releasing = new Map<string, symbol>();

  const untrack = (sessionId: string): boolean => {
    const timer = warm.get(sessionId);
    if (!warm.delete(sessionId)) return false;
    deps.clearTimer(timer);
    return true;
  };

  const pruneDeadWarm = (excludeSessionId?: string): void => {
    for (const sessionId of [...warm.keys()]) {
      if (sessionId === excludeSessionId) continue;
      if (!deps.isLive(sessionId)) untrack(sessionId);
    }
  };

  const releaseRuntime = (sessionId: string, reason: 'idle' | 'evicted' | 'reset'): void => {
    const token = Symbol(reason);
    releasing.set(sessionId, token);
    void deps
      .closeIfUnused(sessionId, () => releasing.get(sessionId) === token)
      .then(
        () => deps.log.info('agent prewarm released', { sessionId, reason }),
        (error: unknown) =>
          deps.log.warn('agent prewarm release failed', {
            sessionId,
            reason,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
      .finally(() => {
        if (releasing.get(sessionId) === token) releasing.delete(sessionId);
      });
  };

  const release = (sessionId: string, reason: 'idle' | 'evicted') => {
    if (!untrack(sessionId)) return;
    releaseRuntime(sessionId, reason);
  };

  const arm = (sessionId: string) => {
    releasing.delete(sessionId);
    const previous = warm.get(sessionId);
    if (previous !== undefined) deps.clearTimer(previous);
    warm.delete(sessionId);
    warm.set(
      sessionId,
      deps.setTimer(() => release(sessionId, 'idle'), idleMs),
    );
  };

  const trackStaleStarting = (sessionId: string, entry: StartingRun): void => {
    let entries = staleStarting.get(sessionId);
    if (!entries) {
      entries = new Set();
      staleStarting.set(sessionId, entries);
    }
    entries.add(entry);
  };

  const removeStaleStarting = (sessionId: string, entry: StartingRun): void => {
    const entries = staleStarting.get(sessionId);
    if (!entries) return;
    entries.delete(entry);
    if (entries.size === 0) staleStarting.delete(sessionId);
  };

  const reclaimOrDeferStaleStart = (sessionId: string, entry: StartingRun): void => {
    if (entry.takenOver || warm.has(sessionId)) return;
    const active = starting.get(sessionId);
    if (active && active !== entry) {
      active.reclaimOnSkip = true;
      return;
    }
    releaseRuntime(sessionId, 'reset');
  };

  return {
    request(sessionId: string, createOpts: unknown): Promise<AgentPrewarmOutcome> {
      const pending = starting.get(sessionId);
      if (pending) return pending.promise;
      if (warm.has(sessionId)) {
        if (deps.isLive(sessionId)) {
          arm(sessionId);
          return Promise.resolve('warm');
        }
        untrack(sessionId);
      }
      if (deps.isLive(sessionId)) return Promise.resolve('warm');
      pruneDeadWarm();
      while (warm.size + starting.size >= maxWarm) {
        const oldest = warm.keys().next().value;
        if (oldest === undefined) return Promise.resolve('skipped');
        release(oldest, 'evicted');
      }
      const runEpoch = epoch;
      let settled = false;
      const entry: StartingRun = {
        promise: Promise.resolve('skipped'),
        epoch: runEpoch,
        takenOver: false,
        reclaimOnSkip: false,
      };
      const run = (async (): Promise<AgentPrewarmOutcome> => {
        try {
          let started: boolean;
          try {
            started = await deps.start(sessionId, createOpts);
          } catch (error) {
            deps.log.warn('agent prewarm failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            if (entry.reclaimOnSkip) reclaimOrDeferStaleStart(sessionId, entry);
            return 'skipped';
          }
          if (!started) {
            if (entry.reclaimOnSkip) reclaimOrDeferStaleStart(sessionId, entry);
            return 'skipped';
          }
          if (entry.takenOver) {
            deps.log.info('agent prewarm taken over by send', { sessionId });
            return 'started';
          }
          if (entry.epoch !== epoch) {
            reclaimOrDeferStaleStart(sessionId, entry);
            return 'skipped';
          }
          arm(sessionId);
          deps.log.info('agent prewarm started', { sessionId, warm: warm.size, maxWarm });
          if (warm.size > maxWarm) {
            pruneDeadWarm(sessionId);
          }
          while (warm.size > maxWarm) {
            const oldest = warm.keys().next().value;
            if (oldest === undefined || oldest === sessionId) break;
            release(oldest, 'evicted');
          }
          return 'started';
        } finally {
          settled = true;
          if (starting.get(sessionId) === entry) starting.delete(sessionId);
          removeStaleStarting(sessionId, entry);
        }
      })();
      entry.promise = run;
      if (!settled) {
        if (entry.epoch === epoch) {
          starting.set(sessionId, entry);
        } else {
          trackStaleStarting(sessionId, entry);
        }
      }
      return run;
    },
    markUsed(sessionId: string): void {
      untrack(sessionId);
      releasing.delete(sessionId);
      const current = starting.get(sessionId);
      if (current) current.takenOver = true;
      const stale = staleStarting.get(sessionId);
      if (stale) {
        for (const entry of stale) entry.takenOver = true;
      }
    },
    forget(sessionId: string): void {
      untrack(sessionId);
    },
    reset(): void {
      epoch += 1;
      for (const sessionId of [...warm.keys()]) untrack(sessionId);
      for (const [sessionId, entry] of starting) {
        trackStaleStarting(sessionId, entry);
      }
      starting.clear();
      releasing.clear();
    },
    warmSessionIds(): string[] {
      return [...warm.keys()];
    },
    maxWarm(): number {
      return maxWarm;
    },
  };
}
