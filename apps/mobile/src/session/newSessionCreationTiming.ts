import { mobileDebugLog } from '../debug/mobileDebugLog';

export const NEW_SESSION_CREATION_STAGES = [
  'claim',
  'link',
  'modelCheck',
  'revalidate',
  'skill',
  'create',
  'read',
  'team',
  'planMode',
  'handoff',
] as const;

export type NewSessionCreationStage = (typeof NEW_SESSION_CREATION_STAGES)[number];
export type NewSessionCreationTimingOutcome =
  | 'handed-off'
  | 'create-failed'
  | 'enqueue-failed'
  | 'dismissed';

export interface NewSessionCreationTimingRecord {
  client: string;
  agentKind: string;
  path: 'durable' | 'direct';
  worktree: boolean;
  retry: boolean;
  outcome: NewSessionCreationTimingOutcome;
  prepareMs: number;
  totalMs: number;
  stagesMs: Partial<Record<NewSessionCreationStage, number>>;
  restMs: number;
}

const KNOWN_AGENT_KINDS = new Set(['claude-code', 'codex', 'pi', 'acp']);

export interface NewSessionCreationTimer {
  lap(stage: NewSessionCreationStage): void;
  finish(outcome: NewSessionCreationTimingOutcome): NewSessionCreationTimingRecord;
}

export function startNewSessionCreationTimer(input: {
  startedAt: number;
  clientId: string;
  agentKind: string;
  durable: boolean;
  worktree: boolean;
  retry: boolean;
  now?: () => number;
}): NewSessionCreationTimer {
  const now = input.now ?? Date.now;
  const pipelineStartedAt = now();
  let markAt = pipelineStartedAt;
  const stagesMs: NewSessionCreationTimingRecord['stagesMs'] = {};
  return {
    lap(stage) {
      const at = now();
      stagesMs[stage] = (stagesMs[stage] ?? 0) + Math.max(0, Math.round(at - markAt));
      markAt = at;
    },
    finish(outcome) {
      const at = now();
      const ordered: NewSessionCreationTimingRecord['stagesMs'] = {};
      for (const stage of NEW_SESSION_CREATION_STAGES) {
        if (stagesMs[stage] !== undefined) ordered[stage] = stagesMs[stage];
      }
      return {
        client: input.clientId.slice(-8),
        agentKind: KNOWN_AGENT_KINDS.has(input.agentKind) ? input.agentKind : 'other',
        path: input.durable ? 'durable' : 'direct',
        worktree: input.worktree,
        retry: input.retry,
        outcome,
        prepareMs: Math.max(0, Math.round(pipelineStartedAt - input.startedAt)),
        totalMs: Math.max(0, Math.round(at - input.startedAt)),
        stagesMs: ordered,
        restMs: Math.max(0, Math.round(at - markAt)),
      };
    },
  };
}

export function logNewSessionCreationTiming(record: NewSessionCreationTimingRecord): void {
  mobileDebugLog('info', 'new-session', 'creation timing', record);
}
