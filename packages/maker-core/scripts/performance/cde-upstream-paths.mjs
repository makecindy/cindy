// Production provider boundaries with synthetic injected fetch. No Agent or real provider is started.
import { listenFetchLoopback } from './fetch-loopback.mjs';
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
const [outArg] = process.argv.slice(2);
assert(outArg, "NEW_OUTPUT");
const out = path.resolve(outArg);
await mkdir(out);
const basics = new Set([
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
  if (!basics.has(key.toUpperCase())) delete process.env[key];
const home = path.join(out, "os-home");
await mkdir(home);
for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"])
  process.env[key] = home;
const root = process.cwd();
const files = {
  probe: fileURLToPath(import.meta.url),
  nativeTransport: "apps/desktop/src/main/maker-host/pi-provider-transport.ts",
  claudeBridge: "apps/desktop/src/main/maker-host/claude-provider-bridge.ts",
  collector: "apps/desktop/src/main/performance-trace/upstream-request.ts",
  otel: "apps/desktop/src/main/performance-trace/otel.ts",
};
async function fingerprints() {
  const result = {};
  for (const [key, file] of Object.entries(files))
    result[key] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  return result;
}
const report = {
  purpose: "functional-boundary-validation",
  hashBefore: await fingerprints(),
  scenarios: [],
  tcpTlsMs: null,
  realModelGenerationMs: null,
  taskIdentityKnown: false,
  agentProcessStarted: false,
};
const vite = await createViteServer({
  root,
  configFile: false,
  cacheDir: path.join(out, "vite-cache"),
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  ssr: { noExternal: [/^@cindy\//] },
});
const upstream =
  [
    {
      id: "fixture-response",
      model: "gpt-5.5",
      choices: [
        { index: 0, delta: { role: "assistant", content: "Hello浣犲ソ" } },
      ],
    },
    {
      id: "fixture-response",
      model: "gpt-5.5",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 9, completion_tokens: 2 },
    },
  ]
    .map((value) => "data: " + JSON.stringify(value) + "\n\n")
    .join("") + "data: [DONE]\n\n";
const spansOf = (trace) =>
  trace.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
const numberOf = (span, key) =>
  span.attributes.find((attr) => attr.key === key)?.value.doubleValue;
try {
  const { beginLocalTrace } = await vite.ssrLoadModule(
    "/apps/desktop/src/main/performance-trace/otel.ts",
  );
  const { observeProviderBoundary, observeResponsesBridgeRequest } = await vite.ssrLoadModule(
    "/apps/desktop/src/main/performance-trace/upstream-request.ts",
  );
  const { createPiProviderFetch } = await vite.ssrLoadModule(
    "/apps/desktop/src/main/maker-host/pi-provider-transport.ts",
  );
  const { createClaudeProviderBridge } = await vite.ssrLoadModule(
    "/apps/desktop/src/main/maker-host/claude-provider-bridge.ts",
  );
  {
    const recording = beginLocalTrace("task-chain");
    let calls = 0,
      requestBodyBytes;
    const options = {
      row: {
        id: "fixture-private",
        name: "Fixture",
        upstream: "https://provider.example",
        execution: { pi: { api: "openai-completions" } },
      },
      providerId: "fixture",
      apiKey: "synthetic-fixture-key",
      fetchImpl: async (_url, init) => {
        calls++;
        assert.equal(typeof init.body, "string");
        requestBodyBytes = Buffer.byteLength(init.body, "utf8");
        return new Response(upstream, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    };
    const input = { body: JSON.stringify({ model: "fixture-private", input: "Fixture浣犲ソ", stream: true }) };
    const send = createPiProviderFetch({ ...options, observeProviderBoundary });
    const response = await send("https://unused.invalid", input);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert(text.includes("Hello浣犲ソ"));
    const trace = recording.finish(),
      spans = spansOf(trace);
    const headers = spans.find(
      (s) => s.name === "gen_ai.upstream.native_http_headers",
    );
    const adapter = spans.find(
      (s) => s.name === "gen_ai.upstream.native_adapter",
    );
    assert.equal(calls, 1);
    assert(headers && adapter, "Missing the native headers or adapter observation");
    assert.equal(spans.length, 2);
    assert.equal(trace.incompleteSpans, 0);
    assert.equal(trace.droppedSpans, 0);
    assert.equal(
      numberOf(headers, "gen_ai.upstream.request_body_bytes"),
      requestBodyBytes,
    );
    assert.equal(
      numberOf(headers, "gen_ai.upstream.response_body_bytes"),
      undefined,
    );
    assert.equal(headers.links[0].spanId, adapter.spanId);
    assert.equal(numberOf(adapter, "gen_ai.request_start_observed"), 0);
    assert.equal(numberOf(headers, "gen_ai.request_start_observed"), 1);
    const measuredBytes = requestBodyBytes;
    // A caller without the Desktop telemetry port must deliver the same content
    // without attributing any transport bytes or spans to the recorder.
    const disabledRecording = beginLocalTrace("task-chain");
    const unobserved = await createPiProviderFetch(options)("https://unused.invalid", input);
    assert.equal(unobserved.status, 200);
    assert((await unobserved.text()).includes("Hello浣犲ソ"));
    assert.equal(calls, 2);
    const unobservedSpanCount = spansOf(disabledRecording.finish()).length;
    assert.equal(unobservedSpanCount, 0);
    report.scenarios.push({
      id: "shared-native-http",
      source: "createPiProviderFetch + installed Pi SDK",
      callerHarness: null,
      requestBodyBytes: measuredBytes,
      responseBodyBytes: null,
      unobservedSpanCount,
      trace,
    });
  }
  {
    let calls = 0,
      requestBodyBytes;
    const bridge = createClaudeProviderBridge({
      observeProviderBoundary,
      observeRequest: observeResponsesBridgeRequest,
      url: "https://provider.example/v1/chat/completions",
      protocol: "openai-chat",
      headers: { authorization: "Bearer synthetic-fixture-key" },
      efforts: [],
      fetchImpl: async (_url, init) => {
        calls++;
        assert.equal(typeof init.body, "string");
        requestBodyBytes = Buffer.byteLength(init.body, "utf8");
        return new Response(upstream, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      await bridge.handle({
        parsedBody: JSON.parse(Buffer.concat(parts).toString()),
        ctx: { reqId: 1, method: "POST", url: req.url, headers: {} },
        res,
      });
    });
    const port = await listenFetchLoopback(server);
    const recording = beginLocalTrace("task-chain");
    try {
      const response = await fetch(
        "http://127.0.0.1:" + port + "/v1/messages",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "fixture-private",
            stream: true,
            max_tokens: 16,
            messages: [{ role: "user", content: "Fixture浣犲ソ" }],
          }),
        },
      );
      const text = await response.text();
      assert.equal(response.status, 200);
      assert(text.includes("Hello"));
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const trace = recording.finish(),
      spans = spansOf(trace);
    assert.equal(calls, 1);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].name, "gen_ai.upstream.chat_request");
    assert.equal(trace.incompleteSpans, 0);
    assert.equal(trace.droppedSpans, 0);
    assert.equal(
      numberOf(spans[0], "gen_ai.upstream.request_body_bytes"),
      requestBodyBytes,
    );
    assert.equal(
      numberOf(spans[0], "gen_ai.upstream.response_body_bytes"),
      Buffer.byteLength(upstream, "utf8"),
    );
    assert.equal(numberOf(spans[0], "gen_ai.upstream.task_link_known"), 0);
    report.scenarios.push({
      id: "claude-chat-facing-handler",
      source: "createClaudeProviderBridge Messages -> Chat adapter",
      callerHarness: null,
      requestBodyBytes,
      responseBodyBytes: Buffer.byteLength(upstream, "utf8"),
      trace,
    });
  }
  const serialized = JSON.stringify(report);
  assert(
    !serialized.includes("synthetic-fixture-key") &&
      !serialized.includes("浣犲ソ") &&
      !serialized.includes("provider.example"),
  );
} finally {
  await vite.close();
  report.hashAfter = await fingerprints();
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify(report, null, 2),
  );
  assert.deepEqual(report.hashBefore, report.hashAfter);
}
