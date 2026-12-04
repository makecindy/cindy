import {
  getClaudeSessionBackgroundActivity,
  listActiveClaudeBackgroundActivitySessions,
  listClaudeBackgroundCommandWorkSessions,
} from '../../../desktop/src/main/maker-host/claude-session-background-activity.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

interface SessionBackgroundActivityResult {
  active: boolean;
}

interface SessionBackgroundListResult {
  sessionIds: string[];
}

export const MAKER_SESSION_BACKGROUND_ACTIVITY_RESULT_FIELDS = {
  'maker:session-background-activity': {
    result: { active: 'required' } satisfies ResultFields<SessionBackgroundActivityResult>,
  },
  'maker:session-background-activity:list': {
    result: { sessionIds: 'required' } satisfies ResultFields<SessionBackgroundListResult>,
  },
  'maker:session-background-work:list': {
    result: { sessionIds: 'required' } satisfies ResultFields<SessionBackgroundListResult>,
  },
} as const satisfies HostIpcResultFields;

/** Registry family `maker-session-background-activity`. */
export function makerSessionBackgroundActivityIpcBindings(): Record<string, HostIpcBinding> {
  return {
    'maker:session-background-activity': ([sessionId]) => ({
      active: getClaudeSessionBackgroundActivity(sessionId as string),
    }),
    'maker:session-background-activity:list': () => ({
      sessionIds: listActiveClaudeBackgroundActivitySessions(),
    }),
    'maker:session-background-work:list': () => ({
      sessionIds: listClaudeBackgroundCommandWorkSessions(),
    }),
  };
}
