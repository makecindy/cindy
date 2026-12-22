import { test } from "node:test";
import assert from "node:assert/strict";
import { gridGoal, observe } from "./live.mjs";
test("only explicit single grid commands take the local path", () => {
  assert.deepEqual(gridGoal("5×5棋盘点击第3行第2列，验证十字翻转"), {
    rows: 5,
    cols: 5,
    r: 2,
    c: 1,
  });
  for (const s of [
    "点击第3行第2列",
    "5×5棋盘点击第6行第2列，验证十字翻转",
    "5×5棋盘点击第3行第2列，验证十字翻转并购买",
  ])
    assert.equal(gridGoal(s), null);
});
test("latest observation wins and cancellation releases the subscription", async () => {
  let publish;
  const controller = new AbortController();
  const live = observe(
    {
      subscribe(f) {
        publish = f;
        return () => {
          publish = null;
        };
      },
    },
    controller.signal,
  );
  for (let i = 1; i <= 5; i++) publish({ frame: i, at: i });
  assert.equal(await live.next(1), 5);
  const waiting = live.next(6);
  controller.abort();
  await assert.rejects(waiting);
  live.close();
  assert.equal(publish, null);
});

test("a stale notification requests the in-flight frame for the same boundary when available", async () => {
  let publish;
  const live = observe({
    subscribe(listener) {
      publish = listener;
      return () => {};
    },
    fresh() { assert.fail("duplicate capture"); },
    frameAfter(since) {
      assert.equal(since, 17);
      return "post-action";
    },
  }, new AbortController().signal);
  const frame = live.next(17);
  publish({ frame: "old", at: 17 });
  assert.equal(await frame, "post-action");
  live.close();
});
