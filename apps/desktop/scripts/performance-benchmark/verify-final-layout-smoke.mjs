import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTurn } from './turn-reply-receipts.mjs';

export async function verifyFinalLayout(dir, lifecycle) {
  const read = (name) => readFile(path.join(dir, name + '.json'));
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const indexBytes = await read('index');
  const index = JSON.parse(indexBytes);
  assert.equal(index.passed, true);
  const cases = lifecycle
    ? ['stable-row', 'changed-recording', 'duplicate-mounted-row']
    : [
        'success',
        'duplicate',
        'cancel',
        'failure',
        'wrong-attempt',
        'wrong-row',
        'missing-attempt',
        'missing-generation',
        'missing-final-snapshot',
        'silent-stop',
        'missing-layout',
        'wrong-instance',
        'duplicate-terminal',
        'previously-completed',
        'foreign-recording',
      ];
  assert.deepEqual(
    index.rows.map((x) => x.scenario),
    cases,
  );
  const hashes = { index: sha(indexBytes) };
  for (const row of index.rows) {
    const bytes = await read(row.scenario);
    const report = JSON.parse(bytes);
    const spans = report.otel.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const roots = spans.filter((s) => s.name === 'task.turn');
    assert.equal(roots.length, 1);
    const [root] = roots;
    const parsed = readTurn(
      {
        attempt: 1,
        engine: 'pi',
        reportId: report.reportId,
        traceId: root.traceId,
        turnSpanId: root.spanId,
      },
      report,
    );
    assert.equal(parsed.reason, null);
    assert.deepEqual(parsed.finalReactLayout, row.bounds);
    const positive = row.scenario === 'success' || row.scenario === 'stable-row';
    assert.equal(row.bounds !== null, positive);
    if (lifecycle) {
      assert.equal(report.otel.droppedSpans, 0);
      assert.equal(report.otel.incompleteSpans, 0);
      const children = spans.filter(
        (s) => s.traceId === root.traceId && s.parentSpanId === root.spanId,
      );
      for (const stage of [
        'broadcast',
        'ingress_receipt',
        'product_terminal',
        'settled_row',
        'layout_receipt',
      ]) {
        assert.equal(
          children.filter((s) => s.name === 'agent.ui.final_' + stage).length,
          stage === 'layout_receipt' && !positive ? 0 : 1,
        );
      }
      assert.deepEqual(
        row.rendererFinalStages,
        (positive ? ['final-ingress', 'final-layout'] : ['final-ingress']).map((stage) => ({
          stage,
          originalRecording: true,
        })),
      );
    }
    if (row.scenario === 'cancel') assert.equal(parsed.terminal, 'cancelled');
    if (row.scenario === 'failure') assert.equal(parsed.terminal, 'failed');
    const otel = JSON.stringify(report.otel);
    for (const value of [
      'fixture-session-beta',
      'fixture-instance',
      'fixture-final-layout',
      'Fixture response.',
      'sessionTurnGeneration',
      'turnAttemptToken',
    ])
      assert(!otel.includes(value));
    hashes[row.scenario] = sha(bytes);
  }
  return { cases: cases.length, withBounds: 1, missing: cases.length - 1, hashes };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [dir, mode] = process.argv.slice(2);
  assert(mode === undefined || mode === '--lifecycle');
  console.log(JSON.stringify(await verifyFinalLayout(dir, mode === '--lifecycle'), null, 2));
}
