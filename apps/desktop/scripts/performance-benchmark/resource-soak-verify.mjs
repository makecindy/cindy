/** Validate existing soak receipts without modifying the captured report or journal. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

export function parseJournal(text) {
  const records = [];
  let truncated = false;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try { records.push(JSON.parse(lines[i])); }
    catch { truncated = true; break; }
  }
  return { records, truncated };
}

export function verifyReceipts(report, journal) {
  const issues = new Set();
  const problem = code => issues.add(code);
  const records = journal.records;
  if (journal.truncated) problem("truncated-journal");
  if (!records.length || records.some((record, i) => record.sequence !== i + 1)) problem("journal-sequence-gap");
  const starts = records.filter(record => record.type === "start");
  const ends = records.filter(record => record.type === "end");
  if (starts.length !== 1 || records[0]?.type !== "start") problem("start-receipt-missing");
  if (ends.length !== 1 || records.at(-1)?.type !== "end") problem("end-receipt-missing");
  if (!report) problem("report-unavailable");
  if (report && !["completed", "stopped", "failed"].includes(report.status)) problem("terminal-status-missing");
  if (report?.status === "failed" && !records.some(record => record.type === "failure")) problem("failure-receipt-missing");
  if (report?.status === "stopped" && !report.stopSignal) problem("stop-receipt-missing");
  const cycles = records.filter(record => record.type === "cycle").map(record => record.data);
  const cycleStarts = records.filter(record => record.type === "cycle-start").map(record => record.data);
  for (const start of cycleStarts) {
    const matching = cycles.filter(cycle => cycle.index === start.index);
    if (matching.length !== 1) problem("cycle-receipt-missing");
  }
  if (cycles.length !== cycleStarts.length || cycles.some((cycle, i) =>
    cycle.index !== i + 1 || cycleStarts.filter(start => start.index === cycle.index).length !== 1)) {
    problem("cycle-receipt-mismatch");
  }
  if (!isDeepStrictEqual(cycles, report?.cycles)) problem("cycle-report-mismatch");
  const samples = records.filter(record => record.type === "sample").map(record => record.data);
  if (!samples.length || !isDeepStrictEqual(samples, report?.samples)) problem("sample-receipt-mismatch");
  const denominator = {
    attempted: cycles.length, completed: cycles.filter(cycle => cycle.status === "completed").length,
    timeout: cycles.filter(cycle => cycle.status === "timeout").length,
    failed: cycles.filter(cycle => !["completed", "timeout"].includes(cycle.status)).length,
  };
  if (!isDeepStrictEqual(denominator, report?.operationDenominator)) problem("denominator-mismatch");
  if (ends[0]?.data.status !== report?.status ||
      !isDeepStrictEqual(ends[0]?.data.denominator, denominator)) problem("end-report-mismatch");
  const identity = new Map();
  const observedMain = samples[0]?.processes?.find(proc => proc.role === 'main');
  if (!Number.isInteger(report?.mainPid) || report.mainPid !== observedMain?.pid) problem('report-main-pid-mismatch');
  if (report?.mainIdentity?.pid !== observedMain?.pid) problem('main-realm-identity-mismatch');
  const paths = path.win32.isAbsolute(report?.options?.out ?? '') ? path.win32 : path;
  const normalizeProfile = value => typeof value === 'string'
    ? (paths === path.win32 ? paths.resolve(value).toLowerCase() : paths.resolve(value)) : null;
  const expectedProfile = report?.options?.out ? normalizeProfile(paths.join(report.options.out, 'runtime', 'profile')) : null;
  if (!expectedProfile || normalizeProfile(report?.mainIdentity?.userData) !== expectedProfile) problem('main-profile-identity-mismatch');
  // Older corrected captures bind creation time through the first OS sample; compare a realm value too if captured.
  if (report?.mainIdentity?.createdAt !== undefined &&
      report.mainIdentity.createdAt !== observedMain?.createdAt) problem('main-realm-created-at-mismatch');
  if (report?.exitIdentity && (report.exitIdentity.mainPid !== observedMain?.pid ||
      report.exitIdentity.mainExited !== report.mainExited)) problem('exit-identity-mismatch');
  let previous;
  for (const sample of samples) {
    if (!Number.isFinite(sample.atMs) || (previous && sample.atMs <= previous.atMs)) problem("sample-time-invalid");
    const processes = sample.processes ?? [];
    if (processes.length !== 2 || new Set(processes.map(proc => proc.role)).size !== 2 ||
        !["main", "renderer"].every(role => processes.some(proc => proc.role === role))) problem("process-receipt-missing");
    for (const proc of processes) {
      if (!Number.isInteger(proc.pid) || !Number.isFinite(proc.createdAt) ||
          !Number.isFinite(proc.cpuSeconds) || !Number.isFinite(proc.workingSetKB) ||
          proc.cpuSeconds < 0 || proc.workingSetKB < 0) problem("resource-value-missing");
      const current = [proc.pid, proc.createdAt];
      if (identity.has(proc.role) && !isDeepStrictEqual(identity.get(proc.role), current)) problem("process-identity-changed");
      identity.set(proc.role, current);
      const prior = previous?.processes?.find(other => other.role === proc.role);
      if (prior) {
        const expected = (proc.cpuSeconds - prior.cpuSeconds) * 100000 / (sample.atMs - previous.atMs);
        if (proc.cpuSeconds < prior.cpuSeconds || !Number.isFinite(proc.cpuPercentOneCore) ||
            Math.abs(expected - proc.cpuPercentOneCore) > 0.000001) problem("cpu-receipt-invalid");
      }
    }
    for (const heap of [sample.mainHeap, sample.rendererHeap]) {
      if (!Number.isFinite(heap?.usedBytes) || !Number.isFinite(heap?.totalBytes) ||
          heap.usedBytes < 0 || heap.totalBytes < heap.usedBytes) problem("heap-receipt-missing");
    }
    if (!sample.worker || !["not-present", "present-unmeasured"].includes(sample.worker.status)) {
      problem("worker-receipt-missing");
    }
    if (sample.worker?.status === "not-present" &&
        (!Array.isArray(sample.worker.targets) || sample.worker.targets.length ||
         sample.worker.workingSetKB !== null || sample.worker.heapBytes !== null || sample.worker.cpuSeconds !== null)) {
      problem("worker-absence-invalid");
    }
    if (!sample.hidden || !sample.offscreen) problem("isolation-receipt-invalid");
    previous = sample;
  }
  if (report?.status === "completed") {
    const active = samples.filter(sample => sample.phase?.startsWith("active"));
    if (active.filter(sample => sample.phase === "active-start").length !== 1 ||
        active.filter(sample => sample.phase === "active-end").length !== 1) problem("active-boundary-receipt-missing");
    const sampleMs = report.options?.sampleMs;
    if (!Number.isFinite(sampleMs) || active.slice(1).some((sample, i) =>
      sample.atMs - active[i].atMs > sampleMs + 8500)) problem("sampling-continuity-gap");
    if (report.options?.recoveryMs > 0 &&
        (!samples.some(sample => sample.phase === "idle-start") ||
         !samples.some(sample => ["idle","idle-end"].includes(sample.phase) && sample.plannedMs >= report.options.recoveryMs))) {
      problem("recovery-receipt-missing");
    }
    if (!Number.isFinite(report.activeElapsedMs) || !Number.isFinite(report.recoveryElapsedMs) ||
        !Number.isFinite(report.options?.durationMs) || !Number.isFinite(report.options?.recoveryMs) ||
        report.activeElapsedMs < report.options.durationMs ||
        report.recoveryElapsedMs < report.options.recoveryMs) problem("duration-incomplete");
    if (!report.runtimeInputsStable) problem("runtime-fingerprint-unstable");
  }
  if (report && (!report.closed || !report.mainExited)) problem("exit-receipt-missing");
  return {
    schema: "cindy-resource-soak-receipt-verification", receiptsComplete: issues.size === 0,
    eligibleCompletedSoak: issues.size === 0 && report?.status === "completed",
    status: report?.status ?? "partial",
    declaredDurationMs: report?.options?.durationMs ?? null, observedActiveMs: report?.activeElapsedMs ?? null,
    mainIdentityBinding: { pid: observedMain?.pid ?? null, createdAt: observedMain?.createdAt ?? null,
      creationTimeSource: report?.mainIdentity?.createdAt === undefined ? 'first-sample-with-continuity-check' : 'realm-and-first-sample',
      expectedProfileMatched: !!expectedProfile && normalizeProfile(report?.mainIdentity?.userData) === expectedProfile },
    issues: [...issues], denominator, samples: samples.length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const directory = path.resolve(process.argv[2] ?? "");
  if (!process.argv[2]) throw new Error("Pass an evidence directory and optional NEW output JSON path");
  const journalBytes = await readFile(path.join(directory, "journal.jsonl"));
  let reportBytes;
  let report;
  try {
    reportBytes = await readFile(path.join(directory, "report.json"));
    report = JSON.parse(reportBytes.toString("utf8"));
  } catch { /* A partial run can have a missing or interrupted final report. */ }
  const result = verifyReceipts(report, parseJournal(journalBytes.toString("utf8")));
  result.fingerprints = {
    journalSha256: createHash("sha256").update(journalBytes).digest("hex"),
    reportSha256: reportBytes ? createHash("sha256").update(reportBytes).digest("hex") : null,
  };
  if (process.argv[3]) await writeFile(path.resolve(process.argv[3]), JSON.stringify(result, null, 2), { flag: "wx" });
  console.log(JSON.stringify(result));
  if (!result.receiptsComplete) process.exitCode = 1;
}
