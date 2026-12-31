import type { SubagentRunsChangedPayload } from '@cindy/maker-shared/subagent-workspace';
import { requestSessionArchiveSync } from '../../../../desktop/src/main/localDb/sessionArchiveSync.js';
import type { SessionRecordEffects } from './sessionRecordExecutionRuntime.js';

type Check = () => void;
type Row = Parameters<SessionRecordEffects['activated']>[0];

export interface RecordEffectSources {
  publish(event: Record<string, unknown>): void;
}

export function createRecordEffects(sources: RecordEffectSources): SessionRecordEffects {
  return {
    publish(sessionId, patch) {
      sources.publish({ type: 'session_changed', action: 'update', sessionId, patch,
        ...(typeof patch.status === 'string' ? { status: patch.status } : {}) });
    },
    invalidateSubagents(sessionId) {
      const payload: SubagentRunsChangedPayload = { sessionId, runId: null, created: false, firstForSession: false };
      sources.publish({ type: 'subagent_runs_changed', ...payload });
    },
    activated(row: Row, check: Check) {
      check();
      if (row.status === 'active') requestSessionArchiveSync();
    },
  };
}
