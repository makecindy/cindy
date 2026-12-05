import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerSessionTurnActiveDeps {
  readonly isSessionTurnRunning: (sessionId: string) => boolean;
  readonly isSessionTurnRecovering: (sessionId: string) => boolean;
  readonly getSessionForTurnActivity: (sessionId: string) => { isTurnRunning(): boolean } | null | undefined;
}

interface SessionTurnActiveResult {
  inTurn: boolean;
}

export const MAKER_SESSION_TURN_ACTIVE_RESULT_FIELDS = {
  'maker:session:turn-active': {
    result: { inTurn: 'required' } satisfies ResultFields<SessionTurnActiveResult>,
  },
} as const satisfies HostIpcResultFields;

export function makerSessionTurnActiveIpcBindings(deps: MakerSessionTurnActiveDeps): Record<string, HostIpcBinding> {
  return {
    'maker:session:turn-active': ([sessionId]): SessionTurnActiveResult => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      // The executor covers settlement after the SDK ends. Context recovery
      // keeps the same input active between SDK sessions.
      return {
        inTurn: deps.isSessionTurnRunning(sessionId) ||
          deps.isSessionTurnRecovering(sessionId) ||
          deps.getSessionForTurnActivity(sessionId)?.isTurnRunning() === true,
      };
    },
  };
}
