import type { ResponsesRequestObservation } from '@cindy/anthropic-responses-bridge';
import { currentLocalTrace } from './otel';
import type { DiagnosticSpan, LocalTraceRecording } from './otel';
type Observer = (event: ResponsesRequestObservation) => void;
const owners = new WeakMap<Observer, { recording: LocalTraceRecording; span: DiagnosticSpan }>();

/** Standalone request evidence, not inferred session/turn lineage or an SDK retry relationship. */
export function observeResponsesBridgeRequest(): ((event: ResponsesRequestObservation) => void) | undefined {
  return observeProviderBoundary('responses_request');
}

export function observeProviderBoundary(kind: 'responses_request' | 'chat_request' | 'native_adapter' | 'native_http_headers', linked?: Observer): Observer | undefined {
  try { return beginProviderBoundary(kind, linked); } catch { return undefined; }
}
function beginProviderBoundary(kind: 'responses_request' | 'chat_request' | 'native_adapter' | 'native_http_headers', linked?: Observer): Observer | undefined {
  const recording = currentLocalTrace();
  const owner = linked && owners.get(linked);
  if (linked && owner?.recording !== recording) return;
  const span = recording?.start(`gen_ai.upstream.${kind}`, undefined, true);
  if (!recording || !span) return;
  if (owner?.recording === recording) span.link(owner.span);
  if (kind === 'chat_request' && owner?.recording === recording)
    span.annotate({ 'gen_ai.retry.local_normalization': 1 });
  span.annotate({ 'gen_ai.request_start_observed': kind === 'native_adapter' ? 0 : 1, 'gen_ai.retry.request_link_known': 0,
    'gen_ai.upstream.task_link_known': 0 });
  const started = performance.now();
  let ended = false;
  let headers = false;
  let firstBodyChunk = false;
  let content = false;
  let responseModel: string | undefined;
  const observer: Observer = event => {
    try {
    if (ended || currentLocalTrace() !== recording) return;
    if (event.phase === 'headers' && !headers) {
      headers = true;
      span.annotate({ 'gen_ai.upstream.headers_ms': performance.now() - started,
        'gen_ai.upstream.http_status': event.status });
    } else if (event.phase === 'first-body-chunk' && kind === 'responses_request' && !firstBodyChunk
      && Number.isFinite(event.dispatchToReadMs) && event.dispatchToReadMs >= 0) {
      firstBodyChunk = true;
      span.annotate({ 'gen_ai.upstream.dispatch_to_first_body_chunk_ms': event.dispatchToReadMs });
    } else if (event.phase === 'first-content' && !content) {
      content = true; span.annotate({ 'gen_ai.upstream.first_content_ms': performance.now() - started });
    } else if (event.phase === 'model') {
      // Terminal metadata wins over created metadata; no alias fallback if final is private.
      responseModel = event.model;
    } else if (event.phase === 'end') {
      ended = true;
      const bytes: Record<string, number> = {};
      if (typeof event.requestBodyBytes === 'number' && Number.isSafeInteger(event.requestBodyBytes)
        && event.requestBodyBytes >= 0)
        bytes['gen_ai.upstream.request_body_bytes'] = event.requestBodyBytes;
      if (typeof event.responseBodyBytes === 'number' && Number.isSafeInteger(event.responseBodyBytes)
        && event.responseBodyBytes >= 0)
        bytes['gen_ai.upstream.response_body_bytes'] = event.responseBodyBytes;
      span.annotate(bytes);
      if (responseModel !== undefined) {
        span.model(responseModel, true);
        span.annotate({ [kind === 'native_adapter' ? 'gen_ai.model_source.pi_response_model'
          : kind === 'chat_request' ? 'gen_ai.model_source.upstream_chat' : 'gen_ai.model_source.upstream_responses']: 1 });
      }
      span.end(event.outcome === 'completed', { [`gen_ai.upstream.${event.outcome}`]: 1 });
    }
    } catch { /* Diagnostics cannot alter model output or request completion. */ }
  };
  owners.set(observer, { recording, span });
  return observer;
}
