/** Read-only S4/S5 planning and evidence hashing. Collector commands are data only. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const raw = path.resolve(repo, process.env.CINDY_EVIDENCE_ROOT ?? "artifacts", "cindy-performance-benchmark");
const scripts = "packages/maker-core/scripts/performance/";
const desktop = "apps/desktop/scripts/performance-benchmark/";
const engines = ["codex", "claude", "pi"];
const roles = ["warmup", "run-1", "run-2", "run-3"];
const require = createRequire(import.meta.url);

async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
function relative(file) { return path.relative(repo, file).replaceAll("\\", "/"); }
function inside(directory, file) {
  const rel = path.relative(directory, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export async function buildManifest(outputRoot) {
  assert(inside(raw, outputRoot), "Planned outputs must be a new child directory of the raw evidence root");
  const indexFile = process.env.CINDY_S4_S5_EVIDENCE_INDEX;
  assert(indexFile, "Expected CINDY_S4_S5_EVIDENCE_INDEX for historical source verification");
  const history = JSON.parse(await readFile(indexFile, "utf8"));
  const segment = name => typeof name === "string" && name.length > 0 &&
    name !== "." && name !== ".." && !/[\\\\/:]/.test(name);
  assert(segment(history.pi) && segment(history.soak));
  for (const [key, count] of [["growth", 2], ["resources", 6]]) {
    assert(Array.isArray(history[key]) && history[key].length === count);
    assert(history[key].every(([sample, pin]) => segment(sample) && /^[a-f0-9]{64}$/.test(pin)));
  }
  assert(history.diagnostics.length === 3 && history.diagnostics.every(pair => pair.length === 2 && pair.every(segment)));
  assert(history.soakFiles.length === 4);
  const pins = new Map(history.soakFiles);
  assert(pins.size === 4 && ["report.json", "journal.jsonl", "verification.json"].every(name => /^[a-f0-9]{64}$/.test(pins.get(name))));
  assert(pins.get("receipt-verification-v2.json") === null);
  const issues = [];
  const entries = [];
  const evidence = [];
  async function catalog(file, attributes, expectedSha256) {
    const localRuntime = ["node-executable", "electron-executable"].includes(attributes.kind);
    const label = localRuntime ? attributes.kind : inside(raw, file) ?
      path.relative(raw, file).split(path.sep).join("/") : relative(file);
    const item = { path: label, ...attributes };
    try {
      const info = await stat(file);
      item.bytes = info.size;
      item.sha256 = await hashFile(file);
      item.expectedSha256 = expectedSha256 ?? null;
      item.status = !expectedSha256 || expectedSha256.toLowerCase() === item.sha256 ? "available" : "checksum-mismatch";
    } catch {
      item.status = "unavailable";
      item.sha256 = null;
      item.bytes = null;
    }
    if (item.status !== "available") issues.push({ path: item.path, reason: item.status });
    return item;
  }
  for (const file of [
    "s4-s5-manifest.mjs", "native-session-growth.mjs", "pi-session-growth.mjs",
    "engine-resource-concurrency.mjs", "process-resource-observation.mjs", "process-resource-observation.test.mjs",
  ]) entries.push(await catalog(path.join(repo, scripts, file), { kind: "entry" }));
  for (const file of ["resource-soak.mjs", "resource-soak-verify.mjs", "resource-soak-verify.test.mjs", "resource-stability.mjs"]) {
    entries.push(await catalog(path.join(repo, desktop, file), { kind: "entry" }));
  }
  for (const file of [
    "apps/desktop/scripts/ui-page/build.mjs", "apps/desktop/scripts/ui-page/run.mjs", "apps/desktop/scripts/ui-page/electron.cjs",
    "apps/desktop/scripts/fixtures/companion-performance/suite.mjs",
    "apps/desktop/scripts/fixtures/companion-performance/fixture.tsx",
    "packages/maker-core/src/agents/codex/index.ts", "packages/maker-core/src/agents/claude-code/index.ts",
    "packages/maker-core/src/agents/pi/index.ts", "packages/maker-core/src/types/events.ts",
  ]) entries.push(await catalog(path.join(repo, file), { kind: "read-only-runtime-input" }));
  for (const file of [
    "apps/codex-package-bin/win32-x64/bin/codex.exe", "apps/codex-package-bin/win32-x64/codex-package.json",
    "apps/claude-code-bin/win32-x64/claude.exe", "apps/claude-code-bin/win32-x64/.version",
    "apps/pi-bin/win32-x64/pi.exe", "apps/pi-bin/win32-x64/package.json",
    "apps/ripgrep-bin/win32-x64/rg.exe",
  ]) entries.push(await catalog(path.join(repo, file), { kind: "native-runtime-input" }));
  entries.push(await catalog(require("electron"), { kind: "electron-executable" }));
  entries.push(await catalog(process.execPath, { kind: "node-executable" }));

  async function addEvidence(sample, file, classification, expectedSha256) {
    const absolute = path.join(raw, sample, file);
    const item = await catalog(absolute, { sample, file, classification }, expectedSha256);
    evidence.push(item);
    return item;
  }
  async function metadata(sample, file) {
    try { return JSON.parse(await readFile(path.join(raw, sample, file), "utf8")); }
    catch { issues.push({ sample, file, reason: "metadata-unavailable-or-invalid" }); return null; }
  }
  async function addNativeOriginal(sample, reportFile) {
    try {
      const directory = await realpath(path.join(raw, sample));
      const report = JSON.parse(await readFile(path.join(directory, reportFile), "utf8"));
      const source = await realpath(report.sessionFile);
      if (!inside(directory, source)) throw new Error("outside-sample");
      evidence.push(await catalog(source, { sample, classification: "synthetic-native-original",
        file: path.relative(directory, source) }, report.afterCloseSha256));
    } catch {
      issues.push({ sample, reason: "native-original-unavailable-or-outside-sample" });
    }
  }
  const piSample = history.pi;
  await addEvidence(piSample, "summary.json", "historical-formal-fixed-load");
  const piSummary = await metadata(piSample, "summary.json");
  if (piSummary?.complete !== true || piSummary?.reports?.length !== 4) {
    issues.push({ sample: piSample, reason: "historical-pi-group-incomplete" });
  }
  for (const role of roles) {
    const sample = piSample + "/" + role;
    await addEvidence(sample, "report.json", role === "warmup" ? "historical-warmup" : "historical-measured");
    const report = await metadata(sample, "report.json");
    try {
      assert.deepEqual(report, piSummary.reports[roles.indexOf(role)]);
      assert.equal(report.passed, true);
      assert.equal(report.turns.length, 50);
    } catch { issues.push({ sample, reason: "historical-pi-report-binding-invalid" }); }
    for (let turn = 1; turn <= 50; turn++) await addEvidence(sample, "turn-" + turn + ".json", "historical-turn-receipt");
    await addNativeOriginal(sample, "report.json");
  }
  for (const [sample, expected] of history.growth) {
    await addEvidence(sample, "report.json", "functional-three-turns", expected);
    await addEvidence(sample, "verification.json", "independent-functional-verification");
    const verified = await metadata(sample, "verification.json");
    if (verified?.reportSha256 !== expected || verified?.verified !== true) {
      issues.push({ sample, reason: "native-functional-verification-binding-invalid" });
    }
    for (let turn = 1; turn <= 3; turn++) await addEvidence(sample, "turn-" + turn + ".json", "functional-turn-receipt");
    await addNativeOriginal(sample, "report.json");
  }
  const soak = history.soak;
  const soakPins = new Map(history.soakFiles);
  for (const [file, expected] of history.soakFiles) await addEvidence(soak, file, "functional-120s-plus-30s", expected);
  const soakVerification = await metadata(soak, "receipt-verification-v2.json");
  if (soakVerification?.receiptsComplete !== true || soakVerification?.declaredDurationMs !== 120000 ||
      soakVerification?.fingerprints?.reportSha256 !== soakPins.get("report.json") ||
      soakVerification?.fingerprints?.journalSha256 !== soakPins.get("journal.jsonl")) {
    issues.push({ sample: soak, reason: "soak-functional-verification-binding-invalid" });
  }
  const resourceSamples = history.resources;
  for (const [sample, expected] of resourceSamples) {
    await addEvidence(sample, "report.json", "functional-concurrency-or-injected-failure", expected);
    await addEvidence(sample, "resource-verification-v2.json", "independent-functional-verification");
    await addEvidence(sample, "resource-verification.json", "prior-resource-file-checksums");
    const verification = await metadata(sample, "resource-verification-v2.json");
    const phaseVerification = await metadata(sample, "resource-verification.json");
    if (verification?.reportSha256 !== expected || verification?.receiptsComplete !== true ||
        phaseVerification?.reportSha256 !== expected || phaseVerification?.receiptsComplete !== true) {
      issues.push({ sample, reason: "resource-functional-verification-binding-invalid" });
    }
    for (const phase of ["before-send", "all-model-requests-held", "streams-open-at-loopback", "after-terminals"]) {
      const file = "resources-" + phase + ".json";
      const expectedPhase = phaseVerification?.resourceFiles?.find(entry => entry.file === file)?.sha256;
      if (!expectedPhase) issues.push({ sample, file, reason: "phase-checksum-unavailable" });
      await addEvidence(sample, file, "functional-resource-phase", expectedPhase);
    }
  }
  for (const [sample, file] of history.diagnostics) await addEvidence(sample, file, "preserved-diagnostic-excluded-from-measured-denominator");

  const jobs = [];
  function addJob(id, group, entry, args, metadata) {
    const directory = path.posix.join("NEW_OUTPUT", group, id);
    jobs.push({ id, group, status: "not-started", purpose: metadata.role,
      scheduled: metadata.scheduled !== false, profile: "new-isolated", ...metadata,
      command: { program: "node", cwd: ".", args: [entry, ...args, "--out", directory] },
      outputDirectory: directory, outputMustNotExist: true,
      observed: { mainPid: null, nativePids: null, rawSha256: null, terminal: null } });
    return directory;
  }
  for (const engine of ["codex", "claude"]) {
    for (const role of roles) addJob("growth-" + engine + "-" + role, "S4", scripts + "native-session-growth.mjs",
      ["--engine", engine, "--turns", "50"], {
        engine, role: role === "warmup" ? "warmup" : "measured", turnsPlanned: 50,
        expected: { turnReports: 50, nativeSessionFiles: 1, physicalExitRequired: true,
          closeGrowthMayBeNonzero: true, missingNativeHeap: null },
      });
  }
  for (const engine of engines) {
    for (const role of roles) {
      for (const sessions of [1, 2, 4]) {
        addJob("resources-" + engine + "-" + role + "-n" + sessions, "S5", scripts + "engine-resource-concurrency.mjs",
          ["--engine", engine, "--sessions", String(sessions)], {
            engine, role: role === "warmup" ? "warmup" : "measured", sessionsPlanned: sessions,
            expected: { resourcePhases: 4, completed: sessions, failed: 0, timeout: 0,
              realRegisteredPidRequired: true, overlapAcrossDistinctSessions: sessions,
              nativeHeap: null, throughputOrProviderLatency: null },
          });
      }
    }
  }
  const soakDirectory = addJob("soak-30m", "S5", desktop + "resource-soak.mjs",
    ["--duration-seconds", "1800", "--sample-seconds", "60", "--interval-ms", "2000", "--recovery-seconds", "30"], {
      role: "measured", measuredProfiles: 1, internalWarmupOperations: 2,
      fixedLoad: "alternate alpha/beta 300-row production UI",
      expected: { activeMsAtLeast: 1800000, idleObservationMsAtLeast: 30000, sameMainAndRendererIdentity: true,
        sampleIntervalMs: 60000, singleOperationDeadlineMs: 8500, forcedGc: false,
        worker: { status: "not-present", memory: null, cpu: null, heap: null } },
    });
  for (const engine of engines) addJob("failure-recheck-" + engine, "S5", scripts + "engine-resource-concurrency.mjs",
    ["--engine", engine, "--sessions", "2", "--fault-session", "1"], {
      engine, role: "optional-functional-recheck", scheduled: false, sessionsPlanned: 2,
      runIf: "source changed or receipt gap needs a targeted recheck",
      expected: { completed: 1, failed: 1, timeout: 0, wireAttemptCount: "observed independently, retries allowed" },
    });
  assert.equal(new Set(jobs.map(job => job.outputDirectory)).size, jobs.length);
  const entryPaths = new Set(entries.map(entry => entry.path));
  assert(jobs.every(job => entryPaths.has(job.command.args[0])));
  return {
    schemaVersion: 1, mode: "dry-run", dispatchCapability: false, outputRoot: path.relative(raw,outputRoot).split(path.sep).join("/"), outputRootBase: "evidence-root",
    runtime: { platform: process.platform, arch: process.arch, node: process.version },
    coveredScopes: { S4: ["F4 native logical session JSONL growth"],
      S5: ["H1/H2 boundary process resources", "H3 exposed heap boundary", "H4/I1/I2 offscreen UI soak", "I4 logical terminals"] },
    uncoveredScopes: ["physical disk I/O and fsync", "steady native idle", "full Desktop Main/Renderer/Worker",
      "native per-process JS heap", "real provider performance", "long-running tool/agent process trees"],
    workloads: {
      S4: { turnsPerProfile: 50, checkpoints: [1, 10, 50], prompt: "F4 fixed prompt.", reply: "F4 fixed reply.",
        fakeUsage: { codex: { input: 10, output: 5 }, claude: { input: 100, output: 5 }, pi: { input: 42, output: 7 } },
        newProfiles: { codex: { warmup: 1, measured: 3 }, claude: { warmup: 1, measured: 3 } },
        reusePi: { sample: piSample, warmup: 1, measured: 3, observedTurns: 200,
          condition: "reuse only within its recorded fixed-load/version scope; retain original provenance",
          optionalFallbackCommand: { program: "node", cwd: ".", args: [scripts + "pi-session-growth.mjs",
            "--turns", "50", "--runs", "3", "--out", "NEW_OUTPUT/S4/pi-new-profile-group"] } },
        outputs: ["report.json", "turn-1..50.json", "isolated native JSONL", "Pi summary.json when applicable"],
        integrity: ["source/binary before-after SHA", "each delta and prefix SHA", "native response ID",
          "source path/session ID", "close-after-physical-exit final SHA and added entry types"] },
      S5Resources: { ordering: "engine then warmup/run-1/run-2/run-3, each ladder 1→2→4",
        measuredLaddersPerEngine: 3, warmupLaddersPerEngine: 1,
        requestLoad: "one fixed prompt per fresh session, loopback SSE prefixes held for synchronized OS samples",
        phases: ["before-send", "all-model-requests-held", "streams-open-at-loopback", "after-terminals"],
        units: { cpuSeconds: "cumulative CPU seconds", memory: "bytes", nativeHeap: null },
        outputs: ["report.json", "resources-PHASE.json", "isolated synthetic profiles"],
        integrity: ["registered PID + Windows StartTime", "request interval covers active sample per session",
          "stream text receipt", "logical terminal source", "HTTP attempts separate from sessions",
          "PID unregister and physical exit", "source/binary before-after SHA"] },
      S5Soak: { measuredProfiles: 1, warmupOperationsWithinProfile: 2, activeSeconds: 1800, recoverySeconds: 30,
        cadenceMs: 2000, historyRowsPerCompanion: 300, sampleIntervalSeconds: 60,
        approximateOperations: 900, operationDenominator: "actual attempted, completed, timeout and failed",
        identity: "same Main/Renderer PID plus process creation time through active and recovery window",
        forcedGc: false, worker: "absent in this fixture, resource fields null",
        outputs: ["report.json", "journal.jsonl", "receipt-verification.json", "runtime/profile", "runtime/bundle"],
        futureVerification: { program: "node", cwd: ".", args: [desktop + "resource-soak-verify.mjs",
          soakDirectory, path.join(soakDirectory, "receipt-verification.json")] },
        eligibleOnlyIf: ["completed declared 1800s", "continuous minute samples and all cycle receipts",
          "same process identities", "30s unload recovery receipts", "clean shutdown and fixed raw SHA"] },
    },
    scheduling: { primaryJobsSerial: true, longSoakDedicatedWindow: true,
      maximumNativeChildrenInLadder: 4, additionalProcesses: ["one Node driver", "short-lived PowerShell sampler"],
      activeMeasuredWindowExcludesStartup: true, backgroundRebuildOrStressShouldBeSeparated: true },
    jobs, entryFiles: entries, evidence, issues,
    denominators: {
      plannedCollectors: jobs.filter(job => job.scheduled).length,
      optionalFunctionalCollectors: jobs.filter(job => !job.scheduled).length,
      optionalHistoricalRefreshCollectors: 1,
      started: 0, completed: 0, failed: 0, cancelled: 0, missingAfterDispatch: 0,
      evidenceReusedIsHistorical: true, dryRunModelRequests: 0, dryRunNativeProcessesStarted: 0,
    },
    failureAccounting: {
      warmupFailure: "retain warmup failure, keep its measured group partial until comparable workload succeeds, continue independent groups",
      afterDispatch: "each intended session remains in attempted; terminal missing is unknown, no replacement by zero",
      httpAttempts: "preserve every response/finish receipt independently of logical failed sessions",
      hardStop: "retain partial journal/profile; never accept incomplete same-PID window as 30-minute completed",
      sourceDrift: "record input changes and replan against current source; preserved earlier samples keep their historical scope",
    },
    sampleClassification: {
      historicalFormal: "Pi 50-turn evidence under original conditions",
      functionalOnly: "Codex/Claude three-turn and two-session receipts; 120s+30s UI evidence",
      futureMeasured: "all scheduled jobs here are planned and unstarted",
      diagnostic: "preserved rejected snapshots excluded from measured counts",
    },
    integrityScope: "SHA-256 of listed entry/runtime files and original evidence bytes, not a rebuilt historical checkout",
    status: issues.length ? "partial" : "ready-for-coordinator-review",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, file, extra] = process.argv.slice(2);
  assert(["--dry-run", "--verify"].includes(mode) && file && !extra,
    "Use --dry-run NEW.json or --verify EXISTING.json");
  const absolute = path.resolve(file);
  if (mode === "--dry-run") {
    const stem = path.basename(absolute, path.extname(absolute));
    assert(/^[A-Za-z0-9_-]{1,80}$/.test(stem), "Use an anonymous manifest filename");
    const manifest = await buildManifest(path.join(raw, stem + "-planned-runs"));
    await writeFile(absolute, JSON.stringify(manifest, null, 2), { flag: "wx" });
    console.log(JSON.stringify({ status: manifest.status, primaryJobs: manifest.denominators.plannedCollectors,
      optionalJobs: manifest.denominators.optionalFunctionalCollectors, entryFiles: manifest.entryFiles.length,
      evidenceFiles: manifest.evidence.length, issues: manifest.issues, manifestSha256: await hashFile(absolute) }));
    if (manifest.issues.length) process.exitCode = 1;
  } else {
    const prior = JSON.parse(await readFile(absolute, "utf8"));
    const current = await buildManifest(path.resolve(prior.outputRootBase === "evidence-root" ? raw : repo, prior.outputRoot));
    assert.deepEqual(current, prior, "Manifest sources, runtime or evidence changed");
    assert.equal(prior.issues.length, 0, "Manifest contains unresolved local evidence");
    assert.equal(prior.denominators.started, 0);
    console.log("S4_S5_MANIFEST_VERIFIED");
  }
}
