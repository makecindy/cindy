import { test } from "node:test";
import assert from "node:assert/strict";
import { openCuaWindow } from "./cua-window.mjs";
import { sharp } from "./engine.mjs";

async function fixture(onInput = () => ({ data: {} }), delivery, stepKeys) {
  const image = await sharp({ create: { width: 9, height: 8, channels: 3, background: "#abc" } }).png().toBuffer();
  const data = { pid: 42, window_id: 100, screenshot_width: 9, screenshot_height: 8 };
  const calls = [], controller = new AbortController();
  const service = { driverPid: 171 };
  const guard = { check() {}, close() {} };
  const env = await openCuaWindow("100-42-77", controller.signal, async (name, args) => {
    calls.push([name, args]);
    return name === "get_window_state" ? { data, image, ...service } : onInput();
  }, async id => {
    assert.equal(id, "100-42-77");
    return guard;
  }, delivery, stepKeys);
  return { env, calls, guard, data, controller, service };
}

test("a foreground key plan only exposes its scoped keys, one per fresh snapshot", async () => {
  const { env, guard, calls } = await fixture(undefined, "foreground", ["W", "Space", "ArrowLeft"]);
  guard.check = () => true;
  await assert.rejects(env.key("W"), /WINDOW_INVALID_KEY/);
  for (const key of ["W", "Space", "ArrowLeft"]) {
    await env.capture();
    await assert.rejects(env.click(2, 1), /WINDOW_INVALID_POINT/);
    for (const invalid of ["w", "space", "Tab", "ArrowRight", "M", "Escape", "Enter", ["W"]])
      await assert.rejects(env.key(invalid), /WINDOW_INVALID_KEY/);
    await env.key(key);
    await assert.rejects(env.key(key), /WINDOW_INVALID_KEY/);
  }
  await env.capture();
  guard.check = () => false;
  await assert.rejects(env.key("W"), /WINDOW_FOCUS_CHANGED/);
  assert.deepEqual(calls.filter(([name]) => name !== "get_window_state"), ["w", "space", "left"].map(key =>
    ["press_key", { pid: 42, window_id: 100, delivery_mode: "foreground", key }]));
  await env.close();
});

test("rejects background and malformed key plans before binding a window", async () => {
  const signal = new AbortController().signal;
  for (const [delivery, keys] of [["background", ["W"]], ["foreground", []], ["foreground", "W"],
    ["foreground", [null]], ["foreground", ["Ctrl+W"]], ["foreground", ["Enter"]], ["foreground", Array(2)]])
    await assert.rejects(openCuaWindow("100-42-77", signal, assert.fail, assert.fail, delivery, keys),
      /WINDOW_INVALID_KEY/);
});

test("explicit foreground delivery stays scoped to the verified target", async () => {
  const { env, guard, calls } = await fixture(
    () => ({ data: { delivery: { mode: "foreground" } } }), "foreground",
  );
  guard.check = () => true;
  guard.verifyDriver = async () => {};
  await env.capture();
  assert.equal(env.inputContext().delivery, "foreground");
  await env.key("ArrowLeft");
  await env.capture();
  await env.click(2, 1);
  const target = { pid: 42, window_id: 100, delivery_mode: "foreground" };
  assert.deepEqual(calls.filter(([name]) => name !== "get_window_state"), [
    ["press_key", { ...target, key: "left" }],
    ["click", { ...target, x: 2, y: 1 }],
  ]);
  await env.close();
});

test("timed presses keep their configured delivery, Escape needs a foreground snapshot", async () => {
  const bg = await fixture();
  await bg.env.capture();
  for (const ms of [0, 49, 180.5, 501]) await assert.rejects(bg.env.click(2, 1, ms), /WINDOW_INVALID_POINT/);
  await assert.rejects(bg.env.key("Escape"), /WINDOW_INVALID_KEY/);
  await bg.env.click(2, 1, 180);
  await assert.rejects(bg.env.click(2, 1, 180), /WINDOW_INVALID_POINT/);
  assert.deepEqual(bg.calls.slice(1), [["click", {
    pid: 42, window_id: 100, delivery_mode: "background", x: 2, y: 1, holdMs: 180,
  }]]);
  await bg.env.close();
  const {env, guard, calls} = await fixture(undefined, "foreground");
  guard.check = () => true;
  await env.capture();
  for (const ms of [0, 49, 180.5, 501]) await assert.rejects(env.click(2, 1, ms), /WINDOW_INVALID_POINT/);
  await env.click(2, 1, 180);
  await assert.rejects(env.key("Escape"), /WINDOW_INVALID_KEY/);
  await env.capture();
  await env.key("Escape");
  assert.equal(calls[1][1].holdMs, 180);
  assert.equal(calls[3][1].key, "escape");
  await env.close();
});

test("a refused window hold never retries or switches to foreground delivery", async () => {
  const { env, calls } = await fixture(() => {
    throw Object.assign(Error("unsupported"), { code: "background_unavailable" });
  });
  await env.capture();
  await assert.rejects(env.click(4, 7, 180), /WINDOW_BACKGROUND_UNAVAILABLE/);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state", "click"]);
  assert.equal(calls[1][1].delivery_mode, "background");
  await env.close();
});

test("a foreground receipt on a background hold is never accepted", async () => {
  const { env, calls } = await fixture(() => ({ data: { delivery: { mode: "foreground" } } }));
  await env.capture();
  await assert.rejects(env.click(4, 7, 180), /WINDOW_FOCUS_CHANGED/);
  assert.equal(calls.length, 2);
  await env.close();
});

test("foreground dispatch cannot proceed after the test window loses focus", async () => {
  const { env, guard, calls } = await fixture(undefined, "foreground");
  guard.check = () => true;
  guard.verifyDriver = async () => {};
  await env.capture();
  guard.check = () => false;
  await assert.rejects(env.key("Tab"), /WINDOW_FOCUS_CHANGED/);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state"]);
  await env.close();
});

test("foreground opt-in refuses background delivery receipts without retry", async () => {
  const { env, guard, calls } = await fixture(
    () => ({ data: { delivery: { mode: "background" } } }), "foreground",
  );
  guard.check = () => true;
  guard.verifyDriver = async () => {};
  await env.capture();
  await assert.rejects(env.click(1, 1), /WINDOW_FOCUS_CHANGED/);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state", "click"]);
  assert.equal(env.inputContext(), undefined);
  await env.close();
});

test("checks daemon permissions at capture and again before a background action", async () => {
  const { env, guard, calls } = await fixture();
  const checked = [];
  guard.verifyDriver = async pid => {
    checked.push(pid);
    if (checked.length === 2) throw Error("WINDOW_DRIVER_PERMISSION");
  };
  assert.equal(env.inputContext(), undefined);
  await env.capture();
  assert.deepEqual(env.inputContext(), { delivery: "background", boundWindow: true, driverPermissionChecked: true });
  await assert.rejects(env.click(3, 4), /WINDOW_DRIVER_PERMISSION/);
  assert.equal(env.inputContext(), undefined);
  assert.deepEqual(checked, [171, 171]);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state"]);
  await env.close();
});

test("requires a stable daemon identity and cancels input on a focus change during verification", async () => {
  const { env, guard, service, calls } = await fixture();
  guard.verifyDriver = async () => {};
  await env.capture();
  service.driverPid++;
  await assert.rejects(env.capture(), /WINDOW_DRIVER_IDENTITY/);
  await assert.rejects(env.click(3, 4), /WINDOW_INVALID_POINT/);
  service.driverPid--;
  await env.capture();
  guard.verifyDriver = async () => { guard.check = () => true; };
  await assert.rejects(env.key("Tab"), /WINDOW_FOCUS_CHANGED/);
  assert.ok(calls.every(([name]) => name === "get_window_state"));
  await env.close();
});

test("a window already in front uses only scoped background commands", async () => {
  const { env, guard, calls } = await fixture();
  guard.check = () => true;
  await env.capture();
  await env.key("Tab");
  await env.capture();
  await env.click(3, 4);
  assert.deepEqual(calls.map(([name, args]) => [name, args.pid, args.window_id, args.delivery_mode]), [
    ["get_window_state", 42, 100, undefined], ["press_key", 42, 100, "background"],
    ["get_window_state", 42, 100, undefined], ["click", 42, 100, "background"],
  ]);
  await env.close();
});

test("rejects refused actions and unexpected delivery through either driver response format", async () => {
  for (const [data, error] of [
    [{ effect: "refused" }, /WINDOW_DRIVER_FAILED/],
    [{ isError: true }, /WINDOW_DRIVER_FAILED/],
    [{ delivery: { mode: "foreground" } }, /WINDOW_FOCUS_CHANGED/],
    [{ delivery_mode: "foreground" }, /WINDOW_FOCUS_CHANGED/],
    [{ delivery: { mode: "unknown" }, route: "global_input" }, /WINDOW_BACKGROUND_UNAVAILABLE/],
    [{ delivery: { mode: "background", route: "global_input" } }, /WINDOW_BACKGROUND_UNAVAILABLE/],
  ]) {
    const { env, calls } = await fixture(() => ({ data }));
    await env.capture();
    await assert.rejects(env.click(3, 4), error);
    assert.equal(calls.length, 2);
    await env.close();
  }
});

test("a transient foreground change during delivery consumes the frame and never triggers a retry", async () => {
  const { env, guard, calls } = await fixture();
  const phases = [];
  guard.check = () => false;
  guard.watchFocus = async () => {
    phases.push("watch");
    return async () => {
      phases.push("confirm");
      throw Error("WINDOW_FOCUS_CHANGED");
    };
  };
  await env.capture();
  await assert.rejects(env.click(3, 4), /WINDOW_FOCUS_CHANGED/);
  await assert.rejects(env.click(3, 4), /WINDOW_INVALID_POINT/);
  assert.deepEqual(phases, ["watch", "confirm"]);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state", "click"]);
  await env.close();
});

test("foreground targets stop on an owned popup or human input without retries", async () => {
  const { env, guard, calls } = await fixture(() => {
    throw Object.assign(Error("blocked"), { code: "USER_INPUT_ACTIVE" });
  });
  guard.check = () => true;
  await env.capture();
  await assert.rejects(env.key("ArrowDown"), /WINDOW_USER_INPUT_ACTIVE/);
  await env.capture();
  guard.check = () => { throw Error("WINDOW_FOREGROUND"); };
  await assert.rejects(env.click(2, 4), /WINDOW_FOREGROUND/);
  assert.deepEqual(calls.map(([name]) => name), ["get_window_state", "press_key", "get_window_state"]);
  await env.close();
});

test("background CUA uses one bound observation per action and refuses unrestricted keys", async () => {
  const { env, calls } = await fixture();
  await assert.rejects(env.click(0, 0), /WINDOW_INVALID_POINT/);
  await env.capture();
  await assert.rejects(env.click(9, 0), /WINDOW_INVALID_POINT/);
  await env.click(8, 7);
  await assert.rejects(env.key("Tab"), /WINDOW_INVALID_KEY/);
  await env.capture();
  await assert.rejects(env.key("Enter"), /WINDOW_INVALID_KEY/);
  await env.key("ArrowUp");
  await env.capture();
  await env.key("Tab");
  const target = { pid: 42, window_id: 100, delivery_mode: "background" };
  assert.deepEqual(calls.filter(([name]) => name !== "get_window_state"), [
    ["click", { ...target, x: 8, y: 7 }],
    ["press_key", { ...target, key: "up" }],
    ["press_key", { ...target, key: "tab" }],
  ]);
  await env.close();
  await assert.rejects(env.capture(), /WINDOW_CLOSED/);
});

test("identity, geometry, cancellation and native focus guards block input", async () => {
  const { env, calls, guard, data, controller } = await fixture();
  data.pid++;
  await assert.rejects(env.capture(), /WINDOW_LOST/);
  data.pid--;
  data.screenshot_width++;
  await assert.rejects(env.capture(), /WINDOW_FRAME_SIZE/);
  data.screenshot_width--;
  await env.capture();
  guard.check = () => { throw Error("WINDOW_FOCUS_CHANGED"); };
  await assert.rejects(env.click(2, 3), /WINDOW_FOCUS_CHANGED/);
  controller.abort();
  await assert.rejects(env.capture(), { name: "AbortError" });
  assert.ok(calls.every(([name]) => name === "get_window_state"));
  await env.close();
});
