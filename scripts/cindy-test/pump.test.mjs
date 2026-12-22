import assert from "node:assert/strict";
import { test } from "node:test";
import { streaming } from "./pump.mjs";

test("background frames and manual input share a single queue", async () => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const events = [], order = [];
  let seq = 0;
  const env = streaming({
    async capture() {
      order.push("capture");
      if (!seq) {
        entered.resolve();
        await resume.promise;
      }
      return Buffer.from([++seq]);
    },
    click: async () => order.push("click"),
    drag: async () => order.push("drag"),
    key: async () => order.push("key"),
    close: async () => order.push("close"),
  }, new AbortController().signal);
  const off = env.subscribe(event => {
    events.push(event);
    off();
  });
  await entered.promise;
  const tasks = [env.click(1, 1), env.fresh(), env.drag(), env.key("Space"), env.capture()];
  assert.deepEqual(order, ["capture"]);
  resume.resolve();
  const results = await Promise.all(tasks);
  assert.equal(events.length, 1);
  assert.ok(events[0].at <= performance.now());
  assert.deepEqual(events[0].frame, Buffer.from([1]));
  assert.deepEqual(results[1], Buffer.from([2]));
  assert.deepEqual(results[4], Buffer.from([3]));
  await Promise.all([env.close(), env.close()]);
  assert.deepEqual(order, ["capture", "click", "capture", "drag", "key", "capture", "close"]);
});

test("a paused stream preserves the preflight frame until dispatch and resumes with a new sample", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const published = Promise.withResolvers();
  const order = [];
  let count = 0;
  const env = streaming({
    async capture() {
      order.push("capture");
      if (++count === 1) {
        entered.resolve();
        await release.promise;
      }
      return count;
    },
    click() { order.push("click"); },
    close() {},
  }, new AbortController().signal);
  const off = env.subscribe(event => {
    published.resolve(event);
    off();
  });
  await entered.promise;
  const resume = env.pauseFrames();
  const fresh = env.fresh();
  release.resolve();
  assert.equal(await fresh, 2);
  await env.click(1, 1);
  const clicked = performance.now();
  resume();
  resume();
  const event = await published.promise;
  assert.equal(event.frame, 3);
  assert.ok(event.at >= clicked);
  assert.deepEqual(order, ["capture", "capture", "click", "capture"]);
  await env.close();
});

test("only a capture begun after the requested point and before any queued input may be shared", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const order = [];
  const env = streaming({
    async capture() {
      order.push("capture");
      if (++count === 1) {
        entered.resolve(performance.now());
        await release.promise;
      }
      return count;
    },
    click() { order.push("click"); },
    close() {},
  }, new AbortController().signal);
  let event;
  const off = env.subscribe(value => {
    event = value;
    off();
  });
  const began = await entered.promise;
  const shared = env.frameAfter(0);
  const click = env.click(1, 1);
  const after = env.frameAfter(0);
  release.resolve();
  assert.equal(await shared, 1);
  assert.ok(event.at <= began);
  await click;
  assert.equal(await after, 2);
  assert.deepEqual(order, ["capture", "click", "capture"]);
  await env.close();
});

test("a sample still in flight at the requested boundary cannot satisfy the next frame", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const env = streaming({
    async capture() {
      if (++count === 1) {
        entered.resolve();
        await release.promise;
      }
      return count;
    },
    close() {},
  }, new AbortController().signal);
  const off = env.subscribe(() => off());
  await entered.promise;
  const after = env.frameAfter(performance.now());
  release.resolve();
  assert.equal(await after, 2);
  await env.close();
});

test("a failed background capture stops input and is reported on the next read", async () => {
  const entered = Promise.withResolvers();
  let clicks = 0;
  const env = streaming({
    async capture() {
      entered.resolve();
      throw Error("WINDOW_LOST");
    },
    click() { clicks++; },
    close() {},
  }, new AbortController().signal);
  env.subscribe(() => assert.fail("invalid frame"));
  await entered.promise;
  await assert.rejects(env.click(1, 1), /WINDOW_LOST/);
  await assert.rejects(env.fresh(), /WINDOW_LOST/);
  assert.equal(clicks, 0);
  await env.close();
});

test("a shared capture propagates driver failure once and never retries the read", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const env = streaming({
    async capture() {
      count++;
      entered.resolve();
      await release.promise;
      throw Error("WINDOW_LOST");
    },
    close() {},
  }, new AbortController().signal);
  env.subscribe(() => assert.fail("invalid frame"));
  await entered.promise;
  const frame = env.frameAfter(0);
  release.resolve();
  await assert.rejects(frame, /WINDOW_LOST/);
  assert.equal(count, 1);
  await env.close();
});

test("close waits for release and discards queued gestures after abort", async () => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const order = [];
  const controller = new AbortController();
  const env = streaming({
    async drag() {
      entered.resolve();
      await resume.promise;
      order.push("release");
    },
    click() { order.push("click"); },
    close() { order.push("close"); },
  }, controller.signal);
  const drag = env.drag();
  await entered.promise;
  const click = env.click();
  controller.abort();
  const closed = env.close();
  assert.deepEqual(order, []);
  resume.resolve();
  await Promise.all([drag, click].map(task => assert.rejects(task, { name: "AbortError" })));
  await closed;
  assert.deepEqual(order, ["release", "close"]);
});

test("close reports an unobserved stream failure after releasing the driver", async () => {
  const fired = Promise.withResolvers();
  let closed = false;
  const env = streaming({
    capture: async () => Buffer.from([1]),
    close: async () => { closed = true; },
  }, new AbortController().signal);
  env.subscribe(() => {
    fired.resolve();
    throw Error("STREAM_FAILED");
  });
  await fired.promise;
  await assert.rejects(env.close(), /STREAM_FAILED/);
  assert.equal(closed, true);
});
