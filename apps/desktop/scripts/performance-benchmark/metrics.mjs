/** Offline numeric projection only: never retain report text, paths, profiles or arbitrary labels. */
import { desktopOtherCoverage, positiveOther } from './desktop-other-coverage.mjs';
export const PROCESS_TYPES = ['main', 'renderer', 'gpu', 'utility', 'other'];
export const OPERATION_LABELS = ['companion.entry.read', 'composer.submit.prepare', 'composer.submit.handoff', 'maker:send.roundtrip', 'maker:input:enqueue.roundtrip'];
export const IPC_LABELS = ['local-db:bots:list', 'local-db:bots:get', 'local-db:bots:history', 'local-db:bots:search-history', 'local-db:bots:create-canonical-session', 'local-db:sessions:list', 'local-db:sessions:get', 'local-db:messages:list', 'local-db:messages:view', 'maker:list-agent-skills', 'maker:list-agent-skills:project-links', 'maker:list-agent-skills:global-assets', 'maker:list-agent-skills:scan', 'maker:list-agent-skills:identity', 'maker:list-customizations'];
const fields = ['scenario', 'workloadId', 'scope', 'cacheState', 'platform', 'arch', 'runtimeVersion', 'hardwareId', 'revision'];
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = v => typeof v === 'number' && Number.isFinite(v);
const nonnegative = v => finite(v) && v >= 0;
const tag = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+:-]{0,95}$/.test(v);
export function validateManifest(value) {
  if (!object(value)) throw new Error('Invalid manifest object');
  const result = {};
  for (const key of fields) {
    if (!tag(value[key])) throw new Error(`Invalid manifest field: ${key}`);
    result[key] = value[key];
  }
  if (value.viewport === null || (object(value.viewport) && value.viewport.width === null && value.viewport.height === null)) {
    result.viewport = null;
  } else {
    if (!object(value.viewport) || !['width', 'height'].every(k => Number.isInteger(value.viewport[k]) && value.viewport[k] > 0 && value.viewport[k] <= 32768)) throw new Error('Invalid manifest viewport');
    result.viewport = { width: value.viewport.width, height: value.viewport.height };
  }
  if (value.dirtyFingerprint !== undefined) {
    if (!/^[a-f0-9]{40,64}$/i.test(value.dirtyFingerprint)) throw new Error('Invalid dirty fingerprint');
    result.dirtyFingerprint = value.dirtyFingerprint;
  }
  return result;
}
export function distribution(values, unit, unavailable = 'no-valid-observations') {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  if (!sorted.length) return { unit, count: 0, unavailable };
  const middle = Math.floor(sorted.length / 2);
  return { unit, count: sorted.length, median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] / 2 + sorted[middle] / 2), p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) };
}
function base(manifest, source, mode, reportId) {
  if (!object(source) || !/^[a-f0-9]{64}$/i.test(source.sha256)) throw new Error('Invalid report SHA256');
  return { schemaVersion: 1, kind: 'cindy-performance-summary', manifest: validateManifest(manifest),
    source: { sha256: source.sha256.toLowerCase(), mode, ...(typeof reportId === 'string' && /^CN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(reportId) ? { reportId } : {}) }, metrics: {}, quality: { eligible: true, reasons: [] } };
}
function quality(summary, reasons) {
  if (summary.manifest.viewport === null) reasons.add('viewport-unrecorded');
  for (const key of fields) if (/^(unknown|unrecorded|unspecified|na|n-a)$/i.test(summary.manifest[key])) reasons.add(`manifest-unknown:${key}`);
  summary.quality = { eligible: reasons.size === 0, reasons: [...reasons].sort() };
  return summary;
}
function processType(type) {
  const names = { Browser: 'main', browser: 'main', main: 'main', Tab: 'renderer', Renderer: 'renderer', renderer: 'renderer', GPU: 'gpu', gpu: 'gpu', Utility: 'utility', utility: 'utility' };
  if (typeof type === 'string' && Object.hasOwn(names, type)) return names[type];
  return positiveOther(type) ? 'other' : null;
}
export function summarizeReport(report, manifest, source) {
  if (!object(report) || report.version !== 1 || !Array.isArray(report.samples) || !Array.isArray(report.events)) throw new Error('Unsupported desktop report');
  const mode = report.mode ?? 'performance';
  if (!['performance', 'task-chain'].includes(mode)) throw new Error('Unsupported desktop recording mode');
  const summary = base(manifest, source, mode, report.reportId), metrics = summary.metrics, reasons = new Set();
  for (const key of ['platform', 'arch']) {
    if (typeof report[key] !== 'string' || /^(unknown|unrecorded|unspecified|na|n-a)$/i.test(report[key])) reasons.add(`source-${key}-unrecorded`);
    else if (report[key] !== summary.manifest[key]) reasons.add(`source-manifest-${key}-mismatch`);
  }
  if (report.scope !== 'local-desktop') reasons.add('source-scope-invalid-or-unrecorded');
  if (summary.manifest.scope !== 'local-desktop') reasons.add('source-manifest-scope-mismatch');
  if (report.partial !== false) reasons.add('report-partial-or-unknown');
  if (!nonnegative(report.durationMs) || report.durationMs === 0 || !finite(report.startedAt)) reasons.add('invalid-recording-window');
  if (report.droppedEvents > 0 || report.otel?.droppedSpans > 0 || report.otel?.incompleteSpans > 0) reasons.add('capture-dropped-or-incomplete');
  if (Object.values(report.coverage ?? {}).some(c => c?.status === 'partial') || report.chromium?.stopReason === 'buffer-full' || report.profiles?.some(p => p?.profile?.truncated)) reasons.add('capture-partial');
  if (Object.values(report.otel?.skippedObservations ?? {}).some(n => n > 0)) reasons.add('capture-observation-skipped');
  const validTime = at => finite(at) && finite(report.startedAt) && nonnegative(report.durationMs) && at >= report.startedAt && at <= report.startedAt + report.durationMs + 1000;
  const events = report.events.filter(e => {
    const valid = object(e) && validTime(e.at) && nonnegative(e.durationMs);
    if (!valid) reasons.add('invalid-event-data'); return valid;
  });
  const visibility = events.filter(e => e.kind === 'visibility');
  if (visibility.some(e => ['hidden', 'blurred', 'minimized'].includes(e.label))) reasons.add('background-observed');
  if (!visibility.some(e => e.label === 'visible' || e.label === 'focused')) reasons.add('foreground-unverified');
  if (events.some(e => e.outcome === 'error' || e.outcome === 'cancelled')) reasons.add('operation-failed-or-cancelled');
  const cpu = Object.fromEntries(PROCESS_TYPES.map(t => [t, []]));
  const mem = Object.fromEntries(PROCESS_TYPES.map(t => [t, []]));
  const growth = Object.fromEntries(PROCESS_TYPES.map(t => [t, []]));
  const histories = new Map(), loops = [];
  if (mode !== 'task-chain') for (const sample of report.samples) {
    if (!object(sample) || !validTime(sample.at) || !Array.isArray(sample.processes)) { reasons.add('invalid-resource-data'); continue; }
    if (nonnegative(sample.loopDelayMs)) loops.push(sample.loopDelayMs); else reasons.add('invalid-resource-data');
    const byType = new Map(), seen = new Set();
    for (const p of sample.processes) {
      if (!object(p)) { reasons.add('invalid-resource-data'); continue; }
      const type = processType(p.type), group = byType.get(type) ?? { cpu: 0, mem: 0, validCpu: true, validMem: true };
      if (!type) { reasons.add('unclassified-process-type'); continue; }
      if (type === 'other') continue; // Covered separately with per-point quality and birth identity.
      const validPid = Number.isInteger(p.pid) && p.pid > 0 && !seen.has(p.pid);
      if (!validPid) { group.validCpu = false; group.validMem = false; reasons.add('invalid-process-identity'); }
      seen.add(p.pid);
      if (nonnegative(p.cpu) && validPid) group.cpu += p.cpu; else { group.validCpu = false; reasons.add('invalid-resource-data'); }
      if (nonnegative(p.memoryKB) && validPid) {
        group.mem += p.memoryKB / 1024;
        const key = `${type}:${p.pid}`, history = histories.get(key) ?? { type, values: [] };
        history.values.push({ at: sample.at, memory: p.memoryKB / 1024 }); histories.set(key, history);
      } else { group.validMem = false; reasons.add('invalid-resource-data'); }
      byType.set(type, group);
    }
    for (const [type, group] of byType) {
      if (!finite(group.cpu) || !finite(group.mem)) reasons.add('invalid-resource-data');
      if (group.validCpu && finite(group.cpu)) cpu[type].push(group.cpu);
      if (group.validMem && finite(group.mem)) mem[type].push(group.mem);
    }
  }
  for (const { type, values } of histories.values()) {
    values.sort((a, b) => a.at - b.at);
    if (values.length >= 2 && values.at(-1).at > values[0].at) growth[type].push(values.at(-1).memory - values[0].memory);
  }
  const unavailable = mode === 'task-chain' ? 'disabled-task-chain-mode' : 'no-valid-observations';
  const other = desktopOtherCoverage(report);
  cpu.other = other.cpu; mem.other = other.memory; growth.other = other.growth;
  for (const type of PROCESS_TYPES) {
    metrics[`cpu.${type}.percent`] = distribution(cpu[type], 'percent', unavailable);
    metrics[`memory.${type}.MiB`] = distribution(mem[type], 'MiB', unavailable);
    metrics[`memory.${type}.pidGrowthMiB`] = distribution(growth[type], 'MiB', mode === 'task-chain' ? unavailable : 'requires-two-timestamps-for-same-pid');
  }
  metrics['main.loopDelayMs'] = distribution(loops, 'ms', unavailable);
  for (const [key, kind, field] of [['input.delayMs', 'input', 'inputDelayMs'], ['input.processingMs', 'input', 'processingMs'], ['input.durationMs', 'input', 'durationMs'], ['renderer.longTaskMs', 'long-task', 'durationMs'], ['operation.durationMs', 'operation', 'durationMs'], ['ipc.durationMs', 'ipc', 'durationMs']]) {
    const candidates = events.filter(e => e.kind === kind && (kind !== 'input' || ['click', 'pointerdown', 'keydown'].includes(e.label)) && (kind !== 'long-task' || e.label === 'main-thread') && (kind !== 'operation' || OPERATION_LABELS.includes(e.label)) && (kind !== 'ipc' || IPC_LABELS.includes(e.label)));
    const values = candidates.map(e => e[field]).filter(nonnegative);
    if (candidates.some(e => e[field] !== undefined && !nonnegative(e[field]))) reasons.add('invalid-event-data');
    metrics[key] = distribution(mode === 'task-chain' && ['input', 'long-task'].includes(kind) ? [] : values, 'ms', mode === 'task-chain' && ['input', 'long-task'].includes(kind) ? unavailable : 'no-valid-observations');
  }
  for (const [kind, labels] of [['operation', OPERATION_LABELS], ['ipc', IPC_LABELS]]) for (const label of labels)
    metrics[`${kind}.${label}.durationMs`] = distribution(events.filter(e => e.kind === kind && e.label === label).map(e => e.durationMs), 'ms');
  if (mode === 'performance' && !report.samples.length) reasons.add('resource-samples-missing');
  if (!Object.values(metrics).some(m => m.count > 0)) reasons.add('no-usable-metrics');
  summary.otherRoleDefinitionVersion = 2;
  return quality(summary, reasons);
}

export function summarizeHeadlessReport(report, manifest, source) {
  if (!object(report) || report.kind !== 'cindy-headless-performance-report' || report.version !== 1) throw new Error('Unsupported headless report');
  const summary = base(manifest, source, 'headless-fixture'), reasons = new Set();
  if (summary.manifest.scope !== 'fixture-renderer') reasons.add('headless-scope-mismatch');
  if (report.partial !== false) reasons.add('report-partial-or-unknown');
  if (report.documentVisible !== true) reasons.add('headless-document-not-visible-or-unknown');
  if (!nonnegative(report.durationMs) || !report.durationMs) reasons.add('invalid-recording-window');
  if (report.networkBlockedRequests !== 0) reasons.add('unexpected-network-or-unknown');
  if (report.errors !== 0) reasons.add('scenario-errors-or-unknown');
  for (const [key, field, unit] of [['headless.operationMs', 'operationDurationsMs', 'ms'], ['headless.longTaskMs', 'longTaskDurationsMs', 'ms'], ['headless.frameIntervalMs', 'frameIntervalsMs', 'ms'], ['headless.domNodes', 'domNodeCounts', 'count']]) {
    const supplied = Array.isArray(report[field]);
    const values = supplied ? report[field] : [];
    if (!supplied) reasons.add('headless-probe-data-missing-or-invalid');
    if (values.some(v => !nonnegative(v))) reasons.add('invalid-headless-data');
    let unavailable = supplied ? 'no-valid-observations' : 'probe-data-missing-or-invalid';
    if (field === 'longTaskDurationsMs') {
      if (report.longTaskSupported !== true) {
        unavailable = report.longTaskSupported === false ? 'long-task-probe-unsupported' : 'long-task-probe-support-unknown';
        summary.metrics[key] = distribution([], unit, unavailable);
        continue;
      }
      if (supplied && values.length === 0) unavailable = 'supported-no-long-task-events';
    }
    summary.metrics[key] = distribution(values.filter(nonnegative), unit, unavailable);
  }
  if (!Array.isArray(report.heapSamples)) reasons.add('headless-probe-data-missing-or-invalid');
  const heap = (Array.isArray(report.heapSamples) ? report.heapSamples : []).filter(s => {
    const valid = object(s) && nonnegative(s.at) && nonnegative(s.usedJSHeapSize);
    if (!valid) reasons.add('invalid-headless-data'); return valid;
  }).sort((a,b) => a.at - b.at);
  summary.metrics['headless.heapMiB'] = distribution(heap.map(s => s.usedJSHeapSize / 1048576), 'MiB');
  summary.metrics['headless.heapGrowthMiB'] = distribution(heap.length >= 2 && heap.at(-1).at > heap[0].at ? [(heap.at(-1).usedJSHeapSize - heap[0].usedJSHeapSize) / 1048576] : [], 'MiB', 'requires-two-timestamps');
  if (!summary.metrics['headless.operationMs'].count) reasons.add('operation-observations-missing');
  return quality(summary, reasons);
}
