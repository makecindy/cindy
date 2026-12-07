import type { TurnDispatchRejectedError } from '@cindy/maker-core';

/**
 * Fixed reasons the computer running a shared Agent gives when it refuses a
 * turn before dispatch. They cross the wire as the TURN_DISPATCH_REJECTED
 * message, and released hosts already send exactly these strings, so the
 * receiver recognizes the text instead of needing a new wire field.
 * Changing a string breaks recognition on receivers that still expect it.
 */
export const SHARED_TURN_STILL_ADMITTING = 'previous shared turn is still being admitted';
export const SHARED_TURN_STILL_RUNNING = 'previous shared turn is still running';
export const SHARED_TURN_STOPPED_BEFORE_DISPATCH = 'shared turn was stopped before dispatch';

/** Map a remote refusal to a bounded diagnostic; unknown text stays generic. */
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
