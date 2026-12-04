import assert from 'node:assert/strict';
import { constants, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export const historyTraceFile = 'run1-chromium-trace.json';
const rawFile = 'chromium-trace.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function exportBytes(report) {
  const bytes = report.chromium?.artifactBytes;
  assert(/^(GLOBAL|CN)-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(report.reportId) &&
    report.chromium?.exportStatus === 'published' && Number.isSafeInteger(bytes) && bytes > 0,
  'chromium-export-unpublished');
  if (report.chromium.exportStage !== undefined) {
    const {exportStage, nativeFlushMs, copyMs, exportDurationMs} = report.chromium;
    assert(exportStage === 'publish' && [nativeFlushMs,copyMs,exportDurationMs]
      .every(ms => Number.isFinite(ms) && ms >= 0) && nativeFlushMs + copyMs <= exportDurationMs + 0.001,
    'chromium-export-stages');
  }
  return bytes;
}
async function regular(file) {
  const info = await lstat(file);
  assert(info.isFile() && !path.relative(file, await realpath(file)), 'chromium-source-path');
  return info;
}
async function inspect(file, size, parse, browserPid) {
  assert.equal((await regular(file)).size, size, 'chromium-byte-count');
  if (!parse) {
    const hash = createHash('sha256');
    let length = 0;
    for await (const chunk of createReadStream(file)) {
      length += chunk.length;
      assert(length <= size, 'chromium-byte-count');
      hash.update(chunk);
    }
    assert.equal(length, size, 'chromium-byte-count');
    return hash.digest('hex');
  }
  // Use the capture's published byte count, independently of metric-report input limits.
  const bytes = await readFile(file);
  assert.equal(bytes.length, size, 'chromium-byte-count');
  const trace = JSON.parse(bytes);
  assert(Array.isArray(trace.traceEvents) && trace.traceEvents.some(e =>
    typeof e?.name === 'string' && typeof e.ph === 'string' && e.ph.length === 1 &&
    e.ph !== 'M' && Number.isFinite(e.ts) && Number.isFinite(e.pid) && Number.isFinite(e.tid)),
  'chromium-trace-events');
  if (browserPid !== undefined) assert(trace.traceEvents.some(e => e?.ph === 'M'
    && e.name === 'process_name' && e.args?.name === 'Browser' && e.pid === browserPid),
  'chromium-browser-pid');
  return sha(bytes);
}

export async function publishHistoryTrace(sourceDir, ui, report) {
  const bytes = exportBytes(report);
  const source = path.join(sourceDir, rawFile);
  assert.equal(path.basename(sourceDir), report.reportId, 'chromium-report-id');
  const sha256 = await inspect(source, bytes, true);
  const target = path.join(ui, historyTraceFile);
  await copyFile(source, target, constants.COPYFILE_EXCL);
  assert.equal(await inspect(target, bytes, false), sha256, 'chromium-copy-hash');
  return {file: historyTraceFile, owner: path.basename(path.dirname(path.dirname(path.dirname(sourceDir)))),
    reportId: report.reportId, bytes, sha256};
}

// Raw Chromium data is a companion to the history index, never a metric-adapter input.
export async function verifyHistoryTrace(ui, attempt, report, {profileDir, delivery, browserPid} = {}) {
  const c = attempt.chromiumArtifact;
  const bytes = exportBytes(report);
  assert(c?.file === historyTraceFile && c.reportId === attempt.reportId && c.reportId === report.reportId &&
    typeof c.owner === 'string' && /^[a-zA-Z0-9_-]+$/.test(c.owner) && c.bytes === bytes &&
    /^[a-f0-9]{64}$/.test(c.sha256), 'chromium-index-binding');
  if (delivery) {
    const matches = delivery.filter(s => s.file === c.file || s.role === 'chromium-trace');
    assert(matches.length === 1 && matches[0].file === c.file && matches[0].role === 'chromium-trace' &&
      matches[0].sha256 === c.sha256 && matches[0].reportId === c.reportId && matches[0].bytes === bytes,
    'chromium-delivery-binding');
  }
  if (profileDir) {
    const dir = path.join(profileDir, 'owners', c.owner, 'diagnostics', 'performance-traces', c.reportId);
    const ownerReport = path.join(dir, 'report.json');
    await regular(ownerReport);
    assert.equal(sha(await readFile(ownerReport)), attempt.rawSha256, 'chromium-owner-report');
    assert.equal(await inspect(path.join(dir, rawFile), bytes, false), c.sha256, 'chromium-owner-hash');
  }
  assert.equal(await inspect(path.join(ui, c.file), bytes, true, browserPid), c.sha256, 'chromium-delivery-hash');
  return c.sha256;
}

// Independent physical acceptance for one formal packaged history window.
export async function verifyHistoryWindow(uiDir, {runId, asarSha256}) {
  const ui = path.resolve(uiDir), windowDir = path.dirname(ui);
  assert(path.basename(ui) === 'ui' && !path.relative(ui, await realpath(ui)), 'chromium-window-path');
  const jsonFile = async file => {
    await regular(file);
    return JSON.parse(await readFile(file));
  };
  const [launch, cleanup, receipt] = await Promise.all([
    jsonFile(path.join(windowDir, 'launch.json')), jsonFile(path.join(windowDir, 'cleanup.json')),
    jsonFile(path.join(ui, 'receipt.json')),
  ]);
  const readBound = async (name, expected) => {
    const entries = receipt.sources.filter(s => s.file === name);
    assert(entries.length === 1 && (!expected || entries[0].sha256 === expected), 'chromium-window-source-binding');
    const file = path.join(ui, name);
    await regular(file);
    const data = await readFile(file);
    assert.equal(sha(data), entries[0].sha256, 'chromium-window-source-hash');
    return data;
  };
  assert(Array.isArray(receipt.sources), 'chromium-window-sources');
  const index = JSON.parse(await readBound('index.json'));
  const profileDir = path.join(windowDir, 'profile');
  assert(typeof runId === 'string' && runId && /^[a-f0-9]{64}$/.test(asarSha256) &&
    [launch, receipt, index].every(x => x.runId === runId && x.sceneId === 'package-history') &&
    launch.asarSha256 === asarSha256 && Number.isSafeInteger(launch.mainPid) && launch.mainPid > 0 &&
    cleanup.mainExited === true && cleanup.mainPid === launch.mainPid && typeof launch.mainCreatedUtc === 'string' &&
    cleanup.observedCreation === launch.mainCreatedUtc &&
    receipt.mainPid === launch.mainPid && typeof launch.marker === 'string' && launch.marker &&
    receipt.marker === launch.marker && [launch, receipt].every(x => !path.relative(profileDir, x.profileDir)) &&
    receipt.passed === true && index.status === 'passed' && index.attempts?.length === 1,
  'chromium-window-identity');
  const [attempt] = index.attempts;
  assert(attempt.name === 'run1' && attempt.status === 'passed' &&
    /^[a-f0-9]{64}$/.test(attempt.rawSha256) && /^[a-f0-9]{64}$/.test(attempt.otelSha256), 'chromium-window-attempt');
  const report = JSON.parse(await readBound('run1-report.json', attempt.rawSha256));
  assert(report.partial === false, 'chromium-window-partial');
  await readBound('run1-otel.json', attempt.otelSha256);
  const staged = report.chromium?.exportStage !== undefined || cleanup.chromiumScratch !== undefined;
  if (staged) assert(report.chromium?.exportStage === 'publish' && cleanup.chromiumScratch === 'removed',
    'chromium-scratch-publication');
  const sha256 = await verifyHistoryTrace(ui, attempt, report, {profileDir, delivery: receipt.sources,
    browserPid: staged ? launch.mainPid : undefined});
  return {reportId: report.reportId, bytes: attempt.chromiumArtifact.bytes, sha256};
}
