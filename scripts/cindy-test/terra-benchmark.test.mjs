import { test } from "node:test";
import assert from "node:assert/strict";
import { sharp } from "./engine.mjs";
import { probeTerra, runTerraTrial } from "./terra-benchmark.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("tsx/cjs");
const { createTerraFrames } = require("../../apps/desktop/src/main/cindy-test/terraFrames.ts");
const signal = new AbortController().signal;
const frames = await Promise.all(["#161616", "#999999"].map(background =>
  sharp({ create: { width: 120, height: 96, channels: 3, background } }).png().toBuffer()));

for (const stale of [false, true]) {
  test("a supplementary image needs visual confirmation, stale=" + stale, async () => {
    const feed = createTerraFrames(() => true, Date.now, () => "21589324");
    const receipt = Promise.withResolvers();
    const result = probeTerra({
      async steer(text, jpeg) {
        assert(!text.includes("21589324"));
        assert.equal((await sharp(jpeg).metadata()).height, 380);
        receipt.resolve();
      },
      async invoke(text, image, signal, sent, end, request) {
        sent();
        await request();
        await receipt.promise;
        end();
        return JSON.stringify({ action: "done", color: "orange",
          frameId: stale ? "11223344" : "21589324" });
      },
    }, feed, signal);
    if (stale) await assert.rejects(result, /CINDY_TEST_TERRA_STALE/);
    else assert.deepEqual(await result, { sent: 1, accepted: 1, confirmed: 1, stale: 0 });
  });
}

for (const arm of ["cindy", "cua"]) {
  test(arm + " verifies the new screen after the same controlled click", async () => {
    const actions = [];
    let closed = false, samples = 0;
    const feed = createTerraFrames(() => true, Date.now, () => "51324567");
    let arrived;
    const result = await runTerraTrial({
      arm, feed: { ...feed, pushFrame(frame) {
        const ok = feed.pushFrame(frame);
        arrived?.resolve();
        return ok;
      } }, signal,
      input: { target: "window", id: "test", count: 1, goal: "打开详情",
        execution: { model: "gpt-6.1-terra" } },
      openWindow: async () => ({
        capture: async () => frames[actions.length],
        click: async (...args) => { actions.push(args); },
        close: async () => { closed = true; },
      }),
      openSampler: async () => {
        assert.equal(arm, "cindy");
        return { sample: async () => { samples++; return frames[actions.length]; }, close() {} };
      },
      client: {
        async steer(text) {
          assert.equal(arm, "cindy");
          assert(!text.includes("51324567"));
        },
        async invoke(text, frame, cancel, sent, end, request) {
          arrived = Promise.withResolvers();
          sent?.();
          if (arm === "cindy") {
            assert.match(text, /request_frame/);
            await arrived.promise;
            await request();
          }
          assert.deepEqual(frame, frames[actions.length]);
          const proposal = actions.length
            ? { action: "done", observation: "已显示详情" }
            : { action: "click", x: 53, y: 48, risk: "routine", label: "详情", observation: "可见详情入口" };
          end?.();
          return JSON.stringify({ ...proposal, frameId: request ? "51324567" : undefined });
        },
      },
      save: async () => {},
      checkProposal: (proposal, ctx) => {
        assert.equal(ctx.completed, actions.length);
        assert(!("frameId" in proposal));
      },
    });
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(actions, [[53, 48, 180]]);
    assert.equal(samples > 0, arm === "cindy");
    if (arm === "cindy") {
      assert.equal(result.terra.confirmed, 2);
      assert.equal(result.realtime.forwarded, 2);
    }
    assert.deepEqual(result.calls, { execution: 2, decision: 0 });
    assert(closed);
  });
}
