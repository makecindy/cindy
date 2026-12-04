import { performance } from "node:perf_hooks";
import { readProcessCounters, cpuInterval } from "./process-resource-platform.mjs";
const previous = new Map();
export async function captureProcessResources(subjects, phase, options = {}) {
  const start = performance.now();
  const platform = options.platform ?? process.platform;
  const rows = await readProcessCounters(subjects.map(subject => subject.pid), options);
  const end = performance.now(), observedAtMs = (start + end) / 2;
  const ledger = options.previous ?? previous;
  const heap = process.memoryUsage();
  const processes = subjects.map(subject => {
    const observed = rows.find(row => row.pid === subject.pid);
    const old = ledger.get(subject.pid);
    const interval = cpuInterval(observed ?? {}, old?.row, observedAtMs, old?.atMs);
    if (observed?.createdAt) ledger.set(subject.pid, { row: observed, atMs: observedAtMs });
    else ledger.delete(subject.pid);
    return { ...subject, ...observed, receipt: observed?.receipt ?? "not-started", createdAt: observed?.createdAt ?? null,
      cpuSeconds: observed?.cpuSeconds ?? null, workingSetBytes: observed?.workingSetBytes ?? null,
      peakWorkingSetBytes: observed?.peakWorkingSetBytes ?? null, privateBytes: observed?.privateBytes ?? null,
      fieldStatus: { ...observed?.fieldStatus, cpuPercentOneCore: { available: interval.cpuPercentOneCore !== null, reason: interval.reason } },
      ...interval,
      heap: subject.role === "driver-node-host" && subject.pid === process.pid ?
        { status: "exposed", source: "process.memoryUsage", usedBytes: heap.heapUsed, totalBytes: heap.heapTotal } :
        { status: "not-exposed", source: null, usedBytes: null, totalBytes: null } };
  });
  for (const pid of ledger.keys()) if (!subjects.some(s => s.pid === pid)) ledger.delete(pid);
  return { phase, platform, startedAtMs: start, endedAtMs: end, observedAtMs,
    cpuSource: platform === "win32" ? "Windows TotalProcessorTime.TotalSeconds" : platform === "linux" ?
      "Linux /proc stat (utime+stime)/getconf CLK_TCK" : platform === "darwin" ? "macOS ps cumulative time" : "unsupported",
    memorySource: platform === "win32" ? "Windows WorkingSet64/PeakWorkingSet64/PrivateMemorySize64, bytes" :
      platform === "linux" ? "Linux /proc status VmRSS/VmHWM, bytes; privateBytes unsupported" :
        platform === "darwin" ? "macOS ps RSS KiB converted to bytes; peak/private unsupported" : "unsupported",
    cpuPercentSource: "100 * delta cumulative CPU seconds / monotonic wall seconds; one core, may exceed 100",
    processes };
}

export function validateResourceTrial(report) {
  const issues = [];
  const missingResourceFields = [];
  for (const sample of report.resourceSamples ?? []) for (const proc of sample.processes ?? []) {
    for (const field of ['cpuSeconds', 'workingSetBytes', 'peakWorkingSetBytes', 'privateBytes', 'cpuPercentOneCore']) {
      // Legacy evidence predates these optional fields; retain its original strict gate.
      if (proc.fieldStatus && proc[field] === null && proc.fieldStatus[field]?.reason !== 'no-baseline') missingResourceFields.push({ phase: sample.phase, pid: proc.pid, field,
        reason: proc.fieldStatus[field]?.reason ?? 'unavailable' });
    }
  }
  const states = report.sessions ?? [];
  if (states.length !== report.sessionsPlanned) issues.push("session-receipt-missing");
  if (new Set(states.map(state => state.id)).size !== states.length) issues.push("session-identity-duplicate");
  const requiredPhases = ["before-send", "all-model-requests-held", "after-terminals"];
  if (states.some(state => state.terminal === "completed")) requiredPhases.push("streams-open-at-loopback");
  for (const phase of requiredPhases) {
    if (report.resourceSamples?.filter(sample => sample.phase === phase).length !== 1) issues.push("phase-resource-receipt-missing");
  }
  const streaming = report.resourceSamples?.find(sample => sample.phase === "streams-open-at-loopback");
  for (const state of states.filter(state => state.terminal === "completed")) {
    if (!(streaming?.sessionEventCounts?.find(receipt => receipt.id === state.id)?.eventTypes?.text > 0)) {
      issues.push("native-stream-receipt-missing");
    }
  }
  const active = report.resourceSamples?.find(sample => sample.phase === "all-model-requests-held");
  if (!active) issues.push("active-resource-receipt-missing");
  const host = active?.processes.find(proc => proc.role === "driver-node-host");
  if (host?.receipt !== "sampled" || host.heap?.status !== "exposed" ||
      !Number.isFinite(host.heap.usedBytes) || !Number.isFinite(host.heap.totalBytes) ||
      host.heap.usedBytes < 0 || host.heap.totalBytes < host.heap.usedBytes) issues.push("host-resource-receipt-missing");
  for (const state of states) {
    if (!["completed", "failed", "timeout", "cancelled"].includes(state.terminal)) issues.push("terminal-receipt-missing");
    const native = active?.processes.filter(proc => proc.sessionId === state.id && proc.role === "native-engine-child") ?? [];
    if (native.length !== 1 || native[0].receipt !== "sampled") issues.push("native-pid-receipt-missing");
    for (const proc of native) {
      if (!state.processes?.some(registered => registered.pid === proc.pid)) issues.push("registered-pid-mismatch");
      if (!Number.isInteger(proc.pid) || !proc.createdAt || !Number.isFinite(proc.cpuSeconds) ||
          !Number.isFinite(proc.workingSetBytes) || proc.cpuSeconds < 0 || proc.workingSetBytes < 0) issues.push("native-resource-value-missing");
      if (proc.heap?.status !== "not-exposed" || proc.heap.usedBytes !== null ||
          proc.heap.totalBytes !== null) issues.push("native-heap-boundary-invalid");
    }
    if (!state.closed || !state.processExited) issues.push("exit-receipt-missing");
    if (!state.sdkSessionId) issues.push("native-session-id-missing");
    const requests = report.requests?.filter(request => request.sessionId === state.id) ?? [];
    if (!requests.length || requests.some(request => !Number.isFinite(request.finishedAtMs))) {
      issues.push("model-request-receipt-missing");
    }
    if (active && !requests.some(request => request.startedAtMs <= active.startedAtMs &&
        request.finishedAtMs >= active.endedAtMs)) issues.push("session-overlap-receipt-missing");
  }
  if (!Number.isInteger(report.gatewayMaxActive) || report.gatewayMaxActive < report.sessionsPlanned) issues.push("concurrency-receipt-missing");
  const denominator = report.denominator;
  const counted = { attempted: states.length,
    completed: states.filter(state => state.terminal === "completed").length,
    failed: states.filter(state => state.terminal === "failed").length,
    timeout: states.filter(state => state.terminal === "timeout").length,
    cancelled: states.filter(state => state.terminal === "cancelled").length };
  if (!denominator || Object.keys(counted).some(key => denominator[key] !== counted[key])) issues.push("terminal-denominator-mismatch");
  for (const sample of report.resourceSamples ?? []) {
    for (const state of states) {
      if (!sample.processes?.some(proc => proc.sessionId === state.id && proc.role === "native-engine-child")) {
        issues.push("phase-native-resource-receipt-missing");
      }
    }
    for (const proc of sample.processes ?? []) {
      if (proc.receipt === "not-running" || proc.receipt === "not-started") {
        if (proc.cpuSeconds !== null || proc.workingSetBytes !== null) issues.push("absent-process-value-invalid");
      }
      if (sample !== active && proc.receipt === "sampled") {
        const prior = active?.processes.find(other => other.pid === proc.pid);
        if (prior && (prior.createdAt !== proc.createdAt ||
          (sample.startedAtMs > active.startedAtMs && proc.cpuSeconds < prior.cpuSeconds))) issues.push("pid-or-cpu-continuity-invalid");
      }
    }
  }
  return { receiptsComplete: issues.length === 0, issues: [...new Set(issues)], denominator: counted,
    resourceCoverage: { status: missingResourceFields.length ?
      (report.resourceSamples?.some(s => s.processes?.some(p => Number.isFinite(p.cpuSeconds) || Number.isFinite(p.workingSetBytes))) ? 'partial' : 'unavailable')
      : 'complete', missingFields: missingResourceFields },
    rawResourceSamplesRetained: report.resourceSamples?.length ?? 0 };
}
