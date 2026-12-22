import { test } from "node:test";
import assert from "node:assert/strict";
import { sharp, validate } from "./engine.mjs";
import { runNavigation } from "./navigation.mjs";
import { steering } from "./target-follow.mjs";
import { runWindowCase } from "./window-runner.mjs";

const input = { target: "window", id: "1-2-3", windowTitle: "Simulation", goal: "Approach the landmark",
  control: "gamepad", tracking: true, execution: { model: "gpt-6.1-terra" }, count: 12,
  rules: { actWhen: "path clear", stopWhen: "obstructed", passWhen: "at the landmark" } };
const target = { action: "target", left: 300, right: 400, top: 100, bottom: 340, footX: 495, footY: 858,
  risk: "routine", label: "landmark", observation: "clear path" };
const done = { action: "done", observation: "at the landmark" };
const near = { left: 360, top: 65, right: 590, bottom: 710 };
const lost = { ok: false, reason: "OCCLUDED" };

async function fixture({ initial = target, final = done, stale = 0, updates = [near], count = 12, cancel = false,
  untrackable = false, changed = true } = {}) {
  const [start, end] = await Promise.all(["#123", "#eee"].map(background =>
    sharp({ create: { width: 640, height: 360, channels: 3, background } }).jpeg().toBuffer()));
  const controller = new AbortController(), device = new AbortController();
  const commands = [], events = [], frames = [], prompts = [], closed = [];
  let scene = start, index = 0;
  const result = await runNavigation(validate({ ...input, count }, true), controller.signal, async () => {},
    async (role, prompt, view) => {
      assert.equal(role, "execution");
      frames.push(view);
      prompts.push(JSON.parse(prompt.split("\n")[1]));
      if (frames.length === stale) scene = scene === start ? end : start;
      if (frames.length === 2) assert.deepEqual(commands.at(-1), [0, 0]);
      return JSON.stringify(frames.length === 1 ? initial : final);
    }, { terra: { accepted: 0 }, onEvent: e => events.push(e) }, {
      interval: 2, settleMs: 1,
      bind: async () => ({ check: async () => true, close: () => closed.push("guard") }),
      capture: async () => ({ preview: async () => scene, close: () => closed.push("capture") }),
      connect: async () => ({ signal: device.signal, close: () => closed.push("pad"),
        async steer(x, y) {
          commands.push([x, y]);
          if (changed) scene = end;
          if (cancel) controller.abort();
        } }),
      openTracker: async () => ({
        start: async (raw, box) => {
          assert.equal(raw, start);
          assert.deepEqual(box, { left: 300, right: 400, top: 100, bottom: 340 });
          return untrackable ? lost : { ok: true };
        },
        update: async () => {
          const box = index === 0 ? target : updates[index - 1] ?? lost;
          index++;
          return box.ok === false ? box : { ok: true, box, scale: index === 1 ? 1 : 1.7, confidence: .95, points: 14 };
        },
        close: () => closed.push("tracker"),
      }),
    });
  assert.deepEqual(closed.sort(), ["capture", "guard", "pad", "tracker"]);
  return { result, commands, events, frames, prompts, start, end };
}

test("fresh tracking images use full-frame coordinates, release before the only verification", async () => {
  const { result, commands, events, frames, prompts, start, end } = await fixture({
    updates: [{ ...target, left: 490, right: 670, bottom: 480 }, near],
  });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.tracking, true);
  assert.deepEqual(result.calls, { decision: 0, execution: 2 });
  assert.deepEqual(frames, [start, end]);
  assert.deepEqual(prompts.map(p => [p.remaining, p.width, p.height]), [[12, 640, 360], [0, 640, 360]]);
  assert.ok(commands[0][0] < 0 && commands[1][0] > 0);
  assert.deepEqual(commands[2], [0, 0]);
  assert.equal(result.steps.length, 2);
  assert.equal(result.realtime.tracking.updates, 3);
  assert.deepEqual(events.map(e => e.stage), ["target", "track", "track", "brake"]);
});

test("reverse, uncertain, non-routine, unsafe or malformed targets never generate input", async () => {
  for (const initial of [done, { action: "stop", observation: "blocked" }, { ...target, left: -1 },
    { ...target, footY: 250 }, { ...target, label: "Purchase" }, { ...target, risk: "review" },
    { ...target, left: 310.5 }, { ...target, x: 100 }, { ...target, top: target.bottom }]) {
    const { result, commands } = await fixture({ initial });
    assert.equal(result.ok, false);
    assert.deepEqual(commands, []);
  }
  for (const args of [{ stale: 1 }, { untrackable: true }]) {
    const { result, commands } = await fixture(args);
    assert.equal(result.ok, false);
    assert.deepEqual(commands, []);
  }
});

test("lost, off-axis, stalled or exhausted tracking brakes without claiming arrival", async () => {
  for (const args of [{ updates: [lost] }, { updates: [{ ...near, left: 690, right: 940 }] },
    { updates: [{ ...target, bottom: 450 }], count: 1 }, { changed: false }]) {
    const { result, commands } = await fixture(args);
    assert.equal(result.ok, false);
    assert.equal(result.calls.execution, 1);
    assert.equal(commands.length, 2);
    assert.deepEqual(commands.at(-1), [0, 0]);
  }
});

test("cancellation releases the pad via the abort lifecycle and never asks for verification", async () => {
  const { result, commands } = await fixture({ cancel: true });
  assert.equal(result.ok, false);
  assert.equal(commands.length, 1);
  assert.equal(result.calls.execution, 1);
});

test("a stale final image, another target or rejected endpoint cannot pass", async () => {
  for (const args of [{ stale: 2 }, { final: target }, { final: { action: "stop", observation: "overshot" } }]) {
    const { result, commands } = await fixture(args);
    assert.equal(result.ok, false);
    assert.equal(result.calls.execution, 2);
    assert.deepEqual(commands.at(-1), [0, 0]);
    assert.equal(result.discarded, args.stale ? 1 : 0);
  }
});

test("approach responds to geometry, distance and closing speed", () => {
  const a = steering(target, target, 16 / 9);
  const b = steering({ ...target, footX: 505 }, { ...target, left: 600, right: 700 }, 16 / 9);
  assert.equal(a.x, -b.x);
  assert.equal(a.y, b.y);
  const closer = { left: 385, top: 140, right: 605, bottom: 610 };
  assert.ok(steering(target, closer, 16 / 9).y < a.y);
  assert.equal(steering(target, closer, 16 / 9, 65).stop, true);
});

test("only the foreground continuous gamepad runner can enable target-only inference", async () => {
  for (const patch of [{ control: undefined }, { tracking: false }, { tracking: "true" }]) {
    const invalid = { ...input, ...patch };
    assert.throws(() => validate(invalid, true), /INVALID_CASE/);
    await assert.rejects(runWindowCase({ item: { input: invalid }, foreground: true, continuous: true }, {}), /INVALID_WINDOW_CASE/);
  }
  const result = await runWindowCase({ item: { input }, windowId: input.id, foreground: true, continuous: true,
    owner: "owner", share: "share:x" }, {
    signal: new AbortController().signal, feed: { metrics: {} },
    windows: async () => [{ id: input.id, title: input.windowTitle }],
    openGuard: async () => ({ check: async () => true, close() {} }),
    connect: async opts => {
      assert.ok(opts.stepRequests && opts.gamepad && opts.tracking);
      return { close() {} };
    },
    createStepSession: (...args) => {
      assert.deepEqual(args.slice(5), [true, true]);
      return { close() {} };
    },
    execute: async q => q.tracking,
  });
  assert.equal(result, true);
});

test("lost feature consensus near the goal brakes before a single independent visual check", async () => {
  const close = { left: 380, top: 110, right: 610, bottom: 510 };
  const uncertain = { ok: false, reason: "NO_CONSENSUS" };
  for (const args of [{}, { final: { action: "stop", observation: "cannot confirm" } }, { stale: 2 }, { changed: false }]) {
    const { result, commands } = await fixture({ updates: [close, uncertain], ...args });
    assert.equal(result.ok, !Object.keys(args).length);
    assert.equal(result.calls.execution, args.changed === false ? 1 : 2);
    assert.equal(result.realtime.tracking.verifyAfterLoss, true);
    assert.deepEqual(commands.at(-1), [0, 0]);
    assert.equal(commands.length, 3);
  }
  for (const updates of [[uncertain], [close, lost], [{ ...close, left: 30, right: 230 }, uncertain]]) {
    const { result, commands } = await fixture({ updates });
    assert.equal(result.ok, false);
    assert.equal(result.calls.execution, 1);
    assert.deepEqual(commands.at(-1), [0, 0]);
  }
});
