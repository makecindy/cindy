import { test } from "node:test";
import assert from "node:assert/strict";
import { isolationError, run, sameAnimatedScene, sameAnimatedTarget, sharp, validate } from "./engine.mjs";

test("animated Tab check tolerates small movement but rejects overlays, scene changes and resizing", async () => {
  const paint = (x, panel = false, width = 768) =>
    sharp({ create: { width, height: 432, channels: 3, background: "#233" } })
      .composite([{ left: x, top: 23, input: { create: { width: 4, height: 5, channels: 3, background: "#eee" } } },
        ...(panel ? [{ left: 135, top: 89, input: { create: { width: 50, height: 48, channels: 3, background: "#eee" } } }] : [])])
      .png().toBuffer();
  const [a, b, c, d] = await Promise.all([24, 26, 28, 30].map(x => paint(x)));
  assert.equal(await sameAnimatedScene(a, b, c, d), true);
  assert.equal(await sameAnimatedScene(a, b, await paint(28, true), await paint(30, true)), false);
  assert.equal(await sameAnimatedScene(a, b, c, await paint(30, false, 772)), false);
  const changed = await sharp(d).negate().png().toBuffer();
  assert.equal(await sameAnimatedScene(a, b, c, changed), false);
});

const pointer = { x: 200, y: 120 };
const sceneFrame = (background, mark, width = 768) => {
  const frame = sharp({ create: { width, height: 432, channels: 3, background } });
  if (mark) frame.composite([{ left: mark.x, top: mark.y,
    input: { create: { width: 3, height: 3, channels: 3, background: "#fff" } } }]);
  return frame.png().toBuffer();
};

test("animated clicks require four equal sizes and a stable local target throughout inference", async () => {
  const [start, drift, changed, resized] = await Promise.all([
    sceneFrame("#222"), sceneFrame("#222", { x: 450, y: 120 }),
    sceneFrame("#222", pointer), sceneFrame("#222", undefined, 770),
  ]);
  assert.equal(await sameAnimatedTarget(start, drift, start, drift, pointer), true);
  for (const index of [1, 2, 3]) {
    const frames = [start, start, start, start];
    frames[index] = changed;
    assert.equal(await sameAnimatedScene(...frames), true);
    assert.equal(await sameAnimatedTarget(...frames, pointer), false);
    frames[index] = resized;
    assert.equal(await sameAnimatedTarget(...frames, pointer), false);
  }
  for (const point of [{ x: 19, y: 120 }, { x: 200, y: 40 }, { x: 748, y: 120 }, { x: 200, y: 412 }])
    assert.equal(await sameAnimatedTarget(start, start, start, start, point), false);
});

async function replayMotionClick(changeDuringInference) {
  const [start, first, second, end] = await Promise.all(["#222", "#555", "#888", "#bbb"].map(color => sceneFrame(color)));
  const middle = changeDuringInference ? await sceneFrame("#222", pointer) : start;
  const samples = [start, middle, first, second];
  const clicks = [], modelFrames = [], reviews = [];
  const result = await run({
    delivery: "foreground", sceneClicks: true, motionReview: true, captureImmediatelyAfterInput: true,
    capture: async () => clicks.length ? end : start,
    captureMotionSample: async () => samples.shift() ?? end,
    click: async (x, y) => clicks.push({ x, y }),
  }, validate({ target: "window", id: "test", goal: "检查动作", count: 1, execution: { model: "visual" } }, true),
  new AbortController().signal, (image, tag) => { if (tag === "motion") reviews.push(image); },
  async (role, prompt, image) => {
    modelFrames.push(image);
    return JSON.stringify(clicks.length ? { action: "done", observation: "动作已完成" }
      : { action: "click", ...pointer, risk: "routine", label: "动作", observation: "动作按钮可见" });
  });
  return { result, clicks, modelFrames, reviews, start };
}

test("a foreground single click sends the four chronological frames as one original-size review image", async () => {
  const { result, clicks, modelFrames, reviews, start } = await replayMotionClick(false);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(clicks, [pointer]);
  assert.equal(reviews.length, 1);
  assert.deepEqual(modelFrames, [start, reviews[0]]);
  const { width, height } = await sharp(reviews[0]).metadata();
  assert.deepEqual([width, height], [768, 432]);
  const tones = await sharp(reviews[0]).greyscale().resize(2, 2, { kernel: "nearest" }).raw().toBuffer();
  for (const [i, expected] of [34, 85, 136, 187].entries()) assert.ok(Math.abs(tones[i] - expected) < 3);
});

test("a transient change at the target cancels a foreground click before delivery and motion review", async () => {
  const { result, clicks, modelFrames, reviews, start } = await replayMotionClick(true);
  assert.equal(result.ok, false);
  assert.match(result.reason, /过期/);
  assert.deepEqual(clicks, []);
  assert.deepEqual(modelFrames, [start]);
  assert.deepEqual(reviews, []);
});

test("a foreground Tab action cannot repeat without a visible transition", async () => {
  const frame = await sharp({ create: { width: 768, height: 432, channels: 3, background: "#567" } }).png().toBuffer();
  const keys = [];
  const result = await run({
    animatedTab: true, delivery: "foreground", supportsTab: true, captureImmediatelyAfterInput: true,
    captureMotionSample: async () => frame, capture: async () => frame, key: async k => keys.push(k),
  }, validate({ target: "window", id: "test", goal: "检查菜单", count: 2, execution: { model: "visual" } }, true),
  new AbortController().signal, () => {}, async () =>
    JSON.stringify({ action: "key", key: "Tab", label: "菜单", risk: "routine", observation: "菜单入口可见" }));
  assert.equal(result.ok, false);
  assert.deepEqual(keys, ["Tab"]);
  assert.match(result.reason, /未重复按键/);
});

async function simulate(left, end, w = 12) {
  const frames = await Promise.all([0, 1, end].map(async i =>
    sharp({ create: { width: 128, height: 96, channels: 3, background: "#121212" } })
      .composite([{ left, top: 15, input: { create: {
        width: w, height: w, channels: 3, background: ["#333", "#666", "#888"][i],
      } } }]).png().toBuffer()));
  return replayFrames(frames);
}

async function replayFrames(frames, action = { action: "click", x: 20, y: 20 }, target = "window") {
  let emit;
  const clicks = [];
  const replies = [
    { plan: "检查按钮", acceptance: "显示结果" },
    { ...action, observation: "有按钮", label: "详情" },
    { verdict: "approve" }, { action: "done", observation: "已显示" }, { verdict: "pass" },
  ];
  const result = await run({
    subscribe(fn) { emit = fn; return () => {}; },
    capture: async () => frames[0],
    fresh: async () => frames[2],
    click: async (x, y) => clicks.push([x, y]),
    drag: async (...args) => clicks.push(args),
    key: async (key) => clicks.push(key),
  }, { target, count: 1, goal: "检查详情" }, new AbortController().signal, () => {},
  async () => {
    emit({ frame: frames[1], at: performance.now() });
    return JSON.stringify(replies.shift());
  });
  return { result, clicks };
}

test("large windows allow scattered drifting particles only outside the protected pointer area", async () => {
  const paint = (offset, extra = []) =>
    sharp({ create: { width: 1000, height: 600, channels: 3, background: "#111" } })
      .composite([...Array.from({ length: 90 }, (_, i) => ({
        left: 300 + (i % 10) * 58 + offset, top: 100 + Math.floor(i / 10) * 46,
        input: { create: { width: 2, height: 2, channels: 3, background: "#888" } },
      })), ...extra]).png().toBuffer();
  const mark = (left, top, width) => ({
    left, top, input: { create: { width, height: width, channels: 3, background: "#eee" } },
  });
  const [start, middle, end] = await Promise.all([0, 4, 8].map(n => paint(n)));
  const frames = [start, middle, end];
  assert.deepEqual((await replayFrames(frames)).clicks, [[20, 20]]);
  const noise = background => paint(8, [{ left: 20, top: 20, input: {
    create: { width: 2, height: 2, channels: 3, background },
  } }]);
  assert.deepEqual((await replayFrames([start, middle, await noise("#121212")])).clicks, [[20, 20]]);
  assert.deepEqual((await replayFrames([start, middle, await noise("#131313")])).clicks, []);
  const faint = (left, width, background) => paint(8, [{ left, top: 20, input: {
    create: { width, height: 1, channels: 3, background },
  } }]);
  assert.deepEqual((await replayFrames([start, middle, await faint(50, 1, "#141414")])).clicks, [[20, 20]]);
  for (const sample of [await faint(40, 1, "#131313"), await faint(50, 2, "#131313"), await faint(50, 1, "#151515")]) {
    assert.deepEqual((await replayFrames([start, middle, sample])).clicks, []);
  }
  for (const [samples, command, target] of [
    [[start, middle, await paint(8, [mark(60, 20, 1)])]],
    [[start, await paint(4, [mark(60, 20, 1)]), end]],
    [[start, middle, await paint(8, [mark(127, 127, 12)])]],
    [frames, { action: "drag", x: 20, y: 100, toX: 500, toY: 100 }],
    [frames, { action: "key", key: "Space" }],
    [frames, undefined, "site"],
    [[start, start, end]],
  ]) {
    const result = await replayFrames(samples, command, target);
    assert.deepEqual(result.clicks, []);
    assert.match(result.result.reason, /过期/);
  }
});

test("window revalidation tolerates continuous animation away from a stable target", async () => {
  const { clicks, result } = await simulate(90, 2);
  assert.deepEqual(clicks, [[20, 20]]);
  assert.equal(result.ok, true);
});

test("a changed target, a newly opened overlay or a large transition still cancels the action", async () => {
  for (const args of [[15, 2], [90, 1], [60, 2, 48]]) {
    const { clicks, result } = await simulate(...args);
    assert.deepEqual(clicks, []);
    assert.match(result.reason, /过期/);
  }
});

test("the report distinguishes known driver failures without exposing arbitrary errors", () => {
  for (const code of ["WINDOW_DRIVER_FAILED", "WINDOW_INVALID_FRAME", "WINDOW_PROTOCOL_ERROR",
    "WINDOW_CAPTURE_FAILED", "WINDOW_FOREGROUND", "WINDOW_FRAME_SIZE"]) {
    assert.ok(isolationError(Error(code)).includes(code));
  }
  assert.ok(!isolationError(Error("WINDOW_PRIVATE_DETAILS")).includes("PRIVATE_DETAILS"));
});
