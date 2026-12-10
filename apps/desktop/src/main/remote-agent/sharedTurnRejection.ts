import type { TurnDispatchRejectedError } from '@cindy/maker-core';

export const SHARED_TURN_STILL_ADMITTING = 'previous shared turn is still being admitted';
export const SHARED_TURN_STILL_RUNNING = 'previous shared turn is still running';
export const SHARED_TURN_STOPPED_BEFORE_DISPATCH = 'shared turn was stopped before dispatch';

export function sharedTurnRejectionDiagnostic(message: string): TurnDispatchRejectedError['diagnostic'] {
  switch (message) {
    case SHARED_TURN_STILL_ADMITTING:
    case SHARED_TURN_STILL_RUNNING:
      return 'shared-turn-busy';
    case SHARED_TURN_STOPPED_BEFORE_DISPATCH:
      return 'shared-turn-stopped';
    default:
      return undefined;
  }
}
