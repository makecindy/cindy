import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { waitForForeground } from "./server.mjs";

test("client focus wait only observes the bound window and closes the guard", async () => {
  const calls = [], controller = new AbortController();
  await waitForForeground("9-8-7", controller.signal, async id => {
    calls.push(id);
    return {
      check: async () => calls.push("check") === 3,
      close: async () => { calls.push("close"); },
    };
  });
  assert.deepEqual(calls, ["9-8-7", "check", "check", "close"]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("focus wait refuses a lost binding and never tries a second window", async () => {
  const calls = [];
  await assert.rejects(waitForForeground("9-8-7", new AbortController().signal, async id => {
    calls.push(id);
    return {
      check: async () => { throw Error("WINDOW_LOST"); },
      close: async () => { calls.push("close"); },
    };
  }), /WINDOW_LOST/);
  assert.deepEqual(calls, ["9-8-7", "close"]);
});

test("cancelling while binding releases a late guard without calling check", async () => {
  const controller = new AbortController();
  let release, closed = 0;
  const pending = waitForForeground("9-8-7", controller.signal,
    () => new Promise(resolve => { release = resolve; }));
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  release({ check: assert.fail, close: () => { closed++; } });
  await Promise.resolve();
  assert.equal(closed, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("deadline interrupts a pending focus check and closes the guard", async () => {
  const controller = new AbortController();
  let closed = 0;
  await assert.rejects(waitForForeground("9-8-7", controller.signal, async () => ({
    check() {
      controller.abort(new DOMException("Expired", "TimeoutError"));
      return new Promise(() => {});
    },
    close: async () => { closed++; },
  })), { name: "TimeoutError" });
  assert.equal(closed, 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
