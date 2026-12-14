export interface SilentStopContinuationBindingDeps {
  noteHostTurnContinuation: (sessionId: string, vendorTurnGeneration: number) => void;
  noteHostTurnContinuationFailed: (
    sessionId: string,
    adoptedVendorTurnGeneration: number,
  ) => void;
}

export interface SilentStopContinuationBinding {
  sendOpts: { onTurnReserved: (reservedGeneration: number) => void };
  rollbackBinding: () => void;
}

export function bindSilentStopContinuationGeneration(
  sessionId: string,
  deps: SilentStopContinuationBindingDeps,
): SilentStopContinuationBinding {
  let reservedGeneration: number | null = null;
  return {
    sendOpts: {
      onTurnReserved: (reservedTurnGeneration) => {
        reservedGeneration = reservedTurnGeneration;
        deps.noteHostTurnContinuation(sessionId, reservedTurnGeneration);
      },
    },
    rollbackBinding: () => {
      if (reservedGeneration === null) return;
      deps.noteHostTurnContinuationFailed(sessionId, reservedGeneration);
    },
  };
}
