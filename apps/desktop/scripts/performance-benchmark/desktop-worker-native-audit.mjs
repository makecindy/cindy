/** Read old owned mock-profile native trace only; writes solely to a brand-new evidence directory. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultIsolatedUserDataDir, isOfficialProductionUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { verifyWorkerDirectory } from './desktop-worker-verify.mjs';
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const evidenceRoot = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const within = (parent, child) => { const r = path.relative(parent, child); return r && !r.startsWith('..') && !path.isAbsolute(r); };
function check(value, code) { if (!value) throw Object.assign(Error(code), { auditCode: code }); }
export function auditCapturedNativeTrace(collected, bytes) {
  check(sha(bytes) === collected.trace.sha256, 'native-trace-sha-mismatch');
  const trace = JSON.parse(bytes);
  check(trace.mode === 'performance' && trace.scope === 'local-desktop', 'native-trace-scope-mismatch');
  check(trace.reportId === collected.trace.reportId && trace.startedAt === collected.trace.startedAt
    && trace.durationMs === collected.trace.durationMs && trace.partial === collected.trace.partial, 'native-recording-identity-mismatch');
  check(Array.isArray(trace.samples) && trace.samples.length >= 3, 'native-points-missing');
  // Object key order is not evidence: the exporter deliberately reorders its whitelist fields.
  const projected = trace.samples.map(s => ({ at: s.at, databaseWorker: s.databaseWorker }));
  check(isDeepStrictEqual(projected, collected.samples), 'exported-worker-points-mismatch');
  check(trace.samples.every(s => Array.isArray(s.processes)
    && s.processes.some(p => p.pid === collected.mainIdentity.pid && p.type === 'Browser')), 'native-main-pid-missing');
  const pointPids = trace.samples.map(s => s.processes.find(p => p.pid === collected.mainIdentity.pid && p.type === 'Browser').pid);
  const threadIds = [...new Set(projected.map(s => s.databaseWorker.threadId))];
  const epochs = [...new Set(projected.map(s => s.databaseWorker.clientEpoch))];
  check(threadIds.length === 1 && Number.isSafeInteger(threadIds[0]) && threadIds[0] > 0
    && epochs.length === 1 && Number.isSafeInteger(epochs[0]) && epochs[0] >= 0, 'native-worker-generation-mismatch');
  const gaps = projected.slice(1).map((s, i) => s.at - projected[i].at);
  check(gaps.every(g => g > 0), 'native-point-order-invalid');
  check(projected[0].at >= trace.startedAt && projected.at(-1).at <= trace.startedAt + trace.durationMs, 'native-window-mismatch');
  let terminalDenominator = { status: 'unavailable', reason: 'historical-resourceCapture-not-recorded', counts: null };
  if (trace.resourceCapture) {
    const c = trace.resourceCapture;
    const keys = ['attempted', 'sampled', 'failed', 'skippedBusy', 'droppedProcesses', 'inFlightAtStop'];
    check(keys.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0), 'native-resource-counter-invalid');
    check(c.attempted === c.sampled + c.failed + c.skippedBusy + c.inFlightAtStop, 'native-resource-counter-denominator-mismatch');
    check(c.sampled === trace.samples.filter(s => !s.resourceQuality || s.resourceQuality.status === 'sampled').length, 'native-resource-sampled-count-mismatch');
    const loss = c.failed + c.skippedBusy + c.droppedProcesses + c.inFlightAtStop > 0;
    check(!loss || trace.partial, 'native-loss-without-partial');
    terminalDenominator = { status: loss ? 'partial' : 'available', reason: loss ? 'native-resource-loss-recorded' : null,
      counts: Object.fromEntries(keys.map(key => [key, c[key]])) };
  }
  return { nativeArtifactVerified: true, exportedPointsVerified: projected.length,
    mainPid: collected.mainIdentity.pid, mainPidInEveryNativePoint: pointPids.every(pid => pid === collected.mainIdentity.pid),
    threadId: threadIds[0], clientEpoch: epochs[0], sourceTracePartial: trace.partial,
    nativeTraceSha256: sha(bytes), terminalDenominator,
    observedTime: { firstOffsetMs: projected[0].at - trace.startedAt, lastOffsetMs: projected.at(-1).at - trace.startedAt,
      spanMs: projected.at(-1).at - projected[0].at, adjacentGapsMs: gaps, declaredRecordingMs: trace.durationMs },
    inferenceLimits: ['point timestamps precede asynchronous Worker reads', 'no new sample or process lifecycle observation',
      'missing historical terminal counters cannot be inferred from cadence or partial=false'] };
}
async function safeDirectory(directory) {
  const s = await lstat(directory); check(s.isDirectory() && !s.isSymbolicLink(), 'profile-directory-link-or-not-directory');
  check((await realpath(directory)).toLowerCase() === path.resolve(directory).toLowerCase(), 'profile-directory-alias');
}
async function findNativeReport(profile, reportId) {
  await safeDirectory(profile);
  const owners = path.join(profile, 'owners'), roots = [profile];
  try {
    await safeDirectory(owners);
    for (const item of await readdir(owners, { withFileTypes: true })) if (item.isDirectory() || item.isSymbolicLink()) {
      const owner = path.join(owners, item.name); await safeDirectory(owner); roots.push(owner);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const matches = [];
  for (const base of roots) {
    let current = base;
    try {
      for (const segment of ['diagnostics', 'performance-traces', reportId]) { current = path.join(current, segment); await safeDirectory(current); }
      const file = path.join(current, 'report.json'), stat = await lstat(file);
      check(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 16 * 1024 * 1024, 'native-report-file-invalid');
      check((await realpath(file)).toLowerCase() === file.toLowerCase(), 'native-report-alias'); matches.push(file);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  check(matches.length === 1, 'unique-owned-native-report-required'); return matches[0];
}
export async function auditDirectory(sourceDirectory, outputDirectory) {
  const source = await realpath(sourceDirectory), out = path.resolve(outputDirectory);
  check(within(evidenceRoot, source) && within(evidenceRoot, out) && !within(source, out) && source !== out, 'audit-evidence-boundary');
  check((await realpath(path.dirname(out))).toLowerCase() === path.dirname(out).toLowerCase(), 'audit-output-parent-alias');
  await mkdir(out);
  const report = { schema: 'cindy-desktop-worker-native-audit-v1', sampleClass: 'historical-functional-read-only-audit',
    passed: false, sourceDirectorySha256: sha(source), newDesktopLaunches: 0, newSamples: 0, modelRequests: 0,
    realAccountSwitchCovered: false, mainExitReobserved: false };
  try {
    await verifyWorkerDirectory(source);
    const rBytes = await readFile(path.join(source, 'report.json')), pBytes = await readFile(path.join(source, 'plan.json'));
    const r = JSON.parse(rBytes), plan = JSON.parse(pBytes);
    check(r.status === 'collected' && r.workload.mock && r.workload.freshProfile, 'source-not-fresh-mock');
    check(/^dbworker_[a-f0-9]{12}$/.test(plan.execution.sandbox), 'unexpected-worker-sandbox');
    check(/^[A-Za-z0-9_-]{1,80}$/.test(r.trace.reportId), 'invalid-report-id');
    const profile = defaultIsolatedUserDataDir(plan.execution.sandbox, 'global');
    check(!isOfficialProductionUserDataDir(profile) && sha(profile.toLowerCase()) === r.mainIdentity.profileSha256
      && r.mainIdentity.profileSha256 === plan.execution.profileSha256, 'owned-profile-binding-mismatch');
    const file = await findNativeReport(profile, r.trace.reportId), bytes = await readFile(file);
    report.sourceReportSha256 = sha(rBytes); report.sourcePlanSha256 = sha(pBytes);
    report.profileSha256 = r.mainIdentity.profileSha256;
    report.native = auditCapturedNativeTrace(r, bytes);
    check(sha(await readFile(file)) === sha(bytes) && sha(await readFile(path.join(source, 'report.json'))) === sha(rBytes)
      && sha(await readFile(path.join(source, 'plan.json'))) === sha(pBytes), 'original-artifact-changed-during-audit');
    report.originalsUnchanged = true; report.passed = true;
  } catch (error) { report.reason = error.auditCode ?? (error.code === 'ENOENT' ? 'historical-artifact-not-available' : 'audit-validation-failed'); }
  report.auditSourceSha256 = sha(await readFile(fileURLToPath(import.meta.url)));
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [source, out, ...extra] = process.argv.slice(2); assert(source && out && !extra.length, 'Expected OWNED_WORKER_EVIDENCE NEW_AUDIT_DIRECTORY');
  const report = await auditDirectory(source, out);
  console.log(JSON.stringify({ passed: report.passed, reason: report.reason, native: report.native, newSamples: 0 }));
  if (!report.passed) process.exitCode = 1;
}
