import { projectSessionActivity } from '@cindy/maker-shared/session-activity';
import type { AgentIslandSessionActivity } from '../../shared/agentIsland.js';

/**
 * Maximum time a silenced scheduled run's `running` activity is held on the remote
 * relay while waiting for `withQuietRunArchive` to archive the session (or the
 * scheduler to emit its terminal event). Prevents remote Desktop / Mobile inboxes
 * from flashing the task into Pending during settlement while bounding phantom
 * running state if the terminal signal is lost.
 */
export const SILENCED_RELAY_HOLD_MAX_MS = 5_000;

type Timer = ReturnType<typeof setTimeout>;

interface HeldEntry {
  runId: string;
  activity: AgentIslandSessionActivity;
  timer: Timer;
}

function isPublishableActivity(activity: AgentIslandSessionActivity): boolean {
  return activity.phase === 'running'
    || activity.phase === 'needs-interaction'
    || activity.attention === true;
}

export function createSilencedHoldRunningActivity(
  sessionId: string,
  now: number,
  title = '',
): AgentIslandSessionActivity {
  return {
    ...projectSessionActivity({
      sessionId,
      recordStatus: 'active',
      title,
      source: 'live',
      livePhase: 'running',
      startedAtMs: now,
      lastActivityAtMs: now,
      currentActionSummary: '正在运行',
      attention: false,
    }),
    phase: 'running',
    interactionKind: undefined,
    compactDetail: '',
    summaryFormat: 'plain-text',
    workingPhase: 'thinking',
  };
}

/**
 * Holds `running` activity exclusively for the remote `SessionActivityRelay` feed
 * across the settlement window of a silenced scheduled run (`done` → `closeSession`
 * → `withQuietRunArchive` → `status: 'archived'` / scheduler terminal event), and
 * across Host startup between `session_created` and the first provider `isRunning`
 * status event. Local Agent Island display state is never held.
 */
export class SilencedRelayHoldRegistry {
  private readonly entries = new Map<string, HeldEntry>();
  private readonly onExpire: (sessionId: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly maxHoldMs: number;

  constructor(
    onExpire: (sessionId: string) => void,
    options: {
      maxHoldMs?: number;
      setTimer?: (fn: () => void, ms: number) => Timer;
      clearTimer?: (timer: Timer) => void;
    } = {},
  ) {
    this.onExpire = onExpire;
    this.maxHoldMs = Math.max(0, options.maxHoldMs ?? SILENCED_RELAY_HOLD_MAX_MS);
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  hold(sessionId: string, runId: string, activity: AgentIslandSessionActivity): void {
    if (!sessionId || !runId) return;
    const prev = this.entries.get(sessionId);
    if (prev) this.clearTimer(prev.timer);
    const timer = this.setTimer(() => {
      const current = this.entries.get(sessionId);
      if (!current || current.timer !== timer) return;
      this.entries.delete(sessionId);
      this.onExpire(sessionId);
    }, this.maxHoldMs);
    timer.unref?.();
    this.entries.set(sessionId, { runId, activity, timer });
  }

  release(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    this.clearTimer(entry.timer);
    this.entries.delete(sessionId);
    return true;
  }

  releaseByRun(runId: string, sessionId?: string): boolean {
    if (!runId) return sessionId ? this.release(sessionId) : false;
    let released = false;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.runId === runId) {
        this.clearTimer(entry.timer);
        this.entries.delete(key);
        released = true;
      }
    }
    return released;
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  apply(activities: readonly AgentIslandSessionActivity[]): AgentIslandSessionActivity[] {
    if (this.entries.size === 0) return [...activities];
    const seen = new Set<string>();
    const result: AgentIslandSessionActivity[] = [];
    for (const item of activities) {
      const held = this.entries.get(item.sessionId);
      if (held) {
        seen.add(item.sessionId);
        // Replace non-publishable entries in-place so SessionActivityRelay never clears
        // the session before seeing the held running snapshot.
        result.push(isPublishableActivity(item) ? item : held.activity);
      } else {
        result.push(item);
      }
    }
    for (const [sessionId, held] of this.entries) {
      if (!seen.has(sessionId)) result.push(held.activity);
    }
    return result;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry.timer);
    }
    this.entries.clear();
  }
}
