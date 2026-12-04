/** Functional H1-H3/I4 receipts from real isolated native children and a loopback SSE fixture. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { captureProcessResources, validateResourceTrial } from "./process-resource-observation.mjs";
import { nativeResourceBinary, resourceCapability } from './resource-platform-capabilities.mjs';

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const values = new Map();
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  if (!["--engine", "--sessions", "--out", "--fault-session"].includes(args[i]) ||
      !args[i + 1] || args[i + 1].startsWith("--") || values.has(args[i])) throw new Error("Invalid native resource options");
  values.set(args[i], args[i + 1]);
}
const engine = values.get("--engine");
const count = Number(values.get("--sessions") ?? 2);
const fault = values.has("--fault-session") ? Number(values.get("--fault-session")) : -1;
assert(["codex", "claude", "pi"].includes(engine));
assert(Number.isInteger(count) && count >= 1 && count <= 4);
assert(Number.isInteger(fault) && fault >= -1 && fault < count);
assert(values.get("--out"));
const out = path.resolve(values.get("--out"));
await mkdir(out);
const codex = engine === "codex";
const pi = engine === "pi";
const binaryInfo = nativeResourceBinary(root, engine), rgInfo = nativeResourceBinary(root, 'ripgrep');
const capability = resourceCapability('engine-resource-concurrency');
if (!capability.supported || !binaryInfo.available || !rgInfo.available) {
  await writeFile(path.join(out, 'report.json'), JSON.stringify({ schema: 'cindy-engine-resource-concurrency',
    status: 'unsupported', sampleClass: 'capability-receipt', engine, platform: process.platform, arch: process.arch,
    reason: !capability.supported ? capability.reason : 'platform-binary-not-installed', sessionsPlanned: count,
    denominator: { attempted: 0, completed: 0, failed: 0, timeout: 0, cancelled: 0 }, passed: false }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ status: 'unsupported', engine, reason: capability.reason }));
  process.exit(0); // unsupported capability is isolated, not a successful measurement or a crash of the batch
}
const binary = binaryInfo.binary;
const model = codex ? "gpt-6-astra" : pi ? "pi-test-model" : "claude-sonnet-4-5-20250929";
const sources = [fileURLToPath(import.meta.url),
  path.join(root, "packages/maker-core/src/types/events.ts"),
  fileURLToPath(new URL("./process-resource-observation.mjs", import.meta.url)),
  fileURLToPath(new URL("./process-resource-platform.mjs", import.meta.url)),
  fileURLToPath(new URL("./resource-platform-capabilities.mjs", import.meta.url)),
  path.join(root, 'scripts/ensure-agent-binaries.mjs'),
  path.join(root, "packages/maker-core/src/agents", codex ? "codex" : pi ? "pi" : "claude-code", "index.ts")];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
async function fingerprint() { return sha(Buffer.concat(await Promise.all(sources.map(file => readFile(file))))); }
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout-" + label)), 20000);
    })]);
  } finally { clearTimeout(timer); }
}
function latch() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const arrived = latch();
const streamsOpen = latch();
const allowHeaders = latch();
const allowFinish = latch();
const arrivedSessions = new Set();
let active = 0;
let maximumActive = 0;
let openedStreams = 0;
const requests = [];
const reply = "Resource fixture OK.";
const server = createHttpServer(async (req, res) => {
  let bytes = 0;
  for await (const chunk of req) bytes += chunk.length;
  const index = Number(req.url?.match(/^\/session-(\d+)\//)?.[1]);
  if (!Number.isInteger(index) || index < 0 || index >= count ||
      !req.url?.includes(codex ? "/responses" : "/messages")) {
    res.writeHead(404).end("{}");
    return;
  }
  const messageId = `msg_resource_${index}`;
  const responseId = `resp_resource_${index}`;
  const receipt = { sessionId: `resource-${engine}-${index}`, requestBytes: bytes, messageId, responseId,
    startedAtMs: performance.now(), status: index === fault ? 400 : 200 };
  receipt.attempt = requests.filter(request => request.sessionId === receipt.sessionId).length + 1;
  receipt.responseState = "started";
  res.once("finish", () => {
    receipt.finishedAtMs = performance.now();
    receipt.responseState = "finished";
  });
  res.once("close", () => {
    if (!res.writableFinished) {
      receipt.closedAtMs = performance.now();
      receipt.responseState = "closed-before-finish";
    }
  });
  requests.push(receipt);
  arrivedSessions.add(receipt.sessionId);
  active++;
  maximumActive = Math.max(maximumActive, active);
  if (arrivedSessions.size === count) arrived.resolve();
  await allowHeaders.promise;
  if (index === fault) {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
      error: { type: "invalid_request_error", message: "Synthetic resource fixture failure" },
    }));
  } else {
    const item = { type: "message", id: messageId, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: reply, annotations: [] }] };
    const prefix = codex ? [
      { type: "response.created", response: { id: responseId, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.content_part.added", item_id: messageId, output_index: 0, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", item_id: messageId, output_index: 0, content_index: 0, delta: reply },
    ] : [
      { type: "message_start", message: { id: messageId, type: "message", role: "assistant",
        model, content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
    ];
    const suffix = codex ? [
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: responseId, status: "completed", output: [item],
        usage: { input_tokens: 42, output_tokens: 7, total_tokens: 49 } } },
    ] : [
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ];
    const encode = event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    for (const event of prefix) res.write(encode(event));
    receipt.streamPrefixAtMs = performance.now();
    openedStreams++;
    if (openedStreams === count - (fault >= 0 ? 1 : 0)) streamsOpen.resolve();
    await allowFinish.promise;
    for (const event of suffix) res.write(encode(event));
    res.end();
  }
  active--;
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const vite = await createViteServer({ root: path.join(root, "packages/maker-core"), configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: "custom" });
const report = { schema: "cindy-engine-resource-concurrency", engine, sessionsPlanned: count,
  faultSession: fault, sessions: [], requests, resourceSamples: [], passed: false, sourceBefore: await fingerprint(),
  binaryBefore: sha(await readFile(binary)),
  scope: "Node driver plus native children, isolated profiles and loopback fake models" };
const instances = [];
let tasks = [];
const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
const save = () => writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2));
function subjects() {
  return [
    { role: "driver-node-host", pid: process.pid, sessionId: null, engine: null },
    ...report.sessions.flatMap(state => state.processes.length ?
      state.processes.map(proc => ({ role: "native-engine-child", pid: proc.pid, sessionId: state.id, engine })) :
      [{ role: "native-engine-child", pid: null, sessionId: state.id, engine }]),
  ];
}
async function observe(phase) {
  const sample = await captureProcessResources(subjects(), phase);
  sample.sessionEventCounts = report.sessions.map(state => ({ id: state.id, eventTypes: { ...state.eventTypes } }));
  report.resourceSamples.push(sample);
  await writeFile(path.join(out, `resources-${phase}.json`), JSON.stringify(sample, null, 2), { flag: "wx" });
  await save();
}
try {
  const module = await vite.ssrLoadModule(`/src/agents/${codex ? "codex" : pi ? "pi" : "claude-code"}/index.ts`);
  const { isTerminalAgentErrorEvent } = await vite.ssrLoadModule("/src/types/events.ts");
  const Agent = codex ? module.CodexAgent : pi ? module.PiAgent : module.ClaudeCodeAgent;
  for (let index = 0; index < count; index++) {
    const dir = path.join(out, `session-${index}`);
    const home = path.join(dir, "home");
    const work = path.join(dir, "work");
    await mkdir(home, { recursive: true });
    await mkdir(work);
    const id = `resource-${engine}-${index}`;
    const endpoint = `${base}/session-${index}`;
    const state = { id, index, started: false, sendAttempted: false, terminal: null,
      sdkSessionId: null, processes: [], eventTypes: {}, closed: false };
    report.sessions.push(state);
    const register = ({ pid, role }) => {
      const entry = { pid, role, unregistered: false };
      state.processes.push(entry);
      return () => { entry.unregistered = true; };
    };
    const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home,
      CINDY_PI_API_KEY: "synthetic-resource-invalid", ANTHROPIC_API_KEY: "synthetic-resource-invalid",
      OPENAI_API_KEY: "", CODEX_API_KEY: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1", NO_PROXY: "127.0.0.1,localhost" };
    const agent = new Agent({
      binaryPath: binary, logger, disableCodexPluginRuntime: true,
      runtimeConfig: { endpoint, managedExecutablePaths: { ripgrep: rgInfo.binary } },
      auth: { getState: async () => ({ authenticated: true, authSource: "api-key" }),
        getAuthEnv: async () => env, triggerLogin: async () => ({ authenticated: true }), logout: async () => {} },
      resolveCodexLocalAuthPolicy: () => "isolated",
      ...(codex ? { prepareCodexExtraSpawnConfig: async () => ({
        extraArgs: ["-c", 'model_provider="resource_fixture"', "-c",
          `model_providers.resource_fixture={name="Resource fixture",base_url="${endpoint}/v1",wire_api="responses",requires_openai_auth=false,request_max_retries=0,supports_websockets=false}`,
          "-c", "check_for_update_on_startup=false", "-c", "analytics.enabled=false",
          "-c", "features.code_mode=false", "-c", 'mcp_servers.cindy_memory={command="false",enabled=false}'],
        extraEnv: {},
      }) } : {}),
      ...(pi ? { capabilityAdditions: { availableModels: [{ id: model, displayName: "Synthetic resource fixture",
        contextWindow: 200000, efforts: [], defaultEffort: null }] },
        resolvePiAgentHome: () => home, resolvePiGlobalContextHome: () => home,
        resolvePiGatewayModelApi: () => "anthropic-messages" } : {}),
      registerLocalAgentProcess: register, registerLocalCodexAppServerProcess: register,
    });
    const instance = { agent, state };
    instances.push(instance);
    instance.handle = await bounded(agent.startSession({ sessionId: id, workingDir: work, model,
      permissionMode: "bypassPermissions", makerMemoryEnabled: false }), "start");
    state.started = true;
  }
  await observe("before-send");
  report.groupObservation = { clock: "parent-performance-now", startedAtMs: performance.now(), endedAtMs: null };
  tasks = instances.map(async ({ state, handle }) => {
    const started = performance.now();
    state.sendAttempted = true;
    const consume = (async () => {
      for await (const event of handle.events()) {
        state.eventTypes[event.type] = (state.eventTypes[event.type] ?? 0) + 1;
        if (event.type === "session_id") state.sdkSessionId = event.data;
        if (event.type === "error") {
          state.errorReceipts ??= [];
          state.errorReceipts.push({ isTerminal: isTerminalAgentErrorEvent(event),
            willRetry: typeof event.data?.willRetry === "boolean" ? event.data.willRetry : null });
          if (isTerminalAgentErrorEvent(event)) {
            if (state.terminal === null) {
              state.terminal = "failed";
              state.terminalSource = "terminal-error";
              state.terminalAtMs = performance.now();
              state.terminalObservation = "direct-product-terminal";
            } else state.lateTerminal = "failed";
            return;
          }
        }
        if (event.type === "done") {
          const terminal = codex ? event.data?.raw?.status : pi ? event.data?.status :
            event.data?.is_error ? "failed" : event.data?.subtype === "success" ? "completed" : "failed";
          const observed = terminal === "completed" ? "completed" : terminal === "interrupted" ? "cancelled" : "failed";
          if (state.terminal === null) {
            state.terminal = observed;
            state.terminalSource = "done";
            state.terminalAtMs = performance.now();
            state.terminalObservation = "direct-product-terminal";
          } else state.lateTerminal = observed;
          return;
        }
      }
      throw new Error("stream-ended");
    })();
    try {
      await bounded(Promise.all([handle.send({ type: "user", content: "Reply with the fixed resource fixture text." },
        { throwOnStartFailure: true }), consume]), "turn");
    } catch (error) {
      if (state.terminal === null) {
        state.terminal = error.message.startsWith("timeout-") ? "timeout" : "failed";
        state.terminalSource = "driver-deadline-or-send-error";
        state.terminalAtMs = performance.now();
        state.terminalObservation = "direct-driver-failure-not-product-terminal";
      }
      state.failureCode = error.message.startsWith("timeout-") ? "turn-timeout" : "turn-error";
    }
    state.sendToTerminalMs = performance.now() - started;
  });
  await bounded(arrived.promise, "requests");
  await observe("all-model-requests-held");
  allowHeaders.resolve();
  if (fault !== 0 || count > 1) {
    await bounded(streamsOpen.promise, "stream-prefix");
    await observe("streams-open-at-loopback");
  }
  allowFinish.resolve();
  await Promise.all(tasks);
  report.groupObservation.endedAtMs = Math.max(...report.sessions.map(s => s.terminalAtMs));
  await observe("after-terminals");
} catch (error) {
  report.failureCode = error.message.startsWith("timeout-") ? error.message : "driver-error";
} finally {
  allowHeaders.resolve();
  allowFinish.resolve();
  await Promise.allSettled(tasks);
  for (const { handle, agent, state } of instances) {
    const cleanup = await Promise.allSettled([handle?.close()]);
    cleanup.push(...await Promise.allSettled([agent.dispose()]));
    state.closed = cleanup.every(result => result.status === "fulfilled");
    const deadline = performance.now() + 5000;
    const exited = () => state.processes.length > 0 && state.processes.every(proc => {
      try { process.kill(proc.pid, 0); return false; }
      catch (error) { return error.code === "ESRCH" && proc.unregistered; }
    });
    while (!exited() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    state.processExited = exited();
  }
  report.gatewayMaxActive = maximumActive;
  for (const state of report.sessions) state.wireAttempts = requests.filter(request => request.sessionId === state.id).length;
  report.wireDenominator = { attempts: requests.length,
    http200: requests.filter(request => request.status === 200).length,
    http400: requests.filter(request => request.status === 400).length,
    finished: requests.filter(request => request.responseState === "finished").length };
  report.denominator = { attempted: report.sessions.length,
    completed: report.sessions.filter(state => state.terminal === "completed").length,
    failed: report.sessions.filter(state => state.terminal === "failed").length,
    timeout: report.sessions.filter(state => state.terminal === "timeout").length,
    cancelled: report.sessions.filter(state => state.terminal === "cancelled").length };
  report.sourceAfter = await fingerprint();
  report.binaryAfter = sha(await readFile(binary));
  report.verification = validateResourceTrial(report);
  report.expectedFailures = fault >= 0 ? 1 : 0;
  report.passed = report.verification.receiptsComplete && report.denominator.failed === report.expectedFailures &&
    report.denominator.completed === count - report.expectedFailures &&
    report.sourceBefore === report.sourceAfter && report.binaryBefore === report.binaryAfter;
  report.resourceCoverage = report.verification.resourceCoverage;
  report.status = report.passed ? 'completed' : report.resourceCoverage.status !== 'complete' ? 'partial-resources' : 'rejected';
  await vite.close();
  await new Promise(resolve => server.close(resolve));
  await save();
}
console.log(JSON.stringify({ engine, passed: report.passed, denominator: report.denominator,
  issues: report.verification.issues, failureCode: report.failureCode }));
if (!report.passed) process.exitCode = 1;
