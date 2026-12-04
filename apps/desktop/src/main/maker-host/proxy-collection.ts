import type { ForwardAttemptObserver } from '@cindy/anthropic-compat-proxy';
import { captureEngineTurnOwner, engineObservationEnabled, observationId, observeEngineEvent, observedMeasurement,
  withEngineObservationContext, currentEngineObservationContext, type EngineObservationContext } from '@cindy/maker-core/observability';

/** Authenticated route plus exact host reservation; never nearest-timestamp attribution. */
export function collectProxyAttempt(sessionId: string, bytes: number, original: () => ForwardAttemptObserver | undefined,
  chain: { previous?: string; owner?: EngineObservationContext; attributed?: boolean } = {}): ForwardAttemptObserver | undefined {
  if (!engineObservationEnabled('proxy.request.create')) return original();
  if (!chain.owner) {
    const owner = captureEngineTurnOwner(sessionId);
    chain.owner = owner ?? currentEngineObservationContext();
    chain.attributed = !!owner;
  }
  const owner = chain.owner;
  const parentAttemptId = chain.previous ?? owner?.attemptId;
  const identity = { ...owner, attemptId: observationId(), parentSpanId: parentAttemptId };
  chain.previous = identity.attemptId;
  const observer = withEngineObservationContext(identity, original);
  const started = performance.now();
  let chunks = 0, responseBytes = 0, ended = false;
  observeEngineEvent('proxy.request.create', 'D06', 'proxy.node-http', { layer: 'transport',
    attribution: chain.attributed ? 'single-active-host-reservation' : 'unavailable-or-ambiguous', parentAttemptId: parentAttemptId ?? null },
    [observedMeasurement('physicalAttemptCount', 1, 'count'), observedMeasurement('bodyBytes', bytes, 'bytes')], identity);
  return {
    onSent() { observeEngineEvent('proxy.request.sent', 'D06', 'proxy.node-http', { layer: 'transport', boundary: 'node-request-finish' },
      [observedMeasurement('physicalRequestCount', 1, 'count')], identity); observer?.onSent?.(); },
    onHeaders(status, sse) { observeEngineEvent('proxy.request.headers', 'D06', 'proxy.node-http', { layer: 'transport', status, sse }, [], identity); observer?.onHeaders?.(status,sse); },
    onBodyChunk(count) {
      if (!ended && Number.isSafeInteger(count) && count > 0) { chunks++; responseBytes += count; }
      observer?.onBodyChunk?.(count);
    },
    onEnd(outcome) {
      if (!ended) {
        ended = true;
        observeEngineEvent('proxy.request.end', 'D06', 'proxy.node-http', {
          layer: 'transport', outcome, chunkBoundary: 'node-http-data-buffer-not-sse-or-text',
        }, [observedMeasurement('chunkCount', chunks, 'count'), observedMeasurement('responseBytes', responseBytes, 'bytes'),
          observedMeasurement('duration', performance.now() - started, 'ms')], identity);
      }
      observer?.onEnd?.(outcome);
    },
  };
}
