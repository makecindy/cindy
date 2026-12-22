import { openPage } from "./browser.mjs";
import { run, validate } from "./engine.mjs";
import { verifyFlip } from "./flip-verify.mjs";
import { detectGrid } from "./grid.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const url =
  "https://www.chiark.greenend.org.uk/~sgtatham/puzzles/js/flip.html#5x5c%23802766697693171";
const root = "artifacts/cindy-test/flip-live";
await mkdir(root, { recursive: true });
const results = [];
let baseline;
for (const key of ["00", "04", "10", "12", "22", "23", "31", "40", "44"]) {
  const [r, c] = [...key].map(Number);
  const task = validate(
    {
      target: "site",
      url,
      goal: "5×5棋盘点击第" + (r + 1) + "行第" + (c + 1) + "列，验证十字翻转",
      count: 1,
    },
    true,
  );
  const signal = AbortSignal.timeout(30000);
  const env = await openPage(task, signal);
  try {
    await delay(700);
    let init = await env.fresh();
    for (let i = 0; i < 60 && !(await detectGrid(init, 5, 5)); i++) {
      await delay(100);
      init = await env.fresh();
    }
    if (!(await detectGrid(init, 5, 5))) throw Error("not ready");
    baseline ??= init;
    if (!init.equals(baseline)) throw Error("reset failed");
    const frames = [];
    let calls = 0;
    const data = await run(
      env,
      task,
      signal,
      (f, i) => {
        frames[i] = f;
      },
      async () => {
        calls++;
        throw Error("unexpected model");
      },
    );
    const check = await verifyFlip(frames[0], frames[1], r, c);
    results.push({ key, data, check, calls });
    console.log(
      key,
      data.ok,
      data.durationMs,
      check.ok,
      data.framesObserved,
      data.reason,
    );
    for (const [i, f] of frames.entries())
      if (f) await writeFile(root + "/" + key + "-" + i + ".jpg", f);
    await writeFile(
      root + "/results.json",
      JSON.stringify({ url, results }, null, 2),
    );
  } finally {
    await env.close();
  }
}
