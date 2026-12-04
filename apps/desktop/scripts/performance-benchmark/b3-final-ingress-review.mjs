// Offline receipt review. Streaming and final snapshots have different Renderer gates.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';
import { s2ProductTerminal } from './s2-turn-audit.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function reviewIngress(attemptBytes, reportBytes, otelBytes) {
  const row = JSON.parse(attemptBytes);
  assert.equal(sha(reportBytes), row.reportSha);
  assert.equal(sha(otelBytes), row.otelSha);
  const report = JSON.parse(reportBytes);
  assert.deepEqual(report.otel.resourceSpans, JSON.parse(otelBytes).resourceSpans);
  const identity = bindIsolatedRecording(
    { attempt: 1, engine: row.engine, stoppedReportId: row.reportId },
    report,
    null,
  );
  const turn = readTurn(identity, report);
  assert.equal(turn.reason, null);
  const spans = report.otel.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  const root = spans.find(
    (s) => s.traceId === identity.traceId && s.spanId === identity.turnSpanId,
  );
  const children = spans.filter(
    (s) => s.traceId === identity.traceId && s.parentSpanId === identity.turnSpanId,
  );
  const sdk = children.filter((s) => s.name === 'agent.sdk_turn.' + row.engine);
  assert(
    sdk.length === 1 &&
      sdk[0].status.code === 1 &&
      row.terminal === 'success' &&
      s2ProductTerminal(turn, root, row.signals) === 'success',
    'unconfirmed-success',
  );
  const count = (name) => {
    const matches = children.filter((s) => s.name === 'agent.ui.' + name);
    return { total: matches.length, ok: matches.filter((s) => s.status?.code === 1).length };
  };
  const streaming = {
    ingress: count('wait_renderer_ingress_receipt'),
    dom: count('wait_dom_commit_receipt'),
  };
  const final = Object.fromEntries(
    [
      'native_attempt_bound',
      'broadcast',
      'settled_row',
      'product_terminal',
      'ambiguous',
      'ingress_receipt',
      'layout_receipt',
    ].map((name) => [name, count('final_' + name)]),
  );
  const missingFinalIngress =
    final.ingress_receipt.total === 0 &&
    final.layout_receipt.total === 0 &&
    final.ambiguous.total === 0 &&
    ['broadcast', 'settled_row', 'product_terminal'].every(
      (k) => final[k].total === 1 && final[k].ok === 1,
    );
  return {
    reportId: row.reportId,
    traceId: identity.traceId,
    turnSpanId: identity.turnSpanId,
    sourceSha256: { attempt: sha(attemptBytes), report: row.reportSha, otel: row.otelSha },
    streaming,
    final,
    streamAndFinalSamePersistId: null,
    coverage: missingFinalIngress
      ? 'main-final-bound-no-final-ingress-receipt'
      : 'see-stage-counts',
    finalIngressMissingCause: null,
    terminalToFinalLayoutBounds: turn.finalReactLayout,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [attempt, report, otel, ...extra] = process.argv.slice(2);
  assert(otel && !extra.length, 'expected attempt.json report.json otel.json');
  const bytes = await Promise.all([attempt, report, otel].map((f) => readFile(f)));
  console.log(JSON.stringify(reviewIngress(...bytes), null, 2));
}
