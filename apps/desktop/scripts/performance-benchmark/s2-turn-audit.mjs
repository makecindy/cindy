import assert from 'node:assert/strict';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';

// Old successful turns have an independent same-session renderer event. A failed
// root status alone also occurs on undispatched/disposing turns.
export function s2ProductTerminal(turn, root, signals, legacy = false) {
  if (!root || turn.terminal === 'unknown') return null;
  const observed = root.attributes?.some(a => a.key === 'task.terminal_event_observed' &&
    Number(a.value?.doubleValue ?? a.value?.intValue) === 1);
  if (observed) return turn.terminal;
  return legacy && turn.terminal !== 'failed' && signals?.length === 1 && signals[0] === turn.terminal
    ? turn.terminal : null;
}

export function auditS2Turn(row, report, attempt, legacy = false) {
  const spans = report.otel.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
  const identity = bindIsolatedRecording({attempt, engine:row.engine, stoppedReportId:row.reportId},report,null);
  const turn = readTurn(identity, report);
  const children = spans.filter(s => identity.turnSpanId && s.traceId === identity.traceId &&
    s.parentSpanId === identity.turnSpanId);
  const sdk = children.filter(s => s.name === 'agent.sdk_turn.' + row.engine);
  const terminal = sdk.length === 1 ? s2ProductTerminal(turn, spans.find(s => s.traceId===identity.traceId && s.spanId===identity.turnSpanId), row.signals, legacy) : null;
  const layout = terminal === 'success' ? turn.finalReactLayout : null;
  assert.equal(row.terminal, terminal, 'terminal inconsistent with raw same-engine turn');
  assert.deepEqual(row.turn?.finalReactLayout, layout, 'layout inconsistent with raw same-engine turn');
  const roots = spans.filter(s => s.name === 'task.turn').length;
  return {engine:row.engine,intended:row.intended,reportId:row.reportId,terminal,layout,
    roots,matchingSdkChildren:sdk.length,partial:report.partial,incompleteSpans:report.otel.incompleteSpans,
    layoutMarkers:children.filter(s => s.name.startsWith('agent.ui.final_')).map(s=>s.name),
    truncatedAcceptance:spans.some(s=>s.name==='task.input.await_acceptance' &&
      s.attributes?.some(a=>a.key==='cindy.recording_truncated' &&
        (a.value?.boolValue===true || Number(a.value?.intValue??a.value?.doubleValue)===1)))};
}
