import { test } from "node:test";
import assert from "node:assert/strict";
import { runWindowCase } from "./window-runner.mjs";
import { openCuaWindow } from "./cua-window.mjs";
import { run, sharp, validate } from "./engine.mjs";

const target = { title: "Sample", id: "8-9-10" };
const request = {
  windowId: target.id, owner: "test", share: "share:test", foreground: true,
  item: { id: "one", input: { target: "window", windowTitle: target.title, count: 3,
    goal: "Open the panel", rules: { actWhen: "visible", stopWhen: "hidden", passWhen: "open" } } },
};

function fixture() {
  const events = [];
  let front = true;
  const deps = {
    feed: {}, signal: new AbortController().signal, directory: ".",
    windows: async () => [target],
    openGuard: async () => ({ check: async () => front, close: () => events.push("guard closed") }),
    runtime: { async openCindyTestDriver(id, signal, current, delivery) {
      assert.equal(id, target.id);
      assert.equal(delivery, "foreground");
      assert(current());
      return { call: async name => events.push(name), close: () => events.push("driver closed") };
    } },
    connect: async options => {
      assert.equal(options.share, request.share);
      assert.equal(options.frameRequests, true);
      return { close: () => events.push("disconnected") };
    },
    async execute(input, signal, opts) {
      assert.equal(input.id, target.id);
      assert.equal(input.goal, request.item.input.goal);
      assert.equal(input.decision, undefined);
      assert.equal(opts.foreground.holdMs, 180);
      await opts.cua("click", { delivery_mode: "foreground", holdMs: opts.foreground.holdMs });
      return { ok: true };
    },
  };
  return { deps, events, blur() { front = false; } };
}

test("uses a window-bound hold and closes all resources", async () => {
  const { deps, events } = fixture();
  assert.deepEqual(await runWindowCase(request, deps), { ok: true });
  assert.deepEqual(events, ["click", "driver closed", "guard closed", "disconnected"]);
});

test("a window replaced during pairing cannot receive input", async () => {
  const { deps, events } = fixture();
  const connect = deps.connect;
  let live = target;
  deps.windows = async () => [live];
  deps.connect = async options => {
    live = { ...target, id: "8-9-11" };
    return connect(options);
  };
  await assert.rejects(runWindowCase(request, deps), /WINDOW_LOST/);
  assert.deepEqual(events, ["guard closed", "disconnected"]);
});

test("focus loss between observation and delivery does not send a click", async () => {
  const { deps, events, blur } = fixture();
  const execute = deps.execute;
  deps.execute = (...args) => { blur(); return execute(...args); };
  await assert.rejects(runWindowCase(request, deps), /WINDOW_FOCUS_CHANGED/);
  assert.deepEqual(events, ["driver closed", "guard closed", "disconnected"]);
});

test("requires an explicit foreground run and a unique window", async () => {
  const { deps, events } = fixture();
  await assert.rejects(runWindowCase({ ...request, foreground: false }, deps), /INVALID_WINDOW_CASE/);
  deps.windows = async () => [target, { ...target, id: "7-8-9" }];
  await assert.rejects(runWindowCase(request, deps), /WINDOW_LOST/);
  assert.deepEqual(events, []);
});

test("never falls back to a different input driver", async () => {
  const { deps, events } = fixture();
  deps.runtime.openCindyTestDriver = async () => undefined;
  await assert.rejects(runWindowCase(request, deps), /WINDOW_FOREGROUND_UNAVAILABLE/);
  assert.deepEqual(events, ["guard closed", "disconnected"]);
});

test("in the background only a scoped simple click is allowed", async () => {
  const { deps, blur, events } = fixture();
  blur();
  deps.runtime.openCindyTestDriver = async (id, signal, current, delivery) => {
    assert.equal(delivery, "background");
    return { call: async name => events.push(name), close() {} };
  };
  deps.execute = async (input, signal, opts) => {
    assert.equal(opts.foreground, undefined);
    const args = { delivery_mode: "background" };
    await assert.rejects(opts.cua("click", { ...args, holdMs: 180 }), /INVALID_WINDOW_ACTION/);
    await assert.rejects(opts.cua("click", { delivery_mode: "foreground" }), /INVALID_WINDOW_ACTION/);
    await opts.cua("click", args);
  };
  await runWindowCase({ ...request, foreground: false, background: true }, deps);
  assert.deepEqual(events, ["click", "guard closed", "disconnected"]);
});

test("the serial baseline takes one image per call with no tools or frame feed", async () => {
  const { deps } = fixture();
  const frame = Buffer.from("image");
  deps.connect = async opts => {
    assert.equal(opts.frameRequests, false);
    assert.equal(opts.stepRequests, false);
    return {
      async invoke(...args) {
        assert.deepEqual(args, ["prompt", frame, deps.signal]);
        return '{"action":"done"}';
      },
      close() {},
    };
  };
  deps.execute = async (input, signal, opts) => {
    assert.equal(opts.serial, true);
    assert.equal(opts.pushFrame, undefined);
    assert.equal(opts.terra, undefined);
    assert.equal(await opts.invoke("execution", "prompt", frame, signal), '{"action":"done"}');
  };
  await runWindowCase({ ...request, serial: true }, deps);
  await assert.rejects(runWindowCase({ ...request, serial: true, continuous: true }, deps), /INVALID_WINDOW_CASE/);
});

const keys = { ...request, keyOnly: "Tab", serial: true };
const proposal = { action: "key", key: "Tab", label: "Menu", observation: "Menu shortcut visible", risk: "routine" };
const press = { pid: 9, window_id: 8, delivery_mode: "foreground", key: "tab" };

test("key sequences require an explicit foreground mode, exact budget and safe single keys", async () => {
  const { deps, events } = fixture();
  deps.windows = assert.fail;
  const sequence = { ...request, serial: true, keySequence: ["W", "Space", "S"] };
  for (const override of [
    { foreground: false, background: true }, { foreground: false }, { background: true },
    { serial: false }, { continuous: true }, { keyOnly: "Tab" }, { keySequence: "WSS" },
    { keySequence: ["W", "Space"] }, { keySequence: ["W", "S", "M", "B"] },
    { keySequence: ["W", "w", "S"] }, { keySequence: ["W", "Ctrl+S", "S"] },
    { keySequence: ["W", "Enter", "S"] }, { keySequence: Array(3) }, { keySequence: [] },
    { item: { ...request.item, input: { ...request.item.input, count: 7 } }, keySequence: Array(7).fill("W") },
  ]) await assert.rejects(runWindowCase({ ...sequence, ...override }, deps), /INVALID_WINDOW_CASE/);
  assert.deepEqual(events, []);
});

for (const continuous of [false, true]) {
  test("ordered key proposals and delivery stay in sync for " + (continuous ? "one turn" : "serial calls"), async () => {
    const { deps, events, blur } = fixture();
    const keySequence = ["W", "Space", "W"];
    const expected = ["W", "Space"];
    const delivered = [];
    let reply;
    const invoke = async () => JSON.stringify(reply);
    deps.connect = async opts => {
      assert.equal(opts.frameRequests, false);
      assert.equal(opts.stepRequests, continuous);
      assert.deepEqual(opts.stepKeys, continuous ? expected : undefined);
      return { invoke, close() {} };
    };
    deps.createStepSession = (transport, signal, metrics, stamp, keys) => {
      assert(continuous);
      assert.deepEqual(keys, expected);
      return { invoke, close() {} };
    };
    deps.onEvent = entry => { if (entry.stage === "input") delivered.push(entry.key); };
    deps.execute = async (input, signal, opts) => {
      assert.deepEqual(opts.foreground.stepKeys, expected);
      const ask = () => opts.invoke("execution", "test", Buffer.from("frame"), signal);
      const send = key => opts.cua("press_key", { ...press, key });
      for (const key of keySequence) {
        const wrong = key === "W" ? "Space" : "W";
        for (const change of [{ key: wrong }, { key: key.toLowerCase() }, { modifiers: ["ctrl"] },
          { watch: {} }, { holdMs: 10 }, { risk: "review" }, { label: "" }, { observation: " " },
          { action: "click", x: 20, y: 130 }]) {
          reply = { ...proposal, key, ...change };
          await assert.rejects(ask(), /INVALID_WINDOW_ACTION/);
        }
        reply = { ...proposal, key };
        assert.deepEqual(JSON.parse(await ask()), reply);
        await assert.rejects(send(wrong.toLowerCase()), /INVALID_WINDOW_ACTION/);
        for (const change of [{ pid: 22 }, { window_id: 55 }, { delivery_mode: "background" },
          { modifiers: ["ctrl"] }, { holdMs: 100 }])
          await assert.rejects(opts.cua("press_key", { ...press, key: key.toLowerCase(), ...change }), /INVALID_WINDOW_ACTION/);
        await assert.rejects(opts.cua("click", { ...press, x: 2, y: 8 }), /INVALID_WINDOW_ACTION/);
        await send(key.toLowerCase());
      }
      await assert.rejects(ask(), /INVALID_WINDOW_ACTION/);
      await assert.rejects(send("w"), /INVALID_WINDOW_ACTION/);
      reply = { action: "done", observation: "Complete" };
      assert.deepEqual(JSON.parse(await ask()), reply);
      blur();
      await assert.rejects(ask(), /WINDOW_FOCUS_CHANGED/);
    };
    await runWindowCase({ ...request, continuous, serial: !continuous, keySequence }, deps);
    assert.deepEqual(delivered, keySequence);
    assert.deepEqual(events, ["press_key", "press_key", "press_key", "driver closed", "guard closed"]);
  });
}

test("only an explicit foreground serial Tab case can opt into keyboard input", async () => {
  const { deps, events } = fixture();
  for (const override of [{ keyOnly: "Enter" }, { keyOnly: null }, { foreground: false, background: true },
    { serial: false }, { continuous: true }]) {
    await assert.rejects(runWindowCase({ ...keys, ...override }, deps), /INVALID_WINDOW_CASE/);
  }
  assert.deepEqual(events, []);
  deps.execute = async (input, signal, opts) => {
    await assert.rejects(opts.cua("press_key", press), /INVALID_WINDOW_ACTION/);
  };
  await runWindowCase(request, deps);
  assert(!events.includes("press_key"));
});

test("Tab mode refuses clicks, other keys, modifiers, changed targets and focus loss", async () => {
  const { deps, events, blur } = fixture();
  let reply;
  deps.connect = async () => ({ invoke: async () => JSON.stringify(reply), close() {} });
  deps.execute = async (input, signal, opts) => {
    for (reply of [{ ...proposal, key: "Space" }, { ...proposal, modifiers: ["shift"] },
      { ...proposal, risk: "review" }, { ...proposal, watch: {} }, { ...proposal, key: "tab" },
      { action: "click", x: 11, y: 100, risk: "routine" }]) {
      await assert.rejects(opts.invoke("execution", "test", Buffer.from("frame"), signal), /INVALID_WINDOW_ACTION/);
    }
    await assert.rejects(opts.cua("click", { ...press, holdMs: 180 }), /INVALID_WINDOW_ACTION/);
    for (const override of [{ key: "space" }, { modifiers: ["ctrl"] }, { pid: 13 }, { window_id: 91 },
      { delivery_mode: "background" }, { holdMs: 180 }]) {
      await assert.rejects(opts.cua("press_key", { ...press, ...override }), /INVALID_WINDOW_ACTION/);
    }
    blur();
    await assert.rejects(opts.cua("press_key", press), /WINDOW_FOCUS_CHANGED/);
  };
  await runWindowCase(keys, deps);
  assert.deepEqual(events, ["driver closed", "guard closed"]);
});

test("a fresh bound window observation permits one plain Tab and a visibly verified return", async () => {
  const { deps } = fixture();
  const frames = await Promise.all(["blue", "yellow"].map(background =>
    sharp({ create: { width: 120, height: 90, channels: 3, background } }).png().toBuffer()));
  const actions = [];
  let count = 0;
  deps.runtime.openCindyTestDriver = async () => ({
    async call(name, args) {
      if (name === "get_window_state") return { driverPid: 111,
        data: { pid: 9, window_id: 8, screenshot_width: 120, screenshot_height: 90 },
        image: frames[actions.length % 2] };
      actions.push([name, args]);
      return { data: { delivery: { mode: "foreground" } } };
    },
    close() {},
  });
  deps.connect = async () => ({
    async invoke(prompt, image) {
      assert.match(prompt, /"key":"Tab"/);
      assert.equal(image, frames[count % 2]);
      return JSON.stringify(count++ < 2 ? proposal : { action: "done", observation: "Menu closed" });
    },
    close() {},
  });
  deps.execute = async (input, signal, opts) => {
    const env = await openCuaWindow(target.id, signal, opts.cua, async () => ({
      check: async () => true, verifyDriver: async id => assert.equal(id, 111), close() {},
    }), "foreground");
    try {
      return await run({ ...env, captureImmediatelyAfterInput: true, captureMotionSample: env.capture },
        validate(input, true), signal, () => {}, opts.invoke);
    } finally {
      await env.close();
    }
  };
  const result = await runWindowCase(keys, deps);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(actions, [["press_key", press], ["press_key", press]]);
  assert.equal(count, 3);
});
