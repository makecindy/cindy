// Pi SDK persisted transcript -> next-turn projection -> loopback provider.
import { listenFetchLoopback } from './fetch-loopback.mjs';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(import.meta.url);
const now = () => performance.now();
const digest = (value) => createHash("sha256").update(value).digest("hex");
function measure(fn) {
  const start = now();
  const value = fn();
  return { value, ms: now() - start };
}
async function sample(pkg, dir, index, size, role) {
  const sdk = (file) => import(pathToFileURL(path.resolve(pkg, file)).href);
  const { SessionManager } = await sdk("dist/core/session-manager.js");
  const { convertToLlm } = await sdk("dist/core/messages.js");
  const { stream } = await sdk(
    "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js",
  );
  const id = "cde-d5-" + index + "-" + size;
  const prefix = "D5 fixture tool output\n";
  const text = (
    prefix + "0123456789abcdef\n".repeat(Math.ceil(size / 17))
  ).slice(0, size);
  const expectedWireTool = size === 0 ? "(no tool output)" : text;
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const system = "Fixed D5 context fixture.";
  const toolId = "fixture_tool";
  const messages = [
    { role: "user", content: "Run the fixture tool.", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: toolId, name: "fixture", arguments: {} },
      ],
      api: "openai-completions",
      provider: "cde-fixture",
      model: "cde-fixture",
      usage,
      stopReason: "toolUse",
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: toolId,
      toolName: "fixture",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: 3,
    },
    {
      role: "user",
      content: "Continue with the fixture result.",
      timestamp: 4,
    },
  ];
  const row = {
    id,
    index,
    pid: process.pid,
    toolBytes: size,
    profileRole: role,
    sdkVersion: JSON.parse(await readFile(path.join(pkg, "package.json"), "utf8")).version,
    platform: process.platform,
    arch: process.arch,
    toolSha256: digest(text),
    sourceMessageSha256: messages.map((m) => digest(JSON.stringify(m))),
    calls: [],
    providerTokens: null,
    modelWindowValidated: false,
    terminal: "error",
  };
  let sentBody, payloadAt, fetchAt;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const bodyReceivedAt = now();
    const raw = Buffer.concat(parts),
      payload = JSON.parse(raw);
    const tools = payload.messages.filter((m) => m.role === "tool");
    const toolCalls = payload.messages.flatMap((m) => m.tool_calls ?? []);
    const ok =
      payload.messages.length === 5 &&
      payload.messages[0].content === system &&
      payload.messages[1].content === messages[0].content &&
      payload.messages[4].content === messages[3].content &&
      toolCalls.length === 1 &&
      toolCalls[0].id === toolId &&
      toolCalls[0].function.name === "fixture" &&
      toolCalls[0].function.arguments === "{}" &&
      tools.length === 1 &&
      tools[0].tool_call_id === toolId &&
      tools[0].content === expectedWireTool &&
      req.headers["x-cde-request"] === id;
    row.calls.push({
      id: req.headers["x-cde-request"],
      path: req.url,
      method: req.method,
      wireBytes: raw.length,
      wireSha256: digest(raw),
      roles: payload.messages.map((m) => m.role),
      toolContentBytes:
        tools.length === 1 ? Buffer.byteLength(tools[0].content) : null,
      toolContentSha256: tools.length === 1 ? digest(tools[0].content) : null,
      bodyReceivedAt,
      fetchEntryToBodyReceivedMs: bodyReceivedAt - fetchAt,
      intact: ok,
      status: ok ? 200 : 400,
    });
    if (!ok) {
      res.writeHead(400).end();
      return;
    }
    const event = {
      id,
      object: "chat.completion.chunk",
      created: 1,
      model: payload.model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "OK" },
          finish_reason: "stop",
        },
      ],
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
  });
  const port = await listenFetchLoopback(server);
  try {
    // All files are newly created synthetic transcripts in this sample directory.
    const original = SessionManager.create(dir, dir);
    let appendStart;
    for (const message of messages) {
      if (role === "functional" && message.role === "toolResult") appendStart = now();
      original.appendMessage(message);
    }
    const file = original.getSessionFile();
    row.transcriptFile = path.basename(file);
    // The established restore-only benchmark pre-reads the transcript. Keep its cache protocol.
    if (role !== "functional") row.transcriptBytes = (await readFile(file)).length;
    const restored = measure(() => SessionManager.open(file));
    const built = measure(() => restored.value.buildSessionContext().messages);
    if (role === "functional") {
      const restoredAt = now();
      assert(Number.isFinite(appendStart));
      const restoredTool = built.value.filter(m => m.role === "toolResult" && m.toolCallId === toolId);
      assert.equal(restoredTool.length, 1);
      assert.equal(digest(restoredTool[0].content[0].text), row.toolSha256);
      row.appendToNextContext = { startMs: appendStart, endMs: restoredAt,
        requestId: id, restoredToolSha256: row.toolSha256 };
      row.transcriptBytes = (await readFile(file)).length;
    }
    const projected = measure(() => convertToLlm(built.value));
    row.restoreMs = restored.ms;
    row.buildSessionContextMs = built.ms;
    row.convertToLlmMs = projected.ms;
    row.activeMessageSha256 = built.value.map((m) => digest(JSON.stringify(m)));
    row.projectedMessageSha256 = projected.value.map((m) =>
      digest(JSON.stringify(m)),
    );
    row.compactionEntries = restored.value
      .getEntries()
      .filter((e) => e.type === "compaction").length;
    assert.deepEqual(row.activeMessageSha256, row.sourceMessageSha256);
    assert.deepEqual(row.projectedMessageSha256, row.sourceMessageSha256);
    assert.equal(row.compactionEntries, 0);
    const model = {
      id: "cde-fixture",
      api: "openai-completions",
      provider: "cde-fixture",
      reasoning: false,
      input: ["text"],
      contextWindow: 2097152,
      maxTokens: 16,
      baseUrl: "http://127.0.0.1:" + port + "/v1",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const start = now();
    const response = await stream(
      model,
      { systemPrompt: system, messages: projected.value },
      {
        apiKey: "fixture",
        maxTokens: 8,
        headers: { "x-cde-request": id },
        onPayload() {
          payloadAt = now();
          row.streamToPayloadReadyMs = payloadAt - start;
        },
        fetch(url, options) {
          fetchAt = now();
          row.payloadReadyToFetchEntryMs = fetchAt - payloadAt;
          row.fetchEntries = (row.fetchEntries ?? 0) + 1;
          sentBody = options.body;
          return fetch(url, options);
        },
      },
    ).result();
    row.stopReason = response.stopReason;
    row.responseId = response.responseId;
    row.serializedBytes = Buffer.byteLength(sentBody);
    row.serializedSha256 = digest(sentBody);
    assert.equal(response.stopReason, "stop");
    assert.equal(response.responseId, id);
    assert.equal(response.content[0].text, "OK");
    assert.equal(row.calls.length, 1);
    assert.equal(row.fetchEntries, 1);
    assert(row.calls[0].intact);
    assert.equal(row.serializedBytes, row.calls[0].wireBytes);
    assert.equal(row.serializedSha256, row.calls[0].wireSha256);
    row.truncated = false;
    row.compacted = false;
    row.terminal = "accepted-by-fixture";
  } catch (error) {
    row.failureKind =
      error instanceof assert.AssertionError
        ? "validation"
        : "sdk-or-transport";
    throw error;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await writeFile(
      path.join(dir, "sample.json"),
      JSON.stringify(row, null, 2),
    );
  }
}
async function fingerprints(pkg) {
  const files = { probe: here };
  for (const name of ["session-manager", "messages", "compaction/compaction"])
    files[name] = path.join(pkg, "dist/core", name + ".js");
  files.provider = path.join(
    pkg,
    "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js",
  );
  const result = {};
  for (const [name, file] of Object.entries(files))
    result[name] = digest(await readFile(file));
  return result;
}
async function run(pkg, out, kind) {
  assert(
    pkg && out && ["diagnostic", "formal"].includes(kind),
    "SDK_ROOT NEW_DIR diagnostic|formal",
  );
  await mkdir(out);
  const report = {
    kind,
    piVersion: JSON.parse(
      await readFile(path.join(pkg, "package.json"), "utf8"),
    ).version,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0].model,
    startUtc: new Date().toISOString(),
    hashBefore: await fingerprints(pkg),
    samples: [],
  };
  try {
    const sizes = [0, 65536, 1048576, 4194304];
    for (let index = 0; index < (kind === "formal" ? 4 : 1); index++) {
      const offset = index % 4;
      for (const size of sizes.slice(offset).concat(sizes.slice(0, offset))) {
        const dir = path.resolve(out, index + "-" + size);
        await mkdir(dir);
        const child = spawn(
          process.execPath,
          [
            ...process.execArgv,
            here,
            "--sample",
            path.resolve(pkg),
            dir,
            String(index),
            String(size),
            kind === "diagnostic" ? "diagnostic" : index === 0 ? "warmup" : "measured",
          ],
          { cwd: process.cwd(), stdio: "inherit", windowsHide: true },
        );
        const [code] = await once(child, "exit");
        report.samples.push({
          index,
          toolBytes: size,
          role:
            kind === "diagnostic"
              ? "diagnostic"
              : index === 0
                ? "warmup"
                : "measured",
          path: path.basename(dir) + "/sample.json",
          code,
        });
      }
    }
  } finally {
    report.hashAfter = await fingerprints(pkg);
    await writeFile(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.hashBefore, report.hashAfter);
  }
  assert(
    report.samples.every((s) => s.code === 0),
    "Failed sample retained in raw output",
  );
}
if (process.argv[2] === "--sample")
  await sample(
    process.argv[3],
    process.argv[4],
    Number(process.argv[5]),
    Number(process.argv[6]),
    process.argv[7],
  );
else if (process.argv[2] === "--functional-sample") {
  const [pkg, dir, bytes] = process.argv.slice(3);
  const size = Number(bytes);
  assert(pkg && dir && Number.isSafeInteger(size) && size > 0 && size <= 4194304);
  await mkdir(dir);
  await sample(pkg, dir, 0, size, "functional");
}
else await run(...process.argv.slice(2));
