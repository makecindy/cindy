import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { run, sharp, validate } from "./engine.mjs";
import { videoWindow } from "./realtime.mjs";

const samples = await Promise.all(["#141414", "#999999", "#eeffee"].map(background =>
  sharp({ create: { width: 64, height: 44, channels: 3, background } }).png().toBuffer()));
const input = validate({ target: "window", id: "test", goal: "打开详情", count: 1, execution: { model: "vision" } }, true);

async function simulate(failure) {
  const controller = new AbortController();
  const listeners = new Set(), sent = [], history = [], video = [];
  const started = Promise.withResolvers();
  let stage = 0, generation = 1, processing = false;
  const env = {
    get generation() { return generation; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    capture: async () => samples[stage],
    fresh: async () => samples[stage],
    async click(x,y) {
      sent.push([x,y]);
      processing = true;
      stage = 1;
      for (let i = 0; i < 80 && !history.length; i++) {
        for (const fn of listeners) fn({ frame:samples[1], at:performance.now() });
        await delay(4);
      }
      if (!history.length) throw Error("LOOKAHEAD_MISSING");
      await started.promise;
      await delay(8);
      if (failure === "abort") controller.abort();
      if (failure === "driver") throw Error("WINDOW_DRIVER_FAILED");
      if (failure === "navigation") generation++;
      if (failure === "changed") stage = 2;
      processing = false;
    },
  };
  const result = await run(env, input, controller.signal, () => {}, async (role, prompt, image, signal, previous) => {
    assert.equal(role, "execution");
    if (image === samples[0]) return JSON.stringify({
      action:"click", x:22, y:16, label:"详情", observation:"详情可见", risk:"routine",
    });
    history.push({image, previous, processing, signal});
    started.resolve();
    return image === samples[1] ? '{"action":"done","observation":"详情已打开"}' : '{"action":"stop"}';
  }, frame => { video.push(frame); return true; });
  assert.equal(listeners.size, 0);
  assert.deepEqual(sent, [[22,16]]);
  assert.equal(history[0]?.processing, true);
  assert.equal(history[0]?.previous, samples[0]);
  assert.equal(result.realtime.forwarded, video.length);
  assert.equal(result.realtime.parallelInferences, 1);
  return {result, history};
}

test("video inference starts before release but the answer waits for delivery and a fresh frame", async () => {
  const {result, history} = await simulate();
  assert.ok(result.ok);
  assert.ok(result.realtime.deliveryOverlapMs > 0);
  assert.deepEqual(result.calls, {decision:0, execution:2});
  assert.equal(history.length, 1);
});

test("a speculative result cannot escape a failed action, cancellation, navigation or changed frame", async () => {
  for (const cause of ["abort","driver","navigation","changed"]) {
    const {result, history} = await simulate(cause);
    assert.equal(result.ok, false, cause);
    if (cause !== "changed") assert.equal(history[0].signal.aborted, true);
    else assert.equal(result.discarded, 1);
  }
});

test("the independent video source must agree with the driver and cannot change size", async () => {
  const signal = new AbortController().signal;
  const driver = {capture: async () => samples[0], close: async () => {}};
  assert.equal(await videoWindow(driver, async () => samples[2], signal), undefined);
  assert.equal(await videoWindow(driver, async () => undefined, signal), undefined);
  const streams = [samples[0], await sharp(samples[0]).resize(32).png().toBuffer()];
  const env = await videoWindow(driver, async () => streams.shift(), signal);
  await assert.rejects(env.capture(), /WINDOW_RESIZED/);
  await env.close();
});

test("only a confirmed replacement frame can ground a newly visible target", async () => {
  for (const replacement of [true, false]) {
    const clicks = [], saved = [];
    let current = samples[0];
    const result = await run({
      capture: async () => current,
      click(x,y) { clicks.push([x,y]); current = samples[2]; },
    }, input, new AbortController().signal, image => saved.push(image),
    async (role, prompt, image, signal, previous, observe) => {
      if (image === samples[2]) return '{"action":"done","observation":"详情已打开"}';
      current = samples[1];
      if (replacement) observe(current, performance.now());
      return '{"action":"click","x":22,"y":16,"label":"详情","observation":"详情可见","risk":"routine"}';
    });
    assert.equal(result.ok, replacement);
    assert.deepEqual(clicks, replacement ? [[22,16]] : []);
    if (replacement) assert.equal(saved[0], samples[1]);
  }
});

test("an old Terra turn is discarded without retrying input or accepting the last proposal",async () => {
  const clicks = [];
  const result = await run({
    subscribe() { return () => {}; },
    capture: async () => samples[0],
    fresh: async () => samples[0],
    click(x,y) { clicks.push([x,y]); },
  }, input, new AbortController().signal, () => {}, async () => {throw Error("CINDY_TEST_TERRA_STALE");});
  assert.equal(result.ok, false);
  assert.equal(result.discarded, 2);
  assert.equal(result.calls.execution, 3);
  assert.match(result.reason,/最新画面/);
  assert.deepEqual(clicks, []);
});
