import { finalLayoutBounds } from './final-layout-bounds.mjs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const num = (span, key) => {
  const v = span.attributes?.find(a => a.key === key)?.value;
  return v?.doubleValue ?? (v?.intValue === undefined ? null : Number(v.intValue));
};
const stamp = (span, k) => /^\d+$/.test(span?.[k] ?? '') ? BigInt(span[k]) : null;
function elapsed(start, end) {
  return start !== null && end !== null && end >= start ? Number(end - start) / 1e6 : null;
}
export function readTurn(attempt, report) {
  const row = { attempt: attempt.attempt, engine: attempt.engine, terminal: 'unknown',
    reportId: attempt.reportId ?? null, traceId: attempt.traceId ?? null, turnSpanId: attempt.turnSpanId ?? null,
    turnToTerminalMs: null, turnToFirstHostTextMs: null, turnToFirstDomReceiptMs: null,
    finalReactLayout: null, hostStages: null, hostCpuMs: null, reason: null };
  if (!report || typeof attempt.reportId !== 'string' || typeof attempt.traceId !== 'string' ||
      typeof attempt.turnSpanId !== 'string' || report.reportId !== attempt.reportId) return { ...row, reason: 'missing-report-or-id' };
  if (report.partial !== false || report.coverage?.otel?.status !== 'complete' ||
      report.droppedEvents !== 0 || report.otel?.droppedSpans !== 0 || report.otel?.incompleteSpans !== 0)
    return { ...row, reason: 'incomplete-report' };
  if (!Array.isArray(report.otel.resourceSpans) || !report.otel.resourceSpans.every(r => Array.isArray(r?.scopeSpans) &&
      r.scopeSpans.every(s => Array.isArray(s?.spans) && s.spans.every(span => span && typeof span.spanId === 'string'))))
    return { ...row, reason: 'invalid-span-export' };
  const spans = report.otel.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans))
    .filter(s => s.traceId === attempt.traceId);
  const matches = spans.filter(s => s.spanId === attempt.turnSpanId && s.name === 'task.turn');
  if (matches.length !== 1) return { ...row, reason: 'missing-or-ambiguous-turn' };
  const root = matches[0];
  const byId = new Map(spans.map(s => [s.spanId, s]));
  if (byId.size !== spans.length) return { ...row, reason: 'duplicate-span-id' };
  function belongs(s) {
    const visited = new Set();
    while (s && s !== root) {
      if (visited.has(s) || s.name === 'task.turn') return false;
      visited.add(s);
      s = byId.get(s.parentSpanId);
    }
    return s === root;
  }
  const start = stamp(root, 'startTimeUnixNano');
  const end = stamp(root, 'endTimeUnixNano');
  function first(name) {
    const values = spans.filter(s => s.name === name && belongs(s) && s.status?.code === 1 &&
      num(s, 'task.unfinished') !== 1).map(s => elapsed(start, stamp(s, 'endTimeUnixNano'))).filter(x => x !== null);
    return values.length ? Math.min(...values) : null;
  }
  if (num(root, 'task.cancelled') === 1) row.terminal = 'cancelled';
  else if (root.status?.code === 2 && num(root, 'task.cancelled') === 0) row.terminal = 'failed';
  else if (root.status?.code === 1 && num(root, 'task.cancelled') === 0) row.terminal = 'success';
  row.finalReactLayout = finalLayoutBounds(spans.filter(s => s.parentSpanId === root.spanId), row.terminal);
  // Direct receipts only; keep each interval instead of adding overlapping work.
  row.hostStages = {};
  for (const [stage, accepts] of Object.entries({
    preparation: n => n.startsWith('task.prepare.'),
    dispatch: n => n === 'task.session.dispatch',
    toolEvent: n => n.startsWith('agent.tool_event.'),
    toolPersistence: n => n.startsWith('agent.tool_persistence.'),
    database: n => n.startsWith('db.rpc.'),
  })) {
    const receipts = [];
    for (const s of spans) {
      if (!accepts(s.name) || !belongs(s)) continue;
      const begin = stamp(s,'startTimeUnixNano'), finish = stamp(s,'endTimeUnixNano');
      const unfinished = num(s,'task.unfinished') === 1;
      receipts.push({ spanId: s.spanId, startFromTurnMs: elapsed(start,begin), endFromTurnMs: unfinished ? null : elapsed(start,finish),
        durationMs: unfinished ? null : elapsed(begin,finish), outcome: unfinished ? 'unfinished' :
          s.status?.code === 1 ? 'ok' : s.status?.code === 2 ? 'failed' : 'unknown' });
    }
    row.hostStages[stage] = receipts.length ? receipts : null;
  }
  row.turnToTerminalMs = row.terminal === 'unknown' ? null : elapsed(start, end);
  row.turnToFirstHostTextMs = first('agent.wait_first_text');
  row.turnToFirstDomReceiptMs = first('agent.ui.wait_dom_commit_receipt');
  return row;
}

// The driver calls this only with the report returned by stopping this attempt's
// dedicated recording. Nested or concurrent turns cannot be assigned by time.
export function bindIsolatedRecording({ attempt, engine, stoppedReportId, observationKey }, report, ui) {
  const identity = { attempt, engine, reportId: stoppedReportId, traceId: null, turnSpanId: null };
  if (!report || !stoppedReportId || report.reportId !== stoppedReportId) return identity;
  const turns = (report.otel?.resourceSpans ?? []).flatMap(r => (r.scopeSpans ?? [])
    .flatMap(s => s.spans ?? [])).filter(s => s.name === 'task.turn');
  if (turns.length !== 1) return identity;
  const bound = { ...identity, traceId: turns[0].traceId, turnSpanId: turns[0].spanId };
  if (ui && /^[a-f0-9]{32}$/.test(observationKey ?? '') && ui.observationKey === observationKey && ui.attempt === attempt && ui.engine === engine && ui.submitted && !ui.ambiguous) {
    if (ui.streamCadence) bound.stream = { reportId: stoppedReportId, traceId: bound.traceId,
      turnSpanId: bound.turnSpanId, cadence: ui.streamCadence };
    const value = ui.foregroundSampledPresentationMs;
    if (Number.isFinite(value) && value >= 0 && ui.visibleAtDom && ui.focusAtDom && ui.inViewport &&
        ui.visibilityChanges === 0 && [ui.nativeBefore, ui.nativeAfter].every(s => s?.visible && s.focused && !s.minimized))
      bound.foreground = { reportId: stoppedReportId, traceId: bound.traceId, turnSpanId: bound.turnSpanId, ms: value };
  }
  return bound;
}

export function summarize(attempts, reports) {
  const ids = new Set();
  const turns = new Set();
  const counts = {};
  const rows = attempts.map((a, i) => {
    assert(['claude-code', 'codex', 'pi'].includes(a.engine));
    assert(Number.isSafeInteger(a.attempt) && a.attempt > 0 && !ids.has(a.attempt), 'duplicate or invalid attempt');
    ids.add(a.attempt);
    if (a.turnSpanId && a.traceId && a.reportId) {
      const key = JSON.stringify([a.reportId, a.traceId, a.turnSpanId]);
      assert(!turns.has(key), 'same turn assigned to two attempts');
      turns.add(key);
    }
    const row = readTurn(a, reports[i]);
    const stream = a.stream;
    row.streamCadence = row.reason === null && stream && stream.reportId === row.reportId &&
      stream.traceId === row.traceId && stream.turnSpanId === row.turnSpanId ? stream.cadence ?? null : null;
    const front = a.foreground;
    row.submitToForegroundMarkerMs = row.reason === null && front && front.reportId === row.reportId &&
      front.traceId === row.traceId && front.turnSpanId === row.turnSpanId &&
      Number.isFinite(front.ms) && front.ms >= 0 ? front.ms : null;
    const group = counts[a.engine] ??= { attempted: 0, success: 0, failed: 0, cancelled: 0, unknown: 0,
      hostTextReceipts: 0, domReceipts: 0, foregroundReceipts: 0 };
    group.attempted++; group[row.terminal]++;
    if (row.turnToFirstHostTextMs !== null) group.hostTextReceipts++;
    if (row.turnToFirstDomReceiptMs !== null) group.domReceipts++;
    if (row.submitToForegroundMarkerMs !== null) group.foregroundReceipts++;
    return row;
  });
  return { rows, counts };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [manifest, output] = process.argv.slice(2);
  const attempts = JSON.parse(await readFile(manifest, 'utf8'));
  const reports = await Promise.all(attempts.map(async a => {
    if (!a.file) return null;
    try { return JSON.parse(await readFile(path.resolve(path.dirname(manifest), a.file), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
  }));
  await writeFile(output, JSON.stringify(summarize(attempts, reports), null, 2), { flag: 'wx' });
}
