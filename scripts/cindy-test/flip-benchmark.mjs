import { launch } from "./browser.mjs";
import { run, sharp, focusRegion } from "./engine.mjs";
import { verifyFlip } from "./flip-verify.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const url =
  "https://www.chiark.greenend.org.uk/~sgtatham/puzzles/js/flip.html#5x5c%23802766697693171";
const root = "artifacts/cindy-test/flip";
await mkdir(root, { recursive: true });
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
const browser = await launch();
const page = await browser.newPage({ viewport: { width: 800, height: 480 } });
async function grab() {
  if (page.url() !== url) throw Error("page changed");
  return page.screenshot({ type: "png" });
}
async function ask(task) {
  console.log("ASK_" + task);
  const row = await lines.next();
  if (row.done) throw Error("bridge closed");
  return JSON.parse(row.value);
}
try {
  await page.goto(url, { timeout: 15000 });
  await page
    .getByRole("button", { name: "Restart game" })
    .waitFor({ timeout: 9000 });
  await delay(650);
  let before = await grab();
  const crop = (f) =>
    sharp(f)
      .extract({ left: 280, top: 199, width: 240, height: 240 })
      .raw()
      .toBuffer();
  const original = await crop(before);
  await writeFile(root + "/full.png", before);
  if (!(await verifyFlip(before, before, 2, 2)).expected.length)
    throw Error("invalid");
  const region = { left: 280, top: 199, width: 240, height: 240 };
  const zoom = await focusRegion(before, region);
  await writeFile(root + "/board.png", zoom.image);
  const boxes = await ask("BOXES");
  const rows = [];
  for (const [mode, items] of Object.entries(boxes)) {
    if (!["full", "board"].includes(mode)) throw Error("mode");
    for (const [key, b] of Object.entries(items)) {
      if (!/^[0-4][0-4]$/.test(key)) throw Error("cell");
      const [row, col] = [...key].map(Number);
      const x = Math.round(
        ((b.left + b.right) / 2) * (mode === "full" ? 800 : 240) +
          (mode === "full" ? 0 : 280),
      );
      const y = Math.round(
        ((b.top + b.bottom) / 2) * (mode === "full" ? 480 : 240) +
          (mode === "full" ? 0 : 199),
      );
      if (
        x < 281 ||
        x >= 520 ||
        y < 200 ||
        y >= 439 ||
        !Number.isFinite(x + y)
      ) {
        rows.push({ mode, key, ok: false });
        continue;
      }
      before = await grab();
      if (!(await crop(before)).equals(original)) throw Error("reset failed");
      const start = performance.now();
      await page.mouse.click(x, y);
      await delay(420);
      const after = await grab();
      const check = await verifyFlip(before, after, row, col);
      rows.push({
        mode,
        key,
        x,
        y,
        ...check,
        ms: Math.round(performance.now() - start),
      });
      await writeFile(root + "/" + mode + key + ".png", after);
      await page.mouse.click(481, 157);
      await page.mouse.move(10, 10);
      await delay(450);
    }
  }
  await writeFile(root + "/comparison.json", JSON.stringify(rows));
  console.log("MATCHES", rows.map((r) => Number(r.ok)).join(""));
  before = await grab();
  if (!(await crop(before)).equals(original)) throw Error("reset failed");
  let step = 0,
    check;
  const env = {
    capture: grab,
    click: async (x, y) => {
      if (x < 281 || x >= 520 || y < 200 || y >= 439) throw Error("outside");
      await page.mouse.click(x, y);
      await delay(420);
      step++;
    },
  };
  const invoke = async (role, prompt, image) => {
    const data = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
    if (role === "execution") {
      if (step) {
        check = await verifyFlip(before, image, 2, 2);
        await writeFile(root + "/end.png", image);
        return JSON.stringify(
          check.ok
            ? { action: "done", observation: JSON.stringify(check) }
            : { action: "stop" },
        );
      }
      if (image.equals(before))
        return JSON.stringify({ action: "zoom", ...region });
      if (!image.equals(zoom.image)) throw Error("stale");
      const b = await ask("CENTER");
      return JSON.stringify({
        action: "click",
        x: Math.round(360 * (b.left + b.right)),
        y: Math.round(360 * (b.top + b.bottom)),
        label: "棋盘格",
        observation: "5x5",
      });
    }
    const answer = await ask(
      !data.proposal ? "PLAN" : step ? "VERIFY" : "APPROVE",
    );
    return JSON.stringify(answer);
  };
  const result = await run(
    env,
    { goal: "点击一次正中格，核对中心及上下左右共五格翻转", count: 1 },
    AbortSignal.timeout(180000),
    async () => {},
    invoke,
  );
  await writeFile(
    root + "/session.json",
    JSON.stringify({ url, result, check }),
  );
  console.log("RESULT", result.ok, step, check?.ok, result.reason);
} finally {
  input.close();
  await browser.close();
}
