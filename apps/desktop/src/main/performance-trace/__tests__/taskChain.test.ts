import { computePriceQuoteTurnMoney } from '../../usage/turnCostCalculator';
import { TraceLineage } from '../lineage';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { beginLocalTrace, currentLocalTrace, observePiManagerRequest, observeCcManagerRequest, type LocalTraceRecording, type LocalSpan, type LocalTraceData } from '../otel';
import { summarizeTaskTrace } from '../task-summary';
import { prepareTaskTrace, dispatchTaskTrace, finishTaskTrace, observeTaskTraceEvent, captureTaskToolResultObserver,
  captureTaskInputAcceptanceObserver, observeTaskPreparationStage,
  traceSessionDelegation, queueTaskTraceInput, bindTaskTraceInput, disposeTaskTrace,
  providerInitiatedTaskTrace, observeTaskTraceInteraction, bindTaskSettlement, captureTaskSettlement,
  traceTaskToolEventStage, captureRemoteTaskInput, remoteTaskTraceArgs, captureTaskInputStages, observeRemoteMethodSettlement, observeRemoteNativeTurn } from '../task-chain';
import { noteTaskReplyBroadcast, observeTaskReplyReceipt } from '../task-chain';
import { parsePerformanceReplyReceipt } from '../../../shared/performanceReplyReceipt';

const parent = { id: 'private-parent', instanceId: 'instance-parent', agentKind: 'codex', model: 'gpt-6.1-sol' };
const child = { id: 'private-child', instanceId: 'instance-child', agentKind: 'claude-code', model: 'private-model' };
function begin(session = parent, generation = 1) {
  prepareTaskTrace(session, generation); dispatchTaskTrace(session);
}
function event(type: AgentEvent['type'], data: unknown, generation = 1, session = parent) {
  observeTaskTraceEvent(session, { type, data, sessionInstanceId: session.instanceId, sessionTurnGeneration: generation });
}
const done = { type: 'done', data: {} } as AgentEvent;
const spans = (recording: LocalTraceRecording) => recording.finish().resourceSpans[0].scopeSpans[0].spans;
afterEach(() => { currentLocalTrace()?.finish(); });

describe('recording scoped task chain', () => {
  // C4 direct confirmation: a Main receipt is point-in-time, not native processing time.
  it.each(['accepted', 'rejected', 'duplicate', 'conflict', 'wrong-source', 'missing-id', 'missing-conversion'] as const)(
    'keeps SDK input confirmation exact and zero-duration (%s)', scenario => {
      const session = { ...parent, agentKind: scenario === 'rejected' ? 'pi' : 'codex' };
      const recording = beginLocalTrace('task-chain'); begin(session);
      if (scenario !== 'missing-conversion') {
        const stage = session.agentKind === 'pi' ? 'pi_input_conversion' : 'codex_input_conversion';
        observeTaskPreparationStage(session, 1, stage, 'start'); observeTaskPreparationStage(session, 1, stage, 'success');
      }
      const captured = captureTaskInputAcceptanceObserver(session, 1)!;
      expect(captured).toBeDefined();
      const receipt = session.agentKind === 'pi'
        ? { engine: 'pi' as const, source: 'pi-prompt-rpc-response' as const, nativeInputId: 'private-rpc', outcome: 'rejected' as const }
        : { engine: 'codex' as const, source: 'codex-turn-start-response' as const, nativeInputId: 'private-thread-turn', outcome: 'accepted' as const };
      captured.onReceipt(scenario === 'wrong-source' ? { ...receipt, source: 'wrong' } as never
        : scenario === 'missing-id' ? { ...receipt, nativeInputId: '' } : receipt);
      if (scenario === 'duplicate') captured.onReceipt(receipt);
      if (scenario === 'conflict') captured.onReceipt({ ...receipt, nativeInputId: 'other-private-input' });
      captured.onSettled(); finishTaskTrace(session, 1, done);
      const rows = spans(recording), receipts = rows.filter(s => s.name.startsWith('task.sdk_input_confirmation.'));
      if (['wrong-source','missing-id','missing-conversion'].includes(scenario)) expect(receipts).toHaveLength(0);
      else {
        expect(receipts).toHaveLength(1);const r=receipts[0];
        expect(r.parentSpanId).toBe(rows.find(s=>s.name==='task.turn')!.spanId);
        expect(r.startTimeUnixNano).toBe(r.endTimeUnixNano);
        expect(r.status.code).toBe(scenario==='conflict'?0:scenario==='rejected'?2:1);
      }
      expect(JSON.stringify(rows)).not.toMatch(/private-thread-turn|private-rpc|other-private-input/);
    });
  it('does not move late input confirmations into another generation or recording', () => {
    const first=beginLocalTrace('task-chain');begin(parent);
    observeTaskPreparationStage(parent,1,'codex_input_conversion','start');observeTaskPreparationStage(parent,1,'codex_input_conversion','success');
    const old=captureTaskInputAcceptanceObserver(parent,1)!;
    finishTaskTrace(parent,1,done);begin(parent,2);old.onReceipt({engine:'codex',source:'codex-turn-start-response',outcome:'accepted',nativeInputId:'late'});old.onSettled();
    expect(spans(first).filter(s=>s.name.startsWith('task.sdk_input_confirmation.'))).toHaveLength(0);
    const second=beginLocalTrace('task-chain');begin(parent);old.onReceipt({engine:'codex',source:'codex-turn-start-response',outcome:'accepted',nativeInputId:'late-again'});old.onSettled();
    expect(spans(second).filter(s=>s.name.startsWith('task.sdk_input_confirmation.'))).toHaveLength(0);
  });
  it('does not borrow input confirmation from another session instance', () => {
    const recording = beginLocalTrace('task-chain');
    const other = { ...parent, instanceId: 'other-instance' };
    begin(parent); begin(other);
    observeTaskPreparationStage(parent, 1, 'codex_input_conversion', 'start');
    observeTaskPreparationStage(parent, 1, 'codex_input_conversion', 'success');
    const first = captureTaskInputAcceptanceObserver(parent, 1)!;
    const second = captureTaskInputAcceptanceObserver(other, 1)!;
    const receipt = { engine: 'codex' as const, source: 'codex-turn-start-response' as const,
      nativeInputId: 'same-native-id', outcome: 'accepted' as const };
    // Same generation/native ID cannot borrow another instance's successful conversion.
    second.onReceipt(receipt); second.onSettled();
    first.onReceipt(receipt); first.onSettled();
    finishTaskTrace(parent, 1, done); finishTaskTrace(other, 1, done);
    const rows = spans(recording);
    expect(rows.filter(s => s.name === 'task.sdk_input_confirmation.codex')).toHaveLength(1);
    expect(rows.find(s => s.name === 'task.sdk_input_confirmation.codex')!.parentSpanId)
      .toBe(rows.find(s => s.name === 'task.local_input_conversion')!.parentSpanId);
  });
  it('never offers local native input confirmation to Claude, remote or device paths', () => {
    const recording=beginLocalTrace('task-chain');
    for(const s of [{...parent,agentKind:'claude-code'},{...parent,remoteHostId:'remote'},{...parent,agentDeviceId:'device'}]){
      begin(s);expect(captureTaskInputAcceptanceObserver(s,1)).toBeUndefined();
    }recording.finish();
  });

  it.each(['original', 'copied-final', 'copied-settlement', 'copied-terminal', 'invalidated',
    'unbound-done', 'wrong-native-id', 'early', 'background', 'wrong-generation', 'pi'] as const)(
    'binds final layout only to original foreground Codex queue objects (%s)', scenario => {
      const session = { ...parent, agentKind: scenario === 'pi' ? 'pi' : 'codex' };
      const recording = beginLocalTrace('task-chain');
      begin(session);
      const stage = scenario === 'pi' ? 'pi_input_conversion' : 'codex_input_conversion';
      observeTaskPreparationStage(session, 1, stage, 'start');
      observeTaskPreparationStage(session, 1, stage, 'success');
      const capture = captureTaskInputAcceptanceObserver(session, 1)!;
      const nativeId = '["private-thread","private-turn"]';
      const final: AgentEvent = { type: 'text', source: scenario === 'pi' ? 'pi' : 'codex',
        data: { text: 'fixture', isFullText: true, isFinal: true } };
      const terminal: AgentEvent = { type: 'done', source: final.source, data: {} };
      if (scenario === 'early') capture.onNativeEvent?.(final, nativeId);
      capture.onReceipt(scenario === 'pi'
        ? { engine: 'pi', source: 'pi-prompt-rpc-response', nativeInputId: nativeId, outcome: 'accepted' }
        : { engine: 'codex', source: 'codex-turn-start-response', nativeInputId: nativeId, outcome: 'accepted' });
      capture.onSettled();
      if (scenario === 'background') final.turnScope = 'background';
      if (scenario === 'wrong-generation') final.sessionTurnGeneration = 2;
      if (scenario !== 'early') capture.onNativeEvent?.(final, scenario === 'wrong-native-id' ? 'another' : nativeId);
      if (scenario !== 'unbound-done') capture.onNativeEvent?.(terminal, nativeId);
      // The Session stamps the original queue objects before its Main listeners run.
      for (const value of [final, terminal]) {
        value.sessionInstanceId = session.instanceId;
        value.sessionTurnGeneration = 1;
      }
      noteTaskReplyBroadcast(session, scenario === 'copied-final' ? { ...final } : final, 'private-row');
      if (scenario === 'invalidated') capture.onNativeEventInvalidated?.();
      bindTaskSettlement(session, scenario === 'copied-settlement' ? { ...terminal } : terminal, 'private-row');
      finishTaskTrace(session, 1, scenario === 'copied-terminal' ? { ...terminal } : terminal);
      const rows = spans(recording);
      const root = rows.find(s => s.name === 'task.turn')!;
      const marks = rows.filter(s => s.parentSpanId === root.spanId).map(s => s.name);
      const usable = ['native_attempt_bound', 'broadcast', 'settled_row', 'product_terminal']
        .every(name => marks.includes('agent.ui.final_' + name)) && !marks.includes('agent.ui.final_ambiguous');
      expect(usable).toBe(scenario === 'original');
      expect(final.turnAttemptToken).toBeUndefined();
      expect(terminal.turnAttemptToken).toBeUndefined();
      expect(JSON.stringify(rows)).not.toMatch(/private-thread|private-turn|private-row/);
    });

  // D1: ToolSearch can return exclusively tool_reference blocks. The display translator
  // intentionally omits tool_result_full, but still dispatches the native completion.
  it.each([false, true])('ends an undisplayed Claude result at its native receipt (error=%s)', isError => {
    const recording = beginLocalTrace('task-chain'); begin(child);
    const callback = captureTaskToolResultObserver(child, 1)!;
    const toolUseId = 'private-toolsearch';
    observeTaskTraceEvent(child, { type: 'tool_use', data: { toolUseId }, source: 'claude-code',
      sessionInstanceId: child.instanceId, sessionTurnGeneration: 1 });
    callback({ toolUseId, isError, displaySuppressed: true });
    const latestEnd = BigInt(Math.ceil((performance.timeOrigin + performance.now()) * 1e6));
    finishTaskTrace(child, 1, done);
    const rows = spans(recording);
    const tools = rows.filter(s => s.name === 'agent.tool.observed');
    expect(tools).toHaveLength(1);
    expect(tools[0].attributes.map(a => a.key)).not.toContain('task.unfinished');
    expect(tools[0].status.code).toBe(isError ? 2 : 1);
    expect(BigInt(tools[0].endTimeUnixNano)).toBeLessThanOrEqual(latestEnd);
    expect(JSON.stringify(tools)).not.toContain(toolUseId);
  });

  // D1 integration: callback truth must not alter tool duration, leak IDs, or
  // infer success from missing/stale/duplicate results. Cover both arrival orders.
  it.each(['success', 'error', 'before-event', 'duplicate', 'missing', 'stale', 'wrong-parent', 'duplicate-event'] as const)(
    'records exact Claude callback outcome without changing original interval (%s)', scenario => {
      const recording = beginLocalTrace('task-chain'); begin(child);
      const callback = captureTaskToolResultObserver(child, 1)!;
      const id = 'private-tool', parentId = 'private-sidechain';
      const publish = (type: AgentEvent['type']) => observeTaskTraceEvent(child, {
        type, source: 'claude-code', data: { toolUseId: id },
        agentMeta: { parentUuid: parentId },
        sessionInstanceId: child.instanceId, sessionTurnGeneration: 1,
      });
      const result = { toolUseId: id, parentToolUseId: parentId, isError: scenario === 'error' };
      if (scenario === 'before-event') callback(result);
      publish('tool_use'); publish('tool_result_full');
      const receiptUpperBound = BigInt(Math.ceil((performance.timeOrigin + performance.now()) * 1e6));
      if (!['missing', 'before-event'].includes(scenario)) {
        if (scenario === 'stale') { finishTaskTrace(child, 1, done); begin(child, 2); }
        callback(scenario === 'wrong-parent' ? { ...result, parentToolUseId: 'other-parent' } : result);
        if (scenario === 'duplicate') callback(result);
      }
      if (scenario === 'duplicate-event') publish('tool_result_full');
      finishTaskTrace(child, 1, done);
      if (scenario === 'stale') finishTaskTrace(child, 2, done);
      const rows = spans(recording);
      const tool = rows.find(s => s.name === 'agent.tool.observed')!;
      const outcome = rows.find(s => s.name === 'agent.tool.callback_outcome')!;
      expect(outcome.parentSpanId).toBe(tool.spanId);
      expect(outcome.traceId).toBe(tool.traceId);
      expect(outcome.startTimeUnixNano).toBe(tool.endTimeUnixNano);
      expect(outcome.endTimeUnixNano).toBe(tool.endTimeUnixNano);
      expect(BigInt(tool.endTimeUnixNano)).toBeLessThanOrEqual(receiptUpperBound);
      expect(tool.status.code).toBe(0); // Original event has no boolean, unchanged.
      expect(outcome.status.code).toBe(scenario === 'error' ? 2
        : ['success', 'before-event'].includes(scenario) ? 1 : 0);
      expect(JSON.stringify(rows)).not.toMatch(/private-tool|private-sidechain|other-parent/);
    },
  );
  it('never moves a captured Claude callback into a different recording or instance', () => {
    const first = beginLocalTrace('task-chain'); begin(child);
    const previous = captureTaskToolResultObserver(child, 1)!;
    first.finish();
    const recording = beginLocalTrace('task-chain'); begin(child);
    previous({ toolUseId: 'tool', isError: true });
    observeTaskTraceEvent(child, { type: 'tool_use', source: 'claude-code', data: { toolUseId: 'tool' },
      sessionInstanceId: child.instanceId, sessionTurnGeneration: 1 });
    observeTaskTraceEvent(child, { type: 'tool_result_full', source: 'claude-code', data: { toolUseId: 'tool' },
      sessionInstanceId: child.instanceId, sessionTurnGeneration: 1 });
    expect(captureTaskToolResultObserver({ ...child, instanceId: 'different' }, 1)).toBeUndefined();
    finishTaskTrace(child, 1, done);
    expect(spans(recording).find(s => s.name === 'agent.tool.callback_outcome')!.status.code).toBe(0);
  });

  // Test value: a native compaction boundary must carry only a measured interval
  // into the local report; completion-only and background events cannot invent one.
  it('records compaction receipts with source-specific duration provenance', () => {
    const recording = beginLocalTrace('task-chain');
    begin();
    for (const [source, data, turnScope] of [
      ['codex', { durationMs: 120, trigger: 'auto', preTokens: 0 }, undefined],
      ['claude-code', { durationMs: 90, trigger: 'manual', preTokens: 200, postTokens: 20 }, undefined],
      ['pi', { trigger: 'auto' }, undefined],
      ['pi', { durationMs: 999 }, 'background'],
    ] as const) observeTaskTraceEvent(parent, { type: 'compact_boundary', source, data, turnScope,
      sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 });
    finishTaskTrace(parent, 1, done);
    const rows = spans(recording);
    const sdk = rows.find(row => row.name === 'agent.sdk_turn.codex')!;
    const receipts = rows.filter(row => row.name === 'agent.compaction.receipt');
    expect(receipts).toHaveLength(3);
    expect(receipts.every(row => row.parentSpanId === sdk.spanId)).toBe(true);
    expect(receipts[0].attributes).toContainEqual({ key: 'agent.compaction.local_interval_ms', value: { doubleValue: 120 } });
    expect(receipts[1].attributes).toContainEqual({ key: 'agent.compaction.sdk_reported_ms', value: { doubleValue: 90 } });
    expect(receipts[2].attributes).toContainEqual({ key: 'agent.compaction.duration_known', value: { doubleValue: 0 } });
    expect(receipts[2].attributes.some(attribute => attribute.key.endsWith('_ms'))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('private-parent');
  });
  // Test value: the production event pipeline reserves one assistant ID before broadcast;
  // unrelated/empty/stale receipts must never create a visible reply stage or leak IDs.
  it('joins a local assistant reply to exact renderer ingress and DOM receipts', () => {
    const recording = beginLocalTrace('task-chain');
    begin();
    const textEvent = { type: 'text', source: 'codex', data: { text: 'visible reply' },
      sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 } as AgentEvent;
    noteTaskReplyBroadcast(parent, { ...textEvent, data: { text: '\u200b' } }, 'private-empty');
    noteTaskReplyBroadcast(parent, textEvent, 'private-reply');
    observeTaskReplyReceipt({ stage: 'ingress', sessionId: parent.id, persistId: 'unknown' });
    observeTaskReplyReceipt({ stage: 'dom-commit', sessionId: parent.id,
      persistId: 'private-reply', rendererLagMs: 3 });
    observeTaskReplyReceipt({ stage: 'ingress', sessionId: parent.id, persistId: 'private-reply' });
    observeTaskReplyReceipt({ stage: 'ingress', sessionId: parent.id, persistId: 'private-reply' });
    observeTaskReplyReceipt({ stage: 'dom-commit', sessionId: parent.id,
      persistId: 'private-reply', rendererLagMs: 3 });
    finishTaskTrace(parent, 1, done);
    const rows = spans(recording);
    const root = rows.find(row => row.name === 'task.turn')!;
    const stages = rows.filter(row => row.name.startsWith('agent.ui.'));
    expect(stages.map(row => row.name)).toEqual([
      'agent.ui.wait_renderer_ingress_receipt', 'agent.ui.wait_dom_commit_receipt',
    ]);
    expect(stages.every(row => row.parentSpanId === root.spanId)).toBe(true);
    expect(stages[1].attributes).toContainEqual({ key: 'agent.ui.renderer_lag_ms', value: { doubleValue: 3 } });
    expect(JSON.stringify(rows)).not.toMatch(/private-reply|private-empty|visible reply/);
  });

  it('rejects malformed renderer receipts and never infers a turn from a missing ID', () => {
    expect(parsePerformanceReplyReceipt({ stage: 'ingress', sessionId: 's', persistId: 'p', text: 'secret' })).toBeNull();
    expect(parsePerformanceReplyReceipt({ stage: 'dom-commit', sessionId: 's', persistId: 'p', rendererLagMs: -1 })).toBeNull();
    expect(parsePerformanceReplyReceipt({ stage: 'ingress', sessionId: 's\nsecret', persistId: 'p' })).toBeNull();
    const recording = beginLocalTrace('task-chain');
    begin();
    noteTaskReplyBroadcast(parent, { type: 'text', data: { text: ' ' },
      sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 } as AgentEvent, 'p');
    observeTaskReplyReceipt({ stage: 'ingress', sessionId: parent.id, persistId: 'p' });
    finishTaskTrace(parent, 1, done);
    expect(spans(recording).some(row => row.name.startsWith('agent.ui.'))).toBe(false);
  });
  // T09: link explicit remote method receipts without pretending they are model terminals.
  it('links remote method settlement and strips untrusted context for old peers', () => {
    const request = { op: 'call', method: 'send', taskTraceContext: { secret: 'private' } };
    const old = remoteTaskTraceArgs('maker:remote-agent:v1', [request], false);
    expect(old.args[0]).not.toHaveProperty('taskTraceContext');
    const outgoing = beginLocalTrace('task-chain');
    const sent = remoteTaskTraceArgs('maker:remote-agent:v1', [request], true);
    sent.finish(true);
    const source = spans(outgoing)[0];
    const incoming = beginLocalTrace('task-chain');
    const finish = observeRemoteMethodSettlement((sent.args[0] as Record<string, unknown>).taskTraceContext);
    finish(); finish();
    const target = spans(incoming);
    expect(target).toHaveLength(1);
    expect(target[0].name).toBe('task.remote.method_settlement');
    expect(target[0].status.code).toBe(0);
    expect(target[0].traceId).not.toBe(source.traceId);
    expect(target[0].links).toEqual([{ traceId: source.traceId, spanId: source.spanId }]);
    expect(JSON.stringify(target)).not.toContain('private');
  });
  // T06 unit: acceptance consumes an input before asynchronous snapshot work;
  // later work must retain that input, not borrow the next turn or recording.
  it('retains exact acceptance input through consumption and rejects stale recording', async () => {
    const r = beginLocalTrace('task-chain');
    queueTaskTraceInput(parent.id, 'first', true);
    const stage = captureTaskInputStages(parent.id, 'first');
    prepareTaskTrace(parent, 1); bindTaskTraceInput(parent.id, 'first');
    queueTaskTraceInput(parent.id, 'second', true);
    const error = new Error('snapshot failed');
    await expect(stage('snapshot_begin', () => Promise.reject(error))).rejects.toBe(error);
    const absent = captureTaskInputStages(parent.id, 'absent');
    await expect(absent('snapshot_begin', () => Promise.resolve(42))).resolves.toBe(42);
    await expect(stage('user_write', async () => {
      await Promise.resolve();
      currentLocalTrace()?.start('agent.persistence.json_encode')?.end(true);
      return 7;
    })).resolves.toBe(7);
    const all = spans(r), waits = all.filter(s => s.name === 'task.input.await_acceptance');
    const captured = all.filter(s => s.name === 'task.input.acceptance.snapshot_begin');
    expect(captured).toHaveLength(1);
    expect(captured[0].parentSpanId).toBe(waits[0].spanId);
    const write = all.find(s => s.name === 'task.input.acceptance.user_write')!;
    const encoding = all.find(s => s.name === 'agent.persistence.json_encode')!;
    expect(write.parentSpanId).toBe(waits[0].spanId);
    expect(encoding.parentSpanId).toBe(write.spanId);
    expect(encoding.traceId).toBe(write.traceId);
    const next = beginLocalTrace('task-chain');
    await expect(stage('snapshot_begin', () => Promise.resolve(43))).resolves.toBe(43);
    expect(spans(next)).toHaveLength(0);
  });
  // T09 unit: older peers must see the original argument arity and option
  // value even when we briefly prepared optional diagnostics for a new peer.
  it.each(['recording', 'capability'] as const)('restores queued input arguments after %s changes', change => {
    for (const args of [
      ['s', { clientId: 'x' }],
      ['s', { clientId: 'x' }, undefined],
      ['s', { clientId: 'x' }, { sendAtMs: 42 }],
    ]) {
      const r = beginLocalTrace('task-chain');
      const old = remoteTaskTraceArgs('maker:input:enqueue', args, false);
      expect(old.args).toStrictEqual(args);
      const send = remoteTaskTraceArgs('maker:input:enqueue', args, true);
      expect(send.args[2]).toHaveProperty('taskTraceContext');
      if (change === 'recording') r.finish();
      send.beforeSend(change !== 'capability');
      expect(send.args).toStrictEqual(args);
      send.finish(false); r.finish();
    }
  });
  // T07 unit: a completed tool is removed from the active map before its result
  // is delivered. Exact IDs must still link the right tool under concurrent ordering.
  it('links out-of-order and combined tool deliveries without guessing a missing ID', () => {
    const r = beginLocalTrace('task-chain'); begin();
    event('tool_use', { toolUseId: 'a' }); event('tool_use', { toolUseId: 'b' });
    event('tool_result_full', { toolUseId: 'b' });
    for (const data of [{ toolUseId: 'b' }, { toolUseIds: ['a', 'b', 'a'] }, {}]) {
      traceTaskToolEventStage(parent, { type: 'tool_result', data,
        sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 }, 'delivery_submit', () => {});
    }
    event('tool_result_full', { toolUseId: 'a' }); finishTaskTrace(parent, 1, done);
    const all = spans(r), tools = all.filter(s => s.name === 'agent.tool.observed');
    const stages = all.filter(s => s.name === 'agent.tool_event.delivery_submit');
    expect(stages[0].links).toEqual([{ traceId: tools[0].traceId, spanId: tools[0].spanId }]);
    expect(stages[1].links).toHaveLength(2);
    expect(new Set(stages[1].links?.map(l => l.spanId))).toEqual(new Set(tools.map(s => s.spanId)));
    expect(stages[2].links).toBeUndefined();
  });
  // T09 unit: only explicit validated peer context links independent recordings;
  // old peers, scoped identities and stale captures must not inherit a trace.
  it.each(['enqueue', 'steer'])('links explicit same-account remote %s without importing peer time or payload', operation => {
    const outgoing = beginLocalTrace('task-chain');
    const sent = remoteTaskTraceArgs(`maker:input:${operation}`, [child.id, { clientId: 'exact' }], true);
    sent.finish(true);
    const source = spans(outgoing).find(s => s.name === 'task.remote.dispatch')!;
    const incoming = beginLocalTrace('task-chain');
    queueTaskTraceInput(child.id, 'exact', true);
    captureRemoteTaskInput(sent.args[2], true)(child.id, 'exact');
    prepareTaskTrace(child, 1); bindTaskTraceInput(child.id, 'exact'); dispatchTaskTrace(child);
    finishTaskTrace(child, 1, done);
    const turn = spans(incoming).find(s => s.name === 'task.turn')!;
    expect(turn.links).toContainEqual({ traceId: source.traceId, spanId: source.spanId });
    expect(turn.traceId).not.toBe(source.traceId);
    expect(Object.keys((sent.args[2] as { taskTraceContext: object }).taskTraceContext).sort())
      .toEqual(['spanId', 'traceId', 'version']);
  });
  it.each(['old-peer', 'scoped', 'invalid', 'stale'] as const)('does not link %s remote context', mode => {
    const opts = { taskTraceContext: { version: 1, traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) } };
    const first = beginLocalTrace('task-chain');
    const wire = mode === 'old-peer' ? remoteTaskTraceArgs('maker:input:enqueue', ['s', {}, opts], false).args[2]
      : mode === 'invalid' ? { taskTraceContext: { ...opts.taskTraceContext, timestamp: 123 } } : opts;
    const bind = captureRemoteTaskInput(wire, mode !== 'scoped');
    if (mode === 'stale') first.finish();
    const r = mode === 'stale' ? beginLocalTrace('task-chain') : first;
    queueTaskTraceInput(child.id, 'exact', true); bind(child.id, 'exact');
    prepareTaskTrace(child, 1); bindTaskTraceInput(child.id, 'exact'); dispatchTaskTrace(child);
    finishTaskTrace(child, 1, done);
    expect(spans(r).find(s => s.name === 'task.turn')?.links).toBeUndefined();
    expect(opts.taskTraceContext.traceId).toBe('a'.repeat(32)); // stripping never mutates caller input
  });
  // T07 unit: missing/stale provenance and remote projections must not invent
  // a local stage on the currently active turn. The callback still runs once.
  it('requires exact local live provenance for tool pipeline stages', () => {
    const r = beginLocalTrace('task-chain'); begin();
    const original: AgentEvent = { type: 'tool_result_full', data: {},
      sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 };
    let calls = 0;
    const invoke = (e: AgentEvent, s = parent) => traceTaskToolEventStage(s, e,
      'delivery_submit', () => ++calls);
    for (const patch of [{ sessionInstanceId: 'other' }, { sessionTurnGeneration: undefined },
      { sessionTurnGeneration: 99 }, { hostProjection: true as const }, { runtimeRecovery: true as const },
      { turnScope: 'background' as const }, { type: 'text' as const }]) invoke({ ...original, ...patch });
    traceTaskToolEventStage({ ...parent, agentDeviceId: 'remote' }, original, 'prepare', () => ++calls);
    expect(invoke(original)).toBe(9);
    finishTaskTrace(parent, 1, done);
    expect(invoke(original)).toBe(10);
    expect(spans(r).filter(s => s.name.startsWith('agent.tool_event.'))).toHaveLength(1);
    expect(invoke(original)).toBe(11); // recording disabled still executes business work
  });
  // T03 unit: only explicit Pi terminal response metadata can label a response span.
  it('exports Pi responseModel provenance separately from the configured model', () => {
    const r = beginLocalTrace(); begin();
    for (const phase of ['start', 'end']) observeTaskTraceEvent(parent, { type: 'status', source: 'pi',
      sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1,
      data: { responseObservation: { phase, sequence: 1, boundary: 'pi-assistant-message',
        ...(phase === 'end' ? { model: 'gpt-6.1-astra' } : {}) } } });
    finishTaskTrace(parent, 1, done);
    const response = spans(r).find(s => s.name === 'gen_ai.assistant_message.pi')!;
    expect(response.attributes).toContainEqual({ key: 'gen_ai.response.model', value: { stringValue: 'gpt-6.1-astra' } });
    expect(response.attributes).toContainEqual({ key: 'gen_ai.model_source.pi_response_model', value: { doubleValue: 1 } });
  });

  // T04/T05 unit: replayed generation must not count inclusive native-child usage twice;
  // a genuine continuation generation remains a separate delta, while links do not split money.
  it('counts terminal replay once and continuation deltas separately without adding native child totals', async () => {
    const r = beginLocalTrace(); begin();
    const terminal = { type: 'done', data: { usage: { inputTokens: 10, outputTokens: 2 } } } as AgentEvent;
    event('agent_task_update', { taskId: 'native', status: 'running', usage: { totalTokens: 999 } });
    event('agent_task_update', { taskId: 'native', status: 'completed', usage: { totalTokens: 999 } });
    finishTaskTrace(parent, 1, terminal); begin(parent, 1); finishTaskTrace(parent, 1, terminal);
    begin(parent, 2); finishTaskTrace(parent, 2, terminal);
    const summary = summarizeTaskTrace(r.finish());
    expect(summary.reduce((n, s) => n + s.turns, 0)).toBe(2);
    expect(summary.reduce((n, s) => n + (s.inputTokens ?? 0), 0)).toBe(20);
  });
  // T04 unit: price changes with identical amount still require a distinct provenance revision.
  it('exports quote fingerprints and replaces an equal-amount pricing revision without charging twice', () => {
    const r = beginLocalTrace(); begin(); finishTaskTrace(parent, 1, done);
    bindTaskSettlement(parent, { ...done, sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 }, 'priced');
    const settle = captureTaskSettlement(parent.id, 'priced');
    const tokens = { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheCreateTokens: 0 };
    for (const [inputPerMtok, outputPerMtok] of [[2, 8], [3, 7]]) {
      const money = computePriceQuoteTurnMoney(tokens, { providerId: 'private', modelId: 'private',
        source: 'gateway', currency: 'USD', approximate: false, inputPerMtok, outputPerMtok })!;
      settle(money); settle(money);
    }
    const result = r.finish();
    expect(result.priceSnapshots).toHaveLength(2);
    expect(new Set(result.priceSnapshots!.map(s => s.fingerprint)).size).toBe(2);
    expect(summarizeTaskTrace(result)[0].billing[0].amount).toBeCloseTo(0.01);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  // T07 unit: native automatic review is paired by review ID, not treated as human/CPU time.
  it('pairs automatic reviews on the exact tool and leaves missing starts unknown', () => {
    const r = beginLocalTrace(); begin(); event('tool_use', { toolUseId: 'exec' });
    for (const [phase, reviewId] of [['start', 'a'], ['end', 'missing'], ['end', 'a']])
      observeTaskTraceEvent(parent, { type: 'status', source: 'codex', sessionInstanceId: parent.instanceId,
        sessionTurnGeneration: 1, data: { guardianObservation: { phase, reviewId,
          toolUseId: 'exec', providerDurationMs: 42, rationale: 'private-reason' } } });
    finishTaskTrace(parent, 1, done);
    const result = spans(r); const review = result.filter(s => s.name === 'agent.approval.automatic');
    expect(review).toHaveLength(1);
    expect(review[0].parentSpanId).toBe(result.find(s => s.name === 'agent.tool.observed')!.spanId);
    expect(review[0].attributes).toContainEqual({ key: 'tool.provider_review_ms', value: { doubleValue: 42 } });
    expect(JSON.stringify(result)).not.toContain('private-reason');
  });

  // T09 unit: exact-anchor checkpoint roundtrip must link, never parent or use session/title guesses.
  it('restores only a matching unexpired checkpoint as a cross-recording link', () => {
    const saved = new TraceLineage(undefined, () => 1000);
    const old = beginLocalTrace('task-chain', saved);
    queueTaskTraceInput(child.id, 'exact-anchor', true);
    const source = spans(old).find(s => s.name === 'task.input.await_acceptance')!;
    const json = JSON.stringify(saved.snapshot());
    expect(json).not.toMatch(/private-child|exact-anchor/);
    const loaded = new TraceLineage(JSON.parse(json), () => 1001);
    const next = beginLocalTrace('task-chain', loaded);
    prepareTaskTrace(child, 2); bindTaskTraceInput(child.id, 'wrong-anchor'); dispatchTaskTrace(child);
    finishTaskTrace(child, 2, done);
    prepareTaskTrace(child, 3); bindTaskTraceInput(child.id, 'exact-anchor'); dispatchTaskTrace(child);
    finishTaskTrace(child, 3, done);
    const turns = spans(next).filter(s => s.name === 'task.turn');
    expect(turns.every(s => !s.parentSpanId)).toBe(true);
    expect(turns[0].links).toBeUndefined();
    expect(turns[1].links).toEqual([{ traceId: source.traceId, spanId: source.spanId }]);
    expect(loaded.snapshot().entries).toHaveLength(0);
    expect(new TraceLineage(JSON.parse(json), () => 86402000).snapshot().entries).toHaveLength(0);
  });

  // T02 unit: native retry notices must not invent HTTP requests, expose errors or use remote clocks.
  it.each([false, true])('records a retry receipt with explicit controller timing (SSH=%s)', remote => {
    const session = { ...parent, ...(remote ? { remoteHostId: 'private-device' } : {}) };
    const r = beginLocalTrace(); begin(session);
    observeTaskTraceEvent(session, { type: 'status', source: 'claude-code',
      sessionInstanceId: session.instanceId, sessionTurnGeneration: 1,
      data: { retryObservation: { boundary: 'claude-api-retry', attempt: 2,
        plannedDelayMs: 1000, error: 'private-error' } } });
    finishTaskTrace(session, 1, done);
    const result = spans(r); const receipts = result.filter(s => s.name === (remote ? 'gen_ai.retry.notice_received' : 'gen_ai.retry.notice'));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].attributes).toContainEqual({
      key: 'gen_ai.retry.request_link_known', value: { doubleValue: 0 } });
    expect(JSON.stringify(result)).not.toContain('private-error');
  });

  // T05: two explicitly accepted messages must not silently overwrite the first parent.
  it('keeps the first accepted origin and links subsequent accepted inputs', () => {
    const r = beginLocalTrace();
    queueTaskTraceInput(parent.id, 'a', true); queueTaskTraceInput(parent.id, 'b', true);
    prepareTaskTrace(parent, 1); bindTaskTraceInput(parent.id, 'a'); bindTaskTraceInput(parent.id, 'b');
    dispatchTaskTrace(parent); finishTaskTrace(parent, 1, done);
    const result = spans(r); const inputs = result.filter(s => s.name === 'task.input.await_acceptance');
    const turn = result.find(s => s.name === 'task.turn')!;
    expect(turn.parentSpanId).toBe(inputs[0].spanId);
    expect(turn.links).toEqual([{ traceId: inputs[1].traceId, spanId: inputs[1].spanId }]);
  });
  // T07: compare only same-process monotonic clocks; never subtract remote clock values.
  it.each([true, false])('records local event delivery latency only with matching clock origin (%s)', matches => {
    const r = beginLocalTrace(); begin();
    const diagnosticTiming = { origin: performance.timeOrigin + (matches ? 0 : 1), receivedAt: performance.now() };
    observeTaskTraceEvent(parent, { type: 'tool_use', source: 'codex', sessionInstanceId: parent.instanceId,
      sessionTurnGeneration: 1, data: { toolUseId: 'exec', diagnosticTiming } });
    observeTaskTraceEvent(parent, { type: 'tool_result_full', source: 'codex', sessionInstanceId: parent.instanceId,
      sessionTurnGeneration: 1, data: { toolUseId: 'exec', diagnosticTiming } });
    finishTaskTrace(parent, 1, done);
    const tool = spans(r).find(s => s.name === 'agent.tool.observed')!;
    expect(tool.attributes.filter(a => a.key.endsWith('_delivery_ms'))).toHaveLength(matches ? 2 : 0);
  });
  // T04 unit: Claude uses usageSegments outside usage; cumulative SDK totals must not be billed twice.
  it.each([true, false])('exports Claude turn segments with truthful completeness (%s)', complete => {
    const r = beginLocalTrace(); begin();
    finishTaskTrace(parent, 1, { type: 'done', source: 'claude-code', data: {
      usage: { input_tokens: 99999 }, usageSegmentsComplete: complete,
      usageSegments: [{ id: 'receipt', inputTokens: 10, outputTokens: 3, cacheReadTokens: 4, cacheCreateTokens: 0 }],
    } });
    const result = summarizeTaskTrace(r.finish())[0];
    expect(result.inputTokens).toBe(complete ? 10 : undefined);
    expect(result.outputTokens).toBe(complete ? 3 : undefined);
    expect(result.usageComplete).toBe(complete);
  });
  // T04 unit: exported accounting must replace revisions and retain unknown prices, not invent zero.
  it('summarizes terminal deltas once, replaces currency revisions and keeps unrelated work separate', () => {
    const r = beginLocalTrace(); begin();
    const terminal = { type: 'done', data: { usage: { inputTokens: 10, outputTokens: 2,
      segmentsComplete: true, segments: [{ id: 'receipt', inputTokens: 10, outputTokens: 2 }] } } } as AgentEvent;
    finishTaskTrace(parent, 1, terminal);
    bindTaskSettlement(parent, { ...terminal, sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 }, 'message');
    const settle = captureTaskSettlement(parent.id, 'message');
    settle({ amount: 1, currency: 'USD', kind: 'value-estimate' });
    settle({ amount: 2, currency: 'CNY', kind: 'value-estimate', approximate: true });
    begin(parent, 2); finishTaskTrace(parent, 2, done);
    const result = summarizeTaskTrace(r.finish());
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ turns: 1, inputTokens: 10, outputTokens: 2, unsettledTurns: 0,
      billing: [{ currency: 'CNY', estimate: true, amount: 2, approximate: true }] });
    expect(result[1]).toMatchObject({ unsettledTurns: 1, billing: [], usageComplete: false });
    expect(result[1].inputTokens).toBeUndefined();
  });
  // T02/T03 unit: distinguish response stream timing from unobservable request start.
  it('records explicit Claude response provenance and closes missing response terminals truthfully', () => {
    const r = beginLocalTrace(); begin();
    const emit = (phase: string, sequence: number) => observeTaskTraceEvent(parent, {
      type: 'status', source: 'claude-code', sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1,
      data: { responseObservation: { phase, sequence, boundary: 'claude-response-stream', model: 'claude-sonnet-4-6' } },
    });
    emit('start', 1); emit('first-content', 1); emit('end', 1); emit('start', 2);
    finishTaskTrace(parent, 1, done);
    const result = spans(r); const streams = result.filter(s => s.name === 'gen_ai.response_stream.claude');
    expect(streams).toHaveLength(2);
    expect(streams[0].attributes).toContainEqual({ key: 'gen_ai.response.model', value: { stringValue: 'claude-sonnet-4-6' } });
    expect(streams[0].attributes).toContainEqual({ key: 'gen_ai.request_start_observed', value: { doubleValue: 0 } });
    expect(streams[1].attributes).toContainEqual({ key: 'task.unfinished', value: { doubleValue: 1 } });
  });
  // T04 unit: equal numeric amounts in different currencies are different ledger revisions.
  it('does not discard a currency correction as a duplicate billing snapshot', () => {
    const r = beginLocalTrace(); begin(); finishTaskTrace(parent, 1, done);
    bindTaskSettlement(parent, { ...done, sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 }, 'message');
    const settle = captureTaskSettlement(parent.id, 'message');
    settle({ amount: 1, currency: 'USD', kind: 'value-estimate' });
    settle({ amount: 1, currency: 'CNY', kind: 'value-estimate' });
    expect(spans(r).filter(s => s.name.startsWith('task.billing.')).map(s => s.name))
      .toEqual(['task.billing.snapshot.USD', 'task.billing.snapshot.CNY']);
  });
  it.each([0, 1234, -1, NaN, Infinity])('keeps valid provider timing separate from observed duration: %s', (duration) => {
    const r = beginLocalTrace(); begin();
    event('tool_use', { toolUseId: 'command' });
    event('tool_result_full', { toolUseId: 'command', isError: false, providerDurationMs: duration });
    event('tool_result', { toolUseIds: ['command'] });
    finishTaskTrace(parent, 1, done);
    const result = spans(r).filter(s => s.name === 'agent.tool.observed');
    expect(result).toHaveLength(1);
    const attr = result[0].attributes.find(a => a.key === 'tool.provider_execution_ms');
    if (Number.isFinite(duration) && duration >= 0) expect(attr?.value.doubleValue).toBe(duration);
    else expect(attr).toBeUndefined();
  });
  it('records ledger revisions under the exact completed turn, not a later turn or recording', () => {
    const r = beginLocalTrace(); begin(); finishTaskTrace(parent, 1, done);
    bindTaskSettlement(parent, { ...done, sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 }, 'private-message');
    const settle = captureTaskSettlement(parent.id, 'private-message'); begin(parent, 2);
    const value = { amount: 0.2, kind: 'value-estimate', currency: 'USD', approximate: true };
    settle(value); settle(value); settle({ ...value, amount: 0.3 }); finishTaskTrace(parent, 2, done);
    const result = spans(r); const bills = result.filter(s => s.name === 'task.billing.snapshot.USD');
    expect(bills).toHaveLength(2); expect(new Set(bills.map(s => s.parentSpanId)).size).toBe(1);
    expect(bills[0].parentSpanId).toBe(result.find(s => s.name === 'task.turn')?.spanId);
    expect(JSON.stringify(result)).not.toContain('private-message');
    const next = beginLocalTrace(); settle({ ...value, amount: 10 }); expect(spans(next)).toHaveLength(0);
  });
  it('records deduplicated usage receipts without treating requested Codex model as response identity', () => {
    const r = beginLocalTrace(); begin();
    const segment = { id: 'secret-receipt', model: 'gpt-6.1-sol', inputTokens: 10, outputTokens: 7,
      reasoningTokens: 4, costUsd: 0.01, complete: true };
    finishTaskTrace(parent, 1, { type: 'done', data: { usage: { promptTokens: 10, completionTokens: 7, segments: [segment, segment] } } });
    const result = spans(r); const receipts = result.filter(s => s.name === 'gen_ai.usage.receipt');
    expect(receipts).toHaveLength(1);
    expect(receipts[0].attributes.some(a => a.key === 'gen_ai.response.model')).toBe(false);
    expect(receipts[0].attributes).toContainEqual({ key: 'gen_ai.usage.output_tokens', value: { doubleValue: 7 } });
    expect(JSON.stringify(result)).not.toContain('secret-receipt');
  });
  it('closes each queued acceptance wait once and connects an ordinary queued turn', () => {
    const r = beginLocalTrace(); queueTaskTraceInput(child.id, 'input', true); queueTaskTraceInput(child.id, 'input', true);
    prepareTaskTrace(child, 1); bindTaskTraceInput(child.id, 'input'); dispatchTaskTrace(child); finishTaskTrace(child, 1, done);
    const result = spans(r); const wait = result.filter(s => s.name === 'task.input.await_acceptance');
    expect(wait).toHaveLength(1); expect(wait[0].status.code).toBe(1);
    expect(result.find(s => s.name === 'task.turn')?.parentSpanId).toBe(wait[0].spanId);
  });
  it('pairs parallel tools independently, ignores duplicate projections, exports no content or business IDs', () => {
    const r = beginLocalTrace(); begin();
    event('tool_use', { toolUseId: 'secret-a', toolName: 'secret-tool', input: { token: 'secret-content' } });
    event('tool_use', { toolUseId: 'secret-b' });
    event('tool_use', { toolUseId: 'secret-a' });
    event('tool_result_full', { toolUseId: 'secret-b', isError: true });
    event('tool_result_full', { toolUseId: 'secret-a', isError: false, fullText: 'secret-result' });
    event('tool_result', { toolUseIds: ['secret-a', 'secret-b'] });
    event('text', { text: 'secret-output' });
    finishTaskTrace(parent, 1, done);
    const result = spans(r); const tools = result.filter(s => s.name === 'agent.tool.observed');
    expect(tools).toHaveLength(2); expect(tools.map(t => t.status.code)).toEqual([2, 1]);
    expect(new Set(result.map(s => s.traceId)).size).toBe(1);
    expect(result.every(s => !s.parentSpanId || result.some(p => p.spanId === s.parentSpanId))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/secret-|private-|instance-/);
    expect(JSON.stringify(result)).toContain('gpt-6.1-sol');
  });
  it('connects direct dispatch and separately queued messages to their exact source turn', async () => {
    const r = beginLocalTrace(); begin();
    await traceSessionDelegation(parent.id, async () => {
      begin(child); event('text', {}, 1, child); finishTaskTrace(child, 1, done);
      queueTaskTraceInput(child.id, 'queued-a');
      return { ok: true };
    });
    event('text', {}); finishTaskTrace(parent, 1, done);
    begin(parent, 2);
    await traceSessionDelegation(parent.id, async () => {
      queueTaskTraceInput(child.id, 'queued-b'); return { ok: true };
    });
    finishTaskTrace(parent, 2, done);
    for (const [generation, anchor] of [[2, 'queued-a'], [3, 'queued-b']] as const) {
      prepareTaskTrace(child, generation); bindTaskTraceInput(child.id, anchor); dispatchTaskTrace(child);
      event('text', {}, generation, child); finishTaskTrace(child, generation, done);
    }
    const result = spans(r);
    const dispatches = result.filter(s => s.name === 'task.session.dispatch');
    expect(dispatches).toHaveLength(2);
    const children = result.filter(s => s.name === 'task.turn' && s.parentSpanId);
    expect(children.map(s => s.parentSpanId)).toEqual([dispatches[0].spanId, dispatches[0].spanId, dispatches[1].spanId]);
    expect(children[0].traceId).toBe(children[1].traceId);
    expect(children[2].traceId).not.toBe(children[0].traceId);
    expect(JSON.stringify(result)).not.toContain('private-model');
  });
  it('does not reuse queue context or accept old async work in a new recording', async () => {
    const old = beginLocalTrace(); begin();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const work = traceSessionDelegation(parent.id, async () => {
      queueTaskTraceInput(child.id, 'same-anchor'); await gate;
      begin(child); return { ok: true };
    });
    old.finish(); const next = beginLocalTrace(); release(); await work;
    prepareTaskTrace(child, 2); bindTaskTraceInput(child.id, 'same-anchor'); dispatchTaskTrace(child);
    finishTaskTrace(child, 2, done);
    const result = spans(next);
    expect(result.filter(s => s.name === 'task.turn')).toHaveLength(1);
    expect(result.find(s => s.name === 'task.turn')?.parentSpanId).toBeUndefined();
  });
  it('clears an inherited queue-drain context when the accepted message has no matching dispatch', async () => {
    const r = beginLocalTrace(); begin();
    await traceSessionDelegation(parent.id, async () => {
      prepareTaskTrace(child, 1); bindTaskTraceInput(child.id, 'unrelated-user-input'); dispatchTaskTrace(child);
      finishTaskTrace(child, 1, done); return { ok: true };
    });
    finishTaskTrace(parent, 1, done);
    expect(spans(r).filter(s => s.name === 'task.turn').every(s => !s.parentSpanId)).toBe(true);
  });
  it('separates reported model from configuration and does not mark ambiguous tool summaries successful', () => {
    const r = beginLocalTrace(); begin(); event('tool_use', { toolUseId: 'a' });
    event('tool_result', { toolUseIds: ['a'], summary: 'failed' });
    finishTaskTrace(parent, 1, { ...done, agentMeta: { model: 'gpt-6.1-astra', secret: 'private-token' } });
    const result = spans(r);
    expect(result.find(s => s.name === 'agent.tool.observed')?.status.code).toBe(0);
    expect(result.find(s => s.name === 'agent.sdk_turn.codex')?.attributes).toEqual(expect.arrayContaining([
      { key: 'gen_ai.request.model', value: { stringValue: 'gpt-6.1-sol' } },
    ]));
    expect(JSON.stringify(result)).not.toContain('private-token');
    expect(result.some(s => s.attributes.some(a => a.key === 'gen_ai.response.model'))).toBe(false);
  });
  it('keeps late terminal events and native background completion away from a newer turn', () => {
    const r = beginLocalTrace(); begin();
    event('agent_task_update', { taskId: 'native-private', status: 'running' });
    finishTaskTrace(parent, 1, done); begin(parent, 2);
    finishTaskTrace(parent, 1, { type: 'error', data: {} });
    observeTaskTraceEvent(parent, { type: 'agent_task_update', data: { taskId: 'native-private', status: 'completed' },
      turnScope: 'background', sessionInstanceId: parent.instanceId, sessionTurnGeneration: 1 });
    event('text', {}, 2); finishTaskTrace(parent, 2, done);
    const result = spans(r);
    expect(result.filter(s => s.name === 'task.turn').map(s => s.status.code)).toEqual([1, 1]);
    expect(result.find(s => s.name === 'agent.native_task')?.status.code).toBe(1);
  });
  it('records cancellation and unfinished tools without pretending they completed successfully', () => {
    const r = beginLocalTrace(); begin(); event('tool_use', { toolUseId: 'unfinished' });
    finishTaskTrace(parent, 1, { type: 'done', data: { status: 'cancelled' } });
    const result = spans(r);
    expect(result.find(s => s.name === 'task.turn')?.attributes).toContainEqual({ key: 'task.cancelled', value: { doubleValue: 1 } });
    expect(result.find(s => s.name === 'agent.tool.observed')?.status.code).toBe(2);
  });
  it('pairs interaction waits without storing request content and propagates dispatch errors unchanged', async () => {
    const r = beginLocalTrace(); begin();
    observeTaskTraceInteraction(parent, 'private-request', true);
    observeTaskTraceInteraction(parent, 'private-request', true);
    observeTaskTraceInteraction(parent, 'private-request', false);
    const failure = new Error('private-error');
    await expect(traceSessionDelegation(parent.id, async () => { throw failure; })).rejects.toBe(failure);
    finishTaskTrace(parent, 1, done);
    const result = spans(r);
    expect(result.filter(s => s.name === 'agent.interaction.wait')).toHaveLength(1);
    expect(result.find(s => s.name === 'task.session.dispatch')?.status.code).toBe(2);
    expect(JSON.stringify(result)).not.toMatch(/private-request|private-error/);
  });
  it('handles undispatched failure, instance disposal and provider initiated turns', () => {
    const r = beginLocalTrace(); prepareTaskTrace(parent, 1); finishTaskTrace(parent, 1);
    providerInitiatedTaskTrace(parent, 2); event('agent_task_update', { taskId: 'bg', status: 'running' }, 2);
    disposeTaskTrace(parent);
    const result = spans(r);
    expect(result.filter(s => s.name.startsWith('agent.sdk_turn'))).toHaveLength(1);
    expect(r.finish().incompleteSpans).toBe(0);
  });
  it('does not invent turns when recording begins mid-task; truncates actually observed live spans', () => {
    const r = beginLocalTrace(); event('text', {}); event('tool_use', { toolUseId: 'mid-task' });
    begin(child); const result = spans(r);
    expect(result.filter(s => s.name === 'task.turn')).toHaveLength(1);
    expect(r.finish().incompleteSpans).toBe(3);
    expect(result.filter(s => s.attributes.some(a => a.key === 'cindy.recording_truncated'))).toHaveLength(3);
  });
});

// SSH RPC observation must remain local-time, payload-free and recording-scoped.
it('records remote handler duration without manufacturing remote timestamps', () => {
  const recording=beginLocalTrace('task-chain');
  const finish=observePiManagerRequest('pi/ensure');
  expect(observePiManagerRequest('private/custom/path')).toBeUndefined();
  finish?.({ok:true,remoteHandlerDurationMs:12});
  const rows=spans(recording);
  expect(rows).toHaveLength(1);
  expect(rows[0].name).toBe('task.ssh.pi_manager.ensure');
  expect(rows[0].attributes).toContainEqual({key:'ssh.remote_handler_ms',value:{doubleValue:12}});
  const next=beginLocalTrace('task-chain');
  finish?.({ok:true,remoteHandlerDurationMs:99});
  expect(spans(next)).toHaveLength(0);
});

// SSH has a local translator; DeviceLink projections do not establish this provenance.
it.each(['ssh','device'] as const)('records only locally translated response boundaries for %s', transport => {
  const session={...parent,...(transport==='ssh'?{remoteHostId:'private-host'}:{agentDeviceId:'private-device'})};
  const recording=beginLocalTrace('task-chain');begin(session);
  for(const phase of ['start','first-content','end']) {
    observeTaskTraceEvent(session,{type:'status',source:'pi',sessionInstanceId:session.instanceId,sessionTurnGeneration:1,
      data:{responseObservation:{boundary:'pi-assistant-message',sequence:1,phase}}});
  }
  finishTaskTrace(session,1,done);
  const rows=spans(recording);const response=rows.filter(s=>s.name==='gen_ai.assistant_message.pi_received');
  expect(response).toHaveLength(transport==='ssh'?1:0);
  if(transport==='ssh') {
    expect(response[0].attributes).toContainEqual({key:'gen_ai.request_start_observed',value:{doubleValue:0}});
    expect(response[0].attributes).toContainEqual({key:'task.remote_receipt',value:{doubleValue:1}});
    expect(response[0].parentSpanId).toBe(rows.find(s=>s.name==='agent.sdk_turn.codex')?.spanId);
  }
  expect(JSON.stringify(rows)).not.toContain('private-host');
});

// Native identity callbacks, unlike method settlement, establish exact execution ownership.
it.each([true,false])('links explicit native execution and marks missing terminal (%s)', hasTerminal => {
  const recording=beginLocalTrace('task-chain');
  const link={version:1,traceId:'a'.repeat(32),spanId:'b'.repeat(16)};
  const observer=observeRemoteNativeTurn(link)!;
  const turn=observer.onAccepted({engine:'codex',threadId:'private-native-thread',turnId:'private-native-turn'})!;
  turn.onEvent({type:'tool_use',source:'codex',data:{toolUseId:'tool-1'}});
  turn.onEvent({type:'tool_result',source:'codex',data:{toolUseId:'tool-1',isError:false}});
  if(hasTerminal)turn.onEvent({type:'done',source:'codex',data:{}});
  turn.onClosed();
  const data=recording.finish();const rows=data.resourceSpans[0].scopeSpans[0].spans;
  const root=rows.find(s=>s.name==='task.native_turn.codex')!;
  expect(root.links).toEqual([{traceId:link.traceId,spanId:link.spanId}]);
  expect(root.status.code).toBe(hasTerminal?1:0);
  expect(data.skippedObservations?.native_terminal_unobserved).toBe(hasTerminal?undefined:1);
  expect(rows.filter(s=>s.name==='agent.tool.observed')).toHaveLength(1);
  expect(JSON.stringify(data)).not.toContain('private-native');
});
it('does not migrate a native observer into a later recording and counts identity gaps',()=>{
  const first=beginLocalTrace('task-chain');
  const observer=observeRemoteNativeTurn({version:1,traceId:'a'.repeat(32),spanId:'b'.repeat(16)})!;
  observer.onUnavailable?.('capacity');expect(first.finish().skippedObservations?.native_identity_capacity).toBe(1);
  const next=beginLocalTrace('task-chain');
  expect(observer.onAccepted({engine:'codex',threadId:'thread',turnId:'turn'})).toBeUndefined();
  expect(spans(next)).toHaveLength(0);
});
it('records CC method timing with fixed names and no reverse-request observation',()=>{
  const recording=beginLocalTrace('task-chain');
  observeCcManagerRequest('query/send')?.({ok:true,remoteHandlerDurationMs:3});
  expect(observeCcManagerRequest('oauth/refresh')).toBeUndefined();
  expect(spans(recording).map(s=>s.name)).toEqual(['task.ssh.cc_manager.send']);
});

it('does not report an explicit failed native done as successful execution',()=>{
  const recording=beginLocalTrace('task-chain');
  const observer=observeRemoteNativeTurn({version:1,traceId:'a'.repeat(32),spanId:'b'.repeat(16)})!;
  const turn=observer.onAccepted({engine:'codex',threadId:'t',turnId:'u'})!;
  turn.onEvent({type:'done',source:'codex',data:{status:'failed'}});turn.onClosed();
  expect(spans(recording).find(s=>s.name==='task.native_turn.codex')?.status.code).toBe(2);
});

it('links exact Claude terminal-only merged inputs without duplicating task summary',()=>{
  const old=beginLocalTrace('task-chain');const stale=observeRemoteNativeTurn({version:1,traceId:'c'.repeat(32),spanId:'d'.repeat(16)})!;old.finish();
  const recording=beginLocalTrace('task-chain');
  const owner=observeRemoteNativeTurn({version:1,traceId:'a'.repeat(32),spanId:'b'.repeat(16)})!;
  const other=observeRemoteNativeTurn({version:1,traceId:'e'.repeat(32),spanId:'f'.repeat(16)})!;
  const forged={onAccepted:()=>undefined};
  const terminal=owner.onAccepted({engine:'claude-code',threadId:'private-session',turnId:'private-result',coveragePhase:'terminal-only'},{linkedObservations:[other,other,stale,forged]})!;
  terminal.onEvent({type:'done',data:{usageSegments:[{id:'receipt',inputTokens:7,outputTokens:1,complete:true}],usageSegmentsComplete:true}} as AgentEvent);terminal.onClosed();
  const data=recording.finish();const rows=data.resourceSpans[0].scopeSpans[0].spans;
  const root=rows.find(s=>s.name==='task.native_terminal.claude-code')!;
  expect(root.links).toHaveLength(2);expect(rows.some(s=>s.name==='task.turn'||s.name==='agent.wait_first_text')).toBe(false);
  expect(JSON.stringify(data)).not.toContain('private-session');expect(JSON.stringify(root.attributes)).toContain('task.coverage_terminal_only');
  expect(summarizeTaskTrace(data)).toHaveLength(0);
});

// B4: the report may sum directly measured host-path intervals, but overlapping
// child IO and unrelated/remote work must never become invented Cindy overhead.
it('unions observed host intervals per owning turn and leaves the rest unclassified', () => {
  const row = (name: string, id: string, parentId: string | undefined, start: number, end: number): LocalSpan => ({
    traceId: 'a'.repeat(32), spanId: id, ...(parentId ? { parentSpanId: parentId } : {}), name,
    kind: 0, startTimeUnixNano: String(start * 1_000_000), endTimeUnixNano: String(end * 1_000_000),
    attributes: [], status: { code: 1 },
  });
  const all = [
    row('task.turn', 'turn-1', undefined, 0, 100),
    row('task.prepare.permission', 'prepare', 'turn-1', 5, 30),
    row('db.rpc.query', 'db', 'prepare', 10, 20),
    row('agent.tool_event.delivery_submit', 'delivery', 'turn-1', 50, 80),
    row('agent.tool.observed', 'external-tool', 'turn-1', 80, 100),
    row('task.turn', 'turn-2', 'turn-1', 20, 120),
    row('task.prepare.channel', 'other-prepare', 'turn-2', 40, 50),
  ];
  const data: LocalTraceData = { resourceSpans: [{ resource: { attributes: [] },
    scopeSpans: [{ scope: { name: 'test' }, spans: all }] }], droppedSpans: 0, incompleteSpans: 0 };
  const summary = summarizeTaskTrace(data)[0];
  expect(summary.timing).toEqual({ turnWallMsSum: 200, observedHostPathMsSum: 65,
    unclassifiedMsSum: 135, classification: 'partial' });
  expect(summary.turns).toBe(2);
});
