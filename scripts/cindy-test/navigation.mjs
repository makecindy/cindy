import { setTimeout as delay } from "node:timers/promises";
import { sharp, isolationError } from "./engine.mjs";
import { assessAction } from "./runtime-policy.mjs";
import { followTarget } from "./target-follow.mjs";
import { openGamepad } from "./gamepad.mjs";
import { openVideoSampler, openCuaGuard } from "./windows.mjs";

async function snapshot(raw, at = performance.now()) {
  const image = sharp(raw, { limitInputPixels: 16777216 }).removeAlpha().toColourspace("srgb");
  const { width, height } = await image.metadata();
  if (!(width >= 320 && height >= 180)) throw Error("WINDOW_GAMEPAD_CAPTURE");
  const pixels = await image.resize(192, 108, { fit: "fill" }).raw().toBuffer();
  return { raw, width, height, pixels, at };
}

function difference(a, b) {
  let total = 0, high = 0;
  for (let i = 0; i < a.pixels.length; i += 3) {
    const delta = Math.max(Math.abs(a.pixels[i] - b.pixels[i]),
      Math.abs(a.pixels[i+1] - b.pixels[i+1]), Math.abs(a.pixels[i+2] - b.pixels[i+2]));
    total += delta;
    if (delta > 42) high++;
  }
  return { mean: total / 20736, high: high / 20736 };
}

async function withMotion(frame, past) {
  const width = Math.floor(frame.width / 3);
  const height = Math.floor(frame.height / 3);
  const strip = await Promise.all(past.map(async (item, index) => ({
    input: await sharp(item.raw).resize(width, height, { fit: "fill" }).jpeg().toBuffer(),
    left: index * width, top: frame.height + 3,
  })));
  return sharp(frame.raw).extend({ top: 0, left: 0, bottom: height + 3, right: 0, background: "#121212" })
    .composite(strip).jpeg({ quality: 89 }).toBuffer();
}

function proposal(raw, o) {
  if (typeof raw !== "string" || raw.length > 8192) return;
  const p = JSON.parse(raw);
  if (!p || typeof p !== "object" || Array.isArray(p)) return;
  if (p.action === "stop") return { action: "stop" };
  const brief = s => typeof s === "string" && s.trim() && s.length <= 1000;
  if (!brief(p.observation)) return;
  if (p.action === "done" && Object.keys(p).length === 2) return p;
  if (p.action === "move" && Object.keys(p).length === 7 && brief(p.label) &&
      [p.x, p.y].every(n => Number.isInteger(n) && Math.abs(n) <= 100) && (p.x || p.y) &&
      Number.isInteger(p.ms) && p.ms >= 100 && p.ms <= 1800 && p.risk === "routine" &&
      assessAction(o, p, p.risk) === "direct") return p;
}

export async function runNavigation(o, parent, save, invoke, { terra, signalSkydive, onEvent = () => {} },
  { bind = openCuaGuard, capture = openVideoSampler, connect = openGamepad, openTracker, startRtcWorker, settleMs = 185, interval = 85 } = {}) {
  if (o.control !== "gamepad" || o.target !== "window" || o.reviewMode !== "visual" || !o.rules || !terra)
    throw Error("WINDOW_GAMEPAD_INVALID_CASE");
  const lifecycle = new AbortController();
  const lifetime = AbortSignal.any([parent, lifecycle.signal]);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let pad, video, guard, pump, latest, wake, signal = lifetime;
  let ok = false, discarded = 0, moved = false, pending = false, blocked = 0, reason = "未确认目标";
  let observing = false, path = [], recent = [];
  const steps = [], observations = [];
  const calls = { decision: 0, execution: 0 }, timing = { decision: 0, execution: 0, click: 0 };
  const realtime = { duringInput: 0, parallelInferences: 0, overlapMs: 0, deliveryOverlapMs: 0, confirmMs: 0,
    duringInference: 0, forwarded: 0 };
  const checks = [];
  let framesObserved = 0;
  async function check() {
    signal.throwIfAborted();
    if (!await guard.check()) throw Error("WINDOW_GAMEPAD_FOCUS");
    signal.throwIfAborted();
  }
  async function fresh(after) {
    while (!latest || latest.at <= after) {
      signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        const stop = () => { wake = undefined; reject(signal.reason); };
        wake = () => { signal.removeEventListener("abort", stop); resolve(); };
        signal.addEventListener("abort", stop, { once: true });
      });
    }
    return latest;
  }
  async function settled(after) {
    let anchor = await fresh(after), last = anchor, steady = 0;
    while (last.at - after < 1900) {
      const next = await fresh(last.at);
      const pair = difference(last, next);
      const span = difference(anchor, next);
      if (pair.mean > 5 || pair.high > .034 || span.mean > 7 || span.high > .05) {
        anchor = next;
        steady = 0;
      } else if (++steady >= 2 && next.at - anchor.at >= settleMs) {
        return next;
      }
      last = next;
    }
    throw Error("WINDOW_GAMEPAD_UNSETTLED");
  }
  try {
    guard = await bind(o.id);
    await check();
    video = await capture(o.id, lifetime, true, true);
    if (!video?.preview) throw Error("WINDOW_GAMEPAD_CAPTURE");
    const first = await snapshot(await video.preview());
    framesObserved++;
    latest = first;
    await check();
    pad = await connect(o.id, lifetime);
    signal = AbortSignal.any([lifetime, pad.signal]);
    pump = (async () => {
      while (!signal.aborted) {
        const acquired = performance.now();
        const next = await snapshot(await video.preview(), acquired);
        if (first.width !== next.width || first.height !== next.height) throw Error("WINDOW_RESIZED");
        latest = next;
        framesObserved++;
        if (pending) {
          realtime.duringInput++;
          if (!o.tracking && recent.length < 32) recent.push(next);
        }
        if (observing) realtime.duringInference++;
        wake?.();
        wake = undefined;
        await delay(o.tracking && (pending || signalSkydive) ? Math.min(20, interval) : interval, undefined, { signal });
      }
    })().catch(error => { if (!signal.aborted) lifecycle.abort(error); });
    let stamp = performance.now(), stage = started, retry = 0;
    if (o.tracking) {
      const result = await followTarget(o, {
        signal, pad, save, invoke, check, fresh, settled, difference, elapsed, steps, timing, calls,
        observations, checks, realtime, onEvent, openTracker, signalSkydive, latest: () => latest, startRtcWorker,
        setObserving: value => { observing = value; },
        setPending: value => { pending = value; },
      });
      ({ ok, reason } = result);
      discarded = checks.filter(c => c.stale).length;
    } else for (;;) {
      const frame = retry ? await settled(stamp) : await fresh(stamp);
      await check();
      const remaining = o.count - steps.length;
      const pre = performance.now();
      const [view] = await Promise.all([withMotion(frame, path), save(frame.raw, steps.length)]);
      if (path.length) await save(view, "movement-" + steps.length);
      const prompt = "仅观察目标游戏，根据当前画面和验收条件选择一步移动或结束。\n" + JSON.stringify({
        goal: o.goal, rules: o.rules, width: frame.width, height: frame.height + Math.floor(frame.height / 3) + 3, remaining,
        ...(retry ? { previousProposal: true } : {}),
      });
      const sent = performance.now();
      const checkPoint = { prepareMs: Math.round(sent-pre), frame: framesObserved, inferenceMs: 0, stale: false };
      checks.push(checkPoint);
      let raw;
      calls.execution++;
      observing = true;
      try { raw = await invoke("execution", prompt, view, signal); }
      finally {
        observing = false;
        checkPoint.inferenceMs = Math.round(performance.now()-sent);
        timing.execution += checkPoint.inferenceMs;
      }
      const action = proposal(raw, o);
      if (!action || action.action === "stop") {
        reason = action ? "Terra 未确认下一步安全或目标已达成，已停止" : "手柄指令或验收证据无效，已停止";
        break;
      }
      const current = await fresh(performance.now());
      await check();
      const delta = difference(frame, current);
      if (delta.mean > 10 || delta.high > .075) {
        checkPoint.stale = true;
        discarded++;
        if (action.action === "done" || ++retry > 2) { reason = "推理期间场景变化，未执行过期动作"; break; }
        stamp = current.at;
        continue;
      }
      retry = 0;
      observations.push({ call: calls.execution, afterSteps: steps.length, text: action.observation });
      if (action.action === "done") {
        ok = moved && steps.length > 0;
        reason = ok ? "已确认移动，Terra 已核对终点画面" : "没有确认角色移动，未通过路线验收";
        break;
      }
      if (!remaining || blocked >= 2) { reason = remaining ? "连续两步未确认移动，已停止" : "已达到移动步数上限"; break; }
      const { x, y, ms } = action;
      const now = performance.now();
      let receipt;
      recent = [];
      pending = true;
      try { receipt = await pad.move(x,y,ms); }
      finally { pending = false; timing.click += Math.round(performance.now()-now); }
      const end = performance.now();
      steps.push({ action: "move", x, y, requestedMs: ms, heldMs: receipt.heldMs, ms: Math.round(end-stage), at: elapsed() });
      stage = end;
      const next = await settled(end);
      checkPoint.settleMs = Math.round(next.at - end);
      path = [current, recent[Math.floor(recent.length / 2)] ?? current, recent.at(-1) ?? next];
      const change = difference(current, next);
      const changed = change.mean >= 7 && change.high >= .04;
      blocked = changed ? 0 : blocked + 1;
      moved ||= changed;
      onEvent({ stage: "move", x, y, heldMs: receipt.heldMs, changed, framesObserved, atMs: elapsed() });
      stamp = next.at - 1;
    }
  } catch (error) {
    const e = signal.aborted ? signal.reason : error;
    reason = parent.aborted ? "测试已取消或超时" : e?.message === "WINDOW_FOCUS_CHANGED" ? "游戏失去焦点，已停止手柄操作" :
      isolationError(e) ?? "手柄测试中断，未确认终点";
  } finally {
    lifecycle.abort();
    video?.close();
    await Promise.allSettled([pump, pad?.close(), guard?.close()]);
  }
  if (latest) await save(latest.raw, steps.length);
  const times = steps.map(s => s.ms).sort((a,b) => a-b);
  return { ok, reason, control: "gamepad", ...(o.tracking ? { tracking: true } : {}), durationMs: elapsed(), framesObserved, calls, timing, steps, observations, discarded,
    p95Ms: times[Math.ceil(times.length*.95)-1] ?? 0,
    realtime: { ...realtime, checks, terra: { ...terra }, forwarded: terra.accepted } };
}
