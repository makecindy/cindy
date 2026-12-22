import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeReport } from "./report.mjs";
import { run, locate, sharp, validate } from "./engine.mjs";
import { service } from "./server.mjs";
import { launch } from "./browser.mjs";

const goal = "点击绿色目标一次，确认计数变为 1";
const plan = { plan: "点击绿色目标", acceptance: "计数为 1" };
const click = {
  action: "click",
  x: 12,
  y: 13,
  label: "绿色目标",
  observation: "当前计数为 0",
};
const done = { action: "done", observation: "当前计数为 1" };
const approve = { verdict: "approve" };
const pass = { verdict: "pass" };

async function simulate(replies, change = false) {
  const calls = [],
    clicks = [];
  const controller = new AbortController();
  let captures = 0;
  const images = await Promise.all(
    ["#102030", "#102031"].map((background) =>
      sharp({ create: { width: 40, height: 30, channels: 3, background } })
        .png()
        .toBuffer(),
    ),
  );
  const result = await run(
    {
      capture: async () =>
        images[(change && captures++ > 0) || clicks.length ? 1 : 0],
      click: async (x, y) => clicks.push([x, y]),
    },
    validate({ target: "game", count: 1, goal }, true),
    controller.signal,
    () => {},
    async (role, prompt, image, signal) => {
      calls.push({ role, prompt, image, signal });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      if (reply === "abort") controller.abort();
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    },
  );
  return { result, calls, clicks, controller };
}

test("双模型支持所有目标并要求明确目标，不依赖颜色", () => {
  for (const target of [
    "game",
    "bug",
    "web",
    "site",
    "window",
    "vm",
    "android",
  ]) {
    const input = {
      target,
      count: 1,
      id: "mock",
      url: "https://example.org/",
      goal,
    };
    assert.equal(validate(input, true).goal, goal);
    assert.throws(() => validate({ ...input, goal: " " }, true), /目标/);
    assert.throws(
      () => validate({ ...input, goal: "x".repeat(1501) }, true),
      /目标/,
    );
  }
});

test("决策模型规划、复核点击与最终验收，只有执行模型看图", async () => {
  const { result, calls, clicks, controller } = await simulate([
    plan,
    click,
    approve,
    done,
    pass,
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(clicks, [[12, 13]]);
  assert.deepEqual(
    calls.map((c) => c.role),
    ["decision", "execution", "decision", "execution", "decision"],
  );
  for (const call of calls) {
    assert.equal(call.signal, controller.signal);
    assert.equal(Buffer.isBuffer(call.image), call.role === "execution");
    assert.ok(call.prompt.includes(goal));
  }
  assert.ok(calls[4].prompt.includes(done.observation));
  assert.deepEqual(result.calls, { decision: 3, execution: 2 });
  assert.equal(result.stopStage, undefined);
  const before = { call: 1, afterSteps: 0, text: click.observation };
  assert.deepEqual(result.observations, [
    before,
    { call: 2, afterSteps: 1, text: done.observation },
  ]);
  for (const [i, call] of calls.entries()) {
    if (i === 0) continue;
    const { observations } = JSON.parse(call.prompt.split("\n").at(-1));
    assert.deepEqual(observations, i >= 3 ? [before] : []);
  }
  assert.equal(JSON.stringify(result.steps).includes(click.observation), false);
});

test("区分规划、执行与复核停止，拒绝时保留已校验的画面观察", async () => {
  const stop = { action: "stop" };
  const stopped = await simulate([stop]);
  assert.equal(stopped.result.stopStage, "plan");
  assert.match(stopped.result.reason, /规划/);
  assert.deepEqual(stopped.result.calls, { decision: 1, execution: 0 });
  const execution = await simulate([plan, stop]);
  assert.equal(execution.result.stopStage, "execution");
  assert.match(execution.result.reason, /执行模型/);
  const review = await simulate([plan, click, stop]);
  assert.equal(review.result.stopStage, "review");
  assert.match(review.result.reason, /复核/);
  assert.deepEqual(review.result.calls, { decision: 2, execution: 1 });
  assert.equal(review.result.observations[0].text, click.observation);
  assert.equal(review.clicks.length, 0);
  for (const [code, reason] of [
    ["CINDY_TEST_DECISION_LOW_CONFIDENCE", /把握不足/],
    ["CINDY_TEST_DECISION_DENIED", /未批准/],
  ]) {
    const { result } = await simulate([plan, click, Error(code)]);
    assert.equal(result.stopStage, "review");
    assert.match(result.reason, reason);
    assert.equal(result.observations.length, 1);
    assert.deepEqual(result.calls, { decision: 2, execution: 1 });
  }
});

test("本地报告过滤敏感及异常文本，画面观察只按纯文本展示", async (t) => {
  const notice = "小镇公告 2026.12.18";
  const dated = await simulate([plan, { ...click, observation: notice }, pass]);
  assert.equal(dated.result.observations[0].text, notice);
  for (const observation of ["验证码 123456", "2026.12.18 3456", "2026.02.30", "Bearer example", "密 码 example", "x".repeat(201), "x\ny"]) {
    const { result } = await simulate([plan, { ...click, observation }, pass]);
    assert.deepEqual(result.observations, []);
    assert.equal(JSON.stringify(result).includes(observation), false);
  }
  const observation = "</script><img onerror=alert(1)>";
  const { result } = await simulate([plan, { ...click, observation }, pass]);
  const dir = await mkdtemp(join(tmpdir(), "cindy-test-report-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeReport(dir, result);
  const html = await readFile(join(dir, "index.html"), "utf8");
  assert.equal(html.includes(observation), false);
  assert.ok(html.includes("\\u003c/script>"));
  assert.match(html, /entry\.textContent = [^\n]*observation\.text/);
});

test("拒绝危险、越界、越权、格式错误、未获许可及过期的点击", async () => {
  for (const unsafe of [
    { ...click, label: "确认支付" },
    { ...click, x: 40 },
    { ...click, y: 1.5 },
    { ...click, tool: "shell" },
    { ...click, action: "type" },
    "无效 JSON",
  ]) {
    const { result, clicks, calls } = await simulate([plan, unsafe, approve]);
    assert.equal(result.ok, false);
    assert.equal(clicks.length, 0);
    assert.equal(calls.length, 2);
  }
  for (const verdict of [
    pass,
    { verdict: "approve", tool: "shell" },
    "abort",
  ]) {
    const { result, clicks } = await simulate([plan, click, verdict]);
    assert.equal(result.ok, false);
    assert.equal(clicks.length, 0);
  }
  const { result, clicks } = await simulate([plan, click, approve], true);
  assert.match(result.reason, /过期/);
  assert.equal(clicks.length, 0);
});

test("执行模型单方宣告成功、验收时画面变化和次数耗尽均不算通过", async () => {
  assert.equal((await simulate([plan, done, approve])).result.ok, false);
  assert.equal((await simulate([plan, done, pass], true)).result.ok, false);
  const { result, clicks } = await simulate([plan, click, approve, click]);
  assert.equal(result.ok, false);
  assert.match(result.reason, /上限/);
  assert.equal(clicks.length, 1);
});

test("rejects unsafe targets and full-screen matches", async () => {
  assert.throws(() =>
    validate({
      target: "site",
      count: 1,
      url: "file:///etc",
      color: "#112233",
    }),
  );
  const frame = await sharp({
    create: { width: 60, height: 60, channels: 3, background: "#112233" },
  })
    .png()
    .toBuffer();
  assert.equal(await locate(frame, "#112233"), null);
});
test("replay stops before clicking a different screen", async () => {
  const solid = (background) =>
    sharp({ create: { width: 60, height: 60, channels: 3, background } })
      .png()
      .toBuffer();
  const frame = await solid("#112233");
  let clicks = 0;
  const r = await run(
    { capture: async () => frame, click: () => clicks++ },
    { baseline: { steps: [{ x: 30, y: 30 }], frame: () => solid("#ffffff") } },
    new AbortController().signal,
    () => {},
  );
  assert.equal(clicks, 0);
  assert.match(r.reason, /画面/);
});
test("panel runs and replays an isolated target and rejects cross-origin runs", async (t) => {
  const server = service();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal(
    (
      await fetch(url + "/run", {
        method: "POST",
        headers: { origin: "https://example.org", "x-cindy-test": "1" },
      })
    ).status,
    403,
  );
  const b = await launch();
  t.after(() => b.close());
  const page = await b.newPage();
  page.setDefaultTimeout(12000);
  page.on("dialog", (d) => d.accept());
  await page.goto(url);
  await page.selectOption("#target", "game");
  await page.fill("#count", "10");
  for (const id of ["start", "replay"]) {
    const pending = page.waitForResponse(url + "/run");
    await page.click("#" + id);
    const data = await (await pending).json();
    assert.equal(data.ok, true, JSON.stringify(data));
    assert.equal(data.steps.length, 10);
    assert.equal(data.score, 10);
    assert.equal(data.timing.decision, 0);
    assert.ok(data.timing.click > 0);
    assert.equal((await fetch(url + data.report)).status, 200);
  }
});
