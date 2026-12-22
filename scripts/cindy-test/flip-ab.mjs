import { launch } from "./browser.mjs";
import { run } from "./engine.mjs";
import { verifyFlip } from "./flip-verify.mjs";
import { createInterface } from "node:readline";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const url =
  "https://www.chiark.greenend.org.uk/~sgtatham/puzzles/js/flip.html#5x5c%23802766697693171";
const root = "artifacts/cindy-test/flip-ab";
await mkdir(root, { recursive: true });
const reader = createInterface({ input: process.stdin, terminal: false });
const lines = reader[Symbol.asyncIterator]();
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 480 } });
const results = [];
let baseline;
async function grab() {
  if (page.url() !== url) throw Error("unexpected page");
  return page.screenshot({ type: "png" });
}
async function trial(group, cell) {
  await page.mouse.move(5, 5);
  if (!baseline) await page.goto(url);
  else await page.reload();
  await page
    .getByRole("button", { name: "Restart game" })
    .waitFor({ timeout: 12000 });
  await delay(450);
  const startFrame = await grab();
  baseline ??= startFrame;
  if (!startFrame.equals(baseline)) throw Error("reset mismatch");
  const [row, col] = [...cell].map(Number);
  const name = group + cell;
  const calls = [];
  async function request(stage, details = "", image) {
    if (image) await writeFile(root + "/" + name + ".png", image);
    const start = performance.now();
    console.log("@" + name + "_" + stage + "_" + details + "@");
    const line = await lines.next();
    if (line.done) throw Error("closed");
    const { value, ms, cost } = JSON.parse(line.value);
    calls.push({
      stage,
      ms,
      cost,
      roundtrip: performance.now() - start,
      value,
    });
    return value;
  }
  let after, point, proof;
  const click = async (x, y) => {
    if (
      point ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 280 ||
      x >= 520 ||
      y < 199 ||
      y >= 439
    )
      throw Error("out of board");
    point = { x, y };
    await page.mouse.click(x, y);
    await delay(420);
  };
  const check = async (frame) => {
    after = frame;
    proof = await verifyFlip(startFrame, after, row, col);
    return proof;
  };
  const begin = performance.now();
  let accepted = false;
  if (group === "A") {
    const b = await request("box", "", await grab());
    if (b) {
      const x = Math.round((b.left + b.right) * 400),
        y = Math.round((b.top + b.bottom) * 240);
      if (x >= 280 && x < 520 && y >= 199 && y < 439) {
        await click(x, y);
        accepted = (await check(await grab())).ok;
      }
    }
  } else {
    const invoke = async (role, prompt, image) => {
      const data = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if (role === "execution") {
        if (point) {
          const p = await check(image);
          return JSON.stringify({
            action: "done",
            observation: JSON.stringify(p.changed),
          });
        }
        if (data.width === 800)
          return JSON.stringify({
            action: "zoom",
            left: 280,
            top: 199,
            width: 240,
            height: 240,
          });
        const box = await request("box", "", image);
        if (!box) return '{"action":"stop"}';
        return JSON.stringify({
          action: "click",
          label: "square",
          observation: "5x5",
          x: Math.round(360 * (box.left + box.right)),
          y: Math.round(360 * (box.top + box.bottom)),
        });
      }
      if (!data.proposal) {
        const ok = await request("plan");
        return JSON.stringify(
          ok
            ? { plan: data.goal, acceptance: "仅目标与相邻格翻转" }
            : { action: "stop" },
        );
      }
      if (!point) {
        const ok = await request(
          "approve",
          data.proposal.x + "," + data.proposal.y,
        );
        return JSON.stringify({ verdict: ok ? "approve" : "stop" });
      }
      const ok = await request(
        "verify",
        proof.changed.map((v) => v.join("")).join(","),
      );
      return JSON.stringify({ verdict: ok ? "pass" : "stop" });
    };
    const r = await run(
      { capture: grab, click },
      {
        goal: "Click row " + (row + 1) + " column " + (col + 1) + " once",
        count: 1,
      },
      AbortSignal.timeout(90000),
      async () => {},
      invoke,
    );
    accepted = r.ok;
  }
  if (!proof) await check(await grab());
  const elapsed = performance.now() - begin;
  const net = elapsed - calls.reduce((s, c) => s + c.roundtrip - c.ms, 0);
  const record = {
    name,
    point,
    calls,
    proof,
    accepted,
    success: accepted && proof.ok,
    elapsed,
    net,
  };
  results.push(record);
  await writeFile(root + "/" + name + "-after.png", after);
  await writeFile(
    root + "/results.json",
    JSON.stringify({ url, results }, null, 2),
  );
  console.log("ROW " + name + " " + record.success);
}
try {
  const keys = ["00", "04", "10", "12", "22", "23", "31", "40", "44"];
  for (const [i, key] of keys.entries())
    for (const g of i % 2 ? "BA" : "AB") await trial(g, key);
  console.log("FINISHED");
} finally {
  reader.close();
  await browser.close();
}
