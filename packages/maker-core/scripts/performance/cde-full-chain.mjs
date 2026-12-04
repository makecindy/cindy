// Real PiAgent -> generated gateway -> Desktop HTTP bridge -> production stdio client.
import assert from "node:assert/strict";
import { withClientClock } from "./cde-client-clock.mjs";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const [out, kind] = process.argv.slice(2);
assert(
  out && ["diagnostic", "formal"].includes(kind),
  "NEW_DIR diagnostic|formal",
);
await mkdir(out);
const basicEnv = new Set([
  "PATH",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "TEMP",
  "TMP",
  "COMSPEC",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
]);
for (const key of Object.keys(process.env))
  if (!basicEnv.has(key.toUpperCase())) delete process.env[key];
const osHome = path.resolve(out, "os-home");
await mkdir(osHome);
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
  process.env[key] = osHome;
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
const root = process.cwd(),
  binary = path.resolve("apps/pi-bin/win32-x64/pi.exe");
const stdioFixture = fileURLToPath(
  new URL("./cde-full-stdio.mjs", import.meta.url),
);
const now = () => performance.now();
const digest = (value) => createHash("sha256").update(value).digest("hex");
async function fingerprints() {
  const files = {
    probe: fileURLToPath(import.meta.url),
    fixture: stdioFixture,
    binary,
    piAgent: "packages/maker-core/src/agents/pi/index.ts",
    bridgeSource: "packages/maker-core/src/agents/pi/cindy-bridge-source.ts",
    translator: "packages/maker-core/src/agents/pi/translator.ts",
    httpBridge: "apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
    hostConnection: "apps/desktop/src/main/bot-import/connections.ts",
    contextPolicy:
      "apps/desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.ts",
    esmStdio: fileURLToPath(
      import.meta.resolve("@modelcontextprotocol/sdk/client/stdio.js"),
    ),
    esmProtocol: fileURLToPath(
      import.meta.resolve("@modelcontextprotocol/sdk/shared/protocol.js"),
    ),
  };
  const result = {};
  for (const [key, file] of Object.entries(files)) {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(file)) h.update(chunk);
    result[key] = h.digest("hex");
  }
  return result;
}
const report = {
  kind,
  callerHarness: "pi",
  actualAgentExecution: true,
  environmentPolicy:
    "OS process basics only; isolated HOME/APPDATA; synthetic authentication",
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  cpu: os.cpus()[0].model,
  samples: [],
};
let recordingRow;
const log = {
  trace() {},
  debug(message, ctx) {
    if (message === "pi request stage" && recordingRow) {
      const fields = {};
      for (const key of [
        "startupTraceId",
        "requestSequence",
        "stage",
        "elapsedMs",
        "turnElapsedMs",
        "preparationMs",
      ])
        if (typeof ctx?.[key] === "string" || typeof ctx?.[key] === "number")
          fields[key] = ctx[key];
      recordingRow.requestStages.push({ ...fields, receivedAt: now() });
    }
  },
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return log;
  },
};
const vite = await createViteServer({
  root,
  configFile: false,
  cacheDir: path.resolve(out, "vite-cache"),
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  ssr: { noExternal: [/^@cindy\//] },
});
function sse(data) {
  return data
    .map(
      (event) =>
        "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n",
    )
    .join("");
}
function response(callId, tool, input) {
  const content = tool
    ? { type: "tool_use", id: callId, name: tool, input: {} }
    : { type: "text", text: "" };
  const delta = tool
    ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
    : { type: "text_delta", text: "Fixture finished" };
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg_" + callId,
        type: "message",
        role: "assistant",
        model: "pi-test-model",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 20, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: content },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: tool ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 8 },
    },
    { type: "message_stop" },
  ]);
}
let active, bridge;
const gateway = createServer(async (req, res) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const at = now(),
    raw = Buffer.concat(parts),
    payload = JSON.parse(raw);
  const step = active.step++;
  const modelRow = {
    step,
    at,
    bytes: raw.length,
    sha256: digest(raw),
    upstreamHttpRequestId: null,
  };
  active.model.push(modelRow);
  let reply;
  if (step === 0)
    reply = response(active.callId + "_discover", "cindy_mcp_list_tools", {
      server: "cde_fixture",
      tool: "fixture",
    });
  else if (step === 1)
    reply = response(active.callId, "cindy_mcp_call_tool", {
      server: "cde_fixture",
      tool: "fixture",
      args: { callId: active.callId, scenario: active.scenario },
    });
  else {
    assert.equal(step, 2);
    const results = payload.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter(
        (b) => b.type === "tool_result" && b.tool_use_id === active.callId,
      );
    assert.equal(results.length, 1);
    active.returnedToolResult = results[0];
    active.modelToolResultReceivedAt = at;
    reply = response(active.callId + "_final", null);
  }
  res.once("finish", () => {
    modelRow.finishAt = now();
    modelRow.responseWrittenBodyBytes = Buffer.byteLength(reply, "utf8");
    if (step === 1) active.modelToolCallWrittenAt = modelRow.finishAt;
  });
  res.writeHead(200, { "content-type": "text/event-stream" }).end(reply);
});
const httpObservations = [];
const dc = channel("http.server.request.start");
function observeHttp({ request: req, response: res }) {
  if (!req.url.startsWith("/mcp/")) return;
  const receivedAt = now(),
    parts = [],
    outputs = [];
  const write = res.write,
    end = res.end;
  res.write = function (...args) {
    if (args[0]) outputs.push(Buffer.from(args[0]));
    return Reflect.apply(write, this, args);
  };
  res.end = function (...args) {
    if (args[0]) outputs.push(Buffer.from(args[0]));
    return Reflect.apply(end, this, args);
  };
  const event = { receivedAt };
  req.on("data", (chunk) => parts.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(parts);
    event.bodyReceivedAt = now();
    event.bytes = raw.length;
    event.bodySha256 = digest(raw);
    const parsed = JSON.parse(raw.toString());
    event.rpcId = parsed.id ?? null;
    event.method = parsed.method;
    event.callId = parsed.params?.arguments?.callId ?? null;
  });
  res.once("finish", () => {
    event.finishAt = now();
    event.status = res.statusCode;
    const raw = Buffer.concat(outputs).toString();
    const replies = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)));
    event.responses = replies.length
      ? replies
      : raw.trim().startsWith("{")
        ? [JSON.parse(raw)]
        : [];
    event.responseSha256 = digest(raw);
    httpObservations.push(event);
  });
}
dc.subscribe(observeHttp);
async function trial(
  PiAgent,
  withImportedConnection,
  listImportedTools,
  index,
) {
  const dir = path.resolve(out, "profile-" + index);
  await mkdir(dir);
  const home = path.join(dir, "home");
  await mkdir(home);
  const evidence = path.join(dir, "stdio-events.jsonl");
  const row = {
    index,
    piPids: [],
    role:
      kind === "diagnostic"
        ? "diagnostic"
        : index === 0
          ? "warmup"
          : "measured",
    calls: [],
    hostCalls: [],
    requestStages: [],
  };
  report.samples.push(row);
  recordingRow = row;
  const httpStartIndex = httpObservations.length;
  const runtime = await vite.ssrLoadModule(
    "/apps/desktop/src/main/mcp-integrations/codexHttpBridge.ts",
  );
  const host = runtime.createCodexHttpBridgeRuntime({ appServerIds: () => [] });
  bridge = await host.startCodexHttpBridge({
    logger: log,
    serverFactories: {
      cde_fixture: () => {
        const server = new McpServer({ name: "cde_fixture", version: "1" });
        server.tool(
          "fixture",
          "Synthetic read-only stdio tool",
          { callId: z.string(), scenario: z.enum(["success", "failure"]) },
          { readOnlyHint: true },
          async (args) => {
            const event = {
              callId: args.callId,
              scenario: args.scenario,
              startAt: now(),
            };
            row.hostCalls.push(event);
            const result = await withClientClock(event, stdioFixture, evidence, (timedCall) => withImportedConnection(
              {
                name: "fixture",
                command: process.execPath,
                args: [stdioFixture, evidence],
                cwd: dir,
              },
              {},
              () => {},
              async (client) => {
                const listed = await listImportedTools(client);
                assert.equal(listed[0].name, "fixture");
                return timedCall(client, { name: "fixture", arguments: args });
              },
            ));
            event.endAt = now();
            event.isError = result.isError === true;
            event.result = result;
            return result;
          },
        );
        return server;
      },
    },
  });
  const sessionId = "cde-full-" + index;
  bridge.registerSessionCtx(sessionId, {
    agentKind: "pi",
    sessionId,
    sessionInstanceId: "cde-instance-" + index,
    workingDir: dir,
  });
  const sessionToken = "synthetic-session-token-" + index;
  bridge.registerSessionToken(sessionId, sessionToken);
  const agent = new PiAgent({
    auth: {
      getState: async () => ({
        authenticated: true,
        identity: "synthetic",
        authSource: "api-key",
      }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({ CINDY_PI_API_KEY: "synthetic-fixture-key" }),
    },
    runtimeConfig: {
      endpoint: "http://127.0.0.1:" + gateway.address().port,
      managedExecutablePaths: {
        ripgrep: path.resolve("apps/ripgrep-bin/win32-x64/rg.exe"),
      },
    },
    binaryPath: binary,
    logger: log,
    capabilityAdditions: {
      availableModels: [
        {
          id: "pi-test-model",
          displayName: "Synthetic",
          contextWindow: 200000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
    resolvePiAgentHome: () => home,
    resolvePiGlobalContextHome: () => home,
    resolvePiGatewayModelApi: () => "anthropic-messages",
    registerLocalAgentProcess: ({ pid, role }) => {
      if (role === "task-host") row.piPids.push(pid);
    },
    preparePiExtraSpawnConfig: async () => ({
      mcpBridge: {
        token: sessionToken,
        servers: [
          {
            name: "cde_fixture",
            url:
              bridge.url("cde_fixture") +
              "?session=" +
              sessionId +
              "&instance=cde-instance-" +
              index,
          },
        ],
      },
    }),
  });
  let handle;
  try {
    handle = await agent.startSession({
      sessionId,
      workingDir: dir,
      model: "pi-test-model",
      permissionMode: "bypassPermissions",
    });
    handle.setInteractionResolver(async () => {
      throw new Error("Unexpected permission request");
    });
    for (const scenario of ["success", "failure"]) {
      const stageStart = row.requestStages.length;
      active = {
        callId: "cde-call-" + index + "-" + scenario,
        scenario,
        step: 0,
        model: [],
        events: [],
      };
      row.calls.push(active);
      const done = (async () => {
        for await (const event of handle.events()) {
          if (
            ["tool_use", "tool_result_full", "done", "error"].includes(
              event.type,
            )
          )
            active.events.push({
              type: event.type,
              data: event.data,
              at: now(),
            });
          if (event.type === "done") break;
        }
      })();
      await handle.send({
        type: "user",
        content: "Run the local read-only " + scenario + " fixture.",
      });
      await done;
      active.requestStages = row.requestStages.slice(stageStart);
      active.modelRequestSequenceCorrelation =
        "ordered-only; no injected upstream HTTP request ID";
      assert.equal(
        active.requestStages.filter(
          (stage) => stage.stage === "provider-request-prepared",
        ).length,
        3,
      );
      assert.equal(active.step, 3);
      assert.equal(active.returnedToolResult.is_error, scenario === "failure");
      assert.equal(row.piPids.length, 1);
      assert.equal(
        active.events.find((e) => e.type === "done").data.status,
        "completed",
      );
      const use = active.events.find(
        (e) => e.type === "tool_use" && e.data.toolUseId === active.callId,
      );
      const result = active.events.find(
        (e) =>
          e.type === "tool_result_full" && e.data.toolUseId === active.callId,
      );
      assert(use && result);
      assert.equal(result.data.isError, scenario === "failure");
      assert(JSON.stringify(active.returnedToolResult).includes(active.callId));
      const hostCall = row.hostCalls.filter((c) => c.callId === active.callId);
      assert.equal(hostCall.length, 1);
      const http = httpObservations.filter((c) => c.callId === active.callId);
      assert.equal(http.length, 1);
      assert.equal(http[0].status, 200);
      assert.equal(http[0].responses.length, 1);
      assert.equal(http[0].responses[0].id, http[0].rpcId);
      assert.equal(
        http[0].responses[0].result.isError === true,
        scenario === "failure",
      );
      const stdio = (await readFile(evidence, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .filter((e) => e.callId === active.callId);
      assert.deepEqual(
        stdio.map((e) => e.stage),
        ["received", "sent"],
      );
      const echoed = JSON.parse(hostCall[0].result.content[0].text);
      assert.equal(echoed.callId, active.callId);
      assert.equal(echoed.stdioRpcId, stdio[0].rpcId);
      active.http = http[0];
      active.stdio = stdio;
      active.toolReceiptMs = result.at - use.at;
      active.modelToolCallWrittenToResultReceivedMs =
        active.modelToolResultReceivedAt - active.modelToolCallWrittenAt;
      active.httpReceiveToFinishMs = http[0].finishAt - http[0].receivedAt;
      active.hostCallbackMs = hostCall[0].endAt - hostCall[0].startAt;
    }
  } finally {
    await handle?.close();
    row.httpLifecycle = httpObservations.slice(httpStartIndex);
    await bridge.shutdown();
    bridge = null;
    await writeFile(
      path.join(dir, "sample.json"),
      JSON.stringify(row, null, 2),
    );
  }
}
report.piVersion = JSON.parse(
  await readFile("apps/pi-bin/win32-x64/package.json", "utf8"),
).version;
report.hashBefore = await fingerprints();
try {
  const mod = await vite.ssrLoadModule(
    "/packages/maker-core/src/agents/pi/index.ts",
  );
  const conn = await vite.ssrLoadModule(
    "/apps/desktop/src/main/bot-import/connections.ts",
  );
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  for (let i = 0; i < (kind === "formal" ? 4 : 1); i++)
    await trial(
      mod.PiAgent,
      conn.withImportedConnection,
      conn.listImportedTools,
      i,
    );
} finally {
  dc.unsubscribe(observeHttp);
  if (bridge) await bridge.shutdown();
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  await vite.close();
  report.hashAfter = await fingerprints();
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(report, null, 2),
  );
  assert.deepEqual(report.hashBefore, report.hashAfter);
}
