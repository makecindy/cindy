import type { PerformanceTraceEvent, PerformanceTraceState } from '../shared/performanceTrace';

/** Measures invoke roundtrip on this process's clock; no business arguments are inspected. */
export function createSendRoundtripProbe(send: (events: PerformanceTraceEvent[]) => void) {
  let recording: { startedAt: number; reportId: string | null } | undefined;
  return {
    state(state: PerformanceTraceState) {
      if (state.phase !== 'recording' || state.startedAt === null) recording = undefined;
      else if (recording?.startedAt !== state.startedAt || recording?.reportId !== state.reportId)
        recording = { startedAt: state.startedAt, reportId: state.reportId };
    },
    async invoke<T>(run: () => Promise<T>, label: 'maker:send.roundtrip' | 'maker:input:enqueue.roundtrip' = 'maker:send.roundtrip'): Promise<T> {
      const current = recording;
      if (!current) return run();
      const start = performance.now();
      const finish = (outcome: 'ok' | 'error') => {
        if (recording !== current) return;
        try { send([{ at: performance.timeOrigin + start, durationMs: performance.now() - start,
          kind: 'operation', label, outcome }]); } catch { /* diagnostics only */ }
      };
      try { const result = await run(); finish('ok'); return result; }
      catch (error) { finish('error'); throw error; }
    },
  };
}
