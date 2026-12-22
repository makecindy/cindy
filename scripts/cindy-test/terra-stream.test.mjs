import { test } from "node:test";
import assert from "node:assert/strict";
import { sharp } from "./engine.mjs";
import { measureStreamingTurn } from "./terra-stream.mjs";

const raw = await sharp({ create: { width: 320, height: 180, channels: 3, background: "#456" } }).jpeg().toBuffer();
const timeline = [0, 400, 800, 1200].map(at => ({ raw, at }));
const response = index => ({ frameId: String(11111111 + index), action: "stop", observation: "blocked" });

async function fixture({ end = 540, reply = response(1), mode, lag = 0 } = {}) {
  const parent = new AbortController();
  const answer = Promise.withResolvers();
  const images = [];
  let time = 0, label = 11111111, turn, stopped = 0, calls = 0;
  function suspend(signal) {
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => { stopped++; reject(signal.reason); }, { once: true });
    });
  }
  const client = {
    async invoke(text, jpeg, signal, begin, finish) {
      calls++;
      turn = signal;
      assert.doesNotMatch(text, /1111111\d/);
      images.push(jpeg);
      begin();
      if (mode === "transport") throw Error("INVOKE_FAILED");
      const value = await Promise.race([answer.promise, suspend(signal)]);
      finish();
      return value;
    },
    async steer(text, jpeg, signal) {
      assert.equal(turn, signal);
      assert.doesNotMatch(text, /1111111\d/);
      images.push(jpeg);
      if (mode === "fail") throw Error("SEND_FAILED");
      if (mode === "cancel") parent.abort();
      if (mode === "unconfirmed") {
        time = end;
        answer.resolve(JSON.stringify(reply));
        return suspend(signal);
      }
      if (time >= end || images.length === timeline.length) {
        time = end;
        answer.resolve(JSON.stringify(reply));
      }
    },
  };
  const options = {
    now: () => time, stamp: () => String(label++),
    async wait(ms, _, { signal }) {
      if (mode === "transport") return suspend(signal);
      if (time + ms > end) {
        time = end;
        answer.resolve(typeof reply === "string" ? reply : JSON.stringify(reply));
        return suspend(signal);
      }
      time += ms + lag;
    },
  };
  try {
    const result = await measureStreamingTurn(client, timeline, "approach", parent.signal, 400, options);
    return { result, images };
  } finally {
    assert.equal(calls, 1);
    assert.ok(turn.aborted);
    assert.ok(stopped > 0);
  }
}

test("only a current image read back before movement ends passes the single-turn probe", async () => {
  const { result, images } = await fixture();
  assert.deepEqual(result, { frames: 4, sent: [0, 1], accepted: [1], matched: 1, action: "stop",
    elapsedMs: 540, movementMs: 1200, ageMs: 140, timely: true });
  assert.equal(images.length, 2);
  const strips = await Promise.all(images.map(async jpeg => {
    const { width, height } = await sharp(jpeg).metadata();
    assert.deepEqual([width, height], [320, 240]);
    return sharp(jpeg).extract({ left: 0, top: 180, width, height: 60 }).raw().toBuffer();
  }));
  assert.notDeepEqual(...strips);
});

test("a delayed pump skips superseded frames", async () => {
  const { result } = await fixture({ end: 960, lag: 430, reply: response(2) });
  assert.deepEqual(result.accepted, [2]);
  assert.equal(result.timely, true);
});

for (const [name, opts, matched] of [
  ["first frame", { end: 80, reply: response(0) }, 0],
  ["outdated frame", { end: 860, reply: response(1) }, 1],
  ["future frame", { reply: response(3) }, null],
  ["unknown stamp", { reply: response(47) }, null],
  ["unconfirmed send", { mode: "unconfirmed" }, null],
  ["late answer", { end: 701 }, 1],
  ["after motion", { end: 1220, reply: response(3) }, 3],
  ["unexpected fields", { reply: { ...response(1), x: 5 } }, null],
  ["unknown action", { reply: { ...response(1), action: "move" } }, null],
  ["missing evidence", { reply: { ...response(1), observation: " " } }, null],
]) {
  test(name + " does not establish timely steering", async () => {
    const { result } = await fixture(opts);
    assert.equal(result.timely, false);
    assert.equal(result.matched, matched);
    if (matched == null) assert.equal(result.action, null);
  });
}

test("propagates cancellation and stops the pump on transport and send failures", async () => {
  await assert.rejects(fixture({ mode: "cancel" }), { name: "AbortError" });
  await assert.rejects(fixture({ mode: "transport" }), /INVOKE_FAILED/);
  await assert.rejects(fixture({ mode: "fail" }), /SEND_FAILED/);
  await assert.rejects(fixture({ reply: "broken" }), /INVALID_RESPONSE/);
});

test("rejects a malformed timeline or repeated stamp before contacting a model", async () => {
  const signal = new AbortController().signal;
  for (const frames of [[null, null], [timeline[0], timeline[0]], [, timeline[1]], []])
    await assert.rejects(measureStreamingTurn({}, frames, "test", signal), /INVALID_TIMELINE/);
  await assert.rejects(measureStreamingTurn({}, timeline, "test", signal, 400, { stamp: () => "12345678" }), /INVALID_SAMPLE/);
});
