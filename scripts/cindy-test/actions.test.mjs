import test from "node:test";
import assert from "node:assert/strict";
import { normalize } from "./actions.mjs";
import { run, sharp } from "./engine.mjs";
const watch = { left: 1, top: 1, width: 5, height: 5, below: 100, pixels: 10 };
const key = {
  action: "key",
  key: "Space",
  watch,
  label: "跳跃",
  observation: "跑道",
};
test("动作必须属于设备能力，参数不可越界或混用", () => {
  const env = { key() {}, subscribe() {}, drag() {}, scroll() {} };
  assert.equal(normalize(key, {}, 20, 20), null);
  for (const data of [
    { key: "Tab" },
    { watch: { ...watch, pixels: 26 } },
    { x: 1 },
    { action: "drag", x: 1, y: 1, toX: 20, toY: 2 },
    { action: "scroll", x: 1, y: 1, deltaY: -801 },
  ]) {
    assert.equal(normalize({ ...key, ...data }, env, 20, 20), null);
  }
});
test("实时条件经双模型批准后只执行一次，页面变化取消操作", async () => {
  const frame = await sharp({
    create: { width: 20, height: 20, channels: 3, background: "black" },
  })
    .png()
    .toBuffer();
  for (const navigate of [false, true]) {
    const keys = [];
    const replies = [
      { plan: "跳跃", acceptance: "落地" },
      key,
      { verdict: "approve" },
      { action: "done", observation: "落地" },
      { verdict: "pass" },
    ];
    const env = {
      generation: 0,
      capture: async () => frame,
      fresh: async () => frame,
      subscribe: () => () => {},
      key: async (k) => keys.push(k),
    };
    const result = await run(
      env,
      { goal: "跳跃", count: 1 },
      new AbortController().signal,
      () => {},
      async () => {
        const r = replies.shift();
        if (navigate && r.verdict === "approve") env.generation++;
        return JSON.stringify(r);
      },
    );
    assert.equal(result.ok, !navigate, result.reason);
    assert.deepEqual(keys, navigate ? [] : ["Space"]);
  }
});
test("回放保留拖动和滚轮动作", async () => {
  const frame = await sharp({
    create: { width: 20, height: 20, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  const actions = [];
  const steps = [
    { action: "drag", x: 2, y: 3, toX: 4, toY: 5 },
    { action: "scroll", x: 6, y: 7, deltaY: 8 },
  ];
  const result = await run(
    {
      capture: async () => frame,
      drag: async (...a) => actions.push(a),
      scroll: async (...a) => actions.push(a),
    },
    { baseline: { frame: async () => frame, steps }, count: 2 },
    new AbortController().signal,
    () => {},
  );
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(actions, [
    [2, 3, 4, 5],
    [6, 7, 8],
  ]);
});
