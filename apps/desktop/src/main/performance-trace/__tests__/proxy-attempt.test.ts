import { setCollectionSink, captureCollectionScope, setCollectionScope } from '../collection-context';
import { withEngineObservationContext } from '@cindy/maker-core/observability';
import type { PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { afterEach, expect, it } from 'vitest';
import { beginLocalTrace, currentLocalTrace } from '../otel';
import {
  prepareTaskTrace,
  dispatchTaskTrace,
  observeTaskPreparationStage,
  captureTaskInputAcceptanceObserver,
  finishTaskTrace,
} from '../task-chain';
import {
  captureTaskRequestPreparationObserver,
  traceImportedToolCall,
  observeTaskTraceEvent,
  noteTaskReplyBroadcast,
  observeTaskReplyReceipt,
} from '../task-chain';
import { observeCodexForwardAttempt } from '../proxy-attempt';

afterEach(() => {
  currentLocalTrace()?.finish(); setCollectionSink(undefined);
});
const session = { id: 'private-session', instanceId: 'private-instance', agentKind: 'codex' };
function bind() {
  prepareTaskTrace(session, 1);
  dispatchTaskTrace(session);
  observeTaskPreparationStage(session, 1, 'codex_input_conversion', 'start');
  observeTaskPreparationStage(session, 1, 'codex_input_conversion', 'success');
  const capture = captureTaskInputAcceptanceObserver(session, 1)!;
  capture.onReceipt({
    engine: 'codex',
    source: 'codex-turn-start-response',
    outcome: 'accepted',
    nativeInputId: JSON.stringify(['private-thread', 'private-turn']),
  });
  capture.onSettled();
}
it('binds only an accepted native thread and keeps a request under its own task', () => {
  const recording = beginLocalTrace('task-chain');
  bind();
  expect(observeCodexForwardAttempt('wrong', 'private-thread', 10, true)).toBeUndefined();
  expect(observeCodexForwardAttempt(session.id, 'other-thread', 10, true)).toBeUndefined();
  const attempt = observeCodexForwardAttempt(session.id, 'private-thread', 10, true)!;
  expect(attempt).toBeDefined();
  attempt.onHeaders?.(200, true);
  attempt.onBodyChunk?.(4);
  attempt.onBodyChunk?.(6);
  attempt.onEnd?.('end');
  attempt.onEnd?.('error');
  finishTaskTrace(session, 1, { type: 'done', data: {}, source: 'codex' });
  const data = recording.finish(),
    spans = data.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  const requests = spans.filter((s) => s.name === 'gen_ai.upstream.responses_request');
  expect(requests).toHaveLength(1);
  expect(requests[0].parentSpanId).toBe(
    spans.find((s) => s.name === 'agent.sdk_turn.codex')?.spanId,
  );
  expect(requests[0].attributes).toContainEqual({
    key: 'gen_ai.upstream.response_body_bytes',
    value: { doubleValue: 10 },
  });
  expect(requests[0].attributes).toContainEqual({
    key: 'gen_ai.upstream.task_link_known',
    value: { doubleValue: 1 },
  });
  expect(JSON.stringify(data)).not.toMatch(/private-session|private-thread|private-turn/);
});
it('contains callbacks from a previous recording and keeps unfinished requests explicit', () => {
  const old = beginLocalTrace('task-chain');
  bind();
  const attempt = observeCodexForwardAttempt(session.id, 'private-thread', 10, false)!;
  old.finish();
  const next = beginLocalTrace('task-chain');
  attempt.onBodyChunk?.(100);
  attempt.onEnd?.('end');
  expect(next.finish().resourceSpans[0].scopeSpans[0].spans).toHaveLength(0);
});
it('links scalar Pi preparation, authenticated tool bridging and stream batches to their real turn', async () => {
  const recording = beginLocalTrace('task-chain'),
    pi = { ...session, agentKind: 'pi' };
  prepareTaskTrace(pi, 1);
  dispatchTaskTrace(pi);
  const observer = captureTaskRequestPreparationObserver(pi, 1)!;
  observer({
    requestSequence: 1,
    preparationMs: 2,
    payloadBytes: 250,
    messageCount: 3,
    toolCount: 2,
  });
  const event = {
    type: 'tool_use' as const,
    source: 'pi' as const,
    data: { toolUseId: 'private-tool' },
    sessionInstanceId: pi.instanceId,
    sessionTurnGeneration: 1,
  };
  observeTaskTraceEvent(pi, event);
  await traceImportedToolCall(pi.id, 'private-tool', async () => {
    recording.start('agent.mcp.stdio.call')?.end(true);
  });
  await traceImportedToolCall(pi.id, 'unknown-tool', async () => {});
  const text = { ...event, type: 'text' as const, data: { text: 'visible' } };
  noteTaskReplyBroadcast(pi, text, 'row');
  observeTaskReplyReceipt({
    stage: 'stream-commit',
    recordingId: 'report',
    sessionId: pi.id,
    persistId: 'row',
    oldestAgeMs: 20,
    latestAgeMs: 5,
    deltaCount: 3,
    storeBatchCount: 1,
  });
  observeTaskReplyReceipt({
    stage: 'stream-commit',
    recordingId: 'report',
    sessionId: 'another',
    persistId: 'row',
    oldestAgeMs: 20,
    latestAgeMs: 5,
    deltaCount: 3,
    storeBatchCount: 1,
  });
  const spans = recording
    .finish()
    .resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  expect(spans.filter((s) => s.name === 'agent.mcp.http_to_stdio')).toHaveLength(1);
  expect(spans.find((s) => s.name === 'agent.mcp.stdio.call')?.parentSpanId).toBe(
    spans.find((s) => s.name === 'agent.mcp.http_to_stdio')?.spanId,
  );
  const prepared = spans.find((s) => s.name === 'agent.request.prepare_receipt')!;
  expect(prepared.attributes).toContainEqual({
    key: 'agent.request.payload_bytes',
    value: { doubleValue: 250 },
  });
  expect(spans.filter((s) => s.name === 'agent.ui.stream_commit')).toHaveLength(1);
  expect(JSON.stringify(spans)).not.toMatch(/private-tool|private-session/);
});

it('records actual forwarding callbacks without an explicit trace and preserves supplied host ownership', () => {
  const rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  const attempt=withEngineObservationContext({operationId:'native-owner',attemptId:'native-attempt'},()=>observeCodexForwardAttempt('PRIVATE_SESSION','PRIVATE_THREAD',42,true))!;
  attempt.onHeaders?.(200,true);attempt.onBodyChunk?.(4);attempt.onBodyChunk?.(6);attempt.onEnd?.('end');attempt.onEnd?.('end');
  expect(rows.map(e=>e.eventName)).toEqual(['proxy.stream.start','proxy.stream.headers','proxy.stream.first-body','proxy.stream.end']);
  expect(rows[0].attributes?.turnIdentity).toBe('native-owner');expect(rows.every(e=>e.attemptId==='native-attempt')).toBe(true);
  expect(rows.at(-1)?.measurements.find(m=>m.name==='bodyBytes')?.value).toBe(10);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
});

it('pins explicit unknown proxy scope and preserves old window callbacks after a scene switch', () => {
  const previous=captureCollectionScope(),rows:PerformanceObservation[]=[];setCollectionSink(e=>rows.push(e));
  try {
    setCollectionScope({runId:'current-run',scenarioId:'scene-a',windowId:'a'});
    const unknown=withEngineObservationContext({runId:null,scenarioId:null,windowId:null},()=>observeCodexForwardAttempt(undefined,'fixture-thread',1,true))!;
    const old=withEngineObservationContext({runId:'current-run',scenarioId:'scene-a',windowId:'a'},()=>observeCodexForwardAttempt(undefined,'fixture-thread',1,true))!;
    setCollectionScope({runId:'current-run',scenarioId:'scene-b',windowId:'b'});
    unknown.onEnd?.('end');old.onEnd?.('end');
    expect(rows[0].runId).toBeUndefined();expect(rows[0].scenarioId).toBeUndefined();
    expect(rows[2].runId).toBeUndefined();expect(rows[2].scenarioId).toBeUndefined();
    expect(rows[2].attributes?.operationWindowId).toBe('unattributed');
    expect(rows[3].scenarioId).toBe('scene-a');expect(rows[3].attributes?.operationWindowId).toBe('a');
  } finally {setCollectionScope(previous);}
});
