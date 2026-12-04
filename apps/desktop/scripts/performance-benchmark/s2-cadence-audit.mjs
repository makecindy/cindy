import { hasConfirmedDevCleanup } from './full-desktop-startup-metrics.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditS2Turn } from './s2-turn-audit.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function times(series) {
  assert.deepEqual(
    series.map((x) => x.ordinal),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'incorrect ordinal sequence',
  );
  const stamps = series.map((x) => x.atMs);
  assert.ok(
    stamps.every((x, i) => Number.isFinite(x) && x >= 0 && (!i || x >= stamps[i - 1])),
    'invalid sample clock',
  );
  return stamps;
}

const gaps = (stamps) => stamps.slice(1).map((x, i) => x - stamps[i]);

export function auditCadenceRow(row, requests) {
  const c = row.cadence;
  if (c?.finalRow || 'cadenceWait' in row) {
    assert.equal(row.cadenceWait?.status, 'complete', 'live cadence observation did not complete before deadline');
  }
  assert.ok(
    row.sessionId &&
      row.attemptId &&
      c?.persistId &&
      !c.ambiguous &&
      /^[a-f0-9]{32}$/.test(c.requestKey),
    'unbound renderer identity',
  );
  if ('duplicateIngressOrdinals' in c) assert.equal(c.duplicateIngressOrdinals, 0, 'duplicate ingress ordinal');
  const matching = requests.filter((x) => x.requestId.replaceAll('-', '') === c.requestKey);
  assert.equal(matching.length, 1, 'response identity not unique');
  const [response] = matching;
  assert.ok(
    response.windowAttemptId === row.attemptId &&
      response.engine === row.engine &&
      response.status === 200 &&
      response.closedBeforeFinish === false &&
      Number.isFinite(response.finishedAtMs),
    'response outside completed attempt',
  );
  const writes = times(response.cadenceWrites),
    ingress = times(c.received),
    dom = times(c.visible);
  assert.ok(
    dom.every((time, i) => time >= ingress[i]),
    'DOM precedes observed ingress',
  );
  assert.ok(
    row.ui?.streamCadence &&
      !row.ui.ambiguous &&
      !row.ui.streamCadence.ingressGapOverflow &&
      !row.ui.streamCadence.domGapOverflow,
    'incomplete renderer capture',
  );
  return {
    duplicateIngressOrdinals: c.duplicateIngressOrdinals ?? null,
    engine: row.engine,
    reportId: row.reportId,
    sessionId: row.sessionId,
    attemptId: row.attemptId,
    persistId: c.persistId,
    requestId: response.requestId,
    sourceIntervalsMs: gaps(writes),
    ingressIntervalsMs: gaps(ingress),
    distinctDomIntervalsMs: gaps([...new Set(dom)]),
    ingressToVisibleMs: dom.map((x, i) => x - ingress[i]),
    presentationMs: row.ui.submitToMarkerPresentationMs ?? null,
    finalLayout: row.layout ?? null,
  };
}

export async function verifyCadenceFolder(dir) {
  const hashes = {};
  async function read(name) {
    const bytes = await readFile(path.join(dir, name));
    hashes[name] = sha(bytes);
    return JSON.parse(bytes);
  }
  const startup = await read('report.json'),
    matrix = await read('matrix.json'),
    server = await read('server-receipts.json');
  assert.ok(
    startup.eligible &&
      startup.sourceFingerprint.stable &&
      startup.sourceFingerprint.beforeDigest === startup.sourceFingerprint.afterDigest,
    'Ineligible cadence startup or unstable source fingerprint',
  );
  assert.ok(hasConfirmedDevCleanup(startup), 'Owned dev process cleanup was not confirmed');
  assert.equal(matrix.stage, 'complete');
  assert.deepEqual(
    matrix.rows.map((r) => [r.engine, r.intended]),
    [
      ['pi', 'success'],
      ['claude-code', 'success'],
    ],
  );
  assert.deepEqual(startup.lazyObservation.rows, matrix.rows);
  assert.equal(new Set(server.requests.map((r) => r.requestId)).size, server.requests.length);
  for (const field of ['sessionId', 'attemptId', 'reportId'])
    assert.equal(new Set(matrix.rows.map((r) => r[field])).size, 2);
  const results = [];
  for (const [i, row] of matrix.rows.entries()) {
    const prefix = i + 1 + '-' + row.engine + '-success';
    assert.deepEqual(await read(prefix + '.json'), row);
    const reportName = prefix + '-report.json',
      otelName = prefix + '-otel.json';
    const report = await read(reportName),
      otel = await read(otelName);
    assert.equal(row.reportSha, hashes[reportName]);
    assert.equal(row.otelSha, hashes[otelName]);
    assert.deepEqual(report.otel.resourceSpans, otel.resourceSpans);
    assert.ok(
      !report.partial &&
        report.droppedEvents === 0 &&
        report.otel.droppedSpans === 0 &&
        report.otel.incompleteSpans === 0,
    );
    const turn = auditS2Turn({ ...row, turn: { finalReactLayout: row.layout } }, report, i + 1);
    assert.ok(
      turn.roots === 1 &&
        turn.matchingSdkChildren === 1 &&
        turn.terminal === 'success' &&
        row.dispatch === 'acknowledged' &&
        row.endState?.settled &&
        !row.cleanupStop &&
        !row.controlledStop,
    );
    results.push(auditCadenceRow(row, server.requests));
  }
  return { results, hashes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [dir, out] = process.argv.slice(2);
  assert.ok(dir && out && process.argv.length === 4, 'expected INPUT_DIR NEW_OUTPUT_JSON');
  await writeFile(out, JSON.stringify(await verifyCadenceFolder(dir), null, 2) + '\n', {
    flag: 'wx',
  });
}
