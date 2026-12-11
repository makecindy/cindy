import { createLogger } from '../logger';

export const SESSION_START_TIMING_SCOPE = 'session-start-timing';

export const SESSION_START_STAGES = [
  'prepare',
  'providerGroup',
  'workdir',
  'accountModels',
  'instructions',
  'directoryGrants',
  'providerSource',
  'admit',
  'agentStart',
  'finalize',
] as const;

export type SessionStartStage = (typeof SESSION_START_STAGES)[number];
export type SessionStartOutcome = 'started' | 'failed';

export interface SessionStartTimingRecord {
  agentKind: string;
  start: 'new' | 'resume' | 'reconnect';
  outcome: SessionStartOutcome;
  attempts: number;
  totalMs: number;
  stagesMs: Partial<Record<SessionStartStage, number>>;
  restMs: number;
}

const KNOWN_AGENT_KINDS = new Set(['claude-code', 'codex', 'pi', 'acp']);

export interface SessionStartTimer {
  lap(stage: SessionStartStage): void;
  attempt(): void;
  finish(outcome: SessionStartOutcome): SessionStartTimingRecord;
}

export function createSessionStartTimer(input: {
  agentKind: string;
  start: SessionStartTimingRecord['start'];
  now?: () => number;
}): SessionStartTimer {
  const now = input.now ?? (() => performance.now());
  const startedAt = now();
  let markAt = startedAt;
  let attempts = 0;
  const stagesMs: SessionStartTimingRecord['stagesMs'] = {};
  return {
    lap(stage) {
      const at = now();
      stagesMs[stage] = (stagesMs[stage] ?? 0) + Math.max(0, Math.round(at - markAt));
      markAt = at;
    },
    attempt() {
      attempts += 1;
    },
    finish(outcome) {
      const at = now();
      const ordered: SessionStartTimingRecord['stagesMs'] = {};
      for (const stage of SESSION_START_STAGES) {
        if (stagesMs[stage] !== undefined) ordered[stage] = stagesMs[stage];
      }
      return {
        agentKind: KNOWN_AGENT_KINDS.has(input.agentKind) ? input.agentKind : 'other',
        start: input.start,
        outcome,
        attempts,
        totalMs: Math.max(0, Math.round(at - startedAt)),
        stagesMs: ordered,
        restMs: Math.max(0, Math.round(at - markAt)),
      };
    },
  };
}

export function formatSessionStartTiming(record: SessionStartTimingRecord): string {
  return `session start timing ${JSON.stringify(record)}`;
}

const timingLog = createLogger(SESSION_START_TIMING_SCOPE);

export function logSessionStartTiming(record: SessionStartTimingRecord): void {
  try {
    timingLog.info(formatSessionStartTiming(record));
  } catch {
  }
}
