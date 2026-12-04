/** Isolated clone measurements through the production CodexAgent method. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
function options(args) {
  if (args.length === 1 && !args[0].startsWith("--")) {
    return { out: path.resolve(args[0]), rows: 10, bodyBytes: 512, runs: 1, warmups: 0, tailDrop: 0, anchorMode: "direct" };
  }
  const values = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!["--out", "--rows", "--runs", "--body-bytes", "--tail-drop", "--anchor-mode"].includes(args[i]) ||
        !args[i + 1] || args[i + 1].startsWith("--") || values.has(args[i])) {
      throw new Error("Expected --out NEW_DIRECTORY --rows 10..5000 --runs 1..3 [--body-bytes 64..4096]");
    }
    values.set(args[i], args[i + 1]);
  }
  function integer(name, minimum, maximum, fallback) {
    const value = Number(values.get(name) ?? fallback);
    if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`);
    return value;
  }
  if (!values.get("--out")) throw new Error("Missing --out NEW_DIRECTORY");
  const anchorMode = values.get("--anchor-mode") ?? "direct";
  if (!["direct", "timestamp"].includes(anchorMode)) throw new Error("Invalid --anchor-mode");
  return { tailDrop: integer("--tail-drop", 0, 1, 0), anchorMode,
    out: path.resolve(values.get("--out")), rows: integer("--rows", 10, 5000),
    bodyBytes: integer("--body-bytes", 64, 4096, 512), runs: integer("--runs", 1, 3, 1), warmups: 1 };
}
const workload = options(process.argv.slice(2));
await mkdir(workload.out); // Reject existing evidence directories.
async function sample(out, kind) {
  await mkdir(out);
  const home = path.join(out, "codex-home");
  const work = path.join(out, "work");
  const sessionDir = path.join(home, "sessions", "2026", "01", "01");
  await mkdir(sessionDir, { recursive: true });
  await mkdir(work);
  const binary = path.join(root, "apps/codex-package-bin/win32-x64/bin/codex.exe");
  const id = randomUUID();
  const sourceFile = path.join(sessionDir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const records = [{
    timestamp: "2026-01-01T00:00:00.000Z", ordinal: 0, type: "session_meta",
    payload: { id, session_id: id, timestamp: "2026-01-01T00:00:00.000Z", cwd: work,
      originator: "cindy-f3-smoke", cli_version: "0.153.4", source: "cli",
      history_mode: "paginated", model_provider: "probe" },
  }];
  const turns = [];
  for (let i = 0; i < workload.rows; i++) {
    const turnId = randomUUID();
    const startedAtMs = Date.parse("2026-01-01T00:00:00.000Z") + i * 10000;
    const timestamp = new Date(startedAtMs).toISOString();
    if (workload.tailDrop) {
      turns.push({ id: turnId, startedAtMs });
      records.push({ timestamp, ordinal: records.length, type: "event_msg",
        payload: { type: "task_started", turn_id: turnId, model_context_window: 200000,
          collaboration_mode_kind: "default" } });
    }
    records.push({
      timestamp, ordinal: records.length, type: "response_item",
      payload: { type: "message", role: "user",
        content: [{ type: "input_text", text: `synthetic-f3-${i}`.padEnd(workload.bodyBytes, "x") }] },
    });
    if (workload.tailDrop) {
      records.push({ timestamp, ordinal: records.length, type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `synthetic-reply-${i}` }] } });
      records.push({ timestamp: new Date(startedAtMs + 1000).toISOString(), ordinal: records.length,
        type: "event_msg", payload: { type: "task_complete", turn_id: turnId,
          last_agent_message: `synthetic-reply-${i}` } });
    }
  }
  const retainedRows = workload.rows - workload.tailDrop;
  const expectedItems = records.filter(record => record.type === "response_item")
    .slice(0, workload.tailDrop ? retainedRows * 2 : retainedRows);
  let sourceText = records.map(record => JSON.stringify(record)).join("\n") + "\n";
  await writeFile(sourceFile, sourceText, { flag: "wx" });
  await writeFile(path.join(home, "config.toml"), [
    'model="probe-model"', 'model_provider="probe"',
    '[model_providers.probe]', 'name="Offline probe"', 'base_url="http://127.0.0.1:1"',
    'wire_api="responses"', 'requires_openai_auth=false', 'request_max_retries=0', 'stream_max_retries=0',
  ].join("\n"), { flag: "wx" });
  const fingerprintFiles = [fileURLToPath(import.meta.url), path.join(root, "packages/maker-core/src/agents/codex/index.ts")];
  async function fingerprint() {
    return createHash("sha256").update(Buffer.concat(await Promise.all(fingerprintFiles.map(file => readFile(file))))).digest("hex");
  }
  const sourceSha256Before = await fingerprint();
  const report = { schema: "cindy-codex-fork-sample", sourceFile, sourceRows: workload.rows, bodyBytes: workload.bodyBytes, tailDrop: workload.tailDrop, anchorMode: workload.anchorMode, turns, kind, rpc: [], processes: [] };
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const vite = await createServer({ root: path.join(root, "packages/maker-core"), configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: "custom" });
  let agent;
  let verifier;
  let preflight;
  let phase = "source-index";
  let restore;
  let recordedChildFile;
  let modulesBefore;
  async function moduleFingerprint() {
    const files = [...new Set([...vite.moduleGraph.idToModuleMap.values()]
      .map(module => module.file).filter(file => file && path.isAbsolute(file)))].sort();
    const entries = await Promise.all(files.map(async file => ({
      file: path.relative(root, file), sha256: createHash("sha256").update(await readFile(file)).digest("hex"),
    })));
    return { sha256: createHash("sha256").update(JSON.stringify(entries)).digest("hex"), entries };
  }
  const packageFile = path.join(root, "apps/codex-package-bin/win32-x64/codex-package.json");
  async function binaryFingerprint() {
    return {
      binary: createHash("sha256").update(await readFile(binary)).digest("hex"),
      package: createHash("sha256").update(await readFile(packageFile)).digest("hex"),
    };
  }
  report.binaryBefore = await binaryFingerprint();
  report.binaryVersion = execFileSync(binary, ["--version"], {
    encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      CODEX_HOME: home, HOME: out, USERPROFILE: out },
  }).trim();
  try {
    const { CodexAgent } = await vite.ssrLoadModule("/src/agents/codex/index.ts");
    const { AppServerHost } = await vite.ssrLoadModule("/src/agents/codex/app-server/host.ts");
    const { createStdioTransport } = await vite.ssrLoadModule("/src/agents/codex/app-server/stdioTransport.ts");
    modulesBefore = await moduleFingerprint();
    const original = AppServerHost.prototype.request;
    // Pass-through observation inside this standalone SSR runtime, with bounded smoke deadlines.
    AppServerHost.prototype.request = async function(method, params, options) {
      const entry = { phase, method, params, completed: false };
      report.rpc.push(entry);
      try {
        const result = await original.call(this, method, params, { timeoutMs: 15000, ...options });
        entry.completed = true;
        if (method === "thread/turns/list") entry.response = result;
        return result;
      } catch (error) {
        entry.error = { name: error.name, message: error.message, code: error.code };
        throw error;
      }
    };
    restore = () => { AppServerHost.prototype.request = original; };
    const env = { CODEX_HOME: home, HOME: out, USERPROFILE: out, OPENAI_API_KEY: "synthetic-offline-invalid",
      APPDATA: out, LOCALAPPDATA: out, XDG_CONFIG_HOME: out, XDG_DATA_HOME: out };
    if (workload.tailDrop) {
      preflight = new AppServerHost({ logger, clientInfo: { name: "cindy-f3-source-index", version: "0.0.0" },
        createTransport: () => createStdioTransport({ binaryPath: binary, cwd: work,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
          extraArgs: ["--disable", "plugins", "--disable", "remote_plugin", "-c", 'cli_auth_credentials_store="ephemeral"'] }),
      });
      await writeFile(path.join(out, "source-before-index.jsonl"), sourceText, { flag: "wx" });
      await preflight.request("thread/resume", { threadId: id, path: sourceFile, model: "probe-model",
        cwd: work, approvalPolicy: "never", sandbox: "read-only" });
      await preflight.retire("synthetic source indexing complete");
      const preparedText = await readFile(sourceFile, "utf8");
      assert.ok(preparedText.startsWith(sourceText));
      report.sourceIndexAddedTypes = preparedText.slice(sourceText.length).trim().split("\n")
        .filter(Boolean).map(line => JSON.parse(line).payload?.type);
      assert.ok(report.sourceIndexAddedTypes.every(type => type === "thread_settings_applied"));
      sourceText = preparedText;
      await writeFile(path.join(out, "source-method-baseline.jsonl"), sourceText, { flag: "wx" });
    }
    phase = "fork-method";
    agent = new CodexAgent({
      binaryPath: binary, logger, disableCodexPluginRuntime: true,
      runtimeConfig: {},
      auth: { getState: async () => ({ authenticated: true, authSource: "api-key" }),
        getAuthEnv: async () => env, triggerLogin: async () => ({ authenticated: true }), logout: async () => {} },
      resolveCodexLocalAuthPolicy: () => "isolated",
      prepareCodexResumeSession: async () => sourceFile,
      recordCodexThreadLocation: async (_id, _home, file) => { recordedChildFile = file; },
      resolveCodexThreadStorage: async () => ({ historyHome: home, sqliteHome: home, rolloutPath: sourceFile }),
      registerLocalCodexAppServerProcess: ({ pid, role }) => {
        const entry = { pid, role, unregistered: false };
        report.processes.push(entry);
        return () => { entry.unregistered = true; };
      },
    });
    const forkStarted = performance.now();
    const boundary = workload.tailDrop ? workload.anchorMode === "timestamp"
      ? { forkAtTimestampMs: turns.at(-1).startedAtMs - 1000 }
      : { lastTurnId: turns.at(-2).id } : {};
    report.requestedBoundary = boundary;
    const fork = await agent.forkSdkSession({ sourceSdkSessionId: id, workingDir: work,
      tailTurnsToDrop: workload.tailDrop, ...boundary });
    report.forkCallMs = performance.now() - forkStarted;
    report.usedNativeForkAnchor = fork.usedNativeForkAnchor === true;
    report.childId = fork.newSdkSessionId;
    const childFile = recordedChildFile;
    assert.equal(typeof childFile, "string");
    assert.ok(path.resolve(childFile).startsWith(path.resolve(home) + path.sep));
    const readStarted = performance.now();
    const childText = await readFile(childFile, "utf8");
    report.childReadMs = performance.now() - readStarted;
    report.sourceUnchangedAtReturn = (await readFile(sourceFile, "utf8")) === sourceText;
    report.processesClosedAtReturn = report.processes.length === 1 &&
      report.processes.every(entry => {
        try { process.kill(entry.pid, 0); return false; } catch (error) { return error.code === "ESRCH" && entry.unregistered; }
      });
    report.rollbackRequested = report.rpc.some(entry => entry.method === "thread/rollback");

    report.childFile = childFile;
    report.childFirstReadBytes = Buffer.byteLength(childText);
    await writeFile(path.join(out, "child-first-read.jsonl"), childText, { flag: "wx" });
    phase = "child-verifier";
    verifier = new AppServerHost({ logger, clientInfo: { name: "cindy-f3-verifier", version: "0.0.0" },
      createTransport: () => createStdioTransport({ binaryPath: binary, cwd: work,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
        extraArgs: ["--disable", "plugins", "--disable", "remote_plugin", "-c", 'cli_auth_credentials_store="ephemeral"'] }),
    });
    const childRecords = childText.trim().split("\n").map(JSON.parse);
    const meta = childRecords.find(entry => entry.type === "session_meta")?.payload;
    assert.notEqual(meta.id, id);
    const base = meta.history_base;
    let inherited = [];
    if (base) {
      assert.equal(base.thread_id, id);
      const bytes = await readFile(sourceFile);
      inherited = bytes.subarray(0, base.end_byte_offset).toString("utf8").trim().split("\n").map(JSON.parse);
      assert.equal(inherited.length, base.end_ordinal_exclusive);
    }
    const logical = [...inherited, ...childRecords];
    const items = logical.filter(entry => entry.type === "response_item");
    assert.deepEqual(items.slice(0, expectedItems.length).map(entry => entry.payload),
      expectedItems.map(entry => entry.payload));
    const added = items.slice(expectedItems.length);
    assert.equal(added.length, workload.tailDrop ? 0 : 1);
    if (!workload.tailDrop) {
      assert.deepEqual(added[0].payload.internal_chat_message_metadata_passthrough, {
        content_item_kinds: ["generic.turn_aborted"],
        content_item_metadata: [{ provenance: { type: "harness", hook: false } }],
      });
      assert.equal(added[0].payload.content.length, 1);
      assert.equal(added[0].payload.content[0].type, "input_text");
      assert.ok(added[0].payload.content[0].text.startsWith("<turn_aborted>"));
    }
    if (workload.tailDrop) assert.ok(report.usedNativeForkAnchor);
    report.nativeAddedUserMessageKinds = workload.tailDrop ? [] : ["generic.turn_aborted"];
    report.originalUserRows = retainedRows;
    report.childLogicalRows = items.filter(entry => entry.payload.role === "user").length;
    report.childAssistantRows = items.filter(entry => entry.payload.role === "assistant").length;
    report.childBytes = Buffer.byteLength(childText);
    const resumeStarted = performance.now();
    const resumed = await verifier.request("thread/resume", { threadId: fork.newSdkSessionId,
      path: childFile, model: "probe-model", cwd: work, approvalPolicy: "never", sandbox: "read-only" });
    report.freshHostResumeMs = performance.now() - resumeStarted;
    assert.equal(await realpath(resumed.thread.path), await realpath(childFile));
    report.resumeOnFreshHost = resumed.thread.id === fork.newSdkSessionId;
    await writeFile(path.join(out, "resume-response.json"), JSON.stringify(resumed, null, 2), { flag: "wx" });
    assert.ok(report.sourceUnchangedAtReturn && report.processesClosedAtReturn && report.resumeOnFreshHost);
    assert.equal(report.rollbackRequested, false);
    report.sourceUnchangedAfterResume = (await readFile(sourceFile, "utf8")) === sourceText;
    assert.ok(report.sourceUnchangedAfterResume);
    report.passed = true;
  } catch (error) {
    report.passed = false;
    report.error = { name: error.name, message: error.message, stack: error.stack };

  } finally {
    const cleanup = await Promise.allSettled([
      verifier?.retire("functional verification complete"), preflight?.retire("source indexing cleanup"), agent?.dispose(),
    ]);
    report.cleanupSucceeded = cleanup.every(result => result.status === "fulfilled");
    report.sourceUnchangedAfterCleanup = (await readFile(sourceFile, "utf8")) === sourceText;
    report.processesClosedAfterCleanup = report.processes.every(entry => {
      try { process.kill(entry.pid, 0); return false; }
      catch (error) { return error.code === "ESRCH" && entry.unregistered; }
    });
    if (!report.sourceUnchangedAfterCleanup || !report.processesClosedAfterCleanup) report.passed = false;
    if (!report.cleanupSucceeded) report.passed = false;
    restore?.();
    report.modulesBefore = modulesBefore;
    report.modulesAfter = await moduleFingerprint();
    if (modulesBefore?.sha256 !== report.modulesAfter.sha256) report.passed = false;
    await vite.close();
    report.sourceSha256Before = sourceSha256Before;
    report.sourceSha256 = await fingerprint();
    if (sourceSha256Before !== report.sourceSha256) report.passed = false;
    report.binaryAfter = await binaryFingerprint();
    if (JSON.stringify(report.binaryBefore) !== JSON.stringify(report.binaryAfter)) report.passed = false;
    report.execution = { sourceMode: "Vite SSR, no emitted Desktop build", node: process.version,
      platform: process.platform, arch: process.arch, cpuCount: os.cpus().length };

    await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
    console.log(JSON.stringify({ passed: report.passed, error: report.error?.message, report: path.join(out, "report.json") }));
  }

  return report;
}
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) };
}
const reports = [];
for (let i = -workload.warmups; i < workload.runs; i++) {
  const result = await sample(path.join(workload.out, i < 0 ? "warmup" : `run-${i + 1}`),
    i < 0 ? "warmup" : "measured");
  reports.push(result);
  if (!result.passed) break;
}
const measured = reports.filter(report => report.kind === "measured");
const complete = reports.length === workload.runs + workload.warmups && reports.every(report => report.passed);
const summary = { schemaVersion: 1, workload, complete, reports,
  purpose: workload.tailDrop ? "functional native boundary check" : "clone timing",
  excluded: ["model first turn", "Desktop IPC and Renderer", "OS durable fsync", "remote Codex",
    ...(workload.tailDrop ? [] : ["tail-drop and native turn anchors"]), "legacy rollback"],
  metrics: complete ? Object.fromEntries(["forkCallMs", "childReadMs", "freshHostResumeMs"].map(name =>
    [name, distribution(measured.map(report => report[name]))])) : null };
await writeFile(path.join(workload.out, "summary.json"), JSON.stringify(summary, null, 2), { flag: "wx" });
if (!complete) process.exitCode = 1;
