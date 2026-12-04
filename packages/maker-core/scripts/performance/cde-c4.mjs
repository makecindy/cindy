// Same-request direct preprocessing envelope with independently timestamped children.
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
import { estimatePiContext } from "../../src/agents/pi/context-estimate.ts";

const here = fileURLToPath(import.meta.url);
const now = () => performance.now();
const digest = (value) => createHash("sha256").update(value).digest("hex");
function measure(fn) {
  const start = now();
  const value = fn();
  const end = now();
  return { value, ms: end - start, start, end };
}
function textOf(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return null;
  if (!message.content.every((block) => block.type === "text")) return null;
  return message.content.map((block) => block.text).join("");
}
async function sample(pkg, dir, index, target) {
  const sdk = (file) => import(pathToFileURL(path.resolve(pkg, file)).href);
  const { SessionManager } = await sdk("dist/core/session-manager.js");
  const { buildSystemPrompt } = await sdk("dist/core/system-prompt.js");
  const { convertToLlm } = await sdk("dist/core/messages.js");
  const { estimateContextTokens } = await sdk(
    "dist/core/compaction/compaction.js",
  );
  const { stream } = await sdk(
    "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js",
  );
  const id = "cde-c4-" + index + "-" + target;
  const input = Array.from({ length: 20 }, (_, position) => {
    const prefix = "part-" + String(position).padStart(2, "0") + " ";
    const size = (target * 4) / 20;
    return (prefix + " one two three four".repeat(Math.ceil(size / 19))).slice(
      0,
      size,
    );
  });
  const row = {
    id,
    pid: process.pid,
    index,
    target,
    inputBytes: input.reduce((sum, s) => sum + Buffer.byteLength(s), 0),
    inputMessages: 20,
    sourceSha256: input.map(digest),
    calls: [],
    acceptedProviderTokens: null,
    modelWindowValidated: false,
    displayEstimate: null,
    terminal: "error",
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks),
      payload = JSON.parse(raw);
    const system = payload.messages.filter(
      (m) => m.role === "system" || m.role === "developer",
    );
    const users = payload.messages.filter((m) => m.role === "user").map(textOf);
    const receivedHashes = users.map((s) =>
      typeof s === "string" ? digest(s) : null,
    );
    const intact =
      receivedHashes.length === input.length &&
      receivedHashes.every((hash, i) => hash === row.sourceSha256[i]);
    const event = {
      path: req.url,
      method: req.method,
      id: req.headers["x-cde-request"],
      model: payload.model,
      wireBytes: raw.length,
      wireSha256: digest(raw),
      systemMessages: system.length,
      systemSha256:
        system.length === 1 ? digest(textOf(system[0]) ?? "") : null,
      roles: payload.messages.map((m) => m.role),
      receivedUserBytes: users.reduce(
        (n, s) => n + Buffer.byteLength(s ?? ""),
        0,
      ),
      receivedUserSha256: receivedHashes,
      intact,
    };
    row.calls.push(event);
    if (!intact || event.id !== id) {
      res.writeHead(400).end();
      return;
    }
    const chunk = {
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
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  const port = await listenFetchLoopback(server);
  try {
    const session = SessionManager.inMemory(dir);
    for (const content of input)
      session.appendMessage({ role: "user", content, timestamp: 1 });
    const built = measure(() => session.buildSessionContext().messages);
    const system = measure(() =>
      buildSystemPrompt({
        cwd: "/fixture",
        contextFiles: [],
        selectedTools: ["read"],
        skills: [
          {
            name: "fixture",
            description: "Fixture skill",
            filePath: "/fixture/SKILL.md",
            baseDir: "/fixture",
            source: "fixture",
          },
        ],
      }),
    );
    const projected = measure(() => convertToLlm(built.value));
    row.systemPromptMs = system.ms;
    row.buildSessionContextMs = built.ms;
    row.convertToLlmMs = projected.ms;
    const model = {
      id: "cde-fixture",
      api: "openai-completions",
      provider: "cde-fixture",
      reasoning: false,
      input: ["text"],
      contextWindow: 1048576,
      maxTokens: 16,
      baseUrl: "http://127.0.0.1:" + port + "/v1",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const conversation = built.value;
    const diagnosticInput = [
      { role: "system", content: system.value },
      ...conversation,
    ];

    row.counters = {};
    const counters = {
      pi() {
        const measured = measure(() => estimateContextTokens(conversation));
        row.counters.pi = {
          elapsedMs: measured.ms,
          startMs: measured.start,
          endMs: measured.end,
          output: measured.value,
          source: "Pi SDK estimateContextTokens",
          precision: "heuristic-no-provider-usage",
          scope: "20 conversation messages, excludes system",
          actualProviderTokens: null,
        };
      },
      cindy() {
        const measured = measure(() => estimatePiContext(diagnosticInput, []));
        row.counters.cindy = {
          elapsedMs: measured.ms,
          startMs: measured.start,
          endMs: measured.end,
          output: measured.value,
          source: "Cindy estimatePiContext",
          precision: "text-heuristic",
          scope: "system snapshot plus same 20 conversation messages",
          actualProviderTokens: null,
        };
      },
    };
    row.countOrder = index % 2 ? ["cindy", "pi"] : ["pi", "cindy"];
    for (const name of row.countOrder) counters[name]();

    const sendAt = now();
    let payloadAt, fetchAt, serializedBody;
    const result = await stream(
      model,
      { systemPrompt: system.value, messages: projected.value },
      {
        apiKey: "fixture",
        maxTokens: 8,
        headers: { "x-cde-request": id },
        onPayload() {
          payloadAt = now();
          row.streamStartToPayloadReadyMs = payloadAt - sendAt;
        },
        fetch: (url, options) => {
          fetchAt = now();
          row.fetchEntries = (row.fetchEntries ?? 0) + 1;
          serializedBody = options.body;
          return fetch(url, options);
        },
      },
    ).result();
    const sourceHashes = conversation.map((m) => digest(JSON.stringify(m)));
    row.countInputs = {
      sharedConversationSha256: sourceHashes,
      piConversationSha256: sourceHashes,
      cindyConversationSha256: diagnosticInput
        .slice(1)
        .map((m) => digest(JSON.stringify(m))),
      cindySystemSha256: digest(system.value),
      piSystemInput: false,
      cindySystemInput: true,
    };
    assert.deepEqual(
      row.countInputs.piConversationSha256,
      row.countInputs.cindyConversationSha256,
    );
    assert.equal(row.counters.pi.output.tokens, target);
    assert.equal(row.counters.pi.output.lastUsageIndex, null);
    assert.equal(
      row.counters.cindy.output.items.find((item) => item.source === "messages")
        .tokens,
      target,
    );
    const span = (name, start, end) => ({
      name,
      requestId: id,
      startMs: start,
      endMs: end,
      elapsedMs: end - start,
    });
    row.totalSpans = [
      span("context_restore_to_payload_ready", built.start, payloadAt),
      span("context_restore_to_fetch_entry", built.start, fetchAt),
    ];
    row.localSpans = [
      span("context_restore", built.start, built.end),
      span("system_prompt", system.start, system.end),
      span("message_projection", projected.start, projected.end),
      ...row.countOrder.map((name) =>
        span(
          name + "_count",
          row.counters[name].startMs,
          row.counters[name].endMs,
        ),
      ),
    ];
    row.payloadReadyToFetchEntryMs = fetchAt - payloadAt;
    row.serializedBytes = Buffer.byteLength(serializedBody);
    row.serializedSha256 = digest(serializedBody);
    assert.equal(row.serializedBytes, row.calls[0].wireBytes);
    assert.equal(row.serializedSha256, row.calls[0].wireSha256);
    for (const child of row.localSpans) {
      assert(
        child.startMs >= built.start &&
          child.endMs <= payloadAt &&
          child.endMs >= child.startMs,
      );
    }
    assert(payloadAt <= fetchAt);
    row.stopReason = result.stopReason;
    row.returnedResponseId = result.responseId;
    assert.equal(row.calls.length, 1);
    assert.equal(row.fetchEntries, 1);
    assert.equal(row.calls[0].systemSha256, digest(system.value));
    assert.equal(result.responseId, id);
    assert.equal(result.stopReason, "stop");
    assert.equal(textOf(result), "OK");
    assert(row.calls[0].intact && row.calls[0].roles.length === 21);
    row.displayEstimate = row.counters.cindy.output.items;
    row.piMessageEstimate = row.counters.pi.output;
    row.terminal = "accepted-by-fixture";
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await writeFile(
      path.join(dir, "sample.json"),
      JSON.stringify(row, null, 2),
    );
  }
}
export async function runCurve(pkg, out, kind) {
  const targets = [10000, 100000, 500000];
  assert(
    ["formal", "diagnostic"].includes(kind),
    "SDK_ROOT NEW_DIR diagnostic|formal",
  );
  const runs = kind === "formal" ? 4 : 1;
  await mkdir(out);
  const files = [
    here,

    fileURLToPath(
      new URL("../../src/agents/pi/context-estimate.ts", import.meta.url),
    ),
    ...[
      "session-manager",
      "system-prompt",
      "messages",
      "skills",
      "compaction/compaction",
    ].map((n) => path.join(pkg, "dist/core", n + ".js")),
    path.join(
      pkg,
      "node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js",
    ),
  ];
  const sha256 = {};
  for (const file of files)
    sha256[path.basename(file)] = digest(await readFile(file));
  const report = {
    kind,
    node: process.version,
    piVersion: JSON.parse(
      await readFile(path.join(pkg, "package.json"), "utf8"),
    ).version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0].model,
    sha256,
    startedUtc: new Date().toISOString(),
    samples: [],
  };
  assert.equal(report.piVersion, "0.85.1");
  try {
    for (let index = 0; index < runs; index++) {
      const offset = index % 3;
      for (const target of targets
        .slice(offset)
        .concat(targets.slice(0, offset))) {
        const dir = path.resolve(out, index + "-" + target);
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
            String(target),
          ],
          { cwd: process.cwd(), stdio: "inherit", windowsHide: true },
        );
        const [code] = await once(child, "exit");
        report.samples.push({
          role:
            kind === "diagnostic"
              ? "diagnostic"
              : index === 0
                ? "warmup"
                : "measured",
          index,
          target,
          path: path.basename(dir) + "/sample.json",
          code,
        });
        assert.equal(code, 0);
      }
    }
  } finally {
    report.sha256After = {};
    for (const file of files)
      report.sha256After[path.basename(file)] = digest(await readFile(file));
    await writeFile(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.sha256, report.sha256After);
  }
}
if (process.argv[2] === "--sample")
  await sample(
    process.argv[3],
    process.argv[4],
    Number(process.argv[5]),
    Number(process.argv[6]),
  );
else await runCurve(...process.argv.slice(2));
