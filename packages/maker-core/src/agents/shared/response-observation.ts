/** Optional local diagnostics. No prompts, request IDs, endpoints or remote clock. */
export interface ResponseObservation {
  phase: 'start' | 'first-content' | 'end' | 'superseded';
  sequence: number;
  boundary: 'claude-response-stream' | 'pi-assistant-message';
  model?: string;
  failed?: boolean;
}

export type LocalProviderDiagnostic =
  | { responseObservation: ResponseObservation }
  | { retryObservation: { boundary: 'pi-auto-retry'; attempt: number; plannedDelayMs?: number } };

export type LocalProviderDiagnosticObserver = (data: LocalProviderDiagnostic) => void;
export const LOCAL_PROVIDER_DIAGNOSTIC_OBSERVER = Symbol('cindy.local-provider-diagnostic-observer');

export function observeProviderDiagnostic(observer: LocalProviderDiagnosticObserver | undefined, data: LocalProviderDiagnostic): void {
  try { observer?.(data); } catch { /* Diagnostic consumers cannot affect provider events. */ }
}
const states = new WeakMap<object, { sequence: number; streams: Map<string, { sequence: number; first: boolean }> }>();

/** One bounded state per translator runtime; no per-token event allocations after first content. */
export function observeResponseBoundary(owner: object, scope: string, phase: 'start' | 'content' | 'end',
  boundary: ResponseObservation['boundary'], emit: (value: ResponseObservation) => void,
  model?: string, failed?: boolean): void {
  let state = states.get(owner);
  if (!state) { state = { sequence: 0, streams: new Map() }; states.set(owner, state); }
  const current = state.streams.get(scope);
  if (phase === 'start') {
    if (current) emit({ phase: 'superseded', sequence: current.sequence, boundary });
    if (!current && state.streams.size >= 128) return;
    const sequence = ++state.sequence;
    state.streams.set(scope, { sequence, first: false });
    emit({ phase: 'start', sequence, boundary, ...(model ? { model } : {}) });
  } else if (current && phase === 'content' && !current.first) {
    current.first = true;
    emit({ phase: 'first-content', sequence: current.sequence, boundary });
  } else if (current && phase === 'end') {
    state.streams.delete(scope);
    emit({ phase: 'end', sequence: current.sequence, boundary, ...(model ? { model } : {}), ...(failed === undefined ? {} : { failed }) });
  }
}
