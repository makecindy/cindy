export type UtilityTransportPhase = 'not_dispatched' | 'connecting' | 'awaiting_response' | 'reading_response' | 'processing_response';
export type UtilityTransportEvent = 'prepare' | 'dispatch' | 'started' | 'response' | 'complete';

export interface UtilityTransportFields {
  transportPhase?: UtilityTransportPhase;
  socketWaitMs?: number;
  responseWaitMs?: number;
}

export interface UtilityTransportTrace {
  observe(event: UtilityTransportEvent): void;
  fields(): UtilityTransportFields;
}

export function createUtilityTransportTrace(): UtilityTransportTrace {
  let phase: UtilityTransportPhase | undefined;
  let dispatchedAt: number | undefined;
  let startedAt: number | undefined;
  let respondedAt: number | undefined;
  return {
    observe(event) {
      if (event === 'prepare' || event === 'dispatch') {
        phase = event === 'prepare' ? 'not_dispatched' : 'connecting';
        dispatchedAt = event === 'dispatch' ? performance.now() : undefined;
        startedAt = undefined;
        respondedAt = undefined;
      } else if (event === 'started') {
        phase = 'awaiting_response';
        startedAt = performance.now();
      } else if (event === 'response') {
        phase = 'reading_response';
        respondedAt = performance.now();
      } else {
        phase = 'processing_response';
      }
    },
    fields() {
      if (!phase) return {};
      const at = performance.now();
      const socketReadyAt = startedAt ?? (respondedAt === undefined ? at : undefined);
      return {
        transportPhase: phase,
        ...(dispatchedAt === undefined || socketReadyAt === undefined
          ? {} : { socketWaitMs: Math.round(socketReadyAt - dispatchedAt) }),
        ...(startedAt === undefined ? {} : { responseWaitMs: Math.round((respondedAt ?? at) - startedAt) }),
      };
    },
  };
}
