/** F4 native Codex/Claude growth. One synthetic production session per invocation. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const values = new Map();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  if (!["--engine", "--turns", "--out"].includes(args[i]) || !args[i + 1] ||
      args[i + 1].startsWith("--") || values.has(args[i])) throw new Error("Expected --engine codex|claude --turns 1..50 --out NEW_DIRECTORY");
  values.set(args[i], args[i + 1]);
}
const engine = values.get("--engine");
const turns = Number(values.get("--turns"));
assert(["codex", "claude"].includes(engine));
assert(Number.isInteger(turns) && turns >= 1 && turns <= 50);
assert(values.get("--out"));
const out = path.resolve(values.get("--out"));
await mkdir(out);
const home = path.join(out, "native-home");
const work = path.join(out, "work");
await mkdir(home);
await mkdir(work);
const codex = engine === "codex";
const binary = path.join(root, codex ? "apps/codex-package-bin/win32-x64/bin/codex.exe" :
  "apps/claude-code-bin/win32-x64/claude.exe");
const sourceDirectory = path.join(root, "packages/maker-core/src/agents", codex ? "codex" : "claude-code");
const sourceFiles = [fileURLToPath(import.meta.url), path.join(sourceDirectory, "index.ts"),
  path.join(sourceDirectory, "translator.ts")];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
async function fingerprint() { return sha(Buffer.concat(await Promise.all(sourceFiles.map(file => readFile(file))))); }
async function filesBelow(directory) {
  let listing;
  try { listing = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const files = [];
  for (const entry of listing) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(file));
    else if (entry.isFile() && file.endsWith(".jsonl")) files.push(file);
  }
  return files;
}
async function bytesAt(file) {
  if (!file) return Buffer.alloc(0);
  try { return await readFile(file); }
  catch (error) { if (error.code === "ENOENT") return Buffer.alloc(0); throw error; }
}
function rows(bytes) {
  const text = bytes.toString("utf8");
  assert(!text || text.endsWith("\n"), "Incomplete native JSONL line");
  return text.trim() ? text.trim().split("\n").map(JSON.parse) : [];
}
function messageOf(row) {
  if (codex) return row.type === "response_item" && row.payload?.type === "message" ? row.payload : null;
  return ["user", "assistant"].includes(row.type) ? row.message : null;
}
function textOf(message) {
  return typeof message.content === "string" ? message.content :
    (message.content ?? []).filter(block => ["text", "input_text", "output_text"].includes(block.type))
      .map(block => block.text).join("");
}
function counts(entries) {
  const result = {};
  for (const entry of entries) {
    const key = entry.payload?.type ? `${entry.type}/${entry.payload.type}` : entry.type;
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout-${label}`)), 20000);
    })]);
  } finally { clearTimeout(timer); }
}
const prompt = "F4 fixed prompt.";
const reply = "F4 fixed reply.";
const requests = [];
const server = createHttpServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  if (req.url?.includes("count_tokens")) {
    requests.push({ kind: "token-count", bytes, status: 200 });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  if (!req.url?.includes(codex ? "/responses" : "/messages")) {
    requests.push({ kind: "unexpected", bytes, status: 404 });
    res.writeHead(404).end("{}");
    return;
  }
  const index = requests.filter(request => request.kind === "model").length + 1;
  const messageId = `msg_f4_${index}`;
  const responseId = codex ? `resp_f4_${index}` : messageId;
  requests.push({ kind: "model", bytes, status: 200, messageId, responseId });
  const item = { type: "message", id: messageId, role: "assistant", status: "completed",
    content: [{ type: "output_text", text: reply, annotations: [] }] };
  const events = codex ? [
    { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: responseId, status: "completed", output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ] : [
    { type: "message_start", message: { id: messageId, type: "message", role: "assistant",
      model: "claude-sonnet-4-5-20250929", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const report = { schema: "cindy-native-session-growth", engine, turnsPlanned: turns,
  turns: [], processes: [], passed: false, compactionEvents: 0, failureEvents: 0 };
const vite = await createViteServer({ root: path.join(root, "packages/maker-core"), configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: "custom" });
let agent;
let handle;
let sessionFile;
let previous = Buffer.alloc(0);
const nativeRoot = path.join(home, codex ? "sessions" : "projects");
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const model = codex ? "gpt-6-astra" : "claude-sonnet-4-5-20250929";
function register({ pid, role }) {
  const entry = { pid, role, unregistered: false };
  report.processes.push(entry);
  return () => { entry.unregistered = true; };
}
try {
  report.sourceBefore = await fingerprint();
  report.binaryBefore = sha(await readFile(binary));
  const module = await vite.ssrLoadModule(codex ? "/src/agents/codex/index.ts" : "/src/agents/claude-code/index.ts");
  const Agent = codex ? module.CodexAgent : module.ClaudeCodeAgent;
  const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home,
    OPENAI_API_KEY: "", CODEX_API_KEY: "", ANTHROPIC_API_KEY: "invalid-loopback-fixture-key",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
    NO_PROXY: "127.0.0.1,localhost" };
  agent = new Agent({
    binaryPath: binary, logger, runtimeConfig: codex ? {} : { endpoint },
    auth: { getState: async () => ({ authenticated: true, authSource: "api-key" }),
      getAuthEnv: async () => env, triggerLogin: async () => ({ authenticated: true }), logout: async () => {} },
    registerLocalAgentProcess: register, registerLocalCodexAppServerProcess: register,
    ...(codex ? {
      disableCodexPluginRuntime: true, resolveCodexLocalAuthPolicy: () => "isolated",
      prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: ["-c", 'model_provider="fixture"', "-c",
          `model_providers.fixture={name="Local F4 fixture",base_url="${endpoint}/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}`,
          "-c", "check_for_update_on_startup=false", "-c", "analytics.enabled=false",
          "-c", "features.code_mode=false", "-c", 'mcp_servers.cindy_memory={command="false",enabled=false}'],
        extraEnv: {},
      }),
    } : {}),
  });
  handle = await bounded(agent.startSession({ sessionId: "f4-synthetic", model,
    workingDir: work, permissionMode: "bypassPermissions", makerMemoryEnabled: false }), "start");
  const initialFiles = await filesBelow(nativeRoot);
  assert(initialFiles.length <= 1, "Unexpected initial native files");
  sessionFile = initialFiles[0];
  previous = await bytesAt(sessionFile);
  report.initialBytes = previous.length;
  report.initialFileCount = initialFiles.length;
  const iterator = handle.events()[Symbol.asyncIterator]();
  const knownMessages = new Set();
  let sdkSessionId;
  for (let turn = 1; turn <= turns; turn++) {
    const beforeRequestCount = requests.filter(request => request.kind === "model").length;
    const eventTypes = {};
    let terminal;
    await bounded(handle.send({ type: "user", content: prompt }, { throwOnStartFailure: true }), "send");
    while (!terminal) {
      const next = await bounded(iterator.next(), "done");
      assert(!next.done, "Event stream ended before done");
      const event = next.value;
      eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1;
      if (event.type === "session_id") {
        if (sdkSessionId) assert.equal(event.data, sdkSessionId, "Native session changed");
        sdkSessionId = event.data;
      }
      if (event.type === "compact_boundary") report.compactionEvents++;
      if (event.type === "error") { report.failureEvents++; throw new Error("native-error-event"); }
      if (event.type === "done") {
        terminal = codex ? event.data?.raw?.status ?? "unknown" : event.data?.is_error ? "error" :
          event.data?.subtype === "success" ? "completed" : "unknown";
      }
    }
    assert.equal(terminal, "completed");
    const modelRequests = requests.filter(request => request.kind === "model");
    assert.equal(modelRequests.length - beforeRequestCount, 1, "Unexpected model request count");
    const files = await filesBelow(nativeRoot);
    assert.equal(files.length, 1, "Native source file unavailable or split");
    if (sessionFile) assert.equal(files[0], sessionFile);
    sessionFile = files[0];
    report.sessionFile = sessionFile;
    report.sdkSessionId = sdkSessionId;
    report.sdkSessionId = sdkSessionId;
    assert.equal(typeof sdkSessionId, "string");
    assert(path.basename(sessionFile).endsWith(sdkSessionId + ".jsonl"), "Session ID/file mismatch");
    const after = await readFile(sessionFile);
    assert(after.subarray(0, previous.length).equals(previous), "Native history prefix changed");
    const delta = after.subarray(previous.length);
    const additions = rows(delta);
    const allMessages = additions.map(row => ({ row, message: messageOf(row) }))
      .filter(entry => ["user", "assistant"].includes(entry.message?.role));
    const messages = allMessages.filter(entry => !codex || entry.message.role === "assistant" ||
      entry.message.internal_chat_message_metadata_passthrough?.content_item_kinds?.includes("user.text"));
    const runtimeUsers = allMessages.filter(row => !messages.includes(row));
    for (const row of runtimeUsers) {
      assert.equal(turn, 1, "Unexpected runtime user message after first turn");
      assert.deepEqual(row.message.internal_chat_message_metadata_passthrough.content_item_kinds,
        ["environments.environment_context"]);
    }
    assert.deepEqual(messages.map(entry => entry.message.role), ["user", "assistant"]);
    assert.equal(textOf(messages[0].message), prompt);
    assert.equal(textOf(messages[1].message), reply);
    const request = modelRequests.at(-1);
    assert.equal(messages[1].message.id, request.messageId, "Provider assistant ID mismatch");
    for (const entry of messages) {
      const identity = codex ? entry.row.ordinal : entry.row.uuid;
      assert(identity !== undefined && identity !== null, "Native message identity missing");
      assert(!knownMessages.has(identity), "Duplicate native message identity");
      knownMessages.add(identity);
    }
    const deltaLines = delta.toString("utf8").trimEnd().split("\n");
    const record = { turn, beforeBytes: previous.length, afterBytes: after.length, deltaBytes: delta.length,
      deltaSha256: sha(delta), fileSha256: sha(after), terminal, eventTypes, entryCounts: counts(additions),
      providerMessageId: request.messageId, providerResponseId: request.responseId,
      entries: additions.map((row, index) => ({ type: row.type, kind: row.payload?.type ?? row.subtype ?? null,
        ordinal: row.ordinal ?? null, uuid: row.uuid ?? null, parentUuid: row.parentUuid ?? null,
        role: messageOf(row)?.role ?? null, providerMessageId: messageOf(row)?.id ?? null,
        contentKinds: messageOf(row)?.internal_chat_message_metadata_passthrough?.content_item_kinds ?? null,
        turnId: row.payload?.turn_id ?? row.turn_id ?? null, bytes: Buffer.byteLength(deltaLines[index] + "\n") })),
      nativeRuntimeUserRows: runtimeUsers.length,
      compactionEntries: additions.filter(row => /compact/.test(row.type) || /compact/.test(row.payload?.type ?? row.subtype ?? "")).length };
    report.turns.push(record);
    await writeFile(path.join(out, `turn-${turn}.json`), JSON.stringify(record, null, 2), { flag: "wx" });
    previous = after;
  }
  report.beforeCloseBytes = previous.length;
  report.beforeCloseSha256 = sha(previous);
  report.entryCounts = counts(rows(previous));
  report.passed = true;
} catch (error) {
  report.error = { name: error.name, message: error.message };
} finally {
  const cleanup = await Promise.allSettled([handle?.close()]);
  cleanup.push(...await Promise.allSettled([agent?.dispose()]));
  report.cleanupSucceeded = cleanup.every(result => result.status === "fulfilled");
  const exitDeadline = performance.now() + 5000;
  function processesExited() {
    return report.processes.length > 0 && report.processes.every(entry => {
      try { process.kill(entry.pid, 0); return false; }
      catch (error) { return error.code === "ESRCH" && entry.unregistered; }
    });
  }
  while (!processesExited() && performance.now() < exitDeadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  report.processesExited = processesExited();
  if (sessionFile) {
    const afterClose = await bytesAt(sessionFile);
    report.afterCloseBytes = afterClose.length;
    report.afterCloseSha256 = sha(afterClose);
    report.closeAddedBytes = afterClose.length - previous.length;
    report.closePrefixPreserved = afterClose.subarray(0, previous.length).equals(previous);
    if (report.closePrefixPreserved) report.closeAddedEntryCounts = counts(rows(afterClose.subarray(previous.length)));
  }
  report.requests = requests;
  report.sourceAfter = await fingerprint();
  report.binaryAfter = sha(await readFile(binary));
  report.passed = report.passed && report.cleanupSucceeded && report.closePrefixPreserved &&
    report.processesExited && report.sourceBefore === report.sourceAfter && report.binaryBefore === report.binaryAfter;
  await vite.close();
  await new Promise(resolve => server.close(resolve));
  await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
}
console.log(JSON.stringify({ engine, passed: report.passed, turns: report.turns.length, error: report.error }));
if (!report.passed) process.exitCode = 1;
