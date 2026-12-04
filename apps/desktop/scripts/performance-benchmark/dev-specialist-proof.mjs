import { hasConfirmedDevCleanup } from './full-desktop-startup-metrics.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { readBoundedJson } from './analyze.mjs';
import { verify as verifyLazy } from './verify-s1-owned-lazy.mjs';
import { auditS2Turn } from './s2-turn-audit.mjs';
import { verifyCadenceFolder } from './s2-cadence-audit.mjs';

export async function devSpecialistProof(file, sha, scene, runId) {
  if (
    !['dev-lazy', 'dev-reply-cadence', 'dev-reply-codex-success'].includes(scene) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId ?? '')
  )
    return;
  const actual = await realpath(file),
    name = path.basename(actual),
    dir = path.dirname(actual);
  const lazy = scene === 'dev-lazy',
    cadence = scene === 'dev-reply-cadence';
  const owner = lazy
    ? 's1-lazy-' + runId
    : 's2-mock-local-' + runId.slice(0, 22) + '-' + (cadence ? 'cad' : 'codex');
  const uiName = name.replace(/-report\.json$/, '.json');
  if (lazy ? name !== 'report.json' : !/^\d+-(pi|claude-code|codex)-success\.json$/.test(uiName))
    return;
  let source;
  if (path.basename(dir) === owner) source = dir;
  else if (path.basename(dir) === scene) source = path.join(path.dirname(path.dirname(dir)), owner);
  else return;
  try {
    const from = async (n) => (await readBoundedJson(path.join(source, n))).value;
    assert.equal((await readBoundedJson(path.join(source, name))).sha256, sha);
    const startup = await from('report.json'),
      c = startup.conditions,
      fp = startup.sourceFingerprint;
    assert.ok(
      startup.eligible &&
        c.mock === true &&
        c.isolated === true &&
        fp.stable,
      'Ineligible isolated mock startup or unstable source fingerprint',
    );
    assert.ok(hasConfirmedDevCleanup(startup), 'Owned dev process cleanup was not confirmed');
    assert.equal(fp.beforeDigest, fp.afterDigest);
    assert.equal(c.sourceFingerprint, fp.beforeDigest);
    assert.match(c.sourceFingerprint, /^[a-f0-9]{64}$/);
    assert.match(c.revision, /^[a-f0-9]{40}$/);
    const build = {
      buildType: 'dev-mock',
      revision: c.revision,
      dirtyFingerprint: fp.beforeDigest,
    };
    if (lazy) {
      for (const n of ['lazy-trace.json', 'lazy-otel.json']) await from(n);
      verifyLazy(
        startup,
        await from('lazy-receipt.json'),
        await readFile(path.join(source, 'lazy-trace.json')),
        await readFile(path.join(source, 'lazy-otel.json')),
      );
      return { scene, verifiedLazy: true, build };
    }
    const matrix = await from('matrix.json'),
      row = await from(uiName),
      i = Number(name.split('-')[0]) - 1;
    assert.equal(uiName, i + 1 + '-' + row.engine + '-success.json');
    assert.equal(matrix.stage, 'complete');
    assert.deepEqual(row, matrix.rows[i]);
    assert.deepEqual(startup.lazyObservation.rows, matrix.rows);
    const prefix = uiName.slice(0, -5),
      report = await readBoundedJson(path.join(source, prefix + '-report.json'));
    const otel = await readBoundedJson(path.join(source, prefix + '-otel.json'));
    assert.equal(row.reportId, report.value.reportId);
    assert.equal(row.reportSha, report.sha256);
    assert.equal(row.otelSha, otel.sha256);
    assert.deepEqual(report.value.otel.resourceSpans, otel.value.resourceSpans);
    assert.ok(
      !report.value.partial &&
        report.value.droppedEvents === 0 &&
        report.value.otel.droppedSpans === 0 &&
        report.value.otel.incompleteSpans === 0,
    );
    const turn = auditS2Turn(
      { ...row, turn: { finalReactLayout: row.layout } },
      report.value,
      i + 1,
    );
    assert.ok(
      turn.roots === 1 &&
        turn.matchingSdkChildren === 1 &&
        turn.terminal === 'success' &&
        row.intended === 'success' &&
        !row.cleanupStop &&
        !row.controlledStop,
    );
    if (cadence) await verifyCadenceFolder(source);
    return {
      scene,
      verifiedReply: true,
      cadence,
      build,
      engine: row.engine,
      attempt: i + 1,
      reportId: row.reportId,
    };
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
}
