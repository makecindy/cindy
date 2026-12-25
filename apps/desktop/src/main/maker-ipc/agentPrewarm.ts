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
  const maxWarm = opts.maxWarm ?? resolveAgentPrewarmMaxWarm(opts.totalMemBytes);
  const idleMs = opts.idleMs ?? AGENT_PREWARM_IDLE_MS;
  const warm = new Map<string, unknown>();
  const starting = new Map<string, Promise<AgentPrewarmOutcome>>();
  const usedWhileStarting = new Set<string>();
  const releasing = new Set<string>();

  const untrack = (sessionId: string): boolean => {
    const timer = warm.get(sessionId);
    if (!warm.delete(sessionId)) return false;
    deps.clearTimer(timer);
    return true;
  };

  const release = (sessionId: string, reason: 'idle' | 'evicted') => {
    if (!untrack(sessionId)) return;
    releasing.add(sessionId);
    void deps
      .closeIfUnused(sessionId, () => releasing.has(sessionId))
      .then(
        () => deps.log.info('agent prewarm released', { sessionId, reason }),
        (error: unknown) =>
          deps.log.warn('agent prewarm release failed', {
            sessionId,
            reason,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
      .finally(() => releasing.delete(sessionId));
  };

  const arm = (sessionId: string) => {
    const previous = warm.get(sessionId);
    if (previous !== undefined) deps.clearTimer(previous);
    warm.delete(sessionId);
    warm.set(
      sessionId,
      deps.setTimer(() => release(sessionId, 'idle'), idleMs),
    );
  };

  return {
    request(sessionId: string, createOpts: unknown): Promise<AgentPrewarmOutcome> {
      const pending = starting.get(sessionId);
      if (pending) return pending;
      if (warm.has(sessionId)) {
        if (deps.isLive(sessionId)) {
          arm(sessionId);
          return Promise.resolve('warm');
        }
        untrack(sessionId);
      }
      if (deps.isLive(sessionId)) return Promise.resolve('warm');
      while (warm.size + starting.size >= maxWarm) {
        const oldest = warm.keys().next().value;
        if (oldest === undefined) return Promise.resolve('skipped');
        release(oldest, 'evicted');
      }
      const run = (async (): Promise<AgentPrewarmOutcome> => {
        try {
          if (!(await deps.start(sessionId, createOpts))) return 'skipped';
        } catch (error) {
          deps.log.warn('agent prewarm failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          return 'skipped';
        }
        if (usedWhileStarting.delete(sessionId)) {
          deps.log.info('agent prewarm taken over by send', { sessionId });
          return 'started';
        }
        arm(sessionId);
        deps.log.info('agent prewarm started', { sessionId, warm: warm.size, maxWarm });
        while (warm.size > maxWarm) {
          const oldest = warm.keys().next().value;
          if (oldest === undefined || oldest === sessionId) break;
          release(oldest, 'evicted');
        }
        return 'started';
      })().finally(() => {
        usedWhileStarting.delete(sessionId);
        if (starting.get(sessionId) === run) starting.delete(sessionId);
      });
      starting.set(sessionId, run);
      return run;
    },
    markUsed(sessionId: string): void {
      untrack(sessionId);
      releasing.delete(sessionId);
      if (starting.has(sessionId)) usedWhileStarting.add(sessionId);
    },
    reset(): void {
      for (const sessionId of [...warm.keys()]) untrack(sessionId);
    },
    warmSessionIds(): string[] {
      return [...warm.keys()];
    },
    maxWarm(): number {
      return maxWarm;
    },
  };
}
