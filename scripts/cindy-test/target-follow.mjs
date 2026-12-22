import { runRtcSession } from "./rtc-session.mjs";
import { assessAction } from "./runtime-policy.mjs";
import { openTargetTracker } from "./target-tracker.mjs";

function locate(raw, o, final) {
  if (typeof raw !== "string" || raw.length > 8192) return;
  let p;
  try { p = JSON.parse(raw); } catch { return; }
  const brief = s => typeof s === "string" && s.trim() && s.length <= 1000;
  if (!brief(p?.observation)) return;
  if (p.action === "stop") return p;
  if (final) return p.action === "done" && Object.keys(p).length === 2 ? p : undefined;
  const { left, right, top, bottom, footX, footY } = p;
  if (p.action !== "target" || Object.keys(p).length !== 10 || !brief(p.label) ||
      ![left, right, top, bottom, footX, footY].every(v => Number.isInteger(v) && v >= 0 && v <= 1000) ||
      right <= left || bottom <= top || footY <= bottom || p.risk !== "routine" ||
      assessAction(o, p, p.risk) !== "direct") return;
  return { box: { left, right, top, bottom }, footX, footY, observation: p.observation };
}

function standOff(box) {
  return Math.max(75, Math.min(250, (box.bottom - box.top) * .45));
}

function alignedWithTarget(target, box) {
  const dx = (box.left + box.right) / 2 - target.footX;
  return Math.abs(dx) <= Math.max(35, (box.right - box.left) * .48);
}

export function steering(target, box, aspect, lead = 0) {
  const gap = target.footY - box.bottom;
  const dx = (box.left + box.right) / 2 - target.footX;
  const clearance = standOff(box);
  const aligned = alignedWithTarget(target, box);
  if (gap <= clearance + lead) return { stop: true, aligned, gap };
  const slope = Math.max(-1.5, Math.min(1.5, dx * aspect * .62 / gap));
  const speed = Math.min(100, 44 + (gap - clearance) * .34);
  const y = speed / Math.hypot(slope, 1);
  return { x: Math.round(y * slope) || 0, y: Math.round(y), gap };
}

export async function followTarget(o, {
  signal, pad, save, invoke, check, fresh, settled, difference, elapsed, steps, timing, calls,
  observations, checks, realtime, onEvent, openTracker = openTargetTracker, setObserving, setPending, signalSkydive, latest, startRtcWorker,
}) {
  const failed = reason => ({ ok: false, reason });
  const tracking = realtime.tracking = { updates: 0, steeringMs: 0, maxAgeMs: 0 };
  const tracker = signalSkydive ? undefined : await openTracker(signal);
  async function observe(frame, final) {
    const context = { goal: o.goal, rules: o.rules, width: frame.width, height: frame.height, remaining: final ? 0 : o.count };
    const prompt = (final ? "只验收是否到达目标。" : "只定位可安全接近的目标。") + "\n" + JSON.stringify(context);
    const start = performance.now();
    await save(frame.raw, final ? "verification" : "target");
    await check();
    const sent = performance.now();
    const entry = { prepareMs: Math.round(sent - start), inferenceMs: 0, stale: false };
    checks.push(entry);
    calls.execution++;
    setObserving(true);
    let raw;
    try { raw = await invoke("execution", prompt, frame.raw, signal); }
    finally {
      setObserving(false);
      entry.inferenceMs = Math.round(performance.now() - sent);
      timing.execution += entry.inferenceMs;
    }
    const action = locate(raw, o, final);
    if (!action) return failed("目标定位或验收结果无效，已停止");
    observations.push({ call: calls.execution, afterSteps: steps.length, text: action.observation });
    if (action.action === "stop") return failed(final ? "Terra 未确认已到达目标" : "Terra 未确认目标和安全路径");
    const current = await fresh(performance.now());
    await check();
    const delta = difference(frame, current);
    if (delta.mean > 10 || delta.high > .075) {
      entry.stale = true;
      return failed("推理期间场景变化，已丢弃过期结果");
    }
    return { ok: true, action, current };
  }
  async function drive(target, frame) {
    const { box, footX, footY } = target;
    onEvent({ stage: "target", box, footX, footY, atMs: elapsed() });
    let moving = false, started, last, previous, lastProgress = performance.now(), best = 0, velocity = 0;
    function record(end) {
      if (!last) return;
      const heldMs = Math.round(end - last.at);
      steps.push({ action: "move", x: last.x, y: last.y, heldMs, ms: heldMs, at: elapsed() });
    }
    try {
      for (;;) {
        const result = await tracker.update(frame.raw);
        if (!result.ok) {
          tracking.lost = result.reason;
          if (result.reason === "NO_CONSENSUS" && moving && best >= 18 && previous?.near &&
              frame.at - previous.at <= 180 && performance.now() - frame.at <= 180) {
            tracking.verifyAfterLoss = true;
            return { ok: false, verifyAfterLoss: true };
          }
          return failed("本地视觉失去目标，已停止");
        }
        tracking.updates++;
        const { box: current, confidence, scale, points } = result;
        const edge = current.bottom + standOff(current);
        if (previous) {
          const speed = (edge - previous.edge) / Math.max(1, frame.at - previous.at);
          velocity = .65 * velocity + .35 * speed;
        }
        previous = { edge, at: frame.at, near: alignedWithTarget(target, current) &&
          footY > current.bottom && footY - current.bottom <= 2 * standOff(current) };
        const lead = Math.min(75, Math.max(0, velocity * (125 + performance.now() - frame.at)));
        const motion = steering(target, current, frame.width / frame.height, lead);
        const progress = current.bottom - box.bottom + (scale - 1) * (box.bottom - box.top) * .5;
        const now = performance.now();
        if (!moving && (Math.abs(scale - 1) > .08 || Math.abs(current.bottom - box.bottom) > 24))
          return failed("定位后目标已移动，已停止");
        if (progress > best + 6) { best = progress; lastProgress = now; }
        if (progress < best - 36 || now - lastProgress > 1050) return failed("未能持续接近目标，已停止");
        if (motion.stop) {
          if (!moving || best < 18) return failed("没有确认接近目标的过程");
          if (!motion.aligned) return failed("已接近目标但横向偏差过大，已停止");
          return { ok: true };
        }
        if ((started && now - started >= 6000) || steps.length + Number(moving) >= o.count)
          return failed("达到本地追踪操作上限，已停止");
        await save(frame.raw, steps.length + Number(moving));
        await check();
        const age = Math.round(performance.now() - frame.at);
        tracking.maxAgeMs = Math.max(tracking.maxAgeMs, age);
        if (age > 180) throw Error("WINDOW_TRACKER_STALE");
        const { x, y } = motion;
        const at = performance.now();
        if (!moving) {
          moving = true;
          setPending(true);
          started = lastProgress = at;
        }
        await pad.steer(x, y);
        record(at);
        last = { x, y, at };
        onEvent({ stage: "track", box: current, scale, points, confidence, x, y, age, atMs: elapsed() });
        frame = await fresh(frame.at);
      }
    } finally {
      if (moving) {
        const end = performance.now();
        try { if (!signal.aborted) await pad.steer(0, 0); }
        finally {
          setPending(false);
          record(end);
          timing.click = tracking.steeringMs = Math.round(end - started);
          onEvent({ stage: "brake", ...tracking, atMs: elapsed() });
        }
      }
    }
  }
  try {
    const frame = await fresh(performance.now());
    const start = await observe(frame, false);
    if (!start.ok) return start;
    if (signalSkydive) {
      const began = performance.now();
      setObserving(true);
      try {
        realtime.rtc = await runRtcSession(o, {
          signal, signalSkydive, check, latest, pad, setPending,
          onMove(x, y, heldMs) {
            steps.push({ action: "move", x, y, heldMs, ms: heldMs, at: elapsed() });
            tracking.updates++;
            tracking.steeringMs += heldMs;
            timing.click += heldMs;
            onEvent({ stage: "move", x, y, heldMs, atMs: elapsed() });
          },
        }, startRtcWorker);
      } catch (error) {
        if (signal.aborted) throw error;
        return failed("实时会话中断，已停止手柄操作");
      } finally {
        setObserving(false);
        realtime.rtcDurationMs = Math.round(performance.now() - began);
      }
      tracking.maxAgeMs = realtime.rtc.maxAgeMs;
      if (realtime.rtc.reason !== "stop" || !realtime.rtc.applied || !realtime.rtc.encoded)
        return failed("实时会话没有确认有效移动和停止，未通过验收");
    } else {
      const initial = await tracker.start(frame.raw, start.action.box);
      if (!initial.ok) {
        tracking.lost = initial.reason;
        return failed("目标缺少可靠视觉特征，未移动");
      }
      const approach = await drive(start.action, start.current);
      if (!approach.ok && !approach.verifyAfterLoss) return approach;
    }
    const stopped = performance.now();
    const final = await settled(stopped);
    checks[0].settleMs = Math.round(final.at - stopped);
    const change = difference(start.current, final);
    if (change.mean < 7 || change.high < .04) return failed("画面未确认移动，未通过验收");
    const verification = await observe(final, true);
    return verification.ok ? { ok: true, reason: signalSkydive ? "实时操作已停步，Terra 已核对终点画面" : "本地追踪已停步，Terra 已核对终点画面" } : verification;
  } finally {
    await tracker?.close();
  }
}
