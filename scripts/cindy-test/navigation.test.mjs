import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { runNavigation } from "./navigation.mjs";
import { sharp, validate } from "./engine.mjs";
import { runWindowCase } from "./window-runner.mjs";

const input = { target: "window", id: "1-2-3", goal: "Walk to a doorway", windowTitle: "Game",
  control: "gamepad", execution: { model: "gpt-6.1-terra" }, count: 2,
  rules: { actWhen: "path clear", stopWhen: "unsafe", passWhen: "inside" } };
const step = { action: "move", x: -30, y: 82, ms: 550, risk: "routine", label: "door", observation: "path clear" };
const done = { action: "done", observation: "standing inside" };
const fixture = async (propose, advance = true) => {
  const [outdoor, indoor] = await Promise.all(["#222", "#eee"].map(background =>
    sharp({ create: { width: 640, height: 360, channels: 3, background } }).jpeg().toBuffer()));
  const events = [], shots = new Map(), commands = [];
  const controller = new AbortController(), device = new AbortController();
  let scene = outdoor, n = 0;
  const invoke = async (role, prompt, view, signal) => {
    assert.equal(role, "execution");
    assert.equal((await sharp(view).metadata()).height, 483);
    const context = JSON.parse(prompt.split("\n")[1]);
    assert.equal(context.remaining, input.count - commands.length);
    await delay(12, null, { signal });
    return JSON.stringify(propose(++n, {
      stale: () => { scene = indoor; },
      blur: () => device.abort(Error("WINDOW_FOCUS_CHANGED")),
      cancel: () => controller.abort(),
    }));
  };
  const result = await runNavigation(validate(input, true), controller.signal, async (frame, index) => shots.set(index, frame),
    invoke, { terra: { sent: 0, accepted: 0, confirmed: 0, stale: 0 } }, {
      interval: 2, settleMs: 1,
      bind: async () => ({ check: async () => true, close: () => events.push("guard") }),
      capture: async () => ({ preview: async () => scene, close: () => events.push("capture") }),
      connect: async () => ({ signal: device.signal, close: () => events.push("pad"),
        async move(...args) {
          commands.push(args);
          await delay(22);
          if (advance) scene = indoor;
          return { heldMs: args[2] };
        },
      }),
    });
  assert.deepEqual(events.sort(), ["capture", "guard", "pad"]);
  return { result, commands, shots };
};

test("uses live samples during inference and movement, carries motion evidence to the final check", async () => {
  const { result, commands, shots } = await fixture(i => i === 1 ? step : done);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(commands, [[-30,82,550]]);
  assert.equal(result.steps[0].heldMs, 550);
  assert.equal(result.calls.execution, 2);
  assert.equal(result.realtime.checks.length, 2);
  assert.ok(result.realtime.checks[0].settleMs > 0);
  assert.ok(result.realtime.checks.every(s => s.inferenceMs > 0 && s.prepareMs >= 0 && !s.stale));
  assert.notDeepEqual(shots.get(0), shots.get(1));
  assert.ok(shots.get("movement-1")?.length);
  assert.ok(result.realtime.duringInference && result.realtime.duringInput);
});

test("refuses false success before the first move or when the scene never changed", async () => {
  for (const attempt of [() => done, i => i === 1 ? step : done]) {
    const { result } = await fixture(attempt, false);
    assert.equal(result.ok, false);
  }
});

test("discards a stale move when the scene changed during inference", async () => {
  const { commands, result } = await fixture((i, t) => {
    if (i === 1) { t.stale(); return step; }
    return { action: "stop" };
  });
  assert.equal(result.discarded, 1);
  assert.deepEqual(result.realtime.checks.map(s => s.stale), [true, false]);
  assert.equal(result.ok, false);
  assert.equal(commands.length, 0);
});

for (const action of ["cancel", "blur"]) test("no pending action reaches controller after " + action, async () => {
  const { result, commands } = await fixture((_, t) => { t[action](); return step; });
  assert.equal(result.ok, false);
  assert.equal(commands.length, 0);
});

test("invalid directions, timings, extra keys and unsafe actions never reach the controller", async () => {
  for (const patch of [{ x: 101 }, { y: 0, x: 0 }, { ms: 1801 }, { key: "A" }, { risk: "review" }, { action: "click" }]) {
    const { result, commands } = await fixture(() => ({ ...step, ...patch }));
    assert.equal(result.ok, false);
    assert.equal(commands.length, 0);
  }
});

test("movement doesn't trigger another decision until multiple post-release samples agree", async () => {
  const [outside, blur, inside] = await Promise.all(["#333", "#777", "#ddd"].map(background =>
    sharp({ create: { width: 640, height: 360, channels: 3, background } }).jpeg().toBuffer()));
  let moving = false, captures = 0, observed;
  const controller = new AbortController();
  const result = await runNavigation(validate(input, true), controller.signal, async () => {},
    async () => {
      if (!moving) return JSON.stringify(step);
      observed = captures;
      return JSON.stringify(done);
    }, { terra: {} }, {
      interval: 2, settleMs: 1,
      bind: async () => ({ check: async () => true, close() {} }),
      capture: async () => ({
        preview: async () => !moving ? outside : ++captures <= 2 ? blur : inside,
        close() {},
      }),
      connect: async () => ({ signal: controller.signal, close() {},
        move: async () => { moving = true; return { heldMs: step.ms }; } }),
    });
  assert.ok(result.ok);
  assert.ok(observed >= 5);
  assert.equal(result.discarded, 0);
  assert.equal(result.calls.execution, 2);
});

test("gamepad refuses replay, automatic fallback, wrong model or background operation", async () => {
  for (const patch of [{ replay: "x" }, { decision: {} }, { execution: { model: "other" } }, { target: "site" }])
    assert.throws(() => validate({ ...input, ...patch }, true), /INVALID_CASE/);
  assert.throws(() => validate(input, false), /INVALID_CASE/);
  for (const patch of [{ background: true }, { serial: true }, { sceneClicks: true }, { keySequence: ["Tab"] }])
    await assert.rejects(runWindowCase({ item: { input }, foreground: true, continuous: true, ...patch }, {}), /INVALID_WINDOW_CASE/);
});

test("foreground runner connects one Terra movement session without CUA", async () => {
  let closed = 0;
  const result = await runWindowCase({ item: { input }, windowId: input.id, foreground: true, continuous: true,
    owner: "owner", share: "share:x" }, {
    signal: new AbortController().signal, feed: { metrics: {} },
    windows: async () => [{ id: input.id, title: input.windowTitle }],
    openGuard: async () => ({ check: async () => true, close: () => closed++ }),
    connect: async opts => {
      assert.ok(opts.stepRequests && opts.gamepad);
      return { close: () => closed++ };
    },
    createStepSession: (...args) => {
      assert.equal(args[5], true);
      return { invoke: async () => JSON.stringify(done), close: () => closed++ };
    },
    execute: async (q, signal, opts) => {
      assert.equal(q.control, "gamepad");
      assert.equal(opts.cua, undefined);
      assert.ok(opts.foreground);
      return JSON.parse(await opts.invoke("execution", "prompt", Buffer.alloc(0), signal));
    },
  });
  assert.deepEqual(result, done);
  assert.equal(closed, 3);
});
