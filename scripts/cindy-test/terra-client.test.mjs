import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { LocalAgentClient } from "../examples/local-agent-client.mjs";
import { openTerraClient } from "./terra-client.mjs";

const hash = (arr) => createHash("sha256").update(JSON.stringify(arr)).digest("hex");
const share = "share:test-account";
const provider = "remote:" + hash([share, "openai"]);
const model = {
  id: hash([provider, "codex", "gpt-6.1-terra"]),
  provider, providerLabel: "OpenAI · 来自 tester 的分享", model: "gpt-6.1-terra",
  images: true, engine: "codex", efforts: ["low"],
};
const options = { discovery: "mock", share, owner: "tester" };
const image = Buffer.from([255, 216, 255, 217]);

function fixture(t, next, models = [model], steer, open) {
  const calls = [];
  t.mock.method(LocalAgentClient, "discover", async () => ({
    async connect() { calls.push(["connect"]); },
    async disconnect() { calls.push(["disconnect"]); },
    async request(method, params, opts) {
      calls.push([method, params]);
      if (method === "models") return { models };
      if (method === "session/open") return open ? open(params) : { sessionId: params.sessionId, resumed: false };
      if (method === "events") return next(params.cursor, opts.signal);
      if (method === "steer" && steer) return steer();
      return {};
    },
  }));
  return calls;
}

function batch(cursor, ...events) {
  const data = events.map(([type, data]) => ({ seq: ++cursor, event: { type, data } }));
  return { events: data, cursor };
}

const frameCall = { name: "request_frame", arguments: {}, id: "request-1" };
const completed = [["text", "answer"], ["turn_end", { status: "completed" }]];
const withFrames = { ...options, frameRequests: true };
const withSteps = { ...options, stepRequests: true };
const step = (n, extra = {}) => ({
  name: "submit_step", id: "step-" + n, arguments: {
    action: "click", x: n * 10, y: 125, label: "Details", observation: "Button visible",
    frameId: String(12345670 + n), risk: "routine", ...extra,
  },
});
const done = [["text", '{"action":"done","frameId":"12345674"}'], ["turn_end", { status: "completed" }]];
const keyStep = (key, n, extra = {}) => ({
  name: "submit_step", id: "key-" + n, arguments: {
    action: "key", key, label: "Walk", observation: "Path visible",
    frameId: String(12345670 + n), risk: "routine", ...extra,
  },
});

const trackingStep = (n, extra = {}) => ({
  name: "submit_step", id: "target-" + n, arguments: {
    action: "target", left: 250, top: 100, right: 550, bottom: 650, footX: 500, footY: 880,
    label: "arch", observation: "path clear", frameId: String(12345670 + n), risk: "routine", ...extra,
  },
});

test("only select a lighter tracking effort if advertised by this share", async t => {
  for (const [tracking, efforts, expected] of [[true, ["medium", "low"], "low"], [true, ["high"], undefined],
    [true, [], undefined], [false, ["low"], undefined]]) {
    const calls = fixture(t, () => assert.fail("preparing must not send"), [{ ...model, efforts }]);
    const client = await openTerraClient({ ...withSteps, gamepad: true, tracking });
    try {
      const opened = calls.find(([method]) => method === "session/open")[1];
      assert.equal(opened.effort, expected);
      assert.equal(Object.hasOwn(opened, "effort"), !!expected);
      assert.equal(opened.model, model.id);
      assert.equal(client.metrics.turns, 0);
      if (tracking) {
        assert.equal(client.metrics.effort, expected ?? "default");
        assert.ok(client.metrics.openMs >= 0);
      }
    } finally {
      await client.close();
      t.mock.restoreAll();
    }
  }
});

test("a busy opening only retries before any image, with a fresh id and a rechecked route", async t => {
  let attempt = 0;
  const calls = fixture(t, undefined, [model], undefined, ({ sessionId }) => {
    if (!attempt++) throw Object.assign(Error(), { code: "REMOTE_AGENT_BUSY" });
    return { sessionId, resumed: false };
  });
  const client = await openTerraClient({ ...withSteps, gamepad: true, tracking: true });
  await client.close();
  assert.equal(client.metrics.turns, 0);
  assert.equal(client.metrics.openAttempts, 2);
  assert.deepEqual(calls.map(([method]) => method),
    ["connect", "models", "session/open", "models", "session/open", "session/close", "disconnect"]);
  assert.notEqual(calls[2][1].sessionId, calls[4][1].sessionId);
  assert.equal(calls[4][1].sessionId, calls[5][1].sessionId);
});

for (const code of ["RESULT_UNKNOWN", "UNAUTHORIZED", "TERRA_SESSION_MISMATCH"]) {
  test("no duplicate open on " + code, async t => {
    const calls = fixture(t, undefined, [model], undefined, () => { throw Object.assign(Error(), { code }); });
    await assert.rejects(openTerraClient({ ...withSteps, gamepad: true, tracking: true }), { code });
    assert.deepEqual(calls.map(([name]) => name), ["connect", "models", "session/open", "disconnect"]);
  });
}

test("aborting a busy startup never reopens the session", async t => {
  const controller = new AbortController();
  const calls = fixture(t, undefined, [model], undefined, () => { throw Object.assign(Error(), { code: "BUSY" }); });
  await assert.rejects(openTerraClient({ ...withSteps, gamepad: true, tracking: true, signal: controller.signal,
    onPhase: stage => { if (stage === "retrying") controller.abort(); } }), { name: "AbortError" });
  assert.deepEqual(calls.map(([method]) => method), ["connect", "models", "session/open", "disconnect"]);
});

test("tracking submits one normalized target and only steers for final verification", async t => {
  const calls = fixture(t, cursor => cursor === 0
    ? batch(cursor, ["host_tool", trackingStep(1)]) : batch(cursor, ...done));
  await assert.rejects(openTerraClient({ ...withSteps, tracking: true }), /TERRA_TOOL_CONFLICT/);
  const client = await openTerraClient({ ...withSteps, gamepad: true, tracking: true });
  try {
    const reply = await client.invoke("approach", image, undefined, undefined, undefined, async args => {
      assert.deepEqual(args, trackingStep(1).arguments);
      await client.steer("verify", image);
    });
    assert.equal(JSON.parse(reply).action, "done");
    assert.equal(client.metrics.steers, 1);
    assert.equal(client.metrics.turns, 1);
  } finally {
    await client.close();
  }
  const schema = calls.find(([method]) => method === "session/open")[1].tools[0].parameters;
  assert.deepEqual(schema.properties.action.enum, ["target"]);
  assert.deepEqual(schema.required.toSorted(), Object.keys(trackingStep(1).arguments).sort());
  assert.equal(schema.additionalProperties, false);
});

for (const [reason, extra] of [
  ["extra", { ms: 100 }], ["outside", { footX: 1001 }], ["reversed", { top: 700 }],
  ["fraction", { right: 800.5 }], ["repeated", {}],
]) {
  test("tracking refuses " + reason, async t => {
    fixture(t, cursor => batch(cursor, ["host_tool", trackingStep(cursor + 1, extra)]));
    const client = await openTerraClient({ ...withSteps, gamepad: true, tracking: true });
    try {
      await assert.rejects(client.invoke("approach", image, undefined, undefined, undefined,
        () => client.steer("verify", image)), /TERRA_TOOL_UNAVAILABLE/);
      assert.equal(client.metrics.steers, reason === "repeated" ? 1 : 0);
    } finally {
      await client.close();
    }
  });
}

const gamepadStep = (n, extra = {}) => step(n, { action: "move", x: -100, y: 20, ms: 1800, ...extra });
test("gamepad uses a single turn with independent movement requests and acknowledgements", async t => {
  const calls = fixture(t, cursor => cursor < 16
    ? batch(cursor, ["host_tool", gamepadStep(cursor + 1)]) : batch(cursor, ...done));
  const client = await openTerraClient({ ...withSteps, gamepad: true });
  const moves = [];
  try {
    const reply = await client.invoke("walk", image, undefined, undefined, undefined, async args => {
      moves.push(args);
      await client.steer("new view", image);
    });
    assert.equal(JSON.parse(reply).action, "done");
  } finally {
    await client.close();
  }
  assert.equal(moves.length, 16);
  assert.equal(client.metrics.turns, 1);
  assert.equal(client.metrics.steers, 16);
  assert.equal(client.metrics.frames.length, 17);
  assert.ok(client.metrics.frames.every(f => f.bytes === image.length &&
    [f.transferMs, f.waitMs, f.replyMs].every(v => Number.isInteger(v) && v >= 0)));
  const schema = calls.find(([method]) => method === "session/open")[1].tools[0].parameters;
  assert.deepEqual(schema.properties.action.enum, ["move"]);
  assert.deepEqual(schema.properties.ms, { type: "integer", minimum: 100, maximum: 1800 });
  assert.deepEqual(schema.required.toSorted(), Object.keys(schema.properties).sort());
  assert.equal(schema.additionalProperties, false);
});

test("incompatible gamepad modes are refused before connecting", async t => {
  const calls = fixture(t);
  for (const request of [options, withFrames, { ...withSteps, stepKeys: ["A"] }])
    await assert.rejects(openTerraClient({ ...request, gamepad: true }), /TERRA_TOOL_CONFLICT/);
  assert.deepEqual(calls, []);
});

for (const [reason, action] of [
  ["click", step(1)], ["key", keyStep("W", 1)], ["out of range", gamepadStep(1, { y: -101 })],
  ["neutral", gamepadStep(1, { x: 0, y: 0 })], ["duration", gamepadStep(1, { ms: 1801 })],
  ["fraction", gamepadStep(1, { x: 1.5 })], ["extra", gamepadStep(1, { key: "W" })],
]) {
  test("gamepad transport refuses " + reason, async t => {
    const calls = fixture(t, cursor => batch(cursor, ["host_tool", action], ...done));
    const client = await openTerraClient({ ...withSteps, gamepad: true });
    await assert.rejects(client.invoke("walk", image, undefined, undefined, undefined, assert.fail), /TERRA_TOOL_UNAVAILABLE/);
    assert.equal(calls.some(([method]) => method === "tool/reply"), false);
  });
}

test("keyboard steps only expose the pinned subset and use one new frame per proposal", async t => {
  const stepKeys = ["W", "S"];
  const calls = fixture(t, cursor => cursor < 2
    ? batch(cursor, ["host_tool", keyStep(cursor ? "S" : "W", cursor + 1)]) : batch(cursor, ...done));
  const client = await openTerraClient({ ...withSteps, stepKeys });
  stepKeys.push("M");
  const keys = [];
  const reply = await client.invoke("walk", image, undefined, undefined, undefined, async args => {
    keys.push(args.key);
    await client.steer("update", image);
  });
  await client.close();
  assert.deepEqual(keys, ["W", "S"]);
  assert.equal(JSON.parse(reply).action, "done");
  const schema = calls.find(([method]) => method === "session/open")[1].tools[0].parameters;
  assert.deepEqual(schema.properties.key.enum, ["W", "S"]);
  assert.deepEqual(schema.properties.action.enum, ["key"]);
  assert.deepEqual(schema.required, Object.keys(schema.properties));
  assert.equal(schema.additionalProperties, false);
  assert.equal(client.metrics.turns, 1);
  assert.equal(client.metrics.steers, 2);
});

test("invalid keyboard configurations fail before discovery", async t => {
  const calls = fixture(t);
  for (const stepKeys of [null, "W", [], ["w"], ["Delete"], ["W", "W"], ["W", "Enter"], Array(1)])
    await assert.rejects(openTerraClient({ ...withSteps, stepKeys }), /TERRA_INVALID_KEYS/);
  await assert.rejects(openTerraClient({ ...options, stepKeys: ["M"] }), /TERRA_TOOL_CONFLICT/);
  await assert.rejects(openTerraClient({ ...withFrames, stepKeys: ["M"] }), /TERRA_TOOL_CONFLICT/);
  assert.deepEqual(calls, []);
});

for (const [reason, action] of [
  ["click", step(1)], ["unlisted key", keyStep("M", 1)], ["unlisted space", keyStep("Space", 1)], ["wrong case", keyStep("w", 1)],
  ["multiple keys", keyStep(["W", "S"], 1)], ["hold", keyStep("W", 1, { holdMs: 12 })],
  ["modifiers", keyStep("W", 1, { modifiers: ["shift"] })], ["review", keyStep("W", 1, { risk: "review" })],
]) {
  test("keyboard tool refuses " + reason, async t => {
    const calls = fixture(t, cursor => batch(cursor, ["host_tool", action], ...done));
    const client = await openTerraClient({ ...withSteps, stepKeys: ["W"] });
    await assert.rejects(client.invoke("walk", image, undefined, undefined, undefined, assert.fail), /TERRA_TOOL_UNAVAILABLE/);
    assert.equal(calls.some(([method]) => method === "tool/reply"), false);
  });
}

test("a single turn pairs each proposal with its own new image, then supports a plain CUA turn", async t => {
  const calls = fixture(t, cursor => cursor < 3
    ? batch(cursor, ["host_tool", step(cursor + 1)]) : batch(cursor, ...(cursor === 3 ? done : completed)));
  const client = await openTerraClient(withSteps);
  const proposals = [];
  const result = await client.invoke("execute", image, undefined, undefined, undefined, async args => {
    proposals.push(args);
    await client.steer("latest", image);
  });
  assert.deepEqual(proposals, [1, 2, 3].map(n => step(n).arguments));
  assert.deepEqual(JSON.parse(result), { action: "done", frameId: "12345674" });
  assert.equal(client.metrics.turns, 1);
  assert.equal(client.metrics.steers, 3);
  assert.equal(await client.invoke("ordinary", image), "answer");
  await client.close();
  const opened = calls.filter(([method]) => method === "session/open");
  assert.equal(opened.length, 1);
  assert.equal(opened[0][1].toolPolicy, "client-only");
  assert.deepEqual(opened[0][1].tools.map(tool => tool.name), ["submit_step"]);
  assert.equal(opened[0][1].tools[0].parameters.additionalProperties, false);
  assert.deepEqual(calls.filter(([method]) => ["send", "steer", "tool/reply"].includes(method))
    .map(([method, args]) => args.callId ?? method), ["send", "steer", "step-1", "steer", "step-2", "steer", "step-3", "send"]);
});

for (const [name, requests, delivered] of [
  ["replayed call id", [step(1), { ...step(2), id: "step-1" }], 1],
  ["replayed frame", [step(1), step(2, { frameId: "12345671" })], 1],
  ["malformed frame", [step(1, { frameId: "1234abcd" })], 0],
  ["negative positions", [step(1, { y: -1 })], 0],
  ["fractional positions", [step(1, { x: 0.5 })], 0],
  ["extra properties", [step(1, { command: "execute" })], 0],
  ["nonroutine action", [step(1, { risk: "review" })], 0],
  ["nonclick action", [step(1, { action: "done" })], 0],
  ["empty observation", [step(1, { observation: " " })], 0],
  ["wrong tool", [frameCall], 0],
]) {
  test("step gate rejects " + name, async t => {
    const calls = fixture(t, cursor => batch(cursor, ...requests.map(r => ["host_tool", r]), ...done));
    const client = await openTerraClient(withSteps);
    let count = 0;
    await assert.rejects(client.invoke("execute", image, undefined, undefined, undefined, async () => {
      count++;
      await client.steer("latest", image);
    }), /TERRA_TOOL_UNAVAILABLE/);
    assert.equal(count, delivered);
    assert.equal(calls.filter(([method]) => method === "tool/reply").length, delivered);
    assert.equal(calls.at(-1)[0], "disconnect");
  });
}

test("steps do not acknowledge a callback that skipped or failed delivery", async t => {
  const calls = fixture(t, cursor => batch(cursor, ["host_tool", step(1)], ...done));
  const client = await openTerraClient(withSteps);
  await assert.rejects(client.invoke("execute", image, undefined, undefined, undefined, async () => {}),
    /TERRA_FRAME_NOT_DELIVERED/);
  assert.equal(calls.some(([method]) => method === "tool/reply"), false);
  assert.equal(calls.at(-1)[0], "disconnect");
});

test("a cancelled second step never confirms delivery or dispatches the next action", async t => {
  const controller = new AbortController();
  const calls = fixture(t, cursor => batch(cursor, ["host_tool", step(1)], ["host_tool", step(2)], ...done));
  const client = await openTerraClient(withSteps);
  await assert.rejects(client.invoke("execute", image, controller.signal, undefined, undefined, async args => {
    if (args.frameId === step(2).arguments.frameId) controller.abort();
    await client.steer("latest", image);
  }), { name: "AbortError" });
  assert.equal(calls.filter(([method]) => method === "tool/reply").length, 1);
  assert.equal(calls.at(-1)[0], "disconnect");
});

test("read-only completion and stop require no input, while final JSON cannot submit a click", async t => {
  const calls = fixture(t, cursor => batch(cursor, ["text", JSON.stringify({
    action: cursor === 0 ? "done" : cursor === 2 ? "stop" : "click",
  })], ["turn_end", { status: "completed" }]));
  const client = await openTerraClient(withSteps);
  const query = () => client.invoke("inspect", image, undefined, undefined, undefined, () => assert.fail());
  assert.equal(JSON.parse(await query()).action, "done");
  assert.equal(JSON.parse(await query()).action, "stop");
  await assert.rejects(query(), /TERRA_INVALID_FINAL/);
  assert.equal(calls.some(([method]) => method === "tool/reply"), false);
});

test("the step tool remains unavailable during CUA", async t => {
  const calls = fixture(t, cursor => batch(cursor, ["host_tool", step(1)], ...done));
  const client = await openTerraClient(withSteps);
  await assert.rejects(client.invoke("ordinary", image), /TERRA_TOOL_UNAVAILABLE/);
  assert.equal(calls.some(([method]) => method === "tool/reply"), false);
});

test("a requested image is acknowledged only after steer, then the same client can run CUA", async t => {
  const calls = fixture(t, cursor => !cursor
    ? batch(cursor, ["host_tool", frameCall]) : batch(cursor, ...completed));
  const client = await openTerraClient(withFrames);
  const sendFrame = async () => {
    await client.steer("new frame", image);
    assert.equal(calls.at(-1)[0], "steer");
  };
  const result = await client.invoke("update", image, undefined, undefined, undefined, sendFrame);
  assert.equal(result, "answer");
  assert.equal(await client.invoke("ordinary", image), "answer");
  await client.close();
  const opened = calls.filter(([name]) => name === "session/open");
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0][1].tools.map(t => t.name), ["request_frame"]);
  assert.deepEqual(opened[0][1].tools[0].parameters, { type: "object", properties: {}, additionalProperties: false });
  const replies = calls.filter(([name]) => name === "tool/reply");
  assert.deepEqual(replies, [["tool/reply", {
    sessionId: opened[0][1].sessionId, callId: frameCall.id, text: "Updated screenshot delivered.", isError: false,
  }]]);
  assert.equal(client.metrics.steers, 1);
});

for (const [label, requests, enabled, replies] of [
  ["missing call", [], true, 0],
  ["repeated call", [frameCall, { ...frameCall, id: "request-2" }], true, 1],
  ["arguments supplied", [{ ...frameCall, arguments: { x: 1 } }], true, 0],
  ["arguments not an object", [{ ...frameCall, arguments: [] }], true, 0],
  ["unknown tool", [{ ...frameCall, name: "other" }], true, 0],
  ["request during CUA", [frameCall], false, 0],
]) {
  test("frame gate rejects " + label, async t => {
    const calls = fixture(t, cursor => batch(cursor, ...requests.map(r => ["host_tool", r]), ...completed));
    const client = await openTerraClient(withFrames);
    const handler = enabled ? () => client.steer("new frame", image) : undefined;
    await assert.rejects(client.invoke("update", image, undefined, undefined, undefined, handler),
      /TERRA_(FRAME_REQUIRED|TOOL_UNAVAILABLE)/);
    assert.equal(calls.filter(([name]) => name === "tool/reply").length, replies);
    assert.equal(calls.at(-1)[0], "disconnect");
  });
}

test("failed image delivery cannot be acknowledged even if the caller catches it", async t => {
  const calls = fixture(t, cursor => batch(cursor, ["host_tool", frameCall], ...completed), [model],
    () => { throw Error("NOT_RUNNING"); });
  const client = await openTerraClient(withFrames);
  await assert.rejects(client.invoke("update", image, undefined, undefined, undefined,
    () => client.steer("new frame", image).catch(() => {})), /TERRA_FRAME_NOT_DELIVERED/);
  assert.equal(calls.some(([name]) => name === "tool/reply"), false);
  assert.equal(client.metrics.steers, 0);
});

test("cancelling a pending request aborts without sending an acknowledgement", async t => {
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const calls = fixture(t, cursor => batch(cursor, ["host_tool", frameCall], ...completed));
  const client = await openTerraClient(withFrames);
  const response = client.invoke("update", image, controller.signal, undefined, undefined, () => {
    started.resolve();
    return new Promise(() => {});
  });
  await started.promise;
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  assert.equal(calls.some(([name]) => name === "tool/reply"), false);
  assert.equal(calls.at(-1)[0], "disconnect");
});

test("the same shared session receives updated images mid-turn and keeps its event cursor", async t => {
  const gate = Promise.withResolvers();
  const order = [];
  const calls = fixture(t, async cursor => {
    if (!cursor) await gate.promise;
    return batch(cursor, ["text", "frame"], ["text", cursor ? "3" : "2"],
      ["usage", { input: 5, cached: 2, output: 1 }], ["turn_end", { status: "completed" }]);
  });
  const client = await openTerraClient(options);
  const sent = Promise.withResolvers();
  const result = client.invoke("first", image, undefined,
    () => { order.push("sent"); sent.resolve(); }, () => order.push("end"));
  await sent.promise;
  await assert.rejects(client.invoke("other", image), /TERRA_BUSY/);
  await client.steer("update", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  order.push("steer");
  gate.resolve();
  assert.equal(await result, "frame2");
  await assert.rejects(client.steer("late", image), /TERRA_NOT_RUNNING/);
  assert.equal(await client.invoke("again", image), "frame3");
  await Promise.all([client.close(), client.close()]);
  assert.deepEqual(order, ["sent", "steer", "end"]);
  assert.deepEqual(client.metrics, { turns: 2, steers: 1, usage: { input: 10, cached: 4, output: 2 } });
  const requests = calls.filter(([, params]) => params?.sessionId);
  assert.equal(new Set(requests.map(([, p]) => p.sessionId)).size, 1);
  assert.deepEqual(requests.map(([method]) => method),
    ["session/open", "send", "events", "steer", "send", "events", "session/close"]);
  const opened = requests[0][1];
  assert.equal(opened.toolPolicy, "client-only");
  assert.equal(opened.ephemeral, true);
  assert.equal(opened.model, model.id);
  assert.deepEqual(opened.tools, []);
  assert.equal(requests[1][1].parts[1].mimeType, "image/jpeg");
  assert.equal(requests[3][1].parts[1].mimeType, "image/png");
  assert.equal(calls.at(-1)[0], "disconnect");
  await assert.rejects(client.invoke("after close", image), { name: "AbortError" });
});

for (const [reason, models] of [
  ["local", [{ ...model, provider: "openai" }]],
  ["wrong owner", [{ ...model, providerLabel: "OpenAI · from another user" }]],
  ["unrelated model", [{ ...model, model: "other" }]],
  ["duplicate", [model, model]],
  ["no images", [{ ...model, images: false }]],
]) {
  test("rejects " + reason + " and revokes the temporary grant", async t => {
    const calls = fixture(t, undefined, models);
    await assert.rejects(openTerraClient(options), /TERRA_(SHARE_UNAVAILABLE|OWNER_MISMATCH|IMAGES_UNAVAILABLE)/);
    assert.deepEqual(calls.map(([name]) => name), ["connect", "models", "disconnect"]);
  });
}

test("a failed reply never becomes a valid partial answer", async t => {
  const calls = fixture(t, cursor => batch(cursor, ["text", "stale"], ["turn_end", { status: "failed" }]));
  const client = await openTerraClient(options);
  await assert.rejects(client.invoke("first", image), /TERRA_TURN_FAILED/);
  assert.deepEqual(calls.slice(-2).map(([name]) => name), ["session/close", "disconnect"]);
  assert.equal(client.metrics.usage, null);
});

test("cancelling in-flight inference closes the session before any reuse", async t => {
  const waiting = Promise.withResolvers();
  const calls = fixture(t, (_, signal) => new Promise((_, reject) => {
    waiting.resolve();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const controller = new AbortController();
  const client = await openTerraClient({ ...options, signal: controller.signal });
  const reply = client.invoke("first", image);
  await waiting.promise;
  controller.abort();
  await assert.rejects(reply, { name: "AbortError" });
  await assert.rejects(client.invoke("other", image), { name: "AbortError" });
  assert.deepEqual(calls.slice(-2).map(([name]) => name), ["session/close", "disconnect"]);
});
