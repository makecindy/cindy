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
  const serverReceivedAt = now();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const at = now(),
    payload = JSON.parse(raw);
  const serialized = JSON.stringify(payload);
  const isSummary = serialized.includes(marker + "_" + active.operation);
  const requestIdentity = req.headers["x-cde-request"];
  const isNext = active.phase === "next";
  const request = {
    ordinal: active.requests.length + 1,
    serverReceivedAt,
    bodyReceivedAt: at,
    operation: active.operation,
    phase: active.phase,
    requestIdentity,
    summaryVisible: isNext ? serialized.includes(summary) : null,
    at,
    bytes: Buffer.byteLength(raw),
    bodySha256: createHash("sha256").update(raw).digest("hex"),
    isSummary,
    status: null,
    finishAt: null,
  };
  active.requests.push(request);
  res.once("finish", () => {
    request.status = res.statusCode;
    request.finishAt = now();
    request.serverReceiveToFinishMs = request.finishAt - serverReceivedAt;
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
async function fingerprints() {
  const dir = path.dirname(bin),
    result = {};
  for (const [key, file] of Object.entries({
    probe: new URL(import.meta.url),
    binary: bin,
    extensionsDoc: path.join(dir, "docs/extensions.md"),
    compactionDoc: path.join(dir, "docs/compaction.md"),
    jsonEventsDoc: path.join(dir, "docs/json.md"),
  }))
    result[key] = await sha256(file);
  return result;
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
    `import {existsSync,readFileSync,appendFileSync} from 'node:fs';
const file=${JSON.stringify(path.join(dir, "probe-state.json"))};
let request=0,currentId;
function state(){return JSON.parse(readFileSync(file,'utf8'));}
function emit(hook,extra={}){const childMs=performance.now();const s=state();appendFileSync(${JSON.stringify(path.join(dir, "probe-events.jsonl"))},JSON.stringify({hook,childMs,...s,...extra})+'\\n');}
export default pi=>{
  pi.on('session_before_compact',()=>{emit('session_before_compact');return existsSync(${JSON.stringify(path.join(dir, "cancel"))})?{cancel:true}:undefined;});
  pi.on('session_compact',()=>emit('session_compact'));
  pi.on('session_compact_failed',()=>emit('session_compact_failed'));
  for(const hook of ['context','context_with_system'])pi.on(hook,()=>emit(hook));
  pi.on('before_provider_headers',event=>{
    const s=state();currentId=s.operation+'-'+s.phase+'-'+(++request);
    event.headers['x-cde-request']=currentId;
    emit('before_provider_headers',{requestIdentity:currentId});
  });
  pi.on('before_provider_request',event=>emit('before_provider_request',{requestIdentity:currentId,isSummary:JSON.stringify(event.payload).includes(${JSON.stringify(marker)})}));
  pi.on('after_provider_response',event=>emit('after_provider_response',{requestIdentity:currentId,status:event.status}));
}`,
  );
  const extensionSha256 = await sha256(ext);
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
  const hooks = [],
    nativeReceipts = [];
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
    if (
      [
        "agent_start",
        "turn_start",
        "compaction_start",
        "compaction_end",
      ].includes(msg.type)
    )
      nativeReceipts.push({
        type: msg.type,
        at,
        operation: active.operation,
        phase: active.phase,
      });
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
    extensionSha256,
    compactions: [],
  };
  samples.push(row);
  active = { requests: [], mode: "success", operation: 0, phase: "prepare" };
  async function setPhase(phase) {
    active.phase = phase;
    await writeFile(
      path.join(dir, "probe-state.json"),
      JSON.stringify({ operation: active.operation, phase }),
    );
  }
  await setPhase("prepare");
  row.allHooks = hooks;
  row.nativeReceipts = nativeReceipts;
  row.allRequests = active.requests;
  try {
    const state = await rpc("get_state");
    assert.equal(state.msg.data.model.id, "fixture");
    for (const mode of ["success", "fail", "cancel"]) {
      active.mode = mode;
      active.operation++;
      await setPhase("prepare");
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
      await setPhase("compact");
      const before = active.requests.length;
      const acknowledged = await rpc("compact", {
        customInstructions: marker + "_" + active.operation,
      });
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
      await setPhase("next");
      const sendAt = now();
      const nextAck = await rpc("prompt", {
        message: "Continue after compaction operation " + active.operation,
      });
      assert(nextAck.msg.success);
      await wait((m) => m.type === "agent_end", "next agent_end");
      const nextRequests = active.requests.slice(before + requests.length);
      assert.equal(nextRequests.length, 1);
      const next = nextRequests[0];
      assert.equal(next.isSummary, false);
      assert.equal(next.summaryVisible, true);
      const logged = (
        await readFile(path.join(dir, "probe-events.jsonl"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      hooks.splice(0, hooks.length, ...logged);
      const observed = hooks.filter((h) => h.operation === active.operation);
      const nextAgentStart = nativeReceipts.filter(
        (e) =>
          e.operation === active.operation &&
          e.phase === "next" &&
          e.type === "agent_start",
      );
      assert.equal(nextAgentStart.length, 1);
      const contexts = observed.filter(
        (h) => h.phase === "next" && h.hook === "context",
      );
      const payloads = observed.filter(
        (h) => h.phase === "next" && h.hook === "before_provider_request",
      );
      const headers = observed.filter(
        (h) => h.phase === "next" && h.hook === "before_provider_headers",
      );
      const responses = observed.filter(
        (h) => h.phase === "next" && h.hook === "after_provider_response",
      );
      assert.equal(contexts.length, 1);
      assert.equal(payloads.length, 1);
      assert.equal(headers.length, 1);
      assert.equal(responses.length, 1);
      assert.equal(responses[0].status, 200);
      if (mode === "cancel")
        assert.equal(
          observed.filter(
            (h) =>
              h.phase === "compact" && h.hook === "before_provider_request",
          ).length,
          0,
        );
      assert.equal(next.requestIdentity, payloads[0].requestIdentity);
      assert.equal(next.requestIdentity, headers[0].requestIdentity);
      for (const request of requests) {
        const beforeHook = observed.filter(
          (h) => h.phase === "compact" && h.hook === "before_provider_headers",
        );
        assert.equal(beforeHook.length, 1);
        assert.equal(beforeHook[0].requestIdentity, request.requestIdentity);
      }
      assert(Number.isFinite(next.finishAt));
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
        summaryBytes: result ? Buffer.byteLength(result.summary) : null,
        hooks: observed,
        nextRequest: next,
        nextPromptRpcId: nextAck.msg.id,
        endReceiptToNextDispatchMs: sendAt - ended.at,
        endReceiptToNextAgentStartReceiptMs: nextAgentStart[0].at - ended.at,
        nextDispatchToAgentStartReceiptMs: nextAgentStart[0].at - sendAt,
        nextDispatchToBodyReceivedMs: next.at - sendAt,
        endReceiptToNextBodyReceivedMs: next.at - ended.at,
        endReceiptToNextServerReceivedMs: next.serverReceivedAt - ended.at,
        httpSendStartMs: null,
        childContextToPayloadMs: payloads[0].childMs - contexts[0].childMs,
        childHeaderToPayloadMs: payloads[0].childMs - headers[0].childMs,
        childCompactionHookToContextMs:
          outcome === "success"
            ? contexts[0].childMs -
              observed.find((h) => h.hook === "session_compact").childMs
            : null,
        reconstructionMs: null,
      });
    }
  } finally {
    child.kill();
    await closed;
    row.extensionSha256After = await sha256(ext);
    assert.equal(row.extensionSha256After, row.extensionSha256);
  }
}
meta.hashBefore = await fingerprints();
try {
  for (let i = 0; i <= (kind === "formal" ? 3 : 0); i++) await run(i);
} finally {
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  meta.hashAfter = await fingerprints();
  meta.binarySha256 = await sha256(bin);
  meta.probeSha256 = await sha256(new URL(import.meta.url));
  await writeFile(
    path.join(out, "report.json"),
    JSON.stringify({ kind, meta, samples }, null, 2),
  );
  assert.deepEqual(meta.hashBefore, meta.hashAfter);
}
