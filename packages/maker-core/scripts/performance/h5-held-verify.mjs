import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { verifyNativeH5 } from './h5-native-verify.mjs';

export function verifyHeldH5(d5, h5, stdio) {
  const base = verifyNativeH5(d5, h5), issues = [...base.issues];
  if (!d5.diagnosticWorkload?.stdioFixtureOverride ||
      d5.diagnosticWorkload.comparisonWithImmediateD5 !== 'unsupported-distinct-diagnostic-load' ||
      h5.fixtureWorkload !== 'diagnostic-stdio-override-not-comparable-to-immediate-D5')
    issues.push('diagnostic-workload-label-missing');
  const tool = d5.samples?.find(s => s.phase === 'tool');
  const starts = stdio.filter(r => r.stage === 'diagnostic-hold-start');
  const ends = stdio.filter(r => r.stage === 'diagnostic-hold-end');
  const writes = stdio.filter(r => r.stage === 'tool-result-write-called');
  const start = starts[0], end = ends[0], write = writes[0];
  if (starts.length !== 1 || ends.length !== 1 || writes.length !== 1 ||
      ![start, end, write].every(r => r?.callId === tool?.callId && Number.isSafeInteger(r.pid) && r.pid > 0 &&
        r.pid === start?.pid && r.rpcId === start?.rpcId && Number.isFinite(r.childMs) && Number.isFinite(r.childEpochMs)) ||
      start?.requestedHoldMs !== 2000 || end?.requestedHoldMs !== 2000 ||
      !start?.diagnosticOnly || !end?.diagnosticOnly ||
      !(end?.actualHoldMs >= 1990) || !(end?.childMs - start?.childMs >= 1990) ||
      Math.abs(end?.actualHoldMs - (end?.childMs - start?.childMs)) > 50 ||
      !(write?.childMs >= end?.childMs) || start?.textBytes !== d5.resultBytes ||
      start?.textSha256 !== d5.fixture?.textSha256 || write?.textBytes !== d5.resultBytes ||
      write?.textSha256 !== d5.fixture?.textSha256) issues.push('held-stdio-receipt-invalid');
  const use = h5.events.find(e => e.stage === 'tool-use' && e.fixtureTool);
  const result = h5.events.find(e => e.stage === 'tool-result' && e.fixtureTool && e.nativeToolUseId === use?.nativeToolUseId);
  if (!Number.isFinite(result?.atMs - use?.atMs) || result.atMs - use.atMs < (end?.actualHoldMs ?? Infinity) - 50)
    issues.push('native-tool-interval-shorter-than-diagnostic-hold');
  const identities = h5.identities ?? [];
  const contained = h5.resourceSamples.filter(s => s.startedAtMs >= (use?.atMs ?? Infinity) &&
    s.endedAtMs <= (result?.atMs ?? -Infinity)).flatMap(s => s.processes.filter(p =>
      p.identityStatus === 'matched' && identities.some(i => i.pid === p.pid && i.createdAt === p.createdAt) &&
      Number.isFinite(p.workingSetBytes)).map(p => ({ pid: p.pid, createdAt: p.createdAt,
        startedAtMs: s.startedAtMs, endedAtMs: s.endedAtMs, workingSetBytes: p.workingSetBytes })));
  if (!contained.length) issues.push('no-resource-read-contained-in-native-tool-interval');
  if (!h5.summary?.processes?.every(p => p.baselineCount > 0 && p.recoveryCount > 0))
    issues.push('baseline-or-idle-coverage-missing');
  return { validHeldPhaseEvidence: issues.length === 0, issues: [...new Set(issues)],
    workload: 'diagnostic-fixed-2s-result-delay-not-comparable-to-immediate-D5',
    baseResourceVerification: base, hold: { requestedMs: start?.requestedHoldMs ?? null,
      actualMs: end?.actualHoldMs ?? null, toolProcessPid: start?.pid ?? null,
      childEpochAnchorIsOSBirthIdentity: false },
    nativeToolInterval: { startedAtMs: use?.atMs ?? null, endedAtMs: result?.atMs ?? null },
    containedReads: contained, sampledWorkingSetMaxBytes: contained.length ? Math.max(...contained.map(r => r.workingSetBytes)) : null,
    nativeHeapBytes: null, periodicCoverage: h5.gaps.length ? 'partial' : 'no-recorded-gaps',
    gapCount: h5.gaps.length,
    boundary: ['sampled-lower-bound-not-instantaneous-peak', 'result-held-before-delivery-not-output-allocation-peak',
      'native-resource-read-bounds-use-one-parent-monotonic-clock', 'child-monotonic-clock-not-subtracted-from-parent',
      'whole-native-process-not-tool-exclusive-memory'] };
}

export async function verifyHeldDirectory(dir) {
  const raw = await Promise.all(['report.json', 'h5-resources.json', 'stdio-events.jsonl']
    .map(name => readFile(path.join(dir, name))));
  const [d5, h5] = raw.slice(0, 2).map(buffer => JSON.parse(buffer));
  const stdio = raw[2].toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const names = ['report.json', 'h5-resources.json', 'stdio-events.jsonl'];
  return { ...verifyHeldH5(d5, h5, stdio), sha256: Object.fromEntries(raw.map((buffer, i) =>
    [names[i], createHash('sha256').update(buffer).digest('hex')])) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('usage: node h5-held-verify.mjs OUTPUT_DIRECTORY');
  const receipt = await verifyHeldDirectory(path.resolve(process.argv[2]));
  console.log(JSON.stringify(receipt, null, 2));
  if (!receipt.validHeldPhaseEvidence) process.exitCode = 1;
}
