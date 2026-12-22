import { setTimeout as delay } from "node:timers/promises";
import { detectGrid } from "./grid.mjs";
import { sharp } from "./engine.mjs";

export function observe(env, signal) {
  let latest,
    notify,
    frames = 0;
  const dispose = env.subscribe((event) => {
    if (signal.aborted) return;
    latest = event;
    frames++;
    notify?.();
  });
  return {
    get frames() {
      return frames;
    },
    get latest() {
      return latest;
    },
    async next(since, timeout = 90) {
      signal.throwIfAborted();
      if (!latest || latest.at <= since) {
        const timer = new AbortController();
        try {
          await Promise.race([
            new Promise((resolve) => {
              notify = resolve;
            }),
            delay(timeout, undefined, {
              signal: AbortSignal.any([signal, timer.signal]),
            }),
          ]);
        } finally {
          notify = undefined;
          timer.abort();
        }
      }
      signal.throwIfAborted();
      if (latest && latest.at > since) return latest.frame;
      return env.frameAfter ? env.frameAfter(since) : env.fresh();
    },
    close() {
      dispose();
      latest = undefined;
      notify?.();
    },
  };
}

export function gridGoal(goal) {
  if (typeof goal !== "string") return null;
  const m = goal
    .trim()
    .match(
      /^(?:点击\s*)?(\d{1,2})[x×*](\d{1,2})\s*棋盘[，, ]*\s*(?:点击)?第(\d{1,2})行第(\d{1,2})列(?:一次)?[，, ]*验证十字翻转[。.]?$/i,
    );
  if (!m) return null;
  const [, rows, cols, r, c] = m.map(Number);
  return rows >= 3 &&
    cols >= 3 &&
    rows <= 16 &&
    cols <= 16 &&
    r > 0 &&
    r <= rows &&
    c > 0 &&
    c <= cols
    ? { rows, cols, r: r - 1, c: c - 1 }
    : null;
}

async function shades(frame, rect, task) {
  const { data, info } = await sharp(frame)
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = rect.width / task.cols,
    h = rect.height / task.rows;
  const values = [];
  for (let i = 0; i < task.rows; i++)
    for (let j = 0; j < task.cols; j++) {
      const pts = [];
      for (const a of [0.2, 0.8])
        for (const b of [0.2, 0.8]) {
          const y = Math.floor(rect.top + (i + a) * h),
            x = Math.floor(rect.left + (j + b) * w);
          pts.push(data[y * info.width + x]);
        }
      if (Math.max(...pts) - Math.min(...pts) > 25) return null;
      values.push(pts.reduce((a, b) => a + b, 0) / 4);
    }
  return values;
}

export async function runGrid(env, task, signal, save, live) {
  const started = performance.now(),
    steps = [];
  let before,
    after,
    rect,
    click = 0;
  function finish(ok, reason) {
    return {
      ok,
      reason,
      steps,
      durationMs: Math.round(performance.now() - started),
      timing: { decision: 0, execution: 0, click },
      p95Ms: steps[0]?.ms ?? 0,
      framesObserved: live.frames,
      mode: "grid",
    };
  }
  try {
    do {
      signal.throwIfAborted();
      before = await env.fresh();
      rect = await detectGrid(before, task.rows, task.cols);
      if (rect) break;
      await live.next(performance.now(), 100);
    } while (performance.now() - started < 3500);
    if (!rect) return finish(false, "未识别到唯一棋盘，未点击");
    const x = Math.floor(rect.left + ((task.c + 0.5) * rect.width) / task.cols);
    const y = Math.floor(rect.top + ((task.r + 0.5) * rect.height) / task.rows);
    const initial = await shades(before, rect, task);
    if (!initial || !(await env.isCanvas(x, y)))
      return finish(false, "棋盘区域无法确认，未点击");
    await save(before, 0);
    if (!(await env.fresh()).equals(before) || !(await env.isCanvas(x, y)))
      return finish(false, "棋盘变化，已取消操作");
    signal.throwIfAborted();
    const sent = performance.now();
    await env.click(x, y);
    const now = performance.now();
    click = now - sent;
    steps.push({
      x,
      y,
      at: Math.round(now - started),
      ms: Math.round(now - started),
    });
    let since = sent;
    while (performance.now() - now < 1800) {
      after = await live.next(since);
      since = performance.now();
      const matches = async (image) => {
        const next = await shades(image, rect, task);
        return (
          next &&
          next.every((v, k) => {
            const expected =
              Math.abs(Math.floor(k / task.cols) - task.r) +
                Math.abs((k % task.cols) - task.c) <=
              1;
            return expected
              ? Math.abs(v - initial[k]) > 100 && v > 155 !== initial[k] > 155
              : Math.abs(v - initial[k]) < 16;
          })
        );
      };
      if (await matches(after)) {
        const fresh = await env.fresh();
        const settled = await env.fresh();
        if (!fresh.equals(settled)) continue;
        const found = await detectGrid(fresh, task.rows, task.cols);
        if (
          found &&
          ["width", "height", "top", "left"].every(
            (k) => rect[k] === found[k],
          ) &&
          (await matches(fresh))
        ) {
          signal.throwIfAborted();
          after = fresh;
          return finish(true, "已核对目标格和相邻格翻转，其他格保持不变");
        }
      }
    }
    return finish(false, "未观察到预期的十字翻转");
  } catch {
    return finish(false, signal.aborted ? "已停止" : "棋盘测试中断");
  } finally {
    if (after) await save(after, steps.length);
  }
}
