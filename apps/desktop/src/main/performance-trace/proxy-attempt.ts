import { currentEngineObservationContext } from '@cindy/maker-core/observability';
import { randomUUID } from 'node:crypto';
import { collectionEnabled, collectionFingerprint, metric, observeCollection, captureCollectionScope, withCollectionScope } from './collection-context';
import type { ForwardAttemptObserver } from '@cindy/anthropic-compat-proxy';
import { captureTaskRequestParent } from './task-chain';
import { currentLocalTrace } from './otel';

/** Scalar observations from the real forwarding stream. Payload and credential bytes stay in the proxy. */
export function observeCodexForwardAttempt(
  sessionId: string | undefined,
  threadId: string,
  requestBodyBytes: number,
  declaredStream: boolean,
): ForwardAttemptObserver | undefined {
  try {
    const recording = currentLocalTrace();
    const parent = sessionId && captureTaskRequestParent(sessionId, threadId);
    if ((!collectionEnabled('D11','desktop.stream') && (!recording || !parent)) || !Number.isSafeInteger(requestBodyBytes) || requestBodyBytes < 0)
      return;
    const span = parent && recording ? parent.run(() => recording.start('gen_ai.upstream.responses_request')) : undefined;
    if (!span && !collectionEnabled('D11','desktop.stream')) return;
    const operationId = `proxy:${randomUUID()}`;
    const owner = currentEngineObservationContext();
    const { runId, scenarioId, windowId, ...ownerIdentity } = owner;
    const correlation = { ...ownerIdentity, operationId };
    const scope = { ...captureCollectionScope(), runId: runId ?? undefined, scenarioId: scenarioId ?? undefined, windowId: windowId ?? 'unattributed' };
    const emit: typeof observeCollection = (...args) => withCollectionScope(scope, () => observeCollection(...args));
    const identity = { sessionFingerprint: sessionId ? collectionFingerprint(sessionId) : null, threadFingerprint: collectionFingerprint(threadId), turnIdentity: owner.operationId ?? null, turnIdentityReason: owner.operationId ? null : 'no-unambiguous-host-turn-owner' };
    emit('proxy.stream.start', 'D11', [metric('requestBytes', requestBodyBytes, 'bytes')], { ...identity, declaredStream }, correlation);
    span?.annotate({
      'gen_ai.upstream.task_link_known': 1,
      'gen_ai.request_start_observed': 1,
      'gen_ai.upstream.request_body_bytes': requestBodyBytes,
      'gen_ai.upstream.declared_stream': Number(declaredStream),
    });
    const started = performance.now();
    let bytes = 0,
      first = true,
      ended = false;
    const live = () => !ended && (collectionEnabled('D11','desktop.stream') || currentLocalTrace() === recording);
    return {
      onHeaders(status, sse) {
        if (!live()) return;
        emit('proxy.stream.headers', 'D11', [metric('status', status, 'count')], { sse }, correlation);
        span?.annotate({
          'gen_ai.upstream.http_status': status,
          'gen_ai.upstream.sse_response': Number(sse),
        });
      },
      onBodyChunk(count) {
        if (!live() || !Number.isSafeInteger(count) || count <= 0) return;
        bytes += count;
        if (first) {
          first = false;
          emit('proxy.stream.first-body', 'D11', [metric('elapsed', performance.now()-started, 'ms')], {}, correlation);
          span?.annotate({
            'gen_ai.upstream.dispatch_to_first_body_chunk_ms': performance.now() - started,
          });
        }
      },
      onEnd(outcome) {
        if (!live()) return;
        ended = true;
        emit('proxy.stream.end', 'D11', [metric('bodyBytes', bytes, 'bytes'), metric('elapsed', performance.now()-started, 'ms')], { outcome }, correlation);
        span?.end(undefined, {
          'gen_ai.upstream.response_body_bytes': bytes,
          'gen_ai.upstream.body_end_observed': Number(outcome === 'end'),
          ['gen_ai.upstream.' +
          (outcome === 'end' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed')]: 1,
        });
      },
    };
  } catch {
    return;
  }
}
