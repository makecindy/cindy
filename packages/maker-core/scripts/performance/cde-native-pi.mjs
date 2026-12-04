// Bundled Pi over JSONL RPC, with a local Anthropic Messages SSE fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import os from "node:os";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
const [bin, out, kind] = process.argv.slice(2);
assert(bin && out && ["diagnostic", "formal"].includes(kind));
await mkdir(out);
const marker = "CDE_EXPLICIT_COMPACT_REQUEST";
const summary = "CDE fixed summary";
const now = () => performance.now();
let active;
const gateway = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const at = now(),
    payload = JSON.parse(raw);
  const isSummary = JSON.stringify(payload.messages).includes(marker);
  const request = {
    ordinal: active.requests.length + 1,
    at,
    bytes: Buffer.byteLength(raw),
    isSummary,
    status: null,
    finishAt: null,
  };
  active.requests.push(request);
  res.once("finish", () => {
    request.status = res.statusCode;
    request.finishAt = now();
  });
  if (isSummary && active.mode === "fail") {
    res.writeHead(400, { "content-type": "application/json" }).end(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "fixture failure" },
      }),
    );
    return;
  }
  const text = isSummary ? summary : "OK";
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: "fixture",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 42, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 7 },
    },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    events
      .map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n")
      .join(""),
  );
});
await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const samples = [];
const meta = {
  piVersion: JSON.parse(
    await readFile(path.join(path.dirname(bin), "package.json"), "utf8"),
  ).version,
  platform: process.platform,
  arch: process.arch,
  logicalCpus: os.cpus().length,
  cpuModel: os.cpus()[0].model,
  fixtureModel: "cde-fixture/fixture",
  node: process.version,
  startedUtc: new Date().toISOString(),
};
async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function run(index) {
  const dir = path.resolve(out, "profile-" + index);
  await mkdir(dir);
  const model = {
    id: "fixture",
    name: "fixture",
    contextWindow: 65536,
    maxTokens: 2048,
    input: ["text"],
    reasoning: false,
  };
  await writeFile(
    path.join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "cde-fixture": {
          baseUrl: "http://127.0.0.1:" + gateway.address().port,
          api: "anthropic-messages",
          apiKey: "fixture",
          models: [model],
        },
      },
    }),
  );
  await writeFile(
    path.join(dir, "settings.json"),
    JSON.stringify({
      compaction: { enabled: false, reserveTokens: 1024, keepRecentTokens: 16 },
    }),
  );
  const ext = path.join(dir, "cancel.ts");
  await writeFile(
    ext,
    "import {existsSync} from 'node:fs'; export default pi=>pi.on('session_before_compact',()=>existsSync(" +
      JSON.stringify(path.join(dir, "cancel")) +
      ")?{cancel:true}:undefined)",
  );
  const env = {};
  for (const k of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "LANG",
    "COMSPEC",
  ])
    if (process.env[k]) env[k] = process.env[k];
  const child = spawn(
    path.resolve(bin),
    [
      "--mode",
      "rpc",
      "--provider",
      "cde-fixture",
      "--model",
      "fixture",
      "--no-tools",
      "--no-context-files",
      "--no-skills",
      "--no-extensions",
      "-e",
      ext,
      "--no-themes",
      "--no-prompt-templates",
    ],
    {
      cwd: dir,
      env: {
        ...env,
        HOME: dir,
        USERPROFILE: dir,
        PI_CODING_AGENT_DIR: dir,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const closed = once(child, "exit");
  const inbox = [],
    waiters = new Set();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const at = now();
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const event = { msg, at };
    const waiter = [...waiters].find((w) => w.test(msg));
    if (waiter) waiter.done(event);
    else if (
      ["compaction_start", "compaction_end", "agent_end", "response"].includes(
        msg.type,
      )
    )
      inbox.push(event);
  });
  function wait(test, label) {
    const i = inbox.findIndex((e) => test(e.msg));
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        test,
        done(e) {
          clearTimeout(timer);
          waiters.delete(w);
          resolve(e);
        },
      };
      const timer = setTimeout(() => {
        waiters.delete(w);
        reject(new Error("Missing " + label));
      }, 12000);
      waiters.add(w);
    });
  }
  let id = 0;
  function rpc(type, fields = {}) {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, type, ...fields }) + "\n");
    return wait((m) => m.type === "response" && m.id === key, type);
  }
  const row = {
    index,
    role:
      kind === "diagnostic"
        ? "diagnostic"
        : index === 0
          ? "warmup"
          : "measured",
    turns: [],
    compactions: [],
  };
  samples.push(row);
  active = { requests: [], mode: "success" };
  try {
    const state = await rpc("get_state");
    assert.equal(state.msg.data.model.id, "fixture");
    for (const mode of ["success", "success", "success", "fail", "cancel"]) {
      active.mode = mode;
      for (let i = 0; i < 2; i++) {
        const start = now(),
          prev = active.requests.length;
        assert(
          (await rpc("prompt", { message: "fixture conversation ".repeat(32) }))
            .msg.success,
        );
        await wait((m) => m.type === "agent_end", "agent_end");
        const requests = active.requests.slice(prev);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].isSummary, false);
        row.turns.push({
          number: row.turns.length + 1,
          sendToRequestBodyMs: requests[0].at - start,
          requestBytes: requests[0].bytes,
        });
      }
      if (mode === "cancel") await writeFile(path.join(dir, "cancel"), "1");
      const before = active.requests.length;
      const acknowledged = await rpc("compact", { customInstructions: marker });
      const started = await wait(
        (m) => m.type === "compaction_start",
        "compaction_start",
      );
      const ended = await wait(
        (m) => m.type === "compaction_end",
        "compaction_end",
      );
      const result = ended.msg.result;
      const outcome = result
        ? "success"
        : ended.msg.aborted
          ? "cancel"
          : "fail";
      assert.equal(outcome, mode);
      assert.equal(acknowledged.msg.success, mode === "success");
      const requests = active.requests.slice(before);
      assert(
        requests.every(
          (r) => r.isSummary && r.at >= started.at && r.at <= ended.at,
        ),
      );
      assert.equal(requests.length, mode === "cancel" ? 0 : 1);
      const getAt = now(),
        current = await rpc("get_messages");
      assert(current.msg.success);
      const summaries = current.msg.data.messages.filter(
        (m) => m.role === "compactionSummary",
      );
      const activeSummary = summaries.at(-1)?.summary;
      if (result) assert.equal(activeSummary, result.summary);
      else assert.equal(activeSummary, summary);
      assert(
        result ||
          ended.msg.aborted === true ||
          typeof ended.msg.errorMessage === "string",
      );
      assert(
        requests.every(
          (r) =>
            r.status === (mode === "fail" ? 400 : 200) && r.finishAt !== null,
        ),
      );
      row.compactions.push({
        ordinal: row.compactions.length + 1,
        outcome,
        reason: started.msg.reason,
        startReceiptMs: started.at,
        endReceiptMs: ended.at,
        receiptMs: ended.at - started.at,
        rpcId: acknowledged.msg.id,
        rpcSuccess: acknowledged.msg.success,
        terminalAborted: ended.msg.aborted,
        terminalHasError: typeof ended.msg.errorMessage === "string",
        summaryRequests: requests,
        activeSummaryCount: summaries.length,
        verifiedActiveSummary: result
          ? "matches-returned"
          : "previous-retained",
        summaryBytes: result ? Buffer.byteLength(result.summary) : null,
        getMessagesRpcMs: current.at - getAt,
        activeMessages: current.msg.data.messages.length,
      });
    }
  } finally {
    child.kill();
    await closed;
  }
}
try {
  for (let i = 0; i <= (kind === "formal" ? 3 : 0); i++) await run(i);
} finally {
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  meta.binarySha256 = await sha256(bin);
  meta.probeSha256 = await sha256(new URL(import.meta.url));
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify({ kind, meta, samples }, null, 2),
  );
}
