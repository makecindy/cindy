import { projectSessionActivity } from '@cindy/maker-shared/session-activity';
import type { AgentIslandSessionActivity, AgentIslandSessionSnapshot } from '../../shared/agentIsland.js';

export const SILENCED_RELAY_HOLD_MAX_MS = 5_000;

type Timer = ReturnType<typeof setTimeout>;

interface HeldEntry {
  runId: string;
  activity: AgentIslandSessionActivity;
  timer: Timer;
}

function isPublishableActivity(activity: { phase: AgentIslandSessionActivity['phase']; attention?: boolean }): boolean {
  return activity.phase === 'running'
    || activity.phase === 'needs-interaction'
    || activity.attention === true;
}

function heldSnapshot(sessionId: string, activity: AgentIslandSessionActivity): AgentIslandSessionSnapshot {
  const lastActivityAt = activity.lastActivityAtMs ?? activity.startedAtMs ?? Date.now();
  return {
    sessionId,
    title: sessionId.slice(0, 8),
    projectName: null,
    detail: '',
    compactDetail: '',
    messagePreview: null,
    phase: activity.phase,
    agentKind: 'claude-code',
    interactionKind: activity.interactionKind,
    permissionAction: null,
    attention: activity.attention,
    activityLines: [],
    startedAt: activity.startedAtMs ?? lastActivityAt,
    lastActivityAt,
  };
}

export type HeldSessionProbeRow = {
  sessionId: string;
  agentKind: 'claude-code';
  workDir: '';
  capabilities: undefined;
  isTurnRunning: false;
  activityPhase: AgentIslandSessionActivity['phase'];
  activityAttention: boolean;
  activityStartedAtMs?: number;
  activityLastActivityAtMs?: number;
};

export function heldSessionProbeRows(
  held: readonly AgentIslandSessionActivity[],
): HeldSessionProbeRow[] {
  return held.map((activity) => ({
    sessionId: activity.sessionId,
    agentKind: 'claude-code',
    workDir: '',
    capabilities: undefined,
    isTurnRunning: false,
    activityPhase: activity.phase,
    activityAttention: activity.attention === true,
    ...(typeof activity.startedAtMs === 'number' ? { activityStartedAtMs: activity.startedAtMs } : {}),
    ...(typeof activity.lastActivityAtMs === 'number' ? { activityLastActivityAtMs: activity.lastActivityAtMs } : {}),
  }));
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

  heldActivities(): AgentIslandSessionActivity[] {
    return [...this.entries.values()].map((entry) => entry.activity);
  }

  apply(activities: readonly AgentIslandSessionActivity[]): AgentIslandSessionActivity[] {
    if (this.entries.size === 0) return [...activities];
    const seen = new Set<string>();
    const result: AgentIslandSessionActivity[] = [];
    for (const item of activities) {
      const held = this.entries.get(item.sessionId);
      if (held) {
        seen.add(item.sessionId);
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

  applySnapshots(rows: readonly AgentIslandSessionSnapshot[]): AgentIslandSessionSnapshot[] {
    if (this.entries.size === 0) return [...rows];
    const seen = new Set(rows.map((row) => row.sessionId));
    return [
      ...rows.map((row) => {
        const held = this.entries.get(row.sessionId);
        if (!held || isPublishableActivity(row)) return row;
        return { ...row, phase: held.activity.phase, attention: held.activity.attention };
      }),
      ...[...this.entries]
        .filter(([sessionId]) => !seen.has(sessionId))
        .map(([sessionId, held]) => heldSnapshot(sessionId, held.activity)),
    ];
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.clearTimer(entry.timer);
    }
    this.entries.clear();
  }
}
