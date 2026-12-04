/** Long-duration fixed UI interactions. Synthetic offscreen fixture, no provider or user profile. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildPage, inputsChanged } from "../ui-page/build.mjs";
import { origin, pageResponse, writeBundle } from "../ui-page/run.mjs";
import definition from "../fixtures/companion-performance/suite.mjs";
import { launch } from "./resource-stability.mjs";
import { sampleRecovery } from './resource-soak-sampling.mjs';

const require = createRequire(import.meta.url);
const values = new Map();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  if (!["--out", "--duration-seconds", "--sample-seconds", "--interval-ms", "--recovery-seconds",
    "--stop-after-cycles", "--fault-after-cycles", "--fault-kind"].includes(args[i]) ||
    !args[i + 1] || args[i + 1].startsWith("--") || values.has(args[i])) throw new Error("Invalid soak options");
  values.set(args[i], args[i + 1]);
}
function integer(key, fallback, minimum, maximum) {
  const value = Number(values.get(key) ?? fallback);
  assert(Number.isInteger(value) && value >= minimum && value <= maximum, `Invalid ${key}`);
  return value;
}
assert(values.get("--out"), "Expected --out NEW_DIRECTORY");
const faultKind = values.get("--fault-kind") ?? "host-error";
assert(["host-error", "cycle-timeout"].includes(faultKind), "Invalid --fault-kind");
const options = { faultKind,
  out: path.resolve(values.get("--out")),
  durationMs: integer("--duration-seconds", 1800, 5, 3600) * 1000,
  sampleMs: integer("--sample-seconds", 60, 1, 60) * 1000,
  intervalMs: integer("--interval-ms", 2000, 500, 10000),
  recoveryMs: integer("--recovery-seconds", 30, 0, 120) * 1000,
  stopAfterCycles: integer("--stop-after-cycles", 0, 0, 10000),
  faultAfterCycles: integer("--fault-after-cycles", 0, 0, 10000),
};
await mkdir(options.out);
const runtime = path.join(options.out, "runtime");
const bundleDir = path.join(runtime, "bundle");
await mkdir(runtime);
const journal = path.join(options.out, "journal.jsonl");
let sequence = 0;
async function record(type, data) {
  await appendFile(journal, JSON.stringify({ sequence: ++sequence, atUtc: new Date().toISOString(), type, data }) + "\n");
}
const report = {
  schema: "cindy-resource-soak", status: "running", phase: "build",
  scope: "isolated offscreen production BotSessionView/ChatInput, synthetic 300-row alpha/beta history",
  workerScope: "fixture has no production database Worker or agent process",
  options, cycles: [], samples: [], failures: { timeout: 0, rendererCrash: 0, hostError: 0, pageError: 0 },
  modelRequests: 0, forcedGc: false, startedUtc: new Date().toISOString(),
};
const save = () => writeFile(path.join(options.out, "report.json"), JSON.stringify(report, null, 2));
await record("start", { options, scope: report.scope });
await save();
let stopRequested = false;
let stopSignal;
const stopController = new AbortController();
const stop = signal => { stopRequested = true; stopSignal = signal; stopController.abort(); };
const onInt = () => stop("SIGINT");
const onTerm = () => stop("SIGTERM");
process.on("SIGINT", onInt);
process.on("SIGTERM", onTerm);
let app;
let page;
let cdp;
let bundle;
let crashed = false;
let blocked = 0;
const runnerFile = fileURLToPath(import.meta.url);
const launcherFile = fileURLToPath(new URL("./resource-stability.mjs", import.meta.url));
let fingerprintBefore;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
async function fingerprints() {
  return {
    runner: sha(await readFile(runnerFile)), launcher: sha(await readFile(launcherFile)),
    electron: sha(await readFile(require("electron"))),
    electronVersion: require("electron/package.json").version,
  };
}
async function bounded(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(code)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
const delay = ms => sleep(ms, undefined, { signal: stopController.signal }).catch(error => {
  if (error.name !== "AbortError") throw error;
});
async function switchCompanion(target) {
  return bounded(page.evaluate(async target => {
    const fixture = window.__companionPerformance;
    const started = performance.now();
    fixture.open(target);
    while (true) {
      const row = document.querySelector(`[data-message-client-id="fixture-${target}-${fixture.workload.historyRows}"]`);
      if (row?.textContent?.includes(fixture.lastLine(target)) && document.querySelector('[contenteditable="true"]')) break;
      if (performance.now() - started > 8000) throw new Error("cycle-timeout");
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await new Promise(resolve => requestAnimationFrame(resolve));
    return { durationMs: performance.now() - started, status: "completed" };
  }, target), 8500, "cycle-timeout");
}
let previousSample;
async function sample(phase, plannedMs) {
  const start = performance.now();
  const captured = await bounded(app.evaluate(({ app, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isVisible() || win.isFocused() || !win.webContents.isOffscreen()) throw new Error("isolation-lost");
    const rendererPid = win.webContents.getOSProcessId();
    const all = app.getAppMetrics();
    return {
      mainPid: process.pid, rendererPid,
      processes: all.filter(metric => metric.pid === process.pid || metric.pid === rendererPid).map(metric => ({
        role: metric.pid === process.pid ? "main" : "renderer", pid: metric.pid, createdAt: metric.creationTime,
        cpuSeconds: metric.cpu.cumulativeCPUUsage ?? null, workingSetKB: metric.memory?.workingSetSize ?? null,
      })),
      processInventory: all.map(metric => ({ pid: metric.pid, type: metric.type,
        serviceName: metric.serviceName ?? null, createdAt: metric.creationTime })),
      mainHeap: { usedBytes: process.memoryUsage().heapUsed, totalBytes: process.memoryUsage().heapTotal },
      hidden: !win.isVisible() && !win.isFocused(), offscreen: win.webContents.isOffscreen(),
    };
  }), 5000, "sample-timeout");
  const [heap, targets] = await Promise.all([
    bounded(cdp.send("Runtime.getHeapUsage"), 5000, "sample-timeout"),
    bounded(cdp.send("Target.getTargets"), 5000, "sample-timeout"),
  ]);
  const end = performance.now();
  const atMs = (start + end) / 2;
  const workerTargets = targets.targetInfos.filter(target => ["worker", "shared_worker", "service_worker"].includes(target.type))
    .map(target => ({ id: target.targetId, type: target.type }));
  const result = {
    phase, plannedMs, atMs, collectionMs: end - start, ...captured,
    rendererHeap: { usedBytes: heap.usedSize, totalBytes: heap.totalSize,
      embedderBytes: heap.embedderHeapUsedSize ?? null, backingStorageBytes: heap.backingStorageSize ?? null },
    worker: { status: workerTargets.length ? "present-unmeasured" : "not-present",
      targets: workerTargets, workingSetKB: null, heapBytes: null, cpuSeconds: null },
    cyclesCompleted: report.cycles.filter(cycle => cycle.status === "completed").length,
  };
  assert.equal(captured.processes.length, 2, "process-identity-missing");
  for (const proc of result.processes) {
    assert(Number.isFinite(proc.workingSetKB) && Number.isFinite(proc.cpuSeconds), "resource-value-missing");
    if (previousSample) {
      const previous = previousSample.processes.find(other => other.role === proc.role);
      assert(previous && previous.pid === proc.pid && previous.createdAt === proc.createdAt, "process-identity-changed");
      assert(proc.cpuSeconds >= previous.cpuSeconds, "cpu-counter-reversed");
      proc.cpuPercentOneCore = (proc.cpuSeconds - previous.cpuSeconds) * 100000 / (atMs - previousSample.atMs);
    } else proc.cpuPercentOneCore = null;
  }
  report.samples.push(result);
  previousSample = result;
  await record("sample", result);
  await save();
}
try {
  const fixture = fileURLToPath(new URL("../fixtures/companion-performance/suite.mjs", import.meta.url));
  bundle = await buildPage({ ...definition, dir: path.dirname(fixture), file: fixture });
  await writeBundle(bundleDir, bundle);
  const context = { page: definition.name, case: "soak", data: {}, theme: "light", locale: "en",
    platform: process.platform, viewport: definition.viewport };
  await writeFile(path.join(bundleDir, "soak.html"), pageResponse(origin + "/", bundle, context).body);
  fingerprintBefore = await fingerprints();
  report.fingerprintBefore = fingerprintBefore;
  report.build = { sourceDigest: bundle.sourceDigest, bundleDigest: bundle.bundleDigest, inputCount: bundle.inputCount };
  report.phase = "launch";
  app = await launch(bundleDir, runtime);
  report.launcherPid = app.process().pid;
  const ownedMain = await app.evaluate(({ app }) => ({ pid: process.pid, userData: app.getPath('userData') }));
  assert.equal(path.resolve(ownedMain.userData), path.resolve(runtime, 'profile'), 'profile-identity-mismatch');
  report.mainPid = ownedMain.pid;
  report.mainIdentity = ownedMain;
  page = await app.firstWindow({ timeout: 15000 });
  page.on("crash", () => { crashed = true; report.failures.rendererCrash++; });
  page.on("pageerror", () => { report.failures.pageError++; });
  page.on("requestfailed", request => { if (new URL(request.url()).origin !== origin) blocked++; });
  await page.goto(origin + "/soak.html", { timeout: 15000 });
  await page.waitForFunction(() => document.documentElement.dataset.uiPageError ||
    (window.__uiPage?.ready && window.__companionPerformance), {}, { timeout: 12000 });
  assert(!await page.evaluate(() => document.documentElement.dataset.uiPageError), "fixture-error");
  cdp = await page.context().newCDPSession(page);
  await sample("blank-baseline", 0);
  report.phase = "warmup";
  await switchCompanion("alpha");
  await switchCompanion("beta");
  report.warmupOperations = 2;
  report.phase = "active";
  const activeStart = performance.now();
  await sample("active-start", 0);
  let nextSample = activeStart + options.sampleMs;
  let index = 0;
  while (performance.now() - activeStart < options.durationMs && !stopRequested) {
    const cycleStart = performance.now();
    index++;
    const cycle = { index, target: index % 2 ? "alpha" : "beta", atMs: cycleStart, status: "started" };
    await record("cycle-start", cycle);
    try {
      if (options.faultAfterCycles && index >= options.faultAfterCycles) throw new Error(options.faultKind === "cycle-timeout" ? "cycle-timeout" : "injected-host-error");
      Object.assign(cycle, await switchCompanion(cycle.target));
    } catch (error) {
      cycle.status = crashed ? "renderer-crash" : /cycle-timeout/.test(error.message) ? "timeout" : "host-error";
      cycle.failureCode = cycle.status;
      if (cycle.status === "timeout") report.failures.timeout++;
      report.cycles.push(cycle);
      await record("cycle", cycle);
      throw error;
    }
    report.cycles.push(cycle);
    await record("cycle", cycle);
    if (options.stopAfterCycles && index >= options.stopAfterCycles) stop("configured-stop");
    if (performance.now() >= nextSample) {
      await sample("active", nextSample - activeStart);
      nextSample += options.sampleMs;
    }
    await delay(Math.max(0, options.intervalMs - (performance.now() - cycleStart)));
  }
  report.activeElapsedMs = performance.now() - activeStart;
  await sample("active-end", options.durationMs);
  const audit = await page.evaluate(() => ({
    missingCount: window.__uiPage.hostMissing.length, writeCount: window.__uiPage.mutations.length,
    documentVisible: document.visibilityState === "visible",
  }));
  report.audit = { ...audit, networkBlockedRequests: blocked };
  assert(!audit.missingCount && !audit.writeCount && !blocked && !report.failures.pageError, "fixture-audit-failed");
  report.phase = "recovery";
  await page.evaluate(() => window.__companionPerformance.close());
  await page.waitForFunction(() => !document.querySelector('[contenteditable="true"]'), {}, { timeout: 5000 });
  report.recoveryElapsedMs = await sampleRecovery({durationMs:options.recoveryMs,
    sampleMs:options.sampleMs,sample,wait:delay,stopped:()=>stopRequested});
  report.status = stopRequested ? "stopped" : "completed";
} catch (error) {
  const code = crashed ? "renderer-crash" : /cycle-timeout/.test(error.message) ? "cycle-timeout"
    : ["sample-timeout", "injected-host-error"].includes(error.message)
    ? error.message : "host-error";
  report.failureCode = code;
  if (!["renderer-crash", "cycle-timeout"].includes(code)) report.failures.hostError++;
  report.status = stopRequested ? "stopped" : "failed";
  await record("failure", { code, phase: report.phase, stopped: stopRequested });
} finally {
  report.phaseAtEnd = report.phase;
  report.stopSignal = stopSignal ?? null;
  if (fingerprintBefore) {
    report.fingerprintAfter = await fingerprints();
    report.sourceInputsChanged = await inputsChanged(bundle.fingerprints);
    report.runtimeInputsStable = JSON.stringify(fingerprintBefore) === JSON.stringify(report.fingerprintAfter);
  }
  report.operationDenominator = { attempted: report.cycles.length,
    completed: report.cycles.filter(cycle => cycle.status === "completed").length,
    timeout: report.cycles.filter(cycle => cycle.status === "timeout").length,
    failed: report.cycles.filter(cycle => !["completed", "timeout"].includes(cycle.status)).length };
  const activeSamples = report.samples.filter(sample => sample.phase.startsWith("active"));
  const gaps = activeSamples.slice(1).map((sample, index) => sample.atMs - activeSamples[index].atMs);
  report.sampleContinuity = { activeSamples: activeSamples.length, plannedIntervalMs: options.sampleMs,
    maxObservedGapMs: gaps.length ? Math.max(...gaps) : null,
    withinIntervalAndOperationDeadline: gaps.length ? gaps.every(gap => gap <= options.sampleMs + 8500) : null };
  report.endedUtc = new Date().toISOString();
  if (app) {
    try { await bounded(app.close(), 8000, "close-timeout"); report.closed = true; }
    catch { report.closed = false; report.status = "failed"; }
  }
  if (report.mainPid) {
    const deadline = performance.now() + 5000;
    const exited = () => { try { process.kill(report.mainPid, 0); return false; }
      catch (error) { return error.code === 'ESRCH'; } };
    while (!exited() && performance.now() < deadline) await sleep(25);
    report.mainExited = exited();
  }
  report.exitIdentity = { mainPid: report.mainPid ?? null, mainExited: report.mainExited ?? null,
    launcherPid: report.launcherPid ?? null };
  if (!report.closed || report.mainExited === false) report.status = "failed";
  await record("end", { status: report.status, denominator: report.operationDenominator, closed: report.closed });
  await save();
  process.off("SIGINT", onInt);
  process.off("SIGTERM", onTerm);
}
console.log(JSON.stringify({ status: report.status, cycles: report.operationDenominator,
  samples: report.samples.length, closed: report.closed }));
if (report.status === "failed") process.exitCode = 1;
