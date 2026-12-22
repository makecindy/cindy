import { test } from "node:test";
import assert from "node:assert/strict";
import { run, sharp, validate } from "./engine.mjs";

const click = {
  action: "click", x: 23, y: 12, label: "详情", observation: "详情按钮可见", risk: "routine",
};
const done = { action: "done", observation: "出现详情页" };
const pass = { verdict: "pass" };
const approve = { verdict: "approve" };
const input = { count: 1, target: "window", id: "w", goal: "检查详情", execution: { model: "visual" } };
const decision = { model: "reviewer" };
const images = await Promise.all(["#123456", "#aabbcc", "#cdef00"].map(background =>
  sharp({create:{width:60,height:40,channels:3,background}}).png().toBuffer()));

async function backgroundCheck({ delivery = "background", issue, reply = { action: "stop" },
  before = images[0], after = before, latest = after } = {}) {
  let clicks = 0, reads = 0;
  const controller = new AbortController();
  const result = await run({
    delivery, captureImmediatelyAfterInput: true,
    capture: async () => !clicks ? before : ++reads === 1 ? after : latest,
    click: async () => {
      clicks++;
      if (issue === "cancel") controller.abort();
      if (issue) throw Error(issue);
    },
  }, validate(input, true), controller.signal, () => {}, async () => {
    if (clicks && reply instanceof Error) throw reply;
    return JSON.stringify(clicks ? reply : click);
  });
  assert.equal(clicks, 1);
  return result;
}

test("a background click with no visible response suggests a manual foreground run", async () => {
  for (const reply of [{ action: "stop" }, { action: "stop", observation: "无变化" }]) {
    const result = await backgroundCheck({ reply });
    assert.equal(result.suggestForeground, true);
    assert.equal(result.ok, false);
    assert.equal(result.steps.length, 1);
    assert.equal(result.calls.execution, 2);
    assert.match(result.reason, /后台点击后未观察到画面变化/);
  }
  for (const issue of ["WINDOW_BACKGROUND_UNAVAILABLE", "WINDOW_UNSUPPORTED_CONTROL", "WINDOW_READ_ONLY"]) {
    const result = await backgroundCheck({ issue });
    assert.equal(result.suggestForeground, true);
    assert.match(result.reason, new RegExp(issue));
  }
});

test("background feedback tolerates peripheral noise but checks the actual click area", async () => {
  const before = await sharp({ create: { width: 320, height: 240, channels: 3, background: "#123456" } })
    .png().toBuffer();
  const mark = async (left, top) => sharp(before).composite([{
    left, top, input: { create: { width: 2, height: 2, channels: 3, background: "#133456" } },
  }]).png().toBuffer();
  const noise = await mark(290, 220), reaction = await mark(click.x, click.y);
  assert.equal((await backgroundCheck({ before, after: noise })).suggestForeground, true);
  assert.equal((await backgroundCheck({ before, after: noise, latest: reaction })).suggestForeground, undefined);
});

test("no foreground advice for changed frames, cancellation, focus, permission or model errors", async () => {
  for (const options of [
    { delivery: "foreground" }, { delivery: "foreground", issue: "WINDOW_BACKGROUND_UNAVAILABLE" },
    { after: images[1] }, { latest: images[2] }, { after: images[2], latest: images[0] },
    { issue: "cancel" }, { issue: "WINDOW_DRIVER_PERMISSION" }, { issue: "WINDOW_FOCUS_CHANGED" },
    { reply: Error("CINDY_TEST_VISION_FAILED") }, { reply: { action: "stop", extra: 1 } },
    { reply: { action: "stop", observation: "" } }, { reply: done },
  ]) assert.equal((await backgroundCheck(options)).suggestForeground, undefined);
});

test("the serial comparison also discards stale proposals and requests a new observation", async () => {
  const clicks = [];
  let page = 0;
  const env = {
    capture: async () => images[page],
    recheckStaleFrame: true,
    captureImmediatelyAfterInput: true,
    click: async x => { clicks.push(x); page = 2; },
  };
  const outcome = await run(env, validate(input, true), new AbortController().signal,
    () => {}, async (role, prompt, frame) => {
      if (page === 0) {
        page = 1;
        return JSON.stringify(click);
      }
      if (page === 2) return JSON.stringify(done);
      assert.equal(frame, images[1]);
      assert.match(prompt, /previousProposal/);
      return JSON.stringify({ ...click, x: 31 });
    });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.discarded, 1);
  assert.deepEqual(clicks, [31]);
});

async function play(replies, overrides = {}, change = "none") {
  const log = [], clicks = [];
  let page = 0, paused = false, listener, generation = 1;
  const env = {
    get generation() { return generation; },
    subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
    capture: async () => images[page],
    fresh: async () => images[page],
    pauseFrames() {
      assert.equal(paused, false);
      paused = true;
      return () => { paused = false; };
    },
    async click(x, y) {
      assert.ok(paused);
      clicks.push([x, y]);
      page = 2;
    },
  };
  const result = await run(env, validate({ ...input, ...overrides }, true), new AbortController().signal,
    () => {}, async (role, prompt, image) => {
      log.push({role, image, prompt});
      if (change === "once" && log.length === 1) page = 1;
      if (change === "always") page = 1 - page;
      if (change === "identity") generation++;
      listener({frame:images[page], at:performance.now()});
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return JSON.stringify(next);
    });
  assert.equal(paused, false);
  assert.equal(listener, undefined);
  return {result, log, clicks};
}

test("ordinary interactions need only the visual model and a fresh acceptance frame", async () => {
  const {result, log, clicks} = await play([click, done]);
  assert.ok(result.ok);
  assert.deepEqual(clicks, [[23, 12]]);
  assert.deepEqual(result.calls, { decision: 0, execution: 2 });
  assert.equal(log[0].image, images[0]);
  assert.equal(log[1].image, images[2]);
  assert.match(log[1].prompt, /只读验收/);
  assert.equal((await play([click, click])).result.ok, false);
});

test("optional decision route verifies the outcome, reviewing only flagged commands", async () => {
  const ordinary = await play([click, done, pass], {decision});
  assert.ok(ordinary.result.ok);
  assert.deepEqual(ordinary.result.calls, {decision:1, execution:2});
  assert.equal(ordinary.log.at(-1).image, undefined);
  const flagged = await play([{...click, risk:"review"}, approve, done, pass], {decision});
  assert.ok(flagged.result.ok);
  assert.deepEqual(flagged.log.map(c=>c.role), ["execution","decision","execution","decision"]);
  const denied = await play([{...click, label:"确认"}, Error("CINDY_TEST_DECISION_LOW_CONFIDENCE")], {decision});
  assert.match(denied.result.reason, /把握不足/);
  assert.deepEqual(denied.clicks, []);
  const fail = await play([click, done, {verdict:"stop"}], {decision});
  assert.equal(fail.result.ok, false);
});

test("unclear, malformed, read-only and sensitive actions fail closed before input", async () => {
  for (const proposal of [
    {...click, risk:"review"}, {...click, label:"确认"}, {...click, risk:undefined}, {...click, label:"购 买"},
    {...click, observation:"点击付款"}, {...click, observation:"password"}, {...click, risk:"certain"},
    {...click, x:100}, {...click, extra:1}, {...click, label:"\u200b"},
  ]) {
    const {result,clicks} = await play([proposal]);
    assert.equal(result.ok, false);
    assert.deepEqual(clicks, []);
  }
  assert.deepEqual((await play([click], {goal:"只读查看页面", decision})).clicks, []);
  assert.deepEqual((await play([{...click, label:"充值"}], {decision})).clicks, []);
});

test("a changed screen discards stale coordinates and observations, with bounded retries on the same target", async () => {
  const {result, log, clicks} = await play([click, {...click, x:30, observation:"新目标"}, done], {}, "once");
  assert.equal(result.ok, true);
  assert.deepEqual(clicks, [[30,12]]);
  assert.equal(result.discarded, 1);
  assert.equal(log[1].image, images[1]);
  assert.equal(log[1].prompt.includes(click.observation), false);
  const moving = await play([click, click, click], {}, "always");
  assert.equal(moving.result.discarded, 2);
  assert.equal(moving.result.ok, false);
  assert.deepEqual(moving.clicks, []);
  const changed = await play([click], {}, "identity");
  assert.equal(changed.result.discarded, 0);
  assert.deepEqual(changed.clicks, []);
});
