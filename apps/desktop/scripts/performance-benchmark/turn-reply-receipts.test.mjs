import assert from 'node:assert/strict';
import test from 'node:test';
import { bindIsolatedRecording, summarize } from './turn-reply-receipts.mjs';
const attr = (key, value) => ({ key, value: { doubleValue: value } });
function span(name, spanId, parentSpanId, end, code = 1, attributes = []) {
  return { name, traceId: 'fixture', spanId, parentSpanId, startTimeUnixNano: '1000000',
    endTimeUnixNano: String(end * 1000000), status: { code }, attributes };
}
function report(outcome) {
  const spans = [
    span('task.turn','one',null,12,outcome === 'failed' ? 2 : 1,[attr('task.cancelled', Number(outcome === 'cancelled'))]),
    span('agent.wait_first_text','text','one',4,outcome === 'success' ? 1 : 2,
      outcome === 'success' ? [] : [attr('task.unfinished',1)]),
    span('task.turn','two','one',8), span('agent.ui.wait_dom_commit_receipt','other','two',3),
  ];
  if (outcome === 'success') spans.push(span('agent.ui.wait_dom_commit_receipt','dom','one',6));
  return { reportId: outcome, partial: false, droppedEvents: 0, coverage: { otel: { status: 'complete' } },
    otel: { droppedSpans: 0, incompleteSpans: 0, resourceSpans: [{ scopeSpans: [{ spans }] }] } };
}
for (const engine of ['claude-code', 'codex', 'pi']) {
  test(engine + ': terminal denominators, sibling isolation and nulls', () => {
    const states = ['success', 'failed', 'cancelled', 'unknown'];
    const attempts = states.map((reportId,i) => ({ attempt:i+1, engine, reportId, traceId:'fixture', turnSpanId:'one' }));
    const {rows,counts} = summarize(attempts, states.map(s => s === 'unknown' ? null : report(s)));
    assert.deepEqual(rows.map(r=>r.terminal),states);
    assert.deepEqual(rows.map(r=>r.turnToFirstDomReceiptMs),[5,null,null,null]);
    assert.deepEqual(rows.map(r=>r.turnToFirstHostTextMs),[3,null,null,null]);
    assert.deepEqual(rows.map(r=>r.turnToTerminalMs),[11,11,11,null]);
    assert.deepEqual(counts[engine], { attempted:4, success:1, failed:1, cancelled:1, unknown:1,
      hostTextReceipts:1, domReceipts:1, foregroundReceipts:0 });
    assert.throws(() => summarize([attempts[0], {...attempts[0],attempt:8}], [report('success'),report('success')]));
  });
}

test('isolated-recording join requires one turn, same driver scope and native foreground samples', () => {
  const r = report('success');
  const attempt = { attempt:1, engine:'pi', stoppedReportId:'success', observationKey:'a'.repeat(32) };
  const native = { visible:true, focused:true, minimized:false };
  const ui = { ...attempt, submitted:true, ambiguous:false, visibleAtDom:true, focusAtDom:true, inViewport:true,
    visibilityChanges:0, nativeBefore:native, nativeAfter:native, foregroundSampledPresentationMs:4 };
  assert.equal(bindIsolatedRecording(attempt,r,ui).turnSpanId,null);
  r.otel.resourceSpans[0].scopeSpans[0].spans = r.otel.resourceSpans[0].scopeSpans[0].spans.filter(s=>s.spanId!=='two');
  const join = (a,u) => summarize([bindIsolatedRecording(a,r,u)],[r]).rows[0].submitToForegroundMarkerMs;
  assert.equal(join(attempt,ui),4);
  assert.equal(join(attempt,{...ui,attempt:2}),null);
  assert.equal(join(attempt,{...ui,observationKey:'b'.repeat(32)}),null);
  assert.equal(join(attempt,{...ui,nativeAfter:{...native,focused:false}}),null);
  assert.equal(join({...attempt,stoppedReportId:'other'},ui),null);
});


test('B4 retains failed/unfinished direct boundaries and excludes nested turns', () => {
  const r = report('failed');
  r.otel.resourceSpans[0].scopeSpans[0].spans.push(span('task.prepare.local_preflight','pre','one',4,2),
    span('agent.tool_event.prepare','foreign','two',4),span('db.rpc.test','db','one',8,0,[attr('task.unfinished',1)]));
  const [row] = summarize([{attempt:1,engine:'pi',reportId:'failed',traceId:'fixture',turnSpanId:'one'}],[r]).rows;
  assert.deepEqual(row.hostStages.preparation,[{spanId:'pre',startFromTurnMs:0,endFromTurnMs:3,durationMs:3,outcome:'failed'}]);
  assert.equal(row.hostStages.toolEvent,null);
  assert.equal(row.hostStages.database[0].durationMs,null);
  assert.equal(row.hostCpuMs,null);
});
