import { summarizeToolOutputRun } from './tool-output-memory-metrics.mjs';

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const roles = ['main', 'renderer', 'tool-host'];

export function summarizeH5DiagnosticRun(report) {
  const base = summarizeToolOutputRun(report);
  const reasons = [...base.reasons];
  if (report.bytes !== 4_194_304 || report.recoveryMs !== 30_000
    || !['expanded', 'collapsed', 'discarded'].includes(report.cardMode)
    || !Number.isFinite(report.phases?.gcAt)) reasons.push('diagnostic-condition-invalid');
  const heap = report.heap;
  for (const name of ['baselineRenderer', 'loadedRenderer', 'beforeRendererGc',
    'afterRendererGc', 'endRenderer'])
    if (!Number.isFinite(heap?.[name]?.usedSize)) reasons.push(`renderer-heap-${name}-invalid`);
  for (const name of ['beforeToolGc', 'afterToolGc', 'endTool'])
    if (!Number.isFinite(heap?.[name]?.heapUsedBytes)) reasons.push(`tool-heap-${name}-invalid`);
  const processMemory = {};
  if (reasons.length === 0) for (const role of roles) {
    const values = (start, end) => report.samples.filter((sample) =>
      sample.atEpochMs >= start && sample.atEpochMs < end)
      .map((sample) => sample.processes.find((item) => item.role === role)?.workingSetKB / 1024)
      .filter(Number.isFinite);
    const before = values(report.phases.gcAt - 1_000, report.phases.gcAt);
    const after = values(report.phases.gcAt + 500, report.phases.gcAt + 1_500);
    const end = values(report.phases.endedAt - 2_000, report.phases.endedAt);
    if ([before, after, end].some((list) => list.length < 3)) {
      reasons.push(`${role}-gc-window-uncovered`);
      continue;
    }
    processMemory[role] = {
      beforeGcMiB: median(before), afterGcMiB: median(after), endMiB: median(end),
    };
  }
  return {
    eligible: reasons.length === 0, reasons, cardMode: report.cardMode,
    rendererHeapUsedMiB: heap && {
      baseline: heap.baselineRenderer?.usedSize / 1_048_576,
      loaded: heap.loadedRenderer?.usedSize / 1_048_576,
      beforeGc: heap.beforeRendererGc?.usedSize / 1_048_576,
      afterGc: heap.afterRendererGc?.usedSize / 1_048_576,
      end: heap.endRenderer?.usedSize / 1_048_576,
    },
    toolHeapUsedMiB: heap && {
      beforeGc: heap.beforeToolGc?.heapUsedBytes / 1_048_576,
      afterGc: heap.afterToolGc?.heapUsedBytes / 1_048_576,
      end: heap.endTool?.heapUsedBytes / 1_048_576,
    },
    workingSetMiB: processMemory,
  };
}

export function summarizeH5DiagnosticRuns(reports) {
  const runs = reports.map(summarizeH5DiagnosticRun);
  if (!runs.length || runs.some((run) => !run.eligible))
    throw new Error('H5 diagnostic requires every run eligible');
  const modes = Object.fromEntries(['expanded', 'collapsed', 'discarded'].map((mode) => {
    const selected = runs.filter((run) => run.cardMode === mode);
    if (!selected.length) throw new Error(`Missing H5 mode: ${mode}`);
    const field = (extract) => ({
      values: selected.map(extract), median: median(selected.map(extract)), unit: 'MiB',
    });
    return [mode, {
      count: selected.length,
      rendererHeapBeforeGc: field((run) => run.rendererHeapUsedMiB.beforeGc),
      rendererHeapAfterGc: field((run) => run.rendererHeapUsedMiB.afterGc),
      rendererHeapEnd: field((run) => run.rendererHeapUsedMiB.end),
      rendererWorkingSetBeforeGc: field((run) => run.workingSetMiB.renderer.beforeGcMiB),
      rendererWorkingSetAfterGc: field((run) => run.workingSetMiB.renderer.afterGcMiB),
      rendererWorkingSetEnd: field((run) => run.workingSetMiB.renderer.endMiB),
      toolHeapBeforeGc: field((run) => run.toolHeapUsedMiB.beforeGc),
      toolHeapAfterGc: field((run) => run.toolHeapUsedMiB.afterGc),
      toolWorkingSetEnd: field((run) => run.workingSetMiB['tool-host'].endMiB),
    }];
  }));
  return { schemaVersion: 1, scope: 'h5-4mib-gc-diagnostic', status: 'passed', runCount: reports.length, modes };
}
