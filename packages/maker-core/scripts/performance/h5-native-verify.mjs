import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeNativeH5 } from './h5-native-observation.mjs';
import { verifyHighFrequency } from './h5-highfreq-observation.mjs';

export function verifyNativeH5(d5, observation) {
  const issues = [];
  const tool = d5.samples?.find(s => s.phase === 'tool');
  if (!d5.passed || !d5.cleanupSucceeded || !d5.nativeProcessesExited) issues.push('D5-product-or-cleanup-failed');
  if (JSON.stringify(d5.hashBefore) !== JSON.stringify(d5.hashAfter) ||
      !Object.values(d5.hashBefore ?? {}).every(v => /^[a-f0-9]{64}$/.test(v))) issues.push('source-fingerprint-invalid');
  if (!d5.observation?.enabled || d5.observation.failures?.length) issues.push('observation-callback-failed');
  const result = observation.events?.filter(e => e.stage === 'tool-result' && e.fixtureTool) ?? [];
  if (result.length !== 1 || result[0].callId !== tool?.callId ||
      result[0].sessionInstanceId !== tool?.instanceId || result[0].generation !== tool?.generation ||
      result[0].nativeToolUseId !== tool?.nativeToolUseId || result[0].resultBytes !== tool?.resultReceipt?.bytes)
    issues.push('D5-tool-result-identity-mismatch');
  const expected = d5.resultBytes;
  if (observation.expectedResultBytes !== expected || d5.fixture?.textBytes !== expected)
    issues.push('fixture-bytes-mismatch');
  const writes = tool?.stdio?.filter(row => row.stage === 'tool-result-write-called') ?? [];
  if (writes.length !== 1 || writes[0].callId !== tool?.callId || writes[0].textBytes !== expected ||
      !/^[a-f0-9]{64}$/.test(d5.fixture?.textSha256 ?? '') || writes[0].textSha256 !== d5.fixture.textSha256)
    issues.push('stdio-fixture-proof-mismatch');
  const next = d5.samples?.find(s => s.phase === 'next');
  for (const sample of observation.resourceSamples ?? []) if (sample.stage === 'post-tool-idle' &&
    (!Number.isFinite(next?.sendAt) || sample.endedAtMs > next.sendAt)) issues.push('tool-recovery-overlaps-following-turn');
  const registered = new Set(d5.processes?.map(p => p.pid));
  let lastEnd = -Infinity, lastStart = -Infinity;
  const concurrentReadBounds = observation.samplingMode === 'windows-highfreq-buffered';
  for (const sample of observation.resourceSamples ?? []) {
    if (!Number.isFinite(sample.startedAtMs) || !Number.isFinite(sample.endedAtMs) ||
        sample.endedAtMs < sample.startedAtMs || sample.startedAtMs < lastStart ||
        (!concurrentReadBounds && sample.startedAtMs < lastEnd))
      issues.push('resource-read-bounds-invalid');
    lastEnd = sample.endedAtMs; lastStart = sample.startedAtMs;
    for (const proc of sample.processes ?? []) {
      if (!registered.has(proc.pid)) issues.push('resource-pid-not-registered');
      const identity = observation.identities?.find(p => p.pid === proc.pid);
      if (proc.identityStatus === 'matched' && (!proc.createdAt || proc.createdAt !== identity?.createdAt))
        issues.push('resource-birth-identity-mismatch');
      if (proc.heap?.usedBytes !== null || proc.heap?.totalBytes !== null || proc.heap?.status !== 'not-exposed')
        issues.push('native-heap-boundary-invalid');
    }
  }
  const recomputed = summarizeNativeH5(observation);
  if (JSON.stringify(recomputed) !== JSON.stringify(observation.summary)) issues.push('resource-summary-mismatch');
  if (!observation.resourceSamples?.length) issues.push('native-resource-receipt-missing');
  if (concurrentReadBounds && !verifyHighFrequency(observation).valid) issues.push('highfreq-resource-verification-failed');
  return { validFunctionalEvidence: issues.length === 0, issues: [...new Set(issues)],
    memoryPhaseCoverage: recomputed.status, memoryPhaseIssues: recomputed.issues,
    denominator: recomputed.denominator, nativeHeap: null,
    boundary: 'functional-resource-receipts; sampled maxima only; not formal performance distribution' };
}

export async function verifyDirectory(dir) {
  const d5raw = await readFile(path.join(dir, 'report.json'));
  const h5raw = await readFile(path.join(dir, 'h5-resources.json'));
  const hash = raw => createHash('sha256').update(raw).digest('hex');
  return { ...verifyNativeH5(JSON.parse(d5raw), JSON.parse(h5raw)),
    sha256: { 'report.json': hash(d5raw), 'h5-resources.json': hash(h5raw) } };
}

// Explicitly derived evidence; never replace an original summary or rejection.
export async function reanalyseDirectory(dir) {
  const d5raw = await readFile(path.join(dir, 'report.json'));
  const h5raw = await readFile(path.join(dir, 'h5-resources.json'));
  const d5 = JSON.parse(d5raw), original = JSON.parse(h5raw);
  const derivedSummary = summarizeNativeH5(original);
  const hash = raw => createHash('sha256').update(raw).digest('hex');
  const analysisSource = {};
  for (const name of ['h5-native-verify.mjs', 'h5-native-observation.mjs'])
    analysisSource[name] = hash(await readFile(new URL(name, import.meta.url)));
  return { schemaVersion: 2, purpose: 'offline-derived-H5-analysis-no-new-sampling',
    originalSummary: original.summary, originalSummaryAcceptedByCurrentVerifier: verifyNativeH5(d5, original).validFunctionalEvidence,
    originalStrictVerification: verifyNativeH5(d5, original), derivedSummary,
    derivedVerification: verifyNativeH5(d5, { ...original, summary: derivedSummary }),
    correction: 'stdio-result-bytes-and-SDK-projection-bytes-have-independent-provenance',
    originalFilesRewritten: false, analysisSource,
    sha256: { 'report.json': hash(d5raw), 'h5-resources.json': hash(h5raw) } };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === '--reanalyse'))
    throw Error('usage: node h5-native-verify.mjs OUTPUT_DIRECTORY [--reanalyse]');
  const reanalyse = process.argv[3] === '--reanalyse';
  const result = await (reanalyse ? reanalyseDirectory : verifyDirectory)(path.resolve(process.argv[2]));
  console.log(JSON.stringify(result, null, 2));
  if (!(reanalyse ? result.derivedVerification.validFunctionalEvidence : result.validFunctionalEvidence)) process.exitCode = 1;
}
