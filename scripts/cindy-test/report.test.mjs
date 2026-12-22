import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeReport } from "./report.mjs";

async function report(t, terra, decision = 0) {
  const dir = await mkdtemp(join(tmpdir(), "cindy-test-report-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, {
    target: "window",
    ok: true,
    steps: [],
    durationMs: 5,
    frames: 0,
    framesObserved: 9,
    calls: { decision, execution: 2 },
    timing: { decision, execution: 120, click: 8 },
    realtime: {
      parallelInferences: 1,
      deliveryOverlapMs: 2,
      overlapMs: 3,
      terra,
    },
  });
  return readFile(join(dir, "index.html"), "utf8");
}

test("reports Terra delivery acknowledgments independently of responses matching the latest image", async (t) => {
  const html = await report(t, {
    sent: 4,
    accepted: 3,
    confirmed: 0,
    stale: 2,
  });
  assert.match(
    html,
    /补发 4 张 · 传输确认 3 张 · 最新截图编号匹配 0 次 · 丢弃过期回复 2 次/,
  );
  assert.match(html, /编号缺失或过期/);
});

test("omits a missing or malformed Terra summary and never interpolates untrusted values into HTML", async (t) => {
  assert.doesNotMatch(await report(t), /Terra 补充截图/);
  const html = await report(t, {
    sent: "</script><img src=x>",
    accepted: 1,
    confirmed: 0,
    stale: 0,
  });
  assert.doesNotMatch(html, /Terra 补充截图|<img src=x>/);
});

test("execution-only reports omit review counters and preserve actual legacy calls", async t => {
  const single = await report(t);
  assert.doesNotMatch(single, /决策等待|决策调用/);
  assert.match(single, /执行模型等待<\/dt><dd>120 ms/);
  assert.match(single, /执行调用/);
  const legacy = await report(t, undefined, 1);
  assert.match(legacy, /决策等待<\/dt><dd>1 ms/);
  assert.match(legacy, /决策调用/);
});
