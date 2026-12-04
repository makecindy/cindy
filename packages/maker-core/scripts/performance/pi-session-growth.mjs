/** Pi production local-session JSONL growth with a loopback-only synthetic provider. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const args = process.argv.slice(2);
const values = new Map();
for (let i = 0; i < args.length; i += 2) {
  if (!["--turns", "--runs", "--out"].includes(args[i]) || !args[i + 1] ||
      args[i + 1].startsWith("--") || values.has(args[i])) throw new Error("Expected --turns 1..50 --runs 1..3 --out NEW_DIRECTORY");
  values.set(args[i], args[i + 1]);
}
const turns = Number(values.get("--turns"));
const runs = Number(values.get("--runs"));
assert(Number.isInteger(turns) && turns >= 1 && turns <= 50);
assert(Number.isInteger(runs) && runs >= 1 && runs <= 3);
assert(values.get("--out"));
const out = path.resolve(values.get("--out"));
await mkdir(out);
const piBinary = path.join(root, "apps/pi-bin", `${process.platform}-${process.arch}`, process.platform === "win32" ? "pi.exe" : "pi");
const rgBinary = path.join(root, "apps/ripgrep-bin", `${process.platform}-${process.arch}`, process.platform === "win32" ? "rg.exe" : "rg");
const sha = data => createHash("sha256").update(data).digest("hex");
const sourceFiles = [fileURLToPath(import.meta.url), path.join(root, "packages/maker-core/src/agents/pi/index.ts"),
  path.join(root, "packages/maker-core/src/agents/pi/translator.ts")];
async function fingerprint() {
  return sha(Buffer.concat(await Promise.all(sourceFiles.map(file => readFile(file)))));
}
async function nativeFingerprint() {
  return { binary: sha(await readFile(piBinary)),
    package: sha(await readFile(path.join(path.dirname(piBinary), "package.json"))) };
}
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const fixturePrompt = "F4 fixed prompt.";
const fixtureReply = "F4 fixed reply.";
const requests = [];
const server = createHttpServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  const responseId = `msg_f4_${requests.length + 1}`;
  requests.push({ method: req.method, url: req.url, bytes, responseId });
  const events = [
    { type: "message_start", message: { id: responseId, type: "message", role: "assistant",
      model: "pi-test-model", content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: fixtureReply } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const vite = await createViteServer({ root: path.join(root, "packages/maker-core"), configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: "custom" });

async function snapshot(file) {
  try { return await readFile(file); }
  catch (error) { if (error.code === "ENOENT") return Buffer.alloc(0); throw error; }
}
function entries(bytes) {
  const text = bytes.toString("utf8");

  assert(!text || text.endsWith("\n"), "Incomplete JSONL trailing line");
  return text.trim() ? text.trim().split("\n").map(JSON.parse) : [];
}
function counts(records) {
  const result = {};
  for (const record of records) result[record.type] = (result[record.type] ?? 0) + 1;
  return result;
}
function textOf(message) {
  return typeof message.content === "string" ? message.content :
    message.content.filter(block => block.type === "text").map(block => block.text).join("");
}
async function bounded(promise, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout at ${label}`)), 15000);
  })]); } finally { clearTimeout(timer); }
}
async function sample(PiAgent, dir, kind) {
  await mkdir(dir);
  const home = path.join(dir, "pi-home");
  const work = path.join(dir, "work");
  await mkdir(home);
  await mkdir(work);
  const report = { kind, turns: [], processes: [], passed: false, sourceBefore: await fingerprint(),
    nativeBefore: await nativeFingerprint(), compactionEvents: 0, failures: 0, initialEntries: [] };
  const nativeHistograms = [];
  const sampleLogger = { ...logger, child: () => sampleLogger,
    info(label, data) {
      if (label.startsWith("pi rpc turn frame histogram")) nativeHistograms.push({ ...data.frames });
    } };
  const requestStart = requests.length;
  let agent;
  let handle;
  let sessionFile;
  try {
    agent = new PiAgent({
      binaryPath: piBinary, logger: sampleLogger,
      auth: { getState: async () => ({ authenticated: true, authSource: "api-key" }),
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: "synthetic-f4-invalid", HOME: home,
          USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {} },
      runtimeConfig: { endpoint, managedExecutablePaths: { ripgrep: rgBinary } },
      capabilityAdditions: { availableModels: [{ id: "pi-test-model", displayName: "Synthetic model",
        contextWindow: 200000, efforts: [], defaultEffort: null }] },
      resolvePiAgentHome: () => home, resolvePiGlobalContextHome: () => home,
      resolvePiGatewayModelApi: () => "anthropic-messages",
      registerLocalAgentProcess: ({ pid, role }) => {
        const record = { pid, role, unregistered: false };
        report.processes.push(record);
        return () => { record.unregistered = true; };
      },
    });
    handle = await bounded(agent.startSession({ sessionId: "f4-synthetic", workingDir: work,
      model: "pi-test-model", permissionMode: "bypassPermissions" }), "start");
    const iterator = handle.events()[Symbol.asyncIterator]();
    while (!sessionFile) {
      const next = await bounded(iterator.next(), "session-id");
      assert(!next.done);
      if (next.value.type === "session_id") sessionFile = next.value.data;
    }
    assert.equal(typeof sessionFile, "string");
    assert(path.resolve(sessionFile).startsWith(home + path.sep));
    report.sessionFile = sessionFile;
    let previous = await snapshot(sessionFile);
    report.initialBytes = previous.length;
    report.initialEntries = entries(previous).map(({ type, id, parentId }) => ({ type, id, parentId }));
    const seen = new Set(report.initialEntries.map(entry => entry.id).filter(Boolean));
    let parentEntryId = entries(previous).filter(entry => entry.type !== "session").at(-1)?.id ?? null;
    for (let turn = 1; turn <= turns; turn++) {
      const beforeRequests = requests.length;
      const beforeHistograms = nativeHistograms.length;
      await bounded(handle.send({ type: "user", content: fixturePrompt }), "send");
      const eventTypes = {};
      let terminal;
      while (!terminal) {
        const next = await bounded(iterator.next(), "turn-done");
        assert(!next.done);
        const event = next.value;
        eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
        if (event.type === "compact_boundary") report.compactionEvents++;
        if (event.type === "error") throw new Error("Pi turn error event");
        if (event.type === "done") terminal = event.data?.status ?? "unknown";
      }
      assert.equal(terminal, "completed");
      assert.equal(requests.length - beforeRequests, 1);
      const after = await snapshot(sessionFile);
      assert(after.subarray(0, previous.length).equals(previous), "Native history prefix changed");
      const delta = after.subarray(previous.length);
      const added = entries(delta);
      const messages = added.filter(entry => entry.type === "message" && ["user", "assistant"].includes(entry.message?.role));
      assert.equal(messages.length, 2);
      assert.deepEqual(messages.map(entry => entry.message.role), ["user", "assistant"]);
      assert.equal(textOf(messages[0].message), fixturePrompt);
      assert.equal(textOf(messages[1].message), fixtureReply);
      assert.equal(messages[1].message.responseId, requests.at(-1).responseId);
      for (const entry of added) {
        if (entry.type !== "session" && entry.id) {
          assert.equal(entry.parentId ?? null, parentEntryId);
          parentEntryId = entry.id;
        }
        if (entry.id) { assert(!seen.has(entry.id)); seen.add(entry.id); }
      }
      const nativeFrames = {};
      for (const histogram of nativeHistograms.slice(beforeHistograms)) {
        for (const [type, count] of Object.entries(histogram)) nativeFrames[type] = (nativeFrames[type] ?? 0) + count;
      }
      assert.equal(nativeFrames.agent_settled, 1);
      const deltaLines = delta.toString("utf8").trimEnd().split("\n");
      const record = { turn, nativeFrames, beforeBytes: previous.length, afterBytes: after.length, deltaBytes: delta.length,
        fileSha256: sha(after), deltaSha256: sha(delta), entryCounts: counts(added),
        entries: added.map((entry, index) => ({ bytes: Buffer.byteLength(deltaLines[index] + "\n"), type: entry.type, id: entry.id, parentId: entry.parentId,
          role: entry.message?.role, messageId: entry.message?.id, responseId: entry.message?.responseId, timestamp: entry.timestamp })),
        responseId: requests.at(-1).responseId, gatewayRequestCount: requests.length - beforeRequests,
        terminal, eventTypes, compactionEntries: added.filter(entry => entry.type === "compaction").length };
      report.turns.push(record);
      await writeFile(path.join(dir, `turn-${turn}.json`), JSON.stringify(record, null, 2), { flag: "wx" });
      previous = after;
    }
    report.beforeCloseBytes = previous.length;
    report.beforeCloseSha256 = sha(previous);
    report.totalEntryCounts = counts(entries(previous));
    report.userMessages = entries(previous).filter(entry => entry.type === "message" && entry.message.role === "user").length;
    report.assistantMessages = entries(previous).filter(entry => entry.type === "message" && entry.message.role === "assistant").length;
    assert.equal(report.userMessages, turns);
    assert.equal(report.assistantMessages, turns);
    report.passed = true;
  } catch (error) {
    report.failures++;
    report.error = { name: error.name, message: error.message };
  } finally {
    const cleaned = await Promise.allSettled([handle?.close()]);
    cleaned.push(...await Promise.allSettled([agent?.dispose()]));
    report.cleanupSucceeded = cleaned.every(result => result.status === "fulfilled");
    if (sessionFile) {
      const closed = await snapshot(sessionFile);
      report.afterCloseBytes = closed.length;
      report.afterCloseSha256 = sha(closed);
      report.closeChanged = report.beforeCloseSha256 !== sha(closed);
      if (report.beforeCloseSha256) {
        report.closeAddedBytes = closed.length - report.beforeCloseBytes;
        report.closeAddedEntryCounts = counts(entries(closed.subarray(report.beforeCloseBytes)));
        if (sha(closed.subarray(0, report.beforeCloseBytes)) !== report.beforeCloseSha256) report.passed = false;
      }
    }
    report.sourceAfter = await fingerprint();
    report.nativeAfter = await nativeFingerprint();
    report.gatewayRequests = requests.slice(requestStart);
    report.nativeCompactionStartCount = nativeHistograms.reduce((sum, frames) => sum + (frames.compaction_start ?? 0), 0);
    report.nativeCompactionEndCount = nativeHistograms.reduce((sum, frames) => sum + (frames.compaction_end ?? 0), 0);
    report.processesExitedAfterClose = report.processes.length > 0 && report.processes.every(entry => {
      try { process.kill(entry.pid, 0); return false; }
      catch (error) { return error.code === "ESRCH" && entry.unregistered; }
    });
    if (!report.processesExitedAfterClose) report.passed = false;
    report.passed = report.passed && report.cleanupSucceeded && report.sourceBefore === report.sourceAfter &&
      JSON.stringify(report.nativeBefore) === JSON.stringify(report.nativeAfter);
    await writeFile(path.join(dir, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
  }
  return report;
}
const reports = [];
try {
  const { PiAgent } = await vite.ssrLoadModule("/src/agents/pi/index.ts");
  for (let i = -1; i < runs; i++) {
    const report = await sample(PiAgent, path.join(out, i < 0 ? "warmup" : `run-${i + 1}`),
      i < 0 ? "warmup" : "measured");
    reports.push(report);
    console.log(JSON.stringify({ sample: i, passed: report.passed, turns: report.turns.length, error: report.error }));
    if (!report.passed) break;
  }
} finally {
  await vite.close();
  await new Promise(resolve => server.close(resolve));
}
const complete = reports.length === runs + 1 && reports.every(report => report.passed);
await writeFile(path.join(out, "summary.json"), JSON.stringify({ schemaVersion: 1, complete, turns, runs,
  warmups: 1, reports, environment: { node: process.version, platform: process.platform,
    arch: process.arch, cpuCount: os.cpus().length }, checkpoints: [1, 10, 50].filter(turn => turn <= turns) }, null, 2),
  { flag: "wx" });
if (!complete) process.exitCode = 1;
